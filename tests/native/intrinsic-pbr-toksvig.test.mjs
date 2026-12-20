import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MATERIAL_PRESETS, decomposeIntrinsicPbr, applyToksvigRoughness, buildAlignedPbrMaps,
} from '../../engine/native/bridge/pbr-maps.mjs';

function flat(S, partOf = () => 0, step = 0.002) {
  const guide = empty(S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const p = y*S+x;
      guide.pos.set([x*step, -y*step, 0], 3*p);
      guide.nrm[3*p+2] = 1;
      guide.label[p] = partOf(x, y)+1;
    }
  }
  return guide;
}

function up4(partOf) {
  const guide = empty(128);
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      const p = y*128+x;
      guide.pos.set([((x+0.5)/4-0.5)*0.002, -((y+0.5)/4-0.5)*0.002, 0], 3*p);
      guide.nrm[3*p+2] = 1;
      guide.label[p] = partOf(x, y);
    }
  }
  return guide;
}

function fill(S, colorOf) {
  const rgb = new Uint8Array(3*S*S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) rgb.set(colorOf(x, y), 3*(y*S+x));
  }
  return rgb;
}

function orm(maps, x, y, W) {
  const i = 3*(y*W+x);
  return [maps.ormRgb[i+1], maps.ormRgb[i+2]];
}

function empty(S, H = S) {
  return { width: S, height: H, pos: new Float32Array(3*S*H), nrm: new Float32Array(3*S*H), label: new Uint32Array(S*H) };
}

const flatNormal = [128, 128, 255];
const normal22a = [175, 80, 246], normal22b = [80, 175, 246];
const normal32 = [0.5299192642332049, 0, 0.848048096156426];
const normal60 = [0.8660254037844386, 0, 0.5];
const band = y => y <= 10 ? 0 : y <= 21 ? 1 : 2;
const channel = value => new Float32Array(32*32).fill(value);

function paintedCopperRubber() {
  const g = flat(32, (x, y) => band(y)), curvature = channel(0);
  const albedo = fill(32, (x, y) => {
    if (y <= 10) {
      if (y >= 4 && y <= 6 && x >= 15 && x <= 18) {
        curvature[y*32+x] = 0.2;
        return [168, 170, 172];
      }
      return [58, 92, 98];
    }
    if (y <= 21) return y >= 15 && y <= 17 && x >= 15 && x <= 18 ? [68, 152, 138] : [142, 114, 72];
    return [64, 66, 68];
  });
  const options = { parts: ['painted-metal', 'copper', 'rubber'], openness: channel(0.85), curvature };
  return { g, albedo, options };
}

test('切向凹凸提高粗糙度，平面与 ORM 的遮蔽和金属度字节保持原值', () => {
  const g = flat(32), input = fill(32, () => [255, 77, 220]), before = input.slice();
  const normal = fill(32, (x, y) => x < 16 ? flatNormal : (x+y)%2 === 0 ? normal22a : normal22b);
  const m = applyToksvigRoughness(normal, input, g);
  assert.equal(m.lifted, 544);
  let minRough = 255;
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const i = 3*(32*y+x);
      if (x < 15) assert.equal(m.ormRgb[i+1], 77);
      if (x >= 17) minRough = Math.min(minRough, m.ormRgb[i+1]);
      assert.equal(m.ormRgb[i], input[i]);
      assert.equal(m.ormRgb[i+2], input[i+2]);
    }
  }
  assert.equal(minRough, 189);
  assert.equal(orm(m, 24, 16, 32)[0], 190);
  assert.ok((orm(m, 24, 16, 32)[0]-77)/255 > 0.15);
  assert.equal(m.maxDelta, 113/255);
  assert.ok(m.meanDelta > 0.2);
  assert.deepEqual(input, before);
  for (const unchanged of [
    applyToksvigRoughness(fill(32, () => flatNormal), input, g),
    applyToksvigRoughness(normal, input, g, { strength: 0 }),
  ]) {
    assert.deepEqual(unchanged, { ormRgb: before, lifted: 0, meanDelta: 0, maxDelta: 0 });
    assert.notEqual(unchanged.ormRgb.buffer, input.buffer);
  }
});

