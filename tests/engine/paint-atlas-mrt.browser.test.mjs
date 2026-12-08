// 浮点附件读回、跨 CPU/GPU 的几何对照和图集整合。所有页面均为无头画布。
import test from 'node:test';
import assert from 'node:assert/strict';
import { open, HEAD, TAIL } from './lib/browser.mjs';

let B;
test.before(async () => { B = await open(); });
test.after(async () => { if (B && !B.skip) await B.close(); });

const imports = `
import * as THREE from 'three';
import { createAtlasProjector, readMrtAttachment, buildAtlasGuide, readScreenGeometry, projectView } from '/engine/paint/atlas-project.js';
import { consolidateAtlasViews } from '/engine/paint/consolidate.js';
import { stage, aim, cpuReadback, paintTruth, colorErrors } from '/tests/engine/lib/atlas-scenes.mjs';
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 1;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
const gl = renderer.getContext();
const S = stage();
const views = [aim([0.8, 0.3, 3], [0, 0, 0.4]), aim([-0.9, -0.2, 3], [0, 0, 0.4])];
const caught = fn => {
  try { fn(); } catch (e) { return [e.name, e.message]; }
  return null;
};
`;

function browserTest(title, body, check) {
  test(title, async t => {
    if (B.skip) return t.skip(B.skip);
    const pg = await B.page(title, HEAD + imports + body + '\nrenderer.dispose();' + TAIL, { w: 64, h: 64 });
    try { check(await pg.result(), t); } finally { await pg.close(); }
  });
}

browserTest('三个半精度及单精度附件独立读回并恢复读状态', `
const geometry = new THREE.PlaneGeometry(2, 2);
const material = new THREE.RawShaderMaterial({
  glslVersion: THREE.GLSL3,
  vertexShader: 'precision highp float; in vec3 position; void main(){ gl_Position = vec4(position, 1.0); }',
  fragmentShader: \`precision highp float;
    layout(location=0) out vec4 o0; layout(location=1) out vec4 o1; layout(location=2) out vec4 o2;
    void main() {
      vec2 p = floor(gl_FragCoord.xy);
      o0 = vec4(p, 0.5, -1.0);
      o1 = vec4(10.0+p.x, 20.0+p.y, 0.25, -2.0);
      o2 = vec4(100.0+4.0*p.x, 200.0+8.0*p.y, 0.125, -3.0);
    }\`,
});
const square = new THREE.Mesh(geometry, material);
square.frustumCulled = false;
const scene = new THREE.Scene(), camera = new THREE.Camera();
scene.add(square);
const other = new THREE.WebGLRenderTarget(2, 2);
const result = [];
for (const type of [THREE.FloatType, THREE.HalfFloatType]) {
  const rt = new THREE.WebGLRenderTarget(5, 3, {
    count: 3, type, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  renderer.setRenderTarget(rt);
  renderer.render(scene, camera);
  renderer.setRenderTarget(other);
  const before = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  const fb = renderer.properties.get(rt).__webglFramebuffer;
  for (let idx = 0; idx < 3; idx++) {
    const out = new Float32Array(60);
    const sameArray = readMrtAttachment(renderer, rt, idx, 5, 3, out) === out;
    const sameBinding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === before && fb !== before;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    const sameBuffer = gl.getParameter(gl.READ_BUFFER) === gl.COLOR_ATTACHMENT0;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, before);
    result.push({ values: [...out], sameArray, sameBinding, sameBuffer });
  }
  rt.dispose();
}
renderer.setRenderTarget(null);
other.dispose(); geometry.dispose(); material.dispose();
window.RESULT = result;
`, rows => {
  assert.equal(rows.length, 6);
  const expected = [[], [], []];
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 5; x++) {
      expected[0].push(x, y, 0.5, -1);
      expected[1].push(10 + x, 20 + y, 0.25, -2);
      expected[2].push(100 + 4*x, 200 + 8*y, 0.125, -3);
    }
  }
  rows.forEach(({ values, sameArray, sameBinding, sameBuffer }, i) => {
    assert.deepEqual(values, expected[i % 3]);
    assert.ok(sameArray && sameBinding && sameBuffer);
  });
});

browserTest('读回验证目标格式、分配状态、编号与范围', `
const rt = new THREE.WebGLRenderTarget(2, 2, { type: THREE.UnsignedByteType });
const out = new Float32Array(16);
const read = (idx, w, h, dest) => readMrtAttachment(renderer, rt, idx, w, h, dest);
const errors = [caught(() => read(0, 2, 2, out))];
renderer.setRenderTarget(rt); renderer.clear(); renderer.setRenderTarget(null);
const binding = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
errors.push(caught(() => read(0, 2, 2, out)), caught(() => read(1, 2, 2, out)),
  caught(() => read(0, 2, 2, out.subarray(1))), caught(() => read(0, 3, 2, out)));
const restored = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === binding;
rt.dispose();
window.RESULT = { errors, restored };
`, ({ errors, restored }) => {
  assert.deepEqual(errors, [
    ['RangeError', '渲染目标还没有建好：先往里渲染一次再读回'],
    ['Error', '只读浮点附件（FloatType 或 HalfFloatType）'],
    ['RangeError', '附件编号超出渲染目标的附件数'],
    ['RangeError', 'out 必须是长度为 4·w·h 的 Float32Array'],
    ['RangeError', '读回范围必须在渲染目标之内'],
  ]);
  assert.ok(restored);
});

