import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  checkPreviousBudgetCache,
  extractBudgetCacheDateFromKey,
  fetchLatestRemoteBudgetCacheDate,
  fetchWorkflowRunCreatedAt,
  isValidBudgetSample,
  listRemoteBudgetCaches,
  preflightGit,
  previousUtcCalendarDay,
  resolveNightlyWindow,
  selectPreviousRemoteBudgetCacheKey,
  updateBudgetCache,
} from './ci-workflow.mjs';
import { NIGHTLY_REBUILD_FORMAT, runNightlyRebuild } from './rebuild.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CI_WORKFLOW_CLI = path.join(HERE, 'ci-workflow.mjs');

function makeTempDir(t, prefix = 'beiming-nightly-ci-') {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBaseReport(overrides = {}) {
  return {
    format: NIGHTLY_REBUILD_FORMAT,
    mode: 'full-pipeline',
    ok: true,
    pass: true,
    exitCode: 0,
    date: '2026-12-03',
    wallMs: 600_000,
    budget: {
      date: '2026-12-03',
      maxWallSec: 7200,
      actualWallSec: 600,
      actualUtilizationRatio: 600 / 7200,
      withinBudget: true,
      deadlineExceeded: false,
    },
    published: {
      ok: true,
      wallMs: 520_000,
      works: [
        { workId: 'du', ok: true, totalFramesRendered: 8, wallMs: 520_000 },
      ],
    },
    error: null,
    ...overrides,
  };
}

test('resolveNightlyWindow 按不可变 run.created_at 锁定最近已结束 UTC 日历日，跨午夜排队与两种重跑均不漂移', async () => {
  assert.equal(previousUtcCalendarDay('2026-12-03T18:00:00Z'), '2026-12-02');
  assert.equal(previousUtcCalendarDay('2026-03-01T00:00:00Z'), '2026-02-28');
  assert.equal(previousUtcCalendarDay('2024-03-01T00:00:00Z'), '2024-02-29');

  // 原始运行在 2026-12-03 18:00 UTC 触发；即使排队跨午夜到 12-04 00:01 UTC，或 3 天后整轮重跑（run_started_at 变新），created_at 不变
  const seenUrls = [];
  const fakeFetch = async (url, init) => {
    seenUrls.push({ url, auth: init.headers.Authorization });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          id: 987654321,
          created_at: '2026-12-03T18:00:05Z',
          run_started_at: '2026-12-06T00:01:30Z',
        };
      },
    };
  };
  const ghEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_REPOSITORY: 'example-org/beiming-engine',
    GITHUB_RUN_ID: '987654321',
    GH_TOKEN: 'secret-token-value-12345',
  };
  const firstRun = await resolveNightlyWindow({ env: ghEnv, fetchImpl: fakeFetch });
  const fullRerun = await resolveNightlyWindow({ env: ghEnv, fetchImpl: fakeFetch });
  assert.equal(firstRun.date, '2026-12-02');
  assert.equal(firstRun.source, 'github-run-created-at');
  assert.equal(fullRerun.date, '2026-12-02');
  assert.equal(seenUrls[0].url, 'https://api.github.com/repos/example-org/beiming-engine/actions/runs/987654321');
  assert.equal(seenUrls[0].auth, 'Bearer secret-token-value-12345');

  // 接口失败在 GitHub Actions 下 fail-closed，且错误信息绝不回显令牌或响应原文
  await assert.rejects(
    () => fetchWorkflowRunCreatedAt({
      apiUrl: 'https://api.github.com',
      repository: 'example-org/beiming-engine',
      runId: '987654321',
      token: 'secret-token-value-12345',
      maxAttempts: 1,
      fetchImpl: async () => ({ ok: false, status: 403, async json() { return { message: 'forbidden' }; } }),
    }),
    (err) => {
      assert.equal(err.message, '无法查询工作流原始创建时间（HTTP 403）');
      assert.equal(err.message.includes('secret-token-value-12345'), false);
      return true;
    },
  );

  // 本地运行支持 --now 确定性求前一日 UTC，也支持 --date 显式指定
  const localRes = await resolveNightlyWindow({ env: {}, now: '2026-12-04T00:01:00Z' });
  assert.equal(localRes.date, '2026-12-03');
  assert.equal(localRes.source, 'local-clock');
  const explicitRes = await resolveNightlyWindow({ env: {}, explicitDate: '2026-11-30' });
  assert.equal(explicitRes.date, '2026-11-30');
});

