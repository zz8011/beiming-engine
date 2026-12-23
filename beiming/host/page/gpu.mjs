// 北冥引擎 · GPU 后端与浏览器：选 ANGLE 后端（按平台校验）、经 launchServer 持有真实受管子进程启动无头 Chrome、读实际 GPU、按 --gpu 策略判软件渲染。
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { RenderError } from './errors.mjs';

const monoMs = () => Number(process.hrtime.bigint()) / 1e6;
const managedPids = new Map(); // pid -> { pid, detached }
const pidListeners = new Set();
let launchSeq = 0;
const notifyPids = () => { const snap = listManagedEntries(); for (const fn of pidListeners) { try { fn(snap); } catch { /* 忽略 */ } } };
export const registerManagedPid = (pid, { detached = true } = {}) => { if (Number.isSafeInteger(pid) && pid > 1) { managedPids.set(pid, { pid, detached: Boolean(detached) }); notifyPids(); } };
export const unregisterManagedPid = (pid) => { if (managedPids.delete(pid)) notifyPids(); };
export const listManagedEntries = () => [...managedPids.values()];
export const listManagedPids = () => [...managedPids.keys()];
export const onManagedPidChange = (fn) => { pidListeners.add(fn); return () => { pidListeners.delete(fn); }; };

const PLAYWRIGHT_HINT = '在仓库根运行 npm ci（或 beiming setup），装好锁定版本的 npm 依赖与 headless shell；从 npm 装的重装 beiming-engine-server，不要加 --omit=optional';
const missingPlaywright = e => e?.code === 'ERR_MODULE_NOT_FOUND' || e?.code === 'MODULE_NOT_FOUND';

async function chromiumLib() {
  try { return (await import('playwright-core')).chromium; }
  catch (e) {
    if (!missingPlaywright(e)) throw e;
    throw new RenderError('env.playwright-missing', `加载不了 playwright-core（${String(e?.message ?? e).split('\n')[0]}）`, { hint: PLAYWRIGHT_HINT });
  }
}

/** playwright-core 是可选依赖：只有真要起浏览器页宿主才用得到，按需同步取；没装就报清楚的安装提示，核心 API 与 compile 不受影响。 */
export function chromiumExecutablePath(requireImpl = createRequire(import.meta.url)) {
  try { return requireImpl('playwright-core').chromium.executablePath(); }
  catch (e) {
    if (!missingPlaywright(e)) throw e;
    throw new RenderError('env.playwright-missing', `加载不了可选依赖 playwright-core（${String(e?.message ?? e).split('\n')[0]}）`, { hint: PLAYWRIGHT_HINT });
  }
}

