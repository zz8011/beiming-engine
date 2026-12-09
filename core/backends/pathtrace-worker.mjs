#!/usr/bin/env node
// 北冥引擎 · D 路线路径追踪 IPC-JSONL 协议桥接 worker（beiming-pt / beiming-vork）：
// 将 caps/open/query/probe/render/close 翻译到真实光追 CLI（info + 常驻 serve [--presets <dir>]），
// 复用 png-rgba8.mjs 解码真实 PNG 输出；全程异步 spawn 并追踪孙进程树，确保取消/超时/关闭时彻底回收。
// 严禁直读 process.env。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { decodePngToRgba8 } from './png-rgba8.mjs';

const RAW = process.argv.slice(2);
const flagValue = (name) => { const i = RAW.indexOf(name); return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null; };
const pathtraceBin = flagValue('--pathtrace-bin');
const backendId = flagValue('--backend-id') === 'beiming-vork' ? 'beiming-vork' : 'beiming-pt';
const cliPresetsDir = flagValue('--presets');

const CAPS = Object.freeze({
  format: 'caps/1.0', backendId, renderMode: 'pathtrace', deviceClass: 'gpu',
  transport: 'ipc-jsonl', formats: Object.freeze(['rgba8']),
  aov: Object.freeze([]), sceneQuery: Object.freeze([]),
  determinism: 'hash-same-machine', maxResolution: Object.freeze([4096, 2160]), supportsProbe: true,
});

const CHILD_KILL_GRACE_MS = 100;
const MAX_CAPTURE_BYTES = 64 * 1024;
let tmpDirs = [], serveState = null, shuttingDown = false, shutdownPromise = null, requestQueue = Promise.resolve();
const activeChildren = new Set();

const emptySession = () => ({
  game: null, assets: null, room: 'default', seed: null, spp: null,
  preset: null, presetsDir: cliPresetsDir, width: null, height: null, fps: 30, state: {},
});
let sessionState = emptySession();

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const safeInt = (v) => (Number.isSafeInteger(v) ? v : null);

function parseFps(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!t) return null;
  const slash = t.indexOf('/');
  if (slash >= 0) {
    if (t.indexOf('/', slash + 1) >= 0) return null;
    const n = Number(t.slice(0, slash).trim()), d = Number(t.slice(slash + 1).trim());
    return Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0 && Number.isFinite(n / d) ? n / d : null;
  }
  const v = Number(t);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function extractGame(s) {
  if (!isPlainObject(s)) return null;
  return nonEmptyStr(s.game) ?? nonEmptyStr(s.bundle) ?? nonEmptyStr(s.params?.game)
    ?? nonEmptyStr(s.entry) ?? nonEmptyStr(s.scenePath)
    ?? nonEmptyStr(s.scene?.entry) ?? nonEmptyStr(s.scene?.game) ?? nonEmptyStr(s.module);
}

function extractSize(s) {
  if (!isPlainObject(s)) return { width: null, height: null };
  const sz = Array.isArray(s.output?.size) ? s.output.size : null;
  const res = Array.isArray(s.resolution) ? s.resolution : null;
  return { width: posInt(sz?.[0]) ?? posInt(s.width) ?? posInt(res?.[0]), height: posInt(sz?.[1]) ?? posInt(s.height) ?? posInt(res?.[1]) };
}

function send(obj, onFlush) {
  const line = `${JSON.stringify(obj)}\n`;
  try { typeof onFlush === 'function' ? process.stdout.write(line, onFlush) : process.stdout.write(line); }
  catch { if (typeof onFlush === 'function') onFlush(); }
}
const failResult = (id, code, message) => send({ id, ok: false, error: { code, message } });

function isExecutableFile(p) {
  if (!p) return false;
  if (!p.includes('/') && !p.includes('\\')) return true;
  try { return fs.statSync(p).isFile() && (process.platform === 'win32' || (fs.accessSync(p, fs.constants.X_OK), true)); }
  catch { return false; }
}

function spawnPathtrace(args, stdio) {
  const isWin = process.platform === 'win32';
  const useShell = isWin && /\.(cmd|bat)$/i.test(pathtraceBin ?? '');
  return spawn(pathtraceBin, args, isWin ? { stdio, windowsHide: true, ...(useShell ? { shell: true } : {}) } : { stdio, detached: true });
}

function signalProcessTree(child, signal) {
  if (!child) return;
  if (process.platform !== 'win32' && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* 回退单进程 */ }
  }
  try { child.kill(signal); } catch { /* 已退出 */ }
}

