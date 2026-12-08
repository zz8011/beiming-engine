import test from 'node:test';
import assert from 'node:assert/strict';
import * as paint from '../../engine/paint/consolidate.js';

function plane(W, H, { pitch = 0.01, split = Infinity, gutter = 0 } = {}) {
  const n = W * H, pos = new Float32Array(3 * n), nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (x < gutter) continue;
    pos[3 * i] = x * pitch; pos[3 * i + 2] = y * pitch; nrm[3 * i + 1] = 1;
    label[i] = x >= split ? 2 : 1;
  }
  return { width: W, height: H, pos, nrm, label };
}
const tex = (x, y, c) => 0.5 + 0.25 * Math.sin(0.9 * x + 0.4 * c) * Math.cos(0.55 * y + 0.3 * c);
function view(guide, { x0 = 0, x1 = Infinity, offset = 0, trust = 1, shift = 0, core = () => 1, color = tex } = {}) {
  const { width: W, height: H, label } = guide, n = W * H;
  const rgba = new Float32Array(4 * n), w = new Float32Array(n), interior = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!label[i] || x < x0 || x >= x1) continue;
    for (let c = 0; c < 3; c++) rgba[4 * i + c] = color(x - shift, y, c) + offset;
    rgba[4 * i + 3] = 1; w[i] = typeof trust === 'function' ? trust(x, y) : trust; interior[i] = core(x, y);
  }
  return { rgba, trust: w, interior };
}

function alignScene(shift, keptX) {
  const S = 256, n = S * S;
  const drawn = new Float32Array(4 * n), shot = new Float32Array(4 * n), solid = new Uint8Array(n), kept = new Uint8Array(n);
  const dist = new Float32Array(n), nrm = new Float32Array(3 * n), label = new Uint32Array(n);
  const inObj = (x, y) => x >= 64 && x < 192 && y >= 64 && y < 192;
  const col = (x, y, c) => inObj(x, y) ? [0.8, 0.3, 0.2][c] + ((x >> 4) + (y >> 4) & 1 ? 0.1 : 0) : 0.1;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const i = y * S + x;
    for (let c = 0; c < 3; c++) { drawn[4 * i + c] = col(x - shift, y, c); shot[4 * i + c] = inObj(x, y) ? 0.5 : 0; }
    drawn[4 * i + 3] = shot[4 * i + 3] = 1;
    if (inObj(x, y)) { solid[i] = 1; dist[i] = 5; nrm[3 * i + 2] = 1; label[i] = 1; if (x < keptX) kept[i] = 1; }
  }
  return { view: { drawn, shot, solid, kept, dist, nrm, label, side: S }, col };
}

function checked(fn, ...args) {
  const original = structuredClone(args);
  const a = fn(...args);
  assert.deepEqual(args, original);
  const b = fn(...args);
  assert.deepEqual(b, a);
  assert.deepEqual(args, original);
  return a;
}

function close(actual, expected, tol) {
  assert.ok(Math.abs(actual - expected) < tol, `实测 ${actual}，期望 ${expected}，容差 ${tol}`);
}

const sum = a => a.reduce((s, v) => s + v, 0);
const row = (a, w, y) => a.subarray(y*w, (y+1)*w).join('');
const mask = (w, h, f) => Uint8Array.from({ length: w*h }, (_, i) => f(i%w, Math.floor(i/w)));
const image = (w, h, f) => Float32Array.from({ length: 4*w*h }, (_, j) => {
  const i = Math.floor(j/4);
  return f(i%w, Math.floor(i/w), j%4);
});

test('方形膨胀夹在图内，半径零将掩码规整为二值', () => {
  const m = mask(9, 7, (x, y) => (x === 0 && y === 0) || (x === 4 && y === 3));
  const out = checked(paint.dilateMask, m, 9, 7, 2);
  assert.deepEqual(Array.from({ length: 7 }, (_, y) => row(out, 9, y)), [
    '111000000', '111111100', '111111100', '001111100', '001111100', '001111100', '000000000',
  ]);
  assert.deepEqual(paint.dilateMask(m, 9, 7, 0), m);
  assert.deepEqual(paint.dilateMask(m.map(v => 255*v), 9, 7, -1), m);
});

test('倒角距离覆盖对角线、狭长画面和无种子图', () => {
  const top = [2.82842708, 2.41421366, 2, 2.41421366, 2.82842708];
  const next = [2.41421366, 1.41421354, 1, 1.41421354, 2.41421366];
  function distances(out, expected) {
    expected.forEach((v, i) => Number.isInteger(v) ? assert.equal(out[i], v) : close(out[i], v, 1e-6));
  }
  distances(checked(paint.chamferDistance, mask(5, 5, (x, y) => x === 2 && y === 2), 5, 5),
    [...top, ...next, 2, 1, 0, 1, 2, ...next, ...top]);
  distances(paint.chamferDistance(mask(7, 3, (x, y) => x === 0 && y === 0), 7, 3), [
    0, 1, 2, 3, 4, 5, 6, 1, 1.41421354, 2.41421366, 3.41421366, 4.41421366, 5.41421366, 6.41421366,
    2, 2.41421366, 2.82842708, 3.82842708, 4.82842731, 5.82842731, 6.82842731,
  ]);
  assert.deepEqual(paint.chamferDistance(new Uint8Array(4), 2, 2), new Float32Array(4).fill(Infinity));
});

test('原样交回检测按窗口实际大小取平均', () => {
  const before = image(16, 16, (x, y, c) => 0.3+0.01*c);
  const after = image(16, 16, (x, y, c) => before[(y*16+x)*4+c] + (x >= 6 && x < 10 && y >= 6 && y < 10 ? 0.2 : 0.01));
  const out = checked(paint.unchangedMask, before, after, new Uint8Array(256).fill(1), 16, 16);
  assert.equal(sum(out), 176);
  assert.equal(row(out, 16, 3), '1111110000111111');
  assert.equal(row(out, 16, 4), '1111000000001111');
  assert.equal(row(out, 16, 6), '1110000000000111');
  for (let y = 0; y < 16; y++) {
    assert.equal(row(out, 16, y), row(out, 16, 15-y));
    assert.equal(row(out, 16, y), [...row(out, 16, y)].reverse().join(''));
  }
});

