// ITU-R BS.1770-4 响度计 + 4 倍过采样多相 FIR 真峰值检测，纯内存、零外部依赖。
//
// 口径：
//   响度：两级精确双二阶 IIR K-weighting（预滤波 high-shelf + RLB high-pass），
//         400 ms 窗口、75% 重叠（步进 100 ms），绝对门限 −70 LUFS、相对门限 −10 LU。
//   真峰值：把每个声道按 4 倍过采样的多相 FIR 重建后在重建信号上取最大绝对值（dBTP）。
//         默认核采用 ITU-R BS.1770-4 Annex 2 的 48 抽头示例，0/3、1/2 两对相位互逆。
//   立体声权重：左右声道各 1.0（BS.1770-4 表 1 的 L / R）。
//
// 性能：
//   真峰值直接在原声道上做对称卷积；起点镜像延拓，末端零延拓。
//   再叠加块级上界剪枝：块最大值 × 系数绝对值和 ≤ 当前峰值时整块跳过。
//   K-weighting 把两个声道交错进同一个循环，两条 IIR 依赖链并行跑，打破单声道的延迟瓶颈。
//
// 校验：公开入口一律 Fail-Closed——采样率必须是有限正数，任何声道样本出现 NaN / ±Infinity 立即抛错，
//       不返回 −Infinity、不返回 silent、不让脏值流进输出。
const dbToLin = (db) => 10 ** (db / 20);
const linToDb = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

const ABS_GATE_LUFS = -70;
const REL_GATE_LU = -10;
const LOUDNESS_OFFSET = -0.691;

/** BS.1770-4 Annex 2：4 倍过采样。 */
export const OVERSAMPLE = 4;
/** BS.1770-4 Annex 2：每相位 12 抽头，4 个相位合计 48 抽头。 */
export const TAPS_PER_PHASE = 12;
const KAISER_BETA = 8.6;
const ANNEX_PHASE_0 = [0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875, 0.1373291015625,
  0.97216796875, -0.102294921875, 0.047607421875, -0.026611328125, 0.014892578125, -0.00830078125];
const ANNEX_PHASE_1 = [-0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625, 0.465087890625,
  0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375];

function assertSampleRate(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate < 1000) {
    throw new RangeError(`采样率必须是有限正数且至少为 1000 Hz，给的是 ${sampleRate}`);
  }
}

/** 有限性检查用 `(v - v) !== 0`：NaN 与 ±Infinity 都命中，零开销且无分支。 */
function assertFinite(x, label) {
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (v - v !== 0) throw new Error(`${label} 在样本 ${i} 处不是有限数（${v}）`);
  }
}

/** 热循环里只用无分支的 `bad += v - v` 累加脏值，循环外再定位并抛错。 */
function throwIfDirty(bad, x, label) {
  if (bad - bad === 0) return;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (v - v !== 0) throw new Error(`${label} 在样本 ${i} 处不是有限数（${v}）`);
  }
  throw new Error(`${label} 含非有限样本`);
}

/** 第一级：high-shelf（BS.1770-4 §2.1 的模拟原型，48 kHz 下与标准系数表一致到 1e-5） */
function shelfFilter(sampleRate) {
  const f0 = 1681.974450955533;
  const gainDb = 3.999843853973347;
  const q = 0.7071752369554196;
  const k = Math.tan((Math.PI * f0) / sampleRate);
  const vh = 10 ** (gainDb / 20);
  const vb = vh ** 0.4996667741545416;
  const a0 = 1 + k / q + k * k;
  return {
    b0: (vh + (vb * k) / q + k * k) / a0,
    b1: (2 * (k * k - vh)) / a0,
    b2: (vh - (vb * k) / q + k * k) / a0,
    a1: (2 * (k * k - 1)) / a0,
    a2: (1 - k / q + k * k) / a0,
  };
}

/** 第二级：RLB high-pass */
function rlbFilter(sampleRate) {
  const f0 = 38.13547087602444;
  const q = 0.5003270373238773;
  const k = Math.tan((Math.PI * f0) / sampleRate);
  const a0 = 1 + k / q + k * k;
  return { b0: 1, b1: -2, b2: 1, a1: (2 * (k * k - 1)) / a0, a2: (1 - k / q + k * k) / a0 };
}

