// S5 回归测试：three r187 卡通着色栈对 r170 金标准的实渲 PSNR 对拍、负对照分辨力与回归报告校验
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { runR187ToonRegression, judgeToonRegression, compareFrames, toonTopology, trackToonModules, sameGoldenFrames, reportMarkdown, regionState, TOON_PSNR_GATE_DB, TOON_MAX_FRAC_GT1, TOON_MAX_FRAC_GT5 } from './r187-toon-regression.mjs';
import { createServer, resolveRequest } from '../render/lib/server.mjs';
import { frozenShadowChunk, loadReference } from '../../tools/baseline/regression-reference.mjs';
import { browserOk } from '../../tests/ci/browser.mjs';
import { QW, QH, REGIONS } from './r187-toon-regression.scene.mjs';
import { inject, quantizeShadow } from './patch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REGION_IDS = ['bands-rim-fill-sky', 'shadow-deform', 'surface-layers', 'instanced-tints'];
const GOLDEN = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'engine/shade/r187-toon-regression.golden.json'), 'utf8'));
const dual = THREE.REVISION === '170';
const candidatePackage = dual ? 'three-webgpu' : 'three';
const manifestFile = 'docs/quality/three-regression-reference.json', store = 'tests/golden/three-r170-reference';

async function runInBrowser(options) {
  if (!browserOk) return { skipped: '没有无头 Chromium' };
  const result = await runR187ToonRegression(options);
  assert.ok(!result.skipped, result.skipped);
  return result;
}

let RUN = null;
const run = () => RUN ??= runInBrowser();   // 实渲只跑一遍，几条用例共用；只跑不要浏览器的用例时不启动

test('S5-1 r187 对 r170 卡通着色四类核心特性实渲过 PSNR 门，且负对照必被拦截', async (t) => {
  const res = await run();
  if (res.skipped) {
    t.skip(res.skipped);
    return;
  }
  assert.equal(res.revisions.golden, '170');
  assert.equal(res.revisions.candidate, '187');
  assert.deepEqual([TOON_PSNR_GATE_DB, TOON_MAX_FRAC_GT1, TOON_MAX_FRAC_GT5], [50, 0.001, 0.001]);
  assert.equal(res.consoleWarnings.length, 0, `存在非预期告警: ${res.consoleWarnings.join('; ')}`);
  assert.ok(res.cases.length >= 4, '至少覆盖 4 类卡通着色子场景');
  for (const item of res.cases) {
    assert.equal(item.pass, true, `${item.id} 未过 PSNR 门: psnr=${item.psnrDb}`);
    assert.ok(item.psnrDb >= TOON_PSNR_GATE_DB, `${item.id} PSNR ${item.psnrDb} < ${TOON_PSNR_GATE_DB}`);
  }
  assert.ok(res.negativeControls.length >= 3, '至少 3 组负对照');
  for (const neg of res.negativeControls) {
    assert.equal(neg.pass, false, `负对照 ${neg.id} 必须判不过`);
    assert.ok(neg.psnrDb < 35, `负对照 ${neg.id} PSNR 应明显跌破门限，实测 ${neg.psnrDb}`);
  }
  assert.equal(res.overallPass, true);
  // 落盘报告与当前代码是同一套门、同一批项目（读数随机器变，不比）
  const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/quality/r187-toon-regression.json'), 'utf8'));
  assert.deepEqual(report.gate, res.gate, '改了门限或画幅：node engine/shade/r187-toon-regression.mjs --write 重出报告');
  for (const k of ['cases', 'negativeControls', 'ablations']) assert.deepEqual(report[k].map(c => [c.id, c.what]), res[k].map(c => [c.id, c.what]), `报告的 ${k} 与当前标定场景不一致：重出报告`);
});

test('S5-6 整帧之外逐子区都比到（彩色与法线 / ID 通道各四个）；逐特性消融：只关一项特性就过不了门', async (t) => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  const regions = REGION_IDS;
  // 最后两条是变体路径的正对照：不改参数、只渲一个子区，必须与金标准对得上（裁剪或通道写错时消融会全体「拦住」，靠它们报出来）
  assert.deepEqual(res.cases.map(c => c.id), ['frame', ...regions, 'id-frame', ...regions.map(r => 'id:' + r), 'same-color', 'same-id']);
  for (const c of res.cases) assert.ok(c.fracGt1 <= TOON_MAX_FRAC_GT1, `${c.id}：差 > 1 级的像素 ${c.fracGt1} 超过 ${TOON_MAX_FRAC_GT1}`);
  // 契约点名的特性每项至少一条消融
  for (const id of ['abl-band3', 'abl-feather', 'abl-edge-noise', 'abl-rim-core-back', 'abl-rim-core-lit', 'abl-rim-break', 'abl-fill', 'abl-sky', 'abl-patch', 'abl-paint-stroke', 'abl-paint-grain', 'abl-mural', 'abl-inst-tint', 'abl-id-outline-w', 'abl-id-instance'])
    assert.ok(res.ablations.some(a => a.id === id), `缺消融 ${id}`);
  for (const a of res.ablations) {
    assert.equal(a.pass, false, `消融 ${a.id}（${a.what}）必须过不了门：psnr=${a.psnrDb} fracGt1=${a.fracGt1}`);
    assert.ok(a.fracGt1 >= 5 * TOON_MAX_FRAC_GT1 || a.psnrDb < 40, `消融 ${a.id} 离门限太近（psnr=${a.psnrDb} fracGt1=${a.fracGt1}）：让这项特性在标定画面里占更多像素`);
  }
});

