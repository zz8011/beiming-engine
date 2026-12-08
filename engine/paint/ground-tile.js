// 北冥引擎 · 地面平铺：按世界尺度铺地砖，保留绘制的区域色调，在墙脚叠加污迹。
//   standingFloorY(eyeYs, eyeHeight, fallback?) → 按视点高度票选出的站立层高度（米）。
//   wallNearness(bvh, bounds, floorY, { step, farMetres }?) → { data, width, height, origin, step }，
//       从世界 XZ 格心发水平射线，得到靠近障碍物的程度（0~1）。
//   balanceTiles(tiles) → 1~3 张校正偏色的 RGBA 字节图，第一张是原图的副本。
//   tileDirectionality(rgba, size, { cells }?) → 横竖轴方向性。第一张地砖得分 > 0.25 时
//       铺地用 rotate: 'none'，否则用 'free'。
//   paintedGroundTone(guide, painted, field, firstTile, opts) → { toneGain, colourBias, groundTexels,
//       sampledTexels }，在世界 XZ 格上模糊可信地面样本，以局部亮暗和整体颜色校正地砖。
//   tileGround(guide, tiles, opts) → { rgba, laid, count }，在选中的引导页纹素上以米为单位铺地砖，
//       opts 指定边长、铺法、地面高度或部件、边缘场 nearness 与同尺寸三通道增益 toneGain。
import { clamp, hashi, lerp, ss } from '../core/math.js';
import { raycast } from '../form/bvh.js';

const TILE_ERROR = '需要 1 到 3 张等大的 RGBA 地砖图';
const GUIDE_ERROR = '引导页或绘制结果的数组长度不符';
const ROOT3 = Math.sqrt(3), H = ROOT3 / 2;
const RAYS = [[1,0,0], [H,0,0.5], [0.5,0,H], [0,0,1], [-0.5,0,H], [-H,0,0.5],
  [-1,0,0], [-H,0,-0.5], [-0.5,0,-H], [0,0,-1], [0.5,0,-H], [H,0,-0.5]];
const QUARTERS = [[1,0], [0,1], [-1,0], [0,-1]];
const GRIME_RGB = [0.5, 0.47, 0.43];
const lum = (r, g, b) => 0.3 * r + 0.6 * g + 0.1 * b;
const positive = v => Number.isFinite(v) && v > 0;
const bilinear = (a, b, c, d, tx, ty) =>
  (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;

function isGround(guide, p, floorY, parts, floorBand, allFacing) {
  const label = guide.label[p], ny = guide.nrm[3 * p + 1];
  if (!label) return false;
  return parts.length ? (allFacing || ny >= 0.7) && parts.includes(label - 1)
    : ny >= 0.85 && Math.abs(guide.pos[3 * p + 1] - floorY) <= floorBand;
}

function guideLength(guide) {
  const n = guide?.width * guide?.height;
  if (guide?.pos?.length !== 3*n || guide?.nrm?.length !== 3*n ||
      guide?.label?.length !== n || guide?.texelSize?.length !== n) throw new RangeError(GUIDE_ERROR);
  return n;
}

export function standingFloorY(eyeYs, eyeHeight, fallback = 0) {
  if (!(Array.isArray(eyeYs) || (ArrayBuffer.isView(eyeYs) && typeof eyeYs.length === 'number')) ||
      !Number.isFinite(eyeHeight) || !Number.isFinite(fallback)) throw new RangeError('视点高度必须是有限数');
  const votes = new Map();
  for (const e of eyeYs) {
    if (!Number.isFinite(e)) throw new RangeError('视点高度必须是有限数');
    const y = Math.round((e - eyeHeight) * 10) / 10 + 0;
    votes.set(y, (votes.get(y) ?? 0) + 1);
  }
  let best = fallback, most = 0;
  for (const [y, count] of votes) {
    if (count > most) { best = y; most = count; }
  }
  return best;
}

export function wallNearness(bvh, bounds, floorY, { step = 0.25, farMetres = 1 } = {}) {
  const { min, max } = bounds ?? {};
  const triple = v => v?.length === 3 && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
  if (!triple(min) || !triple(max) || !Number.isFinite(floorY) || !positive(step) ||
      !Number.isFinite(farMetres) || farMetres <= 0.1) throw new RangeError('无效的范围、格距或探测距离');
  const width = Math.max(1, Math.ceil((max[0] - min[0]) / step));
  const height = Math.max(1, Math.ceil((max[2] - min[2]) / step));
  const data = new Float32Array(width * height), opts = { tMax: farMetres };
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const origin = [min[0] + (i + 0.5) * step, floorY + 0.3, min[2] + (j + 0.5) * step];
      let nearest = farMetres;
      for (const dir of RAYS) {
        const hit = raycast(bvh, origin, dir, opts);
        if (hit && hit.t < nearest) nearest = hit.t;
      }
      data[j * width + i] = 1 - ss((nearest - 0.1) / (farMetres - 0.1));
    }
  }
  return { data, width, height, origin: [min[0], min[2]], step };
}

