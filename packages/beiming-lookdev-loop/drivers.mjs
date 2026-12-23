// 零 Playwright Chromium CDP 与进程隔离外部驱动（bob_script / blender_py），严格 shell:false 与路径/超时边界（MIT）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processEnv, readSystemPathEnv } from '../../core/foundation/config.mjs';
import { composeContactSheet, DEFAULT_CHANNELS, SHEET_HEIGHT, SHEET_WIDTH, SUMMARY_SLOT_RECT } from './contact-sheet.mjs';
import { analyzeFrameMetrics, assertFrame, computeSsim, DEFAULT_THRESHOLDS, evaluateLookdevGate, validateThresholds } from './metrics.mjs';
import { decodePng, lookdevError, readFileNoFollow } from './png-codec.mjs';

export const SCHEMA_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'schemas', 'beiming-lookdev-loop.mcp.schema.json');
export const ALLOWED_TARGET_TYPES = Object.freeze(['webgpu_url', 'bob_script', 'blender_py']);
export const ALLOWED_CHANNELS = DEFAULT_CHANNELS;

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_PATH_OR_URL_LEN = 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_CDP_DISCOVERY_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 250;
const WAIT_CLOSE_MS = 1500;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const SAFE_CHILD_ENV_KEYS = new Set(['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR']);
const READY_EXPR = `(async()=>{if(document.readyState!=='complete')await new Promise(r=>window.addEventListener('load',r,{once:true}));if(window.__BEIMING_LOOKDEV_READY__)await Promise.resolve(window.__BEIMING_LOOKDEV_READY__);if(typeof requestAnimationFrame==='function')await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return true;})()`;
const captureChannels = (chs) => (chs.includes('luminance_heatmap') && chs.every((c) => c === 'luminance_heatmap') ? ['beauty', ...chs] : chs);

export function buildSafeChildEnv(baseEnv = processEnv(), extraEnv = {}) {
  const out = {};
  for (const src of [baseEnv, extraEnv]) for (const [k, v] of Object.entries(src ?? {})) if (typeof v === 'string' && SAFE_CHILD_ENV_KEYS.has(k.toUpperCase())) out[k] = v;
  return out;
}
function normalizeHost(hostname) {
  return String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '');
}
function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}
// Trust Domain 1 (DevTools discovery): local spawned Chromium is strictly loopback-only; explicit cdpEndpoint defaults to loopback or explicit cdpAllowedHosts, never page allowedHosts.
function isLoopbackHost(hostname) {
  const h = normalizeHost(hostname);
  return Boolean(h) && LOOPBACK_HOSTS.has(h);
}
function isAllowedHost(hostname, allowedHosts, label = 'allowedHosts') {
  if (allowedHosts !== undefined && allowedHosts !== null && !Array.isArray(allowedHosts)) throw lookdevError('INVALID_REQUEST', `${label} must be an array`);
  const h = normalizeHost(hostname);
  if (!h || h === '0.0.0.0' || h === '::') return false;
  return Array.isArray(allowedHosts) && allowedHosts.length ? allowedHosts.some((x) => typeof x === 'string' && normalizeHost(x) === h) : LOOPBACK_HOSTS.has(h);
}
function isAllowedCdpHost(hostname, { loopbackOnly = false, cdpAllowedHosts = null } = {}) {
  return loopbackOnly ? isLoopbackHost(hostname) : isAllowedHost(hostname, cdpAllowedHosts, 'cdpAllowedHosts');
}
// Trust Domain 2 (Page navigation & network subresources): gated by page allowedHosts (http/https for main frame; http/https/ws/wss for Fetch.requestPaused subresources).
function assertSafeNetworkUrl(raw, allowedHosts, protocols = ['http:', 'https:'], { maxLen = MAX_PATH_OR_URL_LEN } = {}) {
  const u = assertUrl(raw, protocols, { maxLen });
  if (u.username || u.password) throw lookdevError('INVALID_SOURCE', 'URL credentials are disallowed');
  if (!isAllowedHost(u.hostname, allowedHosts)) throw lookdevError('INVALID_SOURCE', `SSRF blocked non-loopback host: ${u.hostname}`);
  return u;
}
function assertSafeNavUrl(raw, allowedHosts) {
  return assertSafeNetworkUrl(raw, allowedHosts, ['http:', 'https:']);
}
// Trust Domain 3 (Browser-local non-network subresources in Fetch.requestPaused): allow validated data:, exact about:blank, and validated blob:; fail closed on all other schemes.
function assertSafeBlobSubresourceUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || hasControlChars(raw)) throw lookdevError('INVALID_SOURCE', 'invalid blob URL');
  let u; try { u = new URL(raw); } catch { throw lookdevError('INVALID_SOURCE', `invalid blob URL: ${raw}`); }
  if (u.protocol !== 'blob:') throw lookdevError('INVALID_SOURCE', `disallowed URL protocol: ${u.protocol}`);
  const inner = u.pathname;
  if (inner.startsWith('null/')) {
    if (!/^null\/[^/\s]+$/.test(inner) || inner === 'null/.' || inner === 'null/..') throw lookdevError('INVALID_SOURCE', `invalid opaque blob URL: ${raw}`);
    return u;
  }
  const innerU = assertSafeNetworkUrl(inner, allowedHosts, ['http:', 'https:'], { maxLen: Infinity });
  if (!innerU.pathname || innerU.pathname === '/') throw lookdevError('INVALID_SOURCE', `invalid blob URL path: ${raw}`);
  return u;
}
function assertSafeDataSubresourceUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || hasControlChars(raw)) throw lookdevError('INVALID_SOURCE', 'invalid data URL');
  let u; try { u = new URL(raw); } catch { throw lookdevError('INVALID_SOURCE', 'invalid data URL'); }
  if (u.protocol !== 'data:' || !u.pathname.includes(',')) throw lookdevError('INVALID_SOURCE', 'malformed data URL');
  return u;
}
export function classifyPausedRequestUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || hasControlChars(raw)) throw lookdevError('INVALID_SOURCE', 'paused request URL must be a valid non-empty string');
  if (raw === 'about:blank') return 'browser_local';
  let u; try { u = new URL(raw); } catch { throw lookdevError('INVALID_SOURCE', `invalid URL: ${raw}`); }
  if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') {
    assertSafeNetworkUrl(raw, allowedHosts, ['http:', 'https:', 'ws:', 'wss:'], { maxLen: Infinity });
    return 'network';
  }
  if (u.protocol === 'data:') {
    assertSafeDataSubresourceUrl(raw);
    return 'browser_local';
  }
  if (u.protocol === 'blob:') {
    assertSafeBlobSubresourceUrl(raw, allowedHosts);
    return 'browser_local';
  }
  throw lookdevError('INVALID_SOURCE', `disallowed URL protocol: ${u.protocol}`);
}
function isFaviconNetworkNoise(entry) {
  if (entry?.source !== 'network' || typeof entry?.url !== 'string' || !/\b404\b/.test(String(entry?.text ?? ''))) return false;
  try { return new URL(entry.url).pathname === '/favicon.ico'; } catch { return false; }
}
async function readJsonBounded(res, maxBytes, ctrl) {
  const cl = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(cl) && cl > maxBytes) { ctrl?.abort(); throw lookdevError('DRIVER_FAILED', `CDP discovery exceeds ${maxBytes} bytes`); }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader(), chunks = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { reader.cancel().catch(() => {}); ctrl?.abort(); throw lookdevError('DRIVER_FAILED', `CDP discovery exceeds ${maxBytes} bytes`); }
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const data = await res.json();
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > maxBytes) throw lookdevError('DRIVER_FAILED', `CDP discovery exceeds ${maxBytes} bytes`);
  return data;
}

