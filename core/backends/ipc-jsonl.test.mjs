// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import {
  BUILTIN_CAPS_DESCRIPTORS,
  CANONICAL_BACKEND_IDS,
  CAPS_FORMAT,
  createCapsDescriptor,
  getBuiltinCapsDescriptor,
  validateCapsDescriptor,
} from './caps.mjs';
import { PLUGIN_KINDS, PLUGIN_MANIFEST_FORMAT, validatePluginManifest } from './plugin-manifest.mjs';
import { createIpcJsonlBackend, createIpcJsonlClient, decodeIpcFramePacket } from './ipc-jsonl.mjs';
import { createPathtraceBackend } from './pathtrace.mjs';
import { createBlenderBackend } from './blender.mjs';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
// 上帝 #843：被测的挂起请求超时阈值。看门狗只在超时逻辑坏掉（请求永无结果）时把「挂死」变成「必红」，通过路径不经过它。
const REQUEST_TIMEOUT_MS = 120;
const WATCHDOG_MS = 15_000;

const MOCK_IPC_WORKER_SOURCE = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const mode = process.argv[2] || 'ok';
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  if (mode === 'hang' && req.op === 'render') { process.stderr.write('READY_HANG\\n'); return; }
  if (mode === 'bad-json' && req.op === 'render') { process.stdout.write('{not-json\\n'); return; }
  if (mode === 'bad-frame' && req.op === 'render') {
    send({ id: req.id, ok: true, result: { frame: 0, width: 2, height: 2, format: 'rgba8', pixels: [1, 2] } });
    return;
  }
  if (req.op === 'caps') {
    send({
      id: req.id,
      ok: true,
      result: {
        format: 'caps/1.0',
        backendId: 'ext.mock-ipc',
        renderMode: 'external',
        deviceClass: 'gpu',
        transport: 'ipc-jsonl',
        formats: ['rgba8'],
        aov: ['objectId', 'depth'],
        sceneQuery: ['bbox3d'],
        executorDigest: '${VALID_DIGEST}',
      },
    });
    return;
  }
  if (req.op === 'open') { send({ id: req.id, ok: true, result: { opened: true } }); return; }
  if (req.op === 'render') {
    const w = 2, h = 2;
    const pixels = Buffer.from(new Uint8Array(w * h * 4).fill(120 + (req.params.frame || 0))).toString('base64');
    const objId = Buffer.from(new Uint32Array(w * h).fill(3).buffer).toString('base64');
    const depth = Buffer.from(new Float32Array(w * h).fill(1.5).buffer).toString('base64');
    send({
      id: req.id,
      ok: true,
      result: {
        frame: req.params.frame,
        width: w,
        height: h,
        colorSpace: 'srgb',
        format: 'rgba8',
        pixelsBase64: pixels,
        aux: { objectId: objId, depth },
      },
    });
    return;
  }
  if (req.op === 'query') { send({ id: req.id, ok: true, result: { bbox3d: [0, 0, 0, 1, 1, 1] } }); return; }
  if (req.op === 'probe') { send({ id: req.id, ok: true, result: { ok: true, frame: req.params.frame ?? 0 } }); return; }
  if (req.op === 'close') { send({ id: req.id, ok: true, result: { closed: true } }); rl.close(); process.exit(0); }
});
`;

test('caps/1.0 covers all 8 canonical backend classes (7 built-in + ext.<id>) and fails closed on bad schemas', () => {
  assert.equal(CANONICAL_BACKEND_IDS.length, 7);
  for (const id of CANONICAL_BACKEND_IDS) {
    const desc = BUILTIN_CAPS_DESCRIPTORS[id];
    assert.equal(desc.format, CAPS_FORMAT);
    assert.equal(desc.backendId, id);
    assert.ok(Object.isFrozen(desc));
    assert.equal(validateCapsDescriptor(desc).backendId, id);
  }
  const extDesc = getBuiltinCapsDescriptor('ext.custom-toon');
  assert.equal(extDesc.backendId, 'ext.custom-toon');
  assert.equal(extDesc.renderMode, 'external');
  assert.equal(extDesc.transport, 'ipc-jsonl');

  const built = createCapsDescriptor({ backendId: 'ext.custom-toon', executorDigest: VALID_DIGEST });
  assert.equal(built.executorDigest, VALID_DIGEST);

  assert.throws(() => validateCapsDescriptor({ format: 'caps/0.9', backendId: 'beiming-webgpu', renderMode: 'stylized-raster', deviceClass: 'gpu', transport: 'in-process' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ format: CAPS_FORMAT, backendId: 'bad-id', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl' }), CoreError);
  assert.throws(() => validateCapsDescriptor({ format: CAPS_FORMAT, backendId: 'ext.x', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl', executorDigest: 'md5:123' }), CoreError);
});

test('plugin-manifest/1.0 validates all 4 plugin kinds and enforces copyleft/commercial/traversal firewalls', () => {
  assert.deepEqual(PLUGIN_KINDS, ['render-backend', 'card-pack', 'audio-provider', 'qa-probe']);
  const common = { format: PLUGIN_MANIFEST_FORMAT, version: '1.2.3', license: 'MIT', entry: 'index.mjs', executorDigest: VALID_DIGEST };

  assert.equal(validatePluginManifest({ ...common, id: 'ext.rb', kind: 'render-backend', backendId: 'ext.rb', isolation: 'subprocess' }).kind, 'render-backend');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.pack', kind: 'card-pack', cards: ['card.a@1'] }).kind, 'card-pack');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.aud', kind: 'audio-provider', commercialLicense: true, tiers: ['tier2'] }).kind, 'audio-provider');
  assert.equal(validatePluginManifest({ ...common, id: 'ext.qa', kind: 'qa-probe', metrics: ['iou', 'psnr'] }).kind, 'qa-probe');

  // 禁止 GPL in-process 装载（允许 subprocess 隔离）
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.gpl', kind: 'render-backend', backendId: 'ext.gpl', license: 'GPL-3.0-only', isolation: 'in-process' }), CoreError);
  assert.equal(validatePluginManifest({ ...common, id: 'ext.gpl', kind: 'render-backend', backendId: 'ext.gpl', license: 'GPL-3.0-only', isolation: 'subprocess' }).isolation, 'subprocess');

  // 禁止 #286 非商用音频权重与路径穿越
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.aud-nc', kind: 'audio-provider', commercialLicense: false, tiers: ['tier3'] }), CoreError);
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.trav', kind: 'qa-probe', entry: '../escape.mjs', metrics: ['iou'] }), CoreError);
});

test('ipc-jsonl runs live subprocess handshake/open/render/query/probe/close and fails closed on timeout, bad JSON, or bad FramePacket', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-ipc-test-'));
  const workerPath = path.join(dir, 'worker.mjs');
  await fs.writeFile(workerPath, MOCK_IPC_WORKER_SOURCE, 'utf8');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 1. 正常全链路：caps/1.0 握手 -> open -> renderFrame (含 AOV) -> query -> probe -> close
  const backend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'ok'], timeoutMs: 3000 });
  const session = await backend.open({ id: 's1', output: { size: [2, 2], fps: '24/1' } });
  assert.equal(session.caps.backendId, 'ext.mock-ipc');
  assert.equal(session.executorDigest, VALID_DIGEST);

  const frame0 = await session.renderFrame(0, { aov: ['objectId', 'depth'] });
  assert.equal(frame0.width, 2);
  assert.equal(frame0.pixels[0], 120);
  assert.equal(frame0.aux.get('objectId')[0], 3);
  assert.equal(frame0.aux.get('depth')[0], 1.5);

  const qRes = await session.query({ type: 'bbox3d' });
  assert.deepEqual(qRes.bbox3d, [0, 0, 0, 1, 1, 1]);
  const pRes = await session.probe({ frame: 2 });
  assert.equal(pRes.ok, true);
  await session.close();

  // 2. 超时必须 Fail-Closed 抛 TIMEOUT_RENDER 并清理子进程。
  //    上帝 #843：握手（caps/open）与被测的挂起 render 共用同一个静态 timeoutMs，而真子进程冷启动是真实墙钟，
  //    阈值一小，慢机上 open() 就先于被测请求超时。这里经 spawnFn 注入进程内假子进程：握手应答在同一事件循环回合内
  //    回包，不与 120ms 赛跑；被测的超时只作用于随后挂起的 render。真子进程全链路由本用例其余段覆盖。
  const fakeChild = createFakeIpcChild({ hangOps: ['render'] });
  const hangBackend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: 'mock-ipc-fake', timeoutMs: REQUEST_TIMEOUT_MS, spawnFn: () => fakeChild });
  const hangSession = await withWatchdog(() => hangBackend.open({ id: 's1' }), WATCHDOG_MS, `假子进程握手 ${WATCHDOG_MS}ms 内未完成`);
  await assert.rejects(
    () => withWatchdog(() => hangSession.renderFrame(0), WATCHDOG_MS, `挂起 render ${WATCHDOG_MS}ms 内未以超时收场`),
    (err) => err instanceof CoreError && err.code === 'TIMEOUT_RENDER' && err.path === '/ipc/render' && err.received === REQUEST_TIMEOUT_MS,
  );
  assert.equal(fakeChild.stdin.destroyed, true, '超时必须立即关闭子进程传输');
  await hangSession.close();
  assert.ok(fakeChild.exitCode !== null || fakeChild.signalCode !== null, '超时后子进程必须已退出');

  // 3. 损坏 JSON 必须 Fail-Closed
  const badJsonBackend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'bad-json'], timeoutMs: 2000 });
  const badJsonSession = await badJsonBackend.open({ id: 's1' });
  await assert.rejects(() => badJsonSession.renderFrame(0), (err) => err instanceof CoreError && err.code === 'INVALID_JSON');
  await badJsonSession.close();

  // 4. 非法 FramePacket 长度必须被 assertFramePacket 拦截
  const badFrameBackend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'bad-frame'], timeoutMs: 2000 });
  const badFrameSession = await badFrameBackend.open({ id: 's1' });
  await assert.rejects(() => badFrameSession.renderFrame(0), /pixels 长度/);
  await badFrameSession.close();

  assert.throws(() => decodeIpcFramePacket({ frame: 0, width: 2, height: 2, format: 'bogus', pixels: [] }), CoreError);
});

test('pathtrace and blender adapters Fail-Closed with ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503) when binary is absent', async () => {
  for (const id of ['beiming-pt', 'beiming-vork', 'beiming-core-pt']) {
    const backend = createPathtraceBackend({ id, env: {} });
    assert.equal(backend.id, id);
    await assert.rejects(
      () => backend.open({ id: 's1' }),
      (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
    );
  }
  const blender = createBlenderBackend({ env: {} });
  assert.equal(blender.id, 'ext.blender');
  await assert.rejects(
    () => blender.open({ id: 's1' }),
    (err) => err instanceof CoreError && err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );
});

test('child.stdin 异步 EPIPE 不崩宿主：秒退子进程 + 大 payload 写入以 CoreError 拒绝', async () => {
  const client = createIpcJsonlClient({
    backendId: 'ext.epipe',
    command: process.execPath,
    args: ['-e', 'process.exit(0)'],
    timeoutMs: 2000,
  });
  // 子进程秒退，紧随其后写入大 payload，触发异步 EPIPE / ERR_STREAM_DESTROYED；宿主进程不得抛未捕获错误。
  await assert.rejects(
    () => client.request('render', { blob: 'x'.repeat(8 * 1024 * 1024) }),
    (err) => err instanceof CoreError,
  );
  await client.close();
});

function createTrackedHangSpawn() {
  let spawnedChild = null;
  let resolveReady;
  let resolveExit;
  const readyHang = new Promise((resolve) => { resolveReady = resolve; });
  const childExited = new Promise((resolve) => { resolveExit = resolve; });
  const spawnFn = (command, args, options) => {
    const child = spawn(command, args, options);
    spawnedChild = child;
    let buf = '';
    child.stderr?.on('data', (chunk) => {
      buf += String(chunk);
      if (buf.includes('READY_HANG')) resolveReady();
    });
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
    return child;
  };
  return { spawnFn, readyHang, childExited, getChild: () => spawnedChild };
}

/** 看门狗：被测的超时逻辑若坏掉，挂起请求永无结果；到点判红，不让 node --test 永久挂起。 */
function withWatchdog(start, ms, message) {
  let timer = null;
  const watchdog = new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([Promise.resolve().then(start), watchdog]).finally(() => clearTimeout(timer));
}

/**
 * 进程内假子进程（上帝 #843）：经 spawnFn 注入 ipc-jsonl，握手应答在同一事件循环回合内回包，不依赖子进程冷启动墙钟。
 * hangOps 里的请求不回包（模拟挂起）；关闭 stdin 或 kill 都视作子进程退出。
 */
function createFakeIpcChild({ hangOps = [] } = {}) {
  const replies = { caps: { format: 'caps/1.0', backendId: 'ext.mock-ipc', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl', formats: ['rgba8'], aov: [], sceneQuery: [], executorDigest: VALID_DIGEST }, open: { opened: true } };
  const child = new EventEmitter();
  const stdin = new PassThrough();
  let exited = false;
  const exitWith = (code, signal) => {
    if (exited) return;
    exited = true;
    setImmediate(() => {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
    });
  };
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.pid = 0; // 恒为假值：win32 兜底的 taskkill 拿不到 PID，不会去杀真实进程
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal = 'SIGTERM') => { exitWith(null, signal); return true; };
  stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      if (hangOps.includes(req.op)) continue;
      child.stdout.write(`${JSON.stringify({ id: req.id, ok: true, result: replies[req.op] })}\n`);
    }
  });
  stdin.on('close', () => exitWith(0, null));
  return child;
}

test('单次 AbortSignal 取消挂起 render：握手后立即以指定原因拒绝并退出子进程', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-abort-'));
  const workerPath = path.join(dir, 'worker.mjs');
  await fs.writeFile(workerPath, MOCK_IPC_WORKER_SOURCE, 'utf8');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const tracker = createTrackedHangSpawn();
  const backend = createIpcJsonlBackend({
    id: 'ext.mock-ipc',
    command: process.execPath,
    args: [workerPath, 'hang'],
    timeoutMs: 30_000,
    spawnFn: tracker.spawnFn,
  });
  const session = await backend.open({ id: 's1' });
  const controller = new AbortController();
  const pending = session.renderFrame(0, {}, controller.signal);
  await tracker.readyHang;
  controller.abort(new Error('cancel-now'));
  await assert.rejects(pending, (err) => err instanceof Error && err.message === 'cancel-now');
  await session.close();
  await tracker.childExited;
  const child = tracker.getChild();
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

test('open(shot, signal) 绑定 session 级 AbortSignal：挂起 renderFrame(0) 无单次 sig 也立即取消并退出子进程', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-session-abort-'));
  const workerPath = path.join(dir, 'worker.mjs');
  await fs.writeFile(workerPath, MOCK_IPC_WORKER_SOURCE, 'utf8');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const tracker = createTrackedHangSpawn();
  const backend = createIpcJsonlBackend({
    id: 'ext.mock-ipc',
    command: process.execPath,
    args: [workerPath, 'hang'],
    timeoutMs: 30_000,
    spawnFn: tracker.spawnFn,
  });
  const controller = new AbortController();
  const session = await backend.open({ id: 's1' }, controller.signal);
  const pending = session.renderFrame(0);
  await tracker.readyHang;
  controller.abort(new Error('session-cancel'));
  await assert.rejects(pending, (err) => err instanceof Error && err.message === 'session-cancel');
  await assert.rejects(() => session.renderFrame(1), (err) => err instanceof Error && err.message === 'session-cancel');
  await assert.rejects(() => session.query({}), (err) => err instanceof Error && err.message === 'session-cancel');
  await assert.rejects(() => session.probe({}), (err) => err instanceof Error && err.message === 'session-cancel');
  await session.close();
  await tracker.childExited;
  const child = tracker.getChild();
  assert.ok(child.exitCode !== null || child.signalCode !== null);
});

const CORE_RENDER_STUB_SOURCE = `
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
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}
function encodeRgbaPng(w, h, rgba) {
  const stride = w * 4;
  const scan = Buffer.alloc(h * (1 + stride));
  for (let y = 0; y < h; y++) {
    scan[y * (1 + stride)] = 0;
    rgba.copy(scan, y * (1 + stride) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(scan)), chunk('IEND', Buffer.alloc(0))]);
}

