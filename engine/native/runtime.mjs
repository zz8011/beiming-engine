#!/usr/bin/env node
// 北冥引擎 · 原生层 · 仓内源码运行时构建与校验：B 路线（北冥原生 · BNE）的原生运行时源码在仓内 packages/raea/，
// 由本工具编译并打包到仓库外缓存目录（不把二进制提交入库），engine/native/runtime.lock.json 绑定 packages/raea 的 git tree 哈希。
//
//   node engine/native/runtime.mjs status [--json]
//        核对 RAEA_BIN：仓内 packages/raea 树哈希与锁一致、构建清单 .beiming-runtime.json 的 sourceTree 与当前源码一致、
//        share/beiming_raea/VERSION 与锁一致、可执行文件与动态库 sha256 与构建清单一致、SDK 目录哈希与主题样式表
//        share/beiming_raea/engine/cli/template/theme.css 的 sha256（清单 themeSha256）与构建清单一致（不启动 GPU）。
//   node engine/native/runtime.mjs hash [--json]
//        计算当前 packages/raea 的 git tree 哈希并与锁比对；若已设 RAEA_BIN，一并输出可执行文件与 VERSION 哈希。
//   node engine/native/runtime.mjs build [--dest <目录>] [--target-dir <目录>] [--update-lock] [--json]
//        检查 packages/raea/Cargo.toml、sdk/、engine/cli/template/theme.css、cargo 与 bun → cargo build --release --locked -p beiming-raea-cli --no-default-features →
//        暂存到 <dest> 旁边的临时目录（bin/beiming-raea、bin/libbeiming_raea_bundle.*、share/beiming_raea/sdk/ + bun install --frozen-lockfile、
//        share/beiming_raea/engine/cli/template/theme.css、share/beiming_raea/VERSION、.beiming-runtime.json）→ 原子替换 <dest>（默认 <缓存>/beiming/raea/<sourceTree>/<平台>/）→
//        打印 RAEA_BIN 应设的值。--dest 已有非空内容且不是本工具构建的（缺少 .beiming-runtime.json）时拒绝覆盖（exit 2）。
//        缓存位置：XDG_CACHE_HOME 或 ~/.cache（Windows 用 %LOCALAPPDATA%）；Cargo 构建目录可用 --target-dir 或 CARGO_TARGET_DIR 覆写。
//
// 代码里：
//   computeSourceTree(root, sourceDir) → 40 位 hex git tree 哈希（临时 GIT_INDEX_FILE 计算，与 HEAD:<sourceDir> 一致且能感知未提交改动）
//   resolveRuntime({ env, cwd, root, lock, sourceTree }) → { exe, real, version, versionFile, versionSha256, manifestFile, sourceTree, platform,
//                                                                binarySha256, bundleSha256, sdkSha256, themeSha256, lock, verified, problems }
//   sha256RegularFile(path) → 安装目录里普通文件的 sha256（单 fd：O_NONBLOCK 打开 → fstat 只认普通文件 → 从同一 fd 流式读；
//                                 管道 / 目录 / 设备 / 末级符号链接一律拒收，不会卡在 open 或读入无界流；VERSION 也走同一套守卫）
//   缺失、源码树漂移、构建过期、版本或哈希不符 → exit 3（env.*）。
// 退出码：0 · 2 用法错误 · 3 运行时 / 源码 / 工具缺失或核对失败 · 124 构建超时。
import { access, chmod, constants, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { THEME_ASSET, hashSdkTree, stageRuntimeAssets } from './runtime-assets.mjs';
export { hashSdkTree };
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EXIT, bind, exitWith, fail, log, offCleanup, onCleanup, runQuick, spawnStream, warn } from './cli.mjs';
import { defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../..');
export const LOCK_PATH = join(HERE, 'runtime.lock.json');
// build 写进 <dest> 的构建清单：既用于核对 sourceTree 与可执行文件 sha256，也作为 --dest 可安全替换的标记
export const INSTALL_MARK = '.beiming-runtime.json';
export const DEFAULT_SOURCE_DIR = 'packages/raea';
export const DEFAULT_BINARY_NAME = 'beiming-raea';
const SDK_BUN_DIRS = ['raea', 'react/js', 'react/tw'];
const GIT_ENV_STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
const BUILD_HINT = '运行 node engine/native/runtime.mjs build（或 beiming b build-runtime），再按输出设置 RAEA_BIN';

export const loadLock = async (root = REPO_ROOT) => JSON.parse(await readFile(root === REPO_ROOT ? LOCK_PATH : join(root, 'engine/native/runtime.lock.json'), 'utf8'));

export function cleanGitEnv(baseEnv = process.env, extra = null) {
  const out = { ...baseEnv };
  for (const k of GIT_ENV_STRIP) delete out[k];
  return extra ? { ...out, ...extra } : out;
}

export function runtimeExecEnv(baseEnv = process.env, extra = null) {
  const out = { ...baseEnv };
  delete out.BEIMING_RAEA_HOME;
  out.BEIMING_RAEA_NO_TREE = '1';
  return extra ? { ...out, ...extra } : out;
}

function buildCargoEnv(baseEnv = process.env) {
  const out = { ...baseEnv };
  delete out.BEIMING_RAEA_BUNDLE_SKIP;
  delete out.BEIMING_RAEA_HOME;
  return out;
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

function isSameOrInside(child, parent, platform = process.platform) {
  const norm = s => (platform === 'win32' ? s.toLowerCase() : s);
  const rel = relative(norm(parent), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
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
    throw fail(EXIT.ENV, 'bad-runtime', `无法检查 RAEA_BIN 的${what}：${p}`, BUILD_HINT);
  }
  if (st.isSymbolicLink()) {
    throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN 的${what}是符号链接（拒绝符号链接或悬空链接）：${p}`, BUILD_HINT);
  }
  return hashFn(p, 'bad-runtime', `RAEA_BIN 的${what}不是普通文件或无法读取：${p}`);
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

export function binaryFileName(binaryName = DEFAULT_BINARY_NAME, platform = process.platform) {
  return platform === 'win32' ? `${binaryName}.exe` : binaryName;
}

export function bundleLibName(platform = process.platform) {
  if (platform === 'darwin') return 'libbeiming_raea_bundle.dylib';
  if (platform === 'win32') return 'beiming_raea_bundle.dll';
  return 'libbeiming_raea_bundle.so';
}

export function cacheRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'beiming');
  return join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'beiming');
}

// 计算仓内 sourceDir（默认 packages/raea）的精确 40 位 git tree 哈希：
// 若该目录已入库且工作区/暂存区零改动，直接返回 HEAD:<sourceDir>；否则用临时 GIT_INDEX_FILE 构造空索引、
// git add -- <sourceDir>（自动遵守 .gitignore，忽略 target/ 与 node_modules/）再 git write-tree --prefix=<sourceDir>/，
// 提交后与 git rev-parse HEAD:<sourceDir> 完全一致，同时能立刻检出未提交的源码改动。
export async function computeSourceTree(root = REPO_ROOT, sourceDir = DEFAULT_SOURCE_DIR, { run = runQuick, env = process.env } = {}) {
  const rel = String(sourceDir || DEFAULT_SOURCE_DIR).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    throw fail(EXIT.ENV, 'no-source', `找不到仓内运行时源码目录：${abs}`, '确认仓库检出完整（packages/raea/ 存在）');
  }
  const baseGitEnv = cleanGitEnv(env);
  const head = run('git', ['-C', root, 'rev-parse', '--verify', '-q', `HEAD:${rel}`], { env: baseGitEnv, timeoutMs: 15000, label: 'git rev-parse' });
  const headHash = head.status === 0 ? head.stdout.trim() : '';
  if (/^[0-9a-f]{40}$/.test(headHash)) {
    const st = run('git', ['-C', root, 'status', '--porcelain', '--untracked-files=all', '--', rel], { env: baseGitEnv, timeoutMs: 30000, label: 'git status' });
    if (st.status === 0 && !st.stdout.trim()) return headHash;
  }
  const tmpDir = await mkdtemp(join(tmpdir(), 'beiming-raea-tree-'));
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

// 解析 RAEA_BIN 的规范目标路径并校验为普通文件（按需校验可执行权限）：悬空链接、循环链接与非普通文件一律 Fail-Closed。
async function resolveRuntimeBinaryPath(exe, { allowMissing = false, requireExecutable = true } = {}) {
  let lst;
  try {
    lst = await lstat(exe);
  } catch (e) {
    if (allowMissing && e?.code === 'ENOENT') return null;
    throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN 指向的文件不存在或无法访问：${exe}`, BUILD_HINT);
  }
  let real;
  try {
    real = await realpath(exe);
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN ${lst.isSymbolicLink() ? '是悬空或无法解析的符号链接' : '路径无法规范解析'}：${exe}`, BUILD_HINT);
  }
  let realStat;
  try {
    realStat = await lstat(real);
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN 解析后的目标无法访问：${real}`, BUILD_HINT);
  }
  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN 指向的不是普通文件：${real}`, BUILD_HINT);
  }
  if (requireExecutable) {
    try {
      await access(real, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    } catch {
      throw fail(EXIT.ENV, 'bad-runtime', `RAEA_BIN 指向的文件不存在或不可执行：${real}`, BUILD_HINT);
    }
  }
  return real;
}

export async function resolveRuntime({ env = process.env, cwd = process.cwd(), root = REPO_ROOT, lock, sourceTree } = {}) {
  lock ??= await loadLock(root);
  const raw = env.RAEA_BIN;
  if (!raw) {
    throw fail(EXIT.ENV, 'no-runtime', '没有设置 RAEA_BIN（需要先从仓内源码 packages/raea 构建原生运行时）', BUILD_HINT);
  }
  const exe = resolve(cwd, raw);
  const real = await resolveRuntimeBinaryPath(exe, { allowMissing: false, requireExecutable: true });
  const sourceDir = lock.sourceDir || DEFAULT_SOURCE_DIR;
  const liveSourceTree = sourceTree ?? await computeSourceTree(root, sourceDir, { env });
  if (!/^[0-9a-f]{40}$/.test(lock.sourceTree || '') || liveSourceTree !== lock.sourceTree) {
    throw fail(EXIT.ENV, 'source-drift', `仓内源码 ${sourceDir} 的树哈希 ${liveSourceTree} 与 runtime.lock.json 锁定值 ${lock.sourceTree || '缺失'} 不符`,
      '运行 node engine/native/runtime.mjs build --update-lock 重新构建并刷新锁文件');
  }
  const prefix = resolve(dirname(real), '..');
  const manifestFile = join(prefix, INSTALL_MARK);
  let meta;
  try {
    meta = JSON.parse(await readFile(manifestFile, 'utf8'));
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `找不到或无法读取运行时构建清单 ${manifestFile}`, BUILD_HINT);
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw fail(EXIT.ENV, 'bad-runtime', `运行时构建清单格式非法：${manifestFile}`, BUILD_HINT);
  }
  if (meta.sourceTree !== liveSourceTree) {
    throw fail(EXIT.ENV, 'runtime-stale', `RAEA_BIN 构建时的源码树哈希 ${manifestValueText(meta.sourceTree)} 与当前 ${sourceDir}（${liveSourceTree}）不一致（运行时已过期）`, BUILD_HINT);
  }
  const versionFile = join(prefix, 'share', 'beiming_raea', 'VERSION');
  // VERSION 与可执行文件、动态库、主题样式表走同一套单 fd 守卫：符号链接（哪怕指向同文本的普通文件）、管道、目录、设备
  // 一律在这里按 env.bad-runtime 拒收，并在同一次读取里取出文本与 sha256 给 status 复用；否则会先报 verified: true，
  // 再由 status 对符号链接 VERSION 抛裸 Error，变成 exit 1 / failure.internal。
  let version;
  let versionSha256;
  try {
    ({ text: version, sha256: versionSha256 } = await readRegularTextFile(versionFile));
  } catch {
    throw fail(EXIT.ENV, 'bad-runtime', `找不到运行时版本声明 ${versionFile}，或它不是普通文件（管道 / 目录 / 设备 / 符号链接或超过 ${MAX_TEXT_FILE_BYTES} 字节上限一律拒收）`,
      `构建目录需保留 bin/、share/beiming_raea/ 与 ${INSTALL_MARK}；请重跑 node engine/native/runtime.mjs build`);
  }
  if (version !== lock.version) {
    throw fail(EXIT.ENV, 'runtime-version', `runtime.lock.json 锁定版本是 ${lock.version}，RAEA_BIN 是 ${version}`, BUILD_HINT);
  }
  const binarySha256 = await hashRuntimeFile(real, 'bad-runtime', `RAEA_BIN 指向的不是普通文件或无法读取：${real}`);
  if (typeof meta.binarySha256 !== 'string' || !HEX64.test(meta.binarySha256) || meta.binarySha256 !== binarySha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `RAEA_BIN 的 sha256 ${binarySha256} 与构建清单记录 ${manifestValueText(meta.binarySha256)} 不符（可执行文件被替换或改动过）`, BUILD_HINT);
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
  const sdkDir = join(prefix, 'share', 'beiming_raea', 'sdk');
  let sdkSha256;
  try {
    sdkSha256 = hashSdkTree(sdkDir);
  } catch {
    throw fail(EXIT.ENV, 'runtime-hash', `缺少或无法读取运行时 SDK 目录 ${sdkDir}`, BUILD_HINT);
  }
  if (sdkSha256 !== meta.sdkSha256) {
    throw fail(EXIT.ENV, 'runtime-hash', `运行时 SDK 目录 ${sdkDir} 的哈希 ${sdkSha256} 与构建清单记录 ${meta.sdkSha256} 不符（SDK 被改动或残缺）`, BUILD_HINT);
  }
  // 运行时启动时按 BEIMING_RAEA_HOME 读取主题样式表 theme.css：缺文件（旧缓存）、清单缺 themeSha256（旧清单）或内容被改动，
  // 要在入口预检就拒收，而不是等到运行时读样式表时才失败。
  const themeFile = join(prefix, 'share', 'beiming_raea', THEME_ASSET);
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

export async function buildRuntime({
  root = REPO_ROOT,
  dest = null,
  targetDir = null,
  updateLock = false,
  env = process.env,
  run = runQuick,
  spawnFn = spawnStream,
  renameFn = rename,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const lock = await loadLock(root);
  const sourceDir = lock.sourceDir || DEFAULT_SOURCE_DIR;
  const binaryName = lock.binaryName || DEFAULT_BINARY_NAME;
  const sourceRoot = join(root, sourceDir);
  if (!existsSync(join(sourceRoot, 'Cargo.toml'))) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${join(sourceRoot, 'Cargo.toml')}`, '确认仓内 packages/raea/ 源码完整');
  }
  const srcSdkDir = join(sourceRoot, 'sdk');
  if (!existsSync(srcSdkDir)) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${srcSdkDir}`, '确认仓内 packages/raea/sdk/ 源码完整');
  }
  // 运行时启动要读取主题样式表：源文件缺失就在耗时的 cargo build 之前拒绝，不留下一个装完才坏的运行时
  const srcThemeFile = join(sourceRoot, THEME_ASSET);
  if (!await isRegularFile(srcThemeFile)) {
    throw fail(EXIT.ENV, 'no-source', `找不到 ${srcThemeFile}`, '确认仓内 packages/raea/ 源码完整（运行时主题样式表不得缺失）');
  }
  const cargoCheck = run('cargo', ['--version'], { env, timeoutMs: 15000, label: 'cargo' });
  if (cargoCheck.status !== 0) {
    throw fail(EXIT.ENV, 'missing-program', `cargo 不可用：${(cargoCheck.stderr || cargoCheck.stdout || '').trim()}`, '安装 Rust 工具链（https://rustup.rs）并把 ~/.cargo/bin 加进 PATH');
  }
  const bunCheck = run('bun', ['--version'], { env, timeoutMs: 15000, label: 'bun' });
  if (bunCheck.status !== 0) {
    throw fail(EXIT.ENV, 'missing-program', `bun 不可用：${(bunCheck.stderr || bunCheck.stdout || '').trim()}`, '安装 Bun（https://bun.sh）并把 ~/.bun/bin 加进 PATH');
  }
  // packages/raea/sdk 的 bun.lock 是 lockfileVersion 2，bun 1.4 起才能按锁原样安装（--frozen-lockfile）
  const [bunMajor, bunMinor] = ((bunCheck.stdout || '').match(/(\d+)\.(\d+)/) || [0, 0, 0]).slice(1).map(Number);
  if (bunMajor < 1 || (bunMajor === 1 && bunMinor < 4)) {
    throw fail(EXIT.ENV, 'missing-program', `bun ${(bunCheck.stdout || '').trim() || '版本未知'} 太旧：packages/raea/sdk 的 bun.lock 要用 bun 1.4 或更新版本才能按锁安装`, '运行 bun upgrade 升到 1.4 或更新版本后重试');
  }
  const sourceTree = await computeSourceTree(root, sourceDir, { run, env });
  const platKey = platformKey(platform, arch);
  const resolvedTargetDir = resolve(targetDir || env.CARGO_TARGET_DIR || join(cacheRoot(env, platform), 'raea', 'target'));
  const resolvedDest = resolve(dest || join(cacheRoot(env, platform), 'raea', sourceTree, platKey));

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

  const cargoEnv = buildCargoEnv(env);
  log(`构建仓内运行时 ${sourceDir}（tree ${sourceTree.slice(0, 12)}，target ${resolvedTargetDir}）……`);
  const t0 = performance.now();
  const buildRes = await spawnFn('cargo', ['build', '--release', '--locked', '-p', 'beiming-raea-cli', '--no-default-features', '--target-dir', resolvedTargetDir], {
    cwd: sourceRoot,
    env: cargoEnv,
    timeoutMs: 60 * 60 * 1000,
    label: 'cargo build beiming-raea-cli',
  });
  if (buildRes.code !== 0) {
    throw fail(EXIT.FAIL, 'cargo-build', `cargo build 失败（退出码 ${buildRes.code ?? buildRes.signal}）`, '检查 Rust / Xcode Metal（macOS）或系统构建依赖后重试');
  }
  const postBuildTree = await computeSourceTree(root, sourceDir, { run, env });
  if (postBuildTree !== sourceTree) {
    throw fail(EXIT.ENV, 'source-drift', `构建期间仓内源码 ${sourceDir} 发生变化（构建前 ${sourceTree.slice(0, 12)}，构建后 ${postBuildTree.slice(0, 12)}）`, '确认 Cargo 构建未改写仓内文件（含 Cargo.lock）且无并发改动后重试');
  }
  const binFile = binaryFileName(binaryName, platform);
  const builtBin = join(resolvedTargetDir, 'release', binFile);
  if (!existsSync(builtBin)) {
    throw fail(EXIT.FAIL, 'cargo-output', `构建成功但找不到可执行文件：${builtBin}`, '确认 packages/raea/engine/cli/Cargo.toml 的 bin 名称与 runtime.lock.json 的 binaryName 一致');
  }
  const libFile = bundleLibName(platform);
  const builtLib = join(resolvedTargetDir, 'release', libFile);
  if (!existsSync(builtLib)) {
    throw fail(EXIT.FAIL, 'cargo-output', `构建成功但找不到配套动态库：${builtLib}`, '确认未跳过 bundle 动态库构建且 packages/raea/runtime/react 构建完整');
  }

  await mkdir(dirname(resolvedDest), { recursive: true });
  const staging = await mkdtemp(join(dirname(resolvedDest), `.${basename(resolvedDest)}.part-`));
  const dropStaging = onCleanup(() => rm(staging, { recursive: true, force: true }));
  let version = lock.version;
  let binarySha256;
  let bundleSha256;
  let sdkSha256;
  let themeSha256;
  let exe;
  try {
    const stageBinDir = join(staging, 'bin');
    const stageShareDir = join(staging, 'share', 'beiming_raea');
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
      // 按 bun.lock 原样安装、不改写（锁对不上就失败），SDK 依赖随源码树一起锁定；只在仓外暂存副本里装，绝不在仓内 packages/raea/ 执行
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

    // 替换前再次以 lstat 核对目标路径，采用「旧目录备份 rename → 新目录 rename → 失败回滚 → 清理备份」原子替换
    await assertReplaceable(resolvedDest);
    let destExists = true;
    try { await lstat(resolvedDest); } catch (e) { if (e?.code === 'ENOENT') destExists = false; else throw e; }
    let backup = null;
    if (destExists) {
      backup = join(dirname(resolvedDest), `.${basename(resolvedDest)}.old-${process.pid}-${Date.now()}`);
      await renameFn(resolvedDest, backup);
    }
    try {
      await renameFn(staging, resolvedDest);
    } catch (swapErr) {
      if (backup) {
        try { await renameFn(backup, resolvedDest); } catch { /* 尽力回滚 */ }
      }
      throw swapErr;
    }
    if (backup) await rm(backup, { recursive: true, force: true }).catch(() => {});
    exe = join(resolvedDest, 'bin', binFile);
  } finally {
    offCleanup(dropStaging);
    await rm(staging, { recursive: true, force: true });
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
  log(platform === 'win32' ? `  $env:RAEA_BIN = '${exe}'` : `  export RAEA_BIN="${exe}"`);
  return {
    exe,
    dest: resolvedDest,
    targetDir: resolvedTargetDir,
    sourceDir,
    sourceTree,
    version,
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
  log(`运行时 ${r.version}（${r.platform}）：${r.exe}`);
  log(`  源码树 ${r.sourceTree.slice(0, 12)}…  与 runtime.lock.json 一致`);
  log(`  可执行文件 sha256 ${r.binarySha256.slice(0, 16)}…${r.bundleSha256 ? `，动态库 ${r.bundleSha256.slice(0, 16)}…` : ''}  与构建清单一致`);
  log(`  SDK ${r.sdkSha256.slice(0, 16)}…、主题样式表 ${r.themeSha256.slice(0, 16)}…  与构建清单一致`);
  return {
    data: {
      exe: r.exe,
      version: r.version,
      platform: r.platform,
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
  if (process.env.RAEA_BIN) {
    const exe = resolve(process.cwd(), process.env.RAEA_BIN);
    const real = await resolveRuntimeBinaryPath(exe, { allowMissing: true, requireExecutable: false });
    if (real !== null) {
      const binarySha256 = await hashRuntimeFile(real, 'bad-runtime', `RAEA_BIN 的可执行文件不是普通文件或无法读取：${real}`);
      const prefix = resolve(dirname(real), '..');
      const versionFile = join(prefix, 'share', 'beiming_raea', 'VERSION');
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
    updateLock: Boolean(a['update-lock']),
  });
  return { data };
}

export const command = defineCommand({
  name: 'native:runtime',
  summary: 'B 路线（北冥原生 · BNE）仓内源码运行时（packages/raea）的构建、源码树哈希与核对',
  usage: [
    'node engine/native/runtime.mjs status [--json]',
    'node engine/native/runtime.mjs hash [--json]',
    'node engine/native/runtime.mjs build [--dest <目录>] [--target-dir <目录>] [--update-lock] [--json]',
  ],
  description: [
    '  status  核对 RAEA_BIN：packages/raea 源码树哈希、构建清单 .beiming-runtime.json、VERSION 与可执行文件 sha256（不启动 GPU）',
    '  hash    计算 packages/raea 的 git tree 哈希并与 engine/native/runtime.lock.json 比对（已设 RAEA_BIN 时一并打印二进制哈希）',
    '  build   从仓内 packages/raea/ 源码构建 beiming-raea 与 SDK 到仓库外缓存目录（默认 <缓存>/beiming/raea/<sourceTree>/<平台>/）',
  ],
  positionals: [{ name: 'sub', label: '<status|hash|build>', describe: '子命令' }],
  options: {
    dest: { type: 'string', arg: '<目录>', describe: 'build：安装目录（默认 <缓存>/beiming/raea/<sourceTree>/<平台>/）；要是新目录、空目录或上次 build 装的，否则拒绝覆盖' },
    'target-dir': { type: 'string', arg: '<目录>', describe: 'build：Cargo 构建缓存目录（默认取 CARGO_TARGET_DIR 或 <缓存>/beiming/raea/target）' },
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
