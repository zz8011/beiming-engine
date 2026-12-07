// SPDX-License-Identifier: MIT
// routes/b-native/plugin-shell.mjs 对 core/* 真实 SPI 的契约测试（放在 tests/ 下：routes/ 不得静态导入 core/*）：
// 真实 validateRenderBackend / validateFramePacket，以及 createRenderBackendRegistry({ builtins: false }) + createLocalExecutor
// 端到端（注册 → open(shotPlan, signal) → 逐帧 renderFrame → close）与取消级联回收子进程。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRenderBackendRegistry, validateFramePacket, validateRenderBackend } from '../../core/kernel/spi.mjs';
import { createLocalExecutor } from '../../core/jobs/local-executor.mjs';
import { createNativePluginShellBackend, decodeFramePacket, framePixelsFromBytes } from '../../routes/b-native/plugin-shell.mjs';

const POSIX = process.platform !== 'win32';
const b64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
const silent = { boundary() {}, error() {}, info() {}, warn() {} };

const FIXTURE = `
const mode = process.argv[2];
const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
  const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const frame = req.frame.frame;
  if (mode === 'hang-at-1' && frame === 1) { process.stderr.write('ready\\n'); setInterval(() => {}, 1000); return; }
  const body = JSON.stringify({ frame, width: 2, height: 2, colorSpace: 'linear-rec709', format: 'rgba16f',
    pixels: Buffer.alloc(32, frame & 0xff).toString('base64'), telemetry: { entities: [], texts: [], quality: req.shot.env.quality } });
  process.stdout.write(body.slice(0, 9));
  setTimeout(() => process.stdout.write(body.slice(9)), 10);
});
`;

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plugin-spi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fake-raea.cjs');
  fs.writeFileSync(file, FIXTURE);
  return { dir, file };
}

const plan = (backend = 'native-raea') => ({
  id: 'plan_native', lockHash: `sha256:${'c'.repeat(64)}`, output: { size: [2, 2], fps: '24/1', frames: 3 },
  shots: [{ id: 's01', in: 0, out: 3, backend, input: { scene: 'demo' }, env: { quality: 'draft' } }],
});

function mockSpawn(packet) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() { return this; }, end() {} };
    child.kill = () => true;
    setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(packet))); child.emit('exit', 0, null); child.emit('close', 0, null); });
    return child;
  };
}

test('真实 validateRenderBackend 接受插件壳（含 aov / sceneQuery 能力），注册表按 id 收录', () => {
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', capabilities: { aov: ['depth'], sceneQuery: ['bbox3d'] } });
  assert.equal(validateRenderBackend(backend), backend);
  const registry = createRenderBackendRegistry({ builtins: false });
  registry.register(backend);
  assert.equal(registry.get('native-raea'), backend);
  assert.equal(registry.has('webgpu'), false, 'builtins: false 不带内置占位');
  assert.throws(() => registry.register(createNativePluginShellBackend({ binaryPath: '/bin/raea' })), (e) => e.code === 'INVALID_SPI', '同 id 不可重复注册');
});

test('真实 createRenderBackendRegistry + createLocalExecutor：注册、打开、逐帧渲染（rgba16f）、关闭全链路', { skip: !POSIX && '依赖 POSIX 进程组', timeout: 60000 }, async (t) => {
  const { dir, file } = setup(t);
  const registry = createRenderBackendRegistry({ builtins: false });
  registry.register(createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'render'], timeoutMs: 20000 }));
  const progress = [];
  const result = await createLocalExecutor({ backends: registry, logger: silent }).execute(plan(), { outDir: path.join(dir, 'out'), onProgress: (e) => progress.push(e.frame) });
  assert.deepEqual(result.frames.map((f) => f.frame), [0, 1, 2]);
  assert.deepEqual(progress, [0, 1, 2]);
  assert.equal(result.closedSessions, 1);
  assert.equal(result.shards[0].status, 'succeeded');
  assert.ok(result.frames.every((f) => /^[0-9a-f]{64}$/.test(f.hash) && f.width === 2 && f.height === 2));
});

test('LocalExecutor 外部取消：在途插件子进程被回收，作业以取消结束', { skip: !POSIX && '依赖 POSIX 信号', timeout: 60000 }, async (t) => {
  const { dir, file } = setup(t);
  const controller = new AbortController();
  const children = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    children.push(child);
    child.stderr.on('data', (d) => { if (String(d).includes('ready')) controller.abort(new Error('用户取消')); });
    return child;
  };
  const registry = createRenderBackendRegistry({ builtins: false });
  registry.register(createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'hang-at-1'], spawnImpl, killGraceMs: 300 }));
  await assert.rejects(createLocalExecutor({ backends: registry, logger: silent }).execute(plan(), { outDir: path.join(dir, 'out'), signal: controller.signal }));
  assert.equal(children.length, 2);
  for (const child of children) assert.ok(child.exitCode !== null || child.signalCode !== null, '子进程都已退出并被回收');
  assert.equal(children[1].signalCode, 'SIGTERM');
});

test('1×1 rgba16f（8B）与 gbrpf32le（12B）帧包经插件壳解码后通过真实 validateFramePacket', async () => {
  const cases = [['rgba16f', new Uint16Array([0x3c00, 0x3800, 0, 0x3c00])], ['gbrpf32le', new Float32Array([0.25, 0.5, 1])]];
  for (const [format, bytes] of cases) {
    const packet = { frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format, pixels: b64(bytes) };
    const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: mockSpawn(packet) }).open();
    const decoded = await session.renderFrame(0);
    assert.equal(validateFramePacket(decoded), decoded, format);
    assert.equal(decoded.pixels.byteLength, bytes.byteLength);
  }
});

test('byteOffset 非对齐缓冲复制后、带 aux / telemetry 的帧包都通过真实 validateFramePacket；截断像素被拒', () => {
  const odd = new Uint8Array(new ArrayBuffer(13), 1, 12);
  odd.set(new Uint8Array(new Float32Array([1, 2, 3]).buffer));
  const pixels = framePixelsFromBytes('gbrpf32le', 1, 1, odd);
  assert.equal(validateFramePacket({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels }).pixels, pixels);
  const half = new Uint8Array(new ArrayBuffer(9), 1, 8);
  const rgba16 = framePixelsFromBytes('rgba16f', 1, 1, half);
  assert.equal(validateFramePacket({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: rgba16 }).pixels, rgba16);
  const withAux = decodeFramePacket({
    frame: 3, width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8', pixels: b64(new Uint8Array(4)),
    aux: { depth: b64(new Float32Array([2])), normal: b64(new Float32Array([0, 0, 1])), objectId: b64(new Uint32Array([5])) },
    telemetry: { entities: [], texts: [] },
  }, { expectedFrame: 3 });
  assert.equal(validateFramePacket(withAux), withAux);
  assert.throws(() => framePixelsFromBytes('rgba16f', 1, 1, new Uint8Array(6)), (e) => e.code === 'VERIFY_FRAME_PACKET');
  assert.throws(() => framePixelsFromBytes('gbrpf32le', 1, 1, new Uint8Array(8)), (e) => e.code === 'VERIFY_FRAME_PACKET');
});
