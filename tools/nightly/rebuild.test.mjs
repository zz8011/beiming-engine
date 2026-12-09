// tools/nightly/rebuild.mjs 的单元与实渲集成测试（含正常通过、哈希失配必败、锁失配必败、无浏览器必退 exit 3 的负对照）
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_FRAMES,
  NIGHTLY_REBUILD_FORMAT,
  parseGovernanceInputJson,
  parseRebuildArgs,
  prepareLockedProbeFilm,
  runNightlyRebuild,
} from './rebuild.mjs';
import { renderNightlyMarkdownReport } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const REBUILD_CLI = path.join(HERE, 'rebuild.mjs');

function makeTempDir(t, prefix = 'beiming-nightly-test-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSyntheticRenderer(perturb = () => {}) {
  return async (film, _lock, info) => {
    perturb(film, info);
    const [width, height] = film.output.size;
    const frames = [];
    const deliverables = {};
    for (const shot of film.shots) {
      const bias = shot.shutter?.angleDeg === 90 ? 0.25 : 0;
      for (let f = shot.in; f < shot.out; f++) {
        const color = new Float32Array(width * height * 3);
        const val = (f + 1) / (film.output.frames + 1) + bias;
        color.fill(val);
        frames.push({ frame: f, shot: shot.id, width, height, channels: 3, color });
        deliverables[`${shot.id}/f${String(f).padStart(4, '0')}.color.f32`] = `sha256:${String(f + (bias ? 900 : 100)).padStart(64, '0')}`;
      }
    }
    return { frames, deliverables };
  };
}

test('rebuild-1 注入渲染器正对照：两次独立加锁渲染逐帧逐位一致，写出 report.json 与 controllability.jsonl', async (t) => {
  const outDir = makeTempDir(t);
  const report = await runNightlyRebuild({
    outDir,
    frames: DEFAULT_FRAMES,
    size: [16, 9],
    renderLocked: makeSyntheticRenderer(),
  });

  assert.equal(report.format, NIGHTLY_REBUILD_FORMAT);
  assert.equal(report.ok, true, JSON.stringify(report.error));
  assert.equal(report.pass, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.error, null);
  assert.equal(report.filmId, 'skeleton-calib');
  assert.equal(report.totalFrames, DEFAULT_FRAMES);
  assert.equal(report.identicalFrames, DEFAULT_FRAMES);
  assert.deepEqual(report.failedFrames, []);
  assert.deepEqual(report.mismatchedDeliverables, []);
  assert.equal(report.frames.length, DEFAULT_FRAMES);
  for (const frame of report.frames) {
    assert.equal(frame.identical, true);
    assert.equal(frame.sha256Run1, frame.sha256Run2);
    assert.match(frame.sha256Run1, /^sha256:[0-9a-f]{64}$/);
  }

  const reportFile = path.join(outDir, 'report.json');
  const jsonlFile = path.join(outDir, 'controllability.jsonl');
  assert.deepEqual(report.outputs, [reportFile, jsonlFile]);
  assert.ok(fs.existsSync(reportFile));
  assert.ok(fs.existsSync(jsonlFile));

  const saved = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.equal(saved.pass, true);
  const row = JSON.parse(fs.readFileSync(jsonlFile, 'utf8').trim());
  assert.equal(row.format, 'controllability-row/0.1');
  assert.equal(row.overallPass, true);

  for (const n of [1, 2, 3, 6, 107]) {
    const p = prepareLockedProbeFilm({ frames: n });
    assert.equal(p.film.output.frames, n);
  }
  assert.throws(() => prepareLockedProbeFilm({ frames: 0 }), /frames 必须是 1 到 107/);
  assert.throws(() => prepareLockedProbeFilm({ frames: 108 }), /frames 必须是 1 到 107/);
});

