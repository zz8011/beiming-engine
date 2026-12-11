// AI 生成内容标识：无。
// core/foundation/proc.mjs 的单元测试：退出码与输出、单调时钟超时、AbortSignal、进程树清理后零僵尸。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { SubprocessError, groupAlive, killProcessTree, readProcStat, runSubprocess } from './proc.mjs';

export const BEIMING_TEST_SERIAL = '真实 POSIX 进程树与宽限期定时器测试（含 AbortSignal 500ms 窗口），独占串行避免并发进程调度干扰';

const POSIX = process.platform !== 'win32';
const NODE = process.execPath;
const REAL_KILL = process.kill.bind(process);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 直接子进程先起一个后台孙进程、打印它的 pid，然后自己长时间睡眠：结束后两个都必须消失
const TREE_SCRIPT = 'sleep 30 & echo $!; sleep 30';
// shell 等后台孙进程 `$gpid` 结束并收尸的循环：孙进程退出即返回，不空转
const WAIT_GRANDCHILD_EXIT_SH = 'while kill -0 "$gpid" 2>/dev/null; do wait "$gpid" || true; done';
const isZombieOrDead = (state) => state === 'Z' || state === 'X';

// 进程已不存在（ESRCH）返回 true，其他探测错误原样抛出
const vanished = (probe, pid) => {
  try { probe(pid); return false; } catch (err) { if (err.code === 'ESRCH') return true; throw err; }
};

async function untilGone(
  pid,
  timeoutMs = 4000,
  { platform = process.platform, probe = (id) => REAL_KILL(id, 0), readStat = readProcStat } = {},
) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (vanished(probe, pid)) return true;
    if (platform === 'linux') {
      const stat = readStat(pid);
      if (stat ? isZombieOrDead(stat.state) : vanished(probe, pid)) return true;
    }
    if (performance.now() > deadline) return false;
    await sleep(25);
  }
}

// 轮询子进程写出的 pid 文件，拿到纯数字 pid 为止，超时返回 0
async function readPidFile(file, timeoutMs = 5_000) {
  for (const deadline = performance.now() + timeoutMs; performance.now() < deadline;) {
    const txt = await fs.readFile(file, 'utf8').then((s) => s.trim(), () => '');
    if (/^\d+$/.test(txt)) return Number(txt);
    await sleep(20);
  }
  return 0;
}

test('正常结束：退出码、stdout、stderr 与耗时都如实返回；stdin 输入能送到子进程', async () => {
  const ok = await runSubprocess(NODE, ['-e', 'process.stdin.once("data", (d) => { process.stdout.write("got:" + d); process.stderr.write("note"); })'], { input: 'hello', timeoutMs: 20_000 });
  assert.deepEqual([ok.ok, ok.exitCode, ok.signal, ok.stdout, ok.stderr], [true, 0, null, 'got:hello', 'note']);
  assert.ok(ok.durationMs >= 0 && ok.pid > 0 && ok.argv[0] === NODE);
  const failed = await runSubprocess(NODE, ['-e', 'process.stderr.write("why"); process.exit(3)'], { timeoutMs: 20_000 });
  assert.deepEqual([failed.ok, failed.exitCode, failed.stderr], [false, 3, 'why']);
});

test('启动失败（命令不存在）reject PROC_SPAWN，带上原因', async () => {
  await assert.rejects(runSubprocess('definitely-not-a-command-bm-xyz', []), (err) => {
    assert.ok(err instanceof SubprocessError);
    assert.equal(err.code, 'PROC_SPAWN');
    assert.equal(err.cause.code, 'ENOENT');
    return true;
  });
});

test('非法 input 在 spawn 前拒绝；监听器装配抛错也会回收进程树', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-stdin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'started');
  const args = ['-e', 'setTimeout(() => require("node:fs").writeFileSync(process.argv[1], "ran"), 30)', marker];
  const spawn = t.mock.method(childProcess, 'spawn');
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(runSubprocess(NODE, args, { input: {}, timeoutMs: 10 }), { name: 'TypeError', message: /input/ });
  assert.equal(spawn.mock.callCount(), 0);
  const reason = new Error('listener setup failed');
  const controller = new AbortController();
  t.mock.method(controller.signal, 'addEventListener', () => { throw reason; });
  await assert.rejects(runSubprocess(NODE, args, { signal: controller.signal }), (err) => err === reason);
  if (POSIX) assert.equal(groupAlive(spawn.mock.calls[0].result.pid), false);
  await sleep(150);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
});

