import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { computeFrameCacheKey } from '../jobs/cache.mjs';
import { openShotCache } from '../jobs/index.mjs';
import * as pipeline from './pipeline.mjs';
import * as runtime from './runtime.mjs';
import { REPO, sha256, noFfmpeg, tmpRoot, lutPath, writeText, makeEngineRoot, makeIsolatedServerRepo, singleThreeFilm, dualShotFilm, lockOf, fakePool, firstRed, allReds } from './test.cache-engine-digest.fixtures.mjs';

import './test.cache-engine-digest.live.mjs';
import './test.cache-engine-digest.invalidation.mjs';

/* ---------------- 1. engineCodeDigest 与 liveCardsDigest 单元测试 ---------------- */

test('进程启动后 foundation 固定快照，frame-wire 仅 three 还读取页面版本', async () => {
  const root = makeIsolatedServerRepo('foundation-frame-wire');
  const { engineCodeDigest } = await import(pathToFileURL(join(root, 'beiming/api/runtime.mjs')));
  for (const rel of ['core/foundation/atomic-fs.mjs', 'core/backends/page/frame-wire.mjs']) {
    const sources = ['three', 'blender', 'core', 'custom'];
    const prior = sources.map(source => engineCodeDigest(source, { effective: true }));
    const disk = engineCodeDigest('core');
    writeText(root, rel, `${readFileSync(join(root, rel), 'utf8')}\n`);
    assert.notEqual(engineCodeDigest('core'), disk);
    for (const [index, source] of sources.entries()) {
      assert.equal(engineCodeDigest(source, { effective: true }) !== prior[index],
        rel.endsWith('frame-wire.mjs') && source === 'three', `${source} ${rel}`);
    }
  }
});

test('共享 EXR 实现变动使各帧源引擎摘要失效', () => {
  const root = makeEngineRoot('core-comp-digest');
  const digest = () => ['three', 'blender', 'core'].map(source => runtime.engineCodeDigest(source, { root }));
  writeText(root, 'core/comp/exr.mjs', 'export const version = 1;\n');
  const before = digest();
  writeText(root, 'core/comp/exr.mjs', 'export const version = 2;\n');
  digest().forEach((value, index) => assert.notEqual(value, before[index]));
});

test('digest manifest covers every runtime directory, file, and exclusion by source', () => {
  const root = makeEngineRoot('manifest');
  const sharedDirs = ['core', 'beiming/kernel/eval', 'routes/c-style/fonts', 'packages/audio'];
  const probe = ['beiming/sources/scene-probe-plan.mjs', 'beiming/sources/scene-probe-measure.mjs'];
  const cases = [
    ['three', ['beiming/sources/three', 'beiming/host/page'], [...probe, 'beiming/cards/two-d/stage.js']],
    ['blender', ['beiming/sources/blender'], [...probe, 'beiming/host/page/scene-probe-plan.mjs', 'beiming/host/page/measure.js', 'beiming/sources/three/hosts.mjs']],
    ['custom', ['beiming/sources/custom'], []],
    ['../invalid', [], []],
  ];
  const excluded = ['packages/audio/bench.mjs', 'core/backends/bench.mjs', 'core/backends/bench-sender.mjs',
    'packages/audio/meter.TEST.js', 'packages/audio/notes.MD',
    ...['out', '__pycache__', '.git', 'node_modules'].map(dir => `packages/audio/${dir}/nested.js`)];
  assert.deepEqual(runtime.engineCodeExclusions, {
    dirs: ['out', '__pycache__', '.git', 'node_modules'], paths: ['packages/audio/bench.mjs', 'core/backends/bench.mjs'],
    names: [/\.test\./i, /\.md$/i, /^bench.*\.mjs$/i],
  });
  for (const [source, dirs, files] of cases) {
    const digest = () => runtime.engineCodeDigest(source, { root });
    assert.deepEqual(runtime.engineCodeDirs(source).sort(), [...sharedDirs, ...dirs].sort());
    assert.deepEqual(runtime.engineCodeFiles(source).sort(), ['beiming/comp/audio.mjs', ...files].sort());
    const included = [...runtime.engineCodeDirs(source).map(dir => `${dir}/sentinel.mjs`), ...runtime.engineCodeFiles(source)];
    for (const [paths, changes] of [[included, true], [excluded, false]]) {
      for (const path of paths) {
        writeText(root, path, 'first');
        const before = digest();
        writeText(root, path, 'second');
        assert.equal(digest() !== before, changes, `${source} ${path}`);
      }
    }
  }
});

