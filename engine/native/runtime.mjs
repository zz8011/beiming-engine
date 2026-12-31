#!/usr/bin/env node
// 北冥引擎 · 原生层 · 仓内源码运行时构建与校验：B 路线（北冥原生 · BNE）的原生运行时源码在仓内 packages/r3d/，
// 由本工具编译并打包到仓库外缓存目录（不把二进制提交入库），engine/native/runtime.lock.json 绑定 packages/r3d 的 git tree 哈希。
//
//   node engine/native/runtime.mjs status [--json]
//        核对 R3D_BIN：仓内 packages/r3d 树哈希与锁一致、构建清单 .beiming-runtime.json 的 sourceTree 与当前源码一致、
//        share/beiming_r3d/VERSION 与锁一致、可执行文件与动态库 sha256 与构建清单一致、SDK 目录哈希与主题样式表
//        share/beiming_r3d/engine/cli/template/theme.css 的 sha256（清单 themeSha256）与构建清单一致（不启动 GPU）。
//   node engine/native/runtime.mjs hash [--json]
//        计算当前 packages/r3d 的 git tree 哈希并与锁比对；若已设 R3D_BIN，一并输出可执行文件与 VERSION 哈希。
//   node engine/native/runtime.mjs build [--dest <目录>] [--target-dir <目录>] [--update-lock] [--json]
//        检查 packages/r3d/Cargo.toml、sdk/、engine/cli/template/theme.css、cargo 与 bun → cargo build --release --locked -p beiming-r3d-cli --no-default-features →
//        暂存到 <dest> 旁边的临时目录（bin/beiming-r3d、bin/libbeiming_r3d_bundle.*、share/beiming_r3d/sdk/ + bun install --frozen-lockfile、
//        share/beiming_r3d/engine/cli/template/theme.css、share/beiming_r3d/VERSION、.beiming-runtime.json）→
//        原子替换 <dest>（默认 <缓存>/beiming/r3d/<sourceTree>/<平台>/）→ 用装好的运行时给一条最小片子打包（不启动 GPU；打不出就撤回这次安装、恢复旧目录，exit 1）→
//        打印 R3D_BIN 应设的值。--dest 已有非空内容且不是本工具构建的（缺少 .beiming-runtime.json）时拒绝覆盖（exit 2）。
//        缓存位置：XDG_CACHE_HOME 或 ~/.cache（Windows 用 %LOCALAPPDATA%）；Cargo 构建目录可用 --target-dir 或 CARGO_TARGET_DIR 覆写。
//
// 代码里：
//   computeSourceTree(root, sourceDir) → 40 位 hex git tree 哈希（临时 GIT_INDEX_FILE 计算，与 HEAD:<sourceDir> 一致且能感知未提交改动）
//   resolveRuntime({ env, cwd, root, lock, sourceTree }) → { exe, real, version, versionFile, versionSha256, manifestFile, sourceTree, platform,
//                                                                binarySha256, bundleSha256, sdkSha256, themeSha256, lock, verified, problems }
//   sha256RegularFile(path) → 安装目录里普通文件的 sha256（单 fd：O_NONBLOCK 打开 → fstat 只认普通文件 → 从同一 fd 流式读；
//                                 管道 / 目录 / 设备 / 末级符号链接一律拒收，不会卡在 open 或读入无界流；VERSION 也走同一套守卫）
//   缺失、源码树漂移、构建过期、版本或哈希不符 → exit 3（env.*）。
// 退出码：0 · 1 构建失败或刚编出的运行时打不了包 · 2 用法错误 · 3 运行时 / 源码 / 工具缺失或核对失败 · 124 构建超时。
import { access, chmod, constants, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { closeSync, createReadStream, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { THEME_ASSET, hashSdkTree, stageRuntimeAssets } from './runtime-assets.mjs';
import { assertR3dTargetGuard, buildR3dCargoEnv, findShowcaseDir, resolveR3dTargetDir } from './r3d-target.mjs';
export { hashSdkTree };
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EXIT, bind, exitWith, fail, log, offCleanup, onCleanup, runQuick, spawnStream, warn } from './cli.mjs';
import { defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../..');
export const LOCK_PATH = join(HERE, 'runtime.lock.json');
export const RELEASE_MANIFEST_PATH = join(HERE, 'runtime-release.json');
// build / install 写进 <dest> 的运行时清单：既用于核对 sourceTree 与可执行文件 sha256，也作为 --dest 可安全替换的标记
export const INSTALL_MARK = '.beiming-runtime.json';
export const DEFAULT_SOURCE_DIR = 'packages/r3d';
export const DEFAULT_BINARY_NAME = 'beiming-r3d';
const SDK_BUN_DIRS = ['r3d', 'react/js', 'react/tw'];
const GIT_ENV_STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
// 仅重试 Windows/OS 瞬态文件锁错误；非瞬态错误立即抛出，绝不掩盖真实失败
const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const LOCK_MAX_RETRIES = 5;
const LOCK_RETRY_DELAY_MS = 100;
const sleep = ms => (ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());

async function renameWithRetry(src, dst, { renameFn = rename, maxRetries = LOCK_MAX_RETRIES, retryDelayMs = LOCK_RETRY_DELAY_MS } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(src, dst);
      return;
    } catch (err) {
      if (!TRANSIENT_LOCK_CODES.has(err?.code) || attempt >= maxRetries) throw err;
      await sleep(retryDelayMs * (attempt + 1));
    }
  }
}
/** 这一份引擎的登记里有没有适合本机的现成渲染程序：没有时 beiming install r3d 必定装不上，提示里不能叫人去跑它。 */
const hasPrebuilt = root => {
  try { return Boolean(JSON.parse(readFileSync(join(root, 'engine/native/runtime-release.json'), 'utf8')).platforms[releasePlatformKey()].binarySha256); } catch { return false; }
};
/** 缺原生渲染程序时怎么办。仓库检出里有源码就地构建；从安装包来的没有源码：有适合本机的现成的就装，没有就到仓库检出里构建。 */
export const buildHint = (root = REPO_ROOT) => {
  if (existsSync(join(root, 'packages/r3d/Cargo.toml'))) return '运行 node engine/native/runtime.mjs build（或 beiming b build-runtime），再按输出设置 R3D_BIN';
  return hasPrebuilt(root) ? '运行 beiming install r3d 装现成的，装好后会自动找到，不用设 R3D_BIN'
    : '这一版没有适合本机的现成渲染程序：在北冥仓库的检出里运行 beiming b build-runtime 构建一份，再把环境变量 R3D_BIN 设成它的完整路径';
};
export const BUILD_HINT = buildHint();
/** 装好的渲染程序核对不过时怎么办：有现成的就重装，没有的和没装过一样。 */
const reinstallHint = root => (hasPrebuilt(root) ? '运行 beiming install r3d 重新装一份；设过 R3D_BIN 的，改成新装那份的完整路径或取消它' : buildHint(root));
export const REINSTALL_HINT = reinstallHint(REPO_ROOT);
const EXTERNAL_PKG_NAME = 'beiming-engine-server';
const TRUST_ANCHOR_HASH_KEYS = ['binarySha256', 'bundleSha256', 'sdkSha256', 'themeSha256'];
const MAX_MANIFEST_FILE_BYTES = 1024 * 1024;
const GIT_SHA1 = /^[0-9a-f]{40}$/i;
const REASON_PRIORITY = { 'not-found': 0, incomplete: 1, 'unsafe-path': 2, 'version-mismatch': 3, 'sourceTree-mismatch': 4 };

export const loadLock = async (root = REPO_ROOT) => JSON.parse(await readFile(root === REPO_ROOT ? LOCK_PATH : join(root, 'engine/native/runtime.lock.json'), 'utf8'));

