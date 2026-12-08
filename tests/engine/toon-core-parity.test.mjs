// 卡通的两路要对得上（Node，不开浏览器）：北冥光追内核的卡通闭包（beiming/sources/core/path/shaders/shader.wgsl 的 toon_camera_face，
// 它的 JS 一份是 beiming/sources/core/chassis/toon.mjs，显卡上逐像素对拍在 beiming/sources/core/chassis/toon.test.mjs）照 WebGL 三渲二
// 的 engine/shade/toon.js 的三档分档与背光侧边缘光写。这里核对 toon.mjs 与 toon.js 还是同一组：
//   · 场景包卡通参数没写时的值等于 toon.js 的 TOON_BASE，羽化下限等于 toonKind 夹的那个数；
//   · toon.mjs 照抄的每一行算式，在 toon.js 现编出来的卡通着色器里原样都在（改了 toon.js 的分档或边缘光，这里先红：内核与 toon.mjs 一起改）；
//   · toon.js 用色调乘底色给暗面色，乘出来与 toon.mjs 照它换算的暗面色相同（底色有 0 分量时也是）；内核没有的几项（受光侧边缘光、下方补光、天空冷光）在 toon.js 里默认关着；
//   · toon.mjs 照式子算出的数：部分被挡（att 在 0 与 1 之间）时 shadowDepth 压低 hl，castShade 按 1 − att 压进暗面。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TOON_BASE, toonKind } from '../../engine/shade/toon.js';
import { TOON_DEFAULTS, toonFace, toonParams } from '../../beiming/sources/core/chassis/toon.mjs';

// 模拟 WebGLRenderer 编译前交给 onBeforeCompile 的对象（同 shade-anchors.test.mjs）
const compile = (mat) => {
  const sh = { vertexShader: THREE.ShaderLib.toon.vertexShader, fragmentShader: THREE.ShaderLib.toon.fragmentShader, uniforms: {}, defines: {} };
  mat.onBeforeCompile(sh, null);
  return sh;
};

test('场景包卡通参数的默认值与 toon.js 的 TOON_BASE 相同，羽化下限与 toonKind 夹的相同', () => {
  for (const k of ['step1', 'feather1', 'step2', 'feather2', 'shadowDepth', 'castShade', 'rimAmt', 'rimPower', 'rimInside', 'rimDirK']) {
    assert.equal(TOON_DEFAULTS[k], TOON_BASE[k], k);
  }
  assert.deepEqual(TOON_DEFAULTS.shade2Tint, TOON_BASE.shade2Tint);
  assert.deepEqual(TOON_DEFAULTS.rimColor, new THREE.Color(TOON_BASE.rimColor).toArray());
  const u = toonKind({ name: 'core-parity-a' }).make({ feather1: 0.001, feather2: 0.001 }).userData.toon;
  assert.equal(u.uFeather1.value, TOON_DEFAULTS.featherMin);
  assert.equal(u.uFeather2.value, TOON_DEFAULTS.featherMin);
});

test('toon.mjs 照抄的分档与背光侧边缘光的算式，在 toon.js 现编的卡通着色器里原样都在', () => {
  const f = compile(toonKind({ name: 'core-parity-b' }).make({})).fragmentShader;
  for (const line of [
    'float hl = 0.5 * dot( N, L ) + 0.5 + en;',
    'float hlS = hl * mix( 1.0 - uShadowDepth, 1.0, att );',
    'float f1 = max( uFeather1, fwidth( hlS ) * 1.2 );',
    'float m1 = clamp( ( uStep1 - hlS ) / f1 + 0.5, 0.0, 1.0 );',
    'm1 = max( m1, uCastShade * ( 1.0 - att ) );',
    'float f2 = max( uFeather2, fwidth( hl ) * 1.2 );',
    'float m2 = clamp( ( uStep2 - hl ) / f2 + 0.5, 0.0, 1.0 );',
    'vec3 col = mix( alb * uLitTint, mix( alb * uShade1Tint, alb * uShade2Tint, m2 ), m1 );',
    'float lr = clamp( toonLum( alb ) / max( toonLum( toonBase ), 1e-4 ), 0.0, 1.4 );',
    'float ndv = clamp( dot( N, V ), 0.0, 1.0 );',
    'float hlv = clamp( 0.5 * dot( N, L ) + 0.5, 0.0, 1.0 );',
    'float rp = pow( 1.0 - ndv, exp2( 3.0 * ( 1.0 - uRimPower ) ) ) + en * 0.8;',
    'float fr = max( 0.012, fwidth( rp ) * 1.2 );',
    'float tAp = uRimInside + uRimDirK * hlv;',
    'float ap = smoothstep( tAp - fr, tAp + fr, rp ) * uRimAmt;',
    'col = mix( col, uRimColor * mix( 1.0, lr, 0.35 ), clamp( ap, 0.0, 1.0 ) );',
  ]) assert.ok(f.includes(line), `toon.js 的卡通着色器里没有了：${line}`);
  assert.equal(TOON_DEFAULTS.rimFeather, 0.012, '边缘光的羽化取 toon.js 的下限（内核没有 fwidth）');
});

