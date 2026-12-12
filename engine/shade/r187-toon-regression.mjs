// 北冥引擎 · 卡通着色回归对拍执行器：three r187 对 r170 金标准，在无头 Chrome WebGL2 上实渲、读回像素、算 PSNR 过门。
// 双装时对实时和冻结的 r170 分别判门；单装时只渲根 three 的 r187，以冻结 r170 为参照。
// 彩色与法线 / ID 通道各比整帧与四个子区；负对照（大幅扰动）与逐特性消融（只关一项特性）都在 r187 上改坏后再对 r170 金标准，
// 前者必须明显跌破门限、后者必须过不了门，证明这道门分得出差别、每项特性都在画面里。
// 静态服务与浏览器启动用渲染器的同一套（engine/render/lib：BEIMING_CHROME / BEIMING_ANGLE 照常生效）。
//
// 另有三道不靠「两版互比」的核对：两页实报的 three 版本必须是 170 / 187；拼图里的四个法线 / ID 子区各对一张单独渲的参照并含预期的物体 / 实例 ID；
// r170 这边再对一份冻结的金标准（r187-toon-regression.golden.mjs：改动前的着色器摘要与缩略图），两版一起漂移时靠它报出来。
//
//   node engine/shade/r187-toon-regression.mjs [--write] [--json] [--frames <目录>] [--freeze <基线提交>]
//       --write 把结果写进 docs/quality/r187-toon-regression.{json,md}；
//       退出码 0 过门、1 没过、2 参数写错、3 环境不对（没有浏览器、没装 r187，或两页的 three 不是 170 / 187：env.three-revision-mismatch）
//       --freeze <基线提交> 用这次的 r170 结果重写冻结的金标准 r187-toon-regression.golden.json（只在有意改画面并按 POLICY 审批之后；不做对拍判定）
//       --frames <目录> 把读回的像素存成裸 RGBA8（自下而上；base 是整帧 640×480，变体与 idref 是一个子区 320×240），排查差异时看图：
//           ffmpeg -f rawvideo -pix_fmt rgba -s 640x480 -i golden-base-color.rgba -vf vflip -frames:v 1 golden.png
//   过门 = PSNR ≥ 50 dB、差 > 1 级的像素 ≤ 0.1%、差 > 5 级的像素 ≤ 0.1% 三项都满足（只看 PSNR 时，占画面很小的特性整项坏掉也过得去）；按未舍入的读数判，
//       报告里的读数向不利的一边取整（PSNR 向下取两位、占比向上取六位），不会出现「写着 50 却没过」
//   runR187ToonRegression({ builds }) → { skipped } | { error, revisions, overallPass: false }
//       | { revisions, platform, gate, cases, layoutChecks, goldenAnchor, negativeControls, ablations, consoleWarnings, unknownRevisionWarnings, overallPass, frames }
//       builds：覆盖页面里 three 的构建路径（测试用：把 187 指到 r170 的构建，验证错版报 error）
//       layoutChecks：两版各四条，拼图里的法线 / ID 子区对独立参照：RGB 法线过门且最大差 ≤ 1 级，alpha（物体 / 实例 ID）逐像素相同（alphaDiffCount = 0），
//           预期的 ID 本值都在（idsExpected / idsMissing，不接受差 1 级的值）
//       goldenAnchor：r170 对冻结金标准（checkGolden 的返回值）
//       frames：读回的原始像素（Buffer，不进报告）
//       consoleWarnings：r170 / r187 两页的控制台告警与报错（应为空）；unknownRevisionWarnings：把版本号改成 999 的那一页收到的告警（应有版本告警）
//       skipped 以环境码开头（SKIP_CODES：env.playwright-missing / env.browser-launch / env.three-r187-missing），调用方据此显式跳过
//   judgeToonRegression({ revisions, platform, frames, consoleWarnings, unknownRevisionWarnings }) → 同上但不带 frames：对读回的像素重判一遍，不启动浏览器
//   compareFrames(a, b, { width, region, channels, minPsnrDb = 50, maxFracGt1 = 0.001, maxFracGt5 = 0.001 }) → { psnrDb, exactMatch, maxAbsDiff, fracGt1, fracGt5, pass }
//       PSNR 按区域内全部像素、channels 个通道合并算；逐字节相同记 99 并带 exactMatch: true（有差时最高记 98.99，不与它混）；frac* 是任一通道差 > 1 / > 5 级的像素占比；
//       读数都不舍入，pass 就是用它们判的门：psnrDb ≥ minPsnrDb、fracGt1 ≤ maxFracGt1、fracGt5 ≤ maxFracGt5 三项都满足
import fs from 'node:fs';
import process from 'node:process';   // eslint 把 engine/ 下的 .mjs 当浏览器端，Node 全局显式导入
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isMain } from '../../tools/lib/cli.mjs';
import { loadReference } from '../../tools/baseline/regression-reference.mjs';
import { createServer } from '../render/lib/server.mjs';
import { launchBrowser, defaultAngle } from '../render/lib/gpu.mjs';
import { QW, QH, REGIONS, VARIANTS } from './r187-toon-regression.scene.mjs';
import { checkGolden, freezeGolden, sampleDigests } from './r187-toon-regression.golden.mjs';

