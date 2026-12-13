// A 路线的仓库规则、模版契约与命令约定：node --test tests/style/route-a.test.mjs
// 规则在仓库外搭的小仓库上跑（tools/repo-check/core/context.mjs 的 createContext，与 node tools/repo-check.mjs --root 同一套上下文），
// 用反例（未登记的 lookPreset、断开的镜头表、越界的事件、缺字的子集、坏掉的变体表）证明规则会失败；不碰仓库里的作品。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createContext } from '../../tools/repo-check/core/context.mjs';
import { loadRules } from '../../tools/repo-check/core/loader.mjs';
import { shotTable } from '../../engine/stage/film.js';
import { frameOf } from '../../engine/core/clock.js';
import { exposureTimes } from '../../engine/render/lib/yuv.mjs';
import { buildSpec } from '../../tools/film/commands/build.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RULES_DIR = path.join(ROOT, 'tools/repo-check/rules');
const TPL = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/a-webgl/template/film.json'), 'utf8'));
const { rules } = await loadRules(RULES_DIR);
const A = rules.filter(r => r.domain === 'route-a');
const rule = id => A.find(r => r.id === id);

// 小仓库：画风注册表 + 锁定文件、字体锁定清单 + 许可、给定的作品（每部片放上镜头模块的占位文件）
function miniRepo(films = {}, { template = false } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-route-a-'));
  const copy = rel => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.cpSync(path.join(ROOT, rel), path.join(d, rel), { recursive: true }); };
  for (const rel of ['engine/style', 'fonts/fonts.lock.json', 'fonts/licenses']) copy(rel);
  if (template) copy('routes/a-webgl/template');
  for (const [name, film] of Object.entries(films)) {
    fs.mkdirSync(path.join(d, 'films', name, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(d, 'films', name, 'film.json'), JSON.stringify(film));
    for (const s of film.shots || []) if (s.module) fs.writeFileSync(path.join(d, 'films', name, s.module), '// 测试用');
  }
  return d;
}
const instance = (over = {}) => Object.assign(JSON.parse(JSON.stringify(TPL).replaceAll('{{NAME}}', 'tst').replaceAll('{{TITLE}}', '晨渡')), over);
const errors = async (id, root) => (await rule(id).run(createContext({ root }))).filter(f => f.level === 'error').map(f => f.message);
const cleanup = d => fs.rmSync(d, { recursive: true, force: true });

test('规则文件按治理骨架的加载器加载：7 条 route-a 规则，id 与目录一致', () => {
  assert.deepEqual(A.map(r => r.id).sort(), ['route-a.film-fonts', 'route-a.film-style', 'route-a.film-timeline', 'route-a.fonts-lock', 'route-a.kun-variants', 'route-a.plates', 'route-a.style-registry']);
});

