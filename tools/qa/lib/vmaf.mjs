// 北冥 QA · 纯 MIT 轻量 CPU libvmaf 核心探测与执行器（VMAF-NEG / CAMBI / CIEDE2000）。
// 强制走 CPU 路径（ffmpeg libvmaf 滤镜或独立 vmaf CLI），不依赖私有路由、不下载模型、不调用 GPU 版。
// 缺 vmaf/libvmaf 环境时显式返回 status: 'skipped'、passed: null，严禁假绿。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, tail, tool as defaultTool } from './proc.mjs';
import { probeFile } from './probe.mjs';
import { parseList } from '../../env/lib/ffmpeg.mjs';
import { fsRetryRm } from '../../../core/foundation/atomic-fs.mjs';

export const DEFAULT_VMAF_MODEL = 'vmaf_v0.6.1neg';
export const DEFAULT_N_SUBSAMPLE = 2;
export const DEFAULT_VMAF_THRESHOLDS = Object.freeze({
  vmafNegMin: 90,
  cambiMax: 5,
  // libvmaf 的 ciede2000 输出为 dB 相似度（越高越接近参考；inf -> JSON null 记为 100；越低色偏越大）
  ciede2000Min: 35,
});

const SAFE_MODEL_RE = /^[A-Za-z0-9._-]+$/;
const RAW_EXT_RE = /\.(y4m|yuv)$/i;

export const defaultThreads = () => Math.max(1, os.cpus()?.length || 1);

/** 规范化 FFmpeg lavfi 单引号选项值：统一正斜杠并转义冒号，兼容 Windows 盘符与含空格路径。 */
export function escapeLavfiValue(value) {
  return String(value).replace(/\\/g, '/').replace(/:/g, '\\:');
}

const normalizeThresholds = (input = {}) => ({
  vmafNegMin: Number.isFinite(input.vmafNegMin) ? input.vmafNegMin : DEFAULT_VMAF_THRESHOLDS.vmafNegMin,
  cambiMax: Number.isFinite(input.cambiMax) ? input.cambiMax : DEFAULT_VMAF_THRESHOLDS.cambiMax,
  ciede2000Min: Number.isFinite(input.ciede2000Min) ? input.ciede2000Min : DEFAULT_VMAF_THRESHOLDS.ciede2000Min,
});

const isRegularFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const removeIfExists = async p => { if (p) try { await fsRetryRm(p, { force: true }); } catch { /* 忽略清理竞态 */ } };

/** 校验内建模型标识：拒绝 URL、路径分隔符与滤镜图元字符。 */
export function validateModelName(model) {
  if (typeof model !== 'string' || !model.trim()) return { ok: false, reason: 'model 必须为非空内建模型标识' };
  const trimmed = model.trim();
  return SAFE_MODEL_RE.test(trimmed)
    ? { ok: true, model: trimmed }
    : { ok: false, reason: `model 含非法字符，仅允许内建模型标识：${trimmed}` };
}

/** 探测宿主 CPU libvmaf 可用性：精确匹配 ffmpeg libvmaf 滤镜（不匹配 GPU 版），其次回退独立 vmaf CLI。 */
export async function probeLibvmaf({
  ffmpegBin = defaultTool('ffmpeg'),
  ffprobeBin = defaultTool('ffprobe'),
  vmafBin = 'vmaf',
  runFn = run,
  timeoutMs = 30000,
} = {}) {
  let ffError;
  try {
    const f = await runFn(ffmpegBin, ['-hide_banner', '-filters'], { timeoutMs });
    if (f.code === 0 && parseList(f.stdout.toString('utf8')).has('libvmaf')) {
      return { available: true, tool: 'ffmpeg-libvmaf', ffmpegBin, ffprobeBin, vmafBin, reason: null };
    }
    ffError = f.code === 0 ? `ffmpeg (${ffmpegBin}) 未编译 CPU libvmaf 滤镜` : `ffmpeg -filters 退出码 ${f.code}: ${tail(f.stderr)}`;
  } catch (e) {
    ffError = `ffmpeg 不可用: ${e.message}`;
  }
  try {
    const v = await runFn(vmafBin, ['--version'], { timeoutMs });
    if (v.code === 0) return { available: true, tool: 'vmaf-cli', ffmpegBin, ffprobeBin, vmafBin, reason: null };
  } catch { /* 回退失败统一报 skipped */ }
  return { available: false, tool: null, ffmpegBin, ffprobeBin, vmafBin, reason: `${ffError}，且独立 vmaf CLI (${vmafBin}) 不可用` };
}

