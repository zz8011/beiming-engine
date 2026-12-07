// AI 生成内容标识：无。
// core/jobs/local-executor.mjs 的单元测试：多镜头多帧执行、进度回调、乱序分片确定性、AbortSignal 取消零泄漏与 P0 一键复现包。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { REPRO_FILES } from '../foundation/repro.mjs';
import { createLocalExecutor, createSqliteJobStore, SqliteJobStore } from './index.mjs';

// node:test 的 t.after 按注册顺序（FIFO）执行：tmp() 里最先注册的删除钩子会先于之后注册的 store.close() 运行，
// Windows 上未释放的 SQLite 文件句柄会让 fs.rm 报 EBUSY。所以句柄关闭统一收进同一个钩子，并在删除目录之前 await。
const closers = new WeakMap();

function closeBeforeRm(t, close) {
  const list = closers.get(t);
  if (list) list.push(close);
  else t.after(close);
}

async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-exec-')));
  const list = [];
  closers.set(t, list);
  t.after(async () => {
    for (const close of list.splice(0).reverse()) await close(); // 严禁吞错：关闭失败要让测试失败
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function mockBackend(id, { deviceClass = 'cpu', failOn = null, onFrame = null } = {}) {
  const state = { opened: 0, closed: 0, frames: [] };
  const backend = {
    id,
    deviceClass,
    async open(shotPlan, signal) {
      state.opened += 1;
      state.plans = [...(state.plans ?? []), shotPlan];
      return {
        async renderFrame(frame, { aov }) {
          state.frames.push(frame);
          if (onFrame) await onFrame(frame, aov, signal);
          if (failOn !== null && frame === failOn) {
            const err = new Error(`后端 ${id} 在第 ${frame} 帧崩溃`);
            err.code = 'RENDER_BACKEND_CRASH';
            throw err;
          }
          const pixels = new Uint8Array(16).fill(frame & 0xff);
          return { frame, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() { state.closed += 1; },
      };
    },
  };
  return { backend, state };
}

const plan = (extra = {}) => ({
  id: 'plan_demo',
  lockHash: `sha256:${'b'.repeat(64)}`,
  output: { size: [2, 2], fps: '24/1', frames: 6 },
  shots: [
    { id: 's01', in: 0, out: 3, backend: 'mock-a' },
    { id: 's02', in: 3, out: 6, backend: 'mock-b' },
  ],
  ...extra,
});

test('正常执行：多镜头多帧、进度回调、结果按镜头与帧确定性排序', async (t) => {
  const outDir = await tmp(t);
  const a = mockBackend('mock-a');
  const b = mockBackend('mock-b');
  const events = [];
  const store = await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'));
  closeBeforeRm(t, () => store.close());
  const executor = createLocalExecutor({
    backends: new Map([['mock-a', a.backend], ['mock-b', b.backend]]),
    jobStore: store, concurrency: 1, leaseTtlMs: 5_000, heartbeatEvery: 2,
  });
  assert.equal(executor.mode, 'local');
  const result = await executor.execute(plan(), { outDir, onProgress: (ev) => events.push(ev) });

  assert.equal(result.mode, 'local');
  assert.equal(result.frames.length, 6);
  assert.deepEqual(result.frames.map((f) => [f.shotId, f.frame]), [['s01', 0], ['s01', 1], ['s01', 2], ['s02', 3], ['s02', 4], ['s02', 5]]);
  assert.equal(events.length, 6);
  assert.equal(events.at(-1).done, 6);
  assert.equal(events.at(-1).total, 6);
  assert.equal(a.state.closed + b.state.closed, 2, '每个会话都 close');
  assert.equal(result.closedSessions, 2);
  const shards = await store.listShards(result.jobId);
  assert.equal(shards.every((s) => s.state === 'succeeded'), true);
  assert.deepEqual(shards[0].progress, { done: 2, total: 3 }, '定期 heartbeat 落进度');
});

test('乱序分片（并发 2）帧哈希与串行执行逐字节一致', async (t) => {
  const serialDir = await tmp(t);
  const parallelDir = await tmp(t);
  const run = async (outDir, concurrency) => {
    const a = mockBackend('mock-a');
    const b = mockBackend('mock-b');
    const executor = createLocalExecutor({ backends: new Map([['mock-a', a.backend], ['mock-b', b.backend]]), concurrency });
    const result = await executor.execute(plan(), { outDir });
    return result.frames.map((f) => `${f.shotId}:${f.frame}:${f.hash}`);
  };
  const serial = await run(serialDir, 1);
  const parallel = await run(parallelDir, 2);
  assert.deepEqual(parallel, serial);
  assert.equal(new Set(serial.map((entry) => entry.split(':')[2])).size, 6, '每帧哈希互异');
});

test('AbortSignal 取消：级联停止、每个会话都 close、不落复现包', async (t) => {
  const outDir = await tmp(t);
  const controller = new AbortController();
  const a = mockBackend('mock-a', { onFrame: (frame) => { if (frame === 1) controller.abort(new Error('用户取消')); } });
  const b = mockBackend('mock-b');
  const store = await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'));
  closeBeforeRm(t, () => store.close());
  const executor = createLocalExecutor({ backends: new Map([['mock-a', a.backend], ['mock-b', b.backend]]), jobStore: store, concurrency: 1 });
  await assert.rejects(() => executor.execute(plan(), { outDir, jobId: 'plan_demo', signal: controller.signal }), (err) => err.message === '用户取消');
  assert.equal(a.state.closed, 1, '被取消的会话已 close');
  assert.equal(b.state.closed, 0, '未开始的分片不开会话');
  const shards = await store.listShards('plan_demo');
  assert.equal(shards[0].state, 'cancelled');
  assert.equal(shards[1].state, 'queued');
  await assert.rejects(fs.stat(path.join(outDir, 'runs')), { code: 'ENOENT' });
});

test('P0 异常：自动落一键复现包 6 件套并原样抛出原始错误', async (t) => {
  const outDir = await tmp(t);
  const a = mockBackend('mock-a', { failOn: 1 });
  const b = mockBackend('mock-b');
  const executor = createLocalExecutor({
    backends: new Map([['mock-a', a.backend], ['mock-b', b.backend]]),
    concurrency: 1,
    envSnapshot: { BEIMING_API_TOKEN: 'tok_plaintext_must_not_leak', BEIMING_DEBUG: '1' },
    argv: [process.execPath, '-e', 'process.stdout.write("repro")'],
  });
  const input = plan({ extensions: { token: 'private-fixture-one', nested: { secret: 'private-fixture-two' },
    seed: 9007199254740993n, signal: new AbortController().signal, callback() {} }, lockHash: { secret: 'private-fixture-three' } });
  input.extensions.cycle = input;
  await assert.rejects(() => executor.execute(input, { outDir, workDir: outDir }), (err) => err.code === 'RENDER_BACKEND_CRASH' && /第 1 帧崩溃/.test(err.message));
  assert.equal(a.state.closed, 1, '崩溃后会话仍 close');

  const runId = (await fs.readdir(path.join(outDir, 'runs')))[0];
  const reproDir = path.join(outDir, 'runs', runId, 'repro');
  assert.deepEqual((await fs.readdir(reproDir)).sort(), [...REPRO_FILES].sort());
  const stat = await fs.stat(path.join(reproDir, 'repro.sh'));
  const script = await fs.readFile(path.join(reproDir, 'repro.sh'), 'utf8');
  if (process.platform !== 'win32') {
    assert.equal((stat.mode & 0o111) === 0o111, true, 'repro.sh 具备可执行位');
  } else {
    // Windows NTFS 没有 POSIX 执行位：只校验文件存在且非空（与 core/foundation/repro.test.mjs 一致）
    assert.equal(stat.isFile(), true, 'repro.sh 已落盘');
    assert.ok(stat.size > 0, 'repro.sh 非空');
  }
  assert.match(script, /^#!\/bin\/sh/);
  const env = JSON.parse(await fs.readFile(path.join(reproDir, 'env.json'), 'utf8'));
  assert.equal(env.env.BEIMING_API_TOKEN, '[已脱敏]');
  for (const name of REPRO_FILES) {
    assert.equal((await fs.readFile(path.join(reproDir, name), 'utf8')).includes('tok_plaintext_must_not_leak'), false, `${name} 不含明文密钥`);
  }
  const ir = JSON.parse(await fs.readFile(path.join(reproDir, 'ir.json'), 'utf8'));
  assert.equal(ir.id, 'plan_demo');
  const hidden = '[已脱敏]';
  assert.deepEqual(ir.extensions, { token: hidden, nested: { secret: hidden }, seed: '9007199254740993' });
  assert.doesNotMatch(JSON.stringify(ir), /private-fixture/);
  const lock = JSON.parse(await fs.readFile(path.join(reproDir, 'lock.json'), 'utf8'));
  assert.equal(lock.lockHash.secret, '[已脱敏]');
  assert.equal(script.includes(process.execPath), false);
  assert.equal(script.includes(outDir), false);
  assert.equal(script.includes('process.stdout.write'), false);
  assert.ok(script.includes("'../../..'"));
  const trace = (await fs.readFile(path.join(reproDir, 'trace.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(trace.some((record) => record.code === 'frame.done'), true);
});

test('plan / opts 校验：缺 outDir、空 shots、未注册后端都显式报错', async (t) => {
  const outDir = await tmp(t);
  const executor = createLocalExecutor({ backends: new Map() });
  await assert.rejects(() => executor.execute(plan(), {}), (err) => err instanceof TypeError && /outDir/.test(err.message));
  await assert.rejects(() => executor.execute(plan({ shots: [] }), { outDir }), (err) => err instanceof TypeError && /shots/.test(err.message));
  await assert.rejects(() => executor.execute(plan(), { outDir }), (err) => err.code === 'INVALID_ARGUMENT' && /未注册/.test(err.message));
  assert.throws(() => createLocalExecutor({ backends: {} }), (err) => err instanceof TypeError && /backends/.test(err.message));
  for (const option of [{ heartbeatEvery: 0 }, { leaseTtlMs: -1 }]) {
    assert.throws(() => createLocalExecutor({ backends: new Map(), ...option }), /正整数/);
  }
  const shot = plan().shots[0];
  await assert.rejects(executor.execute(plan({ shots: [shot, shot] }), { outDir }), /唯一/);
  assert.deepEqual(await fs.readdir(outDir), []);
});

const oneShot = () => plan({ shots: [plan().shots[0]] });
const packet = (frame) => ({ frame, width: 1, height: 1, pixels: new Uint8Array(4) });

test('WebGPU 镜头载荷、混合设备类型与 12 分片声明顺序，持久库重复执行', async (t) => {
  const outDir = await tmp(t);
  const gpu = mockBackend('mock-a', { deviceClass: 'gpu' });
  const cpu = mockBackend('mock-b');
  const shots = Array.from({ length: 12 }, (_, i) => ({
    id: `s${12 - i}`, in: i, out: i + 1, backend: i % 2 ? 'mock-b' : 'mock-a',
    input: { asset: i }, env: { width: 2 }, params: { i }, seed: i, overlay: [], extensions: { i }, shutter: 2,
    compiled: { artifact: `compiled-${i}` }, deviceClass: i % 2 ? 'cpu' : 'gpu',
  }));
  shots[0].plan = { input: { asset: 100 }, tag: 'nested' };
  shots[1].compiled.env = { width: 4 };
  const input = plan({ shots });
  const executor = createLocalExecutor({ backends: new Map([['mock-a', gpu.backend], ['mock-b', cpu.backend]]), concurrency: 3 });
  const a = await executor.execute(input, { outDir });
  const b = await executor.execute(input, { outDir });
  assert.notEqual(a.jobId, b.jobId);
  assert.deepEqual(a.shards.map((s) => s.shotId), shots.map((s) => s.id));
  assert.deepEqual(a.frames.map((f) => f.frame), shots.map((s) => s.in));
  const first = gpu.state.plans.find((s) => s.id === shots[0].id);
  const second = cpu.state.plans.find((s) => s.id === shots[1].id);
  assert.equal(first.input, shots[0].plan.input);
  assert.equal(first.env, shots[0].env);
  for (const key of ['compiled', 'params', 'overlay', 'extensions', 'deviceClass', 'shutter', 'seed']) assert.equal(first[key], shots[0][key]);
  assert.equal(second.input, shots[1].input);
  assert.equal(second.env, shots[1].compiled.env);
  assert.equal(second.artifact, 'compiled-1');
  const store = await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'), { readOnly: true });
  closeBeforeRm(t, () => store.close());
  assert.deepEqual((await store.listShards(b.jobId)).map((s) => s.deviceClass), shots.map((s) => s.deviceClass));
  await assert.rejects(fs.stat(path.join(outDir, 'runs')), { code: 'ENOENT' });
});

test('共享库的同镜头与异镜头旧作业均保持 queued', async (t) => {
  const outDir = await tmp(t);
  const store = await createSqliteJobStore(':memory:');
  closeBeforeRm(t, () => store.close());
  for (const id of ['s01', 's99']) {
    await store.enqueue({ id, backend: 'mock-a', deviceClass: 'cpu', shots: [{ id, in: 0, out: 1 }] });
  }
  const { backend, state } = mockBackend('mock-a');
  const executor = createLocalExecutor({ jobStore: store, backends: new Map([['mock-a', backend]]) });
  const results = await Promise.all([executor.execute(oneShot(), { outDir }), executor.execute(oneShot(), { outDir })]);
  assert.deepEqual(results.map((r) => r.frames.length), [3, 3]);
  assert.equal(state.opened, 2);
  for (const id of ['s01', 's99']) assert.equal((await store.listShards(id))[0].epoch, 0);
});

test('慢打开与慢帧均跨越 TTL，定时和逐帧续租共用一次在途心跳', async (t) => {
  const outDir = await tmp(t);
  const store = await createSqliteJobStore(':memory:');
  closeBeforeRm(t, () => store.close());
  const heartbeat = store.heartbeat.bind(store);
  let pending = 0, peak = 0, count = 0;
  t.mock.method(store, 'heartbeat', async (...args) => {
    peak = Math.max(peak, ++pending);
    try { await delay(48); count++; await heartbeat(...args); } finally { pending--; }
  });
  const backend = { deviceClass: 'cpu', async open() {
    await delay(240);
    return { async renderFrame(frame) { await delay(240); return packet(frame); }, async close() {} };
  } };
  const executor = createLocalExecutor({ backends: new Map([['mock-a', backend]]), leaseTtlMs: 120, heartbeatEvery: 1, jobStore: store });
  const result = await executor.execute(plan({ shots: [{ ...oneShot().shots[0], out: 1 }] }), { outDir });
  assert.equal(result.frames.length, 1);
  assert.ok(count >= 4);
  assert.equal(peak, 1);
  assert.equal(pending, 0);
  assert.equal((await store.listShards(result.jobId))[0].epoch, 1);
});

for (const stage of ['heartbeat', 'finish']) test(`${stage} 遭遇真实过期时立即停领`, async (t) => {
  const outDir = await tmp(t);
  let clock = 0;
  const store = await createSqliteJobStore(':memory:', { now: () => clock });
  closeBeforeRm(t, () => store.close());
  const claim = store.claim.bind(store);
  let claims = 0;
  t.mock.method(store, 'claim', (...args) => { assert.equal(++claims, 1, '禁止重领失效租约'); return claim(...args); });
  const { backend, state } = mockBackend('mock-a', { onFrame: async (_frame, _aov, signal) => {
    clock = 5000;
    if (stage === 'heartbeat') { await delay(60); assert.ok(signal.aborted); }
  } });
  const executor = createLocalExecutor({ jobStore: store, backends: new Map([['mock-a', backend]]), leaseTtlMs: 60 });
  await assert.rejects(executor.execute(oneShot(), { outDir }), { code: 'TIMEOUT_LEASE_EXPIRED' });
  assert.equal(claims, 1);
  assert.equal(state.closed, 1);
});

test('并发 open 失败时兄弟会话收到取消、关闭、结算，再关闭自有库', async (t) => {
  const outDir = await tmp(t);
  const events = [];
  const started = Promise.withResolvers();
  const close = SqliteJobStore.prototype.close;
  t.mock.method(SqliteJobStore.prototype, 'close', async function () {
    events.push('store.close');
    return close.call(this);
  });
  const failOpen = { deviceClass: 'cpu', async open() { await started.promise; throw new Error('打开失败'); } };
  const sibling = { deviceClass: 'cpu', async open(_plan, signal) {
    return { async renderFrame(frame) { started.resolve(); await delay(20); assert.ok(signal.aborted); return packet(frame); },
      async close() { await delay(10); events.push('session.close'); } };
  } };
  const backends = new Map([['mock-a', failOpen], ['mock-b', sibling]]);
  await assert.rejects(createLocalExecutor({ backends, concurrency: 2 }).execute(plan(), { outDir, jobId: 'x' }), /打开失败/);
  assert.deepEqual(events, ['session.close', 'store.close']);
  const store = await createSqliteJobStore(path.join(outDir, 'jobs.sqlite'));
  closeBeforeRm(t, () => store.close());
  assert.deepEqual((await store.listShards('x')).map((s) => s.state), ['failed', 'cancelled']);
});

test('并发帧错误与 close 错误保留原始异常对象', async (t) => {
  const outDir = await tmp(t);
  const both = Promise.withResolvers();
  let opened = 0;
  const errors = [new Error('渲染甲'), new Error('渲染乙'), new Error('关闭乙')];
  function backend(i) {
    return { deviceClass: 'cpu', async open() { return {
      async renderFrame() { if (++opened === 2) both.resolve(); await both.promise; throw errors[i]; },
      async close() { if (i === 1) throw errors[2]; },
    }; } };
  }
  const backends = new Map([['mock-a', backend(0)], ['mock-b', backend(1)]]);
  await assert.rejects(createLocalExecutor({ backends, concurrency: 2 }).execute(plan(), { outDir }),
    (err) => err instanceof AggregateError && err.errors.length === 3 && errors.every((e) => err.errors.includes(e)));
});

test('帧号、尺寸与 TypedArray 校验；后端主动 AbortError 跳过复现包', async (t) => {
  const outDir = await tmp(t);
  for (const fields of [{ frame: 100 }, { width: 0 }, { height: 1.5 }, { pixels: new DataView(new ArrayBuffer(4)) }]) {
    const backend = { deviceClass: 'cpu', open: () => ({ renderFrame: (f) => ({ ...packet(f), ...fields }), close() {} }) };
    const executor = createLocalExecutor({ backends: new Map([['mock-a', backend]]) });
    await assert.rejects(executor.execute(oneShot(), { outDir }), /FramePacket/);
  }
  const abortDir = await tmp(t);
  const backend = { deviceClass: 'cpu', open() { throw new DOMException('会话已取消', 'AbortError'); } };
  await assert.rejects(createLocalExecutor({ backends: new Map([['mock-a', backend]]) }).execute(oneShot(), { outDir: abortDir }), { name: 'AbortError' });
  await assert.rejects(fs.stat(path.join(abortDir, 'runs')), { code: 'ENOENT' });
});


test('finish 被围栏拒绝时排空已开始的兄弟任务，随后才关闭自有 SQLite', async (t) => {
  const outDir = await tmp(t);
  const events = [];
  const started = Promise.withResolvers();
  const stale = Object.assign(new Error('租约已被接管'), { code: 'CONFLICT_LEASE_STALE' });
  const finish = SqliteJobStore.prototype.finish;
  const close = SqliteJobStore.prototype.close;
  t.mock.method(SqliteJobStore.prototype, 'finish', async function (shardId, ...rest) {
    if (shardId.endsWith('#0')) { await started.promise; throw stale; }
    await finish.call(this, shardId, ...rest);
    events.push('sibling.finish');
  });
  t.mock.method(SqliteJobStore.prototype, 'close', function () { events.push('store.close'); return close.call(this); });
  const a = mockBackend('mock-a');
  const b = { deviceClass: 'cpu', open: (_plan, signal) => ({
    async renderFrame(f) {
      started.resolve();
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return packet(f);
    },
    async close() { await delay(20); events.push('sibling.close'); },
  }) };
  const executor = createLocalExecutor({ concurrency: 2, backends: new Map([['mock-a', a.backend], ['mock-b', b]]) });
  await assert.rejects(executor.execute(plan(), { outDir }), (err) => err === stale);
  assert.deepEqual(events, ['sibling.close', 'sibling.finish', 'store.close']);
});

test('镜头自身 env.signal 取消时向执行器级联，并保留原始 reason', async (t) => {
  const outDir = await tmp(t);
  const controller = new AbortController();
  const err = new Error('镜头取消');
  const shot = { ...oneShot().shots[0], env: { signal: controller.signal } };
  const backend = { deviceClass: 'cpu', async open(_plan, signal) {
    controller.abort(err);
    signal.throwIfAborted();
    throw new Error('镜头信号未生效');
  } };
  const executor = createLocalExecutor({ backends: new Map([['mock-a', backend]]) });
  await assert.rejects(executor.execute(plan({ shots: [shot] }), { outDir }), (reason) => reason === err);
  await assert.rejects(fs.stat(path.join(outDir, 'runs')), { code: 'ENOENT' });
});


test('失败重跑使用新的 jobId，复现脚本可定位同项目的相邻工作目录', async (t) => {
  const root = await tmp(t);
  const outDir = path.join(root, 'out', 'render');
  const workDir = path.join(root, 'film with spaces');
  await fs.mkdir(workDir);
  const backends = new Map([['mock-a', mockBackend('mock-a', { failOn: 1 }).backend]]);
  const executor = createLocalExecutor({ backends, workDir });
  const input = oneShot();
  await assert.rejects(executor.execute(input, { outDir }), { code: 'RENDER_BACKEND_CRASH' });
  const [failedRun] = await fs.readdir(path.join(outDir, 'runs'));
  const reproDir = path.join(outDir, 'runs', failedRun, 'repro');
  const script = await fs.readFile(path.join(reproDir, 'repro.sh'), 'utf8');
  const expectedDir = path.relative(reproDir, workDir).split(path.sep).join('/');
  assert.ok(script.includes(`'${expectedDir}'`));
  backends.set('mock-a', mockBackend('mock-a').backend);
  const result = await executor.execute(input, { outDir });
  assert.equal(result.frames.length, 3);
  assert.deepEqual(await fs.readdir(path.join(outDir, 'runs')), [failedRun]);
});
