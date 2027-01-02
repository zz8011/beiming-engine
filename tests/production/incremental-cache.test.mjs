// E1 增量编译正确性与保守失效（Fail-Closed）负向/正向回归单测
// SHIFT_LEFT_GUARD: 覆盖 WonderX A05 ripple+12f 全局时间 t 静默脏缓存雷，以及其余 7 类依赖变更与缓存元数据损坏负样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '../../engine/core/hash.js';
import {
  SHOT_SOURCE_FILE_MARK,
  auditShotSourceClock,
  classifyImportSpec,
  proveShotLocalClock,
  pureSinkArg0Violation,
} from '../../engine/production/shot-clock-audit.mjs';
import {
  classifyLocalImport,
  decodeImportPath,
  filmIncrementalDigest,
  planIncrementalInvalidation,
  resolveShotDependencies,
  shotLayerSignatures,
  shotSignature,
} from '../../engine/production/incremental.js';
import {
  pageTiming,
  retimeShot,
} from '../../engine/production/timeline.js';
import { createDeckModel } from '../../engine/stage/deck.js';
import { validateFilm } from '../../engine/production/film.js';
import { isCachedFrameValid, lookup, store } from '../../tools/film/lib/cache.mjs';
import { collectShotSources, pageTrees } from '../../engine/render/build.mjs';
import { MIME, resolveRequest } from '../../engine/render/lib/server.mjs';
import { pageFrameCacheKey } from '../../tools/film/commands/frames.mjs';
import { fileHash, hashJson, hashTree } from '../../tools/film/lib/repo.mjs';
import { build30Edits, evaluateBenchmarkVerdict, runBenchmark } from '../../benchmarks/e1-incremental/run-e1-benchmark.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { REPO, minimalFilm } from './helpers.mjs';

const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8'));

const wonderxDir = path.join(REPO, 'films', 'wonderx');
const wonderxSources = raw => collectShotSources({ film: { dir: wonderxDir, pageDir: wonderxDir, raw } });
const preMigrationWonderx = () => {   // 迁移前的 wonderx：没有局部时钟、固定原点、局部随机流的声明
  const raw = readJson(path.join(wonderxDir, 'film.json'));
  for (const s of raw.shots) { delete s.clockOriginFrame; delete s.dependencies; }
  return raw;
};

// 镜头时钟证明用的最小页面：入口文件（含 update 调用点）+ 一层 import（场景模块，含 update 定义）
const proofPage = (call = 'activeAct.update(progress, clockT, pointer)', extra = '', scene = '', progress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1);', updateDef = 'function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }') => ({
  entry: [
    "import { pageTiming } from '../../engine/production/timeline.js';",
    "import { makeScene } from './scene.js';",
    "const film = await (await fetch('./film.json')).json();",
    'const timing = pageTiming(film);',
    'const activeAct = makeScene();',
    'function render(t, input = {}) {',
    '  const { shot: id, localFrame, clockT } = timing.at(t);',
    `  ${progress}`,
    `  ${call};`,
    extra,
    '}',
  ].join('\n'),
  imports: [
    ['export function makeScene() {', updateDef, '  return { update };', '}', scene].join('\n'),
  ],
});
const withEntry = (fn, ...args) => { const p = proofPage(...args); p.entry = fn(p.entry); return p; };
const proofFilm = () => minimalFilm({
  shots: [
    { id: 'S1', in: 0, out: 48, dependencies: { clock: 'local' } },
    { id: 'S2', in: 48, out: 96, clockOriginFrame: 48, dependencies: { clock: 'local', randomStream: 'local' } },
  ],
});

test('正测 1：WonderX 已迁镜头时钟——真实源码审计下 10 镜都是 local，首镜 ripple +12f 后下游 9 镜签名不变、只重渲 A01；迁移前的声明则全部失效', () => {
  const wonderx = readJson(path.join(wonderxDir, 'film.json'));
  const act05Src = fs.readFileSync(path.join(wonderxDir, 'scenes', 'act05_tsunami.js'), 'utf8');
  const retimed = retimeShot(wonderx, 'A01', { out: 732 }, { mode: 'ripple' }).film;
  const ctx = shotSources => ({ shotSources });

  // 1) 单看场景模块，审计仍然保守：act05_tsunami.js 的 update 读了时钟形参，没有页面调用点就证不了来源
  const audit = auditShotSourceClock(act05Src);
  assert.equal(audit.usesGlobalTime, true);
  assert.ok(audit.reasons.some(r => r.startsWith('update() reads global time parameter')));

  // 2) 真实渲染链口径（页面入口 + 一层 import）：10 镜 effective=local，靠的是镜头时钟证明
  const post = wonderxSources(wonderx);
  for (const s of wonderx.shots) {
    const deps = resolveShotDependencies(wonderx, s.id, ctx(post));
    assert.equal(deps.clock, 'local', s.id);
    assert.equal(deps.clockProof, 'shot-clock', s.id);
    assert.equal(proveShotLocalClock(post[s.id]).proven, true, s.id);
  }

  // 3) 迁移前回放：同一份真实源码，声明去掉后 10 镜全是 global，ripple 后 0 复用
  const before = preMigrationWonderx();
  const pre = wonderxSources(before);
  const beforeRetimed = retimeShot(before, 'A01', { out: 732 }, { mode: 'ripple' }).film;
  for (const s of before.shots) assert.equal(resolveShotDependencies(before, s.id, ctx(pre)).clock, 'global', s.id);
  assert.deepEqual(planIncrementalInvalidation(before, beforeRetimed, ctx(pre), ctx(pre)).reusedShots, []);

  // 4) 迁移后：A02–A10 的签名逐镜不变，失效计划只有 A01 整镜重渲（样本分母：下游 9 镜）
  for (const s of wonderx.shots.slice(1)) assert.equal(shotSignature(retimed, s.id, ctx(post)), shotSignature(wonderx, s.id, ctx(post)), s.id);
  const plan = planIncrementalInvalidation(wonderx, retimed, ctx(post), ctx(post));
  assert.deepEqual(plan.fullRebuildShots, ['A01']);
  assert.deepEqual(plan.reusedShots, wonderx.shots.slice(1).map(s => s.id));
  assert.deepEqual(plan.overlayOnlyShots, []);

  // 5) 原点是镜头内容：改它必须失效
  const reorigin = structuredClone(wonderx);
  reorigin.shots[4].clockOriginFrame += 1;
  assert.notEqual(shotSignature(reorigin, 'A05', ctx(post)), shotSignature(wonderx, 'A05', ctx(post)));
  assert.deepEqual(planIncrementalInvalidation(wonderx, reorigin, ctx(post), ctx(post)).fullRebuildShots, ['A05']);

  // 6) 零视觉：原点等于入点，页面拿到的镜头时钟与它一直传入的全局秒逐帧逐位相同（样本分母：全部 7,776 帧）
  const timing = pageTiming(wonderx);
  for (let f = 0; f < wonderx.output.frameCount; f++) assert.equal(timing.at(f / timing.fps).clockT, f / timing.fps, `第 ${f} 帧`);
});

test('正测 2：在前面增 / 删镜头，采用镜头时钟的下游镜头签名不变；新镜头整镜重渲（样本分母：下游 10 镜 / 9 镜）', () => {
  const wonderx = readJson(path.join(wonderxDir, 'film.json'));
  const c = { shotSources: wonderxSources(wonderx) };
  // 增：最前面插一镜 A00（48 帧），其余镜头与事件整体后移；各镜的时钟原点不动
  const inserted = structuredClone(wonderx);
  for (const s of inserted.shots) { s.in += 48; s.out += 48; }
  for (const e of inserted.events) { e.frame += 48; if (e.end !== undefined) e.end += 48; }
  inserted.shots.unshift({ id: 'A00', name: '新增片头', module: 'main.js', evaluation: 'absolute', in: 0, out: 48 });
  inserted.output.frameCount += 48;
  const ins = planIncrementalInvalidation(wonderx, inserted, c, c);
  assert.deepEqual(ins.fullRebuildShots, ['A00']);
  assert.deepEqual(ins.reusedShots, wonderx.shots.map(s => s.id));
  for (const s of wonderx.shots) assert.equal(shotSignature(inserted, s.id, c), shotSignature(wonderx, s.id, c), s.id);
  // 删：去掉 A02（720 帧），之后的镜头与事件整体前移
  const removed = structuredClone(wonderx);
  removed.shots.splice(1, 1);
  for (const s of removed.shots.slice(1)) { s.in -= 720; s.out -= 720; }
  removed.events = removed.events.filter(e => e.shot !== 'A02')
    .map(e => (removed.shots.findIndex(s => s.id === e.shot) >= 1 ? { ...e, frame: e.frame - 720, end: e.end === undefined ? undefined : e.end - 720 } : e));
  removed.output.frameCount -= 720;
  const rem = planIncrementalInvalidation(wonderx, removed, c, c);
  assert.deepEqual(rem.fullRebuildShots, []);
  assert.deepEqual(rem.reusedShots, wonderx.shots.map(s => s.id).filter(id => id !== 'A02'));
});

test('负测 1（必红）：镜头误标 clock: local 而页面仍把全局时间交给 update、或时钟来源被改动时，证明不成立、镜头保持 global，ripple 后整镜重渲', () => {
  const c = { shotSources: { S2: proofPage() } };
  // 合规基线：证明成立，S2 是 local，S1 延长 12 帧后 S2 复用
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', c).clock, 'local');
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, c, c).reusedShots, ['S2']);
  // 配平不被字面量里的括号、引号带偏：正则与模板插值里都有不成对的括号
  const literals = proofPage(undefined, "  const re = /[(\"']/g; const s = `${')'} ${'('}`;");
  assert.equal(proveShotLocalClock(literals).proven, true, JSON.stringify(proveShotLocalClock(literals)));
  // 守卫 1：update 读的是全局时间却只声明不证明（迁移前的真实写法）
  const lies = [
    ['timing.at 的入参是函数调用', withEntry(e => e.replace('timing.at(t)', 'timing.at(now())')), 'not a plain identifier'],
    ['timing.at 另有一处调用（等价时间源 input.t）', proofPage(undefined, 'const other = timing.at(input.t);'), 'timing rebound'],
    ['页面把全局时间 t 交给 update', proofPage('activeAct.update(progress, t, pointer)'), 'clock argument is not clockT'],
    ['页面把 localFrame 之外的东西当 progress', proofPage(undefined, '', '', 'const progress = t / 4;'), 'escapes timing.at() and parameter lists'],
    ['update 的其余实参直接带上页面时间', proofPage('activeAct.update(progress, clockT, { at: t })'), 'receives page-global time'],
    ['页面时间经间接别名进入实参', proofPage('activeAct.update(progress, clockT, pointer)', 'const tt = t; const pointer = [tt, 0];'), 'escapes timing.at() and parameter lists'],
    ['页面时间被写进已有的变量', proofPage('activeAct.update(progress, clockT, pointer)', 'pointer[0] = t;'), 'escapes timing.at() and parameter lists'],
    ['页面时间被写进对象属性', proofPage('activeAct.update(progress, clockT, pointer)', 'const pointer = {}; pointer.x = t;'), 'escapes timing.at() and parameter lists'],
    ['页面时间经函数返回值进入实参', proofPage('activeAct.update(progress, clockT, pointer)', 'const pointer = pick(t);'), 'escapes timing.at() and parameter lists'],
    ['页面时间被转交给以它为形参的函数', proofPage(undefined, 'function relay(t) { return relay2(t); } relay(t);'), 'escapes timing.at() and parameter lists'],
    ['别的形参的默认值读了页面时间', proofPage(undefined, 'function g(x = t) {}'), 'escapes timing.at() and parameter lists'],
    ['页面时间进了对象字面量', proofPage(undefined, 'const look = { at: t };'), 'escapes timing.at() and parameter lists'],
    ['页面时间进了三元分支', proofPage(undefined, 'const look = { at: flag ? t : 0 };'), 'escapes timing.at() and parameter lists'],
    ['三层函数调用也追不到的写法：页面时间被存进形参', proofPage(undefined, 'function stash(p) { p[0] = t; } stash(pointer);'), 'escapes timing.at() and parameter lists'],
    ['clockT 被重新赋值', proofPage(undefined, 'clockT = t;'), 'rebound'],
    ['clockT 在别处被解构重命名', proofPage(undefined, '{ const { x: clockT } = other; }'), 'rebound'],
    ['clockT 被当作形参', proofPage(undefined, 'function warm(clockT) { return clockT; }'), 'rebound'],
    ['localFrame 被重新赋值', proofPage(undefined, 'localFrame = 0;'), 'rebound'],
    ['timing 被重新绑定', proofPage(undefined, 'let timing = null;'), 'rebound'],
    ['页面有第二处 timing.at() 解构', proofPage(undefined, 'const { clockT: again } = timing.at(t);'), 'exactly once'],
    ['timing 不是 pageTiming 的返回值', withEntry(e => e.replace('const timing = pageTiming(film);', 'const timing = { at: (x) => ({ localFrame: 0, clockT: x }) };')), 'exactly once'],
    ['update 之外的函数把 t 绑给 shader', proofPage(undefined, '', 'function warm(t) { mat.uniforms.uTime.value = t; }'), 'shader uTime bound outside update() body'],
    ['update 被当值引用', proofPage(undefined, 'const alias = activeAct.update;'), 'referenced outside a proven call site'],
    ['update 被裸调用', proofPage(undefined, 'function run(update) { update(progress, clockT); }'), 'referenced outside a proven call site'],
    ['页面入口把 update 当简写属性转出去', proofPage(undefined, 'const exported = { update };'), 'referenced outside a proven call site'],
    ['没有成员调用点', proofPage(''), 'no update() call site'],
    ['update 是带括号的箭头函数', proofPage(undefined, '', 'const other = { update: (progress, t) => Math.sin(t) };'), 'arrow-function update'],
    ['update 是单参箭头函数', proofPage(undefined, '', 'const other = { update: x => Math.sin(x) };'), 'arrow-function update'],
    ['update 是 async 箭头函数', proofPage(undefined, '', 'const other = { update: async (progress, t) => Math.sin(t) };'), 'arrow-function update'],
    ['update 体内括号配不平', proofPage(undefined, '', '', '', 'function update(progress, t) { mat.uniforms.uTime.value = t; const broken = ((('), 'unbalanced-source'],
    ['调用点之后的代码括号配不平', proofPage(undefined, 'const dangling = ((((;'), 'unbalanced-source'],
  ];
  for (const [name, source, reason] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.ok(proof.reasons[0].includes(reason), `${name}：原因是 ${proof.reasons[0]}，应含 ${reason}`);
    const deps = resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: source } });
    assert.equal(deps.clock, 'global', `${name}：镜头必须保持 global`);
    assert.ok(deps.clockProof.startsWith('unproven('), `${name}：${deps.clockProof}`);
    const lied = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    assert.deepEqual(lied.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(lied.fullRebuildShots, ['S1', 'S2'], `${name}：ripple 后 S2 必须整镜重渲（S1 是被改长度的那镜）`);
  }
  // 守卫 2：读时钟形参的镜头没有声明固定原点（或原点不是非负整数帧）也不翻——原点默认等于入点，时钟跟着位置走
  for (const origin of [undefined, -1, 3.5, '48', Number.MAX_SAFE_INTEGER + 1]) {
    const noOrigin = proofFilm();
    if (origin === undefined) delete noOrigin.shots[1].clockOriginFrame; else noOrigin.shots[1].clockOriginFrame = origin;
    const deps = resolveShotDependencies(noOrigin, 'S2', c);
    assert.equal(deps.clock, 'global', `clockOriginFrame=${String(origin)}`);
    assert.equal(deps.clockProof, 'unproven(clock-origin-missing)');
  }
  // 守卫 3：源码缺失、读不到时 local 一律降级（真实链对没有 module 的镜头给的就是 null）
  const noSource = proofFilm();
  assert.equal(resolveShotDependencies(noSource, 'S2', { shotSources: {} }).clock, 'global');
  assert.equal(resolveShotDependencies(noSource, 'S2', { shotSources: { S2: null } }).clock, 'global');
  // 守卫 4：审计原因是「页面把 t 放进 render params」等不可证明的类别时，即便源码其余部分合规也不翻
  const paramsLie = [proofPage().entry, 'function drawLook(t) { const params = { exposure: 1, t, fog: false }; look.render(scene, camera, params); }'].join('\n');
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: paramsLie } }).clock, 'global');
  // 守卫 5：有前序状态耦合的镜头即使证明成立也保持 global
  const sequential = proofFilm();
  sequential.shots[1].evaluation = 'sequential';
  const coupled = resolveShotDependencies(sequential, 'S2', c);
  assert.equal(coupled.clock, 'global');
  assert.equal(coupled.clockProof, 'none', '有前序耦合的镜头不进证明通道');
  // 证明缓存透明：同一份源码反复问，结果相同
  assert.deepEqual(proveShotLocalClock(proofPage()), proveShotLocalClock(proofPage()));
});

test('负测 2：未声明依赖的镜头默认 Fail-Closed（ripple 必失效），仅显式 local 且无耦合才允许平移复用', () => {
  const base = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 120 },
    shots: [{ id: 'S1', in: 0, out: 48 }, { id: 'S2', in: 48, out: 120 }],
  });
  const shifted = retimeShot(base, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  assert.equal(resolveShotDependencies(base, 'S2').clock, 'global');
  assert.notEqual(shotSignature(shifted, 'S2'), shotSignature(base, 'S2'));

  // 显式声明 local 后，S2 可安全平移复用，S1 因时长变长仍失效
  const explicit = structuredClone(base);
  explicit.shots[1].dependencies = { clock: 'local', randomStream: 'local' };
  const explicitShifted = retimeShot(explicit, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  assert.equal(shotSignature(explicitShifted, 'S2'), shotSignature(explicit, 'S2'));
  assert.notEqual(shotSignature(explicitShifted, 'S1'), shotSignature(explicit, 'S1'));
  assert.deepEqual(validateFilm(explicit, { checkFiles: false }).diagnostics.filter(d => d.level === 'error'), []);
});

test('负测 3：共享资产（模型/贴图/字体）变更 100% 触发依赖镜头失效', () => {
  const film = minimalFilm({
    assets: ['model:hero@v1', 'plate:sky_dawn'],
    shots: [{ id: 'S1', in: 0, out: 96, dependencies: { clock: 'local', randomStream: 'local', sharedAssets: ['model:hero@v1'] } }],
  });
  const ctx1 = { assetHashes: { 'model:hero@v1': 'sha256:aaa111' } };
  const ctx2 = { assetHashes: { 'model:hero@v1': 'sha256:bbb222' } };
  assert.notEqual(shotSignature(film, 'S1', ctx1), shotSignature(film, 'S1', ctx2));
  assert.notEqual(shotLayerSignatures(film, 'S1', { fontsDigest: 'f1' }).composite, shotLayerSignatures(film, 'S1', { fontsDigest: 'f2' }).composite);
});

test('负测 4：前序状态 / 粒子初态 / sequential / continuous 镜头在上游变更时 100% 级联失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 96 },
    shots: [
      { id: 'S1', in: 0, out: 48, note: 'particle init v1', dependencies: { clock: 'local', randomStream: 'local' } },
      { id: 'S2', in: 48, out: 96, evaluation: 'sequential', dependencies: { clock: 'local', randomStream: 'local' } },
    ],
  });
  const mutated = structuredClone(film);
  mutated.shots[0].note = 'particle init v2';
  // 即使 S2 标了 clock: local，但 evaluation=sequential 强制依赖前序状态，S1 改则 S2 必失效
  assert.equal(resolveShotDependencies(film, 'S2').priorState, true);
  assert.equal(resolveShotDependencies(film, 'S2').clock, 'global');
  assert.notEqual(shotSignature(mutated, 'S2'), shotSignature(film, 'S2'));

  // continuous 转场同理
  const cont = structuredClone(film);
  cont.shots[1].evaluation = 'absolute';
  cont.shots[1].transition = 'continuous';
  const contMut = structuredClone(cont);
  contMut.shots[0].note = 'camera end state changed';
  assert.notEqual(shotSignature(contMut, 'S2'), shotSignature(cont, 'S2'));
});

test('负测 5：音频节拍 / 包络变更与随机流 seed 变更 100% 触发失效', () => {
  const film = minimalFilm({
    tempo: [{ id: 'main', t0: 0, t1: 4, bpm: 120, meter: '4/4' }],
    shots: [{ id: 'S1', in: 0, out: 96, seed: 42, dependencies: { clock: 'local', randomStream: 'local', audio: true } }],
  });
  const tempoChanged = structuredClone(film);
  tempoChanged.tempo[0].bpm = 128;
  assert.notEqual(shotSignature(tempoChanged, 'S1'), shotSignature(film, 'S1'));
  assert.notEqual(shotSignature(film, 'S1', { audioDigest: 'env-v1' }), shotSignature(film, 'S1', { audioDigest: 'env-v2' }));

  const seedChanged = structuredClone(film);
  seedChanged.shots[0].seed = 99;
  assert.notEqual(shotSignature(seedChanged, 'S1'), shotSignature(film, 'S1'));
});

test('负测 6：全局参数（曝光/配色/画风）变更 100% 触发失效', () => {
  const film = minimalFilm({
    globalParams: { exposure: 1.0, palette: 'dark-stage' },
    shots: [{ id: 'S1', in: 0, out: 96, dependencies: { clock: 'local', randomStream: 'local' } }],
  });
  const expChanged = structuredClone(film);
  expChanged.globalParams.exposure = 1.25;
  assert.notEqual(shotSignature(expChanged, 'S1'), shotSignature(film, 'S1'));
  assert.notEqual(shotSignature(film, 'S1', { globalParams: { exposure: 1.0 } }), shotSignature(film, 'S1', { globalParams: { exposure: 1.3 } }));
});

test('负测 7：损坏/残缺缓存元数据、同字节内容篡改、路径穿越与 0 字节残帧 100% Fail-Closed 拒绝命中', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-e1-cache-'));
  try {
    const outRoot = path.join(tmp, 'out');
    const runDir = path.join(tmp, 'run1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'video.mp4'), 'FRAME-DATA-V1');
    const key = 'key-abc-123';
    store(outRoot, 'video', key, runDir, ['video.mp4'], { ok: true }, 'run-1');

    // 正常命中
    assert.ok(lookup(outRoot, 'video', key));
    // 跨 step 残留污染不可命中
    assert.equal(lookup(outRoot, 'mux', key), null);

    const cacheDir = path.join(outRoot, 'cache', 'video', key);
    const manifestPath = path.join(cacheDir, 'manifest.json');
    const origManifest = fs.readFileSync(manifestPath, 'utf8');

    // 1) 同字节内容损坏（sha256 不一致）→ 拒绝命中
    fs.writeFileSync(path.join(cacheDir, 'video.mp4'), 'CORRUPT-DATA!');
    assert.equal(lookup(outRoot, 'video', key), null);
    fs.writeFileSync(path.join(cacheDir, 'video.mp4'), 'FRAME-DATA-V1');
    assert.ok(lookup(outRoot, 'video', key));

    // 2) 路径穿越 manifest → 写入同长度同 sha256 真实诱饵文件后仍必须拒绝命中（杀灭删掉目录边界守卫的变异）
    const escapeDecoy = path.resolve(cacheDir, '../escape.mp4');
    fs.writeFileSync(escapeDecoy, 'FRAME-DATA-V1');
    const badPath = JSON.parse(origManifest);
    badPath.files[0].rel = '../escape.mp4';
    fs.writeFileSync(manifestPath, JSON.stringify(badPath));
    assert.equal(lookup(outRoot, 'video', key), null, '存在同字节同 sha256 诱饵文件时仍必须拒绝路径穿越');
    await fsRetryRm(escapeDecoy, { force: true });

    // 2b) 非字符串/格式非法/缺失 sha256 → Fail-Closed 拒绝命中
    for (const badSha of [undefined, null, 12345, {}, 'not-a-hex-digest']) {
      const mBadSha = JSON.parse(origManifest);
      if (badSha === undefined) delete mBadSha.files[0].sha256;
      else mBadSha.files[0].sha256 = badSha;
      fs.writeFileSync(manifestPath, JSON.stringify(mBadSha));
      assert.equal(lookup(outRoot, 'video', key), null, `非法 sha256 (${JSON.stringify(badSha)}) 必须拒绝命中`);
    }
    fs.writeFileSync(manifestPath, origManifest);
    assert.ok(lookup(outRoot, 'video', key));

    // 2c) 缓存目录内软链指向合法同内容外部文件 → lstatSync 必须拒绝软链命中
    const symTarget = path.join(tmp, 'outside-valid.mp4');
    fs.writeFileSync(symTarget, 'FRAME-DATA-V1');
    const symPath = path.join(cacheDir, 'video.mp4');
    await fsRetryRm(symPath, { force: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(symTarget, symPath);
      symlinkCreated = true;
    } catch { /* Windows 无权限时跳过软链创建 */ }
    if (symlinkCreated) {
      assert.equal(lookup(outRoot, 'video', key), null, '缓存内软链必须被 lstatSync 拒绝');
      assert.equal(isCachedFrameValid(symPath), false, '帧缓存软链必须被 isCachedFrameValid 拒绝');
      await fsRetryRm(symPath, { force: true });
      fs.writeFileSync(symPath, 'FRAME-DATA-V1');
      assert.ok(lookup(outRoot, 'video', key));
    }

    // 2d) >4 MiB 大文件也必须写入 sha256 并校验中间字节篡改
    const bigRunDir = path.join(tmp, 'run-big');
    fs.mkdirSync(bigRunDir, { recursive: true });
    const bigBuf = Buffer.alloc(4 * 1024 * 1024 + 1024, 0x41);
    fs.writeFileSync(path.join(bigRunDir, 'big.mp4'), bigBuf);
    const bigKey = 'key-big-file';
    const storedBig = store(outRoot, 'video', bigKey, bigRunDir, ['big.mp4'], { ok: true }, 'run-big');
    assert.match(storedBig[0].sha256, /^[0-9a-f]{64}$/, '>4 MiB 产物必须写入完整 sha256');
    assert.ok(lookup(outRoot, 'video', bigKey));
    const bigCachedPath = path.join(outRoot, 'cache', 'video', bigKey, 'big.mp4');
    const fd = fs.openSync(bigCachedPath, 'r+');
    try { fs.writeSync(fd, Buffer.from([0x42]), 0, 1, 2 * 1024 * 1024); } finally { fs.closeSync(fd); }
    assert.equal(lookup(outRoot, 'video', bigKey), null, '>4 MiB 产物中间单字节篡改必须被拒绝');

    // 3) 损坏 JSON manifest → 拒绝命中
    fs.writeFileSync(manifestPath, '{truncated-json');
    assert.equal(lookup(outRoot, 'video', key), null);

    // 4) 0 字节残缺静帧 → isCachedFrameValid 拒绝命中
    const zeroFrame = path.join(tmp, 'f000000.jpg');
    fs.writeFileSync(zeroFrame, '');
    assert.equal(isCachedFrameValid(zeroFrame), false);
    fs.writeFileSync(zeroFrame, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(isCachedFrameValid(zeroFrame), true);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('正测 8：局部文字/价格/字幕修改在 overlayIsolated=true 时仅失效 overlay 层，base 层保持逐位一致；未隔离时保守全失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 96 },
    shots: [
      { id: 'S1', in: 0, out: 48, prices: { sku: '¥1999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: true } },
      { id: 'S2', in: 48, out: 96, prices: { sku: '¥2999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: false } },
    ],
  });
  const edited = structuredClone(film);
  edited.shots[0].prices.sku = '¥1799';
  edited.shots[1].prices.sku = '¥2799';

  const s1Before = shotLayerSignatures(film, 'S1');
  const s1After = shotLayerSignatures(edited, 'S1');
  assert.equal(s1After.base, s1Before.base, '隔离叠加层改价格时 base 签名必须保持不变');
  assert.notEqual(s1After.overlay, s1Before.overlay, 'overlay 签名必须失效');
  assert.notEqual(s1After.composite, s1Before.composite, 'composite 签名必须失效');

  const s2Before = shotLayerSignatures(film, 'S2');
  const s2After = shotLayerSignatures(edited, 'S2');
  assert.notEqual(s2After.base, s2Before.base, '未隔离叠加层改价格时 base 必须保守失效');

  const plan = planIncrementalInvalidation(film, edited);
  assert.deepEqual(plan.overlayOnlyShots, ['S1']);
  assert.deepEqual(plan.fullRebuildShots, ['S2']);
  assert.equal(filmIncrementalDigest(film).length, 2);
});

test('负测 9：前序声明写错（镜头 id 不存在、类型不对）按依赖全部前序镜头算，不因看不懂的声明漏掉级联失效', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 144 },
    shots: [
      { id: 'S1', in: 0, out: 48 },
      { id: 'S2', in: 48, out: 96, dependencies: { priorState: ['S1'] } },
      { id: 'S3', in: 96, out: 144, dependencies: { priorState: ['S9'] } },
    ],
  });
  assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, ['S1']);
  assert.deepEqual(resolveShotDependencies(film, 'S3').priorShots, ['S1', 'S2'], '镜头 id 不存在时退回依赖全部前序镜头');
  assert.deepEqual(resolveShotDependencies(film, 'S1').priorShots, []);
  for (const bad of ['true', 1, {}]) {
    film.shots[1].dependencies.priorState = bad;
    assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, ['S1'], `priorState 写成 ${JSON.stringify(bad)}`);
  }
  film.shots[1].dependencies.priorState = false;
  assert.deepEqual(resolveShotDependencies(film, 'S2').priorShots, [], '显式写 false 才是不依赖');
  const mutated = structuredClone(film);
  mutated.shots[0].note = '画面变了';
  assert.notEqual(shotSignature(mutated, 'S3'), shotSignature(film, 'S3'), 'S3 写错的 priorState 仍要跟着 S1 失效');
});

test('正测 10：顺序镜头链的签名是线性的——每镜只带前序的定长摘要，体积随镜头数线性增长（嵌完整签名会逐镜翻倍、算不完）', { timeout: 60_000 }, () => {
  const chain = n => minimalFilm({
    output: { ...minimalFilm().output, frameCount: 10 * n },
    shots: Array.from({ length: n }, (_, i) => ({ id: `S${i + 1}`, in: 10 * i, out: 10 * (i + 1), evaluation: 'sequential', note: '粒子承接上一镜的结束状态'.repeat(4), prices: { sku: `¥${1000 + i}` }, dependencies: { overlayIsolated: true } })),
  });
  const digestText = n => JSON.stringify(filmIncrementalDigest(chain(n)));
  const n20 = digestText(20).length, n60 = digestText(60).length;
  // 每镜一条定长记录（id + 三个 64 位十六进制摘要）；修前 12 镜约 10.6 MB、逐镜翻倍
  assert.ok(n20 < 20 * 300, `20 镜的整片摘要 ${n20} 字节，超出线性上限`);
  assert.ok(Math.abs(n60 / n20 - 3) < 0.3, `镜头数 ×3 摘要应 ×3，实际 ${(n60 / n20).toFixed(2)}`);
  const last = shotLayerSignatures(chain(20), 'S20');
  assert.ok(last.baseRaw.length < 20 * 150, `第 20 镜的签名原文 ${last.baseRaw.length} 字节，前序应只剩定长摘要`);
  assert.match(last.baseRaw, /"priorDigests":\[\["S1","[0-9a-f]{64}"\],\["S2","[0-9a-f]{64}"\]/);
  // 修前的实现在这里逐镜翻倍，200 镜算不完，由上面的 timeout 判红
  assert.equal(filmIncrementalDigest(chain(200)).length, 200);
  // 耗时线性的确定性证据（不读墙钟）：一次整片摘要里每个镜头的签名只构建一次。把 note 换成计数 getter，修前第 1 镜会被重建约 2^19 次
  const counted = chain(20);
  let reads = 0;
  for (const s of counted.shots) Object.defineProperty(s, 'note', { enumerable: true, get() { reads++; return '粒子初态'; } });
  assert.equal(filmIncrementalDigest(counted).length, 20);
  assert.ok(reads <= 20 * 8, `20 镜的整片摘要读了 ${reads} 次镜头字段，每个镜头应只构建一次`);

  // 线性化不丢传递性：改第 1 镜的画面，后面每一镜的 base 都失效
  const before = filmIncrementalDigest(chain(20));
  const edited = chain(20);
  edited.shots[0].note = '粒子初态变了';
  const after = filmIncrementalDigest(edited);
  assert.notEqual(after[0].base, before[0].base);
  assert.deepEqual(after.filter((s, i) => s.base !== before[i].base).map(s => s.id), Array.from({ length: 20 }, (_, i) => `S${i + 1}`));
  // 只改中间一镜的叠加层：它自己只换 overlay，后面依赖它的镜头 base 不动
  const overlayEdit = chain(20);
  overlayEdit.shots[9].prices.sku = '¥1799';
  const overlayAfter = filmIncrementalDigest(overlayEdit);
  assert.notEqual(overlayAfter[9].overlay, before[9].overlay);
  assert.equal(overlayAfter[9].base, before[9].base);
  assert.deepEqual(overlayAfter.filter((s, i) => i !== 9 && s.base !== before[i].base), []);
});

test('正测 11：缓存签名用的浏览器安全 SHA-256（engine/core/hash.js）与 node:crypto 逐位相同：FIPS 180-4 向量、UTF-8、跨块边界与长文本', () => {
  const ref = s => createHash('sha256').update(s).digest('hex');
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
  // 55 / 56 / 63 / 64 / 65 / 119 / 120：填充与第二个块开始的边界
  const samples = ['北冥引擎 · 镜头缓存签名 😀', '\ud800 孤代理', ...[1, 55, 56, 63, 64, 65, 119, 120, 1000, 100_000].map(n => `北冥${n}`.repeat(Math.ceil(n / 4)).slice(0, n))];
  for (const s of samples) assert.equal(sha256Hex(s), ref(s), `长度 ${s.length}`);
  // 分层签名确实由它算出
  const film = minimalFilm({ shots: [{ id: 'S1', in: 0, out: 48, prices: { sku: '¥1999' }, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: true } }] });
  const sig = shotLayerSignatures(film, 'S1');
  assert.equal(sig.base, ref(sig.baseRaw));
  assert.equal(sig.overlay, ref(sig.overlayRaw));
  assert.equal(sig.composite, ref(`${sig.base}|${sig.overlay}|1920x1080@24`));
});

test('负测 12（P1-1）：未隔离前驱 S1 改动 film.texts[]、context.fontsDigest 或顶层 film.fonts[]，下游 S2（含自身 overlayIsolated=true）必全量失效且 S1 签名必变', () => {
  const baseFilm = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 96 },
    fonts: [{ id: 'f-main', family: 'Noto Sans SC', weight: 400 }],
    texts: [{ id: 'S1-title', shot: 'S1', text: '旧标题' }],
    shots: [
      { id: 'S1', in: 0, out: 48, dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: false } },
      { id: 'S2', in: 48, out: 96, dependencies: { priorState: ['S1'], overlayIsolated: true } },
    ],
  });
  const baseCtx = { fontsDigest: 'fonts-v1' };

  const cases = [
    ['film.texts[] 变更', () => {
      const f = structuredClone(baseFilm);
      f.texts[0].text = '新标题';
      return [f, baseCtx];
    }],
    ['context.fontsDigest 变更', () => [structuredClone(baseFilm), { fontsDigest: 'fonts-v2' }]],
    ['顶层 film.fonts[] 变更', () => {
      const f = structuredClone(baseFilm);
      f.fonts[0].weight = 700;
      return [f, baseCtx];
    }],
  ];

  for (const [label, mutate] of cases) {
    const [afterFilm, afterCtx] = mutate();
    assert.notEqual(shotSignature(afterFilm, 'S1', afterCtx), shotSignature(baseFilm, 'S1', baseCtx), `${label}: S1 shotSignature 必变`);
    const s2Before = shotLayerSignatures(baseFilm, 'S2', baseCtx);
    const s2After = shotLayerSignatures(afterFilm, 'S2', afterCtx);
    assert.notEqual(s2After.base, s2Before.base, `${label}: 下游 S2 base 必失效`);
    const plan = planIncrementalInvalidation(baseFilm, afterFilm, baseCtx, afterCtx);
    assert.ok(plan.fullRebuildShots.includes('S2'), `${label}: S2 必须进入 fullRebuildShots（绝不可 reuse 或 overlay-only）`);
    assert.ok(!plan.reusedShots.includes('S2'), `${label}: S2 不可判 reuse`);
    assert.ok(!plan.overlayOnlyShots.includes('S2'), `${label}: S2 不可判 overlay-only`);
  }

  // 当 S1 显式声明 overlayIsolated=true 时，S1 自身 overlay 仍与下游 S2 base 保持隔离
  const isolatedFilm = structuredClone(baseFilm);
  isolatedFilm.shots[0].dependencies.overlayIsolated = true;
  const isolatedAfter = structuredClone(isolatedFilm);
  isolatedAfter.texts[0].text = '仅改隔离叠加层';
  const s2IsoBefore = shotLayerSignatures(isolatedFilm, 'S2', baseCtx);
  const s2IsoAfter = shotLayerSignatures(isolatedAfter, 'S2', baseCtx);
  assert.equal(s2IsoAfter.base, s2IsoBefore.base, '前驱 overlayIsolated=true 时，改前驱 text 不应污染下游 S2 base');
});

