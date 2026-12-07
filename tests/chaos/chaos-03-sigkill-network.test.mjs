// AI 生成内容标识：无。
// CHAOS-03 · Mid-Stream SIGKILL Process-Tree Reap & Zero Partial Artifact
//          + Production Pull-Lease Idempotent Transport Retry under ECONNRESET / 429 / 502 / Truncated Chunk。
// 子进程与孙进程都用 process.execPath 起（不依赖任何外部媒体二进制），网络故障注入走本地回环 node:http。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicTempPath, isAtomicTempName } from '../../core/foundation/atomic-fs.mjs';
import { killProcessTree } from '../../core/foundation/proc.mjs';
import { createLocalPullQueue } from '../../beiming/jobs/interfaces.mjs';
import { PullLeaseError, createPullLeaseClient, createPullLeaseHandler } from '../../beiming/jobs/pull-lease.mjs';

export const BEIMING_TEST_SERIAL = '进程树强杀与生产 pull-lease 幂等重试的墙钟上界均见测试内断言';

const TOTAL_FRAMES = 40;
const FRAME_BYTES = 4096;
const WALL_CLOCK_MS = 30_000;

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
  const dir = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(os.tmpdir(), 'bm-chaos03-')));
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn();
    await fsPromises.rm(dir, { recursive: true, force: true });
  });
  return { dir, onCleanup: (fn) => cleanups.push(fn) };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.split(' ');
        // /proc/<pid>/stat 第 3 字段是状态；'Z' 表示僵尸，按已死处理。
        if (fields[2] === 'Z') return false;
      } catch { /* 进程已不可查，按 isAlive 的 kill(0) 结果处理 */ }
    }
    return true;
  } catch (err) { return err.code !== 'ESRCH'; }
}

async function waitDead(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) await delay(25);
  return !isAlive(pid);
}

async function reapPidsFromFile(pidFile) {
  let pids = [];
  try {
    const text = await fsPromises.readFile(pidFile, 'utf8');
    pids = text.trim().split('\n').map(Number).filter(Number.isInteger);
  } catch { /* 文件可能还没写或已清掉 */ }
  for (const pid of pids) {
    if (isAlive(pid)) await killProcessTree(pid, { graceful: false });
  }
  return pids;
}

test('CHAOS-03 · 50% 帧 SIGKILL：子进程与孙进程全部回收（无僵尸 / 孤儿），交付目标零半写产物', { timeout: WALL_CLOCK_MS }, async (t) => {
  const { dir, onCleanup } = await tmp(t);
  const script = path.join(dir, 'writer.mjs');
  const pidFile = path.join(dir, 'pids.txt');
  const finalPath = path.join(dir, 'delivery.mp4');
  const staging = atomicTempPath(finalPath);
  await fsPromises.writeFile(script, WRITER_SOURCE);

  const child = spawn(process.execPath, [script, staging, pidFile, finalPath, String(TOTAL_FRAMES)], {
    detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  onCleanup(async () => {
    await reapPidsFromFile(pidFile);
    if (isAlive(child.pid)) await killProcessTree(child.pid, { graceful: false });
  });

  let childPid;
  let grandPid;
  try {
    let out = '';
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('HALF\n')) resolve(); });
      child.once('error', reject);
      child.once('exit', () => reject(new Error(`写者提前退出：${stderr}`)));
    });

    [childPid, grandPid] = (await fsPromises.readFile(pidFile, 'utf8')).trim().split('\n').map(Number);
    assert.equal(childPid, child.pid);
    assert.ok(Number.isInteger(grandPid) && grandPid > 0, '孙进程 PID 必须写进文件');
    assert.ok(isAlive(childPid) && isAlive(grandPid), '强杀之前两代进程都还活着');
  } catch (err) {
    // 即使写者提前退出，也尝试从已落盘的 PID 文件回收整棵进程树。
    await reapPidsFromFile(pidFile);
    if (isAlive(child.pid)) await killProcessTree(child.pid, { graceful: false });
    throw err;
  }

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
  const stat = await fsPromises.stat(staging);
  assert.ok(stat.size > 0 && stat.size < TOTAL_FRAMES * FRAME_BYTES, `暂存文件应停在半写状态，实际 ${stat.size} 字节`);
  await assert.rejects(() => fsPromises.stat(finalPath), { code: 'ENOENT' }, '交付目标不得存在半写产物');

  // 监管方清扫：原子临时文件未发布且已被清理。
  for (const name of await fsPromises.readdir(dir)) if (isAtomicTempName(name)) await fsPromises.rm(path.join(dir, name), { force: true });
  assert.deepEqual((await fsPromises.readdir(dir)).filter(isAtomicTempName), []);
  await assert.rejects(() => fsPromises.stat(finalPath), { code: 'ENOENT' });
});