/** K-weighting 两级滤波器系数 */
export function kWeightingFilters(sampleRate = 48000) {
  assertSampleRate(sampleRate);
  return [shelfFilter(sampleRate), rlbFilter(sampleRate)];
}

function besselI0(x) {
  let sum = 1, term = 1;
  for (let i = 1; i < 64; i++) {
    term *= (x / (2 * i)) ** 2;
    sum += term;
    if (term < sum * 1e-17) break;
  }
  return sum;
}

/**
 * 默认返回 Annex 2 的四相系数副本；显式指定 beta 或其他尺寸时生成 Kaiser 窗插值核。
 */
export function designPolyphase(oversample = OVERSAMPLE, tapsPerPhase = TAPS_PER_PHASE, beta) {
  validatePeakOptions(oversample, tapsPerPhase);
  if (beta === undefined && oversample === 4 && tapsPerPhase === 12) {
    return [Float64Array.from(ANNEX_PHASE_0), Float64Array.from(ANNEX_PHASE_1),
      Float64Array.from(ANNEX_PHASE_1).reverse(), Float64Array.from(ANNEX_PHASE_0).reverse()];
  }
  if (beta === undefined) beta = KAISER_BETA;
  if (!Number.isFinite(beta) || beta < 0) throw new RangeError(`beta 必须是有限非负数，给的是 ${beta}`);
  return kaiserPhases(oversample, tapsPerPhase, beta);
}

export function validatePeakOptions(oversample, tapsPerPhase) {
  if (!Number.isSafeInteger(oversample) || oversample < 1) throw new RangeError(`过采样倍数必须是正整数，给的是 ${oversample}`);
  if (!Number.isSafeInteger(tapsPerPhase) || tapsPerPhase < 1) throw new RangeError(`每个相位的抽头数必须是正整数，给的是 ${tapsPerPhase}`);
}

function kaiserPhases(oversample, tapsPerPhase, beta) {
  const half = tapsPerPhase / 2;
  const centered = oversample === 4 && tapsPerPhase === 12;
  const center = centered ? 5 : Math.floor(half);
  const i0beta = besselI0(beta);
  const phases = [];
  for (let p = 0; p < oversample; p++) {
    const h = new Float64Array(tapsPerPhase);
    let sum = 0;
    for (let index = 0; index < tapsPerPhase; index++) {
      const t = index - center - p / oversample;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const r = (2 * t) / tapsPerPhase;
      const win = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0beta;
      h[index] = sinc * win;
      sum += h[index];
    }
    if (!sum || p === 0) { h.fill(0); h[center] = 1; sum = 1; }
    for (let j = 0; j < tapsPerPhase; j++) h[j] /= sum;
    if (centered && p) {
      const moment = h.reduce((total, coefficient, index) => total + coefficient * (index - center - p / oversample) ** 2, 0);
      const correction = moment / 60;
      h[0] -= correction;
      h[11] -= correction;
      h[5] += correction;
      h[6] += correction;
    }
    phases.push(h);
  }
  return phases;
}

const PHASE_CACHE = new Map();
function polyphase(oversample, tapsPerPhase) {
  const key = `${oversample}:${tapsPerPhase}`;
  let v = PHASE_CACHE.get(key);
  if (!v) {
    const phases = designPolyphase(oversample, tapsPerPhase);
    let bound = 0;
    for (const h of phases) {
      let s = 0;
      for (let j = 0; j < h.length; j++) s += Math.abs(h[j]);
      if (s > bound) bound = s;
    }
    v = { phases, half: oversample === 4 && tapsPerPhase === 12 ? 5 : Math.floor(tapsPerPhase / 2), bound };
    if (PHASE_CACHE.size >= 32) PHASE_CACHE.delete(PHASE_CACHE.keys().next().value);
    PHASE_CACHE.set(key, v);
  }
  return v;
}

// ── 快速核：BS.1770-4 Annex 2 的 4× / 12 抽头，完全手工展开 ──────────────────────
const fast = polyphase(4, 12);
function fold(phase, sign) {
  return Array.from({ length: 6 }, (_, index) => (phase[index] + sign * phase[11 - index]) / 2);
}
const even = fold(fast.phases[0], 1), odd = fold(fast.phases[0], -1);
const innerEven = fold(fast.phases[1], 1), innerOdd = fold(fast.phases[1], -1);

