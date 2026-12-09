// 北冥引擎 · 发布包干跑与离线空白目录冒烟门禁（Stage 4 / T4.2c）。
// 执行 npm pack --json --ignore-scripts --pack-destination <tmpDir>，严检打包文件清单与内容不含
// cases/、films/、site/、out/、.git/、非 MIT/私仓资产或宿主机路径，随后在独立空白 /tmp/bm-smoke-*
// （零 node_modules）中解包并实跑 core/api/mcp.mjs 的 5 动词 tools/list 冒烟。
// Windows 上严禁直接启动 npm 批处理入口或经 shell 启动（Node 22+ EINVAL），统一经 process.execPath 直跑 npm-cli.js。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXPECTED_MCP_VERBS = Object.freeze([
  'compile',
  'preview',
  'render',
  'inspect',
  'diff',
]);

export const FORBIDDEN_PACK_PREFIXES = Object.freeze([
  'cases/',
  'films/',
  'site/',
  'out/',
  '.git/',
  '.kb/',
  '.cache/',
  '.claude/',
  '.orca/',
  'packages/raea/',
  'packages/forma/',
  'node_modules/',
  'tests/',
  'evals/',
  'lab/',
  'audio/',
]);

const FORBIDDEN_FILE_PATTERNS = Object.freeze([
  /^LICENSES\/LicenseRef-/i,
  /^LARGE-FILES\.allow$/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|tgz)$/i,
  /(?:^|\/)__bench__\//i,
  /(?:[._-](?:test|spec))\.[^/]+$/i,
]);

const TEXT_SCAN_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.html', '.css', '.md', '.txt']);

function buildLeakMatchers() {
  const unixHome = new RegExp(`(?:${'/'}(?:Users|home)${'/'})[A-Za-z0-9._-]+/`, 'g');
  const winDrive = new RegExp(String.raw`[A-Za-z]:(?:\\\\|\\|\/)(?:Users|beiming|Projects|work|home|Dev)(?:\\\\|\\|\/)`, 'gi');
  const fslText = new RegExp(`\\b${'FSL'}-1\\.1\\b|${'Functional'} ${'Source'} ${'License'}`, 'gi');
  const spdxTag = ['SPDX', 'License', 'Identifier'].join('-');
  const closedRepo = new RegExp(
    `github\\.com/[^/\\s]+/[^/\\s]*-(?:private|closed|internal|enterprise|commercial)\\b|beiming-(?:private|closed|internal|enterprise|commercial|pro)\\b|${spdxTag}:\\s*(?:LicenseRef-Proprietary|UNLICENSED|Proprietary)|${'PROPRIETARY'} AND ${'CONFIDENTIAL'}`,
    'gi',
  );
  const coreRepoEnv = new RegExp(`\\b${'BEIMING'}_${'CORE'}_${'REPO'}\\b`, 'g');
  return [
    { rule: 'host-path', re: unixHome },
    { rule: 'host-path-win', re: winDrive },
    { rule: 'non-mit-license', re: fslText },
    { rule: 'private-or-proprietary', re: closedRepo },
    { rule: 'private-repo-var', re: coreRepoEnv },
  ];
}

const LEAK_MATCHERS = buildLeakMatchers();

function toPosix(rel) {
  return String(rel).replaceAll('\\', '/').replace(/^\.\//, '');
}

function collectFilesRecursively(baseDir, relPrefix = '') {
  const out = [];
  const entries = readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const abs = path.join(baseDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink()) {
      out.push({ rel: toPosix(rel), abs, isSymlink: true });
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...collectFilesRecursively(abs, rel));
    } else if (stat.isFile()) {
      out.push({ rel: toPosix(rel), abs, isSymlink: false });
    }
  }
  return out;
}

