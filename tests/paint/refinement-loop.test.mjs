// 受控精化闭环负测集（7 条路径）：防塌缩四铁律的必红回归。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, sha256 } from '../../core/foundation/cli.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { runPaint } from '../../tools/paint/cli.mjs';
import { FAULT, REPAIR_ROUTE, routeFault, Waterline } from '../../tools/paint/lib/refinement.mjs';
import { createProvider } from '../../tools/paint/lib/provider.mjs';
import { openSession } from '../../tools/paint/lib/session.mjs';
import { cubeMesh } from './fixtures/cube.mjs';
import { cpuScreens } from './fixtures/screens.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'paint', 'cli.mjs');
const inputs = { mesh: 'cube', backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
const createdAt = '2026-12-26T00:00:00.000Z';
const mesh = cubeMesh();

async function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-refine-'));
  // Windows 上 rmdir 偶发 EPERM/EBUSY：走有界退避的 fsRetryRm，不用裸 rmSync。
  t.after(() => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 }));
  return dir;
}

function makeSession(t, dir) {
  const session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  return session;
}

// 按 mix 把品红混进不透明像素（mix=1 整幅品红，0 不动）；frame 为 true 时连背景也填成品红（制造溢色雕刻）。
function mixMagenta(rgba, mix, frame = false) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (frame) rgba[i + 3] = 255;
    if (!rgba[i + 3]) continue;
    rgba[i] = Math.round(rgba[i] * (1 - mix) + 255 * mix);
    rgba[i + 1] = Math.round(rgba[i + 1] * (1 - mix));
    rgba[i + 2] = Math.round(rgba[i + 2] * (1 - mix) + 255 * mix);
  }
  return rgba;
}

// 视角 3 按种子分档使坏：mixFor(seed) 返回混入比例（修好时按首轮种子重渲，与既有 retry 测试同一手法）。
function stagedProvider(badMixBySeed, { frame = false, record } = {}) {
  const base = createProvider({ backend: 'procedural' });
  return {
    ...base,
    paint(input, signal) {
      record?.push({ viewId: input.viewId, seed: input.seed });
      const mix = input.viewId === 3 ? badMixBySeed(input.seed) : 0;
      const renderSeed = input.viewId === 3 && mix === 0 ? inputs.seed : input.seed;
      const r = base.paint({ ...input, seed: renderSeed }, signal);
      if (input.viewId === 3) mixMagenta(r.rgba, mix, frame);
      return r;
    },
  };
}

// 路径 1：默认不传 maxRetries/maxRounds → 严格单趟 0，与旧调用 100% 兼容（不重画、轨迹只有一轮）。
test('路径1：默认不传上限时单趟运行，绝不自动进入精化闭环', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session,
    provider: stagedProvider(() => 1, { record: seen }),
  });
  assert.equal(r.retries, 0);
  assert.equal(r.calls, 8, '只画首轮 8 个视角，一次重画都不许有');
  assert.equal(r.refinement.rounds, 1);
  assert.equal(r.refinement.stopReason, 'max_rounds_reached');
  assert.equal(seen.filter(c => c.viewId === 3).length, 1, '样本分母必须非零且视角 3 只画一次');
  t.diagnostic(`路径1 样本分母=${seen.length}`);
});

// 路径 2：打回 → 换种子重画 → Δ>0 持续改善 → 在推荐上限内收敛达标。
test('路径2：重画改善（Δ>0）并在第 1 轮收敛达标（converged: true）', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  // 首轮(seed=1)整幅品红；换种子重画后恢复正常 → 第 1 轮硬门禁通过
  const provider = stagedProvider(seed => (seed === inputs.seed ? 1 : 0), { record: seen });
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session, provider, maxRetries: 2,
  });
  assert.equal(r.retries, 1);
  assert.equal(r.projection.decision, 'accept');
  assert.equal(r.projection.verdict, 'pass');
  assert.equal(r.refinement.stopReason, 'converged');
  assert.equal(r.refinement.hardPass, true);
  assert.equal(r.refinement.rolledBack, false);
  assert.ok(r.refinement.trajectory[1].delta > 0, `第 1 轮改善增量必须为正（收到 ${r.refinement.trajectory[1].delta}）`);
  assert.ok(seen.length >= 9, `样本分母必须非零（收到 ${seen.length}）`);
  t.diagnostic(`路径2 样本分母=${seen.length} trajectory=${r.refinement.trajectory.map(e => `${e.round}:${e.score}`).join('->')}`);
});

