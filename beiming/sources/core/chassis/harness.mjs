#!/usr/bin/env node
// 北冥 · 渲染对拍的生产引导：打场景包、起常驻渲染进程按种子渲、render-pack 出层，以及回归基线用的白炉与解析场景。
// 这些符号原来散在对拍阶梯的 level2.mjs（bundle、lineServer、serve、renderSeeds、furnace、analytic 与它们的场景）、
// level3.mjs（SEEDS、MATCH）、level4.mjs（NEGATIVES、renderPasses、energyRatio）里；P2-S4b 删掉阶梯考题后，
// 生产模块（regress.mjs、physics.mjs、lightpaths.mjs、localhits.mjs）还需要它们，原样搬到这里，注释与口径不变。
// 渲染一律取内核的线性浮点原始输出（--hdr，曝光与后期之前），不降噪，萤火虫钳制放到不起作用。
// 场景入口暂时还是上游 ThreeRT 的：场景库、打包工具按固定提交取（build.mjs 的 ensureUpstream）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { URL } from 'node:url';
import { polygonIrradiance } from '../fncheck/checks.mjs';
import { THRESHOLDS } from '../../../verify/floorgate.mjs';
import { LIGHT_PATHS } from '../caps.mjs';
import { OUT, PRESETS, UPSTREAM, missing, upstreamNodeArgs } from './build.mjs';

const WORK = path.join(OUT, 'harness');

// ── 以下搬自 level2.mjs：白炉与解析场景、打包与按种子渲染 ──

export const CYCLES = JSON.parse(fs.readFileSync(new URL('./cycles-furnace-metal.json', import.meta.url), 'utf8'));
const ROUGHNESS = Object.keys(CYCLES.GGX);
const lum = (px, i) => 0.2126 * px[3 * i] + 0.7152 * px[3 * i + 1] + 0.0722 * px[3 * i + 2];
const meanSe = xs => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return { mean: m, se: Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1) / xs.length) };
};

/** 像素中心离画面中心小于 r 像素的像素下标（Cycles 白炉的读数口径） */
export function discPixels(w, h, r) {
  const out = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x + 0.5 - w / 2) ** 2 + (y + 0.5 - h / 2) ** 2 < r * r) out.push(y * w + x);
  return out;
}

/** 亮度 L 的单面朗伯矩形灯（灯心 center，半边向量 u、v）照 z = 0 上反照率 albedo 的朗伯平面，[-half, half]² 上出射辐亮度的均值（中点求积，双精度；n = 1024 时求积误差在相对 4e-8 以下；256 时近灯是 6.8e-7，与读数的残差同量级） */
export function rectMean({ L, albedo, light: { center: c, u, v }, half, n = 1024 }) {
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => c.map((x, k) => x + a * u[k] + b * v[k]));
  let s = 0;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) s += polygonIrradiance([half * ((2 * i + 1) / n - 1), half * ((2 * j + 1) / n - 1), 0], [0, 0, 1], corners);
  return albedo / Math.PI * L * s / (n * n);
}

// ---------------------------------------------------------------------------------------------------------------
// 场景：写成上游 ThreeRT 的场景模块（默认导出 () => { scene, camera, options }），用上游的 tools/bundle-game.ts 打包

const head = `import { Color, GeometryFunction, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, ProceduralGeometry, ProceduralMesh, RectAreaLight, Scene, SkyColor } from "@threert/scene";`;
// 球心在原点的单位解析球（ThreeRT 的程序化几何函数）。ThreeRT 自带的 proceduralSpheres 用 |o|² − r² 求判别式，相机在 100 m 外时
// 相消误差把交点挪开约 1e-4，比它的射线起点偏移还大，反射光线会从球里面出发；这里先求射线上离球心最近的点再算，误差在 1e-5 以下
const SPHERE = `new ProceduralGeometry(new GeometryFunction("beiming_unit_sphere", { code: \`
    let a = dot(i.d, i.d);
    let b = dot(i.o, i.d) / a;
    let f = i.o - b * i.d;
    let disc = 1.0 - dot(f, f);
    if (disc >= 0.0) {
        let q = sqrt(disc / a);
        var t = -b - q;
        if (t <= i.tmin) { t = -b + q; }
        if (t > i.tmin && t < i.tmax) {
            o.t = t;
            o.normal = i.o + i.d * t;
            o.material = 0u;
        }
    }\` }), [-1, -1, -1, 1, 1, 1])`;
