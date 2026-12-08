import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { makeMesh, hashMesh } from '../../engine/form/bvh.js';
import { featherIslandAtlas, buildIslandAtlas, markConvexEdges, attachPom, setPomHeight } from '../../engine/shade/pom.js';

function fnv(array) {
  let h = 0x811c9dc5;
  for (const b of new Uint8Array(array.buffer, array.byteOffset, array.byteLength)) h = Math.imul(h ^ b, 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}
function mask(size, idAt) {
  const data = new Uint8Array(4 * size * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const id = idAt(x, y), i = 4 * (y * size + x);
    data[i] = id & 255;
    data[i + 1] = (id >>> 8) & 255;
    data[i + 2] = (id >>> 16) & 255;
  }
  return data;
}
const D = (out, size, x, y) => out[4 * (y * size + x) + 3] / 17;
const split = () => mask(32, x => x < 16 ? 1 : 2);
const holed = () => mask(20, (x, y) => Number(x + y < 27 && !(x >= 5 && x <= 7 && y >= 5 && y <= 7)));
const solid = () => mask(64, () => 263);
const throws = (fn, type, message) => assert.throws(fn, { name: type.name, message });

test('羽化分别从贴紧的两片边缘起算，保留片号和输入', () => {
  const input = split(), saved = input.slice(), out = featherIslandAtlas(input, 32);
  const half = [0, 1, 2, 3, 4, 5, 6, 7, 7, 6, 5, 4, 3, 2, 1, 0];
  assert.deepEqual(Array.from({ length: 32 }, (_, x) => D(out, 32, x, 16)), [...half, ...half]);
  for (let i = 0; i < out.length; i++) if (i % 4 !== 3) assert.equal(out[i], input[i]);
  assert.deepEqual(input, saved);
  assert.equal(fnv(out), 'c7e6ae25');
});

test('孔洞和斜边的羽化距离逐格保守，宽片在 15 格封顶', () => {
  const input = holed(), out = featherIslandAtlas(input, 20);
  const empty = [];
  for (let i = 0; i < 400; i++) if (!input[4 * i]) empty.push([i % 20, Math.floor(i / 20)]);
  let sum = 0, max = 0;
  for (let y = 0; y < 20; y++) for (let x = 0; x < 20; x++) {
    const d = D(out, 20, x, y);
    assert.ok(d <= Math.min(x, y, 19 - x, 19 - y));
    for (const [u, v] of empty) assert.ok(d <= Math.hypot(x - u, y - v));
    sum += d;
    max = Math.max(max, d);
  }
  assert.deepEqual([sum, max, fnv(out)], [416, 4, 'c22d925e']);
  const wide = featherIslandAtlas(solid(), 64), alpha = wide.filter((_, i) => i % 4 === 3);
  assert.deepEqual([Math.max(...alpha), alpha.filter(a => a === 255).length, D(wide, 64, 3, 16), D(wide, 64, 16, 16), fnv(wide)],
    [255, 1156, 3, 15, '8f314945']);
});

test('掩码校验边长、通道类型与字节数', () => {
  for (const size of [0, 1.5, 8193]) throws(() => featherIslandAtlas([], size), RangeError, '无效的掩码边长');
  for (const data of [new Uint8Array(3), [1, 0, 0, 0]]) throws(() => featherIslandAtlas(data, 1), RangeError, '掩码数据长度不正确');
  assert.deepEqual(featherIslandAtlas(Uint8Array.of(0, 0, 1, 99), 1), Uint8Array.of(0, 0, 1, 0));
});

const tri3 = () => makeMesh({
  verts: [0,0,0, 1,0,0, 1,1,0, 0,0,0, 1,1,0, 0,1,0, 2,0,0, 3,0,0, 2,1,0], tris: [0,1,2, 3,4,5, 6,7,8],
  uvs: [.05,.05, .45,.05, .45,.45, .05,.05, .45,.45, .05,.45, .55,.05, .95,.05, .55,.45],
});
const mirrored = () => makeMesh({
  verts: [0,0,0, 0,1,0, 1,0,0, 5,5,5, 5,6,5, 6,5,5], tris: [0,1,2, 3,4,5], uvs: [.1,.1, .1,.7, .7,.1, .8,.8, .8,.8, .8,.8],
});
function grid(triPart) {
  const verts = [], tris = [], uvs = [];
  for (let j = 0; j <= 4; j++) for (let i = 0; i <= 4; i++) {
    verts.push(i / 4, 0, -j / 4);
    uvs.push(.1 + .8 * i / 4, .1 + .8 * j / 4);
  }
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const a = j * 5 + i;
    tris.push(a, a + 1, a + 6, a, a + 6, a + 5);
  }
  return makeMesh({ verts, tris, uvs, triPart });
}

