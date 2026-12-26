#!/usr/bin/env node
// 北冥引擎 · ext.blender IPC-JSONL 协议桥接 worker：把 caps/open/query/probe/render/close
// 翻译到真实 Blender 后台进程（-b -noaudio --factory-startup --python worker.py -- <scratch>），
// 校验层路径与 SHA-256，并将线性 Rec.709 <f4 RGBA 解码为 sRGB rgba8 及标准 aux 辅助层。
// 严禁直读 process.env；全程异步 spawn 并追踪孙进程树，确保取消/超时/关闭时彻底回收 Blender 进程。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertFinitePixelValue } from '../kernel/spi.mjs';
import { agxEval } from '../media/color/agx.mjs';
import { createChildReaper } from './worker-reap.mjs';
import { BridgeFieldError, assertBridgeFields, assertOptionalBridgeFields } from './blender.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PYTHON_WORKER = path.resolve(HERE, '../../beiming/sources/blender/worker.py');
const CLI = (() => {
  const argv = process.argv.slice(2);
  let blenderBin = null, pythonWorker = null, cpuOnly = false;
  const extraArgs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--blender-bin' && i + 1 < argv.length) blenderBin = argv[++i];
    else if (argv[i] === '--python-worker' && i + 1 < argv.length) pythonWorker = argv[++i];
    else if (argv[i] === '--cpu') cpuOnly = true;
    else extraArgs.push(argv[i]);
  }
  return { blenderBin, pythonWorker: pythonWorker ?? DEFAULT_PYTHON_WORKER, cpuOnly, extraArgs };
})();
const { blenderBin, pythonWorker } = CLI;

const CAPS = Object.freeze({
  format: 'caps/1.0', backendId: 'ext.blender', renderMode: 'external', deviceClass: 'gpu',
  transport: 'ipc-jsonl', formats: Object.freeze(['rgba8']),
  aov: Object.freeze(['depth', 'normal', 'objectId']),
  sceneQuery: Object.freeze(['bbox3d', 'anchor']),
  determinism: 'hash-same-machine', maxResolution: Object.freeze([4096, 2160]), supportsProbe: true,
});
const QUIT_GRACE_MS = 60;
const AUX_SPEC = Object.freeze({
  depth: Object.freeze({ components: 1, type: 'f32' }),
  normal: Object.freeze({ components: 3, type: 'f32' }),
  objectId: Object.freeze({ components: 1, type: 'u32' }),
});

const reaper = createChildReaper();
let blenderState = null, scratchDir = null, workspaceDir = null, renderSeq = 0;
let shuttingDown = false, shutdownPromise = null, requestQueue = Promise.resolve();
const emptySession = () => ({
  width: 640, height: 360, fps: '24/1', frames: 1, shotIn: 0, seed: 0,
  samples: 16, denoise: false, angleDeg: 0, position: 'start', shutterSamples: null, tracks: [], workerOpened: false,
});
let sessionState = emptySession();

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const optBool = (v) => (typeof v === 'boolean' ? v : null);
const removeDirQuiet = (dir) => { if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cleanupDirs = () => { removeDirQuiet(scratchDir); removeDirQuiet(workspaceDir); scratchDir = null; workspaceDir = null; };

function formatRationalFps(raw) {
  if (typeof raw === 'string') {
    const t = raw.trim();
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec(t);
    if (m && Number(m[1]) > 0 && Number(m[2]) > 0) return `${Number(m[1])}/${Number(m[2])}`;
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) return Number.isInteger(n) ? `${n}/1` : `${Math.round(n * 1000)}/1000`;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Number.isInteger(raw) ? `${raw}/1` : `${Math.round(raw * 1000)}/1000`;
  }
  return '24/1';
}

function extractSize(s) {
  if (!isPlainObject(s)) return { width: null, height: null };
  const sz = Array.isArray(s.output?.size) ? s.output.size : (Array.isArray(s.size) ? s.size : null);
  const res = Array.isArray(s.resolution) ? s.resolution : null;
  return { width: posInt(sz?.[0]) ?? posInt(s.width) ?? posInt(res?.[0]), height: posInt(sz?.[1]) ?? posInt(s.height) ?? posInt(res?.[1]) };
}

