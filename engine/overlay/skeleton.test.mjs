// 北冥引擎 · 自动毛笔骨架提取的纯 Node 单测（不需要浏览器）：验证拓扑细化、十字交叉直通合并、传统笔顺与标准中线脊线吸附。
//   node --test engine/overlay/skeleton.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { thinMask, traceMaskSkeleton, alignMediansToMask, extractGlyphStrokes } from './skeleton.js';

function makeMask(W, H, drawFn) {
  const m = new Uint8Array(W * H);
  drawFn((x, y) => {
    if (x >= 0 && y >= 0 && x < W && y < H) m[y * W + x] = 1;
  });
  return m;
}

function fillRect(put, x0, y0, x1, y1) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) put(x, y);
}

test('traceMaskSkeleton：「一」字粗横细化为单笔，且方向严格从左向右', () => {
  const W = 112, H = 112;
  const inside = makeMask(W, H, put => fillRect(put, 16, 51, 95, 60));
  const thin = thinMask(inside, W, H);
  let lit = 0;
  for (const v of thin) lit += v;
  assert.ok(lit >= 65 && lit <= 90, `细化后应为单像素长横，实际亮像素 ${lit}`);

  const { strokes, dry } = traceMaskSkeleton(inside, W, H, { emSize: 100 });
  assert.equal(strokes.length, 1);
  const s = strokes[0];
  assert.ok(s[0][0] < -0.25 && s[s.length - 1][0] > 0.25, `起收端点应在左右两侧：${JSON.stringify(s)}`);
  assert.ok(Math.abs(s[0][1]) < 0.05 && Math.abs(s[s.length - 1][1]) < 0.05);
  assert.equal(dry.length, 1);
  assert.ok(dry[0] > 0.2, `长横应自动带收笔飞白权重：${dry[0]}`);
});

test('traceMaskSkeleton：「十」字正交交叉不会碎成四截，合并为两笔且按「先横后竖」排序', () => {
  const W = 112, H = 112;
  const inside = makeMask(W, H, put => {
    fillRect(put, 16, 52, 95, 59); // 横
    fillRect(put, 52, 16, 59, 95); // 竖
  });
  const { strokes } = traceMaskSkeleton(inside, W, H, { emSize: 100 });
  assert.equal(strokes.length, 2, `十字交叉应直通合并为 2 笔而非 4 段：收到 ${strokes.length} 笔`);
  const [hStroke, vStroke] = strokes;
  // 第一笔应为横（从左往右）
  const hDx = hStroke.at(-1)[0] - hStroke[0][0];
  const hDy = Math.abs(hStroke.at(-1)[1] - hStroke[0][1]);
  assert.ok(hDx > 0.5 && hDy < 0.08, `第 1 笔应为从左到右的横：${JSON.stringify(hStroke)}`);
  // 第二笔应为竖（从上往下）
  const vDy = vStroke.at(-1)[1] - vStroke[0][1];
  const vDx = Math.abs(vStroke.at(-1)[0] - vStroke[0][0]);
  assert.ok(vDy > 0.5 && vDx < 0.08, `第 2 笔应为从上到下的竖：${JSON.stringify(vStroke)}`);
});

test('traceMaskSkeleton：挂在笔画分叉处的小顿笔毛刺会被剪除', () => {
  const W = 112, H = 112;
  const inside = makeMask(W, H, put => {
    fillRect(put, 18, 52, 94, 58); // 主横
    fillRect(put, 20, 48, 23, 51); // 起笔左上角 3px 顿笔小凸起
  });
  const { strokes } = traceMaskSkeleton(inside, W, H, { emSize: 100 });
  assert.equal(strokes.length, 1, `微小顿笔凸起不应拆出多余短枝：收到 ${strokes.length} 笔`);
});