test('连续 V 槽提高粗糙度，同部件跨空间的贴图接缝增量为零', () => {
  const g = flat(32);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const i = 3*(32*y+x);
      if (x === 8 || x === 10) g.nrm.set(normal32, i);
      if (x === 9) g.nrm.set([-normal32[0], 0, normal32[2]], i);
      if (x >= 23) {
        g.pos[i] += 1.5;
        g.nrm.set(normal60, i);
      }
    }
  }
  const m = applyToksvigRoughness(fill(32, () => flatNormal), fill(32, () => [255, 77, 220]), g);
  const row = Array.from({ length: 32 }, (_, x) => orm(m, x, 16, 32)[0]);
  assert.deepEqual(row, [...Array(7).fill(77), 110, 148, 164, 148, 110, ...Array(20).fill(77)]);
  assert.equal(m.lifted, 160);
  assert.deepEqual(row.slice(22, 24), [77, 77]);
  assert.ok(row[9]/255 > 0.42);
});

test('完整漆面、掉漆、裸铜、铜绿和橡胶有各自的粗糙度与金属度', () => {
  const { g, albedo, options } = paintedCopperRubber();
  const d = decomposeIntrinsicPbr(albedo, g, options), m = buildAlignedPbrMaps(d, g, g);
  assert.deepEqual(d.parts, ['painted-metal', 'copper', 'rubber']);
  assert.deepEqual(orm(m, 8, 5, 32), [129, 0]);
  assert.deepEqual(orm(m, 16, 5, 32), [120, 209]);
  assert.deepEqual(orm(m, 8, 16, 32), [104, 224]);
  assert.deepEqual(orm(m, 16, 16, 32), [219, 0]);
  assert.deepEqual(orm(m, 16, 26, 32), [180, 0]);
  assert.equal(m.toksvig.lifted, 104);
});

test('四倍对齐保留掉漆与铜绿，分界两侧不渗色且三张图可复现', () => {
  const { g, albedo, options } = paintedCopperRubber();
  const d = decomposeIntrinsicPbr(albedo, g, options), G = up4((x, y) => band(Math.floor(y/4))+1);
  const m = buildAlignedPbrMaps(d, g, G);
  assert.equal(m.width, 128);
  assert.equal(m.height, 128);
  assert.deepEqual(orm(m, 34, 22, 128), [129, 0]);
  assert.deepEqual(orm(m, 66, 22, 128), [105, 209]);
  assert.deepEqual(orm(m, 34, 66, 128), [104, 224]);
  assert.deepEqual(orm(m, 66, 66, 128), [218, 0]);
  assert.deepEqual(orm(m, 66, 106, 128), [180, 0]);
  for (let p = 0; p < G.label.length; p++) if (G.label[p] === 3) assert.equal(m.ormRgb[3*p+2], 0);
  for (let y = 38; y <= 47; y++) assert.deepEqual(orm(m, 8, y, 128), y < 44 ? [132, 0] : [106, 224]);
  assert.equal(m.dilatedTexels, 0);
  assert.ok(m.mask.every(value => value === 1));
  const repeat = buildAlignedPbrMaps(d, g, G);
  for (const key of ['normalRgb', 'ormRgb', 'relief']) assert.deepEqual(m[key], repeat[key]);
});

test('钢的薄锈先失去金属度，黄褐锈变哑光，高曲率的完好漆脊保持绝缘', () => {
  const g = flat(32, (x, y) => y < 10 ? 0 : y < 21 ? 1 : 2);
  const color = fill(32, (x, y) => {
    if (y < 10) return x < 10 ? [142, 144, 146] : x < 21 ? [128, 116, 111] : [108, 92, 68];
    if (y < 21) return x < 16 ? [114, 110, 103] : [108, 92, 68];
    return [58, 92, 98];
  });
  const d = decomposeIntrinsicPbr(color, g, {
    parts: ['steel', 'painted-metal', 'painted-metal'], openness: channel(0.85), curvature: channel(0.85),
  });
  const m = buildAlignedPbrMaps(d, g, g);
  assert.deepEqual(orm(m, 4, 5, 32), [70, 238]);
  assert.deepEqual(orm(m, 15, 5, 32), [78, 5]);
  assert.deepEqual(orm(m, 26, 5, 32), [208, 0]);
  assert.deepEqual(orm(m, 8, 15, 32), [127, 0]);
  assert.deepEqual(orm(m, 24, 15, 32), [208, 0]);
  assert.deepEqual(orm(m, 16, 26, 32), [125, 0]);
  for (let p = 21*32; p < 32*32; p++) assert.equal(m.ormRgb[3*p+2], 0);
  assert.ok(d.edgeWear[26*32+16] > 0);
});