if (args.length === 0) {
  process.stderr.write('usage: core-render serve [--pack-only] | info | pack-info | render-pack\\n');
  process.exit(2);
}
if (args[0] === 'info') {
  process.stdout.write(JSON.stringify({
    adapter: 'Mock Vulkan GPU',
    hwrt: true,
    backend: 'Vulkan',
    device_type: 'DiscreteGpu',
    driver: 'mock-1.0',
  }) + '\\n');
  process.exit(0);
}
if (args[0] === 'serve') {
  if (!args.includes('--pack-only')) {
    process.stderr.write('expected --pack-only\\n');
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({
    ready: true,
    adapter: 'Mock Vulkan GPU',
    init_ms: 1.5,
    pack_only: true,
    script_runtime: false,
  }) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const req = JSON.parse(trimmed);
    const reply = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    if (req.op === 'pack-info') {
      if (req.pack && fs.existsSync(req.pack)) {
        fs.writeFileSync(path.join(req.pack, 'serve.pid'), String(process.pid) + '\\n', 'utf8');
      }
      const frames = Array.isArray(req.frames) ? req.frames : [0];
      reply({ id: req.id, ok: true, info: frames.map((f) => ({ frame: f, pack: req.pack, meshes: 2 })) });
      return;
    }
    if (req.op === 'render-pack') {
      if (req.pack && fs.existsSync(req.pack)) {
        fs.writeFileSync(path.join(req.pack, 'serve.pid'), String(process.pid) + '\\n', 'utf8');
        fs.writeFileSync(path.join(req.pack, 'last-render-pack.json'), JSON.stringify(req), 'utf8');
      }
      if (String(req.pack || '').includes('bad-tree')) {
        // 停机夹具：serve leader 拉一个免疫 SIGTERM 的同组孙进程（继承 pgid），等它就绪后输出非法 JSON，worker 据此启动一条不等待的回收链。
        const treePidFile = path.join(req.pack, 'tree-grandchild.pid');
        require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", treePidFile], { stdio: 'ignore' });
        const emitBadJsonWhenTreeReady = (deadline) => {
          if (fs.existsSync(treePidFile)) { process.stdout.write('not-json\\n'); return; }
          if (Date.now() < deadline) setTimeout(emitBadJsonWhenTreeReady, 10, deadline);
        };
        emitBadJsonWhenTreeReady(Date.now() + 4000);
        return;
      }
      if (String(req.pack || '').includes('hang-tree')) {
        // 组级回收夹具：serve leader 再拉一个免疫 SIGTERM 的同组孙进程（继承 pgid），自身挂起不回包。
        const treePidFile = path.join(req.pack, 'tree-grandchild.pid');
        require('node:child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", treePidFile], { stdio: 'ignore' });
        return;
      }
      if (String(req.pack || '').includes('hang')) {
        fs.writeFileSync(path.join(req.pack, 'hang-serve.pid'), String(process.pid) + '\\n', 'utf8');
        return;
      }
      const w = Number(req.width || 2);
      const h = Number(req.height || 2);
      const frame = Number(req.frame || 0);
      const rgba = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = (20 + i * 9 + frame) & 0xff;
        rgba[i * 4 + 1] = (40 + i * 7) & 0xff;
        rgba[i * 4 + 2] = (60 + i * 5) & 0xff;
        rgba[i * 4 + 3] = (210 + i) & 0xff;
      }
      fs.writeFileSync(req.out, encodeRgbaPng(w, h, rgba));
      reply({ id: req.id, ok: true, stats: { spp: req.spp || 1, width: w, height: h } });
      return;
    }
    reply({ id: req.id, ok: false, error: '不认识的作业 op：' + String(req.op) });
  });
  return;
}
process.stderr.write('unknown command\\n');
process.exit(2);
`;

async function writeCoreRenderStub(dir) {
  const stubJs = path.join(dir, 'core-render-stub.js');
  await fs.writeFile(stubJs, CORE_RENDER_STUB_SOURCE, 'utf8');
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'core-render.cmd');
    await fs.writeFile(cmd, `@"${process.execPath}" "${stubJs}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = path.join(dir, 'core-render');
  await fs.writeFile(sh, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
  await fs.chmod(sh, 0o755);
  return sh;
}

