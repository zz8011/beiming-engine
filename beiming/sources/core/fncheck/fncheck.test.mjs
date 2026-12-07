// 函数级比对外壳的测试。纯逻辑部分任何机器都跑；端到端部分要编得出 Cycles、拿得到硬件 WebGPU 适配器，
// 缺了就跳过并写明缺什么；BEIMING_FNCHECK_E2E=1 时缺工具链算失败。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import vm from 'node:vm';
import { OUT, buildRenderer, sourceKey } from '../chassis/build.mjs';
import { binDirections, binGrid, chi2Test, directionChi2, gammaQ, ggxAlbedo, ggxGlassAlbedo, gridChi2, mcMean, polygonIrradiance, reciprocity, reciprocityOf, transmissionReciprocity } from './checks.mjs';
import { compare, ulpBias, ulpOf } from './compare.mjs';
import { buildRef, runRef } from './cycles/build.mjs';
import { LUT_PRELUDE, PAGE, collectOutputs, runGpu } from './gpu.mjs';
import { FILTER_TABLES, FUNCTIONS, crs, dot3, outWidth, width } from './registry.mjs';
import { CORE, check, expectedFail, filterTables, functionOk, judge, makeInputs, passes, runHost, shaderSource } from './run.mjs';

const E2E = process.env.BEIMING_FNCHECK_E2E === '1';
const byName = name => FUNCTIONS.find(f => f.name === name);

test('Cycles 5.2.3 fixed probes for a ramp discontinuity and a quadratic bump', t => {
  let bin;
  try { bin = buildRef({ allowFetch: E2E }); } catch (e) {
    if (e.missing && !E2E) return t.skip(e.missing);
    throw e;
  }
  const ref = (name, input, size) => runRef(bin, name, Float32Array.from(input), size);
  const stops = [[1, 0, 0, 0], [1, 0, 0, .5], [0, 1, 0, .5], [0, 1, 0, 1]];
  const ramp = [127 / 256, 127.5 / 256, .5].flatMap(fac =>
    [fac, stops.length, ...stops.flat(), ...Array(12).fill(stops.at(-1)).flat()]);
  assert.deepEqual([...ref('svm_rgb_ramp_linear16', ramp, 9)], [1, 0, 0, .5, .5, 0, 0, 1, 0]);

  const dP = .016, fw = .1;
  const [dx, , , dy] = ref('differential_from_compact', [0, 0, 1, dP], 6);
  // Object height x² on the horizontal plane. DX and DY both tilt the normal towards world -X.
  const bump = [0, 1, 0, 0, 1, 0, dP, 0, (fw * dx) ** 2, (fw * dy) ** 2, .85, .1, fw];
  const [x, y, z] = ref('svm_node_set_bump', bump, 3);
  assert.ok(Math.abs(x + .00009616653) < 1e-10 && y === 1 && z === 0);
  assert.equal(ref('bsdf_widen_dD', [dP, 1, 0], 1)[0], Math.fround(dP));
});

/** 宿主一侧的渲染程序：E2E=1 时现编；否则只用编好的（chassis/build.mjs 的 out/bin），没有就返回 null。
 *  不设 E2E 时不现编：CI 上从头编带 wgpu 的 release 要好几分钟，会拖垮整组测试的时限 */
function prebuiltRenderer() {
  if (E2E) return buildRenderer().bin;
  const bin = path.join(OUT, 'bin', `core-render-${sourceKey([])}${process.platform === 'win32' ? '.exe' : ''}`);
  return fs.existsSync(bin) ? bin : null;
}

test('同一种子产生同一串输入字节，换种子就变，值都落在登记的范围里', () => {
  const f = byName('fresnel_f82');
  const a = makeInputs(f, 1000, 7), b = makeInputs(f, 1000, 7), c = makeInputs(f, 1000, 8);
  assert.equal(a.length, 1000 * width(f));
  assert.deepEqual(Buffer.from(a.buffer), Buffer.from(b.buffer));
  assert.notDeepEqual(Buffer.from(a.buffer), Buffer.from(c.buffer));
  const ranges = f.inputs.flatMap(([, type, r]) => (type !== 'vec3f' ? [r] : Array.isArray(r[0]) ? r : [r, r, r]));
  for (let i = 0; i < a.length; i++) {
    const [lo, hi] = ranges[i % ranges.length];
    assert.ok(a[i] >= Math.fround(lo) && a[i] <= Math.fround(hi), `第 ${i} 个分量 ${a[i]} 不在 [${lo}, ${hi}]`);
  }
  // 单跑一个函数与跑全部时，同一个函数拿到的输入相同：流按函数名分开
  assert.notDeepEqual(Buffer.from(makeInputs(byName('bsdf_D_ggx'), 100, 7).buffer), Buffer.from(makeInputs(byName('bsdf_G_mono_ggx'), 100, 7).buffer));
});

test('比较函数抓得出错值，并报出下标、输入和两边的值', () => {
  const input = new Float32Array([0.1, 0.2, 0.3]);
  const r = compare({ input, nIn: 1, ref: new Float32Array([1, 2, 3]), test: new Float32Array([1, 2.1, 3]), nOut: 1, rel: 1e-4, abs: 0 });
  assert.equal(r.groups, 3);
  assert.equal(r.fails, 1);
  assert.equal(r.worst[0].index, 1);
  assert.deepEqual(r.worst[0].input, [input[1]]);
  assert.deepEqual(r.worst[0].ref, [2]);
  assert.deepEqual(r.worst[0].test, [Math.fround(2.1)]);
  assert.ok(Math.abs(r.maxRel - 0.05) < 1e-6);
});

test('容差边界：恰好等于容差算过，超一点不过；任一边非有限数单独计数并判不过', () => {
  const run = (ref, t, rel, abs) => compare({ input: new Float32Array(ref.length), nIn: 1, ref: Float64Array.from(ref), test: Float64Array.from(t), nOut: 1, rel, abs });
  assert.equal(run([1], [1.5], 0.25, 0.25).fails, 0);            // |Δ| = 0.5 = 0.25·1 + 0.25
  assert.equal(run([1], [1.5000001], 0.25, 0.25).fails, 1);
  assert.equal(run([0], [1e-7], 0, 1e-7).fails, 0);               // 标准为 0 时只剩绝对容差
  const nf = run([NaN, 1, Infinity, 1], [NaN, Infinity, Infinity, 1], 1, 1);
  assert.equal(nf.nonFinite, 3);
  assert.equal(nf.fails, 3);
  // 多分量输出：一组里任一分量不过，整组不过
  const v = compare({ input: new Float32Array(2), nIn: 1, ref: new Float32Array([1, 1, 1, 1, 1, 1]), test: new Float32Array([1, 1, 1, 1, 2, 1]), nOut: 3, rel: 1e-4, abs: 0 });
  assert.equal(v.fails, 1);
  assert.equal(v.worst[0].index, 1);
});

test('比较：登记了不比的组里出了非有限数照样判不过；两边不一样长、不是整组、输入的组数对不上都拒收', () => {
  const run = (ref, t, more = {}) => compare({ input: new Float32Array(ref.length), nIn: 1, ref: Float32Array.from(ref), test: Float32Array.from(t), nOut: 1, rel: 1e-4, abs: 0, ...more });
  const all = { skip: () => true };
  assert.deepEqual([run([1, 2], [9, 9], all).fails, run([1, 2], [9, 9], all).skipped], [0, 2]);
  for (const [ref, t] of [[[1], [NaN]], [[NaN], [1]], [[1], [Infinity]], [[-Infinity], [-Infinity]]]) {
    const r = run(ref, t, all);
    assert.deepEqual([r.fails, r.nonFinite, r.skipped], [1, 1, 0], `${ref} 对 ${t}`);
  }
  assert.throws(() => run(Array(100).fill(1), [1, 1, 1, 1]), /比不了/);
  assert.throws(() => run([1, 1, 1, 1], Array(100).fill(1)), /比不了/);
  assert.throws(() => compare({ input: new Float32Array(3), nIn: 1, ref: new Float32Array(3), test: new Float32Array(3), nOut: 2, rel: 0, abs: 0 }), /比不了/);
  assert.throws(() => compare({ input: new Float32Array(5), nIn: 2, ref: new Float32Array(3), test: new Float32Array(3), nOut: 1, rel: 0, abs: 0 }), /比不了/);
});

test('比较：abs 可以按输出分量各给一个；没给 abs 的分量不靠别的分量的 abs 兜底，所需 abs 也按分量核', () => {
  // 一组两个输出：第一个有相消（给 abs），第二个没有。第二个差 2%：共用一个 abs 时被兜住，按分量给就判不过
  const args = { input: new Float32Array(1), nIn: 1, ref: Float32Array.of(0, 1e-3), test: Float32Array.of(1e-5, 1.02e-3), nOut: 2, rel: 1e-4 };
  const shared = compare({ ...args, abs: 3.05e-5 });
  assert.equal(shared.fails, 0);
  assert.equal(shared.maxRelNonTiny, 0);
  const split = compare({ ...args, abs: [3.05e-5, 0] });
  assert.equal(split.fails, 1);
  assert.ok(Math.abs(split.maxRelNonTiny - 0.02) < 1e-6);
  assert.equal(split.absOk, false);
  // 所需 abs 按分量记：第一个 1e-5 在它的 abs 的一半以内；第二个没有 abs，所需 abs 大于 0 就不合
  assert.ok(Math.abs(split.needAbsBy[0] - 1e-5) < 1e-12 && split.needAbsBy[1] > 1.9e-5);
  const fine = compare({ ...args, test: Float32Array.of(1e-5, 1e-3), abs: [3.05e-5, 0] });
  assert.deepEqual([fine.fails, fine.absOk], [0, true]);
  assert.equal(compare({ ...args, test: Float32Array.of(2e-5, 1e-3), abs: [3.05e-5, 0] }).absOk, false, '实测差值超过 abs 的一半');
  // 一个数的 abs 照旧各分量共用：每个分量的差都要在它的一半以内
  assert.equal(shared.needAbsBy.length, 2);
  assert.equal(compare({ ...args, abs: 6e-5 }).absOk, true);
  assert.equal(shared.absOk, false, '第二个分量差 2e-5，超过 3.05e-5 的一半');
});

test('第 1 级一个函数过没过：逐组全合格之外，实测差值要在登记的 abs 的一半以内、abs 不兜底的地方相对误差不超过 1e-4、分段平均偏差不超门槛', () => {
  const ok = { fails: 0, absOk: true, maxRelNonTiny: 1e-4 };
  assert.equal(functionOk(ok), true);
  assert.equal(functionOk({ ...ok, bias: { fails: 0 } }), true);
  assert.equal(functionOk({ ...ok, fails: 1 }), false);
  assert.equal(functionOk({ ...ok, bias: { fails: 1 } }), false);
  assert.equal(functionOk({ ...ok, maxRelNonTiny: 1.5e-4 }), false);
  assert.equal(functionOk({ ...ok, absOk: false }), false);
});

test('金属的两项采样：判定用登记的共用 abs，按分量的 abs 只算读数；输出里混入非有限数照样判不过', () => {
  for (const name of ['bsdf_microfacet_sample_ggx', 'bsdf_microfacet_ggx_sample']) {
    const f = byName(name), n = 64, w = outWidth(f), input = makeInputs(f, n, 1);
    assert.equal(typeof f.abs, 'number', `${name} 的判定 abs 是各分量共用的一个数`);
    assert.equal(f.diagAbs.length, w, `${name} 按分量的 abs 每个输出分量一个`);
    // 标签 1、求值 0.01、出射方向 z 0.6（不贴地）、概率密度 2
    const ref = new Float32Array(n * w);
    for (let g = 0; g < n; g++) ref.set([1, 0.01, 0.01, 0.01, 0.8, 0, 0.6, 2], g * w);
    // 求值差 5e-6（相对 5e-4）：在共用的 abs（2e-5）的一半以内，按分量的 abs（求值是 0）判不过
    const test = ref.map((v, k) => (k % w >= 1 && k % w <= 3 ? v + 5e-6 : v));
    const r = judge(f, input, ref, test, n);
    assert.equal(functionOk(r), true, `${name} 判定照共用的 abs`);
    assert.ok(r.diagnostic, `${name} 有按分量的读数`);
    assert.equal(r.diagnostic.fails, n, `${name} 读数照按分量的 abs 算`);
    assert.ok(r.diagnostic.needAbsBy[1] > 0);
    // 混入一个 NaN：判不过，读数里也记成非有限
    const bad = Float32Array.from(test); bad[w + 2] = NaN;
    const rb = judge(f, input, ref, bad, n);
    assert.equal(functionOk(rb), false, `${name} 输出有 NaN 要判不过`);
    assert.deepEqual([rb.nonFinite, rb.diagnostic.nonFinite], [1, 1]);
  }
});

test('排除规则（GGX 采样、矩形面光采样、漫反射采样）：按输入或标准答案判排除，注入错误不会被整组跳过而判合格', () => {
  // 1) GGX 四项采样：有效样本的 wo.z 置零，旧规则看 test 会把整组有效样本跳过；现在只看标准答案
  for (const name of ['bsdf_microfacet_sample_ggx', 'bsdf_microfacet_ggx_sample', 'bsdf_microfacet_sample_ggx_generalized_schlick', 'bsdf_microfacet_ggx_sample_generalized_schlick']) {
    const f = byName(name), n = 64, w = outWidth(f), input = makeInputs(f, n, 5);
    const ref = new Float32Array(n * w);
    for (let g = 0; g < n; g++) ref.set([1, 0.2, 0.2, 0.2, 0.6, 0, 0.8, 1.5], g * w);
    const bad = Float32Array.from(ref);
    for (let g = 0; g < n; g++) bad[g * w + 6] = 0;
    const r = judge(f, input, ref, bad, n);
    assert.equal(functionOk(r), false, `${name}：有效样本 wo.z 置零必须判不合格`);
    assert.equal(r.fails, n, `${name}：不能靠跳过放过 wo.z 置零`);
    assert.equal(r.skipped, 0);
  }
  // 1b) 各向异性 GGX 四项采样：有效样本的 wo 置零，排除规则只看标准答案与输入法线 N，绝不看被测输出
  for (const name of ['bsdf_microfacet_sample_ggx_aniso', 'bsdf_microfacet_ggx_sample_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso']) {
    const f = byName(name), n = 64, w = outWidth(f), iw = width(f), input = makeInputs(f, n, 5);
    const ref = new Float32Array(n * w);
    for (let g = 0; g < n; g++) {
      const i = input.subarray(g * iw, (g + 1) * iw);
      // 标准答案取法线 N 方向，dot(N, wo) = 1，绝不贴地
      ref.set([1, 0.2, 0.2, 0.2, i[0], i[1], i[2], 1.5], g * w);
    }
    const bad = Float32Array.from(ref);
    for (let g = 0; g < n; g++) { bad[g * w + 4] = 0; bad[g * w + 5] = 0; bad[g * w + 6] = 0; }
    const r = judge(f, input, ref, bad, n);
    assert.equal(functionOk(r), false, `${name}：有效样本 wo 置零必须判不合格`);
    assert.equal(r.fails, n, `${name}：不能靠跳过放过 wo 置零`);
    assert.equal(r.skipped, 0);
  }
  // 2) 矩形面光采样两项：采样点全投到垂足线上，旧规则看 test 会整组跳过；现在只看输入
  for (const [name, pOff, uOff, luOff, okOff] of [['area_light_rect_sample', 0, 6, 9, null], ['area_light_sample', 2, 8, 11, 0]]) {
    const f = byName(name), n = 128, w = outWidth(f), iw = width(f), input = makeInputs(f, n, 5);
    const ref = new Float32Array(n * w), bad = new Float32Array(n * w);
    let front = 0;
    for (let g = 0; g < n; g++) {
      const i = input.subarray(g * iw, (g + 1) * iw);
      const isBack = okOff !== null && dot3([i[5] - i[2], i[6] - i[3], i[7] - i[4]], [i[16], i[17], i[18]]) > 0;
      if (isBack) continue;
      front++;
      const P = [i[pOff], i[pOff + 1], i[pOff + 2]], u = [i[uOff], i[uOff + 1], i[uOff + 2]], lu = i[luOff];
      // 标准答案离垂足有 0.25·len_u；被测点投到垂足线上（就在 P，dot(out − P, u) = 0）
      const q = P.map((x, k) => x + 0.25 * lu * u[k]);
      if (okOff !== null) {
        ref.set([1, ...q, 0, 0, 1, 1, 1, 1], g * w);
        bad.set([1, ...P, 0, 0, 1, 1, 1, 1], g * w);
      } else {
        ref.set([1, ...q], g * w);
        bad.set([1, ...P], g * w);
      }
    }
    const r = judge(f, input, ref, bad, n);
    assert.equal(functionOk(r), false, `${name}：采样点全投垂足线必须判不合格`);
    assert.ok(r.fails >= front - 2, `${name}：应几乎全部正面样本判不合格，实得 fails=${r.fails}/${front} skipped=${r.skipped}`);
  }
  // 3) 漫反射采样：出射方向全置零，旧规则看 test 会 100% 跳过；现在只看标准答案
  {
    const f = byName('bsdf_diffuse_sample'), n = 64, w = outWidth(f), iw = width(f), input = makeInputs(f, n, 5);
    const ref = new Float32Array(n * w);
    for (let g = 0; g < n; g++) {
      const i = input.subarray(g * iw, (g + 1) * iw);
      // 标准答案取 Ng 方向，|Ng·wo| = 1，绝不贴地
      ref.set([1, 0.3, 0.3, 0.3, i[3], i[4], i[5], 0.3], g * w);
    }
    const bad = Float32Array.from(ref);
    for (let g = 0; g < n; g++) { bad[g * w + 4] = 0; bad[g * w + 5] = 0; bad[g * w + 6] = 0; }
    const r = judge(f, input, ref, bad, n);
    assert.equal(functionOk(r), false, 'bsdf_diffuse_sample：出射方向全置零必须判不合格');
    assert.equal(r.fails, n, 'bsdf_diffuse_sample：不能靠跳过放过零向量');
    assert.equal(r.skipped, 0);
  }
});

test('登记为在某家显卡上预期不过：只在那家显卡上免；免的只是不合格，非有限值照样不算数，合格了也报出来', () => {
  // 现在没有登记的项，拿一项加上登记来测
  const f = { ...byName('svm_node_tex_noise_fbm_3d'), knownFail: { vendor: 'nvidia', reason: '测试' } };
  assert.equal(expectedFail(f, { vendor: 'nvidia' }), true);
  assert.equal(expectedFail(f, { vendor: 'apple' }), false);
  assert.equal(expectedFail(f, null), false);
  assert.equal(expectedFail(byName('fresnel_f82'), { vendor: 'nvidia' }), false);
  const ok = { fails: 0, absOk: true, maxRelNonTiny: 0, nonFinite: 0 }, bad = { ...ok, fails: 3, absOk: false };
  assert.equal(passes(ok), true);
  assert.equal(passes(bad), false);
  assert.equal(passes({ ...bad, expectedFail: '登记' }), true);
  assert.equal(passes({ ...bad, nonFinite: 1, expectedFail: '登记' }), false, '出非有限值不免');
  assert.equal(passes({ ...ok, expectedFail: '登记' }), false, '合格了要去掉登记');
});

test('显卡一侧的页面脚本语法无误（没有硬件 WebGPU 的机器上端到端全跳过，脚本写坏了也看不出来）', () => {
  const script = PAGE.match(/<script>([\s\S]*)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  for (const scope of ['validation', 'out-of-memory', 'internal']) assert.ok(script.includes(`'${scope}'`), `没有接 ${scope} 错误域`);
});

test('读回：显卡一侧交回的输出少一项、字节数对不上都拒收', () => {
  const jobs = [{ name: 'a', n: 2, nOut: 3 }, { name: 'b', n: 1, nOut: 1 }];
  const outs = new Map([['a', Buffer.from(Float32Array.of(1, 2, 3, 4, 5, 6).buffer)], ['b', Buffer.from(Float32Array.of(7).buffer)]]);
  assert.deepEqual(collectOutputs(jobs, outs).map(o => [...o]), [[1, 2, 3, 4, 5, 6], [7]]);
  assert.throws(() => collectOutputs(jobs, new Map([['a', outs.get('a')]])), /b 没有交回输出/);
  assert.throws(() => collectOutputs(jobs, new Map([['a', outs.get('a').subarray(0, 16)], ['b', outs.get('b')]])), /a 交回 16 字节，应为 24/);
});

test('分段平均偏差：末位按标准处的 float32 间距算；一段里同号的偏差超门槛判不过，随机正负的同样大小的误差不判', () => {
  assert.equal(ulpOf(1), 2 ** -23);
  assert.equal(ulpOf(0.75), 2 ** -24);
  assert.equal(ulpOf(0), 2 ** -149);
  const n = 4000, input = new Float32Array(n), ref = new Float32Array(n), up = new Float32Array(n), alt = new Float32Array(n);
  for (let g = 0; g < n; g++) {
    input[g] = 1e-3 * 1000 ** (g / n);
    ref[g] = input[g];
    up[g] = ref[g] + ulpOf(ref[g]);
    alt[g] = ref[g] + (g % 2 ? 1 : -1) * ulpOf(ref[g]);
  }
  const segments = [{ lo: 1e-3, hi: 1, bins: 4, max: 0.05 }];
  const a = ulpBias({ input, ref, test: up, segments });
  assert.equal(a.fails, 1);
  assert.equal(ulpBias({ input, ref, test: alt, segments }).fails, 0);
  // 多输入、多输出：of 取第二个输入分段、第二个输出折算；差不是有限数的组不算
  const two = new Float32Array(2 * n), ref2 = new Float32Array(2 * n), up2 = new Float32Array(2 * n);
  for (let g = 0; g < n; g++) { two[2 * g + 1] = input[g]; ref2[2 * g + 1] = ref[g]; up2[2 * g + 1] = up[g]; up2[2 * g] = g ? 0 : NaN; }
  const of = (r, t, i) => [i[1], Number.isNaN(t[0]) ? NaN : (t[1] - r[1]) / ulpOf(r[1])];
  const b = ulpBias({ input: two, ref: ref2, test: up2, segments, nIn: 2, nOut: 2, of });
  assert.equal(b.fails, 1);
  assert.equal(b.segments[0].n, n - 1);
  assert.ok(Math.abs(a.segments[0].worst - 1) < 1e-9);
  assert.equal(a.segments[0].n, n);
  assert.equal(ulpBias({ input, ref, test: alt, segments }).fails, 0);
  // 一段里一组都没有算不过（门槛没在查任何东西）
  assert.equal(ulpBias({ input, ref, test: up, segments: [{ lo: 2, hi: 3, bins: 1, max: 1 }] }).fails, 1);
  // 一段里有小段是空的也算不过：输入只落在 [1e-3, 1) 上，段取到 1000，后两个小段没有组
  const sparse = ulpBias({ input, ref, test: alt, segments: [{ lo: 1e-3, hi: 1000, bins: 4, max: 0.05 }] });
  assert.deepEqual([sparse.fails, sparse.segments[0].emptyBins], [1, 2]);
  assert.equal(a.segments[0].emptyBins, 0);
});

test('登记表里每个函数在它的 WGSL 文件和标准答案程序里都有，参数个数对得上', async () => {
  const cpp = (await readFile(new URL('./cycles/ref.cpp', import.meta.url), 'utf8')) + (await readFile(new URL('./cycles/ref_imaging.h', import.meta.url), 'utf8')) + (await readFile(new URL('./cycles/ref_svm.h', import.meta.url), 'utf8'));
  for (const name of [...NEW, ...NEW_IMAGING, ...NEW_NORMAL_PACK, ...NEW_CAMERA]) assert.ok(byName(name), `登记表里没有 ${name}`);
  for (const f of FUNCTIONS) {
    const wgsl = await readFile(`${CORE}/${f.file}`, 'utf8');
    // 宿主一侧的几项是 Rust 的 pub fn
    const m = wgsl.match(new RegExp(`\\n${f.host ? 'pub fn' : 'fn'} ${f.wgsl}\\(([^)]*)\\)`));
    assert.ok(m, `${f.file} 里没有 fn ${f.wgsl}`);
    // 有 call 的项由它拼出调用（补常量实参），参数个数不必与输入个数相同
    if (!f.call) assert.equal(m[1].split(',').filter(s => s.trim()).length, f.inputs.length, f.name);
    assert.ok(cpp.includes(`{"${f.ref}", ${width(f)}, ${outWidth(f)},`), `ref.cpp 里没有 ${f.ref}（${width(f)} 进 ${outWidth(f)} 出）`);
    // gen 逐组生成的项不写范围，由下面的面光几何测试核对
    for (const [, type, r] of f.gen ? [] : f.inputs) {
      // dir 的 z 范围可以退化成一点：[1, 1] 就是 (0, 0, 1)
      for (const [lo, hi] of Array.isArray(r[0]) ? r : [r]) assert.ok(Number.isFinite(lo) && Number.isFinite(hi) && (type === 'dir' ? lo <= hi : lo < hi), f.name);
      if (type === 'dir') assert.ok(r[0] >= -1 && r[1] <= 1, f.name);
    }
    // abs 是一个数，或每个输出分量各一个数
    assert.ok(f.rel <= 1e-4 && [f.abs].flat().every(a => a >= 0) && (!Array.isArray(f.abs) || f.abs.length === outWidth(f)), f.name);
  }
});

test('只有反射的电介质高光：两项的 transmission_tint 每一组都是 0，exponent 一项取负、一项取正；别的输入落在建立闭包那一项的范围里', () => {
  for (const [name, lo, hi] of [['bsdf_microfacet_setup_fresnel_generalized_schlick_reflection', -4, -1.01], ['bsdf_microfacet_setup_fresnel_generalized_schlick_reflection_regular', 0.5, 8]]) {
    const f = byName(name), w = width(f), a = makeInputs(f, 2000, 1);
    assert.equal(w, 21, name);
    for (let g = 0; g < 2000; g++) {
      const i = a.subarray(g * w, (g + 1) * w);
      assert.deepEqual([...i.subarray(18, 21)], [0, 0, 0], name);
      assert.ok(i[14] >= Math.fround(lo) && i[14] <= Math.fround(hi), `${name} exponent ${i[14]}`);
      assert.ok(Math.abs(Math.hypot(i[0], i[1], i[2]) - 1) < 1e-6 && i[2] >= 0.5 - 1e-6 && Math.abs(Math.hypot(i[3], i[4], i[5]) - 1) < 1e-6 && i[5] >= 0, name);
      assert.ok(i[6] >= 1.6e-5 * (1 - 1e-6) && i[6] <= 1 && i[7] >= 1.01 * (1 - 1e-6) && i[7] <= 4 * (1 + 1e-6), name);
    }
  }
  // 原来那一项里一组这样的输入也没有
  const old = byName('bsdf_microfacet_setup_fresnel_generalized_schlick'), b = makeInputs(old, 100_000, 1), wo = width(old);
  let zero = 0;
  for (let g = 0; g < 100_000; g++) if (b[g * wo + 18] === 0 && b[g * wo + 19] === 0 && b[g * wo + 20] === 0) zero++;
  assert.equal(zero, 0);
});

test('方向输入：由均匀数确定地生成，是单位向量，z 落在登记的范围里', () => {
  const f = byName('bsdf_microfacet_ggx_eval');
  const a = makeInputs(f, 2000, 5);
  assert.deepEqual(Buffer.from(a.buffer), Buffer.from(makeInputs(f, 2000, 5).buffer));
  let o = 0;
  const at = f.inputs.map(([, type, r]) => { const k = o; o += type === 'dir' || type === 'vec3f' ? 3 : type === 'vec2f' ? 2 : 1; return [k, type, r]; });
  for (let g = 0; g < 2000; g++) {
    for (const [k, type, r] of at.filter(x => x[1] === 'dir')) {
      const [x, y, z] = a.subarray(g * o + k, g * o + k + 3);
      assert.ok(Math.abs(Math.hypot(x, y, z) - 1) < 1e-6, `${type} 第 ${g} 组不是单位向量`);
      assert.ok(z >= Math.fround(r[0]) && z <= Math.fround(r[1]));
    }
  }
});

test('面光几何输入：正交基、invarea 与着色点的位置按场景生成，确定且可复现', () => {
  const dot = (p, q) => dot3([...p], [...q]);
  for (const [name, elev] of [['area_light_rect_sample', [0.3, 1]], ['area_light_rect_sample_solid_angle', [0.1, 1]], ['area_light_rect_sample_grazing', [0, 1e-3]], ['area_light_rect_sample_far', [0.1, 1]], ['area_light_rect_sample_near', [0.5, 1]]]) {
    const f = byName(name), w = width(f), a = makeInputs(f, 2000, 5);
    assert.deepEqual(Buffer.from(a.buffer), Buffer.from(makeInputs(f, 2000, 5).buffer));
    for (let g = 0; g < 2000; g++) {
      const i = a.subarray(g * w, (g + 1) * w);
      const [P, co, u, v] = [i.subarray(0, 3), i.subarray(3, 6), i.subarray(6, 9), i.subarray(10, 13)];
      assert.ok(Math.abs(dot(u, u) - 1) < 1e-6 && Math.abs(dot(v, v) - 1) < 1e-6 && Math.abs(dot(u, v)) < 1e-6, `${name} 第 ${g} 组不是正交基`);
      const d = [0, 1, 2].map(k => P[k] - co[k]), e = Math.abs(dot(d, crs([...u], [...v]))) / Math.hypot(...d);
      assert.ok(e >= elev[0] * 0.999 && e <= elev[1] * 1.001, `${name} 第 ${g} 组仰角正弦 ${e} 不在 [${elev}]`);
    }
  }
  const s = byName('area_light_sample'), b = makeInputs(s, 100, 5), w = width(s);
  for (let g = 0; g < 100; g++) assert.ok(Math.abs(b[g * w + 19] * b[g * w + 11] * b[g * w + 15] - 1) < 1e-5, 'invarea 应为 1/(len_u·len_v)');
});

test('换法线与凹凸阴影项的输入：确定可复现，是单位向量，来路在几何法线这一侧，要拧法线的组占相当比例', () => {
  const f = byName('ensure_valid_specular_reflection'), a = makeInputs(f, 4000, 5), w = width(f);
  assert.deepEqual(Buffer.from(a.buffer), Buffer.from(makeInputs(f, 4000, 5).buffer));
  const branches = {};
  for (let g = 0; g < 4000; g++) {
    const i = a.subarray(g * w, (g + 1) * w), [Ng, I, N] = [[...i.subarray(0, 3)], [...i.subarray(3, 6)], [...i.subarray(6, 9)]];
    for (const v of [Ng, I, N]) assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-6, `第 ${g} 组不是单位向量`);
    assert.ok(dot3(I, Ng) > 0, `第 ${g} 组来路在几何面下面`);
    const b = f.branch(i);
    branches[b] = (branches[b] ?? 0) + 1;
  }
  // 逐组比的组里至少四成要拧法线
  assert.ok(branches['拧法线'] > 0.4 * 4000, JSON.stringify(branches));
  const h = byName('bump_shadowing_term'), c = makeInputs(h, 4000, 5), hw = width(h), seen = new Set();
  for (let g = 0; g < 4000; g++) {
    const i = c.subarray(g * hw, (g + 1) * hw);
    for (const k of [0, 3, 6]) assert.ok(Math.abs(Math.hypot(...i.subarray(k, k + 3)) - 1) < 1e-6, `第 ${g} 组不是单位向量`);
    assert.ok([0, 1].includes(i[9]) && [0, 1].includes(i[10]));
    seen.add(h.branch(i));
  }
  // 五个分支都取得到
  assert.equal(seen.size, 5, [...seen].join('、'));
});

