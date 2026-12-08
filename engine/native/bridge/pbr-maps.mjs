// 北冥引擎 · 从显示编码的颜色与几何引导分解材质，生成与烘焙图集对齐的贴图。
//   MATERIAL_PRESETS：冻结的部件材质先验表，数值是调节起点，并非实测的材料常数。
//   decomposeIntrinsicPbr(albedo, guide, { parts, curvature, openness, wear, roughnessGain }?)
//     → 宽高、部件预设名及逐像素粗糙度、金属度、起伏、细节法线 XY、凸边磨损。
//   applyToksvigRoughness(normalRgb, ormRgb, guide, { strength }?)
//     → 新的 ORM 字节图、抬高像素数 lifted、有效像素平均增量 meanDelta、最大增量 maxDelta。
//   buildAlignedPbrMaps(source, lowGuide, fullGuide, { strength, toksvig }?)
//     → 目标宽高、normalRgb、ormRgb、relief、原始覆盖 mask、补边数 dilatedTexels 和粗糙度修正统计。
//   引导含宽高、米制位置 pos、法线 nrm 和部件标签 label（0 为空），贴图第 0 行对应最大 v。
import { jointBilateralUpsampleRgba } from '../../paint/jbu.js';
import { dilateGutter } from './bake-maps.mjs';

function preset(kind, roughness, metalness, wearMetal, heightMetres, maxSlope) {
  return Object.freeze({ class: kind, roughness, metalness, wearMetal, heightMetres, maxSlope });
}

export const MATERIAL_PRESETS = Object.freeze({
  default: preset('dielectric', 0.88, 0, 0, 0.0004, 0.25),
  steel: preset('metal', 0.34, 0.90, 0.96, 0.0003, 0.22),
  iron: preset('metal', 0.46, 0.86, 0.96, 0.0003, 0.22),
  chrome: preset('metal', 0.20, 0.96, 0.96, 0.0003, 0.22),
  metal: preset('metal', 0.36, 0.86, 0.96, 0.0003, 0.22),
  copper: preset('copper', 0.44, 0.88, 0.96, 0.0003, 0.22),
  'painted-metal': preset('coated', 0.54, 0, 0.82, 0.00025, 0.20),
  'hard-surface': preset('coated', 0.48, 0, 0.68, 0.0004, 0.30),
  ceramic: preset('dielectric', 0.32, 0, 0, 0.002, 0.85),
  stone: preset('dielectric', 0.82, 0, 0, 0.0012, 0.45),
  wood: preset('dielectric', 0.62, 0, 0, 0.0007, 0.35),
  fabric: preset('dielectric', 0.88, 0, 0, 0.0009, 0.42),
  organic: preset('dielectric', 0.74, 0, 0, 0.0008, 0.38),
  rubber: preset('dielectric', 0.74, 0, 0, 0.0004, 0.25),
  plastic: preset('dielectric', 0.46, 0, 0, 0.0004, 0.25),
});

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const smoothStep = t => t * t * (3 - 2*t);
const q8 = x => Math.round(255 * clamp(x, 0, 1));
const matches = (array, Type, length) => array instanceof Type && array.length === length;

function resolveParts(parts, partCount) {
  if (!Array.isArray(parts)) throw new RangeError('parts 必须是数组');
  const names = new Array(Math.max(partCount, parts.length));
  for (let i = 0; i < names.length; i++) {
    const name = parts[i] === undefined ? 'default' : parts[i];
    if (typeof name !== 'string' || !Object.hasOwn(MATERIAL_PRESETS, name)) {
      throw new RangeError('未知的材质预设：' + String(name));
    }
    names[i] = name;
  }
  return names;
}

function checkGuide(g, name) {
  const dimension = x => Number.isInteger(x) && x >= 1 && x <= 8192;
  if (!g || typeof g !== 'object' || !dimension(g.width) || !dimension(g.height)) {
    throw new RangeError(name + ' 的宽高需要 1 到 8192 的整数');
  }
  const n = g.width * g.height;
  if (!matches(g.pos, Float32Array, 3*n) || !matches(g.nrm, Float32Array, 3*n) || !matches(g.label, Uint32Array, n)) {
    throw new RangeError(name + ' 的数组类型或长度不符');
  }
  return n;
}

