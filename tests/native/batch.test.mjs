// 多级简化与资产桥批处理：几何量直接从输出访问器复算。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, writeFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { buildLod, processOne, runBatch } from '../../engine/native/bridge/batch.mjs';
import { QUANT_EXT, parseGlb, readAccessor } from '../../engine/native/bridge/quantize.mjs';
import { validateGLBBuffer } from '../../engine/native/bridge/validate.mjs';
import { exportModels } from '../../engine/native/bridge/export.mjs';
import { prepare } from '../../engine/native/prepare.mjs';
import { browserOk } from '../ci/browser.mjs';
const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const types = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const float = (type, data) => ({ type, componentType: 5126, data });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pad = n => (4 - n % 4) % 4;

function glb(json, bin) {
  function chunk(bytes, tag, fill) {
    const header = Buffer.alloc(8);
    header.writeUInt32LE(bytes.length + pad(bytes.length));
    header.write(tag, 4);
    return Buffer.concat([header, bytes, Buffer.alloc(pad(bytes.length), fill)]);
  }
  const header = Buffer.from([103, 108, 84, 70, 2, 0, 0, 0, 0, 0, 0, 0]);
  const parts = [header, chunk(Buffer.from(JSON.stringify(json)), 'JSON', 32)];
  if (bin.length) parts.push(chunk(bin, 'BIN\0', 0));
  header.writeUInt32LE(parts.reduce((n, b) => n + b.length, 0), 8);
  return Buffer.concat(parts);
}

function scene({ meshes, nodes, skins, animations, images, extensionsUsed, materials }) {
  const parts = [], bufferViews = [], accessors = [];
  let offset = 0;
  function view(data, fields) {
    const gap = pad(offset);
    parts.push(Buffer.alloc(gap), data);
    const index = bufferViews.push({ buffer: 0, byteOffset: offset + gap, byteLength: data.length, ...fields }) - 1;
    offset += gap + data.length;
    return index;
  }
  function put(spec, target) {
    const { type, componentType } = spec, values = new types[componentType](spec.data);
    const n = size[type], count = values.length / n, width = n * values.BYTES_PER_ELEMENT;
    const stride = width + (target === 34962 ? pad(width) : 0);
    const data = Buffer.alloc(stride * count);
    const write = { 5120: 'writeInt8', 5121: 'writeUInt8', 5122: 'writeInt16LE', 5123: 'writeUInt16LE', 5125: 'writeUInt32LE', 5126: 'writeFloatLE' }[componentType];
    for (let i = 0; i < values.length; i++) data[write](values[i], Math.floor(i / n) * stride + i % n * values.BYTES_PER_ELEMENT);
    const bufferView = view(data, { ...(stride !== width && { byteStride: stride }), ...(target && { target }) });
    const accessor = { bufferView, componentType, count, type, ...(spec.normalized && { normalized: true }) };
    if (spec.minmax) {
      accessor.min = Array(n).fill(count ? Infinity : 0);
      accessor.max = Array(n).fill(count ? -Infinity : 0);
      values.forEach((v, i) => {
        accessor.min[i % n] = Math.min(accessor.min[i % n], v);
        accessor.max[i % n] = Math.max(accessor.max[i % n], v);
      });
    }
    return accessors.push(accessor) - 1;
  }
  const attributes = attrs => Object.fromEntries(Object.entries(attrs).map(([k, v]) =>
    [k, typeof v === 'number' ? v : put({ ...v, minmax: k === 'POSITION' }, 34962)]));
  const children = new Set(nodes.flatMap(n => n.children ?? []));
  const json = { asset: { version: '2.0' }, ...(extensionsUsed && { extensionsUsed }), scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i).filter(i => !children.has(i)) }], nodes,
    meshes: meshes.map(({ name, primitives }) => ({ ...(name !== undefined && { name }), primitives: primitives.map(p => {
      const out = { attributes: attributes(p.attributes) };
      if (p.indices !== undefined) out.indices = typeof p.indices === 'number' ? p.indices : put({ type: 'SCALAR', ...p.indices }, 34963);
      if (p.targets) out.targets = p.targets.map(attributes);
      if (p.mode !== undefined) out.mode = p.mode;
      return { ...out, material: 0 };
    }) })),
    materials: materials ?? [{ name: 'm', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }] };
  if (skins) json.skins = skins.map(s => ({ joints: s.joints, inverseBindMatrices: put(float('MAT4', s.ibm)) }));
  if (animations) json.animations = animations.map(a => ({ name: a.name, channels: a.channels, samplers: a.samplers.map(s => ({
    input: put({ ...float('SCALAR', s.input), minmax: true }), output: put(float(s.type, s.output)), interpolation: 'LINEAR',
  })) }));
  if (images) {
    json.images = images.map(bytes => ({ bufferView: view(bytes), mimeType: 'image/png' }));
    json.textures = images.map((_, source) => ({ source }));
  }
  const bin = Buffer.concat([...parts, Buffer.alloc(pad(offset))]);
  return glb({ ...json, accessors, bufferViews, buffers: [{ byteLength: bin.length }] }, bin);
}

