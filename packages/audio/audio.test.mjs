// packages/audio 单元测试：K-weighting 系数、门限积分、多相 FIR 真峰值、BigInt 时间线、限幅保证与 Fail-Closed 校验。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  designPolyphase, integratedLoudness, kWeightingFilters, measureLoudness, truePeakDb, truePeakLinear,
} from './bs1770.mjs';
import { LIMITER_MARGIN_DB, LOOKAHEAD, MAX_GAIN_DB, master } from './master.mjs';
import { anchorStart, filmSampleCount, frameToSample, globalSample, parseRational } from './timeline.mjs';

const SR = 48000;

test('K-weighting and mastering require at least 4000 Hz', () => {
  const samples = Float32Array.from({ length: 4000 }, (_, index) => 0.1 * Math.sin(index * Math.PI / 4));
  for (const sampleRate of [1000, 2000, 3363, 3999]) {
    assert.throws(() => kWeightingFilters(sampleRate), RangeError);
    assert.throws(() => measureLoudness(samples, samples, { sampleRate }), RangeError);
    assert.throws(() => master({ left: [], right: [] }, { sampleRate }), RangeError);
  }
  assert.ok(Number.isFinite(integratedLoudness(samples, samples, 4000)));
  assert.ok(Number.isFinite(master({ left: samples, right: samples }, { sampleRate: 4000 }).integrated));
});

/** 双声道 1 kHz 正弦，幅度 a，seconds 秒 */
function tone(amp, seconds = 10, freq = 1000) {
  const n = Math.round(seconds * SR);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return x;
}

/** 双声道 1 kHz 正弦在幅度 a 下的积分响度：K-weighting 在 1 kHz 约 +0.698 dB，恰好抵掉 −0.691 的偏移，LUFS ≈ 20·log10(a) */
const ampForLufs = (lufs) => 10 ** (lufs / 20);

test('master reapplies both gates after linear gain and reports delivered samples', () => {
  for (const [segments, options, expected] of [
    [[[0.5, -45], [1.5, -67], [8, -71]], {}, -14],
    [[[2, -75]], { gainDb: 30 }, -44.993],
    [[[2, -65]], { gainDb: -10 }, -Infinity],
    [[[2, -65]], { loudness: -72 }, -Infinity],
    [[[5, -65], [5, -71]], { loudness: -24 }, -27.030],
  ]) {
    const channel = new Float32Array(segments.reduce((sum, [seconds]) => sum + seconds, 0) * SR);
    let offset = 0;
    for (const [seconds, level] of segments) {
      channel.set(tone(ampForLufs(level), seconds), offset);
      offset += seconds * SR;
    }
    const result = master({ left: channel, right: channel }, options);
    assert.equal(result.silent, false);
    const level = measureLoudness(result.left, result.right).integrated;
    if (expected === -Infinity) {
      assert.equal(result.integrated, expected);
      assert.equal(level, expected);
    } else {
      assert.ok(Math.abs(level - result.integrated) < 1e-5);
      assert.ok(Math.abs(level - expected) < 0.05);
    }
  }
});

test('invalid DSP options fail on empty, silent and audible input', () => {
  for (const channel of [new Float32Array(), new Float32Array(1), Float32Array.of(0.1)]) {
    for (const key of ['loudness', 'truePeak', 'gainDb', 'ceilingDb', 'oversample', 'tapsPerPhase']) {
      for (const value of [NaN, Infinity, -Infinity]) {
        assert.throws(() => master({ left: channel, right: channel }, { [key]: value }), RangeError);
      }
    }
    for (const key of ['oversample', 'tapsPerPhase']) {
      for (const value of [0, -1, 0.5]) {
        assert.throws(() => truePeakLinear(channel, channel, { [key]: value }), RangeError);
        assert.throws(() => master({ left: channel, right: channel }, { [key]: value }), RangeError);
      }
    }
  }
  for (const beta of [NaN, -1, Infinity]) assert.throws(() => designPolyphase(4, 12, beta), RangeError);
});

