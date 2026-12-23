// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Thin Node >=22 ESM wrapper + CLI for headless Blender BVH interpenetration gate (Python SSOT).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processEnv } from '../../core/foundation/config.mjs';

export const BVH_GATE_SCHEMA_VERSION = 'beiming.bvh-interpenetration-gate.v1';
export const BVH_GATE_EXIT_CODES = Object.freeze({ OK: 0, USAGE: 2, RUNTIME_ERROR: 3, FAIL: 4 });
export const DEFAULT_BVH_OPTIONS = Object.freeze({
  maxIntersections: 0, epsilon: 0, timeoutMs: 60000, maxFrames: 1000, allowSingleObject: false,
});
const ALLOWED_EXTS = new Set(['.blend', '.glb', '.gltf', '.obj']);
const [MAX_PATH_LEN, MAX_FRAMES, MAX_BUFFER] = [1024, 1000, 4 * 1024 * 1024];
const FAIL_CODES = new Set(['INTERPENETRATION_DETECTED', 'EMPTY_SCENE', 'INSUFFICIENT_OBJECTS', 'NON_FINITE_VERTEX']);
const REPORT_CODES = new Set([...FAIL_CODES, 'PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE', 'INVALID_INPUT', 'MISSING_INPUT']);
const SAFE_ENV = new Set(
  'PATH HOME USERPROFILE TMPDIR TEMP TMP SYSTEMROOT WINDIR COMSPEC PATHEXT LANG LC_ALL XDG_RUNTIME_DIR'.split(' '),
);
const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bvh-interpenetration-gate.py');

// Sync process-tree watchdog: kills live tree on timeout/ENOBUFS without hanging on inherited stdio pipes.
const TREE_WATCHDOG = `import { spawn, spawnSync } from 'node:child_process';
const { bin, args, timeout, maxBuffer } = JSON.parse(process.argv[1]);
const win = process.platform === 'win32';
const c = spawn(bin, args, { shell: false, detached: !win, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let [out, err, bytes, reason, done] = ['', '', 0, null, false];
const mk = (s, g, e, m = e) => ({
  status: s, signal: g, stdout: out, stderr: err, error: e ? { code: e, message: m } : null,
});
const fin = p => {
  if (done) return;
  done = true;
  clearTimeout(t);
  for (let i = 0; reason && !win && c.pid && i < 25; i++) {
    try { process.kill(-c.pid, 'SIGKILL'); } catch { break; }
    try { process.kill(-c.pid, 0); } catch { break; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  process.stdout.end(JSON.stringify(p), () => process.exit(0));
};
const kill = why => {
  reason = why;
  if (c.pid) {
    const o = { shell: false, stdio: 'ignore', windowsHide: true, timeout: 4000 };
    if (win) try { spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], o); } catch {}
    else try { process.kill(-c.pid, 'SIGKILL'); } catch {}
    try { c.kill('SIGKILL'); } catch {}
  }
  c.stdout?.destroy();
  c.stderr?.destroy();
  if (c.exitCode !== null || c.signalCode !== null) fin(mk(c.exitCode, c.signalCode || 'SIGKILL', reason));
};
const t = setTimeout(() => kill('ETIMEDOUT'), timeout);
const cap = isE => ch => {
  if (reason) return;
  if ((bytes += ch.length) > maxBuffer) return kill('ENOBUFS');
  if (isE) err += ch.toString('utf8');
  else out += ch.toString('utf8');
};
c.stdout.on('data', cap(false));
c.stderr.on('data', cap(true));
c.on('error', e => fin(mk(null, null, e.code || 'SPAWN_ERR', e.message)));
c.on('exit', (code, sig) => reason && fin(mk(code, sig || 'SIGKILL', reason)));
c.on('close', (code, sig) => fin(mk(code, sig, reason)));`;

export class BvhGateError extends Error {
  constructor(code, message, details = null) {
    super(message);
    Object.assign(this, { name: 'BvhGateError', code, details });
  }
}