// ── 网络 transport 故障注入 ────────────────────────────────────────────────────────────────

function captureResponse() {
  const stub = { status: 0, headers: {}, body: '', writableEnded: false, destroyed: false, headersSent: false, once() { return stub; } };
  stub.writeHead = (status, headers) => { stub.status = status; stub.headers = { ...stub.headers, ...headers }; stub.headersSent = true; };
  stub.end = (payload) => { stub.body = payload ?? ''; stub.writableEnded = true; };
  return stub;
}

/** 已销毁或已关闭的套接字不算悬空。 */
const liveSockets = (sockets) => [...sockets].filter((socket) => !socket.destroyed && socket.readyState !== 'closed');

const ENVELOPE = {
  idempotencyKey: 'idem-chaos-01',
  pool: 'render',
  lane: 'default',
  capsRequired: ['cpu'],
  localityGroup: 'local',
  maxWallMs: 10_000,
  payload: { filmId: 'chaos', shots: 1 },
};

async function faultProxy(t, { queueDir, mode, failures = 2 }) {
  const queue = createLocalPullQueue(queueDir);
  const handler = createPullLeaseHandler({ queue });
  const sockets = new Set();
  let seen = 0;
  let inFlight = 0;

  const server = http.createServer((req, res) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inFlight = Math.max(0, inFlight - 1);
    };
    res.once('finish', release);
    req.socket.once('close', release);
    inFlight += 1;

    seen += 1;
    if (seen <= failures) {
      if (mode === 'reset') { req.socket.destroy(); return; }
      if (mode === '429-html') {
        const body = '<html><body>Too Many Requests</body></html>';
        res.writeHead(429, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'retry-after': '0',
          connection: 'close',
        });
        res.end(body);
        return;
      }
      if (mode === '502-html') {
        const body = 'Bad Gateway';
        res.writeHead(502, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          connection: 'close',
        });
        res.end(body);
        return;
      }
      if (mode === 'half') {
        const stub = captureResponse();
        handler(req, stub).then(() => {
          const payload = stub.body ?? '';
          res.writeHead(stub.status || 200, { ...stub.headers, 'content-length': '500', connection: 'close' });
          res.write(payload.slice(0, Math.max(0, payload.length - 4)));
          req.socket.destroy();
        }).catch(() => { release(); req.socket.destroy(); });
        return;
      }
    }
    // 正常响应也强制 Connection: close，便于 drain 前断言 liveSockets 归零。
    res.setHeader('connection', 'close');
    handler(req, res).catch(() => { if (!res.writableEnded) req.socket.destroy(); });
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

  const close = async () => {
    if (server.closing) return server.closing;
    server.closing = (async () => {
      assert.equal(inFlight, 0, '调用 drain 之前 inFlight 必须自然归零');
      assert.deepEqual(liveSockets(sockets), [], '调用 drain 之前 liveSockets 必须自然归零');
      await new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
    })();
    return server.closing;
  };
  t.after(close);

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    queue,
    attempts: () => seen,
    sockets,
    drain: close,
  };
}