const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** /proc/<pid>/stat 的状态位；comm 可含空格与括号，故取最后一个 ')' 之后隔一位的字符。 */
const statState = (stat) => stat[stat.lastIndexOf(')') + 2] ?? null;
const procStateOf = (pid) => {
  try { return statState(fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
};

/** 存活判定：kill(pid, 0) 报 ESRCH 即已退出；僵尸（状态 Z）只剩待收尸的表项，同样视为已终止。 */
function isPidAlive(pid, stateOf = procStateOf) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === 'EPERM';
  }
  return stateOf(pid) !== 'Z';
}

async function waitForPidFile(pidFile, maxAttempts = 200) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const pid = Number(fsSync.readFileSync(pidFile, 'utf8').trim());
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    } catch { /* 等待写出 */ }
    await waitMs(25);
  }
  throw new Error(`等待 PID 文件超时：${pidFile}`);
}

async function waitForPidDead(pid, maxAttempts = 200) {
  for (let i = 0; i < maxAttempts; i++) {
    if (!isPidAlive(pid)) return true;
    await waitMs(25);
  }
  return !isPidAlive(pid);
}

/** 等到 pid 的 /proc 表项消失（已被父进程收尸）；非 Linux 没有 /proc，恒为 false。 */
async function waitForPidReaped(pid, maxAttempts = 400) {
  for (let i = 0; i < maxAttempts; i++) {
    if (procStateOf(pid) === null) return true;
    await waitMs(2);
  }
  return false;
}