const cam = (pos, fovDeg) => `const c = new PerspectiveCamera(${fovDeg}, 1, 0.01, 10000); c.position.set(${pos}); c.lookAt(0, 0, 0); c.setManualExposure(0); scene.add(c);`;
const opts = (size, native) => `{ name: "level2", width: ${size}, height: ${size}, preset: "cinematic", overrides: { native: ${JSON.stringify({ clampIndirect: 1e30, ...native })} } }`;

/** 白炉：ThreeRT 没有正交相机，用透视相机放在 D 处，过球心那个平面上的半高取 Cycles 正交相机的 1.25。
 *  白炉里一个像素的值只取决于视线对球的碰撞参数 b（入射角 asin b），透视下 b = ρ / sqrt(1 + (ρ/D)²)（ρ 是过球心平面上的位置），
 *  与正交差的是 (ρ/D)² 的二阶小量；读数随 D 的变化由两档 D 实测给出。球是解析球（程序化几何，见 SPHERE），不是网格 */
function furnaceScene({ roughness, compensate, D, metalness = 1, maxBounces, color = 1, ior, specularIntensity }) {
  const physical = ior !== undefined || specularIntensity !== undefined;
  const extra = physical ? `, ior: ${ior ?? 1.5}, specularIntensity: ${specularIntensity ?? 1}` : '';
  return `${head}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 1);
  scene.add(new ProceduralMesh(${SPHERE}, new ${physical ? 'MeshPhysicalMaterial' : 'MeshStandardMaterial'}({ color: new Color().setRGB(${color}, ${color}, ${color}), metalness: ${metalness}, roughness: ${roughness}${extra} })));
  ${cam(`0, 0, ${D}`, (2 * Math.atan(1.25 / D) * 180) / Math.PI)}
  return { scene, camera: c, options: ${opts(128, { energyCompensation: compensate ? 1 : 0, ...(maxBounces && { maxBounces }) })} };
}`;
}

/** 解析场景的几何：z = 0 上反照率 0.5 的朗伯平面（20 m 见方、朝 +z），边长 0.5 m、亮度 10 nits 的方形纯光，
 *  相机在 (0, 0, 3) 正对平面，64×64 像素看平面上 ±0.4 m，取中间 16×16 像素（平面上 ±0.1 m）。相机光轴垂直于平面，
 *  像素到平面是线性映射，像素内均匀抖动，所以区域的像素均值就是平面上那个方块里出射辐亮度的均值；方块对称，灯左右翻转读数不变 */
export const RECT = { L: 10, albedo: 0.5, size: 0.5, image: 64, region: 16, Zc: 3, halfView: 0.4 };
const GEOMS = [{ name: '正对', position: [0, 0, 1] }, { name: '斜向', position: [0.8, 0, 0.9] }];

/** three.js 的 lookAt（灯与相机的 -z 指向目标、上方向 +y）定出的灯面半边向量 */
function lightAxes(position, size) {
  const z = position.map(x => x / Math.hypot(...position));
  const x0 = [z[2], 0, -z[0]], lx = Math.hypot(...x0), x = x0.map(a => a / lx);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  return { center: position, u: x.map(a => a * size / 2), v: y.map(a => a * size / 2) };
}

function rectScene({ position, plate }) {
  const { L, albedo: a, size, image, Zc, halfView } = RECT;
  const k = 1 + (plate ?? 0) / Math.hypot(...position);
  return `${head}
export default function () {
  const scene = new Scene();
  scene.environment = new SkyColor(0xffffff, 0);
  scene.add(new Mesh(new PlaneGeometry(20, 20), new MeshPhysicalMaterial({ color: new Color().setRGB(${a}, ${a}, ${a}), roughness: 1, metalness: 0, specularIntensity: 0 })));
  const r = new RectAreaLight(0xffffff, ${L}, ${size}, ${size});
  r.position.set(${position});
  r.lookAt(0, 0, 0);
  r.card = false;
  scene.add(r);${plate === undefined ? '' : `
  const bk = new Mesh(new PlaneGeometry(0.7, 0.7), new MeshPhysicalMaterial({ color: new Color().setRGB(0, 0, 0), roughness: 1, metalness: 0, specularIntensity: 0 }));
  bk.position.set(${position.map(x => x * k)});
  bk.lookAt(0, 0, 0);
  scene.add(bk);`}
  ${cam(`0, 0, ${Zc}`, (2 * Math.atan(halfView / Zc) * 180) / Math.PI)}
  return { scene, camera: c, options: ${opts(image, { energyCompensation: 0 })} };
}`;
}

