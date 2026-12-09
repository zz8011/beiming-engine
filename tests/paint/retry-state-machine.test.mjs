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
import { CliError } from '../../tools/lib/cli.mjs';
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
  assert.equal(r.projection.decision, 'escalate');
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
