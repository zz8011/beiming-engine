#!/usr/bin/env node
// 北冥 · 光路通道对拍：核心对标准答案机（Blender 5.2.3 Cycles）出的参考包里带光路通道（输出通道契约 3.1、5.11）的取值点。
//   取值点：参考包根目录 coverage.json 里，参考包清单 channels 带光路通道的那些，按（场景包, 帧）一个（同一组指向不同参考包时拒收）。
//   每个取值点核心照参考包的设置出 16 个种子（render-pack --passes --light-paths），参考包清单 channels 里列的每个光路通道过第 3、4 级
//   同样的两道门（阈值只从 beiming/verify/floor-gate.json 读）：
//     floor  核心一个种子对参考包 seed00 的整帧 HDR-FLIP 平均值 ≤ k × 地板。地板参考包里只有 color 的，光路通道拿参考包 seed00 对
//            seed01 的同一个通道现算（第 4 级分灯组的量法），报告里写明是现算的。参考包这一层全黑（地板是 0）时不过门：核心 16 个种子
//            也必须逐位全 0，否则不过
//     welch  核心 16 个种子对参考包 16 个种子
//   只记不判：每个通道的能量比（核心各种子整帧和的均值对参考包收敛图）；口径差。照 Cycles 的合成，color ≈ Σ 三类（直接 + 间接）× 表面颜色 + emission + environment，两侧各算一次：核心取第一个
//   种子（表面颜色读出层目录通道声明 ext 的 core.surfaceColors），参考包取收敛图（要有 diffuseColor、glossyColor、transmissionColor
//   三层，没有就记 null）。记整帧和的相对差与逐像素绝对差的均值对 color 均值之比。
//   负对照：直接光与间接光对调、光泽并进漫反射（在 out/ 下的源码副本里改、另编），每一条都必须判不过（有一个通道两道门里有一道不过）。
//   node beiming/sources/core/chassis/lightpaths.mjs --root <参考包根目录> [--only <场景包名>] [--no-negative] [--out 报告.json]
//   不给 --root 时读 BEIMING_CORE_LADDER_ROOT。
//   漏判：任务表里有、结果表里没有结果的（场景包, 帧），覆盖表或结果表指向、参考包清单却不在的，参考包缺光路通道的（八层都要验），
//   根目录里一个光路取值点都没有的，都记进报告的 missing，有漏的不算全部过。
// 退出码：0 全部过；4 有一项不过或有漏判；3 缺工具链或参考包；2 用法错误。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CliError, defineCommand, isMain, runCli } from '../../../kernel/cli.mjs';
import { readExr } from '../../../../core/comp/exr.mjs';
import { floorGate, welchGate, THRESHOLDS } from '../../../verify/floorgate.mjs';
import { hdrFlip } from '../../../verify/hdrflip.mjs';
import { LIGHT_PATHS } from '../caps.mjs';
import { OUT, buildRenderer, missing } from './build.mjs';
import { MATCH, SEEDS, energyRatio, renderPasses } from './harness.mjs';

const WORK = path.join(OUT, 'lightpaths');
/** 三类闭包：直接光、间接光两个通道与表面颜色那一层的名字 */
export const CLASSES = [
  ['diffuseDirect', 'diffuseIndirect', 'diffuseColor'],
  ['glossyDirect', 'glossyIndirect', 'glossyColor'],
  ['transmissionDirect', 'transmissionIndirect', 'transmissionColor'],
];
export const COLORS = CLASSES.map((c) => c[2]);
const FILM = 'path/shaders/film.wgsl';
export const NEGATIVES = [
  { name: '直接光与间接光对调', inject: [{ file: FILM, from: 'let o = select(1u, 0u, direct);', to: 'let o = select(0u, 1u, direct);' }] },
  { name: '光泽并进漫反射', inject: [{ file: FILM, from: 'film_lp_add(FILM_LP_GLOSSY_DIRECT + o, gw * L);', to: 'film_lp_add(FILM_LP_DIFFUSE_DIRECT + o, gw * L);' }] },
];

