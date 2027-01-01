// 北冥引擎 · 发布包干跑与离线空白目录冒烟门禁：npm pack 干跑 → 清单与落盘文件双向核验（许可以 REUSE.toml 为单源真值）
// → 独立空白临时目录解包 → 八动词 MCP 冒烟（零幻影依赖）；--install 再真装一遍，照使用者的步骤把一支片从新建做到出正式版。Windows 上统一经 process.execPath 直跑 npm-cli.js（Node 22+ EINVAL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { headerInfo, licenseIds, parseReuseToml } from './compliance/lib/reuse.mjs';
import { CliError, defineCommand, EXIT, isMain, runCli } from '../core/foundation/cli.mjs';
import { tarBin } from '../engine/native/install.mjs';
import { BRIEF_SECTIONS } from '../engine/production/brief.js';
import { readFilmDocument } from '../core/foundation/film-json.mjs';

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

// 装包冒烟全量阶段清单（唯一权威定义）与无损分片映射：
// 不传 --part 时按原顺序串行跑完全部阶段；传入 --part 时仅跑对应分片，所有分片的并集必须与全量阶段严格 1:1 守恒（零漏、零重）。
export const INSTALL_SMOKE_PHASES = Object.freeze([
  'cli-and-help',
  'c-previs',
  'c-final',
  'routes-abd-and-stats',
  'mcp-connect',
]);

export const INSTALL_SMOKE_PART_PHASES = Object.freeze({
  'c-final': Object.freeze(['c-final']),
  'c-previs': Object.freeze(['c-previs']),
  'cli-abd-mcp': Object.freeze(['cli-and-help', 'routes-abd-and-stats', 'mcp-connect']),
});

export const INSTALL_SMOKE_PARTS = Object.freeze(Object.keys(INSTALL_SMOKE_PART_PHASES));

/** 校验并解析 --part：未传返回全量阶段；传入空串、原型键或未知分片一律 Fail-Closed 抛 usage.bad-argument（退出码 2）。 */
export function resolveInstallSmokePart(part) {
  if (part === undefined || part === null) {
    return { part: null, phases: INSTALL_SMOKE_PHASES };
  }
  if (typeof part !== 'string' || !Object.hasOwn(INSTALL_SMOKE_PART_PHASES, part)) {
    throw new CliError(
      'usage.bad-argument',
      `非法 --part 值：${JSON.stringify(part)}（仅允许：${INSTALL_SMOKE_PARTS.join('、')}）`,
      `不传 --part 时默认跑全量；分片模式请传 --part ${INSTALL_SMOKE_PARTS.join(' | ')}`,
    );
  }
  return { part, phases: INSTALL_SMOKE_PART_PHASES[part] };
}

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
  // beiming-for3D 仅允许打包已归 MIT 的运行时四目录（bin / lib / wasm / grammar），其余源码与研究目录一律拦截
  'packages/for3d/crates/',
  'packages/for3d/tests/',
  'packages/for3d/bench/',
  'packages/for3d/research/',
  'packages/for3d/assets/',
  'packages/for3d/docs/',
  'packages/for3d/notebooks/',
  'packages/for3d/contribute/',
  'packages/for3d/sandbox/',
  'packages/for3d/scripts/',
  'packages/for3d/target/',
  'tests/',
  'evals/',
  'lab/',
  'audio/',
  // 只给维护者用的工具：仓库检查、评测、基线与金标准、夜间任务、合规扫描、CI 辅助
  'tools/repo-check/',
  'tools/eval/',
  'tools/baseline/',
  'tools/nightly/',
  'tools/compliance/',
  'tools/ci/',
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
  /(?:[._-](?:test|spec))\.(?!md$)[^/]+$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
]);