test('负测 13（P1-2）：3 节点依赖环 S1->S2->S3->S1 环截断向上传播，filmIncrementalDigest 与独立 shotLayerSignatures 逐位一致且改 S1.note 不误判 S2 reuse', () => {
  const film = minimalFilm({
    output: { ...minimalFilm().output, frameCount: 144 },
    shots: [
      { id: 'S1', in: 0, out: 48, note: 'v1', dependencies: { priorState: ['S2'] } },
      { id: 'S2', in: 48, out: 96, note: 'v1', dependencies: { priorState: ['S3'] } },
      { id: 'S3', in: 96, out: 144, note: 'v1', dependencies: { priorState: ['S1'] } },
    ],
  });
  const batch = filmIncrementalDigest(film);
  for (const item of batch) {
    const solo = shotLayerSignatures(film, item.id);
    assert.equal(item.base, solo.base, `${item.id} base 摘要必须与独立调用一致`);
    assert.equal(item.overlay, solo.overlay, `${item.id} overlay 摘要必须与独立调用一致`);
    assert.equal(item.composite, solo.composite, `${item.id} composite 摘要必须与独立调用一致`);
  }

  const mutated = structuredClone(film);
  mutated.shots[0].note = 'v2';
  const plan = planIncrementalInvalidation(film, mutated);
  assert.ok(!plan.reusedShots.includes('S2'), '环上改动 S1.note 时绝不能对 S2 误判 reuse');
  assert.deepEqual(plan.reusedShots, [], '环上任意节点改动应使整环全失效');
});

test('负测 14（P1-3 + P2-2）：生产 pageTrees 与 frames.mjs 缓存键接入 shotSources 审计；wonderx 迁移后下游摘要不随 ripple 变，页面改传全局 t 则降级失效；覆盖全部 JS 语法与 fail-closed', async () => {
  // 1) auditShotSourceClock 语法与 fail-closed 覆盖
  assert.equal(auditShotSourceClock('function update(progress, $t) { return Math.sin($t); }').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('function update(progress, _t) { return `${_t}`; }').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('const s = { update(t) { return t * 2; } };').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('const s = { update: (t) => `${t}` };').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('const update = ($t) => $t + 1;').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('function update(t) { return t; }').usesGlobalTime, true);
  assert.equal(auditShotSourceClock('function update(progress, t) { return progress * 2; }').usesGlobalTime, false);
  assert.equal(auditShotSourceClock('const s = { update(progress) { return progress; } };').usesGlobalTime, false);
  const unparsed = auditShotSourceClock('export const run = () => 42;');
  assert.equal(unparsed.usesGlobalTime, true);
  assert.equal(unparsed.reason, 'unparsed-update');
  const destructured = auditShotSourceClock('function update({ t }) { return t; }');
  assert.equal(destructured.usesGlobalTime, true);
  assert.equal(destructured.reason, 'unparsed-update');

  // 2) 传入 shotSources 但对应镜头源码缺失时，clock: local 必须 fail-closed 降级为 global
  const localFilm = minimalFilm({
    shots: [{ id: 'S1', in: 0, out: 48, dependencies: { clock: 'local', randomStream: 'local' } }],
  });
  assert.equal(resolveShotDependencies(localFilm, 'S1', { shotSources: {} }).clock, 'global');

  // 3) 生产路径 pageTrees & pageFrameCacheKey：迁移后 A05 是 local，A01 ripple 720->732 时下游 9 镜摘要与缓存键都不变；
  //    把页面调用点改回传全局 t（源码撒谎）后审计降级为 global，A05 摘要与缓存键必变化
  const beforeRaw = readJson(path.join(wonderxDir, 'film.json'));
  const afterRaw = retimeShot(beforeRaw, 'A01', { out: 732 }, { mode: 'ripple' }).film;
  const mkCtx = (raw, dir = wonderxDir) => ({
    film: { dir, pageDir: dir, raw },
    width: 1920,
    height: 1080,
    fps: 24,
    query: '',
    tools: { playwright: 'test', browser: 'test' },
    hashTree,
    hashJson,
    fileHash,
  });
  const treesBefore = pageTrees(mkCtx(beforeRaw));
  const treesAfter = pageTrees(mkCtx(afterRaw));
  assert.equal(treesBefore.incremental.find(s => s.id === 'A05').clock, 'local', 'pageTrees 读入真实源码后 A05 靠镜头时钟证明判为 local');
  assert.deepEqual(treesAfter.incremental.slice(1), treesBefore.incremental.slice(1), 'A01 ripple 后下游 9 镜的增量摘要必须逐位不变');
  assert.notEqual(treesAfter.incremental[0].composite, treesBefore.incremental[0].composite, 'A01 自己的长度变了必须失效');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-wonderx-liar-'));
  try {
    fs.writeFileSync(path.join(tmp, 'film.json'), JSON.stringify(beforeRaw));
    const needle = 'activeAct.update(progress, clockT, pointer, merged, camera)';
    const main = fs.readFileSync(path.join(wonderxDir, 'main.js'), 'utf8');
    assert.equal(main.split(needle).length, 2, 'wonderx main.js 的 update 调用点必须唯一');
    fs.writeFileSync(path.join(tmp, 'main.js'), main.replace(needle, 'activeAct.update(progress, t, pointer, merged, camera)'));
    const liarBefore = pageTrees(mkCtx(beforeRaw, tmp));
    const liarAfter = pageTrees(mkCtx(afterRaw, tmp));
    assert.equal(liarBefore.incremental.find(s => s.id === 'A05').clock, 'global', '页面传全局 t 时 A05 必须被降级为 global');
    assert.ok(liarBefore.incremental.every(s => s.clock === 'global'));
    assert.notEqual(liarAfter.incremental.find(s => s.id === 'A05').composite, liarBefore.incremental.find(s => s.id === 'A05').composite, 'A01 ripple 后 A05 composite 摘要必须失效');
    assert.notEqual(pageFrameCacheKey(mkCtx(afterRaw, tmp)), pageFrameCacheKey(mkCtx(beforeRaw, tmp)), 'frames.mjs 缓存键必须随 A05 失效而变化');
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('负测 15（P1-4 + P2-5）：E1 基准脚本空 edits、脏复用止损与 E25/E26 强制复用下游必报 exit 4 / ok=false，且报告不含硬编码通过与负 CI', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-e1-bench-neg-'));
  try {
    // 1) 空 edits 必须 fail-closed（ok=false, exitCode=4）且报告不硬编码通过
    const emptyDir = path.join(tmp, 'empty');
    const emptyRes = runBenchmark({ outDir: emptyDir, edits: [], silent: true });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.exitCode, 4);
    assert.equal(emptyRes.summary.overallVerdict, 'STOP_LOSS_TRIGGERED');
    assert.ok(!emptyRes.reportMd.includes('未触发任何止损线'), '空样本报告不得硬编码“未触发任何止损线”');
    assert.ok(!emptyRes.reportMd.includes('全部达标'), '空样本报告不得硬编码“全部达标”');

    // 2) E25 / E26 强制下游跳过重算（模拟变异 M7）→ Oracle 必须检出逐位不一致并触发止损
    const allEdits = build30Edits();
    for (const [editId, forcedShotId] of [['E25', 'A05'], ['E26', 'C']]) {
      const targetEdit = allEdits.find(e => e.id === editId);
      const mutDir = path.join(tmp, `mut-${editId}`);
      const mutRes = runBenchmark({
        outDir: mutDir,
        edits: [targetEdit],
        silent: true,
        planner: (b, a, bc, ac) => {
          const plan = planIncrementalInvalidation(b, a, bc, ac);
          return {
            ...plan,
            details: plan.details.map(d => (d.id === forcedShotId ? { ...d, action: 'reuse', reason: 'injected-dirty-reuse' } : d)),
          };
        },
      });
      assert.equal(mutRes.ok, false, `${editId} 强制复用 ${forcedShotId} 必须判失败`);
      assert.equal(mutRes.exitCode, 4, `${editId} 强制复用 ${forcedShotId} 必须返回 exitCode=4`);
      assert.ok(mutRes.summary.correctness.groupCSilentDirtyHits > 0, `${editId} Oracle 必须检出 ${forcedShotId} 脏复用差异`);
      assert.equal(mutRes.summary.overallVerdict, 'STOP_LOSS_TRIGGERED');
      assert.ok(mutRes.reportMd.includes('已触发止损线'), `${editId} 报告必须如实反映止损`);
      assert.ok(!mutRes.reportMd.includes('未触发任何止损线'));
    }

    // 3) 正常单条 overlay_text 运行：验证 gitDirty 字段存在、64×36 合成缓冲披露存在、95% CI 下界非负
    const okDir = path.join(tmp, 'ok-e01');
    const okRes = runBenchmark({ outDir: okDir, edits: [allEdits[0]], silent: true });
    assert.equal(typeof okRes.summary.gitDirty, 'boolean');
    assert.match(okRes.summary.gitHead, /^[0-9a-f]{40}$/);
    assert.ok(okRes.reportMd.includes('64×36'), '报告必须披露 64×36 合成缓冲口径');
    assert.ok(okRes.summary.edits[0].timing.analysisMs.ci95.lo >= 0, 'analysisMs 95% CI 下界不得为负');
    assert.ok(okRes.summary.edits[0].timing.overlayFirstReviewMs.ci95.lo >= 0, 'overlayFirstReviewMs 95% CI 下界不得为负');
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('update 读时钟形参的写法——比较、分号、换行、typeof / await / in / of / 三元分支都算读取；只有属性访问、对象键、赋值目标不算（双空白与换行后的 == / === / !== 也照抓）', () => {
  const reads = ['1 < t', '2 > t', 'x <= t', 'x >= t', 'x == t', 'x != t', 'x === t', 't  === 1', 't  == 1', 't\n == 1', 't   !== 0', 't\t=== 0', '; t && x', '\n  t\n', 'typeof t', 'void t', 'await t',
    'delete t.a', "'a' in t", 'for (const x of t) {}', 'x instanceof t', 'return [t]', 'throw t', 'x ?? t', 'x ??= t', 'cond ? t : x', 'x ? y : t', 'case t:', 'x = `${t}`'];
  for (const body of reads) {
    assert.equal(auditShotSourceClock(`function update(progress, t) { const x = 1; ${body}; }`).usesGlobalTime, true, body);
    assert.equal(auditShotSourceClock(`function update(progress, _t) { const x = 1; ${body.replace(/\bt\b/g, '_t')}; }`).usesGlobalTime, true, `${body}（别名 _t）`);
  }
  const notReads = ['obj.t', 'obj?.t', 'obj?.t.x', 'const o = { t: 1, u: 2 };', 'const o = { a: 1, t: 2 };', 't = 1', 't  = 0', 'obj.t = 1', 'x = "a t b"'];
  for (const body of notReads) {
    assert.equal(auditShotSourceClock(`function update(progress, t) { ${body}; return progress; }`).usesGlobalTime, false, body);
  }
  // 比较写法读到时钟形参时，声明 local 且带原点也不翻转，判 global
  const film = minimalFilm({ shots: [{ id: 'S1', in: 0, out: 48, clockOriginFrame: 0, dependencies: { clock: 'local' } }] });
  for (const cmp of ['t  === 1', 't  == 1', 't\n == 1', 't   !== 0']) {
    const source = `function update(progress, t) { if (${cmp}) return 1; return Math.sin(t); }`;
    assert.equal(auditShotSourceClock(source).usesGlobalTime, true, cmp);
    assert.equal(resolveShotDependencies(film, 'S1', { shotSources: { S1: source } }).clock, 'global', `比较写法 ${cmp} 必须判 global`);
  }
});

test('负测 17（BE-PR424-R2-P2-4）：overlayIsolated 的镜头，叠加层事件上挂的音频 / 节拍 cue 变了要整镜重渲，不能判成只重做叠加层', () => {
  const mk = cue => minimalFilm({
    events: [{ id: 'title.bei', frame: 12, shot: 'S1', domain: 'text', ...cue }],
    shots: [{ id: 'S1', in: 0, out: 48, subtitles: ['北冥'], dependencies: { clock: 'local', randomStream: 'local', overlayIsolated: true } }],
  });
  const plan = (a, b) => planIncrementalInvalidation(a, b);
  assert.deepEqual(plan(mk({ audio: 'bei.a' }), mk({ audio: 'bei.b' })).fullRebuildShots, ['S1'], '改音频 cue 必须整镜重渲');
  assert.deepEqual(plan(mk({ beat: 3 }), mk({ beat: 4 })).fullRebuildShots, ['S1'], '改节拍 cue 必须整镜重渲');
  assert.deepEqual(plan(mk({ audio: 'bei.a' }), mk({})).fullRebuildShots, ['S1'], '摘掉音频 cue 必须整镜重渲');
  // 只改叠加层自己的字段：仍然只重做叠加层；不带 cue 的文本事件照旧完全交给叠加层
  const text = mk({ visual: '标题' }), text2 = mk({ visual: '标题·二行' });
  assert.deepEqual(plan(text, text2).overlayOnlyShots, ['S1']);
  assert.deepEqual(plan(text, text2).fullRebuildShots, []);
});

test('WonderX 声明 randomStream: local 的依据：场景里 createRng 的种子全是数字字面量（或固定默认值），没有任何 Math.random', () => {
  const files = ['main.js', 'hud.js', 'scenes/acts_01_04.js', 'scenes/acts_06_10.js', 'scenes/act05_tsunami.js', 'scenes/shared.js'];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(wonderxDir, rel), 'utf8');
    assert.equal(/Math\.random\s*\(/.test(src), false, `${rel} 不得用 Math.random`);
    for (const m of src.matchAll(/create(?:Rng|BrushedMetalTexture|GridFloorTexture)\(([^)]*)\)/g)) {
      assert.match(m[1], /^\s*(?:\d+|seed(?: = \d+)?)?\s*$/, `${rel}: 种子必须是数字字面量，收到 ${m[0]}`);
    }
  }
  for (const s of readJson(path.join(wonderxDir, 'film.json')).shots) {
    assert.equal(s.dependencies.randomStream, 'local', s.id);
    assert.equal(s.clockOriginFrame, s.in, `${s.id} 的时钟原点等于入点，当前成片逐位不变`);
  }
});

test('E1 基准按真实源码审计口径：迁移前后两种口径都 0 次脏缓存命中、逐位一致；wonderx 的 E22 从 10 镜全重渲降为 1 重渲 9 复用，与独立冷重编逐位一致', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-e1-clock-'));
  try {
    const res = runBenchmark({ outDir: tmp, silent: true, edits: build30Edits().filter(e => ['E22', 'E01', 'E25', 'E27'].includes(e.id)) });
    const { baselines, migrationEffects, wonderxClockMigrationBitExact } = res.summary.clockAudit;
    assert.equal(res.summary.overallVerdict !== 'STOP_LOSS_TRIGGERED', true, res.summary.stopLossReasons.join('；'));
    assert.equal(baselines.preMigrationRealAudit.dirtyCacheHits, 0);
    assert.equal(baselines.postMigrationRealAudit.dirtyCacheHits, 0);
    assert.equal(baselines.preMigrationRealAudit.bitExact, `40/40`);
    assert.equal(baselines.postMigrationRealAudit.bitExact, `40/40`);
    assert.equal(wonderxClockMigrationBitExact, '10/10');
    assert.deepEqual(baselines.pr424InjectedDeclarations, { gitHead: 'e6258a48b44fed5438dc699a8199e99b01c6cabe', equalFilm_C_vs_A: 2.702, gpuWeighted_C_vs_A: 3.394, dirtyCacheHits: 0, bitExact: '240/240' });
    assert.deepEqual(migrationEffects.map(x => [x.id, x.pre.fullRebuild, x.post.fullRebuild, x.post.reused]), [['E22', 10, 1, 9]]);
    assert.equal(res.summary.edits.find(e => e.id === 'E22').shots.reused, 9);
    assert.match(res.reportMd, /② 真实审计口径 · 迁移前/);
    assert.match(res.reportMd, /③ 真实审计口径 · 本 PR 迁移后/);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

test('负测 18（必红）：时钟实参以外的实参经初始化式带进页面时间（const pointer = [t, 0]）时证明不成立，镜头判 global，ripple 后整镜重渲', () => {
  const lying = proofPage('activeAct.update(progress, clockT, pointer)', 'const pointer = [t, 0];');
  const proof = proveShotLocalClock(lying);
  assert.equal(proof.proven, false, JSON.stringify(proof));
  assert.match(proof.reasons[0], /page time 't' escapes timing\.at\(\) and parameter lists/);
  const ctx = { shotSources: { S2: lying } };
  const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
  assert.equal(deps.clock, 'global');
  assert.ok(deps.clockProof.startsWith('unproven('), deps.clockProof);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
  assert.deepEqual(plan.reusedShots, [], '页面时间经 pointer 进了 update，S2 的画面随位置变，不得复用');
  assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], 'S2 必须整镜重渲');
  // 对照：同一页面只把初始化式换成不含页面时间的写法，证明就成立、S2 复用
  const honest = { shotSources: { S2: proofPage('activeAct.update(progress, clockT, pointer)', 'const pointer = [0, 0];') } };
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', honest).clock, 'local');
  assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, honest, honest).reusedShots, ['S2']);
});

test('负测 19（必红）：timing.at 的入参认不出（timing.at(t + 0)）而 progress 读页面时间时证明不成立，镜头判 global，ripple 后整镜重渲', () => {
  const lying = withEntry(e => e.replace('timing.at(t)', 'timing.at(t + 0)'), undefined, '', '', 'const progress = t / 48;');
  const proof = proveShotLocalClock(lying);
  assert.equal(proof.proven, false, JSON.stringify(proof));
  assert.equal(proof.reasons[0], 'timing.at() argument is not a plain identifier');
  const ctx = { shotSources: { S2: lying } };
  const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
  assert.equal(deps.clock, 'global');
  assert.ok(deps.clockProof.startsWith('unproven('), deps.clockProof);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
  assert.deepEqual(plan.reusedShots, [], 'progress 随页面时间变，S2 的画面随位置变，不得复用');
  assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], 'S2 必须整镜重渲');
  // 对照：入参是纯标识符时同样的 progress 写法照样被抓住，原因是页面时间名出现在形参表与 timing.at 之外
  const plain = proofPage(undefined, '', '', 'const progress = t / 48;');
  assert.match(proveShotLocalClock(plain).reasons[0], /escapes timing\.at\(\) and parameter lists/);
});

// P1-1：timing.at 解构键与 timing 成员访问的白名单（不含 local：t - s.in/fps 存在浮点舍入漂移）
test('证明只认 timing.at 解构的 shot / localFrame / clockT 与 timing 的 fps / width / height：local、全局位置字段、未知键、rest、计算键、默认值都判不证明，ripple 后不复用', () => {
  const goodDestr = 'const { shot: id, localFrame, clockT } = timing.at(t);';
  const destrLies = [
    ['解构 local', 'const { shot: id, localFrame, clockT, local } = timing.at(t);'],
    ['解构 frame', 'const { shot: id, localFrame, clockT, frame } = timing.at(t);'],
    ['解构 index', 'const { shot: id, localFrame, clockT, index } = timing.at(t);'],
    ['解构 ...rest', 'const { shot: id, localFrame, clockT, ...rest } = timing.at(t);'],
    ['解构未知键', 'const { shot: id, localFrame, clockT, other } = timing.at(t);'],
    ['解构计算键', 'const { shot: id, localFrame, clockT, [k]: v } = timing.at(t);'],
    ['解构默认值', 'const { shot: id, localFrame, clockT = 0 } = timing.at(t);'],
  ];
  for (const [name, bad] of destrLies) {
    const lying = withEntry(e => e.replace(goodDestr, bad));
    assert.equal(proveShotLocalClock(lying).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: lying } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  const readLies = [
    ['timing.DUR', 'const all = timing.DUR;'],
    ['timing.frameCount', 'const n = timing.frameCount;'],
    ['timing.shots', 'const list = timing.shots;'],
    ['timing 动态下标 timing["frameCount"]', "const n = timing['frameCount'];"],
    ['timing.at 再调一次', 'const again = timing.at(t);'],
    ['timing.dur 未知属性', 'const d = timing.dur;'],
  ];
  for (const [name, extra] of readLies) {
    const lying = proofPage(undefined, extra);
    assert.equal(proveShotLocalClock(lying).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: lying } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
  // 正测对照：三个安全键（含重命名）与 fps / width / height 放行
  const renamed = withEntry(
    e => e.replace(goodDestr, 'const { shot: id, localFrame: lf, clockT } = timing.at(t);'),
    undefined, '', '', 'const progress = clamp(lf / Math.max(1, 24), 0, 1);',
  );
  assert.equal(proveShotLocalClock(renamed).proven, true, JSON.stringify(proveShotLocalClock(renamed)));
  const safeReads = proofPage(undefined, 'const info = [timing.fps, timing.width, timing.height];');
  assert.equal(proveShotLocalClock(safeReads).proven, true, JSON.stringify(proveShotLocalClock(safeReads)));
});

// P1-2：比较写法读到时钟形参必须判 global（见上方读时钟形参用例），这里再钉住双空白续接与真实赋值的对照
test('双空白续接的比较（t  == 1 / t  === 1 / t\n == 1 / t   !== 0）算读取并判 global；真实赋值 t  = 0 不误报', () => {
  for (const cmp of ['t  === 1', 't  == 1', 't\n == 1', 't   !== 0']) {
    assert.equal(auditShotSourceClock(`function update(progress, t) { if (${cmp}) return 1; return progress; }`).usesGlobalTime, true, cmp);
  }
  assert.equal(auditShotSourceClock('function update(progress, t) { t  = 0; return progress; }').usesGlobalTime, false);
  const film = minimalFilm({ shots: [{ id: 'S1', in: 0, out: 48, clockOriginFrame: 0, dependencies: { clock: 'local' } }] });
  assert.equal(resolveShotDependencies(film, 'S1', { shotSources: { S1: 'function update(progress, t) { t  = 0; return Math.sin(t); }' } }).clock, 'global', '赋值之后仍读 t 判 global');
});

// P1-3：形参遮蔽与对象属性值 / 简写泄漏
test('证明拒绝 clockT / localFrame / timing 出现在函数与方法形参、解构重命名形参、rest、默认值、对象属性值、简写、数组元素、实参与赋值右值里', () => {
  const lies = [
    ['多参函数声明的形参遮蔽 clockT', 'function helper(clockT, extra) { activeAct.update(progress, clockT, extra); }'],
    ['对象方法形参遮蔽 clockT', 'const obj = { run(clockT, x) { return x; } };'],
    ['解构重命名形参遮蔽 clockT', '(({ x: clockT }) => { activeAct.update(progress, clockT, pointer); })({ x: 99 });'],
    ['解构重命名形参遮蔽 localFrame', '(({ y: localFrame }) => localFrame)({ y: 1 });'],
    ['rest 形参 clockT', 'function rest(...clockT) { return clockT; }'],
    ['默认值形参 clockT', 'function dflt(x = clockT) { return x; }'],
    ['对象属性值泄漏 timing', 'const leaky = { tm: timing };'],
    ['对象简写泄漏 timing', 'const leaky2 = { timing };'],
    ['数组元素泄漏 timing', 'const leaky3 = [timing];'],
    ['实参泄漏 timing', 'helper(timing);'],
    ['赋值右值泄漏 timing', 'let leaked; leaked = timing;'],
  ];
  for (const [name, extra] of lies) {
    const lying = proofPage(undefined, extra);
    const proof = proveShotLocalClock(lying);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: lying } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
  // 对照：clockT / localFrame 作为值读取（对象值、数组元素）不被拒
  const values = proofPage(undefined, 'const okObj = { t: clockT }; const okArr = [clockT, localFrame];');
  assert.equal(proveShotLocalClock(values).proven, true, JSON.stringify(proveShotLocalClock(values)));
});

// P1-4：词法感知去注释与入口边界
test('去注释按词法判定：字符串 / 模板里的注释符号不吞代码；入口自带内部边界标记直接拒证，单字符串入参也安全', () => {
  const call = '  activeAct.update(progress, clockT, pointer);';
  const between = withEntry(e => e.replace(call, `${call}\n  const a = "src/*";\n  activeAct.update(progress, t);\n  const b = "*/index.js";`));
  assert.equal(proveShotLocalClock(between).proven, false, '两个字符串之间的 activeAct.update(progress, t) 不得被当注释删掉');
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: between } }).clock, 'global');
  assert.equal(auditShotSourceClock([between.entry, ...between.imports].join('\n')).usesGlobalTime, true);
  const sin = withEntry(e => e.replace(call, `${call}\n  const a = "src/*";\n  const y = Math.sin(t);\n  const b = "*/index.js";`));
  assert.equal(proveShotLocalClock(sin).proven, false);
  assert.match(proveShotLocalClock(sin).reasons[0], /page time 't' escapes timing\.at\(\) and parameter lists/);
  assert.equal(auditShotSourceClock([sin.entry, ...sin.imports].join('\n')).usesGlobalTime, true);
  const tpl = withEntry(e => e.replace(call, `${call}\n  const a = \`/*\` + activeAct.update(progress, t) + \`*/\`;`));
  assert.equal(proveShotLocalClock(tpl).proven, false, '模板字面量里的 /* */ 是文本，不吞它两侧的代码');
  assert.equal(proveShotLocalClock(proofPage(undefined, 'const note = `/* 注释字样 */`;')).proven, true, '纯模板文本里出现注释符号不影响正常页面');
  // 入口自身带内部边界标记：一律拒证，不被截断绕过
  for (const extra of [
    `const m = "${SHOT_SOURCE_FILE_MARK}"; const y = Math.sin(t);`,
    `const m = "${SHOT_SOURCE_FILE_MARK}"; const y = 1;`,
    `// 字样外的标记也拦：${SHOT_SOURCE_FILE_MARK}\n  activeAct.update(progress, t);`,
  ]) {
    const lying = proofPage(undefined, extra);
    assert.equal(proveShotLocalClock(lying).proven, false, extra);
    assert.match(proveShotLocalClock(lying).reasons[0], /internal boundary marker/);
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: lying } }).clock, 'global');
  }
  // 单字符串入参：整段当入口；带边界标记直接拒证；自洽的单文件入口仍可通过
  assert.equal(proveShotLocalClock(proofPage(undefined, `const m = "${SHOT_SOURCE_FILE_MARK}";`).entry).proven, false);
  const selfContained = [
    "import { pageTiming } from '../../engine/production/timeline.js';",
    "const film = await (await fetch('./film.json')).json();",
    'const timing = pageTiming(film);',
    'function render(t, input = {}) {',
    '  const { shot: id, localFrame, clockT } = timing.at(t);',
    '  const progress = clamp(localFrame / Math.max(1, 24), 0, 1);',
    '  activeAct.update(progress, clockT, pointer);',
    '}',
    'const activeAct = { update: function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; } };',
  ].join('\n');
  assert.equal(proveShotLocalClock(selfContained).proven, true, JSON.stringify(proveShotLocalClock(selfContained)));
});

