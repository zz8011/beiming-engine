#!/usr/bin/env node
// 北冥引擎 · 物理路径追踪运行时解析与锁校验（D 路线 · 北冥光追，决定 D13）
//
// 职责：读取 engine/pathtrace/runtime.lock.json，定位外部光追渲染器可执行文件（BEIMING_PT_BIN 或默认缓存
// ~/.cache/beiming/pathtrace/<version>/bin/threert-render），校验 sha256 与配套 presets/、sdk/ 目录，
// 并提供符合 docs/CLI.md 规范的 status / check 命令行入口。
//
// 导出接口：
//   LOCK_PATH                                       默认锁文件绝对路径
//   detectPlatform(platform?, arch?)                归一化平台键（linux-x64 / macos-arm64 / windows-x64）
//   loadLock(lockPath?)                             读取并校验 runtime.lock.json，违约抛 CliError（contract.*，退出码 4）
//   defaultPathtraceCacheDir(version?, opts?)       默认主缓存根目录（优先 XDG_CACHE_HOME，其次 ~/.cache/beiming/pathtrace/<version>）
//   defaultPathtraceCacheDirs(version?, opts?)      按优先级去重的默认缓存搜索目录（含平台原生缓存回退）
//   resolvePathtrace({ env, cwd, lock, platform }?) 定位并校验可执行文件，缺失或哈希不符抛 CliError（env.*，退出码 3），
//                                                   成功返回 { exe, homeDir, presetsDir, sdkDir, version, platform, binarySha256, verified, oidn }
//   parsePathtraceGpuInfo(stdout)                   解析 `<exe> info` 标准输出（兼容单行与多行 JSON）
//   isSoftwarePathtraceGpu(info)                    判断适配器信息是否属于软件渲染器
//   probePathtraceGpu(exe, { env, timeoutMs }?)     运行 `<exe> info` 读取 GPU 适配器、软件渲染与硬件光追状态
//   probePathtraceRuntime(options?)                 统一运行时探测出口（解析二进制、检查 presets/ 与 sdk/、按需探测 GPU）
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
/* global process */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, EXIT_MEANING, defineCommand, isMain, runCli, sha256, suggest, usageError } from '../../core/foundation/cli.mjs';

