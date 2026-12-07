// 运动模糊和解析值对拍（不靠参考渲染器）：scenepack.mjs 的 glowPack 写黑底上一根自发光的细条，两帧，物体或相机匀速运动。
// 快门窗口从帧起点打开（时间键契约 5.5）：角度 A 的快门开着 A / 360 帧，窗口里的状态是第 F、F + 1 两行之间的插值。
// 匀速运动下，带快门的像是不带快门的像（第 F 帧起点那一刻）沿运动方向抹开一段：亮度的总量不变，重心顺着运动方向挪半段，
// 沿运动方向的方差多出 段长² / 12（均匀分布的方差）。所以每种情形渲两遍（带快门、不带），量重心之差与方差之差：
//   平移的细条：段长 = 速度 × 快门时长（像素），重心挪 +段长 / 2；
//   旋转的辐条：绕画面中心量角度，段长 = 角速度 × 快门时长（弧度），重心挪 +段长 / 2，到中心的平均距离不变
//             （矩阵逐项线性插值会走弦、把辐条拉向中心，是这一项的负对照）；
//   移动的相机：像往反方向挪。
// 读数的均值要在 3 个标准误以内对上解析值，标准误不超过解析值的 1%。每种情形渲 PHASE.length 遍，每遍换种子、把细条挪一个不到
// 一像素的位置（glow.mjs 的 PHASE，像素格的那一项差进散布）。
// 负对照：快门以帧为中心打开（Blender 的默认）时重心不挪，必须对不上。
// 快门位置（时间键契约 5.5）：以帧起点为中心（--shutter-position center）的窗口是 [F − 段长/2, F + 段长/2)，重心不挪；在帧起点关上（end）
// 的窗口是 [F − 段长, F)，重心逆着运动方向挪半段；渲三帧的包的第 1 帧，窗口前半段取第 0、1 两行插值。负对照：读数当从帧起点打开的看
// 必须对不上。
// 另查：和景深同时开时两样的方差相加；同一个种子两遍逐字节相同、换种子不同；快门角 0 与不给快门逐字节相同；不动的场景开着快门与不开逐字节相同；
// 最后一帧开快门（没有下一行可插值）、第 0 帧以帧起点为中心或在帧起点关上的快门（没有上一行）报 usage.bad-argument，在帧起点关上的快门渲得了最后一帧；
// 子帧采样数取值。场景包带快门里的子帧行（场景包契约 3.8）时，窗口照它们插值：前半个快门走完、后半个停住的细条，重心与方差照解析值。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { PRESETS } from './build.mjs';
import { PHASE, meanSe, moments, pixelsPerMeter, render, renderer } from './glow.mjs';
import { GLOW, IDENTITY, glowPack, translate, withShutter, writePack } from './scenepack.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-shutter-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const [W, H, SPP] = [320, 180, 256];
const Z = 3;
const PPM = pixelsPerMeter(Z, H);
/** 绕 z 轴转 a 弧度（从相机看是逆时针），再平移 */
const rotZ = (a, x, y, z) => [Math.cos(a), Math.sin(a), 0, 0, -Math.sin(a), Math.cos(a), 0, 0, 0, 0, 1, 0, x, y, z, 1];
const shutter = (deg, ...more) => ['--shutter-angle', String(deg), ...more];

let n = 0;
const scratch = () => path.join(TMP, `d${n++}`);
/** spec.sub：快门里的子帧行（{ offsets, object(k, o), camera(k, o) }，见 scenepack.mjs 的 withShutter） */
function pack(spec) {
  const dir = scratch(), p = glowPack({ count: 2, ...spec });
  writePack(dir, spec.sub ? withShutter(p, spec.sub.offsets, spec.sub.object, spec.sub.camera) : p);
  return dir;
}

