// 内存单遍母带：闭式增益 + 零相位前瞻软限幅，零同步 FFmpeg 调用。
//
// 口径：
//   1. 先用 BS.1770-4 量输入的积分响度 I0，闭式增益 gainDb = 目标响度 − I0（响度量不出来时增益取 0 dB，不猜）。
//   2. 增益后做零相位前瞻软限幅：按采样点算出「需要多少增益才不越过天花板」，
//      取 ±L 窗口最小值再过一遍半径 ≤ L 的滑动平均，保证峰值处增益一定够用，且起控/释放都是平滑的。
//      中心对称处理，不引入延迟（输出与输入逐点对齐）。
//      滑动平均除以窗口内**有效**样本数（越界处不按 0 计），所以稳态信号的首尾不会凭空被压；
//      每点再钳到 need[k]，严格保证 gain[k] ≤ need[k]。
//   3. 量限幅后的响度与 4 倍过采样真峰值，误差超过 0.05 LU 就用实测误差闭式修正增益重跑一遍（最多 10 轮，全在内存里）。
//      瞬态已经顶死天花板而响度还差很多时，每轮把天花板抬 0.3 dB 逐步使用预留余量（最多到目标真峰值 − 0.3 dB）。
//   4. 限幅在采样域工作，采样点之间的过冲按交付真峰值目标单独回缩。回缩量提前并入响度目标，
//      避免「回缩掉响度 → 增益补偿 → 真峰值又超」的来回振荡。最终真峰值严格 ≤ targetTruePeak − 0.25（给 AAC 再量化留头）。
//      回缩后按实际缩放重新应用响度双门限；真峰值随整体增益线性缩放。
//   全零静音原样返回（silent: true）。
//   校验 Fail-Closed：采样率必须是有限正数，lookahead 必须是非负整数，任何 NaN / ±Infinity 样本立即抛错。
import { OVERSAMPLE, TAPS_PER_PHASE, computeBlockEnergies, gatedLoudnessFromEnergies, limitedPeakMeter, stereoPeaks, truePeakDb, validatePeakOptions } from './bs1770.mjs';

export const LIMITER_MARGIN_DB = 1.6;
/** 前瞻长度（采样点）。48 kHz 下 1 ms。 */
export const LOOKAHEAD = 48;
/** 响度量不出来或输入极轻时增益的上限，防止爆增益。 */
export const MAX_GAIN_DB = 40;
const CONVERGE_LU = 0.05;
const MAX_ROUNDS = 10;
/** 真峰值回缩余量：留给 AAC 等有损再编码的过冲头。 */
const TRIM_GUARD_DB = 0.25;
const FLOAT32_GAIN_ULP_DB = 20 * Math.log10(1 + 2 ** -23);
/** 天花板逐步抬升的上限相对目标真峰值的距离。 */
const CEILING_HEADROOM_DB = 0.3;

const dbToLin = (db) => 10 ** (db / 20);

function assertStereo(left, right) {
  if (!left || !right || left.length !== right.length) {
    throw new Error(`母带输入必须是等长的左右声道，给的是 ${left?.length} 与 ${right?.length}`);
  }
}

/** 采样峰值；顺带做有限性校验，脏样本绝不让它伪装成「静音」。 */
function samplePeak(left, right) {
  let peak = 0;
  for (let i = 0; i < left.length; i++) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  }
  if (!Number.isFinite(peak)) {
    for (let i = 0; i < left.length; i++) {
      if (left[i] - left[i] !== 0) throw new Error(`左声道在样本 ${i} 处不是有限数（${left[i]}）`);
      if (right[i] - right[i] !== 0) throw new Error(`右声道在样本 ${i} 处不是有限数（${right[i]}）`);
    }
    throw new Error('母带输入含非有限样本');
  }
  return peak;
}

/** 精确滑窗最小值（单调队列，O(n)）：窗口在两端自然收缩，不做零填充。 */
function slidingMin(values, radius) {
  const n = values.length;
  const out = new Float64Array(n);
  if (radius <= 0) { out.set(values); return out; }
  const queue = new Int32Array(n);
  let head = 0, tail = 0, right = 0;
  for (let i = 0; i < n; i++) {
    const hi = i + radius < n ? i + radius : n - 1;
    while (right <= hi) {
      const v = values[right];
      while (tail > head && values[queue[tail - 1]] >= v) tail--;
      queue[tail++] = right;
      right++;
    }
    const lo = i - radius;
    while (queue[head] < lo) head++;
    out[i] = values[queue[head]];
  }
  return out;
}

