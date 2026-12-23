// @beiming/lookdev-loop Slice 2B 单元测试：零 Playwright CDP + 隔离外部驱动 + MCP stdio + S2A P2 收口（MIT，零依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  captureExternalProcessDriver,
  captureWebgpuUrlCdp,
  composeContactSheet,
  computeSsim,
  decodePng,
  DEFAULT_CHANNELS,
  encodePng,
  evaluateLookdevGate,
  MAX_PATH_OR_URL_LEN,
  resolveSafeWorkspacePath,
  runLookdevCapture,
  validateCaptureRequest,
} from './index.mjs';
import { buildChromiumLaunchArgs, buildExternalDriverArgs, buildSafeChildEnv, classifyPausedRequestUrl } from './drivers.mjs';
import { startLookdevMcpStdio, SUPPORTED_PROTOCOL_VERSIONS } from './mcp-server.mjs';
import { SLOT_HEIGHT, SLOT_WIDTH } from './contact-sheet.mjs';

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_PATH = path.join(PKG_DIR, 'mcp-server.mjs');
const INDEX_URL = new URL('./index.mjs', import.meta.url).href;
const NAME_FILTERED = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const POS_SAMPLES = [
  'POS-CDP-MOCK', 'POS-CDP-DISCOVERY-NORMALIZE', 'POS-CHROMIUM-ROOT-SANDBOX',
  'POS-EXT-BOB', 'POS-EXT-BLENDER', 'POS-MCP-NDJSON', 'POS-MCP-CONTENT-LENGTH',
  'POS-S2A-P2-CLOSURE', 'POS-SYMLINKED-TMPDIR-5X', 'POS-P1-2-WORKSPACE-ROOT-ISOLATION', 'POS-P1-5-SAFE-CHILD-ENV',
  'POS-HEATMAP-ONLY-AUTO-BEAUTY', 'POS-CDP-CHANNEL-ISOLATION', 'POS-CDP-CHROMIUM-STDERR-PAGE-TARGET',
  'POS-DEVTOOLS-LOOPBACK-DECOUPLED-FROM-PAGE-HOSTS',
  'POS-FETCH-PAUSED-ALLOWS-BLOB-DATA-ABOUT-BLANK',
  'POS-FETCH-PAUSED-ALLOWS-CONFIGURED-HTTP-HOST',
];
const NEG_SAMPLES = [
  'NEG-DRV-1-UNAVAILABLE-AND-MISSING-CHANNEL',
  'NEG-DRV-2-TIMEOUT-KILL',
  'NEG-DRV-3-EXIT-AND-CORRUPT-PNG',
  'NEG-DRV-4-PROTOCOL-LEN-WIN-SYMLINK',
  'NEG-DRV-5-STALE-OUTPUT-CLEANUP',
  'NEG-DRV-6-MCP-STDIO-ERRORS',
  'NEG-DRV-7-GATE-BOUNDS-AND-CHANNEL-FILTER',
  'NEG-CDP-NO-PAGE-TARGET',
  'NEG-CDP-READINESS-TIMEOUT',
  'NEG-MCP-UNKNOWN-PROTOCOL-VERSION',
  'NEG-P1-1-CDP-NAV-HTTP-EVAL',
  'NEG-P1-3-SSRF-AND-DISCOVERY-BOUNDS',
  'NEG-P1-4-MCP-FRAMING-HARDENING',
  'NEG-MCP-NDJSON-SIZE-CAP',
  'NEG-CDP-FETCH-SSRF-PREFLIGHT',
  'NEG-CDP-RUNTIME-ERRORS-FAIL-CLOSED',
  'NEG-CDP-DISCOVERY-REDIRECT',
  'NEG-CDP-BROWSER-WS-AND-BAD-TARGET',
  'NEG-DEVTOOLS-LOOPBACK-NON-LOOPBACK-REJECTED',
  'NEG-FETCH-PAUSED-BLOCKS-DANGEROUS-SCHEMES-AND-BAD-HTTP',
];
const posSeen = new Set();
const negSeen = new Set();

test.after(() => {
  console.log(`# lookdev_s2b_samples positive=${posSeen.size}/${POS_SAMPLES.length} negative=${negSeen.size}/${NEG_SAMPLES.length}${NAME_FILTERED ? ' (name-filtered)' : ''}`);
  if (!NAME_FILTERED) {
    assert.deepEqual(POS_SAMPLES.filter((id) => !posSeen.has(id)), []);
    assert.deepEqual(NEG_SAMPLES.filter((id) => !negSeen.has(id)), []);
  }
});

function makeSolidFrame(w, h, r, g, b, a = 255) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h * 4; i += 4) { rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a; }
  return { width: w, height: h, rgba };
}
function makeSceneFrame(w = 64, h = 36, shift = 0) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const hero = x >= w * 0.25 + shift && x < w * 0.75 + shift && y >= h * 0.25 && y < h * 0.75;
    rgba[i] = hero ? 185 : 52; rgba[i + 1] = hero ? 120 : 62; rgba[i + 2] = hero ? 85 : 78; rgba[i + 3] = 255;
  }
  return { width: w, height: h, rgba };
}
function pngBuf(frame) { return encodePng(frame.width, frame.height, frame.rgba); }
function makeTmpDir(prefix = 'beiming-lookdev-s2b-') { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

async function withTmpCwd(fn) {
  const realTmp = fs.realpathSync(makeTmpDir());
  const prev = process.cwd();
  process.chdir(realTmp);
  try { return await fn(realTmp); } finally { process.chdir(prev); fs.rmSync(realTmp, { recursive: true, force: true }); }
}

function writeStubScript(dir, name, jsBody) {
  const file = path.join(dir, name.endsWith('.cjs') ? name : `${name}.cjs`);
  fs.writeFileSync(file, `${jsBody}\n`);
  return file;
}
function nodeStubArgs(stubFile) {
  return ({ sourceAbs, request, outDir }) => [stubFile, ...buildExternalDriverArgs(request, sourceAbs, outDir)];
}
function makeMcpLauncher(dir, stubFile) {
  const launcher = path.join(dir, 'mcp-launcher.mjs');
  fs.writeFileSync(launcher, `import { createDefaultDrivers, startLookdevMcpStdio } from ${JSON.stringify(INDEX_URL)};
import { buildExternalDriverArgs } from ${JSON.stringify(new URL('./drivers.mjs', import.meta.url).href)};
startLookdevMcpStdio({ drivers: createDefaultDrivers({ bobBin: process.execPath, bobArgsBuilder: ({ sourceAbs, request, outDir }) => [${JSON.stringify(stubFile)}, ...buildExternalDriverArgs(request, sourceAbs, outDir)] }) });
`);
  return launcher;
}
function collectSchemaRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.$ref === 'string') out.push(node.$ref);
  for (const v of Array.isArray(node) ? node : Object.values(node)) collectSchemaRefs(v, out);
  return out;
}

function makeStandardStubScript() {
  const b64 = {
    beauty: pngBuf(makeSceneFrame(64, 36, 0)).toString('base64'),
    normal: pngBuf(makeSolidFrame(64, 36, 128, 128, 255)).toString('base64'),
    depth: pngBuf(makeSolidFrame(64, 36, 96, 96, 96)).toString('base64'),
    wireframe: pngBuf(makeSolidFrame(64, 36, 40, 175, 110)).toString('base64'),
  };
  return `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out-dir');
const chIdx = args.indexOf('--channels');
const rigIdx = args.indexOf('--camera-rig');
if (outIdx < 0 || chIdx < 0 || rigIdx < 0) { console.error('missing args: ' + JSON.stringify(args)); process.exit(2); }
const outDir = args[outIdx + 1];
const channels = args[chIdx + 1].split(',');
const data = ${JSON.stringify(b64)};
fs.writeFileSync(path.join(outDir, 'argv.json'), JSON.stringify(args));
for (const ch of channels) {
  if (ch === 'luminance_heatmap') continue;
  if (data[ch]) fs.writeFileSync(path.join(outDir, ch + '.png'), Buffer.from(data[ch], 'base64'));
}
`;
}

// 纯 Node RFC 6455 Mock CDP HTTP+WebSocket 服务端，零外部依赖。
function startMockCdpServer({ channelPngs = null, emptyScreenshot = false, corruptScreenshot = false, noPageTargets = false, hangLoad = false, hangReady = false, loadDelayMs = 15, httpStatus = 200, navErrorText = null, redirectTo = null, evalException = false, evalValue = true, omitDocStatus = false, bigDiscoveryBytes = 0, customWsUrl = null, pausedRequests = null, finalHref = undefined, locException = false, runtimeEvents = null } = {}) {
  const navigated = [], methods = [], wsPaths = [], events = [], fetchActions = [], fetchEnableParams = [];
  const defaults = channelPngs ?? {
    beauty: pngBuf(makeSceneFrame(64, 36, 0)).toString('base64'),
    normal: pngBuf(makeSolidFrame(64, 36, 128, 128, 255)).toString('base64'),
    depth: pngBuf(makeSolidFrame(64, 36, 90, 90, 90)).toString('base64'),
    wireframe: pngBuf(makeSolidFrame(64, 36, 30, 190, 100)).toString('base64'),
  };
  let lastChannel = 'beauty', lastNavUrl = 'http://127.0.0.1:4173/', navCount = 0;

  const encodeWsText = (str) => {
    const payload = Buffer.from(str, 'utf8');
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    if (payload.length < 65536) {
      const h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(payload.length, 2);
      return Buffer.concat([h, payload]);
    }
    const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(payload.length), 2);
    return Buffer.concat([h, payload]);
  };
  const decodeWsFrames = (buf) => {
    const msgs = [];
    let off = 0;
    while (off + 2 <= buf.length) {
      const op = buf[off] & 0x0f;
      const masked = (buf[off + 1] & 0x80) !== 0;
      let len = buf[off + 1] & 0x7f;
      let pos = off + 2;
      if (len === 126) { if (pos + 2 > buf.length) break; len = buf.readUInt16BE(pos); pos += 2; }
      else if (len === 127) { if (pos + 8 > buf.length) break; len = Number(buf.readBigUInt64BE(pos)); pos += 8; }
      const maskLen = masked ? 4 : 0;
      if (pos + maskLen + len > buf.length) break;
      const mask = masked ? buf.subarray(pos, pos + 4) : null; pos += maskLen;
      const data = Buffer.from(buf.subarray(pos, pos + len));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      off = pos + len;
      msgs.push({ op, text: data.toString('utf8') });
    }
    return { msgs, rest: buf.subarray(off) };
  };

  let port = 0, discoveryHits = 0;
  const sockets = new Set();
  const timers = new Set();
  const sendJson = (socket, obj) => { if (!socket.destroyed) socket.write(encodeWsText(JSON.stringify(obj))); };
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      discoveryHits += 1;
      if (bigDiscoveryBytes > 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`[{"type":"page","webSocketDebuggerUrl":"ws://127.0.0.1:${port}/devtools/page/1","pad":"${'x'.repeat(bigDiscoveryBytes)}"}]`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      const wsTarget = customWsUrl ?? `ws://127.0.0.1:${port}/devtools/page/1`;
      const list = noPageTargets
        ? [{ type: 'background_page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/bg` }]
        : [{ type: 'page', webSocketDebuggerUrl: wsTarget }];
      res.end(JSON.stringify(list));
      return;
    }
    res.writeHead(404); res.end();
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket); wsPaths.push(req.url);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const { msgs, rest } = decodeWsFrames(acc); acc = rest;
      for (const m of msgs) {
        if (m.op === 0x08) { socket.end(); return; }
        if (m.op !== 0x01) continue;
        const msg = JSON.parse(m.text);
        methods.push(msg.method);
        if (msg.method === 'Fetch.enable') {
          fetchEnableParams.push(msg.params ?? {});
          sendJson(socket, { id: msg.id, result: {} });
        } else if (msg.method === 'Fetch.continueRequest' || msg.method === 'Fetch.failRequest') {
          fetchActions.push({ method: msg.method, ...(msg.params ?? {}) });
          sendJson(socket, { id: msg.id, result: {} });
        } else if (msg.method === 'Page.navigate') {
          const curNavIdx = navCount++;
          navigated.push(msg.params.url);
          lastNavUrl = msg.params.url;
          const u = new URL(msg.params.url);
          lastChannel = u.searchParams.get('lookdev_channel') ?? 'beauty';
          const paused = typeof pausedRequests === 'function' ? pausedRequests(msg.params.url, lastChannel, curNavIdx) : pausedRequests;
          if (Array.isArray(paused)) {
            for (const req of paused) sendJson(socket, { method: 'Fetch.requestPaused', params: { requestId: req.requestId, resourceType: req.resourceType ?? 'Document', request: { url: req.url } } });
          }
          sendJson(socket, { id: msg.id, result: navErrorText ? { frameId: '1', errorText: navErrorText } : { frameId: '1' } });
          if (redirectTo) sendJson(socket, { method: 'Network.requestWillBeSent', params: { frameId: '1', type: 'Document', redirectResponse: { status: 302 }, request: { url: redirectTo } } });
          const rEvents = typeof runtimeEvents === 'function' ? runtimeEvents(msg.params.url, lastChannel, curNavIdx) : runtimeEvents;
          if (Array.isArray(rEvents)) {
            for (const ev of rEvents) sendJson(socket, ev);
          }
          if (!omitDocStatus) sendJson(socket, { method: 'Network.responseReceived', params: { frameId: '1', type: 'Document', response: { status: httpStatus, url: msg.params.url } } });
          if (!hangLoad && !navErrorText) {
            const t = setTimeout(() => { timers.delete(t); events.push('Page.loadEventFired'); sendJson(socket, { method: 'Page.loadEventFired', params: { timestamp: 1 } }); }, loadDelayMs);
            t.unref?.(); timers.add(t);
          }
        } else if (msg.method === 'Runtime.evaluate') {
          if (msg.params?.expression === 'String(window.location.href)') {
            const hrefVal = typeof finalHref === 'function' ? finalHref(lastNavUrl, lastChannel, navCount - 1) : (finalHref !== undefined ? finalHref : lastNavUrl);
            sendJson(socket, locException
              ? { id: msg.id, result: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: location eval failed' } } } }
              : { id: msg.id, result: { result: { type: typeof hrefVal, value: hrefVal } } });
          } else if (!hangReady) {
            sendJson(socket, evalException
              ? { id: msg.id, result: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: scene init boom' } } } }
              : { id: msg.id, result: { result: { type: typeof evalValue, value: evalValue } } });
          }
        } else if (msg.method === 'Page.captureScreenshot') {
          const data = emptyScreenshot ? '' : corruptScreenshot ? Buffer.from('not-a-png').toString('base64') : defaults[lastChannel];
          sendJson(socket, { id: msg.id, result: { data } });
        } else {
          sendJson(socket, { id: msg.id, result: {} });
        }
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        port,
        browserEndpoint: `ws://127.0.0.1:${port}/devtools/browser/mock-1`,
        get discoveryHits() { return discoveryHits; },
        navigated, methods, wsPaths, events, fetchActions, fetchEnableParams,
        close: () => new Promise((res) => { for (const t of timers) clearTimeout(t); for (const s of sockets) s.destroy(); server.close(res); }),
      });
    });
  });
}

