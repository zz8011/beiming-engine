// 北冥 · 卡通闭包与写实闭包同框（场景包的 closure: "toon"，契约 3.5、3.6、5.14）：渲 scenepack.mjs 的 toonPack（卡通球、写实的地面、
// 镜子与挡板，一盏平行光当主光），照 toon.mjs（engine/shade/toon.js 的分档与边缘光的 JS 一份）逐像素对拍。
//   · 直接看到的卡通球：像素中心与上下左右四个邻像素落在同一档（亮面、一档、二档、边缘光、被挡板投影）的，颜色等于 toon.mjs 的期望；
//     落在羽化里的照式子取像素中心的值，差在二阶小量里。法线取内核自己的法线层，主光被挡没挡照几何自己求
//   · 写实的镜子里看到的卡通球是外观脸（不是代理脸被照亮的样子）：镜面反射出来的颜色等于球上那一点的期望
//   · 卡通球（代理脸）给写实的地面投影；indirectGain 大于 0 时卡通的暗面收到地面反射过来的光，拆漫反射、高光两层（--signals）时归漫反射
//   · 半透明的挡板挡住主光时，可见性是阴影射线透过的份额（0.5），颜色仍逐像素等于 toon.mjs 的期望
//   · 接间接光的射线在真的散射之前，穿过透明的顶棚看到的天空、穿过发光体积收到的自发光都不算
//   · 描边的输入（编号、深度、法线三层）与把球换成写实材质时逐位相同：卡通只改颜色
//   · 同机同种子渲两遍，颜色层逐位相同（indirectGain 为 0 与大于 0 各一种）
// 要渲染程序与显卡：BEIMING_CHASSIS_E2E=1 时现编、渲不出来算失败；否则只用编好的那份，没有或渲不出来就跳过。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { PRESETS } from './build.mjs';
import { renderer } from './glow.mjs';
import { TOON, toonPack, writePack } from './scenepack.mjs';
import { toonFace } from './toon.mjs';

const E2E = process.env.BEIMING_CHASSIS_E2E === '1';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-toon-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const [W, H] = [200, 150];
const BALL = 1, FLOOR = 2, MIRROR = 3;