const isObj = v => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0;
const intsOk = (o, ks) => ks.every(k => isNonNegInt(o[k]));
const optVal = (o, k) => (o[k] === undefined ? DEFAULT_BVH_OPTIONS[k] : o[k]);
const normPath = p => (process.platform === 'win32' ? p.toLowerCase() : p);
const die = (msg, code = 'INVALID_INPUT') => { throw new BvhGateError(code, msg); };
const isInsideRoot = (t, r) => {
  const rel = path.relative(r, t);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const exitCodeFor = c => (c === 'OK' ? 0 : /^(?:INVALID_|MISSING_)/.test(c) ? 2 : FAIL_CODES.has(c) ? 4 : 3);
const fail = (code, message, report = null) => ({ ok: false, code, message, exitCode: exitCodeFor(code), report });
const realAncestor = p => {
  while (!fs.existsSync(p) && p !== path.dirname(p)) p = path.dirname(p);
  return fs.realpathSync(p);
};
const safeEnv = (base = processEnv()) => Object.fromEntries(
  Object.entries(base ?? {}).filter(([k, v]) => typeof v === 'string' && SAFE_ENV.has(k.toUpperCase())),
);
const tryLstat = p => { try { return { st: fs.lstatSync(p), err: null }; } catch (err) { return { st: null, err }; } };
const realpathOr = (p, onErr) => { try { return fs.realpathSync(p); } catch { return onErr(); } };
const toErr = e => (e ? Object.assign(new Error(e.message), { code: e.code }) : null);
const killTree = (pid, env) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  const o = { env, shell: false, stdio: 'ignore', windowsHide: true, timeout: 5000 };
  if (process.platform === 'win32') try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], o); } catch { /* */ }
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
};
export function runBoundedSync(bin, args, opts = {}) {
  const { timeout, maxBuffer = MAX_BUFFER, env = safeEnv(), runCmd = null } = opts;
  const base = { shell: false, encoding: 'utf8', env, killSignal: 'SIGKILL', windowsHide: true };
  if (runCmd) {
    const r = runCmd(bin, args, { ...base, timeout, maxBuffer, detached: process.platform !== 'win32' });
    if (r?.error?.code === 'ETIMEDOUT' || r?.signal) killTree(r.pid, env);
    return r;
  }
  const wd = ['--input-type=module', '-e', TREE_WATCHDOG, JSON.stringify({ bin, args, timeout, maxBuffer })];
  const r = spawnSync(process.execPath, wd, { ...base, timeout: timeout + 8000, maxBuffer: maxBuffer * 2 + 65536 });
  if (r.error) return { status: null, signal: r.signal, stdout: '', stderr: r.stderr || '', error: r.error };
  try {
    const p = JSON.parse(r.stdout || '');
    return { status: p.status, signal: p.signal, stdout: p.stdout, stderr: p.stderr, error: toErr(p.error) };
  } catch (e) {
    const error = toErr({ code: 'WATCHDOG_FAILED', message: `watchdog parse failed: ${e.message}` });
    return { status: r.status, signal: r.signal, stdout: '', stderr: r.stderr || '', error };
  }
}

export function normalizeIgnorePairs(ignorePairs) {
  if (ignorePairs == null) return [];
  if (!Array.isArray(ignorePairs)) die('ignorePairs must be an array');
  const seen = new Map();
  for (const p of ignorePairs) {
    if (!Array.isArray(p) || p.length !== 2 || typeof p[0] !== 'string' || typeof p[1] !== 'string')
      die('each ignore pair must be [nameA, nameB]');
    const [a, b] = [p[0].trim(), p[1].trim()];
    if (!a || !b || a.includes('\0') || b.includes('\0') || a === b) die('invalid ignore pair entries');
    const norm = a < b ? [a, b] : [b, a];
    seen.set(JSON.stringify(norm), norm);
  }
  const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return [...seen.values()].sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]));
}
function validateFramesSpec(frames, maxFrames) {
  if (frames == null) return null;
  if (typeof frames !== 'string' && !Number.isSafeInteger(frames)) die('frames must be integer or string');
  const text = String(frames).trim();
  if (!text || text.includes('\0')) die('frames spec must be non-empty');
  const isRange = text.includes(':');
  const parts = (isRange ? text.split(':') : text.split(',')).map(t => t.trim());
  const nums = parts.map(Number);
  if (!parts.every(t => /^-?\d+$/.test(t)) || !nums.every(Number.isSafeInteger)) die(`invalid frames: ${text}`);
  const [s, e, st = 1] = nums;
  if (isRange && ((parts.length !== 2 && parts.length !== 3) || st <= 0 || s > e)) die(`invalid range: ${text}`);
  const count = isRange ? Math.floor((e - s) / st) + 1 : parts.length;
  if (count < 1 || count > maxFrames) die(`frame count (${count}) out of range`);
  return text;
}
function resolveRoot(allowedRoot) {
  if (allowedRoot == null) return [null, null];
  if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || allowedRoot.includes('\0')) die('bad allowedRoot');
  const absRoot = path.resolve(allowedRoot);
  if (!fs.existsSync(absRoot)) die('allowedRoot must exist');
  return [absRoot, fs.realpathSync(absRoot)];
}
function validateSafePath(rawPath, { label, exts = null, root = [null, null], mustExist = false, isOut = false }) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > MAX_PATH_LEN) die(`${label} invalid`);
  if (rawPath.includes('\0') || /^\\\\|^\/\//.test(rawPath) || /^[a-zA-Z]:(?![\\/])/.test(rawPath))
    die(`${label} unsafe path`, 'PATH_ESCAPE');
  if (exts && !exts.has(path.extname(rawPath).toLowerCase())) die(`${label} extension not allowed`);
  const [absRoot, realRoot] = root;
  const absTarget = absRoot ? path.resolve(absRoot, rawPath) : path.resolve(rawPath);
  if (absRoot && !isInsideRoot(absTarget, absRoot)) die(`${label} escapes root`, 'PATH_ESCAPE');
  const { st, err } = tryLstat(absTarget);
  if (mustExist) {
    if (err) die(`${label} unreadable`, err.code === 'ENOENT' ? 'MISSING_INPUT' : 'INVALID_INPUT');
    const res = realRoot ? realpathOr(absTarget, () => die(`${label} dangling symlink`, 'PATH_ESCAPE')) : absTarget;
    if (realRoot && (!isInsideRoot(res, realRoot) || st.nlink > 1 || fs.lstatSync(res).nlink > 1))
      die(`${label} symlink or hardlink rejected`, 'PATH_ESCAPE');
    if (!fs.statSync(res).isFile()) die(`${label} is not a regular file`);
    return res;
  }
  if (isOut) {
    if (err && err.code !== 'ENOENT') die(`${label} unreadable`);
    if (st?.isDirectory()) die(`${label} is a directory`);
    if (st && (st.isSymbolicLink()
      || (realRoot && (st.nlink > 1 || !isInsideRoot(fs.realpathSync(absTarget), realRoot)))))
      die(`${label} unsafe output path`, 'PATH_ESCAPE');
    if (!st && realRoot && !isInsideRoot(realAncestor(path.dirname(absTarget)), realRoot))
      die(`${label} parent escapes root`, 'PATH_ESCAPE');
  }
  return absTarget;
}

