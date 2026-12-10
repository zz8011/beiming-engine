#!/usr/bin/env node
// 北冥引擎 · beiming-core-pt IPC-JSONL 协议桥接 worker：把 caps/open/query/probe/render/close
// 翻译到真实 core-render CLI（info + 常驻 serve --pack-only 的 pack-info / render-pack），解码真实 PNG 输出。
// 严禁直读 process.env；全程异步 spawn 并追踪孙进程树，确保取消/超时/关闭时彻底回收 core-render 进程。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { decodePngToRgba8 } from './png-rgba8.mjs';

const RAW = process.argv.slice(2);
const flagValue = (name) => {
  const i = RAW.indexOf(name);
  return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null;
};
const coreRenderBin = flagValue('--core-render-bin');
const cliPresetsDir = flagValue('--presets');

const CAPS = Object.freeze({
  format: 'caps/1.0',
  backendId: 'beiming-core-pt',
  renderMode: 'pathtrace',
  deviceClass: 'gpu',
  transport: 'ipc-jsonl',
  formats: Object.freeze(['rgba8']),
  aov: Object.freeze([]),
  sceneQuery: Object.freeze([]),
  determinism: 'hash-same-machine',
  maxResolution: Object.freeze([4096, 2160]),
  supportsProbe: true,
});

const CHILD_KILL_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 64 * 1024;

let tmpDirs = [];
const activeChildren = new Set();
// 在途回收链（child → Promise）与已回收集合：同一 child 只回收一次，停机须等在途链全部落定。
const reapsInFlight = new Map();
const reapedChildren = new WeakSet();
let serveState = null;
let shuttingDown = false;
let shutdownPromise = null;
let requestQueue = Promise.resolve();

const emptySession = () => ({
  shotIn: 0, packDir: null, presetsDir: cliPresetsDir, width: null, height: null, spp: null, seed: null, maxBounces: null,
  maxGlossyBounces: null, denoise: null, denoiseDevice: null, preset: null, shutterAngle: null, shutterSamples: null, shutterPosition: null,
});
let sessionState = emptySession();

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const nonNegFinite = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const optBool = (v) => (typeof v === 'boolean' ? v : null);
const shutterPos = (v) => {
  const s = nonEmptyStr(v);
  return s === 'start' || s === 'center' || s === 'end' ? s : null;
};

function extractPackDir(s) {
  if (!isPlainObject(s)) return null;
  return nonEmptyStr(s.packDir) ?? nonEmptyStr(s.pack)
    ?? nonEmptyStr(s.params?.packDir) ?? nonEmptyStr(s.params?.pack)
    ?? nonEmptyStr(s.scene?.packDir) ?? nonEmptyStr(s.scene?.pack)
    ?? nonEmptyStr(s.entry) ?? nonEmptyStr(s.scenePath)
    ?? nonEmptyStr(s.module);
}

function extractSize(s) {
  if (!isPlainObject(s)) return { width: null, height: null };
  const outSz = Array.isArray(s.output?.size) ? s.output.size : null;
  const res = Array.isArray(s.resolution) ? s.resolution : null;
  return {
    width: posInt(outSz?.[0]) ?? posInt(s.width) ?? posInt(res?.[0]),
    height: posInt(outSz?.[1]) ?? posInt(s.height) ?? posInt(res?.[1]),
  };
}