const readPidFile = (pidFile) => Number(fsSync.readFileSync(pidFile, 'utf8').trim());

test('waitForPidDead 把僵尸态视为已终止：注入 /proc 状态位全平台断言，Linux 上另用同步阻塞期间的真实僵尸验证', async () => {
  // 注入断言：只有状态位 Z 判死；其余状态与读不到（非 Linux）仍按 kill(pid, 0) 的结果。
  for (const [state, expected] of [['Z', false], ['R', true], ['S', true], ['D', true], [null, true]]) {
    assert.equal(isPidAlive(process.pid, () => state), expected, `state=${String(state)}`);
  }
  assert.equal(isPidAlive(2147483647), false, '不存在的 pid 仍判已终止');
  assert.equal(statState('7 (Web Content) Z 1 7'), 'Z', 'comm 含空格');
  assert.equal(statState('7 (a) b) R 1 7'), 'R', 'comm 含括号时取最后一个 ) 之后');
  if (process.platform !== 'linux') return; // 非 Linux 无 /proc，真实僵尸无从构造：上面的注入断言就是本用例的全部分母
  // 真实僵尸：主线程同步阻塞期间事件循环不处理 SIGCHLD，已退出的子进程停在 Z 态——PID 1 不收尸的容器里孙进程即此状态。
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let state = null;
  for (let i = 0; i < 5000 && state !== 'Z'; i++) { state = procStateOf(child.pid); if (state !== 'Z') Atomics.wait(sleeper, 0, 0, 2); }
  assert.equal(state, 'Z', '已退出的子进程在同步阻塞期间应停在僵尸态');
  assert.equal(isPidAlive(child.pid), false, '僵尸应判为已终止');
  assert.equal(await waitForPidDead(child.pid, 1), true);
});

