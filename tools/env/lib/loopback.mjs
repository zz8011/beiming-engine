// 北冥仓库 · 本机回环服务探测（doctor 的 loopback.* 检查用）：只连 127.0.0.1 / [::1]，800ms 总时限，不走代理、不发令牌。
import { Buffer } from 'node:buffer';
import http from 'node:http';
import net from 'node:net';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
const LOOPBACK_TIMEOUT_MS = 800;
const MAX_PROBE_JSON_BYTES = 4096;
const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;

/**
 * 校验并规范化本机回环地址：仅放行 http:// 下的 127.0.0.1 / [::1]，
 * 拒绝任何外网或局域网地址，同时拒绝凭据、查询串和片段。
 */
export function parseLoopbackUrl(raw, fallbackUrl) {
  const candidate = isNonEmptyString(raw) ? raw.trim() : fallbackUrl;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'invalid-url', endpoint: null };
  }
  if (parsed.username || parsed.password || /[?#]/.test(parsed.href)) {
    return { ok: false, reason: 'invalid-url', endpoint: null };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: 'unsupported-protocol', endpoint: null };
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { ok: false, reason: 'non-loopback', endpoint: null };
  }
  const bareHost = host.replace(/^\[|\]$/g, '');
  const safeHost = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  const port = parsed.port ? `:${parsed.port}` : '';
  const origin = `http://${safeHost}${port}`;
  return {
    ok: true,
    reason: null,
    origin,
    hostname: bareHost,
    port: parsed.port ? Number(parsed.port) : 80,
    basePath: parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''),
  };
}

function defaultHttpProbe(parsed, pathname, timeoutMs, { readJson = false, maxBodyBytes = MAX_PROBE_JSON_BYTES } = {}) {
  return new Promise(resolve => {
    // 探测专用连接池（一次一个，用完即销毁）。回环探测绝不许被转发给代理，三道保险：不用全局 agent（Node 22.21+ / 24+
    // 在 NODE_USE_ENV_PROXY=1 时只给全局 agent 配 HTTP_PROXY）、proxyEnv 给空环境、createConnection 钉死直连 parseLoopbackUrl 的目标
    const agent = new http.Agent({ keepAlive: false, proxyEnv: {} });
    agent.createConnection = () => net.connect({ host: parsed.hostname, port: parsed.port });
    let req = null;
    let timer = null;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
      // 拿到结果立即拆连接，流式 / SSE 响应体不许占住 socket 与事件循环
      req?.destroy();
      agent.destroy();
    };
    req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.basePath}${pathname}`,
        method: 'GET',
        agent,
        headers: { accept: 'application/json' },
      },
      res => {
        const statusCode = res.statusCode ?? null;
        const ct = String(res.headers['content-type'] ?? '').toLowerCase();
        if (!readJson || !ct.startsWith('application/json')) {
          finish({ reachable: true, statusCode, json: null, error: null });
          return;
        }
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBodyBytes) {
            finish({ reachable: true, statusCode, json: null, error: null });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            json = null;
          }
          finish({ reachable: true, statusCode, json, error: null });
        });
        res.on('error', () => finish({ reachable: true, statusCode, json: null, error: null }));
      },
    );
    // 总时限：DNS、连接、响应头到响应体全阶段共用一份（socket 空闲超时挡不住每隔一阵来一块数据的流）
    timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })), timeoutMs);
    // 101 Switching Protocols 不走 response 回调：不接 upgrade 的话 Promise 永远 settle 不了
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      finish({ reachable: true, statusCode: res.statusCode ?? null, json: null, error: null });
    });
    req.on('error', err => {
      finish({ reachable: false, statusCode: null, json: null, error: err?.code || err?.message || 'connect-failed' });
    });
    // 兜底：连接没了却既没有响应头，也没有 upgrade / error，同样不能悬空
    req.on('close', () => finish({ reachable: false, statusCode: null, json: null, error: 'closed' }));
    req.end();
  });
}

export async function probeLoopbackEndpoint(rawUrl, { defaultUrl, pathname = '/', timeoutMs = LOOPBACK_TIMEOUT_MS, probeHttp = null, identify = null } = {}) {
  const parsed = parseLoopbackUrl(rawUrl, defaultUrl);
  if (!parsed.ok) {
    return {
      probed: false,
      reachable: false,
      ...(identify ? { identified: null } : {}),
      skipped: parsed.reason,
      endpoint: null,
      statusCode: null,
    };
  }
  const result = probeHttp
    ? await probeHttp(parsed, pathname, timeoutMs)
    : await defaultHttpProbe(parsed, pathname, timeoutMs, { readJson: Boolean(identify) });
  const reachable = Boolean(result?.reachable);
  const statusCode = result?.statusCode ?? null;
  const identified = identify ? (reachable && Boolean(identify(statusCode, result?.json ?? null))) : undefined;
  return {
    probed: true,
    reachable,
    ...(identify ? { identified } : {}),
    skipped: null,
    endpoint: parsed.origin,
    statusCode,
  };
}
