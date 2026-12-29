// 北冥引擎 · 三档卡通材质（三渲二的“光”）：MeshToonMaterial + 着色器补丁（three r170 / r187，两版实渲对拍见 r187-toon-regression.mjs）。
// 三色分档（两道羽化 + fwidth 抗锯齿）、投影量化（投影区压进阴影档）、背光侧 / 受光侧硬边边缘光（可选双色亮芯 + 撕边 rimCore）、
// 下方补光 fill（两档量化）、天空冷光（只进阴影档）；表面层见 surface.js。输出模式 shared.uToonPass：0 彩色，1 视空间法线 + 物体 / 实例 ID。
// 主光 = 第一盏投影平行光，只取方向和投影；颜色全按参数绝对给定（保色板用 NoToneMapping）；噪声是坐标的纯函数，任意帧可单独重渲。
//
//   makeToonShared(init) / setToonShared(S, g)   全场共享 uniform；g = { pass, inkTime, exposure, fillDir, fillGain, skyDir, skyGain, keyDir }
//   tintFrom(base, shade)   阴影色 / 基色（线性空间逐通道比值）→ 乘法色调（实例色物体每个实例各有三档色）；颜色写法同 patch.js 的 colorOf
//   TOON_BASE               中性默认参数：step* / feather*、shadow*、edgeNoise*、rim* / rimLit*、fill*、sky*、inkColor、outlineW…
//   toonKind(spec) → { make(opts), depth(mat), bind(mesh, mat, opts), shared }   一族材质：同一套着色器 + 自己的物体 ID 段
//     spec：name（缓存键 / 报错前缀）、shared、firstId、defaults、featherMin（羽化下限）、bandAA（分档 fwidth 倍数）、
//           skyStepUniform、rimCore、depth（false = 不挂深度材质）、layers（表面层）、
//           pars / glsl / uniforms(o) / vars（本族追加的 uniform 声明、函数、uniform 值、钩子可写变量）、
//           shade = { rimNormal, bands, skyMask, afterSky, flatMask, afterFill, rimScale, rimLitColor, afterRim, final, passPre, passNormal }
//             插在光照合成固定位置的 GLSL，可读 N V L att alb en hl m1 m2 col skyV fillM lr ndv hlv ap rl
//   make(opts)：默认参数里的任意键，另加 uniforms / defines / objectId / outlineVertex；
//     顶点钩子 vertexPars / vertexMainStart / vertexBegin（改 transformed）/ vertexNormal（改 objectNormal）；
//     片元钩子 fragmentPars / fragmentBase（斑块前写固有色）/ fragmentAlbedo（改 diffuseColor、toonInk、toonOverlay）/ fragmentNormal；
//     rest（噪声坐标取 aRest，CPU 形变网格用）/ translucent（彩色通道半透明，ID 通道自动不透明）/ noId（不进 ID 通道）；
//     贴图（不给遮蔽贴图时着色器与 uniform 表逐字节不变）：normalMap（切线空间法线贴图：分档、边缘光、补光、旧法线通道都按扰动后的法线，同 fragmentNormal）/
//       aoMap、ormMap（遮蔽，读 R 通道；ormMap 是遮蔽 / 粗糙 / 金属合图，两个都给用 aoMap）+ aoIntensity（0..1，遮蔽把亮面压进阴影档的力度；0 = 给了贴图也不压）/
//       bentNormalMap（RGBA8：RGB 物体空间弯曲法线 n·0.5+0.5、A 可见度）+ bentSkyTint（0..1，0 = 给了也不起作用）：天空冷光按弯曲法线取朝向、乘可见度，
//         背光侧 / 受光侧边缘光乘相对锥体遮蔽（光锥半角 π/4，开阔面比值为 1）；不给时着色器与 uniform 表逐字节不变；
//         蒙皮、变形目标与 BatchedMesh 的弯曲法线不随形变 / 批内矩阵变换，只按 normalMatrix（与实例矩阵）走，要用就给静止姿态烘的贴图并接受误差，或者不给
//   两套 ID 通道都守这两条约定：旧的 uToonPass = 1 通道由着色器自己处理；engine/look 的 ID 图（ids.js）——
//     noId 的材质 make 时带上 material.userData.noId = true：ids.js 只让用它画的这一个网格（多材质时这一组）不描边、不挡线，
//     和 TOON_NO_ID 一样只管材质自己；bind 不替它改物体 userData 的描边开关（那些会被子物体继承）；
//     translucent 的混合只在 uToonPass 切换时改一次，ids.js 给软遮挡打的混合补丁不会被它冲掉。
//   运行时调参 mat.userData.toon.uXxx.value；有顶点钩子时 bind 挂同样形变的阴影深度材质。
import * as THREE from 'three';
import { inject, programKey, vec3Of, colorOf, patchVertex, quantizeShadow, hasVertexHooks, makeDepthMaterial, bindPatched, counter } from './patch.js';
import { NOISE_GLSL } from './noise.glsl.js';
import { SS_GLSL, LUM_GLSL, glf } from './util.glsl.js';
import { hint, trackReads } from '../core/guard.js';

