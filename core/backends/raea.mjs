// 北冥引擎 · beiming-raea 原生实时渲染后端适配器（D21 源码树哈希锁 + 构建清单 + 二进制 Fail-Closed 校验）。
// 严禁直读 process.env；支持参数化 lockPath 与 binaryEnvKeys。源码树锁兼容 40 位 git tree 哈希与目录 SHA-256；
// 除源码树外还核验 D21 安装布局（.beiming-runtime.json 清单、share/beiming_raea/VERSION、可执行文件与动态库 SHA-256）。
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
export const DEFAULT_RAEA_ENV_KEYS = Object.freeze(['BEIMING_RAEA_BIN']);
const INSTALL_MARK = '.beiming-runtime.json';
const IGNORED_DIRS = new Set(['target', 'node_modules', '.git', 'dist', '.cache']);
const SHA256_PREFIX_RE = /^sha256:([0-9a-f]{64})$/i;
const SHA256_RAW_RE = /^([0-9a-f]{64})$/i;
const GIT_SHA1_RE = /^[0-9a-f]{40}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;

function d21Unavailable(pathStr, message, received) {
  return new CoreError({
    code: 'ENV_BACKEND_UNAVAILABLE',
    path: pathStr,
    received,
    expected: '通过 D21 runtime.lock.json 校验且已配置有效 beiming-raea 二进制（如 BEIMING_RAEA_BIN 或调用方注入的环境变量）',
    message,
  });
}

/** 仅从注入的 env 解析 RAEA 二进制路径（绝不直读 process.env，支持调用方注入额外兼容键名）。 */
export function resolveRaeaBinary(env = {}, binaryEnvKeys = DEFAULT_RAEA_ENV_KEYS) {
  if (!plainRecord(env)) return null;
  const keys = Array.isArray(binaryEnvKeys) && binaryEnvKeys.length ? binaryEnvKeys : DEFAULT_RAEA_ENV_KEYS;
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

/** 计算目录的确定性内容 SHA-256（按 POSIX 相对路径字典序遍历，跳过 target/node_modules/.git）。 */
export function computeDirectorySha256(dirPath) {
  const rootAbs = path.resolve(dirPath);
  if (!fs.existsSync(rootAbs) || !fs.statSync(rootAbs).isDirectory()) {
    throw d21Unavailable('/raea/sourceDir', 'D21 源码目录不存在或不是目录', rootAbs);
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
  const rel = path.relative(rootAbs, absSourceDir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw d21Unavailable('/raea/sourceDir', 'D21 runtime.lock.json 的 sourceDir 逃逸出仓库根目录', undefined);
  }
  try {
    const rootReal = fs.realpathSync(rootAbs);
    const targetReal = fs.realpathSync(absSourceDir);
    const relReal = path.relative(rootReal, targetReal);
    if (relReal === '..' || relReal.startsWith(`..${path.sep}`) || path.isAbsolute(relReal)) {
      throw d21Unavailable('/raea/sourceDir', 'D21 runtime.lock.json 的 sourceDir 经符号链接逃逸出仓库根目录', undefined);
    }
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
    throw d21Unavailable('/raea/runtimeLock', 'D21 无法计算源码目录的 git tree 哈希', rev.stderr?.trim() || undefined);
  }
  const actual = rev.stdout.trim().toLowerCase();
  if (actual !== expectedSha1.toLowerCase()) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json sourceTree 失配', actual);
  }
  const dirty = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', sourceDir], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (!dirty.error && dirty.status === 0 && dirty.stdout.trim()) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 检测到源码目录存在未提交源码漂移，请重新构建并更新 runtime.lock.json', undefined);
  }
  return actual;
}

