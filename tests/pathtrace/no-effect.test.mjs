// 光追路线：渲染程序没照写的画的清单（engine/pathtrace/no-effect.mjs）和渲染报错取哪一行
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { inspectScene } from '../../engine/pathtrace/bundle.mjs';
import { noEffectInModels, noEffectInScene, noEffectInPost, noEffectNotes } from '../../engine/pathtrace/no-effect.mjs';
import { pathtraceReason } from '../../tools/film/lib/pathtrace-steps.mjs';

const scene = (objects, extra = {}) => ({ ...extra, traverse: fn => objects.forEach(fn) });
const mesh = material => ({ material });
const whats = list => list.map(n => n.what).join('\n');

test('场景里渲染程序没照写的画的设置，每一类各报一条', () => {
  const cases = {
    'thickness': mesh({ thickness: 1 }), 'subsurface': mesh({ subsurface: 0.5 }), 'sheen': mesh({ sheen: 1 }),
    '各向异性': mesh({ anisotropy: 0.5 }), 'iridescence': mesh({ iridescence: 1 }), 'envMapIntensity': mesh({ envMapIntensity: 2 }),
    'bumpMap': mesh({ bumpMap: {} }), 'displacementMap': mesh({ displacementMap: {} }),
    '半透明': mesh({ transparent: true, opacity: 0.4 }),
    'AmbientLight': { isAmbientLight: true, visible: true, intensity: 1 },
    'GLTFModel': { type: 'GLTFModel', material: {} },
    'RainCurtain': new (class RainCurtain {})(),
    'zoom': { zoom: 2 },
    '没有的参数 Colour': mesh({ shader: { fn: { name: 'Glow', params: { Color: 1 } }, params: { Colour: 1 } } }),
  };
  for (const [word, object] of Object.entries(cases)) {
    const list = noEffectInScene({ scene: scene([object], { environment: {} }) });
    assert.equal(list.length, 1, word);
    assert.match(list[0].what, new RegExp(word), word);
    assert.ok(list[0].instead, word);
  }
});

test('材质参数拼错、写了天空环境图：点名；认识的参数、照现成材质抄的普通对象不提', () => {
  class Std { isMaterial = true; roughness = 1; side = 'front'; constructor(p = {}) { Object.assign(this, p); } }
  const list = noEffectInScene({ scene: scene([{ material: new Std({ roughnes: 0.9, roughness: 0.2, sheen: 1 }) }, { material: new Std({ side: 'double' }) }, { material: { ...new Std() } }], { environment: { kind: 'hdri' } }) });
  assert.deepEqual(list.map(n => n.what.replace(/（.*/, '')), ['绒面', '材质参数 roughnes', '天空环境图']);
});

test('给模型换材质，名字一个也没对上：点名，并列出模型里有的材质名；对上的、读不出模型的不提', () => {
  const used = [];
  noEffectInScene({ scene: scene([{ type: 'GLTFModel', uri: 'lamp.gltf', functions: { glass: {}, lamp_: {} } }, { type: 'GLTFModel', uri: 'gone.glb', functions: { a: {} } }]) }, (uri, names) => names.forEach(n => used.push([uri, n])));
  const list = noEffectInModels(used, uri => (uri === 'lamp.gltf' ? ['lamp_metal', 'lamp_glass'] : null));
  assert.equal(list.length, 1);
  assert.match(list[0].what, /lamp\.gltf.*「glass」/);
  assert.match(list[0].instead, /lamp_metal、lamp_glass/);
});

test('高度雾只有开了体积散射才提醒', () => {
  assert.match(whats(noEffectInScene({ scene: scene([], { fog: { density: 0.02, volumetric: { scattering: 0.5 } } }) })), /竖条纹/);
  assert.deepEqual(noEffectInScene({ scene: scene([], { fog: { density: 0.02, volumetric: null } }) }), []);
});