function runWin32Taskkill(pid) {
  if (process.platform !== 'win32' || !pid) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false, timer = null;
    const finish = () => { if (!done) { done = true; if (timer !== null) clearTimeout(timer); resolve(); } };
    let killer;
    try { killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); }
    catch { finish(); return; }
    timer = setTimeout(() => { try { killer.kill('SIGKILL'); } catch { /* 忽略 */ } finish(); }, 2000);
    timer.unref?.();
    killer.once('close', finish);
    killer.once('error', finish);
  });
}

async function killAndReapChild(child) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    if (process.platform !== 'win32' && child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 已空 */ }
    activeChildren.delete(child);
    return;
  }
  await new Promise((resolve) => {
    let settled = false, graceTimer = null, hardTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (graceTimer !== null) clearTimeout(graceTimer);
      if (hardTimer !== null) clearTimeout(hardTimer);
      activeChildren.delete(child);
      resolve();
    };
    child.once('exit', done); child.once('close', done); child.once('error', done);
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
      graceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          signalProcessTree(child, 'SIGKILL');
        }
        hardTimer = setTimeout(done, CHILD_KILL_GRACE_MS);
        hardTimer.unref?.();
      }, CHILD_KILL_GRACE_MS);
      graceTimer.unref?.();
    }
  });
}

function execPathtraceAsync(args, timeoutMs = 10_000) {
  if (shuttingDown) return Promise.resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: new Error('worker 正在关闭') });
  return new Promise((resolve) => {
    let child;
    try { child = spawnPathtrace(args, ['ignore', 'pipe', 'pipe']); }
    catch (error) { resolve({ status: null, signal: null, stdout: '', stderr: '', error }); return; }
    activeChildren.add(child);
    let stdout = '', stderr = '', settled = false, timedOut = false, timer = null;
    const finish = (res) => { if (!settled) { settled = true; if (timer !== null) clearTimeout(timer); activeChildren.delete(child); resolve(res); } };
    child.stdout?.on('data', (c) => { if (stdout.length < MAX_CAPTURE_BYTES) stdout += String(c).slice(0, MAX_CAPTURE_BYTES - stdout.length); });
    child.stderr?.on('data', (c) => { stderr = (stderr + String(c)).slice(-4096); });
    timer = setTimeout(() => {
      timedOut = true;
      void killAndReapChild(child).then(() => finish({ status: null, signal: 'SIGKILL', stdout, stderr, error: new Error(`光追命令超时（${timeoutMs}ms）`) }));
    }, timeoutMs);
    timer.unref?.();
    child.once('error', (error) => finish({ status: null, signal: null, stdout, stderr, error }));
    child.once('close', (status, signal) => finish({ status, signal, stdout, stderr, error: timedOut ? new Error(`光追命令超时（${timeoutMs}ms）`) : null }));
  });
}

function rejectPendingServe(state, err) {
  if (!state) return;
  for (const entry of [...state.pending.values()]) entry.reject(err);
  state.pending.clear();
}

async function resetServeProcess(reason = 'pathtrace serve 已关闭') {
  const cur = serveState;
  if (!cur) return;
  serveState = null;
  rejectPendingServe(cur, new Error(reason));
  try { cur.rl.close(); } catch { /* 忽略 */ }
  try { cur.child.stdin?.end(); } catch { /* 忽略 */ }
  await killAndReapChild(cur.child);
}

async function ensureServeProcess() {
  if (shuttingDown) throw new Error('worker 正在关闭');
  if (!pathtraceBin) throw new Error('缺少 --pathtrace-bin 参数');
  const desiredPresets = sessionState.presetsDir ?? null;
  if (serveState && serveState.child.exitCode === null && serveState.child.signalCode === null && serveState.presetsDir === desiredPresets) return serveState;
  if (serveState) await resetServeProcess('pathtrace serve 重建');
  const child = spawnPathtrace(['serve', ...(desiredPresets ? ['--presets', desiredPresets] : [])], ['pipe', 'pipe', 'pipe']);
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
  child.stdin?.on('error', (e) => failServe(`pathtrace serve stdin 错误：${e.message}`));
  child.stdout?.on('error', (e) => failServe(`pathtrace serve stdout 错误：${e.message}`));
  child.stderr?.on('error', (e) => failServe(`pathtrace serve stderr 错误：${e.message}`));
  child.once('error', (e) => failServe(`无法启动 pathtrace serve：${e.message}`));
  child.once('exit', (code, signal) => {
    activeChildren.delete(child);
    if (serveState === state) serveState = null;
    try { serveRl.close(); } catch { /* 忽略 */ }
    const tail = state.stderrTail.trim();
    rejectPendingServe(state, new Error(`pathtrace serve 异常退出（code=${String(code)}, signal=${String(signal)}）${tail ? `：${tail}` : ''}`));
  });
  serveRl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch (e) { failServe(`pathtrace serve 输出非法 JSON：${e.message}`); return; }
    if (!isPlainObject(msg)) return;
    if (msg.ready === true && msg.id === undefined) { state.readyInfo = msg; return; }
    if (state.pending.has(msg.id)) state.pending.get(msg.id).resolve(msg);
  });
  return state;
}