/** 组装 CPU ffmpeg libvmaf 参数数组（参数数组直传，零 shell 拼接）。 */
export function buildFfmpegVmafArgs({
  distorted, reference, logPath, model = DEFAULT_VMAF_MODEL, nThreads = defaultThreads(), nSubsample = DEFAULT_N_SUBSAMPLE,
}) {
  const filter = `libvmaf=model='version=${escapeLavfiValue(model)}':feature='name=cambi|name=ciede':n_threads=${nThreads}:n_subsample=${nSubsample}:log_fmt=json:log_path='${escapeLavfiValue(logPath)}'`;
  return ['-hide_banner', '-nostdin', '-v', 'error', '-i', distorted, '-i', reference, '-lavfi', filter, '-f', 'null', '-'];
}

/** 组装独立 CPU vmaf CLI 参数数组（仅用于 .y4m/.yuv 原始流）。 */
export function buildVmafCliArgs({
  distorted, reference, logPath, model = DEFAULT_VMAF_MODEL, nThreads = defaultThreads(), nSubsample = DEFAULT_N_SUBSAMPLE,
  width, height, pixelFormat, bitdepth,
}) {
  const args = ['--reference', reference, '--distorted', distorted, '--model', `version=${model}`, '--feature', 'cambi', '--feature', 'ciede',
    '--threads', String(nThreads), '--subsample', String(nSubsample), '--json', '--output', logPath, '--quiet'];
  if (width) args.push('--width', String(width));
  if (height) args.push('--height', String(height));
  if (pixelFormat) args.push('--pixel_format', String(pixelFormat));
  if (bitdepth) args.push('--bitdepth', String(bitdepth));
  return args;
}

/** 解析 libvmaf JSON 报告，缺任一核心指标或无采样帧时直接判失败（Fail-Closed）。 */
export function parseVmafReport(doc) {
  if (!doc || typeof doc !== 'object' || !doc.pooled_metrics || !Array.isArray(doc.frames) || doc.frames.length === 0) {
    return { ok: false, reason: 'libvmaf 报告缺少 pooled_metrics 或采样帧 frames 为空' };
  }
  const pooled = doc.pooled_metrics;
  const vmafMean = pooled.vmaf?.mean;
  if (!Number.isFinite(vmafMean)) return { ok: false, reason: 'libvmaf 报告缺少有效的 vmaf 均分' };

  let cambiMax = pooled.cambi?.max;
  if (!Number.isFinite(cambiMax)) {
    const vals = doc.frames.map(f => f?.metrics?.cambi).filter(Number.isFinite);
    cambiMax = vals.length ? Math.max(...vals) : NaN;
  }
  if (!Number.isFinite(cambiMax)) return { ok: false, reason: 'libvmaf 报告缺少有效的 cambi 指标' };

  if (!Object.hasOwn(pooled, 'ciede2000') || !pooled.ciede2000 || typeof pooled.ciede2000 !== 'object') {
    return { ok: false, reason: 'libvmaf 报告缺少 ciede2000 指标' };
  }
  let ciede2000Drift = pooled.ciede2000.mean;
  if (!Number.isFinite(ciede2000Drift)) {
    // libvmaf 对完全相同的帧输出 inf（JSON 序列化为 null）；仅当 min/max 及全部采样帧均为显式 null 时记为 100
    const allNull = ciede2000Drift === null && pooled.ciede2000.min === null && pooled.ciede2000.max === null
      && doc.frames.every(f => f?.metrics && Object.hasOwn(f.metrics, 'ciede2000') && f.metrics.ciede2000 === null);
    if (!allNull) return { ok: false, reason: 'libvmaf 报告中的 ciede2000 数值无效' };
    ciede2000Drift = 100;
  }
  return { ok: true, vmafNeg: +vmafMean.toFixed(4), cambiMax: +cambiMax.toFixed(4), ciede2000Drift: +ciede2000Drift.toFixed(4) };
}