test('O11 探针共享依赖使 three 和 Blender 的缓存签名更新', () => {
  const root = makeEngineRoot('scene-probe-digest');
  const digest = (source) => runtime.engineCodeDigest(source, { root });
  const legacy = digest('legacy-page');
  for (const file of [
    'beiming/sources/scene-probe-plan.mjs',
    'beiming/sources/scene-probe-measure.mjs',
    'beiming/host/page/scene-probe-plan.mjs',
    'beiming/host/page/measure.js',
    'beiming/sources/three/hosts.mjs',
  ]) {
    writeText(root, file, '// v1\n');
    const before = [digest('three'), digest('blender')];
    writeText(root, file, '// v2\n');
    assert.notEqual(digest('three'), before[0], file);
    assert.notEqual(digest('blender'), before[1], file);
    assert.equal(digest('legacy-page'), legacy, file);
  }
});

test('迁出 sources/three 的二维舞台 stage.js 登记进 three 运行时摘要：热改实时失效且不波及 blender/core', async () => {
  const stage = 'beiming/cards/two-d/stage.js';
  const others = ['blender', 'core'];
  const digestWith = (fn) => Object.fromEntries(['three', ...others].map(source => [source, fn(source)]));

  // 外部 root：two-d.js 迁出后实现落在 sources/three 扫描目录之外，必须按文件登记才进 three 摘要
  const root = makeEngineRoot('two-d-stage-digest');
  const before = digestWith(source => runtime.engineCodeDigest(source, { root }));
  writeText(root, stage, 'export const STAGE = 1;\n');
  const staged = digestWith(source => runtime.engineCodeDigest(source, { root }));
  assert.notEqual(staged.three, before.three, '改 stage.js 必须实时改变 three 摘要');
  for (const source of others) assert.equal(staged[source], before[source], `改 stage.js 不改变 ${source} 摘要`);
  writeText(root, stage, 'export const STAGE = 2;\n');
  const revised = digestWith(source => runtime.engineCodeDigest(source, { root }));
  assert.notEqual(revised.three, staged.three, '再改 stage.js，three 摘要确定性再变');
  assert.equal(runtime.engineCodeDigest('three', { root }), revised.three, '未改动时 three 摘要确定性一致');
  for (const source of others) assert.equal(revised[source], staged[source], `再改 stage.js 不改变 ${source} 摘要`);
  assert.ok(runtime.engineCodeFiles('three').includes(stage), 'stage.js 必须登记进 engineCodeFiles(three) 清单');
  for (const source of others) assert.ok(!runtime.engineCodeFiles(source).includes(stage), `stage.js 不登记进 engineCodeFiles(${source}) 清单`);

  // 常驻进程：stage.js 由浏览器经页面宿主按请求从磁盘现读（two-d.js 只是薄 re-export），不是 Node 启动期静态加载的模块，
  // 热改磁盘后 effective 摘要必须立即跟随磁盘，而不是停在启动期快照
  const repo = makeIsolatedServerRepo('two-d-stage-hot-edit');
  const iso = await import(pathToFileURL(join(repo, 'beiming/api/runtime.mjs')).href);
  const disk = () => iso.engineCodeDigest('three');
  const effective = () => iso.engineCodeDigest('three', { effective: true });
  const initial = effective();
  const blenderBefore = iso.engineCodeDigest('blender');
  assert.equal(initial, disk(), '启动时未改磁盘，effective 与磁盘摘要严格一致');
  writeText(repo, stage, `${readFileSync(join(repo, stage), 'utf8')}\n// two-d-stage-hot-edit\n`);
  assert.notEqual(disk(), initial, 'effective=false 实时感知磁盘 stage.js 热改');
  assert.notEqual(effective(), initial, '浏览器现读的 stage.js 热改后 effective=true 立即脱离旧键');
  assert.equal(effective(), disk(), 'stage.js 仅浏览器加载：热改后有效摘要与磁盘摘要一致，不产生 #in-process 混合键');
  assert.equal(iso.engineCodeDigest('blender'), blenderBefore, '热改 stage.js 不改变 blender 摘要');
});

