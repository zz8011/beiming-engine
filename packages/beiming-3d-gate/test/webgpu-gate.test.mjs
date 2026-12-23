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
import { gateInspectWebgpuScene, stopTree } from '../webgpu-gate.mjs';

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

test.after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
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
  fs.rmSync(pidFile, { force: true });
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

test('P1-3: POSIX stopTree reaps orphan grandchildren in -pgid even after leader early exit and SIGTERM ignore', async () => {
  if (process.platform === 'win32') {
    assert.equal(await stopTree({ pid: null }, { done: true }), true);
    return;
  }

  async function runOrphanCase(ignoreSigterm) {
    const gcPidFile = path.join(tmpRoot, `gc-${ignoreSigterm ? 'sigkill' : 'sigterm'}.pid`);
    fs.rmSync(gcPidFile, { force: true });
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
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (exited.done && fs.existsSync(gcPidFile)) {
          const raw = fs.readFileSync(gcPidFile, 'utf8').trim();
          if (/^\d+$/.test(raw)) { gcPid = Number(raw); break; }
        }
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(exited.done, true, 'detached leader did not exit early as expected');
      assert.ok(Number.isInteger(gcPid) && gcPid > 1, 'grandchild did not report its PID');

      // Confirm grandchild is alive as an orphan in leader's process group before stopTree.
      assert.doesNotThrow(() => process.kill(gcPid, 0), 'grandchild exited prematurely before stopTree');

      const reaped = await stopTree(leader, exited);
      assert.equal(reaped, true, 'stopTree did not confirm process group reap');
      assert.throws(
        () => process.kill(gcPid, 0),
        err => err?.code === 'ESRCH',
        `orphan grandchild PID ${gcPid} still alive after stopTree`,
      );
      assert.throws(
        () => process.kill(-leader.pid, 0),
        err => err?.code === 'ESRCH',
        `process group -${leader.pid} still alive after stopTree`,
      );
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