// 非测试的正式运行时文件（文件名恰好以 -spec.* 结尾，仍须通过路径安全、许可与泄露检查）。
const ALLOWED_RUNTIME_SPEC_FILES = new Set([
  'core/kernel/director-spec.mjs',
  'core/kernel/director-spec.schema.json',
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
  const spdxTag = ['SPDX', 'License', 'Identifier'].join('-');
  const closedRepo = new RegExp(
    `github\\.com/[^/\\s]+/[^/\\s]*-(?:private|closed|internal|enterprise|commercial)\\b|beiming-(?:private|closed|internal|enterprise|commercial|pro)\\b|${spdxTag}:\\s*(?:LicenseRef-Proprietary|UNLICENSED|Proprietary)|${'PROPRIETARY'} AND ${'CONFIDENTIAL'}`,
    'gi',
  );
  const coreRepoEnv = new RegExp(`\\b${'BEIMING'}_${'CORE'}_${'REPO'}\\b`, 'g');
  return [
    { rule: 'host-path', re: unixHome },
    { rule: 'host-path-win', re: winDrive },
    { rule: 'private-or-proprietary', re: closedRepo },
    { rule: 'private-repo-var', re: coreRepoEnv },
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
  const badPattern = ALLOWED_RUNTIME_SPEC_FILES.has(rel)
    ? null
    : FORBIDDEN_FILE_PATTERNS.find((re) => re.test(rel));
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
      // 放在默认 MIT 目录里、文件头自己声明了别的许可（如 FSL、保留权利）的文件，按文件头拦下
      const declared = headerInfo(text).licenses.flatMap(licenseIds).filter((id) => !PACK_LICENSE_ALLOWLIST.has(id));
      if (declared.length) {
        violations.push({ rule: 'header-license', file: entry.rel, message: `文件头声明了非宽松许可（${declared.join('、')}），不能进 MIT 发行包：${entry.rel}` });
      }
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
    'const server = mcp.createV4McpServer();',
    'const serverNames = [...server.tools.map((t) => t.name)];',
    "const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });",
    "const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });",
    'const listedNames = (listRes?.result?.tools ?? []).map((t) => t.name);',
    "const unknownRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paint-approve', arguments: {} } });",
    '// 长度相等且每个动词恰好出现一次：与八动词双向集合相等且无重复',
    'const matchesVerbs = (names) => names.length === verbs.length && verbs.every((v) => names.filter((n) => n === v).length === 1);',
    'const unknownRejected = Boolean(unknownRes?.error || unknownRes?.result?.isError);',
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

/**
 * 隔离冒烟与 npm pack 子进程的环境：清空 NODE_PATH，并大小写无关摘掉 NODE_OPTIONS（--import / --require 预加载会穿透隔离）
 * 和 PYTHONDONTWRITEBYTECODE（使用者的机器上一般没设，留着会盖住「命令往安装目录里写缓存」）。
 */
function buildIsolatedEnv() {
  const childEnv = { ...process.env, NODE_PATH: '' };
  for (const key of Object.keys(childEnv)) {
    if (['NODE_OPTIONS', 'PYTHONDONTWRITEBYTECODE'].includes(key.toUpperCase())) delete childEnv[key];
  }
  return childEnv;
}

/** 端到端执行 npm pack 干跑 + 空白目录解包 + 零依赖八动词 MCP 冒烟验证。 */
export function smokePackedPackages({ root = DEFAULT_ROOT, smokeModules = null, onTempDir = null, keepTarballIn = null } = {}) {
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

    const tarRun = spawnSync(tarBin(), ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8', timeout: 60_000 });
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
      throw new CliError('contract.smoke-result-invalid', `八动词 MCP 冒烟结果与约定不符（形状或内容）：${frames[0].slice(marker.length)}`);
    }

    // 装包冒烟要用这个包：清理前挪到调用方给的目录
    if (keepTarballIn) renameSync(tgzPath, path.join(keepTarballIn, meta.filename));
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

// 装包冒烟用的最小影片文档与作品模块，照 tests/tools/eight-verb-render.test.mjs 开头的 SPEC 与 MODULE
const SMOKE_MODULE = `export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x10233f);
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 50);
  camera.position.set(0, 0, 4);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshBasicNodeMaterial({ color: 0xff7a1a }));
  scene.add(mesh);
  return { render(f) { mesh.rotation.set(f * 0.11, f * 0.17, 0); renderer.render(scene, camera); } };
}
`;
const SMOKE_SHOT = { id: 's01', in: 0, out: 12, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] };
const SMOKE_SPEC = { irVersion: '1.0', seed: 0, output: { size: [320, 180], fps: '24/1', frames: 12 }, shots: [SMOKE_SHOT] };

const listTree = (dir) => (existsSync(dir) ? collectFilesRecursively(dir).map((e) => e.rel).sort() : []);
const hasTool = (bin) => spawnSync(bin, ['-version'], { windowsHide: true, timeout: 30_000 }).error?.code !== 'ENOENT';

/** 经标准输入输出说 MCP：一行一条 JSON-RPC，按 id 等回复。 */
function mcpSession(child) {
  let buffer = '';
  const waiting = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  let id = 0;
  const request = (method, params, timeoutMs = 120_000) => new Promise((resolve, reject) => {
    const my = ++id;
    const timer = setTimeout(() => { waiting.delete(my); reject(new Error(`MCP ${method} ${timeoutMs}ms 没有回复`)); }, timeoutMs);
    waiting.set(my, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: my, method, params })}\n`);
  });
  const call = async (name, args, timeoutMs) => {
    const msg = await request('tools/call', { name, arguments: args }, timeoutMs);
    if (msg.error) throw new Error(`MCP ${name} 出错：${JSON.stringify(msg.error)}`);
    return JSON.parse(msg.result.content[0].text);
  };
  return { request, call };
}

/** 把新建作品的需求和镜头说明写好：没写好，小样和正片都不出。 */
function writeUp(dir) {
  writeFileSync(path.join(dir, 'brief.md'), BRIEF_SECTIONS.map((s) => `## ${s.title}\n\n装包测试用的短片，内容照模版来。\n`).join('\n'));
  const filmFile = path.join(dir, 'film.json');
  const { value: film } = readFilmDocument(filmFile);
  film.shots.forEach((s, i) => { s.purpose = `第 ${i + 1} 镜照模版的画面走完，片名要看得清`; });
  writeFileSync(filmFile, `${JSON.stringify(film, null, 2)}\n`);
}

/** 照使用者的步骤做片。文件夹名带中文和空格：Windows 上最容易坏的写法。任何一步不对都经 step 抛错。 */
async function makeFilms({ step, said, beiming, dir, phaseSet }) {
  mkdirSync(dir);
  const run = (args, cwd = dir) => beiming(args, { cwd, timeout: 1_500_000 });
  const ok = async (name, args, cwd) => { const r = await run(args, cwd); step(name, r.status === 0, said(r)); return r; };
  const film = (name) => path.join(dir, 'films', name);
  const title = '装包·Vol.2 冒烟';   // 间隔号、字母、数字、空格都带上：片名常见，字体和版式容易在这里出错
  /** 看一遍片：两遍答卷都照材料填成「看见了、都对」。真做片时，这一步要另找一个没参与制作的代理来答。 */
  const watch = async (what) => {
    const { run: runId } = JSON.parse((await ok(`${what}打包看片材料`, ['film', 'review', 'watch', 'films/smoke-c', '--json'])).stdout).data;
    for (const [stage, nth] of [['first', '第一遍'], ['second', '第二遍']]) {
      const state = JSON.parse(readFileSync(path.join(film('smoke-c'), 'out', runId, 'work', 'watch.json'), 'utf8'));
      const file = path.join(dir, state.dir, stage, 'answers.json');
      const answers = JSON.parse(readFileSync(file, 'utf8'));
      if (stage === 'first') {
        Object.assign(answers, { watcher: '装包测试', retell: '墨线在纸上走，写出片名，盖印收尾' });
        for (const shot of answers.shots) {
          shot.sees = '墨线在纸上走';
          for (const image of state.images) if (image.shot === shot.id) shot.codes[image.file] = image.code;
        }
      } else {
        for (const shot of answers.shots) for (const q of Object.keys(shot.answers)) shot.answers[q] = '是';
        answers.verdict = '可以给人看';
      }
      writeFileSync(file, JSON.stringify(answers));
      await ok(`${what}收下${nth}答卷`, ['film', 'review', 'answer', 'films/smoke-c', '--file', path.relative(dir, file)]);
    }
  };

  await ok('beiming setup 建做片目录', ['setup']);
  const rerun = await run(['setup', '--json']);
  step('再跑一次 setup：渲染程序也管到，已经有的不重装', rerun.status === 0 && /^engine skipped，browser skipped，python skipped，git skipped，renderer (skipped|missing)$/.test(JSON.parse(rerun.stdout).steps.map((s) => `${s.id} ${s.status}`).join('，')), said(rerun));   // 这一版还没发布时下不到渲染程序，是 missing
  await ok('做片目录里体检 C 路线合格', ['doctor', '--route', 'c']);

  const runCPrevis = phaseSet.has('c-previs');
  const runCFinal = phaseSet.has('c-final');
  const runRoutesAbd = phaseSet.has('routes-abd-and-stats');
  const final = ['film', 'build', 'films/smoke-c', '--final'];
  let smokeCCreated = false;
  let runId = null;
  let output = null;

  if (runCPrevis) {
    await ok('C 路线新建', ['new', 'c', 'smoke-c', '--title', title]);
    smokeCCreated = true;
    await ok('C 路线检查', ['film', 'check', 'films/smoke-c']);
    await ok('人在作品文件夹里，路径写「.」', ['film', 'status', '.'], film('smoke-c'));
    const early = await run(final);
    step('需求和镜头说明没写就出正式版：被拒绝，说要写哪几处', early.status === 4 && /brief\.md/.test(early.stderr) && /purpose/.test(early.stderr), said(early));
    writeUp(film('smoke-c'));
    await ok('C 路线出样张', ['film', 'stills', 'films/smoke-c']);
    const unseen = await run(final);
    step('样张没给人看就出正式版：被拒绝，说怎么记', unseen.status === 4 && /beiming film review approve look/.test(unseen.stderr), said(unseen));
    await ok('记下样张的认可', ['film', 'review', 'approve', 'look', 'films/smoke-c', '--quote', '装包测试：颜色可以', '--source', '装包测试', '--reviewer', '装包测试']);
    await ok('C 路线出小样', ['film', 'animatic', 'films/smoke-c']);
    await watch('小样');
  }

  if (runCFinal) {
    if (!smokeCCreated) {
      await ok('C 路线新建', ['new', 'c', 'smoke-c', '--title', title]);
      smokeCCreated = true;
      writeUp(film('smoke-c'));
      // 保留正常看片流程（approve look + 仅豁免 animatic，避免双豁免切入 direct=true 跳过 watch 语义）；
      // 完整 animatic 与拒出防线由 c-previs 分片独立实测
      await ok('C 路线出样张', ['film', 'stills', 'films/smoke-c']);
      await ok('记下样张的认可', ['film', 'review', 'approve', 'look', 'films/smoke-c', '--quote', '装包测试：颜色可以', '--source', '装包测试', '--reviewer', '装包测试']);
      await ok('记下小样的分片豁免', [
        'film', 'review', 'waive', 'animatic', 'films/smoke-c',
        '--reason', '装包测试分片并行：小样与两遍答卷由 c-previs 分片独立实测',
        '--quote', '装包测试：分片直接出正式版',
        '--source', '装包测试',
        '--reviewer', '装包测试',
      ]);
    }
    await ok('C 路线出正式版', final);
    runId = readFileSync(path.join(film('smoke-c'), 'out', 'latest'), 'utf8').trim();
    const summary = JSON.parse(readFileSync(path.join(film('smoke-c'), 'review', 'runs', `${runId}.json`), 'utf8'));
    output = summary.output;
    const master = createHash('sha256').update(readFileSync(path.join(film('smoke-c'), 'out', runId, summary.output.file))).digest('hex');
    step('正式版自动留下摘要，机器检查通过，指纹和成片一致',
      summary.qa.status === 'passed' && summary.output.width === 1920 && summary.output.height === 1080 && summary.output.sha256 === master, summary);
    const again = await run(final);
    step('上一版没人看过就重出：被拒绝，说怎么看片', again.status === 4 && /还没有人看过/.test(again.stderr) && /beiming film review watch/.test(again.stderr), said(again));
    await watch('正式版');
    step('送审页写着谁看过这一版', readFileSync(path.join(film('smoke-c'), 'out', runId, 'player.html'), 'utf8').includes('装包测试看过这一版'));
    await ok('看过片就能重出', final);
  }

  if (runRoutesAbd) {
    // 另外三条路线：A 出一支小画幅的；B、D 的渲染程序不随包，检查要说清缺什么、怎么补
    await ok('A 路线新建（取共享图）', ['new', 'a', 'smoke-a', '--title', title]);
    await ok('取一张模版没用到的共享图，不带选项', ['plates', 'fetch', 'river']);
    await ok('A 路线取字体', ['fonts', 'fetch', '--only', 'ma-shan-zheng,noto-sans-sc']);
    await ok('A 路线生成字体子集', ['fonts', 'subset', 'films/smoke-a']);
    writeUp(film('smoke-a'));
    await ok('A 路线出小画幅', ['film', 'build', 'films/smoke-a', '--size', '384x216']);
    await ok('B 路线新建（取共享图）', ['new', 'b', 'smoke-b', '--title', title]);
    await ok('B 路线备素材', ['b', 'prepare', 'films/smoke-b']);
    await ok('D 路线新建', ['new', 'd', 'smoke-d', '--title', title]);
    for (const [name, variable] of [['smoke-b', 'R3D_BIN'], ['smoke-d', 'BEIMING_PT_BIN']]) {
      const r = await run(['film', 'check', `films/${name}`]);
      step(`${name}：检查通过，或只差渲染程序并说了怎么补`, r.status === 0 || (r.status === 3 && r.stderr.includes(variable)), said(r));
      if (name === 'smoke-d') step('smoke-d：检查认得片名字体，片名的字都有', r.stdout.includes('片名的字都有'), r.stdout.trim().slice(-600));
    }

    if (!smokeCCreated) {
      await ok('C 路线新建', ['new', 'c', 'smoke-c', '--title', title]);
    }
    const stats = JSON.parse((await ok('全部作品汇成一张表', ['film', 'stats', '--json'])).stdout);
    const listed = JSON.stringify(stats.data);
    step('表里有四部作品', ['smoke-a', 'smoke-b', 'smoke-c', 'smoke-d'].every((n) => listed.includes(n)), stats.data);
  }
  return { runId, output };
}

function listSharedImagePaths(sourceRoot) {
  const lock = JSON.parse(readFileSync(path.join(sourceRoot, 'engine/assets/assets.lock.json'), 'utf8'));
  const plates = Object.entries(lock.assets ?? {}).filter(([id]) => id.startsWith('plate:')).flatMap(([, a]) => Object.keys(a.files ?? {}));
  const style = JSON.parse(readFileSync(path.join(sourceRoot, 'engine/style/beiming-original.v1.json'), 'utf8'));
  const baselines = (style.baselines ?? []).map((b) => b.file);
  return new Set([...plates, ...baselines]);
}

/** 启动仅绑定 127.0.0.1 的临时共享图镜像，只服务仓库登记清单内的文件并阻断路径穿越/符号链接逃逸。 */
export async function startSharedImagesMirror(sourceRoot = DEFAULT_ROOT) {
  const absRoot = path.resolve(sourceRoot);
  const realRoot = realpathSync(absRoot);
  const allowed = listSharedImagePaths(absRoot);
  const requests = [];
  const server = http.createServer((req, res) => {
    const finish = (status, body = '') => {
      requests.push({ method: req.method, path: req.url, status });
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') { finish(405, 'method not allowed'); return; }
    let rel;
    try {
      const rawUrl = String(req.url ?? '/');
      const rawPath = rawUrl.split(/[?#]/, 1)[0];
      const decodedRaw = decodeURIComponent(rawPath);
      if (
        !decodedRaw.startsWith('/')
        || decodedRaw.startsWith('//')
        || decodedRaw.includes('\0')
        || decodedRaw.includes('\\')
        || decodedRaw.slice(1).split('/').some((seg) => !seg || seg === '.' || seg === '..')
      ) {
        finish(403, 'forbidden');
        return;
      }
      rel = decodedRaw.slice(1);
    } catch {
      finish(400, 'bad request');
      return;
    }
    if (!allowed.has(rel)) { finish(404, 'not found'); return; }
    const target = path.resolve(absRoot, ...rel.split('/'));
    if (!existsSync(target)) { finish(404, 'not found'); return; }
    let realTarget;
    try {
      realTarget = realpathSync(target);
    } catch {
      finish(404, 'not found');
      return;
    }
    const relCheck = path.relative(realRoot, realTarget);
    if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck) || !statSync(realTarget).isFile()) {
      finish(403, 'forbidden');
      return;
    }
    const buf = readFileSync(realTarget);
    requests.push({ method: req.method, path: `/${rel}`, status: 200 });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () => new Promise((resolve, reject) => {
    server.closeAllConnections?.();
    server.close((err) => (err ? reject(err) : resolve()));
  });
  return { url, requests, allowed, close };
}

/**
 * 装包冒烟：把打出来的包装进系统临时目录下的空目录，另建使用者的工作目录与 BEIMING_HOME，按使用者的用法敲 beiming：
 * 体检与能力清单 → 普通文件夹里的提示 → beiming setup → 四条路线新建与检查 → C 照看片流程出正式版、再出一版、汇总（没走到的步骤要被拒绝）→ A 出小画幅 → 经 mcp connect 出片。
 * 经 mcp connect 出片要显卡（beiming-webgpu）：没有时记进 skipped，不算通过；webgpu: false 时不跑，也记进 skipped（allowed）。
 * 只有软件渲染的机器自己设 BEIMING_GPU=software-ok 放行。
 */
export async function installSmoke({ tgzPath, packageName, npmCliJs, baseDir, log, webgpu: withWebgpu = true, root = DEFAULT_ROOT, part = null }) {
  const { part: resolvedPart, phases } = resolveInstallSmokePart(part);
  const phaseSet = new Set(phases);
  const prefix = path.join(baseDir, 'prefix');
  const work = path.join(baseDir, 'work');
  const home = path.join(baseDir, 'home');
  for (const d of [prefix, work]) mkdirSync(d, { recursive: true });
  mkdirSync(home, { mode: 0o700 }); // 和 mcp connect 自己建的权限一样，体检的 perm.home 按它判
  writeFileSync(path.join(prefix, 'package.json'), '{ "name": "beiming-smoke-prefix", "private": true }\n');
  const steps = [];
  const skipped = [];
  const step = (name, ok, detail) => {
    steps.push({ step: name, ok, detail });
    log.info(`  ${ok ? '通过' : '没过'}  ${name}`); // 做一步打一步：超时被掐断或中途失败时，日志里看得出停在哪
    if (!ok) throw new CliError('contract.install-smoke-failed', `装包冒烟「${name}」没通过：${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, { data: { part: resolvedPart, phases: [...phases], steps, skipped } });
  };

  // 只下载包自己声明的依赖；--ignore-scripts：不跑依赖的安装脚本
  const install = spawnSync(process.execPath, [npmCliJs, 'install', tgzPath, '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'],
    { cwd: prefix, encoding: 'utf8', timeout: 900_000, maxBuffer: 64 * 1024 * 1024, env: buildIsolatedEnv() });
  step('npm install <包>', install.status === 0, (install.stderr || install.error?.message || '').trim().split('\n').slice(-3).join(' '));
  const pkgDir = path.join(prefix, 'node_modules', packageName);
  const cli = path.join(pkgDir, 'tools', 'cli.mjs');
  step('装出来的 beiming 入口', existsSync(cli), cli);
  const pkgBefore = listTree(pkgDir);
  const mirror = await startSharedImagesMirror(root);
  const env = { ...buildIsolatedEnv(), BEIMING_HOME: home, BEIMING_PLATES_MIRROR: mirror.url };
  // 异步 spawn：避免阻塞本进程事件循环，确保同进程 127.0.0.1 共享图镜像能及时响应子进程请求。
  const beiming = (args, { cwd = work, timeout = 180_000 } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let error;
    let settled = false;
    const finish = (status) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ status, stdout, stderr, error }); } };
    const timer = setTimeout(() => { error = new Error(`超时 ${timeout}ms`); child.kill('SIGKILL'); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { error = err; finish(null); });
    child.on('close', (code) => finish(code));
  });
  const said = (r) => ({ exitCode: r.status, stderr: String(r.stderr || r.error?.message || '').trim().slice(-600) });

  try {
  let doctor = null;
  let report = null;
  let failedRequired = [];
  let webgpu = null;

  if (phaseSet.has('cli-and-help')) {
    doctor = await beiming(['doctor', '--json']);
    try { report = JSON.parse(doctor.stdout); } catch { /* 下面判失败 */ }
    failedRequired = (report?.checks ?? []).filter((c) => c.required && c.status === 'fail').map((c) => c.id);
    step('beiming doctor --json 跑完', Boolean(report) && [0, 3].includes(doctor.status), { exitCode: doctor.status, failedRequired, stderr: doctor.stderr.trim().slice(-300) });
    // 锁文件、浏览器、Python 环境、仓库字体在做片目录或仓库检出里才有；在普通文件夹里报它们不合格，给的修法（beiming setup、git checkout、npm ci、换地方检出）在包里做不了。
    // 按修法的文字判，不照抄体检里那张跳过表：表漏了一项时这里才看得出来
    const checkoutOnly = (report?.checks ?? []).filter((c) => c.required && c.status === 'fail' && /beiming setup|git checkout|npm ci|检出/.test(c.fix ?? '')).map((c) => c.id);
    step('普通文件夹里 beiming doctor 不把做片目录才有的项报成不合格', checkoutOnly.length === 0, checkoutOnly);

    const capsRun = await beiming(['capabilities', '--json']);
    let caps = null;
    try { caps = JSON.parse(capsRun.stdout); } catch { /* 下面判失败 */ }
    webgpu = caps?.backends?.find((b) => b.id === 'beiming-webgpu');
    step('beiming capabilities --json 跑完', capsRun.status === 0 && Boolean(caps), { exitCode: capsRun.status, webgpuAvailable: webgpu?.available ?? null });

    // 帮助里列为装好能用的每一条都要起得来：从装出来的那份表里取名单，不在这里另抄一份
    // （入口顶层读了一个没打进包的文件时，连 --help 都会崩；只验 doctor 和 capabilities 验不出来）
    const { packagedCommands } = await import(pathToFileURL(cli).href);
    const helpFailed = [];
    for (const name of packagedCommands()) {
      const r = await beiming([...name.split(' '), '--help']);
      if (r.status !== 0) helpFailed.push({ command: name, exitCode: r.status, stderr: String(r.stderr).trim().slice(-300) });
    }
    step('装好能用的每条子命令 --help 都正常退出', packagedCommands().length > 0 && helpFailed.length === 0, helpFailed);
    const pluginList = await beiming(['plugin', 'list', '--json']);
    let listed = null;
    try { listed = JSON.parse(pluginList.stdout); } catch { /* 下面判失败 */ }
    step('beiming plugin list --json 跑完', pluginList.status === 0 && Array.isArray(listed?.data?.plugins), { exitCode: pluginList.status, stderr: pluginList.stderr.trim().slice(-300) });

    // --help 在入口就返回，验不到命令自己的代码；再走几条真干活但无副作用的：mcp setup 预演双条目、内置 for3d 与 install r3d 干跑
    const setup = await beiming(['mcp', 'setup', 'claude']);
    step(
      'beiming mcp setup claude 只打印要执行的双条目命令',
      setup.status === 0 && /claude mcp add .*beiming mcp connect/.test(setup.stdout) && /claude mcp add .*beiming for3d mcp/.test(setup.stdout),
      { exitCode: setup.status, stderr: setup.stderr.trim().slice(-300) },
    );
    const for3dVer = await beiming(['for3d', '--version']);
    step('beiming for3d --version 跑完', for3dVer.status === 0 && /beiming-for3d\s+\d+\.\d+/.test(for3dVer.stdout), { exitCode: for3dVer.status, stdout: for3dVer.stdout.trim(), stderr: for3dVer.stderr.trim().slice(-300) });
    const installDry = await beiming(['install', 'r3d', '--dry-run', '--json']);
    let installPlan = null;
    try { installPlan = JSON.parse(installDry.stdout); } catch { /* 下面判失败 */ }
    step(
      'beiming install r3d --dry-run --json 跑完',
      installDry.status === 0 && installPlan?.ok === true && ['dry-run', 'pending-release', 'cached'].includes(installPlan?.data?.status) && installPlan?.data?.dryRun === true,
      { exitCode: installDry.status, status: installPlan?.data?.status, stderr: installDry.stderr.trim().slice(-300) },
    );

    const refused = await beiming(['new', 'c', 'smoke']);
    step('普通文件夹里 beiming new 说先运行 beiming setup，不写文件', refused.status === 3 && /beiming setup/.test(refused.stderr) && listTree(work).length === 0, said(refused));
  }

  let filmSteps = null;
  if (phaseSet.has('c-previs') || phaseSet.has('c-final') || phaseSet.has('routes-abd-and-stats')) {
    filmSteps = await makeFilms({ step, said, beiming, dir: path.join(baseDir, '我的 片子'), phaseSet });
  }
  if (phaseSet.has('routes-abd-and-stats')) {
    const mirrorHits = mirror.requests.filter((r) => r.status === 200).map((r) => r.path);
    step(
      '共享图经本机回环源取回',
      ['/assets/plates/paper.png', '/assets/plates/sky_dawn.png', '/media/shot_1.6.jpg', '/assets/plates/river.png'].every((p) => mirrorHits.includes(p)),
      { mirrorUrl: mirror.url, hitCount: mirrorHits.length, hits: mirrorHits },
    );
  }

  let video = null;
  if (phaseSet.has('mcp-connect')) {
    const doctorFailed = (id) => (report?.checks ?? []).find((c) => c.id === id && c.status === 'fail');
    const gpuFailed = doctorFailed('offscreen.gpu');
    const ffmpegFailed = doctorFailed('ffmpeg.version');
    const missing = [!webgpu?.available && `beiming-webgpu 不可用（${webgpu?.reason ?? webgpu?.status ?? '没有显卡或 Dawn'}）`,
      gpuFailed && `体检报没有可用的离屏 WebGPU 适配器（${gpuFailed.found ?? gpuFailed.fix ?? ''}）`,
      ffmpegFailed && `体检报 ffmpeg 版本不合格（${ffmpegFailed.found ?? ''}）`, !hasTool('ffmpeg') && '没有 ffmpeg', !hasTool('ffprobe') && '没有 ffprobe'].filter(Boolean);
    const child = spawn(process.execPath, [cli, 'mcp', 'connect'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
    let stopped;
    try {
      const mcp = mcpSession(child);
      const init = await mcp.request('initialize', {});
      step('beiming mcp connect 握手', Boolean(init.result?.protocolVersion), init.error ?? '');
      const opened = await mcp.call('compile', { op: 'open', id: 'smoke', spec: SMOKE_SPEC });
      step('compile（op: open）交最小影片文档', opened.rev === 1, opened);
      if (!withWebgpu || missing.length) {
        const reason = withWebgpu ? `环境不满足：${missing.join('；')}` : '指定了 --without-webgpu';
        for (const name of ['probe 试渲一帧', 'run 出片', 'job 等到结束', '成片可读']) skipped.push({ step: `经 mcp connect 出片，${name}`, reason, allowed: !withWebgpu });
      } else {
        writeFileSync(path.join(home, 'films', 'smoke', 's01.mjs'), SMOKE_MODULE);
        const probe = await mcp.call('probe', { filmId: 'smoke', shotId: 's01', frame: 6 }, 300_000);
        const png = probe.ok ? Buffer.from(String(probe.preview?.dataUrl ?? '').split(',')[1] ?? '', 'base64') : Buffer.alloc(0);
        const dims = png.length > 24 ? [png.readUInt32BE(16), png.readUInt32BE(20)] : null;
        step('probe 试渲一帧', probe.ok === true && dims?.[0] === 320 && dims?.[1] === 180 && probe.preview.flat === false, { size: dims, flat: probe.preview?.flat, error: probe.error });
        const run = await mcp.call('run', { filmId: 'smoke', action: 'render' }, 600_000);
        step('run 出片', Boolean(run.jobId), run.error ?? run.status);
        let job;
        for (let i = 0; i < 600; i++) {
          job = (await mcp.call('job', { jobId: run.jobId })).job;
          if (!['queued', 'running'].includes(job?.status)) break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        step('job 等到结束', job?.status === 'succeeded', job?.status);
        const master = path.join(home, 'films', 'smoke', 'artifacts', run.jobId, 'master.mp4');
        const bytes = existsSync(master) ? statSync(master).size : 0;
        const probed = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', master], { encoding: 'utf8', timeout: 60_000, windowsHide: true });
        let info = null;
        try { info = JSON.parse(probed.stdout); } catch { /* 下面判失败 */ }
        const stream = info?.streams?.find((x) => x.width);
        video = { bytes, durationSec: Number(info?.format?.duration), width: stream?.width, height: stream?.height };
        step('成片可读', bytes > 0 && video.durationSec > 0 && video.width === 320 && video.height === 180, video);
      }
    } finally {
      // 关掉标准输入就该退出；15 秒没退出强制结束，下面判失败
      child.stdin.end();
      const exit = await Promise.race([closed, new Promise((r) => setTimeout(() => r(null), 15_000))]);
      if (!exit) child.kill('SIGKILL');
      let alive = true;
      try { process.kill(child.pid, 0); } catch { alive = false; }
      stopped = { exit, alive };
    }
    step('常驻进程已停', Boolean(stopped.exit) && !stopped.alive, stopped.exit ?? `15 秒没退出，已强制结束：${stderr.trim().slice(-300)}`);
  }
  step('工作目录没有多出文件', listTree(work).length === 0, listTree(work));
  step('包的安装目录没有多出文件', JSON.stringify(listTree(pkgDir)) === JSON.stringify(pkgBefore), listTree(pkgDir).filter((f) => !pkgBefore.includes(f)));
  return { part: resolvedPart, phases: [...phases], steps, skipped, video, films: filmSteps, doctor: doctor ? { exitCode: doctor.status, failedRequired } : null, webgpuAvailable: webgpu?.available ?? null };
  } finally {
    await mirror.close();
  }
}

const command = defineCommand({
  name: 'smoke-packed-packages',
  summary: '执行 npm pack 干跑、打包白名单/泄露核验与独立空白目录八动词 MCP 零幻影依赖冒烟',
  usage: [`node tools/smoke-packed-packages.mjs [--root <目录>] [--install [--part <${INSTALL_SMOKE_PARTS.join('|')}>] [--without-webgpu]] [--json]`],
  options: {
    root: { type: 'string', arg: '<目录>', describe: '待打包校验的仓库根目录（默认当前仓库根）' },
    install: { type: 'boolean', describe: '再把包装进临时空目录（会从 npm 源下载包声明的依赖），照使用者的步骤建做片目录、四条路线新建、照看片流程出一支正式版，再经 mcp connect 出片' },
    part: { type: 'string', arg: '<分片>', describe: `配合 --install 只跑指定无损分片（${INSTALL_SMOKE_PARTS.join(' | ')}）；不传默认跑全量` },
    'without-webgpu': { type: 'boolean', describe: '配合 --install：没有显卡的机器上不跑经 mcp connect 出片的几步（默认要跑，跑不了退出码 3）' },
  },
  examples: [
    'node tools/smoke-packed-packages.mjs --json',
    'node tools/smoke-packed-packages.mjs --root /path/to/repo --json',
    'node tools/smoke-packed-packages.mjs --install --json',
    'BEIMING_ANGLE=swiftshader BEIMING_GPU=software-ok node tools/smoke-packed-packages.mjs --install --part c-final --without-webgpu',
    'BEIMING_ANGLE=swiftshader BEIMING_GPU=software-ok node tools/smoke-packed-packages.mjs --install --without-webgpu   # 没有显卡的机器',
  ],
  run: async (ctx) => {
    if (ctx.opts.part !== null && ctx.opts.part !== undefined && !ctx.opts.install) {
      throw new CliError('usage.bad-argument', '--part 只能配合 --install 使用', `请加上 --install，例如：--install --part ${INSTALL_SMOKE_PARTS[0]}`);
    }
    const { part: resolvedPart } = resolveInstallSmokePart(ctx.opts.part);
    const tempDirs = new Set();
    ctx.onCleanup(() => {
      for (const dir of tempDirs) removePathQuietly(dir);
    });
    const installDir = ctx.opts.install ? mkdtempSync(path.join(tmpdir(), 'bm-install-')) : null;
    if (installDir) tempDirs.add(installDir);
    try {
      const data = smokePackedPackages({
        root: ctx.opts.root ?? DEFAULT_ROOT,
        onTempDir: (dir) => tempDirs.add(dir),
        keepTarballIn: installDir,
      });
      ctx.log.info(
        `OK ${data.packageName}@${data.packageVersion}: ${data.packedFileCount} files (${data.tarballBytes}B tgz), `
        + `0 forbidden/leaks, ${data.verifiedVerbs.length} MCP verbs verified in isolated temp dir`,
      );
      if (installDir) {
        data.install = await installSmoke({ tgzPath: path.join(installDir, data.tarballFile), packageName: data.packageName, npmCliJs: resolveNpmCliJs(), baseDir: installDir, log: ctx.log, webgpu: !ctx.opts['without-webgpu'], root: ctx.opts.root ?? DEFAULT_ROOT, part: resolvedPart });
        for (const s of data.install.skipped) ctx.log.warn(`  跳过  ${s.step}：${s.reason}`);
        // 该跑却跑不了的不算通过：退出码 3（环境不满足）
        if (data.install.skipped.some((s) => !s.allowed)) return { exitCode: EXIT.ENVIRONMENT, data };
      }
      return { exitCode: EXIT.OK, data };
    } finally {
      if (installDir) removePathQuietly(installDir);
    }
  },
});

if (isMain(import.meta.url)) runCli(command);