function checkRange(x, max, name) {
  if (!Number.isFinite(x) || x < 0 || x > max) throw new RangeError(name + ' 需要 0 到 ' + max);
}

// 空法线和空标签共享同一覆盖边界；只有遇到无效标签才复制输入。仅打包时无需保存单位向量。
function readSurface(guide, needNormals) {
  const { nrm } = guide;
  let { label } = guide;
  const unit = needNormals ? new Float64Array(nrm.length) : null;
  let partCount = 0;
  for (let p = 0; p < label.length; p++) {
    if (!label[p]) continue;
    const i = 3*p, x = nrm[i], y = nrm[i+1], z = nrm[i+2];
    const len = Math.sqrt(x*x + y*y + z*z);
    if (!(len >= 1e-6)) {
      if (label === guide.label) label = label.slice();
      label[p] = 0;
      continue;
    }
    partCount = Math.max(partCount, label[p]);
    if (unit) {
      unit[i] = x/len;
      unit[i+1] = y/len;
      unit[i+2] = z/len;
    }
  }
  return { ...guide, label, unit, partCount };
}

function dot(unit, p, q) {
  const i = 3*p, j = 3*q;
  return unit[i]*unit[j] + unit[i+1]*unit[j+1] + unit[i+2]*unit[j+2];
}

function distanceSq(pos, p, q) {
  const i = 3*p, j = 3*q;
  const dx = pos[j]-pos[i], dy = pos[j+1]-pos[i+1], dz = pos[j+2]-pos[i+2];
  return dx*dx + dy*dy + dz*dz;
}

function colorFields(albedo, { label }, prior) {
  const n = label.length;
  const lum = new Float64Array(n), sat = new Float64Array(n), warm = new Float64Array(n), oxide = new Float64Array(n);
  const meanSat = new Float64Array(prior.length), counts = new Float64Array(prior.length);
  for (let p = 0; p < n; p++) {
    const r = albedo[3*p]/255, g = albedo[3*p+1]/255, b = albedo[3*p+2]/255;
    const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
    lum[p] = 0.2126*r + 0.7152*g + 0.0722*b;
    sat[p] = hi > 1e-4 ? (hi-lo)/hi : 0;
    warm[p] = (r-b)/Math.max(0.08, hi);
    const hueA = r >= g*1.01 && g >= b*1.02 && lum[p] < 0.76;
    const hueB = r >= g*1.20 && r >= b*1.32 && lum[p] < 0.56;
    let rust = 0;
    if (hueA || hueB) {
      const t = smoothStep(clamp((warm[p]-0.055)/(0.185-0.055), 0, 1));
      rust = hueB ? Math.max(t, Math.min(1, warm[p]*1.65)) : t;
    }
    const verd = g > r*1.18 && b > r*1.08 && sat[p] > 0.20 && lum[p] > 0.16 && lum[p] < 0.82
      ? Math.min(1, ((Math.min(g, b)-r)/Math.max(0.08, hi))*2.2) : 0;
    if (label[p]) {
      const k = label[p]-1;
      oxide[p] = prior[k].class === 'copper' ? verd : rust;
      meanSat[k] += sat[p];
      counts[k]++;
    }
  }
  for (let k = 0; k < counts.length; k++) if (counts[k]) meanSat[k] /= counts[k];
  return { lum, sat, warm, oxide, meanSat };
}

