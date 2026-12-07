// 无状态拉取租约协议（pull-lease/0.1）：服务端与客户端只用 Node 内置的 node:http、node:crypto 和 fetch，零第三方依赖，不导入 beiming/api。
//   createPullLeaseHandler({ queue, authToken, maxBodyBytes })   纯 HTTP 请求处理器 (req, res) => Promise<void>
//   createPullLeaseServer({ queue, authToken, maxBodyBytes, host, port })   启动监听，返回 { server, url, port, close }
//   createPullLeaseClient({ baseUrl, authToken, workerId, timeoutMs, maxRetries, retryDelayMs, retryMaxDelayMs }) 封装 enqueue / claim / heartbeat / complete / fail / getJob
// 路由前缀 /pull-lease/v0.1：
//   POST /enqueue    POST /claim    POST /leases/:leaseId/heartbeat|complete|fail    GET /jobs/:jobId
// 配置了 authToken 时每条路由先验 Authorization: Bearer <token>（常数时间比对），不对就回 403 + auth.policy-denied。
// 配置（服务端与客户端）只认 http:// 或 https:// 开头、不带查询串、片段、用户名密码的 baseUrl；authToken 不带空白与控制字符。
import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import http from 'node:http';
import { URL } from 'node:url';
import { JobInterfaceError, describeError, exitCodeOf, httpStatusOf, isRegisteredCode } from './interfaces.mjs';
import { canonicalJson } from './cache.mjs';
import { isPlainObject } from './ledger.mjs';

export const PULL_LEASE_FORMAT = 'pull-lease/0.1';
const PREFIX = '/pull-lease/v0.1';
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
// RFC 7235 的 auth-scheme 不分大小写：bearer、BEARER 与 Bearer 等价。
const BEARER = /^Bearer\s+(\S+)$/i;
const DEFAULT_MAX_BODY = 1 << 20;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 0;
const DEFAULT_RETRY_DELAY_MS = 25;
const DEFAULT_RETRY_MAX_DELAY_MS = 250;
const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);
const TRANSIENT_NET_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED',
]);
const TRANSIENT_NET_MSG = /\b(?:socket hang up|other side closed|premature close|connection reset|econnreset|econnrefused|epipe|etimedout)\b/i;

const bad = (message, details) => new JobInterfaceError('usage.bad-argument', message, details);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
// 令牌会原样放进 Authorization 头：带空白或控制字符的拒收，不然客户端拼出的头要么发不出去，要么服务端的 Bearer 规则永远对不上。
const UNSAFE_TOKEN = /[\s\p{Cc}]/u;
const safeToken = (value) => nonEmpty(value) && !UNSAFE_TOKEN.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const digest = (text) => createHash('sha256').update(String(text), 'utf8').digest();
const fenceOf = options => Object.fromEntries(['epoch', 'leaseEpoch', 'fencingToken']
  .filter(key => options != null && Object.hasOwn(options, key) && options[key] !== undefined).map(key => [key, options[key]]));

/** 客户端收到服务端非 2xx 响应或协议不合时抛出的错误：保留登记码、HTTP 状态与提示 */
export class PullLeaseError extends Error {
  constructor(code, message, { status = httpStatusOf(code), hint, exitCode = exitCodeOf(code), attempts, cause } = {}) {
    if (!isRegisteredCode(code)) throw new TypeError(`错误码 ${code} 没有登记。`);
    super(message, { cause });
    this.name = 'PullLeaseError';
    this.code = code;
    if (code === 'CONFLICT_LEASE_STALE') this.legacyCode = 'busy.lease-fenced';
    this.status = status;
    this.exitCode = exitCode;
    if (hint !== undefined) this.hint = hint;
    if (attempts !== undefined) this.attempts = attempts;
  }
}

function checkAuthToken(authToken) {
  if (authToken === null || authToken === undefined) return null;
  if (!safeToken(authToken)) throw bad('authToken 必须是不含空白与控制字符的非空字符串或 null。');
  return digest(authToken);
}

function checkSegment(value, what) {
  if (typeof value !== 'string' || !SEGMENT.test(value)) throw bad(`${what} 只能含字母、数字、下划线或连字符，长度 1 到 128。`);
  return value;
}

function decodeSegment(raw, what) {
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw bad(`${what} 的 URL 编码非法。`);
  }
  return checkSegment(decoded, what);
}

