// 离屏出片 M6 T4 单测：
// 1) tools/baseline/determinism.mjs 支持 --renderer offscreen 与纯 webgpu 作品自动选用（核对单帧新宿主/乱序/顺序流水线/同卡并发四路一致，坏作品 exit 4）；
// 2) tools/lookdev/sweep.mjs 支持 --renderer offscreen 与纯 webgpu 作品自动选用（扫 --look 与 --q 笛卡尔积网格，免浏览器）；
// 3) tools/env/doctor.mjs 输出 offscreen.deps 与 offscreen.gpu 体检项。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CoreError } from '../../core/kernel/errors.mjs';
import { loadGpu, toOffscreenCliError } from '../../engine/offscreen/load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { sampleFramesOffscreen, samplePlatesOffscreen, screenshotSetOffscreen } from '../../tools/qa/lib/offscreen.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DET_CLI = path.join(ROOT, 'tools/baseline/determinism.mjs');
const SWEEP_CLI = path.join(ROOT, 'tools/lookdev/sweep.mjs');
const DOC_CLI = path.join(ROOT, 'tools/env/doctor.mjs');
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

let skipGpu = null;
try {
  await import('@napi-rs/canvas');
  const gpu = await loadGpu();
  const h = await createHost({ gpu, width: 32, height: 32, fps: 24 });
  h.dispose();
} catch (e) {
  skipGpu = e.message;
}

const noChromeEnv = { ...process.env, BEIMING_CHROME: '/nonexistent/no-browser' };

test('determinism.mjs：纯 webgpu 作品自动走离屏四路比对通过；故意累加上一帧状态的作品报 exit 4', { skip: skipGpu || false }, t => {
  fs.mkdirSync(path.join(ROOT, 'out'), { recursive: true });
  const goodDir = fs.mkdtempSync(path.join(ROOT, 'out/bm-det-good-'));
  const badDir = fs.mkdtempSync(path.join(ROOT, 'out/bm-det-bad-'));
  const repDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-det-rep-'));
  t.after(() => {
    fs.rmSync(goodDir, { recursive: true, force: true });
    fs.rmSync(badDir, { recursive: true, force: true });
    fs.rmSync(repDir, { recursive: true, force: true });
  });

  const inkUrl = pathToFileURL(path.join(ROOT, 'tests/offscreen/fixtures/demo-ink.mjs')).href;
  fs.writeFileSync(path.join(goodDir, 'offscreen.mjs'), `import { build as ink } from ${JSON.stringify(inkUrl)};\nexport const DUR = 1;\nexport function build(ctx) { return { dur: 1, ...ink(ctx) }; }\n`);
  fs.writeFileSync(path.join(goodDir, 'film.json'), JSON.stringify({
    schemaVersion: 2, id: 'det-good', title: '确定性合格', route: 'c', backend: 'webgpu',
    output: { profile: 'web-1080p24', width: 64, height: 36, fps: 24, frameCount: 24 },
    shots: [{ id: 'S1', in: 0, out: 12 }, { id: 'S2', in: 12, out: 24 }],
    events: [], aigc: { contains: false, note: 't' }, credits: [],
  }, null, 2));

  const rGood = spawnSync(process.execPath, [DET_CLI, goodDir, '--size', '64x36', '--seams', '--workers', '2', '--random', '2', '--no-scan', '--gpu', 'any', '--out', path.join(repDir, 'good'), '--json'], { cwd: ROOT, env: noChromeEnv, encoding: 'utf8' });
  assert.equal(rGood.status, 0, rGood.stderr);
  const jGood = JSON.parse(rGood.stdout);
  assert.equal(jGood.ok, true);
  assert.ok(jGood.data.frames >= 4);

  // 坏作品：用模块闭包计数器累加旋转，导致单帧新宿主（第 1 次调用）与顺序渲染（第 f+1 次调用）像素不同
  fs.writeFileSync(path.join(badDir, 'offscreen.mjs'), `
export const DUR = 0.5;
export function build({ THREE, width: W, height: H }) {
  let calls = 0;
  const scene = new THREE.Scene();
  const cam = new THREE.PerspectiveCamera(40, W / H, 0.1, 10);
  cam.position.set(0, 0, 3);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xdd6633 }));
  scene.add(mesh);
  return {
    dur: 0.5,
    render(_f) {
      calls++;
      mesh.rotation.y = calls * 0.35;
      scene.background = new THREE.Color(0x112233);
      arguments[0];
    },
  };
}
`);
  // 补上 renderer.render 调用
  fs.writeFileSync(path.join(badDir, 'offscreen.mjs'), `
export const DUR = 0.5;
export function build({ THREE, renderer, width: W, height: H }) {
  let calls = 0;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x112233);
  const cam = new THREE.PerspectiveCamera(40, W / H, 0.1, 10);
  cam.position.set(0, 0, 3);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xdd6633 }));
  scene.add(mesh);
  return {
    dur: 0.5,
    render() {
      calls++;
      mesh.rotation.y = calls * 0.35;
      renderer.render(scene, cam);
    },
  };
}
`);
  fs.writeFileSync(path.join(badDir, 'film.json'), JSON.stringify({
    schemaVersion: 2, id: 'det-bad', title: '确定性违规', route: 'c', backend: 'webgpu',
    output: { profile: 'web-1080p24', width: 64, height: 36, fps: 24, frameCount: 12 },
    shots: [{ id: 'S1', in: 0, out: 12 }],
    events: [], aigc: { contains: false, note: 't' }, credits: [],
  }, null, 2));

  const rBad = spawnSync(process.execPath, [DET_CLI, badDir, '--size', '64x36', '--frames', '0,5', '--no-scan', '--gpu', 'any', '--out', path.join(repDir, 'bad'), '--json'], { cwd: ROOT, env: noChromeEnv, encoding: 'utf8' });
  assert.equal(rBad.status, 4, rBad.stderr);
  const jBad = JSON.parse(rBad.stdout);
  assert.equal(jBad.error.code, 'contract.nondeterministic');
  assert.ok(jBad.data.bad.includes(5));
});

