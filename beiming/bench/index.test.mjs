// EXP-PR18-P2-3：beiming/bench/index.mjs 复用共享 isMain（beiming/kernel/cli.mjs，与 core/foundation/cli.mjs 同一份实现）。
// 手写的 `new URL('file://' + process.argv[1])` 在经符号链接或含 # / % 的路径直接运行时认不出自己，
// 入口会静默什么都不做（stdout 为空）却仍然退出 0；共享 isMain 按 realpath 比较，三种形态都必须照常输出。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('./index.mjs', import.meta.url));

function runBench(script) {
  const run = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

test('EXP-PR18-P2-3：直接运行、符号链接、含 # / % 的目录三种形态都识别为入口并输出 10 个场景', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'beiming-bench-main-'));
  try {
    const direct = runBench(entry);
    assert.equal(direct.status, 0, direct.stderr);
    assert.match(direct.stdout, /10 个场景，0 个有问题/);

    // 纯符号链接：process.argv[1] 是链接路径，import.meta.url 是真实路径。
    const link = path.join(root, 'bench-link.mjs');
    symlinkSync(entry, link);
    const viaLink = runBench(link);
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.match(viaLink.stdout, /10 个场景，0 个有问题/);

    // 含 # 与 % 的目录名：旧的 `new URL('file://' + argv[1])` 会把 # 当片段、% 当转义，认不出自己。
    const oddDir = path.join(root, 'we#ird%20dir');
    mkdirSync(oddDir, { recursive: true });
    const oddLink = path.join(oddDir, 'index.mjs');
    symlinkSync(entry, oddLink);
    const viaOdd = runBench(oddLink);
    assert.equal(viaOdd.status, 0, viaOdd.stderr);
    assert.match(viaOdd.stdout, /10 个场景，0 个有问题/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('EXP-PR18-P2-3：被 import 时不是入口，不得抢跑场景检查器', async () => {
  const { runRegressionScenarios, REGRESSION_SCENARIO_COUNT } = await import('./index.mjs');
  assert.equal(REGRESSION_SCENARIO_COUNT, 10);
  const results = runRegressionScenarios();
  assert.equal(results.length, REGRESSION_SCENARIO_COUNT);
  assert.deepEqual(results.filter((r) => r.problems.length), []);
});