test('重画区扩到已知像素，止于几何边界', () => {
  const out = checked(paint.paintRegion, mask(12, 5, x => x < 10), mask(12, 5, x => x < 4), 12, 5);
  for (let y = 0; y < 5; y++) assert.equal(row(out, 12, y), '011111111100');
});

test('羽化按倒角距离混合，天空采用新图', () => {
  const before = image(16, 4, (x, y, c) => c === 0 ? 0.2 : 0), after = before.map(v => 4*v);
  const solid = new Uint8Array(64).fill(1), kept = mask(16, 4, x => x < 8);
  const out = checked(paint.blendFeathered, before, after, solid, kept, 16, 4);
  const red = [0.2, 0.2, 0.2857143, 0.3714286, 0.4571429, 0.5428572, 0.6285715, 0.7142857, ...Array(8).fill(0.8)];
  for (let i = 0; i < 64; i++) { close(out[4*i], red[i%16], 1e-6); assert.equal(out[4*i+3], 1); }
  solid[0] = 0;
  assert.equal(paint.blendFeathered(before, after, solid, kept, 16, 4)[0], after[0]);
});

test('边界颜色校正在新区随距离衰减，样本不足返回完整副本', () => {
  const before = image(32, 32, (x, y, c) => [0.3, 0.4, 0.5, 1][c]);
  const after = before.map((v, i) => i%4 === 3 ? 1 : v+0.1), kept = mask(32, 32, x => x < 16);
  const solid = new Uint8Array(1024).fill(1);
  const out = checked(paint.matchBoundaryColor, before, after, solid, kept, 32, 32);
  for (const [x, rgb] of [[0, [0.3, 0.4, 0.5]], [15, [0.3, 0.4, 0.5]], [16, [0.30082989, 0.40082988, 0.50082988]],
    [17, [0.30165288, 0.40165287, 0.50165284]], [31, [0.31248268, 0.41248268, 0.51248264]]]) {
    const p = 4*(16*32+x);
    for (let c = 0; c < 3; c++) {
      if (x < 16) assert.equal(out[p+c], before[p+c]); else close(out[p+c], rgb[c], 2e-6);
    }
    assert.equal(out[p+3], 1);
  }
  after[3] = 0.25;
  const small = paint.matchBoundaryColor(before, after, solid, kept.fill(0).fill(1, 0, 63), 32, 32);
  assert.notEqual(small, after); assert.deepEqual(small, after);
});

test('清除未保留几何的全部通道，天空保持原样', () => {
  const src = image(3, 1, (x, y, c) => (x+c+1)/8);
  const out = checked(paint.clearOutside, src, Uint8Array.of(0, 1, 0), Uint8Array.of(0, 1, 1));
  assert.deepEqual(out, src.slice().fill(0, 8)); assert.notEqual(out, src);
});

test('遮挡连续性与远侧环在深度斜坡两侧具有方向性', () => {
  const geom = plane(32, 32), dist = new Float32Array(1024);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = y*32+x, front = x >= 10 && x < 20 && y >= 10 && y < 20;
    dist[i] = y < 2 ? 0 : front ? 5 : 10+0.01*x;
    geom.label[i] = y < 2 ? 0 : front ? 2 : 1;
    geom.nrm[3*i+1] = 0; geom.nrm[3*i+2] = 1;
  }
  const camera = { ...geom, dist };
  const occ = checked(paint.occlusionContinuity, camera), rim = checked(paint.rimContinuity, camera);
  for (const [x, y, o, r] of [[5,0,0,1], [5,2,0.08,1], [5,3,0.08,1], [5,4,0.90956491,1], [8,15,0.08,1],
    [9,15,0.08,0.08], [10,15,0.08,1], [12,15,1,1], [20,15,0.08,0.08], [21,15,0.08,0.46],
    [22,15,0.91093320,0.77], [23,15,0.91101241,1], [25,25,0.91117036,1]]) {
    close(occ[y*32+x], o, 1e-6); close(rim[y*32+x], r, 1e-6);
  }
});

test('浅深度差只在有前侧部件且法线或部件不连续时成为轮廓', () => {
  const side = 7, v = { ...plane(side, side), dist: new Float32Array(side * side).fill(1) };
  const center = 3 * side + 3, front = center - 1;
  v.dist[front] = 0.985;
  v.label.fill(0);
  v.nrm.set([1, 0, 0], 3 * front);
  function expectContinuity(occ, rim) {
    close(paint.occlusionContinuity(v)[center], occ, 1e-6);
    assert.equal(paint.rimContinuity(v)[center], Math.fround(rim));
  }
  const interior = Math.exp(-(1 - v.dist[front]) / 0.03);
  expectContinuity(interior, 1);
  v.label[front] = 1;
  expectContinuity(0.08, 0.08);
  v.nrm.set([0, 1, 0], 3 * front);
  expectContinuity(interior, 1);
  v.label[center] = 2;
  expectContinuity(0.08, 0.08);
  for (const depth of [NaN, Infinity, -1]) {
    v.dist[center] = depth;
    expectContinuity(0, 1);
  }
});

function colorError({ view: v, col }, rgba) {
  let error = 0, count = 0;
  for (let i = 0; i < v.solid.length; i++) {
    if (!v.solid[i] || v.kept[i]) continue;
    for (let c = 0; c < 3; c++) error += Math.abs(rgba[4*i+c] - col(i%v.side, Math.floor(i/v.side), c));
    count += 3;
  }
  return error/count;
}

