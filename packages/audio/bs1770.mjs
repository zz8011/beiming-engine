// ITU-R BS.1770-4 响度计 + 4 倍过采样多相 FIR 真峰值检测，纯内存、零外部依赖。
//
// 口径：
//   响度：两级精确双二阶 IIR K-weighting（预滤波 high-shelf + RLB high-pass），
//         400 ms 窗口、75% 重叠（步进 100 ms），绝对门限 −70 LUFS、相对门限 −10 LU。
//   真峰值：把每个声道按 4 倍过采样的多相 FIR 重建后在重建信号上取最大绝对值（dBTP）。
//   立体声权重：左右声道各 1.0（BS.1770-4 表 1 的 L / R）。
//
// 性能：K-weighting 逐采样内联两级双二阶；真峰值用「块最大值上界 + 局部插值」剪枝，
//       只有可能刷新当前最大值的块才真正跑多相 FIR。

const dbToLin = (db) => 10 ** (db / 20);
const linToDb = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);

const ABS_GATE_LUFS = -70;
const REL_GATE_LU = -10;
const LOUDNESS_OFFSET = -0.691;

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
export function designPolyphase(oversample = 4, tapsPerPhase = 32, beta = 8.6) {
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

const BLOCK_SHIFT = 4;
const BLOCK_SIZE = 1 << BLOCK_SHIFT;

function blockMaxima(x) {
  const n = x.length;
  const nb = Math.max(1, Math.ceil(n / BLOCK_SIZE));
  const bm = new Float64Array(nb);
  for (let i = 0; i < n; i++) {
    const a = Math.abs(x[i]);
    const b = i >> BLOCK_SHIFT;
    if (a > bm[b]) bm[b] = a;
  }
  return bm;
}

/** 单声道真峰值（线性幅度）。窗口外的样本按 0 处理。 */
function truePeakChannel(x, oversample, tapsPerPhase) {
  const n = x.length;
  if (n === 0) return 0;
  const { phases, half, bound } = polyphase(oversample, tapsPerPhase);
  const bm = blockMaxima(x);
  const nb = bm.length;
  let peak = 0;
  for (let b = 0; b < nb; b++) if (bm[b] > peak) peak = bm[b];
  if (oversample === 1) return peak;
  const reach = Math.ceil(half / BLOCK_SIZE);
  for (let b = 0; b < nb; b++) {
    // 块内任一位置的抽头窗口最多跨到相邻 reach 个块；整块都不可能刷新峰值就整块跳过。
    let local = bm[b];
    for (let k = 1; k <= reach; k++) {
      if (b - k >= 0 && bm[b - k] > local) local = bm[b - k];
      if (b + k < nb && bm[b + k] > local) local = bm[b + k];
    }
    if (local * bound <= peak) continue;
    const from = b * BLOCK_SIZE;
    const to = Math.min(from + BLOCK_SIZE - 1, n - 2);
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
export function truePeakLinear(left, right, { oversample = 4, tapsPerPhase = 32 } = {}) {
  const l = truePeakChannel(left, oversample, tapsPerPhase);
  const r = right === left ? l : truePeakChannel(right, oversample, tapsPerPhase);
  return l > r ? l : r;
}

/** 两声道真峰值（dBTP），全零返回 −Infinity */
export function truePeakDb(left, right, options = {}) {
  return linToDb(truePeakLinear(left, right, options));
}

/**
 * K-weighting 后按 100 ms 子块累加能量（左右声道相加）。
 * 返回 { sub, hop }：sub[b] 是第 b 个 100 ms 子块的两声道能量和。
 */
function weightedSubBlocks(left, right, sampleRate) {
  const n = Math.min(left.length, right.length);
  const hop = Math.round(sampleRate / 10);
  if (hop <= 0) throw new Error(`采样率 ${sampleRate} 太小，凑不出 100 ms 子块`);
  const nSub = Math.floor(n / hop);
  const sub = new Float64Array(nSub);
  const [f1, f2] = kWeightingFilters(sampleRate);
  const { b0: b10, b1: b11, b2: b12, a1: a11, a2: a12 } = f1;
  const { b0: b20, b1: b21, b2: b22, a1: a21, a2: a22 } = f2;
  for (let ch = 0; ch < 2; ch++) {
    const x = ch === 0 ? left : right;
    let s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    for (let b = 0; b < nSub; b++) {
      let e = 0;
      const base = b * hop;
      for (let i = base, end = base + hop; i < end; i++) {
        const v = x[i];
        const y1 = b10 * v + s1;
        s1 = b11 * v - a11 * y1 + s2;
        s2 = b12 * v - a12 * y1;
        const y2 = b20 * y1 + s3;
        s3 = b21 * y1 - a21 * y2 + s4;
        s4 = b22 * y1 - a22 * y2;
        e += y2 * y2;
      }
      sub[b] += e;
    }
  }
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
export function measureLoudness(left, right, { sampleRate = 48000, oversample = 4, tapsPerPhase = 32 } = {}) {
  return {
    integrated: integratedLoudness(left, right, sampleRate),
    truePeak: truePeakDb(left, right, { oversample, tapsPerPhase }),
  };
}

export { dbToLin, linToDb, ABS_GATE_LUFS, REL_GATE_LU };