/** 校验打包文件清单（纯路径规则 + 可选落盘文件内容泄露扫描），任何违例一律判失败。 */
export function validatePackedFiles(paths, { extractPackageDir = null } = {}) {
  const violations = [];
  const normalized = [...new Set(paths.map(toPosix))].sort();

  for (const rel of normalized) {
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
      violations.push({ rule: 'unsafe-path', file: rel, message: `非法打包路径：${rel}` });
      continue;
    }
    const badPrefix = FORBIDDEN_PACK_PREFIXES.find((prefix) => rel.startsWith(prefix));
    if (badPrefix) {
      violations.push({ rule: 'forbidden-prefix', file: rel, message: `禁止打包目录 ${badPrefix} 出现在发行包内` });
      continue;
    }
    const badPattern = FORBIDDEN_FILE_PATTERNS.find((re) => re.test(rel));
    if (badPattern) {
      violations.push({ rule: 'forbidden-file', file: rel, message: `禁止打包非 MIT / 敏感 / 测试文件：${rel}` });
    }
  }

  if (extractPackageDir) {
    const diskEntries = collectFilesRecursively(extractPackageDir);
    const diskPaths = [];
    for (const entry of diskEntries) {
      if (entry.isSymlink) {
        violations.push({ rule: 'forbidden-symlink', file: entry.rel, message: `发行包禁止包含符号链接：${entry.rel}` });
        continue;
      }
      diskPaths.push(entry.rel);
      const ext = path.extname(entry.rel).toLowerCase();
      if (!TEXT_SCAN_EXTENSIONS.has(ext)) continue;
      const text = readFileSync(entry.abs, 'utf8');
      for (const { rule, re } of LEAK_MATCHERS) {
        re.lastIndex = 0;
        if (re.test(text)) {
          violations.push({ rule, file: entry.rel, message: `发行包文本命中禁止泄露模式（${rule}）` });
        }
      }
    }
    const declaredSet = new Set(normalized);
    for (const diskRel of diskPaths) {
      if (!declaredSet.has(diskRel)) {
        violations.push({ rule: 'undeclared-tar-entry', file: diskRel, message: `压缩包内存在未在 npm pack 清单声明的文件：${diskRel}` });
      }
    }
  }

  return { ok: violations.length === 0, violations, fileCount: normalized.length };
}

function buildIsolatedSmokeScript() {
  return [
    "import { pathToFileURL } from 'node:url';",
    "import path from 'node:path';",
    'const root = process.cwd();',
    'const load = (rel) => import(pathToFileURL(path.resolve(root, rel)).href);',
    'const expectedVerbs = JSON.parse(process.argv[1]);',
    'const checkModules = JSON.parse(process.argv[2]);',
    'const mcpEntry = process.argv[3];',
    'const loadedModules = [];',
    'for (const rel of checkModules) {',
    '  await load(rel);',
    '  loadedModules.push(rel);',
    '}',
    'const mcp = await load(mcpEntry);',
    "const server = mcp.createMcpServer({ root, env: {} });",
    'const toolNames = [...server.tools.map((t) => t.name)];',
    "const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });",
    "const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });",
    'const listedNames = (listRes?.result?.tools ?? []).map((t) => t.name);',
    "const unknownRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paint-approve', arguments: {} } });",
    'const missingVerbs = expectedVerbs.filter((v) => !toolNames.includes(v));',
    'const extraVerbs = toolNames.filter((v) => !expectedVerbs.includes(v));',
    'const listedMismatch = listedNames.length !== toolNames.length || listedNames.some((n) => !toolNames.includes(n));',
    'const unknownRejected = Boolean(unknownRes?.error);',
    'const ok = Boolean(initRes?.result?.protocolVersion)',
    '  && missingVerbs.length === 0 && extraVerbs.length === 0',
    '  && !listedMismatch',
    '  && unknownRejected;',
    'process.stdout.write(JSON.stringify({ ok, loadedModules, toolNames, listedNames, missingVerbs, extraVerbs, unknownRejected }));',
    'if (!ok) process.exitCode = 1;',
  ].join('\n');
}

// 发行包内的 MCP 入口（包相对路径，恒用正斜杠与 npm pack 清单一致）。
const MCP_ENTRY = path.posix.join('core', 'api', 'mcp.mjs');

const DEFAULT_SMOKE_MODULES = Object.freeze([
  'core/foundation/index.mjs',
  'core/kernel/index.mjs',
  'core/backends/index.mjs',
  'core/comp/index.mjs',
  'packages/audio/index.mjs',
]);

function listRootTarballs(rootDir) {
  return new Set(
    readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.tgz'))
      .map((e) => e.name),
  );
}

/**
 * 沿给定目录的完整祖先链（含自身）向上核验 node_modules，返回命中 node_modules 的目录，未命中返回 null。
 * 目的：TMPDIR 若落在含 node_modules 的祖先目录树下，隔离冒烟会被隐式依赖掩盖，必须 Fail-Closed。
 */