test('S5-2 落盘回归报告 docs/quality/r187-toon-regression.{json,md} 结构完整且脱敏合规', () => {
  const jsonPath = path.join(ROOT, 'docs/quality/r187-toon-regression.json');
  const mdPath = path.join(ROOT, 'docs/quality/r187-toon-regression.md');
  assert.equal(fs.existsSync(jsonPath), true);
  assert.equal(fs.existsSync(mdPath), true);
  const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(report.revisions.golden, '170');
  assert.equal(report.revisions.candidate, '187');
  assert.equal(report.overallPass, true);
  assert.ok(Array.isArray(report.cases) && report.cases.length >= 4);
  assert.ok(Array.isArray(report.negativeControls) && report.negativeControls.length >= 3);
  assert.ok(Array.isArray(report.ablations) && report.ablations.length >= 14 && report.ablations.every(a => a.caught === true));
  assert.ok(report.layoutChecks.length === 8 && report.layoutChecks.every(c => c.pass === true && c.alphaDiffCount === 0), '报告里要有两版各四条拼图布局核对，物体 / 实例 ID 零差异');
  assert.equal(report.goldenAnchor.pass, true);
  assert.equal(report.goldenAnchor.baseline, GOLDEN().baseline, '报告对的是当前这份冻结金标准');
  const raw = fs.readFileSync(jsonPath, 'utf8') + '\n' + fs.readFileSync(mdPath, 'utf8');
  assert.doesNotMatch(raw, /\/Users\/|\/home\/|lab:\/\//);
});

test('S5-3 版本告警：r170 / r187 两页零告警（S5-1 已断言），没对拍过的版本（r187 构建改号 999）照旧告警', async (t) => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  assert.equal(res.unknownRevisionWarnings.length, 1, `应当只有一条版本告警：${res.unknownRevisionWarnings.join('; ')}`);
  assert.match(res.unknownRevisionWarnings[0], /engine\/shade 只在 three r170 \/ r187 上对拍过，当前 r999：锚点不匹配时会直接报错/);
});

