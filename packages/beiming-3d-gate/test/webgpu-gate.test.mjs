// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Targeted regression tests for PR #334 R2-INC P1-1, P1-2, and P1-3 in webgpu-gate.mjs.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fsRetryRm } from '../../../core/foundation/atomic-fs.mjs';
import { readProcStat } from '../../../core/foundation/proc.mjs';
import { gateInspectWebgpuScene, parseUrl, shouldUseNoSandbox, stopTree } from '../webgpu-gate.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const BASE_TELEMETRY = Object.freeze({
  fps: 60,
  frame_p95_ms: 16.4,
  draw_calls: 24,
  triangles: 12000,
  vram_mb: 16,
  glb_gzip_mb: 1.2,
  non_manifold_edges: 0,
  flipped_normals_pct: 0,
  z_fighting_pairs: [],
  missing_pbr_channels: [],
  ground_contact_err_mm: 0.4,
});

let tmpRoot;

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bm-3d-p1-gate-'));
});

test.after(async () => {
  if (tmpRoot) await fsRetryRm(tmpRoot, { recursive: true, force: true });
});

function sendWsText(socket, obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

async function createMockCdpServer(behavior = {}) {
  const sockets = new Set();
  const timers = new Set();
  let evalCount = 0;
  let port = 0;
  const schedule = (fn, ms) => {
    // watchdog: mock CDP 协议异步断开/慢响应模拟定时器，非断言尺子
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
    return t;
  };
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/mock-1` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { /* expected during forced disconnect tests */ });
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let acc = Buffer.alloc(0);
    socket.on('data', chunk => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 2) {
        const opcode = acc[0] & 0x0f;
        const masked = (acc[1] & 0x80) !== 0;
        let len = acc[1] & 0x7f, off = 2;
        if (len === 126) { if (acc.length < 4) return; len = acc.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (acc.length < 10) return; len = Number(acc.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (acc.length < off + maskLen + len) return;
        const mask = masked ? acc.subarray(off, off + 4) : null;
        const body = Buffer.from(acc.subarray(off + maskLen, off + maskLen + len));
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        acc = acc.subarray(off + maskLen + len);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(body.toString('utf8'));
        if (msg.method === 'Page.navigate') {
          if (behavior.consoleError) {
            sendWsText(socket, { method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: behavior.consoleError }] } });
          }
          sendWsText(socket, { id: msg.id, result: { frameId: 'f1' } });
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          evalCount++;
          if (behavior.hangOnPoll === evalCount) return;
          if (behavior.disconnectOnPoll === evalCount) {
            socket.destroy();
            return;
          }
          if (behavior.disconnectAfterFirstPoll && evalCount === 1) {
            sendWsText(socket, { id: msg.id, result: { result: { type: 'object', value: { ready: 'loading', telemetry: null } } } });
            schedule(() => socket.destroy(), behavior.disconnectDelayMs ?? 15);
            return;
          }
          const telemetry = behavior.telemetry === undefined ? { ...BASE_TELEMETRY } : behavior.telemetry;
          const reply = () => {
            if (!socket.destroyed) sendWsText(socket, { id: msg.id, result: { result: { type: 'object', value: { ready: 'complete', telemetry } } } });
          };
          if (behavior.evalDelayMs) schedule(reply, behavior.evalDelayMs);
          else reply();
          return;
        }
        sendWsText(socket, { id: msg.id, result: {} });
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  return {
    port,
    httpEndpoint: `http://127.0.0.1:${port}`,
    getEvalCount: () => evalCount,
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

test('P1-1: explicit min_fps never bypasses frame_p95_ms jank gate (fps=60, frame_p95_ms=500 fails)', async () => {
  const behavior = { telemetry: { ...BASE_TELEMETRY, fps: 60, frame_p95_ms: 500 } };
  const cdp = await createMockCdpServer(behavior);
  try {
    // Explicit min_fps=55 (schema default) + janky p95=500ms must fail pointing to frame_p95_ms.
    const rDefaultMin = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero', min_fps: 55 },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    assert.equal(rDefaultMin.pass, false, JSON.stringify(rDefaultMin));
    assert.equal(rDefaultMin.frame_p95_ms, 500);
    assert.ok(rDefaultMin.failures.includes('FRAME_P95_EXCEEDED'), JSON.stringify(rDefaultMin.failures));

    // Explicit min_fps=30 + fps=60 + janky p95=500ms must still fail on frame_p95_ms.
    const rLowerMin = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero', min_fps: 30 },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    assert.equal(rLowerMin.pass, false, JSON.stringify(rLowerMin));
    assert.ok(rLowerMin.failures.includes('FRAME_P95_EXCEEDED'), JSON.stringify(rLowerMin.failures));

    // Omitted min_fps + fps=60 + janky p95=500ms must also fail on frame_p95_ms.
    const rOmittedMin = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero' },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    assert.equal(rOmittedMin.pass, false, JSON.stringify(rOmittedMin));
    assert.ok(rOmittedMin.failures.includes('FRAME_P95_EXCEEDED'), JSON.stringify(rOmittedMin.failures));

    // Low fps with good p95 must fail on FPS_BELOW_BUDGET.
    behavior.telemetry = { ...BASE_TELEMETRY, fps: 40, frame_p95_ms: 16.4 };
    const rLowFps = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero', min_fps: 55 },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    assert.equal(rLowFps.pass, false, JSON.stringify(rLowFps));
    assert.ok(rLowFps.failures.includes('FPS_BELOW_BUDGET'), JSON.stringify(rLowFps.failures));

    // fps=60 and frame_p95_ms within budget (16.4 <= 17.5) must PASS for both explicit min_fps=55 and min_fps=30.
    behavior.telemetry = { ...BASE_TELEMETRY, fps: 60, frame_p95_ms: 16.4 };
    for (const minFps of [55, 30]) {
      const rPass = await gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero', min_fps: minFps },
        { cdpEndpoint: cdp.httpEndpoint },
      );
      assert.equal(rPass.pass, true, `expected pass for min_fps=${minFps}: ${JSON.stringify(rPass)}`);
      assert.deepEqual(rPass.failures, []);
    }

    // Invalid explicit max_frame_p95_ms fails closed.
    const rBadP95 = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: 0 },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    assert.equal(rBadP95.pass, false);
    assert.ok(rBadP95.failures.includes('INVALID_MAX_FRAME_P95_MS'));
  } finally {
    await cdp.close();
  }
});