test('isValidBudgetSample 与 checkPreviousBudgetCache / updateBudgetCache 拒绝早退失败、损坏缓存与旧日覆盖新日', async (t) => {
  const dir = makeTempDir(t);

  // 1. 用真实 runNightlyRebuild 生成首帧前就失败、预算内耗时的红灯报告，验证被严格排除
  const zeroOut = path.join(dir, 'zero-frame-out');
  const zeroFrameReport = await runNightlyRebuild({
    outDir: zeroOut,
    date: '2026-12-04',
    backend: 'linux-vulkan-5090',
    runtimeEnv: { platform: 'linux', arch: 'x64' },
    renderLocked: async () => {
      throw new Error('synthetic pre-frame launch error');
    },
  });
  assert.equal(zeroFrameReport.ok, false);
  assert.equal(zeroFrameReport.exitCode, 1);
  assert.equal(zeroFrameReport.budget.withinBudget, true);
  assert.equal(isValidBudgetSample(zeroFrameReport), false, '预算内耗时的早退失败报告不得当作有效预算样本');

  // 保存端不会用零帧失败报告覆盖已有有效缓存
  const stateFile = path.join(dir, 'state', 'prev-report.json');
  const validDay3 = path.join(dir, 'day3.json');
  fs.writeFileSync(validDay3, `${JSON.stringify(makeBaseReport({ date: '2026-12-03', budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 600, withinBudget: true, deadlineExceeded: false } }), null, 2)}\n`, 'utf8');
  assert.equal((await updateBudgetCache({ reportFile: validDay3, stateFile, env: {} })).saved, true);
  const beforeBytes = fs.readFileSync(stateFile, 'utf8');
  const zeroSave = await updateBudgetCache({ reportFile: path.join(zeroOut, 'report.json'), stateFile, env: {} });
  assert.equal(zeroSave.saved, false);
  assert.equal(zeroSave.reason, 'invalid-sample');
  assert.equal(fs.readFileSync(stateFile, 'utf8'), beforeBytes, '零帧失败绝不得覆写既有有效缓存');

  // 1b. 真实 runNightlyRebuild 在截止路径逐毫秒推进时钟时，report.wallMs 与 budget.actualWallSec 共用同一次取时并顺利通过校验
  const origNow = Date.now;
  let fakeClock = 1_700_000_000_000;
  let tickAfterDeadline = false;
  Date.now = () => (tickAfterDeadline ? ++fakeClock : fakeClock);
  let realDeadlineReport;
  try {
    realDeadlineReport = await runNightlyRebuild({
      outDir: null,
      date: '2026-12-03',
      runPipeline: true,
      backend: 'linux-vulkan-5090',
      browserOk: true,
      maxWallSec: 7200,
      stageRunners: {
        'integration-tests': ({ deadlineMs }) => {
          fakeClock = deadlineMs;
          tickAfterDeadline = true;
          throw Object.assign(new Error('deterministic budget deadline'), { isDeadlineError: true });
        },
      },
    });
  } finally {
    Date.now = origNow;
  }
  assert.equal(realDeadlineReport.error?.code, 'nightly.budget-deadline-exceeded');
  assert.equal(realDeadlineReport.budget.deadlineExceeded, true);
  assert.equal(realDeadlineReport.budget.actualWallSec, Math.round((realDeadlineReport.wallMs / 1000) * 1000) / 1000);
  assert.equal(isValidBudgetSample(realDeadlineReport), true, '真实截止报告 wallMs 与 budget.actualWallSec 共用同一次取时，必须通过校验');

  // 2. 真实超预算红灯、按生产落盘余量触发的截止超时红灯、以及跑完帧后的容差红灯均通过校验并可跨夜保存
  const overBudget = makeBaseReport({
    date: '2026-12-04',
    ok: false,
    pass: false,
    exitCode: 1,
    wallMs: 7_500_000,
    budget: { date: '2026-12-04', maxWallSec: 7200, actualWallSec: 7500, withinBudget: false, deadlineExceeded: false },
    alerts: [{ source: 'budget', code: 'nightly.budget-exceeded', message: 'over-budget' }],
    published: null,
  });
  const deadlineRed = makeBaseReport({
    date: '2026-12-04',
    ok: false,
    pass: false,
    exitCode: 1,
    wallMs: 7_170_000,
    budget: { date: '2026-12-04', maxWallSec: 7200, actualWallSec: 7170, withinBudget: false, deadlineExceeded: true },
    alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'deadline' }],
    published: null,
  });
  const tolRed = makeBaseReport({
    date: '2026-12-04',
    ok: false,
    pass: false,
    exitCode: 1,
    wallMs: 450_000,
    budget: { date: '2026-12-04', maxWallSec: 7200, actualWallSec: 450, withinBudget: true, deadlineExceeded: false },
    published: { ok: false, wallMs: 420_000, works: [{ workId: 'du', ok: false, totalFramesRendered: 8 }] },
  });
  for (const good of [makeBaseReport(), overBudget, deadlineRed, tolRed]) {
    assert.equal(isValidBudgetSample(good), true);
  }

  // 3. 负耗时、自相矛盾（含边界 wallMs=7200000 伪造超预算、缺显式超预算告警、非超时超预算夹带截止告警、7200s 预算 1ms+1帧+截止告警、published.ok=true 且 published.deadlineExceeded=true、exitCode=99 等）均被拒绝
  for (const bad of [
    { wallMs: -1, withinBudget: false },
    makeBaseReport({ exitCode: 2, ok: false, pass: false }),
    makeBaseReport({ exitCode: 3, ok: false, pass: false }),
    makeBaseReport({ exitCode: 99, ok: false, pass: false }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, error: { code: 'nightly.governance-git-failed', message: 'fail' }, published: null }),
    makeBaseReport({ budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: -1, withinBudget: false, deadlineExceeded: false } }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 100_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 100, withinBudget: false, deadlineExceeded: false }, published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_200_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7200.001, withinBudget: false, deadlineExceeded: false }, alerts: [{ source: 'budget', code: 'nightly.budget-exceeded', message: 'boundary' }], published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_200_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7200, withinBudget: false, deadlineExceeded: false }, alerts: [{ source: 'budget', code: 'nightly.budget-exceeded', message: 'boundary' }], published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_200_001, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7200.001 + 5e-10, withinBudget: false, deadlineExceeded: false }, alerts: [{ source: 'budget', code: 'nightly.budget-exceeded', message: 'sub-ns-drift' }], published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_200_001, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7200.001, withinBudget: false, deadlineExceeded: false }, alerts: [], error: null, published: null }),
    makeBaseReport({ ok: true, pass: true, exitCode: 0, wallMs: 1, budget: { date: '2026-12-01', maxWallSec: 7200, actualWallSec: 0.001, withinBudget: false, deadlineExceeded: true }, published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 1, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 0.001, withinBudget: false, deadlineExceeded: true }, alerts: [], published: { ok: false, deadlineExceeded: false, works: [{ workId: 'du', ok: false, totalFramesRendered: 1 }] } }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 1, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 0.001, withinBudget: false, deadlineExceeded: true }, alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'fake' }], published: { ok: false, deadlineExceeded: true, works: [{ workId: 'du', ok: false, totalFramesRendered: 1 }] } }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_500_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7500, withinBudget: false, deadlineExceeded: false }, alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'contradictory' }], published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_169_999, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7169.999, withinBudget: false, deadlineExceeded: true }, alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'deadline' }], published: null }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_170_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7170, withinBudget: false, deadlineExceeded: true }, alerts: [], error: null, published: { ok: false, deadlineExceeded: true, works: [{ workId: 'du', ok: false, totalFramesRendered: 1 }] } }),
    makeBaseReport({ ok: false, pass: false, exitCode: 1, wallMs: 7_170_500, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 7170.5, withinBudget: false, deadlineExceeded: true }, alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'deadline' }], published: { ok: true, deadlineExceeded: true, works: [{ workId: 'du', ok: true, totalFramesRendered: 1 }] } }),
    makeBaseReport({ ok: true, pass: true, exitCode: 0, wallMs: 600_000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 600, withinBudget: true, deadlineExceeded: false }, alerts: [{ source: 'budget', code: 'nightly.budget-deadline-exceeded', message: 'fake' }] }),
    makeBaseReport({ ok: true, pass: true, exitCode: 0, wallMs: 600_000, budget: { date: '2026-12-02', maxWallSec: 7200, actualWallSec: 600, withinBudget: true, deadlineExceeded: false } }),
    makeBaseReport({ ok: true, pass: true, exitCode: 0, wallMs: 1000, budget: { date: '2026-12-03', maxWallSec: 7200, actualWallSec: 600, withinBudget: true, deadlineExceeded: false } }),
  ]) {
    assert.equal(isValidBudgetSample(bad), false);
    const badFile = path.join(dir, 'bad-cache.json');
    fs.writeFileSync(badFile, JSON.stringify(bad), 'utf8');
    assert.equal(checkPreviousBudgetCache({ file: badFile, currentDate: '2026-12-04' }).usable, false);
    assert.equal((await updateBudgetCache({ reportFile: badFile, stateFile: path.join(dir, 'unused.json'), env: {} })).saved, false);
  }

  // 4. 采集日防逆序覆盖（v2 隔离前缀 + 完整 GITHUB_REF + 分页完备性 fail-closed + 精确键按日恢复）
  const day4File = path.join(dir, 'day4-over.json');
  fs.writeFileSync(day4File, `${JSON.stringify(overBudget, null, 2)}\n`, 'utf8');
  assert.equal((await updateBudgetCache({ reportFile: day4File, stateFile, env: {} })).saved, true);
  assert.equal(checkPreviousBudgetCache({ file: stateFile, currentDate: '2026-12-05' }).usable, true);
  assert.equal(checkPreviousBudgetCache({ file: stateFile, currentDate: '2026-12-03' }).usable, false);
  assert.equal(checkPreviousBudgetCache({ file: stateFile, currentDate: '2026-12-03' }).reason, 'newer-than-current-date');

  const lateDay3Save = await updateBudgetCache({ reportFile: validDay3, stateFile, env: {} });
  assert.equal(lateDay3Save.saved, false);
  assert.equal(lateDay3Save.reason, 'older-than-existing');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).date, '2026-12-04');

  // v2 隔离前缀与旧前缀彻底隔离
  assert.equal(extractBudgetCacheDateFromKey('nightly-rebuild-state-v2-main-2026-12-04-999-1', 'main'), '2026-12-04');
  assert.equal(extractBudgetCacheDateFromKey('nightly-rebuild-state-v2-release/1.0-rc1-2026-12-04-999-1', 'release/1.0-rc1'), '2026-12-04');
  assert.equal(extractBudgetCacheDateFromKey('nightly-rebuild-state-main-2026-12-04-999-1', 'main'), null, '旧前缀缓存不得进入 v2 作用域');
  assert.equal(extractBudgetCacheDateFromKey('nightly-rebuild-state-v2-main-2026-02-30-999-1', 'main'), null);

  const day2State = path.join(dir, 'concurrent-job-a', 'prev-report.json');
  fs.mkdirSync(path.dirname(day2State), { recursive: true });
  fs.writeFileSync(
    day2State,
    JSON.stringify(makeBaseReport({ date: '2026-12-02', budget: { date: '2026-12-02', maxWallSec: 7200, actualWallSec: 600, withinBudget: true, deadlineExceeded: false } })),
    'utf8',
  );
  const ghSaveEnv = {
    GITHUB_ACTIONS: 'true',
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_REPOSITORY: 'example-org/beiming-engine',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_NAME: 'main',
    GH_TOKEN: 'secret-token-cache-check',
  };

  // 同名标签（refs/tags/main）、缺 ref、非字符串 ref 的条目一律排除，且入口拒收 refs/pull/*
  await assert.rejects(
    () => listRemoteBudgetCaches({
      apiUrl: ghSaveEnv.GITHUB_API_URL,
      repository: ghSaveEnv.GITHUB_REPOSITORY,
      fullRef: 'refs/pull/42/merge',
      refName: '42/merge',
      token: ghSaveEnv.GH_TOKEN,
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { total_count: 0, actions_caches: [] }; } }),
    }),
    RangeError,
  );
  const seenEndpoints = [];
  const tagIsolatedSave = await updateBudgetCache({
    reportFile: validDay3,
    stateFile: path.join(dir, 'tag-isolated', 'prev-report.json'),
    env: ghSaveEnv,
    fetchImpl: async (url) => {
      seenEndpoints.push(url);
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            total_count: 4,
            actions_caches: [
              { ref: 'refs/tags/main', key: 'nightly-rebuild-state-v2-main-2026-12-05-300-1', created_at: '2026-12-05T18:00:00Z' },
              { key: 'nightly-rebuild-state-v2-main-2026-12-06-301-1', created_at: '2026-12-06T18:00:00Z' },
              { ref: 123, key: 'nightly-rebuild-state-v2-main-2026-12-07-302-1', created_at: '2026-12-07T18:00:00Z' },
              { ref: 'refs/heads/main', key: 'nightly-rebuild-state-v2-main-2026-12-02-198-1', created_at: '2026-12-02T18:00:00Z' },
            ],
          };
        },
      };
    },
  });
  assert.equal(tagIsolatedSave.saved, true);
  assert.match(seenEndpoints[0], /ref=refs%2Fheads%2Fmain/);

  // 远端存在同 ref 较新缓存（12-04）时：selectPreviousRemoteBudgetCacheKey 按采集日为 12-03 重跑选中精确 12-02 键，而 updateBudgetCache 拒绝 12-03 覆盖 12-04
  const mixedFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        total_count: 3,
        actions_caches: [
          { ref: 'refs/heads/main', key: 'nightly-rebuild-state-v2-main-2026-12-04-200-1', created_at: '2026-12-04T18:00:00Z' },
          { ref: 'refs/heads/main', key: 'nightly-rebuild-state-v2-main-2026-12-02-198-2', created_at: '2026-12-03T01:00:00Z' },
          { ref: 'refs/heads/main', key: 'nightly-rebuild-state-v2-main-2026-12-02-198-1', created_at: '2026-12-02T18:00:00Z' },
        ],
      };
    },
  });
  const picked = await selectPreviousRemoteBudgetCacheKey({
    currentDate: '2026-12-03',
    apiUrl: ghSaveEnv.GITHUB_API_URL,
    repository: ghSaveEnv.GITHUB_REPOSITORY,
    fullRef: ghSaveEnv.GITHUB_REF,
    refName: ghSaveEnv.GITHUB_REF_NAME,
    token: ghSaveEnv.GH_TOKEN,
    fetchImpl: mixedFetch,
  });
  assert.equal(picked.key, 'nightly-rebuild-state-v2-main-2026-12-02-198-2', '12-03 重跑应跳过 12-04 并精确恢复最新的 12-02 缓存');
  assert.equal(
    await fetchLatestRemoteBudgetCacheDate({
      apiUrl: ghSaveEnv.GITHUB_API_URL,
      repository: ghSaveEnv.GITHUB_REPOSITORY,
      fullRef: ghSaveEnv.GITHUB_REF,
      refName: ghSaveEnv.GITHUB_REF_NAME,
      token: ghSaveEnv.GH_TOKEN,
      fetchImpl: mixedFetch,
    }),
    '2026-12-04',
  );
  const remoteBlocked = await updateBudgetCache({
    reportFile: validDay3,
    stateFile: day2State,
    env: ghSaveEnv,
    fetchImpl: mixedFetch,
  });
  assert.equal(remoteBlocked.saved, false);
  assert.equal(remoteBlocked.reason, 'older-than-remote-cache');
  assert.equal(JSON.parse(fs.readFileSync(day2State, 'utf8')).date, '2026-12-02', '被远端新日期拦下时绝不得覆写本地状态');

  // 分页超过上限（5 页满 100 条且 total_count > 500）时 fail-closed，绝不凭截断结果放行保存
  const truncatedFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        total_count: 600,
        actions_caches: Array.from({ length: 100 }, (_, i) => ({
          ref: 'refs/heads/main',
          key: `nightly-rebuild-state-v2-main-2026-12-01-${i}-1`,
          created_at: '2026-12-01T18:00:00Z',
        })),
      };
    },
  });
  await assert.rejects(
    () => listRemoteBudgetCaches({
      apiUrl: ghSaveEnv.GITHUB_API_URL,
      repository: ghSaveEnv.GITHUB_REPOSITORY,
      fullRef: ghSaveEnv.GITHUB_REF,
      refName: ghSaveEnv.GITHUB_REF_NAME,
      token: ghSaveEnv.GH_TOKEN,
      fetchImpl: truncatedFetch,
    }),
    /分页超过查询上限/,
  );
  const truncatedSave = await updateBudgetCache({
    reportFile: validDay3,
    stateFile: day2State,
    env: ghSaveEnv,
    fetchImpl: truncatedFetch,
  });
  assert.equal(truncatedSave.saved, false);
  assert.equal(truncatedSave.reason, 'remote-cache-check-failed');

  // 远端缓存查询失败时 fail-closed，不冒险上传可能倒退的缓存
  const remoteErrBlocked = await updateBudgetCache({
    reportFile: validDay3,
    stateFile: day2State,
    env: ghSaveEnv,
    fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } }),
  });
  assert.equal(remoteErrBlocked.saved, false);
  assert.equal(remoteErrBlocked.reason, 'remote-cache-check-failed');
});