export function makeToonShared({ fillDir = [0, -1, 0], skyDir = [0, 1, 0], keyDir = [0.3, 0.8, 0.5] } = {}) {
  return {
    uToonPass: { value: 0 },                                         // 0 彩色；1 法线 + ID
    uInkTime: { value: 0 },                                          // 墨线抖动时钟
    uExposure: { value: 1 },                                         // 整体提亮
    uFillDirW: { value: new THREE.Vector3(...fillDir).normalize() }, // 下方补光来自的方向
    uFillGain: { value: 1 },
    uSkyDirW: { value: new THREE.Vector3(...skyDir).normalize() },
    uSkyGain: { value: 1 },
    uKeyDirW: { value: new THREE.Vector3(...keyDir).normalize() },   // 场景里没有平行光时的主光方向
  };
}

export function setToonShared(S, g = {}) {
  if (g.fillDir) S.uFillDirW.value.set(...g.fillDir).normalize();
  if (g.skyDir) S.uSkyDirW.value.set(...g.skyDir).normalize();
  if (g.keyDir) S.uKeyDirW.value.set(...g.keyDir).normalize();
  for (const [k, u] of [['fillGain', 'uFillGain'], ['skyGain', 'uSkyGain'], ['exposure', 'uExposure'], ['inkTime', 'uInkTime'], ['pass', 'uToonPass']])
    if (g[k] !== undefined) S[u].value = g[k];
}

export function tintFrom(base, shade) {
  const b = colorOf(base), s = colorOf(shade);
  return new THREE.Vector3(s.r / Math.max(b.r, 1e-4), s.g / Math.max(b.g, 1e-4), s.b / Math.max(b.b, 1e-4));
}

// 分档在 hl = 0.5·N·L + 0.5 上做：hl > step1 为亮面；hl < step2 为二档暗部
export const TOON_BASE = {
  color: '#ffffff',
  shade1: null, shade2: null,                  // 直接给阴影色（单色物体）；null 时用乘法色调
  shade1Tint: [0.62, 0.64, 0.8], shade2Tint: [0.36, 0.38, 0.58], litTint: [1, 1, 1],
  step1: 0.55, feather1: 0.02,                 // 亮 / 一档（作用于含投影的 hl）
  step2: 0.3, feather2: 0.03,                  // 一档 / 二档（作用于原始 hl）
  shadowDepth: 0.5, castShade: 1,              // 投影压低 hl 的比例；投影区强制进阴影档
  shadowLo: 0.42, shadowHi: 0.58,              // 投影量化窗口（越窄越像色块）
  edgeNoise: 0.03, edgeNoiseScale: 0.06,       // 明暗交界线扰动幅度 / 频率（1/物体单位）
  rimColor: '#ffffff', rimAmt: 1, rimPower: 0.2, rimInside: 0.42, rimDirK: 0.3,
  rimLitColor: '#ffffff', rimLitAmt: 0, rimLitInside: 0.2, rimLitPower: 0.4, rimLitDirK: 0.3,
  rimColor2: null, rimCore: 0.12, rimLitColor2: null, rimLitCore: 0.1,   // rimCore：亮芯色（null = 不画）与宽度
  rimBreak: 0, rimNoiseScale: 0.12,            // rimCore：边缘光内沿撕边幅度 / 频率
  fillColor: '#ffb070', fillAmt: 0, fillStep: 0.45, fillStep2: 0.8, fillW1: 0.45, fillFlat: 0.6,   // 两档阈值作用于 N·(指向补光)
  skyTint: [0.8, 0.88, 1.18], skyAmt: 0, skyStep: 0.3,
  inkColor: '#202020',
  outlineW: 1, instanceId: true,               // 法线长度 = 描边权重；instanceId=false 时整批实例同一个 ID（只画外轮廓）
  side: THREE.FrontSide, fog: true,
  rest: false, translucent: false, noId: false,
  normalMap: null, aoMap: null, ormMap: null, aoIntensity: 0,   // 贴图（网格要有 uv）；遮蔽只压第一道分档（含投影的 hl）
  bentNormalMap: null, bentSkyTint: 0,        // 弯曲法线贴图（物体空间）：天空冷光的朝向与量、边缘光的锥体遮蔽
};

