// 在显卡上跑的属性测试：把一批输入喂给 GPU 上的 TSL 函数，读回结果，检查数学上必须成立的性质（思路借自 gokayfem/shader-skills，未引入其代码）。
//   ① engine/offscreen/tsl/noise.js：pcgh 与 JS 参考逐位相等（跨机器一致的证据）；h21、vnoise 的值域、确定性、种子、格点、连续性。
//   ② engine/offscreen/tsl/grade.js：恒等调色原样通过；output() 等于 sRGB 编码公式。
//   ③ engine/offscreen/tsl/color.js：sRGB ↔ 线性往返（纯 CPU）。
// 读回方式：32 位结果（uint，或 float 经 floatBitsToUint 按位转）拆成 4 个字节写进 RGBA8 的四个通道（k/255 写入 unorm8 是精确的），
// 读回再拼回 32 位——全程不经过会丢精度的浮点通道。只需要 Dawn，拿不到 GPU 适配器时跳过。
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { createFullscreen } from '../../engine/offscreen/tsl/pass.js';
import { noise } from '../../engine/offscreen/tsl/noise.js';
import { createGrade } from '../../engine/offscreen/tsl/grade.js';
import { linVec, srgbVec } from '../../engine/offscreen/tsl/color.js';

const W = 64, H = 16, N = W * H;   // 一行 256 字节，读回没有行对齐填充
let gpu = null, host = null, why = null;
before(async () => {
  try { gpu = await loadGpu(); host = await createHost({ gpu, width: W, height: H }); }
  catch (e) { if (!e.code?.startsWith('env.') && !e.code?.startsWith('ENV_')) throw e; why = String(e.message).split('\n')[0]; }
});
after(() => host?.dispose());

// ---- JS 参考实现（与 noise.js 逐式对应；uint 运算用 Math.imul 与 >>> 保持 32 位回绕）----
const pcghJs = v => {
  const s = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const w = Math.imul(((s >>> ((s >>> 28) + 4)) ^ s) >>> 0, 277803737) >>> 0;
  return ((w >>> 22) ^ w) >>> 0;
};
const INV = Math.fround(1 / 4294967295);
const h21Js = (x, y, seed) => Math.fround(Math.fround(pcghJs(((x >>> 0) + pcghJs(((y >>> 0) + seed) >>> 0)) >>> 0)) * INV);
const vnoiseJs = (x, y, seed) => {
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  const q = f => f * f * f * (f * (f * 6 - 15) + 10);
  const ux = q(fx), uy = q(fy), mix = (a, b, t) => a * (1 - t) + b * t;
  return mix(mix(h21Js(ix, iy, seed), h21Js(ix + 1, iy, seed), ux), mix(h21Js(ix, iy + 1, seed), h21Js(ix + 1, iy + 1, seed), ux), uy);
};

// ---- GPU 侧：每个格子 (x, y) 跑一次 build，结果按 32 位读回 ----
const cellX = i => i % W, cellY = i => Math.floor(i / W);
/** build({ TSL, x, y, idx }) → uint 节点；x、y 是格子整数坐标（int 节点），idx 是 uint 格子序号。返回 { u32: Uint32Array, raw: Buffer } */
async function runU32(build) {
  const { THREE, TSL } = gpu, { renderer } = host;
  const { Fn, uint, int, vec4, float, floor, screenCoordinate } = TSL;
  const fx = createFullscreen({ THREE, renderer });
  const tg = new THREE.RenderTarget(W, H, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  const byte = (v, k) => float(v.shiftRight(uint(k * 8)).bitAnd(uint(255))).div(255);
  const mat = fx.material(Fn(() => {
    const x = int(floor(screenCoordinate.x)), y = int(floor(screenCoordinate.y));
    const v = uint(build({ TSL, x, y, idx: uint(y).mul(uint(W)).add(uint(x)) })).toVar();
    return vec4(byte(v, 0), byte(v, 1), byte(v, 2), byte(v, 3));
  })());
  try {
    fx.draw(mat, tg);
    const px = await renderer.readRenderTargetPixelsAsync(tg, 0, 0, W, H);   // 行序自上而下，与 screenCoordinate 同
    assert.equal(px.length, N * 4);
    const raw = Buffer.from(px);
    return { raw, u32: new Uint32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)) };   // 小端：字节 0 是低 8 位
  } finally { mat.dispose(); tg.dispose(); renderer.setRenderTarget(null); }
}
const asF32 = u32 => new Float32Array(u32.buffer);
const runF32 = async build => { const r = await runU32(a => a.TSL.floatBitsToUint(build(a))); return { ...r, f32: asF32(r.u32) }; };
const N_ = () => noise(gpu.TSL);
const inRange01 = (f, label) => {
  for (let i = 0; i < f.length; i++) assert.ok(Number.isFinite(f[i]) && f[i] >= 0 && f[i] <= 1, `${label} 第 ${i} 格 = ${f[i]} 不在 [0,1]`);
};

