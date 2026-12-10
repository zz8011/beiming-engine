import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import * as C from '../env/lib/checks.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
const LOOPBACK_TIMEOUT_MS = 800;
const MAX_PROBE_JSON_BYTES = 4096;

export function tryReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function countFiles(dirPath, predicate) {
  if (!dirExists(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== '__pycache__') {
          stack.push(full);
        }
      } else if (entry.isFile() && predicate(entry.name, full)) {
        total += 1;
      }
    }
  }
  return total;
}

export function extractVersion(text) {
  const m = /\bn?(\d+\.\d+(?:\.\d+)?)\b/.exec(String(text || ''));
  return m ? m[1] : null;
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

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

/** 校验远程/本机 API 地址仅接受合法无凭据 http:/https: URL（拒绝查询串与片段）。 */
export function isValidHttpApiUrl(raw, fallbackUrl) {
  const candidate = isNonEmptyString(raw) ? raw.trim() : fallbackUrl;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return Boolean(parsed.hostname) && !parsed.username && !parsed.password && !/[?#]/.test(parsed.href);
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

export async function runLightweightChecks(root, env) {
  const spec = tryReadJson(path.join(root, 'tools', 'env', 'spec.json'));
  if (!spec) {
    return {
      specLoaded: false,
      node: { status: 'pass', found: process.versions.node },
      npm: { status: 'fail', found: 'spec-missing' },
      playwright: { status: 'fail', found: 'spec-missing' },
      headlessShell: { status: 'fail', found: 'spec-missing' },
      offscreenDeps: { status: 'info', found: 'spec-missing' },
      ffmpeg: { status: 'fail', found: 'spec-missing' },
      ffprobe: { status: 'fail', found: 'spec-missing' },
      ffmpegComponents: { status: 'fail', found: 'spec-missing' },
      python: { status: 'fail', found: 'spec-missing' },
      pythonPackages: { status: 'fail', found: 'spec-missing' },
      raea: { status: 'info', found: 'spec-missing' },
      pathtrace: { status: 'info', found: 'spec-missing' },
      blender: { status: 'info', found: 'spec-missing' },
    };
  }
  const [nodeC, npmC, pwC, hsC, offC, ffRes, pyRes, raeaC, ptC, blC] = await Promise.all([
    C.checkNode(spec),
    C.checkNpm(root),
    C.checkPlaywright(root, spec),
    C.checkHeadlessShell(root, spec, env),
    C.checkOffscreenDeps(root),
    C.checkFfmpeg(spec, env, { full: false }),
    C.checkPython(root, spec, { env, imports: true }),
    C.checkRaea(root, spec, { env, required: false }),
    C.checkPathtrace(root, spec, { env, required: false }),
    C.checkBlender(root, spec, { env, required: false }),
  ]);
  const ffChecks = ffRes?.checks ?? [];
  const pyChecks = pyRes?.checks ?? [];
  const ffmpegVersion = ffChecks.find(c => c.id === 'ffmpeg.version') ?? { status: 'fail', found: null };
  return {
    specLoaded: true,
    node: nodeC,
    npm: npmC,
    playwright: pwC,
    headlessShell: hsC,
    offscreenDeps: offC,
    ffmpeg: ffmpegVersion,
    ffprobe: ffChecks.find(c => c.id === 'ffprobe.version') ?? { status: 'fail', found: null },
    // 快速模式（full: false）只在构建参数缺 --enable-libx264 时才产出 ffmpeg.components：版本项没挂而没有组件项，即 libx264 在
    ffmpegComponents: ffChecks.find(c => c.id === 'ffmpeg.components')
      ?? (ffmpegVersion.status === 'pass' ? { status: 'pass', found: 'libx264' } : { status: 'fail', found: null }),
    python: pyChecks.find(c => c.id === 'python.interpreter') ?? { status: 'fail', found: null },
    pythonPackages: pyChecks.find(c => c.id === 'python.packages') ?? { status: 'fail', found: null },
    raea: raeaC,
    pathtrace: ptC,
    blender: blC,
  };
}
