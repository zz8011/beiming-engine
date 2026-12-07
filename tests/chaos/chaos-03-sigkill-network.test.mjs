// AI 生成内容标识：无。
// CHAOS-03 · Mid-Stream SIGKILL Process-Tree Reap & Zero Partial Artifact
//          + Idempotent Transport Retry under ECONNRESET / 429 / 502 / Truncated Chunk。
// 子进程与孙进程都用 process.execPath 起（不依赖任何外部媒体二进制），网络故障注入走本地回环 node:http。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicTempPath, isAtomicTempName } from '../../core/foundation/atomic-fs.mjs';
import { killProcessTree } from '../../core/foundation/proc.mjs';
import { createPullLeaseClient, createPullLeaseHandler } from '../../beiming/jobs/pull-lease.mjs';

export const BEIMING_TEST_SERIAL = '对进程树强杀与重试预算的墙钟上界做断言';

const TOTAL_FRAMES = 40;
const FRAME_BYTES = 4096;

// 逐帧写暂存文件的写者：先派一个孙进程并把两个 PID 写进文件，写完一半帧后向父进程发信号，
// 只有整片写完才会把暂存文件提升成交付目标（父进程会在一半时强杀，所以永远不会发生）。
const WRITER_SOURCE = `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const [, , staging, pidFile, finalPath, totalArg] = process.argv;
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
fs.writeFileSync(pidFile, \`\${process.pid}\\n\${grand.pid}\\n\`);
const total = Number(totalArg);
const half = Math.ceil(total / 2);
const fd = fs.openSync(staging, 'w');
for (let i = 0; i < total; i += 1) {
  fs.writeSync(fd, Buffer.alloc(${FRAME_BYTES}, i & 0xff));
  if (i + 1 === half) { fs.fsyncSync(fd); process.stdout.write('HALF\\n'); }
  await new Promise((resolve) => setTimeout(resolve, 25));
}
fs.closeSync(fd);
fs.renameSync(staging, finalPath);
`;

async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-chaos03-')));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, onCleanup: (fn) => cleanups.push(fn) };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; }
}

async function waitDead(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid) && Date.now() < deadline) await delay(25);
  return !alive(pid);
}

test('CHAOS-03 · 50% 帧 SIGKILL：子进程与孙进程全部回收（无僵尸 / 孤儿），交付目标零半写产物', async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const script = path.join(dir, 'writer.mjs');
  const pidFile = path.join(dir, 'pids.txt');
  const finalPath = path.join(dir, 'delivery.mp4');
  const staging = atomicTempPath(finalPath);
  await fs.writeFile(script, WRITER_SOURCE);

  const child = spawn(process.execPath, [script, staging, pidFile, finalPath, String(TOTAL_FRAMES)], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  onCleanup(async () => { if (alive(child.pid)) await killProcessTree(child.pid, { graceful: false }); });

  let out = '';
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('HALF\n')) resolve(); });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`写者提前退出：${stderr}`)));
  });

  const [childPid, grandPid] = (await fs.readFile(pidFile, 'utf8')).trim().split('\n').map(Number);
  assert.equal(childPid, child.pid);
  assert.ok(Number.isInteger(grandPid) && grandPid > 0, '孙进程 PID 必须写进文件');
  assert.ok(alive(childPid) && alive(grandPid), '强杀之前两代进程都还活着');

  await killProcessTree(childPid, { graceful: false });
  const { code, signal } = await exited;
  if (process.platform === 'win32') {
    // taskkill /T /F 强杀进程树时，Node 可报告非零退出码。
    assert.ok(signal === 'SIGKILL' || (code !== 0 && code !== null), `写者必须被强杀，实际 code=${code}, signal=${signal}`);
  } else {
    assert.equal(signal, 'SIGKILL', '写者必须是被 SIGKILL 强杀的');
  }

  assert.ok(await waitDead(childPid), `子进程 ${childPid} 仍在（僵尸或孤儿）`);
  assert.ok(await waitDead(grandPid), `孙进程 ${grandPid} 仍在（僵尸或孤儿）`);
  assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(grandPid, 0), { code: 'ESRCH' });

  // 暂存文件确实停在半写状态，且从未被提升成交付目标。
  const stat = await fs.stat(staging);
  assert.ok(stat.size > 0 && stat.size < TOTAL_FRAMES * FRAME_BYTES, `暂存文件应停在半写状态，实际 ${stat.size} 字节`);
  await assert.rejects(() => fs.stat(finalPath), { code: 'ENOENT' }, '交付目标不得存在半写产物');

  // 监管方清扫：原子临时文件未发布且已被清理。
  for (const name of await fs.readdir(dir)) if (isAtomicTempName(name)) await fs.rm(path.join(dir, name), { force: true });
  assert.deepEqual((await fs.readdir(dir)).filter(isAtomicTempName), []);
  await assert.rejects(() => fs.stat(finalPath), { code: 'ENOENT' });
});