/** 块最大值；顺带做有限性校验（Math.abs 不会把 NaN / ±Infinity 变成有限数）。 */
function blockMaximaInto(x, label, shift, blockSize) {
  const n = x.length;
  const nb = Math.max(1, Math.ceil(n / blockSize));
  const bm = new Float64Array(nb);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    bad += a - a;
    const b = i >> shift;
    if (a > bm[b]) bm[b] = a;
  }
  throwIfDirty(bad, x, label);
  return bm;
}

const tailBound = phase => phase.reduce((total, value, index) => total + (index === 5 || index === 6 ? 0 : Math.abs(value)), 0);
const outerTail = tailBound(fast.phases[0]), innerTail = tailBound(fast.phases[1]);

// 交付参考计量还使用 Kaiser 窗 32 抽头（FFmpeg swresample 的默认 filter_size=32、kaiser_beta=9）。
// 用剩余抽头的 L1 上界提前排除不可能改写真峰值的点，只对候选点完整重建。
const deliveryPhases = [0.25, 0.5, 0.75].map(fraction => {
  const taps = Float64Array.from({ length: 32 }, (_, tap) => {
    const offset = tap - 15 - fraction;
    return Math.sin(Math.PI * offset) / (Math.PI * offset) * besselI0(9 * Math.sqrt(1 - (offset / 16) ** 2));
  });
  const sum = taps.reduce((total, tap) => total + tap, 0);
  return taps.map(tap => tap / sum);
});
const deliveryError = Math.max(...deliveryPhases.map((phase, index) =>
  phase.reduce((sum, tap, offset) => {
    const left = fast.phases[3 - index][offset - 10] ?? 0;
    const right = fast.phases[2 - index][offset - 10] ?? 0;
    return sum + Math.abs(tap - (left + right) / 2);
  }, 0)));

const halfCenter = deliveryPhases[1][15], halfNeighbor = deliveryPhases[1][14];
const previewBounds = [fast.phases[0], fast.phases[1], deliveryPhases[0], deliveryPhases[1]].map(phase => {
  const center = phase.length / 2;
  const scale = Math.min(phase[center - 1], phase[center]) / halfCenter;
  const residual = phase.reduce((total, tap, index) => {
    const distance = Math.abs(index - center + 0.5);
    const preview = distance === 0.5 ? halfCenter : distance === 1.5 ? halfNeighbor : 0;
    return total + Math.abs(tap - scale * preview);
  }, 0);
  return { scale, residual };
});

function deliveryPeak(channel, index, peak) {
  for (const phase of deliveryPhases) {
    let sum = 0;
    for (let tap = 0; tap < 32; tap++) sum += phase[tap] * (channel[Math.abs(index + tap - 15)] ?? 0);
    peak = Math.max(peak, Math.abs(sum));
  }
  return peak;
}

function interiorPeak(channel, start, end, peak, raw) {
  const errorBound = deliveryError * raw;
  const outerBound = outerTail * raw + errorBound, innerBound = innerTail * raw + errorBound;
  let threshold = Infinity;
  for (const { residual, scale } of previewBounds) threshold = Math.min(threshold, (peak - raw * residual) / scale);
  for (let index = start; index < end; index++) {
    const s5 = channel[index] + channel[index + 1], s4 = channel[index - 1] + channel[index + 2];
    if (Math.abs(halfCenter * s5 + halfNeighbor * s4) <= threshold) continue;
    const d5 = channel[index] - channel[index + 1];
    const centerEven = even[5] * s5, centerOdd = odd[5] * d5;
    const innerSum = innerEven[5] * s5, innerDifference = innerOdd[5] * d5;
    if (Math.abs(centerEven) + Math.abs(centerOdd) + outerBound <= peak
        && Math.abs(innerSum) + Math.abs(innerDifference) + innerBound <= peak) continue;
    const s0 = channel[index - 5] + channel[index + 6], d0 = channel[index - 5] - channel[index + 6];
    const s1 = channel[index - 4] + channel[index + 5], d1 = channel[index - 4] - channel[index + 5];
    const s2 = channel[index - 3] + channel[index + 4], d2 = channel[index - 3] - channel[index + 4];
    const s3 = channel[index - 2] + channel[index + 3], d3 = channel[index - 2] - channel[index + 3];
    const d4 = channel[index - 1] - channel[index + 2];
    const average = even[0]*s0 + even[1]*s1 + even[2]*s2 + even[3]*s3 + even[4]*s4 + centerEven;
    const difference = odd[0]*d0 + odd[1]*d1 + odd[2]*d2 + odd[3]*d3 + odd[4]*d4 + centerOdd;
    const innerAverage = innerEven[0]*s0 + innerEven[1]*s1 + innerEven[2]*s2 + innerEven[3]*s3 + innerEven[4]*s4 + innerSum;
    const innerDelta = innerOdd[0]*d0 + innerOdd[1]*d1 + innerOdd[2]*d2 + innerOdd[3]*d3 + innerOdd[4]*d4 + innerDifference;
    peak = Math.max(peak, Math.abs(innerAverage) + Math.abs(innerDelta), Math.abs(average) + Math.abs(difference));
    if (Math.max(Math.abs(innerAverage), (Math.abs(average + innerAverage) + Math.abs(difference + innerDelta)) / 2) + errorBound > peak) {
      peak = deliveryPeak(channel, index, peak);
    }
  }
  return peak;
}

