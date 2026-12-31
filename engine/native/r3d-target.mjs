// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// B 路线（packages/r3d）Cargo target 目录统一解析、Linux 体积优化环境与 showcase 防污染必红门禁。

import { accessSync, constants, lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve, win32 } from 'node:path';

export const DEFAULT_DATA2_CANDIDATES = Object.freeze([
  '/mnt/data2/r3d-target',
  '/mnt/data2/beiming-render/r3d-target',
]);
export const SHOWCASE_FORBIDDEN_ENTRY_RE = /^(target|r3d-target.*)$/i;

const realpathNativeSync = realpathSync.native ?? realpathSync;
const MAX_SYMLINK_HOPS = 40;
const hasText = v => typeof v === 'string' && v.trim().length > 0;
const isTruthyEnv = v => typeof v === 'string' && /^(1|true)$/i.test(v.trim());
const isZeroDebuginfo = v => typeof v === 'string' && /^(0|false|none)$/i.test(v.trim());
const pathApiFor = platform => (platform === 'win32' ? win32 : posix);

export function defaultCacheBase({ env = process.env, platform = process.platform, homeDir = homedir() } = {}) {
  const api = pathApiFor(platform);
  if (platform === 'win32') {
    if (hasText(env?.LOCALAPPDATA)) return env.LOCALAPPDATA.trim();
    return api.join(hasText(env?.USERPROFILE) ? env.USERPROFILE.trim() : homeDir, 'AppData', 'Local');
  }
  if (hasText(env?.XDG_CACHE_HOME)) return env.XDG_CACHE_HOME.trim();
  return api.join(hasText(env?.HOME) ? env.HOME.trim() : homeDir, '.cache');
}

export function canonicalPathSync(p, {
  realpathFn = realpathNativeSync,
  lstatFn = lstatSync,
  readlinkFn = readlinkSync,
  platform = process.platform,
  maxSymlinks = MAX_SYMLINK_HOPS,
} = {}) {
  const api = pathApiFor(platform);
  const abs = platform === process.platform ? resolve(p) : api.resolve(p);
  if (!realpathFn) return abs;
  const tail = [];
  let cur = abs;
  let hops = 0;
  for (;;) {
    try {
      const real = realpathFn(cur);
      return tail.length ? api.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err?.code === 'ELOOP') {
        throw Object.assign(new Error(`符号链接存在环路，无法安全解析：${p}`), { code: 'ELOOP', exitCode: 4 });
      }
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      let lst = null;
      try {
        lst = lstatFn(cur);
      } catch (lerr) {
        if (lerr?.code !== 'ENOENT' && lerr?.code !== 'ENOTDIR') throw lerr;
      }
      if (lst?.isSymbolicLink()) {
        hops += 1;
        if (hops > maxSymlinks) {
          throw Object.assign(new Error(`符号链接解析超过上限（${maxSymlinks} 跳，可能存在环路）：${p}`), { code: 'ELOOP', exitCode: 4 });
        }
        const target = api.resolve(api.dirname(cur), readlinkFn(cur));
        cur = tail.length ? api.join(target, ...tail.reverse()) : target;
        tail.length = 0;
        continue;
      }
      const parent = api.dirname(cur);
      if (parent === cur) return abs;
      tail.push(api.basename(cur));
      cur = parent;
    }
  }
}

export function isPathInside(child, parent, {
  platform = process.platform,
  realpathFn = platform === process.platform ? realpathNativeSync : null,
} = {}) {
  if (!hasText(child) || !hasText(parent)) return false;
  const api = pathApiFor(platform);
  const norm = p => {
    const c = canonicalPathSync(p, { realpathFn, platform });
    return platform === 'win32' ? c.toLowerCase() : c;
  };
  const c = norm(child);
  const p = norm(parent);
  if (c === p) return true;
  const rel = api.relative(p, c);
  const escapesParent = rel === '..' || rel.startsWith(`..${api.sep}`);
  return rel !== '' && !escapesParent && !api.isAbsolute(rel);
}