test('当前仓库：已跟踪的内容 route-a 规则没有错误（node tools/repo-check.mjs --only route-a --json）', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/repo-check.mjs'), '--only', 'route-a', '--json'], { encoding: 'utf8' });
  const env = JSON.parse(r.stdout);
  const mine = env.data.findings.filter(f => f.rule.startsWith('route-a.'));
  // 本地在制、还没提交的作品（例如刚 beiming new、还没跑 subset）不让单元测试变红——那是 check:repo 的事；不是 git 检出时 films/ 一律不看
  const g = spawnSync('git', ['-C', ROOT, 'ls-files', '--', 'films'], { encoding: 'utf8' });
  const tracked = new Set(g.status === 0 ? g.stdout.split('\n').map(f => /^films\/([^/]+)\//.exec(f)?.[1]).filter(Boolean) : []);
  const local = f => { const m = /^films\/([^/]+)\//.exec(f.file || ''); return !!m && !tracked.has(m[1]); };
  assert.deepEqual(mine.filter(f => f.level === 'error' && !local(f)), []);
  assert.equal(env.data.rules.filter(x => x.id.startsWith('route-a.')).length, 7);
  assert.ok(mine.some(f => f.rule === 'route-a.film-style' && /beiming-original@v1/.test(f.message)), '模版的画风被核对过');
});

test('未登记的 lookPreset、别的画风的预设、越界的镜头覆盖、没登记的画风都让 film-style 失败', async () => {
  const bad = instance();
  bad.shots = bad.shots.map((s, i) => (i === 0 ? { ...s, lookPreset: 'beiming-original@v1/closeup' } : { ...s, lookOverrides: { paper: { strength: 0.5 } } }));
  const other = instance({ style: { id: 'beiming-original', version: 2 } });
  const d = miniRepo({ bad, other });
  try {
    const e = (await errors('route-a.film-style', d)).join('\n');
    assert.match(e, /closeup/);
    assert.match(e, /超出允许范围/);
    assert.match(e, /beiming-original@v2 没有登记/);
  } finally { cleanup(d); }
});

test('镜头表断开、没覆盖到片尾、事件不在所属镜头里、事件帧不是整数，film-timeline 都报错', async () => {
  const f = instance();
  f.shots = [{ ...f.shots[0], out: f.shots[0].out - 12 }, { ...f.shots[1] }];
  f.events = [...f.events, { id: 'x', frame: 10, shot: 'S2' }, { id: 'y', frame: 3.5, shot: 'S1' }];
  f.output = { ...f.output, frameCount: f.output.frameCount + 32 };
  const d = miniRepo({ f });
  try {
    const e = (await errors('route-a.film-timeline', d)).join('\n');
    assert.match(e, /上一镜到第 \d+ 帧为止/);
    assert.match(e, new RegExp(`frameCount 是 ${f.output.frameCount}`));
    assert.match(e, /事件 x 在第 10 帧，不在镜头 S2/);
    assert.match(e, /事件 y 的 frame 要是整数帧/);
  } finally { cleanup(d); }
});

test('镜像作品（mirror.paths = repo，如 P05 的 films/beiming-10s）：模块按仓库根找、没写 lookPreset 只记提示；照模版做的作品没写仍报错', async () => {
  const mir = { schemaVersion: 2, id: 'mir', title: '北冥', route: 'a', backend: 'three', mirror: { paths: 'repo', frozen: true },
    output: { profile: 'beiming-1040p24', width: 1920, height: 1040, fps: 24, frameCount: 120 },
    shots: [{ id: 'A', in: 0, out: 72, module: 'films/beiming-10s/src/shotA.js' }, { id: 'B', in: 72, out: 120, module: 'films/beiming-10s/src/shotB.js' }],
    events: [{ id: 'touch', frame: 84, shot: 'B' }], style: { id: 'beiming-original', version: 1 } };
  const plain = instance();
  delete plain.shots[0].lookPreset;
  const d = miniRepo({ plain });
  fs.mkdirSync(path.join(d, 'films/mir'));   // miniRepo 把占位模块放在作品目录里；镜像作品的模块在仓库根，这里自己摆
  fs.writeFileSync(path.join(d, 'films/mir/film.json'), JSON.stringify(mir));
  fs.mkdirSync(path.join(d, 'films/beiming-10s/src'), { recursive: true });
  fs.writeFileSync(path.join(d, 'films/beiming-10s/src/shotA.js'), '// 测试用');
  const of = async (id, name) => (await rule(id).run(createContext({ root: d }))).filter(f => f.file === `films/${name}/film.json`);
  try {
    let tl = (await of('route-a.film-timeline', 'mir')).filter(f => f.level === 'error').map(f => f.message);
    assert.deepEqual(tl, ['镜头 B 的模块 films/beiming-10s/src/shotB.js 不存在'], 'shotA 在仓库根找到了，shotB 缺了照样报');
    fs.writeFileSync(path.join(d, 'films/beiming-10s/src/shotB.js'), '// 测试用');
    tl = await of('route-a.film-timeline', 'mir');
    assert.deepEqual(tl.filter(f => f.level === 'error'), []);
    const st = await of('route-a.film-style', 'mir');
    assert.deepEqual(st.filter(f => f.level === 'error'), []);
    assert.ok(st.some(f => f.level === 'info' && /镜像作品，2 个镜头没写 lookPreset/.test(f.message)));
    const pe = (await of('route-a.film-style', 'plain')).filter(f => f.level === 'error').map(f => f.message).join('\n');
    assert.match(pe, /镜头 S1 没写 lookPreset（A 模版的页面按它取后期预设/);
  } finally { cleanup(d); }
});

test('作品字体：没生成子集、子集缺字、子集文件被改、source 不在锁定清单里，film-fonts 都报错', async () => {
  const f = instance(), g = instance({ fonts: [{ family: 'BM Title', source: 'no-such-font' }, TPL.fonts[1]] });
  const d = miniRepo({ f, g });
  try {
    let e = (await errors('route-a.film-fonts', d)).join('\n');
    assert.match(e, /还没生成本片的字体子集/);
    assert.match(e, /no-such-font 不在 fonts\/fonts\.lock\.json/);
    const fd = path.join(d, 'films', 'f', 'fonts'), woff = Buffer.from('x'), h = crypto.createHash('sha256').update(woff).digest('hex');
    fs.mkdirSync(fd);
    const sub = TPL.texts.find(t => t.id === 'subtitle').text;
    fs.writeFileSync(path.join(fd, 'fonts.json'), JSON.stringify({ schemaVersion: 1, fonts: [
      { family: 'BM Title', file: 't.woff2', chars: '晨', sha256: h }, { family: 'BM Text', file: 's.woff2', chars: sub, sha256: h }] }));
    fs.writeFileSync(path.join(fd, 't.woff2'), woff);
    fs.writeFileSync(path.join(fd, 's.woff2'), 'changed');
    e = (await errors('route-a.film-fonts', d)).join('\n');
    assert.match(e, /文字 title 缺字 渡/);
    assert.match(e, /s\.woff2 与清单记的 sha256 不一致/);
  } finally { cleanup(d); }
});

test('画风注册表：锁定文件与登记表的认可状态不一致、候选写了认可、基准帧不在，style-registry 都报错', async () => {
  const d = miniRepo();
  try {
    const rf = path.join(d, 'engine/style/registry.json'), reg = JSON.parse(fs.readFileSync(rf, 'utf8'));
    fs.mkdirSync(path.join(d, 'media'));
    for (const b of reg.styles[0].baselineFrames) fs.writeFileSync(path.join(d, b), '基准帧占位');
    assert.deepEqual(await errors('route-a.style-registry', d), [], '原样复制的注册表合格');
    fs.rmSync(path.join(d, 'media', 'shot_1.6.jpg'));
    reg.styles[0].userApproval = 'approved';
    reg.candidates[0].userApproval = 'approved';
    fs.writeFileSync(rf, JSON.stringify(reg));
    const e = (await errors('route-a.style-registry', d)).join('\n');
    assert.match(e, /认可状态不一致/);
    assert.match(e, /候选 tonal-40 写了认可状态/);
    assert.match(e, /基准帧 media\/shot_1\.6\.jpg 不存在/);
  } finally { cleanup(d); }
});

test('字体锁定清单：许可全文被改过、只收 OFL，fonts-lock 都报错', async () => {
  const d = miniRepo();
  try {
    assert.deepEqual(await errors('route-a.fonts-lock', d), []);
    fs.appendFileSync(path.join(d, 'fonts/licenses/OFL-mashanzheng.txt'), '\n多了一行');
    const lf = path.join(d, 'fonts/fonts.lock.json'), lock = JSON.parse(fs.readFileSync(lf, 'utf8'));
    lock.fonts[1].license = 'Apache-2.0';
    fs.writeFileSync(lf, JSON.stringify(lock));
    const e = (await errors('route-a.fonts-lock', d)).join('\n');
    assert.match(e, /许可全文的 sha256 与清单不一致/);
    assert.match(e, /只收 OFL-1\.1/);
  } finally { cleanup(d); }
});

test('鲲变体表：模块不存在、认可状态不认识，kun-variants 报错', async () => {
  const d = miniRepo();
  try {
    const e = (await errors('route-a.kun-variants', d)).join('\n');
    assert.match(e, /src\/kun\.js 不存在/, '小仓库里没有 src/，变体表的模块缺失要报出来');
    const rf = path.join(d, 'engine/style/registry.json'), reg = JSON.parse(fs.readFileSync(rf, 'utf8'));
    reg.variants.kun.items[0].approval = 'ok';
    fs.writeFileSync(rf, JSON.stringify(reg));
    assert.match((await errors('route-a.kun-variants', d)).join('\n'), /认可状态 "ok" 不认识/);
  } finally { cleanup(d); }
});

test('模版 film.json 是 v2 且自洽：画幅 1920×1080 web-1080p24、事件按帧给、gates 三道闸、下一步走统一出片命令', () => {
  assert.equal(TPL.schemaVersion, 2);
  assert.equal(TPL.route, 'a');
  assert.equal(TPL.backend, 'three');
  assert.equal(TPL.title, '{{TITLE}}');
  assert.equal(TPL.output.profile, 'web-1080p24');
  assert.deepEqual([TPL.output.width, TPL.output.height, TPL.output.fps], [1920, 1080, 24]);
  assert.ok(Number.isInteger(TPL.output.frameCount));
  for (const g of ['look', 'animatic', 'final']) assert.equal(TPL.gates[g], 'required');
  for (const e of TPL.events) assert.ok(Number.isInteger(e.frame) && e.audio && e.visual, `事件 ${e.id} 要有整数帧和声画两侧的名字`);
  assert.equal(TPL.aigc.contains, true, '天空底板是 AI 生成，要写明（D11）');
  assert.ok(TPL.style.baseline && TPL.style.lock, 'A 路线写视觉基准与风格锁定文件（P05 的 style-baseline-missing）');
  assert.ok(!('dur' in TPL) && !('size' in TPL) && !('poster' in TPL), 'v1 的 dur / size / poster 不再出现');
  const runs = (TPL.next || []).map(s => s.run.join(' '));
  assert.ok(runs.some(r => r.startsWith('node tools/fonts/subset.mjs')), '下一步先生成本片字体子集');
  assert.ok(runs.some(r => /^beiming film build /.test(r)), '出片走统一入口 beiming film build');
  assert.ok(!runs.some(r => /build\.sh/.test(r)), '模版不再带 build.sh');
});

test('A 路线命令：--help 都退出 0、写到 stdout 且不写文件；未知参数都退出 2；--json 输出单个信封', () => {
  const cmds = ['tools/fonts/subset.mjs', 'tools/fonts/fetch.mjs', 'tools/lookdev/sweep.mjs', 'tools/plates/check.mjs', 'tools/plates/bleed.mjs'];
  for (const c of cmds) {
    const h = spawnSync(process.execPath, [path.join(ROOT, c), '--help'], { encoding: 'utf8' });
    assert.equal(h.status, 0, `${c} --help`);
    assert.match(h.stdout, /用法/, `${c} --help 输出到 stdout`);
    assert.match(h.stdout, /退出码/);
    const u = spawnSync(process.execPath, [path.join(ROOT, c), '--no-such-flag', '--json'], { encoding: 'utf8' });
    assert.equal(u.status, 2, `${c} --no-such-flag`);
    const env = JSON.parse(u.stdout);
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'usage.unknown-option');
  }
});

test('A 模版页面入口按整数帧切镜头：循环小数切点与显示层同帧切换，且首尾不接的镜头表会报错', () => {
  const src = fs.readFileSync(path.join(ROOT, 'routes/a-webgl/template/main.js'), 'utf8');
  const pushMatch = /shots\.push\((\{[^\n]+\})\);/.exec(src);
  assert.ok(pushMatch, '模版 main.js 应通过 shots.push(...) 组装镜头表');
  const runMatch = /await\s+film\.run\(\{([\s\S]*?)\}\);/.exec(src);
  assert.ok(runMatch, '模版 main.js 应调用 film.run(...)');
  const runBody = runMatch[1];
  const shotsPropMatch = /(?:^|,|\n)\s*shots\s*(?::\s*([^\n]+?))?\s*,\s*(?:\n|$)/.exec(runBody);
  assert.ok(shotsPropMatch, 'film.run(...) 参数应包含 shots 字段');
  const runShotsExpr = shotsPropMatch[1] ? shotsPropMatch[1].trim() : 'shots';

  // 直接执行 main.js 中的镜头表组装与传参表达式，交给真实 shotTable 校验
  const buildRunShots = new Function('filmShots', 'FPS', 'animatic', 'draft', 'makeShot', `
    const shots = [];
    for (const s of filmShots) {
      const tuned = makeShot(s.id);
      shots.push(${pushMatch[1]});
    }
    return ${runShotsExpr};
  `);
  const stubShot = id => ({ id, scene: {}, camera: {}, update() {}, look() { return {}; } });

  // 1. 切点在 71@24fps：传入 6 位小数秒 2.958333 时，显示层 frameOf 为 71（进入 S2），镜头表必须同步切到 S2
  const fps = 24, frameCount = 192;
  const runShots = buildRunShots(
    [{ id: 'S1', in: 0, out: 71 }, { id: 'S2', in: 71, out: frameCount }],
    fps,
    false,
    x => x,
    stubShot,
  );
  const table = shotTable(runShots, { fps, dur: frameCount / fps });
  const tCut = 2.958333;
  const fCut = frameOf(tCut, fps);
  assert.equal(fCut, 71);
  const hit = table.at(tCut, fCut);
  assert.equal(hit.ctx.shotId, 'S2', '循环小数切点传 6 位小数秒时，镜头应与显示层同步切入 S2');
  assert.equal(hit.ctx.inFrame, 71);
  assert.equal(hit.ctx.localFrame, 0);

  // 2. 自定义镜头 id 应透传给 shotTable
  const customShots = buildRunShots(
    [{ id: 'OPEN', in: 0, out: 71 }, { id: 'DAWN', in: 71, out: frameCount }],
    fps,
    false,
    x => x,
    stubShot,
  );
  const customTable = shotTable(customShots, { fps, dur: frameCount / fps });
  assert.equal(customTable.at(0, 0).ctx.shotId, 'OPEN');
  assert.equal(customTable.at(tCut, fCut).ctx.shotId, 'DAWN');

  // 3. 首尾不相接的镜头表（存在空档）必须触发 shotTable 校验报错
  const gappedShots = buildRunShots(
    [{ id: 'S1', in: 0, out: 70 }, { id: 'S2', in: 72, out: frameCount }],
    fps,
    false,
    x => x,
    stubShot,
  );
  assert.throws(() => shotTable(gappedShots, { fps, dur: frameCount / fps }), /不相接/);
});

test('A 模版页面入口：时间超采样切镜不串镜（24/25/30 fps），默认单样本 192 帧与旧秒切点逐帧一致', () => {
  const src = fs.readFileSync(path.join(ROOT, 'routes/a-webgl/template/main.js'), 'utf8');
  const pushMatch = /shots\.push\((\{[^\n]+\})\);/.exec(src);
  assert.ok(pushMatch, '模版 main.js 应通过 shots.push(...) 组装镜头表');
  const runMatch = /await\s+film\.run\(\{([\s\S]*?)\}\);/.exec(src);
  assert.ok(runMatch, '模版 main.js 应调用 film.run(...)');
  const runBody = runMatch[1];
  const shotsPropMatch = /(?:^|,|\n)\s*shots\s*(?::\s*([^\n]+?))?\s*,\s*(?:\n|$)/.exec(runBody);
  assert.ok(shotsPropMatch, 'film.run(...) 参数应包含 shots 字段');
  const runShotsExpr = shotsPropMatch[1] ? shotsPropMatch[1].trim() : 'shots';

  const buildRunShots = new Function('filmShots', 'FPS', 'animatic', 'draft', 'makeShot', `
    const shots = [];
    for (const s of filmShots) {
      const tuned = makeShot(s.id);
      shots.push(${pushMatch[1]});
    }
    return ${runShotsExpr};
  `);
  const stubShot = id => ({ id, scene: {}, camera: {}, update() {}, look() { return {}; } });

  // 1. 模版默认 24 fps / 192 帧（切点 72）、25 fps（切点 50）、30 fps（循环小数切点 71），显式传输出帧下 4 样本快门 1 全无串镜且保留样本时刻
  for (const { fps, total, cut, filmShots } of [
    { fps: TPL.output.fps, total: TPL.output.frameCount, cut: TPL.shots[1].in, filmShots: TPL.shots },
    { fps: 25, total: 100, cut: 50, filmShots: [{ id: 'S1', in: 0, out: 50 }, { id: 'S2', in: 50, out: 100 }] },
    { fps: 30, total: 120, cut: 71, filmShots: [{ id: 'S1', in: 0, out: 71 }, { id: 'S2', in: 71, out: 120 }] },
  ]) {
    const dur = total / fps;
    const table = shotTable(buildRunShots(filmShots, fps, false, x => x, stubShot), { fps, dur });
    const prevTimes = exposureTimes((cut - 1) / fps, 4, 1, fps, dur);
    const prevHits = prevTimes.map(t => table.at(t, frameOf(t, fps), cut - 1));
    assert.deepEqual(prevHits.map(h => h.ctx.shotId), ['S1', 'S1', 'S1', 'S1'], `${fps} fps 切点前第 ${cut - 1} 帧 4 个曝光样本应全取 S1`);
    prevHits.forEach((h, i) => assert.ok(Math.abs(h.ctx.localT - prevTimes[i]) < 1e-12, `${fps} fps S1 保留样本时刻`));

    const cutTimes = exposureTimes(cut / fps, 4, 1, fps, dur);
    const cutHits = cutTimes.map(t => table.at(t, frameOf(t, fps), cut));
    assert.deepEqual(cutHits.map(h => h.ctx.shotId), ['S2', 'S2', 'S2', 'S2'], `${fps} fps 切点第 ${cut} 帧 4 个曝光样本应全取 S2`);
    cutHits.forEach((h, i) => assert.ok(Math.abs(h.ctx.localT - (cutTimes[i] - cut / fps)) < 1e-12, `${fps} fps S2 保留样本时刻`));
  }

  // 2. 循环小数切点 71@24fps 传 6 位小数 2.958333 仍与显示层 frameOf 同帧切换
  const cut71 = shotTable(
    buildRunShots([{ id: 'S1', in: 0, out: 71 }, { id: 'S2', in: 71, out: 192 }], 24, false, x => x, stubShot),
    { fps: 24, dur: 192 / 24 },
  );
  const f71 = frameOf(2.958333, 24);
  assert.equal(f71, 71);
  assert.equal(cut71.at(2.958333, f71).ctx.shotId, 'S2');

  // 3. 默认单样本下，模版 192 帧（0..191）逐帧选镜与旧 { at: s.in / FPS } 写法完全一致
  const tplFps = TPL.output.fps, tplCount = TPL.output.frameCount, tplDur = tplCount / tplFps;
  const newTable = shotTable(buildRunShots(TPL.shots, tplFps, false, x => x, stubShot), { fps: tplFps, dur: tplDur });
  const legacyTable = shotTable(
    TPL.shots.map(s => ({ at: s.in / tplFps, id: s.id, shot: stubShot(s.id) })),
    { fps: tplFps, dur: tplDur },
  );
  for (let k = 0; k < tplCount; k++) {
    const t = k / tplFps;
    assert.equal(newTable.at(t, frameOf(t, tplFps)).ctx.shotId, legacyTable.at(t, k).ctx.shotId, `单样本第 ${k} 帧应与旧秒切点一致`);
  }

  // 4. 显示层 draw 回调保持默认单样本口径（按 frameOf(t, FPS) 算帧号），确保任意实数时刻与基线一致
  const drawMatch = /draw\s*:\s*([^\n]+)/.exec(runBody);
  assert.ok(drawMatch, 'film.run 应包含 draw 回调');
  assert.match(drawMatch[1], /frameOf\s*\(\s*t\s*,\s*FPS\s*\)/, 'draw 回调应保持 frameOf(t, FPS) 与基线一致');
});

test('A 路线手册与模版说明对齐 build 的默认自动交付口径：区分 --final 与 --delivery-mode review', () => {
  assert.ok(buildSpec.options['--delivery-mode'], 'build 命令支持 --delivery-mode');
  assert.match(buildSpec.options['--final'].help, /--delivery-mode review/);

  const routeDoc = fs.readFileSync(path.join(ROOT, 'routes/a-webgl/README.md'), 'utf8');
  const tplDoc = fs.readFileSync(path.join(ROOT, 'routes/a-webgl/template/README.md'), 'utf8');
  const tplFilm = JSON.parse(fs.readFileSync(path.join(ROOT, 'routes/a-webgl/template/film.json'), 'utf8'));

  // 1. A 路线手册：不得暗示 --final 默认必拦人工前置闸，三道闸说明与表格须标明 --delivery-mode review
  assert.doesNotMatch(routeDoc, /不加\s*`--final`\s*的工作版不查闸门/, '路线手册不应暗示仅工作版不查人工前置闸');
  const gateParaMatch = /\*\*从定调到交付：三道闸\*\*[^\n]+/.exec(routeDoc);
  assert.ok(gateParaMatch, '路线手册应包含三道闸说明段');
  assert.match(gateParaMatch[0], /--delivery-mode review/, '三道闸说明段应区分默认 --final 与 --delivery-mode review');
  const lookRow = routeDoc.split('\n').find(l => /\*\*look 闸\*\*/.test(l));
  const animaticRow = routeDoc.split('\n').find(l => /\*\*animatic 闸\*\*/.test(l));
  assert.ok(lookRow && /--delivery-mode review/.test(lookRow), '流程表 look 闸行应注明人工审阅模式 --delivery-mode review');
  assert.ok(animaticRow && /--delivery-mode review/.test(animaticRow), '流程表 animatic 闸行应注明人工审阅模式 --delivery-mode review');

  // 2. 模版 README：须区分默认 --final 与 --delivery-mode review
  assert.match(tplDoc, /--delivery-mode review/, '模版 README 应写明人工审阅模式需加 --delivery-mode review');
  assert.doesNotMatch(tplDoc, /不加\s*`--final`\s*是不查闸门的工作版/, '模版 README 不应暗示 --final 默认必查人工前置闸');

  // 3. 模版 film.json 的 next[build] 提示：须区分默认 --final 与 --delivery-mode review
  const buildNext = (tplFilm.next || []).find(s => Array.isArray(s.run) && s.run.includes('build'));
  assert.ok(buildNext, '模版 film.json 的 next 应包含 build 步骤');
  assert.match(buildNext.title, /--delivery-mode review/, '模版 film.json 的 build 说明应写明人工闸需加 --delivery-mode review');
  assert.doesNotMatch(buildNext.title, /终渲加 --final，要先过 look 与 animatic 闸/, '模版 film.json 不应写 --final 默认先过人工前置闸');
});
