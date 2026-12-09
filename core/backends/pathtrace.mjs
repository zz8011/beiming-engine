// 北冥引擎 · 路径追踪族薄 ipc-jsonl 适配器（beiming-pt / beiming-vork / beiming-core-pt）。
// 严禁直读 process.env；缺可执行文件一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)。
// beiming-core-pt 默认经 core-pt-worker.mjs 桥接到 core-render serve --pack-only / info；
// beiming-pt / beiming-vork 默认经 pathtrace-worker.mjs 桥接到光追 serve [--presets] / info。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_PT_WORKER_PATH = path.join(HERE, 'core-pt-worker.mjs');
const PATHTRACE_WORKER_PATH = path.join(HERE, 'pathtrace-worker.mjs');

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

function resolveWorkerPath(id, workerPath) {
  if (workerPath === undefined) {
    return id === 'beiming-core-pt' ? CORE_PT_WORKER_PATH : PATHTRACE_WORKER_PATH;
  }
  if (workerPath === null) return null;
  if (typeof workerPath === 'string' && workerPath.trim()) return workerPath.trim();
  throw new CoreError({
    code: 'INVALID_VALUE',
    path: '/workerPath',
    received: workerPath,
    expected: '非空 worker 脚本路径、null 或 undefined',
  });
}

function buildWorkerEnv(env, stripKeys) {
  if (!plainRecord(env)) return {};
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!stripKeys.includes(k)) out[k] = v;
  }
  return out;
}

export function createPathtraceBackend({
  id = 'beiming-pt',
  env = {},
  binaryPath = null,
  workerPath = undefined,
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
  const resolvedWorkerPath = resolveWorkerPath(id, workerPath);
  const extraArgs = Array.isArray(args) ? args : [];
  // 桥接模式仅将非定位键透传给子进程，避免只传二进制路径键时意外清空宿主 PATH/SystemRoot。
  const backendEnv = resolvedWorkerPath ? buildWorkerEnv(env, PATHTRACE_BACKEND_ENV_KEYS[id]) : env;

  return createIpcJsonlBackend({
    id,
    command: resolvedWorkerPath ? process.execPath : resolvedBin,
    args: extraArgs,
    env: backendEnv,
    timeoutMs,
    ...(resolvedWorkerPath ? { capabilities: Object.freeze({ aov: Object.freeze([]), sceneQuery: Object.freeze([]) }) } : {}),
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
      if (resolvedWorkerPath) {
        const workerArgs = id === 'beiming-core-pt'
          ? [resolvedWorkerPath, '--core-render-bin', resolvedBin, ...extraArgs]
          : [resolvedWorkerPath, '--pathtrace-bin', resolvedBin, '--backend-id', id, ...extraArgs];
        return {
          binaryPath: resolvedBin,
          command: process.execPath,
          args: workerArgs,
        };
      }
      return { binaryPath: resolvedBin };
    },
  });
}
