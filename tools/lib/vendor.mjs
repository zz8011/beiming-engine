// 北冥仓库 · 第三方风格库快照挂载解析与安全校验（支持仓内 cases/vendor 默认回落与外部只读挂载）。
// 优先级：显式 --vendor-root > 环境变量 BEIMING_VENDOR_ROOT > 仓内默认 cases/vendor。
// 安全不变量：
//   1) 权威锁始终锚定仓内 cases/vendor/lock.json，不盲信外部挂载自带 lock.json 驱动复制或执行；
//   2) 校验锁文件完整结构与每条相对路径（禁止绝对路径、..、反斜杠、NUL、盘符、重复路径）；
//   3) 快照包内禁止符号链接与真实路径越界，复制/读取均对内存字节校验 SHA256 后落盘，消除 TOCTOU 与等长篡改；
//   4) 输出/暂存路径按最近已存在祖先解析真实路径，拒绝与挂载源目录任何重叠（相等/父子包含）。
// 退出码约定（docs/CLI.md 附录 C1）：
//   3  env.vendor-missing / env.vendor-lock-missing（挂载目录、快照包或仓内可信锁文件缺失）
//   4  contract.vendor-lock-mismatch / contract.vendor-mismatch（锁结构非法、提交/清单不符、路径越界、符号链接或哈希不符）
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CliError } from '../../core/foundation/cli.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const VENDOR_ENV = 'BEIMING_VENDOR_ROOT';
export const DEFAULT_VENDOR_REL = 'cases/vendor';
export const LOCK_REL = 'cases/vendor/lock.json';
export const REQUIRED_REPOS = ['lemo-opuscar', 'sy-style-100'];

