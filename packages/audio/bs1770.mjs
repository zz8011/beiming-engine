// ITU-R BS.1770-4 响度计 + 4 倍过采样多相 FIR 真峰值检测，纯内存、零外部依赖。
//
// 口径：
//   响度：两级精确双二阶 IIR K-weighting（预滤波 high-shelf + RLB high-pass），
//         400 ms 窗口、75% 重叠（步进 100 ms），绝对门限 −70 LUFS、相对门限 −10 LU。
//   真峰值：把每个声道按 4 倍过采样的多相 FIR 重建后在重建信号上取最大绝对值（dBTP）。
//         滤波器是 BS.1770-4 Annex 2 的 48 总抽头（每相位 12 抽头 × 4 相位）结构；相位 0 恒等于原样本。
//   立体声权重：左右声道各 1.0（BS.1770-4 表 1 的 L / R）。
//
// 性能：
//   真峰值把三个非零相位（1/4、2/4、3/4）的系数摊平成标量常量，热循环里是 3×11 次乘加的完全手工展开，
//   没有任何分支与内层循环；越界样本由两侧各 6 个零的填充缓冲吸收，所以首尾边界与中间走同一条无分支主循环。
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

function assertSampleRate(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error(`采样率必须是有限正数，给的是 ${sampleRate}`);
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
 * 插值用多相 FIR：每个相位 tapsPerPhase 个抽头，窗函数是 Kaiser。
 * 相位 p 的输出落在采样点 i + p / oversample 处；相位 0 恒等于原样本。
 */
export function designPolyphase(oversample = OVERSAMPLE, tapsPerPhase = TAPS_PER_PHASE, beta = KAISER_BETA) {
  if (!Number.isInteger(oversample) || oversample < 1) throw new Error(`过采样倍数必须是正整数，给的是 ${oversample}`);
  if (!Number.isInteger(tapsPerPhase) || tapsPerPhase < 4 || tapsPerPhase % 2 !== 0) {
    throw new Error(`每个相位的抽头数必须是不小于 4 的偶数，给的是 ${tapsPerPhase}`);
  }
  const half = tapsPerPhase / 2;
  const i0beta = besselI0(beta);
  const phases = [];
  for (let p = 0; p < oversample; p++) {
    const h = new Float64Array(tapsPerPhase);
    let sum = 0;
    for (let m = -half; m < half; m++) {
      const t = m - p / oversample;
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const r = (2 * t) / tapsPerPhase;
      const win = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0beta;
      h[m + half] = sinc * win;
      sum += h[m + half];
    }
    for (let j = 0; j < tapsPerPhase; j++) h[j] /= sum;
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
    v = { phases, half: tapsPerPhase / 2, bound };
    PHASE_CACHE.set(key, v);
  }
  return v;
}

// ── 快速核：BS.1770-4 Annex 2 的 4× / 12 抽头，完全手工展开 ──────────────────────
const FAST_HALF = TAPS_PER_PHASE / 2;
/** 剪枝块大小：8 个样本一块，局部上界够紧，稠密宽带信号也能剪掉绝大部分块。 */
const FAST_BLOCK_SHIFT = 3;
const FAST_BLOCK_SIZE = 1 << FAST_BLOCK_SHIFT;
let FAST_KERNEL = null;

/** 三个非零相位的系数；首抽头被 Kaiser 窗截成精确 0，热循环里少一次乘加。 */
function fastKernel() {
  if (FAST_KERNEL === null) {
    const { phases, bound } = polyphase(OVERSAMPLE, TAPS_PER_PHASE);
    const ok = phases.length === OVERSAMPLE
      && phases[1][0] === 0 && phases[2][0] === 0 && phases[3][0] === 0;
    FAST_KERNEL = ok ? { p1: phases[1], p2: phases[2], p3: phases[3], bound } : false;
  }
  return FAST_KERNEL;
}

/** 复用的填充缓冲：两侧各 FAST_HALF 个零，中间是当前声道。 */
let scratch = new Float64Array(0);
function paddedBuffer(n) {
  const need = n + 2 * FAST_HALF;
  if (scratch.length < need) scratch = new Float64Array(need);
  return scratch;
}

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

function truePeakFast(left, right, label) {
  const K = fastKernel();
  const n = left.length;
  const a1 = K.p1, a2 = K.p2, a3 = K.p3;
  const c11 = a1[1], c12 = a1[2], c13 = a1[3], c14 = a1[4], c15 = a1[5], c16 = a1[6];
  const c17 = a1[7], c18 = a1[8], c19 = a1[9], c110 = a1[10], c111 = a1[11];
  const c21 = a2[1], c22 = a2[2], c23 = a2[3], c24 = a2[4], c25 = a2[5], c26 = a2[6];
  const c27 = a2[7], c28 = a2[8], c29 = a2[9], c210 = a2[10], c211 = a2[11];
  const c31 = a3[1], c32 = a3[2], c33 = a3[3], c34 = a3[4], c35 = a3[5], c36 = a3[6];
  const c37 = a3[7], c38 = a3[8], c39 = a3[9], c310 = a3[10], c311 = a3[11];
  const bound = K.bound;

  const channels = right === left ? [left] : [left, right];
  const nb = Math.max(1, Math.ceil(n / FAST_BLOCK_SIZE));
  const maxima = channels.map((x, ch) => blockMaximaInto(x, `${label}[${ch}]`, FAST_BLOCK_SHIFT, FAST_BLOCK_SIZE));
  let peak = 0;
  for (const bm of maxima) for (let b = 0; b < nb; b++) if (bm[b] > peak) peak = bm[b];

  const last = n >= 2 ? n - 2 : 0;
  for (let ch = 0; ch < channels.length; ch++) {
    const x = channels[ch];
    const bm = maxima[ch];
    const buf = paddedBuffer(n);
    for (let i = 0; i < FAST_HALF; i++) buf[i] = 0;
    for (let i = 0; i < n; i++) buf[FAST_HALF + i] = x[i];
    for (let i = FAST_HALF + n, end = 2 * FAST_HALF + n; i < end; i++) buf[i] = 0;
    for (let b = 0; b < nb; b++) {
      // 块内任一位置的抽头窗口最多跨到相邻 1 个块（12 抽头 < 8×2）；整块都不可能刷新峰值就整块跳过。
      let local = bm[b];
      if (b > 0 && bm[b - 1] > local) local = bm[b - 1];
      if (b + 1 < nb && bm[b + 1] > local) local = bm[b + 1];
      if (local * bound <= peak) continue;
      const from = b * FAST_BLOCK_SIZE;
      let to = from + FAST_BLOCK_SIZE - 1;
      if (to > last) to = last;
      for (let i = from; i <= to; i++) {
        const o = i;
        const y1 = c11 * buf[o + 1] + c12 * buf[o + 2] + c13 * buf[o + 3] + c14 * buf[o + 4] + c15 * buf[o + 5]
          + c16 * buf[o + 6] + c17 * buf[o + 7] + c18 * buf[o + 8] + c19 * buf[o + 9] + c110 * buf[o + 10] + c111 * buf[o + 11];
        const y2 = c21 * buf[o + 1] + c22 * buf[o + 2] + c23 * buf[o + 3] + c24 * buf[o + 4] + c25 * buf[o + 5]
          + c26 * buf[o + 6] + c27 * buf[o + 7] + c28 * buf[o + 8] + c29 * buf[o + 9] + c210 * buf[o + 10] + c211 * buf[o + 11];
        const y3 = c31 * buf[o + 1] + c32 * buf[o + 2] + c33 * buf[o + 3] + c34 * buf[o + 4] + c35 * buf[o + 5]
          + c36 * buf[o + 6] + c37 * buf[o + 7] + c38 * buf[o + 8] + c39 * buf[o + 9] + c310 * buf[o + 10] + c311 * buf[o + 11];
        const m1 = y1 < 0 ? -y1 : y1;
        const m2 = y2 < 0 ? -y2 : y2;
        const m3 = y3 < 0 ? -y3 : y3;
        if (m1 > peak) peak = m1;
        if (m2 > peak) peak = m2;
        if (m3 > peak) peak = m3;
      }
    }
  }
  return peak;
}

/** 通用核：任意过采样倍数 / 抽头数，窗口外按 0 处理。 */
function truePeakGeneric(x, oversample, tapsPerPhase, label) {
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
  const reach = Math.ceil(half / blockSize);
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
        for (let m = -half; m < half; m++) {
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
  if (!left || !right) throw new Error('真峰值需要左右两个声道');
  if (oversample === OVERSAMPLE && tapsPerPhase === TAPS_PER_PHASE && fastKernel()
      && left.length === right.length) {
    return truePeakFast(left, right, '声道');
  }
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
  const n = Math.min(left.length, right.length);
  const hop = Math.round(sampleRate / 10);
  if (hop <= 0) throw new Error(`采样率 ${sampleRate} 太小，凑不出 100 ms 子块`);
  const nSub = Math.floor(n / hop);
  const sub = new Float64Array(nSub);
  const [f1, f2] = kWeightingFilters(sampleRate);
  const b10 = f1.b0, b11 = f1.b1, b12 = f1.b2, a11 = f1.a1, a12 = f1.a2;
  const b20 = f2.b0, b21 = f2.b1, b22 = f2.b2, a21 = f2.a1, a22 = f2.a2;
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
        const y2 = b20 * y1 + l3;
        l3 = b21 * y1 - a21 * y2 + l4;
        l4 = b22 * y1 - a22 * y2;
        e += y2 * y2;
      }
      sub[base / hop] = 2 * e;
    }
    throwIfDirty(bad, left, '左声道');
  } else {
    let l1 = 0, l2 = 0, l3 = 0, l4 = 0, r1 = 0, r2 = 0, r3 = 0, r4 = 0, badL = 0, badR = 0;
    for (let base = 0; base < total; base += hop) {
      let e = 0;
      for (let i = base, end = base + hop; i < end; i++) {
        const vl = left[i], vr = right[i];
        badL += vl - vl;
        badR += vr - vr;
        const yl1 = b10 * vl + l1;
        l1 = b11 * vl - a11 * yl1 + l2;
        l2 = b12 * vl - a12 * yl1;
        const yl2 = b20 * yl1 + l3;
        l3 = b21 * yl1 - a21 * yl2 + l4;
        l4 = b22 * yl1 - a22 * yl2;
        const yr1 = b10 * vr + r1;
        r1 = b11 * vr - a11 * yr1 + r2;
        r2 = b12 * vr - a12 * yr1;
        const yr2 = b20 * yr1 + r3;
        r3 = b21 * yr1 - a21 * yr2 + r4;
        r4 = b22 * yr1 - a22 * yr2;
        e += yl2 * yl2 + yr2 * yr2;
      }
      sub[base / hop] = e;
    }
    throwIfDirty(badL, left, '左声道');
    throwIfDirty(badR, right, '右声道');
  }
  // 循环只覆盖 nSub 个完整子块；不足一个子块的尾巴、以及两个声道长度不等多出来的部分，单独扫一遍。
  if (left.length > total) assertFinite(left.subarray(total), '左声道');
  if (right.length > total) assertFinite(right.subarray(total), '右声道');
  return { sub, hop };
}

