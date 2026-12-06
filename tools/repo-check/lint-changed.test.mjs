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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check', 'lint-changed.mjs');

function runCli(args, { cwd = ROOT } = {}) {
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

// 临时仓库根：可选软链仓库的 node_modules（让 eslint 可解析），可选初始化 git。
function makeRoot(t, { withNodeModules = true, git = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-changed-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true }) + '\n');
  if (withNodeModules) fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  if (git) {
    const git = (args) => {
      const run = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
      assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'fixture@example.invalid']);
    git(['config', 'user.name', 'fixture']);
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'fixture']);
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
  fs.writeFileSync(path.join(root, 'eslint.config.js'), "throw new Error('故意写坏的配置');\n");
  fs.writeFileSync(path.join(root, 'clean.mjs'), 'export const ok = 1;\n');

  const run = runCli(['--root', root, '--only', 'eslint', 'clean.mjs']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /eslint/);
  assert.match(run.stderr, /故意写坏的配置/);
});

test('注入空 catch {} 强阻断退出 1', t => {
  const root = makeRoot(t);
  fs.writeFileSync(path.join(root, 'eslint.config.js'), MINIMAL_ESLINT_CONFIG);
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
  fs.writeFileSync(path.join(root, 'eslint.config.js'), MINIMAL_ESLINT_CONFIG);
  fs.writeFileSync(path.join(root, 'clean.mjs'), 'export const ok = 1;\n');

  const run = runCli(['--root', root, '--only', 'eslint', '--json', 'clean.mjs']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.jsFiles, ['clean.mjs']);
});
