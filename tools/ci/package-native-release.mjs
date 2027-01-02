#!/usr/bin/env node
// 北冥引擎 · 发版流水线辅助：构建与打包三平台原生运行时归档（.tar.zst / .tar.gz / .zip）、
// 校验发版清单是否需要重编，以及汇总生成 engine/native/runtime-release.json 与 SHA256SUMS。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readSync, rmSync } from 'node:fs';
import { appendFile, copyFile, cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { EXIT, bind, exitWith, fail, log, runQuick } from '../../engine/native/cli.mjs';
import {
  assertSafeTarFile,
  assertSafeTarGzFile,
  assertSafeTarZstFile,
  assertSafeZipFile,
  supportsNodeZstd,
} from '../../engine/native/install.mjs';
import {
  DEFAULT_BINARY_NAME,
  DEFAULT_SOURCE_DIR,
  INSTALL_MARK,
  LOCK_PATH,
  RELEASE_MANIFEST_PATH,
  REPO_ROOT,
  binaryFileName,
  buildRuntime,
  bundleLibName,
  computeSourceTree,
  hashSdkTree,
  loadReleaseManifest,
  normalizeReleasePlatform,
  platformKey,
  readRegularTextFile,
  releasePlatformKey,
  runtimeExecEnv,
  sha256RegularFile,
} from '../../engine/native/runtime.mjs';
import { THEME_ASSET } from '../../engine/native/runtime-assets.mjs';

export const REQUIRED_PLATFORMS = Object.freeze(['darwin-arm64', 'linux-x64', 'win32-x64']);
export const R3D_RIGHTS_HOLD_CODE = 'rights.r3d-distribution-suspended';
export const R3D_RIGHTS_HOLD_STATUS = 'suspended-rights-hold';
const R3D_ASSET_NAME_RE = /^beiming-r3d(?:[-.]|$)/i;
const isR3dDistributionSuspended = () => true;

function rightsHoldError(message) {
  return new CliError(
    R3D_RIGHTS_HOLD_CODE,
    message,
    {
      hint: 'B 路线原生运行时（beiming-r3d）因权利核验已暂停公开归档构建、打包与分发；请使用已清权 A/C/D 路线与 beiming-for3d。',
      exitCode: EXIT.CONTRACT,
    },
  );
}
const HEX64 = /^[0-9a-f]{64}$/;
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const PS_COMPRESS_ARCHIVE_SCRIPT = 'Compress-Archive -LiteralPath $env:PS_ZIP_BIN_PATH,$env:PS_ZIP_SHARE_PATH,$env:PS_ZIP_MARK_PATH -DestinationPath $env:PS_ZIP_OUT_PATH -Force';
const PS_COMPRESS_ARCHIVE_ENCODED = Buffer.from(PS_COMPRESS_ARCHIVE_SCRIPT, 'utf16le').toString('base64');
const PRUNE_SDK_SUBDIRS = Object.freeze([
  join('r3d', 'node_modules'),
  join('r3d', 'conformance'),
  join('r3d', 'tools'),
  join('react', 'js', 'tests'),
]);

/** Windows Git Bash 下优先使用系统原生 bsdtar（System32\\tar.exe），避免命中 GNU tar 将盘符冒号误当远程主机或静默写出伪 zip。 */
export function tarBin(hostPlatform = process.platform, env = process.env) {
  if (hostPlatform === 'win32') {
    const sysRoot = env?.SystemRoot || env?.SYSTEMROOT || 'C:\\Windows';
    const winTar = join(sysRoot, 'System32', 'tar.exe');
    if (existsSync(winTar)) return winTar;
  }
  return 'tar';
}

export function hasZipMagic(filePath) {
  if (!existsSync(filePath)) return false;
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    return readSync(fd, buf, 0, 4, 0) === 4 && buf.equals(ZIP_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function osOfReleasePlatform(relPlat) {
  if (relPlat.startsWith('darwin-')) return 'darwin';
  if (relPlat.startsWith('win32-')) return 'win32';
  return 'linux';
}

function archOfReleasePlatform(relPlat) {
  return relPlat.endsWith('-arm64') ? 'arm64' : 'x64';
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((res, rej) => {
    createReadStream(filePath).on('data', d => hash.update(d)).on('end', res).on('error', rej);
  });
  return hash.digest('hex');
}

export function isReleaseManifestReady(manifest, expectedSourceTree = null) {
  if (!manifest || typeof manifest !== 'object' || !manifest.platforms) return false;
  if (expectedSourceTree && manifest.sourceTree !== expectedSourceTree) return false;
  for (const plat of REQUIRED_PLATFORMS) {
    const entry = manifest.platforms[plat];
    if (!entry || entry.status !== 'ready') return false;
    for (const key of ['binarySha256', 'bundleSha256', 'sdkSha256', 'themeSha256']) {
      if (!HEX64.test(entry[key] || '')) return false;
    }
    const needFmts = plat === 'win32-x64' ? ['zst', 'gz', 'zip'] : ['zst', 'gz'];
    for (const fmt of needFmts) {
      if (!entry.archives?.[fmt]?.file || !HEX64.test(entry.archives?.[fmt]?.sha256 || '')) return false;
    }
  }
  return true;
}

export function isReleaseManifestRightsHold(manifest) {
  if (!manifest || typeof manifest !== 'object' || !manifest.platforms) return false;
  if (manifest.releaseBase !== null && manifest.releaseBase !== undefined && manifest.releaseBase !== '') return false;
  for (const plat of REQUIRED_PLATFORMS) {
    const entry = manifest.platforms[plat];
    if (!entry || entry.status !== R3D_RIGHTS_HOLD_STATUS) return false;
    for (const key of ['binarySha256', 'bundleSha256', 'sdkSha256', 'themeSha256']) {
      if (entry[key] !== null) return false;
    }
    const archives = entry.archives && typeof entry.archives === 'object' ? Object.values(entry.archives) : [];
    for (const info of archives) {
      if (info && info.sha256 !== null) return false;
    }
  }
  return true;
}

export async function checkBuildNeeded({
  root = REPO_ROOT,
  manifestPath = null,
  sourceDir = DEFAULT_SOURCE_DIR,
  rebuild = false,
  run = runQuick,
} = {}) {
  if (isR3dDistributionSuspended()) {
    if (rebuild) {
      throw rightsHoldError('已暂停 beiming-r3d 公开归档构建与分发，拒绝通过 --rebuild-r3d 触发公开重编');
    }
    const sourceTree = await computeSourceTree(root, sourceDir, { run });
    const manifest = await loadReleaseManifest(root, manifestPath).catch(() => null);
    return {
      sourceTree,
      ready: false,
      needBuild: false,
      rebuild: false,
      suspended: true,
      reason: 'rights-hold',
      manifestSourceTree: manifest?.sourceTree ?? null,
    };
  }
  const sourceTree = await computeSourceTree(root, sourceDir, { run });
  const manifest = await loadReleaseManifest(root, manifestPath);
  const ready = isReleaseManifestReady(manifest, sourceTree);
  const needBuild = Boolean(rebuild) || !ready;
  return { sourceTree, ready, needBuild, rebuild: Boolean(rebuild), manifestSourceTree: manifest?.sourceTree ?? null };
}

function hasProgram(cmd, run = runQuick, env = process.env) {
  try {
    const res = run(cmd, ['--version'], { env, timeoutMs: 10_000, label: cmd });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function compressZst(rawTar, outZst, run = runQuick, env = process.env) {
  if (hasProgram('zstd', run, env)) {
    try {
      const res = run('zstd', ['-19', '-T0', '-f', rawTar, '-o', outZst], { env, timeoutMs: 600_000, label: 'zstd' });
      if (res.status === 0 && existsSync(outZst)) return;
    } catch { /* 回退到 Node 内置 zstd */ }
  }
  if (typeof zlib.createZstdCompress !== 'function') {
    throw fail(EXIT.ENV, 'no-zstd', '当前环境既没有 zstd 命令也不支持 Node 内置 zstd 压缩');
  }
  const level = zlib.constants?.ZSTD_c_compressionLevel;
  const opts = level !== undefined ? { params: { [level]: 19 } } : {};
  await pipeline(createReadStream(rawTar), zlib.createZstdCompress(opts), createWriteStream(outZst));
}

async function compressGz(rawTar, outGz) {
  await pipeline(createReadStream(rawTar), zlib.createGzip({ level: 6 }), createWriteStream(outGz));
}

export function createZipArchive(stageDir, outZip, run = runQuick, hostPlatform = process.platform, env = process.env) {
  const tarEnv = { ...env, COPYFILE_DISABLE: '1' };
  let lastErr;
  try {
    const tarZip = run(tarBin(hostPlatform, env), ['-a', '-cf', outZip, '-C', stageDir, 'bin', 'share', INSTALL_MARK], { env: tarEnv, timeoutMs: 300_000, label: 'tar -a zip' });
    if (tarZip.status === 0 && hasZipMagic(outZip)) return;
    lastErr = (tarZip.stderr || tarZip.stdout || '').trim();
  } catch (e) {
    lastErr = e?.message || String(e);
  }
  rmSync(outZip, { force: true });

  if (hostPlatform === 'win32') {
    const psEnv = {
      ...env,
      PS_ZIP_BIN_PATH: join(stageDir, 'bin'),
      PS_ZIP_SHARE_PATH: join(stageDir, 'share'),
      PS_ZIP_MARK_PATH: join(stageDir, INSTALL_MARK),
      PS_ZIP_OUT_PATH: outZip,
    };
    const ps = run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', PS_COMPRESS_ARCHIVE_ENCODED], { env: psEnv, timeoutMs: 300_000, label: 'Compress-Archive' });
    if (ps.status === 0 && hasZipMagic(outZip)) return;
    rmSync(outZip, { force: true });
    throw fail(EXIT.FAIL, 'zip-pack', `PowerShell 压缩 zip 失败或魔数不合法：${(ps.stderr || ps.stdout || lastErr).trim()}`);
  }
  try {
    const zipRes = run('zip', ['-rq', outZip, 'bin', 'share', INSTALL_MARK], { cwd: stageDir, env, timeoutMs: 300_000, label: 'zip' });
    if (zipRes.status === 0 && hasZipMagic(outZip)) return;
    lastErr = (zipRes.stderr || zipRes.stdout || lastErr).trim();
  } catch (e) {
    lastErr = e?.message || String(e);
  }
  rmSync(outZip, { force: true });
  throw fail(EXIT.FAIL, 'zip-pack', `创建 zip 归档失败或魔数不合法：${lastErr}`);
}

function postProcessBinaries(relPlat, exePath, libPath, { skipStrip = false, run = runQuick, hostPlatform = process.platform } = {}) {
  if (skipStrip) return;
  if (relPlat === 'linux-x64' && hostPlatform === 'linux') {
    const sBin = run('strip', ['--strip-debug', '--discard-all', exePath], { timeoutMs: 120_000, label: 'strip bin' });
    if (sBin.status !== 0) throw fail(EXIT.FAIL, 'strip-failed', `Linux strip 可执行文件失败：${(sBin.stderr || '').trim()}`);
    const sLib = run('strip', ['--strip-unneeded', libPath], { timeoutMs: 120_000, label: 'strip lib' });
    if (sLib.status !== 0) throw fail(EXIT.FAIL, 'strip-failed', `Linux strip 动态库失败：${(sLib.stderr || '').trim()}`);
    return;
  }
  if (relPlat === 'darwin-arm64' && hostPlatform === 'darwin') {
    // macOS --profile dist 经 link-jit.sh 已完成 strip -x 与 jit.entitlements 签名；禁止裸 strip 破坏签名
    const verifyExe = run('codesign', ['--verify', '--strict', exePath], { timeoutMs: 30_000, label: 'codesign verify exe' });
    if (verifyExe.status !== 0) throw fail(EXIT.FAIL, 'codesign-invalid', `macOS 可执行文件签名校验失败：${(verifyExe.stderr || '').trim()}`);
    const ent = run('codesign', ['-d', '--entitlements', ':-', exePath], { timeoutMs: 30_000, label: 'codesign entitlements' });
    if (ent.status !== 0 || !`${ent.stdout}${ent.stderr}`.includes('allow-jit')) {
      throw fail(EXIT.FAIL, 'codesign-entitlements', 'macOS 可执行文件缺少 allow-jit 权限（确认由 --profile dist 构建）');
    }
    const stripLib = run('strip', ['-x', libPath], { timeoutMs: 60_000, label: 'strip dylib' });
    if (stripLib.status !== 0) throw fail(EXIT.FAIL, 'strip-failed', `macOS strip 动态库失败：${(stripLib.stderr || '').trim()}`);
    const signLib = run('codesign', ['-s', '-', '--force', libPath], { timeoutMs: 30_000, label: 'codesign dylib' });
    if (signLib.status !== 0) throw fail(EXIT.FAIL, 'codesign-failed', `macOS 动态库复签失败：${(signLib.stderr || '').trim()}`);
    const verifyLib = run('codesign', ['--verify', '--strict', libPath], { timeoutMs: 30_000, label: 'codesign verify dylib' });
    if (verifyLib.status !== 0) throw fail(EXIT.FAIL, 'codesign-invalid', `macOS 动态库签名校验失败：${(verifyLib.stderr || '').trim()}`);
  }
}

/** 逐级用 lstat 检查关键路径非符号链接（不存在时跳过），防止裁剪/删除操作跟随符号链接越界删除宿主机文件。 */
export async function assertNoSymlinkPaths(baseDir, relPaths) {
  for (const rel of relPaths) {
    const full = join(baseDir, rel);
    let st;
    try {
      st = await lstat(full);
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isSymbolicLink()) {
      const display = rel.replaceAll('\\', '/');
      throw fail(EXIT.CONTRACT, 'stage-symlink', `暂存目录包含禁止的符号链接：${display}`, '清理符号链接或将其裁剪出发布目录后再打包');
    }
  }
}

/** 递归裁剪所有 node_modules/.bin（bun install 在 POSIX 会在此生成 CLI 符号链接，运行时打包不读取且安装器严禁归档含符号链接）。 */
export async function pruneNodeModulesBins(rootDir, relBase = '') {
  const rootStat = await lstat(rootDir);
  if (rootStat.isSymbolicLink()) {
    const display = (relBase || basename(rootDir)).replaceAll('\\', '/');
    throw fail(EXIT.CONTRACT, 'stage-symlink', `暂存目录包含禁止的符号链接：${display}`, '清理符号链接或将其裁剪出发布目录后再打包');
  }
  const walk = async (dir, parentName) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        // 绝不跟随目录或 .bin 符号链接递归/删除外部目标；统一交给后续 assertNoSymlinks 阻断。
        continue;
      }
      if (parentName === 'node_modules' && entry.name === '.bin') {
        await rm(full, { recursive: true, force: true });
        continue;
      }
      if (st.isDirectory()) {
        await walk(full, entry.name);
      }
    }
  };
  await walk(rootDir, basename(rootDir));
}

/** 打包前用 lstat 递归校验暂存目录不含任何符号链接，避免产出的归档在安装端被 Fail-Closed 拒收。 */
export async function assertNoSymlinks(rootDir) {
  const walk = async (dir, relBase) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw fail(EXIT.CONTRACT, 'stage-symlink', `暂存目录包含禁止的符号链接：${rel}`, '清理符号链接或将其裁剪出发布目录后再打包');
      }
      if (st.isDirectory()) {
        await walk(full, rel);
      }
    }
  };
  await walk(rootDir, '');
}

