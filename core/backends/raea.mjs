// 北冥引擎 · beiming-raea 原生实时渲染后端适配器（D21 源码树哈希锁 + 二进制 Fail-Closed 校验）。
// 严禁直读 process.env；支持参数化 lockPath 与 binaryEnvKeys，任何锁失配、源码树漂移或二进制缺失均以 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503) 拒放。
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
const DEFAULT_LOCK_FILE = 'runtime.lock.json';
export const DEFAULT_RAEA_ENV_KEYS = Object.freeze(['BEIMING_RAEA_BIN']);
const IGNORED_DIRS = new Set(['target', 'node_modules', '.git', 'dist', '.cache']);
const SHA256_PREFIX_RE = /^sha256:([0-9a-f]{64})$/i;
const SHA256_RAW_RE = /^([0-9a-f]{64})$/i;
const GIT_SHA1_RE = /^[0-9a-f]{40}$/i;

function d21Unavailable(pathStr, message, received) {
  return new CoreError({
    code: 'ENV_BACKEND_UNAVAILABLE',
    path: pathStr,
    received,
    expected: '通过 D21 runtime.lock.json 校验且已配置有效 BEIMING_RAEA_BIN 的 beiming-raea 二进制',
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
    throw d21Unavailable('/raea/sourceDir', `D21 源码目录不存在：${rootAbs}`, rootAbs);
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

function verifyGitTreeHash(repoRoot, sourceDir, expectedSha1) {
  const rev = spawnSync('git', ['-C', repoRoot, 'rev-parse', `HEAD:${sourceDir}`], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (rev.error || rev.status !== 0) {
    throw d21Unavailable('/raea/runtimeLock', `D21 无法计算 ${sourceDir} 的 git tree 哈希`, rev.stderr?.trim() || expectedSha1);
  }
  const actual = rev.stdout.trim().toLowerCase();
  if (actual !== expectedSha1.toLowerCase()) {
    throw d21Unavailable('/raea/runtimeLock', `D21 runtime.lock.json sourceTree 失配（期望 ${expectedSha1}，实际 ${actual}）`, actual);
  }
  const dirty = spawnSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', sourceDir], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  if (!dirty.error && dirty.status === 0 && dirty.stdout.trim()) {
    throw d21Unavailable('/raea/runtimeLock', `D21 检测到 ${sourceDir} 存在未提交源码漂移，请重新构建并更新 runtime.lock.json`, sourceDir);
  }
  return actual;
}

/**
 * 执行完整 D21 锁定校验：
 * 1. 读取参数化 lockPath（默认 <repoRoot>/runtime.lock.json）；
 * 2. 计算 packages/raea/ 确定性 SHA-256（并兼容既有 40 位 git tree 哈希）与锁文件逐字节比对；
 * 3. 核验 BEIMING_RAEA_BIN（或调用方注入的 binaryEnvKeys）指向真实可执行文件。
 * 任一步失败一律 Fail-Closed 抛 CoreError(ENV_BACKEND_UNAVAILABLE, exitCode=3, httpStatus=503)。
 */
export function verifyRaeaD21Lock({
  env = {},
  repoRoot = DEFAULT_REPO_ROOT,
  lockPath = null,
  sourceDir = 'packages/raea',
  binaryPath = null,
  binaryEnvKeys = DEFAULT_RAEA_ENV_KEYS,
  requireBinary = true,
} = {}) {
  const resolvedLockPath = lockPath
    ? (path.isAbsolute(lockPath) ? lockPath : path.resolve(repoRoot, lockPath))
    : path.join(repoRoot, DEFAULT_LOCK_FILE);
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(resolvedLockPath, 'utf8'));
  } catch (err) {
    throw d21Unavailable('/raea/runtimeLock', `D21 无法读取 runtime.lock.json：${err.message}`, resolvedLockPath);
  }
  if (!plainRecord(lock)) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json 必须是 JSON 对象', typeof lock);
  }

  const relSourceDir = typeof lock.sourceDir === 'string' && lock.sourceDir.trim() ? lock.sourceDir.trim() : sourceDir;
  const absSourceDir = path.resolve(repoRoot, relSourceDir);
  const actualSha256 = computeDirectorySha256(absSourceDir);

  const expected = lock.sourceTreeSha256 ?? lock.sourceTree;
  if (typeof expected !== 'string' || !expected.trim()) {
    throw d21Unavailable('/raea/runtimeLock', 'D21 runtime.lock.json 缺少 sourceTree / sourceTreeSha256 字段', expected);
  }
  const trimmedExpected = expected.trim();
  const prefMatch = SHA256_PREFIX_RE.exec(trimmedExpected);
  const rawMatch = SHA256_RAW_RE.exec(trimmedExpected);

  if (prefMatch || rawMatch) {
    const normalizedExpected = `sha256:${(prefMatch ? prefMatch[1] : rawMatch[1]).toLowerCase()}`;
    if (actualSha256 !== normalizedExpected) {
      throw d21Unavailable(
        '/raea/runtimeLock',
        `D21 packages/raea 源码树 SHA-256 失配（锁=${normalizedExpected}，实测=${actualSha256}）`,
        actualSha256,
      );
    }
  } else if (GIT_SHA1_RE.test(trimmedExpected)) {
    verifyGitTreeHash(repoRoot, relSourceDir, trimmedExpected);
  } else {
    throw d21Unavailable('/raea/runtimeLock', `D21 runtime.lock.json 含非法哈希格式：${trimmedExpected}`, trimmedExpected);
  }

  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim())
    ? binaryPath.trim()
    : resolveRaeaBinary(env, binaryEnvKeys);
  if (requireBinary && (!resolvedBin || !fs.existsSync(resolvedBin))) {
    throw d21Unavailable(
      '/raea/binary',
      `D21 未配置有效 BEIMING_RAEA_BIN 可执行文件：${String(resolvedBin ?? '<unset>')}`,
      resolvedBin,
    );
  }

  return Object.freeze({
    ok: true,
    binaryPath: resolvedBin,
    sourceTreeSha256: actualSha256,
    lock: Object.freeze({ ...lock }),
  });
}

export function createRaeaBackend({
  env = {},
  repoRoot = DEFAULT_REPO_ROOT,
  lockPath = null,
  sourceDir = 'packages/raea',
  binaryPath = null,
  binaryEnvKeys = DEFAULT_RAEA_ENV_KEYS,
  args = [],
  timeoutMs,
  spawnFn,
} = {}) {
  const preResolved = binaryPath ?? resolveRaeaBinary(env, binaryEnvKeys);
  return createIpcJsonlBackend({
    id: 'beiming-raea',
    command: preResolved,
    args,
    env,
    timeoutMs,
    spawnFn,
    preflightCheck: () => verifyRaeaD21Lock({ env, repoRoot, lockPath, sourceDir, binaryPath: preResolved, binaryEnvKeys, requireBinary: true }),
  });
}
