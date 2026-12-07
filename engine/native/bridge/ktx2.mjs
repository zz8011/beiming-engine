// 北冥引擎 · 原生层 · 资产桥：缩小贴图，编码不透明 UASTC 块，改写 GLB 内嵌贴图。
//   buildMipChain(rgba, width, height, kind) → [{ data, width, height }, …]；从原图到 1×1，首级引用输入。
//   encodeKtx2Uastc(rgba, width, height, { kind = 'color' }?) → Uint8Array；含完整缩小链的 KTX2 文件。
//   rewriteGlbWithKtx2(glb, { strictAlpha = 'fallback-png' }?) → { glb, images }；新文件字节与逐图处理记录。
//     images 每项是 { image, action: 'ktx2' | 'kept', kind?, width?, height?, bytes?, reason? }，留原样时 reason 写原因。
//     拿不准的一律留原样：带 tRNS 的 PNG 当透明图；bufferView 或 buffer 带扩展、buffer 不止一个、第 0 个 buffer 带 uri、
//     BIN 里有不被任何视图覆盖的数据时整份不改写；
//     已带 KHR_texture_basisu 的贴图不动，它的回退图也不转；BIN 后面的分块按原顺序原字节接回。
//   rgba 是自上而下的 RGBA 字节，宽高以像素计。kind 取 color、normal 或 data，strictAlpha 也可取 error。
import { inflateSync } from 'node:zlib';
import { zstdCompress } from './zstd.mjs';

const kindNames = { color: '颜色贴图', normal: '法线贴图', data: '数据贴图' };
const linear = Uint32Array.from({ length: 256 }, (_, c) => {
  const x = c / 255;
  return Math.round(1048575 * (x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)));
});

function checkPixels(rgba, width, height, kind, blocks) {
  if (!ArrayBuffer.isView(rgba) || !(rgba instanceof Uint8Array)) throw new TypeError('需要 RGBA 字节数组（Uint8Array）');
  for (const size of [width, height]) {
    if (!Number.isInteger(size) || size < 1 || size > 16384 || (blocks && (size & 3))) {
      throw new RangeError(blocks ? 'KTX2 宽高需要 4 到 16384 之间 4 的倍数' : '宽高需要 1 到 16384 的整数');
    }
  }
  if (rgba.length !== width * height * 4) throw new RangeError('RGBA 长度不符');
  if (kind !== 'color' && kind !== 'normal' && kind !== 'data') throw new RangeError('未知的贴图类别（只能是 color、normal、data）');
}

function srgbAverage(sum) {
  let lo = 0, hi = 255;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (4 * linear[mid] <= sum) lo = mid;
    else hi = mid - 1;
  }
  return lo < 255 && 4 * linear[lo + 1] - sum < sum - 4 * linear[lo] ? lo + 1 : lo;
}

export function buildMipChain(rgba, width, height, kind) {
  checkPixels(rgba, width, height, kind, false);
  const levels = [{ data: rgba, width, height }];
  const normal = [0, 0, 0];
  while (width > 1 || height > 1) {
    const w = Math.max(1, width >> 1), h = Math.max(1, height >> 1);
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const row0 = 2 * y * width, row1 = Math.min(2 * y + 1, height - 1) * width;
      for (let x = 0; x < w; x++) {
        const x0 = 2 * x, x1 = Math.min(x0 + 1, width - 1);
        const a = 4 * (row0 + x0), b = 4 * (row0 + x1), c = 4 * (row1 + x0), d = 4 * (row1 + x1);
        const out = 4 * (y * w + x);
        for (let k = 0; k < 4; k++) {
          const v0 = rgba[a + k], v1 = rgba[b + k], v2 = rgba[c + k], v3 = rgba[d + k];
          if (k === 3 || kind === 'data') data[out + k] = (v0 + v1 + v2 + v3 + 2) >> 2;
          else if (kind === 'color') data[out + k] = srgbAverage(linear[v0] + linear[v1] + linear[v2] + linear[v3]);
          else normal[k] = (v0 / 255 * 2 - 1) + (v1 / 255 * 2 - 1) + (v2 / 255 * 2 - 1) + (v3 / 255 * 2 - 1);
        }
        if (kind === 'normal') {
          const [nx, ny, nz] = normal;
          const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
          for (let k = 0; k < 3; k++) {
            const component = len < 1e-6 ? Number(k === 2) : normal[k] / len;
            data[out + k] = Math.round((component * 0.5 + 0.5) * 255);
          }
        }
      }
    }
    levels.push({ data, width: w, height: h });
    rgba = data;
    width = w;
    height = h;
  }
  return levels;
}