// ── 网络 transport 故障注入 ────────────────────────────────────────────────────────────────

/** 带幂等键的内存队列：同一 idempotencyKey 重复入队只产生一条作业记录。 */
function idempotentQueue() {
  const records = [];
  const byKey = new Map();
  const queue = {
    records, calls: 0,
    async enqueue(envelope) {
      queue.calls += 1;
      const key = envelope?.idempotencyKey ?? null;
      if (key !== null && byKey.has(key)) return byKey.get(key);
      const record = { jobId: `job_${records.length + 1}`, idempotencyKey: key, payload: envelope?.payload ?? null };
      records.push(record);
      if (key !== null) byKey.set(key, record);
      return record;
    },
    async claim() { return null; },
    async heartbeat() { return { ok: true }; },
    async complete() { return { ok: true }; },
    async fail() { return { ok: true }; },
    async getJob(jobId) { return records.find((r) => r.jobId === jobId) ?? null; },
  };
  return queue;
}

function captureResponse() {
  const stub = { status: 0, headers: {}, body: '', writableEnded: false, destroyed: false, headersSent: false, once() { return stub; } };
  stub.writeHead = (status, headers) => { stub.status = status; stub.headers = { ...stub.headers, ...headers }; stub.headersSent = true; };
  stub.end = (payload) => { stub.body = payload ?? ''; stub.writableEnded = true; };
  return stub;
}

/** 本地回环故障注入服务端：前 failures 次按 mode 注入故障，之后交给真实的 pull-lease 处理器。 */
async function faultServer(t, { queue, mode, failures = 2 }) {
  const handler = createPullLeaseHandler({ queue });
  const sockets = new Set();
  let seen = 0;
  const server = http.createServer((req, res) => {
    seen += 1;
    if (seen <= failures) {
      if (mode === 'reset') { req.socket.destroy(); return; }
      if (mode === '429' || mode === '502') {
        const payload = `${JSON.stringify({ format: 'pull-lease/0.1', ok: false, exitCode: 75, error: { code: 'usage.bad-argument', message: mode === '429' ? 'Too Many Requests' : 'Bad Gateway' } })}\n`;
        res.writeHead(mode === '429' ? 429 : 502, {
          'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload),
          ...(mode === '429' ? { 'retry-after': '0' } : {}),
        });
        res.end(payload);
        return;
      }
      if (mode === 'half') {
        // 真实处理器照常执行（服务端已入队），但响应只发半包就断连。
        const stub = captureResponse();
        handler(req, stub).then(() => {
          res.writeHead(stub.status || 200, { ...stub.headers, 'content-length': '500' });
          res.write('{"ok":tru');
          req.socket.destroy();
        }).catch(() => req.socket.destroy());
        return;
      }
    }
    handler(req, res).catch(() => { if (!res.writableEnded) req.socket.destroy(); });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let closing = null;
  // 客户端用 keep-alive：断言「无悬空 socket」之前先把服务端整个收掉（幂等，t.after 兜底）。
  const close = () => (closing ??= (async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    // 套接字的 close 事件是异步的：给事件循环一点时间把已销毁的连接从集合里摘掉。
    const deadline = Date.now() + 2_000;
    while (sockets.size > 0 && Date.now() < deadline) await delay(10);
  })());
  t.after(close);
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, attempts: () => seen, sockets, drain: close };
}

