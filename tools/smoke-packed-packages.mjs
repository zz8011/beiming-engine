// 北冥引擎 · 发布包干跑与离线空白目录冒烟门禁：npm pack 干跑 → 清单与落盘文件双向核验（许可以 REUSE.toml 为单源真值）
// → 独立空白临时目录解包 → 5 动词 MCP 冒烟（零幻影依赖）。Windows 上统一经 process.execPath 直跑 npm-cli.js（Node 22+ EINVAL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { licenseIds, parseReuseToml } from './compliance/lib/reuse.mjs';
import { CliError, defineCommand, EXIT, isMain, runCli } from './lib/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXPECTED_MCP_VERBS = Object.freeze([
  'compile',
  'preview',
  'render',
  'inspect',
  'diff',
]);

// 包相对路径前缀，一律小写、大小写无关匹配；node_modules 与 .git 可能嵌在任意子目录，另按路径段拦截（FORBIDDEN_SEGMENTS）。
export const FORBIDDEN_PACK_PREFIXES = Object.freeze([
  'cases/',
  'films/',
  'site/',
  'out/',
  '.kb/',
  '.cache/',
  '.claude/',
  '.orca/',
  'packages/raea/',
  'packages/forma/',
  'tests/',
  'evals/',
  'lab/',
  'audio/',
]);

const FORBIDDEN_SEGMENTS = new Set(['node_modules', '.git']);

// 发行包只随附宽松许可：REUSE.toml 标了 LicenseRef-*（保留权利 / 源码可得 / 归档）或未覆盖的路径一律拦截。
const PACK_LICENSE_ALLOWLIST = new Set(['MIT', 'OFL-1.1', 'CC0-1.0', 'CC-BY-4.0']);

const FORBIDDEN_FILE_PATTERNS = Object.freeze([
  /^LICENSES\/LicenseRef-/i,
  /^LARGE-FILES\.allow$/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|tgz)$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)__bench__\//i,
  /(?:[._-](?:test|spec))\.[^/]+$/i,
]);

const TEXT_SCAN_EXTENSIONS = new Set([
  '.mjs', '.js', '.cjs', '.json', '.html', '.css', '.md', '.txt',
  '.ts', '.mts', '.cts', '.yml', '.yaml', '.toml', '.sh', '.ps1', '.py', '.rs', '.wgsl', '.svg',
]);
// 无后缀（或后缀不在上表）的许可与声明文件同样按文本扫描
const TEXT_SCAN_BASENAMES = /^(?:LICEN[CS]E|NOTICE)(?:$|[.-])/i;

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
  const reservedRef = ['AllRightsReserved', 'beiming-source-available', 'Casebook-Archive'].join('|');
  const reservedLicense = new RegExp(`\\b${'LicenseRef'}-(?:${reservedRef})\\b`, 'g');
  return [
    { rule: 'host-path', re: unixHome },
    { rule: 'host-path-win', re: winDrive },
    { rule: 'non-mit-license', re: fslText },
    { rule: 'private-or-proprietary', re: closedRepo },
    { rule: 'private-repo-var', re: coreRepoEnv },
    { rule: 'reserved-license-ref', re: reservedLicense },
  ];
}

const LEAK_MATCHERS = buildLeakMatchers();

/** 只统一分隔符，不做其他归一化：./、//、. 与 .. 段等形状问题交给规则拒绝。 */
function toPosix(rel) {
  return String(rel).replaceAll('\\', '/');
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
    } else {
      // FIFO / socket / 设备不静默跳过：标成非常规文件，交给审计判违例
      out.push({ rel: toPosix(rel), abs, isSymlink: false, isSpecial: !stat.isFile() });
    }
  }
  return out;
}

/** 读仓库根目录 REUSE.toml，按「后写的条目优先」压成「路径 glob → 许可」规则表；缺失或写法不合法一律 Fail-Closed。 */
export function loadReuseRules(rootDir) {
  let doc;
  try {
    doc = parseReuseToml(readFileSync(path.join(rootDir, 'REUSE.toml'), 'utf8'));
  } catch (error) {
    throw new CliError('contract.reuse-unavailable', `无法读取许可真值 REUSE.toml：${error.message}`, '发行包门禁按 REUSE.toml 判定保留权利路径，文件缺失或写法不合法时不放行');
  }
  const rules = new Map();
  for (const ann of doc.annotations) {
    const ids = ann.license.flatMap(licenseIds);
    ann.path.forEach((glob, i) => {
      rules.delete(glob);
      // 保留权利路径覆盖大小写变体。宽松许可例外仍只匹配 REUSE.toml 登记的拼写。
      const re = ids.every(id => PACK_LICENSE_ALLOWLIST.has(id)) ? ann.regexps[i] : new RegExp(ann.regexps[i].source, 'i');
      rules.set(glob, { re, ids });
    });
  }
  return [...rules.values()];
}

