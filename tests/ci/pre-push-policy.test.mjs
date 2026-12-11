// .orca/track-policy.json 与 tools/pre-push-check.mjs 的离线单测（不联网、不跑渲染）：
// 1) 仓库里的轨道策略合法、bot-tools.json 不存在，轨道 1 预算、Track 3 白名单与红线是派单卡定的值；
// 2) 负向：在临时目录注入 .orca/bot-tools.json 或非法策略，validateTrackPolicy() 逐条 Fail-Closed 报错；
// 3) 待检文件：暂存区与待推送提交的去重并集，按 \0 分隔；对待推送提交的合规扫描不碰真正的暂存区；缺 eslint 不静默放行；
// 4) 硬包的闸门本身：CI 分流单测 skipped > 0 不放过，超预算的子进程连同孙进程一起被终止，总耗时超预算退出 4；
// 5) 主命令端到端：node tools/pre-push-check.mjs --json 退出 0，信封合法，各步都 pass。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_AFFECTED_BUDGET_MS, DEFAULT_BUDGET_MS, LIGHT_NODE_DOMAINS, REPO, WARN_MS, ciPassed, collectFiles, collectPushBlobs, command, coreRenderSplitJob, coreSplitSymlinks, findPython, materializeGitFiles, partitionBlobs, planChecks, preparePushRangeShared, pushBase, pushRangeGitdir, resolveAffectedDomains, runChecks, runWithDeadline, testCounts, validateTrackPolicy } from '../../tools/pre-push-check.mjs';
import { alive, makeRepo, runNode, waitFor } from './helpers.mjs';

const policy = JSON.parse(fs.readFileSync(path.join(REPO, '.orca/track-policy.json'), 'utf8'));
// 在临时目录里放一份被改坏的策略，返回校验结果
const broken = (mutate, extra = {}) => {
  const copy = structuredClone(policy);
  if (mutate) mutate(copy);
  const { root, cleanup } = makeRepo({ '.orca/track-policy.json': JSON.stringify(copy), ...extra });
  try { return validateTrackPolicy(root); } finally { cleanup(); }
};
// 临时仓库里的 git：提交身份与签名固定，不受本机 git 配置影响
const tempGit = root => (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
// 进程已经不在（或只剩僵尸）：被强杀的孙进程由 init 收尸，收尸前后都不该再占着 pid 干活
const gone = pid => {
  if (!alive(pid)) return true;
  const r = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return r.status === 0 && /^\s*Z/.test(r.stdout);
};

test('仓库里的轨道策略合法：0 条错误、bot-tools.json 不存在、轨道预算与白名单是派单卡定的值', () => {
  const r = validateTrackPolicy(REPO);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
  assert.equal(fs.existsSync(path.join(REPO, '.orca/bot-tools.json')), false);
  assert.deepEqual(policy.track1, { max_files: 5, max_loc: 250, max_imports: 3 });
  assert.deepEqual(policy.track3_whitelist, ['unknown-root-cause', 'gpu-perf-proto', 'novel-shader', '2-round-breaker', 'high-ticket-creative']);
  assert.equal(policy.pre_push_cmd, 'npm run check:pre-push');
  assert.equal(policy.blind_judge_envelope.max_evidences, 4);
  assert.deepEqual(policy.blind_judge_envelope.allowed_kinds, ['command-exit', 'test-count', 'diff-stat', 'log-excerpt']);
  assert.equal(new Set(policy.blind_judge_envelope.allowed_kinds).size, 4);
  const redline = new RegExp(policy.redline_regex);
  for (const f of ['beiming/kernel/guard.mjs', 'beiming/api/x.mjs', 'beiming/jobs/x.mjs', 'beiming/sources/core/x.mjs', '.github/workflows/ci.yml', 'tests/ci/shards.mjs', 'tests/ci/ci-plan.test.mjs', 'tests/ci/ci-filter.mjs']) assert.ok(redline.test(f), `${f} 应命中红线`);
  for (const f of ['docs/README.md', 'tools/pre-push-check.mjs']) assert.equal(redline.test(f), false, `${f} 不应命中红线`);
});

test('注入 .orca/bot-tools.json：Fail-Closed 报出这个文件名', () => {
  const r = broken(null, { '.orca/bot-tools.json': '{}' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some(e => e.includes('.orca/bot-tools.json')), r.errors.join('；'));
});

test('非法策略逐条报错：缺文件、坏 JSON、错类型、坏正则、超预算、证据信封不是互不重复的四项', () => {
  const empty = makeRepo({});
  try { assert.deepEqual(validateTrackPolicy(empty.root).errors, ['缺少 .orca/track-policy.json']); } finally { empty.cleanup(); }
  const badJson = makeRepo({ '.orca/track-policy.json': '{' });
  try { assert.ok(validateTrackPolicy(badJson.root).errors.some(e => e.includes('不是合法 JSON'))); } finally { badJson.cleanup(); }
  const cases = [
    [d => { delete d.track1; }, 'track1 须为对象'],
    [d => { d.track1.max_files = 0; }, 'track1.max_files'],
    [d => { d.track1.max_files = 6; }, 'track1.max_files'],
    [d => { d.track1.max_loc = 251; }, 'track1.max_loc'],
    [d => { d.track1.max_imports = 4; }, 'track1.max_imports'],
    [d => { d.redline_regex = 'beiming/(kernel|api)'; }, 'redline_regex 被弱化'],
    [d => { d.redline_regex = `^(?!core/kernel/)(?:${d.redline_regex})`; }, 'core/kernel/time.mjs'],
    [d => { d.track3_whitelist = []; }, 'track3_whitelist'],
    [d => { d.redline_regex = 'beiming/(kernel'; }, 'redline_regex 不是合法正则'],
    [d => { d.semantic_triggers[0].pattern = '('; }, 'semantic_triggers[0].pattern 不是合法正则'],
    [d => { d.track_budgets.track1.multi_candidate_fan_out = 2; }, 'multi_candidate_fan_out'],
    [d => { d.track_budgets.track2.max_depth = 2; }, 'max_depth'],
    [d => { d.track_budgets.track3.time_cap_hours = 72; }, 'time_cap_hours'],
    [d => { d.pre_push_cmd = 'npm test'; }, 'pre_push_cmd'],
    [d => { d.blind_judge_envelope.allowed_kinds = ['command-exit']; }, 'allowed_kinds'],
    // 四项长度够、也都合法，但同一个证据交了四遍（或四遍里有重复）：不算四项硬证据
    [d => { d.blind_judge_envelope.allowed_kinds = ['command-exit', 'command-exit', 'command-exit', 'command-exit']; }, 'allowed_kinds'],
    [d => { d.blind_judge_envelope.allowed_kinds = ['command-exit', 'test-count', 'diff-stat', 'command-exit']; }, 'allowed_kinds'],
  ];
  for (const [mutate, needle] of cases) {
    const r = broken(mutate);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some(e => e.includes(needle)), `应报出「${needle}」，实际：${r.errors.join('；')}`);
  }
});

test('CI 分流单测：退出码 0 但 skipped 或 fail 大于 0、或一条都没跑，都不算通过；多组输出累加计数不互相覆盖', () => {
  const counts = testCounts('ℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ skipped 1\n');
  assert.deepEqual(counts, { pass: 2, fail: 0, skipped: 1 });
  assert.equal(ciPassed(counts), false, 'skipped 1 不能过门');
  assert.equal(ciPassed({ pass: 2, fail: 1, skipped: 0 }), false);
  assert.equal(ciPassed({ pass: 0, fail: 0, skipped: 0 }), false);
  assert.deepEqual(testCounts('ℹ pass 1\nℹ fail 0\nℹ skipped 0\n'), { pass: 1, fail: 0, skipped: 0 });
  assert.equal(ciPassed({ pass: 3, fail: 0, skipped: 0 }), true);
  // 多组汇总（run-tests 跑多域或并发+串行两阶段）：前一组 fail/skipped 不得被后一组 0 覆盖
  const multi = testCounts('ℹ pass 3\nℹ fail 1\nℹ skipped 1\nℹ pass 5\nℹ fail 0\nℹ skipped 0\n');
  assert.deepEqual(multi, { pass: 8, fail: 1, skipped: 1 });
  assert.equal(ciPassed(multi), false);
});

test('待检文件按 \\0 分隔：中文与空格文件名不被拆开或转义；没有上游也没有 origin/main 时只看暂存区', () => {
  const { root, cleanup } = makeRepo({ 'a b.mjs': 'a\n', '中文 文件.mjs': 'b\n', '子目录/空 格 test.mjs': 'c\n', '说明.md': 'd\n' }, { git: true });
  try {
    const f = collectFiles(root);
    assert.equal(f.error, null);
    assert.equal(f.base, null);
    assert.deepEqual(f.pushed, []);
    assert.deepEqual([...f.staged].sort(), ['a b.mjs', '子目录/空 格 test.mjs', '中文 文件.mjs', '说明.md'].sort());
    assert.deepEqual(f.files, f.staged);
  } finally { cleanup(); }
});

test('待检文件 = 暂存区 ∪ 待推送提交（基点没有上游时取 origin/main，只算新增、修改、改名，不算删除）', () => {
  const { root, cleanup } = makeRepo({ 'a.mjs': 'a\n', 'gone.mjs': 'x\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(root, 'a.mjs'), 'a2\n');
    git('mv', 'gone.mjs', 'renamed.mjs');
    git('add', '--', 'a.mjs');
    git('commit', '-q', '-m', 'c2');
    fs.writeFileSync(path.join(root, 'c.mjs'), 'c\n');
    git('add', '--', 'c.mjs');
    const f = collectFiles(root);
    assert.equal(f.error, null);
    assert.equal(f.base.ref, 'refs/remotes/origin/main');
    assert.deepEqual(f.pushed, ['a.mjs', 'renamed.mjs']);
    assert.deepEqual(f.staged, ['c.mjs']);
    assert.deepEqual(f.files, ['c.mjs', 'a.mjs', 'renamed.mjs']);
    // 同一个文件既在待推送提交里、又改了暂存：并集里只出现一次
    fs.writeFileSync(path.join(root, 'a.mjs'), 'a3\n');
    git('add', '--', 'a.mjs');
    assert.deepEqual(collectFiles(root).staged, ['a.mjs', 'c.mjs']);
    assert.deepEqual(collectFiles(root).files, ['a.mjs', 'c.mjs', 'renamed.mjs']);
  } finally { cleanup(); }
});

test('pushBase 支持 GITHUB_BASE_REF：无 @{u} 时优先采用合规的 origin/<GITHUB_BASE_REF>，非法分支名安全拒绝并退回 origin/main', () => {
  const { root, cleanup } = makeRepo({ 'base.mjs': 'v1\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1-main');
    const mainSha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', mainSha);

    fs.writeFileSync(path.join(root, 'exp-only.mjs'), 'exp\n');
    git('add', '--', 'exp-only.mjs');
    git('commit', '-q', '-m', 'c2-exp-base');
    const expSha = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/exp/arch-refactor', expSha);

    fs.writeFileSync(path.join(root, 'pr-change.mjs'), 'pr\n');
    git('add', '--', 'pr-change.mjs');
    git('commit', '-q', '-m', 'c3-pr');
    // 模拟 GitHub Actions PR detached HEAD（无 @{u}）
    git('checkout', '-q', '--detach', 'HEAD');

    const expEnv = { ...process.env, GITHUB_BASE_REF: 'exp/arch-refactor' };
    assert.deepEqual(pushBase(root, expEnv), { ref: 'refs/remotes/origin/exp/arch-refactor', sha: expSha });
    const f = collectFiles(root, expEnv);
    assert.equal(f.error, null);
    assert.deepEqual(f.base, { ref: 'refs/remotes/origin/exp/arch-refactor', sha: expSha });
    assert.deepEqual(f.pushed, ['pr-change.mjs']);

    // 非法 GITHUB_BASE_REF 安全拒绝并退回 refs/remotes/origin/main
    for (const bad of ['../main', '-flag', 'a b', 'x//y', 'a.lock', '/exp/arch-refactor', 'exp/arch-refactor/', 'exp/\nmain', 'exp/\rmain', 'exp/\tmain', 'a.lock/b', 'a/.hidden', 'a.', '', 'exp/arch-refactor~1', 'exp/arch-refactor^{commit}']) {
      assert.deepEqual(
        pushBase(root, { ...process.env, GITHUB_BASE_REF: bad }),
        { ref: 'refs/remotes/origin/main', sha: mainSha },
        `非法 GITHUB_BASE_REF (${JSON.stringify(bad)}) 必须安全拒绝并退回 refs/remotes/origin/main`,
      );
    }

    // 合法但远端不存在的 GITHUB_BASE_REF 同样退回 refs/remotes/origin/main
    assert.deepEqual(
      pushBase(root, { ...process.env, GITHUB_BASE_REF: 'nonexistent/branch' }),
      { ref: 'refs/remotes/origin/main', sha: mainSha },
    );

    // 存在上游跟踪分支 @{u} 时优先取 @{u}
    const prSha = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'feat-tracked');
    git('config', 'remote.origin.url', 'https://example.invalid/repo.git');
    git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    git('update-ref', 'refs/remotes/origin/feat-tracked', prSha);
    git('branch', '-q', '--set-upstream-to=origin/feat-tracked');
    assert.deepEqual(pushBase(root, expEnv), { ref: '@{u}', sha: prSha });
  } finally { cleanup(); }
});

test('对待推送提交的合规扫描：临时 git 目录让 --staged 正好扫到 <基点>...HEAD 的内容，真正的暂存区与工作区不被动', () => {
  const { root, cleanup } = makeRepo({ 'a.mjs': 'a\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(root, 'a.mjs'), 'a2\n');
    fs.writeFileSync(path.join(root, 'b.mjs'), 'b\n');
    git('add', '--', 'a.mjs', 'b.mjs');
    git('commit', '-q', '-m', 'c2');
    fs.writeFileSync(path.join(root, 'c.mjs'), 'c\n');
    git('add', '--', 'c.mjs');
    const f = collectFiles(root);
    const g = pushRangeGitdir(f.base, root);
    try {
      const names = execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { cwd: root, env: g.env }).toString('utf8').split('\0').filter(Boolean);
      assert.deepEqual(names, ['a.mjs', 'b.mjs']);
      assert.equal(execFileSync('git', ['show', ':a.mjs'], { cwd: root, env: g.env }).toString(), 'a2\n', '读到的是将要推送的那一份');
      assert.equal(execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, env: g.env }).toString().trim(), 'true', '合规扫描靠它判断是不是 git 仓库');
    } finally { fs.rmSync(g.dir, { recursive: true, force: true }); }
    assert.deepEqual(collectFiles(root).staged, ['c.mjs'], '真正的暂存区还是 c.mjs');
  } finally { cleanup(); }
});

