// 光路通道对拍（lightpaths.mjs）的测试。纯逻辑部分任何机器都跑。端到端部分用一个自己构造的小参考目录把工具跑通：场景包是一块哑光的
// 背板、一块带高光的板、一块自发光的板加一盏矩形面光，「参考包」由核心自己换一组种子出（不是标准答案机的，只验工具的读法、门与负对照）。
// 没有编好的渲染程序又没设 BEIMING_CHASSIS_E2E=1 就跳过；负对照要另编两份渲染程序，只在 BEIMING_CHASSIS_E2E=1 时跑。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { writeExr } from '../../../../core/comp/exr.mjs';
import { hdrFlip } from '../../../verify/hdrflip.mjs';
import { LIGHT_PATHS } from '../caps.mjs';
import { OUT, PRESETS, buildRenderer, sourceKey } from './build.mjs';
import { SEEDS, renderPasses } from './harness.mjs';
import { COLORS, NEGATIVES, composition, lightPathGates, lightPathPoints, readLightPathRef, runLightPaths } from './lightpaths.mjs';
import { IDENTITY, movingPack, translate, writePack } from './scenepack.mjs';

const E2E = process.env.BEIMING_CHASSIS_E2E === '1';
const tmp = (t, name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), name)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('取值点：只收参考包清单带光路通道的，按（场景包, 帧）归组，八层都要验；缺层、参考包清单不在的记漏判；同一组指向不同参考包时拒收', async (t) => {
  const root = tmp(t, 'lightpaths-cov-');
  const ref = (address, channels) => { fs.mkdirSync(path.join(root, 'refs', address), { recursive: true }); fs.writeFileSync(path.join(root, 'refs', address, 'ref.json'), JSON.stringify({ channels })); };
  ref('a', ['color', ...LIGHT_PATHS, 'lightgroup:key']);
  ref('b', ['color', 'lightgroup:key']);
  ref('part', ['color', 'diffuseDirect', 'emission']);
  const pt = (id, pack, frame, r) => ({ id, params: {}, scenePackDir: `scene-packs/${pack}`, frame, size: [8, 4], ref: r });
  const write = (points) => fs.writeFileSync(path.join(root, 'coverage.json'), JSON.stringify({ points }));
  write([pt('lp/1', 'h', 0, 'a'), pt('lp/2', 'h', 0, 'a'), pt('l4/x', 'p', 0, 'b'), pt('lp/3', 'q', 2, 'gone'), pt('lp/4', 'r', 0, 'part')]);
  const got = lightPathPoints(root);
  assert.deepEqual(got.points.map((g) => [g.pack, g.frame, g.ref, g.ids, g.channels]), [['h', 0, 'a', ['lp/1', 'lp/2'], LIGHT_PATHS]]);
  assert.deepEqual(got.missing, [
    { pack: 'q', frame: 2, reason: '参考包清单 refs/gone/ref.json 不在' },
    { pack: 'r', frame: 0, reason: '参考包 refs/part 缺光路通道：diffuseIndirect、glossyDirect、glossyIndirect、transmissionDirect、transmissionIndirect、environment' },
  ]);
  write([pt('lp/1', 'h', 0, 'a'), pt('lp/5', 'h', 1, 'b')]);
  assert.deepEqual(lightPathPoints(root).missing, [{ pack: 'h', frame: 1, reason: `参考包 refs/b 缺光路通道：${LIGHT_PATHS.join('、')}` }], '同一包另一帧退化成只剩 color 也记漏判');
  write([pt('l4/x', 'p', 0, 'b')]);
  assert.deepEqual(lightPathPoints(root).missing, [{ pack: null, frame: null, reason: '根目录里没有一个带光路通道的取值点' }]);
  const empty = await runLightPaths({ root, negative: false });
  assert.deepEqual([empty.ok, empty.rows.length, empty.missing.length], [false, 0, 1], '没有可验点时照样出报告、不算过');
  ref('c', ['color', ...LIGHT_PATHS]);
  write([pt('lp/1', 'h', 0, 'a'), pt('lp/2', 'h', 0, 'c')]);
  assert.throws(() => lightPathPoints(root), /指向不同的参考包/);
});

test('取值点：没有 coverage.json 时从 jobs.json 与 refs-results.jsonl 读，结果表同一包同一帧取最后一行；没有结果的记漏判', (t) => {
  const root = tmp(t, 'lightpaths-jobs-');
  const ref = (address, channels) => { fs.mkdirSync(path.join(root, 'refs', address), { recursive: true }); fs.writeFileSync(path.join(root, 'refs', address, 'ref.json'), JSON.stringify({ channels })); };
  ref('a', ['color', 'diffuseDirect']);
  ref('b', ['color', ...LIGHT_PATHS]);
  assert.throws(() => lightPathPoints(root), /没有 coverage.json/);
  fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify([
    { pack: 'h', frame: 0, size: [8, 4], points: [{ id: 'lp/1', params: {} }] },
    { pack: 'q', frame: 0, size: [8, 4], points: [{ id: 'lp/2', params: {} }] },
    { pack: 'old', frame: 0, size: [8, 4], points: [{ id: 'lp/3', params: {} }] },
  ]));
  ref('colorOnly', ['color']);
  fs.writeFileSync(path.join(root, 'refs-results.jsonl'), ['{"pack":"h","frame":0,"address":"a"}', '{"pack":"h","frame":0,"address":"b"}', '{"pack":"old","frame":0,"address":"colorOnly"}', ''].join('\n'));
  const got = lightPathPoints(root);
  assert.deepEqual(got.points.map((g) => [g.pack, g.frame, g.size, g.ref, g.ids, g.channels]), [['h', 0, [8, 4], 'b', ['lp/1'], LIGHT_PATHS]]);
  assert.deepEqual(got.missing, [
    { pack: 'q', frame: 0, reason: 'refs-results.jsonl 里没有这一包这一帧的结果' },
    { pack: 'old', frame: 0, reason: `参考包 refs/colorOnly 缺光路通道：${LIGHT_PATHS.join('、')}` },
  ]);
});

test('口径差：三类（直接 + 间接）× 表面颜色 + 自发光 + 背景对 color；缺一层是 null', () => {
  const v = (...x) => Float32Array.from(x);
  const layers = {
    diffuseDirect: v(1, 2, 0), diffuseIndirect: v(1, 0, 0), diffuseColor: v(0.5, 0.5, 0),
    glossyDirect: v(4, 0, 0), glossyIndirect: v(0, 0, 0), glossyColor: v(0.25, 0, 0),
    transmissionDirect: v(0, 0, 0), transmissionIndirect: v(0, 0, 0), transmissionColor: v(0, 0, 0),
    emission: v(0, 0, 3), environment: v(0, 1, 0), color: v(2, 2, 3),
  };
  assert.deepEqual(composition(layers), { rel: 0, meanAbsOverMean: 0 });
  layers.color = v(2, 2, 2);
  const c = composition(layers);
  assert.ok(Math.abs(c.rel - 1 / 6) < 1e-12 && Math.abs(c.meanAbsOverMean - 1 / 6) < 1e-12, JSON.stringify(c));
  delete layers.glossyColor;
  assert.equal(composition(layers), null);
});

test('全黑的一层：参考包全黑时不过门，核心也全黑才算过；负对照的注入在源码里各恰好一处', () => {
  const zeros = () => new Float32Array(3 * 8 * 8);
  const seeds = SEEDS.map(zeros), cores = SEEDS.map(zeros);
  assert.equal(lightPathGates(8, 8, cores, seeds, {}).ok, true);
  assert.equal(lightPathGates(8, 8, cores, seeds, {}).floor.status, 'black');
  cores[3][5] = 1e-3;
  assert.equal(lightPathGates(8, 8, cores, seeds, {}).ok, false);
  assert.equal(NEGATIVES.length, 2);
  for (const n of NEGATIVES) for (const i of n.inject) assert.equal(fs.readFileSync(path.join(OUT, '..', '..', 'beiming', 'sources', 'core', i.file), 'utf8').split(i.from).length, 2, `${n.name}：${i.file} 里要恰好有一处「${i.from}」`);
});

test('参考包读法：收敛图与种子里缺清单列的光路通道就报错，三层表面颜色没有不算错', (t) => {
  const root = tmp(t, 'lightpaths-ref-');
  const dir = path.join(root, 'refs', 'r');
  fs.mkdirSync(dir, { recursive: true });
  const plane = () => new Float32Array(4);
  const exr = (names) => writeExr({ width: 2, height: 2, compression: 0, channels: Object.fromEntries(names.flatMap((n) => ['R', 'G', 'B'].map((k) => [`${n}.${k}`, plane()]))) });
  fs.writeFileSync(path.join(dir, 'ref.json'), JSON.stringify({ channels: ['color', 'diffuseDirect'], files: ['seed00.exr', 'converged.exr'] }));
  fs.writeFileSync(path.join(dir, 'seed00.exr'), exr(['color', 'diffuseDirect']));
  fs.writeFileSync(path.join(dir, 'converged.exr'), exr(['color', 'diffuseDirect', ...COLORS]));
  const r = readLightPathRef(root, 'r');
  assert.deepEqual(Object.keys(r.seeds[0].layers), ['color', 'diffuseDirect']);
  assert.deepEqual(Object.keys(r.converged.layers), ['color', 'diffuseDirect', ...COLORS]);
  fs.writeFileSync(path.join(dir, 'seed00.exr'), exr(['color']));
  assert.throws(() => readLightPathRef(root, 'r'), /没有 diffuseDirect 这一层/);
});

// ------------------------------------------------------------------------------------------------ 端到端

