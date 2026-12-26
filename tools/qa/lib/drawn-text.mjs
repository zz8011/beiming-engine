// 北冥 QA · 画面上画的是不是这行字：同一帧开、关文字的两张图相减，剩下的就是字的笔画；和同一款字体画的参考形状对齐外框，
// 再逐字比相似度（1 为完全一样，毫不相干的在 0 附近）。只认正对镜头、横排、一行的字。
//   drawnInk(on, off, box)     → { width, height, ink }；两张图几乎没有差别（画面上没有字）时是 null。
//                                on / off 是 decodePng 的结果，box = [x0, y0, x1, y1]
//   compareGlyphs(drawn, ref)  → { verdict, score, wrong }：score 是各字相似度的中位数，wrong 是对不上（unsure 时是拿不准）的字
//                                verdict：same 每个字都对；wrong 有字不对（ref 的字重和画面差得多时也会这样）；unsure 像这行字，但没完全对上（字重差一点、带特效、拉宽或压扁了，或有的字对得勉强）；
//                                other 不是这行字。ref 是 engine/pathtrace/title.mjs 的 renderTitle 画的，字高要大于画面上的
//
// 界线由 5090 上真渲的 849 个片名定，再拿 976 个没参与定界线的来核（720p 到 4K、横竖屏，字高 17–112 像素；锁定的九款字体，黑体九档字重；3931 个不同的字）：
//   画对的一个都没误拦，4 个请人看一眼；
//   把每个字换成字库里最像它的字，核了 19661 次：字高 20 像素以上拦下 96.5%、请人看 2%，放过的 1.5% 都长得很像（l/I、果/杲、雪/雷）；只差一两笔的字对单独数，约 300 次放过一成；
//   不到 20 像素（720p 横屏 22 个字以上，1080p 横屏 33 个字以上）拦下 75%、请人看 10%，放过 14%；
//   Barlow Condensed Black 又粗又窄，e/o、n/u 只差一道窄缝，放过 39%。放过的要人看成片。
const SAME = 0.88, OTHER = 0.6;                 // 整行（各字的中位数）：到 SAME 才算对得上，不到 OTHER 就不是这行字
const DROP = 0.15;                              // 单个字比整行低这么多，就是写错了
const patchLimit = px => 0.45 + 4 / px;         // 整行对得上，而这个字差得最多的一小块（worstPatch）超过这个数，也是写错了。字越小（px 是字高）边缘的虚实占得越多，线放得越宽
const LOOK = 0.08;                              // 离上面那条线不到这么远：拿不准，点名请人看一眼
const STRETCH = [3, 0.015];                     // 按长的一边定比例，短的一边差出 3 像素和字高 1.5% 里大的那个，就是拉宽、压扁过，或只有一笔的字换了一个
                                                // （画对的最多差 2.3 像素；很大的字边缘虚得宽，差到字高的 1.1%）
const MIN_DIFF = 24;                            // 两张图差得比这还小就当没有字，和 measureContrast 同一个数
const SOFT = 0.5, GAIN = 2;                     // 参考形状缩小时每边多糊半个像素，再把半透明的边缘提实：光追取贴图、画发光笔画就是这样
const SHIFTS = [-1, -0.5, 0, 0.5, 1];           // 每个字允许错开的像素

function inkBox(d, w, h, min) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (d[y * w + x] < min) continue;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = y;
  }
  return [x0, y0, x1 + 1, y1 + 1];
}

/** 求任意小数坐标矩形内的平均值（积分图，边上按比例算）。 */
function areaMean({ width: w, height: h, alpha }) {
  const W = w + 1, S = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++) {
    row += alpha[y * w + x];
    S[(y + 1) * W + x + 1] = S[y * W + x + 1] + row;
  }
  const at = (px, py) => {
    const x = Math.min(w, Math.max(0, px)), y = Math.min(h, Math.max(0, py));
    const i = Math.min(w - 1, Math.floor(x)), j = Math.min(h - 1, Math.floor(y)), u = x - i, v = y - j, k = j * W + i;
    return (S[k] * (1 - u) + S[k + 1] * u) * (1 - v) + (S[k + W] * (1 - u) + S[k + W + 1] * u) * v;
  };
  return (x0, y0, x1, y1) => (at(x1, y1) - at(x0, y1) - at(x1, y0) + at(x0, y0)) / ((x1 - x0) * (y1 - y0));
}