function evaluateMetrics(m, t) {
  const issues = [];
  if (m.vmafNeg < t.vmafNegMin) issues.push(`VMAF-NEG 均分 ${m.vmafNeg.toFixed(2)} 低于阈值 ${t.vmafNegMin}`);
  if (m.cambiMax > t.cambiMax) issues.push(`CAMBI 峰值 ${m.cambiMax.toFixed(2)} 高于阈值 ${t.cambiMax}（色带断层风险）`);
  if (m.ciede2000Drift < t.ciede2000Min) issues.push(`CIEDE2000 得分 ${m.ciede2000Drift.toFixed(2)} dB 低于阈值 ${t.ciede2000Min} dB（明显色偏）`);
  return issues;
}

async function validateVideoPair(distorted, reference, { probeFn, timeoutMs }) {
  let d, r;
  try { d = await probeFn(distorted, { timeoutMs }); } catch (e) { return { ok: false, reason: `待测视频不可读：${e.message}` }; }
  try { r = await probeFn(reference, { timeoutMs }); } catch (e) { return { ok: false, reason: `参考视频不可读：${e.message}` }; }
  if (!d?.video) return { ok: false, reason: `待测文件不含视频流：${distorted}` };
  if (!r?.video) return { ok: false, reason: `参考文件不含视频流：${reference}` };
  const [dw, dh, rw, rh] = [d.video.width, d.video.height, r.video.width, r.video.height].map(Number);
  if (!(dw > 0 && dh > 0 && rw > 0 && rh > 0)) return { ok: false, reason: '视频流缺少有效的宽高信息' };
  if (dw !== rw || dh !== rh) return { ok: false, reason: `视频尺寸不匹配：待测 ${dw}x${dh} vs 参考 ${rw}x${rh}` };
  const dDur = Number(d.format?.duration ?? d.video.duration), rDur = Number(r.format?.duration ?? r.video.duration);
  if (Number.isFinite(dDur) && Number.isFinite(rDur) && dDur > 0 && rDur > 0 && Math.abs(dDur - rDur) > 0.5) {
    return { ok: false, reason: `视频时长不匹配：待测 ${dDur.toFixed(2)}s vs 参考 ${rDur.toFixed(2)}s` };
  }
  return { ok: true, width: dw, height: dh };
}

/**
 * 执行 CPU libvmaf 质量检查（VMAF-NEG / CAMBI / CIEDE2000）。
 * 临时 JSON 始终写入 os.tmpdir() 独立子目录并在 finally 彻底清理；前置失败时同步清理陈旧 reportPath。
 */