export async function loadReleaseManifest(root = REPO_ROOT, manifestPath = null) {
  const file = manifestPath
    ? resolve(manifestPath)
    : (root === REPO_ROOT ? RELEASE_MANIFEST_PATH : join(root, 'engine/native/runtime-release.json'));
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function cleanGitEnv(baseEnv = process.env, extra = null) {
  const out = { ...baseEnv };
  for (const k of GIT_ENV_STRIP) delete out[k];
  return extra ? { ...out, ...extra } : out;
}

export function runtimeExecEnv(baseEnv = process.env, extra = null) {
  const out = { ...baseEnv };
  delete out.BEIMING_R3D_HOME;
  out.BEIMING_R3D_NO_TREE = '1';
  return extra ? { ...out, ...extra } : out;
}

async function canonicalPath(p) {
  const abs = resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

const realpathNativeSync = realpathSync.native ?? realpathSync;

const hasAllTrustAnchorHashes = (entry) => (
  entry && typeof entry === 'object' && !Array.isArray(entry)
  && TRUST_ANCHOR_HASH_KEYS.every(k => typeof entry[k] === 'string' && HEX64.test(entry[k]))
);

function canonicalPathSync(p) {
  const abs = resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathNativeSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

export function forbiddenCacheRoots({ env = {}, installRoot = null, cacheDirs = null, platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const sameHost = platform === process.platform;
  const roots = [];
  const add = (p) => { if (typeof p === 'string' && p.trim()) roots.push(sameHost ? resolve(p.trim()) : pathMod.resolve(p.trim())); };
  add(installRoot);
  if (Array.isArray(cacheDirs)) for (const d of cacheDirs) add(d);
  if (env && typeof env === 'object') {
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

export function isOutsideRootsSync(targetPath, forbiddenRoots, platform = process.platform) {
  if (platform !== process.platform) {
    return forbiddenRoots.every(fb => !isSameOrInside(targetPath, fb, platform));
  }
  const abs = resolve(targetPath);
  const real = canonicalPathSync(abs);
  for (const fb of forbiddenRoots) {
    const fbAbs = resolve(fb);
    const fbReal = canonicalPathSync(fbAbs);
    if (isSameOrInside(abs, fbAbs, platform) || isSameOrInside(real, fbReal, platform)) return false;
  }
  return true;
}

function readJsonNoFollowOutsideCacheSync(filePath, forbiddenRoots, platform = process.platform) {
  const abs = resolve(filePath);
  let lst;
  try { lst = lstatSync(abs); } catch { return { ok: false, reason: 'not-found', message: `无法访问文件：${abs}` }; }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, reason: 'unsafe-path', message: `拒绝非普通文件或符号链接：${abs}` };
  }
  let real;
  try { real = realpathNativeSync(abs); } catch { return { ok: false, reason: 'unsafe-path', message: `无法解析真实路径：${abs}` }; }
  if (!isOutsideRootsSync(abs, forbiddenRoots, platform) || !isOutsideRootsSync(real, forbiddenRoots, platform)) {
    return { ok: false, reason: 'unsafe-path', message: `拒绝位于运行时缓存目录内或指向缓存目录的外部清单：${abs}` };
  }
  let fd;
  try { fd = openSync(abs, HASH_OPEN_FLAGS); } catch { return { ok: false, reason: 'unsafe-path', message: `拒绝打开文件：${abs}` }; }
  try {
    if (!fstatSync(fd).isFile()) return { ok: false, reason: 'unsafe-path', message: `不是普通文件：${abs}` };
    const buf = Buffer.allocUnsafe(MAX_MANIFEST_FILE_BYTES + 1);
    let total = 0;
    for (let n; total < buf.length && (n = readSync(fd, buf, total, buf.length - total, null)) > 0;) total += n;
    if (total > MAX_MANIFEST_FILE_BYTES) return { ok: false, reason: 'incomplete', message: `文件超过读取上限：${abs}` };
    const parsed = JSON.parse(buf.subarray(0, total).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'incomplete', message: `JSON 内容必须是对象：${abs}` };
    }
    return { ok: true, value: parsed, realPath: real };
  } catch {
    return { ok: false, reason: 'incomplete', message: `无法解析 JSON 文件：${abs}` };
  } finally {
    closeSync(fd);
  }
}

function collectExternalPackageRoots({ env = {}, root = REPO_ROOT, platform = process.platform } = {}) {
  const pkgRoots = [];
  const add = (p) => { if (typeof p === 'string' && p.trim()) pkgRoots.push(resolve(p.trim())); };
  const rawPath = (env && typeof env === 'object')
    ? (platform === 'win32' ? (env.PATH || env.Path || env.path || '') : (env.PATH || ''))
    : '';
  if (typeof rawPath === 'string' && rawPath) {
    const pathSep = platform === 'win32' ? ';' : ':';
    const bins = platform === 'win32' ? ['beiming.cmd', 'beiming.exe', 'beiming.ps1', 'beiming'] : ['beiming'];
    for (const rawDir of rawPath.split(pathSep)) {
      const dir = rawDir.trim();
      if (!dir || !isAbsolute(dir)) continue;
      if (!bins.some(b => existsSync(join(dir, b)))) continue;
      if (platform !== 'win32') {
        try {
          const realCli = realpathSync(join(dir, 'beiming'));
          if (basename(realCli) === 'cli.mjs' && basename(dirname(realCli)) === 'tools') {
            add(dirname(dirname(realCli)));
          }
        } catch { /* 悬空链接跳过，继续探测同级 node_modules */ }
      }
      add(join(dir, '..', 'lib', 'node_modules', EXTERNAL_PKG_NAME));
      add(join(dir, '..', 'node_modules', EXTERNAL_PKG_NAME));
      if (platform === 'win32') add(join(dir, 'node_modules', EXTERNAL_PKG_NAME));
    }
  }
  const npmPrefix = env && typeof env === 'object' ? (env.npm_config_prefix || '') : '';
  if (typeof npmPrefix === 'string' && npmPrefix.trim() && isAbsolute(npmPrefix.trim())) {
    const p = npmPrefix.trim();
    add(join(p, 'lib', 'node_modules', EXTERNAL_PKG_NAME));
    add(join(p, 'node_modules', EXTERNAL_PKG_NAME));
  }
  if (typeof root === 'string' && root.trim()) {
    add(join(resolve(root.trim()), 'node_modules', EXTERNAL_PKG_NAME));
  }
  return [...new Set(pkgRoots)];
}

/**
 * 检出清单为 pending-ci 时，从缓存目录之外的受控已安装 beiming-engine-server 包解析带完整校验值的发版清单。
 * 绝不读取 .beiming-runtime.json 中的哈希或路径；任一校验失败均 Fail-Closed。
 */
export function resolveExternalReleaseManifestSync({
  env = process.env,
  root = REPO_ROOT,
  lock = null,
  platform = process.platform,
  arch = process.arch,
  installRoot = null,
  cacheDirs = null,
} = {}) {
  const lockedVersion = typeof lock?.version === 'string' ? lock.version.trim() : '';
  const lockedTree = typeof lock?.sourceTree === 'string' ? lock.sourceTree.trim() : '';
  if (!lockedVersion || !GIT_SHA1.test(lockedTree)) {
    return { ok: false, reason: 'incomplete', message: '检出 runtime.lock.json 缺少有效的 version 或 40 位 sourceTree，无法锚定外部发版清单' };
  }
  const relPlat = releasePlatformKey(platform, arch);
  const forbidden = forbiddenCacheRoots({ env, installRoot, cacheDirs, platform });
  let bestErr = { ok: false, reason: 'not-found', message: `这份引擎还没登记渲染程序的校验值，本机也没有装着登记了同一版本的 ${EXTERNAL_PKG_NAME}` };
  const recordErr = (err) => {
    if ((REASON_PRIORITY[err.reason] ?? 0) > (REASON_PRIORITY[bestErr.reason] ?? 0)) bestErr = err;
  };
  for (const pkgRoot of collectExternalPackageRoots({ env, root, platform })) {
    const pkgJsonPath = join(pkgRoot, 'package.json');
    const manifestPath = join(pkgRoot, 'engine', 'native', 'runtime-release.json');
    if (!existsSync(pkgJsonPath) && !existsSync(manifestPath)) continue;
    if (!isOutsideRootsSync(pkgRoot, forbidden, platform)) {
      recordErr({ ok: false, reason: 'unsafe-path', message: `拒绝位于运行时缓存目录内或指向缓存目录的外部包：${pkgRoot}` });
      continue;
    }
    const pkgRes = readJsonNoFollowOutsideCacheSync(pkgJsonPath, forbidden, platform);
    if (!pkgRes.ok) { if (pkgRes.reason !== 'not-found') recordErr(pkgRes); continue; }
    if (pkgRes.value.name !== EXTERNAL_PKG_NAME) continue;
    const manRes = readJsonNoFollowOutsideCacheSync(manifestPath, forbidden, platform);
    if (!manRes.ok) { recordErr(manRes); continue; }
    const rel = manRes.value;
    if (rel.schemaVersion !== 1 || !rel.platforms || typeof rel.platforms !== 'object' || Array.isArray(rel.platforms)) {
      recordErr({ ok: false, reason: 'incomplete', message: `外部发版清单结构非法：${manifestPath}` });
      continue;
    }
    if (typeof rel.version !== 'string' || rel.version !== lockedVersion) {
      recordErr({ ok: false, reason: 'version-mismatch', message: `外部发版清单版本 ${manifestValueText(rel.version)} 与 runtime.lock.json 锁定版本 ${lockedVersion} 不符` });
      continue;
    }
    if (typeof rel.sourceTree !== 'string' || rel.sourceTree !== lockedTree) {
      recordErr({ ok: false, reason: 'sourceTree-mismatch', message: `外部发版清单 sourceTree ${manifestValueText(rel.sourceTree)} 与 runtime.lock.json 锁定值 ${lockedTree} 不符` });
      continue;
    }
    const entry = rel.platforms[relPlat];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.status !== 'ready' || !hasAllTrustAnchorHashes(entry)) {
      recordErr({ ok: false, reason: 'incomplete', message: `这一版引擎（${manifestValueText(pkgRes.value.version)}）还没登记 ${relPlat} 渲染程序的完整校验值：${manifestPath}` });
      continue;
    }
    return { ok: true, manifest: rel, manifestPath: manRes.realPath };
  }
  return bestErr;
}

function isSameOrInside(child, parent, platform = process.platform) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const norm = s => (platform === 'win32' ? s.replace(/\//g, '\\').toLowerCase() : s);
  const rel = pathMod.relative(pathMod.resolve(norm(parent)), pathMod.resolve(norm(child)));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !rel.startsWith('../') && !pathMod.isAbsolute(rel));
}

async function isRegularFile(p) {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

const HEX64 = /^[0-9a-f]{64}$/;
export const MAX_TEXT_FILE_BYTES = 64 * 1024;
// O_NONBLOCK：管道 / 设备不会卡在 open；O_NOFOLLOW：lstat 之后、open 之前被换成符号链接也打不开。两个标志 Windows 都没有，按 0 处理
const HASH_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

// 给运行时安装目录里的文件算 sha256，全程只用一个 fd：先以非阻塞方式打开，对同一个 fd 做 fstat 只认普通文件，再从这个 fd 流式读。
// 管道（阻塞打开会永远等写端）、目录、设备（读入无界流）与末级符号链接（内容可能在安装目录之外）一律拒收；
// 可执行文件、配套动态库与主题样式表的哈希都走这里。
export async function sha256RegularFile(p) {
  const { handle } = await openRegularFile(p);
  try {
    const hash = createHash('sha256');
    await new Promise((resolve, reject) => {
      createReadStream('', { fd: handle.fd, autoClose: false, highWaterMark: 1024 * 1024 })
        .on('data', d => hash.update(d)).on('end', resolve).on('error', reject);
    });
    return hash.digest('hex');
  } finally {
    await handle.close().catch(() => {});
  }
}

// 单 fd 打开安装目录里的文件并核对是普通文件：lstat 拒末级符号链接 → 非阻塞打开 → 对同一个 fd 做 fstat。
// 返回的 { handle, st } 交给调用方关闭；拒收一律抛 Error，由调用方映射成规范的环境错误（exit 3）。
async function openRegularFile(p) {
  let handle;
  try {
    if ((await lstat(p).catch(() => null))?.isSymbolicLink()) throw new Error(`是符号链接，不是普通文件：${p}`);
    handle = await open(p, HASH_OPEN_FLAGS);
    const st = await handle.stat();
    if (!st.isFile()) throw new Error(`不是普通文件：${p}`);
    return { handle, st };
  } catch (e) {
    if (handle) await handle.close().catch(() => {});
    throw e;
  }
}

// 同一个受检 fd 读出小文本文件（VERSION）：先校验 fstat 大小上限再做有界读取（最多 maxBytes + 1 字节），
// 一次读取同时得到文本与所读字节的 sha256；超出上限即 Fail-Closed 抛错。
export async function readRegularTextFile(p, { maxBytes = MAX_TEXT_FILE_BYTES, openFn = openRegularFile } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes 必须为非负整数：${maxBytes}`);
  }
  const { handle, st } = await openFn(p);
  try {
    if (!Number.isSafeInteger(st.size) || st.size < 0 || st.size > maxBytes) {
      throw new Error(`文本文件超过大小上限（${st.size} > ${maxBytes} 字节）：${p}`);
    }
    const limit = maxBytes + 1;
    const buf = Buffer.allocUnsafe(Math.min(limit, Math.max(st.size + 1, 4096)));
    const chunks = [];
    let total = 0;
    for (;;) {
      const readLen = Math.min(limit - total, buf.length);
      const { bytesRead } = await handle.read(buf, 0, readLen, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`文本文件读取字节超过上限（> ${maxBytes} 字节）：${p}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { text: body.toString('utf8').trim(), sha256: createHash('sha256').update(body).digest('hex') };
  } finally {
    await handle.close().catch(() => {});
  }
}

// 给运行时文件算哈希，并把守卫拒收（不是普通文件 / 读不了）映射成规范的环境错误（exit 3），而不是裸 Error。
async function hashRuntimeFile(p, code, reason) {
  try {
    return await sha256RegularFile(p);
  } catch {
    throw fail(EXIT.ENV, code, reason, BUILD_HINT);
  }
}

// 检查可选运行时附属文件（VERSION / 动态库 / 可执行文件）：用 lstat 区分真实缺失（ENOENT → null）与悬空/普通符号链接（Fail-Closed exit 3）。
export async function hashOptionalRuntimeFile(p, what, { lstatFn = lstat, hashFn = hashRuntimeFile } = {}) {
  let st;
  try {
    st = await lstatFn(p);
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw fail(EXIT.ENV, 'bad-runtime', `无法检查 R3D_BIN 的${what}：${p}`, BUILD_HINT);
  }
  if (st.isSymbolicLink()) {
    throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN 的${what}是符号链接（拒绝符号链接或悬空链接）：${p}`, REINSTALL_HINT);
  }
  return hashFn(p, 'bad-runtime', `R3D_BIN 的${what}不是普通文件或无法读取：${p}`);
}

// 构建清单来自磁盘，字段可能是任意 JSON：进报错文案前统一安全转字符串。
// 畸形值自带非函数 toString 时，直接模板插值会抛 TypeError，把该报 exit 3 的清单错变成 exit 1。
function manifestValueText(value) {
  if (value === undefined || value === null || value === '') return '缺失';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value) ?? String(value); } catch { return `<${typeof value}>`; }
}

export function platformKey(platform = process.platform, arch = process.arch) {
  const os = platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';
  return `${os}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
}

export function releasePlatformKey(platform = process.platform, arch = process.arch) {
  const os = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'linux';
  return `${os}-${arch === 'arm64' ? 'arm64' : 'x64'}`;
}

export function normalizeReleasePlatform(key) {
  const raw = String(key || '').trim().toLowerCase();
  if (raw === 'macos-arm64') return 'darwin-arm64';
  if (raw === 'macos-x64') return 'darwin-x64';
  if (raw === 'windows-x64') return 'win32-x64';
  if (raw === 'windows-arm64') return 'win32-arm64';
  return raw;
}

export function binaryFileName(binaryName = DEFAULT_BINARY_NAME, platform = process.platform) {
  return platform === 'win32' ? `${binaryName}.exe` : binaryName;
}

export function bundleLibName(platform = process.platform) {
  if (platform === 'darwin') return 'libbeiming_r3d_bundle.dylib';
  if (platform === 'win32') return 'beiming_r3d_bundle.dll';
  return 'libbeiming_r3d_bundle.so';
}

export function cacheRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'beiming');
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'beiming');
}