function validTiles(tiles, length) {
  if (!Array.isArray(tiles) || tiles.length < 1 || tiles.length > 3 || !length || length % 4 !== 0) return false;
  for (const t of tiles) if (!(t instanceof Uint8Array) || t.length !== length) return false;
  return true;
}

function mean(tile) {
  const m = [0, 0, 0];
  for (let p = 0; p < tile.length; p += 4) {
    for (let c = 0; c < 3; c++) m[c] += tile[p + c];
  }
  return m.map(v => v / (tile.length / 4) / 255);
}

export function balanceTiles(tiles) {
  if (!validTiles(tiles, tiles?.[0]?.length)) throw new RangeError(TILE_ERROR);
  const ref = mean(tiles[0]), out = [new Uint8Array(tiles[0])];
  for (let k = 1; k < tiles.length; k++) {
    const tile = tiles[k], m = mean(tile);
    const keep = clamp(lum(...m) / Math.max(lum(...ref), 0.02), 0.7, 1.15);
    const gain = ref.map((v, c) => v / Math.max(m[c], 0.02) * keep);
    const balanced = new Uint8Array(tile.length);
    for (let p = 0; p < tile.length; p += 4) {
      for (let c = 0; c < 3; c++) balanced[p + c] = clamp(Math.round(tile[p + c] * gain[c]), 0, 255);
      balanced[p + 3] = 255;
    }
    out.push(balanced);
  }
  return out;
}

export function tileDirectionality(rgba, size, { cells = 256 } = {}) {
  if (!Number.isInteger(size) || size <= 0 || !(rgba instanceof Uint8Array) || rgba.length !== 4*size*size ||
      !Number.isInteger(cells) || cells < 3) throw new RangeError('无效的地砖图或取样格数');
  const step = size / cells, sub = Math.max(1, step / 3), light = new Float64Array(cells * cells);
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      let sum = 0, count = 0;
      for (let dy = 0; dy < step; dy += sub) {
        const row = Math.min(size - 1, Math.floor(y * step + dy));
        for (let dx = 0; dx < step; dx += sub) {
          const p = 4 * (row * size + Math.min(size - 1, Math.floor(x * step + dx)));
          sum += lum(rgba[p] / 255, rgba[p + 1] / 255, rgba[p + 2] / 255);
          count++;
        }
      }
      light[y * cells + x] = sum / count;
    }
  }
  let re = 0, total = 0;
  for (let y = 1; y < cells - 1; y++) {
    for (let x = 1; x < cells - 1; x++) {
      const i = y * cells + x;
      const xx = (light[i + 1] - light[i - 1]) ** 2, yy = (light[i + cells] - light[i - cells]) ** 2;
      const m = xx + yy;
      if (m < 1e-6) continue;
      re += ((xx - yy) ** 2 - 4 * xx * yy) / m;
      total += m;
    }
  }
  return total > 0 ? Math.max(0, re / total) : 0;
}

function blurBoxes(a, tmp, w, h, r) {
  for (let pass = 0; pass < 3; pass++) {
    for (let j = 0; j < h; j++) {
      const row = j * w;
      let acc = 0;
      for (let i = -r; i < w; i++) {
        if (i + r < w) acc += a[row + i + r];
        if (i - r - 1 >= 0) acc -= a[row + i - r - 1];
        if (i >= 0) tmp[row + i] = acc;
      }
    }
    for (let i = 0; i < w; i++) {
      let acc = 0;
      for (let j = -r; j < h; j++) {
        if (j + r < h) acc += tmp[(j + r) * w + i];
        if (j - r - 1 >= 0) acc -= tmp[(j - r - 1) * w + i];
        if (j >= 0) a[j * w + i] = acc;
      }
    }
  }
}