function icosphere(level) {
  const t = (1+Math.sqrt(5))/2, pos = [];
  function add(x,y,z) {
    const len = Math.hypot(x,y,z);
    pos.push(x/len, y/len, z/len);
    return pos.length/3-1;
  }
  for (const v of [[-1,t,0],[1,t,0],[-1,-t,0],[1,-t,0],[0,-1,t],[0,1,t],
    [0,-1,-t],[0,1,-t],[t,0,-1],[t,0,1],[-t,0,-1],[-t,0,1]]) add(...v);
  let tris = [0,11,5, 0,5,1, 0,1,7, 0,7,10, 0,10,11, 1,5,9, 5,11,4, 11,10,2, 10,7,6, 7,1,8,
    3,9,4, 3,4,2, 3,2,6, 3,6,8, 3,8,9, 4,9,5, 2,4,11, 6,2,10, 8,6,7, 9,8,1];
  for (let l = 0; l < level; l++) {
    const cache = new Map(), next = [];
    function mid(a,b) {
      const key = Math.min(a,b) + ':' + Math.max(a,b);
      if (!cache.has(key)) cache.set(key, add(pos[3*a]+pos[3*b], pos[3*a+1]+pos[3*b+1], pos[3*a+2]+pos[3*b+2]));
      return cache.get(key);
    }
    for (let i = 0; i < tris.length; i += 3) {
      const a = tris[i], b = tris[i+1], c = tris[i+2], ab = mid(a,b), bc = mid(b,c), ca = mid(c,a);
      next.push(a,ab,ca, b,bc,ab, c,ca,bc, ab,bc,ca);
    }
    tris = next;
  }
  return { pos, tris };
}
const f32 = (data, type = 'VEC3') => float(type, data);
const up = (s,t) => s.pos[3*s.tris[3*t]+1] + s.pos[3*s.tris[3*t+1]+1] + s.pos[3*s.tris[3*t+2]+1] >= 0;
const single = (name, primitives) => scene({ meshes: [{ name, primitives }], nodes: [{ name, mesh: 0 }] });
const indices = (data, componentType = 5123) => ({ data, componentType });
function sphereGlb(level) {
  const { pos, tris } = icosphere(level);
  return single('sphere', [{ attributes: { POSITION: f32(pos), NORMAL: f32(pos) }, indices: indices(tris, pos.length/3 > 65535 ? 5125 : 5123) }]);
}
function seamGlb(level) {
  const s = icosphere(level), pos = [...s.pos], copies = new Map();
  const idx = s.tris.map((v,i) => {
    if (up(s, Math.floor(i/3))) return v;
    if (!copies.has(v)) { copies.set(v, pos.length/3); pos.push(...s.pos.slice(3*v,3*v+3)); }
    return copies.get(v);
  });
  const uv = [];
  for (let i = 0; i < pos.length; i += 3) uv.push(pos[i]*0.25 + (i < s.pos.length ? 0.25 : 0.75), pos[i+2]*0.25 + 0.5);
  return single('seam', [{ attributes: { POSITION: f32(pos), NORMAL: f32(pos), TEXCOORD_0: f32(uv,'VEC2') }, indices: indices(idx) }]);
}
function twoPrimGlb(level) {
  const s = icosphere(level), top = [], bottom = [];
  s.tris.forEach((v,i) => (up(s, Math.floor(i/3)) ? top : bottom).push(v));
  return single('two', [{ attributes: { POSITION: f32(s.pos), NORMAL: f32(s.pos) }, indices: indices(top) },
    { attributes: { POSITION: 0, NORMAL: 1 }, indices: indices(bottom) }]);
}
function riggedGlb(level) {
  const { pos, tris } = icosphere(level), joints = [], weights = [];
  for (let i = 0; i < pos.length; i += 3) { joints.push(+(pos[i] < 0),0,0,0); weights.push(1,0,0,0); }
  const unit = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
  return scene({ meshes: [{ name: 'rig', primitives: [{ attributes: { POSITION: f32(pos), NORMAL: f32(pos),
    COLOR_0: { componentType: 5121, type: 'VEC3', normalized: true, data: pos.map(x => Math.round((x+1)*127.5)) },
    JOINTS_0: { componentType: 5121, type: 'VEC4', data: joints }, WEIGHTS_0: f32(weights,'VEC4') },
    indices: indices(tris), targets: [{ POSITION: f32(pos.map(x => 0.1*x)) }] }] },
    { name: 'soup', primitives: [{ attributes: { POSITION: f32([0,0,0, 1,0,0, 0,1,0, 1,0,0, 1,1,0, 0,1,0]) } }] }],
    nodes: [{ name: 'rig', mesh: 0, skin: 0 }, { name: 'j0' }, { name: 'j1' }, { name: 'soup', mesh: 1 }],
    skins: [{ joints: [1,2], ibm: [...unit,...unit] }] });
}