function send(obj, onFlush) {
  const line = `${JSON.stringify(obj)}\n`;
  try { typeof onFlush === 'function' ? process.stdout.write(line, onFlush) : process.stdout.write(line); }
  catch { if (typeof onFlush === 'function') onFlush(); }
}
const failResult = (id, code, message) => send({ id, ok: false, error: { code, message } });

const isReadableFile = (p) => { try { return Boolean(p) && fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.R_OK), true); } catch { return false; } };
const isExecutableFile = (p) => {
  if (!p) return false;
  if (!p.includes('/') && !p.includes('\\')) return true;
  try { return fs.statSync(p).isFile() && (process.platform === 'win32' || (fs.accessSync(p, fs.constants.X_OK), true)); } catch { return false; }
};

function rejectPendingBlender(state, err) {
  if (!state) return;
  for (const entry of [...state.pending.values()]) entry.reject(err);
  state.pending.clear();
}

async function stopBlenderProcess(reason = 'Blender 进程已关闭', { sendQuit = true } = {}) {
  const cur = blenderState;
  if (!cur) return;
  blenderState = null;
  rejectPendingBlender(cur, new Error(reason));
  try { cur.rl.close(); } catch { /* 忽略 */ }
  if (sendQuit && cur.child.exitCode === null && cur.child.signalCode === null) {
    try { cur.child.stdin?.end(`${JSON.stringify({ id: cur.nextId++, op: 'quit' })}\n`, 'utf8'); } catch { /* 忽略 */ }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      cur.child.once('exit', finish);
      const t = setTimeout(finish, QUIT_GRACE_MS); t.unref?.();
    });
  } else { try { cur.child.stdin?.end(); } catch { /* 忽略 */ } }
  await reaper.killAndReap(cur.child);
}

// --disable-autoexec：.blend 里的脚本 / 驱动 / 注册回调一律不跑；extraArgs 已显式带上时不重复加。
export function buildBlenderSpawnArgs(scratch, cpuOnly, extraArgs = CLI.extraArgs) {
  const e = extraArgs;
  return [...e, ...(e.includes('-b') || e.includes('--background') ? [] : ['-b']), ...(e.includes('-noaudio') ? [] : ['-noaudio']), ...(e.includes('--factory-startup') ? [] : ['--factory-startup']), ...(e.includes('--disable-autoexec') ? [] : ['--disable-autoexec']), '--python', pythonWorker, '--', scratch, ...(cpuOnly ? ['--cpu'] : [])];
}

function spawnBlenderProcess(scratch, cpuOnly) {
  const isWin = process.platform === 'win32', useShell = isWin && /\.(cmd|bat)$/i.test(blenderBin ?? '');
  const child = spawn(
    blenderBin, buildBlenderSpawnArgs(scratch, cpuOnly),
    isWin ? { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(useShell ? { shell: true } : {}) } : { stdio: ['pipe', 'pipe', 'pipe'], detached: true },
  );
  reaper.track(child);
  const bRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const state = { child, rl: bRl, pending: new Map(), nextId: 1, stderrTail: '', hello: null };
  blenderState = state;
  const failProc = (msg) => {
    if (blenderState === state) blenderState = null;
    rejectPendingBlender(state, new Error(msg));
    try { bRl.close(); } catch { /* 忽略 */ }
    void reaper.killAndReap(child);
  };
  child.stderr?.on('data', (c) => { state.stderrTail = (state.stderrTail + String(c)).slice(-2048); });
  for (const s of ['stdin', 'stdout', 'stderr']) child[s]?.on('error', (e) => failProc(`Blender ${s} 错误：${e.message}`));
  child.once('error', (e) => failProc(`无法启动 Blender：${e.message}`));
  child.once('exit', (code, signal) => {
    reaper.untrack(child);
    if (blenderState === state) blenderState = null;
    try { bRl.close(); } catch { /* 忽略 */ }
    const tail = state.stderrTail.trim();
    rejectPendingBlender(state, new Error(`Blender 进程异常退出（code=${String(code)}, signal=${String(signal)}）${tail ? `：${tail}` : ''}`));
  });
  bRl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch (e) {
      state.stderrTail = `${state.stderrTail}\n${trimmed}`.slice(-2048);
      if (state.hello !== null) failProc(`Blender 输出非法 JSON：${e.message}`);
      return;
    }
    if (isPlainObject(msg) && state.pending.has(msg.id)) state.pending.get(msg.id).resolve(msg);
  });
  return state;
}

