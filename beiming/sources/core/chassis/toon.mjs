// 北冥 · 核心帧源卡通闭包外观脸的 JS 一份：照 engine/shade/toon.js 着色器里的三档分档与背光侧边缘光（Ap）写，与内核
// （../path/shaders/shader.wgsl 的 toon_camera_face）同一组式子。toon.js 里按 fwidth 加宽羽化的两项与边缘噪声（edgeNoise）
// 这里没有：内核逐样本分档，像素里平均就是抗锯齿，边缘不加噪声。对拍测试（toon.test.mjs）拿它算期望；它与 toon.js 的默认值
// 和算式对不对得上，由仓库根的 tests/engine/toon-core-parity.test.mjs 照 toon.js 现编的着色器核对。
//
//   TOON_DEFAULTS                       场景包卡通参数（场景包契约 3.5）没写时的值，与 toon.js 的 TOON_BASE 相同
//   toonParams(p)                       场景包的 params 补上默认值（羽化不小于 featherMin，二档暗面色没写时是底色乘 shade2Tint），
//                                       直接给的暗面色照 toon.js 的 tintFrom 换算（每个分量乘 底色 ÷ max(底色, 1e-4)，底色是 0 时是 0）
//   toonFace(p, N, V, L, att)           外观脸的颜色：N 法线、V 指向来路、L 指向主光（单位向量），att 主光的可见性（0 到 1）。
//                                       返回 { color, hl, m1, m2, ap, m1Ramp }：m1 亮面到暗面、m2 一档到二档、ap 边缘光的份额，
//                                       m1Ramp 是 m1 里按羽化算的那一项（m1 是它与 castShade × (1 − att) 取大）

export const TOON_DEFAULTS = Object.freeze({
  step1: 0.55, feather1: 0.02, step2: 0.3, feather2: 0.03, shadowDepth: 0.5, castShade: 1,
  rimColor: [1, 1, 1], rimAmt: 1, rimPower: 0.2, rimInside: 0.42, rimDirK: 0.3, indirectGain: 0,
  shade2Tint: [0.36, 0.38, 0.58], featherMin: 0.015, rimFeather: 0.012,
});

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const mix = (a, b, t) => (Array.isArray(a) ? a.map((x, i) => x * (1 - t) + b[i] * t) : a * (1 - t) + b * t);
const smoothstep = (e0, e1, x) => { const t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); };
const lum = c => dot(c, [0.2126, 0.7152, 0.0722]);

export function toonParams(p) {
  const d = TOON_DEFAULTS;
  const q = { ...d, ...p };
  q.feather1 = Math.max(q.feather1, d.featherMin);
  q.feather2 = Math.max(q.feather2, d.featherMin);
  // toon.js 把直接给的暗面色换成色调（tintFrom：暗面色 ÷ max(底色, 1e-4)）再乘底色；写成暗面色乘 底色 ÷ max(底色, 1e-4)，平常因子正好是 1
  const given = c => c.map((x, i) => x * (p.baseColor[i] / Math.max(p.baseColor[i], 1e-4)));
  q.shade1Color = given(p.shade1Color);
  q.shade2Color = p.shade2Color ? given(p.shade2Color) : p.baseColor.map((x, i) => x * d.shade2Tint[i]);
  return q;
}

export function toonFace(p, N, V, L, att) {
  const q = toonParams(p);
  const hl = 0.5 * dot(N, L) + 0.5;
  const hlS = hl * mix(1 - q.shadowDepth, 1, att);
  const m1Ramp = clamp((q.step1 - hlS) / q.feather1 + 0.5, 0, 1);
  const m1 = Math.max(m1Ramp, q.castShade * (1 - att));
  const m2 = clamp((q.step2 - hl) / q.feather2 + 0.5, 0, 1);
  let color = mix(q.baseColor, mix(q.shade1Color, q.shade2Color, m2), m1);
  const ndv = clamp(dot(N, V), 0, 1);
  const rp = Math.pow(1 - ndv, 2 ** (3 * (1 - q.rimPower)));
  const tAp = q.rimInside + q.rimDirK * clamp(hl, 0, 1);
  const ap = smoothstep(tAp - q.rimFeather, tAp + q.rimFeather, rp) * q.rimAmt;
  const lr = clamp(lum(q.baseColor) / Math.max(lum(q.baseColor), 1e-4), 0, 1.4);
  color = mix(color, q.rimColor.map(x => x * mix(1, lr, 0.35)), clamp(ap, 0, 1));
  return { color, hl, m1, m2, ap, m1Ramp };
}
