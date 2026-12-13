// 北冥引擎 · 环境体检、POSIX 凭据目录权限校验（mode & 0o077 !== 0）、D21 锁检与标准 .mcp.json 生成器。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/cli/src/diagnostics.ts
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../foundation/index.mjs';
import { plainRecord } from '../kernel/errors.mjs';

function resolveHomeDir(opts = {}) {
  if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) return path.resolve(opts.dataDir);
  if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) return path.resolve(opts.homeDir);
  if (typeof opts.env?.BEIMING_HOME === 'string' && opts.env.BEIMING_HOME.trim()) return path.resolve(opts.env.BEIMING_HOME);
  return path.join(os.homedir(), '.beiming');
}

function safeLoadConfig(env) {
  try {
    if (!env) return { ok: true, config: loadConfig() };
    const filtered = {};
    for (const [k, v] of Object.entries(env)) {
      if (k === 'BEIMING_HOME') continue;
      filtered[k] = v;
    }
    return { ok: true, config: loadConfig(filtered) };
  } catch (error) {
    return { ok: false, error };
  }
}

export async function checkPosixPermissions(targetPath, { expectedMode = 0o700, label = 'home' } = {}) {
  if (process.platform === 'win32') {
    return { id: `perm.${label}`, ok: true, status: 'windows-skip', mode: null };
  }
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      return {
        id: `perm.${label}`,
        ok: false,
        code: 'INSECURE_PERMISSIONS',
        status: 'symlink',
        message: `${label} 是符号链接，凭据路径禁止 symlink（存在悬空/外链绕过风险）`,
      };
    }
    const modeBits = stat.mode & 0o777;
    const modeOctal = modeBits.toString(8).padStart(4, '0');
    const insecure = (stat.mode & 0o077) !== 0;
    if (insecure) {
      return {
        id: `perm.${label}`,
        ok: false,
        code: 'INSECURE_PERMISSIONS',
        status: 'insecure',
        mode: modeOctal,
        expectedMode: expectedMode.toString(8).padStart(4, '0'),
        message: `${label} 权限过于宽松（当前 ${modeOctal}，group/other 位非零），存在凭据泄漏风险`,
        fix: `chmod ${expectedMode.toString(8)} <beiming-${label}-path>`,
      };
    }
    return { id: `perm.${label}`, ok: true, status: 'ok', mode: modeOctal };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { id: `perm.${label}`, ok: true, status: 'not-created', mode: null };
    }
    return { id: `perm.${label}`, ok: false, code: 'IO_ERROR', status: 'error', message: error?.message ?? String(error) };
  }
}

export async function checkRuntimeLock(repoRoot, { expectedSourceTree = null, lockPath = null, lockFile = 'runtime.lock.json' } = {}) {
  const requireLock = typeof expectedSourceTree === 'string' && expectedSourceTree.length > 0;
  const lockRel = typeof lockPath === 'string' && lockPath.trim() ? lockPath.trim() : lockFile;
  if (!repoRoot && !path.isAbsolute(lockRel)) {
    if (requireLock) {
      return { id: 'd21.runtime-lock', ok: false, code: 'ENV_BACKEND_UNAVAILABLE', exitCode: 3, message: 'D21 运行时锁缺失：未提供 repoRoot 且 lockPath 非绝对路径' };
    }
    return { id: 'd21.runtime-lock', ok: true, status: 'skipped' };
  }
  const lockAbs = path.isAbsolute(lockRel) ? lockRel : path.join(repoRoot, lockRel);
  let raw;
  try {
    raw = await fs.readFile(lockAbs, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (requireLock) {
        return { id: 'd21.runtime-lock', ok: false, code: 'ENV_BACKEND_UNAVAILABLE', exitCode: 3, lockFile: lockRel, message: `D21 运行时锁缺失：${lockRel} 不存在` };
      }
      return { id: 'd21.runtime-lock', ok: true, status: 'optional-absent', lockFile: lockRel };
    }
    return { id: 'd21.runtime-lock', ok: false, code: 'ENV_BACKEND_UNAVAILABLE', exitCode: 3, message: error.message };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { id: 'd21.runtime-lock', ok: false, code: 'ENV_BACKEND_UNAVAILABLE', exitCode: 3, message: `runtime.lock.json JSON 解析失败：${error.message}` };
  }
  if (!plainRecord(parsed)) {
    return { id: 'd21.runtime-lock', ok: false, code: 'ENV_BACKEND_UNAVAILABLE', exitCode: 3, message: 'runtime.lock.json 必须是 JSON 对象' };
  }
  const sourceTree = parsed.sourceTree ?? parsed.sourceTreeSha256 ?? parsed.sha256 ?? null;
  if (expectedSourceTree && sourceTree !== expectedSourceTree) {
    return {
      id: 'd21.runtime-lock',
      ok: false,
      code: 'ENV_BACKEND_UNAVAILABLE',
      exitCode: 3,
      message: `D21 运行时锁摘要失配（期望 ${expectedSourceTree}，实际 ${String(sourceTree)}）`,
    };
  }
  return { id: 'd21.runtime-lock', ok: true, status: 'ok', lockFile: lockRel, hasSourceTree: Boolean(sourceTree) };
}

