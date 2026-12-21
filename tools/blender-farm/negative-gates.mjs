// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 7 类 Fail-Closed 负样本校验门禁（纯 Node，零外部依赖，句柄安全与 symlink 防逃逸）。
import fs from 'node:fs';
import path from 'node:path';
import { which } from '../env/lib/proc.mjs';

export const NEGATIVE_GATE_CLASSES = Object.freeze(['missing_artifact_or_frame', 'all_tests_skipped_or_zero_samples', 'missing_runtime_or_gpu', 'stale_residue', 'reference_only_missing_must_pass', 'corrupt_or_illegal_exr', 'mid_run_nonzero_exit']);
const EXR_MAGIC = Buffer.from([0x76, 0x2f, 0x31, 0x01]);
const EXR_CODECS = Object.freeze({ 0: 'NONE', 1: 'RLE', 2: 'ZIPS', 3: 'ZIP', 4: 'PIZ', 5: 'PXR24', 6: 'B44', 7: 'B44A', 8: 'DWAA', 9: 'DWAB', 10: 'HTJ2K256', 11: 'HTJ2K32' });
const LOSSLESS = new Set(['NONE', 'RLE', 'ZIPS', 'ZIP', 'PIZ', 'HTJ2K256', 'HTJ2K32']), LOSSY = new Set(['PXR24', 'B44', 'B44A', 'DWAA', 'DWAB']), KNOWN_CODECS = new Set(Object.values(EXR_CODECS));
const METRIC_OPS = { '>=': (a, t) => a >= t, '<=': (a, t) => a <= t, '>': (a, t) => a > t, '<': (a, t) => a < t };
const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const fail = (gate, message, details = {}, exitCode = 4) => ({ ok: false, gate, code: `gate.${gate}`, exitCode, message, details });
const pass = (gate, details = {}) => ({ ok: true, gate, code: null, exitCode: 0, message: 'OK', details });

