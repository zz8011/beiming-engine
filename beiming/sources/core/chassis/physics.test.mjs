// 北冥 · physics.mjs 的几项读数（法线贴图、实例镜像），外加场景包里的零法线。要编好的渲染程序与显卡，
// physics.mjs 那几项另要上游的缓存（out/chassis/upstream-*）；缺了跳过并写明原因。BEIMING_CHASSIS_E2E=1 时现编、渲不出来算失败。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { PRESETS, ensureUpstream } from './build.mjs';
import { render, renderer } from './glow.mjs';
import { measure } from './physics.mjs';
import { IDENTITY, symmetricPack, translate, writePack } from './scenepack.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-physics-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

function upstream(t) {
  try {
    ensureUpstream({ allowFetch: false });
    return true;
  } catch (e) {
    if (process.env.BEIMING_CHASSIS_E2E === '1') throw e;
    t.skip(`没有上游的缓存：${e.message}`);
    return false;
  }
}

for (const [name, tol, why] of [
  ['tangentMirror', 1e-3, '带切线的模型镜像之后法线贴图沿 V 的凹凸反相（修之前 2.14）'],
  ['mirror', 1e-3, '同一网格的镜像实例'],
  ['backface', 2e-3, '双面板子的背面，法线贴图沿切线的凹凸反了（修之前 0.468）'],
  ['reflection', 0.01, '粗糙反射里看不到法线贴图（修之前 0.999 对 0.941）'],
]) {
  test(`物理读数 ${name}：${why}`, { timeout: 900_000 }, async (t) => {
    const bin = renderer(t);
    if (!bin || !upstream(t)) return;
    for (const sw of [false, true]) {
      const r = (await measure(bin, [name], { env: sw ? { THREERT_HWRT: '0' } : {} }))[name];
      t.diagnostic(`${sw ? '软件' : '默认'}求交，${r.note}：${r.got.mean.toFixed(5)} ± ${r.got.se.toExponential(2)}，标准答案 ${r.want.mean.toFixed(5)}（${r.adapter}）`);
      assert.ok(Math.abs(r.got.mean - r.want.mean) <= tol, `${name}：${r.got.mean} 对 ${r.want.mean}，差超过 ${tol}`);
    }
  });
}

// 场景包里的零法线：同一块斜板，一份角法线照写（面法线），一份把前三个顶点的法线写成 0。读入时零法线退成面法线
// （scene.rs 的 append_arrays），两份画面要相同；零向量先过了 Cycles 的法线编码就成了约 +Z，那个三角形的明暗就变了。
// 斜板原件与镜像件都在画面里（symmetricPack），镜像件走共用网格那一路。
test('场景包的零角法线退成面法线：与照写面法线的包画面相同', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const spec = symmetricPack();
  const zeroed = { ...spec, meshes: spec.meshes.map(m => ({ ...m, normals: m.normals.map((v, i) => (i < 9 ? 0 : v)) })) };
  const [a, b] = [spec, zeroed].map((s, k) => {
    const dir = path.join(TMP, `zero${k}`);
    writePack(path.join(dir, 'pack'), s);
    return render(t, bin, path.join(dir, 'pack'), dir, { width: 96, height: 64, spp: 64, seed: 3 });
  });
  if (!a || !b) return;
  // 同一个种子：法线只差编码的舍入，个别像素的随机分支会走得不一样，所以比整幅的均值（修之前差 2.3%，修之后 7e-6）
  const mean = r => r.reduce((s, v) => s + v, 0) / r.length;
  const [ma, mb] = [mean(a.r), mean(b.r)];
  t.diagnostic(`整幅均值：照写 ${ma.toFixed(6)}，零法线 ${mb.toFixed(6)}`);
  assert.ok(ma > 0, '画面全黑，判不了');
  assert.ok(Math.abs(mb / ma - 1) <= 2e-4, `零法线没有退成面法线：整幅均值 ${mb} 对 ${ma}`);
});

// ------------------------------------------------------------------------------------------------ 矩形灯与夹取（场景包，不靠参考渲染器）

const FLIP = (x, y, z) => [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, x, y, z, 1]; // 绕 x 转半圈：面光朝 +Z（朝相机）
const HIDDEN = [...Array(15).fill(0), 1];
/** 相机在原点朝 −Z、fovY 0.6；一块 z = −3 的 8 m 见方墙（wall 为假时这一行矩阵是 0，不画；材质默认灰色漫反射）；floor 为真时
 *  同一块板另放一行当地面（y = −0.8、朝上，画面下半），墙上就有经地面来的间接光；lights 照写 */