// 仅按注入 env 计算默认缓存根目录（env 为空对象时不回落到宿主 homedir，避免单测 env:{} 读到本机缓存）
function envScopedCacheRoot(env = process.env, platform = process.platform) {
  if (!env || typeof env !== 'object') return null;
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) return join(env.LOCALAPPDATA, 'beiming');
    if (env.USERPROFILE) return join(env.USERPROFILE, 'AppData', 'Local', 'beiming');
    return null;
  }
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, 'beiming');
  if (env.HOME) return join(env.HOME, '.cache', 'beiming');
  return null;
}

export function defaultReleaseCacheDirs(version, { env = process.env, platform = process.platform, arch = process.arch } = {}) {
  const ver = typeof version === 'string' ? version.trim() : '';
  const base = envScopedCacheRoot(env, platform);
  if (!ver || !base) return [];
  const primary = releasePlatformKey(platform, arch);
  const legacy = platformKey(platform, arch);
  const dirs = [join(base, 'r3d', ver, primary)];
  if (legacy !== primary) dirs.push(join(base, 'r3d', ver, legacy));
  return dirs;
}

// 在默认缓存中自动发现已通过发版模式（installMode === 'release'）安装的运行时；
// 只认带 .beiming-runtime.json 且 installMode === 'release' 的落盘目录，不会误命中旧源码构建缓存。
export function discoverCachedRuntime({
  env = process.env,
  lock = null,
  version = null,
  binaryName = DEFAULT_BINARY_NAME,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const targetVersion = (typeof version === 'string' && version.trim()) || (typeof lock?.version === 'string' ? lock.version.trim() : '');
  const targetBinName = (typeof binaryName === 'string' && binaryName.trim()) || lock?.binaryName || DEFAULT_BINARY_NAME;
  const binFile = binaryFileName(targetBinName, platform);
  for (const dir of defaultReleaseCacheDirs(targetVersion, { env, platform, arch })) {
    const markPath = join(dir, INSTALL_MARK);
    const exePath = join(dir, 'bin', binFile);
    if (!existsSync(markPath) || !existsSync(exePath)) continue;
    let meta;
    try {
      meta = JSON.parse(readFileSync(markPath, 'utf8'));
    } catch {
      continue;
    }
    if (meta && typeof meta === 'object' && !Array.isArray(meta) && meta.installMode === 'release') {
      return { exe: exePath, prefix: dir, installMode: 'release' };
    }
  }
  return null;
}

// 计算仓内 sourceDir（默认 packages/r3d）的精确 40 位 git tree 哈希：
// 若该目录已入库且工作区/暂存区零改动，直接返回 HEAD:<sourceDir>；否则用临时 GIT_INDEX_FILE 构造空索引、
// git add -- <sourceDir>（自动遵守 .gitignore，忽略 target/ 与 node_modules/）再 git write-tree --prefix=<sourceDir>/，
// 提交后与 git rev-parse HEAD:<sourceDir> 完全一致，同时能立刻检出未提交的源码改动。
export async function computeSourceTree(root = REPO_ROOT, sourceDir = DEFAULT_SOURCE_DIR, { run = runQuick, env = process.env } = {}) {
  const rel = String(sourceDir || DEFAULT_SOURCE_DIR).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    throw fail(EXIT.ENV, 'no-source', `找不到仓内运行时源码目录：${abs}`, reinstallHint(root));
  }
  const baseGitEnv = cleanGitEnv(env);
  const head = run('git', ['-C', root, 'rev-parse', '--verify', '-q', `HEAD:${rel}`], { env: baseGitEnv, timeoutMs: 15000, label: 'git rev-parse' });
  const headHash = head.status === 0 ? head.stdout.trim() : '';
  if (/^[0-9a-f]{40}$/.test(headHash)) {
    const st = run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all', '--', rel], { env: baseGitEnv, timeoutMs: 30000, label: 'git status' });
    if (st.status === 0 && !st.stdout.trim()) return headHash;
  }
  const tmpDir = await mkdtemp(join(tmpdir(), 'beiming-r3d-tree-'));
  const tmpIndex = join(tmpDir, 'index');
  const gitEnv = cleanGitEnv(env, { GIT_INDEX_FILE: tmpIndex });
  try {
    // 有 HEAD 时从 HEAD 初始化临时索引，保证 Windows（core.filemode=false / core.symlinks=false）上保留 100755 与 120000 模式位，
    // 再用 git add --all -- <rel> 反映工作树中的增删改，确保未提交漂移仍会被检出。
    const hasHead = run('git', ['-C', root, 'rev-parse', '--verify', '-q', 'HEAD'], { env: gitEnv, timeoutMs: 15000, label: 'git rev-parse' }).status === 0;
    const init = run('git', ['-C', root, ...(hasHead ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'])], { env: gitEnv, timeoutMs: 30000, label: 'git read-tree' });
    if (init.status !== 0) {
      throw fail(EXIT.ENV, 'git', `无法初始化临时 git 索引：${(init.stderr || init.stdout || '').trim().slice(0, 200)}`, '确认当前目录在有效的 git 工作树中');
    }
    const add = run('git', ['-C', root, 'add', '--all', '--', rel], { env: gitEnv, timeoutMs: 120000, label: 'git add' });
    if (add.status !== 0) {
      throw fail(EXIT.ENV, 'git', `计算 ${rel} 树哈希失败（git add）：${(add.stderr || add.stdout || '').trim().slice(0, 200)}`, '检查 git 状态与目录权限');
    }
    const write = run('git', ['-C', root, 'write-tree', `--prefix=${rel}/`], { env: gitEnv, timeoutMs: 60000, label: 'git write-tree' });
    const hash = write.status === 0 ? write.stdout.trim() : '';
    if (!/^[0-9a-f]{40}$/.test(hash)) {
      throw fail(EXIT.ENV, 'git', `计算 ${rel} 树哈希失败（git write-tree）：${(write.stderr || write.stdout || '').trim().slice(0, 200)}`, '确认源码目录非空且位于 git 工作树中');
    }
    return hash;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// 解析 R3D_BIN 的规范目标路径并校验为普通文件（按需校验可执行权限）：悬空链接、循环链接与非普通文件一律 Fail-Closed。
async function resolveRuntimeBinaryPath(exe, { allowMissing = false, requireExecutable = true } = {}) {
  let lst;
  try {
    lst = await lstat(exe);
  } catch (e) {
    if (allowMissing && e?.code === 'ENOENT') return null;
    throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN 指向的文件不存在或无法访问：${exe}`, REINSTALL_HINT);
  }
  let real;
  try {
    real = await realpath(exe);
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN ${lst.isSymbolicLink() ? '是悬空或无法解析的符号链接' : '路径无法规范解析'}：${exe}`, REINSTALL_HINT);
  }
  let realStat;
  try {
    realStat = await lstat(real);
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN 解析后的目标无法访问：${real}`, REINSTALL_HINT);
  }
  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN 指向的不是普通文件：${real}`, REINSTALL_HINT);
  }
  if (requireExecutable) {
    try {
      await access(real, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    } catch {
      throw fail(EXIT.ENV, 'bad-runtime', `R3D_BIN 指向的文件不存在或不可执行：${real}`, REINSTALL_HINT);
    }
  }
  return real;
}

export async function resolveRuntime({
  env = process.env,
  cwd = process.cwd(),
  root = REPO_ROOT,
  lock,
  sourceTree,
  releaseManifest = null,
  releaseManifestPath = null,
} = {}) {
  lock ??= await loadLock(root);
  const rawEnv = typeof env?.R3D_BIN === 'string' && env.R3D_BIN.trim() ? env.R3D_BIN.trim() : '';
  let exe = rawEnv ? resolve(cwd, rawEnv) : null;
  if (!exe) {
    const discovered = discoverCachedRuntime({
      env,
      lock,
      binaryName: lock.binaryName || DEFAULT_BINARY_NAME,
    });
    if (discovered) exe = discovered.exe;
  }
  if (!exe) {
    throw fail(EXIT.ENV, 'no-runtime', '没有设置 R3D_BIN，默认缓存里也没有装好的原生运行时', BUILD_HINT);
  }
  const real = await resolveRuntimeBinaryPath(exe, { allowMissing: false, requireExecutable: true });
  const prefix = resolve(dirname(real), '..');
  const manifestFile = join(prefix, INSTALL_MARK);
  let meta = null;
  let metaReadErr = false;
  try {
    meta = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch {
    metaReadErr = true;
  }

  // 发版安装模式（installMode === 'release'）：装包态零 packages/r3d 与零 git 依赖，直接按 runtime-release.json 与本地清单双重 SHA-256 校验
  if (!metaReadErr && meta && typeof meta === 'object' && !Array.isArray(meta) && meta.installMode === 'release') {
    const RELEASE_HINT = reinstallHint(root);
    const of = m => (typeof m.releaseTag === 'string' && m.releaseTag ? `（${manifestValueText(m.releaseTag)}）` : '');
    const hasExplicitManifest = releaseManifest !== null || (typeof releaseManifestPath === 'string' && Boolean(releaseManifestPath.trim()));
    const forbidden = forbiddenCacheRoots({ env, installRoot: prefix });
    let rel;
    if (releaseManifest !== null) {
      rel = releaseManifest;
    } else if (typeof releaseManifestPath === 'string' && releaseManifestPath.trim()) {
      const explicitRes = readJsonNoFollowOutsideCacheSync(releaseManifestPath.trim(), forbidden);
      if (!explicitRes.ok) {
        throw fail(EXIT.ENV, 'bad-runtime', explicitRes.message, RELEASE_HINT);
      }
      rel = explicitRes.value;
    } else {
      rel = await loadReleaseManifest(root);
    }
    if (!rel || typeof rel !== 'object' || Array.isArray(rel) || !rel.platforms || typeof rel.platforms !== 'object') {
      throw fail(EXIT.ENV, 'bad-runtime', '找不到或无法读取发版清单 engine/native/runtime-release.json', RELEASE_HINT);
    }
    const relPlat = releasePlatformKey();
    let relEntry = rel.platforms[relPlat];
    if (!relEntry || typeof relEntry !== 'object') {
      throw fail(EXIT.ENV, 'bad-runtime', `发版清单缺少当前平台 ${relPlat} 的条目`, RELEASE_HINT);
    }
    if (!hasAllTrustAnchorHashes(relEntry)) {
      // 发版只把校验值写进 npm 包和发布附件、不回写仓库：检出清单为 pending-ci 或四项哈希不全时，绝不信任可写缓存里的 .beiming-runtime.json，
      // 仅允许从缓存目录之外匹配的已安装 beiming-engine-server 不可变发版清单锚定哈希，否则 Fail-Closed
      if (relEntry.status !== 'pending-ci' || hasExplicitManifest) {
        throw fail(EXIT.ENV, 'bad-runtime', `发版清单中平台 ${relPlat} 的 SHA-256 尚未就绪（${manifestValueText(relEntry.status)}）`, RELEASE_HINT);
      }
      const ext = resolveExternalReleaseManifestSync({ env, root, lock, installRoot: prefix });
      if (!ext.ok) {
        const code = ext.reason === 'sourceTree-mismatch' ? 'runtime-stale'
          : ext.reason === 'version-mismatch' ? 'runtime-version' : 'bad-runtime';
        throw fail(EXIT.ENV, code, `装好的渲染程序${of(meta)}没法核对，不能用：${ext.message}`, RELEASE_HINT);
      }
      rel = ext.manifest;
      relEntry = rel.platforms[relPlat];
    }
    if (typeof lock.version === 'string' && lock.version && rel.version !== lock.version) {
      throw fail(EXIT.ENV, 'runtime-version', `发版清单版本 ${manifestValueText(rel.version)} 与 runtime.lock.json 锁定版本 ${lock.version} 不符`, RELEASE_HINT);
    }
    if (typeof lock.sourceTree === 'string' && lock.sourceTree && rel.sourceTree && rel.sourceTree !== lock.sourceTree) {
      throw fail(EXIT.ENV, 'runtime-stale', `发版清单 sourceTree ${manifestValueText(rel.sourceTree)} 与 runtime.lock.json 锁定值 ${lock.sourceTree} 不符`, RELEASE_HINT);
    }
    const expectedSourceTree = rel.sourceTree || lock.sourceTree || '';
    if (expectedSourceTree && meta.sourceTree !== expectedSourceTree) {
      throw fail(EXIT.ENV, 'runtime-stale', `已安装运行时的 sourceTree（${manifestValueText(meta.sourceTree)}）与发版清单（${expectedSourceTree}）不一致`, RELEASE_HINT);
    }
    const versionFile = join(prefix, 'share', 'beiming_r3d', 'VERSION');
    let version;
    let versionSha256;
    try {
      ({ text: version, sha256: versionSha256 } = await readRegularTextFile(versionFile));
    } catch {
      throw fail(EXIT.ENV, 'bad-runtime', `找不到运行时版本声明 ${versionFile}，或它不是普通文件`, RELEASE_HINT);
    }
    if (version !== rel.version || (typeof meta.version === 'string' && meta.version && version !== meta.version)) {
      throw fail(EXIT.ENV, 'runtime-version', `发版清单锁定版本是 ${rel.version}，已安装运行时是 ${version}`, RELEASE_HINT);
    }
    const binarySha256 = await hashRuntimeFile(real, 'bad-runtime', `运行时可执行文件不是普通文件或无法读取：${real}`);
    if (typeof meta.binarySha256 !== 'string' || !HEX64.test(meta.binarySha256) || meta.binarySha256 !== binarySha256) {
      throw fail(EXIT.ENV, 'runtime-hash', `可执行文件 sha256 ${binarySha256} 与安装清单不符（可执行文件被替换或改动过）`, RELEASE_HINT);
    }
    if (relEntry.binarySha256 !== binarySha256) {
      throw fail(EXIT.ENV, 'runtime-hash', `装好的渲染程序${of(meta)}和发版登记${of(rel)}里的不是同一份，不能用：${real}`, RELEASE_HINT);
    }
    const expectedBundleLib = bundleLibName();
    if (meta.bundleLibName !== expectedBundleLib || (relEntry.bundleLibName && relEntry.bundleLibName !== expectedBundleLib)) {
      throw fail(EXIT.ENV, 'runtime-hash', `配套动态库名（${manifestValueText(meta.bundleLibName)}）与当前平台期望值 ${expectedBundleLib} 不符`, RELEASE_HINT);
    }
    const libFile = join(dirname(real), expectedBundleLib);
    if (!existsSync(libFile)) {
      throw fail(EXIT.ENV, 'runtime-hash', `缺少配套动态库 ${libFile}`, RELEASE_HINT);
    }
    const bundleSha256 = await hashRuntimeFile(libFile, 'runtime-hash', `配套动态库 ${basename(libFile)} 不是普通文件或无法读取`);
    if (meta.bundleSha256 !== bundleSha256 || relEntry.bundleSha256 !== bundleSha256) {
      throw fail(EXIT.ENV, 'runtime-hash', `配套动态库 ${basename(libFile)} 的 sha256 ${bundleSha256} 与发版清单或安装清单不符`, RELEASE_HINT);
    }
    if (typeof meta.sdkSha256 !== 'string' || !HEX64.test(meta.sdkSha256)) {
      throw fail(EXIT.ENV, 'runtime-hash', `安装清单缺少有效的 SDK 完整性哈希（${manifestValueText(meta.sdkSha256)}）`, RELEASE_HINT);
    }
    const sdkDir = join(prefix, 'share', 'beiming_r3d', 'sdk');
    let sdkSha256;
    try {
      sdkSha256 = hashSdkTree(sdkDir);
    } catch {
      throw fail(EXIT.ENV, 'runtime-hash', `缺少或无法读取运行时 SDK 目录 ${sdkDir}`, RELEASE_HINT);
    }
    if (sdkSha256 !== meta.sdkSha256 || typeof relEntry.sdkSha256 !== 'string' || !HEX64.test(relEntry.sdkSha256) || sdkSha256 !== relEntry.sdkSha256) {
      throw fail(EXIT.ENV, 'runtime-hash', `运行时 SDK 目录 ${sdkDir} 的哈希 ${sdkSha256} 与清单不符（SDK 被改动或残缺）`, RELEASE_HINT);
    }
    const themeFile = join(prefix, 'share', 'beiming_r3d', THEME_ASSET);
    const themeSha256 = await hashRuntimeFile(themeFile, 'runtime-hash', `缺少或无法读取运行时主题样式表 ${themeFile}`);
    if (typeof meta.themeSha256 !== 'string' || !HEX64.test(meta.themeSha256)
      || themeSha256 !== meta.themeSha256
      || typeof relEntry.themeSha256 !== 'string' || !HEX64.test(relEntry.themeSha256)
      || themeSha256 !== relEntry.themeSha256) {
      throw fail(EXIT.ENV, 'runtime-hash', `运行时主题样式表 ${themeFile} 的 sha256 ${themeSha256} 与清单不符（主题被改动或残缺）`, RELEASE_HINT);
    }
    return {
      exe,
      real,
      version,
      versionFile,
      versionSha256,
      manifestFile,
      sourceTree: expectedSourceTree,
      platform: platformKey(),
      releasePlatform: relPlat,
      installMode: 'release',
      binarySha256,
      bundleSha256,
      sdkSha256,
      themeSha256,
      lock,
      verified: true,
      problems: [],
    };
  }

  // 源码构建模式（D21 默认路径）：严格核对仓内 packages/r3d 源码树哈希 + 构建清单 + VERSION + 四项 SHA-256
  const sourceDir = lock.sourceDir || DEFAULT_SOURCE_DIR;
  const liveSourceTree = sourceTree ?? await computeSourceTree(root, sourceDir, { env });
  if (!/^[0-9a-f]{40}$/.test(lock.sourceTree || '') || liveSourceTree !== lock.sourceTree) {
    throw fail(EXIT.ENV, 'source-drift', `仓内源码 ${sourceDir} 的树哈希 ${liveSourceTree} 与 runtime.lock.json 锁定值 ${lock.sourceTree || '缺失'} 不符`,
      '运行 node engine/native/runtime.mjs build --update-lock 重新构建并刷新锁文件');
  }
  if (metaReadErr) {
    throw fail(EXIT.ENV, 'bad-runtime', `找不到或无法读取运行时构建清单 ${manifestFile}`, BUILD_HINT);
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw fail(EXIT.ENV, 'bad-runtime', `运行时构建清单格式非法：${manifestFile}`, BUILD_HINT);
  }
  if (meta.sourceTree !== liveSourceTree) {
    throw fail(EXIT.ENV, 'runtime-stale', `R3D_BIN 构建时的源码树哈希 ${manifestValueText(meta.sourceTree)} 与当前 ${sourceDir}（${liveSourceTree}）不一致（运行时已过期）`, BUILD_HINT);
  }
  const versionFile = join(prefix, 'share', 'beiming_r3d', 'VERSION');
  // VERSION 与可执行文件、动态库、主题样式表走同一套单 fd 守卫：符号链接（哪怕指向同文本的普通文件）、管道、目录、设备
  // 一律在这里按 env.bad-runtime 拒收，并在同一次读取里取出文本与 sha256 给 status 复用；否则会先报 verified: true，
  // 再由 status 对符号链接 VERSION 抛裸 Error，变成 exit 1 / failure.internal。
  let version;
  let versionSha256;
  try {
    ({ text: version, sha256: versionSha256 } = await readRegularTextFile(versionFile));
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `找不到运行时版本声明 ${versionFile}，或它不是普通文件（管道 / 目录 / 设备 / 符号链接或超过 ${MAX_TEXT_FILE_BYTES} 字节上限一律拒收）`,
      `构建目录需保留 bin/、share/beiming_r3d/ 与 ${INSTALL_MARK}；请重跑 node engine/native/runtime.mjs build`);
  }
  if (version !== lock.version) {
    throw fail(EXIT.ENV, 'runtime-version', `runtime.lock.json 锁定版本是 ${lock.version}，R3D_BIN 是 ${version}`, BUILD_HINT);
  }
  const binarySha256 = await hashRuntimeFile(real, 'bad-runtime', `R3D_BIN 指向的不是普通文件或无法读取：${real}`);
  if (typeof meta.binarySha256 !== 'string' || !HEX64.test(meta.binarySha256) || meta.binarySha256 !== binarySha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `R3D_BIN 的 sha256 ${binarySha256} 与构建清单记录 ${manifestValueText(meta.binarySha256)} 不符（可执行文件被替换或改动过）`, BUILD_HINT);
  }
  const expectedBundleLib = bundleLibName();
  if (meta.bundleLibName !== expectedBundleLib) {
    throw fail(EXIT.ENV, 'runtime-hash', `构建清单的 bundleLibName（${manifestValueText(meta.bundleLibName)}）与当前平台期望值 ${expectedBundleLib} 不符`, BUILD_HINT);
  }
  if (typeof meta.bundleSha256 !== 'string' || !HEX64.test(meta.bundleSha256)) {
    throw fail(EXIT.ENV, 'runtime-hash', `构建清单缺少有效的配套动态库 sha256（${manifestValueText(meta.bundleSha256)}）`, BUILD_HINT);
  }
  const libFile = join(dirname(real), expectedBundleLib);
  if (!existsSync(libFile)) {
    throw fail(EXIT.ENV, 'runtime-hash', `缺少配套动态库 ${libFile}`, BUILD_HINT);
  }
  const bundleSha256 = await hashRuntimeFile(libFile, 'runtime-hash', `配套动态库 ${basename(libFile)} 不是普通文件或无法读取`);
  if (bundleSha256 !== meta.bundleSha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `配套动态库 ${basename(libFile)} 的 sha256 ${bundleSha256} 与构建清单记录 ${meta.bundleSha256} 不符`, BUILD_HINT);
  }
  if (typeof meta.sdkSha256 !== 'string' || !HEX64.test(meta.sdkSha256)) {
    throw fail(EXIT.ENV, 'runtime-hash', `构建清单缺少有效的 SDK 完整性哈希（${manifestValueText(meta.sdkSha256)}）`, BUILD_HINT);
  }
  const sdkDir = join(prefix, 'share', 'beiming_r3d', 'sdk');
  let sdkSha256;
  try {
    sdkSha256 = hashSdkTree(sdkDir);
  } catch {
    throw fail(EXIT.ENV, 'runtime-hash', `缺少或无法读取运行时 SDK 目录 ${sdkDir}`, BUILD_HINT);
  }
  if (sdkSha256 !== meta.sdkSha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `运行时 SDK 目录 ${sdkDir} 的哈希 ${sdkSha256} 与构建清单记录 ${meta.sdkSha256} 不符（SDK 被改动或残缺）`, BUILD_HINT);
  }
  // 运行时启动时按 BEIMING_R3D_HOME 读取主题样式表 theme.css：缺文件（旧缓存）、清单缺 themeSha256（旧清单）或内容被改动，
  // 要在入口预检就拒收，而不是等到运行时读样式表时才失败。
  const themeFile = join(prefix, 'share', 'beiming_r3d', THEME_ASSET);
  const themeSha256 = await hashRuntimeFile(themeFile, 'runtime-hash', `缺少或无法读取运行时主题样式表 ${themeFile}`);
  if (typeof meta.themeSha256 !== 'string' || !HEX64.test(meta.themeSha256)) {
    throw fail(EXIT.ENV, 'runtime-hash', `构建清单缺少有效的主题样式表 sha256（${manifestValueText(meta.themeSha256)}）`, BUILD_HINT);
  }
  if (themeSha256 !== meta.themeSha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `运行时主题样式表 ${themeFile} 的 sha256 ${themeSha256} 与构建清单记录 ${meta.themeSha256} 不符（主题被改动或残缺）`, BUILD_HINT);
  }
  return {
    exe,
    real,
    version,
    versionFile,
    versionSha256,
    manifestFile,
    sourceTree: liveSourceTree,
    platform: platformKey(),
    installMode: 'source',
    binarySha256,
    bundleSha256,
    sdkSha256,
    themeSha256,
    lock,
    verified: true,
    problems: [],
  };
}