function filterLuminance(lum, { width, height, label, unit }) {
  const trust = new Float64Array(lum.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y*width+x;
      if (!label[p] || x < 1 || x+1 >= width || y < 1 || y+1 >= height ||
          !label[p-1] || !label[p+1] || !label[p-width] || !label[p+width]) continue;
      trust[p] = x < 2 || x+2 >= width || y < 2 || y+2 >= height ||
          !label[p-2] || !label[p+2] || !label[p-2*width] || !label[p+2*width] ? 0.45 : 1;
    }
  }
  function pass(src, dst, taps, horizontal) {
    const bound = horizontal ? width : height, stride = horizontal ? 1 : width;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y*width+x;
        if (!trust[p]) {
          dst[p] = src[p];
          continue;
        }
        let acc = 2*src[p], w = 2;
        const coord = horizontal ? x : y;
        for (const offset of taps) {
          if (coord+offset < 0 || coord+offset >= bound) continue;
          const q = p+offset*stride;
          if (label[q] !== label[p] || dot(unit, p, q) < 0.85) continue;
          acc += src[q];
          w++;
        }
        dst[p] = acc/w;
      }
    }
  }
  const tmp = new Float64Array(lum.length), smooth = new Float64Array(lum.length), coarse = new Float64Array(lum.length);
  const near = [-2, -1, 1, 2], far = [-6, -3, 3, 6];
  pass(lum, tmp, near, true);
  pass(tmp, smooth, near, false);
  pass(smooth, tmp, far, true);
  pass(tmp, coarse, far, false);
  return { trust, smooth, coarse };
}

export function decomposeIntrinsicPbr(albedo, guide, { parts = [], curvature, openness, wear = 0.65, roughnessGain = 0.9 } = {}) {
  const n = checkGuide(guide, 'guide');
  const { width, height } = guide;
  if (width > 2048 || height > 2048) throw new RangeError('分解的宽高不能超过 2048');
  if (!matches(albedo, Uint8Array, 3*n)) throw new RangeError('albedo 需要每像素三字节的 Uint8Array');
  for (const [name, field] of [['curvature', curvature], ['openness', openness]]) {
    if (field !== undefined && !matches(field, Float32Array, n)) throw new RangeError(name + ' 需要每像素一个数的 Float32Array');
  }
  checkRange(wear, 1, 'wear');
  checkRange(roughnessGain, 4, 'roughnessGain');
  const surface = readSurface(guide, true), { label, unit } = surface;
  const names = resolveParts(parts, surface.partCount), prior = names.map(name => MATERIAL_PRESETS[name]);
  const { lum, sat, warm, oxide, meanSat } = colorFields(albedo, surface, prior);
  const { trust, smooth, coarse } = filterLuminance(lum, surface);
  const roughness = new Float32Array(n), metalness = new Float32Array(n), relief = new Float32Array(n);
  const detailX = new Float32Array(n), detailY = new Float32Array(n), edgeWear = new Float32Array(n);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y*width+x;
      if (!label[p]) {
        relief[p] = 128;
        continue;
      }
      const k = label[p]-1, P = prior[k];
      const coated = P.class === 'coated', diel = P.class === 'dielectric', copper = P.class === 'copper';
      const open = openness?.[p] ?? 0.78, curv = curvature?.[p] ?? 0, tr = trust[p];
      let micro = 0, crease = 0, count = 0;
      function look(xx, yy) {
        if (xx < 0 || xx >= width || yy < 0 || yy >= height) return lum[p];
        const j = yy*width+xx;
        if (label[j] !== label[p]) return lum[p];
        const d = dot(unit, p, j);
        if (d < 0.85) {
          crease = Math.max(crease, 1-Math.max(0, d));
          return lum[p];
        }
        micro += Math.abs(lum[j]-lum[p]);
        count++;
        return lum[j];
      }
      const lL = look(x-1, y), lR = look(x+1, y), lD = look(x, y-1), lU = look(x, y+1);
      const gx = (lR-lL)*tr, gy = (lU-lD)*tr, meanVar = count ? micro/count : 0;
      const high = (lum[p]-smooth[p])*tr, med = (smooth[p]-coarse[p])*tr;
      const chip = Math.max(0, high)*2.2;
      const wv = clamp(wear*(0.75*curv*Math.max(0.25, open) + 0.45*crease*open + 0.35*chip*(curv > 0.08 ? 1 : 0.25)), 0, 1);
      edgeWear[p] = wv;

      // 曲率能磨亮表面；涂层只有在当前像素呈无彩钢色时才会磨穿。
      const ox = oxide[p], r = albedo[3*p]/255, g = albedo[3*p+1]/255, b = albedo[3*p+2]/255;
      const ach = sat[p] < 0.09 && lum[p] > 0.42 && lum[p] < 0.88 && ox < 0.06 && g <= Math.max(r, b)*1.03;
      const bare = coated && ach ? Math.min(1, ((0.09-sat[p])/0.09)*Math.min(1, (lum[p]-0.42)/0.16)) : 0;
      const cue = coated && ach && meanSat[k] > 0.14 ? Math.min(1, bare*(curv > 0.04 || high > 0.03 ? 1 : 0.65)) : 0;
      const exposed = coated ? Math.min(1, Math.max(wv*bare, cue*0.92)) : 0;
      const clean = Math.max(0, 1-ox*2.5);
      let m = P.metalness;
      if (diel) m = 0;
      else {
        if (coated) m = Math.max(m, smoothStep(clamp((exposed-0.34)/(0.62-0.34), 0, 1))*P.wearMetal);
        else if (m > 0) m = Math.min(1, m + 0.10*wv*clean);
        const crevice = open < 0.38 && lum[p] < 0.16 ? (0.38-open)*1.6*((0.16-lum[p])/0.16) : 0;
        const kill = smoothStep(clamp((ox-0.08)/0.24, 0, 1));
        m *= Math.max(0, 1-Math.min(1, ox*1.25)) * (1-0.88*kill) * Math.max(0.28, 1-crevice);
      }
      metalness[p] = clamp(m, 0, 1);

      const oxRough = copper ? ox : ox*smoothStep(clamp((warm[p]-0.19)/(0.37-0.19), 0, 1));
      let base = P.roughness;
      if (exposed > 0) base -= exposed*Math.max(0, base-0.32)*0.78;
      if (oxRough > 0) base += oxRough*Math.max(0, (copper ? 0.84 : 0.80)-base);
      const raw = (meanVar-0.03)*1.8*roughnessGain*tr*(1-0.45*exposed);
      const detail = oxRough > 0.25 ? clamp(raw, 0, 0.05) : raw;
      const cavity = 0.10*(1-open), polish = wv*(diel ? 0.04 : coated ? 0.05 : 0.09)*clean;
      roughness[p] = clamp(base + detail + cavity - polish, 0.14, 0.88);

      const rawH = (high < 0 ? high*440 : high*290*(1-0.85*cue)) +
        (med < 0 ? med*210 : med*145*(1-0.88*cue))*(coated ? 0.44 : 0.82);
      const step = oxRough*16 - cue*10 - wv*3 + (open-0.5)*18;
      relief[p] = clamp(Math.round(128 + rawH + step), 12, 244);
      const sc = (coated ? 3.2 : 4.0)*Math.max(0.12, 1-0.88*cue);
      let mx = -gx*sc, my = gy*sc;
      const mag = Math.sqrt(mx*mx + my*my);
      if (mag > 0.55) {
        mx *= 0.55/mag;
        my *= 0.55/mag;
      }
      detailX[p] = mx;
      detailY[p] = my;
    }
  }
  return { width, height, parts: names, roughness, metalness, relief, detailX, detailY, edgeWear };
}