/**
 * 消除真实 sh 子进程冷启动与 timeoutMs 的墙钟竞态：保持 runSubprocess 的真实 spawn/setTimeout/killProcessTree 全链路，
 * 仅确保首个 timeoutMs 回调不在子进程就绪输出（如孙进程 PID / trap 安装就绪标记）被 proc.mjs 捕获前提前触发。
 */
async function runWithReadyGatedTimeout(t, cmd, args, opts, readyPattern) {
  let childStdout = '';
  let ready = false;
  let deferredFire = null;
  let capturedChild = null;
  let timeoutScheduled = false;

  const origSpawn = childProcess.spawn;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const spawnMock = t.mock.method(childProcess, 'spawn', (...spawnArgs) => {
    const child = origSpawn(...spawnArgs);
    capturedChild = child;
    return child;
  });
  syncBuiltinESMExports();

  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms === opts.timeoutMs && !timeoutScheduled) {
      timeoutScheduled = true;
      // 本监听排在 proc.mjs 挂载的 stdout 'data' 监听之后：就绪输出先进入捕获缓冲，再放行超时回调。
      const onData = (chunk) => {
        childStdout += chunk.toString('utf8');
        if (!ready && readyPattern.test(childStdout)) {
          ready = true;
          if (deferredFire) {
            const fire = deferredFire;
            deferredFire = null;
            queueMicrotask(fire);
          }
        }
      };
      const onEarlyClose = () => {
        if (!ready && deferredFire) {
          const fire = deferredFire;
          deferredFire = null;
          queueMicrotask(fire);
        }
      };
      capturedChild?.stdout?.on('data', onData);
      capturedChild?.once('close', onEarlyClose);
      let cleared = false;
      const handle = origSetTimeout(() => {
        if (cleared) return;
        if (ready) fn(...rest);
        else deferredFire = () => { if (!cleared) fn(...rest); };
      }, ms);
      handle._cancelDeferred = () => { cleared = true; deferredFire = null; };
      return handle;
    }
    return origSetTimeout(fn, ms, ...rest);
  };
  globalThis.clearTimeout = (handle) => {
    handle?._cancelDeferred?.();
    return origClearTimeout(handle);
  };

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    spawnMock.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(async () => {
    restore();
    const pid = capturedChild?.pid;
    if (!(pid > 0)) return;
    if (!POSIX) {
      try { REAL_KILL(pid, 'SIGKILL'); } catch { /* 已退出 */ }
      return;
    }
    // 先向进程组发 SIGTERM 让子进程收尸孙进程；宽限内整组仍在才 SIGKILL，并确认整组消失
    try { REAL_KILL(-pid, 'SIGTERM'); } catch { return; }
    for (const deadline = performance.now() + 1_000; groupAlive(pid) && performance.now() < deadline;) await sleep(25);
    if (groupAlive(pid)) {
      try { REAL_KILL(-pid, 'SIGKILL'); } catch { /* 已退出 */ }
      for (const deadline = performance.now() + 2_000; groupAlive(pid) && performance.now() < deadline;) await sleep(25);
      assert.equal(groupAlive(pid), false, 't.after 必须清空整棵子进程组');
    }
  });

  try {
    return await runSubprocess(cmd, args, opts);
  } finally {
    restore();
  }
}