function callBlender(state, op, body = {}, timeoutMs = 60_000) {
  if (!state || state.child.exitCode !== null || state.child.signalCode !== null) return Promise.reject(new Error('Blender 常驻进程未运行'));
  const reqId = state.nextId++;
  return new Promise((resolve, reject) => {
    let settled = false, timer = null;
    const cleanup = () => { if (timer !== null) clearTimeout(timer); state.pending.delete(reqId); };
    const entry = {
      resolve: (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      reject: (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    };
    timer = setTimeout(() => {
      const err = new Error(`Blender ${op} 超时（${timeoutMs}ms）`);
      entry.reject(err);
      void stopBlenderProcess(err.message, { sendQuit: false });
    }, timeoutMs);
    timer.unref?.();
    state.pending.set(reqId, entry);
    try { state.child.stdin.write(`${JSON.stringify({ id: reqId, op, ...body })}\n`, 'utf8'); }
    catch (err) { entry.reject(new Error(`写入 Blender 失败：${err.message}`)); }
  });
}

async function invokeBlender(id, state, op, body, timeoutMs, errCode = 'ENV_BACKEND_UNAVAILABLE') {
  let reply;
  try { reply = await callBlender(state, op, body, timeoutMs); }
  catch (err) { if (!shuttingDown) failResult(id, 'ENV_BACKEND_UNAVAILABLE', `Blender ${op} 失败：${err.message}`); return null; }
  if (shuttingDown) return null;
  if (reply.ok !== true) { failResult(id, errCode, `Blender ${op} 失败：${String(reply.message ?? reply.code ?? '未知错误')}`); return null; }
  return reply.result;
}

function resolveSafeLayerPath(wsRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) throw new Error(`非法层文件路径：${String(relPath)}`);
  const absRoot = path.resolve(wsRoot), absTarget = path.resolve(absRoot, relPath), rel = path.relative(absRoot, absTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`层文件路径越界 workspace：${relPath}`);
  const realRoot = fs.realpathSync(absRoot), realTarget = fs.realpathSync(absTarget), realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) throw new Error(`层文件经符号链接越界 workspace：${relPath}`);
  return realTarget;
}

function readVerifiedLayer(wsRoot, layer, width, height, components) {
  if (!isPlainObject(layer) || typeof layer.file !== 'string') throw new Error('层描述缺少 file 字段');
  if (Array.isArray(layer.shape) && (layer.shape.length !== 3 || layer.shape[0] !== height || layer.shape[1] !== width || layer.shape[2] !== components)) {
    throw new Error(`层 shape ${JSON.stringify(layer.shape)} 与期望 [${height}, ${width}, ${components}] 不符`);
  }
  const buf = fs.readFileSync(resolveSafeLayerPath(wsRoot, layer.file));
  const expectedBytes = width * height * components * 4;
  if (buf.byteLength !== expectedBytes) throw new Error(`层字节数 ${buf.byteLength} 与期望 ${expectedBytes} 不符`);
  if (layer.hash !== undefined) {
    if (typeof layer.hash !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(layer.hash)) throw new Error(`非法层哈希格式：${String(layer.hash)}`);
    const actual = `sha256:${createHash('sha256').update(buf).digest('hex')}`;
    if (actual !== layer.hash) throw new Error(`层哈希校验失败（期望 ${layer.hash}，实测 ${actual}）`);
  }
  return buf;
}

function decodeLinearRgbaF32ToSrgb8(buf, pixelCount) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i++) {
    const b = i * 16;
    let r = view.getFloat32(b, true), g = view.getFloat32(b + 4, true), bl = view.getFloat32(b + 8, true);
    const a = view.getFloat32(b + 12, true);
    assertFinitePixelValue(r, `/pixels/${i * 4}`);
    assertFinitePixelValue(g, `/pixels/${i * 4 + 1}`);
    assertFinitePixelValue(bl, `/pixels/${i * 4 + 2}`);
    assertFinitePixelValue(a, `/pixels/${i * 4 + 3}`);
    const alpha = Math.min(1, Math.max(0, a));
    if (alpha > 1e-6) {
      r /= alpha; g /= alpha; bl /= alpha;
      assertFinitePixelValue(r, `/pixels/${i * 4}`);
      assertFinitePixelValue(g, `/pixels/${i * 4 + 1}`);
      assertFinitePixelValue(bl, `/pixels/${i * 4 + 2}`);
      const [sr, sg, sb] = agxEval([r, g, bl], { look: 'mhc', encodeSrgb: true });
      out[i * 4] = Math.round(sr * 255);
      out[i * 4 + 1] = Math.round(sg * 255);
      out[i * 4 + 2] = Math.round(sb * 255);
    } else {
      out[i * 4] = 0;
      out[i * 4 + 1] = 0;
      out[i * 4 + 2] = 0;
    }
    out[i * 4 + 3] = Math.round(alpha * 255);
  }
  return out;
}

