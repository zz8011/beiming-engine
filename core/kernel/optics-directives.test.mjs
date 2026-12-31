// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import { CoreError } from './errors.mjs';
import { BEIMING_OTIO_NS } from './otio-spine.mjs';
import {
  DIRECTOR_SPEC_EXTENSION_NS, DIRECTOR_SPEC_VERSION, compileDirectorSpecToFilmIR, compileDirectorSpecToOtio, computeStoryDigest,
} from './director-spec.mjs';
import {
  J_CUT, SILENT_BOOM, STILL_MACRO_DENOISE_FILTER, applySilentBoom, jCutAudioIn, shotDirectives, silentBoomEnvelope, silentBoomGainAt,
  stillMacroGradeFilters,
} from './optics-directives.mjs';

const SR = 48000;
const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${expected} ±${tolerance}, got ${actual}`);
const hasUnsharp = filters => filters.some(f => /\bunsharp(?:_[a-z0-9]+)?\b/i.test(f));
const rms = block => Math.sqrt(block.reduce((sum, v) => sum + v * v, 0) / block.length);
const PLANNED = ['scale=1920:1080', 'unsharp=5:5:1.0:5:5:0.0', 'unsharp_opencl=5:5:1.0', 'vignette=angle=0.5'];
const SHOT = (shot_id, duration_sec, optics, audio_beat_map) => ({
  shot_id, duration_sec, render_tier: 'proxy_l1_animatic', ...(optics ? { optics } : {}), ...(audio_beat_map ? { audio_beat_map } : {}),
});

let posSamples = 0;
let negSamples = 0;
let dspSamples = 0;

function expectFail(fn, code, path) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreError, `expected CoreError, got ${err}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`);
    assert.equal(err.path, path, `expected path ${path}, got ${err.path}`);
    return true;
  });
  negSamples += 1;
}

test('① 微距防微抖调色：is_still_macro === true 产出 hqdn3d=1.2:1.0:3.0:2.5 且严格不含 unsharp 家族；false / 缺省原样返回', () => {
  assert.equal(STILL_MACRO_DENOISE_FILTER, 'hqdn3d=1.2:1.0:3.0:2.5');
  const macro = stillMacroGradeFilters({ is_still_macro: true }, PLANNED);
  assert.deepEqual(macro, ['scale=1920:1080', 'vignette=angle=0.5', 'hqdn3d=1.2:1.0:3.0:2.5']);
  assert.equal(hasUnsharp(macro), false, '微距档严格不含 unsharp 家族');
  assert.equal(macro.at(-1), 'hqdn3d=1.2:1.0:3.0:2.5', '降噪挂在链尾');
  assert.deepEqual(stillMacroGradeFilters({ is_still_macro: true }), ['hqdn3d=1.2:1.0:3.0:2.5']);
  posSamples += 4;

  // unsharp 家族整族都摘：裸 unsharp、_opencl / _vaapi 变体、无参数的 unsharp、带首尾空白的，非锐化的一项不少
  assert.deepEqual(stillMacroGradeFilters({ is_still_macro: true }, [
    'unsharp_opencl=5:5:1.0', 'scale=1920:1080', 'unsharp_vaapi=1:1:1.0', 'unsharp=5:5:1.0:5:5:0.0', ' unsharp ', 'vignette=angle=0.5',
  ]), ['scale=1920:1080', 'vignette=angle=0.5', 'hqdn3d=1.2:1.0:3.0:2.5']);
  posSamples += 1;

  // 幂等：二次调用不重复追加 hqdn3d，已经挂着 hqdn3d 的数组也不再长
  const once = stillMacroGradeFilters({ is_still_macro: true }, PLANNED);
  assert.deepEqual(stillMacroGradeFilters({ is_still_macro: true }, once), once, '二次调用幂等');
  assert.deepEqual(stillMacroGradeFilters({ is_still_macro: true }, [STILL_MACRO_DENOISE_FILTER]), [STILL_MACRO_DENOISE_FILTER]);
  posSamples += 2;

  // 行为不变：false / 缺省 / 无 optics / 只有别的 cut_style，都拿到同一个数组，锐化照挂、不挂 hqdn3d
  for (const optics of [{ is_still_macro: false }, {}, { is_still_macro: undefined }, undefined, { cut_style: 'silent_boom' }]) {
    const out = stillMacroGradeFilters(optics, PLANNED);
    assert.equal(out, PLANNED);
    assert.equal(hasUnsharp(out), true);
    assert.equal(out.includes('hqdn3d=1.2:1.0:3.0:2.5'), false);
    posSamples += 1;
  }

  expectFail(() => stillMacroGradeFilters({ is_still_macro: 'true' }, PLANNED), 'DIRECTORSPEC_INVALID_STILL_MACRO', '/optics/is_still_macro');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: 1 }, []), 'DIRECTORSPEC_INVALID_STILL_MACRO', '/optics/is_still_macro');
  expectFail(() => stillMacroGradeFilters(undefined, 'scale=1'), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade');
  expectFail(() => stillMacroGradeFilters(undefined, ['scale=1', null]), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/1');
  expectFail(() => stillMacroGradeFilters(undefined, ['']), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/0');
  // P2-1：纯空白串、对象项与稀疏空槽都拒收
  expectFail(() => stillMacroGradeFilters(undefined, ['   ']), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/0');
  expectFail(() => stillMacroGradeFilters(undefined, [{}, 'scale=1']), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/0');
  const sparse = ['scale=1920:1080', 'vignette=angle=0.5'];
  sparse.length = 3;
  expectFail(() => stillMacroGradeFilters(undefined, sparse), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/2');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, sparse), 'DIRECTORSPEC_INVALID_GRADE_FILTERS', '/grade/2');

  // P1-1：多段链或带 pad 标签的锐化项摘不干净就拒收，绝不连带删丢邻项
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['unsharp=5:5:1.0,scale=1920:1080']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/0');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['[0:v]unsharp=5:5:1.0[v1]', '[v1]vignette']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/0');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['scale=1920:1080', 'unsharp_opencl=5:5:1.0,format=yuv420p']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/1');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['scale=1,unsharp=5:5,format=yuv420p']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/0');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['scale=1920:1080', 'format=rgb24', 'unsharp=5:5;format=yuv420p']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/2');
  expectFail(() => stillMacroGradeFilters({ is_still_macro: true }, ['unsharp[v1]']), 'DIRECTORSPEC_SHARPEN_NOT_REMOVABLE', '/grade/0');

  // P2-3：optics 不是普通对象或带 getter 一律拒收
  for (const bad of [null, [], new Date(), 'is_still_macro', 5]) {
    expectFail(() => stillMacroGradeFilters(bad, PLANNED), 'DIRECTORSPEC_INVALID_OPTIONS', '/optics');
  }
  expectFail(() => stillMacroGradeFilters({ get is_still_macro() { return true; } }, PLANNED), 'DIRECTORSPEC_INVALID_OPTIONS', '/optics/is_still_macro');
});

test('② silent_boom：窗口中段增益精确 0.10（-20 dB）、120 ms 斜坡线性且首尾无跳变、窗外逐样本不变', () => {
  const env = silentBoomEnvelope({ ta: 1, tb: 2, sampleRate: SR });
  assert.deepEqual({ ...env }, { sampleRate: SR, start: SR, end: 2 * SR, ramp: 5760, gain: 0.1 });
  assert.equal(Object.isFrozen(env), true);
  near(5760 / SR, SILENT_BOOM.rampSec, 1e-12);
  posSamples += 2;

  // 1 kHz 正弦、振幅 0.5；窗外与斜坡上逐样本核对，中段量真实 RMS
  const input = Float32Array.from({ length: 3 * SR }, (_, n) => 0.5 * Math.sin((2 * Math.PI * 1000 * n) / SR));
  const output = applySilentBoom(input, env);
  assert.equal(output instanceof Float32Array, true, '输出保持输入的缓冲类型');
  assert.notEqual(output, input);
  const before = input.subarray(0, env.start), after = input.subarray(env.end);
  assert.deepEqual([...output.subarray(0, env.start)], [...before]);
  assert.deepEqual([...output.subarray(env.end)], [...after]);
  assert.deepEqual([...input.subarray(0, 64)], [...Float32Array.from({ length: 64 }, (_, n) => 0.5 * Math.sin((2 * Math.PI * 1000 * n) / SR))], '入参不动');
  dspSamples += before.length + after.length;
  posSamples += 4;

  const plateau = [env.start + env.ramp, env.end - env.ramp];
  const ratio = rms([...output.subarray(plateau[0], plateau[1] + 1)]) / rms([...input.subarray(plateau[0], plateau[1] + 1)]);
  near(ratio, SILENT_BOOM.gain, 1e-6);
  near(20 * Math.log10(ratio), -20, 1e-5);
  dspSamples += plateau[1] - plateau[0] + 1;
  posSamples += 2;

  // 增益曲线：两端恰为 1，相邻采样最大步长不超过斜坡斜率 0.9 / ramp，所以没有跳变
  const gains = Array.from({ length: env.end - env.start + 1 }, (_, k) => silentBoomGainAt(env, env.start + k));
  assert.equal(gains[0], 1);
  assert.equal(gains.at(-1), 1);
  assert.equal(silentBoomGainAt(env, env.start - 1), 1);
  assert.equal(silentBoomGainAt(env, env.end + 1), 1);
  const maxStep = Math.max(...gains.slice(1).map((g, k) => Math.abs(g - gains[k])));
  assert.ok(maxStep > 0 && maxStep <= ((1 - SILENT_BOOM.gain) / env.ramp) * (1 + 1e-9), `相邻增益步长 ${maxStep} 超出斜坡斜率`);
  dspSamples += gains.length;
  posSamples += 6;
  for (const [offset, expected] of [[0, 1], [env.ramp / 2, 0.55], [env.ramp, 0.1], [env.ramp + 1, 0.1], [env.end - env.start - env.ramp / 2, 0.55]]) {
    near(silentBoomGainAt(env, env.start + offset), expected, 1e-12);
    assert.ok(Math.abs(output[env.start + offset] - input[env.start + offset] * expected) <= 4e-8, `第 ${offset} 个采样没有按 ${expected} 衰减`);
    posSamples += 1;
  }
  // 斜坡上每一点都等于入点乘增益：只压不抬，不引入削波
  assert.ok(gains.every(g => g > 0 && g <= 1));
  posSamples += 1;

  // 分块处理与整段处理一致：块首是全片第 blockStart 个采样点
  const blockStart = SR / 2;
  const block = applySilentBoom(input.subarray(blockStart, blockStart + SR), env, blockStart);
  assert.deepEqual([...block], [...output.subarray(blockStart, blockStart + SR)]);
  assert.equal(applySilentBoom(new Float64Array(SR), env, 3 * SR).length, SR, '整块在窗口之后时原样拷贝');
  dspSamples += block.length;
  posSamples += 2;
});

test('② silent_boom 超短窗口（< 240 ms）：斜坡对称夹到半窗，不越界、不崩溃，中点增益仍是 0.10', () => {
  for (const [label, ta, tb, span] of [
    ['200 ms', 0.5, 0.7, 9600], ['100 ms', 1, 1.1, 4800],
    ['1 帧 @24fps（2000 个采样，偶数）', 2, 2 + 1 / 24, 2000],
    ['2001 个采样（奇数）', 2, 2 + 2001 / SR, 2001],
    ['2 个采样', 3, 3 + 2 / SR, 2],
  ]) {
    const env = silentBoomEnvelope({ ta, tb, sampleRate: SR });
    assert.deepEqual({ start: env.start, end: env.end, ramp: env.ramp }, { start: Math.round(ta * SR), end: Math.round(tb * SR), ramp: Math.floor(span / 2) }, label);
    const gains = Array.from({ length: span + 2 }, (_, k) => silentBoomGainAt(env, env.start - 1 + k));
    assert.equal(Math.min(...gains), SILENT_BOOM.gain, `${label}：中点衰减仍是 0.10`);
    assert.equal(Math.max(...gains), 1, `${label}：增益不超过 1`);
    assert.deepEqual([gains[0], gains.at(-1)], [1, 1], `${label}：窗外与窗口两端衔接为 1`);
    assert.ok(Math.max(...gains.slice(1).map((g, k) => Math.abs(g - gains[k]))) <= ((1 - SILENT_BOOM.gain) / env.ramp) * (1 + 1e-9), `${label}：相邻步长不超出夹紧后的斜率`);
    assert.equal(silentBoomGainAt(env, env.start + env.ramp), SILENT_BOOM.gain, `${label}：两个斜坡在中点相接`);
    const out = applySilentBoom(Float64Array.from({ length: span }, () => 0.25), env, env.start);
    near(Math.min(...out), 0.025, 1e-15);
    dspSamples += gains.length + out.length;
    posSamples += 7;
  }
  // 恰好 240 ms：斜坡仍是完整的 120 ms，两个斜坡相接于同一点
  const edge = silentBoomEnvelope({ ta: 0, tb: SILENT_BOOM.rampSec * 2, sampleRate: SR });
  assert.deepEqual({ ramp: edge.ramp, plateau: edge.end - edge.start - 2 * edge.ramp }, { ramp: 5760, plateau: 0 });
  posSamples += 1;
  // 采样率不同，斜坡仍是 120 ms
  assert.equal(silentBoomEnvelope({ ta: 1, tb: 2, sampleRate: 44100 }).ramp, 5292);
  assert.equal(silentBoomEnvelope({ ta: 1, tb: 2, sampleRate: 96000 }).ramp, 11520);
  posSamples += 2;

  // P1-2：斜坡至少 1 个采样，构造出的包络必须能被自己的消费端接受（含 1..5 Hz 极小采样率与奇数个采样）
  for (const sampleRate of [1, 2, 3, 4, 5, 8, 44100, 48000, 96000]) {
    for (const span of [2, 3, 4, 5, 7, 24, 101]) {
      const e = silentBoomEnvelope({ ta: 0, tb: span / sampleRate, sampleRate });
      assert.ok(e.ramp >= 1 && e.start + 2 * e.ramp <= e.end, `sampleRate=${sampleRate} span=${span}：斜坡不越界`);
      assert.deepEqual([silentBoomGainAt(e, e.start), silentBoomGainAt(e, e.start + e.ramp), silentBoomGainAt(e, e.end)], [1, SILENT_BOOM.gain, 1], `sampleRate=${sampleRate} span=${span}`);
      assert.equal(applySilentBoom(Float64Array.from({ length: span }, () => 0.5), e, e.start).length, span);
      dspSamples += span + 3;
    }
    posSamples += 1;
  }
  const tiny = silentBoomEnvelope({ ta: 0, tb: 10, sampleRate: 4 });
  assert.deepEqual({ ...tiny }, { sampleRate: 4, start: 0, end: 40, ramp: 1, gain: 0.1 });
  assert.equal(silentBoomGainAt(tiny, 1), SILENT_BOOM.gain, '4 Hz 采样率下窗口第 1 个采样即中点的 0.10');
  posSamples += 2;
});

test('③ j_cut：|t0 - jt| <= 0.65 且 t0 >= 0.45 时入点精确提前 0.35 s 且不低于 0.05 s，否则原位', () => {
  const table = [
    { jt: 2, t0: 2.5, applied: true }, { jt: 2, t0: 2.649, applied: true }, { jt: 0, t0: 0.65, applied: true },
    { jt: 2, t0: 1.5, applied: true }, { jt: 0, t0: 0.45, applied: true },
    { jt: 2, t0: 2.66, applied: false }, { jt: 2, t0: 3.2, applied: false }, { jt: 0, t0: 0.3, applied: false }, { jt: 2, t0: 1.2, applied: false },
  ];
  for (const { jt, t0, applied } of table) {
    const out = jCutAudioIn({ jt, t0 });
    assert.equal(out.applied, applied, `jt=${jt} t0=${t0}`);
    assert.equal(Object.isFrozen(out), true);
    if (applied) {
      near(out.audioIn, t0 - J_CUT.leadSec);
      assert.ok(out.audioIn >= J_CUT.minAudioInSec, `jt=${jt} t0=${t0}：入点 ${out.audioIn} 低于 0.05`);
    } else {
      assert.equal(out.audioIn, t0, '不满足条件的对白保持原位');
    }
    posSamples += 2;
  }
  near(jCutAudioIn({ jt: 2, t0: 2.5 }).audioIn, 2.15);
  // 两个门槛上各取一个恰好压线的值：帧换秒的浮点误差不让它掉出门槛
  const edgeOffset = jCutAudioIn({ jt: 2.5, t0: 3.15 }), edgeFloor = jCutAudioIn({ jt: 1, t0: 0.45 - 5e-13 });
  assert.deepEqual([edgeOffset.applied, edgeFloor.applied], [true, true]);
  near(edgeOffset.audioIn, 2.8);
  near(edgeFloor.audioIn, 0.1, 1e-11);
  assert.deepEqual([jCutAudioIn({ jt: 2.5, t0: 3.151 }), jCutAudioIn({ jt: 1, t0: 0.449 })].map(out => [out.applied, out.audioIn]), [[false, 3.151], [false, 0.449]]);
  posSamples += 4;

  // 扫描：判定与两个门槛逐一对应，命中时提前量与下限恒成立
  let appliedSeen = 0;
  for (let jt = 0; jt <= 4; jt += 0.25) {
    for (let offset = -1; offset <= 1.0001; offset += 0.05) {
      const t0 = Math.round((jt + offset) * 100) / 100;
      if (t0 < 0) continue;
      const out = jCutAudioIn({ jt, t0 });
      const expectApplied = Math.abs(t0 - jt) <= J_CUT.maxOffsetSec + 1e-9 && t0 >= J_CUT.minDialogueSec - 1e-9;
      assert.equal(out.applied, expectApplied, `jt=${jt} t0=${t0}`);
      if (out.applied) {
        appliedSeen += 1;
        near(t0 - out.audioIn, J_CUT.leadSec);
        assert.ok(out.audioIn >= J_CUT.minAudioInSec);
      } else {
        assert.equal(out.audioIn, t0);
      }
      dspSamples += 1;
    }
  }
  assert.ok(appliedSeen > 0, '扫描里要有命中的样本');
  assert.deepEqual(J_CUT, { leadSec: 0.35, maxOffsetSec: 0.65, minDialogueSec: 0.45, minAudioInSec: 0.05 });

  // P2-2：自定义提前量让 0.05 s 下限真正可用；去掉夹紧的变异在下面任何一例上都会红
  assert.deepEqual(jCutAudioIn({ jt: 0, t0: 0.45, leadSec: 0.45 }), { applied: true, audioIn: 0.05 });
  assert.deepEqual(jCutAudioIn({ jt: 0, t0: 0.45, leadSec: 0.7 }), { applied: true, audioIn: 0.05 }, '提前量大于入点时也夹到 0.05');
  assert.deepEqual(jCutAudioIn({ jt: 1, t0: 1.5, leadSec: 0.6 }), { applied: true, audioIn: 0.9 });
  assert.deepEqual(jCutAudioIn({ jt: 2, t0: 3.2, leadSec: 0.45 }), { applied: false, audioIn: 3.2 }, '不命中时自定义提前量不生效');
  assert.deepEqual(jCutAudioIn({ jt: 2, t0: 2.5, leadSec: undefined }), { applied: true, audioIn: 2.15 }, 'leadSec 缺省回到 0.35');
  for (const leadSec of [NaN, -0.1, Infinity, '0.35', null]) {
    expectFail(() => jCutAudioIn({ jt: 1, t0: 1.5, leadSec }), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/leadSec');
  }
  for (const leadSec of [0, 0.1, 0.35, 0.45, 0.6, 0.8]) {
    for (const t0 of [0.45, 0.5, 0.65, 1, 1.5, 1.65]) {
      const out = jCutAudioIn({ jt: 1, t0, leadSec });
      assert.equal(out.applied, true, `leadSec=${leadSec} t0=${t0}`);
      near(out.audioIn, Math.max(t0 - leadSec, J_CUT.minAudioInSec));
      assert.ok(out.audioIn >= J_CUT.minAudioInSec);
      dspSamples += 1;
    }
  }
  posSamples += 5;
});

test('④ fail-closed：负数 / NaN / 逆序 / 零长时间窗与非法采样率一律拒收', () => {
  for (const [ta, tb, path] of [[-1, 2, '/audio/ta'], [NaN, 2, '/audio/ta'], [1, NaN, '/audio/tb'], [Infinity, 2, '/audio/ta'], [1, Infinity, '/audio/tb'],
    ['1', 2, '/audio/ta'], [undefined, 2, '/audio/ta'], [1, undefined, '/audio/tb'], [null, 2, '/audio/ta']]) {
    expectFail(() => silentBoomEnvelope({ ta, tb, sampleRate: SR }), 'DIRECTORSPEC_INVALID_CUT_TIME', path);
  }
  for (const [ta, tb] of [[2, 1], [1, 1], [2, 0.5]]) {
    expectFail(() => silentBoomEnvelope({ ta, tb, sampleRate: SR }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
    expectFail(() => shotDirectives({ cut_style: 'silent_boom' }, { cutAt: ta, endAt: tb }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
  }
  expectFail(() => shotDirectives({ cut_style: 'silent_boom' }, null), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio');
  expectFail(() => shotDirectives({ cut_style: 'silent_boom' }, { cutAt: 1 }), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/tb');
  expectFail(() => shotDirectives({ cut_style: 'silent_boom' }, { cutAt: NaN, endAt: 2 }), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/ta');
  expectFail(() => shotDirectives({ cut_style: 'j_cut' }, { cutAt: 1, endAt: 2, dialogueAt: NaN }), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/t0');
  expectFail(() => shotDirectives({ cut_style: 'j_cut' }, { cutAt: -1, endAt: 2, dialogueAt: 1.5 }), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/jt');
  expectFail(() => shotDirectives({ cut_style: 'j_cut', is_still_macro: 'yes' }, { cutAt: 1, endAt: 2 }), 'DIRECTORSPEC_INVALID_STILL_MACRO', '/optics/is_still_macro');
  // j_cut 的镜头窗口本身不构成挖槽窗口：对白合法时不因窗口拒收
  assert.equal(shotDirectives({ cut_style: 'j_cut' }, { cutAt: 2, endAt: 1, dialogueAt: 2.5 }).audio.j_cut.audio_in, 2.15);
  posSamples += 1;
  // 负窗口与零长窗口靠 !(tb > ta) 判，NaN 端点已在前面的非负有限校验里拒掉
  expectFail(() => silentBoomEnvelope({ ta: 0, tb: 1e-9, sampleRate: SR }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
  expectFail(() => silentBoomEnvelope({ ta: 0, tb: 1, sampleRate: 1 }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
  expectFail(() => silentBoomEnvelope(undefined), 'DIRECTORSPEC_INVALID_SAMPLE_RATE', '/audio/sampleRate');
  expectFail(() => silentBoomEnvelope(null), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio');
  // P1-2：极大时间窗乘采样率溢出成 Infinity/NaN，越界安全整数一律拒收
  expectFail(() => silentBoomEnvelope({ ta: 1e305, tb: 2e305, sampleRate: SR }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
  expectFail(() => silentBoomEnvelope({ ta: 1e12, tb: 1e12 + 1, sampleRate: SR }), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/tb');
  for (const sampleRate of [0, -48000, 48000.5, NaN, Infinity, '48000', undefined, null, 769001, 2 ** 53]) {
    expectFail(() => silentBoomEnvelope({ ta: 1, tb: 2, sampleRate }), 'DIRECTORSPEC_INVALID_SAMPLE_RATE', '/audio/sampleRate');
  }
  for (const bad of [[{ jt: NaN, t0: 2 }, '/audio/jt'], [{ jt: -1, t0: 2 }, '/audio/jt'], [{ jt: 1, t0: NaN }, '/audio/t0'],
    [{ jt: 1, t0: -0.5 }, '/audio/t0'], [{ jt: 1, t0: Infinity }, '/audio/t0'], [{ jt: '1', t0: 2 }, '/audio/jt'], [{ t0: 2 }, '/audio/jt'], [undefined, '/audio/jt']]) {
    expectFail(() => jCutAudioIn(bad[0]), 'DIRECTORSPEC_INVALID_CUT_TIME', bad[1]);
  }

  // 包络与缓冲区：手搓的、越界的、坏下标的都不收
  const env = silentBoomEnvelope({ ta: 1, tb: 2, sampleRate: SR });
  for (const broken of [null, undefined, [], new Date(), { ...env, ramp: 0 }, { ...env, ramp: 5760 * 2 + 1 }, { ...env, gain: 0.5 }, { ...env, end: NaN }, { ...env, sampleRate: 0 }]) {
    expectFail(() => silentBoomGainAt(broken, env.start + 1), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio');
    expectFail(() => applySilentBoom(new Float32Array(4), broken), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio');
  }
  for (const index of [NaN, -1, 1.5, undefined, '1']) {
    expectFail(() => silentBoomGainAt(env, index), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/index');
  }
  expectFail(() => applySilentBoom(new Int16Array(4), env), 'DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples');
  expectFail(() => applySilentBoom([0, 0, 0], env), 'DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples');
  expectFail(() => applySilentBoom(new Float32Array(4), env, -1), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/blockStart');
  expectFail(() => applySilentBoom(new Float32Array(4), env, NaN), 'DIRECTORSPEC_INVALID_CUT_TIME', '/audio/blockStart');
  expectFail(() => applySilentBoom(Float32Array.from([NaN]), env, env.start), 'DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples/0');
  expectFail(() => applySilentBoom(Float64Array.from([1, Infinity]), env, env.start), 'DIRECTORSPEC_INVALID_AUDIO_BUFFER', '/audio/samples/1');
  // 窗口之外的非有限采样不在挖槽触及的范围内，不拒
  assert.equal(Number.isNaN(applySilentBoom(Float32Array.from([NaN]), env)[0]), true);
  posSamples += 1;

  // P2-3：选项对象与包络只收无 getter 的普通对象，读值只读一次（防「先验后变」的 TOCTOU）
  for (const bad of [null, [], new Date(), 'audio', 5]) {
    expectFail(() => silentBoomEnvelope(bad), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio');
    expectFail(() => jCutAudioIn(bad), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio');
    expectFail(() => shotDirectives({ cut_style: 'silent_boom' }, bad), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio');
    expectFail(() => shotDirectives(bad, { cutAt: 0, endAt: 1 }), 'DIRECTORSPEC_INVALID_OPTIONS', '/optics');
  }
  expectFail(() => silentBoomEnvelope({ get ta() { return 1; }, tb: 2, sampleRate: SR }), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio/ta');
  expectFail(() => jCutAudioIn({ get jt() { return 1; }, t0: 2 }), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio/jt');
  expectFail(() => shotDirectives({ cut_style: 'j_cut' }, { get cutAt() { return 2; }, endAt: 3, dialogueAt: 2.5 }), 'DIRECTORSPEC_INVALID_OPTIONS', '/audio/cutAt');
  let looks = 0;
  const sneaky = { sampleRate: SR, start: SR, end: 2 * SR, ramp: 5760, get gain() { looks += 1; return looks === 1 ? 0.1 : 0.9; } };
  expectFail(() => silentBoomGainAt(sneaky, SR), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/gain');
  expectFail(() => applySilentBoom(new Float32Array(4), sneaky), 'DIRECTORSPEC_INVALID_CUT_WINDOW', '/audio/gain');
  assert.equal(looks, 0, 'getter 一次都不该被读');
  posSamples += 1;
});

test('DirectorSpec 编译落地：is_still_macro / silent_boom / j_cut 写进 FilmIR 镜头扩展的 directives，并随 OTIO 带出；不命中不写字段', () => {
  const tts = at_sec => ({ tts_anchors: [{ anchor_id: 'L001', at_sec, text_token: 'line' }] });
  const symbolic = target_offset_sec => ({ symbolic_tts_anchors: [{ anchor_id: 'SYM01', text: 'line', tts_text: 'line', target_offset_sec }] });
  const spec = {
    schema_version: DIRECTOR_SPEC_VERSION, project_title: 'Macro Cut Study', aspect_ratio: '16:9', fps: 24,
    story_digest_sha256: computeStoryDigest('A macro lens holds on a still drop before the boom lands.'),
    shots: [
      SHOT('S001', 1, { is_still_macro: true, cut_style: 'hard_beat' }),
      SHOT('S002', 1, { cut_style: 'silent_boom' }),
      SHOT('S003', 2, { cut_style: 'j_cut' }, { beats: [{ at_sec: 0.1, kind: 'hit' }], ...tts(0.5) }),
      SHOT('S004', 2, { cut_style: 'j_cut' }, tts(0.9)),
      SHOT('S005', 1, { cut_style: 'j_cut', is_still_macro: false }, symbolic(0.5)),
      SHOT('S006', 1, { cut_style: 'j_cut' }),
      SHOT('S007', 1, undefined),
      SHOT('S008', 1, { cut_style: 'breath_dip', is_still_macro: false }),
    ],
  };
  const plan = compileDirectorSpecToFilmIR(spec);
  const ext = plan.shots.map(s => s.extensions[DIRECTOR_SPEC_EXTENSION_NS]);
  const directiveOf = i => ext[i].directives;
  assert.deepEqual(directiveOf(0), { grade: ['hqdn3d=1.2:1.0:3.0:2.5'] });
  assert.deepEqual(directiveOf(1), { audio: { bgm_duck: { ta: 1, tb: 2, gain: 0.1, ramp_sec: 0.12 } } });
  assert.deepEqual(Object.keys(directiveOf(2)), ['audio']);
  assert.deepEqual(Object.keys(directiveOf(2).audio), ['j_cut']);
  assert.deepEqual({ ...directiveOf(2).audio.j_cut, audio_in: 0 }, { cut_at: 2, dialogue_at: 2.5, audio_in: 0 });
  near(directiveOf(2).audio.j_cut.audio_in, 2.15);
  // 节拍（beats）不是对白：S004 的对白晚于切点 0.9 s，保持原位，不写字段
  assert.deepEqual([3, 5, 6, 7].map(i => Object.hasOwn(ext[i], 'directives')), [false, false, false, false]);
  // 符号化 TTS 锚点也算对白起点：切点 6 s + 0.5 s = 6.5 s，入点 6.15 s
  assert.deepEqual({ ...directiveOf(4), audio: { ...directiveOf(4).audio, j_cut: { ...directiveOf(4).audio.j_cut, audio_in: 0 } } },
    { audio: { j_cut: { cut_at: 6, dialogue_at: 6.5, audio_in: 0 } } });
  near(directiveOf(4).audio.j_cut.audio_in, 6.15);
  assert.deepEqual(Object.keys(directiveOf(4)), ['audio'], 'is_still_macro: false 不出调色指令');
  posSamples += 12;

  // 两项都不写：所有镜头都没有 directives，画面与混音零变化
  const legacy = compileDirectorSpecToFilmIR({ ...spec, shots: [SHOT('S001', 1, { focal_length_mm: 50 }), SHOT('S002', 1, undefined)] });
  assert.deepEqual(legacy.shots.map(s => Object.hasOwn(s.extensions[DIRECTOR_SPEC_EXTENSION_NS], 'directives')), [false, false]);
  const unchanged = compileDirectorSpecToFilmIR({ ...spec, shots: [SHOT('S001', 1, { cut_style: 'j_cut' }, tts(0.3)), SHOT('S002', 1, { cut_style: 'silent_boom' }, tts(0.5))] });
  assert.deepEqual(unchanged.shots.map(s => Object.keys(s.extensions[DIRECTOR_SPEC_EXTENSION_NS].directives ?? {})), [[], ['audio']], '首镜 0.3 s 的对白早于 0.45 s：不提前');
  posSamples += 4;

  // 挖槽窗口直接能喂给 DSP：S002 的 [1, 2] s
  const duck = silentBoomEnvelope({ ...directiveOf(1).audio.bgm_duck, sampleRate: SR });
  assert.deepEqual([duck.start, duck.end, duck.ramp], [SR, 2 * SR, 5760]);
  posSamples += 1;

  // OTIO 侧车：视频轨 clip 带出整份 directives，audio_cues 轨只带声音那一份
  const otio = compileDirectorSpecToOtio(spec);
  const [videoTrack, audioTrack] = otio.tracks.children;
  const videoNs = i => videoTrack.children[i].metadata[BEIMING_OTIO_NS].extensions[DIRECTOR_SPEC_EXTENSION_NS].directives;
  const audioNs = i => audioTrack.children[i].metadata[DIRECTOR_SPEC_EXTENSION_NS];
  assert.deepEqual([0, 1, 2, 4].map(videoNs), [directiveOf(0), directiveOf(1), directiveOf(2), directiveOf(4)]);
  assert.deepEqual([0, 1, 2, 4].map(i => audioNs(i).directives), [directiveOf(0).audio, directiveOf(1).audio, directiveOf(2).audio, directiveOf(4).audio]);
  assert.deepEqual([3, 5, 6, 7].map(i => Object.hasOwn(audioNs(i), 'directives')), [false, false, false, false]);
  assert.deepEqual(audioTrack.children.map(c => [c.source_range.start_time.value, c.source_range.duration.value]), [[0, 24], [24, 24], [48, 48], [96, 48], [144, 24], [168, 24], [192, 24], [216, 24]], '画面切点与音频片段区间不动');
  posSamples += 3;
});

test('Codex P2 回归：含 silent_boom 镜头但没有任何 beat/TTS/SFX anchor 时，OTIO 仍产出 audio_cues 轨并带 bgm_duck', () => {
  const silentSpec = {
    schema_version: DIRECTOR_SPEC_VERSION, project_title: 'Pure Music Boom', aspect_ratio: '16:9', fps: 24,
    story_digest_sha256: computeStoryDigest('A quiet music bed until the silent boom lands.'),
    shots: [SHOT('S001', 2, { cut_style: 'silent_boom' }), SHOT('S002', 1, undefined)],
  };
  const silentOtio = compileDirectorSpecToOtio(silentSpec);
  assert.equal(silentOtio.tracks.children.length, 2, '无 anchor 但有 silent_boom 也要有 audio_cues 轨');
  const [videoTrack, audioTrack] = silentOtio.tracks.children;
  assert.equal(audioTrack.name, 'audio_cues');
  assert.deepEqual(audioTrack.markers, []);
  assert.deepEqual(audioTrack.children.map(c => c.metadata[DIRECTOR_SPEC_EXTENSION_NS].directives ?? null), [
    { bgm_duck: { ta: 0, tb: 2, gain: 0.1, ramp_sec: 0.12 } }, null,
  ]);
  assert.deepEqual(videoTrack.children[0].metadata[BEIMING_OTIO_NS].extensions[DIRECTOR_SPEC_EXTENSION_NS].directives.audio.bgm_duck, { ta: 0, tb: 2, gain: 0.1, ramp_sec: 0.12 });
  posSamples += 4;

  // 缺省：既没有 silent_boom / j_cut 也没有 anchor 的既有作品不建 audio_cues 轨，轨道与旧版一致
  const plainOtio = compileDirectorSpecToOtio({
    ...silentSpec, story_digest_sha256: computeStoryDigest('Plain shots without any audio cue.'),
    shots: [SHOT('S001', 2, { focal_length_mm: 50 }), SHOT('S002', 1, undefined)],
  });
  assert.deepEqual([plainOtio.tracks.children.length, plainOtio.tracks.children[0].children.length], [1, 2]);
  posSamples += 2;
});

test('样本分母守卫：正负样本与 DSP 实测采样都 > 0 并打印真实分母', (t) => {
  assert.ok(posSamples >= 135, `正样本分母不足：${posSamples}`);
  assert.ok(negSamples >= 120, `负样本分母不足：${negSamples}`);
  assert.ok(dspSamples >= 267000, `DSP 实测采样分母不足：${dspSamples}`);
  t.diagnostic(`optics_directives_pos_samples=${posSamples} optics_directives_neg_samples=${negSamples} optics_directives_dsp_samples=${dspSamples}`);
});