test('漆面细颗粒保留高度和法线细节，金属度保持为零', () => {
  const g = flat(32, () => 0, 0.001);
  const color = fill(32, (x, y) => {
    const grit = ((7*x+13*y)%5)*4-8;
    return [56+grit, 88+grit, 92+grit];
  });
  const d = decomposeIntrinsicPbr(color, g, { parts: ['painted-metal'], openness: channel(0.9), curvature: channel(0.32) });
  const m = buildAlignedPbrMaps(d, g, g, { strength: 1.15 });
  let maxMetal = 0, maxHeight = 0, maxTilt = 0;
  for (let y = 4; y < 28; y++) {
    for (let x = 4; x < 28; x++) {
      const p = y*32+x;
      maxMetal = Math.max(maxMetal, m.ormRgb[3*p+2]);
      maxHeight = Math.max(maxHeight, Math.abs(d.relief[p]-128));
      maxTilt = Math.max(maxTilt, Math.abs(m.normalRgb[3*p]-128), Math.abs(m.normalRgb[3*p+1]-128));
    }
  }
  assert.deepEqual([maxMetal, maxHeight, maxTilt], [0, 16, 18]);
});

test('缺少低分辨率样本时用部件先验，八圈补边保留原覆盖掩码', () => {
  const g = flat(32), G = up4((x, y) => x >= 120 ? 0 : y >= 112 ? 2 : 1);
  const d = decomposeIntrinsicPbr(fill(32, () => [176, 108, 62]), g, { parts: ['copper', 'rubber'] });
  assert.deepEqual(d.parts, ['copper', 'rubber']);
  const m = buildAlignedPbrMaps(d, g, G);
  function texel(x, y) {
    const p = y*128+x, i = 3*p;
    return [...m.normalRgb.subarray(i, i+3), ...m.ormRgb.subarray(i, i+3), m.relief[p], m.mask[p]];
  }
  assert.deepEqual(texel(40, 40), [128, 128, 255, 255, 105, 224, 133, 1]);
  assert.deepEqual(texel(40, 120), [128, 128, 255, 255, 189, 0, 128, 1]);
  for (const x of [124, 127]) {
    assert.deepEqual(texel(x, 40).slice(3, 6), [255, 108, 224]);
    assert.equal(m.mask[40*128+x], 0);
  }
  assert.equal(m.dilatedTexels, 1024);
  assert.equal(m.mask.reduce((a, b) => a+b, 0), 128*120);
});

test('分解可逐位复现，分解与打包保留颜色、几何和可选引导', () => {
  const { g, albedo, options } = paintedCopperRubber();
  const inputs = [albedo, g.pos, g.nrm, g.label, options.curvature, options.openness];
  const before = inputs.map(a => a.slice());
  const d = decomposeIntrinsicPbr(albedo, g, options);
  const repeat = decomposeIntrinsicPbr(albedo, g, options);
  buildAlignedPbrMaps(d, g, g);
  for (const key of ['roughness', 'metalness', 'relief', 'detailX', 'detailY', 'edgeWear']) {
    assert.ok(d[key] instanceof Float32Array);
    assert.deepEqual(new Uint8Array(d[key].buffer), new Uint8Array(repeat[key].buffer));
  }
  assert.deepEqual(inputs, before);
});

test('材质预设的顺序、分类、数值范围与冻结状态', () => {
  assert.deepEqual(Object.keys(MATERIAL_PRESETS), [
    'default', 'steel', 'iron', 'chrome', 'metal', 'copper', 'painted-metal', 'hard-surface',
    'ceramic', 'stone', 'wood', 'fabric', 'organic', 'rubber', 'plastic',
  ]);
  assert.ok(Object.isFrozen(MATERIAL_PRESETS));
  for (const P of Object.values(MATERIAL_PRESETS)) {
    assert.ok(Object.isFrozen(P));
    assert.ok(['metal', 'copper', 'coated', 'dielectric'].includes(P.class));
    for (const key of ['roughness', 'metalness', 'wearMetal', 'maxSlope']) assert.ok(P[key] >= 0 && P[key] <= 1);
    assert.ok(P.heightMetres > 0 && P.heightMetres <= 0.01);
  }
});