browserTest('两个斜视角、宽画面与俯视的画面几何对照射线求交', `
const projector = createAtlasProjector({ THREE, renderer }, S);
const cases = [
  [views[0], 96, 96], [views[1], 96, 96],
  [{ ...views[0], position: [0.1,0.2,3], dir: [0,0,-1], tanHalf: 0.5, aspect: 1.5 }, 60, 40],
  [{ ...views[0], position: [0,3,0.4], dir: [0,-1,0], tanHalf: 0.5, aspect: 1 }, 48, 48],
];
window.RESULT = cases.map(([view, w, h]) => {
  const gpu = projector.renderScreen(view, w, h), { att0, att1 } = cpuReadback(S, view, w, h);
  const cpu = readScreenGeometry(att0, att1, w, h);
  let labels = 0, distance = 0, normal = 0;
  for (let i = 0; i < cpu.label.length; i++) {
    if (gpu.label[i] !== cpu.label[i]) { labels++; continue; }
    distance = Math.max(distance, Math.abs(gpu.dist[i] - cpu.dist[i]));
    for (let k = 0; k < 3; k++) normal = Math.max(normal, Math.abs(gpu.nrm[3*i + k] - cpu.nrm[3*i + k]));
  }
  return { labels, distance, normal };
});
projector.dispose();
`, rows => {
  assert.equal(rows.length, 4);
  rows.forEach(({ labels, distance, normal }, i) => {
    assert.ok(labels <= (i < 2 ? 30 : 0), String(labels));
    if (i < 2) {
      assert.ok(distance <= 0.01, String(distance));
      assert.ok(normal <= 1e-6, String(normal));
    }
  });
});

browserTest('同一视角重复读回六个通道逐分量一致', `
const projector = createAtlasProjector({ THREE, renderer }, S);
const a = projector.renderScreen(views[0], 96, 96), b = projector.renderScreen(views[0], 96, 96);
window.RESULT = ['pos', 'dist', 'nrm', 'label', 'occlusion', 'rim'].map(key =>
  a[key].length === b[key].length && a[key].every((v, i) => Object.is(v, b[key][i])));
projector.dispose();
`, equal => assert.deepEqual(equal, Array(6).fill(true)));

browserTest('画面真值投射并整合后符合图集真值', `
const projector = createAtlasProjector({ THREE, renderer }, S), guide = buildAtlasGuide(S, { size: 128 }).pages[0];
const obs = views.map(view => {
  const screen = projector.renderScreen(view, 96, 96);
  return projectView(guide, screen, paintTruth(screen), view);
});
window.RESULT = {
  observed: obs.map(o => o.observed), single: obs.map(o => colorErrors(guide, o)),
  merged: colorErrors(guide, consolidateAtlasViews(obs, guide)),
};
projector.dispose();
`, ({ observed, single, merged }) => {
  assert.ok(Math.abs(observed[0] - 4290) <= 43 && Math.abs(observed[1] - 4233) <= 43, String(observed));
  for (const e of [...single, merged]) assert.ok(e.count > 0 && e.max < 0.02, JSON.stringify(e));
  assert.equal(merged.bad, 0);
});

browserTest('渲染后恢复目标、立方体面、层级及清屏设置', `
const projector = createAtlasProjector({ THREE, renderer }, S), other = new THREE.WebGLRenderTarget(2, 2);
renderer.setRenderTarget(other); renderer.setClearColor(0x123456, 0.25); renderer.autoClear = true;
const face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
projector.renderScreen(views[0], 96, 96);
window.RESULT = [renderer.getRenderTarget() === other, renderer.getActiveCubeFace() === face,
  renderer.getActiveMipmapLevel() === mip, renderer.getClearColor(new THREE.Color()).getHex(),
  renderer.getClearAlpha(), renderer.autoClear];
renderer.setRenderTarget(null); other.dispose(); projector.dispose();
`, state => assert.deepEqual(state, [true, true, true, 0x123456, 0.25, true]));

browserTest('投射器验证渲染环境及画幅', `
const projector = createAtlasProjector({ THREE, renderer }, S);
window.RESULT = [
  caught(() => createAtlasProjector({ renderer }, S)),
  caught(() => projector.renderScreen({ ...views[0], aspect: 1.5 }, 60, 41)),
];
projector.dispose();
`, errors => assert.deepEqual(errors, [
  ['TypeError', '需要调用方传入 THREE 和 renderer'],
  ['RangeError', '画面宽必须是正整数，高必须等于 max(1, round(宽 / aspect))'],
]));