export const LOCK_PATH = fileURLToPath(new URL('./runtime.lock.json', import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(LOCK_PATH), '..', '..');

/** 将 Node 的 process.platform + process.arch 映射为 runtime.lock.json 的平台键。 */
export function detectPlatform(platform = process.platform, arch = process.arch) {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  if (platform === 'win32' && arch === 'x64') return 'windows-x64';
  return `${platform}-${arch}`;
}

/** 读取并校验 runtime.lock.json；结构不合法抛 contract.*（退出码 4）。 */
export function loadLock(lockPath = LOCK_PATH) {
  const target = path.resolve(lockPath);
  if (!fs.existsSync(target)) {
    throw new CliError('contract.pathtrace-lock-missing', '缺少光追运行时锁文件 engine/pathtrace/runtime.lock.json', '确认仓库检出完整，不要删除 runtime.lock.json');
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (cause) {
    throw new CliError('contract.pathtrace-lock-json', `runtime.lock.json 不是合法 JSON：${cause.message}`, '恢复 engine/pathtrace/runtime.lock.json 后重试', { cause });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError('contract.pathtrace-lock-shape', 'runtime.lock.json 顶层必须是对象', null);
  }
  if (raw.schemaVersion !== 1) {
    throw new CliError('contract.pathtrace-lock-version', `不支持的 runtime.lock.json schemaVersion：${JSON.stringify(raw.schemaVersion)}`, '期望 schemaVersion 为 1');
  }
  if (typeof raw.version !== 'string' || !raw.version.trim()) {
    throw new CliError('contract.pathtrace-lock-field', 'runtime.lock.json 缺少有效的 version 字段', null);
  }
  if (typeof raw.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(raw.commit)) {
    throw new CliError('contract.pathtrace-lock-commit', `runtime.lock.json 的 commit 必须是 40 位十六进制 SHA：${JSON.stringify(raw.commit)}`, null);
  }
  if (!raw.platforms || typeof raw.platforms !== 'object' || Array.isArray(raw.platforms)) {
    throw new CliError('contract.pathtrace-lock-platforms', 'runtime.lock.json 缺少 platforms 映射表', null);
  }
  for (const [plat, info] of Object.entries(raw.platforms)) {
    if (!info || typeof info !== 'object') {
      throw new CliError('contract.pathtrace-lock-platform', `platforms.${plat} 必须是对象`, null);
    }
    if (typeof info.binary !== 'string' || !info.binary.trim()) {
      throw new CliError('contract.pathtrace-lock-binary', `platforms.${plat}.binary 必须是非空相对路径`, null);
    }
    if (info.binarySha256 !== null && (typeof info.binarySha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(info.binarySha256))) {
      throw new CliError('contract.pathtrace-lock-sha256', `platforms.${plat}.binarySha256 必须是 64 位十六进制字符串或 null`, null);
    }
    if (typeof info.oidn !== 'boolean') {
      throw new CliError('contract.pathtrace-lock-oidn', `platforms.${plat}.oidn 必须是布尔值`, null);
    }
  }
  return raw;
}

const SOFTWARE_ADAPTER_RE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|\bwarp\b/i;

function resolveHomeBase(env = process.env) {
  return (env?.HOME && env.HOME.trim())
    || (env?.USERPROFILE && env.USERPROFILE.trim())
    || os.homedir();
}

/** 返回光追运行时默认主缓存根目录（优先 XDG_CACHE_HOME，其次 ~/.cache/beiming/pathtrace/<version>）。 */
export function defaultPathtraceCacheDir(version, { env = process.env, cwd = process.cwd() } = {}) {
  const ver = version || loadLock().version;
  const xdg = env?.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim();
  const cacheBase = xdg
    ? path.resolve(cwd, xdg)
    : path.join(resolveHomeBase(env), '.cache');
  return path.join(cacheBase, 'beiming', 'pathtrace', ver);
}

/** 返回按优先级去重后的默认缓存搜索目录（首项为 defaultPathtraceCacheDir；未设 XDG_CACHE_HOME 时按平台补充系统缓存目录）。 */
export function defaultPathtraceCacheDirs(version, { env = process.env, cwd = process.cwd(), platform = detectPlatform() } = {}) {
  const ver = version || loadLock().version;
  const primary = defaultPathtraceCacheDir(ver, { env, cwd });
  const dirs = [primary];
  const xdg = env?.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim();
  if (!xdg) {
    const homeBase = resolveHomeBase(env);
    let nativeBase = null;
    if (platform.startsWith('macos')) {
      nativeBase = path.join(homeBase, 'Library', 'Caches');
    } else if (platform.startsWith('windows')) {
      const localApp = env?.LOCALAPPDATA && env.LOCALAPPDATA.trim();
      nativeBase = localApp ? path.resolve(cwd, localApp) : path.join(homeBase, 'AppData', 'Local');
    }
    if (nativeBase) {
      const nativeDir = path.join(nativeBase, 'beiming', 'pathtrace', ver);
      if (!dirs.includes(nativeDir)) dirs.push(nativeDir);
    }
  }
  return dirs;
}

function formatCacheDirForHint(version, env = process.env) {
  if (env?.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim()) {
    return `$XDG_CACHE_HOME/beiming/pathtrace/${version}`;
  }
  return `~/.cache/beiming/pathtrace/${version}`;
}

function resolveBinaryInHome(homeDir, relBinary) {
  const nested = path.join(homeDir, ...relBinary.split('/'));
  if (fs.existsSync(nested)) return nested;
  const flat = path.join(homeDir, path.basename(relBinary));
  if (fs.existsSync(flat)) return flat;
  return nested;
}

/**
 * 解析并核验本地光追运行时。
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, lock?: object, platform?: string, homeDir?: string, presetsDir?: string, sdkDir?: string, allowUnverified?: boolean }} [options]
 * @returns {Promise<{ exe: string, homeDir: string, presetsDir: string, sdkDir: string, version: string, platform: string, binarySha256: string, verified: boolean, oidn: boolean }>}
 */
export async function resolvePathtrace(options = {}) {
  const env = options.env ?? process.env;
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const lk = options.lock ?? loadLock();
  const platform = options.platform ?? detectPlatform();
  const platEntry = lk.platforms?.[platform] ?? null;
  const relBinary = platEntry?.binary ?? (platform.startsWith('windows') ? 'bin/threert-render.exe' : 'bin/threert-render');
  const cacheDirs = defaultPathtraceCacheDirs(lk.version, { env, cwd, platform });
  const cacheHome = cacheDirs[0];

  let exe;
  let homeDir;
  if (env.BEIMING_PT_BIN && env.BEIMING_PT_BIN.trim()) {
    exe = path.resolve(cwd, env.BEIMING_PT_BIN.trim());
    if (options.homeDir && options.homeDir.trim()) {
      homeDir = path.resolve(cwd, options.homeDir.trim());
    } else {
      const parent = path.dirname(exe);
      homeDir = path.basename(parent) === 'bin' ? path.dirname(parent) : parent;
    }
  } else if (options.homeDir && options.homeDir.trim()) {
    homeDir = path.resolve(cwd, options.homeDir.trim());
    exe = resolveBinaryInHome(homeDir, relBinary);
  } else {
    homeDir = cacheHome;
    exe = resolveBinaryInHome(cacheHome, relBinary);
    for (const candidateHome of cacheDirs) {
      const candidateExe = resolveBinaryInHome(candidateHome, relBinary);
      if (fs.existsSync(candidateExe)) {
        homeDir = candidateHome;
        exe = candidateExe;
        break;
      }
    }
  }

  const pickDir = (explicit, sub) => {
    if (explicit && explicit.trim()) return path.resolve(cwd, explicit.trim());
    const localSub = path.join(homeDir, sub);
    if (fs.existsSync(localSub)) return localSub;
    for (const dir of cacheDirs) {
      const cacheSub = path.join(dir, sub);
      if (fs.existsSync(cacheSub)) return cacheSub;
    }
    return localSub;
  };
  const presetsDir = pickDir(options.presetsDir, 'presets');
  const sdkDir = pickDir(options.sdkDir, 'sdk');

  let stat;
  try {
    stat = fs.statSync(exe);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    const cacheDisplay = formatCacheDirForHint(lk.version, env);
    throw new CliError(
      'env.pathtrace-missing',
      `未找到 D 路线光追渲染器可执行文件（版本 ${lk.version}，平台 ${platform}）`,
      `这个渲染程序不随引擎提供。手上有 ${lk.version} 的，放到 ${cacheDisplay}/${relBinary}，或把环境变量 BEIMING_PT_BIN 设成它的完整路径；没有就先用 A、B、C 路线`,
    );
  }

  const binarySha256 = sha256(fs.readFileSync(exe)).toLowerCase();
  const expectedSha = platEntry?.binarySha256 ? platEntry.binarySha256.toLowerCase() : null;
  let verified = false;
  if (expectedSha) {
    if (binarySha256 === expectedSha) {
      verified = true;
    } else if (options.allowUnverified) {
      verified = false;
    } else {
      throw new CliError(
        'env.pathtrace-hash-mismatch',
        `光追运行时 sha256 与锁文件不符（期望 ${expectedSha.slice(0, 12)}…，实际 ${binarySha256.slice(0, 12)}…）`,
        `请安装与 engine/pathtrace/runtime.lock.json 匹配的 ${lk.version} 构建`,
      );
    }
  }

  return {
    exe,
    homeDir,
    presetsDir,
    sdkDir,
    version: lk.version,
    platform,
    binarySha256,
    verified,
    oidn: Boolean(platEntry?.oidn),
  };
}

/** 判断 `threert-render info` 返回的适配器信息是否属于软件渲染器。 */
export function isSoftwarePathtraceGpu(info) {
  if (!info || typeof info !== 'object') return false;
  const deviceType = String(info.device_type ?? info.deviceType ?? '').toLowerCase();
  if (deviceType === 'cpu') return true;
  return SOFTWARE_ADAPTER_RE.test(String(info.adapter ?? ''));
}

/** 解析 `threert-render info` 的 stdout：兼容单行 JSON、多行格式化 JSON 以及带前置日志的 JSON。 */
export function parsePathtraceGpuInfo(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return { raw: '' };
  const tryObj = text => {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const whole = tryObj(trimmed);
  if (whole) return whole;
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const hit = tryObj(lines[i].trim());
    if (hit) return hit;
  }
  const braceIdx = trimmed.lastIndexOf('\n{');
  if (braceIdx >= 0) {
    const tail = tryObj(trimmed.slice(braceIdx + 1));
    if (tail) return tail;
  }
  return { raw: lines[lines.length - 1] || trimmed };
}

/** 调用 `threert-render info` 探测 GPU 适配器；失败返回 `{ ok: false, error }`。 */
export function probePathtraceGpu(exe, { env = process.env, timeoutMs = 15000 } = {}) {
  const res = spawnSync(exe, ['info'], {
    encoding: 'utf8',
    env,
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) return { ok: false, error: res.error.message };
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/)[0] || `退出码 ${res.status}`;
    return { ok: false, error: detail };
  }
  const parsed = parsePathtraceGpuInfo(res.stdout);
  const software = 'raw' in parsed
    ? isSoftwarePathtraceGpu({ adapter: parsed.raw })
    : isSoftwarePathtraceGpu(parsed);
  return { ...parsed, ok: true, software };
}

/** 统一运行时探测入口：定位并校验二进制、检查 presets/ 与 sdk/ 完整性，并按需探测 GPU 适配器。 */
export async function probePathtraceRuntime(options = {}) {
  const env = options.env ?? process.env;
  const lock = options.lock ?? (options.lockPath ? loadLock(options.lockPath) : loadLock());
  const rt = await resolvePathtrace({ ...options, env, lock });
  const presetsReady = fs.existsSync(path.join(rt.presetsDir, 'cinematic.json'))
    && fs.existsSync(path.join(rt.presetsDir, 'preview.json'));
  const sdkReady = fs.existsSync(path.join(rt.sdkDir, 'packages', 'scene'))
    && fs.existsSync(path.join(rt.sdkDir, 'packages', 'gameplay'));
  const gpu = options.probeGpu
    ? probePathtraceGpu(rt.exe, { env, timeoutMs: options.timeoutMs })
    : null;
  return {
    ...rt,
    lock,
    presetsReady,
    sdkReady,
    gpu,
  };
}

function redactForDisplay(targetPath, env) {
  const posix = p => p.split(path.sep).join('/');
  const relRepo = posix(path.relative(REPO_ROOT, targetPath));
  if (!relRepo.startsWith('..') && !path.isAbsolute(relRepo)) return relRepo || '.';
  const home = resolveHomeBase(env);
  if (home && (targetPath === home || targetPath.startsWith(home + path.sep))) {
    return '~/' + posix(targetPath.slice(home.length + 1));
  }
  return posix(path.basename(targetPath));
}

const SUBCOMMANDS = ['status', 'check'];

export const command = defineCommand({
  name: 'pathtrace-runtime',
  summary: '查看并核验 D 路线（北冥光追 · 物理路径追踪）外部渲染运行时与缓存目录',
  usage: [
    'node engine/pathtrace/runtime.mjs [status|check] [选项]',
  ],
  positionals: [
    {
      name: 'action',
      label: '<status|check>',
      describe: 'status 查看当前运行时与配套目录状态；check 严格校验预设与 SDK 目录完整性（默认 status）',
      required: false,
      default: 'status',
    },
  ],
  options: {
    bin: {
      type: 'string',
      arg: '<路径>',
      describe: '指定 threert-render 可执行文件路径（覆盖 BEIMING_PT_BIN）',
    },
    lock: {
      type: 'string',
      arg: '<文件>',
      describe: '指定锁文件路径（默认 engine/pathtrace/runtime.lock.json）',
    },
    home: {
      type: 'string',
      arg: '<目录>',
      describe: '指定光追运行时缓存根目录（默认 ~/.cache/beiming/pathtrace/<版本>）',
    },
    presets: {
      type: 'string',
      arg: '<目录>',
      describe: '覆盖 presets 目录路径',
    },
    sdk: {
      type: 'string',
      arg: '<目录>',
      describe: '覆盖 sdk 目录路径',
    },
    'allow-unverified': {
      type: 'boolean',
      describe: '跳过可执行文件 sha256 强制阻断（仅用于本地调试）',
    },
    'probe-gpu': {
      type: 'boolean',
      describe: '运行 threert-render info 核验当前 GPU 适配器与硬件光追能力',
    },
  },
  examples: [
    'node engine/pathtrace/runtime.mjs status --json',
    'node engine/pathtrace/runtime.mjs check --probe-gpu',
  ],
  exitCodes: {
    0: EXIT_MEANING[0],
    2: EXIT_MEANING[2],
    3: EXIT_MEANING[3],
    4: EXIT_MEANING[4],
  },
  run: async ctx => {
    const action = ctx.args.action || 'status';
    if (!SUBCOMMANDS.includes(action)) {
      const s = suggest(action, SUBCOMMANDS);
      throw usageError(
        'unknown-subcommand',
        `不认识的子命令「${action}」（可选：${SUBCOMMANDS.join(' / ')}）`,
        s ? `是不是想写 ${s}？` : '用法见 --help',
      );
    }
    const env = ctx.opts.bin ? { ...ctx.env, BEIMING_PT_BIN: ctx.opts.bin } : ctx.env;
    const rt = await probePathtraceRuntime({
      env,
      lockPath: ctx.opts.lock || undefined,
      homeDir: ctx.opts.home || undefined,
      presetsDir: ctx.opts.presets || undefined,
      sdkDir: ctx.opts.sdk || undefined,
      allowUnverified: Boolean(ctx.opts['allow-unverified']),
      probeGpu: Boolean(ctx.opts['probe-gpu']),
    });
    const { lock, presetsReady, sdkReady, gpu } = rt;

    if (ctx.opts['probe-gpu'] && !gpu.ok) {
      throw new CliError(
        'env.pathtrace-gpu',
        `threert-render info 执行失败：${gpu.error}`,
        '检查当前机器的 Vulkan / Metal / DX12 驱动，或在无 GPU 环境去掉 --probe-gpu',
      );
    }

    const data = {
      action,
      version: rt.version,
      upstream: lock.upstream,
      commit: lock.commit,
      license: lock.license,
      platform: rt.platform,
      binary: redactForDisplay(rt.exe, env),
      homeDir: redactForDisplay(rt.homeDir, env),
      presetsDir: redactForDisplay(rt.presetsDir, env),
      sdkDir: redactForDisplay(rt.sdkDir, env),
      binarySha256: rt.binarySha256,
      verified: rt.verified,
      oidn: rt.oidn,
      presetsReady,
      sdkReady,
      ...(gpu ? { gpu } : {}),
    };

    if (action === 'check' && (!presetsReady || !sdkReady)) {
      const missing = [
        !presetsReady && 'presets/{cinematic,preview}.json',
        !sdkReady && 'sdk/packages/{scene,gameplay}',
      ].filter(Boolean).join('、');
      const cacheDisplay = formatCacheDirForHint(rt.version, env);
      throw new CliError(
        'env.pathtrace-incomplete',
        `光追运行时缓存缺少配套目录：${missing}`,
        `将 presets/ 与 sdk/ 安装到 ${cacheDisplay}/`,
        { exitCode: EXIT.ENVIRONMENT, data },
      );
    }

    if (!rt.verified) {
      ctx.warn('env.pathtrace-unverified', '当前可执行文件未经锁文件哈希核验（已跳过或平台锁为空）', '正式交付前请使用锁定哈希的构建版本');
    }

    ctx.out(
      `北冥光追运行时就绪：${data.version}（${data.platform}，sha256 ${rt.binarySha256.slice(0, 12)}…，verified=${rt.verified}，oidn=${rt.oidn}）`
      + (gpu?.adapter ? ` · GPU：${gpu.adapter}（hwrt=${Boolean(gpu.hwrt)}）` : ''),
    );
    return { data };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