export function paintedGroundTone(guide, painted, field, firstTile, {
  floorY, parts = [], floorBand = 0.15, allFacing = false, blurMetres = 1.5, gainLimits = [0.85, 1.15],
} = {}) {
  const n = guideLength(guide);
  if (painted?.rgba?.length !== 4*n || painted?.trust?.length !== n) throw new RangeError(GUIDE_ERROR);
  if (!parts.length && !Number.isFinite(floorY)) throw new RangeError('没给地面高度');
  if (!positive(blurMetres) || gainLimits[0] > gainLimits[1]) throw new RangeError('无效的模糊半径或增益范围');
  if (!validTiles([firstTile], firstTile?.length)) throw new RangeError(TILE_ERROR);

  const { width, height, origin, step } = field, cells = width * height;
  const count = new Float64Array(cells), sums = Array.from({ length: 3 }, () => new Float64Array(cells));
  const tot = [0, 0, 0];
  let groundTexels = 0, sampledTexels = 0;
  for (let p = 0; p < n; p++) {
    if (!isGround(guide, p, floorY, parts, floorBand, allFacing)) continue;
    groundTexels++;
    if (!(painted.trust[p] > 0)) continue;
    sampledTexels++;
    const x = Math.floor((guide.pos[3*p] - origin[0]) / step);
    const z = Math.floor((guide.pos[3*p + 2] - origin[1]) / step), i = z * width + x;
    const inside = x >= 0 && x < width && z >= 0 && z < height;
    for (let c = 0; c < 3; c++) {
      const v = painted.rgba[4*p + c];
      tot[c] += v;
      if (inside) sums[c][i] += v;
    }
    if (inside) count[i]++;
  }
  const colourBias = sampledTexels < 50 ? [1, 1, 1] :
    mean(firstTile).map((m, c) => clamp(tot[c] / sampledTexels / Math.max(m, 0.02), 0.6, 1.6));
  const r = Math.max(1, Math.round(blurMetres / step)), tmp = new Float64Array(cells);
  for (const a of [count, ...sums]) blurBoxes(a, tmp, width, height, r);
  const side = (2 * r + 1) ** 6, overall = sampledTexels ? lum(...tot) / sampledTexels : 0;
  const toneGain = new Float32Array(3 * cells);
  for (let i = 0; i < cells; i++) {
    const trust = Math.min(1, count[i] / side / 2);
    const local = overall > 0 && count[i] > 0 ? lum(sums[0][i], sums[1][i], sums[2][i]) / count[i] / overall : 1;
    const g = clamp(lerp(1, local, trust), gainLimits[0], gainLimits[1]);
    for (let c = 0; c < 3; c++) toneGain[3*i + c] = clamp(g * colourBias[c], 0, 2);
  }
  return { toneGain, colourBias, groundTexels, sampledTexels };
}

function pyramid(tile, size) {
  let rgb = new Float32Array(3 * size * size);
  for (let i = 0; i < size * size; i++) {
    for (let c = 0; c < 3; c++) rgb[3*i + c] = tile[4*i + c] / 255;
  }
  const levels = [rgb];
  for (let s = size / 2; s >= 1; s /= 2) {
    const next = new Float32Array(3 * s * s), stride = 3 * 2 * s;
    for (let y = 0; y < s; y++) {
      for (let x = 0; x < s; x++) {
        const p = 2*y*stride + 6*x;
        for (let c = 0; c < 3; c++) {
          next[3*(y*s + x) + c] = (rgb[p+c] + rgb[p+3+c] + rgb[p+stride+c] + rgb[p+stride+3+c]) / 4;
        }
      }
    }
    levels.push(next);
    rgb = next;
  }
  return levels;
}

function mirror(i, s) {
  const period = 2 * s, m = ((i % period) + period) % period;
  return m < s ? m : period - 1 - m;
}

function sample(data, channels, a, b, c, d, tx, ty, k) {
  return bilinear(data[a*channels+k], data[b*channels+k], data[c*channels+k], data[d*channels+k], tx, ty);
}

