// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Targeted regression tests for PR #334 R2-INC P1-4 and P1-5 in mcp-server.mjs.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MAX_FRAME,
  createGateMcpHandler,
  startGateMcpStdio,
} from '../mcp-server.mjs';
import { gateInspectWebgpuScene } from '../webgpu-gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(HERE, '..', 'mcp-server.mjs');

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

function collectRefs(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out);
    return out;
  }
  if (node !== null && typeof node === 'object') {
    if (typeof node.$ref === 'string') out.push(node.$ref);
    for (const v of Object.values(node)) collectRefs(v, out);
  }
  return out;
}

function resolveLocalRef(rootSchema, node) {
  let cur = node;
  const seen = new Set();
  while (cur && typeof cur === 'object' && typeof cur.$ref === 'string') {
    assert.ok(cur.$ref.startsWith('#/$defs/'), `unexpected external ref: ${cur.$ref}`);
    const name = cur.$ref.slice('#/$defs/'.length);
    assert.ok(!seen.has(name), `cyclic ref: ${name}`);
    seen.add(name);
    assert.ok(
      rootSchema.$defs && Object.hasOwn(rootSchema.$defs, name) && typeof rootSchema.$defs[name] === 'object' && rootSchema.$defs[name] !== null,
      `dangling $ref ${cur.$ref} not defined in local $defs`,
    );
    cur = rootSchema.$defs[name];
  }
  return cur;
}

function validateSelfContainedSchema(rootSchema, value, node = rootSchema) {
  const s = resolveLocalRef(rootSchema, node);
  if (s.oneOf) return s.oneOf.some(branch => validateSelfContainedSchema(rootSchema, value, branch));
  if (s.enum && !s.enum.includes(value)) return false;
  if (s.type === 'string') {
    if (typeof value !== 'string') return false;
    if (s.minLength !== undefined && value.length < s.minLength) return false;
    if (s.maxLength !== undefined && value.length > s.maxLength) return false;
    return true;
  }
  if (s.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (s.exclusiveMinimum !== undefined && value <= s.exclusiveMinimum) return false;
    if (s.maximum !== undefined && value > s.maximum) return false;
    return true;
  }
  if (s.type === 'integer') {
    if (!Number.isInteger(value)) return false;
    if (s.minimum !== undefined && value < s.minimum) return false;
    if (s.maximum !== undefined && value > s.maximum) return false;
    return true;
  }
  if (s.type === 'array') {
    if (!Array.isArray(value)) return false;
    if (s.minItems !== undefined && value.length < s.minItems) return false;
    if (s.maxItems !== undefined && value.length > s.maxItems) return false;
    return s.items ? value.every(item => validateSelfContainedSchema(rootSchema, item, s.items)) : true;
  }
  if (s.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    for (const req of s.required || []) if (!Object.hasOwn(value, req)) return false;
    const props = s.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        if (!validateSelfContainedSchema(rootSchema, v, props[k])) return false;
      } else if (s.additionalProperties === false) {
        return false;
      }
    }
    return true;
  }
  return true;
}

