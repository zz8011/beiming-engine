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
export const DEFAULT_BVH_OPTIONS = Object.freeze(
  { maxIntersections: 0, epsilon: 0, timeoutMs: 60000, maxFrames: 1000, allowSingleObject: false },
);
const [ALLOWED_EXTS, MAX_PATH_LEN, MAX_FRAMES, MAX_BUFFER, IS_WIN] = [
  new Set(['.blend', '.glb', '.gltf', '.obj']), 1024, 1000, 4 * 1024 * 1024, process.platform === 'win32',
];
const FAIL_CODES = new Set(['INTERPENETRATION_DETECTED', 'EMPTY_SCENE', 'INSUFFICIENT_OBJECTS', 'NON_FINITE_VERTEX']);
const REPORT_CODES = new Set([...FAIL_CODES, 'PATH_ESCAPE', 'UNSAFE_BLEND_FEATURE', 'INVALID_INPUT', 'MISSING_INPUT']);
const SAFE_ENV = new Set(('PATH HOME USERPROFILE TMPDIR TEMP TMP SYSTEMROOT WINDIR '
  + 'COMSPEC PATHEXT LANG LC_ALL XDG_RUNTIME_DIR').split(' '));
const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bvh-interpenetration-gate.py');

// Sync process-tree watchdog: snapshots, kills, and reaps full descendant tree on timeout/ENOBUFS.
const TREE_WATCHDOG = `import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
const { bin, args, timeout, maxBuffer } = JSON.parse(process.argv[1]);
const [win, sleepBuf, pids, pgids, bufs] = [
  process.platform === 'win32', new Int32Array(new SharedArrayBuffer(4)), new Set(), new Set(), ['', ''],
];
const c = spawn(bin, args, { shell: false, detached: !win, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
let [bytes, reason, done] = [0, null, false];
const mk = (status, signal, e, m = e) => ({
  status, signal, stdout: bufs[0], stderr: bufs[1], error: e ? { code: e, message: m } : null,
});
const hit = (sig, set, k, tgt) => {
  try { return Boolean(process.kill(tgt, sig) || 1); }
  catch (e) { return e.code === 'ESRCH' ? Boolean(set?.delete(k) && 0) : true; }
};
const readProcs = () => {
  if (process.platform === 'linux') {
    try {
      return fs.readdirSync('/proc').filter(n => /^\\d+$/.test(n)).flatMap(n => {
        try {
          const s = fs.readFileSync('/proc/' + n + '/stat', 'utf8');
          const f = s.slice(s.lastIndexOf(')') + 2).trim().split(/\\s+/);
          return [[+n, +f[1], +f[2], +f[3]]];
        } catch { return []; }
      });
    } catch { return []; }
  }
  const r = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid='], { shell: false, encoding: 'utf8', timeout: 2000 });
  return String(r.stdout || '').trim().split(/\\r?\\n/).map(l => l.trim().split(/\\s+/).map(Number)).filter(f => f[0]);
};
const scan = seed => {
  const rows = readProcs();
  const [, , myPg, mySid] = rows.find(r => r[0] === process.pid) || [0, 0, 0, 0];
  if (seed && c.pid > 1 && c.pid !== process.pid) {
    if (c.exitCode === null && c.signalCode === null) pids.add(c.pid);
    if (c.pid !== myPg) pgids.add(c.pid);
  }
  for (let more = true; more;) {
    more = false;
    for (const [p, pp, pg, sid] of rows) {
      if (p <= 1 || p === process.pid) continue;
      if (!pids.has(pp) && !pgids.has(pg) && !(sid === c.pid && sid !== mySid)) continue;
      if (!pids.has(p)) more = Boolean(pids.add(p));
      if (pg > 1 && pg !== myPg && !pgids.has(pg)) more = Boolean(pgids.add(pg));
    }
  }
};
const tk = { shell: false, stdio: 'ignore', windowsHide: true, timeout: 4000 };
const sweep = (sig, s, sign) => [...s].filter(k => hit(sig, s, k, sign * k)).length;
const blast = seed => {
  if (!c.pid) return;
  if (win) try { spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], tk); } catch {}
  else if (!scan(seed)) sweep('SIGKILL', pgids, -1) + sweep('SIGKILL', pids, 1);
  try { c.kill('SIGKILL'); } catch {}
};
const reap = () => {
  for (const end = Date.now() + 4500; Date.now() < end; Atomics.wait(sleepBuf, 0, 0, 20)) {
    if (win && !hit(0, null, 0, c.pid)) break;
    blast(false);
    if (!win && !(sweep(0, pgids, -1) + sweep(0, pids, 1))) break;
  }
};
const fin = p => {
  if (done) return;
  done = true;
  clearTimeout(t);
  if (reason && c.pid) reap();
  process.stdout.end(JSON.stringify(p), () => process.exit(0));
};
const kill = why => {
  if (reason) return;
  reason = why;
  clearTimeout(t);
  blast(true);
  for (const s of [c.stdout, c.stderr]) s?.destroy();
  if (c.exitCode !== null || c.signalCode !== null) fin(mk(c.exitCode, c.signalCode || 'SIGKILL', reason));
};
const t = setTimeout(() => kill('ETIMEDOUT'), timeout);
const cap = i => ch => {
  if (reason) return;
  if ((bytes += ch.length) > maxBuffer) return kill('ENOBUFS');
  bufs[i] += ch.toString('utf8');
};
c.stdout.on('data', cap(0));
c.stderr.on('data', cap(1));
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
const nonEmptyStr = v => typeof v === 'string' && Boolean(v.trim()) && !v.includes('\0');
const strListOk = a => a == null || (Array.isArray(a) && a.every(nonEmptyStr));
const intsOk = (o, ks) => ks.every(k => isNonNegInt(o[k]));
const optVal = (o, k) => (o[k] === undefined ? DEFAULT_BVH_OPTIONS[k] : o[k]);
const die = (msg, code = 'INVALID_INPUT') => { throw new BvhGateError(code, msg); };
const isInsideRoot = (t, r, rel = path.relative(r, t)) => rel === ''
  || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
const exitCodeFor = c => (c === 'OK' ? 0 : /^(?:INVALID_|MISSING_)/.test(c) ? 2 : FAIL_CODES.has(c) ? 4 : 3);
const fail = (code, message, report = null) => ({ ok: false, code, message, exitCode: exitCodeFor(code), report });
const realAncestor = p => (
  fs.existsSync(p) || p === path.dirname(p) ? fs.realpathSync(p) : realAncestor(path.dirname(p))
);
const safeEnv = (base = processEnv()) => Object.fromEntries(
  Object.entries(base ?? {}).filter(([k, v]) => typeof v === 'string' && SAFE_ENV.has(k.toUpperCase())),
);
const tryLstat = p => { try { return { st: fs.lstatSync(p), err: null }; } catch (err) { return { st: null, err }; } };
const realpathOr = (p, onErr) => { try { return fs.realpathSync(p); } catch { return onErr(); } };
const toErr = e => (e ? Object.assign(new Error(e.message), { code: e.code }) : null);
const killTree = (pid, env) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  const o = { env, shell: false, stdio: 'ignore', windowsHide: true, timeout: 5000 };
  if (IS_WIN) try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], o); } catch { /* */ }
  else try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
};
export function runBoundedSync(bin, args, opts = {}) {
  const { timeout, maxBuffer = MAX_BUFFER, env = safeEnv(), runCmd = null } = opts;
  const base = { shell: false, encoding: 'utf8', env, killSignal: 'SIGKILL', windowsHide: true };
  if (runCmd) {
    const r = runCmd(bin, args, { ...base, timeout, maxBuffer, detached: !IS_WIN });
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
    if (!Array.isArray(p) || p.length !== 2 || !nonEmptyStr(p[0]) || !nonEmptyStr(p[1])) die('invalid ignore pair');
    const [a, b] = [p[0].trim(), p[1].trim()];
    if (a === b) die('invalid ignore pair entries');
    seen.set(JSON.stringify(a < b ? [a, b] : [b, a]), a < b ? [a, b] : [b, a]);
  }
  return [...seen.values()].sort((x, y) => (x[0] !== y[0] ? (x[0] < y[0] ? -1 : 1) : x[1] < y[1] ? -1 : 1));
}
function validateFramesSpec(frames, maxFrames) {
  if (frames == null) return null;
  if (typeof frames !== 'string' && !Number.isSafeInteger(frames)) die('frames must be integer or string');
  const text = String(frames).trim();
  if (!text || text.includes('\0')) die('frames spec must be non-empty');
  const [isRange, parts] = [text.includes(':'), text.split(text.includes(':') ? ':' : ',').map(t => t.trim())];
  const nums = parts.map(Number);
  if (!parts.every(t => /^-?\d+$/.test(t)) || !nums.every(Number.isSafeInteger)) die(`invalid frames: ${text}`);
  const [s, e, st = 1] = nums;
  if (isRange && (parts.length < 2 || parts.length > 3 || st <= 0 || s > e)) die(`invalid range: ${text}`);
  const count = isRange ? Math.floor((e - s) / st) + 1 : parts.length;
  return count >= 1 && count <= maxFrames ? text : die(`frame count (${count}) out of range`);
}
function resolveRoot(allowedRoot) {
  if (allowedRoot == null) return [null, null];
  if (!nonEmptyStr(allowedRoot)) die('bad allowedRoot');
  const absRoot = path.resolve(allowedRoot);
  return fs.existsSync(absRoot) ? [absRoot, fs.realpathSync(absRoot)] : die('allowedRoot must exist');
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
    return fs.statSync(res).isFile() ? res : die(`${label} is not a regular file`);
  }
  if (isOut) {
    if ((err && err.code !== 'ENOENT') || st?.isDirectory()) die(`${label} invalid output`);
    const badOut = st && (st.isSymbolicLink()
      || (realRoot && (st.nlink > 1 || !isInsideRoot(fs.realpathSync(absTarget), realRoot))));
    if (badOut || (!st && realRoot && !isInsideRoot(realAncestor(path.dirname(absTarget)), realRoot)))
      die(`${label} unsafe output path`, 'PATH_ESCAPE');
  }
  return absTarget;
}
export function validateBvhReport(report, options = {}) {
  const [maxInt, allowSingle] = [optVal(options, 'maxIntersections'), optVal(options, 'allowSingleObject')];
  const bad = (c, m) => fail(c, m, report);
  if (!isNonNegInt(maxInt) || typeof allowSingle !== 'boolean') return bad('INVALID_OPTION', 'invalid report options');
  if (!isObj(report) || report.schema_version !== BVH_GATE_SCHEMA_VERSION || typeof report.ok !== 'boolean'
    || (report.ok && report.code !== 'OK')) return bad('CORRUPT_REPORT', 'invalid report envelope');
  if (!report.ok && report.code !== 'INTERPENETRATION_DETECTED')
    return bad(report.code === 'OK' ? 'CORRUPT_REPORT' : REPORT_CODES.has(report.code) ? report.code : 'BLENDER_FAILED',
      report.message || report.code || 'failed');
  const baseK = ['object_count', 'checked_pairs', 'ignored_pairs_matched'];
  if (!intsOk(report, ['frame_count', ...baseK, 'total_intersections']) || !Number.isSafeInteger(report.worst_frame)
    || !Array.isArray(report.frames) || !Array.isArray(report.pairs)) return bad('CORRUPT_REPORT', 'bad fields');
  if (report.frame_count < 1 || report.object_count === 0) return bad('EMPTY_SCENE', 'zero frames/meshes');
  if (report.object_count < 2 && !allowSingle) return bad('INSUFFICIENT_OBJECTS', 'requires >=2 meshes');
  const [sum, wp] = [xs => xs.reduce((s, x) => s + x.intersections, 0), report.worst_pair];
  const pairOk = p => isObj(p) && Boolean(typeof p.a === 'string' && p.a && typeof p.b === 'string' && p.b)
    && Number.isSafeInteger(p.frame) && isNonNegInt(p.intersections);
  const wpOk = report.total_intersections === 0 || (isObj(wp) && typeof wp.a === 'string'
    && typeof wp.b === 'string' && isNonNegInt(wp.intersections) && wp.intersections > 0);
  const rowsOk = report.frames.length === report.frame_count && wpOk
    && (report.checked_pairs > 0 || report.ignored_pairs_matched > 0 || allowSingle)
    && report.frames.every(f => isObj(f) && Number.isSafeInteger(f.frame) && intsOk(f, [...baseK, 'intersections']))
    && report.pairs.every(pairOk) && sum(report.frames) === report.total_intersections
    && sum(report.pairs) === report.total_intersections;
  if (!rowsOk) return bad('CORRUPT_REPORT', 'invalid frames, pairs, worst_pair, or total');
  if (report.total_intersections > maxInt)
    return bad('INTERPENETRATION_DETECTED', `interpenetration: ${report.total_intersections} > ${maxInt}`);
  return report.ok ? { ok: true, code: 'OK', message: 'No interpenetration detected', exitCode: 0, report }
    : bad('CORRUPT_REPORT', 'contradictory ok=false report');
}
export function detectBlenderBinary(options = {}) {
  const binary = options.blenderBin ?? 'blender';
  if (!nonEmptyStr(binary))
    return { available: false, binary: String(binary ?? ''), version: null, error: 'INVALID_BINARY' };
  const r = runBoundedSync(binary, ['--version'], { timeout: 5000, runCmd: options.runCommand ?? null });
  const ver = /Blender\s+([0-9]+(?:\.[0-9]+)*)/i.exec(r.stdout || '')?.[1] ?? 'unknown';
  return r.error || r.status !== 0
    ? { available: false, binary, version: null, error: r.error?.code || `EXIT_${r.status}` }
    : { available: true, binary, version: ver };
}
function writeAtomic(filePath, content) {
  const tmp = path.join(path.dirname(filePath), `.bvh-gate-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd = -1;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(fd = fs.openSync(tmp, 'wx'), content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd >= 0) try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}