const idAt = (data, i) => data[i * 4] + 256 * data[i * 4 + 1] + 65536 * data[i * 4 + 2];
function atlas(mesh, size) {
  const saved = hashMesh(mesh), result = buildIslandAtlas(mesh, { size });
  assert.equal(hashMesh(mesh), saved);
  assert.deepEqual(buildIslandAtlas(mesh, { size }), result);
  const { data, triIsland, vertexIsland } = result;
  assert.ok(data instanceof Uint8Array && triIsland instanceof Uint32Array && vertexIsland instanceof Float32Array);
  mesh.tris.forEach((v, i) => assert.equal(vertexIsland[v], triIsland[Math.floor(i / 3)]));
  const counts = Array(result.islands + 1).fill(0);
  for (let i = 0; i < size * size; i++) counts[idAt(data, i)]++;
  const at = (u, v) => idAt(data, size * Math.floor(v * size) + Math.floor(u * size));
  return { ...result, counts, at };
}

test('共角焊接后按面顺序编号，方片对角线两侧连续', () => {
  const a = atlas(tri3(), 64);
  assert.equal(a.islands, 2);
  assert.deepEqual([...a.triIsland], [1, 1, 2]);
  assert.deepEqual([...a.vertexIsland], [1,1,1,1,1,1,2,2,2]);
  assert.deepEqual([a.at(.2,.3), a.at(.3,.2), a.at(.6,.1), a.at(.9,.4), a.at(.5,.5)], [1, 1, 2, 0, 0]);
  assert.deepEqual(a.counts, [3069, 676, 351]);
  assert.equal(fnv(a.data), '78a1bcd9');
});

test('顺时针片可光栅化，零面积片只有编号', () => {
  const a = atlas(mirrored(), 32);
  assert.equal(a.islands, 2);
  assert.deepEqual([...a.triIsland], [1, 2]);
  assert.deepEqual([a.at(.2,.2), a.at(.65,.65), a.at(.8,.8), a.counts[1], fnv(a.data)], [1, 0, 0, 190, '4f8dc44d']);
});

test('索引网格跨部件仍共用片号，重叠片由后画的面覆盖', () => {
  const a = atlas(grid(), 16);
  assert.deepEqual([a.islands, a.counts[1], a.data.filter((_, i) => i % 4 === 3).reduce((x, y) => x + y), fnv(a.data)], [1, 144, 3740, 'fa5e90fd']);
  assert.deepEqual(buildIslandAtlas(grid(new Uint16Array(32).fill(1, 16)), { size: 16 }), buildIslandAtlas(grid(), { size: 16 }));
  const mesh = makeMesh({
    verts: [0,0,0, 1,0,0, 0,1,0, 0,0,1, 1,0,1, 0,1,1, 2,2,2], tris: [0,1,2, 3,4,5],
    uvs: [0,0, 1,0, 0,1, 0,0, 1,0, 0,1, 0,0],
  });
  const b = atlas(mesh, 4);
  assert.equal(b.at(.25,.25), 2);
  assert.equal(b.vertexIsland[6], 0);
  throws(() => buildIslandAtlas({}), RangeError, '需要贴图坐标');
  throws(() => buildIslandAtlas(mesh, { size: 0 }), RangeError, '无效的掩码边长');
});

const faces = [[0,2,3,1], [4,5,7,6], [0,1,5,4], [2,6,7,3], [0,4,6,2], [1,3,7,5]];
const corners = (a, b, c, d) => [a, b, c, a, c, d];
const xyz = (i, s) => [(i & 1) * s, ((i >> 1) & 1) * s, (i >> 2) * s];
const cube = s => makeMesh({ verts: Array.from({ length: 8 }, (_, i) => xyz(i, s)).flat(), tris: faces.flatMap(f => corners(...f)) });
function cube24() {
  return makeMesh({ verts: faces.flatMap(f => f.flatMap(i => xyz(i, 1))), tris: faces.flatMap((_, i) => corners(4*i, 4*i+1, 4*i+2, 4*i+3)) });
}
function inside() {
  const mesh = cube24();
  for (let i = 0; i < mesh.tris.length; i += 3) [mesh.tris[i+1], mesh.tris[i+2]] = [mesh.tris[i+2], mesh.tris[i+1]];
  return mesh;
}
const twoQuads = (a, b) => makeMesh({ verts: [...a, ...b], tris: [0,1,2, 0,2,3, 4,5,6, 4,6,7] });
const top = [0,1,1, 1,1,1, 1,1,0, 0,1,0], side = [1,1,1, 1,0,1, 1,0,0, 1,1,0];
const floor = [0,0,1, 1,0,1, 1,0,0, 0,0,0], wall = [1,0,1, 1,1,1, 1,1,0, 1,0,0];
const c30 = Math.cos(Math.PI / 6), s30 = Math.sin(Math.PI / 6);
const tilt = [1,1,1, 1+c30,1-s30,1, 1+c30,1-s30,0, 1,1,0];
const fins = () => makeMesh({
  verts: [0,0,0, 0,0,1, 1,0,0, 1,0,1, -.5,.8,0, -.5,.8,1, -.5,-.8,0, -.5,-.8,1], tris: [0,2,3, 0,3,1, 0,1,5, 0,5,4, 1,0,6, 1,6,7],
});