function spawnMcpClient(envOverrides = {}, cwd = process.cwd(), entryScript = MCP_SERVER_PATH) {
  const child = spawn(process.execPath, [entryScript], { cwd, env: { ...process.env, ...envOverrides }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = Buffer.alloc(0);
  const waiters = [];
  const queue = [];
  const pushMsg = (raw) => {
    if (waiters.length) waiters.shift()(raw);
    else queue.push(raw);
  };
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length > 0) {
      if (/^\s*Content-Length:/i.test(buf.subarray(0, 32).toString('ascii'))) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const m = buf.subarray(0, sep).toString('ascii').match(/Content-Length:\s*(\d+)/i);
        const len = Number(m[1]), total = sep + 4 + len;
        if (buf.length < total) return;
        const body = buf.subarray(sep + 4, total).toString('utf8');
        buf = buf.subarray(total);
        pushMsg({ mode: 'content-length', msg: JSON.parse(body) });
      } else {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) pushMsg({ mode: 'ndjson', msg: JSON.parse(line) });
      }
    }
  });
  const next = (timeoutMs = 5000) => new Promise((res, rej) => {
    if (queue.length) { res(queue.shift()); return; }
    const t = setTimeout(() => rej(new Error('MCP response timeout')), timeoutMs);
    waiters.push((v) => { clearTimeout(t); res(v); });
  });
  const sendNdjson = (str) => child.stdin.write(`${str}\n`);
  const sendFramed = (body, extraHeader = '', splitAt = null) => {
    const b = Buffer.from(body, 'utf8');
    const full = Buffer.concat([Buffer.from(`${extraHeader}Content-Length: ${b.length}\r\n\r\n`, 'ascii'), b]);
    if (splitAt === null) child.stdin.write(full);
    else { child.stdin.write(full.subarray(0, splitAt)); setTimeout(() => child.stdin.write(full.subarray(splitAt)), 15); }
  };
  const close = () => new Promise((res) => { child.stdin.end(); child.once('close', res); });
  return { child, next, sendNdjson, sendFramed, close };
}

test('POS-CDP-MOCK: zero-Playwright CDP discovers page target from browser WS, normalizes beauty URL, waits readiness, composes 1920x1080 sheet', async () => {
  const cdp = await startMockCdpServer();
  try {
    await withTmpCwd(async (tmp) => {
      const res = await runLookdevCapture({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene?lookdev_channel=normal&foo=1', camera_rig_id: 'CDP-01', output_path: 'cdp-sheet.png' },
        driverOptions: { cdpEndpoint: cdp.browserEndpoint, timeoutMs: 5000 },
      });
      assert.equal(res.pass, true);
      assert.equal(res.contact_sheet.width, 1920);
      assert.equal(res.contact_sheet.height, 1080);
      assert.ok(fs.existsSync(path.join(tmp, 'cdp-sheet.png')));
      assert.equal(decodePng(fs.readFileSync(path.join(tmp, 'cdp-sheet.png'))).width, 1920);
      assert.deepEqual(cdp.wsPaths, ['/devtools/page/1']);
      assert.deepEqual(cdp.navigated, [
        'http://127.0.0.1:4173/scene?foo=1',
        'http://127.0.0.1:4173/scene?lookdev_channel=normal&foo=1',
        'http://127.0.0.1:4173/scene?lookdev_channel=depth&foo=1',
        'http://127.0.0.1:4173/scene?lookdev_channel=wireframe&foo=1',
      ]);
      assert.deepEqual(cdp.methods, [
        'Network.enable', 'Page.enable', 'Runtime.enable', 'Log.enable', 'Fetch.enable',
        'Page.navigate', 'Runtime.evaluate', 'Runtime.evaluate', 'Page.captureScreenshot',
        'Page.navigate', 'Runtime.evaluate', 'Runtime.evaluate', 'Page.captureScreenshot',
        'Page.navigate', 'Runtime.evaluate', 'Runtime.evaluate', 'Page.captureScreenshot',
        'Page.navigate', 'Runtime.evaluate', 'Runtime.evaluate', 'Page.captureScreenshot',
      ]);
      assert.deepEqual(cdp.fetchEnableParams, [{ patterns: [{ urlPattern: '*' }] }]);
      assert.equal(cdp.events.filter((e) => e === 'Page.loadEventFired').length, 4);
      posSeen.add('POS-CDP-MOCK');
    });
  } finally {
    await cdp.close();
  }
});

test('POS-EXT-BOB: isolated bob_script external subprocess captures channels and cleans tmpDir', async () => {
  await withTmpCwd(async (tmp) => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'hero.bob'), '// stub bob scene\n');
    const stub = writeStubScript(binDir, 'bob-stub', makeStandardStubScript());
    const beforeTmps = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-')));
    const res = await runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/hero.bob', camera_rig_id: 'BOB-01', output_path: 'bob.png' },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(stub), timeoutMs: 5000, workspaceRoot: tmp },
    });
    assert.equal(res.pass, true);
    assert.equal(res.contact_sheet.width, 1920);
    assert.equal(res.contact_sheet.height, 1080);
    assert.ok(fs.existsSync(path.join(tmp, 'bob.png')));
    const afterTmps = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-') && !beforeTmps.has(f));
    assert.deepEqual(afterTmps, []);
    posSeen.add('POS-EXT-BOB');
  });
});

test('POS-EXT-BLENDER: isolated blender_py external subprocess passes --background flags and computes SSIM', async () => {
  await withTmpCwd(async (tmp) => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(path.join(tmp, 'scripts'));
    fs.writeFileSync(path.join(tmp, 'scripts', 'render.py'), '# stub blender script\n');
    const stub = writeStubScript(binDir, 'blender-stub', `${makeStandardStubScript()}
fs.writeFileSync(${JSON.stringify(path.join(tmp, 'captured-argv.json'))}, JSON.stringify(args));
`);
    const r1 = await runLookdevCapture({
      request: { target_type: 'blender_py', source: 'scripts/render.py', camera_rig_id: 'BL-01', output_path: 'bl1.png' },
      driverOptions: { blenderBin: process.execPath, blenderArgsBuilder: nodeStubArgs(stub), timeoutMs: 5000, workspaceRoot: tmp },
    });
    const r2 = await runLookdevCapture({
      request: { target_type: 'blender_py', source: 'scripts/render.py', camera_rig_id: 'BL-01', previous_sheet_path: 'bl1.png', output_path: 'bl2.png' },
      driverOptions: { blenderBin: process.execPath, blenderArgsBuilder: nodeStubArgs(stub), timeoutMs: 5000, workspaceRoot: tmp },
    });
    assert.equal(r1.pass, true);
    assert.equal(r2.pass, true);
    assert.equal(r2.metrics.ssim, 1);
    const argv = JSON.parse(fs.readFileSync(path.join(tmp, 'captured-argv.json'), 'utf8'));
    assert.equal(argv[0], '--background');
    assert.equal(argv[1], '--factory-startup');
    assert.equal(argv[2], '--python-exit-code');
    assert.equal(argv[3], '1');
    assert.equal(argv[4], '--python');
    assert.equal(argv[5], path.join(tmp, 'scripts', 'render.py'));
    assert.equal(argv[6], '--');
    posSeen.add('POS-EXT-BLENDER');
  });
});

test('POS-MCP-NDJSON: real stdio subprocess handles initialize, notification, tools/list (self-contained $defs), tools/call', async () => {
  await withTmpCwd(async (tmp) => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'mcp.bob'), '// mcp stub\n');
    const stub = writeStubScript(binDir, 'bob', makeStandardStubScript());
    const launcher = makeMcpLauncher(binDir, stub);
    const client = spawnMcpClient({}, tmp, launcher);
    try {
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }));
      const init = await client.next();
      assert.equal(init.mode, 'ndjson');
      assert.equal(init.msg.result.serverInfo.name, 'beiming-lookdev-loop');
      assert.equal(init.msg.result.protocolVersion, '2024-11-05');

      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
      const list = await client.next();
      assert.equal(list.msg.id, 2);
      const tool = list.msg.result.tools[0];
      assert.equal(tool.name, 'lookdev_capture');
      const refs = collectSchemaRefs(tool.inputSchema);
      assert.ok(refs.length > 0, 'expected $ref entries in inputSchema');
      assert.ok(tool.inputSchema.$defs && typeof tool.inputSchema.$defs === 'object');
      for (const ref of refs) {
        assert.ok(ref.startsWith('#/$defs/'), `unexpected $ref target: ${ref}`);
        const name = ref.slice('#/$defs/'.length);
        assert.ok(tool.inputSchema.$defs[name] && typeof tool.inputSchema.$defs[name] === 'object' && Object.keys(tool.inputSchema.$defs[name]).length > 0, `missing $defs.${name}`);
      }
      assert.equal(tool.inputSchema.$defs.LookdevCaptureOutput, undefined);

      client.sendNdjson(JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'lookdev_capture', arguments: { target_type: 'bob_script', source: 'scenes/mcp.bob', camera_rig_id: 'MCP-01', output_path: 'mcp-out.png' } },
      }));
      const call = await client.next();
      assert.equal(call.msg.id, 3);
      assert.equal(call.msg.result.isError, false);
      assert.equal(call.msg.result.structuredContent.pass, true);
      assert.equal(call.msg.result.structuredContent.contact_sheet.width, 1920);
      assert.ok(fs.existsSync(path.join(tmp, 'mcp-out.png')));
      posSeen.add('POS-MCP-NDJSON');
    } finally { await client.close(); }
  });
});

test('POS-MCP-CONTENT-LENGTH: real stdio subprocess supports Content-Length with split chunks and Content-Type header', async () => {
  await withTmpCwd(async (tmp) => {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'cl.bob'), '// cl stub\n');
    const stub = writeStubScript(binDir, 'bob', makeStandardStubScript());
    const launcher = makeMcpLauncher(binDir, stub);
    const client = spawnMcpClient({}, tmp, launcher);
    try {
      client.sendFramed(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }), 'Content-Type: application/json\r\n', 19);
      const init = await client.next();
      assert.equal(init.mode, 'content-length');
      assert.equal(init.msg.id, 10);
      assert.equal(init.msg.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);

      client.sendFramed(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'lookdev_capture', arguments: { target_type: 'bob_script', source: 'scenes/cl.bob', camera_rig_id: 'CL-01' } } }));
      const call = await client.next();
      assert.equal(call.mode, 'content-length');
      assert.equal(call.msg.result.structuredContent.pass, true);
      posSeen.add('POS-MCP-CONTENT-LENGTH');
    } finally { await client.close(); }
  });
});