/** 一种情形的读数：每个相位渲不带快门与带快门的两遍，measure 从两遍的画面算出要比的几个数；返回每个数的均值与标准误 */
function readings(t, bin, specAt, deg, measure, opts = {}) {
  const rows = [];
  for (const [seed, phase] of PHASE.entries()) {
    const dir = pack(specAt(phase));
    const got = [[], shutter(deg, ...(opts.more ?? []))].map((args) => render(t, bin, dir, scratch(), { width: W, height: H, spp: SPP, seed, args, ...opts }));
    if (got.includes(null)) return null;
    if (opts.sw) assert.equal(got[1].stats.hwrt, false, '要的是软件求交');
    rows.push(measure(got[0].r, got[1].r));
  }
  return Object.fromEntries(Object.keys(rows[0]).map((k) => [k, meanSe(rows.map((r) => r[k]))]));
}

function near(t, name, got, want, unit) {
  t.diagnostic(`${name}：期望 ${want.toFixed(4)}，实际 ${got.mean.toFixed(4)} ± ${got.se.toFixed(4)} ${unit}`);
  assert.ok(Math.abs(got.mean - want) <= 3 * got.se, `${name} ${got.mean} ± ${got.se}，解析值 ${want}`);
}

/** 沿 x 的段长（像素）与重心的位移，另带 y 方向与总量（都不该变） */
const alongX = (still, blurred) => {
  const [s, b] = [moments(still, W, H), moments(blurred, W, H)];
  return { length: Math.sqrt(12 * Math.max(b.vx - s.vx, 0)), shift: b.mx - s.mx, dy: b.my - s.my, dvy: b.vy - s.vy, flux: b.sum / s.sum };
};

function checkAlongX(t, got, length, direction) {
  assert.ok(got.length.se <= 0.01 * length, `读数太吵，判不了：标准误 ${got.length.se}`);
  near(t, '模糊带的长度', got.length, length, '像素');
  near(t, '重心的位移', got.shift, direction * length / 2, '像素');
  near(t, '亮度总量之比', got.flux, 1, '');
  assert.ok(Math.abs(got.dy.mean) <= 3 * got.dy.se + 1e-6 && Math.abs(got.dvy.mean) <= 3 * got.dvy.se + 1e-6, `垂直于运动的方向也变了：重心 ${got.dy.mean}，方差 ${got.dvy.mean}`);
  // 负对照：快门以帧为中心打开时重心不挪
  assert.ok(Math.abs(got.shift.mean) > 10 * got.shift.se, '负对照（快门以帧为中心）居然也对得上');
}

const SPEED = 0.25; // 米每帧
for (const sw of [false, true]) {
  for (const deg of [180, 360]) {
    test(`运动模糊：匀速平移的细条，快门 ${deg} 度（${sw ? '软件求交' : '默认求交'}）：模糊带长 = 速度 × 快门时长，从帧起点那一刻的位置顺着运动方向抹开`, { timeout: 900_000 }, (t) => {
      const bin = renderer(t);
      if (!bin) return;
      const got = readings(t, bin, ([px]) => ({ rect: [-0.01, -0.3, 0.01, 0.3], object: (k) => translate(-0.4 + px / PPM + SPEED * k, 0, -Z), camera: () => IDENTITY }), deg, alongX, { sw });
      if (got) checkAlongX(t, got, SPEED * (deg / 360) * PPM, +1);
    });
  }
}

// 同一条细条，这回实例矩阵不动、网格逐帧变形（变形表，场景包契约 5.13：第 k 帧四个顶点平移 SPEED·k）：快门里顶点照相邻两帧线性插值，
// 读数和刚体平移的一样
for (const sw of [false, true]) {
  test(`运动模糊：网格逐帧变形的细条（顶点每帧平移，实例矩阵不动），快门 180 度（${sw ? '软件求交' : '默认求交'}）：模糊带长 = 顶点速度 × 快门时长，顺着运动方向抹开`, { timeout: 900_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const got = readings(t, bin, ([px]) => ({ rect: [-0.01, -0.3, 0.01, 0.3], object: () => translate(-0.4 + px / PPM, 0, -Z), deform: (k) => translate(SPEED * k, 0, 0), camera: () => IDENTITY }), 180, alongX, { sw });
    if (got) checkAlongX(t, got, SPEED * 0.5 * PPM, +1);
  });
}