// ---- pcgh ----
// 每段 1024 个连续整数：0..1023（含 0、1）、跨 2^32 回绕（含 0xFFFFFFFF）、跨 2^31、两个任意大数
const PCGH_BASES = [0, 0xFFFFFE00, 0x7FFFFE00, 0x9E3779B9, 0xDEADBEEF];

test('pcgh：五段输入（含 0、1、0xFFFFFFFF、2^31 两侧、大数、连续整数）GPU 结果与 JS 参考逐位相等', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  const { pcgh } = N_();
  let checked = 0;
  for (const base of PCGH_BASES) {
    const { u32 } = await runU32(({ TSL, idx }) => pcgh(idx.add(TSL.uint(base))));
    for (let i = 0; i < N; i++) {
      const v = (base + i) >>> 0, want = pcghJs(v);
      assert.equal(u32[i], want, `pcgh(0x${v.toString(16)})：GPU 0x${u32[i].toString(16)}，参考 0x${want.toString(16)}`);
    }
    checked += N;
  }
  assert.ok([0, 1, 0xFFFFFFFF].every(v => PCGH_BASES.some(b => ((v - b) >>> 0) < N)), '覆盖 0、1、0xFFFFFFFF');
  t.diagnostic(`逐位比对 ${checked} 个输入全部相等`);
});

// ---- h21 ----
// 格点坐标 = 格子坐标 + 偏移；偏移让坐标落在零附近（含负数）、大负数、接近 int 上下界
const H21_CASES = [
  { ox: -32, oy: -8, seed: 0 },
  { ox: -100000, oy: -7, seed: 12345 },
  { ox: 2147483647 - 63, oy: -2147483648, seed: 0xFFFFFFFF },
];
const h21Gpu = (o, seed = o.seed) => runF32(({ TSL, x, y }) => N_().h21(TSL.ivec2(x.add(TSL.int(o.ox)), y.add(TSL.int(o.oy))), TSL.uint(seed >>> 0)));

test('h21：值域 [0,1]、负坐标不出 NaN 不越界、同输入同种子两次逐字节相同、与 JS 参考差 ≤ 1e-6', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  for (const o of H21_CASES) {
    const a = await h21Gpu(o), b = await h21Gpu(o);
    inRange01(a.f32, `h21 偏移 (${o.ox}, ${o.oy}) 种子 ${o.seed}`);
    assert.ok(a.raw.equals(b.raw), `h21 偏移 (${o.ox}, ${o.oy})：两次结果不逐字节相同`);
    let maxErr = 0;
    for (let i = 0; i < N; i++) maxErr = Math.max(maxErr, Math.abs(a.f32[i] - h21Js(cellX(i) + o.ox, cellY(i) + o.oy, o.seed >>> 0)));
    assert.ok(maxErr <= 1e-6, `h21 偏移 (${o.ox}, ${o.oy})：与参考最大差 ${maxErr}`);
    assert.ok(new Set(a.f32).size > N * 0.99, 'h21 在 1024 个格点上几乎不该重复');
  }
});

test('h21：换种子结果变（种子 s 与 s+1、s 与 s^0x80000000 在 1024 个格点上相同的不到 1%）', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  const o = H21_CASES[0], a = (await h21Gpu(o, 7)).f32;
  for (const s of [8, (7 ^ 0x80000000) >>> 0]) {
    const b = (await h21Gpu(o, s)).f32;
    let same = 0;
    for (let i = 0; i < N; i++) if (a[i] === b[i]) same++;
    assert.ok(same < N * 0.01, `种子 7 → ${s}：${same} / ${N} 个格点结果没变`);
  }
});