test('when the tenth limiter pass misses its target, gainDb matches the delivered quiet segment', () => {
  const channel = Float32Array.from({ length: SR }, (_, index) =>
    (index % 24000 < 512 ? 0.9 : 0.002) * Math.sin(index * 1.23));
  const result = master({ left: channel, right: channel }, { loudness: -16, ceilingDb: -5 });
  assert.ok(result.passes.some(pass => pass.step === 'limit-10'));
  assert.ok(Math.abs(result.integrated + 16) > 0.05);
  assert.ok(Math.abs(20 * Math.log10(result.left[10000] / channel[10000]) - result.gainDb) < 1e-5);
  const direct = measureLoudness(result.left, result.right);
  assert.ok(Math.abs(direct.truePeak - result.truePeak) < 1e-5);
});

test('folded and pruned peak agrees with full scalar convolution across block boundaries', () => {
  function bessel(value) {
    let sum = 1, term = 1;
    for (let order = 1; order <= 32; order++) {
      term *= (value / (2 * order)) ** 2;
      sum += term;
    }
    return sum;
  }
  const filters = designPolyphase().map(phase => ({ phase, center: 5 }));
  for (const fraction of [0.25, 0.5, 0.75]) {
    const weights = Array.from({ length: 32 }, (_, tap) => {
      const offset = tap - 15 - fraction;
      return Math.sin(Math.PI * offset) / (Math.PI * offset) * bessel(9 * Math.sqrt(1 - (offset / 16) ** 2));
    });
    const sum = weights.reduce((total, weight) => total + weight);
    filters.push({ phase: weights.map(weight => weight / sum), center: 15 });
  }
  let seed = 8675309;
  for (const length of [1, 3, 5, 6, 11, 257, 1025, 4800]) {
    const channel = Float32Array.from({ length }, (_, index) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 2147483648 - 1) * (index % 256 === 0 ? 1 : 0.09);
    });
    if (length > 256) channel.set([-0.99, 0.99, 0.99, -0.99], 253);
    if (length > 1024) channel.set([-1, 1, 1, -1], 1021);
    let reference = Math.max(...channel.map(Math.abs));
    for (let index = 0; index < length - 1; index++) {
      for (const { phase, center } of filters) {
        const value = phase.reduce((sum, weight, tap) => sum + weight * (channel[Math.abs(index - center + tap)] ?? 0), 0);
        reference = Math.max(reference, Math.abs(value));
      }
    }
    assert.ok(Math.abs(truePeakLinear(channel, channel) - reference) < 1e-10);
  }
});

