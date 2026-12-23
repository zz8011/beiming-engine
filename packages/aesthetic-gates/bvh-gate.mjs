// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Clean-room headless Blender BVH multi-object interpenetration gate (Node >=22 ESM).
import { spawnSync } from 'node:child_process'; import { randomBytes } from 'node:crypto';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url'; import { processEnv } from '../../core/foundation/config.mjs';

export const BVH_GATE_SCHEMA_VERSION = 'beiming.bvh-interpenetration-gate.v1';
export const BVH_GATE_EXIT_CODES = Object.freeze({ OK: 0, USAGE: 2, RUNTIME_ERROR: 3, FAIL: 4 });
export const DEFAULT_BVH_OPTIONS = Object.freeze({ maxIntersections: 0, epsilon: 0, timeoutMs: 60000, maxFrames: 1000, allowSingleObject: false });
const ALLOWED_INPUT_EXTS = new Set(['.blend', '.glb', '.gltf', '.obj']), MAX_PATH_LENGTH = 1024, MAX_FRAMES = 1000, MAX_BUFFER = 4 * 1024 * 1024, MAX_META_BYTES = 16 * 1024 * 1024, MAX_MTL_FILES = 64;
const FAIL_CODES = new Set(['INTERPENETRATION_DETECTED', 'EMPTY_SCENE', 'INSUFFICIENT_OBJECTS', 'NON_FINITE_VERTEX']);
const SAFE_ENV_KEYS = new Set(['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL', 'XDG_RUNTIME_DIR']);
const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'bvh-interpenetration-gate.py'), SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const MTL_TEX_RE = /^(?:map_[a-z0-9_]+|bump|disp|decal|refl|norm|kn)$/i, MTL_OPT_RE = /^(?:-(?:o|s|t)(?:\s+[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?){1,3}|-mm(?:\s+[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?){1,2}|-(?:bm|boost|texres)\s+[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|-(?:blendu|blendv|cc|clamp)\s+(?:on|off)|-imfchan\s+[rgbmlz]|-type\s+(?:sphere|cube_(?:top|bottom|front|back|left|right)))(?=\s|$)\s*/i;
// Sync watchdog: kills entire live process tree BEFORE direct child exits on Windows (taskkill /T /F) and kills -pgid until ESRCH on POSIX without hanging on inherited stdio pipes.
const TREE_WATCHDOG = `import{spawn,spawnSync}from'node:child_process';const{bin,args,timeout,maxBuffer}=JSON.parse(process.argv[1]),win=process.platform==='win32';const c=spawn(bin,args,{shell:false,detached:!win,windowsHide:true,stdio:['ignore','pipe','pipe']});let out='',err='',bytes=0,reason=null,done=false;const reap=()=>{if(win||!c.pid)return;for(let i=0;i<25;i++){try{process.kill(-c.pid,'SIGKILL');}catch{break;}try{process.kill(-c.pid,0);}catch{break;}Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}};const fin=p=>{if(done)return;done=true;clearTimeout(t);if(reason)reap();process.stdout.end(JSON.stringify(p),()=>process.exit(0));};const killTree=()=>{if(c.pid){if(win){try{spawnSync('taskkill',['/PID',String(c.pid),'/T','/F'],{shell:false,stdio:'ignore',windowsHide:true,timeout:4000});}catch{}}else{try{process.kill(-c.pid,'SIGKILL');}catch{}}try{c.kill('SIGKILL');}catch{}}c.stdout?.destroy();c.stderr?.destroy();if(c.exitCode!==null||c.signalCode!==null)fin({status:c.exitCode,signal:c.signalCode||'SIGKILL',stdout:out,stderr:err,error:{code:reason,message:reason}});};const t=setTimeout(()=>{reason='ETIMEDOUT';killTree();},timeout);const cap=isE=>ch=>{if(reason)return;bytes+=ch.length;if(bytes>maxBuffer){reason='ENOBUFS';killTree();return;}if(isE)err+=ch.toString('utf8');else out+=ch.toString('utf8');};c.stdout.on('data',cap(false));c.stderr.on('data',cap(true));c.on('error',e=>fin({status:null,signal:null,stdout:out,stderr:err,error:{code:e.code||'SPAWN_ERR',message:e.message}}));c.on('exit',(code,sig)=>{if(reason)fin({status:code,signal:sig||'SIGKILL',stdout:out,stderr:err,error:{code:reason,message:reason}});});c.on('close',(code,sig)=>fin({status:code,signal:sig,stdout:out,stderr:err,error:reason?{code:reason,message:reason}:null}));`;
export class BvhGateError extends Error { constructor(code, message, details = null) { super(message); this.name = 'BvhGateError'; this.code = code; this.details = details; } }
const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0, cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isInsideRoot = (t, r) => { const rel = path.relative(r, t); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
const exitCodeFor = c => c === 'OK' ? 0 : (c === 'INVALID_INPUT' || c === 'INVALID_OPTION' || c === 'MISSING_INPUT') ? 2 : FAIL_CODES.has(c) ? 4 : 3;
const failResult = (code, message, report = null) => ({ ok: false, code, message, exitCode: exitCodeFor(code), report });
const normPath = p => (process.platform === 'win32' ? p.toLowerCase() : p);
const realAncestor = p => { while (!fs.existsSync(p) && p !== path.dirname(p)) p = path.dirname(p); return fs.realpathSync(p); };
const buildSafeChildEnv = (base = processEnv()) => Object.fromEntries(Object.entries(base ?? {}).filter(([k, v]) => typeof v === 'string' && SAFE_ENV_KEYS.has(k.toUpperCase())));
const killChildTree = (pid, env) => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return;
  if (process.platform === 'win32') { try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { env, shell: false, stdio: 'ignore', windowsHide: true, timeout: 5000 }); } catch { /* ignore */ } }
  else { try { process.kill(-pid, 'SIGKILL'); } catch { /* group gone */ } }
};
export function runBoundedSync(bin, args, { timeout, maxBuffer = MAX_BUFFER, env = buildSafeChildEnv(), runCmd = null } = {}) {
  if (runCmd) {
    const r = runCmd(bin, args, { shell: false, encoding: 'utf8', timeout, maxBuffer, killSignal: 'SIGKILL', detached: process.platform !== 'win32', env, windowsHide: true });
    if (r?.error?.code === 'ETIMEDOUT' || r?.signal) killChildTree(r.pid, env);
    return r;
  }
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', TREE_WATCHDOG, JSON.stringify({ bin, args, timeout, maxBuffer })], { shell: false, encoding: 'utf8', env, timeout: timeout + 8000, maxBuffer: maxBuffer * 2 + 65536, killSignal: 'SIGKILL', windowsHide: true });
  if (r.error) return { status: null, signal: r.signal, stdout: '', stderr: r.stderr || '', error: r.error };
  try { const p = JSON.parse(r.stdout || ''); return { status: p.status, signal: p.signal, stdout: p.stdout, stderr: p.stderr, error: p.error ? Object.assign(new Error(p.error.message), { code: p.error.code }) : null }; }
  catch (e) { return { status: r.status, signal: r.signal, stdout: '', stderr: r.stderr || '', error: Object.assign(new Error(`watchdog parse failed: ${e.message}`), { code: 'WATCHDOG_FAILED' }) }; }
}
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
    const p = text.split(':'), [s, e, st = 1] = p.map(Number);
    if ((p.length !== 2 && p.length !== 3) || !p.every(x => /^-?\d+$/.test(x)) || ![s, e, st].every(Number.isSafeInteger) || st <= 0 || s > e) throw new BvhGateError('INVALID_INPUT', `invalid frame range: ${text}`);
    count = Math.floor((e - s) / st) + 1;
  } else {
    const tokens = text.split(',').map(t => t.trim());
    if (!tokens.every(t => /^-?\d+$/.test(t) && Number.isSafeInteger(Number(t)))) throw new BvhGateError('INVALID_INPUT', `invalid frame list: ${text}`);
    count = tokens.length;
  }
  if (count < 1 || count > maxFrames) throw new BvhGateError('INVALID_INPUT', `frame count (${count}) must be in [1, ${maxFrames}]`);
  return text;
}
function validateSafePath(rawPath, { label, allowedExts = null, allowedRoot = null, mustExist = false, isOutput = false }) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > MAX_PATH_LENGTH) throw new BvhGateError('INVALID_INPUT', `${label} invalid or exceeds maxLength`);
  if (rawPath.includes('\0') || /^\\\\|^\/\//.test(rawPath) || /^[a-zA-Z]:(?![\\/])/.test(rawPath)) throw new BvhGateError('PATH_ESCAPE', `${label} unsafe path`);
  if (allowedExts && !allowedExts.has(path.extname(rawPath).toLowerCase())) throw new BvhGateError('INVALID_INPUT', `${label} extension is not allowed: ${path.extname(rawPath)}`);
  let absRoot = null, realRoot = null;
  if (allowedRoot != null) {
    if (typeof allowedRoot !== 'string' || !allowedRoot.trim() || allowedRoot.includes('\0') || !fs.existsSync(absRoot = path.resolve(allowedRoot))) throw new BvhGateError('INVALID_INPUT', 'allowedRoot must exist and be valid');
    realRoot = fs.realpathSync(absRoot);
  }
  const absTarget = absRoot ? path.resolve(absRoot, rawPath) : path.resolve(rawPath);
  if (absRoot && !isInsideRoot(absTarget, absRoot)) throw new BvhGateError('PATH_ESCAPE', `${label} escapes allowedRoot`);
  if (mustExist) {
    let lstat, resolved = absTarget;
    try { lstat = fs.lstatSync(absTarget); } catch (e) { throw new BvhGateError(e?.code === 'ENOENT' ? 'MISSING_INPUT' : 'INVALID_INPUT', `${label} unreadable: ${e?.code || e?.message}`); }
    if (realRoot) {
      try { resolved = fs.realpathSync(absTarget); } catch { throw new BvhGateError('PATH_ESCAPE', `${label} dangling symlink`); }
      if (!isInsideRoot(resolved, realRoot) || lstat.nlink > 1 || fs.lstatSync(resolved).nlink > 1) throw new BvhGateError('PATH_ESCAPE', `${label} symlink or hardlink rejected`);
    }
    if (!fs.statSync(resolved).isFile()) throw new BvhGateError('INVALID_INPUT', `${label} is not a regular file`);
    return resolved;
  }
  if (isOutput) {
    let st = null;
    try { st = fs.lstatSync(absTarget); } catch (e) { if (e?.code !== 'ENOENT') throw new BvhGateError('INVALID_INPUT', `${label} unreadable`); }
    if (st && st.isDirectory()) throw new BvhGateError('INVALID_INPUT', `${label} is a directory`);
    if (st && (st.isSymbolicLink() || (realRoot && (st.nlink > 1 || !isInsideRoot(fs.realpathSync(absTarget), realRoot))))) throw new BvhGateError('PATH_ESCAPE', `${label} unsafe output path`);
    if (!st && realRoot && !isInsideRoot(realAncestor(path.dirname(absTarget)), realRoot)) throw new BvhGateError('PATH_ESCAPE', `${label} parent escapes allowedRoot`);
  }
  return absTarget;
}
function checkContainedRef(rawRef, baseDir, realBound, strictRoot, label, uri = false) {
  let norm = rawRef, rt = null; if (uri) { try { norm = decodeURIComponent(rawRef); } catch { throw new BvhGateError('PATH_ESCAPE', `invalid percent-encoding in ${label}`); } }
  const tr = norm.trim(); if ((uri && (rawRef.includes('\\') || norm.includes('\\'))) || norm.includes('\0') || /^\\\\|^\/\//.test(rawRef) || /^[a-zA-Z]:/.test(rawRef) || SCHEME_RE.test(rawRef) || SCHEME_RE.test(norm) || SCHEME_RE.test(tr) || path.isAbsolute(rawRef) || path.isAbsolute(norm) || norm.startsWith('/') || norm.startsWith('\\') || tr.startsWith('/') || norm.split(/[\\/]+/).includes('..') || tr.split(/[\\/]+/).includes('..')) throw new BvhGateError('PATH_ESCAPE', `unsafe ${label}`);
  if (!uri) norm = rawRef.replace(/\\/g, '/');
  for (const rel of (!uri && process.platform !== 'win32' && rawRef !== norm) ? [norm, rawRef] : [norm]) {
    const resolved = path.resolve(baseDir, rel); if (!isInsideRoot(resolved, realBound)) throw new BvhGateError('PATH_ESCAPE', `${label} escapes boundary`);
    let lstat = null; try { lstat = fs.lstatSync(resolved); } catch (e) { if (e?.code !== 'ENOENT') throw new BvhGateError('INVALID_INPUT', `${label} unreadable`); }
    if (!lstat) { if (!isInsideRoot(realAncestor(path.dirname(resolved)), realBound)) throw new BvhGateError('PATH_ESCAPE', `${label} parent escapes boundary`); continue; }
    let real; try { real = fs.realpathSync(resolved); } catch { throw new BvhGateError('PATH_ESCAPE', `${label} dangling symlink`); }
    if (!isInsideRoot(real, realBound) || (strictRoot && (lstat.nlink > 1 || fs.lstatSync(real).nlink > 1))) throw new BvhGateError('PATH_ESCAPE', `${label} symlink or hardlink escapes boundary`);
    if (!fs.statSync(real).isFile()) throw new BvhGateError('INVALID_INPUT', `${label} is not a regular file`); else rt = rt ?? real;
  }
  return rt;
}
function validateExternalAssets(safeInput, allowedRoot) {
  const ext = path.extname(safeInput).toLowerCase(); if (ext !== '.gltf' && ext !== '.glb' && ext !== '.obj') return;
  const realBase = fs.realpathSync(path.dirname(safeInput)), realBound = allowedRoot != null ? fs.realpathSync(path.resolve(allowedRoot)) : realBase, strictRoot = allowedRoot != null;
  if (ext === '.obj') {
    const readLines = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\\(?:\r\n|\r|\n)/g, ' ').split(/\r\n|\r|\n/), stripOpts = raw => { let s = raw, m; while ((m = MTL_OPT_RE.exec(s))) s = s.slice(m[0].length); return s.trim(); }, queue = [], visited = new Set();
    for (const line of readLines(safeInput)) { const t = line.trim(), m = t && !t.startsWith('#') ? /^mtllib\s+(.+)$/i.exec(t) : null; if (!m) continue; const rest = m[1].trim(), stripped = rest.split('#', 1)[0].trim(); for (const c of new Set([rest, ...(stripped ? [stripped, ...stripped.split(/\s+/)] : [])])) { const rt = checkContainedRef(c, realBase, realBound, strictRoot, 'OBJ mtllib'); if (rt && !visited.has(rt)) { if (visited.size >= MAX_MTL_FILES) throw new BvhGateError('INVALID_INPUT', 'too many MTL files'); visited.add(rt); queue.push(rt); } } }
    while (queue.length) { const mtlPath = queue.shift(), mtlDir = fs.realpathSync(path.dirname(mtlPath)); if (fs.statSync(mtlPath).size > MAX_META_BYTES) throw new BvhGateError('INVALID_INPUT', 'MTL file exceeds size limit'); for (const line of readLines(mtlPath)) { const t = line.trim(), m = t && !t.startsWith('#') ? /^(\S+)\s+(.+)$/.exec(t) : null; if (!m || !MTL_TEX_RE.test(m[1])) continue; const rawArg = m[2].trim(), full = stripOpts(rawArg), cands = new Set([full, stripOpts(rawArg.split('#', 1)[0].trim())].filter(Boolean)); if (full.startsWith('-')) for (const tok of full.split(/\s+/)) if (tok && !tok.startsWith('-')) cands.add(tok); for (const ref of cands) checkContainedRef(ref, mtlDir, realBound, strictRoot, `MTL ${m[1]}`); } }
    return;
  }
  let doc, fd = null;
  try {
    if (ext === '.glb') {
      fd = fs.openSync(safeInput, 'r'); const size = fs.fstatSync(fd).size, hdr = Buffer.alloc(20); if (size < 20 || fs.readSync(fd, hdr, 0, 20, 0) !== 20) throw new BvhGateError('INVALID_INPUT', 'truncated GLB header');
      const [magic, ver, total, cLen, cType] = [0, 4, 8, 12, 16].map(o => hdr.readUInt32LE(o)); if (magic !== 0x46546c67 || ver !== 2 || total < 20 || total !== size || cType !== 0x4e4f534a || cLen === 0 || cLen > total - 20 || cLen > MAX_META_BYTES) throw new BvhGateError('INVALID_INPUT', 'invalid GLB header or JSON chunk');
      const buf = Buffer.alloc(cLen); if (fs.readSync(fd, buf, 0, cLen, 20) !== cLen) throw new BvhGateError('INVALID_INPUT', 'truncated GLB JSON chunk'); else doc = JSON.parse(buf.toString('utf8'));
    } else doc = JSON.parse(fs.readFileSync(safeInput, 'utf8'));
  } catch (e) { if (e instanceof BvhGateError) throw e; throw new BvhGateError('INVALID_INPUT', `invalid glTF JSON: ${e.message}`); } finally { if (fd !== null) fs.closeSync(fd); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new BvhGateError('INVALID_INPUT', 'glTF root must be an object');
  for (const kind of ['buffers', 'images']) {
    const list = doc[kind]; if (list === undefined) continue; if (!Array.isArray(list)) throw new BvhGateError('INVALID_INPUT', `glTF ${kind} must be an array`);
    for (const item of list) { if (!item || typeof item !== 'object' || Array.isArray(item)) throw new BvhGateError('INVALID_INPUT', `invalid glTF ${kind} entry`); if (item.uri === undefined) continue; if (typeof item.uri !== 'string' || !item.uri.length) throw new BvhGateError('INVALID_INPUT', `invalid glTF ${kind} uri`); if (/^data:/i.test(item.uri)) { if (item.uri.includes('\0')) throw new BvhGateError('PATH_ESCAPE', `NUL in glTF ${kind} data uri`); } else checkContainedRef(item.uri, realBase, realBound, strictRoot, `glTF ${kind} external uri`, true); }
  }
}
export function validateBvhReport(report, options = {}) {
  const maxIntersections = options.maxIntersections === undefined ? DEFAULT_BVH_OPTIONS.maxIntersections : options.maxIntersections, allowSingle = Boolean(options.allowSingleObject ?? DEFAULT_BVH_OPTIONS.allowSingleObject);
  if (!isNonNegInt(maxIntersections)) return failResult('INVALID_OPTION', 'maxIntersections must be a finite non-negative integer', report);
  if (!report || typeof report !== 'object' || Array.isArray(report) || report.schema_version !== BVH_GATE_SCHEMA_VERSION || typeof report.ok !== 'boolean') return failResult('CORRUPT_REPORT', 'invalid report envelope', report);
  if (report.ok && report.code !== 'OK') return failResult('CORRUPT_REPORT', 'contradictory ok=true code', report);
  if (!report.ok && report.code !== 'INTERPENETRATION_DETECTED') return failResult(report.code === 'OK' ? 'CORRUPT_REPORT' : (FAIL_CODES.has(report.code) || report.code === 'PATH_ESCAPE') ? report.code : 'BLENDER_FAILED', report.message || report.code || 'failed', report);
  if (!['frame_count', 'object_count', 'checked_pairs', 'ignored_pairs_matched', 'total_intersections'].every(k => isNonNegInt(report[k])) || !Number.isSafeInteger(report.worst_frame) || !Array.isArray(report.frames) || !Array.isArray(report.pairs)) return failResult('CORRUPT_REPORT', 'missing or invalid report fields', report);
  if (report.frame_count < 1 || report.object_count === 0) return failResult('EMPTY_SCENE', 'report has zero frames or zero mesh objects', report);
  if (report.object_count < 2 && !allowSingle) return failResult('INSUFFICIENT_OBJECTS', 'requires >=2 mesh objects', report);
  if (report.frames.length !== report.frame_count || (!report.checked_pairs && !report.ignored_pairs_matched && !allowSingle)) return failResult('CORRUPT_REPORT', 'frame_count or checked_pairs invalid', report);
  let fSum = 0, pSum = 0;
  for (const f of report.frames) { if (!f || !Number.isSafeInteger(f.frame) || !['object_count', 'checked_pairs', 'ignored_pairs_matched', 'intersections'].every(k => isNonNegInt(f[k]))) return failResult('CORRUPT_REPORT', 'invalid frame entry', report); fSum += f.intersections; }
  for (const p of report.pairs) { if (!p || typeof p.a !== 'string' || !p.a || typeof p.b !== 'string' || !p.b || !Number.isSafeInteger(p.frame) || !isNonNegInt(p.intersections)) return failResult('CORRUPT_REPORT', 'invalid pair entry', report); pSum += p.intersections; }
  if (fSum !== report.total_intersections || pSum !== report.total_intersections) return failResult('CORRUPT_REPORT', 'intersections total mismatch', report);
  if (report.total_intersections > 0 && (!report.worst_pair || typeof report.worst_pair.a !== 'string' || typeof report.worst_pair.b !== 'string' || !isNonNegInt(report.worst_pair.intersections) || !report.worst_pair.intersections)) return failResult('CORRUPT_REPORT', 'invalid worst_pair', report);
  if (report.total_intersections > maxIntersections) return failResult('INTERPENETRATION_DETECTED', `interpenetration: ${report.total_intersections} > ${maxIntersections}`, report);
  if (!report.ok) return failResult('CORRUPT_REPORT', 'contradictory ok=false report', report);
  return { ok: true, code: 'OK', message: 'No interpenetration detected', exitCode: 0, report };
}
export function detectBlenderBinary(options = {}) {
  const binary = options.blenderBin ?? 'blender';
  if (typeof binary !== 'string' || !binary.trim() || binary.includes('\0')) return { available: false, binary: String(binary ?? ''), version: null, error: 'INVALID_BINARY' };
  const r = runBoundedSync(binary, ['--version'], { timeout: 5000, runCmd: options.runCommand ?? null });
  if (r.error || r.status !== 0) return { available: false, binary, version: null, error: r.error?.code || `EXIT_${r.status}` };
  return { available: true, binary, version: /Blender\s+([0-9]+(?:\.[0-9]+)*)/i.exec(r.stdout || '')?.[1] ?? 'unknown' };
}
function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath), tmp = path.join(dir, `.bvh-gate-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try { fs.mkdirSync(dir, { recursive: true }); fd = fs.openSync(tmp, 'wx'); fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, filePath); }
  catch (err) { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } throw err; }
}
function assertReportNotInput(reportPath, inputPath) {
  const inStat = fs.statSync(inputPath), inReal = fs.realpathSync(inputPath), pDir = path.dirname(reportPath);
  if (normPath(path.resolve(reportPath)) === normPath(path.resolve(inputPath)) || (fs.existsSync(pDir) && normPath(path.join(fs.realpathSync(pDir), path.basename(reportPath))) === normPath(inReal))) throw new BvhGateError('INVALID_OPTION', 'reportPath must not alias inputPath');
  let st = null;
  try { st = fs.lstatSync(reportPath); } catch (e) { if (e?.code !== 'ENOENT') throw new BvhGateError('INVALID_INPUT', `reportPath unreadable: ${e?.code || e?.message}`); }
  if (st) {
    let rReal = null, rStat = st; try { rReal = fs.realpathSync(reportPath); rStat = fs.statSync(reportPath); } catch { /* ignore dangling */ }
    if ((rReal && normPath(rReal) === normPath(inReal)) || (rStat.ino && inStat.ino && rStat.dev === inStat.dev && rStat.ino === inStat.ino)) throw new BvhGateError('INVALID_OPTION', 'reportPath references inputPath');
  }
}
export function runBvhInterpenetrationGate(inputPath, options = {}) {
  let safeReportPath = null, tmpDir = null;
  try {
    const maxIntersections = options.maxIntersections ?? DEFAULT_BVH_OPTIONS.maxIntersections, epsilon = options.epsilon ?? DEFAULT_BVH_OPTIONS.epsilon, timeoutMs = options.timeoutMs ?? DEFAULT_BVH_OPTIONS.timeoutMs, maxFrames = options.maxFrames ?? DEFAULT_BVH_OPTIONS.maxFrames, allowSingleObject = Boolean(options.allowSingleObject ?? DEFAULT_BVH_OPTIONS.allowSingleObject);
    if (!isNonNegInt(maxIntersections) || typeof epsilon !== 'number' || !Number.isFinite(epsilon) || epsilon < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > MAX_FRAMES) throw new BvhGateError('INVALID_INPUT', 'invalid numeric option');
    const ignorePairs = normalizeIgnorePairs(options.ignorePairs), framesSpec = validateFramesSpec(options.frames, maxFrames), safeInput = validateSafePath(inputPath, { label: 'inputPath', allowedExts: ALLOWED_INPUT_EXTS, allowedRoot: options.allowedRoot, mustExist: true });
    validateExternalAssets(safeInput, options.allowedRoot);
    if (options.reportPath != null) { safeReportPath = validateSafePath(options.reportPath, { label: 'reportPath', allowedRoot: options.allowedRoot, isOutput: true }); assertReportNotInput(safeReportPath, safeInput); fs.rmSync(safeReportPath, { force: true }); }
    for (const [arr, flag] of [[options.includeObjects, '--include-objects-json'], [options.excludeObjects, '--exclude-objects-json']]) if (arr != null && (!Array.isArray(arr) || !arr.every(s => typeof s === 'string' && s.trim() && !s.includes('\0')))) throw new BvhGateError('INVALID_INPUT', `invalid ${flag}`);
    if (options.includeObjects != null && options.includeObjects.length === 0) return failResult('EMPTY_SCENE', 'includeObjects whitelist is empty');
    const blenderBin = options.blenderBin ?? 'blender', runCmd = options.runCommand ?? null;
    if (typeof blenderBin !== 'string' || !blenderBin.trim() || blenderBin.includes('\0') || (runCmd !== null && typeof runCmd !== 'function')) throw new BvhGateError('INVALID_INPUT', 'invalid blenderBin or runCommand');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-bvh-gate-'));
    const tmpReport = path.join(tmpDir, 'report.json'), args = ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '3', '--python', SCRIPT_PATH, '--', '--input', safeInput, '--report', tmpReport, '--max-intersections', String(maxIntersections), '--max-frames', String(maxFrames), '--epsilon', String(epsilon), '--ignore-pairs', JSON.stringify(ignorePairs)];
    if (options.allowedRoot != null) args.push('--allowed-root', fs.realpathSync(path.resolve(options.allowedRoot)));
    if (framesSpec !== null) args.push('--frames', framesSpec);
    if (options.includeObjects != null) args.push('--include-objects-json', JSON.stringify(options.includeObjects));
    if (options.excludeObjects != null) args.push('--exclude-objects-json', JSON.stringify(options.excludeObjects));
    if (allowSingleObject) args.push('--allow-single-object');
    const res = runBoundedSync(blenderBin, args, { timeout: timeoutMs, runCmd });
    if (res.error) return failResult(res.error.code === 'ENOENT' ? 'BLENDER_UNAVAILABLE' : res.error.code === 'ETIMEDOUT' ? 'BLENDER_TIMEOUT' : 'BLENDER_FAILED', `Blender error: ${res.error.code || res.error.message}`);
    if (res.signal) return failResult('BLENDER_TIMEOUT', `Blender terminated by signal ${res.signal}`);
    if (!fs.existsSync(tmpReport)) return failResult(res.status === 0 ? 'CORRUPT_REPORT' : 'BLENDER_FAILED', `Blender exited ${res.status} without report`);
    let parsed; try { parsed = JSON.parse(fs.readFileSync(tmpReport, 'utf8')); } catch (err) { return failResult('CORRUPT_REPORT', `Failed to parse report JSON: ${err.message}`); }
    const verdict = validateBvhReport(parsed, { maxIntersections, allowSingleObject });
    if (!verdict.ok) { if (safeReportPath && FAIL_CODES.has(verdict.code) && verdict.report) writeAtomic(safeReportPath, JSON.stringify({ ...verdict.report, ok: false, code: verdict.code })); return verdict; }
    if (res.status !== 0) return failResult(res.status === 4 ? 'INTERPENETRATION_DETECTED' : 'BLENDER_FAILED', `Blender exited ${res.status} despite valid report`, verdict.report);
    if (safeReportPath) writeAtomic(safeReportPath, JSON.stringify(verdict.report));
    return verdict;
  } catch (err) { return err instanceof BvhGateError ? failResult(err.code, err.message) : failResult('BLENDER_FAILED', String(err?.message || err)); }
  finally { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); }
}
const CLI_FLAGS = { '--report': ['reportPath', v => v], '--frames': ['frames', v => v], '--blender-bin': ['blenderBin', v => v], '--allowed-root': ['allowedRoot', v => v], '--max-intersections': ['maxIntersections', Number], '--epsilon': ['epsilon', Number], '--timeout-ms': ['timeoutMs', Number], '--max-frames': ['maxFrames', Number], '--include-objects': ['includeObjects', v => v.split(',').map(s => s.trim()).filter(Boolean)], '--exclude-objects': ['excludeObjects', v => v.split(',').map(s => s.trim()).filter(Boolean)] };
function main(argv) {
  const args = argv.slice(2), opts = {}, bad = msg => { process.stdout.write(`${JSON.stringify(failResult('INVALID_INPUT', msg))}\n`); return 2; }, JSON_FLAGS = { '--ignore-pairs': 'ignorePairs', '--include-objects-json': 'includeObjects', '--exclude-objects-json': 'excludeObjects' };
  if (args.includes('--help') || args.includes('-h') || !args.length) { process.stdout.write('Usage: node packages/aesthetic-gates/bvh-gate.mjs --input <file> [--report <json>] [--frames <spec>] [--ignore-pairs <json>] [--max-intersections <n>] [--epsilon <f>] [--blender-bin <path>] [--allowed-root <dir>] [--allow-single-object]\n'); return args.length ? 0 : 2; }
  let input = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--allow-single-object') opts.allowSingleObject = true;
    else if (a === '--input' && i + 1 < args.length) input = args[++i];
    else if (JSON_FLAGS[a] && i + 1 < args.length) { try { opts[JSON_FLAGS[a]] = JSON.parse(args[++i]); } catch { return bad(`invalid ${a} JSON`); } }
    else if (CLI_FLAGS[a] && i + 1 < args.length) { const [k, fn] = CLI_FLAGS[a]; opts[k] = fn(args[++i]); }
    else if (!a.startsWith('-') && !input) input = a;
    else return bad(`invalid or unexpected argument: ${a}`);
  }
  const result = runBvhInterpenetrationGate(input, opts); process.stdout.write(`${JSON.stringify(result)}\n`); return result.exitCode;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv);