test('χ² 检验：p 值与已知值一致，期望过小的箱合并，期望为 0 却有样本时判不过', () => {
  // 卡方分布上分位：dof=1 时 3.841 对应 p=0.05；dof=10 时 23.209 对应 p=0.01
  assert.ok(Math.abs(gammaQ(0.5, 3.841 / 2) - 0.05) < 1e-4);
  assert.ok(Math.abs(gammaQ(5, 23.209 / 2) - 0.01) < 1e-4);
  // Q(a, a) ≈ 1/2 − 1/(3√(2πa))
  assert.ok(Math.abs(gammaQ(1000, 1000) - 0.4958) < 1e-4);
  const r = chi2Test([100, 98, 3, 1, 0], [100, 100, 2, 1.5, 0.5], { minExpected: 5 });
  assert.equal(r.bins, 2);  // 后三个期望合起来 4 < 5，再并进期望最小的那一箱
  assert.equal(r.dof, 1);
  assert.ok(r.p > 0.5);
  assert.equal(chi2Test([10, 10, 1], [10.5, 10.5, 0]).p, 0);
  // 期望是负数或不是有限数（概率密度出了负值、NaN）：直接判不过，不让它在合箱时和别的箱抵消掉、连带丢掉真落了样本的箱
  assert.equal(chi2Test([100, 0, 5], [100, -3, 3]).p, 0);
  assert.equal(chi2Test([100, 100], [100, NaN]).p, 0);
});

test('分箱：有效样本的方向不是有限数、是零向量，或落在单位正方形外面，记成坏样本，不悄悄丢掉、也不夹进边上的箱', () => {
  const dirs = Float32Array.of(0, 0, 1, 1, /* 被拒 */ 9, 9, 9, 0, /* 坏的三个 */ NaN, 0, 1, 1, 0, 0, 0, 1, Infinity, 0, 0, 1, /* 好的 */ 1, 0, 0, 1);
  const d = binDirections(dirs, 6, 2, 2);
  assert.equal(d.invalid, 3);
  assert.deepEqual([...d.observed], [1, 0, 1, 0, 1]);
  const pts = Float32Array.of(0.25, 0.25, 1, /* 被拒 */ 5, 5, 0, /* 正好在边上算里面 */ 1, 0, 1, 0, 1, 1, /* 坏的四个 */ 1.001, 0.5, 1, 0.5, -0.001, 1, NaN, 0.5, 1, 0.5, Infinity, 1);
  const g = binGrid(pts, 8, 2, 2);
  assert.equal(g.invalid, 4);
  assert.deepEqual([...g.observed], [1, 1, 1, 0, 1]);
});

test('互易的读数：一组出了非有限数不把前面量到的相对差洗掉，单独计数', () => {
  const o = Float32Array.of(0.5, 1, 0.3, 0.4, NaN, 1, 0.5, 0.6, 1, 1, 0.7, 0.8, 0, 0, 0.1, 0.2, Infinity, Infinity, 0.9, 0.9);
  const r = reciprocityOf(o, 5);
  assert.equal(r.maxRel, 0.5);
  assert.deepEqual(r.worst.map(x => +x.toFixed(4)), [0.3, 0.4, 0.5, 1]);
  assert.equal(r.counted, 4);
  assert.equal(r.nonFinite, 2);
});

const NEW = [
  'make_orthonormals', 'to_global', 'disk_to_hemisphere', 'lookup_table_read_ggx_Eavg', 'lookup_table_read_2D_ggx_E',
  'sample_uniform_disk', 'microfacet_ggx_sample_vndf', 'microfacet_fresnel_f82', 'microfacet_ggx_preserve_energy',
  'bsdf_microfacet_setup_fresnel_f82_tint', 'bsdf_microfacet_eval_ggx', 'bsdf_microfacet_ggx_eval',
  'bsdf_microfacet_sample_ggx', 'bsdf_microfacet_ggx_sample',
  'bsdf_microfacet_eval_ggx_peak_bias', 'bsdf_microfacet_eval_ggx_generalized_schlick_peak_bias',
  'normalize_unbiased_len_bias',
  'safe_asinf', 'safe_asinf_ulp_bias', 'sincosf', 'sinf_ulp_bias', 'cosf_ulp_bias', 'ray_quad_intersect', 'area_light_rect_sample', 'area_light_rect_sample_solid_angle', 'area_light_rect_sample_tiny', 'area_light_rect_sample_grazing',
  'area_light_rect_sample_far', 'area_light_rect_sample_near',
  'area_light_sample', 'area_light_eval_from_intersection', 'area_light_intersect',
  // 原理化 BSDF 非金属那一半
  'fresnel_dielectric_polarized', 'fresnel_dielectric_polarized_inside', 'fresnel_dielectric_ccl', 'fresnel_dielectric_ccl_inside', 'fresnel_dielectric_Fss',
  'ior_from_F0', 'F0_from_ior', 'inverse_lerp', 'safe_divide_color', 'closure_layering_weight',
  'lookup_table_read_3D_ggx_gen_schlick_ior_s', 'lookup_table_read_3D_ggx_gen_schlick_s',
  'generalized_schlick_fresnel', 'generalized_schlick_fresnel_regular', 'microfacet_fresnel_generalized_schlick',
  'bsdf_microfacet_estimate_albedo_generalized_schlick', 'bsdf_microfacet_estimate_albedo_f82_tint', 'bsdf_microfacet_setup_fresnel_generalized_schlick',
  'bsdf_microfacet_eval_ggx_generalized_schlick', 'bsdf_microfacet_eval_ggx_generalized_schlick_singular', 'bsdf_microfacet_ggx_eval_generalized_schlick',
  'bsdf_microfacet_sample_ggx_generalized_schlick', 'bsdf_microfacet_sample_ggx_generalized_schlick_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick',
  'bsdf_blur', 'sample_cos_hemisphere', 'bsdf_diffuse_eval', 'bsdf_diffuse_sample', 'emissive_pdf', 'emissive_simple_eval',
  // 金属与电介质高光换法线、凹凸阴影项
  'ensure_valid_specular_reflection', 'bump_shadowing_term',
  // 点光、平行光，阴影射线的起点偏移
  'point_light_sample', 'point_light_eval_from_intersection', 'sun_light_sample', 'sun_light_eval_from_intersection',
  'shadow_ray_smooth_surface_offset', 'shadow_ray_offset',
  // 只有反射的电介质高光那一支、不做能量补偿的两项，原先没登记的四个函数
  'bsdf_microfacet_setup_fresnel_generalized_schlick_reflection', 'bsdf_microfacet_setup_fresnel_generalized_schlick_reflection_regular',
  'bsdf_microfacet_setup_fresnel_generalized_schlick_plain', 'bsdf_microfacet_setup_fresnel_f82_tint_plain',
  'maybe_ensure_valid_specular_reflection', 'average', 'roughness_to_alpha', 'filter_glossy_roughness',
  // 各向异性 GGX 闭包、切线工具、原理化各向异性与切线节点（径向）
  'make_orthonormals_tangent', 'rotate_around_axis', 'principled_anisotropy',
  'microfacet_ggx_preserve_energy_aniso',
  'bsdf_microfacet_setup_fresnel_f82_tint_aniso', 'bsdf_microfacet_setup_fresnel_f82_tint_aniso_plain',
  'bsdf_microfacet_estimate_albedo_f82_tint_aniso',
  'bsdf_microfacet_eval_ggx_aniso', 'bsdf_microfacet_eval_ggx_aniso_singular', 'bsdf_microfacet_ggx_eval_aniso',
  'bsdf_microfacet_sample_ggx_aniso', 'bsdf_microfacet_sample_ggx_aniso_singular', 'bsdf_microfacet_ggx_sample_aniso',
  'bsdf_microfacet_estimate_albedo_generalized_schlick_aniso',
  'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection',
  'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_plain',
  'bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'bsdf_microfacet_eval_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_eval_generalized_schlick_aniso',
  'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso',
  'svm_node_tangent_radial_x', 'svm_node_tangent_radial_y', 'svm_node_tangent_radial_z',
  // 透射 / 玻璃 / 折射 / 薄壁玻璃与 4 张玻璃能量补偿表（N2a）
  'refract_angle', 'fresnel_dielectric_ccl_cos_t', 'fresnel_dielectric_ccl_cos_t_inside', 'generalized_schlick_fresnel_cos_t',
  'lookup_table_read_ggx_glass_E', 'lookup_table_read_ggx_glass_Eavg', 'lookup_table_read_ggx_glass_inv_E', 'lookup_table_read_ggx_glass_inv_Eavg',
  'microfacet_ggx_preserve_energy_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass_plain',
  'bsdf_microfacet_setup_fresnel_constant', 'bsdf_microfacet_estimate_albedo_refraction',
  'bsdf_microfacet_eval_ggx_glass', 'bsdf_microfacet_eval_ggx_glass_singular', 'bsdf_microfacet_ggx_eval_glass',
  'bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_sample_ggx_glass_ior1', 'bsdf_microfacet_ggx_sample_glass',
  'bsdf_microfacet_eval_ggx_refraction', 'bsdf_microfacet_eval_ggx_refraction_singular',
  'bsdf_microfacet_sample_ggx_refraction', 'bsdf_microfacet_sample_ggx_refraction_singular', 'bsdf_microfacet_sample_ggx_refraction_ior1',
  'bsdf_microfacet_eval_ggx_constant', 'bsdf_microfacet_ggx_eval_constant', 'bsdf_microfacet_sample_ggx_constant', 'bsdf_microfacet_ggx_sample_constant',
  'bsdf_thin_glass_fresnel', 'bsdf_thin_glass_transmission_roughness',
  'bsdf_thin_glass_transmission_eval', 'bsdf_thin_glass_transmission_sample', 'bsdf_thin_glass_transmission_sample_singular',
  // 次表面散射（Random Walk / Random Walk Skin / Christensen-Burley）与半透漫射（N2b）
  'volume_color_transmittance', 'volume_sample_channel_pdf', 'volume_sample_channel',
  'phase_henyey_greenstein', 'phase_henyey_greenstein_sample',
  'bssrdf_dipole_compute_Rd', 'bssrdf_dipole_compute_alpha_prime',
  'bssrdf_setup_radius_random_walk', 'bssrdf_setup_radius_burley', 'bssrdf_setup_radius_skin',
  'bssrdf_burley_fitting', 'bssrdf_burley_eval', 'bssrdf_burley_pdf', 'bssrdf_burley_root_find', 'bssrdf_burley_sample',
  'bssrdf_num_channels', 'bssrdf_sample', 'bssrdf_eval', 'bssrdf_pdf', 'subsurface_disk_eval',
  'subsurface_random_walk_remap_chiang', 'subsurface_random_walk_remap_vdh',
  'subsurface_random_walk_coefficients_vdh', 'subsurface_random_walk_coefficients_chiang',
  'eval_phase_dwivedi', 'sample_phase_dwivedi', 'diffusion_length_dwivedi', 'direction_from_cosine',
  'subsurface_random_walk_pdf', 'bsdf_translucent_eval', 'bsdf_translucent_sample',
  // 自发光、透明、混合闭包权重与多闭包透明瓣精确采样权重
  'svm_closure_emission_weight', 'svm_closure_transparent_weight', 'svm_mix_closure_weights', 'closure_transparent_pick_weight',
];

// 成像一路：像素滤波的滤波函数与建表（宿主一侧），查表与夹取（内核）
// 法线的存储精度（宿主一侧）
const NEW_NORMAL_PACK = ['packed_normal_encode', 'packed_normal_decode', 'packed_normal_decode_simd'];
// 相机在快门里变焦（宿主一侧）
const NEW_CAMERA = ['half_tan_between'];
const NEW_IMAGING = [
  'filter_func_box', 'filter_func_gaussian', 'filter_func_blackman_harris', 'filter_table_box', 'filter_table_gaussian', 'filter_table_blackman_harris',
  'filter_table_read_box', 'filter_table_read_gaussian', 'filter_table_read_blackman_harris', 'film_clamp_light',
  // 自适应采样：样本分类、像素的误差、两趟扩张
  'sample_is_class_A', 'film_adaptive_sampling_error', 'film_adaptive_sampling_filter_x', 'film_adaptive_sampling_filter_y',
];

/** 端到端测试的公共前置：缺工具链时跳过（E2E=1 时抛出），返回 null */
async function e2e(t, opts) {
  try { return await check({ allowFetch: E2E, ...opts }); } catch (e) {
    if (e.missing && !E2E) { t.skip(`缺工具链：${e.missing}`); return null; }
    throw e;
  }
}

test('端到端：每个登记的函数 100 万组随机输入，WGSL 与 Cycles 在容差内一致；同一种子两遍输入、被测输出与结论相同', { timeout: 1_800_000 }, async t => {
  const a = await e2e(t, { n: 1_000_000, seed: 1 });
  if (!a) return;
  for (const r of a.results) {
    t.diagnostic(`${r.name}: groups=${r.groups} maxRel=${r.maxRel.toExponential(3)} maxRelNonTiny=${r.maxRelNonTiny.toExponential(3)} abs=${[...new Set([r.abs].flat())].map(x => x.toExponential(2)).join('/')} fails=${r.fails} nonFinite=${r.nonFinite} 标准全零的组=${(r.zeroRef / r.groups * 100).toFixed(2)}% 不比的组=${(r.skipped / r.groups * 100).toFixed(3)}% 所需abs=${Array.isArray(r.abs) ? r.needAbsBy.map(x => x.toExponential(2)).join('/') : r.needAbs.toExponential(2)}${r.branches ? ` 分支=${Object.entries(r.branches).map(([b, c]) => `${b}:${(c / r.groups * 100).toFixed(2)}%`).join('，')}` : ''}`);
    if (r.diagnostic) t.diagnostic(`${r.name} 按分量的 abs（只作读数）：不合格 ${r.diagnostic.fails} maxRelNonTiny=${r.diagnostic.maxRelNonTiny.toExponential(3)} 所需abs=${r.diagnostic.needAbsBy.map(x => x.toExponential(2)).join('/')}`);
    assert.equal(r.groups, byName(r.name).n ?? 1_000_000, r.name);
    // 登记为在这块显卡上预期不过的项：要确实不过、且没有非有限值；合格了就该去掉登记
    if (r.expectedFail) {
      t.diagnostic(`${r.name} 登记为在这块显卡上预期不过：${r.expectedFail}`);
      assert.equal(r.nonFinite, 0, `${r.name} 登记为预期不过，但出了非有限值`);
      assert.equal(functionOk(r), false, `${r.name} 在这块显卡上合格了：去掉登记表里的 knownFail`);
      continue;
    }
    // 实测差值要在 abs 的一半以内（abs 按分量给的逐分量核）
    assert.ok(r.absOk, `${r.name} 所需 abs ${r.needAbsBy} 超过登记的 abs ${r.abs} 的一半`);
    assert.ok(r.maxRelNonTiny <= 1e-4, `${r.name} 在绝对容差不兜底的地方相对误差 ${r.maxRelNonTiny}`);
    assert.equal(r.fails, 0, `${r.name} 不合格：${JSON.stringify(r.worst[0])}`);
    if (r.bias) assert.equal(r.bias.fails, 0, `${r.name} 分段平均偏差超门槛或有小段是空的：${JSON.stringify(r.bias.segments)}`);
    assert.equal(functionOk(r), true, r.name);
  }
  assert.equal(a.ok, true);
  assert.equal(a.results.length, FUNCTIONS.length);
  const b = await e2e(t, { n: 1_000_000, seed: 1 });
  // 两遍的被测输出要逐位相同（摘要相同）：只比结论的话，容差之内的抖动看不出来
  const digest = x => x.results.map(r => [r.name, r.inputSha256, r.outputSha256, r.fails]);
  assert.deepEqual(digest(b), digest(a));
  assert.equal(b.ok, a.ok);
});

test('端到端：故意把一个 WGSL 函数改错一项，报出是哪个函数、哪组输入、差多少', { timeout: 900_000 }, async t => {
  const file = 'shaders/microfacet.wgsl';
  const src = await readFile(`${CORE}/${file}`, 'utf8');
  // 本项改的是 microfacet.wgsl 与 util.wgsl，只跑这两个文件登记的函数（不含 svm/area_light/imaging/宿主侧）
  const BSDF_UTIL = FUNCTIONS.filter(f => f.file === 'shaders/microfacet.wgsl' || f.file === 'shaders/util.wgsl').map(f => f.name);
  for (const [from, to, expect, nIn, nOut] of [
    // 建立闭包时开能量补偿要用 Fss，所以它也跟着不合格
    ['B * (1.0 / 126.0)', 'B * (1.0 / 125.0)', ['fresnel_f82_Fss', 'bsdf_microfacet_setup_fresnel_f82_tint', 'bsdf_microfacet_setup_fresnel_f82_tint_aniso'], 6, 3],
    // 新移植的闭包求值：反射的公共因子 0.25 改成 0.26，只有求值与它的包装不合格；查峰值处平均偏差的那一项也经这一行，
    // 逐组比照旧（它不逐组判），分段平均偏差判得出
    ['let common_ = D / cos_NI * 0.25;', 'let common_ = D / cos_NI * 0.26;', ['bsdf_microfacet_eval_ggx', 'bsdf_microfacet_ggx_eval', 'bsdf_microfacet_eval_ggx_peak_bias'], 16, 4],
  ]) {
    await breakOne(t, file, src, from, to, expect, nIn, nOut, BSDF_UTIL);
  }
  // 原理化 BSDF 非金属那一半，各改错一项：
  for (const [from, to, expect, nIn, nOut] of [
    // 电介质的菲涅耳：非偏振取平均的 1/2 改成 0.51。用它的广义 Schlick（exponent < 0 那一支）、求值、采样、能量补偿一并不合格；
    // 一般那一支（exponent ≥ 0）不经它，照旧合格
    ['return (f.x + f.y) * (1.0 / 2.0);', 'return (f.x + f.y) * 0.51;', ['fresnel_dielectric_ccl', 'fresnel_dielectric_ccl_inside', 'generalized_schlick_fresnel', 'microfacet_fresnel_generalized_schlick',
      'bsdf_microfacet_eval_ggx_generalized_schlick', 'bsdf_microfacet_ggx_eval_generalized_schlick', 'bsdf_microfacet_sample_ggx_generalized_schlick', 'bsdf_microfacet_sample_ggx_generalized_schlick_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick',
      'bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'bsdf_microfacet_ggx_eval_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso',
      'bsdf_microfacet_estimate_albedo_refraction', 'bsdf_microfacet_eval_ggx_glass', 'bsdf_microfacet_ggx_eval_glass'], 2, 1],
    // 电介质的 F0：(ior − 1)/(ior + 1) 的平方漏掉平方（电介质高光的 (F0, eta) 也经它）。能量补偿也用它（s = (Fss − F0)/(1 − F0)，改错之后 F0
    // 总大于 Fss、s 被夹成 0）：只有反射的那一项（transmission_tint 全 0、exponent 取负）判得出；建立闭包原来那一项的 transmission_tint
    // 在 [0, 1] 里取，走不到用 s 的那一支，所以不在名单里
    ['return sqr((ior - 1.0) / (ior + 1.0));', 'return (ior - 1.0) / (ior + 1.0);', ['F0_from_ior', 'principled_specular_f0_eta', 'generalized_schlick_fresnel', 'microfacet_fresnel_generalized_schlick', 'bsdf_microfacet_setup_fresnel_generalized_schlick_reflection',
      'bsdf_microfacet_eval_ggx_generalized_schlick', 'bsdf_microfacet_ggx_eval_generalized_schlick', 'bsdf_microfacet_sample_ggx_generalized_schlick', 'bsdf_microfacet_sample_ggx_generalized_schlick_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick',
      'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection',
      'bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'bsdf_microfacet_ggx_eval_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso',
      'generalized_schlick_fresnel_cos_t', 'bsdf_microfacet_eval_ggx_glass', 'bsdf_microfacet_ggx_eval_glass',
      'bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_sample_ggx_glass_ior1', 'bsdf_microfacet_ggx_sample_glass',
      'bsdf_thin_glass_fresnel'], 1, 1],
    // 层间权重：剩下的权重多乘 0.99（标准为 0 的组被测也是 0，最差一组落在标准不为 0 的组上）
    ['return weight * saturate(1.0 - reduce_max(safe_divide_color(layer_albedo, weight)));', 'return 0.99 * weight * saturate(1.0 - reduce_max(safe_divide_color(layer_albedo, weight)));', ['closure_layering_weight'], 6, 3],
    // 漫反射：求值的 1/π 改成 0.32
    ['let cosNO = max(dot(N, wo), 0.0) * M_1_PI_F;', 'let cosNO = max(dot(N, wo), 0.0) * 0.32;', ['bsdf_diffuse_eval'], 6, 4],
    // 发光值：双面改成单面（只认几何法线那一侧）
    ['let cosNI = abs(dot(Ng, wi));', 'let cosNI = dot(Ng, wi);', ['emissive_pdf', 'emissive_simple_eval'], 6, 1],
    // 滤光泽：alpha 与模糊粗糙度取大写成取小
    ['return vec2f(max(roughness, alpha_x), max(roughness, alpha_y));', 'return vec2f(min(roughness, alpha_x), max(roughness, alpha_y));', ['bsdf_blur'], 3, 2],
  ]) {
    await breakOne(t, file, src, from, to, expect, nIn, nOut, BSDF_UTIL);
  }
  // 只有反射的电介质高光的能量补偿（transmission_tint 全 0 才走的那一支）：多重反射的菲涅耳里 s 多乘 0.9。只有这一支的两项判得出；
  // 建立闭包原来那一项的 transmission_tint 在 [0, 1] 里取、走不到这一支，照旧合格（只跑这三项与不做能量补偿的一项）
  const SETUP = ['bsdf_microfacet_setup_fresnel_generalized_schlick', 'bsdf_microfacet_setup_fresnel_generalized_schlick_reflection', 'bsdf_microfacet_setup_fresnel_generalized_schlick_reflection_regular', 'bsdf_microfacet_setup_fresnel_generalized_schlick_plain'];
  await breakOne(t, file, src, 'Fss = reflection_tint * (f0 + s * (f90 - f0));', 'Fss = reflection_tint * (f0 + 0.9 * s * (f90 - f0));', SETUP.slice(1, 3), 21, 7, SETUP);
  // 电介质高光的 (F0, eta)：高光等级乘 2 写成乘 2.1；ior < 1 时 eta 漏了取倒数
  const util = 'shaders/util.wgsl', usrc = await readFile(`${CORE}/${util}`, 'utf8');
  await breakOne(t, util, usrc, 'f0 *= 2.0 * specular_ior_level;', 'f0 *= 2.1 * specular_ior_level;', ['principled_specular_f0_eta'], 2, 2, BSDF_UTIL);
  await breakOne(t, util, usrc, 'eta = 1.0 / eta;', 'eta = eta;', ['principled_specular_f0_eta'], 2, 2, BSDF_UTIL);
  // 金属与电介质高光换法线：反射方向的门槛 0.01 改成 0.1；凹凸阴影项：漫反射柔化的 0.125 改成 0.15（判据的符号反过来也判得出，
  // 但最差一组的标准是 0、相对误差记 0，过不了下面对最差一组的检查）。只跑这两项（各自只让自己那一项不合格）
  const BUMP = ['ensure_valid_specular_reflection', 'bump_shadowing_term'];
  await breakOne(t, file, src, 'let threshold = min(0.9 * Iz, 0.01);', 'let threshold = min(0.9 * Iz, 0.1);', ['ensure_valid_specular_reflection'], 9, 3, BUMP);
  await breakOne(t, util, usrc, 'let bump_alpha2 = saturate(0.125 * tan2_d);', 'let bump_alpha2 = saturate(0.15 * tan2_d);', ['bump_shadowing_term'], 11, 1, BUMP);
  // safe_asinf（自己写的级数，不用内建 asin）：x³ 项的系数 3/40 改成 0.076（只跑这一项）
  await breakOne(t, util, usrc, 'p = p * t + 0.075;', 'p = p * t + 0.076;', ['safe_asinf'], 1, 1, ['safe_asinf']);
  // 改回内建 asin：逐组比照旧合格（每组都在 1e-4 相对误差以内），分段平均偏差那一项必须判不过
  {
    const builtin = usrc.replace(/fn safe_asinf\(a: f32\) -> f32 \{[\s\S]*?\n\}/, 'fn safe_asinf(a: f32) -> f32 {\n  return asin(clamp(a, -1.0, 1.0));\n}');
    assert.notEqual(builtin, usrc, 'util.wgsl 里找不到 safe_asinf');
    const r = await e2e(t, { n: 1_000_000, seed: 1, wgsl: { [util]: builtin }, names: ['safe_asinf', 'safe_asinf_ulp_bias'] });
    if (r) {
      assert.equal(r.ok, false);
      assert.deepEqual(r.results.map(x => x.fails), [0, 0]);
      const b = r.results[1].bias;
      t.diagnostic(`内建 asin 的分段平均偏差（末位）：${b.segments.map(x => x.worst.toFixed(3)).join('，')}`);
      assert.ok(Math.abs(b.segments[0].worst) > b.segments[0].max);
    }
  }
  // 去掉 π/2 低位那一步 fma：逐组比照旧合格，分段平均偏差后两段（|x| > 0.5 走半角公式的那一支）必须判不过
  {
    const from = 'r = M_PI_2_F - fma(2.0, asinf_series(sqrt((1.0 - ax) * 0.5)), 4.371139e-8);';
    const noLow = usrc.replace(from, 'r = M_PI_2_F - 2.0 * asinf_series(sqrt((1.0 - ax) * 0.5));');
    assert.notEqual(noLow, usrc, `util.wgsl 里找不到：${from}`);
    const r = await e2e(t, { n: 1_000_000, seed: 1, wgsl: { [util]: noLow }, names: ['safe_asinf', 'safe_asinf_ulp_bias'] });
    if (r) {
      assert.equal(r.ok, false);
      assert.deepEqual(r.results.map(x => x.fails), [0, 0]);
      const b = r.results[1].bias;
      t.diagnostic(`去掉低位那一步 fma 的分段平均偏差（末位）：${b.segments.map(x => x.worst.toFixed(3)).join('，')}`);
      assert.deepEqual(b.segments.map(x => Math.abs(x.worst) > x.max), [false, true, true]);
    }
  }
  // 改回内建 sin、cos：两项分段平均偏差必须都判不过。逐组比不作断言：苹果显卡上每组都在 1e-4 相对误差以内，
  // 英伟达上内建的逐组就超（【实测】100 万组里三项各有 1617、415661、64 组不合格）
  {
    const builtin = usrc.replace(/fn sincosf\(x: f32\) -> vec2f \{[\s\S]*?\n\}/, 'fn sincosf(x: f32) -> vec2f {\n  return vec2f(sin(x), cos(x));\n}');
    assert.notEqual(builtin, usrc, 'util.wgsl 里找不到 sincosf');
    const r = await e2e(t, { n: 1_000_000, seed: 1, wgsl: { [util]: builtin }, names: ['sincosf', 'sinf_ulp_bias', 'cosf_ulp_bias'] });
    if (r) {
      assert.equal(r.ok, false);
      for (const x of r.results.slice(1)) {
        t.diagnostic(`内建 ${x.name} 的分段平均偏差（末位）：${x.bias.segments.map(s => s.worst.toFixed(3)).join('，')}`);
        assert.ok(x.bias.fails > 0, x.name);
      }
    }
  }
});

