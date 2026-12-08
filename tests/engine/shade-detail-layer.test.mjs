import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ShaderLib } from 'three';
import { toonKind } from '../../engine/shade/toon.js';
import { detailLayer, detailNormalHooks, detailField, detailCoarseLod, detailMix } from '../../engine/shade/detail-layer.js';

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

const defaults = {
  detailMap: null, detailKeepMap: null, detailAmount: 0, detailMetres: 1, detailTexelMetres: 0,
  detailFadeStart: 4, detailFadeEnd: 10, detailDepth: 0.002, detailBumpScale: 1, detailSlopeCap: 10,
};

function compile(material, lib) {
  const { vertexShader, fragmentShader } = ShaderLib[lib];
  const shader = { vertexShader, fragmentShader, uniforms: {}, defines: {} };
  material.onBeforeCompile(shader, null);
  return shader;
}

test('细节层的参数与片段逐字匹配，有无保护图分别生成', () => {
  assert.notEqual(detailLayer(), detailLayer());
  assert.notEqual(detailNormalHooks(), detailNormalHooks());
  assert.deepEqual(detailNormalHooks(), { fragmentNormal: DETAIL_NORMAL });
  for (const keep of [false, true]) {
    const layer = detailLayer({ keep });
    assert.deepEqual(Object.keys(layer), ['defaults', 'pars', 'glsl', 'uniforms', 'vars', 'surface']);
    assert.deepEqual(layer.defaults, defaults);
    assert.deepEqual(Object.keys(layer.defaults), Object.keys(defaults));
    assert.equal(layer.pars, detailPars(keep));
    assert.equal(layer.glsl, DETAIL_BUMP);
    assert.equal(layer.vars, DETAIL_VARS);
    assert.equal(layer.surface, detailSurface(keep));
  }
});

test('三个处理器可独立加载，源码只从基础处理模块导入', () => {
  const allowed = new Set(['../core/math.js', '../form/bvh.js', '../paint/consolidate.js']);
  for (const path of ['shade/detail-layer.js', 'paint/ground-tile.js', 'stage/env-dome.js']) {
    const src = readFileSync(new URL('../../engine/' + path, import.meta.url), 'utf8');
    for (const [, name] of src.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g)) assert.ok(allowed.has(name), path + ' ' + name);
  }
});

test('反照率与可选法线片段依次注入且各出现一次', () => {
  const kind = toonKind({ name: 'dl1', layers: [detailLayer()] });
  const { fragmentShader: src } = compile(kind.make({ ...detailNormalHooks() }), 'toon');
  for (const s of [detailSurface(false), detailPars(false), DETAIL_BUMP, DETAIL_VARS, DETAIL_NORMAL]) {
    assert.equal(src.split(s).length - 1, 1);
  }
  const sequence = ['#include <color_fragment>', DETAIL_VARS, 'vec3 toonBase', detailSurface(false)];
  for (let i = 1; i < sequence.length; i++) {
    assert.ok(src.indexOf(sequence[i - 1]) >= 0 && src.indexOf(sequence[i - 1]) < src.indexOf(sequence[i]));
  }
  assert.ok(src.indexOf('#include <normal_fragment_maps>') >= 0 && src.indexOf('#include <normal_fragment_maps>') < src.indexOf(DETAIL_NORMAL));
  assert.equal(compile(kind.make({}), 'toon').fragmentShader.includes(DETAIL_NORMAL), false);
});

test('细节参数按序绑定到材质，按图集原纹素计算缩小级', () => {
  const kind = toonKind({ name: 'dl2', layers: [detailLayer({ keep: true })] });
  const detailMap = { image: { width: 1024 } }, detailKeepMap = { image: { width: 8 } };
  const opts = { detailMap, detailKeepMap, detailTexelMetres: 1/256, detailAmount: 0.5 };
  const { uniforms } = compile(kind.make(opts), 'toon');
  const names = ['Map','Keep','Amount','Metres','CoarseLod','FadeStart','FadeEnd','Depth','BumpScale','SlopeCap'].map(k => 'uDetail' + k);
  assert.deepEqual(Object.keys(uniforms).filter(k => k.startsWith('uDetail')), names);
  assert.deepEqual(names.map(k => uniforms[k].value), [detailMap, detailKeepMap, 0.5, 1, 2, 4, 10, 0.002, 1, 10]);
  const plain = detailLayer().uniforms(defaults);
  assert.equal('uDetailKeep' in plain, false);
  assert.equal(plain.uDetailCoarseLod.value, 0);
});

test('缩小级按两种纹素跨度之比取对数并限制在图内', () => {
  const lod = (size, tileMetres, texelMetres) => detailCoarseLod({ size, tileMetres, texelMetres });
  assert.equal(lod(1024, 1, 1/256), 2);
  assert.equal(lod(1024, 2, 0.001), 0);
  assert.equal(lod(64, 1, 1), 6);
  assert.equal(lod(64, 1, 1e-4), 0);
  assert.ok(Math.abs(lod(256, 1, 0.01) - 1.3561438102252754) < 1e-12);
  for (const args of [[0,1,1], [8,0,1], [8,1,NaN]]) {
    assert.throws(() => lod(...args), { name: 'RangeError', message: '无效的细节图尺寸、跨度或纹素大小' });
  }
});

test('细节图用亮度或独立高度填充绿通道', () => {
  const rgba = Uint8Array.of(200,100,50,255, 0,0,0,0, 255,255,255,255, 10,20,30,40);
  const packed = detailField(rgba, 2);
  assert.deepEqual(packed, Uint8Array.of(125,125,0,255, 0,0,0,255, 255,255,0,255, 18,18,0,255));
  const height = Uint8Array.of(1,2,3,4);
  const withHeight = detailField(rgba, 2, { height });
  for (let i = 0; i < height.length; i++) packed[4*i+1] = height[i];
  assert.deepEqual(withHeight, packed);
  const error = { name: 'RangeError', message: '无效的细节图' };
  assert.throws(() => detailField(rgba.slice(1), 2), error);
  assert.throws(() => detailField(rgba, 2, { height: height.slice(1) }), error);
});

test('反照率按朝向、视距、保护量淡出，比值夹到允许范围', () => {
  const base = { fine: 150/255, coarse: 120/255, facingUp: 1, viewDistance: 2 };
  for (const [options, w, f] of [
    [{}, 1, 1.2422774076317384], [{ viewDistance: 7 }, 0.5, 1.1211387038158693],
    [{ viewDistance: 12 }, 0, 1], [{ facingUp: 0.9 }, 0, 1],
    [{ facingUp: 0.955 }, 0.5, 1.1211387038158693], [{ keep: 1 }, 0, 1],
    [{ keep: 0.5 }, 0.7594463654488889, 1.1839966966563027],
    [{ amount: 0.5 }, 0.5, 1.1211387038158693], [{ amount: 0 }, 0, 1],
    [{ fine: 1, coarse: 0 }, 1, 1.35], [{ fine: 0, coarse: 1 }, 1, 0.65],
  ]) {
    const { weight, factor } = detailMix({ ...base, ...options });
    assert.ok(Math.abs(weight - w) < 1e-12 && Math.abs(factor - f) < 1e-12, JSON.stringify(options));
  }
});