test('frameToSample rejects out-of-range subframes and unsafe result conversions', () => {
  for (const sub of [-0.01, 1, 1.01]) assert.throws(() => frameToSample(1, sub, '24/1'), RangeError);
  for (const frame of [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    assert.throws(() => frameToSample(frame, 0, '24/1'), RangeError);
    assert.equal(frameToSample(frame, 0, '48000/1'), frame);
  }
});

test('timeline guards input and result bounds; meters reject unequal channels and unusable rates', () => {
  const max = Number.MAX_SAFE_INTEGER;
  assert.throws(() => filmSampleCount(max, '24/1'), RangeError);
  assert.throws(() => filmSampleCount(max + 1, '48000/1'), RangeError);
  assert.throws(() => anchorStart(max, -10), RangeError);
  assert.throws(() => anchorStart(-max, 10), RangeError);
  assert.throws(() => anchorStart(max + 1, max), RangeError);
  assert.equal(anchorStart(max, max).start, 0);
  const left = new Float32Array(1), right = new Float32Array(2);
  for (const meter of [truePeakLinear, integratedLoudness]) assert.throws(() => meter(left, right), RangeError);
  assert.throws(() => kWeightingFilters(Number.MIN_VALUE), RangeError);
});

test('linear peak trim stops once delivered gain and loudness plateau', () => {
  const channel = tone(0.2, 1);
  const result = master({ left: channel, right: channel }, { loudness: -6, truePeak: -20, ceilingDb: 20 });
  assert.equal(result.passes.filter(pass => pass.step.startsWith('limit-')).length, 2);
  assert.equal(result.passes[0].truePeak, truePeakDb(channel, channel));
});

describe('bs1770：K-weighting 系数', () => {
  test('48 kHz 下与 ITU-R BS.1770-4 表 1 的系数一致到 1e-5', () => {
    const [shelf, rlb] = kWeightingFilters(SR);
    const table = [
      [shelf.b0, 1.53512485958697], [shelf.b1, -2.69169618940638], [shelf.b2, 1.19839281085285],
      [shelf.a1, -1.69065929318241], [shelf.a2, 0.73248077421585],
      [rlb.b0, 1], [rlb.b1, -2], [rlb.b2, 1],
      [rlb.a1, -1.99004745483398], [rlb.a2, 0.99007225036621],
    ];
    for (const [got, want] of table) assert.ok(Math.abs(got - want) < 1e-5, `系数 ${got} 与标准 ${want} 差太多`);
  });
});

describe('bs1770：积分响度', () => {
  test('−20 dBFS 1 kHz 双声道正弦读数 −20.0 LUFS（与 ffmpeg ebur128 同口径）', () => {
    const x = tone(0.1);
    const lufs = integratedLoudness(x, x, SR);
    assert.ok(Math.abs(lufs - -20) < 0.05, `实测 ${lufs}`);
  });

  test('全零是 −Infinity，不足一个 400 ms 窗口也是 −Infinity', () => {
    assert.equal(integratedLoudness(new Float32Array(SR), new Float32Array(SR), SR), -Infinity);
    const short = tone(0.5, 0.2);
    assert.equal(integratedLoudness(short, short, SR), -Infinity);
  });

  test('绝对门限 −70 LUFS 以下的块被排除：尾部极轻的噪声与数字静音读数一致', () => {
    const n = SR * 10;
    const loud = tone(0.1, 10);
    const withQuiet = Float32Array.from(loud);
    const withZero = Float32Array.from(loud);
    for (let i = SR * 5; i < n; i++) {
      withQuiet[i] = 1e-5 * Math.sin((2 * Math.PI * 1000 * i) / SR);
      withZero[i] = 0;
    }
    const a = integratedLoudness(withZero, withZero, SR);
    const b = integratedLoudness(withQuiet, withQuiet, SR);
    assert.ok(Math.abs(a - b) < 0.01, `−100 dBFS 的尾巴把响度从 ${a} 拉到 ${b}`);
  });

  test('绝对门限 −70 LUFS 单独生效：−71 LUFS 的尾巴高于相对门限、只被绝对门限拦掉', () => {
    // 主体 −68 LUFS、尾部 1 s −71 LUFS。相对门限是 −68 − 10 = −78 LUFS，−71 高于它，
    // 所以这些块只靠绝对门限（−70 LUFS）被排除；绝对门限一旦失效，读数会明显被拉低。
    const n = SR * 10;
    const loud = tone(ampForLufs(-68), 10);
    const mixed = Float32Array.from(loud);
    for (let i = SR * 9; i < n; i++) mixed[i] = ampForLufs(-71) * Math.sin((2 * Math.PI * 1000 * i) / SR);
    const full = integratedLoudness(mixed, mixed, SR);
    const loudOnly = integratedLoudness(loud, loud, SR);
    assert.ok(Math.abs(loudOnly - -68) < 0.05, `主体读数 ${loudOnly} 不在 −68 LUFS`);
    assert.ok(Math.abs(full - loudOnly) < 0.02, `绝对门限没拦住 −71 LUFS 的尾巴：${full} vs ${loudOnly}`);
  });

  test('相对门限 −10 LU 单独生效：−40 LUFS 的尾巴高于绝对门限、只被相对门限拦掉', () => {
    // 主体 −20 LUFS、尾部 1 s −40 LUFS。−40 高于绝对门限 −70，只靠相对门限（−20.45 − 10）被排除。
    const n = SR * 10;
    const loud = tone(ampForLufs(-20), 10);
    const mixed = Float32Array.from(loud);
    for (let i = SR * 9; i < n; i++) mixed[i] = ampForLufs(-40) * Math.sin((2 * Math.PI * 1000 * i) / SR);
    const full = integratedLoudness(mixed, mixed, SR);
    const loudOnly = integratedLoudness(loud, loud, SR);
    assert.ok(Math.abs(loudOnly - -20) < 0.05, `主体读数 ${loudOnly} 不在 −20 LUFS`);
    assert.ok(Math.abs(full - loudOnly) < 0.1, `相对门限没拦住 −40 LUFS 的尾巴：${full} vs ${loudOnly}`);
  });
});

describe('bs1770：4× 多相 FIR 真峰值', () => {
  test('相位 0 恒等于原样本，四个相位的直流增益都是 1', () => {
    const phases = designPolyphase(4, 32);
    assert.equal(phases.length, 4);
    for (let j = 0; j < 32; j++) assert.ok(Math.abs(phases[0][j] - (j === 16 ? 1 : 0)) < 1e-12);
    for (const h of phases) assert.ok(Math.abs(h.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  });

  test('真峰值不低于采样峰值，且能看见采样点之间的过冲', () => {
    const n = SR;
    const x = new Float32Array(n);
    // 0.49 幅度、fs/4 的余弦，采样点整体错开半个周期：采样峰值只有真峰值的一半左右
    for (let i = 0; i < n; i++) x[i] = 0.49 * Math.cos(2 * Math.PI * 0.25 * (i + 0.5));
    let samplePeak = 0;
    for (let i = 0; i < n; i++) samplePeak = Math.max(samplePeak, Math.abs(x[i]));
    const tp = truePeakLinear(x, x);
    assert.ok(tp >= samplePeak, `真峰值 ${tp} 小于采样峰值 ${samplePeak}`);
    assert.ok(tp > samplePeak * 1.2, `真峰值 ${tp} 没反映出采样点之间的过冲（采样峰值 ${samplePeak}）`);
  });

  test('全零的 dBTP 是 −Infinity', () => {
    assert.equal(truePeakDb(new Float32Array(1024), new Float32Array(1024)), -Infinity);
  });
});

describe('timeline：BigInt 采样点换算', () => {
  test('整帧率与既有口径一致', () => {
    assert.equal(frameToSample(192, 0, '30/1'), 307200);
    assert.equal(filmSampleCount(300, '30/1'), 480000);
    assert.equal(frameToSample(0, 0.5, '24/1'), 1000);
    assert.equal(globalSample(192, '30/1'), 307200);
  });

  test('正好半个采样点的时刻不提前（half-up）', () => {
    assert.equal(frameToSample(20, 0.3125, '30000/1001'), 32533);
    assert.equal(frameToSample(5, 0, '30000/1001'), 8008);
  });

  test('非整帧率长片不累积浮点误差', () => {
    const { num, den } = parseRational('24000/1001');
    const frames = 43157;
    const exact = Number(BigInt(frames) * BigInt(SR) * BigInt(den)) / num;
    assert.ok(Math.abs(filmSampleCount(frames, '24000/1001') - exact) < 1);
  });

  test('非法输入报错，不静默取整', () => {
    assert.throws(() => parseRational('24'), /分子\/分母/);
    assert.throws(() => parseRational('0/1'), /分子\/分母/);
    assert.throws(() => frameToSample(1.5, 0, '24/1'), /frame 必须是整数/);
    assert.throws(() => frameToSample(1, Number.NaN, '24/1'), /sub 必须是有限数/);
    assert.throws(() => filmSampleCount(-1, '24/1'), /非负整数/);
  });

  test('分子分母超出安全整数范围时报错，不悄悄丢精度', () => {
    assert.throws(() => parseRational('9007199254740993/1'), /安全整数/);
    assert.throws(() => parseRational('1/9007199254740993'), /安全整数/);
    assert.throws(() => frameToSample(0, 0, { num: 2 ** 53, den: 1 }), /安全整数/);
    assert.throws(() => frameToSample(0, 0, '24/1', 2 ** 53), /采样率必须是正整数/);
  });

  test('sub 超出可表示范围时报包装错误，不让 BigInt 抛裸 RangeError', () => {
    assert.throws(() => frameToSample(0, 1e300, '24/1'), /sub 超出可表示范围/);
    assert.throws(() => frameToSample(0, -1e300, '24/1'), /sub 超出可表示范围/);
    assert.throws(() => frameToSample(0, Number.POSITIVE_INFINITY, '24/1'), /sub 必须是有限数/);
  });

  test('BigInt 换算与浮点 Math.round 在大帧数上确实分歧（见证帧）', () => {
    // 2^40 帧、24/1、sub 落在 2^-20 网格的 263/1048576 上：BigInt 精确值是 …001，
    // 浮点 (frame + sub) × 48000 / 24 已经丢掉 sub，只能给 …000。
    const frame = 2 ** 40;
    const sub = 263 / 1048576;
    assert.equal(frameToSample(frame, sub, '24/1', SR), 2199023255552001);
    assert.equal(Math.round((frame + sub) * SR / 24), 2199023255552000);
  });

  test('锚点回推：起点为负时给结构化诊断，起点为正时没有诊断', () => {
    assert.deepEqual(anchorStart(1000, 400, { eventId: 'a' }), { start: 600, diagnostics: [] });
    const neg = anchorStart(100, 400, { eventId: 'a', frame: 0, sync: 'pcenter' });
    assert.equal(neg.start, -300);
    assert.equal(neg.diagnostics[0].clippedSamples, 300);
  });
});

describe('master：闭式增益与前瞻软限幅', () => {
  test('限幅后的采样峰值不超过天花板，输出与输入逐点对齐（零延迟）', () => {
    const n = SR * 2;
    const left = new Float32Array(n);
    for (let i = 0; i < n; i++) left[i] = 0.05 * Math.sin((2 * Math.PI * 1000 * i) / SR) + (i % 24000 < 48 ? 0.9 : 0);
    const right = Float32Array.from(left);
    const result = master({ left, right }, { loudness: -14, truePeak: -1, lookahead: LOOKAHEAD });
    const ceiling = 10 ** ((-1 - 1.6) / 20);
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(result.left[i]), Math.abs(result.right[i]));
    assert.ok(peak <= ceiling + 1e-6, `限幅后采样峰值 ${peak} 超过天花板 ${ceiling}`);
    assert.ok(result.truePeak <= -1, `真峰值 ${result.truePeak} dBTP 超过 −1`);
    assert.ok(Math.abs(result.integrated - -14) <= 0.2, `响度 ${result.integrated} LUFS 偏离 −14`);
  });

  test('静音原样返回，标记 silent', () => {
    const n = SR;
    const result = master({ left: new Float32Array(n), right: new Float32Array(n) }, {});
    assert.equal(result.silent, true);
    assert.equal(result.truePeak, -Infinity);
    assert.ok(result.left.every((v) => v === 0));
  });

  test('极轻输入的增益被夹在上限，并给出诊断', () => {
    const n = SR * 2;
    const left = new Float32Array(n);
    for (let i = 0; i < n; i++) left[i] = 1e-3 * Math.sin((2 * Math.PI * 1000 * i) / SR);
    const result = master({ left, right: Float32Array.from(left) }, { loudness: -14, truePeak: -1 });
    assert.equal(result.gainDb, MAX_GAIN_DB);
    assert.ok(result.diagnostics.some((d) => d.code === 'AUDIO_GAIN_CLAMPED'));
  });

  test('measureLoudness 一次给出响度与真峰值', () => {
    const n = SR * 2;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = 0.1 * Math.sin((2 * Math.PI * 1000 * i) / SR);
    const m = measureLoudness(x, x);
    assert.ok(Math.abs(m.integrated - -20) < 0.05, `实测 ${m.integrated}`);
    assert.ok(m.truePeak <= 20 * Math.log10(0.1) + 0.01);
  });

  test('稳态信号加中部单脉冲：首尾样本没有伪衰减，脉冲处被压到天花板', () => {
    const n = SR * 2;
    const left = new Float32Array(n);
    for (let i = 0; i < n; i++) left[i] = 0.05 * Math.cos((2 * Math.PI * 1000 * i) / SR);
    left[n >> 1] = 0.9;
    const right = Float32Array.from(left);
    const result = master({ left, right }, { loudness: -14, truePeak: -1, lookahead: LOOKAHEAD });
    const ceiling = 10 ** ((-1 - LIMITER_MARGIN_DB) / 20);
    const ratio = (i) => result.left[i] / left[i];
    const clean = ratio(n >> 2);
    assert.ok(clean > 1, `平稳段应被放大，实测增益 ${clean}`);
    assert.ok(Math.abs(ratio(0) - clean) < 1e-6, `首样本增益 ${ratio(0)} 与平稳段 ${clean} 不一致（伪衰减）`);
    assert.ok(Math.abs(ratio(n - 1) - clean) < 1e-6, `末样本增益 ${ratio(n - 1)} 与平稳段 ${clean} 不一致（伪衰减）`);
    assert.ok(Math.abs(result.left[n >> 1] / left[n >> 1]) < Math.abs(clean) * 0.5, '脉冲处应被明显压低');
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(result.left[i]), Math.abs(result.right[i]));
    assert.ok(peak <= ceiling + 1e-6, `限幅后采样峰值 ${peak} 超过天花板 ${ceiling}`);
    assert.ok(peak > ceiling * 0.9, `脉冲被压过头了：${peak} 远低于天花板 ${ceiling}`);
  });

  test('超短输入 n=1 / n=20：越限时压到天花板而不是被窗口长度压毁', () => {
    const ceiling = 10 ** ((-1 - LIMITER_MARGIN_DB) / 20);
    for (const n of [1, 20]) {
      const left = new Float32Array(n).fill(0.9);
      const result = master({ left, right: Float32Array.from(left) }, { loudness: -14, truePeak: -1, lookahead: LOOKAHEAD });
      assert.equal(result.silent, false, `n=${n} 不该被当成静音`);
      let peak = 0;
      for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(result.left[i]), Math.abs(result.right[i]));
      assert.ok(peak <= ceiling + 1e-6, `n=${n} 限幅后采样峰值 ${peak} 超过天花板 ${ceiling}`);
      assert.ok(peak > ceiling * 0.9, `n=${n} 被窗口长度压毁：峰值 ${peak} 远低于天花板 ${ceiling}`);
    }
  });

  test('真峰值超限时整体回缩（pendingTrim > 0）确实生效', () => {
    // 稠密白噪声采样点间的过冲很大：没触发限幅，真峰值却越过 −1 − 0.25 的回缩线，必须整体缩回去。
    const n = SR;
    const left = new Float32Array(n);
    let seed = 7;
    const rnd = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
    for (let i = 0; i < n; i++) left[i] = 0.5 * rnd();
    const gainDb = 1.3;
    const result = master({ left, right: Float32Array.from(left) }, { loudness: -14, truePeak: -1, gainDb });
    const limit = result.passes.find((p) => p.step === 'limit-1');
    const trim = result.passes.find((p) => p.step === 'true-peak-trim');
    assert.ok(limit.truePeak > -1.25, `用例前提：限幅后真峰值 ${limit.truePeak} 应高于回缩线 −1.25`);
    assert.ok(trim, `必须有 true-peak-trim 这一趟，实际 ${result.passes.map((p) => p.step).join('/')}`);
    assert.ok(Math.abs(result.truePeak - -1.25) < 0.02, `回缩后真峰值应落在 −1.25 dBTP 附近，实测 ${result.truePeak}`);
    assert.ok(Math.abs(result.gainDb - (gainDb - (limit.truePeak - -1.25))) < 0.02, `gainDb 实测 ${result.gainDb}`);
    assert.equal(trim.integrated, result.integrated);
    const replay = master({ left, right: Float32Array.from(left) }, { gainDb: result.gainDb, ceilingDb: result.ceilingDb });
    assert.ok(Math.abs(replay.truePeak - result.truePeak) < 1e-5);
    assert.ok(Math.abs(replay.integrated - result.integrated) < 1e-5);
    const limited = master({ left, right: left }, { gainDb: 4, ceilingDb: -2.6 });
    assert.ok(limited.passes.some(pass => pass.step === 'true-peak-trim'));
    const rerun = master({ left, right: left }, { gainDb: limited.gainDb, ceilingDb: limited.ceilingDb });
    assert.ok(rerun.passes.every(pass => pass.step !== 'true-peak-trim'));
    assert.ok(Math.abs(rerun.truePeak - limited.truePeak) < 1e-5);
    assert.ok(Math.abs(rerun.integrated - limited.integrated) < 1e-5);
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(result.left[i]));
    assert.ok(peak <= 10 ** (-1.25 / 20) + 1e-6, `回缩后采样峰值 ${peak} 超过 −1.25 dBFS`);
  });

  test('lookahead 必须是非负整数', () => {
    const stereo = { left: tone(0.1, 1), right: tone(0.1, 1) };
    assert.throws(() => master(stereo, { lookahead: -1 }), /lookahead 必须是非负整数/);
    assert.throws(() => master(stereo, { lookahead: 1.5 }), /lookahead 必须是非负整数/);
    assert.throws(() => master(stereo, { lookahead: Number.NaN }), /lookahead 必须是非负整数/);
    const ok = master(stereo, { lookahead: 0 });
    assert.ok(Number.isFinite(ok.integrated));
  });
});

