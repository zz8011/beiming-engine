// 北冥引擎 · 可选薄 HTTP 兼容网关；本进程内直接复用 5 动词。
// SPDX-License-Identifier: MIT
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope, mapCanonicalErrorCode } from '../kernel/errors.mjs';
import { createLogger, writeReproBundle } from '../foundation/index.mjs';

const verbs = { compile, preview, render, inspect, diff };
const newRunId = () => `run_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
function wire(value) {
  if (typeof value === 'bigint' || typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (ArrayBuffer.isView(value)) return Array.from(value, wire);
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item)]));
  return value;
}
function send(res, status, value) {
  const body = `${JSON.stringify(wire(value))}\n`;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function envelope(runId, error) { return formatErrorEnvelope(runId, [error]); }
function authError(code, expected) { return new CoreError({ code, path: '/headers/authorization', expected, minimalExample: { Authorization: 'Bearer <token>' } }); }
function tokenMatches(actual, expected) {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function authorize(req, opts) {
  if (!opts.authToken) return;
  const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (!match) throw authError('AUTH_MISSING', 'Authorization: Bearer <token>');
  if (!tokenMatches(match[1], opts.authToken)) throw authError('AUTH_INVALID_TOKEN', '有效 Bearer token');
  if (opts.requiredScopes?.length && !opts.requiredScopes.every(scope => opts.grantedScopes?.includes(scope))) throw authError('AUTH_SCOPE_DENIED', ` scopes: ${opts.requiredScopes.join(', ')}`);
}
async function body(req, limit) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/body', received: size, expected: `请求体不超过 ${limit} 字节` });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch (error) { throw new CoreError({ code: 'INVALID_JSON', path: '/body', received: error.message, expected: '合法 JSON 请求体' }); }
}
async function invoke(name, payload) {
  if (name === 'diff') return diff(payload.runA, payload.runB);
  if (name === 'inspect') return inspect(payload.target ?? payload, { spec: payload.spec });
  return verbs[name](payload.spec ?? payload.plan ?? payload, payload.options ?? payload);
}
async function internalRepro(opts, runId, payload, error) {
  if (!opts.runDir) return;
  await writeReproBundle(path.join(opts.runDir, 'runs', runId), { runId, ir: payload ?? {}, lock: {}, env: {},
    argv: ['node', 'core/api/cli.mjs', 'inspect', '--input', '-'], rootUp: '../../..', cwd: '.',
    trace: [{ level: 'error', runId, code: 'INTERNAL_BUG', stack: error.stack ?? String(error) }], stderr: error.stack ?? String(error) });
}
export function createCoreHttpHandler(opts = {}) {
  const logger = opts.logger ?? createLogger({ stage: 'http', sink: opts.logSink });
  return async function handler(req, res) {
    const runId = newRunId(); let payload;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/pull-lease/v0.1') && opts.pullLeaseHandler) return await opts.pullLeaseHandler(req, res);
      if (req.method === 'GET' && url.pathname === '/v1/health') return send(res, 200, { ok: true, verbs: Object.keys(verbs) });
      const match = /^\/v1\/(compile|preview|render|inspect|diff)$/.exec(url.pathname);
      if (!match || req.method !== 'POST') throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/url', received: `${req.method} ${url.pathname}`, expected: 'POST /v1/{compile,preview,render,inspect,diff} 或 GET /v1/health' });
      authorize(req, opts);
      payload = await body(req, opts.bodyLimit ?? 1024 * 1024);
      const result = await invoke(match[1], payload);
      return send(res, 200, result);
    } catch (error) {
      if (error instanceof CoreError) {
        const mapping = mapCanonicalErrorCode(error.code), status = error.code === 'AUTH_INVALID_TOKEN' ? 403 : mapping.httpStatus;
        logger.error(error, { runId, code: error.code });
        return send(res, status, envelope(runId, error));
      }
      const core = new CoreError({ code: 'INTERNAL_BUG', path: '/http', received: error.message, expected: '请求成功完成', message: error.message });
      logger.error(error, { runId, code: 'INTERNAL_BUG' });
      try { await internalRepro(opts, runId, payload, error); } catch (reproError) { logger.error(reproError, { runId, code: 'REPRO_BUNDLE_FAILED' }); }
      return send(res, 500, envelope(runId, core));
    }
  };
}
export function createCoreHttpServer(opts = {}) { return http.createServer(createCoreHttpHandler(opts)); }