test('engineCodeDigest 实时无缓存、按帧源隔离、跳过非运行时文件并防改名与空目录碰撞', () => {
  assert.equal(typeof runtime.engineCodeDigest, 'function', 'runtime.mjs 必须导出 engineCodeDigest');
  const root = makeEngineRoot('unit-digest');

  const dThree1 = runtime.engineCodeDigest('three', { root });
  const dBlender1 = runtime.engineCodeDigest('blender', { root });
  assert.match(dThree1, /^sha256:[a-f0-9]{64}$/);
  assert.match(dBlender1, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(dThree1, dBlender1);
  assert.equal(runtime.engineCodeDigest('three', { root }), dThree1, '未改动时确定性一致');

  // 跳过 *.test.*、*.md、out/、__pycache__/、.git/、node_modules/
  writeText(root, 'beiming/sources/three/extra.test.mjs', 'test content');
  writeText(root, 'beiming/sources/three/README.md', '# doc');
  writeText(root, 'beiming/sources/three/out/tmp.js', 'out');
  writeText(root, 'beiming/sources/three/__pycache__/a.pyc', 'pyc');
  writeText(root, 'beiming/sources/three/.git/HEAD', 'ref: refs/heads/main');
  writeText(root, 'beiming/sources/three/node_modules/pkg/index.js', 'pkg');
  writeText(root, 'routes/c-style/fonts/README.md', '# fonts doc');
  assert.equal(runtime.engineCodeDigest('three', { root }), dThree1, '非运行时文件与排除目录不改变摘要');

  // 改 three 仅变 three，不变 blender
  writeText(root, 'beiming/sources/three/source.js', 'export const THREE_SRC = 2;\n');
  const dThree2 = runtime.engineCodeDigest('three', { root });
  assert.notEqual(dThree2, dThree1, '改 three 源码实时改变 three 摘要（无启动期缓存）');
  assert.equal(runtime.engineCodeDigest('blender', { root }), dBlender1, '改 three 源码不改变 blender 摘要');

  // 改 host/page 仅变 three，不变 blender
  writeText(root, 'beiming/host/page/runtime.js', 'export const PAGE_HOST = 2;\n');
  const dThree3 = runtime.engineCodeDigest('three', { root });
  assert.notEqual(dThree3, dThree2, '改 host/page 实时改变 three 摘要');
  assert.equal(runtime.engineCodeDigest('blender', { root }), dBlender1, '改 host/page 不改变 blender 摘要');

  // 改 blender 仅变 blender，不变 three
  writeText(root, 'beiming/sources/blender/worker.py', 'BLENDER_WORKER = 2\n');
  const dBlender2 = runtime.engineCodeDigest('blender', { root });
  assert.notEqual(dBlender2, dBlender1, '改 blender 源码实时改变 blender 摘要');
  assert.equal(runtime.engineCodeDigest('three', { root }), dThree3, '改 blender 源码不改变 three 摘要');

  // 改 kernel/eval 同时变 three 与 blender
  writeText(root, 'beiming/kernel/eval/events.mjs', 'export const EVENTS_VER = 2;\n');
  const dThree4 = runtime.engineCodeDigest('three', { root });
  const dBlender3 = runtime.engineCodeDigest('blender', { root });
  assert.notEqual(dThree4, dThree3, '改 kernel/eval 改变 three 摘要');
  assert.notEqual(dBlender3, dBlender2, '改 kernel/eval 改变 blender 摘要');

  // 改字体文件（fonts.json 与 .woff2/.ttf/.otf）同时变 three 与 blender
  writeText(root, 'routes/c-style/fonts/mashanzheng-00.woff2', 'WOFF2-BYTES-V2');
  const dThree5 = runtime.engineCodeDigest('three', { root });
  const dBlender4 = runtime.engineCodeDigest('blender', { root });
  assert.notEqual(dThree5, dThree4, '改 .woff2 字体改变 three 摘要');
  assert.notEqual(dBlender4, dBlender3, '改 .woff2 字体改变 blender 摘要');

  writeText(root, 'routes/c-style/fonts/fonts.json', '{"version":2,"fonts":["demo"]}\n');
  const dThree6 = runtime.engineCodeDigest('three', { root });
  const dBlender5 = runtime.engineCodeDigest('blender', { root });
  assert.notEqual(dThree6, dThree5, '改 fonts.json 改变 three 摘要');
  assert.notEqual(dBlender5, dBlender4, '改 fonts.json 改变 blender 摘要');

  // 文件改名碰撞防护：内容完全相同但文件名改名后摘要必变
  const fileA = writeText(root, 'beiming/sources/three/alpha.js', 'export const SAME = 42;\n');
  const beforeRename = runtime.engineCodeDigest('three', { root });
  renameSync(fileA, join(root, 'beiming/sources/three/beta.js'));
  const afterRename = runtime.engineCodeDigest('three', { root });
  assert.notEqual(afterRename, beforeRename, '同内容文件改名摘要必须变化');

  // 其他帧源：无目录时含共用输入且区分 missing / 空目录，有目录时纳入 beiming/sources/<source>/
  const dCustomMissing = runtime.engineCodeDigest('custom', { root });
  mkdirSync(join(root, 'beiming/sources/custom'), { recursive: true });
  const dCustomEmpty = runtime.engineCodeDigest('custom', { root });
  assert.notEqual(dCustomEmpty, dCustomMissing, '空目录与目录不存在不能碰撞');
  writeText(root, 'beiming/sources/custom/render.mjs', 'export const CUSTOM = 1;\n');
  const dCustomWithFile = runtime.engineCodeDigest('custom', { root });
  assert.notEqual(dCustomWithFile, dCustomEmpty, '其他帧源目录代码进摘要');
  assert.equal(runtime.engineCodeDigest('three', { root }), afterRename, '其他帧源变动不影响 three');
});

test('engineCodeDigest 完整纳入 core/kernel，修改 time.mjs 或 interp.mjs 注释立即使摘要变化', () => {
  const root = makeEngineRoot('unit-core-kernel-digest');
  for (const source of ['three', 'blender', 'core']) {
    let previous = runtime.engineCodeDigest(source, { root });
    for (const rel of ['core/kernel/time.mjs', 'core/kernel/interp.mjs']) {
      writeText(root, rel, `${readFileSync(join(root, rel), 'utf8')}// digest regression\n`);
      const next = runtime.engineCodeDigest(source, { root });
      assert.notEqual(next, previous, `${source}: ${rel} 必须进入引擎代码摘要`);
      previous = next;
    }
  }
});

test('liveCardsDigest 按次实时哈希指定卡的非测试文件、不扫描无关卡、合成卡名确定性标 missing', () => {
  assert.equal(typeof runtime.liveCardsDigest, 'function', 'runtime.mjs 必须导出 liveCardsDigest');
  const root = makeEngineRoot('unit-cards');

  const dTitle1 = runtime.liveCardsDigest(['overlay.title'], { root });
  const dCycles1 = runtime.liveCardsDigest(['blender.cycles'], { root });
  assert.match(dTitle1, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(dTitle1, dCycles1);
  assert.equal(
    runtime.liveCardsDigest(['overlay.title', 'time.events'], { root }),
    runtime.liveCardsDigest(['time.events', 'overlay.title'], { root }),
    '卡列表顺序不影响摘要',
  );

  // 改测试文件与文档不影响摘要
  writeText(root, 'beiming/cards/two-d/overlay-title/selftest.test.mjs', 'export const TEST_ONLY = 99;\n');
  writeText(root, 'beiming/cards/two-d/overlay-title/README.md', '# title card\n');
  assert.equal(runtime.liveCardsDigest(['overlay.title'], { root }), dTitle1);

  // 改 overlay.title 运行时实现仅改变 overlay.title，不影响 blender.cycles
  writeText(root, 'beiming/cards/two-d/overlay-title/three.js', 'export const TITLE_CARD = 2;\n');
  const dTitle2 = runtime.liveCardsDigest(['overlay.title'], { root });
  assert.notEqual(dTitle2, dTitle1, '改卡代码实时变化');
  assert.equal(runtime.liveCardsDigest(['blender.cycles'], { root }), dCycles1, '不扫描无关卡');

  // 找不到的合成测试卡名确定性标记 missing
  const dMissingA = runtime.liveCardsDigest(['synthetic.missing-a'], { root });
  const dMissingB = runtime.liveCardsDigest(['synthetic.missing-b'], { root });
  const dEmpty = runtime.liveCardsDigest([], { root });
  assert.equal(dMissingA, runtime.liveCardsDigest(['synthetic.missing-a'], { root }));
  assert.notEqual(dMissingA, dMissingB);
  assert.notEqual(dMissingA, dEmpty);
});

/* ---------------- 2. threeImage 与 blenderImage 绑定引擎代码与字体 ---------------- */

test('threeImage 与 blenderImage 实时纳入引擎代码与字体摘要，不再仅哈希上游构建或版本串', () => {
  // 真实仓库对照复现脚本 cache/engine-change.mjs 第 23-24 行
  const threeModule = join(REPO, 'node_modules/three/build/three.module.js');
  const rawUpstreamOnly = `sha256:${sha256(readFileSync(threeModule))}`;
  assert.notEqual(runtime.threeImage(), rawUpstreamOnly, 'threeImage() 不得再仅等于 three.module.js 摘要');
  const rawBlenderOnly = `sha256:${sha256(Buffer.from('blender 5.2.0 cycles'))}`;
  assert.notEqual(runtime.blenderImage('5.2.0'), rawBlenderOnly, 'blenderImage() 不得再仅等于版本字符串摘要');

  const root = makeEngineRoot('unit-images');
  const t1 = runtime.threeImage({ root });
  const b1 = runtime.blenderImage('5.2.0', { root });
  assert.match(t1, /^sha256:[a-f0-9]{64}$/);
  assert.match(b1, /^sha256:[a-f0-9]{64}$/);

  // 改 three 代码：threeImage 立即变，blenderImage 不变
  writeText(root, 'beiming/sources/three/source.js', 'export const THREE_SRC = 99;\n');
  const t2 = runtime.threeImage({ root });
  assert.notEqual(t2, t1);
  assert.equal(runtime.blenderImage('5.2.0', { root }), b1);

  // 改 blender 代码：blenderImage 立即变，threeImage 不变
  writeText(root, 'beiming/sources/blender/runtime.py', 'BLENDER_RUNTIME = 99\n');
  const b2 = runtime.blenderImage('5.2.0', { root });
  assert.notEqual(b2, b1);
  assert.equal(runtime.threeImage({ root }), t2);

  // 改字体：两者同时变
  writeText(root, 'routes/c-style/fonts/demo.otf', 'OTF-BYTES-V2');
  const t3 = runtime.threeImage({ root });
  const b3 = runtime.blenderImage('5.2.0', { root });
  assert.notEqual(t3, t2);
  assert.notEqual(b3, b2);

  // 上游 three.module.js / blender version 仍然参与哈希
  writeText(root, 'node_modules/three/build/three.module.js', 'export * from "./three.core.js";\n');
  const t4 = runtime.threeImage({ root });
  assert.notEqual(t4, t3, 'three.module.js 进摘要');
  const core = join(root, 'node_modules/three/build/three.core.js');
  writeText(root, 'node_modules/three/build/three.core.js', 'export const REVISION = "187", changed = true;\n');
  assert.notEqual(runtime.threeImage({ root }), t4, '同版本 three.core.js 字节改变也必须失效');
  renameSync(core, `${core}.missing`);
  assert.throws(() => runtime.threeImage({ root }), { code: 'ENOENT' });
  assert.notEqual(runtime.blenderImage('5.2.1', { root }), b3, 'blender 版本号仍进摘要');
});

/* ---------------- 3. 缺陷 #1 复现与回归：旧锁不改、仅改代码/字体/卡必重渲且不混帧 ---------------- */

test('缺陷 #1 场景 1：同一片子 + 同一份旧锁，仅改帧源/宿主/求值核/字体/卡文件，第 2 轮命中 0 帧并产出新像素', { skip: noFfmpeg }, async (t) => {
  const mutations = [
    ['three 帧源代码', 'beiming/sources/three/source.js', 'export const THREE_SRC = 2;\n'],
    ['page 页面宿主代码', 'beiming/host/page/runtime.js', 'export const PAGE_HOST = 2;\n'],
    ['kernel/eval 求值核', 'beiming/kernel/eval/time.mjs', 'export const TIME_VER = 2;\n'],
    ['字体清单 fonts.json', 'routes/c-style/fonts/fonts.json', '{"version":2,"fonts":["demo"]}\n'],
    ['字体二进制 .woff2', 'routes/c-style/fonts/mashanzheng-00.woff2', 'WOFF2-BYTES-V2'],
    ['镜头所用卡实现代码', 'beiming/cards/two-d/overlay-title/three.js', 'export const TITLE_CARD = 2;\n'],
  ];

  for (const [idx, [label, relPath, nextText]] of mutations.entries()) {
    await t.test(label, async () => {
      const engineRoot = makeEngineRoot(`sc1-${idx}`);
      const workRoot = join(tmpRoot, `sc1-work-${idx}`);
      mkdirSync(workRoot, { recursive: true });
      const film = singleThreeFilm();
      const lock = lockOf(engineRoot); // 故意保持同一份旧锁不变
      const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));
      const plan = [{ shot: film.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }];

      const oldPool = fakePool(0);
      const r1 = await pipeline.renderPlan({
        film, lock, filmDir: workRoot, tier: 'final', plan, outDir: join(workRoot, 'job-1'),
        pool: oldPool, lutPath, cache, engineRoot,
      });
      assert.deepEqual([r1.renderedFrames, r1.cachedFrames, firstRed(r1)], [12, 0, 0.2]);

      // 仅修改引擎/宿主/求值核/字体/卡文件，片子和锁一字未动
      writeText(engineRoot, relPath, nextText);

      const newPool = fakePool(0.3);
      const r2 = await pipeline.renderPlan({
        film, lock, filmDir: workRoot, tier: 'final', plan, outDir: join(workRoot, 'job-2'),
        pool: newPool, lutPath, cache, engineRoot,
      });
      assert.deepEqual([r2.renderedFrames, r2.cachedFrames, newPool.renders], [12, 0, 12], `${label} 变更后必须命中 0 帧并完整重渲 12 帧`);
      assert.equal(firstRed(r2), 0.5, `${label} 变更后必须产出新像素 0.500，不能复出旧帧 0.200`);
    });
  }
});

