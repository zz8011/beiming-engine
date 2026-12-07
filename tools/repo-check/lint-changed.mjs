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
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describeNodeParseArgsError, isMain, parseNodeArgs, wantsLiteralHelp } from '../lib/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const USAGE = 'node tools/repo-check/lint-changed.mjs [文件...] [选项]';
const HELP = `用法：${USAGE}

对改动文件执行 ESLint（JS (.js/.mjs/.cjs)）与 Ruff（Python）静态检查并强阻断。
不带文件参数时取 git 改动集合（--base / --staged / 工作区 + 未跟踪文件）。

选项：
  --root <目录>   仓库根目录（缺省为本仓库根）
  --base <ref>    与该 ref 比较的改动（base...HEAD）；给定后 git diff 失败即报错退出 2
  --staged        只检查暂存区改动（从索引快照读取，不受工作区未暂存改动干扰）
  --only <名字>   只跑 eslint 或 ruff
  --json          以 JSON 输出结果
  -h, --help      打印本帮助并退出（退出码 0）

退出码：0 通过；1 存在阻断级错误或检查器异常退出；2 命令行用法错误；3 缺少运行依赖。
`;
const JS_EXT = new Set(['.js', '.mjs', '.cjs']);
const PY_EXT = new Set(['.py']);
const IGNORED_PREFIXES = ['cases/', 'out/', '_site/', '_previews/', '.venv/', 'node_modules/'];
const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of GIT_ENV_KEYS) delete env[key];
  return env;
}

function runGit(root, args, { encoding = 'utf8', input } = {}) {
  const opts = { maxBuffer: 64 * 1024 * 1024, windowsHide: true, env: cleanGitEnv() };
  if (encoding !== null) opts.encoding = encoding;
  if (input !== undefined) opts.input = input;
  const r = spawnSync('git', ['-C', root, ...args], opts);
  if (r.error || r.status !== 0) {
    const stderr = Buffer.isBuffer(r.stderr) ? r.stderr.toString('utf8') : (r.stderr || '');
    return { ok: false, stderr: (stderr || r.error?.message || '').trim() };
  }
  return { ok: true, out: r.stdout };
}

