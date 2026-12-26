// 多视角绘制 retry 状态机回归测试：验证 tools/paint/cli.mjs 真接线 gateProjection 的 retry → 重画 → 复评 / escalate 闭环与 maxCalls 预算守卫。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from '../../core/foundation/cli.mjs';
import { runPaint } from '../../tools/paint/cli.mjs';
import { createProvider } from '../../tools/paint/lib/provider.mjs';
import { openSession } from '../../tools/paint/lib/session.mjs';
import { cubeMesh } from './fixtures/cube.mjs';
import { cpuScreens } from './fixtures/screens.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'paint', 'cli.mjs');
const inputs = { mesh: 'cube', backend: 'procedural', workflow: null, prompt: '', negative: '', seed: 1, views: 8, viewSize: 64, atlasSize: 64 };
const createdAt = '2026-12-08T00:00:00.000Z';
const mesh = cubeMesh();

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSession(t, dir) {
  const session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  return session;
}

test('maxRetries=1 时，首次离群视角触发 retry 换确定性种子重画并收敛为 accept', async t => {
  const dir = makeTempDir(t);
  const session = makeSession(t, dir);
  const base = createProvider({ backend: 'procedural' });
  const seenCalls = [];
  const flakyProvider = {
    ...base,
    paint(input, signal) {
      seenCalls.push({ viewId: input.viewId, seed: input.seed, tag: input.tag });
      // 首次画视角 3 时给品红坏图；换新种子重试后按同风格恢复正常出图
      const renderSeed = input.viewId === 3 && input.seed !== inputs.seed ? inputs.seed : input.seed;
      const r = base.paint({ ...input, seed: renderSeed }, signal);
      if (input.viewId === 3 && input.seed === inputs.seed) {
        for (let i = 0; i < r.rgba.length; i += 4) {
          if (r.rgba[i + 3]) r.rgba.set([255, 0, 255], i);
        }
      }
      return r;
    },
  };
  const events = [];
  const r = await runPaint({
    mesh,
    renderScreen: cpuScreens(mesh),
    provider: flakyProvider,
    session,
    maxRetries: 1,
    onEvent: e => events.push(e),
  });
  assert.equal(r.retries, 1);
  assert.equal(r.calls, 9, '首轮 8 视角 + 重试视角 3 共 9 次调用');
  assert.equal(r.projection.decision, 'accept');
  assert.equal(r.projection.verdict, 'pass');
  const retryCalls = seenCalls.filter(c => c.viewId === 3);
  assert.equal(retryCalls.length, 2);
  assert.notEqual(retryCalls[1].seed, retryCalls[0].seed, '重试必须使用不同于首轮的确定性种子');
  const retryEvent = events.find(e => e.type === 'retry');
  assert.deepEqual(retryEvent, { type: 'retry', attempt: 1, views: [3] });
});

test('maxRetries=1 且重画仍离群时，收敛为 escalate 不无限循环', async t => {
  const dir = makeTempDir(t);
  const session = makeSession(t, dir);
  const base = createProvider({ backend: 'procedural' });
  const alwaysBad = {
    ...base,
    paint(input, signal) {
      const r = base.paint(input, signal);
      if (input.viewId === 3) {
        for (let i = 0; i < r.rgba.length; i += 4) {
          if (r.rgba[i + 3]) r.rgba.set([255, 0, 255], i);
        }
      }
      return r;
    },
  };
  const r = await runPaint({
    mesh,
    renderScreen: cpuScreens(mesh),
    provider: alwaysBad,
    session,
    maxRetries: 1,
  });
  assert.equal(r.retries, 1);
  assert.equal(r.calls, 9);
  // 交付的是最佳轮（第 0 轮）快照：公开摘要与 projection.json 同源于最佳轮，判定为 retry；
  // 「escalate」是最后一轮（预算耗尽）的判定，留在轨迹里交给人看。
  assert.equal(r.projection.decision, 'retry');
  assert.equal(r.refinement.trajectory.at(-1).decision, 'escalate');
  assert.equal(r.refinement.stopReason, 'non_positive_delta');
  const rec = JSON.parse(fs.readFileSync(path.join(session.dir, 'projection.json'), 'utf8'));
  assert.equal(rec.gate.decision, r.projection.decision, '落盘记录与公开返回值必须同源于最佳快照');
});