test('镜头快门以帧起点为中心、在帧起点关上：出片链渲镜头第一帧时把窗口截到镜头之内（时间键契约 5.5），别的帧照镜头；第一帧的缓存键记截过的子帧相位', { skip: noFfmpeg }, async () => {
  const engineRoot = makeEngineRoot('shutter-first-frame');
  const workRoot = join(tmpRoot, 'shutter-first-frame-work');
  mkdirSync(workRoot, { recursive: true });
  const lock = lockOf(engineRoot);
  for (const [position, first, firstSubs, subs] of [
    ['center', { shutter: { angleDeg: 90, position: 'start' } }, [0.125], [0]],
    ['end', { shutter: { angleDeg: 0, samples: 1, position: 'start' } }, [0], [-0.25]],
  ]) {
    const film = singleThreeFilm();
    film.shots[0].shutter = { angleDeg: 180, samples: 1, position };
    const pool = fakePool(0);
    await pipeline.renderPlan({ film, lock, filmDir: workRoot, tier: 'final', plan: [{ shot: film.shots[0], frames: [0, 1] }], outDir: join(workRoot, `run-${position}`), pool, lutPath, engineRoot });
    assert.deepEqual(pool.opts.s02, [[0, first], [1, {}]], position);
    const inputs = pipeline.buildShotCacheInputs({ film, lock, shot: film.shots[0], filmDir: workRoot, tier: 'final', engineRoot });
    assert.deepEqual([inputs.subs, inputs.firstSubs], [subs, firstSubs], position);
  }
  // 从帧起点打开的镜头不另记第一帧，缓存键的输入和加这个功能之前一样
  const film = singleThreeFilm();
  film.shots[0].shutter = { angleDeg: 180, samples: 1 };
  assert.equal('firstSubs' in pipeline.buildShotCacheInputs({ film, lock, shot: film.shots[0], filmDir: workRoot, tier: 'final', engineRoot }), false);
});