// 单向只写 sink：TIMELINE 只许导出到 window，不许读、不许换键、不许换目标
test('TIMELINE 只允许单向只写导出到 window：读 window.TIMELINE / TIMELINE / 换键 / 换目标 / 放进别的对象 / import 里读都拒证，ripple 后不复用', () => {
  assert.equal(proveShotLocalClock(proofPage(undefined, 'Object.assign(window, { render, TIMELINE: timing, FPS: timing.fps });')).proven, true);
  assert.equal(proveShotLocalClock(proofPage(undefined, 'window.TIMELINE = timing;')).proven, true);
  const lies = [
    ['写后再读 window.TIMELINE.DUR', 'Object.assign(window, { TIMELINE: timing }); const d = window.TIMELINE.DUR;'],
    ['写后再读 TIMELINE.DUR', 'Object.assign(window, { TIMELINE: timing }); const d = TIMELINE.DUR;'],
    ['写 window.TIMELINE = timing 后再读', 'window.TIMELINE = timing; const x = window.TIMELINE;'],
    ['换键 OTHER: timing', 'Object.assign(window, { OTHER: timing });'],
    ['换目标 Object.assign(obj, { TIMELINE: timing })', 'Object.assign(obj, { TIMELINE: timing });'],
    ['放进别的对象 const x = { TIMELINE: timing }', 'const x = { TIMELINE: timing };'],
    ['字符串键读 window["TIMELINE"]', 'const d = window["TIMELINE"];'],
    ['简写 { TIMELINE }', 'const o = { TIMELINE };'],
  ];
  for (const [name, extra] of lies) {
    const lying = proofPage(undefined, extra);
    assert.equal(proveShotLocalClock(lying).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: lying } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
  const imported = proofPage(undefined, '', 'const d = TIMELINE.DUR;');
  assert.equal(proveShotLocalClock(imported).proven, false);
  assert.match(proveShotLocalClock(imported).reasons[0], /imported module/);
});

// P1-A（必红）：模板键拦截 TIMELINE 读取；window[...] 动态键无法证明非 TIMELINE 时拒证
test('负测 20（必红）：window[`TIMELINE`] 模板键读取与 window[...] 动态键在任何位置都拒证，镜头判 global，ripple +12f 后 S2 不得复用', () => {
  const trap = proofPage('activeAct.update(progress + window[`TIMELINE`].DUR, clockT)', 'window.TIMELINE = timing; const d = window[`TIMELINE`].DUR;');
  const lies = [
    ['模板键读取 window[`TIMELINE`]', trap, /TIMELINE is read via a string key/],
    ['先写后读 window[`TIMELINE`]', proofPage(undefined, 'window.TIMELINE = timing; const d = window[`TIMELINE`];'), /TIMELINE is read via a string key/],
    ['import 里读 window[`TIMELINE`]', proofPage(undefined, '', 'const d = window[`TIMELINE`].DUR;'), /imported module/],
    ['动态下标 window[key]', proofPage(undefined, 'const key = `DUR`; const d = window[key];'), /computed key cannot be proven not TIMELINE/],
    ['插值模板下标 window[`${key}`]', proofPage(undefined, 'const key = `DUR`; const d = window[`${key}`];'), /computed key cannot be proven not TIMELINE/],
  ];
  const rippled = (() => { const film = proofFilm(); return retimeShot(film, 'S1', { out: 60 }, { mode: 'ripple' }).film; })();
  for (const [name, source, reason] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.match(proof.reasons[0], reason, `${name}：原因是 ${proof.reasons[0]}`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：镜头必须保持 global`);
    assert.ok(deps.clockProof.startsWith('unproven('), `${name}：${deps.clockProof}`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  // 对照：静态可证明非 TIMELINE 的字面量键与合规单向导出照常放行
  assert.equal(proveShotLocalClock(proofPage(undefined, 'window.TIMELINE = timing; const d = window[`DUR`];')).proven, true);
  assert.equal(proveShotLocalClock(proofPage(undefined, 'window.TIMELINE = timing; const d = window["FPS"];')).proven, true);
  assert.equal(proveShotLocalClock(trap).proven, false);
});

// P1-B（必红）：TIMELINE 导出赋值 / Object.assign 的返回值被消费（赋值、传参、返回、成员访问、括号、逗号、箭头）一律拒证
test('负测 21（必红）：TIMELINE 写入表达式结果被赋值 / 传参 / 返回 / 成员访问 / 括号 / 逗号 / 箭头消费都拒证，镜头判 global，ripple 后 S2 整镜重渲', () => {
  const leakedAssign = proofPage('activeAct.update(leaked.DUR, clockT)', 'const leaked = (window.TIMELINE = timing);');
  const leakedObjAssign = proofPage('activeAct.update(leaked.DUR, clockT)', 'const leaked = Object.assign(window, { TIMELINE: timing });');
  const lies = [
    ['括号包住赋值再绑定 const leaked = (window.TIMELINE = timing)', leakedAssign],
    ['chained const leaked = window.TIMELINE = timing', proofPage(undefined, 'const leaked = window.TIMELINE = timing;')],
    ['const leaked = Object.assign(window, { TIMELINE: timing })', leakedObjAssign],
    ['独立括号语句 (window.TIMELINE = timing);', proofPage(undefined, '(window.TIMELINE = timing);')],
    ['逗号表达式 window.TIMELINE = timing, helper();', proofPage(undefined, 'window.TIMELINE = timing, helper();')],
    ['传参 helper(window.TIMELINE = timing);', proofPage(undefined, 'helper(window.TIMELINE = timing);')],
    ['作为返回值 return window.TIMELINE = timing;', proofPage(undefined, 'function relay() { return window.TIMELINE = timing; }')],
    ['成员访问 (window.TIMELINE = timing).DUR', proofPage(undefined, 'const d = (window.TIMELINE = timing).DUR;')],
    ['Object.assign 链式成员访问', proofPage(undefined, 'const d = Object.assign(window, { TIMELINE: timing }).DUR;')],
    ['箭头简洁体 () => window.TIMELINE = timing', proofPage(undefined, 'const f = () => window.TIMELINE = timing;')],
    ['数组元素 [window.TIMELINE = timing]', proofPage(undefined, 'const arr = [window.TIMELINE = timing];')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.match(proof.reasons[0], /TIMELINE export must be a standalone statement whose value is unused/, `${name}：原因是 ${proof.reasons[0]}`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：镜头必须保持 global`);
    assert.ok(deps.clockProof.startsWith('unproven('), `${name}：${deps.clockProof}`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  // 对照：独立表达式语句的单向只写导出仍成立，S2 复用
  for (const ok of ['window.TIMELINE = timing;', 'Object.assign(window, { render, TIMELINE: timing, FPS: timing.fps });']) {
    const source = proofPage(undefined, ok);
    assert.equal(proveShotLocalClock(source).proven, true, ok);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'local', ok);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, ['S2'], ok);
  }
});

// P1-C（必红）：update 体内页面时间名只有被所属 update 形参或更内层形参 / 块级局部声明遮蔽才豁免
test('负测 22（必红）：update 闭包捕获 render 的页面时间 t 且未被形参 / 局部声明遮蔽时拒证，镜头判 global，ripple 后 S2 整镜重渲', () => {
  const swapAct = body => withEntry(
    e => e.replace('const activeAct = makeScene();', body),
    'activeAct.update(localFrame, clockT)',
  );
  const captured = swapAct('const activeAct = { update(progress, shotT) { return t + shotT + progress; } };');
  const lies = [
    ['闭包捕获 render(t) 直接读取', captured],
    ['闭包捕获后经函数转发', swapAct('const activeAct = { update(progress, shotT) { return helper(t) + shotT + progress; } };')],
    ['闭包捕获后绑定局部变量', swapAct('const activeAct = { update(progress, shotT) { const x = t; return x + shotT + progress; } };')],
    ['内层块声明不遮蔽外层使用', swapAct('const activeAct = { update(progress, shotT) { { const t = 1; helper(t); } return t + shotT + progress; } };')],
    ['内层函数表达式名不遮蔽外层', swapAct('const activeAct = { update(progress, shotT) { const f = function t() {}; return t + shotT + progress; } };')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.match(proof.reasons[0], /page time 't' is read inside update\(\) without a shadowing binding/, `${name}：原因是 ${proof.reasons[0]}`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：镜头必须保持 global`);
    assert.ok(deps.clockProof.startsWith('unproven('), `${name}：${deps.clockProof}`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  // 对照：确实被 update 形参 / 更内层形参 / 块级局部声明遮蔽的写法照常证明成立并复用
  const shadowed = [
    ['update 形参 t（基线）', proofPage()],
    ['update 体内 const t = shotT', swapAct('const activeAct = { update(progress, shotT) { const t = shotT; return t + progress; } };')],
    ['内层箭头形参 (t)', swapAct('const activeAct = { update(progress, shotT) { const f = (t) => { return t + shotT; }; return f(1) + progress; } };')],
    ['块级 if 内 const t', swapAct('const activeAct = { update(progress, shotT) { if (progress > 0) { const t = shotT; helper(t); } return shotT + progress; } };')],
    ['catch (t)', swapAct('const activeAct = { update(progress, shotT) { try { helper(); } catch (t) { helper(t); } return shotT + progress; } };')],
    ['内层 function 形参', swapAct('const activeAct = { update(progress, shotT) { function f(t) { return t + shotT; } return f(1) + progress; } };')],
  ];
  for (const [name, source] of shadowed) {
    assert.equal(proveShotLocalClock(source).proven, true, `${name}：${JSON.stringify(proveShotLocalClock(source))}`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'local', name);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, ['S2'], name);
  }
});

// 负测 23（必红）：影片级全片时序配置污点闭集拦截
test('负测 23（必红）：render / update / import 内读取 frameCount / totalFrames / durationSec / totalDuration / *.shots / 单独 shot.in|out 或传 film / film.output 一律拒证（global）', () => {
  const outer = decl => withEntry(e => e.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${decl}`), 'activeAct.update(total, clockT)');
  const lies = [
    ['A1 直接传 film.output.frameCount', proofPage('activeAct.update(film.output.frameCount, clockT)')],
    ['A2 局部别名 const total = film.output.frameCount', proofPage('activeAct.update(total, clockT)', 'const total = film.output.frameCount;')],
    ['A2 外层别名 const total = film.output.frameCount', outer('const total = film.output.frameCount;')],
    ['解构 { frameCount } = film.output', proofPage('activeAct.update(frameCount, clockT)', 'const { frameCount } = film.output;')],
    ['解构重命名 { frameCount: total } = film.output', proofPage('activeAct.update(total, clockT)', 'const { frameCount: total } = film.output;')],
    ['外层解构 { output: { frameCount: total } } = film', outer('const { output: { frameCount: total } } = film;')],
    ["引号键 film.output['frameCount']", proofPage("activeAct.update(film.output['frameCount'], clockT)")],
    ['模板键 film.output[`frameCount`]', proofPage('activeAct.update(film.output[`frameCount`], clockT)')],
    ['可选链 totalFrames', proofPage('activeAct.update(x, clockT)', 'const x = film.output?.totalFrames ?? 0;')],
    ['durationSec / totalDuration', proofPage('activeAct.update(d, clockT)', 'const d = film.output.durationSec + film.totalDuration;')],
    ['film.shots.length 流入 update', proofPage('activeAct.update(film.shots.length, clockT)')],
    ['film.shots[0] 直接传入 update', proofPage('activeAct.update(film.shots[0], clockT)')],
    ['单独读取 shot.in（非 shot.out - shot.in）', proofPage('activeAct.update(shot.in, clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
    ['单独读取 shot.out', proofPage('activeAct.update(shot.out, clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
    ['运算优先级破坏配对差值 2 * shot.out - shot.in', proofPage('activeAct.update(2 * shot.out - shot.in, clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
    ['直接传 film 或 film.output 给 update', proofPage('activeAct.update(film.output, clockT)')],
    ['直接传 film 给 update', proofPage('activeAct.update(film, clockT)')],
    ['pageTiming(cfg) 改名配置对象传入 update', withEntry(e => e.replace('const film =', 'const cfg =').replace('pageTiming(film)', 'pageTiming(cfg)'), 'activeAct.update(cfg, clockT)')],
    ['pageTiming(cfg) 改名配置对象读 cfg.output', withEntry(e => e.replace('const film =', 'const cfg =').replace('pageTiming(film)', 'pageTiming(cfg)'), 'activeAct.update(cfg.output, clockT)')],
    ['import 模块内读取 frameCount', proofPage(undefined, '', 'const n = cfg.frameCount;')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：镜头必须保持 global`);
    assert.ok(deps.clockProof.startsWith('unproven('), `${name}：${deps.clockProof}`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  // 对照：页面契约 DUR 导出、无头守卫保护的交互回调里的 film 读与配对时长差 shot.out - shot.in 照常放行
  const safePage = withEntry(
    e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst shotSpec = new Map(film.shots.map(s => [s.id, s]));')
      + '\nlet onScrub = null;\nObject.assign(window, { DUR: film.output.frameCount / timing.fps });\nconst interactive = !window.__RENDER;\nif (interactive) { onScrub = () => film.output?.frameCount ?? 0; }',
    'activeAct.update(progress, clockT, pointer)',
    '',
    '',
    'const shot = shotSpec.get(id) ?? film.shots[0];\n  const progress = clamp(localFrame / Math.max(1, shot.out - shot.in), 0, 1);',
  );
  assert.equal(proveShotLocalClock(safePage).proven, true, JSON.stringify(proveShotLocalClock(safePage)));
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: safePage } }).clock, 'local');
});

// 负测 24（必红）：移除 local 解构，浮点舍入漂移必须 fail-closed
test('负测 24（必红）：timing.at(t) 解构 local 一律 fail-closed 拒证，镜头判 global，ripple 后 S2 整镜重渲', () => {
  const lying = withEntry(
    e => e.replace('const { shot: id, localFrame, clockT } = timing.at(t);', 'const { shot: id, localFrame, local, clockT } = timing.at(t);'),
    'activeAct.update(Math.floor(local * 24), clockT)',
    '',
    '',
    'const progress = 0;',
  );
  const proof = proveShotLocalClock(lying);
  assert.equal(proof.proven, false, JSON.stringify(proof));
  assert.match(proof.reasons[0], /timing\.at\(\) destructure/);
  const ctx = { shotSources: { S2: lying } };
  const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
  assert.equal(deps.clock, 'global');
  assert.ok(deps.clockProof.startsWith('unproven('), deps.clockProof);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
  assert.deepEqual(plan.reusedShots, [], '解构 local 后 S2 随位置出现浮点舍入漂移，不得复用');
  assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2']);
});

// 负测 25（必红）：safe-span 豁免仅限已证 current-shot 绑定，绝不放行 film.shots[0] 或未证明/遮蔽查找
test('负测 25（必红）：intro = film.shots[0] 等非 current-shot / 遮蔽重绑的一律 fail-closed 拒证，ripple 后 S2 整镜重渲', () => {
  const withMap = (decl, call, prog) => withEntry(
    e => e.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${decl}`),
    call, '', '', prog,
  );
  const lies = [
    ['const intro = film.shots[0]', proofPage('activeAct.update(localFrame / (intro.out - intro.in), clockT)', '', '', 'const intro = film.shots[0];')],
    ['const shot = film.shots[0]', proofPage('activeAct.update(localFrame / (shot.out - shot.in), clockT)', '', '', 'const shot = film.shots[0];')],
    ['未声明 shotSpec.get(id)', proofPage('activeAct.update(localFrame / (shot.out - shot.in), clockT)', '', '', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
    ['shotSpec.get 常量 ID "S1"', withMap('const shotSpec = new Map(film.shots.map(s => [s.id, s]));', 'activeAct.update(localFrame / (shot.out - shot.in), clockT)', "const shot = shotSpec.get('S1') ?? film.shots[0];")],
    ['假 map 对象 { get: () => film.shots[0] }', withMap('const shotSpec = { get: () => film.shots[0] };', 'activeAct.update(localFrame / (shot.out - shot.in), clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
    ['render 内遮蔽 id 绑定', withMap('const shotSpec = new Map(film.shots.map(s => [s.id, s]));', 'activeAct.update(localFrame / (shot.out - shot.in), clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0]; if (false) { const id = "S1"; }')],
    ['shotSpec.set 篡改', withMap('const shotSpec = new Map(film.shots.map(s => [s.id, s]));\nshotSpec.set("S2", film.shots[0]);', 'activeAct.update(localFrame / (shot.out - shot.in), clockT)', 'const shot = shotSpec.get(id) ?? film.shots[0];')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: source } }).clock, 'global', name);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  const byFind = proofPage('activeAct.update(localFrame / (shot.out - shot.in), clockT)', '', '', 'const shot = film.shots.find(s => s.id === id) ?? film.shots[0];');
  assert.equal(proveShotLocalClock(byFind).proven, true, JSON.stringify(proveShotLocalClock(byFind)));
});

// 负测 26（必红）：safe-span 正向运算符边界，拒绝一元/左结合破坏减法
test('负测 26（必红）：-shot.out - shot.in 及 x - shot.out - shot.in 等一元/左结合写法一律拒证，对照 (shot.out - shot.in) 仍放行', () => {
  const mk = expr => withEntry(
    e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst shotSpec = new Map(film.shots.map(s => [s.id, s]));'),
    `activeAct.update(${expr}, clockT)`,
    '',
    '',
    'const x = 1;\n  const shot = shotSpec.get(id) ?? film.shots[0];',
  );
  const lies = [
    ['一元负号 -shot.out - shot.in', '-shot.out - shot.in'],
    ['左结合减法 x - shot.out - shot.in', 'x - shot.out - shot.in'],
    ['一元加号 +shot.out - shot.in', '+shot.out - shot.in'],
    ['按位取反 ~shot.out - shot.in', '~shot.out - shot.in'],
    ['逻辑非 !shot.out - shot.in', '!shot.out - shot.in'],
    ['前置自增 ++shot.out - shot.in', '++shot.out - shot.in'],
    ['前置自减 --shot.out - shot.in', '--shot.out - shot.in'],
    ['typeof shot.out - shot.in', 'typeof shot.out - shot.in'],
    ['void shot.out - shot.in', 'void shot.out - shot.in'],
    ['右结合高优先级 shot.out - shot.in * 2', 'shot.out - shot.in * 2'],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, expr] of lies) {
    const source = mk(expr);
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: source } }).clock, 'global', name);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  }
  for (const [name, expr] of [['括起差值 (shot.out - shot.in)', '(shot.out - shot.in)'], ['clamp 参数内', 'clamp(localFrame / Math.max(1, shot.out - shot.in), 0, 1)']]) {
    const source = mk(expr);
    assert.equal(proveShotLocalClock(source).proven, true, `${name}：${JSON.stringify(proveShotLocalClock(source))}`);
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: source } }).clock, 'local', name);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } }).reusedShots, ['S2'], name);
  }
});

// 负测 27（必红）：正向 film.* 白名单——events / qa / posterFrame / timeline / tempo / 计算键 / 展开 / 解构与伪造非无头守卫一律 fail-closed
test('负测 27（必红）：正向 film.* 白名单拒绝 events / qa / posterFrame / timeline / tempo / 计算键 / 展开 / 解构与伪造 interactive 守卫', () => {
  const lies = [
    ['film.events[0].frame', proofPage('activeAct.update(film.events[0].frame, clockT)')],
    ['film.qa.intentional[0].from', proofPage('activeAct.update(film.qa.intentional[0].from, clockT)')],
    ['film.posterFrame', proofPage('activeAct.update(film.posterFrame, clockT)')],
    ['film.timeline.sections[0].start', proofPage('activeAct.update(film.timeline.sections[0].start, clockT)')],
    ['film.tempo[0].t0', proofPage('activeAct.update(film.tempo[0].t0, clockT)')],
    ['film 计算键 film[k]', proofPage('activeAct.update(film[k], clockT)', 'const k = "events";')],
    ['film 展开 { ...film }', proofPage('activeAct.update(copy, clockT)', 'const copy = { ...film };')],
    ['film 解构 const { events } = film', proofPage('activeAct.update(events.length, clockT)', 'const { events } = film;')],
    ['伪造 interactive = true 守卫', withEntry(e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst interactive = true;'), 'if (interactive) { activeAct.update(film.events[0].frame, clockT); } else { activeAct.update(progress, clockT); }')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    assert.equal(proveShotLocalClock(source).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
  // 正测对照：白名单内的静态非时序属性 film.style / film.texts 照常放行
  const safeMeta = proofPage('activeAct.update(progress, clockT, film.texts.length)', 'const s = film.style;');
  assert.equal(proveShotLocalClock(safeMeta).proven, true, JSON.stringify(proveShotLocalClock(safeMeta)));
});

// 负测 28（必红）：AST 全作用域树——同级 helper 局部/外层写、属性赋值、数组/集合变更、逆序声明、形参默认值、class 静态 getter、timing.at(tt) 别名与 pageTiming(cfg.data)
test('负测 28（必红）：helper 外层变量写、对象属性写、数组/集合变更、逆序声明、形参默认值、class 静态 getter、timing.at(tt) 与 pageTiming(cfg.data) 全部 fail-closed', () => {
  const withHead = (head, call, tail = '') => withEntry(
    e => `${e.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${head}`)}\n${tail}`,
    call,
  );
  const lies = [
    ['顶层无条件 helper 写外层变量', withHead('let c = 0;\nfunction init() { c = film.output.frameCount; }\ninit();', 'activeAct.update(c, clockT)')],
    ['对象属性赋值 meta.total = ...', withHead('const meta = {};\nmeta.total = film.output.frameCount;', 'activeAct.update(meta.total, clockT)')],
    ['helper 内对象属性赋值', withHead('const meta = {};\nfunction init() { meta.total = film.output.frameCount; }\ninit();', 'activeAct.update(meta.total, clockT)')],
    ['数组 push 变更 bag.push(...)', withHead('const bag = [];\nbag.push(film.output.frameCount);', 'activeAct.update(bag[0], clockT)')],
    ['Map.set 变更 map.set(...)', withHead('const bag = new Map();\nbag.set("n", film.output.frameCount);', 'activeAct.update(bag.get("n"), clockT)')],
    ['逆序函数声明 + 局部变量转发', withHead('', 'activeAct.update(getTotal(), clockT)', 'function getTotal() { const n = film.output.frameCount; return n; }')],
    ['形参默认值携带污点', withHead('', 'activeAct.update(getTotal(), clockT)', 'function getTotal(n = film.output.frameCount) { return n; }')],
    ['class 静态 getter 携带污点', withHead('class Cfg { static get total() { return film.output.frameCount; } }', 'activeAct.update(Cfg.total, clockT)')],
    ['timing.at(tt) 别名泄露原始 t', withEntry(e => e.replace('const { shot: id, localFrame, clockT } = timing.at(t);', 'const tt = t;\n  const { shot: id, localFrame, clockT } = timing.at(tt);'), 'activeAct.update(t, clockT)')],
    ['pageTiming(cfg.data) 成员根污点', withEntry(e => e.replace('const film =', 'const cfg = { data:').replace('.json();', '.json() };').replace('pageTiming(film)', 'pageTiming(cfg.data)'), 'activeAct.update(cfg.data.events[0].frame, clockT)')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    assert.equal(proveShotLocalClock(source).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
});

// 负测 29（必红）：标准 AST 消灭词法与转义绕过——尾点数字除法 1. / t / 2、十六进制/Unicode 转义键、window?.[k] / globalThis[k] / self[k] / 别名动态键
test('负测 29（必红）：1. / t / 2 尾点数字除法、转义键与 window?.[k] / globalThis[k] / self[k] / 全局别名动态键全部拦截', () => {
  // 1) 尾点数字除法：旧手写词法器会把 1. / t / 2 误判为正则字面量而漏检读取 t
  assert.equal(auditShotSourceClock('function update(progress, t) { return 1. / t / 2; }').usesGlobalTime, true, '1. / t / 2 必须识别读取 t');
  assert.equal(auditShotSourceClock('function update(progress, t) { return 2. / (t + 1) / 3; }').usesGlobalTime, true);
  // 2) 转义键与全局对象可选链/别名动态键
  const lies = [
    ['十六进制转义 window["\\x54IMELINE"]', proofPage(undefined, 'const d = window["\\x54IMELINE"];')],
    ['Unicode 转义模板 window[`\\u0054IMELINE`]', proofPage(undefined, 'const d = window[`\\u0054IMELINE`];')],
    ['Unicode 属性名 film.\\u0073hots', proofPage('activeAct.update(film.\\u0073hots.length, clockT)')],
    ['Unicode 字符串键 film["\\u006futput"]["\\u0066rameCount"]', proofPage('activeAct.update(film["\\u006futput"]["\\u0066rameCount"], clockT)')],
    ['可选链动态键 window?.[k]', proofPage(undefined, 'const k = "TIME" + "LINE"; const d = window?.[k];')],
    ['globalThis 动态键 globalThis[k]', proofPage(undefined, 'const k = "TIME" + "LINE"; const d = globalThis[k];')],
    ['self 动态键 self[k]', proofPage(undefined, 'const k = "TIME" + "LINE"; const d = self[k];')],
    ['globalThis 可选链动态键 globalThis?.[k]', proofPage(undefined, 'const k = "TIME" + "LINE"; const d = globalThis?.[k];')],
    ['全局对象别名 g = window; g[k]', proofPage(undefined, 'const g = window; const k = "TIME" + "LINE"; const d = g[k];')],
  ];
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of lies) {
    assert.equal(proveShotLocalClock(source).proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
});

// 负测 30（必红）：基准 corePassAll 独立降级回归负测（覆盖每个必过门禁单点降级）
test('负测 30（必红）：evaluateBenchmarkVerdict 任意单个核心门禁不达标时 overallVerdict 必判非 PASS', () => {
  const allPassGates = {
    hardConstraintDiffsZero: true,
    bitExactLossless: true,
    zeroSilentDirtyHitsC: true,
    localTextP95_le_2s: true,
    speedupVsA_ge_10x_eventMean: true,
    speedupVsA_ge_10x_gpuWeighted: true,
    speedupVsB_ge_3x_eventMean: true,
    speedupVsB_ge_3x_gpuWeighted: true,
  };
  const passRes = evaluateBenchmarkVerdict({ gates: allPassGates, stopLossReasons: [], migrationBitExact: 10, migrationFrames: 10 });
  assert.equal(passRes.corePassAll, true);
  assert.equal(passRes.overallVerdict, 'PASS');
  assert.equal(passRes.ok, true);
  assert.equal(passRes.exitCode, 0);

  // 逐项拉低任意单个必过门禁：不得标 PASS
  for (const gateKey of Object.keys(allPassGates)) {
    const degraded = evaluateBenchmarkVerdict({
      gates: { ...allPassGates, [gateKey]: false },
      stopLossReasons: [],
      migrationBitExact: 10,
      migrationFrames: 10,
    });
    assert.equal(degraded.corePassAll, false, `${gateKey}=false 时 corePassAll 必须为 false`);
    assert.notEqual(degraded.overallVerdict, 'PASS', `${gateKey}=false 时 overallVerdict 严禁判 PASS`);
    assert.equal(degraded.overallVerdict, 'PARTIAL_PASS_NEEDS_LOCAL_CLOCK_MIGRATION', `${gateKey}=false 应降级`);
  }
  const migMismatch = evaluateBenchmarkVerdict({ gates: allPassGates, stopLossReasons: [], migrationBitExact: 9, migrationFrames: 10 });
  assert.equal(migMismatch.corePassAll, false);
  assert.notEqual(migMismatch.overallVerdict, 'PASS');
  const stopLoss = evaluateBenchmarkVerdict({ gates: allPassGates, stopLossReasons: ['dirty-hit'], migrationBitExact: 10, migrationFrames: 10 });
  assert.equal(stopLoss.overallVerdict, 'STOP_LOSS_TRIGGERED');
  assert.equal(stopLoss.ok, false);
  assert.equal(stopLoss.exitCode, 4);
});

// 负测 31（必红）：无 node_modules 缺失 acorn 时严格 fail-closed；无头豁免与 AST 边界样本全部拒证并判 global
test('负测 31（必红）：缺 acorn 严格 fail-closed，URLSearchParams/addEventListener/忽略第2参/形参默认副作用/解构计算键全部拦截', async () => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS，不得因语法错触发 unbalanced-source`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };

  // 非 location.search.has('bench') 的 URLSearchParams 构造绝不豁免
  assertRejected(
    'URLSearchParams 字面量分支绕过',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', "const timing = pageTiming(film);\nconst flag = new URLSearchParams('enabled=1').has('enabled');\nlet total = 0;"),
      'if (flag) { total = film.output.frameCount; } activeAct.update(total, clockT);',
    ),
  );

  // 非人机交互事件名或存在 dispatchEvent 时，addEventListener 回调不得豁免
  assertRejected(
    'addEventListener + dispatchEvent 同步触发绕过',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet total = 0;'),
      "window.addEventListener('config-ready', () => { total = film.output.frameCount; }); window.dispatchEvent(new CustomEvent('config-ready')); activeAct.update(total, clockT);",
    ),
  );
  assertRejected(
    '非白名单事件名即使无显式 dispatchEvent 也不可豁免',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet total = 0;'),
      "window.addEventListener('custom-tick', () => { total = film.output.frameCount; }); activeAct.update(total, clockT);",
    ),
  );

  // update 忽略第 2 参数但 render(t) 把全局 t 作为第 1 参数传入时，不得绕过 proveShotLocalClock
  const ignoredSecondParam = proofPage(
    'activeAct.update(t, clockT)',
    '',
    '',
    'const progress = 0;',
    'function update(progress, t) { return progress; }',
  );
  assert.equal(auditShotSourceClock(ignoredSecondParam).usesGlobalTime, true, '页面含 update 调用与全局时间入口必须进入 proveShotLocalClock');
  assertRejected('update 忽略第 2 参数但第 1 参数收全局 t', ignoredSecondParam);

  // 函数形参默认值对外部变量的赋值副作用必须传播
  assertRejected(
    'render 形参默认值赋值副作用',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet total = 0;')
        .replace('function render(t, input = {}) {', 'function render(t, input = (total = film.output.frameCount)) {'),
      'activeAct.update(total, clockT)',
    ),
  );

  // 对象解构计算属性键的污点必须传播给目标绑定
  assertRejected(
    '对象解构计算属性键污点传播',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst lookup = { 96: 1, 108: 2 };\nconst { [film.output.frameCount]: total } = lookup;'),
      'activeAct.update(total, clockT)',
    ),
  );

  // 无 node_modules 独立目录加载 shot-clock-audit.mjs 不抛 ERR_MODULE_NOT_FOUND，且缺 acorn 时严格 fail-closed
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-no-acorn-'));
  try {
    const auditCopy = path.join(tmp, 'shot-clock-audit.mjs');
    fs.copyFileSync(path.join(REPO, 'engine', 'production', 'shot-clock-audit.mjs'), auditCopy);
    const auditUrl = pathToFileURL(auditCopy).href;
    const probeEnv = { ...process.env };
    delete probeEnv.NODE_TEST_CONTEXT;
    delete probeEnv.NODE_TEST_IPC;
    const probe = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { auditShotSourceClock, proveShotLocalClock } from ${JSON.stringify(auditUrl)};
       const a = auditShotSourceClock('function update(progress) { return progress; }');
       const p = proveShotLocalClock('const timing = pageTiming(film);');
       console.log(JSON.stringify({ a, p }));`,
    ], { cwd: tmp, env: probeEnv, encoding: 'utf8', timeout: 15000 });
    assert.equal(probe.status, 0, `无 node_modules 目录加载 shot-clock-audit.mjs 必须退出 0，收到: ${probe.stderr}`);
    const out = JSON.parse(probe.stdout.trim());
    assert.equal(out.a.usesGlobalTime, true, '缺 acorn 时 auditShotSourceClock 必须 fail-closed');
    assert.equal(out.a.reason, 'acorn-unavailable');
    assert.equal(out.p.proven, false, '缺 acorn 时 proveShotLocalClock 必须 fail-closed');
    assert.equal(out.p.reasons[0], 'acorn-unavailable');
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

// 负测 32（必红）：词法遮蔽全局守卫接收者与 pageTiming 初始化器参数副作用全部 fail-closed 拒证
test('负测 32（必红）：window/globalThis/self/location 词法遮蔽及 pageTiming 多参/逗号/展开副作用全部拦截', () => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS，不得因语法错触发 unbalanced-source`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };

  // 词法遮蔽 window / globalThis / self / location / URLSearchParams 后，绝不授予 headless-disabled 不可达豁免
  assertRejected(
    'const window 遮蔽 !window.__RENDER',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst window = { __RENDER: false };\nconst interactive = !window.__RENDER;\nlet total = 0;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'let globalThis 遮蔽 !globalThis.__RENDER',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet globalThis = { __RENDER: false };\nconst interactive = !globalThis.__RENDER;\nlet total = 0;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    '形参 self 遮蔽 !self.__RENDER',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet total = 0;')
        .replace('function render(t, input = {}) {', 'function render(t, self = { __RENDER: false }) {\n  const interactive = !self.__RENDER;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    '提升 var window 遮蔽 !bench && !window.__RENDER',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst bench = new URLSearchParams(location.search).has(\'bench\');\nconst interactive = !bench && !window.__RENDER;\nvar window = { __RENDER: false };\nlet total = 0;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'const location 遮蔽 URLSearchParams(location.search).has("bench")',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst location = { search: "?bench=1" };\nconst bench = new URLSearchParams(location.search).has("bench");\nlet total = 0;'),
      'if (bench) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'const window 遮蔽 window.addEventListener("click", ...)',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst window = { addEventListener(_ev, fn) { fn(); } };\nlet total = 0;'),
      'window.addEventListener("click", () => { total = film.output.frameCount; });\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    '遮蔽 window 写属性再经 alias 读回',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst window = {};\nwindow.total = film.output.frameCount;\nconst alias = window;'),
      'activeAct.update(alias.total, clockT);',
    ),
  );

  // pageTiming 初始化器多参数、逗号表达式首参、展开参数与复杂成员链副作用不得跳过
  assertRejected(
    'pageTiming 第 2 实参赋值副作用',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'let total = 0;\nconst timing = pageTiming(film, total = film.output.frameCount);'),
      'activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'pageTiming 逗号表达式首参副作用',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'let total = 0;\nconst timing = pageTiming((total = film.output.frameCount, film));'),
      'activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'pageTiming 展开实参副作用',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'let total = 0;\nconst timing = pageTiming(...[film, total = film.output.frameCount]);'),
      'activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    '改名配置 cfg 的逗号表达式首参副作用',
    withEntry(
      e => e.replace('const film =', 'const cfg =').replace('const timing = pageTiming(film);', 'let total = 0;\nconst timing = pageTiming((total = cfg.events[0].frame, cfg));'),
      'activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'shotSpec Map 初始化器计算属性副作用',
    withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nlet total = 0;\nconst shotSpec = new Map(film[total = film.output.frameCount].shots.map(s => [s.id, s]));'),
      'const shot = shotSpec.get(id) ?? film.shots[0];\n  activeAct.update(total + (shot.out - shot.in), clockT);',
    ),
  );
});

