import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, findPython, materializeGitFiles, planChecks } from '../../tools/pre-push-check.mjs';
import { makeRepo } from './helpers.mjs';
import { policy, runScopedChecks as runChecks, tempGit } from './pre-push-fixture.mjs';

// 两个进程都会核对临时目录残留，快照组只观察自己的临时根。
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-snapshot-'));
process.env.TMPDIR = process.env.TMP = process.env.TEMP = scratch;
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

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