// ---- vnoise ----
const SEED = 0x2545F491;
const vnoiseGpu = (pos, seed = SEED) => runF32(({ TSL, x, y }) => N_().vnoise(pos(TSL, TSL.float(x), TSL.float(y)), TSL.uint(seed)));

test('vnoise：值域 [0,1]（含负坐标）、两次逐字节相同、与 JS 参考（五次插值）差 ≤ 1e-5', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  // 采样点 = (x, y) × 0.37 + (-11.3, -2.9)：每格约 3 个样本，跨越负数与正数区间
  const S = 0.37, OX = -11.3, OY = -2.9;
  const pos = (TSL, x, y) => TSL.vec2(x.mul(S).add(OX), y.mul(S).add(OY));
  const a = await vnoiseGpu(pos), b = await vnoiseGpu(pos);
  inRange01(a.f32, 'vnoise');
  assert.ok(a.raw.equals(b.raw), 'vnoise：同输入两次结果不逐字节相同');
  let maxErr = 0;
  for (let i = 0; i < N; i++) {
    const x = Math.fround(Math.fround(cellX(i) * S) + OX), y = Math.fround(Math.fround(cellY(i) * S) + OY);
    maxErr = Math.max(maxErr, Math.abs(a.f32[i] - vnoiseJs(x, y, SEED)));
  }
  assert.ok(maxErr <= 1e-5, `vnoise 与参考最大差 ${maxErr}`);
  t.diagnostic(`vnoise 与参考最大差 ${maxErr}`);
});

test('vnoise：在整数格点上与 h21 逐位相等（含负格点）', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  const ox = -40, oy = -9;
  const v = await vnoiseGpu((TSL, x, y) => TSL.vec2(x.add(ox), y.add(oy)));
  const h = await h21Gpu({ ox, oy, seed: SEED });
  for (let i = 0; i < N; i++) assert.equal(v.u32[i], h.u32[i], `格点 (${cellX(i) + ox}, ${cellY(i) + oy})：vnoise ${v.f32[i]}，h21 ${h.f32[i]}`);
});

test('vnoise：跨格子边界连续且光滑（边界两侧 ±1/1024 的两点差 ≤ 1e-6，x、y 两个方向）', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  // 五次插值在格子边界上一阶、二阶导数都是零，边界两侧 ±1/1024 的差只剩 1e-8 量级（实测 6e-8，含单精度舍入）；
  // 换成线性插值差会到 1e-3 量级，取错格点会到 0.1 量级，1e-6 的门限两种都抓得到
  // 格子 (x, y) → 边界坐标 (x-32, y-8)：x 方向取 (边界 ± E, y-8+0.37)，y 方向取 (x-32+0.37, 边界 ± E)，另一个分量避开格点
  const E = 1 / 1024;
  const at = (axis, d) => (TSL, x, y) => axis === 'x' ? TSL.vec2(x.sub(32).add(d), y.sub(8).add(0.37)) : TSL.vec2(x.sub(32).add(0.37), y.sub(8).add(d));
  let worst = 0;
  for (const axis of ['x', 'y']) {
    const lo = (await vnoiseGpu(at(axis, -E))).f32, hi = (await vnoiseGpu(at(axis, E))).f32;
    for (let i = 0; i < N; i++) worst = Math.max(worst, Math.abs(hi[i] - lo[i]));
  }
  assert.ok(worst <= 1e-6, `边界两侧最大差 ${worst}`);
  t.diagnostic(`边界两侧最大差 ${worst}`);
});

