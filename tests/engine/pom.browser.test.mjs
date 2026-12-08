import test from 'node:test';
import assert from 'node:assert/strict';
import { open, HEAD, TAIL } from './lib/browser.mjs';

const page = HEAD + `
import * as THREE from 'three';
import { makeMesh, toGeometry } from '/engine/form/bvh.js';
import { buildIslandAtlas, attachPom, setPomHeight } from '/engine/shade/pom.js';
import { createIdPass } from '/engine/look/ids.js';

const W = 160, H = 120;
function plane(u0, u1) {
  return makeMesh({ verts: [-.5,0,.5, .5,0,.5, .5,0,-.5, -.5,0,-.5], tris: [0,1,2, 0,2,3], uvs: [u0,0, u1,0, u1,1, u0,1] });
}
function surface(u1) {
  const raw = plane(0, u1), geometry = toGeometry(raw, THREE);
  geometry.computeVertexNormals();
  const { vertexIsland, data, size } = buildIslandAtlas(raw, { size: 64 });
  geometry.setAttribute('parallaxIsland', new THREE.BufferAttribute(vertexIsland, 1));
  const mask = new THREE.DataTexture(data, size, size);
  mask.needsUpdate = true;
  return { geometry, mask };
}
function textures() {
  const size = 1024, pixels = size * size;
  const checks = new Uint8Array(4 * pixels), half = new Uint8Array(checks.length), grooves = new Uint8Array(pixels);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, shade = ((x >> 5) + (y >> 5)) & 1 ? 200 : 60;
    checks[4*i] = checks[4*i+1] = checks[4*i+2] = shade;
    checks[4*i+3] = half[4*i+3] = 255;
    half[4*i] = x < 512 ? shade : 255;
    half[4*i+1] = half[4*i+2] = x < 512 ? shade : 0;
    grooves[i] = x % 8 < 3 ? 0 : 255;
  }
  function texture(data, format, mipmaps) {
    const tex = new THREE.DataTexture(data, size, size, format);
    if (format === THREE.RGBAFormat) tex.colorSpace = THREE.SRGBColorSpace;
    if (mipmaps) {
      tex.generateMipmaps = true;
      tex.magFilter = THREE.LinearFilter;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
    }
    tex.needsUpdate = true;
    return tex;
  }
  return {
    checker: texture(checks, THREE.RGBAFormat, true), half: texture(half, THREE.RGBAFormat, false),
    grooves: texture(grooves, THREE.RedFormat, true), deep: texture(new Uint8Array(pixels), THREE.RedFormat, true),
  };
}
function compare(a, b, channels) {
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let k = 0; k < channels; k++) if (a[i+k] !== b[i+k]) { changed++; break; }
  }
  return changed;
}
const sumRgb = a => a.reduce((total, byte, i) => total + (i % 4 === 3 ? 0 : byte), 0);
function redPixels(a) {
  let count = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] > 2 * a[i+1] + 20) count++;
  return count;
}

window.runPom = () => {
  const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(W, H);
  renderer.toneMapping = THREE.NoToneMapping;
  const gl = renderer.getContext(), scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, W/H, .05, 20);
  camera.position.set(0, .45, .75);
  camera.lookAt(0, 0, 0);
  const light = new THREE.DirectionalLight(0xffffff, 2);
  light.position.set(-1, .35, 0);
  scene.add(light, light.target, new THREE.AmbientLight(0xffffff, .3));
  const full = surface(1), left = surface(.5), tex = textures();
  const standard = (map = tex.checker) => new THREE.MeshStandardMaterial({ map, roughness: .8 });
  const mesh = new THREE.Mesh(full.geometry, standard());
  mesh.userData.outline = true;
  scene.add(mesh);
  function render(material) {
    mesh.material = material;
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
    const data = new Uint8Array(4 * W * H);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, data);
    if (gl.getError() !== gl.NO_ERROR) throw new Error('主画面读回失败');
    return data;
  }

  const detail = new Uint8Array(4 * 16 * 16);
  for (let i = 0; i < detail.length; i += 4) detail.set([128,128,255,255], i);
  const map = new THREE.DataTexture(detail, 16, 16);
  map.needsUpdate = true;
  for (const C of [THREE.MeshPhysicalMaterial, THREE.MeshStandardMaterial]) {
    const m = new C({ map: tex.checker, normalMap: map, roughnessMap: map, metalnessMap: map,
      aoMap: map, emissiveMap: map, alphaMap: map, transparent: true });
    if (m.isMeshPhysicalMaterial) m.clearcoat = .5;
    attachPom({ THREE }, m, { islands: full.mask });
    setPomHeight(m, tex.grooves);
    render(m);
  }

  const m = standard(), original = render(m);
  attachPom({ THREE }, m, { islands: full.mask, depth: .03 });
  const noHeight = render(m);
  const zero = standard();
  attachPom({ THREE }, zero, { islands: full.mask, depth: 0 });
  setPomHeight(zero, tex.grooves);
  const noDepth = render(zero);
  setPomHeight(m, tex.grooves);
  const shaded = render(m);
  m.userData.pom.uParallaxShadow.value = 0;
  const lit = render(m);

  const pass = createIdPass(renderer), target = new THREE.WebGLRenderTarget(W, H, {
    type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType),
  });
  function ids() {
    pass.render(scene, camera, target);
    const floats = new Float32Array(4 * W * H);
    renderer.readRenderTargetPixels(target, 0, 0, W, H, floats);
    return new Uint32Array(floats.buffer);
  }
  mesh.material = standard();
  const idsBefore = ids();
  attachPom({ THREE }, mesh.material, { islands: full.mask, depth: .03 });
  setPomHeight(mesh.material, tex.grooves);
  const idsAfter = ids();
  renderer.setRenderTarget(null);
  pass.dispose();
  target.dispose();

  mesh.geometry = left.geometry;
  const half = standard(tex.half), redBefore = redPixels(render(half));
  function redWith(material, mask) {
    attachPom({ THREE }, material, { islands: mask, depth: .1 });
    setPomHeight(material, tex.deep);
    return redPixels(render(material));
  }
  const redMasked = redWith(half, left.mask);
  const all = new Uint8Array(4 * 64 * 64);
  for (let i = 0; i < all.length; i += 4) { all[i] = 1; all[i+3] = 255; }
  const unbounded = new THREE.DataTexture(all, 64, 64);
  unbounded.needsUpdate = true;
  const redControl = redWith(standard(tex.half), unbounded);
  renderer.dispose();
  return {
    noHeight: compare(original, noHeight, 4), noDepth: compare(original, noDepth, 4), shifted: compare(original, shaded, 3),
    idsChanged: compare(idsBefore, idsAfter, 4), visibleIds: idsBefore.filter((v, i) => i % 4 === 0 && v !== 0).length,
    shaded: sumRgb(shaded), lit: sumRgb(lit), redBefore, redMasked, redControl,
  };
};
window.READY = true;` + TAIL;

