// 北冥引擎 · beiming-r3d 原生实时渲染后端适配器（D21 源码树哈希锁 + 构建清单 + 二进制 Fail-Closed 校验）。
// 严禁直读 process.env；支持参数化 lockPath 与 binaryEnvKeys。源码树锁兼容 40 位 git tree 哈希与目录 SHA-256；
// 除源码树外还核验 D21 安装布局（.beiming-runtime.json 清单、share/beiming_r3d/VERSION、可执行文件与动态库 SHA-256）。
// 任何锁失配、源码树漂移或二进制缺失均以 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503) 拒放。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_R3D_ENV_KEYS = Object.freeze(['BEIMING_R3D_BIN']);
const INSTALL_MARK = '.beiming-runtime.json';
const IGNORED_DIRS = new Set(['target', 'node_modules', '.git', 'dist', '.cache']);
const SHA256_PREFIX_RE = /^sha256:([0-9a-f]{64})$/i;
const SHA256_RAW_RE = /^([0-9a-f]{64})$/i;
const GIT_SHA1_RE = /^[0-9a-f]{40}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const THEME_REL_PATH = path.join('share', 'beiming_r3d', 'engine', 'cli', 'template', 'theme.css');
const EXTERNAL_PKG_NAME = 'beiming-engine-server';
const TRUST_ANCHOR_HASH_KEYS = ['binarySha256', 'bundleSha256', 'sdkSha256', 'themeSha256'];
const HASH_CHUNK_BYTES = 1024 * 1024;
const REASON_PRIORITY = { 'not-found': 0, incomplete: 1, 'unsafe-path': 2, 'version-mismatch': 3, 'sourceTree-mismatch': 4 };
// O_NONBLOCK 防 lstat 与 open 之间被换成 FIFO/设备文件时同步读永久挂死；Windows 无此常量。
const OPEN_READ_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const MAX_TEXT_BYTES = 1024 * 1024;

