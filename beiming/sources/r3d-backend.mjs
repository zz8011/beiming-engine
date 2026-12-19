// 北冥引擎 · B 路线 D21 默认运行时绑定薄包装（仓内过渡编排层）。
// core/backends/r3d.mjs 保持纯 MIT 参数化内核（零硬编码仓库 B 路线锁路径与环境变量名）；
// 本模块负责为仓内调用方绑定默认 D21 锁路径（engine/native/runtime.lock.json）与环境变量键（R3D_BIN / BEIMING_R3D_BIN）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import {
  createR3dBackend,
  resolveR3dBinary,
  verifyR3dD21Lock,
} from '../../core/backends/r3d.mjs';

export const D21_LOCK_PATH = 'engine/native/runtime.lock.json';
export const D21_SOURCE_DIR = 'packages/r3d';
export const D21_R3D_ENV_KEYS = Object.freeze(['R3D_BIN', 'BEIMING_R3D_BIN']);

/** 按仓内 D21 优先级（R3D_BIN -> BEIMING_R3D_BIN）从注入 env 解析 beiming-r3d 路径。 */
export function resolveD21R3dBinary(env = {}) {
  return resolveR3dBinary(env, D21_R3D_ENV_KEYS);
}

/** 使用仓内默认 D21 锁路径与环境变量键核验 beiming-r3d 运行时。 */
export function verifyD21R3dRuntime(opts = {}) {
  return verifyR3dD21Lock({
    ...opts,
    lockPath: opts.lockPath ?? D21_LOCK_PATH,
    sourceDir: opts.sourceDir ?? D21_SOURCE_DIR,
    binaryEnvKeys: opts.binaryEnvKeys ?? D21_R3D_ENV_KEYS,
  });
}

/** 创建绑定仓内默认 D21 锁路径与 R3D_BIN 环境变量的 beiming-r3d 渲染后端。 */
export function createD21R3dBackend(opts = {}) {
  return createR3dBackend({
    ...opts,
    lockPath: opts.lockPath ?? D21_LOCK_PATH,
    sourceDir: opts.sourceDir ?? D21_SOURCE_DIR,
    binaryEnvKeys: opts.binaryEnvKeys ?? D21_R3D_ENV_KEYS,
  });
}
