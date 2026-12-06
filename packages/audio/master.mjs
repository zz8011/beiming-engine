// 内存单遍母带：闭式增益 + 零相位前瞻软限幅，零同步 FFmpeg 调用。
//
// 口径：
//   1. 先用 BS.1770-4 量输入的积分响度 I0，闭式增益 gainDb = 目标响度 − I0（响度量不出来时增益取 0 dB，不猜）。
//   2. 增益后做零相位前瞻软限幅：按采样点算出「需要多少增益才不越过天花板」，
//      取 ±L 窗口最小值再过一遍长度 ≤ L 的滑动平均，保证峰值处增益一定够用，且起控/释放都是平滑的。
//      中心对称处理，不引入延迟（输出与输入逐点对齐）。
//   3. 量限幅后的响度与 4 倍过采样真峰值，误差超过 0.05 LU 就用实测误差闭式修正增益重跑一遍（最多 10 轮，全在内存里）。
//      瞬态已经顶死天花板而响度还差很多时，每轮把天花板抬 0.3 dB 逐步使用预留余量（最多到目标真峰值 − 0.3 dB）。
//   4. 限幅在 48 kHz 采样域压的是采样峰值，采样点之间仍可能过冲：限幅生效时真峰值允许高出天花板至多 0.5 dB，
//      再超就把超出量折成整体回缩。回缩量提前并入响度目标（身体先收敛到 目标+回缩量，最后一遍整体缩放），
//      避免「回缩掉响度 → 增益补偿 → 真峰值又超」的来回振荡。最终真峰值严格 ≤ targetTruePeak − 0.25（给 AAC 再量化留头）。
//   全零静音原样返回（silent: true）。
import { integratedLoudness, truePeakDb } from './bs1770.mjs';

export const LIMITER_MARGIN_DB = 1.6;
/** 前瞻长度（采样点）。48 kHz 下 1 ms。 */
export const LOOKAHEAD = 48;
/** 响度量不出来或输入极轻时增益的上限，防止爆增益。 */
export const MAX_GAIN_DB = 40;
const CONVERGE_LU = 0.05;
const MAX_ROUNDS = 10;
/** 真峰值回缩余量：留给 AAC 等有损再编码的过冲头。 */
const TRIM_GUARD_DB = 0.25;
/** 限幅生效时，真峰值最多允许高出限幅天花板的分贝数（采样点间过冲）。 */
const TP_CEILING_GUARD_DB = 0.5;
/** 天花板逐步抬升的上限相对目标真峰值的距离。 */
const CEILING_HEADROOM_DB = 0.3;

const dbToLin = (db) => 10 ** (db / 20);

function assertStereo(left, right) {
  if (!left || !right || left.length !== right.length) {
    throw new Error(`母带输入必须是等长的左右声道，给的是 ${left?.length} 与 ${right?.length}`);
  }
}

function samplePeak(left, right) {
  let peak = 0;
  for (let i = 0; i < left.length; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  return peak;
}

/**
 * 零相位前瞻软限幅：返回每个采样点要乘的增益（已含前置增益）。
 * 峰值处的保证：窗口最小值覆盖 [i−L, i+L]，滑动平均的半径 ≤ L，所以峰值点上的平均增益 ≤ 该点需要的增益。
 */
function limiterGain(left, right, preGain, ceiling, lookahead) {
  const n = left.length;
  const need = new Float32Array(n);
  let limited = false;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(left[i]);
    const b = Math.abs(right[i]);
    const m = (a > b ? a : b) * preGain;
    if (m > ceiling) { need[i] = ceiling / m; limited = true; } else need[i] = 1;
  }
  if (!limited) return null;
  const w = 2 * lookahead + 1;
  const suf = new Float32Array(n);
  const pre = new Float32Array(n);
  for (let i = n - 1; i >= 0; i--) {
    suf[i] = i === n - 1 || (i + 1) % w === 0 ? need[i] : Math.min(need[i], suf[i + 1]);
  }
  for (let i = 0; i < n; i++) {
    pre[i] = i === 0 || i % w === 0 ? need[i] : Math.min(need[i], pre[i - 1]);
  }
  const wmin = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = i > lookahead ? i - lookahead : 0;
    const hi = i + lookahead < n ? i + lookahead : n - 1;
    const a = suf[lo], b = pre[hi];
    wmin[i] = a < b ? a : b;
  }
  const radius = lookahead >> 1;
  const box = 2 * radius + 1;
  const gain = new Float32Array(n);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) if (i >= 0 && i < n) sum += wmin[i];
  for (let i = 0; i < n; i++) {
    gain[i] = sum / box;
    const add = i + radius + 1;
    const drop = i - radius;
    if (add < n) sum += wmin[add];
    if (drop >= 0) sum -= wmin[drop];
  }
  return gain;
}

