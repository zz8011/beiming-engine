// AI 生成内容标识：无。
// core/jobs/local-executor.mjs 的单元测试：多镜头多帧执行、进度回调、乱序分片确定性、AbortSignal 取消零泄漏与 P0 一键复现包。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createLogger } from '../foundation/logger.mjs';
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

async function tmp(t, parent = os.tmpdir()) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(parent, 'bm-exec-')));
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
    envSnapshot: { BEIMING_MINIMAX_KEY: 'tok_plaintext_must_not_leak', BEIMING_DEBUG: '1' },
    argv: [process.execPath, 'relative-entry.mjs', '--token', 'fixture-argv-secret', '--api-key=fixture-inline-secret'],
    rootUp: '../..', cwd: '.',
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
  assert.equal(env.env.BEIMING_MINIMAX_KEY, '[已脱敏]');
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
  assert.match(script, /^exec 'node' 'relative-entry\.mjs' '--token' '\[已脱敏\]' '--api-key=\[已脱敏\]'$/m);
  assert.doesNotMatch(script, /fixture-(argv|inline)-secret/);
  await fs.writeFile(path.join(outDir, 'relative-entry.mjs'), 'console.log("重放成功")');
  const replay = runRepro(reproDir, script);
  assert.equal(replay.status, 0, replay.stderr ?? String(replay.error));
  assert.match(replay.stdout, /重放成功/);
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
  let clock = 0; // 虚拟墙钟：租约判定与续租重排共用，只由 advance() 推进，杜绝真墙钟抖动断租
  const store = await createSqliteJobStore(':memory:', { now: () => clock });
  closeBeforeRm(t, () => store.close());
  const heartbeat = store.heartbeat.bind(store);
  let pending = 0, peak = 0, count = 0;
  t.mock.method(store, 'heartbeat', async (...args) => {
    peak = Math.max(peak, ++pending);
    try { await new Promise((resolve) => setTimeout(resolve, 48)); count++; await heartbeat(...args); } finally { pending--; } // 慢心跳 48ms ≥ interval（40ms），走虚拟时钟
  });
  const openGate = Promise.withResolvers(), frameGate = Promise.withResolvers();
  const backend = { deviceClass: 'cpu', async open() {
    await openGate.promise; // 慢 open 与慢帧改由门控 + 虚拟时钟推进，各跨越 2×TTL
    return { async renderFrame(frame) { await frameGate.promise; return packet(frame); }, async close() {} };
  } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const executor = createLocalExecutor({ backends: new Map([['mock-a', backend]]), leaseTtlMs: 120, heartbeatEvery: 1, jobStore: store, now: () => clock });
    const run = executor.execute(plan({ shots: [{ ...oneShot().shots[0], out: 1 }] }), { outDir });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const advance = async (ms) => { clock += ms; t.mock.timers.tick(ms); await flush(); };
    await flush(); // claim → runShard → scheduleRenew(40)，停在慢 open
    await advance(40); // 首拍按 interval 触发，慢心跳在途
    for (let i = 0; i < 5; i += 1) await advance(48); // 慢 open 跨越 2×TTL（280ms）：每拍心跳完成即立即自重排，不断租
    assert.deepEqual([count, pending, peak], [3, 0, 1], '慢 open 期间定时续租逐拍续命，全程单在途');
    openGate.resolve();
    await flush(); // 慢 open 返回，帧循环停在慢帧
    for (let i = 0; i < 5; i += 1) await advance(48); // 慢帧跨越 2×TTL（240ms）
    assert.deepEqual([count, pending, peak], [5, 1, 1], '慢帧期间定时续租不断，此刻恰有一拍心跳在途');
    frameGate.resolve();
    await flush(); // 帧循环逐帧续租：复用在途心跳，不另起第二拍
    assert.deepEqual([count, pending, peak], [5, 1, 1], '逐帧续租与定时续租共用一次在途心跳');
    await advance(48); // 在途心跳落定，定时器与帧循环共用这一拍后收尾
    const result = await run;
    assert.equal(result.frames.length, 1);
    assert.ok(count >= 4);
    assert.equal(peak, 1);
    assert.equal(pending, 0);
    assert.equal((await store.listShards(result.jobId))[0].epoch, 1);
  } finally {
    t.mock.timers.reset();
  }
});