/** 自己构造的场景包：z = -1 的哑光背板（四周露出背景）、z = 0 的高光板与自发光板，板前 2 m 一盏矩形面光 */
function lightPathsScenePack() {
  const quad = (name, x0, y0, x1, y1, z) => ({ name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] });
  const meshes = [quad('back', -1, -0.8, 1, 0.8, -1), quad('glossy', -0.7, -0.5, 0.2, 0.4, 0), quad('glow', 0.4, -0.2, 0.7, 0.2, 0)];
  const manifest = {
    format: 'scene-pack/0.1', id: 'pack:chassis-lightpaths@1', units: { meter: 1, up: 'Y', hand: 'right' },
    geometry: { file: 'geometry.glb', meshes: meshes.map((m) => ({ name: m.name, tris: 2, attrs: ['position', 'cornerNormal'] })) },
    instances: { file: 'instances.u32', shape: [3, 4], names: ['back', 'glossy', 'glow'], class: ['part', 'part', 'part'] },
    materials: [
      { name: 'matte', closure: 'surface', params: { baseColor: [0.6, 0.5, 0.4], metallic: 0, roughness: 1 } },
      { name: 'glossy', closure: 'surface', params: { baseColor: [0.2, 0.3, 0.8], metallic: 0, roughness: 0.25 } },
      { name: 'glow', closure: 'surface', params: { baseColor: [0.1, 0.1, 0.1], metallic: 0, roughness: 1, emissionColor: [1, 0.6, 0.3], emissionStrength: 4 } },
    ],
    lights: [{ name: 'key', type: 'area-rect', size: [1, 1], watts: 30, color: [1, 1, 1], visibleToCamera: false }],
    world: { color: [0.2, 0.25, 0.3], visibleToCamera: true },
    camera: { type: 'persp', near: 0.05, far: 50 },
    frames: {
      count: 1,
      instances: { file: 'frames/instances.f32', shape: [1, 3, 16], fields: ['mat16'] },
      camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
      lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
    },
    source: { exporter: 'chassis/lightpaths@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
  };
  return { manifest, meshes, rows: [[0, 0, 1, 0], [1, 1, 2, 0], [2, 2, 3, 0]], tables: { instances: [...IDENTITY, ...IDENTITY, ...IDENTITY], camera: [...translate(0, 0, 3), 0.6], lights: translate(0, 0, 2) } };
}

/** 参考目录：核心换一组种子（1000 起）出 16 个种子与一张 16 倍采样的「收敛图」，照参考包的写法写成 EXR */
function selfReference(bin, root, { size, spp }) {
  const pack = 'lp-self', address = 'self';
  writePack(path.join(root, 'scene-packs', pack), lightPathsScenePack());
  const [w, h] = size, n = w * h, override = { energyCompensation: 1, maxBounces: 8, maxDiffuseBounces: 8, maxGlossyBounces: 8, maxTransmissionBounces: 8 };
  const exr = (layers) => writeExr({
    width: w, height: h, compression: 0,
    channels: Object.fromEntries(Object.entries(layers).filter(([k]) => k === 'color' || LIGHT_PATHS.includes(k) || COLORS.includes(k)).flatMap(([k, v]) => ['R', 'G', 'B'].map((c, j) => [`${k}.${c}`, Float32Array.from({ length: n }, (_, i) => v[3 * i + j])]))),
  });
  const render = (seed, s) => renderPasses(bin, path.join(root, 'scene-packs', pack), { frame: 0, size, spp: s, seed, override, args: ['--light-paths'] }).layers;
  const dir = path.join(root, 'refs', address);
  fs.mkdirSync(dir, { recursive: true });
  const seeds = SEEDS.map((k) => render(1000 + k, spp));
  const files = seeds.map((l, k) => { const f = `seed${String(k).padStart(2, '0')}.exr`; fs.writeFileSync(path.join(dir, f), exr(l)); return f; });
  fs.writeFileSync(path.join(dir, 'converged.exr'), exr(render(999, spp * 16)));
  const floor = hdrFlip({ width: w, height: h, data: seeds[0].color, channels: 3 }, { width: w, height: h, data: seeds[1].color, channels: 3 }).value;
  fs.writeFileSync(path.join(dir, 'ref.json'), JSON.stringify({
    format: 'ref-pack/0.1', ref: `oracle/${pack}/f0000/physical/self`, samples: spp, channels: ['color', ...LIGHT_PATHS], files: [...files, 'converged.exr'],
    floor: { rerunBitExact: true, seedVsSeedPsnr: 40, seedVsSeedFlipMean: floor }, bounces: { max: 7, diffuse: 7, glossy: 7, transmission: 7 },
  }));
  fs.writeFileSync(path.join(root, 'coverage.json'), JSON.stringify({ points: [{ id: 'lp/self', params: {}, scenePackDir: `scene-packs/${pack}`, frame: 0, size, ref: address }] }));
}

const built = () => fs.existsSync(path.join(OUT, 'bin', `core-render-${sourceKey([])}${process.platform === 'win32' ? '.exe' : ''}`));

test('端到端：自己构造的参考目录，八个光路通道两道门都过、两侧口径差在 1e-5 以内；负对照（BEIMING_CHASSIS_E2E=1 时）都判不过', { timeout: 3_600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const root = tmp(t, 'lightpaths-self-');
  let rep;
  try {
    selfReference(buildRenderer().bin, root, { size: [64, 48], spp: 64 });
    rep = await runLightPaths({ root, negative: E2E, log: (s) => t.diagnostic(s) });
  } catch (e) {
    if (e.missing && !E2E) { t.skip(`缺：${e.missing}`); return; }
    throw e;
  }
  const [row] = rep.rows;
  assert.deepEqual(rep.missing, []);
  for (const c of row.channels) t.diagnostic(`${c.name}: ${c.floor.status} ${c.floor.value.toExponential(2)}/${c.floor.threshold?.toExponential(2)} Welch ${c.welch?.pass}`);
  assert.deepEqual(row.channels.map((c) => c.name), LIGHT_PATHS);
  assert.ok(row.ok, '核心对自己换种子出的参考目录，光路通道两道门有不过的');
  assert.deepEqual(row.channels.filter((c) => c.floor.status === 'black').map((c) => c.name), ['transmissionDirect', 'transmissionIndirect'], '移植的闭包不透射：只有透射两层全黑');
  assert.ok(row.composition.core.rel < 1e-5 && row.composition.oracle.rel < 1e-5, JSON.stringify(row.composition));
  for (const n of rep.negatives) assert.ok(n.caught, `负对照 ${n.name} 判不出`);
  if (E2E) assert.equal(rep.negatives.length, NEGATIVES.length);
});

const rgbaToRgb = (buf) => {
  assert.equal(buf.byteLength % 16, 0, `RGBA 缓冲字节数非 16 的倍数：${buf.byteLength}`);
  const f = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const n = f.length / 4;
  const out = Buffer.allocUnsafe(n * 3 * 4);
  const o = new Float32Array(out.buffer, out.byteOffset, n * 3);
  for (let i = 0; i < n; i++) {
    o[3 * i] = f[4 * i];
    o[3 * i + 1] = f[4 * i + 1];
    o[3 * i + 2] = f[4 * i + 2];
  }
  return out;
};

const readLightPathLayers = (dir, width, height, tag, { allowBlack = false } = {}) => {
  const expectedRgb = 3 * width * height;
  const layers = {};
  for (const k of ['color', ...LIGHT_PATHS, ...COLORS]) {
    const raw = fs.readFileSync(path.join(dir, `${k}.f32`));
    if (k === 'color') {
      assert.equal(raw.byteLength, 4 * width * height * 4, `${tag}：color.f32 字节数不符`);
      const rgba = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
      for (let i = 0; i < rgba.length; i++) assert.ok(Number.isFinite(rgba[i]), `${tag}：color.f32[${i}] 非有限值 ${rgba[i]}`);
    }
    const buf = k === 'color' ? rgbaToRgb(raw) : raw;
    const arr = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    assert.equal(arr.length, expectedRgb, `${tag}：层 ${k} 长度 ${arr.length} != ${expectedRgb}`);
    for (let i = 0; i < arr.length; i++) assert.ok(Number.isFinite(arr[i]), `${tag}：层 ${k}[${i}] 非有限值 ${arr[i]}`);
    layers[k] = arr;
  }
  const comp = composition(layers);
  if (!allowBlack) {
    assert.ok(comp !== null && comp.rel !== null && Number.isFinite(comp.rel) && comp.rel < 1e-5, `${tag}：光路能量守恒超限 ${JSON.stringify(comp)}`);
  } else {
    assert.ok(comp !== null && (comp.rel === null || (Number.isFinite(comp.rel) && comp.rel < 1e-5)), `${tag}：光路能量守恒超限 ${JSON.stringify(comp)}`);
  }
  let maxErr = 0;
  for (let i = 0; i < expectedRgb; i++) {
    const recon =
      (layers.diffuseDirect[i] + layers.diffuseIndirect[i]) * layers.diffuseColor[i] +
      (layers.glossyDirect[i] + layers.glossyIndirect[i]) * layers.glossyColor[i] +
      (layers.transmissionDirect[i] + layers.transmissionIndirect[i]) * layers.transmissionColor[i] +
      layers.emission[i] +
      layers.environment[i];
    const err = Math.abs(recon - layers.color[i]) / Math.max(1.0, Math.abs(layers.color[i]));
    assert.ok(Number.isFinite(err), `${tag}：逐通道重组误差非有限 ${err}`);
    if (err > maxErr) maxErr = err;
  }
  assert.ok(Number.isFinite(maxErr) && maxErr < 1e-5, `${tag}：逐像素逐通道光路重组差超限 ${maxErr}`);
  return { layers, comp, maxErr };
};

const probeDeviceHwrt = (bin) => {
  const env = { ...process.env };
  delete env.THREERT_HWRT;
  const infoRes = spawnSync(bin, ['info'], { encoding: 'utf8', env });
  assert.equal(infoRes.status, 0, infoRes.stderr);
  return JSON.parse(infoRes.stdout.trim()).hwrt;
};