// 快门里的子帧行（场景包契约 3.8 `frames.shutter`）：细条在第 0 帧起点到 +0.25 帧之间走完一整段 D、之后停住（子帧行在 +0.25 帧，
// 第 1 行也停在 D）。从帧起点打开的 180 度窗口里一半时间均匀铺在 [0, D]、一半时间停在 D：重心挪 3D/4，方差多出 5D²/48。
// 负对照：只照两个整帧行插值是匀速走半段，重心挪 D/4
test('运动模糊：快门里的子帧行，细条在快门前一半走完一段、后一半停住，快门 180 度：重心挪 3/4 段、方差多 5/48 段²（只照整帧行插值的负对照不过）', { timeout: 900_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const D = SPEED / 2, at = (px, x) => translate(-0.4 + px / PPM + x, 0, -Z);
  const got = readings(t, bin, ([px]) => ({
    rect: [-0.01, -0.3, 0.01, 0.3], object: (k) => at(px, D * k), camera: () => IDENTITY,
    sub: { offsets: [0.25], object: () => at(px, D), camera: () => [...IDENTITY, GLOW.fovY] },
  }), 180, alongX);
  if (!got) return;
  const [shift, spread] = [0.75 * D * PPM, Math.sqrt(12 * 5 / 48) * D * PPM];
  assert.ok(got.length.se <= 0.01 * spread && got.shift.se <= 0.01 * shift, `读数太吵，判不了：标准误 ${got.length.se}、${got.shift.se}`);
  near(t, '方差之差（折成均匀分布的段长）', got.length, spread, '像素');
  near(t, '重心的位移', got.shift, shift, '像素');
  near(t, '亮度总量之比', got.flux, 1, '');
  assert.ok(Math.abs(got.shift.mean - D * PPM / 4) > 10 * got.shift.se, '负对照（只照整帧行插值）居然也对得上');
});

for (const [position, along] of [['center', 0], ['end', -1]]) {
  test(`运动模糊：快门位置 ${position}，匀速平移的细条，快门 180 度：模糊带长不变，重心${along ? '逆着运动方向挪半段' : '不挪'}（从帧起点打开的负对照不过）`, { timeout: 900_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const got = readings(t, bin, ([px]) => ({ count: 3, rect: [-0.01, -0.3, 0.01, 0.3], object: (k) => translate(-0.65 + px / PPM + SPEED * k, 0, -Z), camera: () => IDENTITY }), 180, alongX, { frame: 1, more: ['--shutter-position', position] });
    if (!got) return;
    const length = SPEED * 0.5 * PPM;
    assert.ok(got.length.se <= 0.01 * length, `读数太吵，判不了：标准误 ${got.length.se}`);
    near(t, '模糊带的长度', got.length, length, '像素');
    near(t, '重心的位移', got.shift, along * length / 2, '像素');
    near(t, '亮度总量之比', got.flux, 1, '');
    // 负对照：当成从帧起点打开的，重心该挪 +段长/2
    assert.ok(Math.abs(got.shift.mean - length / 2) > 10 * got.shift.se, '负对照（快门从帧起点打开）居然也对得上');
  });
}

test('运动模糊：移动的相机，快门 180 度：不动的细条往相机运动的反方向抹开', { timeout: 900_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const got = readings(t, bin, ([px]) => ({ rect: [-0.01, -0.3, 0.01, 0.3], object: () => translate(0.2 + px / PPM, 0, -Z), camera: (k) => translate(SPEED * k, 0, 0) }), 180, alongX);
  if (got) checkAlongX(t, got, SPEED * 0.5 * PPM, -1);
});