test('beiming-core-pt 协议桥端到端：空参 exit 2 桩经 info + serve --pack-only 完成 probe/query/renderFrame 真 PNG 解码与关闭/取消回收', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-core-pt-e2e-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeCoreRenderStub(dir);

  // 验证真实 core-render 契约：空参直接执行必须打 usage 并 exit 2
  const bareRun = spawnSync(mockBin, [], {
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(mockBin),
  });
  assert.equal(bareRun.status, 2);

  const packDir = path.join(dir, 'scene-pack');
  await fs.mkdir(packDir, { recursive: true });

  const backend = createPathtraceBackend({
    id: 'beiming-core-pt',
    env: { BEIMING_CORE_RENDER: mockBin },
    timeoutMs: 15_000,
  });

  const session = await backend.open({
    packDir,
    output: { size: [2, 2] },
    spp: 16,
    seed: 7,
    maxBounces: 4,
    maxGlossyBounces: 2,
    denoise: false,
    preset: 'studio',
    shutter: { angleDeg: 180, samples: 8, position: 'center' },
  });
  assert.equal(session.caps.backendId, 'beiming-core-pt');
  assert.equal(session.caps.renderMode, 'pathtrace');
  assert.equal(session.caps.transport, 'ipc-jsonl');
  assert.deepEqual(session.caps.formats, ['rgba8']);

  const probe = await session.probe({ frame: 0 });
  assert.equal(probe.ok, true);
  assert.equal(probe.info.adapter, 'Mock Vulkan GPU');
  assert.equal(probe.info.hwrt, true);

  const query = await session.query({ frame: 0 });
  assert.equal(Array.isArray(query.info), true);
  assert.equal(query.info[0].frame, 0);
  assert.equal(query.info[0].pack, packDir);

  const frame0 = await session.renderFrame(0);
  assert.equal(frame0.frame, 0);
  assert.equal(frame0.width, 2);
  assert.equal(frame0.height, 2);
  assert.equal(frame0.format, 'rgba8');
  assert.equal(frame0.colorSpace, 'srgb');
  assert.ok(frame0.pixels instanceof Uint8Array);
  assert.equal(frame0.pixels.length, 2 * 2 * 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(frame0.pixels[i * 4], (20 + i * 9) & 0xff);
    assert.equal(frame0.pixels[i * 4 + 1], (40 + i * 7) & 0xff);
    assert.equal(frame0.pixels[i * 4 + 2], (60 + i * 5) & 0xff);
    assert.equal(frame0.pixels[i * 4 + 3], (210 + i) & 0xff);
  }
  assert.equal(frame0.telemetry?.spp, 16);

  const recorded = JSON.parse(fsSync.readFileSync(path.join(packDir, 'last-render-pack.json'), 'utf8'));
  assert.equal(recorded.op, 'render-pack');
  assert.equal(recorded.spp, 16);
  assert.equal(recorded.seed, 7);
  assert.equal(recorded.maxBounces, 4);
  assert.equal(recorded.maxGlossyBounces, 2);
  assert.equal(recorded.denoise, false);
  assert.equal(recorded.preset, 'studio');
  assert.equal(recorded.shutterAngle, 180);
  assert.equal(recorded.shutterSamples, 8);
  assert.equal(recorded.shutterPosition, 'center');

  const servePid = await waitForPidFile(path.join(packDir, 'serve.pid'));
  assert.equal(isPidAlive(servePid), true, '关闭前常驻 serve 孙进程应存活');
  await session.close();
  assert.equal(await waitForPidDead(servePid), true, 'session.close() 后常驻 serve 孙进程必须已回收');

  // 标准 FilmIR shot.module 场景打开 + renderFrame(0, { aov: [] })
  const filmIrPack = path.join(dir, 'film-ir-pack');
  await fs.mkdir(filmIrPack, { recursive: true });
  const filmIrSession = await backend.open({
    id: 's1', in: 0, out: 24, backend: 'beiming-core-pt', module: filmIrPack,
    colorRef: 'srgb', output: { size: [2, 2], fps: '24/1' },
  });
  const filmIrFrame = await filmIrSession.renderFrame(0, { aov: [], shutter: { angleDeg: 90, samples: 4, position: 'end' } });
  assert.equal(filmIrFrame.width, 2);
  assert.equal(filmIrFrame.height, 2);
  const filmIrRec = JSON.parse(fsSync.readFileSync(path.join(filmIrPack, 'last-render-pack.json'), 'utf8'));
  assert.equal(filmIrRec.pack, filmIrPack);
  assert.deepEqual([filmIrRec.shutterAngle, filmIrRec.shutterSamples, filmIrRec.shutterPosition], [90, 4, 'end']);
  await filmIrSession.close();

  // 取消正在挂起渲染的 core-render serve --pack-only 孙进程
  const hangPackDir = path.join(dir, 'hang-pack');
  await fs.mkdir(hangPackDir, { recursive: true });
  const controller = new AbortController();
  const hangSession = await backend.open({ packDir: hangPackDir, output: { size: [2, 2] } }, controller.signal);
  const pendingRender = hangSession.renderFrame(0);
  const hangServePid = await waitForPidFile(path.join(hangPackDir, 'hang-serve.pid'));
  assert.equal(isPidAlive(hangServePid), true, '取消前挂起 serve 孙进程应存活');
  controller.abort(new Error('cancel-core-pt-serve'));
  await assert.rejects(pendingRender, (err) => err instanceof Error && err.message === 'cancel-core-pt-serve');
  await hangSession.close();
  assert.equal(await waitForPidDead(hangServePid), true, 'AbortSignal 取消后挂起 serve 孙进程必须已回收');
});