test('端到端：一趟合流派发（固定批大小），带不带光路通道的颜色、辅助层与灯组逐位相同（含单/双边夹取、滤光泽、透明底与快门，硬件与软件求交）', { timeout: 600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);

  const root = tmp(t, 'lightpaths-single-pass-');
  const staticDir = path.join(root, 'pack-static');
  const transparentDir = path.join(root, 'pack-transparent');
  const movingDir = path.join(root, 'pack-moving');
  writePack(staticDir, lightPathsScenePack());
  const trPack = lightPathsScenePack();
  trPack.manifest.world = { ...trPack.manifest.world, visibleToCamera: false };
  writePack(transparentDir, trPack);
  writePack(movingDir, movingPack({ count: 3, board: (k) => translate(k * 0.4, 0, 0), camera: () => translate(0, 0, 3) }));

  const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

  // 固定 BEIMING_CORE_BATCH=64：静态 16 spp（1 批）plain=3/2、aux=4/3、lp=4/3；4 步快门 12 spp plain=10/5、aux=11/6、lp=11/6
  const cases = [
    { name: 'static', pack: staticDir, width: 64, height: 48, spp: 16, opts: {}, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'clamp-both-filter', pack: staticDir, width: 64, height: 48, spp: 16, opts: { clampDirect: 4.0, clampIndirect: 2.0, pixelFilter: 'blackman-harris', filterWidth: 1.5 }, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'clamp-direct-only', pack: staticDir, width: 64, height: 48, spp: 16, opts: { clampDirect: 4.0 }, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'clamp-indirect-only', pack: staticDir, width: 64, height: 48, spp: 16, opts: { clampIndirect: 2.0 }, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'filter-glossy', pack: staticDir, width: 64, height: 48, spp: 16, opts: { filterGlossy: 0.5 }, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'transparent-bg', pack: transparentDir, width: 64, height: 48, spp: 16, opts: {}, expectPlain: [3, 2], expectAux: [4, 3] },
    { name: 'shutter', pack: movingDir, width: 64, height: 36, spp: 12, opts: { shutterAngle: 180, shutterSamples: 4 }, expectPlain: [10, 5], expectAux: [11, 6] },
  ];

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    let staticColorRaw = null;
    try {
      const ready = JSON.parse((await lines.next()).value);
      assert.equal(ready.ready, true);
      const runJob = async (body) => {
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', frame: 0, seed: 7, denoise: false, ...body })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return res.stats.timings_ms;
      };
      for (const c of cases) {
        const dPlain = path.join(root, `${mode}-${c.name}-plain`);
        const dAux = path.join(root, `${mode}-${c.name}-aux`);
        const dLp = path.join(root, `${mode}-${c.name}-lp`);
        for (const d of [dPlain, dAux, dLp]) fs.mkdirSync(d, { recursive: true });
        const hdrPlain = path.join(dPlain, 'color.f32');
        const tPlain = await runJob({ pack: c.pack, width: c.width, height: c.height, spp: c.spp, out: path.join(dPlain, 'o.png'), hdr: hdrPlain, ...c.opts });
        const tAux = await runJob({ pack: c.pack, width: c.width, height: c.height, spp: c.spp, out: path.join(dAux, 'o.png'), passes: dAux, ...c.opts });
        const tLp = await runJob({ pack: c.pack, width: c.width, height: c.height, spp: c.spp, out: path.join(dLp, 'o.png'), passes: dLp, lightPaths: true, ...c.opts });

        assert.deepEqual([tPlain.submits, tPlain.syncs], c.expectPlain, `${mode}/${c.name}：plain 提交/同步次数异常`);
        assert.deepEqual([tAux.submits, tAux.syncs], c.expectAux, `${mode}/${c.name}：aux 提交/同步次数异常`);
        assert.deepEqual([tLp.submits, tLp.syncs], c.expectAux, `${mode}/${c.name}：开光路通道多跑了 GPU 派发`);

        const cPlain = fs.readFileSync(hdrPlain);
        const cAuxRaw = fs.readFileSync(path.join(dAux, 'color.f32'));
        const cLpRaw = fs.readFileSync(path.join(dLp, 'color.f32'));
        assert.equal(sha(rgbaToRgb(cAuxRaw)), sha(cPlain), `${mode}/${c.name}：aux 与 plain 颜色不一致`);
        assert.equal(sha(rgbaToRgb(cLpRaw)), sha(cPlain), `${mode}/${c.name}：lightPaths 与 plain 颜色不一致`);
        assert.equal(Buffer.compare(cLpRaw, cAuxRaw), 0, `${mode}/${c.name}：lightPaths 与 aux 的 color.f32 有字节差异`);

        for (const f of fs.readdirSync(dAux).filter((x) => x.endsWith('.f32') || x.endsWith('.u32'))) {
          assert.equal(Buffer.compare(fs.readFileSync(path.join(dLp, f)), fs.readFileSync(path.join(dAux, f))), 0, `${mode}/${c.name}：公共层 ${f} 有字节差异`);
        }

        readLightPathLayers(dLp, c.width, c.height, `${mode}/${c.name}`);

        if (c.name === 'static') {
          staticColorRaw = cLpRaw;
        } else if (c.name === 'filter-glossy') {
          assert.ok(staticColorRaw !== null && Buffer.compare(cLpRaw, staticColorRaw) !== 0, `${mode}：filterGlossy 未改变选定场景输出`);
        } else if (c.name === 'transparent-bg') {
          const rgba = new Float32Array(cLpRaw.buffer, cLpRaw.byteOffset, cLpRaw.byteLength / 4);
          let zeroAlpha = 0, opaqueAlpha = 0;
          for (let i = 0; i < c.width * c.height; i++) {
            const a = rgba[4 * i + 3];
            if (a === 0) zeroAlpha++;
            else if (a > 0) opaqueAlpha++;
          }
          assert.ok(zeroAlpha > 0 && opaqueAlpha > 0, `${mode}：transparent-bg 应同时含零 alpha 与不透明像素（zero=${zeroAlpha}, opaque=${opaqueAlpha}）`);
        }
      }
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});

