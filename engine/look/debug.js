// 北冥引擎 · 后期调试视图：把一张中间缓冲画到屏幕 / 目标上看。
//
//   DEBUG_VIEWS            可选的视图名
//   createDebugView(fx) → {
//     render(mode, buffers, camera, target)
//       mode     'id'（ID 按色相）| 'depth'（对数深度）| 'edge'（强度/半线宽/深度差）| 'line'（墨线，白底黑线）
//                | 'bloom'（×4 提亮）| 'paper' | 'kuwahara' | 'scene'（线性 HDR 原样）；其它 = buffers.kuwahara
//                几何诊断（只读几何缓冲，只由几何和相机决定；只画实心表面，透明底板、雾片、光晕、点线不算，没有几何处画统一的深灰底）：
//                'zebra'（斑马纹反射线，看曲面连续性）| 'clay'（暖灰黏土 + 三点光，看大形）| 'ao'（屏幕空间接触遮蔽）
//                | 'curvature'（平均曲率：蓝凹 / 灰平 / 红凸）
//       buffers  { id, depth, edge, line, bloom, paper, kuwahara, scene }：各视图对应的纹理；
//                diag：() → { normal, position, depth }（engine/look/diag-gbuf.js 的结果），只有四个几何诊断视图会调用它
//     dispose()
//   }

const DEBUG_FS = /* glsl */`
#include <packing>
uniform sampler2D tA; uniform int uMode; uniform float uNear, uFar, uScale;
varying vec2 vUv;
vec3 hue(float x){ return clamp(abs(fract(x + vec3(0., 2., 1.) / 3.) * 6. - 3.) - 1., 0., 1.); }
void main(){
  vec4 a = texture2D(tA, vUv);
  vec3 c = a.rgb;
  if (uMode == 1) { float id = a.x + a.y * 2048.; c = id < .5 ? vec3(0.) : hue(fract(id * .61803)) * (.5 + .5 * a.w); }     // id
  else if (uMode == 2) { float z = -perspectiveDepthToViewZ(a.x, uNear, uFar); c = vec3(1. - clamp(log(z) / log(uFar), 0., 1.)); }  // 深度
  else if (uMode == 3) { c = vec3(a.x, a.y / 6., a.z); }          // 边缘：强度 / 半线宽 / 深度差
  else if (uMode == 4) { c = vec3(1. - a.r); }                    // 线
  else if (uMode == 5) { c = a.rgb * uScale; }                     // bloom / 线性图
  else if (uMode == 6) { c = a.rrr; }                              // 纸纹
  gl_FragColor = vec4(c, 1.);
}`;