// <dest> 不存在、是空目录、或是本工具构建的（带 .beiming-runtime.json 普通文件）才允许整个替换；否则拒绝（exit 2），一个文件都不动
export async function assertReplaceable(dest) {
  let st;
  try {
    st = await lstat(dest);
  } catch (e) {
    if (e?.code === 'ENOENT') return;
    throw fail(EXIT.USAGE, 'dest', `无法检查目标路径 ${dest}：${e?.message || e}`, '给一个新目录，或省略 --dest 用默认缓存位置');
  }
  if (st.isSymbolicLink()) {
    throw fail(EXIT.USAGE, 'dest', `${dest} 是符号链接，拒绝替换`, '给一个真实目录路径，或省略 --dest 用默认缓存位置');
  }
  if (!st.isDirectory()) {
    throw fail(EXIT.USAGE, 'dest', `${dest} 不是目录`, '给一个新目录，或省略 --dest 用默认缓存位置');
  }
  let entries;
  try { entries = await readdir(dest); } catch { throw fail(EXIT.USAGE, 'dest', `无法读取目录 ${dest}`, '给一个新目录，或省略 --dest 用默认缓存位置'); }
  if (!entries.length) return;
  if (!entries.includes(INSTALL_MARK)) {
    throw fail(EXIT.USAGE, 'dest-not-empty', `${dest} 里已有 ${entries.length} 项内容，且不是本工具构建的运行时（没有 ${INSTALL_MARK}）：拒绝覆盖`, '给一个新的空目录，或省略 --dest 用默认缓存位置');
  }
  let markStat;
  try { markStat = await lstat(join(dest, INSTALL_MARK)); } catch { markStat = null; }
  if (!markStat || !markStat.isFile()) {
    throw fail(EXIT.USAGE, 'dest-not-empty', `${dest} 中的 ${INSTALL_MARK} 不是普通文件：拒绝覆盖`, '给一个新的空目录，或省略 --dest 用默认缓存位置');
  }
}