function lampPack({ wall = true, floor = false, worldVisible = true, material = { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 1 }, lights }) {
  const rows = floor ? [[0, 0, 1, 0], [0, 0, 2, 0]] : [[0, 0, 1, 0]];
  const plate = { name: 'wall', positions: [-4, -4, 0, 4, -4, 0, 4, 4, 0, -4, 4, 0], normals: Array(4).fill([0, 0, 1]).flat(), indices: [0, 1, 2, 0, 2, 3] };
  return {
    manifest: {
      format: 'scene-pack/0.1', id: 'pack:chassis-lamps@1', units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: [{ name: 'wall', tris: 2, attrs: ['position', 'cornerNormal'] }] },
      instances: { file: 'instances.u32', shape: [rows.length, 4], names: ['wall', 'floor'].slice(0, rows.length), class: rows.map(() => 'part') },
      materials: [{ name: 'wall', closure: 'surface', params: material }],
      lights: lights.map(l => l.light),
      world: { color: [0, 0, 0], visibleToCamera: worldVisible },
      camera: { type: 'persp', near: 0.05, far: 50 },
      frames: {
        count: 1,
        instances: { file: 'frames/instances.f32', shape: [1, rows.length, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [1, lights.length, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/physics@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes: [plate], rows,
    tables: { instances: [...(wall ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -3, 1] : HIDDEN), ...(floor ? [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, -0.8, -2.5, 1] : [])], camera: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.6], lights: lights.flatMap(l => l.mat) },
  };
}

const [LW, LH] = [64, 48];
const LIGHT_PATHS = ['diffuse', 'glossy', 'transmission'];
/** render-pack 出层，读回画面中心 6×6 像素的平均：color（RGBA）、各灯组（RGB），signals 给了时另读 --signals 的三层；
 *  lightPaths 给了时另读光路通道，并按 Cycles 的合成式（Σ 三类（直接 + 间接）× 表面颜色 + 自发光 + 背景）逐像素重组，记 rebuilt。
 *  sw 为真时强制软件求交，否则用默认的（显卡开得起来就是硬件求交） */
function renderCenter(t, bin, spec, name, { spp = 256, seed = 1, args = [], groups = [], signals = false, lightPaths = false, sw = false } = {}) {
  const dir = path.join(TMP, name);
  writePack(path.join(dir, 'pack'), spec);
  const env = { ...process.env, THREERT_SEED: String(seed) };
  delete env.THREERT_HWRT;
  if (sw) env.THREERT_HWRT = '0';
  const r = spawnSync(bin, ['render-pack', path.join(dir, 'pack'), '--frame', '0', '-o', path.join(dir, 'o.png'), '--spp', String(spp), '--width', String(LW), '--height', String(LH), '--no-denoise', '--passes', dir, '--presets', PRESETS, ...(signals ? ['--signals', path.join(dir, 'sig')] : []), ...(lightPaths ? ['--light-paths'] : []), ...args], { encoding: 'utf8', env });
  if (r.status !== 0) {
    if (process.env.BEIMING_CHASSIS_E2E !== '1') { t.skip(`渲不出来（多半是没有显卡）：${r.stderr.trim().split('\n').at(-1)}`); return null; }
    assert.fail(r.stderr);
  }
  const mean = (file, k) => {
    const b = fs.readFileSync(file), v = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4), s = Array(k).fill(0);
    for (let y = LH / 2 - 3; y < LH / 2 + 3; y++) for (let x = LW / 2 - 3; x < LW / 2 + 3; x++) for (let c = 0; c < k; c++) s[c] += v[(y * LW + x) * k + c] / 36;
    return s;
  };
  const full = (() => { const b = fs.readFileSync(path.join(dir, 'color.f32')); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); })();
  // 全幅：不透明度 0 而颜色不是 0 的像素数（透明底的输出里不许有）
  let alphaZeroLit = 0;
  for (let i = 0; i < full.length; i += 4) if (full[i + 3] === 0 && (full[i] !== 0 || full[i + 1] !== 0 || full[i + 2] !== 0)) alphaZeroLit++;
  const out = { alphaZeroLit, color: mean(path.join(dir, 'color.f32'), 4), groups: Object.fromEntries(groups.map(g => [g, mean(path.join(dir, `lightgroup-${g}.f32`), 3)])) };
  if (signals) for (const s of ['diffuse', 'specular', 'emission']) out[s] = mean(path.join(dir, `sig-${s}.raw`), 3);
  if (lightPaths) {
    const read = f => { const b = fs.readFileSync(path.join(dir, f)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
    const layers = Object.fromEntries([...LIGHT_PATHS.flatMap(k => [`${k}Direct`, `${k}Indirect`, `${k}Color`]), 'emission', 'environment'].map(n => [n, read(`${n}.f32`)]));
    const rebuilt = Array(3).fill(0);
    for (let y = LH / 2 - 3; y < LH / 2 + 3; y++) {
      for (let x = LW / 2 - 3; x < LW / 2 + 3; x++) {
        const i = (y * LW + x) * 3;
        for (let c = 0; c < 3; c++) rebuilt[c] += (LIGHT_PATHS.reduce((s, k) => s + (layers[`${k}Direct`][i + c] + layers[`${k}Indirect`][i + c]) * layers[`${k}Color`][i + c], 0) + layers.emission[i + c] + layers.environment[i + c]) / 36;
      }
    }
    out.rebuilt = rebuilt;
    out.diffuseIndirect = mean(path.join(dir, 'diffuseIndirect.f32'), 3);
  }
  return out;
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
// 正对相机的可见矩形灯：0.6 × 0.4 m、在 z = −2，辐亮度 L（功率 π·宽·高·L），组名 panel
const L = 2;
const PANEL = { light: { name: 'panel', type: 'area-rect', size: [0.6, 0.4], watts: Math.PI * 0.24 * L, color: [1, 1, 1], visibleToCamera: true }, mat: FLIP(0, 0, -2) };

// 透明底上相机直接看到的可见矩形灯：照输出通道契约 5.2「只算几何」，不进任何一路（与 Cycles 不同，Cycles 记不透明度 0、颜色 2，
// 见 path/STRUCTURES.md「与 Cycles、与上游不一样的地方」第 67 条）
test('透明底上相机直视可见矩形灯：颜色、不透明度、灯组、发光信号都是 0，全幅没有不透明度 0 而颜色非 0 的像素', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const got = renderCenter(t, bin, lampPack({ wall: false, worldVisible: false, lights: [PANEL] }), 'transparent', { spp: 16, groups: ['panel'], signals: true });
  if (!got) return;
  t.diagnostic(`颜色 ${got.color.map(v => v.toFixed(4))}，灯组 ${got.groups.panel.map(v => v.toFixed(4))}，发光信号 ${got.emission[0].toFixed(4)}，全幅不透明度 0 而有颜色的像素 ${got.alphaZeroLit}`);
  for (let c = 0; c < 4; c++) assert.equal(got.color[c], 0, `颜色第 ${c} 分量 ${got.color[c]}`);
  for (let c = 0; c < 3; c++) assert.equal(got.groups.panel[c], 0, `灯组 ${got.groups.panel[c]}`);
  assert.equal(got.emission[0], 0, `发光信号 ${got.emission[0]}`);
  assert.equal(got.alphaZeroLit, 0);
});

// 灯后面有几何：灯朝相机发光、照不到它后面的墙（墙由一盏相机看不见的点光照着）。透明底下墙的颜色与不透明度和没有这盏可见灯时一样
test('透明底上可见矩形灯后面的几何：颜色与不透明度和没有这盏灯时相同', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const fill = { light: { name: 'fill', type: 'point', watts: 40, color: [1, 1, 1], visibleToCamera: false }, mat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, -1, 1] };
  const a = renderCenter(t, bin, lampPack({ worldVisible: false, lights: [fill] }), 'behind-without', { spp: 64 });
  if (!a) return;
  const b = renderCenter(t, bin, lampPack({ worldVisible: false, lights: [fill, PANEL] }), 'behind-with', { spp: 64 });
  t.diagnostic(`没有灯 ${a.color.map(v => v.toFixed(5))}，有灯 ${b.color.map(v => v.toFixed(5))}；全幅不透明度 0 而有颜色的像素 ${b.alphaZeroLit}`);
  assert.ok(a.color[0] > 0 && near(a.color[3], 1, 1e-5), '墙没照亮或没挡住画面中心，判不了');
  for (let c = 0; c < 4; c++) assert.ok(near(b.color[c], a.color[c], 1e-5 * Math.max(a.color[c], 1)), `第 ${c} 分量：有灯 ${b.color[c]}，没有灯 ${a.color[c]}`);
  assert.equal(b.alphaZeroLit, 0);
});