const frame = (w, h, data) => ({ width: w, height: h, data, channels: 3 });
const lightPathsOf = (channels) => LIGHT_PATHS.filter((n) => channels.includes(n));

/** 覆盖表的 points；根目录没有 coverage.json 时，从出参考包的任务表 jobs.json（pack、frame、size、points[].id）与结果表
 *  refs-results.jsonl（每行 pack、frame、address；同一包同一帧有多行时取最后一行）拼出同样的字段。
 *  返回 { points, missing }：missing 是任务表里有、结果表里没有结果的 [{ pack, frame, reason }] */
function coveragePoints(root) {
  const file = path.join(root, 'coverage.json');
  if (fs.existsSync(file)) return { points: JSON.parse(fs.readFileSync(file, 'utf8')).points, missing: [] };
  const jobs = path.join(root, 'jobs.json'), results = path.join(root, 'refs-results.jsonl');
  if (!fs.existsSync(jobs) || !fs.existsSync(results)) throw missing(`参考包根目录 ${root} 里没有 coverage.json，也没有 jobs.json 与 refs-results.jsonl`);
  const address = new Map();
  for (const line of fs.readFileSync(results, 'utf8').split('\n').filter((l) => l.trim())) {
    const r = JSON.parse(line);
    address.set(`${r.pack}#${r.frame}`, r.address);
  }
  const lost = [];
  const points = JSON.parse(fs.readFileSync(jobs, 'utf8')).flatMap((j) => {
    const ref = address.get(`${j.pack}#${j.frame}`);
    if (!ref) lost.push({ pack: j.pack, frame: j.frame, reason: 'refs-results.jsonl 里没有这一包这一帧的结果' });
    return ref ? j.points.map((p) => ({ id: p.id, scenePackDir: `scene-packs/${j.pack}`, frame: j.frame, size: j.size, ref })) : [];
  });
  return { points, missing: lost };
}

/** 参考包根目录里带光路通道的取值点：按（场景包, 帧）一个。{ points: [{ ids, pack, frame, size, ref, channels }], missing: [{ pack, frame, reason }] }；
 *  参考包清单不在、或只带了一部分光路通道的取值点判不了，按（场景包, 帧, 参考包）记一次进 missing：每个光路取值点八层都要验，
 *  不由参考包自己说验哪几层。覆盖表里不带光路通道的点是第 3、4 级的，不归这里；从任务表读的根目录是专门的光路参考包，不带的也记漏判 */
export function lightPathPoints(root) {
  const by = new Map();
  const dedicated = !fs.existsSync(path.join(root, 'coverage.json'));
  const { points, missing: lost } = coveragePoints(root);
  const gone = new Set();
  const listedOf = (p) => {
    const manifest = path.join(root, 'refs', p.ref, 'ref.json');
    return fs.existsSync(manifest) ? lightPathsOf(JSON.parse(fs.readFileSync(manifest, 'utf8')).channels ?? []) : null;
  };
  // 覆盖表里一个场景包只要有一帧的参考包带光路通道，这一包的每一帧都是光路取值点：某一帧的参考包退化成只剩 color 也记漏判
  const lightPacks = new Set(points.filter((p) => listedOf(p)?.length).map((p) => path.basename(p.scenePackDir)));
  for (const p of points) {
    const manifest = path.join(root, 'refs', p.ref, 'ref.json');
    const pack = path.basename(p.scenePackDir), key = `${pack}#${p.frame}`;
    if (!fs.existsSync(manifest)) {
      if (!gone.has(`${key}#${p.ref}`)) lost.push({ pack, frame: p.frame, reason: `参考包清单 refs/${p.ref}/ref.json 不在` });
      gone.add(`${key}#${p.ref}`);
      continue;
    }
    const listed = listedOf(p);
    if (!listed.length && !dedicated && !lightPacks.has(pack)) continue;
    const absent = LIGHT_PATHS.filter((n) => !listed.includes(n));
    if (absent.length) {
      if (!gone.has(`${key}#${p.ref}`)) lost.push({ pack, frame: p.frame, reason: `参考包 refs/${p.ref} 缺光路通道：${absent.join('、')}` });
      gone.add(`${key}#${p.ref}`);
      continue;
    }
    const channels = LIGHT_PATHS;
    if (!by.has(key)) by.set(key, { ids: [], pack, frame: p.frame, size: p.size, ref: p.ref, channels });
    const g = by.get(key);
    if (g.ref !== p.ref) throw new Error(`覆盖表里 ${pack} 第 ${p.frame} 帧的取值点指向不同的参考包`);
    g.ids.push(p.id);
  }
  if (!by.size && !lost.length) lost.push({ pack: null, frame: null, reason: '根目录里没有一个带光路通道的取值点' });
  return { points: [...by.values()], missing: lost };
}

