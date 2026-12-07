// 北冥引擎 · 资产桥：在导出后量化静态三角网格，保留层级、动画和内嵌图片。
//   QUANT_EXT：消费端需放行的扩展名。
//   parseGlb(bytes)：从 Uint8Array 读取 { json, bin }，bin 是原字节的视图。
//   packGlb(json, bin)：把场景描述和二进制字节封装为 GLB Buffer。
//   checkInput(json)：检查扩展、缓冲和访问器，成功无返回值。
//   readAccessor(json, bin, index)：按步长读取指定访问器，返回原始分量的 Float64Array。
//   rebuild(json, bin, fresh)：在传入的场景副本里重排引用，将新访问器追加到缓冲，返回 { json, bin }。
//   quantizeGlb(bytes)：返回 { glb, report }，含位置最大误差（米）和被替换的顶点属性字节数。
export const QUANT_EXT = 'KHR_mesh_quantization';

const MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const VERTEX = 34962, INDEX = 34963;
const components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const readers = {
  5120: [1, 'readInt8'], 5121: [1, 'readUInt8'], 5122: [2, 'readInt16LE'],
  5123: [2, 'readUInt16LE'], 5125: [4, 'readUInt32LE'], 5126: [4, 'readFloatLE'],
};
const align4 = length => Math.ceil(length / 4) * 4;

function byteView(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('GLB 要是 Uint8Array');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function parseGlb(bytes) {
  const file = byteView(bytes);
  if (file.length < 20 || file.readUInt32LE(0) !== MAGIC || file.readUInt32LE(4) !== 2 ||
      file.readUInt32LE(8) !== file.length) throw new RangeError('不是合法的 glTF 2 二进制文件');
  const end = 20 + file.readUInt32LE(12);
  if (file.readUInt32LE(16) !== JSON_CHUNK || end > file.length) throw new RangeError('第一块不是 JSON');
  let json;
  try { json = JSON.parse(file.toString('utf8', 20, end)); }
  catch { throw new RangeError('JSON 分块不是合法的 JSON'); }
  if (end === file.length) return { json, bin: Buffer.alloc(0) };
  if (end + 8 > file.length) throw new RangeError('分块头越界');
  if (file.readUInt32LE(end + 4) !== BIN_CHUNK || end + 8 + file.readUInt32LE(end) !== file.length) {
    throw new RangeError('第二块不是 BIN 或长度不对');
  }
  return { json, bin: file.subarray(end + 8) };
}

export function packGlb(json, bin) {
  const data = byteView(bin), body = Buffer.from(JSON.stringify(json));
  const jl = align4(body.length), bl = align4(data.length);
  const file = Buffer.alloc(20 + jl + (bl ? 8 + bl : 0));
  file.writeUInt32LE(MAGIC, 0);
  file.writeUInt32LE(2, 4);
  file.writeUInt32LE(file.length, 8);
  file.writeUInt32LE(jl, 12);
  file.writeUInt32LE(JSON_CHUNK, 16);
  body.copy(file, 20);
  file.fill(0x20, 20 + body.length, 20 + jl);
  if (bl) {
    file.writeUInt32LE(bl, 20 + jl);
    file.writeUInt32LE(BIN_CHUNK, 24 + jl);
    data.copy(file, 28 + jl);
  }
  return file;
}

export function checkInput(json) {
  if (json.extensionsRequired?.length) throw new RangeError('输入已带必需扩展 ' + json.extensionsRequired.join('、'));
  for (const ext of json.extensionsUsed ?? []) {
    if (typeof ext !== 'string' || !(ext.startsWith('KHR_materials_') ||
        ['KHR_texture_transform', 'KHR_node_visibility', 'KHR_lights_punctual'].includes(ext))) {
      throw new RangeError('不认识的扩展 ' + ext);
    }
  }
  const buffers = json.buffers ?? [];
  if (buffers.length > 1 || buffers.some(b => 'uri' in b)) throw new RangeError('只支持一个内嵌 buffer');
  if (json.accessors?.some(a => 'sparse' in a)) throw new RangeError('不支持 sparse 访问器');
}

function viewBytes(json, bin, index) {
  const view = json.bufferViews?.[index];
  if (!view || view.buffer !== 0) throw new RangeError('缓冲视图不存在或不在内嵌 buffer 中');
  const start = view.byteOffset ?? 0, size = view.byteLength;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(size) ||
      size < 0 || start + size > bin.length) throw new RangeError('缓冲视图越界');
  return bin.subarray(start, start + size);
}