test('origin/main 与当前分支分叉：pushRangeGitdir 对齐 3-dot merge-base，只含当前分支改动、不含 origin/main 独有或被对端修改/删除的文件', () => {
  const { root, cleanup } = makeRepo({ 'a.mjs': 'a\n', 'shared.mjs': 'v1\n', 'main-del.mjs': 'old\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    const mergeBase = git('rev-parse', 'HEAD');
    // 模拟 origin/main 前进一步：新增 main-only.mjs、修改 shared.mjs、删除 main-del.mjs
    git('checkout', '-q', '-b', 'main-tip');
    fs.writeFileSync(path.join(root, 'main-only.mjs'), 'm\n');
    fs.writeFileSync(path.join(root, 'shared.mjs'), 'v2\n');
    git('rm', '-q', 'main-del.mjs');
    git('add', '--', 'main-only.mjs', 'shared.mjs');
    git('commit', '-q', '-m', 'c-main');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // 回到公共祖先拉出当前分支：只改 a.mjs、新增 feat.mjs
    git('checkout', '-q', '-b', 'feat', mergeBase);
    fs.writeFileSync(path.join(root, 'a.mjs'), 'a2\n');
    fs.writeFileSync(path.join(root, 'feat.mjs'), 'f\n');
    git('add', '--', 'a.mjs', 'feat.mjs');
    git('commit', '-q', '-m', 'c-feat');
    const f = collectFiles(root);
    assert.equal(f.error, null);
    assert.equal(f.base.ref, 'refs/remotes/origin/main');
    assert.deepEqual(f.pushed, ['a.mjs', 'feat.mjs']);
    const g = pushRangeGitdir(f.base, root);
    try {
      assert.equal(fs.readFileSync(path.join(g.dir, 'HEAD'), 'utf8').trim(), mergeBase, '临时 HEAD 应指向 merge-base 而非前进后的 origin/main');
      const names = execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { cwd: root, env: g.env }).toString('utf8').split('\0').filter(Boolean);
      assert.deepEqual(names, ['a.mjs', 'feat.mjs'], '不得把 origin/main 独有改动或反 diff 误算进待推送变更');
    } finally { fs.rmSync(g.dir, { recursive: true, force: true }); }
  } finally { cleanup(); }
});

test('提交之后推送之前：真合规扫描对着待推送提交跑，提交里带本机路径就退出 4（工作区里改干净了也拦）', () => {
  // 样例按 tests/comp/patterns.test.mjs 的写法拼出来，测试文件自己不含本机路径
  const { root, cleanup } = makeRepo({ 'a.mjs': 'a\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(root, 'b.mjs'), `x = "${['/ho', 'me/alice/repo/x.js'].join('')}"\n`);
    git('add', '--', 'b.mjs');
    git('commit', '-q', '-m', 'c2');
    fs.writeFileSync(path.join(root, 'b.mjs'), 'x = 1\n');   // 工作区里已经改掉，但没提交：要推送的仍是带路径的那一份
    const f = collectFiles(root);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, ['b.mjs']);
    const g = pushRangeGitdir(f.base, root);
    try {
      const scan = spawnSync(process.execPath, [path.join(REPO, 'tools/compliance/scan.mjs'), '--staged', '--root', root, '--allowlist', 'none', '--json'], { cwd: root, env: g.env, encoding: 'utf8' });
      assert.equal(scan.status, 4, `stdout：${scan.stdout}\nstderr：${scan.stderr}`);
      const findings = JSON.parse(scan.stdout).result.findings.filter(x => x.blocking);
      assert.deepEqual(findings.map(x => [x.rule, x.file]), [['comp.local-paths', 'b.mjs']]);
    } finally { fs.rmSync(g.dir, { recursive: true, force: true }); }
  } finally { cleanup(); }
});

test('检查分派：双档门禁（changelog / py_compile / env.vars / --with-affected）、缺 eslint 或缺 Python 均 Fail-Closed', () => {
  const base = { ref: '@{u}', sha: '0'.repeat(40) };
  const afterCommit = planChecks({ staged: [], pushed: ['tools/x.mjs'], base, mjs: ['tools/x.mjs'], eslintOk: true });
  assert.ok(afterCommit.some(j => j.label === '合规扫描（待推送提交 1 个文件）' && j.args?.[0] === 'tools/compliance/scan.mjs' && j.args[1] === '--staged' && j.args[2] === '--root' && j.args[3] === REPO && typeof j.prepare === 'function'));
  assert.ok(afterCommit.some(j => j.label === 'ESLint（待检 .mjs 1 个）' && j.args?.[0].endsWith('eslint.js') && j.args.includes('--no-config-lookup') && j.args.includes('tools/x.mjs') && typeof j.prepare === 'function'));
  assert.ok(afterCommit.some(j => j.label === '变更日志检查' && j.args?.[0] === 'tests/ci/changelog.mjs' && typeof j.prepare === 'function'));
  assert.ok(afterCommit.some(j => j.label === '环境变量登记检查（env.vars）' && j.args?.[0] === 'tools/repo-check.mjs' && j.args.includes('env.vars') && typeof j.run === 'function'));
  const both = planChecks({ staged: ['a.mjs'], pushed: ['b.mjs'], base, mjs: ['a.mjs', 'b.mjs'], eslintOk: true });
  assert.deepEqual(both.filter(j => j.label.startsWith('合规扫描')).map(j => j.label), ['合规扫描（暂存区 1 个文件）', '合规扫描（待推送提交 1 个文件）']);
  const noEslint = planChecks({ staged: ['a.mjs'], pushed: [], base: null, mjs: ['a.mjs'], eslintOk: false });
  const lint = noEslint.find(j => j.label.startsWith('ESLint'));
  assert.equal(lint.args, undefined);
  assert.match(lint.fail, /找不到.*eslint/);
  // 待检 .py：缺 Python 时 Fail-Closed；提供 pythonBin 时生成 -m py_compile 与 prepare
  const noPy = planChecks({ staged: ['a.py'], pushed: [], base: null, mjs: [], eslintOk: true, pythonBin: null });
  assert.match(noPy.find(j => j.label.startsWith('Python 语法检查')).fail, /找不到可用 Python/);
  const withPy = planChecks({ staged: ['a.py'], pushed: [], base: null, mjs: [], eslintOk: true, pythonBin: '/fake/python3' });
  const pyJob = withPy.find(j => j.label === 'Python 语法检查（待检 .py 1 个）');
  assert.equal(pyJob.bin, '/fake/python3');
  assert.deepEqual(pyJob.args, ['-m', 'py_compile', 'a.py']);
  assert.equal(typeof pyJob.prepare, 'function');
  // 纯文档变更不触发 env.vars，也不要求 eslint / python
  const nothing = planChecks({ staged: [], pushed: [], base: null, mjs: [], eslintOk: false, pythonBin: null });
  assert.equal(nothing.length, 8, '架构守卫、CI 分流单测、变更日志与 core-render 拆仓边界之外，合规扫描、ESLint、Python 语法与 env.vars 各一行');
  assert.ok(nothing.some(j => j.label === 'core-render 拆仓边界' && typeof j.prepare === 'function'));
  assert.equal(nothing.filter(j => j.skipped).length, 4, '无待检文件时合规扫描、ESLint、Python 语法与 env.vars 均跳过');
  assert.ok(nothing.every(j => !j.fail && !j.args?.[0]?.includes('eslint')), '没有待检 .mjs/.py 时不要求 eslint/python');
  assert.match(planChecks({ staged: [], pushed: [], base: null, mjs: [], eslintOk: true, error: '读不到暂存区：x' }).find(j => j.label === '待检文件').fail, /读不到暂存区/);
  // --with-affected 纯函数计划生成：纯文档 / 不可分流 / 重域跳过，轻量纯 Node 域精确路由并带零跳测门禁
  assert.deepEqual(resolveAffectedDomains([]).domains, []);
  assert.deepEqual(resolveAffectedDomains(['README.md', 'changelog.d/x.added.md']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['tools/pre-push-check.mjs']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['beiming/calib/x.mjs']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['audio/sample.py']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['tests/audio/demo.test.mjs']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['.claude/hooks/demo.mjs']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['.claude/skills/demo/SKILL.md']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['tests/agent-layer/demo.test.mjs']).domains, []);
  assert.deepEqual(resolveAffectedDomains(['tests/routes/a.test.mjs', 'tests/assets/b.test.mjs']).domains, ['assets', 'routes']);
  assert.deepEqual([...LIGHT_NODE_DOMAINS], ['assets', 'governance', 'lab', 'routes']);
  assert.ok(!LIGHT_NODE_DOMAINS.includes('agent-layer') && !LIGHT_NODE_DOMAINS.includes('audio') && !LIGHT_NODE_DOMAINS.includes('render') && !LIGHT_NODE_DOMAINS.includes('beiming'));
  const affDoc = planChecks({ staged: ['README.md'], pushed: [], base: null, mjs: [], eslintOk: true, withAffected: true });
  assert.ok(affDoc.find(j => j.label.startsWith('受影响域快测')).skipped);
  // agent-layer（如 .claude/hooks/...、.claude/skills/...、tests/agent-layer/...）与 audio（tests/audio/...）含可选运行时 skip，--with-affected 必须安全跳过
  for (const optPath of ['.claude/hooks/demo.mjs', '.claude/skills/demo/SKILL.md', 'tests/agent-layer/demo.test.mjs', 'tests/audio/demo.test.mjs']) {
    const affOpt = planChecks({ staged: [optPath], pushed: [], base: null, mjs: [], eslintOk: true, withAffected: true });
    assert.ok(affOpt.find(j => j.label === '受影响域快测（--with-affected）')?.skipped, `${optPath} 在 --with-affected 中应安全跳过而非触发可选运行时 skip 失败`);
  }
  const affRoutes = planChecks({ staged: ['tests/routes/a.test.mjs'], pushed: [], base: null, mjs: ['tests/routes/a.test.mjs'], eslintOk: true, withAffected: true });
  const affJob = affRoutes.find(j => j.label === '受影响域快测（routes）');
  assert.deepEqual(affJob.args, ['tools/run-tests.mjs', '--only', 'routes', '--kind', 'node', '--root', REPO]);
  assert.equal(affJob.gate({ pass: 5, fail: 0, skipped: 0 }, ''), true);
  assert.equal(affJob.gate({ pass: 5, fail: 0, skipped: 1 }, ''), false);
  assert.equal(affJob.gate({ pass: 5, fail: 0, skipped: 0 }, '1 组因环境跳过'), false);
});