const OWN_VERTEX = rest => ({
  head: 'varying vec3 vToonObj;\nflat varying float vToonInst;\n' + (rest ? 'attribute vec3 aRest;\n' : ''),
  begin: rest ? 'vToonObj = aRest;\n' : 'vToonObj = position + float( gl_InstanceID ) * vec3( 1.618, 2.718, 3.1416 );\n',
  project: 'vToonInst = float( gl_InstanceID );',
});
const LIGHT_ANCHOR = 'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;';
const join = (list, key) => list.map(l => l[key] || '').join('');

const parsGlsl = (k, L) => /* glsl */`
uniform vec3 uLitTint, uShade1Tint, uShade2Tint;
uniform float uStep1, uFeather1, uStep2, uFeather2, uShadowDepth, uCastShade, uShadowLo, uShadowHi;
uniform float uEdgeNoise, uEdgeNoiseScale;
uniform vec3 uRimColor; uniform float uRimAmt, uRimPower, uRimInside, uRimDirK;
uniform vec3 uRimLitColor; uniform float uRimLitAmt, uRimLitDirK, uRimLitInside, uRimLitPower;${k.rimCore ? `
uniform vec3 uRimColor2, uRimLitColor2; uniform float uRimCore, uRimCoreOn, uRimLitCore, uRimLitCoreOn, uRimBreak, uRimNoiseScale;` : ''}
uniform vec3 uFillColor; uniform float uFillAmt, uFillStep, uFillStep2, uFillW1, uFillFlat;
uniform vec3 uSkyTint; uniform float uSkyAmt;${k.skyStepUniform ? ' uniform float uSkyStep;' : ''}
uniform vec3 uInkColor; uniform float uObjectId, uOutlineW, uInstIdOn;
uniform float uToonPass, uInkTime, uExposure, uFillGain, uSkyGain;
uniform vec3 uFillDirW, uSkyDirW, uKeyDirW;
varying vec3 vToonObj;
flat varying float vToonInst;
${join(L, 'pars')}${k.pars || ''}${LUM_GLSL}${NOISE_GLSL}${SS_GLSL}${join(L, 'glsl')}${k.glsl || ''}`;

// 遮蔽贴图：只在给了 aoMap / ormMap 的材质里注入（不给时着色器与 uniform 表逐字节不变）；ambientOcclusion 由 three 的 aomap_fragment 声明
const AO_PARS = '#ifdef USE_AOMAP\nuniform float uAoShadeBias;\n#endif\n';
const AO_SHADE = '  #ifdef USE_AOMAP\n    hlS *= mix( 1.0, ambientOcclusion, uAoShadeBias );\n  #endif\n';

