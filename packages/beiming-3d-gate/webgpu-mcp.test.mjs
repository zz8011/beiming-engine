// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Slice 1B tests: pure-Node Chromium CDP WebGPU gate, MCP stdio server (Content-Length & NDJSON),
// local mock HTTP + RFC 6455 WebSocket CDP end-to-end, real subprocess cleanup, and 7 negative classes.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCHEMA_PATH,
  gateInspectWebgpuScene,
  startGateMcpStdio,
} from './index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.join(HERE, 'mcp-server.mjs');
const SCHEMA = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
const RESULT_KEYS = Object.keys(SCHEMA.$defs.gateResult.properties).sort();
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FULL_TELEMETRY = Object.freeze({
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
let posCount = 0;
let negCount = 0;
const negClasses = new Set();

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bm-3d-s1b-'));
});

test.after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log(`# s1b_sample_denominator positive=${posCount} negative=${negCount} negative_classes=${negClasses.size}/7`);
});

function assertCompactSchema(res) {
  const json = JSON.stringify(res);
  assert.ok(json.length <= 1200, `gateResult exceeded 1200 chars: ${json.length}`);
  assert.deepEqual(Object.keys(res).sort(), RESULT_KEYS);
  assert.equal(typeof res.pass, 'boolean');
  assert.equal(typeof res.profile, 'string');
  for (const k of ['triangles', 'draw_calls', 'non_manifold_edges']) {
    assert.ok(Number.isInteger(res[k]) && res[k] >= 0, `${k}=${res[k]}`);
  }
  for (const k of ['vram_mb', 'glb_gzip_mb']) {
    assert.ok(typeof res[k] === 'number' && Number.isFinite(res[k]) && res[k] >= 0, `${k}=${res[k]}`);
  }
  assert.ok(res.flipped_normals_pct >= 0 && res.flipped_normals_pct <= 100);
  for (const k of ['z_fighting_pairs', 'missing_pbr_channels', 'console_webgpu_errors', 'failures']) {
    assert.ok(Array.isArray(res[k]) && res[k].length <= 6, `${k} list out of bounds`);
    for (const s of res[k]) assert.ok(typeof s === 'string' && s.length <= 48, `${k} item invalid: ${s}`);
  }
  for (const k of ['frame_p95_ms', 'ground_contact_err_mm']) {
    assert.ok(res[k] === null || (typeof res[k] === 'number' && Number.isFinite(res[k]) && res[k] >= 0));
  }
}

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
  const calls = [];
  const sockets = new Set();
  let evalCount = 0;
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/mock-1` }]));
      return;
    }
    res.writeHead(404); res.end();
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
        calls.push(msg);
        if (behavior.hangEvaluate && msg.method === 'Runtime.evaluate') return;
        if (behavior.closeOnNavigate && msg.method === 'Page.navigate') { socket.destroy(); return; }
        if (behavior.cdpErrorMethod === msg.method) {
          sendWsText(socket, { id: msg.id, error: { code: -32000, message: 'mock failure' } });
          return;
        }
        if (msg.method === 'Page.navigate') {
          if (behavior.consoleError) {
            sendWsText(socket, { method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ value: behavior.consoleError }] } });
          }
          if (behavior.runtimeException) {
            sendWsText(socket, { method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: behavior.runtimeException } } });
          }
          if (behavior.logError) {
            sendWsText(socket, { method: 'Log.entryAdded', params: { entry: { level: 'error', text: behavior.logError } } });
          }
          sendWsText(socket, { id: msg.id, result: behavior.navErrorText ? { errorText: behavior.navErrorText } : { frameId: 'f1' } });
          return;
        }
        if (msg.method === 'Runtime.evaluate') {
          evalCount++;
          if (behavior.evalException) {
            sendWsText(socket, { id: msg.id, result: { exceptionDetails: { text: behavior.evalException } } });
            return;
          }
          const delayed = behavior.delayedTelemetry;
          const telemetry = delayed
            ? (evalCount <= delayed.afterPolls ? null : delayed.telemetry)
            : (behavior.telemetry === undefined ? { ...FULL_TELEMETRY } : behavior.telemetry);
          const value = { ready: 'complete', telemetry };
          sendWsText(socket, { id: msg.id, result: { result: { type: 'object', value } } });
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
    wsEndpoint: `ws://127.0.0.1:${port}/devtools/page/mock-1`,
    calls,
    getEvalCount: () => evalCount,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