const sub = (a,b) => [a[0]-b[0], a[1]-b[1], a[2]-b[2]];
const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
function pointTriangle2(p, [a,b,c]) {
  const ab = sub(b,a), ac = sub(c,a), ap = sub(p,a), d1 = dot(ab,ap), d2 = dot(ac,ap);
  if (d1 <= 0 && d2 <= 0) return dot(ap,ap);
  const bp = sub(p,b), d3 = dot(ab,bp), d4 = dot(ac,bp);
  if (d3 >= 0 && d4 <= d3) return dot(bp,bp);
  const vc = d1*d4 - d3*d2;
  const edge = (offset, dir, t) => {
    const dx = offset[0]-dir[0]*t, dy = offset[1]-dir[1]*t, dz = offset[2]-dir[2]*t;
    return dx*dx+dy*dy+dz*dz;
  };
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return edge(ap,ab,d1/(d1-d3));
  const cp = sub(p,c), d5 = dot(ab,cp), d6 = dot(ac,cp);
  if (d6 >= 0 && d5 <= d6) return dot(cp,cp);
  const vb = d5*d2 - d1*d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return edge(ap,ac,d2/(d2-d6));
  const va = d3*d6 - d5*d4;
  if (va <= 0 && d4 >= d3 && d5 >= d6) return edge(bp,sub(c,b),(d4-d3)/(d4-d3+d5-d6));
  const n = cross(ab,ac);
  return dot(n,ap)**2/dot(n,n);
}
function dataOf(bytes) {
  const { json, bin } = parseGlb(bytes), p = json.meshes[0].primitives[0];
  const read = id => readAccessor(json, bin, id);
  const rows = id => {
    const n = size[json.accessors[id].type], data = read(id);
    return Array.from({ length: data.length/n }, (_,i) => Array.from(data.subarray(i*n,i*n+n)));
  };
  return { json, p, rows, points: rows(p.attributes.POSITION), tris: read(p.indices) };
}
function analyze(orig, lod) {
  const { points, tris } = dataOf(lod), edges = new Map(), faces = [];
  let flips = 0, maxD = 0;
  for (let i = 0; i < tris.length; i += 3) {
    const [a,b,c] = tris.subarray(i,i+3), face = [points[a],points[b],points[c]];
    faces.push(face);
    const n = cross(sub(face[1],face[0]),sub(face[2],face[0]));
    if (dot(n,face[0])+dot(n,face[1])+dot(n,face[2]) <= 0) flips++;
    for (const [v,w] of [[a,b],[b,c],[c,a]]) {
      const key = [Math.min(v,w),Math.max(v,w)].join(',');
      edges.set(key,(edges.get(key) ?? 0)+1);
    }
  }
  const original = dataOf(orig).points;
  const keys = new Set(original.map(p => p.join(',')));
  assert.ok(points.every(p => keys.has(p.join(','))));
  for (const p of original) {
    let min = Infinity;
    for (const f of faces) min = Math.min(min,pointTriangle2(p,f));
    maxD = Math.max(maxD,Math.sqrt(min));
  }
  return { V: points.length, T: faces.length, E: edges.size, closed: [...edges.values()].every(n => n === 2), flips, maxD };
}

function stable(bytes, ratio) {
  const saved = Buffer.from(bytes), result = buildLod(bytes, ratio);
  assert.deepEqual(bytes, saved);
  assert.deepEqual(buildLod(bytes, ratio), result);
  assert.deepEqual(bytes, saved);
  return result;
}

test('球体四级简化保持闭合、朝向、原顶点和表面距离', () => {
  const input = sphereGlb(3);
  for (const [ratio, triangles, vertices, maxD] of [[0.5,640,322,0.03],[0.25,320,162,0.06],[0.1,128,66,0.15],[0.01,12,8,1]]) {
    const { glb, report } = stable(input, ratio), a = analyze(input, glb);
    assert.deepEqual(report, { ratio, trianglesBefore: 1280, trianglesAfter: triangles,
      groups: [{ before: 1280, target: Math.round(1280*ratio), after: triangles }] });
    assert.equal(a.T, triangles); assert.equal(a.V, vertices); assert.ok(a.closed);
    assert.equal(a.V-a.E+a.T, 2); assert.equal(a.flips, 0); assert.ok(a.maxD < maxD, String(a.maxD));
    assert.equal(validateGLBBuffer(glb).sceneTriangles, triangles);
  }
});

