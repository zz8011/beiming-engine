import test from 'node:test';
import assert from 'node:assert/strict';
import { mulberry } from '../../engine/core/math.js';
import { makeMesh, buildBvh } from '../../engine/form/bvh.js';
import { standingFloorY, wallNearness, balanceTiles, tileDirectionality, paintedGroundTone, tileGround } from '../../engine/paint/ground-tile.js';

function flatGuide(width, height, step = 0.25, { y = 0, ny = 1, label = 1, texel = 0.01 } = {}) {
  const n = width * height, pos = new Float32Array(3*n), nrm = new Float32Array(3*n);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const p = j * width + i;
      pos.set([step * (i + 0.5), y, step * (j + 0.5)], 3*p);
      nrm[3*p+1] = ny;
    }
  }
  return { width, height, pos, nrm, label: new Uint32Array(n).fill(label), texelSize: new Float32Array(n).fill(texel) };
}

function zeroField(width, height, step = 0.5, v = 0) {
  return { width, height, origin: [0, 0], step, data: new Float32Array(width * height).fill(v) };
}
const ones = n => new Float32Array(3*n).fill(1);
function tile(s, pixel) {
  const out = new Uint8Array(4*s*s);
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) out.set([...pixel(x, y), 255], 4*(y*s + x));
  }
  return out;
}
const greyTile = (s, pixel) => tile(s, (x, y) => Array(3).fill(pixel(x, y)));
const constTile = (v, s = 4) => greyTile(s, () => v);
const ramp = () => tile(4, (x, y) => [60*x+10, 60*y+10, 100]);
const base = () => ({ size: 4, floorY: 0, nearness: zeroField(8, 8), toneGain: ones(64) });
const error = message => ({ name: 'RangeError', message });
function near(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= eps, [actual, expected, eps].join(' / '));
}
function rgb(data, i, stride, expected) {
  for (let c = 0; c < 3; c++) near(data[stride*i+c], expected[c]);
}
const bytes = a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

test('站立高度按十分之一米投票，平票保留最早的高度', () => {
  assert.ok(Object.is(standingFloorY([1.6,1.6,1.6,2.2,1.61], 1.6, -0.2), 0));
  assert.equal(standingFloorY([], 1.6, -0.2), -0.2);
  assert.equal(standingFloorY([1.7,2.7], 1.6), 0.1);
  assert.equal(standingFloorY([1.55], 1.6), -0.1);
  assert.ok(Object.is(standingFloorY(Float64Array.of(1.59), 1.6), 0));
  for (const args of [[[NaN], 1.6], [[], Infinity], [[], 1, NaN], [null, 1]]) {
    assert.throws(() => standingFloorY(...args), error('视点高度必须是有限数'));
  }
});

test('墙边与墙角的水平探测按格心距离衰减', () => {
  const verts = [5,0,-5, 5,0,5, 5,3,5, 5,3,-5], tris = [0,1,2, 0,2,3];
  const wall = buildBvh(makeMesh({ verts, tris }));
  const corner = buildBvh(makeMesh({ verts: [...verts, -5,0,5, 5,0,5, 5,3,5, -5,3,5], tris: [...tris, 4,5,6, 4,6,7] }));
  const bounds = { min: [-5,0,-5], max: [5,3,5] };
  const field = wallNearness(wall, bounds, 0, { step: 0.5 });
  assert.deepEqual([field.width, field.height, field.origin, field.step], [20,20,[-5,-5],0.5]);
  for (const [x,z,v] of [[19,10,25/27], [18,10,0.1886145], [17,10,0], [10,10,0], [19,0,0.9259259], [19,19,0.9259259]]) {
    near(field.data[z*20+x], v);
  }
  const both = wallNearness(corner, bounds, 0, { step: 0.5, farMetres: 2 });
  for (const [x,z,v] of [[19,19,0.9822860], [17,17,0.3444380], [15,10,0]]) near(both.data[z*20+x], v);
  const small = wallNearness(wall, { min: [0,0,0], max: [1.1,1,0.3] }, 0, { step: 0.5 });
  assert.deepEqual([small.width, small.height, small.origin], [3,1,[0,0]]);
  for (const opts of [{ step: 0 }, { farMetres: 0.1 }]) {
    assert.throws(() => wallNearness(wall, bounds, 0, opts), error('无效的范围、格距或探测距离'));
  }
});