test('边缘预对齐提升相关，保护已有像素且限制输出位移', t => {
  const scene = alignScene(3, 0), opts = { reach1024: 16 };
  const first = checked(paint.preAlignView, scene.view, opts);
  const before = colorError(scene, scene.view.drawn), after = colorError(scene, first.rgba);
  t.diagnostic(`位移格 ${first.cells}，相关 ${first.corrBefore} → ${first.corrAfter}，位移均值/最大 ${first.shiftMean}/${first.shiftMax}，颜色误差 ${before} → ${after}`);
  assert.equal(first.changed, true); assert.equal(first.cells, 52);
  close(first.corrBefore, 0.54651999183, 1e-9); close(first.corrAfter, 0.88505663552, 1e-9);
  close(first.shiftMean, 1.03447417211, 1e-9); close(first.shiftMax, 3.56580877733, 1e-9);
  close(before, 0.02539063335, 1e-7); close(after, 0.01668976051, 1e-7);
  const anchored = alignScene(3, 96).view, second = paint.preAlignView(anchored, opts);
  assert.equal(second.changed, true); assert.equal(second.cells, 26); close(second.corrAfter, 0.66559601703, 1e-9);
  for (let i = 0; i < anchored.solid.length; i++) if (anchored.kept[i] || !anchored.solid[i]) {
    for (let c = 0; c < 4; c++) assert.equal(second.rgba[4*i+c], anchored.drawn[4*i+c]);
  }
  const aligned = alignScene(0, 0).view;
  delete aligned.kept;
  const still = paint.preAlignView(aligned, opts);
  assert.equal(still.changed, false); assert.equal(still.cells, 0); assert.deepEqual(still.rgba, aligned.drawn);
  close(still.corrBefore, 0.90574465875, 1e-9); assert.equal(still.corrAfter, still.corrBefore);
  const limited = paint.preAlignView(scene.view);
  assert.equal(limited.changed, true); close(limited.shiftMax, 1.49999999896, 1e-9); assert.ok(limited.shiftMax <= 1.5);
  const small = blankScene(64);
  small.drawn.fill(0.3);
  const skip = paint.preAlignView(small);
  assert.equal(skip.changed, false); assert.equal(skip.corrBefore, 1); assert.equal(skip.cells, 0);
  assert.deepEqual(skip.rgba, small.drawn); assert.notEqual(skip.rgba, small.drawn);
});

function blankScene(side) {
  const n = side*side;
  return { side, drawn: new Float32Array(4*n), shot: new Float32Array(4*n), solid: new Uint8Array(n),
    dist: new Float32Array(n), nrm: new Float32Array(3*n), label: new Uint32Array(n) };
}

test('找到局部位移但整体校验未通过时返回完整原图', () => {
  const side = 64, v = blankScene(side);
  const square = (x, y) => ((x >> 2) + (y >> 2)) & 1;
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const i = y * side + x;
    const patch = Math.abs(x - side / 2) < 12 && Math.abs(y - side / 2) < 12;
    v.dist[i] = v.solid[i] = v.label[i] = v.nrm[3 * i + 2] = 1;
    for (let c = 0; c < 3; c++) {
      v.drawn[4 * i + c] = square(patch ? x - 2 : x, y);
      v.shot[4 * i + c] = square(x, y);
    }
    v.drawn[4 * i + 3] = v.shot[4 * i + 3] = 1;
  }
  const out = checked(paint.preAlignView, v, { reach1024: 64 });
  assert.ok(out.cells > 0); assert.equal(out.changed, false);
  assert.equal(out.corrAfter, out.corrBefore);
  assert.equal(out.shiftMean, 0); assert.equal(out.shiftMax, 0);
  assert.deepEqual(out.rgba, v.drawn); assert.notEqual(out.rgba, v.drawn);
});

test('图集邻接受部件、法线和相对步长约束，整体缩放保留链接', () => {
  const g = plane(128, 128, { split: 120, gutter: 4 }), adj = checked(paint.atlasAdjacency, g);
  close(adj.reach, 0.05999994277954103, 1e-12);
  assert.equal(adj.texels.length, 15872);
  assert.deepEqual(adj.texels, Uint32Array.from(g.label.keys()).filter(i => g.label[i]));
  assert.equal(sum(adj.linkX), 15616); assert.equal(sum(adj.linkY), 15748);
  assert.equal(adj.linkX[64*128+118], 1); assert.equal(adj.linkX[64*128+119], 0); assert.equal(adj.linkX[64*128+3], 0);
  const scaled = paint.atlasAdjacency({ ...g, pos: g.pos.map(v => v*1e3) });
  close(scaled.reach/(adj.reach*1e3), 1, 1e-5);
  assert.deepEqual(scaled.linkX, adj.linkX); assert.deepEqual(scaled.linkY, adj.linkY);
  const turn = plane(8, 1);
  turn.nrm.set([1,0,0], 3);
  assert.equal(paint.atlasAdjacency(turn).linkX[0], 0);
  const jump = plane(8, 1);
  jump.pos[3] += 0.1;
  assert.equal(paint.atlasAdjacency(jump).linkX[0], 0);
  assert.equal(paint.atlasAdjacency(plane(1, 1)).reach, Infinity);
});

test('跨视角接缝与两侧同视角色差在水平和垂直方向一致', () => {
  const rgb = [[0.1,0.1,0.1], [0.2,0.2,0.2], [0.6,0.5,0.4], [0.6,0.6,0.6]];
  const rgba = image(4, 1, (x, y, c) => c < 3 ? rgb[x][c] : 1);
  for (const [w, h] of [[4,1], [1,4]]) {
    const adj = paint.atlasAdjacency(plane(w, h));
    const seams = checked(paint.measureSeams, rgba, Int16Array.of(0,0,1,1), adj, w, h);
    assert.equal(seams.edges, 1); close(seams.across, 0.3, 1e-6); close(seams.within, 0.1, 1e-6); close(seams.contrast, 3, 1e-6);
    assert.deepEqual(paint.measureSeams(rgba, new Int16Array(4), adj, w, h), { across: 0, within: 0, edges: 0, contrast: 1 });
  }
});