function extractRenderOptions(s) {
  if (!isPlainObject(s)) return {};
  const sh = isPlainObject(s.shutter) ? s.shutter : null;
  return {
    presetsDir: nonEmptyStr(s.presetsDir) ?? nonEmptyStr(s.presets),
    spp: posInt(s.spp) ?? posInt(s.render?.spp),
    seed: nonNegInt(s.seed) ?? nonNegInt(s.render?.seed),
    maxBounces: nonNegInt(s.maxBounces) ?? nonNegInt(s.max_bounces),
    maxGlossyBounces: nonNegInt(s.maxGlossyBounces) ?? nonNegInt(s.max_glossy_bounces),
    denoise: optBool(s.denoise),
    denoiseDevice: nonEmptyStr(s.denoiseDevice) ?? nonEmptyStr(s.denoise_device),
    preset: nonEmptyStr(s.preset),
    shutterAngle: nonNegFinite(sh?.angleDeg) ?? nonNegFinite(s.shutterAngle) ?? nonNegFinite(s.shutter_angle),
    shutterSamples: posInt(sh?.samples) ?? posInt(s.shutterSamples) ?? posInt(s.shutter_samples),
    shutterPosition: shutterPos(sh?.position) ?? shutterPos(s.shutterPosition) ?? shutterPos(s.shutter_position),
  };
}

function send(obj, onFlush) {
  const line = `${JSON.stringify(obj)}\n`;
  try {
    if (typeof onFlush === 'function') process.stdout.write(line, onFlush);
    else process.stdout.write(line);
  } catch {
    if (typeof onFlush === 'function') onFlush();
  }
}

const failResult = (id, code, message) => send({ id, ok: false, error: { code, message } });

function isExecutableFile(p) {
  if (!p) return false;
  if (!p.includes('/') && !p.includes('\\')) return true;
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function spawnCoreRender(args, stdio) {
  const isWin = process.platform === 'win32';
  const useShell = isWin && /\.(cmd|bat)$/i.test(coreRenderBin ?? '');
  return spawn(
    coreRenderBin,
    args,
    isWin ? { stdio, windowsHide: true, ...(useShell ? { shell: true } : {}) } : { stdio, detached: true },
  );
}

/** 向 leader 自成的进程组发信号并返回是否送达；组已空（ESRCH）、无权（EPERM）或不支持进程组一律 false。signal=0 即存活探测。 */
function signalProcessGroup(pid, signal) {
  if (process.platform === 'win32' || !pid) return false;
  try { process.kill(-pid, signal); return true; } catch { return false; }
}
const processGroupAlive = (pid) => signalProcessGroup(pid, 0);

function signalProcessTree(child, signal) {
  if (signalProcessGroup(child?.pid, signal)) return;
  try { child.kill(signal); } catch { /* 已退出 */ }
}

function runWin32Taskkill(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      resolve();
    };
    let killer;
    try {
      killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { finish(); return; }
    timer = setTimeout(() => { try { killer.kill('SIGKILL'); } catch { /* 忽略 */ } finish(); }, 2000);
    timer.unref?.();
    killer.once('close', finish);
    killer.once('error', finish);
  });
}

/** 同一 child 只跑一条回收链：在途的复用同一 Promise；已落定的 child 不发信号（leader 早已退出，其组号可能已被别的进程组占用）。 */
function killAndReapChild(child) {
  if (!child || reapedChildren.has(child)) return Promise.resolve();
  if (!reapsInFlight.has(child)) {
    reapsInFlight.set(child, reapChildOnce(child).finally(() => { reapsInFlight.delete(child); reapedChildren.add(child); }));
  }
  return reapsInFlight.get(child);
}

/**
 * 终止并回收 core-render 进程树（POSIX 进程组 SIGTERM → 宽限 → 组仍在才 SIGKILL；Windows 先 taskkill /T /F 整树清理再兜底 SIGKILL）。
 * 组级收尾独立于 leader 存活：leader 先退出不清组级升级定时器，免疫 SIGTERM 的同组孙进程在宽限期满后被 SIGKILL 补收；
 * leader 退出后只在组内仍有成员时才向整组发信号。
 */