let dirs = 0;
/** 渲一帧、出层，返回颜色（RGBA）、编号、深度、法线四层与颜色层的原字节；args 追加给 render-pack；渲不出来：E2E 时失败，否则跳过并返回 null */
function render(t, bin, spec, { spp = 16, seed = 1, args = [] } = {}) {
  const pack = path.join(TMP, `p${dirs++}`);
  const out = path.join(TMP, `r${dirs++}`);
  writePack(pack, spec);
  const env = { ...process.env, THREERT_SEED: String(seed) };
  delete env.THREERT_MERGED;
  delete env.THREERT_HWRT;
  const r = spawnSync(bin, ['render-pack', pack, '--frame', '0', '-o', path.join(out, 'out.png'), '--spp', String(spp), '--width', String(W), '--height', String(H), '--no-denoise', '--passes', out, '--presets', PRESETS, ...args], { encoding: 'utf8', env, maxBuffer: 1 << 26 });
  if (r.status !== 0) {
    if (!E2E) { t.skip(`渲不出来（多半是没有显卡）：${r.stderr.trim().split('\n').at(-1)}`); return null; }
    assert.fail(r.stderr);
  }
  const bytes = f => fs.readFileSync(path.join(out, f));
  const f32 = b => new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  const [colorBytes, id, depth, normalBytes] = ['color.f32', 'objectId.u32', 'depth.f32', 'normal.f32'].map(bytes);
  return { colorBytes, color: f32(colorBytes), id, ids: new Uint32Array(id.buffer, id.byteOffset, id.byteLength / 4), depth, depths: f32(depth), normalBytes, normal: f32(normalBytes) };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => a.map((x, i) => x - b[i]);
const add = (a, b, s = 1) => a.map((x, i) => x + b[i] * s);
const norm = a => a.map(x => x / Math.hypot(...a));
const L = TOON.sun;

/** 像素中心那条相机射线的方向（相机不转：相机空间就是世界空间；式子同内核的辅助样本） */
function ray(x, y) {
  const t = Math.tan(Math.fround(TOON.fovY) / 2);
  return norm([((x + 0.5) / W * 2 - 1) * t * (W / H), (1 - (y + 0.5) / H * 2) * t, -1]);
}
/** 射线打球：最近的正交点的距离，打不到 null */
function hitSphere(o, d) {
  const oc = sub(o, TOON.sphere.c), b = dot(oc, d), c = dot(oc, oc) - TOON.sphere.r ** 2, disc = b * b - c;
  if (disc < 0) return null;
  const s = -b - Math.sqrt(disc);
  return s > 1e-4 ? s : null;
}
/** 射线打水平的挡板（y = 挡板高度，边长 2·half） */
function hitsPlate(o, d) {
  const { c, half } = TOON.plate;
  if (Math.abs(d[1]) < 1e-9) return false;
  const s = (c[1] - o[1]) / d[1];
  if (s <= 1e-4) return false;
  const p = add(o, d, s);
  return Math.abs(p[0] - c[0]) < half && Math.abs(p[2] - c[2]) < half;
}
/** 球面上一点的期望：主光被球自己挡住时 att = 0，被挡板挡住时 att 是挡板透过的份额 plateTr */
function ballExpect(params, P, N, V, plateTr = 0) {
  const Ng = norm(sub(P, TOON.sphere.c));
  const att = dot(Ng, L) <= 0 ? 0 : hitsPlate(P, L) ? plateTr : 1;
  return { ...toonFace(params, N, V, L, att), att };
}
/** 落在哪一档：m1、m2、ap 都不在羽化里（m1 是 0、1 或被投影压出来的 castShade）时返回「m1/m2/ap/att」，否则 null */
const band = (params, e) => [e.m1 === 0 || e.m1 === 1 || e.m1 === params.castShade * (1 - e.att), e.m2 === 0 || e.m2 === 1, e.ap === 0 || e.ap === 1].every(Boolean) ? `${e.m1}/${e.m2}/${e.ap}/${e.att}` : null;
/** 每个量走的是哪一段：0、1 是夹住的两头，r 是羽化里的那一段直线，c 是 m1 被投影压出来的 castShade（取大的那一边） */
const regime = (params, e) => {
  const end = v => (v === 0 ? '0' : v === 1 ? '1' : 'r');
  return `${e.m1Ramp >= params.castShade * (1 - e.att) ? end(e.m1Ramp) : 'c'}/${end(e.m2)}/${end(e.ap)}/${e.att}`;
};
const AROUND = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
const near = (a, b, tol) => a.every((x, i) => Math.abs(x - b[i]) <= tol);
const px = (r, x, y) => [0, 1, 2].map(c => r.color[(y * W + x) * 4 + c]);
const inner = (r, x, y, id) => x > 0 && y > 0 && x < W - 1 && y < H - 1 && [[0, 0], ...AROUND].every(([i, j]) => r.ids[(y + j) * W + x + i] === id);

/**
 * 直接看到的卡通球逐像素对拍（挡板透过 plateTr）：像素中心与周围八个像素落在同一档的，颜色等于 toon.mjs 的期望；落在羽化里、
 * 一个像素里各样本走同一段直线的，照式子取像素中心的值。返回各档（键：m1/m2/ap/att）的像素数、羽化里的像素数与对不上的像素
 */
function directBands(a, params, plateTr) {
  const seen = {};
  let ramps = 0;
  const bad = [];
  const directExpect = (x, y) => {
    const d = ray(x, y), p = y * W + x;
    const P = add(TOON.camera, d, a.depths[p] / -d[2]);
    const N = [0, 1, 2].map(c => a.normal[p * 3 + c]);
    return ballExpect(params, P, N, d.map(v => -v), plateTr);
  };
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (!inner(a, x, y, BALL)) continue;
      const e = directExpect(x, y);
      const k = band(params, e);
      const same = AROUND.map(([i, j]) => directExpect(x + i, y + j));
      if (k && same.every(o => band(params, o) === k)) {
        seen[k] = (seen[k] ?? 0) + 1;
        if (!near(px(a, x, y), e.color, 2e-5)) bad.push(`(${x}, ${y}) 档 ${k}：${px(a, x, y).map(v => v.toFixed(5))} 应为 ${e.color.map(v => v.toFixed(5))}`);
      } else if (e.ap === 0 && regime(params, e).includes('r') && same.every(o => regime(params, o) === regime(params, e))) {
        // 一个像素里各个样本走同一段直线：像素的平均就是中心的值，差在二阶小量里
        ramps++;
        if (!near(px(a, x, y), e.color, 4e-3)) bad.push(`(${x}, ${y}) 羽化里：${px(a, x, y).map(v => v.toFixed(4))} 应为 ${e.color.map(v => v.toFixed(4))}`);
      }
    }
  }
  return { seen, ramps, bad };
}