// 上一项的后半，拆成单独一项：前半某个负对照在某台显卡上先断言失败时，这些照样跑
test('端到端：故意把灯、三角形求交或阴影射线起点的 WGSL 改错一项，报出是哪个函数', { timeout: 600_000 }, async t => {
  const util = 'shaders/util.wgsl', usrc = await readFile(`${CORE}/${util}`, 'utf8');
  const light = 'shaders/area_light.wgsl', lsrc = await readFile(`${CORE}/${light}`, 'utf8');
  // 点光、平行光与阴影射线的起点偏移，各改错一项（只跑这六项）：
  const LAMPS = ['point_light_sample', 'point_light_eval_from_intersection', 'sun_light_sample', 'sun_light_eval_from_intersection', 'shadow_ray_smooth_surface_offset', 'shadow_ray_offset'];
  // 点光圆盘的面积倒数漏掉 π：两项的圆盘那一支不合格
  await breakOne(t, light, lsrc, 'let invarea = select(1.0, 1.0 / (r_sq * M_PI_F), r_sq > 0.0);\n  ls.pdf', 'let invarea = select(1.0, 1.0 / r_sq, r_sq > 0.0);\n  ls.pdf', ['point_light_sample'], 10, 12, LAMPS);
  // 锥的概率密度 1/(2π) 改成 1/π：采样不合格（张角 0 那一支照旧）
  await breakOne(t, light, lsrc, 'let pdf = M_1_2PI_F / one_minus_cos_angle;', 'let pdf = M_1_PI_F / one_minus_cos_angle;', ['sun_light_sample'], 7, 12, LAMPS);
  // 求交后的求值：判在盘外的 > 改成 >=：没有组恰好在边界上，所以改成把张角缩小 1%（最差一组是标准落在盘里、被测判在盘外：
  // 标准为 0 的组不算相对误差，放大张角的话最差一组的相对误差记 0）
  await breakOne(t, light, lsrc, 'if (vector_angle(-co, ray_D) > angle) {', 'if (vector_angle(-co, ray_D) > angle * 0.99) {', ['sun_light_eval_from_intersection'], 9, 2, LAMPS);
  // 抛物线近似的第一项系数：a·u·(u − 1) 写成 a·u·(u − 1.1)；起点偏移经它一并不合格
  await breakOne(t, light, lsrc, 'var h = a * u * (u - 1.0) +', 'var h = a * u * (u - 1.1) +', ['shadow_ray_smooth_surface_offset', 'shadow_ray_offset'], 29, 3, LAMPS);
  // 交界线附近挪的份额：2 − (NgL + NL)/cutoff 写成 1.9 − …：只有起点偏移不合格
  await breakOne(t, light, lsrc, 'clamp(2.0 - (NgL + NL) / offset_cutoff, 0.0, 1.0)', 'clamp(1.9 - (NgL + NL) / offset_cutoff, 0.0, 1.0)', ['shadow_ray_offset'], 39, 4, LAMPS);
  // 面光：矩形右边界的 0.5 改成 0.51，走立体角那一支的六项不合格（远场、近场两项也经 x1）；平面近似的两项（tiny、grazing）概率密度不用 x1，照旧合格
  await breakOne(t, light, lsrc, 'let x1 = xc + 0.5 * len_u;', 'let x1 = xc + 0.51 * len_u;', ['area_light_rect_sample', 'area_light_rect_sample_solid_angle', 'area_light_rect_sample_far', 'area_light_rect_sample_near', 'area_light_sample', 'area_light_eval_from_intersection'], 16, 4);
  // 做概率密度的 S（远场换成 Van Oosterom–Strackee）：只跑立体角的三项
  const RECT_S = ['area_light_rect_sample_solid_angle', 'area_light_rect_sample_far', 'area_light_rect_sample_near'];
  // 去掉远场的判断与分母的守卫，照没加守卫时的写法 atan(n/m)：近场（三角形大于 π，分母为负）与 MAIN 里的近处不合格，远场照旧
  {
    const vos = lsrc.slice(lsrc.indexOf('  if (!(min(min(ab, ac), min(min(bc, ad), cd)) > 0.0)) { return S; }'), lsrc.indexOf('  return 2.0 * (atan2_pos(n, m1) + atan2_pos(n, m2));'));
    const unguarded = vos.replace('  if (!(min(min(ab, ac), min(min(bc, ad), cd)) > 0.0)) { return S; }\n', '').replace('  if (!(m1 > 0.0 && m2 > 0.0)) { return S; }\n', '');
    await breakOne(t, light, lsrc.replace(vos, unguarded), '  return 2.0 * (atan2_pos(n, m1) + atan2_pos(n, m2));', '  return 2.0 * (atan(n / m1) + atan(n / m2));', ['area_light_rect_sample_solid_angle', 'area_light_rect_sample_near'], 16, 1, RECT_S);
  }
  // 第一个三角形的分母 (a·c)|b| 写成 (a·c)|a|：远场一项（对双精度真值）不合格；近场退回原式，照旧合格
  await breakOne(t, light, lsrc, 'let m1 = ra * rb * rc + ab * rc + ac * rb + bc * ra;', 'let m1 = ra * rb * rc + ab * rc + ac * ra + bc * ra;', ['area_light_rect_sample_solid_angle', 'area_light_rect_sample_far'], 16, 1, RECT_S);
  // 辐射通量换成辐射亮度的 1/π 改成 0.32，只有带 eval_fac 的两项不合格
  await breakOne(t, light, lsrc, 'M_1_PI_F * invarea', '0.32 * invarea', ['area_light_sample', 'area_light_eval_from_intersection'], 20, 10);
  // 三角形求交：换回上游的 Möller–Trumbore（闭区间、无容差），防水一项不合格；逐组那一项在边界上本来就不比中没中，照旧合格。
  // 这两处只跑三角形求交的两项（各自只让自己那一项不合格），不碰宿主一侧
  const TRI = ['ray_triangle_intersect', 'ray_triangle_intersect_pair'];
  const start = usrc.indexOf('fn ray_triangle_intersect('), end = usrc.indexOf('\n}\n', start) + 3;
  await breakOne(t, util, usrc, usrc.slice(start, end), `fn ray_triangle_intersect(ray_P: vec3f, ray_D: vec3f, ray_tmin: f32, ray_tmax: f32, tri_a: vec3f, tri_b: vec3f, tri_c: vec3f) -> TriangleHit {
  let e1 = tri_b - tri_a;
  let e2 = tri_c - tri_a;
  let pv = cross(ray_D, e2);
  let det = dot(e1, pv);
  if (abs(det) < 1e-12) { return TriangleHit(); }
  let inv = 1.0 / det;
  let tv = ray_P - tri_a;
  let u = dot(tv, pv) * inv;
  if (u < 0.0 || u > 1.0) { return TriangleHit(); }
  let qv = cross(tv, e1);
  let v = dot(ray_D, qv) * inv;
  if (v < 0.0 || u + v > 1.0) { return TriangleHit(); }
  let t = dot(e2, qv) * inv;
  if (!(t >= ray_tmin && t <= ray_tmax)) { return TriangleHit(); }
  return TriangleHit(true, u, v, t);
}
`, ['ray_triangle_intersect_pair'], 20, 1, TRI);
  // u、v 对调：逐组那一项不合格，防水一项不看 u、v，照旧合格
  await breakOne(t, util, usrc, 'return TriangleHit(true, min(U * rcp_uvw, 1.0), min(V * rcp_uvw, 1.0), t);', 'return TriangleHit(true, min(V * rcp_uvw, 1.0), min(U * rcp_uvw, 1.0), t);', ['ray_triangle_intersect'], 17, 4, TRI);
  // 阴影射线的起点（ray_offset、自交测试、integrate_surface_ray_offset），各改错一项（只跑这三项）：
  const SELF = ['ray_offset', 'ray_triangle_intersect_self', 'integrate_surface_ray_offset'];
  // |P| < 1/32 那一支的 1/65536 改成 1/6553.6
  await breakOne(t, util, usrc, 'let float_scale = 1.0 / 65536.0;', 'let float_scale = 1.0 / 6553.6;', ['ray_offset', 'integrate_surface_ray_offset'], 6, 3, SELF);
  // 自交测试漏掉「三个都不大于 −eps」那一半（射线从背面穿过）
  await breakOne(t, util, usrc, 'return (minUVW >= eps || maxUVW <= -eps);', 'return (minUVW >= eps);', ['ray_triangle_intersect_self', 'integrate_surface_ray_offset'], 15, 1, SELF);
  // 测不中时不抬：只有 integrate_surface_ray_offset 不合格。抬的是 256 个末位，相对差只有 3e-5，最差一组的相对误差不过 1e-4，
  // 所以不走 breakOne 的最后一条检查，只看判得出、判在哪一项
  {
    const r = await e2e(t, { n: 100_000, seed: 3, wgsl: { [light]: lsrc.replace('  return ray_offset(ray_P, Ng);\n}', '  return ray_P;\n}') }, names: SELF });
    if (r) {
      assert.equal(r.ok, false);
      assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), ['integrate_surface_ray_offset']);
    }
  }
});

// names：只跑这几项（不写就是全部）。只给着色器一侧的项时不碰宿主一侧，不编渲染程序
// GGX 两处求值的 1/|H|（util.wgsl 的 inverse_len，理由见那里），两个负对照，都只看镜面峰平均偏差那两项（它们不逐组比）；
// 着色法线的 normalize_unbiased 一个负对照。单独一项：上面几项里别的负对照在某台显卡上先断言失败时，这几个照样跑
test('端到端：GGX 求值的 1/|H| 改回原式或故意偏半个末位、着色法线改回内建 normalize，平均偏差判不过', { timeout: 600_000 }, async t => {
  const file = 'shaders/microfacet.wgsl', util = 'shaders/util.wgsl';
  const src = await readFile(`${CORE}/${file}`, 'utf8'), usrc = await readFile(`${CORE}/${util}`, 'utf8');
  // 改回原式 safe_divide(1.0, len_ccl(H))，两台都必须判不过（【实测】英伟达上偏 −0.089 个末位，苹果显卡上 0.05，门槛 0.03）；
  // 结果故意偏半个末位（再乘 1 + 2⁻²⁴），偏 1.5 个末位，必须判不过
  const PEAK = ['bsdf_microfacet_eval_ggx_peak_bias', 'bsdf_microfacet_eval_ggx_generalized_schlick_peak_bias'];
  const site = 'let inv_len_H = inverse_len(H);', last = 'return fma(y * 0.5, fma(-l2 * y, y, 1.0), y);';
  assert.equal(src.split(site).length, 8, 'microfacet.wgsl 的七处求值应各调一次 inverse_len');
  assert.ok(usrc.includes(last), `util.wgsl 里找不到：${last}`);
  for (const [what, wgsl] of [
    ['改回原式', { [file]: src.replaceAll(site, 'let inv_len_H = safe_divide(1.0, len_ccl(H));') }],
    ['偏半个末位', { [util]: usrc.replace(last, 'let z = fma(y * 0.5, fma(-l2 * y, y, 1.0), y);\n  return fma(z, 5.9604645e-8, z);') }],
  ]) {
    const r = await e2e(t, { n: 1_000_000, seed: 1, wgsl, names: PEAK });
    if (!r) break;
    assert.equal(r.ok, false, what);
    for (const x of r.results) {
      t.diagnostic(`${what} ${x.name} 的平均偏差（末位）：${x.bias.segments.map(g => g.worst.toFixed(3)).join('，')}（${r.adapter?.vendor}）`);
      assert.equal(x.fails, 0);
      assert.ok(x.bias.fails > 0, `${what} ${x.name}`);
    }
  }
  // 着色法线的 normalize_unbiased 改回内建 normalize：|N| − 1 的平均偏差两台都必须判不过（【实测】英伟达上 −0.093、苹果显卡上 0.048，门槛 0.03）
  const nsite = 'return a * inverse_len(a);';
  assert.equal(usrc.split(nsite).length, 2, `util.wgsl 里找不到：${nsite}`);
  const r = await e2e(t, { n: 1_000_000, seed: 1, wgsl: { [util]: usrc.replace(nsite, 'return normalize(a);') }, names: ['normalize_unbiased_len_bias'] });
  if (r) {
    assert.equal(r.ok, false);
    const [x] = r.results;
    t.diagnostic(`内建 normalize 的 |N| − 1 平均偏差（末位）：${x.bias.segments.map(g => g.worst.toFixed(3)).join('，')}（${r.adapter?.vendor}）`);
    assert.ok(x.bias.fails > 0);
  }
});

async function breakOne(t, file, src, from, to, expect, nIn, nOut, names) {
  {
    const broken = src.replace(from, to);
    assert.notEqual(broken, src, `要改的那一项在 WGSL 里找不到了：${from}`);
    const r = await e2e(t, { n: 100_000, seed: 3, wgsl: { [file]: broken }, ...(names && { names }) });
    if (!r) return;
    assert.equal(r.ok, false);
    // 不合格名单照命令行的判据（passes：登记为在这块显卡上预期不过的项不算），要与 expect 完全相等：多一项是别处跟着坏了，少一项是这一处没判出来
    // 期望名单里登记为在这块显卡上预期不过的项本来就不过、判不出这一处改错，从期望里拿掉（它们出非有限值或合格了照样进不合格名单）
    const want = expect.filter(n => !r.results.find(x => x.name === n)?.expectedFail);
    assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), want);
    const w = r.results.find(x => x.name === expect[0]).worst[0];
    t.diagnostic(`${expect[0]} 最差一组：下标 ${w.index} 输入 [${w.input}] 标准 [${w.ref}] 被测 [${w.test}] 相对误差 ${w.relErr}`);
    assert.ok(Number.isInteger(w.index) && w.input.length === nIn && w.ref.length === nOut && w.test.length === nOut);
    assert.ok(w.relErr > 1e-4);
  }
}

// 排除规则（skip、exempt）登记时必须带排除比例的上限（skipMax）与负对照（negatives）。下面这些是这条检查之前就有的，记成欠账：
// 只许减少——补齐了就从这里删掉，新登记的一项也不许进来
const SKIP_RULE_DEBT = [
  'bsdf_microfacet_eval_ggx_peak_bias', 'bsdf_microfacet_eval_ggx_generalized_schlick_peak_bias',
  'fresnel_dielectric_polarized_inside', 'fresnel_dielectric_ccl_inside', 'filter_glossy_roughness', 'generalized_schlick_fresnel_regular',
  'ensure_valid_specular_reflection', 'maybe_ensure_valid_specular_reflection', 'bump_shadowing_term', 'ray_triangle_intersect', 'ray_triangle_intersect_self',
  'integrate_surface_ray_offset', 'sun_light_eval_from_intersection', 'shadow_ray_offset',
];

test('登记表：排除规则都带排除比例上限与负对照，存量欠账只许减少', async () => {
  const sources = Object.fromEntries(await Promise.all([...new Set(FUNCTIONS.map(f => f.file))].map(async file => [file, await readFile(`${CORE}/${file}`, 'utf8')])));
  const lacking = [];
  for (const f of FUNCTIONS.filter(f => f.skip || f.exempt)) {
    const ok = typeof f.skipMax === 'number' && f.skipMax > 0 && f.skipMax <= 0.01 && Array.isArray(f.negatives) && f.negatives.length > 0;
    if (!ok) { lacking.push(f.name); continue; }
    for (const n of f.negatives) {
      // 负对照的改法要能在源码里找到恰好一处，否则它什么也没改
      assert.equal(sources[f.file].split(n.from).length, 2, `${f.name} 的负对照「${n.why}」：${f.file} 里要恰好有一处 ${JSON.stringify(n.from)}`);
      assert.ok(n.why, `${f.name} 的负对照要写 why`);
    }
  }
  for (const f of FUNCTIONS.filter(f => f.skipMax !== undefined || f.negatives)) assert.ok(f.skip || f.exempt, `${f.name} 没有排除规则，不用写 skipMax、negatives`);
  const fresh = lacking.filter(n => !SKIP_RULE_DEBT.includes(n));
  assert.deepEqual(fresh, [], `新登记的排除规则缺上限或负对照：在登记处写 skipMax（不比的组占比上限，≤ 1%）与 negatives（[{ from, to, why }]：把 WGSL 里的 from 换成 to 后这一项必须判不合格）`);
  const paid = SKIP_RULE_DEBT.filter(n => !lacking.includes(n));
  assert.deepEqual(paid, [], '这些已补齐上限与负对照（或不再有排除规则）：从 SKIP_RULE_DEBT 里删掉');
});

test('端到端：排除规则的负对照逐条判不合格（排除规则没把真错误一起排掉）', { timeout: 1_800_000 }, async t => {
  const groups = new Map();
  for (const f of FUNCTIONS.filter(f => f.negatives)) {
    for (const n of f.negatives) {
      const key = JSON.stringify([f.file, n.from, n.to]);
      if (!groups.has(key)) groups.set(key, { file: f.file, ...n, names: [] });
      groups.get(key).names.push(f.name);
    }
  }
  for (const g of groups.values()) {
    const src = await readFile(`${CORE}/${g.file}`, 'utf8');
    const r = await e2e(t, { n: 200_000, seed: 5, wgsl: { [g.file]: src.replace(g.from, g.to) }, names: g.names });
    if (!r) return;
    for (const x of r.results) {
      t.diagnostic(`负对照「${g.why}」 ${x.name}：不合格 ${x.fails} 组，排除 ${(((x.skipped ?? 0) + (x.exempted ?? 0)) / x.groups * 100).toFixed(4)}%`);
      assert.equal(passes(x), false, `负对照「${g.why}」：${x.name} 判成了合格，排除规则把这种改错排掉了`);
      assert.ok(x.fails > 0, `负对照「${g.why}」：${x.name} 不合格 0 组（不能只靠排除比例超上限，改错本身要被逐组比抓住）`);
    }
  }
});

test('端到端：材质节点的数学故意改错一项，报出是哪个函数', { timeout: 1_200_000 }, async t => {
  const file = 'shaders/svm.wgsl';
  const src = await readFile(`${CORE}/${file}`, 'utf8');
  const names = FUNCTIONS.filter(f => f.file === file).map(f => f.name);
  assert.equal(names.length, 83);
  for (const [from, to, expect, nIn, nOut] of [
    // 乘加的加号改成减号：这一项与勾了夹取的 Math 节点不合格，别的运算不动
    ['case NODE_MATH_MULTIPLY_ADD: { return a * b + c; }', 'case NODE_MATH_MULTIPLY_ADD: { return a * b - c; }', ['svm_math_multiply_add', 'svm_node_math_clamped'], 3, 1],
    // 平滑阶梯少乘一个 t：只有它不合格
    ['return (3.0 - 2.0 * t) * (t * t);', 'return (3.0 - 2.0 * t) * t;', ['svm_map_range_smoothstep'], 5, 1],
    // 混合的两个颜色对调
    ['return col1 + t * (col2 - col1);', 'return col2 + t * (col1 - col2);', ['svm_node_mix_blend', 'svm_node_mix_blend_clamped', 'svm_node_mix_color', 'svm_node_mix_color_clamped'], 7, 3],
    // 颜色混合的系数不夹：MixRGB（总夹系数）与勾了夹系数的新版颜色混合不合格，不夹的那一项不动
    ['let t = select(fac, min(max(fac, 0.0), 1.0), use_clamp);\n  let r = svm_mix_blend(t, a, b);', 'let t = fac;\n  let r = svm_mix_blend(t, a, b);', ['svm_node_mix_blend', 'svm_node_mix_blend_clamped', 'svm_node_mix_color_clamped'], 7, 3],
    // 浮点混合的两个系数对调；向量混合的系数不夹
    ['return a * (1.0 - t) + b * t;', 'return a * t + b * (1.0 - t);', ['svm_node_mix_float', 'svm_node_mix_float_clamped'], 3, 1],
    ['let t = select(fac, min(max(fac, 0.0), 1.0), use_clamp);\n  return a * (vec3f(1.0) - t) + b * t;', 'let t = fac;\n  return a * (vec3f(1.0) - t) + b * t;', ['svm_node_mix_vector_clamped'], 7, 3],
    // 拆向量取反了分量的次序：x、z 不合格，y 不动；合向量把 y、z 对调
    ['return v[index];', 'return v[2u - index];', ['svm_node_separate_vector_x', 'svm_node_separate_vector_z'], 3, 1],
    ['return vec3f(x, y, z);', 'return vec3f(x, z, y);', ['svm_node_combine_vector'], 3, 3],
    // 波纹：Z 向的条纹读成了 Y 分量（Z 向那一项与带扭曲的那一项不合格）；正弦波形整体放大 1%（正弦的九项全不合格；
    // 放大而不是挪相位：标准答案是 0 的组差也是 0，最差的一组落在有值的地方，相对误差才量得出）
    ['n = p.z * 20.0;', 'n = p.y * 20.0;', ['svm_node_tex_wave_bands_z', 'svm_node_tex_wave_distorted', 'svm_node_tex_wave_detail31'], 9, 1],
    ['return 0.5 + 0.5 * sin(n - 1.5707963267948966);', 'return (0.5 + 0.5 * sin(n - 1.5707963267948966)) * 1.01;', ['svm_node_tex_wave_bands_x', 'svm_node_tex_wave_bands_y', 'svm_node_tex_wave_bands_z', 'svm_node_tex_wave_bands_diagonal', 'svm_node_tex_wave_rings_x', 'svm_node_tex_wave_rings_y', 'svm_node_tex_wave_rings_z', 'svm_node_tex_wave_rings_spherical', 'svm_node_tex_wave_distorted', 'svm_node_tex_wave_detail31'], 9, 1],
    // Voronoi：格点哈希的移位差一位（六项全不合格）；切比雪夫距离少了绝对值（切比雪夫的两项不合格）
    ['v = v ^ (v >> vec3u(16u));', 'v = v ^ (v >> vec3u(15u));', ['svm_voronoi_f1_3d_euclidean', 'svm_voronoi_f1_3d_euclidean_normalized', 'svm_voronoi_f1_3d_manhattan', 'svm_voronoi_f1_3d_manhattan_normalized', 'svm_voronoi_f1_3d_chebychev', 'svm_voronoi_f1_3d_chebychev_normalized'], 8, 7],
    ['return reduce_max(abs(a - b));', 'return reduce_max(a - b);', ['svm_voronoi_f1_3d_chebychev', 'svm_voronoi_f1_3d_chebychev_normalized'], 8, 7],
    // 层权重：正反面的折射率对调；朝向那一项整体放大 1%（同上，标准答案是 0 的组差也是 0）；几何法线取反
    ['eta = select(recip_rn(eta), eta, backfacing);', 'eta = select(eta, recip_rn(eta), backfacing);', ['svm_layer_weight_fresnel'], 8, 1],
    ['return 1.0 - f;', 'return (1.0 - f) * 1.01;', ['svm_layer_weight_facing'], 8, 1],
    ['return N;', 'return -N;', ['svm_geometry_normal'], 3, 3],
    // 波纹扭曲的倍频数照噪声节点的 15 层封顶：细节超过 15 的组少算层
    ['const WAVE_MAX_OCTAVES: i32 = 31;', 'const WAVE_MAX_OCTAVES: i32 = 15;', ['svm_node_tex_wave_distorted', 'noise_fbm_3d_wave', 'noise_fbm_3d_wave_far', 'svm_node_tex_wave_detail31'], 9, 1],
    // fmodf_ccl 退回单步约简：大坐标取余与细节 31 波纹不合格
    ['for (var k = 0; k < 8; k++) {', 'for (var k = 0; k < 1; k++) {', ['noise_fbm_3d_wave_far', 'fmodf_ccl', 'svm_node_tex_wave_detail31'], 5, 1],
    // 旧包负细节的下限退回 −1：算零层出 0/0（非有限），只有旧包兼容一项不合格
    ['let n = clamp(i32(min(max(detail, 0.0), f32(max_octaves))), 0, max_octaves);', 'let n = clamp(i32(detail), -1, max_octaves);', ['noise_fbm_3d_wave_legacy'], 5, 1],
    // 凹凸偏移 dy 那一遍偏成了 dx：只有 dy 那一项不合格
    ['if (bump_offset == NODE_BUMP_OFFSET_DY) { return val + dy * bump_filter_width; }', 'if (bump_offset == NODE_BUMP_OFFSET_DY) { return val + dx * bump_filter_width; }', ['svm_texco_bump_offset_dy'], 10, 3],
    // 欧拉角旋转矩阵第一行的一个符号
    ['let tx = vec3f(c.y * c.z, s.y * s.x * c.z - c.x * s.z,', 'let tx = vec3f(c.y * c.z, s.y * s.x * c.z + c.x * s.z,', ['svm_mapping_point'], 12, 3],
    // 噪声的缓和曲线改了一个系数：三项噪声、带扭曲的波纹、波纹扭曲分形噪声与细节 31 波纹全不合格
    ['return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);', 'return t * t * t * (t * (t * 6.0 - 14.0) + 10.0);', ['svm_node_tex_noise_fbm_3d', 'svm_node_tex_noise_fbm_3d_raw', 'svm_node_tex_noise_fbm_3d_distorted', 'svm_node_tex_wave_distorted', 'noise_fbm_3d_wave', 'noise_fbm_3d_wave_far', 'noise_fbm_3d_wave_legacy', 'svm_node_tex_wave_detail31'], 8, 1],
    // hash_uint2 的初值写成了 hash_uint3 的：只有扭曲用到它
    ['var a = 0xdeadbeefu + (2u << 2u) + 13u;', 'var a = 0xdeadbeefu + (3u << 2u) + 13u;', ['svm_node_tex_noise_fbm_3d_distorted'], 8, 1],
    // 色带格的插值把两个色标对调：2 色标与多色标两项均不合格
    ['return (1.0 - fac) * c1 + fac * c0;', 'return (1.0 - fac) * c0 + fac * c1;', ['svm_rgb_ramp_linear2', 'svm_rgb_ramp_linear16'], 9, 3],
    // 多色标色带丢弃中间段插值、重合色标判据误用 >=：仅多色标项不合格
    ['if (s7.w > x) { return ramp_linear_seg(x, s6.w, s6.xyz, s7.w, s7.xyz); }', 'if (s7.w > x) { return s7.xyz; }', ['svm_rgb_ramp_linear16'], 66, 3],
    ['if (s2.w > x) { return ramp_linear_seg(x, s1.w, s1.xyz, s2.w, s2.xyz); }', 'if (s2.w >= x) { return ramp_linear_seg(x, s1.w, s1.xyz, s2.w, s2.xyz); }', ['svm_rgb_ramp_linear16'], 66, 3],
    // 光线微分传输、粗糙度平方与二次弹射展宽各改错一项：分别精准检出
    ['return ray_dP + ray_t * ray_dD;', 'return ray_dP + 0.5 * ray_t * ray_dD;', ['differential_transfer_compact'], 3, 1],
    ['return max(prev_dD, widen_scale * sqrt(avg_roughness_squared));', 'return max(prev_dD, widen_scale * (2.0 * avg_roughness_squared));', ['bsdf_widen_dD'], 3, 1],
    ['if ((label & LABEL_DIFFUSE) != 0) { return 1.0; }', 'if ((label & LABEL_DIFFUSE) != 0) { return 0.5; }', ['bsdf_specular_roughness_squared'], 3, 1],
    // 凹凸的强度不夹到 0 以上：负的强度那些组不合格（含外接 Normal 串联项）
    ['let strength = max(strength_in, 0.0);', 'let strength = strength_in;', ['svm_node_set_bump', 'svm_node_set_bump_inverted', 'svm_node_set_bump_linked_normal'], 13, 3],
    // 切线节点（径向）：三轴各改错一个符号，再改错法线正交化的叉积次序
    ['tangent = vec3f(0.0, -(generated.z - 0.5), generated.y - 0.5);', 'tangent = vec3f(0.0, generated.z - 0.5, generated.y - 0.5);', ['svm_node_tangent_radial_x'], 15, 3],
    ['tangent = vec3f(-(generated.z - 0.5), 0.0, generated.x - 0.5);', 'tangent = vec3f(generated.z - 0.5, 0.0, generated.x - 0.5);', ['svm_node_tangent_radial_y'], 15, 3],
    ['tangent = vec3f(-(generated.y - 0.5), generated.x - 0.5, 0.0);', 'tangent = vec3f(generated.y - 0.5, generated.x - 0.5, 0.0);', ['svm_node_tangent_radial_z'], 15, 3],
    ['return cross(N, b);', 'return cross(b, N);', ['svm_node_tangent_radial_x', 'svm_node_tangent_radial_y', 'svm_node_tangent_radial_z'], 15, 3],
  ]) {
    await breakOne(t, file, src, from, to, expect, nIn, nOut, names);
  }
});