/** 把场景源码打成 ThreeRT 的场景包（按内容命名，同一份只打一次） */
export function bundle(name, source) {
  const dir = path.join(WORK, 'scenes');
  fs.mkdirSync(dir, { recursive: true });
  const src = path.join(dir, `${name}.scene.js`), out = path.join(dir, `${name}.js`);
  if (fs.existsSync(out) && fs.existsSync(src) && fs.readFileSync(src, 'utf8') === source) return out;
  fs.writeFileSync(src, source);
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, upstreamNodeArgs(path.join(UPSTREAM, 'tools', 'bundle-game.ts'), [src, '-o', out]), { cwd: UPSTREAM, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => (code === 0 ? resolve(out) : reject(new Error(`打场景包 ${name} 失败：${err}`))));
  });
}

// ---------------------------------------------------------------------------------------------------------------
// 渲染：一个 core-render serve 进程是一个种子（THREERT_SEED 在进程启动时读一次；内核的环境变量沿用上游的名字）

/** 起一个逐行应答的常驻子进程：{ p, lines（标准输出逐行）, close() }；close 关掉它的标准输入、等它退出，交回 { code, signal }
 *  （起不来时是 { error }）。退出的监听一起来就挂上：进程先退出的话 close 事件不会再发一次，等到要关的时候才挂就永远等不到；
 *  往已经退出的进程的管道写会报 EPIPE，没人接就成了未捕获的异常 */
export function lineServer(cmd, args, opts) {
  const p = spawn(cmd, args, opts);
  const gone = new Promise(resolve => {
    p.once('error', error => resolve({ error }));
    p.once('close', (code, signal) => resolve({ code, signal }));
  });
  p.stdin.on('error', () => {});
  const lines = createInterface({ input: p.stdout })[Symbol.asyncIterator]();
  return { p, lines, close: () => { p.stdin.end(); return gone; } };
}

async function serve(bin, seed, env = {}) {
  const { p, lines, close } = lineServer(bin, ['serve', '--presets', PRESETS], { cwd: UPSTREAM, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, THREERT_SEED: String(seed), ...env } });
  let err = '';
  p.stderr.on('data', d => { err = (err + d).slice(-4000); });
  const first = await lines.next();
  if (first.done) throw missing(`core-render serve 没起来（拿不到显卡？）：${err.trim().split('\n').slice(-3).join(' ')}`);
  const adapter = JSON.parse(first.value).adapter;
  let id = 0;
  return {
    adapter,
    async render(game, spp, tag) {
      const hdr = path.join(WORK, 'raw', `${tag}-s${seed}.raw`);
      fs.mkdirSync(path.dirname(hdr), { recursive: true });
      p.stdin.write(`${JSON.stringify({ id: ++id, game, assets: UPSTREAM, out: hdr.replace(/\.raw$/, '.png'), hdr, spp, denoise: false })}\n`);
      const reply = JSON.parse((await lines.next()).value ?? '{"ok":false,"error":"serve 退出了"}');
      if (!reply.ok) throw new Error(`渲染 ${tag} 失败：${reply.error}\n${err}`);
      const buf = fs.readFileSync(hdr);
      return { px: new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4), bytes: buf, w: reply.stats.width, h: reply.stats.height };
    },
    close,
  };
}

/** 每个种子开一个渲染进程，把 jobs（{ game, spp, tag, read(image) → 数 }）各渲一遍，返回 [作业][种子] 的读数 */
export async function renderSeeds(bin, seeds, jobs, env = {}) {
  const out = jobs.map(() => []);
  let adapter;
  for (const seed of seeds) {
    const s = await serve(bin, seed, env);
    adapter = s.adapter;
    try {
      for (const [k, j] of jobs.entries()) out[k].push(j.read(await s.render(j.game, j.spp, j.tag)));
    } finally { await s.close(); }
  }
  return { readings: out, adapter };
}