test('多提交快照去重优化：与暂存区完全相同 (file, blobSha) 的冗余层不重复扫描，但中间提交违规仍 100% 拦截', () => {
  const s1 = '1'.repeat(40), s2 = '2'.repeat(40), s3 = '3'.repeat(40);
  const pushedBlobs = [
    { file: 'a.mjs', mode: '100644', sha: s1 },
    { file: 'a.mjs', mode: '100644', sha: s2 },
    { file: 'a.mjs', mode: '100644', sha: s1 },
    { file: 'b.mjs', mode: '100644', sha: s3 },
  ];
  // 暂存区恰好包含 (a.mjs, s2) 与 (b.mjs, s3)：待推快照只剩未在暂存区扫过的 (a.mjs, s1) 一层
  const stagedBlobs = [
    { file: 'a.mjs', mode: '100644', sha: s2 },
    { file: 'b.mjs', mode: '100644', sha: s3 },
  ];
  const layers = partitionBlobs(pushedBlobs, stagedBlobs);
  assert.deepEqual(layers, [[{ file: 'a.mjs', mode: '100644', sha: s1 }]]);
  // 全部待推快照均与暂存区重合时，不再起冗余的待推送合规扫描任务
  const allCovered = planChecks({
    staged: ['b.mjs'], stagedBlobs: [{ file: 'b.mjs', mode: '100644', sha: s3 }],
    pushed: ['b.mjs'], pushedBlobs: [{ file: 'b.mjs', mode: '100644', sha: s3 }],
    base: { ref: '@{u}', sha: '0'.repeat(40) }, mjs: ['b.mjs'], eslintOk: true,
  });
  assert.deepEqual(allCovered.filter(j => j.label.startsWith('合规扫描')).map(j => j.label), ['合规扫描（暂存区 1 个文件）']);
});

test('runWithDeadline 支持非 Node 可执行文件（如宿主 Python）并复用同一套超时与错误处理', { timeout: 20000 }, async () => {
  const py = findPython(REPO);
  assert.ok(py && py.bin, '测试宿主机应有可用 Python 解释器');
  const ok = await runWithDeadline([...py.prefixArgs, '-c', 'print("PY_BIN_OK")'], Date.now() + 10000, { bin: py.bin });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /PY_BIN_OK/);
  const miss = await runWithDeadline(['-c', 'pass'], Date.now() + 5000, { bin: path.join(os.tmpdir(), 'nonexistent-bin-bm-pre-push') });
  assert.equal(miss.code, null);
  assert.match(miss.out, /启动失败/);
});

test('子进程到预算还没结束：连同孙进程一起终止，按失败（code = null）返回', { timeout: 20000 }, async () => {
  // 子进程再起一个孙进程（同属一个进程组），把孙进程的 pid 打到 stdout 后常驻；超时强杀后孙进程必须已经不在了
  const script = "const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log('GRANDCHILD=' + g.pid); setInterval(() => {}, 1000);";
  const r = await runWithDeadline(['-e', script], Date.now() + 1500);
  assert.equal(r.code, null);
  assert.match(r.out, /已终止/);
  const pid = Number(/GRANDCHILD=(\d+)/.exec(r.out)?.[1]);
  assert.ok(pid > 0, `应拿到孙进程 pid，实际输出：${r.out}`);
  assert.equal(await waitFor(() => gone(pid), 10000), true, `超时强杀后孙进程 ${pid} 还活着`);
});

test('总耗时超预算：子进程到预算被终止记为失败，整包退出 4、overBudget = true', { timeout: 60000 }, async () => {
  // 预算 1ms：子检查一启动就过线，全部被终止；轨道策略一行照常通过
  const lines = [];
  const r = await command.run({ opts: { 'budget-ms': 1 }, out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} });
  assert.equal(r.exitCode, 4);
  assert.match(r.error.code, /^contract\.pre-push$/);
  assert.equal(r.data.budgetMs, 1);
  assert.equal(r.data.overBudget, true);
  assert.equal(r.data.passed < r.data.total, true);
  assert.equal(r.data.results.find(x => x.label === '架构守卫').code, null);
  assert.ok(r.data.results.some(x => x.code === null && /已终止/.test(x.summary)), JSON.stringify(r.data.results));
  assert.equal(r.data.results.find(x => x.label === '轨道策略').ok, true);
  assert.match(lines.join('\n'), /超预算/);
});

test('有待检 .mjs 却没有 eslint：这一项 Fail-Closed，整包退出 4，不静默放行', { timeout: 60000 }, async () => {
  const lines = [];
  const files = { base: null, staged: ['tools/pre-push-check.mjs'], pushed: [], files: ['tools/pre-push-check.mjs'], error: null };
  const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: Date.now(), deadline: Date.now() + 60000, files, eslintOk: false });
  assert.equal(r.exitCode, 4);
  assert.equal(r.data.passed, r.data.total - 1);
  const lint = r.data.results.find(x => x.label.startsWith('ESLint'));
  assert.equal(lint.ok, false);
  assert.equal(lint.code, 4);
  assert.match(lint.summary, /1 个待检 \.mjs 但找不到 node_modules\/eslint\/bin\/eslint\.js/);
  assert.match(lines.join('\n'), /FAIL {2}ESLint（待检 \.mjs 1 个）.*找不到/);
});

test('runChecks 端到端负向回归：透传 j.prepare().env，待推送提交含本机路径且工作区/暂存区已空时直接返回退出码 4', { timeout: 120000 }, async () => {
  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(root, 'b.mjs'), `export const x = "${['/ho', 'me/alice/repo/x.js'].join('')}";\n`);
    git('add', '--', 'b.mjs');
    git('commit', '-q', '-m', 'c2');
    // 工作区改干净且真实暂存区为空：若 runChecks 丢掉 j.prepare().env，合规扫描就会扫空暂存区而误判通过
    fs.writeFileSync(path.join(root, 'b.mjs'), 'export const x = 1;\n');
    const f = collectFiles(root);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, ['b.mjs']);
    const lines = [];
    const t0 = Date.now();
    const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root });
    assert.equal(r.exitCode, 4, `应拦截待推送提交中的本机路径，实际输出：\n${lines.join('\n')}`);
    const scan = r.data.results.find(x => x.label === '合规扫描（待推送提交 1 个文件）');
    assert.ok(scan, `缺少待推送合规扫描项：${JSON.stringify(r.data.results)}`);
    assert.equal(scan.ok, false);
    assert.equal(scan.code, 4);
    assert.equal(r.data.passed, r.data.total - 1, `应只有待推送合规扫描失败：${JSON.stringify(r.data.results)}`);
    assert.match(lines.join('\n'), /comp\.local-paths/);
  } finally { cleanup(); }
});

test('中间提交引入本机路径后由后续提交删除或还原：base...HEAD 净树 diff 为空仍逐提交拦截', { timeout: 120000 }, async () => {
  // 场景 A：先提交新增含本机路径的文件，再提交删除该文件 → 净树 diff 为空，但历史对象仍待推，必须拦
  const repoDel = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(repoDel.root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(repoDel.root, 'leak.mjs'), `export const x = "${['/ho', 'me/alice/repo/x.js'].join('')}";\n`);
    git('add', '--', 'leak.mjs');
    git('commit', '-q', '-m', 'c2-add-leak');
    git('rm', '-q', 'leak.mjs');
    git('commit', '-q', '-m', 'c3-del-leak');

    const f = collectFiles(repoDel.root);
    assert.equal(f.error, null);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, [], '净树 base...HEAD diff 为空');
    assert.deepEqual(f.pushedBlobs.map(e => e.file), ['leak.mjs'], '逐提交枚举必须捕获已删除的中间提交文件');
    const blobs = collectPushBlobs(f.base, repoDel.root);
    assert.equal(blobs.ok, true);
    assert.equal(partitionBlobs(blobs.entries).length, 1);

    const lines = [];
    const t0 = Date.now();
    const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root: repoDel.root });
    assert.equal(r.exitCode, 4, `中间提交删除后仍应拦截：\n${lines.join('\n')}`);
    assert.match(lines.join('\n'), /comp\.local-paths/);
  } finally { repoDel.cleanup(); }

  // 场景 B：先提交修改已有文件引入本机路径，再提交改回原样 → 同路径双 blob 分层扫描仍必须拦
  const repoRev = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(repoRev.root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(repoRev.root, 'a.mjs'), `export const a = "${['/ho', 'me/alice/repo/x.js'].join('')}";\n`);
    git('add', '--', 'a.mjs');
    git('commit', '-q', '-m', 'c2-leak-in-a');
    fs.writeFileSync(path.join(repoRev.root, 'a.mjs'), 'export const a = 1;\n');
    git('add', '--', 'a.mjs');
    git('commit', '-q', '-m', 'c3-revert-a');

    const f = collectFiles(repoRev.root);
    assert.deepEqual(f.pushed, [], '改回原样后净树 diff 为空');
    assert.equal(partitionBlobs(f.pushedBlobs).length, 2, '同一文件不同 blob 应分到两层快照');

    const lines = [];
    const t0 = Date.now();
    const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root: repoRev.root });
    assert.equal(r.exitCode, 4, `中间提交还原后仍应拦截：\n${lines.join('\n')}`);
    assert.match(lines.join('\n'), /comp\.local-paths/);
  } finally { repoRev.cleanup(); }
});

