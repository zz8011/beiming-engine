// AI 生成内容标识：无。
// core/jobs/local-executor.mjs 的单元测试：多镜头多帧执行、进度回调、乱序分片确定性、AbortSignal 取消零泄漏与 P0 一键复现包。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REPRO_FILES } from '../foundation/repro.mjs';
import { createLocalExecutor, createSqliteJobStore } from './index.mjs';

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
  await assert.rejects(() => executor.execute(plan(), { outDir, signal: controller.signal }), (err) => err.message === '用户取消');
  assert.equal(a.state.closed, 1, '被取消的会话已 close');
  assert.equal(b.state.closed, 0, '未开始的分片不开会话');
  const shards = await store.listShards('plan_demo');
  assert.equal(shards[0].state, 'cancelled');
  assert.equal(shards[1].state, 'queued');
  assert.deepEqual((await fs.readdir(path.join(outDir, 'runs'))).length, 1);
  const runDir = path.join(outDir, 'runs', (await fs.readdir(path.join(outDir, 'runs')))[0]);
  await assert.rejects(() => fs.stat(path.join(runDir, 'repro')), (err) => err.code === 'ENOENT', '取消不是 P0');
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
  await assert.rejects(() => executor.execute(plan(), { outDir }), (err) => err.code === 'RENDER_BACKEND_CRASH' && /第 1 帧崩溃/.test(err.message));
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
  const trace = (await fs.readFile(path.join(reproDir, 'trace.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(trace.some((record) => record.code === 'frame.done'), true);
});

test('plan / opts 校验：缺 outDir、空 shots、未注册后端都显式报错', async (t) => {
  const outDir = await tmp(t);
  const executor = createLocalExecutor({ backends: new Map() });
  await assert.rejects(() => executor.execute(plan(), {}), (err) => err instanceof TypeError && /outDir/.test(err.message));
  await assert.rejects(() => executor.execute(plan({ shots: [] }), { outDir }), (err) => err instanceof TypeError && /shots/.test(err.message));
  await assert.rejects(() => executor.execute(plan(), { outDir }), (err) => /未注册/.test(err.message));
  assert.throws(() => createLocalExecutor({ backends: {} }), (err) => err instanceof TypeError && /backends/.test(err.message));
});