async function reapChildOnce(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    // 调用时 leader 已退出：组内仍有成员才先 SIGTERM、宽限后 SIGKILL；定时器必须 ref（事件循环可能已无 ref 句柄）。
    if (signalProcessGroup(child.pid, 'SIGTERM')) {
      await new Promise((resolve) => setTimeout(resolve, CHILD_KILL_GRACE_MS));
      if (processGroupAlive(child.pid)) signalProcessGroup(child.pid, 'SIGKILL');
    }
    activeChildren.delete(child);
    return;
  }
  await new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;
    let hardTimer = null;
    let leaderGone = false;
    const done = () => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) { clearTimeout(graceTimer); graceTimer = null; }
      if (hardTimer !== null) { clearTimeout(hardTimer); hardTimer = null; }
      activeChildren.delete(child);
      resolve();
    };
    const onLeaderGone = () => {
      // exit 之后再来的 close/error 不得再触发 done：那会清掉尚在等待的组级升级定时器。
      if (leaderGone) return;
      if (process.platform === 'win32') { done(); return; }
      leaderGone = true;
      // leader 已退出且进程组已空：没有可升级的对象，立即完成；组内仍有成员则保留升级定时器。
      if (graceTimer !== null && !processGroupAlive(child.pid)) done();
    };
    child.once('exit', onLeaderGone);
    child.once('close', onLeaderGone);
    child.once('error', onLeaderGone);
    if (process.platform === 'win32' && child.pid) {
      // Windows 上严禁在 taskkill /T 之前调用 child.kill，否则父进程 cmd.exe 被 TerminateProcess 秒杀后
      // 会断掉进程树链路导致原生孙进程逃逸成为孤儿；须等待 taskkill /T /F 整树清理完成后再做兜底。
      void runWin32Taskkill(child.pid).then(() => {
        if (settled) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        hardTimer = setTimeout(done, CHILD_KILL_GRACE_MS);
        hardTimer.unref?.();
      });
    } else {
      signalProcessTree(child, 'SIGTERM');
      graceTimer = setTimeout(() => { // 不 unref：leader 先退出后要靠它保活到组级升级
        if (leaderGone) {
          // leader 已退出：组内仍有（含免疫 SIGTERM 的）成员才向整组补 SIGKILL，组已空即止。
          if (processGroupAlive(child.pid)) signalProcessGroup(child.pid, 'SIGKILL');
          done();
          return;
        }
        signalProcessTree(child, 'SIGKILL');
        hardTimer = setTimeout(done, CHILD_KILL_GRACE_MS);
        hardTimer.unref?.();
      }, CHILD_KILL_GRACE_MS);
    }
  });
}

function execCoreRenderAsync(args, { timeoutMs = 10_000 } = {}) {
  if (shuttingDown) {
    return Promise.resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: new Error('worker 正在关闭') });
  }
  return new Promise((resolve) => {
    let child;
    try { child = spawnCoreRender(args, ['ignore', 'pipe', 'pipe']); } catch (error) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error });
      return;
    }
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      activeChildren.delete(child);
      resolve(res);
    };
    child.stdout?.on('data', (c) => { if (stdout.length < MAX_CAPTURE_BYTES) stdout += String(c).slice(0, MAX_CAPTURE_BYTES - stdout.length); });
    child.stderr?.on('data', (c) => { stderr = (stderr + String(c)).slice(-4096); });
    timer = setTimeout(() => {
      timedOut = true;
      void killAndReapChild(child).then(() => finish({ status: null, signal: 'SIGKILL', stdout, stderr, error: new Error(`core-render 执行超时（${timeoutMs}ms）`) }));
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error) => finish({ status: null, signal: null, stdout, stderr, error }));
    child.once('close', (status, signal) => finish({
      status, signal, stdout, stderr, error: timedOut ? new Error(`core-render 执行超时（${timeoutMs}ms）`) : null,
    }));
  });
}

function rejectPendingServe(state, err) {
  if (!state) return;
  for (const entry of [...state.pending.values()]) entry.reject(err);
  state.pending.clear();
}