function decodeAuxBuffer(buf, type, count) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = type === 'u32' ? new Uint32Array(count) : new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = type === 'u32' ? view.getUint32(i * 4, true) : view.getFloat32(i * 4, true);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64');
}

function extractEntry(s) {
  if (!isPlainObject(s)) return null;
  return nonEmptyStr(s.entry) ?? nonEmptyStr(s.params?.entry)
    ?? nonEmptyStr(s.scene?.entry) ?? nonEmptyStr(s.scenePath) ?? nonEmptyStr(s.module);
}

function normalizeQueryPlan(params) {
  let rawPlan = null;
  if (isPlainObject(params?.plan)) {
    rawPlan = params.plan;
  } else if (isPlainObject(params) && nonEmptyStr(params.kind)) {
    rawPlan = {};
    for (const [k, v] of Object.entries(params)) {
      if (k !== 'frame' && k !== 'tracks' && k !== 'initialTracks' && k !== 'plan' && v !== undefined) rawPlan[k] = v;
    }
  }
  if (!rawPlan) return null;
  const kind = nonEmptyStr(rawPlan.kind);
  if (!kind) return null;
  const of = Array.isArray(rawPlan.of) ? rawPlan.of : (typeof rawPlan.of === 'string' && rawPlan.of.trim() ? [rawPlan.of.trim()] : []);
  const tol = (typeof rawPlan.tol === 'number' && Number.isFinite(rawPlan.tol) && rawPlan.tol >= 0) ? rawPlan.tol : 0.001;
  return { ...rawPlan, kind, of, tol };
}

function buildWorkerOpenJob(shot, session, params = null) {
  if (!isPlainObject(shot) && !isPlainObject(params)) return null;
  const s = isPlainObject(shot) ? shot : {};
  const entry = extractEntry(s) ?? extractEntry(params) ?? extractEntry(params?.opts);
  const mode = nonEmptyStr(s.mode);
  const hasCards = mode === 'cards-data' || Array.isArray(s.cards) || Array.isArray(s.instances);
  if (!entry && !hasCards) return null;
  const common = {
    size: [session.width, session.height], fps: session.fps, frames: session.frames, seed: session.seed,
    tokens: isPlainObject(s.tokens) ? s.tokens : {},
    tier: s.tier === 'draft' ? 'draft' : 'final', colorRef: s.colorRef === 'display' ? 'display' : 'scene',
  };
  if (!hasCards) return { ...common, entry };
  const job = { ...common, mode: mode ?? 'cards-data' };
  for (const k of ['shot', 'cards', 'instances', 'assets', 'pairs', 'params', 'roles', 'events', 'tracksCamera', 'needBbox']) {
    if (s[k] !== undefined) job[k] = s[k];
  }
  return job;
}

function shutdownAndExit(code = 0, replyId = null) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true; sessionState = emptySession();
  shutdownPromise = (async () => {
    await stopBlenderProcess('worker 正在关闭', { sendQuit: replyId !== null });
    await reaper.reapAll();
    cleanupDirs(); rl.close();
    if (replyId !== null) {
      let exited = false;
      const exitNow = () => { if (!exited) { exited = true; process.exit(code); } };
      const fallback = setTimeout(exitNow, 50); fallback.unref?.();
      send({ id: replyId, ok: true, result: { closed: true } }, exitNow);
      return;
    }
    process.exit(code);
  })();
  return shutdownPromise;
}