export async function packNativeRelease({
  root = REPO_ROOT,
  outDir,
  platform = releasePlatformKey(),
  profile = 'dist',
  dest = null,
  targetDir = null,
  fromDir = null,
  skipStrip = false,
  run = runQuick,
  env = process.env,
  hostPlatform = process.platform,
} = {}) {
  if (isR3dDistributionSuspended()) {
    throw rightsHoldError('已暂停 beiming-r3d 公开归档打包与分发，禁止执行公开打包');
  }
  if (!outDir) throw fail(EXIT.USAGE, 'missing-out-dir', '缺少 --out-dir');
  const relPlat = normalizeReleasePlatform(platform);
  if (!REQUIRED_PLATFORMS.includes(relPlat)) {
    throw fail(EXIT.USAGE, 'bad-platform', `不支持的平台：${relPlat}`, `可选值：${REQUIRED_PLATFORMS.join(' / ')}`);
  }
  const osName = osOfReleasePlatform(relPlat);
  const archName = archOfReleasePlatform(relPlat);
  const platDir = platformKey(osName, archName);
  const absOutDir = resolve(outDir);
  await mkdir(absOutDir, { recursive: true });

  let sourceStageDir = fromDir ? resolve(fromDir) : null;
  let sourceTree;
  let binaryName = DEFAULT_BINARY_NAME;
  let sourceDir;

  if (!sourceStageDir) {
    const built = await buildRuntime({ root, dest, targetDir, profile, run, platform: osName, arch: archName });
    sourceStageDir = built.dest;
    sourceTree = built.sourceTree;
    sourceDir = built.sourceDir;
  } else {
    const markPath = join(sourceStageDir, INSTALL_MARK);
    if (!existsSync(markPath)) {
      throw fail(EXIT.CONTRACT, 'missing-mark', `--from-dir 缺少 ${INSTALL_MARK}：${sourceStageDir}`);
    }
    const existingMark = JSON.parse(await readFile(markPath, 'utf8'));
    sourceTree = existingMark.sourceTree;
    binaryName = existingMark.binaryName || DEFAULT_BINARY_NAME;
    sourceDir = existingMark.sourceDir || DEFAULT_SOURCE_DIR;
  }

  const runId = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const stageDir = join(absOutDir, `.stage-${relPlat}-${runId}`);
  const rawTar = join(absOutDir, `.raw-${relPlat}-${runId}.tar`);
  const tempFiles = [];
  const committed = [];
  let committedAll = false;
  await rm(stageDir, { recursive: true, force: true });
  await rm(rawTar, { force: true });

  try {
    await mkdir(stageDir, { recursive: true });
    await cp(join(sourceStageDir, 'bin'), join(stageDir, 'bin'), { recursive: true, verbatimSymlinks: true });
    await cp(join(sourceStageDir, 'share'), join(stageDir, 'share'), { recursive: true, verbatimSymlinks: true });

    const binName = binaryFileName(binaryName, osName);
    const libName = bundleLibName(osName);
    const exePath = join(stageDir, 'bin', binName);
    const libPath = join(stageDir, 'bin', libName);
    const shareDir = join(stageDir, 'share', 'beiming_r3d');
    const sdkDir = join(shareDir, 'sdk');
    const themePath = join(shareDir, THEME_ASSET);
    const versionPath = join(shareDir, 'VERSION');

    // 在 stageDir 内执行 existsSync / rm / prune / postProcess 之前，对 bin 与 share 关键路径逐级 lstat 守卫，
    // 严禁跟随符号链接越界删除或修改宿主机文件。
    await assertNoSymlinkPaths(stageDir, [
      'bin',
      join('bin', binName),
      join('bin', libName),
      'share',
      join('share', 'beiming_r3d'),
      join('share', 'beiming_r3d', 'sdk'),
    ]);

    for (const reqPath of [exePath, libPath, sdkDir, themePath, versionPath]) {
      if (!existsSync(reqPath)) throw fail(EXIT.CONTRACT, 'incomplete-stage', `暂存目录缺少必需产物：${reqPath}`);
    }

    // 裁剪非运行时 SDK 体积（sdk/r3d/node_modules 等仅测试/开发期使用，不影响 TSX 运行时打包与渲染）
    for (const relSub of PRUNE_SDK_SUBDIRS) {
      const parentParts = relSub.split(/[\\/]/).slice(0, -1);
      const ancestorRels = parentParts.map((_, i) => join('share', 'beiming_r3d', 'sdk', ...parentParts.slice(0, i + 1)));
      await assertNoSymlinkPaths(stageDir, ancestorRels);
      await rm(join(sdkDir, relSub), { recursive: true, force: true });
    }
    await pruneNodeModulesBins(sdkDir, 'share/beiming_r3d/sdk');
    if (osName === 'win32') {
      const binDir = join(stageDir, 'bin');
      for (const name of await readdir(binDir)) {
        if (!name.toLowerCase().endsWith('.pdb')) continue;
        const pdbPath = join(binDir, name);
        const st = await lstat(pdbPath);
        if (st.isSymbolicLink()) {
          throw fail(EXIT.CONTRACT, 'stage-symlink', `暂存目录包含禁止的符号链接：bin/${name}`, '清理符号链接或将其裁剪出发布目录后再打包');
        }
        await rm(pdbPath, { force: true });
      }
    }

    // 在执行 strip/codesign 与哈希计算前先校验整树无任何符号链接，防止对符号链接指向的外部文件执行二进制改写。
    await assertNoSymlinks(stageDir);

    postProcessBinaries(relPlat, exePath, libPath, { skipStrip, run, hostPlatform });
    // 编译那步打不开也会拿登记的版本号接着走；发出去的这份在本平台上必须真能打开（缺动态库、签名坏了在这里拦下）
    if (!skipStrip && osName === hostPlatform) {
      const opened = run(exePath, ['--version'], { env: runtimeExecEnv(env), timeoutMs: 60_000, label: '渲染程序 --version' });
      if (opened.status !== 0) throw fail(EXIT.FAIL, 'start-failed', `打好的渲染程序打不开（${relPlat}，退出 ${opened.status ?? opened.signal}）：${(opened.stderr || opened.stdout || '').trim()}`);
    }

    const { text: version } = await readRegularTextFile(versionPath);
    if (!version) throw fail(EXIT.CONTRACT, 'empty-version', `VERSION 为空：${versionPath}`);
    const binarySha256 = await sha256RegularFile(exePath);
    const bundleSha256 = await sha256RegularFile(libPath);
    const sdkSha256 = hashSdkTree(sdkDir);
    const themeSha256 = await sha256RegularFile(themePath);

    const mark = {
      schemaVersion: 2,
      installMode: 'release',
      sourceDir,
      sourceTree,
      version,
      platform: platDir,
      binaryName,
      bundleLibName: libName,
      binarySha256,
      bundleSha256,
      sdkSha256,
      themeSha256,
      builtAt: new Date().toISOString(),
    };
    await writeFile(join(stageDir, INSTALL_MARK), `${JSON.stringify(mark, null, 2)}\n`);
    // 写入安装标记后、打包归档前再次保持整树零符号链接不变量。
    await assertNoSymlinks(stageDir);

    const baseName = `beiming-r3d-${version}-${relPlat}`;
    const tarEnv = { ...env, COPYFILE_DISABLE: '1' };
    const tarRes = run(tarBin(process.platform, env), ['-cf', rawTar, '-C', stageDir, 'bin', 'share', INSTALL_MARK], { env: tarEnv, timeoutMs: 300_000, label: 'tar -cf' });
    if (tarRes.status !== 0) {
      throw fail(EXIT.FAIL, 'tar-pack', `打包 tar 失败：${(tarRes.stderr || tarRes.stdout || '').trim()}`);
    }
    await assertSafeTarFile(rawTar, `${baseName}.tar`);

    const zstFile = `${baseName}.tar.zst`;
    const gzFile = `${baseName}.tar.gz`;
    const zstPath = join(absOutDir, zstFile);
    const gzPath = join(absOutDir, gzFile);
    const tmpZstPath = join(absOutDir, `.tmp-${runId}-${zstFile}`);
    const tmpGzPath = join(absOutDir, `.tmp-${runId}-${gzFile}`);
    tempFiles.push(tmpZstPath, tmpGzPath);
    await rm(tmpZstPath, { force: true });
    await rm(tmpGzPath, { force: true });

    await compressZst(rawTar, tmpZstPath, run, env);
    if (supportsNodeZstd()) {
      await assertSafeTarZstFile(tmpZstPath, zstFile);
    }
    await compressGz(rawTar, tmpGzPath);
    await assertSafeTarGzFile(tmpGzPath, gzFile);

    const archives = {
      zst: { file: zstFile, sha256: await sha256File(tmpZstPath), size: (await stat(tmpZstPath)).size },
      gz: { file: gzFile, sha256: await sha256File(tmpGzPath), size: (await stat(tmpGzPath)).size },
    };
    const pendingMoves = [
      [tmpZstPath, zstPath],
      [tmpGzPath, gzPath],
    ];
    if (relPlat === 'win32-x64') {
      const zipFile = `${baseName}.zip`;
      const zipPath = join(absOutDir, zipFile);
      const tmpZipPath = join(absOutDir, `.tmp-${runId}-${zipFile}`);
      tempFiles.push(tmpZipPath);
      await rm(tmpZipPath, { force: true });
      createZipArchive(stageDir, tmpZipPath, run, process.platform, env);
      await assertSafeZipFile(tmpZipPath, zipFile);
      archives.zip = { file: zipFile, sha256: await sha256File(tmpZipPath), size: (await stat(tmpZipPath)).size };
      pendingMoves.push([tmpZipPath, zipPath]);
    }

    const meta = {
      schemaVersion: 1,
      platform: relPlat,
      platformDir: platDir,
      version,
      sourceTree,
      binaryName: binName,
      bundleLibName: libName,
      binarySha256,
      bundleSha256,
      sdkSha256,
      themeSha256,
      archives,
    };
    const metaPath = join(absOutDir, `${relPlat}.meta.json`);
    const tmpMetaPath = join(absOutDir, `.tmp-${runId}-${relPlat}.meta.json`);
    tempFiles.push(tmpMetaPath);
    await rm(tmpMetaPath, { force: true });
    await writeFile(tmpMetaPath, `${JSON.stringify(meta, null, 2)}\n`);
    pendingMoves.push([tmpMetaPath, metaPath]);

    // 所有临时归档均通过压缩与安全自检后，再统一原子提交到最终路径；
    // 覆写既有非目录产物前先原子备份至 .bak-*，任一步失败即逆序恢复旧产物并清理本次新建文件。
    for (const [tmpPath, finalPath] of pendingMoves) {
      let bakPath = null;
      let existingStat = null;
      try {
        existingStat = await lstat(finalPath);
      } catch (statErr) {
        if (statErr?.code !== 'ENOENT') throw statErr;
      }
      if (existingStat && !existingStat.isDirectory()) {
        bakPath = join(absOutDir, `.bak-${runId}-${basename(finalPath)}`);
        await rename(finalPath, bakPath);
      }
      const entry = { finalPath, bakPath, placed: false };
      committed.push(entry);
      await rename(tmpPath, finalPath);
      entry.placed = true;
    }
    committedAll = true;
    for (const { bakPath } of committed) {
      if (bakPath) await rm(bakPath, { force: true }).catch(() => {});
    }

    log(`已打包 ${relPlat}（${version}）：zst=${archives.zst.size}B, gz=${archives.gz.size}B`);
    return { metaPath, meta };
  } catch (err) {
    if (!committedAll) {
      for (let i = committed.length - 1; i >= 0; i--) {
        const { finalPath, bakPath, placed } = committed[i];
        if (bakPath) {
          if (placed) await rm(finalPath, { force: true }).catch(() => {});
          await rename(bakPath, finalPath).catch(() => {});
        } else if (placed) {
          await rm(finalPath, { force: true }).catch(() => {});
        }
      }
    }
    throw err;
  } finally {
    for (const tmpPath of tempFiles) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    await rm(rawTar, { force: true }).catch(() => {});
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function discoverMetaFiles(metaDir) {
  const found = new Map();
  const scanDir = async (dir, depth) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.meta.json')) {
        const plat = entry.name.slice(0, -'.meta.json'.length);
        found.set(plat, { metaPath: full, dir });
      } else if (entry.isDirectory() && depth < 2) {
        await scanDir(full, depth + 1);
      }
    }
  };
  await scanDir(resolve(metaDir), 0);
  return found;
}