async function resetServeProcess(reason = 'core-render serve 已关闭') {
  const current = serveState;
  if (!current) return;
  serveState = null;
  rejectPendingServe(current, new Error(reason));
  try { current.rl.close(); } catch { /* 忽略 */ }
  try { current.child.stdin?.end(); } catch { /* 忽略 */ }
  await killAndReapChild(current.child);
}

function ensureServeProcess() {
  if (shuttingDown) throw new Error('worker 正在关闭');
  if (!coreRenderBin) throw new Error('缺少 --core-render-bin 参数');
  const desiredPresets = sessionState.presetsDir ?? null;
  if (serveState && serveState.child.exitCode === null && serveState.child.signalCode === null && serveState.presetsDir === desiredPresets) {
    return serveState;
  }
  if (serveState) void resetServeProcess('core-render serve 重建');
  const args = ['serve', '--pack-only', ...(desiredPresets ? ['--presets', desiredPresets] : [])];
  const child = spawnCoreRender(args, ['pipe', 'pipe', 'pipe']);
  activeChildren.add(child);
  const serveRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state = { child, rl: serveRl, presetsDir: desiredPresets, pending: new Map(), nextId: 1, stderrTail: '', readyInfo: null };
  serveState = state;

  const failServe = (msg) => {
    if (serveState === state) serveState = null;
    rejectPendingServe(state, new Error(msg));
    try { serveRl.close(); } catch { /* 忽略 */ }
    void killAndReapChild(child);
  };
  child.stderr?.on('data', (c) => { state.stderrTail = (state.stderrTail + String(c)).slice(-2048); });
  child.stdin?.on('error', (e) => failServe(`core-render serve stdin 错误：${e.message}`));
  child.stdout?.on('error', (e) => failServe(`core-render serve stdout 错误：${e.message}`));
  child.stderr?.on('error', (e) => failServe(`core-render serve stderr 错误：${e.message}`));
  child.once('error', (e) => failServe(`无法启动 core-render serve：${e.message}`));
  child.once('exit', (code, signal) => {
    activeChildren.delete(child);
    if (serveState === state) serveState = null;
    try { serveRl.close(); } catch { /* 忽略 */ }
    const tail = state.stderrTail.trim();
    rejectPendingServe(state, new Error(`core-render serve 异常退出（code=${String(code)}, signal=${String(signal)}）${tail ? `：${tail}` : ''}`));
  });
  serveRl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch (e) { failServe(`core-render serve 输出非法 JSON：${e.message}`); return; }
    if (!isPlainObject(msg)) return;
    if (msg.ready === true && msg.id === undefined) { state.readyInfo = msg; return; }
    const entry = state.pending.get(msg.id);
    if (entry) entry.resolve(msg);
  });
  return state;
}

function sendServeRequest(payload, { timeoutMs = 60_000 } = {}) {
  const state = ensureServeProcess();
  const jobId = state.nextId++;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => { if (timer !== null) clearTimeout(timer); state.pending.delete(jobId); };
    const entry = {
      resolve: (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      reject: (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    };
    timer = setTimeout(() => {
      const err = new Error(`core-render serve 请求超时（op=${String(payload.op)}, ${timeoutMs}ms）`);
      entry.reject(err);
      void resetServeProcess(err.message);
    }, timeoutMs);
    timer.unref?.();
    state.pending.set(jobId, entry);
    try { state.child.stdin.write(`${JSON.stringify({ id: jobId, ...payload })}\n`); } catch (err) {
      entry.reject(new Error(`写入 core-render serve 失败：${err.message}`));
    }
  });
}

function formatServeError(errVal) {
  if (typeof errVal === 'string') return errVal;
  if (isPlainObject(errVal)) {
    const parts = [errVal.code, errVal.at, errVal.message].filter((x) => typeof x === 'string' && x.trim());
    return parts.length > 0 ? parts.join(': ') : JSON.stringify(errVal);
  }
  return String(errVal ?? '未知错误');
}