test('POS-S2A-P2-CLOSURE: MAX_PATH_OR_URL_LEN=1024 exact boundary accepted and drivers registry wired', async () => {
  const exactUrl = `https://example.invalid/${'a'.repeat(MAX_PATH_OR_URL_LEN - 'https://example.invalid/'.length)}`;
  assert.equal(exactUrl.length, 1024);
  assert.equal(validateCaptureRequest({ target_type: 'webgpu_url', source: exactUrl, camera_rig_id: 'LEN-OK' }).source, exactUrl);
  const exactRel = `${'d'.repeat(1020)}.png`;
  assert.equal(exactRel.length, 1024);
  assert.equal(validateCaptureRequest({ target_type: 'bob_script', source: exactRel, camera_rig_id: 'LEN-OK', output_path: exactRel, previous_sheet_path: exactRel }).output_path, exactRel);

  const customFrames = { beauty: makeSceneFrame(64, 36, 0), normal: makeSolidFrame(64, 36, 128, 128, 255), depth: makeSolidFrame(64, 36, 96, 96, 96), wireframe: makeSolidFrame(64, 36, 30, 180, 110) };
  const res = await runLookdevCapture({
    request: { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'DRV-REG' },
    drivers: { webgpu_url: async () => customFrames },
  });
  assert.equal(res.pass, true);
  assert.equal(res.contact_sheet.width, 1920);
  posSeen.add('POS-S2A-P2-CLOSURE');
});

test('POS-SYMLINKED-TMPDIR-5X: 5 concurrent rounds under symlinked TMPDIR/CWD match SHA-256 with zero leaks', async () => {
  const host = fs.realpathSync(makeTmpDir('beiming-lookdev-symhost-'));
  const realWs = path.join(host, 'ws'), linkWs = path.join(host, 'ws-link'), binDir = path.join(realWs, 'bin');
  const prevCwd = process.cwd(), prevTmp = process.env.TMPDIR, prevTemp = process.env.TEMP, prevTmp2 = process.env.TMP;
  try {
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(path.join(realWs, 'scenes'));
    fs.writeFileSync(path.join(realWs, 'scenes', 's.bob'), '// stress\n');
    const stub = writeStubScript(binDir, 'bob-stub', makeStandardStubScript());
    fs.symlinkSync(realWs, linkWs, process.platform === 'win32' ? 'junction' : 'dir');
    process.chdir(linkWs);
    process.env.TMPDIR = linkWs;
    if (process.platform === 'win32') { process.env.TEMP = linkWs; process.env.TMP = linkWs; }
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-')));
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/s.bob', camera_rig_id: 'STR-5X', output_path: `out-${i}.png` },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(stub), timeoutMs: 5000, workspaceRoot: linkWs },
    })));
    assert.equal(new Set(results.map((r) => r.contact_sheet.sha256)).size, 1);
    assert.ok(results.every((r) => r.pass && r.contact_sheet.path.startsWith(realWs)));
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-') && !before.has(f)), []);
    posSeen.add('POS-SYMLINKED-TMPDIR-5X');
  } finally {
    process.chdir(prevCwd);
    if (prevTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmp;
    if (prevTemp === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp;
    if (prevTmp2 === undefined) delete process.env.TMP; else process.env.TMP = prevTmp2;
    fs.rmSync(host, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test('NEG-DRV-1-UNAVAILABLE-AND-MISSING-CHANNEL: missing binary, non-exec, missing channel, empty CDP shot fail closed', async () => {
  await withTmpCwd(async (tmp) => {
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'a.bob'), '// a\n');
    const nonExec = process.platform === 'win32' ? path.join(tmp, 'not-a-bin-dir') : path.join(tmp, 'not-exec');
    if (process.platform === 'win32') fs.mkdirSync(nonExec); else fs.writeFileSync(nonExec, '#!/bin/sh\n');
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'U1' },
      driverOptions: { bobBin: path.join(tmp, 'missing-bin'), workspaceRoot: tmp },
    }), (e) => e.code === 'DRIVER_UNAVAILABLE');
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'U2' },
      driverOptions: { bobBin: nonExec, workspaceRoot: tmp },
    }), (e) => e.code === 'DRIVER_UNAVAILABLE');
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/missing.bob', camera_rig_id: 'U3' },
      driverOptions: { bobBin: process.execPath, workspaceRoot: tmp },
    }), (e) => e.code === 'DRIVER_FAILED');

    const missStub = writeStubScript(tmp, 'miss-ch', `
const fs = require('node:fs'), path = require('node:path');
const out = process.argv[process.argv.indexOf('--out-dir') + 1];
fs.writeFileSync(path.join(out, 'beauty.png'), Buffer.from('${pngBuf(makeSolidFrame(8, 8, 90, 90, 90)).toString('base64')}', 'base64'));
`);
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'M1', channels: ['beauty', 'depth'] },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(missStub), workspaceRoot: tmp },
    }), (e) => e.code === 'MISSING_CHANNEL');

    const cdp = await startMockCdpServer({ emptyScreenshot: true });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/', camera_rig_id: 'E1', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        timeoutMs: 3000,
      }), (e) => e.code === 'MISSING_CHANNEL');
    } finally { await cdp.close(); }
    negSeen.add('NEG-DRV-1-UNAVAILABLE-AND-MISSING-CHANNEL');
  });
});

test('NEG-DRV-2-TIMEOUT-KILL: hanging external subprocess is killed with zero leftover PIDs', async () => {
  await withTmpCwd(async (tmp) => {
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'hang.bob'), '// hang\n');
    const pidFile = path.join(tmp, 'child.pid');
    const hangStub = writeStubScript(tmp, 'hang', `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
    const beforeTmps = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-')));
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/hang.bob', camera_rig_id: 'TMO-1' },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(hangStub), timeoutMs: 180, workspaceRoot: tmp }, // wall-clock: expect-timeout（hang 桩无限挂起，超时强杀是唯一结局）
    }), (e) => e.code === 'DRIVER_TIMEOUT');
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      await new Promise((r) => setTimeout(r, 150));
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      assert.equal(alive, false, `timed-out driver pid=${pid} still alive`);
    }
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('beiming-lookdev-drv-') && !beforeTmps.has(f)), []);
    negSeen.add('NEG-DRV-2-TIMEOUT-KILL');
  });
});

test('NEG-DRV-3-EXIT-AND-CORRUPT-PNG: non-zero exit (with huge stderr), corrupt driver PNG, corrupt CDP PNG fail closed', async () => {
  await withTmpCwd(async (tmp) => {
    fs.mkdirSync(path.join(tmp, 'scenes'));
    fs.writeFileSync(path.join(tmp, 'scenes', 'bad.bob'), '// bad\n');
    const failStub = writeStubScript(tmp, 'fail', `process.stderr.write('E'.repeat(2 * 1024 * 1024)); process.exit(7);`);
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/bad.bob', camera_rig_id: 'EX-7' },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(failStub), maxOutputBytes: 4096, workspaceRoot: tmp },
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('code=7'));

    const corruptStub = writeStubScript(tmp, 'corrupt', `
const fs = require('node:fs'), path = require('node:path');
fs.writeFileSync(path.join(process.argv[process.argv.indexOf('--out-dir') + 1], 'beauty.png'), 'not-a-valid-png');
`);
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/bad.bob', camera_rig_id: 'BAD-PNG', channels: ['beauty'] },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(corruptStub), workspaceRoot: tmp },
    }), (e) => e.code === 'CORRUPT_PNG');

    const cdp = await startMockCdpServer({ corruptScreenshot: true });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/', camera_rig_id: 'BAD-CDP', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        timeoutMs: 3000,
      }), (e) => e.code === 'CORRUPT_PNG');
    } finally { await cdp.close(); }
    negSeen.add('NEG-DRV-3-EXIT-AND-CORRUPT-PNG');
  });
});

test('NEG-DRV-4-PROTOCOL-LEN-WIN-SYMLINK: rejects bad URLs, >1024 chars, Win/UNC paths, symlinks, and hardlinks', async () => {
  for (const protoUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'data:image/png;base64,AAAA']) {
    assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: protoUrl, camera_rig_id: 'P1' }), (e) => e.code === 'INVALID_SOURCE');
    await assert.rejects(() => captureWebgpuUrlCdp({ request: { target_type: 'webgpu_url', source: protoUrl, camera_rig_id: 'P1', channels: ['beauty'] } }), (e) => e.code === 'INVALID_SOURCE');
  }
  const overUrl = `https://example.invalid/${'x'.repeat(1025)}`;
  const overRel = `${'a'.repeat(1021)}.png`;
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: overUrl, camera_rig_id: 'L1' }), (e) => e.code === 'INVALID_SOURCE');
  assert.throws(() => validateCaptureRequest({ target_type: 'bob_script', source: overRel, camera_rig_id: 'L2' }), (e) => e.code === 'INVALID_SOURCE');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'L3', output_path: overRel }), (e) => e.code === 'PATH_TRAVERSAL');
  assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'L4', previous_sheet_path: overRel }), (e) => e.code === 'PATH_TRAVERSAL');

  for (const winBad of ['C:' + '\\secret.py', 'C:secret.py', '\\' + '\\srv\\share\\a.py']) {
    assert.throws(() => validateCaptureRequest({ target_type: 'blender_py', source: winBad, camera_rig_id: 'W1' }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.throws(() => resolveSafeWorkspacePath(winBad), (e) => e.code === 'PATH_TRAVERSAL');
  }

  const ext = makeTmpDir('beiming-lookdev-ext-');
  try {
    await withTmpCwd(async (tmp) => {
      const extScript = path.join(ext, 'evil.bob');
      fs.writeFileSync(extScript, '// evil\n');
      fs.symlinkSync(extScript, path.join(tmp, 'link.bob'));
      const stub = writeStubScript(tmp, 'ok-stub', makeStandardStubScript());
      await assert.rejects(() => captureExternalProcessDriver({
        request: { target_type: 'bob_script', source: 'link.bob', camera_rig_id: 'S1', channels: ['beauty'] },
        bin: process.execPath, argsBuilder: nodeStubArgs(stub), workspaceRoot: tmp,
      }), (e) => e.code === 'PATH_TRAVERSAL');

      // Symlink output channel produced by external script inside tmpDir must be blocked.
      const extPng = path.join(ext, 'secret.png');
      fs.writeFileSync(extPng, pngBuf(makeSolidFrame(8, 8, 90, 90, 90)));
      fs.mkdirSync(path.join(tmp, 'scenes'));
      const realScript = path.join(tmp, 'scenes', 'symch.bob');
      fs.writeFileSync(realScript, '// ok\n');
      const symChStub = writeStubScript(tmp, 'symch', `
const fs = require('node:fs'), path = require('node:path');
fs.symlinkSync(${JSON.stringify(extPng)}, path.join(process.argv[process.argv.indexOf('--out-dir') + 1], 'beauty.png'));
`);
      await assert.rejects(() => captureExternalProcessDriver({
        request: { target_type: 'bob_script', source: 'scenes/symch.bob', camera_rig_id: 'S2', channels: ['beauty'] },
        bin: process.execPath, argsBuilder: nodeStubArgs(symChStub), workspaceRoot: tmp,
      }), (e) => e.code === 'PATH_TRAVERSAL');

      // Hardlink on read-side previous_sheet_path and source must be rejected.
      const hlSrc = path.join(tmp, 'scenes', 'hl.bob');
      fs.linkSync(realScript, hlSrc);
      await assert.rejects(() => captureExternalProcessDriver({
        request: { target_type: 'bob_script', source: 'scenes/hl.bob', camera_rig_id: 'H1', channels: ['beauty'] },
        bin: process.execPath, argsBuilder: nodeStubArgs(stub), workspaceRoot: tmp,
      }), (e) => e.code === 'PATH_TRAVERSAL');
      const origPng = path.join(tmp, 'orig.png'), hlPng = path.join(tmp, 'hl.png');
      fs.writeFileSync(origPng, pngBuf(makeSolidFrame(8, 8, 90, 90, 90)));
      fs.linkSync(origPng, hlPng);
      assert.throws(() => runLookdevCapture({
        request: { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'H2', previous_sheet_path: 'hl.png' },
        frames: { beauty: makeSolidFrame(8, 8, 90, 90, 90) },
      }), (e) => e.code === 'PATH_TRAVERSAL');
    });
    negSeen.add('NEG-DRV-4-PROTOCOL-LEN-WIN-SYMLINK');
  } finally { fs.rmSync(ext, { recursive: true, force: true }); }
});