/** 路径规范化与 symlink 防逃逸（兼容 Windows 大小写路径，拦截悬空软链与逃逸父软链）。 */
export function resolveWithinRoot(rootDir, targetPath) {
  if (typeof rootDir !== 'string' || !rootDir || typeof targetPath !== 'string' || !targetPath) return { ok: false, path: String(targetPath ?? ''), reason: 'invalid-path' };
  if (!fs.existsSync(rootDir)) return { ok: false, path: targetPath, reason: 'missing-root' };
  try {
    const rootReal = fs.realpathSync(path.resolve(rootDir)), candidate = path.resolve(rootReal, targetPath);
    let actual;
    if (fs.existsSync(candidate)) actual = fs.realpathSync(candidate);
    else if (fs.lstatSync(candidate, { throwIfNoEntry: false })?.isSymbolicLink()) return { ok: false, path: candidate, reason: 'dangling-symlink' };
    else { let cur = candidate; const tail = []; while (!fs.existsSync(cur)) { const p = path.dirname(cur); if (p === cur) break; tail.unshift(path.basename(cur)); cur = p; } actual = fs.existsSync(cur) ? path.join(fs.realpathSync(cur), ...tail) : candidate; }
    const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p), rel = path.relative(norm(rootReal), norm(actual));
    return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? { ok: false, path: actual } : { ok: true, path: actual, rootReal };
  } catch { return { ok: false, path: targetPath, reason: 'resolve-error' }; }
}
/** 同层前缀分组匹配（对齐 stream_pipeline.py，支持裸 R/G/B 与 Blender 多层如 ViewLayer.Combined.R，禁跨层拼凑）。 */
function missingChannels(channels, requiredChannels) {
  if (!Array.isArray(requiredChannels)) return ['invalid_required_channels'];
  if (!requiredChannels.length) return [];
  const groups = new Map(), rank = k => (k === '' ? 0 : (k === 'Combined' || k.endsWith('.Combined') ? 1 : 2));
  for (const ch of channels) if (typeof ch === 'string') for (const r of requiredChannels) {
    if (typeof r !== 'string' || !r) continue;
    const prefix = ch === r ? '' : (ch.endsWith(`.${r}`) ? ch.slice(0, -(r.length + 1)) : null);
    if (prefix !== null) { let s = groups.get(prefix); if (!s) groups.set(prefix, s = new Set()); s.add(r); }
  }
  let best = [...requiredChannels];
  for (const p of [...groups.keys()].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))) {
    const set = groups.get(p), miss = requiredChannels.filter(r => !set.has(r));
    if (!miss.length) return [];
    if (miss.length < best.length) best = miss;
  }
  return best;
}
export function checkMissingArtifactOrFrame(opts = {}) {
  const gate = 'missing_artifact_or_frame';
  if (!isObj(opts)) return fail(gate, '参数必须是对象');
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
  let stat;
  try { stat = fs.statSync(mp4Path, { throwIfNoEntry: false }); } catch (err) { return fail(gate, `最终 MP4 状态读取失败：${err.code ?? err.message}`); }
  return !stat ? fail(gate, `最终 MP4 不存在：${path.basename(mp4Path)}`) : (stat.isFile() && stat.size > 0 ? pass(gate, { frameCount: expectedTo - expectedFrom, mp4Bytes: stat.size }) : fail(gate, '最终 MP4 为空或非普通文件'));
}
export function checkZeroSamplesOrAllSkipped(opts = {}) {
  const gate = 'all_tests_skipped_or_zero_samples';
  if (!isObj(opts)) return fail(gate, '参数必须是对象', { reason: 'invalid_sample_counter' });
  const { totalSamples = 0, passed = 0, skipped = 0, failed = 0 } = opts, counters = { totalSamples, passed, skipped, failed };
  if ([totalSamples, passed, skipped, failed].some(n => !Number.isSafeInteger(n) || n < 0)) return fail(gate, '样本计数器必须为非负安全整数', { reason: 'invalid_sample_counter', ...counters });
  if (totalSamples <= 0) return fail(gate, `样本分母为 0（totalSamples=${totalSamples}）`, { totalSamples });
  if (passed + skipped + failed !== totalSamples) return fail(gate, `样本计数器不守恒（${passed}+${skipped}+${failed}!=${totalSamples}）`, { reason: 'inconsistent_sample_counters', ...counters });
  if (failed > 0) return fail(gate, `存在失败样本（failed=${failed}）`, counters);
  return passed > 0 && skipped < totalSamples ? pass(gate, { totalSamples, passed, skipped }) : fail(gate, `全部跳过或零通过（passed=${passed}, skipped=${skipped}/${totalSamples}）`, { totalSamples, passed, skipped });
}
export function checkMissingRuntimeOrGpu(opts = {}) {
  const gate = 'missing_runtime_or_gpu';
  if (!isObj(opts)) return fail(gate, '参数必须是对象', {}, 3);
  const { requiredTools = ['blender', 'ffmpeg', 'oiiotool'], probeTool = name => Boolean(which(name)), backends = [] } = opts;
  if (!Array.isArray(requiredTools) || !requiredTools.length || requiredTools.some(t => typeof t !== 'string' || !t.trim()) || typeof probeTool !== 'function') return fail(gate, '运行时工具列表或探针函数非法', {}, 3);
  const missingTools = requiredTools.filter(t => !probeTool(t));
  if (missingTools.length) return fail(gate, `缺少运行时工具：${missingTools.join(', ')}`, { missingTools }, 3);
  const valid = (Array.isArray(backends) ? backends : []).filter(b => typeof b === 'string' && b.trim() && b.toUpperCase() !== 'NONE');
  return valid.length ? pass(gate, { requiredTools, backends: valid }) : fail(gate, '无可用渲染/GPU 后端', { backends }, 3);
}
export function checkStaleResidue(opts = {}) {
  const gate = 'stale_residue';
  if (!isObj(opts)) return fail(gate, '参数必须是对象');
  const { dir, expectedRunId, extensions = ['.exr', '.mp4'] } = opts;
  if (typeof dir !== 'string' || !dir || typeof expectedRunId !== 'string' || !expectedRunId.trim()) return fail(gate, '缺少 dir 或 expectedRunId');
  if (!Array.isArray(extensions) || !extensions.length || extensions.some(e => typeof e !== 'string' || !e.trim())) return fail(gate, 'extensions 必须是非空字符串数组');
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return fail(gate, '产物目录不存在或非目录');
    const rootReal = fs.realpathSync(path.resolve(dir)), extSet = new Set(extensions.map(e => e.toLowerCase())), stale = [];
    const runIdRe = new RegExp(`(?:^|[^A-Za-z0-9])${expectedRunId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^A-Za-z0-9])`);
    const walk = cur => { for (const e of fs.readdirSync(cur, { withFileTypes: true })) { const safe = resolveWithinRoot(rootReal, path.join(cur, e.name)); if (!safe.ok) { stale.push(`escape:${e.name}`); continue; } if (!e.isSymbolicLink() && e.isDirectory()) walk(safe.path); else if (extSet.has(path.extname(e.name).toLowerCase()) && !runIdRe.test(e.name)) stale.push(path.relative(rootReal, safe.path).replace(/\\/g, '/')); } };
    walk(rootReal);
    return stale.length ? fail(gate, `检测到 ${stale.length} 个旧 run 残留文件`, { stale: stale.slice(0, 20), expectedRunId }) : pass(gate, { expectedRunId, staleCount: 0 });
  } catch (err) { return fail(gate, `产物目录扫描失败：${err.code ?? err.message}`); }
}
export function checkMustPassPresent(rubric = {}) {
  const gate = 'reference_only_missing_must_pass';
  if (!isObj(rubric) || !Array.isArray(rubric.mustPass) || !rubric.mustPass.length) return fail(gate, '缺少合法必过栏 mustPass 硬指标');
  const failedMetrics = [];
  for (const m of rubric.mustPass) {
    if (!isObj(m) || typeof m.metric !== 'string' || !m.metric.trim() || !Number.isFinite(m.threshold) || !Number.isFinite(m.actual)) return fail(gate, 'mustPass 存在缺少有效数值指标的项', { reason: 'invalid_must_pass_metric' });
    const op = m.op ?? '>=';
    if (!Object.hasOwn(METRIC_OPS, op)) return fail(gate, `mustPass 指标 ${m.metric} 使用非法比较符 ${op}`, { reason: 'invalid_metric_op', metric: m.metric, op });
    if (!METRIC_OPS[op](m.actual, m.threshold)) failedMetrics.push({ metric: m.metric, op, actual: m.actual, threshold: m.threshold });
  }
  return failedMetrics.length ? fail(gate, `mustPass 未达标：${failedMetrics.map(f => `${f.metric}(${f.actual}${f.op}${f.threshold})`).join(', ')}`, { reason: 'must_pass_threshold_failed', failedMetrics }) : pass(gate, { mustPassCount: rubric.mustPass.length });
}
export function inspectExrBuffer(buf, opts = {}) {
  const { requiredChannels = ['R', 'G', 'B'], forbidLossy = true } = isObj(opts) ? opts : {};
  const cstr = p => { const e = buf.indexOf(0, p); return e < 0 ? null : { text: buf.subarray(p, e).toString('latin1'), next: e + 1 }; };
  if (!Buffer.isBuffer(buf) || buf.length < 16 || !buf.subarray(0, 4).equals(EXR_MAGIC)) return { ok: false, reason: 'bad-magic-or-truncated' };
  let pos = 8, width = null, height = null, codec = null, ended = false; const channels = [];
  while (pos < buf.length) {
    const name = cstr(pos); if (!name) return { ok: false, reason: 'truncated-attr-name' }; pos = name.next;
    if (!name.text) { ended = true; break; }
    const type = cstr(pos); if (!type || type.next + 4 > buf.length) return { ok: false, reason: 'truncated-attr-header' }; pos = type.next;
    const size = buf.readInt32LE(pos); pos += 4;
    if (size < 0 || pos + size > buf.length) return { ok: false, reason: 'truncated-attr-payload' };
    const payload = buf.subarray(pos, pos + size); pos += size;
    if (name.text === 'dataWindow') {
      if (type.text !== 'box2i' || size !== 16) return { ok: false, reason: 'invalid-dataWindow' };
      const [x0, y0, x1, y1] = [0, 4, 8, 12].map(o => payload.readInt32LE(o));
      if (x1 < x0 || y1 < y0) return { ok: false, reason: 'invalid-dataWindow-bounds' };
      width = x1 - x0 + 1; height = y1 - y0 + 1;
    } else if (name.text === 'compression') {
      if (type.text !== 'compression' || size !== 1) return { ok: false, reason: 'invalid-compression' };
      codec = EXR_CODECS[payload[0]] ?? `UNKNOWN_${payload[0]}`;
    } else if (name.text === 'channels' && type.text === 'chlist') {
      let chEnded = false;
      for (let c = 0; c < payload.length; ) {
        const e = payload.indexOf(0, c); if (e < 0) return { ok: false, reason: 'truncated-chlist' };
        if (e === c) { chEnded = true; break; }
        if (e + 17 > payload.length) return { ok: false, reason: 'truncated-channel-entry' };
        channels.push(payload.subarray(c, e).toString('utf8')); c = e + 17;
      }
      if (!chEnded) return { ok: false, reason: 'unterminated-chlist' };
    }
  }
  if (!ended || width === null || height === null) return { ok: false, reason: 'incomplete-header' };
  if (!KNOWN_CODECS.has(codec)) return { ok: false, reason: `unsupported-codec:${codec}`, codec };
  if (forbidLossy && !LOSSLESS.has(codec)) return { ok: false, reason: `${LOSSY.has(codec) ? 'forbidden-lossy-codec' : 'unsupported-codec'}:${codec}`, codec };
  const missing = missingChannels(channels, requiredChannels);
  return missing.length ? { ok: false, reason: `missing-channels:${missing.join(',')}`, codec, channels } : { ok: true, width, height, codec, channels };
}
export function checkCorruptOrIllegalExr(opts = {}) {
  const gate = 'corrupt_or_illegal_exr';
  if (!isObj(opts) || typeof opts.filePath !== 'string' || !opts.filePath || !fs.existsSync(opts.filePath)) return fail(gate, 'EXR 文件不存在');
  let fd = null;
  try {
    fd = fs.openSync(opts.filePath, 'r'); const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 16) return fail(gate, `EXR 文件过小或非普通文件：${stat.size}B`);
    const buf = Buffer.allocUnsafe(Math.min(stat.size, 1 << 20));
    const res = inspectExrBuffer(buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)), { requiredChannels: opts.requiredChannels ?? ['R', 'G', 'B'] });
    return res.ok ? pass(gate, res) : fail(gate, `EXR 校验失败：${res.reason}`, res);
  } catch (err) { return fail(gate, `EXR 读取失败：${err.code ?? err.message}`); } finally { if (fd !== null) fs.closeSync(fd); }
}
export function checkMidRunNonzeroExit(opts = {}) {
  const gate = 'mid_run_nonzero_exit';
  if (!isObj(opts)) return fail(gate, '参数必须是对象', {}, 1);
  const { exitCode, signal = null, timedOut = false, stage = 'render' } = opts;
  if (timedOut) return fail(gate, `${stage} 子进程超时`, { stage, timedOut }, 124);
  if (signal) return fail(gate, `${stage} 子进程被信号 ${signal} 终止`, { stage, signal }, 1);
  return Number.isInteger(exitCode) && exitCode === 0 ? pass(gate, { stage, exitCode: 0 }) : fail(gate, `${stage} 子进程非 0 退出（exitCode=${exitCode}）`, { stage, exitCode }, 1);
}
export function evaluateNegativeGates(input = {}) {
  const src = isObj(input) ? input : {};
  const results = [checkMissingArtifactOrFrame(src.artifact), checkZeroSamplesOrAllSkipped(src.samples), checkMissingRuntimeOrGpu(src.runtime), checkStaleResidue(src.residue), checkMustPassPresent(src.rubric), checkCorruptOrIllegalExr(src.exr), checkMidRunNonzeroExit(src.process)];
  const failed = results.filter(r => !r.ok).length;
  return { ok: failed === 0 && results.length === 7, denominator: results.length, passed: results.length - failed, failed, results, exitCode: failed === 0 ? 0 : 4 };
}
