// 北冥仓库 · 改动文件静态检查门禁的 Fail-Closed 回归（tools/repo-check/lint-changed.mjs）。
// 锁住：坏配置 / 检查器异常退出绝不静默返 0（exit 1）、坏 --base 与不存在的显式文件退出 2、
// 未知参数退出 2、--help 退出 0、空 catch {} 强阻断（exit 1）、缺 node_modules 退出 3。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { relativeReportPath } from './report-path.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check', 'lint-changed.mjs');
// 避免裸配置文件名触发 CI 静态依赖扫描误挂仓库根配置。
const ESLINT_CFG = ['eslint', 'config.js'].join('.');

function runCli(args, { cwd = ROOT, env = process.env } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

function runGitIn(root, args) {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key];
  }
  const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env });
  assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

// 临时仓库根：可选软链仓库的 node_modules（让 eslint 可解析），可选初始化 git。
function makeRoot(t, { withNodeModules = true, git = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-changed-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true }) + '\n');
  if (withNodeModules) {
    fs.symlinkSync(
      path.join(ROOT, 'node_modules'),
      path.join(root, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  }
  if (git) {
    runGitIn(root, ['init', '-q']);
    runGitIn(root, ['config', 'user.email', 'fixture@example.invalid']);
    runGitIn(root, ['config', 'user.name', 'fixture']);
    runGitIn(root, ['add', 'package.json']);
    runGitIn(root, ['commit', '-q', '-m', 'fixture']);
  }
  return root;
}

const MINIMAL_ESLINT_CONFIG = [
  'export default [',
  "  { rules: { 'no-empty': ['error', { allowEmptyCatch: false }] } },",
  '];',
  '',
].join('\n');

test('--help 退出 0 并打印用法，未知参数稳定退出 2', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法：node tools\/repo-check\/lint-changed\.mjs/);
  assert.match(help.stdout, /JS \(\.js\/\.mjs\/\.cjs\)/);
  assert.doesNotMatch(help.stdout, /JS\/TS/);

  const unknown = runCli(['--unknown-flag']);
  assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
  assert.match(unknown.stderr, /usage\.unknown-option/);
  assert.match(unknown.stderr, /--unknown-flag/);
});

test('显式给定的不存在文件报错退出 2（不静默过滤）', () => {
  const missing = runCli(['tools/repo-check/definitely-not-here.mjs']);
  assert.equal(missing.status, 2, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /显式给定的文件不存在/);
});

test('坏 --base Fail-Closed 退出 2（绝不因工作区 diff 成功而静默跳过）', t => {
  const root = makeRoot(t, { git: true });
  fs.writeFileSync(path.join(root, 'ok.mjs'), 'export const ok = 1;\n');
  const bad = runCli(['--root', root, '--base', 'no-such-ref-xyz', '--only', 'eslint']);
  assert.equal(bad.status, 2, bad.stdout + bad.stderr);
  assert.match(bad.stderr, /--base 无效|git diff/);
});

test('ESLint 配置损坏 / 异常退出 Fail-Closed 退出 1 并透传 stderr', t => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, ESLINT_CFG), "throw new Error('故意写坏的配置');\n");
  fs.writeFileSync(path.join(root, 'clean.mjs'), 'export const ok = 1;\n');

  const run = runCli(['--root', root, '--only', 'eslint', 'clean.mjs']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /eslint/);
  assert.match(run.stderr, /故意写坏的配置/);
});

test('注入空 catch {} 强阻断退出 1', t => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  fs.writeFileSync(path.join(root, 'bad.mjs'), 'export function go() {\n  try { doIt(); } catch {}\n}\n');

  const run = runCli(['--root', root, '--only', 'eslint', 'bad.mjs']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /no-empty/);

  fs.writeFileSync(path.join(root, 'good.mjs'), 'export function go() {\n  try { doIt(); } catch (error) { throw error; }\n}\n');
  const clean = runCli(['--root', root, '--only', 'eslint', 'good.mjs']);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
});