function materializeStagedFiles(root, relFiles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-lint-staged-'));
  try {
    for (const rel of relFiles) {
      const dest = path.resolve(dir, rel);
      const safeRel = path.relative(dir, dest);
      if (!safeRel || safeRel === '..' || safeRel.startsWith(`..${path.sep}`) || path.isAbsolute(safeRel)) {
        throw Object.assign(new Error(`非法相对路径：${rel}`), { exitCode: 2 });
      }
      const r = runGit(root, ['show', `:${rel}`], { encoding: null });
      if (!r.ok) {
        throw Object.assign(new Error(`无法从暂存区读取 ${rel}（git show :${rel}）：${r.stderr}`), { exitCode: 2 });
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, r.out);
    }
    return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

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
    const rels = [...new Set(explicitFiles.map((f) => path.relative(root, path.resolve(root, f)).replaceAll('\\', '/')))];
    // 显式给定的文件必须真实存在（--staged 时校验暂存区索引，非 --staged 校验工作区）：绝不静默过滤。
    const missing = rels.filter((rel) => rel.startsWith('..') || (!staged && !fs.existsSync(path.join(root, rel))));
    if (missing.length > 0) {
      throw Object.assign(new Error(`显式给定的文件不存在或不在仓库内：${missing.join('、')}`), { exitCode: 2 });
    }
    return rels.filter((rel) => !isIgnored(rel));
  }
  const files = new Set();
  if (staged) {
    const r = runGit(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
    if (!r.ok) throw Object.assign(new Error(`git diff --cached 失败：${r.stderr}`), { exitCode: 3 });
    for (const f of r.out.split('\0').filter(Boolean)) files.add(f);
    return [...files]
      .map((f) => f.replaceAll('\\', '/'))
      .filter((rel) => !isIgnored(rel))
      .sort();
  }
  const diffArgs = base
    ? ['diff', '--name-only', '--diff-filter=ACMR', '-z', `${base}...HEAD`]
    : ['diff', '--name-only', '--diff-filter=ACMR', '-z', 'HEAD'];
  const r1 = runGit(root, diffArgs);
  // 显式 --base 是用户点名的比较基准：git diff 失败说明 ref 不存在或仓库不可用，绝不能靠 r2/r3 成功就静默跳过。
  if (!r1.ok && base) {
    throw Object.assign(new Error(`git diff ${base}...HEAD 失败（--base 无效或 git 不可用）：${r1.stderr}`), { exitCode: 2 });
  }
  if (r1.ok) for (const f of r1.out.split('\0').filter(Boolean)) files.add(f);
  const r2 = runGit(root, ['diff', '--name-only', '--diff-filter=ACMR', '-z']);
  if (r2.ok) for (const f of r2.out.split('\0').filter(Boolean)) files.add(f);
  const r3 = runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (r3.ok) for (const f of r3.out.split('\0').filter(Boolean)) files.add(f);
  if (!r1.ok && !r2.ok && !r3.ok) {
    throw Object.assign(new Error(`无法列出改动文件（非 git 仓库或 git 不可用）：${r1.stderr}`), { exitCode: 3 });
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

/**
 * 检查器输出的 Fail-Closed 解析：只有「正常退出（0 或 1，即通过或有违规）且 stdout 是 JSON 数组」才算可读结果。
 * 配置损坏、抛错、崩溃、被信号杀死等异常退出（exit 2 / null / spawn 失败 / 空 stdout）一律判失败，
 * 绝不因为解析不出 JSON 就当作「没有违规」放行。
 */
function parseCheckerJson(run, label) {
  const detail = (run.stderr || run.stdout || run.error?.message || '').trim();
  if (run.error) {
    return { parsed: null, error: `${label} 无法启动：${detail || run.error.message}` };
  }
  if (run.status !== 0 && run.status !== 1) {
    return { parsed: null, error: `${label} 异常退出（exit ${run.status ?? 'null'}）：${detail}` };
  }
  const stdout = typeof run.stdout === 'string' ? run.stdout.trim() : '';
  if (!stdout) {
    return { parsed: null, error: `${label} 以 exit ${run.status} 结束但没有任何输出（配置或环境异常）：${detail}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    return { parsed: null, error: `${label} 输出不是 JSON 数组（exit ${run.status ?? 'null'}）：${detail}` };
  }
  return { parsed, error: null };
}

// 两侧对称规范化：cwd 与检查器回报的路径都可能经软链，统一 realpath 后再算相对路径；
// 目标不存在时退回「父目录 realpath + 文件名」，仍解析不了才原样返回。
function realpathWithFallback(target) {
  try { return fs.realpathSync(target); } catch {
    try { return path.join(fs.realpathSync(path.dirname(target)), path.basename(target)); } catch { return target; }
  }
}

/** 把检查器回报的文件路径归一成相对 realCwd 的 POSIX 风格路径（realCwd 由调用方在循环外缓存一次）。 */
export function relativeReportPath(realCwd, runCwd, file) {
  return path.relative(realCwd, realpathWithFallback(path.resolve(runCwd, file))).replaceAll('\\', '/');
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

  // 先检查依赖（缺 node_modules / eslint 或 ruff 必返退出码 3），再在 --staged 下物化暂存区索引快照。
  let eslintBin = null;
  if (jsFiles.length > 0 || only === 'eslint') {
    eslintBin = resolveEslintBin(absRoot);
    if (!eslintBin) {
      return {
        ...report,
        ok: false,
        exitCode: 3,
        error: `缺少 node_modules 或 eslint（根目录 ${absRoot}），无法执行改动文件 JS 检查；请先执行 npm ci`,
      };
    }
  }
  let ruff = null;
  if (pyFiles.length > 0 || only === 'ruff') {
    ruff = resolveRuff(absRoot);
    if (!ruff) {
      return {
        ...report,
        ok: false,
        exitCode: 3,
        error: '缺少 ruff，无法执行改动文件 Python 检查；请先安装 tests/ci/requirements-lint.txt',
      };
    }
  }

  let snap = null;
  if (staged && (jsFiles.length > 0 || pyFiles.length > 0)) {
    try {
      snap = materializeStagedFiles(absRoot, [...jsFiles, ...pyFiles]);
    } catch (err) {
      return { ...report, ok: false, exitCode: err.exitCode ?? 3, error: err.message };
    }
  }
  const runCwd = snap ? snap.dir : absRoot;
  const realCwd = realpathWithFallback(runCwd);
  const reportFile = (file) => relativeReportPath(realCwd, runCwd, file);

  try {
    if (jsFiles.length > 0) {
      const cfg = path.join(absRoot, 'eslint.config.js');
      const args = [
        eslintBin,
        ...(fs.existsSync(cfg) ? ['--no-config-lookup', '--config', cfg] : []),
        '--no-warn-ignored',
        '--format', 'json',
        ...jsFiles,
      ];
      const run = spawnSync(process.execPath, args, { cwd: runCwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      const { parsed, error } = parseCheckerJson(run, 'eslint');
      if (!parsed) {
        return { ...report, ok: false, exitCode: 1, error };
      }
      const errors = [];
      let warningCount = 0;
      for (const item of parsed) {
        warningCount += item.warningCount ?? 0;
        for (const msg of item.messages ?? []) {
          if (msg.severity === 2) {
            errors.push({
              file: reportFile(item.filePath),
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

    if (pyFiles.length > 0) {
      const cfg = path.join(absRoot, 'ruff.toml');
      const args = [
        ...ruff.prefix,
        'check',
        '--no-cache',
        ...(fs.existsSync(cfg) ? ['--config', cfg] : []),
        '--output-format', 'json',
        ...pyFiles,
      ];
      const run = spawnSync(ruff.cmd, args, { cwd: runCwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      const { parsed, error } = parseCheckerJson(run, 'ruff');
      if (!parsed) {
        return { ...report, ok: false, exitCode: 1, error };
      }
      const errors = parsed.map((item) => ({
        file: reportFile(item.filename),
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
  } finally {
    snap?.cleanup();
  }

  return report;
}

function main() {
  const argv = process.argv.slice(2);
  // --help 先于严格解析：打印到 stdout 并以 0 退出，不执行任何检查。
  if (wantsLiteralHelp(argv, { stopAtDelimiter: true })) {
    process.stdout.write(HELP);
    process.exitCode = 0;
    return;
  }
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseNodeArgs(argv, {
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        base: { type: 'string' },
        staged: { type: 'boolean' },
        only: { type: 'string' },
        json: { type: 'boolean' },
      },
    }));
  } catch (error) {
    const described = describeNodeParseArgsError(error);
    if (!described) throw error;
    process.stderr.write(`错误[${described.code}]：${described.message}\n用法：${USAGE}（完整说明：--help）\n`);
    process.exitCode = 2;
    return;
  }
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

if (isMain(import.meta.url)) main();
