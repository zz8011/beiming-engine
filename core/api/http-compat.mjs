// 北冥引擎 · 可选薄 HTTP 兼容网关；本进程内直接复用 5 动词。
// SPDX-License-Identifier: MIT
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope, mapCanonicalErrorCode } from '../kernel/errors.mjs';
import { createLogger } from '../foundation/index.mjs';
import { assertPlainObject, attachEnvelope, httpStatusFor, invalid, newRunId, wrapCoreError } from './errors-helper.mjs';
import { writeFailureRepro } from './repro-helper.mjs';
import { sanitizeTransportCall, wireValue } from './transport.mjs';

const VERBS = { compile, preview, render, inspect, diff };
const DEFAULT_BODY_LIMIT = 4 * 1024 * 1024;

function send(req, res, status, value, { close = false, wireOpts = {} } = {}) {
  const payload = `${JSON.stringify(wireValue(value, wireOpts))}\n`;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...(close ? { connection: 'close' } : {}),
  };
  res.writeHead(status, headers);
  res.end(payload, () => {
    if (close) {
      req.socket?.end();
      const timer = setTimeout(() => {
        if (req.socket && !req.socket.destroyed) req.socket.destroy();
      }, 50);
      timer.unref?.();
    }
  });
}

function authError(code, expected) {
  return attachEnvelope(new CoreError({
    code,
    path: '/headers/authorization',
    expected,
    minimalExample: { Authorization: 'Bearer <token>' },
  }));
}

function tokenMatches(actual, expected) {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function authorize(req, opts) {
  if (!opts.authToken) return;
  const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (!match) throw authError('AUTH_MISSING', 'Authorization: Bearer <token>');
  if (!tokenMatches(match[1], opts.authToken)) throw authError('AUTH_INVALID_TOKEN', '有效 Bearer token');
  if (opts.requiredScopes?.length && !opts.requiredScopes.every((scope) => opts.grantedScopes?.includes(scope))) {
    throw authError('AUTH_SCOPE_DENIED', `scopes: ${opts.requiredScopes.join(', ')}`);
  }
}

async function readJsonBody(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.pause();
    const err = invalid(`请求体不超过 ${limit} 字节`, '/body', declared);
    err.closeConnection = true;
    throw err;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      req.pause();
      const err = invalid(`请求体不超过 ${limit} 字节`, '/body', size);
      err.closeConnection = true;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) {
    throw attachEnvelope(new CoreError({ code: 'INVALID_JSON', path: '/body', received: error.message, expected: '合法 JSON 请求体' }));
  }
  return assertPlainObject(parsed, '/body');
}

export function createCoreHttpHandler(opts = {}) {
  const logger = opts.logger ?? createLogger({ stage: 'http', sink: opts.logSink });
  const bodyLimit = opts.bodyLimit ?? DEFAULT_BODY_LIMIT;

  return async function handler(req, res) {
    const runId = newRunId();
    let payload;
    let verb = null;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/pull-lease/v0.1') && opts.pullLeaseHandler) {
        return await opts.pullLeaseHandler(req, res);
      }
      if (req.method === 'GET' && url.pathname === '/v1/health') {
        return send(req, res, 200, { ok: true, verbs: Object.keys(VERBS) });
      }
      const match = /^\/v1\/(compile|preview|render|inspect|diff)$/.exec(url.pathname);
      if (!match || req.method !== 'POST') {
        throw invalid('POST /v1/{compile,preview,render,inspect,diff} 或 GET /v1/health', '/url', `${req.method} ${url.pathname}`);
      }
      verb = match[1];
      authorize(req, opts);
      payload = await readJsonBody(req, bodyLimit);
      const serverOpts = { ...opts, logger, runId };
      const clean = await sanitizeTransportCall(verb, payload, serverOpts);
      const result = await VERBS[clean.verb](...clean.args);
      return send(req, res, 200, result, {
        wireOpts: { stripPixels: !clean.includePixels, compactBase64: clean.includePixels },
      });
    } catch (error) {
      const close = Boolean(error?.closeConnection);
      if (error instanceof CoreError && error.code !== 'INTERNAL_BUG') {
        const status = Number.isInteger(error.httpStatus) ? error.httpStatus : mapCanonicalErrorCode(error.code).httpStatus;
        logger.error(error, { runId, code: error.code });
        return send(req, res, status, formatErrorEnvelope(runId, [error]), { close });
      }
      const core = wrapCoreError(error, '/http', '请求成功完成');
      const original = core.cause ?? error;
      logger.error(original, { runId, code: core.code });
      if (opts.runDir && core.code === 'INTERNAL_BUG' && !core.reproDir) {
        try {
          core.reproDir = await writeFailureRepro({
            verb: verb ?? 'inspect',
            error: core,
            input: payload ?? {},
            lock: {},
            env: {},
            runDir: opts.runDir,
            runId,
          });
        } catch (reproError) {
          logger.error(reproError, { runId, code: 'REPRO_BUNDLE_FAILED' });
        }
      }
      return send(req, res, httpStatusFor(core), formatErrorEnvelope(runId, [core]), { close });
    }
  };
}

export function createCoreHttpServer(opts = {}) {
  return http.createServer(createCoreHttpHandler(opts));
}