export async function assembleReleaseManifest({
  root = REPO_ROOT,
  metaDir = null,
  skipR3d = false,
  releaseTag = null,
  repo = null,
  manifestPath = RELEASE_MANIFEST_PATH,
  lockPath = LOCK_PATH,
  assetsDir = null,
  sha256sumsPath = null,
  extraFiles = [],
} = {}) {
  const absManifest = resolve(manifestPath);
  const absLock = resolve(lockPath);
  const lock = JSON.parse(await readFile(absLock, 'utf8'));
  const manifest = JSON.parse(await readFile(absManifest, 'utf8'));
  const sumEntries = [];

  if (isR3dDistributionSuspended()) {
    if (!skipR3d) {
      throw rightsHoldError('已暂停 beiming-r3d 公开归档组装与分发，必须传 --skip-r3d 且禁止汇总任何 beiming-r3d 归档');
    }
    if (!isReleaseManifestRightsHold(manifest)) {
      throw rightsHoldError('当前 engine/native/runtime-release.json 未处于三平台 suspended-rights-hold（全 null sha256 与 releaseBase: null）状态，拒绝发布组装');
    }
    if (assetsDir) {
      const absAssetsDir = resolve(assetsDir);
      await mkdir(absAssetsDir, { recursive: true });
      for (const name of await readdir(absAssetsDir)) {
        if (R3D_ASSET_NAME_RE.test(name)) {
          throw rightsHoldError(`发布资产目录包含禁止分发的未清权归档：${name}`);
        }
      }
    }
  } else if (assetsDir) {
    await mkdir(resolve(assetsDir), { recursive: true });
  }

  if (!skipR3d) {
    if (!metaDir) throw fail(EXIT.USAGE, 'missing-meta-dir', '未传 --skip-r3d 时必须提供 --meta-dir');
    if (!releaseTag || !repo) throw fail(EXIT.USAGE, 'missing-release-meta', '更新发版清单必须提供 --release-tag 与 --repo');
    const found = await discoverMetaFiles(metaDir);
    const missing = REQUIRED_PLATFORMS.filter(p => !found.has(p));
    if (missing.length > 0) {
      throw fail(EXIT.CONTRACT, 'missing-platform-meta', `缺少平台构建元数据：${missing.join(', ')}`);
    }

    let commonVersion = null;
    const metas = {};
    for (const plat of REQUIRED_PLATFORMS) {
      const { metaPath, dir } = found.get(plat);
      const meta = JSON.parse(await readFile(metaPath, 'utf8'));
      if (meta.sourceTree !== lock.sourceTree) {
        throw fail(EXIT.CONTRACT, 'source-tree-mismatch', `平台 ${plat} 的 sourceTree（${meta.sourceTree}）与 runtime.lock.json（${lock.sourceTree}）不一致`);
      }
      if (!commonVersion) commonVersion = meta.version;
      else if (meta.version !== commonVersion) {
        throw fail(EXIT.CONTRACT, 'version-mismatch', `平台 ${plat} 的版本（${meta.version}）与其他平台（${commonVersion}）不一致`);
      }
      metas[plat] = { meta, dir };
    }

    manifest.schemaVersion = 1;
    manifest.binaryName = lock.binaryName || DEFAULT_BINARY_NAME;
    manifest.version = commonVersion;
    manifest.sourceTree = lock.sourceTree;
    manifest.releaseTag = releaseTag;
    manifest.releaseBase = `https://github.com/${repo}/releases/download/${releaseTag}`;
    manifest.platforms = manifest.platforms || {};

    for (const plat of REQUIRED_PLATFORMS) {
      const { meta, dir } = metas[plat];
      const nextArchives = {};
      for (const [fmt, info] of Object.entries(meta.archives || {})) {
        const srcArchive = join(dir, info.file);
        if (!existsSync(srcArchive)) throw fail(EXIT.CONTRACT, 'missing-archive', `缺少平台归档文件：${srcArchive}`);
        const actualSha = await sha256File(srcArchive);
        if (actualSha !== info.sha256) {
          throw fail(EXIT.CONTRACT, 'archive-hash', `归档 ${info.file} 校验和不符（实际 ${actualSha}，元数据 ${info.sha256}）`);
        }
        nextArchives[fmt] = { file: info.file, sha256: actualSha };
        if (assetsDir) {
          await copyFile(srcArchive, join(resolve(assetsDir), info.file));
        }
        sumEntries.push({ file: info.file, sha256: actualSha });
      }
      manifest.platforms[plat] = {
        platformDir: meta.platformDir,
        binaryName: meta.binaryName,
        bundleLibName: meta.bundleLibName,
        status: 'ready',
        binarySha256: meta.binarySha256,
        bundleSha256: meta.bundleSha256,
        sdkSha256: meta.sdkSha256,
        themeSha256: meta.themeSha256,
        archives: nextArchives,
      };
    }

    if (!isReleaseManifestReady(manifest, lock.sourceTree)) {
      throw fail(EXIT.CONTRACT, 'manifest-incomplete', '汇总后的 runtime-release.json 未通过完整性校验');
    }
    const tmp = `${absManifest}.${process.pid}.part`;
    await writeFile(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(tmp, absManifest);
  } else if (!isR3dDistributionSuspended() && !isReleaseManifestReady(manifest, lock.sourceTree)) {
    throw fail(EXIT.CONTRACT, 'manifest-not-ready', '传入 --skip-r3d 但当前 engine/native/runtime-release.json 尚未包含匹配三平台的有效校验和');
  }

  for (const spec of extraFiles) {
    const idx = spec.lastIndexOf(':');
    // 兼容 Windows 盘符路径（C:\...）：仅当冒号在盘符之后且右侧不含路径分隔符时视为重命名
    const hasRename = idx > 1 && !spec.slice(idx + 1).includes('/') && !spec.slice(idx + 1).includes('\\');
    const srcPath = resolve(hasRename ? spec.slice(0, idx) : spec);
    const assetName = hasRename ? spec.slice(idx + 1) : basename(srcPath);
    if (isR3dDistributionSuspended() && (R3D_ASSET_NAME_RE.test(assetName) || R3D_ASSET_NAME_RE.test(basename(srcPath)))) {
      throw rightsHoldError(`禁止在发布资产或 SHA256SUMS 中写入未清权归档：${assetName}`);
    }
    if (!existsSync(srcPath)) throw fail(EXIT.CONTRACT, 'missing-extra', `附加发布文件不存在：${srcPath}`);
    const sha256 = await sha256File(srcPath);
    if (assetsDir) {
      await copyFile(srcPath, join(resolve(assetsDir), assetName));
    }
    sumEntries.push({ file: assetName, sha256 });
  }

  sumEntries.sort((a, b) => a.file.localeCompare(b.file));
  if (sha256sumsPath) {
    const absSums = resolve(sha256sumsPath);
    await mkdir(dirname(absSums), { recursive: true });
    const text = sumEntries.map(e => `${e.sha256}  ${e.file}\n`).join('');
    await writeFile(absSums, text);
  }

  return {
    manifestPath: absManifest,
    releaseTag: manifest.releaseTag,
    releaseBase: manifest.releaseBase,
    skippedR3d: Boolean(skipR3d),
    r3dRightsHold: isR3dDistributionSuspended(),
    assets: sumEntries,
  };
}

export const command = defineCommand({
  name: 'ci:package-native-release',
  summary: '北冥原生运行时 CI 打包、清单汇总与 SHA256SUMS 生成工具',
  usage: ['node tools/ci/package-native-release.mjs <check-needed|pack|assemble> [选项]'],
  positionals: [
    { name: 'action', label: '<check-needed|pack|assemble>', required: true, describe: '子命令：check-needed / pack / assemble' },
  ],
  options: {
    'rebuild-r3d': { type: 'string', arg: '<true|false>', describe: 'check-needed：是否强制重编（true/false）' },
    'github-output': { type: 'string', arg: '<文件>', describe: 'check-needed：追加输出到指定 GITHUB_OUTPUT 文件' },
    'out-dir': { type: 'string', arg: '<目录>', describe: 'pack：归档与元数据输出目录' },
    platform: { type: 'string', arg: '<平台>', describe: 'pack：目标平台（darwin-arm64 / linux-x64 / win32-x64）' },
    profile: { type: 'string', arg: '<dist|release>', default: 'dist', describe: 'pack：Cargo profile（默认 dist）' },
    dest: { type: 'string', arg: '<目录>', describe: 'pack：构建暂存目录（位于仓外）' },
    'target-dir': { type: 'string', arg: '<目录>', describe: 'pack：Cargo target 目录（位于仓外）' },
    'from-dir': { type: 'string', arg: '<目录>', describe: 'pack：跳过编译，直接打包已有暂存目录' },
    'skip-strip': { type: 'boolean', describe: 'pack：跳过 strip 与签名核验（测试用）' },
    'meta-dir': { type: 'string', arg: '<目录>', describe: 'assemble：三平台构建产物目录' },
    'skip-r3d': { type: 'boolean', describe: 'assemble：保留现有发版清单，仅汇总附加文件' },
    'release-tag': { type: 'string', arg: '<标签>', describe: 'assemble：GitHub Release 标签（如 v2.1.0）' },
    repo: { type: 'string', arg: '<owner/repo>', describe: 'assemble：GitHub 仓库（owner/repo）' },
    manifest: { type: 'string', arg: '<文件>', describe: '发版清单路径（默认 engine/native/runtime-release.json）' },
    lock: { type: 'string', arg: '<文件>', describe: '源码树锁路径（默认 engine/native/runtime.lock.json）' },
    'assets-dir': { type: 'string', arg: '<目录>', describe: 'assemble：归集上传资产的目标目录' },
    sha256sums: { type: 'string', arg: '<文件>', describe: 'assemble：输出 SHA256SUMS 文件路径' },
    'extra-file': { type: 'list', arg: '<路径[:资产名]>', describe: 'assemble：附加资产（可重复传参）' },
    root: { type: 'string', arg: '<目录>', describe: '仓库根目录' },
  },
  exitCodes: { 0: '成功', 2: '用法错误', 3: '环境缺失', 4: '清单或校验和不通过' },
  async run(ctx) {
    bind(ctx);
    const sub = ctx.args.action;
    const a = ctx.opts;
    const root = a.root ? resolve(a.root) : REPO_ROOT;
    if (sub === 'check-needed') {
      const rawRebuild = a['rebuild-r3d'];
      const rebuild = typeof rawRebuild === 'string'
        ? /^(?:true|1|yes|on)$/i.test(rawRebuild.trim())
        : Boolean(rawRebuild);
      const res = await checkBuildNeeded({
        root,
        manifestPath: a.manifest || null,
        rebuild,
      });
      if (a['github-output']) {
        await appendFile(a['github-output'], `source_tree=${res.sourceTree}\nneed_r3d_build=${res.needBuild}\n`);
      }
      if (!ctx.json) process.stdout.write(`source_tree=${res.sourceTree}\nneed_r3d_build=${res.needBuild}\n`);
      return { data: res };
    }
    if (sub === 'pack') {
      const res = await packNativeRelease({
        root,
        outDir: a['out-dir'],
        platform: a.platform || releasePlatformKey(),
        profile: a.profile || 'dist',
        dest: a.dest || null,
        targetDir: a['target-dir'] || null,
        fromDir: a['from-dir'] || null,
        skipStrip: Boolean(a['skip-strip']),
      });
      return { data: res };
    }
    if (sub === 'assemble') {
      const extraFiles = Array.isArray(a['extra-file']) ? a['extra-file'] : [];
      const res = await assembleReleaseManifest({
        root,
        metaDir: a['meta-dir'] || null,
        skipR3d: Boolean(a['skip-r3d']),
        releaseTag: a['release-tag'] || null,
        repo: a.repo || null,
        manifestPath: a.manifest || RELEASE_MANIFEST_PATH,
        lockPath: a.lock || LOCK_PATH,
        assetsDir: a['assets-dir'] || null,
        sha256sumsPath: a.sha256sums || null,
        extraFiles,
      });
      return { data: res };
    }
    throw fail(EXIT.USAGE, 'bad-subcommand', `未知子命令：${sub || '(空)'}`, '可选子命令：check-needed / pack / assemble');
  },
});

if (isMain(import.meta.url)) await exitWith(runCli(command));
