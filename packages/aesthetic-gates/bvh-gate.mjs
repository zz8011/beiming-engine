// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Clean-room headless Blender BVH multi-object interpenetration gate (Node >=22 ESM, zero deps).

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BVH_GATE_SCHEMA_VERSION = 'beiming.bvh-interpenetration-gate.v1';
export const BVH_GATE_EXIT_CODES = Object.freeze({ OK: 0, USAGE: 2, RUNTIME_ERROR: 3, FAIL: 4 });
export const DEFAULT_BVH_OPTIONS = Object.freeze({ maxIntersections: 0, epsilon: 0, timeoutMs: 60000, maxFrames: 1000, allowSingleObject: false });
const ALLOWED_INPUT_EXTS = new Set(['.blend', '.glb', '.gltf', '.obj']), MAX_PATH_LENGTH = 1024, MAX_FRAMES = 1000;
const FAIL_CODES = new Set(['INTERPENETRATION_DETECTED', 'EMPTY_SCENE', 'INSUFFICIENT_OBJECTS', 'NON_FINITE_VERTEX']);
const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bvh-interpenetration-gate.py');
export class BvhGateError extends Error {
  constructor(code, message, details = null) { super(message); this.name = 'BvhGateError'; this.code = code; this.details = details; }
}

const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0, cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isInsideRoot = (t, r) => { const rel = path.relative(r, t); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const exitCodeFor = c => c === 'OK' ? 0 : (c === 'INVALID_INPUT' || c === 'INVALID_OPTION' || c === 'MISSING_INPUT') ? 2 : FAIL_CODES.has(c) ? 4 : 3;
const failResult = (code, message, report = null) => ({ ok: false, code, message, exitCode: exitCodeFor(code), report });
const normPath = p => (process.platform === 'win32' ? p.toLowerCase() : p);

export function normalizeIgnorePairs(ignorePairs) {
  if (ignorePairs == null) return [];
  if (!Array.isArray(ignorePairs)) throw new BvhGateError('INVALID_INPUT', 'ignorePairs must be an array');
  const seen = new Set(), out = [];
  for (const pair of ignorePairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') throw new BvhGateError('INVALID_INPUT', 'each ignore pair must be [nameA, nameB]');
    const [a, b] = [pair[0].trim(), pair[1].trim()];
    if (!a || !b || a.includes('\0') || b.includes('\0') || a === b) throw new BvhGateError('INVALID_INPUT', 'ignore pair entries must be distinct non-empty strings');
    const norm = a < b ? [a, b] : [b, a], key = JSON.stringify(norm);
    if (!seen.has(key)) { seen.add(key); out.push(norm); }
  }
  return out.sort((x, y) => cmpStr(x[0], y[0]) || cmpStr(x[1], y[1]));
}

function validateFramesSpec(frames, maxFrames) {
  if (frames == null) return null;
  if (typeof frames !== 'string' && !Number.isSafeInteger(frames)) throw new BvhGateError('INVALID_INPUT', 'frames must be an integer or frame spec string');
  const text = String(frames).trim();
  if (!text || text.includes('\0')) throw new BvhGateError('INVALID_INPUT', 'frames spec must be non-empty');
  let count;
  if (text.includes(':')) {
    const parts = text.split(':');
    if ((parts.length !== 2 && parts.length !== 3) || !parts.every(p => /^-?\d+$/.test(p))) throw new BvhGateError('INVALID_INPUT', `invalid frame range: ${text}`);
    const [start, end, step = 1] = parts.map(Number);
    if (![start, end, step].every(Number.isSafeInteger) || step <= 0 || start > end) throw new BvhGateError('INVALID_INPUT', `invalid frame range bounds: ${text}`);
    count = Math.floor((end - start) / step) + 1;
  } else {
    const tokens = text.split(',').map(t => t.trim());
    if (!tokens.every(t => /^-?\d+$/.test(t) && Number.isSafeInteger(Number(t)))) throw new BvhGateError('INVALID_INPUT', `invalid frame list: ${text}`);
    count = tokens.length;
  }
  if (count < 1 || count > maxFrames) throw new BvhGateError('INVALID_INPUT', `frame count (${count}) must be in [1, ${maxFrames}]`);
  return text;
}

function validateSafePath(rawPath, { label, allowedExts = null, allowedRoot = null, mustExist = false, isOutput = false }) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new BvhGateError('INVALID_INPUT', `${label} must be a non-empty string`);
  if (rawPath.length > MAX_PATH_LENGTH) throw new BvhGateError('INVALID_INPUT', `${label} exceeds maxLength ${MAX_PATH_LENGTH}`);
  if (rawPath.includes('\0')) throw new BvhGateError('PATH_ESCAPE', `${label} contains NUL byte`);
  if (/^\\\\|^\/\//.test(rawPath) || /^[a-zA-Z]:(?![\\/])/.test(rawPath)) throw new BvhGateError('PATH_ESCAPE', `${label} uses forbidden UNC or drive-relative path`);
  if (allowedExts && !allowedExts.has(path.extname(rawPath).toLowerCase())) throw new BvhGateError('INVALID_INPUT', `${label} extension is not allowed: ${path.extname(rawPath)}`);
  let absRoot = null, realRoot = null;
  if (allowedRoot != null) {
    if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || allowedRoot.includes('\0')) throw new BvhGateError('INVALID_INPUT', 'allowedRoot must be valid');
    absRoot = path.resolve(allowedRoot);
    if (!fs.existsSync(absRoot)) throw new BvhGateError('INVALID_INPUT', `allowedRoot does not exist: ${allowedRoot}`);
    realRoot = fs.realpathSync(absRoot);
  }
  const absTarget = absRoot ? path.resolve(absRoot, rawPath) : path.resolve(rawPath);
  if (absRoot && !isInsideRoot(absTarget, absRoot)) throw new BvhGateError('PATH_ESCAPE', `${label} escapes allowedRoot`);
  if (mustExist) {
    let lstat;
    try { lstat = fs.lstatSync(absTarget); } catch (e) { throw new BvhGateError(e?.code === 'ENOENT' ? 'MISSING_INPUT' : 'INVALID_INPUT', `${label} unreadable: ${e?.code || e?.message}`); }
    let resolved = absTarget;
    if (realRoot) {
      let realTarget;
      try { realTarget = fs.realpathSync(absTarget); } catch { throw new BvhGateError('PATH_ESCAPE', `${label} dangling symlink`); }
      if (!isInsideRoot(realTarget, realRoot) || lstat.nlink > 1 || fs.lstatSync(realTarget).nlink > 1) throw new BvhGateError('PATH_ESCAPE', `${label} symlink or hardlink rejected`);
      resolved = realTarget;
    }
    if (!fs.statSync(resolved).isFile()) throw new BvhGateError('INVALID_INPUT', `${label} is not a regular file`);
    return resolved;
  }
  if (isOutput) {
    let st = null;
    try { st = fs.lstatSync(absTarget); } catch (e) { if (e?.code !== 'ENOENT') throw new BvhGateError('INVALID_INPUT', `${label} unreadable`); }
    if (st) {
      if (st.isDirectory()) throw new BvhGateError('INVALID_INPUT', `${label} is a directory`);
      if (st.isSymbolicLink() || (realRoot && (st.nlink > 1 || !isInsideRoot(fs.realpathSync(absTarget), realRoot)))) throw new BvhGateError('PATH_ESCAPE', `${label} unsafe output path`);
    } else if (realRoot) {
      let p = path.dirname(absTarget);
      while (!fs.existsSync(p) && p !== path.dirname(p)) p = path.dirname(p);
      if (!isInsideRoot(fs.realpathSync(p), realRoot)) throw new BvhGateError('PATH_ESCAPE', `${label} parent escapes allowedRoot`);
    }
  }
  return absTarget;
}

