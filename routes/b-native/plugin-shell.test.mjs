// SPDX-License-Identifier: MIT
// routes/b-native/plugin-shell.mjs 的单测（零 core/* 导入，守 no-reverse-import）：SPI 外形、帧包字节对齐、stdio 'close' 防截断、
// SIGTERM → SIGKILL 进程树回收、session.close() 收尾、超时 / 取消 / 输出超限与构造期参数校验。
// 真实 validateRenderBackend / validateFramePacket 与 createRenderBackendRegistry + createLocalExecutor 端到端见 tests/env/plugin-shell-spi.test.mjs。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PLUGIN_PROTOCOL, createAbortError, createEnvMissingToolError, createNativePluginShellBackend, createTimeoutError,
  decodeFramePacket, framePixelsFromBytes, groupAlive, groupMemberStates, readProcStat,
} from './plugin-shell.mjs';

const POSIX = process.platform !== 'win32';
const b64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
const rgba8 = (frame, w = 2, h = 2) => ({ frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels: b64(new Uint8Array(w * h * 4).fill(frame & 0xff)) });

// ───────────────────────── 模拟子进程（无 pid：回收走 child.kill） ─────────────────────────

class MockChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.stdin = { written: null, on() { return this; }, end: (d) => { this.stdin.written = d; } };
    this.signals = [];
    this.resistTerm = false;
    this.exitCode = null;
    this.signalCode = null;
  }
  kill(signal) {
    this.signals.push(signal);
    if (!(this.resistTerm && signal === 'SIGTERM')) setImmediate(() => this.finish(null, signal));
    return true;
  }
  finish(code, signal = null) {
    if (this.done) return;
    this.done = true;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

function mockSpawn(behave = () => {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new MockChild();
    calls.push({ cmd, args, opts, child });
    setImmediate(() => behave(child));
    return child;
  };
  fn.calls = calls;
  return fn;
}

const reply = (packet, code = 0) => (child) => { child.stdout.emit('data', Buffer.from(JSON.stringify(packet))); child.finish(code); };

// ───────────────────────── 真实子进程夹具（写到临时目录，不入库） ─────────────────────────

const FIXTURE = `
const mode = process.argv[2];
const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
  const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (mode === 'render') {
    const frame = req.frame.frame;
    const body = JSON.stringify({ frame, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8',
      pixels: Buffer.alloc(16, frame & 0xff).toString('base64'), telemetry: { entities: [], texts: [], protocol: req.protocol, shotId: req.shot && req.shot.id } });
    process.stdout.write(body.slice(0, 7));
    setTimeout(() => process.stdout.write(body.slice(7)), 15);
  } else if (mode === 'resist') {
    process.on('SIGTERM', () => process.stderr.write('got-sigterm\\n'));
    process.stderr.write('ready\\n');
    setInterval(() => {}, 1000);
  } else if (mode === 'hang') {
    process.stderr.write('ready\\n');
    setInterval(() => {}, 1000);
  } else if (mode === 'flood') {
    process.stdout.on('error', () => {});
    const big = 'x'.repeat(65536);
    const pump = () => { while (process.stdout.write(big)) { /* 填满管道 */ } process.stdout.once('drain', pump); };
    pump();
  } else if (mode === 'grandchild') {
    // 孙进程：同一进程组、不继承 stdio、忽略 SIGTERM；父进程不装 SIGTERM 处理器，收到即退
    const pidFile = process.argv[3];
    require('child_process').spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", pidFile], { stdio: 'ignore', windowsHide: true });
    const wait = () => (require('fs').existsSync(pidFile) && require('fs').statSync(pidFile).size > 0 ? process.stderr.write('ready\\n') : setTimeout(wait, 10));
    wait();
    setInterval(() => {}, 1000);
  }
});
`;

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const file = path.join(dir, 'fake-raea.cjs');
  fs.writeFileSync(file, FIXTURE);
  return { dir, file };
}