test('端到端：带倒角粗糙电介质首弹有效高光不漏进 diffuseDirect（含 is_eval=true 负对照锁定检出能力）', { timeout: 600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-bevel-dielectric-');
  const deg = (d) => (d * Math.PI) / 180;
  const n38 = [Math.sin(deg(38)), 0, Math.cos(deg(38))];
  const nSide = [Math.sin(deg(-82)), 0, Math.cos(deg(-82))];
  const dx = -Math.cos(deg(82)) * 2.0;
  const dz = -Math.sin(deg(82)) * 2.0;
  const wedge = {
    name: 'wedge',
    positions: [0, -0.6, 0, 1.2, -0.6, 0, 1.2, 0.6, 0, 0, 0.6, 0, dx, -0.6, dz, 0, -0.6, 0, 0, 0.6, 0, dx, 0.6, dz],
    normals: [...n38, ...n38, ...n38, ...n38, ...nSide, ...nSide, ...nSide, ...nSide],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  const emitter = {
    name: 'emitter',
    positions: [-2.6, -1.5, 0.4, -0.9, -1.5, 2.2, -0.9, 1.5, 2.2, -2.6, 1.5, 0.4],
    normals: Array(4).fill([0.7, 0, -0.7]).flat(),
    indices: [0, 2, 1, 0, 3, 2],
  };
  const makeBevelPack = (baseColor, specularIorLevel = 1.0) => ({
    manifest: {
      format: 'scene-pack/0.1', id: 'pack:chassis-bevel-diel@1', units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: [{ name: 'wedge', tris: 4, attrs: ['position', 'cornerNormal'] }, { name: 'emitter', tris: 2, attrs: ['position', 'cornerNormal'] }] },
      instances: { file: 'instances.u32', shape: [2, 4], names: ['wedge', 'emitter'], class: ['part', 'part'] },
      materials: [
        { name: 'bevel-diel', closure: 'surface', params: { baseColor, metallic: 0, roughness: 0.35, specularIorLevel }, pattern: [{ node: 'bevel', radius: 0.9, samples: 8, out: 'normal' }] },
        { name: 'emit', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1, emissionColor: [1, 0.8, 0.6], emissionStrength: 15 } },
      ],
      lights: [{ name: 'off', type: 'point', watts: 0, color: [1, 1, 1], visibleToCamera: false }],
      world: { color: [0, 0, 0], visibleToCamera: true },
      camera: { type: 'persp', near: 0.05, far: 50 },
      frames: {
        count: 1,
        instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/lightpaths@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes: [wedge, emitter],
    rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
    tables: { instances: [...IDENTITY, ...IDENTITY], camera: [...translate(0.35, 0, 2.2), 0.5], lights: translate(0, 3, 3) },
  });

  const pureGlossyDir = path.join(root, 'p-pure-glossy');
  const tinyDiffDir = path.join(root, 'p-tiny-diff');
  const pureDiffDir = path.join(root, 'p-pure-diff');
  writePack(pureGlossyDir, makeBevelPack([0, 0, 0], 1.0));
  writePack(tinyDiffDir, makeBevelPack([0.01, 0.01, 0.01], 1.0));
  writePack(pureDiffDir, makeBevelPack([0.5, 0.5, 0.5], 0.0));

  const readF32 = (dir, name) => {
    const b = fs.readFileSync(path.join(dir, `${name}.f32`));
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  };

  const measureBevel = async (renderBin, mode, prefix) => {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(renderBin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (pack, tag, extra = {}) => {
        const dir = path.join(root, `${prefix}-${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack, frame: 0, width: 32, height: 32, spp: 128, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${prefix}/${mode}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      const pureG = await run(pureGlossyDir, 'pg', { lightPaths: true });
      const tinyAux = await run(tinyDiffDir, 'td-aux', { lightPaths: false });
      const tinyLp = await run(tinyDiffDir, 'td-lp', { lightPaths: true });
      const pureD = await run(pureDiffDir, 'pd', { lightPaths: true });

      assert.deepEqual([tinyLp.timings.submits, tinyLp.timings.syncs], [tinyAux.timings.submits, tinyAux.timings.syncs], `${prefix}/${mode}：倒角场景多跑了派发`);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(tinyLp.dir, 'color.f32')), fs.readFileSync(path.join(tinyAux.dir, 'color.f32'))), 0, `${prefix}/${mode}：倒角场景颜色有位差`);
      readLightPathLayers(tinyLp.dir, 32, 32, `${prefix}/${mode}/tiny`);

      const gdPure = readF32(pureG.dir, 'glossyDirect');
      const gdTiny = readF32(tinyLp.dir, 'glossyDirect');
      const ddTiny = readF32(tinyLp.dir, 'diffuseDirect');
      const ddPure = readF32(pureD.dir, 'diffuseDirect');

      let sumGdPure = 0, sumGdTiny = 0, sumDdTiny = 0, sumDdPure = 0, maxDdTiny = 0;
      for (let y = 0; y < 32; y++) {
        for (let x = 6; x <= 8; x++) {
          const i = 3 * (y * 32 + x);
          sumGdPure += gdPure[i];
          sumGdTiny += gdTiny[i];
          sumDdTiny += ddTiny[i];
          sumDdPure += ddPure[i];
          if (ddTiny[i] > maxDdTiny) maxDdTiny = ddTiny[i];
        }
      }
      assert.ok(sumGdPure > 0 && sumDdPure > 0, `${prefix}/${mode}：倒角参考条带为空`);
      return { gdRatio: sumGdTiny / sumGdPure, ddRatio: sumDdTiny / sumDdPure, maxDdTiny };
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  };

  const bevelGateOk = (m) => m.gdRatio > 0.97 && m.gdRatio < 1.03 && m.ddRatio > 0.85 && m.ddRatio < 1.15 && m.maxDdTiny < 6.0;

  for (const mode of ['default', 'swrt']) {
    const m = await measureBevel(bin, mode, 'prod');
    t.diagnostic(`${mode} bevel strip x=6..8: gdTiny/gdPure=${m.gdRatio.toFixed(4)} ddTiny/ddPure=${m.ddRatio.toFixed(4)} maxDdTiny=${m.maxDdTiny.toFixed(3)}`);
    assert.ok(m.gdRatio > 0.97 && m.gdRatio < 1.03, `${mode}：倒角高光层丢失（gdTiny/gdPure=${m.gdRatio}）`);
    assert.ok(m.ddRatio > 0.85 && m.ddRatio < 1.15, `${mode}：高光能量错漏进 diffuseDirect（ddTiny/ddPure=${m.ddRatio}）`);
    assert.ok(m.maxDdTiny < 6.0, `${mode}：倒角边缘 diffuseDirect 异常尖峰 ${m.maxDdTiny}（发光面辐亮度仅 15）`);
  }

  if (E2E) {
    const badBin = buildRenderer({
      inject: [{
        file: 'path/shaders/integrator.wgsl',
        from: 'bump_shadowing_term(Ns, c.N, wo, false, c.kind == CLOSURE_BSDF_DIFFUSE)',
        to: 'bump_shadowing_term(Ns, c.N, wo, true, c.kind == CLOSURE_BSDF_DIFFUSE)',
      }],
    }).bin;
    const neg = await measureBevel(badBin, 'default', 'neg-iseval-true');
    t.diagnostic(`neg-iseval-true bevel strip x=6..8: gdTiny/gdPure=${neg.gdRatio.toFixed(4)} ddTiny/ddPure=${neg.ddRatio.toFixed(4)} maxDdTiny=${neg.maxDdTiny.toFixed(3)}`);
    assert.ok(!bevelGateOk(neg), `is_eval=true 负对照未被倒角门禁拦住：${JSON.stringify(neg)}`);
  }
});

test('端到端：光滑电介质（roughness=0）首弹奇异镜面反射保留漫反射份额、单趟派发且颜色逐位相同', { timeout: 300_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-smooth-dielectric-');
  const quad = (name, x0, y0, x1, y1, z, nz) => ({ name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], normals: Array(4).fill([0, 0, nz]).flat(), indices: [0, 1, 2, 0, 2, 3] });
  const half = 0.025;
  const packDir = path.join(root, 'pack-smooth-diel');
  writePack(packDir, {
    manifest: {
      format: 'scene-pack/0.1', id: 'pack:chassis-smooth-diel@1', units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: [{ name: 'mirror', tris: 2, attrs: ['position', 'cornerNormal'] }, { name: 'emit', tris: 2, attrs: ['position', 'cornerNormal'] }] },
      instances: { file: 'instances.u32', shape: [2, 4], names: ['mirror', 'emit'], class: ['part', 'part'] },
      materials: [
        { name: 'smooth-diel', closure: 'surface', params: { baseColor: [0.8, 0.6, 0.4], metallic: 0, roughness: 0, specularIorLevel: 0.5 } },
        { name: 'emit', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1, emissionColor: [1, 1, 1], emissionStrength: 1e6 } },
      ],
      lights: [{ name: 'off', type: 'point', watts: 0, color: [1, 1, 1], visibleToCamera: false }],
      world: { color: [0, 0, 0], visibleToCamera: true },
      camera: { type: 'persp', near: 0.05, far: 50 },
      frames: {
        count: 1,
        instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/lightpaths@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes: [quad('mirror', -2, -2, 2, 2, 0, 1), quad('emit', -half, -half, half, half, 2.5, -1)],
    rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
    tables: { instances: [...IDENTITY, ...IDENTITY], camera: [...translate(0, 0, 2.0), 0.01], lights: translate(0, 3, 3) },
  });

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (tag, extra = {}) => {
        const dir = path.join(root, `${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack: packDir, frame: 0, width: 16, height: 16, spp: 64, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      const aux = await run('aux', { lightPaths: false });
      const lp = await run('lp', { lightPaths: true });

      assert.deepEqual([lp.timings.submits, lp.timings.syncs], [aux.timings.submits, aux.timings.syncs], `${mode}：光滑电介质多跑了派发`);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, 'color.f32')), fs.readFileSync(path.join(aux.dir, 'color.f32'))), 0, `${mode}：光滑电介质颜色有位差`);

      const { layers } = readLightPathLayers(lp.dir, 16, 16, `${mode}/smooth-dielectric`);
      const ddR = [], gdR = [];
      for (let i = 0; i < layers.diffuseDirect.length; i += 3) {
        ddR.push(layers.diffuseDirect[i]);
        gdR.push(layers.glossyDirect[i]);
      }
      const nonZeroDD = ddR.filter((v) => v > 0).length;
      const medDD = [...ddR].sort((a, b) => a - b)[ddR.length >> 1];
      const medGD = [...gdR].sort((a, b) => a - b)[gdR.length >> 1];
      t.diagnostic(`${mode} smooth dielectric: nonZeroDD=${nonZeroDD}/${ddR.length} medDD=${medDD.toFixed(6)} medGD=${medGD.toFixed(1)}`);
      assert.ok(nonZeroDD >= Math.floor(ddR.length * 0.9), `${mode}：光滑电介质首弹奇异反射丢失漫反射份额（nonZeroDD=${nonZeroDD}/${ddR.length}）`);
      assert.ok(medDD > 0.15 && medDD < 0.6, `${mode}：光滑电介质 diffuseDirect 中位数偏离 1/pi 预期（medDD=${medDD}）`);
      assert.ok(medGD > 5e5, `${mode}：光滑电介质未命中反射发光面（medGD=${medGD}）`);
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});

test('端到端：N2a 透射/玻璃/薄壁玻璃单趟光路派发一致、开/关 lightPaths 颜色与公共层逐位相同且能量守恒', { timeout: 600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-n2a-');
  const quad = (name, x0, y0, x1, y1, z) => ({ name, positions: [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] });
  const makeN2aPack = (id, paneMat) => ({
    manifest: {
      format: 'scene-pack/0.1', id, units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: [{ name: 'back', tris: 2, attrs: ['position', 'cornerNormal'] }, { name: 'pane', tris: 2, attrs: ['position', 'cornerNormal'] }] },
      instances: { file: 'instances.u32', shape: [2, 4], names: ['back', 'pane'], class: ['part', 'part'] },
      materials: [
        { name: 'matte', closure: 'surface', params: { baseColor: [0.7, 0.55, 0.4], metallic: 0, roughness: 1 } },
        paneMat,
      ],
      lights: [{ name: 'key', type: 'area-rect', size: [1.4, 1.4], watts: 40, color: [1, 1, 1], visibleToCamera: false }],
      world: { color: [0.2, 0.25, 0.3], visibleToCamera: true },
      camera: { type: 'persp', near: 0.05, far: 50 },
      frames: {
        count: 1,
        instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/lightpaths-n2a@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes: [quad('back', -1.5, -1.2, 1.5, 1.2, -1.0), quad('pane', -0.7, -0.6, 0.7, 0.6, 0.0)],
    rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
    tables: { instances: [...IDENTITY, ...IDENTITY], camera: [...translate(0, 0, 2.5), 0.6], lights: translate(0, 0, 2.0) },
  });

  const scenes = [
    { name: 'glass-bsdf', mat: { name: 'glass', closure: 'glass', params: { color: [0.85, 0.95, 0.9], roughness: 0.15, ior: 1.5 } } },
    { name: 'refraction-bsdf', mat: { name: 'refr', closure: 'refraction', params: { color: [0.8, 0.9, 0.95], roughness: 0.2, ior: 1.5 } } },
    { name: 'principled-trans-mix', mat: { name: 'ptrans', closure: 'surface', params: { baseColor: [0.6, 0.8, 0.9], metallic: 0, roughness: 0.2, ior: 1.5, transmissionWeight: 0.6 } } },
    { name: 'thinwall-smooth', mat: { name: 'thin', closure: 'surface', params: { baseColor: [0.35, 0.85, 0.45], metallic: 0, roughness: 0, ior: 1.5, transmissionWeight: 1, thinWall: true } } },
  ];
  for (const s of scenes) {
    s.dir = path.join(root, `pack-${s.name}`);
    writePack(s.dir, makeN2aPack(`pack:chassis-lp-${s.name}@1`, s.mat));
  }

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (pack, tag, extra = {}) => {
        const dir = path.join(root, `${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack, frame: 0, width: 48, height: 36, spp: 32, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}/${tag}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      for (const s of scenes) {
        const aux = await run(s.dir, `${s.name}-aux`, { lightPaths: false });
        const lp = await run(s.dir, `${s.name}-lp`, { lightPaths: true });
        assert.deepEqual([lp.timings.submits, lp.timings.syncs], [aux.timings.submits, aux.timings.syncs], `${mode}/${s.name}：N2a 开光路多跑了 GPU 派发`);
        assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, 'color.f32')), fs.readFileSync(path.join(aux.dir, 'color.f32'))), 0, `${mode}/${s.name}：N2a 开/关 lightPaths 颜色有位差`);
        for (const f of fs.readdirSync(aux.dir).filter((x) => x.endsWith('.f32') || x.endsWith('.u32'))) {
          assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, f)), fs.readFileSync(path.join(aux.dir, f))), 0, `${mode}/${s.name}：公共层 ${f} 有位差`);
        }
        const { layers, comp, maxErr } = readLightPathLayers(lp.dir, 48, 36, `${mode}/${s.name}`);
        let transSum = 0;
        for (let i = 0; i < layers.transmissionIndirect.length; i++) transSum += layers.transmissionDirect[i] + layers.transmissionIndirect[i];
        t.diagnostic(`${mode}/${s.name}: submits=${lp.timings.submits}/${lp.timings.syncs} compRel=${comp.rel.toExponential(2)} maxErr=${maxErr.toExponential(2)} transSum=${transSum.toFixed(2)}`);
        assert.ok(transSum > 0, `${mode}/${s.name}：透射光路层全零`);
      }
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});

test('端到端：粗糙纯折射（refraction）从背面越过宏观临界角（60°）观察仍完整保留透射光路层、可无损重组回 Combined 且单趟 0-bit 一致', { timeout: 300_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-refract-backface-tir-');
  // 白色粗糙纯折射平面置于 z = 0，法线指向 -Z；相机置于 +Z 侧偏 60° 俯视平面背面（SD_BACKFACING，相对 IOR = 1/1.5 = 0.667，
  // 宏观临界角 41.81° < 60°，宏观法线全反射但倾斜 GGX 微表面仍有效透射），透射侧（z = -1.5）放明亮发光板。
  const deg = (d) => (d * Math.PI) / 180;
  const c60 = Math.cos(deg(60)), s60 = Math.sin(deg(60));
  // 相机位于 (2*sin60°, 0, 2*cos60°) 朝向原点：right = (-cos60°, 0, sin60°), up = (0, 1, 0), back = (sin60°, 0, cos60°)
  const camMat = [
    -c60, 0, s60, 0,
    0, 1, 0, 0,
    s60, 0, c60, 0,
    2 * s60, 0, 2 * c60, 1,
  ];
  const pane = {
    name: 'pane',
    positions: [-4, -4, 0, 4, -4, 0, 4, 4, 0, -4, 4, 0],
    normals: Array(4).fill([0, 0, -1]).flat(),
    indices: [0, 2, 1, 0, 3, 2],
  };
  const emitter = {
    name: 'emitter',
    positions: [-8, -8, -1.5, 8, -8, -1.5, 8, 8, -1.5, -8, 8, -1.5],
    normals: Array(4).fill([0, 0, 1]).flat(),
    indices: [0, 1, 2, 0, 2, 3],
  };
  const makePack = (dirName, id, roughness) => {
    const packDir = path.join(root, dirName);
    writePack(packDir, {
      manifest: {
        format: 'scene-pack/0.1', id, units: { meter: 1, up: 'Y', hand: 'right' },
        geometry: { file: 'geometry.glb', meshes: [{ name: 'pane', tris: 2, attrs: ['position', 'cornerNormal'] }, { name: 'emitter', tris: 2, attrs: ['position', 'cornerNormal'] }] },
        instances: { file: 'instances.u32', shape: [2, 4], names: ['pane', 'emitter'], class: ['part', 'part'] },
        materials: [
          { name: 'refract-mat', closure: 'refraction', params: { color: [1, 1, 1], roughness, ior: 1.5, distribution: 'ggx' } },
          { name: 'emit', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1, emissionColor: [1, 0.9, 0.8], emissionStrength: 10 } },
        ],
        lights: [{ name: 'off', type: 'point', watts: 0, color: [1, 1, 1], visibleToCamera: false }],
        world: { color: [0, 0, 0], visibleToCamera: true },
        camera: { type: 'persp', near: 0.05, far: 50 },
        frames: {
          count: 1,
          instances: { file: 'frames/instances.f32', shape: [1, 2, 16], fields: ['mat16'] },
          camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
          lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
        },
        source: { exporter: 'chassis/lightpaths-n2a@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
      },
      meshes: [pane, emitter],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
      tables: { instances: [...IDENTITY, ...IDENTITY], camera: [...camMat, 0.2], lights: translate(0, 5, 5) },
    });
    return packDir;
  };
  const roughPack = makePack('pack-refract-tir', 'pack:chassis-lp-refract-tir@1', 0.5);
  const smoothPack = makePack('pack-refract-smooth-tir', 'pack:chassis-lp-refract-smooth-tir@1', 0.0);

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (packDir, tag, extra = {}) => {
        const dir = path.join(root, `${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack: packDir, frame: 0, width: 32, height: 32, spp: 64, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}/${tag}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      // 1. 粗糙纯折射（roughness=0.5）：超临界角背面倾斜微表面透射保留透射层且无损重组
      const aux = await run(roughPack, 'rough-aux', { lightPaths: false });
      const lp = await run(roughPack, 'rough-lp', { lightPaths: true });
      assert.deepEqual([lp.timings.submits, lp.timings.syncs], [aux.timings.submits, aux.timings.syncs], `${mode}：背面临界角粗糙折射多跑了派发`);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, 'color.f32')), fs.readFileSync(path.join(aux.dir, 'color.f32'))), 0, `${mode}：背面临界角粗糙折射颜色有位差`);
      const { layers, comp, maxErr } = readLightPathLayers(lp.dir, 32, 32, `${mode}/refract-backface-tir`);
      let colorSum = 0, tcSum = 0, transSum = 0;
      for (let i = 0; i < layers.color.length; i++) {
        colorSum += layers.color[i];
        tcSum += layers.transmissionColor[i];
        transSum += layers.transmissionDirect[i] + layers.transmissionIndirect[i];
      }
      const n = layers.color.length;
      t.diagnostic(`${mode} backface-tir rough refraction: colorMean=${(colorSum / n).toFixed(4)} tcMean=${(tcSum / n).toFixed(4)} transMean=${(transSum / n).toFixed(4)} compRel=${comp.rel.toExponential(2)} maxErr=${maxErr.toExponential(2)}`);
      assert.ok(colorSum / n > 0.05, `${mode}：倾斜微表面应透射出可见亮度（实得 ${colorSum / n}）`);
      assert.ok(tcSum / n > 0.5, `${mode}：粗糙纯折射越过宏观临界角时 transmissionColor 不得归零（实得 ${tcSum / n}）`);
      assert.ok(transSum / n > 0.05, `${mode}：透射光路层丢失了 Combined 已有的贡献（实得 ${transSum / n}）`);

      // 2. 光滑纯折射对照（roughness=0）：超临界角完全全内反射，颜色与透射光路层均须归零
      const sAux = await run(smoothPack, 'smooth-aux', { lightPaths: false });
      const sLp = await run(smoothPack, 'smooth-lp', { lightPaths: true });
      assert.deepEqual([sLp.timings.submits, sLp.timings.syncs], [sAux.timings.submits, sAux.timings.syncs], `${mode}：光滑对照多跑了派发`);
      assert.equal(Buffer.compare(fs.readFileSync(path.join(sLp.dir, 'color.f32')), fs.readFileSync(path.join(sAux.dir, 'color.f32'))), 0, `${mode}：光滑对照颜色有位差`);
      const smooth = readLightPathLayers(sLp.dir, 32, 32, `${mode}/refract-smooth-backface-tir`, { allowBlack: true });
      let sColor = 0, sTc = 0, sTrans = 0;
      for (let i = 0; i < smooth.layers.color.length; i++) {
        sColor += smooth.layers.color[i];
        sTc += smooth.layers.transmissionColor[i];
        sTrans += smooth.layers.transmissionDirect[i] + smooth.layers.transmissionIndirect[i];
      }
      t.diagnostic(`${mode} backface-tir smooth refraction: colorMean=${(sColor / n).toExponential(2)} tcMean=${(sTc / n).toExponential(2)} transMean=${(sTrans / n).toExponential(2)}`);
      assert.equal(sColor, 0, `${mode}：光滑纯折射超临界角颜色应为 0（实得 ${sColor}）`);
      assert.equal(sTc, 0, `${mode}：光滑纯折射超临界角 transmissionColor 应为 0（实得 ${sTc}）`);
      assert.equal(sTrans, 0, `${mode}：光滑纯折射超临界角透射光路层应为 0（实得 ${sTrans}）`);
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});

test('端到端：N2b 次表面散射（Random Walk / Skin / Burley）、薄壁半透（Principled Thin-Wall / Translucent）与镜面反射入 SSS 单趟出光路，0-bit 一致且各通道归属准确', { timeout: 600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-n2b-sss-');

  // 闭合薄板（厚 0.08m，z ∈ [-0.04, 0.04]）、薄壁叶片（z = 0）与斜置镜面
  const boxMesh = (name, hx, hy, hz) => {
    const faces = [
      [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
      [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
      [[1, 0, 0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
      [[-1, 0, 0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
      [[0, 1, 0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
      [[0, -1, 0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
    ];
    const positions = [], normals = [], indices = [];
    for (const [n, vs] of faces) {
      const b = positions.length / 3;
      for (const v of vs) { positions.push(...v); normals.push(...n); }
      indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return { name, positions, normals, indices };
  };
  const quadMesh = (name, h) => ({
    name,
    positions: [-h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0],
    normals: Array(4).fill([0, 0, 1]).flat(),
    indices: [0, 1, 2, 0, 2, 3],
  });
  const floorMesh = () => ({
    name: 'floor',
    positions: [-2.5, -0.55, -2.5, 2.5, -0.55, -2.5, 2.5, -0.55, 2.5, -2.5, -0.55, 2.5],
    normals: Array(4).fill([0, 1, 0]).flat(),
    indices: [0, 2, 1, 0, 3, 2],
  });
  const angledMirrorMesh = () => {
    // 中心 (-0.50, 0, 0.20)，法线 N=(0.85, 0, 0.5267827)，切线 T=(0.5267827, 0, -0.85) 使 (p1-p0)×(p2-p1) 朝 +N，把相机 (-Z) 光线反射到右侧 (+0.35, 0, -0.05) 的 SSS 薄板正面
    const cx = -0.50, cz = 0.20, hw = 0.38, hh = 0.55;
    const nx = 0.85, nz = Math.sqrt(1 - nx * nx);
    const tx = nz, tz = -nx;
    const p0 = [cx - hw * tx, -hh, cz - hw * tz];
    const p1 = [cx + hw * tx, -hh, cz + hw * tz];
    const p2 = [cx + hw * tx, hh, cz + hw * tz];
    const p3 = [cx - hw * tx, hh, cz - hw * tz];
    return { name: 'mirror', positions: [...p0, ...p1, ...p2, ...p3], normals: Array(4).fill([nx, 0, nz]).flat(), indices: [0, 1, 2, 0, 2, 3] };
  };

  const makeMultiScene = (name, { meshes, materials, rows, instMats, lights, expect }) => {
    const dir = path.join(root, `pack-${name}`);
    writePack(dir, {
      manifest: {
        format: 'scene-pack/0.1', id: `pack:chassis-lp-${name}@1`, units: { meter: 1, up: 'Y', hand: 'right' },
        geometry: { file: 'geometry.glb', meshes: meshes.map((m) => ({ name: m.name, tris: m.indices.length / 3, attrs: ['position', 'cornerNormal'] })) },
        instances: { file: 'instances.u32', shape: [rows.length, 4], names: rows.map((_, i) => `obj${i}`), class: rows.map(() => 'part') },
        materials,
        lights: [
          { name: 'back', type: 'point', watts: 350, color: [1, 1, 1], visibleToCamera: false },
          { name: 'front', type: 'point', watts: 60, color: [1, 1, 1], visibleToCamera: false },
        ],
        world: { color: [0.08, 0.08, 0.08], visibleToCamera: true },
        camera: { type: 'persp', near: 0.05, far: 50 },
        frames: {
          count: 1,
          instances: { file: 'frames/instances.f32', shape: [1, rows.length, 16], fields: ['mat16'] },
          camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
          lights: { file: 'frames/lights.f32', shape: [1, 2, 16], fields: ['mat16'] },
        },
        source: { exporter: 'chassis/lightpaths-n2b@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
      },
      meshes,
      rows,
      tables: { instances: instMats, camera: [...translate(0, 0, 2.4), 0.5], lights },
    });
    return { name, dir, expect };
  };

  const floorMat = { name: 'floor', closure: 'surface', params: { baseColor: [0.75, 0.75, 0.7], metallic: 0, roughness: 0.9, specularIorLevel: 0 } };
  const makeScene = (name, mesh, mat, expect) => makeMultiScene(name, {
    meshes: [mesh, floorMesh()],
    materials: [mat, floorMat],
    rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
    instMats: [...IDENTITY, ...IDENTITY],
    lights: [...translate(0, 0, -1.2), ...translate(1.2, 1.0, 2.0)],
    expect,
  });

  const scenes = [
    makeScene('sss-rw', boxMesh('slab', 0.9, 0.5, 0.04), {
      name: 'rw', closure: 'surface',
      params: { baseColor: [0.85, 0.45, 0.3], metallic: 0, roughness: 0.35, subsurfaceWeight: 1.0, subsurfaceRadius: [1.0, 0.25, 0.1], subsurfaceScale: 0.12, subsurfaceIor: 1.4, subsurfaceAnisotropy: 0.2, subsurfaceMethod: 'random_walk' },
    }, { glossy: 'pos' }),
    makeScene('sss-skin', boxMesh('slab', 0.9, 0.5, 0.04), {
      name: 'skin', closure: 'surface',
      params: { baseColor: [0.88, 0.55, 0.4], metallic: 0, roughness: 0.4, subsurfaceWeight: 1.0, subsurfaceRadius: [1.0, 0.35, 0.18], subsurfaceScale: 0.1, subsurfaceIor: 1.38, subsurfaceAnisotropy: 0.45, subsurfaceMethod: 'random_walk_skin' },
    }, { glossy: 'pos' }),
    makeScene('sss-burley', boxMesh('slab', 0.9, 0.5, 0.04), {
      name: 'burley', closure: 'subsurface_scattering',
      params: { color: [0.85, 0.5, 0.35], subsurfaceRadius: [1.0, 0.3, 0.15], subsurfaceScale: 0.12, subsurfaceIor: 1.4, subsurfaceAnisotropy: 0.0, roughness: 0.5, subsurfaceMethod: 'burley' },
    }, { glossy: 'zero' }),
    makeScene('principled-thinwall', quadMesh('leaf', 0.5), {
      name: 'thinwall', closure: 'surface',
      params: { baseColor: [0.3, 0.85, 0.25], metallic: 0, roughness: 0.3, subsurfaceWeight: 0.85, subsurfaceAnisotropy: 0.35, thinWall: true },
    }, { glossy: 'pos' }),
    makeScene('translucent', quadMesh('leaf', 0.5), {
      name: 'leaf', closure: 'translucent',
      params: { color: [0.25, 0.85, 0.2] },
    }, { glossy: 'zero' }),
    makeMultiScene('mirror-to-sss', {
      meshes: [angledMirrorMesh(), boxMesh('slab', 0.35, 0.55, 0.04), floorMesh()],
      materials: [
        { name: 'mirror', closure: 'surface', params: { baseColor: [0.95, 0.95, 0.95], metallic: 1.0, roughness: 0.0 } },
        { name: 'rw_pure', closure: 'subsurface_scattering', params: { color: [0.9, 0.4, 0.25], subsurfaceRadius: [1.0, 0.25, 0.1], subsurfaceScale: 0.12, subsurfaceIor: 1.4, subsurfaceAnisotropy: 0.2, roughness: 0.4, subsurfaceMethod: 'random_walk' } },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0], [2, 2, 3, 0]],
      instMats: [...IDENTITY, ...translate(0.35, 0, -0.05), ...IDENTITY],
      lights: [...translate(0.35, 0, -1.2), ...translate(1.2, 1.0, 2.0)],
      expect: { glossy: 'pos', mirrorIndirect: true },
    }),
    makeMultiScene('mirror-to-black', {
      meshes: [angledMirrorMesh(), boxMesh('slab', 0.35, 0.55, 0.04), floorMesh()],
      materials: [
        { name: 'mirror', closure: 'surface', params: { baseColor: [0.95, 0.95, 0.95], metallic: 1.0, roughness: 0.0 } },
        { name: 'black', closure: 'surface', params: { baseColor: [0.0, 0.0, 0.0], metallic: 0.0, roughness: 1.0, specularIorLevel: 0.0 } },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0], [2, 2, 3, 0]],
      instMats: [...IDENTITY, ...translate(0.35, 0, -0.05), ...IDENTITY],
      lights: [...translate(0.35, 0, -1.2), ...translate(1.2, 1.0, 2.0)],
      expect: { glossy: 'pos', mirrorBlackControl: true },
    }),
  ];

  const sumVec3 = (arr) => {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s;
  };

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (packDir, tag, extra = {}) => {
        const dir = path.join(root, `${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack: packDir, frame: 0, width: 32, height: 24, spp: 32, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}/${tag}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      const mirrorGlossyInd = {};
      for (const s of scenes) {
        const aux = await run(s.dir, `${s.name}-aux`, { lightPaths: false });
        const lp = await run(s.dir, `${s.name}-lp`, { lightPaths: true });
        assert.deepEqual([lp.timings.submits, lp.timings.syncs], [aux.timings.submits, aux.timings.syncs], `${mode}/${s.name}：N2b 开光路多跑了 GPU 派发`);
        assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, 'color.f32')), fs.readFileSync(path.join(aux.dir, 'color.f32'))), 0, `${mode}/${s.name}：N2b 开/关 lightPaths 颜色有位差`);
        for (const f of fs.readdirSync(aux.dir).filter((x) => x.endsWith('.f32') || x.endsWith('.u32'))) {
          assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, f)), fs.readFileSync(path.join(aux.dir, f))), 0, `${mode}/${s.name}：公共层 ${f} 有位差`);
        }
        const { layers, comp, maxErr } = readLightPathLayers(lp.dir, 32, 24, `${mode}/${s.name}`);
        const diffDir = sumVec3(layers.diffuseDirect);
        const diffInd = sumVec3(layers.diffuseIndirect);
        const diffCol = sumVec3(layers.diffuseColor);
        const glossyDir = sumVec3(layers.glossyDirect);
        const glossyInd = sumVec3(layers.glossyIndirect);
        const transSum = sumVec3(layers.transmissionDirect) + sumVec3(layers.transmissionIndirect);
        t.diagnostic(`${mode}/${s.name}: submits=${lp.timings.submits}/${lp.timings.syncs} compRel=${comp.rel.toExponential(2)} maxErr=${maxErr.toExponential(2)} diffDir=${diffDir.toFixed(2)} diffInd=${diffInd.toFixed(2)} diffCol=${diffCol.toFixed(2)} glossyDir=${glossyDir.toFixed(2)} glossyInd=${glossyInd.toFixed(2)} trans=${transSum.toFixed(2)}`);
        assert.ok(diffDir > 5, `${mode}/${s.name}：diffuseDirect 应显著大于 0（实得 ${diffDir}）`);
        assert.ok(diffInd > 0.5, `${mode}/${s.name}：diffuseIndirect 应显著大于 0（实得 ${diffInd}）`);
        assert.ok(diffCol > 50, `${mode}/${s.name}：diffuseColor 应显著大于 0（实得 ${diffCol}）`);
        assert.equal(transSum, 0, `${mode}/${s.name}：SSS/Translucent 不得落入 transmission* 层（实得 ${transSum}）`);
        if (s.expect.glossy === 'zero') {
          assert.equal(glossyDir + glossyInd, 0, `${mode}/${s.name}：纯 SSS/Translucent 不得落入 glossy* 层（实得 ${glossyDir + glossyInd}）`);
        } else {
          assert.ok(glossyDir + glossyInd > 0.5, `${mode}/${s.name}：Principled/镜面应有非零 glossy* 贡献（实得 ${glossyDir + glossyInd}）`);
        }
        if (s.expect.mirrorIndirect) {
          assert.ok(glossyInd > 5, `${mode}/${s.name}：经镜面反射进入 SSS 应有显著 glossyIndirect 贡献（实得 ${glossyInd}）`);
          mirrorGlossyInd.sss = glossyInd;
        }
        if (s.expect.mirrorBlackControl) {
          mirrorGlossyInd.black = glossyInd;
        }
      }
      assert.ok(mirrorGlossyInd.sss > mirrorGlossyInd.black + 5, `${mode}：mirror-to-sss 相比关闭 SSS 对照（mirror-to-black）应产生显著增量 glossyIndirect（sss=${mirrorGlossyInd.sss}, black=${mirrorGlossyInd.black}）`);
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});

test('端到端：均质体积（吸收玻璃、纯体散射、纯体自发光、SSS 穿插与镜面反射入体散射）单趟出光路，0-bit 一致且各通道归属准确', { timeout: 600_000 }, async (t) => {
  if (!E2E && !built()) { t.skip('没有编好的渲染程序（设 BEIMING_CHASSIS_E2E=1 现编）'); return; }
  const bin = buildRenderer().bin;
  const deviceHwrt = probeDeviceHwrt(bin);
  const root = tmp(t, 'lightpaths-vol-homo-');

  const boxMesh = (name, hx, hy, hz) => {
    const faces = [
      [[0, 0, 1], [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]]],
      [[0, 0, -1], [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]]],
      [[1, 0, 0], [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]]],
      [[-1, 0, 0], [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]]],
      [[0, 1, 0], [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]]],
      [[0, -1, 0], [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]]],
    ];
    const positions = [], normals = [], indices = [];
    for (const [n, vs] of faces) {
      const b = positions.length / 3;
      for (const v of vs) { positions.push(...v); normals.push(...n); }
      indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
    }
    return { name, positions, normals, indices };
  };
  const floorMesh = () => ({
    name: 'floor',
    positions: [-2.5, -0.6, -2.5, 2.5, -0.6, -2.5, 2.5, -0.6, 2.5, -2.5, -0.6, 2.5],
    normals: Array(4).fill([0, 1, 0]).flat(),
    indices: [0, 2, 1, 0, 3, 2],
  });
  const angledMirrorMesh = () => {
    const cx = -0.55, cz = 0.25, hw = 0.42, hh = 0.55;
    const nx = 0.85, nz = Math.sqrt(1 - nx * nx);
    const tx = nz, tz = -nx;
    const p0 = [cx - hw * tx, -hh, cz - hw * tz];
    const p1 = [cx + hw * tx, -hh, cz + hw * tz];
    const p2 = [cx + hw * tx, hh, cz + hw * tz];
    const p3 = [cx - hw * tx, hh, cz - hw * tz];
    return { name: 'mirror', positions: [...p0, ...p1, ...p2, ...p3], normals: Array(4).fill([nx, 0, nz]).flat(), indices: [0, 1, 2, 0, 2, 3] };
  };
  const floorMat = { name: 'floor', closure: 'surface', params: { baseColor: [0.7, 0.7, 0.65], metallic: 0, roughness: 0.9, specularIorLevel: 0 } };

  const makeVolScene = (name, {
    meshes,
    materials,
    rows,
    instMats,
    world = { color: [0.06, 0.06, 0.06], visibleToCamera: true },
    lights = [
      { name: 'key', type: 'point', watts: 280, color: [1, 0.96, 0.9], visibleToCamera: false },
      { name: 'back', type: 'point', watts: 180, color: [0.9, 0.95, 1], visibleToCamera: false },
    ],
    lightMats = [...translate(1.2, 1.3, 1.8), ...translate(-0.8, 0.6, -1.6)],
    cameraMat = translate(0, 0, 2.6),
    fovY = 0.55,
    expect,
  }) => {
    const dir = path.join(root, `pack-${name}`);
    writePack(dir, {
      manifest: {
        format: 'scene-pack/0.1', id: `pack:chassis-lp-vol-${name}@1`, units: { meter: 1, up: 'Y', hand: 'right' },
        geometry: { file: 'geometry.glb', meshes: meshes.map((m) => ({ name: m.name, tris: m.indices.length / 3, attrs: ['position', 'cornerNormal'] })) },
        instances: { file: 'instances.u32', shape: [rows.length, 4], names: rows.map((_, i) => `obj${i}`), class: rows.map(() => 'part') },
        materials,
        lights,
        world,
        camera: { type: 'persp', near: 0.05, far: 50 },
        frames: {
          count: 1,
          instances: { file: 'frames/instances.f32', shape: [1, rows.length, 16], fields: ['mat16'] },
          camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
          lights: { file: 'frames/lights.f32', shape: [1, lights.length, 16], fields: ['mat16'] },
        },
        source: { exporter: 'chassis/lightpaths-vol@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
      },
      meshes,
      rows,
      tables: { instances: instMats, camera: [...cameraMat, fovY], lights: lightMats },
    });
    return { name, dir, expect };
  };

  const scenes = [
    makeVolScene('absorption-glass', {
      meshes: [boxMesh('glass', 0.45, 0.45, 0.35), floorMesh()],
      materials: [
        {
          name: 'glass_abs', closure: 'glass',
          params: { color: [1, 1, 1], roughness: 0.05, ior: 1.45 },
          volume: { kind: 'absorption', homogeneous: true, color: [0.3, 0.85, 0.7], density: 2.0 },
        },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
      instMats: [...IDENTITY, ...IDENTITY],
      expect: { fullRecon: true, transPos: true },
    }),
    makeVolScene('volume-only-emissive', {
      meshes: [boxMesh('glow', 0.45, 0.45, 0.35), floorMesh()],
      materials: [
        {
          name: 'vol_em', closure: 'volume_only', params: {},
          volume: { kind: 'principled', homogeneous: true, color: [0, 0, 0], density: 0.4, absorptionColor: [0.2, 0.2, 0.2], emissionStrength: 3.0, emissionColor: [1.0, 0.45, 0.15] },
        },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0]],
      instMats: [...IDENTITY, ...IDENTITY],
      expect: { fullRecon: true, emitPos: true },
    }),
    makeVolScene('volume-only-scatter', {
      meshes: [boxMesh('cloud', 0.55, 0.55, 0.45)],
      materials: [
        {
          name: 'vol_sc', closure: 'volume_only', params: {},
          volume: { kind: 'scatter', homogeneous: true, color: [0.85, 0.75, 0.65], density: 1.5, anisotropy: 0.45 },
        },
      ],
      rows: [[0, 0, 1, 0]],
      instMats: [...IDENTITY],
      world: { color: [0, 0, 0], visibleToCamera: true },
      expect: { fullRecon: false, primaryVolumeClean: true },
    }),
    makeVolScene('vol-sss-intersect', {
      meshes: [boxMesh('outer_vol', 0.7, 0.6, 0.55), boxMesh('inner_sss', 0.35, 0.35, 0.15), floorMesh()],
      materials: [
        {
          name: 'outer', closure: 'volume_only', params: {},
          volume: { kind: 'scatter', homogeneous: true, color: [0.8, 0.85, 0.9], density: 0.6, anisotropy: 0.2 },
        },
        {
          name: 'inner', closure: 'subsurface_scattering',
          params: { color: [0.9, 0.45, 0.3], subsurfaceRadius: [0.8, 0.25, 0.1], subsurfaceScale: 0.1, subsurfaceIor: 1.4, subsurfaceAnisotropy: 0.1, roughness: 0.4, subsurfaceMethod: 'random_walk' },
        },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0], [2, 2, 3, 0]],
      instMats: [...IDENTITY, ...IDENTITY, ...IDENTITY],
      expect: { fullRecon: false, diffPos: true },
    }),
    makeVolScene('mirror-to-vol-scatter', {
      meshes: [angledMirrorMesh(), boxMesh('cloud', 0.42, 0.5, 0.35), floorMesh()],
      materials: [
        { name: 'mirror', closure: 'surface', params: { baseColor: [0.95, 0.95, 0.95], metallic: 1.0, roughness: 0.0 } },
        {
          name: 'vol_sc', closure: 'volume_only', params: {},
          volume: { kind: 'scatter', homogeneous: true, color: [0.9, 0.65, 0.35], density: 2.2, anisotropy: 0.3 },
        },
        floorMat,
      ],
      rows: [[0, 0, 1, 0], [1, 1, 2, 0], [2, 2, 3, 0]],
      instMats: [...IDENTITY, ...translate(0.45, 0, -0.05), ...IDENTITY],
      expect: { fullRecon: false, mirrorVolIndirect: true },
    }),
    makeVolScene('volume-only-emissive-transparent', {
      meshes: [boxMesh('glow', 0.45, 0.45, 0.5)],
      materials: [
        {
          name: 'vol_em_tr', closure: 'volume_only', params: {},
          volume: { kind: 'principled', homogeneous: true, color: [0, 0, 0], density: 1.0, absorptionColor: [0, 0, 0], emissionStrength: 1.0, emissionColor: [1, 1, 1] },
        },
      ],
      rows: [[0, 0, 1, 0]],
      instMats: [...IDENTITY],
      world: { color: [5, 5, 5], visibleToCamera: false },
      expect: { fullRecon: true, emitPos: true, transparentEmissiveUnit: true },
    }),
    makeVolScene('area-rect-vol-scatter-mis', {
      meshes: [boxMesh('cloud', 0.6, 0.6, 0.5)],
      materials: [
        {
          name: 'vol_rect_sc', closure: 'volume_only', params: {},
          volume: { kind: 'scatter', homogeneous: true, color: [0.9, 0.6, 0.3], density: 1.5, anisotropy: 0.45 },
        },
      ],
      rows: [[0, 0, 1, 0]],
      instMats: [...IDENTITY],
      lights: [
        { name: 'rect', type: 'area-rect', size: [1.4, 1.0], watts: 250, color: [1, 1, 1], visibleToCamera: false },
      ],
      lightMats: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, -0.85, 1],
      world: { color: [0, 0, 0], visibleToCamera: true },
      expect: { fullRecon: false, primaryVolumeClean: true, rectScatterClosure: true, spp: 128 },
    }),
  ];

  const sumVec3 = (arr) => {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i];
    return s;
  };
  const readRawRgb = (file, w, h) => {
    const raw = fs.readFileSync(file);
    const buf = file.endsWith('color.f32') ? rgbaToRgb(raw) : raw;
    const arr = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    assert.equal(arr.length, 3 * w * h);
    for (let i = 0; i < arr.length; i++) assert.ok(Number.isFinite(arr[i]), `${file}[${i}] 非有限：${arr[i]}`);
    return arr;
  };

  for (const mode of ['default', 'swrt']) {
    const env = { ...process.env, BEIMING_CORE_BATCH: '64' };
    if (mode === 'swrt') env.THREERT_HWRT = '0';
    else delete env.THREERT_HWRT;
    const wantHwrt = mode === 'swrt' ? false : deviceHwrt;
    const child = spawn(bin, ['serve', '--presets', PRESETS], { stdio: ['pipe', 'pipe', 'inherit'], env });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 1;
    try {
      await lines.next();
      const run = async (packDir, tag, extra = {}) => {
        const dir = path.join(root, `${mode}-${tag}`);
        fs.mkdirSync(dir, { recursive: true });
        child.stdin.write(`${JSON.stringify({ id: id++, op: 'render-pack', pack: packDir, frame: 0, width: 32, height: 24, spp: 32, seed: 7, denoise: false, out: path.join(dir, 'o.png'), passes: dir, ...extra })}\n`);
        const res = JSON.parse((await lines.next()).value);
        if (!res.ok) throw new Error(JSON.stringify(res));
        assert.equal(res.stats.hwrt, wantHwrt, `${mode}/${tag}：期望 hwrt=${wantHwrt}，实际=${res.stats.hwrt}`);
        return { dir, timings: res.stats.timings_ms };
      };
      for (const s of scenes) {
        const extra = s.expect.spp ? { spp: s.expect.spp } : {};
        const aux = await run(s.dir, `${s.name}-aux`, { lightPaths: false, ...extra });
        const lp = await run(s.dir, `${s.name}-lp`, { lightPaths: true, ...extra });
        assert.deepEqual([lp.timings.submits, lp.timings.syncs], [aux.timings.submits, aux.timings.syncs], `${mode}/${s.name}：均质体积开光路多跑了 GPU 派发`);
        assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, 'color.f32')), fs.readFileSync(path.join(aux.dir, 'color.f32'))), 0, `${mode}/${s.name}：均质体积开/关 lightPaths 颜色有位差`);
        for (const f of fs.readdirSync(aux.dir).filter((x) => x.endsWith('.f32') || x.endsWith('.u32'))) {
          assert.equal(Buffer.compare(fs.readFileSync(path.join(lp.dir, f)), fs.readFileSync(path.join(aux.dir, f))), 0, `${mode}/${s.name}：公共层 ${f} 有位差`);
        }
        if (s.expect.fullRecon) {
          const { layers, comp, maxErr } = readLightPathLayers(lp.dir, 32, 24, `${mode}/${s.name}`);
          t.diagnostic(`${mode}/${s.name}: submits=${lp.timings.submits}/${lp.timings.syncs} compRel=${comp.rel.toExponential(2)} maxErr=${maxErr.toExponential(2)}`);
          if (s.expect.transPos) {
            assert.ok(sumVec3(layers.transmissionDirect) + sumVec3(layers.transmissionIndirect) > 5, `${mode}/${s.name}：吸收玻璃应有显著透射光路贡献`);
          }
          if (s.expect.emitPos) {
            assert.ok(sumVec3(layers.emission) > 5, `${mode}/${s.name}：纯体自发光应落入 emission 层`);
          }
          if (s.expect.transparentEmissiveUnit) {
            const want = 1 - Math.exp(-1);
            const rawRgba = fs.readFileSync(path.join(lp.dir, 'color.f32'));
            const rgba = new Float32Array(rawRgba.buffer, rawRgba.byteOffset, rawRgba.byteLength / 4);
            const cIdx = (12 * 32 + 16) * 4;
            const eIdx = (12 * 32 + 16) * 3;
            for (let ch = 0; ch < 3; ch++) {
              assert.ok(Math.abs(rgba[cIdx + ch] - want) < 5e-3, `${mode}/${s.name}：透明底体积中心 color[${ch}] 应≈${want.toFixed(4)}，实得 ${rgba[cIdx + ch]}`);
              assert.ok(Math.abs(layers.emission[eIdx + ch] - want) < 5e-3, `${mode}/${s.name}：透明底体积中心 emission[${ch}] 应≈${want.toFixed(4)}，实得 ${layers.emission[eIdx + ch]}`);
            }
            assert.ok(Math.abs(rgba[cIdx + 3] - want) < 5e-3, `${mode}/${s.name}：透明底体积中心 alpha 应≈${want.toFixed(4)}，实得 ${rgba[cIdx + 3]}`);
            assert.equal(sumVec3(layers.environment), 0, `${mode}/${s.name}：透明底 environment 应全为 0`);
            assert.deepEqual([rgba[0], rgba[1], rgba[2], rgba[3]], [0, 0, 0, 0], `${mode}/${s.name}：透明底空天空角像素应为全零 RGBA`);
          }
        } else {
          const colorSum = sumVec3(readRawRgb(path.join(lp.dir, 'color.f32'), 32, 24));
          const diffSum = sumVec3(readRawRgb(path.join(lp.dir, 'diffuseDirect.f32'), 32, 24)) + sumVec3(readRawRgb(path.join(lp.dir, 'diffuseIndirect.f32'), 32, 24));
          const glossyInd = sumVec3(readRawRgb(path.join(lp.dir, 'glossyIndirect.f32'), 32, 24));
          const transSum = sumVec3(readRawRgb(path.join(lp.dir, 'transmissionDirect.f32'), 32, 24)) + sumVec3(readRawRgb(path.join(lp.dir, 'transmissionIndirect.f32'), 32, 24));
          t.diagnostic(`${mode}/${s.name}: submits=${lp.timings.submits}/${lp.timings.syncs} color=${colorSum.toFixed(2)} diff=${diffSum.toFixed(2)} glossyInd=${glossyInd.toFixed(2)} trans=${transSum.toFixed(2)}`);
          assert.ok(colorSum > 5, `${mode}/${s.name}：体积场景颜色应显著大于 0（实得 ${colorSum}）`);
          if (s.expect.primaryVolumeClean) {
            assert.equal(diffSum + glossyInd + transSum, 0, `${mode}/${s.name}：纯体散射不应污染表面光路层`);
          }
          if (s.expect.rectScatterClosure) {
            // 确定性三维中点积分校验矩形面光 + 有限体散射单散射 MIS 总能量（覆盖 volume_direct_light 与 bm_rect_hits_range_vol 双路径）
            const hx = 0.6, hy = 0.6, hz = 0.5, lx = 1.4, ly = 1.0, lz = -0.85, g = 0.45;
            const le = 250 / (Math.PI * lx * ly);
            const st = [1.35, 0.90, 0.45], ss = [1.35, 0.90, 0.45];
            const ns = 24, nu = 20, nv = 20, ds = (2 * hz) / ns, du = lx / nu, dv = ly / nv;
            const ref = [0, 0, 0];
            for (let is = 0; is < ns; is++) {
              const sv = (is + 0.5) * ds, pz = hz - sv;
              for (let iu = 0; iu < nu; iu++) {
                const u = -0.5 * lx + (iu + 0.5) * du;
                for (let iv = 0; iv < nv; iv++) {
                  const v = -0.5 * ly + (iv + 0.5) * dv;
                  const dx = u, dy = v, dz = lz - pz, d2 = dx * dx + dy * dy + dz * dz, dist = Math.sqrt(d2);
                  const dirX = dx / dist, dirY = dy / dist, dirZ = dz / dist, cosL = -dirZ, cosT = -dirZ;
                  const den = 1 + g * g - 2 * g * cosT;
                  const hg = (1 - g * g) / (4 * Math.PI * den * Math.sqrt(den));
                  const tx = Math.abs(dirX) > 1e-12 ? hx / Math.abs(dirX) : Infinity;
                  const ty = Math.abs(dirY) > 1e-12 ? hy / Math.abs(dirY) : Infinity;
                  const tz = (pz + hz) / (-dirZ);
                  const dIn = Math.min(dist, tx, ty, tz);
                  const geom = le * (cosL / d2) * ds * du * dv;
                  for (let ch = 0; ch < 3; ch++) ref[ch] += Math.exp(-st[ch] * (sv + dIn)) * ss[ch] * hg * geom;
                }
              }
            }
            const rgb = readRawRgb(path.join(lp.dir, 'color.f32'), 32, 24);
            const avg = [0, 0, 0];
            for (const py of [11, 12]) {
              for (const px of [15, 16]) {
                const idx = (py * 32 + px) * 3;
                for (let ch = 0; ch < 3; ch++) avg[ch] += rgb[idx + ch] / 4;
              }
            }
            for (let ch = 0; ch < 3; ch++) {
              const rel = Math.abs(avg[ch] - ref[ch]) / ref[ch];
              assert.ok(rel < 0.05, `${mode}/${s.name}：矩形面光体散射 MIS 能量闭合失败[${ch}]（实测=${avg[ch].toFixed(4)} 理论=${ref[ch].toFixed(4)} 相对差=${(rel * 100).toFixed(2)}%）`);
            }
          }
          if (s.expect.diffPos) {
            assert.ok(diffSum > 5, `${mode}/${s.name}：体-SSS 穿插场景表面与 SSS 应正常落入 diffuse* 层`);
          }
          if (s.expect.mirrorVolIndirect) {
            assert.ok(glossyInd > 5, `${mode}/${s.name}：经镜面反射进入体散射应有显著 glossyIndirect 贡献`);
          }
        }
      }
    } finally {
      child.stdin.end();
      await new Promise((ok) => child.on('close', ok));
    }
  }
});