export const TOON_PSNR_GATE_DB = 50;       // 过门：r187 对 r170 每一项 PSNR ≥ 50 dB（契约下限 45 dB；实测十二项逐字节相同，收紧到 50）……
export const TOON_MAX_FRAC_GT1 = 0.001;    // ……且任一通道差 > 1 级的像素不超过 0.1%……
export const TOON_MAX_FRAC_GT5 = 0.001;    // ……且差 > 5 级的像素不超过 0.1%（三项都可以按次传入更紧的值）
export const NEGATIVE_MAX_PSNR_DB = 35;    // 负对照：必须 < 35 dB
export const SKIP_CODES = ['env.playwright-missing', 'env.browser-launch', 'env.three-r187-missing'];

// 软件渲染（SwiftShader）下 Chrome 对本执行器自己的 readPixels 报的驱动性能提示，与 three / engine 无关，不算告警；别的告警与报错一条不放
const READBACK_STALL = /GL Driver Message \(OpenGL, Performance, [^)]*\): GPU stall due to ReadPixels/;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CORE = 'build/three.module.js', ADDONS = 'examples/jsm/', PROBE = 'postprocessing/OutputPass.js';
const SHIM = '/__s5__/three-r999.js';
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function toonTopology(root = ROOT) {
  const manifest = readJson(path.join(root, 'package.json')), lock = readJson(path.join(root, 'package-lock.json')).packages;
  const version = manifest.dependencies.three, dual = version === '0.170.0';
  function requirePin(condition, name) {
    if (!condition) throw new Error(`env.three-topology：${name} 的声明、锁或安装不符合 ${dual ? '双装' : '单装'} 契约`);
  }
  requirePin(dual || version === '0.187.0', 'three');
  for (const [name, installed, pin] of [['three', version, version], ['three-webgpu', '0.187.0', dual ? 'npm:three@0.187.0' : undefined]]) {
    const rel = `node_modules/${name}`, dir = path.join(root, rel);
    for (const declarations of [manifest, lock?.['']]) {
      const pins = ['dependencies', 'optionalDependencies', 'devDependencies'].flatMap(group =>
        Object.hasOwn(declarations?.[group] ?? {}, name) ? [declarations[group][name]] : []);
      requirePin(pin ? pins.length === 1 && pins[0] === pin : pins.length === 0, name);
    }
    if (!pin) {
      requirePin(!Object.hasOwn(lock, rel) && !fs.lstatSync(dir, { throwIfNoEntry: false }), name);
      continue;
    }
    requirePin(lock?.[rel]?.version === installed && (lock[rel].name ?? name) === 'three', name);
    const pkg = readJson(path.join(dir, 'package.json'));
    requirePin(pkg.name === 'three' && pkg.version === installed && fs.statSync(path.join(dir, CORE)).isFile(), name);
  }
  return dual ? 'dual' : 'single';
}

const pageHtml = (build, names) => `<!doctype html><html><head><meta charset="utf-8">
<script type="importmap">${JSON.stringify({ imports: { three: build.three, 'three/addons/': build.addons } })}</script>
<script>
window.addEventListener('error', e => { window.RESULT ??= { error: String(e.message || e) }; });
window.addEventListener('unhandledrejection', e => { window.RESULT ??= { error: String(e.reason && e.reason.stack || e.reason) }; });
</script>
</head><body style="margin:0;background:#000"><script type="module">
let revision;
try {
  revision = (await import('three')).REVISION;
  await import('three/addons/${PROBE}');
  ${build.direct ? `await import(${JSON.stringify(build.direct)});` : ''}
  await import('/engine/shade/patch.js');
  ${names.length ? `const { renderSuite } = await import('/engine/shade/r187-toon-regression.scene.mjs');
  const result = renderSuite(${JSON.stringify(names)});
  ${names.length > 1 ? `result.samples = (await import('/engine/shade/r187-toon-regression.golden.mjs')).materialSamples();` : ''}
  window.RESULT = result;` : 'window.RESULT = { revision, frames: {} };'}
} catch (error) { window.RESULT = { revision, error: String(error) }; }
</script></body></html>`;

export function compareFrames(a, b, { width, region, channels = 3, minPsnrDb = TOON_PSNR_GATE_DB, maxFracGt1 = TOON_MAX_FRAC_GT1, maxFracGt5 = TOON_MAX_FRAC_GT5 }) {
  if (![width, channels, region.x, region.y, region.w, region.h].every(Number.isSafeInteger) ||
      width < 1 || channels < 1 || channels > 4 || region.x < 0 || region.y < 0 || region.w < 1 || region.h < 1 ||
      a.length !== b.length || a.length % (width * 4) || region.x + region.w > width || region.y + region.h > a.length / (width * 4))
    throw new RangeError('contract.toon-frame：读回缓冲或区域尺寸不符');
  let se = 0, max = 0, gt1 = 0, gt5 = 0;
  for (let y = region.y; y < region.y + region.h; y++) for (let x = region.x; x < region.x + region.w; x++) {
    let worst = 0;
    for (let c = 0, i = (y * width + x) * 4; c < channels; c++) { const d = Math.abs(a[i + c] - b[i + c]); se += d * d; if (d > worst) worst = d; }
    if (worst > max) max = worst; if (worst > 1) gt1++; if (worst > 5) gt5++;
  }
  const n = region.w * region.h, psnrDb = se === 0 ? 99 : Math.min(98.99, 10 * Math.log10(255 * 255 * n * channels / se));
  return { psnrDb, exactMatch: se === 0, maxAbsDiff: max, fracGt1: gt1 / n, fracGt5: gt5 / n, pass: psnrDb >= minPsnrDb && gt1 / n <= maxFracGt1 && gt5 / n <= maxFracGt5 };
}
// 进报告的读数：向不利的一边取整（判门在 compareFrames 里用未舍入的值做完了）
const up6 = v => Math.ceil(v * 1e6) / 1e6, shown = m => ({ ...m, psnrDb: Math.floor(m.psnrDb * 100) / 100, fracGt1: up6(m.fracGt1), fracGt5: up6(m.fracGt5) });
const revisionError = r => r.golden === '170' && r.candidate === '187' ? null
  : `env.three-revision-mismatch：r170 参照实报 r${r.golden}、r187 候选页实报 r${r.candidate}`;