test('NEG-DRV-5-STALE-OUTPUT-CLEANUP: mid-run failure removes stale output without touching external symlinks', async () => {
  const ext = makeTmpDir('beiming-lookdev-ext2-');
  try {
    const extTarget = path.join(ext, 'keep.png');
    const keepBuf = pngBuf(makeSolidFrame(8, 8, 120, 120, 120));
    fs.writeFileSync(extTarget, keepBuf);
    await withTmpCwd(async (tmp) => {
      fs.mkdirSync(path.join(tmp, 'scenes'));
      fs.writeFileSync(path.join(tmp, 'scenes', 'a.bob'), '// a\n');
      const outFile = path.join(tmp, 'stale.png');
      fs.writeFileSync(outFile, keepBuf);
      // Empty frames fail-closed must remove stale.png.
      const rEmpty = runLookdevCapture({ request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'ST1', output_path: 'stale.png' }, frames: {} });
      assert.equal(rEmpty.pass, false);
      assert.equal(fs.existsSync(outFile), false);

      // Driver failure must remove stale.png.
      fs.writeFileSync(outFile, keepBuf);
      await assert.rejects(() => runLookdevCapture({
        request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'ST2', output_path: 'stale.png' },
        driverOptions: { bobBin: path.join(tmp, 'nope'), workspaceRoot: tmp },
      }), (e) => e.code === 'DRIVER_UNAVAILABLE');
      assert.equal(fs.existsSync(outFile), false);

      // External symlink target MUST NOT be deleted when validation rejects it.
      fs.symlinkSync(extTarget, path.join(tmp, 'ext-link.png'));
      await assert.rejects(() => runLookdevCapture({
        request: { target_type: 'bob_script', source: 'scenes/a.bob', camera_rig_id: 'ST3', output_path: 'ext-link.png' },
        driverOptions: { bobBin: path.join(tmp, 'nope'), workspaceRoot: tmp },
      }), (e) => e.code === 'PATH_TRAVERSAL');
      assert.deepEqual(fs.readFileSync(extTarget), keepBuf);
    });
    negSeen.add('NEG-DRV-5-STALE-OUTPUT-CLEANUP');
  } finally { fs.rmSync(ext, { recursive: true, force: true }); }
});

test('NEG-DRV-6-MCP-STDIO-ERRORS: malformed JSON, unknown method/tool, invalid args return JSON-RPC errors without crashing', async () => {
  await withTmpCwd(async (tmp) => {
    const client = spawnMcpClient({}, tmp);
    try {
      client.sendNdjson('{not valid json');
      assert.equal((await client.next()).msg.error.code, -32700);
      client.sendNdjson(JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }));
      assert.equal((await client.next()).msg.error.code, -32600);
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'no/such/method' }));
      assert.equal((await client.next()).msg.error.code, -32601);
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'evil_tool', arguments: {} } }));
      assert.equal((await client.next()).msg.error.code, -32602);
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookdev_capture', arguments: { target_type: 'webgpu_url', source: 'file:///etc/passwd', camera_rig_id: 'R' } } }));
      assert.equal((await client.next()).msg.error.code, -32602);
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'lookdev_capture', arguments: { target_type: 'webgpu_url', source: 'https://example.invalid/', camera_rig_id: 'R', extra: 1 } } }));
      assert.equal((await client.next()).msg.error.code, -32602);
      // Runtime driver unavailable returns isError:true tool result without crashing.
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'lookdev_capture', arguments: { target_type: 'bob_script', source: 'missing.bob', camera_rig_id: 'R' } } }));
      const runErr = await client.next();
      assert.equal(runErr.msg.id, 6);
      assert.equal(runErr.msg.result.isError, true);
      // Server stays alive for subsequent ping.
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }));
      const pong = await client.next();
      assert.equal(pong.msg.id, 7);
      assert.deepEqual(pong.msg.result, {});
      negSeen.add('NEG-DRV-6-MCP-STDIO-ERRORS');
    } finally { await client.close(); }
  });
});

test('NEG-DRV-7-GATE-BOUNDS-AND-CHANNEL-FILTER: out-of-range metrics, SSIM opts, and unrequested channel filtering', () => {
  for (const badMetrics of [{ black_clip_pct: -0.1, white_clip_pct: 0 }, { black_clip_pct: 100.1, white_clip_pct: 0 }, { black_clip_pct: 0, white_clip_pct: -1 }, { black_clip_pct: 0, white_clip_pct: 101 }, { black_clip_pct: Number.NaN, white_clip_pct: 0 }]) {
    const g = evaluateLookdevGate({ metrics: badMetrics });
    assert.equal(g.pass, false);
    assert.equal(g.errors[0].code, 'INVALID_METRICS');
  }
  for (const badSsim of [{ ssim: -1.1 }, { ssim: 1.1 }, { ssim: Number.NaN }, { ssim: '0.5' }]) {
    const g = evaluateLookdevGate({ metrics: { black_clip_pct: 1, white_clip_pct: 0 }, ssimResult: badSsim });
    assert.equal(g.pass, false);
    assert.equal(g.errors[0].code, 'INVALID_METRICS');
  }
  const f = makeSceneFrame(16, 16, 0);
  for (const badDiff of [-1, 256, Number.NaN, '6']) assert.throws(() => computeSsim(f, f, { diffThreshold: badDiff }), (e) => e.code === 'INVALID_DIFF_THRESHOLD');
  for (const badRect of [{ x: -1, y: 0, width: 1, height: 1 }, { x: 0, y: 0, width: 0, height: 1 }, [], 'bad']) assert.throws(() => computeSsim(f, f, { excludeRect: badRect }), (e) => e.code === 'INVALID_EXCLUDE_RECT');

  // Extra unrequested beauty & wireframe must NOT be rendered into slots when channels=['normal','depth'].
  const extraFrames = {
    beauty: makeSolidFrame(64, 36, 255, 0, 0),
    normal: makeSolidFrame(64, 36, 128, 128, 255),
    depth: makeSolidFrame(64, 36, 96, 96, 96),
    wireframe: makeSolidFrame(64, 36, 0, 255, 0),
  };
  const sheet = composeContactSheet({ frames: extraFrames, cameraRigId: 'SUB-ONLY', channels: ['normal', 'depth'] });
  assert.equal(sheet.slots[0].channel, 'unused');
  assert.equal(sheet.slots[1].channel, 'normal');
  assert.equal(sheet.slots[2].channel, 'depth');
  assert.equal(sheet.slots[3].channel, 'unused');
  assert.equal(sheet.slots[4].channel, 'unused');
  const dec = decodePng(sheet.png);
  const sample = (slotIdx) => {
    const sx = (slotIdx % 3) * SLOT_WIDTH + Math.floor(SLOT_WIDTH / 2);
    const sy = Math.floor(slotIdx / 3) * SLOT_HEIGHT + Math.floor(SLOT_HEIGHT / 2);
    const i = (sy * 1920 + sx) * 4;
    return [dec.rgba[i], dec.rgba[i + 1], dec.rgba[i + 2]];
  };
  assert.deepEqual(sample(0), [24, 28, 36]); // unused fill, NOT red beauty!
  assert.deepEqual(sample(1), [128, 128, 255]);
  assert.deepEqual(sample(2), [96, 96, 96]);
  assert.deepEqual(sample(3), [24, 28, 36]); // unused fill, NOT green wireframe!
  assert.deepEqual(sample(4), [24, 28, 36]); // unused fill, NOT heatmap!
  // Confirm normal 5-channel path still includes all 5.
  assert.equal(composeContactSheet({ frames: extraFrames, channels: DEFAULT_CHANNELS }).slots[0].channel, 'beauty');
  negSeen.add('NEG-DRV-7-GATE-BOUNDS-AND-CHANNEL-FILTER');
});

test('NEG-CDP-NO-PAGE-TARGET: browser WS with no page target in /json/list fails closed', async () => {
  const cdp = await startMockCdpServer({ noPageTargets: true });
  try {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'NOPAGE', channels: ['beauty'] },
      cdpEndpoint: cdp.browserEndpoint,
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('no CDP page target'));
    assert.deepEqual(cdp.wsPaths, []);
    negSeen.add('NEG-CDP-NO-PAGE-TARGET');
  } finally { await cdp.close(); }
});

test('NEG-CDP-READINESS-TIMEOUT: load or readiness timeout fails closed without calling captureScreenshot', async () => {
  const cdpLoad = await startMockCdpServer({ hangLoad: true });
  try {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'HLOAD', channels: ['beauty'] },
      cdpEndpoint: cdpLoad.endpoint,
      timeoutMs: 200,
    }), (e) => e.code === 'DRIVER_TIMEOUT');
    assert.ok(!cdpLoad.methods.includes('Page.captureScreenshot'));
  } finally { await cdpLoad.close(); }

  const cdpReady = await startMockCdpServer({ hangReady: true, loadDelayMs: 5 });
  try {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'HREADY', channels: ['beauty'] },
      cdpEndpoint: cdpReady.endpoint,
      timeoutMs: 200,
    }), (e) => e.code === 'DRIVER_TIMEOUT');
    assert.ok(cdpReady.methods.includes('Runtime.evaluate'));
    assert.ok(!cdpReady.methods.includes('Page.captureScreenshot'));
    negSeen.add('NEG-CDP-READINESS-TIMEOUT');
  } finally { await cdpReady.close(); }
});

test('POS-CHROMIUM-ROOT-SANDBOX: --no-sandbox is added only when isRoot is true', () => {
  const rootArgs = buildChromiumLaunchArgs('mock-profile', { isRoot: true });
  const userArgs = buildChromiumLaunchArgs('mock-profile', { isRoot: false });
  assert.ok(rootArgs.includes('--no-sandbox'));
  assert.ok(rootArgs.includes('--user-data-dir=mock-profile'));
  assert.ok(!userArgs.includes('--no-sandbox'));
  assert.ok(userArgs.includes('--disable-gpu-sandbox'));
  posSeen.add('POS-CHROMIUM-ROOT-SANDBOX');
});

test('POS-CDP-DISCOVERY-NORMALIZE: standard /json/version, /json, /json/list, /json/protocol endpoints resolve page WS', async () => {
  const cdp = await startMockCdpServer();
  try {
    for (const suffix of ['/json/version', '/json', '/json/', '/json/list', '/json/protocol']) {
      const frames = await captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'DISC-01', channels: ['beauty'] },
        cdpEndpoint: `${cdp.endpoint}${suffix}`,
        timeoutMs: 3000,
      });
      assert.equal(frames.beauty.width, 64);
    }
    posSeen.add('POS-CDP-DISCOVERY-NORMALIZE');
  } finally { await cdp.close(); }
});

test('NEG-MCP-UNKNOWN-PROTOCOL-VERSION: unsupported or non-string initialize protocolVersion negotiates to server default', async () => {
  await withTmpCwd(async (tmp) => {
    const client = spawnMcpClient({}, tmp);
    try {
      for (const [id, pv] of [[1, '1999-01-01'], [2, ''], [3, 20250326], [4, null]]) {
        client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: pv } }));
        const resp = await client.next();
        assert.equal(resp.msg.id, id);
        assert.equal(resp.msg.result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
        assert.notEqual(resp.msg.result.protocolVersion, '1999-01-01');
      }
      client.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
      assert.equal((await client.next()).msg.result.protocolVersion, '2025-03-26');
      negSeen.add('NEG-MCP-UNKNOWN-PROTOCOL-VERSION');
    } finally { await client.close(); }
  });
});

test('NEG-P1-1-CDP-NAV-HTTP-EVAL: nav errorText, non-2xx/missing HTTP status, and eval exceptions/non-true fail closed', async () => {
  const cases = [
    { name: 'errorText', opts: { navErrorText: 'net::ERR_CONNECTION_REFUSED' } },
    { name: 'http500', opts: { httpStatus: 500 } },
    { name: 'http404', opts: { httpStatus: 404 } },
    { name: 'missingStatus', opts: { omitDocStatus: true } },
    { name: 'evalThrow', opts: { evalException: true } },
    { name: 'evalFalse', opts: { evalValue: false } },
    { name: 'evalString', opts: { evalValue: 'true' } },
  ];
  for (const c of cases) {
    const cdp = await startMockCdpServer(c.opts);
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'P11', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED', c.name);
      assert.ok(!cdp.methods.includes('Page.captureScreenshot'), `${c.name} must not capture screenshot`);
    } finally { await cdp.close(); }
  }
  negSeen.add('NEG-P1-1-CDP-NAV-HTTP-EVAL');
});