test('PR62-COREPT-SHOTIN-LOCALFRAME：全局帧号发帧前减 shot.in，返回 FramePacket 保留全局帧号，早于镜头起点 Fail-Closed', async (t) => {
  // 全平台都跑：本用例走 env.BEIMING_CORE_RENDER + writeCoreRenderStub（Windows 生成 core-render.cmd），不依赖 PATH 上的 core-render。
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-core-pt-shotin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeCoreRenderStub(dir);
  const packDir = path.join(dir, 'offset-pack');
  await fs.mkdir(packDir, { recursive: true });
  const backend = createPathtraceBackend({
    id: 'beiming-core-pt',
    env: { BEIMING_CORE_RENDER: mockBin },
    timeoutMs: 15_000,
  });
  const shotIn = 24;
  const session = await backend.open({
    id: 's1', in: shotIn, out: 48, backend: 'beiming-core-pt', module: packDir, colorRef: 'srgb', output: { size: [2, 2] },
  });
  const recordedFrame = () => JSON.parse(fsSync.readFileSync(path.join(packDir, 'last-render-pack.json'), 'utf8')).frame;
  try {
    // LocalExecutor 传入的是片级全局帧号；pack 帧从 0 计，发给 core-render 的必须是减去 shot.in 的镜头本地索引。
    const first = await session.renderFrame(shotIn);
    assert.equal(first.frame, shotIn, 'FramePacket 保留全局帧号（LocalExecutor 断言 packet.frame === frame）');
    assert.equal(recordedFrame(), 0, 'render-pack 收到的应是镜头本地包索引 0');
    assert.equal(first.pixels[0], 20 & 0xff, '桩按本地帧 0 编码首个像素');

    const last = await session.renderFrame(47);
    assert.equal(last.frame, 47);
    assert.equal(recordedFrame(), 23, 'render-pack 收到的应是镜头本地包索引 23');
    assert.equal(last.pixels[0], (20 + 23) & 0xff, '桩按本地帧 23 编码首个像素');

    // pack-info 与 render-pack 同口径；未给帧号时取镜头首帧。
    const single = await session.query({ frame: 25 });
    assert.equal(single.info[0].frame, 1);
    const batch = await session.query({ frames: [24, 25] });
    assert.deepEqual(batch.info.map((info) => info.frame), [0, 1]);
    assert.deepEqual((await session.query({})).info.map((info) => info.frame), [0], '未给帧号时取镜头首帧');

    // pack-info 对显式早于镜头起点或非法的帧与 renderFrame 同口径 Fail-Closed。
    for (const params of [{ frame: 23 }, { frames: [23, 25] }, { frames: [25, 23] }, { frame: -1 }, { frame: 1.5 }, { frames: ['x', 25] }]) {
      await assert.rejects(
        () => session.query(params),
        (err) => err instanceof CoreError && err.code === 'INVALID_VALUE',
        `query(${JSON.stringify(params)}) 应以 INVALID_VALUE 拒绝`,
      );
    }

    await assert.rejects(
      () => session.renderFrame(23),
      (err) => err instanceof CoreError && err.code === 'INVALID_VALUE',
      '早于镜头起点 shot.in 的全局帧应 Fail-Closed',
    );
    assert.equal(recordedFrame(), 23, '被拒绝的帧不得发到 core-render');
  } finally {
    // 断言失败也必须回收 worker，否则泄漏的子进程句柄会让测试进程永不退出。
    await session.close();
  }
});