test('立方体焊接得到十二条凸棱，逐角距离以米计', () => {
  for (const mesh of [cube(1), cube24()]) {
    const before = hashMesh(mesh), { hard, found, edge } = markConvexEdges(mesh);
    assert.equal(hashMesh(mesh), before);
    assert.equal(found, 12);
    assert.deepEqual([...hard], [5,3,5,3,5,3,5,3,5,3,5,3]);
    assert.deepEqual([...edge.subarray(0, 9)], [1,10,0, 0,10,0, 0,10,1]);
    assert.equal(fnv(edge), 'f9c53845');
  }
  assert.deepEqual([...markConvexEdges(cube(2)).edge.subarray(0, 9)], [2,10,0, 0,10,0, 0,10,2]);
  assert.equal(markConvexEdges(inside()).found, 0);
});

test('凸棱区分折角、凹角、开口边与非流形边', () => {
  for (const mesh of [twoQuads(top, side), twoQuads(top, tilt)]) {
    const { found, hard } = markConvexEdges(mesh, { angleDeg: 20 });
    assert.equal(found, 1);
    assert.deepEqual([...hard], [1,0,0,2]);
  }
  assert.equal(markConvexEdges(twoQuads(top, side)).found, 1);
  for (const mesh of [twoQuads(floor, wall), twoQuads(top, tilt), fins()]) assert.equal(markConvexEdges(mesh).found, 0);
  for (const angleDeg of [0, 180, NaN, -5]) throws(() => markConvexEdges(cube(1), { angleDeg }), RangeError, '无效的折角');
});

const standard = () => new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
const islands = () => new THREE.DataTexture(new Uint8Array(4), 1, 1);
const attach = (m, opts) => attachPom({ THREE }, m, { islands: islands(), ...opts });
const shaderOf = name => {
  const { vertexShader, fragmentShader } = THREE.ShaderLib[name];
  return { vertexShader, fragmentShader, uniforms: {}, defines: {} };
};
function compile(material, renderer = null) {
  const shader = shaderOf(material.isMeshPhysicalMaterial ? 'physical' : 'standard');
  material.onBeforeCompile(shader, renderer);
  return shader;
}
const libraries = [shaderOf('standard'), shaderOf('physical')], chunks = { ...THREE.ShaderChunk };
test.after(() => {
  assert.deepEqual([shaderOf('standard'), shaderOf('physical')], libraries);
  assert.deepEqual({ ...THREE.ShaderChunk }, chunks);
  assert.deepEqual(compile(standard()), libraries[0]);
});

test('两种物理材质仅偏移八处贴图读取，保持顶点与间接光路径', () => {
  const reads = [
    'texture2D( map, vMapUv', 'texture2D( alphaMap, vAlphaMapUv', 'texture2D( roughnessMap, vRoughnessMapUv',
    'texture2D( metalnessMap, vMetalnessMapUv', 'normal = texture2D( normalMap, vNormalMapUv',
    'vec3 mapN = texture2D( normalMap, vNormalMapUv', 'texture2D( emissiveMap, vEmissiveMapUv', 'texture2D( aoMap, vAoMapUv',
  ];
  for (const m of [standard(), new THREE.MeshPhysicalMaterial({ map: new THREE.Texture() })]) {
    const texture = islands(), before = compile(m);
    attach(m, { islands: texture });
    const sh = compile(m), fs = sh.fragmentShader;
    assert.equal(fs.split('+ parallaxShift )').length - 1, 8);
    for (const read of reads) assert.ok(fs.includes(read + ' + parallaxShift )'), read);
    assert.ok(fs.includes('#include <lights_fragment_maps>') && fs.includes('#include <lights_fragment_end>'));
    const start = fs.indexOf('vec2 parallaxShift = vec2( 0.0 );');
    assert.ok(start >= 0 && start < fs.indexOf(reads[0] + ' + parallaxShift )'));
    assert.equal(fs.split('directLight.color *= pomShadow( directLight.direction );').length - 1, 1);
    assert.doesNotMatch(fs, /gl_FragDepth|\bdiscard\b/);
    assert.equal(sh.vertexShader.replace('\nattribute float parallaxIsland;\nflat varying float vParallaxIsland;', '')
      .replace('\nvParallaxIsland = parallaxIsland;', ''), before.vertexShader);
    assert.equal(sh.uniforms.uParallaxIslands.value, texture);
    assert.equal(sh.uniforms.uParallaxHeight, m.userData.pom.uParallaxHeight);
  }
});