// 有不透明背景时照 Cycles：直视的灯进颜色、灯组、发光信号与光路通道（emission），各路之和等于颜色
test('不透明背景上相机直视可见矩形灯：进颜色与各路，各路之和等于颜色', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const got = renderCenter(t, bin, lampPack({ wall: false, lights: [PANEL] }), 'opaque', { spp: 16, groups: ['panel'], signals: true, lightPaths: true });
  if (!got) return;
  const sig = got.diffuse[0] + got.specular[0] + got.emission[0];
  t.diagnostic(`颜色 ${got.color.map(v => v.toFixed(4))}，灯组 ${got.groups.panel[0].toFixed(4)}，信号之和 ${sig.toFixed(4)}（发光 ${got.emission[0].toFixed(4)}），光路重组 ${got.rebuilt[0].toFixed(4)}`);
  for (let c = 0; c < 3; c++) {
    assert.ok(near(got.color[c], L, 1e-3 * L), `颜色 ${got.color[c]} 不是灯面的 ${L}`);
    assert.ok(near(got.groups.panel[c], got.color[c], 1e-5), `灯组 ${got.groups.panel[c]}`);
    assert.ok(near(got.rebuilt[c], got.color[c], 1e-4 * L), `光路重组 ${got.rebuilt[c]}`);
  }
  assert.ok(near(got.color[3], 1, 1e-5), `不透明度 ${got.color[3]}`);
  assert.ok(near(got.emission[0], got.color[0], 1e-4 * L) && near(sig, got.color[0], 1e-4 * L), `发光信号 ${got.emission[0]}，信号之和 ${sig}`);
});

test('--signals：相机直接看到的可见矩形灯进发光信号，不混进漫反射信号', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const got = renderCenter(t, bin, lampPack({ lights: [PANEL] }), 'signals', { spp: 64, groups: ['panel'], signals: true });
  if (!got) return;
  t.diagnostic(`颜色 ${got.color[0].toFixed(4)}，发光信号 ${got.emission[0].toFixed(4)}，漫反射信号 ${got.diffuse[0].toFixed(4)}`);
  // 灯面后面的墙也被这盏灯照（灯朝相机、背后不发光，墙只有它的间接光，很小）；修之前发光信号 0、漫反射信号约 2
  assert.ok(near(got.emission[0], L, 2e-3 * L), `发光信号 ${got.emission[0]}`);
  assert.ok(got.diffuse[0] < 0.01 * L, `漫反射信号 ${got.diffuse[0]}`);
});

// 9 盏点光（多于 8 盏：每个着色点均匀抽一盏、乘 9）照灰墙，各自一个灯组。直接光的夹取上限取一盏灯贡献的 2 倍：每盏灯自己都在上限以内，
// 夹了与不夹的期望相同；先乘 9 再夹，每次都被夹到上限，只剩不夹时的约 2/9
test('多于 8 盏本地灯时，直接光夹取按一盏灯的贡献夹、再乘抽灯的补偿', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const names = Array.from({ length: 9 }, (_, k) => `l${k}`);
  const lights = names.map((name, k) => {
    const a = (2 * Math.PI * k) / 9;
    return { light: { name, type: 'point', watts: 20, color: [1, 1, 1], visibleToCamera: false }, mat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5 * Math.cos(a), 0.5 * Math.sin(a), -1.5, 1] };
  });
  const spec = lampPack({ lights });
  const free = renderCenter(t, bin, spec, 'clamp-free', { groups: names });
  if (!free) return;
  const one = Math.max(...names.map(n => free.groups[n][0]));
  const limit = 2 * one;
  const clamped = renderCenter(t, bin, spec, 'clamp-on', { groups: names, args: ['--clamp-direct', String(limit)] });
  const sum = names.reduce((s, n) => s + clamped.groups[n][0], 0);
  t.diagnostic(`不夹 ${free.color[0].toFixed(5)}，一盏灯最多 ${one.toFixed(5)}，上限 ${limit.toFixed(5)}，夹了 ${clamped.color[0].toFixed(5)}，灯组之和 ${sum.toFixed(5)}`);
  assert.ok(free.color[0] > 0, '画面全黑，判不了');
  // 抽灯的噪声：256 个样本、9 盏里抽一盏，6×6 像素的均值标准误约 1%
  assert.ok(near(clamped.color[0], free.color[0], 0.03 * free.color[0]), `夹了 ${clamped.color[0]}，不夹 ${free.color[0]}`);
  assert.ok(near(sum, clamped.color[0], 1e-4 * clamped.color[0]), `灯组之和 ${sum} 与颜色 ${clamped.color[0]} 不同`);
});

