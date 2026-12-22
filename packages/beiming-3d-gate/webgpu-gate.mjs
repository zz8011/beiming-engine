// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-Playwright headless Chromium CDP WebGPU gate (Node >= 22 built-ins only).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegisteredEnv, readSystemPathEnv } from '../../core/foundation/config.mjs';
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
const waitMs = (ms, sig) => new Promise(res => {
  if (sig?.aborted) { res(); return; }
  const done = () => { clearTimeout(t); res(); };
  const t = setTimeout(() => { sig?.removeEventListener('abort', done); res(); }, ms);
  sig?.addEventListener('abort', done, { once: true });
});

function parseUrl(raw, protocols) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URL_LEN || raw !== raw.trim() || hasCtrl(raw)) return null;
  try { const u = new URL(raw); return protocols.includes(u.protocol) ? u : null; } catch { return null; }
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
async function stopTree(child, exited) {
  if (!child?.pid || exited.done) return true;
  const awaitExit = ms => new Promise(res => {
    if (exited.done) { res(true); return; }
    const done = () => { clearTimeout(t); res(true); };
    const t = setTimeout(() => { child.removeListener('exit', done); child.removeListener('close', done); res(exited.done); }, ms);
    child.once('exit', done); child.once('close', done);
  });
  if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' }); return awaitExit(600); }
  try { process.kill(-child.pid, 'SIGTERM'); } catch { tryRun(() => child.kill('SIGTERM')); }
  if (await awaitExit(400)) return true;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { tryRun(() => child.kill('SIGKILL')); }
  return awaitExit(400);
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
    let settled = false, seq = 0; const pending = new Map(), ws = wsFactory(wsUrl);
    const failAll = e => { for (const p of pending.values()) p.reject(e); pending.clear(); if (!settled) { settled = true; reject(e); } };
    const onAbort = () => { tryRun(() => ws.close()); failAll(coded('CDP_TIMEOUT')); };
    const off = () => sig.removeEventListener('abort', onAbort);
    sig.addEventListener('abort', onAbort, { once: true });
    ws.addEventListener('open', () => {
      if (settled) return; settled = true;
      resolve({
        send: (method, params = {}) => sig.aborted ? Promise.reject(coded('CDP_TIMEOUT')) : new Promise((res, rej) => {
          const id = ++seq; pending.set(id, { resolve: res, reject: rej });
          try { ws.send(JSON.stringify({ id, method, params })); } catch (e) { pending.delete(id); rej(coded('CDP_ERROR', e?.message)); }
        }),
        close: () => { off(); tryRun(() => ws.close()); },
      });
    });
    ws.addEventListener('message', evt => {
      let msg; try { msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(coded('CDP_ERROR', msg.error.message)) : p.resolve(msg.result); return; }
      if (msg.method === 'Runtime.exceptionThrown') errs.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'Runtime exception');
      else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') { const t = (msg.params.args || []).map(a => a?.value ?? a?.description ?? '').filter(Boolean).join(' '); if (t) errs.push(t); }
      else if (msg.method === 'Log.entryAdded' && msg.params?.entry && (msg.params.entry.level === 'error' || /webgpu|gpu device|validation error/i.test(String(msg.params.entry.text || '')))) errs.push(String(msg.params.entry.text || 'Log error'));
    });
    ws.addEventListener('error', () => { off(); failAll(coded(sig.aborted ? 'CDP_TIMEOUT' : 'CDP_ERROR')); });
    ws.addEventListener('close', () => { off(); failAll(coded(sig.aborted ? 'CDP_TIMEOUT' : 'CDP_ERROR')); });
  });
}
function spawnChromium(bin, spawnFn, dir, sig) {
  const args = ['--headless=new', '--no-sandbox', '--disable-gpu-sandbox', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-sync', '--no-first-run', '--use-gl=angle', '--enable-unsafe-webgpu', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'];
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
function evalTelemetry(raw, budget, minFps, explicitMinFps, maxDrawCalls, errs) {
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
  for (const [cond, code] of [
    [fps < minFps || (!explicitMinFps && p95 > budget.max_frame_p95_ms), 'FPS_BELOW_BUDGET'],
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
  const explicitMinFps = input.min_fps !== undefined, minFps = explicitMinFps ? input.min_fps : budget.min_fps;
  if (!isFin(minFps) || minFps <= 0) return fail(profile, 'INVALID_MIN_FPS');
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
      const l = spawnChromium(bin, spawnFn, userDir, ac.signal); child = l.child; exited = l.exited; ep = await l.wsPromise;
    }
    cdp = await openCdp(await resolvePageWs(ep, fetchFn, ac.signal), wsFactory, errs, ac.signal);
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
    const nav = await cdp.send('Page.navigate', { url: sceneUrl.toString() });
    if (nav?.errorText) result = fail(profile, 'CDP_ERROR', { console_webgpu_errors: [...errs, String(nav.errorText)] });
    else {
      const expr = `(async () => { const p = ${JSON.stringify(presets)}, g = globalThis.__beimingGate; if (g && typeof g.setCamera === 'function') for (const c of p) await g.setCamera(c); const t = g && typeof g.getTelemetry === 'function' ? await g.getTelemetry() : (globalThis.__BEIMING_GATE_TELEMETRY__ ?? null); return { ready: document.readyState, telemetry: t }; })()`;
      let tel = null, evaluated = false;
      while (!ac.signal.aborted) {
        const ev = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        evaluated = true;
        if (ev?.exceptionDetails) { errs.push(ev.exceptionDetails.exception?.description || ev.exceptionDetails.text || 'Eval exception'); break; }
        const v = ev?.result?.value;
        if (v?.telemetry !== null && v?.telemetry !== undefined) {
          if (isObj(v.telemetry)) tel = v.telemetry;
          break;
        }
        await waitMs(50, ac.signal);
      }
      if (!tel && !evaluated && ac.signal.aborted) throw coded('CDP_TIMEOUT');
      if (!tel) result = fail(profile, errs.length ? 'WEBGPU_CONSOLE_ERROR' : 'MISSING_TELEMETRY', { console_webgpu_errors: errs });
      else { const j = evalTelemetry(tel, budget, minFps, explicitMinFps, maxDraw, errs); result = j.missing ? fail(profile, j.errs.length ? 'WEBGPU_CONSOLE_ERROR' : 'MISSING_TELEMETRY', { console_webgpu_errors: j.errs }) : compactGateResult({ profile, ...j.result }); }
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