// 记录本用例内 process.kill 收到的全部调用，并在用例结束后兜底强杀子进程组与孙进程
function recordSignals(t) {
  const calls = [];
  const origKill = process.kill.bind(process);
  const mock = t.mock.method(process, 'kill', (pid, sig) => { calls.push({ pid, sig }); return origKill(pid, sig); });
  // 子进程（即组长）pid 与孙进程 pid 由断言回调回填
  const pids = { child: 0, grandchild: 0 };
  t.after(() => {
    mock.mock.restore();
    for (const pid of [pids.child && -pids.child, pids.grandchild].filter(Boolean)) { try { origKill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  });
  return { calls, mock, pids };
}

test('超时：到点结束整棵进程树，孙进程也不留，错误里带 argv 与已收到的输出', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  const started = performance.now();
  const { calls: killCalls, mock: killMock, pids } = recordSignals(t);
  await assert.rejects(
    runWithReadyGatedTimeout(t, 'sh', ['-c', TREE_SCRIPT], { timeoutMs: 400, graceMs: 1500 }, /^\d+\r?\n/),
    (err) => {
      if (Number.isInteger(err?.detail?.pid) && err.detail.pid > 0) pids.child = err.detail.pid;
      const pidMatch = /^(\d+)$/.exec(String(err?.detail?.stdout ?? '').trim());
      if (pidMatch) pids.grandchild = Number(pidMatch[1]);
      assert.ok(err instanceof SubprocessError);
      assert.equal(err.code, 'PROC_TIMEOUT');
      assert.equal(err.killError, null);
      assert.ok(err.message.includes('400ms') && err.message.includes('sleep 30'), err.message);
      assert.ok(err.detail.durationMs >= 400, `实际 ${err.detail.durationMs}ms`);
      assert.equal(err.detail.exitCode, null);
      assert.equal(err.detail.signal, 'SIGTERM');
      assert.match(err.detail.stdout.trim(), /^\d+$/);
      return true;
    },
  );
  killMock.mock.restore();
  t.diagnostic(`proc timeout tree cleanup = ${(performance.now() - started).toFixed(1)} ms`);
  assert.ok(pids.child > 0 && pids.grandchild > 0);
  assert.ok(
    killCalls.some((c) => c.pid === -pids.child && c.sig === 'SIGTERM'),
    `应向进程组 -${pids.child} 发送 SIGTERM，实际=${JSON.stringify(killCalls)}`,
  );
  assert.equal(await untilGone(pids.grandchild), true, `孙进程 ${pids.grandchild} 仍然存活`);
});

test('超时：子进程忽略 SIGTERM 时，宽限期过后用 SIGKILL 结束整棵进程树', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-proc-sigkill-'));
  const termMarker = path.join(dir, 'got-term');
  const { calls: killCalls, mock: killMock, pids } = recordSignals(t);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // 外层 sh 先装好 SIGTERM 陷阱再起孙进程；孙进程先忽略 SIGTERM 再输出 ready:<pid>，彻底消除冷启动竞态
  const script = [
    'trap \'printf term > "$TERM_MARKER"\' TERM',
    'sh -c \'trap "" TERM; echo "ready:$$"; exec sleep 30\' &',
    'gpid=$!',
    WAIT_GRANDCHILD_EXIT_SH,
  ].join('\n');
  const started = performance.now();
  await assert.rejects(
    runWithReadyGatedTimeout(
      t,
      'sh',
      ['-c', script],
      { timeoutMs: 300, graceMs: 500, env: { ...process.env, TERM_MARKER: termMarker } },
      /^ready:\d+\r?\n/,
    ),
    (err) => {
      if (Number.isInteger(err?.detail?.pid) && err.detail.pid > 0) pids.child = err.detail.pid;
      const m = /^ready:(\d+)$/.exec(String(err?.detail?.stdout ?? '').trim());
      if (m) pids.grandchild = Number(m[1]);
      assert.ok(err instanceof SubprocessError);
      assert.equal(err.code, 'PROC_TIMEOUT');
      assert.equal(err.killError, null);
      assert.equal(err.detail.exitCode, null);
      assert.equal(err.detail.signal, 'SIGKILL');
      assert.ok(m, `期望捕获 ready:<pid>，实际 stdout=${JSON.stringify(err.detail.stdout)}`);
      return true;
    },
  );
  killMock.mock.restore();
  t.diagnostic(`proc SIGTERM->SIGKILL escalation = ${(performance.now() - started).toFixed(1)} ms`);
  assert.equal(await fs.readFile(termMarker, 'utf8'), 'term', '子进程必须先收到并忽略 SIGTERM');
  const groupSignals = killCalls.filter((c) => c.pid === -pids.child && c.sig !== 0).map((c) => c.sig);
  const termIdx = groupSignals.indexOf('SIGTERM');
  assert.ok(termIdx >= 0 && groupSignals.indexOf('SIGKILL') > termIdx, `应先发 SIGTERM 再由 SIGKILL 兜底，实际=${JSON.stringify(groupSignals)}`);
  assert.ok(pids.grandchild > 0);
  assert.equal(await untilGone(pids.grandchild), true, `忽略 SIGTERM 的孙进程 ${pids.grandchild} 必须被 SIGKILL 回收`);
});