// 路径 3：每轮都改善但始终不达标 → 到 maxRounds 硬上限立即止损，返回失败状态，绝不无限循环、绝不假绿。
test('路径3：持续改善但达 maxRounds 硬上限立即止损，最终失败状态（绝不假绿 PASS）', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  // 三个坏视角逐轮递减但始终有残留离群：第 1 轮修好 3、第 2 轮修好 5、7 永远修不好——
  // Δ 恒正把闭环推到硬上限，门禁始终不过，绝不假绿。
  const badViews = new Set([3, 5, 7]);
  const fixedBy = { 3: new Set([1010, 2019]), 5: new Set([2019]) };
  const base = createProvider({ backend: 'procedural' });
  const provider = {
    ...base,
    paint(input, signal) {
      seen.push({ viewId: input.viewId, seed: input.seed });
      const fixed = fixedBy[input.viewId]?.has(input.seed) ?? false;
      // 内容永远按首轮种子渲染（确定性），只有「修好与否」随轮变化：每轮真改善（Δ>0），7 永远修不好
      const r = base.paint({ ...input, seed: inputs.seed }, signal);
      if (badViews.has(input.viewId) && !fixed) mixMagenta(r.rgba, 1);
      return r;
    },
  };
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 2,
  });
  assert.equal(r.retries, 2, '必须打到硬上限 2 轮，不多跑一轮');
  assert.equal(r.calls, 16, '首轮 8 张 + 第 1 轮 4 张 + 第 2 轮 4 张（三个品红视角的污染连带出真实离群视角，一并打回）');
  assert.equal(r.refinement.stopReason, 'max_rounds_reached');
  assert.equal(r.refinement.hardPass, false);
  assert.notEqual(r.projection.verdict, 'pass', '失败状态绝不允许 advisory/水位线翻成 PASS');
  assert.equal(r.refinement.trajectory.length, 3);
  assert.ok(r.refinement.trajectory.slice(1).every(e => e.delta > 0), '每轮必须真的改善才会继续');
  assert.ok(seen.filter(c => badViews.has(c.viewId)).length === 8, `样本分母必须非零（收到 ${seen.length}）`);
  t.diagnostic(`路径3 样本分母=${seen.length} stopReason=${r.refinement.stopReason} trajectory=${r.refinement.trajectory.map(e => e.score.toFixed(2)).join('->')}`);
});

// 路径 4a：Δ==0（无改善）立即早停，不再盲跑后续轮次。
test('路径4a：Δ==0（无改善）立即早停并记 non_positive_delta', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  // 任何种子都整幅品红：重画前后产物一致，Δ 恒 0
  const provider = stagedProvider(() => 1, { record: seen });
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 2,
  });
  assert.equal(r.retries, 1, 'Δ<=0 立即早停，不许跑第 2 轮');
  assert.equal(r.refinement.stopReason, 'non_positive_delta');
  assert.equal(r.refinement.trajectory[1].delta, 0);
  t.diagnostic(`路径4a 样本分母=${seen.length}`);
});