test('ESLint 物化暂存区与 HEAD 快照：HEAD 或暂存区含 lint 错误但工作区改好未提交仍拦截，且清理临时目录', { timeout: 120000 }, async () => {
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-')));
  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // c2 在 HEAD 提交一个含 no-undef 的 .mjs
    fs.writeFileSync(path.join(root, 'bad.mjs'), 'export const broken = undeclaredSymbol;\n');
    git('add', '--', 'bad.mjs');
    git('commit', '-q', '-m', 'c2-bad-lint');
    // 工作区里改干净但不提交：直接读工作区会被骗过，物化 HEAD 快照必须照拦
    fs.writeFileSync(path.join(root, 'bad.mjs'), 'export const broken = 1;\n');

    const snap = materializeGitFiles(root, [{ file: 'bad.mjs', spec: 'HEAD:bad.mjs' }]);
    try {
      assert.match(fs.readFileSync(path.join(snap.dir, 'bad.mjs'), 'utf8'), /undeclaredSymbol/, '物化的必须是 HEAD 快照而非工作区');
    } finally { snap.cleanup(); }

    const lines1 = [];
    const t1 = Date.now();
    const r1 = await runChecks({ out: t => lines1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root });
    assert.equal(r1.exitCode, 4, `HEAD 含 lint 错误但工作区改好未提交时必须拦截：\n${lines1.join('\n')}`);
    const lint1 = r1.data.results.find(x => x.label.startsWith('ESLint'));
    assert.equal(lint1.ok, false);
    assert.match(lines1.join('\n'), /no-undef/);

    // 把修复暂存但仍不提交：git push 推的仍是 HEAD，双快照检查必须照拦
    git('add', '--', 'bad.mjs');
    const lines2 = [];
    const t2 = Date.now();
    const r2 = await runChecks({ out: t => lines2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root });
    assert.equal(r2.exitCode, 4, `HEAD 含 lint 错误仅暂存修复未提交时仍必须拦截：\n${lines2.join('\n')}`);
    assert.equal(r2.data.results.find(x => x.label.startsWith('ESLint')).ok, false);

    // 提交修复后，再制造「暂存区含 lint 错误但工作区改干净」：物化暂存区快照同样必须拦截
    git('commit', '-q', '-m', 'c3-fix-bad');
    fs.writeFileSync(path.join(root, 'staged-bad.mjs'), 'export const s = stagedMissing;\n');
    git('add', '--', 'staged-bad.mjs');
    fs.writeFileSync(path.join(root, 'staged-bad.mjs'), 'export const s = 1;\n');
    const lines3 = [];
    const t3 = Date.now();
    const r3 = await runChecks({ out: t => lines3.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t3, deadline: t3 + 60000, root });
    assert.equal(r3.exitCode, 4, `暂存区含 lint 错误但工作区改好未重暂存时必须拦截：\n${lines3.join('\n')}`);
    assert.equal(r3.data.results.find(x => x.label.startsWith('ESLint')).ok, false);
    assert.match(lines3.join('\n'), /no-undef/);
  } finally { cleanup(); }
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], `ESLint 临时目录必须在 finally 中清理干净，残留：${afterTmp.join(', ')}`);
});

test('Python 快照语法检查（py_compile）：拦截 HEAD/暂存区语法错、放行正常 .py 且不向工作区写 __pycache__；缺 Python Fail-Closed', { timeout: 120000 }, async () => {
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-')));
  const { root, cleanup } = makeRepo({ '.orca/track-policy.json': JSON.stringify(policy), 'ok.py': 'x = 1\n' }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // 1) HEAD 提交语法错 .py，工作区改干净未提交：物化 HEAD 快照仍拦截
    fs.writeFileSync(path.join(root, 'bad.py'), 'def broken(:\n    pass\n');
    git('add', '--', 'bad.py');
    git('commit', '-q', '-m', 'c2-bad-py');
    fs.writeFileSync(path.join(root, 'bad.py'), 'def fixed():\n    return 1\n');
    const l1 = [], t1 = Date.now();
    const r1 = await runChecks({ out: t => l1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root });
    assert.equal(r1.exitCode, 4, `HEAD 含 .py 语法错但工作区改干净应拦截：\n${l1.join('\n')}`);
    assert.equal(r1.data.results.find(x => x.label.startsWith('Python 语法检查')).ok, false);
    assert.match(l1.join('\n'), /SyntaxError/);
    // 2) 暂存修复后仍未提交：双快照照拦 HEAD 错误
    git('add', '--', 'bad.py');
    const l2 = [], t2 = Date.now();
    const r2 = await runChecks({ out: t => l2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root });
    assert.equal(r2.exitCode, 4, `仅暂存修复未提交仍应拦截 HEAD 语法错：\n${l2.join('\n')}`);
    // 3) 提交修复后正常 .py 放行，且真实工作区无 __pycache__
    git('commit', '-q', '-m', 'c3-fix-py');
    const l3 = [], t3 = Date.now();
    const r3 = await runChecks({ out: t => l3.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t3, deadline: t3 + 60000, root });
    assert.equal(r3.exitCode, undefined, `正常 .py 应放行：\n${l3.join('\n')}`);
    assert.equal(r3.data.results.find(x => x.label === 'Python 语法检查（待检 .py 1 个）').ok, true);
    assert.equal(fs.existsSync(path.join(root, '__pycache__')), false, '真实工作区不得写入 __pycache__');
    // 4) 注入 pythonBin: null 时存在待检 .py → Fail-Closed
    const l4 = [], t4 = Date.now();
    const r4 = await runChecks({ out: t => l4.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t4, deadline: t4 + 60000, root, pythonBin: null });
    assert.equal(r4.exitCode, 4);
    assert.match(r4.data.results.find(x => x.label.startsWith('Python 语法检查')).summary, /找不到可用 Python/);
  } finally { cleanup(); }
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], `py_compile 临时目录必须清理干净，残留：${afterTmp.join(', ')}`);
});

