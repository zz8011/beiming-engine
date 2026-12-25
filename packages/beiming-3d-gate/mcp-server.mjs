#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Lightweight pure-Node MCP stdio JSON-RPC 2.0 server for @beiming/beiming-3d-gate.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBudget } from './budgets.mjs';
import { gateInspectGlb } from './inspect-glb.mjs';
import { gateInspectWebgpuScene } from './webgpu-gate.mjs';

export const DEFAULT_MAX_FRAME = 256 * 1024;
const HEADER_DELIM = Buffer.from('\r\n\r\n');
const FROZEN_SCHEMA = JSON.parse(fs.readFileSync(new URL('./schemas/beiming-3d-gate.mcp.schema.json', import.meta.url), 'utf8'));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function withLocalDefs(schema, rootDefs) {
  if (!isObj(schema) || !isObj(rootDefs)) return schema;
  const defs = {};
  const visit = node => {
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    if (!isObj(node)) return;
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/$defs/')) {
      const name = node.$ref.slice('#/$defs/'.length);
      if (!Object.hasOwn(defs, name) && Object.hasOwn(rootDefs, name)) {
        defs[name] = structuredClone(rootDefs[name]);
        visit(defs[name]);
      }
    }
    for (const v of Object.values(node)) visit(v);
  };
  const copy = structuredClone(schema);
  visit(copy);
  return Object.keys(defs).length ? { ...copy, $defs: { ...(isObj(copy.$defs) ? copy.$defs : {}), ...defs } } : copy;
}
const FROZEN_TOOLS = FROZEN_SCHEMA.tools.map(tool => ({
  ...tool,
  inputSchema: withLocalDefs(tool.inputSchema, FROZEN_SCHEMA.$defs),
  ...(tool.outputSchema ? { outputSchema: withLocalDefs(tool.outputSchema, FROZEN_SCHEMA.$defs) } : {}),
}));
const hasId = v => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: hasId(id) ? id : null, error: { code, message } });
const GLB_KEYS = new Set(['path', 'budget_profile', 'ground_y', 'allowed_root']);
const GPU_KEYS = new Set(['url', 'camera_presets', 'min_fps', 'max_frame_p95_ms', 'max_draw_calls', 'budget_profile', 'timeout_ms']);