/** 该点需要多少增益才不越过天花板（不越限为 1）。 */
function needAt(left, right, i, preGain, ceiling) {
  const a = Math.abs(left[i]);
  const b = Math.abs(right[i]);
  const m = (a > b ? a : b) * preGain;
  return m > ceiling ? ceiling / m : 1;
}

/** 把相邻的受影响区间并成一段，区间外增益恒为 1。 */
function mergeRanges(hits, spread, n) {
  const ranges = [];
  for (const j of hits) {
    const lo = j > spread ? j - spread : 0;
    const hi = j + spread < n ? j + spread : n - 1;
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) { if (hi > last[1]) last[1] = hi; }
    else ranges.push([lo, hi]);
  }
  return ranges;
}

/**
 * 零相位前瞻软限幅：返回 { gain, ranges }，gain 是每个采样点要乘的增益（不含前置增益），
 * ranges 是增益真正小于 1 的区间（区间外恒为 1，调用方可以只处理这些区间）。
 * 峰值处的保证：窗口最小值覆盖 [i−L, i+L]，滑动平均的半径 ≤ L，所以参与平均的每一项都 ≤ need[i]，
 * 平均值也 ≤ need[i]；最后再钳一次，浮点舍入也不会破坏这条不变式。
 * 越限位置通常很稀疏，所以只对它们及其 ±(L + radius) 邻域做实际计算，其余直接取 1。
 */
function limiterGain(left, right, preGain, ceiling, lookahead) {
  const n = left.length;
  const hits = [];
  for (let i = 0; i < n; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if ((a > b ? a : b) * preGain > ceiling) hits.push(i);
  }
  if (hits.length === 0) return null;
  const radius = lookahead >> 1;
  const spread = lookahead + radius;
  // 窗口最小值：稀疏时按命中点逐个压，密集时退回单调队列，两者结果一致。
  let wmin;
  if (hits.length * (2 * lookahead + 1) > 8 * n) {
    const need = new Float64Array(n);
    for (let i = 0; i < n; i++) need[i] = needAt(left, right, i, preGain, ceiling);
    wmin = slidingMin(need, lookahead);
  } else {
    wmin = new Float64Array(n).fill(1);
    for (const j of hits) {
      const v = needAt(left, right, j, preGain, ceiling);
      const lo = j > lookahead ? j - lookahead : 0;
      const hi = j + lookahead < n ? j + lookahead : n - 1;
      for (let i = lo; i <= hi; i++) if (v < wmin[i]) wmin[i] = v;
    }
  }
  const ranges = mergeRanges(hits, spread, n);
  const gain = new Float64Array(n).fill(1);
  for (const [lo, hi] of ranges) {
    const a0 = lo > radius ? lo - radius : 0;
    const b0 = hi + radius < n ? hi + radius : n - 1;
    const local = new Float64Array(b0 - a0 + 2);
    let acc = 0;
    for (let i = a0; i <= b0; i++) { local[i - a0] = acc; acc += wmin[i]; }
    local[b0 - a0 + 1] = acc;
    for (let i = lo; i <= hi; i++) {
      const a = i > radius ? i - radius : 0;
      const b = i + radius < n ? i + radius : n - 1;
      let g = (local[b - a0 + 1] - local[a - a0]) / (b - a + 1);
      const cap = needAt(left, right, i, preGain, ceiling);
      if (g > cap) g = cap;
      gain[i] = g;
    }
  }
  return { gain, ranges };
}

function render(left, right, gainDb, ceiling, lookahead, samplePeakIn) {
  const n = left.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const pre = dbToLin(gainDb);
  const limited = samplePeakIn * pre > ceiling && limiterGain(left, right, pre, ceiling, lookahead);
  if (!limited) {
    for (let i = 0; i < n; i++) { outL[i] = left[i] * pre; outR[i] = right[i] * pre; }
    return { left: outL, right: outR, limited: false };
  }
  const { gain, ranges } = limited;
  for (let i = 0; i < n; i++) { outL[i] = left[i] * pre; outR[i] = right[i] * pre; }
  for (const [lo, hi] of ranges) {
    for (let i = lo; i <= hi; i++) {
      outL[i] *= gain[i];
      outR[i] *= gain[i];
    }
  }
  return { left: outL, right: outR, limited: true, ranges };
}