test('原钩子先执行，缓存键保留原钩子的身份', () => {
  const a = standard(), b = standard(), custom = standard(), renderer = {};
  let calls = 0;
  custom.onBeforeCompile = function (shader, r) {
    calls++;
    assert.equal(this, custom);
    assert.equal(r, renderer);
    assert.equal(shader.uniforms.uParallaxReady, undefined);
    shader.fragmentShader += '\n// earlier';
  };
  for (const m of [a, b, custom]) {
    const k0 = m.customProgramCacheKey(), version = m.version;
    attach(m);
    assert.ok(m.customProgramCacheKey().startsWith(k0 + '|'));
    assert.equal(m.version, version + 1);
  }
  assert.equal(calls, 0);
  const patched = compile(custom, renderer);
  assert.equal(calls, 1);
  assert.ok(patched.fragmentShader.endsWith('// earlier'));
  for (const name of ['Height','Ready','Shadow','Depth','Islands']) assert.ok(patched.uniforms['uParallax' + name]);
  assert.equal(a.customProgramCacheKey(), b.customProgramCacheKey());
  assert.notEqual(a.customProgramCacheKey(), custom.customProgramCacheKey());
});

test('按顺序拒绝不适配的材质、坐标、纹理过滤和参数', () => {
  throws(() => attachPom(null, null), TypeError, 'attachPom 需要调用方传入 { THREE }');
  for (const C of [THREE.MeshToonMaterial, THREE.MeshBasicMaterial]) {
    const m = new C({ map: new THREE.Texture() });
    throws(() => attach(m), TypeError, '视差贴图只支持 MeshStandardMaterial / MeshPhysicalMaterial（收到 ' + m.type + '）');
  }
  const used = standard();
  attach(used);
  throws(() => attach(used), Error, '这个材质已经挂过视差贴图');
  throws(() => attach(new THREE.MeshStandardMaterial()), RangeError, '视差贴图需要材质带 map');
  for (const [name, change] of [
    ['aoMap', t => { t.channel = 1; }], ['normalMap', t => t.repeat.set(2, 2)], ['map', t => t.offset.set(.1, 0)],
    ['alphaMap', t => { t.matrixAutoUpdate = false; }], ['emissiveMap', t => { t.rotation = 1; }],
  ]) {
    const m = standard();
    m[name] = new THREE.Texture();
    change(m[name]);
    throws(() => attach(m), RangeError, name + ' 的贴图坐标和视差不一致：要与 map 同一通道，且不带 offset / repeat / rotation');
  }
  throws(() => attach(standard(), { islands: null }), TypeError, '需要贴图片掩码纹理 islands');
  for (const param of [{ magFilter: THREE.LinearFilter }, { minFilter: THREE.LinearFilter }, { generateMipmaps: true }, { flipY: true }]) {
    throws(() => attach(standard(), { islands: Object.assign(islands(), param) }), RangeError, '贴图片掩码纹理要用最近邻过滤、不生成多级、flipY 为 false');
  }
  for (const depth of [-1, Infinity]) throws(() => attach(standard(), { depth }), RangeError, '无效的视差深度');
  for (const shadow of [1.5, NaN]) throws(() => attach(standard(), { shadow }), RangeError, '无效的自阴影强度');
});

test('模板和块锚点缺失或重复时挂载立即失败，材质保持原状', () => {
  const template = THREE.ShaderLib.standard;
  for (const [name, anchor] of [
    [null, '#include <roughnessmap_fragment>'], ['lights_fragment_begin', 'getDirectionalLightInfo( directionalLight, directLight );'],
    ['aomap_fragment', 'texture2D( aoMap, vAoMapUv )'],
  ]) {
    for (const duplicate of [false, true]) {
      const change = s => s.replace(anchor, duplicate ? anchor + '\n' + anchor : '');
      const fake = name ? { ...THREE, ShaderChunk: { ...chunks, [name]: change(chunks[name]) } }
        : { ...THREE, ShaderLib: { ...THREE.ShaderLib, standard: { ...template, fragmentShader: change(template.fragmentShader) } } };
      const m = standard(), original = m.onBeforeCompile, version = m.version;
      const text = (duplicate ? '着色器锚点不唯一「' : '着色器锚点缺失「') + anchor + '」';
      assert.throws(() => attachPom({ THREE: fake }, m, { islands: islands() }), e => e.name === 'ShaderPatchError' && e.message.includes(text));
      assert.equal(m.userData.pom, undefined);
      assert.equal(m.onBeforeCompile, original);
      assert.equal(m.version, version);
    }
  }
});