test('findPython 与 normalizePython 返回绝对路径：相对路径 BEIMING_PYTHON / pythonBin 在 cwd 切到快照目录执行 py_compile 时不报 ENOENT', { timeout: 120000 }, async () => {
  const realPy = findPython(REPO);
  assert.ok(realPy && realPy.bin, '测试宿主机应有可用 Python 解释器');
  assert.equal(path.isAbsolute(realPy.bin), true, `findPython 必须返回绝对路径，实际：${realPy.bin}`);

  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'ok.py': 'x = 1\n',
  }, { git: true });
  const prevEnv = {
    BEIMING_PYTHON: process.env.BEIMING_PYTHON,
    BEIMING_PY: process.env.BEIMING_PY,
    PYTHON: process.env.PYTHON,
  };
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    fs.writeFileSync(path.join(root, 'valid.py'), 'def ok():\n    return 42\n');
    git('add', '--', 'valid.py');

    let relPy = null;
    if (process.platform === 'win32') {
      const rel = path.relative(process.cwd(), realPy.bin);
      if (!path.isAbsolute(rel)) relPy = rel.startsWith('.') ? rel : `.\\${rel}`;
    } else {
      const wrapper = path.join(root, '.fake-py');
      const quote = s => `'${s.replace(/'/g, "'\\''")}'`;
      const cmdLine = [realPy.bin, ...realPy.prefixArgs].map(quote).join(' ');
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${cmdLine} "$@"\n`, { mode: 0o755 });
      fs.chmodSync(wrapper, 0o755);
      relPy = './.fake-py';
    }

    if (relPy) {
      assert.equal(path.isAbsolute(relPy), false, `测试前置条件：${relPy} 必须是相对路径`);
      // 1) BEIMING_PYTHON 传相对路径 → findPython 返回绝对路径，runChecks 在 cwd: snap.dir 下真实通过 py_compile（无 ENOENT）
      process.env.BEIMING_PYTHON = relPy;
      delete process.env.BEIMING_PY;
      delete process.env.PYTHON;
      const found = findPython(root);
      assert.ok(found && found.bin, `findPython 应解析相对路径 ${relPy}`);
      assert.equal(path.isAbsolute(found.bin), true, `findPython 须返回绝对路径，实际：${found.bin}`);

      const l1 = [], t1 = Date.now();
      const r1 = await runChecks({ out: t => l1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root });
      assert.equal(r1.exitCode, undefined, `相对路径 BEIMING_PYTHON=${relPy} 在快照目录跑 py_compile 应通过：\n${l1.join('\n')}`);
      assert.equal(r1.data.results.find(x => x.label === 'Python 语法检查（待检 .py 1 个）').ok, true);

      // 2) normalizePython 对调用方传入的含路径分隔符相对字符串 / 对象路径也转为绝对路径并在 cwd: snap.dir 下通过 py_compile
      const plannedStr = planChecks({ staged: ['valid.py'], pushed: [], base: null, mjs: [], py: ['valid.py'], eslintOk: true, pythonBin: relPy, root });
      assert.equal(path.isAbsolute(plannedStr.find(j => j.label === 'Python 语法检查（待检 .py 1 个）').bin), true);
      const plannedObj = planChecks({ staged: ['valid.py'], pushed: [], base: null, mjs: [], py: ['valid.py'], eslintOk: true, pythonBin: { bin: relPy, prefixArgs: [] }, root });
      assert.equal(path.isAbsolute(plannedObj.find(j => j.label === 'Python 语法检查（待检 .py 1 个）').bin), true);

      const l2 = [], t2 = Date.now();
      const r2 = await runChecks({ out: t => l2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root, pythonBin: relPy });
      assert.equal(r2.exitCode, undefined, `相对路径 pythonBin=${relPy} 在快照目录跑 py_compile 应通过：\n${l2.join('\n')}`);
      assert.equal(r2.data.results.find(x => x.label === 'Python 语法检查（待检 .py 1 个）').ok, true);

      // 3) 相对于 process.cwd() 的路径同样解析为绝对路径并在 cwd: snap.dir 下通过 py_compile
      if (process.platform !== 'win32') {
        const relFromCwd = path.relative(process.cwd(), path.join(root, '.fake-py'));
        assert.equal(path.isAbsolute(relFromCwd), false);
        process.env.BEIMING_PYTHON = relFromCwd;
        const fromCwd = findPython(root);
        assert.ok(fromCwd && path.isAbsolute(fromCwd.bin), `相对于 cwd 的路径 ${relFromCwd} 应解析为绝对路径`);
        const l3 = [], t3 = Date.now();
        const r3 = await runChecks({ out: t => l3.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t3, deadline: t3 + 60000, root });
        assert.equal(r3.exitCode, undefined, `相对于 cwd 的 BEIMING_PYTHON=${relFromCwd} 应通过 py_compile：\n${l3.join('\n')}`);
      }
    } else {
      const plannedRel = planChecks({ staged: ['valid.py'], pushed: [], base: null, mjs: [], py: ['valid.py'], eslintOk: true, pythonBin: './.fake-py', root });
      assert.equal(path.isAbsolute(plannedRel.find(j => j.label === 'Python 语法检查（待检 .py 1 个）').bin), true);
    }
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    cleanup();
  }
});

test('变更日志与环境变量登记检查：changelog 快照忽略未跟踪垃圾且拦截坏片段；env.vars 拦截未登记环境变量', { timeout: 120000 }, async () => {
  const validLog = '# 更新日志\n\n## [Unreleased]\n\n## [1.0.0] - 2026-01-01\n\n### Added\n\n- 初始版本。\n\n[Unreleased]: https://example.com/u\n[1.0.0]: https://example.com/1\n';
  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'CHANGELOG.md': validLog,
    'changelog.d/ok.added.md': '- 合法条目。\n',
  }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // 工作区放一个未跟踪垃圾文件：快照校验不受影响，应通过
    fs.writeFileSync(path.join(root, 'changelog.d/untracked-trash.txt'), 'not a fragment\n');
    const l0 = [], t0 = Date.now();
    const r0 = await runChecks({ out: t => l0.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root });
    assert.equal(r0.exitCode, undefined, `未跟踪垃圾不应误伤变更日志检查：\n${l0.join('\n')}`);
    assert.equal(r0.data.results.find(x => x.label === '变更日志检查').ok, true);
    fs.rmSync(path.join(root, 'changelog.d/untracked-trash.txt'));
    // 暂存非法片段（即使工作区改好未重新暂存）→ 拦截退出 4
    fs.writeFileSync(path.join(root, 'changelog.d/bad.added.md'), '没有破折号前缀\n');
    git('add', '--', 'changelog.d/bad.added.md');
    fs.writeFileSync(path.join(root, 'changelog.d/bad.added.md'), '- 工作区改好了但没暂存。\n');
    const l1 = [], t1 = Date.now();
    const r1 = await runChecks({ out: t => l1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root });
    assert.equal(r1.exitCode, 4, `暂存区非法变更日志片段应拦截：\n${l1.join('\n')}`);
    assert.equal(r1.data.results.find(x => x.label === '变更日志检查').ok, false);

    // 仅在工作区删除 CHANGELOG.md 与 changelog.d/（不暂存删除）：必须按 Git index/HEAD 快照继续校验并拦截退出 4，绝不能跳过
    fs.rmSync(path.join(root, 'CHANGELOG.md'));
    fs.rmSync(path.join(root, 'changelog.d'), { recursive: true, force: true });
    assert.equal(fs.existsSync(path.join(root, 'CHANGELOG.md')), false);
    assert.equal(fs.existsSync(path.join(root, 'changelog.d')), false);
    const plannedDel = planChecks({ staged: ['changelog.d/bad.added.md'], pushed: [], base: null, mjs: [], eslintOk: true, root });
    const logJobDel = plannedDel.find(j => j.label === '变更日志检查');
    assert.equal(logJobDel.skipped, undefined, '工作区未暂存删除 CHANGELOG.md / changelog.d 不得跳过变更日志检查');
    assert.equal(typeof logJobDel.prepare, 'function');
    const l1b = [], t1b = Date.now();
    const r1b = await runChecks({ out: t => l1b.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1b, deadline: t1b + 60000, root });
    assert.equal(r1b.exitCode, 4, `工作区删除 CHANGELOG.md 与 changelog.d/ 后仍须拦截暂存区坏片段：\n${l1b.join('\n')}`);
    assert.equal(r1b.data.results.find(x => x.label === '变更日志检查').ok, false);
  } finally { cleanup(); }

  // 损坏的 .git 目录不得将 git 报错吞成跳过，必须 Fail-Closed
  const badGit = makeRepo({ '.git': 'gitdir: ./nonexistent-bm-pre-push-gitdir\n' });
  try {
    const badJobs = planChecks({ staged: [], pushed: [], base: null, mjs: [], eslintOk: true, root: badGit.root });
    const badLog = badJobs.find(j => j.label === '变更日志检查');
    assert.ok(badLog && badLog.fail && !badLog.skipped, `损坏的 Git 仓库不得跳过变更日志检查：${JSON.stringify(badLog)}`);
  } finally { badGit.cleanup(); }

  // env.vars：临时仓含登记表与未登记 process.env 读取 → 拦截退出 4
  const envRepo = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'tools/repo-check.mjs': '// placeholder\n',
    'tools/env/spec.json': JSON.stringify({ envVars: [], systemVars: [] }),
    'docs/ENVIRONMENT.md': '# 环境\n\n## 环境变量\n\n| 变量 | 说明 |\n|---|---|\n',
    'tools/probe.mjs': 'export const v = process.env.UNREGISTERED_PREPUSH_DEMO;\n',
  }, { git: true });
  try {
    const l2 = [], t2 = Date.now();
    const r2 = await runChecks({ out: t => l2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root: envRepo.root });
    assert.equal(r2.exitCode, 4, `未登记环境变量应被 env.vars 拦截：\n${l2.join('\n')}`);
    const ev = r2.data.results.find(x => x.label === '环境变量登记检查（env.vars）');
    assert.equal(ev.ok, false);
    assert.match(l2.join('\n'), /UNREGISTERED_PREPUSH_DEMO/);
  } finally { envRepo.cleanup(); }
});

const validSpec = JSON.stringify({ envVars: [], systemVars: [] });
const validDoc = '# 环境\n\n## 环境变量\n\n| 变量 | 说明 |\n|---|---|\n';

function makeEnvSnapshotRepo() {
  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'tools/repo-check.mjs': '// placeholder\n',
    'tools/env/spec.json': validSpec,
    'docs/ENVIRONMENT.md': validDoc,
    'tools/ok.mjs': 'export const ok = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    return { root, cleanup, git };
  } catch (err) {
    cleanup();
    throw err;
  }
}

test('env.vars 快照隔离：工作区修复仍检查 index，暂存区修复仍检查 HEAD', { timeout: 120000 }, async () => {
  const { root, cleanup, git } = makeEnvSnapshotRepo();
  try {
    // 1) 暂存区含未登记环境变量读取，工作区删除该读取（不暂存）：必须检查 index 快照并拦截退出 4
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = process.env.BEIMING_UNREGISTERED_SNAPSHOT_X;\n');
    git('add', '--', 'tools/probe.mjs');
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = 1;\n');
    const l1 = [], t1 = Date.now();
    const r1 = await runChecks({ out: t => l1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root });
    assert.equal(r1.exitCode, 4, `暂存区含未登记变量但工作区删掉后仍应拦截：\n${l1.join('\n')}`);
    const ev1 = r1.data.results.find(x => x.label === '环境变量登记检查（env.vars）');
    assert.equal(ev1.ok, false);
    assert.equal(ev1.code, 4);
    assert.match(l1.join('\n'), /BEIMING_UNREGISTERED_SNAPSHOT_X/);
    assert.match(ev1.summary, /index/);

    // 2) HEAD 提交未登记环境变量读取，仅在暂存区修复而不提交：必须额外检查 HEAD 快照并拦截退出 4
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = process.env.BEIMING_UNREGISTERED_SNAPSHOT_X;\n');
    git('add', '--', 'tools/probe.mjs');
    git('commit', '-q', '-m', 'c2-head-unregistered-env');
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = 1;\n');
    git('add', '--', 'tools/probe.mjs');
    const l2 = [], t2 = Date.now();
    const r2 = await runChecks({ out: t => l2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root });
    assert.equal(r2.exitCode, 4, `HEAD 含未登记变量仅在暂存区修复未提交时仍应拦截 HEAD 快照：\n${l2.join('\n')}`);
    const ev2 = r2.data.results.find(x => x.label === '环境变量登记检查（env.vars）');
    assert.equal(ev2.ok, false);
    assert.equal(ev2.code, 4);
    assert.match(l2.join('\n'), /BEIMING_UNREGISTERED_SNAPSHOT_X/);
    assert.match(ev2.summary, /HEAD/);
  } finally { cleanup(); }
});

test('env.vars 快照隔离：仅暂存登记仍拦截 HEAD，提交修复后放行', { timeout: 120000 }, async () => {
  const { root, cleanup, git } = makeEnvSnapshotRepo();
  try {
    // 2b) HEAD 含未登记环境变量读取，仅在暂存区修改 spec.json + docs/ENVIRONMENT.md 登记而不提交：仍须拦截 HEAD 快照
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = process.env.BEIMING_UNREGISTERED_SNAPSHOT_X;\n');
    git('add', '--', 'tools/probe.mjs');
    git('commit', '-q', '-m', 'c2-head-unregistered-env');
    fs.writeFileSync(path.join(root, 'tools/env/spec.json'), JSON.stringify({ envVars: [{ name: 'BEIMING_UNREGISTERED_SNAPSHOT_X', readBy: ['tools/probe.mjs'] }], systemVars: [] }));
    fs.writeFileSync(path.join(root, 'docs/ENVIRONMENT.md'), `${validDoc}| \`BEIMING_UNREGISTERED_SNAPSHOT_X\` | demo |\n`);
    git('add', '--', 'tools/env/spec.json', 'docs/ENVIRONMENT.md');
    const l2b = [], t2b = Date.now();
    const r2b = await runChecks({ out: t => l2b.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2b, deadline: t2b + 60000, root });
    assert.equal(r2b.exitCode, 4, `HEAD 含未登记变量仅在暂存区登记 spec/doc 未提交时仍应拦截 HEAD 快照：\n${l2b.join('\n')}`);
    assert.match(r2b.data.results.find(x => x.label === '环境变量登记检查（env.vars）').summary, /HEAD/);

    // 3) 提交修复后放行
    fs.writeFileSync(path.join(root, 'tools/probe.mjs'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(root, 'tools/env/spec.json'), validSpec);
    fs.writeFileSync(path.join(root, 'docs/ENVIRONMENT.md'), validDoc);
    git('add', '--', 'tools/probe.mjs', 'tools/env/spec.json', 'docs/ENVIRONMENT.md');
    git('commit', '-q', '-m', 'c3-fix-env');
    const l3 = [], t3 = Date.now();
    const r3 = await runChecks({ out: t => l3.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t3, deadline: t3 + 60000, root });
    assert.equal(r3.exitCode, undefined, `提交修复后应放行：\n${l3.join('\n')}`);
    assert.equal(r3.data.results.find(x => x.label === '环境变量登记检查（env.vars）').ok, true);
  } finally { cleanup(); }
});

