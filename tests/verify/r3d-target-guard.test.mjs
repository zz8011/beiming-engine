// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const GUARD_CLI = join(REPO_ROOT, 'tools/verify/r3d-target-guard.mjs');

function runGuard(args, { cwd = tmpdir(), env = {} } = {}) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.BEIMING_SHOWCASE_DIR;
  delete cleanEnv.BEIMING_R3D_TARGET_DIR;
  delete cleanEnv.CARGO_TARGET_DIR;
  Object.assign(cleanEnv, env);
  return spawnSync(process.execPath, [GUARD_CLI, ...args], { cwd, env: cleanEnv, encoding: 'utf8' });
}

test('r3d-target-guard 必红负测：7 类违规场景全部 fail-closed 返回非 0', async () => {
  const work = mkdtempSync(join(tmpdir(), 'r3d-guard-neg-'));
  try {
    const showcase = join(work, 'beiming-showcase');
    const cleanTarget = join(work, 'data2-r3d-target');
    const fakeRepo = join(work, 'fake-repo');
    mkdirSync(showcase, { recursive: true });
    mkdirSync(cleanTarget, { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/r3d'), { recursive: true });

    // 1. 缺失 --showcase-dir 且 cwd 不在 beiming-showcase 内（0 样本必红）
    const rMissing = runGuard(['--json'], { cwd: work });
    assert.equal(rMissing.status, 2, '0 样本必须返回 exit 2');
    const jMissing = JSON.parse(rMissing.stdout);
    assert.equal(jMissing.verdict, 'FAIL');
    assert.equal(jMissing.checkedSamples, 0);
    assert.equal(jMissing.violations[0].code, 'missing-showcase-dir');

    // 2. --showcase-dir 不存在或不是目录
    const rNotFound = runGuard(['--showcase-dir', join(work, 'no-such-showcase'), '--json']);
    assert.equal(rNotFound.status, 2);
    assert.equal(JSON.parse(rNotFound.stdout).verdict, 'FAIL');
    const fileAsShowcase = join(work, 'not-a-dir');
    writeFileSync(fileAsShowcase, 'x');
    const rNotDir = runGuard(['--showcase-dir', fileAsShowcase, '--json']);
    assert.equal(rNotDir.status, 2);
    assert.equal(JSON.parse(rNotDir.stdout).verdict, 'FAIL');

    // 3. --target-dir 指回 beiming-showcase/r3d-target 或等于 showcase
    const rInside = runGuard(['--showcase-dir', showcase, '--target-dir', join(showcase, 'r3d-target'), '--json']);
    assert.equal(rInside.status, 4);
    const jInside = JSON.parse(rInside.stdout);
    assert.equal(jInside.verdict, 'FAIL');
    assert.ok(jInside.violations.some(v => v.code === 'target-inside-showcase'));

    const rEqual = runGuard(['--showcase-dir', showcase, '--target-dir', showcase, '--json']);
    assert.equal(rEqual.status, 4);
    assert.equal(JSON.parse(rEqual.stdout).verdict, 'FAIL');

    // 3b. .. 前缀文件名（非父目录逃逸）：<showcase>/..cargo-cache 必须判在 showcase 内并报红
    const rDotDotName = runGuard(['--showcase-dir', showcase, '--target-dir', join(showcase, '..cargo-cache'), '--json']);
    assert.equal(rDotDotName.status, 4);
    const jDotDot = JSON.parse(rDotDotName.stdout);
    assert.equal(jDotDot.verdict, 'FAIL');
    assert.ok(jDotDot.violations.some(v => v.code === 'target-inside-showcase'));

    // 4. CARGO_TARGET_DIR 环境变量指回 showcase（未传 --target-dir）
    const rEnvInside = runGuard(['--showcase-dir', showcase, '--json'], {
      env: { CARGO_TARGET_DIR: join(showcase, 'r3d-target-env') },
    });
    assert.equal(rEnvInside.status, 4);
    assert.ok(JSON.parse(rEnvInside.stdout).violations.some(v => v.code === 'target-inside-showcase'));

    // 5. symlink 逃逸：外部软链（含绝对悬空软链、相对悬空软链、环路软链）指向 showcase 内部
    const subDir = join(showcase, 'nested');
    mkdirSync(subDir, { recursive: true });
    const escapeLink = join(work, 'escape-target-link');
    symlinkSync(subDir, escapeLink);
    const rEscape = runGuard(['--showcase-dir', showcase, '--target-dir', join(escapeLink, 'r3d-target'), '--json']);
    assert.equal(rEscape.status, 4);
    assert.ok(JSON.parse(rEscape.stdout).violations.some(v => v.code === 'target-inside-showcase'));

    const danglingAbs = join(work, 'dangling-abs-link');
    symlinkSync(join(showcase, 'nonexistent-target'), danglingAbs);
    for (const p of [danglingAbs, join(danglingAbs, 'sub')]) {
      const rDangling = runGuard(['--showcase-dir', showcase, '--target-dir', p, '--json']);
      assert.equal(rDangling.status, 4, `悬空软链 ${p} 必须报红`);
      assert.ok(JSON.parse(rDangling.stdout).violations.some(v => v.code === 'target-inside-showcase'));
    }

    const danglingRel = join(work, 'dangling-rel-link');
    symlinkSync('beiming-showcase/r3d-target', danglingRel);
    const rRel = runGuard(['--showcase-dir', showcase, '--target-dir', danglingRel, '--json']);
    assert.equal(rRel.status, 4, '相对悬空软链指向 showcase 必须报红');
    assert.ok(JSON.parse(rRel.stdout).violations.some(v => v.code === 'target-inside-showcase'));

    const loopA = join(work, 'loop-a');
    const loopB = join(work, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const rLoop = runGuard(['--showcase-dir', showcase, '--target-dir', loopA, '--json']);
    assert.equal(rLoop.status, 4, '软链环路必须 fail-closed 报红');
    assert.ok(JSON.parse(rLoop.stdout).violations.some(v => v.code === 'target-canonicalize-failed'));

    // 5b. 显式 CLI 缺值 / 空白值 / 标志型值必须 exit 2，绝不静默回落
    const rBlankTarget = runGuard(['--showcase-dir', showcase, '--target-dir', '   '], {
      env: { CARGO_TARGET_DIR: join(showcase, 'r3d-target') },
    });
    assert.equal(rBlankTarget.status, 2);
    const rEmptyShowcase = runGuard(['--showcase-dir', ''], { cwd: showcase });
    assert.equal(rEmptyShowcase.status, 2);
    const rFlagAsVal = runGuard(['--showcase-dir', '--json']);
    assert.equal(rFlagAsVal.status, 2);
    const rEmptyRepo = runGuard(['--showcase-dir', showcase, '--repo-root=']);
    assert.equal(rEmptyRepo.status, 2);
    const rTrailingTarget = runGuard(['--showcase-dir', showcase, '--target-dir']);
    assert.equal(rTrailingTarget.status, 2);

    // 6. showcase 顶层残留 target / r3d-target-chk / 大小写变体目录与软链
    const dirtyTarget = join(showcase, 'Target');
    const dirtyR3d = join(showcase, 'R3D-TARGET-chk');
    const dirtySym = join(showcase, 'r3d-target-sym');
    mkdirSync(dirtyTarget);
    mkdirSync(dirtyR3d);
    symlinkSync(cleanTarget, dirtySym);
    const rDirty = runGuard(['--showcase-dir', showcase, '--target-dir', cleanTarget, '--json']);
    assert.equal(rDirty.status, 4);
    const jDirty = JSON.parse(rDirty.stdout);
    assert.equal(jDirty.verdict, 'FAIL');
    const names = jDirty.violations.filter(v => v.code === 'forbidden-showcase-entry').map(v => v.name).sort();
    assert.deepEqual(names, ['R3D-TARGET-chk', 'Target', 'r3d-target-sym']);
    await fsRetryRm(dirtyTarget, { recursive: true, force: true });
    await fsRetryRm(dirtyR3d, { recursive: true, force: true });
    await fsRetryRm(dirtySym, { force: true });

    // 7. --check-repo-target 检出仓内 packages/r3d/target
    const repoTarget = join(fakeRepo, 'packages/r3d/target');
    mkdirSync(repoTarget, { recursive: true });
    const rRepoTarget = runGuard([
      '--showcase-dir', showcase,
      '--target-dir', cleanTarget,
      '--repo-root', fakeRepo,
      '--check-repo-target',
      '--json',
    ]);
    assert.equal(rRepoTarget.status, 4);
    assert.ok(JSON.parse(rRepoTarget.stdout).violations.some(v => v.code === 'repo-r3d-target-present'));
  } finally {
    await fsRetryRm(work, { recursive: true, force: true });
  }
});

test('r3d-target-guard 正向变绿：干净 showcase + 外部合法 target 返回 0 并输出真实样本数', async () => {
  const work = mkdtempSync(join(tmpdir(), 'r3d-guard-pos-'));
  try {
    const showcase = join(work, 'beiming-showcase');
    const nestedCwd = join(showcase, 'apps', 'demo');
    const externalTarget = join(work, 'data2-r3d-target');
    mkdirSync(nestedCwd, { recursive: true });
    mkdirSync(externalTarget, { recursive: true });

    // 显式参数 PASS
    const ok = runGuard(['--showcase-dir', showcase, '--target-dir', externalTarget, '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    const jOk = JSON.parse(ok.stdout);
    assert.equal(jOk.verdict, 'PASS');
    assert.equal(jOk.checkedSamples, 2);
    assert.deepEqual(jOk.violations, []);

    // cwd 在 beiming-showcase 子目录内自动探测 PASS
    const autoOk = runGuard(['--target-dir', externalTarget, '--json'], { cwd: nestedCwd });
    assert.equal(autoOk.status, 0, autoOk.stderr);
    const jAuto = JSON.parse(autoOk.stdout);
    assert.equal(jAuto.verdict, 'PASS');
    assert.equal(jAuto.showcaseDir, resolve(showcase));
    assert.ok(jAuto.checkedSamples >= 2);
  } finally {
    await fsRetryRm(work, { recursive: true, force: true });
  }
});