test('高度替换只更新现有 uniform，失败时保留已生效的高度', () => {
  const m = standard();
  throws(() => setPomHeight(m, null), Error, '先 attachPom 再设高度图');
  attach(m);
  const { uniforms } = compile(m), version = m.version;
  assert.equal(uniforms.uParallaxHeight.value, null);
  assert.equal(uniforms.uParallaxReady.value, 0);
  assert.equal(uniforms.uParallaxDepth.value, .025);
  assert.equal(uniforms.uParallaxShadow.value, .8);
  throws(() => setPomHeight(m, {}), TypeError, '高度图要是纹理或 null');
  throws(() => setPomHeight(m, Object.assign(islands(), { colorSpace: THREE.SRGBColorSpace })), RangeError, '高度图必须是线性数据（colorSpace 为 NoColorSpace）');
  const direction = '高度图的方向或变换要和 map 一致（flipY 相同，不带 offset / repeat / rotation）';
  const height = new THREE.DataTexture(Uint8Array.of(255), 1, 1, THREE.RedFormat);
  throws(() => setPomHeight(m, height), RangeError, direction);
  m.map = islands();
  setPomHeight(m, height);
  const bad = islands();
  bad.repeat.set(2, 1);
  throws(() => setPomHeight(m, bad), RangeError, direction);
  assert.equal(uniforms.uParallaxHeight.value, height);
  assert.equal(m.userData.pom.uParallaxReady.value, 1);
  setPomHeight(m, null);
  assert.equal(uniforms.uParallaxHeight.value, null);
  assert.equal(uniforms.uParallaxReady.value, 0);
  assert.equal(m.version, version);
});

import { createMaterialPageLod } from '../../engine/shade/pom.js';

function tex(name) {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.name = name;
  t.userData.disposals = 0;
  t.userData.closes = 0;
  t.addEventListener('dispose', () => { t.userData.disposals++; });
  t.image.close = () => { t.userData.closes++; };
  return t;
}
const plainMat = () => new THREE.MeshStandardMaterial({ map: tex('init') });
function pomMat() {
  const m = plainMat();
  attachPom({ THREE }, m, { islands: tex('isl') });
  return m;
}
const pageMaps = (p, level) => ({ map: tex('m' + p + level), normalMap: tex('n' + p + level), heightMap: tex('h' + p + level) });
const view = (...pairs) => ({ pixelsPerMetre: 600, hits: pairs.map(([page, distance]) => ({ page, distance })) });
const transfers = (log = []) => ({ upload: t => log.push('up:' + t.name), nextFrame: async () => { log.push('frame'); } });
function checkMaps(material, { map, normalMap = null, heightMap = null }) {
  assert.equal(material.map, map);
  assert.equal(material.normalMap, normalMap);
  if (material.userData.pom) {
    assert.equal(material.userData.pom.uParallaxHeight.value, heightMap);
    assert.equal(material.userData.pom.uParallaxReady.value, heightMap ? 1 : 0);
  }
}
function checkReleased(maps, count) {
  for (const t of Object.values(maps)) assert.deepEqual([t.userData.disposals, t.userData.closes], [count, count], t.name);
}

test('半秒量一次需求，高清三图传完同帧切换，预算挤占先退回低清', async () => {
  const pages = [0, 1, 2].map(p => ({ material: pomMat(), low: pageMaps(p, 'L') }));
  const high = [0, 1, 2].map(p => pageMaps(p, 'H')), log = [], frames = transfers(log);
  const versions = pages.map(({ material }) => material.version);
  const lod = createMaterialPageLod({ pages, budget: 1, load: async p => high[p], ...frames,
    upload(t) {
      const p = high.findIndex(maps => Object.values(maps).includes(t));
      checkMaps(pages[p].material, pages[p].low);
      if (p === 1) checkReleased(high[0], 1);
      frames.upload(t);
    },
  });
  for (const { material, low } of pages) checkMaps(material, low);
  assert.equal(lod.update(.3, view([0, 2])), null);
  assert.deepEqual(lod.status().need, Float64Array.of(0, 0, 0));
  const first = lod.update(.3, view([0, 2], [1, 100]));
  assert.ok(first instanceof Promise);
  assert.equal(lod.status().loading, true);
  assert.deepEqual(lod.status().need, Float64Array.of(300, 6, 0));
  await first;
  assert.deepEqual(log, ['up:m0H','frame','up:n0H','frame','up:h0H']);
  assert.deepEqual(lod.status().state, ['high','low','low']);
  checkMaps(pages[0].material, high[0]);
  for (const expected of [240, 192, 153.6, 122.88]) {
    assert.equal(lod.update(.5, view([1, 4])), null);
    assert.ok(Math.abs(lod.status().need[0] - expected) < 1e-9);
    assert.equal(lod.status().need[1], 150);
  }
  const second = lod.update(.5, view([1, 4]));
  assert.ok(second instanceof Promise);
  assert.ok(Math.abs(lod.status().need[0] - 98.304) < 1e-9);
  assert.deepEqual(lod.status().state, ['high','low','low']);
  checkMaps(pages[0].material, high[0]);
  await second;
  checkMaps(pages[0].material, pages[0].low);
  checkReleased(high[0], 1);
  assert.deepEqual(lod.status().state, ['low','high','low']);
  checkMaps(pages[1].material, high[1]);
  lod.dispose();
  lod.dispose();
  checkReleased(high[1], 1);
  for (const [p, { material, low }] of pages.entries()) {
    checkMaps(material, low);
    checkReleased(low, 0);
    assert.equal(material.version, versions[p]);
  }
});