test('P1-4: malformed, non-safe-int, negative, and > DEFAULT_MAX_FRAME Content-Length fail closed immediately without skipBytes DoS', async () => {
  const cases = [
    ['huge non-safe-int (99999999999999999999999)', 'Content-Length: 99999999999999999999999\r\n\r\n', 'Invalid Content-Length'],
    ['scientific notation / Infinity (1e309)', 'Content-Length: 1e309\r\n\r\n', 'Invalid Content-Length'],
    ['MAX_SAFE_INTEGER + 2 (9007199254740993)', 'Content-Length: 9007199254740993\r\n\r\n', 'Invalid Content-Length'],
    ['negative (-1)', 'Content-Length: -1\r\n\r\n', 'Invalid Content-Length'],
    ['duplicate Content-Length headers', 'Content-Length: 10\r\nContent-Length: 20\r\n\r\n', 'Invalid Content-Length'],
    ['DEFAULT_MAX_FRAME + 1', `Content-Length: ${DEFAULT_MAX_FRAME + 1}\r\n\r\n`, 'Frame too large'],
  ];

  for (const [label, header, expectedMsg] of cases) {
    const inp = new PassThrough();
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));

    // Do NOT call inp.end(): fail-closed abort must resolve immediately without waiting for EOF or skipBytes.
    const done = startGateMcpStdio({ input: inp, output: out });
    inp.write(Buffer.from(header, 'ascii'));
    // Follow with a valid ping frame to prove stream parsing stopped fail-closed and did not stay locked or desynced.
    inp.write(encodeCl({ jsonrpc: '2.0', id: 77, method: 'ping' }));

    let timer;
    await Promise.race([
      done.finally(() => clearTimeout(timer)),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`hung on ${label}`)), 5000); }),
    ]);

    const msgs = parseClFrames(Buffer.concat(chunks));
    assert.equal(msgs.length, 1, `${label}: expected exactly 1 error reply and closed stream, got ${JSON.stringify(msgs)}`);
    assert.equal(msgs[0].error.code, -32600, `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(msgs[0].error.message, expectedMsg, `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(inp.listenerCount('data'), 0, `${label}: input stream must be detached after fail-closed abort`);
  }

  // Real subprocess test: open stdin (never ended) still exits promptly on DEFAULT_MAX_FRAME + 1 and non-safe-int.
  for (const rawHeader of [
    'Content-Length: 99999999999999999999999\r\n\r\n',
    `Content-Length: ${DEFAULT_MAX_FRAME + 1}\r\n\r\n`,
  ]) {
    const res = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_BIN], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const out = [], err = [];
      const guard = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`subprocess hung on ${rawHeader.trim()}`));
      }, 2000);
      child.stdout.on('data', c => out.push(c));
      child.stderr.on('data', c => err.push(c));
      child.on('error', e => { clearTimeout(guard); reject(e); });
      child.on('close', code => {
        clearTimeout(guard);
        resolve({ code, msgs: parseClFrames(Buffer.concat(out)), stderr: Buffer.concat(err).toString('utf8') });
      });
      child.stdin.write(Buffer.from(rawHeader, 'ascii'));
    });
    assert.equal(res.code, 0, res.stderr);
    assert.equal(res.msgs.length, 1, JSON.stringify(res.msgs));
    assert.equal(res.msgs[0].error.code, -32600);
  }
});

