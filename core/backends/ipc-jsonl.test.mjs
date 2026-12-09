// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

  // 2. 超时必须 Fail-Closed 抛 TIMEOUT_RENDER 并清理子进程
  const hangBackend = createIpcJsonlBackend({ id: 'ext.mock-ipc', command: process.execPath, args: [workerPath, 'hang'], timeoutMs: 120 });
  const hangSession = await hangBackend.open({ id: 's1' });
  await assert.rejects(() => hangSession.renderFrame(0), (err) => err instanceof CoreError && err.code === 'TIMEOUT_RENDER');
  await hangSession.close();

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

