import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