function edgePeak(channel, start, end, peak) {
  for (let index = start; index < end; index++) {
    peak = deliveryPeak(channel, index, peak);
    for (let phase = 0; phase < 4; phase++) {
      let value = 0;
      for (let tap = 0; tap < 12; tap++) value += fast.phases[phase][tap] * (channel[Math.abs(index - 5 + tap)] ?? 0);
      peak = Math.max(peak, Math.abs(value));
    }
  }
  return peak;
}

const PEAK_BLOCK_SIZE = 256;
function blockPeak(channel, start, end, peak, label, input) {
  let raw = 0;
  for (let index = start; index < end; index++) raw = Math.max(raw, Math.abs(channel[index]));
  if (!Number.isFinite(raw)) assertFinite(channel, label);
  if (input) input.samplePeak = Math.max(input.samplePeak, raw);
  peak = Math.max(peak, raw);
  for (let index = Math.max(0, start - 15); index < start; index++) raw = Math.max(raw, Math.abs(channel[index]));
  for (let index = end, limit = Math.min(end + 16, channel.length); index < limit; index++) raw = Math.max(raw, Math.abs(channel[index]));
  const stop = Math.min(end, channel.length - 1);
  if (raw * (fast.bound + deliveryError) > peak) {
    if (start < 5) peak = edgePeak(channel, start, Math.min(5, stop), peak);
    peak = interiorPeak(channel, Math.max(start, 5), Math.min(stop, channel.length - 6), peak, raw);
    peak = edgePeak(channel, Math.max(start, 5, channel.length - 6), stop, peak);
  }
  return peak;
}

export function stereoPeaks(left, right) {
  if (left.length !== right.length) throw new RangeError('真峰值需要等长声道');
  const input = { samplePeak: 0, truePeak: 0 };
  let peak = 0;
  for (const channel of left === right ? [left] : [left, right]) {
    for (let start = 0; start < channel.length; start += PEAK_BLOCK_SIZE) {
      peak = blockPeak(channel, start, Math.min(channel.length, start + PEAK_BLOCK_SIZE), peak, '声道', input);
    }
  }
  input.truePeak = peak;
  return input;
}