test('缺陷 #1 场景 2：半途中断（先渲 0..5）后改引擎代码再续渲（0..11），全部 12 帧以新版重渲绝不混帧；同作业内共享快照', { skip: noFfmpeg }, async () => {
  const engineRoot = makeEngineRoot('sc2-resume');
  const workRoot = join(tmpRoot, 'sc2-work');
  mkdirSync(workRoot, { recursive: true });
  const film = singleThreeFilm();
  const lock = lockOf(engineRoot);
  const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));

  // 半途渲染 0..5（旧代码）
  const r1 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3, 4, 5] }],
    outDir: join(workRoot, 'mix-1'),
    pool: fakePool(0), lutPath, cache, engineRoot,
  });
  assert.deepEqual([r1.renderedFrames, r1.cachedFrames], [6, 0]);

  // 改引擎代码后再续渲全镜 0..11（片子与锁未动）
  writeText(engineRoot, 'beiming/sources/three/source.js', 'export const THREE_SRC = 2;\n');
  const r2 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }],
    outDir: join(workRoot, 'mix-2'),
    pool: fakePool(0.3), lutPath, cache, engineRoot,
  });
  assert.deepEqual([r2.renderedFrames, r2.cachedFrames], [12, 0], '续渲必须命中 0 帧，整镜重渲');
  const expectedNew = Array.from({ length: 12 }, (_, f) => Number((0.5 + 0.002 * f).toFixed(3)));
  assert.deepEqual(allReds(r2), expectedNew, '全部 12 帧必须都是新版像素，严禁 0..5 混入旧版 0.20x');

  // 同一作业内共享作业开始时的引擎快照，下一作业才重算
  const cacheIntra = openShotCache(join(workRoot, 'deliver-intra', '.shot-cache'));
  let framesDone = 0;
  const rIntra1 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3] }],
    outDir: join(workRoot, 'intra-1'),
    pool: fakePool(0.3), lutPath, cache: cacheIntra, engineRoot,
    onFrame() {
      framesDone++;
      if (framesDone === 2) {
        // 作业中途改盘，本作业 0..3 应全写入同一份快照键，下一作业再重算失效
        writeText(engineRoot, 'beiming/sources/three/source.js', 'export const THREE_SRC = 3;\n');
      }
    },
  });
  assert.deepEqual([rIntra1.renderedFrames, rIntra1.cachedFrames], [4, 0]);
  // 验证下一作业立即感知到 THREE_SRC = 3，全部重渲
  const rIntra2 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3] }],
    outDir: join(workRoot, 'intra-2'),
    pool: fakePool(0.4), lutPath, cache: cacheIntra, engineRoot,
  });
  assert.deepEqual([rIntra2.renderedFrames, rIntra2.cachedFrames], [4, 0], '下一作业立即感知到磁盘变更并重渲');
});