async function sendServeJob(payload, timeoutMs = 120_000) {
  const state = await ensureServeProcess();
  const jobId = state.nextId++;
  return new Promise((resolve, reject) => {
    let settled = false, timer = null;
    const cleanup = () => { if (timer !== null) clearTimeout(timer); state.pending.delete(jobId); };
    const entry = {
      resolve: (v) => { if (!settled) { settled = true; cleanup(); resolve(v); } },
      reject: (e) => { if (!settled) { settled = true; cleanup(); reject(e); } },
    };
    timer = setTimeout(() => {
      const err = new Error(`pathtrace serve 作业超时（id=${jobId}, ${timeoutMs}ms）`);
      entry.reject(err);
      void resetServeProcess(err.message);
    }, timeoutMs);
    timer.unref?.();
    state.pending.set(jobId, entry);
    try { state.child.stdin.write(`${JSON.stringify({ id: jobId, ...payload })}\n`, 'utf8'); }
    catch (err) { entry.reject(new Error(`写入 pathtrace serve 失败：${err.message}`)); }
  });
}

function formatServeError(errVal) {
  if (typeof errVal === 'string') return errVal;
  if (isPlainObject(errVal)) {
    const parts = [errVal.code, errVal.message].filter((x) => typeof x === 'string' && x.trim());
    return parts.length > 0 ? parts.join(': ') : JSON.stringify(errVal);
  }
  return String(errVal ?? '未知错误');
}

async function execInfoAsync() {
  const r = await execPathtraceAsync(['info'], 10_000);
  if (r.error) return { ok: false, unsupported: false, reason: r.error.message };
  if (r.status !== 0) {
    const msg = r.stderr.trim();
    return { ok: false, unsupported: /\b(unknown|unrecognized|invalid|usage)\b/i.test(msg), reason: `info 失败（code=${String(r.status)}）：${msg.slice(0, 240)}` };
  }
  const lines = String(r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const p = JSON.parse(lines[i]); if (isPlainObject(p)) return { ok: true, info: p }; } catch { /* 跳过 */ }
  }
  return { ok: false, unsupported: false, reason: 'info 未输出合法 JSON' };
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

async function handleRender(id, params) {
  const opts = isPlainObject(params?.opts) ? params.opts : {};
  const game = extractGame(params) ?? extractGame(opts) ?? sessionState.game;
  if (!game) { failResult(id, 'CAPABILITY_UNSUPPORTED', `${backendId} render 需要场景入口（game/bundle/entry），本桥接不支持无场景渲染`); return; }
  const frame = nonNegInt(params?.frame) ?? nonNegInt(opts.frame) ?? 0;
  const fps = parseFps(opts.fps) ?? parseFps(params?.fps) ?? sessionState.fps ?? 30;
  const pSz = extractSize(params), oSz = extractSize(opts);
  const width = pSz.width ?? oSz.width ?? sessionState.width, height = pSz.height ?? oSz.height ?? sessionState.height;
  const assets = nonEmptyStr(params?.assets) ?? nonEmptyStr(opts.assets) ?? nonEmptyStr(params?.filmDir) ?? nonEmptyStr(opts.filmDir) ?? sessionState.assets;
  const room = nonEmptyStr(params?.room) ?? nonEmptyStr(opts.room) ?? sessionState.room ?? 'default';
  const seed = safeInt(params?.seed) ?? safeInt(opts.seed) ?? sessionState.seed;
  const spp = posInt(params?.spp) ?? posInt(opts.spp) ?? sessionState.spp;
  const preset = nonEmptyStr(params?.preset) ?? nonEmptyStr(opts.preset) ?? sessionState.preset;
  const mergedState = { ...sessionState.state, ...(isPlainObject(opts.state) ? opts.state : {}), ...(isPlainObject(params?.state) ? params.state : {}), frame };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-pt-render-'));
  tmpDirs.push(tmpDir);
  const outPng = path.join(tmpDir, 'frame.png');
  const job = {
    game, ...(assets ? { assets } : {}), room, ...(seed !== null ? { seed } : {}),
    state: mergedState, seq: frame, time: frame / fps,
    ...(spp !== null ? { spp } : {}), ...(preset ? { preset } : {}),
    ...(width !== null ? { width } : {}), ...(height !== null ? { height } : {}), out: outPng,
  };
  try {
    let reply;
    try { reply = await sendServeJob(job, 120_000); }
    catch (err) { if (!shuttingDown) failResult(id, 'ENV_BACKEND_UNAVAILABLE', `${backendId} serve 渲染失败：${err.message}`); return; }
    if (shuttingDown) return;
    if (reply.ok !== true) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `${backendId} serve 作业失败：${formatServeError(reply.error).slice(0, 300)}`); return; }
    let decoded;
    try { decoded = decodePngToRgba8(fs.readFileSync(outPng)); }
    catch (err) { failResult(id, 'INVALID_VALUE', `serve PNG 读取或解码失败：${err.message}`); return; }
    const telemetry = {};
    if (isPlainObject(reply.stats)) Object.assign(telemetry, reply.stats);
    if (typeof reply.traceMs === 'number' && Number.isFinite(reply.traceMs)) telemetry.traceMs = reply.traceMs;
    const adapter = nonEmptyStr(reply.adapter) ?? nonEmptyStr(serveState?.readyInfo?.adapter);
    if (adapter) telemetry.adapter = adapter;
    send({
      id, ok: true,
      result: {
        frame, width: decoded.width, height: decoded.height, colorSpace: 'srgb', format: 'rgba8',
        pixelsBase64: decoded.rgba.toString('base64'),
        ...(Object.keys(telemetry).length > 0 ? { telemetry } : {}),
      },
    });
  } finally { removeDirQuiet(tmpDir); tmpDirs = tmpDirs.filter((d) => d !== tmpDir); }
}

