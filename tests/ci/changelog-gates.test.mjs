// item:2863 两条确定性必红门禁的独立测试（含 Fail-Closed 负向必红夹具）：
//   1. check-pr：PR 改动运行时/代码未新增合规 changelog.d/<name>.<type>.md 必红；release/v* 分支与纯文档/纯测试/纯 changelog 白名单放行。
//   2. check-release：发版段落相对上一个 tag 漏掉任一 squash 提交标题的 (#NNN) 必红；全覆盖必绿（含 release: 提交豁免与幂等重试回退前一个 tag）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  checkPrFragments,
  checkReleasePrCoverage,
  extractPrNumbers,
  isFragmentExemptPath,
} from './changelog.mjs';
import { REPO, runNode } from './helpers.mjs';

const TOOL = path.join(REPO, 'tests/ci/changelog.mjs');

function makeGitFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-changelog-gate-'));
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr || r.error?.message}`);
    return r.stdout.trim();
  };
  git('init', '-b', 'main', '-q');
  git('config', 'user.name', 'test-bot');
  git('config', 'user.email', 'test-bot@example.invalid');
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  const commit = (msg) => {
    git('add', '-A');
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return { dir, git, write, commit, cleanup };
}

const BASE_CHANGELOG = `# 更新日志

## [Unreleased]

## [2.0.0] - 2026-12-20

### Added

