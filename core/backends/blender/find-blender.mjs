// 北冥引擎 · Blender 可执行文件发现逻辑（纯文件系统与 PATH 查寻，严禁直读 process.env）。
// 环境变量由调用方显式传入；beiming/sources/blender/host.mjs 与 beiming/kernel/find-blender.mjs 均复用此单源实现。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

export const MAC_BLENDER_APP = '/Applications/Blender.app/Contents/MacOS/Blender';

function stripQuotes(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  while (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function isExistingFile(filePath) {
  if (!filePath) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolvePathEnv(env, isWin) {
  if (typeof env.PATH === 'string' && env.PATH.trim()) return env.PATH;
  if (!isWin) return '';
  if (typeof env.Path === 'string' && env.Path.trim()) return env.Path;
  for (const [key, val] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof val === 'string' && val.trim()) return val;
  }
  return '';
}

/**
 * 找 Blender 可执行文件：
 * - 环境变量 BEIMING_BLENDER 非空时只认它（去首尾引号并校验为普通文件，找不到或指向目录返回 null）；
 * - 否则按平台依次检查 macOS 应用目录（darwin）与 PATH 中的 blender（win32 依次查 blender.exe、blender）；
 * - 支持通过 options（或第二参数字符串）注入 platform / macApp / isFile / joinPath，便于跨平台单测；找不到返回 null。
 */
export function findBlender(env = {}, options = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const opts = typeof options === 'object' && options !== null ? options : {};
  const isFile = typeof opts.isFile === 'function' ? opts.isFile : isExistingFile;
  const joinPath = typeof opts.joinPath === 'function' ? opts.joinPath : join;

  const explicit = stripQuotes(safeEnv.BEIMING_BLENDER);
  if (explicit) return isFile(explicit) ? explicit : null;

  const platform = typeof options === 'string'
    ? options
    : (opts.platform ?? process.platform);
  const macApp = typeof opts.macApp === 'string'
    ? opts.macApp
    : MAC_BLENDER_APP;

  const isWin = platform === 'win32';
  const names = isWin ? ['blender.exe', 'blender'] : ['blender'];
  const pathVal = resolvePathEnv(safeEnv, isWin);
  const dirs = pathVal.split(isWin ? ';' : ':').map(stripQuotes).filter(Boolean);
  const onPath = dirs.flatMap((dir) => names.map((name) => joinPath(dir, name)));
  const candidates = platform === 'darwin' ? [macApp, ...onPath] : onPath;
  return candidates.find((p) => isFile(p)) ?? null;
}