/** 参考包：清单、每个种子与收敛图的 color、光路通道与（有的话）三层表面颜色（RGB，行主序） */
export function readLightPathRef(root, address) {
  const dir = path.join(root, 'refs', address);
  const ref = JSON.parse(fs.readFileSync(path.join(dir, 'ref.json'), 'utf8'));
  const names = ['color', ...lightPathsOf(ref.channels ?? [])];
  const load = (name) => {
    const e = readExr(fs.readFileSync(path.join(dir, name)));
    const c = e.channels, n = e.width * e.height, layers = {};
    for (const ch of [...names, ...COLORS]) {
      if (!c[`${ch}.R`]) {
        if (names.includes(ch)) throw new Error(`参考包 ${address} 的 ${name} 里没有 ${ch} 这一层`);
        continue;
      }
      const rgb = new Float32Array(3 * n);
      for (let i = 0; i < n; i++) { rgb[3 * i] = c[`${ch}.R`][i]; rgb[3 * i + 1] = c[`${ch}.G`][i]; rgb[3 * i + 2] = c[`${ch}.B`][i]; }
      layers[ch] = rgb;
    }
    return { w: e.width, h: e.height, layers };
  };
  return { ref, names, seeds: ref.files.filter((f) => /^seed\d+\.exr$/.test(f)).map(load), converged: load('converged.exr') };
}

/** 口径差：Σ 三类（直接 + 间接）× 表面颜色 + emission + environment 对 color。缺哪一层就是 null */
export function composition(layers) {
  const need = [...CLASSES.flat(), 'emission', 'environment', 'color'];
  if (need.some((n) => !layers[n])) return null;
  const c = layers.color;
  let sum = 0, rec = 0, abs = 0;
  for (let i = 0; i < c.length; i++) {
    let r = layers.emission[i] + layers.environment[i];
    for (const [d, ind, col] of CLASSES) r += (layers[d][i] + layers[ind][i]) * layers[col][i];
    sum += c[i];
    rec += r;
    abs += Math.abs(r - c[i]);
  }
  return { rel: sum > 0 ? Math.abs(rec - sum) / sum : null, meanAbsOverMean: sum > 0 ? abs / sum : null };
}

const allZero = (a) => a.every((x) => x === 0);