test('P1-2: CDP WebSocket disconnect during poll gap aborts fast without deadlock, process leak, or tmpdir leak', async () => {
  const cdp = await createMockCdpServer({ disconnectAfterFirstPoll: true, disconnectDelayMs: 15 });
  const isolatedTmp = fs.mkdtempSync(path.join(tmpRoot, 'p1-2-tmp-'));
  const prevEnv = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  const stubScript = path.join(tmpRoot, 'p1-2-chrome-stub.mjs');
  const pidFile = path.join(tmpRoot, 'p1-2-chrome.pid');
  await fsRetryRm(pidFile, { force: true });
  fs.writeFileSync(
    stubScript,
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.stderr.write('DevTools listening on ws://127.0.0.1:${cdp.port}/devtools/browser/fake\\n');\nsetInterval(() => {}, 1000);\n`,
  );
  try {
    process.env.TMPDIR = isolatedTmp;
    process.env.TEMP = isolatedTmp;
    process.env.TMP = isolatedTmp;
    const res = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 30000 },
      {
        chromiumBin: process.execPath,
        spawnFn: (_bin, _args, opts) => spawn(process.execPath, [stubScript], opts),
      },
    );
    assert.equal(res.pass, false, JSON.stringify(res));
    assert.ok(res.failures.includes('CDP_ERROR'), `expected CDP_ERROR, got ${JSON.stringify(res.failures)}`);
    assert.ok(!res.failures.includes('CDP_TIMEOUT'), `disconnect should fail via CDP_ERROR rather than CDP_TIMEOUT: ${JSON.stringify(res.failures)}`);
    assert.ok(!res.failures.includes('MISSING_TELEMETRY'), `disconnect should not report MISSING_TELEMETRY: ${JSON.stringify(res.failures)}`);
    assert.equal(cdp.getEvalCount(), 1, 'should abort after first poll disconnect without hanging');
    assert.equal(
      fs.readdirSync(isolatedTmp).filter(n => n.startsWith('bm-3d-cdp-')).length,
      0,
      'leftover bm-3d-cdp-* temporary directory found after disconnect',
    );
    assert.ok(fs.existsSync(pidFile), 'stub chromium pid file missing');
    const stubPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.throws(() => process.kill(stubPid, 0), { code: 'ESRCH' });
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await cdp.close();
  }
});

async function assertOrphanReaped(gcPid, pgid, {
  platform = process.platform,
  killFn = (pid, sig) => process.kill(pid, sig),
  readStatFn = readProcStat,
  maxWaitMs = 500,
  pollIntervalMs = 10,
  nowFn = Date.now,
  // watchdog: 仅用于在 Linux 下确证目标已呈 Z/X 僵尸态后等待 PID 1 / subreaper 完成异步 waitpid 回收，非断言尺子
  sleepFn = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  const isProbeAlive = id => {
    try {
      killFn(id, 0);
      return true;
    } catch (err) {
      if (err?.code === 'ESRCH') return false;
      throw err;
    }
  };
  const verifyZombieOrReaped = () => {
    const stat = readStatFn(gcPid);
    if (!stat) {
      if (!isProbeAlive(gcPid)) return 'reaped';
      assert.fail(`orphan grandchild PID ${gcPid} still alive after stopTree (unreadable /proc/${gcPid}/stat)`);
    }
    if (stat.state !== 'Z' && stat.state !== 'X') {
      assert.fail(`orphan grandchild PID ${gcPid} still alive in state ${stat.state} after stopTree`);
    }
    return 'zombie';
  };

  if (platform === 'linux' && isProbeAlive(gcPid)) {
    if (verifyZombieOrReaped() === 'zombie') {
      // watchdog: 有界窗口（<=500ms）等待 PID 1 / subreaper 异步回收已确认呈 Z/X 僵尸态的进程与进程组
      const reapDeadline = nowFn() + maxWaitMs;
      while (nowFn() < reapDeadline && (isProbeAlive(gcPid) || isProbeAlive(-pgid))) {
        if (isProbeAlive(gcPid)) verifyZombieOrReaped();
        await sleepFn(pollIntervalMs);
      }
    }
  }

  assert.throws(
    () => killFn(gcPid, 0),
    err => err?.code === 'ESRCH',
    `orphan grandchild PID ${gcPid} still alive after stopTree`,
  );
  assert.throws(
    () => killFn(-pgid, 0),
    err => err?.code === 'ESRCH',
    `process group -${pgid} still alive after stopTree`,
  );
}

test('P1-3: POSIX stopTree reaps orphan grandchildren in -pgid even after leader early exit and SIGTERM ignore', async () => {
  if (process.platform === 'win32') {
    assert.equal(await stopTree({ pid: null }, { done: true }), true);
    return;
  }

  async function runOrphanCase(ignoreSigterm) {
    const gcPidFile = path.join(tmpRoot, `gc-${ignoreSigterm ? 'sigkill' : 'sigterm'}.pid`);
    await fsRetryRm(gcPidFile, { force: true });
    const grandchildCode = [
      "const fs = require('node:fs');",
      ignoreSigterm ? "process.on('SIGTERM', () => {});" : '',
      `fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));`,
      'setInterval(() => {}, 60000);',
    ].join('\n');
    const leaderCode = [
      "const { spawn } = require('node:child_process');",
      `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { detached: false, stdio: 'ignore' });`,
      'gc.unref();',
      'setTimeout(() => process.exit(0), 10);',
    ].join('\n');

    const leader = spawn(process.execPath, ['-e', leaderCode], {
      detached: true,
      stdio: 'ignore',
    });
    const exited = { done: false };
    leader.once('exit', () => { exited.done = true; });
    leader.once('close', () => { exited.done = true; });

    let gcPid = null;
    try {
      // Wait for leader to exit early AND grandchild to write its PID.
      // watchdog: 等待孤儿孙进程写回 PID 与首领退出的有界轮询，非精度断言尺子
      const deadline = Date.now() + 5000;
      // watchdog: 等待孤儿孙进程写回 PID 与首领退出的有界轮询，非精度断言尺子
      while (Date.now() < deadline) {
        if (exited.done && fs.existsSync(gcPidFile)) {
          const raw = fs.readFileSync(gcPidFile, 'utf8').trim();
          if (/^\d+$/.test(raw)) { gcPid = Number(raw); break; }
        }
        // watchdog: PID 握手轮询间隔，非断言尺子
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(exited.done, true, 'detached leader did not exit early as expected');
      assert.ok(Number.isInteger(gcPid) && gcPid > 1, 'grandchild did not report its PID');

      // Confirm grandchild is alive as an orphan in leader's process group before stopTree.
      assert.doesNotThrow(() => process.kill(gcPid, 0), 'grandchild exited prematurely before stopTree');

      const reaped = await stopTree(leader, exited);
      assert.equal(reaped, true, 'stopTree did not confirm process group reap');
      await assertOrphanReaped(gcPid, leader.pid);
    } finally {
      if (gcPid) {
        try { process.kill(gcPid, 'SIGKILL'); } catch { /* already reaped */ }
      }
      if (leader.pid) {
        try { process.kill(-leader.pid, 'SIGKILL'); } catch { /* already reaped */ }
      }
    }
  }

  await runOrphanCase(false);
  await runOrphanCase(true);
});

test('P1-3e: assertOrphanReaped fails immediately on live survivors or unreadable /proc stat and waits boundedly only for Z/X zombies', async () => {
  // 1. Live non-zombie state (e.g. 'S') must fail immediately without waiting.
  let sleeps = 0;
  await assert.rejects(
    () => assertOrphanReaped(51001, 51000, {
      platform: 'linux',
      killFn() {},
      readStatFn() { return { state: 'S', pgrp: 51000 }; },
      sleepFn: async () => { sleeps++; },
    }),
    /still alive in state S after stopTree/,
  );
  assert.equal(sleeps, 0, 'live survivor must fail immediately without polling sleep');

  // 2. Unreadable /proc/<pid>/stat while kill(pid, 0) still succeeds must fail closed immediately.
  sleeps = 0;
  await assert.rejects(
    () => assertOrphanReaped(51002, 51000, {
      platform: 'linux',
      killFn() {},
      readStatFn() { return null; },
      sleepFn: async () => { sleeps++; },
    }),
    /unreadable \/proc\/51002\/stat/,
  );
  assert.equal(sleeps, 0, 'unreadable stat with live kill probe must fail immediately');

  // 3. Reaped between kill(0) and readProcStat (stat=null, subsequent kill(0)=>ESRCH) passes cleanly.
  let probe51003 = 0;
  sleeps = 0;
  await assertOrphanReaped(51003, 51000, {
    platform: 'linux',
    killFn(id) {
      if (id === 51003) {
        probe51003++;
        if (probe51003 === 1) return;
      }
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    },
    readStatFn() { return null; },
    sleepFn: async () => { sleeps++; },
  });
  assert.equal(sleeps, 0);

  // 4. Confirmed Z/X zombie waits within bounded window until both gcPid and -pgid return ESRCH.
  let now = 1000;
  let step = 0;
  await assertOrphanReaped(51004, 51000, {
    platform: 'linux',
    maxWaitMs: 500,
    nowFn: () => now,
    sleepFn: async ms => { now += ms; step++; },
    killFn(id) {
      if (step < 3 && (id === 51004 || id === -51000)) return;
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    },
    readStatFn() { return { state: step === 0 ? 'Z' : 'X', pgrp: 51000 }; },
  });
  assert.equal(step, 3);

  // 5. Unreaped zombie exceeding bounded window must still fail closed.
  let stalledNow = 1000;
  await assert.rejects(
    () => assertOrphanReaped(51005, 51000, {
      platform: 'linux',
      maxWaitMs: 50,
      pollIntervalMs: 10,
      nowFn: () => stalledNow,
      sleepFn: async ms => { stalledNow += ms; },
      killFn() {},
      readStatFn() { return { state: 'Z', pgrp: 51000 }; },
    }),
    /orphan grandchild PID 51005 still alive after stopTree/,
  );

  // 6. Non-ESRCH errors (e.g. EPERM) fail closed immediately.
  await assert.rejects(
    () => assertOrphanReaped(51006, 51000, {
      platform: 'linux',
      killFn() { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
    }),
    err => err?.code === 'EPERM',
  );
});

test('P1-3b: POSIX stopTree treats unreaped zombie-only -pgid as reaped after SIGKILL and fails closed on live survivors', async () => {
  // Linux: leader exited early; descendant ignores SIGTERM, then becomes an unreaped zombie (Z) after SIGKILL.
  const linuxSignals = [];
  let linuxKilled = false;
  const linuxReaped = await stopTree(
    { pid: 43210, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'linux',
      graceMs: 25,
      killFn(pid, sig) {
        if (sig !== 0) linuxSignals.push([pid, sig]);
        if (sig === 'SIGKILL') linuxKilled = true;
      },
      // Still present in kernel table (probe succeeds), but groupAlive reports false once only zombie remains.
      groupAliveFn() { return !linuxKilled; },
    },
  );
  assert.equal(linuxReaped, true, 'zombie-only Linux process group after SIGKILL must not trigger false reap failure');
  assert.deepEqual(linuxSignals, [[-43210, 'SIGTERM'], [-43210, 'SIGKILL']]);

  // Linux: live non-zombie process refusing to die after SIGKILL must still fail closed.
  const linuxLiveSurvivor = await stopTree(
    { pid: 43211, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'linux',
      graceMs: 25,
      killFn() {},
      groupAliveFn() { return true; },
    },
  );
  assert.equal(linuxLiveSurvivor, false, 'live non-zombie survivor must fail closed');

  // Non-Linux POSIX (darwin): portable `ps -axo pgid=,stat=` filters exact PGID (ignoring unrelated/prefix PGIDs); zombie-only counts as reaped, live fails closed.
  const darwinSignals = [];
  let darwinKilled = false;
  const darwinZombieReaped = await stopTree(
    { pid: 43212, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) {
        if (sig !== 0) darwinSignals.push([pid, sig]);
        if (sig === 'SIGKILL') darwinKilled = true;
      },
      spawnSyncFn(cmd, args) {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-axo', 'pgid=,stat=']);
        return {
          status: 0,
          stdout: darwinKilled
            ? '  99999 S+\n 432120 R+\n   4321 S+\n  43212 Z+\n'
            : '  99999 Z+\n  43212 S+\n 432120 Z+\n',
        };
      },
    },
  );
  assert.equal(darwinZombieReaped, true, 'zombie-only darwin process group after SIGKILL must count as reaped');
  assert.deepEqual(darwinSignals, [[-43212, 'SIGTERM'], [-43212, 'SIGKILL']]);

  const darwinLiveSurvivor = await stopTree(
    { pid: 43213, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn() {},
      spawnSyncFn(cmd, args) {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-axo', 'pgid=,stat=']);
        return { status: 0, stdout: '  99999 Z+\n  43213 S+\n  43213 Z+\n' };
      },
    },
  );
  assert.equal(darwinLiveSurvivor, false, 'live survivor alongside zombie on darwin must fail closed');
});

test('P1-3d: non-Linux POSIX empty or unmatched ps output re-probes -pgid and fails closed unless ESRCH', async () => {
  // Empty ps stdout while probe(-pgid, 0) still succeeds must fail closed and escalate to SIGKILL.
  const emptySignals = [];
  let emptyProbes = 0;
  const emptyLiveReaped = await stopTree(
    { pid: 43220, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) {
        if (sig === 0) { emptyProbes++; return; }
        emptySignals.push([pid, sig]);
      },
      spawnSyncFn(cmd, args) {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-axo', 'pgid=,stat=']);
        return { status: 0, stdout: '' };
      },
    },
  );
  assert.equal(emptyLiveReaped, false, 'empty ps output with live probe must fail closed and never return true');
  assert.deepEqual(emptySignals, [[-43220, 'SIGTERM'], [-43220, 'SIGKILL']]);
  assert.ok(emptyProbes >= 4, `expected re-probe after empty ps output, saw ${emptyProbes} probes`);

  // Non-matching PGIDs in ps output while probe throws EPERM must also fail closed and escalate to SIGKILL.
  const unmatchedSignals = [];
  const unmatchedEpermReaped = await stopTree(
    { pid: 43221, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) {
        if (sig === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        unmatchedSignals.push([pid, sig]);
      },
      spawnSyncFn(cmd, args) {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-axo', 'pgid=,stat=']);
        return { status: 0, stdout: '  11111 S+\n 432210 Z+\n' };
      },
    },
  );
  assert.equal(unmatchedEpermReaped, false, 'unmatched ps output with EPERM probe must fail closed');
  assert.deepEqual(unmatchedSignals, [[-43221, 'SIGTERM'], [-43221, 'SIGKILL']]);

  // Control: empty ps output followed by ESRCH on re-probe confirms the process group actually exited.
  const esrchSignals = [];
  let esrchProbes = 0;
  let esrchPsCalls = 0;
  const esrchReaped = await stopTree(
    { pid: 43222, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) {
        if (sig === 0) {
          esrchProbes++;
          if (esrchProbes >= 2) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
          return;
        }
        esrchSignals.push([pid, sig]);
      },
      spawnSyncFn(cmd, args) {
        assert.equal(cmd, 'ps');
        assert.deepEqual(args, ['-axo', 'pgid=,stat=']);
        esrchPsCalls++;
        return { status: 0, stdout: '' };
      },
    },
  );
  assert.equal(esrchReaped, true, 'empty ps output confirmed by ESRCH on re-probe must count as reaped');
  assert.equal(esrchPsCalls, 1);
  assert.equal(esrchProbes, 2);
  assert.deepEqual(esrchSignals, [[-43222, 'SIGTERM']]);
});

test('P1-3c: Windows stopTree still invokes taskkill /T after leader early exit and handles 0/128/error fail-closed', async () => {
  const calls = [];
  const exitedLeader = { pid: 5150, exitCode: 0 };

  // Leader already exited, descendants killed by taskkill (exit 0).
  const okKilled = await stopTree(exitedLeader, { done: true }, {
    platform: 'win32',
    spawnSyncFn(cmd, args, opts) {
      calls.push({ cmd, args, opts });
      return { status: 0 };
    },
  });
  assert.equal(okKilled, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'taskkill');
  assert.deepEqual(calls[0].args, ['/PID', '5150', '/T', '/F']);
  assert.equal(calls[0].opts.shell, false);

  // Leader already exited and no descendants remain (taskkill exit 128 = process not found).
  const okNotFound = await stopTree(exitedLeader, { done: true }, {
    platform: 'win32',
    spawnSyncFn() { return { status: 128 }; },
  });
  assert.equal(okNotFound, true);

  // taskkill failure (access denied / unexpected non-zero or spawn error) fails closed.
  const failStatus = await stopTree(exitedLeader, { done: true }, {
    platform: 'win32',
    spawnSyncFn() { return { status: 1 }; },
  });
  assert.equal(failStatus, false);

  const failError = await stopTree(exitedLeader, { done: true }, {
    platform: 'win32',
    spawnSyncFn() { return { error: new Error('EACCES'), status: null }; },
  });
  assert.equal(failError, false);
});

test('P0 run-51244884659: timeout abort landing mid-poll after >=1 null-telemetry eval reports MISSING_TELEMETRY/console error, never CDP_TIMEOUT', async () => {
  // 1. Deterministic mid-poll abort: poll #1 returns null telemetry, poll #2 is in-flight when timeout_ms fires.
  const cdpMidPoll = await createMockCdpServer({ telemetry: null, hangOnPoll: 2 });
  // 2. Slow-response null-telemetry polling (simulates Windows CI loopback/timer-tick phase alignment).
  const cdpSlowNull = await createMockCdpServer({ telemetry: null, evalDelayMs: 25 });
  // 3. Mid-poll abort with prior WebGPU console error must preserve WEBGPU_CONSOLE_ERROR.
  const cdpConsoleErr = await createMockCdpServer({ telemetry: null, hangOnPoll: 2, consoleError: 'WebGPU validation error: mid-poll' });
  // 4. Fail-closed control: poll #1 itself hanging (evaluated === false) must still report CDP_TIMEOUT.
  const cdpHangFirst = await createMockCdpServer({ telemetry: null, hangOnPoll: 1 });
  // 5. Fail-closed control: real CDP disconnect during poll #2 (before timeout) must still report CDP_ERROR.
  const cdpDropSecond = await createMockCdpServer({ telemetry: null, disconnectOnPoll: 2 });
  try {
    const [rMid, rSlow, rErr, rFirst, rDrop] = await Promise.all([
      gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 1000 },
        { cdpEndpoint: cdpMidPoll.httpEndpoint },
      ),
      gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 1000 },
        { cdpEndpoint: cdpSlowNull.httpEndpoint },
      ),
      gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 1000 },
        { cdpEndpoint: cdpConsoleErr.httpEndpoint },
      ),
      gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 1000 },
        { cdpEndpoint: cdpHangFirst.httpEndpoint },
      ),
      gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 30000 },
        { cdpEndpoint: cdpDropSecond.httpEndpoint },
      ),
    ]);
    assert.equal(rMid.pass, false);
    assert.equal(cdpMidPoll.getEvalCount(), 2);
    assert.ok(rMid.failures.includes('MISSING_TELEMETRY'), JSON.stringify(rMid.failures));
    assert.ok(!rMid.failures.includes('CDP_TIMEOUT'), JSON.stringify(rMid.failures));

    assert.equal(rSlow.pass, false);
    assert.ok(cdpSlowNull.getEvalCount() >= 2, `expected >=2 evals, got ${cdpSlowNull.getEvalCount()}`);
    assert.ok(rSlow.failures.includes('MISSING_TELEMETRY'), JSON.stringify(rSlow.failures));
    assert.ok(!rSlow.failures.includes('CDP_TIMEOUT'), JSON.stringify(rSlow.failures));

    assert.equal(rErr.pass, false);
    assert.ok(rErr.failures.includes('WEBGPU_CONSOLE_ERROR'), JSON.stringify(rErr.failures));
    assert.ok(!rErr.failures.includes('CDP_TIMEOUT'), JSON.stringify(rErr.failures));

    assert.equal(rFirst.pass, false);
    assert.equal(cdpHangFirst.getEvalCount(), 1);
    assert.ok(rFirst.failures.includes('CDP_TIMEOUT'), JSON.stringify(rFirst.failures));
    assert.ok(!rFirst.failures.includes('MISSING_TELEMETRY'), JSON.stringify(rFirst.failures));

    assert.equal(rDrop.pass, false);
    assert.equal(cdpDropSecond.getEvalCount(), 2);
    assert.ok(rDrop.failures.includes('CDP_ERROR'), JSON.stringify(rDrop.failures));
    assert.ok(!rDrop.failures.includes('MISSING_TELEMETRY'), JSON.stringify(rDrop.failures));
    assert.ok(!rDrop.failures.includes('CDP_TIMEOUT'), JSON.stringify(rDrop.failures));
  } finally {
    await Promise.all([
      cdpMidPoll.close(),
      cdpSlowNull.close(),
      cdpConsoleErr.close(),
      cdpHangFirst.close(),
      cdpDropSecond.close(),
    ]);
  }
});

test('BE-PR334-P2-1a: parseUrl enforces fail-closed SSRF and private-network boundary', async () => {
  const v4 = (...octets) => `http://${octets.join('.')}/`;
  const v6 = addr => `http://[${addr}]/`;
  const metaIp = [169, 254, 169, 254].join('.');
  const priv10 = [10, 0, 0, 1].join('.');
  const priv192 = [192, 168, 1, 1].join('.');
  const ulaFc = ['fc', '00::1'].join('');
  const ulaFd = ['fd', '12:3456::1'].join('');
  const llFe = ['fe', '80::1'].join('');
  const llFebf = ['fe', 'bf::1'].join('');
  const mcFf = ['ff', '02::1'].join('');
  const allowed = [
    'http://127.0.0.1:8080/scene.html',
    'http://localhost:8080/',
    'http://localhost.:8080/',
    'http://LOCALHOST:8080/',
    'http://[::1]:8080/',
    'http://[0:0:0:0:0:0:0:1]:8080/',
    'https://example.com/scene.html',
    'http://example.com./',
    v4(100, 63, 255, 254),
    v4(100, 128, 0, 1),
    v4(172, 15, 255, 254),
    v4(172, 32, 0, 1),
    v6('2001:4860:4860::8888'),
  ];
  const blocked = [
    'http://user:pass@127.0.0.1:8080/',
    'http://user@example.com/',
    'http://@127.0.0.1:8080/',
    `http://example.com\\@${metaIp}/`,
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://example.com/',
    v4(0, 0, 0, 0),
    v4(0, 1, 2, 3),
    'http://0/',
    v4(10, 0, 0, 1),
    'http://10.1/',
    v4(100, 64, 0, 1),
    v4(100, 127, 255, 254),
    v4(127, 0, 0, 2),
    `http://${metaIp}/`,
    `http://${metaIp}./`,
    'http://2852039166/',
    'http://0xa9fea9fe/',
    'http://0251.0376.0251.0376/',
    `http://${[169, 254].join('.')}.43518/`,
    v4(172, 16, 0, 1),
    v4(172, 31, 255, 254),
    v4(192, 0, 0, 1),
    `http://${priv192}/`,
    v4(198, 18, 0, 1),
    v4(198, 19, 255, 254),
    v4(224, 0, 0, 1),
    v4(239, 255, 255, 255),
    v4(240, 0, 0, 1),
    v4(255, 255, 255, 255),
    v6('::'),
    v6(ulaFc),
    v6(ulaFd),
    v6(llFe),
    v6(llFebf),
    v6(mcFf),
    v6(`::ffff:${metaIp}`),
    v6('::ffff:a9fe:a9fe'),
    v6('::ffff:7f00:1'),
    v6('::ffff:127.0.0.1'),
    v6(`::ffff:${priv10}`),
    v6(`::ffff:${priv192}`),
    v6(`::${metaIp}`),
    v6(`64:ff9b::${metaIp}`),
    v6('2002:a9fe:a9fe::1'),
    v6('2001:0::1'),
    'http://metadata.google.internal/',
    'http://METADATA.GOOGLE.INTERNAL./',
    'http://metadata.goog/',
    'http://instance-data/',
    'http://sub.instance-data/',
    `http://${['box', 'local'].join('.')}/`,
    `http://${['svc', 'internal'].join('.')}/`,
    'http://example.com../',
  ];
  for (const url of allowed) assert.ok(parseUrl(url), `expected allowed: ${url}`);
  for (const url of blocked) assert.equal(parseUrl(url), null, `expected blocked: ${url}`);
  for (const url of [`http://${metaIp}/latest/meta-data/`, v6('::ffff:a9fe:a9fe'), 'http://metadata.google.internal/', 'http://user@127.0.0.1/']) {
    const res = await gateInspectWebgpuScene({ url }, { cdpEndpoint: 'http://127.0.0.1:1' });
    assert.equal(res.pass, false);
    assert.ok(res.failures.includes('INVALID_URL'), `${url}: ${JSON.stringify(res.failures)}`);
  }
  console.log(`# p2_1a_ssrf_denominator positive=${allowed.length} negative=${blocked.length}`);
});