test('env.vars 快照隔离：暂存区登记表损坏、登记表缺失或文档缺失均 Fail-Closed', { timeout: 120000 }, async () => {
  const { root, cleanup, git } = makeEnvSnapshotRepo();
  try {
    // 4) 快照中 spec.json 损坏（工作区改好但未暂存）或被删除 → 均 Fail-Closed（exit 4）
    fs.writeFileSync(path.join(root, 'tools/env/spec.json'), '{broken');
    git('add', '--', 'tools/env/spec.json');
    fs.writeFileSync(path.join(root, 'tools/env/spec.json'), validSpec);
    const l4 = [], t4 = Date.now();
    const r4 = await runChecks({ out: t => l4.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t4, deadline: t4 + 60000, root });
    assert.equal(r4.exitCode, 4, `暂存区 spec.json 损坏时应 Fail-Closed：\n${l4.join('\n')}`);
    assert.match(r4.data.results.find(x => x.label === '环境变量登记检查（env.vars）').summary, /不是合法 JSON/);

    git('rm', '-qf', 'tools/env/spec.json');
    fs.mkdirSync(path.join(root, 'tools/env'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tools/env/spec.json'), validSpec);
    const l5 = [], t5 = Date.now();
    const r5 = await runChecks({ out: t => l5.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t5, deadline: t5 + 60000, root });
    assert.equal(r5.exitCode, 4, `暂存区缺少 spec.json 时应 Fail-Closed：\n${l5.join('\n')}`);
    assert.match(r5.data.results.find(x => x.label === '环境变量登记检查（env.vars）').summary, /缺少 tools\/env\/spec\.json/);

    // 恢复 spec.json，改为暂存删除 docs/ENVIRONMENT.md（工作区保留该文件）→ 同样 Fail-Closed
    git('add', '--', 'tools/env/spec.json');
    git('rm', '-qf', 'docs/ENVIRONMENT.md');
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs/ENVIRONMENT.md'), validDoc);
    const l6 = [], t6 = Date.now();
    const r6 = await runChecks({ out: t => l6.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t6, deadline: t6 + 60000, root });
    assert.equal(r6.exitCode, 4, `暂存区缺少 docs/ENVIRONMENT.md 时应 Fail-Closed：\n${l6.join('\n')}`);
    assert.match(r6.data.results.find(x => x.label === '环境变量登记检查（env.vars）').summary, /缺少 docs\/ENVIRONMENT\.md/);
  } finally { cleanup(); }
});

test('env.vars 非 Git 目录回退至 repo-check 子进程', { timeout: 120000 }, () => {
  // 5) 非 Git 目录回退至原 [REPO_CHECK, '--only', 'env.vars', '--root', root]
  const nonGit = makeRepo({
    'tools/repo-check.mjs': '// placeholder\n',
    'tools/env/spec.json': validSpec,
    'docs/ENVIRONMENT.md': validDoc,
  });
  try {
    const jobs = planChecks({ staged: ['tools/a.mjs'], pushed: [], base: null, mjs: ['tools/a.mjs'], eslintOk: true, root: nonGit.root });
    const evJob = jobs.find(j => j.label === '环境变量登记检查（env.vars）');
    assert.deepEqual(evJob.args, ['tools/repo-check.mjs', '--only', 'env.vars', '--root', nonGit.root]);
    assert.equal(evJob.run, undefined);
  } finally { nonGit.cleanup(); }
});

test('纯删除提交 --with-affected 回归：deleted 路径命中受影响轻量域与 env.vars，ESLint 与 py_compile 正常跳过不报错', { timeout: 120000 }, async () => {
  const { root, cleanup } = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'routes/a-webgl/template/world.js': 'export const world = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // 暂存删除与提交删除均须进入 deleted
    git('rm', '-q', 'routes/a-webgl/template/world.js');
    const fStaged = collectFiles(root);
    assert.equal(fStaged.error, null);
    assert.deepEqual(fStaged.staged, []);
    assert.deepEqual(fStaged.pushed, []);
    assert.deepEqual(fStaged.deleted, ['routes/a-webgl/template/world.js']);

    git('commit', '-q', '-m', 'c2-delete-world');
    const f = collectFiles(root);
    assert.equal(f.error, null);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, []);
    assert.deepEqual(f.files, []);
    assert.deepEqual(f.deleted, ['routes/a-webgl/template/world.js']);

    const jobs = planChecks({
      staged: f.staged,
      pushed: f.pushed,
      deleted: f.deleted,
      base: f.base,
      mjs: [],
      py: [],
      eslintOk: true,
      withAffected: true,
      root: REPO,
    });
    const affJob = jobs.find(j => j.label.startsWith('受影响域快测'));
    assert.equal(affJob.skipped, undefined, '纯删除提交不应被「没有待检文件」跳过');
    assert.equal(affJob.label, '受影响域快测（assets, governance, routes）');
    assert.deepEqual(affJob.args, ['tools/run-tests.mjs', '--only', 'assets,governance,routes', '--kind', 'node', '--root', REPO]);
    const envJob = jobs.find(j => j.label === '环境变量登记检查（env.vars）');
    assert.equal(envJob.skipped, undefined, '删除代码路径应触发 env.vars');
    assert.equal(typeof envJob.run, 'function');
    assert.ok(jobs.find(j => j.label.startsWith('ESLint')).skipped, 'ESLint 应跳过已删除文件');
    assert.ok(jobs.find(j => j.label.startsWith('Python 语法检查')).skipped, 'py_compile 应跳过已删除文件');
    assert.ok(jobs.find(j => j.label.startsWith('合规扫描')).skipped, '纯删除提交无新增/修改 blob 时合规扫描跳过');
  } finally { cleanup(); }

  // 端到端 runChecks：纯删除提交下真跑受影响域 routes 且 ESLint / py_compile 安全跳过
  const e2eRepo = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'tests/routes/keep.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('keep', () => assert.equal(2 + 2, 4));\n",
    'tests/routes/obsolete.test.mjs': "import test from 'node:test';\ntest('old', () => {});\n",
  }, { git: true });
  try {
    const git = tempGit(e2eRepo.root);
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('rm', '-q', 'tests/routes/obsolete.test.mjs');
    git('commit', '-q', '-m', 'c2-del-obsolete');
    const f = collectFiles(e2eRepo.root);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, []);
    assert.deepEqual(f.deleted, ['tests/routes/obsolete.test.mjs']);
    const lines = [], t0 = Date.now();
    const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root: e2eRepo.root, withAffected: true });
    assert.equal(r.exitCode, undefined, `纯删除提交端到端受影响域快测应通过：\n${lines.join('\n')}`);
    assert.equal(r.data.files.deleted, 1);
    const aff = r.data.results.find(x => x.label === '受影响域快测（routes）');
    assert.ok(aff && aff.ok, `应运行 routes 受影响域：${JSON.stringify(r.data.results)}`);
    assert.match(aff.summary, /^pass 1 \/ fail 0 \/ skipped 0$/);
    assert.equal(r.data.results.find(x => x.label.startsWith('ESLint')).ok, true);
    assert.equal(r.data.results.find(x => x.label.startsWith('Python 语法检查')).ok, true);
  } finally { e2eRepo.cleanup(); }
});

test('--with-affected 端到端：命中纯 Node 轻量测试域时真跑 run-tests --only <domains> --kind node，且 skipped > 0 时 Fail-Closed 拦截', { timeout: 120000 }, async () => {
  const { root, cleanup } = makeRepo({ '.orca/track-policy.json': JSON.stringify(policy) }, { git: true });
  try {
    const git = tempGit(root);
    git('commit', '-q', '-m', 'c1');
    fs.mkdirSync(path.join(root, 'tests/routes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests/routes/smoke.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n");
    git('add', '--', 'tests/routes/smoke.test.mjs');
    const l1 = [], t1 = Date.now();
    const r1 = await runChecks({ out: t => l1.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t1, deadline: t1 + 60000, root, withAffected: true });
    assert.equal(r1.exitCode, undefined, `受影响域 routes 应通过：\n${l1.join('\n')}`);
    assert.equal(r1.data.withAffected, true);
    const aff1 = r1.data.results.find(x => x.label === '受影响域快测（routes）');
    assert.ok(aff1, `缺少受影响域快测项：${JSON.stringify(r1.data.results)}`);
    assert.equal(aff1.ok, true);
    assert.match(aff1.summary, /^pass 1 \/ fail 0 \/ skipped 0$/);
    // 改成 test.skip：即使 run-tests 退出 0，ciPassed 零跳测守卫必须 Fail-Closed 拦截（exitCode 4）
    fs.writeFileSync(path.join(root, 'tests/routes/smoke.test.mjs'), "import test from 'node:test';\ntest('ok', () => {});\ntest('sk', { skip: 'sim' }, () => {});\n");
    git('add', '--', 'tests/routes/smoke.test.mjs');
    const l2 = [], t2 = Date.now();
    const r2 = await runChecks({ out: t => l2.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: t2, deadline: t2 + 60000, root, withAffected: true });
    assert.equal(r2.exitCode, 4, `skipped > 0 必须被零跳测守卫拦截：\n${l2.join('\n')}`);
    const aff2 = r2.data.results.find(x => x.label === '受影响域快测（routes）');
    assert.equal(aff2.ok, false);
    assert.match(aff2.summary, /skipped 1/);
  } finally { cleanup(); }
});

test('core-render 拆仓边界快照隔离：纳入 planChecks，Git 仓库只检 index / HEAD 快照（工作区脏改不误污染、未提交修复不误放行）并清理临时目录', { timeout: 120000 }, async () => {
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-')));
  const cargo = '[package]\nname = "beiming-core-path"\nversion = "0.1.0"\n[features]\ndefault = []\n';
  const cargoPath = 'beiming/sources/core/path/Cargo.toml', libPath = 'beiming/sources/core/path/src/lib.rs';
  const { root, cleanup } = makeRepo({ '.orca/track-policy.json': JSON.stringify(policy), [cargoPath]: cargo, [libPath]: 'pub fn ok() {}\n' }, { git: true });
  const run = async () => {
    const out = [], t0 = Date.now();
    const res = await runChecks({ out: t => out.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root });
    return { res, split: res.data.results.find(x => x.label === 'core-render 拆仓边界'), log: out.join('\n') };
  };
  try {
    const git = tempGit(root), badRs = 'pub fn bad() { Some(1).unwrap(); }\n', okRs = 'pub fn ok() {}\n';
    git('commit', '-q', '-m', 'c1');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.equal(typeof planChecks({ staged: [], pushed: [], base: { ref: 'refs/remotes/origin/main', sha: git('rev-parse', 'HEAD') }, mjs: [], eslintOk: true, root }).find(j => j.label === 'core-render 拆仓边界')?.prepare, 'function');
    // 1) 工作区脏改 + 未跟踪脏文件：Git 快照仍干净，不得误判失败
    fs.writeFileSync(path.join(root, libPath), badRs);
    fs.writeFileSync(path.join(root, 'beiming/sources/core/path/src/untracked.rs'), 'fn dirty() { x.unwrap(); }\n');
    const r1 = await run();
    assert.equal(r1.res.exitCode, undefined, `工作区未暂存脏改不得污染 Git 快照校验：\n${r1.log}`);
    assert.equal(r1.split.ok, true);
    fs.rmSync(path.join(root, 'beiming/sources/core/path/src/untracked.rs'));
    // 2) 暂存坏代码后工作区改干净（未重暂存）：必须校验 index 快照并拦截退出 4
    git('add', '--', libPath);
    fs.writeFileSync(path.join(root, libPath), okRs);
    const r2 = await run();
    assert.equal(r2.res.exitCode, 4, `暂存区含 .unwrap() 但工作区改好仍应拦截：\n${r2.log}`);
    assert.equal(r2.split.ok, false);
    // 3) HEAD 提交坏代码，仅暂存修复不提交：必须校验 HEAD 快照并拦截退出 4
    fs.writeFileSync(path.join(root, libPath), badRs); git('add', '--', libPath); git('commit', '-q', '-m', 'c2-bad');
    fs.writeFileSync(path.join(root, libPath), okRs); git('add', '--', libPath);
    const r3 = await run();
    assert.equal(r3.res.exitCode, 4, `HEAD 含 .unwrap() 仅暂存修复未提交仍应拦截：\n${r3.log}`);
    assert.equal(r3.split.ok, false);
  } finally { cleanup(); }
  const nonGit = makeRepo({ [cargoPath]: cargo, [libPath]: 'pub fn ok() {}\n' });
  try {
    const j = planChecks({ staged: [], pushed: [], base: null, mjs: [], eslintOk: true, root: nonGit.root }).find(x => x.label === 'core-render 拆仓边界');
    assert.equal(j.prepare, undefined);
    assert.deepEqual(j.args.slice(-2), ['--root', nonGit.root]);
  } finally { nonGit.cleanup(); }
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-lint-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], `core-render 快照临时目录须清理干净，残留：${afterTmp.join(', ')}`);
});

