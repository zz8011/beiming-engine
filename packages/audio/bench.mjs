// 微基准：10 s 48 kHz 立体声的全套 BS.1770 + 4× 真峰值 + 闭式母带计时，
// 再把母带写成临时 WAV 交给本机 ffmpeg ebur128 交叉核对响度与真峰值。
// 另外单独量一组 10 s 均匀稠密宽带白噪声的 master()：这种信号块级剪枝基本失效，是最坏情况。
//
// 验收红线：标准信号 ≤ 15 ms，稠密宽带 ≤ 25 ms，响度误差 ≤ 0.1 LU，真峰值 ≤ 目标。
// 用法：node packages/audio/bench.mjs [--json]
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { ffmpegPath } from '../../core/foundation/config.mjs';
import { measureLoudness } from './bs1770.mjs';
import { master } from './master.mjs';

const SAMPLE_RATE = 48000;
const SECONDS = 10;
const BUDGET_MS = 15;
const LU_TOLERANCE = 0.1;
const TARGET_LUFS = -14;
const TARGET_TRUE_PEAK = -1;
const WARMUP = 2;
const ROUNDS = 7;
/** 稠密宽带白噪声的最坏情况预算：比基线 282 ms 低一个数量级以上。 */
const DENSE_BUDGET_MS = 25;

const FFMPEG = ffmpegPath;

function signal() {
  const n = SAMPLE_RATE * SECONDS;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let seed = 0x2f6e2b1;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const burst = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * t);
    left[i] = 0.22 * Math.sin(2 * Math.PI * 440 * t) + 0.12 * burst * rnd();
    right[i] = 0.2 * Math.sin(2 * Math.PI * 997 * t + 0.4) + 0.1 * burst * rnd();
    if (i % 48000 < 96) { left[i] += 0.55; right[i] += 0.5; }
  }
  return { left, right };
}

/** 10 s 均匀分布的稠密宽带白噪声：每个样本都在 [-1, 1] 上均匀分布，没有任何可剪枝的安静段。 */
function denseNoise() {
  const n = SAMPLE_RATE * SECONDS;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let seed = 0x1234567;
  const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let i = 0; i < n; i++) { left[i] = rnd(); right[i] = rnd(); }
  return { left, right };
}

function wav({ left, right }) {
  const n = left.length;
  const buf = Buffer.alloc(44 + n * 8);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + n * 8, 4); buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(3, 20); buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24); buf.writeUInt32LE(SAMPLE_RATE * 8, 28); buf.writeUInt16LE(8, 32); buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'latin1'); buf.writeUInt32LE(n * 8, 40);
  for (let i = 0; i < n; i++) { buf.writeFloatLE(left[i], 44 + i * 8); buf.writeFloatLE(right[i], 48 + i * 8); }
  return buf;
}

function ffmpegEbur128(file) {
  const res = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-nostats', '-f', 'wav', '-i', file, '-map', '0:a:0',
    '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' });
  if (res.error) return null;
  const summary = res.stderr.slice(res.stderr.lastIndexOf('Summary:'));
  const i = /\bI:\s*(-?[\d.]+|-inf|nan)\s*LUFS/.exec(summary);
  const p = /True peak:\s*\n\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary);
  if (!i || !p) return null;
  const val = (s) => (s === '-inf' || s === 'nan' ? -Infinity : Number(s));
  return { integrated: val(i[1]), truePeak: val(p[1]) };
}