// 路径 4b：Δ<0（退步）立即早停并自动回滚——产物与指标必须是历史最佳而非退步轮。
test('路径4b：Δ<0 立即早停并回滚至 bestVerifiedArtifact（产物与指标均为历史最佳）', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  const painted = [];
  const base = createProvider({ backend: 'procedural' });
  // 首轮整幅品红；第 1 轮重画变本加厉：整帧（含背景）刷黑 —— 溢色与离群都更严重，评分必退
  const provider = {
    ...base,
    paint(input, signal) {
      seen.push({ viewId: input.viewId, seed: input.seed });
      const r = base.paint(input, signal);
      if (input.viewId === 3) {
        if (input.seed === inputs.seed) mixMagenta(r.rgba, 1);
        // 第 1 轮重画整帧（含背景）刷成不透明纯黑：溢色与离群都更严重，评分必退
        else for (let i = 0; i < r.rgba.length; i += 4) r.rgba.set([0, 0, 0, 255], i);
      }
      if (input.viewId === 3) painted.push(Buffer.from(r.rgba));
      return r;
    },
  };
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 2,
  });
  assert.equal(r.refinement.stopReason, 'regression_rolled_back');
  assert.equal(r.refinement.rolledBack, true);
  assert.equal(r.refinement.bestRound, 0);
  assert.ok(r.refinement.trajectory[1].delta < 0, `第 1 轮必须是退步（收到 Δ=${r.refinement.trajectory[1].delta}）`);
  // 盘上产物必须是历史最佳：projection.json 的评分等于第 0 轮（最佳轮），视角 3 的图回滚到首轮画的那张
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'projection.json'), 'utf8'));
  assert.equal(record.critic.score, r.refinement.trajectory[0].score, '写出的质检记录必须是最佳轮指标');
  assert.equal(record.refinement.stopReason, 'regression_rolled_back');
  // 回滚时公开返回值与落盘完全同源于最佳快照：decision/score/verdict 逐项一致
  assert.equal(r.projection.decision, 'retry', '交付第 0 轮最佳快照，其判定是 retry 而非退步轮的 escalate');
  assert.equal(r.projection.decision, record.gate.decision);
  assert.equal(r.projection.score, record.critic.score);
  assert.equal(r.projection.verdict, record.critic.verdict);
  const view3 = fs.readFileSync(path.join(dir, 'views', '3.png'));
  assert.notEqual(sha256(view3), sha256(painted[1] ?? Buffer.alloc(0)), '退步轮的画绝不允许留在盘上');
  t.diagnostic(`路径4b 样本分母=${seen.length} best=${r.refinement.trajectory[0].score} last=${r.refinement.trajectory[1].score}`);
});

// 路径 5：非法上限（负数、非整数、NaN、>3）fail-closed 拒绝执行，不静默夹取。
test('路径5：非法上限 fail-closed 拒绝（负数/非整数/NaN/超硬封顶）', async t => {
  for (const bad of [-1, 1.5, NaN, 4]) {
    const dir = await makeTempDir(t);
    const session = makeSession(t, dir);
    await assert.rejects(
      () => runPaint({ mesh, renderScreen: cpuScreens(mesh), session, provider: createProvider({ backend: 'procedural' }), maxRounds: bad }),
      err => err instanceof CliError && err.code === 'usage.paint-range',
      `maxRounds=${bad} 必须拒绝`,
    );
  }
  // CLI 层：--max-rounds 超硬封顶与互斥冲突同样退出 2
  const over = spawnSync(process.execPath, [CLI, 'dummy.glb', '--max-rounds', '4', '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(over.status, 2);
  const conflict = spawnSync(process.execPath, [CLI, 'dummy.glb', '--max-retries', '1', '--max-rounds', '2', '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(conflict.status, 2, '两个别名给不同值必须拒绝');
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.match(help.stdout, /--max-rounds/);
  t.diagnostic('路径5 4 种非法上限全部被拒');
});

// 路径 6：防推翻——硬物理门禁失败 + VLM advisory 强推 PASS，最终仍判失败/escalate。
test('路径6：advisory 强推 PASS 绝不可推翻失败的硬门禁', async t => {
  const dir = await makeTempDir(t);
  const session = makeSession(t, dir);
  const seen = [];
  const provider = stagedProvider(() => 1, { record: seen });
  const r = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 1,
    advisory: { pass: true, recommend: 'pass', source: 'vlm-judge' },
  });
  assert.notEqual(r.projection.verdict, 'pass', '硬门禁失败时 advisory 强推也必须保持失败');
  assert.equal(r.refinement.hardPass, false);
  assert.equal(r.refinement.advisoryRejected, true, '拒绝采纳必须留痕');
  // 对照：硬门禁通过时 advisory 不算「被拒」
  const dir2 = await makeTempDir(t);
  const session2 = makeSession(t, dir2);
  const good = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), session: session2,
    provider: createProvider({ backend: 'procedural' }), maxRounds: 1,
    advisory: { pass: true },
  });
  assert.equal(good.refinement.hardPass, true);
  assert.equal(good.refinement.advisoryRejected, false);
  t.diagnostic(`路径6 样本分母=${seen.length} verdict=${r.projection.verdict}`);
});