test('S5-4 quantizeShadow：r170 的投影块与改动前逐字相同；r187 的块换回软阴影核；r187 式的块里采样锚点没了就报错', async () => {
  const frag = THREE.ShaderLib.toon.fragmentShader, keep = THREE.ShaderChunk.shadowmap_pars_fragment;
  const ANCHOR = 'return mix( 1.0, shadow, shadowIntensity );', quant = 'return mix( 1.0, smoothstep( a, b, shadow ), shadowIntensity );';
  // 改动前的实现：只把返回值过 smoothstep
  const chunk170 = frozenShadowChunk();
  if (dual) assert.equal(chunk170, keep);
  const src187 = path.join(ROOT, 'node_modules', candidatePackage, 'src/renderers/shaders/ShaderChunk/shadowmap_pars_fragment.glsl.js');
  const { default: chunk187 } = await import(pathToFileURL(src187).href);
  try {
    THREE.ShaderChunk.shadowmap_pars_fragment = chunk170;
    assert.equal(quantizeShadow(frag, 'a', 'b', 't'), inject(frag, '#include <shadowmap_pars_fragment>', chunk170.replaceAll(ANCHOR, quant), 'replace', 't'));
    assert.doesNotMatch(quantizeShadow(frag, 'a', 'b', 't'), /TOON_CMP/);
    THREE.ShaderChunk.shadowmap_pars_fragment = chunk187;
    const out = quantizeShadow(frag, 'a', 'b', 't');
    assert.match(out, /#define TOON_CMP\( ox, oy \) texture\( shadowMap, vec3\( toonUv/);
    assert.doesNotMatch(out, /vogelDiskSample\( 0, 5, phi \)/, '二维投影的 Vogel 采样被换掉');
    assert.match(out, /vogelDiskSample\( i, 5, phi \)/, '点光源的采样不动');
    assert.equal(out.split(quant).length - 1, chunk187.split(ANCHOR).length - 1, '每个 getShadow 的返回值都量化');
    THREE.ShaderChunk.shadowmap_pars_fragment = chunk187.replace('vogelDiskSample( 0, 5, phi )', 'vogelDiskSample( 0, 8, phi )');
    assert.throws(() => quantizeShadow(frag, 'a', 'b', 't6'), /t6：软阴影采样锚点缺失/);
  } finally { THREE.ShaderChunk.shadowmap_pars_fragment = keep; }
});

test('S5-5 compareFrames：逐字节相同记 99 dB；有差时 PSNR、最大差与占比按区域算', () => {
  const a = new Uint8Array(4 * 4 * 4).fill(100), b = a.slice();
  const full = { x: 0, y: 0, w: 4, h: 4 };
  assert.deepEqual(compareFrames(a, b, { width: 4, region: full }), { psnrDb: 99, exactMatch: true, maxAbsDiff: 0, fracGt1: 0, fracGt5: 0, pass: true });
  b[(1 * 4 + 2) * 4] = 110;   // 像素 (2, 1) 的 R 差 10 级
  const m = compareFrames(a, b, { width: 4, region: full });
  assert.ok(Math.abs(m.psnrDb - 10 * Math.log10(255 * 255 * 48 / 100)) < 1e-9, '读数不舍入');
  assert.deepEqual([m.exactMatch, m.maxAbsDiff, m.fracGt1, m.fracGt5, m.pass], [false, 10, 0.0625, 0.0625, false]);
  assert.equal(compareFrames(a, b, { width: 4, region: { x: 0, y: 2, w: 4, h: 2 } }).exactMatch, true, '差在区域外');
  b[(1 * 4 + 2) * 4] = 100; b[(1 * 4 + 2) * 4 + 3] = 0;   // 只有 alpha 不同：三通道看不到，四通道看得到
  assert.equal(compareFrames(a, b, { width: 4, region: full }).exactMatch, true);
  assert.equal(compareFrames(a, b, { width: 4, region: full, channels: 4 }).maxAbsDiff, 100);
  // 判门用未舍入的读数。临界反例：320 × 240，28 个像素只有 R 差 128、另 1 个差 124 → 44.99667 dB，四舍五入是 45，但没到 45
  const p = new Uint8Array(320 * 240 * 4), whole = { width: 320, region: { x: 0, y: 0, w: 320, h: 240 } };
  const withDiffs = (...ds) => { const q = p.slice(); ds.forEach((d, i) => { q[i * 4] = d; }); return q; };
  const n128 = n => Array(n).fill(128);
  const edge = compareFrames(p, withDiffs(...n128(28), 124), { ...whole, minPsnrDb: 45 });
  assert.ok(Math.abs(edge.psnrDb - 44.9966723194) < 1e-9, `PSNR ${edge.psnrDb}`);
  assert.ok(edge.fracGt1 <= TOON_MAX_FRAC_GT1, '这个反例只卡 PSNR，像素占比是过的');
  assert.equal(edge.pass, false, '44.99667 dB 不能过 45 dB 的门');
  assert.equal(compareFrames(p, withDiffs(...n128(28), 122), { ...whole, minPsnrDb: 45 }).pass, true, '那一个像素差 122 级时是 45.0012 dB，刚过');
  // 默认门是 50 dB：9 个像素差 128、另 1 个差 50 → 49.99599 dB（四舍五入是 50.00）不过；另 1 个差 48 → 50.00167 dB 过；同一张图按 45 dB 的门是过的
  assert.equal(TOON_PSNR_GATE_DB, 50);
  const edge50 = compareFrames(p, withDiffs(...n128(9), 50), whole);
  assert.ok(Math.abs(edge50.psnrDb - 49.9959898830) < 1e-9, `PSNR ${edge50.psnrDb}`);
  assert.ok(edge50.fracGt1 <= TOON_MAX_FRAC_GT1 && edge50.fracGt5 <= TOON_MAX_FRAC_GT5, '这个反例只卡 PSNR');
  assert.equal(edge50.pass, false, '49.99599 dB 不能过 50 dB 的门');
  assert.equal(compareFrames(p, withDiffs(...n128(9), 50), { ...whole, minPsnrDb: 50 }).pass, false);
  assert.equal(compareFrames(p, withDiffs(...n128(9), 48), whole).pass, true);
  assert.equal(compareFrames(p, withDiffs(...n128(9), 50), { ...whole, minPsnrDb: 45 }).pass, true);
  // 差 > 5 级的像素占比也进判定：只有 1 个像素差 6 级（1 / 76800 ≈ 0.00001302），上限 0.000013 时不过，默认上限与 0.0000131 时过
  const one6 = compareFrames(p, withDiffs(6), { ...whole, maxFracGt5: 0.000013 });
  assert.equal(one6.fracGt5, 1 / 76800);
  assert.ok(one6.psnrDb >= TOON_PSNR_GATE_DB && one6.fracGt1 <= TOON_MAX_FRAC_GT1, '这个反例只卡差 > 5 级的占比');
  assert.equal(one6.pass, false, 'fracGt5 超过 maxFracGt5 不能过门');
  assert.equal(compareFrames(p, withDiffs(6), { ...whole, maxFracGt5: 0.0000131 }).pass, true);
  assert.equal(compareFrames(p, withDiffs(6), whole).pass, true);
  assert.equal(compareFrames(p, withDiffs(6), { ...whole, maxFracGt1: 0.000013 }).pass, false, 'maxFracGt1 同样可调');
});

test('S5-7 拼图布局：两版的四个法线 / ID 子区各自对得上单独渲的 320 × 240 参照（最大差 ≤ 1 级），且含预期的物体 / 实例 ID', async (t) => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  assert.deepEqual(res.layoutChecks.map(c => c.id), ['r170', 'r187'].flatMap(v => REGION_IDS.map(r => `${v}:${r}`)));
  // 物体 ID：球 + 绳结；地面 + 芦苇 + 球 + 环；四个表面层物体各是自己那一族的 1 号；地面 + 12 个实例
  assert.deepEqual(res.layoutChecks.slice(0, 4).map(c => c.idsExpected), [2, 4, 1, 13]);
  for (const c of res.layoutChecks) {
    assert.ok(c.maxAbsDiff <= 1 && c.fracGt1 === 0, `${c.id}：拼图里的子区与独立参照不一致（psnr=${c.psnrDb}，最大差 ${c.maxAbsDiff} 级）：子区视口 / 裁剪没对上，或这个子区没画进去`);
    assert.deepEqual(c.idsMissing, [], `${c.id}：通道里找不到这些物体 / 实例 ID`);
    assert.equal(c.alphaDiffCount, 0, `${c.id}：拼图里的物体 / 实例 ID（alpha）与独立参照有 ${c.alphaDiffCount} 个像素不同；ID 是离散值，不留容差`);
    assert.equal(c.pass, true);
  }
});

test('S5-8 冻结的 r170 金标准（不随待测代码重生）：64 段着色器源码与 uniform 初值的摘要没变', async () => {
  const { shaderDigests, checkGolden, sampleDigests, materialSamples } = await import('./r187-toon-regression.golden.mjs');
  const now = shaderDigests(), frozen = GOLDEN();
  const reference = loadReference().toon;
  const captured = Object.fromEntries(Object.entries(reference.materials.cases).map(([key, sample]) =>
    [key, { shaders: sample.shadersSha256, uniforms: sample.uniformsSha256 }]));
  assert.deepEqual(captured, frozen.shaders);
  assert.equal(Object.keys(now).length, 16, '4 族材质 × 4 组参数，每组卡通 / 深度的顶点与片元共 4 段');
  if (dual) assert.deepEqual(now, frozen.shaders);
  else assert.deepEqual(checkGolden(reference.frames.base.color, QW * 2, reference, now).shadersChanged, []);
  assert.deepEqual(Object.keys(now), Object.keys(frozen.shaders));
  const samples = materialSamples(), material = samples['plain/default'];
  material.stages[1] = material.stages[1].replace('shadowIntensity', 'shadowIntensity ');
  material.initial[2] = !material.initial[2];
  const altered = checkGolden(reference.frames.base.color, QW * 2, dual ? undefined : reference, sampleDigests(samples, THREE.REVISION));
  assert.deepEqual(altered.shadersChanged, ['plain/default：着色器源码', 'plain/default：uniform 初值']);
  assert.equal(altered.pass, false);
});