/** 仍然可用的服务端连接：已销毁或已关闭的套接字不算悬空。 */
const liveSockets = (sockets) => [...sockets].filter((socket) => !socket.destroyed && socket.readyState !== 'closed');

const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);
function isTransient(err) {
  if (err?.name === 'PullLeaseError') return TRANSIENT_STATUS.has(err.status);
  const code = err?.cause?.code ?? err?.code;
  if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_BODY_TIMEOUT'].includes(code)) return true;
  return /fetch failed|terminated|socket hang up|other side closed/i.test(String(err?.message));
}

class RetryBudgetExhaustedError extends Error {
  constructor(attempts, cause) {
    super(`重试预算耗尽（${attempts} 次）：${cause?.message ?? cause}`, { cause });
    this.name = 'RetryBudgetExhaustedError';
    this.code = 'TIMEOUT_RETRY_BUDGET';
    this.attempts = attempts;
  }
}

/** 幂等重试驱动：瞬时故障重试，持续故障耗尽预算后抛规范错误。 */
async function retryIdempotent(fn, { attempts = 5, baseMs = 10 } = {}) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try { return await fn(); } catch (err) {
      last = err;
      if (!isTransient(err)) throw err;
      if (i + 1 < attempts) await delay(baseMs * (i + 1));
    }
  }
  throw new RetryBudgetExhaustedError(attempts, last);
}

const ENVELOPE = { id: 'job_chaos', idempotencyKey: 'idem-chaos-01', payload: { filmId: 'chaos', shots: 1 } };

test('CHAOS-03 · 瞬时 ECONNRESET / 429 / 502 / 半包截断：重试后幂等收敛，服务端只产生 1 条作业记录', async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  // 半包模式下真实处理器照常执行：2 次故障请求 + 1 次成功请求都入过队，但幂等键保证只有 1 条记录。
  for (const [mode, expectedCalls] of [['reset', 1], ['429', 1], ['502', 1], ['half', 3]]) {
    const queue = idempotentQueue();
    const server = await faultServer(t, { queue, mode, failures: 2 });
    const client = createPullLeaseClient({ baseUrl: server.url, timeoutMs: 2_000 });

    const data = await retryIdempotent(() => client.enqueue(ENVELOPE));
    assert.equal(data.jobId, 'job_1', `${mode}：重试后必须收敛到同一条作业`);
    assert.equal(server.attempts(), 3, `${mode}：前 2 次注入故障，第 3 次成功`);
    assert.equal(queue.records.length, 1, `${mode}：服务端只允许产生 1 条作业记录`);
    assert.equal(queue.calls, expectedCalls, `${mode}：只有真正到达处理器的请求才入队`);
    assert.equal((await client.getJob('job_1')).idempotencyKey, 'idem-chaos-01');
    server.drain();
    assert.deepEqual(liveSockets(server.sockets), [], `${mode}：不允许悬空 socket`);
  }
  assert.deepEqual(uncaught.map((err) => String(err)), [], '不允许有未捕获异常');
});

test('CHAOS-03 · 持续故障耗尽重试预算：干净抛出规范错误，无未捕获异常、无悬空 socket', async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const queue = idempotentQueue();
  const server = await faultServer(t, { queue, mode: 'reset', failures: Number.MAX_SAFE_INTEGER });
  const client = createPullLeaseClient({ baseUrl: server.url, timeoutMs: 2_000 });

  await assert.rejects(() => retryIdempotent(() => client.enqueue(ENVELOPE), { attempts: 3, baseMs: 5 }), (err) => {
    assert.equal(err.name, 'RetryBudgetExhaustedError');
    assert.equal(err.code, 'TIMEOUT_RETRY_BUDGET');
    assert.equal(err.attempts, 3);
    assert.ok(err.cause, '必须保留最后一次的原始故障');
    return true;
  });
  assert.equal(server.attempts(), 3, '重试预算耗尽后不再发请求');
  assert.equal(queue.records.length, 0, '一次都没到达处理器，不允许产生作业记录');
  server.drain();
  assert.deepEqual(liveSockets(server.sockets), [], '不允许悬空 socket');
  assert.deepEqual(uncaught.map((err) => String(err)), [], '不允许有未捕获异常');
});