test('慢心跳跨越 TTL/3 后立即自重排续租：不丢 tick、不断租、单在途 peak === 1（确定性）', async (t) => {
  const outDir = await tmp(t);
  let clock = 0;
  const store = await createSqliteJobStore(':memory:', { now: () => clock });
  closeBeforeRm(t, () => store.close());
  const heartbeat = store.heartbeat.bind(store);
  let inFlight = 0, peak = 0, count = 0;
  t.mock.method(store, 'heartbeat', async (...args) => {
    peak = Math.max(peak, ++inFlight);
    try {
      count += 1;
      await heartbeat(...args);
      clock += 50; // 心跳耗时 50ms ≥ interval（120/3 = 40ms），跨越一个续租周期
    } finally { inFlight -= 1; }
  });
  let releaseFrame;
  const frameGate = new Promise((resolve) => { releaseFrame = resolve; });
  const backend = { deviceClass: 'cpu', async open() {
    return { async renderFrame() { await frameGate; return packet(0); }, async close() {} };
  } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const executor = createLocalExecutor({
      backends: new Map([['mock-a', backend]]), jobStore: store,
      leaseTtlMs: 120, heartbeatEvery: 1000, now: () => clock,
    });
    const run = executor.execute(plan({ shots: [{ ...oneShot().shots[0], out: 1 }] }), { outDir });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    await flush(); // claim → runShard → 初始 scheduleRenew(40) 落定，帧循环停在首帧。
    assert.equal(count, 0, '尚未到第一个续租周期');

    t.mock.timers.tick(40);
    await flush();
    assert.equal(count, 1, '第一次心跳按 interval 触发');
    assert.equal(peak, 1);

    t.mock.timers.tick(1); // 慢心跳完成后按最小余量立即重排，下一拍即触发，绝不丢 tick
    await flush();
    assert.equal(count, 2, '慢心跳后立即续租');

    t.mock.timers.tick(1);
    await flush();
    assert.equal(count, 3, '再次立即续租');
    assert.equal(peak, 1, '全程单在途心跳');
    assert.equal(inFlight, 0, '无未决心跳');

    releaseFrame();
    const result = await run;
    assert.equal(result.frames.length, 1);
    assert.equal((await store.listShards(result.jobId))[0].epoch, 1, '从未断租被重领');
  } finally {
    t.mock.timers.reset();
  }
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
  const root = await tmp(t, path.resolve(import.meta.dirname, '../..'));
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
  const replay = runRepro(reproDir, script);
  assert.equal(replay.status, 0, replay.stderr ?? String(replay.error));
  assert.deepEqual(JSON.parse(replay.stdout), { runId: failedRun, repro: null });
  backends.set('mock-a', mockBackend('mock-a').backend);
  const result = await executor.execute(input, { outDir });
  assert.equal(result.frames.length, 3);
  assert.deepEqual(await fs.readdir(path.join(outDir, 'runs')), [failedRun]);
});