export function readAccessor(json, bin, index) {
  const data = byteView(bin), a = json.accessors?.[index];
  if (!a || !Object.hasOwn(components, a.type) || !Object.hasOwn(readers, a.componentType) ||
      !Number.isSafeInteger(a.count) || a.count < 0) throw new RangeError('访问器格式不合法');
  const n = components[a.type], length = a.count * n;
  if (a.bufferView === undefined) return new Float64Array(length);
  const bytes = viewBytes(json, data, a.bufferView);
  const [width, read] = readers[a.componentType];
  const stride = json.bufferViews[a.bufferView].byteStride ?? n * width;
  const start = a.byteOffset ?? 0;
  if (!Number.isSafeInteger(stride) || stride < n * width || !Number.isSafeInteger(start) || start < 0 ||
      start + (a.count ? (a.count - 1) * stride + n * width : 0) > bytes.length) throw new RangeError('访问器越出缓冲视图');
  const values = new Float64Array(length);
  for (let row = 0; row < a.count; row++) {
    for (let k = 0; k < n; k++) {
      const x = bytes[read](start + row * stride + k * width);
      if (!Number.isFinite(x)) throw new RangeError('访问器分量不是有限数');
      values[row * n + k] = x;
    }
  }
  return values;
}

export function rebuild(json, bin, fresh) {
  const data = byteView(bin), original = json.accessors ?? [];
  const refs = [];
  for (const mesh of json.meshes ?? []) for (const p of mesh.primitives) {
    for (const key of Object.keys(p.attributes)) refs.push([p.attributes, key]);
    if (p.indices !== undefined) refs.push([p, 'indices']);
    for (const t of p.targets ?? []) for (const key of Object.keys(t)) refs.push([t, key]);
  }
  for (const skin of json.skins ?? []) if (skin.inverseBindMatrices !== undefined) refs.push([skin, 'inverseBindMatrices']);
  for (const anim of json.animations ?? []) for (const s of anim.samplers) refs.push([s, 'input'], [s, 'output']);

  const used = new Set(refs.map(([obj, key]) => obj[key]));
  const accessors = [], accessMap = new Map();
  original.forEach((a, i) => {
    if (used.has(i)) {
      accessMap.set(i, accessors.length);
      accessors.push(a);
    }
  });
  const images = (json.images ?? []).filter(image => image.bufferView !== undefined);
  const viewUsers = [...accessors, ...images].filter(obj => obj.bufferView !== undefined);
  const usedViews = new Set(viewUsers.map(obj => obj.bufferView));
  const views = [], viewMap = new Map(), parts = [];
  let length = 0;
  function append(bytes) {
    const offset = align4(length);
    if (offset > length) parts.push(Buffer.alloc(offset - length));
    parts.push(bytes);
    length = offset + bytes.length;
    return offset;
  }
  (json.bufferViews ?? []).forEach((v, i) => {
    if (usedViews.has(i)) {
      viewMap.set(i, views.length);
      views.push({ ...v, byteOffset: append(viewBytes(json, data, i)) });
    }
  });
  for (const obj of viewUsers) {
    if (!viewMap.has(obj.bufferView)) throw new RangeError('引用的缓冲视图不存在');
    obj.bufferView = viewMap.get(obj.bufferView);
  }

  fresh.forEach(({ accessor, bytes, byteStride, target }, k) => {
    const offset = append(byteView(bytes));
    accessMap.set(original.length + k, accessors.length);
    accessors.push({ bufferView: views.length, ...accessor });
    views.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length,
      ...(byteStride !== undefined && { byteStride }), target });
  });
  for (const [obj, key] of refs) {
    if (!accessMap.has(obj[key])) throw new RangeError('引用的访问器不存在');
    obj[key] = accessMap.get(obj[key]);
  }
  const packed = Buffer.concat(parts, align4(length));
  json.accessors = accessors;
  json.bufferViews = views;
  if (packed.length) json.buffers = [{ ...json.buffers?.[0], byteLength: packed.length }];
  else delete json.buffers;
  return { json, bin: packed };
}