export async function runCpuLibvmaf({
  distorted, reference, model = DEFAULT_VMAF_MODEL, nSubsample = DEFAULT_N_SUBSAMPLE, nThreads = defaultThreads(),
  thresholds: rawThresholds, timeoutMs = 120000, reportPath = null, tmpRoot = os.tmpdir(),
  ffmpegBin = defaultTool('ffmpeg'), ffprobeBin = defaultTool('ffprobe'), vmafBin = 'vmaf',
  runFn = run, probeFn = probeFile, pixelFormat, bitdepth,
} = {}) {
  const start = Date.now();
  const thresholds = normalizeThresholds(rawThresholds);
  const sub = Number.isInteger(nSubsample) && nSubsample >= 1 ? nSubsample : null;
  const thr = Number.isInteger(nThreads) && nThreads >= 1 ? nThreads : null;
  const done = patch => ({
    status: 'failed', tool: null, nSubsample: sub ?? DEFAULT_N_SUBSAMPLE, nThreads: thr ?? defaultThreads(),
    vmafNeg: null, cambiMax: null, ciede2000Drift: null, thresholds, passed: false, issues: [], reason: null,
    ...patch, elapsedMs: Date.now() - start,
  });
  const fail = async (reason, tool = null) => { await removeIfExists(reportPath); return done({ status: 'failed', tool, passed: false, issues: [reason], reason }); };

  if (sub === null) return await fail(`无效的 nSubsample：${nSubsample}（须为 >= 1 的整数）`);
  if (thr === null) return await fail(`无效的 nThreads：${nThreads}（须为 >= 1 的整数）`);
  const mc = validateModelName(model);
  if (!mc.ok) return await fail(mc.reason);
  if (!reference || !isRegularFile(reference)) return await fail(`参考视频不存在或不是普通文件：${reference ?? '(未指定)'}`);
  if (!distorted || !isRegularFile(distorted)) return await fail(`待测视频不存在或不是普通文件：${distorted ?? '(未指定)'}`);

  const env = await probeLibvmaf({ ffmpegBin, ffprobeBin, vmafBin, runFn, timeoutMs: Math.min(timeoutMs, 30000) });
  if (!env.available) {
    await removeIfExists(reportPath);
    return done({ status: 'skipped', tool: null, passed: null, issues: [], reason: env.reason });
  }

  let dims = {};
  if (env.tool === 'ffmpeg-libvmaf') {
    const pair = await validateVideoPair(distorted, reference, { probeFn, timeoutMs: Math.min(timeoutMs, 30000) });
    if (!pair.ok) return await fail(pair.reason, env.tool);
    dims = pair;
  } else if (!RAW_EXT_RE.test(reference) || !RAW_EXT_RE.test(distorted)) {
    await removeIfExists(reportPath);
    return done({ status: 'skipped', tool: env.tool, passed: null, issues: [], reason: 'ffmpeg 缺少 libvmaf 滤镜，且独立 vmaf CLI 仅支持 .y4m/.yuv 原始流输入' });
  }

  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(tmpRoot, 'bmqa-vmaf-'));
    const jsonPath = path.join(tmpDir, 'report.json');
    const cmd = env.tool === 'ffmpeg-libvmaf' ? env.ffmpegBin : env.vmafBin;
    const args = env.tool === 'ffmpeg-libvmaf'
      ? buildFfmpegVmafArgs({ distorted, reference, logPath: jsonPath, model: mc.model, nThreads: thr, nSubsample: sub })
      : buildVmafCliArgs({ distorted, reference, logPath: jsonPath, model: mc.model, nThreads: thr, nSubsample: sub, width: dims.width, height: dims.height, pixelFormat, bitdepth });
    const execRes = await runFn(cmd, args, { timeoutMs });
    if (execRes.code !== 0) return await fail(`${env.tool} 执行失败（exit ${execRes.code}）：${tail(execRes.stderr) || '无错误输出'}`, env.tool);
    if (!fs.existsSync(jsonPath)) return await fail(`${env.tool} 未生成 JSON 报告`, env.tool);
    const rawText = fs.readFileSync(jsonPath, 'utf8');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch (e) { return await fail(`libvmaf JSON 报告解析失败：${e.message}`, env.tool); }
    const metrics = parseVmafReport(parsed);
    if (!metrics.ok) return await fail(metrics.reason, env.tool);
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(reportPath, rawText, 'utf8');
    }
    const issues = evaluateMetrics(metrics, thresholds);
    return done({ status: 'measured', tool: env.tool, vmafNeg: metrics.vmafNeg, cambiMax: metrics.cambiMax, ciede2000Drift: metrics.ciede2000Drift, passed: issues.length === 0, issues, reason: issues.length ? issues.join('；') : null });
  } catch (e) {
    return await fail(`libvmaf 执行异常：${e.message}`, env.tool);
  } finally {
    if (tmpDir) try { await fsRetryRm(tmpDir, { recursive: true, force: true }); } catch { /* 已清理 */ }
  }
}