function runRepro(dir, script) {
  if (process.platform !== 'win32') return spawnSync('sh', [path.join(dir, 'repro.sh')], { encoding: 'utf8' });
  // 这里的夹具参数都不含单引号；从生成的脚本提取工作目录与 argv。
  const cwd = path.resolve(dir, /^cd .*\/"'([^']+)'$/m.exec(script)[1]);
  const argv = [.../^exec (.+)$/m.exec(script)[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
  assert.equal(argv.shift(), 'node');
  return spawnSync(process.execPath, argv, { cwd, encoding: 'utf8' });
}

test('复现命令拒收 POSIX、Windows 与参数赋值中的绝对路径', () => {
  for (const arg of ['/private/file', path.win32.join('C:', 'path', 'to', 'fixture'), String.raw`\\host\share`, '--input=/private/file']) {
    assert.throws(() => createLocalExecutor({ backends: new Map(), argv: [process.execPath, arg] }), /绝对路径/);
  }
});

test('真实进程环境与 CompiledPlan 自有字段落盘，open 的聚合错误保留子栈与 cause', async (t) => {
  const outDir = await tmp(t);
  // 只给子进程合成凭据，使用 Node 自身的环境对象，不采集测试主机的环境。
  const program = `
    import assert from 'node:assert/strict';
    const { createLocalExecutor } = await import(process.argv[1]);
    class CompiledPlan {
      id = 'compiled';
      shots = [{ id: 's', in: 0, out: 1, backend: 'cpu' }];
      pixels = new Float32Array(100_000);
      view = new DataView(new ArrayBuffer(8));
      date = new Date(0);
      invalidDate = new Date(NaN);
      secret = 'fixture-ir-value';
    }
    const plan = new CompiledPlan();
    Object.defineProperty(plan, 'bad', { enumerable: true, get() { throw Error('坏 getter'); } });
    const revoked = Proxy.revocable({}, {}); revoked.revoke(); plan.revoked = revoked.proxy;
    const cause = new Error('子错误根因');
    const failure = new AggregateError([new Error('首个子错误'), new Error('第二个子错误', { cause })], '打开设备失败');
    const backend = { deviceClass: 'cpu', open() { throw failure; } };
    const executor = createLocalExecutor({ backends: new Map([['cpu', backend]]), envSnapshot: process.env });
    await assert.rejects(executor.execute(plan, { outDir: process.argv[2] }), (err) => err === failure);`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, new URL('./index.mjs', import.meta.url).href, outDir], {
    encoding: 'utf8', env: { BEIMING_MINIMAX_KEY: 'fixture-env-value', DEMO: '保留' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /"level":"error".*打开设备失败/);
  const [runId] = await fs.readdir(path.join(outDir, 'runs'));
  const dir = path.join(outDir, 'runs', runId, 'repro');
  assert.deepEqual((await fs.readdir(dir)).sort(), [...REPRO_FILES].sort());
  const read = (file) => fs.readFile(path.join(dir, file), 'utf8');
  const ir = JSON.parse(await read('ir.json'));
  assert.equal(ir.id, 'compiled');
  assert.equal(ir.secret, '[已脱敏]');
  assert.equal(ir.date, new Date(0).toISOString());
  assert.equal(ir.invalidDate, null);
  assert.equal(Object.hasOwn(ir, 'revoked') || Object.hasOwn(ir, 'bad'), false);
  assert.deepEqual(ir.pixels, { __typedArray: 'Float32Array', length: 100000, byteLength: 400000 });
  assert.deepEqual(ir.view, { __typedArray: 'DataView', length: 8, byteLength: 8 });
  const { env } = JSON.parse(await read('env.json'));
  assert.equal(env.BEIMING_MINIMAX_KEY, '[已脱敏]');
  assert.equal(env.DEMO, '保留');
  const stderr = await read('stderr.tail');
  for (const message of ['首个子错误', '第二个子错误', '子错误根因']) assert.ok(stderr.includes(`Error: ${message}\n    at`));
  assert.ok((await read('repro.sh')).includes(`exec 'node' 'core/jobs/local-executor.mjs' '--run-id' '${runId}'`));
});

function captureLog() {
  const records = [];
  const logger = createLogger({ sink: { write(line) { records.push(JSON.parse(line)); } } });
  return { logger, records };
}

test('外部 worker 领走剩余分片时拒绝截断的结果', async (t) => {
  const outDir = await tmp(t);
  const file = path.join(outDir, 'jobs.sqlite');
  const peer = await createSqliteJobStore(file);
  closeBeforeRm(t, () => peer.close());
  const stolen = [];
  const backend = mockBackend('mock-a', { async onFrame(frame) {
    if (frame === 0) stolen.push(await peer.claim('peer', { jobId: 'shared', deviceClass: 'cpu', backends: ['mock-b'] }, 60_000));
  } }).backend;
  const { logger, records } = captureLog();
  const executor = createLocalExecutor({ logger, backends: new Map([['mock-a', backend], ['mock-b', mockBackend('mock-b').backend]]) });
  await assert.rejects(executor.execute(plan(), { jobId: 'shared', outDir }), { name: 'LocalExecutorError', code: 'EXECUTION_INCOMPLETE' });
  assert.equal(stolen[0].shardId, 'shared#1');
  assert.ok(records.some((r) => r.level === 'error' && r.code === 'EXECUTION_INCOMPLETE'));
  assert.ok(records.every((r) => r.code !== 'job.done'));
});

test('外部取消期间 finish 报 SQLITE_FULL 仍写入错误日志并原样上抛', async (t) => {
  const outDir = await tmp(t);
  const controller = new AbortController();
  const fault = Object.assign(new Error('写盘失败'), { code: 'SQLITE_FULL' });
  const store = await createSqliteJobStore(':memory:');
  closeBeforeRm(t, () => store.close());
  t.mock.method(store, 'finish', () => { assert.ok(controller.signal.aborted); throw fault; });
  const { backend } = mockBackend('mock-a', { onFrame: () => controller.abort() });
  const { logger, records } = captureLog();
  const executor = createLocalExecutor({ logger, jobStore: store, backends: new Map([['mock-a', backend]]) });
  await assert.rejects(executor.execute(oneShot(), { outDir, signal: controller.signal }), (err) => err === fault);
  assert.ok(records.some((r) => r.level === 'error' && r.code === 'SQLITE_FULL'));
});

test('忽略 jobId 的外部存储返回异作业时保留该租约原状', async (t) => {
  const outDir = await tmp(t);
  const store = await createSqliteJobStore(':memory:');
  closeBeforeRm(t, () => store.close());
  await store.enqueue({ ...oneShot(), id: 'other', deviceClass: 'cpu', backend: 'mock-a' });
  const claim = store.claim.bind(store);
  t.mock.method(store, 'claim', (worker, caps, ttl) => claim(worker, { ...caps, jobId: 'other' }, ttl));
  const finish = t.mock.method(store, 'finish');
  const { backend, state } = mockBackend('mock-a');
  const executor = createLocalExecutor({ jobStore: store, backends: new Map([['mock-a', backend]]) });
  await assert.rejects(executor.execute(oneShot(), { outDir }), { name: 'LocalExecutorError', code: 'CLAIM_JOB_MISMATCH' });
  assert.equal(finish.mock.callCount(), 0);
  assert.equal(state.opened, 0);
  assert.equal((await store.listShards('other'))[0].state, 'running');
});

test('FilmIR v1 以 lockHash 标识没有 id 的影片和作业', async (t) => {
  const outDir = await tmp(t);
  const input = { ...oneShot(), id: null };
  const { backend, state } = mockBackend('mock-a');
  const result = await createLocalExecutor({ backends: new Map([['mock-a', backend]]) }).execute(input, { outDir });
  assert.equal(result.planId, input.lockHash);
  assert.equal(result.jobId, result.runId);
  assert.equal(state.plans[0].planId, input.lockHash);
  assert.equal(result.frames.length, 3);
});

test('经符号链接调用 CLI 仍执行参数校验', async (t) => {
  const dir = await tmp(t);
  // Windows 的目录联接不要求账户具备创建文件符号链接的权限。
  const link = path.join(dir, 'jobs');
  await fs.symlink(import.meta.dirname, link, process.platform === 'win32' ? 'junction' : 'dir');
  const result = spawnSync(process.execPath, [path.join(link, 'local-executor.mjs')], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--run-id 必须是非空字符串/);
});

test('本地复现入口校验两份 JSON，非法参数和损坏文件返回 2', async (t) => {
  const cwd = await tmp(t);
  const dir = path.join(cwd, 'repro');
  await fs.mkdir(dir);
  for (const file of ['ir.json', 'lock.json']) await fs.writeFile(path.join(dir, file), '{}');
  const cli = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, 'local-executor.mjs'), ...args], { cwd, encoding: 'utf8' });
  const args = ['--run-id', 'r1', '--repro', 'repro'];
  const valid = cli(...args);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), { runId: 'r1', repro: 'repro' });
  for (const invalid of [[], ['--run-id', ' '], ['--unknown']]) assert.equal(cli(...invalid).status, 2);
  for (const invalid of ['', ' ', '../outside', 'a/../../outside', 'bad\\dir', '/abs/dir', 'C:dir', 'bad\x7f', 'bad\n']) {
    const rejected = cli('--run-id', 'r1', '--repro', invalid);
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /--repro 必须是相对目录/);
  }
  for (const file of ['ir.json', 'lock.json']) {
    await fs.writeFile(path.join(dir, file), '{');
    assert.equal(cli(...args).status, 2);
    await fs.writeFile(path.join(dir, file), '{}');
  }
});