test('溢色清除按观测复制可信度，保留唯一观测和小偏差', t => {
  const g = plane(64, 64), fg = [0.9, 0.2, 0.1];
  const v0 = view(g, { x1: 56 });
  const v1 = view(g, { x1: 56, core: x => x >= 20 && x < 36 ? 0.5 : 1,
    color: (x, y, c) => x >= 20 && x < 24 ? fg[c] : x >= 28 && x < 32 ? tex(x,y,c)+[0.13,-0.065,-0.065][c]
      : x >= 32 && x < 36 ? tex(x,y,c)+[0.05,0,0][c] : tex(x,y,c) });
  const v2 = view(g, { x0: 40, core: () => 0.3, color: (x, y, c) => x < 44 || (x >= 56 && x < 60) ? fg[c] : tex(x,y,c) });
  const views = [v0, v1, v2], clean = checked(paint.carveSilhouetteBleed, views, g);
  assert.equal(clean.texels, 768); assert.equal(clean.observations, 768); assert.equal(clean.views[0], v0);
  assert.deepEqual(clean.mask, mask(64, 64, x => (x >= 20 && x < 24) || (x >= 28 && x < 32) || (x >= 40 && x < 44)));
  for (const k of [1, 2]) {
    assert.notEqual(clean.views[k], views[k]); assert.notEqual(clean.views[k].trust, views[k].trust);
    assert.equal(clean.views[k].rgba, views[k].rgba); assert.equal(clean.views[k].interior, views[k].interior);
  }
  const counts = [];
  for (const [k, lo, hi, expected] of [[1,20,24,256], [1,24,28,0], [1,28,32,256], [1,32,36,0],
    [2,40,44,256], [2,44,56,0], [2,56,64,0]]) {
    let removed = 0;
    for (let y = 0; y < 64; y++) for (let x = lo; x < hi; x++) {
      const i = y*64+x;
      assert.equal(views[k].trust[i], 1);
      removed += clean.views[k].trust[i] === 0;
    }
    counts.push(removed); assert.equal(removed, expected);
  }
  t.diagnostic('各区段清除数 ' + counts.join('/'));
  const single = paint.carveSilhouetteBleed([v2], g);
  assert.equal(single.views[0], v2); assert.equal(single.texels, 0); assert.equal(single.observations, 0); assert.equal(sum(single.mask), 0);
});

test('干净观测的权重和色差范围决定参考色，未知可信度与过渡观测均保留', () => {
  const g = plane(5, 1);
  const a = view(g, { color: () => 0.2 });
  const b = view(g, { color: () => 0.6, trust: x => x === 1 ? 0.01 : 1 });
  const rim = view(g, { color: () => 0.75, core: x => x === 3 ? 0.87 : 0.4, trust: x => x === 2 ? NaN : 1 });
  a.trust[4] = NaN; b.trust[4] = 0;
  const out = checked(paint.carveSilhouetteBleed, [a, b, rim], g);
  // 第一格的色差略大于干净样本跨度的 1.6 倍；第二格的低权重远色仍计入跨度。
  assert.deepEqual(out.mask, Uint8Array.of(1, 0, 0, 0, 0));
  assert.equal(out.views[2].trust[4], 1);
  const twoRims = paint.carveSilhouetteBleed([a, b, rim, rim], g);
  assert.equal(twoRims.texels, 1); assert.equal(twoRims.observations, 2);
});

test('零尺寸返回空结果，参数错误保留参数名和尺寸说明', () => {
  const m = new Uint8Array(), a = new Float32Array();
  for (const [w, h] of [[0, 3], [4, 0]]) {
    const guide = plane(w, h), camera = { ...guide, dist: a };
    const adj = paint.atlasAdjacency(guide);
    for (const out of [paint.dilateMask(m,w,h,2), paint.chamferDistance(m,w,h), paint.unchangedMask(a,a,m,w,h),
      paint.paintRegion(m,m,w,h), paint.blendFeathered(a,a,m,m,w,h), paint.matchBoundaryColor(a,a,m,m,w,h),
      paint.clearOutside(a,m,m), paint.occlusionContinuity(camera), paint.rimContinuity(camera), adj.texels,
      adj.linkX, adj.linkY, paint.carveSilhouetteBleed([],guide).mask, paint.preAlignView(blankScene(0)).rgba]) assert.equal(out.length, 0);
    assert.equal(adj.reach, Infinity);
    assert.deepEqual(paint.measureSeams(a,new Int16Array(),adj,w,h), { across: 0, within: 0, contrast: 1, edges: 0 });
  }
  const bad = (fn, message) => assert.throws(fn, { name: 'RangeError', message });
  bad(() => paint.dilateMask(m, -1, 2, 0), '宽高必须是非负整数');
  bad(() => paint.rimContinuity({ width: 0, height: 0.5 }), '宽高必须是非负整数');
  bad(() => paint.unchangedMask(a, a, m, 1, 1), 'before 的数组类型或长度与尺寸不符');
  bad(() => paint.clearOutside(new Uint8Array(), m, m), 'image 的数组类型或长度与尺寸不符');
  const guide = plane(1, 1), v = view(guide);
  bad(() => paint.carveSilhouetteBleed([v, { ...v, trust: a }], guide), 'views[1].trust 的数组类型或长度与尺寸不符');
  for (const fn of [paint.atlasAdjacency, g => paint.carveSilhouetteBleed([], g)]) {
    assert.throws(() => fn({ ...guide, label: new Uint16Array(1) }), RangeError);
  }
});