test('缺陷 #1 场景 3：帧源与卡按依赖隔离失效，kernel/eval 与字体变动使双镜头同失效；layerL2 同步 engineRoot 失效缓存', { skip: noFfmpeg }, async () => {
  const engineRoot = makeEngineRoot('sc3-isolation');
  const workRoot = join(tmpRoot, 'sc3-work');
  mkdirSync(workRoot, { recursive: true });
  const film = dualShotFilm();
  const lock = lockOf(engineRoot);
  const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));
  const plan = film.shots.map((shot) => ({ shot, frames: Array.from({ length: shot.out - shot.in }, (_, i) => shot.in + i) }));
  let seq = 0;
  const run = (bias = 0, opts = {}) => pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final', plan,
    outDir: join(workRoot, `run-${++seq}`), pool: fakePool(bias, opts), lutPath, cache, engineRoot,
  });

  const cold = await run(0);
  assert.deepEqual(cold.shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ]);

  // 1) 改 three 代码：仅 s02 失配，s01 100% 命中
  writeText(engineRoot, 'beiming/sources/three/source.js', 'export const THREE_SRC = 2;\n');
  assert.deepEqual((await run(0.1)).shots, [
    { shot: 's01', renderedFrames: 0, cachedFrames: 12 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '改 three 仅使 three 镜头失配');

  // 2) 改 blender 代码：仅 s01 失配，s02 100% 命中
  writeText(engineRoot, 'beiming/sources/blender/worker.py', 'BLENDER_WORKER = 2\n');
  assert.deepEqual((await run(0.2)).shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 0, cachedFrames: 12 },
  ], '改 blender 仅使 blender 镜头失配');

  // 3) 改 overlay.title 卡代码：仅 s02 失配，s01 100% 命中
  writeText(engineRoot, 'beiming/cards/two-d/overlay-title/three.js', 'export const TITLE_CARD = 2;\n');
  assert.deepEqual((await run(0.25)).shots, [
    { shot: 's01', renderedFrames: 0, cachedFrames: 12 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '改 overlay.title 卡仅使使用该卡的 s02 失配');

  // 4) 改 blender.cycles 卡代码：仅 s01 失配，s02 100% 命中
  writeText(engineRoot, 'beiming/cards/mechanism/blender-cycles/cycles.py', 'CYCLES_CARD = 2\n');
  assert.deepEqual((await run(0.3)).shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 0, cachedFrames: 12 },
  ], '改 blender.cycles 卡仅使使用该卡的 s01 失配');

  // 5) 改 kernel/eval：双镜头均失配
  writeText(engineRoot, 'beiming/kernel/eval/interp.mjs', 'export const INTERP_VER = 2;\n');
  assert.deepEqual((await run(0.35)).shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '改 kernel/eval 使两类镜头均失配');

  // 6) 改字体：双镜头均失配
  writeText(engineRoot, 'routes/c-style/fonts/mashanzheng-00.woff2', 'WOFF2-BYTES-V2');
  const afterFont = await run(0.4);
  assert.deepEqual(afterFont.shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '改字体使两类镜头均失配');

  // 7) layerL2 独立核验模式（不传 versions）传 engineRoot 必须按同一键失效坏镜头缓存
  const badRes = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final', plan: [plan[1]],
    outDir: join(workRoot, `run-${++seq}`), pool: fakePool(0.4, { failBbox: true }), lutPath, cache: undefined,
  });
  const l2 = await pipeline.layerL2({
    film, lock, filmDir: workRoot, shots: [film.shots[1]], records: badRes.records,
    pool: fakePool(0.4), scratch: join(workRoot, 'l2-scratch'), cache, tier: 'final', engineRoot,
  });
  assert.equal(l2.ok, false, '坏包围盒必须判 L2 未过');
  const afterRetire = await run(0.4);
  assert.deepEqual(afterRetire.shots, [
    { shot: 's01', renderedFrames: 0, cachedFrames: 12 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], 'layerL2 传 engineRoot 必须精确作废 s02 在该 engineRoot 下的缓存而不误伤 s01');
});