test('lookdev/sweep.mjs：--renderer offscreen 在无浏览器环境下扫出不同参数格、拼出 grid.png 与对照页', { skip: !hasFfmpeg ? '没有 FFmpeg' : (skipGpu || false) }, t => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sweep-off-'));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const r = spawnSync(process.execPath, [
    SWEEP_CLI, 'films/chendu', '--renderer', 'offscreen',
    '--t', '0.5', '--look', 'vignette=0,0.45', '--query', 'msaa=0&notext=1',
    '--size', '160x90', '--thumb', '160', '--out', outDir, '--json',
  ], { cwd: ROOT, env: noChromeEnv, encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.data.cells, 2);
  const cells = JSON.parse(fs.readFileSync(path.join(outDir, 'cells.json'), 'utf8'));
  assert.notEqual(cells.cells[0].shots[0].sha256, cells.cells[1].shots[0].sha256, '不同 vignette 参数产出的 PNG 哈希应不同');
  assert.equal(fs.existsSync(path.join(outDir, 'grid.png')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'index.html')), true);
});

test('env/doctor.mjs：包含 offscreen.deps（以及非 --quick 下的 offscreen.gpu）检查项，字段合规', () => {
  const rQuick = spawnSync(process.execPath, [DOC_CLI, '--quick', '--json'], { cwd: ROOT, encoding: 'utf8' });
  const jq = JSON.parse(rQuick.stdout);
  const dep = jq.checks.find(c => c.id === 'offscreen.deps');
  assert.ok(dep, 'doctor --quick 应包含 offscreen.deps 检查项');
  assert.equal(dep.required, false);
  for (const k of ['id', 'ok', 'required', 'found', 'fix', 'status']) assert.ok(k in dep, `offscreen.deps 缺 ${k}`);
  const ids = route => JSON.parse(spawnSync(process.execPath, [DOC_CLI, '--quick', '--json', '--route', route], { cwd: ROOT, encoding: 'utf8' }).stdout).checks.map(c => c.id);
  assert.ok(ids('d').includes('offscreen.deps'), 'D 路线的片名用同一套组件画字，体检也要列出来');
  assert.ok(!ids('b').includes('offscreen.deps'));
});