// 每条片子都会写的两种引用：主包与它的子路径。运行时打包时要把它们改写到自己的 SDK 副本上
const BUNDLE_PROBE_FILM = `import { AbsoluteFill, Composition, registerRoot } from 'beiming-r3d';
import { AmbientLight } from 'beiming-r3d/light';

const Probe = () => (
  <AbsoluteFill>
    <AmbientLight />
  </AbsoluteFill>
);

registerRoot(() => <Composition id="probe" component={Probe} width={320} height={180} fps={24} durationInFrames={1} />);
`;

// --version 只证明可执行文件能启动；主包名与 SDK 目录对不上的运行时照样能编出、能报版本，却一条片子也打不了包。
// 所以装好之后立刻用它给最小片子真打一次包（不启动 GPU），打不出就撤回这次安装。
// 要在改名之后跑：Windows 上目录里有文件被占用就改不了名，而打包会读写暂存目录里的 SDK 与 node_modules。
// 生产默认走可中断的异步 spawnFn（spawnStream），把探针进程纳入 children 追踪集合，避免 120s 窗口内阻塞信号处理；
// 仅当调用方显式注入非 runQuick 的测试桩时保持向后兼容。probe 临时目录在 mkdtemp 后立即登记幂等 onCleanup，防止信号中断后跳过 finally 泄漏 TMPDIR。
async function assertRuntimeBundles(bin, {
  env,
  run = runQuick,
  spawnFn = spawnStream,
  binaryName,
  onCleanupFn = onCleanup,
  offCleanupFn = offCleanup,
  rmFn = rm,
  rmRetries = LOCK_MAX_RETRIES,
  rmRetryDelayMs = LOCK_RETRY_DELAY_MS,
}) {
  const dir = await mkdtemp(join(tmpdir(), 'beiming-r3d-probe-'));
  let cleanupPromise = null;
  const cleanProbeDir = () => {
    if (!cleanupPromise) {
      cleanupPromise = Promise.resolve()
        .then(() => rmFn(dir, { recursive: true, force: true, maxRetries: rmRetries, retryDelay: rmRetryDelayMs }))
        .catch(() => {});
    }
    return cleanupPromise;
  };
  const dropProbe = onCleanupFn(cleanProbeDir);
  try {
    const film = join(dir, 'probe.tsx');
    await writeFile(film, BUNDLE_PROBE_FILM);
    const probeArgs = ['bundle', film, '--composition-bundle', '-o', join(dir, 'probe.js')];
    // 关掉运行时的打包缓存：每次都真打包，也不往使用者的缓存目录里写东西
    const probeEnv = runtimeExecEnv(env, { BEIMING_R3D_BUNDLE_CACHE: '0' });
    const useCustomRun = typeof run === 'function' && run !== runQuick;
    let status;
    let signal;
    let stdout;
    let stderr;
    if (useCustomRun) {
      const res = await run(bin, probeArgs, {
        cwd: dir,
        env: probeEnv,
        timeoutMs: 120000,
        label: `${binaryName} bundle`,
      });
      status = res.status;
      signal = res.signal;
      stdout = res.stdout;
      stderr = res.stderr;
    } else {
      const res = await spawnFn(bin, probeArgs, {
        cwd: dir,
        env: probeEnv,
        timeoutMs: 120000,
        quiet: true,
        label: `${binaryName} bundle`,
      });
      status = res.code;
      signal = res.signal;
      stdout = res.stdout;
      stderr = res.stderr;
    }
    if (status !== 0) {
      const said = (stderr || stdout || '').trim().split(/\r?\n/).slice(-4).join(' ').slice(0, 600);
      throw fail(
        EXIT.FAIL,
        'runtime-bundle',
        `刚编出的运行时打不了最小片子的包（退出码 ${status ?? signal}）：${said}`,
        "若输出是 Could not resolve '../<目录>/…'：packages/r3d/sdk/ 下主包的目录名，与 packages/r3d/runtime/bundle/src/rewrite.rs、packages/r3d/engine/bundle/src/edit.rs 里判断主包用的名字对不上，改成一致后重新 build",
      );
    }
  } finally {
    try {
      await cleanProbeDir();
    } finally {
      offCleanupFn(dropProbe);
    }
  }
}