// 间接光的上限：比墙上一盏灯经地面来的间接贡献小（量过：8 盏不夹时墙上间接漫反射 0.344，这个上限下 0.132），夹得到大部分样本
const INDIRECT_LIMIT = 0.02;
const NINE = Array.from({ length: 9 }, (_, k) => `l${k}`);
/** 9 盏点光（多于 8 盏，功率都相同时均匀抽一盏、乘 9）围成一圈在墙前；off 里列的那几盏功率 0（照样算在盏数里；功率不全相同就按功率挑，挑不到它们） */
const nineLights = (off = []) => NINE.map((name, k) => {
  const a = (2 * Math.PI * k) / 9;
  return { light: { name, type: 'point', watts: off.includes(k) ? 0 : 20, color: [1, 1, 1], visibleToCamera: false }, mat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.5 * Math.cos(a), 0.5 * Math.sin(a), -1.5, 1] };
});

// 漫反射加高光的墙（粗糙度 0.15）、9 盏灯、直接光的上限压得很低（每个样本都被夹）、开 --signals：夹取是整体乘一个数，高光信号占颜色的
// 份额要与不夹时一样，三路加起来是颜色。修之前高光信号拿夹取之前的值算：份额 2.2% 变成 20.6%，高光再强一些漫反射信号就被吃成 0
for (const sw of [false, true]) {
  test(`多于 8 盏本地灯、开直接光夹取时，--signals 的高光份额用夹过的那一份（${sw ? '软件' : '默认'}求交）`, { timeout: 300_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const spec = lampPack({ material: { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.15 }, lights: nineLights() });
    const free = renderCenter(t, bin, spec, `signals-free-${sw}`, { spp: 64, signals: true, sw });
    if (!free) return;
    const got = renderCenter(t, bin, spec, `signals-clamp-${sw}`, { spp: 64, signals: true, sw, args: ['--clamp-direct', '0.01'] });
    const sum = got.diffuse[0] + got.specular[0] + got.emission[0];
    const [share, shareFree] = [got.specular[0] / got.color[0], free.specular[0] / free.color[0]];
    t.diagnostic(`夹了：颜色 ${got.color[0].toFixed(5)} = 漫反射 ${got.diffuse[0].toFixed(5)} + 高光 ${got.specular[0].toFixed(5)} + 发光 ${got.emission[0].toFixed(5)}；高光份额 ${share.toFixed(4)}，不夹时 ${shareFree.toFixed(4)}`);
    assert.ok(got.color[0] < 0.5 * free.color[0], '上限没起作用，判不了');
    assert.ok(got.diffuse[0] > 0, `漫反射信号 ${got.diffuse[0]}`);
    assert.ok(near(share, shareFree, 0.25 * shareFree + 0.002), `高光份额 ${share}，不夹时 ${shareFree}`);
    assert.ok(near(sum, got.color[0], 1e-4 * got.color[0]), `三路之和 ${sum}，颜色 ${got.color[0]}`);
  });
}

// 间接光的夹取同样按一盏灯夹：8 盏灯逐盏算，与同样 8 盏再加 1 盏功率 0 的灯（9 盏，按功率在亮的 8 盏里挑一盏、乘 8）在同一个上限下期望相同。
// 墙上的间接光来自被灯照亮的地面。光路通道照 Cycles 的式子重组要等于颜色。软件、默认求交各跑一遍
for (const sw of [false, true]) {
  test(`多于 8 盏本地灯时，间接光夹取也按一盏灯夹，光路通道重组等于颜色（${sw ? '软件' : '默认'}求交）`, { timeout: 600_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const eight = nineLights().slice(0, 8);
    const opts = { spp: 1024, lightPaths: true, sw, args: ['--clamp-indirect', String(INDIRECT_LIMIT)] };
    const a = renderCenter(t, bin, lampPack({ floor: true, lights: eight }), `ind8-${sw}`, opts);
    if (!a) return;
    const free = renderCenter(t, bin, lampPack({ floor: true, lights: eight }), `ind8free-${sw}`, { ...opts, args: [] });
    const b = renderCenter(t, bin, lampPack({ floor: true, lights: [...eight, { ...nineLights([8])[8] }] }), `ind9-${sw}`, opts);
    t.diagnostic(`墙上间接漫反射：8 盏不夹 ${free.diffuseIndirect[0].toFixed(5)}，8 盏夹 ${a.diffuseIndirect[0].toFixed(5)}，9 盏（一盏 0 瓦）夹 ${b.diffuseIndirect[0].toFixed(5)}；颜色 ${b.color[0].toFixed(5)}，重组 ${b.rebuilt[0].toFixed(5)}`);
    assert.ok(a.diffuseIndirect[0] < 0.95 * free.diffuseIndirect[0], '上限没起作用，判不了');
    assert.ok(near(b.diffuseIndirect[0], a.diffuseIndirect[0], 0.03 * a.diffuseIndirect[0]), `9 盏 ${b.diffuseIndirect[0]}，8 盏 ${a.diffuseIndirect[0]}`);
    for (const g of [a, b]) for (let c = 0; c < 3; c++) assert.ok(near(g.rebuilt[c], g.color[c], 1e-4 * g.color[c]), `重组 ${g.rebuilt[c]}，颜色 ${g.color[c]}`);
  });
}

// 硬件求交跳过自身图元（trace_opaque_from 的任意命中与最近命中分支）：
// 1) 标准遮挡与无挡板正对照：移除挡板必须照亮（正对照），放上不透明挡板后软件与默认求交都全黑；
// 2) 远原点薄挡板与薄墙反例（o = (1024, 0, 1)，薄层厚 2^-13）：
//    - 镜面最近命中：z=1 镜面朝 +z 反射进 z=1+2^-13 黑墙（背后白天空），无墙正对照接近 1，有墙必须全黑（修前几何步长会越过薄墙漏出白天空）；
//    - 阴影遮挡：同一网格与独立网格两种放置的薄不透明挡板在 z=1+2^-13 全挡住平行光，无挡板正对照必须照亮，有挡板必须全黑。
function probeGpuInfo(bin) {
  const env = { ...process.env };
  delete env.THREERT_HWRT;
  const r = spawnSync(bin, ['info'], { encoding: 'utf8', env });
  return r.status === 0 ? JSON.parse(r.stdout.trim()) : null;
}