test('AbortSignal 中止：reject PROC_ABORTED，原因是中止 reason，进程树清干净', { skip: !POSIX }, async () => {
  const ac = new AbortController();
  const reason = new Error('user cancelled');
  const pending = runSubprocess('sh', ['-c', TREE_SCRIPT], { signal: ac.signal, graceMs: 1500 });
  await sleep(500);
  ac.abort(reason);
  let grandchild = 0;
  await assert.rejects(pending, (err) => {
    assert.equal(err.code, 'PROC_ABORTED');
    assert.equal(err.cause, reason);
    grandchild = Number(err.detail.stdout.trim());
    return true;
  });
  assert.ok(grandchild > 0);
  assert.equal(await untilGone(grandchild), true, `孙进程 ${grandchild} 仍然存活`);
});

test('开工前已中止的 signal：直接 reject，不启动子进程', async () => {
  const ac = new AbortController();
  const reason = new Error('too late');
  ac.abort(reason);
  await assert.rejects(runSubprocess(NODE, ['-e', 'setTimeout(() => {}, 5000)'], { signal: ac.signal }), (err) => {
    assert.ok(err instanceof SubprocessError);
    assert.equal(err.code, 'PROC_ABORTED');
    assert.equal(err.cause, reason);
    assert.equal(err.detail.pid, null);
    return true;
  });
});

test('输出超过 maxBuffer：结束进程树并 reject PROC_MAX_BUFFER', async () => {
  await assert.rejects(runSubprocess(NODE, ['-e', 'process.stdout.write("x".repeat(1 << 20))'], { maxBuffer: 64 * 1024, timeoutMs: 20_000 }), (err) => {
    assert.ok(err instanceof SubprocessError);
    assert.equal(err.code, 'PROC_MAX_BUFFER');
    assert.ok(Buffer.byteLength(err.detail.stdout) + Buffer.byteLength(err.detail.stderr) <= 64 * 1024, '捕获缓冲严格不超过 maxBuffer');
    return true;
  });
});

test('maxBuffer 在数据块内部精确截到 100 字节', async () => {
  await assert.rejects(runSubprocess(NODE, ['-e', 'process.stdout.write("x".repeat(2000))'], { maxBuffer: 100 }), (err) => {
    assert.equal(err.code, 'PROC_MAX_BUFFER');
    assert.equal(err.detail.stdout, 'x'.repeat(100));
    return true;
  });
});

test('异常 stderr 在截尾前脱敏', async () => {
  const stderr = 'Bearer ' + 'SYNTH_SECRET_987654321' + 'x'.repeat(4096 - 22);
  const script = 'process.stderr.write(process.argv[1] + "!")';
  await assert.rejects(runSubprocess(NODE, ['-e', script, stderr], { maxBuffer: stderr.length }), (err) => {
    assert.equal(err.code, 'PROC_MAX_BUFFER');
    assert.equal(err.detail.stderr, 'Bearer [已脱敏]');
    return true;
  });
});

test('capture=false 时仍能传入 stdin', async () => {
  const script = 'const data = require("node:fs").readFileSync(0, "utf8"); process.exit(data === "sample" ? 0 : 1)';
  const result = await runSubprocess(NODE, ['-e', script], { capture: false, input: 'sample' });
  assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, '', '']);
});