// 三张图共用四个取样点，块色直接写入调用方复用的 RGB 缓冲。
function tileAt(maps, s, u, v, worn, dirty, out, offset) {
  const x = u * s - 0.5, y = v * s - 0.5, ix = Math.floor(x), iy = Math.floor(y);
  const tx = x - ix, ty = y - iy, x0 = mirror(ix, s), x1 = mirror(ix + 1, s);
  const row0 = mirror(iy, s) * s, row1 = mirror(iy + 1, s) * s;
  const a = row0 + x0, b = row0 + x1, c = row1 + x0, d = row1 + x1;
  for (let k = 0; k < 3; k++) {
    let value = sample(maps[0], 3, a, b, c, d, tx, ty, k);
    if (maps[2] && worn > 0) value = lerp(value, sample(maps[2], 3, a, b, c, d, tx, ty, k), worn);
    if (maps[1] && dirty > 0) value = lerp(value, sample(maps[1], 3, a, b, c, d, tx, ty, k), dirty);
    out[offset + k] = value;
  }
}

function lattice(ix, iy, seed, k) {
  return hashi(Math.imul(ix, 0x27d4eb2d) ^ Math.imul(iy, 0x165667b1) ^ Math.imul(seed * 64 + k, 0x9e3779b1));
}

function noise(x, y, seed, k) {
  const ix = Math.floor(x), iy = Math.floor(y);
  return bilinear(lattice(ix, iy, seed, k), lattice(ix + 1, iy, seed, k),
    lattice(ix, iy + 1, seed, k), lattice(ix + 1, iy + 1, seed, k), ss(x - ix), ss(y - iy));
}