const smooth = (x, y, c) => 0.45 + 0.1 * Math.sin(0.15 * x + 0.5 * c) + 0.05 * Math.cos(0.2 * y);
const smooth1 = (x, y, c) => 0.45 + 0.1 * Math.sin(0.15 * x + 0.5 * c);

test('块光流对齐整数和亚纹素偏移，零位移复用原图', () => {
  const g = plane(128, 128), adj = paint.atlasAdjacency(g), anchor = view(g);
  const base = Float64Array.from({ length: 3 * g.label.length }, (_, k) => anchor.rgba[4 * Math.floor(k / 3) + k % 3]);
  const baseTrust = Float64Array.from(anchor.trust);
  function error(rgba) {
    let total = 0;
    for (let y = 8; y < 120; y++) for (let x = 8; x < 120; x++) {
      const p = y * g.width + x;
      for (let c = 0; c < 3; c++) total += Math.abs(rgba[4 * p + c] - base[3 * p + c]);
    }
    return total / (112 * 112 * 3);
  }
  for (const [shift, before, after] of [[0, 0, 0], [1, 0.0880107800, 0.0014727456],
    [1.5, 0.1263178937, 0.0255283678], [-2, 0.1580760888, 0.0677819091]]) {
    const v = view(g, { shift }), out = checked(paint.alignViewByFlow, v, base, baseTrust, adj, g);
    assert.equal(out.shifted, shift !== 0); assert.equal(out.blocks, shift === 0 ? 0 : 64);
    if (shift === 0) assert.equal(out.rgba, v.rgba);
    else assert.notEqual(out.rgba, v.rgba);
    close(error(v.rgba), before, 1e-8); close(error(out.rgba), after, 1e-8);
  }
});

test('逐纹素选视角用红黑迭代收敛，保留单一来源', () => {
  const g = plane(64, 64), adj = paint.atlasAdjacency(g);
  const a = view(g, { color: smooth1, trust: (x, y) => 1 + ((x * 7 + y * 13) % 5) / 100 });
  const b = view(g, { color: smooth1, offset: 0.1, trust: (x, y) => 1.02 + ((x * 11 + y * 3) % 7) / 100 });
  const initial = Int16Array.from(a.trust, (w, i) => b.trust[i] > w ? 1 : 0);
  function boundaries(chosen) {
    let edges = 0;
    for (let i = 0; i < chosen.length; i++) {
      if (adj.linkX[i] && chosen[i] !== chosen[i + 1]) edges++;
      if (adj.linkY[i] && chosen[i] !== chosen[i + g.width]) edges++;
    }
    return edges;
  }
  const { chosen, rounds } = checked(paint.chooseViewPerTexel, [a, b], adj, g);
  assert.ok(chosen instanceof Int16Array);
  assert.equal(boundaries(initial), 2768); assert.equal(boundaries(chosen), 222);
  assert.equal(chosen.filter(v => v === 1).length, 3924); assert.equal(rounds, 3);
  assert.equal(row(chosen, 64, 0), '1111111100011111111111111111111111111111111111111111111111111111');
  const only = paint.chooseViewPerTexel([view(g, { color: () => 0.2 })], adj, g);
  assert.equal(only.rounds, 1); assert.ok(only.chosen.every(v => v === 0));
});

function overlapScene() {
  const g = plane(128, 128, { split: 120, gutter: 4 });
  const a = view(g, { x1: 80, color: smooth });
  const b = view(g, { x0: 48, offset: 0.12, trust: 1.2, color: smooth });
  return { g, a, b };
}

test('三层缝合降低接缝阶跃，度量沿用所选视角，同输入逐位可复现', t => {
  const { g, a, b } = overlapScene(), r = checked(paint.consolidateAtlasViews, [a, b], g);
  const { hard, labeled, final } = r.seams;
  for (const seam of [hard, labeled, final]) assert.equal(seam.edges, 128);
  close(hard.across, 0.1336256115, 1e-6); close(labeled.across, 0.1231239869, 1e-6); close(final.across, 0.0086447891, 1e-6);
  assert.ok(final.across <= 0.5 * labeled.across);
  assert.equal(r.flowViews, 0); assert.equal(r.rounds, 1); assert.equal(r.bleed.texels, 0);
  for (const [source, counts] of [[r.winner, [512, 9728, 6144]], [r.chosen, [512, 5632, 10240]]]) {
    assert.ok(source instanceof Int16Array);
    assert.deepEqual([-1, 0, 1].map(v => source.filter(s => s === v).length), counts);
    for (let p = 0; p < source.length; p++) {
      const x = p % g.width;
      assert.equal(source[p], x < 4 ? -1 : x < (source === r.winner ? 80 : 48) ? 0 : 1);
    }
  }
  const samples = [[4, 0.5554858, 0.5881423, 0.5989790], [47, 0.6098691, 0.6358998, 0.6385695],
    [48, 0.6253719, 0.6448219, 0.6400781], [80, 0.5426742, 0.5896993, 0.6383482],
    [119, 0.5343102, 0.5705298, 0.6184777], [120, 0.5435429, 0.5843936, 0.6336293]];
  for (const [x, ...rgb] of samples) {
    const i = 4 * (64 * g.width + x);
    for (let c = 0; c < 3; c++) close(r.rgba[i + c], rgb[c], 1e-6);
    assert.equal(r.rgba[i + 3], 1);
  }
  for (let p = 0; p < g.label.length; p++) if (!g.label[p]) {
    for (let c = 0; c < 4; c++) assert.equal(r.rgba[4 * p + c], 0);
  }
  assert.deepEqual(final, paint.measureSeams(r.rgba, r.chosen, r.adjacency, g.width, g.height));
  const byWinner = paint.measureSeams(r.rgba, r.winner, r.adjacency, g.width, g.height).across;
  close(byWinner, 0.0168689692, 1e-6); assert.notEqual(byWinner, final.across);
  t.diagnostic(`硬替换、选视角、缝合阶跃 ${hard.across} / ${labeled.across} / ${final.across}，降幅 ${100 * (1 - final.across / labeled.across)}%`);
});