/** 包一层真实 spawn：记下子进程，stderr 打出 ready 时回调（SIGTERM 处理器已装好）。 */
function realSpawn(onReady = () => {}) {
  const children = [];
  const fn = (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    const rec = { child, stderr: '', closed: false };
    let ready = false;
    children.push(rec);
    child.stderr.on('data', (d) => { rec.stderr += d; if (!ready && rec.stderr.includes('ready')) { ready = true; onReady(rec); } });
    child.on('close', () => { rec.closed = true; });
    return child;
  };
  fn.children = children;
  return fn;
}

// Linux 下 kill(pid, 0) 对尚未被 PID 1 / subreaper 收尸的 Z 态僵尸仍返回成功；与 groupAlive() 口径一致，Z 态判为已退出。
const alive = (pid, { platform = process.platform, probe = (id) => process.kill(id, 0), readStat = readProcStat } = {}) => {
  const probed = () => { try { probe(pid); return true; } catch (e) { return e.code !== 'ESRCH'; } };
  if (!probed()) return false;
  if (platform === 'linux') {
    const stat = readStat(pid);
    if (stat) return stat.state !== 'Z';
    return probed(); // 读取 /proc/<pid>/stat 间隙若已被内核收尸，二次探活避免假阳性
  }
  return true;
};
const dead = async (pid, ms = 3000) => {
  if (POSIX) return !alive(pid);
  for (const end = Date.now() + ms; alive(pid) && Date.now() < end;) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
};

// ───────────────────────── SPI 契约与端到端 ─────────────────────────

test('插件壳 RenderBackend 外形：id / deviceClass / capabilities，open 为异步并暴露 renderFrame / render / close', async () => {
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', capabilities: { aov: ['depth'], sceneQuery: ['bbox3d'] } });
  assert.ok(Object.isFrozen(backend));
  assert.deepEqual([...backend.capabilities.aov], ['depth']);
  assert.equal(backend.id, 'native-raea');
  assert.equal(backend.deviceClass, 'gpu');
  assert.deepEqual([...backend.capabilities.tags], ['native-raea', 'external-plugin']);
  const opening = backend.open({ input: {}, env: {} });
  assert.ok(opening instanceof Promise);
  const session = await opening;
  for (const k of ['renderFrame', 'render', 'close']) assert.equal(typeof session[k], 'function', k);
  await session.close();
  await assert.rejects(session.renderFrame(0), /会话已关闭/);
});

test('真实子进程：stdin 请求、分片 stdout 在 close 后完整解析，同一会话逐帧渲染后关闭', { timeout: 30000 }, async (t) => {
  const { file } = fixture(t);
  const spawnImpl = realSpawn();
  const backend = createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'render'], spawnImpl, timeoutMs: 20000 });
  const session = await backend.open({ id: 's01', input: { scene: 'demo' }, env: { quality: 'draft' } });
  for (const frame of [0, 1, 2]) {
    const packet = await session.renderFrame(frame, { aov: [] });
    assert.equal(packet.frame, frame);
    assert.deepEqual([...packet.pixels], new Array(16).fill(frame));
    assert.equal(packet.telemetry.protocol, PLUGIN_PROTOCOL);
    assert.equal(packet.telemetry.shotId, 's01');
  }
  await session.close();
  assert.ok(spawnImpl.children.every((rec) => rec.closed && rec.child.exitCode === 0));
});

test('renderFrame 走 stdin 协议、默认最小 env {}、windowsHide 与固定 argv，帧包为 Uint8Array 视图', async () => {
  const spawnImpl = mockSpawn(reply(rgba8(7)));
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', args: ['--quiet'], spawnImpl });
  const session = await backend.open({ id: 's01', input: { big: 'x'.repeat(40000) }, env: { signal: new AbortController().signal } });
  const packet = await session.renderFrame(7, { aov: [] });
  assert.ok(packet.pixels instanceof Uint8Array);
  assert.equal(packet.pixels.length, 16);
  const [{ cmd, args, opts, child }] = spawnImpl.calls;
  assert.equal(cmd, '/bin/raea');
  assert.deepEqual(args, ['--quiet', '--render-frame', '-']);
  assert.deepEqual(opts.env, {});
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.shell, false);
  const req = JSON.parse(child.stdin.written);
  assert.equal(req.protocol, PLUGIN_PROTOCOL);
  assert.deepEqual(req.frame, { frame: 7 });
  assert.equal(req.shot.input.big.length, 40000, '大 frameDesc / shotPlan 走 stdin 而不是 argv');
  assert.equal(req.shot.env.signal, undefined, 'AbortSignal 不进协议');
  const legacy = await session.render({ frame: 7, width: 2, height: 2 }, new AbortController().signal);
  assert.equal(legacy.frame, 7, '旧 render(frameDesc, signal) 仍可用');
});

