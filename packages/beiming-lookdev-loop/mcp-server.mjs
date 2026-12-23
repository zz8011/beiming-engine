#!/usr/bin/env node
// 纯 Node MCP stdio JSON-RPC 2.0 服务端（支持 Content-Length 与 NDJSON 帧格式，暴露 lookdev_capture，MIT）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { runLookdevCapture, SCHEMA_PATH, validateCaptureRequest } from './drivers.mjs';

const MAX_MESSAGE_BYTES = 1024 * 1024;
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const ALLOWED_INPUT_KEYS = new Set(['target_type', 'source', 'camera_rig_id', 'channels', 'previous_sheet_path', 'output_path', 'thresholds']);
const jsonRpcOk = (id, result) => ({ jsonrpc: '2.0', id, result });
const jsonRpcErr = (id, code, message, data) => ({ jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } });

function collectReferencedDefs(rootNode, allDefs) {
  const out = {}, stack = [rootNode], seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (typeof cur.$ref === 'string' && cur.$ref.startsWith('#/$defs/')) {
      const name = cur.$ref.slice('#/$defs/'.length);
      if (!seen.has(name) && allDefs[name] && typeof allDefs[name] === 'object') { seen.add(name); out[name] = allDefs[name]; stack.push(allDefs[name]); }
    }
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) if (v && typeof v === 'object') stack.push(v);
  }
  return out;
}
function loadToolSchema() {
  const doc = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  const inputDef = doc.$defs.LookdevCaptureInput;
  return { name: doc.properties.tool.const, description: doc.description, inputSchema: { ...inputDef, $defs: collectReferencedDefs(inputDef, doc.$defs) } };
}
function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)));
}
export async function handleMcpMessage(msg, { toolSpec, drivers = null, driverOptions = {} } = {}) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
    return jsonRpcErr(msg?.id, -32600, 'Invalid Request');
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  if (!hasId) return null; // notification (e.g. notifications/initialized)
  const { id, method, params } = msg;
  if (method === 'initialize') return jsonRpcOk(id, { protocolVersion: typeof params?.protocolVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'beiming-lookdev-loop', version: '0.1.0' } });
  if (method === 'ping') return jsonRpcOk(id, {});
  if (method === 'tools/list') return jsonRpcOk(id, { tools: [toolSpec ?? loadToolSchema()] });
  if (method === 'tools/call') {
    if (!isPlainObject(params) || params.name !== 'lookdev_capture') return jsonRpcErr(id, -32602, `Unknown tool: ${String(params?.name)}`);
    const args = params.arguments;
    if (!isPlainObject(args)) return jsonRpcErr(id, -32602, 'tools/call arguments must be a plain object');
    for (const k of Object.keys(args)) if (!ALLOWED_INPUT_KEYS.has(k)) return jsonRpcErr(id, -32602, `Unknown argument: ${k}`, { code: 'INVALID_REQUEST' });
    let valid;
    try { valid = validateCaptureRequest(args); } catch (err) { return jsonRpcErr(id, -32602, err.message, { code: err.code ?? 'INVALID_REQUEST' }); }
    try {
      const result = await runLookdevCapture({ request: valid, drivers, driverOptions });
      return jsonRpcOk(id, { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: !result.pass });
    } catch (err) {
      const payload = { ok: false, code: err?.code ?? 'INTERNAL_ERROR', message: err?.message ?? String(err) };
      return jsonRpcOk(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true });
    }
  }
  return jsonRpcErr(id, -32601, `Method not found: ${method}`);
}
function writeFrame(output, obj, mode) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (mode === 'content-length') output.write(`Content-Length: ${body.length}\r\n\r\n`);
  output.write(body);
  if (mode !== 'content-length') output.write('\n');
}
export function startLookdevMcpStdio({ input = process.stdin, output = process.stdout, drivers = null, driverOptions = {} } = {}) {
  const toolSpec = loadToolSchema();
  let buf = Buffer.alloc(0), chain = Promise.resolve(), defaultMode = 'ndjson', closed = false, discardingLine = false;
  const enqueueWrite = (obj, mode) => { chain = chain.then(() => writeFrame(output, obj, mode)).catch(() => {}); };
  const failStream = (message, mode) => {
    closed = true; buf = Buffer.alloc(0); input.off('data', onData);
    enqueueWrite(jsonRpcErr(null, -32600, message), mode);
  };
  const dispatch = (raw, mode) => {
    chain = chain.then(async () => {
      let msg;
      try { msg = JSON.parse(raw); } catch { writeFrame(output, jsonRpcErr(null, -32700, 'Parse error'), mode); return; }
      const resp = await handleMcpMessage(msg, { toolSpec, drivers, driverOptions });
      if (resp !== null) writeFrame(output, resp, mode);
    }).catch((err) => { writeFrame(output, jsonRpcErr(null, -32603, err?.message ?? 'Internal error'), mode); });
  };
  const drain = () => {
    while (!closed && buf.length > 0) {
      if (discardingLine) {
        const nl = buf.indexOf(10);
        if (nl < 0) { buf = Buffer.alloc(0); return; }
        buf = buf.subarray(nl + 1); discardingLine = false; continue;
      }
      const firstNl = buf.indexOf(10);
      const firstLine = (firstNl >= 0 ? buf.subarray(0, firstNl) : buf.subarray(0, Math.min(buf.length, 64))).toString('ascii');
      if (/^[ \t]*(?:Content-Length|Content-Type):/i.test(firstLine)) {
        const sep = buf.indexOf('\r\n\r\n'), lfSep = buf.indexOf('\n\n');
        const headerEnd = sep >= 0 && (lfSep < 0 || sep <= lfSep) ? sep : lfSep;
        const sepLen = headerEnd === sep && sep >= 0 ? 4 : 2;
        if (headerEnd < 0) { if (buf.length > 4096) failStream('Header too large', 'content-length'); return; }
        if (headerEnd > 4096) { failStream('Header too large', 'content-length'); return; }
        const headerText = buf.subarray(0, headerEnd).toString('ascii');
        const hLines = headerText.split(/\r?\n/);
        if (hLines.some((l) => !/^[A-Za-z0-9-]+:\s*.*$/.test(l))) { failStream('Malformed header', 'content-length'); return; }
        const m = headerText.match(/(?:^|\n)Content-Length:\s*(\d+)\s*(?:\r?\n|$)/i);
        const len = m ? Number(m[1]) : -1;
        if (!Number.isInteger(len) || len < 0 || len > MAX_MESSAGE_BYTES) { failStream('Invalid Content-Length', 'content-length'); return; }
        const total = headerEnd + sepLen + len;
        if (buf.length < total) return;
        const payload = buf.subarray(headerEnd + sepLen, total).toString('utf8');
        buf = buf.subarray(total); defaultMode = 'content-length'; dispatch(payload, 'content-length');
      } else {
        if (firstNl < 0) {
          if (buf.length - (buf[buf.length - 1] === 13 ? 1 : 0) > MAX_MESSAGE_BYTES) { buf = Buffer.alloc(0); discardingLine = true; enqueueWrite(jsonRpcErr(null, -32600, 'Message exceeds size cap'), defaultMode); }
          return;
        }
        const end = firstNl > 0 && buf[firstNl - 1] === 13 ? firstNl - 1 : firstNl;
        const rawLine = buf.subarray(0, end);
        buf = buf.subarray(firstNl + 1);
        if (rawLine.length > MAX_MESSAGE_BYTES) { defaultMode = 'ndjson'; enqueueWrite(jsonRpcErr(null, -32600, 'Message exceeds size cap'), 'ndjson'); continue; }
        const line = rawLine.toString('utf8').trim();
        if (line) { defaultMode = 'ndjson'; dispatch(line, 'ndjson'); }
      }
    }
  };
  const onData = (chunk) => {
    if (closed) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    buf = buf.length === 0 ? b : Buffer.concat([buf, b]);
    drain();
  };
  input.on('data', onData);
  const done = new Promise((resolve) => input.once('end', () => {
    if (!closed && !discardingLine) {
      const restLen = buf.length;
      if (restLen > MAX_MESSAGE_BYTES) { buf = Buffer.alloc(0); enqueueWrite(jsonRpcErr(null, -32600, 'Message exceeds size cap'), defaultMode); }
      else {
        const rest = buf.toString('utf8').trim();
        if (rest && !/^[ \t]*(?:Content-Length|Content-Type):/i.test(rest)) { buf = Buffer.alloc(0); dispatch(rest, 'ndjson'); }
      }
    }
    chain.finally(() => { input.off('data', onData); resolve(); });
  }));
  return { done, close: () => { closed = true; input.off('data', onData); } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startLookdevMcpStdio();
}