test('重试阶段严格遵守 maxCalls 上限，绝不越过花费/调用预算', async t => {
  const dir = makeTempDir(t);
  const session = makeSession(t, dir);
  const base = createProvider({ backend: 'procedural' });
  const spoiled = {
    ...base,
    paint(input, signal) {
      const r = base.paint(input, signal);
      if (input.viewId === 3) {
        for (let i = 0; i < r.rgba.length; i += 4) {
          if (r.rgba[i + 3]) r.rgba.set([255, 0, 255], i);
        }
      }
      return r;
    },
  };
  await assert.rejects(
    () => runPaint({
      mesh,
      renderScreen: cpuScreens(mesh),
      provider: spoiled,
      session,
      maxRetries: 1,
      maxCalls: 8,
    }),
    err => err instanceof CliError && err.code === 'contract.paint-max-calls',
  );
});

test('CLI --max-retries 校验范围 0-2，非法值退出 2', () => {
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--max-retries/);
  const bad = spawnSync(process.execPath, [CLI, 'dummy.glb', '--max-retries', '5', '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(bad.status, 2);
});

test('maxRetries=2 + maxCalls 截断后 resume 持久化 retry 进度并推进至第二轮种子（2019）', async t => {
  const dir = makeTempDir(t);
  const base = createProvider({ backend: 'procedural' });
  const seed1 = (inputs.seed + 1 * 1009) % 2147483647; // 1010
  const seed2 = (inputs.seed + 2 * 1009) % 2147483647; // 2019
  const seenCalls = [];
  // Δ<=0 早停铁律下，每轮重画必须真的改善（Δ>0）才会推进到下一轮：
  // 视角 3 在首轮(seed=1)整幅品红、第 1 轮重试(seed=1010)半幅品红（仍离群但评分改善）、第 2 轮重试(seed=2019)完全恢复正常。
  const badMix = { [inputs.seed]: 1, [seed1]: 0.5, [seed2]: 0 };
  const twoStageProvider = {
    ...base,
    paint(input, signal) {
      seenCalls.push({ viewId: input.viewId, seed: input.seed, tag: input.tag });
      const mix = input.viewId === 3 ? badMix[input.seed] ?? 0 : 0;
      const renderSeed = input.viewId === 3 && input.seed === seed2 ? inputs.seed : input.seed;
      const r = base.paint({ ...input, seed: renderSeed }, signal);
      if (mix > 0) {
        for (let i = 0; i < r.rgba.length; i += 4) {
          if (r.rgba[i + 3]) {
            r.rgba[i] = Math.round(r.rgba[i] * (1 - mix) + 255 * mix);
            r.rgba[i + 1] = Math.round(r.rgba[i + 1] * (1 - mix));
            r.rgba[i + 2] = Math.round(r.rgba[i + 2] * (1 - mix) + 255 * mix);
          }
        }
      }
      return r;
    },
  };

  // 第 1 次运行：预算仅够画完首轮 8 个视角，进入第 1 轮重试前触及 maxCalls=8 截断
  let session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  await assert.rejects(
    () => runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: twoStageProvider, session, maxRetries: 2, maxCalls: 8 }),
    err => err instanceof CliError && err.code === 'contract.paint-max-calls',
  );
  session.release();

  // 第 2 次运行（resume）：预算 maxCalls=1，完成 attempt=1 (seed=1010) 后进入 attempt=2 前触及 maxCalls=1 截断
  session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  await assert.rejects(
    () => runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: twoStageProvider, session, maxRetries: 2, maxCalls: 1 }),
    err => err instanceof CliError && err.code === 'contract.paint-max-calls',
  );
  assert.deepEqual(session.data.retry, { attempt: 1, targets: [3], done: [3] });
  session.release();

  // 第 3 次运行（resume）：必须从持久化 attempt=1 推进到 attempt=2 (seed=2019)，绝不重复 seed=1010
  session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  const events = [];
  const res = await runPaint({
    mesh,
    renderScreen: cpuScreens(mesh),
    provider: twoStageProvider,
    session,
    maxRetries: 2,
    maxCalls: 1,
    onEvent: e => events.push(e),
  });
  assert.equal(res.retries, 2);
  assert.equal(res.calls, 1);
  assert.equal(res.projection.decision, 'accept');
  assert.equal(res.projection.verdict, 'pass');
  const view3Calls = seenCalls.filter(c => c.viewId === 3);
  assert.equal(view3Calls.length, 3, '视角 3 应累计调用 3 次（首轮 + retry1 + retry2），零重复');
  assert.deepEqual(view3Calls.map(c => c.seed), [inputs.seed, seed1, seed2]);
  assert.deepEqual(events.find(e => e.type === 'retry'), { type: 'retry', attempt: 2, views: [3] });
  t.diagnostic(`retry-resume 样本分母=${seenCalls.length} view3调用=${view3Calls.map(c => c.seed).join('->')}`);
});