function sendJson(res, status, body, extraHeaders = {}) {
  // 已经回过、连接已断或响应头已发出：不再写，不然这里的 writeHead 会抛错，把兜底路径也带崩。
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

// 错误对象上挂的 status 只在是合法 HTTP 状态码时采信，其余按错误码自己的前缀表来。
const validStatus = (status) => Number.isInteger(status) && status >= 100 && status <= 599;
// 请求体没读完就回的错误（鉴权 403、路由 404、方法 405 都在读体之前判）：让连接用完即关，没读完的请求体不会被当成下一条请求。
const earlyCloseHeaders = (req) => (req.readableEnded ? {} : { connection: 'close' });
const okBody = (data) => ({ format: PULL_LEASE_FORMAT, ok: true, data });
const errorBody = (code, message, hint) => ({
  format: PULL_LEASE_FORMAT,
  ok: false,
  exitCode: exitCodeOf(code),
  error: { code, message, ...(hint && { hint }), ...(code === 'CONFLICT_LEASE_STALE' && { legacyCode: 'busy.lease-fenced' }) },
});

// 流式读 JSON 请求体：先看 content-length，再按块累加；超过 maxBodyBytes 立即停读并抛 413。
async function readJsonObject(req, maxBodyBytes) {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBodyBytes) {
    throw bad(`请求体超过上限 ${maxBodyBytes} 字节。`, { status: 413, closeConnection: true });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    // 上游给请求流设过编码时交来的是字符串：统一成 Buffer 再按字节数累加
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += part.length;
    if (total > maxBodyBytes) {
      throw bad(`请求体超过上限 ${maxBodyBytes} 字节。`, { status: 413, closeConnection: true });
    }
    chunks.push(part);
  }
  const raw = Buffer.concat(chunks, total).toString('utf8');
  if (raw.trim() === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw bad('请求体不是合法 JSON。', { status: 400 });
  }
  if (!isPlainObject(parsed)) throw bad('请求体必须是 JSON 对象。', { status: 400 });
  return parsed;
}

// 匹配路径：返回 { allow, run(req, res) } 或 null（未知路径）。
function matchRoute(pathname, queue, maxBodyBytes) {
  if (!pathname.startsWith(`${PREFIX}/`)) return null;
  const parts = pathname.slice(PREFIX.length + 1).split('/');
  if (parts.length === 1 && parts[0] === 'enqueue') {
    return { allow: 'POST', run: async (req) => queue.enqueue(await readJsonObject(req, maxBodyBytes)) };
  }
  if (parts.length === 1 && parts[0] === 'claim') {
    return {
      allow: 'POST',
      run: async (req) => {
        const body = await readJsonObject(req, maxBodyBytes);
        const { workerId, pools, lanes, caps, localityGroup, leaseMs } = body;
        return queue.claim({ workerId, pools, lanes, caps, localityGroup, leaseMs });
      },
    };
  }
  if (parts.length === 2 && parts[0] === 'jobs') {
    return {
      allow: 'GET',
      run: async () => {
        const jobId = decodeSegment(parts[1], 'jobId');
        const job = await queue.getJob(jobId);
        if (!job) throw bad(`作业 ${jobId} 不存在。`, { status: 404 });
        return job;
      },
    };
  }
  if (parts.length === 3 && parts[0] === 'leases') {
    const action = parts[2];
    if (action === 'heartbeat') {
      return {
        allow: 'POST',
        run: async (req) => {
          const leaseId = decodeSegment(parts[1], 'leaseId');
          const body = await readJsonObject(req, maxBodyBytes);
          const { progress, partialArtifacts, extendMs } = body;
          return queue.heartbeat(leaseId, { progress, partialArtifacts, extendMs, ...fenceOf(body) });
        },
      };
    }
    if (action === 'complete') {
      return {
        allow: 'POST',
        run: async (req) => {
          const leaseId = decodeSegment(parts[1], 'leaseId');
          const body = await readJsonObject(req, maxBodyBytes);
          return queue.complete(leaseId, body.outcome, fenceOf(body));
        },
      };
    }
    if (action === 'fail') {
      return {
        allow: 'POST',
        run: async (req) => {
          const leaseId = decodeSegment(parts[1], 'leaseId');
          const body = await readJsonObject(req, maxBodyBytes);
          return queue.fail(leaseId, body.error, { retryable: body.retryable, ...fenceOf(body) });
        },
      };
    }
  }
  return null;
}

/**
 * pull-lease/0.1 纯 HTTP 处理器：不绑定端口，可挂到已有 http.Server 或直接单测。
 * 未登记的异常一律隐去内部细节，回 500 + usage.bad-argument。
 * 已登记错误上挂的 status 只在 100 到 599 的整数范围内采信，其余按错误码的前缀表映射。
 */
