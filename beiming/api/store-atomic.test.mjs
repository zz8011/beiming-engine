import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStore } from './store.mjs';

test('元数据替换失败保持原目录且不留下临时文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'store-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  mkdirSync(join(dir, 'meta', 'film.json'));
  assert.throws(() => store.writeMeta('film', { rev: 1 }));
  assert.deepEqual(readdirSync(join(dir, 'meta')), ['film.json']);
});

test('同目录的存储实例可重入，个别文件恢复失败仍回滚其余文件', t => {
  const dir = mkdtempSync(join(tmpdir(), 'store-rollback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  const nested = createStore(dir);
  store.writeMeta('film', {});
  store.updateMeta('film', () => nested.writeMeta('other', { rev: 1 }));
  assert.deepEqual(nested.readMeta('other'), { rev: 1 });
  const ws = store.workspace('film');
  const shot = ws.resolve('shots/intro.js');
  const file = ws.resolve('film.json');
  writeFileSync(shot, 'original shot');
  writeFileSync(file, '{}');
  const rename = fs.renameSync;
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file && ++writes === 2) throw Object.assign(new Error('restore failed'), { code: 'EIO' });
    return rename(from, to);
  });
  assert.throws(() => store.commit('film', { shots: [] }, 1, { files: { 'shots/intro.js': 'changed' } }),
    err => err instanceof AggregateError && err.errors[0].code === 'EIO' && err.cause.code === 'env.lock-required');
  assert.equal(readFileSync(shot, 'utf8'), 'original shot');
});