test('S5-8b uniform 初值摘要按 WebGL 实传的单精度算：float64 末位漂移（Node 22 / 24 的 Math.pow 差 1 ULP）不改摘要，单精度分得出的改动照拦', async () => {
  const { shaderDigests } = await import('./r187-toon-regression.golden.mjs');
  const base = shaderDigests(), uniforms = d => Object.values(d).map(x => x.uniforms);
  for (const k of [1 + 1e-15, 1 - 1e-15]) assert.deepEqual(shaderDigests(x => x * k), base, `所有 uniform 浮点初值乘 ${k} 后摘要应当不变`);
  const moved = shaderDigests(x => x + 1e-5);
  for (const [k, d] of Object.entries(base)) {
    assert.notEqual(moved[k].uniforms, d.uniforms, `${k}：uniform 初值挪了 1e-5，摘要没变`);
    assert.equal(moved[k].shaders, d.shaders, `${k}：只动 uniform 初值不该改着色器源码摘要`);
  }
  assert.equal(new Set(uniforms(base)).size > 1, true);
});

test('S5-9 冻结的 r170 金标准：实渲的 r170 彩色帧四个子区对冻结缩略图都在容差内；缩略图比对分得出分档线移动', async (t) => {
  const { thumb, thumbDiff, THUMB_GATE } = await import('./r187-toon-regression.golden.mjs');
  // 不要浏览器的部分：320 × 240 的两色画面，分界线横移 6 像素（分档阈值漂移的样子）必须超出容差
  const frame = edge => { const f = new Uint8Array(320 * 240 * 4); for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) f.fill(x < edge ? 200 : 90, (y * 320 + x) * 4, (y * 320 + x) * 4 + 3); return f; };
  const whole = { x: 0, y: 0 }, ref = thumb(frame(150), 320, whole);
  assert.deepEqual(thumbDiff(thumb(frame(150), 320, whole), ref), { maxBlockDiff: 0, meanBlockDiff: 0, pass: true });
  const moved = thumbDiff(thumb(frame(156), 320, whole), ref);
  assert.ok(moved.maxBlockDiff > THUMB_GATE.maxBlockDiff && moved.meanBlockDiff > THUMB_GATE.meanBlockDiff && !moved.pass, JSON.stringify(moved));
  assert.equal(thumbDiff(ref, new Uint8Array(0)).pass, false, '没冻结过或文件坏了算变了');
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  const g = res.goldenAnchor;
  assert.equal(g.shaders, 64);
  assert.deepEqual(g.shadersChanged, [], 'r170 下的着色器源码或 uniform 初值变了');
  assert.deepEqual(g.regions.map(r => r.id), REGION_IDS);
  for (const r of g.regions) assert.equal(r.pass, true, `${r.id}：r170 实渲对冻结缩略图的块均值差（最大 ${r.maxBlockDiff}、平均 ${r.meanBlockDiff} 级）超过容差 ${JSON.stringify(THUMB_GATE)}：r170 的画面变了`);
  assert.equal(g.pass, true);
});

test('S5-10 错版不算过门：候选页的 three 实报不是 r187（这里指到 r170 的构建）时报 env.three-revision-mismatch', async (t) => {
  const res = await runInBrowser({ builds: { 187: dual ? '/node_modules/three/build/three.module.js' : '/__s5__/three-r999.js' } });
  if (res.skipped) return t.skip(res.skipped);
  assert.deepEqual(res.revisions, { golden: '170', candidate: dual ? '170' : '999' });
  assert.match(res.error ?? '', /^env\.three-revision-mismatch：/);
  assert.equal(res.overallPass, false, '170 对 170 的自比不能判成双版本回归通过');
});