test('P1-5: tools/list returns self-contained inputSchema and outputSchema with zero dangling #/$defs/* references', async () => {
  const handle = createGateMcpHandler();
  const directResp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

  // Also verify via real stdio transport.
  const inp = new PassThrough();
  const out = new PassThrough();
  const chunks = [];
  out.on('data', c => chunks.push(c));
  const done = startGateMcpStdio({ input: inp, output: out });
  inp.write(encodeCl({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  inp.end();
  await done;
  const stdioResp = parseClFrames(Buffer.concat(chunks))[0];

  for (const resp of [directResp, stdioResp]) {
    const tools = resp?.result?.tools;
    assert.ok(Array.isArray(tools) && tools.length === 2, `unexpected tools: ${JSON.stringify(tools)}`);

    for (const tool of tools) {
      for (const schemaKey of ['inputSchema', 'outputSchema']) {
        const schema = tool[schemaKey];
        assert.ok(schema && typeof schema === 'object', `${tool.name}.${schemaKey} missing`);
        const refs = collectRefs(schema);
        assert.ok(refs.length > 0, `${tool.name}.${schemaKey} expected local $ref definitions`);
        for (const ref of refs) {
          assert.ok(ref.startsWith('#/$defs/'), `${tool.name}.${schemaKey} non-local $ref: ${ref}`);
          const defName = ref.slice('#/$defs/'.length);
          assert.ok(
            schema.$defs && Object.hasOwn(schema.$defs, defName) && typeof schema.$defs[defName] === 'object' && schema.$defs[defName] !== null,
            `${tool.name}.${schemaKey} has dangling $ref ${ref}`,
          );
        }
      }
    }

    // Concrete self-contained validation using ONLY each tool's standalone inputSchema (no outer schema document).
    const glbTool = tools.find(t => t.name === 'gate_inspect_glb');
    const gpuTool = tools.find(t => t.name === 'gate_inspect_webgpu_scene');
    assert.ok(glbTool && gpuTool);

    assert.equal(
      validateSelfContainedSchema(glbTool.inputSchema, { path: '/tmp/hero.glb', budget_profile: 'web_hero' }),
      true,
    );
    assert.equal(
      validateSelfContainedSchema(glbTool.inputSchema, { path: '/tmp/hero.glb', budget_profile: 'unknown_profile' }),
      false,
    );

    assert.equal(
      validateSelfContainedSchema(gpuTool.inputSchema, {
        url: 'http://127.0.0.1:8080/scene.html',
        budget_profile: 'mobile_safe',
        camera_presets: ['hero', { name: 'closeup', position: [0, 1, 2], target: [0, 0.5, 0], fov_deg: 45 }],
        min_fps: 55,
      }),
      true,
    );
    assert.equal(
      validateSelfContainedSchema(gpuTool.inputSchema, {
        url: 'http://127.0.0.1:8080/scene.html',
        camera_presets: [{ name: 'bad', position: [0, 1], target: [0, 0, 0] }],
      }),
      false,
    );
  }
});

test('P1-6: single-chunk oversized header (>4096B) with delimiter aborts stream fail-closed without executing body or follow-up frames', async () => {
  const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'ping' });
  const cases = [
    ['16 KiB single-chunk header', `Content-Length: ${Buffer.byteLength(pingBody)}\r\nX-Pad: ${'A'.repeat(16 * 1024)}\r\n\r\n${pingBody}`],
    ['512 KiB single-chunk header', `Content-Length: ${Buffer.byteLength(pingBody)}\r\nX-Pad: ${'B'.repeat(512 * 1024)}\r\n\r\n${pingBody}`],
  ];

  for (const [label, payload] of cases) {
    const inp = new PassThrough();
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));

    // Do NOT call inp.end(): abortStream must immediately detach and resolve.
    const done = startGateMcpStdio({ input: inp, output: out });
    inp.write(Buffer.from(payload, 'ascii'));
    inp.write(encodeCl({ jsonrpc: '2.0', id: 102, method: 'ping' }));

    let timer;
    await Promise.race([
      done.finally(() => clearTimeout(timer)),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`hung on ${label}`)), 5000); }),
    ]);

    const rawOut = Buffer.concat(chunks);
    const msgs = parseClFrames(rawOut);
    assert.equal(msgs.length, 1, `${label}: expected single abort error, got ${JSON.stringify(msgs)}`);
    assert.equal(msgs[0].error.code, -32600, `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(msgs[0].error.message, 'Frame header too large', `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(inp.listenerCount('data'), 0, `${label}: input listener must be detached`);
    assert.doesNotMatch(rawOut.toString('utf8'), /"id":(?:101|102)/, `${label}: body/follow-up frame must never execute`);
  }

  // Real subprocess stdio verification for single-chunk oversized header.
  const subPayload = `Content-Length: ${Buffer.byteLength(pingBody)}\r\nX-Pad: ${'C'.repeat(8192)}\r\n\r\n${pingBody}`;
  const sub = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_BIN], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    const guard = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      reject(new Error('subprocess hung on single-chunk oversized header'));
    }, 5000);
    child.stdout.on('data', c => out.push(c));
    child.stderr.on('data', c => err.push(c));
    child.on('error', e => { clearTimeout(guard); reject(e); });
    child.on('close', code => {
      clearTimeout(guard);
      const rawOut = Buffer.concat(out);
      resolve({ code, rawOut, msgs: parseClFrames(rawOut), stderr: Buffer.concat(err).toString('utf8') });
    });
    child.stdin.write(Buffer.from(subPayload, 'ascii'));
  });
  assert.equal(sub.code, 0, sub.stderr);
  assert.equal(sub.msgs.length, 1, JSON.stringify(sub.msgs));
  assert.equal(sub.msgs[0].error.code, -32600);
  assert.equal(sub.msgs[0].error.message, 'Frame header too large');
  assert.doesNotMatch(sub.rawOut.toString('utf8'), /"id":101/);
});