// 每个字段至多八位，跨字节时只需再写下一字节。
function writeBits(out, offset, bit, value) {
  const i = offset + (bit >> 3), shift = bit & 7;
  out[i] |= value << shift;
  if (shift) out[i + 1] |= value >> (8 - shift);
}

const etcTable = [[2, 8], [5, 17], [9, 29], [13, 42], [18, 60], [24, 80], [33, 106], [47, 183]];
const etcColor = new Uint8Array(32 * 256), etcError = new Uint16Array(32 * 256);
for (let t = 0; t < 8; t++) {
  const [low, high] = etcTable[t];
  for (const [s, delta] of [-high, -low, low, high].entries()) {
    for (let v = 0; v < 256; v++) {
      const i = (4 * t + s) * 256 + v;
      let best = Infinity;
      for (let c = 0; c < 32; c++) {
        const diff = Math.min(255, Math.max(0, ((c << 3) | (c >> 2)) + delta)) - v;
        if (diff * diff < best) {
          best = diff * diff;
          etcColor[i] = c;
        }
      }
      etcError[i] = best;
    }
  }
}

function solidBlock(out, offset, px) {
  writeBits(out, offset, 0, 0x17);
  for (let c = 0; c < 4; c++) writeBits(out, offset, 5 + 8 * c, px[c]);
  let hint = 0, best = Infinity;
  for (let pair = 0; pair < 32; pair++) {
    const base = pair * 256;
    const err = etcError[base + px[0]] + etcError[base + px[1]] + etcError[base + px[2]];
    if (err < best) {
      best = err;
      hint = pair;
    }
  }
  writeBits(out, offset, 37, 1);
  writeBits(out, offset, 38, hint >> 2);
  writeBits(out, offset, 41, hint & 3);
  for (let c = 0; c < 3; c++) writeBits(out, offset, 43 + 5 * c, etcColor[hint * 256 + px[c]]);
}

const weights = [0, 9, 18, 27, 37, 46, 55, 64];
const toByte = v => Math.min(255, Math.max(0, Math.round(v)));

function assignWeights(px, e0, e1, indices) {
  const dr = e1[0] - e0[0], dg = e1[1] - e0[1], db = e1[2] - e0[2];
  const den = dr * dr + dg * dg + db * db;
  if (!den) {
    indices.fill(0);
    return;
  }
  for (let p = 0; p < 16; p++) {
    const i = 4 * p;
    const t = ((px[i] - e0[0]) * dr + (px[i + 1] - e0[1]) * dg + (px[i + 2] - e0[2]) * db) * 64 / den;
    let best = 0;
    for (let k = 1; k < 8; k++) {
      if (Math.abs(t - weights[k]) < Math.abs(t - weights[best])) best = k;
    }
    indices[p] = best;
  }
}

function initialEndpoints(px, e0, e1) {
  const mean = [0, 0, 0];
  for (let i = 0; i < 64; i += 4) {
    for (let c = 0; c < 3; c++) mean[c] += px[i + c];
  }
  for (let c = 0; c < 3; c++) mean[c] /= 16;
  let rr = 0, rg = 0, rb = 0, gg = 0, gb = 0, bb = 0;
  for (let i = 0; i < 64; i += 4) {
    const r = px[i] - mean[0], g = px[i + 1] - mean[1], b = px[i + 2] - mean[2];
    rr += r * r;
    rg += r * g;
    rb += r * b;
    gg += g * g;
    gb += g * b;
    bb += b * b;
  }
  const axis = [0, 0, 0];
  axis[rr >= gg && rr >= bb ? 0 : gg >= bb ? 1 : 2] = 1;
  for (let step = 0; step < 4; step++) {
    const [x, y, z] = axis;
    const nx = rr * x + rg * y + rb * z, ny = rg * x + gg * y + gb * z, nz = rb * x + gb * y + bb * z;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len < 1e-8) break;
    axis[0] = nx / len;
    axis[1] = ny / len;
    axis[2] = nz / len;
  }
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 64; i += 4) {
    const t = (px[i] - mean[0]) * axis[0] + (px[i + 1] - mean[1]) * axis[1] + (px[i + 2] - mean[2]) * axis[2];
    lo = Math.min(lo, t);
    hi = Math.max(hi, t);
  }
  for (let c = 0; c < 3; c++) {
    e0[c] = toByte(mean[c] + axis[c] * lo);
    e1[c] = toByte(mean[c] + axis[c] * hi);
  }
}

