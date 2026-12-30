// 出片流程里「原生素材准备」这一步的缓存键：模型经外置整备工具处理的作品，换了工具就不复用旧结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { prepare as prepareStep } from '../../tools/film/lib/native-steps.mjs';
import { fileHash, hashJson, hashTree } from '../../tools/film/lib/repo.mjs';
import { hashAsset } from '../../engine/native/film.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const pipe = '| weld()';

test('出片的素材准备缓存：用了整备的作品换工具后键值改变，没用整备的作品键值不带工具指纹', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-prepare-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'cube.glb'), bin = join(dir, 'tool');
  writeFileSync(input, '模型');
  const sha = f => createHash('sha256').update(readFileSync(f)).digest('hex');
  const keyOf = (condition, env = { BNE_COND_BIN: bin }) => prepareStep.key({
    film: { dir, native: { models: [{ from: relative(dir, input), to: 'mesh.glb', ...(condition ? { condition: { pipe } } : {}) }] } },
    hashJson: v => v, hashTree: () => 'tree', rel: f => relative(dir, f), fileHash: sha, tools: {}, env,
  });
  writeFileSync(bin, '第一版');
  const first = keyOf(true);
  assert.equal(first.cond, sha(bin));
  writeFileSync(bin, '第二版');
  assert.notEqual(keyOf(true).cond, first.cond);
  assert.ok(!Object.hasOwn(keyOf(false), 'cond'));
  assert.ok(!Object.hasOwn(keyOf(true, {}), 'cond'));
  assert.ok(!Object.hasOwn(keyOf(true, { BNE_COND_BIN: join(dir, 'missing') }), 'cond'));
  // 误填成目录时不在算键值这一步报错，留给素材准备去报「工具不可用」。
  assert.ok(!Object.hasOwn(keyOf(true, { BNE_COND_BIN: dir }), 'cond'));
});

test('出片的素材准备缓存：序列帧的原图放在作品外面、放在作品自己的 out/ 里，换掉一张键值都会变', t => {
  const root = mkdtempSync(join(tmpdir(), 'bne-prepare-seq-')), dir = join(root, 'film');
  t.after(() => fsRetryRm(root, { recursive: true, force: true }));
  const ctx = N => ({ film: { dir, native: N }, hashJson, hashTree, rel: f => relative(root, f), fileHash, tools: {}, env: {} });
  for (const [frames, at] of [['../plates', join(root, 'plates')], ['out/plates', join(dir, 'out', 'plates')]]) {
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, '0001.png'), '一');
    const N = { sequences: [{ to: 'plate', frames, output: 'frames' }] }, before = prepareStep.key(ctx(N));
    assert.equal(prepareStep.key(ctx(N)), before);
    writeFileSync(join(at, '0001.png'), '换了一张');
    assert.notEqual(prepareStep.key(ctx(N)), before, frames);
  }
});

test('出片的素材准备缓存：序列帧记的是一个文件夹，第二次照样命中，换掉一张就重做', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bne-prepare-hit-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  const plate = join(dir, 'media', 'plate');
  mkdirSync(plate, { recursive: true });
  writeFileSync(join(plate, '000000.png'), '一');
  writeFileSync(join(dir, 'media', 'prepared.json'), JSON.stringify({ assets: { plate: await hashAsset(plate) } }));
  const ctx = { film: { dir }, outRoot: join(dir, 'out'), run: { id: 'r1' } };
  prepareStep.cacheStore(ctx, 'k');
  assert.deepEqual(await prepareStep.cacheHit(ctx, 'k'), { runId: 'r1' });
  writeFileSync(join(plate, '000000.png'), '二');
  assert.equal(await prepareStep.cacheHit(ctx, 'k'), null);
});