describe('Fail-Closed：NaN / ±Infinity 与非法采样率', () => {
  const dirty = (n, mutate) => {
    const x = tone(0.1, n / SR);
    mutate(x);
    return x;
  };
  const cases = [
    ['全 NaN', (x) => x.fill(Number.NaN)],
    ['单点 NaN', (x) => { x[1234] = Number.NaN; }],
    ['单点 +Infinity', (x) => { x[1234] = Number.POSITIVE_INFINITY; }],
    ['单点 −Infinity', (x) => { x[1234] = Number.NEGATIVE_INFINITY; }],
    ['尾部 NaN（不足一个 100 ms 子块）', (x) => { x[x.length - 1] = Number.NaN; }],
  ];

  for (const [label, mutate] of cases) {
    test(`${label}：所有公开入口一律抛错`, () => {
      const x = dirty(SR * 2, mutate);
      const y = dirty(SR * 2, mutate);
      assert.throws(() => integratedLoudness(x, y, SR), /不是有限数/, 'integratedLoudness');
      assert.throws(() => truePeakLinear(x, y), /不是有限数/, 'truePeakLinear');
      assert.throws(() => truePeakDb(x, y), /不是有限数/, 'truePeakDb');
      assert.throws(() => measureLoudness(x, y, { sampleRate: SR }), /不是有限数/, 'measureLoudness');
      assert.throws(() => master({ left: x, right: y }, { loudness: -14, truePeak: -1 }), /不是有限数/, 'master');
    });
  }

  test('右声道单独变脏也要抛错', () => {
    const x = tone(0.1, 2);
    const y = Float32Array.from(x);
    y[500] = Number.NaN;
    assert.throws(() => integratedLoudness(x, y, SR), /不是有限数/);
    assert.throws(() => truePeakLinear(x, y), /不是有限数/);
    assert.throws(() => master({ left: x, right: y }, {}), /不是有限数/);
  });

  test('脏样本不会被伪装成静音', () => {
    const x = new Float32Array(SR).fill(Number.NaN);
    const result = (() => {
      try { return master({ left: x, right: Float32Array.from(x) }, {}); }
      catch (err) { return err; }
    })();
    assert.ok(result instanceof Error, '全 NaN 输入必须抛错而不是返回 silent: true');
  });

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
    test(`采样率 ${bad}：所有公开入口一律抛错`, () => {
      const x = tone(0.1, 2);
      assert.throws(() => kWeightingFilters(bad), /采样率必须是有限正数/, 'kWeightingFilters');
      assert.throws(() => integratedLoudness(x, x, bad), /采样率必须是有限正数/, 'integratedLoudness');
      assert.throws(() => measureLoudness(x, x, { sampleRate: bad }), /采样率必须是有限正数/, 'measureLoudness');
      assert.throws(() => master({ left: x, right: Float32Array.from(x) }, { sampleRate: bad }), /采样率必须是有限正数/, 'master');
    });
  }
});