function gradientBlock(out, offset, px, indices) {
  let e0 = [0, 0, 0], e1 = [0, 0, 0];
  initialEndpoints(px, e0, e1);
  assignWeights(px, e0, e1, indices);

  const sa = [0, 0, 0], sb = [0, 0, 0];
  let saa = 0, sab = 0, sbb = 0;
  for (let p = 0; p < 16; p++) {
    const b = weights[indices[p]] / 64, a = 1 - b;
    saa += a * a;
    sab += a * b;
    sbb += b * b;
    for (let c = 0; c < 3; c++) {
      sa[c] += a * px[p * 4 + c];
      sb[c] += b * px[p * 4 + c];
    }
  }
  const det = saa * sbb - sab * sab;
  if (det > 1e-4) {
    for (let c = 0; c < 3; c++) {
      e0[c] = toByte((sbb * sa[c] - sab * sb[c]) / det);
      e1[c] = toByte((saa * sb[c] - sab * sa[c]) / det);
    }
    assignWeights(px, e0, e1, indices);
  }
  if (indices[0] >= 4) {
    [e0, e1] = [e1, e0];
    for (let p = 0; p < 16; p++) indices[p] = 7 - indices[p];
  }
  writeBits(out, offset, 0, 0x0b);
  for (let c = 0; c < 3; c++) {
    writeBits(out, offset, 20 + c * 16, e0[c]);
    writeBits(out, offset, 28 + c * 16, e1[c]);
  }
  writeBits(out, offset, 68, indices[0]);
  for (let p = 1; p < 16; p++) writeBits(out, offset, 70 + 3 * (p - 1), indices[p]);
}

function encodeLevel({ data, width, height }) {
  const bx = (width + 3) >> 2, by = (height + 3) >> 2;
  const raw = new Uint8Array(bx * by * 16);
  const px = new Uint8Array(64), indices = new Uint8Array(16);
  for (let gy = 0; gy < by; gy++) {
    for (let gx = 0; gx < bx; gx++) {
      let solid = true;
      for (let y = 0; y < 4; y++) {
        const row = Math.min(gy * 4 + y, height - 1) * width;
        for (let x = 0; x < 4; x++) {
          const src = 4 * (row + Math.min(gx * 4 + x, width - 1)), dst = 4 * (4 * y + x);
          for (let c = 0; c < 4; c++) {
            px[dst + c] = data[src + c];
            if (px[dst + c] !== px[c]) solid = false;
          }
        }
      }
      const offset = (gy * bx + gx) * 16;
      if (solid) solidBlock(raw, offset, px);
      else gradientBlock(raw, offset, px, indices);
    }
  }
  return { compressed: zstdCompress(raw), rawLength: raw.length };
}

const ktxMagic = Uint8Array.of(0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 13, 10, 26, 10);
function isOpaque(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return false;
  return true;
}

export function encodeKtx2Uastc(rgba, width, height, { kind = 'color' } = {}) {
  checkPixels(rgba, width, height, kind, true);
  if (!isOpaque(rgba)) throw new RangeError('UASTC 只写不透明图（透明度要全是 255）');
  const levels = buildMipChain(rgba, width, height, kind).map(encodeLevel);
  const dfd = 80 + levels.length * 24;
  let offset = dfd + 44;
  const out = new Uint8Array(offset + levels.reduce((sum, level) => sum + level.compressed.length, 0));
  const view = new DataView(out.buffer);
  out.set(ktxMagic);
  const header = [0, 1, width, height, 0, 0, 1, levels.length, 2, dfd, 44];
  header.forEach((v, i) => view.setUint32(12 + 4 * i, v, true));
  const color = kind === 'color' ? 166 | (1 << 8) | (2 << 16) : 166 | (1 << 16);
  const descriptor = [44, 0, 2 | (40 << 16), color, 3 | (3 << 8), 16, 0, 127 << 16, 0, 0, 0xffffffff];
  descriptor.forEach((v, i) => view.setUint32(dfd + 4 * i, v, true));
  for (let i = levels.length - 1; i >= 0; i--) {
    const { compressed, rawLength } = levels[i], entry = 80 + i * 24;
    view.setBigUint64(entry, BigInt(offset), true);
    view.setBigUint64(entry + 8, BigInt(compressed.length), true);
    view.setBigUint64(entry + 16, BigInt(rawLength), true);
    out.set(compressed, offset);
    offset += compressed.length;
  }
  return out;
}