/** 一个光路通道的两道门；地板拿参考包 seed00 对 seed01 现算 */
export function lightPathGates(w, h, cores, seeds, ref) {
  const fl = hdrFlip(frame(w, h, seeds[0]), frame(w, h, seeds[1])).value;
  const value = hdrFlip(frame(w, h, seeds[0]), frame(w, h, cores[0])).value;
  if (!(fl > 0)) {
    const black = seeds.every(allZero) && cores.every(allZero);
    return { floor: { status: black ? 'black' : 'fail', value, threshold: 0, floor: fl, floorSource: '现算：参考包 seed00 对 seed01；这一层参考包全黑，核心也要全黑' }, welch: null, ok: black };
  }
  const f = floorGate({ pack: { ...ref, floor: { ...ref.floor, seedVsSeedFlipMean: Math.min(fl, 1) } }, value });
  const wg = welchGate(cores.map((c) => frame(w, h, c)), seeds.map((c) => frame(w, h, c)));
  return {
    floor: { status: f.status, value, threshold: f.threshold ?? null, floor: fl, floorSource: '现算：参考包 seed00 对 seed01' },
    welch: { pass: wg.pass, significantRatio: wg.significantRatio, alpha: wg.alpha, flat: wg.pHistogram.flat, testedUnits: wg.testedUnits, equivalentUnits: wg.equivalentUnits },
    ok: f.status === 'pass' && wg.pass,
  };
}

/** 判一个取值点：逐个光路通道两道门，两侧的口径差只记 */
export function judgeLightPaths(root, bin, g, { override } = {}) {
  const cyc = readLightPathRef(root, g.ref);
  const { ref } = cyc;
  if (cyc.seeds.length !== SEEDS.length) throw new Error(`${g.pack} 的参考包有 ${cyc.seeds.length} 个种子，要 ${SEEDS.length} 个`);
  const packDir = path.join(root, 'scene-packs', g.pack);
  const [w, h] = g.size;
  const runs = SEEDS.map((seed) => renderPasses(bin, packDir, { frame: g.frame, size: g.size, spp: ref.samples, seed, override: override ?? MATCH(ref), args: ['--light-paths'] }));
  const channels = g.channels.map((name) => {
    if (!runs[0].layers[name]) throw new Error(`${g.pack}：核心没有出 ${name} 这一层`);
    const cores = runs.map((r) => r.layers[name]);
    // 能量比只记：核心各种子整帧和的均值对参考包收敛图的整帧和（第 4 级的量法），收敛图这一层为 0 时是 null
    return { name, ...lightPathGates(w, h, cores, cyc.seeds.map((s) => s.layers[name]), ref), energyRatio: energyRatio(cores, cyc.converged.layers[name]) };
  });
  return {
    ids: g.ids, pack: g.pack, frame: g.frame, ref: g.ref, adapter: runs[0].adapter, spp: ref.samples, size: g.size, channels,
    composition: { core: composition(runs[0].layers), oracle: composition(cyc.converged.layers) },
    ok: channels.every((c) => c.ok),
  };
}

export async function runLightPaths({ root, only, negative = true, log = () => {} }) {
  if (!root) throw missing('参考包根目录（--root 或 BEIMING_CORE_LADDER_ROOT）');
  const all = lightPathPoints(root);
  const points = all.points.filter((g) => !only || g.pack === only), lost = all.missing.filter((m) => !only || m.pack === only);
  if (!points.length && !lost.length) lost.push({ pack: only ?? null, frame: null, reason: only ? `没有带光路通道的场景包 ${only}` : '根目录里没有一个带光路通道的取值点' });
  if (!points.length) return { format: 'beiming.core.lightpaths/1', k: THRESHOLDS.k, alpha: THRESHOLDS.welch.alpha, seeds: SEEDS.length, adapter: null, rows: [], negatives: [], missing: lost, ok: false };
  const { bin } = buildRenderer();
  const rows = [];
  for (const g of points) {
    log(`光路通道 ${g.pack} 第 ${g.frame} 帧：${g.channels.length} 个通道，${SEEDS.length} 个种子`);
    rows.push(judgeLightPaths(root, bin, g));
  }
  const negatives = [];
  if (negative && !only) {
    for (const n of NEGATIVES) {
      log(`负对照：${n.name}`);
      const b = buildRenderer({ inject: n.inject }).bin;
      const detail = points.map((g) => { const r = judgeLightPaths(root, b, g); return { pack: g.pack, frame: g.frame, ok: r.ok, channels: r.channels.map((c) => ({ name: c.name, floor: c.floor.status, welch: c.welch?.pass ?? null })) }; });
      negatives.push({ name: n.name, caught: detail.some((d) => !d.ok), detail });
    }
  }
  return {
    format: 'beiming.core.lightpaths/1', k: THRESHOLDS.k, alpha: THRESHOLDS.welch.alpha, seeds: SEEDS.length, adapter: rows[0]?.adapter ?? null,
    rows, negatives, missing: lost, ok: rows.every((r) => r.ok) && negatives.every((n) => n.caught) && !lost.length,
  };
}

