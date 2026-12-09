// 北冥引擎 · ext.blender 外部子进程薄 ipc-jsonl 适配器（严格子进程隔离，零进程内 GPL bpy 耦合）。
// 严禁直读 process.env；缺可执行文件一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';

export const BLENDER_ENV_KEYS = Object.freeze(['BEIMING_BLENDER', 'BLENDER_BIN']);

export function resolveBlenderBinary(env = {}) {
  if (!plainRecord(env)) return null;
  for (const key of BLENDER_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function createBlenderBackend({
  env = {},
  binaryPath = null,
  args = ['--background', '--python-exit-code', '1'],
  timeoutMs,
  spawnFn,
} = {}) {
  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim()) ? binaryPath.trim() : resolveBlenderBinary(env);
  return createIpcJsonlBackend({
    id: 'ext.blender',
    command: resolvedBin,
    args,
    env,
    timeoutMs,
    spawnFn,
    preflightCheck: () => {
      if (!resolvedBin || ((resolvedBin.includes('/') || resolvedBin.includes('\\')) && !fs.existsSync(resolvedBin))) {
        throw new CoreError({
          code: 'ENV_BACKEND_UNAVAILABLE',
          path: '/backend',
          received: resolvedBin,
          expected: '配置 BEIMING_BLENDER / BLENDER_BIN（可选外部 Blender 5.2.3 LTS 子进程）',
          message: '外部后端 ext.blender 不可用：未配置有效可执行文件路径',
        });
      }
      return { binaryPath: resolvedBin };
    },
  });
}