test("stdio 'close' 防截断：'exit' 先到、stdout 分片后到时仍等排干再解析", async () => {
  const body = JSON.stringify(rgba8(3));
  const spawnImpl = mockSpawn((child) => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(body.slice(0, 10)));
      setImmediate(() => { child.stdout.emit('data', Buffer.from(body.slice(10))); child.emit('close', 0, null); });
    });
  });
  const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl }).open();
  const packet = await session.renderFrame(3);
  assert.equal(packet.frame, 3);
  assert.equal(packet.pixels.length, 16);
});

// ───────────────────────── 帧包字节对齐 ─────────────────────────

test('1×1 rgba16f（8B → Uint16Array）与 gbrpf32le（12B → Float32Array）的视图与字节一致', async () => {
  const half = new Uint16Array([0x3c00, 0x3800, 0x0000, 0x3c00]);
  const rgb = new Float32Array([0.25, 0.5, 1]);
  for (const [format, bytes, Type] of [['rgba16f', half, Uint16Array], ['gbrpf32le', rgb, Float32Array]]) {
    const spawnImpl = mockSpawn(reply({ frame: 0, width: 1, height: 1, colorSpace: 'linear-rec709', format, pixels: b64(bytes) }));
    const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl }).open();
    const packet = await session.renderFrame(0);
    assert.ok(packet.pixels instanceof Type, format);
    assert.equal(packet.pixels.byteLength, bytes.byteLength);
    assert.deepEqual([...packet.pixels], [...bytes]);
  }
});

test('byteOffset 不满足 2B / 4B 对齐时先复制成对齐缓冲再建视图', () => {
  const ab = new ArrayBuffer(13);
  const odd = new Uint8Array(ab, 1, 12);
  odd.set(new Uint8Array(new Float32Array([1.5, -2, 0.125]).buffer));
  const px = framePixelsFromBytes('gbrpf32le', 1, 1, odd);
  assert.ok(px instanceof Float32Array);
  assert.equal(px.byteOffset % 4, 0);
  assert.deepEqual([...px], [1.5, -2, 0.125]);
  const ab2 = new ArrayBuffer(9);
  const odd2 = new Uint8Array(ab2, 1, 8);
  odd2.set(new Uint8Array(new Uint16Array([1, 2, 3, 4]).buffer));
  const half = framePixelsFromBytes('rgba16f', 1, 1, odd2);
  assert.ok(half instanceof Uint16Array);
  assert.deepEqual([...half], [1, 2, 3, 4]);
});