const [OMEGA, DEG] = [2, 120]; // 弧度每帧；快门角
test(`运动模糊：匀速旋转的辐条，每帧转 ${OMEGA} 弧度、快门 ${DEG} 度：覆盖角 = 角速度 × 快门时长，沿圆弧转（不走弦）`, { timeout: 900_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  // 绕画面中心量：每个像素的角度（逆时针为正）与到中心的距离，按亮度加权
  const polar = (r) => {
    let [sum, sa, saa, sr] = [0, 0, 0, 0];
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const v = r[j * W + i];
        if (v === 0) continue;
        const [x, y] = [i + 0.5 - W / 2, H / 2 - (j + 0.5)];
        const a = Math.atan2(y, x);
        sum += v; sa += v * a; saa += v * a * a; sr += v * Math.hypot(x, y);
      }
    }
    return { sum, mean: sa / sum, variance: saa / sum - (sa / sum) ** 2, radius: sr / sum };
  };
  // 辐条从 0.3 弧度附近起转（每个相位错开一点），扫过的角度不碰 ±π 的接缝
  const got = readings(t, bin, ([px]) => ({ rect: [0.2, -0.008, 0.6, 0.008], object: (f) => rotZ(0.3 + 0.37 * px + OMEGA * f, 0, 0, -Z), camera: () => IDENTITY }), DEG, (still, blurred) => {
    const [s, b] = [polar(still), polar(blurred)];
    return { sweep: Math.sqrt(12 * Math.max(b.variance - s.variance, 0)), shift: b.mean - s.mean, radius: b.radius / s.radius, flux: b.sum / s.sum };
  });
  if (!got) return;
  const sweep = OMEGA * (DEG / 360);
  assert.ok(got.sweep.se <= 0.01 * sweep, `读数太吵，判不了：标准误 ${got.sweep.se}`);
  near(t, '覆盖角', got.sweep, sweep, '弧度');
  near(t, '角度重心的位移', got.shift, sweep / 2, '弧度');
  near(t, '亮度总量之比', got.flux, 1, '');
  // 沿圆弧转，到中心的平均距离不变。负对照：矩阵逐项线性插值走弦，时刻 u（帧）处半径缩成 |1 − u + u·e^(iω)|，在快门窗口里平均
  const chord = Array.from({ length: 1000 }, (_, i) => { const u = ((i + 0.5) / 1000) * (DEG / 360); return Math.hypot(1 - u + u * Math.cos(OMEGA), u * Math.sin(OMEGA)); }).reduce((a, b) => a + b) / 1000;
  t.diagnostic(`到中心的平均距离之比：期望 1，实际 ${got.radius.mean.toFixed(5)} ± ${got.radius.se.toFixed(5)}（走弦的负对照是 ${chord.toFixed(4)}）`);
  assert.ok(Math.abs(got.radius.mean - 1) <= 3 * got.radius.se + 1e-3, `辐条到中心的平均距离变了：${got.radius.mean} ± ${got.radius.se}`);
  assert.ok(Math.abs(got.radius.mean - chord) > 0.05, '负对照（矩阵逐项线性插值，走弦）居然也对得上');
});

test('运动模糊与景深同时开：沿运动方向的方差是两样之和，垂直方向只有弥散圆的', { timeout: 900_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const lens = { sensorHeight: 0.1, fstop: 1.4, focusDist: 1.5 };
  const spec = { rect: [-0.01, -0.01, 0.01, 0.01], object: (k) => translate(-0.2 + SPEED * k, 0, -Z), camera: () => IDENTITY };
  const [plain, both] = [[pack(spec), []], [pack({ ...spec, dof: lens }), shutter(180)]].map(([dir, args]) => render(t, bin, dir, scratch(), { width: W, height: H, spp: 1024, args }));
  if (!plain || !both) return;
  const [p, b] = [plain, both].map((g) => moments(g.r, W, H));
  const tan = Math.tan(Math.fround(GLOW.fovY) / 2);
  const circle = (lens.sensorHeight / (2 * tan) / Math.fround(lens.fstop)) * Math.abs(1 / Z - 1 / lens.focusDist) * (H / (2 * tan));
  const length = SPEED * 0.5 * PPM;
  const [wantX, wantY] = [circle ** 2 / 16 + length ** 2 / 12, circle ** 2 / 16];
  t.diagnostic(`方差之差（像素²）：沿运动方向期望 ${wantX.toFixed(3)}、实际 ${(b.vx - p.vx).toFixed(3)}；垂直方向期望 ${wantY.toFixed(3)}、实际 ${(b.vy - p.vy).toFixed(3)}`);
  // 只渲一遍、不挪相位，像素格的那一项差没有平均掉：放到 5%
  assert.ok(Math.abs((b.vx - p.vx) / wantX - 1) < 0.05 && Math.abs((b.vy - p.vy) / wantY - 1) < 0.05);
});