const FURNACE = { spp: 1024, seeds: [1, 2, 3, 4], D: [100, 30] };
const ANALYTIC = { spp: 4096, seeds: Array.from({ length: 32 }, (_, k) => k + 1) };

export async function furnace(bin, { D = FURNACE.D[0], seeds = FURNACE.seeds, rows = null } = {}) {
  const disc = discPixels(128, 128, CYCLES.image.inner_disc_frac * CYCLES.image.sphere_radius_px);
  const cases = rows ?? ['GGX', 'MULTI_GGX'].flatMap(distribution => ROUGHNESS.map(roughness => ({ distribution, roughness })));
  const jobs = [];
  for (const c of cases) {
    const tag = `furnace-${c.distribution}-r${c.roughness}-D${D}`;
    jobs.push({ tag, spp: FURNACE.spp, game: await bundle(tag, furnaceScene({ roughness: +c.roughness, compensate: c.distribution === 'MULTI_GGX', D })), read: ({ px }) => disc.reduce((s, i) => s + lum(px, i), 0) / disc.length });
  }
  const { readings, adapter } = await renderSeeds(bin, seeds, jobs);
  return {
    adapter,
    rows: cases.map((c, k) => {
      const { mean, se } = meanSe(readings[k]), ref = CYCLES[c.distribution][c.roughness];
      return { ...c, ours: mean, se, cycles: ref, rel: mean / ref - 1 };
    }),
  };
}

export async function analytic(bin, { seeds = ANALYTIC.seeds, geoms = GEOMS } = {}) {
  const { image, region } = RECT, lo = (image - region) / 2;
  const jobs = [];
  for (const g of geoms) {
    const tag = `rect-${g.position.join('_')}${g.plate === undefined ? '' : `-plate${g.plate}`}`;
    jobs.push({
      tag, spp: ANALYTIC.spp, game: await bundle(tag, rectScene(g)),
      read: ({ px, w }) => {
        let s = 0;
        for (let y = lo; y < lo + region; y++) for (let x = lo; x < lo + region; x++) s += lum(px, y * w + x);
        return s / (region * region);
      },
    });
  }
  const { readings } = await renderSeeds(bin, seeds, jobs);
  return geoms.map((g, k) => {
    const { mean, se } = meanSe(readings[k]);
    const exact = rectMean({ L: RECT.L, albedo: RECT.albedo, light: lightAxes(g.position, RECT.size), half: RECT.halfView * region / image });
    return { name: g.name, position: g.position, seeds: seeds.length, spp: ANALYTIC.spp, mean, se, exact, rel: mean / exact - 1, z: (mean - exact) / se };
  });
}

// ── 以下搬自 level3.mjs：种子数与对上 Cycles 的出图参数 ──

export const SEEDS = Array.from({ length: THRESHOLDS.welch.seeds }, (_, k) => k);
// 对上 Cycles：原理化 BSDF 默认的分布是多重散射 GGX（能量补偿开）；总弹射与漫反射、光泽、透射、体积的上限照参考包清单的 bounces，
// 一律加一：清单里是 Cycles 界面上的值，核心的预设与 Cycles 内核同口径（界面值 G：这一类第 G + 1 次散射之后的顶点只收灯）；
// 透明上限（b.transparent）直接对应 Cycles 的 transparent_max_bounce，不加一。
export const MATCH = ({ bounces: b }) => ({ energyCompensation: 1, maxBounces: b.max + 1, maxDiffuseBounces: b.diffuse + 1, maxGlossyBounces: b.glossy + 1, maxTransmissionBounces: b.transmission + 1, ...(b.volume != null ? { maxVolumeBounces: b.volume + 1 } : {}), ...(b.transparent != null ? { maxTransparentBounces: b.transparent } : {}) });

// ── 以下搬自 level4.mjs：负对照、render-pack 出层与能量比 ──

