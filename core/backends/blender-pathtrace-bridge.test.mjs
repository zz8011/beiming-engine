// SPDX-License-Identifier: MIT
// 北冥引擎 · Blender (ext.blender) 与 Pathtrace (beiming-pt / beiming-vork) 协议桥端到端 + 孙进程回收硬测。
// 零墙钟耗时上界断言，完全适配并发测试调度与跨平台（POSIX / Windows）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import { CoreError } from '../kernel/errors.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';
import { agxEval } from '../media/color/agx.mjs';
import { runConformanceProbe } from '../verify/index.mjs';
import { createBlenderBackend } from './blender.mjs';
import { createPathtraceBackend } from './pathtrace.mjs';

const agxBytes = (rgb) => agxEval(rgb, { look: 'mhc', encodeSrgb: true }).map((v) => Math.round(v * 255));

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

async function waitForPidFile(pidFile, maxAttempts = 240) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch { /* 等待写出 */ }
    await waitMs(25);
  }
  throw new Error(`等待 PID 文件超时：${pidFile}`);
}

async function waitForPidDead(pid, maxAttempts = 240) {
  for (let i = 0; i < maxAttempts; i++) {
    if (!isPidAlive(pid)) return true;
    await waitMs(25);
  }
  return !isPidAlive(pid);
}