test('运动模糊：时间采样带种子（同种子两遍逐字节相同，换种子不同）；快门角 0、不动的场景与不开快门逐字节相同；子帧采样数；最后一帧报错', { timeout: 900_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const moving = pack({ rect: [-0.01, -0.3, 0.01, 0.3], object: (k) => translate(-0.4 + SPEED * k, 0, -Z), camera: () => IDENTITY });
  const still = pack({ rect: [-0.01, -0.3, 0.01, 0.3], object: () => translate(-0.4, 0, -Z), camera: () => IDENTITY });
  const shot = (dir, args, seed = 5, spp = 64) => render(t, bin, dir, scratch(), { width: W, height: H, spp, seed, args });
  const [a, b, other, plain, zero, stillPlain, stillOpen, coarse] = [
    shot(moving, shutter(180)), shot(moving, shutter(180)), shot(moving, shutter(180), 6), shot(moving, []), shot(moving, shutter(0)),
    shot(still, []), shot(still, shutter(180)), shot(moving, shutter(180, '--shutter-samples', '4')),
  ];
  if ([a, b, other, plain, zero, stillPlain, stillOpen, coarse].includes(null)) return;
  assert.ok(a.bytes.equals(b.bytes), '同一个种子两遍的颜色层不同');
  assert.ok(!a.bytes.equals(other.bytes), '换了种子颜色层居然一样');
  assert.ok(!a.bytes.equals(plain.bytes), '开了快门颜色层居然和不开一样');
  assert.ok(plain.bytes.equals(zero.bytes), '快门角 0 和不给快门的颜色层不同');
  assert.ok(stillPlain.bytes.equals(stillOpen.bytes), '不动的场景开着快门和不开的颜色层不同');
  // 子帧采样数：不给时每个颜色样本一个时刻；给了就是快门窗口里取几个时刻，超过采样数时取采样数
  assert.deepEqual([a.stats.shutter, coarse.stats.shutter, plain.stats.shutter], [{ angleDeg: 180, steps: 64 }, { angleDeg: 180, steps: 4 }, undefined]);
  assert.deepEqual(shot(moving, shutter(180, '--shutter-samples', '9'), 5, 3)?.stats.shutter, { angleDeg: 180, steps: 3 });
  // 4 个时刻：重心落在快门窗口里，离窗口中点不超过半段（八分之一个模糊带）
  const [length, shift] = [SPEED * 0.5 * PPM, moments(coarse.r, W, H).mx - moments(plain.r, W, H).mx];
  assert.ok(Math.abs(shift - length / 2) <= length / 8 + 0.05, `4 个时刻的重心位移 ${shift}，窗口中点 ${length / 2}`);
  // 最后一帧没有下一行可插值；参数出值域
  const fail = (args) => spawnSync(bin, ['render-pack', moving, '-o', path.join(scratch(), 'out.png'), '--spp', '4', '--width', '64', '--height', '36', '--no-denoise', '--presets', PRESETS, ...args], { encoding: 'utf8' });
  for (const args of [['--frame', '1', ...shutter(180)], ['--frame', '0', ...shutter(180, '--shutter-position', 'center')], ['--frame', '0', ...shutter(180, '--shutter-position', 'end')], ['--frame', '1', ...shutter(180, '--shutter-position', 'center')], shutter(180, '--shutter-position', 'middle'), shutter(361), shutter(-1), shutter(180, '--shutter-samples', '0'), ['--shutter-samples', '2']]) {
    const r = fail(args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.equal(JSON.parse(r.stderr.trim().split('\n').at(-1)).error.code, 'usage.bad-argument', `${args.join(' ')}：${r.stderr}`);
  }
  // 在帧起点关上的快门只要上一行：渲得了最后一帧，统计里记下快门位置
  const ending = render(t, bin, moving, scratch(), { width: 64, height: 36, spp: 4, frame: 1, args: shutter(180, '--shutter-position', 'end') });
  assert.deepEqual(ending?.stats.shutter, { angleDeg: 180, steps: 4, position: 'end' });
});
