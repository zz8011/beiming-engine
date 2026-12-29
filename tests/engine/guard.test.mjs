// 写错了要说出来（engine/core/guard.js）：参数名、颜色名、重名的材质族、没跟着形变的墨线。以前这些都不吭声，画面只是悄悄不对。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { toonKind } from '../../engine/shade/toon.js';
import { colorOf } from '../../engine/shade/patch.js';
import { patchLayer, paintLayer } from '../../engine/shade/surface.js';
import { toColor } from '../../engine/look/params.js';
import { toColor as offscreenColor } from '../../engine/offscreen/tsl/color.js';
import { LOOK_BASE, lookDefaults, lookParams } from '../../engine/look/index.js';
import { createIdPass } from '../../engine/look/ids.js';
import { errorWhere, pageHint } from '../../engine/render/lib/page-probe.mjs';
import { instanced, placeAligned, placeOnSurface } from '../../engine/form/scatter.js';

// 跑一段，收下它在控制台提醒的话
function heard(fn) {
  const said = [], warn = console.warn;
  console.warn = (...a) => said.push(a.join(' '));
  try { fn(); } finally { console.warn = warn; }
  return said;
}

test('两族材质重名、表面层不同：缓存键不同，后一族不会画成前一族的花纹；写法一样的照旧共用', () => {
  const key = kind => kind.make({}).customProgramCacheKey();
  assert.notEqual(key(toonKind({ layers: [patchLayer()] })), key(toonKind({ layers: [paintLayer] })));
  assert.notEqual(key(toonKind({})), key(toonKind({ vars: 'float mine = 0.0;' })));
  assert.equal(key(toonKind({ layers: [paintLayer] })), key(toonKind({ layers: [paintLayer] })));
});

test('材质参数写错名字会点名；认识的、材质族自己读的都不说', () => {
  const said = heard(() => toonKind({ name: '瓦' }).make({ color: '#fff', colour: '#f00', rimPowerr: 0.4 }));
  assert.equal(said.length, 1);
  assert.match(said[0], /^\[提醒\] .*瓦.*colour、rimPowerr/);
  const own = toonKind({ name: '釉', uniforms: o => ({ uGlaze: { value: o.glaze } }) });
  assert.deepEqual(heard(() => own.make({ glaze: 1, side: THREE.DoubleSide, map: new THREE.Texture(), opacity: 0.5, uniforms: {}, defines: {}, objectId: 9,
    vertexPars: '', vertexBegin: '', outlineVertex: { head: '', body: '' }, fragmentNormal: '', tsl: undefined })), []);
});

test('后期写错名字会点名，字段写错也说；默认值和登记的画风一句都不说', () => {
  const said = heard(() => { for (let i = 0; i < 3; i++) lookParams({ t: i, kuwahra: { radius: 3 }, grade: { contrast: 1.2 }, motionBlur: 1 }); });
  assert.equal(said.length, 1, '每帧都调，只说一次');
  assert.match(said[0], /kuwahra、grade\.contrast、motionBlur/);
  const style = JSON.parse(fs.readFileSync(new URL('../../engine/style/beiming-original.v1.json', import.meta.url), 'utf8'));
  assert.deepEqual(heard(() => {
    const D = lookDefaults(style.lookDefaults.params);
    lookParams({ ...LOOK_BASE, t: 0, debug: 'id', target: null, stage: { dof: { focus: 9 } }, vignette: { strength: 0.1 }, grain: { amount: 1, size: 2, holdFrames: 2 } }, D);
    for (const p of Object.values(style.lookPresets)) lookParams({ ...p.params, t: 0 }, D);
  }), []);
});

test('页面控制台里，算坏的形状和写错的属性转给人看，用不着管的不转', () => {
  assert.match(pageHint('error', 'THREE.BufferGeometry.computeBoundingSphere(): Computed radius is NaN. The "position" attribute is likely to have NaN values. BufferGeometry'), /形状算坏了/);
  assert.equal(pageHint('warning', '[提醒] 材质不认识 colour'), '材质不认识 colour');
  assert.match(pageHint('warning', "THREE.Material: 'colour' is not a property of THREE.MeshBasicMaterial."), /colour/);
  for (const t of ['THREE.WebGLShadowMap: PCFSoftShadowMap has been removed. Using PCFShadowMap instead.', 'THREE.WebGLProgram: Program Info Log: warning', '别的话']) assert.equal(pageHint('warning', t), null, t);
});