test('平衡地砖保留第一张，拉齐色相且限制明暗差', () => {
  const ref = tile(2, () => [160,140,120]);
  assert.equal(balanceTiles([ref]).length, 1);
  for (const [colour, expected] of [[[100,110,130],[121,106,91]], [[250,250,250],[184,161,138]], [[0,0,0],[0,0,0]]]) {
    const other = tile(2, () => colour);
    other[3] = 0;
    const [first, balanced] = balanceTiles([ref, other]);
    assert.notEqual(first, ref);
    assert.deepEqual(first, ref);
    assert.deepEqual(balanced, tile(2, () => expected));
  }
  for (const bad of [[], Array(4).fill(ref), [ref, constTile(128)]]) {
    assert.throws(() => balanceTiles(bad), error('需要 1 到 3 张等大的 RGBA 地砖图'));
  }
});

test('方向性只响应沿轴的梯度，排除斜纹与均匀区域', () => {
  const rows = greyTile(64, (x, y) => y%16 < 2 || (x + (Math.floor(y/16)%2)*12)%24 < 2 ? 40 : 190);
  const dir = (t, cells) => tileDirectionality(t, 64, { cells });
  near(dir(rows, 64), 0.8911174785100286, 1e-12);
  near(dir(rows, 32), 0.5918367346938775, 1e-12);
  assert.equal(dir(greyTile(64, x => x%8 < 2 ? 40 : 190), 64), 1);
  assert.equal(dir(greyTile(64, (x, y) => (x+y)%12 < 3 ? 40 : 190), 64), 0);
  assert.equal(dir(constTile(128, 64), 64), 0);
  assert.equal(dir(greyTile(64, (x,y) => Math.floor(Math.sqrt((x-31.5)**2+(y-31.5)**2)/4)%2 ? 40 : 190), 64), 0);
  assert.equal(tileDirectionality(greyTile(256, (x,y) => y%16 < 2 ? 40 : 190), 256), 1);
  assert.throws(() => dir(rows, 2), error('无效的地砖图或取样格数'));
});

test('地面色调用可信样本校准全局颜色，只在局部调整亮暗', () => {
  const guide = flatGuide(80, 40), field = zeroField(40, 20), first = constTile(128, 2);
  const n = guide.label.length, rgba = new Float32Array(4*n), trust = new Float32Array(n).fill(1);
  for (let p = 0; p < n; p++) {
    const red = guide.pos[3*p] < 10;
    rgba.set(red ? [100/255,20/255,20/255,1] : [60/255,200/255,60/255,1], 4*p);
  }
  const opts = { floorY: 0, blurMetres: 1 };
  const tone = (t = first) => paintedGroundTone(guide, { rgba, trust }, field, t, opts);
  const g = tone(), bias = [0.625, 0.859375, 0.6];
  assert.deepEqual([g.groundTexels, g.sampledTexels], [3200,3200]);
  rgb(g.colourBias, 0, 3, bias);
  for (const [x, expected] of [[4,bias.map(v => 0.85*v)], [36,bias.map(v => 1.15*v)],
    [19,[0.5744681,0.7898936,0.5514894]], [20,[0.6755319,0.9288564,0.6485106]]]) {
    const i = 10*40+x;
    rgb(g.toneGain, i, 3, expected);
    for (let c = 1; c < 3; c++) near(g.toneGain[3*i+c]/g.colourBias[c], g.toneGain[3*i]/g.colourBias[0]);
  }
  assert.deepEqual(tone(constTile(250, 2)).colourBias, [0.6,0.6,0.6]);
  trust.fill(0);
  const none = tone();
  assert.deepEqual([none.colourBias, none.groundTexels, none.sampledTexels], [[1,1,1],3200,0]);
  assert.deepEqual(none.toneGain, ones(800));
  trust.fill(1, 0, 49);
  const few = tone();
  assert.deepEqual(few.colourBias, [1,1,1]);
  assert.equal(few.sampledTexels, 49);
  // 格 0 在 1 米半径下累积到 918 份权重，默认 1.5 米时累积到 4160 份。
  rgb(few.toneGain, 0, 3, Array(3).fill(0.9913486838340759));
  const defaultBlur = paintedGroundTone(guide, { rgba, trust }, field, first, { floorY: 0 });
  rgb(defaultBlur.toneGain, 0, 3, Array(3).fill(0.9947933));
  rgb(few.toneGain, 799, 3, [1,1,1]);
  const painted = { rgba, trust };
  assert.throws(() => paintedGroundTone(guide, painted, field, first, {}), error('没给地面高度'));
  assert.throws(() => paintedGroundTone(guide, { rgba, trust: trust.slice(1) }, field, first, opts), error('引导页或绘制结果的数组长度不符'));
  assert.throws(() => paintedGroundTone(guide, painted, field, first, { ...opts, gainLimits: [1.2,0.8] }), error('无效的模糊半径或增益范围'));
  assert.throws(() => paintedGroundTone(guide, painted, field, new Uint8Array(3), opts), error('需要 1 到 3 张等大的 RGBA 地砖图'));
});