test('M3 帧包负测：截断 / 非法长度 / 截断 base64 / 缺键 / 非法色彩空间 / 不安全键 / 帧号不符 / 非 JSON', async () => {
  const bad = [
    [{ ...rgba8(0), pixels: b64(new Uint8Array(15)) }, /字节长度 15/],
    [{ ...rgba8(0, 1, 1), format: 'rgba16f' }, /字节长度 4 .*应有的 8/],
    [{ ...rgba8(0, 1, 1), format: 'gbrpf32le' }, /应有的 12/],
    [{ ...rgba8(0), pixels: b64(new Uint8Array(16)).slice(0, -2) }, /base64/],
    [{ frame: 0, width: 1, height: 1, colorSpace: 'srgb', format: 'rgba8' }, /缺少 pixels/],
    [{ ...rgba8(0), colorSpace: 'p3' }, /colorSpace/],
    [{ ...rgba8(0), frame: -1 }, /frame 须为非负整数/],
    [{ ...rgba8(0), format: 'rgb8' }, /format/],
    [JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(rgba8(0)).slice(1)}`), /不安全键/],
    [rgba8(9), /帧号 9 与请求的 0 不符/],
    [{ ...rgba8(0), aux: { depth: b64(new Float32Array(3)) } }, /aux.depth/],
  ];
  for (const [packet, re] of bad) {
    const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: mockSpawn(reply(packet)) }).open();
    await assert.rejects(session.renderFrame(0), (e) => re.test(e.message) && e.code === 'VERIFY_FRAME_PACKET', String(re));
  }
  const notJson = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: mockSpawn((c) => { c.stdout.emit('data', Buffer.from('{"frame":')); c.finish(0); }) }).open();
  await assert.rejects(notJson.renderFrame(0), /无法解析 JSON/);
  const withAux = decodeFramePacket({ ...rgba8(0, 1, 1), aux: { depth: b64(new Float32Array([2])), objectId: b64(new Uint32Array([5])) } });
  assert.ok(withAux.aux.get('depth') instanceof Float32Array);
  assert.ok(withAux.aux.get('objectId') instanceof Uint32Array);
});

// ───────────────────────── 子进程生命周期 ─────────────────────────

test('抗 SIGTERM 的真实子进程：取消先发 SIGTERM，宽限后 SIGKILL 强制回收，无僵尸残留', { skip: !POSIX && '依赖 POSIX 信号', timeout: 30000 }, async (t) => {
  const { file } = fixture(t);
  const controller = new AbortController();
  const spawnImpl = realSpawn(() => controller.abort(new Error('用户取消')));
  const backend = createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'resist'], spawnImpl, killGraceMs: 200, timeoutMs: 20000 });
  const session = await backend.open();
  await assert.rejects(session.renderFrame(0, { signal: controller.signal }), (e) => e.name === 'AbortError' && e.code === 'ABORT_ERR' && /用户取消/.test(e.message));
  const [rec] = spawnImpl.children;
  assert.equal(rec.closed, true, '收尾前已等到 close');
  assert.equal(rec.child.signalCode, 'SIGKILL');
  assert.match(rec.stderr, /got-sigterm/, '先收到 SIGTERM');
  assert.equal(alive(rec.child.pid), false, '进程已被回收');
});

test('session.close() 终止在途子进程，等实际回收后才 resolve；渲染以 AbortError 收尾', { timeout: 30000 }, async (t) => {
  const { file } = fixture(t);
  let session;
  let closing;
  const spawnImpl = realSpawn(() => { closing = session.close(); });
  session = await createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'hang'], spawnImpl, killGraceMs: 500 }).open();
  await assert.rejects(session.renderFrame(0), (e) => e.name === 'AbortError' && /会话已关闭/.test(e.message));
  await closing;
  const [rec] = spawnImpl.children;
  assert.equal(rec.closed, true);
  if (POSIX) assert.equal(rec.child.signalCode, 'SIGTERM'); else assert.notEqual(rec.child.exitCode, 0);
  assert.equal(await dead(rec.child.pid), true);
  assert.equal(session.close(), closing, '重复 close 返回同一个收尾承诺');
});

test('超时：TIMEOUT_RENDER（504 / 124 / busy.lease-expired），子进程被回收', { timeout: 30000 }, async (t) => {
  const { file } = fixture(t);
  const spawnImpl = realSpawn();
  // 与 #843 不同类：timeoutMs 只约束 renderFrame（计时器在 spawn 之后才起，见 plugin-shell.mjs:404），open() 不起子进程也不受它约束；
  // 挂起夹具永不应答，超时是这个用例唯一可能的结局，子进程冷启动再慢也不会判成别的结果
  const session = await createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'hang'], spawnImpl, timeoutMs: 300, killGraceMs: 200 }).open(); // wall-clock: expect-timeout
  await assert.rejects(session.renderFrame(0), (e) => e.name === 'TimeoutError' && e.code === 'TIMEOUT_RENDER' && e.httpStatus === 504 && e.exitCode === 124 && e.legacyCode === 'busy.lease-expired');
  assert.equal(await dead(spawnImpl.children[0].child.pid), true);
});

test('stdout 超过字节上限：Fail-Closed 报 RENDER_OUTPUT_LIMIT 并回收子进程', { timeout: 30000 }, async (t) => {
  const { file } = fixture(t);
  const spawnImpl = realSpawn();
  const session = await createNativePluginShellBackend({ binaryPath: process.execPath, args: [file, 'flood'], spawnImpl, maxStdoutBytes: 4096, killGraceMs: 200 }).open();
  await assert.rejects(session.renderFrame(0), (e) => e.code === 'RENDER_OUTPUT_LIMIT' && /stdout 超过上限 4096/.test(e.message));
  assert.equal(spawnImpl.children[0].closed, true);
  assert.equal(await dead(spawnImpl.children[0].child.pid), true);
});

for (const how of ['abort', 'close', 'timeout']) {
  test(`进程树回收（${how}）：直接子进程终止，忽略 SIGTERM 且不持 stdio 的孙进程亦被完全回收`, { timeout: 30000 }, async (t) => {
    const { dir, file } = fixture(t);
    const pidFile = path.join(dir, `grandchild-${how}.pid`);
    const readPid = () => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0);
    let grandchildPid = 0; // ready 时就记下：t.after 按注册顺序执行，临时目录会先于这里被删
    t.after(() => { if (grandchildPid > 0) { try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* 已回收 */ } } });
    const controller = new AbortController();
    let session;
    let closing;
    const spawnImpl = realSpawn(() => {
      grandchildPid = readPid();
      if (how === 'abort') controller.abort(new Error('用户取消'));
      else if (how === 'close') closing = session.close();
    });
    session = await createNativePluginShellBackend({
      binaryPath: process.execPath, args: [file, 'grandchild', pidFile], spawnImpl, killGraceMs: 150, timeoutMs: how === 'timeout' ? (POSIX ? 1500 : 4000) : 20000,
    }).open();
    await assert.rejects(session.renderFrame(0, { signal: controller.signal }), (e) => (how === 'timeout' ? e.code === 'TIMEOUT_RENDER' : e.name === 'AbortError'));
    await closing;
    const grandchild = grandchildPid || (grandchildPid = readPid());
    assert.ok(grandchild > 0 && grandchild === readPid(), '孙进程已启动并写下 pid');
    if (POSIX) assert.equal(spawnImpl.children[0].child.signalCode, 'SIGTERM', '直接子进程在 SIGTERM 下先退出');
    else assert.notEqual(spawnImpl.children[0].child.exitCode, 0, 'Windows taskkill 应终止直接子进程');
    assert.equal(await dead(grandchild), true, '忽略 SIGTERM 的孙进程不得在收尾后存活');
  });
}

test('模拟抗 SIGTERM 子进程：无 pid 时退回 child.kill，SIGTERM 后 SIGKILL', async () => {
  const spawnImpl = mockSpawn((child) => { child.resistTerm = true; });
  const controller = new AbortController();
  const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl, killGraceMs: 20 }).open();
  const pending = session.renderFrame(0, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.deepEqual(spawnImpl.calls[0].child.signals, ['SIGTERM', 'SIGKILL']);
});

test('会话级取消：open 前已取消直接拒绝；open(shotPlan) 取 env.signal，取消后在途渲染被终止', async () => {
  const backend = createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: mockSpawn() });
  const aborted = new AbortController();
  aborted.abort(new Error('早取消'));
  await assert.rejects(backend.open({ env: { signal: aborted.signal } }), (e) => e.code === 'ABORT_ERR' && /早取消/.test(e.message));
  const controller = new AbortController();
  const spawnImpl = mockSpawn();
  const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl }).open({ input: {}, env: { signal: controller.signal } });
  const pending = session.renderFrame(0);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, (e) => e.name === 'AbortError');
  assert.deepEqual(spawnImpl.calls[0].child.signals, ['SIGTERM']);
  await assert.rejects(session.renderFrame(1), (e) => e.name === 'AbortError', '会话信号已取消后不再起子进程');
  // spawn 同步触发取消时仍能立刻终止而不漏挂监听
  const syncCtl = new AbortController();
  const syncSession = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: () => { syncCtl.abort(new Error('同步取消')); return new MockChild(); } }).open();
  await assert.rejects(syncSession.renderFrame(0, { signal: syncCtl.signal }), (e) => e.name === 'AbortError' && /同步取消/.test(e.message));
});

test('非零退出返回带 stderr 的可理解错误；二进制不存在报 ENV_MISSING_TOOL', async () => {
  const spawnImpl = mockSpawn((c) => { c.stderr.emit('data', Buffer.from('GPU 丢失')); c.finish(1); });
  const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl }).open();
  await assert.rejects(session.renderFrame(0), (e) => /退出码 1：GPU 丢失/.test(e.message) && e.code === 'RENDER_BACKEND_CRASH');
  const missing = await createNativePluginShellBackend({ binaryPath: path.join(os.tmpdir(), `bm-missing-raea-${process.pid}`) }).open();
  await assert.rejects(missing.renderFrame(0), (e) => e.code === 'ENV_MISSING_TOOL' && e.exitCode === 3);
});

// ───────────────────────── 构造期校验与错误对象 ─────────────────────────

test('构造期对齐 validateRenderBackend：拒绝数组 / 原型污染 / 非法 aov、sceneQuery / 空字节 binaryPath，timeoutMs 钳位', () => {
  const ok = { binaryPath: '/bin/raea' };
  assert.throws(() => createNativePluginShellBackend({}), (e) => e.code === 'ENV_MISSING_TOOL');
  assert.throws(() => createNativePluginShellBackend({ binaryPath: '' }), (e) => e.code === 'ENV_MISSING_TOOL');
  const invalid = [
    [],
    ['/bin/raea'],
    JSON.parse('{"binaryPath":"/bin/raea","__proto__":{"polluted":true}}'),
    { binaryPath: '/bin/ra\0ea' },
    { binaryPath: 42 },
    { ...ok, capabilities: [] },
    { ...ok, capabilities: { aov: 'depth' } },
    { ...ok, capabilities: { sceneQuery: ['__proto__'] } },
    { ...ok, capabilities: JSON.parse('{"nested":{"constructor":1}}') },
    { ...ok, capabilities: Object.create({ inherited: true }) },
    { ...ok, id: '__proto__' },
    { ...ok, deviceClass: 'tpu' },
    { ...ok, timeoutMs: -1 },
    { ...ok, timeoutMs: Number.NaN },
    { ...ok, args: ['a\0b'] },
    { ...ok, env: { 'A=B': 'x' } },
    { ...ok, env: { A: 1 } },
    { ...ok, spawnImpl: 'spawn' },
    { ...ok, maxStdoutBytes: 1.5 },
  ];
  for (const opts of invalid) assert.throws(() => createNativePluginShellBackend(opts), (e) => e.code === 'INVALID_ARGUMENT' && e instanceof TypeError, JSON.stringify(opts));
  assert.equal(createNativePluginShellBackend({ ...ok, timeoutMs: 1e12 }).limits.timeoutMs, 2147483647);
  assert.equal(createNativePluginShellBackend({ ...ok, timeoutMs: Infinity }).limits.timeoutMs, 2147483647);
  assert.equal(createNativePluginShellBackend(ok).limits.timeoutMs, 120000);
});

test('aov 只能取 capabilities.aov 的子集；frame 须为非负整数或帧描述对象', async () => {
  const session = await createNativePluginShellBackend({ binaryPath: '/bin/raea', spawnImpl: mockSpawn() }).open();
  await assert.rejects(session.renderFrame(0, { aov: ['depth'] }), (e) => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(session.renderFrame(-1), (e) => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(session.renderFrame(0, []), (e) => e.code === 'INVALID_ARGUMENT');
});

test('错误对象字段：createTimeoutError / createAbortError / createEnvMissingToolError 提示不再自相矛盾', () => {
  const timeout = createTimeoutError(5);
  assert.deepEqual([timeout.code, timeout.httpStatus, timeout.exitCode, timeout.legacyCode], ['TIMEOUT_RENDER', 504, 124, 'busy.lease-expired']);
  const reason = new Error('原因');
  const abort = createAbortError(reason);
  assert.deepEqual([abort.name, abort.code, abort.cause], ['AbortError', 'ABORT_ERR', reason]);
  const missing = createEnvMissingToolError('binaryPath 未提供');
  assert.deepEqual([missing.code, missing.httpStatus, missing.exitCode, missing.legacyCode], ['ENV_MISSING_TOOL', 503, 3, 'env.missing-tool']);
  assert.match(missing.hint, /binaryPath/);
  assert.doesNotMatch(missing.hint, /spawnImpl/);
});

// ───────────────────────── 进程组存活判定：Linux 僵尸（Z 态）不算活着 ─────────────────────────

test('readProcStat：进程名含空格与括号时按最后一个 ")" 定位状态与进程组号，读不到返回 null', () => {
  const read = (p) => ({
    '/proc/7/stat': '7 (a b) c) Z 6 7 7 0 -1\n',
    '/proc/8/stat': '8 (node) S 1 42 42 0 -1\n',
    '/proc/9/stat': '9 (x',
  })[p];
  assert.deepEqual(readProcStat(7, read), { state: 'Z', pgrp: 7 }, '进程名里的 ") " 不得提前截断字段');
  assert.deepEqual(readProcStat(8, read), { state: 'S', pgrp: 42 });
  assert.equal(readProcStat(9, read), null, '没有 ")" 的行不可解析');
  assert.equal(readProcStat(10, () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }), null, '进程已消失返回 null');
  assert.equal(readProcStat(11, () => 42), null, '非字符串内容返回 null');
});

test('groupAlive：整组只剩 Z 态僵尸判为已退出，有任一非僵尸成员仍判活（注入 /proc 假读）', () => {
  // members：pid → 状态；全部成员的进程组号都是 42，组外进程另列在 others 里
  const fake = (members, others = {}) => ({
    readdir: () => ['1', 'self', 'meminfo', ...Object.keys(members), ...Object.keys(others)],
    readFile: (p) => {
      const pid = Number(p.split('/')[2]);
      const state = members[pid] ?? others[pid];
      if (!state) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return `${pid} (name) ${state} 1 ${pid in members ? 42 : pid} ${pid in members ? 42 : pid} 0 -1\n`;
    },
  });
  const probe = () => {}; // kill(-pgid, 0) 对僵尸组同样成功
  const esrch = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
  // 正向：整组都是僵尸 → 判为已退出，不再误报 unreaped
  assert.equal(groupAlive(42, { platform: 'linux', probe, ...fake({ 42: 'Z', 43: 'Z' }) }), false);
  // 负向：组里还有任一活成员 → 仍判活，照旧升级 SIGKILL
  assert.equal(groupAlive(42, { platform: 'linux', probe, ...fake({ 42: 'Z', 43: 'S' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe, ...fake({ 42: 'R' }) }), true);
  // 边界：ESRCH 直接判空；无 groupPid 判空；非 Linux 不看 /proc；读不到 /proc 或列不出成员时保守判活
  assert.equal(groupAlive(42, { platform: 'linux', probe: esrch, ...fake({ 42: 'S' }) }), false);
  assert.equal(groupAlive(0, { platform: 'linux', probe, ...fake({}) }), false);
  assert.equal(groupAlive(42, { platform: 'darwin', probe, ...fake({ 42: 'Z' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe, readdir: () => { throw new Error('EACCES'); } }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe, ...fake({}, { 7: 'S' }) }), true, '组里一个成员都列不出：保守判活');
  // 其他错误码（如 EPERM）沿用旧口径判活
  assert.equal(groupAlive(42, { platform: 'linux', probe: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }, ...fake({ 42: 'Z' }) }), true);
});

test('groupMemberStates：只收本进程组成员，名字非数字的 /proc 条目跳过，读不到 /proc 返回 null', () => {
  const readFile = (p) => {
    const pid = Number(p.split('/')[2]);
    return `${pid} (n) S 1 ${pid === 5 ? 42 : pid} 42 0 -1\n`;
  };
  assert.deepEqual(groupMemberStates(42, { readdir: () => ['5', '6', 'self', 'meminfo'], readFile }), ['S']);
  assert.equal(groupMemberStates(42, { readdir: () => { throw new Error('ENOENT'); } }), null);
  assert.equal(groupMemberStates(42, { readdir: () => 'not-an-array' }), null);
});

test('Linux 真机：进程组只剩 Z 态僵尸时 groupAlive 判 false（kill(-pgid, 0) 仍成功），避免误报 unreaped',
  { skip: process.platform !== 'linux' && '依赖 Linux /proc', timeout: 30000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-zombie-'));
    const pidFile = path.join(dir, 'zombie.pid');
    const keeperFile = path.join(dir, 'keeper.cjs');
    // 守护进程 spawn 一个独立进程组的后代后立刻 SIGSTOP 自己：后代退出后没人收尸，稳定留下一只 Z 态僵尸。
    fs.writeFileSync(keeperFile, `
const { spawn } = require('child_process');
const child = spawn(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], String(process.pid));', process.argv[2]], { detached: true, stdio: 'ignore' });
child.unref();
process.kill(process.pid, 'SIGSTOP');
setInterval(() => {}, 1000);
`);
    const keeper = spawn(process.execPath, [keeperFile, pidFile], { stdio: 'ignore', windowsHide: true });
    t.after(() => {
      try { process.kill(keeper.pid, 'SIGCONT'); } catch { /* 已退出 */ }
      try { process.kill(keeper.pid, 'SIGKILL'); } catch { /* 已退出 */ }
      // 进程清理后再删目录：t.after 按 FIFO 执行，原先单独注册的 rmSync 会先于杀 keeper 运行。
      fs.rmSync(dir, { recursive: true, force: true });
    });
    for (let i = 0; i < 300 && !(fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()); i++) await new Promise((r) => setTimeout(r, 20));
    const zombie = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(zombie) && zombie > 0, '应拿到后代进程 pid');
    let stat = null;
    for (let i = 0; i < 300; i++) {
      stat = readProcStat(zombie);
      if (stat?.state === 'Z') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.deepEqual(stat, { state: 'Z', pgrp: zombie }, '后代应是独立进程组里的 Z 态僵尸');
    // 旧实现的判据：kill(-pgid, 0) 对僵尸组仍然成功 → 旧代码会一直判活并误报 unreaped
    let probed = true;
    try { process.kill(-zombie, 0); } catch { probed = false; }
    assert.equal(probed, true, '僵尸组仍占进程表项，kill(-pgid, 0) 不返回 ESRCH');
    assert.equal(groupAlive(zombie), false, '整组只剩 Z 态僵尸时必须判为已退出');
    assert.equal(alive(zombie), false, 'Z 态僵尸进程在尚未被收尸时也应判为已退出');
    assert.equal(await dead(zombie), true, 'dead() 对尚未收尸的 Z 态僵尸必须判 true');
    const ownGroup = readProcStat(process.pid)?.pgrp;
    assert.equal(groupAlive(ownGroup), true, '活着的进程组仍须判活（负向）');
    assert.equal(alive(process.pid), true, '活着的进程仍须由 alive 判活（负向）');
  });

test('alive：Linux 下 Z 态僵尸判已退出、非 Z 态判活，覆盖读取 /proc 间隙被收尸的二次探活', () => {
  const ok = () => {};
  const esrch = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
  const eperm = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
  assert.equal(alive(42, { platform: 'linux', probe: esrch, readStat: () => ({ state: 'S', pgrp: 42 }) }), false);
  assert.equal(alive(42, { platform: 'linux', probe: ok, readStat: () => ({ state: 'Z', pgrp: 42 }) }), false);
  assert.equal(alive(42, { platform: 'linux', probe: ok, readStat: () => ({ state: 'S', pgrp: 42 }) }), true);
  assert.equal(alive(42, { platform: 'linux', probe: ok, readStat: () => ({ state: 'R', pgrp: 42 }) }), true);
  let calls = 0;
  const reapedMidRead = () => { if (++calls === 2) esrch(); };
  assert.equal(alive(42, { platform: 'linux', probe: reapedMidRead, readStat: () => null }), false, '读取 /proc 间隙恰好被收尸应二次探活判 false');
  assert.equal(alive(42, { platform: 'linux', probe: ok, readStat: () => null }), true, '读不到 /proc 且仍存活时保守判活');
  assert.equal(alive(42, { platform: 'linux', probe: eperm, readStat: () => null }), true);
  assert.equal(alive(42, { platform: 'darwin', probe: ok, readStat: () => ({ state: 'Z', pgrp: 42 }) }), true);
});