/* ---------------- 4. 缺陷 #4 复现与回归：全片事件表进键 ---------------- */

test('缺陷 #4 场景 4：全片任意事件变更使全片所有镜头缓存键失效，runtimeEnv 仍严格保持 5 个 ENV_KEYS', { skip: noFfmpeg }, async () => {
  const engineRoot = makeEngineRoot('sc4-events');
  const workRoot = join(tmpRoot, 'sc4-work');
  mkdirSync(workRoot, { recursive: true });
  const film = dualShotFilm();
  const lock = lockOf(engineRoot);

  // buildShotCacheInputs 必须将完整全片事件表写入每个镜头键，且保持 5 个 ENV_KEYS 不变
  const [inS01, inS02] = film.shots.map((shot) => pipeline.buildShotCacheInputs({ film, lock, shot, filmDir: workRoot, tier: 'final', engineRoot }));
  assert.deepEqual(Object.keys(inS01.runtimeEnv).sort(), ['browserBuild', 'driver', 'gpuBackend', 'runtimeVersion', 'source']);
  assert.deepEqual(inS01.events.map((e) => [e.kind, e.frame, e.id]), [['cut', 12, 'cut.12'], ['named', 12, 'title']]);
  assert.deepEqual(inS01.events, inS02.events, 's01 与 s02 纳入同一份完整全片事件表');

  // 键输入必须能直接通过 jobs/cache.mjs computeFrameCacheKey 严格校验
  const { determinism, tier, samples, size, subs, layers, ...fiveS01 } = inS01;
  const k1 = computeFrameCacheKey({ ...fiveS01, renderSpec: { tier, samples, size, frame: 0, subs, layers } });

  const filmEventMoved = structuredClone(film);
  filmEventMoved.events[0].frame = 'cut(12) + 2';
  const { determinism: _d, tier: _t, samples: _sa, size: _sz, subs: _su, layers: _l, ...fiveS01Moved } =
    pipeline.buildShotCacheInputs({ film: filmEventMoved, lock, shot: filmEventMoved.shots[0], filmDir: workRoot, tier: 'final', engineRoot });
  const k2 = computeFrameCacheKey({ ...fiveS01Moved, renderSpec: { tier, samples, size, frame: 0, subs, layers } });
  assert.notEqual(k2.key, k1.key, '改 s02 的事件必须使 s01 缓存键变化');

  // 端到端 renderPlan：先冷渲，改 s02 的事件或新增 s02 事件均使 s01 与 s02 同时重渲；仅改 s02 参数仍命中 s01
  const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));
  let seq = 0;
  const runFilm = (f) => pipeline.renderPlan({
    film: f, lock, filmDir: workRoot, tier: 'final',
    plan: f.shots.map((shot) => ({ shot, frames: Array.from({ length: shot.out - shot.in }, (_, i) => shot.in + i) })),
    outDir: join(workRoot, `ev-${++seq}`), pool: fakePool(0), lutPath, cache, engineRoot,
  });

  await runFilm(film);
  const onlyParam = structuredClone(film);
  onlyParam.shots[1].cards[0].params.text = 'ONLY_S02';
  assert.deepEqual((await runFilm(onlyParam)).shots, [
    { shot: 's01', renderedFrames: 0, cachedFrames: 12 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '仅改 s02 参数时 s01 仍 100% 命中');

  const addedInS02 = structuredClone(onlyParam);
  addedInS02.events.push({ id: 'cue', frame: 18, shot: 's02' });
  assert.deepEqual((await runFilm(addedInS02)).shots, [
    { shot: 's01', renderedFrames: 12, cachedFrames: 0 },
    { shot: 's02', renderedFrames: 12, cachedFrames: 0 },
  ], '在 s02 新增事件必须使 s01 与 s02 缓存键全部失效重渲');
});