// 显式字段白名单：未知键不再静默回落到默认值（拼错的 shot.sample 以前会悄悄变成 16 采样）。
function checkBridgeFields(id, record, surface, opts = {}) {
  try { assertBridgeFields(record, surface, opts); } catch (err) {
    if (!(err instanceof BridgeFieldError)) throw err;
    failResult(id, err.code, `${err.message}；请改成合法字段或删掉未知键（字段声明见 core/backends/blender.mjs）`);
    return false;
  }
  return true;
}

async function handleOpen(id, params) {
  if (!blenderBin || !isExecutableFile(blenderBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'Blender 可执行文件未配置、不存在或不可执行'); return; }
  if (!isReadableFile(pythonWorker)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `Blender Python worker 脚本不存在或不可读：${pythonWorker}`); return; }
  if (!checkBridgeFields(id, params, 'open.envelope', { path: '/open' })) return;
  if (params?.shot !== undefined && !checkBridgeFields(id, params.shot, 'open.shot', { path: '/open/shot' })) return;
  const shot = isPlainObject(params?.shot) ? params.shot : {};
  if (shot.shutter !== undefined) {
    try { assertOptionalBridgeFields(shot.shutter, 'shutter', { path: '/open/shot/shutter' }); } catch (err) {
      if (!(err instanceof BridgeFieldError)) throw err;
      failResult(id, err.code, err.message); return;
    }
  }
  await stopBlenderProcess('重建 Blender 会话', { sendQuit: true });
  cleanupDirs();
  const sz = extractSize(shot), pSz = extractSize(params);
  const shutter = isPlainObject(shot.shutter) ? shot.shutter : {};
  const rawAngle = shutter.angleDeg ?? shot.angleDeg, rawPos = shutter.position ?? shot.position;
  sessionState = {
    width: sz.width ?? pSz.width ?? 640, height: sz.height ?? pSz.height ?? 360,
    fps: formatRationalFps(shot.output?.fps ?? shot.fps ?? params?.fps),
    frames: posInt(shot.frames) ?? (Number.isSafeInteger(shot.out) && Number.isSafeInteger(shot.in) && shot.out > shot.in ? shot.out - shot.in : 1),
    shotIn: Number.isInteger(shot.in) && shot.in >= 0 ? shot.in : 0,
    seed: nonNegInt(shot.seed) ?? nonNegInt(params?.seed) ?? 0,
    samples: posInt(shot.samples) ?? posInt(shot.render?.samples) ?? 16,
    denoise: optBool(shot.denoise) ?? false,
    angleDeg: typeof rawAngle === 'number' && Number.isFinite(rawAngle) && rawAngle >= 0 ? rawAngle : 0,
    position: ['start', 'center', 'end'].includes(rawPos) ? rawPos : 'start',
    shutterSamples: posInt(shutter.samples ?? shot.shutterSamples),
    tracks: Array.isArray(shot.tracks) ? shot.tracks : (Array.isArray(params?.tracks) ? params.tracks : []),
    workerOpened: false,
  };
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-blender-scratch-'));
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-blender-ws-'));
  const state = spawnBlenderProcess(scratchDir, CLI.cpuOnly || shot.device === 'cpu');
  const hello = await invokeBlender(id, state, 'hello', {}, 30_000);
  if (hello === null) { await stopBlenderProcess('hello 失败', { sendQuit: false }); cleanupDirs(); return; }
  if (!isPlainObject(hello)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'Blender hello 响应格式非法'); await stopBlenderProcess('hello 格式非法', { sendQuit: false }); cleanupDirs(); return; }
  state.hello = hello;
  const openJob = buildWorkerOpenJob(shot, sessionState, params);
  let openedMeta = null;
  if (openJob) {
    openedMeta = await invokeBlender(id, state, 'open', openJob, 60_000);
    if (openedMeta === null) { await stopBlenderProcess('open 失败', { sendQuit: false }); cleanupDirs(); return; }
    sessionState.workerOpened = true;
  }
  send({ id, ok: true, result: { opened: true, hello, sessionId: `blender-${process.pid}-${Date.now().toString(36)}`, ...(openedMeta ? { openedMeta } : {}) } });
}

