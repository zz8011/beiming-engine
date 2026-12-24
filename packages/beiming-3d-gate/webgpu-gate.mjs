// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-Playwright headless Chromium CDP WebGPU gate (Node >= 22 built-ins only).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processEnv, readRegisteredEnv, readSystemPathEnv } from '../../core/foundation/config.mjs';
import { groupAlive } from '../../core/foundation/proc.mjs';
import { resolveBudget } from './budgets.mjs';
import { compactGateResult } from './inspect-glb.mjs';

const MAX_URL_LEN = 2048, MAX_STDIO_BYTES = 64 * 1024, MAX_PRESETS = 32;
const PRESET_KEYS = ['name', 'position', 'target', 'fov_deg'];
const hasCtrl = s => /\p{Cc}/u.test(s);
const tryRun = fn => { try { fn(); } catch { /* best-effort cleanup */ } };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFin = v => typeof v === 'number' && Number.isFinite(v);
const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0;
const isNonNegFin = v => isFin(v) && v >= 0;
const isStrArr = v => Array.isArray(v) && v.every(s => typeof s === 'string' && s.trim().length > 0);
const fail = (profile, code, extra = {}) => compactGateResult({ pass: false, profile, ...extra, failures: [code, ...(extra.failures || [])] });
const coded = (code, msg = code) => Object.assign(new Error(msg), { code });
const waitMs = (ms, ...sigs) => new Promise(res => {
  const active = sigs.filter(Boolean);
  if (active.some(s => s.aborted)) { res(); return; }
  const done = () => {
    clearTimeout(t);
    for (const s of active) s.removeEventListener('abort', done);
    res();
  };
  const t = setTimeout(done, ms);
  for (const s of active) s.addEventListener('abort', done, { once: true });
});

const BLOCKED_HOSTS = new Set(['metadata.google.internal', 'metadata.goog', 'instance-data']);
const CONTAINER_CGROUP_RE = /docker|containerd|kubepods|lxc|podman/i;

function parseIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  return octets.every(n => n >= 0 && n <= 255) ? octets : null;
}
function isBlockedIpv4([a, b, c, d], allowLoopback) {
  if (a === 127) return !(allowLoopback && b === 0 && c === 0 && d === 1);
  return a === 0 || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0 && c === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19))
    || a >= 224;
}
function parseIpv6(rawHost) {
  let s = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (!s.includes(':') || /[^0-9a-f:.]/i.test(s)) return null;
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':');
    const v4 = parseIpv4(s.slice(idx + 1));
    if (!v4) return null;
    s = `${s.slice(0, idx + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const pad = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (pad < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array(pad).fill('0'), ...right];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map(g => parseInt(g, 16));
}
function isBlockedIpv6(h) {
  const isZero = end => { for (let i = 0; i < end; i++) if (h[i] !== 0) return false; return true; };
  if (isZero(7) && h[7] === 1) return false;
  if (isZero(8) || (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xff00) === 0xff00) return true;
  const v4At = i => [(h[i] >>> 8) & 0xff, h[i] & 0xff, (h[i + 1] >>> 8) & 0xff, h[i + 1] & 0xff];
  if (isZero(5) && h[5] === 0xffff) return isBlockedIpv4(v4At(6), false);
  if (isZero(6)) return true;
  if (h[0] === 0x0064 && h[1] === 0xff9b && ((h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) || h[2] === 1)) return true;
  if (h[0] === 0x2002) return isBlockedIpv4(v4At(1), false);
  return h[0] === 0x2001 && h[1] === 0x0000;
}
function isBlockedHost(rawHost) {
  let host = rawHost.toLowerCase();
  if (!host || host.includes('..')) return true;
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) { const h = parseIpv6(host); return !h || isBlockedIpv6(h); }
  if (BLOCKED_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.instance-data')) return true;
  const v4 = parseIpv4(host);
  if (v4) return isBlockedIpv4(v4, true);
  return host.split('.').every(p => /^(?:0x[0-9a-f]+|\d+)$/i.test(p));
}
export function parseUrl(raw, protocols = ['http:', 'https:']) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LEN || raw !== raw.trim() || hasCtrl(raw)) return null;
  // Reject raw userinfo (@, including empty userinfo) and backslash authority confusion before WHATWG URL parsing.
  const authMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw);
  if (!authMatch || authMatch[1].includes('@') || authMatch[1].includes('\\')) return null;
  try {
    const u = new URL(raw);
    if (!protocols.includes(u.protocol) || u.username || u.password) return null;
    return isBlockedHost(u.hostname) ? null : u;
  } catch { return null; }
}
export function shouldUseNoSandbox({ platform = process.platform, env = processEnv(), fileExists = fs.existsSync, readFile = p => fs.readFileSync(p, 'utf8') } = {}) {
  const flag = String(env?.BEIMING_CHROMIUM_NO_SANDBOX ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'false') return false;
  if (flag === '1' || flag === 'true') return true;
  if (platform !== 'linux') return false;
  try { if (fileExists('/.dockerenv') || fileExists('/run/.containerenv')) return true; } catch { /* ignore */ }
  try { if (CONTAINER_CGROUP_RE.test(String(readFile('/proc/1/cgroup') || ''))) return true; } catch { /* ignore */ }
  if (String(env?.GITHUB_ACTIONS ?? '').trim().toLowerCase() === 'true') {
    try {
      if (fileExists('/proc/sys/kernel/unprivileged_userns_clone') && String(readFile('/proc/sys/kernel/unprivileged_userns_clone') || '').trim() === '0') return true;
      if (fileExists('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') && String(readFile('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') || '').trim() === '1') return true;
    } catch { /* fail closed: keep sandbox enabled */ }
  }
  return false;
}
function validPresets(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_PRESETS) return null;
  for (const p of list) {
    if (typeof p === 'string') { if (!p || p.length > 64 || hasCtrl(p)) return null; continue; }
    if (!isObj(p) || Object.keys(p).some(k => !PRESET_KEYS.includes(k))) return null;
    if (typeof p.name !== 'string' || !p.name || p.name.length > 64 || hasCtrl(p.name)) return null;
    if (!Array.isArray(p.position) || p.position.length !== 3 || !p.position.every(isFin)) return null;
    if (!Array.isArray(p.target) || p.target.length !== 3 || !p.target.every(isFin)) return null;
    if (p.fov_deg !== undefined && (!isFin(p.fov_deg) || p.fov_deg <= 0 || p.fov_deg > 120)) return null;
  }
  return list;
}
function isExec(p) {
  try { if (!fs.statSync(p).isFile()) return false; if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}
function findChromium(explicit, env) {
  if (explicit !== undefined) return typeof explicit === 'string' && explicit.trim() && isExec(explicit) ? explicit : null;
  const reg = readRegisteredEnv(env), sysPath = Object.values(readSystemPathEnv(env))[0] || '';
  for (const cand of [reg.BEIMING_CHROME, env?.CHROMIUM_BIN, env?.CHROME_BIN]) if (cand && isExec(cand)) return cand;
  const bins = process.platform === 'win32' ? ['chrome.exe', 'chromium.exe'] : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
  for (const dir of sysPath.split(path.delimiter).filter(Boolean)) for (const n of bins) { const c = path.join(dir, n); if (isExec(c)) return c; }
  return null;
}
function isPosixGroupAlive(pgid, { platform = process.platform, probe = id => process.kill(-id, 0), spawnSyncFn = spawnSync, groupAliveFn = groupAlive } = {}) {
  if (platform === 'linux') return groupAliveFn(pgid, { platform, probe });
  const probeAlive = () => { try { probe(pgid); return true; } catch (err) { return err?.code !== 'ESRCH'; } };
  if (!probeAlive()) return false;
  // Non-Linux POSIX (e.g. macOS/BSD): query all processes with portable PGID+STAT columns, filter by exact PGID, and fail closed via re-probe on empty/error output.
  const ps = spawnSyncFn('ps', ['-axo', 'pgid=,stat='], { shell: false, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (ps?.error || ps?.status !== 0) return probeAlive();
  const matchedStates = [];
  for (const rawLine of String(ps.stdout || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const [pgidCol, statCol = ''] = trimmed.split(/\s+/);
    if (!/^\d+$/.test(pgidCol) || Number(pgidCol) !== pgid) continue;
    matchedStates.push(statCol);
  }
  if (matchedStates.length === 0) return probeAlive();
  return matchedStates.some(st => !/^[ZX]/i.test(st));
}
export async function stopTree(child, exited, opts = {}) {
  if (!Number.isInteger(child?.pid) || child.pid <= 1) return true;
  const platform = opts.platform ?? process.platform;
  const spawnSyncFn = opts.spawnSyncFn ?? spawnSync;
  const killFn = opts.killFn ?? ((pid, sig) => process.kill(pid, sig));
  const groupAliveFn = opts.groupAliveFn ?? groupAlive;
  const graceMs = opts.graceMs ?? 400;
  const isLeaderDone = () => Boolean(
    exited?.done
    || (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined),
  );
  const awaitExit = ms => new Promise(res => {
    if (isLeaderDone()) { res(true); return; }
    const done = () => { clearTimeout(t); res(true); };
    const t = setTimeout(() => { child.removeListener?.('exit', done); child.removeListener?.('close', done); res(isLeaderDone()); }, ms);
    child.once?.('exit', done); child.once?.('close', done);
  });
  if (platform === 'win32') {
    // Always run taskkill /T even when the leader already exited so surviving Windows descendants are killed before tmpdir cleanup.
    const tk = spawnSyncFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    const leaderExited = await awaitExit(600);
    if (!leaderExited || tk?.error) return false;
    return tk?.status === 0 || tk?.status === 128;
  }
  // POSIX: always signal -pgid even if the group leader already exited, and treat zombie-only groups as reaped while failing closed on live survivors.
  const pgid = child.pid;
  const signalGroup = sig => {
    try { killFn(-pgid, sig); } catch (err) {
      if (err?.code !== 'ESRCH' || !isLeaderDone()) tryRun(() => child.kill?.(sig));
    }
  };
  const groupDead = () => !isPosixGroupAlive(pgid, {
    platform,
    probe: id => killFn(-id, 0),
    spawnSyncFn,
    groupAliveFn,
  });
  const awaitGroupGone = async ms => {
    const deadline = Date.now() + ms;
    while (true) {
      if (isLeaderDone() && groupDead()) return true;
      const rem = deadline - Date.now();
      if (rem <= 0) return isLeaderDone() && groupDead();
      await waitMs(Math.min(20, rem));
    }
  };
  signalGroup('SIGTERM');
  if (await awaitGroupGone(graceMs)) return true;
  signalGroup('SIGKILL');
  return awaitGroupGone(graceMs);
}
async function resolvePageWs(endpoint, fetchFn, sig) {
  const u = parseUrl(endpoint, ['http:', 'https:', 'ws:', 'wss:']);
  if (!u) throw coded('CDP_ERROR', 'Invalid CDP endpoint');
  if ((u.protocol === 'ws:' || u.protocol === 'wss:') && !u.pathname.startsWith('/devtools/browser/')) return u.toString();
  const base = u.protocol === 'ws:' || u.protocol === 'wss:' ? `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}` : u.toString().replace(/\/+$/, '');
  const r = await fetchFn(`${base}/json/list`, { signal: sig });
  if (!r.ok) throw coded('CDP_ERROR', `CDP /json/list HTTP ${r.status}`);
  const list = await r.json();
  let target = Array.isArray(list) ? list.find(t => t?.type === 'page' && parseUrl(t.webSocketDebuggerUrl, ['ws:', 'wss:'])) : null;
  if (!target) { const nr = await fetchFn(`${base}/json/new?about:blank`, { method: 'PUT', signal: sig }); if (nr.ok) { const c = await nr.json(); if (parseUrl(c?.webSocketDebuggerUrl, ['ws:', 'wss:'])) target = c; } }
  if (!target) throw coded('CDP_ERROR', 'No CDP page target');
  return target.webSocketDebuggerUrl;
}
function openCdp(wsUrl, wsFactory, errs, sig) {
  return new Promise((resolve, reject) => {
    let settled = false, closed = false, closeErr = null, seq = 0;
    const pending = new Map(), dc = new AbortController(), ws = wsFactory(wsUrl);
    const failAll = e => { for (const p of pending.values()) p.reject(e); pending.clear(); if (!settled) { settled = true; reject(e); } };
    const onDisconnect = err => {
      if (closed) return;
      closed = true;
      closeErr = err;
      off();
      dc.abort(err);
      failAll(err);
    };
    const onAbort = () => { tryRun(() => ws.close()); onDisconnect(coded('CDP_TIMEOUT')); };
    const off = () => sig.removeEventListener('abort', onAbort);
    if (sig.aborted) { onAbort(); return; }
    sig.addEventListener('abort', onAbort, { once: true });
    ws.addEventListener('open', () => {
      if (settled || closed) return; settled = true;
      resolve({
        signal: dc.signal,
        isClosed: () => closed,
        closeError: () => closeErr,
        send: (method, params = {}) => {
          if (sig.aborted) return Promise.reject(coded('CDP_TIMEOUT'));
          if (closed) return Promise.reject(closeErr || coded('CDP_ERROR', 'CDP socket closed'));
          if (typeof ws.readyState === 'number' && ws.readyState !== 1) {
            onDisconnect(coded('CDP_ERROR', 'CDP socket not open'));
            return Promise.reject(closeErr);
          }
          return new Promise((res, rej) => {
            const id = ++seq; pending.set(id, { resolve: res, reject: rej });
            try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { pending.delete(id); rej(coded('CDP_ERROR', e?.message)); }
          });
        },
        close: () => {
          if (!closed) { closed = true; closeErr = coded('CDP_ERROR', 'CDP closed'); dc.abort(closeErr); }
          off();
          tryRun(() => ws.close());
          failAll(closeErr);
        },
      });
    });
    ws.addEventListener('message', evt => {
      let msg; try { msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(coded('CDP_ERROR', msg.error.message)) : p.resolve(msg.result); return; }
      if (msg.method === 'Runtime.exceptionThrown') errs.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Runtime exception');
      else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') { const t = (msg.params.args || []).map(a => a?.value ?? a?.description ?? '').filter(Boolean).join(' '); if (t) errs.push(t); }
      else if (msg.method === 'Log.entryAdded' && msg.params?.entry && (msg.params.entry.level === 'error' || /webgpu|gpu device|validation error/i.test(String(msg.params.entry.text || '')))) errs.push(String(msg.params.entry.text || 'Log error'));
    });
    ws.addEventListener('error', () => onDisconnect(coded(sig.aborted ? 'CDP_TIMEOUT' : 'CDP_ERROR')));
    ws.addEventListener('close', () => onDisconnect(coded(sig.aborted ? 'CDP_TIMEOUT' : 'CDP_ERROR')));
  });
}
function spawnChromium(bin, spawnFn, dir, sig, sandboxOpts = {}) {
  const useNoSandbox = shouldUseNoSandbox(sandboxOpts);
  const args = ['--headless=new', ...(useNoSandbox ? ['--no-sandbox'] : []), '--disable-gpu-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--no-first-run', '--use-gl=angle', '--enable-unsafe-webgpu', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'];
  const child = spawnFn(bin, args, { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = { done: false }; child.once('exit', () => { exited.done = true; }); child.once('close', () => { exited.done = true; });
  const wsPromise = new Promise((resolve, reject) => {
    let buf = '', done = false;
    const end = (fn, v) => { if (!done) { done = true; sig.removeEventListener('abort', onAbort); fn(v); } };
    const onAbort = () => end(reject, coded('CDP_TIMEOUT'));
    const onChunk = c => { if (buf.length < MAX_STDIO_BYTES) buf += c.toString('utf8').slice(0, MAX_STDIO_BYTES - buf.length); const m = /DevTools listening on (ws:\/\/[^\s\r\n]+)/.exec(buf); if (m) end(resolve, m[1]); };
    sig.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', onChunk); child.stderr?.on('data', onChunk);
    child.once('error', () => end(reject, coded('CHROMIUM_UNAVAILABLE')));
    child.once('exit', c => end(reject, coded('CHROMIUM_UNAVAILABLE', `Chromium exited (${c})`)));
  });
  return { child, exited, wsPromise };
}
function evalTelemetry(raw, budget, minFps, maxFrameP95Ms, maxDrawCalls, errs) {
  const badErrs = raw.console_webgpu_errors !== undefined && !Array.isArray(raw.console_webgpu_errors);
  const allErrs = [...errs, ...(Array.isArray(raw.console_webgpu_errors) ? raw.console_webgpu_errors.map(String) : [])];
  const hasFps = raw.fps !== undefined, hasP95 = raw.frame_p95_ms !== undefined;
  const badTime = (!hasFps && !hasP95) || (hasFps && !(isFin(raw.fps) && raw.fps > 0)) || (hasP95 && !(isFin(raw.frame_p95_ms) && raw.frame_p95_ms > 0));
  const checkGzip = isFin(budget.max_glb_gzip_mb) || raw.glb_gzip_mb !== undefined;
  const badGround = raw.ground_contact_err_mm !== null && !isNonNegFin(raw.ground_contact_err_mm);
  if (badErrs || badTime || !isNonNegInt(raw.draw_calls) || !isNonNegInt(raw.triangles) || !isNonNegFin(raw.vram_mb)
    || (checkGzip && !isNonNegFin(raw.glb_gzip_mb)) || !isNonNegInt(raw.non_manifold_edges)
    || !isNonNegFin(raw.flipped_normals_pct) || raw.flipped_normals_pct > 100
    || !isStrArr(raw.z_fighting_pairs) || !isStrArr(raw.missing_pbr_channels) || badGround) {
    return { missing: true, errs: allErrs };
  }
  const p95 = hasP95 ? raw.frame_p95_ms : 1000 / raw.fps, fps = hasFps ? raw.fps : 1000 / p95;
  const { triangles: tris, vram_mb: vram, non_manifold_edges: nonMan, flipped_normals_pct: flip, z_fighting_pairs: zPairs, missing_pbr_channels: pbr, ground_contact_err_mm: ground } = raw;
  const gzip = checkGzip ? raw.glb_gzip_mb : 0;
  const failures = [];
  // Enforce min_fps and max_frame_p95_ms independently; emit one timing code when both trip to stay within compactGateResult's 5-item cap.
  const fpsFailed = fps < minFps;
  const p95Failed = p95 > maxFrameP95Ms;
  for (const [cond, code] of [
    [fpsFailed, 'FPS_BELOW_BUDGET'],
    [!fpsFailed && p95Failed, 'FRAME_P95_EXCEEDED'],
    [raw.draw_calls > maxDrawCalls, 'DRAW_CALLS_EXCEEDED'], [tris > budget.max_triangles, 'TRIANGLES_EXCEEDED'], [vram > budget.max_vram_mb, 'VRAM_EXCEEDED'],
    [isFin(budget.max_glb_gzip_mb) && gzip > budget.max_glb_gzip_mb, 'GLB_GZIP_OVER_BUDGET'],
    [nonMan > 0, 'NON_MANIFOLD_EDGES'], [flip > budget.max_flipped_normals_pct, 'FLIPPED_NORMALS'], [zPairs.length > 0, 'Z_FIGHTING'],
    [pbr.length > 0, 'MISSING_PBR_CHANNELS'], [ground !== null && ground > budget.max_ground_contact_err_mm, 'GROUND_CONTACT_ERR'], [allErrs.length > 0, 'WEBGPU_CONSOLE_ERROR'],
  ]) if (cond) failures.push(code);
  return { result: { pass: failures.length === 0, triangles: tris, draw_calls: raw.draw_calls, vram_mb: vram, glb_gzip_mb: gzip, non_manifold_edges: nonMan, flipped_normals_pct: flip, z_fighting_pairs: zPairs, missing_pbr_channels: pbr, console_webgpu_errors: allErrs, frame_p95_ms: p95, ground_contact_err_mm: ground, failures } };
}
export async function gateInspectWebgpuScene(input = {}, options = {}) {
  const profile = isObj(input) && input.budget_profile !== undefined ? input.budget_profile : 'web_hero';
  const safeProf = typeof profile === 'string' ? profile : 'invalid';
  if (!isObj(input)) return fail(safeProf, 'INVALID_INPUT');
  const budget = resolveBudget(profile); if (!budget) return fail(safeProf, 'INVALID_PROFILE');
  const sceneUrl = parseUrl(input.url, ['http:', 'https:']); if (!sceneUrl) return fail(profile, 'INVALID_URL');
  const presets = validPresets(input.camera_presets); if (!presets) return fail(profile, 'INVALID_CAMERA_PRESETS');
  const minFps = input.min_fps !== undefined ? input.min_fps : budget.min_fps;
  if (!isFin(minFps) || minFps <= 0) return fail(profile, 'INVALID_MIN_FPS');
  const maxFrameP95Ms = input.max_frame_p95_ms !== undefined ? input.max_frame_p95_ms : budget.max_frame_p95_ms;
  if (!isFin(maxFrameP95Ms) || maxFrameP95Ms <= 0) return fail(profile, 'INVALID_MAX_FRAME_P95_MS');
  const maxDraw = input.max_draw_calls !== undefined ? input.max_draw_calls : budget.max_draw_calls;
  if (!Number.isSafeInteger(maxDraw) || maxDraw < 1) return fail(profile, 'INVALID_MAX_DRAW_CALLS');
  const timeoutMs = input.timeout_ms !== undefined ? input.timeout_ms : (options.timeoutMs ?? 30000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) return fail(profile, 'INVALID_TIMEOUT');

  const fetchFn = options.fetchFn || globalThis.fetch, wsFactory = options.wsFactory || (u => new globalThis.WebSocket(u)), spawnFn = options.spawnFn || spawn;
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutMs), errs = [];
  let child = null, exited = { done: true }, userDir = null, cdp = null, result;
  try {
    let ep = options.cdpEndpoint;
    if (!ep) {
      const bin = findChromium(options.chromiumBin, options.env); if (!bin) return fail(profile, 'CHROMIUM_UNAVAILABLE');
      userDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bm-3d-cdp-'));
      const l = spawnChromium(bin, spawnFn, userDir, ac.signal, {
        platform: options.platform,
        env: options.env,
        fileExists: options.fileExists,
        readFile: options.readFile,
      }); child = l.child; exited = l.exited; ep = await l.wsPromise;
    }
    cdp = await openCdp(await resolvePageWs(ep, fetchFn, ac.signal), wsFactory, errs, ac.signal);
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
    const nav = await cdp.send('Page.navigate', { url: sceneUrl.toString() });
    if (nav?.errorText) result = fail(profile, 'CDP_ERROR', { console_webgpu_errors: [...errs, String(nav.errorText)] });
    else {
      // Wait for async __beimingGate.setCamera hook readiness before applying camera_presets once; fail closed if presets never apply.
      const applyExpr = `(async () => { const p = ${JSON.stringify(presets)}, g = globalThis.__beimingGate; if (!g || typeof g.setCamera !== 'function') return { ready: document.readyState, presetsApplied: false, telemetry: null }; for (const c of p) await g.setCamera(c); const t = typeof g.getTelemetry === 'function' ? await g.getTelemetry() : (globalThis.__BEIMING_GATE_TELEMETRY__ ?? null); return { ready: document.readyState, presetsApplied: true, telemetry: t }; })()`;
      const pollExpr = `(async () => { const g = globalThis.__beimingGate; const t = g && typeof g.getTelemetry === 'function' ? await g.getTelemetry() : (globalThis.__BEIMING_GATE_TELEMETRY__ ?? null); return { ready: document.readyState, telemetry: t }; })()`;
      let presetsApplied = presets.length === 0, tel = null, evaluated = false;
      while (!ac.signal.aborted && !cdp.isClosed()) {
        const expr = presetsApplied ? pollExpr : applyExpr;
        let ev;
        try {
          ev = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        } catch (e) {
          // After >=1 normal null-telemetry eval, an outer timeout abort landing mid-poll is MISSING_TELEMETRY (or prior console errors), not CDP_TIMEOUT.
          if (evaluated && ac.signal.aborted && e?.code === 'CDP_TIMEOUT') break;
          throw e;
        }
        evaluated = true;
        if (ev?.exceptionDetails) { errs.push(ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || 'Eval exception'); break; }
        const v = ev?.result?.value;
        if (!presetsApplied) {
          if (v?.presetsApplied === true) presetsApplied = true;
          else if (v?.presetsApplied === false) { await waitMs(50, ac.signal, cdp.signal); continue; }
          else if (v?.presetsApplied === undefined && isObj(v?.telemetry)) presetsApplied = true;
          else { await waitMs(50, ac.signal, cdp.signal); continue; }
        }
        if (v?.telemetry !== null && v?.telemetry !== undefined) {
          if (isObj(v.telemetry)) tel = v.telemetry;
          break;
        }
        await waitMs(50, ac.signal, cdp.signal);
      }
      if (!tel && cdp.isClosed() && !ac.signal.aborted) throw cdp.closeError() || coded('CDP_ERROR');
      if (!tel && !evaluated && ac.signal.aborted) throw coded('CDP_TIMEOUT');
      if (!presetsApplied) result = fail(profile, errs.length ? 'WEBGPU_CONSOLE_ERROR' : 'MISSING_TELEMETRY', { console_webgpu_errors: [...errs, 'CAMERA_PRESETS_NOT_APPLIED'] });
      else if (!tel) result = fail(profile, errs.length ? 'WEBGPU_CONSOLE_ERROR' : 'MISSING_TELEMETRY', { console_webgpu_errors: errs });
      else { const j = evalTelemetry(tel, budget, minFps, maxFrameP95Ms, maxDraw, errs); result = j.missing ? fail(profile, j.errs.length ? 'WEBGPU_CONSOLE_ERROR' : 'MISSING_TELEMETRY', { console_webgpu_errors: j.errs }) : compactGateResult({ profile, ...j.result }); }
    }
  } catch (e) {
    result = fail(profile, ac.signal.aborted || e?.code === 'CDP_TIMEOUT' || e?.name === 'AbortError' ? 'CDP_TIMEOUT' : (e?.code === 'CHROMIUM_UNAVAILABLE' ? 'CHROMIUM_UNAVAILABLE' : 'CDP_ERROR'), { console_webgpu_errors: errs });
  } finally {
    clearTimeout(timer); cdp?.close();
    const unreaped = child ? !(await stopTree(child, exited)) : false;
    child?.stdout?.destroy(); child?.stderr?.destroy();
    if (userDir && !unreaped) tryRun(() => fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    if (unreaped) result = fail(profile, 'CDP_TIMEOUT', { console_webgpu_errors: [...errs, 'PROCESS_REAP_UNCONFIRMED'] });
  }
  return result;
}