const pngMagic = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const dataView = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function nearestNeighbor(left, up, corner) {
  const p = left + up - corner;
  const dl = Math.abs(p - left), du = Math.abs(p - up), dc = Math.abs(p - corner);
  if (dl <= du && dl <= dc) return left;
  return du <= dc ? up : corner;
}

function decodePng(bytes) {
  if (!pngMagic.every((v, i) => bytes[i] === v)) throw new RangeError('图片数据不是 PNG');
  const view = dataView(bytes), idat = [];
  let width, height, depth, type, interlace, transparent = false;
  for (let pos = 8; pos < bytes.length;) {
    if (pos + 12 > bytes.length) throw new RangeError('PNG 分块越界');
    const size = view.getUint32(pos), tag = view.getUint32(pos + 4);
    const start = pos + 8;
    pos += 12 + size;
    if (pos > bytes.length) throw new RangeError('PNG 分块越界');
    if (tag === 0x49484452) { // IHDR
      if (size !== 13) throw new RangeError('PNG 分块越界');
      width = view.getUint32(start);
      height = view.getUint32(start + 4);
      depth = bytes[start + 8];
      type = bytes[start + 9];
      interlace = bytes[start + 12];
    } else if (tag === 0x49444154) idat.push(bytes.subarray(start, start + size)); // IDAT
    else if (tag === 0x74524e53) transparent = true; // tRNS：不解具体数值，有就按透明图处理
    else if (tag === 0x49454e44) break; // IEND
  }
  if (width === undefined) throw new RangeError('PNG 缺 IHDR');
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  if (depth !== 8 || !channels || interlace !== 0) {
    return { reason: `PNG 格式不支持（位深 ${depth}、颜色类型 ${type}、隔行 ${interlace}）` };
  }

  const stride = width * channels + 1, length = stride * height;
  let rows;
  try {
    // 行数和每行字节数由 IHDR 给定，解压时直接限制输出。
    rows = inflateSync(Buffer.concat(idat), { maxOutputLength: length });
  } catch {
    throw new RangeError('PNG 压缩数据无效');
  }
  if (rows.length < length) throw new RangeError('PNG 数据长度不够');
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = y * stride + 1, filter = rows[row - 1];
    if (filter > 4) throw new RangeError('PNG 行滤波类型不对');
    for (let j = 0; j < stride - 1 && filter; j++) {
      const i = row + j;
      const left = j >= channels ? rows[i - channels] : 0;
      const up = y ? rows[i - stride] : 0;
      const corner = y && j >= channels ? rows[i - stride - channels] : 0;
      let predictor;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else predictor = nearestNeighbor(left, up, corner);
      rows[i] += predictor;
    }
    for (let x = 0; x < width; x++) {
      const i = row + channels * x, dst = 4 * (width * y + x);
      rgba[dst] = rows[i];
      rgba[dst + 1] = channels >= 3 ? rows[i + 1] : rows[i];
      rgba[dst + 2] = channels >= 3 ? rows[i + 2] : rows[i];
      rgba[dst + 3] = type === 4 || type === 6 ? rows[i + channels - 1] : 255;
    }
  }
  return { rgba, width, height, transparent };
}

const glbMagic = 0x46546c67, jsonTag = 0x4e4f534a, binTag = 0x004e4942;
const extension = 'KHR_texture_basisu';
const embeddedOnly = '只支持全部数据内嵌在 BIN 块里的 GLB';
const align4 = n => Math.floor((n + 3) / 4) * 4;