test('BE-PR334-P2-1b: --no-sandbox is gated to container environments and respects explicit overrides', async () => {
  const noFiles = () => false;
  const noRead = () => { throw new Error('ENOENT'); };
  const matrix = [
    ['linux plain host', { platform: 'linux', env: {}, fileExists: noFiles, readFile: noRead }, false],
    ['linux /.dockerenv', { platform: 'linux', env: {}, fileExists: p => p === '/.dockerenv', readFile: noRead }, true],
    ['linux /run/.containerenv', { platform: 'linux', env: {}, fileExists: p => p === '/run/.containerenv', readFile: noRead }, true],
    ['linux cgroup docker', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '12:pids:/docker/abc\n' : '') }, true],
    ['linux cgroup containerd', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '0::/system.slice/containerd-shim\n' : '') }, true],
    ['linux cgroup kubepods', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '0::/kubepods/burstable\n' : '') }, true],
    ['linux cgroup lxc', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '0::/lxc/c1\n' : '') }, true],
    ['linux cgroup podman', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '0::/libpod-podman\n' : '') }, true],
    ['linux cgroup host slice', { platform: 'linux', env: {}, fileExists: noFiles, readFile: p => (p === '/proc/1/cgroup' ? '0::/user.slice/session-1.scope\n' : '') }, false],
    ['linux GHA userns disabled', { platform: 'linux', env: { GITHUB_ACTIONS: 'true' }, fileExists: p => p === '/proc/sys/kernel/unprivileged_userns_clone', readFile: () => '0\n' }, true],
    ['linux GHA apparmor restrict', { platform: 'linux', env: { GITHUB_ACTIONS: 'true' }, fileExists: p => p === '/proc/sys/kernel/apparmor_restrict_unprivileged_userns', readFile: () => '1\n' }, true],
    ['linux GHA sandbox available', { platform: 'linux', env: { GITHUB_ACTIONS: 'true' }, fileExists: p => p === '/proc/sys/kernel/unprivileged_userns_clone', readFile: () => '1\n' }, false],
    ['linux container override=0', { platform: 'linux', env: { BEIMING_CHROMIUM_NO_SANDBOX: '0' }, fileExists: p => p === '/.dockerenv', readFile: noRead }, false],
    ['linux host override=1', { platform: 'linux', env: { BEIMING_CHROMIUM_NO_SANDBOX: '1' }, fileExists: noFiles, readFile: noRead }, true],
    ['darwin default ignores dockerenv', { platform: 'darwin', env: {}, fileExists: () => true, readFile: () => 'docker' }, false],
    ['win32 default ignores dockerenv', { platform: 'win32', env: {}, fileExists: () => true, readFile: () => 'docker' }, false],
    ['darwin override=1', { platform: 'darwin', env: { BEIMING_CHROMIUM_NO_SANDBOX: '1' }, fileExists: noFiles, readFile: noRead }, true],
    ['win32 override=1', { platform: 'win32', env: { BEIMING_CHROMIUM_NO_SANDBOX: '1' }, fileExists: noFiles, readFile: noRead }, true],
    ['win32 override=0', { platform: 'win32', env: { BEIMING_CHROMIUM_NO_SANDBOX: '0' }, fileExists: () => true, readFile: noRead }, false],
  ];
  for (const [label, opts, expected] of matrix) {
    assert.equal(shouldUseNoSandbox(opts), expected, label);
  }

  // Verify spawnChromium actually omits/includes --no-sandbox based on shouldUseNoSandbox.
  const cdp = await createMockCdpServer();
  const capturedArgs = [];
  const stubScript = path.join(tmpRoot, 'p2-1b-chrome-stub.mjs');
  fs.writeFileSync(
    stubScript,
    `process.stderr.write('DevTools listening on ws://127.0.0.1:${cdp.port}/devtools/browser/fake\\n');\nsetInterval(() => {}, 1000);\n`,
  );
  try {
    for (const [label, extraOpts, expectNoSandbox] of [
      ['host', { platform: 'linux', env: {}, fileExists: noFiles, readFile: noRead }, false],
      ['container', { platform: 'linux', env: {}, fileExists: p => p === '/.dockerenv', readFile: noRead }, true],
    ]) {
      capturedArgs.length = 0;
      const res = await gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', timeout_ms: 5000 },
        {
          ...extraOpts,
          chromiumBin: process.execPath,
          spawnFn: (_bin, args, opts) => {
            capturedArgs.push(...args);
            return spawn(process.execPath, [stubScript], opts);
          },
        },
      );
      assert.equal(res.pass, true, `${label}: ${JSON.stringify(res)}`);
      assert.equal(capturedArgs.includes('--no-sandbox'), expectNoSandbox, `${label}: ${JSON.stringify(capturedArgs)}`);
    }
  } finally {
    await cdp.close();
  }
  console.log(`# p2_1b_sandbox_denominator cases=${matrix.length}`);
});