test('接缝两侧各保留一份位置与原始贴图坐标，忽略未引用的重合点', () => {
  const input = seamGlb(3), old = dataOf(input), uv = old.rows(old.p.attributes.TEXCOORD_0);
  assert.equal(old.points.length,979);
  const counts = new Map();
  for (const v of new Set(old.tris)) { const key = old.points[v].join(','); counts.set(key,(counts.get(key) ?? 0)+1); }
  const seams = [...counts].filter(([,n]) => n === 2).map(([key]) => key);
  assert.equal(seams.length,48);
  const keys = new Set(old.points.map((p,i) => [...p,...uv[i]].join(',')));
  for (const ratio of [0.5,0.25]) {
    const { glb, report } = buildLod(input, ratio), data = dataOf(glb), uv = data.rows(data.p.attributes.TEXCOORD_0);
    assert.equal(report.trianglesAfter,1280*ratio);
    const points = data.points.map(p => p.join(','));
    for (const key of seams) assert.equal(points.filter(k => k === key).length,2);
    assert.ok(data.points.every((p,i) => keys.has([...p,...uv[i]].join(','))));
  }
});

test('两个图元共享简化访问器并各自保留边界', () => {
  for (const [ratio,counts] of [[0.5,[330,310]],[0.25,[160,160]]]) {
    const { json } = parseGlb(buildLod(twoPrimGlb(3),ratio).glb), p = json.meshes[0].primitives;
    assert.deepEqual(p.map(p => json.accessors[p.indices].count/3), counts);
    for (const prim of p) assert.deepEqual(prim.attributes,{ POSITION: 0, NORMAL: 1 });
  }
});

test('蒙皮、颜色、变形目标逐行原样保留，无索引图元保持原状', () => {
  const input = riggedGlb(2), old = dataOf(input), { glb, report } = stable(input,0.5), data = dataOf(glb);
  const { json, p } = data, a = json.accessors;
  assert.equal(report.trianglesAfter,160);
  assert.deepEqual(p.attributes, { POSITION: 2, NORMAL: 3, COLOR_0: 4, JOINTS_0: 5, WEIGHTS_0: 6 });
  assert.deepEqual(p.targets,[{POSITION: 7}]); assert.equal(p.indices,8);
  assert.deepEqual(json.meshes[1].primitives[0],{ attributes: { POSITION: 0 }, material: 0 });
  assert.deepEqual([a[0].min,a[0].max],[[0,0,0],[1,1,0]]);
  for (const [id, r] of [[2,0.9619383811950684],[7,0.0961938351392746]]) {
    assert.equal(a[id].count,82);
    assert.deepEqual(a[id].min, Array(3).fill(-r)); assert.deepEqual(a[id].max, Array(3).fill(r));
  }
  assert.deepEqual(a.slice(2,8).map(a => json.bufferViews[a.bufferView].byteStride),[12,12,4,4,16,12]);
  assert.equal(json.bufferViews[a[p.indices].bufferView].byteLength,960);
  const s = validateGLBBuffer(glb);
  assert.deepEqual([s.sceneTriangles,s.skinnedMeshes,s.morphMeshes],[162,1,1]);
  const ids = new Map(old.points.map((p,i) => [p.join(','),i])), lookup = data.points.map(p => ids.get(p.join(',')));
  for (const [id,src] of [...Object.keys(p.attributes).map(k => [p.attributes[k],old.p.attributes[k]]), [7,old.p.targets[0].POSITION]]) {
    const rows = old.rows(src);
    assert.deepEqual(data.rows(id), lookup.map(i => rows[i]));
  }
});

test('单任务按简化、量化、结构检查的顺序执行', () => {
  const bytes = sphereGlb(2), base = processOne(bytes), validate = { allowExtensions: [] };
  assert.deepEqual(base,{ glb: bytes, triangles: 320, lod: null }); assert.notEqual(base.glb,bytes);
  const q = processOne(bytes,{ ratio: 0.5, quantize: true, validate });
  assert.equal(q.triangles,160); assert.equal(q.glb.length,3032);
  assert.deepEqual(parseGlb(q.glb).json.extensionsRequired,[QUANT_EXT]); assert.deepEqual(validate,{ allowExtensions: [] });
  assert.equal(processOne(bytes,{ ratio: 0.25 }).triangles,80);
  for (const ratio of [0,1,1.5,NaN]) assert.throws(() => processOne(bytes,{ratio}), { name: 'RangeError', message: /简化比例要在 0 和 1 之间/ });
  assert.throws(() => processOne(Buffer.from('nope'),{ratio: 0.5}), /不是合法的 glTF 2 二进制文件/);
  assert.throws(() => processOne(bytes,{validate: {animated:true}}), { name: 'RangeError', message: /^产物结构检查不通过：/ });
});