test('POS-P1-2-WORKSPACE-ROOT-ISOLATION: output_path/previous_sheet_path honor driverOptions.workspaceRoot and protect host cwd', async () => {
  const hostCwd = fs.realpathSync(makeTmpDir('beiming-host-cwd-'));
  const wsDir = fs.realpathSync(makeTmpDir('beiming-ws-root-'));
  const prevCwd = process.cwd();
  try {
    const keepBuf = pngBuf(makeSolidFrame(64, 36, 120, 120, 120));
    fs.writeFileSync(path.join(hostCwd, 'keep.png'), keepBuf);
    fs.mkdirSync(path.join(wsDir, 'scenes'));
    fs.writeFileSync(path.join(wsDir, 'scenes', 's.bob'), '// ws scene\n');
    const stub = writeStubScript(wsDir, 'ws-stub', makeStandardStubScript());
    process.chdir(hostCwd);

    // Sync path writes strictly inside wsDir, not hostCwd.
    const r1 = runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/s.bob', camera_rig_id: 'WS-1', output_path: 'ws-v1.png' },
      frames: { beauty: makeSceneFrame(64, 36, 0), normal: makeSolidFrame(64, 36, 128, 128, 255), depth: makeSolidFrame(64, 36, 96, 96, 96), wireframe: makeSolidFrame(64, 36, 30, 180, 110) },
      driverOptions: { workspaceRoot: wsDir },
    });
    assert.equal(r1.pass, true);
    assert.equal(r1.contact_sheet.path, path.join(wsDir, 'ws-v1.png'));
    assert.ok(!fs.existsSync(path.join(hostCwd, 'ws-v1.png')));

    // Async path reads previous_sheet_path & writes output_path strictly inside wsDir.
    const r2 = await runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/s.bob', camera_rig_id: 'WS-1', previous_sheet_path: 'ws-v1.png', output_path: 'ws-v2.png' },
      driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(stub), workspaceRoot: wsDir },
    });
    assert.equal(r2.pass, true);
    assert.equal(r2.contact_sheet.path, path.join(wsDir, 'ws-v2.png'));
    assert.equal(r2.metrics.ssim, 1);

    // Failure with same basename 'keep.png' never touches hostCwd/keep.png.
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/s.bob', camera_rig_id: 'WS-FAIL', output_path: 'keep.png' },
      driverOptions: { bobBin: path.join(wsDir, 'missing-bin'), workspaceRoot: wsDir },
    }), (e) => e.code === 'DRIVER_UNAVAILABLE');
    assert.deepEqual(fs.readFileSync(path.join(hostCwd, 'keep.png')), keepBuf);

    // Symlink in wsDir pointing to hostCwd is rejected and leaves hostCwd/keep.png untouched.
    fs.symlinkSync(hostCwd, path.join(wsDir, 'host-link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => runLookdevCapture({
      request: { target_type: 'bob_script', source: 'scenes/s.bob', camera_rig_id: 'WS-SYM', output_path: 'host-link/keep.png' },
      frames: { beauty: makeSceneFrame(64, 36, 0) },
      driverOptions: { workspaceRoot: wsDir },
    }), (e) => e.code === 'PATH_TRAVERSAL');
    assert.deepEqual(fs.readFileSync(path.join(hostCwd, 'keep.png')), keepBuf);
    posSeen.add('POS-P1-2-WORKSPACE-ROOT-ISOLATION');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(hostCwd, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('NEG-P1-3-SSRF-AND-DISCOVERY-BOUNDS: non-loopback URLs, redirects, oversized /json/list, and mismatched WS origin fail closed', async () => {
  const metaHost = [169, 254, 169, 254].join('.');
  const privHost = [10, 0, 0, 1].join('.');
  for (const bad of [`http://${metaHost}/latest/meta-data/`, `http://${privHost}/`, 'http://0.0.0.0:8080/', 'https://example.com/', 'http://user:pass@127.0.0.1:4173/', 'file:///etc/passwd']) {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: bad, camera_rig_id: 'SSRF', channels: ['beauty'] },
      timeoutMs: 2000,
    }), (e) => e.code === 'INVALID_SOURCE', bad);
  }
  // Explicit allowedHosts permits listed host while rejecting unlisted loopback.
  await assert.rejects(() => captureWebgpuUrlCdp({
    request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/', camera_rig_id: 'AH', channels: ['beauty'] },
    allowedHosts: ['allowed.local'],
    timeoutMs: 2000,
  }), (e) => e.code === 'INVALID_SOURCE');

  const cdpRedir = await startMockCdpServer({ redirectTo: `http://${metaHost}/latest/meta-data/` });
  try {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/start', camera_rig_id: 'REDIR', channels: ['beauty'] },
      cdpEndpoint: cdpRedir.endpoint,
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked'));
  } finally { await cdpRedir.close(); }

  const cdpBig = await startMockCdpServer({ bigDiscoveryBytes: 1100 * 1024 });
  try {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/', camera_rig_id: 'BIG', channels: ['beauty'] },
      cdpEndpoint: cdpBig.endpoint,
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('exceeds'));
  } finally { await cdpBig.close(); }

  for (const badWs of ['ws://evil.example:9222/devtools/page/1', 'ws://127.0.0.1:9999/devtools/page/1', 'wss://127.0.0.1:9999/devtools/page/1']) {
    const cdpWs = await startMockCdpServer({ customWsUrl: badWs });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/', camera_rig_id: 'BADWS', channels: ['beauty'] },
        cdpEndpoint: cdpWs.endpoint,
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('mismatch'), badWs);
    } finally { await cdpWs.close(); }
  }
  negSeen.add('NEG-P1-3-SSRF-AND-DISCOVERY-BOUNDS');
});

test('NEG-P1-4-MCP-FRAMING-HARDENING: oversized NDJSON, Content-Length smuggling, strict ordering, and NDJSON before CRLFCRLF', async () => {
  await withTmpCwd(async (tmp) => {
    // (a) Oversized NDJSON containing '\n' is rejected without executing, stream continues.
    const c1 = spawnMcpClient({}, tmp);
    try {
      c1.child.stdin.write(`{"jsonrpc":"2.0","id":1,"method":"ping","pad":"${'a'.repeat(1024 * 1024 + 64)}"}\n`);
      assert.equal((await c1.next()).msg.error.code, -32600);
      c1.sendNdjson(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }));
      const ok = await c1.next();
      assert.equal(ok.msg.id, 2);
      assert.deepEqual(ok.msg.result, {});
    } finally { await c1.close(); }

    // (b) Oversized Content-Length + smuggled valid JSON-RPC body must fail closed and never execute id:999.
    const c2 = spawnMcpClient({}, tmp);
    try {
      c2.child.stdin.write('Content-Length: 99999999\r\n\r\n{"jsonrpc":"2.0","id":999,"method":"ping"}\n');
      const errResp = await c2.next();
      assert.equal(errResp.msg.error.code, -32600);
      const extra = await new Promise((res) => {
        const t = setTimeout(() => res(null), 150);
        c2.next(150).then((v) => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); });
      });
      assert.equal(extra, null, 'smuggled payload must never execute');
    } finally { await c2.close(); }

    // (c) Ordering: slow async call followed immediately by malformed JSON and ping must stay strictly FIFO.
    const slowStub = writeStubScript(tmp, 'slow-ord', `
const fs = require('node:fs'), path = require('node:path');
setTimeout(() => {
  const out = process.argv[process.argv.indexOf('--out-dir') + 1];
  fs.writeFileSync(path.join(out, 'beauty.png'), Buffer.from('${pngBuf(makeSolidFrame(8, 8, 90, 90, 90)).toString('base64')}', 'base64'));
}, 80);
`);
    fs.mkdirSync(path.join(tmp, 'scenes'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'scenes', 'slow.bob'), '// slow\n');
    const slowLauncher = makeMcpLauncher(tmp, slowStub);
    const c3 = spawnMcpClient({}, tmp, slowLauncher);
    try {
      c3.child.stdin.write([
        JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'lookdev_capture', arguments: { target_type: 'bob_script', source: 'scenes/slow.bob', camera_rig_id: 'ORD', channels: ['beauty'] } } }),
        `{"jsonrpc":"2.0","id":99,"method":"ping","pad":"${'z'.repeat(1024 * 1024 + 32)}"}`,
        '{broken-json',
        JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
      ].join('\n') + '\n');
      const r1 = await c3.next(), r2 = await c3.next(), r3 = await c3.next(), r4 = await c3.next();
      assert.equal(r1.msg.id, 10);
      assert.equal(r2.msg.error.code, -32600);
      assert.equal(r3.msg.error.code, -32700);
      assert.equal(r4.msg.id, 11);
    } finally { await c3.close(); }

    // (d) NDJSON line 1 followed by line 2 containing literal \r\n\r\n must not be swallowed by header scan.
    const c4 = spawnMcpClient({}, tmp);
    try {
      const f3Body = '{"jsonrpc":"2.0","id":22,"method":"ping"}';
      c4.child.stdin.write(`{"jsonrpc":"2.0","id":20,"method":"ping"}\n{"jsonrpc":"2.0","id":21,"method":"initialize","params":{"x":"a\\r\\n\\r\\nb"}}\nContent-Length: ${Buffer.byteLength(f3Body, 'utf8')}\r\n\r\n${f3Body}`);
      const f1 = await c4.next(), f2 = await c4.next(), f3 = await c4.next();
      assert.equal(f1.msg.id, 20);
      assert.equal(f2.msg.id, 21);
      assert.equal(f3.msg.id, 22);
    } finally { await c4.close(); }
    negSeen.add('NEG-P1-4-MCP-FRAMING-HARDENING');
  });
});