test('BE-PR334-P2-4a: camera_presets are applied single-shot before telemetry polling', async () => {
  const setCameraCalls = [];
  let telemetryCalls = 0;
  let throwOnSetCamera = false;
  const sockets = new Set();
  let port = 0;
  const sandbox = {
    document: { readyState: 'complete' },
    __beimingGate: {
      async setCamera(preset) {
        if (throwOnSetCamera) throw new Error('camera boom');
        setCameraCalls.push(typeof preset === 'string' ? preset : preset.name);
      },
      async getTelemetry() {
        telemetryCalls++;
        return telemetryCalls < 3 ? null : { ...BASE_TELEMETRY };
      },
    },
  };
  const ctx = vm.createContext(sandbox);
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/mock-cam` }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let acc = Buffer.alloc(0);
    socket.on('data', chunk => {
      acc = Buffer.concat([acc, chunk]);
      while (acc.length >= 2) {
        const opcode = acc[0] & 0x0f;
        const masked = (acc[1] & 0x80) !== 0;
        let len = acc[1] & 0x7f, off = 2;
        if (len === 126) { if (acc.length < 4) return; len = acc.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (acc.length < 10) return; len = Number(acc.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (acc.length < off + maskLen + len) return;
        const mask = masked ? acc.subarray(off, off + 4) : null;
        const body = Buffer.from(acc.subarray(off + maskLen, off + maskLen + len));
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        acc = acc.subarray(off + maskLen + len);
        if (opcode === 0x8) { socket.end(); return; }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(body.toString('utf8'));
        if (msg.method === 'Runtime.evaluate') {
          Promise.resolve().then(() => vm.runInContext(msg.params.expression, ctx)).then(
            value => sendWsText(socket, { id: msg.id, result: { result: { type: 'object', value } } }),
            err => sendWsText(socket, { id: msg.id, result: { exceptionDetails: { text: err.message } } }),
          );
          return;
        }
        sendWsText(socket, { id: msg.id, result: msg.method === 'Page.navigate' ? { frameId: 'f1' } : {} });
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  try {
    const presets = ['hero', { name: 'closeup', position: [0, 1, 2], target: [0, 0, 0], fov_deg: 45 }];
    const okRes = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', camera_presets: presets, timeout_ms: 5000 },
      { cdpEndpoint: `http://127.0.0.1:${port}` },
    );
    assert.equal(okRes.pass, true, JSON.stringify(okRes));
    assert.equal(telemetryCalls, 3);
    assert.deepEqual(setCameraCalls, ['hero', 'closeup']);

    // Fail-closed: setCamera exception aborts before polling starts.
    telemetryCalls = 0;
    setCameraCalls.length = 0;
    throwOnSetCamera = true;
    const errRes = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', camera_presets: presets, timeout_ms: 5000 },
      { cdpEndpoint: `http://127.0.0.1:${port}` },
    );
    assert.equal(errRes.pass, false);
    assert.ok(errRes.failures.includes('WEBGPU_CONSOLE_ERROR'), JSON.stringify(errRes.failures));
    assert.equal(telemetryCalls, 0);
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('BE-PR334-P2-4b: non-Linux POSIX ps.error and ps.status !== 0 fail closed via re-probe', async () => {
  // 1. ps spawn error while probe(-pgid, 0) stays alive -> fail closed & escalate to SIGKILL.
  const errSignals = [];
  const errReaped = await stopTree(
    { pid: 43230, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) { if (sig !== 0) errSignals.push([pid, sig]); },
      spawnSyncFn() { return { error: new Error('ENOENT'), status: null }; },
    },
  );
  assert.equal(errReaped, false);
  assert.deepEqual(errSignals, [[-43230, 'SIGTERM'], [-43230, 'SIGKILL']]);

  // 2. ps non-zero status while probe(-pgid, 0) stays alive -> fail closed & escalate to SIGKILL.
  const statusSignals = [];
  const statusReaped = await stopTree(
    { pid: 43231, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(pid, sig) { if (sig !== 0) statusSignals.push([pid, sig]); },
      spawnSyncFn() { return { status: 1, stdout: '' }; },
    },
  );
  assert.equal(statusReaped, false);
  assert.deepEqual(statusSignals, [[-43231, 'SIGTERM'], [-43231, 'SIGKILL']]);

  // 3. ps error with EPERM probe -> fail closed.
  const epermReaped = await stopTree(
    { pid: 43232, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(_pid, sig) { if (sig === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
      spawnSyncFn() { return { error: new Error('EAGAIN'), status: null }; },
    },
  );
  assert.equal(epermReaped, false);

  // 4. Control: ps error followed by ESRCH on re-probe confirms group exited.
  let probes = 0;
  const esrchReaped = await stopTree(
    { pid: 43233, exitCode: 0, kill() {} },
    { done: true },
    {
      platform: 'darwin',
      graceMs: 25,
      killFn(_pid, sig) {
        if (sig === 0) { probes++; if (probes >= 2) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); }
      },
      spawnSyncFn() { return { error: new Error('ENOENT'), status: null }; },
    },
  );
  assert.equal(esrchReaped, true);
  assert.equal(probes, 2);
});