async function handle(req) {
  if (shuttingDown) return;
  const { id, op, params } = req;
  try {
    if (op === 'caps') { send({ id, ok: true, result: CAPS }); return; }
    if (op === 'open') {
      if (!pathtraceBin || !isExecutableFile(pathtraceBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `${backendId} 可执行文件未配置、不存在或不可执行`); return; }
      const shot = isPlainObject(params?.shot) ? params.shot : {};
      const sSz = extractSize(shot), pSz = extractSize(params);
      sessionState = {
        game: extractGame(shot) ?? extractGame(params),
        assets: nonEmptyStr(shot.assets) ?? nonEmptyStr(shot.filmDir) ?? nonEmptyStr(params?.assets) ?? nonEmptyStr(params?.filmDir),
        room: nonEmptyStr(shot.room) ?? nonEmptyStr(shot.id) ?? nonEmptyStr(params?.room) ?? 'default',
        seed: safeInt(shot.seed) ?? safeInt(shot.render?.seed) ?? safeInt(params?.seed),
        spp: posInt(shot.spp) ?? posInt(shot.render?.spp) ?? posInt(params?.spp),
        preset: nonEmptyStr(shot.preset) ?? nonEmptyStr(params?.preset),
        presetsDir: nonEmptyStr(shot.presetsDir) ?? nonEmptyStr(shot.presets) ?? nonEmptyStr(params?.presetsDir) ?? nonEmptyStr(params?.presets) ?? cliPresetsDir,
        width: sSz.width ?? pSz.width, height: sSz.height ?? pSz.height,
        fps: parseFps(shot.output?.fps) ?? parseFps(shot.fps) ?? parseFps(params?.fps) ?? 30,
        state: isPlainObject(shot.state) ? { ...shot.state } : (isPlainObject(params?.state) ? { ...params.state } : {}),
      };
      if (serveState && serveState.presetsDir !== sessionState.presetsDir) await resetServeProcess('presets 变更重建');
      send({ id, ok: true, result: { opened: true, backendId, sessionId: `${backendId}-${process.pid}-${Date.now().toString(36)}`, executable: pathtraceBin } });
      return;
    }
    if (op === 'probe' || op === 'query') {
      const frame = nonNegInt(params?.frame) ?? 0;
      const res = await execInfoAsync();
      if (shuttingDown) return;
      if (res.ok) { send({ id, ok: true, result: op === 'probe' ? { ok: true, info: res.info, executable: pathtraceBin, backendId, frame } : { info: res.info, backendId } }); return; }
      if (res.unsupported && isExecutableFile(pathtraceBin)) { send({ id, ok: true, result: { ok: true, executable: pathtraceBin, backendId, frame } }); return; }
      failResult(id, 'ENV_BACKEND_UNAVAILABLE', `${op} 失败：${res.reason}`);
      return;
    }
    if (op === 'render') { await handleRender(id, params); return; }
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
rl.on('close', () => { void shutdownAndExit(0); });
process.on('SIGTERM', () => { void shutdownAndExit(0); });
process.on('SIGINT', () => { void shutdownAndExit(0); });