test('干净、脏、旧分区、墙脚压暗和逐通道色调增益', () => {
  const guide = flatGuide(16, 16), tiles = [128,64,192].map(v => constTile(v)), opts = base();
  const run = (images, changes = {}) => tileGround(guide, images, { ...opts, ...changes });
  const clean = run([tiles[0]]);
  assert.equal(clean.count, 256);
  assert.ok(clean.laid.every(v => v === 1));
  for (let p = 0; p < 256; p++) assert.equal(clean.rgba[4*p+3], 1);
  for (const [p,v] of [[0,0.4954519], [17,0.4953530], [100,0.4960887], [255,0.4899777]]) rgb(clean.rgba, p, 4, Array(3).fill(v));
  const mixed = run(tiles);
  for (const [p,v] of [[0,0.5056154], [17,0.4953545], [100,0.4960887], [200,0.4948332], [255,0.4899777]]) {
    rgb(mixed.rgba, p, 4, Array(3).fill(v));
  }
  const nearness = zeroField(8, 8, 0.5, 1), nearWall = run(tiles, { nearness });
  for (const [p,r,g,b] of [[0,0.1857460,0.1820271,0.1770688], [17,0.1733735,0.1689154,0.1629711],
    [255,0.1714922,0.1670824,0.1612027]]) rgb(nearWall.rgba, p, 4, [r,g,b]);
  assert.deepEqual(bytes(run(tiles, { nearness, grime: 0 }).rgba), bytes(mixed.rgba));
  const gain = Float32Array.from(ones(64), (_, i) => [0.5,1,1.5][i%3]);
  rgb(run([tiles[0]], { toneGain: gain }).rgba, 0, 4, [0.2477260,0.4954519,0.7431779]);
});

test('棋盘图按纹素足迹选级，镜像图跨边界双线性取色', () => {
  const checker = greyTile(8, (x,y) => (x+y)%2 ? 255 : 0), opts = base();
  for (const [texel, v0, v17] of [[0.5,0.6431469,0.4986630], [1.5,0.4935165,0.4934179], [3,0.4935165,0.4934179]]) {
    const { rgba } = tileGround(flatGuide(16,16,0.25,{ texel }), [checker], { ...opts, size: 8 });
    rgb(rgba, 0, 4, Array(3).fill(v0));
    rgb(rgba, 17, 4, Array(3).fill(v17));
  }
  const guide = flatGuide(16,16), mirrored = { ...opts, layout: 'mirrored', tileMetres: 2 };
  const { rgba } = tileGround(guide, [ramp()], mirrored);
  for (const [p,r,g,b] of [[0,0.0387072,0.0387072,0.3870718], [1,0.0967053,0.0386821,0.3868214],
    [69,0.5588580,0.4432322,0.3854193], [255,0.0382795,0.0382795,0.3827951]]) rgb(rgba, p, 4, [r,g,b]);
  guide.pos.set([-0.375,0,-0.625], 0);
  const negative = tileGround(guide, [ramp()], mirrored).rgba;
  near(negative[0] / negative[2], 0.25);
  near(negative[1] / negative[2], 0.55);
});