test('工作线程按任务顺序返回，线程数不影响字节和失败记录', async () => {
  const small = sphereGlb(2), tasks = [{ bytes: sphereGlb(5), ratio: 0.25 }, { bytes: small, ratio: 0.5, quantize: true },
    { bytes: Buffer.from('nope'), ratio: 0.5 }, { bytes: small }, { bytes: small, ratio: 1.5 }];
  const serial = await runBatch(tasks,{jobs: 1}), parallel = await runBatch(tasks,{jobs: 3});
  assert.deepEqual(parallel,serial);
  assert.deepEqual(serial.map(r => r.value?.triangles),[5120,160,undefined,320,undefined]);
  for (const [i,pattern] of [[2,/不是合法的 glTF 2 二进制文件/],[4,/简化比例要在 0 和 1 之间/]]) {
    assert.equal(serial[i].ok,false); assert.equal(serial[i].error.exitCode,4); assert.match(serial[i].error.message,pattern);
  }
  for (const i of [0,1,3]) assert.ok(Buffer.isBuffer(serial[i].value.glb));
  assert.deepEqual(await runBatch([]),[]);
  for (const jobs of [0,17,1.5]) await assert.rejects(runBatch([],{jobs}),RangeError);
  for (const timeoutMs of [0,NaN,Infinity]) await assert.rejects(runBatch([],{timeoutMs}),RangeError);
  assert.equal((await runBatch([{ bytes: small }], { timeoutMs: 2**31 }))[0].value.triangles, 320);
});

test('整批时限到了就拒绝并终止工作线程，不看任务快慢', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = runBatch([{ bytes: sphereGlb(1) }],{timeoutMs: 1000});
  t.mock.timers.tick(1000);
  await assert.rejects(pending,{exitCode: 124});
});

const root = fileURLToPath(new URL('../../', import.meta.url));
const example = join(root,'examples','raea');
const entry = join(root,'engine','native','bridge','batch.mjs');
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(),'batch-glb-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
function cli(args, expected) {
  const run = spawnSync(process.execPath,[entry,...args],{cwd:root,timeout:60000,encoding:'utf8'});
  assert.ifError(run.error); assert.equal(run.status,expected,run.stderr);
  return args.includes('--json') ? JSON.parse(run.stdout) : run.stdout;
}

test('批量命令按输入和级别落盘，单项失败保留其他产物', async t => {
  const dir = await temp(t), sphere = join(dir,'s2.glb'), seam = join(dir,'seam.glb'), bad = join(dir,'bad.glb');
  await writeFile(sphere,sphereGlb(2)); await writeFile(seam,seamGlb(3)); await writeFile(bad,'nope');
  const names = ['s2.glb','s2.lod1.glb','s2.lod2.glb','seam.glb','seam.lod1.glb','seam.lod2.glb'];
  const reference = [];
  for (const jobs of [2,1,3]) {
    const out = join(dir,'out'+jobs);
    const env = cli([sphere,seam,'--out-dir',out,'--lods','0.5,0.25','--quantize','--jobs',String(jobs),'--json'],0);
    assert.ok(env.ok);
    const rows = env.data.results;
    assert.deepEqual(rows.map(r => r.output), names);
    assert.deepEqual(rows.map(r => r.input), [sphere,sphere,sphere,seam,seam,seam]);
    assert.deepEqual(rows.map(r => r.ratio), [null,0.5,0.25,null,0.5,0.25]);
    assert.deepEqual(rows.map(r => r.triangles), [320,160,80,1280,640,320]);
    assert.deepEqual(rows.map(r => r.faces), [undefined,{before:320,target:160,after:160},{before:320,target:80,after:80},undefined,{before:1280,target:640,after:640},{before:1280,target:320,after:320}]);
    assert.deepEqual(rows.map(r => r.bytes), [4952,3032,2068,24592,11008,6524]);
    assert.deepEqual((await readdir(out)).sort(), [...names].sort());
    for (const [i,r] of rows.entries()) {
      const bytes = await readFile(join(out,r.output));
      assert.ok(r.ok); assert.equal(bytes.length,r.bytes); assert.equal(sha(bytes),r.sha256);
      assert.deepEqual(env.outputs[i], {path:r.output,sha256:r.sha256,kind:'glb'});
      if (jobs === 2) reference.push(bytes); else assert.deepEqual(bytes,reference[i]);
    }
  }
  const out = join(dir,'partial'), args = [sphere,seam,bad,'--out-dir',out,'--lods','0.5','--jobs','3','--quantize','--json'];
  const partial = cli(args,4);
  assert.equal(partial.error.code,'contract.task');
  assert.deepEqual(partial.data.results.map(r => [r.output,r.ok]), [
    ['s2.glb',true],['s2.lod1.glb',true],['seam.glb',true],['seam.lod1.glb',true],['bad.glb',false],['bad.lod1.glb',false]]);
  assert.equal(partial.outputs.length,4);
  assert.deepEqual((await readdir(out)).sort(),partial.outputs.map(o => o.path).sort());
  const old = join(out,'bad.glb');
  await writeFile(old,'旧产物');
  cli(args,4);
  assert.equal(await readFile(old,'utf8'),'旧产物');
});