test('高清缺高度时沿用低清高度；载入和法线校验失败只清零对应页', async () => {
  const pages = [
    { material: pomMat(), low: { map: tex('m0L'), heightMap: tex('h0L') } },
    { material: pomMat(), low: { map: tex('m1L') } }, { material: plainMat(), low: { map: tex('m2L') } },
  ];
  const high = [{ map: tex('m0H') }, { map: tex('m1H'), normalMap: tex('n1H') }];
  const requests = [], log = [];
  const lod = createMaterialPageLod({ pages, budget: 3, ...transfers(log), load: async p => {
    requests.push(p);
    if (p === 2) throw new Error('网络错误');
    return high[p];
  } });
  checkMaps(pages[1].material, pages[1].low);
  await lod.update(.5, view([0, 1], [1, 3], [2, 2]));
  const state = ['high','low','low'];
  assert.deepEqual(lod.status(), { state, need: Float64Array.of(600, 200, 300), loading: false, errors: [null,null,null] });
  checkMaps(pages[0].material, { ...high[0], heightMap: pages[0].low.heightMap });
  await lod.update(.5, view());
  assert.deepEqual(lod.status(), { state, need: Float64Array.of(480, 160, 0), loading: false, errors: [null,null,'网络错误'] });
  await lod.update(.5, view());
  assert.deepEqual(lod.status(), { state, need: Float64Array.of(384, 0, 0), loading: false,
    errors: [null, '第 1 页低清没有法线贴图，高清也不能带', '网络错误'] });
  assert.deepEqual(requests, [0, 2, 1]);
  assert.deepEqual(log, ['up:m0H']);
  checkMaps(pages[1].material, pages[1].low);
  checkReleased(high[1], 1);
  lod.dispose();
  checkReleased(pages[0].low, 0);
});

test('等待载入时仍量需求；中途释放后收到的高清图全部回收', async () => {
  for (const stop of [false, true]) {
    const pages = [0, 1].map(p => ({ material: pomMat(), low: pageMaps(p, 'L') }));
    const high = pageMaps(0, 'H'), gate = Promise.withResolvers(), calls = [];
    const lod = createMaterialPageLod({ pages, ...transfers(), load: p => { calls.push(p); return gate.promise; } });
    const pending = lod.update(.5, view([0, 2]));
    assert.equal(lod.update(.5, view([1, 0])), null);
    assert.deepEqual(calls, [0]);
    assert.deepEqual(lod.status().need, Float64Array.of(240, 1200));
    if (stop) lod.dispose();
    gate.resolve(high);
    await pending;
    assert.equal(lod.status().loading, false);
    if (stop) {
      assert.deepEqual(lod.status().state, ['low', 'low']);
      assert.deepEqual(lod.status().errors, ['已释放', null]);
      assert.equal(lod.status().need[0], 0);
      assert.equal(lod.update(.5, view([0, 1])), null);
      checkMaps(pages[0].material, pages[0].low);
    } else {
      checkMaps(pages[0].material, high);
      assert.deepEqual(lod.status().state, ['high','low']);
      lod.dispose();
    }
    checkReleased(high, 1);
    checkReleased(pages[0].low, 0);
  }
});

