// 北冥引擎 · ext.blender 外部子进程薄 ipc-jsonl 适配器（严格子进程隔离，零进程内 GPL bpy 耦合）。
// 严禁直读 process.env；缺可执行文件一律 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3, HTTP 503)。
// 默认经 blender-worker.mjs 协议桥启动 Blender 后台常驻 worker.py 进程。
// 本文件同时是 ext.blender 桥接 IPC-JSONL 参数字段契约的唯一声明（BRIDGE_SURFACES，见文件下半部）：
//   blender-worker.mjs 的执行入口按它做 Fail-Closed 白名单校验；tools/qa/fields-consumption-check.mjs 按它做静态字段消费检查。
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

// ───────── 桥接参数字段契约（BRIDGE_SURFACES：未知键 Fail-Closed UNKNOWN_FIELD，报错列出未知 / 合法键；SSOT 给 worker 与 fields-consumption-check.mjs）─────────
const list = spec => Object.freeze([...new Set(spec.trim().split(/\s+/))]);
const FILM_IR_SHOT = 'id in out backend module packs colorRef shutter params overlay seed extensions deviceClass canonicalBackend';
// 既有引擎调用方随 open 一起发的合法元数据（不由 ext.blender 桥消费，只放行不报未知键）：
//   core/verify/index.mjs runConformanceProbe → resolvedPacks；
//   core/jobs/local-executor.mjs shotPlanOf / normalizeShots 与 core/api/run-pipeline.mjs forwardShot → planId / lockHash / start / end / input / env。
const ENGINE_OPEN_METADATA = 'resolvedPacks planId lockHash start end input env';
export const BRIDGE_SURFACES = Object.freeze({
  // ipc-jsonl 发 { shot }；直接起 worker 调试时可省掉 shot 层
  'open.envelope': list('shot fps seed tracks entry module scenePath scene params opts width height size resolution output frames in out device samples denoise shutter angleDeg position shutterSamples tokens cards instances mode colorRef backend id packs overlay extensions'),
  'open.shot': list(`${FILM_IR_SHOT} ${ENGINE_OPEN_METADATA} entry scenePath scene size resolution width height output fps frames render samples denoise shutter angleDeg position shutterSamples tracks device mode cards instances assets pairs roles events tracksCamera needBbox tokens tier`),
  'render.envelope': list('frame opts tracks entry module scenePath scene params size resolution output width height shutter angleDeg position shutterSamples samples denoise aov'),
  // inspect：local-executor 的 inspect 渲染模式选项（非 ext.blender 消费，放行透传）
  'render.opts': list('aov samples denoise shutter angleDeg position shutterSamples tracks frame format size resolution output width height entry module scenePath scene params opts inspect'),
  'query.params': list('frame tracks initialTracks plan kind of tol'),   // 额外 plan 选项必须放进 plan 对象
  'shutter': list('angleDeg samples position'),
});
export class BridgeFieldError extends Error {
  constructor({ surface, path, unknown, missing, allowed }) {
    const parts = [unknown.length && `未知字段 ${unknown.join(', ')}`, missing.length && `缺少必填字段 ${missing.join(', ')}`].filter(Boolean);
    super(`${surface}${path}：${parts.join('；')}（合法字段：${allowed.join(', ')}）`);
    Object.assign(this, { name: 'BridgeFieldError', code: 'UNKNOWN_FIELD', surface, path, unknown, missing, allowed });
  }
}
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
/** 未知键或 required 里缺的键抛 BridgeFieldError；record 不是普通对象同样拒绝（不给「不是对象就当空」的静默路径）。 */
export function assertBridgeFields(record, surface, { path = '', required = [] } = {}) {
  const allowed = BRIDGE_SURFACES[surface];
  if (!allowed) throw new Error(`assertBridgeFields：未声明的 surface ${surface}`);
  const obj = isObj(record) ? record : {}, keys = Object.keys(obj);
  const unknown = keys.filter(k => !allowed.includes(k));
  const missing = keys.length === 0 && !isObj(record) ? [...required] : required.filter(k => !Object.hasOwn(obj, k) || obj[k] === undefined);
  if (unknown.length || missing.length) throw new BridgeFieldError({ surface, path, unknown, missing, allowed });
  return obj;
}
/** 只校验可能缺省的可选对象：undefined/null 直接放行；给了就按白名单查。 */
export const assertOptionalBridgeFields = (record, surface, opts = {}) => (record === undefined || record === null ? record : assertBridgeFields(record, surface, opts));
/** FilmIR 编译产物 / 既有引擎调用方原样带过来、但不由 ext.blender 桥消费的字段：白名单照收（不报未知键），静态消费检查不计入分母。 */
export const BRIDGE_PASSTHROUGH_FIELDS = Object.freeze({
  'open.envelope': Object.freeze(['backend', 'packs', 'overlay', 'extensions']),
  'open.shot': Object.freeze(['backend', 'packs', 'overlay', 'extensions', 'canonicalBackend', ...ENGINE_OPEN_METADATA.split(' ')]),
  'render.opts': Object.freeze(['inspect']),
});
export function consumedBridgeFields(surface) {
  const allowed = BRIDGE_SURFACES[surface];
  if (!allowed) throw new Error(`consumedBridgeFields：未声明的 surface ${surface}`);
  const pass = new Set(BRIDGE_PASSTHROUGH_FIELDS[surface] ?? []);
  return allowed.filter(f => !pass.has(f));
}