// ---- grade.js：恒等调色与输出变换 ----
test('grade：恒等参数原样通过（差 ≤ 1e-3）；output() 等于 sRGB 编码公式（差 ≤ 1e-3）、alpha 原样', async t => {
  if (why) return t.skip(`离屏出片不可用：${why}`);
  const { THREE, TSL } = gpu, { renderer } = host;
  // 输入：线性 RGB 覆盖 0..1（含 0 与 1），alpha 任意；用 FloatType 精确装入
  const src = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) { src[i * 4] = (i % 64) / 63; src[i * 4 + 1] = Math.floor(i / 64) / 15; src[i * 4 + 2] = ((i * 37) % 101) / 100; src[i * 4 + 3] = (i % 7) / 6; }
  const tex = new THREE.DataTexture(src, W, H, THREE.RGBAFormat, THREE.FloatType); tex.needsUpdate = true;
  const mk = () => new THREE.RenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  const lin = mk(), enc = mk(), g = createGrade({ THREE, TSL, renderer }, { width: W, height: H });
  try {
    g.render({ src: tex }, lin);
    const a = await renderer.readRenderTargetPixelsAsync(lin, 0, 0, W, H);
    g.output(tex, enc);   // 直接喂原图：alpha 非零，才能验「alpha 原样」
    const b = await renderer.readRenderTargetPixelsAsync(enc, 0, 0, W, H);
    // DataTexture 的第 0 行是纹理 v=0；grade 按 screenCoordinate 逐像素取（ivec2），读回同为第 0 行起，所以下标一一对应
    const oetf = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
    let e1 = 0, e2 = 0;
    for (let i = 0; i < N; i++) {
      for (let c = 0; c < 3; c++) {
        e1 = Math.max(e1, Math.abs(a[i * 4 + c] - src[i * 4 + c]));
        e2 = Math.max(e2, Math.abs(b[i * 4 + c] - oetf(src[i * 4 + c])));
      }
      assert.equal(a[i * 4 + 3], 0, '无高光保护时 alpha（保护量）应为 0');
      assert.equal(b[i * 4 + 3], src[i * 4 + 3], 'output() 的 alpha 应原样');
    }
    assert.ok(e1 <= 1e-3, `恒等调色最大差 ${e1}`);
    assert.ok(e2 <= 1e-3, `sRGB 编码最大差 ${e2}`);
    t.diagnostic(`恒等调色最大差 ${e1}，sRGB 编码最大差 ${e2}`);
  } finally { g.dispose(); tex.dispose(); lin.dispose(); enc.dispose(); renderer.setRenderTarget(null); }
});

// ---- color.js：sRGB ↔ 线性往返（纯 CPU，不需要显卡）----
test('color：srgbVec 对 [r,g,b] 与 #hex 往返回原值（差 ≤ 1e-5）；linVec 是 srgbVec 的逐分量 sRGB 解码', async () => {
  const THREE = await import('three');   // 离屏用的 r187 核心（只用 Color 的纯数学，不碰 Dawn）
  // three 的 LinearToSRGB 用 0.41666 近似 1/2.4，往返实测最大差约 6.2e-6（8 位量化步长 1/255 ≈ 3.9e-3，差三个数量级），所以容差取 1e-5
  const TOL = 1e-5;
  const dec = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  for (let k = 0; k <= 255; k++) {
    const r = k / 255, g = 1 - r, b = (k * 7 % 256) / 255;
    const s = srgbVec(THREE, [r, g, b]), l = linVec(THREE, [r, g, b]);
    for (const [got, want] of [[s.x, r], [s.y, g], [s.z, b]]) assert.ok(Math.abs(got - want) < TOL, `[r,g,b] 往返 ${got} ≠ ${want}`);
    for (const [got, want] of [[l.x, dec(r)], [l.y, dec(g)], [l.z, dec(b)]]) assert.ok(Math.abs(got - want) < TOL, `线性 ${got} ≠ ${want}`);
    const hex = `#${[k, 255 - k, k * 7 % 256].map(v => v.toString(16).padStart(2, '0')).join('')}`;
    const h = srgbVec(THREE, hex);
    assert.ok(Math.abs(h.x - r) < TOL && Math.abs(h.y - g) < TOL && Math.abs(h.z - b) < TOL, `${hex} 往返 ${h.toArray()}`);
  }
  const w = srgbVec(THREE, undefined);
  assert.ok(w.toArray().every(v => Math.abs(v - 1) < TOL), `空值 = 白，收到 ${w.toArray()}`);
});