export function defaultProbeWritable(candidatePath) {
  if (!hasText(candidatePath)) return false;
  const checkDir = dir => {
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  };
  try {
    return checkDir(candidatePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  // 若路径自身存在（如悬空软链），绝不回退到父目录误判可写
  try {
    lstatSync(candidatePath);
    return false;
  } catch (err) {
    if (err?.code !== 'ENOENT') return false;
  }
  try {
    return checkDir(dirname(candidatePath));
  } catch {
    return false;
  }
}

export function resolveR3dTargetDir({
  explicitTargetDir = null,
  env = process.env,
  platform = process.platform,
  cacheBase = null,
  homeDir = homedir(),
  data2Candidates = DEFAULT_DATA2_CANDIDATES,
  probeWritable = defaultProbeWritable,
} = {}) {
  const api = pathApiFor(platform);
  const normAbs = p => (platform === process.platform ? resolve(p.trim()) : api.resolve(p.trim()));
  if (hasText(explicitTargetDir)) return { targetDir: normAbs(explicitTargetDir), source: 'cli' };
  if (hasText(env?.BEIMING_R3D_TARGET_DIR)) return { targetDir: normAbs(env.BEIMING_R3D_TARGET_DIR), source: 'env:BEIMING_R3D_TARGET_DIR' };
  if (hasText(env?.CARGO_TARGET_DIR)) return { targetDir: normAbs(env.CARGO_TARGET_DIR), source: 'env:CARGO_TARGET_DIR' };
  if (platform === 'linux' && Array.isArray(data2Candidates)) {
    for (const candidate of data2Candidates) {
      if (hasText(candidate) && probeWritable(candidate.trim())) return { targetDir: normAbs(candidate), source: 'linux:data2' };
    }
  }
  const base = hasText(cacheBase) ? cacheBase.trim() : defaultCacheBase({ env, platform, homeDir });
  return { targetDir: api.join(base, 'beiming', 'r3d-target'), source: 'cache-fallback' };
}

export function buildR3dCargoEnv(baseEnv = process.env, { platform = process.platform, targetDir = null, keepDebuginfo = false } = {}) {
  const out = { ...baseEnv };
  delete out.BEIMING_R3D_BUNDLE_SKIP;
  delete out.BEIMING_R3D_HOME;
  if (hasText(targetDir)) out.CARGO_TARGET_DIR = targetDir.trim();
  const keep = keepDebuginfo || isTruthyEnv(baseEnv?.BEIMING_R3D_KEEP_DEBUG);
  // 仅 Linux 默认关闭 release debuginfo 并仅 strip debuginfo；严禁触碰 darwin（避免重签丢失 JIT entitlement）
  if (platform === 'linux' && !keep) {
    const explicitDebug = hasText(out.CARGO_PROFILE_RELEASE_DEBUG);
    if (!explicitDebug) out.CARGO_PROFILE_RELEASE_DEBUG = '0';
    const requestedNonZeroDebug = explicitDebug && !isZeroDebuginfo(out.CARGO_PROFILE_RELEASE_DEBUG);
    if (!hasText(out.CARGO_PROFILE_RELEASE_STRIP) && !requestedNonZeroDebug) out.CARGO_PROFILE_RELEASE_STRIP = 'debuginfo';
  }
  return out;
}

export function assertTargetOutsideRepo(targetDir, repoRoot, { platform = process.platform } = {}) {
  if (!hasText(targetDir) || !hasText(repoRoot)) return;
  const absTarget = resolve(targetDir.trim());
  const absRepo = resolve(repoRoot.trim());
  if (isPathInside(absTarget, absRepo, { platform })) {
    const canonTarget = canonicalPathSync(absTarget, { platform });
    const err = new Error(`Cargo 构建目录位于仓库内：${absTarget}（规范路径 ${canonTarget}，仓库 ${absRepo}）；拒绝写入`);
    err.exitCode = 2;
    err.code = 'target-in-repo';
    throw err;
  }
}

export function findShowcaseDir(startDir = process.cwd(), { env = process.env } = {}) {
  if (hasText(env?.BEIMING_SHOWCASE_DIR)) return resolve(env.BEIMING_SHOWCASE_DIR.trim());
  for (let cur = resolve(startDir); ;) {
    if (basename(cur) === 'beiming-showcase') return cur;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function inspectR3dTargetGuard({
  showcaseDir = null,
  targetDir = null,
  repoRoot = null,
  checkRepoTarget = false,
  platform = process.platform,
} = {}) {
  const violations = [];
  const failEarly = (code, message, sDir = null) => ({
    verdict: 'FAIL', checkedSamples: 0, showcaseDir: sDir, canonicalShowcaseDir: null,
    targetDir: targetDir || null, canonicalTargetDir: null, violations: [{ code, ...(sDir ? { path: sDir } : {}), message }],
  });
  if (!hasText(showcaseDir)) return failEarly('missing-showcase-dir', '缺少 --showcase-dir 且未设置 BEIMING_SHOWCASE_DIR（0 样本按 fail-closed 判 FAIL）');
  const absShowcase = resolve(showcaseDir.trim());
  let st;
  try { st = statSync(absShowcase); } catch { return failEarly('invalid-showcase-dir', `showcase 目录不存在：${absShowcase}`, absShowcase); }
  if (!st.isDirectory()) return failEarly('invalid-showcase-dir', `showcase 路径不是目录：${absShowcase}`, absShowcase);

  let checkedSamples = 1;
  const canonicalShowcaseDir = canonicalPathSync(absShowcase, { platform });
  let canonicalTargetDir = null;
  if (hasText(targetDir)) {
    checkedSamples += 1;
    const absTarget = resolve(targetDir.trim());
    try {
      canonicalTargetDir = canonicalPathSync(absTarget, { platform });
      if (isPathInside(canonicalTargetDir, canonicalShowcaseDir, { platform })) {
        violations.push({ code: 'target-inside-showcase', path: absTarget, canonicalPath: canonicalTargetDir, message: `r3d target 目录落在 showcase 目录内：${absTarget}（规范路径 ${canonicalTargetDir}）` });
      }
    } catch (err) {
      violations.push({ code: 'target-canonicalize-failed', path: absTarget, message: `无法安全解析 target 路径 ${absTarget}：${err.message}` });
    }
  }
  for (const entry of readdirSync(absShowcase, { withFileTypes: true })) {
    if (SHOWCASE_FORBIDDEN_ENTRY_RE.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) {
      const full = join(absShowcase, entry.name);
      violations.push({ code: 'forbidden-showcase-entry', name: entry.name, path: full, message: `showcase 顶层发现禁止目录/软链：${full}` });
    }
  }
  if (checkRepoTarget && hasText(repoRoot)) {
    checkedSamples += 1;
    const repoTarget = join(resolve(repoRoot.trim()), 'packages', 'r3d', 'target');
    try {
      lstatSync(repoTarget);
      violations.push({ code: 'repo-r3d-target-present', path: repoTarget, message: `仓内存在禁止的 Cargo 构建目录：${repoTarget}` });
    } catch (err) {
      if (err?.code !== 'ENOENT') violations.push({ code: 'repo-r3d-target-check-error', path: repoTarget, message: `无法检查 ${repoTarget}：${err.message}` });
    }
  }
  const verdict = violations.length === 0 && checkedSamples >= 1 ? 'PASS' : 'FAIL';
  return { verdict, checkedSamples, showcaseDir: absShowcase, canonicalShowcaseDir, targetDir: hasText(targetDir) ? resolve(targetDir.trim()) : null, canonicalTargetDir, violations };
}

export function assertR3dTargetGuard(opts) {
  const result = inspectR3dTargetGuard(opts);
  if (result.verdict !== 'PASS') {
    const err = new Error(`r3d-target-guard FAIL（样本 ${result.checkedSamples}）：${result.violations.map(v => v.message).join('；')}`);
    err.guardResult = result;
    err.exitCode = result.checkedSamples === 0 ? 2 : 4;
    throw err;
  }
  return result;
}