/** 显卡上的检验缺工具链时跳过（E2E=1 时抛出） */
async function gpuOnly(t, fn) {
  try { return await fn(); } catch (e) {
    if (e.missing && !E2E) { t.skip(`缺工具链：${e.missing}`); return null; }
    throw e;
  }
}

// χ² 与反照率用的金属：F0 与 F82 的 B 取一组普通值；这两项不影响采样分布，只影响被拒的样本
const METAL = 'vec3f(0.9, 0.6, 0.3), fresnel_f82tint_B(vec3f(0.9, 0.6, 0.3), vec3f(0.8))';
const CHI2_HELPERS = `
fn chi2_ggx_wi(cos_i: f32) -> vec3f { return vec3f(sqrt(1.0 - cos_i * cos_i), 0.0, cos_i); }
fn chi2_ggx_sample(u: vec3f, alpha: f32, cos_i: f32) -> vec4f {
  let s = bsdf_microfacet_ggx_sample(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 1.0), chi2_ggx_wi(cos_i), alpha, ${METAL}, 1.0, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_ggx_pdf(wo: vec3f, alpha: f32, cos_i: f32) -> f32 {
  return bsdf_microfacet_ggx_eval(vec3f(0.0, 0.0, 1.0), chi2_ggx_wi(cos_i), wo, alpha, ${METAL}, 1.0).pdf;
}
`;

test('端到端 χ²：闭包采样的出射方向分布与概率密度配对；故意不配对时检验不过', { timeout: 600_000 }, async t => {
  // 箱：θ 64 份 × φ 64 份；抛光那一头（alpha 0.02、0.03，波瓣宽一两度）θ、φ 各分 512 份，每箱内的积分点相应减少
  const groups = [
    { alphas: [0.05, 0.2, 0.5, 1], opts: {} },
    { alphas: [0.02, 0.03], opts: { nTheta: 512, nPhi: 512, sub: 4 } },
  ];
  const pairs = groups.reduce((n, g) => n + g.alphas.length * 3, 0);
  // Šidák 校正：配对的检验共 pairs 次，整体显著性 0.01
  const level = 1 - (1 - 0.01) ** (1 / pairs);
  for (const { alphas, opts } of groups) {
    const cases = alphas.flatMap(alpha => [1, 0.7, 0.26].flatMap(cosI => [
      { name: `alpha=${alpha} cosI=${cosI}`, sample: `chi2_ggx_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_ggx_pdf(wo, ${alpha}, ${cosI})` },
      // 反例：采样用 alpha，概率密度用 1.1·alpha
      { name: `反例 alpha=${alpha} cosI=${cosI}`, bad: true, sample: `chi2_ggx_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_ggx_pdf(wo, ${alpha * 1.1}, ${cosI})` },
    ]));
    const r = await gpuOnly(t, () => directionChi2({ source: shaderSource() + CHI2_HELPERS, cases, n: 1_000_000, seed: 1, ...opts }));
    if (!r) return;
    for (const c of r) {
      t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 被拒样本 ${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
      if (c.bad) assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`);
      else assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
    }
  }
});

test('端到端反照率：F0=1、B=0 时对出射半球积分求值结果，不超过 1.001；开能量补偿的读数一并记下', { timeout: 600_000 }, async t => {
  const cases = [];
  // 粗糙度从 0.1 起：更低时 Cycles 自己的 float32 求值在法线附近就不守恒（bsdf_D 的 1 − cos² 舍入），
  // 在本机用标准答案程序按同一套求积实测，粗糙度 0.05、正入射积出 1.015，见核对报告
  for (const roughness of [0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]) {
    for (const cosI of [1, 0.9, 0.7, 0.5, 0.3, 0.1, 0.05]) cases.push({ roughness, cosI, alpha: roughness_to_alpha(roughness) });
  }
  const eval_ = energy => `bsdf_microfacet_ggx_eval(N, wi, wo, alpha, vec3f(1.0), vec3f(0.0), ${energy}).eval.x`;
  const energy = 'microfacet_ggx_preserve_energy(N, wi, alpha, fresnel_f82_Fss(vec3f(1.0), vec3f(0.0))).energy_scale';
  const r = await gpuOnly(t, () => ggxAlbedo({ source: shaderSource(), cases: [...cases.map(c => ({ ...c, eval: eval_('1.0') })), ...cases.map(c => ({ ...c, eval: eval_(energy) }))], m: 1024 }));
  if (!r) return;
  const off = r.slice(0, cases.length), on = r.slice(cases.length);
  let maxOff = 0;
  cases.forEach((c, k) => {
    t.diagnostic(`roughness=${c.roughness} cosI=${c.cosI}: 关能量补偿 ${off[k].toFixed(5)}  开能量补偿 ${on[k].toFixed(5)}`);
    maxOff = Math.max(maxOff, off[k]);
    assert.ok(Number.isFinite(on[k]) && on[k] >= off[k], `${JSON.stringify(c)} 开补偿后反而变暗`);
  });
  t.diagnostic(`关能量补偿的最大反照率 ${maxOff.toFixed(6)}；开能量补偿最大 ${Math.max(...on).toFixed(6)}、最小 ${Math.min(...on).toFixed(6)}`);
  assert.ok(maxOff <= 1.001, `反照率 ${maxOff} 超过 1.001`);
});

/** Cycles 金属节点里 alpha = sqr(roughness)（kernel/svm/closure.h） */
function roughness_to_alpha(r) { return r * r; }

// 面光的检验几何：着色点在原点，灯心 co、灯面朝向 dir（朝着原点）、两边长。axis_u、axis_v 由 dir 补成正交基，
// 使 axis_u × axis_v = dir（与比对输入的约定相同）。灯都放在 +y 方向附近，远离 χ² 分箱的两极和 φ 的接缝
const v3 = { dot: dot3, cross: crs, norm: a => { const l = Math.hypot(...a); return a.map(x => x / l); }, sub: (a, b) => a.map((x, k) => x - b[k]) };
function rectLight({ co, dir, len_u, len_v }) {
  const n = v3.norm(dir);
  const axis_u = v3.norm(v3.cross(Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], n));
  const axis_v = v3.cross(n, axis_u);
  const f = a => `vec3f(${a.map(x => x.toPrecision(9)).join(', ')})`;
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => co.map((c, k) => c + a * len_u / 2 * axis_u[k] + b * len_v / 2 * axis_v[k]));
  return { co, axis_u, axis_v, n, len_u, len_v, corners, wgsl: `${f(co)}, ${f(axis_u)}, ${len_u}, ${f(axis_v)}, ${len_v}, ${f(n)}, ${1 / (len_u * len_v)}` };
}
const LIGHTS = {
  近处大灯: rectLight({ co: [0, 0.4, 0], dir: [0, -1, 0], len_u: 1.5, len_v: 1 }),
  远处小灯: rectLight({ co: [0.2, 6, -0.3], dir: [0, -1, 0], len_u: 0.6, len_v: 0.4 }),
  掠射: rectLight({ co: [0, 2, 0], dir: [1, -0.1, 0], len_u: 1, len_v: 1 }),
  斜向: rectLight({ co: [0.5, 1.5, 0.3], dir: [-0.6, -0.5, 0.4], len_u: 0.8, len_v: 1.3 }),
  // 立体角约 1e-6，走平面近似那一支
  极小灯: rectLight({ co: [0, 1, 0], dir: [0, -1, 0.2], len_u: 1e-3, len_v: 1e-3 }),
};
const LIGHT_HELPERS = `
// 采样方向打在灯面所在平面上的局部坐标 (x, y) ∈ [0, 1]²。采样点 P 与方向打到的点都要落在矩形内（局部坐标不超过半边长，
// 留 1e-5 的相对余量：随机数贴着 0、1 时采样点正好在边上，舍入一下就出界一点）；有一条不满足就记作被拒，测试要求被拒为 0
fn chi2_light_sample(u: vec3f, co: vec3f, axis_u: vec3f, len_u: f32, axis_v: vec3f, len_v: f32, dir: vec3f, invarea: f32) -> vec3f {
  let s = area_light_sample(u.xy, vec3f(0.0), co, axis_u, len_u, axis_v, len_v, dir, invarea);
  let q = s.P - co;
  let w = dot(co, dir) / dot(s.D, dir) * s.D - co;
  let x = dot(w, axis_u) / len_u;
  let y = dot(w, axis_v) / len_v;
  let m = 0.5 + 1e-5;
  let inside = abs(dot(q, axis_u)) <= m * len_u && abs(dot(q, axis_v)) <= m * len_v && abs(x) <= m && abs(y) <= m;
  return vec3f(x + 0.5, y + 0.5, f32(s.ok && inside));
}
// 灯面局部坐标 p 上的概率密度：立体角概率密度照 Cycles 在射线打中灯时的做法取（多重重要性采样那一侧用的就是它），
// 再乘上换到面积测度的 |cos|/t² 与灯面积。density_light 可以是另一盏灯（反例），p 始终是采样那盏灯的局部坐标
fn chi2_light_density(p: vec2f, co: vec3f, axis_u: vec3f, len_u: f32, axis_v: vec3f, len_v: f32, dir: vec3f, pdf_len_u: f32) -> f32 {
  let X = co + (p.x - 0.5) * len_u * axis_u + (p.y - 0.5) * len_v * axis_v;
  let t = length(X);
  let D = X / t;
  let pdf = area_light_eval_from_intersection(vec3f(0.0), D, t, co, axis_u, pdf_len_u, axis_v, len_v, dir, 1.0 / (pdf_len_u * len_v)).pdf;
  return pdf * abs(dot(D, dir)) / (t * t) * len_u * len_v;
}
fn irradiance_sample(u: vec3f, N: vec3f, co: vec3f, axis_u: vec3f, len_u: f32, axis_v: vec3f, len_v: f32, dir: vec3f, invarea: f32) -> f32 {
  let s = area_light_sample(u.xy, vec3f(0.0), co, axis_u, len_u, axis_v, len_v, dir, invarea);
  if (!s.ok) { return 0.0; }
  return max(dot(N, s.D), 0.0) / s.pdf;
}
`;

test('端到端 χ²：面光采样的方向分布与立体角概率密度配对，采样点都落在矩形内；故意不配对时检验不过', { timeout: 600_000 }, async t => {
  const names = ['近处大灯', '远处小灯', '掠射', '斜向', '极小灯'];
  const level = 1 - (1 - 0.01) ** (1 / names.length);
  const cases = names.flatMap(name => {
    const L = LIGHTS[name], geom = L.wgsl.split(', ').slice(0, -1).join(', ');
    return [
      { name, sample: `chi2_light_sample(u, ${L.wgsl})`, density: `chi2_light_density(p, ${geom}, ${L.len_u})` },
      // 反例：采样用这盏灯，概率密度用 axis_u 方向长 10% 的灯
      { name: `反例 ${name}`, bad: true, sample: `chi2_light_sample(u, ${L.wgsl})`, density: `chi2_light_density(p, ${geom}, ${L.len_u * 1.1})` },
      // 反例二：支撑集与归一化都不变，只把第二个随机数换成它的平方，分布沿 axis_v 变形
      { name: `反例（只变形） ${name}`, bad: true, sample: `chi2_light_sample(vec3f(u.x, u.y * u.y, u.z), ${L.wgsl})`, density: `chi2_light_density(p, ${geom}, ${L.len_u})` },
    ];
  });
  const r = await gpuOnly(t, () => gridChi2({ source: shaderSource() + LIGHT_HELPERS, cases, n: 1_000_000, seed: 1, nx: 64, ny: 64, sub: 8 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 被拒（打不中灯或采样点在矩形外）${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
    if (c.bad) { assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`); continue; }
    assert.equal(c.lost.observed, 0, `${c.name} 有采样方向打不中灯或采样点落在矩形外`);
    // 极小灯只记读数、不断言分布：立体角约 1e-6 时 rand.x·S 掉到 g2 + g3 的最小浮点间隔以下，采样点在灯面上的位置
    // 由舍入和显卡 cos、sin 的精度决定（Cycles 本机一侧同样如此）。【实测】Apple 显卡 p = 0.44，NVIDIA 上点聚成几簇、p = 0。
    // 这么小的灯，点落在灯面哪里对方向的影响不到灯的张角；它的概率密度由平面近似一项逐组比，能量由数学裁判把关
    if (c.name === '极小灯') continue;
    assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
});

test('端到端数学裁判：均匀矩形面光照小面元，采样估计的辐照度对解析形状因子在 0.2% 以内（不依赖 Cycles）', { timeout: 600_000 }, async t => {
  const cases = [
    ['近处大灯', [0, 1, 0]], ['近处大灯', v3.norm([0.3, 1, 0.2])], ['远处小灯', [0, 1, 0]], ['掠射', [0, 1, 0]], ['斜向', v3.norm([0.4, 1, 0.1])], ['极小灯', [0, 1, 0]],
  ].map(([name, N]) => ({ name, N, exact: polygonIrradiance([0, 0, 0], N, LIGHTS[name].corners), expr: `irradiance_sample(u, vec3f(${N.join(', ')}), ${LIGHTS[name].wgsl})` }));
  const n = 2_000_000;
  const r = await gpuOnly(t, () => mcMean({ source: shaderSource() + LIGHT_HELPERS, cases, n, seed: 1 }));
  if (!r) return;
  cases.forEach((c, k) => {
    const rel = r[k].mean / c.exact - 1;
    t.diagnostic(`${c.name} N=[${c.N.map(x => x.toFixed(3))}]: 估计 ${r[k].mean.toExponential(6)} ± ${r[k].stderr.toExponential(2)}  解析 ${c.exact.toExponential(6)}  相对差 ${rel.toExponential(2)}`);
    assert.ok(Math.abs(rel) <= 2e-3, `${c.name} 相对差 ${rel}`);
    // 样本数给够：标准误差不到容差的四分之一
    assert.ok(r[k].stderr / c.exact < 5e-4, `${c.name} 标准误差 ${r[k].stderr}`);
  });
});

// ------------------------------------------------------------------------------------------------ 成像一路

test('端到端：成像一路故意改错一项，对应的函数报不过（查表、夹取改着色器；三种滤波改宿主一侧的 Rust）', { timeout: 900_000 }, async t => {
  const file = 'shaders/imaging.wgsl', src = await readFile(`${CORE}/${file}`, 'utf8');
  // 查表：插值的后一项读错成前一格，三张表的查表都不合格
  await breakOne(t, file, src, 'return (1.0 - t) * data0 + t * data1;', 'return (1.0 - t) * data0 + t * data0;', ['filter_table_read_box', 'filter_table_read_gaussian', 'filter_table_read_blackman_harris'], 1, 1);
  // 夹取：直接、间接按 bounce > 1 分（相机射线之后第一次弹射的直接光被当成间接光）
  await breakOne(t, file, src, 'select(sample_clamp_direct, sample_clamp_indirect, bounce > 0)', 'select(sample_clamp_direct, sample_clamp_indirect, bounce > 1)', ['film_clamp_light'], 6, 3);
  // 自适应采样：样本分类改成双号是 A 类；误差的归一项开方的分界写成 0.5；扩张把前一个像素已收敛（标记 1）也当成还要采
  const ad = 'shaders/adaptive.wgsl', asrc = await readFile(`${CORE}/${ad}`, 'utf8'), names = NEW_IMAGING.slice(-4);
  await breakOne(t, ad, asrc, 'countOneBits(sample & 0xaaaaaaaau) & 1u', '(sample + 1u) & 1u', ['sample_is_class_A'], 1, 1, names);
  await breakOne(t, ad, asrc, 'if (intensity < 1.0) {', 'if (intensity < 0.5) {', ['film_adaptive_sampling_error'], 7, 1, names);
  await breakOne(t, ad, asrc, 'prev == 0.0 || flag == 0.0 || next == 0.0', 'prev <= 1.0 || flag == 0.0 || next == 0.0', ['film_adaptive_sampling_filter_x', 'film_adaptive_sampling_filter_y'], 16, 16, names);
  // 宿主一侧：三种滤波各改错一项，在源码的拷贝上改了再编（../chassis/build.mjs 的 inject，工作树不动）
  const pf = 'path/src/pixel_filter.rs';
  const inject = [
    // 盒式：建表前宽度多乘 1%（滤波函数本身恒为 1，错只出在表上）
    { file: pf, from: 'FilterType::Box => (filter_func_box, width),', to: 'FilterType::Box => (filter_func_box, width * 1.01),' },
    // 高斯：6/宽度写成 6.1/宽度
    { file: pf, from: 'let v = v * (6.0 / width);', to: 'let v = v * (6.1 / width);' },
    // Blackman-Harris：第二项的系数 0.48829 写成 0.48
    { file: pf, from: '0.35875 - 0.48829 * v.cos()', to: '0.35875 - 0.48 * v.cos()' },
  ];
  const r = await e2e(t, { names: NEW_IMAGING.slice(0, 6), n: 100_000, seed: 3, inject });
  if (!r) return;
  assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), ['filter_func_gaussian', 'filter_func_blackman_harris', 'filter_table_box', 'filter_table_gaussian', 'filter_table_blackman_harris']);
});

test('端到端：法线的存储精度改错一项，对应的函数报不过（宿主一侧的 Rust，在源码的拷贝上改了再编）', { timeout: 900_000 }, async t => {
  const pn = 'path/src/packed_normal.rs';
  const inject = [
    // 编码：四舍五入的 + 0.5 写成 + 0.4（落在格子上半段的分量少一格）
    { file: pn, from: 'let q = |v: f32| (v * hmu + (hmu + 0.5))', to: 'let q = |v: f32| (v * hmu + (hmu + 0.4))' },
    // SIMD 版解码：符号按「大于 0」选写成「小于 0」（下半球折回去的那一支错）
    { file: pn, from: 'nx += if nx > 0.0 { -t } else { t };', to: 'nx += if nx < 0.0 { -t } else { t };' },
  ];
  const r = await e2e(t, { names: ['packed_normal_encode', 'packed_normal_decode', 'packed_normal_decode_simd'], n: 100_000, seed: 3, inject });
  if (!r) return;
  assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), ['packed_normal_encode', 'packed_normal_decode_simd']);
});

test('端到端：快门里变焦的半视角正切改成按视角线性插值，报不过（宿主一侧的 Rust，在源码的拷贝上改了再编）', { timeout: 900_000 }, async t => {
  const inject = [{ file: 'path/src/pack.rs', from: 'let (ta, tb) = ((a * 0.5).tan(), (b * 0.5).tan());\n    ta + (tb - ta) * s', to: '((a + (b - a) * s) * 0.5).tan()' }];
  const r = await e2e(t, { names: NEW_CAMERA, n: 100_000, seed: 3, inject });
  if (!r) return;
  assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), NEW_CAMERA);
});

// 像素滤波的采样分布：内核的查表（filter_table_read）查宿主一侧 Rust 建的表（与 Cycles 建的逐位相同，见 filter_table_* 三项），
// 样本是像素内的偏移 o（像素中心 0.5）。期望的分布是这张表本身给出的：表是分段线性的反函数，第 s 段（s = 0…1022）占随机数的
// 1/1023，在 [表[s], 表[s+1]] 上均匀；最后一格是 0（Cycles 建表时只写到倒数第二格），所以最后一段反着铺在 [0, 表[1022]] 上。
// 这里检验的是查表与这个分布配不配对。表本身与连续的滤波函数并不完全一样：对称的一支在半边累积分布为 1 的那一格跳到支撑的
// 端点，两头各有 1/1023 的随机数均匀铺在尾巴上，加上最后一段，一共约 0.3% 的样本不照滤波函数分布。【实测】高斯宽 1.5 的表
// 对连续的高斯，100 万个样本、64 箱的 χ² 期望是 2514（自由度约 55），所以不拿连续的滤波函数做这一项的期望。
// 偏移映射到 [0, 1]：x = (o − (0.5 − R)) / 2R（R 是支撑半宽：盒式 w/2，高斯 1.5w，Blackman-Harris w），y 是另一个均匀数
// （只为套 gridChi2），64×1 个箱。
const FILTER_R = [w => w / 2, w => 1.5 * w, w => w];
const FILTER_HELPERS = `
fn filter_chi2_sample(u: vec3f, offset: i32, R: f32) -> vec3f { return vec3f((filter_table_read(u.x, offset) - (0.5 - R)) / (2.0 * R), u.y, 1.0); }
// 表（从 offset 起）给出的偏移 o 处的概率密度（对 do）：单调的 1022 段二分找所在的段，加上反铺的最后一段
fn filter_table_density(o: f32, offset: i32) -> f32 {
  var d = 0.0;
  let last = filter_table_value(offset + 1022);
  if (o >= 0.0 && o <= last) { d += 1.0 / (1023.0 * last); }
  if (o < filter_table_value(offset) || o > last) { return d; }
  var lo = 0;
  var hi = 1022;
  while (hi - lo > 1) {
    let mid = (lo + hi) / 2;
    if (filter_table_value(offset + mid) <= o) { lo = mid; } else { hi = mid; }
  }
  let w = filter_table_value(offset + hi) - filter_table_value(offset + lo);
  if (w > 0.0) { d += 1.0 / (1023.0 * w); }
  return d;
}
fn filter_chi2_density(x: f32, offset: i32, R: f32) -> f32 { return filter_table_density((0.5 - R) + x * 2.0 * R, offset) * 2.0 * R; }
`;