function scaleInPlace(out, factor) {
  const { left, right } = out;
  for (let i = 0; i < left.length; i++) { left[i] *= factor; right[i] *= factor; }
}

/**
 * 母带：响度归一 + 真峰值限制，全程内存。
 * target：{ loudness: LUFS（默认 −14）, truePeak: dBTP（默认 −1） }
 * 返回 { left, right, passes, integrated, truePeak, silent, ceilingDb, gainDb, diagnostics }
 */
export function master(stereo, options = {}) {
  const {
    loudness = -14, truePeak = -1, sampleRate = 48000, oversample = OVERSAMPLE, tapsPerPhase = TAPS_PER_PHASE,
    lookahead = LOOKAHEAD, ceilingDb: fixedCeilingDb, gainDb: fixedGainDb,
  } = options;
  if (!Number.isFinite(loudness) || !Number.isFinite(truePeak)) {
    throw new RangeError(`audio.loudness、audio.truePeak 必须是有限数，给的是 ${loudness} 与 ${truePeak}`);
  }
  validatePeakOptions(oversample, tapsPerPhase);
  if (fixedCeilingDb !== undefined && !Number.isFinite(fixedCeilingDb)) throw new RangeError('ceilingDb 必须是有限数');
  if (fixedGainDb !== undefined && !Number.isFinite(fixedGainDb)) throw new RangeError('gainDb 必须是有限数');
  if (!Number.isFinite(sampleRate) || sampleRate < 1000) {
    throw new RangeError(`采样率必须是有限正数且至少为 1000 Hz，给的是 ${sampleRate}`);
  }
  if (!Number.isInteger(lookahead) || lookahead < 0) {
    throw new Error(`lookahead 必须是非负整数，给的是 ${lookahead}`);
  }
  const { left, right } = stereo ?? {};
  assertStereo(left, right);
  const n = left.length;
  const defaultMeter = oversample === OVERSAMPLE && tapsPerPhase === TAPS_PER_PHASE;
  const inputPeaks = defaultMeter ? stereoPeaks(left, right) : null;
  const inputPeak = inputPeaks?.samplePeak ?? samplePeak(left, right);
  let ceilingDb = fixedCeilingDb ?? truePeak - LIMITER_MARGIN_DB;
  let ceiling = dbToLin(ceilingDb);
  const diagnostics = [];
  const clampDiagnostic = (requestedDb) => {
    const message = `增益 ${requestedDb.toFixed(2)} dB 超过上限 ${MAX_GAIN_DB} dB，按上限处理`;
    const existing = diagnostics.find((d) => d.code === 'AUDIO_GAIN_CLAMPED');
    if (existing) { existing.requestedDb = requestedDb; existing.appliedDb = MAX_GAIN_DB; existing.message = message; }
    else diagnostics.push({ code: 'AUDIO_GAIN_CLAMPED', requestedDb, appliedDb: MAX_GAIN_DB, message });
  };

  if (n === 0 || inputPeak === 0) {
    const out = { left: Float32Array.from(left), right: Float32Array.from(right) };
    return {
      ...out, passes: [{ step: 'measure', gainDb: 0, integrated: -Infinity, truePeak: -Infinity }],
      integrated: -Infinity, truePeak: -Infinity, silent: true, ceilingDb, gainDb: 0, diagnostics,
    };
  }

  const inputBlocks = computeBlockEnergies(left, right, sampleRate);
  const inputLoudness = gatedLoudnessFromEnergies(inputBlocks);
  const tpOptions = { oversample, tapsPerPhase };
  const inputTruePeak = inputPeaks ? 20 * Math.log10(inputPeaks.truePeak) : truePeakDb(left, right, tpOptions);
  const passes = [{ step: 'measure', gainDb: 0, integrated: inputLoudness, truePeak: inputTruePeak }];
  let gainDb;
  if (fixedGainDb !== undefined) {
    gainDb = fixedGainDb;
  } else if (Number.isFinite(inputLoudness)) {
    gainDb = loudness - inputLoudness;
  } else {
    gainDb = 0;
    diagnostics.push({
      code: 'AUDIO_LOUDNESS_UNMEASURABLE',
      message: '输入不足一个 400 ms 响度窗口或全部低于 −70 LUFS 绝对门限，积分响度量不出来，增益取 0 dB',
      samples: n,
    });
  }
  if (gainDb > MAX_GAIN_DB) {
    clampDiagnostic(gainDb);
    gainDb = MAX_GAIN_DB;
  }

  const tpTarget = truePeak - TRIM_GUARD_DB;
  const ceilingCap = truePeak - CEILING_HEADROOM_DB;
  let out = null;
  let measured = -Infinity;
  let peak = -Infinity;
  let pendingTrim = 0;
  let outputBlocks;
  let lastTrimmedGain;
  let lastGain;
  let lastLevel;
  let limitedPeak;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const pre = dbToLin(gainDb);
    out = null;
    if (inputPeak * pre <= ceiling) {
      outputBlocks = inputBlocks;
      measured = gatedLoudnessFromEnergies(inputBlocks, 10 ** (gainDb / 10));
      peak = inputTruePeak + gainDb;
    } else {
      out = render(left, right, gainDb, ceiling, lookahead, inputPeak);
      outputBlocks = computeBlockEnergies(out.left, out.right, sampleRate);
      measured = gatedLoudnessFromEnergies(outputBlocks);
      if (defaultMeter) {
        limitedPeak ??= limitedPeakMeter(left, right);
        peak = limitedPeak(out, pre);
      } else {
        peak = truePeakDb(out.left, out.right, tpOptions);
      }
    }
    passes.push({ step: `limit-${round}`, gainDb, integrated: measured, truePeak: peak });
    pendingTrim = peak - tpTarget > FLOAT32_GAIN_ULP_DB ? peak - tpTarget : 0;
    if (round === MAX_ROUNDS || fixedGainDb !== undefined || !Number.isFinite(measured)) break;
    // 回缩量提前并入响度目标：身体收敛到 目标+回缩量，循环结束后的整体回缩正好把响度带回目标。
    const level = pendingTrim > 0
      ? gatedLoudnessFromEnergies(outputBlocks, 10 ** (((out?.limited ? 0 : gainDb) - pendingTrim) / 10))
      : measured;
    if (!Number.isFinite(level)) break;
    const trimmedGain = gainDb - pendingTrim;
    if (!out && pendingTrim > 0 && Math.abs(trimmedGain - lastTrimmedGain) <= 1e-4
        && Math.abs(level - lastLevel) <= 1e-4) break;
    lastTrimmedGain = !out && pendingTrim > 0 ? trimmedGain : undefined;
    const error = loudness - level;
    if (Math.abs(error) <= CONVERGE_LU) break;
    if (gainDb >= MAX_GAIN_DB && error > 0) break;
    if (out?.limited && pendingTrim > 0.05) {
      ceilingDb -= pendingTrim;
      ceiling = dbToLin(ceilingDb);
      lastGain = undefined;
    } else if (fixedCeilingDb === undefined && round >= 3 && error > 0.5 && out?.limited
        && peak >= ceilingDb - CEILING_HEADROOM_DB && ceilingDb < ceilingCap - 1e-9) {
      const headroom = Math.min(ceilingCap - ceilingDb, CEILING_HEADROOM_DB);
      ceilingDb += headroom;
      ceiling *= dbToLin(headroom);
    }
    const slope = lastGain === undefined ? 1 : (level - lastLevel) / (gainDb - lastGain);
    const next = gainDb + error / (slope > 0.1 && slope < 1 ? slope : 1);
    lastLevel = level;
    lastGain = gainDb;
    if (next > MAX_GAIN_DB) clampDiagnostic(next);
    gainDb = Math.min(MAX_GAIN_DB, next);
  }

  let integrated = measured;
  let truePeakOut = peak;
  if (!out) out = render(left, right, gainDb, ceiling, lookahead, inputPeak);
  if (pendingTrim > 0) {
    gainDb -= pendingTrim;
    ceilingDb -= pendingTrim;
    scaleInPlace(out, dbToLin(-pendingTrim));
    integrated = gatedLoudnessFromEnergies(outputBlocks, 10 ** ((out.limited ? -pendingTrim : gainDb) / 10));
    truePeakOut = peak - pendingTrim;
    passes.push({ step: 'true-peak-trim', gainDb, integrated, truePeak: truePeakOut });
  }
  return { left: out.left, right: out.right, passes, integrated, truePeak: truePeakOut, silent: false, ceilingDb, gainDb, diagnostics };
}