/**
 * 积分响度（LUFS）。不足一个 400 ms 窗口、或全部被门限挡掉的输入返回 −Infinity。
 */
export function integratedLoudness(left, right, sampleRate = 48000) {
  const { sub, hop } = weightedSubBlocks(left, right, sampleRate);
  const nBlocks = sub.length - 3;
  if (nBlocks <= 0) return -Infinity;
  const norm = 4 * hop;
  const energy = new Float64Array(nBlocks);
  for (let j = 0; j < nBlocks; j++) {
    energy[j] = (sub[j] + sub[j + 1] + sub[j + 2] + sub[j + 3]) / norm;
  }
  let sumAbs = 0, countAbs = 0;
  for (let j = 0; j < nBlocks; j++) {
    const l = LOUDNESS_OFFSET + 10 * Math.log10(energy[j]);
    if (l > ABS_GATE_LUFS) { sumAbs += energy[j]; countAbs++; }
  }
  if (countAbs === 0) return -Infinity;
  const relGate = LOUDNESS_OFFSET + 10 * Math.log10(sumAbs / countAbs) + REL_GATE_LU;
  let sumRel = 0, countRel = 0;
  for (let j = 0; j < nBlocks; j++) {
    const l = LOUDNESS_OFFSET + 10 * Math.log10(energy[j]);
    if (l > ABS_GATE_LUFS && l > relGate) { sumRel += energy[j]; countRel++; }
  }
  if (countRel === 0) return -Infinity;
  return LOUDNESS_OFFSET + 10 * Math.log10(sumRel / countRel);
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