function lockReason(mesh, nodes, accessors) {
  if (!nodes.length) return 'unused';
  if (nodes.some(n => n.skin !== undefined)) return 'skin';
  if (mesh.name?.startsWith('UCX_') || nodes.some(n => n.name?.startsWith('UCX_'))) return 'collider';
  if (mesh.primitives.some(p => p.targets?.length)) return 'morph';
  if (mesh.primitives.some(p => (p.mode ?? 4) !== 4)) return 'mode';
  for (const p of mesh.primitives) {
    const a = accessors[p.attributes?.POSITION];
    if (a?.componentType !== 5126 || a.type !== 'VEC3') return 'position';
  }
  return null;
}

function bounds3(values, lo, hi) {
  for (let i = 0; i < values.length; i += 3) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], values[i + k]);
    hi[k] = Math.max(hi[k], values[i + k]);
  }
}

function positionFrame(json, bin, mesh) {
  const values = new Map(), lo = Array(3).fill(Infinity), hi = Array(3).fill(-Infinity);
  for (const { attributes: { POSITION: id } } of mesh.primitives) {
    if (values.has(id)) continue;
    const p = readAccessor(json, bin, id);
    values.set(id, p);
    bounds3(p, lo, hi);
  }
  // 空访问器没有包围盒，取原点与单位缩放。
  if (lo[0] === Infinity) return { values, center: [0, 0, 0], scale: 1 };
  const center = lo.map((x, k) => (x + hi[k]) / 2);
  const half = Math.max(...hi.map((x, k) => x - lo[k])) / 2;
  return { values, center, scale: half > 0 ? half / 32767 : 1 };
}

function encodePosition(frame, id, report) {
  const { center, scale } = frame, p = frame.values.get(id), count = p.length / 3;
  const bytes = Buffer.alloc(count * 8);
  const min = Array(3).fill(count ? Infinity : 0), max = Array(3).fill(count ? -Infinity : 0);
  for (let row = 0; row < count; row++) {
    let error2 = 0;
    for (let k = 0; k < 3; k++) {
      const x = p[row * 3 + k];
      const q = Math.max(-32767, Math.min(32767, Math.round((x - center[k]) / scale)));
      bytes.writeInt16LE(q, row * 8 + k * 2);
      min[k] = Math.min(min[k], q);
      max[k] = Math.max(max[k], q);
      error2 += (center[k] + q * scale - x) ** 2;
    }
    report.maxPositionError = Math.max(report.maxPositionError, Math.sqrt(error2));
  }
  return { accessor: { componentType: 5122, count, type: 'VEC3', min, max }, bytes, byteStride: 8, target: VERTEX };
}

function encodeDirection(values, { count, type }) {
  const n = components[type], bytes = Buffer.alloc(count * 4);
  for (let row = 0; row < count; row++) {
    const length = Math.hypot(values[row * n], values[row * n + 1], values[row * n + 2]) || 1;
    for (let k = 0; k < 3; k++) {
      const x = Math.max(-1, Math.min(1, values[row * n + k] / length));
      bytes.writeInt8(Math.round(x * 127), row * 4 + k);
    }
    if (n === 4) bytes.writeInt8(values[row * n + 3] < 0 ? -127 : 127, row * 4 + 3);
  }
  return { accessor: { componentType: 5120, normalized: true, count, type }, bytes,
    ...(n === 3 && { byteStride: 4 }), target: VERTEX };
}