test('写回先区分接缝与内部，再补三圈边，透明度和带符号差值一同传播', t => {
  const { g, a, b } = overlapScene(), r = paint.consolidateAtlasViews([a, b], g);
  const present = image(g.width, g.height, (x, y, c) => !g.label[y * g.width + x] ? 0 : c === 3 ? 1 : 0.5);
  const { color, offset } = checked(paint.consolidationWriteback, r, g, present);
  const counts = [0, 0, 0];
  for (let p = 0; p < g.label.length; p++) {
    const x = p % g.width, alpha = color[4 * p + 3];
    assert.equal(alpha, x === 0 ? 0 : x === 47 || x === 48 ? 1 : 0.5);
    counts[2 * alpha]++;
  }
  assert.deepEqual(counts, [128, 16000, 256]);
  t.diagnostic('写回透明度 0 / 0.5 / 1 的格数 ' + counts.join(' / '));
  const first = 4 * 64 * g.width;
  assert.deepEqual(offset.slice(first, first + 4), new Float32Array(4));
  close(offset[first + 16], 0.0554858446, 1e-7); close(offset[first + 4], 0.0535723045, 1e-7);
  assert.equal(offset[first + 19], 1); assert.equal(offset[first + 7], 1);
  assert.ok(offset.some((v, i) => i % 4 < 3 && v < 0));
  const full = paint.consolidationWriteback(r, g);
  assert.equal(full.offset, null);
  for (let x = 0; x <= 4; x++) assert.equal(full.color[first + 4 * x + 3], x === 0 ? 0 : 1);
});

test('单视角保留原有细节，空视角仍返回完整的零观测结果', () => {
  const { g, a } = overlapScene(), only = paint.consolidateAtlasViews([a], g);
  let maxError = 0;
  for (let p = 0; p < g.label.length; p++) {
    assert.equal(only.rgba[4 * p + 3], a.trust[p] > 0 ? 1 : 0);
    for (let c = 0; c < 3; c++) maxError = Math.max(maxError, Math.abs(only.rgba[4 * p + c] - a.rgba[4 * p + c]));
  }
  assert.ok(maxError < 1e-6);
  const empty = paint.consolidateAtlasViews([], g);
  assert.ok(empty.rgba.every(v => v === 0)); assert.ok(empty.chosen.every(v => v === -1)); assert.ok(empty.winner.every(v => v === -1));
  assert.equal(empty.rounds, 1); assert.equal(empty.flowViews, 0); assert.equal(empty.bleed.observations, 0);
  for (const result of [only, empty]) for (const seam of Object.values(result.seams)) {
    assert.deepEqual(seam, { across: 0, within: 0, contrast: 1, edges: 0 });
  }
});

test('提高相邻部件的亮度，缝合结果止于部件分界', () => {
  const { g, a, b } = overlapScene(), r = paint.consolidateAtlasViews([a, b], g);
  const altered = b.rgba.slice();
  for (let p = 0; p < g.label.length; p++) if (p % g.width >= 120) {
    for (let c = 0; c < 3; c++) altered[4 * p + c] += 0.3;
  }
  const other = paint.consolidateAtlasViews([a, { ...b, rgba: altered }], g);
  for (let y = 0; y < g.height; y++) {
    assert.equal(r.adjacency.linkX[y * g.width + 119], 0);
    for (let x = 0; x <= 119; x++) for (let c = 0; c < 4; c++) {
      const i = 4 * (y * g.width + x) + c;
      assert.ok(Math.abs(r.rgba[i] - other.rgba[i]) < 1e-6);
    }
  }
});

test('独立泊松求解按正向梯度装配，两点解析解与透明孔洞相符', () => {
  const g = plane(3, 1), adj = paint.atlasAdjacency(g);
  const target = Float64Array.of(0.2, 0.2, 0.2, 0.8, 0.8, 0.8, NaN, NaN, NaN);
  const weights = Float64Array.of(1, 1, NaN);
  const diffX = Float64Array.of(0.1, 0.1, 0.1, NaN, NaN, NaN, 0, 0, 0);
  const out = checked(paint.screenedPoissonBlend, target, weights, diffX, new Float64Array(9), adj, g, 1);
  for (let c = 0; c < 3; c++) {
    close(out[c], 1.1 / 3, 1e-7); close(out[4 + c], 1.9 / 3, 1e-7);
  }
  assert.equal(out[3], 1); assert.equal(out[7], 1); assert.deepEqual(out.slice(8), new Float32Array(4));
});

test('贴图处理器检查视角和参考数组的类型与尺寸，零宽高返回空图', () => {
  const g = plane(2, 2), adj = paint.atlasAdjacency(g), v = view(g), trust = new Float64Array(4);
  const bad = (fn, name) => assert.throws(fn, { name: 'RangeError', message: name + ' 的数组类型或长度与尺寸不符' });
  bad(() => paint.alignViewByFlow(v, new Float64Array(11), trust, adj, g), 'baseRgb');
  bad(() => paint.alignViewByFlow(v, new Float64Array(12), v.trust, adj, g), 'baseTrust');
  bad(() => paint.consolidateAtlasViews([v, { ...v, trust: new Float32Array(3) }], g), 'views[1].trust');
  bad(() => paint.chooseViewPerTexel([{ ...v, rgba: new Float64Array(16) }], adj, g), 'views[0].rgba');
  bad(() => paint.consolidateAtlasViews([{ ...v, interior: new Float32Array() }], g), 'views[0].interior');
  for (const [w, h] of [[0, 3], [2, 0]]) {
    const empty = plane(w, h), out = paint.consolidateAtlasViews([view(empty), view(empty)], empty);
    assert.equal(out.rgba.length, 0); assert.equal(out.chosen.length, 0); assert.equal(out.flowViews, 0);
    assert.equal(paint.consolidationWriteback(out, empty, new Float32Array()).offset.length, 0);
  }
});