function assertReportNotInput(reportPath, inputPath) {
  const [inStat, inReal, pDir] = [fs.statSync(inputPath), fs.realpathSync(inputPath), path.dirname(reportPath)];
  const same = (a, b) => Boolean(a && (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b));
  const pRes = fs.existsSync(pDir) ? path.join(fs.realpathSync(pDir), path.basename(reportPath)) : null;
  if (same(path.resolve(reportPath), path.resolve(inputPath)) || same(pRes, inReal))
    die('reportPath aliases inputPath', 'INVALID_OPTION');
  const { st, err } = tryLstat(reportPath);
  if (err && err.code !== 'ENOENT') die('reportPath unreadable');
  const rReal = st ? realpathOr(reportPath, () => null) : null;
  const rStat = rReal ? fs.statSync(reportPath) : st;
  if (st && (same(rReal, inReal) || (rStat.ino && inStat.ino && rStat.dev === inStat.dev && rStat.ino === inStat.ino)))
    die('reportPath references inputPath', 'INVALID_OPTION');
}
export function runBvhInterpenetrationGate(inputPath, options = {}) {
  let [safeReportPath, tmpDir] = [null, null];
  try {
    const [maxInt, eps, timeoutMs, maxFrames, allowSingle] = ['maxIntersections', 'epsilon', 'timeoutMs',
      'maxFrames', 'allowSingleObject'].map(k => optVal(options, k));
    if (typeof allowSingle !== 'boolean') die('allowSingleObject must be boolean', 'INVALID_OPTION');
    if (!isNonNegInt(maxInt) || typeof eps !== 'number' || !Number.isFinite(eps) || eps < 0
      || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxFrames)
      || maxFrames < 1 || maxFrames > MAX_FRAMES) die('invalid numeric option');
    const [ignorePairs, framesSpec, root] = [normalizeIgnorePairs(options.ignorePairs),
      validateFramesSpec(options.frames, maxFrames), resolveRoot(options.allowedRoot)];
    const safeInput = validateSafePath(inputPath, { label: 'inputPath', exts: ALLOWED_EXTS, root, mustExist: true });
    if (options.reportPath != null) {
      safeReportPath = validateSafePath(options.reportPath, { label: 'reportPath', root, isOut: true });
      assertReportNotInput(safeReportPath, safeInput);
      fs.rmSync(safeReportPath, { force: true });
    }
    if (!strListOk(options.includeObjects) || !strListOk(options.excludeObjects)) die('invalid object filter');
    if (options.includeObjects?.length === 0) return fail('EMPTY_SCENE', 'includeObjects whitelist is empty');
    const [blenderBin, runCmd] = [options.blenderBin ?? 'blender', options.runCommand ?? null];
    if (!nonEmptyStr(blenderBin) || (runCmd !== null && typeof runCmd !== 'function')) die('invalid blender/runner');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-bvh-gate-'));
    const tmpReport = path.join(tmpDir, 'report.json');
    const flg = (k, v, j) => (v == null ? [] : [k, j ? JSON.stringify(v) : v]);
    const args = [
      '--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', SCRIPT_PATH,
      '--', '--input', safeInput, '--report', tmpReport, '--max-intersections', String(maxInt), '--max-frames',
      String(maxFrames), '--epsilon', String(eps), '--ignore-pairs', JSON.stringify(ignorePairs),
      ...flg('--allowed-root', root[1]), ...flg('--frames', framesSpec),
      ...flg('--include-objects-json', options.includeObjects, 1),
      ...flg('--exclude-objects-json', options.excludeObjects, 1), ...(allowSingle ? ['--allow-single-object'] : []),
    ];
    const res = runBoundedSync(blenderBin, args, { timeout: timeoutMs, runCmd });
    if (res.error) return fail({ ENOENT: 'BLENDER_UNAVAILABLE', ETIMEDOUT: 'BLENDER_TIMEOUT' }[res.error.code]
      ?? 'BLENDER_FAILED', `Blender error: ${res.error.code || res.error.message}`);
    if (res.signal) return fail('BLENDER_TIMEOUT', `Blender terminated by signal ${res.signal}`);
    if (!fs.existsSync(tmpReport))
      return fail(res.status === 0 ? 'CORRUPT_REPORT' : 'BLENDER_FAILED', `exit ${res.status} without report`);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(tmpReport, 'utf8')); }
    catch (err) { return fail('CORRUPT_REPORT', `Failed to parse report JSON: ${err.message}`); }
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
const [id, csv, jsn] = [v => v, v => v.split(',').map(s => s.trim()).filter(Boolean), JSON.parse];
const CLI_FLAGS = {
  '--report': ['reportPath', id], '--frames': ['frames', id], '--blender-bin': ['blenderBin', id],
  '--allowed-root': ['allowedRoot', id], '--max-intersections': ['maxIntersections', Number],
  '--epsilon': ['epsilon', Number], '--timeout-ms': ['timeoutMs', Number], '--max-frames': ['maxFrames', Number],
  '--include-objects': ['includeObjects', csv], '--exclude-objects': ['excludeObjects', csv],
  '--ignore-pairs': ['ignorePairs', jsn], '--include-objects-json': ['includeObjects', jsn],
  '--exclude-objects-json': ['excludeObjects', jsn],
};
function main(argv) {
  const [args, opts] = [argv.slice(2), {}];
  const out = (v, code) => (process.stdout.write(`${typeof v === 'string' ? v : JSON.stringify(v)}\n`), code);
  if (args.includes('--help') || args.includes('-h') || !args.length)
    return out('Usage: node packages/aesthetic-gates/bvh-gate.mjs --input <file> [options]', args.length ? 0 : 2);
  let input = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-single-object') opts.allowSingleObject = true;
    else if (a === '--input' && i + 1 < args.length) input = args[++i];
    else if (CLI_FLAGS[a] && i + 1 < args.length) {
      try { opts[CLI_FLAGS[a][0]] = CLI_FLAGS[a][1](args[++i]); }
      catch { return out(fail('INVALID_INPUT', `invalid ${a}`), 2); }
    } else if (!a.startsWith('-') && !input) input = a;
    else return out(fail('INVALID_INPUT', `unexpected argument: ${a}`), 2);
  }
  const r = runBvhInterpenetrationGate(input, opts);
  return out(r, r.exitCode);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  process.exitCode = main(process.argv);