// 弯曲法线贴图：只在给了 bentNormalMap 的材质里注入。贴图是物体空间，顶点把「物体法线 → 视空间」的矩阵三列传下来
// （实例化时右乘实例矩阵的逆转置）；toonBentCone 是锥体遮蔽（可见锥 cos α = sqrt(1 − 遮蔽)，两球冠交的平滑阶跃近似），光锥半角 π/4
const BENT_PARS = `uniform sampler2D uBentNormalMap;
uniform float uBentSkyTint;
varying vec2 vToonBentUv;
varying vec3 vToonBentX, vToonBentY, vToonBentZ;
float toonBentCone( vec3 r, vec3 axis, float vis ) {
  float cv = acos( sqrt( clamp( 1.0 - vis, 0.0, 1.0 ) ) );
  float cs = 0.7853981633974483;
  float b = acos( clamp( dot( r, axis ), - 1.0, 1.0 ) );
  float d = abs( cv - cs );
  float x = 1.0 - clamp( ( b - d ) / max( cv + cs - d, 1e-4 ), 0.0, 1.0 );
  return x * x * ( 3.0 - 2.0 * x ) * ( 1.0 - cos( min( cv, cs ) ) ) / ( 1.0 - cos( cs ) );
}
`;
const BENT_SHADE = `  vec4 toonBentTex = texture2D( uBentNormalMap, vToonBentUv );
  vec3 toonBentO = toonBentTex.xyz * 2.0 - 1.0;
  float toonBentLen = length( toonBentO );
  vec3 toonBentN = N;
  float toonBentVis = 1.0;
  if ( toonBentLen > 0.25 ) {
    toonBentN = normalize( mat3( vToonBentX, vToonBentY, vToonBentZ ) * ( toonBentO / toonBentLen ) );
    if ( dot( toonBentN, nonPerturbedNormal ) < 0.0 ) toonBentN = - toonBentN;
    toonBentVis = toonBentTex.a;
  }
  vec3 toonBentR = reflect( - V, N );
  float toonBentSpec = mix( 1.0, clamp( toonBentCone( toonBentR, toonBentN, toonBentVis ) / max( toonBentCone( toonBentR, N, 1.0 ), 1e-4 ), 0.0, 1.0 ), uBentSkyTint );
`;
const BENT_SKY = '  sk = dot( normalize( mix( N, toonBentN, uBentSkyTint ) ), skyV );\n';
const BENT_SKY_M = '  skyM *= mix( 1.0, toonBentVis, uBentSkyTint );\n';
const BENT_RIM = C => '  ap *= toonBentSpec; rl *= toonBentSpec;' + (C ? ' ap2 *= toonBentSpec; rl2 *= toonBentSpec;' : '') + '\n';
const BENT_HEAD = 'varying vec2 vToonBentUv;\nvarying vec3 vToonBentX, vToonBentY, vToonBentZ;\n';
const BENT_PROJECT = `
vToonBentUv = uv;
mat3 toonBentM = normalMatrix;
#ifdef USE_INSTANCING
  mat3 toonBentI = mat3( instanceMatrix );
  toonBentM = toonBentM * toonBentI * mat3( 1.0 / dot( toonBentI[ 0 ], toonBentI[ 0 ] ), 0.0, 0.0, 0.0, 1.0 / dot( toonBentI[ 1 ], toonBentI[ 1 ] ), 0.0, 0.0, 0.0, 1.0 / dot( toonBentI[ 2 ], toonBentI[ 2 ] ) );
#endif
vToonBentX = toonBentM[ 0 ]; vToonBentY = toonBentM[ 1 ]; vToonBentZ = toonBentM[ 2 ];`;

