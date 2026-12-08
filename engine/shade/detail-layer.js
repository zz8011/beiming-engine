// 北冥引擎 · 近处地面细节：将图集未表现的明暗与高度叠在卡通材质上。
//   detailLayer({ keep }?) → 带参数默认值、uniform 和反照率片段的表面层。细节图为线性 RGBA
//       字节数据，R 为亮度，G 为高度（0.5 居中），B、A 不用。开启 generateMipmaps，缩小用
//       LinearMipmapLinearFilter，wrapS 与 wrapT 都用 MirroredRepeatWrapping。
//       keep 为真时按 vMapUv 读取图集保护图，R 越白越保持原样。材质有 map 时才启用保护。
//       铺贴取 vToonObj 的 x、−z，地面网格按 1:1 缩放；实例偏移使各实例的细节错开。
//   detailNormalHooks() → { fragmentNormal }，只能与本层同用；已有法线钩子时由调用方拼接。
//   detailField(rgba, size, { height }?) → 打包后的 RGBA 字节图，可选单通道字节高度图。
//   detailCoarseLod({ size, tileMetres, texelMetres }) → 图集原始纹素对应的细节图缩小级。
//   detailMix({ fine, coarse, facingUp, viewDistance, keep, amount, fadeStart, fadeEnd })
//       → { weight, factor }，按朝向、视距与保护量计算细节权重及明暗乘子。
import { clamp, lerp, ss } from '../core/math.js';