test('S5-11 命令行入口：经符号链接路径启动也进命令行，不认识的参数 exit 2', (t) => {
  const real = path.join(ROOT, 'engine/shade/r187-toon-regression.mjs');
  const bad = file => spawnSync(process.execPath, [file, '--not-a-s5-option'], { encoding: 'utf8' });
  assert.equal(bad(real).status, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5-link-'));
  let link = path.join(dir, path.basename(real));
  try {
    try { fs.symlinkSync(real, link); } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(e.code)) {
        if (!dual) throw e;
        return t.skip(`这台机器建不了符号链接：${e.code}`);
      }
      const junction = path.join(dir, 'shade');
      fs.symlinkSync(path.dirname(real), junction, 'junction');
      link = path.join(junction, path.basename(real));
    }
    const r = bad(link);
    assert.equal(r.status, 2, `经符号链接启动应当 exit 2，实际 ${r.status}：${r.stderr}`);
    assert.match(r.stderr, /不认识的参数/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('S5-12 离散的物体 ID 精确匹配：拼图读回里的 ID 227 改成 226（只差 1 级）时报缺 227、整体不过门', async (t) => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  const r = REGIONS.find(q => q.id === 'surface-layers'), W = QW * 2;
  const tamper = side => {
    const id = Buffer.from(res.frames[side].base.id); let hit = 0;
    for (let y = r.y; y < r.y + QH; y++) for (let x = r.x; x < r.x + QW; x++) { const i = (y * W + x) * 4 + 3; if (id[i] === 227) { id[i] = 226; hit++; } }
    assert.ok(hit >= 16, `${side}：表面层子区里应当有物体 ID 227`);
    return { ...res.frames, [side]: { ...res.frames[side], base: { ...res.frames[side].base, id } } };
  };
  assert.equal(judgeToonRegression(res).overallPass, true, '不改时重判与实渲结论一致');
  for (const [side, tag] of [['golden', 'r170'], ['candidate', 'r187']]) {
    const out = judgeToonRegression({ ...res, frames: tamper(side) });
    const c = out.layoutChecks.find(q => q.id === `${tag}:surface-layers`);
    assert.deepEqual(c.idsMissing, [227], `${tag}：226 不能顶替 227`);
    assert.ok(c.alphaDiffCount >= 16 && c.maxAbsDiff <= 1, 'RGB 法线没动，只有 alpha 差 1 级');
    assert.equal(c.pass, false);
    assert.equal(out.overallPass, false);
  }
});

test('冻结 r170 与实时 r187 逐项过门，并记录各页实际模块请求', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  assert.equal(result.topology, dual ? 'dual' : 'single');
  for (const phase of ['probe', 'render']) {
    const { golden, candidate } = result.moduleLoads[phase];
    const own = `/node_modules/${candidatePackage}/`;
    assert.ok(candidate.includes(own + 'build/three.module.js') && candidate.includes(own + 'examples/jsm/postprocessing/OutputPass.js'));
    assert.ok(candidate.every(url => url.startsWith(own)));
    if (dual) assert.ok(golden.includes('/node_modules/three/build/three.module.js') && golden.every(url => url.startsWith('/node_modules/three/')));
    else assert.deepEqual(golden, []);
  }
  const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/quality/r187-toon-regression.json')));
  for (const pair of dual ? [result, result.frozenOracle] : [result]) {
    for (const group of ['cases', 'layoutChecks', 'negativeControls', 'ablations']) assert.deepEqual(pair[group].map(c => c.id), report[group].map(c => c.id));
    assert.deepEqual([pair.cases.length, pair.layoutChecks.length, pair.negativeControls.length, pair.ablations.length, pair.goldenAnchor.shaders], [12, 8, 4, 16, 64]);
    assert.ok(pair.cases.every(c => c.pass && c.psnrDb >= 50 && c.fracGt1 <= 0.001 && c.fracGt5 <= 0.001));
    assert.ok(pair.layoutChecks.every(c => c.pass && c.maxAbsDiff <= 1 && c.alphaDiffCount === 0 && !c.idsMissing.length));
    assert.ok(pair.negativeControls.every(c => c.caught && c.psnrDb < 35));
    assert.ok(pair.ablations.every(c => c.caught && !c.pass && (c.fracGt1 >= 0.005 || c.psnrDb < 40)));
    assert.deepEqual(pair.goldenAnchor.shadersChanged, []);
    assert.equal(pair.overallPass, true);
  }
  const oracle = dual ? result.frozenOracle : result;
  assert.deepEqual(oracle.goldenAnchor.regions.map(r => [r.id, r.pass, r.reference.pass]), REGION_IDS.map(id => [id, true, true]));
  t.diagnostic(`${result.topology} ${dual ? 'live+frozen' : 'frozen'}: 12/12 positive, 8/8 layout, 4/4 negative, 16/16 ablation, 64/64 shader stages, 16/16 uniform sets, 4/4 thumbnails`);
});

test('冻结对拍独立拒绝 r187 着色器摘要漂移与单像素 ID 漂移', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  const key = 'plain/default';
  const candidateDigests = { ...result.candidateDigests, [key]: { ...result.candidateDigests[key], shaders: '0'.repeat(64) } };
  const changed = judgeToonRegression({ ...result, candidateDigests });
  assert.equal(changed.overallPass, false);
  assert.deepEqual((dual ? changed.frozenOracle : changed).goldenAnchor.shadersChanged, [`${key}：着色器源码`]);
  if (dual) assert.equal(changed.goldenAnchor.pass, true);
  const id = Buffer.from(result.frames.candidate.base.id);
  id[3] ^= 1;
  const frames = { ...result.frames, candidate: { ...result.frames.candidate, base: { ...result.frames.candidate.base, id } } };
  const judged = judgeToonRegression({ ...result, frames });
  const item = (dual ? judged.frozenOracle : judged).cases.find(c => c.id === 'id-frame');
  assert.deepEqual([item.alphaDiffCount, item.fracGt1, item.fracGt5, item.pass, judged.overallPass], [1, 0, 0, false, false]);
});

test('显式拓扑离线重判和冻结参照都要求完整的浏览器材质摘要', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  const { checkGolden } = await import('./r187-toon-regression.golden.mjs');
  const reference = loadReference(), { candidateDigests, ...input } = result;
  const { 'plain/default': sample, ...partial } = candidateDigests;
  const contract = { name: 'TypeError', message: /contract\.candidateDigests.*16/ };
  for (const topology of ['dual', 'single']) {
    assert.throws(() => judgeToonRegression({ ...input, topology }, reference), contract);
    assert.throws(() => judgeToonRegression({ ...input, topology, candidateDigests: partial }, reference), contract);
  }
  const check = evidence => checkGolden(input.frames.candidate.base.color, QW * 2, reference.toon, evidence);
  for (const invalid of [undefined, null, [], 'digest', partial, Object.create(candidateDigests)]) {
    assert.throws(() => check(invalid), contract);
  }
  for (const invalid of [null, 'digest', { shaders: sample.shaders }, { ...sample, shaders: '' }, { ...sample, uniforms: 'z'.repeat(64) }]) {
    assert.throws(() => check({ ...partial, 'plain/default': invalid }), contract);
  }
  assert.equal(check(candidateDigests).pass, true);
});

