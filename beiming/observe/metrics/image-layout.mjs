import { srgbToLab, deltaE00 } from '../../../core/verify/perceptual.mjs';

// 输入 RGBA8 为显示空间 sRGB，三个色分量按原码值量测。坐标原点在左上。
function check(ok, message) { if (!ok) throw new RangeError(message); }
function image({ width, height, rgba }) {
  check(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0 &&
    rgba instanceof Uint8Array && rgba.length === width * height * 4, '无效 RGBA 帧');
}
function rgb(color) {
  check(color?.length === 3 && color.every(c => Number.isInteger(c) && c >= 0 && c <= 255), '无效 RGB 色值');
}
function tolerance(tol) { check(Number.isFinite(tol) && tol >= 0 && tol <= 255, '无效色值容差'); }
function difference(data, i, color) {
  return Math.max(Math.abs(data[i] - color[0]), Math.abs(data[i + 1] - color[1]), Math.abs(data[i + 2] - color[2]));
}

// regions 的 x/y/width/height 单位为像素。lines 的 axis 为法向轴，start/end 为切向半开区间。
export function layoutEdges(frame, { regions = [], lines = [], tol = 0 } = {}) {
  image(frame);
  tolerance(tol);
  const { width, height, rgba } = frame;
  const failed = new Uint8Array(width * height);
  let failedCount = 0;
  function rectangle({ x, y, width: w, height: h, color }) {
    rgb(color);
    check([x, y, w, h].every(Number.isInteger) && x >= 0 && y >= 0 && w > 0 && h > 0 &&
      x + w <= width && y + h <= height, '矩形超出画面');
    const cr = color[0], cg = color[1], cb = color[2];
    let mismatch = 0, maxError = 0;
    for (let row = y, endRow = y + h; row < endRow; row++) {
      let pixel = row * width + x, idx = pixel * 4;
      for (let col = x, endCol = x + w; col < endCol; col++, pixel++, idx += 4) {
        let dr = rgba[idx] - cr; if (dr < 0) dr = -dr;
        let dg = rgba[idx + 1] - cg; if (dg < 0) dg = -dg;
        let db = rgba[idx + 2] - cb; if (db < 0) db = -db;
        const diff = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
        if (diff > maxError) maxError = diff;
        if (diff > tol) {
          if (!failed[pixel]) { failed[pixel] = 1; failedCount++; }
          mismatch++;
        }
      }
    }
    return { mismatch, maxError };
  }
  const rectangles = regions.map(rectangle);
  const separators = lines.map(({ axis, position, start = 0, end = axis === 'x' ? height : width, color }) => {
    const vertical = axis === 'x';
    check(vertical || axis === 'y', '分隔线轴无效');
    const expected = rectangle({ color, x: vertical ? position : start, y: vertical ? start : position,
      width: vertical ? 1 : end - start, height: vertical ? end - start : 1 });
    let best = Infinity, observed = position;
    for (let p = 0; p < (vertical ? width : height); p++) {
      let error = 0;
      for (let t = start; t < end; t++) error += difference(rgba, (vertical ? t * width + p : p * width + t) * 4, color);
      if (error < best || (error === best && Math.abs(p - position) < Math.abs(observed - position))) {
        best = error; observed = p;
      }
    }
    return { ...expected, position, observed, offset: observed - position };
  });
  return { metric: 'metric:layoutEdges', value: failedCount,
    details: { regions: rectangles, lines: separators }, unit: 'px' };
}

export function pixelBbox(frame, bgColor, tol = 0) {
  image(frame); rgb(bgColor); tolerance(tol);
  const { width, height, rgba } = frame;
  const br = bgColor[0], bg = bgColor[1], bb = bgColor[2];
  let left = width, top = height, right = -1, bottom = -1, pixels = 0;
  for (let y = 0; y < height; y++) {
    let idx = y * width * 4;
    for (let x = 0; x < width; x++, idx += 4) {
      const dr = rgba[idx] - br, dg = rgba[idx + 1] - bg, db = rgba[idx + 2] - bb;
      if (dr <= tol && dr >= -tol && dg <= tol && dg >= -tol && db <= tol && db >= -tol) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      pixels++;
    }
  }
  const box = pixels ? [left, top, right - left + 1, bottom - top + 1] : [0, 0, 0, 0];
  return { metric: 'metric:pixelBbox', value: box, unit: 'px', details: {
    normalized: box.map((v, i) => v / (i % 2 ? height : width)),
    areaFraction: box[2] * box[3] / (width * height), pixelFraction: pixels / (width * height),
  } };
}

// 按像素频数选实际出现的主色，频数相同按 RGB 排序。value 是整帧到最近主色的平均 ΔE00。
export function colorPalette(frame, k = 6) {
  image(frame); check(Number.isInteger(k) && k >= 1, '主色数须为正整数');
  const counts = new Map(), data = frame.rgba;
  if (data.length > 0) {
    let lastKey = (data[0] << 16) | (data[1] << 8) | data[2];
    let run = 1;
    for (let i = 4; i < data.length; i += 4) {
      const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      if (key === lastKey) { run++; continue; }
      counts.set(lastKey, (counts.get(lastKey) ?? 0) + run);
      lastKey = key;
      run = 1;
    }
    counts.set(lastKey, (counts.get(lastKey) ?? 0) + run);
  }
  const colors = [...counts].sort(([a, na], [b, nb]) => nb - na || a - b);
  const unpack = n => [n >> 16, (n >> 8) & 255, n & 255];
  const palette = colors.slice(0, k).map(([key, count]) => ({ rgb: unpack(key), share: count / (data.length / 4) }));
  const labs = palette.map(p => srgbToLab(...p.rgb));
  let total = 0;
  for (let i = k; i < colors.length; i++) {
    const [key, count] = colors[i], lab = srgbToLab(...unpack(key));
    let nearest = Infinity;
    for (const center of labs) nearest = Math.min(nearest, deltaE00(lab, center));
    total += count * nearest;
  }
  return { metric: 'metric:colorPalette', value: total / (data.length / 4), details: { palette }, unit: 'deltaE00' };
}