function stepSq(pos, label, p, q) {
  if (label[q] !== label[p]) return Infinity;
  const d2 = distanceSq(pos, p, q);
  return d2 > 1e-12 ? d2 : Infinity;
}

export function applyToksvigRoughness(normalRgb, ormRgb, guide, { strength = 1 } = {}) {
  const n = checkGuide(guide, 'guide');
  if (!matches(normalRgb, Uint8Array, 3*n) || !matches(ormRgb, Uint8Array, 3*n)) {
    throw new RangeError('normalRgb 与 ormRgb 需要每像素三字节的 Uint8Array');
  }
  checkRange(strength, 4, 'strength');
  const out = new Uint8Array(ormRgb);
  if (strength === 0) return { ormRgb: out, lifted: 0, meanDelta: 0, maxDelta: 0 };

  const { width, height, pos, label, unit } = readSurface(guide, true);
  let valid = 0, lifted = 0, sum = 0, maxDelta = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y*width+x, id = label[p];
      if (!id) continue;
      valid++;
      // 用最近的连续步长限定半径，隔开同一部件在图集里相邻的不同表面。
      let minSq = Infinity;
      if (x > 0) minSq = stepSq(pos, label, p, p-1);
      if (x+1 < width) minSq = Math.min(minSq, stepSq(pos, label, p, p+1));
      if (y > 0) minSq = Math.min(minSq, stepSq(pos, label, p, p-width));
      if (y+1 < height) minSq = Math.min(minSq, stepSq(pos, label, p, p+width));
      const reach = Math.max(1e-8, 16*minSq);
      let gx = 0, gy = 0, gz = 0, gw = 0, tx = 0, ty = 0, tz = 0, tw = 0;
      for (let yy = Math.max(0, y-1); yy <= Math.min(height-1, y+1); yy++) {
        for (let xx = Math.max(0, x-1); xx <= Math.min(width-1, x+1); xx++) {
          const q = yy*width+xx;
          if (label[q] !== id || (q !== p && distanceSq(pos, p, q) > reach)) continue;
          const gd = q === p ? 1 : dot(unit, p, q);
          if (gd < 0.25) continue;
          const w = (yy === y ? 2 : 1)*(xx === x ? 2 : 1), i = 3*q;
          gx += w*unit[i];
          gy += w*unit[i+1];
          gz += w*unit[i+2];
          gw += w;
          if (gd >= 0.72) {
            const a = (normalRgb[i]-127.5)/127.5, b = (normalRgb[i+1]-127.5)/127.5;
            const c = Math.max(0.05, (normalRgb[i+2]-127.5)/127.5);
            const f = w/Math.sqrt(a*a + b*b + c*c);
            tx += a*f;
            ty += b*f;
            tz += c*f;
            tw += w;
          }
        }
      }
      const lt = tw > 0 ? Math.min(1, Math.sqrt(tx*tx + ty*ty + tz*tz)/tw) : 1;
      const lg = gw > 0 ? Math.min(1, Math.sqrt(gx*gx + gy*gy + gz*gz)/gw) : 1;
      const vt = lt < 0.9999 ? (1-Math.max(0.25, lt))/Math.max(0.25, lt) : 0;
      const vg = lg < 0.9999 ? (1-Math.max(0.35, lg))/Math.max(0.35, lg) : 0;
      const s2 = Math.min(0.35, strength*(vt + 0.45*vg));
      if (s2 <= 1e-6) continue;
      const i = 3*p+1, q0 = out[i], r0 = q0/255, r2 = r0*r0;
      const qn = Math.min(255, Math.max(q0, Math.round(Math.sqrt(Math.sqrt(Math.min(1, r2*r2 + 2*s2)))*255)));
      if (qn > q0) {
        out[i] = qn;
        lifted++;
        const delta = (qn-q0)/255;
        sum += delta;
        maxDelta = Math.max(maxDelta, delta);
      }
    }
  }
  return { ormRgb: out, lifted, meanDelta: valid ? sum/valid : 0, maxDelta };
}

