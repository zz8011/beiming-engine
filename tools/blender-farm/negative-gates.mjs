// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 7 类 Fail-Closed 负样本校验门禁（纯 Node，零外部依赖，句柄安全与 symlink 防逃逸）。
import fs from 'node:fs';
import path from 'node:path';
import { which } from '../env/lib/proc.mjs';

export const NEGATIVE_GATE_CLASSES = Object.freeze(['missing_artifact_or_frame', 'all_tests_skipped_or_zero_samples', 'missing_runtime_or_gpu', 'stale_residue', 'reference_only_missing_must_pass', 'corrupt_or_illegal_exr', 'mid_run_nonzero_exit']);
const EXR_MAGIC = Buffer.from([0x76, 0x2f, 0x31, 0x01]), EXR_CODECS = Object.freeze({ 0: 'NONE', 1: 'RLE', 2: 'ZIPS', 3: 'ZIP', 4: 'PIZ', 5: 'PXR24', 6: 'B44', 7: 'B44A', 8: 'DWAA', 9: 'DWAB', 10: 'HTJ2K256', 11: 'HTJ2K32' });
const LOSSLESS = new Set(['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ', 'HTJ2K256', 'HTJ2K32']), LOSSY = new Set(['PXR24', 'B44', 'B44A', 'DWAA', 'DWAB']), KNOWN_CODECS = new Set(Object.values(EXR_CODECS)), LINES_PER_CHUNK = { NONE: 1, RLE: 1, ZIPS: 1, ZIP: 16, PXR24: 16, PIZ: 32, B44: 32, B44A: 32, DWAA: 32, HTJ2K32: 128, DWAB: 256, HTJ2K256: 256 };
const INVALID_BACKENDS = new Set(['', 'NONE', 'NULL', 'N/A', 'UNKNOWN', 'UNDEFINED', 'DISABLED']), REF_MIX_RE = /(?:reference|reference_only|aesthetic|vlm|critic|dream_critic|beauty|subjective|blind_score|totalscore|combinedscore)/i;
const METRIC_OPS = { '>=': (a, t) => a >= t, '<=': (a, t) => a <= t, '>': (a, t) => a > t, '<': (a, t) => a < t };
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v), fail = (gate, message, details = {}, exitCode = 4) => ({ ok: false, gate, code: `gate.${gate}`, exitCode, message, details }), pass = (gate, details = {}) => ({ ok: true, gate, code: null, exitCode: 0, message: 'OK', details });
const normCase = p => (process.platform === 'win32' ? p.toLowerCase() : p), isOutside = (r, p) => { const rel = path.relative(normCase(r), normCase(p)); return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel); };