export function findNodeModulesInAncestors(startDir, { exists = existsSync } = {}) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (exists(path.join(dir, 'node_modules'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * 解析 npm CLI 入口（npm-cli.js）。Windows 上直接启动 npm 批处理入口会在 Node 22+ 抛 EINVAL，
 * 经 shell 启动又有注入面与引号转义问题，因此统一经 process.execPath 直接运行 npm-cli.js。
 * 查找顺序：npm_execpath（npm 脚本环境）→ 随 Node 捆绑的标准布局；找不到返回 null。
 */
export function resolveNpmCliJs({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  exists = existsSync,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const dirs = [pathMod.dirname(execPath)];
  if (exists === existsSync) {
    try {
      const realDir = pathMod.dirname(realpathSync(execPath));
      if (!dirs.includes(realDir)) dirs.push(realDir);
    } catch { /* execPath 不存在时忽略，继续回退 */ }
  }
  const candidates = [
    env.npm_execpath,
    ...dirs.flatMap((dir) => [
      pathMod.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      pathMod.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ]),
  ].filter((p) => typeof p === 'string' && /(?:^|[\\/])npm-cli\.js$/i.test(p));
  for (const p of candidates) {
    if (exists(p)) return p;
  }
  return null;
}

/** 端到端执行 npm pack 干跑 + 空白目录解包 + 零依赖 5-MCP 冒烟验证。 */
export function smokePackedPackages({ root = DEFAULT_ROOT, smokeModules = DEFAULT_SMOKE_MODULES, onTempDir = null } = {}) {
  const absRoot = path.resolve(root);
  const pkgJsonPath = path.join(absRoot, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new CliError('usage.bad-argument', `找不到 package.json：${absRoot}`, '通过 --root 指向仓库根目录');
  }
  const beforeTarballs = listRootTarballs(absRoot);
  const workDir = mkdtempSync(path.join(tmpdir(), 'bm-smoke-'));
  onTempDir?.(workDir);
  const packDir = path.join(workDir, 'pack');
  const extractDir = path.join(workDir, 'extract');
  mkdirSync(packDir, { recursive: true });
  mkdirSync(extractDir, { recursive: true });

  try {
    const npmCliJs = resolveNpmCliJs();
    if (!npmCliJs) {
      throw new CliError(
        'contract.npm-unavailable',
        '无法解析 npm CLI（npm-cli.js）：请用随 Node 捆绑的 npm 运行，或设置 npm_execpath 指向 npm-cli.js',
        'Windows 下禁止直接启动 npm 批处理入口或经 shell 启动（Node 22+ EINVAL），需经 process.execPath 直跑 npm-cli.js',
      );
    }
    const packRun = spawnSync(
      process.execPath,
      [npmCliJs, 'pack', '--json', '--ignore-scripts', '--pack-destination', packDir],
      { cwd: absRoot, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
    );
    if (packRun.error || packRun.status !== 0) {
      const detail = (packRun.stderr || packRun.stdout || packRun.error?.message || 'unknown error').trim();
      throw new CliError('contract.pack-failed', `npm pack 失败：${detail}`, '检查 package.json 的 files 白名单与 npm 环境');
    }

    const afterTarballs = listRootTarballs(absRoot);
    const leakedRootTarballs = [...afterTarballs].filter((name) => !beforeTarballs.has(name));
    if (leakedRootTarballs.length > 0) {
      for (const name of leakedRootTarballs) rmSync(path.join(absRoot, name), { force: true });
      throw new CliError('contract.pack-root-leak', `npm pack 在仓库根目录残留压缩包：${leakedRootTarballs.join(', ')}`);
    }

    let packList;
    try {
      packList = JSON.parse(packRun.stdout);
    } catch (error) {
      throw new CliError('contract.pack-json-invalid', `npm pack --json 输出不可解析：${error.message}`);
    }
    const meta = Array.isArray(packList) ? packList[0] : packList;
    if (!meta?.filename || !Array.isArray(meta.files)) {
      throw new CliError('contract.pack-json-invalid', 'npm pack --json 缺少 filename 或 files 清单');
    }
    const tgzPath = path.join(packDir, meta.filename);
    if (!existsSync(tgzPath)) {
      throw new CliError('contract.pack-missing-tgz', `打包产物不存在：${meta.filename}`);
    }

    const tarRun = spawnSync('tar', ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8', timeout: 60_000 });
    if (tarRun.error || tarRun.status !== 0) {
      throw new CliError('contract.tar-extract-failed', `解包失败：${(tarRun.stderr || tarRun.error?.message || '').trim()}`);
    }

    const extractPackageDir = path.join(extractDir, 'package');
    if (!existsSync(extractPackageDir)) {
      throw new CliError('contract.tar-layout', '解包目录缺少标准 package/ 根目录');
    }
    const nodeModulesAncestor = findNodeModulesInAncestors(extractPackageDir);
    if (nodeModulesAncestor) {
      throw new CliError(
        'contract.isolation-broken',
        `隔离解包目录的祖先链包含 node_modules：${nodeModulesAncestor}`,
        '确保 TMPDIR 不落在含 node_modules 的祖先目录树下，否则隐式依赖会掩盖幻影依赖判定',
      );
    }

    const declaredPaths = meta.files.map((item) => item.path);
    const audit = validatePackedFiles(declaredPaths, { extractPackageDir });
    if (!audit.ok) {
      const sample = audit.violations.slice(0, 8).map((v) => `[${v.rule}] ${v.file}: ${v.message}`).join('；');
      throw new CliError(
        'contract.pack-forbidden-files',
        `发行包白名单/泄露核验失败（${audit.violations.length} 处）：${sample}`,
        { hint: '收紧 package.json 的 files 白名单并移除违规文件', data: { violations: audit.violations } },
      );
    }

    const mcpEntryAbs = path.join(extractPackageDir, MCP_ENTRY);
    if (!existsSync(mcpEntryAbs) || !lstatSync(mcpEntryAbs).isFile()) {
      throw new CliError('contract.pack-missing-entry', `发行包缺少必需入口：${MCP_ENTRY}`, '确保 package.json 的 files 包含 core/**/*.mjs');
    }
    const existingSmokeModules = smokeModules.filter((rel) => existsSync(path.join(extractPackageDir, rel)));
    const smokeImportModules = [...new Set([...existingSmokeModules, MCP_ENTRY])];

    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', buildIsolatedSmokeScript(), JSON.stringify(EXPECTED_MCP_VERBS), JSON.stringify(smokeImportModules), MCP_ENTRY],
      {
        cwd: extractPackageDir,
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, NODE_PATH: '' },
      },
    );
    if (child.error || child.status !== 0) {
      const stderr = (child.stderr || child.error?.message || '').trim();
      const isPhantomDep = /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/i.test(stderr);
      throw new CliError(
        isPhantomDep ? 'contract.phantom-dependency' : 'contract.smoke-failed',
        `隔离解包冒烟失败${isPhantomDep ? '（检测到幻影依赖/缺失模块）' : ''}：${stderr || child.stdout.trim()}`,
        '检查 core/* 与 packages/audio/* 是否存在未打包文件或未声明第三方依赖',
      );
    }

    let smoke;
    try {
      smoke = JSON.parse(child.stdout);
    } catch (error) {
      throw new CliError('contract.smoke-json-invalid', `冒烟子进程输出不可解析：${error.message}`);
    }
    if (!smoke?.ok) {
      throw new CliError('contract.smoke-failed', `5-MCP 冒烟校验未通过：${JSON.stringify(smoke)}`);
    }

    return {
      packageName: meta.name,
      packageVersion: meta.version,
      tarballFile: meta.filename,
      tarballBytes: meta.size,
      unpackedBytes: meta.unpackedSize,
      packedFileCount: declaredPaths.length,
      forbiddenCount: 0,
      zeroPhantomDeps: true,
      verifiedVerbs: smoke.toolNames,
      loadedModules: smoke.loadedModules,
      unknownToolRejected: smoke.unknownRejected,
      tempDirCleaned: true,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const command = defineCommand({
  name: 'smoke-packed-packages',
  summary: '执行 npm pack 干跑、打包白名单/泄露核验与独立空白目录 5-MCP 零幻影依赖冒烟',
  usage: ['node tools/smoke-packed-packages.mjs [--root <目录>] [--json]'],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '待打包校验的仓库根目录（默认当前仓库根）' },
  },
  examples: [
    'node tools/smoke-packed-packages.mjs --json',
    'node tools/smoke-packed-packages.mjs --root /path/to/repo --json',
  ],
  run: async (ctx) => {
    const tempDirs = new Set();
    ctx.onCleanup(() => {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    });
    const data = smokePackedPackages({
      root: ctx.opts.root ?? DEFAULT_ROOT,
      onTempDir: (dir) => tempDirs.add(dir),
    });
    ctx.log.info(
      `OK ${data.packageName}@${data.packageVersion}: ${data.packedFileCount} files (${data.tarballBytes}B tgz), `
      + `0 forbidden/leaks, ${data.verifiedVerbs.length} MCP verbs verified in isolated temp dir`,
    );
    return { exitCode: EXIT.OK, data };
  },
});

if (isMain(import.meta.url)) runCli(command);