function makeGlbBytes() {
  const pos = new Float32Array([
    -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0.5, -0.5, 1, 0.5,
    0.5, 0, -0.5, -0.5, 0, -0.5, -0.5, 1, -0.5, 0.5, 1, -0.5,
    0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 1, -0.5, 0.5, 1, 0.5,
    -0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 1, 0.5, -0.5, 1, -0.5,
    -0.5, 1, 0.5, 0.5, 1, 0.5, 0.5, 1, -0.5, -0.5, 1, -0.5,
    -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5,
  ]);
  const idx = new Uint16Array(Array.from({ length: 6 }, (_, f) => {
    const b = f * 4;
    return [b, b + 1, b + 2, b, b + 2, b + 3];
  }).flat());
  const posBuf = Buffer.from(pos.buffer);
  const idxBuf = Buffer.from(idx.buffer);
  const binRaw = Buffer.concat([posBuf, idxBuf]);
  const binPad = binRaw.length % 4 ? Buffer.concat([binRaw, Buffer.alloc(4 - (binRaw.length % 4))]) : binRaw;
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    buffers: [{ byteLength: binRaw.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length },
    ],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 1, byteOffset: 0, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.8 } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
  };
  const jRaw = Buffer.from(JSON.stringify(gltf), 'utf8');
  const jPad = jRaw.length % 4 ? Buffer.concat([jRaw, Buffer.alloc(4 - (jRaw.length % 4), 0x20)]) : jRaw;
  const total = 12 + 8 + jPad.length + 8 + binPad.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jPad.length, 12); out.writeUInt32LE(0x4e4f534a, 16); jPad.copy(out, 20);
  const bOff = 20 + jPad.length;
  out.writeUInt32LE(binPad.length, bOff); out.writeUInt32LE(0x004e4942, bOff + 4); binPad.copy(out, bOff + 8);
  return out;
}

function encodeCl(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]);
}

function parseClFrames(buf) {
  const msgs = [];
  let rest = buf;
  while (rest.length > 0) {
    const sep = rest.indexOf('\r\n\r\n');
    if (sep === -1) break;
    const m = /^Content-Length:\s*(\d+)$/im.exec(rest.subarray(0, sep).toString('ascii'));
    if (!m) break;
    const len = Number(m[1]);
    if (rest.length < sep + 4 + len) break;
    msgs.push(JSON.parse(rest.subarray(sep + 4, sep + 4 + len).toString('utf8')));
    rest = rest.subarray(sep + 4 + len);
  }
  return msgs;
}

function runMcpSubprocess(payloadBuf, mode = 'cl') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', c => out.push(c));
    child.stderr.on('data', c => err.push(c));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(out);
      const msgs = mode === 'cl'
        ? parseClFrames(stdout)
        : stdout.toString('utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
      resolve({ code, msgs, stderr: Buffer.concat(err).toString('utf8'), rawStdout: stdout });
    });
    child.stdin.end(payloadBuf);
  });
}

test('positive: mock HTTP+WS CDP handshake, camera presets, telemetry & compact schema', async () => {
  const cdp = await createMockCdpServer();
  try {
    const presets = ['hero', { name: 'closeup', position: [0, 1, 2], target: [0, 0.5, 0], fov_deg: 45 }];
    const res = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', camera_presets: presets, budget_profile: 'web_hero' },
      { cdpEndpoint: cdp.httpEndpoint },
    );
    posCount++;
    assertCompactSchema(res);
    assert.equal(res.pass, true, JSON.stringify(res));
    assert.equal(res.draw_calls, 24);
    assert.equal(res.triangles, 12000);
    assert.deepEqual(res.failures, []);
    const methods = cdp.calls.map(c => c.method);
    assert.deepEqual(methods.slice(0, 5), ['Runtime.enable', 'Log.enable', 'Page.enable', 'Page.navigate', 'Runtime.evaluate']);
    assert.ok(cdp.calls[4].params.expression.includes('closeup'));
  } finally {
    await cdp.close();
  }
});