export function validateBvhReport(report, options = {}) {
  const [maxInt, allowSingle] = [optVal(options, 'maxIntersections'), optVal(options, 'allowSingleObject')];
  const bad = (c, m) => fail(c, m, report);
  if (!isNonNegInt(maxInt)) return bad('INVALID_OPTION', 'maxIntersections must be non-negative int');
  if (typeof allowSingle !== 'boolean') return bad('INVALID_OPTION', 'allowSingleObject must be boolean');
  if (!isObj(report) || report.schema_version !== BVH_GATE_SCHEMA_VERSION || typeof report.ok !== 'boolean')
    return bad('CORRUPT_REPORT', 'invalid report envelope');
  if (report.ok && report.code !== 'OK') return bad('CORRUPT_REPORT', 'contradictory ok=true code');
  if (!report.ok && report.code !== 'INTERPENETRATION_DETECTED') {
    const c = report.code === 'OK' ? 'CORRUPT_REPORT' : REPORT_CODES.has(report.code) ? report.code : 'BLENDER_FAILED';
    return bad(c, report.message || report.code || 'failed');
  }
  const fK = ['object_count', 'checked_pairs', 'ignored_pairs_matched', 'intersections'];
  const rK = ['frame_count', 'object_count', 'checked_pairs', 'ignored_pairs_matched', 'total_intersections'];
  if (!intsOk(report, rK) || !Number.isSafeInteger(report.worst_frame)
    || !Array.isArray(report.frames) || !Array.isArray(report.pairs))
    return bad('CORRUPT_REPORT', 'missing or invalid report fields');
  if (report.frame_count < 1 || report.object_count === 0) return bad('EMPTY_SCENE', 'zero frames/meshes');
  if (report.object_count < 2 && !allowSingle) return bad('INSUFFICIENT_OBJECTS', 'requires >=2 meshes');
  const pairOk = p => isObj(p) && typeof p.a === 'string' && p.a && typeof p.b === 'string' && p.b
    && Number.isSafeInteger(p.frame) && isNonNegInt(p.intersections);
  const sum = xs => xs.reduce((s, x) => s + x.intersections, 0);
  const rowsOk = report.frames.length === report.frame_count
    && (report.checked_pairs > 0 || report.ignored_pairs_matched > 0 || allowSingle)
    && report.frames.every(f => isObj(f) && Number.isSafeInteger(f.frame) && intsOk(f, fK))
    && report.pairs.every(pairOk)
    && sum(report.frames) === report.total_intersections && sum(report.pairs) === report.total_intersections;
  if (!rowsOk) return bad('CORRUPT_REPORT', 'invalid frames, pairs, or total');
  const wp = report.worst_pair;
  if (report.total_intersections > 0 && (!isObj(wp) || typeof wp.a !== 'string' || typeof wp.b !== 'string'
    || !isNonNegInt(wp.intersections) || !wp.intersections)) return bad('CORRUPT_REPORT', 'invalid worst_pair');
  if (report.total_intersections > maxInt)
    return bad('INTERPENETRATION_DETECTED', `interpenetration: ${report.total_intersections} > ${maxInt}`);
  return report.ok ? { ok: true, code: 'OK', message: 'No interpenetration detected', exitCode: 0, report }
    : bad('CORRUPT_REPORT', 'contradictory ok=false report');
}