test('POS-P1-5-SAFE-CHILD-ENV: buildSafeChildEnv strips secret keys and external subprocess never receives parent tokens', async () => {
  const filtered = buildSafeChildEnv({ PATH: '/bin', TMPDIR: '/t', ANTHROPIC_API_KEY: 's', OPENAI_API_KEY: 'o', GITHUB_TOKEN: 'g', AWS_SECRET_ACCESS_KEY: 'a' });
  assert.equal(filtered.PATH, '/bin');
  assert.equal(filtered.TMPDIR, '/t');
  assert.equal(filtered.ANTHROPIC_API_KEY, undefined);
  assert.equal(filtered.OPENAI_API_KEY, undefined);
  assert.equal(filtered.GITHUB_TOKEN, undefined);
  assert.equal(filtered.AWS_SECRET_ACCESS_KEY, undefined);

  const saved = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.ANTHROPIC_API_KEY = 'secret-test';
  process.env.GITHUB_TOKEN = 'ghp_secret';
  try {
    await withTmpCwd(async (tmp) => {
      fs.mkdirSync(path.join(tmp, 'scenes'));
      fs.writeFileSync(path.join(tmp, 'scenes', 'e.bob'), '// env\n');
      const envOut = path.join(tmp, 'child-env.json');
      const envStub = writeStubScript(tmp, 'env-dump', `
const fs = require('node:fs'), path = require('node:path');
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify(process.env));
const out = process.argv[process.argv.indexOf('--out-dir') + 1];
fs.writeFileSync(path.join(out, 'beauty.png'), Buffer.from('${pngBuf(makeSolidFrame(8, 8, 90, 90, 90)).toString('base64')}', 'base64'));
`);
      await captureExternalProcessDriver({
        request: { target_type: 'bob_script', source: 'scenes/e.bob', camera_rig_id: 'ENV-1', channels: ['beauty'] },
        bin: process.execPath, argsBuilder: nodeStubArgs(envStub), workspaceRoot: tmp,
      });
      const childEnv = JSON.parse(fs.readFileSync(envOut, 'utf8'));
      assert.equal(childEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(childEnv.GITHUB_TOKEN, undefined);
      assert.ok(typeof childEnv.PATH === 'string' || typeof childEnv.Path === 'string');
      posSeen.add('POS-P1-5-SAFE-CHILD-ENV');
    });
  } finally {
    if (saved.ANTHROPIC_API_KEY === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.ANTHROPIC_API_KEY;
    if (saved.GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN;
  }
});

test('POS-HEATMAP-ONLY-AUTO-BEAUTY: heatmap-only requests auto-capture beauty source across CDP, bob_script, and blender_py', async () => {
  const cdp = await startMockCdpServer();
  try {
    const cdpRes = await runLookdevCapture({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'HEAT-CDP', channels: ['luminance_heatmap'] },
      driverOptions: { cdpEndpoint: cdp.endpoint, timeoutMs: 3000 },
    });
    assert.equal(cdpRes.pass, true);
    assert.deepEqual(cdpRes.channels, ['luminance_heatmap']);
    assert.equal(cdpRes.contact_sheet.slots[0].channel, 'unused');
    assert.equal(cdpRes.contact_sheet.slots[4].channel, 'luminance_heatmap');
    assert.deepEqual(cdp.navigated, ['http://127.0.0.1:4173/scene']);

    const bobArgs = buildExternalDriverArgs({ target_type: 'bob_script', camera_rig_id: 'H', channels: ['luminance_heatmap'] }, 's.bob', 'out-dir');
    assert.equal(bobArgs[bobArgs.indexOf('--channels') + 1], 'beauty,luminance_heatmap');
    const blArgs = buildExternalDriverArgs({ target_type: 'blender_py', camera_rig_id: 'H', channels: ['luminance_heatmap'] }, 's.py', 'out-dir');
    assert.equal(blArgs[blArgs.indexOf('--channels') + 1], 'beauty,luminance_heatmap');

    await withTmpCwd(async (tmp) => {
      fs.writeFileSync(path.join(tmp, 'scene.bob'), '// scene');
      fs.writeFileSync(path.join(tmp, 'scene.py'), '# scene');
      const beautyFrame = makeSolidFrame(64, 36, 128, 128, 128);
      const falseHeat = makeSolidFrame(64, 36, 255, 255, 255);
      const beautyOnlyScript = `const fs=require('node:fs'),path=require('node:path'),a=process.argv.slice(2),o=a[a.indexOf('--out-dir')+1],cs=a[a.indexOf('--channels')+1].split(',');if(cs.includes('beauty'))fs.writeFileSync(path.join(o,'beauty.png'),Buffer.from(${JSON.stringify(pngBuf(beautyFrame).toString('base64'))},'base64'));`;
      const bobStub = writeStubScript(tmp, 'bob-heat', beautyOnlyScript);
      const bobRes = await runLookdevCapture({
        request: { target_type: 'bob_script', source: 'scene.bob', camera_rig_id: 'HEAT-BOB', channels: ['luminance_heatmap'] },
        driverOptions: { bobBin: process.execPath, bobArgsBuilder: nodeStubArgs(bobStub), workspaceRoot: tmp, timeoutMs: 3000 },
      });
      assert.equal(bobRes.pass, true);
      assert.equal(bobRes.metrics.white_clip_pct, 0);

      const bothScript = `${beautyOnlyScript}fs.writeFileSync(path.join(o,'luminance_heatmap.png'),Buffer.from(${JSON.stringify(pngBuf(falseHeat).toString('base64'))},'base64'));`;
      const blStub = writeStubScript(tmp, 'bl-heat', bothScript);
      const blRes = await runLookdevCapture({
        request: { target_type: 'blender_py', source: 'scene.py', camera_rig_id: 'HEAT-BL', channels: ['luminance_heatmap'] },
        driverOptions: { blenderBin: process.execPath, blenderArgsBuilder: nodeStubArgs(blStub), workspaceRoot: tmp, timeoutMs: 3000 },
      });
      assert.equal(blRes.pass, true);
      assert.equal(blRes.metrics.white_clip_pct, 0);
      assert.equal(blRes.contact_sheet.slots[0].channel, 'unused');
      assert.equal(blRes.contact_sheet.slots[4].channel, 'luminance_heatmap');

      const emptyRes = runLookdevCapture({
        request: { target_type: 'bob_script', source: 'scene.bob', camera_rig_id: 'HEAT-EMPTY', channels: ['luminance_heatmap'] },
        frames: {},
      });
      assert.equal(emptyRes.pass, false);
      assert.equal(emptyRes.errors[0].code, 'MISSING_FRAMES');
    });
    posSeen.add('POS-HEATMAP-ONLY-AUTO-BEAUTY');
  } finally { await cdp.close(); }
});

test('NEG-MCP-NDJSON-SIZE-CAP: oversized complete NDJSON lines rejected before JSON.parse or handler across LF/CRLF/UTF-8/chunk splits', async () => {
  const MAX = 1024 * 1024;
  const basePing = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  const exactLine = `${basePing}${' '.repeat(MAX - basePing.length)}`;
  const overAscii = `${basePing}${' '.repeat(MAX - basePing.length + 1)}`;
  const overUtf8 = `${basePing}${' '.repeat(MAX - basePing.length - 1)}中`;
  const input = new PassThrough(), output = new PassThrough(), received = [], origParse = JSON.parse;
  let outBuf = '', driverCalls = 0, parseCalls = 0;
  output.on('data', (c) => { outBuf += c.toString('utf8'); let nl; while ((nl = outBuf.indexOf('\n')) >= 0) { const line = outBuf.slice(0, nl).trim(); outBuf = outBuf.slice(nl + 1); if (line) received.push(origParse(line)); } });
  const srv = startLookdevMcpStdio({ input, output, drivers: { webgpu_url: () => { driverCalls += 1; throw new Error('must not run'); } } });
  JSON.parse = (...args) => { parseCalls += 1; return origParse(...args); };
  try {
    input.write(`${overAscii}\n${overAscii}\r\n${overUtf8}\n`);
    const half = Buffer.from(' '.repeat(600 * 1024), 'utf8');
    input.write(half); input.write(Buffer.concat([half, Buffer.from('\n')]));
    assert.equal(parseCalls, 0);
    input.write(`${basePing}\n${overAscii}\n${basePing.replace('"id":1', '"id":2')}\n`);
    input.write(`${exactLine.replace('"id":1', '"id":3')}\n${exactLine.replace('"id":1', '"id":4')}\r\n`);
    input.write(Buffer.from(`${exactLine.replace('"id":1', '"id":5')}\r`, 'utf8'));
    input.write(Buffer.from('\n', 'utf8'));
    input.end();
    await srv.done;
  } finally { JSON.parse = origParse; }
  assert.equal(driverCalls, 0);
  assert.equal(parseCalls, 5);
  assert.deepEqual(received.map((m) => (m.error ? m.error.code : m.id)), [-32600, -32600, -32600, -32600, 1, -32600, 2, 3, 4, 5]);
  negSeen.add('NEG-MCP-NDJSON-SIZE-CAP');
});

test('NEG-CDP-FETCH-SSRF-PREFLIGHT: Fetch.requestPaused blocks SSRF pre-flight with BlockedByClient and secondary location.href guard fails closed', async () => {
  // 1) Allowed host request in Fetch.requestPaused gets Fetch.continueRequest and succeeds.
  const cdpAllow = await startMockCdpServer({
    pausedRequests: (url) => [{ requestId: 'req-ok-1', url, resourceType: 'Document' }],
  });
  try {
    const frames = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'F-OK', channels: ['beauty'] },
      cdpEndpoint: cdpAllow.endpoint,
      allowedHosts: ['127.0.0.1'],
      timeoutMs: 3000,
    });
    assert.equal(frames.beauty.width, 64);
    assert.deepEqual(cdpAllow.fetchEnableParams, [{ patterns: [{ urlPattern: '*' }] }]);
    assert.ok(cdpAllow.methods.indexOf('Fetch.enable') < cdpAllow.methods.indexOf('Page.navigate'));
    assert.deepEqual(cdpAllow.fetchActions, [{ method: 'Fetch.continueRequest', requestId: 'req-ok-1' }]);
  } finally { await cdpAllow.close(); }

  // 2) Blocked URLs (location.replace / meta refresh / 302 / bad schemes) call Fetch.failRequest(BlockedByClient),
  // interrupt hanging load fast, preserve INVALID_SOURCE even over ERR_BLOCKED_BY_CLIENT and Log.entryAdded errors, and never screenshot.
  const ssrfCases = [
    { name: 'location-replace-blocked-host', url: 'http://127.0.0.2:9999/secret', hangLoad: true },
    { name: 'meta-refresh-blocked-host', url: 'http://127.0.0.2:9999/meta-secret', navErrorText: null },
    { name: 'http-302-blocked-host-with-nav-err', url: 'http://127.0.0.2:9999/302-secret', navErrorText: 'net::ERR_BLOCKED_BY_CLIENT' },
    { name: 'blocked-with-console-log-noise', url: 'http://127.0.0.2:9999/log-secret', runtimeEvents: [{ method: 'Log.entryAdded', params: { entry: { source: 'network', level: 'error', text: 'Failed to load resource: net::ERR_BLOCKED_BY_CLIENT' } } }] },
    { name: 'file-scheme', url: 'file:///etc/passwd', hangLoad: true },
    { name: 'credentialed-url', url: 'http://user:pass@127.0.0.1:4173/secret', hangLoad: true },
  ];
  for (const c of ssrfCases) {
    const cdp = await startMockCdpServer({
      pausedRequests: (navUrl) => [
        { requestId: 'req-init', url: navUrl, resourceType: 'Document' },
        { requestId: 'req-evil', url: c.url, resourceType: 'Document' },
      ],
      hangLoad: Boolean(c.hangLoad),
      navErrorText: c.navErrorText ?? null,
      runtimeEvents: c.runtimeEvents ?? null,
    });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/start', camera_rig_id: 'F-BLK', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        allowedHosts: ['127.0.0.1'],
        timeoutMs: 5000,
      }), (e) => e.code === 'INVALID_SOURCE', c.name);
      if (c.hangLoad) assert.ok(!cdp.events.includes('Page.loadEventFired'), `${c.name} must abort loaded wait before Page.loadEventFired or timeout`);
      assert.ok(cdp.fetchActions.some((a) => a.method === 'Fetch.failRequest' && a.requestId === 'req-evil' && a.errorReason === 'BlockedByClient'), `${c.name} must call Fetch.failRequest`);
      assert.ok(!cdp.fetchActions.some((a) => a.method === 'Fetch.continueRequest' && a.requestId === 'req-evil'), `${c.name} must never continue blocked request`);
      assert.ok(!cdp.methods.includes('Page.captureScreenshot'), `${c.name} must not capture screenshot`);
    } finally { await cdp.close(); }
  }

  // 3) Secondary defense-in-depth: window.location.href check before Page.captureScreenshot fails closed with INVALID_SOURCE.
  for (const badHref of ['http://127.0.0.2:9999/escaped', 'chrome-error://chromewebdata/', 'about:blank', 'data:text/html,hi', null]) {
    const cdp = await startMockCdpServer({ finalHref: badHref });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'LOC-BLK', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        allowedHosts: ['127.0.0.1'],
        timeoutMs: 3000,
      }), (e) => e.code === 'INVALID_SOURCE', String(badHref));
      assert.ok(!cdp.methods.includes('Page.captureScreenshot'), `badHref=${String(badHref)} must not capture screenshot`);
    } finally { await cdp.close(); }
  }
  negSeen.add('NEG-CDP-FETCH-SSRF-PREFLIGHT');
});

test('NEG-CDP-RUNTIME-ERRORS-FAIL-CLOSED: Runtime.exceptionThrown, unhandledrejection, console.error, and Log.entryAdded fail closed', async () => {
  const errorCases = [
    {
      name: 'sync-exception',
      runtimeEvents: [{ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught', exception: { description: 'Error: boom' } } } }],
      match: 'boom',
    },
    {
      name: 'unhandled-rejection',
      runtimeEvents: [{ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: 'Uncaught (in promise)', exception: { description: 'Error: unhandled-boom' } } } }],
      match: 'unhandled-boom',
    },
    {
      name: 'console-error',
      runtimeEvents: [{ method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ type: 'string', value: 'render-err' }] } }],
      match: 'render-err',
    },
    {
      name: 'log-entry-error',
      runtimeEvents: [{ method: 'Log.entryAdded', params: { entry: { source: 'rendering', level: 'error', text: 'WebGPU device lost' } } }],
      match: 'WebGPU device lost',
    },
    {
      name: 'log-network-non-favicon-404',
      runtimeEvents: [{ method: 'Log.entryAdded', params: { entry: { source: 'network', level: 'error', text: 'Failed to load resource: 404', url: 'http://127.0.0.1:4173/shader.wgsl' } } }],
      match: '404',
    },
  ];
  for (const c of errorCases) {
    const cdp = await startMockCdpServer({ runtimeEvents: c.runtimeEvents });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'RT-ERR', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes(c.match), c.name);
      assert.ok(cdp.methods.includes('Runtime.enable') && cdp.methods.indexOf('Runtime.enable') < cdp.methods.indexOf('Page.navigate'), `${c.name} must enable Runtime before navigate`);
      assert.ok(cdp.methods.includes('Log.enable') && cdp.methods.indexOf('Log.enable') < cdp.methods.indexOf('Page.navigate'), `${c.name} must enable Log before navigate`);
      assert.ok(!cdp.methods.includes('Page.captureScreenshot'), `${c.name} must not capture screenshot`);
    } finally { await cdp.close(); }
  }
  negSeen.add('NEG-CDP-RUNTIME-ERRORS-FAIL-CLOSED');
});

test('POS-CDP-CHANNEL-ISOLATION: benign console/favicon noise passes and prior channel/run errors never leak across runs', async () => {
  let failFirstRun = true;
  const cdp = await startMockCdpServer({
    pausedRequests: (url, ch) => [{ requestId: `req-${ch}`, url, resourceType: 'Document' }],
    runtimeEvents: (_url, ch) => {
      if (failFirstRun && ch === 'beauty') {
        return [{ method: 'Runtime.consoleAPICalled', params: { type: 'error', args: [{ type: 'string', value: 'first-run-only' }] } }];
      }
      return [
        { method: 'Runtime.consoleAPICalled', params: { type: 'log', args: [{ type: 'string', value: `ok-${ch}` }] } },
        { method: 'Runtime.consoleAPICalled', params: { type: 'warning', args: [{ type: 'string', value: 'minor-warn' }] } },
        { method: 'Log.entryAdded', params: { entry: { source: 'network', level: 'error', text: 'Failed to load resource: the server responded with a status of 404 (Not Found)', url: 'http://127.0.0.1:4173/favicon.ico' } } },
      ];
    },
  });
  try {
    await assert.rejects(() => runLookdevCapture({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'ISO-1', channels: ['beauty', 'normal'] },
      driverOptions: { cdpEndpoint: cdp.endpoint, timeoutMs: 3000 },
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('first-run-only'));

    failFirstRun = false;
    const okRes = await runLookdevCapture({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'ISO-2', channels: ['beauty', 'normal', 'depth'] },
      driverOptions: { cdpEndpoint: cdp.endpoint, timeoutMs: 3000 },
    });
    assert.equal(okRes.pass, true);
    assert.deepEqual(okRes.errors, []);
    assert.equal(okRes.contact_sheet.width, 1920);
    assert.equal(okRes.contact_sheet.height, 1080);
    assert.ok(cdp.fetchActions.filter((a) => a.method === 'Fetch.continueRequest').length >= 4);
    posSeen.add('POS-CDP-CHANNEL-ISOLATION');
  } finally { await cdp.close(); }
});