test('卡通的外观脸照 toon.js 分档：亮面、两档暗面、边缘光、挡板投下的影子逐像素等于期望；写实的镜子里看到的是外观脸；代理脸给地面投影；描边的三层与写实材质相同；同种子两遍逐位相同', (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const spec = toonPack();
  const params = spec.manifest.materials[0].params;
  const a = render(t, bin, spec);
  if (!a) return;
  const b = render(t, bin, spec);
  assert.ok(a.colorBytes.equals(b.colorBytes), '同机同种子两遍颜色层逐位相同');

  // 1. 直接看到的卡通球
  const { seen, ramps, bad } = directBands(a, params, 0);
  t.diagnostic(`直接看到的卡通球：${JSON.stringify(seen)}，羽化里 ${ramps} 个`);
  assert.deepEqual(bad.slice(0, 12), [], `${bad.length} 个像素与 toon.js 的期望不同`);
  // 每一档都出现过（键：m1/m2/ap/att）：亮面、一档、二档、边缘光、挡板的影子落在亮面上由 castShade 压出来的半档
  const count = f => Object.entries(seen).filter(([k]) => f(k.split('/').map(Number))).reduce((n, [, v]) => n + v, 0);
  for (const [name, f] of [['亮面', ([m1, m2, ap, att]) => m1 === 0 && m2 === 0 && ap === 0 && att === 1], ['一档暗面', ([m1, m2, ap]) => m1 === 1 && m2 === 0 && ap === 0],
    ['二档暗面', ([m1, m2, ap]) => m1 === 1 && m2 === 1 && ap === 0], ['边缘光', ([, , ap]) => ap === 1], ['挡板的影子', ([m1, , ap, att]) => att === 0 && m1 === params.castShade && ap === 0]]) {
    assert.ok(count(f) >= 20, `${name}只有 ${count(f)} 个像素`);
  }
  assert.ok(ramps >= 20, `羽化里只有 ${ramps} 个像素`);

  // 2. 写实的镜子里的卡通球：反射出来的颜色就是外观脸（镜子是 F0 为 1 的白金属，反射率 1）
  let mirrored = 0;
  const badM = [];
  const mirrorN = [Math.sin(TOON.mirror.angle), 0, Math.cos(TOON.mirror.angle)];
  const mirrorExpect = (x, y) => {
    const d = ray(x, y), p = y * W + x;
    const M = add(TOON.camera, d, a.depths[p] / -d[2]);
    const r = add(d, mirrorN, -2 * dot(d, mirrorN));
    const s = hitSphere(M, r);
    if (s === null || hitsPlate(M, r)) return null;
    const S = add(M, r, s);
    return ballExpect(params, S, norm(sub(S, TOON.sphere.c)), r.map(v => -v));
  };
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (!inner(a, x, y, MIRROR)) continue;
      const e = mirrorExpect(x, y);
      if (!e || !band(params, e)) continue;
      const same = AROUND.map(([i, j]) => mirrorExpect(x + i, y + j));
      if (!same.every(o => o && band(params, o) === band(params, e))) continue;
      mirrored++;
      if (!near(px(a, x, y), e.color, 2e-3)) badM.push(`(${x}, ${y})：${px(a, x, y).map(v => v.toFixed(4))} 应为 ${e.color.map(v => v.toFixed(4))}`);
    }
  }
  t.diagnostic(`镜子里的卡通球：${mirrored} 个像素`);
  assert.ok(mirrored >= 30, `镜子里只认出 ${mirrored} 个像素`);
  assert.deepEqual(badM.slice(0, 12), [], `镜子里有 ${badM.length} 个像素不是外观脸`);

  // 3. 代理脸给写实的地面投影：地面上主光被球挡住的地方（离影子边至少 5 cm）比照得到的地方暗得多
  const lit = [], shade = [];
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (!inner(a, x, y, FLOOR)) continue;
      const d = ray(x, y);
      const P = add(TOON.camera, d, a.depths[y * W + x] / -d[2]);
      if (hitsPlate(P, L)) continue;
      const oc = sub(TOON.sphere.c, P), miss = Math.hypot(...sub(oc, L.map(v => v * dot(oc, L))));
      const v = px(a, x, y).reduce((s, c) => s + c, 0) / 3;
      if (miss < TOON.sphere.r - 0.05) shade.push(v);
      else if (miss > TOON.sphere.r + 0.05) lit.push(v);
    }
  }
  const mean = xs => xs.reduce((s, v) => s + v, 0) / xs.length;
  t.diagnostic(`地面：照到 ${lit.length} 个像素均值 ${mean(lit).toFixed(4)}，被卡通球挡住 ${shade.length} 个均值 ${mean(shade).toFixed(4)}`);
  assert.ok(shade.length >= 30 && lit.length >= 30);
  assert.ok(mean(shade) < 0.25 * mean(lit), '卡通球（代理脸）挡住主光，地面上有它的影子');

  // 4. 描边的输入（编号、深度、法线）与把球换成写实材质时逐位相同
  const s = render(t, bin, toonPack({ surface: true }));
  assert.ok(a.id.equals(s.id) && a.depth.equals(s.depth) && a.normalBytes.equals(s.normalBytes), '卡通只改颜色，不改编号、深度、法线三层');
});