export function tileGround(guide, tiles, {
  size, tileMetres = 3, patchMetres = 0.75, rotate = 'free', noiseSeed = 7,
  floorY, parts = [], floorBand = 0.15, allFacing = false, layout = 'patches', grime = 1, nearness, toneGain,
} = {}) {
  if (!Number.isInteger(size) || size < 1 || size > 4096 || (size & (size - 1)) !== 0 ||
      !validTiles(tiles, 4 * size * size)) {
    throw new RangeError('地砖图必须是 1 到 3 张、边长为 2 的幂（1 到 4096）的等大 RGBA');
  }
  if (!positive(tileMetres) || !positive(patchMetres)) throw new RangeError('无效的地砖尺寸或分块尺寸');
  if (!['free', 'quarter', 'none'].includes(rotate)) throw new RangeError('未知的转动方式');
  if (!['patches', 'mirrored'].includes(layout)) throw new RangeError('未知的铺法');
  if (!Number.isInteger(noiseSeed) || noiseSeed < 0 || noiseSeed > 16777215) throw new RangeError('噪声种子必须是 0 到 16777215 的整数');
  const n = guideLength(guide);
  if (!parts.length && !Number.isFinite(floorY)) throw new RangeError('没给地面高度');
  const { width, height, data, origin, step } = nearness ?? {}, cells = width * height;
  if (!(toneGain instanceof Float32Array) || toneGain.length !== 3*cells || data?.length !== cells) {
    throw new RangeError('色调增益与边缘场尺寸不符');
  }

  const span = Math.min(patchMetres, tileMetres / 4), means = tiles.map(mean);
  const pyramids = tiles.map(t => pyramid(t, size)), top = Math.log2(size);
  const levels = pyramids[0].map((_, i) => pyramids.map(levelsOfTile => levelsOfTile[i]));
  const colour = [0, 0, 0], patches = new Float64Array(9);
  const rgba = new Float32Array(4*n), laid = new Uint8Array(n);

  function patch(ix, iy, weight, offset, px, py, maps, s, worn, dirty) {
    let co = 1, si = 0;
    if (rotate === 'free') {
      const angle = 2 * Math.PI * lattice(ix, iy, noiseSeed, 7);
      co = Math.cos(angle); si = Math.sin(angle);
    } else if (rotate === 'quarter') {
      [co, si] = QUARTERS[Math.floor(4 * lattice(ix, iy, noiseSeed, 7))];
    }
    const dx = (px - (ix + 0.5 * iy) * span) / tileMetres, dy = (py - iy * H * span) / tileMetres;
    const u = co * dx - si * dy + 0.25 + 0.5 * lattice(ix, iy, noiseSeed, 8);
    const v = si * dx + co * dy + 0.25 + 0.5 * lattice(ix, iy, noiseSeed, 9);
    tileAt(maps, s, u, v, worn, dirty, patches, offset);
    return weight ** 4 * (lum(patches[offset], patches[offset+1], patches[offset+2]) + 0.05) ** 2;
  }

  function blendPatches(px, py, maps, s, worn, dirty) {
    const sx = (px - py / ROOT3) / span, sy = py * (2 / ROOT3) / span;
    const bx = Math.floor(sx), by = Math.floor(sy), fx = sx - bx, fy = sy - by;
    const upper = fx + fy > 1;
    let w0 = patch(upper ? bx+1 : bx, upper ? by+1 : by, upper ? fx+fy-1 : 1-fx-fy, 0, px, py, maps, s, worn, dirty);
    let w1 = patch(bx+1, by, upper ? 1-fy : fx, 3, px, py, maps, s, worn, dirty);
    let w2 = patch(bx, by+1, upper ? 1-fx : fy, 6, px, py, maps, s, worn, dirty);
    const sw = Math.max(w0 + w1 + w2, 1e-6);
    w0 /= sw; w1 /= sw; w2 /= sw;
    const nrm = Math.sqrt(w0*w0 + w1*w1 + w2*w2);
    for (let c = 0; c < 3; c++) {
      let m = means[0][c];
      if (means[2]) m = lerp(m, means[2][c], worn);
      if (means[1]) m = lerp(m, means[1][c], dirty);
      colour[c] = m + ((patches[c] - m)*w0 + (patches[3+c] - m)*w1 + (patches[6+c] - m)*w2) / nrm;
    }
  }

  let count = 0;
  for (let p = 0; p < n; p++) {
    if (!isGround(guide, p, floorY, parts, floorBand, allFacing)) continue;
    const x = guide.pos[3*p], y = guide.pos[3*p+1], z = guide.pos[3*p+2];
    let px = x, py = z;
    if (allFacing) {
      const nx = Math.abs(guide.nrm[3*p]), ny = Math.abs(guide.nrm[3*p+1]), nz = Math.abs(guide.nrm[3*p+2]);
      if (ny < nx || ny < nz) { px = nx > nz ? z : x; py = y; }
    }
    const fp = guide.texelSize[p] / tileMetres * size;
    let level = 0;
    while (level < top && (1 << (level + 1)) <= fp) level++;
    const maps = levels[level], s = size >> level;

    // 边缘场与色调场固定在世界 XZ 格心，侧面投影只改变地砖和噪声的坐标。
    const gx = clamp((x - origin[0]) / step - 0.5, 0, width - 1);
    const gz = clamp((z - origin[1]) / step - 0.5, 0, height - 1);
    const x0 = Math.floor(gx), x1 = Math.min(width - 1, x0 + 1);
    const z0 = Math.floor(gz), z1 = Math.min(height - 1, z0 + 1);
    const a = z0*width + x0, b = z0*width + x1, c = z1*width + x0, d = z1*width + x1;
    const tx = gx - x0, tz = gz - z0;
    const e0 = sample(data, 1, a, b, c, d, tx, tz, 0) * grime;
    const n1 = 0.65 * noise(px/4.3, py/4.3, noiseSeed, 1) + 0.35 * noise(px/1.3, py/1.3, noiseSeed, 2);
    const n2 = 0.65 * noise(px/5.1, py/5.1, noiseSeed, 3) + 0.35 * noise(px/1.7, py/1.7, noiseSeed, 4);
    const dirty = ss((0.8*n1 + 0.7*e0 - 0.5) / (0.8 - 0.5));
    const worn = ss((n2 - 0.5) / (0.75 - 0.5)) * (1 - dirty);
    if (layout === 'mirrored') tileAt(maps, s, px / tileMetres, py / tileMetres, worn, dirty, colour, 0);
    else blendPatches(px, py, maps, s, worn, dirty);
    const nt = 0.95 + 0.1 * noise(px/3.7, py/3.7, noiseSeed, 5);
    const e = e0 * (0.6 + 0.8 * noise(px*1.9, py*1.9, noiseSeed, 6));
    const dk = clamp(0.7 * e, 0, 0.6);
    for (let k = 0; k < 3; k++) {
      const v = colour[k] * sample(toneGain, 3, a, b, c, d, tx, tz, k) * nt;
      rgba[4*p + k] = clamp(lerp(v, v * GRIME_RGB[k], dk));
    }
    rgba[4*p + 3] = 1;
    laid[p] = 1;
    count++;
  }
  return { rgba, laid, count };
}