export function limitedPeakMeter(left, right) {
  const cached = new Float64Array(Math.ceil(left.length / PEAK_BLOCK_SIZE)).fill(-1);
  return (out, scale) => {
    let peak = 0, range = 0;
    for (let block = 0; block < cached.length; block++) {
      const start = block * PEAK_BLOCK_SIZE, end = Math.min(left.length, start + PEAK_BLOCK_SIZE);
      while (range < out.ranges.length && out.ranges[range][1] < start - 15) range++;
      if (range < out.ranges.length && out.ranges[range][0] < end + 16) {
        peak = blockPeak(out.left, start, end, peak, '左声道');
        peak = blockPeak(out.right, start, end, peak, '右声道');
      } else {
        if (cached[block] < 0) {
          const threshold = peak / scale;
          const first = blockPeak(left, start, end, threshold, '左声道');
          const local = left === right ? first : blockPeak(right, start, end, first, '右声道');
          if (local <= threshold) continue;
          cached[block] = local;
        }
        peak = Math.max(peak, scale * cached[block]);
      }
    }
    return linToDb(peak);
  };
}
/** 通用核：任意过采样倍数 / 抽头数，窗口外按 0 处理。 */
function truePeakGeneric(x, oversample, tapsPerPhase, label) {
  validatePeakOptions(oversample, tapsPerPhase);
  const n = x.length;
  if (n === 0) return 0;
  const { phases, half, bound } = polyphase(oversample, tapsPerPhase);
  const shift = 4;
  const blockSize = 1 << shift;
  const bm = blockMaximaInto(x, label, shift, blockSize);
  const nb = bm.length;
  let peak = 0;
  for (let b = 0; b < nb; b++) if (bm[b] > peak) peak = bm[b];
  if (oversample === 1) return peak;
  const reach = Math.ceil((tapsPerPhase - half) / blockSize);
  for (let b = 0; b < nb; b++) {
    let local = bm[b];
    for (let k = 1; k <= reach; k++) {
      if (b - k >= 0 && bm[b - k] > local) local = bm[b - k];
      if (b + k < nb && bm[b + k] > local) local = bm[b + k];
    }
    if (local * bound <= peak) continue;
    const from = b * blockSize;
    const to = Math.min(from + blockSize - 1, n - 2);
    for (let i = from; i <= to; i++) {
      for (let p = 1; p < oversample; p++) {
        const h = phases[p];
        let acc = 0;
        for (let m = -half; m < tapsPerPhase - half; m++) {
          const j = i + m;
          if (j < 0 || j >= n) continue;
          acc += x[j] * h[m + half];
        }
        const a = acc < 0 ? -acc : acc;
        if (a > peak) peak = a;
      }
    }
  }
  return peak;
}

/** 两声道真峰值（线性幅度） */
export function truePeakLinear(left, right, { oversample = OVERSAMPLE, tapsPerPhase = TAPS_PER_PHASE } = {}) {
  validatePeakOptions(oversample, tapsPerPhase);
  if (!left || !right) throw new Error('真峰值需要左右两个声道');
  if (oversample === OVERSAMPLE && tapsPerPhase === TAPS_PER_PHASE) {
    return stereoPeaks(left, right).truePeak;
  }
  if (left.length !== right.length) throw new RangeError('真峰值需要等长声道');
  const l = truePeakGeneric(left, oversample, tapsPerPhase, '左声道');
  const r = right === left ? l : truePeakGeneric(right, oversample, tapsPerPhase, '右声道');
  return l > r ? l : r;
}

/** 两声道真峰值（dBTP），全零返回 −Infinity */
export function truePeakDb(left, right, options = {}) {
  return linToDb(truePeakLinear(left, right, options));
}

/**
 * K-weighting 后按 100 ms 子块累加能量（左右声道相加）。
 * 返回 { sub, hop }：sub[b] 是第 b 个 100 ms 子块的两声道能量和。
 * 两个声道交错在同一个循环里，两条 IIR 依赖链并行推进；同一数组只算一次再翻倍。
 */
function weightedSubBlocks(left, right, sampleRate) {
  assertSampleRate(sampleRate);
  if (left.length !== right.length) throw new RangeError('积分响度需要等长声道');
  const n = left.length;
  const hop = Math.round(sampleRate / 10);
  const nSub = Math.floor(n / hop);
  const sub = new Float64Array(nSub);
  const [f1, f2] = kWeightingFilters(sampleRate);
  const b10 = f1.b0, b11 = f1.b1, b12 = f1.b2, a11 = f1.a1, a12 = f1.a2;
  const a21 = f2.a1, a22 = f2.a2;
  const total = nSub * hop;
  if (left === right) {
    let l1 = 0, l2 = 0, l3 = 0, l4 = 0, bad = 0;
    for (let base = 0; base < total; base += hop) {
      let e = 0;
      for (let i = base, end = base + hop; i < end; i++) {
        const v = left[i];
        bad += v - v;
        const y1 = b10 * v + l1;
        l1 = b11 * v - a11 * y1 + l2;
        l2 = b12 * v - a12 * y1;
        const y2 = y1 + l3;
        l3 = -2 * y1 - a21 * y2 + l4;
        l4 = y1 - a22 * y2;
        e += y2 * y2;
      }
      sub[base / hop] = 2 * e;
    }
    throwIfDirty(bad, left, '左声道');
  } else {
    const state = new Float64Array(8);
    for (let base = 0; base < total; base += hop) {
      const energy = stereoEnergy(left, right, base, base + hop, state, f1, f2);
      if (!Number.isFinite(energy)) { assertFinite(left, '左声道'); assertFinite(right, '右声道'); }
      sub[base / hop] = energy;
    }
  }
  // 循环只覆盖 nSub 个完整子块，单独校验尾部样本。
  if (left.length > total) assertFinite(left.subarray(total), '左声道');
  if (right.length > total) assertFinite(right.subarray(total), '右声道');
  return { sub, hop };
}