async function writeExecutableStub(dir, baseName, jsSource) {
  const jsPath = path.join(dir, `${baseName}.cjs`);
  await fs.writeFile(jsPath, jsSource, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, `${baseName}.cmd`);
    await fs.writeFile(cmd, `@"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, baseName);
  await fs.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, 'utf8');
  await fs.chmod(sh, 0o755);
  return sh;
}

const MOCK_BLENDER_SOURCE = `
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const argv = process.argv.slice(2);
const pyIdx = argv.indexOf('--python');
const sepIdx = argv.indexOf('--');
if (pyIdx < 0 || pyIdx + 1 >= argv.length || sepIdx < 0 || sepIdx + 1 >= argv.length
  || !argv.includes('-b') || !argv.includes('-noaudio') || !argv.includes('--factory-startup') || !argv.includes('--disable-autoexec')) {
  process.stderr.write('usage: blender -b -noaudio --factory-startup --disable-autoexec --python <worker.py> -- <scratch>\\n');
  process.exit(2);
}
const pyScript = argv[pyIdx + 1];
const scratchDir = argv[sepIdx + 1];
if (!fs.existsSync(pyScript) || !fs.existsSync(scratchDir)) {
  process.stderr.write('missing worker.py or scratchDir\\n');
  process.exit(2);
}

// 模拟真实 Blender 在 worker.py 接管 stdout 前打印的一行启动横幅
process.stdout.write('Blender 5.2.3 (hash mock-bridge)\\n');

const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
let openedJob = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const job = JSON.parse(trimmed);
  const reply = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  if (job.op === 'quit') { rl.close(); process.exit(0); }
  if (job.op === 'hello') {
    reply({ id: job.id, ok: true, result: { version: '5.2.3', backend: 'OPTIX', gpu: 'Mock RTX', oidnGpu: true } });
    return;
  }
  if (job.op === 'open') {
    openedJob = job;
    if (job.tokens && job.tokens.pidFile) {
      fs.writeFileSync(job.tokens.pidFile, String(process.pid) + '\\n', 'utf8');
    }
    reply({ id: job.id, ok: true, result: { entities: [{ id: 1, name: 'hero', class: 'mesh' }], fps: job.fps, frames: job.frames, entry: job.entry } });
    return;
  }
  if (job.op === 'probe') {
    reply({ id: job.id, ok: true, result: { kind: job.plan.kind, frame: job.frame, size: job.size, ok: true } });
    return;
  }
  if (job.op === 'query') {
    if (!job.plan || typeof job.plan.kind !== 'string' || !job.plan.kind || !Array.isArray(job.plan.of) || typeof job.plan.tol !== 'number') {
      reply({ id: job.id, ok: false, code: 'contract', message: "KeyError: 'tol' or 'of'" });
      return;
    }
    reply({
      id: job.id, ok: true,
      result: { kind: job.plan.kind, frame: job.frame, of: job.plan.of, tol: job.plan.tol, items: [{ a: 'hero', value: 1.25, unit: 'm', at: [0, 0, 0, 1, 2, 3] }] },
    });
    return;
  }
  if (job.op === 'render') {
    if (!Array.isArray(job.tracks)) {
      reply({ id: job.id, ok: false, code: 'contract', message: "KeyError: 'tracks'" });
      return;
    }
    const [w, h] = job.plan.size;
    if (job.plan.samples === 999) {
      if (openedJob && openedJob.tokens && openedJob.tokens.hangPidFile) {
        fs.writeFileSync(openedJob.tokens.hangPidFile, String(process.pid) + '\\n', 'utf8');
      }
      return;
    }
    const outDir = path.join(job.workspace, job.dir);
    fs.mkdirSync(outDir, { recursive: true });
    // 4 个像素（2x2），覆盖线性段、预乘反预乘截断、全透明归零与半透明预乘白
    const lin = [
      [0.0, 0.002, 0.21404114, 1.0],
      [1.5, -0.2, 0.5, 0.5],
      [0.1, 0.2, 0.3, 0.0],
      job.plan.angleDeg === 180 ? [0.5, 0.5, 0.5, 0.5] : [1.0, 1.0, 1.0, 1.0],
    ];
    const colorBuf = Buffer.alloc(w * h * 4 * 4);
    for (let i = 0; i < w * h; i++) {
      const px = lin[i % lin.length];
      for (let c = 0; c < 4; c++) colorBuf.writeFloatLE(px[c], i * 16 + c * 4);
    }
    const colorRel = job.dir + '/color.f32';
    fs.writeFileSync(path.join(job.workspace, colorRel), colorBuf);
    const layers = {
      color: { file: colorRel, shape: [h, w, 4], components: ['R', 'G', 'B', 'A'], hash: sha256(colorBuf) },
    };
    if (job.plan.layers.includes('depth')) {
      const depthBuf = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) depthBuf.writeFloatLE(2.5 + i * 0.5, i * 4);
      const rel = job.dir + '/depth.f32';
      fs.writeFileSync(path.join(job.workspace, rel), depthBuf);
      layers.depth = { file: rel, shape: [h, w, 1], components: ['Z'], hash: sha256(depthBuf) };
    }
    if (job.plan.layers.includes('normal')) {
      const normBuf = Buffer.alloc(w * h * 3 * 4);
      for (let i = 0; i < w * h; i++) {
        normBuf.writeFloatLE(0.0, i * 12);
        normBuf.writeFloatLE(1.0, i * 12 + 4);
        normBuf.writeFloatLE(0.0, i * 12 + 8);
      }
      const rel = job.dir + '/normal.f32';
      fs.writeFileSync(path.join(job.workspace, rel), normBuf);
      layers.normal = { file: rel, shape: [h, w, 3], components: ['X', 'Y', 'Z'], hash: sha256(normBuf) };
    }
    if (job.plan.layers.includes('objectId')) {
      const idBuf = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) idBuf.writeUInt32LE(10 + i, i * 4);
      const rel = job.dir + '/objectId.u32';
      fs.writeFileSync(path.join(job.workspace, rel), idBuf);
      layers.objectId = { file: rel, shape: [h, w, 1], components: ['id'], hash: sha256(idBuf) };
    }
    reply({
      id: job.id, ok: true,
      result: {
        layers, timing: { stateMs: 0.4, renderMs: 4.5, readbackMs: 0.6 },
        entities: [{ id: 'hero', box: [0.1, 0.1, 0.8, 0.8] }],
        texts: [{ text: 'HI', box: [0.2, 0.2, 0.4, 0.3] }],
        stats: { samples: job.plan.samples, frame: job.frame, f: job.f, angleDeg: job.plan.angleDeg, position: job.plan.position, shutterSamples: job.plan.shutterSamples ?? null },
        f: job.f,
      },
    });
    return;
  }
  reply({ id: job.id, ok: false, code: 'unknown-op', message: 'unknown op: ' + String(job.op) });
});
`;

const MOCK_PATHTRACE_SOURCE = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const zlib = require('node:zlib');

const args = process.argv.slice(2);
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodeRgbaPng(w, h, rgba) {
  const stride = w * 4;
  const scan = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    scan[y * (1 + stride)] = 0;
    rgba.copy(scan, y * (1 + stride) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

if (args.length === 0) {
  process.stderr.write('usage: pt-render serve [--presets <dir>] | info\\n');
  process.exit(2);
}
if (args[0] === 'info') {
  process.stdout.write(JSON.stringify({ adapter: 'Mock Pathtrace GPU', backend: 'Vulkan', hwrt: true }) + '\\n');
  process.exit(0);
}
if (args[0] === 'serve') {
  process.stdout.write(JSON.stringify({ ready: true, adapter: 'Mock Pathtrace GPU' }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const job = JSON.parse(trimmed);
    const reply = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    if (job.op === 'caps' || !job.game) {
      reply({ id: job.id ?? null, ok: false, error: 'unsupported request: expected serve job with game' });
      return;
    }
    const dir = path.dirname(job.game);
    if (fs.existsSync(dir)) {
      fs.writeFileSync(path.join(dir, 'serve.pid'), String(process.pid) + '\\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'last-job.json'), JSON.stringify({ ...job, argv: args }), 'utf8');
    }
    if (String(job.game).includes('hang')) {
      fs.writeFileSync(path.join(dir, 'hang-serve.pid'), String(process.pid) + '\\n', 'utf8');
      return;
    }
    const w = Number(job.width || 2), h = Number(job.height || 2), seq = Number(job.seq || 0);
    const rgba = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = (15 + i * 11 + seq) & 0xff;
      rgba[i * 4 + 1] = (35 + i * 13) & 0xff;
      rgba[i * 4 + 2] = (55 + i * 17) & 0xff;
      rgba[i * 4 + 3] = (200 + i * 5) & 0xff;
    }
    fs.writeFileSync(job.out, encodeRgbaPng(w, h, rgba));
    reply({ id: job.id, ok: true, stats: { spp: job.spp || 1, width: w, height: h }, traceMs: 12.5 });
  });
  return;
}
process.stderr.write('unknown command\\n');
process.exit(2);
`;