test('rebuild-2 负对照：帧哈希失配、交付件哈希失配、锁被篡改、渲染抛错均必须返回非 0 退出码（exit 1，绝不假绿）', async (t) => {
  const outDir = makeTempDir(t);

  // 1. 第二遍渲染画面漂移 -> exit 1
  const drifted = await runNightlyRebuild({
    outDir,
    frames: 6,
    size: [8, 8],
    renderLocked: makeSyntheticRenderer((film, { run }) => {
      if (run === 2) film.shots[0].shutter.angleDeg = 90;
    }),
  });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.pass, false);
  assert.equal(drifted.exitCode, 1);
  assert.deepEqual(drifted.failedFrames, [0, 1]);
  assert.equal(drifted.identicalFrames, 4);
  assert.equal(drifted.frames[0].identical, false);
  assert.notEqual(drifted.frames[0].sha256Run1, drifted.frames[0].sha256Run2);

  // 2. 帧相同但交付件哈希失配 -> exit 1
  const badDeliv = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [8, 8],
    renderLocked: async (film, lock, info) => {
      const res = await makeSyntheticRenderer()(film, lock, info);
      res.deliverables['master.mp4'] = info.run === 1 ? 'sha256:1111' : 'sha256:2222';
      return res;
    },
  });
  assert.equal(badDeliv.ok, false);
  assert.equal(badDeliv.exitCode, 1);
  assert.deepEqual(badDeliv.mismatchedDeliverables, ['master.mp4']);

  // 3. 锁种子与片子描述不匹配 -> 开渲前拒收，exit 1
  const { film, lock } = prepareLockedProbeFilm({ frames: 3 });
  lock.seeds.s01 += 1;
  let renderCalls = 0;
  const badLock = await runNightlyRebuild({
    outDir: null,
    film,
    lock,
    frames: 3,
    renderLocked: async (...args) => {
      renderCalls++;
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(badLock.ok, false);
  assert.equal(badLock.exitCode, 1);
  assert.equal(renderCalls, 0, '坏锁必须在开渲前被拒收');

  // 4. 非法帧数参数 -> exit 2
  const badFrames = await runNightlyRebuild({ outDir: null, frames: 0, renderLocked: makeSyntheticRenderer() });
  assert.equal(badFrames.ok, false);
  assert.equal(badFrames.exitCode, 2);
});

test('rebuild-3 负对照：无头浏览器缺失或无法启动时必须直接返回 exit 3（绝不跳过当绿灯）', async (t) => {
  const outDir = makeTempDir(t);

  // 1. 探测到无浏览器 -> exit 3
  const noBrowser = await runNightlyRebuild({
    outDir,
    frames: 3,
    browserOk: false,
  });
  assert.equal(noBrowser.ok, false);
  assert.equal(noBrowser.pass, false);
  assert.equal(noBrowser.exitCode, 3);
  assert.equal(noBrowser.error?.code, 'env.browser-missing');

  // 2. startSource 启动浏览器抛错 -> exit 3
  const launchFail = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    browserOk: true,
    startSource: async () => {
      throw new Error("browserType.launch: Executable doesn't exist at /nonexistent/chrome");
    },
  });
  assert.equal(launchFail.ok, false);
  assert.equal(launchFail.exitCode, 3);
  assert.equal(launchFail.error?.code, 'env.browser-launch-failed');

  // 3. CLI 子进程：BEIMING_CHROME 指向不存在的可执行文件时必须 exit 3
  const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;
  const cliNoChrome = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--frames', '3', '--out', path.join(outDir, 'cli-no-chrome'), '--json'],
    {
      encoding: 'utf8',
      env: { ...baseEnv, BEIMING_CHROME: path.join(outDir, 'no-such-chrome-binary') },
      timeout: 60000,
    },
  );
  assert.equal(cliNoChrome.status, 3, `无浏览器时 CLI 必须 exit 3，实际 ${cliNoChrome.status}: ${cliNoChrome.stderr}`);
  const parsed = JSON.parse(cliNoChrome.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 3);

  // 4. CLI 参数解析测试
  const helpRun = spawnSync(process.execPath, [REBUILD_CLI, '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /用法：node tools\/nightly\/rebuild\.mjs/);
  const badFlag = spawnSync(process.execPath, [REBUILD_CLI, '--bad-flag'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
  assert.throws(() => parseRebuildArgs(['--frames', 'abc']), /--frames 需要指定正整数/);
  assert.throws(() => parseRebuildArgs(['--out']), /--out 需要指定目录路径/);
});

test('rebuild-4 静态合规：tools/nightly/rebuild.mjs 中所有动态 import() 均使用 pathToFileURL(...).href', () => {
  const src = fs.readFileSync(REBUILD_CLI, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const dynamicImports = [...src.matchAll(/\bimport\s*\(([^\n;]+)\)/g)].map((m) => m[1].trim());
  assert.ok(dynamicImports.length >= 1, 'rebuild.mjs 应包含动态 import()');
  for (const expr of dynamicImports) {
    assert.match(expr, /^pathToFileURL\b[\s\S]*\.href$/, `动态 import(${expr}) 必须使用 pathToFileURL(...).href`);
  }
});

test('rebuild-5 页面宿主真实渲染：本机有无头浏览器时真跑两次独立进程重建并核验负对照', async (t) => {
  const { browserOk } = await import(pathToFileURL(path.join(REPO, 'tests', 'ci', 'browser.mjs')).href);
  if (!browserOk) {
    t.skip('本机未安装无头浏览器，跳过真实页面宿主渲染（无浏览器 exit 3 已在 rebuild-3 验证）');
    return;
  }

  const outDir = makeTempDir(t);
  // 1. 真实页面宿主两次独立浏览器进程渲染（3 个镜头共 3 帧）
  const report = await runNightlyRebuild({
    outDir,
    frames: 3,
    size: [160, 90],
  });
  assert.equal(report.ok, true, JSON.stringify(report.error));
  assert.equal(report.pass, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.totalFrames, 3);
  assert.equal(report.identicalFrames, 3);
  assert.equal(report.frames.length, 3);
  assert.deepEqual(report.frames.map((f) => f.shot), ['s01', 's02', 's03']);
  for (const f of report.frames) {
    assert.equal(f.identical, true);
    assert.equal(f.sha256Run1, f.sha256Run2);
  }

  // 2. 真实页面宿主负对照：第二遍扰动 s01 快门角，真实渲染出的第 0 帧哈希必须失配且 exitCode 为 1
  const negReport = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [160, 90],
    perturb: (film, { run }) => {
      if (run === 2) film.shots[0].shutter.angleDeg = 90;
    },
  });
  assert.equal(negReport.ok, false);
  assert.equal(negReport.pass, false);
  assert.equal(negReport.exitCode, 1);
  assert.deepEqual(negReport.failedFrames, [0]);
  assert.equal(negReport.frames[0].identical, false);
  assert.equal(negReport.frames[1].identical, true);
  assert.equal(negReport.frames[2].identical, true);
});

test('rebuild-6 回归：原始全量时间轴存在缺口（s02.in=50 / s01.out=49）或事件越界时，默认抽样也必须退出 1（消除 gap-default 假绿）', async () => {
  const fixturesDir = path.join(REPO, 'beiming', 'kernel', 'conformance', 'fixtures');
  const rawFilm = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'film.json'), 'utf8'));
  const rawLock = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'lock.json'), 'utf8'));

  // 1. s02.in=50 与 s01.out=49 存在 1 帧缺口 -> 默认 6 帧抽样必须直接失败，且不调用渲染器
  const gappedFilm = structuredClone(rawFilm);
  gappedFilm.shots[1].in = 50;
  assert.throws(() => prepareLockedProbeFilm({ film: gappedFilm, lock: rawLock, frames: DEFAULT_FRAMES }), /50|49/);

  let renderCalls = 0;
  const gapReport = await runNightlyRebuild({
    outDir: null,
    film: gappedFilm,
    lock: rawLock,
    frames: DEFAULT_FRAMES,
    size: [16, 9],
    renderLocked: async (...args) => {
      renderCalls++;
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(gapReport.ok, false);
  assert.equal(gapReport.pass, false);
  assert.equal(gapReport.exitCode, 1);
  assert.equal(renderCalls, 0, '原始时间轴不合法必须在开渲前被拒收');

  // 2. 原始事件落在所属镜头区间外（D13） -> 默认 6 帧抽样前也必须校验并拒收
  const badEventFilm = structuredClone(rawFilm);
  badEventFilm.events[0].frame = 60; // mark1 属于 s01 [0, 49)
  const eventReport = await runNightlyRebuild({
    outDir: null,
    film: badEventFilm,
    lock: rawLock,
    frames: DEFAULT_FRAMES,
    size: [16, 9],
    renderLocked: async (...args) => {
      renderCalls++;
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(eventReport.ok, false);
  assert.equal(eventReport.exitCode, 1);
  assert.equal(renderCalls, 0);
});

test('rebuild-7 回归：lock.sources 缺失实际渲染源 three 时必须退出 1，不得以 allowPartialLock 放行（消除 missing-three-pin 假绿）', async () => {
  const fixturesDir = path.join(REPO, 'beiming', 'kernel', 'conformance', 'fixtures');
  const rawFilm = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'film.json'), 'utf8'));
  const rawLock = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'lock.json'), 'utf8'));

  const missingThreeLock = structuredClone(rawLock);
  missingThreeLock.sources = { core: { version: '0.1.0', host: 'offscreen' } };

  let renderCalls = 0;
  const report = await runNightlyRebuild({
    outDir: null,
    film: rawFilm,
    lock: missingThreeLock,
    frames: DEFAULT_FRAMES,
    size: [16, 9],
    renderLocked: async (...args) => {
      renderCalls++;
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(report.ok, false);
  assert.equal(report.pass, false);
  assert.equal(report.exitCode, 1);
  assert.equal(renderCalls, 0, '缺少实际渲染源 three 的锁必须在开渲前被拒收');
  assert.match(report.error?.message ?? '', /three|LK4/);

  // 原始夹具已钉住 three@0.187.0/page（仅 s02 顶层非实际渲染源 core 未锁）仍应正常通过
  const validReport = await runNightlyRebuild({
    outDir: null,
    film: rawFilm,
    lock: rawLock,
    frames: DEFAULT_FRAMES,
    size: [16, 9],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(validReport.ok, true, JSON.stringify(validReport.error));
  assert.equal(validReport.exitCode, 0);
});

test('rebuild-8 命令行输出约定：未传 --json 时不向标准输出打印 JSON，传 --json 时输出结构化 JSON', (t) => {
  const outDir = makeTempDir(t);
  const { NODE_TEST_CONTEXT: _, ...baseEnv } = process.env;

  // 1. 未传 --json 时的参数错误：stdout 为空，错误只走 stderr
  const badPlain = spawnSync(process.execPath, [REBUILD_CLI, '--bad-flag'], { encoding: 'utf8' });
  assert.equal(badPlain.status, 2);
  assert.equal(badPlain.stdout.trim(), '', '未传 --json 时不应向 stdout 输出 JSON');
  assert.match(badPlain.stderr, /未知参数/);

  // 2. 传 --json 时的参数错误：stdout 输出单个 JSON 错误对象
  const badJson = spawnSync(process.execPath, [REBUILD_CLI, '--bad-flag', '--json'], { encoding: 'utf8' });
  assert.equal(badJson.status, 2);
  const errObj = JSON.parse(badJson.stdout);
  assert.equal(errObj.ok, false);
  assert.equal(errObj.exitCode, 2);
  assert.equal(errObj.error?.code, 'usage.unknown-option');

  // 3. 未传 --json 时的运行失败（无浏览器 exit 3）：stdout 不输出 JSON，摘要走 stderr
  const noJsonFail = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--frames', '3', '--out', path.join(outDir, 'plain-no-chrome')],
    {
      encoding: 'utf8',
      env: { ...baseEnv, BEIMING_CHROME: path.join(outDir, 'no-such-chrome-binary') },
      timeout: 60000,
    },
  );
  assert.equal(noJsonFail.status, 3, `无浏览器时必须 exit 3，实际 ${noJsonFail.status}: ${noJsonFail.stderr}`);
  assert.equal(noJsonFail.stdout.trim(), '', '未传 --json 且失败时不应向 stdout 输出 JSON 报告');
  assert.match(noJsonFail.stderr, /夜间重建未通过/);
});

test('rebuild-9 参数错误不得覆写已有报告：--frames=0、--frames 0、--frames=9999、--out= 与裸 -- 均退出 2 且保留原 report.json', (t) => {
  const outDir = makeTempDir(t);
  const reportFile = path.join(outDir, 'report.json');
  const sentinel = `${JSON.stringify({ ok: true, sentinel: 'keep-previous-report' }, null, 2)}\n`;
  fs.writeFileSync(reportFile, sentinel, 'utf8');

  const cases = [
    ['--out', outDir, '--frames=0'],
    ['--out', outDir, '--frames', '0'],
    ['--out', outDir, '--frames=9999'],
    ['--out', outDir, '--frames', '9999'],
    ['--out', outDir, '--'],
    ['--out='],
    ['--out', '.'],
    ['--out=.'],
  ];
  for (const args of cases) {
    const r = spawnSync(process.execPath, [REBUILD_CLI, ...args, '--json'], { cwd: REPO, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, `rebuild ${args.join(' ')} 应退出 2，实际 ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
    assert.equal(fs.readFileSync(reportFile, 'utf8'), sentinel, `rebuild ${args.join(' ')} 不得覆写已有 report.json`);
  }

  // 允许带前导零的正整数 --frames 0006
  assert.equal(parseRebuildArgs(['--frames', '0006']).frames, 6);
  assert.equal(parseRebuildArgs(['--frames=0006']).frames, 6);

  // 冻结 --json 用法错误信封带 schemaVersion: 1
  const badJson = spawnSync(process.execPath, [REBUILD_CLI, '--frames=0', '--json'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(badJson.status, 2);
  const env = JSON.parse(badJson.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, false);
  assert.equal(env.exitCode, 2);
  assert.equal(env.error?.code, 'usage.invalid-frames');
});




test('rebuild-13 3 阶段串行流水线编排与阻断红灯告警：集成测试→终渲→实验室状态汇总', async (t) => {
  const outDir = makeTempDir(t);
  const order = [];

  // 1. 全 3 阶段串行通过
  const allGreen = await runNightlyRebuild({
    outDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    runPipeline: true,
    stageRunners: {
      'integration-tests': async () => { order.push('integration-tests'); return { ok: true, wallMs: 120, summary: '集成测试 120/120 通过' }; },
    },
    renderLocked: async (...args) => {
      if (!order.includes('final-render')) order.push('final-render');
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(allGreen.ok, true, JSON.stringify(allGreen.error));
  assert.equal(allGreen.exitCode, 0);
  assert.deepEqual(order, ['integration-tests', 'final-render']);
  assert.deepEqual(allGreen.pipeline.stages.map((s) => s.id), [
    'integration-tests',
    'final-render',
    'lab-status',
  ]);
  assert.equal(allGreen.pipeline.passedCount, 3);
  assert.equal(allGreen.pipeline.failedCount, 0);

  // 2. 上游集成测试阶段阻断红灯 -> 整体必退 exit 1，并在 Markdown 顶部置顶告警
  const redDir = makeTempDir(t);
  const examRed = await runNightlyRebuild({
    outDir: redDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: {
      'integration-tests': { ok: false, wallMs: 320, summary: '集成测试 1 项失守' },
    },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(examRed.ok, false);
  assert.equal(examRed.exitCode, 1);
  assert.deepEqual(examRed.pipeline.blockingFailedIds, ['integration-tests']);
  assert.ok(examRed.alerts.some((a) => a.source === 'stage:integration-tests'));
  const redMd = fs.readFileSync(path.join(redDir, 'report.md'), 'utf8');
  assert.ok(redMd.indexOf('> [!CAUTION]') < redMd.indexOf('## 总览'), '阻断告警必须置顶于报告总览之前');
  assert.match(redMd, /集成测试 1 项失守/);
});


test('rebuild-15 新命令行参数严格校验：非法日期/预算/后端均退出 2 且不覆写已有报告', (t) => {
  const outDir = makeTempDir(t);
  const reportFile = path.join(outDir, 'report.json');
  const sentinel = '{"keep":true}\n';
  fs.writeFileSync(reportFile, sentinel, 'utf8');

  const invalidCases = [
    ['--out', outDir, '--date', '2026-02-30'],
    ['--out', outDir, '--max-wall-sec', '0'],
    ['--out', outDir, '--max-wall-sec', '-10'],
    ['--out', outDir, '--backend', 'swiftshader'],
    ['--out', outDir, '--takeover-record', path.join(outDir, 'takeover.json')],
    ['--out', outDir, '--stage-results', path.join(outDir, 'missing.json')],
  ];
  for (const args of invalidCases) {
    const r = spawnSync(process.execPath, [REBUILD_CLI, ...args, '--json'], { cwd: REPO, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, `rebuild ${args.join(' ')} 应退出 2，实际 ${r.status}\nstderr:${r.stderr}`);
    assert.equal(fs.readFileSync(reportFile, 'utf8'), sentinel, `rebuild ${args.join(' ')} 不得覆写已有 report.json`);
  }

  // 已随 bench 收敛下线的选项一律按未知参数拒收（不留半截开关）
  for (const removed of ['--board-out', '--takeover-expected-digest', '--takeover-allow-untrusted-offline', '--published', '--probe-only']) {
    assert.throws(() => parseRebuildArgs([removed, 'x']), (e) => e.exitCode === 2 && e.code === 'usage.unknown-option', `${removed} 必须按未知参数拒收`);
  }

  const parsed = parseRebuildArgs(['--date', '2026-12-02', '--max-wall-sec', '3600', '--backend', 'linux-vulkan-5090', '--run-pipeline']);
  assert.equal(parsed.date, '2026-12-02');
  assert.equal(parsed.maxWallSec, 3600);
  assert.equal(parsed.backend, 'linux-vulkan-5090');
  assert.equal(parsed.runPipeline, true);
});


test('rebuild-15b 显式 --stage-results 不存在时 fail-closed：--run-pipeline 也不得降级放行（退出 2 且不产出报告）', (t) => {
  const outDir = makeTempDir(t);
  const missing = path.join(outDir, 'nightly-stage-results.json');
  const r = spawnSync(process.execPath, [REBUILD_CLI, '--run-pipeline', '--out', outDir, '--date', '2026-12-02', '--backend', 'linux-vulkan-5090', '--stage-results', missing, '--json'], { cwd: REPO, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 2, `--run-pipeline + 不存在的 --stage-results 应退出 2，实际 ${r.status}\nstdout:${r.stdout}\nstderr:${r.stderr}`);
  assert.doesNotMatch(r.stderr, /::warning::未找到 --stage-results/, '不得再以 warning 降级放行');
  assert.match(r.stderr, /无法读取或解析 --stage-results 文件（ENOENT）/);
  const env = JSON.parse(r.stdout);
  assert.equal(env.exitCode, 2);
  assert.equal(env.pass, false);
  assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false, 'fail-closed 时不得产出报告');
});


test('rebuild-17 串行阶段硬门回归：禁外部覆盖 blocking、禁重复阶段 ID、完整模式拒缺项/跳过、旧入口标 legacy-probe、浏览器失败保留已完成阶段', async () => {
  // 1. 外部 stageResults 企图把失败阶段改成 blocking: false -> 直接 exit 2 拒收
  const overrideRes = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [
      { id: 'integration-tests', ok: true, summary: 'ok' },
      { id: 'final-render', ok: false, blocking: false, summary: '企图降级为非阻断' },
    ],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(overrideRes.ok, false);
  assert.equal(overrideRes.exitCode, 2);
  assert.equal(overrideRes.error?.code, 'usage.stage-blocking-override');

  // 2. 重复阶段 ID（前 fail 后 pass） -> 直接 exit 2 拒收
  const dupRes = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [
      { id: 'integration-tests', ok: true },
      { id: 'final-render', ok: false },
      { id: 'final-render', ok: true },
    ],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.exitCode, 2);
  assert.equal(dupRes.error?.code, 'usage.duplicate-stage-id');

  // 3. 完整流水线模式下缺阶段或 skipped 阶段 -> 必红灯 exit 1
  const missingStage = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [{ id: 'final-render', ok: true, summary: '上游终渲通过' }],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(missingStage.mode, 'full-pipeline');
  assert.equal(missingStage.ok, false);
  assert.equal(missingStage.exitCode, 1);
  assert.ok(missingStage.pipeline.blockingFailedIds.includes('integration-tests'));

  const skippedStage = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [
      { id: 'integration-tests', status: 'skipped', summary: '被跳过' },
    ],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(skippedStage.ok, false);
  assert.equal(skippedStage.exitCode, 1);
  assert.ok(skippedStage.pipeline.blockingFailedIds.includes('integration-tests'));

  // 4. 无参旧入口仍是纯探针 legacy-probe
  const pureProbeRun = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(pureProbeRun.ok, true);
  assert.equal(pureProbeRun.mode, 'legacy-probe');

  // 5. 建议 #2：浏览器启动失败退出 3 时保留已完成阶段的真实 pass 状态，仅标红出错阶段
  const browserFailMid = await runNightlyRebuild({
    outDir: null,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    runPipeline: true,
    stageRunners: {
      'integration-tests': async () => ({ ok: true, wallMs: 10, summary: '已通过' }),
    },
    browserOk: true,
    startSource: async () => {
      throw new Error("browserType.launch: Executable doesn't exist");
    },
  });
  assert.equal(browserFailMid.exitCode, 3);
  const byId = Object.fromEntries(browserFailMid.pipeline.stages.map((s) => [s.id, s]));
  assert.equal(byId['integration-tests'].status, 'pass');
  assert.equal(byId['final-render'].status, 'error');
});


test('rebuild-19 报告全量路径脱敏 + --out 保留空格', async (t) => {
  const dir = makeTempDir(t);
  // 1. 上游阶段摘要中含 POSIX 绝对路径与 Windows 盘符路径，JSON 与 Markdown 报告必须全部脱敏
  const redactDir = path.join(dir, 'nightly-redact');
  const sampleSrvPath = ['', 'srv', 'runner', 'work', 'test.log'].join('/');
  const sampleHomePath = ['', 'home', 'builder', 'a.txt'].join('/');
  const sampleWinPath = ['C:', 'work', 'exam', 'case.json'].join('\\');
  const redacted = await runNightlyRebuild({
    outDir: redactDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [
      { id: 'integration-tests', ok: false, summary: `日志在 ${sampleSrvPath} 与 ${sampleHomePath}，失败于 ${sampleWinPath}` },
    ],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(redacted.ok, false);
  const rawReportJson = fs.readFileSync(path.join(redactDir, 'report.json'), 'utf8');
  const rawReportMd = fs.readFileSync(path.join(redactDir, 'report.md'), 'utf8');
  for (const leak of [sampleSrvPath, sampleHomePath, sampleWinPath, sampleWinPath.replace(/\\/g, '\\\\')]) {
    assert.equal(rawReportJson.includes(leak), false, `report.json 不得泄露路径 ${leak}`);
    assert.equal(rawReportMd.includes(leak), false, `report.md 不得泄露路径 ${leak}`);
  }
  assert.match(rawReportMd, /<路径已隐去>/);

  // 2. 建议 #1：--out 保留首尾空格原字符串解析
  const spaced = parseRebuildArgs(['--out', '  out-with-space  ']);
  assert.equal(spaced.outDir, path.resolve('  out-with-space  '));
});

test('rebuild-20 R2 回归：键控 stageResults 禁强转布尔、重复 JSON 键拦截、run-tests 跳过域判红、探针宿主中止信号贯通', async (t) => {
  const { evaluateIntegrationTestJson, parseStageResultsJson } = await import(pathToFileURL(REBUILD_CLI).href);
  const dir = makeTempDir(t);

  // 1. 按 ID 索引传入字符串 "fail" 或 "skipped" 绝不得 Boolean("fail")===true 放行
  for (const badVal of ['fail', 'skipped', 1, null]) {
    const res = await runNightlyRebuild({
      outDir: null,
      frames: 3,
      size: [16, 9],
      date: '2026-12-02',
      backend: 'mac-metal',
      stageResults: { 'integration-tests': true, 'final-render': badVal },
      renderLocked: makeSyntheticRenderer(),
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 2, `stageResults 字符串/非布尔值 ${String(badVal)} 必须 exit 2 拒收`);
  }

  // 2. 同一 JSON 对象内重复阶段键必须在 JSON.parse 前被拦（直接 exit 2）
  const dupJsonText = '{"integration-tests":{"ok":true},"final-render":{"ok":false},"final-render":{"ok":true}}';
  assert.throws(() => parseStageResultsJson(dupJsonText), /重复键/);
  const dupFile = path.join(dir, 'dup-stages.json');
  fs.writeFileSync(dupFile, dupJsonText, 'utf8');
  const dupCli = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--out', path.join(dir, 'out-dup'), '--stage-results', dupFile, '--json'],
    { cwd: REPO, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(dupCli.status, 2, `重复键 --stage-results 应退出 2，实际 ${dupCli.status}`);
  assert.equal(JSON.parse(dupCli.stdout).error?.code, 'usage.duplicate-stage-key');

  // 3. tools/run-tests.mjs --json 存在 skip 域时即使退出码 0 也必须判红
  const skippedSuitesJson = JSON.stringify({
    summary: { suites: 2, ran: 1, skippedSuites: 1, pass: 10, fail: 0 },
    suites: [
      { id: 'ci', domain: 'ci', status: 'pass', counts: { pass: 10, fail: 0 } },
      { id: 'render', domain: 'render', status: 'skip', skipReason: '缺少无头浏览器' },
    ],
  });
  const skipVerdict = evaluateIntegrationTestJson(skippedSuitesJson, 0);
  assert.equal(skipVerdict.ok, false);
  assert.equal(skipVerdict.code, 'stage.integration-tests.skipped-suites');

  const allPassJson = JSON.stringify({
    summary: { suites: 2, ran: 2, skippedSuites: 0, pass: 25, fail: 0 },
    suites: [
      { id: 'ci', domain: 'ci', status: 'pass', counts: { pass: 10, fail: 0 } },
      { id: 'env', domain: 'env', status: 'pass', counts: { pass: 15, fail: 0 } },
    ],
  });
  assert.equal(evaluateIntegrationTestJson(allPassJson, 0).ok, true);

  // 4. 探针宿主卡死（startSource / session.render 长期挂起）时，AbortSignal/deadlineMs 主动中止并调用 close/stop
  let stoppedOnAbort = false;
  let closedOnAbort = false;
  let cancelHungRender = null;
  t.after(() => cancelHungRender?.());
  const hungRender = await runNightlyRebuild({
    outDir: path.join(dir, 'hung-probe'),
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    maxWallSec: 0.12,
    writeMarkdown: true,
    writeBoardExtra: true,
    browserOk: true,
    startSource: async ({ signal } = {}) => ({
      open: async () => ({
        render: () => new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('mock-timeout')), 10_000);
          const abort = () => {
            clearTimeout(timer);
            reject(new Error('mock-aborted'));
          };
          cancelHungRender = abort;
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        }),
        close: async () => {
          closedOnAbort = true;
          cancelHungRender?.();
        },
      }),
      stop: async () => {
        stoppedOnAbort = true;
        cancelHungRender?.();
      },
    }),
  });
  assert.equal(hungRender.ok, false);
  assert.equal(hungRender.exitCode, 1);
  assert.equal(hungRender.error?.code, 'nightly.budget-deadline-exceeded');
  assert.equal(hungRender.budget.deadlineExceeded, true);
  assert.equal(closedOnAbort || stoppedOnAbort, true, '触发截止时间时应主动关闭卡住的宿主/会话');
});

test('rebuild-21 R2 回归：提前截止红灯进摘要、全边界路径脱敏', async (t) => {
  const dir = makeTempDir(t);

  // 1. 提前截止触发红灯（deadlineTriggered=true, withinBudget=false, 实测耗时仍小于名义上限）必须落进摘要
  const earlyDeadlineDir = path.join(dir, 'nightly-early-deadline');
  const earlyRes = await runNightlyRebuild({
    outDir: earlyDeadlineDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    maxWallSec: 0.08,
    backend: 'mac-metal',
    writeMarkdown: true,
    writeBoardExtra: true,
    // 探针渲染睡过截止时间：raceWithDeadline 必须在 deadlineMs 主动中止并落盘红灯
    renderLocked: async (...args) => {
      await new Promise((resolve) => { setTimeout(resolve, 95); });
      return makeSyntheticRenderer()(...args);
    },
  });
  assert.equal(earlyRes.ok, false);
  assert.equal(earlyRes.boardControllability.nightlyRebuild.deadlineTriggered, true);
  assert.equal(earlyRes.boardControllability.nightlyRebuild.withinBudget, false);
  assert.match(fs.readFileSync(path.join(earlyDeadlineDir, 'report.md'), 'utf8'), /触达预算截止时间/);

  // 2. 递归输出边界脱敏：/data/... 与 /opt/... 在阶段摘要与作品浏览器报错中均被脱敏，JSON/Markdown 均零泄露
  const leakDir = path.join(dir, 'nightly-boundary-redact');
  const dataPath = ['', 'data', 'builds', 'runner.log'].join('/');
  const optPath = ['', 'opt', 'chrome', 'headless-shell'].join('/');
  const leakRes = await runNightlyRebuild({
    outDir: leakDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-02',
    backend: 'mac-metal',
    stageResults: [
      { id: 'integration-tests', ok: true, summary: `产物在 ${dataPath}` },
    ],
    browserOk: true,
    startSource: async () => {
      throw new Error(`browserType.launch: Executable doesn't exist at ${optPath}`);
    },
  });
  assert.equal(leakRes.exitCode, 3);
  const rawJson = fs.readFileSync(path.join(leakDir, 'report.json'), 'utf8');
  const rawMd = fs.readFileSync(path.join(leakDir, 'report.md'), 'utf8');
  assert.equal(rawJson.includes(dataPath), false, 'report.json 不得泄露 /data/... 路径');
  assert.equal(rawJson.includes(optPath), false, 'report.json 浏览器启动错误不得泄露 /opt/... 路径');
  assert.equal(rawMd.includes(dataPath), false, 'report.md 不得泄露 /data/... 路径');
  assert.equal(rawMd.includes(optPath), false, 'report.md 不得泄露 /opt/... 路径');
});

test('治理管线接线：--governance / --governance-input 解析、自动采集、探针落盘与 fail-closed 拦截', async (t) => {
  const { buildGovernanceSnapshot } = await import(pathToFileURL(path.join(REPO, 'tools/nightly/governance.mjs')).href);
  const dir = makeTempDir(t);

  // 1. CLI 参数解析与 JSON 校验边界
  const parsed = parseRebuildArgs(['--governance', '--governance-input', 'gov.json', '--date', '2026-12-07']);
  assert.equal(parsed.collectGovernance, true);
  assert.equal(parsed.governanceInputFile, path.resolve('gov.json'));
  assert.throws(() => parseRebuildArgs(['--governance=true']), (e) => e.exitCode === 2);
  assert.throws(() => parseRebuildArgs(['--governance-input']), (e) => e.exitCode === 2 && e.code === 'usage.missing-governance-input');
  assert.throws(() => parseRebuildArgs(['--governance-input', 'a.json', '--governance-input', 'b.json']), (e) => e.exitCode === 2 && e.code === 'usage.duplicate-governance-input');
  assert.throws(() => parseGovernanceInputJson(''), (e) => e.exitCode === 2);
  assert.throws(() => parseGovernanceInputJson('{"\\uZZZZ":1}'), (e) => e.exitCode === 2 && e.code === 'usage.invalid-governance-input');
  assert.throws(() => parseGovernanceInputJson('{"entries":[],"entries":[]}'), (e) => e.exitCode === 2 && e.code === 'usage.duplicate-governance-key');
  assert.throws(() => parseGovernanceInputJson('[]'), (e) => e.exitCode === 2);
  assert.throws(() => parseGovernanceInputJson('{"format":"nightly-governance/0.1"}'), (e) => e.exitCode === 2);
  assert.throws(() => parseGovernanceInputJson('{"matcher":"align"}'), (e) => e.exitCode === 2);
  assert.equal(parseGovernanceInputJson('{"windowDays":7}').windowDays, 7);

  // 2. 自动采集（git 提交 + 显式 historyRows，自动过滤未来日期）
  const historyWithFuture = [
    ...Array.from({ length: 7 }, (_, i) => ({
      asOf: `2026-12-${String(i + 1).padStart(2, '0')}`,
      passed: 10,
      passRateByLevel: {},
    })),
    { asOf: '2026-12-08', passed: 99, passRateByLevel: {} },
  ];

  const gitCalls = [];
  const outGovDir = path.join(dir, 'nightly-gov-merge');
  const mergeRes = await runNightlyRebuild({
    outDir: outGovDir,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    backend: 'mac-metal',
    collectGovernance: true,
    governanceInput: {
      entries: [{ id: 'chg-1', date: '2026-12-07', contract: 'source', kind: 'breaking' }],
      historyRows: historyWithFuture,
      dailyUsage: { dayType: 'regular-a', actual: { impl: 500, verify: 420, integrate: 120, buffer: 60 }, autoMetered: true },
    },
    readGitCommits: (opts) => {
      gitCalls.push(opts);
      return [
        { sha: 'a1', subject: 'align docs' },
        { sha: 'b2', subject: 'feat core' },
      ];
    },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes.error));
  assert.equal(gitCalls.length, 1);
  assert.deepEqual(
    { since: gitCalls[0].since, until: gitCalls[0].until, noMerges: gitCalls[0].noMerges },
    { since: '2026-12-07T00:00:00Z', until: '2026-12-07T23:59:59Z', noMerges: true },
  );
  assert.equal(mergeRes.governance.format, 'nightly-governance/0.1');
  assert.equal(mergeRes.governance.alignmentCommits.fanoutPaused, true);
  assert.equal(mergeRes.governance.capability.observedDays, 7);
  assert.equal(mergeRes.governance.capability.deltaPassed, 0, '未来日期 2026-12-08 不得混入当日能力窗口');
  assert.equal(mergeRes.governance.capability.stalledWeek, true);
  assert.deepEqual(mergeRes.boardControllability.governance.capability, mergeRes.governance.capability);
  assert.match(fs.readFileSync(path.join(outGovDir, 'report.md'), 'utf8'), /治理与风控摘要[\s\S]*能力停滞，停止非能力事项/);
  assert.equal(mergeRes.governanceSources.boardHistory, 'input');
  assert.equal(mergeRes.governanceSources.gitCommits, 'git');

  // 3. 显式 commits 优先（不调 git）；probe-only 带治理也会落盘 report.md 与 board-controllability.json
  let gitInvoked = false;
  const outStandaloneGov = path.join(dir, 'nightly-standalone-gov');
  const standaloneRes = await runNightlyRebuild({
    outDir: outStandaloneGov,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    backend: 'mac-metal',
    collectGovernance: true,
    governanceInput: { commits: [{ sha: 'x1', subject: 'feat clean' }], historyRows: [] },
    readGitCommits: () => { gitInvoked = true; return []; },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(standaloneRes.ok, true, JSON.stringify(standaloneRes.error));
  assert.equal(gitInvoked, false, '显式传入 commits 时不得再调 git');
  assert.equal(standaloneRes.governance.alignmentCommits.totalCount, 1);

  const outProbeGov = path.join(dir, 'nightly-probe-gov');
  const probeGovRes = await runNightlyRebuild({
    outDir: outProbeGov,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    governanceInput: { commits: [{ sha: 'p1', subject: 'feat probe' }] },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(probeGovRes.ok, true, JSON.stringify(probeGovRes.error));
  assert.equal(probeGovRes.boardControllability.nightlyRebuild.coverage.mode, 'probe-only');
  assert.equal(fs.existsSync(path.join(outProbeGov, 'report.md')), true);
  assert.equal(fs.existsSync(path.join(outProbeGov, 'board-controllability.json')), true);
  assert.match(fs.readFileSync(path.join(outProbeGov, 'report.md'), 'utf8'), /治理与风控摘要/);
  // 4. Fail-closed 拦截：冲突输入 / 篡改快照 / 脱敏后 ID 撞车 -> exit 2 且绝不覆写既有报告；git 失败 -> exit 1 写红灯报告
  const sentinelOut = path.join(dir, 'sentinel-out');
  fs.mkdirSync(sentinelOut, { recursive: true });
  const sentinelFile = path.join(sentinelOut, 'report.json');
  fs.writeFileSync(sentinelFile, '{"sentinel":true}\n', 'utf8');

  const validSnap = buildGovernanceSnapshot({ commits: [{ sha: 's1', subject: 'feat ok' }] });
  const conflictRes = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    governance: validSnap,
    collectGovernance: true,
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(conflictRes.exitCode, 2);
  assert.equal(conflictRes.error.code, 'usage.conflicting-governance');
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), '{"sentinel":true}\n', 'exit 2 用法错误绝不得覆写既有 report.json');

  const pathIdSnap = buildGovernanceSnapshot({
    entries: [
      { id: 'id-1', date: '2026-12-07', contract: 'source', kind: 'breaking' },
      { id: 'id-2', date: '2026-12-07', contract: 'source', kind: 'breaking' },
    ],
  });
  pathIdSnap.breakingChanges.entries[0].id = ['', 'tmp', 'secret', 'a'].join('/');
  pathIdSnap.breakingChanges.entries[1].id = ['', 'tmp', 'secret', 'b'].join('/');
  const dupAfterRedact = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    governance: pathIdSnap,
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(dupAfterRedact.exitCode, 2);
  assert.equal(dupAfterRedact.error.code, 'usage.invalid-governance-input');

  const gitFailDir = path.join(dir, 'git-fail-out');
  const fakeEmail = ['private-leak', 'corp-mail.org'].join('@');
  const gitFailRes = await runNightlyRebuild({
    outDir: gitFailDir,
    date: '2026-12-07',
    collectGovernance: true,
    readGitCommits: () => { throw Object.assign(new Error(`fatal: bad author ${fakeEmail} in /tmp/repo`), { status: 128 }); },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(gitFailRes.ok, false);
  assert.equal(gitFailRes.exitCode, 1);
  assert.equal(gitFailRes.error.code, 'nightly.governance-git-failed');
  assert.equal(gitFailRes.error.message, '无法读取治理所需的 git 提交记录：退出码 128');
  assert.equal(gitFailRes.error.message.includes(fakeEmail), false);
  assert.equal(fs.existsSync(path.join(gitFailDir, 'report.json')), true, 'git 采集运行失败应落盘红灯报告');
  const gitFailRaw = fs.readFileSync(path.join(gitFailDir, 'report.json'), 'utf8');
  const gitFailMd = fs.readFileSync(path.join(gitFailDir, 'report.md'), 'utf8');
  assert.equal(gitFailRaw.includes(fakeEmail), false, '红灯 report.json 不得透传 git stderr 个人邮箱');
  assert.equal(gitFailMd.includes(fakeEmail), false, '红灯 report.md 不得透传 git stderr 个人邮箱');
  // 真实 CLI 走 git 子进程失败（注入同时含个人邮箱与本机绝对路径的坏 git 配置），先确认原始 stderr 确实带两者，再确认 CLI 输出与落盘文件均零泄露
  const fakeSecretPath = ['', 'srv', 'secret-workstation', 'private-repo'].join('/');
  const badGitEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.bare',
    GIT_CONFIG_VALUE_0: `bad-${fakeEmail}-${fakeSecretPath}`,
  };
  const rawGitCheck = spawnSync('git', ['log', '--max-count=0', '--'], { encoding: 'utf8', env: badGitEnv });
  assert.notEqual(rawGitCheck.status, 0);
  assert.equal(rawGitCheck.stderr.includes(fakeEmail), true, '前提：原始 git stderr 应包含模拟邮箱');
  assert.equal(rawGitCheck.stderr.includes(fakeSecretPath), true, '前提：原始 git stderr 应包含模拟绝对路径');

  const gitCliFailDir = path.join(dir, 'git-cli-fail-out');
  const gitCliFail = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--date', '2026-12-07', '--governance', '--out', gitCliFailDir, '--json'],
    {
      encoding: 'utf8',
      timeout: 15_000,
      env: badGitEnv,
    },
  );
  assert.equal(gitCliFail.status, 1);
  assert.equal(gitCliFail.stdout.includes(fakeEmail), false);
  assert.equal(gitCliFail.stderr.includes(fakeEmail), false);
  assert.equal(gitCliFail.stdout.includes(fakeSecretPath), false);
  assert.equal(gitCliFail.stderr.includes(fakeSecretPath), false);
  assert.equal(JSON.parse(gitCliFail.stdout).error.code, 'nightly.governance-git-failed');
  assert.match(JSON.parse(gitCliFail.stdout).error.message, /^无法读取治理所需的 git 提交记录：git 提交记录读取失败（退出码 \d+）$/);
  for (const fname of ['report.json', 'report.md', 'board-controllability.json']) {
    const diskText = fs.readFileSync(path.join(gitCliFailDir, fname), 'utf8');
    assert.equal(diskText.includes(fakeEmail), false, `${fname} 不得泄露 git stderr 邮箱`);
    assert.equal(diskText.includes(fakeSecretPath), false, `${fname} 不得泄露 git stderr 绝对路径`);
    assert.equal(diskText.includes(gitCliFailDir), false, `${fname} 不得泄露本机输出目录路径`);
  }

  // 治理缺测细粒度区分：未接入 / 文件缺失 / 截至采集日无记录 / 历史行缺少通过题数 / 显式实测 passedCount=0
  const outUnconnected = path.join(dir, 'gov-unconnected');
  const resUnconnected = await runNightlyRebuild({
    outDir: outUnconnected,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    collectGovernance: true,
    readGitCommits: () => [],
    renderLocked: makeSyntheticRenderer(),
    writeMarkdown: true,
  });
  assert.equal(resUnconnected.ok, true);
  assert.equal(resUnconnected.governanceSources.breakingEntries, 'unprovided');
  assert.equal(resUnconnected.governanceSources.boardHistory, 'unconnected');
  const mdUnconnected = fs.readFileSync(path.join(outUnconnected, 'report.md'), 'utf8');
  assert.match(mdUnconnected, /契约破坏性变更 0 次，上限 2 次（未接入变更明细）/);
  assert.match(mdUnconnected, /连续观测 0\/7 天（未接入看板历史）/);

  const outPartialHist = path.join(dir, 'gov-partial-hist');
  const resPartialHist = await runNightlyRebuild({
    outDir: outPartialHist,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    governanceInput: {
      entries: [],
      historyRows: [{ asOf: '2026-12-06', passRateByLevel: { L1: 1 } }],
    },
    renderLocked: makeSyntheticRenderer(),
    writeMarkdown: true,
  });
  assert.equal(resPartialHist.ok, true);
  assert.equal(resPartialHist.governanceSources.breakingEntries, 'input');
  assert.equal(resPartialHist.governanceSources.boardHistory, 'input');
  const mdPartialHist = fs.readFileSync(path.join(outPartialHist, 'report.md'), 'utf8');
  assert.match(mdPartialHist, /契约破坏性变更 0 次，上限 2 次。/);
  assert.match(mdPartialHist, /连续观测 0\/7 天（历史行缺少通过题数）/);

  const outZeroMeasured = path.join(dir, 'gov-zero-measured');
  const resZeroMeasured = await runNightlyRebuild({
    outDir: outZeroMeasured,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    governanceInput: {
      entries: [],
      historyRows: [{ asOf: '2026-12-06', passedCount: 0 }],
    },
    renderLocked: makeSyntheticRenderer(),
    writeMarkdown: true,
  });
  assert.equal(resZeroMeasured.ok, true);
  const mdZeroMeasured = fs.readFileSync(path.join(outZeroMeasured, 'report.md'), 'utf8');
  assert.match(mdZeroMeasured, /连续观测 1\/7 天，通过题进展 0 题。/);

  // 显式 governanceInput.historyRows 同样按采集日截断，未来日期记录不得计入观测
  const outFutureInput = path.join(dir, 'gov-future-input');
  const resFutureInput = await runNightlyRebuild({
    outDir: outFutureInput,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    governanceInput: {
      entries: [],
      historyRows: [{ asOf: '2026-12-09', passedCount: 0 }],
    },
    renderLocked: makeSyntheticRenderer(),
    writeMarkdown: true,
  });
  assert.equal(resFutureInput.ok, true);
  assert.equal(resFutureInput.governance.capability.observedDays, 0);
  assert.equal(resFutureInput.governanceSources.boardHistory, 'input-none-as-of-date');
  assert.match(fs.readFileSync(path.join(outFutureInput, 'report.md'), 'utf8'), /连续观测 0\/7 天（截至采集日无看板历史记录）/);

  // 6. 真实 CLI：--help 与坏 --governance-input（重复键/目录）返回 exit 2
  const helpCli = spawnSync(process.execPath, [REBUILD_CLI, '--help'], { encoding: 'utf8', timeout: 15_000 });
  assert.equal(helpCli.status, 0);
  assert.match(helpCli.stdout, /--governance-input/);

  const dupGovFile = path.join(dir, 'dup-gov.json');
  fs.writeFileSync(dupGovFile, '{"windowDays":7,"windowDays":3}\n', 'utf8');
  const dupGovCli = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--out', sentinelOut, '--governance-input', dupGovFile, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(dupGovCli.status, 2);
  assert.equal(JSON.parse(dupGovCli.stdout).error.code, 'usage.duplicate-governance-key');

  const dirGovCli = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--out', sentinelOut, '--governance-input', dir, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(dirGovCli.status, 2);
  assert.equal(JSON.parse(dirGovCli.stdout).error.code, 'usage.invalid-governance-input');

  const realGovInput = path.join(dir, 'real-gov.json');
  fs.writeFileSync(realGovInput, '{"windowDays":7}\n', 'utf8');
  const symGovInput = path.join(dir, 'sym-gov.json');
  fs.symlinkSync(realGovInput, symGovInput);
  const symGovCli = spawnSync(
    process.execPath,
    [REBUILD_CLI, '--out', sentinelOut, '--governance-input', symGovInput, '--json'],
    { encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(symGovCli.status, 2);
  assert.equal(JSON.parse(symGovCli.stdout).error.code, 'usage.invalid-governance-input');

  // 7. R1 回归：公开泄露拦截（裸 SHA-256）、未声明 getter 零触发、outDir 符号链接禁覆写、双路径坏历史统一 exit 2、git undefined 禁假绿
  const rawHash = 'a'.repeat(64);
  const leakGovRes = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    governanceInput: { entries: [{ id: 'chg-h', date: '2026-12-07', contract: 'source', kind: 'optional', fromVersion: rawHash }] },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(leakGovRes.exitCode, 2);
  assert.equal(leakGovRes.error.code, 'usage.invalid-governance-input');

  let extraGetterCalls = 0;
  const snapWithExtra = structuredClone(validSnap);
  Object.defineProperty(snapWithExtra, 'extraTrap', {
    enumerable: true,
    get() { extraGetterCalls += 1; return 'boom'; },
  });
  const extraTrapRes = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    governance: snapWithExtra,
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(extraTrapRes.exitCode, 2);
  assert.equal(extraGetterCalls, 0, '未声明字段的 getter 绝不得被触发');

  const symOutDir = path.join(dir, 'sym-out');
  fs.mkdirSync(symOutDir, { recursive: true });
  const victimFile = path.join(dir, 'victim.txt');
  fs.writeFileSync(victimFile, 'keep-me\n', 'utf8');
  fs.symlinkSync(victimFile, path.join(symOutDir, 'report.md'));
  const symOutRes = await runNightlyRebuild({
    outDir: symOutDir,
    date: '2026-12-07',
    governanceInput: { commits: [] },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(symOutRes.exitCode, 2);
  assert.equal(symOutRes.error.code, 'usage.invalid-out');
  assert.equal(fs.readFileSync(victimFile, 'utf8'), 'keep-me\n', '符号链接指向的原文件绝不得被截断或覆写');

  const undefCommitsRes = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    collectGovernance: true,
    governanceInput: { commits: undefined },
    readGitCommits: () => [],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(undefCommitsRes.exitCode, 2);
  assert.equal(undefCommitsRes.error.code, 'usage.invalid-governance-input');

  const gitUndefDir = path.join(dir, 'git-undef-out');
  const gitUndefRes = await runNightlyRebuild({
    outDir: gitUndefDir,
    date: '2026-12-07',
    collectGovernance: true,
    readGitCommits: () => undefined,
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(gitUndefRes.ok, false);
  assert.equal(gitUndefRes.exitCode, 1);
  assert.equal(gitUndefRes.error.code, 'nightly.governance-git-failed');

  // 5. 全角路径 ／tmp／job、TAB 分隔绝对路径与全部 C0 控制字符（含 BEL/TAB/LF/CR）脱敏/规范化；内网/回环（含 TAB 与中文句号）/大写 HTTPS 签名链必退出 2
  const fullWidthOut = path.join(dir, 'nightly-fullwidth-path');
  const tabAbsPath = `read\t${['', 'srv', 'review', 'customer-assets'].join('/')}`;
  const fullWidthRes = await runNightlyRebuild({
    outDir: fullWidthOut,
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    governanceInput: {
      entries: [
        { id: 'chg-fw', date: '2026-12-07', contract: 'source', kind: 'optional', summary: '读取 ／tmp／job 失败' },
        { id: 'chg-bel', date: '2026-12-07', contract: 'source', kind: 'optional', summary: '正常\u0007\t\r\n变更说明' },
        { id: 'chg-tab-path', date: '2026-12-07', contract: 'source', kind: 'optional', summary: tabAbsPath },
      ],
    },
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(fullWidthRes.ok, true, JSON.stringify(fullWidthRes.error));
  assert.equal(fullWidthRes.governance.breakingChanges.entries[0].summary, '<路径已隐去>');
  assert.equal(fullWidthRes.governance.breakingChanges.entries[1].summary, '正常 变更说明');
  assert.equal(fullWidthRes.governance.breakingChanges.entries[2].summary, '<路径已隐去>');
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u001F\u007F]/.test(fullWidthRes.governance.breakingChanges.entries[1].summary), false);
  assert.match(fs.readFileSync(path.join(fullWidthOut, 'report.md'), 'utf8'), /未跑已发布作品（仅探针）/);
  assert.doesNotMatch(fs.readFileSync(path.join(fullWidthOut, 'report.md'), 'utf8'), /本晚已全量覆盖/);

  // 仅用于计数的 git 提交标题包含 http://localhost:8080 时不得误拦截 --governance 正常更新
  const commitWithUrlRes = await runNightlyRebuild({
    outDir: path.join(dir, 'commit-localhost-out'),
    frames: 3,
    size: [16, 9],
    date: '2026-12-07',
    collectGovernance: true,
    readGitCommits: () => [{ sha: 'c1', subject: 'fix: local preview at http://localhost:8080' }],
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(commitWithUrlRes.ok, true, JSON.stringify(commitWithUrlRes.error));
  assert.equal(commitWithUrlRes.governance.alignmentCommits.totalCount, 1);
  const intranetHttpUrl = `http://${['10', '20', '30', '40'].join('.')}:8080/internal`;
  const loopbackHttpUrl = `http://${['127', '0', '0', '1'].join('.')}:9000/job`;
  const upperSignedUrl = `HTTPS://example.com/obj?${'X-Amz-Signature'}=deadbeef123456`;
  const tabSignedUrl = `HTTPS://example.com/obj?\t${'X-Amz-Signature'}=deadbeef123456`;
  for (const leakSummary of [
    `触发自 ${intranetHttpUrl}`,
    `回调 ${loopbackHttpUrl}`,
    '服务在 http://localhost:8080。',
    'callback\thttp://localhost:8080。',
    `下载自 ${upperSignedUrl}`,
    `含制表符签名 ${tabSignedUrl}`,
    `隐蔽 http://${['10', '20', '\u000730', '40'].join('.')}/api`,
  ]) {
    const leakRes = await runNightlyRebuild({
      outDir: sentinelOut,
      date: '2026-12-07',
        governanceInput: {
        entries: [{ id: 'chg-leak', date: '2026-12-07', contract: 'source', kind: 'optional', summary: leakSummary }],
      },
      renderLocked: makeSyntheticRenderer(),
    });
    assert.equal(leakRes.exitCode, 2, `应拦截泄露摘要：${leakSummary}`);
    assert.equal(leakRes.error.code, 'usage.invalid-governance-input');
  }

  // signed-urls.mjs 独立 list 与 strip 演练对大写 HTTPS:// 签名链同样命中并可剥离
  const signedToolRepo = path.join(dir, 'signed-urls-upper-repo');
  fs.mkdirSync(signedToolRepo, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: signedToolRepo });
  const upperSampleFile = path.join(signedToolRepo, 'note.md');
  fs.writeFileSync(upperSampleFile, `见 ${upperSignedUrl}\n`, 'utf8');
  spawnSync('git', ['add', 'note.md'], { cwd: signedToolRepo });
  const signedCli = path.join(REPO, 'tools/compliance/signed-urls.mjs');
  const rSignedList = spawnSync(process.execPath, [signedCli, 'list', '--root', signedToolRepo, '--json'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(rSignedList.status, 0, rSignedList.stderr);
  const listEnv = JSON.parse(rSignedList.stdout);
  assert.equal(listEnv.result.count, 1, 'signed-urls list 必须命中大写 HTTPS:// 签名链接');
  const rSignedStrip = spawnSync(process.execPath, [signedCli, 'strip', '--path', 'note.md', '--root', signedToolRepo, '--json'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(rSignedStrip.status, 0, rSignedStrip.stderr);
  const stripEnv = JSON.parse(rSignedStrip.stdout);
  assert.equal(stripEnv.result.written, false);
  assert.equal(stripEnv.result.files.length, 1);
  assert.equal(stripEnv.result.files[0].removed, 1, 'signed-urls strip 演练必须剥离大写 HTTPS:// 签名链接');

  const badSurrogateSnap = structuredClone(validSnap);
  badSurrogateSnap.breakingChanges.entries = [{ id: 'bad', date: '2026-12-07', contract: 'source', kind: 'optional', summary: 'bad\uD800text' }];
  const surrogateRes = await runNightlyRebuild({
    outDir: sentinelOut,
    date: '2026-12-07',
    governance: badSurrogateSnap,
    renderLocked: makeSyntheticRenderer(),
  });
  assert.equal(surrogateRes.exitCode, 2);
  assert.equal(surrogateRes.error.code, 'usage.invalid-governance-input');

  // appendControllabilityRow 锁内软链防跟随
  const { appendControllabilityRow, buildControllabilityRow } = await import(pathToFileURL(path.join(REPO, 'beiming/verify/controllability.mjs')).href);
  const symJsonlTarget = path.join(dir, 'jsonl-victim.txt');
  fs.writeFileSync(symJsonlTarget, 'keep-jsonl\n', 'utf8');
  const symJsonl = path.join(dir, 'sym-controllability.jsonl');
  fs.symlinkSync(symJsonlTarget, symJsonl);
  const fakeRow = buildControllabilityRow({
    filmId: 'probe',
    recordedAt: '2026-12-07T00:00:00Z',
    rebuild: {
      format: 'rebuild-regression/0.1',
      filmId: 'probe',
      pass: true,
      reason: 'ok',
      tier: 'hash-same-machine',
      gate: { psnrMinDb: 50, maxDiffFrac: 0.001, diffLevel: 5 / 255 },
      rev: 0,
      lockCheck: 'full',
      totalFrames: 1,
      identicalFrames: 1,
      failedFrames: [],
      mismatchedDeliverables: [],
      worstPsnrDb: Infinity,
      worstFracGt5: 0,
    },
  });
  await assert.rejects(() => appendControllabilityRow(symJsonl, fakeRow), (e) => e?.code === 'usage.invalid-out' || e?.code === 'ELOOP');
  assert.equal(fs.readFileSync(symJsonlTarget, 'utf8'), 'keep-jsonl\n');
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), '{"sentinel":true}\n');
});

test('evaluateIntegrationTestJson：判红时必须带上经脱敏的真实诊断，不再黑盒吞错', async () => {
  const { evaluateIntegrationTestJson } = await import(pathToFileURL(REBUILD_CLI).href);

  // 1. stdout 不是合法 JSON：把 stdout 末尾与 stderr 末尾都带进 message，且本机绝对路径要脱敏
  const polluted = '::error title=环境缺依赖：audio%3Apython::缺 numpy\n{"schemaVersion":1,';
  const invalid = evaluateIntegrationTestJson(polluted, 3, {
    rawStderr: `Traceback (most recent call last):\n  File "/home/runner/work/beiming-engine/engine/audio/test_audio.py", line 3\nModuleNotFoundError: No module named 'numpy'`,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'stage.integration-tests.invalid-json');
  assert.match(invalid.message, /输出不是合法 JSON（exit 3）/);
  assert.match(invalid.message, /诊断：/);
  assert.match(invalid.message, /stdout 末尾（无法解析）/);
  assert.match(invalid.message, /stderr 末尾：/);
  assert.match(invalid.message, /No module named 'numpy'/, '真实根因必须保留');
  assert.doesNotMatch(invalid.message, /\/home\/runner\/work/, '本机绝对路径必须脱敏');

  // 2. 合法 JSON 但有 env / fail 域：信封 error、缺依赖、失败项都要看得见
  const envJson = JSON.stringify({
    summary: { suites: 2, ran: 2, skippedSuites: 0, pass: 3, fail: 41 },
    error: { code: 'DEPS_MISSING', message: 'audio:python 缺依赖 numpy', hint: '运行 npm run setup' },
    warnings: ['audio:python 已跳过：缺少 numpy'],
    suites: [
      { id: 'ci', domain: 'ci', status: 'pass', counts: { pass: 3, fail: 0 } },
      {
        id: 'audio:python', domain: 'audio', status: 'env', counts: { pass: 0, fail: 41 },
        skipReason: 'Python 解释器 python3（3.12.3）缺 numpy：运行 npm run setup',
        missingDeps: ['numpy'],
        failures: [{ name: 'tests/audio/test_dep_missing_sample.py', message: "ModuleNotFoundError: No module named 'numpy'" }],
      },
    ],
  });
  const failed = evaluateIntegrationTestJson(envJson, 3);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'stage.integration-tests.failed');
  assert.match(failed.message, /audio:python\[env\]/);
  assert.match(failed.message, /信封 error=DEPS_MISSING/);
  assert.match(failed.message, /缺依赖：numpy/);
  assert.match(failed.message, /失败项：tests\/audio\/test_dep_missing_sample\.py/);

  // 3. 诊断过长时截断，不把 report.json 撑爆
  const huge = evaluateIntegrationTestJson('x'.repeat(50_000), 3, { rawStderr: 'y'.repeat(50_000) });
  assert.equal(huge.code, 'stage.integration-tests.invalid-json');
  assert.ok(huge.message.length < 4000, `诊断要截断，实际 ${huge.message.length} 字符`);

  // 4. 绿灯路径不受影响
  const allPass = JSON.stringify({
    summary: { suites: 1, ran: 1, skippedSuites: 0, pass: 10, fail: 0 },
    suites: [{ id: 'ci', domain: 'ci', status: 'pass', counts: { pass: 10, fail: 0 } }],
  });
  const ok = evaluateIntegrationTestJson(allPass, 0);
  assert.equal(ok.ok, true);
  assert.equal(ok.code, null);
  assert.doesNotMatch(ok.message, /诊断：/);
});

test('report.md：多行诊断折成一行，告警与阶段清单表格不留残行', () => {
  const multi = '第 1 行 CUDA_ERROR_OUT_OF_MEMORY\n第 2 行 | Nothing was written\r\n第 3 行';
  const flat = '第 1 行 CUDA_ERROR_OUT_OF_MEMORY 第 2 行 \\| Nothing was written 第 3 行';
  const md = renderNightlyMarkdownReport({
    ok: false, exitCode: 4, date: '2026-12-06', createdAt: '2026-12-06T02:00:00Z',
    alerts: [{ severity: 'blocking', source: 'style:node', code: 'TESTS_FAILED', message: multi }],
    pipeline: { stages: [{ order: 1, id: 'tests', label: '全量测试', blocking: true, status: 'fail', wallMs: 1000, summary: multi }] },
  });
  assert.ok(md.includes(`\`TESTS_FAILED\`：${flat}\n`), md);
  const table = md.slice(md.indexOf('| 顺序 | 阶段'));
  const rows = table.slice(0, table.indexOf('\n\n')).trimEnd().split('\n');
  assert.equal(rows.length, 3, rows.join('\n'));
  assert.ok(rows[2].endsWith(`| ${flat} |`), rows[2]);
  for (const row of rows) assert.match(row, /^\|.*\|$/, `表格残行：${row}`);
  assert.equal(md.split('\n').filter(line => /^(?:第 \d 行|.*\r$)/.test(line)).length, 0, '多行诊断不得在 Markdown 里另起一行');
});