test('高清各通道在上传之前一起校验，失败后可用新命中重新升级', async () => {
  const wrongMap = '第 0 页高清 map 的色彩空间、flipY 或通道和低清不同';
  for (const [change, error] of [
    [h => { delete h.map; }, '第 0 页的高清贴图缺 map'],
    [h => { h.map.flipY = true; }, wrongMap],
    [h => { h.map.colorSpace = THREE.SRGBColorSpace; }, wrongMap],
    [h => { h.map.channel = 1; }, wrongMap],
    [h => { h.normalMap.channel = 1; }, '第 0 页高清法线贴图的色彩空间、flipY 或通道和低清不同'],
    [h => { h.heightMap.colorSpace = THREE.SRGBColorSpace; }, '高度图必须是线性数据（colorSpace 为 NoColorSpace）'],
  ]) {
    const page = { material: pomMat(), low: pageMaps(0, 'L') }, log = [], bad = pageMaps(0, 'H');
    change(bad);
    let next = bad;
    const lod = createMaterialPageLod({ pages: [page], ...transfers(log), load: async () => next });
    await lod.update(.5, view([0, 1]));
    checkMaps(page.material, page.low);
    checkReleased(bad, 1);
    assert.deepEqual(log, []);
    assert.deepEqual(lod.status(), { state: ['low'], need: Float64Array.of(0), loading: false, errors: [error] });
    next = pageMaps(0, 'H');
    await lod.update(.5, view([0, 1]));
    checkMaps(page.material, next);
    assert.deepEqual(lod.status().errors, [null]);
    lod.dispose();
  }
  const low = { map: tex('m0L') }, high = { map: tex('m0H'), heightMap: tex('h0H') };
  const lod = createMaterialPageLod({ pages: [{ material: plainMat(), low }], load: async () => high, ...transfers() });
  await lod.update(.5, view([0, 1]));
  assert.deepEqual(lod.status().errors, ['第 0 页给了高度图，但材质没有挂视差贴图']);
  checkReleased(high, 1);
});

test('传图或等帧失败时三图仍为低清，已暂存的高清图全部释放', async () => {
  for (const stage of ['upload', 'nextFrame']) {
    const page = { material: pomMat(), low: pageMaps(0, 'L') }, high = pageMaps(0, 'H');
    const lod = createMaterialPageLod({ pages: [page], load: async () => high, ...transfers(),
      [stage]: async () => { throw new Error('传图中断'); },
    });
    await lod.update(.5, view([0, 1]));
    assert.deepEqual(lod.status(), { state: ['low'], need: Float64Array.of(0), loading: false, errors: ['传图中断'] });
    checkMaps(page.material, page.low);
    checkReleased(high, 1);
    checkReleased(page.low, 0);
  }
});

test('页号打破同需求平局，恰好达到挤占倍率可升级，状态返回副本', async () => {
  const pages = [0,1,2].map(p => ({ material: plainMat(), low: { map: tex('m' + p + 'L') } }));
  const calls = [], lod = createMaterialPageLod({ pages, budget: 2, ...transfers(), load: async p => {
    calls.push(p);
    return { map: tex('m' + p + 'H') };
  } });
  assert.equal(lod.update(.5, view([2, 50])), null);
  const tie = view([1, 6], [0, 6], [1, 100]);
  await lod.update(.5, tie);
  await lod.update(.5, tie);
  const copy = lod.status();
  copy.state.fill('low');
  copy.errors.fill('改动');
  copy.need.fill(0);
  assert.deepEqual(lod.status().state, ['high','high','low']);
  assert.deepEqual(lod.status().errors, [null,null,null]);
  assert.equal(lod.status().need[0], 100);
  await lod.update(.5, view([2, 4], [1, 6], [0, 6]));
  assert.deepEqual(calls, [0,1,2]);
  assert.deepEqual(lod.status().state, ['low','high','high']);
  lod.dispose();
});

test('低清常驻，即使高清复用低清纹理或位图', async () => {
  const low = pageMaps(0, 'L'), high = { map: tex('m0H'), normalMap: low.normalMap };
  high.map.image = low.map.image;
  const page = { material: pomMat(), low };
  const lod = createMaterialPageLod({ pages: [page], load: async () => high, ...transfers() });
  await lod.update(.5, view([0, 1]));
  lod.dispose();
  checkMaps(page.material, low);
  assert.equal(high.map.userData.disposals, 1);
  checkReleased(low, 0);
});