test('页面报错的位置：错在引擎函数深处，也说出作品自己是哪一行', () => {
  const at = (fn, file) => `    at ${fn} (http://127.0.0.1:1/${file})`, build = 'at Module.build (http://127.0.0.1:1/films/x/shots/s1.js:50:37)';
  const deep = ['TypeError: x', at('profileBody', 'engine/form/loft.js:23:55'), '    at Array.map (<anonymous>)', at('loft', 'engine/form/loft.js:20:3'), `    ${build}`, at('run', 'films/x/main.js:31:9')].join('\n');
  assert.equal(errorWhere(deep), `at profileBody (http://127.0.0.1:1/engine/form/loft.js:23:55) ← at Array.map (<anonymous>) ← ${build}`);
  assert.equal(errorWhere(`Error: y\n    ${build}`), build, '错在作品自己那一行的不重复说');
  assert.equal(errorWhere(undefined), '');
});

test('颜色名写错直接报错，不再悄悄变白', () => {
  const at = c => instanced(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), [{ m: new THREE.Matrix4(), c }], 'x');
  heard(() => {   // three 自己也会在控制台说一句
    for (const f of [colorOf, c => toColor(c), c => offscreenColor(THREE, c), at]) for (const c of ['tomatoo', '#12', '#1b1a2280', '']) assert.throws(() => f(c), /不认识的颜色/);
  });
  for (const c of ['tomato', '#f00', 0xff0000, 0, 'rgb(1, 2, 3)']) { assert.ok(colorOf(c).equals(new THREE.Color(c)), String(c)); assert.ok(toColor(c).equals(new THREE.Color(c))); at(c); }
});

// 收下 ID 图里每个网格换上的材质（不真渲染）
function idPass() {
  let meshes, seen;
  const ids = createIdPass({ autoClear: true, getRenderTarget: () => null, setRenderTarget() {}, getClearColor: c => c, getClearAlpha: () => 1, setClearColor() {}, clear() {}, render() { seen = meshes.map(m => m.material); }, shadowMap: {} });
  return (scene, list) => { meshes = list; ids.render(scene, new THREE.PerspectiveCamera(), {}); return seen; };
}
const idMaterials = (scene, meshes) => idPass()(scene, meshes);

test('墨线跟着卡通材质的顶点钩子走：它的传值、顶点色、宏、法线钩子都带过去；贴图坐标这类补不了的不照抄（编不过，整片出不来），提醒一句', () => {
  const kind = toonKind({}), scene = new THREE.Scene(), add = (name, opts) => { const mat = kind.make(opts), m = kind.bind(new THREE.Mesh(new THREE.PlaneGeometry(), mat), mat); m.name = name; scene.add(m); return m; };
  const flow = add('水', { vertexBegin: 'vMapUv.y += 0.1; transformed.y *= 1.2;' });
  const lit = add('只挪贴图', { vertexBegin: 'vMapUv.y += 0.1;' });
  const guarded = add('包起来', { vertexBegin: '// vMapUv 只在卡通材质里改\n#ifdef TOON\nvMapUv.y += 0.1;\n#endif\ntransformed.x += 2.0;' });
  const passed = add('自己声明', { vertexPars: 'attribute vec4 aSide, tangent;', vertexBegin: 'transformed.x += tangent.x;' });
  const painted = add('顶点色当轻重', { vertexColors: true, vertexBegin: 'transformed.x += color.r * 0.4;' });
  const puff = add('团', { defines: { SWAY: '0.2' }, vertexNormal: 'float bump = SWAY;', vertexBegin: 'vNormal = normalize( vNormal + vToonObj ); transformed.y *= bump;' });
  let mats; const said = heard(() => { mats = idMaterials(scene, [flow, lit, guarded, passed, painted, puff]); });
  assert.equal(said.length, 1, said.join('\n'));
  assert.match(said[0], /「水」的墨线没跟着形变.*vMapUv/);
  assert.deepEqual(mats.map(m => /transformed\.\w+ [*+]=/.test(m.vertexShader)), [false, false, true, true, true, true]);
  assert.doesNotMatch(mats[0].vertexShader + mats[1].vertexShader, /vMapUv/);
  assert.deepEqual(mats.map(m => m.vertexColors), [false, false, false, false, true, false]);
  assert.match(mats[5].vertexShader, /vec3 vNormal, vToonObj;[^]*float bump = SWAY;[^]*transformed\.y \*= bump;/);
  assert.equal(mats[5].defines.SWAY, '0.2');
});