test('positive: delayed telemetry after document.readyState complete, single timing metric & null ground', async () => {
  const cdpDelayed = await createMockCdpServer({
    delayedTelemetry: { afterPolls: 6, telemetry: { ...FULL_TELEMETRY } },
  });
  try {
    const res = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/scene.html', budget_profile: 'web_hero', timeout_ms: 5000 },
      { cdpEndpoint: cdpDelayed.httpEndpoint },
    );
    posCount++;
    assertCompactSchema(res);
    assert.equal(res.pass, true, JSON.stringify(res));
    assert.ok(cdpDelayed.getEvalCount() >= 7, `expected >=7 polls, got ${cdpDelayed.getEvalCount()}`);
    assert.deepEqual(res.failures, []);
  } finally {
    await cdpDelayed.close();
  }

  const behavior = { telemetry: null };
  const cdp = await createMockCdpServer(behavior);
  try {
    const fpsOnly = { ...FULL_TELEMETRY }; delete fpsOnly.frame_p95_ms;
    const p95Only = { ...FULL_TELEMETRY }; delete p95Only.fps;
    for (const tel of [fpsOnly, p95Only, { ...FULL_TELEMETRY, ground_contact_err_mm: null }]) {
      behavior.telemetry = tel;
      const res = await gateInspectWebgpuScene({ url: 'http://127.0.0.1:8080/' }, { cdpEndpoint: cdp.httpEndpoint });
      posCount++;
      assertCompactSchema(res);
      assert.equal(res.pass, true, JSON.stringify(res));
    }
  } finally {
    await cdp.close();
  }
});

test('negative class 1: missing Chromium binary, missing/omitted/malformed budgeted telemetry fail closed', async () => {
  negClasses.add(1);
  const rNoBin = await gateInspectWebgpuScene(
    { url: 'http://127.0.0.1:8080/' },
    { chromiumBin: path.join(tmpRoot, 'no-such-chromium-bin') },
  );
  negCount++;
  assertCompactSchema(rNoBin);
  assert.equal(rNoBin.pass, false);
  assert.ok(rNoBin.failures.includes('CHROMIUM_UNAVAILABLE'));

  const cdpNull = await createMockCdpServer({ telemetry: null });
  const telBehavior = { telemetry: { draw_calls: -1, fps: 0 } };
  const cdpBadTel = await createMockCdpServer(telBehavior);
  try {
    const rNull = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/', timeout_ms: 1000 },
      { cdpEndpoint: cdpNull.httpEndpoint },
    );
    negCount++;
    assertCompactSchema(rNull);
    assert.equal(rNull.pass, false);
    assert.ok(cdpNull.getEvalCount() >= 1, 'expected at least 1 normal Runtime.evaluate');
    assert.ok(rNull.failures.includes('MISSING_TELEMETRY'), JSON.stringify(rNull.failures));
    assert.ok(!rNull.failures.includes('CDP_TIMEOUT'), JSON.stringify(rNull.failures));

    const omitFields = [
      'triangles', 'vram_mb', 'glb_gzip_mb', 'non_manifold_edges',
      'flipped_normals_pct', 'z_fighting_pairs', 'missing_pbr_channels', 'ground_contact_err_mm',
    ];
    const badCases = [
      { draw_calls: -1, fps: 0 },
      'non-object',
      42,
      [],
      ...omitFields.map(k => { const c = { ...FULL_TELEMETRY }; delete c[k]; return c; }),
      (() => { const c = { ...FULL_TELEMETRY }; delete c.fps; delete c.frame_p95_ms; return c; })(),
      { ...FULL_TELEMETRY, fps: 0 },
      { ...FULL_TELEMETRY, frame_p95_ms: 0 },
      { ...FULL_TELEMETRY, frame_p95_ms: null },
      { ...FULL_TELEMETRY, fps: null },
      { ...FULL_TELEMETRY, draw_calls: 1.5 },
      { ...FULL_TELEMETRY, triangles: -1 },
      { ...FULL_TELEMETRY, triangles: 12.5 },
      { ...FULL_TELEMETRY, vram_mb: -1 },
      { ...FULL_TELEMETRY, vram_mb: '16' },
      { ...FULL_TELEMETRY, glb_gzip_mb: -0.1 },
      { ...FULL_TELEMETRY, glb_gzip_mb: '1.2' },
      { ...FULL_TELEMETRY, non_manifold_edges: -1 },
      { ...FULL_TELEMETRY, non_manifold_edges: 0.5 },
      { ...FULL_TELEMETRY, flipped_normals_pct: -0.1 },
      { ...FULL_TELEMETRY, flipped_normals_pct: 100.1 },
      { ...FULL_TELEMETRY, z_fighting_pairs: [''] },
      { ...FULL_TELEMETRY, z_fighting_pairs: ['   '] },
      { ...FULL_TELEMETRY, z_fighting_pairs: [123] },
      { ...FULL_TELEMETRY, z_fighting_pairs: 'pair' },
      { ...FULL_TELEMETRY, missing_pbr_channels: [''] },
      { ...FULL_TELEMETRY, missing_pbr_channels: [1] },
      { ...FULL_TELEMETRY, missing_pbr_channels: {} },
      { ...FULL_TELEMETRY, ground_contact_err_mm: -0.1 },
      { ...FULL_TELEMETRY, ground_contact_err_mm: '0.4' },
      { ...FULL_TELEMETRY, console_webgpu_errors: 'err' },
      { ...FULL_TELEMETRY, console_webgpu_errors: {} },
      { ...FULL_TELEMETRY, console_webgpu_errors: null },
    ];
    for (const bad of badCases) {
      telBehavior.telemetry = bad;
      const rBad = await gateInspectWebgpuScene(
        { url: 'http://127.0.0.1:8080/' },
        { cdpEndpoint: cdpBadTel.wsEndpoint },
      );
      negCount++;
      assertCompactSchema(rBad);
      assert.equal(rBad.pass, false, `expected fail for ${JSON.stringify(bad)}`);
      assert.ok(rBad.failures.includes('MISSING_TELEMETRY'), `expected MISSING_TELEMETRY for ${JSON.stringify(bad)}, got ${JSON.stringify(rBad.failures)}`);
    }
  } finally {
    await cdpNull.close();
    await cdpBadTel.close();
  }
});