export function validateBvhReport(report, options = {}) {
  const maxIntersections = options.maxIntersections === undefined ? DEFAULT_BVH_OPTIONS.maxIntersections : options.maxIntersections;
  if (!isNonNegInt(maxIntersections)) return failResult('INVALID_OPTION', 'maxIntersections must be a finite non-negative integer', report);
  const allowSingle = Boolean(options.allowSingleObject ?? DEFAULT_BVH_OPTIONS.allowSingleObject);
  if (!report || typeof report !== 'object' || Array.isArray(report)) return failResult('CORRUPT_REPORT', 'report must be an object');
  if (report.schema_version !== BVH_GATE_SCHEMA_VERSION) return failResult('CORRUPT_REPORT', 'invalid schema_version', report);
  if (typeof report.ok !== 'boolean') return failResult('CORRUPT_REPORT', 'missing or non-boolean ok', report);
  if (report.ok === true && report.code !== 'OK') return failResult('CORRUPT_REPORT', 'contradictory ok=true code', report);
  if (report.ok === false && report.code !== 'INTERPENETRATION_DETECTED') return failResult(report.code === 'OK' ? 'CORRUPT_REPORT' : FAIL_CODES.has(report.code) ? report.code : 'BLENDER_FAILED', report.message || report.code || 'failed', report);
  for (const k of ['frame_count', 'object_count', 'checked_pairs', 'ignored_pairs_matched', 'total_intersections']) if (!isNonNegInt(report[k])) return failResult('CORRUPT_REPORT', `invalid field: ${k}`, report);
  if (!Number.isSafeInteger(report.worst_frame) || !Array.isArray(report.frames) || !Array.isArray(report.pairs)) return failResult('CORRUPT_REPORT', 'missing worst_frame, frames, or pairs', report);
  if (report.frame_count < 1) return failResult('EMPTY_SCENE', 'report has zero frames', report);
  if (report.frames.length !== report.frame_count) return failResult('CORRUPT_REPORT', 'frame_count mismatch', report);
  if (report.object_count === 0) return failResult('EMPTY_SCENE', 'zero mesh objects', report);
  if (report.object_count < 2 && !allowSingle) return failResult('INSUFFICIENT_OBJECTS', 'requires >=2 mesh objects', report);
  if (!report.checked_pairs && !report.ignored_pairs_matched && !allowSingle) return failResult('CORRUPT_REPORT', 'zero pairs checked', report);
  let fSum = 0, pSum = 0;
  for (const f of report.frames) {
    if (!f || !Number.isSafeInteger(f.frame) || !['object_count', 'checked_pairs', 'ignored_pairs_matched', 'intersections'].every(k => isNonNegInt(f[k]))) return failResult('CORRUPT_REPORT', 'invalid frame entry', report);
    fSum += f.intersections;
  }
  for (const p of report.pairs) {
    if (!p || typeof p.a !== 'string' || !p.a || typeof p.b !== 'string' || !p.b || !Number.isSafeInteger(p.frame) || !isNonNegInt(p.intersections)) return failResult('CORRUPT_REPORT', 'invalid pair entry', report);
    pSum += p.intersections;
  }
  if (fSum !== report.total_intersections || pSum !== report.total_intersections) return failResult('CORRUPT_REPORT', 'intersections total mismatch', report);
  if (report.total_intersections > 0 && (!report.worst_pair || typeof report.worst_pair.a !== 'string' || typeof report.worst_pair.b !== 'string' || !isNonNegInt(report.worst_pair.intersections) || !report.worst_pair.intersections)) return failResult('CORRUPT_REPORT', 'invalid worst_pair', report);
  if (report.total_intersections > maxIntersections) return failResult('INTERPENETRATION_DETECTED', `interpenetration: ${report.total_intersections} > ${maxIntersections}`, report);
  if (report.ok === false) return failResult('CORRUPT_REPORT', 'contradictory ok=false report', report);
  return { ok: true, code: 'OK', message: 'No interpenetration detected', exitCode: 0, report };
}

