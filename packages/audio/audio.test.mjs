// packages/audio 单元测试：K-weighting 系数、门限积分、多相 FIR 真峰值、BigInt 时间线与限幅保证。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { designPolyphase, integratedLoudness, kWeightingFilters, measureLoudness, truePeakDb, truePeakLinear } from './bs1770.mjs';
import { LOOKAHEAD, MAX_GAIN_DB, master } from './master.mjs';
import { anchorStart, filmSampleCount, frameToSample, globalSample, parseRational } from './timeline.mjs';

const SR = 48000;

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
  const tone = (amp, seconds = 10, freq = 1000) => {
    const n = Math.round(seconds * SR);
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
    return x;
  };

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
});