/** 单条包相对路径的首个违例（声明清单与落盘文件共用）：路径形状 → 禁止目录 → 许可 → 禁止文件。 */
function pathViolation(rel, reuseRules) {
  const bad = (rule, message) => ({ rule, file: rel, message });
  const segments = rel.split('/');
  if (rel.includes('\0') || /^[A-Za-z]:/.test(rel) || segments.some((s) => s === '' || /[. ]$/.test(s))) {
    return bad('unsafe-path', `非法打包路径（NUL、盘符、绝对路径、空段、以点或空格结尾的段）：${JSON.stringify(rel)}`);
  }
  const segment = segments.map((s) => s.toLowerCase()).find((s) => FORBIDDEN_SEGMENTS.has(s));
  if (segment) return bad('forbidden-segment', `禁止打包目录 ${segment}/ 出现在发行包内（任意路径段，大小写无关）：${rel}`);
  const lower = rel.toLowerCase();
  const badPrefix = FORBIDDEN_PACK_PREFIXES.find((prefix) => lower.startsWith(prefix));
  if (badPrefix) return bad('forbidden-prefix', `禁止打包目录 ${badPrefix} 出现在发行包内`);
  let ids = [];
  for (const rule of reuseRules) if (rule.re.test(rel)) ids = rule.ids;
  if (!ids.length || ids.some((id) => !PACK_LICENSE_ALLOWLIST.has(id))) {
    return bad('rights-reserved', `发行包禁止包含非宽松许可（${ids.join(' AND ') || 'REUSE.toml 未覆盖'}）的路径：${rel}`);
  }
  const badPattern = FORBIDDEN_FILE_PATTERNS.find((re) => re.test(rel));
  return badPattern ? bad('forbidden-file', `禁止打包非 MIT / 敏感 / 测试文件：${rel}`) : null;
}

/** 校验打包文件清单（路径规则 + 许可真值 + 可选落盘文件双向一致与内容泄露扫描），任何违例一律判失败。 */
export function validatePackedFiles(paths, { extractPackageDir = null, reuseRules = loadReuseRules(DEFAULT_ROOT) } = {}) {
  const violations = [];
  const declaredSet = new Set();
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.length === 0) {
      violations.push({ rule: 'unsafe-path', file: String(raw), message: '非法打包路径：清单元素必须是非空字符串' });
      continue;
    }
    declaredSet.add(toPosix(raw));
  }
  const audited = new Set();
  const auditPath = (rel) => {
    if (audited.has(rel)) return;
    audited.add(rel);
    const violation = pathViolation(rel, reuseRules);
    if (violation) violations.push(violation);
  };
  for (const rel of declaredSet) auditPath(rel);

  if (extractPackageDir) {
    const diskPaths = new Set();
    for (const entry of collectFilesRecursively(extractPackageDir)) {
      if (entry.isSymlink) {
        violations.push({ rule: 'forbidden-symlink', file: entry.rel, message: `发行包禁止包含符号链接：${entry.rel}` });
        continue;
      }
      if (entry.isSpecial) {
        violations.push({ rule: 'forbidden-special-file', file: entry.rel, message: `发行包禁止包含非常规文件（FIFO / socket / 设备）：${entry.rel}` });
        continue;
      }
      diskPaths.add(entry.rel);
      if (!declaredSet.has(entry.rel)) {
        violations.push({ rule: 'undeclared-tar-entry', file: entry.rel, message: `压缩包内存在未在 npm pack 清单声明的文件：${entry.rel}` });
      }
      auditPath(entry.rel);
      const base = path.posix.basename(entry.rel);
      if (!TEXT_SCAN_EXTENSIONS.has(path.posix.extname(entry.rel).toLowerCase()) && !TEXT_SCAN_BASENAMES.test(base)) continue;
      const text = readFileSync(entry.abs, 'utf8');
      for (const { rule, re } of LEAK_MATCHERS) {
        re.lastIndex = 0;
        if (re.test(text)) {
          violations.push({ rule, file: entry.rel, message: `发行包文本命中禁止泄露模式（${rule}）` });
        }
      }
    }
    for (const rel of declaredSet) {
      if (!diskPaths.has(rel)) {
        violations.push({ rule: 'declared-not-on-disk', file: rel, message: `npm pack 清单声明了压缩包里不存在的文件：${rel}` });
      }
    }
  }

  return { ok: violations.length === 0, violations, fileCount: declaredSet.size };
}