function unpackGlb(glb) {
  const view = dataView(glb), read = i => view.getUint32(i, true);
  if (glb.length < 20 || read(0) !== glbMagic || read(4) !== 2) throw new RangeError('不是 GLB（魔数或版本不对）');
  if (read(8) !== glb.length) throw new RangeError('GLB 头记录的长度与字节数不符');
  if (read(16) !== jsonTag) throw new RangeError('GLB 第一个分块不是 JSON');
  const end = 20 + read(12);
  if (end > glb.length) throw new RangeError('GLB 分块越界');
  let gltf;
  try {
    gltf = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(glb.subarray(20, end)));
  } catch {
    throw new RangeError('GLB 里的 JSON 解析失败');
  }
  if (end === glb.length) return { gltf };
  if (end + 8 > glb.length) throw new RangeError('GLB 分块越界');
  if (read(end + 4) !== binTag) throw new RangeError('GLB 第二个分块不是 BIN');
  const binEnd = end + 8 + read(end);
  if (binEnd > glb.length) throw new RangeError('GLB 分块越界');
  // BIN 后面的分块原样记下，重新打包时接回去。
  return { gltf, bin: glb.subarray(end + 8, binEnd), tail: glb.subarray(binEnd) };
}

function imageKinds(gltf) {
  const kinds = gltf.images.map(() => new Set());
  function record(slot, kind) {
    const source = gltf.textures?.[slot?.index]?.source;
    kinds[source]?.add(kind);
  }
  for (const material of gltf.materials ?? []) {
    record(material.pbrMetallicRoughness?.baseColorTexture, 'color');
    record(material.pbrMetallicRoughness?.metallicRoughnessTexture, 'data');
    record(material.normalTexture, 'normal');
    record(material.occlusionTexture, 'data');
    record(material.emissiveTexture, 'color');
  }
  return kinds;
}

function viewBytes(bin, view) {
  if (!view) throw new RangeError('GLB 的 bufferView 越界');
  const offset = view.byteOffset ?? 0, length = view.byteLength;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bin.length) {
    throw new RangeError('GLB 的 bufferView 越界');
  }
  return bin.subarray(offset, offset + length);
}

function packGlb(gltf, bin, tail, replacements) {
  let binLength = 0;
  const parts = gltf.bufferViews.map((view, i) => {
    const bytes = replacements.get(i) ?? viewBytes(bin, view);
    view.byteOffset = binLength;
    view.byteLength = bytes.length;
    binLength += align4(bytes.length);
    return bytes;
  });
  gltf.buffers[0].byteLength = binLength;
  const json = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonLength = align4(json.length), binHeader = 20 + jsonLength;
  const out = new Uint8Array(binHeader + 8 + binLength + tail.length);
  const view = dataView(out);
  [glbMagic, 2, out.length, jsonLength, jsonTag].forEach((v, i) => view.setUint32(i * 4, v, true));
  out.set(json, 20);
  out.fill(0x20, 20 + json.length, binHeader);
  view.setUint32(binHeader, binLength, true);
  view.setUint32(binHeader + 4, binTag, true);
  parts.forEach((bytes, i) => out.set(bytes, binHeader + 8 + gltf.bufferViews[i].byteOffset));
  out.set(tail, binHeader + 8 + binLength);
  return out;
}

// 没被任何视图覆盖的字节可能由扩展按偏移直接引用，重排会把它们丢掉。不超过 3 个的零字节是对齐填充，不算。
function hasOrphanBytes(bin, views) {
  if (!bin) return false;
  const covered = new Uint8Array(bin.length);
  for (const v of views) {
    const start = v.byteOffset ?? 0, end = start + v.byteLength;
    // 坏视图留给后面的校验报错。
    if (v.buffer !== 0 || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > bin.length) return false;
    covered.fill(1, start, end);
  }
  for (let i = 0, gap = 0; i < bin.length; i++) {
    if (covered[i]) gap = 0;
    else if (bin[i] || ++gap > 3) return true;
  }
  return false;
}