test('negative class 2: CDP timeout kills real subprocess, cleans tmpdir (incl symlink TMPDIR/TEMP/TMP), and flags unconfirmed reap', async () => {
  negClasses.add(2);
  const realTmp = fs.mkdtempSync(path.join(tmpRoot, 'real-tmp-'));
  const linkTmp = path.join(tmpRoot, 'link-tmp');
  fs.symlinkSync(realTmp, linkTmp, process.platform === 'win32' ? 'junction' : 'dir');
  const prevEnv = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };

  const cdpHang = await createMockCdpServer({ hangEvaluate: true });
  try {
    // 2a. Timeout on hung CDP WebSocket evaluate.
    const rHang = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/', timeout_ms: 1000 },
      { cdpEndpoint: cdpHang.httpEndpoint },
    );
    negCount++;
    assertCompactSchema(rHang);
    assert.equal(rHang.pass, false);
    assert.ok(rHang.failures.includes('CDP_TIMEOUT'));

    // 2b. Spawn a real hanging .mjs stub via process.execPath under symlinked TMPDIR/TEMP/TMP; confirm killed & tmpdir cleaned.
    const stubScript = path.join(tmpRoot, 'fake-chrome-stub.mjs');
    const pidFile = path.join(tmpRoot, 'fake-chrome.pid');
    fs.rmSync(pidFile, { force: true });
    fs.writeFileSync(
      stubScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nprocess.stderr.write('DevTools listening on ws://127.0.0.1:${cdpHang.port}/devtools/browser/fake\\n');\nsetInterval(() => {}, 1000);\n`,
    );
    process.env.TMPDIR = linkTmp;
    process.env.TEMP = linkTmp;
    process.env.TMP = linkTmp;
    const rSpawn = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/', timeout_ms: 1000 },
      {
        chromiumBin: process.execPath,
        spawnFn: (_bin, _args, opts) => spawn(process.execPath, [stubScript], opts),
      },
    );
    negCount++;
    assertCompactSchema(rSpawn);
    assert.equal(rSpawn.pass, false);
    assert.ok(rSpawn.failures.includes('CDP_TIMEOUT'), JSON.stringify(rSpawn));
    assert.equal(fs.readdirSync(realTmp).filter(n => n.startsWith('bm-3d-cdp-')).length, 0, 'leftover tmpdir found');
    assert.ok(fs.existsSync(pidFile), 'fake chromium stub did not write pid file');
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.throws(() => process.kill(pid, 0), 'fake chromium process still alive');

    // 2c. Reap unconfirmed path must NOT report pass: true (signals PROCESS_REAP_UNCONFIRMED).
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 99999999,
      stdout: Object.assign(new EventEmitter(), { destroy() {} }),
      stderr: Object.assign(new EventEmitter(), { destroy() {} }),
      kill() {},
    });
    const rUnreaped = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/', timeout_ms: 1000 },
      {
        chromiumBin: process.execPath,
        spawnFn: () => {
          queueMicrotask(() => fakeChild.stderr.emit('data', Buffer.from(`DevTools listening on ws://127.0.0.1:${cdpHang.port}/devtools/browser/x\n`)));
          return fakeChild;
        },
      },
    );
    negCount++;
    assertCompactSchema(rUnreaped);
    assert.equal(rUnreaped.pass, false);
    assert.ok(rUnreaped.console_webgpu_errors.includes('PROCESS_REAP_UNCONFIRMED'), JSON.stringify(rUnreaped));
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await cdpHang.close();
  }
});

