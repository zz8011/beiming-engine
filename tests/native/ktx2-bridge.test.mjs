// 资产桥的 KTX2 开关：导出时把内嵌的不透明贴图换成 KTX2，回读核对落盘的字节；默认关，关着时输出不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { exportModels } from '../../engine/native/bridge/export.mjs';
import { prepare } from '../../engine/native/prepare.mjs';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';
import { browserOk } from '../ci/browser.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const MODULE = 'tests/native/fixtures/textured-parts.mjs';
const EXT = 'KHR_texture_basisu';
const browser = { skip: !browserOk && '没有可用的无头浏览器（npm run setup）', timeout: 300000 };
const temp = async t => { const d = await mkdtemp(join(tmpdir(), 'bm-ktx2-')); t.after(() => rm(d, { recursive: true, force: true })); return d; };
const jsonOf = glb => JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString());
const run = (asset, dir) => exportModels([asset], { baseDir: root, outDir: dir, timeoutMs: 240000, log: () => {} });
const parts = extra => ({ to: 'parts.glb', module: MODULE, export: 'createTexturedParts', ...extra });
const noParts = async dir => assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.part')), []);

test('开了 ktx2：不透明贴图换成 KTX2，带透明度和宽高不合的留原样并写明原因；回读核对的是落盘的字节', browser, async t => {
  const dir = await temp(t), report = (await run(parts({ ktx2: true }), dir))['parts.glb'];
  const [opaque, glass, odd] = report.ktx2.images;
  assert.deepEqual([opaque.action, opaque.kind, opaque.width, opaque.height], ['ktx2', 'color', 64, 64]);
  assert.equal(glass.action, 'kept'); assert.match(glass.reason, /透明度/);
  assert.equal(odd.action, 'kept'); assert.match(odd.reason, /4 的倍数/);

  const glb = await readFile(join(dir, 'parts.glb')), json = jsonOf(glb);
  assert.deepEqual(json.extensionsRequired, [EXT]);
  assert.deepEqual(json.images.map(i => i.mimeType), ['image/ktx2', 'image/png', 'image/png']);
  assert.throws(() => validateGLBBuffer(glb, {}), /KHR_texture_basisu/);
  assert.equal(validateGLBBuffer(glb, { allowExtensions: [EXT] }).embeddedTextures, 3);
  assert.equal(report.bytes, glb.length);

  assert.match(report.roundTrip.loadedWith, /KTX2Loader/);
  // 导出时材质名带上产物名前缀
  const tex = Object.fromEntries(report.roundTrip.textures.map(x => [x.material.replace(/^parts-/, ''), x]));
  assert.deepEqual(report.roundTrip.textures.map(x => x.material).sort(), ['parts-glass', 'parts-odd', 'parts-opaque']);
  assert.deepEqual([tex.opaque.slot, tex.opaque.width, tex.opaque.height, tex.opaque.compressed, tex.opaque.levels], ['map', 64, 64, true, 7]);
  // 压缩有损：和转换前不会逐像素相同，但画反了、贴错位置时远低于 30 dB
  assert.ok(tex.opaque.psnr >= 30 && tex.opaque.psnr < 99, `psnr ${tex.opaque.psnr}`);
  // 留原样的两张不是压缩贴图，不比画质
  assert.deepEqual([tex.glass.compressed, tex.glass.psnr, tex.odd.compressed, tex.odd.psnr], [false, null, false, null]);
  await noParts(dir);
});

test('不开 ktx2：报告和文件里都没有 KTX2 的痕迹', browser, async t => {
  const dir = await temp(t), report = (await run(parts(), dir))['parts.glb'];
  assert.equal(report.ktx2, undefined);
  assert.doesNotMatch(JSON.stringify(report), /ktx2|basis/i);
  const json = jsonOf(await readFile(join(dir, 'parts.glb')));
  assert.equal(json.extensionsRequired, undefined);
  assert.deepEqual(json.images.map(i => i.mimeType), ['image/png', 'image/png', 'image/png']);
});

test('ktx2 和 lods 一起用：每一级都换了贴图并通过结构检查', browser, async t => {
  const dir = await temp(t);
  const report = (await run({ to: 'ball.glb', module: MODULE, export: 'createTexturedBall', lods: [0.5, 0.25], ktx2: true }, dir))['ball.glb'];
  assert.deepEqual(report.lods.map(l => [l.to, l.triangles, l.ktx2Images]), [['ball.lod1.glb', 736, 1], ['ball.lod2.glb', 368, 1]]);
  for (const [name, triangles] of [['ball.glb', 1472], ['ball.lod1.glb', 736], ['ball.lod2.glb', 368]]) {
    const glb = await readFile(join(dir, name)), json = jsonOf(glb);
    assert.deepEqual(json.extensionsRequired, [EXT], name);
    assert.deepEqual(json.images.map(i => i.mimeType), ['image/ktx2'], name);
    assert.equal(validateGLBBuffer(glb, { allowExtensions: [EXT] }).sceneTriangles, triangles, name);
  }
  await noParts(dir);
});

test('命令行 --ktx2 等于条目里写 ktx2', browser, async t => {
  const dir = await temp(t), out = join(dir, 'ball.glb');
  const r = spawnSync(process.execPath, ['engine/native/bridge/export.mjs', '--module', MODULE, '--export', 'createTexturedBall', '--out', out, '--ktx2', '--json'],
    { cwd: root, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, true);
  assert.deepEqual(jsonOf(await readFile(out)).extensionsRequired, [EXT]);
});

test('ktx2 只认布尔；外部模型不支持 ktx2', async t => {
  const dir = await temp(t);
  await assert.rejects(run(parts({ ktx2: 'yes' }), dir), { exitCode: 4, code: 'contract.model-entry' });
  await mkdir(join(dir, 'film'));
  await writeFile(join(dir, 'film', 'x.glb'), 'x');
  await writeFile(join(dir, 'film', 'film.json'), JSON.stringify({ route: 'b', fps: 24, size: [64, 64], dur: 1, native: { models: [{ to: 'x.glb', from: 'x.glb', ktx2: true }] } }));
  await assert.rejects(prepare(join(dir, 'film'), { only: ['models'] }), { exitCode: 4, code: 'contract.model-entry' });
  await assert.rejects(stat(join(dir, 'film', 'media', 'x.glb')), { code: 'ENOENT' });
});