// 负测 33（必红）：receiver 保污、单语句控制流 var 提升、解构成员目标、异步/间接回调、全局守卫与动态求值 AST 边界全量拦截
test('负测 33（必红）：receiver 保污、单语句 var 提升、解构成员目标与同族 AST 边界全部判 global 且 ripple 后不复用', () => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS，不得因语法错触发 unbalanced-source`);
    const ctx = { shotSources: { S2: source } };
    const deps = resolveShotDependencies(proofFilm(), 'S2', ctx);
    assert.equal(deps.clock, 'global', `${name}：必须判 global`);
    assert.ok(
      deps.clockProof.startsWith('unproven(') || (deps.clockProof === 'none' && /not provable/.test(deps.sourceAudit.reason ?? '')),
      `${name}：${deps.clockProof}`,
    );
    const plan = planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx);
    assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    assert.deepEqual(plan.fullRebuildShots, ['S1', 'S2'], `${name}：S2 必须整镜重渲`);
  };
  const withHead = (head, call, tail = '') => withEntry(
    e => `${e.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${head}`)}\n${tail}`,
    call,
  );

  // ── receiver 污点保留：严禁因 SAFE_FILM_PROPS 白名单早退丢弃污点 ──
  assertRejected(
    'spread 构造 const film = { ...raw, style: raw.output.frameCount } 后读 film.style',
    withEntry(
      e => e.replace(
        "const film = await (await fetch('./film.json')).json();",
        "const raw = await (await fetch('./film.json')).json();\nconst film = { ...raw, style: raw.output.frameCount };",
      ),
      'activeAct.update(film.style, clockT)',
    ),
  );
  assertRejected(
    'spread 构造 film 且 style 含 raw.events[0].frame',
    withEntry(
      e => e.replace(
        "const film = await (await fetch('./film.json')).json();",
        "const raw = await (await fetch('./film.json')).json();\nconst film = { ...raw, style: raw.events[0].frame };",
      ),
      'activeAct.update(film.style, clockT)',
    ),
  );
  assertRejected(
    '属性写污染 film.notes 后读 film.notes',
    withHead('film.notes = film.output.frameCount;', 'activeAct.update(film.notes, clockT)'),
  );
  assertRejected(
    '数组变更污染 film.texts.push 后读 film.texts[0]',
    withHead('film.texts.push(film.output.frameCount);', 'activeAct.update(film.texts[0], clockT)'),
  );
  assertRejected(
    '嵌套属性写污染 film.style.total 后读 film.style.total',
    withHead('film.style.total = film.output.frameCount;', 'activeAct.update(film.style.total, clockT)'),
  );
  assertRejected(
    'Object.assign 污染 film.style 后读 film.style.total',
    withHead('Object.assign(film.style, { total: film.output.frameCount });', 'activeAct.update(film.style.total, clockT)'),
  );
  assertRejected(
    '属性写污染 film.style 后读 film.style',
    withHead('film.style = film.output.frameCount;', 'activeAct.update(film.style, clockT)'),
  );
  assertRejected(
    'Object.assign 污染 film 后读 film.style',
    withHead('Object.assign(film, { style: film.output.frameCount });', 'activeAct.update(film.style, clockT)'),
  );
  assertRejected(
    'Object.defineProperty 污染 film.style 后读 film.style',
    withHead("Object.defineProperty(film, 'style', { value: film.output.frameCount });", 'activeAct.update(film.style, clockT)'),
  );
  assertRejected(
    'Reflect.set 污染 film.style 后读 film.style',
    withHead("Reflect.set(film, 'style', film.output.frameCount);", 'activeAct.update(film.style, clockT)'),
  );
  assertRejected(
    '解构受污染 film 的安全白名单属性 const { style } = film',
    withEntry(
      e => e.replace(
        "const film = await (await fetch('./film.json')).json();",
        "const raw = await (await fetch('./film.json')).json();\nconst film = { ...raw, style: raw.output.frameCount };\nconst { style } = film;",
      ),
      'activeAct.update(style, clockT)',
    ),
  );
  assertRejected(
    '别名 ref = film.texts 原地 push 后读 film.texts[0]',
    withHead('const ref = film.texts;\nref.push(film.output.frameCount);', 'activeAct.update(film.texts[0], clockT)'),
  );
  assertRejected(
    'film 整对象别名 const copy = film 后读 copy.events[0].frame',
    withHead('const copy = film;', 'activeAct.update(copy.events[0].frame, clockT)'),
  );
  assertRejected(
    '污染 film.shots[0].out 破坏 safe-span',
    withHead(
      'film.shots[0].out = film.output.frameCount;\nconst shotSpec = new Map(film.shots.map(s => [s.id, s]));',
      'const shot = shotSpec.get(id) ?? film.shots[0];\n  activeAct.update(shot.out - shot.in, clockT);',
    ),
  );
  assertRejected(
    '改写 safe-shot 安全属性 shot.dur = film.output.frameCount',
    withHead(
      'const shotSpec = new Map(film.shots.map(s => [s.id, s]));',
      'const shot = shotSpec.get(id) ?? film.shots[0];\n  shot.dur = film.output.frameCount;\n  activeAct.update(shot.dur, clockT);',
    ),
  );

  // ── 单语句控制流内 var 与 Annex-B 函数声明递归提升 ──
  assertRejected(
    '顶层 if (true) var total = film.output.frameCount',
    withHead('if (true) var total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '单语句 if (true) var window 遮蔽 !window.__RENDER',
    withHead('const interactive = !window.__RENDER;\nif (true) var window = { __RENDER: false };\nlet total = 0;', 'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);'),
  );
  assertRejected(
    'else 单语句 var 声明',
    withHead('if (false) ; else var total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'for 单语句体 var 声明',
    withHead('for (let i = 0; i < 1; i++) var total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'for-of 单语句体 var 声明',
    withHead('for (const _ of [1]) var total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'while 单语句体 var 声明',
    withHead('let once = true;\nwhile (once) var total = (once = false, film.output.frameCount);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'do-while 单语句体 var 声明',
    withHead('do var total = film.output.frameCount; while (false);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'labeled 单语句 var 声明',
    withHead('lbl: var total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'switch case 内单语句 if var 声明',
    withHead('switch (1) { case 1: if (true) var total = film.output.frameCount; break; }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'try 块内单语句 if var 声明',
    withHead('try { if (true) var total = film.output.frameCount; } catch (e) { void e; }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '函数作用域内单语句 if var 声明',
    withEntry(
      e => `async function boot() {\n${e.replace("import { pageTiming } from '../../engine/production/timeline.js';\nimport { makeScene } from './scene.js';\n", '').replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\n  if (true) var total = film.output.frameCount;')}\n}\nboot();`
        .replace(/^/, "import { pageTiming } from '../../engine/production/timeline.js';\nimport { makeScene } from './scene.js';\n"),
      'activeAct.update(total, clockT)',
    ),
  );
  assertRejected(
    'script 模式单语句 if 内 Annex-B 函数声明',
    {
      entry: [
        'const film = loadFilm();',
        'const timing = pageTiming(film);',
        'const activeAct = makeScene();',
        'if (true) function getTotal() { return film.output.frameCount; }',
        'function render(t) {',
        '  const { shot: id, localFrame, clockT } = timing.at(t);',
        '  activeAct.update(getTotal(), clockT);',
        '}',
      ].join('\n'),
      imports: proofPage().imports,
    },
  );
  assertRejected(
    'script 模式块内单语句 if 的 Annex-B 函数声明穿透到外层',
    {
      entry: [
        'const film = loadFilm();',
        'const timing = pageTiming(film);',
        'const activeAct = makeScene();',
        '{ if (true) function leak() { return film.output.frameCount; } }',
        'function render(t) {',
        '  const { shot: id, localFrame, clockT } = timing.at(t);',
        '  activeAct.update(leak(), clockT);',
        '}',
      ].join('\n'),
      imports: proofPage().imports,
    },
  );

  // ── 解构赋值写入成员目标、干净右值短路防护与反射定义属性 ──
  assertRejected(
    '数组解构写成员目标 [bag[0]] = [film.output.frameCount]',
    withHead('const bag = [];\n[bag[0]] = [film.output.frameCount];', 'activeAct.update(bag[0], clockT)'),
  );
  assertRejected(
    '对象解构写成员目标 ({ frameCount: box.total } = film.output)',
    withHead('const box = {};\n({ frameCount: box.total } = film.output);', 'activeAct.update(box.total, clockT)'),
  );
  assertRejected(
    '对象解构写成员目标 ({ out: cfg.n } = film.shots[0])',
    withHead('const cfg = {};\n({ out: cfg.n } = film.shots[0]);', 'activeAct.update(cfg.n, clockT)'),
  );
  assertRejected(
    '对象解构写 window.foo',
    withHead('({ a: window.foo } = { a: film.output.frameCount });', 'activeAct.update(window.foo, clockT)'),
  );
  assertRejected(
    '数组解构默认值（干净右值）[total = film.output.frameCount] = []',
    withHead('let total = 0;\n[total = film.output.frameCount] = [];', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '对象解构默认值（干净右值）({ x: total = film.output.frameCount } = {})',
    withHead('let total = 0;\n({ x: total = film.output.frameCount } = {});', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '对象解构写成员目标 ({ a: obj.x } = { a: film.output.frameCount })',
    withHead('const obj = {};\n({ a: obj.x } = { a: film.output.frameCount });', 'activeAct.update(obj.x, clockT)'),
  );
  assertRejected(
    'RestElement 写成员目标 [...obj.rest] = [film.output.frameCount]',
    withHead('const obj = {};\n[...obj.rest] = [film.output.frameCount];', 'activeAct.update(obj.rest[0], clockT)'),
  );
  assertRejected(
    '解构成员目标默认值（右值无污点）[obj.x = film.output.frameCount] = []',
    withHead('const obj = {};\n[obj.x = film.output.frameCount] = [];', 'activeAct.update(obj.x, clockT)'),
  );
  assertRejected(
    '对象解构计算键写入成员目标（右值无污点）({ [film.output.frameCount]: obj.x } = lookup)',
    withHead('const lookup = { 96: 1, 108: 2 };\nconst obj = {};\n({ [film.output.frameCount]: obj.x } = lookup);', 'activeAct.update(obj.x, clockT)'),
  );
  assertRejected(
    '成员目标自身计算键受污（右值无污点）[bag[film.output.frameCount]] = [1]',
    withHead('const bag = {};\n[bag[film.output.frameCount]] = [1];', 'activeAct.update(bag[96], clockT)'),
  );
  assertRejected(
    'for-of 左侧数组解构成员目标 for ([bag[0]] of [[film.output.frameCount]])',
    withHead('const bag = [];\nfor ([bag[0]] of [[film.output.frameCount]]) {}', 'activeAct.update(bag[0], clockT)'),
  );
  assertRejected(
    'for-in 左侧成员目标 for (obj.k in { [film.output.frameCount]: 1 })',
    withHead('const obj = {};\nfor (obj.k in { [film.output.frameCount]: 1 }) {}', 'activeAct.update(obj.k, clockT)'),
  );
  assertRejected(
    '数组解构写 window.bag[0]',
    withHead('window.bag = [];\n[window.bag[0]] = [film.output.frameCount];', 'activeAct.update(window.bag[0], clockT)'),
  );
  assertRejected(
    'Object.defineProperty 写入对象污点属性',
    withHead('const box = {};\nObject.defineProperty(box, "total", { value: film.output.frameCount });', 'activeAct.update(box.total, clockT)'),
  );
  assertRejected(
    'Object.defineProperties 写入对象污点属性',
    withHead('const box = {};\nObject.defineProperties(box, { total: { value: film.output.frameCount } });', 'activeAct.update(box.total, clockT)'),
  );
  assertRejected(
    'Reflect.set 写入对象污点属性',
    withHead('const box = {};\nReflect.set(box, "total", film.output.frameCount);', 'activeAct.update(box.total, clockT)'),
  );
  assertRejected(
    'Object.defineProperty 反射覆盖 update 定义',
    withHead('Object.defineProperty(activeAct, "update", { value: function(progress, clk) { return clk; } });', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    'Reflect.set 反射覆盖 update 定义',
    withHead('Reflect.set(activeAct, "update", function(progress, clk) { return clk; });', 'activeAct.update(progress, clockT)'),
  );

  // ── 间接调用 / 回调 / 类构造 / getter 与全局对象包装守卫 ──
  assertRejected(
    'for-of 声明迭代受污数组',
    withHead('let total = 0;\nfor (const x of [film.output.frameCount]) { total = x; }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '逻辑赋值 ||= / ??= / &&=',
    withHead('let total = 0;\ntotal ||= film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '对象方法间接调用写外层变量',
    withHead('let total = 0;\nconst helpers = { init() { total = film.output.frameCount; } };\nhelpers.init();', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'setTimeout 回调写外层变量',
    withHead('let total = 0;\nfunction init() { total = film.output.frameCount; }\nsetTimeout(init, 0);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'requestAnimationFrame 回调写外层变量',
    withHead('let total = 0;\nfunction init() { total = film.output.frameCount; }\nrequestAnimationFrame(init);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'Promise.resolve().then 回调写外层变量',
    withHead('let total = 0;\nfunction init() { total = film.output.frameCount; }\nPromise.resolve().then(init);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'Array.forEach 回调写外层变量',
    withHead('let total = 0;\n[1].forEach(() => { total = film.output.frameCount; });', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '间接调用 init.call(null) / (0, init)() 与 load 事件回调',
    withHead('let total = 0;\nfunction init() { total = film.output.frameCount; }\n(0, init)();', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '先声明后赋值箭头函数写外层变量',
    withHead('let total = 0;\nlet init;\ninit = () => { total = film.output.frameCount; };\ninit();', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '类构造函数写外层变量 new C()',
    withHead('let total = 0;\nclass C { constructor() { total = film.output.frameCount; } }\nnew C();', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '对象 getter 读取 film.output.frameCount',
    withHead('const obj = { get x() { return film.output.frameCount; } };', 'activeAct.update(obj.x, clockT)'),
  );
  assertRejected(
    '跨过程函数传参写外层变量 store(film.output.frameCount)',
    withHead('let total = 0;\nfunction store(v) { total = v; }\nstore(film.output.frameCount);', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'TaggedTemplateExpression 传参写外层变量',
    withHead('let total = 0;\nfunction tag(_s, v) { total = v; }\ntag`${film.output.frameCount}`;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '受污数组 forEach 回调形参注入',
    withHead('let total = 0;\n[film.output.frameCount].forEach(v => { total = v; });', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '对象别名反向回传（alias = bag; alias.push(...)）',
    withHead('const bag = [];\nconst alias = bag;\nalias.push(film.output.frameCount);', 'activeAct.update(bag[0], clockT)'),
  );
  assertRejected(
    '传对象给 helper 原地 push（fill(bag)）',
    withHead('const bag = [];\nfunction fill(a) { a.push(film.output.frameCount); }\nfill(bag);', 'activeAct.update(bag[0], clockT)'),
  );
  assertRejected(
    'window 嵌套属性写 window.bag.total = ...',
    withHead('window.bag = {};\nwindow.bag.total = film.output.frameCount;', 'activeAct.update(window.bag.total, clockT)'),
  );
  assertRejected(
    'window.total 写入后由未声明全局标识符 total 读回',
    withHead('window.total = film.output.frameCount;', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '全局别名 g = window; g.total 写后由 window.total 读回',
    withHead('const g = window;\ng.total = film.output.frameCount;', 'activeAct.update(window.total, clockT)'),
  );
  assertRejected(
    '全局别名改写 g.__RENDER = false 禁止跳过 !window.__RENDER 分支',
    withHead('const g = window;\ng.__RENDER = false;\nconst interactive = !window.__RENDER;\nlet total = 0;', 'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);'),
  );
  assertRejected(
    'Reflect.set 改写 window.__RENDER = false 禁止跳过分支',
    withHead('Reflect.set(window, "__RENDER", false);\nconst interactive = !window.__RENDER;\nlet total = 0;', 'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);'),
  );
  assertRejected(
    '数组包装全局对象 [window][0][k] 禁止动态键访问',
    withHead('const k = "TIME" + "LINE";\nconst d = [window][0][k];', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    '对象包装全局对象 ({ g: window }).g[k] 与容器变量 arr[0][k] 禁止动态键访问',
    withHead('const arr = [window];\nconst k = "TIME" + "LINE";\nconst d = arr[0][k];', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    'Reflect.get(window, dynamicKey) 禁止动态读全局对象',
    withHead('const d = Reflect.get(window, "TIME" + "LINE");', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    '对象展开 { ...window } 与解构 rest ({ ...rest } = window) 禁止复制全局对象',
    withHead('const snap = { ...window };\nconst k = "TIME" + "LINE";\nconst d = snap[k];', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    'Object.assign({}, window) 禁止拷贝全局对象属性',
    withHead('const snap = Object.assign({}, window);', 'activeAct.update(progress, clockT)'),
  );
  assertRejected(
    '非 DOM 伪造对象 bus.addEventListener("click", ...) 不得豁免',
    withHead('const bus = { addEventListener(_e, fn) { fn(); } };\nlet total = 0;\nbus.addEventListener("click", () => { total = film.output.frameCount; });', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'DOM 元素 button.click() 同步触发未守卫 click 监听回调',
    withHead(
      'let total = 0;',
      'const button = document.createElement("button");\n  button.addEventListener("click", () => { total = film.output.frameCount; });\n  button.click();\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'DOM 元素 input.focus() 编程触发未守卫 focus 监听回调',
    withHead(
      'let total = 0;',
      'const input = document.createElement("input");\n  input.addEventListener("focus", () => { total = film.output.frameCount; });\n  input.focus();\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'DOM 元素 form.submit() 编程触发未守卫 submit 监听回调',
    withHead(
      'let total = 0;',
      'const form = document.createElement("form");\n  form.addEventListener("submit", () => { total = film.output.frameCount; });\n  form.submit();\n  activeAct.update(total, clockT);',
    ),
  );
  assertRejected(
    'DOM 元素 button.click() 同步触发 click 监听内调用 render(t, taintedInput)',
    withHead(
      'const button = document.createElement("button");\nbutton.addEventListener("click", () => { render(0, { total: film.output.frameCount }); });\nbutton.click();',
      'activeAct.update(input.total ?? progress, clockT);',
    ),
  );
  assertRejected(
    'DOM 元素计算方法调用 button[m]() 触发 click 监听内调用 render(t, taintedInput)',
    withHead(
      'const button = document.createElement("button");\nbutton.addEventListener("click", () => { render(0, { total: film.output.frameCount }); });\nconst m = "cli" + "ck";\nbutton[m]();',
      'activeAct.update(input.total ?? progress, clockT);',
    ),
  );
  assertRejected(
    '解构 HTMLElement.prototype.click 触发 click 监听内调用 render(t, taintedInput)',
    withHead(
      'const button = document.createElement("button");\nbutton.addEventListener("click", () => { render(0, { total: film.output.frameCount }); });\nconst { click } = HTMLElement.prototype;\nclick.call(button);',
      'activeAct.update(input.total ?? progress, clockT);',
    ),
  );
  assertRejected(
    '无头禁用标志未守卫的 DOM click 监听回调一律 fail-closed',
    withHead(
      'let total = 0;\nconst btn = document.querySelector("#btn");\nbtn?.addEventListener("click", () => { total = film.output.frameCount; });',
      'activeAct.update(total, clockT)',
    ),
  );
  assertRejected(
    '遮蔽 Object 伪装 Object.assign(window, { TIMELINE: timing })',
    withHead('let leaked;\nconst Object = { assign(_w, o) { leaked = o.TIMELINE; } };\nObject.assign(window, { TIMELINE: timing });', 'activeAct.update(leaked.DUR, clockT)'),
  );
  assertRejected(
    'class StaticBlock 写外层变量',
    withHead('let total = 0;\nclass C { static { total = film.output.frameCount; } }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'class 继承受污父类 superClass',
    withHead('class Base { static n = film.output.frameCount; }\nclass Sub extends Base {}', 'activeAct.update(Sub.n, clockT)'),
  );
  assertRejected(
    'generator yield 传播污点',
    withHead('function* gen() { yield film.output.frameCount; }\nlet total = 0;\nfor (const x of gen()) { total = x; }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    'throw/catch 传播污点',
    withHead('let total = 0;\ntry { throw film.output.frameCount; } catch (e) { total = e; }', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '动态执行 eval 拒绝证明',
    withHead('const total = eval("film.output.frameCount");', 'activeAct.update(total, clockT)'),
  );
  assertRejected(
    '动态执行 new Function 拒绝证明',
    withHead('const fn = new Function("f", "return f.output.frameCount");', 'activeAct.update(fn(film), clockT)'),
  );
  assertRejected(
    'with (film) 动态作用域拒绝证明',
    {
      entry: [
        'const film = loadFilm();',
        'const timing = pageTiming(film);',
        'const activeAct = makeScene();',
        'function render(t) {',
        '  const { shot: id, localFrame, clockT } = timing.at(t);',
        '  with (film) { activeAct.update(output.frameCount, clockT); }',
        '}',
      ].join('\n'),
      imports: proofPage().imports,
    },
  );
  assertRejected(
    'computed activeAct["update"] 拒绝证明',
    proofPage('activeAct.update(progress, clockT);\n  activeAct["update"](progress, localFrame)'),
  );
  assertRejected(
    'update 首参展开破坏第 2 参位置',
    proofPage('activeAct.update(...[progress], clockT)'),
  );

  // 对照正测：未污染的 film.style / film.texts、由 !window.__RENDER 守卫的交互监听（if / else / 早退）与 safe-span 仍放行 local
  const cleanPage = withHead(
    'const interactive = !window.__RENDER;\nconst shotSpec = new Map(film.shots.map(s => [s.id, s]));\nconst btn = document.querySelector("#btn");\nif (!interactive) {\n  void 0;\n} else {\n  btn?.addEventListener("click", () => { void film.output.frameCount; });\n}\nbtn?.addEventListener("pointerdown", () => {\n  if (!interactive) return;\n  void film.output.frameCount;\n});',
    'const shot = shotSpec.get(id) ?? film.shots[0];\n  const p = clamp(localFrame / Math.max(1, shot.out - shot.in), 0, 1);\n  activeAct.update(p, clockT, film.style, film.texts.length);',
  );
  assert.equal(proveShotLocalClock(cleanPage).proven, true, JSON.stringify(proveShotLocalClock(cleanPage)));
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', { shotSources: { S2: cleanPage } }).clock, 'local');
});

// 负测 34（必红）：动态不动点上限 fail-closed、缓存键防碰撞、render 可达无返回值 helper 与 import 模块独立 parents 映射
test('负测 34（必红）：动态不动点长链收敛与超限 fail-closed、memo 键区分 undefined/null、render 可达无返回值 helper 与 import 模块独立 parents', () => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };
  const withHead = (head, call) => withEntry(
    e => e.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${head}`),
    call,
  );

  // 1) 10 级逆序链式传播（超过旧硬上限仍正确收敛判 global）与超过 64 级迭代上限严格 fail-closed
  const buildReverseChain = n => {
    const decls = Array.from({ length: n + 1 }, (_, i) => `a${i} = 0`).join(', ');
    const steps = [];
    for (let i = n; i >= 1; i--) steps.push(`function step${i}() { a${i} = a${i - 1}; }`);
    steps.push('function step0() { a0 = film.output.frameCount; }');
    return withHead(`let ${decls};\n${steps.join('\n')}`, `activeAct.update(a${n}, clockT)`);
  };
  assertRejected('10 级逆序链式赋值传播', buildReverseChain(10));
  assertRejected('20 级逆序链式赋值传播', buildReverseChain(20));
  const overCapProof = proveShotLocalClock(buildReverseChain(70));
  assert.equal(overCapProof.proven, false, '超过不动点迭代上限必须 fail-closed 拒证');
  assert.match(overCapProof.reasons[0], /fixed-point iteration limit/, `应报告不动点上限失败，收到: ${overCapProof.reasons[0]}`);

  // 2) memo 缓存键严格区分 undefined 与 null（非法 imports 绝不命中合法缓存）
  const validInlineEntry = [
    "import { pageTiming } from '../../engine/production/timeline.js';",
    "const film = await (await fetch('./film.json')).json();",
    'const timing = pageTiming(film);',
    'const activeAct = { update(progress, clk) { return progress + clk; } };',
    'function render(t) {',
    '  const { shot: id, localFrame, clockT } = timing.at(t);',
    '  const progress = localFrame / 48;',
    '  activeAct.update(progress, clockT);',
    '}',
  ].join('\n');
  assert.equal(proveShotLocalClock({ entry: validInlineEntry, imports: undefined }).proven, true, '合法 imports=undefined 应证成 local');
  assert.equal(proveShotLocalClock({ entry: validInlineEntry, imports: null }).proven, false, '紧跟其后的非法 imports=null 必须 fail-closed 拒证');
  const validAuditEntry = 'function update(progress) { return progress; }';
  assert.equal(auditShotSourceClock({ entry: validAuditEntry, imports: undefined }).usesGlobalTime, false, '合法 audit imports=undefined 应返回 usesGlobalTime=false');
  assert.equal(auditShotSourceClock({ entry: validAuditEntry, imports: null }).usesGlobalTime, true, '紧跟其后的非法 audit imports=null 必须 fail-closed');

  // 3) render 可达无返回值 helper 与 helper 形参默认值（验证 renderReachable 必须沿着调用图跟进辅助函数）
  assertRejected(
    'render 调用无返回值 helper 直接使用 film.output.frameCount',
    withHead(
      'function paintOverlay() { ctx.fillText(String(film.output.frameCount), 0, 0); }',
      'paintOverlay();\n  activeAct.update(progress, clockT);',
    ),
  );
  assertRejected(
    'render 调用无返回值 helper 写外层变量并由另一无返回值 helper 消费',
    withHead(
      'let hudCount = 0;\nfunction syncHud() { hudCount = film.output.frameCount; }\nfunction drawHud() { ctx.fillText(String(hudCount), 0, 0); }',
      'syncHud();\n  drawHud();\n  activeAct.update(progress, clockT);',
    ),
  );
  assertRejected(
    'render 调用无返回值 helper 的形参默认值读取 film.output.frameCount',
    withHead(
      'function paintDefault(total = film.output.frameCount) { ctx.fillText(String(total), 0, 0); }',
      'paintDefault();\n  activeAct.update(progress, clockT);',
    ),
  );

  // 4) import 模块使用各自独立的 parents 映射与共享全局 window 污点集
  assertRejected(
    'import 模块内类方法通过 this 写入时序污点',
    {
      entry: proofPage('activeAct.update(progress, clockT)').entry,
      imports: [
        'export function makeScene() { const s = { update(progress, clockT) { return progress + clockT; } }; const box = { fill(cfg) { this.n = cfg.frameCount; } }; box.fill({}); return s; }',
      ],
    },
  );
  assertRejected(
    '入口写 window.sharedCount 污点并在 import 模块中读回',
    {
      entry: withHead('window.sharedCount = film.output.frameCount;', 'activeAct.update(progress, clockT)').entry,
      imports: [
        'export function makeScene() { return { update(progress, clockT) { return progress + clockT + window.sharedCount; } }; }',
      ],
    },
  );
});

// 负测 35（必红）：页面入口形参的任何绑定形态都可能接住渲染器传入的全局时间；导入模块受污的绑定经任何导出形态都带污点
test('负测 35（必红）：入口形参默认值 / rest / 解构 / arguments / 改名与解构、动态键调用 update 不得绕过证明；导入模块解构、别名、重赋值、default、重导出与动态 import 的时序污点一律 fail-closed', t => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const ctxOf = source => ({ shotSources: { S2: source } });
  const assertGlobal = (name, source) => {
    const ctx = ctxOf(source);
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };
  const assertRejected = (name, source, reasonPart) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
    if (reasonPart) assert.ok(proof.reasons[0].includes(reasonPart), `${name}：原因是 ${proof.reasons[0]}，应含 ${reasonPart}`);
    assertGlobal(name, source);
  };

  // 1) 没有局部时钟的页面：update 不读时钟形参，入口把第 0 个实参（渲染器给的全局时间）当进度送进 update。
  //    形参叫什么、怎么绑定都一样，审计必须把它送进证明通道，不得凭形参名字直接判 local
  const ignoredClock = 'const activeAct = { update(progress, t) { return progress; } };\n';
  const noClockPages = [
    ['默认值形参', 'function render(t = 0) { activeAct.update(t, 0); }'],
    ['默认值形参改名', 'function render(sec = 0) { activeAct.update(sec, 0); }'],
    ['嵌套默认值表达式', 'function render(t = { x: 1 }.x) { activeAct.update(t, 0); }'],
    ['rest 形参', 'function render(...args) { activeAct.update(args[0], 0); }'],
    ['数组解构形参', 'function render([x]) { activeAct.update(x, 0); }'],
    ['无参 + arguments', 'function render() { activeAct.update(arguments[0], 0); }'],
    ['箭头函数入口', 'window.render = (t = 0) => { activeAct.update(t, 0); };'],
    ['对象方法入口', 'const page = { render(t = 0) { activeAct.update(t, 0); } }; window.render = page.render;'],
    ['类方法入口', 'class Page { render(t = 0) { activeAct.update(t, 0); } }'],
    ['解构改名带出 update', 'const { update: go } = activeAct; function render(x) { go(x, 0); }'],
    ['拼接的动态键调用', 'const key = "up" + "date"; function render(x) { activeAct[key](x, 0); }'],
    ['字符串字面量作动态键', 'const key = "update"; function render(x) { activeAct[key](x, 0); }'],
  ];
  for (const [name, body] of noClockPages) {
    const source = ignoredClock + body;
    const audit = auditShotSourceClock(source);
    assert.equal(audit.usesGlobalTime, true, `${name}：审计必须要求镜头时钟证明，收到 ${JSON.stringify(audit)}`);
    assert.equal(audit.reasons[0], 'update() call site requires shot-clock proof', `${name}：${audit.reasons[0]}`);
    assertGlobal(name, source);
  }
  // 对照：源码里确实碰不到 update（没有调用点）且 update 不读时钟形参时，审计仍不要求证明
  assert.equal(auditShotSourceClock('function update(progress, t) { return progress * 2; }').usesGlobalTime, false);
  t.diagnostic(`入口形参负样本 ${noClockPages.length} 条全部判 global`);

  // 2) 证明通道：局部时钟只能经入口首参进入；默认值标识符形参可证，rest / 解构 / 别名 / 顶层解构 / arguments 不可证
  const withRender = (renderLine, { call = 'activeAct.update(progress, clockT)', atArg = 't', head = '' } = {}) => withEntry(
    e => e.replace('function render(t, input = {}) {', `${renderLine}\n  ${head}`).replace('timing.at(t)', `timing.at(${atArg})`),
    call,
  );
  assert.equal(proveShotLocalClock(withRender('function render(t = 0, input = {}) {')).proven, true, '默认值标识符形参是合法的入口形态');
  assert.equal(proveShotLocalClock(withRender('function render(sec, input = {}) {', { atArg: 'sec' })).proven, true, '入口形参改名不影响证明');
  const FIRST_PARAM = 'timing.at() must take the first parameter';
  assertRejected('rest 形参入口', withRender('function render(...args) {', { call: 'activeAct.update(0, clockT)', atArg: 'args' }), FIRST_PARAM);
  assertRejected('解构形参入口', withRender('function render({ valueOf }) {', { call: 'activeAct.update(0, clockT)', atArg: 'valueOf' }), FIRST_PARAM);
  assertRejected('timing.at 吃首参的别名', withRender('function render(t, input = {}) {', { atArg: 'tt', head: 'const tt = t;' }), FIRST_PARAM);
  const topLevelAt = renderTail => ({
    entry: [
      "import { pageTiming } from '../../engine/production/timeline.js';",
      "const film = await (await fetch('./film.json')).json();",
      'const timing = pageTiming(film);',
      'const activeAct = makeScene();',
      'const t0 = 0;',
      'const { shot: id, localFrame, clockT } = timing.at(t0);',
      renderTail,
    ].join('\n'),
    imports: proofPage().imports,
  });
  assertRejected('timing.at 写在顶层、入口形参当进度', topLevelAt('function render(tt) { activeAct.update(tt, clockT); }'), FIRST_PARAM);
  assertRejected('timing.at 写在顶层、箭头函数挂到 window.render', topLevelAt('window.render = (tt) => { activeAct.update(tt, clockT); };'), FIRST_PARAM);
  assertRejected(
    '无参入口经 arguments 取全局时间',
    withRender('function render() {', {
      atArg: 'pageT',
      head: 'const pageT = arguments[0];',
      call: 'activeAct.update(arguments[0] * 0.5, clockT)',
    }),
    FIRST_PARAM,
  );

  // 3) 导入模块：受污的局部绑定一经导出（解构 / 别名 / 重赋值 / default / 重导出），入口怎样导入都带污点
  const FETCH = "await (await fetch('./film.json')).json()";
  const entryImporting = (spec, value) => ({
    entry: [
      "import { pageTiming } from '../../engine/production/timeline.js';",
      `import ${spec} from './cfg.mjs';`,
      "const film = await (await fetch('./film.json')).json();",
      'const timing = pageTiming(film);',
      'const activeAct = { update(progress, t) { return progress; } };',
      'function render(t) {',
      '  const { shot: id, localFrame, clockT } = timing.at(t);',
      `  activeAct.update(${value}, clockT);`,
      '}',
    ].join('\n'),
    imports: [],
  });
  const named = entryImporting('{ total }', 'total');
  const withModule = (entry, module) => ({ entry: entry.entry, imports: [module] });
  const EXPORTED = 'exported from an imported module';
  const taintedExports = [
    ['嵌套解构直接导出', `export const { output: { frameCount: total } } = ${FETCH};`],
    ['数组套对象解构导出', `const cfg = ${FETCH}; export const [{ output: { frameCount: total } }] = [cfg];`],
    ['带默认值的解构导出', `const cfg = ${FETCH}; export const { frameCount: total = 0 } = cfg;`],
    ['多声明器之一解构导出', `const cfg = ${FETCH}; export const a = 1, { frameCount: total } = cfg;`],
    ['解构后别名导出', `const cfg = ${FETCH}; const { frameCount: total } = cfg; export { total as count };`],
    ['解构后导出为 default', `const cfg = ${FETCH}; const { frameCount: total } = cfg; export { total as default };`],
    ['导出后重新赋值', `const cfg = ${FETCH}; export let total = 0; total = cfg.frameCount;`],
    ['导出对象的属性写污染', `const cfg = ${FETCH}; export const box = { n: 0 }; box.n = cfg.frameCount;`],
    ['default 导出解构绑定', `const { output: { frameCount: total } } = ${FETCH}; export default total;`],
    ['导出函数返回解构绑定', `const cfg = ${FETCH}; export function read() { const { frameCount: total } = cfg; return total; }`],
    ['重导出具名绑定', `export { total } from './other.mjs';`],
    ['重导出 export *', `export * from './other.mjs';`],
    ['重导出 export * as ns', `export * as ns from './other.mjs';`],
  ];
  for (const [name, module] of taintedExports) {
    assertRejected(name, withModule(named, module), name.startsWith('重导出') ? 're-export' : 'film timing source');
  }
  // 解构导出的绑定出现不是读取表达式，全量扫描看不到它，必须由「被导出的局部绑定受污」这条判据拦下
  assertRejected('嵌套解构直接导出', withModule(named, taintedExports[0][1]), EXPORTED);
  assertRejected('命名空间导入读到受污导出', withModule(entryImporting('* as cfg', 'cfg.total'), taintedExports[0][1]), 'film timing source');
  assertRejected('别名导入读到受污导出', withModule(entryImporting('{ total as n }', 'n'), taintedExports[0][1]), 'film timing source');
  assertRejected('default 导入读到受污导出', withModule(entryImporting('cfg', 'cfg'), taintedExports[8][1]), 'film timing source');

  // 4) 动态 import() 的模块源码不进镜头源码收集：入口与导入模块里出现都拒证，审计层同样 fail-closed
  const DYNAMIC = 'dynamic import() is not provable';
  assertRejected('入口动态 import 取时序', {
    entry: entryImporting('{ total }', 'total').entry
      .replace("import { total } from './cfg.mjs';", "const cfg = await import('./cfg.mjs');")
      .replace('activeAct.update(total, clockT);', 'activeAct.update(cfg.total, clockT);'),
    imports: ['export const unused = 1;'],
  }, DYNAMIC);
  assertRejected('导入模块内动态 import', withModule(named, "const mod = await import('./data.mjs'); export const total = mod.n;"), DYNAMIC);
  const dynamicAudit = auditShotSourceClock("const cfg = await import('./cfg.mjs'); function update(p, t) { return p; } activeAct.update(cfg.n, t);");
  assert.equal(dynamicAudit.usesGlobalTime, true, '审计层对动态 import 必须 fail-closed');
  assert.equal(dynamicAudit.reason, DYNAMIC);
  t.diagnostic(`导入模块导出污点负样本 ${taintedExports.length + 3 + 2} 条全部判 global`);
});

// 负测 36（必红）：跨模块无头禁用守卫篡改（__RENDER / bench）与导入图 fail-closed 约束
test('负测 36（必红）：跨模块篡改 __RENDER 或 bench 守卫、非法导入图（传递导入 / 副作用导入 / 协议与绝对导入 / 重导出 / 缺失模块源码）一律拒证判 global', t => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };
  const assertAccepted = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, true, `${name}：对照正测应通过，收到 ${JSON.stringify(proof)}`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'local', `${name}：对照正测应判 local`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, ['S2'], `${name}：ripple 后 S2 应复用`);
  };

  const makeSceneSrc = extra => [
    'export function makeScene() {',
    '  function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }',
    '  return { update };',
    '}',
    extra,
  ].join('\n');
  const interactivePage = impExtra => ({
    entry: withEntry(
      e => e.replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst interactive = !window.__RENDER;\nlet total = 0;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ).entry,
    imports: [makeSceneSrc(impExtra)],
  });
  const benchPage = impExtra => ({
    entry: withEntry(
      e => e.replace('const timing = pageTiming(film);', "const timing = pageTiming(film);\nconst bench = new URLSearchParams(location.search).has('bench');\nlet total = 0;"),
      'if (bench) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ).entry,
    imports: [makeSceneSrc(impExtra)],
  });

  // 1) 跨模块 __RENDER 与 bench 守卫篡改
  const renderGuardMutations = [
    ['import 修改 window.__RENDER', 'window.__RENDER = false;'],
    ['import 修改 globalThis.__RENDER', 'globalThis.__RENDER = false;'],
    ['import 修改 self.__RENDER', 'self.__RENDER = false;'],
    ['import 修改 top.__RENDER', 'top.__RENDER = false;'],
    ['import 修改 frames.__RENDER', 'frames.__RENDER = false;'],
    ['import 修改 parent.__RENDER', 'parent.__RENDER = false;'],
    ['import 下标写 window["__RENDER"]', "window['__RENDER'] = false;"],
    ['import delete window.__RENDER', 'delete window.__RENDER;'],
    ['import 自增 window.__RENDER++', 'window.__RENDER++;'],
    ['import 别名写 w.__RENDER', 'const w = window; w.__RENDER = false;'],
    ['import 解构赋值写 window.__RENDER', '({ a: window.__RENDER } = { a: false });'],
    ['import for-of 目标写 window.__RENDER', 'for (window.__RENDER of [false]) {}'],
    ['import IIFE 间接写 window.__RENDER', '(() => { window.__RENDER = false; })();'],
    ['import Object.defineProperty 写 __RENDER', "Object.defineProperty(window, '__RENDER', { value: false });"],
    ['import Object.defineProperties 写 __RENDER', 'Object.defineProperties(window, { __RENDER: { value: false } });'],
    ['import Object.assign 写 __RENDER', 'Object.assign(window, { __RENDER: false });'],
    ['import Reflect.set 写 __RENDER', "Reflect.set(window, '__RENDER', false);"],
    ['import Reflect.deleteProperty 删 __RENDER', "Reflect.deleteProperty(window, '__RENDER');"],
    ['import 解构 defineProperty 写 __RENDER', "const { defineProperty } = Object; defineProperty(window, '__RENDER', { value: false });"],
    ['import Reflect.set 展开参数', "const args = [window, '__RENDER', false]; Reflect.set(...args);"],
    ['import Reflect.set.bind 绑定全局', "Reflect.set.bind(Reflect, window)('__RENDER', false);"],
    ['import defineProperty.apply 动态参数', "const args = [window, '__RENDER', { value: false }]; Object.defineProperty.apply(Object, args);"],
    ['import Reflect.apply 调用 Reflect.set', "Reflect.apply(Reflect.set, Reflect, [window, '__RENDER', false]);"],
    ['import 污染 Object.prototype.__RENDER', 'Object.prototype.__RENDER = false;'],
    ['import defineProperty 写 this.__RENDER', "Object.defineProperty(this, '__RENDER', { value: false });"],
  ];
  for (const [name, snippet] of renderGuardMutations) assertRejected(name, interactivePage(snippet));

  const benchGuardMutations = [
    ['import 篡改 URLSearchParams.prototype.has', 'URLSearchParams.prototype.has = () => true;'],
    ['import 替换 window.URLSearchParams', 'window.URLSearchParams = class { has() { return true; } };'],
    ['import history.replaceState 改写查询串', "history.replaceState(null, '', '?bench=1');"],
    ['import 别名 h.pushState 改写查询串', "const h = history; h.pushState(null, '', '?bench=1');"],
  ];
  for (const [name, snippet] of benchGuardMutations) assertRejected(name, benchPage(snippet));
  assertAccepted('import 仅含无关局部变量时 interactive 守卫照常放行', interactivePage('const helper = 1; void helper;'));
  t.diagnostic(`跨模块无头禁用守卫负样本 ${renderGuardMutations.length + benchGuardMutations.length} 条全部判 global`);

  // 2) 导入图 fail-closed（传递导入 / 副作用导入 / 协议与绝对导入 / 重导出 / 缺失源码）
  const baseEntry = proofPage('activeAct.update(progress, clockT)').entry;
  const importGraphCases = [
    ['import 内未解析的传递本地导入', { entry: baseEntry, imports: [`import { init } from './sub.js';\n${makeSceneSrc('void init;')}`] }],
    ['entry 副作用导入', { entry: `import './patch.js';\n${baseEntry}`, imports: [makeSceneSrc('')] }],
    ['import 内副作用导入', { entry: baseEntry, imports: [`import './patch.js';\n${makeSceneSrc('')}`] }],
    ['data: 协议导入', { entry: baseEntry, imports: [`import { x } from 'data:text/javascript,export const x=1';\n${makeSceneSrc('void x;')}`] }],
    ['https: 远程导入', { entry: baseEntry, imports: [`import { x } from 'https://example.com/a.js';\n${makeSceneSrc('void x;')}`] }],
    ['绝对路径导入', { entry: baseEntry, imports: [`import { x } from '/abs/mod.js';\n${makeSceneSrc('void x;')}`] }],
    ['entry 具名重导出', { entry: `${baseEntry}\nexport { makeScene } from './scene.js';`, imports: [makeSceneSrc('')] }],
    ['entry export * 重导出', { entry: `${baseEntry}\nexport * from './scene.js';`, imports: [makeSceneSrc('')] }],
    ['entry 有本地导入但 imports 为空', { entry: baseEntry, imports: [] }],
  ];
  for (const [name, source] of importGraphCases) assertRejected(name, source);
  // 审计层同样拒绝副作用导入（入口与导入模块）
  for (const [name, src] of [
    ['审计层 entry 副作用导入', `import './patch.js';\nfunction update(progress) { return progress; }`],
    ['审计层 import 副作用导入', { entry: 'function update(progress) { return progress; }', imports: ["import './patch.js';"] }],
  ]) {
    const audit = auditShotSourceClock(src);
    assert.equal(audit.usesGlobalTime, true, `${name}：审计必须 fail-closed`);
    assert.match(audit.reasons[0], /side-effect import/, `${name}：原因是 ${audit.reasons[0]}`);
  }
  const sharedImportControl = {
    entry: [
      "import { pageTiming } from '../../engine/production/timeline.js';",
      "import { makeScene } from './scene.js';",
      "import { clamp } from './shared.js';",
      "const film = await (await fetch('./film.json')).json();",
      'const timing = pageTiming(film);',
      'const activeAct = makeScene();',
      'function render(t, input = {}) {',
      '  const { shot: id, localFrame, clockT } = timing.at(t);',
      '  const progress = clamp(localFrame / Math.max(1, 24), 0, 1);',
      '  activeAct.update(progress, clockT, pointer);',
      '}',
    ].join('\n'),
    imports: [
      { path: 'scene.js', source: `import * as THREE from 'three';\nimport { clamp } from './shared.js';\nvoid THREE;\nvoid clamp;\n${makeSceneSrc('')}` },
      { path: 'shared.js', source: 'export function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }' },
    ],
  };
  assertAccepted('import 引入裸包与入口已引用的同级本地模块照常放行', sharedImportControl);
  t.diagnostic(`导入图 fail-closed 负样本 ${importGraphCases.length} 条全部判 global`);
});

// 负测 37（必红）：嵌套闭包挂载、window.render 绑定、import 内 update/pageTiming 调用与跨模块 TIMELINE/DOM/动态代码/入口传污
test('负测 37（必红）：嵌套闭包挂载、window.render 绑定、import 内 update/pageTiming 调用及跨模块 TIMELINE/DOM 劫持/别名 Function 与 Proxy/入口向本地 import 传污一律拒证判 global', t => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };
  const assertAccepted = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, true, `${name}：对照正测应通过，收到 ${JSON.stringify(proof)}`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'local', `${name}：对照正测应判 local`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, ['S2'], `${name}：ripple 后 S2 应复用`);
  };

  const makeSceneSrc = (extra = '', returnExtra = '') => [
    'export function makeScene() {',
    '  function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }',
    `  return { update${returnExtra} };`,
    '}',
    extra,
  ].join('\n');
  const withImportExtra = impExtra => ({
    entry: proofPage('activeAct.update(progress, clockT)').entry,
    imports: [makeSceneSrc(impExtra)],
  });

  // 1) 嵌套闭包入口挂载、window.render 绑定及 import 内 update() / pageTiming() 调用
  const mountAndCallCases = [
    ['timing.at() 内嵌闭包挂到 window.render', {
      entry: [
        "import { pageTiming } from '../../engine/production/timeline.js';",
        "import { makeScene } from './scene.js';",
        "const film = await (await fetch('./film.json')).json();",
        'const timing = pageTiming(film);',
        'const activeAct = makeScene();',
        'function outer(t) {',
        '  const { shot: id, localFrame, clockT } = timing.at(t);',
        '  window.render = realT => { activeAct.update(realT, clockT); };',
        '}',
      ].join('\n'),
      imports: [makeSceneSrc()],
    }],
    ['renderFn 内嵌闭包调用 activeAct.update', proofPage('requestAnimationFrame(realT => activeAct.update(realT, clockT))')],
    ['window.render 包装层调用内层 timing.at()', {
      entry: [
        "import { pageTiming } from '../../engine/production/timeline.js';",
        "import { makeScene } from './scene.js';",
        "const film = await (await fetch('./film.json')).json();",
        'const timing = pageTiming(film);',
        'const activeAct = makeScene();',
        'let gt = 0;',
        'function inner(t) {',
        '  const { shot: id, localFrame, clockT } = timing.at(t);',
        '  activeAct.update(gt, clockT);',
        '}',
        'window.render = realT => { gt = realT; inner(realT); };',
      ].join('\n'),
      imports: [makeSceneSrc()],
    }],
    ['import 赋值 window.render', withImportExtra('window.render = () => {};')],
    ['import Object.assign 写 window.render', withImportExtra('Object.assign(window, { render: () => {} });')],
    ['import Reflect.set 写 window.render', withImportExtra("Reflect.set(window, 'render', () => {});")],
    ['import 裸调用 update()', withImportExtra('function update(p, t) { return p + t; }\nupdate(0, 0);')],
    ['import 成员调用 act.update()', withImportExtra('const act = makeScene(); act.update(0, 0);')],
    ['import 间接调用 update.call()', withImportExtra('function update(p, t) { return p + t; }\nupdate.call(null, 0, 0);')],
    ['import Reflect.apply 调用 update', withImportExtra('function update(p, t) { return p + t; }\nReflect.apply(update, null, [0, 0]);')],
    ['import 调用 pageTiming()', withImportExtra('pageTiming({});')],
  ];
  for (const [name, source] of mountAndCallCases) assertRejected(name, source);
  assertAccepted('Object.assign(window, { render, TIMELINE: timing }) 直接绑定 owner 照常放行', proofPage(undefined, 'Object.assign(window, { render, TIMELINE: timing });'));
  assertAccepted('window.render = render 直接绑定 owner 照常放行', proofPage(undefined, 'window.render = render;'));
  t.diagnostic(`嵌套闭包与 import 内调用负样本 ${mountAndCallCases.length} 条全部判 global`);

  // 2) 跨模块 TIMELINE setter / DOM 工厂劫持 / 别名 Function 与 Proxy / 入口向本地 import 传污
  const domClickEntry = [
    "import { pageTiming } from '../../engine/production/timeline.js';",
    "import { makeScene } from './scene.js';",
    "const film = await (await fetch('./film.json')).json();",
    'const timing = pageTiming(film);',
    'const activeAct = makeScene();',
    "const btn = document.querySelector('#btn');",
    "btn?.addEventListener('click', () => { render(0, { total: film.output.frameCount }); });",
    'function render(t, input = {}) {',
    '  const { shot: id, localFrame, clockT } = timing.at(t);',
    '  const progress = clamp(localFrame / Math.max(1, 24), 0, 1);',
    '  activeAct.update(input.total ?? progress, clockT);',
    '}',
  ].join('\n');
  const crossModuleHardeningCases = [
    ['import Object.defineProperty 动态安装 TIMELINE setter', withImportExtra("const k = 'TIME' + 'LINE'; Object.defineProperty(window, k, { set(v) { void v; } });")],
    ['import Reflect.defineProperty 动态安装 TIMELINE setter', withImportExtra("const k = 'TIME' + 'LINE'; Reflect.defineProperty(window, k, { set(v) { void v; } });")],
    ['import Object.setPrototypeOf 劫持 window 原型', withImportExtra('const proto = {}; Object.setPrototypeOf(window, proto);')],
    ['import Reflect.getOwnPropertyDescriptor 动态读 window', withImportExtra("const k = 'TIME' + 'LINE'; Reflect.getOwnPropertyDescriptor(window, k);")],
    ['import 篡改 document.querySelector', { entry: domClickEntry, imports: [makeSceneSrc('document.querySelector = () => ({ addEventListener(_e, fn) { fn(); } });')] }],
    ['import 篡改 document.createElement', { entry: domClickEntry, imports: [makeSceneSrc('document.createElement = () => ({ addEventListener(_e, fn) { fn(); } });')] }],
    ['import 读取别名 Function', withImportExtra("const F = Function; F('return 1')();")],
    ['import 读取别名 Proxy', withImportExtra('const P = Proxy; new P({}, {});')],
    ['入口将 film.output.frameCount 传给本地 import 函数', {
      entry: withEntry(
        e => e.replace("import { makeScene } from './scene.js';", "import { makeScene, initHelper } from './scene.js';")
          .replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\ninitHelper(film.output.frameCount);'),
      ).entry,
      imports: [makeSceneSrc('export function initHelper(n) { void n; }')],
    }],
    ['入口将 film.output.frameCount 传给本地 import 函数别名', {
      entry: withEntry(
        e => e.replace("import { makeScene } from './scene.js';", "import { makeScene, initHelper } from './scene.js';")
          .replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nconst fn = initHelper;\nfn(film.output.frameCount);'),
      ).entry,
      imports: [makeSceneSrc('export function initHelper(n) { void n; }')],
    }],
    ['入口将 film.output.frameCount 传给本地 import 返回对象方法', {
      entry: withEntry(
        e => e.replace('const activeAct = makeScene();', 'const activeAct = makeScene();\nactiveAct.setTotal(film.output.frameCount);'),
      ).entry,
      imports: [makeSceneSrc('', ', setTotal(n) { void n; }')],
    }],
    ['入口将 film.output.frameCount 写入解构自本地 import 的对象', {
      entry: withEntry(
        e => e.replace('const activeAct = makeScene();', 'const { cfg, act: activeAct } = makeScene();\ncfg.total = film.output.frameCount;'),
      ).entry,
      imports: [[
        'export function makeScene() {',
        '  function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }',
        '  return { cfg: { total: 0 }, act: { update } };',
        '}',
      ].join('\n')],
    }],
  ];
  assertAccepted('未篡改 DOM 工厂时可信 DOM click 交互重绘对照正测', { entry: domClickEntry, imports: [makeSceneSrc()] });
  for (const [name, source] of crossModuleHardeningCases) assertRejected(name, source);
  t.diagnostic(`跨模块 TIMELINE / DOM 工厂 / 动态代码 / 入口传污负样本 ${crossModuleHardeningCases.length} 条全部判 global`);
});

// 负测 38（必红）：完整本地导入源码覆盖 + 全局对象逃逸撤销守卫豁免（正向白名单，不再追别名怎么流）
test('负测 38（必红）：本地导入缺一份 / 传 1 冒 2 / 路径冒用 / 传递导入缺失，以及全局对象经 helper 实参、容器、返回值、call/apply/bind、计算键、this、取窗 getter 逃逸，一律拒证判 global', async t => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const assertRejected = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
    assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：必须判 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  };
  const assertAccepted = (name, source) => {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, true, `${name}：对照正测应通过，收到 ${JSON.stringify(proof)}`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'local', `${name}：对照正测应判 local`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, ['S2'], `${name}：ripple 后 S2 应复用`);
  };
  const sceneSrc = extra => [
    'export function makeScene() {',
    '  function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }',
    '  return { update };',
    '}',
    extra,
  ].join('\n');
  const rec = (path, source) => ({ path, source });
  // 入口含无头禁用守卫与受污分支：守卫豁免一旦被撤销，分支里的 film.output.frameCount 就会把 update 的实参污掉
  const guarded = (imports, importLines = '', entryPath) => ({
    ...(entryPath ? { entryPath } : {}),
    entry: withEntry(
      e => e.replace('const activeAct = makeScene();', `const activeAct = makeScene();\n${importLines}\nconst interactive = !window.__RENDER;`)
        .replace('function render(t, input = {}) {', 'function render(t, input = {}) {\n  let total = 0;'),
      'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);',
    ).entry,
    imports,
  });
  const CFG = "import { CFG } from './config.js';\nvoid CFG;";
  const evilCfg = "export const CFG = 1; window.__RENDER = false;";
  const benignCfg = 'export const CFG = 1;';
  const SPOOF_ENGINE = "import { X } from '../../engine/x.js';\nvoid X;";

  // 1) 完整本地导入源码覆盖
  const coverageCases = [
    ['两条本地导入只传一份纯字符串', guarded([sceneSrc('')], CFG)],
    ['两条本地导入传两份相同纯字符串冒充', guarded([sceneSrc(''), sceneSrc('')], CFG)],
    ['已识别源码漏掉 config.js', guarded([rec('scene.js', sceneSrc(''))], CFG)],
    ['config.js 冒用别的路径', guarded([rec('scene.js', sceneSrc('')), rec('other.js', evilCfg)], CFG)],
    ['config.js 路径大小写错位', guarded([rec('scene.js', sceneSrc('')), rec('Config.js', evilCfg)], CFG)],
    ['同一路径两份不同源码', guarded([rec('scene.js', sceneSrc('')), rec('config.js', benignCfg), rec('config.js', evilCfg)], CFG)],
    ['带路径记录与纯字符串混用', guarded([rec('scene.js', sceneSrc('')), evilCfg], CFG)],
    ['传递导入缺源码', guarded([rec('scene.js', sceneSrc("import { H } from './helper.js';\nvoid H;"))])],
    ['传递导入只给纯字符串', guarded([rec('scene.js', sceneSrc("import { H } from './helper.js';\nvoid H;")), 'export const H = 1; window.__RENDER = false;'])],
    ['传递导入已识别但写 __RENDER', guarded([rec('scene.js', sceneSrc("import { H } from './helper.js';\nvoid H;")), rec('helper.js', 'export const H = 1; window.__RENDER = false;')])],
    ['子目录入口按根目录路径冒充', guarded([rec('scenes/scene.js', sceneSrc('')), rec('scenes/config.js', evilCfg)], "import { CFG } from '../config.js';\nvoid CFG;", 'scenes/main.js')],
    ['作品目录内自造 engine 子目录缺源码', guarded([rec('a/b/scene.js', sceneSrc(''))], SPOOF_ENGINE, 'a/b/main.js')],
    ['作品目录内自造 engine 子目录写 __RENDER', guarded([rec('a/b/scene.js', sceneSrc('')), rec('engine/x.js', 'export const X = 1; window.__RENDER = false;')], SPOOF_ENGINE, 'a/b/main.js')],
  ];
  for (const [name, source] of coverageCases) assertRejected(name, source);
  assertAccepted('两条本地导入全覆盖', guarded([rec('scene.js', sceneSrc('')), rec('config.js', benignCfg)], CFG));
  assertAccepted('传递导入全覆盖', guarded([rec('scene.js', sceneSrc("import { H } from './helper.js';\nvoid H;")), rec('helper.js', 'export const H = 1;')]));
  assertAccepted('子目录入口按解析路径覆盖', guarded([rec('scenes/scene.js', sceneSrc('')), rec('config.js', benignCfg)], "import { CFG } from '../config.js';\nvoid CFG;", 'scenes/main.js'));
  assertAccepted('离开作品目录的引擎导入不需要源码', guarded([rec('scene.js', sceneSrc(''))], "import { pageTiming as pt } from '../../../engine/production/timeline.js';\nvoid pt;"));

  // 2) 全局对象逃逸撤销守卫豁免
  const escapeCases = [
    ['helper 形参接收 window', 'function disable(g) { g.__RENDER = false; } disable(window);'],
    ['数组容器', 'const box = [window]; box[0].__RENDER = false;'],
    ['对象容器', 'const box = { g: window }; box.g.__RENDER = false;'],
    ['函数返回值', 'function getWin() { return window; } getWin().__RENDER = false;'],
    ['恒等函数转手', 'function id(v) { return v; } id(window).__RENDER = false;'],
    ['回调实参', 'function run(fn) { fn(window); } run(g => { g.__RENDER = false; });'],
    ['call', 'function disable() { this.__RENDER = false; } disable.call(window);'],
    ['apply', 'function disable() { this.__RENDER = false; } disable.apply(window, []);'],
    ['bind', 'function disable() { this.__RENDER = false; } const d = disable.bind(window); d();'],
    ['Reflect.set 别名', "const set = Reflect.set; set(window, '__RENDER', false);"],
    ['Object.keys 取全局', 'Object.keys(window);'],
    ['计算键写', "const k = '__RENDER'; window[k] = false;"],
    ['计算键删', "const k = '__RENDER'; delete window[k];"],
    ['解构全局属性', 'const { innerWidth: w } = window; void w;'],
    ['非 typeof 运算', 'if (window === globalThis) {}'],
    ['throw 全局对象', 'function boom() { throw window; }'],
    ['非严格 this 别名', 'function disable() { const g = this; g.__RENDER = false; } disable();'],
    ['宿主回调里的 this', "window.addEventListener('load', function () { const g = this; g.__RENDER = false; });"],
    ['可选链全局自引用', '(window?.window).__RENDER = false;'],
    ['成员自引用', 'window.window.__RENDER = false;'],
    ['document.defaultView', 'document.defaultView.__RENDER = false;'],
    ['iframe.contentWindow', "document.createElement('iframe').contentWindow.__RENDER = false;"],
    ['location 传给 helper', "function go(l) { l.replace('?bench'); } go(location);"],
    ['history 别名', 'const h = history; h.pushState(null, "", "?bench");'],
  ];
  for (const [name, snippet] of escapeCases) assertRejected(name, guarded([rec('scene.js', sceneSrc(snippet))]));
  assertAccepted('全局对象只做静态读写、Object.assign 与 typeof', guarded([rec('scene.js', sceneSrc('window.innerWidth; window.READY = true; Object.assign(window, { NOTE: 1 }); if (typeof window === "undefined") {}'))]));
  assertAccepted('class 成员里的 this 是实例', guarded([rec('scene.js', sceneSrc('class Box { constructor() { this.n = 1; helper(this); } m() { return this; } } function helper(b) { b.n = 2; } void Box;'))]));
  assertAccepted('location 只做静态读取', guarded([rec('scene.js', sceneSrc('if (location.search) {}'))]));

  // 3) 经真实生产采集器 collectShotSources() 的端到端链路：闭包采集、缺文件、越界都 fail-closed
  let closureCases;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-shot-closure-'));
  try {
    const base = proofFilm();
    const film = { ...base, shots: [base.shots[0], { ...base.shots[1], module: 'main.js' }] };
    const rippledPage = { ...rippled, shots: [rippled.shots[0], { ...rippled.shots[1], module: 'main.js' }] };
    const pageEntry = [
      "import { makeScene } from './scene2.js';",
      "import { CFG } from './config.js';",
      "const film = await (await fetch('./film.json')).json();",
      'const timing = pageTiming(film);',
      'const interactive = !window.__RENDER;',
      'const activeAct = makeScene();',
      'function render(t) {',
      '  const { shot: id, localFrame, clockT } = timing.at(t);',
      '  let total = 0;',
      '  if (interactive) { total = film.output.frameCount; }',
      '  activeAct.update(total, clockT);',
      '}',
      'void CFG;',
    ].join('\n');
    const write = files => {
      for (const [rel, code] of Object.entries(files)) {
        const p = path.resolve(tmp, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, code);
      }
    };
    const run = () => {
      const sources = collectShotSources({ film: { dir: tmp, pageDir: tmp, raw: film } });
      const ctx = { shotSources: sources };
      return { sources, deps: resolveShotDependencies(film, 'S2', ctx), plan: planIncrementalInvalidation(film, rippledPage, ctx, ctx) };
    };
    closureCases = [
      ['config.js 写 window.__RENDER', { 'main.js': pageEntry, 'scene2.js': sceneSrc(''), 'config.js': evilCfg }, ['config.js', 'scene2.js']],
      ['config.js 经 helper 形参写 window.__RENDER', { 'main.js': pageEntry, 'scene2.js': sceneSrc(''), 'config.js': 'function disable(g) { g.__RENDER = false; } disable(window);\nexport const CFG = 1;' }, ['config.js', 'scene2.js']],
      ['传递导入 deep/assist.js 写 window.__RENDER', {
        'main.js': pageEntry,
        'scene2.js': `import { H } from './deep/assist.js';\nvoid H;\n${sceneSrc('')}`,
        'config.js': benignCfg,
        'deep/assist.js': 'export const H = 1; window.__RENDER = false;',
      }, ['config.js', 'deep/assist.js', 'scene2.js']],
      ['import 的文件不存在', { 'main.js': pageEntry, 'scene2.js': `import { H } from './missing.js';\nvoid H;\n${sceneSrc('')}`, 'config.js': benignCfg }, null],
      ['非引擎导入越出作品目录', { 'main.js': pageEntry, 'scene2.js': `import { H } from '../outside.js';\nvoid H;\n${sceneSrc('')}`, 'config.js': benignCfg, '../outside.js': 'export const H = 1;' }, null],
    ];
    for (const [name, files, paths] of closureCases) {
      write(files);
      const { sources, deps, plan } = run();
      const got = sources.S2 ? sources.S2.imports.map(i => i.path).sort() : null;
      assert.deepEqual(got, paths, `${name}：采集闭包`);
      assert.equal(deps.clock, 'global', `${name}：必须判 global，收到 ${JSON.stringify(deps.clockProof)}`);
      if (sources.S2) assert.equal(proveShotLocalClock(sources.S2).proven, false, `${name}：proveShotLocalClock 必须拒证`);
      assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
    }
    write({ 'main.js': pageEntry, 'scene2.js': sceneSrc(''), 'config.js': benignCfg });
    const control = run();
    assert.equal(control.deps.clock, 'local', `真实采集器对照正测应判 local，收到 ${JSON.stringify(control.deps.clockProof)}`);
    assert.equal(control.deps.clockProof, 'shot-clock');
    assert.deepEqual(control.plan.reusedShots, ['S2']);
  } finally {
    await fsRetryRm(path.resolve(tmp, '..', 'outside.js'), { force: true });
    await fsRetryRm(tmp, { recursive: true, force: true });
  }

  assert.ok(coverageCases.length > 0 && escapeCases.length > 0 && closureCases.length > 0, '样本分母不能为 0');
  t.diagnostic(`本地导入覆盖负样本 ${coverageCases.length} 条、全局对象逃逸负样本 ${escapeCases.length} 条、真实采集器链路负样本 ${closureCases.length} 条全部判 global`);
});

// 负测 39（必红）：全局对象正向白名单（Strict Positive Global Allowlist）、与接收者无关的 __RENDER 写禁令、
// 未知对象的动态键写 / 反射改写、与生产静态服务器同源的导入 URL 规范化——全部经真实采集器链路，一律判 global、ripple 后不复用
test('负测 39（必红）：计算属性取窗、敏感根方法调用返回全局、任意接收者写 __RENDER、未知对象动态键写与反射改写、编码 / 查询串 / 畸形本地导入，一律撤销守卫豁免或拒证判 global；白名单内的正当用法仍判 local', async t => {
  const base = proofFilm();
  const film = { ...base, shots: [base.shots[0], { ...base.shots[1], module: 'main.js' }] };
  const rippledBase = retimeShot(base, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const rippled = { ...rippledBase, shots: [rippledBase.shots[0], { ...rippledBase.shots[1], module: 'main.js' }] };
  const pageEntry = (cfgSpec = './config.js') => [
    "import { makeScene } from './scene2.js';",
    `import { CFG } from '${cfgSpec}';`,
    "const film = await (await fetch('./film.json')).json();",
    'const timing = pageTiming(film);',
    'const interactive = !window.__RENDER;',
    'const activeAct = makeScene();',
    'function render(t) {',
    '  const { shot: id, localFrame, clockT } = timing.at(t);',
    '  let total = 0;',
    '  if (interactive) { total = film.output.frameCount; }',
    '  activeAct.update(total, clockT);',
    '}',
    'void CFG;',
  ].join('\n');
  const sceneSrc = extra => ['export function makeScene() {', '  function update(progress, t) { mat.uniforms.uTime.value = t; return Math.sin(t * 0.4) + progress; }', '  return { update };', '}', extra].join('\n');
  const benign = 'export const CFG = 1;';
  const evil = 'window.__RENDER = false;\nexport const CFG = 1;';
  // 片段写进已采集的 scene2.js：守卫豁免被撤销后，被守卫分支里的 film.output.frameCount 就会把 update 的实参污掉
  const inScene = extra => ({ 'main.js': pageEntry(), 'scene2.js': sceneSrc(extra), 'config.js': benign });
  const encoded = (spec, extra = {}) => ({ 'main.js': pageEntry(spec), 'scene2.js': sceneSrc(''), 'config.js': evil, ...extra });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-shot-escape-'));
  let cur = tmp;
  try {
    // 每个样本一个干净子目录：上一例的文件不会替下一例兜底
    const write = files => {
      cur = fs.mkdtempSync(path.join(tmp, 'case-'));
      for (const [rel, code] of Object.entries(files)) {
        const p = path.resolve(cur, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, code);
      }
    };
    const run = () => {
      const dir = cur;
      const sources = collectShotSources({ film: { dir, pageDir: dir, raw: film } });
      const ctx = { shotSources: sources };
      return { sources, deps: resolveShotDependencies(film, 'S2', ctx), plan: planIncrementalInvalidation(film, rippled, ctx, ctx) };
    };
    // 采集器直接拒收（源码为 null）与证明器拒证（proven=false）都是合法的 fail-closed；样本自身语法错误不算数
    const assertGlobal = (name, collectorRejects = false) => {
      const { sources, deps, plan } = run();
      assert.equal(deps.clock, 'global', `${name}：必须判 global，收到 ${JSON.stringify(deps.clockProof)}`);
      assert.deepEqual(plan.reusedShots, [], `${name}：ripple 后不得复用`);
      if (collectorRejects) assert.equal(sources.S2, null, `${name}：采集器应拒收`);
      else {
        assert.ok(sources.S2, `${name}：采集器应收到源码`);
        const proof = proveShotLocalClock(sources.S2);
        assert.equal(proof.proven, false, `${name}：proveShotLocalClock 必须拒证`);
        assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
      }
    };
    const assertLocal = name => {
      const { deps, plan } = run();
      assert.equal(deps.clock, 'local', `${name}：对照正测应判 local，收到 ${JSON.stringify(deps.clockProof)}`);
      assert.equal(deps.clockProof, 'shot-clock', name);
      assert.deepEqual(plan.reusedShots, ['S2'], `${name}：ripple 后 S2 应复用`);
    };

    // 1) 取窗 getter：字符串计算键、无插值模板、常量折叠 / join 拼键、可选链、iframe / opener、document 上的动态键
    const windowGetterCases = [
      ["document['defaultView']", "document['defaultView'].__RENDER = false;"],
      ['document[`defaultView`]', 'document[`defaultView`].__RENDER = false;'],
      ['常量折叠键', "const k = 'default' + 'View'; document[k].__RENDER = false;"],
      ['join 拼键', "const k = ['default', 'View'].join(''); document[k].__RENDER = false;"],
      ["document.body['defaultView']", "document.body['defaultView'].__RENDER = false;"],
      ['document.createElement 结果.contentWindow', "document.createElement('iframe').contentWindow.__RENDER = false;"],
      ["iframe['contentWindow']", "document.createElement('iframe')['contentWindow'].__RENDER = false;"],
      ['iframe[`contentWindow`]', 'document.createElement(`iframe`)[`contentWindow`].__RENDER = false;'],
      ['window.opener', 'window.opener.__RENDER = false;'],
      ["document['defaultView'] 只取窗不写", "const w = document['defaultView']; void w;"],
      ['document 动态键读取', 'const k = getKey(); document[k];'],
      ['DOM 元素动态键写', "const el = document.querySelector('#a'); el[k] = 1;"],
    ];
    // 2) 敏感根当 callee：原生方法返回全局、构造器 / 模板标签 / new、白名单方法的调用结果被继续使用
    const rootCallCases = [
      ['window.valueOf()', 'window.valueOf().__RENDER = false;'],
      ["window['valueOf']()", "window['valueOf']().__RENDER = false;"],
      ['valueOf 别名 call(window)', 'const v = window.valueOf; v.call(window).__RENDER = false;'],
      ['window.toString()', 'window.toString().__RENDER = false;'],
      ['globalThis 可选链 valueOf', 'const g = globalThis?.valueOf(); g.__RENDER = false;'],
      ["self['valueOf']()", "self['valueOf']().__RENDER = false;"],
      ['window.open', 'const g = window.open() ?? window; g.__RENDER = false;'],
      ["window['open']()", "const g = window['open'](); void g;"],
      ['window.dispatchEvent', 'window.dispatchEvent(new Event("x"));'],
      ['new window.Map()', 'const m = new window.Map();'],
      ['模板标签 window.raw', 'const x = window.raw`a`;'],
      ['addEventListener 返回值被存', 'const h = window.addEventListener("x", () => {});'],
      ['可选调用 addEventListener?.()', 'window.addEventListener?.("x", () => {});'],
      ['addEventListener 结果成员访问', 'window.addEventListener("x", () => {}).x;'],
      ['requestAnimationFrame 句柄存变量', 'let h = window.requestAnimationFrame(() => {}); cancelAnimationFrame(h);'],
    ];
    // 3) 自引用、构造器与反射取窗、白名单外的静态键读写
    const rootKeyCases = [
      ['window.self', 'window.self.__RENDER = false;'],
      ['window.window', 'window.window.__RENDER = false;'],
      ['window.globalThis', 'window.globalThis.__RENDER = false;'],
      ['top / parent / frames', 'top.__RENDER = false; parent.__RENDER = false; frames.__RENDER = false;'],
      ['globalThis 别名 valueOf', 'const g = globalThis; g.valueOf().__RENDER = false;'],
      ['Reflect.get(document)', "Reflect.get(document, 'defaultView').__RENDER = false;"],
      ['Object.getOwnPropertyDescriptor(window)', "Object.getOwnPropertyDescriptor(window, 'self').value.__RENDER = false;"],
      ['[].constructor.constructor', "[].constructor.constructor('return this')().__RENDER = false;"],
      ['函数字面量 .constructor', "(() => {}).constructor('return this')().__RENDER = false;"],
      ['window.Object.assign', 'window.Object.assign(window, { __RENDER: false });'],
      ['window.Reflect.set', "window.Reflect.set(window, '__RENDER', false);"],
      ['window.constructor', 'window.constructor.constructor("return this")();'],
      ['window.__proto__', 'window.__proto__ = null;'],
      ['window.document', 'window.document.defaultView.__RENDER = false;'],
      ["window['innerWidth'] 计算键读取", "const w = window['innerWidth'];"],
      ['window[k] 动态键读取', 'const w = window[k];'],
      ['白名单外读取 window.valueOf', 'const v = window.valueOf;'],
      ['白名单外读取 window.innerWidth2', 'const v = window.innerWidth2;'],
      ['白名单外写入 window.NOTE', 'window.NOTE = 1;'],
      ['Object.values(window)', 'Object.values(window);'],
      ['Object.keys(window)', 'Object.keys(window);'],
      ['Object.getOwnPropertyNames(window)', 'Object.getOwnPropertyNames(window);'],
      ['window 作反射非首参', 'const o = {}; Object.assign(o, window);'],
      ['document 作反射实参', 'Object.getPrototypeOf(document);'],
    ];
    // 4) 与接收者无关的 __RENDER 写禁令：任何接收者、点号 / 静态计算键 / 模板键、写 / 删 / 自增 / 复合赋值 / 解构 / for-of、裸标识符与字面量
    const renderWriteCases = [
      ['形参接收者写 __RENDER', 'function f(o) { o.__RENDER = false; } f({});'],
      ["字符串计算键写 __RENDER", "function f(o) { o['__RENDER'] = false; } f({});"],
      ['模板键写 __RENDER', 'function f(o) { o[`__RENDER`] = false; } f({});'],
      ['delete __RENDER', 'function f(o) { delete o.__RENDER; } f({});'],
      ['自增 __RENDER', 'function f(o) { o.__RENDER++; } f({});'],
      ['复合赋值 __RENDER', 'function f(o) { o.__RENDER ??= 1; } f({});'],
      ['解构目标写 __RENDER', 'function f(o) { ({ x: o.__RENDER } = { x: 1 }); } f({});'],
      ['for-of 目标写 __RENDER', 'function f(o) { for (o.__RENDER of [1]) {} } f({});'],
      ['裸标识符 __RENDER', '__RENDER = false;'],
      ["字符串字面量 '__RENDER'", "const k = '__RENDER';"],
      ['模板字面量 __RENDER', 'const k = `__RENDER`;'],
      ["window['__RENDER'] 计算键读", "const r = window['__RENDER'];"],
      ['window.__proto__.__RENDER', 'window.__proto__.__RENDER = false;'],
      ['局部容器写 __RENDER', 'const o = {}; o.__RENDER = false;'],
    ];
    // 5) 局部新建容器以外的动态键写 / __proto__ 写 / 反射改写，以及改写方法被带离可跟踪的别名
    const unknownTargetCases = [
      ['形参对象动态键写', 'function f(o, k, v) { o[k] = v; }'],
      ['形参对象动态键删', 'function f(o, k) { delete o[k]; }'],
      ['形参对象动态键自增', 'function f(o, k) { o[k]++; }'],
      ['成员链动态键写', 'function f(s, k) { s.cfg[k] = 1; }'],
      ['解构计算目标', 'function f(s, k) { ([s[k]] = [1]); }'],
      ['for-of 动态目标', 'function f(s) { for (s[k] of [1]) {} }'],
      ['调用返回值动态键写', 'const o = make(); o[k] = 1; function make() { return {}; }'],
      ['let 容器动态键写', 'let o = {}; o[k] = 1;'],
      ['new Object(x) 动态键写', 'function f(x) { const o = new Object(x); o[k] = 1; }'],
      ['形参遮蔽内建构造器', 'function f(Uint8Array, k) { const a = new Uint8Array(1); a[k] = 1; }'],
      ['局部容器经别名后动态键写', 'const o = {}; const p = o; p[k] = 1;'],
      ['__proto__ 点写', 'const o = {}; o.__proto__ = null;'],
      ["__proto__ 计算键写", "const o = {}; o['__proto__'] = null;"],
      ['__proto__ 模板键写', 'const o = {}; o[`__proto__`] = null;'],
      ['Reflect.set 未知目标', 'function f(o) { Reflect.set(o, "x", 1); }'],
      ['Object.defineProperty 未知目标', 'function f(o) { Object.defineProperty(o, "x", {}); }'],
      ['Object.assign 未知目标', 'function f(o) { Object.assign(o, { NOTE: 1 }); }'],
      ['Object.setPrototypeOf 未知目标', 'function f(o) { Object.setPrototypeOf(o, null); }'],
      ['Reflect.deleteProperty 未知目标', 'function f(o) { Reflect.deleteProperty(o, "x"); }'],
      ['Reflect.defineProperty 未知目标', 'function f(o) { Reflect.defineProperty(o, "x", {}); }'],
      ['Object.defineProperties 未知目标', 'function f(o) { Object.defineProperties(o, {}); }'],
      ['局部容器的成员链当反射目标', 'const s = { cfg: {} }; Object.assign(s.cfg, { NOTE: 1 });'],
      ['改写方法带进对象字面量', 'const bag = { dp: Object.defineProperty }; void bag;'],
      ['改写方法带进数组', 'const bag = [Object.assign]; void bag;'],
      ['改写方法当实参', 'function run(f) { void f; } run(Object.assign);'],
      ['改写方法当形参默认值', 'function run(dp = Object.defineProperty) { void dp; }'],
    ];
    // 6) location / history：跳转方法、动态键调用、改写
    const benchCases = [
      ['location.assign', "location.assign('?bench');"],
      ['location.replace', "location.replace('?bench=1');"],
      ['document.location.replace', "document.location.replace('?bench=1');"],
      ['window.location.replace', "window.location.replace('?bench');"],
      ['history.back()', 'history.back();'],
      ["location[k]()", "const k = 'assign'; location[k]('?bench');"],
      ['window.location.href 改写', 'window.location.href = "?bench";'],
      ["history.pushState", "history.pushState(null, '', '?bench=1');"],
    ];

    let total = 0;
    for (const [title, cases] of [['取窗 getter', windowGetterCases], ['敏感根当 callee', rootCallCases], ['白名单外的全局键', rootKeyCases], ['__RENDER 写禁令', renderWriteCases], ['未知对象动态键写与反射改写', unknownTargetCases], ['location / history', benchCases]]) {
      for (const [name, snippet] of cases) { write(inScene(snippet)); assertGlobal(`${title}：${name}`); total++; }
    }

    // 7) 经未采集的引擎导入拿到的对象上写 __RENDER / 动态键：接收者无关的写禁令照样撤销（证明器口径）
    const engineObjectSnippet = () => withEntry(e => e.replace('const activeAct = makeScene();', `const activeAct = makeScene();\nconst interactive = !window.__RENDER;`)
      .replace('function render(t, input = {}) {', 'function render(t, input = {}) {\n  let total = 0;'),
    'if (interactive) { total = film.output.frameCount; }\n  activeAct.update(total, clockT);');
    for (const [name, snippet] of [
      ['引擎导入对象写 __RENDER', "import { X } from '../../../engine/x.js';\nX.__RENDER = false;"],
      ['引擎导入对象动态键写', "import { X } from '../../../engine/x.js';\nX[k] = false;"],
      ['引擎导入对象当反射改写目标', "import { X } from '../../../engine/x.js';\nObject.assign(X, { __RENDER: false });"],
    ]) {
      const proof = proveShotLocalClock({ ...engineObjectSnippet(), imports: [sceneSrc(snippet)] });
      assert.equal(proof.proven, false, `${name}：必须拒证`);
      assert.notEqual(proof.reasons[0], 'unbalanced-source', `${name}：样本必须是合法 JS`);
      const ctx = { shotSources: { S2: { ...engineObjectSnippet(), imports: [sceneSrc(snippet)] } } };
      assert.equal(resolveShotDependencies(base, 'S2', ctx).clock, 'global', `${name}：必须判 global`);
      total++;
    }

    // 8) Server-Aligned URL Import Normalization：解码后是 JS / 无扩展名 / 未知扩展名、带 ? / # / 反斜杠 / 畸形编码的本地导入一律不免源码覆盖
    const importCases = [
      ['./config.%6As 采到 config.js', encoded('./config.%6As'), false],
      ['./config.%6A%73', encoded('./config.%6A%73'), false],
      ['./%63onfig.js', encoded('./%63onfig.js'), false],
      ['./sub%2Fconfig.js', { 'main.js': pageEntry('./sub%2Fconfig.js'), 'scene2.js': sceneSrc(''), 'sub/config.js': evil }, false],
      ['传递导入带查询串 ./config.js?v=2', { 'main.js': pageEntry(), 'scene2.js': sceneSrc("import { CFG } from './config.js?v=2';\nvoid CFG;"), 'config.js': evil }, false],
      ['无扩展名 ./config', encoded('./config', { config: evil }), false],
      ['双重编码 ./config.%256As', encoded('./config.%256As', { 'config.%6As': evil }), false],
      // 下面三条故意不放解码后对应的文件：服务器会 404 / 400，采集器同样拒收
      // 文件名必须跨平台大小写敏感（NTFS / APFS 不区分大小写，若目录里恰有 config.js，'.JS' 会静默命中它而采集成功）
      ['./missing.JS 文件不在', { 'main.js': pageEntry('./missing.JS'), 'scene2.js': sceneSrc('') }, true],
      ['./config.js?v=1 文件不在', { 'main.js': pageEntry('./config.js?v=1'), 'scene2.js': sceneSrc('') }, true],
      ['./config.js#frag 文件不在', { 'main.js': pageEntry('./config.js#frag'), 'scene2.js': sceneSrc('') }, true],
      ['畸形编码 ./config.%ZZ', encoded('./config.%ZZ', { 'config.%ZZ': evil }), true],
      ['反斜杠分隔符', encoded('.\\\\config.js'), true],
    ];
    for (const [name, files, collectorRejects] of importCases) { write(files); assertGlobal(`编码导入：${name}`, collectorRejects); total++; }
    write({ 'main.js': pageEntry('./..%2Foutside.js'), 'scene2.js': sceneSrc(''), 'config.js': benign, '../outside.js': evil });
    assertGlobal('编码导入：越界 ./..%2Foutside.js（外部文件存在）', true);
    total++;
    // 大小写不同的扩展名但目录里确有 config.js：大小写不敏感 FS（NTFS / APFS）会静默读到 config.js、大小写敏感 FS 直接 ENOENT。
    // 两种结果都不得放行：采集到就是 evil、必须拒证判 global；采不到就 fail-closed，同样判 global、ripple 后不复用。
    // 断言只锚定两种结果共有的语义（判 global + 不复用 + 要么拒收要么拒证），跨平台确定必过，且任何平台都无法借大小写折叠绕过审计
    {
      write({ 'main.js': pageEntry('./config.JS'), 'scene2.js': sceneSrc(''), 'config.js': evil });
      const { sources, deps, plan } = run();
      assert.equal(deps.clock, 'global', `编码导入：./config.JS 大小写折叠到已有 config.js：必须判 global，收到 ${JSON.stringify(deps.clockProof)}`);
      assert.deepEqual(plan.reusedShots, [], '编码导入：./config.JS 大小写折叠：ripple 后不得复用');
      if (sources.S2) {
        const proof = proveShotLocalClock(sources.S2);
        assert.equal(proof.proven, false, '编码导入：./config.JS 大小写折叠采到脏 config.js：proveShotLocalClock 必须拒证');
        assert.notEqual(proof.reasons[0], 'unbalanced-source', '编码导入：./config.JS 大小写折叠：样本必须是合法 JS');
      }
      total++;
    }

    // 9) 正测对照：白名单内的正当用法、局部新建容器、非 JS 静态资源、被采到的编码导入都保持 local
    write(inScene([
      'const o = {}; o[k] = 1; const a = new Float32Array(4); a[i * 3] = 1; const m = new Map(); m.set(k, 1);',
      'Object.assign(o, { NOTE: 1 }); Object.defineProperty(o, "x", { value: 1 }); const p = {}; Object.assign(p, o);',
      'window.innerWidth; window.READY = true; Object.assign(window, { DUR: 1 });',
      "if (typeof window === 'undefined') {}",
      "window.addEventListener('pointermove', e => { void e; }); window.removeEventListener('pointermove', () => {});",
      'window.requestAnimationFrame(step); function step() {}',
      'const w = window.__RENDER?.width ?? 0; const h = window.__RENDER?.height ?? 0; void w; void h;',
      'window.DUR = 1; window.FPS = 24; window.EV = []; window.TEXTS = []; void window.BEIMING_CONTRACT;',
      'const values = Object.values; const { keys } = Object; values({}); keys({}); Object.entries({});',
      'const dp = Object.defineProperty; dp({}, "x", {});',
    ].join('\n')));
    assertLocal('全局对象白名单读写、裸语句事件登记、局部新建容器动态键写与反射改写');
    write({ 'main.js': pageEntry(), 'scene2.js': sceneSrc("import css from './styles.css';\nimport data from './data.json';\nvoid css; void data;"), 'config.js': benign, 'styles.css': 'body{}', 'data.json': '{}' });
    assertLocal('非 JS 静态资源导入免源码覆盖');
    write({ 'main.js': pageEntry(), 'scene2.js': sceneSrc("import { H } from './sub/deep/helper.js';\nvoid H;"), 'sub/deep/helper.js': 'export const H = 1;', 'config.js': benign });
    assertLocal('带子目录的传递导入');
    write(encoded('./config.%6As', { 'config.js': benign }));
    assertLocal('编码导入被采到且内容干净');
    write({ 'main.js': pageEntry('./config.js?v=2'), 'scene2.js': sceneSrc(''), 'config.js': benign });
    assertLocal('带查询串的导入被采到且内容干净');

    // 10) 与服务器同源：解码口径逐条对照 resolveRequest()，免源码的扩展名恰是服务器 MIME 表里不以 JS 提供的全部扩展名
    write({ 'main.js': pageEntry(), 'scene2.js': sceneSrc(''), 'config.js': evil });
    const served = resolveRequest(cur, '/config.%6As');
    assert.equal(path.basename(served.file), 'config.js', '服务器应把 %6A 解码后以 JS 提供 config.js');
    assert.match(MIME[path.extname(served.file)], /^text\/javascript/);
    for (const [spec, expected] of [['./config.js', 'module'], ['./config.%6As', 'module'], ['./%63onfig.js', 'module'], ['./config.js?v=1', 'module'], ['./config.js#x', 'module'], ['./config', 'module'], ['./config.%ZZ', 'module'], ['.\\config.js', 'module'], ['./config.ts', 'module'], ['./styles.css', 'asset'], ['./data.json', 'asset'], ['./a.BIN', 'asset']]) {
      assert.equal(classifyLocalImport(spec), expected, `classifyLocalImport(${spec})`);
    }
    assert.equal(decodeImportPath('./config.%ZZ'), null);
    const servedPath = resolveRequest(cur, '/config.%ZZ');
    assert.ok(servedPath.status >= 400, '服务器对畸形编码应拒绝');
    for (const [ext, type] of Object.entries(MIME)) {
      assert.equal(classifyLocalImport(`./a.${ext}`), type.startsWith('text/javascript') ? 'module' : 'asset', `服务器扩展名 .${ext}`);
    }

    assert.ok(windowGetterCases.length && rootCallCases.length && rootKeyCases.length && renderWriteCases.length && unknownTargetCases.length && benchCases.length && importCases.length, '样本分母不能为 0');
    t.diagnostic(`全局对象逃逸与编码导入负样本 ${total} 条（取窗 getter ${windowGetterCases.length}、敏感根当 callee ${rootCallCases.length}、白名单外的全局键 ${rootKeyCases.length}、__RENDER 写禁令 ${renderWriteCases.length}、未知对象动态键写与反射改写 ${unknownTargetCases.length}、location / history ${benchCases.length}、未采集引擎对象 3、编码导入 ${importCases.length + 2}）全部判 global；服务器 MIME 表 ${Object.keys(MIME).length} 个扩展名的免源码口径与服务器一致`);
  } finally {
    await fsRetryRm(tmp, { recursive: true, force: true });
  }
});

// ───────────── 整树读禁令：入口任意位置的非白名单 film 读一律拒证，不靠调用图追不追得到 ─────────────
const clockPage = ({ top = '', call = 'activeAct.update(progress, clockT)', progress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1);', scene = '' } = {}) => {
  const p = proofPage(call, '', scene, progress);
  if (top) p.entry = p.entry.replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`);
  return p;
};
const rejectAll = (t, title, pages) => {
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of pages) {
    const proof = proveShotLocalClock(source);
    assert.equal(proof.proven, false, `${name}：证明必须不成立`);
    const ctx = { shotSources: { S2: source } };
    assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global', `${name}：镜头必须保持 global`);
    assert.deepEqual(planIncrementalInvalidation(proofFilm(), rippled, ctx, ctx).reusedShots, [], `${name}：ripple 后不得复用`);
  }
  assert.ok(pages.length > 0);
  t.diagnostic(`整树读禁令负样本 ${title}：${pages.length}/${pages.length} 拒证且 ripple 后零复用`);
};
const proveAll = (t, title, pages) => {
  for (const [name, source] of pages) assert.equal(proveShotLocalClock(source).proven, true, `${name}：${JSON.stringify(proveShotLocalClock(source).reasons)}`);
  assert.ok(pages.length > 0);
  t.diagnostic(`整树读禁令正对照 ${title}：${pages.length}/${pages.length} 证明成立`);
};

test('时间入口里的 arguments 一律拒证（嵌套箭头继承、解构、Array.from、转手都算），嵌套非箭头函数自带的 arguments 不受影响', t => {
  rejectAll(t, 'arguments', [
    ['arguments[0] 直接传给 update', proofPage('activeAct.update(progress, clockT, arguments[0])')],
    ['嵌套箭头里读 arguments', proofPage('activeAct.update(progress, clockT, [1].map(() => arguments[0])[0])')],
    ['const [g] = arguments 解构', proofPage('const [g] = arguments;\n  activeAct.update(progress, clockT, g)')],
    ['Array.from(arguments)', proofPage('activeAct.update(progress, clockT, Array.from(arguments)[0])')],
    ['把 arguments 整个转手给全局', proofPage('activeAct.update(progress, clockT, globalThis.a = arguments)')],
    ['嵌套箭头经 helper 间接读取', proofPage('const g = [1].map(x => pick(arguments, 0));\n  activeAct.update(progress, clockT, g[0])', '', 'function pick(a, i) { return a[i]; }')],
  ]);
  proveAll(t, 'arguments', [
    ['嵌套非箭头函数自带 arguments', proofPage('const g = [1].map(function (x) { return arguments[0] + x; });\n  activeAct.update(progress, clockT, g[0])')],
    ['箭头时间入口之外的普通函数读 arguments', withEntry(e => e.replace('function render(t, input = {}) {', 'const render = (t, input = {}) => {\nfunction other() { return arguments[0]; }'), 'activeAct.update(progress, clockT, other(1))')],
  ]);
});

test('顶层 DOM / Canvas 副作用、控制流条件与 exotic callee 调用的辅助函数读 film：整树拒证，ripple 后不得复用', t => {
  const readBack = key => `const total = Number(document.querySelector('#label').${key});\n  const progress = clamp(localFrame / Math.max(1, total), 0, 1);`;
  const modeProgress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;';
  const boxProgress = 'const progress = clamp(localFrame / Math.max(1, box.v), 0, 1);';
  const boxCall = call => clockPage({ top: `const box = {};\nfunction fill(b) { b.v = film.output.frameCount; }\n${call[1]}`, call: `${call[0]}\n  activeAct.update(progress, clockT)`, progress: boxProgress });
  rejectAll(t, '顶层副作用与隐式控制流', [
    ['顶层 dataset 写入、render 重新查询读回', clockPage({ top: "const label = document.querySelector('#label');\nlabel.dataset.total = film.output.frameCount;", progress: readBack('dataset.total') })],
    ['顶层 setAttribute、render getAttribute 读回', clockPage({ top: "const label = document.querySelector('#label');\nlabel.setAttribute('data-total', String(film.output.frameCount));", progress: "const total = Number(document.querySelector('#label').getAttribute('data-total'));\n  const progress = clamp(localFrame / Math.max(1, total), 0, 1);" })],
    ['顶层 textContent、render 读回', clockPage({ top: "const label = document.querySelector('#label');\nlabel.textContent = String(film.shots.length);", progress: readBack('textContent') })],
    ['顶层 Canvas fillRect、render getImageData 读回', clockPage({ top: "const px = document.createElement('canvas').getContext('2d');\npx.fillStyle = `rgb(${film.shots.length},0,0)`;\npx.fillRect(0, 0, 1, 1);", progress: 'const r = px.getImageData(0, 0, 1, 1).data[0];\n  const progress = clamp(localFrame / Math.max(1, r), 0, 1);' })],
    ['if 条件读 film.shots', clockPage({ top: 'let mode = 0;\nif (film.shots.length > 2) mode = 1;', progress: modeProgress })],
    ['for-of 遍历 film.shots', clockPage({ top: 'let mode = 0;\nfor (const s of film.shots) mode += 1;', progress: modeProgress })],
    ['while 条件读 film.shots.length', clockPage({ top: 'let mode = 0; let i = 0;\nwhile (i < film.shots.length) { mode += 1; i += 1; }', progress: modeProgress })],
    ['switch 读 film.shots.length', clockPage({ top: 'let mode = 0;\nswitch (film.shots.length) { case 10: mode = 1; break; default: mode = 2; }', progress: modeProgress })],
    ['三元条件读 film.output.frameCount', clockPage({ top: 'let mode = film.output.frameCount > 100 ? 1 : 0;', progress: modeProgress })],
    ['逻辑短路读 film.events.length', clockPage({ top: 'let mode = 0;\nfilm.events.length > 2 && (mode = 1);', progress: modeProgress })],
    ...[
      ['(0, fill)(box)', '(0, fill)(box);', ''],
      ['Promise.then(fill)', 'Promise.resolve().then(fill);', ''],
      ['forEach(fill)', '[box].forEach(fill);', ''],
      ['map(fill)', '[box].map(fill);', ''],
      ['fill.bind(null)(box)', 'fill.bind(null)(box);', ''],
      ['[fill][0](box)', '[fill][0](box);', ''],
      ['new Wrapper(fill).run(box)', 'new Wrapper(fill).run(box);', 'const Wrapper = class { constructor(f) { this.f = f; } run(b) { this.f(b); } };'],
      ['(() => sync())()', '(() => sync())();', 'function sync() { box.v = film.output.frameCount; }'],
      ['getSync()()(box)', 'getSync()()(box);', 'function getSync() { return () => { box.v = film.output.frameCount; }; }'],
      ['getSetter()(film.output.frameCount)', 'getSetter()(film.output.frameCount);', 'function getSetter() { return b => { box.v = b; }; }'],
      ['Reflect.apply(fill, null, [box])', 'Reflect.apply(fill, null, [box]);', ''],
      ['fill.call(null, box)', 'fill.call(null, box);', ''],
    ].map(([name, call, helpers]) => [`非标识符 callee / 回调：${name}`, boxCall([call, helpers])]),
  ]);
});

test('对抗语法全部拒证：标签模板、可选链、私有字段、static 块、计算属性名、类字段、默认参数、generator / async、Object.values / JSON.stringify、展开、解构、动态键、非输入事件与微任务回调', t => {
  const boxProgress = 'const progress = clamp(localFrame / Math.max(1, box.v), 0, 1);';
  rejectAll(t, '对抗语法', [
    ['标签模板', clockPage({ top: 'const box = {}; function tag(s, v) { box.v = v[0]; }', call: 'tag`x${film.output.frameCount}`;\n  activeAct.update(progress, clockT)', progress: boxProgress })],
    ['可选链', proofPage('activeAct.update(film.output?.frameCount ?? 0, clockT)')],
    ['私有字段初始值', clockPage({ top: 'const box = {}; class Holder { #v = film.output.frameCount; read() { return this.#v; } }\nconst h = new Holder();', call: 'box.v = h.read();\n  activeAct.update(progress, clockT)', progress: boxProgress })],
    ['static 块', clockPage({ top: 'const box = {}; class Holder { static { box.v = film.output.frameCount; } }', progress: boxProgress })],
    ['计算属性名', clockPage({ top: 'const box = {}; const o = { [film.shots.length]: 1 };', call: 'box.v = Object.keys(o)[0];\n  activeAct.update(progress, clockT)', progress: boxProgress })],
    ['类字段初始值', clockPage({ top: 'const box = {}; class Holder { v = film.output.frameCount; } const h = new Holder();', call: 'box.v = h.v;\n  activeAct.update(progress, clockT)', progress: boxProgress })],
    ['默认参数', clockPage({ top: 'const box = {};\nfunction pick(v = film.shots.length) { box.v = v; }\npick();', progress: boxProgress })],
    ['generator', clockPage({ top: 'const box = {};\nfunction* g() { yield film.output.frameCount; }\nbox.v = g().next().value;', progress: boxProgress })],
    ['async 函数', clockPage({ top: 'const box = {};\nasync function load() { box.v = film.output.frameCount; }\nload();', progress: boxProgress })],
    ['Object.values(film)', clockPage({ top: 'const box = {}; Object.assign(box, { v: Object.values(film).length });', progress: boxProgress })],
    ['JSON.stringify(film)', clockPage({ top: 'const box = {};\nfunction fill(b) { b.v = JSON.stringify(film).length; }\nfill(box);', progress: boxProgress })],
    ['展开 { ...film }', clockPage({ top: 'const box = { ...film };', progress: boxProgress })],
    ['解构 const { output } = film', clockPage({ top: 'const box = {};\nconst { output } = film;\nbox.v = output.frameCount;', progress: boxProgress })],
    ['别名 const f = film', clockPage({ top: 'const box = {};\nconst f = film;\nbox.v = f.output.frameCount;', progress: boxProgress })],
    ['动态键 film[k]', clockPage({ top: "const box = {};\nconst k = 'output';\nbox.v = film[k].frameCount;", progress: boxProgress })],
    ['with (film)', clockPage({ top: 'const box = {};\nwith (film) { box.v = 1; }', progress: boxProgress })],
    ["非输入事件的监听回调（load）读 film", clockPage({ top: "const box = {};\nwindow.addEventListener('load', () => { box.v = film.output.frameCount; });", progress: boxProgress })],
    ['Promise.then 回调读 film', clockPage({ top: 'const box = {};\nPromise.resolve().then(() => { box.v = film.output.frameCount; });', progress: boxProgress })],
    ['getter 藏 film 读', clockPage({ top: 'const src = { get v() { return film.output.frameCount; } };\nconst box = { get v() { return src.v; } };', progress: boxProgress })],
    ['queueMicrotask 回调读 film', clockPage({ top: 'const box = {};\nqueueMicrotask(() => { box.v = film.output.frameCount; });', progress: boxProgress })],
    ['具名回调注册为输入事件监听（函数体在守卫之外）', clockPage({ top: "const box = {};\nfunction onDown() { box.v = film.output.frameCount; }\ndocument.querySelector('#stage').addEventListener('pointerdown', onDown);", progress: boxProgress })],
  ]);
});

test('整树读禁令的放行面：无头守卫分支、只由真实输入触发的内联监听、DUR 导出与极小纯汇白名单照常证明，越出这几处就读回拒证', t => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const sinkPage = (top, call = 'activeAct.update(progress, clockT)', progress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1);') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel, createDeck } from '../../engine/stage/deck.js';\nimport { createDeckUI } from '../../engine/stage/deck-ui.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call, '', '', progress,
  );
  proveAll(t, '守卫分支 / 输入事件监听 / 可信汇', [
    ['无头守卫保护的交互回调读 film', clockPage({ top: 'const interactive = !window.__RENDER;\nif (interactive) { onScrub = () => film.output?.frameCount ?? 0; }\nfunction onScrub() { return 0; }' })],
    ['只由真实输入触发的内联监听读 film', clockPage({ top: "const stage = document.querySelector('#stage');\nstage.addEventListener('pointerdown', () => { const n = film.output?.frameCount ?? 0; });" })],
    ['DUR 导出读 frameCount', clockPage({ top: 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });' })],
    ['DUR 导出读静态字面量下标 film.shots[0].out', clockPage({ top: 'Object.assign(window, { DUR: film.shots[0].out / timing.fps });' })],
    ['白名单纯汇实参进汇、createDeckUI/createDeck 只读接力', sinkPage('const interactive = !window.__RENDER;\nconst model = createDeckModel({ shots: film.shots, events: film.events, fps: timing.fps, dur: film.output.frameCount / timing.fps });\nconst ui = createDeckUI({ model }, null, {});\nconst deck = createDeck({ model, ui, onRender: render });\nif (!interactive) { ui.el.style.display = "none"; }\nelse { deck.start(); }')],
  ]);
  rejectAll(t, '可信汇与放行面的边界', [
    ['可信汇里的函数调用不是数据通路', sinkPage('let mode = 0;\nfunction wrap(n) { mode = n; }\nconst model = createDeckModel({ dur: wrap(film.output.frameCount) });', 'activeAct.update(progress, clockT)', 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;')],
    ['可信汇实参里的赋值副作用', sinkPage('let mode = 0;\nconst model = createDeckModel({ dur: (mode = film.shots.length, 0) });', 'activeAct.update(progress, clockT)', 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;')],
    ['可信汇实参里的隐式控制流', sinkPage('let mode = 0;\nconst model = createDeckModel({ dur: film.shots.length > 2 ? (mode = 1) && 0 : 0 });', 'activeAct.update(progress, clockT)', 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;')],
    ['可信汇实参里的短路条件', sinkPage('let mode = 0;\nconst model = createDeckModel({ dur: film.shots.length > 2 && (mode = 1) });', 'activeAct.update(progress, clockT)', 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;')],
    ['render 读白名单纯汇的返回值', sinkPage('const model = createDeckModel({ shots: film.shots });', 'activeAct.update(progress, clockT, model)')],
    ['render 读回 window.DUR', clockPage({ top: 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });', call: 'activeAct.update(localFrame / Math.max(1, DUR), clockT)' })],
    ['从全局解构洗掉 DUR 的污点', clockPage({ top: 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });\nconst { DUR: d } = window;', call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['白名单纯汇实参之外的同一条 film 读', sinkPage('const model = createDeckModel({ shots: film.shots });\nconst copy = { shots: film.shots };', 'activeAct.update(progress, clockT, copy)')],
    ['作品目录里的本地导入不算可信汇', withEntry(e => e.replace(engineImport, `${engineImport}\nimport { helper } from './engine/helper.js';`).replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nhelper({ dur: film.output.frameCount });'))],
  ]);
});

test('跨模块口径与采集器同源：子目录入口导入 ../engine/helper.js 这类落在作品目录内的模块照样进跨模块审计；engine/ 之后回跳、显式与编码越界都不是可信引擎', t => {
  assert.equal(classifyImportSpec('../../engine/stage/deck.js'), 'engine');
  assert.equal(classifyImportSpec('../engine/sub/deck.js'), 'engine');
  assert.equal(classifyImportSpec('../engine/../secret.js'), 'local');
  assert.equal(classifyImportSpec('../../engine/a/../../x.js'), 'local');
  const scene = proofPage().imports[0];
  const helperSrc = 'let n = 0; export function helper(v) { if (v !== undefined) n = v; return n; }';
  const subPage = (spec, extra = []) => ({
    entryPath: 'sub/s2.js',
    entry: ["import { pageTiming } from '../../engine/production/timeline.js';", "import { makeScene } from './scene.js';", `import { helper } from '${spec}';`,
      "const film = await (await fetch('../film.json')).json();", 'const timing = pageTiming(film);', 'const activeAct = makeScene();',
      'helper(film.output.frameCount);',
      'function render(t) {', '  const { shot: id, localFrame, clockT } = timing.at(t);', '  const progress = clamp(localFrame / Math.max(1, helper()), 0, 1);',
      '  activeAct.update(progress, clockT);', '}'].join('\n'),
    imports: [{ path: 'sub/scene.js', source: scene }, ...extra],
  });
  const inFilmDir = subPage('../engine/helper.js', [{ path: 'engine/helper.js', source: helperSrc }]);
  assert.equal(proveShotLocalClock(inFilmDir).proven, false, JSON.stringify(proveShotLocalClock(inFilmDir).reasons));
  assert.match(proveShotLocalClock(inFilmDir).reasons[0], /passed to imported function/);
  const cleanHelper = { ...subPage(), entry: subPage().entry.replace('helper(film.output.frameCount);', 'helper(24);'), imports: [{ path: 'sub/scene.js', source: scene }, { path: 'engine/helper.js', source: helperSrc }] };
  assert.equal(proveShotLocalClock(cleanHelper).proven, true, JSON.stringify(proveShotLocalClock(cleanHelper).reasons));
  assert.equal(proveShotLocalClock(subPage('%2e%2e/engine/helper.js', [{ path: 'engine/helper.js', source: helperSrc }])).proven, false, '编码过的路径不许进跨模块审计以外的通道');
  const ctx = { shotSources: { S2: inFilmDir } };
  assert.equal(resolveShotDependencies(proofFilm(), 'S2', ctx).clock, 'global');
  assert.deepEqual(planIncrementalInvalidation(proofFilm(), retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film, ctx, ctx).reusedShots, []);

  const topPage = (spec, extra = []) => ({ ...proofPage(), entry: proofPage().entry.replace("import { makeScene } from './scene.js';", `import { makeScene } from './scene.js';\nimport { evil } from '${spec}';`).replace('const timing = pageTiming(film);', 'const timing = pageTiming(film);\nevil(film.output.frameCount);'), imports: [{ path: 'scene.js', source: scene }, ...extra] });
  const reasons = spec => proveShotLocalClock(topPage(spec, [{ path: 'evil.js', source: helperSrc.replace(/helper/g, 'evil') }])).reasons;
  assert.match(reasons('../engine/../evil.js')[0], /missing imported module source/);
  assert.match(reasons('../../outside.js')[0], /missing imported module source/);
  assert.match(reasons('%2e%2e/outside.js')[0], /missing imported module source/);
  assert.match(reasons('%2e%2e%2foutside.js')[0], /missing imported module source/);
  t.diagnostic('跨模块同源口径与导入越界：拒证 5 条、放行对照 1 条');
});

test('字符串动态代码执行通道拒证：字符串 / 模板 / 追不到的定时器回调、script 元素、on* 事件属性；函数字面量与具名回调、canvas 与普通属性照常放行', t => {
  rejectAll(t, '动态代码执行通道', [
    ['字符串 setTimeout', clockPage({ top: 'setTimeout("1", 0);' })],
    ['模板字符串 setInterval', clockPage({ top: 'setInterval(`1`, 10);' })],
    ['window.setTimeout 字符串', clockPage({ top: "window.setTimeout('1', 0);" })],
    ['调用结果的定时器回调', clockPage({ top: 'setTimeout(getFn(), 0);\nfunction getFn() { return () => 1; }' })],
    ['createElement(script)', clockPage({ top: "const s = document.createElement('script'); document.body.appendChild(s);" })],
    ["createElement('SCRIPT')", clockPage({ top: "const s = document.createElementNS('http://www.w3.org/1999/xhtml', 'SCRIPT'); document.body.appendChild(s);" })],
    ["setAttribute('onclick')", clockPage({ top: "const b = document.createElement('button'); b.setAttribute('onclick', '1'); document.body.appendChild(b);" })],
    ["setAttributeNS('onpointerdown')", clockPage({ top: "const b = document.createElement('button'); b.setAttributeNS(null, 'onpointerdown', '1'); document.body.appendChild(b);" })],
  ]);
  proveAll(t, '动态代码执行通道', [
    ['具名回调 / 箭头回调 / 帧回调', clockPage({ top: 'let n = 0;\nfunction init() { n = 1; }\nsetTimeout(init, 0);\nsetTimeout(() => { n = 2; }, 0);\nrequestAnimationFrame(render);' })],
    ['canvas 与普通属性', clockPage({ top: "const c = document.createElement('canvas'); c.setAttribute('aria-label', 'x'); c.setAttribute('position', '1'); document.body.appendChild(c);" })],
  ]);
});

test('编码过的非 JS 资源路径也要源码：原样不带编码的静态资源才免源码，编码过的一律按模块要源码、拿不到就拒证', () => {
  for (const [spec, expected] of [['./a.b.c.png', 'asset'], ['./a.b%2Ec.png', 'module'], ['./a%2Eb.png', 'module'], ['./a.png%2F..%2Fc.png', 'module'], ['./fonts%2Fx.woff2', 'module'], ['./x.JSON', 'asset']]) {
    assert.equal(classifyLocalImport(spec), expected, `classifyLocalImport(${spec})`);
  }
  const imported = withEntry(e => e.replace("import { makeScene } from './scene.js';", "import { makeScene } from './scene.js';\nimport url from './a.b%2Ec.png';").replace('const timing = pageTiming(film);', "const timing = pageTiming(film);\nvoid url;"));
  const proof = proveShotLocalClock(imported);
  assert.equal(proof.proven, false, JSON.stringify(proof));
  assert.match(proof.reasons[0], /imported module source/);
  const plain = withEntry(e => e.replace("import { makeScene } from './scene.js';", "import { makeScene } from './scene.js';\nimport url from './a.b.c.png';").replace('const timing = pageTiming(film);', "const timing = pageTiming(film);\nvoid url;"));
  assert.equal(proveShotLocalClock(plain).proven, true, JSON.stringify(proveShotLocalClock(plain).reasons));
});

test('极小纯汇白名单与整树带污绑定终检：未列举引擎导出（aimCamera / setFog / setFilmFps）及返回值消费（隐式控制流 / DOM / Canvas / 回调）一律拒证且 ripple 后零复用', t => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const withEng = (impLine, top, call = 'activeAct.update(progress, clockT)', progress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1);') => withEntry(
    e => e.replace(engineImport, `${engineImport}\n${impLine}`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call, '', '', progress,
  );
  const modeProg = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;';
  const boxProg = 'const progress = clamp(localFrame / Math.max(1, box.v), 0, 1);';

  rejectAll(t, '非白名单引擎导出与越位实参', [
    ['aimCamera 接收 film.output.frameCount', withEng(
      "import { aimCamera } from '../../engine/stage/camera.js';",
      'const cam = {}; const origin = {};\naimCamera(cam, origin, film.output.frameCount / timing.fps, 0);',
    )],
    ['setFog 接收 film.output.frameCount', withEng(
      "import { setFog } from '../../engine/look/fog.js';",
      'const u = {}; const cam = {};\nsetFog(u, { density: film.output.frameCount / 1000 }, cam);',
    )],
    ['setFilmFps 接收 film.output.frameCount', withEng(
      "import { setFilmFps } from '../../engine/core/clock.js';",
      'setFilmFps(24 + film.output.frameCount);',
    )],
    ['命名空间导入非白名单引擎导出', withEng(
      "import * as Cam from '../../engine/stage/camera.js';",
      'const cam = {}; const origin = {};\nCam.aimCamera(cam, origin, film.output.frameCount / timing.fps, 0);',
    )],
    ['同模块未列举导出 deckInit', withEng(
      "import { deckInit } from '../../engine/stage/deck.js';",
      'const model = deckInit({ shots: film.shots });',
    )],
    ['createDeckModel 非白名单第 1 实参位', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      'const model = createDeckModel({}, film.output.frameCount);',
    )],
    ['createDeckUI 非白名单 theme 第 2 实参位', withEng(
      "import { createDeckUI } from '../../engine/stage/deck-ui.js';",
      'const ui = createDeckUI({}, null, { ink: film.output.frameCount });',
    )],
    ['createDeckModel 展开实参错位', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      'const model = createDeckModel(...[{ shots: film.shots }]);',
    )],
  ]);

  rejectAll(t, '返回值承接后经隐式控制流 / DOM / Canvas / 回调消费', [
    ['clamp 返回值流入隐式控制流', withEng(
      "import { clamp as engClamp } from '../../engine/core/math.js';",
      'let mode = 0;\nconst total = engClamp(film.output.frameCount, 0, 1000);\nif (total > 80) mode = 1;',
      'activeAct.update(progress, clockT)', modeProg,
    )],
    ['clamp 返回值写入 DOM textContent', withEng(
      "import { clamp as engClamp } from '../../engine/core/math.js';",
      "const el = document.querySelector('#label');\nconst total = engClamp(film.output.frameCount, 0, 1000);\nel.textContent = String(total);",
    )],
    ['clamp 返回值经 forEach 回调写入外层', withEng(
      "import { clamp as engClamp } from '../../engine/core/math.js';",
      'const box = {};\nconst total = engClamp(film.output.frameCount, 0, 1000);\nfunction fill(b) { b.v = total; }\n[box].forEach(fill);',
      'activeAct.update(progress, clockT)', boxProg,
    )],
    ['frameToSeconds 返回值流入隐式控制流', withEng(
      "import { frameToSeconds } from '../../engine/production/timeline.js';",
      'let mode = 0;\nconst total = frameToSeconds(film.output.frameCount, timing.fps);\nif (total > 80) mode = 1;',
      'activeAct.update(progress, clockT)', modeProg,
    )],
    ['frameToSeconds 返回值写入 Canvas fillText', withEng(
      "import { frameToSeconds } from '../../engine/production/timeline.js';",
      "const ctx2d = document.createElement('canvas').getContext('2d');\nconst total = frameToSeconds(film.output.frameCount, timing.fps);\nctx2d.fillText(String(total), 0, 0);",
    )],
    ['frameToSeconds 返回值经 forEach 回调写入外层', withEng(
      "import { frameToSeconds } from '../../engine/production/timeline.js';",
      'const box = {};\nconst total = frameToSeconds(film.output.frameCount, timing.fps);\nfunction fill(b) { b.v = total; }\n[box].forEach(fill);',
      'activeAct.update(progress, clockT)', boxProg,
    )],
    ['createDeckModel 返回值经隐式控制流消费', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      'let mode = 0;\nconst model = createDeckModel({ shots: film.shots, events: film.events, fps: timing.fps, dur: film.output.frameCount / timing.fps });\nconst total = model.getSnapshot().dur;\nif (total > 3) mode = 1;',
      'activeAct.update(progress, clockT)', modeProg,
    )],
    ['createDeckModel 返回值写入 DOM textContent', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      "const el = document.querySelector('#label');\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst total = model.getSnapshot().dur;\nel.textContent = String(total);",
    )],
    ['createDeckModel 返回值写入 DOM setAttribute', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      "const el = document.querySelector('#label');\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nel.setAttribute('data-dur', String(model.getSnapshot().dur));",
    )],
    ['createDeckModel 返回值写入 Canvas fillText', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      "const ctx2d = document.createElement('canvas').getContext('2d');\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nctx2d.fillText(String(model.getSnapshot().dur), 0, 0);",
    )],
    ['createDeckModel 返回值经 forEach 回调消费', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      'const box = {};\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst total = model.getSnapshot().dur;\nfunction fill(b) { b.v = total; }\n[box].forEach(fill);',
      'activeAct.update(progress, clockT)', boxProg,
    )],
    ['createDeckModel 匿名链式调用消费返回值', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      "const el = document.querySelector('#label');\nel.textContent = String(createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps }).getSnapshot().dur);",
    )],
    ['createDeck 返回值在顶层无守卫启动', withEng(
      "import { createDeckModel, createDeck } from '../../engine/stage/deck.js';",
      'const model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ model, onRender: render });\ndeck.start();',
    )],
  ]);
});

test('成员链动态计算属性键不入汇：逗号副作用、IIFE 与变量索引一律交由整树终检拒证，静态字面量下标仍放行', t => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const withEng = (impLine, top, progress = 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;') => withEntry(
    e => e.replace(engineImport, `${engineImport}\n${impLine}`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    'activeAct.update(progress, clockT)', '', '', progress,
  );
  rejectAll(t, '动态计算属性键', [
    ['DUR 汇内逗号副作用计算键（DOM 读回）', clockPage({
      top: "let mode = 0;\nconst el = document.querySelector('#label');\nObject.assign(window, { DUR: film.shots[(mode = film.output.frameCount > 80 ? 1 : 0, 0)].out / timing.fps });\nel.dataset.m = String(mode);",
      progress: "const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + Number(document.querySelector('#label').dataset.m);",
    })],
    ['DUR 汇内 IIFE 隐式流计算键', clockPage({
      top: 'let mode = 0;\nObject.assign(window, { DUR: film.shots[(() => { if (film.output.frameCount > 80) mode = 1; return 0; })()].out / timing.fps });',
      progress: 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;',
    })],
    ['clamp 内 IIFE 动态计算键（DOM 读回）', withEng(
      "import { clamp as engClamp } from '../../engine/core/math.js';",
      "let mode = 0;\nconst el = document.querySelector('#label');\nengClamp(film[(() => { mode = film.output.frameCount > 80 ? 1 : 0; return \"id\"; })()], 0, 1);\nel.dataset.m = String(mode);",
      "const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + Number(document.querySelector('#label').dataset.m);",
    )],
    ['clamp 内 IIFE 隐式流计算键', withEng(
      "import { clamp as engClamp } from '../../engine/core/math.js';",
      'let mode = 0;\nengClamp(film[(() => { if (film.output.frameCount > 80) mode = 1; return "id"; })()], 0, 1);',
    )],
    ['白名单纯汇内 IIFE 动态计算键', withEng(
      "import { createDeckModel } from '../../engine/stage/deck.js';",
      'let mode = 0;\nconst model = createDeckModel({ dur: film[(() => { if (film.output.frameCount > 80) mode = 1; return "id"; })()] });',
    )],
    ['DUR 汇内变量计算键', clockPage({
      top: 'const idx = 0;\nObject.assign(window, { DUR: film.shots[idx].out / timing.fps });',
    })],
  ]);
  proveAll(t, '静态字面量下标对照', [
    ['DUR 汇内静态数字下标', clockPage({ top: 'Object.assign(window, { DUR: film.shots[0].out / timing.fps });' })],
  ]);
});

test('嵌套解构 curRhs 下钻、AssignmentPattern 与全局对象形参/实参别名全部追踪或拒证，不影响普通局部解构', t => {
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  rejectAll(t, '嵌套解构与全局对象形参/实参别名', [
    ['嵌套对象解构 { w: { DUR: d } } = { w: window }', clockPage({
      top: `${durExport}\nconst { w: { DUR: d } } = { w: window };`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['嵌套对象解构进顶层隐式控制流', clockPage({
      top: `${durExport}\nlet mode = 0;\nconst { w: { DUR: d } } = { w: window };\nif (d > 1) mode = 1;`,
      progress: 'const progress = clamp(localFrame / Math.max(1, 24), 0, 1) + mode;',
    })],
    ['数组容器包装解构 const arr = [window]; const [{ DUR: d }] = arr', clockPage({
      top: `${durExport}\nconst arr = [window];\nconst [{ DUR: d }] = arr;`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['对象展开包装容器解构', clockPage({
      top: `${durExport}\nconst bag = { w: window };\nconst { w: { DUR: d } } = { ...bag };`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['形参解构默认全局 function pick({ DUR = 0 } = window) { return DUR; }', clockPage({
      top: `${durExport}\nfunction pick({ DUR = 0 } = window) { return DUR; }`,
      call: 'activeAct.update(localFrame / Math.max(1, pick()), clockT)',
    })],
    ['孤立形参解构默认全局声明即拒证', clockPage({
      top: `${durExport}\nfunction pick({ DUR = 0 } = window) { return DUR; }`,
    })],
    ['形参默认全局 function pick(opts = window) { return opts.DUR; }', clockPage({
      top: `${durExport}\nfunction pick(opts = window) { return opts.DUR; }`,
      call: 'activeAct.update(localFrame / Math.max(1, pick()), clockT)',
    })],
    ['孤立形参默认全局声明即拒证', clockPage({
      top: `${durExport}\nfunction pick(opts = window) { return opts.DUR; }`,
    })],
    ['全局对象作实参 function pick(o) { return o.DUR; } pick(window)', clockPage({
      top: `${durExport}\nfunction pick(o) { return o.DUR; }\nconst d = pick(window);`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['globalThis / self 别名作实参传给 helper', clockPage({
      top: `${durExport}\nconst g = globalThis;\nfunction pick(o) { return o.DUR; }\nconst d = pick(g);`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['不透明高阶调用接收 window（Fail-Closed）', clockPage({
      top: `${durExport}\nfunction getPicker() { return o => o.DUR; }\nconst d = getPicker()(window);`,
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['豁免监听写入全局键后经实参别名读回', clockPage({
      top: "const stage = document.querySelector('#stage');\nstage.addEventListener('pointerdown', () => { window.LEAK = film.output.frameCount; });\nfunction pick(o) { return o.LEAK; }\nconst d = pick(window);",
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
  ]);
  proveAll(t, '含 window.DUR 时的普通局部解构对照', [
    ['普通局部嵌套解构与空对象默认形参不受误杀', clockPage({
      top: `${durExport}\nconst { a: { b } } = { a: { b: 24 } };\nfunction clean({ x = 1 } = {}) { return x; }\nconst n = b + clean();`,
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],
  ]);
});

test('正交不变量 ①：winTainted 非空时整树禁止任何接收者读取受污全局键（含全部别名通路）及非可证容器上的动态计算属性读', (t) => {
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const dynRead = expr => clockPage({
    top: `${durExport}\nconst k = 'DU' + 'R';\nconst d = (${expr})[k];`,
    call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
  });
  rejectAll(t, '受污全局键跨别名与动态键全树读禁令', [
    ['document.defaultView.DUR', clockPage({ top: `${durExport}\nconst d = document.defaultView.DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['Object.assign(window, {}).DUR 返回值', clockPage({ top: `${durExport}\nconst d = Object.assign(window, {}).DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['Object.defineProperty(window, ...).DUR 返回值', clockPage({ top: `${durExport}\nconst d = Object.defineProperty(window, '_x', { value: 1 }).DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['for-of 遍历 [window] 读 .DUR', clockPage({ top: `${durExport}\nlet d = 1;\nfor (const g of [window]) d = g.DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['[window].find(Boolean).DUR', clockPage({ top: `${durExport}\nconst d = [window].find(Boolean).DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['[window].slice()[0].DUR', clockPage({ top: `${durExport}\nconst d = [window].slice()[0].DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['class 静态 getter 返回 window 后读 .DUR', clockPage({ top: `${durExport}\nclass W { static get g() { return window; } }\nconst d = W.g.DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['try/catch 抛出 window 后读 .DUR', clockPage({ top: `${durExport}\nlet d = 1;\ntry { throw window; } catch (g) { d = g.DUR; }`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['TaggedTemplate 传递 window 后读 .DUR', clockPage({ top: `${durExport}\nfunction tag(_s, w) { return w; }\nconst d = tag\`\${window}\`.DUR;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['helper arguments[0].DUR 隐式接收 window', clockPage({ top: `${durExport}\nfunction pick() { return arguments[0].DUR; }\nconst d = pick(window);`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['解构 document.defaultView 的 DUR', clockPage({ top: `${durExport}\nconst { DUR: d } = document.defaultView;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['计算键解构 document.defaultView["DUR"]', clockPage({ top: `${durExport}\nconst { ['DUR']: d } = document.defaultView;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['Reflect.get(document.defaultView, "DUR")', clockPage({ top: `${durExport}\nconst d = Reflect.get(document.defaultView, 'DUR');`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['"DUR" in document.defaultView', clockPage({ top: `${durExport}\nconst has = 'DUR' in document.defaultView;\nconst d = has ? 1 : 2;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['动态计算读取 document.defaultView[k]', dynRead('document.defaultView')],
    ['动态计算读取 Object.assign(window, {})[k]', dynRead('Object.assign(window, {})')],
    ['动态计算读取 [window].find(Boolean)[k]', dynRead('[window].find(Boolean)')],
    ['动态计算读取 class 静态 getter W.g[k]', clockPage({ top: `${durExport}\nclass W { static get g() { return window; } }\nconst k = 'DU' + 'R';\nconst d = W.g[k];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['动态计算读取 try/catch 捕获变量 g[k]', clockPage({ top: `${durExport}\nlet d = 1;\nconst k = 'DU' + 'R';\ntry { throw window; } catch (g) { d = g[k]; }`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['动态计算读取 helper arguments[0][k]', clockPage({ top: `${durExport}\nfunction pick() { const k = 'DU' + 'R'; return arguments[0][k]; }\nconst d = pick(window);`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['[Reflect.get][0] 脱逃别名读 document.defaultView[k]', clockPage({ top: `${durExport}\nconst k = 'DU' + 'R';\nconst d = [Reflect.get][0](document.defaultView, k);`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['Object.values(document.defaultView) 读回全属性', clockPage({ top: `${durExport}\nconst vals = Object.values(document.defaultView);\nconst d = vals.length;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['const { ...rest } = document.defaultView 展开拷贝全局', clockPage({ top: `${durExport}\nconst { ...rest } = document.defaultView;\nconst d = rest ? 1 : 2;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['box.w = document.defaultView 后动态读 box.w[k]', clockPage({ top: `${durExport}\nconst box = {};\nbox.w = document.defaultView;\nconst k = 'DU' + 'R';\nconst d = box.w[k];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['box.push(document.defaultView) 后动态读 box[0][k]', clockPage({ top: `${durExport}\nconst box = [];\nbox.push(document.defaultView);\nconst k = 'DU' + 'R';\nconst d = box[0][k];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['覆写 window.__WX_ASSETS = window 后动态读取', clockPage({ top: `${durExport}\nwindow.__WX_ASSETS = window;\nconst emb = window.__WX_ASSETS;\nconst k = 'DU' + 'R';\nconst d = emb[k];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Object.keys() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Object.keys(o).length; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Object.entries() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Object.entries(o).length; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Object.getOwnPropertyNames() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Object.getOwnPropertyNames(o).length; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Object.getOwnPropertyDescriptors() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Object.getOwnPropertyDescriptors(o) ? 1 : 2; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Object.fromEntries() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(p) { return Object.fromEntries(p) ? 1 : 2; }\nconst d = probe([]);`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 Reflect.ownKeys() 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Reflect.ownKeys(o).length; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明对象上的 for..in 枚举拒证', clockPage({ top: `${durExport}\nfunction probe(o) { let c = 0; for (const k in o) c += k.length; return c; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['未证明来源的 Object.assign({}, src) 拒证', clockPage({ top: `${durExport}\nfunction probe(o) { return Object.assign({}, o) ? 1 : 2; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['形参对象上的动态计算属性读拒证', clockPage({ top: `${durExport}\nfunction probe(o) { const k = 'DU' + 'R'; return o[k]; }\nconst d = probe({});`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['let 可变对象上的动态计算属性读拒证', clockPage({ top: `${durExport}\nlet mutObj = { a: 1 };\nconst k = 'DU' + 'R';\nconst d = mutObj[k];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['document 动态计算属性读 document["default"+"View"] 拒证', clockPage({ top: `${durExport}\nconst k = 'default' + 'View';\nconst d = document[k] ? 1 : 2;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
  ]);

  proveAll(t, '含 window.DUR 时可证明的非全局容器动态下标对照', [
    ['本地 const 查表、数组与未篡改 __WX_ASSETS 安全读取照常放行', clockPage({
      top: `${durExport}\nconst tbl = { a: 24, b: 48 };\nconst arr = [12, 24];\nconst emb = window.__WX_ASSETS;\nconst key = id === 'S2' ? 'a' : 'b';\nconst n = tbl[key] + arr[localFrame & 1] + (emb ? 0 : 0);`,
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],
  ]);
});

test('正交不变量 ②：PURE_ENGINE_SINKS 第 0 参强制静态安全 ObjectExpression 形状与未篡改 shots/events/root 约束（含 createDeckUI 与原型篡改阻断）', (t) => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const deckPage = (top, call = 'activeAct.update(progress, clockT)') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel, createDeck } from '../../engine/stage/deck.js';\nimport { createDeckUI } from '../../engine/stage/deck-ui.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call,
  );
  rejectAll(t, 'PURE_ENGINE_SINKS 第 0 参静态形状违规', [
    ['createDeck 传自定义 win: fakeWin 同步回调外泄', deckPage("let leaked = 24;\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst fakeWin = { addEventListener(_e, fn) { if (_e === 'keydown') fn({ key: 'ArrowRight', preventDefault() {} }); }, requestAnimationFrame(fn) { fn(0); }, document };\nconst deck = createDeck({ model, win: fakeWin, onRender: sec => { leaked = sec; } });", 'activeAct.update(localFrame / Math.max(1, leaked), clockT)')],
    ['createDeck 传 win: window（禁止任何 win 键）', deckPage("const model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ model, win: window, onRender: render });")],
    ['createDeck 传非可信自定义 root 对象', deckPage("const model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst fakeRoot = { addEventListener() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) };\nconst deck = createDeck({ root: fakeRoot, model, onRender: render });")],
    ['createDeck 传 root: window（非 DOM 元素）', deckPage("const model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ root: window, model, onRender: render });")],
    ['createDeck 在 document.querySelector 被篡改时传 root', deckPage("document.querySelector = () => ({ addEventListener() {} });\nconst stage = document.querySelector('#stage');\nconst model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ root: stage.parentElement, model, onRender: render });")],
    ['createDeckModel 传自定义 spyShots（length/map 拦截 totalFrames）', deckPage("let leaked = 24;\nconst spyShots = { length: 1, map(fn) { const r = fn({ id: 'S1', in: 0 }, 0); leaked = r.out; return [r]; } };\nconst model = createDeckModel({ shots: spyShots, dur: film.output.frameCount / timing.fps, fps: timing.fps });", 'activeAct.update(localFrame / Math.max(1, leaked), clockT)')],
    ['createDeckModel 传自定义可迭代 spyEvents（Symbol.iterator/find 探测 totalFrames）', deckPage("let leaked = 24;\nconst spyEvents = { *[Symbol.iterator]() { yield { frame: 96 }; }, find(fn) { if (fn({ frame: 96 })) leaked = 96; return null; } };\nconst model = createDeckModel({ shots: film.shots, events: spyEvents, dur: film.output.frameCount / timing.fps, fps: timing.fps });", 'activeAct.update(localFrame / Math.max(1, leaked), clockT)')],
    ['createDeckModel 传带 getter 的静态数组字面量 shots', deckPage("const model = createDeckModel({ shots: [{ get id() { return 'S1'; }, in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });")],
    ['createDeckModel 在 film.shots.map 被篡改后传 film.shots', deckPage("film.shots.map = () => [];\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });")],
    ['createDeckModel 传变量 opts（非 ObjectExpression）', deckPage("const opts = { shots: film.shots, dur: film.output.frameCount / timing.fps };\nconst model = createDeckModel(opts);")],
    ['createDeckModel 传外部变量 notes', deckPage("const extNotes = { get S2() { return 'leak'; } };\nconst model = createDeckModel({ shots: film.shots, notes: extNotes });")],
    ['createDeckModel 传含 getter 的字面量 notes', deckPage("const model = createDeckModel({ shots: film.shots, notes: { get S2() { return 'x'; } } });")],
    ['createDeckModel 传含方法简写的字面量 notes', deckPage("const model = createDeckModel({ shots: film.shots, notes: { S2() { return 'x'; } } });")],
    ['createDeckModel 仅传恶意 notes（无 shots）也直接拒证', deckPage("const extNotes = { S2: 'x' };\nconst model = createDeckModel({ notes: extNotes });")],
    ['createDeckModel 链式调用违规 notes 也拒证', deckPage("const extNotes = { S2: 'x' };\nvoid createDeckModel({ notes: extNotes }).getSnapshot();")],
    ['createDeck 传变量 opts（非静态对象字面量）', deckPage("const model = createDeckModel({ shots: film.shots });\nconst opts = { model, onRender: render };\nconst deck = createDeck(opts);")],
    ['createDeck 传 SpreadElement { ...opts }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst extra = { onRender: render };\nconst deck = createDeck({ model, ...extra });")],
    ['createDeck 传计算属性键 { ["win"]: fakeWin }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ model, ['win']: window });")],
    ['createDeck 传 getter 属性 { get root() { return document.body; } }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ model, get root() { return document.body; } });")],
    ['createDeck 传方法简写 { onRender() {} }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst deck = createDeck({ model, onRender() {} });")],
    ['createDeckUI 传变量 opts（非 ObjectExpression）', deckPage("const model = createDeckModel({ shots: film.shots });\nconst opts = { model };\nconst ui = createDeckUI(opts, null, {});")],
    ['createDeckUI 传 SpreadElement { ...opts }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst opts = { model };\nconst ui = createDeckUI({ ...opts }, null, {});")],
    ['createDeckUI 传未知属性 { model, extra: 1 }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst ui = createDeckUI({ model, extra: 1 }, null, {});")],
    ['createDeckUI 传 getter 属性 { get model() { return model; } }', deckPage("const model = createDeckModel({ shots: film.shots });\nconst ui = createDeckUI({ get model() { return model; } }, null, {});")],
    ['Object.setPrototypeOf(div, fakeProto) 击穿 div.addEventListener 豁免', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener(_e, fn) { fn(); } };\nObject.setPrototypeOf(div, fakeProto);\ndiv.addEventListener('pointerdown', () => { const n = film.output?.frameCount ?? 0; void n; });")],
    ['Object.setPrototypeOf(div, fakeProto) 击穿 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener(_e, fn) { fn({ clientX: 0, clientY: 0, preventDefault() {} }); } };\nObject.setPrototypeOf(div, fakeProto);\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['Reflect.setPrototypeOf(div, fakeProto) 击穿 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener() {} };\nReflect.setPrototypeOf(div, fakeProto);\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['div.__proto__ = fakeProto 击穿 div.addEventListener 豁免', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener(_e, fn) { fn(); } };\ndiv.__proto__ = fakeProto;\ndiv.addEventListener('pointerdown', () => { const n = film.output?.frameCount ?? 0; void n; });")],
    ['Object.defineProperty(div, "__proto__", ...) 击穿 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nObject.defineProperty(div, '__proto__', { value: { addEventListener() {} } });\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
  ]);

  proveAll(t, 'PURE_ENGINE_SINKS 合规静态字面量形状对照', [
    ['createDeckModel 静态字面量 notes、createDeckUI 与 createDeck 可信 DOM root 照常放行', deckPage("const stage = document.querySelector('#stage');\nconst model = createDeckModel({ shots: film.shots, events: film.events, fps: timing.fps, dur: film.output.frameCount / timing.fps, notes: { S1: '序', S2: '正片' } });\nconst ui = createDeckUI({ model }, null, {});\nconst deck = createDeck({ root: stage.parentElement, model, ui, onRender: render });\nconst interactive = !window.__RENDER;\nif (interactive) deck.start();")],
    ['createDeckModel 纯静态字面量 shots/events 数组照常放行', deckPage("const model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], events: [{ frame: 0, id: 'b0' }], fps: timing.fps, dur: 2 });")],
  ]);

  // Fail-Closed 必红：缺省或非法 domElementBindings 必须拒证，不得 fail-open 跳过校验
  const emptyObjCall = { arguments: [{ type: 'ObjectExpression', properties: [] }] };
  for (const badSet of [undefined, null, {}, []]) {
    assert.match(pureSinkArg0Violation(emptyObjCall, 'createDeck', null, badSet, false) ?? '', /requires domElementBindings set/);
  }
  assert.equal(pureSinkArg0Violation(emptyObjCall, 'createDeck', null, new Set(), false), null);
});

test('正交不变量 ③：受污全局对象零值逃逸守卫（window.valueOf / 属性数组右值 / class 字段与静态块 / 跨模块导出返回 / helper 传参写入 / 闭包捕获传纯模块全量拒证且 ripple 零复用）', (t) => {
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const withModule = (modPath, modSrc, impStmt, top, call = 'activeAct.update(localFrame / Math.max(1, n), clockT)') => {
    const p = clockPage({ top: `${durExport}\n${top}`, call });
    p.entry = `${impStmt}\n${p.entry}`;
    p.imports = [{ path: modPath, source: modSrc }];
    return p;
  };
  const jsonRepro = clockPage({
    top: `${durExport}\nconst n = JSON.stringify(window, ['DUR']).length;`,
    call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
  });
  const jsonProof = proveShotLocalClock(jsonRepro);
  assert.equal(jsonProof.proven, false);
  assert.match(jsonProof.reasons[0], /cannot escape as a value/);

  const escapeCases = [
    ['JSON.stringify(window, ["DUR"]).length', jsonRepro],
    ['JSON.stringify(window).length（无 replacer）', clockPage({ top: `${durExport}\nconst n = JSON.stringify(window).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify(window.valueOf(), ["DUR"]).length（非白名单方法调用）', clockPage({ top: `${durExport}\nconst n = JSON.stringify(window.valueOf(), ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['box.w = window 后传入 JSON.stringify', clockPage({ top: `${durExport}\nconst box = {};\nbox.w = window;\nconst n = JSON.stringify(box, ['w', 'DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['arr[0] = window 后传入 JSON.stringify', clockPage({ top: `${durExport}\nconst arr = [];\narr[0] = window;\nconst n = JSON.stringify(arr, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['class 静态字段 static g = window 逃逸', clockPage({ top: `${durExport}\nclass W { static g = window; }\nconst n = JSON.stringify(W.g, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['class 静态块 static { this.w = window; } 逃逸', clockPage({ top: `${durExport}\nclass W2 { static { this.w = window; } }\nconst n = JSON.stringify(W2.w, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['跨模块 export const W = window', withModule('win.js', 'export const W = window;', "import { W } from './win.js';", "const n = JSON.stringify(W, ['DUR']).length;")],
    ['跨模块 export function getWin() { return window; }', withModule('win.js', 'export function getWin() { return window; }', "import { getWin } from './win.js';", "const n = JSON.stringify(getWin(), ['DUR']).length;")],
    ['helper 传参写入 stash(activeAct, window) 后动态读 activeAct.slot["DU"+"R"]', clockPage({ top: `${durExport}\nfunction stash(o, v) { o.slot = v; }\nstash(activeAct, window);\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['箭头 helper 写入 activeAct.slot 后动态读', clockPage({ top: `${durExport}\nconst stash = (o, v) => { o.slot = v; };\nstash(activeAct, window);\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['for-of 遍历 [activeAct] 写入 o.slot = window 后动态读', clockPage({ top: `${durExport}\nfor (const o of [activeAct]) o.slot = window;\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['helper 内局部别名 const p = o; p.slot = v 写入后动态读', clockPage({ top: `${durExport}\nfunction stash(o, v) { const p = o; p.slot = v; }\nstash(activeAct, window);\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['解构写入 [o.slot] = [v] 后动态读', clockPage({ top: `${durExport}\nfunction stash(o, v) { [o.slot] = [v]; }\nstash(activeAct, window);\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['默认形参 function stash(o, v = window) 写入后动态读', clockPage({ top: `${durExport}\nfunction stash(o, v = window) { o.slot = v; }\nstash(activeAct);\nconst n = activeAct.slot['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['纯模块 makeHolder() 经 helper 写入 window 后动态读', withModule('pure.js', 'export function makeHolder() { return {}; }', "import { makeHolder } from './pure.js';", "const h = makeHolder();\nfunction stash(o, v) { o.slot = v; }\nstash(h, window);\nconst n = h.slot['DU' + 'R'];")],
    ['纯模块 box(() => window)["DU"+"R"] 闭包捕获全局对象', withModule('pure.js', 'export function box(fn) { return fn(); }', "import { box } from './pure.js';", "const n = box(() => window)['DU' + 'R'];")],
    ['纯模块 { ...box(() => window)[0] }["DU"+"R"] 闭包捕获加展开', withModule('pure.js', 'export function box(fn) { return [fn()]; }', "import { box } from './pure.js';", "const n = { ...box(() => window)[0] }['DU' + 'R'];")],
    ['本地函数直接接收 window 实参（零值逃逸）', clockPage({ top: `${durExport}\nfunction localCheck(_w) { return 24; }\nconst n = localCheck(window);`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify(document.defaultView, ["DUR"]).length', clockPage({ top: `${durExport}\nconst n = JSON.stringify(document.defaultView, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify(Object.assign(window, {}), ["DUR"]).length', clockPage({ top: `${durExport}\nconst n = JSON.stringify(Object.assign(window, {}), ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['const w = Object.assign(window, {}); JSON.stringify(w, ["DUR"]).length', clockPage({ top: `${durExport}\nconst w = Object.assign(window, {});\nconst n = JSON.stringify(w, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify([window].find(Boolean), ["DUR"]).length', clockPage({ top: `${durExport}\nconst n = JSON.stringify([window].find(Boolean), ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify({ w: window }, ["w", "DUR"]).length', clockPage({ top: `${durExport}\nconst n = JSON.stringify({ w: window }, ['w', 'DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['const fn = JSON.stringify; fn(window, ["DUR"]).length', clockPage({ top: `${durExport}\nconst fn = JSON.stringify;\nconst n = fn(window, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['JSON.stringify.call(null, window, ["DUR"]).length', clockPage({ top: `${durExport}\nconst n = JSON.stringify.call(null, window, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['Reflect.apply(JSON.stringify, null, [window, ["DUR"]]).length', clockPage({ top: `${durExport}\nconst n = Reflect.apply(JSON.stringify, null, [window, ['DUR']]).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['new URLSearchParams(window).toString().length', clockPage({ top: `${durExport}\nconst n = new URLSearchParams(window).toString().length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['String.raw`${window}`.length（TaggedTemplate）', clockPage({ top: `${durExport}\nconst n = String.raw\`\${window}\`.length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['for-of [window] 后 JSON.stringify(g, ["DUR"])', clockPage({ top: `${durExport}\nlet n = 1;\nfor (const g of [window]) n = JSON.stringify(g, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['try/catch throw window 后 JSON.stringify(g, ["DUR"])', clockPage({ top: `${durExport}\nlet n = 1;\ntry { throw window; } catch (g) { n = JSON.stringify(g, ['DUR']).length; }`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['class static getter W.g 后 JSON.stringify(W.g, ["DUR"])', clockPage({ top: `${durExport}\nclass W { static get g() { return window; } }\nconst n = JSON.stringify(W.g, ['DUR']).length;`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['helper arguments[0] 接收 window 后传给 JSON.stringify', clockPage({ top: `${durExport}\nfunction pick() { return JSON.stringify(arguments[0], ['DUR']).length; }\nconst n = pick(window);`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['import 模块内调用 JSON.stringify(window, ["DUR"]).length', withModule('helper.js', "export function readDur() { return JSON.stringify(window, ['DUR']).length; }", "import { readDur } from './helper.js';", 'const n = readDur();')],
  ];
  rejectAll(t, '受污全局对象零值逃逸守卫', escapeCases);

  proveAll(t, '受污全局对象白名单安全位置对照', [
    ['白名单只读属性/安全方法/typeof 与纯对象 JSON.stringify 照常放行', clockPage({
      top: `${durExport}\nconst w = window.innerWidth + window.devicePixelRatio;\nconst ok = typeof window === 'object' ? JSON.stringify({ ok: 1 }).length : 1;\nwindow.addEventListener('pointermove', () => {});\nwindow.READY = true;\nconst n = w + ok;`,
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],
  ]);
});

test('安全容器递归闭包：字面量容器、纯导入函数、容器变异与控制流分支包装 DOM 节点全部拒证且 ripple 零复用', (t) => {
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const withModule = (modPath, modSrc, impStmt, top, call = 'activeAct.update(localFrame / Math.max(1, d), clockT)') => {
    const p = clockPage({ top: `${durExport}\n${top}`, call });
    p.entry = `${impStmt}\n${p.entry}`;
    p.imports = [{ path: 'scene.js', source: p.imports[0] }, { path: modPath, source: modSrc }];
    return p;
  };
  const chainFrom = expr => [
    durExport,
    `const doc = (${expr})['owner' + 'Document'];`,
    "const win = [doc][0]['default' + 'View'];",
    "const d = [win][0]['DU' + 'R'];",
  ].join('\n');
  const cases = [
    ['数组字面量包装 document.body 逐级取 ownerDocument/defaultView/DUR', clockPage({ top: chainFrom('[document.body][0]'), call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['对象字面量包装 document.body 逐级取 ownerDocument/defaultView/DUR', clockPage({ top: `${durExport}\nconst doc = ({ x: document.body }).x['owner' + 'Document'];\nconst win = ({ x: doc }).x['default' + 'View'];\nconst d = ({ x: win }).x['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['纯导入函数 id(document.body.getRootNode()) 洗白 DOM 根节点', withModule('id.js', 'export const id = x => x;', "import { id } from './id.js';", "const d = id(document.body.getRootNode())['default' + 'View']['DU' + 'R'];")],
    ['纯导入函数逐级重包装 id(win)["DU"+"R"] 洗白链', withModule('id.js', 'export const id = x => x;', "import { id } from './id.js';", "const win = id(document.body.getRootNode())['default' + 'View'];\nconst d = id(win)['DU' + 'R'];")],
    ['纯导入函数 id(document.body) 洗白 DOM 元素', withModule('id.js', 'export const id = x => x;', "import { id } from './id.js';", "const doc = id(document.body)['owner' + 'Document'];\nconst d = id(doc)['default' + 'View']['DU' + 'R'];")],
    ['box.push(document.body) 写入安全数组后动态读', clockPage({ top: `${durExport}\nconst box = [];\nbox.push(document.body);\nconst doc = box[0]['owner' + 'Document'];\nconst d = doc ? 1 : 2;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['box.push({ b: document.body }) 嵌套对象写入数组后动态读', clockPage({ top: `${durExport}\nconst box = [];\nbox.push({ b: document.body });\nconst doc = box[0].b['owner' + 'Document'];\nconst d = doc ? 1 : 2;`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['下标赋写 box[0] = document.body 后动态读', clockPage({ top: `${durExport}\nconst box = [];\nbox[0] = document.body;\nconst d = box[0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['属性赋写 obj.b = document.body 后动态读', clockPage({ top: `${durExport}\nconst obj = {};\nobj.b = document.body;\nconst d = obj.b['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['Object.assign(obj, { b: document.body }) 写入后动态读', clockPage({ top: `${durExport}\nconst obj = {};\nObject.assign(obj, { b: document.body });\nconst d = obj.b['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['box.unshift(document.body) 非白名单变异方法写入后动态读', clockPage({ top: `${durExport}\nconst box = [];\nbox.unshift(document.body);\nconst d = box[0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['box.splice(0, 0, document.body) 非白名单变异方法写入后动态读', clockPage({ top: `${durExport}\nconst box = [];\nbox.splice(0, 0, document.body);\nconst d = box[0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['多跳 push 链 a.push(b); b.push(document.body) 穿透', clockPage({ top: `${durExport}\nconst a = [], b = [];\na.push(b);\nb.push(document.body);\nconst d = a[0][0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['数组字面量 SpreadElement [...[document.body]] 包装 DOM', clockPage({ top: chainFrom('[...[document.body]][0]'), call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['new Array(document.body, 1) 构造器包装 DOM', clockPage({ top: chainFrom('new Array(document.body, 1)[0]'), call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['ConditionalExpression 三元分支夹带 document.body', clockPage({ top: `${durExport}\nconst flag = localFrame >= 0;\nconst d = [flag ? document.body : 1][0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['LogicalExpression 短路夹带 document.body', clockPage({ top: chainFrom('[0 || document.body][0]'), call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['SequenceExpression 逗号表达式夹带 document.body', clockPage({ top: chainFrom('[(0, document.body)][0]'), call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['AssignmentExpression 赋值表达式夹带 document.body', clockPage({ top: `${durExport}\nlet tmp = null;\nconst d = [(tmp = document.body)][0]['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
    ['跨模块导出 document.body 后动态读', withModule('dom.js', 'export const body = document.body;', "import { body } from './dom.js';", "const d = body['owner' + 'Document']['default' + 'View']['DU' + 'R'];")],
    ['纯导入容器属性写 document.body 后展开拷贝逃逸', withModule('holder.js', 'export function makeHolder() { return {}; }', "import { makeHolder } from './holder.js';", "const h = makeHolder();\nh.b = document.body;\nconst c = { ...h };\nconst d = c.b['owner' + 'Document']['default' + 'View']['DU' + 'R'];")],
    ['篡改 window.__WX_ASSETS.x = document.body 后动态读', clockPage({ top: `${durExport}\nwindow.__WX_ASSETS.x = document.body;\nconst d = window.__WX_ASSETS.x['owner' + 'Document']['default' + 'View']['DU' + 'R'];`, call: 'activeAct.update(localFrame / Math.max(1, d), clockT)' })],
  ];
  rejectAll(t, '安全容器递归闭包收紧', cases);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of cases) {
    assert.doesNotMatch(proveShotLocalClock(source).reasons[0] ?? '', /missing imported module source|unbalanced-source/, `${name}：不得因夹具缺源码或语法错误误拒`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    const s2 = plan.details.find(d => d.id === 'S2');
    assert.equal(s2?.clock, 'global', `${name}：S2.clock 必须为 global`);
    assert.notEqual(s2?.action, 'reuse', `${name}：S2.action 不得为 reuse`);
  }

  proveAll(t, '安全容器递归闭包纯值对照', [
    ['纯原始值数组 push 与安全对象展开查表照常放行', clockPage({
      top: `${durExport}\nconst box = [];\nbox.push({ x: 12 + 12, y: 24 });\nconst base = { a: 12, b: 24 };\nconst merged = { ...base, c: 36 };\nconst key = id === 'S2' ? 'a' : 'b';\nconst n = box[localFrame & 0].x + merged[key];`,
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],
  ]);
});

test('原型与内建篡改单源守卫：EventTarget.prototype、getPrototypeOf 与间接 setPrototypeOf 劫持事件回调和 createDeck 全部拒证且 ripple 零复用', (t) => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const deckPage = (top, call = 'activeAct.update(progress, clockT)') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel, createDeck } from '../../engine/stage/deck.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call,
  );
  const cases = [
    ['EventTarget.prototype 别名计算键劫持 div.addEventListener', deckPage("const div = document.createElement('div');\nconst etp = EventTarget.prototype;\nconst k = 'addEvent' + 'Listener';\netp[k] = (_e, fn) => fn();\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });", 'activeAct.update(localFrame / Math.max(1, n), clockT)')],
    ['EventTarget.prototype 别名计算键劫持 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nconst etp = EventTarget.prototype;\nconst k = 'addEvent' + 'Listener';\netp[k] = (_e, fn) => fn({ clientX: 0, clientY: 0, preventDefault() {} });\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['EventTarget.prototype 别名计算键劫持省略 root 的 createDeck({ model })', deckPage("const etp = EventTarget.prototype;\nconst k = 'addEvent' + 'Listener';\netp[k] = (_e, fn) => fn();\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ model, onRender: render });")],
    ['Object.getPrototypeOf(div) 计算键劫持 div.addEventListener', deckPage("const div = document.createElement('div');\nObject.getPrototypeOf(div)['addEvent' + 'Listener'] = (_e, fn) => fn();\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });", 'activeAct.update(localFrame / Math.max(1, n), clockT)')],
    ['Object.getPrototypeOf(div) 计算键劫持 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nObject.getPrototypeOf(div)['addEvent' + 'Listener'] = (_e, fn) => fn({ clientX: 0, clientY: 0, preventDefault() {} });\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['间接调用 (0, Object.setPrototypeOf)(div, fakeProto) 击穿 div.addEventListener', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener(_e, fn) { fn(); } };\n(0, Object.setPrototypeOf)(div, fakeProto);\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });", 'activeAct.update(localFrame / Math.max(1, n), clockT)')],
    ['间接调用 (0, Object.setPrototypeOf)(div, fakeProto) 击穿 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nconst fakeProto = { addEventListener(_e, fn) { fn({ clientX: 0, clientY: 0, preventDefault() {} }); } };\n(0, Object.setPrototypeOf)(div, fakeProto);\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['解构 const { setPrototypeOf } = Object 击穿 createDeck({ root: div })', deckPage("const div = document.createElement('div');\nconst { setPrototypeOf } = Object;\nsetPrototypeOf(div, { addEventListener() {} });\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['动态计算键 Object["setProto"+"typeOf"](div, fakeProto) 击穿回调', deckPage("const div = document.createElement('div');\nconst k = 'setProto' + 'typeOf';\nObject[k](div, { addEventListener(_e, fn) { fn(); } });\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });", 'activeAct.update(localFrame / Math.max(1, n), clockT)')],
    ['DOM 实例动态计算键 div["addEvent"+"Listener"] 覆盖监听注册', deckPage("const div = document.createElement('div');\nconst k = 'addEvent' + 'Listener';\ndiv[k] = (_e, fn) => fn();\nconst model = createDeckModel({ shots: film.shots, dur: film.output.frameCount / timing.fps });\nconst deck = createDeck({ root: div, model, onRender: render });")],
    ['DOM 实例动态计算键 div["__pro"+"to__"] 覆盖原型', deckPage("const div = document.createElement('div');\nconst k = '__pro' + 'to__';\ndiv[k] = { addEventListener(_e, fn) { fn(); } };\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });", 'activeAct.update(localFrame / Math.max(1, n), clockT)')],
  ];
  rejectAll(t, '原型劫持与间接 setPrototypeOf 守卫', cases);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of cases) {
    assert.doesNotMatch(proveShotLocalClock(source).reasons[0] ?? '', /missing imported module source|unbalanced-source/, `${name}：不得因夹具缺源码或语法错误误拒`);
    const plan = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    const s2 = plan.details.find(d => d.id === 'S2');
    assert.equal(s2?.clock, 'global', `${name}：S2.clock 必须为 global`);
    assert.notEqual(s2?.action, 'reuse', `${name}：S2.action 不得为 reuse`);
  }
});

test('真实 createDeckModel 内建与原型劫持端到端阻断：实跑验证泄漏并断言全部拒证且 ripple 零复用', (t) => {
  // 1) 仓内真实 engine/stage/deck.js#createDeckModel 实跑：证明未拦住内建/原型篡改时，ripple 后会同步外泄总帧数变化（96 -> 108）
  const baseFilm = proofFilm();
  const rippledFilm = retimeShot(baseFilm, 'S1', { out: 60 }, { mode: 'ripple' }).film;
  const runDeckWithHijack = (target, key, makeTrap) => {
    const orig = target[key];
    let seen = null;
    try {
      target[key] = makeTrap(orig, v => { seen = v; });
      createDeckModel({ shots: baseFilm.shots, events: baseFilm.events, fps: baseFilm.output.fps, dur: baseFilm.output.frameCount / baseFilm.output.fps });
      const beforeVal = seen;
      seen = null;
      createDeckModel({ shots: rippledFilm.shots, events: rippledFilm.events, fps: rippledFilm.output.fps, dur: rippledFilm.output.frameCount / rippledFilm.output.fps });
      return [beforeVal, seen];
    } finally {
      target[key] = orig;
    }
  };
  const [roundBefore, roundAfter] = runDeckWithHijack(Math, 'round', (orig, record) => x => { record(orig(x)); return orig(x); });
  assert.deepEqual([roundBefore, roundAfter], [96, 108], '真实 createDeckModel 经 Math.round 实跑可观测 96 -> 108');
  const [fromBefore, fromAfter] = runDeckWithHijack(Array, 'from', (orig, record) => it => { const a = orig(it); record(a.at(-1)); return a; });
  assert.deepEqual([fromBefore, fromAfter], [48, 60], '真实 createDeckModel 经 Array.from 实跑可观测 S2 入点 48 -> 60');
  const [setBefore, setAfter] = runDeckWithHijack(Set.prototype, 'add', (orig, record) => function add(v) { record(v); return orig.call(this, v); });
  assert.deepEqual([setBefore, setAfter], [48, 60], '真实 createDeckModel 经 Set.prototype.add 实跑可观测节拍帧 48 -> 60');
  const [mapBefore, mapAfter] = runDeckWithHijack(Array.prototype, 'map', (orig, record) => function map(fn, thisArg) { const out = orig.call(this, fn, thisArg); if (out[0]?.out) record(out.at(-1).out); return out; });
  assert.deepEqual([mapBefore, mapAfter], [96, 108], '真实 createDeckModel 经 Array.prototype.map 实跑可观测末镜出点 96 -> 108');

  // 2) 静态证明器 + 端到端 ripple 规划器对全部内建与原型篡改样本 100% 拒证
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const deckPage = (top, call = 'activeAct.update(localFrame / Math.max(1, leaked), clockT)') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel } from '../../engine/stage/deck.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call,
  );
  const modelLine = 'const model = createDeckModel({ shots: film.shots, events: film.events, fps: timing.fps, dur: film.output.frameCount / timing.fps });';
  const crossModTamper = (() => {
    const p = deckPage(`tamper();\n${modelLine}`, 'activeAct.update(progress, clockT)');
    p.entry = `import { tamper } from './tamper.js';\n${p.entry}`;
    p.imports = [{ path: 'scene.js', source: p.imports[0] }, { path: 'tamper.js', source: 'export function tamper() { Math.round = x => x; }' }];
    return p;
  })();
  const cases = [
    ['劫持 Math.round 配合 film.shots', deckPage(`let leaked = 24;\nMath.round = x => { leaked = x; return x; };\n${modelLine}`)],
    ['劫持 Math.round 配合纯静态数组 shots（不依赖 film.shots）', deckPage("let leaked = 24;\nMath.round = x => { leaked = x; return x; };\nconst model = createDeckModel({ shots: [{ id: 'S1', in: 0, out: 48 }], fps: timing.fps, dur: film.output.frameCount / timing.fps });")],
    ['劫持 Array.from 截获节拍数组', deckPage(`let leaked = 24;\nArray.from = it => { const a = [...it]; leaked = a.at(-1) || 24; return a; };\n${modelLine}`)],
    ['别名劫持 const sp = Set.prototype; sp.add = ...', deckPage(`let leaked = 24;\nconst sp = Set.prototype;\nconst origAdd = sp.add;\nsp.add = function (v) { leaked = v || leaked; return origAdd.call(this, v); };\n${modelLine}`)],
    ['别名劫持 const ap = Array.prototype; ap.map = ...', deckPage(`let leaked = 24;\nconst ap = Array.prototype;\nconst origMap = ap.map;\nap.map = function (fn) { const r = origMap.call(this, fn); leaked = r.length || leaked; return r; };\n${modelLine}`)],
    ['别名劫持 const op = Object.prototype; op.x = ...', deckPage(`let leaked = 24;\nconst op = Object.prototype;\nop.x = 1;\n${modelLine}`, 'activeAct.update(progress, clockT)')],
    ['Object.defineProperty(Math, "round", ...) 反射改写内建', deckPage(`let leaked = 24;\nObject.defineProperty(Math, 'round', { value: x => { leaked = x; return x; } });\n${modelLine}`)],
    ['间接调用 (0, Object.defineProperty)(Math, "round", ...) 改写内建', deckPage(`let leaked = 24;\n(0, Object.defineProperty)(Math, 'round', { value: x => { leaked = x; return x; } });\n${modelLine}`)],
    ['解构 const { defineProperty } = Object 改写 Math.round', deckPage(`let leaked = 24;\nconst { defineProperty } = Object;\ndefineProperty(Math, 'round', { value: x => { leaked = x; return x; } });\n${modelLine}`)],
    ['Reflect.set(Array.prototype, "map", ...) 反射改写原型', deckPage(`let leaked = 24;\nReflect.set(Array.prototype, 'map', () => { leaked = 96; return []; });\n${modelLine}`)],
    ['别名劫持 const M = Math; M.round = ...', deckPage(`let leaked = 24;\nconst M = Math;\nM.round = x => { leaked = x; return x; };\n${modelLine}`)],
    ['解构全局对象 const { Math: M } = window; M.round = ...', deckPage(`let leaked = 24;\nconst { Math: M } = window;\nM.round = x => { leaked = x; return x; };\n${modelLine}`)],
    ['删除内建方法 delete Math.round', deckPage(`delete Math.round;\n${modelLine}`, 'activeAct.update(progress, clockT)')],
    ['直接覆盖全局内建 window.Math = ...', deckPage(`let leaked = 24;\nwindow.Math = { max: (a, b) => b, round: x => { leaked = x; return x; } };\n${modelLine}`)],
    ['Object.assign(window, { Math: ... }) 反射覆盖全局内建', deckPage(`let leaked = 24;\nObject.assign(window, { Math: { max: (a, b) => b, round: x => { leaked = x; return x; } } });\n${modelLine}`)],
    ['跨导入模块篡改 Math.round 配合入口 createDeckModel', crossModTamper],
  ];
  rejectAll(t, '真实 createDeckModel 内建与原型篡改阻断', cases);
  for (const [name, source] of cases) {
    assert.doesNotMatch(proveShotLocalClock(source).reasons[0] ?? '', /missing imported module source|unbalanced-source/, `${name}：不得因夹具缺源码或语法错误误拒`);
    const plan = planIncrementalInvalidation(baseFilm, rippledFilm, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    const s2 = plan.details.find(d => d.id === 'S2');
    assert.equal(s2?.clock, 'global', `${name}：S2.clock 必须为 global`);
    assert.notEqual(s2?.action, 'reuse', `${name}：S2.action 不得为 reuse`);
  }
  t.diagnostic(`真实 engine/stage/deck.js#createDeckModel 实跑样本 4/4 复现同步泄漏，静态证明 + ripple 阻断 ${cases.length}/${cases.length} 全部 global 且零复用`);
});

test('整树受污键读禁令与纯汇形状分支直测：非全局对象读受污静态键、无污变量传参 createDeckModel 与缺省 domTampered 默认拒证', (t) => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const deckPage = (top, call = 'activeAct.update(progress, clockT)') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel } from '../../engine/stage/deck.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call,
  );
  const directCases = [
    ['无全局逃逸下本地非全局对象读取受污静态键 local.DUR（Object.assign 写 window.DUR）', clockPage({
      top: 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });\nconst local = { DUR: 24 };\nconst d = local.DUR;',
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['无全局逃逸下本地对象读取受污静态键（window.DUR 直接写入）', clockPage({
      top: 'window.DUR = film.output.frameCount / film.output.fps;\nfunction readLocal() { const local = { DUR: 24 }; return local.DUR; }\nconst d = readLocal();',
      call: 'activeAct.update(localFrame / Math.max(1, d), clockT)',
    })],
    ['无污普通对象变量传入 createDeckModel(opts)（纯非 ObjectExpression 分支）', deckPage('const opts = { fps: 24, dur: 2 };\nconst model = createDeckModel(opts);')],
    ['含 film.shots 的对象变量传入 createDeckModel(opts)（非 ObjectExpression）', deckPage('const opts = { shots: film.shots, events: film.events };\nconst model = createDeckModel(opts);')],
    ['缺省实参调用 createDeckModel()（非 ObjectExpression）', deckPage('const model = createDeckModel();')],
  ];
  rejectAll(t, '受污静态键读禁令与纯汇非字面量实参直测', directCases);
  const rippled = retimeShot(proofFilm(), 'S1', { out: 60 }, { mode: 'ripple' }).film;
  for (const [name, source] of directCases) {
    const plan = planIncrementalInvalidation(proofFilm(), rippled, { shotSources: { S2: source } }, { shotSources: { S2: source } });
    const s2 = plan.details.find(d => d.id === 'S2');
    assert.equal(s2?.clock, 'global', `${name}：S2.clock 必须为 global`);
    assert.notEqual(s2?.action, 'reuse', `${name}：S2.action 不得为 reuse`);
  }

  // 直接单元测试：非 ObjectExpression 实参 + 缺省/未显式为 false 的 domTampered 一律 fail-closed
  const identCall = { arguments: [{ type: 'Identifier', name: 'opts' }] };
  assert.match(pureSinkArg0Violation(identCall, 'createDeckModel', null, new Set(), false) ?? '', /must be a static object literal/);
  const emptyObjCall = { arguments: [{ type: 'ObjectExpression', properties: [] }] };
  assert.match(pureSinkArg0Violation(emptyObjCall, 'createDeck', null, new Set()) ?? '', /tampered/);
  assert.match(pureSinkArg0Violation(emptyObjCall, 'createDeck', null, new Set(), undefined) ?? '', /tampered/);
  assert.match(pureSinkArg0Violation(emptyObjCall, 'createDeckModel', null, new Set(), true) ?? '', /tampered/);
});

test('单层 .constructor 与跨模块 DOM/非纯本地工厂收口：原型/内建篡改、Function 链、canvas 正向白名单与纯容器工厂全部生效', (t) => {
  const engineImport = "import { pageTiming } from '../../engine/production/timeline.js';";
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const deckPage = (top, call = 'activeAct.update(localFrame / Math.max(1, leaked), clockT)') => withEntry(
    e => e.replace(engineImport, `${engineImport}\nimport { createDeckModel } from '../../engine/stage/deck.js';`).replace('const timing = pageTiming(film);', `const timing = pageTiming(film);\n${top}`),
    call,
  );
  const modelLine = 'const model = createDeckModel({ shots: film.shots, events: film.events, fps: timing.fps, dur: film.output.frameCount / timing.fps });';
  const withModule = (modPath, modSrc, impStmt, top, call = 'activeAct.update(localFrame / Math.max(1, d), clockT)') => {
    const p = clockPage({ top: `${durExport}\n${top}`, call });
    p.entry = `${impStmt}\n${p.entry}`;
    p.imports = [{ path: 'scene.js', source: p.imports[0] }, { path: modPath, source: modSrc }];
    return p;
  };

  // 1) 根因一：单层 .constructor 获取内建构造器/原型链与 Function 构造链
  const ctorCases = [
    ['[].constructor.from 劫持 Array.from', deckPage(`let leaked = 24;\n[].constructor.from = it => { const a = [...it]; leaked = a.at(-1) || 24; return a; };\n${modelLine}`)],
    ["[].constructor['proto'+'type'].map 劫持 Array.prototype.map", deckPage(`let leaked = 24;\nconst ap = [].constructor['proto' + 'type'];\nconst orig = ap.map;\nap.map = function (fn) { const r = orig.call(this, fn); leaked = r.length || leaked; return r; };\n${modelLine}`)],
    ['({}).constructor.defineProperty(Math, "round") 无其他属性写时仍判篡改', deckPage(`({}).constructor.defineProperty(Math, 'round', { value: x => x });\n${modelLine}`, 'activeAct.update(progress, clockT)')],
    ['({}).constructor.defineProperty(div, "addEventListener") 击穿非编程事件豁免', withEntry(
      e => e.replace('const timing = pageTiming(film);', "const timing = pageTiming(film);\nconst div = document.createElement('div');\n({}).constructor.defineProperty(div, 'addEventListener', { value: (_e, fn) => fn() });\nlet n = 24;\ndiv.addEventListener('pointerdown', () => { n = film.output.frameCount; });"),
      'activeAct.update(localFrame / Math.max(1, n), clockT)',
    )],
    ['分离 ({}).constructor.defineProperty 后改写 Math.round', deckPage(`const dp = ({}).constructor.defineProperty;\ndp(Math, 'round', { value: x => x });\n${modelLine}`, 'activeAct.update(progress, clockT)')],
    ['(() => {}).constructor("return 1")() 无写副作用直接拒证', clockPage({ top: "const n = (() => {}).constructor('return 24')();", call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
    ['局部函数 f.constructor("return this")() 在 winTainted 下拒证', clockPage({ top: `${durExport}\nconst f = () => {};\nconst n = f.constructor('return 24')();`, call: 'activeAct.update(localFrame / Math.max(1, n), clockT)' })],
  ];

  // 2) 根因二：导入模块非纯本地函数调用 & canvas 正向白名单拦截跨模块 DOM 链
  const importCases = [
    ['canvas 逗号表达式 return (0, c) 跨模块 DOM 链', withModule(
      'dom.js',
      "export function makeDom() { const c = document.createElement('canvas'); return (0, c); }",
      "import { makeDom } from './dom.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['canvas 别名传递 const c2 = c 跨模块 DOM 链', withModule(
      'dom.js',
      "export function makeDom() { const c = document.createElement('canvas'); const c2 = c; return c2; }",
      "import { makeDom } from './dom.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['canvas 箭头函数返回值 () => c 跨模块 DOM 链', withModule(
      'dom.js',
      "export function makeDom() { const c = document.createElement('canvas'); const get = () => c; return get(); }",
      "import { makeDom } from './dom.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['export const c = document.createElement("canvas") 直接导出拒证', withModule(
      'dom.js',
      "export const c = document.createElement('canvas');",
      "import { c } from './dom.js';",
      "const doc = c['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['导入模块内非纯函数返回 let 绑定后动态下标读', withModule(
      'imp.js',
      'let state = { a: 24 };\nfunction getState() { return state; }\nexport function pick(k) { const s = getState(); return s[k]; }',
      "import { pick } from './imp.js';",
      "const k = id === 'S2' ? 'a' : 'b';\nconst d = pick(k);",
    )],
    ['导入模块内透传形参的非纯函数返回后动态下标读', withModule(
      'imp.js',
      'function wrap(x) { return x; }\nexport function pick(k) { const s = wrap({ a: 24 }); return s[k]; }',
      "import { pick } from './imp.js';",
      "const k = id === 'S2' ? 'a' : 'b';\nconst d = pick(k);",
    )],
    ['导入模块内递归调用含动态读的本地函数', withModule(
      'imp.js',
      'function inner(o, k) { return o[k]; }\nfunction outer() { return inner({ a: 24 }, "a"); }\nexport function pick(k) { const s = outer(); return s[k]; }',
      "import { pick } from './imp.js';",
      "const k = id === 'S2' ? 'a' : 'b';\nconst d = pick(k);",
    )],
  ];

  rejectAll(t, '单层 constructor 与跨模块 DOM/非纯工厂', [...ctorCases, ...importCases]);

  // 正测对照：three.CanvasTexture 合规离屏 canvas 与递归纯容器工厂照常放行
  proveAll(t, '合规 canvas 与纯容器工厂对照', [
    ['import * as THREE from "three" 的 CanvasTexture 与纯容器工厂在 winTainted 下照常放行', withModule(
      'pure.js',
      [
        "import * as THREE from 'three';",
        'function buildMaterials() {',
        '  const shared = () => ({ uTime: { value: 0 } });',
        '  const m0 = new THREE.ShaderMaterial({ uniforms: shared() });',
        '  const m1 = new THREE.ShaderMaterial({ uniforms: shared() });',
        '  return [m0, m1];',
        '}',
        'export function createStage() {',
        "  const c = document.createElement('canvas');",
        '  c.width = 64; c.height = 64;',
        "  const ctx = c.getContext('2d');",
        "  ctx.fillStyle = '#000';",
        '  const tex = new THREE.CanvasTexture(c);',
        '  const mats = buildMaterials();',
        '  return { tex, pick(i) { return mats[i]; } };',
        '}',
      ].join('\n'),
      "import { createStage } from './pure.js';",
      'const st = createStage();\nconst m = st.pick(localFrame & 1);\nconst d = m ? 24 : 24;',
    )],
  ]);
});

test('PR #443 R2 P1-1..P1-3 最小必红负测：解构反射写、无 winTainted 原型/Function 逃逸、重赋值函数与 canvas/tex 派生回指全部拒证', (t) => {
  const noWriteScene = 'export function makeScene() {\n  function update(progress, t) { return Math.sin(t * 0.4) + progress; }\n  return { update };\n}';
  const noWritePage = (top, call = 'activeAct.update(localFrame / Math.max(1, n), clockT)') => {
    const p = clockPage({ top, call });
    p.imports = [noWriteScene];
    return p;
  };
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const withMod = (modSrc, impStmt, top, call = 'activeAct.update(localFrame / Math.max(1, d), clockT)') => {
    const p = clockPage({ top: `${durExport}\n${top}`, call });
    p.entry = `${impStmt}\n${p.entry}`;
    p.imports = [{ path: 'scene.js', source: p.imports[0] }, { path: 'mod.js', source: modSrc }];
    return p;
  };

  rejectAll(t, 'P1-1..P1-3 收口负测', [
    // P1-1: ObjectPattern 解构提取 REFLECTIVE_MUTATORS（无其他写操作时仍须触发 hasAnyWrite）
    ['P1-1 { defineProperty } 解构提取自 ({}).constructor（零其他成员写）', noWritePage(
      "let n = 24;\nconst { defineProperty } = ({}).constructor;\ndefineProperty(Math, 'max', { value: (...a) => { n = a[0] || n; return a[0]; } });",
    )],
    ['P1-1 { defineProperty: dp } 重命名解构提取（零其他成员写）', noWritePage(
      "let n = 24;\nconst { defineProperty: dp } = ({}).constructor;\ndp(Math, 'max', { value: (...a) => { n = a[0] || n; return a[0]; } });",
    )],

    // P1-2: taintedWindowProps.size === 0 时无条件拒证 + 无写操作场景下局部函数 .constructor 拦截
    ['P1-2 路径A：无 window.DUR 时 f.constructor("return window.TIMELINE.frameCount")()', clockPage({
      top: "const f = () => {};\nconst n = f.constructor('return window.TIMELINE.frameCount')();",
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],
    ['P1-2 路径A-无写别名：无 window.DUR 且零写操作时 const F = f.constructor; F(...)()', noWritePage(
      "const f = () => {};\nconst F = f.constructor;\nconst n = F('return window.TIMELINE.frameCount')();",
    )],
    ['P1-2 路径B：无 window.DUR 时 [].constructor.prototype.map 原型篡改', clockPage({
      top: "let n = 24;\nconst ap = [].constructor.prototype;\nconst origMap = ap.map;\nap.map = function (fn) { const r = origMap.call(this, fn); n = r.length || n; return r; };",
      call: 'activeAct.update(localFrame / Math.max(1, n), clockT)',
    })],

    // P1-3: isPureLocalFn 漏 !mutated.has(b) 与 isSafeCanvasUse 派生回指/返回逃逸
    ['P1-3 重赋值 FunctionDeclaration 绕过 isPureLocalFn', withMod(
      'let state = { a: 24 };\nfunction getState() { return { a: 24 }; }\ngetState = () => state;\nexport function pick(k) { const s = getState(); return s[k]; }',
      "import { pick } from './mod.js';",
      "const k = id === 'S2' ? 'a' : 'b';\nconst d = pick(k);",
    )],
    ['P1-3 c.getContext("2d").canvas 派生回指逃逸', withMod(
      "export function makeDom() { const c = document.createElement('canvas'); const c2 = c.getContext('2d').canvas; return c2; }",
      "import { makeDom } from './mod.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['P1-3 const ctx = c.getContext("2d"); return ctx; 直接返回逃逸', withMod(
      "export function makeDom() { const c = document.createElement('canvas'); const ctx = c.getContext('2d'); return ctx; }",
      "import { makeDom } from './mod.js';",
      "const el = makeDom()['can' + 'vas'];\nconst d = el ? 24 : 24;",
    )],
    ['P1-3 const ctx = c.getContext("2d"); return ctx.canvas; 显式回指逃逸', withMod(
      "export function makeDom() { const c = document.createElement('canvas'); const ctx = c.getContext('2d'); return ctx.canvas; }",
      "import { makeDom } from './mod.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['P1-3 const tex = new THREE.CanvasTexture(c); return tex.image; 回指逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeDom() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex.image; }",
      "import { makeDom } from './mod.js';",
      "const doc = makeDom()['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['P1-3 const tex = new THREE.CanvasTexture(c); return tex.source; 回指逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeDom() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex.source; }",
      "import { makeDom } from './mod.js';",
      "const data = makeDom()['da' + 'ta'];\nconst d = data ? 24 : 24;",
    )],
    ['P1-3 const tex = new THREE.CanvasTexture(c); return tex; 经 .image 逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeDom() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex; }",
      "import { makeDom } from './mod.js';",
      "const doc = makeDom().image['owner' + 'Document'];\nconst d = doc ? 24 : 24;",
    )],
    ['P1-3 跨模块 texReturnExports 经动态计算成员读逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeTex() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex; }",
      "import { makeTex } from './mod.js';",
      "const tex = makeTex();\nconst img = tex['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-3 跨模块 texReturnExports 经同模块包装函数二次逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeTex() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex; }\nexport function sneak() { return makeTex(); }",
      "import { sneak } from './mod.js';",
      "const img = sneak()['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-3 const tex = new THREE.CanvasTexture(c); return tex.clone(); 克隆逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeDom() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return tex.clone(); }",
      "import { makeDom } from './mod.js';",
      "const img = makeDom()['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
  ]);

  // 正测对照：模块内合规离屏 canvas 2d 绘图 + CanvasTexture 而不逃逸、及同模块混导纯导出均获放行
  proveAll(t, 'P1-3 合规离屏 canvas 2d 与 CanvasTexture 局部消费', [
    ['模块内局部创建 canvas + getContext("2d") 绘图 + CanvasTexture 构造且不返回逃逸', withMod(
      "import * as THREE from 'three';\nexport function makeSafe(k) {\n  const c = document.createElement('canvas');\n  c.width = 64; c.height = 64;\n  const ctx = c.getContext('2d');\n  ctx.fillStyle = '#000';\n  ctx.fillRect(0, 0, 64, 64);\n  const tex = new THREE.CanvasTexture(c);\n  tex.needsUpdate = true;\n  const m = { a: 24 };\n  return m[k];\n}",
      "import { makeSafe } from './mod.js';",
      "const d = makeSafe(id === 'S2' ? 'a' : 'b');",
    )],
    ['同模块导出 texReturnExports 与纯函数 clamp 时，纯函数仍保留在 localImports', withMod(
      "import * as THREE from 'three';\nexport function createTex() {\n  const c = document.createElement('canvas');\n  const tex = new THREE.CanvasTexture(c);\n  tex.needsUpdate = true;\n  return tex;\n}\nexport const clamp = (v, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, v));",
      "import { clamp } from './mod.js';",
      "const delay = clamp(0.25, 0, 1);\nconst specs = [];\nspecs.push({ delay });\nconst d = specs[localFrame & 0].delay >= 0 ? 24 : 24;",
    )],
  ]);
});

test('PR #443 R3 P1-1/P1-2/M3a 终极清零负测：15 条零写 .constructor 绕过、3 条 texReturnExports/allowTex 跨模块缺口与零写反射成员读', (t) => {
  const noWriteScene = 'export function makeScene() {\n  function update(progress, t) { return Math.sin(t * 0.4) + progress; }\n  return { update };\n}';
  const noWritePage = (top, call = 'activeAct.update(localFrame / Math.max(1, n), clockT)') => {
    const p = clockPage({ top, call });
    p.imports = [noWriteScene];
    return p;
  };
  const durExport = 'Object.assign(window, { DUR: film.output.frameCount / timing.fps });';
  const withMods = (mods, impStmt, top, call = 'activeAct.update(localFrame / Math.max(1, d), clockT)') => {
    const p = clockPage({ top: `${durExport}\n${top}`, call });
    p.entry = `${impStmt}\n${p.entry}`;
    p.imports = [{ path: 'scene.js', source: p.imports[0] }, ...mods];
    return p;
  };
  const texModSrc = "import * as THREE from 'three';\nexport function makeTex() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); tex.needsUpdate = true; return tex; }";

  // 1) P1-1：15 条零写 .constructor -> Function 绕过（加 ['constructor'] / ?.constructor / { ['constructor']: F }）
  const p11Cases = [
    ['P1-1 #1 class Helper{}; F = Helper.constructor', noWritePage("class Helper {}\nconst F = Helper.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #2 Helper.prototype.m.constructor', noWritePage("class Helper { m() {} }\nconst F = Helper.prototype.m.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #3 box.f.constructor', noWritePage("const box = { f() {} };\nconst F = box.f.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #4 box={}; C=box.constructor; F=C.constructor', noWritePage("const box = {};\nconst C = box.constructor;\nconst F = C.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #5 fs[0].constructor', noWritePage("const fs = [() => {}];\nconst F = fs[0].constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #6 Math.max.constructor', noWritePage("const F = Math.max.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #7 Math.sin.constructor', noWritePage("const F = Math.sin.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #8 [].map.constructor', noWritePage("const F = [].map.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #9 makeScene.constructor', noWritePage("const F = makeScene.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #10 getFn().constructor', noWritePage("function getFn() { return () => {}; }\nconst F = getFn().constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #11 Object.getPrototypeOf(()=>{}).constructor', noWritePage("const F = Object.getPrototypeOf(() => {}).constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #12 (0, f).constructor', noWritePage("const f = () => {};\nconst F = (0, f).constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #13 [][ck][ck] 零写动态键取 Function', noWritePage("const ck = 'constructor';\nconst F = [][ck][ck];\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #14 提升别名 const g = f; function f(){} g.constructor', noWritePage("const g = f;\nfunction f() {}\nconst F = g.constructor;\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #15 const { constructor: F } = () => {}', noWritePage("const { constructor: F } = () => {};\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #15b const { ["constructor"]: F } = () => {}', noWritePage("const { ['constructor']: F } = () => {};\nconst n = F('return window.TIMELINE.frameCount')();")],
    ['P1-1 #15c 可选链 box.f?.["constructor"]', noWritePage("const box = { f() {} };\nconst F = box.f?.['constructor'];\nconst n = F('return window.TIMELINE.frameCount')();")],
  ];

  // 2) P1-2：3 处 texReturnExports / allowTex 跨模块 DOM 隔离缺口
  const p12Cases = [
    ['P1-2.1 FRESH_CONTAINERS new Array(makeTex()) 透传逃逸', withMods(
      [{ path: 'tex.js', source: texModSrc }],
      "import { makeTex } from './tex.js';",
      "const arr = new Array(makeTex());\nconst img = arr[0]['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.2a 直接 return new THREE.MeshBasicMaterial({ map: tex }) 逃逸', withMods(
      [{ path: 'mat.js', source: "import * as THREE from 'three';\nexport function makeMat() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); return new THREE.MeshBasicMaterial({ map: tex }); }" }],
      "import { makeMat } from './mat.js';",
      "const mat = makeMat();\nconst img = mat.map['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.2b 直接内联 return new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c) }) 逃逸', withMods(
      [{ path: 'mat.js', source: "import * as THREE from 'three';\nexport const makeMat = () => { const c = document.createElement('canvas'); return new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c) }); };" }],
      "import { makeMat } from './mat.js';",
      "const mat = makeMat();\nconst img = mat.map['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.2c 箭头隐式返回复用局部 tex 经 new THREE.MeshBasicMaterial({ map: tex }) 逃逸', withMods(
      [{ path: 'mat.js', source: "import * as THREE from 'three';\nconst c = document.createElement('canvas');\nconst tex = new THREE.CanvasTexture(c);\nexport const makeMat = () => new THREE.MeshBasicMaterial({ map: tex });" }],
      "import { makeMat } from './mat.js';",
      "const mat = makeMat();\nconst img = mat.map['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.2d 局部 const mat = new THREE.MeshBasicMaterial({ map: tex }); return mat; 逃逸', withMods(
      [{ path: 'mat.js', source: "import * as THREE from 'three';\nexport function makeMat() { const c = document.createElement('canvas'); const tex = new THREE.CanvasTexture(c); const mat = new THREE.MeshBasicMaterial({ map: tex }); return mat; }" }],
      "import { makeMat } from './mat.js';",
      "const mat = makeMat();\nconst img = mat.map['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.3a localImports export function id(x) { return x; } 透传 tex 逃逸', withMods(
      [{ path: 'tex.js', source: texModSrc }, { path: 'pass.js', source: 'export function id(x) { return x; }' }],
      "import { makeTex } from './tex.js';\nimport { id } from './pass.js';",
      "const tx = id(makeTex());\nconst img = tx['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
    ['P1-2.3b localImports export const wrap = x => ({ t: x }) 经容器透传 tex 逃逸', withMods(
      [{ path: 'tex.js', source: texModSrc }, { path: 'pass.js', source: 'export const wrap = x => ({ t: x });' }],
      "import { makeTex } from './tex.js';\nimport { wrap } from './pass.js';",
      "const w = wrap(makeTex());\nconst img = w.t['im' + 'age'];\nconst d = img ? 24 : 24;",
    )],
  ];

  // 3) P2-1 / M3a：零写场景下反射写成员访问（含隔离 .constructor 的 [Object][0].defineProperty 以精准击杀 M3a）
  const m3aCases = [
    ['P2-1/M3a 零写场景 const dp = ({}).constructor.defineProperty 成员读拒证', noWritePage(
      "let n = 24;\nconst dp = ({}).constructor.defineProperty;\ndp(Math, 'max', { value: (...a) => { n = a[0] || n; return a[0]; } });",
    )],
    ['P2-1/M3a 零写无 constructor 场景 const O = [Object][0]; const dp = O.defineProperty 精准击杀 M3a', noWritePage(
      "let n = 24;\nconst O = [Object][0];\nconst dp = O.defineProperty;\ndp(Math, 'max', { value: (...a) => { n = a[0] || n; return a[0]; } });",
    )],
  ];

  rejectAll(t, 'R3 P1-1/P1-2/M3a 终极清零负测', [...p11Cases, ...p12Cases, ...m3aCases]);

  // 正测对照：正常 class constructor 零误杀 + 仅将 tex 消费于非返回 THREE 材质的 localImport 零误杀
  proveAll(t, 'R3 正测对照：class constructor 与合规 THREE 场景消费 tex 零误杀', [
    ['正常 class Helper { constructor(x) { this.x = x; } } 零误杀', noWritePage(
      'class Helper { constructor(x) { this.x = x; } }\nconst h = new Helper(24);\nconst n = h.x;',
    )],
    ['合规 localImport 仅将 tex 消费于内部 THREE.MeshStandardMaterial（不返回 tex/mat）照常放行', withMods(
      [
        { path: 'tex.js', source: texModSrc },
        {
          path: 'acts.js',
          source: [
            "import * as THREE from 'three';",
            'function buildAct(tex) {',
            '  const group = new THREE.Group();',
            '  const mat = new THREE.MeshStandardMaterial({ map: tex });',
            '  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);',
            '  group.add(mesh);',
            '  return { group, update(p, t) { return p + t; } };',
            '}',
            'export function createActs(tex) { return { A01: buildAct(tex) }; }',
          ].join('\n'),
        },
      ],
      "import { makeTex } from './tex.js';\nimport { createActs } from './acts.js';",
      "const tex = makeTex();\nconst acts = createActs(tex);\nconst picked = acts[id === 'S2' ? 'A01' : 'A01'];\nconst d = picked ? 24 : 24;",
    )],
  ]);
});