const CUSTOM_IPC_WORKER_SOURCE = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const idIdx = process.argv.indexOf('--backend-id');
const backendId = idIdx >= 0 && process.argv[idIdx + 1]
  ? process.argv[idIdx + 1]
  : (process.argv.includes('--core-render-bin') ? 'beiming-core-pt' : 'ext.blender');
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const req = JSON.parse(trimmed);
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (req.op === 'caps') {
    send({
      id: req.id, ok: true,
      result: {
        format: 'caps/1.0', backendId,
        renderMode: backendId.startsWith('ext.') ? 'external' : 'pathtrace',
        deviceClass: 'gpu', transport: 'ipc-jsonl', formats: ['rgba8'], aov: [], sceneQuery: [],
      },
    });
    return;
  }
  if (req.op === 'open') { send({ id: req.id, ok: true, result: { opened: true } }); return; }
  if (req.op === 'query') { send({ id: req.id, ok: true, result: { argv: process.argv.slice(2), mode: 'custom-worker' } }); return; }
  if (req.op === 'close') { send({ id: req.id, ok: true, result: { closed: true } }); rl.close(); process.exit(0); }
});
`;

test('ext.blender 协议桥端到端：强校验 --python 启动、hello/open/probe/query/render 线性转 sRGB + AOV 解码与孙进程回收', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-blender-bridge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBlender = await writeExecutableStub(dir, 'mock-blender', MOCK_BLENDER_SOURCE);
  const mockWorkerPy = path.join(dir, 'mock-worker.py');
  await fs.writeFile(mockWorkerPy, '# mock worker.py\n', 'utf8');

  // 1. 缺 --python 直接启动模拟 Blender 必须退出失败（验证桩真实约束）
  const bareRun = spawnSync(mockBlender, ['-b'], {
    encoding: 'utf8', windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(mockBlender),
  });
  assert.equal(bareRun.status, 2);

  const pidFile = path.join(dir, 'blender.pid');
  const entryPy = path.join(dir, 'shot.py');
  await fs.writeFile(entryPy, '# shot entry\n', 'utf8');

  const backend = createBlenderBackend({
    env: { BEIMING_BLENDER: mockBlender },
    pythonWorkerPath: mockWorkerPy,
    timeoutMs: 15_000,
  });
  const session = await backend.open({
    entry: entryPy,
    output: { size: [2, 2], fps: '24/1' },
    frames: 24,
    tokens: { pidFile },
  });
  t.after(() => session.close());

  assert.equal(session.caps.backendId, 'ext.blender');
  assert.equal(session.caps.renderMode, 'external');
  assert.deepEqual(session.caps.formats, ['rgba8']);
  assert.deepEqual(session.caps.aov, ['depth', 'normal', 'objectId']);
  assert.deepEqual(session.caps.sceneQuery, ['bbox3d', 'anchor']);

  // 轻量 probe（无 plan）与转发 probe（含 plan）均须正常
  const lightProbe = await session.probe({ frame: 0 });
  assert.equal(lightProbe.ok, true);
  assert.equal(lightProbe.hello.version, '5.2.3');
  const planProbe = await session.probe({ frame: 3, plan: { kind: 'probe.bounds', of: ['hero'] } });
  assert.equal(planProbe.ok, true);
  assert.equal(planProbe.frame, 3);

  // query 转发（不传 tol 补默认 0.001 + 顶层简写）与缺 plan.kind 的 Fail-Closed 校验
  const queryRes = await session.query({ frame: 2, plan: { kind: 'bbox3d', of: ['hero'] } });
  assert.equal(queryRes.kind, 'bbox3d');
  assert.equal(queryRes.tol, 0.001);
  assert.deepEqual(queryRes.of, ['hero']);
  assert.equal(queryRes.items[0].a, 'hero');
  const shortQuery = await session.query({ frame: 2, kind: 'anchor', of: ['hero'] });
  assert.equal(shortQuery.kind, 'anchor');
  assert.equal(shortQuery.tol, 0.001);
  assert.deepEqual(shortQuery.of, ['hero']);
  await assert.rejects(() => session.query({}), (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT');
  await assert.rejects(() => session.query({ frame: 2, plan: {} }), (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT');

  // renderFrame：逐字节验证线性 Rec.709 -> AgX sRGB 编码与 depth / normal / objectId AOV
  const frame0 = await session.renderFrame(0, { aov: ['depth', 'normal', 'objectId'], samples: 8 });
  assert.equal(frame0.frame, 0);
  assert.equal(frame0.width, 2);
  assert.equal(frame0.height, 2);
  assert.equal(frame0.colorSpace, 'srgb');
  assert.equal(frame0.format, 'rgba8');
  assert.ok(frame0.pixels instanceof Uint8Array);
  // 像素 0: linear [0.0, 0.002, 0.21404114, 1.0] -> AgX sRGB
  assert.deepEqual([...frame0.pixels.slice(0, 4)], [...agxBytes([0.0, 0.002, 0.21404114]), 255]);
  // 像素 1: premul linear [1.5, -0.2, 0.5, 0.5] -> unpremul [3.0, -0.4, 1.0] -> AgX sRGB（保留 HDR 层次）
  assert.deepEqual([...frame0.pixels.slice(4, 8)], [...agxBytes([3.0, -0.4, 1.0]), 128]);
  // 像素 2: alpha=0 归零；像素 3: [1, 1, 1, 1] -> AgX sRGB
  assert.deepEqual([...frame0.pixels.slice(8, 16)], [0, 0, 0, 0, ...agxBytes([1.0, 1.0, 1.0]), 255]);

  const depth = frame0.aux.get('depth');
  assert.ok(depth instanceof Float32Array);
  assert.deepEqual([...depth], [2.5, 3.0, 3.5, 4.0]);
  const normal = frame0.aux.get('normal');
  assert.ok(normal instanceof Float32Array);
  assert.deepEqual([...normal.slice(0, 3)], [0, 1, 0]);
  const objectId = frame0.aux.get('objectId');
  assert.ok(objectId instanceof Uint32Array);
  assert.deepEqual([...objectId], [10, 11, 12, 13]);
  assert.equal(frame0.telemetry?.renderMs, 4.5);
  assert.equal(frame0.telemetry?.timing?.renderMs, 4.5);
  assert.deepEqual(frame0.telemetry?.entities, [{ id: 'hero', box: [0.1, 0.1, 0.8, 0.8] }]);
  assert.deepEqual(frame0.telemetry?.texts, [{ text: 'HI', box: [0.2, 0.2, 0.4, 0.3] }]);
  assert.equal(frame0.telemetry?.stats?.samples, 8);
  const frameNoTracks = await session.renderFrame(0, { aov: ['depth', 'objectId'] });
  assert.deepEqual(frameNoTracks.telemetry?.entities, [{ id: 'hero', box: [0.1, 0.1, 0.8, 0.8] }]);
  assert.deepEqual(frameNoTracks.telemetry?.texts, [{ text: 'HI', box: [0.2, 0.2, 0.4, 0.3] }]);

  const blenderPid = await waitForPidFile(pidFile);
  assert.equal(isPidAlive(blenderPid), true, '关闭前模拟 Blender 孙进程应存活');
  await session.close();
  assert.equal(await waitForPidDead(blenderPid), true, 'session.close() 后模拟 Blender 孙进程必须彻底回收');

  // 1b. FilmIR shot.module + in=24 局部帧号换算 + 嵌套 shutter 透传 + 半透明预乘白反预乘校验
  const blenderFilmIr = await backend.open({
    id: 's2', in: 24, out: 48, backend: 'ext.blender', module: entryPy,
    shutter: { angleDeg: 180, samples: 8, position: 'center' },
    colorRef: 'srgb', output: { size: [2, 2], fps: '24/1' },
  });
  const s2Probe = await blenderFilmIr.probe({ frame: 27, plan: { kind: 'probe.bounds', of: ['hero'] } });
  const s2Query = await blenderFilmIr.query({ frame: 26, kind: 'bbox3d', of: ['hero'] });
  assert.equal(s2Probe.frame, 3);
  assert.equal(s2Query.frame, 2);
  const blenderIrFrame = await blenderFilmIr.renderFrame(24, { aov: [] });
  assert.equal(blenderIrFrame.frame, 24);
  assert.equal(blenderIrFrame.telemetry?.stats?.frame, 0);
  assert.equal(blenderIrFrame.telemetry?.stats?.f, 0);
  assert.equal(blenderIrFrame.telemetry?.stats?.angleDeg, 180);
  assert.equal(blenderIrFrame.telemetry?.stats?.position, 'center');
  assert.equal(blenderIrFrame.telemetry?.stats?.shutterSamples, 8);
  assert.deepEqual([...blenderIrFrame.pixels.slice(12, 16)], [...agxBytes([1.0, 1.0, 1.0]), 128]);
  await blenderFilmIr.close();

  // 2. AbortSignal 取消挂起 render 后模拟 Blender 孙进程必须彻底死亡
  const hangPidFile = path.join(dir, 'hang-blender.pid');
  const controller = new AbortController();
  const hangSession = await backend.open(
    { entry: entryPy, output: { size: [2, 2], fps: '24/1' }, tokens: { hangPidFile } },
    controller.signal,
  );
  const pendingRender = hangSession.renderFrame(0, { samples: 999 });
  const hangPid = await waitForPidFile(hangPidFile);
  assert.equal(isPidAlive(hangPid), true, '取消前挂起 Blender 孙进程应存活');
  controller.abort(new Error('cancel-blender-bridge'));
  await assert.rejects(pendingRender, (err) => err instanceof Error && err.message === 'cancel-blender-bridge');
  await hangSession.close();
  assert.equal(await waitForPidDead(hangPid), true, 'AbortSignal 取消后挂起 Blender 孙进程必须彻底回收');
});

test('beiming-pt 与 beiming-vork 协议桥端到端：空参 exit 2 桩经 info + serve 真 PNG 解码、time/seq 精度与孙进程回收', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-pt-bridge-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeExecutableStub(dir, 'mock-pt-render', MOCK_PATHTRACE_SOURCE);

  const bareRun = spawnSync(mockBin, [], {
    encoding: 'utf8', windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(mockBin),
  });
  assert.equal(bareRun.status, 2);

  for (const [id, envKey] of [['beiming-pt', 'BEIMING_PT_BIN'], ['beiming-vork', 'BEIMING_VORK_BIN']]) {
    const sceneDir = path.join(dir, `scene-${id}`);
    const presetsDir = path.join(dir, `presets-${id}`);
    await fs.mkdir(sceneDir, { recursive: true });
    await fs.mkdir(presetsDir, { recursive: true });
    const gameFile = path.join(sceneDir, 'scene.bundle.js');
    await fs.writeFile(gameFile, '// bundle\n', 'utf8');

    const backend = createPathtraceBackend({
      id,
      env: { [envKey]: mockBin },
      timeoutMs: 15_000,
    });
    const session = await backend.open({
      game: gameFile,
      assets: sceneDir,
      room: `room-${id}`,
      seed: 42,
      spp: 8,
      preset: 'cinematic',
      presetsDir,
      output: { size: [2, 2], fps: '24/1' },
    });
    assert.equal(session.caps.backendId, id);
    assert.equal(session.caps.renderMode, 'pathtrace');
    assert.deepEqual(session.caps.formats, ['rgba8']);

    const probe = await session.probe({ frame: 0 });
    assert.equal(probe.ok, true);
    assert.equal(probe.backendId, id);
    assert.equal(probe.info.adapter, 'Mock Pathtrace GPU');

    const frame12 = await session.renderFrame(12);
    assert.equal(frame12.frame, 12);
    assert.equal(frame12.width, 2);
    assert.equal(frame12.height, 2);
    assert.equal(frame12.format, 'rgba8');
    assert.equal(frame12.colorSpace, 'srgb');
    assert.ok(frame12.pixels instanceof Uint8Array);
    for (let i = 0; i < 4; i++) {
      assert.equal(frame12.pixels[i * 4], (15 + i * 11 + 12) & 0xff);
      assert.equal(frame12.pixels[i * 4 + 1], (35 + i * 13) & 0xff);
      assert.equal(frame12.pixels[i * 4 + 2], (55 + i * 17) & 0xff);
      assert.equal(frame12.pixels[i * 4 + 3], (200 + i * 5) & 0xff);
    }
    assert.equal(frame12.telemetry?.spp, 8);
    assert.equal(frame12.telemetry?.traceMs, 12.5);
    assert.equal(frame12.telemetry?.adapter, 'Mock Pathtrace GPU');

    const job = JSON.parse(fsSync.readFileSync(path.join(sceneDir, 'last-job.json'), 'utf8'));
    assert.equal(job.seq, 12);
    assert.equal(job.time, 0.5);
    assert.equal(job.spp, 8);
    assert.equal(job.room, `room-${id}`);
    assert.equal(job.seed, 42);
    assert.equal(job.preset, 'cinematic');
    assert.equal(job.state.frame, 12);
    assert.ok(job.argv.includes('--presets') && job.argv.includes(presetsDir));

    const servePid = await waitForPidFile(path.join(sceneDir, 'serve.pid'));
    assert.equal(isPidAlive(servePid), true, `${id} 关闭前 serve 孙进程应存活`);
    await session.close();
    assert.equal(await waitForPidDead(servePid), true, `${id} session.close() 后 serve 孙进程必须彻底回收`);
  }

  // 标准 FilmIR shot.module 直接 open + renderFrame(0, { aov: [] })
  const filmIrDir = path.join(dir, 'film-ir-pt');
  await fs.mkdir(filmIrDir, { recursive: true });
  const filmIrModule = path.join(filmIrDir, 'scene.bundle.js');
  await fs.writeFile(filmIrModule, '// film-ir bundle\n', 'utf8');
  const filmIrBackend = createPathtraceBackend({ id: 'beiming-pt', env: { BEIMING_PT_BIN: mockBin }, timeoutMs: 15_000 });
  const filmIrSession = await filmIrBackend.open({
    id: 's1', in: 0, out: 24, backend: 'beiming-pt', module: filmIrModule,
    colorRef: 'srgb', output: { size: [2, 2], fps: '24/1' },
  });
  const filmIrFrame = await filmIrSession.renderFrame(0, { aov: [] });
  assert.equal(filmIrFrame.width, 2);
  assert.equal(filmIrFrame.height, 2);
  assert.equal(JSON.parse(fsSync.readFileSync(path.join(filmIrDir, 'last-job.json'), 'utf8')).game, filmIrModule);
  await filmIrSession.close();

  // AbortSignal 取消挂起 serve 孙进程
  const hangDir = path.join(dir, 'hang-scene');
  await fs.mkdir(hangDir, { recursive: true });
  const hangGame = path.join(hangDir, 'hang-bundle.js');
  await fs.writeFile(hangGame, '// hang\n', 'utf8');
  const controller = new AbortController();
  const ptBackend = createPathtraceBackend({ id: 'beiming-pt', env: { BEIMING_PT_BIN: mockBin }, timeoutMs: 15_000 });
  const hangSession = await ptBackend.open({ game: hangGame, output: { size: [2, 2], fps: '24/1' } }, controller.signal);
  const pending = hangSession.renderFrame(0);
  const hangPid = await waitForPidFile(path.join(hangDir, 'hang-serve.pid'));
  assert.equal(isPidAlive(hangPid), true, '取消前挂起 serve 孙进程应存活');
  controller.abort(new Error('cancel-pt-serve'));
  await assert.rejects(pending, (err) => err instanceof Error && err.message === 'cancel-pt-serve');
  await hangSession.close();
  assert.equal(await waitForPidDead(hangPid), true, 'AbortSignal 取消后挂起 serve 孙进程必须彻底回收');
});

test('workerPath 覆盖与 workerPath: null 直连模式对全部 3 个 pathtrace ID 及 ext.blender 均生效', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-workerpath-matrix-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const customWorker = path.join(dir, 'custom-worker.mjs');
  await fs.writeFile(customWorker, CUSTOM_IPC_WORKER_SOURCE, 'utf8');
  const directBin = await writeExecutableStub(dir, 'direct-ipc', `