async function handleRender(id, params) {
  if (!checkBridgeFields(id, params, 'render.envelope', { path: '/render' })) return;
  if (params?.opts !== undefined && !checkBridgeFields(id, params.opts, 'render.opts', { path: '/render/opts' })) return;
  if (!blenderState || !workspaceDir) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'Blender 会话尚未打开'); return; }
  const opts = isPlainObject(params?.opts) ? params.opts : {};
  const renderEntry = extractEntry(params) ?? extractEntry(opts);
  if (!sessionState.workerOpened && renderEntry) {
    const lateOpen = buildWorkerOpenJob({ entry: renderEntry }, sessionState);
    if (lateOpen) {
      const opened = await invokeBlender(id, blenderState, 'open', lateOpen, 60_000);
      if (opened === null) return;
      sessionState.workerOpened = true;
    }
  }
  const globalFrame = nonNegInt(params?.frame) ?? nonNegInt(opts.frame) ?? 0;
  const localFrame = Math.max(0, globalFrame - sessionState.shotIn);
  const pSz = extractSize(params), oSz = extractSize(opts);
  const width = pSz.width ?? oSz.width ?? sessionState.width, height = pSz.height ?? oSz.height ?? sessionState.height;
  if (opts.aov !== undefined && !Array.isArray(opts.aov)) {
    failResult(id, 'INVALID_VALUE', `Blender aov 参数须为数组，收到 ${typeof opts.aov}`);
    return;
  }
  const rawAov = opts.aov ?? [];
  for (const name of rawAov) {
    if (typeof name !== 'string' || !Object.hasOwn(AUX_SPEC, name)) {
      failResult(id, 'INVALID_VALUE', `Blender 不支持的 AOV 层：${String(name)}（支持：${Object.keys(AUX_SPEC).join(', ')}）`);
      return;
    }
  }
  const reqAov = [...new Set(rawAov)];
  const oSh = isPlainObject(opts.shutter) ? opts.shutter : {}, pSh = isPlainObject(params?.shutter) ? params.shutter : {};
  const rawAngle = opts.angleDeg ?? oSh.angleDeg ?? params?.angleDeg ?? pSh.angleDeg;
  const rawPos = opts.position ?? oSh.position ?? params?.position ?? pSh.position;
  const shutterSamples = posInt(oSh.samples ?? opts.shutterSamples ?? pSh.samples ?? params?.shutterSamples) ?? sessionState.shutterSamples;
  const plan = {
    size: [width, height], samples: posInt(opts.samples) ?? posInt(params?.samples) ?? sessionState.samples,
    denoise: optBool(opts.denoise) ?? optBool(params?.denoise) ?? sessionState.denoise, layers: ['color', ...reqAov],
    angleDeg: typeof rawAngle === 'number' && Number.isFinite(rawAngle) && rawAngle >= 0 ? rawAngle : sessionState.angleDeg,
    position: ['start', 'center', 'end'].includes(rawPos) ? rawPos : sessionState.position,
    ...(shutterSamples !== null ? { shutterSamples } : {}),
  };
  const frameDir = `f_${localFrame}_${renderSeq++}`;
  const rawTracks = Array.isArray(params?.tracks) ? params.tracks : (Array.isArray(opts.tracks) ? opts.tracks : sessionState.tracks);
  const tracks = Array.isArray(rawTracks) ? rawTracks : [];
  const body = { f: localFrame, frame: localFrame, workspace: workspaceDir, dir: frameDir, plan, tracks };
  try {
    const res = await invokeBlender(id, blenderState, 'render', body, 120_000);
    if (res === null) return;
    if (!isPlainObject(res)) { failResult(id, 'INVALID_VALUE', 'Blender render 响应格式非法'); return; }
    let colorBuf;
    try { colorBuf = readVerifiedLayer(workspaceDir, res.layers?.color, width, height, 4); }
    catch (err) { failResult(id, 'INVALID_VALUE', `Blender color 层读取校验失败：${err.message}`); return; }
    const pixelCount = width * height, auxOut = {};
    let rgba;
    try { rgba = decodeLinearRgbaF32ToSrgb8(colorBuf, pixelCount); }
    catch (err) { failResult(id, err?.code === 'VERIFY_PIXEL_NON_FINITE' ? 'VERIFY_PIXEL_NON_FINITE' : 'INVALID_VALUE', err?.message ?? String(err)); return; }
    const missingAov = reqAov.filter((name) => !(isPlainObject(res.layers) && Object.hasOwn(res.layers, name) && res.layers[name]));
    if (missingAov.length > 0) {
      failResult(id, 'INVALID_VALUE', `Blender 渲染产出缺失请求的 AOV 层：${missingAov.join(', ')}`);
      return;
    }
    let hasAux = false;
    for (const name of reqAov) {
      const spec = AUX_SPEC[name];
      let auxBuf;
      try { auxBuf = readVerifiedLayer(workspaceDir, res.layers[name], width, height, spec.components); }
      catch (err) { failResult(id, 'INVALID_VALUE', `Blender ${name} 辅助层校验失败：${err.message}`); return; }
      auxOut[name] = decodeAuxBuffer(auxBuf, spec.type, pixelCount * spec.components);
      hasAux = true;
    }
    const telemetry = {};
    if (isPlainObject(res.timing)) { Object.assign(telemetry, res.timing); telemetry.timing = res.timing; }
    if (Array.isArray(res.entities)) telemetry.entities = res.entities;
    if (Array.isArray(res.texts)) telemetry.texts = res.texts;
    if (isPlainObject(res.stats)) telemetry.stats = res.stats;
    send({
      id, ok: true,
      result: {
        frame: globalFrame, width, height, colorSpace: 'srgb', format: 'rgba8',
        pixelsBase64: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength).toString('base64'),
        ...(hasAux ? { aux: auxOut } : {}), ...(Object.keys(telemetry).length > 0 ? { telemetry } : {}),
      },
    });
  } finally { removeDirQuiet(path.join(workspaceDir, frameDir)); }
}