function buildIsolatedSmokeScript() {
  return [
    "import { pathToFileURL } from 'node:url';",
    "import path from 'node:path';",
    'const root = process.cwd();',
    'const load = (rel) => import(pathToFileURL(path.resolve(root, rel)).href);',
    'const { verbs, modules, entry, nonce } = JSON.parse(process.argv[1]);',
    'const loadedModules = [];',
    'for (const rel of modules) {',
    '  await load(rel);',
    '  loadedModules.push(rel);',
    '}',
    'const mcp = await load(entry);',
    "const server = mcp.createMcpServer({ root, env: {} });",
    'const serverNames = [...server.tools.map((t) => t.name)];',
    "const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });",
    "const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });",
    'const listedNames = (listRes?.result?.tools ?? []).map((t) => t.name);',
    "const unknownRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paint-approve', arguments: {} } });",
    '// 长度相等且每个动词恰好出现一次：与 5 动词双向集合相等且无重复',
    'const matchesVerbs = (names) => names.length === verbs.length && verbs.every((v) => names.filter((n) => n === v).length === 1);',
    'const unknownRejected = Boolean(unknownRes?.error);',
    'const ok = Boolean(initRes?.result?.protocolVersion) && matchesVerbs(serverNames) && matchesVerbs(listedNames) && unknownRejected;',
    'process.stdout.write(`\\n${nonce}:${JSON.stringify({ ok, listedNames, loadedModules, unknownRejected })}\\n`);',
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

/** 尽力清理并返回是否已清干净：Windows 上句柄未释放会 EBUSY，重试几次；清理失败不抛，免得盖住原始错误。 */
function removePathQuietly(target) {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch { /* 清理失败不掩盖原始错误 */ }
  return !existsSync(target);
}

/**
 * 沿给定目录的完整祖先链（含自身；字面路径未命中时再沿 realpath 链）核验 node_modules，返回命中目录，未命中返回 null。
 * TMPDIR 若落在含 node_modules 的祖先目录树下，隔离冒烟会被隐式依赖掩盖，必须 Fail-Closed。
 */
export function findNodeModulesInAncestors(startDir, { exists = existsSync } = {}) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (exists(path.join(dir, 'node_modules'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // TMPDIR 常是指向别处的软链，字面路径的祖先链查不全，再沿真实路径走一遍
  if (exists === existsSync) {
    try {
      const real = realpathSync(path.resolve(startDir));
      if (real !== path.resolve(startDir)) return findNodeModulesInAncestors(real);
    } catch { /* 起点不存在时按未命中处理 */ }
  }
  return null;
}

/**
 * 解析 npm CLI 入口（npm-cli.js），统一经 process.execPath 直跑：Windows 上直接启动 npm 批处理入口或经 shell 启动
 * 会在 Node 22+ 抛 EINVAL 且有注入面。查找顺序：npm_execpath（仅收绝对路径、非选项、常规文件）→ 随 Node 捆绑的标准布局；找不到返回 null。
 */
export function resolveNpmCliJs({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  exists = existsSync,
  stat = statSync,
} = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const dirs = [pathMod.dirname(execPath)];
  if (exists === existsSync) {
    try {
      const realDir = pathMod.dirname(realpathSync(execPath));
      if (!dirs.includes(realDir)) dirs.push(realDir);
    } catch { /* execPath 不存在时忽略，继续回退 */ }
  }
  // npm_execpath 会原样传给 node 当脚本路径：相对路径会落到被测仓库的 CWD，- 开头会被当成 node 选项，目录也不是可执行脚本
  const execpath = env.npm_execpath;
  const execpathUsable = typeof execpath === 'string' && pathMod.isAbsolute(execpath) && !execpath.startsWith('-')
    && /(?:^|[\\/])npm-cli\.js$/i.test(execpath);
  const isRegularFile = (p) => {
    try {
      return stat(p).isFile();
    } catch {
      return false;
    }
  };
  const candidates = [
    ...(execpathUsable ? [execpath] : []),
    ...dirs.flatMap((dir) => [
      pathMod.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      pathMod.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ]),
  ];
  for (const p of candidates) {
    if (exists(p) && isRegularFile(p)) return p;
  }
  return null;
}

/** 隔离冒烟与 npm pack 子进程的环境：清空 NODE_PATH，并大小写无关摘掉 NODE_OPTIONS（--import / --require 预加载会穿透隔离）。 */
function buildIsolatedEnv() {
  const childEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === 'NODE_OPTIONS') delete childEnv[key];
  }
  return childEnv;
}

/** 端到端执行 npm pack 干跑 + 空白目录解包 + 零依赖 5-MCP 冒烟验证。 */
export function smokePackedPackages({ root = DEFAULT_ROOT, smokeModules = null, onTempDir = null } = {}) {
  const absRoot = path.resolve(root);
  const pkgJsonPath = path.join(absRoot, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    throw new CliError('usage.bad-argument', `找不到 package.json：${absRoot}`, '通过 --root 指向仓库根目录');
  }
  const reuseRules = loadReuseRules(absRoot);
  const beforeTarballs = listRootTarballs(absRoot);
  const workDir = mkdtempSync(path.join(tmpdir(), 'bm-smoke-'));
  let data;
  let tempDirCleaned;
  try {
    onTempDir?.(workDir);
    const packDir = path.join(workDir, 'pack');
    const extractDir = path.join(workDir, 'extract');
    mkdirSync(packDir, { recursive: true });
    mkdirSync(extractDir, { recursive: true });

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
      { cwd: absRoot, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: buildIsolatedEnv() },
    );
    const leakedRootTarballs = [...listRootTarballs(absRoot)].filter((name) => !beforeTarballs.has(name));
    // 无论 pack 成败，先清掉 npm pack 落在仓库根目录的压缩包
    for (const name of leakedRootTarballs) removePathQuietly(path.join(absRoot, name));
    if (packRun.error || packRun.status !== 0) {
      const detail = (packRun.stderr || packRun.stdout || packRun.error?.message || 'unknown error').trim();
      throw new CliError('contract.pack-failed', `npm pack 失败：${detail}`, '检查 package.json 的 files 白名单与 npm 环境');
    }
    if (leakedRootTarballs.length > 0) {
      throw new CliError('contract.pack-root-leak', `npm pack 在仓库根目录残留压缩包（已清理）：${leakedRootTarballs.join(', ')}`);
    }

    let packList;
    try {
      packList = JSON.parse(packRun.stdout);
    } catch (error) {
      throw new CliError('contract.pack-json-invalid', `npm pack --json 输出不可解析：${error.message}`);
    }
    const meta = Array.isArray(packList) && packList.length === 1 ? packList[0] : null;
    if (!meta || typeof meta.filename !== 'string' || !Array.isArray(meta.files)) {
      throw new CliError('contract.pack-json-invalid', 'npm pack --json 应恰有 1 个包，且含 filename 与 files 清单');
    }
    // filename 必须是 packDir 内的纯文件名：防 ../ 或绝对路径把解包源指向别处
    const tgzPath = path.resolve(packDir, meta.filename);
    if (/[\\/]/.test(meta.filename) || path.dirname(tgzPath) !== path.resolve(packDir)) {
      throw new CliError('contract.pack-json-invalid', `npm pack --json 的 filename 必须是纯文件名：${meta.filename}`);
    }
    if (!existsSync(tgzPath)) {
      throw new CliError('contract.pack-missing-tgz', `打包产物不存在：${meta.filename}`);
    }

    const tarRun = spawnSync('tar', ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8', timeout: 60_000 });
    if (tarRun.error || tarRun.status !== 0) {
      throw new CliError('contract.tar-extract-failed', `解包失败：${(tarRun.stderr || tarRun.error?.message || '').trim()}`);
    }

    const extractPackageDir = path.join(extractDir, 'package');
    let rootStat = null;
    try {
      rootStat = lstatSync(extractPackageDir);
    } catch { /* 不存在时按布局错误处理 */ }
    // 用 lstat：package/ 若是符号链接（指回仓库或别处），后续核验与冒烟读的就不是发行包
    if (!rootStat?.isDirectory()) {
      throw new CliError('contract.tar-layout', '解包目录缺少标准 package/ 根目录，或它是符号链接 / 非目录');
    }
    const nodeModulesAncestor = findNodeModulesInAncestors(extractPackageDir);
    if (nodeModulesAncestor) {
      throw new CliError(
        'contract.isolation-broken',
        `隔离解包目录的祖先链包含 node_modules：${nodeModulesAncestor}`,
        '确保 TMPDIR 不落在含 node_modules 的祖先目录树下，否则隐式依赖会掩盖幻影依赖判定',
      );
    }

    const declaredPaths = meta.files.map((item) => (item && typeof item.path === 'string' ? item.path : ''));
    const audit = validatePackedFiles(declaredPaths, { extractPackageDir, reuseRules });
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
    // 显式传入的冒烟模块必须都在包内（不静默跳过）；默认清单允许缺项
    const explicit = smokeModules !== null;
    const wanted = explicit ? smokeModules : DEFAULT_SMOKE_MODULES;
    if (explicit && (!Array.isArray(wanted) || wanted.some((rel) => typeof rel !== 'string' || !rel))) {
      throw new CliError('usage.bad-argument', 'smokeModules 必须是由包相对路径组成的字符串数组');
    }
    const missing = wanted.filter((rel) => !existsSync(path.join(extractPackageDir, rel)));
    if (explicit && missing.length > 0) {
      throw new CliError('contract.pack-missing-smoke-module', `显式指定的冒烟模块不在发行包内：${missing.join('、')}`, '收紧 package.json 的 files 白名单或修正 smokeModules');
    }
    const smokeImportModules = [...new Set([...wanted.filter((rel) => !missing.includes(rel)), MCP_ENTRY])];

    // 结果走 nonce 帧：被测模块往 stdout 打印的任何内容（含伪造的 {"ok":true}）都不参与判定
    const nonce = randomBytes(16).toString('hex');
    const marker = `${nonce}:`;
    const child = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', buildIsolatedSmokeScript(), JSON.stringify({ verbs: EXPECTED_MCP_VERBS, modules: smokeImportModules, entry: MCP_ENTRY, nonce })],
      {
        cwd: extractPackageDir,
        encoding: 'utf8',
        timeout: 60_000,
        maxBuffer: 16 * 1024 * 1024,
        env: buildIsolatedEnv(),
      },
    );
    const frames = (child.stdout || '').split(/\r?\n/).filter((line) => line.startsWith(marker));
    const stderr = (child.stderr || child.error?.message || '').trim();
    const isPhantomDep = /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/i.test(stderr);
    if (child.error || child.status !== 0) {
      throw new CliError(
        isPhantomDep ? 'contract.phantom-dependency' : 'contract.smoke-failed',
        `隔离解包冒烟失败${isPhantomDep ? '（检测到幻影依赖/缺失模块）' : ''}：${stderr || frames[0]?.slice(marker.length) || `子进程退出码 ${child.status}`}`,
        '检查 core/* 与 packages/audio/* 是否存在未打包文件或未声明第三方依赖',
      );
    }
    if (frames.length !== 1) {
      throw new CliError('contract.smoke-json-invalid', `冒烟子进程应输出恰 1 行带 nonce 的结果帧，实得 ${frames.length} 行`);
    }
    let smoke;
    try {
      smoke = JSON.parse(frames[0].slice(marker.length));
    } catch (error) {
      throw new CliError('contract.smoke-json-invalid', `冒烟子进程结果帧不可解析：${error.message}`);
    }
    // 父进程不信任子进程的 ok：形状与内容（wire 动词集合、已加载模块）在这边再核一遍
    const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
    const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && b.every((v) => a.filter((n) => n === v).length === 1);
    if (smoke?.ok !== true || smoke.unknownRejected !== true || !sameSet(smoke.listedNames, EXPECTED_MCP_VERBS) || !sameList(smoke.loadedModules, smokeImportModules)) {
      throw new CliError('contract.smoke-result-invalid', `5-MCP 冒烟结果与约定不符（形状或内容）：${frames[0].slice(marker.length)}`);
    }

    data = {
      packageName: meta.name,
      packageVersion: meta.version,
      tarballFile: meta.filename,
      tarballBytes: meta.size,
      unpackedBytes: meta.unpackedSize,
      packedFileCount: declaredPaths.length,
      forbiddenCount: 0,
      zeroPhantomDeps: true,
      verifiedVerbs: smoke.listedNames,
      loadedModules: smoke.loadedModules,
      unknownToolRejected: smoke.unknownRejected,
    };
  } finally {
    tempDirCleaned = removePathQuietly(workDir);
  }
  return { ...data, tempDirCleaned };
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
      for (const dir of tempDirs) removePathQuietly(dir);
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