test('卡通的间接光延续（indirectGain > 0）：同种子两遍逐位相同、换种子不同；暗面收到写实地面反射过来的光，亮面的分档颜色不变', (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const g = render(t, bin, toonPack({ toon: { indirectGain: 0.3 } }), { spp: 8, seed: 7 });
  if (!g) return;
  const again = render(t, bin, toonPack({ toon: { indirectGain: 0.3 } }), { spp: 8, seed: 7 });
  assert.ok(g.colorBytes.equals(again.colorBytes), '同机同种子两遍颜色层逐位相同');
  const signals = path.join(TMP, 'signals');
  const other = render(t, bin, toonPack({ toon: { indirectGain: 0.3 } }), { spp: 8, seed: 8, args: ['--signals', signals] });
  assert.ok(!g.colorBytes.equals(other.colorBytes), '换种子：间接光的样本不同');
  // 拆成漫反射、高光两层（--signals）：外观脸接到的间接光照漫反射采样，归漫反射层；球内部的高光层是 0
  const raw = name => { const b = fs.readFileSync(`${signals}-${name}.raw`); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
  const [dif, spec] = [raw('diffuse'), raw('specular')];
  let [specMax, difBelow, nb] = [0, 0, 0];
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      if (!inner(other, x, y, BALL)) continue;
      const p = y * W + x;
      specMax = Math.max(specMax, spec[p * 3], spec[p * 3 + 1], spec[p * 3 + 2]);
      if (other.normal[p * 3 + 1] <= -0.5) { difBelow += (dif[p * 3] + dif[p * 3 + 1] + dif[p * 3 + 2]) / 3; nb++; }
    }
  }
  t.diagnostic(`--signals：球内部高光层最大 ${specMax}，下半 ${nb} 个像素漫反射层平均 ${(difBelow / nb).toFixed(4)}`);
  assert.ok(specMax <= 1e-6, `外观脸接到的间接光进了高光层：最大 ${specMax}`);
  assert.ok(nb >= 50 && difBelow / nb > 0.02, '外观脸接到的间接光在漫反射层里');
  const z = render(t, bin, toonPack(), { spp: 8, seed: 7 });
  // 球的下半（朝着被照亮的地面）：多出来的是地面反射过来的光乘代理反照率与 indirectGain
  let [below, n] = [0, 0];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const p = y * W + x;
      if (g.ids[p] !== BALL || z.ids[p] !== BALL || g.normal[p * 3 + 1] > -0.5) continue;
      below += [0, 1, 2].reduce((s, c) => s + g.color[p * 4 + c] - z.color[p * 4 + c], 0) / 3;
      n++;
    }
  }
  t.diagnostic(`球的下半 ${n} 个像素，indirectGain 0.3 比 0 平均亮 ${(below / n).toFixed(4)}`);
  assert.ok(n >= 50 && below / n > 0.02, '卡通的暗面收到写实地面反射过来的光');
});