test('PR62-COREPT-SHOTIN-LOCALFRAME（帧区间别名）：LocalExecutor 规范化的 start 与 legacy startFrame 和 FilmIR in 同为镜头起点，发往 render-pack 的本地帧号一致', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-core-pt-shotin-alias-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeCoreRenderStub(dir);
  const backend = createPathtraceBackend({
    id: 'beiming-core-pt',
    env: { BEIMING_CORE_RENDER: mockBin },
    timeoutMs: 15_000,
  });
  // LocalExecutor.normalizeShots 接受 in/out 或 startFrame/endFrame，传给 open() 的是 { ...shot, id, start, end }：legacy 别名镜头不带 shot.in。
  const ranges = [
    ['FilmIR in/out', { in: 24, out: 25 }],
    ['legacy startFrame/endFrame', { startFrame: 24, endFrame: 25 }],
    ['LocalExecutor 规范化 start/end', { start: 24, end: 25 }],
  ];
  for (const [label, range] of ranges) {
    const packDir = path.join(dir, `pack-${Object.keys(range)[0]}`);
    await fs.mkdir(packDir, { recursive: true });
    const session = await backend.open({ id: 's1', ...range, backend: 'beiming-core-pt', module: packDir, colorRef: 'srgb', output: { size: [2, 2] } });
    try {
      const packet = await session.renderFrame(24);
      assert.equal(packet.frame, 24, `${label}：FramePacket 保留全局帧号`);
      const recorded = JSON.parse(fsSync.readFileSync(path.join(packDir, 'last-render-pack.json'), 'utf8'));
      assert.equal(recorded.frame, 0, `${label}：镜头首帧（全局 24）发往 render-pack 的应是本地包索引 0`);
    } finally {
      // 断言失败也必须回收 worker，否则泄漏的子进程句柄会让测试进程永不退出。
      await session.close();
    }
  }
});