function d21Unavailable(pathStr, message, received) {
  return new CoreError({ code: 'ENV_BACKEND_UNAVAILABLE', path: pathStr, received, expected: '通过 D21 runtime.lock.json 或发版清单校验且已安装/配置有效 beiming-r3d 二进制', message });
}
const releasePlatformKey = (platform = process.platform, arch = process.arch) => `${platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'linux'}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
const legacyPlatformKey = (platform = process.platform, arch = process.arch) => `${platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux'}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
const binaryFileName = (binaryName = 'beiming-r3d', platform = process.platform) => (platform === 'win32' ? `${binaryName}.exe` : binaryName);
const isEnvMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const realpathNativeSync = fs.realpathSync.native ?? fs.realpathSync;
const hasAllTrustAnchorHashes = (entry) => plainRecord(entry) && TRUST_ANCHOR_HASH_KEYS.every((k) => typeof entry[k] === 'string' && HEX64_RE.test(entry[k]));
const isSameOrInside = (child, parent, platform = process.platform) => {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const norm = (s) => (platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s);
  const rel = pathMod.relative(pathMod.resolve(norm(parent)), pathMod.resolve(norm(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !rel.startsWith('../') && !pathMod.isAbsolute(rel));
};
function canonicalPathSync(p) {
  const abs = path.resolve(p);
  const tail = [];
  for (let cur = abs; ;) {
    try { const real = realpathNativeSync(cur); return tail.length ? path.join(real, ...tail.reverse()) : real; }
    catch { const parent = path.dirname(cur); if (parent === cur) return abs; tail.push(path.basename(cur)); cur = parent; }
  }
}
function forbiddenCacheRoots({ env = {}, installRoot = null, cacheDirs = null, platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const sameHost = platform === process.platform;
  const roots = [];
  const add = (p) => { if (typeof p === 'string' && p.trim()) roots.push(sameHost ? path.resolve(p.trim()) : pathMod.resolve(p.trim())); };
  add(installRoot);
  if (Array.isArray(cacheDirs)) for (const d of cacheDirs) add(d);
  if (isEnvMap(env)) {
    if (platform === 'win32') {
      if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) add(env.LOCALAPPDATA.trim());
      if (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim()) add(pathMod.join(env.USERPROFILE.trim(), 'AppData', 'Local'));
    } else {
      if (typeof env.XDG_CACHE_HOME === 'string' && env.XDG_CACHE_HOME.trim()) add(env.XDG_CACHE_HOME.trim());
      if (typeof env.HOME === 'string' && env.HOME.trim()) add(pathMod.join(env.HOME.trim(), '.cache'));
    }
  }
  return [...new Set(roots)];
}
const isOutsideRootsSync = (target, roots, platform = process.platform) => {
  if (platform !== process.platform) return roots.every((fb) => !isSameOrInside(target, fb, platform));
  const abs = path.resolve(target);
  const real = canonicalPathSync(abs);
  return roots.every((fb) => !isSameOrInside(abs, path.resolve(fb), platform) && !isSameOrInside(real, canonicalPathSync(fb), platform));
};

/** 仅从注入的 env 解析 R3D 二进制路径（绝不直读 process.env，兼容 process.env 等非标准原型对象）。 */
export function resolveR3dBinary(env = {}, binaryEnvKeys = DEFAULT_R3D_ENV_KEYS) {
  if (!isEnvMap(env)) return null;
  const keys = Array.isArray(binaryEnvKeys) && binaryEnvKeys.length ? binaryEnvKeys : DEFAULT_R3D_ENV_KEYS;
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

/** 仅从注入 env 计算默认缓存候选目录（绝不直读 process.env；env 为空时不读取宿主目录，兼容 process.env）。 */
export function defaultR3dCacheDirs({ env = {}, version = null, platform = process.platform, arch = process.arch } = {}) {
  if (!isEnvMap(env) || typeof version !== 'string' || !version.trim()) return [];
  let base = null;
  if (platform === 'win32') {
    if (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) base = env.LOCALAPPDATA.trim();
    else if (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim()) base = path.join(env.USERPROFILE.trim(), 'AppData', 'Local');
  } else if (typeof env.XDG_CACHE_HOME === 'string' && env.XDG_CACHE_HOME.trim()) {
    base = env.XDG_CACHE_HOME.trim();
  } else if (typeof env.HOME === 'string' && env.HOME.trim()) {
    base = path.join(env.HOME.trim(), '.cache');
  }
  if (!base) return [];
  const ver = version.trim();
  const relPlat = releasePlatformKey(platform, arch);
  const legPlat = legacyPlatformKey(platform, arch);
  const dirs = [path.join(base, 'beiming', 'r3d', ver, relPlat)];
  if (legPlat !== relPlat) dirs.push(path.join(base, 'beiming', 'r3d', ver, legPlat));
  return dirs;
}

/** 在默认缓存或指定缓存目录中自动发现发版安装态（installMode === 'release'）的 beiming-r3d。 */
export function discoverCachedR3dBinary({
  env = {},
  version = null,
  binaryName = 'beiming-r3d',
  cacheDirs = null,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const dirs = Array.isArray(cacheDirs) && cacheDirs.length
    ? cacheDirs
    : defaultR3dCacheDirs({ env, version, platform, arch });
  const binName = binaryFileName(binaryName || 'beiming-r3d', platform);
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const markPath = path.join(dir, INSTALL_MARK);
    const binPath = path.join(dir, 'bin', binName);
    if (!fs.existsSync(markPath) || !fs.existsSync(binPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(markPath, 'utf8'));
      if (plainRecord(meta) && meta.installMode === 'release') return binPath;
    } catch { /* 跳过损坏清单 */ }
  }
  return null;
}

/** 计算目录的确定性内容 SHA-256（按 POSIX 相对路径字典序遍历，跳过 target/node_modules/.git）。 */
export function computeDirectorySha256(dirPath) {
  const rootAbs = path.resolve(dirPath);
  if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) {
    throw d21Unavailable('/r3d/sourceDir', 'D21 源码目录不存在或不是目录', rootAbs);
  }
  const files = [];
  const walk = (curDir, relPrefix) => {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(curDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) files.push({ abs, rel });
    }
  };
  walk(rootAbs, '');
  const hash = createHash('sha256');
  for (const item of files) {
    hash.update(`file:${item.rel}\0`);
    hash.update(fs.readFileSync(item.abs));
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

/** 校验 absSourceDir 位于 repoRoot 之内（含 realpath 防 symlink 逃逸）；错误信息不暴露外部敏感路径。 */
function assertSourceDirInside(repoRoot, absSourceDir) {
  const rootAbs = path.resolve(repoRoot);
  if (!isSameOrInside(absSourceDir, rootAbs)) throw d21Unavailable('/r3d/sourceDir', 'D21 runtime.lock.json 的 sourceDir 逃逸出仓库根目录', undefined);
  try {
    if (!isSameOrInside(fs.realpathSync(absSourceDir), fs.realpathSync(rootAbs))) throw d21Unavailable('/r3d/sourceDir', 'D21 runtime.lock.json 的 sourceDir 经符号链接逃逸出仓库根目录', undefined);
  } catch (err) {
    if (err instanceof CoreError) throw err;
    // 目录尚不存在：由后续 computeDirectorySha256 / verifyGitTreeHash 报告 ENV_BACKEND_UNAVAILABLE
  }
}

function verifyGitTreeHash(repoRoot, sourceDir, expectedSha1) {
  const rev = spawnSync('git', ['-C', repoRoot, 'rev-parse', `HEAD:${sourceDir}`], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (rev.error || rev.status !== 0) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 无法计算源码目录的 git tree 哈希', rev.stderr?.trim() || undefined);
  }
  const actual = rev.stdout.trim().toLowerCase();
  if (actual !== expectedSha1.toLowerCase()) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 runtime.lock.json sourceTree 失配', actual);
  }
  const dirty = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', sourceDir], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (!dirty.error && dirty.status === 0 && dirty.stdout.trim()) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 检测到源码目录存在未提交源码漂移，请重新构建并更新 runtime.lock.json', undefined);
  }
  return actual;
}

function withRegularFileNoFollow(filePath, errPath, label, fn) {
  let lst;
  try { lst = fs.lstatSync(filePath); }
  catch (err) { throw d21Unavailable(errPath, `D21 找不到或无法读取 ${label}：${err.message}`, undefined); }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw d21Unavailable(errPath, `D21 ${label} 不是普通文件或包含禁止的符号链接`, undefined);
  }
  let fd;
  try { fd = fs.openSync(filePath, OPEN_READ_NOFOLLOW_FLAGS); }
  catch (err) { throw d21Unavailable(errPath, `D21 拒绝打开 ${label}（${err?.code || err.message}）`, undefined); }
  try {
    if (!fs.fstatSync(fd).isFile()) throw d21Unavailable(errPath, `D21 ${label} 不是普通文件`, undefined);
    return fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const readRegularTextNoFollow = (filePath, errPath, label, maxBytes = MAX_TEXT_BYTES) => withRegularFileNoFollow(filePath, errPath, label, (fd) => {
  // 多读 1 字节即可判定超限；清单与 VERSION 都是小文件，超限一律拒读而不是截断后继续解析。
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  for (let n; total < buf.length && (n = fs.readSync(fd, buf, total, buf.length - total, null)) > 0;) total += n;
  if (total > maxBytes) throw d21Unavailable(errPath, `D21 ${label} 超过读取上限 ${maxBytes} 字节，拒绝读取`, undefined);
  return buf.subarray(0, total).toString('utf8');
});

function sha256FileSync(filePath, errPath = '/r3d/binary', label = path.basename(filePath)) {
  const hash = createHash('sha256');
  withRegularFileNoFollow(filePath, errPath, label, (fd) => {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) hash.update(buf.subarray(0, n));
  });
  return hash.digest('hex');
}

function hashSdkTreeNoFollow(sdkDir) {
  let lst;
  try { lst = fs.lstatSync(sdkDir); }
  catch (err) { throw d21Unavailable('/r3d/binary', `D21 缺少或无法读取运行时 SDK 目录：${err.message}`, undefined); }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw d21Unavailable('/r3d/binary', 'D21 运行时 SDK 目录非法或为符号链接', undefined);
  }
  const hash = createHash('sha256');
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); }
    catch (err) { throw d21Unavailable('/r3d/binary', `D21 无法读取运行时 SDK 子目录 ${rel || '.'}：${err.message}`, undefined); }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'bench') continue;
      const full = path.join(dir, e.name);
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        let target;
        try { target = fs.readlinkSync(full); }
        catch (err) { throw d21Unavailable('/r3d/binary', `D21 无法读取运行时 SDK 符号链接 ${p}：${err.message}`, undefined); }
        hash.update(`L\0${p}\0${target}\0`);
      } else if (e.isDirectory()) { hash.update(`D\0${p}\0`); walk(full, p); }
      else if (e.isFile()) {
        const buf = withRegularFileNoFollow(full, '/r3d/binary', `sdk/${p}`, (fd) => fs.readFileSync(fd));
        hash.update(`F\0${p}\0${buf.length}\0`).update(buf);
      }
    }
  };
  walk(sdkDir, '');
  return hash.digest('hex');
}