test('graceMs 为零时 SIGKILL 后仍等内核回收', { skip: !POSIX }, async () => {
  const script = 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); setInterval(() => {}, 60000)';
  await assert.rejects(runSubprocess(NODE, ['-e', script], { maxBuffer: 4, graceMs: 0 }), (err) => {
    assert.equal(err.code, 'PROC_MAX_BUFFER');
    assert.equal(err.killError, null);
    return true;
  });
});

test('子进程在超时之前自己退出：正常 resolve，不会被超时误伤', async () => {
  const result = await runSubprocess(NODE, ['-e', 'setTimeout(() => process.exit(0), 100)'], { timeoutMs: 10_000 });
  assert.deepEqual([result.ok, result.exitCode], [true, 0]);
});

test('正常退出、ENOENT 与中止都移除 AbortSignal 监听，不留下重复监听或 Timeout', async () => {
  const ac = new AbortController();
  const signal = ac.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  let adds = 0;
  let removes = 0;
  signal.addEventListener = (...args) => { adds += 1; return add(...args); };
  signal.removeEventListener = (...args) => { removes += 1; return remove(...args); };
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const pendingTimers = new Set();
  let trackTimer = false;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const tracked = trackTimer;
    let handle;
    handle = originalSetTimeout((...callbackArgs) => { if (tracked) pendingTimers.delete(handle); fn(...callbackArgs); }, ms, ...args);
    if (tracked) pendingTimers.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => { pendingTimers.delete(handle); return originalClearTimeout(handle); };
  try {
    trackTimer = true;
    const normal = runSubprocess(NODE, ['-e', ''], { signal, timeoutMs: 20_000 });
    trackTimer = false;
    await normal;
    assert.deepEqual([adds, removes], [1, 1]);
    assert.equal(pendingTimers.size, 0);
    trackTimer = true;
    const missing = runSubprocess('definitely-not-a-command-bm-xyz', [], { signal, timeoutMs: 20_000 });
    trackTimer = false;
    await assert.rejects(missing, (err) => err.code === 'PROC_SPAWN');
    assert.deepEqual([adds, removes], [2, 2]);
    assert.equal(pendingTimers.size, 0);
    trackTimer = true;
    const pending = runSubprocess(NODE, ['-e', 'setTimeout(() => {}, 30_000)'], { signal, timeoutMs: 20_000, graceMs: 100 });
    trackTimer = false;
    await sleep(100);
    trackTimer = true;
    ac.abort('stop');
    trackTimer = false;
    await assert.rejects(pending, (err) => err.code === 'PROC_ABORTED');
    assert.deepEqual([adds, removes], [3, 3]);
    assert.equal(pendingTimers.size, 0, 'timeout 与 hardTimer 必须全部清除');
  } finally {
    trackTimer = false;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test('timeoutMs、graceMs 与 maxBuffer 在启动前校验，拒绝负数与非有限数', async () => {
  for (const timeoutMs of [-1, Infinity, NaN, '1', 2_147_483_648]) {
    await assert.rejects(runSubprocess(NODE, ['-e', 'process.exit(99)'], { timeoutMs }), RangeError);
  }
  await assert.rejects(runSubprocess(NODE, [], { graceMs: -1 }), RangeError);
  await assert.rejects(runSubprocess(NODE, [], { graceMs: Math.floor((2_147_483_647 - 1000) / 3) + 1 }), RangeError);
  await assert.rejects(runSubprocess(NODE, [], { maxBuffer: -1 }), RangeError);
});

test('readProcStat、groupAlive 与 untilGone：Linux 排除 Z 态僵尸，保留非 Linux 与 ESRCH/EPERM 语义', async () => {
  assert.deepEqual(readProcStat(42, () => '42 (node worker (v2)) Z 1 42 42 0 -1\n'), { state: 'Z', pgrp: 42 });
  assert.deepEqual(readProcStat(43, () => '43 (my worker) S 42 42 42 0 -1\n'), { state: 'S', pgrp: 42 });
  assert.equal(readProcStat(42, () => 'malformed'), null);
  assert.equal(readProcStat(0, () => '0 (x) S 1 1 1'), null);

  const fakeProc = (members, others = {}, tasks = {}) => ({
    readdir: (dir) => {
      if (dir === '/proc') return ['1', 'self', 'meminfo', ...Object.keys(members), ...Object.keys(others)];
      const m = /^\/proc\/(\d+)\/task$/.exec(String(dir));
      if (m) {
        const entry = tasks[Number(m[1])];
        if (typeof entry === 'function') return entry();
        if (entry) return Object.keys(entry);
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readFile: (p) => {
      const taskMatch = /^\/proc\/(\d+)\/task\/(\d+)\/stat$/.exec(String(p));
      if (taskMatch) {
        const pid = Number(taskMatch[1]);
        const tid = Number(taskMatch[2]);
        const state = tasks[pid]?.[tid];
        if (typeof state === 'function') return state();
        if (!state) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        const pgrp = pid in members ? 42 : pid;
        return `${tid} (worker (1)) ${state} 1 ${pgrp} ${pgrp} 0 -1\n`;
      }
      const pid = Number(String(p).split('/')[2]);
      const state = members[pid] ?? others[pid];
      if (typeof state === 'function') return state();
      if (!state) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const pgrp = pid in members ? 42 : pid;
      return `${pid} (worker (1)) ${state} 1 ${pgrp} ${pgrp} 0 -1\n`;
    },
  });
  const okProbe = () => {};
  const errCode = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const esrch = errCode('ESRCH');
  const eperm = errCode('EPERM');

  // 整组仅剩 Z 态僵尸（含组长已回收、仅余僵尸孙进程）：Linux 判为已终止
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z', 43: 'Z' }) }), false);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 43: 'Z' }) }), false);
  // 组内仍有任一非僵尸成员：仍判存活
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z', 43: 'S' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 43: 'S' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'R' }) }), true);
  // 主线程 Z 态但同进程仍有存活/不可读/畸形 task 线程、或 /proc 遇到非权限错误均保守判活；无关进程 EACCES 不误判活
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: { 42: 'Z', 44: 'S' } }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 43: 'Z' }, {}, { 43: { 43: 'Z', 45: 'S' } }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: { 42: 'Z', 44: 'X' } }) }), false);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: errCode('EACCES') }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: () => 'not-an-array' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: { 42: 'Z', 44: errCode('EACCES') } }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, {}, { 42: { 42: 'Z', 44: () => '44 (worker' } }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, { 7: errCode('EMFILE') }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({ 42: 'Z' }, { 7: errCode('EACCES') }, { 42: { 42: 'Z' } }) }), false);
  // ESRCH 判终止、EPERM 保守判活、非 Linux 不读 /proc、/proc 不可读或无成员时保守判活
  assert.equal(groupAlive(42, { platform: 'linux', probe: esrch, ...fakeProc({ 42: 'S' }) }), false);
  assert.equal(groupAlive(42, { platform: 'linux', probe: eperm, ...fakeProc({ 42: 'Z' }) }), true);
  assert.equal(groupAlive(42, { platform: 'darwin', probe: okProbe, ...fakeProc({ 42: 'Z' }) }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, readdir: () => { throw new Error('EACCES'); } }), true);
  assert.equal(groupAlive(42, { platform: 'linux', probe: okProbe, ...fakeProc({}, { 7: 'S' }) }), true);

  let vanishedChecks = 0;
  const vanishProbe = () => {
    vanishedChecks += 1;
    if (vanishedChecks >= 2) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  };
  assert.equal(groupAlive(42, { platform: 'linux', probe: vanishProbe, ...fakeProc({}, { 7: 'S' }) }), false);

  // untilGone 在 Linux 下把 Z 态僵尸视作已终止，非 Linux 保持按 ESRCH 判定
  const readZombie = () => ({ state: 'Z', pgrp: 42 });
  assert.equal(await untilGone(43, 100, { platform: 'linux', probe: okProbe, readStat: readZombie }), true);
  assert.equal(await untilGone(43, 60, { platform: 'darwin', probe: okProbe, readStat: readZombie }), false);
  await assert.rejects(untilGone(43, 60, { platform: 'linux', probe: eperm, readStat: readZombie }), { code: 'EPERM' });
});