test('光流在有位移时仍保护部件边界、缺观测处及原透明度', () => {
  const g = plane(64, 32, { split: 32 }), adj = paint.atlasAdjacency(g);
  const ref = view(g), v = view(g, { shift: 1, trust: x => x >= 46 && x < 50 ? NaN : 1 });
  const base = Float64Array.from({ length: 3 * g.label.length }, (_, i) => ref.rgba[4 * Math.floor(i / 3) + i % 3]);
  for (let p = 0; p < g.label.length; p++) v.rgba[4 * p + 3] = (p % 4) / 4;
  const out = paint.alignViewByFlow(v, base, Float64Array.from(ref.trust), adj, g);
  assert.ok(out.shifted);
  for (let p = 0; p < g.label.length; p++) {
    const x = p % g.width;
    assert.equal(out.rgba[4 * p + 3], v.rgba[4 * p + 3]);
    if (x === 31 || (x >= 45 && x < 50)) {
      for (let c = 0; c < 3; c++) assert.equal(out.rgba[4 * p + c], v.rgba[4 * p + c]);
    }
  }
});

test('第三个视角对齐到前两幅已配准图的加权平均', () => {
  const g = plane(32, 32), n = g.label.length, adj = paint.atlasAdjacency(g);
  const views = [view(g, { trust: 2 }), view(g, { shift: 1.5 }), view(g, { shift: -2 })];
  const ref = new Float64Array(3 * n), w = new Float64Array(n).fill(2);
  const colors = [views[0].rgba];
  for (let i = 0; i < ref.length; i++) ref[i] = colors[0][4 * Math.floor(i / 3) + i % 3];
  colors.push(paint.alignViewByFlow(views[1], ref, w, adj, g).rgba);
  for (let i = 0; i < ref.length; i++) ref[i] = (2 * ref[i] + colors[1][4 * Math.floor(i / 3) + i % 3]) / 3;
  colors.push(paint.alignViewByFlow(views[2], ref, w.fill(3), adj, g).rgba);

  // 第一幅处处获选，数据权重为 3:1:1，梯度权重为 24:1:1。
  const target = new Float64Array(3 * n), gradientImage = new Float64Array(3 * n);
  const dx = new Float64Array(3 * n), dy = new Float64Array(3 * n);
  for (let i = 0; i < target.length; i++) {
    const k = 4 * Math.floor(i / 3) + i % 3;
    target[i] = (3 * colors[0][k] + colors[1][k] + colors[2][k]) / 5;
    gradientImage[i] = (24 * colors[0][k] + colors[1][k] + colors[2][k]) / 26;
  }
  for (let i = 0; i < target.length; i++) {
    const p = Math.floor(i / 3);
    if (adj.linkX[p]) dx[i] = gradientImage[i + 3] - gradientImage[i];
    if (adj.linkY[p]) dy[i] = gradientImage[i + 3 * g.width] - gradientImage[i];
  }
  const expected = paint.screenedPoissonBlend(target, w.fill(5), dx, dy, adj, g);
  const out = paint.consolidateAtlasViews(views, g);
  assert.equal(out.flowViews, 2); assert.ok(out.chosen.every(v => v === 0));
  for (let i = 0; i < expected.length; i++) close(out.rgba[i], expected[i], 1e-7);
});

test('硬替换滞回只影响对照，清除处写回整块颜色', () => {
  const g = plane(3, 1);
  const a = view(g, { color: x => x === 1 ? 0.9 : 0.2, core: x => x === 1 ? 0.3 : 1 });
  const b = view(g, { color: () => 0.2, trust: 2 });
  const r = paint.consolidateAtlasViews([a, b], g);
  const other = paint.consolidateAtlasViews([a, b], g, { keepRatio: 0.6 });
  assert.deepEqual(r.winner, Int16Array.of(0, 0, 0)); assert.deepEqual(other.winner, Int16Array.of(1, 1, 1));
  assert.deepEqual(r.chosen, Int16Array.of(1, 1, 1)); assert.deepEqual(other.chosen, r.chosen);
  assert.deepEqual(other.rgba, r.rgba); assert.deepEqual(r.rgba, b.rgba);
  assert.deepEqual(r.bleed.mask, Uint8Array.of(0, 1, 0)); assert.equal(r.bleed.observations, 1);
  const { color } = paint.consolidationWriteback(r, g, a.rgba);
  assert.deepEqual(color.filter((_, i) => i % 4 === 3), Float32Array.of(0.5, 1, 0.5));
});

test('补边同时接到内部和接缝时取较小透明度', () => {
  const g = plane(3, 1);
  const result = { rgba: Float32Array.of(0.25, 0, 0, 1, 0, 0, 0, 0, 0.75, 0, 0, 1),
    chosen: Int16Array.of(0, -1, 0), adjacency: paint.atlasAdjacency(g), bleed: { mask: Uint8Array.of(1, 0, 0) } };
  const present = Float32Array.of(0.5, 0, 0, 1, 0, 0, 0, 0, 0.5, 0, 0, 1);
  const out = paint.consolidationWriteback(result, g, present);
  assert.deepEqual(out.color.slice(4, 8), Float32Array.of(0.5, 0, 0, 0.5));
  assert.equal(out.offset[0], -0.25); assert.equal(out.offset[8], 0.25);
  present[11] = 0;
  assert.equal(paint.consolidationWriteback(result, g, present).color[11], 1);
});