test('多层待推送并发合规扫描：共享只读基准索引与有界并发截获隐藏在第 3 层的本机路径违规、短停无残留目录且默认预算未放宽', { timeout: 120000 }, async () => {
  assert.equal(DEFAULT_BUDGET_MS, 15000, '默认快档预算不得放宽');
  assert.equal(DEFAULT_AFFECTED_BUDGET_MS, 60000, '--with-affected 默认预算不得放宽');
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-')));

  // 1) 5 层待推送历史：违规本机路径隐藏在第 3 层（layers[2]），后续提交覆盖并在 HEAD 删除该文件
  const leakLine = `export const leak = "${['/ho', 'me/alice/repo/x.js'].join('')}";\n`;
  const repoFail = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(repoFail.root);
    git('commit', '-q', '-m', 'c1-base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const writeCommit = (body, msg) => {
      fs.writeFileSync(path.join(repoFail.root, 'target.mjs'), body);
      git('add', '--', 'target.mjs');
      git('commit', '-q', '-m', msg);
    };
    // git log 按新到旧输出：c6 → layer 0，c5 → layer 1，c4（违规）→ layer 2（第 3 层），c3 → layer 3，c2 → layer 4
    writeCommit('export const v = 1;\n', 'c2-clean-1');
    writeCommit('export const v = 2;\n', 'c3-clean-2');
    writeCommit(leakLine, 'c4-leak-layer3');
    writeCommit('export const v = 4;\n', 'c5-clean-4');
    writeCommit('export const v = 5;\n', 'c6-clean-5');
    git('rm', '-q', 'target.mjs');
    git('commit', '-q', '-m', 'c7-delete-target');

    const f = collectFiles(repoFail.root);
    assert.equal(f.error, null);
    assert.deepEqual(f.staged, []);
    assert.deepEqual(f.pushed, [], 'HEAD 删除后净树 diff 应为空');
    const layers = partitionBlobs(f.pushedBlobs);
    assert.equal(layers.length, 5, `应切出 5 个快照层，实际 ${layers.length}`);

    // 验证 planChecks 对多层待推送合规扫描挂上共享基准与有界并发 4
    const jobs = planChecks({
      staged: f.staged, pushed: f.pushed, deleted: f.deleted,
      stagedBlobs: f.stagedBlobs, pushedBlobs: f.pushedBlobs,
      base: f.base, mjs: [], py: [], eslintOk: true, root: repoFail.root,
    });
    const compJob = jobs.find(j => j.label.startsWith('合规扫描（待推送提交'));
    assert.ok(compJob, '应生成待推送提交合规扫描任务');
    assert.equal(typeof compJob.prepareShared, 'function', '多层待推送合规扫描应挂上 prepareShared');
    assert.equal(compJob.parallelPrepares, 4, '多层待推送合规扫描应使用有界并发 4');

    // 直接验证 preparePushRangeShared + pushRangeGitdir(..., shared) 复刻第 3 层违规内容并清理基准目录
    const shared = preparePushRangeShared(f.base, repoFail.root);
    let baseDir = null;
    try {
      baseDir = path.dirname(shared.baseIndexPath);
      assert.ok(fs.existsSync(shared.baseIndexPath), '共享基准 index 文件应存在');
      const g = pushRangeGitdir(f.base, repoFail.root, layers[2], shared);
      try {
        const names = execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR'], { cwd: repoFail.root, env: g.env }).toString('utf8').split('\0').filter(Boolean);
        assert.deepEqual(names, ['target.mjs']);
        assert.equal(execFileSync('git', ['show', ':target.mjs'], { cwd: repoFail.root, env: g.env }).toString(), leakLine, '第 3 层快照应精确还原早先提交中的违规内容');
      } finally { fs.rmSync(g.dir, { recursive: true, force: true }); }
    } finally { shared.cleanup(); }
    assert.equal(fs.existsSync(baseDir), false, 'shared.cleanup() 应删除基准临时目录');

    // 端到端 runChecks：并发合规扫描必须 100% 截获隐藏在第 3 层的本机路径违规（exitCode 4）
    const lines = [];
    const t0 = Date.now();
    const r = await runChecks({ out: t => lines.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0, deadline: t0 + 60000, root: repoFail.root });
    assert.equal(r.exitCode, 4, `并发合规扫描必须截获隐藏在第 3 层的本机路径违规：\n${lines.join('\n')}`);
    const scan = r.data.results.find(x => x.label.startsWith('合规扫描（待推送提交'));
    assert.ok(scan, `缺少待推送合规扫描项：${JSON.stringify(r.data.results)}`);
    assert.equal(scan.ok, false);
    assert.equal(scan.code, 4);
    assert.match(lines.join('\n'), /comp\.local-paths/);
  } finally { repoFail.cleanup(); }

  // 2) 全清洁多层历史（4 层）：并发扫描全部通过并返回 exitCode === undefined
  const repoOk = makeRepo({
    '.orca/track-policy.json': JSON.stringify(policy),
    'a.mjs': 'export const a = 1;\n',
  }, { git: true });
  try {
    const git = tempGit(repoOk.root);
    git('commit', '-q', '-m', 'c1-base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(path.join(repoOk.root, 'clean.mjs'), `export const step = ${i};\n`);
      git('add', '--', 'clean.mjs');
      git('commit', '-q', '-m', `c-clean-${i}`);
    }
    const fOk = collectFiles(repoOk.root);
    assert.equal(partitionBlobs(fOk.pushedBlobs).length, 4);
    const lOk = [], tOk = Date.now();
    const rOk = await runChecks({ out: t => lOk.push(t), warn: () => {}, onCleanup: () => () => {} }, { budgetMs: 60000, t0: tOk, deadline: tOk + 60000, root: repoOk.root });
    assert.equal(rOk.exitCode, undefined, `全清洁 4 层历史并发合规扫描应全部通过：\n${lOk.join('\n')}`);
    const scanOk = rOk.data.results.find(x => x.label.startsWith('合规扫描（待推送提交'));
    assert.equal(scanOk.ok, true);
    assert.equal(scanOk.code, 0);
  } finally { repoOk.cleanup(); }

  // 3) runWithDeadline 收到 AbortSignal 早停：立即终止子进程与孙进程树
  const ac = new AbortController();
  const script = "const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] }); console.log('GRANDCHILD=' + g.pid); setInterval(() => {}, 1000);";
  const abortTimer = setTimeout(() => ac.abort(), 1500);
  const aborted = await runWithDeadline(['-e', script], Date.now() + 20000, { signal: ac.signal });
  clearTimeout(abortTimer);
  assert.equal(aborted.code, null);
  assert.match(aborted.out, /已取消/);
  const gpid = Number(/GRANDCHILD=(\d+)/.exec(aborted.out)?.[1]);
  assert.ok(gpid > 0, `应拿到孙进程 pid，实际输出：${aborted.out}`);
  assert.equal(await waitFor(() => gone(gpid), 10000), true, `早停中止后孙进程 ${gpid} 不得残留`);

  // 4) 核实 os.tmpdir() 无任何新增残留 bm-pre-push-* 临时目录（含 bm-pre-push-base-* 与 bm-pre-push-*）
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('bm-pre-push-') && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], `并发合规扫描与早停清理后不得残留 bm-pre-push-* 临时目录，残留：${afterTmp.join(', ')}`);
});