test('PR62-RAEA-LEADER-EXIT-GROUPSIG（core-pt 同源修法）：serve leader 先退出后免疫 SIGTERM 的同组孙进程仍被组级 SIGKILL 补收', async (t) => {
  if (process.platform === 'win32') { t.skip('依赖 POSIX 进程组信号'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-core-pt-groupsig-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeCoreRenderStub(dir);
  const backend = createPathtraceBackend({
    id: 'beiming-core-pt',
    env: { BEIMING_CORE_RENDER: mockBin },
    timeoutMs: 15_000,
  });

  // 路径 1：AbortSignal 取消挂起渲染
  const abortPack = path.join(dir, 'hang-tree-abort');
  await fs.mkdir(abortPack, { recursive: true });
  const controller = new AbortController();
  const abortSession = await backend.open({ packDir: abortPack, output: { size: [2, 2] } }, controller.signal);
  try {
    const abortRender = abortSession.renderFrame(0).then(() => null, (err) => err);
    const abortGrandchild = await waitForPidFile(path.join(abortPack, 'tree-grandchild.pid'));
    assert.equal(isPidAlive(abortGrandchild), true, '取消前免疫 SIGTERM 的孙进程应存活');
    controller.abort(new Error('cancel-core-pt-tree'));
    assert.match(String((await abortRender)?.message), /cancel-core-pt-tree/);
    assert.equal(await waitForPidDead(abortGrandchild), true, 'AbortSignal 取消后免疫 SIGTERM 的孙进程必须已被组级 SIGKILL 补收');
  } finally {
    await abortSession.close().catch(() => {});
  }

  // 路径 2：session.close() 关闭挂起渲染
  const closePack = path.join(dir, 'hang-tree-close');
  await fs.mkdir(closePack, { recursive: true });
  const closeSession = await backend.open({ packDir: closePack, output: { size: [2, 2] } });
  try {
    const closeRender = closeSession.renderFrame(0).then(() => null, (err) => err);
    const closeGrandchild = await waitForPidFile(path.join(closePack, 'tree-grandchild.pid'));
    assert.equal(isPidAlive(closeGrandchild), true, '关闭前免疫 SIGTERM 的孙进程应存活');
    await closeSession.close();
    assert.ok((await closeRender) instanceof Error, '关闭后挂起渲染应以错误收场，不得返回帧');
    assert.equal(await waitForPidDead(closeGrandchild), true, 'session.close() 后免疫 SIGTERM 的孙进程必须已被组级 SIGKILL 补收');
  } finally {
    await closeSession.close().catch(() => {});
  }
});

test('serve 回收链在途时停机：worker 等组级升级完成后才退出，免疫 SIGTERM 的同组孙进程不成为孤儿', async (t) => {
  if (process.platform === 'win32') return; // Windows 无 POSIX 进程组信号，本用例的前提（免疫 SIGTERM 的同组孙进程）不成立
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-core-pt-shutdown-drain-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const mockBin = await writeCoreRenderStub(dir);
  const backend = createPathtraceBackend({
    id: 'beiming-core-pt',
    env: { BEIMING_CORE_RENDER: mockBin },
    timeoutMs: 15_000,
  });
  const packDir = path.join(dir, 'bad-tree');
  await fs.mkdir(packDir, { recursive: true });
  const session = await backend.open({ packDir, output: { size: [2, 2] } });
  let grandchild = 0;
  // 断言失败也必须回收 worker，并兜底清掉可能成为孤儿的孙进程。
  t.after(() => { if (grandchild > 0) { try { process.kill(grandchild, 'SIGKILL'); } catch { /* 已退出 */ } } });
  try {
    // serve leader 输出非法 JSON 即启动一条不等待的回收链；紧随其后的停机必须等这条链发出组级 SIGKILL 后再退出。
    const render = session.renderFrame(0).then(() => null, (err) => err);
    grandchild = await waitForPidFile(path.join(packDir, 'tree-grandchild.pid'));
    assert.equal(isPidAlive(grandchild), true, '关闭前免疫 SIGTERM 的孙进程应存活');
    assert.match(String((await render)?.message), /非法 JSON/);
    // 等 serve leader 被收尸（此刻它已移出活跃集合）再停机：回收链仍在等组级升级宽限，停机必须等它发出 SIGKILL。
    assert.equal(await waitForPidReaped(readPidFile(path.join(packDir, 'serve.pid'))), true, 'serve leader 应已被 worker 收尸');
    await session.close();
    assert.equal(await waitForPidDead(grandchild), true, 'session.close() 后免疫 SIGTERM 的孙进程必须已被组级 SIGKILL 补收');
  } finally {
    await session.close();
  }
});

test('createIpcJsonlClient 仅在 Windows .cmd/.bat 附带 shell: true，且 abort 关闭 stdin 触发子进程退出', async (t) => {
  const seen = [];
  const fakeSpawn = (cmd, args, opts) => {
    seen.push({ cmd, opts });
    return spawn(process.execPath, ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  };
  const c1 = createIpcJsonlClient({ backendId: 'ext.shell-cmd', command: 'mock-tool.cmd', spawnFn: fakeSpawn, timeoutMs: 2000 });
  const c2 = createIpcJsonlClient({ backendId: 'ext.shell-exe', command: 'mock-tool', spawnFn: fakeSpawn, timeoutMs: 2000 });
  assert.equal(Boolean(seen[0].opts.shell), process.platform === 'win32');
  assert.equal(seen[1].opts.shell, undefined);
  await c1.close();
  await c2.close();

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-stdin-reap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'stdin-closed.txt');
  const script = path.join(dir, 'reap-worker.mjs');
  await fs.writeFile(script, `
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const finish = () => { fs.writeFileSync(${JSON.stringify(marker)}, 'closed'); process.exit(0); };
process.stdin.once('end', finish);
process.stdin.once('close', finish);
process.once('SIGTERM', finish);
rl.on('line', (l) => {
  const r = JSON.parse(l);
  if (r.op === 'caps') process.stdout.write(JSON.stringify({ id: r.id, ok: true, result: { format: 'caps/1.0', backendId: 'ext.stdin-reap', renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl', formats: ['rgba8'], aov: [], sceneQuery: [] } }) + '\\n');
  else if (r.op === 'open') process.stdout.write(JSON.stringify({ id: r.id, ok: true, result: { opened: true } }) + '\\n');
  else if (r.op === 'render') process.stderr.write('READY_HANG\\n');
});
`, 'utf8');
  const tracker = createTrackedHangSpawn();
  const controller = new AbortController();
  const backend = createIpcJsonlBackend({ id: 'ext.stdin-reap', command: process.execPath, args: [script], timeoutMs: 10_000, spawnFn: tracker.spawnFn });
  const session = await backend.open({ id: 's1' }, controller.signal);
  const pending = session.renderFrame(0);
  await tracker.readyHang;
  controller.abort(new Error('abort-stdin-close'));
  await assert.rejects(pending, /abort-stdin-close/);
  await session.close();
  await tracker.childExited;
  const child = tracker.getChild();
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  if (child.exitCode === 0) assert.equal(fsSync.readFileSync(marker, 'utf8'), 'closed');
});