test('暗面色：toon.js 的色调乘底色就是 toon.mjs 换算的暗面色（底色有 0 分量时也是）；内核没有的几项在 toon.js 里默认关着；toon.mjs 的分档读数', () => {
  const p = { baseColor: [0.95, 0.55, 0.25], shade1Color: [0.6, 0.3, 0.22], shade2Color: [0.32, 0.14, 0.2] };
  const u = toonKind({ name: 'core-parity-c' }).make({ color: new THREE.Color(...p.baseColor), shade1: new THREE.Color(...p.shade1Color), shade2: new THREE.Color(...p.shade2Color) }).userData.toon;
  for (const [tint, want] of [[u.uShade1Tint.value, p.shade1Color], [u.uShade2Tint.value, p.shade2Color]]) {
    tint.toArray().forEach((t, i) => assert.ok(Math.abs(t * p.baseColor[i] - want[i]) < 1e-6, `${t} × ${p.baseColor[i]} 应是 ${want[i]}`));
  }
  // 底色有 0 分量（纯绿）：toon.js 乘出来的暗面色这个分量是 0，不是直接给的值；toon.mjs（与内核的 toon_record）换算得一样
  const z = { baseColor: [0, 0.6, 0.2], shade1Color: [0.4, 0.2, 0.1], shade2Color: [0.3, 0.1, 0.05] };
  const uz = toonKind({ name: 'core-parity-d' }).make({ color: new THREE.Color(...z.baseColor), shade1: new THREE.Color(...z.shade1Color), shade2: new THREE.Color(...z.shade2Color) }).userData.toon;
  const qz = toonParams(z);
  assert.deepEqual([qz.shade1Color, qz.shade2Color], [[0, 0.2, 0.1], [0, 0.1, 0.05]]);
  for (const [tint, want] of [[uz.uShade1Tint.value, qz.shade1Color], [uz.uShade2Tint.value, qz.shade2Color]]) {
    tint.toArray().forEach((t, i) => assert.ok(Math.abs(t * z.baseColor[i] - want[i]) < 1e-6, `${t} × ${z.baseColor[i]} 应是 ${want[i]}`));
  }
  for (const k of ['rimLitAmt', 'fillAmt', 'skyAmt']) assert.equal(TOON_BASE[k], 0, k);
  // 正对主光：亮面；背对：二档暗面；被挡住：至少 castShade 进暗面；正对视线没有边缘光、掠射有
  const n = [0, 0, 1];
  assert.deepEqual(toonFace(p, n, n, n, 1).color, p.baseColor);
  assert.deepEqual(toonFace(p, n, n, [0, 0, -1], 0).color, p.shade2Color);
  assert.equal(toonFace({ ...p, castShade: 0.5, shadowDepth: 0 }, n, n, n, 0).m1, 0.5);
  assert.equal(toonFace(p, n, n, n, 1).ap, 0);
  assert.equal(toonFace(p, n, [1, 0, 0], n, 1).ap, 1);
  // 部分被挡：N·L = 0.2（hl = 0.6，在 step1 的亮面一侧）；att = 0.5 时 hlS = 0.6 × mix(1 − 0.5, 1, 0.5) = 0.45，进一档暗面；
  // castShade 0.5 时 m1 至少 0.5 × (1 − att)
  const l = [Math.sqrt(1 - 0.04), 0, 0.2];
  const half = { ...p, shadowDepth: 0.5, castShade: 0 };
  assert.deepEqual([toonFace(half, n, n, l, 1).m1, toonFace(half, n, n, l, 0.5).m1], [0, 1]);
  assert.equal(toonFace({ ...half, shadowDepth: 0, castShade: 0.5 }, n, n, l, 0.5).m1, 0.25);
});