/** 两组数的相关系数。 */
function correlation(a, b) {
  const mean = v => v.reduce((s, x) => s + x, 0) / v.length, ma = mean(a), mb = mean(b);
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** 差得最多的一小块（k×k，边长约一道笔画宽）平均差多少：整段笔画多了或少了时接近 1，只是边缘虚实不同时小得多。 */
function worstPatch(drawn, shape, width, k) {
  const height = drawn.length / width, mean = areaMean({ width, height, alpha: drawn.map((v, i) => v - shape[i]) });
  let worst = 0;
  for (let y = 0; y + k <= height; y++) for (let x = 0; x + k <= width; x++) worst = Math.max(worst, Math.abs(mean(x, y, x + k, y + k)));
  return worst;
}

export function drawnInk(on, off, box) {
  const X = Math.max(0, Math.floor(box[0])), Y = Math.max(0, Math.floor(box[1]));
  const width = Math.min(on.width, Math.ceil(box[2])) - X, height = Math.min(on.height, Math.ceil(box[3])) - Y;
  if (width < 2 || height < 2) return null;
  const ink = Float32Array.from({ length: width * height }, (_, k) => {
    const i = ((Y + Math.floor(k / width)) * on.width + X + (k % width)) * 4;
    return Math.max(Math.abs(on.data[i] - off.data[i]), Math.abs(on.data[i + 1] - off.data[i + 1]), Math.abs(on.data[i + 2] - off.data[i + 2]));
  });
  const top = ink.toSorted()[Math.round(0.99 * (ink.length - 1))];
  return top < MIN_DIFF ? null : { width, height, ink: ink.map(v => Math.min(1, v / top)) };
}

export function compareGlyphs({ width: w, height: h, ink } = {}, ref) {
  const fail = () => ({ verdict: 'other', score: 0, wrong: [] });
  if (!ink || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || ink.length < w * h) return fail();
  if (!ref?.alpha || !Number.isFinite(ref.width) || !Number.isFinite(ref.height) || ref.width <= 0 || ref.height <= 0 || ref.alpha.length < ref.width * ref.height) return fail();
  if (!Number.isFinite(ref.em) || ref.em <= 0 || !Array.isArray(ref.cells) || !ref.cells.length) return fail();
  const seen = inkBox(ink, w, h, 0.5), want = inkBox(ref.alpha, ref.width, ref.height, 128), mean = areaMean(ref);
  const sw = seen[2] - seen[0], sh = seen[3] - seen[1], ww = want[2] - want[0], wh = want[3] - want[1];
  if (sw <= 0 || sh <= 0 || ww <= 0 || wh <= 0) return fail();
  const fx = ww / sw, fy = wh / sh;
  const [long, short] = sw > sh ? [fx, fy] : [fy, fx];
  const stretched = Math.min(sw, sh) * Math.abs(short / long - 1) > Math.max(STRETCH[0], (STRETCH[1] * ref.em) / long);
  const [sx, sy] = stretched ? [fx, fy] : [long, long];         // 短的一边常因为边缘虚实差一两个像素，字小时按它定比例会把字拉歪
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx <= 0 || sy <= 0) return fail();
  const mx = (want[0] + want[2] - sx * (seen[0] + seen[2])) / 2, my = (want[1] + want[3] - sy * (seen[1] + seen[3])) / 2;   // 两个外框的中心对齐
  const y0 = Math.max(0, seen[1] - 2), y1 = Math.min(h, seen[3] + 2);
  const px = ref.em / sy, stroke = Math.max(2, Math.round(0.09 * px));   // 字高、一道笔画的宽，都是画面上的像素
  const chars = ref.cells.map(cell => {
    if (!Number.isFinite(cell?.x0) || !Number.isFinite(cell?.x1) || cell.x0 >= cell.x1) return { ch: cell?.ch, score: 0, patch: 1 };
    const x0 = Math.max(0, Math.floor((cell.x0 - mx) / sx)), x1 = Math.min(w, Math.ceil((cell.x1 - mx) / sx));
    if (x0 >= x1 || y0 >= y1) return { ch: cell.ch, score: 0, patch: 1 };
    const drawn = [];
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) drawn.push(ink[y * w + x]);
    let best = { score: -1 };
    for (const dx of SHIFTS) for (const dy of SHIFTS) {
      const shape = [];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const rx = mx + (x + dx) * sx, ry = my + (y + dy) * sy;
        shape.push(Math.min(1, (mean(rx - SOFT * sx, ry - SOFT * sy, rx + (1 + SOFT) * sx, ry + (1 + SOFT) * sy) / 255) * GAIN));
      }
      const score = correlation(drawn, shape);
      if (score > best.score) best = { score, shape };
    }
    return { ch: cell.ch, score: best.score, patch: worstPatch(drawn, best.shape, x1 - x0, stroke) };
  });
  const score = chars.map(c => c.score).toSorted((a, b) => a - b)[Math.floor(chars.length / 2)];
  if (!Number.isFinite(score)) return fail();
  const wrong = chars.filter(c => c.score < score - DROP || (score >= SAME && c.patch > patchLimit(px)));
  const faint = chars.filter(c => score >= SAME && c.patch > patchLimit(px) - LOOK);
  const verdict = score < OTHER ? 'other' : wrong.length ? 'wrong' : score < SAME || faint.length || stretched ? 'unsure' : 'same';
  return { verdict, score: +score.toFixed(3), wrong: ({ wrong, unsure: faint }[verdict] ?? []).map(c => c.ch) };
}