test('地面由部件或高度与法线选出，空格保持透明', () => {
  const guide = flatGuide(8,1), opts = base(), tiles = [constTile(128)];
  const selection = [[0,0,1,0,1], [0.5,0,1,0,1], [0,0,0,1,1], [0,0,0.8,0.6,1],
    [0.1,0,0.86,0.51,1], [0,0,1,0,2], [2.8,0,1,0,3], [0,1,0,0,2]];
  selection.forEach(([y,nx,ny,nz,label], p) => {
    guide.pos.set([0.3*p,y,0], 3*p);
    guide.nrm.set([nx,ny,nz], 3*p);
    guide.label[p] = label;
  });
  for (const [changes, expected] of [[{},'10001100'], [{ parts: [2] },'00000010'], [{ parts: [1,2] },'00000110'],
    [{ floorY: undefined, parts: [1], allFacing: true },'00000101'], [{ floorBand: 0.5 },'11001100'], [{ floorY: 0.5 },'01000000']]) {
    const { rgba, laid, count } = tileGround(guide, tiles, { ...opts, ...changes });
    assert.equal(laid.join(''), expected);
    assert.equal(count, laid.reduce((a,b) => a+b, 0));
    for (let p = 0; p < laid.length; p++) {
      if (!laid[p]) assert.deepEqual([...rgba.subarray(4*p, 4*p+4)], [0,0,0,0]);
    }
  }
  guide.label.fill(0);
  assert.equal(tileGround(guide, tiles, opts).count, 0);
});

test('侧面沿各自主平面铺贴，边缘场和色调场按世界 XZ 钳边取样', () => {
  const opts = { ...base(), allFacing: true, parts: [0], layout: 'mirrored' }, tiles = [ramp()];
  function surface(pos, nrm, changes) {
    const guide = flatGuide(1,1);
    guide.pos.set(pos); guide.nrm.set(nrm);
    return tileGround(guide, tiles, { ...opts, ...changes }).rgba;
  }
  const floor = surface([0.3,0,0.7], [0,1,0]);
  assert.deepEqual(bytes(surface([5,0.7,0.3], [1,0,0])), bytes(floor));
  assert.deepEqual(bytes(surface([0.3,0.7,5], [0,0,1])), bytes(floor));

  const varied = zeroField(2,2,1);
  varied.data.set([0,0.25,0.5,1]);
  const gain = Float32Array.of(1,1,1, 0.5,1,1.5, 0.25,1,0.75, 0.1,0.2,0.3);
  const atWall = surface([5,0.7,0.3], [1,0,0], { nearness: varied, toneGain: gain });
  const atFloor = surface([0.3,0,0.7], [0,1,0], { nearness: zeroField(1,1,1,0.25), toneGain: gain.slice(3,6) });
  assert.deepEqual(bytes(atWall), bytes(atFloor));
  // 世界 (1,1) 正好位于四个格心中间，各通道和靠墙程度都应为四角均值。
  const avg = Float32Array.from([0,1,2], c => (gain[c]+gain[3+c]+gain[6+c]+gain[9+c])/4);
  const between = surface([1,0,1], [0,1,0], { nearness: varied, toneGain: gain });
  const average = surface([1,0,1], [0,1,0], { nearness: zeroField(1,1,1,0.4375), toneGain: avg });
  for (let c = 0; c < 3; c++) near(between[c], average[c]);
});