export function detectBlenderBinary(options = {}) {
  const binary = options.blenderBin ?? 'blender', runCmd = options.runCommand ?? spawnSync;
  if (typeof binary !== 'string' || !binary.trim() || binary.includes('\0')) return { available: false, binary: String(binary ?? ''), version: null, error: 'INVALID_BINARY' };
  const r = runCmd(binary, ['--version'], { shell: false, encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (r.error || r.status !== 0) return { available: false, binary, version: null, error: r.error?.code || `EXIT_${r.status}` };
  const match = /Blender\s+([0-9]+(?:\.[0-9]+)*)/i.exec(r.stdout || '');
  return { available: true, binary, version: match ? match[1] : 'unknown' };
}
function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath), tmp = path.join(dir, `.bvh-gate-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try { fs.mkdirSync(dir, { recursive: true }); fd = fs.openSync(tmp, 'wx'); fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, filePath); }
  catch (err) { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
}

function assertReportNotInput(reportPath, inputPath) {
  const inStat = fs.statSync(inputPath), inReal = fs.realpathSync(inputPath), pDir = path.dirname(reportPath);
  if (normPath(path.resolve(reportPath)) === normPath(path.resolve(inputPath))) throw new BvhGateError('INVALID_OPTION', 'reportPath must not overwrite inputPath');
  if (fs.existsSync(pDir) && normPath(path.join(fs.realpathSync(pDir), path.basename(reportPath))) === normPath(inReal)) throw new BvhGateError('INVALID_OPTION', 'reportPath aliases inputPath');
  let st = null;
  try { st = fs.lstatSync(reportPath); } catch (e) { if (e?.code !== 'ENOENT') throw new BvhGateError('INVALID_INPUT', `reportPath unreadable: ${e?.code || e?.message}`); }
  if (st) {
    let rReal = null, rStat = st;
    try { rReal = fs.realpathSync(reportPath); rStat = fs.statSync(reportPath); } catch { /* ignore dangling */ }
    if ((rReal && normPath(rReal) === normPath(inReal)) || (rStat.ino && inStat.ino && rStat.dev === inStat.dev && rStat.ino === inStat.ino)) throw new BvhGateError('INVALID_OPTION', 'reportPath references inputPath');
  }
}
export function runBvhInterpenetrationGate(inputPath, options = {}) {
  let safeReportPath = null, tmpDir = null;
  try {
    const maxIntersections = options.maxIntersections ?? DEFAULT_BVH_OPTIONS.maxIntersections, epsilon = options.epsilon ?? DEFAULT_BVH_OPTIONS.epsilon;
    const timeoutMs = options.timeoutMs ?? DEFAULT_BVH_OPTIONS.timeoutMs, maxFrames = options.maxFrames ?? DEFAULT_BVH_OPTIONS.maxFrames;
    const allowSingleObject = Boolean(options.allowSingleObject ?? DEFAULT_BVH_OPTIONS.allowSingleObject);
    if (!isNonNegInt(maxIntersections)) throw new BvhGateError('INVALID_INPUT', 'maxIntersections must be a non-negative integer');
    if (typeof epsilon !== 'number' || !Number.isFinite(epsilon) || epsilon < 0) throw new BvhGateError('INVALID_INPUT', 'epsilon must be a finite number >= 0');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new BvhGateError('INVALID_INPUT', 'timeoutMs must be a positive integer');
    if (!Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_FRAMES) throw new BvhGateError('INVALID_INPUT', `maxFrames must be in [1, ${MAX_FRAMES}]`);
    const ignorePairs = normalizeIgnorePairs(options.ignorePairs), framesSpec = validateFramesSpec(options.frames, maxFrames);
    const safeInput = validateSafePath(inputPath, { label: 'inputPath', allowedExts: ALLOWED_INPUT_EXTS, allowedRoot: options.allowedRoot, mustExist: true });
    if (options.reportPath != null) { safeReportPath = validateSafePath(options.reportPath, { label: 'reportPath', allowedRoot: options.allowedRoot, isOutput: true }); assertReportNotInput(safeReportPath, safeInput); fs.rmSync(safeReportPath, { force: true }); }
    const blenderBin = options.blenderBin ?? 'blender', runCmd = options.runCommand ?? spawnSync;
    if (typeof blenderBin !== 'string' || !blenderBin.trim() || blenderBin.includes('\0') || typeof runCmd !== 'function') throw new BvhGateError('INVALID_INPUT', 'invalid blenderBin or runCommand');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-bvh-gate-'));
    const tmpReport = path.join(tmpDir, 'report.json');
    const args = ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', SCRIPT_PATH, '--', '--input', safeInput, '--report', tmpReport, '--max-intersections', String(maxIntersections), '--max-frames', String(maxFrames), '--epsilon', String(epsilon), '--ignore-pairs', JSON.stringify(ignorePairs)];
    if (framesSpec !== null) args.push('--frames', framesSpec);
    for (const [arr, flag] of [[options.includeObjects, '--include-objects-json'], [options.excludeObjects, '--exclude-objects-json']]) {
      if (arr == null) continue;
      if (!Array.isArray(arr) || !arr.every(s => typeof s === 'string' && s.trim() && !s.includes('\0'))) throw new BvhGateError('INVALID_INPUT', `invalid ${flag}`);
      if (arr.length) args.push(flag, JSON.stringify(arr));
    }
    if (allowSingleObject) args.push('--allow-single-object');
    const res = runCmd(blenderBin, args, { shell: false, encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
    if (res.error) return failResult(res.error.code === 'ENOENT' ? 'BLENDER_UNAVAILABLE' : res.error.code === 'ETIMEDOUT' ? 'BLENDER_TIMEOUT' : 'BLENDER_FAILED', `Blender error: ${res.error.code || res.error.message}`);
    if (res.signal) return failResult('BLENDER_TIMEOUT', `Blender terminated by signal ${res.signal}`);
    if (!fs.existsSync(tmpReport)) return failResult(res.status === 0 ? 'CORRUPT_REPORT' : 'BLENDER_FAILED', `Blender exited ${res.status} without report`);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(tmpReport, 'utf8')); } catch (err) { return failResult('CORRUPT_REPORT', `Failed to parse report JSON: ${err.message}`); }
    const verdict = validateBvhReport(parsed, { maxIntersections, allowSingleObject });
    if (!verdict.ok) {
      if (safeReportPath && FAIL_CODES.has(verdict.code) && verdict.report) writeAtomic(safeReportPath, JSON.stringify({ ...verdict.report, ok: false, code: verdict.code }));
      return verdict;
    }
    if (res.status !== 0) return failResult(res.status === 4 ? 'INTERPENETRATION_DETECTED' : 'BLENDER_FAILED', `Blender exited ${res.status} despite valid report`, verdict.report);
    if (safeReportPath) writeAtomic(safeReportPath, JSON.stringify(verdict.report));
    return verdict;
  } catch (err) { return err instanceof BvhGateError ? failResult(err.code, err.message) : failResult('BLENDER_FAILED', String(err?.message || err)); }
  finally { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); }
}

const CLI_FLAGS = {
  '--report': ['reportPath', v => v], '--frames': ['frames', v => v], '--blender-bin': ['blenderBin', v => v],
  '--allowed-root': ['allowedRoot', v => v], '--max-intersections': ['maxIntersections', Number],
  '--epsilon': ['epsilon', Number], '--timeout-ms': ['timeoutMs', Number], '--max-frames': ['maxFrames', Number],
  '--include-objects': ['includeObjects', v => v.split(',').filter(Boolean)],
  '--exclude-objects': ['excludeObjects', v => v.split(',').filter(Boolean)],
};
function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || !args.length) {
    process.stdout.write('Usage: node packages/aesthetic-gates/bvh-gate.mjs --input <file> [--report <json>] [--frames <spec>] [--ignore-pairs <json>] [--max-intersections <n>] [--epsilon <f>] [--blender-bin <path>] [--allowed-root <dir>] [--allow-single-object]\n');
    return args.length ? 0 : 2;
  }
  const opts = {}, bad = msg => { process.stdout.write(`${JSON.stringify(failResult('INVALID_INPUT', msg))}\n`); return 2; }, JSON_FLAGS = { '--ignore-pairs': 'ignorePairs', '--include-objects-json': 'includeObjects', '--exclude-objects-json': 'excludeObjects' };
  let input = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-single-object') { opts.allowSingleObject = true; continue; }
    if (a === '--input' && i + 1 < args.length) { input = args[++i]; continue; }
    if (JSON_FLAGS[a] && i + 1 < args.length) { try { opts[JSON_FLAGS[a]] = JSON.parse(args[++i]); } catch { return bad(`invalid ${a} JSON`); } continue; }
    if (CLI_FLAGS[a] && i + 1 < args.length) { const [k, fn] = CLI_FLAGS[a]; opts[k] = fn(args[++i]); continue; }
    if (!a.startsWith('-') && !input) { input = a; continue; }
    return bad(`invalid or unexpected argument: ${a}`);
  }
  const result = runBvhInterpenetrationGate(input, opts);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.exitCode;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv);