// 几何诊断视图：法线 / 视空间位置来自几何缓冲；求导数用的位置由 Float 深度纹理重建（半浮点的位置附件精度不够求导）。
// 屏幕空间的东西只用 gl_FragCoord（整帧坐标）和屏幕导数，不依赖分块内坐标；不带时间、不带随机。
const DIAG_FS = /* glsl */`
uniform sampler2D tN, tP, tD; uniform int uMode; uniform mat4 uProj, uProjInv;
varying vec2 vUv;
const vec3 BG = vec3(.12);
vec3 safeN(vec3 n){ float l = length(n); return l > 1e-6 ? n / l : vec3(0., 0., 1.); }
vec3 viewPos(vec2 uv){ vec4 p = uProjInv * vec4(uv * 2. - 1., texture2D(tD, uv).x * 2. - 1., 1.); return p.xyz / p.w; }
// Oren–Nayar 漫反射（粗糙度 r，弧度意义上的 σ）
float orenNayar(vec3 n, vec3 l, vec3 v, float r){
  float nl = dot(n, l), nv = max(dot(n, v), 1e-4);
  if (nl <= 0.) return 0.;
  float s2 = r * r, A = 1. - .5 * s2 / (s2 + .33), B = .45 * s2 / (s2 + .09);
  vec3 lt = l - n * nl, vt = v - n * nv;
  float g = dot(lt, vt) / max(sqrt(dot(lt, lt) * dot(vt, vt)), 1e-6);
  float lo = min(nl, nv), hi = max(nl, nv);
  return nl * (A + B * max(0., g) * sqrt(max(0., 1. - lo * lo)) * sqrt(max(0., 1. - hi * hi)) / hi);
}
vec3 clay(vec3 N, vec3 V){
  const vec3 KEY = vec3(-.5735, .6554, .4916), FILL = vec3(.8396, .0600, .5397), RIM = vec3(.2475, .4454, -.8603);   // 视空间：左上前主光、右侧补光、后上轮廓光
  float d = orenNayar(N, KEY, V, .78) + .35 * orenNayar(N, FILL, V, .78) + .6 * orenNayar(N, RIM, V, .78);
  vec3 c = vec3(.70, .66, .60) * (.08 + d) + .25 * pow(1. - clamp(dot(N, V), 0., 1.), 4.);
  return pow(c, vec3(1. / 2.2));
}
float zebra(vec3 N, vec3 P){
  vec3 R = reflect(normalize(P), N);
  float s = asin(clamp(R.y, -1., 1.)) * (8. / 3.14159265);   // 反射向量的仰角，180° 内 8 条
  float w = fwidth(s), t = abs(fract(s) - .5);
  return mix(smoothstep(.25 - .5 * w, .25 + .5 * w, t), .5, smoothstep(.25, .6, w));   // 条纹密到一像素放不下就渐变成中灰
}
float ao(vec3 N, vec3 P){
  ivec2 q = ivec2(gl_FragCoord.xy) & 3;   // 整帧坐标上 4×4 的固定旋转图案
  float a = fract(float(q.x + 4 * q.y) * .6180340) * 6.2831853;
  vec3 rv = vec3(cos(a), sin(a), 0.), T = rv - N * dot(rv, N);
  T = dot(T, T) > 1e-6 ? normalize(T) : normalize(cross(N, vec3(0., 1., 0.)) + vec3(1e-3, 0., 0.));
  vec3 Bt = cross(N, T);
  float r = .08 * -P.z, bias = .03 * r, occ = 0.;   // 采样半径取视距的 8%（视空间单位）
  for (int i = 0; i < 16; i++) {
    float fi = float(i), ct = 1. - .7 * (fi + .5) / 16., st = sqrt(1. - ct * ct), ph = fi * 2.3999632, sc = mix(.15, 1., (fi + 1.) * (fi + 1.) / 256.);
    vec3 S = P + (T * cos(ph) * st + Bt * sin(ph) * st + N * ct) * r * sc;
    vec4 c = uProj * vec4(S, 1.); vec2 uv = c.xy / c.w * .5 + .5;
    if (any(lessThan(uv, vec2(0.))) || any(greaterThan(uv, vec2(1.))) || texture2D(tN, uv).w < .5) continue;
    float z = texture2D(tP, uv).z;
    occ += step(S.z + bias, z) * smoothstep(0., 1., r / max(abs(P.z - z), 1e-6));
  }
  float v = 1. - occ / 16.;
  return v * v;   // 对比加强：缝隙和接触处更暗
}
vec3 curvature(vec3 N, vec3 P){
  vec3 dPx = dFdx(P), dPy = dFdy(P), dNx = dFdx(N), dNy = dFdy(N);
  float px2 = dot(dPx, dPx), py2 = dot(dPy, dPy), lim = .05 * -P.z, k = 0., m = 0.;
  lim *= lim;   // 相邻像素的位置跳得比视距 5% 还远 = 跨了物体的边，不算
  if (px2 > 1e-14 && px2 < lim) { k += dot(dNx, dPx) / px2; m += 1.; }
  if (py2 > 1e-14 && py2 < lim) { k += dot(dNy, dPy) / py2; m += 1.; }
  float c = clamp((m > 0. ? k / m : 0.) * -P.z * .15, -1., 1.);   // 乘视距：同一个形体远近一样红
  return c > 0. ? mix(vec3(.5), vec3(.9, .2, .15), c) : mix(vec3(.5), vec3(.15, .3, .9), -c);
}
void main(){
  vec4 n4 = texture2D(tN, vUv);
  vec3 N = safeN(n4.xyz), P = viewPos(vUv), c;
  if (uMode == 10) c = vec3(zebra(N, P));   // 导数在分支外的统一控制流里算（zebra / curvature 内部）
  else if (uMode == 11) c = clay(N, normalize(-P));
  else if (uMode == 12) c = vec3(ao(N, P));
  else c = curvature(N, P);
  gl_FragColor = vec4(n4.w < .5 ? BG : c, 1.);
}`;

// 7–9 预留给贴图密度、接触、开销三个视图
const MODES = { id: 1, depth: 2, edge: 3, line: 4, bloom: 5, paper: 6, kuwahara: 0, scene: 5, zebra: 10, clay: 11, ao: 12, curvature: 13 };
export const DEBUG_VIEWS = Object.keys(MODES);

export function createDebugView(fx) {
  const mat = fx.material(DEBUG_FS, { tA: { value: null }, uMode: { value: 0 }, uNear: { value: .1 }, uFar: { value: 100 }, uScale: { value: 1 } });
  let diagMat = null;   // 几何诊断视图的材质：第一次用到才建，旧视图走原来的材质与着色器，一点不变
  function render(mode, buffers, camera, target) {
    if (Object.hasOwn(MODES, mode) && MODES[mode] >= 10) {
      diagMat ??= fx.material(DIAG_FS, { tN: { value: null }, tP: { value: null }, tD: { value: null }, uMode: { value: 10 }, uProj: { value: null }, uProjInv: { value: null } });
      const g = buffers.diag(), u = diagMat.uniforms;
      u.tN.value = g.normal; u.tP.value = g.position; u.tD.value = g.depth; u.uMode.value = MODES[mode];
      u.uProj.value = camera.projectionMatrix; u.uProjInv.value = camera.projectionMatrixInverse;
      fx.draw(diagMat, target); return;
    }
    const d = mat.uniforms; d.uNear.value = camera.near; d.uFar.value = camera.far;
    const known = Object.hasOwn(MODES, mode);
    d.tA.value = known ? buffers[mode] : buffers.kuwahara; d.uMode.value = known ? MODES[mode] : 0;
    d.uScale.value = mode === 'bloom' ? 4 : 1;
    fx.draw(mat, target);
  }
  return { render, dispose() { mat.dispose(); diagMat?.dispose(); } };
}