test('negative class 3: console/WebGPU errors, exceptions, Log errors, nav errors, and CDP disconnect fail closed', async () => {
  negClasses.add(3);
  const cases = [
    [{ consoleError: 'WebGPU validation error: invalid bind group' }, 'WEBGPU_CONSOLE_ERROR'],
    [{ runtimeException: 'Uncaught ReferenceError: gpu is not defined' }, 'WEBGPU_CONSOLE_ERROR'],
    [{ logError: 'GPU device lost unexpectedly' }, 'WEBGPU_CONSOLE_ERROR'],
    [{ evalException: 'setCamera exploded' }, 'WEBGPU_CONSOLE_ERROR'],
    [{ navErrorText: 'net::ERR_CONNECTION_REFUSED' }, 'CDP_ERROR'],
    [{ closeOnNavigate: true }, 'CDP_ERROR'],
    [{ cdpErrorMethod: 'Page.enable' }, 'CDP_ERROR'],
  ];
  for (const [behavior, expected] of cases) {
    const cdp = await createMockCdpServer(behavior);
    try {
      const res = await gateInspectWebgpuScene({ url: 'http://127.0.0.1:8080/' }, { cdpEndpoint: cdp.httpEndpoint });
      negCount++;
      assertCompactSchema(res);
      assert.equal(res.pass, false, `expected failure for ${JSON.stringify(behavior)}`);
      assert.ok(res.failures.includes(expected), `expected ${expected}, got ${JSON.stringify(res.failures)}`);
    } finally {
      await cdp.close();
    }
  }
});