export function createPullLeaseHandler({ queue, authToken = null, maxBodyBytes = DEFAULT_MAX_BODY } = {}) {
  const requiredMethods = ['enqueue', 'claim', 'heartbeat', 'complete', 'fail', 'getJob'];
  if (!queue || requiredMethods.some((name) => typeof queue[name] !== 'function')) {
    throw bad(`queue 必须实现 ${requiredMethods.join('、')}。`);
  }
  if (!positive(maxBodyBytes)) throw bad('maxBodyBytes 必须是正安全整数。');
  const expectedToken = checkAuthToken(authToken);

  return async function handlePullLease(req, res) {
    try {
      if (expectedToken) {
        const header = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
        const match = BEARER.exec(header);
        if (!match || !timingSafeEqual(digest(match[1]), expectedToken)) {
          throw new JobInterfaceError('auth.policy-denied', '缺少或错误的 Bearer 令牌。', { status: 403 });
        }
      }
      let pathname;
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        throw bad('请求路径非法。', { status: 400 });
      }
      const route = matchRoute(pathname, queue, maxBodyBytes);
      if (!route) throw bad(`未知接口路径：${pathname}`, { status: 404 });
      if (req.method !== route.allow) {
        sendJson(res, 405, errorBody('usage.bad-argument', `接口 ${pathname} 只接受 ${route.allow}，不接受 ${req.method}。`), { allow: route.allow, ...earlyCloseHeaders(req) });
        return;
      }
      const data = await route.run(req, res);
      sendJson(res, 200, okBody(data));
    } catch (error) {
      const known = error instanceof JobInterfaceError && isRegisteredCode(error.code);
      const code = known ? error.code : 'usage.bad-argument';
      const status = known ? (validStatus(error.status) ? error.status : httpStatusOf(code)) : 500;
      const message = known ? error.message : '服务端处理失败。';
      const extra = known && error.closeConnection ? { connection: 'close' } : [403, 404, 405].includes(status) ? earlyCloseHeaders(req) : {};
      if (known && error.closeConnection) res.once('finish', () => req.destroy());
      sendJson(res, status, errorBody(code, message, known ? error.hint : undefined), extra);
    }
  };
}

/**
 * 启动 pull-lease/0.1 HTTP 服务：默认监听 127.0.0.1 随机空闲端口（port = 0）。
 * close() 幂等，立刻关闭空闲与活跃连接，不拖挂事件循环。
 */
export async function createPullLeaseServer({ queue, authToken = null, maxBodyBytes = DEFAULT_MAX_BODY, host = '127.0.0.1', port = 0 } = {}) {
  if (!nonEmpty(host)) throw bad('host 必须是非空字符串。');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw bad('port 必须是 0 到 65535 的整数。');
  const handler = createPullLeaseHandler({ queue, authToken, maxBodyBytes });
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.writableEnded) sendJson(res, 500, errorBody('usage.bad-argument', '服务端处理失败。'));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const hostLabel = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  const url = `http://${hostLabel}:${address.port}`;
  let closing = null;
  const close = () => {
    if (closing) return closing;
    closing = new Promise((resolve, reject) => {
      server.closeIdleConnections?.();
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections?.();
    });
    return closing;
  };
  return Object.freeze({ server, url, port: address.port, close });
}

/**
 * pull-lease/0.1 HTTP 客户端：用 Node 内置 fetch 与 AbortSignal.timeout，零外部依赖。
 * 服务端返回的非 2xx 业务错误还原为带 .code 与 .status 的 PullLeaseError；网络或超时错误原样抛出。
 * 当 maxRetries > 0 时，仅对幂等操作（带 idempotencyKey 的 enqueue、heartbeat、getJob）的瞬时故障重试，
 * 全部重试耗尽后抛出 PullLeaseError('timeout.budget', { status: 504, exitCode: 124, attempts, cause })；
 * 非幂等操作（claim、无 idempotencyKey 的 enqueue、complete、fail）、非瞬时 HTTP 错误与本地校验错误一律原样抛出。
 * 注：complete / fail 提交时会立即清空服务端租约，故默认不做自动重试，避免响应截断后重放触发假 CONFLICT_LEASE_STALE，调用方可通过 getJob 对账恢复。
 */