function render(left, right, gainDb, ceiling, lookahead) {
  const n = left.length;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  const pre = dbToLin(gainDb);
  const gain = limiterGain(left, right, pre, ceiling, lookahead);
  if (!gain) {
    for (let i = 0; i < n; i++) { outL[i] = left[i] * pre; outR[i] = right[i] * pre; }
    return { left: outL, right: outR, limited: false };
  }
  for (let i = 0; i < n; i++) {
    const g = gain[i] * pre;
    outL[i] = left[i] * g;
    outR[i] = right[i] * g;
  }
  return { left: outL, right: outR, limited: true };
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
    loudness = -14, truePeak = -1, sampleRate = 48000, oversample = 4, tapsPerPhase = 32,
    lookahead = LOOKAHEAD, ceilingDb: fixedCeilingDb, gainDb: fixedGainDb,
  } = options;
  if (!Number.isFinite(loudness) || !Number.isFinite(truePeak)) {
    throw new Error(`audio.loudness、audio.truePeak 必须是有限数，给的是 ${loudness} 与 ${truePeak}`);
  }
  const { left, right } = stereo ?? {};
  assertStereo(left, right);
  const n = left.length;
  let ceilingDb = fixedCeilingDb ?? truePeak - LIMITER_MARGIN_DB;
  let ceiling = dbToLin(ceilingDb);
  const diagnostics = [];

  if (n === 0 || samplePeak(left, right) === 0) {
    const out = { left: Float32Array.from(left), right: Float32Array.from(right) };
    return {
      ...out, passes: [{ step: 'measure', gainDb: 0, integrated: -Infinity, truePeak: -Infinity }],
      integrated: -Infinity, truePeak: -Infinity, silent: true, ceilingDb, gainDb: 0, diagnostics,
    };
  }

  const inputLoudness = integratedLoudness(left, right, sampleRate);
  const passes = [{ step: 'measure', gainDb: 0, integrated: inputLoudness, truePeak: null }];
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
    diagnostics.push({ code: 'AUDIO_GAIN_CLAMPED', requestedDb: gainDb, appliedDb: MAX_GAIN_DB, message: `增益 ${gainDb.toFixed(2)} dB 超过上限 ${MAX_GAIN_DB} dB，按上限处理` });
    gainDb = MAX_GAIN_DB;
  }

  const tpOptions = { oversample, tapsPerPhase };
  const ceilingCap = truePeak - CEILING_HEADROOM_DB;
  let out = null;
  let measured = -Infinity;
  let peak = -Infinity;
  let pendingTrim = 0;
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    out = render(left, right, gainDb, ceiling, lookahead);
    measured = integratedLoudness(out.left, out.right, sampleRate);
    peak = truePeakDb(out.left, out.right, tpOptions);
    passes.push({ step: `limit-${round}`, gainDb, integrated: measured, truePeak: peak });
    const tpTarget = Math.min(truePeak - TRIM_GUARD_DB, out.limited ? ceilingDb + TP_CEILING_GUARD_DB : Infinity);
    pendingTrim = peak > tpTarget ? peak - tpTarget : 0;
    if (fixedGainDb !== undefined || !Number.isFinite(measured)) break;
    // 回缩量提前并入响度目标：身体收敛到 目标+回缩量，循环结束后的整体回缩正好把响度带回目标。
    const error = loudness + pendingTrim - measured;
    if (Math.abs(error) <= CONVERGE_LU) break;
    if (gainDb >= MAX_GAIN_DB && error > 0) break;
    // 瞬态已经顶死天花板而响度还差很多：每轮抬 0.3 dB 天花板，逐步使用预留余量。
    if (fixedCeilingDb === undefined && round >= 3 && error > 0.5 && out.limited
        && peak >= ceilingDb - CEILING_HEADROOM_DB && ceilingDb < ceilingCap - 1e-9) {
      ceilingDb = Math.min(ceilingCap, ceilingDb + CEILING_HEADROOM_DB);
      ceiling = dbToLin(ceilingDb);
    }
    gainDb = Math.min(MAX_GAIN_DB, gainDb + error);
  }

  let integrated = measured;
  let truePeakOut = peak;
  if (pendingTrim > 0) {
    scaleInPlace(out, dbToLin(-pendingTrim));
    integrated = Number.isFinite(integrated) ? integrated - pendingTrim : integrated;
    truePeakOut = peak - pendingTrim;
    gainDb -= pendingTrim;
    passes.push({ step: 'true-peak-trim', gainDb, integrated, truePeak: truePeakOut });
  }
  return { left: out.left, right: out.right, passes, integrated, truePeak: truePeakOut, silent: false, ceilingDb, gainDb, diagnostics };
}