test('半透明的挡板挡住主光：卡通球被挡的那一处，可见性是阴影射线透过的份额（0.5），颜色逐像素等于 toon.mjs 的期望', (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const spec = toonPack({ plate: 'transparent' });
  const params = spec.manifest.materials[0].params;
  const a = render(t, bin, spec);
  if (!a) return;
  const { seen, bad } = directBands(a, params, TOON.plate.color[0]);
  const half = Object.entries(seen).filter(([k]) => k.endsWith('/0.5')).reduce((n, [, v]) => n + v, 0);
  t.diagnostic(`半透明挡板的影子：${half} 个像素（各档 ${JSON.stringify(seen)}）`);
  assert.deepEqual(bad.slice(0, 12), [], `${bad.length} 个像素与 toon.js 的期望不同`);
  assert.ok(half >= 20, `半透明挡板的影子只有 ${half} 个像素`);
});

test('卡通接间接光的射线在真的散射之前：穿过透明的顶棚看到的天空、穿过发光体积收到的自发光都不算', (t) => {
  const bin = renderer(t);
  if (!bin) return;
  // 天空很亮；above 时球的上方有只发光的体积盒，再上面是全透明的顶棚。两者都不挡光、不散射，接间接光收到的应与没有它们时一样
  const open = { toon: { indirectGain: 0.3 }, plate: null, world: [1, 1, 1] };
  const c = render(t, bin, toonPack({ ...open, above: true }), { spp: 16, seed: 5 });
  if (!c) return;
  const d = render(t, bin, toonPack(open), { spp: 16, seed: 5 });
  // 球的上半（法线朝上）：接间接光的射线大多朝上，先进发光体积、再穿过顶棚、最后到天空。算了的话平均要亮 0.1 以上
  let [diff, n] = [0, 0];
  for (let p = 0; p < W * H; p++) {
    if (c.ids[p] !== BALL || d.ids[p] !== BALL || c.normal[p * 3 + 1] < 0.5) continue;
    diff += [0, 1, 2].reduce((s, k) => s + c.color[p * 4 + k] - d.color[p * 4 + k], 0) / 3;
    n++;
  }
  t.diagnostic(`球的上半 ${n} 个像素，有发光体积与透明顶棚时平均差 ${(diff / n).toFixed(4)}`);
  assert.ok(n >= 300, `球的上半只有 ${n} 个像素`);
  assert.ok(Math.abs(diff / n) < 0.03, `接间接光的射线收了直接看到的天空或体积的自发光：平均差 ${(diff / n).toFixed(4)}`);
});
