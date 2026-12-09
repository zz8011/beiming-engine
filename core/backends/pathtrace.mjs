// 北冥引擎 · 路径追踪族薄 ipc-jsonl 适配器（beiming-pt / beiming-vork / beiming-core-pt）。
// 严禁直读 process.env；缺可执行文件一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';

export const PATHTRACE_BACKEND_ENV_KEYS = Object.freeze({
  'beiming-pt': Object.freeze(['BEIMING_PT_BIN']),
  'beiming-vork': Object.freeze(['BEIMING_VORK_BIN', 'BEIMING_PT_BIN']),
  'beiming-core-pt': Object.freeze(['BEIMING_CORE_RENDER']),
});

export function resolvePathtraceBinary(backendId, env = {}) {
  const keys = PATHTRACE_BACKEND_ENV_KEYS[backendId];
  if (!keys || !plainRecord(env)) return null;
  for (const key of keys) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

export function createPathtraceBackend({
  id = 'beiming-pt',
  env = {},
  binaryPath = null,
  args = [],
  timeoutMs,
  spawnFn,
} = {}) {
  if (!Object.hasOwn(PATHTRACE_BACKEND_ENV_KEYS, id)) {
    throw new CoreError({
      code: 'INVALID_VALUE',
      path: '/id',
      received: id,
      expected: Object.keys(PATHTRACE_BACKEND_ENV_KEYS).join(' | '),
    });
  }
  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim()) ? binaryPath.trim() : resolvePathtraceBinary(id, env);
  return createIpcJsonlBackend({
    id,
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
          expected: `配置 ${PATHTRACE_BACKEND_ENV_KEYS[id].join(' / ')} 指向可用的 ${id} 可执行程序`,
          message: `路径追踪后端 ${id} 不可用：未配置有效可执行文件路径`,
        });
      }
      return { binaryPath: resolvedBin };
    },
  });
}