test('墨线那一遍不碰作品自己的 uniform；整组写空的 outlineVertex 就都不跟；中途换材质，数值跟新的走', () => {
  const kind = toonKind({}), scene = new THREE.Scene(), hang = (parent, w) => { const mat = kind.make({ uniforms: { uWidth: { value: w }, uAlpha: { value: 0.3 } }, vertexPars: 'uniform float uWidth, uAlpha;', vertexBegin: 'transformed.y *= uWidth;' }), m = kind.bind(new THREE.Mesh(new THREE.PlaneGeometry(), mat), mat); parent.add(m); return m; };
  const still = new THREE.Group(); still.userData.outlineVertex = { head: '', body: '' }; scene.add(still);
  const ribbon = hang(scene, 0.18), held = hang(still, 1), u = ribbon.material.userData.toon, pass = idPass();
  const [a, b] = pass(scene, [ribbon, held]);
  assert.deepEqual([u.uWidth.value, u.uAlpha.value], [0.18, 0.3], '以前每渲一帧就被改成线宽和线的可见度');
  assert.equal(a.uniforms.uWidth, u.uWidth);
  assert.match(a.vertexShader, /bmId_vId = bmId_uBaseId/, '撞了名才加前缀');
  assert.doesNotMatch(b.vertexShader, /uWidth/);
  const other = hang(new THREE.Group(), 5); ribbon.material = other.material;
  const [again] = pass(scene, [ribbon]);
  assert.equal(again, a, '代码一样，不重建'); assert.equal(again.uniforms.uWidth.value, 5);
});

test('离屏版和页面版一样：参数写错会点名，材质的 outlineW 直接管线宽，写空的 outlineVertex 就是没写', async () => {
  const [T, TSL] = await Promise.all([import('three/webgpu'), import('three/tsl')]), { toonKind: offscreenKind } = await import('../../engine/offscreen/tsl/toon.js'), { createIdPass: offscreenIds } = await import('../../engine/offscreen/tsl/idpass.js');
  const kind = offscreenKind({ THREE: T, TSL }, { name: '离屏瓦' });
  assert.match(heard(() => kind.make({ colour: '#f00' })).join(), /离屏瓦.*colour/);
  const scene = new T.Scene(), mat = kind.make({ outlineW: 0.5, outlineVertex: { head: '', body: '' } }), mesh = kind.bind(new T.Mesh(new T.PlaneGeometry(), mat), mat), plain = new T.Mesh(new T.PlaneGeometry(), new T.MeshBasicNodeMaterial());
  plain.userData = { outline: true, outlineVertex: { head: '', body: '' } };
  scene.add(mesh, plain);
  const { entries } = offscreenIds({ THREE: T, TSL, renderer: {} }).collect(scene);
  assert.deepEqual(entries.map(e => [e.wmul, e.ov]), [[0.5, undefined], [1, null]]);
  assert.throws(() => kind.make({ outlineVertex: { head: '', body: 'transformed.y += 1.0;' } }), /outlineVertex 只有 GLSL 版/);
});

test('散布的大小写一个数和写 Vector3 一样', () => {
  const p = new THREE.Vector3(1, 2, 3), n = new THREE.Vector3(0, 1, 0), v = new THREE.Vector3(2, 2, 2);
  assert.deepEqual(placeOnSurface(p, n, { scale: 2 }).elements, placeOnSurface(p, n, { scale: v }).elements);
  assert.deepEqual(placeAligned(p, n, new THREE.Vector3(1, 0, 0), 2).elements, placeAligned(p, n, new THREE.Vector3(1, 0, 0), v).elements);
});

test('材质挪了顶点，墨线自动跟着挪；材质的 outlineW 也直接管线宽。都不用先调 wireOutlines', () => {
  const kind = toonKind({}), scene = new THREE.Scene(), add = (parent, opts) => { const mat = kind.make(opts), m = kind.bind(new THREE.Mesh(new THREE.PlaneGeometry(), mat), mat); parent.add(m); return m; };
  const leaf = add(scene, { outlineW: 0.5, vertexPars: 'uniform float uSway;', vertexBegin: 'transformed += objectNormal * uSway;', uniforms: { uSway: { value: 3 } } }), dew = add(leaf, {});
  const rock = add(scene, { vertexBegin: 'transformed.y += 1.0;' }); rock.userData.outline = false;   // 不描边、只挡线的也要跟着挪
  const group = new THREE.Group(); group.userData.outlineWidth = 2; scene.add(group);   // 整组加粗照旧管用：接过材质的、没接过的都算
  const tile = add(group, {}), plain = new THREE.Mesh(new THREE.PlaneGeometry()); plain.userData.outline = true; group.add(plain);
  const seen = idMaterials(scene, [leaf, dew, rock, tile, plain]);
  assert.match(seen[0].vertexShader, /uniform float uSway;[^]*#include <beginnormal_vertex>[^]*transformed \+= objectNormal \* uSway;/);
  assert.equal(seen[0].uniforms.uSway, leaf.material.userData.toon.uSway, '同一个 uniform：动画时一起动');
  assert.match(seen[0].vertexShader, /\n {4}vId = uBaseId;/, '没撞名的原文不变：对拍测试冻结着它的摘要');
  assert.deepEqual(seen.map(m => m.userData.id.uWidth.value), [0.5, 1, 0, 2, 2]);
  assert.doesNotMatch(seen[1].vertexShader, /uSway/, '挂在下面、自己不动的部件不跟着变形');
  assert.match(seen[2].vertexShader, /transformed\.y \+= 1\.0;/);
});