test('雨下一阵停一阵不算没下；从头到尾没下过才报', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-rain-'));
  const inspect = async (name, rain) => {
    const file = path.join(dir, `${name}.js`);
    fs.writeFileSync(file, `globalThis.__BEIMING_FILM_BOOT__ = {"fps":24,"film":{"id":"rain","output":{"frameCount":24}}};
class RainCurtain {}
const scene = { rain: 0, traverse(fn) { fn(new RainCurtain()); } };
globalThis.__BEIMING_PT_MOD__ = { setup: () => ({ scene }) };
globalThis.__threert = { setup() { __BEIMING_PT_MOD__.setup(); }, setState(json) { const { frame } = JSON.parse(json); scene.rain = ${rain}; }, seek() {}, sync() {} };
`);
    return whats((await inspectScene(file)).noEffect);
  };
  try {
    assert.equal(await inspect('stops', 'frame < 12 ? 1 : 0'), '');
    assert.equal(await inspect('middle', 'frame > 9 && frame < 14 ? 1 : 0'), '');
    assert.match(await inspect('never', '0'), /一滴雨都没有/);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('场景代码跑不通：照样从头补帧，但说得清是跑不通；一打开就跑不通的，写错的设置照样点名', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-broken-'));
  const inspect = async (name, body, sync = '') => {
    const file = path.join(dir, `${name}.js`);
    fs.writeFileSync(file, `globalThis.__BEIMING_FILM_BOOT__ = {"fps":24,"film":{"id":"broken","output":{"frameCount":6}}};
const scene = { traverse() {}, environment: { kind: '${name}' } };
globalThis.__BEIMING_PT_MOD__ = { setup: () => ({ scene }) };
globalThis.__threert = { setup() { __BEIMING_PT_MOD__.setup(); }, setState() { ${body} }, seek() {}, sync() { ${sync} } };
`);
    const { fromStart, broken = false, noEffect } = await inspectScene(file);
    return { fromStart, broken, noEffect: noEffect.map(n => n.what.replace(/（.*/, '')) };
  };
  try {
    assert.deepEqual(await inspect('fine', ''), { fromStart: false, broken: false, noEffect: [] });
    assert.deepEqual(await inspect('throws', "throw new Error('parameters exceed 8 vec4');"), { fromStart: true, broken: true, noEffect: [] });
    assert.deepEqual(await inspect('hdri', '', "throw new Error('not an object');"), { fromStart: true, broken: true, noEffect: ['天空环境图'] });
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('场景代码在一帧里算太久：渲染程序会掐断，检查时先说是哪一帧；偶尔慢一帧不算', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-slow-'));
  const inspect = async (name, when) => {
    const file = path.join(dir, `${name}.js`);
    fs.writeFileSync(file, `globalThis.__BEIMING_FILM_BOOT__ = {"fps":24,"film":{"id":"slow","output":{"frameCount":6}}};
const scene = { traverse() {} };
globalThis.__BEIMING_PT_MOD__ = { setup: () => ({ scene }) };
globalThis.__threert = { setup() { __BEIMING_PT_MOD__.setup(); }, setState(json) { const { frame } = JSON.parse(json), end = Date.now() + (${when}); while (Date.now() < end); }, seek() {}, sync() {} };
`);
    return (await inspectScene(file)).slow;
  };
  try {
    assert.equal(await inspect('fine', '0'), null);
    assert.equal(await inspect('once', 'frame === 3 ? 60 : 0'), null);
    const slow = await inspect('slow', 'frame === 4 ? 90 : frame > 2 ? 45 : 0');
    assert.deepEqual([slow.frame, slow.count], [4, 3]);
    assert.ok(slow.ms >= 88, `${slow.ms} 毫秒`);
  } finally { await fsRetryRm(dir, { recursive: true, force: true }); }
});

test('干净的场景一条也不报；粒子的半透明、没有 environment 时的环境光是有效的', () => {
  const clean = [
    mesh({ roughness: 0.4, opacity: 1, transparent: false, clearcoat: 1 }),
    { emitter: {}, material: { transparent: true, opacity: 0.3 } },
    mesh({ transparent: true, opacity: 0.4, alphaTest: 0.5 }),
    { isAmbientLight: true, visible: true, intensity: 1 },
  ];
  assert.deepEqual(noEffectInScene({ scene: scene(clean), camera: { fov: 40 } }), []);
});

test('post 里没效果的键和拼错的键', () => {
  const presets = [{ bloom: { intensity: 1 }, motionBlur: { amount: 0 }, lensFlare: 0, tonemapper: { type: 'ue-filmic', slope: 0.9 }, colorGrading: { whiteTemp: 6500 } }];
  const post = o => noEffectInPost({ post: o }, presets);
  for (const bad of [{ motionBlur: { amount: 0.5 } }, { motionBlur: 0.5 }, { motionBlur: true }, { motionBlur: { intensity: 1 } }, { lensFlare: { intensity: 1 } }, { tonemapper: { type: 'aces' } }, { colorGrading: { gain: [1, 1, 1] } }, { lensFlare: 1 }, { sharpen: 1 }, { bloom: { intensty: 2 } }]) {
    assert.equal(post(bad).length, 1, JSON.stringify(bad));
  }
  assert.match(whats(post({ bloom: { intensty: 2 } })), /bloom\.intensty/);
  assert.match(whats(post({ motionBlur: { intensity: 1 } })), /动态模糊/);
  assert.deepEqual(post({ bloom: { intensity: 2 }, chromaticAberration: 1, colorGrading: { saturation: 1.2 }, localExposure: { shadowContrast: 0.8 } }), []);
});

test('场景库打印的 unsupported / mapped 提示换成中文和替代写法', () => {
  const list = noEffectNotes(['three.js compatibility, unsupported: wireframe materials', 'three.js compatibility, mapped: Fog: uniform exponential fog', 'three.js compatibility, mapped: FogExp2: uniform exponential fog', '别的日志']);
  assert.equal(list.length, 2, '手册推荐的 FogExp2 不提醒');
  assert.match(whats(list), /线框[\s\S]*Fog（/);
});

test('渲染报错取出真正的那一行，不取 RUST_BACKTRACE 那句', () => {
  const wgsl = `thread 'main' panicked at x.rs:1:1:\nwgpu error: Validation Error\n\nCaused by:\n  In Device::create_shader_module\n\nShader 'particles' parsing error: redefinition of \`p\`\n   │\n99 │   var p = 1;\n   │       ^ redefinition\n\nnote: run with \`RUST_BACKTRACE=1\` environment variable to display a backtrace\n`;
  assert.equal(pathtraceReason(wgsl), "Shader 'particles' parsing error: redefinition of `p`（出错的那一行：var p = 1;）。这个名字已经有人用了（别的自写材质、自带材质里的小函数）：改个名，比如前面加上材质名");
  assert.match(pathtraceReason('Error: material function many: parameters exceed 8 vec4'), /参数超过 8 格/);
  assert.match(pathtraceReason('Error: engine.environment: invalid type: boolean `true`, expected f32'), /别的类型/);
  assert.match(pathtraceReason('Error: interrupted\n    at set (eval_script:4527:159)'), /每帧只给 50 毫秒/);
  const type = `Shader validation error: Function [123] 'mf_x' is invalid\n     ┌─ pathtrace+functions:1087:1\n     │  \n1087 │ ╭ fn mf_x(i: MatIn) -> MatOut {\n1089 │ │     o.base = 0.5;\n     │ │     ^^^^^^   ^^^ naga::ir::Expression [5]\n1092 │ │ }\n     │ ╰─^ naga::ir::Function [123]\n     │  \n     = The type of [5] doesn't match the type stored in [4]\n`;
  assert.equal(pathtraceReason(type), "Shader validation error: Function [123] 'mf_x' is invalid：等号两边的类型不一样，颜色、法线要写成 vec3<f32>(…)，粗糙度、金属度是一个小数（出错的那一行：o.base = 0.5;）");
  assert.equal(pathtraceReason('Error: group_1: needs a shape\n    at sync (eval_script:1:1)\n'), 'Error: group_1: needs a shape');
});