function timeBest(input, rounds = ROUNDS) {
  for (let i = 0; i < WARMUP; i++) master(input, { loudness: TARGET_LUFS, truePeak: TARGET_TRUE_PEAK });
  const timings = [];
  let result = null;
  for (let i = 0; i < rounds; i++) {
    const t0 = process.hrtime.bigint();
    result = master(input, { loudness: TARGET_LUFS, truePeak: TARGET_TRUE_PEAK });
    timings.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  timings.sort((a, b) => a - b);
  return { result, best: timings[0], median: timings[(timings.length - 1) >> 1] };
}

const input = signal();
const { result, best, median } = timeBest(input);

const t1 = process.hrtime.bigint();
const measured = measureLoudness(result.left, result.right);
const measureMs = Number(process.hrtime.bigint() - t1) / 1e6;

const dense = timeBest(denseNoise());

const dir = mkdtempSync(join(tmpdir(), 'beiming-audio-bench-'));
let cross;
let denseCross;
try {
  const file = join(dir, 'master.wav');
  writeFileSync(file, wav(result));
  cross = ffmpegEbur128(file);
  const denseFile = join(dir, 'dense.wav');
  writeFileSync(denseFile, wav(dense.result));
  denseCross = ffmpegEbur128(denseFile);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const report = {
  samples: input.left.length,
  sampleRate: SAMPLE_RATE,
  masterBestMs: Number(best.toFixed(3)),
  masterMedianMs: Number(median.toFixed(3)),
  measureMs: Number(measureMs.toFixed(3)),
  budgetMs: BUDGET_MS,
  integratedLufs: Number(result.integrated.toFixed(3)),
  truePeakDbtp: Number(result.truePeak.toFixed(3)),
  remeasuredLufs: Number(measured.integrated.toFixed(3)),
  remeasuredTruePeakDbtp: Number(measured.truePeak.toFixed(3)),
  ffmpeg: cross ? { integratedLufs: cross.integrated, truePeakDbtp: cross.truePeak } : null,
  denseBroadband: {
    masterBestMs: Number(dense.best.toFixed(3)),
    budgetMs: DENSE_BUDGET_MS,
    integratedLufs: Number(dense.result.integrated.toFixed(3)),
    truePeakDbtp: Number(dense.result.truePeak.toFixed(3)),
    ffmpeg: denseCross ? { integratedLufs: denseCross.integrated, truePeakDbtp: denseCross.truePeak } : null,
  },
  rounds: ROUNDS,
  passes: result.passes.map((p) => ({ step: p.step, gainDb: Number(p.gainDb.toFixed(3)) })),
};

const failures = [];
if (best > BUDGET_MS) failures.push(`母带耗时 ${best.toFixed(3)} ms 超过预算 ${BUDGET_MS} ms`);
if (result.truePeak > TARGET_TRUE_PEAK) failures.push(`真峰值 ${result.truePeak.toFixed(3)} dBTP 超过 ${TARGET_TRUE_PEAK} dBTP`);
if (!Number.isFinite(result.integrated) || Math.abs(result.integrated - TARGET_LUFS) > LU_TOLERANCE) {
  failures.push(`母带响度 ${result.integrated} LUFS 偏离目标 ${TARGET_LUFS} LUFS 超过 ${LU_TOLERANCE} LU`);
}
if (!cross) {
  failures.push('本机 ffmpeg ebur128 没有交出汇总，无法交叉核对');
} else {
  const luError = Math.abs(cross.integrated - result.integrated);
  report.luError = Number(luError.toFixed(3));
  if (luError > LU_TOLERANCE) failures.push(`与 ffmpeg ebur128 响度误差 ${luError.toFixed(3)} LU 超过 ${LU_TOLERANCE} LU`);
  if (cross.truePeak > TARGET_TRUE_PEAK) failures.push(`ffmpeg 实测真峰值 ${cross.truePeak} dBTP 超过 ${TARGET_TRUE_PEAK} dBTP`);
}
if (dense.best > DENSE_BUDGET_MS) {
  failures.push(`稠密宽带白噪声母带耗时 ${dense.best.toFixed(3)} ms 超过预算 ${DENSE_BUDGET_MS} ms`);
}
if (dense.result.truePeak > TARGET_TRUE_PEAK) {
  failures.push(`稠密宽带白噪声真峰值 ${dense.result.truePeak.toFixed(3)} dBTP 超过 ${TARGET_TRUE_PEAK} dBTP`);
}
if (!Number.isFinite(dense.result.integrated) || Math.abs(dense.result.integrated - TARGET_LUFS) > LU_TOLERANCE) {
  failures.push(`稠密宽带白噪声母带响度 ${dense.result.integrated} LUFS 偏离目标 ${TARGET_LUFS} LUFS 超过 ${LU_TOLERANCE} LU`);
}
if (!denseCross) {
  failures.push('本机 ffmpeg ebur128 没有交出稠密宽带白噪声的汇总，无法交叉核对');
} else {
  const denseLuError = Math.abs(denseCross.integrated - dense.result.integrated);
  report.denseBroadband.luError = Number(denseLuError.toFixed(3));
  if (denseLuError > LU_TOLERANCE) {
    failures.push(`稠密宽带白噪声与 ffmpeg ebur128 响度误差 ${denseLuError.toFixed(3)} LU 超过 ${LU_TOLERANCE} LU`);
  }
  if (denseCross.truePeak > TARGET_TRUE_PEAK) {
    failures.push(`稠密宽带白噪声 ffmpeg 实测真峰值 ${denseCross.truePeak} dBTP 超过 ${TARGET_TRUE_PEAK} dBTP`);
  }
}

if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(report)}\n`);
else {
  for (const [k, v] of Object.entries(report)) process.stdout.write(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}\n`);
}
if (failures.length) {
  for (const f of failures) process.stderr.write(`bench 不达标：${f}\n`);
  process.exit(1);
}