function bundleLibName(platform = process.platform) {
  if (platform === 'darwin') return 'libbeiming_r3d_bundle.dylib';
  if (platform === 'win32') return 'beiming_r3d_bundle.dll';
  return 'libbeiming_r3d_bundle.so';
}

function readJsonNoFollowOutsideCache(filePath, forbiddenRoots, platform = process.platform) {
  const abs = path.resolve(filePath);
  try { const lst = fs.lstatSync(abs); if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, reason: 'unsafe-path', message: `拒绝非普通文件或符号链接：${abs}` }; }
  catch { return { ok: false, reason: 'not-found', message: `无法访问文件：${abs}` }; }
  if (!isOutsideRootsSync(abs, forbiddenRoots, platform)) return { ok: false, reason: 'unsafe-path', message: `拒绝位于运行时缓存目录内或指向缓存目录的外部清单：${abs}` };
  try {
    const parsed = JSON.parse(readRegularTextNoFollow(abs, '/r3d/runtimeLock', path.basename(abs)));
    return plainRecord(parsed) ? { ok: true, value: parsed } : { ok: false, reason: 'incomplete', message: `JSON 内容必须是对象：${abs}` };
  } catch { return { ok: false, reason: 'incomplete', message: `无法解析或读取文件：${abs}` }; }
}
function collectExternalPackageRoots({ env = {}, repoRoot = DEFAULT_REPO_ROOT, platform = process.platform } = {}) {
  const pkgRoots = [];
  const add = (p) => { if (typeof p === 'string' && p.trim()) pkgRoots.push(path.resolve(p.trim())); };
  const rawPath = isEnvMap(env) ? (platform === 'win32' ? (env.PATH || env.Path || env.path || '') : (env.PATH || '')) : '';
  if (typeof rawPath === 'string' && rawPath) {
    const bins = platform === 'win32' ? ['beiming.cmd', 'beiming.exe', 'beiming.ps1', 'beiming'] : ['beiming'];
    for (const rawDir of rawPath.split(platform === 'win32' ? ';' : ':')) {
      const dir = rawDir.trim();
      if (!dir || !path.isAbsolute(dir) || !bins.some((b) => fs.existsSync(path.join(dir, b)))) continue;
      if (platform !== 'win32') {
        try {
          const realCli = fs.realpathSync(path.join(dir, 'beiming'));
          if (path.basename(realCli) === 'cli.mjs' && path.basename(path.dirname(realCli)) === 'tools') add(path.dirname(path.dirname(realCli)));
        } catch { /* 悬空链接跳过，继续探测同级 node_modules */ }
      }
      add(path.join(dir, '..', 'lib', 'node_modules', EXTERNAL_PKG_NAME));
      add(path.join(dir, '..', 'node_modules', EXTERNAL_PKG_NAME));
      if (platform === 'win32') add(path.join(dir, 'node_modules', EXTERNAL_PKG_NAME));
    }
  }
  const npmPrefix = isEnvMap(env) ? (env.npm_config_prefix || '') : '';
  if (typeof npmPrefix === 'string' && npmPrefix.trim() && path.isAbsolute(npmPrefix.trim())) {
    add(path.join(npmPrefix.trim(), 'lib', 'node_modules', EXTERNAL_PKG_NAME));
    add(path.join(npmPrefix.trim(), 'node_modules', EXTERNAL_PKG_NAME));
  }
  if (typeof repoRoot === 'string' && repoRoot.trim()) add(path.join(path.resolve(repoRoot.trim()), 'node_modules', EXTERNAL_PKG_NAME));
  return [...new Set(pkgRoots)];
}
/** 检出清单为 pending-ci 时，从缓存目录之外的已安装 beiming-engine-server 解析带完整四项 SHA-256 的发版清单；绝不信任 .beiming-runtime.json。 */
function resolveExternalReleaseManifest({ env = {}, repoRoot = DEFAULT_REPO_ROOT, lock = null, platform = process.platform, arch = process.arch, installRoot = null, cacheDirs = null } = {}) {
  const lockedVersion = typeof lock?.version === 'string' ? lock.version.trim() : '';
  const lockedTree = typeof lock?.sourceTree === 'string' ? lock.sourceTree.trim() : '';
  if (!lockedVersion || !GIT_SHA1_RE.test(lockedTree)) return { ok: false, reason: 'incomplete', message: '检出 runtime.lock.json 缺少有效的 version 或 40 位 sourceTree，无法锚定外部发版清单' };
  const relPlat = releasePlatformKey(platform, arch);
  const forbidden = forbiddenCacheRoots({ env, installRoot, cacheDirs, platform });
  let bestErr = { ok: false, reason: 'not-found', message: `这份引擎还没登记渲染程序的校验值，本机也没有装着登记了同一版本的 ${EXTERNAL_PKG_NAME}，没法核对已装的渲染程序` };
  const recordErr = (err) => { if ((REASON_PRIORITY[err.reason] ?? 0) > (REASON_PRIORITY[bestErr.reason] ?? 0)) bestErr = err; };
  for (const pkgRoot of collectExternalPackageRoots({ env, repoRoot, platform })) {
    const pkgJson = path.join(pkgRoot, 'package.json');
    const manFile = path.join(pkgRoot, 'engine', 'native', 'runtime-release.json');
    if (!fs.existsSync(pkgJson) && !fs.existsSync(manFile)) continue;
    if (!isOutsideRootsSync(pkgRoot, forbidden, platform)) { recordErr({ ok: false, reason: 'unsafe-path', message: `拒绝位于运行时缓存目录内或指向缓存目录的外部包：${pkgRoot}` }); continue; }
    const pkgRes = readJsonNoFollowOutsideCache(pkgJson, forbidden, platform);
    if (!pkgRes.ok) { if (pkgRes.reason !== 'not-found') recordErr(pkgRes); continue; }
    if (pkgRes.value.name !== EXTERNAL_PKG_NAME) continue;
    const manRes = readJsonNoFollowOutsideCache(manFile, forbidden, platform);
    if (!manRes.ok) { recordErr(manRes); continue; }
    const rel = manRes.value;
    if (rel.schemaVersion !== 1 || !plainRecord(rel.platforms)) { recordErr({ ok: false, reason: 'incomplete', message: `外部发版清单结构非法：${manFile}` }); continue; }
    if (typeof rel.version !== 'string' || rel.version !== lockedVersion) { recordErr({ ok: false, reason: 'version-mismatch', message: `外部发版清单版本与 runtime.lock.json 不符：${rel.version}` }); continue; }
    if (typeof rel.sourceTree !== 'string' || rel.sourceTree !== lockedTree) { recordErr({ ok: false, reason: 'sourceTree-mismatch', message: `外部发版清单 sourceTree 与 runtime.lock.json 不符：${rel.sourceTree}` }); continue; }
    const entry = rel.platforms[relPlat];
    if (!plainRecord(entry) || entry.status !== 'ready' || !hasAllTrustAnchorHashes(entry)) {
      recordErr({ ok: false, reason: 'incomplete', message: `这一版引擎（${pkgRes.value.version}）还没登记 ${relPlat} 渲染程序的完整校验值` }); continue;
    }
    return { ok: true, manifest: rel };
  }
  return bestErr;
}
function peekInstallManifest(resolvedBin) {
  if (!resolvedBin || !fs.existsSync(resolvedBin)) return null;
  try {
    const binDir = path.dirname(fs.realpathSync(resolvedBin));
    if (path.basename(binDir) !== 'bin') return null;
    const installRoot = path.dirname(binDir);
    const raw = JSON.parse(readRegularTextNoFollow(path.join(installRoot, INSTALL_MARK), '/r3d/runtimeLock', INSTALL_MARK));
    return plainRecord(raw) ? { meta: raw, installRoot } : null;
  } catch { return null; }
}