test('缺 node_modules / eslint 退出 3（绝不静默返回 0）', t => {
  const root = makeRoot(t, { withNodeModules: false });
  fs.writeFileSync(path.join(root, 'a.mjs'), 'export const a = 1;\n');

  const run = runCli(['--root', root, '--only', 'eslint', 'a.mjs']);
  assert.equal(run.status, 3, run.stdout + run.stderr);
  assert.match(run.stderr, /缺少 node_modules 或 eslint/);
});

test('干净文件通过并返回 0（回归：正常路径不被 Fail-Closed 误伤）', t => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  fs.writeFileSync(path.join(root, 'clean.mjs'), 'export const ok = 1;\n');

  const run = runCli(['--root', root, '--only', 'eslint', '--json', 'clean.mjs']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.jsFiles, ['clean.mjs']);
});

const RARA_DIRTY_MJS = 'export function go() {\n  try { doIt(); } catch {}\n}\n';
const RARA_DIRTY_PY = 'import os\ntry:\n    os.getcwd()\nexcept Exception:\n    pass\n';

test('D21：显式路径下的 packages/raea/ 文件（.mjs/.py）一律忽略，含故意违规也退出 0', t => {
  // 故意不软链 node_modules，也不提供 ruff：若忽略失效会因检查器缺失退出 3 或报违规，证明根本没进入检查。
  const root = makeRoot(t, { withNodeModules: false });
  fs.mkdirSync(path.join(root, 'packages', 'raea'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/raea/bad.mjs'), RARA_DIRTY_MJS);
  fs.writeFileSync(path.join(root, 'packages/raea/bad.py'), RARA_DIRTY_PY);

  const run = runCli(['--root', root, '--json', 'packages/raea/bad.mjs', 'packages/raea/bad.py']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.jsFiles, []);
  assert.deepEqual(report.pyFiles, []);
  assert.equal(report.eslint, null);
  assert.equal(report.ruff, null);
});

test('D21：git diff 改动集合中的 packages/raea/ 文件被忽略（.mjs 与 .py 均不进入检查）', t => {
  const root = makeRoot(t, { withNodeModules: false, git: true });
  fs.mkdirSync(path.join(root, 'packages', 'raea'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/raea/bad.mjs'), RARA_DIRTY_MJS);
  fs.writeFileSync(path.join(root, 'packages/raea/bad.py'), RARA_DIRTY_PY);
  runGitIn(root, ['add', 'packages/raea']);
  runGitIn(root, ['commit', '-q', '-m', 'raea dirty']);

  const run = runCli(['--root', root, '--base', 'HEAD~1', '--json']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.jsFiles, []);
  assert.deepEqual(report.pyFiles, []);
  assert.equal(report.eslint, null);
  assert.equal(report.ruff, null);
});

test('D21：忽略规则不误伤——packages/raea/ 之外的 .mjs 空 catch 仍强阻断退出 1', t => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  fs.mkdirSync(path.join(root, 'packages', 'raea'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/raea/bad.mjs'), RARA_DIRTY_MJS);
  fs.writeFileSync(path.join(root, 'bad.mjs'), RARA_DIRTY_MJS);

  const run = runCli(['--root', root, '--only', 'eslint', '--json', 'bad.mjs', 'packages/raea/bad.mjs']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.jsFiles, ['bad.mjs']);
  assert.deepEqual(report.eslint.errors.map((e) => [e.file, e.rule]), [['bad.mjs', 'no-empty']]);
});

test('P1-5 双向对抗：--staged 只检查暂存区索引快照，彻底隔离工作区未暂存改动', t => {
  const root = makeRoot(t, { git: true });
  fs.writeFileSync(path.join(root, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  runGitIn(root, ['add', ESLINT_CFG]);
  runGitIn(root, ['commit', '-q', '-m', 'add config']);

  const target = path.join(root, 'staged.mjs');
  const cleanCode = 'export function go(doIt) {\n  try { doIt(); } catch (err) { throw err; }\n}\n';
  const dirtyCode = 'export function go(doIt) {\n  try { doIt(); } catch {}\n}\n';

  // ① 索引干净 + 工作区写脏代码（try{}catch{}）跑 --staged -> 必须 exit 0 放行
  fs.writeFileSync(target, cleanCode);
  runGitIn(root, ['add', 'staged.mjs']);
  fs.writeFileSync(target, dirtyCode);
  const cleanIndexRun = runCli(['--root', root, '--staged', '--only', 'eslint']);
  assert.equal(cleanIndexRun.status, 0, cleanIndexRun.stdout + cleanIndexRun.stderr);

  // ② 索引脏（try{}catch{}）+ 工作区已修复未 git add 跑 --staged -> 必须 exit 1 拦截
  fs.writeFileSync(target, dirtyCode);
  runGitIn(root, ['add', 'staged.mjs']);
  fs.writeFileSync(target, cleanCode);
  const dirtyIndexRun = runCli(['--root', root, '--staged', '--only', 'eslint', '--json']);
  assert.equal(dirtyIndexRun.status, 1, dirtyIndexRun.stdout + dirtyIndexRun.stderr);
  const report = JSON.parse(dirtyIndexRun.stdout);
  assert.equal(report.ok, false);
  assert.ok(report.eslint.errors.some((e) => e.file === 'staged.mjs' && e.rule === 'no-empty'), JSON.stringify(report));
});

test('P2-1 回归：外置脏 GIT_DIR / GIT_WORK_TREE 不得干扰 --root <正常仓>', t => {
  const root = makeRoot(t, { git: true });
  fs.writeFileSync(path.join(root, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  runGitIn(root, ['add', ESLINT_CFG]);
  runGitIn(root, ['commit', '-q', '-m', 'add config']);

  fs.writeFileSync(path.join(root, 'clean.mjs'), 'export const ok = 1;\n');
  runGitIn(root, ['add', 'clean.mjs']);
  const dirtyEnv = {
    ...process.env,
    GIT_DIR: path.join(os.tmpdir(), 'beiming-nonexistent-git-dir'),
    GIT_WORK_TREE: path.join(os.tmpdir(), 'beiming-nonexistent-work-tree'),
    GIT_INDEX_FILE: path.join(os.tmpdir(), 'beiming-nonexistent-index'),
  };
  const run = runCli(['--root', root, '--staged', '--only', 'eslint', '--json'], { env: dirtyEnv });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.deepEqual(report.jsFiles, ['clean.mjs']);
});

test('EXP-PR10-P2-4：--root 经软链时阻断文件仍回报仓库根相对路径（cwd 与目标两侧对称 realpath）', t => {
  const real = makeRoot(t);
  fs.writeFileSync(path.join(real, ESLINT_CFG), MINIMAL_ESLINT_CONFIG);
  fs.writeFileSync(path.join(real, 'bad.mjs'), 'export function go() {\n  try { doIt(); } catch {}\n}\n');
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-changed-link-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const link = path.join(holder, 'repo');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');

  const run = runCli(['--root', link, '--only', 'eslint', '--json', 'bad.mjs']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.deepEqual(report.eslint.errors.map((e) => e.file), ['bad.mjs']);
});

test('EXP-PR10-P2-4：relativeReportPath 两侧对称 realpath（软链 cwd、绝对路径与缺失目标都归一到仓库根相对路径）', t => {
  const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-real-')));
  t.after(() => fs.rmSync(real, { recursive: true, force: true }));
  fs.mkdirSync(path.join(real, 'pkg'));
  fs.writeFileSync(path.join(real, 'pkg/bad.py'), 'x = 1\n');
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-real-link-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
  const link = path.join(holder, 'repo');
  fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');

  const realCwd = fs.realpathSync(link);
  assert.equal(relativeReportPath(realCwd, link, 'pkg/bad.py'), 'pkg/bad.py');
  assert.equal(relativeReportPath(realCwd, link, path.join(link, 'pkg/bad.py')), 'pkg/bad.py');
  assert.equal(relativeReportPath(realCwd, link, path.join(real, 'pkg/bad.py')), 'pkg/bad.py');
  assert.equal(relativeReportPath(realCwd, link, path.join(link, 'pkg/absent.py')), 'pkg/absent.py');
});