function lowRgba(source, { width, height, label, unit, pos }, prior, strength) {
  const hm = new Float64Array(label.length);
  for (let p = 0; p < label.length; p++) {
    if (label[p]) hm[p] = (source.relief[p]/255-0.5)*Math.max(prior[label[p]-1].heightMetres, 0.00078);
  }
  function slope(p, lo, hi) {
    if (label[lo] !== label[p] || label[hi] !== label[p] || dot(unit, p, lo) < 0.80 || dot(unit, p, hi) < 0.80) return 0;
    const dist = Math.sqrt(distanceSq(pos, lo, hi));
    return dist > 1e-7 ? (hm[hi]-hm[lo])/dist : 0;
  }

  const material = new Float32Array(4*label.length), tilt = new Float32Array(4*label.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y*width+x;
      if (!label[p]) continue;
      let nx = x > 0 && x+1 < width ? -slope(p, p-1, p+1)*strength : 0;
      let ny = y > 0 && y+1 < height ? slope(p, p-width, p+width)*strength : 0;
      nx += source.detailX[p]*0.42*strength;
      ny += source.detailY[p]*0.42*strength;
      const limit = Math.max(prior[label[p]-1].maxSlope, 0.52), mag = Math.sqrt(nx*nx + ny*ny);
      if (mag > limit) {
        nx *= limit/mag;
        ny *= limit/mag;
      }
      const i = 4*p;
      material[i] = source.roughness[p];
      material[i+1] = source.metalness[p];
      material[i+2] = source.relief[p];
      material[i+3] = 1;
      tilt[i] = nx;
      tilt[i+1] = ny;
      tilt[i+3] = 1;
    }
  }
  return { material, tilt };
}