test('negative class 4: budget violations and invalid URL/presets/thresholds fail closed', async () => {
  negClasses.add(4);
  const cdpOver = await createMockCdpServer({
    telemetry: {
      ...FULL_TELEMETRY,
      fps: 24,
      frame_p95_ms: 41.6,
      draw_calls: 150,
      triangles: 90000,
      vram_mb: 128,
      glb_gzip_mb: 9,
    },
  });
  try {
    const rOver = await gateInspectWebgpuScene(
      { url: 'http://127.0.0.1:8080/', budget_profile: 'web_hero', min_fps: 55, max_draw_calls: 80 },
      { cdpEndpoint: cdpOver.httpEndpoint },
    );
    negCount++;
    assertCompactSchema(rOver);
    assert.equal(rOver.pass, false);
    for (const code of ['FPS_BELOW_BUDGET', 'DRAW_CALLS_EXCEEDED', 'TRIANGLES_EXCEEDED', 'VRAM_EXCEEDED', 'GLB_GZIP_OVER_BUDGET']) {
      assert.ok(rOver.failures.includes(code), `missing ${code}: ${JSON.stringify(rOver.failures)}`);
    }
  } finally {
    await cdpOver.close();
  }

  const badInputs = [
    [{ url: 'file:///etc/passwd' }, 'INVALID_URL'],
    [{ url: 'javascript:alert(1)' }, 'INVALID_URL'],
    [{ url: 'data:text/html,hi' }, 'INVALID_URL'],
    [{ url: 'http://example.com/\nfoo' }, 'INVALID_URL'],
    [{ url: `http://example.com/${'a'.repeat(2050)}` }, 'INVALID_URL'],
    [{ url: 'http://127.0.0.1:8080/', camera_presets: 'bad' }, 'INVALID_CAMERA_PRESETS'],
    [{ url: 'http://127.0.0.1:8080/', camera_presets: [{ name: 'x', position: [0, 1], target: [0, 0, 0] }] }, 'INVALID_CAMERA_PRESETS'],
    [{ url: 'http://127.0.0.1:8080/', camera_presets: [{ name: 'x', position: [0, 1, 2], target: [0, 0, 0], fov_deg: 200 }] }, 'INVALID_CAMERA_PRESETS'],
    [{ url: 'http://127.0.0.1:8080/', min_fps: 0 }, 'INVALID_MIN_FPS'],
    [{ url: 'http://127.0.0.1:8080/', min_fps: -10 }, 'INVALID_MIN_FPS'],
    [{ url: 'http://127.0.0.1:8080/', max_draw_calls: 0 }, 'INVALID_MAX_DRAW_CALLS'],
    [{ url: 'http://127.0.0.1:8080/', timeout_ms: 100 }, 'INVALID_TIMEOUT'],
    [{ url: 'http://127.0.0.1:8080/', timeout_ms: 200000 }, 'INVALID_TIMEOUT'],
    [{ url: 'http://127.0.0.1:8080/', budget_profile: 'nonexistent' }, 'INVALID_PROFILE'],
  ];
  for (const [inp, expected] of badInputs) {
    const res = await gateInspectWebgpuScene(inp, { cdpEndpoint: 'http://127.0.0.1:1' });
    negCount++;
    assertCompactSchema(res);
    assert.equal(res.pass, false);
    assert.ok(res.failures.includes(expected), `${JSON.stringify(inp)} expected ${expected}, got ${JSON.stringify(res.failures)}`);
  }
});