test('构造和逐帧量需求按规定顺序报错，预算为零仍记录命中', () => {
  const options = { load: async () => ({ map: tex('mH') }), ...transfers() };
  const pages = [0,1,2].map(p => ({ material: plainMat(), low: { map: tex('m' + p + 'L') } }));
  for (const value of [undefined, [], {}]) throws(() => createMaterialPageLod({ pages: value }), RangeError, '需要至少一页');
  for (const name of ['load','upload','nextFrame']) {
    throws(() => createMaterialPageLod({ pages, ...options, [name]: null }), TypeError, '需要 load、upload、nextFrame 三个函数');
  }
  for (const budget of [-1, 1.2, Infinity]) throws(() => createMaterialPageLod({ pages, ...options, budget }), RangeError, '无效的高清页预算');
  for (const page of [null, { low: pages[0].low }, { material: plainMat(), low: {} }]) {
    throws(() => createMaterialPageLod({ pages: [pages[0], page], ...options }), TypeError, '第 1 页缺 material 或 low.map');
  }
  const heightMap = Object.assign(tex('hL'), { colorSpace: THREE.SRGBColorSpace });
  const bad = { material: plainMat(), low: { map: tex('mL'), heightMap } };
  throws(() => createMaterialPageLod({ pages: [bad], ...options }), TypeError, '第 0 页给了高度图，但材质没有挂视差贴图');
  bad.material = pomMat();
  const init = pages[0].material.map;
  throws(() => createMaterialPageLod({ pages: [pages[0], bad], ...options }), RangeError, '高度图必须是线性数据（colorSpace 为 NoColorSpace）');
  assert.equal(pages[0].material.map, init);
  const lod = createMaterialPageLod({ pages, budget: 0, ...options });
  throws(() => lod.update(-1), RangeError, '无效的时间步长');
  throws(() => lod.update(.5, { pixelsPerMetre: 0 }), RangeError, '无效的每米像素数');
  for (const hits of [{}, [null], [{ page: 3 }], [{ page: .5 }]]) {
    throws(() => lod.update(.5, { pixelsPerMetre: 600, hits }), RangeError, '命中的页号无效');
  }
  throws(() => lod.update(.5, view([1, 1], [0, NaN])), RangeError, '命中的距离无效');
  assert.deepEqual(lod.status().need, Float64Array.of(0, 0, 0));
  assert.equal(lod.update(.5, view([1, 0])), null);
  assert.deepEqual(lod.status().need, Float64Array.of(0, 1200, 0));
});

test('预算满时换页先载入新页再淘汰旧页，两页共用的位图换页中不关闭', async () => {
  const pages = [0, 1, 2].map(p => ({ material: plainMat(), low: { map: tex('m' + p + 'L') } }));
  const high = [0, 1, 2].map(p => ({ map: tex('m' + p + 'H') }));
  const shared = high[0].map.image, closes = () => high[0].map.userData.closes;
  high[1].map.image = shared;
  const seen = [];
  const lod = createMaterialPageLod({ pages, budget: 1, load: async p => high[p], ...transfers(),
    upload(t) { seen.push([t.name, closes()]); },
  });
  await lod.update(.5, view([0, 1]));
  await lod.update(.5, view([1, .5]));
  assert.deepEqual(lod.status().state, ['low', 'high', 'low']);
  assert.equal(pages[1].material.map.image, shared);
  assert.equal(closes(), 0);
  assert.equal(high[0].map.userData.disposals, 1);
  await lod.update(.5, { pixelsPerMetre: 6000, hits: [{ page: 2, distance: 1 }] });
  assert.deepEqual(lod.status().state, ['low', 'low', 'high']);
  assert.equal(closes(), 1);
  assert.deepEqual(seen, [['m0H', 0], ['m1H', 0], ['m2H', 1]]);
  lod.dispose();
  assert.equal(closes(), 1);
});

test('预算满时新页载入失败，旧高清页保留且资源不释放', async () => {
  const pages = [0, 1].map(p => ({ material: pomMat(), low: pageMaps(p, 'L') }));
  const high = pageMaps(0, 'H');
  const lod = createMaterialPageLod({ pages, budget: 1, ...transfers(), load: async p => {
    if (p === 1) throw new Error('网络错误');
    return high;
  } });
  await lod.update(.5, view([0, 1]));
  await lod.update(.5, view([1, .5]));
  assert.deepEqual(lod.status().state, ['high', 'low']);
  assert.deepEqual(lod.status().errors, [null, '网络错误']);
  checkMaps(pages[0].material, high);
  checkReleased(high, 0);
  lod.dispose();
  checkReleased(high, 1);
});

test('上传第一张时释放，其余贴图不再上传并全部回收', async () => {
  const page = { material: pomMat(), low: pageMaps(0, 'L') }, high = pageMaps(0, 'H');
  const gate = Promise.withResolvers(), log = [];
  const lod = createMaterialPageLod({ pages: [page], load: async () => high, ...transfers(log),
    upload(t) { log.push('up:' + t.name); return gate.promise; },
  });
  const pending = lod.update(.5, view([0, 1]));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(log, ['up:m0H']);
  lod.dispose();
  gate.resolve();
  await pending;
  assert.deepEqual(log, ['up:m0H', 'frame']);
  assert.deepEqual(lod.status().errors, ['已释放']);
  checkMaps(page.material, page.low);
  checkReleased(high, 1);
});