test('toOffscreenCliError 与五处离屏调用方：显卡中途出错映射为 failure.gpu（而非 INTERNAL_BUG）', async t => {
  const gpuFault = new CoreError({ code: 'INTERNAL_BUG', path: '/gpu', received: 'device-lost', expected: 'GPU 设备保持可用' });
  const mappedFault = toOffscreenCliError(gpuFault);
  assert.equal(mappedFault.code, 'failure.gpu');
  assert.equal(mappedFault.exitCode, 1);

  const envFault = new CoreError({ code: 'ENV_BACKEND_UNAVAILABLE', path: '/backend', received: 'beiming-webgpu', expected: '无可用适配器' });
  const mappedEnv = toOffscreenCliError(envFault);
  assert.equal(mappedEnv.code, 'env.webgpu-unavailable');
  assert.equal(mappedEnv.exitCode, 3);

  const sizeFault = new CoreError({ code: 'INVALID_VALUE', path: '/size', received: [99999, 16], expected: '不超过纹理上限' });
  const mappedSize = toOffscreenCliError(sizeFault);
  assert.equal(mappedSize.code, 'usage.bad-value');
  assert.equal(mappedSize.exitCode, 2);

  // 1) tools/qa/lib/offscreen.mjs：三处渲染入口遇到显卡中途故障均报 failure.gpu
  const faultHandle = {
    width: 16,
    height: 16,
    work: {},
    state: { plates: [], platesSeen: new Set(), platesRec: false, platesErr: null },
    toOffscreenCliError,
    host: {
      stepFrame() { throw gpuFault; },
      async renderFrame() { throw gpuFault; },
    },
  };
  await assert.rejects(() => sampleFramesOffscreen(faultHandle, [0]), e => e.code === 'failure.gpu');
  await assert.rejects(() => screenshotSetOffscreen(faultHandle, 0), e => e.code === 'failure.gpu');
  await assert.rejects(() => samplePlatesOffscreen(faultHandle, [0]), e => e.code === 'failure.gpu');

  // 2) tools/baseline/determinism.mjs 与 tools/lookdev/sweep.mjs：渲染中途 CoreError('INTERNAL_BUG') 经 CLI 信封报 failure.gpu
  const sb = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-offscreen-fault-')));
  t.after(() => fs.rmSync(sb, { recursive: true, force: true }));
  for (const rel of ['tools/baseline', 'tools/lookdev', 'tools/env/lib', 'tools/lib', 'core/foundation', 'core/kernel', 'core/verify']) {
    fs.cpSync(path.join(ROOT, rel), path.join(sb, rel), { recursive: true });
  }
  fs.writeFileSync(path.join(sb, 'package.json'), JSON.stringify({ name: 'fault-sb', private: true, type: 'module', version: '0.0.0' }));
  fs.mkdirSync(path.join(sb, 'engine/offscreen'), { recursive: true });
  fs.mkdirSync(path.join(sb, 'core/backends/webgpu'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'engine/offscreen/frames.mjs'), path.join(sb, 'engine/offscreen/frames.mjs'));
  fs.cpSync(path.join(ROOT, 'engine/production/determinism-scan.mjs'), path.join(sb, 'engine/production/determinism-scan.mjs'));
  fs.writeFileSync(path.join(sb, 'engine/offscreen/load.mjs'), [
    "import { CliError } from '../../core/foundation/cli.mjs';",
    'export async function loadGpu() { return {}; }',
    'export async function loadWorkModule() { return { build: () => ({ dur: 1, render() {} }) }; }',
    "export function toOffscreenCliError(e) { if (e?.name === 'CoreError') return new CliError('failure.gpu', e.message, { exitCode: 1 }); return e; }",
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(sb, 'core/backends/webgpu/host.mjs'), [
    "import { CoreError } from '../../kernel/errors.mjs';",
    'export async function createHost() {',
    '  return {',
    "    device: { adapterInfo: { vendor: 'stub', architecture: 'stub', description: 'stub' } },",
    '    load: async () => ({ dur: 1 }),',
    "    renderFrame: async () => { throw new CoreError({ code: 'INTERNAL_BUG', path: '/gpu', received: 'device-lost', expected: 'GPU 可用' }); },",
    '    dispose() {},',
    '  };',
    '}',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(sb, 'offscreen.mjs'), 'export const DUR = 1;\nexport function build() { return { dur: 1, render() {} }; }\n');
  fs.writeFileSync(path.join(sb, 'film.json'), JSON.stringify({
    schemaVersion: 2, id: 'fault-film', title: '故障测试', route: 'c', backend: 'webgpu',
    output: { profile: 'web-1080p24', width: 32, height: 18, fps: 24, frameCount: 24 },
    shots: [{ id: 'S1', in: 0, out: 24 }], events: [], aigc: { contains: false, note: 't' }, credits: [],
  }));

  const rDet = spawnSync(process.execPath, [
    path.join(sb, 'tools/baseline/determinism.mjs'), '.', '--renderer', 'offscreen', '--frames', '0,1', '--size', '16x16', '--no-scan', '--gpu', 'any', '--out', path.join(sb, 'out-det'), '--json',
  ], { cwd: sb, encoding: 'utf8' });
  assert.equal(rDet.status, 1, rDet.stderr + rDet.stdout);
  assert.equal(JSON.parse(rDet.stdout).error.code, 'failure.gpu');

  // sweep 开跑前先找 ffmpeg（拼网格要用），没有就以 env.no-ffmpeg 退出，走不到渲染：没装 ffmpeg 的机器上这一段不测
  if (hasFfmpeg) {
    const rSw = spawnSync(process.execPath, [
      path.join(sb, 'tools/lookdev/sweep.mjs'), '.', '--renderer', 'offscreen', '--t', '0', '--look', 'vignette=0', '--size', '160x90', '--out', path.join(sb, 'out-sw'), '--json',
    ], { cwd: sb, encoding: 'utf8' });
    assert.equal(rSw.status, 1, rSw.stderr + rSw.stdout);
    assert.equal(JSON.parse(rSw.stdout).error.code, 'failure.gpu');
  }

  // 3) du 与 chendu 对拍脚本均已接入 toOffscreenCliError
  for (const rel of ['films/du/tools/compare.mjs', 'films/chendu/tools/compare.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /toOffscreenCliError/, `${rel} 须接入 toOffscreenCliError`);
  }
});