test('NEG-CDP-DISCOVERY-REDIRECT: HTTP 3xx, opaqueredirect, and cross-origin res.url fail closed without following Location', async () => {
  const metaHost = [169, 254, 169, 254].join('.');
  let evilHits = 0;
  const evilServer = http.createServer((_req, res) => {
    evilHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise((res) => evilServer.listen(0, '127.0.0.1', res));
  const evilPort = evilServer.address().port;

  let redirStatus = 302;
  let redirLocation = `http://127.0.0.1:${evilPort}/latest/meta-data/`;
  const redirServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(redirStatus, { location: redirLocation });
      res.end();
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((res) => redirServer.listen(0, '127.0.0.1', res));
  const redirPort = redirServer.address().port;

  try {
    for (const status of [301, 302, 303, 307, 308]) {
      redirStatus = status;
      redirLocation = `http://127.0.0.1:${evilPort}/latest/meta-data/`;
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: `RD-${status}`, channels: ['beauty'] },
        cdpEndpoint: `http://127.0.0.1:${redirPort}`,
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked') && e.message.includes(String(status)), `HTTP ${status}`);
    }
    redirStatus = 302;
    redirLocation = `http://${metaHost}/latest/meta-data/`;
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'RD-META', channels: ['beauty'] },
      cdpEndpoint: `http://127.0.0.1:${redirPort}`,
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked'));
    assert.equal(evilHits, 0, 'CDP discovery must never follow redirect to target server');

    // Verify fetchImpl receives redirect:'manual' and opaqueredirect is rejected.
    let seenRedirectOpt = null;
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'RD-OPQ', channels: ['beauty'] },
      cdpEndpoint: `http://127.0.0.1:${redirPort}`,
      fetchImpl: async (_url, opts) => { seenRedirectOpt = opts?.redirect; return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() }; },
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked'));
    assert.equal(seenRedirectOpt, 'manual');

    // Defense-in-depth: even if a custom fetchImpl ignores redirect:'manual', res.url origin mismatch fails closed.
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'RD-URL', channels: ['beauty'] },
      cdpEndpoint: `http://127.0.0.1:${redirPort}`,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: `http://${metaHost}/json/list`,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => [{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${redirPort}/devtools/page/1` }],
      }),
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked'));
    negSeen.add('NEG-CDP-DISCOVERY-REDIRECT');
  } finally {
    await new Promise((res) => redirServer.close(res));
    await new Promise((res) => evilServer.close(res));
  }
});

test('POS-CDP-CHROMIUM-STDERR-PAGE-TARGET: omitted cdpEndpoint resolves stderr browser WS via /json/list to page target before Page commands', async () => {
  const cdp = await startMockCdpServer();
  try {
    if (process.platform !== 'win32') {
      await withTmpCwd(async (tmp) => {
        const fakeChrome = path.join(tmp, 'fake-chromium');
        const halfA = `DevTools listening on ws://127.0.0.1:${String(cdp.port).slice(0, 2)}`;
        const halfB = `${String(cdp.port).slice(2)}/devtools/browser/spawn-mock\n`;
        fs.writeFileSync(fakeChrome, `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(halfA)});\nsetTimeout(() => process.stderr.write(${JSON.stringify(halfB)}), 20);\nsetInterval(() => {}, 1000);\n`);
        fs.chmodSync(fakeChrome, 0o755);
        const frames = await captureWebgpuUrlCdp({
          request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'SPAWN-1', channels: ['beauty'] },
          chromiumBin: fakeChrome,
          allowedHosts: ['127.0.0.1'],
          timeoutMs: 5000,
        });
        assert.equal(frames.beauty.width, 64);
        assert.equal(frames.beauty.height, 36);
        assert.equal(cdp.discoveryHits, 1);
        assert.deepEqual(cdp.wsPaths, ['/devtools/page/1']);
        assert.ok(cdp.methods.indexOf('Network.enable') >= 0 && cdp.methods.indexOf('Page.enable') >= 0 && cdp.methods.indexOf('Page.navigate') >= 0);
      });
    } else {
      const frames = await captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'SPAWN-WIN', channels: ['beauty'] },
        cdpEndpoint: cdp.browserEndpoint,
        allowedHosts: ['127.0.0.1'],
        timeoutMs: 5000,
      });
      assert.equal(frames.beauty.width, 64);
      assert.equal(cdp.discoveryHits, 1);
      assert.deepEqual(cdp.wsPaths, ['/devtools/page/1']);
    }
    posSeen.add('POS-CDP-CHROMIUM-STDERR-PAGE-TARGET');
  } finally { await cdp.close(); }
});

test('NEG-CDP-BROWSER-WS-AND-BAD-TARGET: ambiguous/browser WS paths require /json/list and non-page or disallowed target WS fails closed', async () => {
  const cdpNoPage = await startMockCdpServer({ noPageTargets: true });
  try {
    for (const suffix of ['/devtools/browser/abc', '/DEVTOOLS/BROWSER/abc', '/devtools/browser', '/devtools/%62rowser/abc', '/']) {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'BWS-NP', channels: ['beauty'] },
        cdpEndpoint: `ws://127.0.0.1:${cdpNoPage.port}${suffix}`,
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('no CDP page target'), suffix);
    }
    assert.equal(cdpNoPage.discoveryHits, 5);
    assert.deepEqual(cdpNoPage.wsPaths, []);
  } finally { await cdpNoPage.close(); }

  const metaHost = [169, 254, 169, 254].join('.');
  const badTargets = [
    { name: 'browser-ws-target', makeUrl: (p) => `ws://127.0.0.1:${p}/devtools/browser/evil`, match: 'not a page target' },
    { name: 'meta-host-target', makeUrl: (p) => `ws://${metaHost}:${p}/devtools/page/1`, match: 'origin mismatch' },
    { name: 'wrong-port-target', makeUrl: (p) => `ws://127.0.0.1:${p + 1}/devtools/page/1`, match: 'origin mismatch' },
    { name: 'dotdot-target', makeUrl: (p) => `ws://127.0.0.1:${p}/devtools/page/..`, match: 'not a page target' },
    { name: 'localhost-mismatch', makeUrl: (p) => `ws://localhost:${p}/devtools/page/1`, match: 'origin mismatch' },
  ];
  for (const bt of badTargets) {
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const p = server.address().port;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: bt.makeUrl(p) }]));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const p = server.address().port;
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'BAD-TGT', channels: ['beauty'] },
        cdpEndpoint: `ws://127.0.0.1:${p}/devtools/browser/mock`,
        allowedHosts: ['127.0.0.1'],
        timeoutMs: 3000,
      }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes(bt.match), bt.name);
    } finally { await new Promise((res) => server.close(res)); }
  }
  negSeen.add('NEG-CDP-BROWSER-WS-AND-BAD-TARGET');
});

test('POS-DEVTOOLS-LOOPBACK-DECOUPLED-FROM-PAGE-HOSTS: local loopback DevTools discovery succeeds even when page allowedHosts excludes loopback', async () => {
  const cdp = await startMockCdpServer({
    pausedRequests: (url) => [{ requestId: 'req-ext-doc', url, resourceType: 'Document' }],
  });
  try {
    const pageHosts = ['assets.example.test'];
    // 1) Local spawned Chromium path: stderr loopback WS -> /json/list -> page WS must NOT be blocked by non-loopback page allowedHosts.
    if (process.platform !== 'win32') {
      await withTmpCwd(async (tmp) => {
        const fakeChrome = path.join(tmp, 'fake-chromium-decoupled');
        const line = `DevTools listening on ws://127.0.0.1:${cdp.port}/devtools/browser/decoupled\n`;
        fs.writeFileSync(fakeChrome, `#!/usr/bin/env node\nprocess.stderr.write(${JSON.stringify(line)});\nsetInterval(() => {}, 1000);\n`);
        fs.chmodSync(fakeChrome, 0o755);
        const frames = await captureWebgpuUrlCdp({
          request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'DECOUPLED-SPAWN', channels: ['beauty'] },
          chromiumBin: fakeChrome,
          allowedHosts: pageHosts,
          timeoutMs: 5000,
        });
        assert.equal(frames.beauty.width, 64);
        assert.equal(frames.beauty.height, 36);
        assert.equal(cdp.discoveryHits, 1);
        assert.deepEqual(cdp.wsPaths, ['/devtools/page/1']);
        assert.deepEqual(cdp.navigated, ['https://assets.example.test/scene']);
      });
    }

    // 2) Explicit loopback cdpEndpoint is also decoupled from non-loopback page allowedHosts.
    const hitsBefore = cdp.discoveryHits;
    const framesExplicit = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'DECOUPLED-EP', channels: ['beauty'] },
      cdpEndpoint: cdp.browserEndpoint,
      allowedHosts: pageHosts,
      timeoutMs: 5000,
    });
    assert.equal(framesExplicit.beauty.width, 64);
    assert.equal(cdp.discoveryHits, hitsBefore + 1);
    assert.ok(cdp.fetchActions.every((a) => a.method === 'Fetch.continueRequest'));

    // 3) IPv6 loopback [::1] DevTools discovery also succeeds when page allowedHosts excludes loopback.
    let ipv6FetchUrl = null;
    let ipv6WsUrl = null;
    class MockIpv6Ws {
      constructor(url) {
        ipv6WsUrl = url;
        this._listeners = new Map();
        queueMicrotask(() => this._emit('open', {}));
      }
      addEventListener(ev, fn) {
        const list = this._listeners.get(ev) ?? [];
        list.push(fn);
        this._listeners.set(ev, list);
      }
      _emit(ev, data) { for (const fn of this._listeners.get(ev) ?? []) fn(data); }
      send(raw) {
        const msg = JSON.parse(raw);
        const reply = (obj) => queueMicrotask(() => this._emit('message', { data: JSON.stringify(obj) }));
        if (msg.method === 'Page.navigate') {
          reply({ id: msg.id, result: { frameId: '1' } });
          reply({ method: 'Network.responseReceived', params: { frameId: '1', type: 'Document', response: { status: 200 } } });
          reply({ method: 'Page.loadEventFired', params: { timestamp: 1 } });
        } else if (msg.method === 'Runtime.evaluate') {
          const val = msg.params?.expression === 'String(window.location.href)' ? 'https://assets.example.test/scene' : true;
          reply({ id: msg.id, result: { result: { type: typeof val, value: val } } });
        } else if (msg.method === 'Page.captureScreenshot') {
          reply({ id: msg.id, result: { data: pngBuf(makeSceneFrame(64, 36, 0)).toString('base64') } });
        } else {
          reply({ id: msg.id, result: {} });
        }
      }
      close() {}
    }
    const framesV6 = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'DECOUPLED-V6', channels: ['beauty'] },
      cdpEndpoint: 'ws://[::1]:9222/devtools/browser/v6',
      allowedHosts: pageHosts,
      fetchImpl: async (url, opts) => {
        ipv6FetchUrl = url;
        assert.equal(opts?.redirect, 'manual');
        return {
          status: 200,
          ok: true,
          url,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://[::1]:9222/devtools/page/v6-1' }],
        };
      },
      WebSocketImpl: MockIpv6Ws,
      timeoutMs: 3000,
    });
    assert.equal(framesV6.beauty.width, 64);
    assert.equal(ipv6FetchUrl, 'http://[::1]:9222/json/list');
    assert.equal(ipv6WsUrl, 'ws://[::1]:9222/devtools/page/v6-1');
    posSeen.add('POS-DEVTOOLS-LOOPBACK-DECOUPLED-FROM-PAGE-HOSTS');
  } finally { await cdp.close(); }
});