function encodeShorts(values, { count, type }, target) {
  const uv = target === VERTEX, limit = uv ? 1 : 65534;
  if (!values.every(x => x >= 0 && x <= limit)) return null;
  const bytes = Buffer.alloc(values.length * 2);
  for (let i = 0; i < values.length; i++) bytes.writeUInt16LE(uv ? Math.round(values[i] * 65535) : values[i], i * 2);
  return { accessor: { componentType: 5123, ...(uv && { normalized: true }), count, type }, bytes, target };
}

export function quantizeGlb(bytes) {
  const parsed = parseGlb(bytes);
  checkInput(parsed.json);
  const json = structuredClone(parsed.json), { bin } = parsed;
  const original = json.accessors ?? [], nodes = json.nodes ?? [], fresh = [], frames = new Map();
  const report = { meshes: 0, locked: [], vertexBytesBefore: 0, vertexBytesAfter: 0, ratio: 1,
    maxPositionError: 0, bytesBefore: bytes.length, bytesAfter: bytes.length };
  const shared = new Map();
  function save(entry, id) {
    if (!entry) return id;
    if (entry.target === VERTEX) {
      const a = original[id];
      report.vertexBytesBefore += a.count * components[a.type] * 4;
      report.vertexBytesAfter += entry.bytes.length;
    }
    return original.length + fresh.push(entry) - 1;
  }
  for (const [meshId, mesh] of (json.meshes ?? []).entries()) {
    const reason = lockReason(mesh, nodes.filter(n => n.mesh === meshId), original);
    if (reason) {
      report.locked.push({ mesh: meshId, name: mesh.name ?? null, reason });
      continue;
    }
    const frame = positionFrame(json, bin, mesh), positions = new Map();
    frames.set(meshId, { translation: frame.center, scale: [frame.scale, frame.scale, frame.scale] });
    for (const p of mesh.primitives) {
      for (const [key, id] of Object.entries(p.attributes)) {
        const a = original[id];
        if (!a) throw new RangeError('引用的访问器不存在');
        if (key === 'POSITION') {
          if (!positions.has(id)) positions.set(id, save(encodePosition(frame, id, report), id));
          p.attributes[key] = positions.get(id);
          continue;
        }
        if (a.componentType !== 5126) continue;
        const direction = (key === 'NORMAL' && a.type === 'VEC3') || (key === 'TANGENT' && a.type === 'VEC4');
        const uv = /^TEXCOORD_\d+$/.test(key) && a.type === 'VEC2';
        if (!direction && !uv) continue;
        if (!shared.has(id)) {
          const values = readAccessor(json, bin, id);
          shared.set(id, save(uv ? encodeShorts(values, a, VERTEX) : encodeDirection(values, a), id));
        }
        p.attributes[key] = shared.get(id);
      }
      const id = p.indices, a = original[id];
      if (a?.componentType === 5125 && a.type === 'SCALAR') {
        if (!shared.has(id)) shared.set(id, save(encodeShorts(readAccessor(json, bin, id), a, INDEX), id));
        p.indices = shared.get(id);
      }
    }
  }
  report.meshes = frames.size;
  if (!frames.size) return { glb: Buffer.from(bytes), report };

  nodes.forEach(node => {
    const frame = frames.get(node.mesh);
    if (!frame) return;
    const child = { ...(node.name !== undefined && { name: node.name }), mesh: node.mesh, ...frame };
    const childId = nodes.push(child) - 1;
    delete node.mesh;
    node.children = [...(node.children ?? []), childId];
  });
  (json.extensionsUsed ??= []).push(QUANT_EXT);
  (json.extensionsRequired ??= []).push(QUANT_EXT);
  const rebuilt = rebuild(json, bin, fresh);
  const glb = packGlb(rebuilt.json, rebuilt.bin);
  report.bytesAfter = glb.length;
  if (report.vertexBytesAfter) report.ratio = report.vertexBytesBefore / report.vertexBytesAfter;
  return { glb, report };
}