test('CHAOS-03 · 瞬时 ECONNRESET / 非 JSON 429 / 非 JSON 502 / 半包截断：生产客户端重试后幂等收敛，磁盘队列严格仅有 1 条作业记录', { timeout: WALL_CLOCK_MS }, async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const { dir } = await tmp(t);
  const queueDir = path.join(dir, 'queue');

  // half 模式下真实处理器被调了 3 次，其余模式只调 1 次；幂等键保证磁盘上始终只有 1 条记录。
  for (const mode of ['reset', '429-html', '502-html', 'half']) {
    const server = await faultProxy(t, { queueDir, mode, failures: 2 });
    const client = createPullLeaseClient({ baseUrl: server.url, workerId: 'w1', maxRetries: 3, retryDelayMs: 10, timeoutMs: 2_000 });

    const started = Date.now();
    const data = await client.enqueue(ENVELOPE);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < WALL_CLOCK_MS, `${mode}：生产客户端重试应在 ${WALL_CLOCK_MS}ms 内收敛，实际 ${elapsed}ms`);

    assert.ok(data.jobId.startsWith('j-'), `${mode}：jobId 应为本地队列生成的 j- 前缀`);
    assert.equal(server.attempts(), 3, `${mode}：前 2 次注入故障，第 3 次成功`);

    const jobs = await server.queue.listJobs();
    assert.equal(jobs.length, 1, `${mode}：磁盘持久化队列中严格只能有 1 条作业记录`);
    assert.equal(jobs[0].jobId, data.jobId, `${mode}：唯一记录必须对应当前 jobId`);
    assert.equal(data.deduplicated, mode !== 'reset', `${mode}：reset 为首次入队，其余模式因同 queueDir 复用同一幂等键应返回去重`);
    assert.equal((await client.getJob(data.jobId)).jobId, data.jobId, `${mode}：getJob 幂等且可达`);

    await server.drain();
    assert.deepEqual(liveSockets(server.sockets), [], `${mode}：不允许悬空 socket`);
  }
  assert.deepEqual(uncaught.map((err) => String(err)), [], '不允许有未捕获异常');
});

test('CHAOS-03 · 持续故障耗尽重试预算：干净抛出生产 PullLeaseError，无未捕获异常、无悬空 socket', { timeout: WALL_CLOCK_MS }, async (t) => {
  const uncaught = [];
  const onUncaught = (err) => uncaught.push(err);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));

  const { dir } = await tmp(t);
  const queueDir = path.join(dir, 'queue');
  const server = await faultProxy(t, { queueDir, mode: 'reset', failures: Number.MAX_SAFE_INTEGER });
  const client = createPullLeaseClient({ baseUrl: server.url, workerId: 'w1', maxRetries: 3, retryDelayMs: 5, timeoutMs: 2_000 });

  const started = Date.now();
  await assert.rejects(() => client.enqueue(ENVELOPE), (err) => {
    assert.ok(err instanceof PullLeaseError, `期望 PullLeaseError，实际 ${err?.name}: ${err?.message}`);
    assert.equal(err.code, 'timeout.budget', `耗尽预算后应为 timeout.budget，实际 ${err.code}`);
    assert.equal(err.attempts, 4, 'maxRetries=3 时应共尝试 4 次');
    assert.ok(err.cause, '必须保留最后一次原始故障');
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < WALL_CLOCK_MS, `持续故障耗尽预算应在 ${WALL_CLOCK_MS}ms 内完成，实际 ${elapsed}ms`);

  assert.equal(server.attempts(), 4, '重试预算耗尽后不再发请求');
  assert.deepEqual(await server.queue.listJobs(), [], '一次都没到达处理器，不允许产生作业记录');
  await server.drain();
  assert.deepEqual(liveSockets(server.sockets), [], '不允许悬空 socket');
  assert.deepEqual(uncaught.map((err) => String(err)), [], '不允许有未捕获异常');
});