test('批量命令拒绝无效参数、重名和覆盖输入，帮助不写文件', async t => {
  const dir = await temp(t), a = join(dir,'a'), b = join(dir,'b'), out = join(dir,'out');
  await mkdir(a); await mkdir(b);
  const x = join(a,'x.glb'), X = join(b,'X.GLB'), bytes = sphereGlb(1);
  await writeFile(x,bytes); await writeFile(X,bytes);
  for (const [args,code] of [
    [[x,'--out-dir',out,'--jobs','17'],'bad-value'], [[x,'--out-dir',out,'--lods','0.5,0.6'],'bad-value'],
    [[x,'--out-dir',out,'--lods','1'],'bad-value'], [[x,'--out-dir',out,'--lods='],'bad-value'],
    [[x],'missing-option'], [[x,X,'--out-dir',out],'duplicate-name'], [[x+'.txt','--out-dir',out],'bad-value'],
    [[x,'--out-dir',a],'same-file'], [[x,'--out-dir',out,'--expect','[]'],'bad-value'],
    [[x,'--out-dir',out,'--expect','{'],'bad-value'], [[join(b,'missing.glb'),'--out-dir',out],'no-file'],
    [['--out-dir',out],'missing-argument'],
  ]) assert.equal(cli([...args,'--json'],2).error.code,'usage.'+code);
  const help = cli([x,'--out-dir',out,'--help'],0);
  assert.match(help,/用法/); assert.match(help,/退出码/);
  await assert.rejects(stat(out),{code:'ENOENT'}); assert.deepEqual(await readFile(x),bytes);
});

test('资产桥在创建输出目录前核对简化比例、文件名与线程数', async t => {
  const dir = await temp(t), outDir = join(dir,'absent'), model = { to: 'a.glb', module: 'engine/x.js' };
  const run = (models, jobs) => exportModels(models,{baseDir:root,outDir,jobs,log:()=>{}});
  for (const lods of [[0.5,0.5],[],[0.9,0.8,0.7,0.6,0.5],['0.5'],[1]]) {
    await assert.rejects(run([{...model,lods}]),{exitCode:4,code:'contract.model-entry'});
    await assert.rejects(stat(outDir),{code:'ENOENT'});
  }
  await assert.rejects(run([{...model,lods:[0.5]},{...model,to:'A.lod1.glb'}]),{exitCode:4,code:'contract.asset-name'});
  await assert.rejects(stat(outDir),{code:'ENOENT'});
  for (const jobs of [0,17,1.5]) {
    await assert.rejects(run([model],jobs),{exitCode:2,code:'usage.bad-value'});
    await assert.rejects(stat(outDir),{code:'ENOENT'});
  }
});

test('作品准备拒绝外部模型简化，并在读来源前发现级别重名', async t => {
  const dir = await temp(t);
  const run = async models => {
    await writeFile(join(dir,'film.json'),JSON.stringify({route:'b',fps:24,size:[64,64],dur:1,native:{models}}));
    await prepare(dir,{only:['models']});
  };
  await assert.rejects(run([{to:'x.glb',from:'x.glb',lods:[0.5]}]),{exitCode:4,code:'contract.model-entry'});
  await assert.rejects(stat(join(dir,'media','x.glb')),{code:'ENOENT'});
  await assert.rejects(run([{to:'a.lod1.glb',from:'missing.glb'},{to:'a.glb',module:'gen.js',lods:[0.5]}]),
    {exitCode:4,code:'contract.asset-name'});
});