// 路径 7：故障归因路由——ir_or_param_error（溢色雕刻为主）与 render_drift（渲染漂移）输出差异化 repairRoute。
test('路径7：故障归因路由区分 ir_or_param_error 与 render_drift', async t => {
  // 纯函数层：carved 显著且内容本体被共识认可（masked 占比低）→ 参数/IR 热更；部件遮蔽/离群 → 局部重渲
  assert.equal(routeFault({ carved: 30, masked: 0, observed: 1000, badParts: [] }), FAULT.PARAM);
  assert.equal(routeFault({ carved: 0, masked: 2, observed: 100, badParts: [] }), FAULT.DRIFT);
  assert.equal(routeFault({ carved: 0, masked: 0, observed: 100, badParts: [1] }), FAULT.DRIFT);
  // 真实品红离群报告形态：雕刻存在但部件遮蔽占绝对多数 → 渲染漂移
  assert.equal(routeFault({ carved: 73, masked: 1108, observed: 1181, badParts: [1, 2] }), FAULT.DRIFT);
  assert.equal(REPAIR_ROUTE[FAULT.PARAM], 'hot-update-params-ir');
  assert.equal(REPAIR_ROUTE[FAULT.DRIFT], 'local-re-render');
  assert.notEqual(REPAIR_ROUTE[FAULT.PARAM], REPAIR_ROUTE[FAULT.DRIFT]);

  // 集成层：单镜头内部污染 → 跨视角离群且部件遮蔽占多数 → render_drift → 局部重渲通道写进轨迹
  const dirB = await makeTempDir(t);
  const sessionB = makeSession(t, dirB);
  const seenB = [];
  const driftBad = stagedProvider(() => 1, { record: seenB });
  const rB = await runPaint({ mesh, renderScreen: cpuScreens(mesh), session: sessionB, provider: driftBad });
  const faultB = rB.refinement.trajectory[0].faultAttribution['3'];
  assert.equal(faultB, FAULT.DRIFT, `内部污染应归因渲染漂移（收到 ${faultB}）`);
  assert.equal(rB.refinement.trajectory[0].repairRoute['3'], 'local-re-render');
  // 盘上质检记录带同样的归因路由，机器 QA 随 projection.json 一起读到
  const recordB = JSON.parse(fs.readFileSync(path.join(dirB, 'projection.json'), 'utf8'));
  assert.equal(recordB.refinement.trajectory[0].faultAttribution['3'], FAULT.DRIFT);
  assert.equal(recordB.refinement.trajectory[0].repairRoute['3'], 'local-re-render');
  t.diagnostic(`路径7 样本分母=${seenB.length}`);
});