// 以帧中心作缩放原点，估计 A 到 B 的变换。候选在重叠区按最近邻灰度平均绝对差排名。
export function motionZoomPan(grayA, grayB, width, height, { maxPan = 8,
  scales = Array.from({ length: 17 }, (_, i) => (32 + i) / 40) } = {}) {
  check([width, height].every(v => Number.isInteger(v) && v > 0) &&
    [grayA, grayB].every(g => g instanceof Uint8Array && g.length === width * height), '无效灰度帧');
  check(Number.isInteger(maxPan) && maxPan >= 0 && scales.length && scales.every(v => Number.isFinite(v) && v > 0), '无效搜索范围');
  const cx = (width - 1) / 2, cy = (height - 1) / 2;
  const step = Math.max(1, Math.ceil(Math.max(width, height) / 48));
  const nx = Math.ceil(width / step), ny = Math.ceil(height / step);
  const samples = nx * ny, minSamples = samples / 2;
  const mx = Math.min(maxPan, width - 1), my = Math.min(maxPan, height - 1);
  const scaleFactor = Math.max(1, cx, cy);
  const subB = new Uint8Array(samples);
  for (let iy = 0, y = 0; iy < ny; iy++, y += step) {
    const rowB = y * width, dst = iy * nx;
    for (let ix = 0, x = 0; ix < nx; ix++, x += step) subB[dst + ix] = grayB[rowB + x];
  }
  const ayBuf = new Int32Array(ny);
  const byBuf = new Int32Array(ny);
  let best = Infinity, magnitude = Infinity, value;

  // 若恒等变换在候选中则优先求值，静止帧可直接将剪枝上界压至 0
  if (scales.includes(1)) {
    let sum = 0;
    for (let iy = 0, y = 0; iy < ny; iy++, y += step) {
      const rowA = y * width, rowB = iy * nx;
      for (let ix = 0, x = 0; ix < nx; ix++, x += step) {
        const d = grayA[rowA + x] - subB[rowB + ix];
        sum += d < 0 ? -d : d;
      }
    }
    best = sum / samples;
    magnitude = 0;
    value = { scale: 1, dx: 0, dy: 0 };
  }

  for (const scale of scales) {
    const xMaps = [];
    for (let dx = -mx; dx <= mx; dx++) {
      const aCols = [], bCols = [];
      for (let ix = 0, x = 0; ix < nx; ix++, x += step) {
        const ax = Math.round((x - cx - dx) / scale + cx);
        if (ax >= 0 && ax < width) { aCols.push(ax); bCols.push(ix); }
      }
      if (aCols.length * ny >= minSamples) {
        xMaps.push({ dx, len: aCols.length, aCols: Int32Array.from(aCols), bCols: Int32Array.from(bCols) });
      }
    }
    if (!xMaps.length) continue;
    for (let dy = -my; dy <= my; dy++) {
      let validY = 0;
      for (let iy = 0, y = 0; iy < ny; iy++, y += step) {
        const ay = Math.round((y - cy - dy) / scale + cy);
        if (ay >= 0 && ay < height) { ayBuf[validY] = ay * width; byBuf[validY] = iy * nx; validY++; }
      }
      if (validY * nx < minSamples) continue;
      for (let m = 0; m < xMaps.length; m++) {
        const xm = xMaps[m], validX = xm.len, n = validX * validY;
        if (n < minSamples) continue;
        const aCols = xm.aCols, bCols = xm.bCols;
        const limit = best * n + 1e-9;
        let sum = 0, pruned = false;
        for (let j = 0; j < validY; j++) {
          const rowA = ayBuf[j], rowB = byBuf[j];
          for (let i = 0; i < validX; i++) {
            const d = grayA[rowA + aCols[i]] - subB[rowB + bCols[i]];
            sum += d < 0 ? -d : d;
          }
          if (sum > limit) { pruned = true; break; }
        }
        if (pruned) continue;
        const error = sum / n, displacement = Math.hypot(xm.dx, dy, (scale - 1) * scaleFactor);
        if (error < best || (error === best && displacement < magnitude)) {
          value = { scale, dx: xm.dx || 0, dy: dy || 0 }; best = error; magnitude = displacement;
        }
      }
    }
  }
  check(value, '候选变换均缺少足够重叠区');
  return { metric: 'metric:motionZoomPan', value, details: { meanAbsError: best, driftPx: Math.hypot(value.dx, value.dy) }, unit: 'px/frame' };
}

export function loopClosurePsnr(firstFrame, lastFrame, secondFrame) {
  image(firstFrame);
  const a = firstFrame.rgba;
  function psnr(other) {
    image(other);
    check(other.width === firstFrame.width && other.height === firstFrame.height, '帧尺寸不一致');
    const b = other.rgba;
    let sum = 0;
    for (let i = 0; i < b.length; i += 4) {
      const d0 = a[i] - b[i], d1 = a[i + 1] - b[i + 1], d2 = a[i + 2] - b[i + 2];
      sum += d0 * d0 + d1 * d1 + d2 * d2;
    }
    return 10 * Math.log10(255 ** 2 * other.width * other.height * 3 / sum);
  }
  return { metric: 'metric:loopClosurePsnr', value: psnr(lastFrame), details: { adjacentPsnr: psnr(secondFrame) }, unit: 'dB' };
}