export const command = defineCommand({
  name: 'chassis-lightpaths',
  summary: '光路通道对拍：核心 16 个种子对标准答案机的参考包，逐个光路通道过两道门，口径差只记，加两条负对照',
  usage: ['node beiming/sources/core/chassis/lightpaths.mjs --root <参考包根目录> [--only <场景包名>] [--no-negative] [--out 报告.json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '参考包根目录（coverage.json、scene-packs/、refs/）；默认读 BEIMING_CORE_LADDER_ROOT' },
    only: { type: 'string', arg: '<场景包名>', describe: '只判这一包（不跑负对照）' },
    'no-negative': { type: 'boolean', describe: '不跑负对照' },
    out: { type: 'string', arg: '<文件>', describe: '报告写到哪里（默认 out/chassis/lightpaths/report.json）' },
  },
  exitCodes: { 0: '全部过', 2: '用法错误', 3: '缺工具链或参考包', 4: '有一项不过' },
  async run(ctx) {
    let report;
    try {
      report = await runLightPaths({ root: ctx.opts.root ?? process.env.BEIMING_CORE_LADDER_ROOT, only: ctx.opts.only, negative: !ctx.opts['no-negative'], log: (s) => ctx.log.info(s) });
    } catch (e) {
      if (e.missing) throw new CliError('env.chassis-toolchain', `缺：${e.missing}`, '参考包由标准答案机出，不在仓库里；要 cargo 与能跑 wgpu 的显卡');
      throw e;
    }
    const file = path.resolve(ctx.opts.out ?? path.join(WORK, 'report.json'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    const pct = (x) => (x === null || x === undefined ? '—' : `${(x * 100).toFixed(3)}%`);
    for (const r of report.rows) {
      const ch = r.channels.map((c) => `${c.name} FLIP ${c.floor.value.toExponential(2)}/${c.floor.threshold?.toExponential(2) ?? '—'}${c.floor.status === 'pass' ? '' : `（${c.floor.status}）`}${c.welch ? ` Welch ${c.welch.significantRatio.toExponential(1)}${c.welch.pass ? '' : '✗'}` : ''} 能量比 ${c.energyRatio?.toFixed(4) ?? '—'}`).join('；');
      ctx.out(`${r.ok ? '✓' : '✗'} ${r.pack}#${r.frame}  ${ch}  口径差（只记）核心 ${pct(r.composition.core?.rel)}，参考包 ${pct(r.composition.oracle?.rel)}`);
    }
    for (const n of report.negatives) ctx.out(`${n.caught ? '✓' : '✗'} 负对照 ${n.name}：${n.caught ? '判得出' : '判不出'}`);
    for (const m of report.missing) ctx.out(`✗ 漏判 ${m.pack}#${m.frame}：${m.reason}`);
    ctx.out(`报告：${file}`);
    return { data: report, outputs: [{ path: file, kind: 'report' }], ...(!report.ok && { error: { code: 'contract.chassis-lightpaths', message: report.missing.length ? `光路通道对拍有不过的项或漏判（漏 ${report.missing.length} 个）` : '光路通道对拍有不过的项', hint: `明细见 ${file}` } }) };
  },
});

if (isMain(import.meta.url)) await runCli(command);