test('写回不向旧图已有颜色而本次没有观测的格补边', () => {
  const g = plane(2, 1), seen = view(g, { x1: 1, color: () => 0.25 });
  const r = paint.consolidateAtlasViews([seen], g);
  assert.deepEqual(r.rgba, Float32Array.of(0.25, 0.25, 0.25, 1, 0, 0, 0, 0));
  const present = Float32Array.of(0, 0, 0, 0, 0.75, 0.75, 0.75, 1);
  const { color, offset } = checked(paint.consolidationWriteback, r, g, present);
  assert.deepEqual(color, r.rgba);
  assert.deepEqual(offset, new Float32Array(8));
  // 旧图也为空的格照常补边；不给旧图时整张补边。
  const wide = plane(3, 1), left = view(wide, { x1: 1, color: () => 0.25 });
  const w = paint.consolidateAtlasViews([left], wide);
  const kept = paint.consolidationWriteback(w, wide, Float32Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0.75, 0.75, 0.75, 1));
  assert.deepEqual(kept.color, Float32Array.of(0.25, 0.25, 0.25, 1, 0.25, 0.25, 0.25, 1, 0, 0, 0, 0));
  assert.deepEqual(paint.consolidationWriteback(r, g).color, Float32Array.of(0.25, 0.25, 0.25, 1, 0.25, 0.25, 0.25, 1));
});

test('同部件的硬折角两侧各取一个视角时，写回按内部处理', () => {
  const g = plane(2, 1);
  g.nrm.set([1, 0, 0], 3);
  const adjacency = paint.atlasAdjacency(g);
  assert.deepEqual(adjacency.linkX, Uint8Array.of(0, 0));
  const rgba = Float32Array.of(0.2, 0.2, 0.2, 1, 0.6, 0.6, 0.6, 1), chosen = Int16Array.of(0, 1);
  assert.equal(paint.measureSeams(rgba, chosen, adjacency, 2, 1).edges, 0);
  const result = { rgba, chosen, adjacency, bleed: { mask: new Uint8Array(2) } };
  const present = Float32Array.of(0.5, 0.5, 0.5, 1, 0.5, 0.5, 0.5, 1);
  assert.deepEqual(paint.consolidationWriteback(result, g, present).color.filter((_, i) => i % 4 === 3), Float32Array.of(0.5, 0.5));
  // 两格相连时才是跨视角接缝。
  const flat = plane(2, 1);
  const seam = paint.consolidationWriteback({ ...result, adjacency: paint.atlasAdjacency(flat) }, flat, present);
  assert.deepEqual(seam.color.filter((_, i) => i % 4 === 3), Float32Array.of(1, 1));
});

test('可信度为正的观测里出现非有限颜色或无限可信度时拒绝', () => {
  const g = plane(2, 1), adj = paint.atlasAdjacency(g);
  const bad = (fn, name) => assert.throws(fn, { name: 'RangeError', message: name + ' 在可信度为正处的颜色和可信度必须是有限数' });
  const nan = view(g, { color: () => 0.5 }); nan.rgba[1] = NaN;
  bad(() => paint.consolidateAtlasViews([nan], g), 'views[0]');
  bad(() => paint.chooseViewPerTexel([view(g), nan], adj, g), 'views[1]');
  bad(() => paint.alignViewByFlow(nan, new Float64Array(6), new Float64Array(2), adj, g), 'view');
  const inf = view(g, { color: () => 0.5 }); inf.trust[1] = Infinity;
  bad(() => paint.consolidateAtlasViews([inf], g), 'views[0]');
  // 可信度为零的格不看颜色。
  nan.trust[0] = 0;
  assert.deepEqual(paint.consolidateAtlasViews([nan], g).rgba, Float32Array.of(0, 0, 0, 0, 0.5, 0.5, 0.5, 1));
});

test('行末或末行带链接的邻接表与引导图尺寸不符，拒绝', () => {
  const g = plane(2, 2), row = paint.atlasAdjacency(plane(4, 1)), column = paint.atlasAdjacency(plane(1, 4));
  assert.deepEqual(row.linkX, Uint8Array.of(1, 1, 1, 0)); assert.deepEqual(column.linkY, Uint8Array.of(1, 1, 1, 0));
  const v = view(g), rgba = new Float32Array(16), chosen = new Int16Array(4);
  const bad = (fn, name) => assert.throws(fn, { name: 'RangeError', message: name + ' 在行末或末行带有链接，邻接表与图的尺寸不符' });
  bad(() => paint.chooseViewPerTexel([v], row, g), 'linkX');
  bad(() => paint.chooseViewPerTexel([v], column, g), 'linkY');
  bad(() => paint.screenedPoissonBlend(new Float64Array(12), new Float64Array(4), new Float64Array(12), new Float64Array(12), row, g), 'linkX');
  bad(() => paint.alignViewByFlow(v, new Float64Array(12), new Float64Array(4), column, g), 'linkY');
  bad(() => paint.measureSeams(rgba, chosen, row, 2, 2), 'linkX');
  bad(() => paint.consolidationWriteback({ rgba, chosen, adjacency: column, bleed: { mask: new Uint8Array(4) } }, g, rgba), 'linkY');
});

test('贴着图边的远侧轮廓也成为环的起点', () => {
  const pair = { ...plane(2, 1), dist: Float32Array.of(1, 5) };
  assert.deepEqual(paint.rimContinuity(pair), Float32Array.of(1, Math.fround(0.08)));
  const column = { ...plane(1, 2), dist: Float32Array.of(5, 1) };
  assert.deepEqual(paint.rimContinuity(column), Float32Array.of(Math.fround(0.08), 1));
  // 行末与下一行行首不相邻。
  const wrap = { ...plane(3, 2), dist: Float32Array.of(5, 5, 5, 1, 5, 5) };
  assert.deepEqual(paint.rimContinuity(wrap), Float32Array.of(0.08, 0.46, 0.46, 1, 0.08, 0.46));
});