async function handle(req) {
  if (shuttingDown) return;
  const { id, op, params } = req;
  try {
    if (op === 'caps') { send({ id, ok: true, result: CAPS }); return; }
    if (op === 'open') { await handleOpen(id, params); return; }
    if (op === 'render') { await handleRender(id, params); return; }
    if (op === 'probe' || op === 'query') {
      if (!checkBridgeFields(id, params ?? {}, 'query.params', { path: `/${op}` })) return;
      if (!blenderState) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'Blender 会话尚未打开'); return; }
      const globalFrame = nonNegInt(params?.frame) ?? 0, localFrame = Math.max(0, globalFrame - sessionState.shotIn);
      const tracks = { ...(Array.isArray(params?.tracks) ? { tracks: params.tracks } : {}), ...(Array.isArray(params?.initialTracks) ? { initialTracks: params.initialTracks } : {}) };
      if (op === 'probe' && !isPlainObject(params?.plan)) { send({ id, ok: true, result: { ok: true, hello: blenderState.hello, executable: blenderBin, frame: globalFrame } }); return; }
      const plan = op === 'query' ? normalizeQueryPlan(params) : params.plan;
      if (!plan) { failResult(id, 'INVALID_ARGUMENT', 'ext.blender query 需要 plan.kind（或 kind）非空字符串参数'); return; }
      const pSz = extractSize(params);
      const body = op === 'probe' ? { frame: localFrame, plan, size: [pSz.width ?? sessionState.width, pSz.height ?? sessionState.height], ...tracks } : { frame: localFrame, plan, ...tracks };
      const res = await invokeBlender(id, blenderState, op, body, 30_000, 'INVALID_VALUE');
      if (res !== null) send({ id, ok: true, result: res });
      return;
    }
    failResult(id, 'INVALID_ARGUMENT', `未知 op：${String(op)}`);
  } catch (err) { if (!shuttingDown) failResult(id, 'INTERNAL_BUG', err?.message ?? String(err)); }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (shuttingDown) return;
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: '请求行不是合法 JSON' } }); return; }
  if (!isPlainObject(req) || !Number.isFinite(req.id)) { send({ id: null, ok: false, error: { code: 'INVALID_VALUE', message: '请求必须是带数字 id 的对象' } }); return; }
  if (req.op === 'close') { void shutdownAndExit(0, req.id); return; }
  requestQueue = requestQueue.then(() => handle(req)).catch((err) => { if (!shuttingDown) failResult(req.id, 'INTERNAL_BUG', err?.message ?? String(err)); });
});
for (const ev of ['close', 'end', 'error']) process.stdin.on(ev, () => { void shutdownAndExit(0); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { void shutdownAndExit(0); });
rl.on('close', () => { void shutdownAndExit(0); });