export function createPullLeaseClient({ baseUrl, authToken = null, workerId = null, timeoutMs = DEFAULT_TIMEOUT_MS, maxRetries = DEFAULT_MAX_RETRIES, retryDelayMs = DEFAULT_RETRY_DELAY_MS, retryMaxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS } = {}) {
  let origin;
  try {
    const parsed = new URL(baseUrl);
    // 基址只留协议、主机与路径：带查询串或片段的地址拼出来的请求会落错地方，带用户名密码的会把凭据泄露在错误信息里
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.search || parsed.hash || parsed.username || parsed.password) throw new Error('baseUrl');
    origin = parsed.href.replace(/\/+$/, '');
  } catch {
    throw bad('baseUrl 必须是 http:// 或 https:// 开头的合法地址，不带查询串、片段、用户名或密码。');
  }
  if (authToken !== null && authToken !== undefined && !safeToken(authToken)) throw bad('authToken 必须是不含空白与控制字符的非空字符串或 null。');
  if (workerId !== null && workerId !== undefined && !nonEmpty(workerId)) throw bad('workerId 必须是非空字符串或 null。');
  if (!positive(timeoutMs)) throw bad('timeoutMs 必须是正安全整数。');
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw bad('maxRetries 必须是非负安全整数。');
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0) throw bad('retryDelayMs 必须是非负安全整数。');
  if (!Number.isSafeInteger(retryMaxDelayMs) || retryMaxDelayMs < 0) throw bad('retryMaxDelayMs 必须是非负安全整数。');

  function parseRetryAfter(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed === '') return null;
    if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, retryMaxDelayMs);
    if (/[A-Za-z]/.test(trimmed)) {
      const date = Date.parse(trimmed);
      if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), retryMaxDelayMs);
    }
    return null;
  }

  function attachRetryAfter(err, response) {
    if (err instanceof PullLeaseError) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      if (retryAfterMs !== null) err.retryAfterMs = retryAfterMs;
    }
    return err;
  }

  function serializeBody(body) {
    if (body === undefined) return undefined;
    // 与本地队列同一套纯 JSON 规则：NaN、Infinity、undefined、循环引用在这里就拒，不让 JSON.stringify 悄悄写成 null 或丢键
    try {
      return canonicalJson(body);
    } catch (error) {
      throw bad(`请求体必须是纯 JSON 值：${error.message}`, { cause: error });
    }
  }

  async function doRequest(method, pathname, serializedBody) {
    const headers = { accept: 'application/json' };
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    const init = { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) };
    if (serializedBody !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      init.body = serializedBody;
    }
    const response = await fetch(`${origin}${PREFIX}${pathname}`, init);
    const text = await response.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw attachRetryAfter(new PullLeaseError('usage.bad-argument', `服务端返回了非 JSON 响应（HTTP ${response.status}）。`, { status: response.status }), response);
    }
    if (!isPlainObject(parsed) || parsed.format !== PULL_LEASE_FORMAT || typeof parsed.ok !== 'boolean') {
      throw attachRetryAfter(new PullLeaseError('usage.bad-argument', `服务端响应不合 ${PULL_LEASE_FORMAT} 协议。`, { status: response.status }), response);
    }
    if (!response.ok || !parsed.ok) {
      const err = isPlainObject(parsed.error) ? parsed.error : {};
      const code = isRegisteredCode(err.code) ? err.code : 'usage.bad-argument';
      const message = typeof err.message === 'string' ? err.message : `请求失败（HTTP ${response.status}）。`;
      throw attachRetryAfter(new PullLeaseError(code, message, {
        status: response.status,
        hint: typeof err.hint === 'string' ? err.hint : undefined,
        // 只透传 1 到 255 的退出码：0 不是失败，更大的数在 shell 里会被截断，都不采信，按错误码自己的前缀表来
        exitCode: Number.isInteger(parsed.exitCode) && parsed.exitCode >= 1 && parsed.exitCode <= 255 ? parsed.exitCode : exitCodeOf(code),
      }), response);
    }
    return parsed.data;
  }

  function hasTransientNetCode(value) {
    if (!value || typeof value !== 'object') return false;
    if (TRANSIENT_NET_CODES.has(value.code)) return true;
    if (Array.isArray(value.errors)) return value.errors.some((item) => TRANSIENT_NET_CODES.has(item?.code));
    return false;
  }

  function isTransient(err) {
    if (err instanceof PullLeaseError) {
      if (TRANSIENT_STATUS.has(err.status)) return true;
      // 非 JSON / 协议不合响应仅在 2xx（半包截断）、429、5xx 时判为瞬时可重试；
      // 400/401/403/404 等 4xx HTML 或纯文本错误页属于非瞬时错误，不得重试。
      const transientProtocolStatus = err.status >= 500 || err.status === 429 || (err.status >= 200 && err.status < 300);
      if (transientProtocolStatus && typeof err.message === 'string' && /非 JSON 响应|响应不合/.test(err.message)) {
        return true;
      }
      return false;
    }
    if (err?.name === 'TimeoutError' || err?.cause?.name === 'TimeoutError') return true;
    if (hasTransientNetCode(err) || hasTransientNetCode(err?.cause)) return true;
    if (err?.name === 'TypeError') {
      if (err.cause) {
        return err.cause?.name === 'SocketError' || TRANSIENT_NET_MSG.test(String(err.cause?.message ?? ''));
      }
      return /^(?:fetch failed|terminated)$/i.test(String(err.message)) || TRANSIENT_NET_MSG.test(String(err.message));
    }
    return TRANSIENT_NET_MSG.test(String(err?.message ?? ''));
  }

  function retryDelayFor(err, attempt) {
    if (err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs != null) return err.retryAfterMs;
    if (retryDelayMs === 0 || retryMaxDelayMs === 0) return 0;
    return Math.min(retryDelayMs * (2 ** Math.min(attempt, 53)), retryMaxDelayMs);
  }

  async function request(method, pathname, body, { idempotent = false } = {}) {
    const serializedBody = serializeBody(body);
    // 默认 maxRetries = 0：100% 保持既有行为，不重试、不包装成预算耗尽错误。
    if (maxRetries === 0) return await doRequest(method, pathname, serializedBody);
    let lastError;
    let attemptCount = 0;
    let exhaustedByTransient = false;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      attemptCount = attempt + 1;
      try {
        return await doRequest(method, pathname, serializedBody);
      } catch (err) {
        lastError = err;
        const transient = isTransient(err);
        if (!idempotent || !transient) break;
        if (attempt === maxRetries) {
          exhaustedByTransient = true;
          break;
        }
        const delay = retryDelayFor(err, attempt);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    if (idempotent && exhaustedByTransient) {
      throw new PullLeaseError('timeout.budget', `请求在 ${attemptCount} 次尝试后仍失败，重试预算耗尽。`, {
        status: 504,
        exitCode: 124,
        attempts: attemptCount,
        cause: lastError,
      });
    }
    throw lastError;
  }

  function isIdempotentEnvelope(envelope) {
    return isPlainObject(envelope) && nonEmpty(envelope.idempotencyKey);
  }

  return Object.freeze({
    baseUrl: origin,
    async enqueue(envelope) {
      if (!isPlainObject(envelope)) throw bad('作业信封必须是普通对象。');
      return request('POST', '/enqueue', envelope, { idempotent: isIdempotentEnvelope(envelope) });
    },
    async claim({ workerId: overrideWorkerId, pools, lanes, caps = [], localityGroup, leaseMs } = {}) {
      const id = overrideWorkerId ?? workerId;
      if (!nonEmpty(id)) throw bad('claim 需要非空 workerId（可在创建客户端时或调用时传入）。');
      const payload = { workerId: id, pools, lanes, caps, localityGroup };
      if (leaseMs !== undefined) payload.leaseMs = leaseMs;
      return request('POST', '/claim', payload);
    },
    async heartbeat(leaseId, { progress, partialArtifacts = [], extendMs, ...fence } = {}) {
      const payload = { ...fenceOf(fence), partialArtifacts };
      if (progress !== undefined) payload.progress = progress;
      if (extendMs !== undefined) payload.extendMs = extendMs;
      return request('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/heartbeat`, payload, { idempotent: true });
    },
    /**
     * 提交作业完成结果。服务端提交时会立即清空 lease，故不自动重试（idempotent: false），
     * 避免首包已提交但响应截断后重放触发假 CONFLICT_LEASE_STALE；调用方遇传输故障可通过 getJob 对账恢复。
     */
    async complete(leaseId, outcome = {}, fence) {
      return request('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/complete`, { ...fenceOf(fence), outcome });
    },
    /**
     * 上报作业失败。服务端提交时会立即清空 lease，故不自动重试（idempotent: false），
     * 避免首包已提交但响应截断后重放触发假 CONFLICT_LEASE_STALE；调用方遇传输故障可通过 getJob 对账恢复。
     */
    async fail(leaseId, error, { retryable = false, ...fence } = {}) {
      return request('POST', `/leases/${checkSegment(leaseId, 'leaseId')}/fail`, { ...fenceOf(fence), error: describeError(error), retryable: Boolean(retryable) });
    },
    /**
     * 查作业快照。与 QueueDriver.getJob 找不到时交回 null 不同：这里的 404 还原成 PullLeaseError（usage.bad-argument）抛出。
     */
    async getJob(jobId) {
      return request('GET', `/jobs/${checkSegment(jobId, 'jobId')}`, undefined, { idempotent: true });
    },
  });
}