test('主命令端到端：默认快档与 --with-affected 双档信封、预算自动提升与 --help 均合规', { timeout: 240000 }, async () => {
  // 跑的是真仓库（架构守卫、轨道策略、合规扫描都要读它）；预算放宽到不因 CI 机器慢而误杀，默认预算与快轨线是常量，另行断言
  assert.equal(DEFAULT_BUDGET_MS, 15000);
  assert.equal(DEFAULT_AFFECTED_BUDGET_MS, 60000);
  assert.equal(WARN_MS, 3000);
  const script = path.join(REPO, 'tools/pre-push-check.mjs');
  const r = await runNode(script, ['--json', '--budget-ms', '120000'], { timeoutMs: 230000 });
  assert.equal(r.code, 0, `stdout：${r.stdout.slice(-2000)}\nstderr：${r.stderr.slice(-2000)}`);
  assert.equal(r.json.schemaVersion, 1);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.exitCode, 0);
  assert.equal(r.json.command, 'pre-push-check');
  assert.equal(r.json.error, null);
  const d = r.json.data;
  assert.equal(d.budgetMs, 120000);
  assert.equal(d.warnMs, 3000);
  assert.equal(d.slowWarning, d.ms > 3000);
  assert.equal(d.overBudget, false);
  assert.equal(d.withAffected, false);
  assert.equal(d.passed, d.total);
  assert.equal(d.results.length, d.total);
  const labels = d.results.map(x => x.label);
  for (const name of ['架构守卫', 'CI 分流单测', '变更日志检查', 'core-render 拆仓边界', '轨道策略']) assert.ok(labels.includes(name), `缺「${name}」：${labels.join('、')}`);
  assert.ok(labels.some(l => l.startsWith('合规扫描')), labels.join('、'));
  assert.ok(labels.some(l => l.startsWith('ESLint')), labels.join('、'));
  assert.ok(labels.some(l => l.startsWith('Python 语法检查')), labels.join('、'));
  assert.ok(labels.some(l => l.startsWith('环境变量登记检查')), labels.join('、'));
  for (const x of d.results) { assert.equal(x.ok, true, `${x.label}：${x.summary}`); assert.equal(x.code, 0); assert.ok(Number.isInteger(x.ms) && x.ms >= 0, `${x.label} 的耗时`); }
  assert.match(d.results.find(x => x.label === '架构守卫').summary, /发现 0 个问题/);
  assert.match(d.results.find(x => x.label === 'CI 分流单测').summary, /^pass [1-9]\d* \/ fail 0 \/ skipped 0$/);
  // --with-affected 默认自动将预算提升到 DEFAULT_AFFECTED_BUDGET_MS（60000），显式传 --budget-ms 时以用户指定为准
  const aff = await runNode(script, ['--with-affected', '--json'], { timeoutMs: 230000 });
  assert.equal(aff.code, 0, `stdout：${aff.stdout.slice(-2000)}\nstderr：${aff.stderr.slice(-2000)}`);
  assert.equal(aff.json.data.withAffected, true);
  assert.equal(aff.json.data.budgetMs, DEFAULT_AFFECTED_BUDGET_MS);
  assert.ok(aff.json.data.results.some(x => x.label.startsWith('受影响域快测')));
  const affCustom = await command.run({ opts: { 'with-affected': true, 'budget-ms': 1 }, out: () => {}, warn: () => {}, onCleanup: () => () => {} });
  assert.equal(affCustom.data.budgetMs, 1, '显式传 --budget-ms 时不得被 DEFAULT_AFFECTED_BUDGET_MS 覆盖');
  // 用法：--help 列出 --budget-ms、--with-affected 与默认值；--budget-ms 不是整数退出 2
  const help = await runNode(script, ['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--budget-ms <毫秒>/);
  assert.match(help.stdout, /--with-affected/);
  assert.match(help.stdout, /默认 15000/);
  assert.match(help.stdout, /60000/);
  assert.match(help.stdout, /3000/);
  const bad = await runNode(script, ['--budget-ms', 'abc', '--json']);
  assert.equal(bad.code, 2);
  assert.equal(bad.json.error.code, 'usage.bad-value');
});

// ───────────────────────── core-render 拆仓门禁：符号链接（tree mode 120000）Fail-Closed ─────────────────────────

test('coreRenderSplitJob：crate 下 mode 120000 的 Git 符号链接被拒收，普通文件照常放行（暂存区与 HEAD 树都查）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-symlink-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(git('init', '-q').status, 0);
  const crate = path.join(root, 'beiming', 'sources', 'core', 'path');
  fs.mkdirSync(path.join(crate, 'src'), { recursive: true });
  fs.writeFileSync(path.join(crate, 'Cargo.toml'), '[package]\nname = "beiming-core-path"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nwgpu = "30"\n\n[features]\ndefault = []\n');
  fs.writeFileSync(path.join(crate, 'src', 'lib.rs'), 'fn main() {}\n');
  assert.equal(git('add', '-A').status, 0);

  // 负向：只有普通文件时不得误报
  const clean = coreSplitSymlinks(root);
  assert.deepEqual([clean.ok, clean.links, clean.error], [true, [], null]);
  assert.equal(coreRenderSplitJob(root).fail, undefined, '没有符号链接时不得 Fail-Closed');

  // 正向：加入一个指向 crate 外的符号链接并入库（快照物化会把它写成普通文件，词法放行会漏掉逃逸）
  fs.symlinkSync('../../../../outside', path.join(crate, 'src', 'escape'));
  assert.equal(git('add', '-A').status, 0);
  const staged = git('ls-files', '-s', '--', 'beiming/sources/core/path');
  assert.match(staged.stdout, /^120000 \S+ 0\tbeiming\/sources\/core\/path\/src\/escape$/m, '夹具应是 mode 120000 的符号链接');
  assert.deepEqual(coreSplitSymlinks(root).links, ['beiming/sources/core/path/src/escape']);
  assert.match(coreRenderSplitJob(root).fail ?? '', /符号链接/, '暂存区里的符号链接必须 Fail-Closed 拒收');

  // HEAD 树同样查：提交后从暂存区删掉链接，base 快照（HEAD:file）仍会物化它
  const commit = git('commit', '-qm', 'init');
  assert.equal(commit.status, 0, commit.stderr);
  assert.equal(git('rm', '-q', '--cached', 'beiming/sources/core/path/src/escape').status, 0);
  fs.rmSync(path.join(crate, 'src', 'escape'));
  assert.deepEqual(coreSplitSymlinks(root).links, ['beiming/sources/core/path/src/escape'], 'HEAD 树里的符号链接同样要检出');
  assert.match(coreRenderSplitJob(root).fail ?? '', /符号链接/);
});

test('coreSplitSymlinks：crate 目录未被跟踪时返回空清单；git 读不到时 Fail-Closed 报错', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-symlink-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['-C', root, 'init', '-q'], { encoding: 'utf8', windowsHide: true }).status, 0);
  const empty = coreSplitSymlinks(root);
  assert.deepEqual([empty.ok, empty.links, empty.error], [true, [], null], '未跟踪 crate 时没有符号链接，也不该报错');
  // 不是 git 仓库：ls-files 失败 → Fail-Closed，不静默放行
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-symlink-plain-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const bad = coreSplitSymlinks(plain);
  assert.equal(bad.ok, false, '读不到 git 清单时必须 Fail-Closed');
  assert.match(bad.error ?? '', /读不到暂存区/);
});

test('coreSplitSymlinks：hasHead 仅在 status===1 且无信号/错误时按无 HEAD 放行，非 0 非 1 退出码、信号中断或进程错误一律 Fail-Closed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-pre-push-head-fail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(git('init', '-q').status, 0);
  const crate = path.join(root, 'beiming', 'sources', 'core', 'path', 'src');
  fs.mkdirSync(crate, { recursive: true });
  fs.writeFileSync(path.join(crate, 'lib.rs'), 'pub fn ok() {}\n');
  assert.equal(git('add', '--', 'beiming/sources/core/path/src/lib.rs').status, 0);

  // 1) 无 HEAD（未提交的全新仓库，真实 git rev-parse 退出码 1、无信号无错误）：正常放行
  const revCheck = git('rev-parse', '--verify', '--quiet', 'HEAD');
  assert.equal(revCheck.status, 1);
  assert.equal(revCheck.signal, null);
  assert.equal(revCheck.error, undefined);
  const unborn = coreSplitSymlinks(root);
  assert.deepEqual([unborn.ok, unborn.links, unborn.error], [true, [], null], 'status===1 且无信号/错误时应按无 HEAD 放行');

  const withHeadStub = (headResult) => (cmd, args, opts) => (
    args[0] === 'rev-parse' ? headResult : spawnSync(cmd, args, opts)
  );

  // 2) 非 0 非 1 退出码（真实子进程退出 128 与退出 2）：必须 Fail-Closed，绝不静默跳过 HEAD 符号链接扫描
  const exit128 = spawnSync(process.execPath, ['-e', 'process.stderr.write("fatal: corrupted head\\n"); process.exit(128)'], { windowsHide: true });
  assert.equal(exit128.status, 128);
  assert.equal(exit128.signal, null);
  assert.equal(exit128.error, undefined);
  const r128 = coreSplitSymlinks(root, undefined, { spawnGit: withHeadStub(exit128) });
  assert.equal(r128.ok, false, 'hasHead 退出码 128 必须 Fail-Closed');
  assert.match(r128.error ?? '', /退出码 128/);
  assert.match(r128.error ?? '', /fatal: corrupted head/);

  const r2 = coreSplitSymlinks(root, undefined, { spawnGit: withHeadStub({ status: 2, signal: null, error: undefined, stderr: Buffer.alloc(0) }) });
  assert.equal(r2.ok, false, 'hasHead 退出码 2 必须 Fail-Closed');
  assert.match(r2.error ?? '', /退出码 2/);

  // 3) 信号中断（POSIX 下真实子进程被 SIGTERM 终止；以及 status===1 但带信号）：一律 Fail-Closed
  const sigRes = process.platform === 'win32'
    ? { status: null, signal: 'SIGTERM', error: undefined, stderr: Buffer.alloc(0) }
    : spawnSync(process.execPath, ['-e', 'process.kill(process.pid, "SIGTERM")'], { windowsHide: true });
  assert.equal(sigRes.signal, 'SIGTERM');
  const rSig = coreSplitSymlinks(root, undefined, { spawnGit: withHeadStub(sigRes) });
  assert.equal(rSig.ok, false, 'hasHead 被信号中断时必须 Fail-Closed');
  assert.match(rSig.error ?? '', /SIGTERM/);

  const rStatus1WithSig = coreSplitSymlinks(root, undefined, { spawnGit: withHeadStub({ status: 1, signal: 'SIGTERM', error: undefined, stderr: Buffer.alloc(0) }) });
  assert.equal(rStatus1WithSig.ok, false, '即使 status===1 但携带 signal 也必须 Fail-Closed');
  assert.match(rStatus1WithSig.error ?? '', /SIGTERM/);

  // 4) 进程错误（即使 status===1）：必须 Fail-Closed
  const rErr = coreSplitSymlinks(root, undefined, { spawnGit: withHeadStub({ status: 1, signal: null, error: new Error('spawnSync git ETIMEDOUT'), stderr: Buffer.alloc(0) }) });
  assert.equal(rErr.ok, false, 'hasHead 出现进程错误时必须 Fail-Closed');
  assert.match(rErr.error ?? '', /ETIMEDOUT/);
});

test('preparePushRangeShared 清除外部继承 GIT_* 环境变量，并发 worker 清理异常通过 ctx.warn 留痕', async t => {
  const repo = makeRepo({ '.orca/track-policy.json': JSON.stringify(policy), 'a.mjs': 'export const a = 1;\n' }, { git: true });
  t.after(() => repo.cleanup());
  const git = tempGit(repo.root);
  git('commit', '-q', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  fs.writeFileSync(path.join(repo.root, 'a.mjs'), 'export const a = 2;\n');
  git('add', '--', 'a.mjs');
  git('commit', '-q', '-m', 'next');
  const f = collectFiles(repo.root);

  const prevGitDir = process.env.GIT_DIR;
  const prevGitIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_DIR = path.join(repo.root, 'nonexistent-git-dir');
  process.env.GIT_INDEX_FILE = path.join(repo.root, 'nonexistent-index');
  t.after(() => {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
    if (prevGitIndex === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = prevGitIndex;
  });

  const single = pushRangeGitdir(f.base, repo.root);
  try {
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo.root, env: single.env, encoding: 'utf8' }).trim(), 'a.mjs');
  } finally {
    fs.rmSync(single.dir, { recursive: true, force: true });
  }
  const shared = preparePushRangeShared(f.base, repo.root);
  try {
    assert.ok(fs.existsSync(shared.baseIndexPath), '外部 GIT_* 污染存在时仍应正常构建共享基准 index');
  } finally {
    shared.cleanup();
  }

  const warnings = [];
  const t0 = Date.now();
  const res = await runChecks(
    { out: () => {}, warn: (code, msg) => warnings.push({ code, msg }), onCleanup: () => () => {} },
    {
      budgetMs: 15000,
      t0,
      deadline: t0 + 15000,
      root: repo.root,
      files: f,
      jobs: [{
        label: '并发清理留痕',
        args: ['-e', 'process.exit(0)'],
        parallelPrepares: 2,
        prepares: [
          () => ({ cleanup: () => { throw new Error('boom-cleanup-layer-0'); } }),
          () => ({ cleanup: () => {} }),
        ],
      }],
    },
  );
  assert.equal(res.exitCode, undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'pre-push.cleanup');
  assert.match(warnings[0].msg, /boom-cleanup-layer-0/);
});