- 初始发布 (#100)。

[Unreleased]: https://example.invalid/compare/v2.0.0...HEAD
[2.0.0]: https://example.invalid/releases/tag/v2.0.0
`;

const makeV210Changelog = (entries) => `# 更新日志

## [Unreleased]

## [2.1.0] - 2026-12-25

### Fixed

${entries.map(e => `- ${e}`).join('\n')}

## [2.0.0] - 2026-12-20

### Added

- 初始发布 (#100)。

[Unreleased]: https://example.invalid/compare/v2.1.0...HEAD
[2.1.0]: https://example.invalid/compare/v2.0.0...v2.1.0
[2.0.0]: https://example.invalid/releases/tag/v2.0.0
`;

test('纯函数：白名单路径与 Windows 反斜杠归一化、release/v* 分支豁免与缺失片段必红', () => {
  // 白名单放行
  for (const p of [
    'AGENTS.md',
    'README.md',
    'CHANGELOG.md',
    'docs/CLI.md',
    'docs\\nested\\guide.md',
    'tests/ci/foo.test.mjs',
    'core/kernel/math.test.mjs',
    ['engine', 'audio', 'test_meter.py'].join('/'),
    'changelog.d/README.md',
    'changelog.d/fix-a.fixed.md',
    '.github/pull_request_template.md',
    'LICENSES/MIT.txt',
  ]) {
    assert.equal(isFragmentExemptPath(p), true, `应豁免白名单路径：${p}`);
  }
  // 运行时/代码/工作流/构建配置必不豁免（使用合成路径避免静态依赖图误建虚假边）
  for (const p of [
    'core/kernel/sample-time.mjs',
    'core\\kernel\\sample-time.mjs',
    'engine/render/sample-page.mjs',
    'tools/sample-cli.mjs',
    'packages/sample-pkg/index.mjs',
    '.github/workflows/sample.yml',
    'package.json',
    'docs/script.mjs',
  ]) {
    assert.equal(isFragmentExemptPath(p), false, `运行时/代码路径不得豁免：${p}`);
  }

  assert.equal(checkPrFragments({ branch: 'feat/x', changedFiles: ['core/kernel/sample-time.mjs'] }).ok, false);
  assert.equal(checkPrFragments({ branch: 'feat/x', changedFiles: ['core\\kernel\\sample-time.mjs', 'changelog.d\\README.md'] }).ok, false);
  assert.equal(checkPrFragments({ branch: 'feat/x', changedFiles: ['core/kernel/sample-time.mjs', 'changelog.d/bad.md'] }).ok, false);
  assert.equal(checkPrFragments({ branch: 'feat/x', changedFiles: ['core/kernel/sample-time.mjs', 'changelog.d/old.fixed.md'], addedFiles: [] }).ok, false);
  assert.equal(checkPrFragments({ branch: 'feat/x', changedFiles: ['core/kernel/sample-time.mjs', 'changelog.d/ok.fixed.md'], addedFiles: ['changelog.d/ok.fixed.md'] }).ok, true);
  assert.equal(checkPrFragments({ branch: 'release/v2.2.3', changedFiles: ['package.json', 'CHANGELOG.md'] }).ok, true);
  assert.equal(checkPrFragments({ branch: 'release/v2.2.3-alpha.1', changedFiles: ['core/kernel/sample-time.mjs'] }).ok, true);
  assert.equal(checkPrFragments({ branch: 'release/v2-not-semver', changedFiles: ['core/kernel/sample-time.mjs'] }).ok, false);
  assert.equal(checkPrFragments({ branch: 'feat/docs', changedFiles: ['docs/guide.md', 'tests/a.test.mjs', 'AGENTS.md'] }).ok, true);
});

test('CLI check-pr：改运行时代码漏片段/仅改旧片段/非法片段/空片段/坏 base 必红；合规与豁免放行', async t => {
  const f = makeGitFixture();
  t.after(f.cleanup);
  f.write('CHANGELOG.md', BASE_CHANGELOG);
  f.write('changelog.d/README.md', '# fragments\n');
  f.write('changelog.d/existing.fixed.md', '- 已有旧片段。\n');
  f.write('core/runtime.mjs', 'export const v = 1;\n');
  const base = f.commit('init base');

  // 负向 1：无 --base 必须 exit 2（Fail-Closed）
  const noBase = await runNode(TOOL, ['check-pr', '--repo', f.dir, '--json']);
  assert.equal(noBase.code, 2, noBase.stderr);

  // 负向 2：无效 --base 必须 exit 4（Fail-Closed）
  const badBase = await runNode(TOOL, ['check-pr', '--base', 'refs/heads/no-such-branch', '--repo', f.dir, '--json']);
  assert.equal(badBase.code, 4, badBase.stderr);
  assert.equal(badBase.json.error.code, 'GIT_ERROR');

  // 负向 3：改运行时代码但漏写 changelog.d 片段 → exit 4
  f.git('checkout', '-b', 'feat/missing-frag', '-q');
  f.write('core/runtime.mjs', 'export const v = 2;\n');
  f.commit('feat: runtime change without fragment (#201)');
  const rMiss = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'feat/missing-frag', '--repo', f.dir, '--json']);
  assert.equal(rMiss.code, 4, rMiss.stderr);
  assert.equal(rMiss.json.error.code, 'CHANGELOG_FRAGMENT_MISSING');
  assert.deepEqual(rMiss.json.error.message.includes('core/runtime.mjs'), true);

  // 负向 4：仅修改已有旧片段或 README.md（非新增）→ exit 4
  f.write('changelog.d/existing.fixed.md', '- 修改了旧片段。\n');
  f.write('changelog.d/README.md', '# fragments updated\n');
  f.commit('docs: touch old fragment and readme');
  const rOld = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'feat/missing-frag', '--repo', f.dir, '--json']);
  assert.equal(rOld.code, 4, rOld.stderr);
  assert.equal(rOld.json.error.code, 'CHANGELOG_FRAGMENT_MISSING');

  // 负向 5：新增非法命名片段 → exit 4
  f.write('changelog.d/bad-name.md', '- 非法文件名。\n');
  f.write('changelog.d/wrong-type.improved.md', '- 非法分类。\n');
  f.commit('docs: invalid fragment names');
  const rBadName = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'feat/missing-frag', '--repo', f.dir, '--json']);
  assert.equal(rBadName.code, 4, rBadName.stderr);
  assert.equal(rBadName.json.error.code, 'CHANGELOG_FRAGMENT_MISSING');

  // 负向 6：新增空片段/无条目片段 → exit 4
  f.write('changelog.d/empty.fixed.md', '\n   \n');
  f.commit('docs: empty fragment');
  const rEmpty = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'feat/missing-frag', '--repo', f.dir, '--json']);
  assert.equal(rEmpty.code, 4, rEmpty.stderr);
  assert.equal(rEmpty.json.error.code, 'CHANGELOG_FRAGMENT_MISSING');
  assert.deepEqual(rEmpty.json.error.message.includes('changelog.d/empty.fixed.md'), true);

  // 正向 1：release/v* 分支豁免放行
  const rRel = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'release/v2.1.0', '--repo', f.dir, '--json']);
  assert.equal(rRel.code, 0, rRel.stderr);
  assert.equal(rRel.json.reason, 'release-branch');

  // 正向 2：新增合规片段并写入条目 → exit 0
  f.write('changelog.d/feat-runtime-v2.fixed.md', '- 升级运行时到 v2。\n');
  f.commit('docs: add valid fragment');
  const rOk = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'feat/missing-frag', '--repo', f.dir, '--json']);
  assert.equal(rOk.code, 0, rOk.stderr);
  assert.equal(rOk.json.reason, 'has-fragment');
  assert.deepEqual(rOk.json.fragments, ['changelog.d/feat-runtime-v2.fixed.md']);

  // 正向 3：纯文档/纯测试/纯 changelog 分支放行 → exit 0
  f.git('checkout', '-b', 'docs/only', base, '-q');
  f.write('docs/guide.md', '# Guide\n');
  f.write('tests/ci/sample.test.mjs', '// test\n');
  f.write('AGENTS.md', '# Agents\n');
  f.write('changelog.d/extra.added.md', '- 仅日志。\n');
  f.commit('docs: docs and tests only');
  const rDocs = await runNode(TOOL, ['check-pr', '--base', base, '--head', 'HEAD', '--branch', 'docs/only', '--repo', f.dir, '--json']);
  assert.equal(rDocs.code, 0, rDocs.stderr);
  assert.equal(rDocs.json.reason, 'exempt-paths-only');
});

test('纯函数：PR 号提取、严格弱序数值排序与前缀撞号防护', () => {
  assert.deepEqual(extractPrNumbers('fix(render): foo (#352)'), ['352']);
  assert.deepEqual(extractPrNumbers('chore: merge (#9) and (#10)'), ['9', '10']);
  assert.deepEqual(extractPrNumbers('docs: no pr number here'), []);

  const commits = [
    { sha: 'aaa', subject: 'fix: ten (#10)' },
    { sha: 'bbb', subject: 'fix: nine (#9)' },
    { sha: 'ccc', subject: 'fix: collision (#352)' },
    { sha: 'ddd', subject: 'release: v2.1.0 (#999)' },
  ];
  const bad = checkReleasePrCoverage('- 修复 #9、#10 与 #3520。\n', commits);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.requiredPrs, ['9', '10', '352']);
  assert.deepEqual(bad.missing.map(m => m.pr), ['352']);
  assert.equal(bad.exemptCommits.length, 1);

  const ok = checkReleasePrCoverage('- 修复 #9（PR #10），补记 (#352)。\n', commits);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missing, []);
});

test('CLI check-release：漏记 squash PR 号必红；无 prev-tag 或缺段落必红；全覆盖与幂等重试必绿', async t => {
  const f = makeGitFixture();
  t.after(f.cleanup);
  f.write('CHANGELOG.md', BASE_CHANGELOG);
  f.write('core/a.mjs', 'export const a = 1;\n');
  f.commit('feat: initial release (#100)');

  // 负向 1：没有任何 v* tag 且未传 --prev-tag → Fail-Closed exit 4
  const noTag = await runNode(TOOL, ['check-release', 'v2.0.0', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(noTag.code, 4, noTag.stderr);
  assert.equal(noTag.json.error.code, 'PREV_TAG_MISSING');

  // 打基线 tag v2.0.0
  f.git('tag', 'v2.0.0');

  // 追加 2 个功能提交 + 1 个 release 提交
  f.write('core/a.mjs', 'export const a = 2;\n');
  f.commit('fix(render): resolve timeout (#352)');
  f.write('core/b.mjs', 'export const b = 1;\n');
  f.commit('feat(audio): add real-sfx (#358)');

  // 负向 2：显式 --prev-tag 不存在 → exit 4
  const badPrev = await runNode(TOOL, ['check-release', 'v2.0.0', '--prev-tag', 'v9.9.9', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(badPrev.code, 4, badPrev.stderr);
  assert.equal(badPrev.json.error.code, 'GIT_ERROR');

  // 负向 3：缺少目标版本段落 → exit 4
  const noSec = await runNode(TOOL, ['check-release', 'v2.1.0', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(noSec.code, 4, noSec.stderr);
  assert.equal(noSec.json.error.code, 'CHANGELOG_SECTION_MISSING');

  // 负向 4：发版段落漏掉 #352（模拟 v2.2.1 搭车漏记缺陷）→ exit 4
  f.write('CHANGELOG.md', makeV210Changelog(['新增真实音效（PR #358）。']));
  f.commit('release: v2.1.0 (#360)');
  const rMiss = await runNode(TOOL, ['check-release', 'v2.1.0', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(rMiss.code, 4, rMiss.stderr);
  assert.equal(rMiss.json.error.code, 'CHANGELOG_PR_COVERAGE_MISSING');
  assert.deepEqual(rMiss.json.error.message.includes('#352'), true);
  assert.equal(rMiss.json.error.message.includes('#360'), false, 'release 提交自身应被豁免');

  // 正向 1：全覆盖（同时兼容 PR #NNN 与 (#NNN) 写法）→ exit 0
  f.write('CHANGELOG.md', makeV210Changelog([
    '根治渲染超时（PR #352）。',
    '新增真实音效 (#358)。',
  ]));
  f.commit('release: v2.1.0 (#361)');
  const rOk = await runNode(TOOL, ['check-release', 'v2.1.0', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(rOk.code, 0, rOk.stderr);
  assert.equal(rOk.json.prevTag, 'v2.0.0');
  assert.deepEqual(rOk.json.requiredPrs, ['352', '358']);
  assert.deepEqual(rOk.json.missing, []);

  // 正向 2：HEAD 已打本次目标 tag v2.1.0（幂等重试场景）仍自动回退定位上一个 tag v2.0.0 → exit 0
  f.git('tag', 'v2.1.0');
  const rRetry = await runNode(TOOL, ['check-release', 'v2.1.0', '--repo', f.dir, '--file', path.join(f.dir, 'CHANGELOG.md'), '--json']);
  assert.equal(rRetry.code, 0, rRetry.stderr);
  assert.equal(rRetry.json.prevTag, 'v2.0.0');
  assert.deepEqual(rRetry.json.requiredPrs, ['352', '358']);
});

test('工作流接线与 AGENTS.md 红线：ci.yml 接 check-pr，release.yml 接 check-release', () => {
  const ci = fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /node tests\/ci\/changelog\.mjs check-pr --base "\$PR_BASE_SHA" --head "\$PR_HEAD_SHA" --branch "\$PR_HEAD_REF"/);
  const rel = fs.readFileSync(path.join(REPO, '.github/workflows/release.yml'), 'utf8');
  assert.match(rel, /node tests\/ci\/changelog\.mjs check-release "v\$version" --file CHANGELOG\.md/);
  assert.match(rel, /node tests\/ci\/changelog\.mjs check-release "v\$VERSION" --file CHANGELOG\.md/);
  const agents = fs.readFileSync(path.join(REPO, 'AGENTS.md'), 'utf8');
  assert.match(agents, /changelog\.d\/<名字>\.<分类>\.md/);
  assert.match(agents, /\(#NNN\)/);
});