test('混合 CPU→GPU→CPU 镜头在并发 1 下按全局时间线顺序执行', async (t) => {
  const outDir = await tmp(t);
  const order = [];
  const mk = (id, deviceClass) => ({ id, deviceClass, async open() { return {
    async renderFrame(frame) {
      order.push(frame);
      return { frame, width: 2, height: 2, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(16).fill(frame) };
    },
    async close() {},
  }; } });
  const input = plan({
    output: { size: [2, 2], fps: '24/1', frames: 3 },
    shots: [
      { id: 's0', in: 0, out: 1, backend: 'mock-a' },
      { id: 's1', in: 1, out: 2, backend: 'mock-b' },
      { id: 's2', in: 2, out: 3, backend: 'mock-c' },
    ],
  });
  const executor = createLocalExecutor({
    backends: new Map([['mock-a', mk('mock-a', 'cpu')], ['mock-b', mk('mock-b', 'gpu')], ['mock-c', mk('mock-c', 'cpu')]]),
    concurrency: 1,
  });
  const result = await executor.execute(input, { outDir });
  assert.deepEqual(result.frames.map((f) => f.frame), [0, 1, 2]);
  assert.deepEqual(order, [0, 1, 2]);
});

test('镜头缺省 seed 继承 plan.seed，镜头自带 seed 优先覆盖', async (t) => {
  const outDir = await tmp(t);
  const a = mockBackend('mock-a');
  const b = mockBackend('mock-b');
  const input = plan({
    seed: 42,
    output: { size: [2, 2], fps: '24/1', frames: 2 },
    shots: [
      { id: 's0', in: 0, out: 1, backend: 'mock-a' },
      { id: 's1', in: 1, out: 2, backend: 'mock-b', seed: 7 },
    ],
  });
  const executor = createLocalExecutor({ backends: new Map([['mock-a', a.backend], ['mock-b', b.backend]]), concurrency: 1 });
  await executor.execute(input, { outDir });
  assert.equal(a.state.plans[0].seed, 42, '缺省镜头继承 plan.seed');
  assert.equal(b.state.plans[0].seed, 7, '镜头级 seed 覆盖 plan.seed');
});