const COMMIT_RE = /^[0-9a-f]{40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const posix = p => p.split(path.sep).join('/');
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const realpathNative = p => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
const normFs = p => (CASE_INSENSITIVE_FS ? path.normalize(p).toLowerCase() : path.normalize(p));
const realOrResolve = p => {
  const abs = path.resolve(p);
  try { return realpathNative(abs); } catch { return abs; }
};
const statBigInt = p => {
  try { return fs.statSync(p, { bigint: true }); } catch { return null; }
};
export const sameFsStat = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.ino !== 0n);
export const sameFsTarget = (a, b) => {
  const sa = statBigInt(a);
  const sb = statBigInt(b);
  if (!sa || !sb) return false;
  if (sameFsStat(sa, sb)) return true;
  try { return normFs(realpathNative(a)) === normFs(realpathNative(b)); } catch { return false; }
};
function hasAncestorIdentity(childPath, targetStat) {
  if (!targetStat) return false;
  let cur = path.resolve(childPath);
  while (true) {
    const st = statBigInt(cur);
    if (sameFsStat(st, targetStat)) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}
export const insideDir = (target, base) => {
  const rel = path.relative(normFs(path.resolve(base)), normFs(path.resolve(target)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
export const sha256Buf = buf => crypto.createHash('sha256').update(buf).digest('hex');
export const manifestOfFiles = files => sha256Buf(Buffer.from(
  files.map(f => `${f.path}\t${f.sha256}\t${f.size}\n`).sort().join(''),
  'utf8',
));

/** 解析目标路径的真实路径：若目标尚不存在，用 realpathSync.native 解析最近已存在祖先的磁盘规范路径再拼回剩余子段。 */
export function realPathWithAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  const tail = [];
  while (true) {
    try {
      const real = realpathNative(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(targetPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** 判定两个路径（经真实祖先解析、大小写卷规范化及 dev/ino 身份兜底）是否重叠（相等、前者包含后者、或后者包含前者）。 */
export function pathsOverlap(a, b) {
  const ra = realPathWithAncestor(a);
  const rb = realPathWithAncestor(b);
  if (insideDir(ra, rb) || insideDir(rb, ra)) return true;
  const stA = statBigInt(a);
  const stB = statBigInt(b);
  if (sameFsStat(stA, stB)) return true;
  if (hasAncestorIdentity(a, stB) || hasAncestorIdentity(b, stA)) return true;
  return false;
}

/** 严格校验锁文件或快照内的相对路径：拒绝绝对路径、..、.、空段、反斜杠、冒号、NUL 字节。 */
export function assertSafeRelPath(relPath, context = 'lock.json') {
  if (typeof relPath !== 'string' || !relPath) {
    throw new CliError('contract.vendor-lock-mismatch', `${context} 包含空或非字符串路径`, '不要手改 lock.json；恢复仓内可信锁文件');
  }
  if (relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':') || relPath.startsWith('/') || path.isAbsolute(relPath)) {
    throw new CliError('contract.vendor-lock-mismatch', `${context} 包含非法路径：${relPath}`, '锁文件只允许正斜杠相对路径，不得含绝对路径、反斜杠、冒号或空字节');
  }
  const parts = relPath.split('/');
  if (parts.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new CliError('contract.vendor-lock-mismatch', `${context} 包含越界路径段：${relPath}`, '锁文件不得包含 .、.. 或空路径段');
  }
  return parts;
}

/** 解析外部源码包根目录：--vendor-root > BEIMING_VENDOR_ROOT > 仓内默认 cases/vendor。 */
export function resolveVendorRoot({ vendorRoot = null, env = process.env, root = ROOT } = {}) {
  const repoRoot = path.resolve(root);
  const defaultDir = path.join(repoRoot, DEFAULT_VENDOR_REL);
  const cliVal = typeof vendorRoot === 'string' ? vendorRoot.trim() : '';
  const envVal = typeof env?.[VENDOR_ENV] === 'string' ? env[VENDOR_ENV].trim() : '';
  let raw = defaultDir;
  let source = 'default';
  if (cliVal) {
    raw = cliVal;
    source = '--vendor-root';
  } else if (envVal) {
    raw = envVal;
    source = VENDOR_ENV;
  }
  const dir = path.resolve(raw);
  const realRoot = realOrResolve(repoRoot);
  const realDefault = realOrResolve(defaultDir);
  const realDir = realOrResolve(dir);
  const isDefault = source === 'default';
  const isInsideRepo = insideDir(dir, repoRoot) && insideDir(realDir, realRoot);
  const isExternal = !isDefault || normFs(realDir) !== normFs(realDefault);
  return {
    dir,
    realDir,
    source,
    isDefault,
    isInsideRepo,
    isExternal,
    relToRepo: isInsideRepo ? (posix(path.relative(realRoot, realDir)) || '.') : null,
  };
}

/** 校验挂载根目录存在且为目录；缺失时抛退出码 3（env.vendor-missing）。 */
export function assertVendorRoot(vendor) {
  let st;
  try { st = fs.statSync(vendor.dir); } catch {
    throw new CliError(
      'env.vendor-missing',
      `外部源码包根目录不存在：${vendor.dir}（来源：${vendor.source}）`,
      `确认挂载目录已就绪后重试，或检查 --vendor-root / ${VENDOR_ENV}；取消设置后默认回落到仓内 ${DEFAULT_VENDOR_REL}`,
    );
  }
  if (!st.isDirectory()) {
    throw new CliError(
      'env.vendor-missing',
      `外部源码包根目录不是目录：${vendor.dir}（来源：${vendor.source}）`,
      `把 --vendor-root 或 ${VENDOR_ENV} 指向包含 lemo-opuscar/ 与 sy-style-100/ 的目录`,
    );
  }
  return vendor;
}

/** 解析并完整校验 lock.json 结构（含 repositories 含 null/非对象、commit/sha256/size 与每条相对路径）。 */
export function parseLockFile(filePath, label = LOCK_REL) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    throw new CliError(
      'contract.vendor-lock-mismatch',
      `源码包锁文件不是合法 JSON（${label}）：${e.message}`,
      '不要手改 lock.json；按 cases/vendor/README.md 恢复锁文件',
    );
  }
  if (!isPlainObject(lock) || !Array.isArray(lock.repositories)) {
    throw new CliError(
      'contract.vendor-lock-mismatch',
      `源码包锁文件结构非法（${label}）：缺少 repositories 数组`,
      '不要手改 lock.json；按 cases/vendor/README.md 恢复锁文件',
    );
  }
  const byName = {};
  for (let i = 0; i < lock.repositories.length; i++) {
    const r = lock.repositories[i];
    if (!isPlainObject(r)) {
      throw new CliError(
        'contract.vendor-lock-mismatch',
        `${label} 的 repositories[${i}] 不是合法对象`,
        '锁文件已损坏：恢复仓内 cases/vendor/lock.json',
      );
    }
    if (typeof r.name !== 'string' || !r.name.trim()) {
      throw new CliError('contract.vendor-lock-mismatch', `${label} 的 repositories[${i}] 缺少有效 name`, '恢复仓内 cases/vendor/lock.json');
    }
    if (byName[r.name]) {
      throw new CliError('contract.vendor-lock-mismatch', `${label} 存在重复仓库条目 ${r.name}`, '恢复仓内 cases/vendor/lock.json');
    }
    if (typeof r.commit !== 'string' || !COMMIT_RE.test(r.commit)) {
      throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name} 提交哈希非法：${String(r.commit)}`, '恢复仓内 cases/vendor/lock.json');
    }
    const repoPath = typeof r.path === 'string' && r.path ? r.path : `vendor/${r.name}`;
    assertSafeRelPath(repoPath, `${label} (${r.name}.path)`);
    if (!Array.isArray(r.files) || !r.files.length) {
      throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name} 缺少 files 清单`, '恢复仓内 cases/vendor/lock.json');
    }
    const seen = new Set();
    for (let j = 0; j < r.files.length; j++) {
      const f = r.files[j];
      if (!isPlainObject(f)) {
        throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name}.files[${j}] 不是合法对象`, '恢复仓内 cases/vendor/lock.json');
      }
      assertSafeRelPath(f.path, `${label} (${r.name}.files[${j}].path)`);
      if (seen.has(f.path)) {
        throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name} 包含重复文件条目：${f.path}`, '恢复仓内 cases/vendor/lock.json');
      }
      seen.add(f.path);
      if (!Number.isInteger(f.size) || f.size < 0) {
        throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name}/${f.path} size 非法`, '恢复仓内 cases/vendor/lock.json');
      }
      if (typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) {
        throw new CliError('contract.vendor-lock-mismatch', `${label} 的 ${r.name}/${f.path} sha256 非法`, '恢复仓内 cases/vendor/lock.json');
      }
    }
    byName[r.name] = r;
  }
  for (const name of REQUIRED_REPOS) {
    if (!byName[name]) {
      throw new CliError(
        'contract.vendor-lock-mismatch',
        `${label} 里缺少 ${name} 条目`,
        '锁文件不完整：不要手改 lock.json，按 cases/vendor/README.md 恢复锁文件',
      );
    }
  }
  return { lock, lemo: byName['lemo-opuscar'], sy: byName['sy-style-100'] };
}

/**
 * 读取仓内可信锁文件并核对外部挂载：
 * - 权威锁始终锚定仓内 cases/vendor/lock.json，仓内锁缺失即报退出码 3（env.vendor-lock-missing），绝不盲信外部挂载自带的 lock.json；
 * - 若外部挂载目录下同时存在不同的 lock.json，核对其结构、提交与完整文件清单均与仓内可信锁一致（不符退出码 4）。
 */
export function readVendorLock({ vendorRoot = null, env = process.env, root = ROOT } = {}) {
  const repoRoot = path.resolve(root);
  const vendor = assertVendorRoot(resolveVendorRoot({ vendorRoot, env, root: repoRoot }));
  const repoLockPath = path.join(repoRoot, LOCK_REL);
  if (!fs.existsSync(repoLockPath)) {
    throw new CliError(
      'env.vendor-lock-missing',
      `缺少仓内可信源码包锁文件：${LOCK_REL}`,
      '在完整检出的仓库根目录运行（可执行快照不接受在缺仓内锁时回落信任外部挂载目录自带的 lock.json）',
    );
  }
  const parsed = parseLockFile(repoLockPath, LOCK_REL);
  const extLockPath = path.join(vendor.dir, 'lock.json');
  if (fs.existsSync(extLockPath) && !sameFsTarget(repoLockPath, extLockPath)) {
    const ext = parseLockFile(extLockPath, extLockPath);
    for (const name of REQUIRED_REPOS) {
      const a = name === 'lemo-opuscar' ? parsed.lemo : parsed.sy;
      const b = name === 'lemo-opuscar' ? ext.lemo : ext.sy;
      if (a.commit !== b.commit || manifestOfFiles(a.files) !== manifestOfFiles(b.files)) {
        throw new CliError(
          'contract.vendor-lock-mismatch',
          `外部挂载目录的 lock.json（${name}@${b.commit.slice(0, 7)}）与仓内可信锁 ${LOCK_REL}（${name}@${a.commit.slice(0, 7)}）不一致`,
          `把外部挂载包同步到仓内 ${LOCK_REL} 锁定的提交，或取消 ${VENDOR_ENV} 回落到仓内快照`,
        );
      }
    }
  }
  return { vendor, lockPath: repoLockPath, ...parsed };
}

/** 定位单个快照目录（如 lemo-opuscar / sy-style-100），缺失时退出码 3（env.vendor-missing）。 */
export function resolveVendorPackage(vendor, repoEntry, { root = ROOT } = {}) {
  const repoRoot = path.resolve(root);
  const sub = String(repoEntry.path || repoEntry.name).replace(/^vendor\//, '');
  assertSafeRelPath(sub, `vendor package (${repoEntry.name})`);
  const dir = path.join(vendor.dir, sub);
  let st;
  try { st = fs.statSync(dir); } catch {
    throw new CliError(
      'env.vendor-missing',
      `源码包 ${repoEntry.name} 不存在：${dir}（挂载源：${vendor.source}）`,
      `确认挂载目录包含 ${sub}/（提交 ${String(repoEntry.commit).slice(0, 7)}），或取消 --vendor-root / ${VENDOR_ENV} 回落到仓内 ${DEFAULT_VENDOR_REL}`,
    );
  }
  if (!st.isDirectory()) {
    throw new CliError(
      'env.vendor-missing',
      `源码包路径不是目录：${dir}（挂载源：${vendor.source}）`,
      `确认 ${sub} 是完整的只读快照目录`,
    );
  }
  const realRoot = realOrResolve(repoRoot);
  const realDir = realOrResolve(dir);
  const isInsideRepo = insideDir(dir, repoRoot) && insideDir(realDir, realRoot);
  return {
    name: repoEntry.name,
    sub,
    dir,
    realDir,
    isInsideRepo,
    relToRepo: isInsideRepo ? (posix(path.relative(realRoot, realDir)) || '.') : null,
  };
}

/**
 * 解析快照包内的单个受控文件：禁止包内任意中间目录或文件为符号链接、禁止真实路径越出包根目录。
 * 返回 { abs, real, stat }；违规抛出退出码 4（contract.vendor-mismatch）。
 */
export function resolveSafeFileInRoot(pkgDir, relPath) {
  const parts = assertSafeRelPath(relPath, 'vendor file');
  const pkgReal = realpathNative(pkgDir);
  let cur = pkgReal;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let lst;
    try { lst = fs.lstatSync(cur); } catch {
      throw new CliError('contract.vendor-mismatch', `快照缺少文件：${relPath}`, '恢复完整只读快照后再试');
    }
    if (lst.isSymbolicLink()) {
      throw new CliError('contract.vendor-mismatch', `快照内存在不允许的符号链接：${relPath}`, '只读快照内不允许符号链接；请使用与 cases/vendor/lock.json 一致的原始文件');
    }
    if (i < parts.length - 1) {
      if (!lst.isDirectory()) throw new CliError('contract.vendor-mismatch', `快照路径段不是目录：${relPath}`);
    } else if (!lst.isFile()) {
      throw new CliError('contract.vendor-mismatch', `快照条目不是普通文件：${relPath}`);
    }
  }
  const real = realpathNative(cur);
  if (!insideDir(real, pkgReal)) {
    throw new CliError('contract.vendor-mismatch', `快照文件真实路径越出包根目录：${relPath}`, '确认快照内无符号链接或越界挂载');
  }
  return { abs: cur, real, stat: fs.lstatSync(cur) };
}

/** 逐文件核对挂载快照与锁文件（相对路径、禁止包内符号链接、真实路径边界、大小、可选 sha256）：返回 [{ path, problem }]。 */
export function verifyVendorPackage(pkgDir, repoEntry, { hash = true } = {}) {
  const bad = [];
  let pkgReal;
  try { pkgReal = realpathNative(pkgDir); } catch { return [{ path: '.', problem: '目录不存在' }]; }
  for (const f of repoEntry.files || []) {
    try {
      const { real, stat } = resolveSafeFileInRoot(pkgReal, f.path);
      if (stat.size !== f.size) { bad.push({ path: f.path, problem: `大小 ${stat.size}，锁里是 ${f.size}` }); continue; }
      if (hash && sha256Buf(fs.readFileSync(real)) !== f.sha256) bad.push({ path: f.path, problem: 'sha256 与锁不符' });
    } catch (e) {
      bad.push({ path: String(f?.path ?? '?'), problem: e.message });
    }
  }
  return bad;
}

/**
 * 内存校验后写入锁定的文件列表到全新空目标目录（dstDir）：
 * - 对每个源文件检查包内非符号链接与真实路径边界，读取进内存后同时核对 size 与 sha256；
 * - 对目标目录每层父目录与目标文件均确认不越出 dstDir 且不跟随符号链接（wx 独占写入），消除 TOCTOU 与目录穿越。
 */
export function copyLockedFiles(srcDir, dstDir, files) {
  const srcReal = realpathNative(srcDir);
  fs.mkdirSync(dstDir, { recursive: true });
  const dstReal = realpathNative(dstDir);
  for (const f of files) {
    const parts = assertSafeRelPath(f.path, 'copyLockedFiles');
    const { real } = resolveSafeFileInRoot(srcReal, f.path);
    const buf = fs.readFileSync(real);
    if (buf.length !== f.size || sha256Buf(buf) !== f.sha256) {
      throw new CliError(
        'contract.vendor-mismatch',
        `复制时发现快照内容与锁不符：${f.path}`,
        '检查外部挂载快照是否在运行期间被改动，或恢复只读快照后重试',
      );
    }
    let cur = dstReal;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]);
      if (fs.existsSync(cur)) {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new CliError('contract.vendor-mismatch', `目标暂存目录存在异常路径段：${f.path}`);
        }
      } else {
        fs.mkdirSync(cur);
      }
      if (!insideDir(realpathNative(cur), dstReal)) {
        throw new CliError('contract.vendor-mismatch', `目标目录越出暂存根：${f.path}`);
      }
    }
    const dst = path.join(cur, parts[parts.length - 1]);
    if (!insideDir(path.resolve(dst), dstReal)) {
      throw new CliError('contract.vendor-mismatch', `目标文件越出暂存根：${f.path}`);
    }
    fs.writeFileSync(dst, buf, { flag: 'wx' });
    if (f.mode === '100755') fs.chmodSync(dst, 0o755);
  }
}

/** 从已锁定的快照包读取单个 UTF-8 文本文件：要求文件在锁清单内、包内无符号链接越界且字节 SHA256 与锁一致。 */
export function readVerifiedVendorFile(pkgDir, relPath, expectedSha256) {
  if (!expectedSha256) {
    throw new CliError('contract.vendor-mismatch', `文件不在可信锁清单中：${relPath}`, '只允许读取 cases/vendor/lock.json 登记的快照文件');
  }
  const { real } = resolveSafeFileInRoot(pkgDir, relPath);
  const buf = fs.readFileSync(real);
  if (sha256Buf(buf) !== expectedSha256) {
    throw new CliError('contract.vendor-mismatch', `快照文件 ${relPath} 的 SHA256 与可信锁不一致`, '恢复只读快照或同步外部挂载包到锁定的提交');
  }
  return buf.toString('utf8');
}