const readline = require('node:readline');
const backendId = process.argv[2] || 'beiming-pt';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (req.op === 'caps') {
    send({ id: req.id, ok: true, result: { format: 'caps/1.0', backendId, renderMode: backendId.startsWith('ext.') ? 'external' : 'pathtrace', deviceClass: 'gpu', transport: 'ipc-jsonl', formats: ['rgba8'], aov: [], sceneQuery: [] } });
  } else if (req.op === 'open') { send({ id: req.id, ok: true, result: { opened: true } }); }
  else if (req.op === 'query') { send({ id: req.id, ok: true, result: { mode: 'direct-binary', backendId } }); }
  else if (req.op === 'close') { send({ id: req.id, ok: true, result: { closed: true } }); rl.close(); process.exit(0); }
});
`);

  for (const id of ['beiming-pt', 'beiming-vork', 'beiming-core-pt']) {
    // 显式 workerPath
    const customBackend = createPathtraceBackend({ id, binaryPath: directBin, workerPath: customWorker, timeoutMs: 10_000 });
    const s1 = await customBackend.open({ id: 's1' });
    assert.equal(s1.caps.backendId, id);
    const q1 = await s1.query({});
    assert.equal(q1.mode, 'custom-worker');
    await s1.close();

    // workerPath: null 直连模式
    const directBackend = createPathtraceBackend({ id, binaryPath: directBin, workerPath: null, args: [id], timeoutMs: 10_000 });
    const s2 = await directBackend.open({ id: 's1' });
    assert.equal(s2.caps.backendId, id);
    const q2 = await s2.query({});
    assert.equal(q2.mode, 'direct-binary');
    await s2.close();
  }

  // ext.blender 显式 workerPath 与 workerPath: null
  const blenderCustom = createBlenderBackend({ binaryPath: directBin, workerPath: customWorker, timeoutMs: 10_000 });
  const sb1 = await blenderCustom.open({ id: 's1' });
  assert.equal((await sb1.query({})).mode, 'custom-worker');
  await sb1.close();

  const blenderDirect = createBlenderBackend({ binaryPath: directBin, workerPath: null, args: ['ext.blender'], timeoutMs: 10_000 });
  const sb2 = await blenderDirect.open({ id: 's1' });
  assert.equal((await sb2.query({})).mode, 'direct-binary');
  await sb2.close();
});

const MOCK_BLENDER_AOV_SOURCE = `
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const job = JSON.parse(trimmed);
  const reply = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
  if (job.op === 'quit') { rl.close(); process.exit(0); }
  if (job.op === 'hello') { reply({ id: job.id, ok: true, result: { version: '5.2.3', backend: 'CPU' } }); return; }
  if (job.op === 'open') { reply({ id: job.id, ok: true, result: { entities: [] } }); return; }
  if (job.op === 'render') {
    const [w, h] = job.plan.size;
    const outDir = path.join(job.workspace, job.dir);
    fs.mkdirSync(outDir, { recursive: true });
    const colorBuf = Buffer.alloc(w * h * 16);
    for (let i = 0; i < w * h; i++) {
      colorBuf.writeFloatLE(0.5, i * 16);
      colorBuf.writeFloatLE(0.5, i * 16 + 4);
      colorBuf.writeFloatLE(0.5, i * 16 + 8);
      colorBuf.writeFloatLE(1.0, i * 16 + 12);
    }
    const colorRel = path.join(job.dir, 'color.f32');
    fs.writeFileSync(path.join(job.workspace, colorRel), colorBuf);
    const layers = { color: { file: colorRel, shape: [h, w, 4], components: ['R', 'G', 'B', 'A'], hash: sha256(colorBuf) } };
    const omitByFrame = { 1: ['depth'], 2: ['normal'], 3: ['objectId'], 4: ['depth', 'normal', 'objectId'], 5: ['depth'] };
    const omit = new Set(omitByFrame[job.frame] || []);
    const writeAux = (name, comps, type) => {
      if (!job.plan.layers.includes(name) || omit.has(name)) return;
      const buf = Buffer.alloc(w * h * comps * 4);
      for (let i = 0; i < w * h * comps; i++) {
        if (type === 'u32') buf.writeUInt32LE(7 + i, i * 4);
        else buf.writeFloatLE(1.5 + i * 0.25, i * 4);
      }
      const rel = path.join(job.dir, name + '.bin');
      fs.writeFileSync(path.join(job.workspace, rel), buf);
      layers[name] = { file: rel, shape: [h, w, comps], hash: sha256(buf) };
    };
    writeAux('depth', 1, 'f32');
    writeAux('normal', 3, 'f32');
    writeAux('objectId', 1, 'u32');
    if (job.frame === 6 && job.plan.layers.includes('albedo')) {
      const albBuf = Buffer.alloc(w * h * 16);
      const rel = path.join(job.dir, 'albedo.f32');
      fs.writeFileSync(path.join(job.workspace, rel), albBuf);
      layers.albedo = { file: rel, shape: [h, w, 4], hash: sha256(albBuf) };
    }
    if (job.frame === 5) layers.depth = null;
    reply({ id: job.id, ok: true, result: { layers, f: job.f } });
    return;
  }
  reply({ id: job.id, ok: false, code: 'unknown-op', message: String(job.op) });
});
`;

test('item:2817 E-P1-5: ext.blender AOV 缺失或不受支持一律 Fail-Closed 返回 INVALID_VALUE', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-blender-aov-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBlender = await writeExecutableStub(dir, 'mock-blender-aov', MOCK_BLENDER_AOV_SOURCE);
  const mockWorkerPy = path.join(dir, 'mock-worker.py');
  await fs.writeFile(mockWorkerPy, '# mock\n', 'utf8');
  const entryPy = path.join(dir, 'shot.py');
  await fs.writeFile(entryPy, '# shot\n', 'utf8');

  const backend = createBlenderBackend({
    env: { BEIMING_BLENDER: mockBlender },
    pythonWorkerPath: mockWorkerPy,
    timeoutMs: 15_000,
  });
  const session = await backend.open({ entry: entryPy, output: { size: [2, 2], fps: '24/1' }, frames: 8 });
  t.after(() => session.close());

  let posCases = 0;
  let negCases = 0;

  // 正向用例：全部已请求 AOV 存在、重复去重、单层、空列表与省略选项
  const full = await session.renderFrame(0, { aov: ['depth', 'normal', 'objectId'] });
  assert.ok(full.aux.get('depth') instanceof Float32Array);
  assert.ok(full.aux.get('normal') instanceof Float32Array);
  assert.ok(full.aux.get('objectId') instanceof Uint32Array);
  posCases++;
  const dedup = await session.renderFrame(0, { aov: ['depth', 'depth'] });
  assert.ok(dedup.aux.get('depth') instanceof Float32Array);
  assert.equal(dedup.aux.size, 1);
  posCases++;
  const single = await session.renderFrame(0, { aov: ['objectId'] });
  assert.ok(single.aux.get('objectId') instanceof Uint32Array);
  assert.equal(single.aux.size, 1);
  posCases++;
  const emptyAov = await session.renderFrame(4, { aov: [] });
  assert.equal(emptyAov.aux, undefined);
  posCases++;
  const noAovOpt = await session.renderFrame(4, {});
  assert.equal(noAovOpt.aux, undefined);
  posCases++;

  // 负向用例：缺失任一已请求 AOV、null 层、不受支持 AOV、原型键、非数组
  const missingMatrix = [
    [1, ['depth', 'normal', 'objectId'], ['depth']],
    [2, ['depth', 'normal', 'objectId'], ['normal']],
    [3, ['depth', 'normal', 'objectId'], ['objectId']],
    [4, ['depth', 'normal', 'objectId'], ['depth', 'normal', 'objectId']],
    [5, ['depth'], ['depth']],
    [0, ['albedo', 'normal', 'depth'], ['不支持', 'albedo']],
    [6, ['albedo', 'normal', 'depth'], ['不支持', 'albedo']],
    [4, ['albedo'], ['不支持', 'albedo']],
    [0, ['toString'], ['不支持', 'toString']],
    [0, 'depth', ['string']],
    [0, [123], ['不支持', '123']],
  ];
  for (const [frame, aov, expectedTokens] of missingMatrix) {
    await assert.rejects(
      () => session.renderFrame(frame, { aov }),
      (err) => {
        assert.ok(err instanceof CoreError, `frame=${frame} aov=${JSON.stringify(aov)} 应抛 CoreError`);
        assert.equal(err.code, 'INVALID_VALUE');
        for (const tok of expectedTokens) {
          assert.match(err.message, new RegExp(tok), `错误消息须包含 ${tok}：${err.message}`);
        }
        return true;
      },
    );
    negCases++;
  }

  console.log(`[item:2817 E-P1-5] pos_cases=${posCases} neg_cases=${negCases}`);
  assert.ok(posCases > 0 && negCases > 0);
});

test('ext.blender open 白名单兼容既有引擎调用方元数据（runConformanceProbe resolvedPacks / local-executor planId lockHash start end input env），未知键仍 UNKNOWN_FIELD', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-blender-legacy-meta-'));
  t.after(async () => { await fsRetryRm(dir, { recursive: true, force: true }); });
  const mockBlender = await writeExecutableStub(dir, 'mock-blender-meta', MOCK_BLENDER_SOURCE);
  const mockWorkerPy = path.join(dir, 'mock-worker.py');
  await fs.writeFile(mockWorkerPy, '# mock worker.py\n', 'utf8');
  const entryPy = path.join(dir, 'shot.py');
  await fs.writeFile(entryPy, '# shot entry\n', 'utf8');
  const backend = createBlenderBackend({ env: { BEIMING_BLENDER: mockBlender }, pythonWorkerPath: mockWorkerPy, timeoutMs: 15_000 });

  // 1) core/verify/index.mjs:280 runConformanceProbe 的 open 载荷：{ ...shot, output: plan.output, resolvedPacks }
  const probeShot = {
    id: 's1', in: 0, out: 1, backend: 'ext.blender', module: entryPy, colorRef: 'srgb',
    deviceClass: 'gpu', canonicalBackend: 'ext.blender', output: { size: [2, 2], fps: '24/1' }, resolvedPacks: [],
  };
  const s1 = await backend.open(probeShot);
  try {
    const f = await s1.renderFrame(0, { aov: [] });
    assert.equal(f.frame, 0); assert.equal(f.width, 2); assert.equal(f.height, 2);
  } finally { await s1.close(); }

  // 2) core/jobs/local-executor.mjs shotPlanOf()/normalizeShots() 的 open 载荷：planId / lockHash / start / end / input / env；inspect 渲染选项
  const legacyShot = {
    planId: 'plan-1', output: { size: [2, 2], fps: '24/1' }, lockHash: `sha256:${'a'.repeat(64)}`, seed: 42,
    id: 's2', in: 24, out: 48, start: 24, end: 48, backend: 'ext.blender', module: entryPy, colorRef: 'srgb',
    deviceClass: 'gpu', canonicalBackend: 'ext.blender', input: entryPy, env: {},
  };
  const s2 = await backend.open(legacyShot);
  try {
    const f = await s2.renderFrame(24, { aov: [], inspect: true });
    assert.equal(f.frame, 24); assert.equal(f.width, 2);
  } finally { await s2.close(); }

  // 3) 真实 1 帧 conformance probe 路径：runConformanceProbe → backend.open({...shot, output, resolvedPacks}) → renderFrame(aov objectId/depth)
  const registry = createRenderBackendRegistry({ builtins: false, backends: [backend] });
  const probe = await runConformanceProbe({
    spec: { irVersion: '1.0', id: 'ext-blender-probe', seed: 1, output: { size: [2, 2], fps: '24/1', frames: 1 }, shots: [{ id: 's1', in: 0, out: 1, backend: 'ext.blender', module: entryPy, colorRef: 'srgb' }] },
    backendRegistry: registry,
  });
  assert.equal(probe.frames.length, 1);
  assert.equal(probe.frames[0].frame, 0);
  assert.equal(probe.frames[0].shotId, 's1');
  assert.match(probe.frames[0].frameDigest, /^sha256:[0-9a-f]{64}$/);

  // 4) Fail-Closed 底线：未声明未知键与拼写错误（含近似 resolvedPack）仍抛 UNKNOWN_FIELD 并自引导
  for (const bad of [{ ...probeShot, bogusField: 1 }, { ...legacyShot, resolvedPack: [] }, { ...probeShot, module: entryPy, resovledPacks: [] }]) {
    await assert.rejects(() => backend.open(bad), (e) => {
      assert.ok(e instanceof CoreError, `应为 CoreError，收到 ${e?.name}`);
      assert.equal(e.code, 'UNKNOWN_FIELD');
      assert.match(e.message, /未知字段/);
      assert.match(e.message, /合法字段：/);
      return true;
    }, `未知键应被拒收：${JSON.stringify(bad).slice(0, 120)}`);
  }
});