export function rewriteGlbWithKtx2(glb, { strictAlpha = 'fallback-png' } = {}) {
  if (!ArrayBuffer.isView(glb) || !(glb instanceof Uint8Array)) throw new TypeError('需要 GLB 字节数组（Uint8Array）');
  if (strictAlpha !== 'fallback-png' && strictAlpha !== 'error') throw new RangeError('strictAlpha 只能是 fallback-png 或 error');
  const { gltf, bin, tail } = unpackGlb(glb);
  if (!gltf.images?.length) return { glb: new Uint8Array(glb), images: [] };
  const views = gltf.bufferViews ?? [];
  // 重排 BIN 只搬普通视图覆盖的字节，扩展单独引用的数据或别的 buffer 会丢，这类文件整份留原样。
  const keepAll = views.some(v => v.extensions) ? 'bufferView 带扩展（如网格压缩），整份文件不改写'
    : gltf.buffers?.length > 1 ? 'GLB 有不止一个 buffer，整份文件不改写'
      : gltf.buffers?.[0] && Object.hasOwn(gltf.buffers[0], 'uri') ? '第 0 个 buffer 带 uri，整份文件不改写'
        : gltf.buffers?.[0]?.extensions ? 'buffer 带扩展，整份文件不改写'
          : hasOrphanBytes(bin, views) ? 'BIN 里有不被任何 bufferView 覆盖的数据，整份文件不改写' : '';
  if (keepAll) return { glb: new Uint8Array(glb), images: gltf.images.map((_, image) => ({ image, action: 'kept', reason: keepAll })) };
  if (!bin || gltf.buffers?.some(b => Object.hasOwn(b, 'uri')) || views.some(v => v.buffer !== 0)) {
    throw new RangeError(embeddedOnly);
  }
  const kinds = imageKinds(gltf), viewUsers = new Map(), replacements = new Map();
  const fallbacks = new Set((gltf.textures ?? []).filter(t => t.extensions?.[extension]).map(t => t.source));
  for (const { bufferView } of gltf.images) viewUsers.set(bufferView, (viewUsers.get(bufferView) ?? 0) + 1);
  const images = gltf.images.map((image, i) => {
    const entry = { image: i, action: 'kept' };
    const uses = [...kinds[i]], index = image.bufferView;
    if (fallbacks.has(i)) return { ...entry, reason: '已被带 KHR_texture_basisu 的贴图当回退图' };
    if (!uses.length) return { ...entry, reason: '没被材质的标准贴图槽位引用' };
    if (uses.length > 1) return { ...entry, reason: '同一张图兼作' + uses.map(k => kindNames[k]).join('、') };
    const kind = entry.kind = uses[0];
    if (index === undefined) return { ...entry, reason: '不是内嵌在 BIN 里的图' };
    if (viewUsers.get(index) > 1) return { ...entry, reason: '和别的图共用同一段数据' };
    if (image.mimeType !== 'image/png') return { ...entry, reason: `不是 PNG（${image.mimeType ?? '未写类型'}）` };
    const { rgba, width, height, transparent, reason } = decodePng(viewBytes(bin, views[index]));
    if (reason) return { ...entry, reason };
    entry.width = width;
    entry.height = height;
    if ((width & 3) || (height & 3)) return { ...entry, reason: '宽高不是 4 的倍数' };
    if (transparent || !isOpaque(rgba)) {
      if (strictAlpha === 'error') throw new RangeError(`第 ${i} 张图的透明度不全是 255，UASTC 只写不透明图`);
      return { ...entry, reason: '透明度不全是 255' };
    }
    const bytes = encodeKtx2Uastc(rgba, width, height, { kind });
    replacements.set(index, bytes);
    image.mimeType = 'image/ktx2';
    return { ...entry, action: 'ktx2', bytes: bytes.length };
  });
  if (!replacements.size) return { glb: new Uint8Array(glb), images };
  if (!gltf.buffers?.[0]) throw new RangeError(embeddedOnly);
  for (const texture of gltf.textures) {
    if (texture.extensions?.[extension] || images[texture.source]?.action !== 'ktx2') continue;
    texture.extensions = { ...texture.extensions, [extension]: { source: texture.source } };
    delete texture.source;
  }
  for (const key of ['extensionsUsed', 'extensionsRequired']) {
    const list = gltf[key] ??= [];
    if (!list.includes(extension)) list.push(extension);
  }
  return { glb: packGlb(gltf, bin, tail, replacements), images };
}