// 法线 / ID 通道 alpha 里的物体 / 实例 ID（toon.js 的 passGlsl 同一条公式）
const idByte = (id, inst) => Math.round(255 * ((id * 0.7548776662 + inst * 0.5698402910 + 0.137) % 1));

function modulePath(pathname) {
  let segments;
  try { segments = decodeURIComponent(pathname).split('/').filter(Boolean); }
  catch { return `invalid-url: ${pathname}`; }
  const [dir, pkg, ...rest] = segments;
  if (dir?.toLowerCase() !== 'node_modules') return null;
  return '/' + ['node_modules', pkg?.toLowerCase(), ...rest].join('/');
}

function within(root, file) {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function trackToonModules(server, base, prefix) {
  const requests = new Set(), origin = new URL(base).origin;
  const modulesRoot = fs.realpathSync(path.join(server.root, 'node_modules'));
  const packageRoot = fs.realpathSync(path.join(server.root, prefix));
  const stop = server.onRequest(({ url, status, file }) => {
    if (!file || (status !== 200 && status !== 206) || within(packageRoot, file)) return;
    const pathname = url.split(/[?#]/, 1)[0];
    if (within(modulesRoot, file) || modulePath(pathname)) requests.add(`outside-package: ${pathname}`);
  });
  return {
    stop,
    request(href) {
      const url = new URL(href);
      // 真实 Chromium 不为 data: 内联模块触发 page.on('request')，这里只收网络模块；
      // 非 http(s) 方案（data:/blob:/file: 等）统一记 scheme，避免 origin 为 "null" 时拼出 null<pathname>。
      if (url.protocol !== 'http:' && url.protocol !== 'https:') { requests.add(`non-http:${url.protocol}`); return; }
      const load = url.origin === origin ? modulePath(url.pathname) : url.origin + url.pathname;
      if (load !== null) requests.add(load);
    },
    result() {
      const moduleLoads = [...requests].sort();
      const pass = requests.has(prefix + CORE) && requests.has(prefix + ADDONS + PROBE) && moduleLoads.every(url => url.startsWith(prefix));
      return { moduleLoads, pass };
    },
  };
}

async function shoot(browser, server, base, rev, names, warnings, prefix) {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
  let modules;
  try {
    modules = trackToonModules(server, base, prefix);
    page.on('request', request => modules.request(request.url()));
    page.on('console', m => { if ((m.type() === 'error' || m.type() === 'warning') && !READBACK_STALL.test(m.text())) warnings.push(`r${rev}: ${m.text().slice(0, 240)}`); });
    await page.goto(`${base}__s5__/${rev}?v=${names.join(',')}`, { waitUntil: 'commit' });
    await page.waitForFunction(() => window.RESULT !== undefined, null, { timeout: 300000 });   // 软件渲染（CI 的 SwiftShader）下编译着色器慢
    const r = await page.evaluate(() => window.RESULT);
    const { moduleLoads, pass } = modules.result();
    r.moduleLoads = moduleLoads;
    if (r.revision !== String(rev) || !pass) {
      return { ...r, error: `env.three-revision-mismatch：r${rev} 页实报 r${r.revision}，模块请求 ${r.moduleLoads.join(', ')}` };
    }
    if (r.error) throw new Error(`r${rev} 页面出错：${r.error}`);
    for (const f of Object.values(r.frames)) for (const k of Object.keys(f)) f[k] = Buffer.from(f[k], 'base64');
    return r;
  } finally { modules?.stop(); await page.close(); }
}

export async function runR187ToonRegression({ builds, manifestPath } = {}) {
  const topology = toonTopology(), dual = topology === 'dual', reference = loadReference(manifestPath);
  const candidate = `/node_modules/${dual ? 'three-webgpu' : 'three'}/`;
  const prefixes = { 170: '/node_modules/three/', 187: candidate, 999: candidate };
  const build = rev => {
    const override = builds?.[rev], prefix = prefixes[rev];
    return { three: rev === '999' ? SHIM : prefix + CORE, addons: prefix + ADDONS,
      ...(typeof override === 'string' ? { three: override } : override) };
  };
  const server = createServer({ root: ROOT, middleware: (req, res, { done }) => {
    if (req.url === SHIM) { done(200, { 'Content-Type': 'text/javascript; charset=utf-8' }, `export * from '${candidate + CORE}';\nexport const REVISION = '999';`); return true; }
    const m = /^\/__s5__\/(170|187|999)\?v=([\w,-]*)$/.exec(req.url);
    if (!m || (!dual && m[1] === '170')) return false;
    done(200, { 'Content-Type': 'text/html; charset=utf-8' }, pageHtml(build(m[1]), m[2].split(',').filter(Boolean)));
    return true;
  } });
  const warnings = [], unknown = [];
  let browser;
  try {
    try { browser = await launchBrowser(); } catch (e) { if (dual && SKIP_CODES.includes(e.code)) return { skipped: `${e.code}：${e.message}` }; throw e; }
    const { url } = await server.listen(0);
    const capture = (rev, names) => shoot(browser, server, url, rev, names, rev === 999 ? unknown : warnings, prefixes[rev]);
    const offline = { revision: reference.manifest.revision, gpu: reference.manifest.platform.webglRenderer, frames: reference.toon.frames, moduleLoads: [] };
    const moduleLoads = {};
    let golden, cand, revisions;
    for (const phase of ['probe', 'render']) {
      golden = dual ? await capture(170, phase === 'probe' ? [] : ['base']) : offline;
      cand = await capture(187, phase === 'probe' ? [] : Object.keys(VARIANTS));
      revisions = { golden: golden.revision, candidate: cand.revision };
      moduleLoads[phase] = { golden: golden.moduleLoads, candidate: cand.moduleLoads };
      const error = golden.error || cand.error;
      if (error) return { topology, error, revisions, moduleLoads, overallPass: false };
    }
    const warn = await capture(999, []);
    moduleLoads.unknown = warn.moduleLoads;
    if (warn.error) return { topology, error: warn.error, revisions, moduleLoads, overallPass: false };
    const frames = { golden: golden.frames, candidate: cand.frames };
    const evidence = { topology, referenceCommit: reference.manifest.sourceCommit, candidateDigests: sampleDigests(cand.samples, cand.revision), moduleLoads };
    const platform = { os: process.platform, arch: process.arch, node: process.version, chrome: browser.version(), angle: defaultAngle(), webglRenderer: cand.gpu, webglRendererGolden: golden.gpu };
    return { ...evidence, ...judgeToonRegression({ ...evidence, revisions, platform, frames, consoleWarnings: warnings, unknownRevisionWarnings: unknown }, reference), frames };
  } finally { try { await browser?.close(); } finally { await server.close(); } }
}

// 判定与实渲分开：只看读回的像素与两页的自报，不碰浏览器（测试里改坏读回的像素再判一遍）
const sameBytes = (a, b) => a === b || (!!a && !!b && a.length === b.length && Buffer.from(a).equals(b));
// 单装时 golden 帧就是冻结参照：按字节值判断是否同一份参照（不依赖对象引用），Buffer / Uint8Array 副本重判也不会多包一层
// frozenOracle。键存在性用 hasOwn 比对：缺键合成出的 undefined 会让 sameBytes(undefined, undefined) 误判相等。
export function sameGoldenFrames(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const sameSlot = (x, y, k) => Object.hasOwn(x ?? {}, k) === Object.hasOwn(y ?? {}, k) && sameBytes(x?.[k], y?.[k]);
  if (!sameSlot(a.base, b.base, 'color') || !sameSlot(a.base, b.base, 'id')) return false;
  const ka = Object.keys(a.idref ?? {}), kb = Object.keys(b.idref ?? {});
  return ka.length === kb.length && ka.every(k => Object.hasOwn(b.idref ?? {}, k) && sameBytes(a.idref[k], b.idref[k]));
}
export function judgeToonRegression(input, reference) {
  const legacy = () => judgePair(input, checkGolden(input.frames.golden.base.color, QW * 2));
  const topology = input.topology ?? toonTopology();
  if (input.topology === undefined && reference === undefined && topology === 'dual') return legacy();
  if (!['dual', 'single'].includes(topology)) throw new Error(`env.three-topology：${topology}`);
  const oracle = (reference ?? loadReference()).toon;
  const anchor = checkGolden(input.frames.candidate.base.color, QW * 2, oracle, input.candidateDigests);
  const frozenOracle = judgePair({ ...input, frames: { golden: oracle.frames, candidate: input.frames.candidate } }, anchor);
  if (topology === 'single') {
    if (sameGoldenFrames(input.frames.golden, oracle.frames)) return frozenOracle;
    const primary = judgePair(input, anchor);
    return { ...primary, frozenOracle, overallPass: primary.overallPass && frozenOracle.overallPass };
  }
  const primary = topology === 'dual' ? legacy() : judgePair(input, anchor);
  return { ...primary, frozenOracle, overallPass: primary.overallPass && frozenOracle.overallPass };
}

function judgePair({ revisions, platform, frames, consoleWarnings, unknownRevisionWarnings }, goldenAnchor) {
  const variantNames = Object.keys(VARIANTS).filter(n => n !== 'base');
  const W = QW * 2, full = { x: 0, y: 0, w: W, h: QH * 2 }, sub = { x: 0, y: 0, w: QW, h: QH }, G = frames.golden.base, K = frames.candidate.base;
  const regionOf = id => { const r = REGIONS.find(q => q.id === id); return { x: r.x, y: r.y, w: QW, h: QH }; };
  const crop = (buf, r) => { const out = Buffer.alloc(QW * QH * 4); for (let y = 0; y < QH; y++) buf.copy(out, y * QW * 4, ((r.y + y) * W + r.x) * 4, ((r.y + y) * W + r.x + QW) * 4); return out; };
  const compareId = (reference, candidate, width, region) => {
    const metrics = compareFrames(reference, candidate, { width, region, channels: 4 });
    let alphaDiffCount = 0;
    for (let y = region.y; y < region.y + region.h; y++) for (let x = region.x; x < region.x + region.w; x++) {
      const offset = (y * width + x) * 4 + 3;
      if (reference[offset] !== candidate[offset]) alphaDiffCount++;
    }
    return { ...metrics, alphaDiffCount, pass: metrics.pass && alphaDiffCount === 0 };
  };
  const gate = (id, what, m) => ({ id, what, ...shown(m) });
  const cases = [
    gate('frame', '彩色整帧（2 × 2 子区）', compareFrames(G.color, K.color, { width: W, region: full })),
    ...REGIONS.map(r => gate(r.id, '彩色子区', compareFrames(G.color, K.color, { width: W, region: regionOf(r.id) }))),
    gate('id-frame', '法线 + 物体 / 实例 ID 通道整帧（uToonPass = 1，RGBA 四通道）', compareId(G.id, K.id, W, full)),
    ...REGIONS.map(r => gate('id:' + r.id, '法线 / ID 通道子区', compareId(G.id, K.id, W, regionOf(r.id)))),
  ];
  // 变体只读回它所属的子区：与金标准同一子区（彩色或法线 / ID 通道）比
  const versus = n => {
    const v = VARIANTS[n], id = v.pass === 'id', ref = crop(id ? G.id : G.color, regionOf(v.region)), actual = frames.candidate[n].crop;
    const m = id && v.kind === 'identity' ? compareId(ref, actual, QW, sub) : compareFrames(ref, actual, { width: QW, region: sub, channels: id ? 4 : 3 });
    return { id: n, what: v.what, region: v.region, ...shown(m), caught: v.kind === 'negative' ? m.psnrDb < NEGATIVE_MAX_PSNR_DB : !m.pass };
  };
  const of = kind => variantNames.filter(n => VARIANTS[n].kind === kind).map(versus);
  const negativeControls = of('negative'), ablations = of('ablation');
  cases.push(...of('identity').map(({ region, caught, ...m }) => m));
  // 拼图布局：每个法线 / ID 子区对一张单独渲的参照，两类通道分开判。
  // RGB 法线过门且最大差 ≤ 1 级：SwiftShader 上全等，macOS Metal 上实例化那个子区实测有 2 个字节（法线的 z 分量）差 1 级。
  // alpha 是离散的物体 / 实例 ID，不留容差：与参照逐像素相同（两种后端实测都是 0 个不同），预期的每个 ID 本值各占 16 个像素以上（差 1 级是另一个 ID）
  const layoutChecks = [['r170', frames.golden], ['r187', frames.candidate]].flatMap(([tag, side]) => REGIONS.map(r => {
    const tile = crop(side.base.id, r), ref = side.idref[r.id], m = compareFrames(tile, ref, { width: QW, region: sub });
    const area = new Map(); let alphaDiffCount = 0;
    for (let i = 3; i < tile.length; i += 4) { area.set(tile[i], (area.get(tile[i]) ?? 0) + 1); if (tile[i] !== ref[i]) alphaDiffCount++; }
    const want = r.ids.flatMap(([id, n]) => Array.from({ length: n }, (_, i) => idByte(id, i)));
    const idsMissing = want.filter(b => !(area.get(b) >= 16));
    return { id: `${tag}:${r.id}`, what: '拼图里的法线 / ID 子区对单独渲的参照（读数是 RGB 法线）', ...shown(m), alphaDiffCount, idsExpected: want.length, idsMissing, pass: m.pass && m.maxAbsDiff <= 1 && alphaDiffCount === 0 && idsMissing.length === 0 };
  }));
  return {
    revisions, platform,
    gate: { minPsnrDb: TOON_PSNR_GATE_DB, maxFracGt1: TOON_MAX_FRAC_GT1, maxFracGt5: TOON_MAX_FRAC_GT5, negativeMaxPsnrDb: NEGATIVE_MAX_PSNR_DB, frame: { width: W, height: QH * 2 }, region: { width: QW, height: QH } },
    cases, layoutChecks, goldenAnchor, negativeControls, ablations, consoleWarnings, unknownRevisionWarnings,
    overallPass: !revisionError(revisions) && consoleWarnings.length === 0 && unknownRevisionWarnings.length === 1 &&
      unknownRevisionWarnings[0].includes('engine/shade 只在 three r170 / r187 上对拍过，当前 r999：锚点不匹配时会直接报错') &&
      [...cases, ...layoutChecks].every(c => c.pass) && goldenAnchor.pass && [...negativeControls, ...ablations].every(n => n.caught),
  };
}

// 逐行比对 three@0.170.0 与 three@0.187.0 的 MeshToonMaterial / MeshDepthMaterial / 平行光阴影着色器后的结论（读数是本执行器实测）
const NOTES = [
  '投影采样核（唯一会改变画面的差异）：r187 删掉了 PCFSoftShadowMap，PCFShadowMap 改成深度纹理 + 硬件比较采样（sampler2DShadow）+ 按屏幕像素旋转的 5 点 Vogel 圆盘，投影边缘带屏幕空间抖动。`quantizeShadow` 在 r187 下把这段换回 r170 PCFSoftShadowMap 的确定性 3 × 3 双线性核（取样点落在纹素中心，硬件比较在那里等于单个纹素的 step）。不换核时过不了门：开发时临时关掉换核、在 macOS Metal 上量过一次，投影所在的两个子区只有 36 到 39 dB（一次性实验的读数，本执行器不复现它；要复现就把 `quantizeShadow` 里换核那一支临时关掉再跑）。',
  '软阴影类型：r187 下把 `renderer.shadowMap.type` 设成 PCFSoftShadowMap 会被 three 退回 PCFShadowMap 并告警；标定场景在 r187 下直接设 PCFShadowMap，两版都没有告警。`engine/stage/film.js` 的 `createFilm` 默认值仍写死 PCFSoftShadowMap（不在本次改动范围），整条出片链切到 r187 时要跟着改成 PCFShadowMap。',
  '版本告警：`engine/shade` 以前只认 r170，在 r187 下每次加载都告警；现在 r170 / r187 都不告警，别的版本照旧告警（对拍时另开一页把 r187 的版本号改成 999 实测，告警在）；着色器锚点缺失时两版都直接抛错。',
  '不影响卡通着色的差异：meshtoon 片元去掉了 `#include <packing>`（卡通栈不用其中的函数）；`lights_fragment_begin` / `lights_fragment_end` 多了 SunLight、光照探针网格、Lambert / Phong 的 IBL，MeshToonMaterial 都不走（卡通合成只取第一盏平行光的方向与投影，颜色全按参数给定，没有光照衰减参与）；`color_fragment` 把顶点色与带 alpha 的顶点色合成一支，实例色结果相同；`common` 把 `inverseTransformDirection` 改名并留了同义宏；深度材质多了反向深度分支，默认不开。',
  '阴影深度：r170 把深度打包进 RGBA8 颜色纹理，r187 直接用深度纹理；带顶点形变的 `makeDepthMaterial` 两版都照常生效（r187 只用它的顶点形变，片元输出不再被读）。',
  '没有覆盖的：r170 的 PCFShadowMap（17 点核）在 r187 下没有等价物，r187 的 PCF 一律按上面的软阴影核出；VSMShadowMap、点光源与聚光灯投影、translucent / noId 材质、three 自带的非卡通材质不在这套对拍里；paintLayer 的海绵点 rustDapple 与 muralLayer 的细碎点 dotAmt 在标定机位下被按屏幕频率淡出，画面里没有，这两个子项没有比到。',
];
const row = c => `| \`${c.id}\` | ${c.what} | ${c.exactMatch ? '逐字节相同' : c.psnrDb + ' dB'} | ${c.maxAbsDiff} | ${(c.fracGt1 * 100).toFixed(3)}% | ${(c.fracGt5 * 100).toFixed(3)}% |`;
function referenceSummary(report) {
  const result = report.frozenOracle ?? report;
  const count = (items, flag) => `${items.filter(item => item[flag]).length}/${items.length}`;
  return `冻结 r170（${report.referenceCommit}）对实时 r187：正例 ${count(result.cases, 'pass')}，布局 ${count(result.layoutChecks, 'pass')}，负对照 ${count(result.negativeControls, 'caught')}，消融 ${count(result.ablations, 'caught')}，${result.goldenAnchor.shaders} 段着色器与 uniform、缩略图${result.goldenAnchor.pass ? '通过' : '失败'}。`;
}
// 单个子区的冻结缩略图判定：冻结缩略图过了但参照缩略图没过（reference 漂移）时，不得继续显示「没变」
export const regionState = t => !t.pass ? '变了' : (t.reference && !t.reference.pass) ? '参照不通过' : '没变';
export function reportMarkdown(r) {
  const p = r.platform, single = r.topology === 'single', anchorRevision = single ? 'r187' : 'r170';
  return `# r187 卡通着色回归：对 r170 金标准

本页由 \`node engine/shade/r187-toon-regression.mjs --write\` 生成，数据在同名的 \`.json\` 里；不要手改，重跑即可。

结论：**${r.overallPass ? '过门' : '没过门'}**。\`engine/shade\` 在 three r${r.revisions.candidate} 下实渲的画面，逐项对${single ? '冻结' : '实时'} r${r.revisions.golden} 金标准 PSNR ≥ ${r.gate.minPsnrDb} dB、差 > 1 级的像素 ≤ ${r.gate.maxFracGt1 * 100}%、差 > 5 级的像素 ≤ ${r.gate.maxFracGt5 * 100}%（${r.cases.filter(c => c.pass).length} / ${r.cases.length} 项过门，其中 ${r.cases.filter(c => c.exactMatch).length} 项逐字节相同）。负对照 ${r.negativeControls.filter(c => c.caught).length} / ${r.negativeControls.length} 组跌破 ${r.gate.negativeMaxPsnrDb} dB，消融 ${r.ablations.filter(c => c.caught).length} / ${r.ablations.length} 组被门拦住，布局核对 ${r.layoutChecks.filter(c => c.pass).length} / ${r.layoutChecks.length} 条对上。页面控制台告警 ${r.consoleWarnings.length} 条。
${r.referenceCommit ? '\n' + referenceSummary(r) + '\n' : ''}

- 实际运行平台：${p.os}-${p.arch}，Node ${p.node}，无头 Chrome ${p.chrome}，ANGLE 后端 ${p.angle}
- WebGL 渲染器：${p.webglRenderer}
- 这份读数只代表上面这台机器；别的显卡或软件渲染要在那台机器上重跑

## 怎么比的

${single ? '根 three@0.187.0 渲染候选页，r170 像素来自离线参照。' : '独立测试页分别加载根 three 的 r170 和 three-webgpu 的 r187。'}标定场景为 \`engine/shade/r187-toon-regression.scene.mjs\`，渲染器设置与 \`createFilm\` 相同（sRGB 输出、不做色调映射、不开抗锯齿、软阴影）。整帧 ${r.gate.frame.width} × ${r.gate.frame.height}，分成 2 × 2 个 ${r.gate.region.width} × ${r.gate.region.height} 子区。彩色比 RGB，法线 / ID 比 RGBA，离散 ID 逐像素相等。PSNR 和两级差异占比均按未舍入的读数判门。

| 子区 | 覆盖的特性 |
|---|---|
| \`bands-rim-fill-sky\` | 三档分档、羽化、明暗交界线噪声 edgeNoise、双色亮芯撕边边缘光（rimCore / rimBreak）、两档下方补光、天空冷光 |
| \`shadow-deform\` | 平行光量化投影、顶点形变钩子 vertexBegin、makeDepthMaterial 阴影对齐 |
| \`surface-layers\` | patchLayer（color / tint 两种锈斑）、paintLayer、muralLayer 三种表面风化层；没有灯时的主光方向 uKeyDirW |
| \`instanced-tints\` | InstancedMesh 每个实例独立的三档色调、实例化投影 |

## r187 对 r170

| 项 | 内容 | PSNR | 最大单通道差 | 差 > 1 级的像素 | 差 > 5 级的像素 |
|---|---|---|---|---|---|
${r.cases.map(row).join('\n')}

## 拼图布局核对（各版自己比自己）

上表两边用的是同一套拼图画法，画错了位置会一起错。这里每个场景再单独渲一张 ${r.gate.region.width} × ${r.gate.region.height} 的法线 / ID 参照（自己的渲染目标，不设子区视口），拼图里对应的子区对它分两类通道判：RGB 法线要过门且最大差不超过 1 级（SwiftShader 上逐字节相同；macOS Metal 上实例化那个子区实测有 2 个字节差 1 级，在法线的 z 分量上）；alpha 里的物体 / 实例 ID 是离散值，要逐像素相同，并且这个场景全部的 ID 本值都在（差 1 级的值算另一个 ID）。彩色拼图直接画在画布上，没有单独的参照；彩色子区画错了位置时，下一节按子区冻结的缩略图会变。

| 项 | 内容 | PSNR | 最大单通道差 | 差 > 1 级的像素 | 差 > 5 级的像素 | ID 不同的像素 | 预期的 ID | 没找到的 ID |
|---|---|---|---|---|---|---|---|---|
${r.layoutChecks.map(c => `${row(c)} ${c.alphaDiffCount} 个 | ${c.idsExpected} 个 | ${c.idsMissing.length ? c.idsMissing.join('、') : '无'} |`).join('\n')}

## ${anchorRevision} 对冻结的金标准

材质与缩略图锚点来自 \`engine/shade/r187-toon-regression.golden.json\`（基线 \`${r.goldenAnchor.baseline}\`，缩略图冻结于 ${r.goldenAnchor.backend}）。

- 着色器摘要：4 族材质 × 4 组参数，各取卡通 / 阴影深度材质在 ${anchorRevision} 下 \`onBeforeCompile\` 之后的顶点与片元源码（共 ${r.goldenAnchor.shaders} 段）与 uniform 初值的 SHA-256。${r.goldenAnchor.shadersChanged.length ? `**变了 ${r.goldenAnchor.shadersChanged.length} 项**：${r.goldenAnchor.shadersChanged.join('；')}` : '没有变化'}。
- 缩略图：${anchorRevision} 彩色帧每个子区的 16 × 12 块均值（每块 20 × 20 像素），块均值差最大不超过 ${r.goldenAnchor.gate.maxBlockDiff} 级、平均不超过 ${r.goldenAnchor.gate.meanBlockDiff} 级。容差是给不同显卡 / 软件渲染在投影与物体边缘上的出入留的（macOS Metal 对 SwiftShader 实测最大 6 级、平均不到 0.08 级）；分档阈值整体挪 0.08 时最大 8 到 48 级、平均 0.26 到 1.5 级。

| 子区 | 最大块均值差 | 平均块均值差 | 判定 |
|---|---|---|---|
${r.goldenAnchor.regions.map(t => `| \`${t.id}\` | ${t.maxBlockDiff} 级 | ${t.meanBlockDiff} 级 | ${regionState(t) === '没变' ? '没变' : `**${regionState(t)}**`} |`).join('\n')}

有意改画面时才重冻（\`--freeze <基线提交>\`），先按 \`docs/style-baselines/POLICY.md\` 审批；不是有意改的，这里变红就是回退。

## 负对照（在 r187 上故意改坏，再对 r170 金标准）

每一条只在它所属的子区里算，必须 < ${r.gate.negativeMaxPsnrDb} dB 才算被拦住。

| 项 | 改了什么 | PSNR | 最大单通道差 | 差 > 1 级的像素 | 差 > 5 级的像素 |
|---|---|---|---|---|---|
${r.negativeControls.map(row).join('\n')}

## 逐特性消融（在 r187 上只关掉一项特性，再对 r170 金标准）

每一条只在它所属的子区里算（法线 / ID 通道的两条比那个通道），必须过不了门：说明这项特性确实在标定画面里，坏了门看得见。

| 项 | 关掉了什么 | PSNR | 最大单通道差 | 差 > 1 级的像素 | 差 > 5 级的像素 |
|---|---|---|---|---|---|
${r.ablations.map(row).join('\n')}

## 两版之间的差异与处理

${r.notes.map(n => `- ${n}`).join('\n')}
`;
}

if (isMain(import.meta.url)) {   // 按真实路径比：经符号链接（macOS 的 /tmp 等）启动也算
  let opt;
  try { opt = parseArgs({ options: { write: { type: 'boolean' }, json: { type: 'boolean' }, frames: { type: 'string' }, freeze: { type: 'string' } } }).values; }
  catch (e) { console.error(`不认识的参数或缺值：${e.message}（只有 --write、--json、--frames <目录>、--freeze <基线提交>）`); process.exit(2); }
  const dumpDir = opt.frames;
  if (dumpDir) fs.mkdirSync(dumpDir, { recursive: true });
  let r;
  try { r = await runR187ToonRegression(); }
  catch (e) {
    // 环境错误（单装缺浏览器、toonTopology 抛 env.*）按 CLI 契约退 3，而不是把未捕获异常交给 Node 退 1
    if (e?.exitCode === 3 || (typeof e?.code === 'string' && e.code.startsWith('env.')) || (typeof e?.message === 'string' && e.message.startsWith('env.'))) {
      console.error(e.hint ? `提示：${e.hint}` : String(e?.message || e));
      process.exit(3);
    }
    throw e;
  }
  if (r.skipped || r.error) { console.error(r.skipped || r.error); process.exit(3); }
  const { frames, ...report } = r;
  if (dumpDir) for (const [side, set] of Object.entries(frames)) for (const [n, f] of Object.entries(set)) for (const [k, buf] of Object.entries(f)) fs.writeFileSync(path.join(dumpDir, `${side}-${n}-${k}.rgba`), buf);
  report.notes = NOTES;
  if (opt.freeze) {
    freezeGolden(frames.golden.base.color, QW * 2, { baseline: opt.freeze, backend: `${report.platform.angle}：${report.platform.webglRendererGolden}` });
    console.error(`已用这次的 r170 结果重写冻结的金标准（基线 ${opt.freeze}）；再跑一遍不带 --freeze 的对拍`);
    process.exit(0);
  }
  if (opt.write) {
    const out = { schema: 'beiming.r187-toon-regression/1', generatedBy: 'node engine/shade/r187-toon-regression.mjs --write', ...report };
    fs.writeFileSync(path.join(ROOT, 'docs/quality/r187-toon-regression.json'), JSON.stringify(out, null, 2) + '\n');
    fs.writeFileSync(path.join(ROOT, 'docs/quality/r187-toon-regression.md'), reportMarkdown(out));
  }
  if (opt.json) console.log(JSON.stringify(report, null, 2));
  else {
    const line = (tag, c) => console.log(`${tag}  ${c.id.padEnd(24)} ${String(c.psnrDb).padStart(6)} dB  max ${String(c.maxAbsDiff).padStart(3)}  >1 ${(c.fracGt1 * 100).toFixed(3)}%  >5 ${(c.fracGt5 * 100).toFixed(3)}%`);
    for (const c of report.cases) line(c.pass ? '过门' : '没过', c);
    for (const c of report.layoutChecks) line(c.pass ? '对上' : '没对上', c);
    const g = report.goldenAnchor;
    for (const w of g.shadersChanged) console.log('金标准  变了  ' + w);
    for (const t of g.regions) console.log(`金标准  ${regionState(t).padEnd(6)}  ${t.id.padEnd(24)} 缩略图块均值差：最大 ${t.maxBlockDiff} 级（容差 ${g.gate.maxBlockDiff}），平均 ${t.meanBlockDiff} 级（容差 ${g.gate.meanBlockDiff}）`);
    for (const c of [...report.negativeControls, ...report.ablations]) line(c.caught ? '拦住' : '漏过', c);
    for (const w of report.consoleWarnings) console.log('告警  ' + w);
    console.log(`未知版本（r999）告警 ${report.unknownRevisionWarnings.length} 条：${report.unknownRevisionWarnings[0] ?? '没有（应当有）'}`);
    console.log(referenceSummary(report));
    console.log(report.overallPass ? '结论：过门' : '结论：没过门');
  }
  process.exit(report.overallPass ? 0 : 1);
}