const VALID = { darwin: ['metal', 'gl', 'swiftshader', 'default'], win32: ['vulkan', 'd3d11', 'd3d9', 'gl', 'swiftshader', 'default'], linux: ['vulkan', 'gl', 'gles', 'swiftshader', 'default'] };
const DEFAULT = { darwin: 'metal', win32: 'vulkan', linux: 'default' };
export const GPU_POLICIES = Object.freeze(['required', 'any', 'software-ok']);
export const validAngles = (platform = process.platform) => VALID[platform] ?? VALID.linux;
export const platformDefaultAngle = (platform = process.platform) => DEFAULT[platform] ?? 'default';
export function resolveAngle(value, { platform = process.platform, env = process.env } = {}) {
  const raw = value ?? env.BEIMING_ANGLE;
  const source = value !== undefined && value !== null ? '--angle' : env.BEIMING_ANGLE !== undefined && env.BEIMING_ANGLE !== '' ? 'BEIMING_ANGLE' : 'platform-default';
  if (raw === undefined || raw === null || String(raw).trim() === '') return { angle: platformDefaultAngle(platform), source: 'platform-default' };
  const angle = String(raw).trim().toLowerCase(), valid = validAngles(platform);
  if (!valid.includes(angle)) {
    const where = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[platform] ?? platform;
    const hint = angle === 'vulkan' && platform === 'darwin' ? 'macOS 上用 metal（vulkan 在 Mac 上会静默落到软件渲染）'
      : angle === 'metal' && platform !== 'darwin' ? 'metal 只有 macOS 有；Windows 的 NVIDIA 显卡用 vulkan'
      : `可用：${valid.join(' / ')}；不确定就运行 node tools/rtx/gpucheck.mjs 看哪个后端落在硬件 GPU 上`;
    throw new RenderError('usage.angle', `${source === '--angle' ? '--angle' : 'BEIMING_ANGLE'}=${raw} 在 ${where} 上不可用`, { hint });
  }
  return { angle, source };
}
export const defaultAngle = (opts) => resolveAngle(undefined, opts).angle;
export const chromeExecutable = () => process.env.BEIMING_CHROME || undefined;
export function chromeArgs(angle = defaultAngle()) {
  const inContainer = process.platform === 'linux' && (process.getuid?.() === 0 || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv'));
  return [...(angle === 'default' ? [] : [`--use-angle=${angle}`]), '--enable-gpu', '--ignore-gpu-blocklist', '--font-render-hinting=none', '--force-color-profile=srgb', ...(angle === 'vulkan' ? ['--disable-accelerated-2d-canvas'] : []), ...(inContainer ? ['--no-sandbox', '--disable-dev-shm-usage'] : [])];
}
export const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|software|basic render|\bwarp\b/i;
export const isSoftwareRenderer = name => SOFTWARE_RENDERER.test(String(name || ''));
export function resolveGpuPolicy(value, { env = process.env } = {}) {
  const raw = value ?? (env.BEIMING_GPU || 'required'), p = String(raw).trim().toLowerCase();
  if (!GPU_POLICIES.includes(p)) throw new RenderError('usage.gpu-policy', `${value !== undefined && value !== null ? '--gpu' : 'BEIMING_GPU'}=${raw} 不认识`, { hint: `只能是 ${GPU_POLICIES.join(' | ')}；CI 冒烟与没有 GPU 的机器用 software-ok` });
  return p;
}
export function raceDeadline(promise, deadlineMs, onTimeout) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    const arm = () => { const left = deadlineMs - monoMs(); if (left <= 0) { try { resolve(onTimeout()); } catch (e) { reject(e); } return; } timer = setTimeout(arm, Math.max(1, Math.ceil(left))); };
    arm();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
export async function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); throw signal.reason; }
  let onAbort;
  const aborted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
  try { return await Promise.race([promise, aborted]); } catch (e) { if (signal.aborted) Promise.resolve(promise).catch(() => {}); throw e; } finally { signal.removeEventListener('abort', onAbort); }
}
const pidAlive = (pid, killImpl = process.kill.bind(process)) => { try { killImpl(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
export function killProcessTreePid(rootPid, { platform = process.platform, execFileSyncImpl = execFileSync, spawnSyncImpl = spawnSync, killImpl = process.kill.bind(process) } = {}) {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || rootPid === process.pid) return 0;
  if (platform === 'win32') { try { spawnSyncImpl('taskkill', ['/PID', String(rootPid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 3000 }); } catch { /* 忽略 */ } return 1; }
  const targets = new Set([rootPid]), ownedGroups = new Set();
  try {
    const rows = [], byPid = new Map(), kids = new Map();
    for (const line of execFileSyncImpl('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 2000 }).split('\n')) {
      const p = line.trim().split(/\s+/).map(Number); if (p.length !== 3 || !p.every(Number.isFinite)) continue;
      const r = { pid: p[0], ppid: p[1], pgid: p[2] }; rows.push(r); byPid.set(r.pid, r); (kids.get(r.ppid) ?? kids.set(r.ppid, []).get(r.ppid)).push(r);
    }
    const own = byPid.get(process.pid), protGroups = new Set([0, 1]);
    if (own?.pgid > 1) protGroups.add(own.pgid);
    for (let cur = own?.ppid, d = 0; cur > 1 && d < 64; d++) { const a = byPid.get(cur); if (a?.pgid > 1) protGroups.add(a.pgid); cur = a?.ppid ?? 0; }
    const q = [rootPid];
    while (q.length) for (const ch of kids.get(q.shift()) ?? []) if (ch.pid > 1 && ch.pid !== process.pid && !targets.has(ch.pid)) { targets.add(ch.pid); q.push(ch.pid); }
    for (const pid of targets) { const r = byPid.get(pid); if (r && r.pgid === r.pid && r.pgid > 1 && !protGroups.has(r.pgid)) ownedGroups.add(r.pgid); }
    for (const r of rows) if (ownedGroups.has(r.pgid) && r.pid > 1 && r.pid !== process.pid) targets.add(r.pid);
  } catch { /* 忽略 */ }
  for (const g of ownedGroups) { try { killImpl(-g, 'SIGKILL'); } catch { /* 忽略 */ } }
  for (const pid of targets) { try { killImpl(pid, 'SIGKILL'); } catch { /* 忽略 */ } }
  return targets.size;
}
function listDirectChildren() {
  try {
    if (process.platform === 'win32') return new Set(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}').ProcessId`], { encoding: 'utf8', windowsHide: true, timeout: 2000 }).split(/\s+/).map(Number).filter((p) => Number.isSafeInteger(p) && p > 4 && p !== process.pid));
    const s = new Set();
    for (const l of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).split('\n')) { const p = l.trim().split(/\s+/).map(Number); if (p.length === 2 && p[1] === process.pid && p[0] > 1 && p[0] !== process.pid) s.add(p[0]); }
    return s;
  } catch { return new Set(); }
}
function findTaggedPids(tag, beforePids = null) {
  if (!tag && !beforePids) return [];
  const found = new Set();
  try {
    if (process.platform === 'win32') {
      if (tag) for (const p of execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' }).ProcessId`], { encoding: 'utf8', windowsHide: true, timeout: 2500 }).split(/\s+/).map(Number)) if (Number.isSafeInteger(p) && p > 4 && p !== process.pid) found.add(p);
      if (beforePids) for (const p of listDirectChildren()) if (!beforePids.has(p) && !managedPids.has(p)) found.add(p);
      return [...found];
    }
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,args='], { encoding: 'utf8', timeout: 2000 }).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]), ppid = Number(m[2]), pgid = Number(m[3]);
      if (pid > 1 && pid !== process.pid && ((tag && m[4].includes(tag)) || (beforePids && ppid === process.pid && pgid === pid && !beforePids.has(pid) && !managedPids.has(pid)))) found.add(pid);
    }
  } catch { /* 忽略 */ }
  return [...found];
}
async function waitPidDead(pid, timeoutMs = 1500) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  const until = monoMs() + Math.max(50, timeoutMs);
  while (monoMs() < until) { if (!pidAlive(pid)) return true; await new Promise((r) => setTimeout(r, 25)); }
  return !pidAlive(pid);
}
async function forceKillServer(server, timeoutMs = 2000) {
  const proc = server?.process?.(), pid = proc?.pid, deadline = monoMs() + Math.max(100, timeoutMs);
  if (pid) { killProcessTreePid(pid); unregisterManagedPid(pid); }
  try { proc?.kill?.('SIGKILL'); } catch { /* 忽略 */ }
  const stopFn = typeof server?.kill === 'function' ? () => server.kill() : typeof server?.close === 'function' ? () => server.close() : null;
  if (stopFn) await raceDeadline(Promise.resolve().then(stopFn).catch(() => {}), deadline, () => {});
  if (pid && !(await waitPidDead(pid, Math.max(50, deadline - monoMs())))) throw new Error(`浏览器进程 ${pid} 强杀后未退出`);
}
async function awaitLaunchWithAbort(promise, signal, stopLimit, cleanupOne, { launchTag = null, beforePids = null, onCleanupStatus } = {}) {
  try { return await raceAbort(promise, signal); }
  catch (e) {
    if (!signal?.aborted) throw e;
    const deadline = monoMs() + stopLimit;
    let incomplete = false, timedOut = false, killedTagged = false;
    const sweepTagged = async (waitCap) => {
      if (!launchTag && !beforePids) return;
      for (const pid of findTaggedPids(launchTag, beforePids)) { registerManagedPid(pid); killProcessTreePid(pid); unregisterManagedPid(pid); killedTagged = true; if (!(await waitPidDead(pid, Math.max(50, waitCap)))) incomplete = timedOut = true; }
    };
    await sweepTagged(deadline - monoMs());
    const pollTimer = (launchTag || beforePids) ? setInterval(() => { for (const pid of findTaggedPids(launchTag, beforePids)) { killProcessTreePid(pid); killedTagged = true; } }, 40) : null;
    pollTimer?.unref?.();
    let s;
    try { s = await raceDeadline(promise.then((v) => ({ ok: true, v }), () => ({ ok: false })), deadline, () => ({ timedOut: true })); } finally { clearInterval(pollTimer); }
    if (s.timedOut) { await sweepTagged(300); incomplete = timedOut = true; promise.then((v) => Promise.resolve(cleanupOne(v, stopLimit)).catch(() => {}), () => {}); }
    else if (s.ok && s.v) await Promise.resolve(cleanupOne(s.v, Math.max(1, deadline - monoMs()))).catch((ce) => { incomplete = true; if (ce?.timedOut) timedOut = true; });
    else await sweepTagged(Math.max(50, deadline - monoMs()));
    if (incomplete) {
      onCleanupStatus?.({ incomplete: true, timedOut, killedTagged, error: timedOut ? 'browser-launch-abort-timeout' : 'browser-launch-cleanup-failed' });
      if (e && typeof e === 'object' && Object.isExtensible(e)) { e.cleanupIncomplete = true; if (timedOut) e.timedOut = true; throw e; }
      throw Object.assign(new RenderError(timedOut ? 'timeout.browser-close' : 'signal.sigterm', `启动中止清理未完成（${String(e ?? 'canceled')}）`), { cause: e, cleanupIncomplete: true, ...(timedOut ? { timedOut: true } : {}) });
    }
    throw e;
  }
}

export async function launchBrowser({ angle, handleSignals = false, executablePath = chromeExecutable(), headless = true, extraArgs = [], signal, stopTimeoutMs = 10_000, onCleanupStatus, launcher } = {}) {
  signal?.throwIfAborted();
  const { angle: resolvedAngle } = resolveAngle(angle), chromium = launcher ?? await chromiumLib();
  const stopLimit = Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0 ? stopTimeoutMs : 10_000;
  const baseArgs = [...chromeArgs(resolvedAngle), ...(Array.isArray(extraArgs) ? extraArgs : [])];
  const launchOpts = { headless, executablePath, args: baseArgs, handleSIGINT: handleSignals, handleSIGTERM: handleSignals, handleSIGHUP: handleSignals };
  const wrapErr = (e) => {
    const first = String(e?.message ?? e).split('\n').find(l => l.trim()) ?? '', missing = /Executable doesn't exist|ENOENT|not found/i.test(String(e?.message));
    return new RenderError('env.browser-launch', `无头浏览器起不来：${first}`, { hint: missing ? (executablePath ? `BEIMING_CHROME=${executablePath} 指向的文件不存在` : '运行 beiming setup 安装 Playwright 自带的 chromium-headless-shell（版本与 package.json 锁定的 playwright-core 一致）') : '检查 BEIMING_CHROME 与显卡驱动；node tools/rtx/gpucheck.mjs 可逐个后端试' });
  };
  const launchPatched = typeof chromium.launch === 'function' && (typeof chromium.launchServer !== 'function' || chromium.launch !== Object.getPrototypeOf(chromium)?.launch);
  if (launchPatched) {
    try {
      const b = await awaitLaunchWithAbort(chromium.launch(launchOpts), signal, stopLimit, (x, ms) => closeBrowserBounded(x, ms), { onCleanupStatus });
      if (signal?.aborted) { await closeBrowserBounded(b, stopLimit).catch(() => {}); throw signal.reason; }
      return b;
    } catch (e) { throw signal?.aborted ? e : wrapErr(e); }
  }
  const launchTag = `--beiming-launch=${process.pid}-${++launchSeq}`, beforePids = launcher ? null : listDirectChildren();
  let server;
  try { server = await awaitLaunchWithAbort(chromium.launchServer({ host: '127.0.0.1', ...launchOpts, args: [...baseArgs, launchTag] }), signal, stopLimit, forceKillServer, { launchTag, beforePids, onCleanupStatus }); }
  catch (e) { throw signal?.aborted ? e : wrapErr(e); }
  const proc = server.process?.();
  if (proc?.pid) { registerManagedPid(proc.pid, { detached: true }); const drop = () => unregisterManagedPid(proc.pid); proc.once?.('exit', drop); proc.once?.('close', drop); }
  const killOrReport = async (code) => {
    try { await forceKillServer(server, stopLimit); }
    catch { onCleanupStatus?.({ incomplete: true, timedOut: false, error: code }); throw Object.assign(new RenderError('signal.sigterm', `启动中止清理未完成（${code}）`), { cause: signal?.reason, cleanupIncomplete: true }); }
  };
  if (signal?.aborted) { await killOrReport('browser-launch-cleanup-failed'); throw signal.reason; }
  let browser;
  try { browser = await raceAbort(chromium.connect(server.wsEndpoint()), signal); }
  catch (e) { await killOrReport('browser-connect-cleanup-failed'); throw signal?.aborted ? e : wrapErr(e); }
  if (signal?.aborted) { await killOrReport('browser-connect-cleanup-failed'); throw signal.reason; }
  const origClose = browser.close.bind(browser);
  let closed = false;
  browser.close = async () => {
    if (closed) return;
    closed = true;
    let err;
    try { await origClose(); } catch (e) { err = e; }
    try { await server.close(); } catch (e) { err ??= e; }
    if (proc?.pid) unregisterManagedPid(proc.pid);
    if (err) throw err;
  };
  return Object.assign(browser, { process: () => server.process?.() ?? null, wsEndpoint: () => server.wsEndpoint(), forceKill: (limitMs) => forceKillServer(server, limitMs) });
}

export async function closeBrowserBounded(browser, timeoutMs = 10_000) {
  if (!browser) return;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000, closing = Promise.resolve().then(() => browser.close());
  let timedOut = false;
  try { await raceDeadline(closing, monoMs() + limit, () => { timedOut = true; }); } catch (e) { if (!timedOut) throw e; }
  if (timedOut) {
    closing.catch(() => {});
    if (typeof browser.forceKill === 'function') await browser.forceKill(2000).catch(() => {});
    else { const proc = browser.process?.(); if (proc?.pid) killProcessTreePid(proc.pid); try { proc?.kill?.('SIGKILL'); } catch { /* 忽略 */ } if (proc?.pid) await waitPidDead(proc.pid, 1500); }
    throw Object.assign(new RenderError('timeout.browser-close', `关闭无头浏览器超过 ${Math.round(limit)}ms 未完成`), { cleanupIncomplete: true, timedOut: true });
  }
}

export async function probeGpu(page) {
  return page.evaluate(() => {
    const c = document.createElement('canvas'), g = c.getContext('webgl2');
    if (!g) return { renderer: '', vendor: '', webgl2: false };
    const e = g.getExtension('WEBGL_debug_renderer_info');
    return { renderer: e ? String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)) : String(g.getParameter(g.RENDERER)), vendor: e ? String(g.getParameter(e.UNMASKED_VENDOR_WEBGL)) : String(g.getParameter(g.VENDOR)), webgl2: true };
  });
}

export function enforceGpu({ renderer, webgl2 }, policy, { angle } = {}) {
  const software = isSoftwareRenderer(renderer), fix = `检查 BEIMING_ANGLE（现在是 ${angle}）与显卡驱动，运行 node tools/rtx/gpucheck.mjs 看哪个后端落在硬件 GPU 上；确实要用软件渲染（CI 冒烟、没有 GPU 的机器）就加 --gpu software-ok`;
  if (!webgl2 && policy !== 'software-ok') throw new RenderError('env.webgl-unavailable', `浏览器建不起 WebGL2 上下文（ANGLE 后端 ${angle}）`, { hint: fix });
  if (software && policy === 'required') throw new RenderError('env.software-gl', `WebGL 落到了软件渲染（${String(renderer).slice(0, 100)}）：慢几十倍，画面也与硬件 GPU 不同`, { hint: fix });
  return { software, warnings: software && policy === 'any' ? [`WebGL 正在用软件渲染（${String(renderer).slice(0, 80)}）：--gpu any 放行，画面与硬件 GPU 不同`] : [] };
}