test('同一轮多视角重试中途被 maxCalls 截断后 resume，跳过已完成视角不重复付费', async t => {
  const dir = makeTempDir(t);
  const base = createProvider({ backend: 'procedural' });
  const seed1 = (inputs.seed + 1 * 1009) % 2147483647; // 1010
  const seenCalls = [];
  const twoBadProvider = {
    ...base,
    paint(input, signal) {
      seenCalls.push({ viewId: input.viewId, seed: input.seed, tag: input.tag });
      const bad = (input.viewId === 3 || input.viewId === 5) && input.seed === inputs.seed;
      const renderSeed = (input.viewId === 3 || input.viewId === 5) && input.seed !== inputs.seed ? inputs.seed : input.seed;
      const r = base.paint({ ...input, seed: renderSeed }, signal);
      if (bad) {
        for (let i = 0; i < r.rgba.length; i += 4) {
          if (r.rgba[i + 3]) r.rgba.set([255, 0, 255], i);
        }
      }
      return r;
    },
  };

  let session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  // 首轮 8 张 + 第 1 轮重试第 1 个坏视角（共 9 次），第 2 个坏视角触发 maxCalls=9
  await assert.rejects(
    () => runPaint({ mesh, renderScreen: cpuScreens(mesh), provider: twoBadProvider, session, maxRetries: 2, maxCalls: 9 }),
    err => err instanceof CliError && err.code === 'contract.paint-max-calls',
  );
  assert.equal(session.data.retry.attempt, 1);
  assert.equal(session.data.retry.targets.length, 2);
  assert.equal(session.data.retry.done.length, 1);
  const firstRetried = session.data.retry.done[0];
  const secondTarget = session.data.retry.targets.find(v => v !== firstRetried);
  session.release();

  // 第 2 次运行（resume）：预算 maxCalls=1，仅补画同轮剩余的另一个坏视角
  session = openSession(dir, { inputs, mesh: { file: 'cube.glb', bytes: 0 }, createdAt });
  t.after(() => session.release());
  const events = [];
  const res = await runPaint({
    mesh, renderScreen: cpuScreens(mesh), provider: twoBadProvider, session, maxRetries: 2, maxCalls: 1,
    onEvent: e => events.push(e),
  });
  assert.equal(res.retries, 1);
  assert.equal(res.calls, 1);
  assert.equal(res.projection.decision, 'accept');
  assert.deepEqual(events.find(e => e.type === 'retry'), { type: 'retry', attempt: 1, views: [secondTarget] });
  assert.equal(seenCalls.filter(c => c.viewId === firstRetried && c.seed === seed1).length, 1, '已重画视角不得重复付费');
  assert.equal(seenCalls.filter(c => c.viewId === secondTarget && c.seed === seed1).length, 1, '未重画视角应以同轮种子补画一次');
  t.diagnostic(`mid-round-resume 样本分母=${seenCalls.length} targets=[${session.data.retry.targets.join(',')}]`);
});