test('alignMediansToMask：把 1024 字面 Y 朝上的标准笔顺中线仿射映射到实际字形掩码并向脊线中心吸附', () => {
  const W = 112, H = 112;
  // 偏下放置的一横一竖（「十」）
  const inside = makeMask(W, H, put => {
    fillRect(put, 26, 62, 86, 68); // 横中心 y ≈ 65
    fillRect(put, 53, 30, 59, 96); // 竖中心 x ≈ 56
  });
  // MakeMeAHanzi 风格的 1024 坐标（Y 朝上）
  const medians = [
    [[120, 480], [900, 480]],
    [[512, 840], [512, 100]],
  ];
  const { strokes, dry } = alignMediansToMask(medians, inside, W, H, { emSize: 100 });
  assert.equal(strokes.length, 2);
  assert.equal(dry.length, 2);
  // 第 1 笔（横）应当落在偏下位置（y > 0），且从左向右
  assert.ok(strokes[0][0][0] < strokes[0][1][0]);
  assert.ok(strokes[0][0][1] > 0.03 && strokes[0][0][1] < 0.16, `横中线应吸附到 y≈0.095em 附近：${strokes[0][0][1]}`);
  // 第 2 笔（竖）翻转 Y 后应从上往下（y 递增）
  assert.ok(strokes[1][0][1] < strokes[1][1][1], `Y 翻转后竖笔应从上往下：${JSON.stringify(strokes[1])}`);
});

// 左右两个部件，中间一横被一道细丝连成一条（书法字里部件碰到一点）
const twoParts = put => {
  for (const y of [24, 60, 92]) fillRect(put, 12, y, 46, y + 6);
  for (const y of [40, 60, 76]) fillRect(put, 66, y, 100, y + 6);
  fillRect(put, 26, 24, 32, 98);
  fillRect(put, 80, 18, 86, 98);
  fillRect(put, 46, 62, 66, 64);
};
const midX = s => (s[0][0] + s.at(-1)[0]) / 2;

test('traceMaskSkeleton：splitParts=true 时左右结构先写完左边再写右边，横穿两个部件的骨架在缝上断开', () => {
  const { strokes } = traceMaskSkeleton(makeMask(112, 112, twoParts), 112, 112, { emSize: 100, splitParts: true });
  const sides = strokes.filter(s => Math.abs(s.at(-1)[0] - s[0][0]) > 0.2).map(s => (midX(s) < 0 ? '左' : '右')).join('');
  assert.match(sides, /^左+右+$/, JSON.stringify(strokes));
  assert.ok(strokes.every(s => Math.min(...s.map(p => p[0])) > -0.12 || Math.max(...s.map(p => p[0])) < 0.12), '没有横跨两个部件的笔画');
});

test('traceMaskSkeleton：splitParts=true 时「人」的长撇长捺是一整笔，不会被缝劈成两截', () => {
  // 沿折线铺圆点，粗细从 r0 收到 r1
  const stroke = (put, pts, r0, r1) => pts.slice(1).forEach((b, s) => {
    const a = pts[s];
    for (let i = 0; i <= 200; i++) {
      const r = r0 + (r1 - r0) * (s + i / 200) / (pts.length - 1), x = a[0] + (b[0] - a[0]) * i / 200, y = a[1] + (b[1] - a[1]) * i / 200;
      for (let dy = -r; dy <= r; dy += 0.5) for (let dx = -r; dx <= r; dx += 0.5) if (dx * dx + dy * dy <= r * r) put(Math.round(x + dx), Math.round(y + dy));
    }
  });
  const { strokes } = traceMaskSkeleton(makeMask(112, 112, put => {
    stroke(put, [[54, 14], [50, 48], [38, 74], [14, 98]], 2, 1.2);
    stroke(put, [[54, 34], [64, 62], [80, 84], [100, 98]], 1.6, 2);
  }), 112, 112, { emSize: 100, splitParts: true });
  assert.equal(strokes.length, 2, JSON.stringify(strokes));
});