test('NEG-DEVTOOLS-LOOPBACK-NON-LOOPBACK-REJECTED: non-loopback or mismatched DevTools targets fail closed even when in page allowedHosts', async () => {
  const pageHosts = ['assets.example.test'];

  // 1) Explicit non-loopback cdpEndpoint matching page allowedHosts must STILL be rejected unless cdpAllowedHosts explicitly permits it.
  await assert.rejects(() => captureWebgpuUrlCdp({
    request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-CDP-HOST', channels: ['beauty'] },
    cdpEndpoint: 'http://assets.example.test:9222',
    allowedHosts: pageHosts,
    timeoutMs: 3000,
  }), (e) => e.code === 'INVALID_SOURCE' && e.message.includes('SSRF blocked CDP host'));

  // 2) Invalid non-array cdpAllowedHosts fails closed with INVALID_REQUEST.
  await assert.rejects(() => captureWebgpuUrlCdp({
    request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-CDP-ARR', channels: ['beauty'] },
    cdpEndpoint: 'http://127.0.0.1:9222',
    allowedHosts: pageHosts,
    cdpAllowedHosts: '127.0.0.1',
    timeoutMs: 3000,
  }), (e) => e.code === 'INVALID_REQUEST' && e.message.includes('cdpAllowedHosts'));

  // 3) Local spawned Chromium emitting non-loopback stderr WS fails closed even if host is in BOTH allowedHosts and cdpAllowedHosts.
  if (process.platform !== 'win32') {
    await withTmpCwd(async (tmp) => {
      const evilChrome = path.join(tmp, 'evil-chromium');
      fs.writeFileSync(evilChrome, '#!/usr/bin/env node\nprocess.stderr.write("DevTools listening on ws://assets.example.test:9222/devtools/browser/evil\\n");\nsetInterval(() => {}, 1000);\n');
      fs.chmodSync(evilChrome, 0o755);
      let fetched = false;
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-SPAWN-EXT', channels: ['beauty'] },
        chromiumBin: evilChrome,
        allowedHosts: pageHosts,
        cdpAllowedHosts: pageHosts,
        fetchImpl: async () => { fetched = true; throw new Error('must not fetch'); },
        timeoutMs: 3000,
      }), (e) => e.code === 'INVALID_SOURCE' && e.message.includes('non-loopback local CDP host'));
      assert.equal(fetched, false);
    });
  }

  // 4) Discovery returning webSocketDebuggerUrl pointing to page-allowed external host or non-same-origin loopback (127.0.0.2) fails closed.
  const badDiscoveries = [
    { name: 'ws-to-page-allowed-host', ws: (p) => `ws://assets.example.test:${p}/devtools/page/1`, match: 'origin mismatch' },
    { name: 'ws-to-127-0-0-2', ws: (p) => `ws://127.0.0.2:${p}/devtools/page/1`, match: 'origin mismatch' },
  ];
  for (const bd of badDiscoveries) {
    const srv = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: bd.ws(srv.address().port) }]));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    const p = srv.address().port;
    try {
      if (process.platform !== 'win32') {
        await withTmpCwd(async (tmp) => {
          const fakeChrome = path.join(tmp, `fake-chrome-${bd.name}`);
          fs.writeFileSync(fakeChrome, `#!/usr/bin/env node\nprocess.stderr.write("DevTools listening on ws://127.0.0.1:${p}/devtools/browser/1\\n");\nsetInterval(() => {}, 1000);\n`);
          fs.chmodSync(fakeChrome, 0o755);
          await assert.rejects(() => captureWebgpuUrlCdp({
            request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-DISC-WS', channels: ['beauty'] },
            chromiumBin: fakeChrome,
            allowedHosts: ['assets.example.test', '127.0.0.1'],
            timeoutMs: 3000,
          }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes(bd.match), bd.name);
        });
      } else {
        await assert.rejects(() => captureWebgpuUrlCdp({
          request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-DISC-WS-WIN', channels: ['beauty'] },
          cdpEndpoint: `ws://127.0.0.1:${p}/devtools/browser/1`,
          allowedHosts: ['assets.example.test', '127.0.0.1'],
          timeoutMs: 3000,
        }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes(bd.match), bd.name);
      }
    } finally { await new Promise((res) => srv.close(res)); }
  }

  // 5) Discovery redirect or res.url pivot to page-allowed external host or 127.0.0.2 fails closed.
  for (const pivotUrl of ['http://assets.example.test:9222/json/list', 'http://127.0.0.2:9222/json/list']) {
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'NEG-DISC-PIVOT', channels: ['beauty'] },
      cdpEndpoint: 'http://127.0.0.1:9222',
      allowedHosts: ['assets.example.test', '127.0.0.1'],
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        url: pivotUrl,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }],
      }),
      timeoutMs: 3000,
    }), (e) => e.code === 'DRIVER_FAILED' && e.message.includes('redirect blocked'), pivotUrl);
  }
  negSeen.add('NEG-DEVTOOLS-LOOPBACK-NON-LOOPBACK-REJECTED');
});

test('POS-FETCH-PAUSED-ALLOWS-BLOB-DATA-ABOUT-BLANK: Fetch.requestPaused continues blob:, data:, and about:blank without triggering ssrfErr', async () => {
  const largeDataUri = `data:image/png;base64,${'A'.repeat(2048)}`;
  const cdpLocal = await startMockCdpServer({
    pausedRequests: (navUrl) => [
      { requestId: 'req-main', url: navUrl, resourceType: 'Document' },
      { requestId: 'req-blob-http', url: 'blob:http://127.0.0.1:1234/abc', resourceType: 'Script' },
      { requestId: 'req-blob-null', url: 'blob:null/uuid', resourceType: 'Fetch' },
      { requestId: 'req-data-small', url: 'data:image/png;base64,AAAA', resourceType: 'Image' },
      { requestId: 'req-data-large', url: largeDataUri, resourceType: 'Image' },
      { requestId: 'req-about-blank', url: 'about:blank', resourceType: 'Document' },
    ],
  });
  try {
    const frames = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'LOCAL-SUB', channels: ['beauty'] },
      cdpEndpoint: cdpLocal.endpoint,
      timeoutMs: 5000,
    });
    assert.equal(frames.beauty.width, 64);
    assert.equal(frames.beauty.height, 36);
    assert.deepEqual(cdpLocal.fetchActions.filter((a) => a.method === 'Fetch.failRequest'), []);
    assert.deepEqual(
      cdpLocal.fetchActions.filter((a) => a.method === 'Fetch.continueRequest').map((a) => a.requestId),
      ['req-main', 'req-blob-http', 'req-blob-null', 'req-data-small', 'req-data-large', 'req-about-blank'],
    );
  } finally { await cdpLocal.close(); }

  // Also verify with non-loopback page allowedHosts + matching https blob origin.
  const cdpExt = await startMockCdpServer({
    pausedRequests: (navUrl) => [
      { requestId: 'ext-main', url: navUrl, resourceType: 'Document' },
      { requestId: 'ext-blob-https', url: 'blob:https://assets.example.test/550e8400-e29b-41d4-a716-446655440000', resourceType: 'Script' },
      { requestId: 'ext-blob-null', url: 'blob:null/worker-1', resourceType: 'Script' },
      { requestId: 'ext-data', url: 'data:application/javascript;base64,Y29uc29sZS5sb2coMSk=', resourceType: 'Script' },
      { requestId: 'ext-blank', url: 'about:blank', resourceType: 'Document' },
    ],
  });
  try {
    const frames = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'EXT-LOCAL-SUB', channels: ['beauty'] },
      cdpEndpoint: cdpExt.endpoint,
      allowedHosts: ['assets.example.test'],
      timeoutMs: 5000,
    });
    assert.equal(frames.beauty.width, 64);
    assert.deepEqual(cdpExt.fetchActions.filter((a) => a.method === 'Fetch.failRequest'), []);
    assert.equal(cdpExt.fetchActions.filter((a) => a.method === 'Fetch.continueRequest').length, 5);
  } finally { await cdpExt.close(); }

  assert.equal(classifyPausedRequestUrl('blob:http://127.0.0.1:1234/abc'), 'browser_local');
  assert.equal(classifyPausedRequestUrl('blob:null/uuid'), 'browser_local');
  assert.equal(classifyPausedRequestUrl('data:image/png;base64,AAAA'), 'browser_local');
  assert.equal(classifyPausedRequestUrl('about:blank'), 'browser_local');
  posSeen.add('POS-FETCH-PAUSED-ALLOWS-BLOB-DATA-ABOUT-BLANK');
});

test('NEG-FETCH-PAUSED-BLOCKS-DANGEROUS-SCHEMES-AND-BAD-HTTP: dangerous schemes, malformed non-network URLs, and disallowed network hosts fail closed', async () => {
  const metaHost = [169, 254, 169, 254].join('.');
  const blockedUrls = [
    'file:///etc/passwd',
    'chrome://settings',
    'chrome-extension://abcdef/inject.js',
    'devtools://devtools/bundled/inspector.html',
    'ftp://127.0.0.1/secret',
    'view-source:http://127.0.0.1:4173/scene',
    'filesystem:http://127.0.0.1:4173/temporary/a.png',
    'javascript:alert(1)',
    'about:srcdoc',
    'about:config',
    'about:blank?x=1',
    'about:blank#x',
    'blob:',
    'blob:file:///etc/passwd',
    'blob:chrome://settings/1',
    'blob:https://evil.example.com/uuid',
    'blob:http://user:pass@127.0.0.1:4173/uuid',
    'blob:null/',
    'blob:null/..',
    'data:no-comma-malformed',
    `http://${metaHost}/latest/meta-data`,
    'https://evil.example.com/x',
    'ws://evil.example.com/sock',
    `wss://${metaHost}/sock`,
    'http://user:pass@127.0.0.1:4173/x',
    'not-a-valid-url',
    '',
  ];
  for (const badUrl of blockedUrls) {
    const cdp = await startMockCdpServer({
      pausedRequests: (navUrl) => [
        { requestId: 'req-ok', url: navUrl, resourceType: 'Document' },
        { requestId: 'req-bad', url: badUrl, resourceType: 'Fetch' },
      ],
      hangLoad: true,
    });
    try {
      await assert.rejects(() => captureWebgpuUrlCdp({
        request: { target_type: 'webgpu_url', source: 'http://127.0.0.1:4173/scene', camera_rig_id: 'BLK-SCHEME', channels: ['beauty'] },
        cdpEndpoint: cdp.endpoint,
        allowedHosts: ['127.0.0.1'],
        timeoutMs: 3000,
      }), (e) => e.code === 'INVALID_SOURCE', badUrl || '<empty>');
      assert.ok(cdp.fetchActions.some((a) => a.method === 'Fetch.failRequest' && a.requestId === 'req-bad' && a.errorReason === 'BlockedByClient'), `${badUrl} must failRequest`);
      assert.ok(!cdp.fetchActions.some((a) => a.method === 'Fetch.continueRequest' && a.requestId === 'req-bad'), `${badUrl} must not continueRequest`);
      assert.ok(!cdp.methods.includes('Page.captureScreenshot'), `${badUrl} must not screenshot`);
    } finally { await cdp.close(); }
  }

  // Main-frame navigation entrypoints must still reject blob:, data:, about:blank, and ws:.
  for (const nonNavUrl of ['blob:http://127.0.0.1:1234/abc', 'data:image/png;base64,AAAA', 'about:blank', 'ws://127.0.0.1:4173/']) {
    assert.throws(() => validateCaptureRequest({ target_type: 'webgpu_url', source: nonNavUrl, camera_rig_id: 'NON-NAV' }), (e) => e.code === 'INVALID_SOURCE', nonNavUrl);
    await assert.rejects(() => captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: nonNavUrl, camera_rig_id: 'NON-NAV', channels: ['beauty'] },
      timeoutMs: 2000,
    }), (e) => e.code === 'INVALID_SOURCE', nonNavUrl);
  }
  negSeen.add('NEG-FETCH-PAUSED-BLOCKS-DANGEROUS-SCHEMES-AND-BAD-HTTP');
});

test('POS-FETCH-PAUSED-ALLOWS-CONFIGURED-HTTP-HOST: Fetch.requestPaused continues configured http/https/ws/wss hosts', async () => {
  const allowedHosts = ['assets.example.test', 'cdn.example.test'];
  const cdp = await startMockCdpServer({
    pausedRequests: (navUrl) => [
      { requestId: 'req-doc', url: navUrl, resourceType: 'Document' },
      { requestId: 'req-http', url: 'http://cdn.example.test/textures/albedo.png', resourceType: 'Image' },
      { requestId: 'req-https', url: 'https://cdn.example.test/shaders/pbr.wgsl', resourceType: 'Fetch' },
      { requestId: 'req-ws', url: 'ws://assets.example.test/hmr', resourceType: 'WebSocket' },
      { requestId: 'req-wss', url: 'wss://cdn.example.test/stream', resourceType: 'WebSocket' },
    ],
  });
  try {
    const frames = await captureWebgpuUrlCdp({
      request: { target_type: 'webgpu_url', source: 'https://assets.example.test/scene', camera_rig_id: 'CFG-HTTP', channels: ['beauty'] },
      cdpEndpoint: cdp.endpoint,
      allowedHosts,
      timeoutMs: 5000,
    });
    assert.equal(frames.beauty.width, 64);
    assert.deepEqual(cdp.fetchActions.filter((a) => a.method === 'Fetch.failRequest'), []);
    assert.deepEqual(
      cdp.fetchActions.filter((a) => a.method === 'Fetch.continueRequest').map((a) => a.requestId),
      ['req-doc', 'req-http', 'req-https', 'req-ws', 'req-wss'],
    );
    assert.equal(classifyPausedRequestUrl('https://cdn.example.test/shaders/pbr.wgsl', allowedHosts), 'network');
    assert.equal(classifyPausedRequestUrl('wss://cdn.example.test/stream', allowedHosts), 'network');
    posSeen.add('POS-FETCH-PAUSED-ALLOWS-CONFIGURED-HTTP-HOST');
  } finally { await cdp.close(); }
});