async function execInfoAsync() {
  const r = await execCoreRenderAsync(['info'], { timeoutMs: 10_000 });
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status !== 0) return { ok: false, reason: `info 失败（code=${String(r.status)}）：${r.stderr.trim().slice(0, 240)}` };
  const lines = String(r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (isPlainObject(parsed)) return { ok: true, info: parsed };
    } catch { /* 跳过非 JSON 行 */ }
  }
  return { ok: false, reason: 'core-render info 未输出合法 JSON' };
}

const removeDirQuiet = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cleanupTmp = () => { for (const d of tmpDirs) removeDirQuiet(d); tmpDirs = []; };

function shutdownAndExit(code = 0, replyId = null) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  sessionState = emptySession();
  shutdownPromise = (async () => {
    await resetServeProcess('worker 正在关闭');
    await Promise.all([...activeChildren].map((child) => killAndReapChild(child)));
    // 在途回收链（含 leader 已退后的组级升级定时器）全部落定后才退出，否则 process.exit 会掐掉尚未发出的 SIGKILL。
    for (let pending = [...reapsInFlight.values()]; pending.length > 0; pending = [...reapsInFlight.values()]) await Promise.allSettled(pending);
    cleanupTmp();
    rl.close();
    if (replyId !== null) {
      let exited = false;
      const exitNow = () => { if (!exited) { exited = true; process.exit(code); } };
      const fallback = setTimeout(exitNow, 50);
      fallback.unref?.();
      send({ id: replyId, ok: true, result: { closed: true } }, exitNow);
      return;
    }
    process.exit(code);
  })();
  return shutdownPromise;
}