/** 逐段 lstat 路径规范化与 symlink 防逃逸（拦截悬空/越界中间父软链及目标软链，兼容 Windows 大小写）。 */
export function resolveWithinRoot(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || !rootDir || typeof targetPath !== 'string' || !targetPath) return { ok: false, path: String(targetPath ?? ''), reason: 'invalid-path' };
  if (!fs.existsSync(rootDir)) return { ok: false, path: targetPath, reason: 'missing-root' };
  try {
    const rootReal = fs.realpathSync(path.resolve(rootDir)), candidate = path.resolve(rootReal, targetPath);
    if (isOutside(rootReal, candidate)) return { ok: false, path: candidate, reason: 'outside-root' };
    const relLex = path.relative(rootReal, candidate), parts = relLex ? relLex.split(path.sep).filter(Boolean) : [];
    let cur = rootReal;
    for (const seg of parts) { cur = path.join(cur, seg); const lst = fs.lstatSync(cur, { throwIfNoEntry: false }); if (!lst) break; if (lst.isSymbolicLink()) { if (!fs.existsSync(cur)) return { ok: false, path: cur, reason: 'dangling-symlink' }; const realSeg = fs.realpathSync(cur); if (isOutside(rootReal, realSeg)) return { ok: false, path: realSeg, reason: 'symlink-escape' }; cur = realSeg; } }
    const actual = fs.existsSync(candidate) ? fs.realpathSync(candidate) : candidate;
    return isOutside(rootReal, actual) ? { ok: false, path: actual, reason: 'symlink-escape' } : { ok: true, path: actual, rootReal };
  } catch { return { ok: false, path: targetPath, reason: 'resolve-error' }; }
}
/** 同层前缀分组匹配（对齐 stream_pipeline.py，支持裸 R/G/B 与 Blender 多层如 ViewLayer.Combined.R，禁跨层拼凑）。 */
function missingChannels(channels, requiredChannels) {
  if (!Array.isArray(requiredChannels)) return ['invalid_required_channels']; if (!requiredChannels.length) return [];
  const groups = new Map(), rank = k => (k === '' ? 0 : (k === 'Combined' || k.endsWith('.Combined') ? 1 : 2));
  for (const ch of channels) if (typeof ch === 'string') for (const r of requiredChannels) { if (typeof r !== 'string' || !r) continue; const p = ch === r ? '' : (ch.endsWith(`.${r}`) ? ch.slice(0, -(r.length + 1)) : null); if (p !== null) { let s = groups.get(p); if (!s) groups.set(p, s = new Set()); s.add(r); } }
  let best = [...requiredChannels];
  for (const p of [...groups.keys()].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) { const set = groups.get(p), miss = requiredChannels.filter(r => !set.has(r)); if (!miss.length) return []; if (miss.length < best.length) best = miss; }
  return best;
}
export function checkMissingArtifactOrFrame(opts = {}) {
  const gate = 'missing_artifact_or_frame'; if (!isObj(opts)) return fail(gate, '参数必须是对象');
  let { rootDir, expectedFrom = 0, expectedTo = 0, frames = [], mp4Path } = opts;
  if (!Number.isSafeInteger(expectedFrom) || !Number.isSafeInteger(expectedTo) || expectedTo <= expectedFrom) return fail(gate, `非法帧区间 [${expectedFrom}, ${expectedTo})`);
  if (!Array.isArray(frames)) return fail(gate, 'invalid_frame_record：frames 必须是数组', { reason: 'invalid_frame_record' });
  const present = new Set(), duplicates = [], invalid = [], outOfRange = [], missing = [];
  for (const f of frames) { if (!Number.isSafeInteger(f)) invalid.push(f); else if (f < expectedFrom || f >= expectedTo) outOfRange.push(f); else if (present.has(f)) duplicates.push(f); else present.add(f); }
  if (invalid.length) return fail(gate, `invalid_frame_record：发现 ${invalid.length} 条非整数帧记录`, { reason: 'invalid_frame_record', invalid: invalid.slice(0, 20) });
  if (outOfRange.length) return fail(gate, `out_of_range_frame_record：发现 ${outOfRange.length} 条越界帧（区间 [${expectedFrom}, ${expectedTo})）`, { reason: 'out_of_range_frame_record', outOfRange: outOfRange.slice(0, 20) });
  if (duplicates.length) return fail(gate, `duplicate_frame_record：发现 ${duplicates.length} 条重复帧（首帧 ${duplicates[0]}）`, { reason: 'duplicate_frame_record', duplicates: duplicates.slice(0, 20) });
  for (let f = expectedFrom; f < expectedTo; f++) if (!present.has(f)) missing.push(f);
  if (missing.length) return fail(gate, `缺帧 ${missing.length} 帧（首帧 ${missing[0]}）`, { missing });
  if (typeof mp4Path !== 'string' || !mp4Path) return fail(gate, '缺少最终 MP4 路径');
  if (rootDir !== undefined && rootDir !== null && rootDir !== '') { const safe = resolveWithinRoot(rootDir, mp4Path); if (!safe.ok) return fail(gate, '最终 MP4 路径逃逸出受控根目录'); mp4Path = safe.path; }
  let fd = null;
  try { fd = fs.openSync(mp4Path, 'r'); const stat = fs.fstatSync(fd); return stat.isFile() && stat.size > 0 ? pass(gate, { frameCount: expectedTo - expectedFrom, mp4Bytes: stat.size }) : fail(gate, '最终 MP4 为空或非普通文件'); }
  catch (err) { return fail(gate, err.code === 'ENOENT' ? `最终 MP4 不存在：${path.basename(mp4Path)}` : `最终 MP4 不可读：${err.code ?? err.message}`, { reason: err.code === 'ENOENT' ? 'missing_mp4' : 'unreadable_mp4', code: err.code ?? null }); } finally { if (fd !== null) fs.closeSync(fd); }
}
export function checkZeroSamplesOrAllSkipped(opts = {}) {
  const gate = 'all_tests_skipped_or_zero_samples'; if (!isObj(opts)) return fail(gate, '参数必须是对象', { reason: 'invalid_sample_counter' });
  const { totalSamples = 0, passed = 0, skipped = 0, failed = 0 } = opts, counters = { totalSamples, passed, skipped, failed };
  if ([totalSamples, passed, skipped, failed].some(n => !Number.isSafeInteger(n) || n < 0)) return fail(gate, '样本计数器必须为非负安全整数', { reason: 'invalid_sample_counter', ...counters });
  if (totalSamples <= 0) return fail(gate, `样本分母为 0（totalSamples=${totalSamples}）`, { totalSamples });
  if (passed + skipped + failed !== totalSamples) return fail(gate, `样本计数器不守恒（${passed}+${skipped}+${failed}!=${totalSamples}）`, { reason: 'inconsistent_sample_counters', ...counters });
  if (failed > 0) return fail(gate, `存在失败样本（failed=${failed}）`, counters);
  return passed > 0 && skipped < totalSamples ? pass(gate, { totalSamples, passed, skipped }) : fail(gate, `全部跳过或零通过（passed=${passed}, skipped=${skipped}/${totalSamples}）`, { totalSamples, passed, skipped });
}
export function checkMissingRuntimeOrGpu(opts = {}) {
  const gate = 'missing_runtime_or_gpu'; if (!isObj(opts)) return fail(gate, '参数必须是对象', {}, 3);
  const { requiredTools = ['blender', 'ffmpeg', 'oiiotool'], probeTool = name => Boolean(which(name)), backends = [] } = opts;
  if (!Array.isArray(requiredTools) || !requiredTools.length || requiredTools.some(t => typeof t !== 'string' || !t.trim()) || typeof probeTool !== 'function') return fail(gate, '运行时工具列表或探针函数非法', {}, 3);
  const missingTools = requiredTools.filter(t => !probeTool(t)); if (missingTools.length) return fail(gate, `缺少运行时工具：${missingTools.join(', ')}`, { missingTools }, 3);
  const valid = (Array.isArray(backends) ? backends : []).map(b => (typeof b === 'string' ? b.trim().toUpperCase() : '')).filter(b => !INVALID_BACKENDS.has(b));
  return valid.length ? pass(gate, { requiredTools, backends: valid }) : fail(gate, '无可用渲染/GPU 后端', { backends }, 3);
}
export function checkStaleResidue(opts = {}) {
  const gate = 'stale_residue'; if (!isObj(opts)) return fail(gate, '参数必须是对象');
  const { dir, expectedRunId, expectedFingerprint, extensions = ['.exr', '.mp4', '.ckpt', '.state', '.json', '.lock', '.tmp'] } = opts;
  if (typeof dir !== 'string' || !dir || typeof expectedRunId !== 'string' || !expectedRunId.trim()) return fail(gate, '缺少 dir 或 expectedRunId');
  if (expectedFingerprint !== undefined && (typeof expectedFingerprint !== 'string' || !expectedFingerprint.trim())) return fail(gate, 'expectedFingerprint 须为非空字符串');
  if (!Array.isArray(extensions) || !extensions.length || extensions.some(e => typeof e !== 'string' || !e.trim())) return fail(gate, 'extensions 必须是非空字符串数组');
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return fail(gate, '产物目录不存在或非目录', { reason: 'unreadable_artifact_dir' });
    const rootReal = fs.realpathSync(path.resolve(dir)), extSet = new Set(extensions.map(e => e.toLowerCase())), stale = [], esc = expectedRunId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const idOk = new RegExp(`^(?:(?:checkpoint|ckpt|state|manifest|frame|render|denoise|encode)[_.-])?${esc}(?:$|\\.|[_-](?:f?\\d+|frame\\d+|final|out|render|denoise|denoised|encode|encoded|preview|seam|manifest|checkpoint|ckpt|state|lock|ml_[a-z0-9_]+)(?:$|\\.))`, 'i');
    const fpRe = expectedFingerprint ? new RegExp(`(?:^|[^A-Za-z0-9])${expectedFingerprint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z0-9])`) : null, isTracked = name => extSet.has(path.extname(name).toLowerCase()) || /^(?:checkpoint|state)(?:$|[._-])/i.test(name);
    const walk = cur => { for (const e of fs.readdirSync(cur, { withFileTypes: true })) { const safe = resolveWithinRoot(rootReal, path.join(cur, e.name)); if (!safe.ok) { stale.push(`escape:${e.name}`); continue; } if (!e.isSymbolicLink() && e.isDirectory()) walk(safe.path); else if (isTracked(e.name)) { let ok = idOk.test(e.name); if (ok && fpRe) ok = fpRe.test(e.name) || (/\.(?:json|state|ckpt|lock)$/i.test(e.name) && fs.readFileSync(safe.path, 'utf8').includes(expectedFingerprint)); if (!ok) stale.push(path.relative(rootReal, safe.path).replace(/\\/g, '/')); } } };
    walk(rootReal);
    return stale.length ? fail(gate, `检测到 ${stale.length} 个旧 run 残留文件`, { stale: stale.slice(0, 20), expectedRunId }) : pass(gate, { expectedRunId, staleCount: 0 });
  } catch (err) { return fail(gate, `产物目录不可读或扫描失败：${err.code ?? err.message}`, { reason: 'unreadable_artifact_dir', code: err.code ?? null }); }
}
export function checkMustPassPresent(rubric = {}) {
  const gate = 'reference_only_missing_must_pass'; if (!isObj(rubric) || !Array.isArray(rubric.mustPass) || !rubric.mustPass.length) return fail(gate, '缺少合法必过栏 mustPass 硬指标');
  if ('totalScore' in rubric || 'combinedScore' in rubric || rubric.mixReferenceIntoMustPass === true || 'totalScore' in rubric.mustPass || 'combinedScore' in rubric.mustPass) return fail(gate, '禁止将 reference/审美项混算 totalScore 或混入 mustPass', { reason: 'reference_mixed_into_must_pass' });
  const failedMetrics = [];
  for (const m of rubric.mustPass) {
    if (!isObj(m) || typeof m.metric !== 'string' || !m.metric.trim() || !Number.isFinite(m.threshold) || !Number.isFinite(m.actual)) return fail(gate, 'mustPass 存在缺少有效数值指标的项', { reason: 'invalid_must_pass_metric' });
    if (Object.keys(m).some(k => REF_MIX_RE.test(k)) || m.mixReferenceIntoMustPass === true || [m.metric, m.kind, m.lane, m.category, m.source].some(v => typeof v === 'string' && REF_MIX_RE.test(v))) return fail(gate, `mustPass 禁止混入 reference/审美/VLM 指标：${m.metric}`, { reason: 'reference_mixed_into_must_pass', metric: m.metric });
    if ('lane' in m && m.lane !== undefined && (typeof m.lane !== 'string' || m.lane.trim().toLowerCase() !== 'must_pass')) return fail(gate, `mustPass 指标 ${m.metric} lane 非法：${m.lane}`, { reason: 'invalid_must_pass_lane', metric: m.metric, lane: m.lane });
    const op = m.op ?? '>='; if (!Object.hasOwn(METRIC_OPS, op)) return fail(gate, `mustPass 指标 ${m.metric} 使用非法比较符 ${op}`, { reason: 'invalid_metric_op', metric: m.metric, op });
    if (!METRIC_OPS[op](m.actual, m.threshold)) failedMetrics.push({ metric: m.metric, op, actual: m.actual, threshold: m.threshold });
  }
  return failedMetrics.length ? fail(gate, `mustPass 未达标：${failedMetrics.map(f => `${f.metric}(${f.actual}${f.op}${f.threshold})`).join(', ')}`, { reason: 'must_pass_threshold_failed', failedMetrics }) : pass(gate, { mustPassCount: rubric.mustPass.length });
}
export function inspectExrBuffer(buf, opts = {}) {
  const o = isObj(opts) ? opts : {}, { requiredChannels = ['R', 'G', 'B'], forbidLossy = true } = o, fileSize = Number.isSafeInteger(o.fileSize) ? o.fileSize : (Buffer.isBuffer(buf) ? buf.length : 0), readChunkSize = typeof o.readChunkSize === 'function' ? o.readChunkSize : null;
  const cstr = p => { const e = buf.indexOf(0, p); return e < 0 ? null : { text: buf.subarray(p, e).toString('latin1'), next: e + 1 }; };
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !buf.subarray(0, 4).equals(EXR_MAGIC)) return { ok: false, reason: 'bad-magic-or-truncated' };
  const vf = buf.readUInt32LE(4);
  if ((vf & 0xff) !== 2 || ((vf & ~0xff) & ~0x1e00) !== 0 || ((vf & 0x200) && (vf & 0x1800))) return { ok: false, reason: 'invalid-exr-version-or-flags' };
  let pos = 8, width = null, height = null, codec = null, ended = false; const channels = [], seenAttrs = new Set();
  while (pos < buf.length) {
    const name = cstr(pos); if (!name) return { ok: false, reason: 'truncated-attr-name' }; pos = name.next;
    if (!name.text) { ended = true; break; }
    if (seenAttrs.has(name.text)) return { ok: false, reason: `duplicate-attr:${name.text}` }; seenAttrs.add(name.text);
    const type = cstr(pos); if (!type || type.next + 4 > buf.length) return { ok: false, reason: 'truncated-attr-header' }; pos = type.next;
    const size = buf.readInt32LE(pos); pos += 4;
    if (size < 0 || pos + size > buf.length) return { ok: false, reason: 'truncated-attr-payload' };
    const payload = buf.subarray(pos, pos + size); pos += size;
    if (name.text === 'dataWindow') { if (type.text !== 'box2i' || size !== 16) return { ok: false, reason: 'invalid-dataWindow' }; const [x0, y0, x1, y1] = [0, 4, 8, 12].map(o2 => payload.readInt32LE(o2)); if (x1 < x0 || y1 < y0) return { ok: false, reason: 'invalid-dataWindow-bounds' }; width = x1 - x0 + 1; height = y1 - y0 + 1; }
    else if (name.text === 'compression') { if (type.text !== 'compression' || size !== 1) return { ok: false, reason: 'invalid-compression' }; codec = EXR_CODECS[payload[0]] ?? `UNKNOWN_${payload[0]}`; }
    else if (name.text === 'channels' && type.text === 'chlist') { let chEnded = false; for (let c = 0; c < payload.length; ) { const e = payload.indexOf(0, c); if (e < 0) return { ok: false, reason: 'truncated-chlist' }; if (e === c) { chEnded = true; break; } if (e + 17 > payload.length) return { ok: false, reason: 'truncated-channel-entry' }; channels.push(payload.subarray(c, e).toString('utf8')); c = e + 17; } if (!chEnded) return { ok: false, reason: 'unterminated-chlist' }; }
  }
  if (!ended || pos >= buf.length || width === null || height === null) return { ok: false, reason: 'incomplete-header-or-empty-body' };
  if (!KNOWN_CODECS.has(codec)) return { ok: false, reason: `unsupported-codec:${codec}`, codec };
  if (forbidLossy && !LOSSLESS.has(codec)) return { ok: false, reason: `${LOSSY.has(codec) ? 'forbidden-lossy-codec' : 'unsupported-codec'}:${codec}`, codec };
  const missing = missingChannels(channels, requiredChannels); if (missing.length) return { ok: false, reason: `missing-channels:${missing.join(',')}`, codec, channels };
  const isTiled = Boolean(vf & 0x200), lpc = LINES_PER_CHUNK[codec] ?? 1, chunkCount = isTiled ? 1 : Math.ceil(height / lpc), chunkHdr = isTiled ? 20 : 8, tableEnd = pos + chunkCount * 8;
  if (tableEnd > buf.length || tableEnd >= fileSize) return { ok: false, reason: 'truncated-offset-table', codec };
  for (let i = 0; i < chunkCount; i++) { const offBig = buf.readBigUInt64LE(pos + i * 8); if (offBig < BigInt(tableEnd) || offBig + BigInt(chunkHdr) > BigInt(fileSize)) return { ok: false, reason: 'invalid-chunk-offset', codec }; const off = Number(offBig), ps = off + chunkHdr <= buf.length ? buf.readUInt32LE(off + chunkHdr - 4) : (readChunkSize ? readChunkSize(off + chunkHdr - 4) : null); if (!Number.isInteger(ps) || ps <= 0 || off + chunkHdr + ps > fileSize) return { ok: false, reason: 'truncated-chunk-payload', codec }; }
  return { ok: true, width, height, codec, channels };
}
export function checkCorruptOrIllegalExr(opts = {}) {
  const gate = 'corrupt_or_illegal_exr'; if (!isObj(opts) || typeof opts.filePath !== 'string' || !opts.filePath) return fail(gate, 'EXR 文件不存在');
  let target = opts.filePath;
  if (opts.rootDir !== undefined && opts.rootDir !== null && opts.rootDir !== '') { const safe = resolveWithinRoot(opts.rootDir, target); if (!safe.ok) return fail(gate, `EXR 路径逃逸出受控根目录（${safe.reason ?? 'escape'}）`, { reason: safe.reason ?? 'path-escape' }); target = safe.path; }
  if (!fs.existsSync(target)) return fail(gate, 'EXR 文件不存在');
  let fd = null;
  try { fd = fs.openSync(target, 'r'); const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.size < 16) return fail(gate, `EXR 文件过小或非普通文件：${stat.size}B`); const buf = Buffer.allocUnsafe(Math.min(stat.size, 1 << 20)), res = inspectExrBuffer(buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)), { requiredChannels: opts.requiredChannels ?? ['R', 'G', 'B'], fileSize: stat.size, readChunkSize: off => { const b = Buffer.allocUnsafe(4); return fs.readSync(fd, b, 0, 4, off) === 4 ? b.readUInt32LE(0) : null; } }); return res.ok ? pass(gate, res) : fail(gate, `EXR 校验失败：${res.reason}`, res); } catch (err) { return fail(gate, `EXR 读取失败：${err.code ?? err.message}`); } finally { if (fd !== null) fs.closeSync(fd); }
}
export function checkMidRunNonzeroExit(opts = {}) {
  const gate = 'mid_run_nonzero_exit'; if (!isObj(opts)) return fail(gate, '参数必须是对象', {}, 1);
  const { exitCode, signal = null, timedOut = false, stage = 'render' } = opts;
  if (timedOut) return fail(gate, `${stage} 子进程超时`, { stage, timedOut }, 124);
  if (signal) return fail(gate, `${stage} 子进程被信号 ${signal} 终止`, { stage, signal }, 1);
  return Number.isInteger(exitCode) && exitCode === 0 ? pass(gate, { stage, exitCode: 0 }) : fail(gate, `${stage} 子进程非 0 退出（exitCode=${exitCode}）`, { stage, exitCode }, 1);
}
export function evaluateNegativeGates(input = {}) {
  const src = isObj(input) ? input : {}, results = [checkMissingArtifactOrFrame(src.artifact), checkZeroSamplesOrAllSkipped(src.samples), checkMissingRuntimeOrGpu(src.runtime), checkStaleResidue(src.residue), checkMustPassPresent(src.rubric), checkCorruptOrIllegalExr(src.exr), checkMidRunNonzeroExit(src.process)], failed = results.filter(r => !r.ok).length;
  return { ok: failed === 0 && results.length === 7, denominator: results.length, passed: results.length - failed, failed, results, exitCode: failed === 0 ? 0 : 4 };
}