export function detectBlenderBinary(options = {}) {
  const binary = options.blenderBin ?? 'blender';
  if (typeof binary !== 'string' || !binary.trim() || binary.includes('\0'))
    return { available: false, binary: String(binary ?? ''), version: null, error: 'INVALID_BINARY' };
  const r = runBoundedSync(binary, ['--version'], { timeout: 5000, runCmd: options.runCommand ?? null });
  if (r.error || r.status !== 0)
    return { available: false, binary, version: null, error: r.error?.code || `EXIT_${r.status}` };
  const ver = /Blender\s+([0-9]+(?:\.[0-9]+)*)/i.exec(r.stdout || '')?.[1] ?? 'unknown';
  return { available: true, binary, version: ver };
}
function writeAtomic(filePath, content) {
  const tmp = path.join(path.dirname(filePath), `.bvh-gate-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}
function assertReportNotInput(reportPath, inputPath) {
  const [inStat, inReal, pDir] = [fs.statSync(inputPath), fs.realpathSync(inputPath), path.dirname(reportPath)];
  const pRes = fs.existsSync(pDir) ? path.join(fs.realpathSync(pDir), path.basename(reportPath)) : null;
  if (normPath(path.resolve(reportPath)) === normPath(path.resolve(inputPath))
    || (pRes && normPath(pRes) === normPath(inReal))) die('reportPath aliases inputPath', 'INVALID_OPTION');
  const { st, err } = tryLstat(reportPath);
  if (err && err.code !== 'ENOENT') die('reportPath unreadable');
  if (!st) return;
  const rReal = realpathOr(reportPath, () => null);
  const rStat = rReal ? fs.statSync(reportPath) : st;
  if ((rReal && normPath(rReal) === normPath(inReal))
    || (rStat.ino && inStat.ino && rStat.dev === inStat.dev && rStat.ino === inStat.ino))
    die('reportPath references inputPath', 'INVALID_OPTION');
}
export function runBvhInterpenetrationGate(inputPath, options = {}) {
  let [safeReportPath, tmpDir] = [null, null];
  try {
    const [maxInt, eps, timeoutMs, maxFrames, allowSingle] = [
      'maxIntersections', 'epsilon', 'timeoutMs', 'maxFrames', 'allowSingleObject',
    ].map(k => optVal(options, k));
    if (typeof allowSingle !== 'boolean') die('allowSingleObject must be boolean', 'INVALID_OPTION');
    if (!isNonNegInt(maxInt) || typeof eps !== 'number' || !Number.isFinite(eps) || eps < 0
      || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxFrames)
      || maxFrames < 1 || maxFrames > MAX_FRAMES) die('invalid numeric option');
    const ignorePairs = normalizeIgnorePairs(options.ignorePairs);
    const framesSpec = validateFramesSpec(options.frames, maxFrames);
    const root = resolveRoot(options.allowedRoot);
    const safeInput = validateSafePath(inputPath, { label: 'inputPath', exts: ALLOWED_EXTS, root, mustExist: true });
    if (options.reportPath != null) {
      safeReportPath = validateSafePath(options.reportPath, { label: 'reportPath', root, isOut: true });
      assertReportNotInput(safeReportPath, safeInput);
      fs.rmSync(safeReportPath, { force: true });
    }
    const strListOk = arr => arr == null
      || (Array.isArray(arr) && arr.every(s => typeof s === 'string' && s.trim() && !s.includes('\0')));
    if (!strListOk(options.includeObjects) || !strListOk(options.excludeObjects)) die('invalid object filter');
    if (options.includeObjects?.length === 0) return fail('EMPTY_SCENE', 'includeObjects whitelist is empty');
    const [blenderBin, runCmd] = [options.blenderBin ?? 'blender', options.runCommand ?? null];
    if (typeof blenderBin !== 'string' || !blenderBin.trim() || blenderBin.includes('\0')
      || (runCmd !== null && typeof runCmd !== 'function')) die('invalid blenderBin or runCommand');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-bvh-gate-'));
    const tmpReport = path.join(tmpDir, 'report.json');
    const args = [
      '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', SCRIPT_PATH,
      '--', '--input', safeInput, '--report', tmpReport, '--max-intersections', String(maxInt),
      '--max-frames', String(maxFrames), '--epsilon', String(eps), '--ignore-pairs', JSON.stringify(ignorePairs),
      ...(root[1] ? ['--allowed-root', root[1]] : []),
      ...(framesSpec !== null ? ['--frames', framesSpec] : []),
      ...(options.includeObjects != null ? ['--include-objects-json', JSON.stringify(options.includeObjects)] : []),
      ...(options.excludeObjects != null ? ['--exclude-objects-json', JSON.stringify(options.excludeObjects)] : []),
      ...(allowSingle ? ['--allow-single-object'] : []),
    ];
    const res = runBoundedSync(blenderBin, args, { timeout: timeoutMs, runCmd });
    if (res.error) {
      const code = { ENOENT: 'BLENDER_UNAVAILABLE', ETIMEDOUT: 'BLENDER_TIMEOUT' }[res.error.code] ?? 'BLENDER_FAILED';
      return fail(code, `Blender error: ${res.error.code || res.error.message}`);
    }
    if (res.signal) return fail('BLENDER_TIMEOUT', `Blender terminated by signal ${res.signal}`);
    if (!fs.existsSync(tmpReport))
      return fail(res.status === 0 ? 'CORRUPT_REPORT' : 'BLENDER_FAILED', `exit ${res.status} without report`);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(tmpReport, 'utf8')); } catch (err) {
      return fail('CORRUPT_REPORT', `Failed to parse report JSON: ${err.message}`);
    }
    const verdict = validateBvhReport(parsed, { maxIntersections: maxInt, allowSingleObject: allowSingle });
    if (!verdict.ok) {
      if (safeReportPath && FAIL_CODES.has(verdict.code) && verdict.report)
        writeAtomic(safeReportPath, JSON.stringify({ ...verdict.report, ok: false, code: verdict.code }));
      return verdict;
    }
    if (res.status !== 0)
      return fail(res.status === 4 ? 'INTERPENETRATION_DETECTED' : 'BLENDER_FAILED', `exit ${res.status}`, parsed);
    if (safeReportPath) writeAtomic(safeReportPath, JSON.stringify(verdict.report));
    return verdict;
  } catch (err) {
    return err instanceof BvhGateError
      ? fail(err.code, err.message) : fail('BLENDER_FAILED', String(err?.message || err));
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const CLI_FLAGS = {
  '--report': ['reportPath', v => v], '--frames': ['frames', v => v], '--blender-bin': ['blenderBin', v => v],
  '--allowed-root': ['allowedRoot', v => v], '--max-intersections': ['maxIntersections', Number],
  '--epsilon': ['epsilon', Number], '--timeout-ms': ['timeoutMs', Number], '--max-frames': ['maxFrames', Number],
  '--include-objects': ['includeObjects', v => v.split(',').map(s => s.trim()).filter(Boolean)],
  '--exclude-objects': ['excludeObjects', v => v.split(',').map(s => s.trim()).filter(Boolean)],
  '--ignore-pairs': ['ignorePairs', JSON.parse], '--include-objects-json': ['includeObjects', JSON.parse],
  '--exclude-objects-json': ['excludeObjects', JSON.parse],
};
function main(argv) {
  const [args, opts] = [argv.slice(2), {}];
  const out = (v, code) => {
    process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`);
    return code;
  };
  if (args.includes('--help') || args.includes('-h') || !args.length)
    return out('Usage: node packages/aesthetic-gates/bvh-gate.mjs --input <file> [options]', args.length ? 0 : 2);
  let input = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-single-object') opts.allowSingleObject = true;
    else if (a === '--input' && i + 1 < args.length) input = args[++i];
    else if (CLI_FLAGS[a] && i + 1 < args.length) {
      const [k, fn] = CLI_FLAGS[a];
      try { opts[k] = fn(args[++i]); } catch { return out(fail('INVALID_INPUT', `invalid ${a}`), 2); }
    } else if (!a.startsWith('-') && !input) input = a;
    else return out(fail('INVALID_INPUT', `unexpected argument: ${a}`), 2);
  }
  const result = runBvhInterpenetrationGate(input, opts);
  return out(result, result.exitCode);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = main(process.argv);