test('P1-7: chunked oversized header aborts stream fail-closed and blocks trailing NDJSON smuggling (id:666)', async () => {
  const smuggled = '{"jsonrpc":"2.0","id":666,"method":"ping"}\n';
  const cases = [
    [
      'over-cap first chunk followed by newline + NDJSON id:666',
      [`Content-Length: 2\r\nX-Pad: ${'A'.repeat(4200)}`, `\n${smuggled}`],
    ],
    [
      'split header crossing cap with inline newline + NDJSON id:666 in second chunk',
      [`Content-Length: 2\r\nX-Pad: ${'A'.repeat(2048)}`, `${'B'.repeat(2200)}\n${smuggled}`],
    ],
    [
      'split header crossing cap with delimiter + NDJSON id:666 in second chunk',
      [`Content-Length: 2\r\nX-Pad: ${'A'.repeat(2048)}`, `${'B'.repeat(2200)}\r\n\r\n{}\n${smuggled}`],
    ],
  ];

  for (const [label, parts] of cases) {
    const inp = new PassThrough();
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c));

    const done = startGateMcpStdio({ input: inp, output: out });
    for (const part of parts) inp.write(Buffer.from(part, 'ascii'));

    let timer;
    await Promise.race([
      done.finally(() => clearTimeout(timer)),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`hung on ${label}`)), 5000); }),
    ]);

    const rawOut = Buffer.concat(chunks);
    const msgs = parseClFrames(rawOut);
    assert.equal(msgs.length, 1, `${label}: expected single abort error, got ${JSON.stringify(msgs)}`);
    assert.equal(msgs[0].error.code, -32600, `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(msgs[0].error.message, 'Frame header too large', `${label}: ${JSON.stringify(msgs[0])}`);
    assert.equal(inp.listenerCount('data'), 0, `${label}: input listener must be detached`);
    assert.doesNotMatch(rawOut.toString('utf8'), /"id":666/, `${label}: smuggled NDJSON id:666 must never execute`);
  }
});

test('BE-PR334-P2-2: MCP exposes, validates, and forwards max_frame_p95_ms with schema parity', async () => {
  let receivedArgs = null;
  const mockPass = {
    pass: true, profile: 'web_hero', triangles: 12, draw_calls: 1, vram_mb: 1, glb_gzip_mb: 0.1,
    non_manifold_edges: 0, flipped_normals_pct: 0, z_fighting_pairs: [], missing_pbr_channels: [],
    console_webgpu_errors: [], frame_p95_ms: 10, ground_contact_err_mm: 0, failures: [],
  };
  const handle = createGateMcpHandler({
    inspectWebgpuScene: async args => { receivedArgs = args; return mockPass; },
  });

  // 1. tools/list schema parity.
  const listResp = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const gpuTool = listResp.result.tools.find(t => t.name === 'gate_inspect_webgpu_scene');
  assert.deepEqual(gpuTool.inputSchema.properties.max_frame_p95_ms, {
    type: 'number',
    exclusiveMinimum: 0,
    default: 17.5,
  });
  assert.equal(
    validateSelfContainedSchema(gpuTool.inputSchema, { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: 12.5 }),
    true,
  );
  for (const bad of [0, -1, '12.5', null]) {
    assert.equal(
      validateSelfContainedSchema(gpuTool.inputSchema, { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: bad }),
      false,
    );
  }

  // 2. Positive pass-through.
  const okResp = await handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: 12.5 } },
  });
  assert.equal(okResp.result.isError, false);
  assert.equal(receivedArgs.max_frame_p95_ms, 12.5);

  // 3. Negative fail-closed rejection matches gateInspectWebgpuScene rules.
  const badValues = [0, -5, '16.5', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, true, {}, []];
  for (let i = 0; i < badValues.length; i++) {
    receivedArgs = null;
    const resp = await handle({
      jsonrpc: '2.0',
      id: 100 + i,
      method: 'tools/call',
      params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: badValues[i] } },
    });
    assert.equal(resp.error?.code, -32602, `expected -32602 for ${String(badValues[i])}`);
    assert.equal(receivedArgs, null);
  }

  // 4. End-to-end enforcement through gateInspectWebgpuScene.
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const sockets = new Set();
  let port = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/p95` }]));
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
        const payload = msg.method === 'Runtime.evaluate'
          ? {
            id: msg.id,
            result: {
              result: {
                type: 'object',
                value: {
                  ready: 'complete',
                  telemetry: {
                    fps: 60, frame_p95_ms: 15, draw_calls: 10, triangles: 1000, vram_mb: 8, glb_gzip_mb: 1,
                    non_manifold_edges: 0, flipped_normals_pct: 0, z_fighting_pairs: [], missing_pbr_channels: [],
                    ground_contact_err_mm: 0.2,
                  },
                },
              },
            },
          }
          : { id: msg.id, result: msg.method === 'Page.navigate' ? { frameId: 'f1' } : {} };
        const raw = Buffer.from(JSON.stringify(payload), 'utf8');
        const hdr = raw.length < 126
          ? Buffer.from([0x81, raw.length])
          : Buffer.from([0x81, 126, (raw.length >>> 8) & 0xff, raw.length & 0xff]);
        socket.write(Buffer.concat([hdr, raw]));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  try {
    const e2eHandle = createGateMcpHandler({
      inspectWebgpuScene: args => gateInspectWebgpuScene(args, { cdpEndpoint: `http://127.0.0.1:${port}` }),
    });
    const rPass = await e2eHandle({
      jsonrpc: '2.0', id: 201, method: 'tools/call',
      params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: 17.5 } },
    });
    assert.equal(rPass.result.isError, false);
    assert.equal(rPass.result.structuredContent.pass, true);
    const rFail = await e2eHandle({
      jsonrpc: '2.0', id: 202, method: 'tools/call',
      params: { name: 'gate_inspect_webgpu_scene', arguments: { url: 'http://127.0.0.1:8080/scene.html', max_frame_p95_ms: 12.0 } },
    });
    assert.equal(rFail.result.isError, true);
    assert.ok(rFail.result.structuredContent.failures.includes('FRAME_P95_EXCEEDED'));
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise(resolve => server.close(resolve));
  }
  console.log(`# p2_2_mcp_p95_denominator positive=2 negative=${badValues.length}`);
});