// 朝上、近处且未受保护的片元用原亮度与图集级亮度之比（限于 0.65~1.35）调节固有色。
// 屏幕导数在一致控制流中计算，只有法线的最终赋值由权重决定。
const DETAIL_BUMP = `vec3 toonDetailBump( vec3 p, vec3 n, vec2 dh, float face ) {
  vec3 sx = dFdx( p ), sy = dFdy( p );
  vec3 r1 = cross( sy, n ), r2 = cross( n, sx );
  float det = dot( sx, r1 ) * face;
  vec3 g = sign( det ) * ( dh.x * r1 + dh.y * r2 ) / max( abs( det ), 1e-12 );
  g *= min( 1.0, uDetailSlopeCap / max( length( g ), 1e-6 ) );
  return normalize( n - g );
}
`;
const detailPars = keep => `
uniform sampler2D uDetailMap;${keep ? '\nuniform sampler2D uDetailKeep;' : ''}
uniform float uDetailAmount, uDetailMetres, uDetailCoarseLod, uDetailFadeStart, uDetailFadeEnd, uDetailDepth, uDetailBumpScale, uDetailSlopeCap;
`;
const DETAIL_VARS = `float toonDetailW = 0.0;
float toonDetailH = 0.0;
`;
const detailSurface = keep => `{
  vec2 toonDetailUv = vec2( vToonObj.x, - vToonObj.z ) / uDetailMetres;
  vec3 toonDetailFn = normalize( cross( dFdx( vViewPosition ), dFdy( vViewPosition ) ) );
  float toonDetailUp = dot( toonDetailFn, normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz ) );
  toonDetailW = uDetailAmount * smoothstep( 0.92, 0.99, toonDetailUp ) * ( 1.0 - smoothstep( uDetailFadeStart, uDetailFadeEnd, length( vViewPosition ) ) );${keep ? `
  #ifdef USE_MAP
    toonDetailW *= 1.0 - smoothstep( 0.35, 0.82, texture2D( uDetailKeep, vMapUv ).r );
  #endif` : ''}
  vec4 toonDetailF = texture2D( uDetailMap, toonDetailUv );
  float toonDetailC = textureLod( uDetailMap, toonDetailUv, uDetailCoarseLod ).r;
  float toonDetailK = clamp( ( toonDetailF.r + 0.015 ) / ( toonDetailC + 0.015 ), 0.65, 1.35 );
  diffuseColor.rgb *= mix( 1.0, toonDetailK, toonDetailW );
  toonDetailH = ( toonDetailF.g - 0.5 ) * uDetailDepth * toonDetailW * uDetailBumpScale;
}
`;
const DETAIL_NORMAL = `{
  vec2 toonDetailDh = vec2( dFdx( toonDetailH ), dFdy( toonDetailH ) );
  vec3 toonDetailN0 = normalize( mix( normal, nonPerturbedNormal, clamp( toonDetailW * uDetailBumpScale, 0.0, 1.0 ) ) );
  vec3 toonDetailN = toonDetailBump( - vViewPosition, toonDetailN0, toonDetailDh, faceDirection );
  if ( toonDetailW > 0.0 ) normal = normalize( mix( normal, toonDetailN, toonDetailW ) );
}
`;

export function detailLayer({ keep = false } = {}) {
  return {
    defaults: {
      detailMap: null, detailKeepMap: null, detailAmount: 0, detailMetres: 1, detailTexelMetres: 0,
      detailFadeStart: 4, detailFadeEnd: 10, detailDepth: 0.002, detailBumpScale: 1, detailSlopeCap: 10,
    },
    pars: detailPars(keep),
    glsl: DETAIL_BUMP,
    uniforms: o => ({
      uDetailMap: { value: o.detailMap },
      ...(keep ? { uDetailKeep: { value: o.detailKeepMap } } : {}),
      uDetailAmount: { value: o.detailAmount },
      uDetailMetres: { value: o.detailMetres },
      uDetailCoarseLod: { value: o.detailMap && o.detailTexelMetres > 0
        ? detailCoarseLod({ size: o.detailMap.image?.width, tileMetres: o.detailMetres, texelMetres: o.detailTexelMetres }) : 0 },
      uDetailFadeStart: { value: o.detailFadeStart },
      uDetailFadeEnd: { value: o.detailFadeEnd },
      uDetailDepth: { value: o.detailDepth },
      uDetailBumpScale: { value: o.detailBumpScale },
      uDetailSlopeCap: { value: o.detailSlopeCap },
    }),
    vars: DETAIL_VARS,
    surface: detailSurface(keep),
  };
}

export function detailNormalHooks() {
  return { fragmentNormal: DETAIL_NORMAL };
}

export function detailField(rgba, size, { height = null } = {}) {
  if (!Number.isInteger(size) || size <= 0 || !(rgba instanceof Uint8Array) || rgba.length !== 4 * size * size ||
      (height !== null && (!(height instanceof Uint8Array) || height.length !== size * size))) {
    throw new RangeError('无效的细节图');
  }
  const field = new Uint8Array(rgba.length);
  for (let i = 0; i < size * size; i++) {
    const p = 4 * i;
    const light = Math.round(0.3 * rgba[p] + 0.6 * rgba[p + 1] + 0.1 * rgba[p + 2]);
    field[p] = light;
    field[p + 1] = height ? height[i] : light;
    field[p + 3] = 255;
  }
  return field;
}

export function detailCoarseLod({ size, tileMetres, texelMetres } = {}) {
  if (!Number.isInteger(size) || size <= 0 || !Number.isFinite(tileMetres) || tileMetres <= 0 ||
      !Number.isFinite(texelMetres) || texelMetres <= 0) throw new RangeError('无效的细节图尺寸、跨度或纹素大小');
  return clamp(Math.log2(texelMetres * size / tileMetres), 0, Math.log2(size));
}

export function detailMix({ fine, coarse, facingUp, viewDistance, keep = 0, amount = 1, fadeStart = 4, fadeEnd = 10 }) {
  const weight = amount * ss((facingUp - 0.92) / (0.99 - 0.92)) *
    (1 - ss((viewDistance - fadeStart) / (fadeEnd - fadeStart))) * (1 - ss((keep - 0.35) / (0.82 - 0.35)));
  const ratio = clamp((fine + 0.015) / (coarse + 0.015), 0.65, 1.35);
  return { weight, factor: lerp(1, ratio, weight) };
}