function defaultProbeBinary(bin) {
  try {
    const res = spawnSync(bin, ['-version'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
    if (res.error || res.status !== 0) return { available: false, version: null };
    const firstLine = String(res.stdout ?? '').split(/\r?\n/, 1)[0]?.trim() || 'ok';
    return { available: true, version: firstLine.slice(0, 120) };
  } catch {
    return { available: false, version: null };
  }
}

// 默认就是 beiming mcp connect（package.json 的 bin），连上的是带渲染的八动词入口；给了 cliPath 时用 command 跑那个脚本。
export function generateMcpConfig({ command = 'beiming', cliPath = null, dataDir = null } = {}) {
  const args = cliPath ? [cliPath, 'mcp', 'connect'] : ['mcp', 'connect'];
  if (typeof dataDir === 'string' && dataDir.trim()) args.push('--data-dir', dataDir.trim());
  return {
    mcpServers: {
      beiming: { command, args },
    },
  };
}

export async function runDoctor(opts = {}) {
  const homeDir = resolveHomeDir(opts);
  const tokenPath = path.join(homeDir, 'token');
  const probeBinary = typeof opts.probeBinary === 'function' ? opts.probeBinary : defaultProbeBinary;

  const nodeMajor = Number(String(opts.nodeVersion ?? process.versions.node).split('.')[0]);
  const nodeCheck = {
    id: 'env.node',
    ok: Number.isSafeInteger(nodeMajor) && nodeMajor >= 22,
    status: nodeMajor >= 22 ? 'ok' : 'unsupported',
    version: String(opts.nodeVersion ?? process.versions.node),
    ...(nodeMajor >= 22 ? {} : { code: 'ENV_RUNTIME_UNSUPPORTED', message: '需要 Node.js >= 22' }),
  };

  const cfgRes = safeLoadConfig(opts.env);
  const configCheck = cfgRes.ok
    ? { id: 'env.config', ok: true, status: 'ok' }
    : { id: 'env.config', ok: false, code: 'ENV_INVALID', message: cfgRes.error?.message ?? '环境变量校验失败' };

  const ffmpegBin = cfgRes.ok ? (cfgRes.config.get('FFMPEG') || 'ffmpeg') : 'ffmpeg';
  const ffprobeBin = cfgRes.ok ? (cfgRes.config.get('FFPROBE') || 'ffprobe') : 'ffprobe';
  const ffmpegProbe = probeBinary(ffmpegBin);
  const ffprobeProbe = probeBinary(ffprobeBin);

  const [homePerm, tokenPerm, runtimeLock] = await Promise.all([
    checkPosixPermissions(homeDir, { expectedMode: 0o700, label: 'home' }),
    checkPosixPermissions(tokenPath, { expectedMode: 0o600, label: 'token' }),
    checkRuntimeLock(opts.repoRoot ?? null, { expectedSourceTree: opts.expectedSourceTree ?? null, lockPath: opts.lockPath ?? null }),
  ]);

  const checks = [
    nodeCheck,
    configCheck,
    homePerm,
    tokenPerm,
    { id: 'bin.ffmpeg', ok: ffmpegProbe.available, status: ffmpegProbe.available ? 'ok' : 'missing', version: ffmpegProbe.version },
    { id: 'bin.ffprobe', ok: ffprobeProbe.available, status: ffprobeProbe.available ? 'ok' : 'missing', version: ffprobeProbe.version },
    runtimeLock,
  ];

  const errors = checks.filter((c) => !c.ok && !c.id.startsWith('bin.'));
  const warnings = checks.filter((c) => !c.ok && c.id.startsWith('bin.'));
  const mcpConfig = generateMcpConfig({
    command: opts.mcpCommand ?? 'beiming',
    cliPath: opts.cliPath ?? null,
    dataDir: opts.includeDataDirInConfig ? homeDir : null,
  });

  return {
    format: 'doctor/1.0',
    ok: errors.length === 0,
    checks,
    errors,
    warnings,
    mcpConfig,
  };
}

export function formatDoctorReport(report, { json = false } = {}) {
  if (json) return `${JSON.stringify(report, null, 2)}\n`;
  const lines = [`beiming doctor (${report.ok ? 'OK' : 'FAILED'})`];
  for (const c of report.checks) {
    lines.push(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id}: ${c.status ?? (c.ok ? 'ok' : 'error')}${c.message ? ` — ${c.message}` : ''}`);
  }
  lines.push('Recommended .mcp.json:');
  lines.push(JSON.stringify(report.mcpConfig, null, 2));
  return `${lines.join('\n')}\n`;
}