test('冻结参照的像素变化单独决定对拍结果', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  const reference = loadReference();
  const color = Buffer.from(result.frames.candidate.base.color), changedPixels = 4096;
  for (let pixel = 0; pixel < changedPixels; pixel++) color[pixel * 4] ^= 128;
  reference.toon.frames.base.color = color;
  const judged = judgeToonRegression(result, reference);
  assert.equal(judged.cases[0].pass, true);
  const frame = judged.frozenOracle.cases[0], pixels = 4 * QW * QH;
  const psnr = Math.floor(1000 * Math.log10(255 ** 2 * pixels * 3 / (128 ** 2 * changedPixels))) / 100;
  const fraction = Math.ceil(1e6 * changedPixels / pixels) / 1e6;
  assert.deepEqual([frame.id, frame.psnrDb, frame.maxAbsDiff, frame.fracGt1, frame.fracGt5, frame.pass], ['frame', psnr, 128, fraction, fraction, false]);
  assert.equal(judged.overallPass, false);
});

test('候选页拒绝错配 addons 和跨包直引，记录实际请求路径', async t => {
  const foreign = `/node_modules/${dual ? 'three' : 'three-webgpu'}/examples/jsm/`;
  for (const override of [{ addons: foreign }, { direct: foreign + 'postprocessing/OutputPass.js' }]) {
    const result = await runInBrowser({ builds: { 187: override } });
    if (result.skipped) return t.skip(result.skipped);
    assert.deepEqual(result.revisions, { golden: '170', candidate: '187' });
    assert.match(result.error, /^env\.three-revision-mismatch：/);
    const probe = foreign + 'postprocessing/OutputPass.js';
    assert.ok(result.moduleLoads.probe.candidate.includes(probe));
    if (dual) assert.ok(result.moduleLoads.probe.candidate.includes(`outside-package: ${probe}`));
    assert.equal(result.overallPass, false);
  }
});

const probeBase = 'http://localhost/';
function moduleProbe(server, pkg) {
  const prefix = `/node_modules/${pkg}/`, modules = trackToonModules(server, probeBase, prefix);
  for (const item of ['build/three.module.js', 'examples/jsm/postprocessing/OutputPass.js']) {
    modules.request(new URL(prefix + item, probeBase).href);
  }
  assert.equal(modules.result().pass, true);
  return modules;
}

test('模块请求按解码后的路径段判包，错误编码也记录为失败', () => {
  const server = createServer({ root: ROOT }), foreign = dual ? 'three' : 'three-webgpu';
  const path = `/node_modules/${foreign}/fixture.txt`;
  for (const [pathname, recorded] of [
    [`/%2fnode_modules/${foreign}/fixture.txt`, path],
    [`/NODE_MODULES//${foreign.toUpperCase()}%2Ffixture.txt`, path],
    [`/node_modules/${candidatePackage}/bad%`, `invalid-url: /node_modules/${candidatePackage}/bad%`],
  ]) {
    const modules = moduleProbe(server, candidatePackage);
    try {
      modules.request(new URL(pathname, probeBase).href);
      assert.equal(modules.result().pass, false);
      assert.ok(modules.result().moduleLoads.includes(recorded));
    } finally { modules.stop(); }
  }
});