test('三角分块的转动、随机种子、对比度与输入不可变性', () => {
  const rnd = mulberry(3);
  const stones = tile(64, (x,y) => {
    const v = x%16 < 2 || y%16 < 2 ? 40 : 150 + Math.floor(rnd()*60);
    return [v, Math.floor(0.9*v), Math.floor(0.8*v)];
  });
  const guide = flatGuide(128,128,0.05,{ texel: 0.001 });
  const opts = { ...base(), size: 64, tileMetres: 1, patchMetres: 0.25, nearness: zeroField(16,16), toneGain: ones(256) };
  const before = structuredClone({ guide, stones, opts });
  const run = changes => tileGround(guide, [stones], { ...opts, ...changes });
  const none = run({ rotate: 'none' }), quarter = run({ rotate: 'quarter' }), free = run({ rotate: 'free' });
  const changed = run({ noiseSeed: 8 });
  for (const [out, p, r,g,b] of [
    [none,1000,0.5936753,0.5324478,0.4732344], [none,5000,0.1635220,0.1471665,0.1307975],
    [quarter,1000,0.6720265,0.6029592,0.5358943], [quarter,5000,0.6461802,0.5800573,0.5146831],
    [free,1000,0.7658582,0.6876104,0.6115382], [free,5000,0.6654934,0.5972937,0.5303251],
    [free,16383,0.3666234,0.3288260,0.2927733], [changed,1000,0.7870402,0.7072662,0.6274868],
  ]) rgb(out.rgba, p, 4, [r,g,b]);
  assert.deepEqual(bytes(free.rgba), bytes(run({ rotate: 'free' }).rgba));
  assert.deepEqual(bytes(free.rgba), bytes(run({ patchMetres: 2 }).rgba));
  assert.notDeepEqual(bytes(free.rgba), bytes(changed.rgba));

  function stats(rgba, scale) {
    let sum = 0, sumSq = 0;
    const n = rgba.length / 4;
    for (let p = 0; p < rgba.length; p += 4) {
      const v = rgba[p] / scale;
      sum += v; sumSq += v*v;
    }
    const avg = sum / n;
    return { avg, sd: Math.sqrt(sumSq/n - avg*avg) };
  }
  assert.equal(free.count, 128*128);
  const result = stats(free.rgba, 1), original = stats(stones, 255);
  assert.ok(result.sd > 0.7 * original.sd);
  near(original.sd, 0.238849, 1e-4);
  near(result.avg, 0.607960, 1e-4);
  near(result.sd, 0.182049, 1e-4);
  for (const key of ['pos','nrm','label','texelSize']) assert.deepEqual(bytes(guide[key]), bytes(before.guide[key]));
  assert.deepEqual(stones, before.stones);
  assert.deepEqual(bytes(opts.nearness.data), bytes(before.opts.nearness.data));
  assert.deepEqual(bytes(opts.toneGain), bytes(before.opts.toneGain));
  assert.deepEqual(opts.nearness.origin, before.opts.nearness.origin);
});

test('铺贴依次校验地砖、尺度、布局、种子、引导页与增益场', () => {
  const guide = flatGuide(16,16), t = constTile(128), opts = base();
  const tileError = '地砖图必须是 1 到 3 张、边长为 2 的幂（1 到 4096）的等大 RGBA';
  for (const [tiles, changes, message] of [
    [[t], { size: 3 }, tileError], [Array(4).fill(t), {}, tileError],
    [[t], { tileMetres: 0 }, '无效的地砖尺寸或分块尺寸'], [[t], { rotate: 'x' }, '未知的转动方式'],
    [[t], { layout: 'x' }, '未知的铺法'], [[t], { noiseSeed: 1.5 }, '噪声种子必须是 0 到 16777215 的整数'],
    [[t], { toneGain: ones(63) }, '色调增益与边缘场尺寸不符'], [[t], { floorY: undefined }, '没给地面高度'],
    [[t], { nearness: { ...opts.nearness, data: new Float32Array(63) } }, '色调增益与边缘场尺寸不符'],
  ]) assert.throws(() => tileGround(guide, tiles, { ...opts, ...changes }), error(message));
  assert.throws(() => tileGround({ ...guide, nrm: guide.nrm.slice(1) }, [t], opts), error('引导页或绘制结果的数组长度不符'));
});
