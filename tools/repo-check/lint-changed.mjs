#!/usr/bin/env node
// 北冥仓库 · 改动文件静态检查强阻断门禁（ESLint + Ruff）。
// 退出码约定（docs/CLI.md）：
//   0  全部改动文件检查通过（无 lint error）
//   1  存在 ESLint 或 Ruff 阻断级错误（含 no-empty / 空 catch {} / E722 / S110 等）
//   2  命令行用法错误
//   3  缺少运行依赖（node_modules / eslint 或 ruff 不可用，绝不静默返回 0）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const JS_EXT = new Set(['.js', '.mjs', '.cjs']);
const PY_EXT = new Set(['.py']);
const IGNORED_PREFIXES = ['cases/', 'out/', '_site/', '_previews/', '.venv/', 'node_modules/'];

function isIgnored(rel) {
  const p = rel.replaceAll('\\', '/');
  if (IGNORED_PREFIXES.some((prefix) => p.startsWith(prefix))) return true;
  if (/^films\/[^/]+\/out\//.test(p)) return true;
  if (/(?:^|\/)(?:fixtures|__fixtures__)\//.test(p)) return true;
  if (p.endsWith('.min.js')) return true;
  return false;
}

function collectChangedFiles(root, { base, staged, explicitFiles }) {
  if (explicitFiles.length > 0) {
    return [...new Set(explicitFiles.map((f) => path.relative(root, path.resolve(root, f)).replaceAll('\\', '/')))]
      .filter((rel) => !rel.startsWith('..') && fs.existsSync(path.join(root, rel)) && !isIgnored(rel));
  }
  const files = new Set();
  const runGit = (args) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (r.error || r.status !== 0) {
      return { ok: false, stderr: (r.stderr || r.error?.message || '').trim() };
    }
    return { ok: true, out: r.stdout };
  };
  if (staged) {
    const r = runGit(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
    if (!r.ok) throw Object.assign(new Error(`git diff --cached 失败：${r.stderr}`), { exitCode: 3 });
    for (const f of r.out.split('\0').filter(Boolean)) files.add(f);
  } else {
    const diffArgs = base
      ? ['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...HEAD`]
      : ['diff', '--name-only', '--diff-filter=ACMR', '-z', 'HEAD'];
    const r1 = runGit(diffArgs);
    if (r1.ok) for (const f of r1.out.split('\0').filter(Boolean)) files.add(f);
    const r2 = runGit(['diff', '--name-only', '--diff-filter=ACMR', '-z']);
    if (r2.ok) for (const f of r2.out.split('\0').filter(Boolean)) files.add(f);
    const r3 = runGit(['ls-files', '--others', '--exclude-standard', '-z']);
    if (r3.ok) for (const f of r3.out.split('\0').filter(Boolean)) files.add(f);
    if (!r1.ok && !r2.ok && !r3.ok) {
      throw Object.assign(new Error(`无法列出改动文件（非 git 仓库或 git 不可用）：${r1.stderr}`), { exitCode: 3 });
    }
  }
  return [...files]
    .map((f) => f.replaceAll('\\', '/'))
    .filter((rel) => fs.existsSync(path.join(root, rel)) && !isIgnored(rel))
    .sort();
}

function resolveEslintBin(root) {
  const nodeModules = path.join(root, 'node_modules');
  if (!fs.existsSync(nodeModules)) return null;
  try {
    const req = createRequire(path.join(root, 'package.json'));
    const pkgPath = req.resolve('eslint/package.json');
    const meta = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const relBin = typeof meta.bin === 'string' ? meta.bin : meta.bin?.eslint;
    if (!relBin) return null;
    const bin = path.join(path.dirname(pkgPath), relBin);
    return fs.existsSync(bin) ? bin : null;
  } catch {
    return null;
  }
}

function resolveRuff(root) {
  const candidates = [
    [path.join(root, '.venv', 'bin', 'ruff'), []],
    [path.join(root, '.venv', 'Scripts', 'ruff.exe'), []],
    ['ruff', []],
    ['python3', ['-m', 'ruff']],
  ];
  for (const [cmd, prefix] of candidates) {
    const r = spawnSync(cmd, [...prefix, '--version'], { encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0) return { cmd, prefix };
  }
  return null;
}

export function runLintChanged({ root = DEFAULT_ROOT, base = null, staged = false, files = [], only = null } = {}) {
  const absRoot = path.resolve(root);
  if (only && only !== 'eslint' && only !== 'ruff') {
    return { ok: false, exitCode: 2, error: `未知的 --only 值：${only}（仅支持 eslint / ruff）`, jsFiles: [], pyFiles: [] };
  }
  let changed;
  try {
    changed = collectChangedFiles(absRoot, { base, staged, explicitFiles: files });
  } catch (err) {
    return { ok: false, exitCode: err.exitCode ?? 3, error: err.message, jsFiles: [], pyFiles: [] };
  }

  const jsFiles = only === 'ruff' ? [] : changed.filter((f) => JS_EXT.has(path.extname(f)));
  const pyFiles = only === 'eslint' ? [] : changed.filter((f) => PY_EXT.has(path.extname(f)));
  const report = { ok: true, exitCode: 0, jsFiles, pyFiles, eslint: null, ruff: null };

  // 只要待检集合含 JS 文件（或显式 --only eslint），缺 node_modules / eslint 必返退出码 3，绝不静默返回 0。
  if (jsFiles.length > 0 || only === 'eslint') {
    const eslintBin = resolveEslintBin(absRoot);
    if (!eslintBin) {
      return {
        ...report,
        ok: false,
        exitCode: 3,
        error: `缺少 node_modules 或 eslint（根目录 ${absRoot}），无法执行改动文件 JS 检查；请先执行 npm ci`,
      };
    }
    if (jsFiles.length > 0) {
      const cfg = path.join(absRoot, 'eslint.config.js');
      const args = [eslintBin, ...(fs.existsSync(cfg) ? ['--config', cfg] : []), '--no-warn-ignored', '--format', 'json', ...jsFiles];
      const run = spawnSync(process.execPath, args, { cwd: absRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      let parsed;
      try { parsed = JSON.parse(run.stdout || '[]'); } catch { parsed = null; }
      if (!Array.isArray(parsed)) {
        return { ...report, ok: false, exitCode: 1, error: `eslint 执行失败（exit ${run.status}）：${(run.stderr || run.stdout || '').trim()}` };
      }
      const errors = [];
      let warningCount = 0;
      for (const item of parsed) {
        warningCount += item.warningCount ?? 0;
        for (const msg of item.messages ?? []) {
          if (msg.severity === 2) {
            errors.push({
              file: path.relative(absRoot, item.filePath).replaceAll('\\', '/'),
              line: msg.line ?? 0,
              rule: msg.ruleId ?? 'parse-error',
              message: msg.message,
            });
          }
        }
      }
      report.eslint = { checked: jsFiles.length, errors, warnings: warningCount };
      if (errors.length > 0) {
        report.ok = false;
        report.exitCode = 1;
      }
    }
  }

  if (pyFiles.length > 0 || only === 'ruff') {
    const ruff = resolveRuff(absRoot);
    if (!ruff) {
      return {
        ...report,
        ok: false,
        exitCode: 3,
        error: '缺少 ruff，无法执行改动文件 Python 检查；请先安装 tests/ci/requirements-lint.txt',
      };
    }
    if (pyFiles.length > 0) {
      const cfg = path.join(absRoot, 'ruff.toml');
      const args = [...ruff.prefix, 'check', ...(fs.existsSync(cfg) ? ['--config', cfg] : []), '--output-format', 'json', ...pyFiles];
      const run = spawnSync(ruff.cmd, args, { cwd: absRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      let parsed;
      try { parsed = JSON.parse(run.stdout || '[]'); } catch { parsed = null; }
      if (!Array.isArray(parsed)) {
        return { ...report, ok: false, exitCode: 1, error: `ruff 执行失败（exit ${run.status}）：${(run.stderr || run.stdout || '').trim()}` };
      }
      const errors = parsed.map((item) => ({
        file: path.relative(absRoot, item.filename).replaceAll('\\', '/'),
        line: item.location?.row ?? 0,
        rule: item.code ?? 'ruff',
        message: item.message,
      }));
      report.ruff = { checked: pyFiles.length, errors };
      if (errors.length > 0) {
        report.ok = false;
        report.exitCode = 1;
      }
    }
  }

  return report;
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      base: { type: 'string' },
      staged: { type: 'boolean' },
      only: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const result = runLintChanged({
    root: values.root ?? DEFAULT_ROOT,
    base: values.base ?? null,
    staged: Boolean(values.staged),
    only: values.only ?? null,
    files: positionals,
  });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.error) {
    process.stderr.write(`错误：${result.error}\n`);
  } else {
    for (const e of [...(result.eslint?.errors ?? []), ...(result.ruff?.errors ?? [])]) {
      process.stdout.write(`✗ ${e.file}:${e.line} [${e.rule}] ${e.message}\n`);
    }
    const errCount = (result.eslint?.errors?.length ?? 0) + (result.ruff?.errors?.length ?? 0);
    process.stdout.write(`改动文件 lint：JS ${result.jsFiles.length} 个、Python ${result.pyFiles.length} 个，阻断错误 ${errCount} 个。\n`);
  }
  process.exitCode = result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