/**
 * 校验运行时安装布局（兼容源码构建与发版安装两种模式）：
 * 1. 可执行文件 realpath 后位于 <installRoot>/bin/ 之下；
 * 2. <installRoot>/.beiming-runtime.json 存在且为合法 JSON 对象；
 * 3. manifest.sourceTree 与锁定值一致，share/beiming_r3d/VERSION 与锁和清单一致；
 * 4. 可执行文件与配套动态库 SHA-256 与清单（及发版清单条目 releaseEntry）逐字节匹配。
 * 任一缺失或失配一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE。
 */
function verifyBinaryInstall(resolvedBin, lock, expectedSourceTree, { releaseEntry = null, platform = process.platform } = {}) {
  let realBin;
  try {
    realBin = fs.realpathSync(resolvedBin);
  } catch {
    throw d21Unavailable('/r3d/binary', 'D21 无法解析 beiming-r3d 可执行文件路径', undefined);
  }
  const binDir = path.dirname(realBin);
  if (path.basename(binDir) !== 'bin') {
    throw d21Unavailable('/r3d/binary', 'D21 beiming-r3d 可执行文件必须位于安装目录的 bin/ 之下', undefined);
  }
  const installRoot = path.dirname(binDir);
  const manifestFile = path.join(installRoot, INSTALL_MARK);
  let manifest;
  try {
    manifest = JSON.parse(readRegularTextNoFollow(manifestFile, '/r3d/runtimeLock', INSTALL_MARK));
  } catch (err) {
    if (err instanceof CoreError) throw err;
    throw d21Unavailable('/r3d/runtimeLock', `D21 找不到或无法读取运行时构建清单 .beiming-runtime.json：${err.message}`, undefined);
  }
  if (!plainRecord(manifest)) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 .beiming-runtime.json 必须是 JSON 对象', typeof manifest);
  }
  if (releaseEntry && manifest.installMode !== 'release') {
    throw d21Unavailable('/r3d/runtimeLock', '发版校验模式要求 .beiming-runtime.json 的 installMode 为 release', manifest.installMode);
  }

  const manifestTree = typeof manifest.sourceTree === 'string' ? manifest.sourceTree.trim() : '';
  if (!manifestTree || manifestTree !== String(expectedSourceTree).trim()) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 构建清单 sourceTree 与 runtime.lock.json 不一致（运行时过期或非本源码构建）', manifestTree);
  }

  const lockedVersion = typeof lock.version === 'string' ? lock.version.trim() : '';
  const manifestVersion = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (lockedVersion || manifestVersion) {
    const versionFile = path.join(installRoot, 'share', 'beiming_r3d', 'VERSION');
    const version = readRegularTextNoFollow(versionFile, '/r3d/runtimeLock', 'share/beiming_r3d/VERSION').trim();
    if (lockedVersion && version !== lockedVersion) {
      throw d21Unavailable('/r3d/runtimeLock', `D21 运行时版本 ${version} 与 runtime.lock.json 锁定版本 ${lockedVersion} 不符`, version);
    }
    if (manifestVersion && version !== manifestVersion) {
      throw d21Unavailable('/r3d/runtimeLock', `D21 运行时版本 ${version} 与构建清单记录 ${manifestVersion} 不符`, version);
    }
  }

  const binarySha256 = sha256FileSync(realBin);
  if (typeof manifest.binarySha256 !== 'string' || !HEX64_RE.test(manifest.binarySha256) || manifest.binarySha256 !== binarySha256) {
    throw d21Unavailable('/r3d/binary', 'D21 beiming-r3d 可执行文件 SHA-256 与构建清单记录不符（二进制被替换或改动）', binarySha256);
  }
  if (releaseEntry && releaseEntry.binarySha256 !== binarySha256) {
    throw d21Unavailable('/r3d/binary', 'beiming-r3d 可执行文件 SHA-256 与发版清单记录不符', binarySha256);
  }

  const expectedLib = (releaseEntry && typeof releaseEntry.bundleLibName === 'string' && releaseEntry.bundleLibName.trim())
    ? releaseEntry.bundleLibName.trim()
    : bundleLibName(platform);
  const bundle = typeof manifest.bundleSha256 === 'string' ? manifest.bundleSha256.trim() : '';
  if (bundle || releaseEntry) {
    const libName = typeof manifest.bundleLibName === 'string' && manifest.bundleLibName.trim() ? manifest.bundleLibName.trim() : expectedLib;
    if (releaseEntry && libName !== expectedLib) {
      throw d21Unavailable('/r3d/binary', `配套动态库名 ${libName} 与发版清单期望值 ${expectedLib} 不符`, libName);
    }
    const libFile = path.join(binDir, libName);
    const bundleSha256 = sha256FileSync(libFile, '/r3d/binary', libName);
    if (!HEX64_RE.test(bundle) || bundle !== bundleSha256) {
      throw d21Unavailable('/r3d/binary', `D21 配套动态库 ${libName} SHA-256 与构建清单记录不符`, bundleSha256);
    }
    if (releaseEntry && releaseEntry.bundleSha256 !== bundleSha256) {
      throw d21Unavailable('/r3d/binary', `配套动态库 ${libName} SHA-256 与发版清单记录不符`, bundleSha256);
    }
  }

  if (releaseEntry || manifest.sdkSha256 !== undefined) {
    if (typeof manifest.sdkSha256 !== 'string' || !HEX64_RE.test(manifest.sdkSha256)) {
      throw d21Unavailable('/r3d/binary', 'D21 安装清单缺少有效的 SDK 完整性哈希（sdkSha256）', manifest.sdkSha256);
    }
    const sdkSha256 = hashSdkTreeNoFollow(path.join(installRoot, 'share', 'beiming_r3d', 'sdk'));
    if (sdkSha256 !== manifest.sdkSha256) {
      throw d21Unavailable('/r3d/binary', 'D21 运行时 SDK 目录 SHA-256 与安装清单记录不符', sdkSha256);
    }
    if (releaseEntry) {
      if (typeof releaseEntry.sdkSha256 !== 'string' || !HEX64_RE.test(releaseEntry.sdkSha256)) {
        throw d21Unavailable('/r3d/binary', '发版清单缺少有效的 SDK 完整性哈希（sdkSha256）', releaseEntry.sdkSha256);
      }
      if (sdkSha256 !== releaseEntry.sdkSha256) {
        throw d21Unavailable('/r3d/binary', '运行时 SDK 目录 SHA-256 与发版清单记录不符', sdkSha256);
      }
    }
  }

  if (releaseEntry && typeof releaseEntry.themeSha256 === 'string' && HEX64_RE.test(releaseEntry.themeSha256)) {
    const themeFile = path.join(installRoot, THEME_REL_PATH);
    const themeSha256 = sha256FileSync(themeFile, '/r3d/binary', 'theme.css');
    if (themeSha256 !== releaseEntry.themeSha256 || (typeof manifest.themeSha256 === 'string' && manifest.themeSha256 !== themeSha256)) {
      throw d21Unavailable('/r3d/binary', '运行时主题样式表 SHA-256 与发版清单不符', themeSha256);
    }
  }

  return { installRoot, manifestFile, binarySha256, realBin };
}