function checkGlbArgs(a) {
  if (!isObj(a) || Object.keys(a).some(k => !GLB_KEYS.has(k))) return 'invalid arguments';
  if (typeof a.path !== 'string' || !a.path) return 'path must be a non-empty string';
  if (a.budget_profile !== undefined && !resolveBudget(a.budget_profile)) return 'invalid budget_profile';
  if (a.ground_y !== undefined && (typeof a.ground_y !== 'number' || !Number.isFinite(a.ground_y))) return 'ground_y must be finite';
  if (a.allowed_root !== undefined && (typeof a.allowed_root !== 'string' || !a.allowed_root)) return 'allowed_root must be non-empty';
  return null;
}
function checkGpuArgs(a) {
  if (!isObj(a) || Object.keys(a).some(k => !GPU_KEYS.has(k))) return 'invalid arguments';
  if (typeof a.url !== 'string' || !a.url) return 'url must be a non-empty string';
  if (a.camera_presets !== undefined && !Array.isArray(a.camera_presets)) return 'camera_presets must be an array';
  if (a.min_fps !== undefined && (typeof a.min_fps !== 'number' || !Number.isFinite(a.min_fps) || a.min_fps <= 0)) return 'min_fps must be > 0';
  if (a.max_frame_p95_ms !== undefined && (typeof a.max_frame_p95_ms !== 'number' || !Number.isFinite(a.max_frame_p95_ms) || a.max_frame_p95_ms <= 0)) return 'max_frame_p95_ms must be > 0';
  if (a.max_draw_calls !== undefined && (!Number.isSafeInteger(a.max_draw_calls) || a.max_draw_calls < 1)) return 'max_draw_calls must be >= 1';
  if (a.budget_profile !== undefined && !resolveBudget(a.budget_profile)) return 'invalid budget_profile';
  if (a.timeout_ms !== undefined && (!Number.isInteger(a.timeout_ms) || a.timeout_ms < 1000 || a.timeout_ms > 120000)) return 'timeout_ms out of range';
  return null;
}
export function createGateMcpHandler({ inspectGlb = gateInspectGlb, inspectWebgpuScene = gateInspectWebgpuScene, version = '0.1.0' } = {}) {
  return async function handleMessage(msg) {
    if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) return rpcErr(msg?.id, -32600, 'Invalid Request');
    if (msg.id === undefined) return null;
    if (!hasId(msg.id)) return rpcErr(null, -32600, 'Invalid Request');
    const { id, method, params } = msg;
    if (method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'beiming-3d-gate', version } } };
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: FROZEN_TOOLS } };
    if (method === 'tools/call') {
      if (!isObj(params) || typeof params.name !== 'string') return rpcErr(id, -32602, 'Invalid params');
      const args = params.arguments === undefined ? {} : params.arguments;
      try {
        let out;
        if (params.name === 'gate_inspect_glb') {
          const bad = checkGlbArgs(args); if (bad) return rpcErr(id, -32602, bad);
          out = await inspectGlb(args.path, args.budget_profile ?? 'web_hero', { ...(args.ground_y !== undefined && { groundY: args.ground_y }), ...(args.allowed_root !== undefined && { allowedRoot: args.allowed_root }) });
        } else if (params.name === 'gate_inspect_webgpu_scene') {
          const bad = checkGpuArgs(args); if (bad) return rpcErr(id, -32602, bad);
          out = await inspectWebgpuScene(args);
        } else return rpcErr(id, -32602, `Unknown tool: ${params.name}`);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: !out?.pass } };
      } catch (err) { return rpcErr(id, -32603, err instanceof Error ? err.message : 'Internal error'); }
    }
    return rpcErr(id, -32601, `Method not found: ${method}`);
  };
}
const encodeFrame = (obj, mode) => {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  return mode === 'cl' ? Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii'), body]) : Buffer.concat([body, Buffer.from('\n', 'ascii')]);
};
export function startGateMcpStdio({ input = process.stdin, output = process.stdout, maxFrameBytes = DEFAULT_MAX_FRAME, ...handlerOpts } = {}) {
  const handle = createGateMcpHandler(handlerOpts);
  let buf = Buffer.alloc(0), skipBytes = 0, skipLine = false, stopped = false, settled = false, queue = Promise.resolve();
  const write = (obj, mode) => { try { output.write(encodeFrame(obj, mode)); } catch { /* closed stream */ } };
  const dispatch = (raw, mode) => {
    queue = queue.then(async () => {
      let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { write(rpcErr(null, -32700, 'Parse error'), mode); return; }
      const resp = await handle(msg); if (resp !== null) write(resp, mode);
    });
  };
  return new Promise(resolve => {
    const finish = () => {
      if (settled) return;
      settled = true;
      input.off?.('data', onData);
      input.off?.('end', onEnd);
      queue.finally(() => resolve());
    };
    const abortStream = message => {
      stopped = true;
      buf = Buffer.alloc(0);
      skipBytes = 0;
      skipLine = false;
      queue = queue.then(() => { write(rpcErr(null, -32600, message), 'cl'); });
      input.off?.('data', onData);
      input.off?.('end', onEnd);
      if (typeof input.pause === 'function') { try { input.pause(); } catch { /* closed stream */ } }
      if (input === process.stdin) input.unref?.();
      finish();
    };
    const drain = () => {
      while (!stopped && buf.byteLength > 0) {
        if (skipBytes > 0) { const d = Math.min(skipBytes, buf.byteLength); skipBytes -= d; buf = buf.subarray(d); continue; }
        if (skipLine) { const nl = buf.indexOf(0x0a); if (nl === -1) { buf = Buffer.alloc(0); return; } skipLine = false; buf = buf.subarray(nl + 1); continue; }
        while (buf.byteLength > 0 && (buf[0] === 0x0d || buf[0] === 0x0a)) buf = buf.subarray(1);
        if (buf.byteLength === 0) return;
        if (/^content-(?:length|type)\s*:/i.test(buf.subarray(0, Math.min(32, buf.byteLength)).toString('ascii'))) {
          const maxHeader = Math.min(4096, maxFrameBytes);
          const sep = buf.indexOf(HEADER_DELIM);
          if ((sep === -1 ? buf.byteLength : sep) > maxHeader) { abortStream('Frame header too large'); return; }
          if (sep === -1) return;
          const headerText = buf.subarray(0, sep).toString('ascii');
          const clMatches = [...headerText.matchAll(/^content-length\s*:\s*([^\r\n]*)$/gim)];
          const rawLen = clMatches.length === 1 ? clMatches[0][1].trim() : '';
          const len = /^\d+$/.test(rawLen) ? Number(rawLen) : -1;
          const validSafeInt = len >= 0 && Number.isSafeInteger(len) && String(len) === rawLen.replace(/^0+(?=\d)/, '');
          if (!validSafeInt) { abortStream('Invalid Content-Length'); return; }
          if (len > maxFrameBytes) {
            // Hard skip ceiling at DEFAULT_MAX_FRAME prevents unbounded skipBytes DoS while preserving bounded small-limit recovery.
            if (len > DEFAULT_MAX_FRAME) { abortStream('Frame too large'); return; }
            buf = buf.subarray(sep + 4);
            write(rpcErr(null, -32600, 'Frame too large'), 'cl');
            skipBytes = len;
            continue;
          }
          if (buf.byteLength < sep + 4 + len) return;
          dispatch(buf.subarray(sep + 4, sep + 4 + len), 'cl'); buf = buf.subarray(sep + 4 + len); continue;
        }
        const nl = buf.indexOf(0x0a);
        if (nl === -1) { if (buf.byteLength > maxFrameBytes) { write(rpcErr(null, -32600, 'Frame too large'), 'ndjson'); skipLine = true; buf = Buffer.alloc(0); } return; }
        const line = buf.subarray(0, nl); buf = buf.subarray(nl + 1);
        if (line.byteLength > maxFrameBytes) { write(rpcErr(null, -32600, 'Frame too large'), 'ndjson'); continue; }
        const trimmed = line.toString('utf8').trim(); if (trimmed) dispatch(Buffer.from(trimmed, 'utf8'), 'ndjson');
      }
    };
    const onData = chunk => {
      if (stopped) return;
      if (skipBytes > 0) { const d = Math.min(skipBytes, chunk.byteLength); skipBytes -= d; chunk = chunk.subarray(d); if (!chunk.byteLength) return; }
      buf = buf.byteLength ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      drain();
    };
    const onEnd = () => finish();
    output.on?.('error', () => {});
    input.on('data', onData);
    input.once('end', onEnd);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startGateMcpStdio().catch(err => { process.stderr.write(`ERR: ${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}