function sha256FileSync(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function bundleLibName(platform = process.platform) {
  if (platform === 'darwin') return 'libbeiming_raea_bundle.dylib';
  if (platform === 'win32') return 'beiming_raea_bundle.dll';
  return 'libbeiming_raea_bundle.so';
}

/**
 * 校验 D21 构建清单与二进制安装布局：
 * 1. 可执行文件 realpath 后必须位于 <installRoot>/bin/ 之下；
 * 2. <installRoot>/.beiming-runtime.json 存在且为合法 JSON 对象；
 * 3. manifest.sourceTree 与锁定的源码树哈希一致；
 * 4. 锁或清单含 version 时，share/beiming_raea/VERSION 与两者一致；
 * 5. 可执行文件 SHA-256 与 manifest.binarySha256 逐字节匹配；
 * 6. manifest.bundleSha256 存在时，配套动态库 SHA-256 与之匹配。
 * 任一缺失或失配一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE。
 */
function verifyBinaryInstall(resolvedBin, lock, expectedSourceTree) {
  let realBin;
  try {
    realBin = fs.realpathSync(resolvedBin);
  } catch {
    throw d21Unavailable('/raea/binary', 'D21 无法解析 beiming-raea 可执行文件路径', undefined);
  }
  const binDir = path.dirname(realBin);
  if (path.basename(binDir) !== 'bin') {
    throw d21Unavailable('/raea/binary', 'D21 beiming-raea 可执行文件必须位于安装目录的 bin/ 之下', undefined);
  }
  const installRoot = path.dirname(binDir);
  const manifestFile = path.join(installRoot, INSTALL_MARK);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (err) {
    throw d21Unavailable('/raea/runtimeLock', `D21 找不到或无法读取运行时构建清单 .beiming-runtime.json：${err.message}`, undefined);
  }
  if (!plainRecord(manifest)) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 .beiming-runtime.json 必须是 JSON 对象', typeof manifest);
  }

  const manifestTree = typeof manifest.sourceTree === 'string' ? manifest.sourceTree.trim() : '';
  if (!manifestTree || manifestTree !== String(expectedSourceTree).trim()) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 构建清单 sourceTree 与 runtime.lock.json 不一致（运行时过期或非本源码构建）', manifestTree);
  }

  const lockedVersion = typeof lock.version === 'string' ? lock.version.trim() : '';
  const manifestVersion = typeof manifest.version === 'string' ? manifest.version.trim() : '';
  if (lockedVersion || manifestVersion) {
    const versionFile = path.join(installRoot, 'share', 'beiming_raea', 'VERSION');
    let version;
    try {
      version = fs.readFileSync(versionFile, 'utf8').trim();
    } catch {
      throw d21Unavailable('/raea/runtimeLock', 'D21 找不到运行时版本声明 share/beiming_raea/VERSION', undefined);
    }
    if (lockedVersion && version !== lockedVersion) {
      throw d21Unavailable('/raea/runtimeLock', `D21 运行时版本 ${version} 与 runtime.lock.json 锁定版本 ${lockedVersion} 不符`, version);
    }
    if (manifestVersion && version !== manifestVersion) {
      throw d21Unavailable('/raea/runtimeLock', `D21 运行时版本 ${version} 与构建清单记录 ${manifestVersion} 不符`, version);
    }
  }

  const binarySha256 = sha256FileSync(realBin);
  if (typeof manifest.binarySha256 !== 'string' || !HEX64_RE.test(manifest.binarySha256) || manifest.binarySha256 !== binarySha256) {
    throw d21Unavailable('/raea/binary', 'D21 beiming-raea 可执行文件 SHA-256 与构建清单记录不符（二进制被替换或改动）', binarySha256);
  }

  const bundle = typeof manifest.bundleSha256 === 'string' ? manifest.bundleSha256.trim() : '';
  if (bundle) {
    const libName = typeof manifest.bundleLibName === 'string' && manifest.bundleLibName.trim() ? manifest.bundleLibName.trim() : bundleLibName();
    const libFile = path.join(binDir, libName);
    if (!fs.existsSync(libFile)) {
      throw d21Unavailable('/raea/binary', `D21 缺少配套动态库 ${libName}`, undefined);
    }
    const bundleSha256 = sha256FileSync(libFile);
    if (bundle !== bundleSha256) {
      throw d21Unavailable('/raea/binary', `D21 配套动态库 ${libName} SHA-256 与构建清单记录不符`, bundleSha256);
    }
  }

  return { installRoot, manifestFile, binarySha256, realBin };
}

/**
 * 执行完整 D21 锁定校验：
 * 1. 读取调用方显式传入的 lockPath（未传时 Fail-Closed；仓内默认绑定见 beiming/sources/raea-backend.mjs）；
 * 2. 校验 sourceDir 未逃逸仓库根（含 symlink 逃逸）；
 * 3. 计算源码目录的确定性 SHA-256（并兼容既有 40 位 git tree 哈希）与锁文件逐字节比对；
 * 4. requireBinary 时进一步核验构建清单、VERSION、可执行文件与动态库 SHA-256（D21 完整安装布局）。
 * 任一步失败一律 Fail-Closed 抛 CoreError(ENV_BACKEND_UNAVAILABLE, exitCode=3, httpStatus=503)。
 */