test('真实渡船保留基本文件，另写两级通过结构检查的网格和报告', {
  skip: !browserOk && '没有可用的无头浏览器（npm run setup）', timeout: 300000,
}, async t => {
  const dir = await temp(t);
  const film = JSON.parse(await readFile(join(example,'film.json'),'utf8'));
  const expected = JSON.parse(await readFile(join(example,'expected-assets.json'),'utf8')).assets['ferry.glb'];
  const asset = {...film.native.models.find(m => m.to === 'ferry.glb'),lods:[0.5,0.25],preview:undefined};
  const reports = await exportModels([asset],{baseDir:example,outDir:dir,jobs:2,timeoutMs:240000,log:()=>{}});
  const report = reports[asset.to], base = await readFile(join(dir,asset.to)), sv = validateGLBBuffer(base,asset.validate);
  assert.deepEqual([sv.sceneTriangles,sv.vertices,sv.nodes,sv.materials,sv.embeddedTextures,sv.skinnedMeshes,sv.morphMeshes,sv.animations],
    [expected.triangles,expected.vertices,expected.nodes,expected.materials,expected.embeddedTextures,expected.skinnedMeshes,expected.morphMeshes,expected.clips]);
  const key = ({darwin:'macos',win32:'windows',linux:'linux'})[process.platform] + '-' + process.arch;
  if (expected.sha256[key]) { assert.equal(sha(base),expected.sha256[key]); assert.equal(base.length,expected.bytes); }
  const desired = [];
  for (const [k, ratio] of asset.lods.entries()) {
    const to = 'ferry.lod'+(k+1)+'.glb', glb = await readFile(join(dir,to)), summary = validateGLBBuffer(glb,asset.validate);
    assert.equal(summary.sceneTriangles,[720,654][k]);
    assert.deepEqual([summary.nodes,summary.materials],[sv.nodes,sv.materials]);
    desired.push({to,ratio,triangles:summary.sceneTriangles,faces:{before:824,target:[412,206][k],after:[544,478][k]},sha256:sha(glb)});
  }
  assert.deepEqual(report.lods,desired);
  assert.deepEqual(JSON.parse(await readFile(join(dir,asset.report),'utf8')).lods,desired);
  assert.deepEqual((await readdir(dir)).sort(),[asset.to,asset.report,...desired.map(x => x.to)].sort());
});

test('批量命令按文件系统解析经过链接再带上级目录的产物目录', { skip: process.platform === 'win32' && '要建符号链接' }, async t => {
  const dir = await temp(t), x = join(dir,'x.glb'), real = join(dir,'real','deliver');
  await writeFile(x,sphereGlb(1));
  await mkdir(join(dir,'real','sub'),{recursive:true}); await mkdir(join(dir,'deliver'));
  await symlink(join(dir,'real','sub'),join(dir,'link'));
  await writeFile(join(dir,'deliver','x.glb'),'旁边的文件');
  const out = join(dir,'link') + '/../deliver', env = cli([x,'--out-dir',out,'--json'],0);
  assert.equal(await readFile(join(dir,'deliver','x.glb'),'utf8'),'旁边的文件');
  assert.equal(sha(await readFile(join(real,'x.glb'))),env.data.results[0].sha256);
  const y = join(real,'y.glb');
  await writeFile(y,'输入');
  assert.equal(cli([y,'--out-dir',out,'--json'],2).error.code,'usage.same-file');
  assert.equal(await readFile(y,'utf8'),'输入');
});

test('批量命令遇到已有临时文件时报出路径、不动它', async t => {
  const dir = await temp(t), x = join(dir,'x.glb'), out = join(dir,'out'), part = join(out,'x.glb.part');
  await writeFile(x,sphereGlb(1)); await mkdir(out); await writeFile(part,'上次留下');
  const env = cli([x,'--out-dir',out,'--json'],1);
  // 命令报的是解析后的真实路径：Windows 上临时目录的短路径名会被展开。
  assert.ok(env.data.results[0].error.includes(await realpath(part)) && /删/.test(env.data.results[0].error),env.data.results[0].error);
  assert.equal(await readFile(part,'utf8'),'上次留下');
});

test('批量量化在每行结果里保留锁定原因', async t => {
  const dir = await temp(t), x = join(dir,'rig.glb');
  await writeFile(x,riggedGlb(1));
  const env = cli([x,'--out-dir',join(dir,'out'),'--quantize','--json'],0);
  assert.deepEqual(env.data.results[0].locked,[{mesh:0,name:'rig',reason:'skin'}]);
});

test('资产桥在筛选前按完整清单核对模型、级别、报告和预览重名', async t => {
  const dir = await temp(t), outDir = join(dir,'absent'), module = 'engine/x.js';
  for (const models of [
    [{to:'ship.glb',module,lods:[0.5],report:'ship.lod1.glb'}],
    [{to:'ship.glb',module,report:'SHIP.GLB'}],
    [{to:'a.glb',module,preview:'B-report.json'},{to:'b.glb',module}],
    [{to:'a.glb',module},{to:'A.GLB',module}],
  ]) {
    await assert.rejects(exportModels(models,{baseDir:root,outDir,log:()=>{}}),{exitCode:4,code:'contract.asset-name'},JSON.stringify(models));
    await assert.rejects(stat(outDir),{code:'ENOENT'});
  }
  await writeFile(join(dir,'film.json'),JSON.stringify({route:'b',fps:24,size:[64,64],dur:1,native:{models:[
    {to:'ship.lod1.glb',from:'x.glb'},{to:'ship.glb',module:join(root,module),lods:[0.5]}]}}));
  const run = spawnSync(process.execPath,[join(root,'engine','native','bridge','export.mjs'),dir,'--only','ship.glb','--json'],{cwd:root,timeout:120000,encoding:'utf8'});
  assert.equal(run.status,4,run.stderr); assert.equal(JSON.parse(run.stdout).error.code,'contract.asset-name');
  await assert.rejects(stat(join(dir,'media')),{code:'ENOENT'});
  await writeFile(join(dir,'film.json'),JSON.stringify({route:'b',fps:24,size:[64,64],dur:1,native:{models:[
    {to:'a.glb',module:'gen.js',report:'b.glb'},{to:'b.glb',from:'missing.glb'}]}}));
  await assert.rejects(prepare(dir,{only:['models']}),{exitCode:4,code:'contract.asset-name'});
});