export function buildAlignedPbrMaps(source, lowGuide, fullGuide, { strength = 1, toksvig = 1 } = {}) {
  const n = checkGuide(lowGuide, 'lowGuide'), fullCount = checkGuide(fullGuide, 'fullGuide');
  if (!source || typeof source !== 'object' || source.width !== lowGuide.width || source.height !== lowGuide.height) {
    throw new RangeError('分解结果与低分辨率引导尺寸不符');
  }
  for (const key of ['roughness', 'metalness', 'relief', 'detailX', 'detailY']) {
    if (!matches(source[key], Float32Array, n)) throw new RangeError('分解结果的 ' + key + ' 长度不符');
  }
  checkRange(strength, 4, 'strength');
  checkRange(toksvig, 4, 'toksvig');
  const names = resolveParts(source.parts, 0), prior = names.map(name => MATERIAL_PRESETS[name]);
  const low = readSurface(lowGuide, true);
  if (low.partCount > names.length) throw new RangeError('引导里的部件号超出 parts');
  const full = lowGuide === fullGuide ? low : readSurface(fullGuide, false);
  if (full.partCount > names.length) throw new RangeError('引导里的部件号超出 parts');

  const { width, height, label } = full;
  const sameSize = width === low.width && height === low.height;
  const align = rgba => sameSize ? { data: rgba } : jointBilateralUpsampleRgba(rgba, low, full);
  const { material, tilt } = lowRgba(source, low, prior, strength);
  const A = align(material), B = align(tilt);
  const normalRgb = new Uint8Array(3*fullCount), relief = new Uint8Array(fullCount), mask = new Uint8Array(fullCount);
  let ormRgb = new Uint8Array(3*fullCount);
  for (let p = 0; p < fullCount; p++) {
    const i = 3*p, j = 4*p;
    ormRgb[i] = 255;
    if (!label[p]) {
      normalRgb[i] = 128;
      normalRgb[i+1] = 128;
      normalRgb[i+2] = 255;
      ormRgb[i+1] = 204;
      relief[p] = 128;
      continue;
    }
    mask[p] = 1;
    const P = prior[label[p]-1];
    const hasMaterial = sameSize || A.valid[p], hasTilt = sameSize || B.valid[p];
    const r = hasMaterial ? A.data[j] : P.roughness;
    const m = hasMaterial ? A.data[j+1] : (P.class === 'metal' || P.class === 'copper' ? P.metalness : 0);
    const h = hasMaterial ? A.data[j+2] : 128;
    const nx = hasTilt ? B.data[j] : 0, ny = hasTilt ? B.data[j+1] : 0;
    const len = Math.sqrt(nx*nx + ny*ny + 1);
    normalRgb[i] = q8(nx/len*0.5 + 0.5);
    normalRgb[i+1] = q8(ny/len*0.5 + 0.5);
    normalRgb[i+2] = q8(1/len*0.5 + 0.5);
    ormRgb[i+1] = Math.round(255*clamp(r, 0.08, 1));
    ormRgb[i+2] = q8(m);
    relief[p] = Math.round(clamp(h, 0, 255));
  }

  let lifted = 0, meanDelta = 0, maxDelta = 0;
  if (toksvig > 0) ({ ormRgb, lifted, meanDelta, maxDelta } = applyToksvigRoughness(normalRgb, ormRgb, full, { strength: toksvig }));
  const dilatedTexels = dilateGutter([normalRgb, ormRgb, relief], mask.slice(), width, height, 8);
  return { width, height, normalRgb, ormRgb, relief, mask, dilatedTexels, toksvig: { lifted, meanDelta, maxDelta } };
}