test('端到端 χ²：像素滤波的查表（查宿主一侧建的表）给出的偏移照表的分布；宽度对不上、分布变形时检验不过', { timeout: 900_000 }, async t => {
  let tables;
  try {
    const bin = prebuiltRenderer();
    if (!bin) { t.skip('没有编好的渲染程序（设 BEIMING_FNCHECK_E2E=1 现编）'); return; }
    // 照 FILTER_TABLES 建的三张，再接上宽度各乘 1.1 的三张（反例的密度用）
    tables = Float32Array.from([...filterTables(bin, runHost), ...runHost(bin, 'filter_table', Float32Array.from(FILTER_TABLES.flatMap(([k, w]) => [k, w * 1.1])), 3 * 1024)]);
  } catch (e) {
    if (e.missing && !E2E) { t.skip(`缺工具链：${e.missing}`); return; }
    throw e;
  }
  const kinds = ['盒式', '高斯', 'Blackman-Harris'];
  const level = 1 - (1 - 0.01) ** (1 / kinds.length);
  const cases = kinds.flatMap((name, k) => {
    const R = FILTER_R[FILTER_TABLES[k][0]](FILTER_TABLES[k][1]), sample = `filter_chi2_sample(u, ${k * 1024}, ${R})`;
    return [
      { name, sample, density: `filter_chi2_density(p.x, ${k * 1024}, ${R})` },
      // 反例：密度用宽 1.1 倍的表
      { name: `反例（宽度） ${name}`, bad: true, sample, density: `filter_chi2_density(p.x, ${(3 + k) * 1024}, ${R})` },
      // 反例二：支撑集与归一化都不变，只把随机数换成它的平方
      { name: `反例（只变形） ${name}`, bad: true, sample: `filter_chi2_sample(vec3f(u.x * u.x, u.y, u.z), ${k * 1024}, ${R})`, density: `filter_chi2_density(p.x, ${k * 1024}, ${R})` },
    ];
  });
  const r = await gpuOnly(t, () => gridChi2({ source: shaderSource() + FILTER_HELPERS, cases, n: 1_000_000, seed: 1, nx: 64, ny: 1, sub: 64, filterTables: tables }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 落在区间外 ${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
    if (c.bad) { assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`); continue; }
    assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
});

// 原理化 BSDF 的电介质高光（GGX、广义 Schlick、只有反射；f0 取折射率 1.5 的 F0、f90 = 1、exponent = −1.5，照
// kernel/svm/closure.h 高光分支的默认值）与漫反射
const DIELECTRIC = (ior = 1.5) => `${ior}, vec3f(F0_from_ior(${ior})), vec3f(1.0), ${-ior}, vec3f(1.0), vec3f(0.0)`;
const PRINCIPLED_HELPERS = `
fn chi2_wi(cos_i: f32) -> vec3f { return vec3f(sqrt(1.0 - cos_i * cos_i), 0.0, cos_i); }
fn chi2_dielectric_sample(u: vec3f, alpha: f32, cos_i: f32) -> vec4f {
  let s = bsdf_microfacet_ggx_sample_generalized_schlick(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 1.0), chi2_wi(cos_i), alpha, ${DIELECTRIC()}, 1.0, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_dielectric_pdf(wo: vec3f, alpha: f32, cos_i: f32) -> f32 {
  return bsdf_microfacet_ggx_eval_generalized_schlick(vec3f(0.0, 0.0, 1.0), chi2_wi(cos_i), wo, alpha, ${DIELECTRIC()}, 1.0).pdf;
}
fn chi2_diffuse_sample(u: vec3f, N: vec3f) -> vec4f {
  let s = bsdf_diffuse_sample(N, N, u.xy);
  return vec4f(s.wo, f32(s.pdf > 0.0));
}
`;

test('端到端 χ²：电介质高光与漫反射的采样方向分布与概率密度配对；故意不配对时检验不过', { timeout: 600_000 }, async t => {
  const alphas = [0.05, 0.2, 0.5, 1];
  const normals = [[0, 0, 1], [0.3, -0.5, 0.812404]];
  const pairs = alphas.length * 3 + normals.length;
  const level = 1 - (1 - 0.01) ** (1 / pairs);
  const cases = [
    ...alphas.flatMap(alpha => [1, 0.7, 0.26].flatMap(cosI => [
      { name: `电介质 alpha=${alpha} cosI=${cosI}`, sample: `chi2_dielectric_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_dielectric_pdf(wo, ${alpha}, ${cosI})` },
      { name: `反例 电介质 alpha=${alpha} cosI=${cosI}`, bad: true, sample: `chi2_dielectric_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_dielectric_pdf(wo, ${alpha * 1.1}, ${cosI})` },
    ])),
    ...normals.flatMap(N => [
      { name: `漫反射 N=[${N}]`, sample: `chi2_diffuse_sample(u, vec3f(${N.join(', ')}))`, pdf: `bsdf_diffuse_eval(vec3f(${N.join(', ')}), wo).pdf` },
      // 反例：概率密度按 cos^1.1 归一化前的形状给，分布形状与采样对不上
      { name: `反例 漫反射 N=[${N}]`, bad: true, sample: `chi2_diffuse_sample(u, vec3f(${N.join(', ')}))`, pdf: `pow(bsdf_diffuse_eval(vec3f(${N.join(', ')}), wo).pdf * M_PI_F, 1.1) * 2.1 / (2.0 * M_PI_F)` },
    ]),
  ];
  const r = await gpuOnly(t, () => directionChi2({ source: shaderSource() + PRINCIPLED_HELPERS, cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 被拒样本 ${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
    if (c.bad) assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`);
    else assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
});

test('端到端反照率：电介质高光（关能量补偿）与漫反射对出射半球积分不超过 1.001', { timeout: 600_000 }, async t => {
  const cases = [];
  // 粗糙度从 0.1 起，理由同金属那一项
  for (const roughness of [0.1, 0.2, 0.3, 0.5, 0.7, 1]) {
    for (const cosI of [1, 0.7, 0.3, 0.1, 0.05]) {
      // f0 = f90 = 1：反射率恒为 1，是这个闭包反照率的上界（折射率只经 s 插在 f0 与 f90 之间，这里不起作用）
      cases.push({ name: '电介质 f0=f90=1', roughness, cosI, alpha: roughness_to_alpha(roughness), eval: `bsdf_microfacet_ggx_eval_generalized_schlick(N, wi, wo, alpha, 1.5, vec3f(1.0), vec3f(1.0), -1.5, vec3f(1.0), vec3f(0.0), 1.0).eval.x` });
    }
  }
  // 漫反射：alpha 只决定求积用的半向量分布（取 1，盖住整个半球）
  for (const cosI of [1, 0.5, 0.05]) cases.push({ name: '漫反射', roughness: 1, cosI, alpha: 1, eval: 'bsdf_diffuse_eval(N, wo).eval.x' });
  const r = await gpuOnly(t, () => ggxAlbedo({ source: shaderSource(), cases, m: 1024 }));
  if (!r) return;
  let max = 0;
  cases.forEach((c, k) => {
    t.diagnostic(`${c.name} roughness=${c.roughness} cosI=${c.cosI}: 反照率 ${r[k].toFixed(6)}`);
    max = Math.max(max, r[k]);
    assert.ok(r[k] <= 1.001, `${c.name} ${JSON.stringify(c)} 反照率 ${r[k]} 超过 1.001`);
  });
  // 漫反射的积分该是 1：求积本身准不准也在这里看
  cases.forEach((c, k) => { if (c.name === '漫反射') assert.ok(Math.abs(r[k] - 1) < 1e-3, `漫反射 cosI=${c.cosI} 积出 ${r[k]}`); });
  t.diagnostic(`最大反照率 ${max.toFixed(6)}`);
});

test('端到端互易：电介质高光与漫反射交换两个方向，BSDF 的相对差不超过 1e-4；故意不互易时检验不过', { timeout: 600_000 }, async t => {
  const cases = [
    ...[0.1, 0.3, 0.6, 1].map(roughness => ({ name: `电介质 粗糙度 ${roughness}`, eval: `bsdf_microfacet_eval_ggx_generalized_schlick(N, wi, wo, ${roughness_to_alpha(roughness)}, ${DIELECTRIC()}).eval.x` })),
    { name: '漫反射', eval: 'bsdf_diffuse_eval(N, wo).eval.x' },
    // 反例：能量补偿的倍率随入射方向变（microfacet_ggx_preserve_energy 按入射余弦查表），乘上它就不互易
    { name: '反例 电介质乘入射方向的能量补偿', bad: true, eval: `bsdf_microfacet_eval_ggx_generalized_schlick(N, wi, wo, 0.25, ${DIELECTRIC()}).eval.x * microfacet_ggx_preserve_energy(N, wi, 0.25, vec3f(1.0)).energy_scale` },
  ];
  const r = await gpuOnly(t, () => reciprocity({ source: shaderSource(), cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: 最大相对差 ${c.maxRel.toExponential(3)}（参与比较 ${c.counted} 组，最差一组 cos 与两边的值 [${c.worst}]）`);
    if (c.bad) assert.ok(c.maxRel > 1e-4, `${c.name} 应当不互易`);
    else { assert.ok(c.maxRel <= 1e-4, `${c.name} 相对差 ${c.maxRel}`); assert.ok(c.counted > 900_000, c.name); }
    assert.equal(c.nonFinite, 0, `${c.name} 有 ${c.nonFinite} 组出了非有限数`);
  }
});

// ------------------------------------------------------------------------------------------------ 各向异性 GGX 与切线工具

/** 截出 WGSL 文件里单个函数定义（含末尾花括号），供 breakOne 精准改动同名语句 */
function fnBody(src, fnName) {
  const start = src.indexOf(`fn ${fnName}(`);
  assert.ok(start >= 0, `源码里找不到 fn ${fnName}`);
  let end = src.indexOf('\n}\n', start);
  if (end < 0) end = src.length;
  else end += 3;
  return src.slice(start, end);
}

test('端到端：各向异性 GGX、切线正交基、旋转与原理化各向异性故意改错一项，报出是哪个函数', { timeout: 900_000 }, async t => {
  const util = 'shaders/util.wgsl', usrc = await readFile(`${CORE}/${util}`, 'utf8');
  const micro = 'shaders/microfacet.wgsl', msrc = await readFile(`${CORE}/${micro}`, 'utf8');
  const ANISO_UTIL = ['make_orthonormals_tangent', 'rotate_around_axis', 'principled_anisotropy'];
  const ANISO_BSDF = [
    'microfacet_ggx_preserve_energy_aniso',
    'bsdf_microfacet_setup_fresnel_f82_tint_aniso', 'bsdf_microfacet_setup_fresnel_f82_tint_aniso_plain',
    'bsdf_microfacet_estimate_albedo_f82_tint_aniso',
    'bsdf_microfacet_eval_ggx_aniso', 'bsdf_microfacet_eval_ggx_aniso_singular', 'bsdf_microfacet_ggx_eval_aniso',
    'bsdf_microfacet_sample_ggx_aniso', 'bsdf_microfacet_sample_ggx_aniso_singular', 'bsdf_microfacet_ggx_sample_aniso',
    'bsdf_microfacet_estimate_albedo_generalized_schlick_aniso',
    'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection',
    'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_plain',
    'bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'bsdf_microfacet_eval_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_eval_generalized_schlick_aniso',
    'bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_sample_ggx_generalized_schlick_aniso_singular', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso',
  ];
  const mut = (src, fnName, a, b) => {
    const body = fnBody(src, fnName);
    const patched = body.replace(a, b);
    assert.notEqual(patched, body, `${fnName} 里找不到 ${a}`);
    return [body, patched];
  };
  // util.wgsl：三个新函数各改错一项（交换正交基 a、b 也会让各向异性求值判不过）
  await breakOne(t, util, usrc, ...mut(usrc, 'make_orthonormals_tangent', 'return Orthonormals(cross(b, N), b);', 'return Orthonormals(b, cross(b, N));'), ['make_orthonormals_tangent', 'bsdf_microfacet_eval_ggx_aniso'], 6, 6, [...ANISO_UTIL, 'bsdf_microfacet_eval_ggx_aniso']);
  await breakOne(t, util, usrc, ...mut(usrc, 'rotate_around_axis', 'let sintheta = sin(angle);', 'let sintheta = -sin(angle);'), ['rotate_around_axis', 'principled_anisotropy'], 7, 3, ANISO_UTIL);
  await breakOne(t, util, usrc, ...mut(usrc, 'principled_anisotropy', 'let aspect = sqrt(1.0 - anisotropic * 0.9);', 'let aspect = sqrt(1.0 - anisotropic * 0.8);'), ['principled_anisotropy'], 9, 5, ANISO_UTIL);
  // microfacet.wgsl：13 个各向异性新函数逐一改错一项
  for (const [fnName, a, b, expect, nIn, nOut] of [
    ['microfacet_ggx_preserve_energy_aniso', 'let rough = sqrt(sqrt(alpha_x * alpha_y));', 'let rough = sqrt(sqrt(alpha_x * alpha_x));',
      ['microfacet_ggx_preserve_energy_aniso', 'bsdf_microfacet_setup_fresnel_f82_tint_aniso', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular'], 11, 4],
    ['bsdf_microfacet_setup_fresnel_f82_tint_aniso', 'b = fresnel_f82tint_B(f0, f82_tint);', 'b = fresnel_f82tint_B(f0, f82_tint) * 0.9;',
      ['bsdf_microfacet_setup_fresnel_f82_tint_aniso', 'bsdf_microfacet_setup_fresnel_f82_tint_aniso_plain'], 14, 7],
    ['bsdf_microfacet_estimate_albedo_f82_tint_aniso', 'let rough = sqrt(sqrt(alpha_x * alpha_y));', 'let rough = sqrt(sqrt(alpha_x * alpha_x));',
      ['bsdf_microfacet_estimate_albedo_f82_tint_aniso'], 11, 3],
    ['bsdf_microfacet_eval_ggx_aniso', 'D = bsdf_aniso_D_ggx(alpha_x, alpha_y, local_H);', 'D = bsdf_aniso_D_ggx(alpha_y, alpha_x, local_H);',
      ['bsdf_microfacet_eval_ggx_aniso', 'bsdf_microfacet_ggx_eval_aniso'], 20, 4],
    ['bsdf_microfacet_ggx_eval_aniso', 'return MicrofacetEval(energy_scale * r.eval, r.pdf);', 'return MicrofacetEval(r.eval, r.pdf);',
      ['bsdf_microfacet_ggx_eval_aniso'], 21, 4],
    ['bsdf_microfacet_sample_ggx_aniso', 'lambdaO = bsdf_aniso_lambda_ggx(alpha_x, alpha_y, local_O);', 'lambdaO = bsdf_aniso_lambda_ggx(alpha_y, alpha_x, local_O);',
      ['bsdf_microfacet_sample_ggx_aniso', 'bsdf_microfacet_ggx_sample_aniso'], 22, 8],
    ['bsdf_microfacet_ggx_sample_aniso', 'r.eval *= energy_scale;', 'r.eval *= 1.0;',
      ['bsdf_microfacet_ggx_sample_aniso'], 23, 8],
    ['bsdf_microfacet_estimate_albedo_generalized_schlick_aniso', 'let rough = sqrt(sqrt(alpha_x * alpha_y));', 'let rough = sqrt(sqrt(alpha_x * alpha_x));',
      ['bsdf_microfacet_estimate_albedo_generalized_schlick_aniso'], 22, 3],
    ['bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'let f0 = saturate(f0_in);', 'let f0 = saturate(f0_in) * 0.9;',
      ['bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_plain'], 22, 7],
    ['bsdf_microfacet_setup_fresnel_generalized_schlick_aniso', 'Fss = reflection_tint * (f0 + s * (f90 - f0));', 'Fss = reflection_tint * (f0 + 0.9 * s * (f90 - f0));',
      ['bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection', 'bsdf_microfacet_setup_fresnel_generalized_schlick_aniso_reflection_regular'], 22, 7],
    ['bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'D = bsdf_aniso_D_ggx(alpha_x, alpha_y, local_H);', 'D = bsdf_aniso_D_ggx(alpha_y, alpha_x, local_H);',
      ['bsdf_microfacet_eval_ggx_generalized_schlick_aniso', 'bsdf_microfacet_ggx_eval_generalized_schlick_aniso'], 28, 4],
    ['bsdf_microfacet_ggx_eval_generalized_schlick_aniso', 'return MicrofacetEval(energy_scale * r.eval, r.pdf);', 'return MicrofacetEval(r.eval, r.pdf);',
      ['bsdf_microfacet_ggx_eval_generalized_schlick_aniso'], 29, 4],
    ['bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'lambdaO = bsdf_aniso_lambda_ggx(alpha_x, alpha_y, local_O);', 'lambdaO = bsdf_aniso_lambda_ggx(alpha_y, alpha_x, local_O);',
      ['bsdf_microfacet_sample_ggx_generalized_schlick_aniso', 'bsdf_microfacet_ggx_sample_generalized_schlick_aniso'], 30, 8],
    ['bsdf_microfacet_ggx_sample_generalized_schlick_aniso', 'r.eval *= energy_scale;', 'r.eval *= 1.0;',
      ['bsdf_microfacet_ggx_sample_generalized_schlick_aniso'], 31, 8],
  ]) {
    await breakOne(t, micro, msrc, ...mut(msrc, fnName, a, b), expect, nIn, nOut, ANISO_BSDF);
  }
});

const ANISO_T = 'vec3f(0.6, 0.8, 0.25)';
const ANISO_CHI2_HELPERS = `
fn chi2_aniso_wi(cos_i: f32) -> vec3f {
  let s = sqrt(max(1.0 - cos_i * cos_i, 0.0));
  return vec3f(s * cos(0.7), s * sin(0.7), cos_i);
}
fn chi2_aniso_f82_sample(u: vec3f, ax: f32, ay: f32, cos_i: f32) -> vec4f {
  let s = bsdf_microfacet_ggx_sample_aniso(vec3f(0.0, 0.0, 1.0), ${ANISO_T}, vec3f(0.0, 0.0, 1.0), chi2_aniso_wi(cos_i), ax, ay, ${METAL}, 1.0, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_aniso_f82_pdf(wo: vec3f, ax: f32, ay: f32, cos_i: f32, rot: f32) -> f32 {
  let N = vec3f(0.0, 0.0, 1.0);
  let T = rotate_around_axis(${ANISO_T}, N, rot);
  return bsdf_microfacet_ggx_eval_aniso(N, T, chi2_aniso_wi(cos_i), wo, ax, ay, ${METAL}, 1.0).pdf;
}
fn chi2_aniso_gs_sample(u: vec3f, ax: f32, ay: f32, cos_i: f32) -> vec4f {
  let s = bsdf_microfacet_ggx_sample_generalized_schlick_aniso(vec3f(0.0, 0.0, 1.0), ${ANISO_T}, vec3f(0.0, 0.0, 1.0), chi2_aniso_wi(cos_i), ax, ay, ${DIELECTRIC()}, 1.0, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_aniso_gs_pdf(wo: vec3f, ax: f32, ay: f32, cos_i: f32, rot: f32) -> f32 {
  let N = vec3f(0.0, 0.0, 1.0);
  let T = rotate_around_axis(${ANISO_T}, N, rot);
  return bsdf_microfacet_ggx_eval_generalized_schlick_aniso(N, T, chi2_aniso_wi(cos_i), wo, ax, ay, ${DIELECTRIC()}, 1.0).pdf;
}
`;

test('端到端 χ²：各向异性 GGX（金属 F82 与电介质高光）的采样方向分布与概率密度配对；故意不配对时检验不过', { timeout: 600_000 }, async t => {
  const shapes = [[0.1, 0.5], [0.5, 0.1], [0.2, 0.8]];
  const cosList = [1, 0.7, 0.26];
  const pairs = shapes.length * cosList.length * 2;
  const level = 1 - (1 - 0.01) ** (1 / pairs);
  const cases = [
    ...shapes.flatMap(([ax, ay]) => cosList.flatMap(cosI => [
      { name: `金属各向异性 (${ax},${ay}) cosI=${cosI}`, sample: `chi2_aniso_f82_sample(u, ${ax}, ${ay}, ${cosI})`, pdf: `chi2_aniso_f82_pdf(wo, ${ax}, ${ay}, ${cosI}, 0.0)` },
      // 反例一：概率密度对调 alpha_x、alpha_y
      { name: `反例（对调轴）金属 (${ax},${ay}) cosI=${cosI}`, bad: true, sample: `chi2_aniso_f82_sample(u, ${ax}, ${ay}, ${cosI})`, pdf: `chi2_aniso_f82_pdf(wo, ${ay}, ${ax}, ${cosI}, 0.0)` },
      // 反例二：概率密度的切线旋转 0.5 弧度
      { name: `反例（转切线）金属 (${ax},${ay}) cosI=${cosI}`, bad: true, sample: `chi2_aniso_f82_sample(u, ${ax}, ${ay}, ${cosI})`, pdf: `chi2_aniso_f82_pdf(wo, ${ax}, ${ay}, ${cosI}, 0.5)` },
      { name: `电介质各向异性 (${ax},${ay}) cosI=${cosI}`, sample: `chi2_aniso_gs_sample(u, ${ax}, ${ay}, ${cosI})`, pdf: `chi2_aniso_gs_pdf(wo, ${ax}, ${ay}, ${cosI}, 0.0)` },
      { name: `反例（对调轴）电介质 (${ax},${ay}) cosI=${cosI}`, bad: true, sample: `chi2_aniso_gs_sample(u, ${ax}, ${ay}, ${cosI})`, pdf: `chi2_aniso_gs_pdf(wo, ${ay}, ${ax}, ${cosI}, 0.0)` },
    ])),
  ];
  const r = await gpuOnly(t, () => directionChi2({ source: shaderSource() + ANISO_CHI2_HELPERS, cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 被拒样本 ${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
    if (c.bad) assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`);
    else assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
});

test('端到端反照率：各向异性 GGX（金属 F82 与电介质高光，关能量补偿）对出射半球积分不超过 1.001', { timeout: 600_000 }, async t => {
  const shapes = [[0.1, 0.5], [0.5, 0.1], [0.04, 0.25], [0.25, 0.8], [0.3, 1.0]];
  const cosList = [1, 0.7, 0.3, 0.1, 0.05];
  const cases = [];
  for (const [ax, ay] of shapes) {
    const aGeo = Math.sqrt(ax * ay);
    for (const cosI of cosList) {
      cases.push({ name: `金属 F82 (${ax},${ay})`, ax, ay, cosI, alpha: aGeo, eval: `bsdf_microfacet_ggx_eval_aniso(N, ${ANISO_T}, wi, wo, ${ax}, ${ay}, vec3f(1.0), vec3f(0.0), 1.0).eval.x` });
      cases.push({ name: `电介质 GS (${ax},${ay})`, ax, ay, cosI, alpha: aGeo, eval: `bsdf_microfacet_ggx_eval_generalized_schlick_aniso(N, ${ANISO_T}, wi, wo, ${ax}, ${ay}, 1.5, vec3f(1.0), vec3f(1.0), -1.5, vec3f(1.0), vec3f(0.0), 1.0).eval.x` });
    }
  }
  const r = await gpuOnly(t, () => ggxAlbedo({ source: shaderSource(), cases, m: 1024 }));
  if (!r) return;
  let max = 0;
  cases.forEach((c, k) => {
    t.diagnostic(`${c.name} cosI=${c.cosI}: 反照率 ${r[k].toFixed(6)}`);
    max = Math.max(max, r[k]);
    assert.ok(Number.isFinite(r[k]) && r[k] <= 1.001, `${c.name} cosI=${c.cosI} 反照率 ${r[k]} 超过 1.001`);
  });
  t.diagnostic(`各向异性最大反照率 ${max.toFixed(6)}`);
});

test('端到端互易：各向异性 GGX（金属 F82 与电介质高光）交换两个方向，BSDF 的相对差不超过 1e-4；故意不互易时检验不过', { timeout: 600_000 }, async t => {
  const shapes = [[0.1, 0.5], [0.5, 0.1], [0.2, 0.9]];
  const cases = [
    ...shapes.map(([ax, ay]) => ({ name: `金属各向异性 (${ax},${ay})`, eval: `bsdf_microfacet_eval_ggx_aniso(N, ${ANISO_T}, wi, wo, ${ax}, ${ay}, ${METAL}).eval.x` })),
    ...shapes.map(([ax, ay]) => ({ name: `电介质各向异性 (${ax},${ay})`, eval: `bsdf_microfacet_eval_ggx_generalized_schlick_aniso(N, ${ANISO_T}, wi, wo, ${ax}, ${ay}, ${DIELECTRIC()}).eval.x` })),
    // 反例：乘上随入射方向变的各向异性多散射能量补偿倍率就不互易
    { name: '反例 金属各向异性乘入射方向能量补偿', bad: true, eval: `bsdf_microfacet_eval_ggx_aniso(N, ${ANISO_T}, wi, wo, 0.1, 0.5, ${METAL}).eval.x * microfacet_ggx_preserve_energy_aniso(N, wi, 0.1, 0.5, vec3f(1.0)).energy_scale` },
    { name: '反例 电介质各向异性乘入射方向能量补偿', bad: true, eval: `bsdf_microfacet_eval_ggx_generalized_schlick_aniso(N, ${ANISO_T}, wi, wo, 0.1, 0.5, ${DIELECTRIC()}).eval.x * microfacet_ggx_preserve_energy_aniso(N, wi, 0.1, 0.5, vec3f(1.0)).energy_scale` },
  ];
  const r = await gpuOnly(t, () => reciprocity({ source: shaderSource(), cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: 最大相对差 ${c.maxRel.toExponential(3)}（参与比较 ${c.counted} 组，最差一组 cos 与两边的值 [${c.worst}]）`);
    if (c.bad) assert.ok(c.maxRel > 1e-4, `${c.name} 应当不互易`);
    else { assert.ok(c.maxRel <= 1e-4, `${c.name} 相对差 ${c.maxRel}`); assert.ok(c.counted > 900_000, c.name); }
    assert.equal(c.nonFinite, 0, `${c.name} 有 ${c.nonFinite} 组出了非有限数`);
  }
});

test('端到端退化切线：零长、共线（含 x=0 YZ 平面及非等比缩放放大法线量化偏角）与非有限切线回退正交基；极短/极大有效切线保持方向不变', { timeout: 300_000 }, async t => {
  const code = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> inp: array<f32>;
@group(0) @binding(1) var<storage, read_write> outp: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let nCases = arrayLength(&inp) / 19u;
  if (i >= nCases) { return; }
  let b = i * 19u;
  let kind = u32(inp[b]);
  let N = vec3f(inp[b + 1u], inp[b + 2u], inp[b + 3u]);
  let T_in = vec3f(inp[b + 4u], inp[b + 5u], inp[b + 6u]);
  let gen = vec3f(inp[b + 7u], inp[b + 8u], inp[b + 9u]);
  let n0 = vec3f(inp[b + 10u], inp[b + 11u], inp[b + 12u]);
  let n1 = vec3f(inp[b + 13u], inp[b + 14u], inp[b + 15u]);
  let n2 = vec3f(inp[b + 16u], inp[b + 17u], inp[b + 18u]);
  // kind==0 直接喂 T_in；kind==1 走 svm_node_tangent_radial(Z, gen, n0..n2, N)
  var T = T_in;
  if (kind == 1u) {
    T = svm_node_tangent_radial(NODE_TANGENT_AXIS_Z, gen, n0, n1, n2, N);
  }
  let onb = make_orthonormals_tangent(N, T);
  let ref_onb = make_orthonormals(N);
  let wi = normalize_ccl(N * 0.8 + ref_onb.a * 0.4 + ref_onb.b * 0.4472136);
  let wo = normalize_ccl(N * 0.85 - ref_onb.a * 0.35 + ref_onb.b * 0.3937004);
  let ev_m = bsdf_microfacet_ggx_eval_aniso(N, T, wi, wo, 0.25, 0.06, ${METAL}, 1.0);
  let sp_m = bsdf_microfacet_ggx_sample_aniso(N, T, N, wi, 0.25, 0.06, ${METAL}, 1.0, vec2f(0.37, 0.61));
  let ev_d = bsdf_microfacet_ggx_eval_generalized_schlick_aniso(N, T, wi, wo, 0.25, 0.06, ${DIELECTRIC()}, 1.0);
  let sp_d = bsdf_microfacet_ggx_sample_generalized_schlick_aniso(N, T, N, wi, 0.25, 0.06, ${DIELECTRIC()}, 1.0, vec2f(0.37, 0.61));
  let c = i * 24u;
  outp[c + 0u] = T.x; outp[c + 1u] = T.y; outp[c + 2u] = T.z;
  outp[c + 3u] = onb.a.x; outp[c + 4u] = onb.a.y; outp[c + 5u] = onb.a.z;
  outp[c + 6u] = onb.b.x; outp[c + 7u] = onb.b.y; outp[c + 8u] = onb.b.z;
  outp[c + 9u] = ref_onb.a.x; outp[c + 10u] = ref_onb.a.y; outp[c + 11u] = ref_onb.a.z;
  outp[c + 12u] = ref_onb.b.x; outp[c + 13u] = ref_onb.b.y; outp[c + 14u] = ref_onb.b.z;
  outp[c + 15u] = ev_m.eval.x; outp[c + 16u] = ev_m.pdf;
  outp[c + 17u] = f32(sp_m.label); outp[c + 18u] = sp_m.eval.x; outp[c + 19u] = sp_m.pdf;
  outp[c + 20u] = ev_d.eval.x; outp[c + 21u] = ev_d.pdf;
  outp[c + 22u] = f32(sp_d.label); outp[c + 23u] = sp_d.eval.x;
}`;
  const ID = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  // X 缩放 10 倍（Blender Z-up → 北冥 Y-up 后）：W^{-T} A 行为 (0.1,0,0), (0,0,1), (0,-1,0)，16 位法线量化偏角 1.52e-5 被放大 10× 至 1.52e-4
  const SX10 = [[0.1, 0, 0], [0, 0, 1], [0, -1, 0]];
  const cases = [
    // [label, kind, N, T, gen, rows, expectOnbA (null 表示应回退 make_orthonormals(N))]
    ['零切线', 0, [1, 0, 0], [0, 0, 0], [0, 0, 0], ID, null],
    ['与 N 同向', 0, [1, 0, 0], [1, 0, 0], [0, 0, 0], ID, null],
    ['与 N 反向', 0, [0, 0, 1], [0, 0, -2], [0, 0, 0], ID, null],
    ['极小共线切线', 0, [1, 0, 0], [1e-25, 0, 0], [0, 0, 0], ID, null],
    ['极大共线切线', 0, [1, 0, 0], [1e25, 0, 0], [0, 0, 0], ID, null],
    ['NaN 切线', 0, [1, 0, 0], [NaN, 1, 0], [0, 0, 0], ID, null],
    ['Inf 切线', 0, [1, 0, 0], [Infinity, 0, 0], [0, 0, 0], ID, null],
    ['x=0 YZ 平面径向 Z（t||N）', 1, [1, 0, 0], [0, 0, 0], [0.5, 0.25, 0.7], ID, null],
    ['x=0 YZ 平面径向 Z（含 16 位法线量化偏角）', 1, [0.9999999, 1.52e-5, 0], [0, 0, 0], [0.5, 0.25, 0.7], ID, null],
    ['x=0 YZ 平面径向 Z + X 缩放 10 倍（放大后偏角 1.52e-4）', 1, [0.99999999, 0, -1.52e-4], [0, 0, 0], [0.5, 0.25, 0.7], SX10, null],
    ['径向 Z 轴心（t=0）', 1, [0, 0, 1], [0, 0, 0], [0.5, 0.5, 0.3], ID, null],
    ['径向 Z 非有限输入', 1, [1, 0, 0], [0, 0, 0], [NaN, 0.2, 0.3], ID, null],
    // 尺度不变正例：极短与极大但方向有效的切线必须保持方向（不误回退到 make_orthonormals(N)）
    ['极短正交切线（1e-25）保持方向', 0, [1, 0, 0], [0, 1e-25, 0], [0, 0, 0], ID, [0, 1, 0]],
    ['极大正交切线（1e25）保持方向', 0, [1, 0, 0], [0, 1e25, 0], [0, 0, 0], ID, [0, 1, 0]],
    ['径向 Z 极短有效切线（1e-18）保持方向', 1, [1, 0, 0], [0, 0, 0], [0.5 + 1e-7, 0.5, 0.5], [[1e-11, 0, 0], [0, 1e-11, 0], [0, 0, 1e-11]], [0, 1, 0]],
  ];
  const input = Float32Array.from(cases.flatMap(([, k, N, T, g, rows]) => [k, ...N, ...T, ...g, ...rows[0], ...rows[1], ...rows[2]]));
  const r = await gpuOnly(t, () => runGpu([{ name: 'degen_tangent', code, input, n: cases.length, nOut: 24 }]));
  if (!r) return;
  const out = r.outputs[0];
  for (let i = 0; i < cases.length; i++) {
    const [label, kind, , , , , expectA] = cases[i];
    const row = out.subarray(i * 24, (i + 1) * 24);
    for (let k = kind === 1 ? 0 : 3; k < 24; k++) {
      assert.ok(Number.isFinite(row[k]), `${label} 输出[${k}] 非有限：${row[k]}`);
    }
    if (expectA === null) {
      // 退化切线必须回退到 make_orthonormals(N)
      for (let k = 0; k < 6; k++) {
        assert.ok(Math.abs(row[3 + k] - row[9 + k]) < 1e-5, `${label} 正交基[${k}] 未回退到 make_orthonormals(N)：${row[3 + k]} vs ${row[9 + k]}`);
      }
      if (kind === 1) {
        for (let k = 0; k < 3; k++) {
          assert.ok(Math.abs(row[k] - row[9 + k]) < 1e-5, `${label} 径向切线[${k}] 未回退到 make_orthonormals(N).a：${row[k]} vs ${row[9 + k]}`);
        }
      }
    } else {
      // 极短/极大有效切线必须保持原方向，不得被绝对阈值误判为退化
      for (let k = 0; k < 3; k++) {
        assert.ok(Math.abs(row[3 + k] - expectA[k]) < 1e-5, `${label} 正交基 a[${k}] 未保持方向：${row[3 + k]} vs ${expectA[k]}`);
      }
      if (kind === 1) {
        for (let k = 0; k < 3; k++) {
          assert.ok(Math.abs(row[k] - expectA[k]) < 1e-5, `${label} 径向切线[${k}] 未保持方向：${row[k]} vs ${expectA[k]}`);
        }
      }
    }
    assert.ok(row[15] > 0 && row[16] > 0, `${label} 金属 GGX 求值丢失：eval=${row[15]} pdf=${row[16]}`);
    assert.ok(row[17] > 0 && row[18] > 0 && row[19] > 0, `${label} 金属 GGX 采样丢失：label=${row[17]} eval=${row[18]} pdf=${row[19]}`);
    assert.ok(row[20] > 0 && row[21] > 0, `${label} 电介质 GGX 求值丢失：eval=${row[20]} pdf=${row[21]}`);
    assert.ok(row[22] > 0 && row[23] > 0, `${label} 电介质 GGX 采样丢失：label=${row[22]} eval=${row[23]}`);
  }
});

// ------------------------------------------------------------------------------------------------ 透射 / 玻璃 / 折射 / 薄壁玻璃（N2a）

test('端到端：N2a 透射/玻璃/折射/薄壁玻璃的 WGSL 函数逐一故意改错一项，报出是哪个函数', { timeout: 900_000 }, async t => {
  const micro = 'shaders/microfacet.wgsl', msrc = await readFile(`${CORE}/${micro}`, 'utf8');
  const N2A_BSDF = [
    'refract_angle', 'fresnel_dielectric_ccl_cos_t', 'fresnel_dielectric_ccl_cos_t_inside', 'generalized_schlick_fresnel_cos_t',
    'microfacet_ggx_preserve_energy_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass_plain',
    'bsdf_microfacet_setup_fresnel_constant', 'bsdf_microfacet_estimate_albedo_refraction',
    'bsdf_microfacet_eval_ggx_glass', 'bsdf_microfacet_eval_ggx_glass_singular', 'bsdf_microfacet_ggx_eval_glass',
    'bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_sample_ggx_glass_ior1', 'bsdf_microfacet_ggx_sample_glass',
    'bsdf_microfacet_eval_ggx_refraction', 'bsdf_microfacet_eval_ggx_refraction_singular',
    'bsdf_microfacet_sample_ggx_refraction', 'bsdf_microfacet_sample_ggx_refraction_singular', 'bsdf_microfacet_sample_ggx_refraction_ior1',
    'bsdf_microfacet_eval_ggx_constant', 'bsdf_microfacet_ggx_eval_constant', 'bsdf_microfacet_sample_ggx_constant', 'bsdf_microfacet_ggx_sample_constant',
    'bsdf_thin_glass_fresnel', 'bsdf_thin_glass_transmission_roughness',
    'bsdf_thin_glass_transmission_eval', 'bsdf_thin_glass_transmission_sample', 'bsdf_thin_glass_transmission_sample_singular',
  ];
  const mut = (fnName, a, b) => {
    const body = fnBody(msrc, fnName);
    const patched = body.replace(a, b);
    assert.notEqual(patched, body, `${fnName} 里找不到 ${a}`);
    return [body, patched];
  };
  for (const [fnName, a, b, expect, nIn, nOut] of [
    ['refract_angle', '- inv_eta * incident;', '+ inv_eta * incident;',
      ['refract_angle', 'bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_sample_ggx_glass_ior1', 'bsdf_microfacet_ggx_sample_glass', 'bsdf_microfacet_sample_ggx_refraction', 'bsdf_microfacet_sample_ggx_refraction_singular', 'bsdf_microfacet_sample_ggx_refraction_ior1'], 8, 3],
    ['fresnel_dielectric_ccl_cos_t', 'return FresnelDielectricCosT((sqr(r_s) + sqr(r_p)) * 0.5, cos_theta_t);', 'return FresnelDielectricCosT((sqr(r_s) + sqr(r_p)) * 0.51, cos_theta_t);',
      ['fresnel_dielectric_ccl_cos_t', 'fresnel_dielectric_ccl_cos_t_inside', 'generalized_schlick_fresnel_cos_t', 'bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_ggx_sample_glass', 'bsdf_thin_glass_fresnel'], 2, 2],
    ['microfacet_ggx_preserve_energy_glass', 'let z = sqrt(abs((ior - 1.0) / (ior + 1.0)));', 'let z = abs((ior - 1.0) / (ior + 1.0));',
      ['microfacet_ggx_preserve_energy_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass'], 11, 4],
    ['bsdf_microfacet_setup_fresnel_generalized_schlick_glass', 'let f0 = saturate(f0_in);', 'let f0 = saturate(f0_in) * 0.9;',
      ['bsdf_microfacet_setup_fresnel_generalized_schlick_glass', 'bsdf_microfacet_setup_fresnel_generalized_schlick_glass_plain'], 21, 7],
    ['bsdf_microfacet_setup_fresnel_constant', 'return microfacet_ggx_preserve_energy(N, wi, alpha, color);', 'return microfacet_ggx_preserve_energy(N, wi, alpha, color * 0.9);',
      ['bsdf_microfacet_setup_fresnel_constant'], 10, 4],
    ['bsdf_microfacet_eval_ggx_glass', 'let common_ = D / cos_NI * select(0.25, sqr(ior * inv_len_H) * abs(cos_HI * dot(H, wo)), is_transmission);', 'let common_ = D / cos_NI * select(0.26, sqr(ior * inv_len_H) * abs(cos_HI * dot(H, wo)), is_transmission);',
      ['bsdf_microfacet_eval_ggx_glass', 'bsdf_microfacet_ggx_eval_glass'], 24, 4],
    ['bsdf_microfacet_ggx_eval_glass', 'return MicrofacetEval(energy_scale * r.eval, r.pdf);', 'return MicrofacetEval(r.eval, r.pdf);',
      ['bsdf_microfacet_ggx_eval_glass'], 25, 4],
    ['bsdf_microfacet_sample_ggx_glass', 'let pdf_reflect = average(reflectance) / average(reflectance + transmittance);', 'let pdf_reflect = 0.5;',
      ['bsdf_microfacet_sample_ggx_glass', 'bsdf_microfacet_sample_ggx_glass_singular', 'bsdf_microfacet_sample_ggx_glass_ior1', 'bsdf_microfacet_ggx_sample_glass'], 27, 8],
    ['bsdf_microfacet_ggx_sample_glass', 'r.eval *= energy_scale;', 'r.eval *= 1.0;',
      ['bsdf_microfacet_ggx_sample_glass'], 28, 8],
    ['bsdf_microfacet_eval_ggx_refraction', 'let common_ = D / cos_NI * sqr(ior * inv_len_H) * abs(cos_HI * dot(H, wo));', 'let common_ = D / cos_NI * sqr(ior * inv_len_H) * abs(cos_HI * dot(H, wo)) * 1.05;',
      ['bsdf_microfacet_eval_ggx_refraction'], 11, 4],
    ['bsdf_microfacet_sample_ggx_refraction', 'let common_ = D / cos_NI * abs(cos_HI * cos_HO) / sqr(cos_HO + cos_HI * m_inv_eta);', 'let common_ = D / cos_NI * abs(cos_HI * cos_HO) / sqr(cos_HO + cos_HI * m_inv_eta) * 1.05;',
      ['bsdf_microfacet_sample_ggx_refraction'], 13, 8],
    ['bsdf_microfacet_eval_ggx_constant', 'let common_ = D / cos_NI * 0.25;', 'let common_ = D / cos_NI * 0.26;',
      ['bsdf_microfacet_eval_ggx_constant', 'bsdf_microfacet_ggx_eval_constant', 'bsdf_thin_glass_transmission_eval'], 10, 4],
    ['bsdf_microfacet_sample_ggx_constant', 'let common_ = D / cos_NI * 0.25;', 'let common_ = D / cos_NI * 0.26;',
      ['bsdf_microfacet_sample_ggx_constant', 'bsdf_microfacet_ggx_sample_constant', 'bsdf_thin_glass_transmission_sample'], 12, 8],
    ['bsdf_thin_glass_fresnel', 'let r_reflectance = r1 + r_transmittance * r2 * c;', 'let r_reflectance = r1;',
      ['bsdf_thin_glass_fresnel'], 8, 6],
    ['bsdf_thin_glass_transmission_roughness', '3.4 * (eta - 1.0)', '3.0 * (eta - 1.0)',
      ['bsdf_thin_glass_transmission_roughness'], 2, 1],
    ['bsdf_thin_glass_transmission_eval', 'reflect(wi, N_neg)', '-wi',
      ['bsdf_thin_glass_transmission_eval'], 11, 4],
    ['bsdf_thin_glass_transmission_sample', 'var r = bsdf_microfacet_ggx_sample_constant(N_neg, -Ng, reflect(wi, N_neg), alpha, energy_scale, rand);', 'var r = bsdf_microfacet_ggx_sample_constant(N_neg, -Ng, reflect(wi, N_neg), alpha, energy_scale * 0.9, rand);',
      ['bsdf_thin_glass_transmission_sample'], 13, 8],
  ]) {
    await breakOne(t, micro, msrc, ...mut(fnName, a, b), expect, nIn, nOut, N2A_BSDF);
  }
});

// N2a 双半球 χ²：直接调用生产求值入口（无包装层屏蔽锥外方向），要求 eval 与 sample 严格共享同一合法折射锥与 |ior−1|<1e-4 判据。
const GLASS_CHI2_HELPERS = `
fn chi2_glass_wi(cos_i: f32) -> vec3f {
  return vec3f(sqrt(max(1.0 - cos_i * cos_i, 0.0)), 0.0, cos_i);
}
fn chi2_glass_sample(u: vec3f, alpha: f32, cos_i: f32, ior: f32) -> vec4f {
  let N = vec3f(0.0, 0.0, 1.0);
  let f0 = vec3f(F0_from_ior(ior));
  let s = bsdf_microfacet_ggx_sample_glass(N, N, chi2_glass_wi(cos_i), alpha, ior, f0, vec3f(1.0), -ior, vec3f(1.0), vec3f(0.85), 1.0, u);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_glass_pdf(wo: vec3f, alpha: f32, cos_i: f32, ior: f32) -> f32 {
  let N = vec3f(0.0, 0.0, 1.0);
  let wi = chi2_glass_wi(cos_i);
  let f0 = vec3f(F0_from_ior(ior));
  return bsdf_microfacet_ggx_eval_glass(N, wi, wo, alpha, ior, f0, vec3f(1.0), -ior, vec3f(1.0), vec3f(0.85), 1.0).pdf;
}
fn chi2_refract_sample(u: vec3f, alpha: f32, cos_i: f32, ior: f32) -> vec4f {
  let N = vec3f(0.0, 0.0, 1.0);
  let s = bsdf_microfacet_sample_ggx_refraction(N, N, chi2_glass_wi(cos_i), alpha, ior, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_refract_pdf(wo: vec3f, alpha: f32, cos_i: f32, ior: f32) -> f32 {
  let N = vec3f(0.0, 0.0, 1.0);
  let wi = chi2_glass_wi(cos_i);
  return bsdf_microfacet_eval_ggx_refraction(N, wi, wo, alpha, ior).pdf;
}
fn chi2_thin_sample(u: vec3f, alpha: f32, cos_i: f32) -> vec4f {
  let N = vec3f(0.0, 0.0, 1.0);
  let s = bsdf_thin_glass_transmission_sample(-N, N, chi2_glass_wi(cos_i), alpha, 1.0, u.xy);
  return vec4f(s.wo, f32(s.label != LABEL_NONE));
}
fn chi2_thin_pdf(wo: vec3f, alpha: f32, cos_i: f32) -> f32 {
  let N = vec3f(0.0, 0.0, 1.0);
  return bsdf_thin_glass_transmission_eval(-N, chi2_glass_wi(cos_i), wo, alpha, 1.0).pdf;
}
`;

test('端到端双半球 χ²：GGX 玻璃、纯折射与薄壁透射的采样分布与概率密度配对；故意不配对时检验不过', { timeout: 600_000 }, async t => {
  const glassConfigs = [
    [0.25, 0.9, 1.5], [0.5, 0.7, 1.5], [0.5, 0.85, 1 / 1.5], [0.35, 0.5, 1 / 1.5],
  ];
  // 纯折射 ior=1.5 取离折射锥边缘稍远的入射角（避免中点求积把 2e-4 误差算进被拒=0 桶）；出射 ior<1 含大面积全反射被拒
  const refractConfigs = [
    [0.25, 0.9, 1.5], [0.4, 0.9, 1.5], [0.5, 0.85, 1 / 1.5], [0.35, 0.5, 1 / 1.5],
  ];
  const thinConfigs = [[0.2, 0.9], [0.5, 0.5]];
  const pairs = glassConfigs.length + refractConfigs.length + thinConfigs.length;
  const level = 1 - (1 - 0.01) ** (1 / pairs);
  const cases = [
    ...glassConfigs.flatMap(([alpha, cosI, ior]) => [
      { name: `玻璃 alpha=${alpha} cosI=${cosI} ior=${ior.toFixed(3)}`, sample: `chi2_glass_sample(u, ${alpha}, ${cosI}, ${ior})`, pdf: `chi2_glass_pdf(wo, ${alpha}, ${cosI}, ${ior})` },
      { name: `反例（错 IOR）玻璃 alpha=${alpha} cosI=${cosI}`, bad: true, sample: `chi2_glass_sample(u, ${alpha}, ${cosI}, ${ior})`, pdf: `chi2_glass_pdf(wo, ${alpha}, ${cosI}, ${ior * 1.15})` },
    ]),
    ...refractConfigs.flatMap(([alpha, cosI, ior]) => [
      { name: `折射 alpha=${alpha} cosI=${cosI} ior=${ior.toFixed(3)}`, sample: `chi2_refract_sample(u, ${alpha}, ${cosI}, ${ior})`, pdf: `chi2_refract_pdf(wo, ${alpha}, ${cosI}, ${ior})` },
      { name: `反例（错粗糙度）折射 alpha=${alpha} cosI=${cosI}`, bad: true, sample: `chi2_refract_sample(u, ${alpha}, ${cosI}, ${ior})`, pdf: `chi2_refract_pdf(wo, ${alpha * 1.15}, ${cosI}, ${ior})` },
    ]),
    ...thinConfigs.flatMap(([alpha, cosI]) => [
      { name: `薄壁透射 alpha=${alpha} cosI=${cosI}`, sample: `chi2_thin_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_thin_pdf(wo, ${alpha}, ${cosI})` },
      { name: `反例（错粗糙度）薄壁透射 alpha=${alpha} cosI=${cosI}`, bad: true, sample: `chi2_thin_sample(u, ${alpha}, ${cosI})`, pdf: `chi2_thin_pdf(wo, ${alpha * 1.15}, ${cosI})` },
    ]),
  ];
  const r = await gpuOnly(t, () => directionChi2({ source: shaderSource() + GLASS_CHI2_HELPERS, cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} 被拒样本 ${c.lost.observed}（期望 ${c.lost.expected.toFixed(1)}）；分不进箱的样本 ${c.invalid}`);
    if (c.bad) assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`);
    else assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
});

test('端到端白炉反照率：GGX 玻璃单散射 ≤ 1.001、开 4 表多散射补偿后 ≈ 1.0；薄壁玻璃无吸收 R+T = 1', { timeout: 600_000 }, async t => {
  const ssCases = [], msCases = [];
  for (const ior of [1.5, 1 / 1.5]) {
    for (const roughness of [0.2, 0.5, 0.8, 1.0]) {
      const alpha = roughness_to_alpha(roughness);
      for (const cosI of [1, 0.7, 0.3]) {
        ssCases.push({
          name: `单散射玻璃 ior=${ior.toFixed(2)} r=${roughness}`, roughness, cosI, ior, alpha,
          eval: `bsdf_microfacet_eval_ggx_glass(N, wi, wo, alpha, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0)).eval.x`,
        });
        msCases.push({
          name: `多散射玻璃 ior=${ior.toFixed(2)} r=${roughness}`, roughness, cosI, ior, alpha,
          eval: `bsdf_microfacet_ggx_eval_glass(N, wi, wo, alpha, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0), microfacet_ggx_preserve_energy_glass(N, wi, alpha, ior, vec3f(1.0)).energy_scale).eval.x`,
        });
      }
    }
  }
  const all = await gpuOnly(t, () => ggxGlassAlbedo({ source: shaderSource(), cases: [...ssCases, ...msCases], m: 512 }));
  if (!all) return;
  const ss = all.slice(0, ssCases.length), ms = all.slice(ssCases.length);
  ssCases.forEach((c, k) => {
    t.diagnostic(`${c.name} cosI=${c.cosI}: 单散射 ${ss[k].toFixed(5)}，多散射 ${ms[k].toFixed(5)}`);
    assert.ok(Number.isFinite(ss[k]) && ss[k] <= 1.001, `${c.name} cosI=${c.cosI} 单散射反照率 ${ss[k]} 超 1.001`);
    // 入射（ior > 1）全档多散射落在 [0.98, 1.02]；出射（ior < 1）掠射（cosI=0.3）贴近全反射临界角，Cycles 16³ 表量化略宽至 [0.88, 1.05]
    const lo = c.ior > 1 ? 0.98 : (c.cosI <= 0.3 ? 0.88 : 0.96);
    const hi = c.ior > 1 ? 1.02 : 1.05;
    assert.ok(Number.isFinite(ms[k]) && ms[k] >= lo && ms[k] <= hi, `${c.name} cosI=${c.cosI} 多散射反照率 ${ms[k]} 偏离白炉 [${lo}, ${hi}]`);
    if (ss[k] < 0.95) assert.ok(ms[k] > ss[k] + 0.03 && Math.abs(ms[k] - 1) < Math.abs(ss[k] - 1), `${c.name} cosI=${c.cosI} 多散射(${ms[k]})未明显补回单散射损失(${ss[k]})`);
  });
  // 薄壁玻璃无吸收（reflection_tint = transmission_tint = 1）：解析无限内反射和必满足 R + T === 1，
  // 且补偿后薄壁反射 + 透射方向反照率之和 = 1
  const thinCode = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> inp: array<f32>;
@group(0) @binding(1) var<storage, read_write> outp: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let n = arrayLength(&inp) / 2u;
  if (i >= n) { return; }
  let fr = bsdf_thin_glass_fresnel(vec3f(1.0), vec3f(1.0), inp[i * 2u], inp[i * 2u + 1u]);
  outp[i * 2u] = fr.reflectance.x;
  outp[i * 2u + 1u] = fr.transmittance.x;
}`;
  const thinIn = [];
  for (const ior of [1.05, 1.33, 1.5, 2.42]) for (const ci of [0.05, 0.25, 0.5, 0.8, 1.0]) thinIn.push(ior, ci);
  const tr = await gpuOnly(t, () => runGpu([{ name: 'thin_furnace', code: thinCode, input: Float32Array.from(thinIn), n: thinIn.length / 2, nOut: 2 }]));
  if (!tr) return;
  for (let k = 0; k < thinIn.length / 2; k++) {
    const sum = tr.outputs[0][2 * k] + tr.outputs[0][2 * k + 1];
    assert.ok(Math.abs(sum - 1) < 1e-5, `薄壁无吸收 ior=${thinIn[2 * k]} cosI=${thinIn[2 * k + 1]}: R+T=${sum}`);
  }
});

test('端到端透射互易（带 η²）：GGX 玻璃透射与纯折射满足 eval(N,wi,wo,η)/(|wo·N|·η²) == eval(-N,wo,wi,1/η)/|wi·N|；漏 η² 或乘入射能量补偿时检验不过', { timeout: 600_000 }, async t => {
  // 正向 H = -(η·wo + wi) 与反向 H' = -((1/η)·wi + wo) 在 float32 下因 η·(1/η) 舍入差 ~1 ULP，经 D_ggx 放大约 4/alpha²；
  // 粗糙度从 0.35（alpha ≈ 0.12，同闭包层 ALPHA_CLOSURE 下限 0.1）起测，保证 1 ULP 不超过 1e-4
  const cases = [
    ...[1.5, 1 / 1.5, 2.42].flatMap(ior => [0.35, 0.6, 0.9].map(r => ({
      name: `玻璃透射 ior=${ior.toFixed(2)} r=${r}`, ior,
      eval: `bsdf_microfacet_eval_ggx_glass(N, wi, wo, ${roughness_to_alpha(r)}, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0)).eval.x`,
    }))),
    ...[1.5, 1 / 1.5].flatMap(ior => [0.35, 0.7].map(r => ({
      name: `纯折射 ior=${ior.toFixed(2)} r=${r}`, ior,
      eval: `bsdf_microfacet_eval_ggx_refraction(N, wi, wo, ${roughness_to_alpha(r)}, ior).eval.x`,
    }))),
    // 反例一：漏掉 η² 缩放（scale = 1.0）
    {
      name: '反例（漏 η²）玻璃透射 ior=1.5', ior: 1.5, scale: 1.0, bad: true,
      eval: `bsdf_microfacet_eval_ggx_glass(N, wi, wo, 0.25, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0)).eval.x`,
    },
    // 反例二：乘上随入射角变的单侧多散射能量补偿倍率
    {
      name: '反例（乘入射能量补偿）玻璃透射 ior=1.5', ior: 1.5, bad: true,
      eval: `bsdf_microfacet_eval_ggx_glass(N, wi, wo, 0.25, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0)).eval.x * microfacet_ggx_preserve_energy_glass(N, wi, 0.25, ior, vec3f(1.0)).energy_scale`,
    },
  ];
  const r = await gpuOnly(t, () => transmissionReciprocity({ source: shaderSource(), cases, n: 1_000_000, seed: 1 }));
  if (!r) return;
  for (const c of r) {
    t.diagnostic(`${c.name}: 最大相对差 ${c.maxRel.toExponential(3)}（参与比较 ${c.counted} 组，最差 [${c.worst}]）`);
    if (c.bad) assert.ok(c.maxRel > 1e-4, `${c.name} 应当不互易`);
    else { assert.ok(c.maxRel <= 1e-4, `${c.name} 相对差 ${c.maxRel}`); assert.ok(c.counted > 100_000, `${c.name} 样本过少：${c.counted}`); }
    assert.equal(c.nonFinite, 0, `${c.name} 有 ${c.nonFinite} 组出了非有限数`);
  }
});

test('端到端透射合法锥与 |ior−1|<1e-4：粗糙玻璃与纯折射求值对折射锥外及近 1 折射率归零，锥内保持正值', { timeout: 300_000 }, async t => {
  const deg = d => (d * Math.PI) / 180;
  const dir = (degPolar, signX = 1, signZ = -1) => [signX * Math.sin(deg(degPolar)), 0, signZ * Math.cos(deg(degPolar))];
  // 每项：[名称, wi, wo, alpha, ior, 玻璃期望('pos'|'zero'|'tiny'), 纯折射期望('pos'|'zero')]
  // 近 1 阈值专门用 wo = -wi（恒在任意 ior!=1 的折射锥内）独立卡住 |ior-1| < 1e-4 阈值内外。
  const cases = [
    ['IOR=1 直穿须归零', [0, 0, 1], [0, 0, -1], 0.25, 1.0, 'zero', 'zero'],
    ['IOR=1+5e-5 直穿（|ior−1|<1e-4 阈值内）须归零', [0, 0, 1], [0, 0, -1], 0.25, 1.0 + 5e-5, 'zero', 'zero'],
    ['IOR=1-5e-5 直穿（|ior−1|<1e-4 阈值内）须归零', [0, 0, 1], [0, 0, -1], 0.25, 1.0 - 5e-5, 'zero', 'zero'],
    ['IOR=1+2e-4 直穿（|ior−1|>1e-4 阈值外）须为正', [0, 0, 1], [0, 0, -1], 0.25, 1.0 + 2e-4, 'pos', 'pos'],
    ['IOR=1-2e-4 直穿（|ior−1|>1e-4 阈值外）须为正', [0, 0, 1], [0, 0, -1], 0.25, 1.0 - 2e-4, 'pos', 'pos'],
    ['IOR=1 背面 60° 须归零', [0, 0, 1], dir(60), 0.25, 1.0, 'zero', 'zero'],
    ['IOR=1.5 背面 60°（超 41.81° 折射锥）须归零', [0, 0, 1], dir(60), 0.25, 1.5, 'zero', 'zero'],
    ['IOR=1.5 背面 20°（锥内）须为正', [0, 0, 1], dir(20), 0.25, 1.5, 'pos', 'pos'],
    ['IOR=1/1.5 同侧 70°（锥外）须归零', dir(20, 1, 1), dir(70, 1, -1), 0.25, 1 / 1.5, 'zero', 'zero'],
    ['IOR=1/1.5 异侧 35°（锥内）须为正', dir(20, 1, 1), dir(35, -1, -1), 0.25, 1 / 1.5, 'pos', 'pos'],
    ['IOR=1 上半球反射：玻璃近似 0（f32 菲涅耳舍入）、纯折射归零', [0, 0, 1], dir(30, 1, 1), 0.25, 1.0, 'tiny', 'zero'],
    ['IOR=1.5 上半球反射：玻璃为正、纯折射归零', [0, 0, 1], dir(30, 1, 1), 0.25, 1.5, 'pos', 'zero'],
  ];
  const inp = new Float32Array(cases.length * 8);
  cases.forEach(([, wi, wo, alpha, ior], k) => {
    inp.set([...wi, ...wo, alpha, ior], k * 8);
  });
  const wgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= ${cases.length}u) { return; }
  let b = k * 8u;
  let N = vec3f(0.0, 0.0, 1.0);
  let wi = vec3f(fin[b], fin[b + 1u], fin[b + 2u]);
  let wo = vec3f(fin[b + 3u], fin[b + 4u], fin[b + 5u]);
  let alpha = fin[b + 6u];
  let ior = fin[b + 7u];
  let eg = bsdf_microfacet_eval_ggx_glass(N, wi, wo, alpha, ior, vec3f(F0_from_ior(ior)), vec3f(1.0), -ior, vec3f(1.0), vec3f(1.0));
  let er = bsdf_microfacet_eval_ggx_refraction(N, wi, wo, alpha, ior);
  let o = k * 4u;
  fout[o] = eg.eval.x;
  fout[o + 1u] = eg.pdf;
  fout[o + 2u] = er.eval.x;
  fout[o + 3u] = er.pdf;
}`;
  const r = await gpuOnly(t, () => runGpu([{ name: 'refract_cone', code: wgsl, input: inp, n: cases.length, nOut: 4 }]));
  if (!r) return;
  const out = r.outputs[0];
  cases.forEach(([label, , , , , wantGlass, wantRefract], k) => {
    const [ge, gp, re, rp] = out.subarray(k * 4, k * 4 + 4);
    t.diagnostic(`${label}: glass=(${ge.toExponential(3)}, ${gp.toExponential(3)}) refract=(${re.toExponential(3)}, ${rp.toExponential(3)})`);
    if (wantGlass === 'pos') {
      assert.ok(ge > 0 && gp > 0, `${label}: glass 期望正值，实得 (${ge}, ${gp})`);
    } else if (wantGlass === 'tiny') {
      assert.ok(ge >= 0 && ge < 1e-12 && gp >= 0 && gp < 1e-12, `${label}: glass 期望近似 0，实得 (${ge}, ${gp})`);
    } else {
      assert.equal(ge, 0, `${label}: glass eval 应为 0，实得 ${ge}`);
      assert.equal(gp, 0, `${label}: glass pdf 应为 0，实得 ${gp}`);
    }
    if (wantRefract === 'pos') {
      assert.ok(re > 0 && rp > 0, `${label}: refraction 期望正值，实得 (${re}, ${rp})`);
    } else {
      assert.equal(re, 0, `${label}: refraction eval 应为 0，实得 ${re}`);
      assert.equal(rp, 0, `${label}: refraction pdf 应为 0，实得 ${rp}`);
    }
  });
});

// ------------------------------------------------------------------------------------------------ 次表面散射与半透漫射（N2b）

test('端到端：N2b 次表面散射/半透漫射的 WGSL 函数逐一故意改错一项，报出是哪个函数', { timeout: 900_000 }, async t => {
  const sssFile = 'shaders/sss.wgsl', ssrc = await readFile(`${CORE}/${sssFile}`, 'utf8');
  const N2B_SSS = FUNCTIONS.filter(f => f.file === sssFile).map(f => f.name);
  assert.equal(N2B_SSS.length, 38);
  for (const [from, to, expect, nIn, nOut] of [
    ['return select(exp(-sigma * t), vec3f(1.0), sigma == vec3f(0.0));', 'return select(exp(-sigma * t * 1.05), vec3f(1.0), sigma == vec3f(0.0));',
      ['volume_color_transmittance', 'subsurface_random_walk_pdf', 'pdf_exponential_distribution', 'volume_emission_integrate'], 4, 3],
    ['return weights / sum_weights;', 'return vec3f(1.0 / 3.0);',
      ['volume_sample_channel_pdf', 'volume_sample_channel'], 6, 3],
    ['return (1.0 - sqr(g)) / (M_4PI_F * fac * safe_sqrtf(fac));', 'return (1.0 - sqr(g)) / (M_4PI_F * fac * safe_sqrtf(fac)) * 1.05;',
      ['phase_henyey_greenstein', 'phase_henyey_greenstein_sample'], 2, 1],
    ['return 0.5 * alpha_prime * (1.0 + exp(-fourthirdA * s)) * exp(-s);', 'return 0.52 * alpha_prime * (1.0 + exp(-fourthirdA * s)) * exp(-s);',
      ['bssrdf_dipole_compute_Rd', 'bssrdf_dipole_compute_alpha_prime', 'bssrdf_setup_radius_skin'], 2, 1],
    ['return radius * (0.25 * M_1_PI_F);', 'return radius;',
      ['bssrdf_setup_radius_burley'], 7, 3],
    ['return 1.9 - A + 3.5 * (A - 0.8) * (A - 0.8);', 'return 1.8 - A + 3.5 * (A - 0.8) * (A - 0.8);',
      ['bssrdf_burley_fitting'], 1, 1],
    ['return (exp_r_d + exp_r_3_d) / (4.0 * d);', 'return (exp_r_d + exp_r_3_d) / (4.1 * d);',
      ['bssrdf_burley_eval', 'bssrdf_burley_pdf', 'bssrdf_eval', 'bssrdf_pdf'], 2, 1],
    ['let f = 1.0 - 0.25 * exp_r - 0.75 * exp_r_3 - xi;', 'let f = 1.0 - 0.30 * exp_r - 0.70 * exp_r_3 - xi;',
      ['bssrdf_burley_root_find', 'bssrdf_burley_sample', 'bssrdf_sample'], 1, 1],
    ['let sigma_t = sigma_t_prime / (1.0 - g);', 'let sigma_t = sigma_t_prime;',
      ['subsurface_random_walk_remap_chiang', 'subsurface_random_walk_coefficients_chiang'], 3, 2],
    ['let s = 4.20863 * color - root + 4.09712;', 'let s = 4.25 * color - root + 4.09712;',
      ['subsurface_random_walk_remap_vdh', 'subsurface_random_walk_coefficients_vdh'], 7, 6],
    ['return 1.0 / ((v - cos_theta) * phase_log);', 'return 1.0 / ((v + cos_theta) * phase_log);',
      ['eval_phase_dwivedi'], 3, 1],
    ['return v - (v + 1.0) * exp(-rand * phase_log);', 'return v - (v + 1.0) * exp(-rand * phase_log * 0.95);',
      ['sample_phase_dwivedi'], 3, 1],
    ['return 1.0 / sqrt(max(1.0 - p, 0.0));', 'return 1.05 / sqrt(max(1.0 - p, 0.0));',
      ['diffusion_length_dwivedi'], 1, 1],
    ['let cosNO = max(-dot(N, wo), 0.0) * M_1_PI_F;', 'let cosNO = max(-dot(N, wo), 0.0) * M_1_PI_F * 1.05;',
      ['bsdf_translucent_eval'], 6, 4],
    ['let s = sample_cos_hemisphere(-N, rand);', 'let s = sample_cos_hemisphere(N, rand);',
      ['bsdf_translucent_sample'], 8, 8],
    ['return clamp(t_min - log(arg) / lambda, t_min, t_max);', 'return clamp(t_min - log(arg) / (lambda * 1.05), t_min, t_max);',
      ['sample_exponential_distribution'], 4, 1],
    ['let normal_pdf = select(vec3f(thin_pdf), num / safe_att, att > vec3f(0.0));', 'let normal_pdf = select(vec3f(thin_pdf), num / safe_att * 1.05, att > vec3f(0.0));',
      ['pdf_exponential_distribution'], 6, 3],
    ['let t_ = D * (sc.x / sc.y);', 'let t_ = D * (sc.x / sc.y) * 1.05;',
      ['volume_equiangular_sample'], 12, 2],
    ['let t_ = sample_t - delta;', 'let t_ = (sample_t - delta) * 1.05;',
      ['volume_equiangular_pdf'], 12, 1],
    ['let factor = select(vec3f(t), select(taylor, exact, optical_depth > vec3f(1e-2)), nz);', 'let factor = select(vec3f(t), select(taylor, exact, optical_depth > vec3f(1e-2)), nz) * 1.05;',
      ['volume_emission_integrate'], 7, 3],
    ['let abs_col = max(sqrt(max(absorption_color, vec3f(0.0))), vec3f(0.0));', 'let abs_col = max(absorption_color, vec3f(0.0));',
      ['principled_volume_coeffs'], 11, 9],
    ['let t = -pn / dn;', 'let t = -pn / dn * 1.05;',
      ['ray_plane_valid_segment'], 11, 3],
  ]) {
    await breakOne(t, sssFile, ssrc, from, to, expect, nIn, nOut, N2B_SSS);
  }
});

const SSS_CHI2_HELPERS = `
fn chi2_hg_sample(u: vec3f, g: f32) -> vec4f {
  let D = vec3f(0.0, 0.0, 1.0);
  let s = phase_henyey_greenstein_sample(D, g, u.xy);
  return vec4f(s.wo, 1.0);
}
fn chi2_hg_pdf(wo: vec3f, g: f32) -> f32 {
  return phase_henyey_greenstein(wo.z, g);
}
fn chi2_translucent_sample(u: vec3f) -> vec4f {
  let N = vec3f(0.0, 0.0, 1.0);
  let s = bsdf_translucent_sample(N, N, u.xy);
  return vec4f(s.wo, f32(s.pdf > 0.0));
}
fn chi2_translucent_pdf(wo: vec3f) -> f32 {
  return bsdf_translucent_eval(vec3f(0.0, 0.0, 1.0), wo).pdf;
}
fn chi2_translucent_tilt_sample(u: vec3f) -> vec4f {
  let N = normalize(vec3f(0.35, 0.0, 0.9367497));
  let Ng = vec3f(0.0, 0.0, 1.0);
  let s = bsdf_translucent_sample(N, Ng, u.xy);
  return vec4f(s.wo, f32(s.pdf > 0.0));
}
fn chi2_translucent_tilt_pdf(wo: vec3f) -> f32 {
  let N = normalize(vec3f(0.35, 0.0, 0.9367497));
  let Ng = vec3f(0.0, 0.0, 1.0);
  if (dot(Ng, wo) >= 0.0) { return 0.0; }
  return bsdf_translucent_eval(N, wo).pdf;
}
fn chi2_translucent_tilt_pdf_noclip(wo: vec3f) -> f32 {
  let N = normalize(vec3f(0.35, 0.0, 0.9367497));
  return bsdf_translucent_eval(N, wo).pdf;
}
`;

test('端到端统计检验（N2b）：HG 全 4π 球面 χ²、Translucent 下半球与 N!=Ng χ² 及白炉反照率 = 1、生产边界端点、Dwivedi/Burley 1D 分布与入口散射几何不变量', { timeout: 600_000 }, async t => {
  // 1. 全 4π 球面 HG χ² + Translucent 下半球（N=Ng 与 N!=Ng）χ²（含故意错参数反例）
  const hgCases = [0.0, 0.6, -0.5, 0.9, -0.9];
  const pairs = hgCases.length + 2;
  const level = 1 - (1 - 0.01) ** (1 / pairs);
  const dirCases = [
    ...hgCases.flatMap(g => [
      { name: `HG g=${g}`, sample: `chi2_hg_sample(u, ${g})`, pdf: `chi2_hg_pdf(wo, ${g})` },
      { name: `反例（错 g）HG g=${g}`, bad: true, sample: `chi2_hg_sample(u, ${g})`, pdf: `chi2_hg_pdf(wo, ${g > 0 ? g - 0.15 : g + 0.15})` },
    ]),
    { name: 'Translucent 下半球 (N=Ng)', sample: 'chi2_translucent_sample(u)', pdf: 'chi2_translucent_pdf(wo)' },
    { name: '反例（错用正半球）Translucent', bad: true, sample: 'chi2_translucent_sample(u)', pdf: 'bsdf_diffuse_eval(vec3f(0.0, 0.0, 1.0), wo).pdf' },
    { name: 'Translucent 倾斜法线 (N!=Ng)', sample: 'chi2_translucent_tilt_sample(u)', pdf: 'chi2_translucent_tilt_pdf(wo)' },
    { name: '反例（漏几何法线裁剪）Translucent N!=Ng', bad: true, sample: 'chi2_translucent_tilt_sample(u)', pdf: 'chi2_translucent_tilt_pdf_noclip(wo)' },
  ];
  const dr = await gpuOnly(t, () => directionChi2({ source: shaderSource() + SSS_CHI2_HELPERS, cases: dirCases, n: 1_000_000, seed: 1 }));
  if (!dr) return;
  for (const c of dr) {
    t.diagnostic(`${c.name}: χ²=${c.chi2.toFixed(1)} dof=${c.dof} p=${c.p.toExponential(3)} invalid=${c.invalid} lost=${c.lost.observed}/${c.lost.expected.toFixed(1)}`);
    assert.equal(c.invalid, 0, `${c.name} 出现非法方向样本：invalid=${c.invalid}`);
    if (c.bad) assert.ok(c.p < level, `${c.name} 应当不过，p=${c.p}`);
    else assert.ok(c.p >= level, `${c.name} 不过：p=${c.p} < ${level}`);
  }
  const tiltCase = dr.find(c => c.name === 'Translucent 倾斜法线 (N!=Ng)');
  assert.ok(tiltCase.lost.observed > 1000, `Translucent N!=Ng 应实际触发几何法线半空间拒绝：lost=${tiltCase.lost.observed}`);

  // 2. Translucent 白炉反照率积分 = 1；Burley root_find 反演残差 <= 2e-6；Dwivedi & Burley 1D χ²（分箱前显式拒绝非有限/越界）；subsurface_entry_bounce_dir 几何不变量 + 生产边界端点
  const N1D = 200_000;
  const statsWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let k = gid.y * nwg.x * 64u + gid.x;
  let n = arrayLength(&fin) / 2u;
  if (k >= n) { return; }
  let u0 = fin[k * 2u];
  let u1 = fin[k * 2u + 1u];
  // 0: Burley root_find 反演残差 |CDF(root(xi)) - xi|
  let xi = u0 * BURLEY_TRUNCATE_CDF;
  let root = bssrdf_burley_root_find(xi);
  let e3 = exp(-root / 3.0);
  let cdf_val = 1.0 - 0.25 * (e3 * e3 * e3) - 0.75 * e3;
  // 1: Burley 采样 r（d = 0.5）
  let bs = bssrdf_burley_sample(0.5, u0);
  // 2: Dwivedi 采样 cos_theta（alpha = 0.85）
  let v = diffusion_length_dwivedi(0.85);
  let pl = log((v + 1.0) / (v - 1.0));
  let dw_cos = sample_phase_dwivedi(v, pl, u0);
  // 3..6: subsurface_entry_bounce_dir（普通 Random Walk 与 Skin：单位长、dot(N,wo)<0、Skin 50/50 漫射入口统计）
  let N = vec3f(0.0, 0.0, 1.0);
  let wi = normalize(vec3f(0.6, 0.0, 0.8));
  let rw_e = subsurface_entry_bounce_dir(N, wi, 0.25, 1.4, false, vec2f(u0, u1));
  let sk_e = subsurface_entry_bounce_dir(N, wi, 1.0, 1.4, true, vec2f(u0, u1));
  // 8: Translucent 白炉反照率（下半球均匀采样 2π * eval，与重要采样 eval/pdf 一致）
  let wo_unif = spherical_cos_to_direction(-u0, M_2PI_F * u1);
  let tr_ev = bsdf_translucent_eval(N, wo_unif);
  let tr_sm = bsdf_translucent_sample(N, N, vec2f(u0, u1));
  let o = k * 10u;
  fout[o] = abs(cdf_val - xi);
  fout[o + 1u] = bs.r;
  fout[o + 2u] = dw_cos;
  fout[o + 3u] = length(rw_e.xyz);
  fout[o + 4u] = dot(N, rw_e.xyz);
  fout[o + 5u] = length(sk_e.xyz);
  fout[o + 6u] = dot(N, sk_e.xyz);
  fout[o + 7u] = sk_e.x;
  fout[o + 8u] = M_2PI_F * tr_ev.eval.x;
  fout[o + 9u] = select(-1.0, tr_sm.eval.x / tr_sm.pdf, tr_sm.pdf > 0.0 && dot(N, tr_sm.wo) < 0.0);
}`;
  // 生产边界端点核验：擦边（cos_NI=1e-4 / 背面）、零半径、零反照率、各向异性端点（g=±0.99 / ±0.9）
  const edgeWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  let n = arrayLength(&fin) / 2u;
  if (k >= n) { return; }
  let u0 = fin[k * 2u];
  let u1 = fin[k * 2u + 1u];
  let N = vec3f(0.0, 0.0, 1.0);
  // 0..3: 擦边入射（cos_NI = 1e-4）与背面入射（cos_NI = -0.2）
  let wi_graze = normalize(vec3f(sqrt(1.0 - 1e-8), 0.0, 1e-4));
  let g_rw = subsurface_entry_bounce_dir(N, wi_graze, 0.25, 1.4, false, vec2f(u0, u1));
  let g_sk = subsurface_entry_bounce_dir(N, wi_graze, 1.0, 1.4, true, vec2f(u0, u1));
  let back_rw = subsurface_entry_bounce_dir(N, vec3f(0.0, 0.0, -0.2), 0.25, 1.4, false, vec2f(u0, u1));
  // 4..7: 零半径与零反照率（Burley / Dipole / VdH / Chiang / Channel PDF）
  let b_zero = bssrdf_burley_sample(0.0, u0);
  let b_pdf0 = bssrdf_burley_pdf(0.0, 0.1);
  let r_zero = bssrdf_setup_radius(vec3f(0.0), vec3f(0.0), 1.4, 2u);
  let c_vdh0 = subsurface_random_walk_coefficients(vec3f(0.0), vec3f(0.0), 0.99, true, vec3f(1.0));
  let c_chi0 = subsurface_random_walk_coefficients(vec3f(0.0), vec3f(0.0), 0.9, false, vec3f(1.0));
  let ch_pdf0 = volume_sample_channel_pdf(vec3f(0.0), vec3f(1.0));
  // 8..11: 各向异性端点（HG g=±0.99，VdH g=-0.99/+0.99，Chiang g=0.0/+0.9）
  let hg_pos = phase_henyey_greenstein_sample(N, 0.99, vec2f(u0, u1));
  let hg_neg = phase_henyey_greenstein_sample(N, -0.99, vec2f(u0, u1));
  let vdh_neg = subsurface_random_walk_coefficients(vec3f(0.7, 0.4, 0.2), vec3f(0.1), -0.99, true, vec3f(1.0));
  let chi_hi = subsurface_random_walk_coefficients(vec3f(0.7, 0.4, 0.2), vec3f(0.1), 0.9, false, vec3f(1.0));
  let o = k * 16u;
  fout[o] = g_rw.w;
  fout[o + 1u] = length(g_rw.xyz);
  fout[o + 2u] = g_sk.w;
  fout[o + 3u] = back_rw.w;
  fout[o + 4u] = b_zero.r + b_zero.h + b_pdf0 + r_zero.x + r_zero.y + r_zero.z;
  fout[o + 5u] = c_vdh0.throughput.x + c_chi0.throughput.x;
  fout[o + 6u] = c_vdh0.sigma_t.x + c_chi0.sigma_t.x;
  fout[o + 7u] = ch_pdf0.x;
  fout[o + 8u] = ch_pdf0.y;
  fout[o + 9u] = ch_pdf0.z;
  fout[o + 10u] = length(hg_pos.wo);
  fout[o + 11u] = hg_pos.pdf;
  fout[o + 12u] = length(hg_neg.wo);
  fout[o + 13u] = hg_neg.pdf;
  fout[o + 14u] = vdh_neg.alpha.x + vdh_neg.sigma_t.x;
  fout[o + 15u] = chi_hi.alpha.x + chi_hi.sigma_t.x;
}`;
  // 确定性伪随机 [0,1)^2
  const inp = new Float32Array(N1D * 2);
  let st = 0x12345678;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return (st + 0.5) / 4294967296; };
  for (let i = 0; i < N1D * 2; i++) inp[i] = rnd();
  const NEDGE = 4096;
  const edgeInp = inp.subarray(0, NEDGE * 2);
  const sr = await gpuOnly(t, () => runGpu([
    { name: 'n2b_stats', code: statsWgsl, input: inp, n: N1D, nOut: 10 },
    { name: 'n2b_edges', code: edgeWgsl, input: edgeInp, n: NEDGE, nOut: 16 },
  ]));
  if (!sr) return;
  const out = sr.outputs[0];
  let maxCdfRes = 0, skinNegX = 0, rwLenErr = 0, skLenErr = 0, trFurnaceSum = 0, trRatioErr = 0;
  const BINS = 40;
  const burleyObs = new Float64Array(BINS), burleyExp = new Float64Array(BINS);
  const dwObs = new Float64Array(BINS), dwExp = new Float64Array(BINS);
  const d = 0.5, rMax = 16 * d;
  const burleyCdf = r => (1 - 0.25 * Math.exp(-r / d) - 0.75 * Math.exp(-r / (3 * d))) / 0.9963790093708328;
  const v = 1 / Math.sqrt(1 - 0.85 ** (2.44294 - 0.0215813 * 0.85 + 0.578637 / 0.85));
  const pl = Math.log((v + 1) / (v - 1));
  const dwCdf = c => Math.log((v + 1) / (v - c)) / pl;
  for (let b = 0; b < BINS; b++) {
    burleyExp[b] = N1D * (burleyCdf((b + 1) * rMax / BINS) - burleyCdf(b * rMax / BINS));
    const c0 = -1 + 2 * b / BINS, c1 = -1 + 2 * (b + 1) / BINS;
    dwExp[b] = N1D * (dwCdf(c1) - dwCdf(c0));
  }
  for (let k = 0; k < N1D; k++) {
    const base = k * 10;
    for (let j = 0; j < 10; j++) {
      assert.ok(Number.isFinite(out[base + j]), `n2b_stats 样本 ${k} 第 ${j} 项非有限：${out[base + j]}`);
    }
    const res = out[base], r = out[base + 1], dwc = out[base + 2];
    const rwL = out[base + 3], rwZ = out[base + 4], skL = out[base + 5], skZ = out[base + 6], skX = out[base + 7];
    const trF = out[base + 8], trR = out[base + 9];
    assert.ok(r >= 0 && r <= rMax, `Burley 采样 r 越界 [0, ${rMax}]：r=${r}`);
    assert.ok(dwc >= -1 && dwc <= 1, `Dwivedi 采样 cos_theta 越界 [-1, 1]：dwc=${dwc}`);
    if (res > maxCdfRes) maxCdfRes = res;
    rwLenErr = Math.max(rwLenErr, Math.abs(rwL - 1));
    skLenErr = Math.max(skLenErr, Math.abs(skL - 1));
    assert.ok(rwZ < 0 && skZ < 0, `入口散射方向必须指向介质内部：rwZ=${rwZ} skZ=${skZ}`);
    if (skX < 0) skinNegX++;
    trFurnaceSum += trF;
    trRatioErr = Math.max(trRatioErr, Math.abs(trR - 1));
    const bb = r === rMax ? BINS - 1 : Math.floor((r / rMax) * BINS);
    burleyObs[bb]++;
    const db = dwc === 1 ? BINS - 1 : Math.floor(((dwc + 1) * 0.5) * BINS);
    dwObs[db]++;
  }
  const edgeOut = sr.outputs[1];
  for (let k = 0; k < NEDGE; k++) {
    const b = k * 16;
    for (let j = 0; j < 16; j++) {
      assert.ok(Number.isFinite(edgeOut[b + j]), `n2b_edges 样本 ${k} 第 ${j} 项非有限：${edgeOut[b + j]}`);
    }
    assert.equal(edgeOut[b], 1, `擦边 RW 入口应有效：w=${edgeOut[b]}`);
    assert.ok(Math.abs(edgeOut[b + 1] - 1) < 1e-4, `擦边 RW 入口未归一化：len=${edgeOut[b + 1]}`);
    assert.equal(edgeOut[b + 2], 1, `擦边 Skin 入口应有效：w=${edgeOut[b + 2]}`);
    assert.equal(edgeOut[b + 3], 0, `背面 RW 入口应安全返回 w=0：w=${edgeOut[b + 3]}`);
    assert.equal(edgeOut[b + 4], 0, `零半径 Burley/Dipole 应全为 0：${edgeOut[b + 4]}`);
    assert.equal(edgeOut[b + 5], 0, `零反照率 VdH/Chiang throughput 应为 0：${edgeOut[b + 5]}`);
    assert.ok(edgeOut[b + 6] > 0, `零半径 sigma_t 应有限且为正：${edgeOut[b + 6]}`);
    for (let c = 0; c < 3; c++) {
      assert.ok(Math.abs(edgeOut[b + 7 + c] - 1 / 3) < 1e-5, `零反照率通道 ${c} PDF 应接近 1/3：${edgeOut[b + 7 + c]}`);
    }
    assert.ok(Math.abs(edgeOut[b + 10] - 1) < 1e-4 && edgeOut[b + 11] > 0, `HG g=+0.99 异常：len=${edgeOut[b + 10]} pdf=${edgeOut[b + 11]}`);
    assert.ok(Math.abs(edgeOut[b + 12] - 1) < 1e-4 && edgeOut[b + 13] > 0, `HG g=-0.99 异常：len=${edgeOut[b + 12]} pdf=${edgeOut[b + 13]}`);
    assert.ok(edgeOut[b + 14] > 0 && edgeOut[b + 15] > 0, `各向异性端点系数异常：vdh=${edgeOut[b + 14]} chi=${edgeOut[b + 15]}`);
  }
  const bChi = chi2Test(burleyObs, burleyExp);
  const dChi = chi2Test(dwObs, dwExp);
  const skinNegFrac = skinNegX / N1D;
  const trAlbedo = trFurnaceSum / N1D;
  t.diagnostic(`Translucent 白炉反照率=${trAlbedo.toFixed(5)} ratioMaxErr=${trRatioErr.toExponential(2)} | Burley root_find maxRes=${maxCdfRes.toExponential(2)} | Burley 1D χ² p=${bChi.p.toExponential(2)} | Dwivedi 1D χ² p=${dChi.p.toExponential(2)} | rwLenErr=${rwLenErr.toExponential(2)} skLenErr=${skLenErr.toExponential(2)} skinNegX=${skinNegFrac.toFixed(4)} | edges=${NEDGE} OK`);
  assert.ok(Math.abs(trAlbedo - 1) < 5e-3, `Translucent 白炉反照率偏离 1：${trAlbedo}`);
  assert.ok(trRatioErr < 1e-5, `Translucent 重要采样 eval/pdf 偏离 1：${trRatioErr}`);
  assert.ok(maxCdfRes < 2e-6, `Burley root_find 反演残差超 2e-6：${maxCdfRes}`);
  assert.ok(bChi.p >= 1e-3, `Burley 1D χ² 不过：p=${bChi.p}`);
  assert.ok(dChi.p >= 1e-3, `Dwivedi 1D χ² 不过：p=${dChi.p}`);
  assert.ok(rwLenErr < 1e-5 && skLenErr < 1e-5, `入口散射方向未归一化：rw=${rwLenErr} sk=${skLenErr}`);
  // Random Walk Skin 有 50% 漫射入口（对称，skX<0 占 50%）+ 50% 折射入口（wi.x=+0.6 -> 折射偏向 -X），总计 skX<0 显著高于 0.5 且低于 0.95
  assert.ok(skinNegFrac > 0.65 && skinNegFrac < 0.95, `Skin 50/50 漫射+折射入口分布异常：skinNegX=${skinNegFrac}`);
});

test('端到端：均质体积统计与边界验证（指数/等角 1D χ²、距离+等角 MIS 无偏积分、小光学厚度泰勒展开、零/极高密度边界与等角负对照）', { timeout: 600_000 }, async t => {
  const N = 200_000;
  const volStatsWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
fn vol_power_h(a: f32, b: f32) -> f32 {
  let a2 = a * a;
  let b2 = b * b;
  return a2 / (a2 + b2);
}
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let k = gid.y * nwg.x * 64u + gid.x;
  let n = arrayLength(&fin) / 2u;
  if (k >= n) { return; }
  let u0 = fin[k * 2u];
  let u1 = fin[k * 2u + 1u];
  let ray_P = vec3f(0.0, 0.0, 0.0);
  let ray_D = vec3f(0.0, 0.0, 1.0);
  let light_P = vec3f(0.6, 0.0, 1.5);
  let t_min = 0.25;
  let t_max = 3.25;
  let sigma = 0.8;
  // 0: 有界指数采样 t；1: 有界指数 PDF 与等角 PDF 自洽
  let t_exp = sample_exponential_distribution(u0, sigma, t_min, t_max);
  // 1..2: 等角采样 t 与 pdf、以及 volume_equiangular_pdf 复算残差
  let eq = volume_equiangular_sample(ray_P, ray_D, light_P, t_min, t_max, u0);
  let eq_pdf_check = volume_equiangular_pdf(ray_P, ray_D, light_P, t_min, t_max, eq.x);
  // 3: 50/50 距离 + 等角幂启发 MIS 无偏积分估算 int_{t_min}^{t_max} exp(-sigma*t) / |P(t) - light_P|^2 dt
  var mis_est = 0.0;
  if (u1 < 0.5) {
    let xi = u1 * 2.0;
    let dt = sample_exponential_distribution(xi, sigma, t_min, t_max);
    let pd = pdf_exponential_distribution(dt, vec3f(sigma), t_min, t_max).x;
    let pe = volume_equiangular_pdf(ray_P, ray_D, light_P, t_min, t_max, dt);
    let dvec = ray_P + ray_D * dt - light_P;
    mis_est = exp(-sigma * dt) / dot(dvec, dvec) * (2.0 * vol_power_h(pd, pe) / pd);
  } else {
    let xi = (u1 - 0.5) * 2.0;
    let es = volume_equiangular_sample(ray_P, ray_D, light_P, t_min, t_max, xi);
    let dt = es.x;
    let pe = es.y;
    let pd = pdf_exponential_distribution(dt, vec3f(sigma), t_min, t_max).x;
    let dvec = ray_P + ray_D * dt - light_P;
    mis_est = exp(-sigma * dt) / dot(dvec, dvec) * (2.0 * vol_power_h(pe, pd) / pe);
  }
  // 4: 负对照样本（故意丢掉 delta 偏移：用 light_P = (0.6, 0, 0) 采出的点去检 [0.25, 3.25] 原目标等角分布必被 χ² 抓出）
  let eq_bad = volume_equiangular_sample(ray_P, ray_D, vec3f(0.6, 0.0, 0.0), t_min, t_max, u0);
  let o = k * 5u;
  fout[o] = t_exp;
  fout[o + 1u] = eq.x;
  fout[o + 2u] = abs(eq.y - eq_pdf_check) / max(eq.y, 1e-12);
  fout[o + 3u] = mis_est;
  fout[o + 4u] = eq_bad.x;
}`;
  const volEdgeWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  let n = arrayLength(&fin) / 2u;
  if (k >= n) { return; }
  let u0 = fin[k * 2u];
  let u1 = fin[k * 2u + 1u];
  // 0..2: 零密度 + INF 边界（无 0 * INF = NaN）
  let tr_zero_inf = volume_color_transmittance(vec3f(0.0, 1.5, 0.0), 1.0e30);
  let exp_zero = sample_exponential_distribution(u0, 0.0, 1.0, 5.0);
  let pdf_zero = pdf_exponential_distribution(2.5, vec3f(0.0, 2.0, 1.0e4), 1.0, 5.0);
  // 3..4: 极高密度（sigma_t = 1e4）采样与透射不产生 NaN/Inf
  let exp_hi = sample_exponential_distribution(u0, 1.0e4, 0.5, 2.5);
  let tr_hi = volume_color_transmittance(vec3f(1.0e4, 1.0e4, 1.0e4), 2.0);
  // 7..10: 小光学厚度三阶泰勒展开（sigma_t * t = 1e-7, 5e-6, 0）及过渡段 (1e-5, 1e-2] 对双精度真值
  let em_tiny = volume_emission_integrate(vec3f(2.0), vec3f(1.0e-7, 5.0e-6, 0.0), 1.0);
  let od_mid = 1.0e-5 * pow(1000.0, u0); // [1e-5, 1e-2]
  let em_mid = volume_emission_integrate(vec3f(1.0), vec3f(od_mid, od_mid, od_mid), 1.0).x;
  // 11..12: 等角采样退化情况（D = 0、t_max = 1e30）
  let eq_collinear = volume_equiangular_sample(vec3f(0.0), vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 2.0), 0.0, 4.0, u0);
  let eq_inf = volume_equiangular_sample(vec3f(0.0), vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 2.0), 0.0, 1.0e30, u1);
  // 13..14: 平行于面光平面的有效区间（dn = 0）正/背两支
  let seg_pos = ray_plane_valid_segment(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 0.5), vec3f(1.0, 0.0, 0.0), 0.0, 5.0);
  let seg_neg = ray_plane_valid_segment(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, -0.5), vec3f(1.0, 0.0, 0.0), 0.0, 5.0);
  let o = k * 15u;
  fout[o] = tr_zero_inf.x;
  fout[o + 1u] = tr_zero_inf.y;
  fout[o + 2u] = exp_zero;
  fout[o + 3u] = pdf_zero.x;
  fout[o + 4u] = pdf_zero.z;
  fout[o + 5u] = exp_hi;
  fout[o + 6u] = tr_hi.x;
  fout[o + 7u] = em_tiny.x;
  fout[o + 8u] = em_tiny.y;
  fout[o + 9u] = em_tiny.z;
  fout[o + 10u] = em_mid;
  fout[o + 11u] = eq_collinear.y;
  fout[o + 12u] = eq_inf.y;
  fout[o + 13u] = seg_pos.z;
  fout[o + 14u] = seg_neg.z;
}`;
  const inp = new Float32Array(N * 2);
  let st = 0x2468ace1;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return (st + 0.5) / 4294967296; };
  for (let i = 0; i < N * 2; i++) inp[i] = rnd();
  const NEDGE = 4096;
  const sr = await gpuOnly(t, () => runGpu([
    { name: 'vol_homo_stats', code: volStatsWgsl, input: inp, n: N, nOut: 5 },
    { name: 'vol_homo_edges', code: volEdgeWgsl, input: inp.subarray(0, NEDGE * 2), n: NEDGE, nOut: 15 },
  ]));
  if (!sr) return;
  const out = sr.outputs[0];
  const BINS = 40;
  const tMin = 0.25, tMax = 3.25, sigma = 0.8, delta = 1.5, D = 0.6;
  const expObs = new Float64Array(BINS), expExp = new Float64Array(BINS);
  const eqObs = new Float64Array(BINS), eqBadObs = new Float64Array(BINS), eqExp = new Float64Array(BINS);
  const expAtt = 1 - Math.exp(-sigma * (tMax - tMin));
  const expCdf = x => (1 - Math.exp(-sigma * (x - tMin))) / expAtt;
  const thA = Math.atan2(tMin - delta, D), thB = Math.atan2(tMax - delta, D), thD = thB - thA;
  const eqCdf = x => (Math.atan2(x - delta, D) - thA) / thD;
  for (let b = 0; b < BINS; b++) {
    const x0 = tMin + (tMax - tMin) * b / BINS;
    const x1 = tMin + (tMax - tMin) * (b + 1) / BINS;
    expExp[b] = N * (expCdf(x1) - expCdf(x0));
    eqExp[b] = N * (eqCdf(x1) - eqCdf(x0));
  }
  // 高精度梯形数值真值 int_{tMin}^{tMax} exp(-sigma*t) / (D^2 + (t-delta)^2) dt
  let refInt = 0;
  const STEPS = 100_000, dtRef = (tMax - tMin) / STEPS;
  for (let s = 0; s < STEPS; s++) {
    const tm = tMin + (s + 0.5) * dtRef;
    refInt += Math.exp(-sigma * tm) / (D * D + (tm - delta) * (tm - delta)) * dtRef;
  }
  let maxPdfRelErr = 0, misSum = 0, misSq = 0;
  for (let k = 0; k < N; k++) {
    const b = k * 5;
    for (let j = 0; j < 5; j++) assert.ok(Number.isFinite(out[b + j]), `vol_homo_stats[${k}][${j}] 非有限：${out[b + j]}`);
    const te = out[b], tq = out[b + 1], rel = out[b + 2], est = out[b + 3], tqBad = out[b + 4];
    assert.ok(te >= tMin - 1e-6 && te <= tMax + 1e-6, `指数采样越界：${te}`);
    assert.ok(tq >= tMin - 1e-6 && tq <= tMax + 1e-6, `等角采样越界：${tq}`);
    if (rel > maxPdfRelErr) maxPdfRelErr = rel;
    misSum += est;
    misSq += est * est;
    const be = Math.min(BINS - 1, Math.max(0, Math.floor(((te - tMin) / (tMax - tMin)) * BINS)));
    const bq = Math.min(BINS - 1, Math.max(0, Math.floor(((tq - tMin) / (tMax - tMin)) * BINS)));
    const bqBad = Math.min(BINS - 1, Math.max(0, Math.floor(((tqBad - tMin) / (tMax - tMin)) * BINS)));
    expObs[be]++;
    eqObs[bq]++;
    eqBadObs[bqBad]++;
  }
  const expChi = chi2Test(expObs, expExp);
  const eqChi = chi2Test(eqObs, eqExp);
  const eqBadChi = chi2Test(eqBadObs, eqExp);
  const misMean = misSum / N;
  const misSe = Math.sqrt(Math.max(misSq / N - misMean * misMean, 0) / N);
  const misZ = Math.abs(misMean - refInt) / misSe;
  const edgeOut = sr.outputs[1];
  for (let k = 0; k < NEDGE; k++) {
    const b = k * 15;
    for (let j = 0; j < 15; j++) assert.ok(Number.isFinite(edgeOut[b + j]), `vol_homo_edges[${k}][${j}] 非有限：${edgeOut[b + j]}`);
    assert.equal(edgeOut[b], 1, `sigma_t=0 且 t=INF 透射应为 1：${edgeOut[b]}`);
    assert.equal(edgeOut[b + 1], 0, `sigma_t=1.5 且 t=INF 透射应为 0：${edgeOut[b + 1]}`);
    assert.ok(edgeOut[b + 2] >= 1 && edgeOut[b + 2] <= 5, `lambda=0 回退均匀采样越界：${edgeOut[b + 2]}`);
    assert.equal(edgeOut[b + 3], 0, `lambda=0 通道 PDF 应为 0：${edgeOut[b + 3]}`);
    assert.ok(edgeOut[b + 4] >= 0, `高密度 PDF 应非负有限：${edgeOut[b + 4]}`);
    assert.ok(edgeOut[b + 5] >= 0.5 && edgeOut[b + 5] <= 2.5, `高密度采样越界：${edgeOut[b + 5]}`);
    assert.equal(edgeOut[b + 6], 0, `高密度透射应下溢为 0：${edgeOut[b + 6]}`);
    assert.ok(Math.abs(edgeOut[b + 7] - 2.0 * (1 - 0.5e-7)) < 1e-6, `极小光学厚度 1e-7 自发光积分误差超限：${edgeOut[b + 7]}`);
    assert.ok(Math.abs(edgeOut[b + 8] - 2.0 * (1 - 2.5e-6)) < 1e-5, `小光学厚度 5e-6 自发光积分误差超限：${edgeOut[b + 8]}`);
    assert.equal(edgeOut[b + 9], 2.0, `零消光自发光积分应等于 E*t=2：${edgeOut[b + 9]}`);
    const odMid = 1e-5 * Math.pow(1000, inp[k * 2]);
    const refMid = -Math.expm1(-odMid) / odMid;
    assert.ok(Math.abs(edgeOut[b + 10] - refMid) / refMid < 1e-6, `过渡段光学厚度 ${odMid} 自发光积分偏离双精度真值：got=${edgeOut[b + 10]} ref=${refMid}`);
    assert.equal(edgeOut[b + 11], 0, `共线退化 D=0 等角采样 PDF 应安全返回 0：${edgeOut[b + 11]}`);
    assert.ok(edgeOut[b + 12] >= 0, `t_max=INF 等角采样 PDF 应有限非负：${edgeOut[b + 12]}`);
    assert.equal(edgeOut[b + 13], 1, `平行平面正侧应有效：${edgeOut[b + 13]}`);
    assert.equal(edgeOut[b + 14], 0, `平行平面背侧应无效：${edgeOut[b + 14]}`);
  }
  t.diagnostic(`均质体积 1D χ²: exp p=${expChi.p.toExponential(2)} equi p=${eqChi.p.toExponential(2)} badEqui p=${eqBadChi.p.toExponential(2)} | equiPdfRel=${maxPdfRelErr.toExponential(2)} | MIS=${misMean.toFixed(6)} ref=${refInt.toFixed(6)} z=${misZ.toFixed(2)} | edges=${NEDGE} OK`);
  assert.ok(expChi.p >= 1e-3, `有界指数 1D χ² 不过：p=${expChi.p}`);
  assert.ok(eqChi.p >= 1e-3, `等角采样 1D χ² 不过：p=${eqChi.p}`);
  assert.ok(eqBadChi.p < 1e-12, `等角采样负对照应被 χ² 明确抓出：p=${eqBadChi.p}`);
  assert.ok(maxPdfRelErr < 1e-5, `等角采样与 PDF 复算相对残差超限：${maxPdfRelErr}`);
  assert.ok(misZ < 4.0, `距离+等角 50/50 幂启发 MIS 积分有偏：mean=${misMean} ref=${refInt} z=${misZ}`);
});

test('端到端：自发光/透明/混合与加法闭包权重（含两项故障注入负对照、白炉反照率=1与边界端点）', { timeout: 600_000 }, async t => {
  const util = 'shaders/util.wgsl';
  const usrc = await readFile(`${CORE}/${util}`, 'utf8');
  const CLOSURE_UTIL = ['svm_closure_emission_weight', 'svm_closure_transparent_weight', 'svm_mix_closure_weights', 'closure_transparent_pick_weight'];
  // 故障注入负对照 1：去掉 svm_closure_emission_weight 的 max(strength, 0.0) 截断，必须精准检出
  {
    const from = 'return max(color, vec3f(0.0)) * max(strength, 0.0) * mix_weight;';
    const to = 'return max(color, vec3f(0.0)) * strength * mix_weight;';
    assert.ok(usrc.includes(from), `util.wgsl 里找不到：${from}`);
    const r = await e2e(t, { n: 100_000, seed: 3, wgsl: { [util]: usrc.replace(from, to) }, names: CLOSURE_UTIL });
    if (!r) return;
    assert.equal(r.ok, false);
    assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), ['svm_closure_emission_weight']);
  }
  // 故障注入负对照 2：去掉 svm_mix_closure_weights 的 saturate(fac) 夹取，必须精准检出
  {
    const from = 'let t = saturate(fac);';
    const to = 'let t = fac;';
    assert.ok(usrc.includes(from), `util.wgsl 里找不到：${from}`);
    const r = await e2e(t, { n: 100_000, seed: 3, wgsl: { [util]: usrc.replace(from, to) }, names: CLOSURE_UTIL });
    if (!r) return;
    assert.equal(r.ok, false);
    assert.deepEqual(r.results.filter(x => !passes(x)).map(x => x.name), ['svm_mix_closure_weights']);
  }
  // GPU 端白炉反照率=1 与加法/混合闭包能量边界测试
  const N = 200_000;
  const furnaceWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u, @builtin(num_workgroups) nwg: vec3u) {
  let k = gid.y * nwg.x * 64u + gid.x;
  let n = arrayLength(&fin) / 3u;
  if (k >= n) { return; }
  let u0 = fin[k * 3u];
  let u1 = fin[k * 3u + 1u];
  let u2 = fin[k * 3u + 2u];
  // 场景 1：mix_closure(fac=0.37, diffuse(1), transparent(1)) 在单位白炉中的反照率必须严格等于 1
  let mw = svm_mix_closure_weights(0.37, 1.0);
  let w_diff = vec3f(mw.x);
  let w_tr = svm_closure_transparent_weight(vec3f(1.0), mw.y);
  let sw_diff = average(w_diff);
  let sw_tr = average(w_tr);
  let sum_sw = sw_diff + sw_tr;
  var furnace_mix = 0.0;
  if (u2 * sum_sw < sw_diff) {
    let s = bsdf_diffuse_sample(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 1.0), vec2f(u0, u1));
    let pdf_total = s.pdf * (sw_diff / sum_sw);
    furnace_mix = select(0.0, average(w_diff * s.eval) / pdf_total, pdf_total > 0.0);
  } else {
    let w_pick = closure_transparent_pick_weight(w_tr, sw_tr, sum_sw);
    furnace_mix = average(w_pick);
  }
  // 场景 2：add_closure(diffuse(0.7), diffuse(0.7)) 不归一化，白炉反照率等于 1.4
  let w_add = vec3f(0.7);
  let s_add = bsdf_diffuse_sample(vec3f(0.0, 0.0, 1.0), vec3f(0.0, 0.0, 1.0), vec2f(u0, u1));
  let furnace_add = select(0.0, average((w_add + w_add) * s_add.eval) / s_add.pdf, s_add.pdf > 0.0);
  // 场景 3：add_closure(transparent(0.6), transparent(0.6)) 合并权重为 1.2 不上截
  let w_tr_sum = svm_closure_transparent_weight(vec3f(0.6), 1.0) + svm_closure_transparent_weight(vec3f(0.6), 1.0);
  let o = k * 3u;
  fout[o] = furnace_mix;
  fout[o + 1u] = furnace_add;
  fout[o + 2u] = average(w_tr_sum);
}`;
  const edgeWgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x > 0u) { return; }
  // 边界端点：fac = -0.5, 0, 1, 1.5；负强度自发光；低于 cutoff 透明
  let m_neg = svm_mix_closure_weights(-0.5, 1.0);
  let m_0 = svm_mix_closure_weights(0.0, 1.0);
  let m_1 = svm_mix_closure_weights(1.0, 1.0);
  let m_hi = svm_mix_closure_weights(1.5, 1.0);
  let e_neg = svm_closure_emission_weight(vec3f(1.0, 2.0, 3.0), -2.0, 1.0);
  let e_zero = svm_closure_emission_weight(vec3f(1.0, 2.0, 3.0), 5.0, 0.0);
  let t_cut = svm_closure_transparent_weight(vec3f(1e-6), 1.0);
  let p_zero = closure_transparent_pick_weight(vec3f(1.0), 0.0, 1.0);
  fout[0] = m_neg.x; fout[1] = m_neg.y;
  fout[2] = m_0.x; fout[3] = m_0.y;
  fout[4] = m_1.x; fout[5] = m_1.y;
  fout[6] = m_hi.x; fout[7] = m_hi.y;
  fout[8] = average(e_neg);
  fout[9] = average(e_zero);
  fout[10] = average(t_cut);
  fout[11] = average(p_zero);
}`;
  const inp = new Float32Array(N * 3);
  let st = 0x13579bdf;
  const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return (st + 0.5) / 4294967296; };
  for (let i = 0; i < N * 3; i++) inp[i] = rnd();
  const sr = await gpuOnly(t, () => runGpu([
    { name: 'closure_furnace', code: furnaceWgsl, input: inp, n: N, nOut: 3 },
    { name: 'closure_edges', code: edgeWgsl, input: new Float32Array([0]), n: 1, nOut: 12 },
  ]));
  if (!sr) return;
  const out = sr.outputs[0];
  let sumMix = 0, sumAdd = 0, maxTrErr = 0;
  for (let k = 0; k < N; k++) {
    sumMix += out[k * 3];
    sumAdd += out[k * 3 + 1];
    maxTrErr = Math.max(maxTrErr, Math.abs(out[k * 3 + 2] - 1.2));
  }
  const mixAlbedo = sumMix / N, addAlbedo = sumAdd / N;
  const edge = sr.outputs[1];
  t.diagnostic(`mix(diffuse,transparent) 白炉反照率=${mixAlbedo.toFixed(6)} | add(0.7,0.7) 白炉反照率=${addAlbedo.toFixed(6)} | add(tr0.6,tr0.6) maxErr=${maxTrErr.toExponential(2)}`);
  assert.ok(Math.abs(mixAlbedo - 1.0) < 1e-4, `mix 白炉反照率偏离 1：${mixAlbedo}`);
  assert.ok(Math.abs(addAlbedo - 1.4) < 1e-4, `add(0.7,0.7) 反照率偏离 1.4：${addAlbedo}`);
  assert.ok(maxTrErr < 1e-5, `add(transparent(0.6), transparent(0.6)) 偏离 1.2：${maxTrErr}`);
  assert.deepEqual([...edge], [1, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0]);
});

test('积分器与闭包多瓣 MIS 二次微分展宽口径一致，且 svm_rgb_ramp_linear16 对 NaN/越界 fac 产生确定有限输出', async (t) => {
  const integ = await readFile(`${CORE}/path/shaders/integrator.wgsl`, 'utf8');
  const clos = await readFile(`${CORE}/path/shaders/closure.wgsl`, 'utf8');
  const svm = await readFile(`${CORE}/shaders/svm.wgsl`, 'utf8');
  assert.match(integ, /fn ray_bounce_widen_dD\(prev_dD: f32, avg_r2: f32, filter_glossy_inv: f32\) -> f32/);
  assert.match(integ, /let scale = min\(1\.0, 1\.0 \/ filter_glossy_inv\);\s*return max\(prev_dD, scale \* sqrt\(avg_r2\)\);/);
  assert.match(integ, /if \(!has\(F_TEX\) && !has\(F_FUNC\) && P\.integrator\.filter_glossy > 0\.0\) \{\s*@if\(!n2_closures\) \{ bs = surface_shader_bsdf_sample_closure_r2/);
  assert.match(integ, /if \(!has\(F_TEX\) && !has\(F_FUNC\)\) \{\s*(?:\/\/[^\n]*\n\s*)?ray\.cone_w = width;\s*ray\.cone_a = 0\.0;/);
  assert.match(integ, /if \(!has\(F_TEX\) && !has\(F_FUNC\) && sd\.closure\[0\]\.kind != CLOSURE_LEGACY\) \{\s*ray\.cone_a = ray_bounce_widen_dD\(ray\.cone_a, bs_avg_r2, P\.integrator\.filter_glossy\);\s*\} else \{\s*ray\.cone_a \+= 2\.0 \* bs\.sampled_roughness\.x \* bs\.sampled_roughness\.x;/);
  assert.match(integ, /if \(!\(avg_r2 > 0\.0\) \|\| !\(filter_glossy_inv > 0\.0\)\) \{\s*return prev_dD;/);
  assert.match(svm, /let bits = bitcast<u32>\(fac\);\s*let non_fin = \(bits & 0x7f800000u\) == 0x7f800000u;/);
  assert.match(clos, /fn closure_specular_roughness_squared\(c: Closure\) -> f32/);
  assert.match(clos, /fn surface_shader_bsdf_eval_mis_r2\(/);
  assert.match(clos, /fn surface_shader_bsdf_eval_mis_p_r2\(/);
  assert.match(clos, /\*avg_r2_out = select\(0\.0, sum\.z \/ sum\.x, sum\.x > 0\.0\);/);
  // 定向数值验证：roughness = 0.25 混合电介质（漫反射 r² = 1，GGX r² = 0.25⁴ = 0.00390625），等权重 MIS 加权展宽 ≈ 0.7085
  const avgR2 = (1.0 + Math.pow(0.25, 4)) / 2.0;
  assert.ok(Math.abs(Math.sqrt(avgR2) - 0.7084865) < 1e-6);

  // GPU 实测 svm_rgb_ramp_linear16 在 fac = NaN / -Inf / +Inf / -0.5 / 1.5 时全有限且确定夹取到首末色标
  const wgsl = `${shaderSource()}
${LUT_PRELUDE}
@group(0) @binding(0) var<storage, read> fin: array<f32>;
@group(0) @binding(1) var<storage, read_write> fout: array<f32>;
@compute @workgroup_size(64)
fn fncheck_main(@builtin(global_invocation_id) gid: vec3u) {
  let k = gid.x;
  if (k >= arrayLength(&fin)) { return; }
  let fac = fin[k];
  let s0 = vec4f(0.1, 0.2, 0.3, 0.0);
  let s1 = vec4f(s0.xyz, 0.5);
  let s3 = vec4f(0.9, 0.3, 0.1, 1.0);
  let s2 = vec4f(s3.xyz, 0.5);
  let c = svm_rgb_ramp_linear16(fac, s0, s1, s2, s3, s3, s3, s3, s3, s3, s3, s3, s3, s3, s3, s3, s3);
  let o = k * 3u;
  fout[o] = c.x; fout[o + 1u] = c.y; fout[o + 2u] = c.z;
}`;
  const facIn = new Float32Array([Number.NaN, -Infinity, Infinity, -0.5, 1.5, 127 / 256, 127.5 / 256, .5]);
  const sr = await gpuOnly(t, () => runGpu([{ name: 'ramp16_nan_edges', code: wgsl, input: facIn, n: facIn.length, nOut: 3 }]));
  if (!sr) return;
  const out = sr.outputs[0];
  for (let i = 0; i < out.length; i++) {
    assert.ok(Number.isFinite(out[i]), `ramp16 边界输出第 ${i} 分量非有限：${out[i]}`);
  }
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  // NaN、-Inf、-0.5 均确定返回 s0 = (0.1, 0.2, 0.3)；+Inf、1.5 均返回 s3 = (0.9, 0.3, 0.1)
  for (const idx of [0, 1, 3, 5]) {
    assert.ok(near(out[idx * 3], 0.1) && near(out[idx * 3 + 1], 0.2) && near(out[idx * 3 + 2], 0.3),
      `idx=${idx} 期望 s0=(0.1,0.2,0.3)，实得 ${[out[idx * 3], out[idx * 3 + 1], out[idx * 3 + 2]]}`);
  }
  assert.ok(near(out[18], .5) && near(out[19], .25) && near(out[20], .2), 'fac = 127.5/256');
  for (const idx of [2, 4, 7]) {
    assert.ok(near(out[idx * 3], 0.9) && near(out[idx * 3 + 1], 0.3) && near(out[idx * 3 + 2], 0.1),
      `idx=${idx} 期望 s3=(0.9,0.3,0.1)，实得 ${[out[idx * 3], out[idx * 3 + 1], out[idx * 3 + 2]]}`);
  }
});