async function handle(req) {
  if (shuttingDown) return;
  const { id, op, params } = req;
  try {
    if (op === 'caps') { send({ id, ok: true, result: CAPS }); return; }
    if (op === 'open') {
      if (!coreRenderBin) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', '缺少 --core-render-bin 参数'); return; }
      if (!isExecutableFile(coreRenderBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'core-render 可执行文件不存在或不可执行'); return; }
      const shot = params?.shot;
      const sSz = extractSize(shot);
      const pSz = extractSize(params);
      const sOpt = extractRenderOptions(shot);
      const pOpt = extractRenderOptions(params);
      sessionState = {
        shotIn: nonNegInt(shot?.in) ?? nonNegInt(shot?.start) ?? nonNegInt(shot?.startFrame) ?? 0, // 镜头起点：LocalExecutor 规范化出 { ...shot, start, end } 且不回填 shot.in，in / start / startFrame 同义；pack 帧须减去镜头起点
        packDir: extractPackDir(shot) ?? extractPackDir(params),
        presetsDir: sOpt.presetsDir ?? pOpt.presetsDir ?? cliPresetsDir,
        width: sSz.width ?? pSz.width,
        height: sSz.height ?? pSz.height,
        spp: sOpt.spp ?? pOpt.spp ?? null,
        seed: sOpt.seed ?? pOpt.seed ?? null,
        maxBounces: sOpt.maxBounces ?? pOpt.maxBounces ?? null,
        maxGlossyBounces: sOpt.maxGlossyBounces ?? pOpt.maxGlossyBounces ?? null,
        denoise: sOpt.denoise ?? pOpt.denoise ?? null,
        denoiseDevice: sOpt.denoiseDevice ?? pOpt.denoiseDevice ?? null,
        preset: sOpt.preset ?? pOpt.preset ?? null,
        shutterAngle: sOpt.shutterAngle ?? pOpt.shutterAngle ?? null,
        shutterSamples: sOpt.shutterSamples ?? pOpt.shutterSamples ?? null,
        shutterPosition: sOpt.shutterPosition ?? pOpt.shutterPosition ?? null,
      };
      if (serveState && serveState.presetsDir !== sessionState.presetsDir) {
        await resetServeProcess('presets 变更重建');
      }
      send({ id, ok: true, result: { opened: true, sessionId: `core-pt-${process.pid}-${Date.now().toString(36)}`, executable: coreRenderBin } });
      return;
    }
    if (op === 'probe') {
      const res = await execInfoAsync();
      if (shuttingDown) return;
      if (!res.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `probe 失败：${res.reason}`); return; }
      send({ id, ok: true, result: { ok: true, info: res.info, executable: coreRenderBin, frame: params?.frame ?? 0 } });
      return;
    }
    if (op === 'query') {
      const packDir = extractPackDir(params) ?? sessionState.packDir;
      if (!packDir) {
        const res = await execInfoAsync();
        if (shuttingDown) return;
        if (!res.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query 失败：${res.reason}`); return; }
        send({ id, ok: true, result: { info: res.info } });
        return;
      }
      // 全局帧号 → 镜头本地包索引：pack-info 与 render-pack 同口径减去 shot.in；未给帧号时取镜头首帧。
      const shotIn = sessionState.shotIn;
      const requested = Array.isArray(params?.frames) && params.frames.length > 0 ? params.frames : [params?.frame ?? shotIn];
      const badAt = requested.findIndex((f) => !Number.isSafeInteger(f) || f < shotIn); // 显式早于镜头起点或非法的帧 Fail-Closed
      if (badAt >= 0) { failResult(id, 'INVALID_VALUE', `全局帧 ${String(requested[badAt])} 早于镜头起点 shot.in=${shotIn} 或不是非负安全整数（pack 帧从 0 计）`); return; }
      const frames = requested.map((f) => f - shotIn);
      const sz = extractSize(params);
      const width = sz.width ?? sessionState.width;
      const height = sz.height ?? sessionState.height;
      const payload = { op: 'pack-info', pack: packDir, frames, ...(width !== null ? { width } : {}), ...(height !== null ? { height } : {}) };
      let reply;
      try { reply = await sendServeRequest(payload, { timeoutMs: 30_000 }); } catch (err) {
        if (!shuttingDown) failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query pack-info 失败：${err.message}`);
        return;
      }
      if (shuttingDown) return;
      if (reply.ok !== true) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query pack-info 失败：${formatServeError(reply.error).slice(0, 300)}`); return; }
      send({ id, ok: true, result: { info: reply.info } });
      return;
    }
    if (op === 'render') {
      const opts = params?.opts;
      const packDir = extractPackDir(params) ?? extractPackDir(opts) ?? sessionState.packDir;
      if (!packDir) { failResult(id, 'CAPABILITY_UNSUPPORTED', 'beiming-core-pt render 需要场景包路径（packDir/entry），本桥接不支持无场景包渲染'); return; }
      const frame = nonNegInt(params?.frame) ?? nonNegInt(opts?.frame) ?? 0; // 始终是全局帧号（回给 FramePacket）
      const localFrame = frame - sessionState.shotIn; // render-pack 用减去 shot.in 的镜头本地包索引
      if (localFrame < 0) { failResult(id, 'INVALID_VALUE', `全局帧 ${frame} 早于镜头起点 shot.in=${sessionState.shotIn}（pack 帧从 0 计）`); return; }
      const pSz = extractSize(params);
      const oSz = extractSize(opts);
      const pOpt = extractRenderOptions(params);
      const oOpt = extractRenderOptions(opts);
      const shutterAngle = pOpt.shutterAngle ?? oOpt.shutterAngle ?? sessionState.shutterAngle;
      const perFrameShutterSamples = pOpt.shutterSamples ?? oOpt.shutterSamples;
      const optFields = {
        width: pSz.width ?? oSz.width ?? sessionState.width,
        height: pSz.height ?? oSz.height ?? sessionState.height,
        spp: pOpt.spp ?? oOpt.spp ?? sessionState.spp,
        seed: pOpt.seed ?? oOpt.seed ?? sessionState.seed,
        maxBounces: pOpt.maxBounces ?? oOpt.maxBounces ?? sessionState.maxBounces,
        maxGlossyBounces: pOpt.maxGlossyBounces ?? oOpt.maxGlossyBounces ?? sessionState.maxGlossyBounces,
        denoise: pOpt.denoise ?? oOpt.denoise ?? sessionState.denoise,
        denoiseDevice: pOpt.denoiseDevice ?? oOpt.denoiseDevice ?? sessionState.denoiseDevice,
        preset: pOpt.preset ?? oOpt.preset ?? sessionState.preset,
        shutterAngle,
        shutterSamples: perFrameShutterSamples ?? (shutterAngle === 0 ? null : sessionState.shutterSamples),
        shutterPosition: pOpt.shutterPosition ?? oOpt.shutterPosition ?? sessionState.shutterPosition,
      };
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-core-pt-render-'));
      tmpDirs.push(tmpDir);
      const outFile = path.join(tmpDir, 'frame.png');
      const payload = { op: 'render-pack', pack: packDir, frame: localFrame, out: outFile };
      for (const [k, v] of Object.entries(optFields)) { if (v !== null) payload[k] = v; }
      try {
        let reply;
        try { reply = await sendServeRequest(payload, { timeoutMs: 120_000 }); } catch (err) {
          if (!shuttingDown) failResult(id, 'ENV_BACKEND_UNAVAILABLE', `core-render render-pack 失败：${err.message}`);
          return;
        }
        if (shuttingDown) return;
        if (reply.ok !== true) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `core-render render-pack 失败：${formatServeError(reply.error).slice(0, 300)}`); return; }
        let rawPng;
        try { rawPng = fs.readFileSync(outFile); } catch (err) {
          failResult(id, 'INVALID_VALUE', `render-pack 未生成可读取的 PNG 输出文件：${err.message}`);
          return;
        }
        let decoded;
        try { decoded = decodePngToRgba8(rawPng); } catch (err) {
          failResult(id, 'INVALID_VALUE', `render-pack 输出 PNG 解码失败：${err.message}`);
          return;
        }
        send({
          id,
          ok: true,
          result: {
            frame,
            width: decoded.width,
            height: decoded.height,
            colorSpace: 'srgb',
            format: 'rgba8',
            pixelsBase64: decoded.rgba.toString('base64'),
            ...(isPlainObject(reply.stats) ? { telemetry: reply.stats } : {}),
          },
        });
      } finally {
        removeDirQuiet(tmpDir);
        tmpDirs = tmpDirs.filter((d) => d !== tmpDir);
      }
      return;
    }
    failResult(id, 'INVALID_ARGUMENT', `未知 op：${String(op)}`);
  } catch (err) {
    if (!shuttingDown) failResult(id, 'INTERNAL_BUG', err?.message ?? String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (shuttingDown) return;
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch {
    send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: '请求行不是合法 JSON' } });
    return;
  }
  if (!isPlainObject(req) || !Number.isFinite(req.id)) {
    send({ id: null, ok: false, error: { code: 'INVALID_VALUE', message: '请求必须是带数字 id 的对象' } });
    return;
  }
  if (req.op === 'close') { void shutdownAndExit(0, req.id); return; }
  requestQueue = requestQueue.then(() => handle(req)).catch((err) => {
    if (!shuttingDown) failResult(req.id, 'INTERNAL_BUG', err?.message ?? String(err));
  });
});

rl.on('close', () => { void shutdownAndExit(0); });
process.stdin.on('close', () => { void shutdownAndExit(0); });
process.stdin.on('end', () => { void shutdownAndExit(0); });
process.stdin.on('error', () => { void shutdownAndExit(0); });
process.on('SIGTERM', () => { void shutdownAndExit(0); });
process.on('SIGINT', () => { void shutdownAndExit(0); });