test('物理材质的视差遮蔽与贴图片边界', async t => {
  const B = await open();
  if (B.skip) return t.skip(B.skip);
  t.after(() => B.close());
  const pg = await B.page('pom', page, { w: 160, h: 120 });
  const errors = [];
  pg.page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await pg.result('READY');
  const r = await pg.page.evaluate(() => window.runPom());
  await t.test('两种物理材质启用全部基础贴图可编译', () => {
    assert.deepEqual(pg.errors, []);
    assert.deepEqual(errors, []);
  });
  await t.test('缺高度与零深度的整帧 RGBA 逐字节一致', () => {
    assert.equal(r.noHeight, 0);
    assert.equal(r.noDepth, 0);
  });
  await t.test('高度场使超过一千个像素的 RGB 改变', () => assert.ok(r.shifted > 1000, String(r.shifted)));
  await t.test('墨线 ID 图有前景且逐位一致', () => {
    assert.ok(r.visibleIds > 0);
    assert.equal(r.idsChanged, 0);
  });
  await t.test('槽壁遮挡使主光照明减弱', () => assert.ok(r.shaded < r.lit, r.shaded + ' / ' + r.lit));
  await t.test('片边阻止采到相邻红片，全开掩码的对照可越界', () => {
    assert.equal(r.redBefore, 0);
    assert.equal(r.redMasked, 0);
    assert.ok(r.redControl >= 1, String(r.redControl));
  });
  t.diagnostic(JSON.stringify(r));
});