test('traceMaskSkeleton & extractGlyphStrokes：默认保持 2.5.0 笔画数与 order 索引兼容，仅在 splitParts=true 时按部件分拆', t => {
  const mask = makeMask(112, 112, twoParts);
  const compat = traceMaskSkeleton(mask, 112, 112, { emSize: 100 });
  const split = traceMaskSkeleton(mask, 112, 112, { emSize: 100, splitParts: true });
  assert.equal(compat.strokes.length, 7, `2.5.0 默认模式中横不跨缝切断，应为 7 笔，实际 ${compat.strokes.length}`);
  assert.equal(split.strokes.length, 8, `splitParts=true 应切分中横为 8 笔，实际 ${split.strokes.length}`);
  assert.ok(compat.strokes.some(s => Math.min(...s.map(p => p[0])) < -0.3 && Math.max(...s.map(p => p[0])) > 0.3), '默认 2.5.0 模式保留跨左右连接横的完整笔画');

  const mask113 = makeMask(113, 113, twoParts);
  const rgba = new Uint8ClampedArray(mask113.length * 4);
  mask113.forEach((v, i) => { rgba[i * 4 + 3] = v * 255; });
  globalThis.document = { createElement: () => ({ getContext: () => ({ fillText() {}, getImageData: () => ({ data: rgba }) }) }) };
  t.after(() => delete globalThis.document);

  const defGlyph = extractGlyphStrokes('双', { font: 'x', size: 100 });
  assert.equal(defGlyph.strokes.length, 7, 'extractGlyphStrokes 默认应保持 2.5.0 的 7 笔');
  const bridgedIdx = defGlyph.strokes.findIndex(s => Math.min(...s.map(p => p[0])) < -0.3 && Math.max(...s.map(p => p[0])) > 0.3);
  assert.ok(bridgedIdx >= 0 && bridgedIdx < 7, '2.5.0 order 索引应能命中完整连横');
  const reordered = extractGlyphStrokes('双', { font: 'x', size: 100, order: [bridgedIdx, 6] });
  assert.equal(reordered.strokes.length, 2);
  assert.deepEqual(reordered.strokes[0], defGlyph.strokes[bridgedIdx]);

  const splitGlyph = extractGlyphStrokes('双', { font: 'x', size: 100, splitParts: true });
  assert.equal(splitGlyph.strokes.length, 8, 'extractGlyphStrokes({ splitParts: true }) 应激活按部件分拆');
});

test('extractGlyphStrokes：order 改先后、掉头、只取一段，写错就报错', t => {
  const mask = makeMask(113, 113, put => { fillRect(put, 16, 30, 95, 36); fillRect(put, 16, 70, 95, 76); });
  const rgba = new Uint8ClampedArray(mask.length * 4);   // 画布边长是 ceil(100 × 1.12) = 113
  mask.forEach((v, i) => { rgba[i * 4 + 3] = v * 255; });
  globalThis.document = { createElement: () => ({ getContext: () => ({ fillText() {}, getImageData: () => ({ data: rgba }) }) }) };
  t.after(() => delete globalThis.document);
  const [top, bottom] = extractGlyphStrokes('二', { font: 'x', size: 100 }).strokes;
  const { strokes, dry } = extractGlyphStrokes('二', { font: 'x', size: 100, order: [1, [0, 0, 0.5, true]] });
  assert.equal(dry.length, 2);
  assert.deepEqual(strokes[0], bottom);
  assert.ok(Math.abs(strokes[1].at(-1)[0] - top[0][0]) < 1e-3, '掉头后停在原来的起点');
  assert.ok(Math.abs(strokes[1][0][0] - (top[0][0] + top.at(-1)[0]) / 2) < 0.01, '只取前一半');
  assert.throws(() => extractGlyphStrokes('二', { font: 'x', size: 100, order: [2] }), /一共 2 条/);
  assert.throws(() => extractGlyphStrokes('二', { font: 'x', size: 100, order: '1,0' }), /order 要写成数组/);
  assert.throws(() => extractGlyphStrokes('二', { font: 'x', size: 100, order: [[0, 0, 1, 'false']] }), /掉头写 true 或 false/);
});