export const isUnsafeRelPath = (p) => typeof p !== 'string' || p.trim().length === 0 || p.length > MAX_PATH_OR_URL_LEN || p.includes('\0') || path.isAbsolute(p) || path.win32.isAbsolute(p) || /^[A-Za-z]:/.test(p) || /^[/\\]{2}/.test(p) || p.split(/[/\\]/).includes('..') || /^(?:\.\.\/|\.\.$)/.test(path.posix.normalize(p.replace(/\\/g, '/')));
export function resolveSafeWorkspacePath(relPath, cwd = process.cwd(), { mustExist = false, missingCode = 'DRIVER_FAILED' } = {}) {
  if (isUnsafeRelPath(relPath)) throw lookdevError('PATH_TRAVERSAL', `path escapes workspace boundary: ${String(relPath)}`);
  const segs = relPath.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (!segs.length) throw lookdevError('PATH_TRAVERSAL', `invalid workspace-relative path: ${String(relPath)}`);
  let root, realLast;
  try { root = fs.realpathSync(cwd); } catch (err) { throw lookdevError('PATH_TRAVERSAL', `cannot resolve workspace root: ${err?.code ?? err?.message}`); }
  let last = root, cur = root;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) { if (err?.code === 'ENOENT' && !mustExist) break; throw lookdevError(err?.code === 'ENOENT' ? missingCode : 'PATH_TRAVERSAL', `cannot inspect path segment: ${relPath} (${err?.code ?? err?.message})`); }
    if (st.isSymbolicLink()) throw lookdevError('PATH_TRAVERSAL', `symlink path rejected: ${relPath}`);
    last = cur;
  }
  try { realLast = fs.realpathSync(last); } catch (err) { throw lookdevError('PATH_TRAVERSAL', `cannot resolve real path: ${relPath} (${err?.code ?? err?.message})`); }
  const rel = path.relative(root, realLast);
  if (rel !== '' && (/^\.\.(?:[/\\]|$)/.test(rel) || path.isAbsolute(rel))) throw lookdevError('PATH_TRAVERSAL', `resolved path escapes workspace boundary: ${relPath}`);
  return path.join(root, ...segs);
}
function isExecutable(filePath) {
  try { if (!fs.statSync(filePath).isFile()) return false; if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK); return true; } catch { return false; }
}
export function resolveExecutable(bin, label) {
  if (typeof bin !== 'string' || !bin.trim() || bin.includes('\0')) throw lookdevError('DRIVER_UNAVAILABLE', `${label} executable not specified`);
  if (bin.includes('/') || bin.includes('\\')) {
    const abs = path.resolve(bin);
    if (!isExecutable(abs)) throw lookdevError('DRIVER_UNAVAILABLE', `${label} binary not executable: ${bin}`);
    return abs;
  }
  const envMap = readSystemPathEnv();
  const pathVal = Object.values(envMap).find((v) => typeof v === 'string' && v.length > 0) ?? '';
  const exts = process.platform === 'win32' ? ['.EXE', '.COM'] : [''];
  for (const dir of pathVal.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) { const cand = path.join(dir, ext && bin.toLowerCase().endsWith(ext.toLowerCase()) ? bin : bin + ext); if (isExecutable(cand)) return path.resolve(cand); }
  }
  throw lookdevError('DRIVER_UNAVAILABLE', `${label} binary not found in PATH: ${bin}`);
}
export function findChromiumBin(override) {
  if (override !== undefined) return resolveExecutable(override, 'chromium');
  for (const name of CHROMIUM_CANDIDATES) { try { return resolveExecutable(name, 'chromium'); } catch { /* next */ } }
  throw lookdevError('DRIVER_UNAVAILABLE', 'no system Chromium binary found (set chromiumBin or cdpEndpoint)');
}
const CHROMIUM_CANDIDATES = process.platform === 'win32' ? ['chromium.exe', 'chrome.exe', 'msedge.exe'] : ['chromium', 'chromium-browser', 'google-chrome'];
function killProcessTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { env: buildSafeChildEnv(), shell: false, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* ignore */ }
  } else {
    try { if (child.pid) process.kill(-child.pid, signal); } catch { /* group gone */ }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((res) => child.once('close', res));
  killProcessTree(child, 'SIGTERM');
  const t = setTimeout(() => killProcessTree(child, 'SIGKILL'), KILL_GRACE_MS); t.unref?.();
  await Promise.race([closed, new Promise((res) => { const w = setTimeout(res, WAIT_CLOSE_MS); w.unref?.(); })]);
  clearTimeout(t); killProcessTree(child, 'SIGKILL');
  child.stdout?.destroy(); child.stderr?.destroy();
}
function assertUrl(raw, protocols = ['http:', 'https:'], { maxLen = MAX_PATH_OR_URL_LEN } = {}) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > maxLen || hasControlChars(raw)) throw lookdevError('INVALID_SOURCE', Number.isFinite(maxLen) ? `source must be a non-empty string <= ${maxLen} chars` : 'source must be a valid non-empty string');
  let u; try { u = new URL(raw); } catch { throw lookdevError('INVALID_SOURCE', `invalid URL: ${raw}`); }
  if (!protocols.includes(u.protocol)) throw lookdevError('INVALID_SOURCE', `disallowed URL protocol: ${u.protocol}`);
  return u;
}
function spawnBounded(bin, args, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, maxOutputBytes = MAX_OUTPUT_BYTES } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw lookdevError('INVALID_REQUEST', `timeoutMs must be positive, got ${String(timeoutMs)}`);
  return new Promise((resolve, reject) => {
    let child, settled = false, timedOut = false;
    const out = [], err = [], oState = { bytes: 0 }, eState = { bytes: 0 };
    const push = (bufs, st, chunk) => { if (st.bytes < maxOutputBytes) { const take = chunk.subarray(0, maxOutputBytes - st.bytes); bufs.push(take); st.bytes += take.length; } };
    try { child = spawn(bin, args, { cwd, env: buildSafeChildEnv(), shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' }); }
    catch (e) { reject(lookdevError('DRIVER_UNAVAILABLE', `failed to spawn ${path.basename(bin)}: ${e.message}`)); return; }
    const finish = (fn, val) => { clearTimeout(timer); if (!settled) { settled = true; fn(val); } };
    const timer = setTimeout(() => { if (!settled) { timedOut = true; stopChild(child).finally(() => finish(reject, lookdevError('DRIVER_TIMEOUT', `driver exceeded ${timeoutMs}ms: ${path.basename(bin)}`))); } }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (c) => push(out, oState, c));
    child.stderr.on('data', (c) => push(err, eState, c));
    child.once('error', (e) => { if (!timedOut) finish(reject, lookdevError('DRIVER_UNAVAILABLE', `spawn error for ${path.basename(bin)}: ${e.message}`)); });
    child.once('close', (code, signal) => {
      if (timedOut) return;
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) finish(resolve, { stdout: Buffer.concat(out).toString('utf8'), stderr });
      else finish(reject, lookdevError('DRIVER_FAILED', `${path.basename(bin)} exited code=${code ?? 'null'} signal=${signal ?? 'none'}: ${stderr.trim().slice(0, 240)}`));
    });
  });
}
function decodeStrictPng(buf, label) {
  try { return decodePng(buf); } catch (err) { throw lookdevError('CORRUPT_PNG', `${label}: ${err.message}`); }
}
export function buildExternalDriverArgs(request, sourceAbs, outDir) {
  return request.target_type === 'bob_script'
    ? [sourceAbs, '--camera-rig', request.camera_rig_id, '--channels', captureChannels(request.channels).join(','), '--out-dir', outDir]
    : ['--background', '--factory-startup', '--python-exit-code', '1', '--python', sourceAbs, '--', '--camera-rig', request.camera_rig_id, '--channels', captureChannels(request.channels).join(','), '--out-dir', outDir];
}
export async function captureExternalProcessDriver({ request, bin, argsBuilder, timeoutMs = DEFAULT_TIMEOUT_MS, workspaceRoot = process.cwd(), maxOutputBytes = MAX_OUTPUT_BYTES }) {
  if (request.target_type !== 'bob_script' && request.target_type !== 'blender_py') throw lookdevError('INVALID_TARGET_TYPE', `unsupported external driver target: ${request.target_type}`);
  const sourceAbs = resolveSafeWorkspacePath(request.source, workspaceRoot, { mustExist: true, missingCode: 'DRIVER_FAILED' });
  readFileNoFollow(sourceAbs, { statOnly: true, errCode: 'DRIVER_FAILED' });
  const exe = resolveExecutable(bin ?? (request.target_type === 'bob_script' ? 'bob' : 'blender'), request.target_type);
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lookdev-drv-')));
  try {
    const reqChannels = captureChannels(request.channels);
    const driverReq = reqChannels === request.channels ? request : { ...request, channels: reqChannels };
    const args = argsBuilder ? argsBuilder({ sourceAbs, request: driverReq, outDir: tmpDir }) : buildExternalDriverArgs(driverReq, sourceAbs, tmpDir);
    await spawnBounded(exe, args, { cwd: tmpDir, timeoutMs, maxOutputBytes });
    const frames = {};
    for (const ch of reqChannels) {
      let checked;
      try { checked = resolveSafeWorkspacePath(`${ch}.png`, tmpDir, { mustExist: true, missingCode: 'MISSING_CHANNEL' }); } catch (err) {
        if (err?.code === 'MISSING_CHANNEL' && ch === 'luminance_heatmap') continue;
        throw err;
      }
      frames[ch] = decodeStrictPng(readFileNoFollow(checked, { errCode: 'CORRUPT_PNG' }), ch);
    }
    return frames;
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}
function waitForDevToolsWs(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false, buf = '';
    const done = (fn, v) => { clearTimeout(timer); if (!settled) { settled = true; fn(v); } };
    const timer = setTimeout(() => done(reject, lookdevError('DRIVER_TIMEOUT', `chromium DevTools startup exceeded ${timeoutMs}ms`)), timeoutMs); timer.unref?.();
    child.stderr.on('data', (c) => { buf = (buf + c.toString('utf8')).slice(-16384); const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)\s/); if (m) done(resolve, m[1]); });
    child.once('error', (e) => done(reject, lookdevError('DRIVER_UNAVAILABLE', `chromium spawn failed: ${e.message}`)));
    child.once('close', (code) => done(reject, lookdevError('DRIVER_FAILED', `chromium exited before DevTools ready (code=${code})`)));
  });
}
export function buildChromiumLaunchArgs(profileDir, { isRoot = typeof process.getuid === 'function' && process.getuid() === 0 } = {}) {
  return ['--headless=new', '--disable-gpu-sandbox', ...(isRoot ? ['--no-sandbox'] : []), '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'];
}
function isPageTargetWsPath(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  return /^\/devtools\/page\/[^/\0\\\s]+$/i.test(decoded) && !/\/devtools\/page\/\.\.?$/i.test(decoded);
}
async function resolveCdpWsUrl(endpoint, timeoutMs, fetchImpl, { loopbackOnly = false, cdpAllowedHosts = null } = {}) {
  const hostPolicy = { loopbackOnly, cdpAllowedHosts };
  const u = assertUrl(endpoint, ['http:', 'https:', 'ws:', 'wss:']);
  if (u.username || u.password) throw lookdevError('INVALID_SOURCE', 'CDP endpoint credentials are disallowed');
  if (!isAllowedCdpHost(u.hostname, hostPolicy)) throw lookdevError('INVALID_SOURCE', loopbackOnly ? `SSRF blocked non-loopback local CDP host: ${u.hostname}` : `SSRF blocked CDP host: ${u.hostname}`);
  // Only allow direct WS passthrough for explicit page target URLs; browser-level and ambiguous WS URLs must resolve via /json/list.
  if ((u.protocol === 'ws:' || u.protocol === 'wss:') && isPageTargetWsPath(u.pathname)) return u.href;
  const httpBase = u.protocol === 'ws:' || u.protocol === 'wss:'
    ? `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`
    : `${u.origin}${u.pathname.replace(/\/json(?:\/(?:version|list|protocol))?\/?$/i, '').replace(/\/+$/, '')}`;
  const expHost = normalizeHost(u.hostname);
  const expHttpProto = u.protocol === 'https:' || u.protocol === 'wss:' ? 'https:' : 'http:';
  const expPort = u.port || (expHttpProto === 'https:' ? '443' : '80');
  const expWsProto = expHttpProto === 'https:' ? 'wss:' : 'ws:';
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), timeoutMs); t.unref?.();
  try {
    // Reject all HTTP redirects during CDP discovery so an allowed loopback endpoint cannot pivot to arbitrary hosts.
    const res = await fetchImpl(`${httpBase}/json/list`, { signal: ctrl.signal, redirect: 'manual' });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      res.body?.cancel?.().catch(() => {}); ctrl.abort();
      throw lookdevError('DRIVER_FAILED', `CDP discovery redirect blocked (HTTP ${res.status})`);
    }
    if (typeof res.url === 'string' && res.url.length > 0) {
      let finalU;
      try { finalU = assertUrl(res.url, ['http:', 'https:']); } catch (err) {
        res.body?.cancel?.().catch(() => {}); ctrl.abort();
        throw err;
      }
      const finalHost = normalizeHost(finalU.hostname);
      const finalPort = finalU.port || (finalU.protocol === 'https:' ? '443' : '80');
      if (finalU.username || finalU.password || finalU.protocol !== expHttpProto || !isAllowedCdpHost(finalHost, hostPolicy) || finalHost !== expHost || finalPort !== expPort) {
        res.body?.cancel?.().catch(() => {}); ctrl.abort();
        throw lookdevError('DRIVER_FAILED', `CDP discovery redirect blocked: ${finalU.origin}`);
      }
    }
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw lookdevError('DRIVER_FAILED', `CDP discovery HTTP ${res.status}`);
    }
    const targets = await readJsonBounded(res, MAX_CDP_DISCOVERY_BYTES, ctrl);
    const page = Array.isArray(targets) ? targets.find((x) => x?.type === 'page' && typeof x.webSocketDebuggerUrl === 'string') : null;
    if (!page) throw lookdevError('DRIVER_FAILED', 'no CDP page target with webSocketDebuggerUrl');
    const wsU = assertUrl(page.webSocketDebuggerUrl, ['ws:', 'wss:']);
    const wsHost = normalizeHost(wsU.hostname);
    const wsPort = wsU.port || (wsU.protocol === 'wss:' ? '443' : '80');
    if (wsU.username || wsU.password || wsU.protocol !== expWsProto || !isAllowedCdpHost(wsHost, hostPolicy) || wsHost !== expHost || wsPort !== expPort) {
      throw lookdevError('DRIVER_FAILED', `CDP webSocketDebuggerUrl origin mismatch: ${wsU.origin}`);
    }
    if (!isPageTargetWsPath(wsU.pathname)) {
      throw lookdevError('DRIVER_FAILED', `CDP webSocketDebuggerUrl is not a page target: ${wsU.pathname}`);
    }
    return wsU.href;
  } catch (err) {
    if (err?.code) throw err;
    throw lookdevError(ctrl.signal.aborted ? 'DRIVER_TIMEOUT' : 'DRIVER_UNAVAILABLE', `CDP endpoint unreachable: ${err.message}`);
  } finally { clearTimeout(t); }
}
function connectCdp(wsUrl, timeoutMs, WebSocketImpl) {
  if (typeof WebSocketImpl !== 'function') throw lookdevError('DRIVER_UNAVAILABLE', 'global WebSocket unavailable (requires Node >= 22)');
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(wsUrl), pending = new Map(), listeners = new Map(), waiters = new Set();
    if ('binaryType' in ws) ws.binaryType = 'arraybuffer';
    let seq = 0, opened = false;
    const openTimer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(lookdevError('DRIVER_TIMEOUT', `CDP WebSocket open timeout (${timeoutMs}ms)`)); }, timeoutMs); openTimer.unref?.();
    const failAll = (err) => { for (const p of pending.values()) { clearTimeout(p.t); p.rej(err); } pending.clear(); for (const w of waiters) w(err); waiters.clear(); };
    const on = (ev, fn) => { const s = listeners.get(ev) ?? new Set(); s.add(fn); listeners.set(ev, s); return () => s.delete(fn); };
    ws.addEventListener('open', () => {
      opened = true; clearTimeout(openTimer);
      resolve({
        send(method, params = {}, ms = timeoutMs) {
          const id = ++seq;
          return new Promise((res, rej) => {
            const t = setTimeout(() => { pending.delete(id); rej(lookdevError('DRIVER_TIMEOUT', `CDP ${method} timed out (${ms}ms)`)); }, ms); t.unref?.();
            pending.set(id, { res, rej, t });
            try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(t); pending.delete(id); rej(lookdevError('DRIVER_FAILED', `CDP send failed: ${e.message}`)); }
          });
        },
        waitEvent(method, ms = timeoutMs) {
          return new Promise((res, rej) => {
            let done = false;
            const fin = (fn, v) => { if (done) return; done = true; clearTimeout(t); off(); waiters.delete(onErr); fn(v); };
            const onErr = (e) => fin(rej, e);
            const off = on(method, (p) => fin(res, p));
            const t = setTimeout(() => fin(rej, lookdevError('DRIVER_TIMEOUT', `CDP event ${method} timed out (${ms}ms)`)), ms); t.unref?.();
            waiters.add(onErr);
          });
        },
        on,
        close() { failAll(lookdevError('DRIVER_FAILED', 'CDP connection closed')); try { ws.close(); } catch { /* ignore */ } },
      });
    });
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (msg?.id === undefined && typeof msg?.method === 'string') { for (const fn of listeners.get(msg.method) ?? []) fn(msg.params ?? {}); return; }
      const entry = pending.get(msg?.id); if (!entry) return;
      pending.delete(msg.id); clearTimeout(entry.t);
      if (msg.error) entry.rej(lookdevError('DRIVER_FAILED', `CDP error: ${msg.error.message ?? JSON.stringify(msg.error)}`));
      else entry.res(msg.result ?? {});
    });
    ws.addEventListener('error', () => { const e = lookdevError('DRIVER_UNAVAILABLE', 'CDP WebSocket error'); if (!opened) { clearTimeout(openTimer); reject(e); } failAll(e); });
    ws.addEventListener('close', () => { const e = lookdevError('DRIVER_FAILED', 'CDP WebSocket closed unexpectedly'); if (!opened) { clearTimeout(openTimer); reject(e); } failAll(e); });
  });
}
export async function captureWebgpuUrlCdp({ request, chromiumBin, cdpEndpoint, isRoot, allowedHosts, cdpAllowedHosts, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket }) {
  const baseUrl = assertSafeNavUrl(request.source, allowedHosts);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw lookdevError('INVALID_REQUEST', `timeoutMs must be positive, got ${String(timeoutMs)}`);
  const deadline = Date.now() + timeoutMs;
  const rem = () => { const r = deadline - Date.now(); if (r <= 0) throw lookdevError('DRIVER_TIMEOUT', `CDP capture exceeded ${timeoutMs}ms`); return r; };
  let child = null, profileDir = null, cdp = null;
  try {
    const rawWs = cdpEndpoint
      ? await resolveCdpWsUrl(cdpEndpoint, rem(), fetchImpl, { loopbackOnly: false, cdpAllowedHosts })
      : await (async () => {
        const exe = findChromiumBin(chromiumBin);
        profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lookdev-cdp-')));
        child = spawn(exe, buildChromiumLaunchArgs(profileDir, { isRoot }), { env: buildSafeChildEnv(), shell: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
        return resolveCdpWsUrl(await waitForDevToolsWs(child, rem()), rem(), fetchImpl, { loopbackOnly: true });
      })();
    cdp = await connectCdp(rawWs, rem(), WebSocketImpl);
    await cdp.send('Network.enable', {}, rem());
    await cdp.send('Page.enable', {}, rem());
    await cdp.send('Runtime.enable', {}, rem());
    await cdp.send('Log.enable', {}, rem());
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, rem());
    const frames = {};
    for (const ch of captureChannels(request.channels)) {
      if (ch === 'luminance_heatmap') continue;
      const nav = new URL(baseUrl.href);
      if (ch === 'beauty') nav.searchParams.delete('lookdev_channel');
      else nav.searchParams.set('lookdev_channel', ch);
      let mainFrameId = null, mainDocStatus = null, ssrfErr = null, redirErr = null;
      const runtimeErrors = [], pendingFails = new Set();
      let rejectSsrf = null;
      const ssrfAbort = new Promise((_, rej) => { rejectSsrf = rej; });
      ssrfAbort.catch(() => {});
      const raceSsrf = (p) => Promise.race([p, ssrfAbort]);
      const pushRuntimeErr = (msg) => { if (runtimeErrors.length < 20) runtimeErrors.push(String(msg).slice(0, 240)); };
      // Pre-flight SSRF gate: classify paused requests into network (http/https/ws/wss) vs browser-local (blob/data/about:blank); all other schemes fail closed.
      const offFetch = cdp.on('Fetch.requestPaused', (p) => {
        const reqId = p?.requestId;
        const ms = Math.max(1, deadline - Date.now());
        try {
          classifyPausedRequestUrl(p?.request?.url, allowedHosts);
        } catch (e) {
          const failP = typeof reqId === 'string'
            ? cdp.send('Fetch.failRequest', { requestId: reqId, errorReason: 'BlockedByClient' }, Math.min(ms, 2000)).catch(() => {})
            : Promise.resolve();
          pendingFails.add(failP);
          failP.finally(() => pendingFails.delete(failP));
          if (!ssrfErr) { ssrfErr = e; failP.finally(() => rejectSsrf(e)); }
          return;
        }
        if (typeof reqId === 'string') cdp.send('Fetch.continueRequest', { requestId: reqId }, ms).catch(() => {});
      });
      const offResp = cdp.on('Network.responseReceived', (p) => { if (p?.type === 'Document' && (!mainFrameId || p?.frameId === mainFrameId) && typeof p?.response?.status === 'number') mainDocStatus = p.response.status; });
      const offReq = cdp.on('Network.requestWillBeSent', (p) => { if (p?.type === 'Document' && p?.redirectResponse && typeof p?.request?.url === 'string') { try { assertSafeNavUrl(p.request.url, allowedHosts); } catch (e) { if (!redirErr) redirErr = e; } } });
      const offEx = cdp.on('Runtime.exceptionThrown', (p) => {
        const ex = p?.exceptionDetails;
        const msg = ex?.exception?.description ?? (ex?.exception?.value !== undefined ? String(ex.exception.value) : null) ?? ex?.text ?? 'uncaught exception';
        pushRuntimeErr(`exception: ${msg}`);
      });
      const offCon = cdp.on('Runtime.consoleAPICalled', (p) => {
        if (p?.type !== 'error') return;
        const txt = Array.isArray(p.args) ? p.args.map((a) => a?.description ?? (a?.value !== undefined ? String(a.value) : a?.unserializableValue ?? a?.type ?? '')).filter(Boolean).join(' ') : '';
        pushRuntimeErr(`console.error: ${txt || 'console error'}`);
      });
      const offLog = cdp.on('Log.entryAdded', (p) => {
        const entry = p?.entry;
        if (entry?.level !== 'error' || isFaviconNetworkNoise(entry)) return;
        pushRuntimeErr(`log.error: ${entry.text ?? 'browser log error'}`);
      });
      try {
        const loaded = cdp.waitEvent('Page.loadEventFired', rem()); loaded.catch(() => {});
        const navRes = await raceSsrf(cdp.send('Page.navigate', { url: nav.href }, rem()));
        if (ssrfErr) throw ssrfErr;
        if (navRes?.errorText) throw lookdevError('DRIVER_FAILED', `CDP navigation error for ${ch}: ${navRes.errorText}`);
        if (typeof navRes?.frameId === 'string') mainFrameId = navRes.frameId;
        await raceSsrf(loaded);
        if (ssrfErr) throw ssrfErr;
        if (redirErr) throw lookdevError('DRIVER_FAILED', `redirect blocked for ${ch}: ${redirErr.message}`);
        if (typeof mainDocStatus !== 'number' || mainDocStatus < 200 || mainDocStatus >= 300) throw lookdevError('DRIVER_FAILED', `main document HTTP status invalid for ${ch}: ${String(mainDocStatus)}`);
        const evalRes = await raceSsrf(cdp.send('Runtime.evaluate', { expression: READY_EXPR, awaitPromise: true, returnByValue: true }, rem()));
        if (ssrfErr) throw ssrfErr;
        if (evalRes?.exceptionDetails) throw lookdevError('DRIVER_FAILED', `readiness script failed for ${ch}: ${evalRes.exceptionDetails.exception?.description ?? evalRes.exceptionDetails.text ?? 'exception'}`);
        if (evalRes?.result?.value !== true) throw lookdevError('DRIVER_FAILED', `readiness script did not return true for ${ch}: ${JSON.stringify(evalRes?.result?.value ?? null)}`);
        const locRes = await raceSsrf(cdp.send('Runtime.evaluate', { expression: 'String(window.location.href)', returnByValue: true }, rem()));
        if (ssrfErr) throw ssrfErr;
        if (locRes?.exceptionDetails) throw lookdevError('DRIVER_FAILED', `location check failed for ${ch}: ${locRes.exceptionDetails.exception?.description ?? locRes.exceptionDetails.text ?? 'exception'}`);
        if (typeof locRes?.result?.value !== 'string') throw lookdevError('INVALID_SOURCE', `invalid final location.href for ${ch}: ${String(locRes?.result?.value ?? null)}`);
        assertSafeNavUrl(locRes.result.value, allowedHosts);
        if (runtimeErrors.length) throw lookdevError('DRIVER_FAILED', `page runtime errors for ${ch}: ${runtimeErrors.join('; ')}`);
        const shot = await raceSsrf(cdp.send('Page.captureScreenshot', { format: 'png' }, rem()));
        if (ssrfErr) throw ssrfErr;
        if (runtimeErrors.length) throw lookdevError('DRIVER_FAILED', `page runtime errors for ${ch}: ${runtimeErrors.join('; ')}`);
        if (!shot || typeof shot.data !== 'string' || !shot.data.length) throw lookdevError('MISSING_CHANNEL', `CDP returned empty screenshot for channel: ${ch}`);
        frames[ch] = decodeStrictPng(Buffer.from(shot.data, 'base64'), `cdp:${ch}`);
      } catch (err) {
        if (pendingFails.size) await Promise.allSettled(pendingFails);
        if (ssrfErr) throw ssrfErr;
        throw err;
      } finally { offFetch(); offResp(); offReq(); offEx(); offCon(); offLog(); }
    }
    return frames;
  } finally {
    if (cdp) cdp.close();
    if (child) await stopChild(child);
    if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}
export function createDefaultDrivers(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, ws = opts.workspaceRoot ?? process.cwd(), maxOutputBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  return {
    webgpu_url: (request) => captureWebgpuUrlCdp({ request, chromiumBin: opts.chromiumBin, cdpEndpoint: opts.cdpEndpoint, isRoot: opts.isRoot, allowedHosts: opts.allowedHosts, cdpAllowedHosts: opts.cdpAllowedHosts, timeoutMs, fetchImpl: opts.fetchImpl, WebSocketImpl: opts.WebSocketImpl }),
    bob_script: (request) => captureExternalProcessDriver({ request, bin: opts.bobBin, argsBuilder: opts.bobArgsBuilder, timeoutMs, workspaceRoot: ws, maxOutputBytes }),
    blender_py: (request) => captureExternalProcessDriver({ request, bin: opts.blenderBin, argsBuilder: opts.blenderArgsBuilder, timeoutMs, workspaceRoot: ws, maxOutputBytes }),
  };
}
function assertSafeSource(targetType, source) {
  if (typeof source !== 'string' || !source.trim() || source.length > MAX_PATH_OR_URL_LEN || source.includes('\0')) throw lookdevError('INVALID_SOURCE', `source must be a non-empty string <= ${MAX_PATH_OR_URL_LEN} chars without null bytes`);
  if (targetType === 'webgpu_url') { assertUrl(source); return source; }
  if (isUnsafeRelPath(source)) throw lookdevError('PATH_TRAVERSAL', `source path escapes workspace boundary: ${source}`);
  return source;
}
export function validateCaptureRequest(req) {
  if (!req || typeof req !== 'object') throw lookdevError('INVALID_REQUEST', 'request must be an object');
  if (!ALLOWED_TARGET_TYPES.includes(req.target_type)) throw lookdevError('INVALID_TARGET_TYPE', `unsupported target_type: ${String(req.target_type)}`);
  const source = assertSafeSource(req.target_type, req.source);
  if (req.previous_sheet_path !== undefined && isUnsafeRelPath(req.previous_sheet_path)) throw lookdevError('PATH_TRAVERSAL', `invalid previous_sheet_path: ${req.previous_sheet_path}`);
  if (req.output_path !== undefined && isUnsafeRelPath(req.output_path)) throw lookdevError('PATH_TRAVERSAL', `invalid output_path: ${req.output_path}`);
  if (typeof req.camera_rig_id !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(req.camera_rig_id)) throw lookdevError('INVALID_CAMERA_RIG', `invalid camera_rig_id: ${String(req.camera_rig_id)}`);
  const channels = req.channels ?? [...ALLOWED_CHANNELS], seen = new Set();
  if (!Array.isArray(channels) || !channels.length) throw lookdevError('INVALID_CHANNELS', 'channels must be a non-empty array');
  for (const ch of channels) {
    if (!ALLOWED_CHANNELS.includes(ch)) throw lookdevError('INVALID_CHANNEL', `unsupported channel: ${String(ch)}`);
    if (seen.has(ch)) throw lookdevError('INVALID_CHANNELS', `duplicate channel: ${ch}`);
    seen.add(ch);
  }
  const out = { target_type: req.target_type, source, camera_rig_id: req.camera_rig_id, channels, thresholds: validateThresholds(req.thresholds) };
  if (req.previous_sheet_path !== undefined) out.previous_sheet_path = req.previous_sheet_path;
  if (req.output_path !== undefined) out.output_path = req.output_path;
  return out;
}
const toFrame = (v) => (v instanceof Uint8Array ? decodePng(v) : v);
function unlinkStaleFile(safePath) {
  if (!safePath) return;
  try { const st = fs.lstatSync(safePath); if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(safePath); } catch { /* absent */ }
}
function finalizeCapture({ valid, frames, previousSheetPng, safeOutPath, safePrevPath }) {
  if (!frames || typeof frames !== 'object' || Array.isArray(frames) || !Object.keys(frames).length) {
    unlinkStaleFile(safeOutPath);
    return { schema_version: 1, pass: false, target_type: valid.target_type, camera_rig_id: valid.camera_rig_id, channels: valid.channels, contact_sheet: null, metrics: null, thresholds: { black_clip_max_pct: valid.thresholds.black_clip_max_pct ?? DEFAULT_THRESHOLDS.blackClipMaxPct, white_clip_max_pct: valid.thresholds.white_clip_max_pct ?? DEFAULT_THRESHOLDS.whiteClipMaxPct }, errors: [{ code: 'MISSING_FRAMES', message: 'frames map is empty or missing' }] };
  }
  try {
    const decoded = Object.fromEntries(Object.entries(frames).map(([k, v]) => [k, toFrame(v)]));
    for (const [k, f] of Object.entries(decoded)) assertFrame(f, k);
    const reqSet = new Set(valid.channels);
    const primaryKey = (reqSet.has('beauty') && decoded.beauty ? 'beauty' : null) ?? valid.channels.find((ch) => ch !== 'luminance_heatmap' && decoded[ch]) ?? (decoded.beauty ? 'beauty' : Object.keys(decoded).find((k) => k !== 'luminance_heatmap')) ?? valid.channels.find((ch) => decoded[ch]);
    if (!primaryKey) throw lookdevError('MISSING_CHANNEL', `required channel missing: ${valid.channels[0]}`);
    const prevRef = previousSheetPng != null ? previousSheetPng : safePrevPath !== null ? readFileNoFollow(safePrevPath, { errCode: 'PNG_READ_FAILED' }) : null;
    const baseMetrics = analyzeFrameMetrics(decoded[primaryKey]);
    const baseSheet = composeContactSheet({ frames: decoded, cameraRigId: valid.camera_rig_id, targetType: valid.target_type, channels: valid.channels, metrics: baseMetrics, gate: null });
    const ssimResult = prevRef != null ? computeSsim(decodePng(baseSheet.png), toFrame(prevRef), { excludeRect: SUMMARY_SLOT_RECT }) : null;
    const metrics = { ...baseMetrics, ssim: ssimResult ? ssimResult.ssim : null, diff_ratio: ssimResult ? ssimResult.diff_ratio : null, changed_region_ratio: ssimResult ? ssimResult.changed_region_ratio : null };
    const gate = evaluateLookdevGate({ metrics: baseMetrics, ssimResult, thresholds: valid.thresholds });
    const finalSheet = composeContactSheet({ frames: decoded, cameraRigId: valid.camera_rig_id, targetType: valid.target_type, channels: valid.channels, metrics, gate, outputPath: safeOutPath });
    return {
      schema_version: 1, pass: gate.pass, target_type: valid.target_type, camera_rig_id: valid.camera_rig_id, channels: valid.channels,
      contact_sheet: { path: finalSheet.path, file_url: finalSheet.path ? pathToFileURL(finalSheet.path).href : null, format: 'png', width: SHEET_WIDTH, height: SHEET_HEIGHT, sha256: finalSheet.sha256, slots: finalSheet.slots },
      metrics, thresholds: gate.thresholds, errors: gate.errors,
    };
  } catch (err) { unlinkStaleFile(safeOutPath); throw err; }
}
export function runLookdevCapture({ request, frames, previousSheetPng = null, outputPath = null, drivers = null, driverOptions = {} }) {
  const resolveRoots = (valid) => {
    const wsRoot = driverOptions?.workspaceRoot ?? process.cwd();
    const outRaw = outputPath ?? valid.output_path ?? null;
    return {
      wsRoot,
      safeOutPath: outRaw !== null ? resolveSafeWorkspacePath(outRaw, wsRoot) : null,
      safePrevPath: valid.previous_sheet_path !== undefined ? resolveSafeWorkspacePath(valid.previous_sheet_path, wsRoot) : null,
    };
  };
  if (frames !== undefined) {
    const valid = validateCaptureRequest(request);
    const { safeOutPath, safePrevPath } = resolveRoots(valid);
    return finalizeCapture({ valid, frames, previousSheetPng, safeOutPath, safePrevPath });
  }
  return Promise.resolve().then(async () => {
    const valid = validateCaptureRequest(request);
    const { wsRoot, safeOutPath, safePrevPath } = resolveRoots(valid);
    const registry = drivers ?? createDefaultDrivers({ ...driverOptions, workspaceRoot: wsRoot });
    const driver = registry?.[valid.target_type];
    if (typeof driver !== 'function') { unlinkStaleFile(safeOutPath); throw lookdevError('DRIVER_UNAVAILABLE', `no driver registered for target_type: ${valid.target_type}`); }
    try { return finalizeCapture({ valid, frames: await driver(valid), previousSheetPng, safeOutPath, safePrevPath }); }
    catch (err) { unlinkStaleFile(safeOutPath); throw err; }
  });
}