test('negative class 5 + positive MCP stdio subprocess: Content-Length & NDJSON framing, errors, oversized frames', async () => {
  negClasses.add(5);
  const glbPath = path.join(tmpRoot, 'mcp-cube.glb');
  fs.writeFileSync(glbPath, makeGlbBytes());

  const clBatch = Buffer.concat([
    encodeCl({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    encodeCl({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    encodeCl({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    encodeCl({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'gate_inspect_glb', arguments: { path: glbPath, budget_profile: 'web_hero', allowed_root: tmpRoot } } }),
    encodeCl({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'file:///etc/passwd' } } }),
    Buffer.from('Content-Length: 5\r\n\r\n{bad}', 'ascii'),
    encodeCl({ jsonrpc: '2.0', id: 5, method: 'no/such/method' }),
    encodeCl({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } }),
    encodeCl({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'http://127.0.0.1:8080/', timeout_ms: 50 } } }),
    encodeCl({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'gate_inspect_glb', arguments: { path: glbPath, extra_key: true } } }),
    encodeCl({ jsonrpc: '2.0', id: 9, method: 'ping' }),
  ]);
  const rCl = await runMcpSubprocess(clBatch, 'cl');
  assert.equal(rCl.code, 0, rCl.stderr);
  assert.equal(rCl.msgs.length, 10, `expected 10 replies (notification silent), got ${rCl.msgs.length}`);
  assert.equal(rCl.msgs[0].result.serverInfo.name, 'beiming-3d-gate');
  assert.deepEqual(rCl.msgs[1].result.tools.map(t => t.name), ['gate_inspect_glb', 'gate_inspect_webgpu_scene']);
  const glbOut = JSON.parse(rCl.msgs[2].result.content[0].text);
  posCount++;
  assertCompactSchema(glbOut);
  assert.equal(glbOut.pass, true, JSON.stringify(glbOut));
  assert.equal(rCl.msgs[2].result.isError, false);
  const gpuBad = JSON.parse(rCl.msgs[3].result.content[0].text);
  negCount++;
  assertCompactSchema(gpuBad);
  assert.equal(gpuBad.pass, false);
  assert.ok(gpuBad.failures.includes('INVALID_URL'));
  assert.equal(rCl.msgs[3].result.isError, true);
  assert.equal(rCl.msgs[4].error.code, -32700); negCount++;
  assert.equal(rCl.msgs[5].error.code, -32601); negCount++;
  assert.equal(rCl.msgs[6].error.code, -32602); negCount++;
  assert.equal(rCl.msgs[7].error.code, -32602); negCount++;
  assert.equal(rCl.msgs[8].error.code, -32602); negCount++;
  assert.deepEqual(rCl.msgs[9].result, {}); posCount++;

  // NDJSON framing round-trip over real subprocess stdio.
  const ndjsonBatch = [
    '{not-json',
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize' }),
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'ping' }),
  ].join('\n') + '\n';
  const rNd = await runMcpSubprocess(Buffer.from(ndjsonBatch, 'utf8'), 'ndjson');
  assert.equal(rNd.code, 0, rNd.stderr);
  assert.equal(rNd.msgs.length, 4);
  assert.equal(rNd.msgs[0].error.code, -32700); negCount++;
  assert.equal(rNd.msgs[2].result.tools.length, 2); posCount++;
  assert.deepEqual(rNd.msgs[3].result, {});

  // Bounded buffer oversized frame rejection (both Content-Length & NDJSON) keeps server alive.
  const inp = new PassThrough(), out = new PassThrough();
  const chunks = [];
  out.on('data', c => chunks.push(c));
  const done = startGateMcpStdio({ input: inp, output: out, maxFrameBytes: 256 });
  inp.write(Buffer.from(`Content-Length: 512\r\n\r\n${'x'.repeat(512)}`, 'ascii'));
  inp.write(Buffer.from(`${'y'.repeat(300)}\n`, 'ascii'));
  inp.write(Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })}\n`, 'ascii'));
  inp.end();
  await done;
  const outText = Buffer.concat(chunks).toString('utf8');
  assert.match(outText, /-32600/);
  assert.match(outText, /Frame too large/);
  assert.match(outText, /"id":99,"result":\{\}/);
  negCount += 2;
});

test('negative classes 6 & 7: compactGateResult bounds and WebGPU error list saturation stay <= 1200 chars', async () => {
  negClasses.add(6);
  negClasses.add(7);
  const cdpFlood = await createMockCdpServer({
    telemetry: {
      ...FULL_TELEMETRY,
      fps: 10,
      draw_calls: 999,
      triangles: 999999,
      vram_mb: 512,
      z_fighting_pairs: Array.from({ length: 20 }, (_, i) => `mesh${i}_prim0_vs_mesh${i + 1}_prim0_${'x'.repeat(40)}`),
      missing_pbr_channels: Array.from({ length: 20 }, (_, i) => `mat${i}:baseColorTexture_${'y'.repeat(40)}`),
      console_webgpu_errors: Array.from({ length: 20 }, (_, i) => `WebGPU validation error #${i}: ${'z'.repeat(80)}`),
    },
  });
  try {
    const res = await gateInspectWebgpuScene({ url: 'http://127.0.0.1:8080/' }, { cdpEndpoint: cdpFlood.httpEndpoint });
    negCount++;
    assertCompactSchema(res);
    assert.equal(res.pass, false);
    assert.equal(res.failures.length, 6);
    assert.equal(res.failures[5], '...(+2)');
    assert.ok(res.failures.includes('DRAW_CALLS_EXCEEDED'));
    assert.ok(res.failures.includes('FPS_BELOW_BUDGET'));
    assert.ok(res.failures.includes('MISSING_PBR_CHANNELS'));
    assert.equal(res.z_fighting_pairs.length, 6);
    assert.equal(res.missing_pbr_channels.length, 6);
    assert.equal(res.console_webgpu_errors.length, 6);
  } finally {
    await cdpFlood.close();
  }
});