export function verifyRaeaD21Lock({
  env = {},
  repoRoot = DEFAULT_REPO_ROOT,
  lockPath = null,
  sourceDir = null,
  binaryPath = null,
  binaryEnvKeys = DEFAULT_RAEA_ENV_KEYS,
  requireBinary = true,
} = {}) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) {
    throw d21Unavailable(
      '/raea/runtimeLock',
      'D21 必须显式传入 runtime.lock.json 的 lockPath（仓内默认入口请使用 beiming/sources/raea-backend.mjs）',
      lockPath ?? undefined,
    );
  }
  const trimmedLockPath = lockPath.trim();
  const resolvedLockPath = path.isAbsolute(trimmedLockPath)
    ? trimmedLockPath
    : path.resolve(repoRoot, trimmedLockPath);
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(resolvedLockPath, 'utf8'));
  } catch (err) {
    throw d21Unavailable('/raea/runtimeLock', `D21 无法读取 runtime.lock.json：${err.message}`, undefined);
  }
  if (!plainRecord(lock)) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json 必须是 JSON 对象', typeof lock);
  }

  const relSourceDir = typeof lock.sourceDir === 'string' && lock.sourceDir.trim()
    ? lock.sourceDir.trim()
    : (typeof sourceDir === 'string' && sourceDir.trim() ? sourceDir.trim() : '');
  if (!relSourceDir) {
    throw d21Unavailable(
      '/raea/sourceDir',
      'D21 必须提供 sourceDir（在 runtime.lock.json 或显式参数中指定；仓内默认入口请使用 beiming/sources/raea-backend.mjs）',
      sourceDir ?? undefined,
    );
  }
  const absSourceDir = path.resolve(repoRoot, relSourceDir);
  assertSourceDirInside(repoRoot, absSourceDir);

  const expected = lock.sourceTreeSha256 ?? lock.sourceTree;
  if (typeof expected !== 'string' || !expected.trim()) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json 缺少 sourceTree / sourceTreeSha256 字段', expected);
  }
  const trimmedExpected = expected.trim();
  const prefMatch = SHA256_PREFIX_RE.exec(trimmedExpected);
  const rawMatch = SHA256_RAW_RE.exec(trimmedExpected);
  let actualSourceTree;
  if (prefMatch || rawMatch) {
    const normalizedExpected = `sha256:${(prefMatch ? prefMatch[1] : rawMatch[1]).toLowerCase()}`;
    const dirSha = computeDirectorySha256(absSourceDir);
    if (dirSha !== normalizedExpected) {
      throw d21Unavailable('/raea/runtimeLock', 'D21 源码树 SHA-256 失配', dirSha);
    }
    actualSourceTree = dirSha;
  } else if (GIT_SHA1_RE.test(trimmedExpected)) {
    actualSourceTree = verifyGitTreeHash(repoRoot, relSourceDir, trimmedExpected);
  } else {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json 含非法哈希格式', trimmedExpected);
  }

  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim())
    ? binaryPath.trim()
    : resolveRaeaBinary(env, binaryEnvKeys);

  let binaryInfo = null;
  if (requireBinary) {
    if (!resolvedBin || !fs.existsSync(resolvedBin)) {
      throw d21Unavailable('/raea/binary', 'D21 未配置有效的 beiming-raea 可执行文件', resolvedBin ?? undefined);
    }
    binaryInfo = verifyBinaryInstall(resolvedBin, lock, actualSourceTree);
  }

  return Object.freeze({
    ok: true,
    binaryPath: resolvedBin ?? null,
    sourceTreeSha256: actualSourceTree,
    ...(binaryInfo ? { installRoot: binaryInfo.installRoot, binarySha256: binaryInfo.binarySha256 } : {}),
    lock: Object.freeze({ ...lock }),
  });
}

const RAEA_WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'raea-worker.mjs');

/** 创建 RAEA 渲染后端：校验 D21 锁后经 ipc-jsonl worker 桥接到真实 beiming-raea CLI。 */
export function createRaeaBackend({
  env = {},
  repoRoot = DEFAULT_REPO_ROOT,
  lockPath = null,
  sourceDir = null,
  binaryPath = null,
  binaryEnvKeys = DEFAULT_RAEA_ENV_KEYS,
  workerPath = RAEA_WORKER_PATH,
  args = [],
  timeoutMs,
  spawnFn,
} = {}) {
  return createIpcJsonlBackend({
    id: 'beiming-raea',
    command: process.execPath,
    args,
    env,
    timeoutMs,
    capabilities: Object.freeze({ aov: Object.freeze([]), sceneQuery: Object.freeze([]) }),
    spawnFn,
    preflightCheck: () => {
      const verified = verifyRaeaD21Lock({ env, repoRoot, lockPath, sourceDir, binaryPath, binaryEnvKeys, requireBinary: true });
      return {
        ...verified,
        command: process.execPath,
        args: [workerPath, '--raea-bin', verified.binaryPath, ...args],
      };
    },
  });
}