function stereoEnergy(left, right, start, end, state, shelf, rlb) {
  const { b0, b1, b2, a1, a2 } = shelf;
  const feedback1 = rlb.a1, feedback2 = rlb.a2;
  let l1 = state[0], l2 = state[1], l3 = state[2], l4 = state[3];
  let r1 = state[4], r2 = state[5], r3 = state[6], r4 = state[7];
  let energy = 0;
  for (let index = start; index < end; index++) {
    const vl = left[index], vr = right[index];
    const yl1 = b0 * vl + l1, yr1 = b0 * vr + r1;
    l1 = b1 * vl - a1 * yl1 + l2;
    r1 = b1 * vr - a1 * yr1 + r2;
    l2 = b2 * vl - a2 * yl1;
    r2 = b2 * vr - a2 * yr1;
    const yl2 = yl1 + l3, yr2 = yr1 + r3;
    l3 = -2 * yl1 - feedback1 * yl2 + l4;
    r3 = -2 * yr1 - feedback1 * yr2 + r4;
    l4 = yl1 - feedback2 * yl2;
    r4 = yr1 - feedback2 * yr2;
    energy += yl2 * yl2 + yr2 * yr2;
  }
  state[0] = l1; state[1] = l2; state[2] = l3; state[3] = l4;
  state[4] = r1; state[5] = r2; state[6] = r3; state[7] = r4;
  return energy;
}

/** 每个 400 ms 分析窗口的平均 K 加权能量。 */
export function computeBlockEnergies(left, right, sampleRate = 48000) {
  const { sub, hop } = weightedSubBlocks(left, right, sampleRate);
  const nBlocks = sub.length - 3;
  if (nBlocks <= 0) return new Float64Array(0);
  const norm = 4 * hop;
  const energy = new Float64Array(nBlocks);
  for (let j = 0; j < nBlocks; j++) {
    energy[j] = (sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / norm;
  }
  return energy;
}

export function gatedLoudnessFromEnergies(energy, energyScale = 1) {
  const absolute = 10 ** ((ABS_GATE_LUFS - LOUDNESS_OFFSET) / 10) / energyScale;
  let sumAbs = 0, countAbs = 0;
  for (const block of energy) {
    if (block > absolute) { sumAbs += block; countAbs++; }
  }
  if (countAbs === 0) return -Infinity;
  const threshold = Math.max(absolute, sumAbs / countAbs * 10 ** (REL_GATE_LU / 10));
  let sumRel = 0, countRel = 0;
  for (const block of energy) {
    if (block > threshold) { sumRel += block; countRel++; }
  }
  if (countRel === 0) return -Infinity;
  return LOUDNESS_OFFSET + 10 * Math.log10(sumRel / countRel * energyScale);
}

export function integratedLoudness(left, right, sampleRate = 48000) {
  return gatedLoudnessFromEnergies(computeBlockEnergies(left, right, sampleRate));
}

/** 一次量完：{ integrated: LUFS, truePeak: dBTP } */
export function measureLoudness(left, right, { sampleRate = 48000, oversample = OVERSAMPLE, tapsPerPhase = TAPS_PER_PHASE } = {}) {
  assertSampleRate(sampleRate);
  return {
    integrated: integratedLoudness(left, right, sampleRate),
    truePeak: truePeakDb(left, right, { oversample, tapsPerPhase }),
  };
}

export { dbToLin, linToDb, ABS_GATE_LUFS, REL_GATE_LU };