function readJsonRecord(filePath) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return plainRecord(parsed) ? parsed : null;
}

/**
 * 执行完整运行时锁定校验（支持源码构建 D21 锁与装包态发版清单双模式）：
 * - 源码构建态：核验 lockPath + sourceDir 源码树哈希 + 安装布局与二进制 SHA-256；
 * - 发版安装态（installMode === 'release' 或显式 releaseLockPath）：无需 packages/r3d 与 git，按发版清单逐字节核验 SHA-256。
 * 任一步失败一律 Fail-Closed 抛 CoreError(ENV_BACKEND_UNAVAILABLE, exitCode=3, httpStatus=503)。
 */
export function verifyR3dD21Lock({
  env = {},
  repoRoot = DEFAULT_REPO_ROOT,
  lockPath = null,
  releaseLockPath = null,
  sourceDir = null,
  binaryPath = null,
  binaryEnvKeys = DEFAULT_R3D_ENV_KEYS,
  cacheDirs = null,
  requireBinary = true,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const hasLockPath = typeof lockPath === 'string' && Boolean(lockPath.trim());
  const hasReleaseLockPath = typeof releaseLockPath === 'string' && Boolean(releaseLockPath.trim());
  if (!hasLockPath && !hasReleaseLockPath) throw d21Unavailable('/r3d/runtimeLock', 'D21 必须显式传入 runtime.lock.json 的 lockPath（仓内默认入口请使用 beiming/sources/r3d-backend.mjs）', lockPath ?? undefined);
  let lock = null;
  let resolvedLockPath = null;
  if (hasLockPath) {
    resolvedLockPath = path.isAbsolute(lockPath.trim()) ? lockPath.trim() : path.resolve(repoRoot, lockPath.trim());
    try { lock = readJsonRecord(resolvedLockPath); } catch (err) { throw d21Unavailable('/r3d/runtimeLock', `D21 无法读取 runtime.lock.json：${err.message}`, undefined); }
    if (!lock) throw d21Unavailable('/r3d/runtimeLock', 'D21 runtime.lock.json 必须是 JSON 对象', undefined);
  }
  let releaseLock = null;
  if (hasReleaseLockPath) {
    const resolvedRel = path.isAbsolute(releaseLockPath.trim()) ? releaseLockPath.trim() : path.resolve(repoRoot, releaseLockPath.trim());
    const explicitRes = readJsonNoFollowOutsideCache(resolvedRel, forbiddenCacheRoots({ env, cacheDirs, platform }), platform);
    if (!explicitRes.ok) throw d21Unavailable('/r3d/runtimeLock', explicitRes.message, explicitRes.reason);
    releaseLock = explicitRes.value;
  } else if (resolvedLockPath) {
    const siblingRel = path.join(path.dirname(resolvedLockPath), 'runtime-release.json');
    if (fs.existsSync(siblingRel)) { try { releaseLock = readJsonRecord(siblingRel); } catch { releaseLock = null; } }
  }
  const versionHint = (typeof releaseLock?.version === 'string' && releaseLock.version.trim()) || (typeof lock?.version === 'string' && lock.version.trim()) || null;
  const binNameHint = (typeof releaseLock?.binaryName === 'string' && releaseLock.binaryName.trim()) || (typeof lock?.binaryName === 'string' && lock.binaryName.trim()) || 'beiming-r3d';
  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim())
    ? binaryPath.trim()
    : (resolveR3dBinary(env, binaryEnvKeys) ?? discoverCachedR3dBinary({ env, version: versionHint, binaryName: binNameHint, cacheDirs, platform, arch }));
  const peeked = peekInstallManifest(resolvedBin);
  const useReleaseMode = peeked?.meta?.installMode === 'release' || (hasReleaseLockPath && !hasLockPath);
  if (useReleaseMode) {
    if (!releaseLock || releaseLock.schemaVersion !== 1 || !plainRecord(releaseLock.platforms)) {
      throw d21Unavailable('/r3d/runtimeLock', '缺少有效的发版清单 runtime-release.json', undefined);
    }
    const relPlat = releasePlatformKey(platform, arch);
    let relEntry = releaseLock.platforms[relPlat];
    if (!plainRecord(relEntry) || (hasReleaseLockPath && relEntry.status === 'pending-ci') || (!hasReleaseLockPath && !hasAllTrustAnchorHashes(relEntry)) || !HEX64_RE.test(relEntry.binarySha256 || '') || !HEX64_RE.test(relEntry.bundleSha256 || '')) {
      // 检出清单为 pending-ci 或四项哈希不全时绝不信任可写缓存里的 .beiming-runtime.json，仅从缓存目录之外的已安装 beiming-engine-server 锚定哈希
      if (relEntry?.status !== 'pending-ci' || hasReleaseLockPath) {
        throw d21Unavailable('/r3d/runtimeLock', `发版清单中平台 ${relPlat} 的 SHA-256 尚未就绪`, relEntry?.status);
      }
      const ext = resolveExternalReleaseManifest({ env, repoRoot, lock, platform, arch, installRoot: peeked?.installRoot ?? null, cacheDirs });
      if (!ext.ok) throw d21Unavailable('/r3d/runtimeLock', ext.message, ext.reason);
      releaseLock = ext.manifest;
      relEntry = releaseLock.platforms[relPlat];
    }
    if (lock) {
      if (typeof lock.version === 'string' && lock.version.trim() && releaseLock.version !== lock.version.trim()) throw d21Unavailable('/r3d/runtimeLock', '发版清单版本与 runtime.lock.json 不一致', releaseLock.version);
      if (typeof lock.sourceTree === 'string' && lock.sourceTree.trim() && releaseLock.sourceTree && releaseLock.sourceTree !== lock.sourceTree.trim()) throw d21Unavailable('/r3d/runtimeLock', '发版清单 sourceTree 与 runtime.lock.json 不一致', releaseLock.sourceTree);
    }
    const expectedTree = String(releaseLock.sourceTree || lock?.sourceTree || '').trim();
    let binaryInfo = null;
    if (requireBinary) {
      if (!resolvedBin || !fs.existsSync(resolvedBin)) throw d21Unavailable('/r3d/binary', '未找到已安装的 beiming-r3d 可执行文件（怎么装：beiming doctor --route b 会告诉你）', resolvedBin ?? undefined);
      binaryInfo = verifyBinaryInstall(resolvedBin, lock ?? releaseLock, expectedTree, { releaseEntry: relEntry, platform });
    }
    return Object.freeze({ ok: true, installMode: 'release', binaryPath: resolvedBin ?? null, sourceTreeSha256: expectedTree, ...(binaryInfo ? { installRoot: binaryInfo.installRoot, binarySha256: binaryInfo.binarySha256 } : {}), lock: Object.freeze({ ...(lock ?? releaseLock) }) });
  }

  const relSourceDir = (typeof lock.sourceDir === 'string' && lock.sourceDir.trim()) || (typeof sourceDir === 'string' && sourceDir.trim()) || '';
  if (!relSourceDir) throw d21Unavailable('/r3d/sourceDir', 'D21 必须提供 sourceDir（在 runtime.lock.json 或显式参数中指定；仓内默认入口请使用 beiming/sources/r3d-backend.mjs）', sourceDir ?? undefined);
  const absSourceDir = path.resolve(repoRoot, relSourceDir);
  assertSourceDirInside(repoRoot, absSourceDir);

  const expected = lock.sourceTreeSha256 ?? lock.sourceTree;
  if (typeof expected !== 'string' || !expected.trim()) {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 runtime.lock.json 缺少 sourceTree / sourceTreeSha256 字段', expected);
  }
  const trimmedExpected = expected.trim();
  const prefMatch = SHA256_PREFIX_RE.exec(trimmedExpected);
  const rawMatch = SHA256_RAW_RE.exec(trimmedExpected);
  let actualSourceTree;
  if (prefMatch || rawMatch) {
    const normalizedExpected = `sha256:${(prefMatch ? prefMatch[1] : rawMatch[1]).toLowerCase()}`;
    const dirSha = computeDirectorySha256(absSourceDir);
    if (dirSha !== normalizedExpected) {
      throw d21Unavailable('/r3d/runtimeLock', 'D21 源码树 SHA-256 失配', dirSha);
    }
    actualSourceTree = dirSha;
  } else if (GIT_SHA1_RE.test(trimmedExpected)) {
    actualSourceTree = verifyGitTreeHash(repoRoot, relSourceDir, trimmedExpected);
  } else {
    throw d21Unavailable('/r3d/runtimeLock', 'D21 runtime.lock.json 含非法哈希格式', trimmedExpected);
  }

  let binaryInfo = null;
  if (requireBinary) {
    if (!resolvedBin || !fs.existsSync(resolvedBin)) {
      throw d21Unavailable('/r3d/binary', 'D21 未配置有效的 beiming-r3d 可执行文件', resolvedBin ?? undefined);
    }
    binaryInfo = verifyBinaryInstall(resolvedBin, lock, actualSourceTree, { platform });
  }

  return Object.freeze({ ok: true, installMode: 'source', binaryPath: resolvedBin ?? null, sourceTreeSha256: actualSourceTree, ...(binaryInfo ? { installRoot: binaryInfo.installRoot, binarySha256: binaryInfo.binarySha256 } : {}), lock: Object.freeze({ ...lock }) });
}
const R3D_WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'r3d-worker.mjs');
/** 创建 R3D 渲染后端：校验 D21 / 发版锁后经 ipc-jsonl worker 桥接到真实 beiming-r3d CLI。 */
export function createR3dBackend({ env = {}, repoRoot = DEFAULT_REPO_ROOT, lockPath = null, releaseLockPath = null, sourceDir = null, binaryPath = null, binaryEnvKeys = DEFAULT_R3D_ENV_KEYS, cacheDirs = null, workDir = null, workerPath = R3D_WORKER_PATH, args = [], timeoutMs, spawnFn } = {}) {
  const workDirArgs = typeof workDir === 'string' && workDir.trim() ? ['--work-dir', workDir.trim()] : [];
  return createIpcJsonlBackend({
    id: 'beiming-r3d', command: process.execPath, args, env, timeoutMs,
    capabilities: Object.freeze({ aov: Object.freeze([]), sceneQuery: Object.freeze([]) }), spawnFn,
    preflightCheck: () => {
      const verified = verifyR3dD21Lock({ env, repoRoot, lockPath, releaseLockPath, sourceDir, binaryPath, binaryEnvKeys, cacheDirs, requireBinary: true });
      return { ...verified, command: process.execPath, args: [workerPath, '--r3d-bin', verified.binaryPath, ...workDirArgs, ...args] };
    },
  });
}
