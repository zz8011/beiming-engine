// 北冥引擎 · ext.blender 外部子进程薄 ipc-jsonl 适配器（严格子进程隔离，零进程内 GPL bpy 耦合）。
// 严禁直读 process.env；缺可执行文件一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)。
// 默认经 blender-worker.mjs 协议桥启动 Blender 后台常驻 worker.py 进程。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { createIpcJsonlBackend } from './ipc-jsonl.mjs';

const BLENDER_WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'blender-worker.mjs');

export const BLENDER_ENV_KEYS = Object.freeze(['BEIMING_BLENDER', 'BLENDER_BIN']);

export function resolveBlenderBinary(env = {}) {
  if (!plainRecord(env)) return null;
  for (const key of BLENDER_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function resolveWorkerPath(workerPath) {
  if (workerPath === undefined) return BLENDER_WORKER_PATH;
  if (workerPath === null) return null;
  if (typeof workerPath === 'string' && workerPath.trim()) return workerPath.trim();
  throw new CoreError({
    code: 'INVALID_VALUE',
    path: '/workerPath',
    received: workerPath,
    expected: '非空 worker 脚本路径、null 或 undefined',
  });
}

function resolvePythonWorkerPath(pythonWorkerPath) {
  if (pythonWorkerPath === undefined || pythonWorkerPath === null) return null;
  if (typeof pythonWorkerPath === 'string' && pythonWorkerPath.trim()) return pythonWorkerPath.trim();
  throw new CoreError({
    code: 'INVALID_VALUE',
    path: '/pythonWorkerPath',
    received: pythonWorkerPath,
    expected: '非空 Python worker 脚本路径、null 或 undefined',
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

export function createBlenderBackend({
  env = {},
  binaryPath = null,
  workerPath = undefined,
  pythonWorkerPath = undefined,
  args = [],
  timeoutMs,
  spawnFn,
} = {}) {
  const resolvedBin = (typeof binaryPath === 'string' && binaryPath.trim()) ? binaryPath.trim() : resolveBlenderBinary(env);
  const resolvedWorkerPath = resolveWorkerPath(workerPath);
  const resolvedPythonWorker = resolvePythonWorkerPath(pythonWorkerPath);
  const extraArgs = Array.isArray(args) ? args : [];
  const backendEnv = resolvedWorkerPath ? buildWorkerEnv(env, BLENDER_ENV_KEYS) : env;

  return createIpcJsonlBackend({
    id: 'ext.blender',
    command: resolvedWorkerPath ? process.execPath : resolvedBin,
    args: extraArgs,
    env: backendEnv,
    timeoutMs,
    ...(resolvedWorkerPath ? {
      capabilities: Object.freeze({
        aov: Object.freeze(['depth', 'normal', 'objectId']),
        sceneQuery: Object.freeze(['bbox3d', 'anchor']),
      }),
    } : {}),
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
      if (resolvedWorkerPath) {
        return {
          binaryPath: resolvedBin,
          command: process.execPath,
          args: [
            resolvedWorkerPath,
            '--blender-bin',
            resolvedBin,
            ...(resolvedPythonWorker ? ['--python-worker', resolvedPythonWorker] : []),
            ...extraArgs,
          ],
        };
      }
      return { binaryPath: resolvedBin };
    },
  });
}