test('Linux 实测与失败路径清理：Z 态僵尸进程组可无错收割，等待脚本不空转且收尾不留僵尸', { skip: !POSIX, timeout: 15_000 }, async (t) => {
  // 1. 验证外层等待循环在孙进程自然结束后立即退出，不会进入空转
  const waitRes = await runSubprocess('sh', ['-c', `sleep 0.05 & gpid=$!; ${WAIT_GRANDCHILD_EXIT_SH}`], { timeoutMs: 5_000 });
  assert.deepEqual([waitRes.ok, waitRes.exitCode], [true, 0]);

  // 2. 验证 runWithReadyGatedTimeout 的 t.after 在未等结算时即可还原全局定时器；子进程靠陷阱收尸孙进程后继续存活，必须被兜底 SIGKILL 结束
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const subAfter = [];
  const subT = { mock: t.mock, after: (fn) => subAfter.push(fn) };
  t.after(async () => { while (subAfter.length) await subAfter.pop()(); });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-proc-after-'));
  const gpidFile = path.join(dir, 'gpid');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pending = runWithReadyGatedTimeout(
    subT,
    'sh',
    ['-c', 'trap \'wait "$gpid" 2>/dev/null\' TERM; sleep 30 & gpid=$!; printf "%s" "$gpid" > "$GPID_FILE"; echo ready; wait "$gpid"; exec sleep 30'],
    { timeoutMs: 20_000, graceMs: 500, env: { ...process.env, GPID_FILE: gpidFile } },
    /^ready\r?\n/,
  );
  const gpid = await readPidFile(gpidFile);
  assert.ok(gpid > 0, '孙进程应已启动并写出 PID');
  assert.notEqual(globalThis.setTimeout, origSetTimeout);
  while (subAfter.length) await subAfter.pop()();
  assert.equal(globalThis.setTimeout, origSetTimeout, 't.after 必须还原 setTimeout');
  assert.equal(globalThis.clearTimeout, origClearTimeout, 't.after 必须还原 clearTimeout');
  const exited = await pending;
  assert.deepEqual([exited.ok, exited.exitCode, exited.signal], [false, null, 'SIGKILL'], '子进程忽略 SIGTERM，必须被 t.after 的 SIGKILL 兜底结束');
  assert.equal(await untilGone(gpid, 3_000), true, 't.after 必须强杀整棵子进程组');
  if (process.platform === 'linux') await assert.rejects(fs.access(`/proc/${gpid}`), { code: 'ENOENT' }, '孙进程必须已被收尸，不留 Z 态');

  // 3. Linux 真机：构造未被父进程收尸的 Z 态僵尸进程组，确认 groupAlive/killProcessTree/untilGone 均判已终止
  if (process.platform === 'linux') {
    const zpidFile = path.join(dir, 'zpid');
    const keeperScript = 'const { spawn } = require("node:child_process"); const fs = require("node:fs"); const z = spawn("sh", ["-c", "exec sleep 30"], { detached: true, stdio: "ignore" }); z.on("exit", () => process.exit(0)); fs.writeFileSync(process.argv[1], String(z.pid)); process.kill(process.pid, "SIGSTOP");';
    const keeper = childProcess.spawn(NODE, ['-e', keeperScript, zpidFile], { stdio: 'ignore' });
    const keeperExit = new Promise((resolve) => keeper.once('exit', (code, sig) => resolve([code, sig])));
    let zpid = 0;
    t.after(async () => {
      if (zpid > 0) { try { REAL_KILL(-zpid, 'SIGKILL'); } catch { /* 已退出 */ } }
      // keeper 恢复后自行收尸 z 并正常退出；超时未退才 SIGKILL 兜底
      if (keeper.exitCode === null && keeper.signalCode === null) {
        try { REAL_KILL(keeper.pid, 'SIGCONT'); } catch { /* 已退出 */ }
        if (await Promise.race([keeperExit.then(() => false), sleep(2_000).then(() => true)])) REAL_KILL(keeper.pid, 'SIGKILL');
        await keeperExit;
      }
    });
    for (const waitStop = performance.now() + 5_000; readProcStat(keeper.pid)?.state !== 'T' && performance.now() < waitStop;) await sleep(20);
    assert.equal(readProcStat(keeper.pid)?.state, 'T', 'keeper 必须进入 SIGSTOP 暂停态');
    assert.ok((zpid = await readPidFile(zpidFile)) > 0, 'z 应已启动并写出 PID');
    REAL_KILL(-zpid, 'SIGKILL');
    for (const waitZombie = performance.now() + 3_000; readProcStat(zpid)?.state !== 'Z' && performance.now() < waitZombie;) await sleep(20);
    assert.equal(readProcStat(zpid)?.state, 'Z', '被杀后未收尸的子进程必须处于 Z 态');
    assert.doesNotThrow(() => REAL_KILL(-zpid, 0), '内核对 Z 态僵尸进程组 kill(-pgid, 0) 仍返回成功');
    assert.equal(groupAlive(zpid), false, '仅剩 Z 态僵尸的进程组必须判定为已终止');
    await assert.doesNotReject(killProcessTree(zpid, { graceful: false, graceMs: 50 }));
    assert.equal(await untilGone(zpid, 500), true, 'untilGone 必须把 Z 态僵尸判定为已终止');
    // 4. 优雅模式收尾：全员可见且只剩 Z 态、或进程组已消失时直接返回不补发 SIGKILL；遇到无权读取的条目则等满 graceMs 再补发
    const realRead = fsSync.readFileSync;
    let visible = true; // 为假：把本进程的 stat 伪装成无权读取；为真：把机器上真实存在的无权读取条目改写成无关进程，保证用例结果可判定
    let vanishAt = Infinity; // 第几次组探测起报告进程组已消失
    let probes = 0;
    const treeSignals = [];
    const statMock = t.mock.method(fsSync, 'readFileSync', (file, ...rest) => {
      const m = /^\/proc\/(\d+)\/stat$/.exec(String(file));
      try {
        if (!visible && m && Number(m[1]) === process.pid) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return realRead(file, ...rest);
      } catch (err) {
        if (visible && m && (err.code === 'EACCES' || err.code === 'EPERM')) return `${m[1]} (hidden) S 1 ${m[1]} ${m[1]} 0 -1\n`;
        throw err;
      }
    });
    const killMock = t.mock.method(process, 'kill', (id, sig) => {
      if (id === -zpid && sig === 0 && ++probes >= vanishAt) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      if (id === -zpid && sig) treeSignals.push([sig, performance.now()]);
      return REAL_KILL(id, sig);
    });
    syncBuiltinESMExports();
    const graceful = async () => { treeSignals.length = 0; await killProcessTree(zpid, { graceful: true, graceMs: 300 }); return treeSignals.map(([sig]) => sig); };
    assert.deepEqual([await graceful(), probes], [['SIGTERM'], 1], '全员可见且仅剩 Z 态：立即返回，不补发 SIGKILL');
    visible = false;
    assert.deepEqual(await graceful(), ['SIGTERM', 'SIGKILL'], '遇到无权读取的条目：宽限期后补发 SIGKILL');
    assert.ok(treeSignals[1][1] - treeSignals[0][1] >= 300, 'SIGKILL 不得早于宽限期结束');
    vanishAt = probes + 2;
    assert.deepEqual([await graceful(), probes], [['SIGTERM'], vanishAt], '宽限期内进程组消失：不补发 SIGKILL');
    // 5. 恢复 keeper 后由其收尸 z 并正常退出，不遗留僵尸；已消失的进程组同样不补发 SIGKILL
    vanishAt = Infinity;
    REAL_KILL(keeper.pid, 'SIGCONT');
    assert.deepEqual(await keeperExit, [0, null], 'keeper 恢复后必须收尸 z 并正常退出');
    await assert.rejects(fs.access(`/proc/${zpid}`), { code: 'ENOENT' }, 'z 必须已被 keeper 收尸，不留 Z 态');
    assert.deepEqual(await graceful(), ['SIGTERM'], '进程组已消失：不补发 SIGKILL');
    for (const mock of [statMock, killMock]) mock.mock.restore();
    syncBuiltinESMExports();
  }
});