// 卡通光照合成（替换 meshtoon 里 outgoingLight 那一行）；ao = 带遮蔽压暗的那一版，bent = 带弯曲法线的那一版
const shadeGlsl = (k, s, ao, bent) => {
  const NR = s.rimNormal ? 'NR' : 'N', C = k.rimCore, aa = glf(k.bandAA), sky = k.skyStepUniform ? 'uSkyStep' : '0.3';
  const rb = C ? 'rimBase' : '1.0 - ndv', rn = C ? ' + rn' : '';
  return /* glsl */`
vec3 outgoingLight;
{
  vec3 N = normal;${s.rimNormal ? `
  vec3 NR = ${s.rimNormal};` : ''}
  vec3 V = geometryViewDir;
${bent ? BENT_SHADE : ''}  vec3 L;
  #if NUM_DIR_LIGHTS > 0
    L = directionalLights[ 0 ].direction;
  #else
    L = normalize( ( viewMatrix * vec4( uKeyDirW, 0.0 ) ).xyz );
  #endif
  float att = 1.0;
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    DirectionalLightShadow toonKs = directionalLightShadows[ 0 ];
    att = receiveShadow ? getShadow( directionalShadowMap[ 0 ], toonKs.shadowMapSize, toonKs.shadowIntensity, toonKs.shadowBias, toonKs.shadowRadius, vDirectionalShadowCoord[ 0 ] ) : 1.0;
  #endif
  vec3 alb = diffuseColor.rgb;
  float en = toonNoise( vToonObj * uEdgeNoiseScale + 101.0 ) * uEdgeNoise;
  // 三色分档（半兰伯特 + 两道羽化；羽化取 max(给定值, ${aa} 像素)）
  float hl = 0.5 * dot( N, L ) + 0.5 + en;
  float hlS = hl * mix( 1.0 - uShadowDepth, 1.0, att );
${ao ? AO_SHADE : ''}  float f1 = max( uFeather1, fwidth( hlS ) * ${aa} );
  float m1 = clamp( ( uStep1 - hlS ) / f1 + 0.5, 0.0, 1.0 );
  m1 = max( m1, uCastShade * ( 1.0 - att ) );
  float f2 = max( uFeather2, fwidth( hl ) * ${aa} );
  float m2 = clamp( ( uStep2 - hl ) / f2 + 0.5, 0.0, 1.0 );
  ${s.bands || ''}
  vec3 col = mix( alb * uLitTint, mix( alb * uShade1Tint, alb * uShade2Tint, m2 ), m1 );
  // 天空冷光：只进阴影档里朝天的面
  vec3 skyV = normalize( ( viewMatrix * vec4( uSkyDirW, 0.0 ) ).xyz );
  float sk = dot( N, skyV );
${bent ? BENT_SKY : ''}  float fsk = max( 0.02, fwidth( sk ) );
  float skyM = smoothstep( ${sky} - fsk, ${sky} + fsk, sk + en ) * m1 * uSkyAmt * uSkyGain;
${bent ? BENT_SKY_M : ''}  col = mix( col, alb * uSkyTint, clamp( skyM, 0.0, 1.0 )${s.skyMask || ''} );
  ${s.afterSky || ''}
  // 下方补光：自下而上，两档量化
  vec3 fillV = normalize( ( viewMatrix * vec4( uFillDirW, 0.0 ) ).xyz );
  float fillN = dot( N, fillV ) + en * 0.6;
  float fillF = max( 0.015, fwidth( fillN ) * 1.2 );
  float fillM = uFillW1 * smoothstep( uFillStep - fillF, uFillStep + fillF, fillN ) + ( 1.0 - uFillW1 ) * smoothstep( uFillStep2 - fillF, uFillStep2 + fillF, fillN );
  fillM *= uFillAmt * uFillGain;
  float lr = clamp( toonLum( alb ) / max( toonLum( toonBase ), 1e-4 ), 0.0, 1.4 );
  vec3 warm = mix( alb * uFillColor * 2.4, uFillColor * mix( 1.0, lr, 0.55 ), uFillFlat${s.flatMask || ''} );
  col = mix( col, warm, clamp( fillM, 0.0, 1.0 ) );
  ${s.afterFill || ''}
  // 边缘光：Ap（背光侧，hlv 越小越亮）+ 受光侧；都是硬边，内沿加噪声像笔触
  float ndv = clamp( dot( ${NR}, V ), 0.0, 1.0 );
  float hlv = clamp( 0.5 * dot( ${NR}, L ) + 0.5, 0.0, 1.0 );${C ? `
  float rn = uRimBreak > 0.0 ? toonNoise( vToonObj * uRimNoiseScale + 211.0 ) * uRimBreak : 0.0;
  float rimBase = 1.0 - ndv;` : ''}
  float rp = pow( ${rb}, exp2( 3.0 * ( 1.0 - uRimPower ) ) ) + en * 0.8${rn};
  float fr = max( 0.012, fwidth( rp ) * 1.2 );
  float tAp = uRimInside + uRimDirK * hlv;
  float ap = smoothstep( tAp - fr, tAp + fr, rp ) * uRimAmt${s.rimScale || ''};${C ? `
  float ap2 = smoothstep( tAp + uRimCore - fr, tAp + uRimCore + fr, rp - rn * 0.6 ) * uRimAmt * uRimCoreOn;` : ''}
  float rq = pow( ${rb}, exp2( 3.0 * ( 1.0 - uRimLitPower ) ) ) + en * 0.8${rn};
  float fq = max( 0.012, fwidth( rq ) * 1.2 );
  float tLit = uRimLitInside + uRimLitDirK * ( 1.0 - hlv );
  float rl = smoothstep( tLit - fq, tLit + fq, rq ) * uRimLitAmt * att${s.rimScale || ''};${C ? `
  float rl2 = smoothstep( tLit + uRimLitCore - fq, tLit + uRimLitCore + fq, rq - rn * 0.6 ) * uRimLitAmt * att * uRimLitCoreOn;` : ''}
${bent ? BENT_RIM(C) : ''}  col = mix( col, uRimColor * mix( 1.0, lr, 0.35 ), clamp( ap, 0.0, 1.0 ) );${C ? `
  col = mix( col, uRimColor2, clamp( ap2, 0.0, 1.0 ) );` : ''}
  col = mix( col, ${s.rimLitColor || 'uRimLitColor'}, clamp( rl, 0.0, 1.0 ) );${C ? `
  col = mix( col, uRimLitColor2, clamp( rl2, 0.0, 1.0 ) );` : ''}
  ${s.afterRim || ''}
  col = mix( col, uInkColor, clamp( toonInk, 0.0, 1.0 ) );
  col = mix( col, toonOverlay.rgb, clamp( toonOverlay.a, 0.0, 1.0 ) );
  ${s.final || ''}
  outgoingLight = col * uExposure + totalEmissiveRadiance;
}
`;
};