test('R2-P1-1: async __beimingGate hook readiness applies camera_presets once and fails closed when unmounted or throwing', async () => {
  const presets = ['hero', { name: 'closeup', position: [0, 1, 2], target: [0, 0, 0], fov_deg: 45 }];
  const runScenario = async ({ mountOnPoll, throwOnSetCamera = false, timeoutMs = 5000 }) => {
    const setCameraCalls = [];
    let telemetryCalls = 0;
    let evalCount = 0;
    const sockets = new Set();
    let port = 0;
    const sandbox = {
      document: { readyState: 'complete' },
      __BEIMING_GATE_TELEMETRY__: { ...BASE_TELEMETRY },
    };
    const ctx = vm.createContext(sandbox);
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/r2-p1-1` }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}${WS_GUID}`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      let acc = Buffer.alloc(0);
      socket.on('data', chunk => {
        acc = Buffer.concat([acc, chunk]);
        while (acc.length >= 2) {
          const opcode = acc[0] & 0x0f;
          const masked = (acc[1] & 0x80) !== 0;
          let len = acc[1] & 0x7f, off = 2;
          if (len === 126) { if (acc.length < 4) return; len = acc.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (acc.length < 10) return; len = Number(acc.readBigUInt64BE(2)); off = 10; }
          const maskLen = masked ? 4 : 0;
          if (acc.length < off + maskLen + len) return;
          const mask = masked ? acc.subarray(off, off + 4) : null;
          const body = Buffer.from(acc.subarray(off + maskLen, off + maskLen + len));
          if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
          acc = acc.subarray(off + maskLen + len);
          if (opcode === 0x8) { socket.end(); return; }
          if (opcode !== 0x1) continue;
          const msg = JSON.parse(body.toString('utf8'));
          if (msg.method === 'Runtime.evaluate') {
            evalCount++;
            if (mountOnPoll !== null && evalCount === mountOnPoll) {
              sandbox.__beimingGate = {
                async setCamera(preset) {
                  if (throwOnSetCamera) throw new Error('async camera boom');
                  setCameraCalls.push(typeof preset === 'string' ? preset : preset.name);
                },
                async getTelemetry() {
                  telemetryCalls++;
                  return telemetryCalls < 2 ? null : { ...BASE_TELEMETRY };
                },
              };
            }
            Promise.resolve().then(() => vm.runInContext(msg.params.expression, ctx)).then(
              value => sendWsText(socket, { id: msg.id, result: { result: { type: 'object', value } } }),
              err => sendWsText(socket, { id: msg.id, result: { exceptionDetails: { text: err.message } } }),
            );
            return;
          }
          sendWsText(socket, { id: msg.id, result: msg.method === 'Page.navigate' ? { frameId: 'f1' } : {} });
        }
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    try {
      const res = await gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/scene.html', camera_presets: presets, timeout_ms: timeoutMs },
        { cdpEndpoint: `http://127.0.0.1:${port}` },
      );
      return { res, setCameraCalls, telemetryCalls, evalCount };
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  };

  // 1. Async mount on poll #3: ignores pre-existing default telemetry on polls #1-#2, applies each preset once, then polls telemetry.
  const mounted = await runScenario({ mountOnPoll: 3 });
  assert.equal(mounted.res.pass, true, JSON.stringify(mounted.res));
  assert.deepEqual(mounted.setCameraCalls, ['hero', 'closeup']);
  assert.equal(mounted.telemetryCalls, 2);
  assert.ok(mounted.evalCount >= 4);

  // 2. Never mounted before timeout: MUST fail closed even though default __BEIMING_GATE_TELEMETRY__ is valid.
  const unmounted = await runScenario({ mountOnPoll: null, timeoutMs: 1000 });
  assert.equal(unmounted.res.pass, false, JSON.stringify(unmounted.res));
  assert.ok(unmounted.res.failures.includes('MISSING_TELEMETRY'), JSON.stringify(unmounted.res.failures));
  assert.ok(unmounted.res.console_webgpu_errors.includes('CAMERA_PRESETS_NOT_APPLIED'), JSON.stringify(unmounted.res.console_webgpu_errors));
  assert.deepEqual(unmounted.setCameraCalls, []);

  // 3. Async mount succeeds on poll #3, then setCamera throws -> fail closed without reading telemetry.
  const failedCam = await runScenario({ mountOnPoll: 3, throwOnSetCamera: true });
  assert.equal(failedCam.res.pass, false, JSON.stringify(failedCam.res));
  assert.ok(failedCam.res.failures.includes('WEBGPU_CONSOLE_ERROR'), JSON.stringify(failedCam.res.failures));
  assert.equal(failedCam.telemetryCalls, 0);
  console.log('# r2_p1_1_async_hook_denominator cases=3');
});
