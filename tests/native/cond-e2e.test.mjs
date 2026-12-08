// 端到端：程序化生成的网格 → 整备 → GLB → 素材准备（结构检查、记哈希）。
// 一条走纯 JS 整备，一条经外置整备工具的适配器（替身用当前可执行文件跑 tests/native/fixtures/cond-eval.cjs）。
// 另守住压力评测的九个网格：tests/eval/ 默认不跑，这一条让默认测试也覆盖到。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decomposeConvexHulls } from '../../engine/form/hull.js';
import { validateGLB } from '../../engine/native/bridge/validate.mjs';
import { conditionMesh, makeStressCase, meshToGlb, runStress } from '../../tools/eval/stress.mjs';

const PREPARE = fileURLToPath(new URL('../../engine/native/prepare.mjs', import.meta.url));
const STAND_IN = fileURLToPath(new URL('./fixtures/cond-eval.cjs', import.meta.url));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function workspace(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'beiming-e2e-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'source'));
  return dir;
}
function prepare(dir, extra = {}) {
  const env = { ...process.env, ...extra };
  if (!extra.BNE_COND_BIN) { delete env.BNE_COND_BIN; delete env.BNE_ALLOW_VERSION; }
  return spawnSync(process.execPath, [PREPARE, dir, '--only', 'models', '--json'], { encoding: 'utf8', env, timeout: 60000 });
}
const film = (dir, model) => writeFileSync(join(dir, 'film.json'), JSON.stringify({ route: 'b', dur: 1, fps: 24, size: [16, 16], native: { models: [model] } }));

test('纯 JS 整备的扫描件带碰撞凸包通过结构检查，素材准备登记它的哈希', t => {
  const dir = workspace(t);
  const m = conditionMesh(makeStressCase(1, 8).mesh);
  const hulls = decomposeConvexHulls(m, { maxHulls: 8, maxVertsPerHull: 32 }).hulls;
  const glb = meshToGlb(m, hulls);
  assert.equal(m.tris.length / 3, 80);
  assert.equal(hulls.length, 1);
  assert.equal(glb.length, 3908);
  writeFileSync(join(dir, 'source', 'asset.glb'), glb);
  film(dir, { from: 'source/asset.glb', to: 'asset.glb', validate: { maxSelfIntersections: 0, checkHulls: { maxVerts: 32 } } });
  const r = prepare(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readFileSync(join(dir, 'media', 'asset.glb')), glb);
  assert.equal(JSON.parse(readFileSync(join(dir, 'media', 'prepared.json'), 'utf8')).assets['asset.glb'], sha256(glb));
});

test('替身外置工具整备原始扫描件，结构检查和素材准备都通过', async t => {
  const dir = workspace(t);
  writeFileSync(join(dir, 'source', 'raw.glb'), meshToGlb(makeStressCase(1, 8).mesh));
  // 适配器在输入目录里以 node eval … 调用替身；这里的 eval 只是转去加载仓库里的替身脚本。
  writeFileSync(join(dir, 'source', 'eval'), `require(${JSON.stringify(STAND_IN)});\n`);
  film(dir, { from: 'source/raw.glb', to: 'asset.glb', condition: { pipe: '| weld()' }, validate: { maxSelfIntersections: 0 } });
  const r = prepare(dir, { BNE_COND_BIN: process.execPath, BNE_ALLOW_VERSION: process.versions.node });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(dir, 'media', 'prepared.json'), 'utf8')).tools.cond, process.versions.node);
  const v = await validateGLB(join(dir, 'media', 'asset.glb'), { maxSelfIntersections: 0 });
  assert.equal(v.sceneTriangles, 80);
  assert.equal(v.topology.valIrr, 0);
  assert.equal(v.topology.sl1k, 0);
  assert.equal(v.topology.zfPct, 0);
});

test('压力评测的九个网格没有不该失败的失败', async () => {
  assert.deepEqual((await runStress({ count: 9, seed: 1 })).unexpected, []);
});