test('preflight-git 与 CLI 子命令捕获全部 Git stderr，绝不向日志透传邮箱或路径，并识别浅克隆', (t) => {
  const dir = makeTempDir(t);
  const git = (cwd, args) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  const originRepo = path.join(dir, 'origin-repo');
  fs.mkdirSync(originRepo, { recursive: true });
  git(originRepo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(originRepo, 'a.txt'), '1\n', 'utf8');
  git(originRepo, ['add', 'a.txt']);
  git(originRepo, ['commit', '-m', 'init']);
  fs.writeFileSync(path.join(originRepo, 'b.txt'), '2\n', 'utf8');
  git(originRepo, ['add', 'b.txt']);
  git(originRepo, ['commit', '-m', 'second']);

  // 正常完整仓库通过 preflight-git
  assert.deepEqual(preflightGit({ cwd: originRepo }), { ok: true });

  // 浅克隆被明确拦截
  const shallowRepo = path.join(dir, 'shallow-repo');
  git(dir, ['clone', '--depth', '1', pathToFileURL(originRepo).href, shallowRepo]);
  assert.throws(() => preflightGit({ cwd: shallowRepo }), (err) => err.code === 'nightly.git-shallow-clone' && err.exitCode === 3);

  // 注入含虚构个人邮箱的坏 Git 配置跑真实 CLI preflight-git：必须退出 3 且 stdout/stderr 零邮箱泄露
  const fakeEmail = ['preflight-leak', 'corp-mail.org'].join('@');
  const cliRes = spawnSync(process.execPath, [CI_WORKFLOW_CLI, 'preflight-git', '--cwd', originRepo], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.bare',
      GIT_CONFIG_VALUE_0: `bad-${fakeEmail}`,
    },
  });
  assert.equal(cliRes.status, 3);
  assert.equal(cliRes.stdout.includes(fakeEmail), false);
  assert.equal(cliRes.stderr.includes(fakeEmail), false);
  assert.equal(cliRes.stderr.includes('core.bare'), false);
  assert.match(cliRes.stderr, /^::error::自托管运行器 Git 预检失败（校验 HEAD：退出码 \d+）\n$/);

  // read-date 真实 CLI 联测
  const dateFile = path.join(dir, 'nightly-date.txt');
  const rwCli = spawnSync(process.execPath, [CI_WORKFLOW_CLI, 'resolve-window', '--now', '2026-12-04T00:01:00Z', '--out', dateFile], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '' },
  });
  assert.equal(rwCli.status, 0, rwCli.stderr);
  assert.equal(rwCli.stdout.trim(), '2026-12-03');
  const rdCli = spawnSync(process.execPath, [CI_WORKFLOW_CLI, 'read-date', '--file', dateFile], { encoding: 'utf8' });
  assert.equal(rdCli.status, 0, rdCli.stderr);
  assert.equal(rdCli.stdout.trim(), '2026-12-03');
});