// 回归 P1：最佳水位线持久化到磁盘并在续跑恢复——maxCalls 截断后续跑，退化轮不得无条件登记为最佳。
test('回归P1：水位线持久化 + 续跑恢复，截断后的退化轮必须回滚至持久化最佳快照', async t => {
  const dir = await makeTempDir(t);
  const base = createProvider({ backend: 'procedural' });
  // 视角 3：首轮品红；第 1 轮重画退化成整帧纯黑。视角 5：恒坏，用来吃掉预算触发 maxCalls 截断。
  const provider = {
    ...base,
    paint(input, signal) {
      const r = base.paint({ ...input, seed: inputs.seed }, signal);
      if (input.viewId === 3) {
        if (input.seed === inputs.seed) mixMagenta(r.rgba, 1);
        else for (let i = 0; i < r.rgba.length; i += 4) r.rgba.set([0, 0, 0, 255], i);
      }
      if (input.viewId === 5) mixMagenta(r.rgba, 1);
      return r;
    },
  };
  // 第 1 次运行：首轮 8 张 + 第 1 轮重画画完视角 3（退化黑图）后触及 maxCalls=9 截断
  let session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  await assert.rejects(
    () => runPaint({ mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 2, maxCalls: 9 }),
    err => err instanceof CliError && err.code === 'contract.paint-max-calls',
  );
  session.release();
  // 截断瞬间盘上视角 3 已是退化黑图；持久化快照必须是第 0 轮最佳（覆盖前已落盘）
  const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'refinement-best.json'), 'utf8'));
  assert.equal(persisted.round, 0, '持久化快照必须是第 0 轮最佳，不是退化轮');
  assert.ok(persisted.views['3']?.meta?.sha256, '持久化快照必须带最佳轮视角 3 的元数据');
  const degraded = fs.readFileSync(path.join(dir, 'views', '3.png'));
  assert.notEqual(sha256(degraded), persisted.views['3'].meta.sha256, '截断后盘上是退化图，与持久化最佳不同');

  // 第 2 次运行（续跑）：退化轮不许无条件登记为首个最佳快照，必须回滚至持久化最佳
  session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  const r2 = await runPaint({ mesh, renderScreen: cpuScreens(mesh), session, provider, maxRounds: 2 });
  assert.equal(r2.refinement.stopReason, 'regression_rolled_back');
  assert.equal(r2.refinement.rolledBack, true, '续跑识别出退化轮必须记 rolledBack');
  assert.equal(r2.refinement.bestRound, 0);
  assert.ok(r2.refinement.trajectory.at(-1).delta < 0, '续跑首评必须量化出退步');
  const restored = fs.readFileSync(path.join(dir, 'views', '3.png'));
  assert.equal(sha256(restored), persisted.views['3'].meta.sha256, '盘上视角 3 必须恢复为持久化最佳快照那张');
  t.diagnostic(`P1 续跑回滚 best=${r2.refinement.trajectory[0].score.toFixed(2)} last=${r2.refinement.trajectory.at(-1).score.toFixed(2)}`);
});

// 回归 P2：水位线比较遵循 hardPass 严格优先；converged 只在保留快照确实 hardPass 时才成立。
test('回归P2：hardPass 严格优先于高分未通过轮，converged 与 hardPass 语义一致', async t => {
  const mk = (score, pass) => ({
    round: 0, score, pass,
    verdict: pass ? 'pass' : 'needs-repair', decision: pass ? 'accept' : 'retry',
  });
  const w = new Waterline();
  assert.equal(w.classify(mk(95, false)).action, 'advance');
  w.update(mk(95, false));
  // 未通过轮 95 在先：通过轮 90 分更低也必须严格优先
  assert.equal(w.classify(mk(90, true)).action, 'advance', 'hardPass 轮必须严格优先于更高分的未通过轮');
  w.update(mk(90, true));
  assert.equal(w.best.score, 90);
  assert.equal(w.best.pass, true, '保留快照必须是 hardPass 轮');
  // 已有通过轮后：再高分的未通过轮也必须被拒（绝不拿未通过轮覆盖通过轮）
  assert.equal(w.classify(mk(99, false)).action, 'rollback');
  w.update(mk(99, false));
  assert.equal(w.best.pass, true, '高分未通过轮绝不允许覆盖 hardPass 最佳');
  // 同级通过轮之间仍比综合分
  assert.equal(w.classify(mk(100, true)).action, 'advance');
  // converged 语义根基：未通过轮占最佳时 hardPass 为 false，上层不得报 converged
  const w2 = new Waterline();
  w2.update(mk(96, false));
  assert.equal(w2.best.pass, false);
  t.diagnostic('P2 hardPass 优先级 5 断言全过');
});