function renderPassStats(t, bin, spec, name, { width = 32, height = 32, spp = 32, seed = 1, sw = false } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  writePack(path.join(dir, 'pack'), spec);
  const env = { ...process.env, THREERT_SEED: String(seed) };
  delete env.THREERT_HWRT;
  if (sw) env.THREERT_HWRT = '0';
  const r = spawnSync(bin, ['render-pack', path.join(dir, 'pack'), '--frame', '0', '-o', path.join(dir, 'o.png'), '--spp', String(spp), '--width', String(width), '--height', String(height), '--no-denoise', '--passes', dir, '--presets', PRESETS], { encoding: 'utf8', env });
  if (r.status !== 0) {
    if (process.env.BEIMING_CHASSIS_E2E !== '1') { t.skip(`渲不出来（多半是没有显卡）：${r.stderr.trim().split('\n').at(-1)}`); return null; }
    assert.fail(r.stderr);
  }
  const read = f => { const b = fs.readFileSync(path.join(dir, f)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
  const stats = JSON.parse(r.stdout.trim());
  return { stats, color: read('color.f32'), normal: read('denoiseNormal.f32'), width, height };
}

function rgbStats(color, expectedPixels) {
  assert.equal(color.length, expectedPixels * 4, `color 缓冲长度 ${color.length} 应为 ${expectedPixels * 4}`);
  const sum = [0, 0, 0], max = [0, 0, 0];
  for (let i = 0; i < color.length; i += 4) {
    for (let c = 0; c < 4; c++) assert.ok(Number.isFinite(color[i + c]), `像素 ${i / 4} 分量 ${c} 非有限：${color[i + c]}`);
    for (let c = 0; c < 3; c++) {
      sum[c] += color[i + c];
      if (color[i + c] > max[c]) max[c] = color[i + c];
    }
  }
  return { mean: sum.map(v => v / expectedPixels), max };
}

function assertHwrtMode(stats, sw, label) {
  assert.equal(stats.hwrt, !sw, `${label}：期望 hwrt=${!sw}，实际为 ${stats.hwrt}`);
}

for (const sw of [false, true]) {
  test(`不透明挡板完全遮挡面光时，阴影射线跳过自身图元后不漏光（含无挡板正对照，${sw ? '软件' : '硬件'}求交）`, { timeout: 300_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const gpuInfo = probeGpuInfo(bin);
    if (!sw && !gpuInfo?.hwrt) { t.skip('当前设备不支持硬件光追，跳过硬件求交专项'); return; }
    const quad = (name, z, half) => ({
      name,
      positions: [-half, -half, z, half, -half, z, half, half, z, -half, half, z],
      normals: Array(4).fill([0, 0, 1]).flat(),
      indices: [0, 1, 2, 0, 2, 3],
    });
    const makeSpec = (withBlocker) => {
      const meshes = withBlocker ? [quad('recv', 0, 4), quad('blocker', 1, 5)] : [quad('recv', 0, 4)];
      const rows = withBlocker ? [[0, 0, 1, 0], [1, 1, 2, 0]] : [[0, 0, 1, 0]];
      const mats = withBlocker
        ? [{ name: 'recv', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }, { name: 'blocker', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1 } }]
        : [{ name: 'recv', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }];
      return {
        manifest: {
          format: 'scene-pack/0.1', id: 'pack:chassis-shadow-block@1', units: { meter: 1, up: 'Y', hand: 'right' },
          geometry: { file: 'geometry.glb', meshes: meshes.map(m => ({ name: m.name, tris: 2, attrs: ['position', 'cornerNormal'] })) },
          instances: { file: 'instances.u32', shape: [rows.length, 4], names: meshes.map(m => m.name), class: rows.map(() => 'part') },
          materials: mats,
          lights: [{ name: 'key', type: 'area-rect', size: [1, 1], watts: 200, color: [1, 1, 1], visibleToCamera: false }],
          world: { color: [0, 0, 0], visibleToCamera: true },
          camera: { type: 'persp', near: 0.05, far: 50 },
          frames: {
            count: 1,
            instances: { file: 'frames/instances.f32', shape: [1, rows.length, 16], fields: ['mat16'] },
            camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
            lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
          },
          source: { exporter: 'chassis/physics@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
        },
        meshes,
        rows,
        tables: { instances: withBlocker ? [...IDENTITY, ...IDENTITY] : [...IDENTITY], camera: [...translate(0, 0, 0.5), 0.6], lights: translate(0, 0, 2) },
      };
    };
    const open = renderPassStats(t, bin, makeSpec(false), `shadow-open-${sw}`, { width: 32, height: 32, spp: 32, sw });
    if (!open) return;
    const blocked = renderPassStats(t, bin, makeSpec(true), `shadow-block-${sw}`, { width: 32, height: 32, spp: 64, sw });
    assertHwrtMode(open.stats, sw, 'shadow-open');
    assertHwrtMode(blocked.stats, sw, 'shadow-block');
    const os = rgbStats(open.color, 32 * 32);
    const bs = rgbStats(blocked.color, 32 * 32);
    t.diagnostic(`hwrt=${blocked.stats.hwrt}，无挡板正对照均值 ${os.mean[0].toFixed(4)}，有挡板最大 ${bs.max[0].toExponential(3)}`);
    assert.ok(os.mean[0] > 0.5, `无挡板正对照应明亮（实得 ${os.mean[0]}），否则遮挡测试无效`);
    for (let c = 0; c < 3; c++) assert.equal(bs.max[c], 0, `遮挡后第 ${c} 分量漏光：max=${bs.max[c]}`);
  });
}

for (const sw of [false, true]) {
  test(`远原点薄挡板与薄墙反例（o=(1024,0,1)，厚 2^-13）：跳过自身图元不越过薄层（${sw ? '软件' : '硬件'}求交）`, { timeout: 300_000 }, (t) => {
    const bin = renderer(t);
    if (!bin) return;
    const gpuInfo = probeGpuInfo(bin);
    if (!sw && !gpuInfo?.hwrt) { t.skip('当前设备不支持硬件光追，跳过硬件求交专项'); return; }
    const gap = 2 ** -13;
    const quad = (name, half, z, n) => ({
      name,
      positions: [-half, -half, z, half, -half, z, half, half, z, -half, half, z],
      normals: Array(4).fill(n).flat(),
      indices: [0, 1, 2, 0, 2, 3],
    });
    const buildPack = (id, meshes, rows, instances, materials, lights, world) => ({
      manifest: {
        format: 'scene-pack/0.1', id, units: { meter: 1, up: 'Y', hand: 'right' },
        geometry: { file: 'geometry.glb', meshes: meshes.map(m => ({ name: m.name, tris: m.indices.length / 3, attrs: ['position', 'cornerNormal'] })) },
        instances: { file: 'instances.u32', shape: [rows.length, 4], names: meshes.map(m => m.name), class: rows.map(() => 'part') },
        materials,
        lights,
        world: { color: world, visibleToCamera: true },
        camera: { type: 'persp', near: 1e-6, far: 100 },
        frames: {
          count: 1,
          instances: { file: 'frames/instances.f32', shape: [1, rows.length, 16], fields: ['mat16'] },
          camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
          lights: { file: 'frames/lights.f32', shape: [1, lights.length, 16], fields: ['mat16'] },
        },
        source: { exporter: 'chassis/physics@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
      },
      meshes,
      rows,
      tables: { instances, camera: [...translate(1024, 0, 1 + 2 ** -14), 0.3], lights: lights.flatMap(() => IDENTITY) },
    });

    // 1) 最近命中薄墙：z=1 镜面朝 +z 反射进 z=1+2^-13 黑墙，背后是白色天空 [1,1,1]
    const mirrorPack = (withWall) => buildPack(
      'pack:chassis-thin-mirror@1',
      withWall ? [quad('mirror', 4, 0, [0, 0, 1]), quad('wall', 4, gap, [0, 0, -1])] : [quad('mirror', 4, 0, [0, 0, 1])],
      withWall ? [[0, 0, 1, 0], [1, 1, 2, 0]] : [[0, 0, 1, 0]],
      withWall ? [...translate(1024, 0, 1), ...translate(1024, 0, 1)] : [...translate(1024, 0, 1)],
      withWall
        ? [{ name: 'mirror', closure: 'surface', params: { baseColor: [1, 1, 1], metallic: 1, roughness: 0 } }, { name: 'wall', closure: 'surface', params: { baseColor: [0, 0, 0], metallic: 0, roughness: 1 } }]
        : [{ name: 'mirror', closure: 'surface', params: { baseColor: [1, 1, 1], metallic: 1, roughness: 0 } }],
      [],
      [1, 1, 1],
    );
    const mirOpen = renderPassStats(t, bin, mirrorPack(false), `thin-mir-open-${sw}`, { width: 16, height: 16, spp: 16, sw });
    if (!mirOpen) return;
    const mirWall = renderPassStats(t, bin, mirrorPack(true), `thin-mir-wall-${sw}`, { width: 16, height: 16, spp: 16, sw });
    assertHwrtMode(mirOpen.stats, sw, 'thin-mir-open');
    assertHwrtMode(mirWall.stats, sw, 'thin-mir-wall');
    const mo = rgbStats(mirOpen.color, 16 * 16), mw = rgbStats(mirWall.color, 16 * 16);
    assert.ok(mo.mean[0] > 0.9, `薄墙正对照（无墙）镜面应看到白天空（实得 ${mo.mean[0]}）`);
    for (let c = 0; c < 3; c++) assert.equal(mw.max[c], 0, `最近命中跳过薄黑墙漏出白天空：分量 ${c} max=${mw.max[c]}`);

    // 2) 阴影薄挡板：同一网格（同 BVH 叶内接收面在前、薄挡板在后）挡住朝 +z 的平行光
    const combinedShadowMesh = {
      name: 'recv_and_blk',
      positions: [
        -4, -4, 0, 4, -4, 0, 4, 4, 0, -4, 4, 0,
        -5, -5, gap, 5, -5, gap, 5, 5, gap, -5, 5, gap,
      ],
      normals: Array(8).fill([0, 0, 1]).flat(),
      indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
    };
    const sun = [{ name: 'sun', type: 'sun', irradiance: 4, dir: [0, 0, 1], color: [1, 1, 1], visibleToCamera: false }];
    const recvMat = [{ name: 'recv', closure: 'surface', params: { baseColor: [0.8, 0.8, 0.8], metallic: 0, roughness: 1 } }];
    const shOpen = renderPassStats(t, bin, buildPack('pack:chassis-thin-sh-open@1', [quad('recv', 4, 0, [0, 0, 1])], [[0, 0, 1, 0]], translate(1024, 0, 1), recvMat, sun, [0, 0, 0]), `thin-sh-open-${sw}`, { width: 16, height: 16, spp: 16, sw });
    const shBlk = renderPassStats(t, bin, buildPack('pack:chassis-thin-sh-blk@1', [combinedShadowMesh], [[0, 0, 1, 0]], translate(1024, 0, 1), recvMat, sun, [0, 0, 0]), `thin-sh-blk-${sw}`, { width: 16, height: 16, spp: 32, sw });
    assertHwrtMode(shOpen.stats, sw, 'thin-sh-open');
    assertHwrtMode(shBlk.stats, sw, 'thin-sh-blk');
    const so = rgbStats(shOpen.color, 16 * 16), sb = rgbStats(shBlk.color, 16 * 16);
    t.diagnostic(`hwrt=${mirWall.stats.hwrt}，薄墙镜面 无墙=${mo.mean[0].toFixed(4)} / 有墙max=${mw.max[0].toExponential(2)}；薄阴影 无挡=${so.mean[0].toFixed(4)} / 有挡max=${sb.max[0].toExponential(2)}`);
    assert.ok(so.mean[0] > 0.5, `薄阴影正对照（无挡板）应明亮（实得 ${so.mean[0]}）`);
    for (let c = 0; c < 3; c++) assert.equal(sb.max[c], 0, `阴影射线越过薄挡板漏光：分量 ${c} max=${sb.max[c]}`);
  });
}

// 硬件求交的局部多命中（intersect.wgsl 的 trace_local）：比较硬件与软件降噪法线，强制核对 hw.stats.hwrt === true、
// sw.stats.hwrt === false、缓冲长度、有限性、逐像素前景掩码一致与有效比较像素数
function assertBevelHwMatchesSw(t, bin, spec, tag, { width, height, spp, minCompared, maxFgDiff = 0, maxOver05 = 0, maxMeanDiff = null }) {
  const hw = renderPassStats(t, bin, spec, `${tag}-hw`, { width, height, spp, sw: false });
  if (!hw) return;
  const sw = renderPassStats(t, bin, spec, `${tag}-sw`, { width, height, spp, sw: true });
  assertHwrtMode(hw.stats, false, `${tag}-hw`);
  assertHwrtMode(sw.stats, true, `${tag}-sw`);
  const nPixels = width * height;
  assert.equal(hw.normal.length, nPixels * 3, `${tag} 硬件法线缓冲长度 ${hw.normal.length} 应为 ${nPixels * 3}`);
  assert.equal(sw.normal.length, nPixels * 3, `${tag} 软件法线缓冲长度 ${sw.normal.length} 应为 ${nPixels * 3}`);
  let fgHw = 0, fgSw = 0, maskMismatch = 0, compared = 0, over = 0, maxDeg = 0;
  const meanHw = [0, 0, 0], meanSw = [0, 0, 0];
  for (let i = 0; i < nPixels; i++) {
    const [ax, ay, az] = [hw.normal[3 * i], hw.normal[3 * i + 1], hw.normal[3 * i + 2]];
    const [bx, by, bz] = [sw.normal[3 * i], sw.normal[3 * i + 1], sw.normal[3 * i + 2]];
    assert.ok([ax, ay, az, bx, by, bz].every(Number.isFinite), `${tag} 像素 ${i} 出现非有限法线`);
    const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
    const inHw = la >= 0.1, inSw = lb >= 0.1;
    if (inHw) fgHw++;
    if (inSw) fgSw++;
    if (inHw !== inSw) maskMismatch++;
    if (!inHw || !inSw) continue;
    compared++;
    meanHw[0] += ax; meanHw[1] += ay; meanHw[2] += az;
    meanSw[0] += bx; meanSw[1] += by; meanSw[2] += bz;
    const deg = Math.acos(Math.min(1, Math.max(-1, (ax * bx + ay * by + az * bz) / (la * lb)))) * 180 / Math.PI;
    if (deg > 0.5) over++;
    if (deg > maxDeg) maxDeg = deg;
  }
  const meanDiff = Math.max(...[0, 1, 2].map(c => Math.abs(meanHw[c] - meanSw[c]) / Math.max(compared, 1)));
  t.diagnostic(`${tag}（adapter=${hw.stats.adapter}，hwrt=${hw.stats.hwrt}）：前景 hw=${fgHw} / sw=${fgSw}（逐像素掩码差 ${maskMismatch}），比较像素 ${compared}，超过 0.5° 的像素 ${over}，最大夹角 ${maxDeg.toFixed(4)}°，均值最大分量差 ${meanDiff.toFixed(5)}`);
  assert.ok(maskMismatch <= maxFgDiff, `${tag} 逐像素前景掩码不一致：${maskMismatch} 像素（hw=${fgHw}，sw=${fgSw}，上限 ${maxFgDiff}）`);
  assert.ok(compared >= minCompared, `${tag} 有效比较像素数 ${compared} 低于下限 ${minCompared}`);
  assert.ok(over <= maxOver05, `${tag} 硬件与软件求交倒角法线不一致：${over} 个像素超过 0.5°（上限 ${maxOver05}，最大 ${maxDeg.toFixed(3)}°）`);
  if (maxMeanDiff !== null) assert.ok(meanDiff <= maxMeanDiff, `${tag} 硬件与软件法线均值差 ${meanDiff.toFixed(5)} 超过 ${maxMeanDiff}`);
}

// 1) 离原点较远（x = 10）的折角倒角；2) 远原点薄层双面倒角（(1024,0,1)，层距 2^-13）；
// 3) 沿主移动轴大坐标倾斜薄层双面倒角（(0,0,1024)，层距 2^-13）；
// 4) 大坐标 2 ULP（u = 2^-16，o ≈ (1024,0,0), d = (-1,0,0), t1 = 128+5u, t2 = 128+7u）及 4 ULP 双面倒角回归
test('硬件求交的局部多命中（倒角）在离原点较远与薄层双面下与软件求交法线一致', { timeout: 300_000 }, (t) => {
  const bin = renderer(t);
  if (!bin) return;
  const gpuInfo = probeGpuInfo(bin);
  if (!gpuInfo?.hwrt) { t.skip('当前设备不支持硬件光追，跳过硬件局部多命中专项'); return; }
  const h = 0.5;
  const bent = {
    name: 'bent',
    positions: [0, -h, 0, h, -h, 0, h, h, 0, 0, h, 0, 0, -h, h, 0, -h, 0, 0, h, 0, 0, h, h],
    normals: [...Array(4).fill([0, 0, 1]).flat(), ...Array(4).fill([1, 0, 0]).flat()],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  const s = Math.SQRT1_2;
  const makeBevelPack = (id, mesh, radius, samples, instMat, camMat, lightMat, far = 50) => ({
    manifest: {
      format: 'scene-pack/0.1', id, units: { meter: 1, up: 'Y', hand: 'right' },
      geometry: { file: 'geometry.glb', meshes: [{ name: mesh.name, tris: mesh.indices.length / 3, attrs: ['position', 'cornerNormal'] }] },
      instances: { file: 'instances.u32', shape: [1, 4], names: [mesh.name], class: ['part'] },
      materials: [{
        name: 'mat', closure: 'surface', params: { baseColor: [0.5, 0.5, 0.5], metallic: 0, roughness: 0.5 },
        pattern: [{ node: 'bevel', radius, samples, out: 'normal' }],
      }],
      lights: [{ name: 'key', type: 'point', watts: 100, color: [1, 1, 1], visibleToCamera: false }],
      world: { color: [0.2, 0.2, 0.2], visibleToCamera: true },
      camera: { type: 'persp', near: 0.05, far },
      frames: {
        count: 1,
        instances: { file: 'frames/instances.f32', shape: [1, 1, 16], fields: ['mat16'] },
        camera: { file: 'frames/camera.f32', shape: [1, 17], fields: ['mat16', 'fovY'] },
        lights: { file: 'frames/lights.f32', shape: [1, 1, 16], fields: ['mat16'] },
      },
      source: { exporter: 'chassis/physics@0.1', blender: '5.2.3', sha256: '0'.repeat(64) },
    },
    meshes: [mesh],
    rows: [[0, 0, 1, 0]],
    tables: { instances: instMat, camera: camMat, lights: lightMat },
  });

  // 1) x = 10 折角倒角
  assertBevelHwMatchesSw(
    t, bin,
    makeBevelPack('pack:chassis-bevel-far@1', bent, 0.08, 4, translate(10, 0, 0), [s, 0, -s, 0, 0, 1, 0, 0, s, 0, s, 0, 10.8, 0, 0.8, 1, 0.6], translate(11, 1, 1)),
    'bevel-far',
    { width: 64, height: 64, spp: 4, minCompared: 500, maxFgDiff: 4 },
  );

  // 2) (1024, 0, 1) 薄层双面倒角（两片间距 2^-13，法线正交 [0,0,1] 与 [1,0,0]）
  const g13 = 2 ** -13;
  const thinLayers = {
    name: 'thin_layers',
    positions: [-2, -2, 0, 2, -2, 0, 2, 2, 0, -2, 2, 0, -2, -2, -g13, 2, -2, -g13, 2, 2, -g13, -2, 2, -g13],
    normals: [...Array(4).fill([0, 0, 1]).flat(), ...Array(4).fill([1, 0, 0]).flat()],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  assertBevelHwMatchesSw(
    t, bin,
    makeBevelPack('pack:chassis-bevel-thin@1', thinLayers, 0.25, 8, translate(1024, 0, 1), [...translate(1024, 0, 2), 0.6], translate(1024, 1, 3)),
    'bevel-thin-x1024',
    { width: 32, height: 32, spp: 8, minCompared: 1024, maxFgDiff: 0 },
  );

  // 3) (0, 0, 1024) 沿主移动轴大坐标的倾斜薄层双面倒角（层距 2^-13 = 1 ULP(1024)，斜面扫过全部亚 ULP 舍入边界）
  const dz = 2 ** -9;
  const tiltedLayers = {
    name: 'tilted_layers',
    positions: [-2, -2, -dz, 2, -2, dz, 2, 2, dz, -2, 2, -dz, -2, -2, -dz - g13, 2, -2, dz - g13, 2, 2, dz - g13, -2, 2, -dz - g13],
    normals: [...Array(4).fill([0, 0, 1]).flat(), ...Array(4).fill([1, 0, 0]).flat()],
    indices: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7],
  };
  assertBevelHwMatchesSw(
    t, bin,
    makeBevelPack('pack:chassis-bevel-tilted@1', tiltedLayers, 0.25, 8, translate(0, 0, 1024), [...translate(0, 0, 1025), 0.6], translate(0, 1, 1026)),
    'bevel-tilted-z1024',
    { width: 32, height: 32, spp: 8, minCompared: 1024, maxFgDiff: 0 },
  );

  // 4) 大坐标沿 -X 方向 4 ULP 与恰好 2 ULP（u = 2^-16，o ≈ 1024，t1 ≈ 128+5u，t2 ≈ 128+7u）薄层双面倒角
  //    修前 2u 容差放行平移越界，2u 场景 894–1024/1024 像素超 0.5°、均值偏移 0.02–0.06；改直接原射线枚举后 4u 逐像素 0 超差，
  //    2u（仅半个 ULP(896) 坐标步长）整幅法线均值与软件求交差 < 0.005（精确单射线 2u 命中由 gpu.rs hwrt_exact_2u 测试零误差锁定）
  const u16 = 2 ** -16;
  const xH = 896 + 396 * u16, xL = 896 - 804 * u16;
  const camNegX = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 900, 0.5, 0, 1, 0.6];
  const make2uTriMesh = (name, gapShift) => ({
    name,
    positions: [
      xH, -200, -400, xH, -200, 800, xL, 400, -400,
      xH, -200 - gapShift, -400, xH, -200 - gapShift, 800, xL, 400 - gapShift, -400,
    ],
    normals: [...Array(3).fill([1, 0, 0]).flat(), ...Array(3).fill([0, 1, 0]).flat()],
    indices: [0, 1, 2, 3, 4, 5],
  });
  assertBevelHwMatchesSw(
    t, bin,
    makeBevelPack('pack:chassis-bevel-4u-x1024@1', make2uTriMesh('tri_4u', 2), 140, 16, IDENTITY, camNegX, translate(920, 1, 0), 1000),
    'bevel-4u-x1024',
    { width: 32, height: 32, spp: 8, minCompared: 1024, maxFgDiff: 0, maxOver05: 0, maxMeanDiff: 1e-4 },
  );
  assertBevelHwMatchesSw(
    t, bin,
    makeBevelPack('pack:chassis-bevel-2u-x1024@1', make2uTriMesh('tri_2u', 1), 140, 16, IDENTITY, camNegX, translate(920, 1, 0), 1000),
    'bevel-2u-x1024',
    { width: 32, height: 32, spp: 8, minCompared: 1024, maxFgDiff: 0, maxOver05: 100, maxMeanDiff: 5e-3 },
  );
});