export async function buildRuntime({
  root = REPO_ROOT,
  dest = null,
  targetDir = null,
  showcaseDir = null,
  keepDebuginfo = false,
  profile = 'release',
  updateLock = false,
  env = process.env,
  run = runQuick,
  spawnFn = spawnStream,
  renameFn = rename,
  rmFn = rm,
  renameRetries = LOCK_MAX_RETRIES,
  renameRetryDelayMs = LOCK_RETRY_DELAY_MS,
  onCleanupFn = onCleanup,
  offCleanupFn = offCleanup,
  probeWritable = undefined,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const buildProfile = String(profile || 'release').trim();
  if (buildProfile !== 'release' && buildProfile !== 'dist') {
    throw fail(EXIT.USAGE, 'bad-profile', `不支持的 Cargo profile：${buildProfile}`, '可选值为 release 或 dist');
  }
  const lock = await loadLock(root);
  const sourceDir = lock.sourceDir || DEFAULT_SOURCE_DIR;
  const binaryName = lock.binaryName || DEFAULT_BINARY_NAME;
  const sourceRoot = join(root, sourceDir);
  if (!existsSync(join(sourceRoot, 'Cargo.toml'))) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${join(sourceRoot, 'Cargo.toml')}`, '确认仓内 packages/r3d/ 源码完整');
  }
  const srcSdkDir = join(sourceRoot, 'sdk');
  if (!existsSync(srcSdkDir)) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${srcSdkDir}`, '确认仓内 packages/r3d/sdk/ 源码完整');
  }
  // 运行时启动要读取主题样式表：源文件缺失就在耗时的 cargo build 之前拒绝，不留下一个装完才坏的运行时
  const srcThemeFile = join(sourceRoot, THEME_ASSET);
  if (!await isRegularFile(srcThemeFile)) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${srcThemeFile}`, '确认仓内 packages/r3d/ 源码完整（运行时主题样式表不得缺失）');
  }
  const cargoCheck = run('cargo', ['--version'], { env, timeoutMs: 15000, label: 'cargo' });
  if (cargoCheck.status !== 0) {
    throw fail(EXIT.ENV, 'missing-program', `cargo 不可用：${(cargoCheck.stderr || cargoCheck.stdout || '').trim()}`, '安装 Rust 工具链（https://rustup.rs）并把 ~/.cargo/bin 加进 PATH');
  }
  const bunCheck = run('bun', ['--version'], { env, timeoutMs: 15000, label: 'bun' });
  if (bunCheck.status !== 0) {
    throw fail(EXIT.ENV, 'missing-program', `bun 不可用：${(bunCheck.stderr || bunCheck.stdout || '').trim()}`, '安装 Bun（https://bun.sh）并把 ~/.bun/bin 加进 PATH');
  }
  // packages/r3d/sdk 的 bun.lock 是 lockfileVersion 2，bun 1.4 起才能按锁原样安装（--frozen-lockfile）
  const [bunMajor, bunMinor] = ((bunCheck.stdout || '').match(/(\d+)\.(\d+)/) || [0, 0, 0]).slice(1).map(Number);
  if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 4)) {
    throw fail(EXIT.ENV, 'missing-program', `bun ${(bunCheck.stdout || '').trim() || '版本未知'} 太旧：packages/r3d/sdk 的 bun.lock 要用 bun 1.4 或更新版本才能按锁安装`, '运行 bun upgrade 升到 1.4 或更新版本后重试');
  }
  const sourceTree = await computeSourceTree(root, sourceDir, { run, env });
  const platKey = platformKey(platform, arch);
  const { targetDir: resolvedTargetDir } = resolveR3dTargetDir({
    explicitTargetDir: targetDir,
    env,
    platform,
    ...(probeWritable ? { probeWritable } : {}),
  });
  const resolvedDest = resolve(dest || join(cacheRoot(env, platform), 'r3d', sourceTree, platKey));
  const effectiveShowcaseDir = showcaseDir || findShowcaseDir(root, { env }) || findShowcaseDir(process.cwd(), { env });
  const runTargetGuard = phase => {
    if (!effectiveShowcaseDir) return;
    try {
      assertR3dTargetGuard({ showcaseDir: effectiveShowcaseDir, targetDir: resolvedTargetDir, platform });
    } catch (err) {
      throw fail(EXIT.FAIL, 'r3d-target-guard', `${phase} target 门禁失败：${err.message}`, '将 --target-dir / BEIMING_R3D_TARGET_DIR / CARGO_TARGET_DIR 指向 showcase 外的共享目录，并清理 showcase 下的 target / r3d-target*');
    }
  };
  runTargetGuard('构建前');

  const [canonRoot, canonDest, canonTarget] = await Promise.all([
    canonicalPath(root),
    canonicalPath(resolvedDest),
    canonicalPath(resolvedTargetDir),
  ]);
  if (isSameOrInside(canonDest, canonRoot, platform) || isSameOrInside(canonRoot, canonDest, platform)) {
    throw fail(EXIT.USAGE, 'dest-in-repo', `安装目录 ${resolvedDest} 位于仓库 ${root} 内或包含仓库目录：拒绝写入`, '将 --dest / XDG_CACHE_HOME / LOCALAPPDATA 指向仓库外的缓存目录');
  }
  if (isSameOrInside(canonTarget, canonRoot, platform)) {
    throw fail(EXIT.USAGE, 'target-in-repo', `Cargo 构建目录 ${resolvedTargetDir} 位于仓库 ${root} 内：拒绝写入`, '将 --target-dir / CARGO_TARGET_DIR 指向仓库外的缓存目录');
  }
  if (isSameOrInside(canonDest, canonTarget, platform) || isSameOrInside(canonTarget, canonDest, platform)) {
    throw fail(EXIT.USAGE, 'dest-target-overlap', `安装目录 ${resolvedDest} 与 Cargo 构建目录 ${resolvedTargetDir} 重叠或互为父子：拒绝构建`, '为 --dest 与 --target-dir 指定互不重叠的仓库外目录');
  }
  await assertReplaceable(resolvedDest);

  const cargoEnv = buildR3dCargoEnv(env, { platform, targetDir: resolvedTargetDir, keepDebuginfo });
  const cargoProfileArgs = buildProfile === 'dist' ? ['--profile', 'dist'] : ['--release'];
  log(`构建仓内运行时 ${sourceDir}（profile ${buildProfile}，tree ${sourceTree.slice(0, 12)}，target ${resolvedTargetDir}）……`);
  const t0 = performance.now();
  let buildRes;
  let buildErr = null;
  try {
    buildRes = await spawnFn('cargo', ['build', ...cargoProfileArgs, '--locked', '-p', 'beiming-r3d-cli', '--no-default-features', '--target-dir', resolvedTargetDir], {
      cwd: sourceRoot,
      env: cargoEnv,
      timeoutMs: 60 * 60 * 1000,
      label: 'cargo build beiming-r3d-cli',
    });
  } catch (err) {
    buildErr = err;
    throw err;
  } finally {
    if (buildErr || (buildRes && buildRes.code !== 0)) {
      try { runTargetGuard('构建后'); } catch (guardErr) { warn(guardErr.message); }
    } else {
      runTargetGuard('构建后');
    }
  }
  if (buildRes.code !== 0) {
    throw fail(EXIT.FAIL, 'cargo-build', `cargo build 失败（退出码 ${buildRes.code ?? buildRes.signal}）`, '检查 Rust / Xcode Metal（macOS）或系统构建依赖后重试');
  }
  const postBuildTree = await computeSourceTree(root, sourceDir, { run, env });
  if (postBuildTree !== sourceTree) {
    throw fail(EXIT.ENV, 'source-drift', `构建期间仓内源码 ${sourceDir} 发生变化（构建前 ${sourceTree.slice(0, 12)}，构建后 ${postBuildTree.slice(0, 12)}）`, '确认 Cargo 构建未改写仓内文件（含 Cargo.lock）且无并发改动后重试');
  }
  const binFile = binaryFileName(binaryName, platform);
  const builtBin = join(resolvedTargetDir, buildProfile, binFile);
  if (!existsSync(builtBin)) {
    throw fail(EXIT.FAIL, 'cargo-output', `构建成功但找不到可执行文件：${builtBin}`, '确认 packages/r3d/engine/cli/Cargo.toml 的 bin 名称与 runtime.lock.json 的 binaryName 一致');
  }
  const libFile = bundleLibName(platform);
  const builtLib = join(resolvedTargetDir, buildProfile, libFile);
  if (!existsSync(builtLib)) {
    throw fail(EXIT.FAIL, 'cargo-output', `构建成功但找不到配套动态库：${builtLib}`, '确认未跳过 bundle 动态库构建且 packages/r3d/runtime/react 构建完整');
  }

  await mkdir(dirname(resolvedDest), { recursive: true });
  const staging = await mkdtemp(join(dirname(resolvedDest), `.${basename(resolvedDest)}.part-`));
  const retryOpts = { renameFn, maxRetries: renameRetries, retryDelayMs: renameRetryDelayMs };
  // 生命周期状态机：覆盖 staging → backed_up → swapped → verified → done，防信号中断遗留未校验目录或 .old-*，并避免与正常回滚竞态重入
  const state = {
    phase: 'staging',
    backup: null,
    inFlight: null,
    rolledBack: false,
    cleanupRequested: false,
    cleanupPromise: null,
  };
  const rmQuietlyOrWarn = async (target, desc) => {
    try {
      await rmFn(target, { recursive: true, force: true, maxRetries: renameRetries, retryDelay: renameRetryDelayMs });
      return true;
    } catch (rmErr) {
      warn(`未能清理${desc} ${target}（${rmErr?.code || rmErr?.message || rmErr}），请手动删除`);
      return false;
    }
  };
  const runTransition = fn => {
    if (state.inFlight) return state.inFlight;
    const p = (async () => {
      try {
        return await fn();
      } finally {
        state.inFlight = null;
      }
    })();
    state.inFlight = p;
    return p;
  };
  const rollbackBackedUp = async (causeErr, reason) => {
    if (state.backup) {
      try {
        await renameWithRetry(state.backup, resolvedDest, retryOpts);
      } catch (restoreErr) {
        const msg = `${reason}，且从备份 ${state.backup} 恢复 ${resolvedDest} 失败（${restoreErr?.code || restoreErr?.message || restoreErr}）`
          + (causeErr ? `；原始错误：${causeErr.message || causeErr}` : '');
        warn(msg);
        const err = fail(
          EXIT.FAIL,
          'runtime-rollback',
          msg,
          `旧安装备份仍保留在 ${state.backup}；请排查占用后手动将 ${state.backup} 改名回 ${resolvedDest}`,
        );
        if (causeErr) err.cause = causeErr;
        throw err;
      }
      state.backup = null;
    }
    state.rolledBack = true;
    state.phase = 'done';
    await rmQuietlyOrWarn(staging, '暂存目录');
  };
  // 严禁回滚前原地 rm(resolvedDest)：先原子移走失败目录再原子恢复备份，确保不会先删掉 INSTALL_MARK 导致旧安装孤立为 .old-*
  const rollbackSwapped = async (causeErr, reason) => {
    const failedDir = join(
      dirname(resolvedDest),
      `.${basename(resolvedDest)}.failed-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`,
    );
    try {
      await renameWithRetry(resolvedDest, failedDir, retryOpts);
    } catch (moveErr) {
      const backupHint = state.backup ? `；旧安装备份完整保留在 ${state.backup}` : '';
      const msg = `${reason}，且将失败目录 ${resolvedDest} 移至 ${failedDir} 失败（${moveErr?.code || moveErr?.message || moveErr}）${backupHint}`
        + (causeErr ? `；原始错误：${causeErr.message || causeErr}` : '');
      warn(msg);
      const err = fail(
        EXIT.FAIL,
        'runtime-rollback',
        msg,
        state.backup
          ? `请先排查占用 ${resolvedDest} 的进程，然后手动移走或删除 ${resolvedDest}，并将 ${state.backup} 改名回 ${resolvedDest}`
          : `请先排查占用 ${resolvedDest} 的进程，然后手动移走或删除未校验的 ${resolvedDest}`,
      );
      if (causeErr) err.cause = causeErr;
      throw err;
    }
    if (state.backup) {
      try {
        await renameWithRetry(state.backup, resolvedDest, retryOpts);
      } catch (restoreErr) {
        const msg = `${reason}，已将失败目录移至 ${failedDir}，但从备份 ${state.backup} 恢复 ${resolvedDest} 失败（${restoreErr?.code || restoreErr?.message || restoreErr}）`
          + (causeErr ? `；原始错误：${causeErr.message || causeErr}` : '');
        warn(msg);
        const err = fail(
          EXIT.FAIL,
          'runtime-rollback',
          msg,
          `旧安装备份仍保留在 ${state.backup}（失败目录位于 ${failedDir}）；请排查占用后手动将 ${state.backup} 改名回 ${resolvedDest}`,
        );
        if (causeErr) err.cause = causeErr;
        throw err;
      }
      state.backup = null;
    }
    state.rolledBack = true;
    state.phase = 'done';
    await rmQuietlyOrWarn(failedDir, '失败构建目录');
  };
  const cleanupBackupOnly = async () => {
    if (state.backup) {
      const b = state.backup;
      state.backup = null;
      await rmQuietlyOrWarn(b, '旧备份目录');
    }
    state.phase = 'done';
  };
  const handleCleanup = async () => {
    state.cleanupRequested = true;
    if (state.cleanupPromise) return state.cleanupPromise;
    state.cleanupPromise = (async () => {
      while (state.inFlight) {
        await state.inFlight.catch(() => {});
      }
      if (state.phase === 'done') return;
      if (state.phase === 'staging') {
        await runTransition(async () => {
          if (state.phase !== 'staging') return;
          state.phase = 'done';
          await rmQuietlyOrWarn(staging, '暂存目录');
        });
        return;
      }
      if (state.phase === 'backed_up') {
        try {
          await runTransition(async () => {
            if (state.phase !== 'backed_up') return;
            try {
              await rollbackBackedUp(null, '构建替换前被中断');
            } finally {
              state.phase = 'done';
            }
          });
        } catch { /* rollbackBackedUp 已调用 warn 记录完整路径与原因，cli.mjs 会吞掉清理异常 */ }
        return;
      }
      if (state.phase === 'swapped') {
        try {
          await runTransition(async () => {
            if (state.phase !== 'swapped') return;
            try {
              await rollbackSwapped(null, '运行时打包校验期间被中断');
            } finally {
              state.phase = 'done';
            }
          });
        } catch { /* rollbackSwapped 已调用 warn 记录完整路径与原因，cli.mjs 会吞掉清理异常 */ }
        return;
      }
      if (state.phase === 'verified') {
        await runTransition(async () => {
          if (state.phase !== 'verified') return;
          await cleanupBackupOnly();
        });
      }
    })();
    try {
      await state.cleanupPromise;
    } finally {
      state.cleanupPromise = null;
    }
  };
  const dropLifecycle = onCleanupFn(handleCleanup);
  let version = lock.version;
  let binarySha256;
  let bundleSha256;
  let sdkSha256;
  let themeSha256;
  let exe;
  try {
    const stageBinDir = join(staging, 'bin');
    const stageShareDir = join(staging, 'share', 'beiming_r3d');
    const stageSdkDir = join(stageShareDir, 'sdk');
    await mkdir(stageBinDir, { recursive: true });
    await mkdir(stageShareDir, { recursive: true });

    const stagedBin = join(stageBinDir, binFile);
    await copyFile(builtBin, stagedBin);
    if (platform !== 'win32') await chmod(stagedBin, 0o755);

    const stagedLib = join(stageBinDir, libFile);
    await copyFile(builtLib, stagedLib);
    if (platform !== 'win32') await chmod(stagedLib, 0o755);

    log('暂存 SDK 并安装依赖到仓外缓存……');
    await stageRuntimeAssets(sourceRoot, stageShareDir);
    // 暂存后的主题样式表即最终安装内容：sha256 写进构建清单的 themeSha256，resolveRuntime 按它核对
    themeSha256 = await sha256RegularFile(join(stageShareDir, THEME_ASSET));
    for (const sub of SDK_BUN_DIRS) {
      const pkgDir = join(stageSdkDir, sub);
      if (!existsSync(join(pkgDir, 'package.json'))) continue;
      // 按 bun.lock 原样安装、不改写（锁对不上就失败），SDK 依赖随源码树一起锁定；只在仓外暂存副本里装，绝不在仓内 packages/r3d/ 执行
      const bunRes = await spawnFn('bun', ['install', '--frozen-lockfile'], {
        cwd: pkgDir,
        env: cargoEnv,
        timeoutMs: 10 * 60 * 1000,
        quiet: true,
        label: `bun install (${sub})`,
      });
      if (bunRes.code !== 0) {
        throw fail(EXIT.ENV, 'bun-install', `bun install 失败（${sub}，退出码 ${bunRes.code ?? bunRes.signal}）：${(bunRes.stderr || bunRes.stdout || '').trim().split('\n').slice(-4).join(' ')}`, '检查网络或 bun 缓存后重试');
      }
    }

    try {
      const probe = run(stagedBin, ['--version'], { env: runtimeExecEnv(env), timeoutMs: 30000, label: `${binaryName} --version` });
      const firstLine = (probe.stdout || '').trim().split(/\r?\n/)[0]?.trim();
      if (probe.status === 0 && firstLine) version = firstLine;
    } catch { /* 用锁里的版本 */ }

    await writeFile(join(stageShareDir, 'VERSION'), `${version}\n`);
    binarySha256 = await sha256RegularFile(stagedBin);
    bundleSha256 = await sha256RegularFile(stagedLib);
    sdkSha256 = hashSdkTree(stageSdkDir);

    const manifest = {
      schemaVersion: 2,
      sourceDir,
      sourceTree,
      version,
      platform: platKey,
      binaryName,
      bundleLibName: libFile,
      binarySha256,
      bundleSha256,
      sdkSha256,
      themeSha256,
      builtAt: new Date().toISOString(),
    };
    await writeFile(join(staging, INSTALL_MARK), JSON.stringify(manifest, null, 2) + '\n');
    if (platform !== 'win32') await chmod(staging, 0o755);

    // 替换前再次以 lstat 核对目标路径，采用「旧目录备份 rename → 新目录 rename → 失败回滚 → 清理备份」原子替换；
    // 两步换名与失败回滚完整纳入 runTransition 串行临界区，防信号中断并发读到陈旧 phase
    await assertReplaceable(resolvedDest);
    if (state.inFlight) await state.inFlight.catch(() => {});
    await runTransition(async () => {
      if (state.cleanupRequested || state.rolledBack || state.phase === 'done') {
        throw fail(EXIT.FAIL, 'runtime-interrupted', `构建替换期间安装已被中断回滚：${resolvedDest}`);
      }
      let destExists = true;
      try { await lstat(resolvedDest); } catch (e) { if (e?.code === 'ENOENT') destExists = false; else throw e; }
      if (destExists) {
        const backup = join(dirname(resolvedDest), `.${basename(resolvedDest)}.old-${process.pid}-${Date.now()}`);
        await renameFn(resolvedDest, backup);
        state.backup = backup;
        state.phase = 'backed_up';
      }
      if (state.cleanupRequested) {
        // 备份换名进行中已收到中断信号：停止第二步换名，把已推进的 backed_up/staging 状态交给等待中的 handleCleanup 回滚
        throw fail(EXIT.FAIL, 'runtime-interrupted', `构建替换期间安装已被中断回滚：${resolvedDest}`);
      }
      try {
        await renameFn(staging, resolvedDest);
        state.phase = 'swapped';
      } catch (swapErr) {
        if (state.backup) {
          try {
            await rollbackBackedUp(swapErr, '将新构建目录替换至目标位置失败');
          } finally {
            state.phase = 'done';
          }
        } else {
          state.phase = 'done';
        }
        throw swapErr;
      }
    });
    if (state.cleanupRequested || state.rolledBack || state.phase === 'done') {
      if (state.cleanupPromise) await state.cleanupPromise.catch(() => {});
      throw fail(EXIT.FAIL, 'runtime-interrupted', `构建替换期间安装已被中断回滚：${resolvedDest}`);
    }
    exe = join(resolvedDest, 'bin', binFile);
    try {
      await assertRuntimeBundles(exe, {
        env,
        run,
        spawnFn,
        binaryName,
        onCleanupFn,
        offCleanupFn,
        rmFn,
        rmRetries: renameRetries,
        rmRetryDelayMs: renameRetryDelayMs,
      });
    } catch (probeErr) {
      if (state.inFlight) await state.inFlight.catch(() => {});
      if (state.cleanupPromise) await state.cleanupPromise.catch(() => {});
      if (state.rolledBack || state.phase === 'done') throw probeErr;
      // 撤回这次安装：原子移走失败目录并恢复旧目录（若有），最后清理失败目录
      await runTransition(async () => {
        if (state.rolledBack || state.phase === 'done') return;
        try {
          await rollbackSwapped(probeErr, '刚编出的运行时打不了最小片子的包');
        } finally {
          state.phase = 'done';
        }
      });
      throw probeErr;
    }
    if (state.inFlight) await state.inFlight.catch(() => {});
    if (state.cleanupRequested || state.rolledBack || state.phase === 'done') {
      if (state.cleanupPromise) await state.cleanupPromise.catch(() => {});
      throw fail(EXIT.FAIL, 'runtime-interrupted', `构建验证期间安装已被中断回滚：${resolvedDest}`);
    }
    state.phase = 'verified';
    await runTransition(() => cleanupBackupOnly());
  } finally {
    if (state.cleanupPromise) await state.cleanupPromise.catch(() => {});
    offCleanupFn(dropLifecycle);
    if (state.phase === 'staging') state.phase = 'done';
    await rmFn(staging, { recursive: true, force: true }).catch(rmErr => {
      warn(`未能清理暂存目录 ${staging}（${rmErr?.code || rmErr?.message || rmErr}），请手动删除`);
    });
  }

  let lockUpdated = false;
  if (updateLock) {
    const lockFile = root === REPO_ROOT ? LOCK_PATH : join(root, 'engine/native/runtime.lock.json');
    const nextLock = {
      ...lock,
      schemaVersion: 2,
      sourceDir,
      binaryName,
      version,
      sourceTree,
    };
    const tmpLock = `${lockFile}.${process.pid}.part`;
    try {
      await writeFile(tmpLock, JSON.stringify(nextLock, null, 2) + '\n');
      await renameFn(tmpLock, lockFile);
    } catch (e) {
      await rm(tmpLock, { force: true }).catch(() => {});
      throw e;
    }
    lockUpdated = true;
    log(`已更新 ${sourceDir} 源码树锁：${sourceTree}（版本 ${version}）`);
  } else if (sourceTree !== lock.sourceTree || version !== lock.version) {
    warn(`engine/native/runtime.lock.json 仍锁定 ${lock.sourceTree?.slice(0, 12) || '缺失'} / ${lock.version}，与本次构建（${sourceTree.slice(0, 12)} / ${version}）不同；若有意更新仓内运行时源码，请运行 node engine/native/runtime.mjs build --update-lock`);
  }

  const seconds = +((performance.now() - t0) / 1000).toFixed(1);
  log(`构建完成（${version}，${platKey}，用时 ${seconds} 秒）。设置：`);
  log(platform === 'win32' ? `  $env:R3D_BIN = '${exe}'` : `  export R3D_BIN="${exe}"`);
  return {
    exe,
    dest: resolvedDest,
    targetDir: resolvedTargetDir,
    sourceDir,
    sourceTree,
    version,
    profile: buildProfile,
    platform: platKey,
    binarySha256,
    bundleSha256,
    sdkSha256,
    themeSha256,
    seconds,
    lockUpdated,
  };
}

async function cmdStatus() {
  const lock = await loadLock();
  const r = await resolveRuntime({ lock });
  // VERSION 的哈希由 resolveRuntime 在同一次受检读取里给出：到这里 VERSION 已确认是普通文件，不再读第二遍
  const versionSha = r.versionSha256;
  log(`运行时 ${r.version}（${r.platform}，${r.installMode === 'release' ? '发版安装' : '源码构建'}）：${r.exe}`);
  log(`  源码树 ${r.sourceTree.slice(0, 12)}…  与${r.installMode === 'release' ? '发版清单' : ' runtime.lock.json '}一致`);
  log(`  可执行文件 sha256 ${r.binarySha256.slice(0, 16)}…${r.bundleSha256 ? `，动态库 ${r.bundleSha256.slice(0, 16)}…` : ''}  与清单一致`);
  log(`  SDK ${r.sdkSha256.slice(0, 16)}…、主题样式表 ${r.themeSha256.slice(0, 16)}…  与清单一致`);
  return {
    data: {
      exe: r.exe,
      version: r.version,
      platform: r.platform,
      installMode: r.installMode ?? 'source',
      sourceTree: r.sourceTree,
      verified: r.verified,
      binarySha256: r.binarySha256,
      bundleSha256: r.bundleSha256,
      sdkSha256: r.sdkSha256,
      themeSha256: r.themeSha256,
      versionSha256: versionSha,
    },
  };
}

async function cmdHash() {
  const lock = await loadLock();
  const sourceDir = lock.sourceDir || DEFAULT_SOURCE_DIR;
  const sourceTree = await computeSourceTree(REPO_ROOT, sourceDir);
  const matchesLock = sourceTree === lock.sourceTree;
  log(`源码目录 ${sourceDir}`);
  log(`  sourceTree    ${sourceTree}  ${matchesLock ? '（与 runtime.lock.json 一致）' : `（与锁 ${lock.sourceTree || '缺失'} 不一致）`}`);
  const data = {
    sourceDir,
    sourceTree,
    lockedSourceTree: lock.sourceTree ?? null,
    matchesLock,
    version: lock.version,
  };
  if (process.env.R3D_BIN) {
    const exe = resolve(process.cwd(), process.env.R3D_BIN);
    const real = await resolveRuntimeBinaryPath(exe, { allowMissing: true, requireExecutable: false });
    if (real !== null) {
      const binarySha256 = await hashRuntimeFile(real, 'bad-runtime', `R3D_BIN 的可执行文件不是普通文件或无法读取：${real}`);
      const prefix = resolve(dirname(real), '..');
      const versionFile = join(prefix, 'share', 'beiming_r3d', 'VERSION');
      const versionSha256 = await hashOptionalRuntimeFile(versionFile, '版本声明');
      const libFile = join(dirname(real), bundleLibName());
      const bundleSha256 = await hashOptionalRuntimeFile(libFile, '配套动态库');
      log(`  binarySha256  ${binarySha256}`);
      if (bundleSha256) log(`  bundleSha256  ${bundleSha256}`);
      if (versionSha256) log(`  VERSION sha256 ${versionSha256}`);
      Object.assign(data, { exe, real, binarySha256, bundleSha256, versionSha256 });
    }
  }
  return { data };
}

async function cmdBuild(a) {
  const data = await buildRuntime({
    dest: a.dest || null,
    targetDir: a['target-dir'] || null,
    showcaseDir: a['showcase-dir'] || null,
    keepDebuginfo: Boolean(a['keep-debuginfo']),
    profile: a.profile || 'release',
    updateLock: Boolean(a['update-lock']),
  });
  return { data };
}

export const command = defineCommand({
  name: 'native:runtime',
  summary: 'B 路线（北冥原生 · BNE）仓内源码运行时（packages/r3d）的构建、源码树哈希与核对',
  usage: [
    'node engine/native/runtime.mjs status [--json]',
    'node engine/native/runtime.mjs hash [--json]',
    'node engine/native/runtime.mjs build [--dest <目录>] [--target-dir <目录>] [--profile <release|dist>] [--update-lock] [--json]',
  ],
  description: [
    '  status  核对运行时（R3D_BIN 或默认缓存中的发版运行时）：核验清单、VERSION 与可执行文件/动态库/SDK/主题 sha256（不启动 GPU）',
    '  hash    计算 packages/r3d 的 git tree 哈希并与 engine/native/runtime.lock.json 比对（已设 R3D_BIN 时一并打印二进制哈希）',
    '  build   从仓内 packages/r3d/ 源码构建 beiming-r3d 与 SDK 到仓库外缓存目录（默认 <缓存>/beiming/r3d/<sourceTree>/<平台>/）',
  ],
  positionals: [{ name: 'sub', label: '<status|hash|build>', describe: '子命令' }],
  options: {
    dest: { type: 'string', arg: '<目录>', describe: 'build：安装目录（默认 <缓存>/beiming/r3d/<sourceTree>/<平台>/）；要是新目录、空目录或上次 build 装的，否则拒绝覆盖' },
    'target-dir': { type: 'string', arg: '<目录>', describe: 'build：Cargo 构建缓存目录（优先级：--target-dir > BEIMING_R3D_TARGET_DIR > CARGO_TARGET_DIR > Linux /mnt/data2 > <缓存>/beiming/r3d-target）' },
    'showcase-dir': { type: 'string', arg: '<目录>', describe: 'build：可选 showcase 目录，启用构建前后 target 防污染门禁校验' },
    'keep-debuginfo': { type: 'boolean', describe: 'build：Linux 上保留 Cargo release debuginfo（默认关闭以降低 ext4 体积占用）' },
    profile: { type: 'string', arg: '<release|dist>', default: 'release', describe: 'build：Cargo 构建 profile（release 或 dist；dist 开启 strip 与 LTO，适合发布打包）' },
    'update-lock': { type: 'boolean', describe: 'build：构建完成后同步更新 engine/native/runtime.lock.json 的 sourceTree 与 version' },
  },
  exitCodes: { 0: '成功', 2: '用法错误', 3: '运行时、源码树、工具缺失或核对失败', 124: '构建超时' },
  examples: [
    'node engine/native/runtime.mjs build',
    'node engine/native/runtime.mjs status',
    'node engine/native/runtime.mjs hash --json',
  ],
  async run(ctx) {
    bind(ctx);
    const a = { ...ctx.opts };
    const sub = ctx.args.sub;
    if (sub === 'build') return cmdBuild(a);
    if (sub === 'status') return cmdStatus();
    if (sub === 'hash') return cmdHash();
    throw fail(EXIT.USAGE, 'bad-subcommand', `未知子命令 ${sub}`, '可用：status、hash、build');
  },
});

if (isMain(import.meta.url)) await exitWith(runCli(command));