test('静态响应以真实包根判界，允许外层 junction 并拒绝包内指向相邻包的链接', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toon-roots-'));
  try {
    const root = path.join(dir, 'site'), deps = path.join(dir, 'deps');
    const own = path.join(deps, 'three'), other = path.join(deps, 'three-webgpu');
    for (const item of [root, own, other]) fs.mkdirSync(item, { recursive: true });
    for (const item of [own, other]) fs.writeFileSync(path.join(item, 'fixture.txt'), 'fixture');
    fs.symlinkSync(deps, path.join(root, 'node_modules'), 'junction');
    fs.symlinkSync(other, path.join(own, 'linked'), 'junction');
    let response;
    const modules = moduleProbe({ root, onRequest(fn) { response = fn; return () => { response = null; }; } }, 'three');
    const observe = (url, expectedFile) => {
      const { file, status } = resolveRequest(fs.realpathSync(root), url, [fs.realpathSync(root), fs.realpathSync(deps)]);
      assert.equal(status, undefined);
      assert.equal(file, fs.realpathSync(expectedFile));
      response({ url, status: 200, file });
    };
    try {
      observe('/node_modules/three/fixture.txt', path.join(own, 'fixture.txt'));
      assert.equal(modules.result().pass, true);
      const url = '/node_modules/three/linked/fixture.txt';
      observe(url, path.join(other, 'fixture.txt'));
      assert.equal(modules.result().pass, false);
      assert.ok(modules.result().moduleLoads.includes(`outside-package: ${url}`));
    } finally { modules.stop(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('缺失和篡改冻结参照在进入浏览器前明确失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toon-reference-')), manifestPath = path.join(dir, manifestFile);
  try {
    await assert.rejects(runR187ToonRegression({ manifestPath }), { code: 'ENOENT', path: manifestPath });
    for (const item of [manifestFile, store]) fs.cpSync(path.join(ROOT, item), path.join(dir, item), { recursive: true });
    const blob = path.join(dir, store, 'toon.base.color.br.bin'), bytes = fs.readFileSync(blob);
    bytes[0] ^= 1;
    fs.writeFileSync(blob, bytes);
    await assert.rejects(runR187ToonRegression({ manifestPath }), { code: 'ERR_ASSERTION', message: /^toon\.base\.color compressedSha256/ });
    fs.unlinkSync(blob);
    await assert.rejects(runR187ToonRegression({ manifestPath }), { code: 'ENOENT', path: blob });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('单装 three@0.187.0 在独立 Node 进程执行整套 Toon 守卫', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  if (!dual) {
    assert.equal(toonTopology(), 'single');
    assert.equal(fs.existsSync(path.join(ROOT, 'node_modules/three-webgpu')), false);
    assert.deepEqual(result.frames.golden, loadReference().toon.frames);
    return;
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'toon-single-'));
  try {
    const dir = path.join(sandbox, 'site'), deps = path.join(sandbox, 'deps');
    fs.mkdirSync(dir);
    fs.mkdirSync(deps);
    fs.symlinkSync(deps, path.join(dir, 'node_modules'), 'junction');
    for (const item of ['engine/shade', 'engine/render/lib', 'core/foundation', 'tools/lib/cli.mjs', 'tools/baseline/regression-reference.mjs',
      'tests/ci/browser.mjs', 'tools/run-tests.mjs', 'tools/env/lib',
      'docs/quality/r187-toon-regression.json', 'docs/quality/r187-toon-regression.md', manifestFile, store]) {
      fs.cpSync(path.join(ROOT, item), path.join(dir, item), { recursive: true });
    }
    fs.cpSync(path.join(ROOT, 'node_modules/three-webgpu'), path.join(dir, 'node_modules/three'), { recursive: true, dereference: true });
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules/playwright-core')), path.join(dir, 'node_modules/playwright-core'), 'junction');
    const dependencies = { three: '0.187.0' };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
    const lock = { packages: { '': { dependencies }, 'node_modules/three': { version: '0.187.0' } } };
    const lockFile = path.join(dir, 'package-lock.json');
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'engine/shade/r187-toon-regression.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stdout + child.stderr);
    assert.match(child.stdout, /# fail 0\b/);
    assert.match(child.stdout, /# skipped 0\b/);
    const counts = child.stdout.match(/single frozen: 12\/12 positive[^\n]*/);
    assert.ok(counts, child.stdout);
    const total = Number(child.stdout.match(/^# tests (\d+)$/m)?.[1]);
    const passed = Number(child.stdout.match(/^# pass (\d+)$/m)?.[1]);
    assert.ok(total > 0 && passed === total, child.stdout);
    t.diagnostic(`${counts[0]} (${total} tests, ${passed} pass, 0 fail, 0 skipped)`);
    const alias = path.join(dir, 'node_modules/three-webgpu');
    fs.mkdirSync(alias);
    assert.throws(() => toonTopology(dir), /^Error: env\.three-topology：three-webgpu /);
    const cli = spawnSync(process.execPath, ['engine/shade/r187-toon-regression.mjs'], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(cli.status, 3, `拓扑环境错误应 exit 3，实际 ${cli.status}：${cli.stdout}${cli.stderr}`);
    assert.match(cli.stderr, /env\.three-topology：three-webgpu/);
    fs.rmdirSync(alias);
    const installed = path.join(dir, 'node_modules/three/package.json'), original = fs.readFileSync(installed);
    fs.writeFileSync(installed, JSON.stringify({ ...JSON.parse(original), version: '0.170.0' }));
    assert.throws(() => toonTopology(dir), /^Error: env\.three-topology：three /);
    fs.writeFileSync(installed, original);
    lock.packages['node_modules/three'].version = '0.170.0';
    fs.writeFileSync(lockFile, JSON.stringify(lock));
    assert.throws(() => toonTopology(dir), /^Error: env\.three-topology：three /);
  } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
});

test('CLI：缺浏览器（BEIMING_CHROME 指向不存在文件）按契约退出码 3', () => {
  const real = path.join(ROOT, 'engine/shade/r187-toon-regression.mjs');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-no-chrome-'));
  try {
    const bad = spawnSync(process.execPath, [real], { encoding: 'utf8', env: { ...process.env, BEIMING_CHROME: path.join(d, 'no-such-chrome') } });
    assert.equal(bad.status, 3, `应当 exit 3，实际 ${bad.status}：${bad.stdout}${bad.stderr}`);
    if (!dual) assert.match(bad.stderr, /提示：/, bad.stderr);   // 单装走未捕获路径：必须打印 hint 再退 3
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('单装重判不依赖对象引用：golden 帧值相同（引用不同）也直接返回冻结结论，不多包一层 frozenOracle', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  const reference = loadReference();
  const golden = reference.toon.frames;
  const clone = f => ({ base: { color: Buffer.from(f.base.color), id: Buffer.from(f.base.id) },
    idref: Object.fromEntries(Object.entries(f.idref ?? {}).map(([k, v]) => [k, Buffer.from(v)])) });
  const byRef = judgeToonRegression({ ...result, topology: 'single', frames: { ...result.frames, golden } }, reference);
  const byVal = judgeToonRegression({ ...result, topology: 'single', frames: { ...result.frames, golden: clone(golden) } }, reference);
  assert.equal('frozenOracle' in byRef, false, '引用相同不该嵌套 frozenOracle');
  assert.equal('frozenOracle' in byVal, false, '值相同但引用不同（JSON 副本重判）也不该嵌套 frozenOracle');
  assert.equal(byRef.overallPass, true);
  assert.deepEqual(byVal.cases.map(c => c.id), byRef.cases.map(c => c.id));
});

test('省略拓扑但显式传 reference 时不走 legacy：冻结参照检查仍生效', async t => {
  const result = await run();
  if (result.skipped) return t.skip(result.skipped);
  const reference = loadReference();
  const { topology, ...noTopology } = result;
  // legacy 只看实时 r170 金标准、看不到 reference；显式 reference 的像素漂移必须被 frozenOracle 抓住
  const color = reference.toon.frames.base.color;
  for (let i = 0; i < 4096; i++) color[i * 4] ^= 128;
  const judged = judgeToonRegression(noTopology, reference);
  assert.equal(judged.frozenOracle.cases[0].pass, false, '显式 reference 的像素漂移应被冻结参照检查拒绝（legacy 会漏）');
  assert.equal(judged.overallPass, false);
});

test('模块请求把 data:/blob: 非 HTTP 请求单独记为 non-http 并判不过', () => {
  const server = createServer({ root: ROOT });
  const modules = moduleProbe(server, candidatePackage);
  try {
    modules.request('data:text/javascript,export{}');
    modules.request('blob:https://example.com/id-1');
    const { moduleLoads, pass } = modules.result();
    assert.ok(moduleLoads.includes('non-http:data:'));
    assert.ok(moduleLoads.includes('non-http:blob:'));
    assert.equal(pass, false, '非 HTTP 模块请求不能算通过');
  } finally { modules.stop(); }
});

test('外部来源模块请求按 origin + pathname 脱敏，不带 query / hash', () => {
  const server = createServer({ root: ROOT });
  const modules = trackToonModules(server, probeBase, `/node_modules/${candidatePackage}/`);
  try {
    modules.request('https://evil.example.com/steal?secret=abc123#frag');
    const { moduleLoads, pass } = modules.result();
    assert.ok(moduleLoads.includes('https://evil.example.com/steal'), moduleLoads.join(', '));
    assert.equal(moduleLoads.some(u => u.includes('secret') || u.includes('#frag')), false, '脱敏后不得泄露 query / hash');
    assert.equal(pass, false);
  } finally { modules.stop(); }
});

test('regionState 与 reportMarkdown：pass=true 但 reference.pass=false 时显示参照不通过，不显示没变', () => {
  assert.equal(regionState({ pass: true }), '没变');
  assert.equal(regionState({ pass: false }), '变了');
  assert.equal(regionState({ pass: true, reference: { pass: true } }), '没变');
  assert.equal(regionState({ pass: true, reference: { pass: false } }), '参照不通过');
  const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/quality/r187-toon-regression.json'), 'utf8'));
  report.goldenAnchor.regions = report.goldenAnchor.regions.map((r, i) => ({ ...r, reference: { maxBlockDiff: r.maxBlockDiff, meanBlockDiff: r.meanBlockDiff, pass: i !== 0 } }));
  const md = reportMarkdown(report);
  assert.match(md, /\| `bands-rim-fill-sky` \| [^|\n]+ \| [^|\n]+ \| \*\*参照不通过\*\* \|/);
  assert.doesNotMatch(md, /\| `bands-rim-fill-sky` \| [^|\n]+ \| [^|\n]+ \| 没变 \|/);
  assert.match(md, /\| `shadow-deform` \| [^|\n]+ \| [^|\n]+ \| 没变 \|/);
});

test('M2 变异：删除 frozen.shaders 对 reference.materials 的交叉核对后，篡改参照材质摘要必须被拦', async t => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  const { checkGolden } = await import('./r187-toon-regression.golden.mjs');
  const reference = loadReference().toon;
  const rgba = res.frames.candidate.base.color;
  assert.deepEqual(checkGolden(rgba, QW * 2, reference, res.candidateDigests).shadersChanged, [], '未篡改时交叉核对应为空');
  const key = 'plain/default';
  reference.materials.cases[key].shadersSha256 = 'f'.repeat(64);
  const out = checkGolden(rgba, QW * 2, reference, res.candidateDigests);
  assert.ok(out.shadersChanged.includes(`${key}：着色器源码`), `交叉核对应报 ${key}：着色器源码，实际 ${JSON.stringify(out.shadersChanged)}`);
  assert.equal(out.pass, false);
});

test('M6 变异：删除 r.reference.pass 门后，篡改冻结缩略图参照必须使整体不过门', async t => {
  const res = await run();
  if (res.skipped) return t.skip(res.skipped);
  const { checkGolden } = await import('./r187-toon-regression.golden.mjs');
  const reference = loadReference().toon;
  const rgba = res.frames.candidate.base.color;
  assert.equal(checkGolden(rgba, QW * 2, reference, res.candidateDigests).pass, true, '未篡改时参照缩略图应过门');
  reference.thumb['bands-rim-fill-sky'][0] ^= 128;
  const out = checkGolden(rgba, QW * 2, reference, res.candidateDigests);
  const region = out.regions.find(r => r.id === 'bands-rim-fill-sky');
  assert.equal(region.pass, true, '与 golden.json 冻结缩略图仍一致，r.pass 应保持 true');
  assert.equal(region.reference.pass, false, '被篡改的参照缩略图必须被 reference.pass 判为不通过');
  assert.equal(out.pass, false, 'r.reference.pass 门必须拖垮整体判定');
});

test('sameGoldenFrames：缺键合成的 undefined 不再误判相等（hasOwn 存在性比对）', () => {
  const buf = Buffer.from([1, 2, 3, 4]);
  const base = { color: buf, id: buf };
  const copy = (idref) => ({ base: { color: Buffer.from(buf), id: Buffer.from(buf) }, idref });
  assert.equal(sameGoldenFrames(copy({ a: Buffer.from(buf) }), copy({ a: Buffer.from(buf) })), true, '字节值相同即同一份参照');
  // a 有键 k 且值为 undefined，b 缺该键（换成别的键）：旧实现 sameBytes(undefined, undefined) 会误判相等
  assert.equal(sameGoldenFrames({ base, idref: { k: undefined } }, { base, idref: { other: buf } }), false, '缺键合成的 undefined 不得误判相等');
  assert.equal(sameGoldenFrames({ base: {}, idref: {} }, { base: { color: buf }, idref: {} }), false, 'base 缺 color 键不得误判相等');
  assert.equal(sameGoldenFrames({ base, idref: { a: buf } }, { base, idref: { a: Buffer.from([9, 9, 9, 9]) } }), false, '字节不同不得判同');
});

test('模块请求：非 http(s) 方案（file: 等）记为 non-http:<scheme>，不拼出 null<pathname>', () => {
  const server = createServer({ root: ROOT });
  const modules = moduleProbe(server, candidatePackage);
  try {
    modules.request('file:///etc/passwd');
    const { moduleLoads } = modules.result();
    assert.ok(moduleLoads.includes('non-http:file:'), moduleLoads.join(', '));
    assert.equal(moduleLoads.some((u) => u.startsWith('null')), false, '不透明 origin 不得拼出 null<pathname>');
  } finally { modules.stop(); }
});
