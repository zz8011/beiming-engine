// 北冥引擎 · 发布包干跑与离线空白目录冒烟门禁（Stage 4 / T4.2c）。
// 执行 npm pack --json --ignore-scripts --pack-destination <tmpDir>，严检打包文件清单与内容不含
// cases/、films/、site/、out/、.git/、非 MIT/私仓资产或宿主机路径，随后在独立空白 /tmp/bm-smoke-*
// （零 node_modules）中解包并实跑 core/api/contract.mjs 与 core/api/mcp.mjs 的 8 动词 tools/list 冒烟。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXPECTED_MCP_VERBS = Object.freeze([
  'capabilities',
  'index',
  'compile',
  'probe',
  'run',
  'inspect',
  'diff',
  'job',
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
  'packages/forma/research/',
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
    'const loadedModules = [];',
    'for (const rel of checkModules) {',
    '  await load(rel);',
    '  loadedModules.push(rel);',
    '}',
    "const contract = await load('core/api/contract.mjs');",
    "const mcp = await load('core/api/mcp.mjs');",
    'const contractVerbs = [...contract.CONTRACT_VERB_NAMES];',
    "const server = mcp.createV4McpServer({ root, env: {} });",
    "const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });",
    "const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });",
    'const tools = listRes?.result?.tools ?? [];',
    'const toolNames = tools.map((t) => t.name);',
    "const capRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capabilities', arguments: { view: 'router' } } });",
    "const retiredRes = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'paint-approve', arguments: {} } });",
    'const missingVerbs = expectedVerbs.filter((v) => !toolNames.includes(v));',
    'const extraVerbs = toolNames.filter((v) => !expectedVerbs.includes(v));',
    'const ok = Boolean(initRes?.result?.protocolVersion)',
    '  && missingVerbs.length === 0 && extraVerbs.length === 0',
    '  && contractVerbs.length === expectedVerbs.length',
    '  && expectedVerbs.every((v) => contractVerbs.includes(v))',
    '  && capRes?.result?.isError !== true',
    '  && retiredRes?.result?.isError === true;',
    'process.stdout.write(JSON.stringify({ ok, loadedModules, contractVerbs, toolNames, missingVerbs, extraVerbs, capabilitiesOk: capRes?.result?.isError !== true, approvalRejected: retiredRes?.result?.isError === true }));',
    'if (!ok) process.exitCode = 1;',
  ].join('\n');
}

const DEFAULT_SMOKE_MODULES = Object.freeze([
  'core/foundation/index.mjs',
  'core/kernel/index.mjs',
  'core/media/color/agx.mjs',
  'core/media/geom/index.mjs',
  'core/backends/index.mjs',
  'core/comp/index.mjs',
  'core/jobs/index.mjs',
  'core/verify/index.mjs',
  'core/api/contract.mjs',
  'core/api/mcp.mjs',
  'core/api/index.mjs',
  'packages/audio/index.mjs',
]);

function listRootTarballs(rootDir) {
  return new Set(
    readdirSync(rootDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.tgz'))
      .map((e) => e.name),
  );
}

/** 端到端执行 npm pack 干跑 + 空白目录解包 + 零依赖 8-MCP 冒烟验证。 */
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
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const packRun = spawnSync(
      npmBin,
      ['pack', '--json', '--ignore-scripts', '--pack-destination', packDir],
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
    if (existsSync(path.join(extractDir, 'node_modules')) || existsSync(path.join(extractPackageDir, 'node_modules'))) {
      throw new CliError('contract.isolation-broken', '隔离解包目录意外包含 node_modules');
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

    const existingSmokeModules = smokeModules.filter((rel) => existsSync(path.join(extractPackageDir, rel)));
    const requiredModules = ['core/api/contract.mjs', 'core/api/mcp.mjs'];
    for (const req of requiredModules) {
      if (!existingSmokeModules.includes(req)) {
        throw new CliError('contract.pack-missing-entry', `发行包缺少必需入口：${req}`, '确保 package.json 的 files 包含 core/**/*.mjs');
      }
    }

    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', buildIsolatedSmokeScript(), JSON.stringify(EXPECTED_MCP_VERBS), JSON.stringify(existingSmokeModules)],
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
      throw new CliError('contract.smoke-failed', `8-MCP 冒烟校验未通过：${JSON.stringify(smoke)}`);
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
      capabilitiesOk: smoke.capabilitiesOk,
      approvalRejected: smoke.approvalRejected,
      tempDirCleaned: true,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const command = defineCommand({
  name: 'smoke-packed-packages',
  summary: '执行 npm pack 干跑、打包白名单/泄露核验与独立空白目录 8-MCP 零幻影依赖冒烟',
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