const passGlsl = s => /* glsl */`
#ifdef TOON_NO_ID
if ( uToonPass > 0.5 ) discard;          // 不进法线 / ID 通道
#endif
if ( uToonPass > 0.5 ) {
  float toonId = fract( uObjectId * 0.7548776662 + vToonInst * uInstIdOn * 0.5698402910 + 0.137 );${s.passPre ? `
  ${s.passPre}` : ''}
  gl_FragColor = vec4( ${s.passNormal || 'normal'} * uOutlineW * 0.5 + 0.5, toonId );
}
`;

export function toonKind(spec = {}) {
  const k = { name: 'toon', firstId: 1, featherMin: 0.015, bandAA: 1.2, layers: [], shade: {}, depth: true, ...spec };
  const L = k.layers, who = k.name;
  const shared = k.shared || makeToonShared();
  const next = counter(k.firstId);
  const defaults = Object.assign({}, TOON_BASE, ...L.map(l => l.defaults || {}), k.defaults || {});
  const PARS = parsGlsl(k, L), PASS = passGlsl(k.shade);
  // 反照率阶段：钩子可写变量 → fragmentBase → toonBase → 表面层 → fragmentAlbedo → 后置表面层
  const albedo = o => /* glsl */`
float toonInk = 0.0;            // 钩子可写：0..1，往墨线色混（光照之后）
vec4 toonOverlay = vec4( 0.0 ); // 钩子可写：不受光照的覆盖色（rgb, 量）
${k.vars || ''}${join(L, 'vars')}${o.fragmentBase || ''}
vec3 toonBase = diffuseColor.rgb;
${join(L, 'surface')}${o.fragmentAlbedo || ''}${join(L, 'post')}`;
  // 本族自己的着色器文字也进缓存键：两族重名（不写 name 都叫 toon）时，后一族不会拿到前一族的花纹
  const OWN = [PARS, PASS, shadeGlsl(k, k.shade), albedo({})].join('§');

  function make(opts = {}) {
    const params = { ...defaults, ...opts }, { obj: o, unread } = trackReads(params);
    const t1 = o.shade1 ? tintFrom(o.color, o.shade1) : vec3Of(o.shade1Tint);
    const t2 = o.shade2 ? tintFrom(o.color, o.shade2) : vec3Of(o.shade2Tint);
    const mat = new THREE.MeshToonMaterial({ color: colorOf(o.color), side: o.side, fog: o.fog,
      transparent: !!(o.transparent || o.translucent), opacity: o.opacity ?? 1, map: o.map || null,
      normalMap: o.normalMap || null, aoMap: o.aoMap || o.ormMap || null,
      depthWrite: o.depthWrite ?? true, vertexColors: !!o.vertexColors });
    const ao = !!mat.aoMap, bent = !!o.bentNormalMap;
    const u = {
      uLitTint: { value: vec3Of(o.litTint) }, uShade1Tint: { value: t1 }, uShade2Tint: { value: t2 },
      uStep1: { value: o.step1 }, uFeather1: { value: Math.max(k.featherMin, o.feather1) }, uStep2: { value: o.step2 }, uFeather2: { value: Math.max(k.featherMin, o.feather2) },
      uShadowDepth: { value: o.shadowDepth }, uCastShade: { value: o.castShade }, uShadowLo: { value: o.shadowLo }, uShadowHi: { value: o.shadowHi },
      uEdgeNoise: { value: o.edgeNoise }, uEdgeNoiseScale: { value: o.edgeNoiseScale },
      uRimColor: { value: colorOf(o.rimColor) }, uRimAmt: { value: o.rimAmt }, uRimPower: { value: o.rimPower }, uRimInside: { value: o.rimInside }, uRimDirK: { value: o.rimDirK },
      uRimLitColor: { value: colorOf(o.rimLitColor) }, uRimLitAmt: { value: o.rimLitAmt }, uRimLitDirK: { value: o.rimLitDirK }, uRimLitInside: { value: o.rimLitInside }, uRimLitPower: { value: o.rimLitPower },
      ...(k.rimCore ? {
        uRimColor2: { value: colorOf(o.rimColor2 || o.rimColor) }, uRimCoreOn: { value: o.rimColor2 ? 1 : 0 }, uRimCore: { value: o.rimCore },
        uRimLitColor2: { value: colorOf(o.rimLitColor2 || o.rimLitColor) }, uRimLitCoreOn: { value: o.rimLitColor2 ? 1 : 0 }, uRimLitCore: { value: o.rimLitCore },
        uRimBreak: { value: o.rimBreak }, uRimNoiseScale: { value: o.rimNoiseScale },
      } : {}),
      uFillColor: { value: colorOf(o.fillColor) }, uFillAmt: { value: o.fillAmt }, uFillStep: { value: o.fillStep }, uFillStep2: { value: o.fillStep2 }, uFillW1: { value: o.fillW1 }, uFillFlat: { value: o.fillFlat },
      uSkyTint: { value: vec3Of(o.skyTint) }, uSkyAmt: { value: o.skyAmt }, ...(k.skyStepUniform ? { uSkyStep: { value: o.skyStep } } : {}),
      uInkColor: { value: colorOf(o.inkColor) }, uObjectId: { value: o.objectId ?? next() },
      uOutlineW: { value: o.outlineW }, uInstIdOn: { value: o.instanceId ? 1 : 0 },
      ...(ao ? { uAoShadeBias: { value: o.aoIntensity } } : {}),
      ...(bent ? { uBentNormalMap: { value: o.bentNormalMap }, uBentSkyTint: { value: o.bentSkyTint } } : {}),
      ...Object.assign({}, ...L.map(l => l.uniforms ? l.uniforms(o) : {})),
      ...(k.uniforms ? k.uniforms(o) : {}),
      ...shared, ...(o.uniforms || {}),
    };
    const defines = { ...(o.defines || {}), ...(o.noId ? { TOON_NO_ID: 1 } : {}) };
    const key = programKey(k.name, [OWN, o.rest, o.vertexPars, o.vertexMainStart, o.vertexBegin, o.vertexNormal, o.fragmentPars, o.fragmentBase, o.fragmentAlbedo, o.fragmentNormal, JSON.stringify(defines), ...(ao ? ['ao'] : []), ...(bent ? ['bent'] : [])]);
    mat.onBeforeCompile = sh => {
      Object.assign(sh.uniforms, u);
      Object.assign(sh.defines || (sh.defines = {}), defines);
      const own = OWN_VERTEX(o.rest);
      sh.vertexShader = patchVertex(sh.vertexShader, o, bent ? { ...own, head: own.head + BENT_HEAD, project: own.project + BENT_PROJECT } : own, who);
      // 片元：参数 → 量化投影 → 反照率（斑块 + 钩子）→ 法线钩子 → 卡通合成 → 输出模式
      let f = sh.fragmentShader;
      // 遮蔽与弯曲法线的声明排在最前：PARS 以材质族的 glsl 钩子结尾，钩子不一定以换行收尾，预处理指令接在它后面会连成一行
      f = inject(f, '#include <common>', (ao ? AO_PARS : '') + (bent ? BENT_PARS : '') + PARS + (o.fragmentPars || ''), 'after', who);
      f = quantizeShadow(f, 'uShadowLo', 'uShadowHi', who);
      f = inject(f, '#include <color_fragment>', albedo(o), 'after', who);
      f = inject(f, '#include <normal_fragment_maps>', o.fragmentNormal || '', 'after', who);
      f = inject(f, LIGHT_ANCHOR, shadeGlsl(k, k.shade, ao, bent), 'replace', who);
      f = inject(f, '#include <dithering_fragment>', PASS, 'after', who);
      sh.fragmentShader = f;
    };
    mat.customProgramCacheKey = () => key;
    mat.userData.toon = u;
    mat.userData.toonOpts = params;
    const idle = unread(Object.keys(opts)).filter(n => !(n in defaults) && n !== 'outlineVertex' && n !== 'tsl');   // outlineVertex 在 bind 里才读；tsl 归离屏版：同一份参数两版共用时会带着
    if (idle.length) hint(`卡通材质（${who}）不认识这几个参数，写了不起作用：${idle.join('、')}（能写的见 engine/shade/toon.js 的 TOON_BASE）`);
    if (o.noId) mat.userData.noId = true;   // engine/look 的 ID 图按材质跳过（只管用它画的网格，不传给子物体）
    if (o.translucent) {
      // 彩色通道：正常混合、不写深度；法线 / ID 通道：不混合、写深度（在渲染前按 uToonPass 切换）
      // 只在通道变了的时候改：同一通道里别人临时改的混合（ids.js 的软遮挡补丁）不被冲掉
      mat.forceSinglePass = true;   // 双面透明默认会画两遍并强制重编，这里不需要
      mat.depthWrite = false;
      let lastPass = false;         // 建材质时就是彩色通道的状态
      mat.onBeforeRender = () => {
        const idPass = shared.uToonPass.value > 0.5;
        if (idPass === lastPass) return;
        lastPass = idPass;
        mat.blending = idPass ? THREE.NoBlending : THREE.NormalBlending;
        mat.depthWrite = idPass;
      };
    }
    return mat;
  }

  // 阴影深度材质：带同样的顶点形变（弯曲、摆动），否则投影和形体对不上
  function depth(mat) {
    const o = mat.userData.toonOpts || {};
    return makeDepthMaterial({ hooks: o, uniforms: mat.userData.toon, defines: o.defines || {}, key: k.name + '-depth',
      side: o.side === THREE.DoubleSide ? THREE.DoubleSide : THREE.FrontSide, who });
  }

  // 挂材质 + 投影深度材质 + 描边标记（perInstance 不给时：实例化网格且材质开了实例 ID）
  // noId 的材质不在这里改 userData：engine/look 的 ID 图按材质上的 userData.noId 跳过这一个网格；
  // userData 的描边 / 挡线开关会被子物体继承，借用它们会把 noId 带到挂在下面的普通网格上
  function bind(mesh, mat, { castShadow = true, receiveShadow = true, outline = true, perInstance } = {}) {
    const o = mat.userData.toonOpts || {}, u = mat.userData.toon;
    bindPatched(mesh, mat, { castShadow, receiveShadow, outline,
      depth: k.depth !== false && hasVertexHooks(o) ? () => depth(mat) : null,
      id: u.uObjectId.value, weight: u.uOutlineW.value,
      perInstance: perInstance ?? (!!mesh.isInstancedMesh && u.uInstIdOn.value > 0.5) });
    if (o.outlineVertex) mesh.userData.outlineVertex = o.outlineVertex;
    return mesh;
  }

  return { make, depth, bind, shared };
}