test('资产桥按实际落盘的路径查重，暂存后缀不能当产物名，正式位置有同名目录时先拒绝', async t => {
  const dir = await temp(t), outDir = join(dir,'absent'), module = 'engine/x.js';
  for (const models of [
    [{to:'ship.glb',module,lods:[0.5],report:'./ship.lod1.glb'}],
    [{to:'ship.glb',module,report:'sub/../ship.glb'}],
    [{to:'a.glb',module,report:'b.lod1.glb.part'},{to:'b.glb',module,lods:[0.5]}],
    [{to:'a.glb',module,preview:'shot.PART'}],
  ]) {
    await assert.rejects(exportModels(models,{baseDir:root,outDir,log:()=>{}}),{exitCode:4,code:'contract.asset-name'},JSON.stringify(models));
    await assert.rejects(stat(outDir),{code:'ENOENT'});
  }
  await writeFile(join(dir,'film.json'),JSON.stringify({route:'b',fps:24,size:[64,64],dur:1,native:{models:[
    {to:'ship.lod1.glb/',from:'missing.glb'},{to:'ship.glb',module:'gen.js',lods:[0.5]}]}}));
  await assert.rejects(prepare(dir,{only:['models']}),{exitCode:4,code:'contract.asset-name'});
  const media = join(dir,'out');
  await mkdir(join(media,'ship.lod1.glb'),{recursive:true});
  await writeFile(join(media,'ship.glb'),'旧模型');
  await assert.rejects(exportModels([{to:'ship.glb',module,lods:[0.5]}],{baseDir:root,outDir:media,log:()=>{}}),{exitCode:1,code:'failure.target-is-dir'});
  assert.equal(await readFile(join(media,'ship.glb'),'utf8'),'旧模型');
  assert.deepEqual((await readdir(media)).sort(),['ship.glb','ship.lod1.glb']);
});

const recipe = join(root,'tests','native','fixtures','report-lods-recipe.mjs');
test('资产桥只独占新建临时文件，不覆盖也不删除已有的临时文件', {
  skip: !browserOk && '没有可用的无头浏览器（npm run setup）', timeout: 300000,
}, async t => {
  const dir = await temp(t), victim = join(dir,'victim.txt'), link = join(dir,'box.lod1.glb.part');
  await writeFile(victim,'别的文件');
  await symlink(victim,link);
  const run = () => exportModels([{to:'box.glb',recipe,lods:[0.5]}],{baseDir:root,outDir:dir,timeoutMs:240000,log:()=>{}});
  await assert.rejects(run(),e => e.message.includes(link));
  assert.equal(await readFile(victim,'utf8'),'别的文件');
  assert.ok((await lstat(link)).isSymbolicLink());
  assert.deepEqual((await readdir(dir)).sort(),['box.lod1.glb.part','victim.txt']);
  await rm(link); await writeFile(join(dir,'box.glb.part'),'上次留下');
  await assert.rejects(run(),e => e.message.includes(join(dir,'box.glb.part')));
  assert.equal(await readFile(join(dir,'box.glb.part'),'utf8'),'上次留下');
  assert.deepEqual((await readdir(dir)).sort(),['box.glb.part','victim.txt']);
});

test('不写 lods 的配方自定义报告字段原样写出，准备与资产桥命令只登记实际产物', {
  skip: !browserOk && '没有可用的无头浏览器（npm run setup）', timeout: 300000,
}, async t => {
  const dir = await temp(t);
  await writeFile(join(dir,'film.json'),JSON.stringify({route:'b',fps:24,size:[64,64],dur:1,native:{models:[{to:'box.glb',recipe}]}}));
  await prepare(dir,{only:['models']});
  assert.deepEqual(JSON.parse(await readFile(join(dir,'media','box-report.json'),'utf8')).lods,{high:500});
  const prepared = JSON.parse(await readFile(join(dir,'media','prepared.json'),'utf8'));
  assert.ok(JSON.stringify(prepared).includes('box-report.json'));
  const run = spawnSync(process.execPath,[join(root,'engine','native','bridge','export.mjs'),dir,'--json'],{cwd:root,timeout:240000,encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  const env = JSON.parse(run.stdout);
  assert.deepEqual(env.outputs,[{path:'box.glb',sha256:sha(await readFile(join(dir,'media','box.glb'))),kind:'glb'}]);
});