test('短法线视为空像素，非单位法线按方向分解并对齐', () => {
  const g = flat(32), color = fill(32, (x, y) => [x*y%256, 88, 92]);
  const scaled = { ...g, nrm: g.nrm.map(v => 3*v) };
  const expected = decomposeIntrinsicPbr(color, g);
  assert.deepEqual(expected.parts, ['default']);
  assert.deepEqual(decomposeIntrinsicPbr(color, scaled), expected);
  g.nrm[2] = 1e-7;
  g.label[0] = 42;
  const d = decomposeIntrinsicPbr(color, g);
  assert.deepEqual(d.parts, ['default']);
  assert.equal(d.relief[0], 128);
  for (const key of ['roughness', 'metalness', 'detailX', 'detailY', 'edgeWear']) assert.equal(d[key][0], 0);
  const G = up4(() => 1);
  G.nrm.fill(0);
  const m = buildAlignedPbrMaps(d, g, G);
  assert.ok(m.mask.every(v => v === 0));
  assert.equal(m.dilatedTexels, 0);
  assert.deepEqual([...m.normalRgb.subarray(0, 3)], flatNormal);
  assert.deepEqual([...m.ormRgb.subarray(0, 3)], [255, 204, 0]);
  assert.equal(m.relief[0], 128);
  assert.deepEqual(m.toksvig, { lifted: 0, meanDelta: 0, maxDelta: 0 });
  assert.equal(g.label[0], 42);
});

test('先检查引导、尺寸和通道，再检查强度、预设和部件范围', () => {
  const g = flat(32), G = up4((x, y) => x >= 120 ? 0 : y >= 112 ? 2 : 1);
  const color = fill(32, () => [176, 108, 62]);
  const d = decomposeIntrinsicPbr(color, g, { parts: ['copper', 'rubber'] });
  const decompose = opts => decomposeIntrinsicPbr(color, g, opts);
  const reject = (fn, message) => assert.throws(fn, { name: 'RangeError', message });
  reject(() => decompose({ parts: ['gold'] }), '未知的材质预设：gold');
  reject(() => decompose({ parts: 'copper' }), 'parts 必须是数组');
  reject(() => decompose({ parts: ['toString'] }), '未知的材质预设：toString');
  reject(() => decomposeIntrinsicPbr(new Uint8Array(5), g), 'albedo 需要每像素三字节的 Uint8Array');
  reject(() => decomposeIntrinsicPbr(color, { ...g, width: 0 }), 'guide 的宽高需要 1 到 8192 的整数');
  reject(() => decomposeIntrinsicPbr(color, { ...g, label: g.nrm }), 'guide 的数组类型或长度不符');
  // 用单行与单列分别覆盖 width > 2048 和 height > 2048 两条分支，避免 2049×2049 在退出前一次性申请 ~130 MiB 外部内存。
  reject(() => decomposeIntrinsicPbr(new Uint8Array(3*2049), empty(2049, 1)), '分解的宽高不能超过 2048');
  reject(() => decomposeIntrinsicPbr(new Uint8Array(3*2049), empty(1, 2049)), '分解的宽高不能超过 2048');
  reject(() => decompose({ wear: 2 }), 'wear 需要 0 到 1');
  reject(() => decompose({ roughnessGain: NaN }), 'roughnessGain 需要 0 到 4');
  reject(() => decompose({ curvature: new Float32Array(3) }), 'curvature 需要每像素一个数的 Float32Array');
  reject(() => decompose({ openness: null }), 'openness 需要每像素一个数的 Float32Array');
  reject(() => applyToksvigRoughness(color, color, g, { strength: 5 }), 'strength 需要 0 到 4');
  reject(() => applyToksvigRoughness(color, g.pos, g), 'normalRgb 与 ormRgb 需要每像素三字节的 Uint8Array');
  reject(() => buildAlignedPbrMaps({ ...d, parts: ['copper'] }, g, G), '引导里的部件号超出 parts');
  reject(() => buildAlignedPbrMaps(d, g, G, { toksvig: -1 }), 'toksvig 需要 0 到 4');
  reject(() => buildAlignedPbrMaps(d, flat(16), G), '分解结果与低分辨率引导尺寸不符');
  reject(() => buildAlignedPbrMaps({ ...d, detailY: null }, g, G), '分解结果的 detailY 长度不符');
  reject(() => buildAlignedPbrMaps({ ...d, parts: null }, g, G), 'parts 必须是数组');
});