const SHADER = 'path/shaders/shader.wgsl';
const LIGHT = 'path/shaders/light.wgsl';
const AREA = 'shaders/area_light.wgsl';
export const NEGATIVES = [
  { name: '关掉灯光链接', check: 'link', inject: [{ file: LIGHT, from: 'fn light_linked(li: Light, receiver_set: u32) -> bool {\n', to: 'fn light_linked(li: Light, receiver_set: u32) -> bool {\n    return true;\n' }] },
  { name: '材质采样打中矩形纯光不做多重重要性采样（权重取 1）', check: 'l4a', inject: [{ file: LIGHT, from: 'let w = select(power_heuristic(pdf_b, e.pdf), 1.0, (state.flag & PATH_RAY_MIS_SKIP) != 0u);', to: 'let w = 1.0;' }] },
  { name: '阴影射线不做明暗交界线的偏移', check: 'l4a', inject: [{ file: AREA, from: '    if (offset_cutoff > 0.0) {\n      var NL', to: '    if (offset_cutoff > 1e30) {\n      var NL' }] },
  { name: '倒角不起作用（返回着色法线）', check: 'l4-bevel', inject: [{ file: SHADER, from: '    if (radius <= 0.0 || num_samples < 1u) { return (*sd).N; }', to: '    return (*sd).N;' }] },
  { name: '遮蔽恒为 1（没有一条射线被挡）', check: 'l4-ao', inject: [{ file: SHADER, from: '    if (max_dist <= 0.0 || num_samples < 1u) { return 1.0; }', to: '    return 1.0;' }] },
];

const readF32 = (file) => { const b = fs.readFileSync(file); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };

/** 核心按参考包的设置渲一个种子、出层，返回 { layers: { color, 'lightgroup:<名>', 光路通道与表面颜色（要了 --light-paths 时）: RGB 浮点 }, id, coverage, adapter }。
 *  args 接在 render-pack 的参数后面 */
export function renderPasses(bin, packDir, { frame: k, size: [w, h], spp, seed, override, args = [] }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-level4-'));
  try {
    const dir = path.join(tmp, 'passes'), stats = path.join(tmp, 's.json');
    const r = spawnSync(bin, ['render-pack', packDir, '-o', path.join(tmp, 'o.png'), '--passes', dir, '--stats', stats, '--frame', String(k), '--spp', String(spp),
      '--width', String(w), '--height', String(h), '--no-denoise', '--presets', PRESETS, '--override', JSON.stringify({ native: override }), ...args],
    { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, THREERT_SEED: String(seed) } });
    if (r.status !== 0) throw Object.assign(new Error(`render-pack ${path.basename(packDir)} 种子 ${seed} 失败：${r.stderr.trim().split('\n').at(-1)}`), /adapter|GPU|显卡/i.test(r.stderr) ? { missing: 'GPU' } : {});
    const table = JSON.parse(fs.readFileSync(path.join(dir, 'passes.json'), 'utf8'));
    const rgba = readF32(path.join(dir, 'color.f32')), n = w * h, color = new Float32Array(3 * n);
    if (rgba.length !== 4 * n) throw new Error(`color 层的大小不对：${rgba.length} 个数，要 ${4 * n}`);
    for (let i = 0; i < n; i++) { color[3 * i] = rgba[4 * i]; color[3 * i + 1] = rgba[4 * i + 1]; color[3 * i + 2] = rgba[4 * i + 2]; }
    const layers = { color };
    for (const c of table.channels.filter((x) => x.name.startsWith('lightgroup:') || LIGHT_PATHS.includes(x.name))) layers[c.name] = readF32(path.join(dir, `${c.name.replace(':', '-')}.f32`));
    // 光路通道的三层表面颜色不是登记的通道，在通道声明的私有数据里
    for (const [name, file] of Object.entries(table.ext?.['core.surfaceColors'] ?? {})) layers[name] = readF32(path.join(dir, file));
    const s = JSON.parse(fs.readFileSync(stats, 'utf8'));
    return { layers, albedo: readF32(path.join(dir, 'denoiseAlbedo.f32')), normal: readF32(path.join(dir, 'denoiseNormal.f32')), id: new Uint32Array(readF32(path.join(dir, 'objectId.u32')).buffer), adapter: s.adapter ?? s.gpu ?? null };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s; };

/** 能量比：核心各种子的整帧和的均值对收敛图的整帧和；收敛图为 0 时记 null */
export function energyRatio(cores, converged) {
  const ref = sum(converged), core = cores.reduce((a, c) => a + sum(c), 0) / cores.length;
  return ref > 0 ? core / ref : null;
}
