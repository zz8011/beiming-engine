// 北冥引擎 · B 路线 D21 默认运行时绑定薄包装（仓内过渡编排层）。
// core/backends/raea.mjs 保持纯 MIT 参数化内核（零硬编码仓库 B 路线锁路径与环境变量名）；
// 本模块负责为仓内调用方绑定默认 D21 锁路径（engine/native/runtime.lock.json）与环境变量键（RAEA_BIN / BEIMING_RAEA_BIN）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import {
  createRaeaBackend,
  resolveRaeaBinary,
  verifyRaeaD21Lock,
} from '../../core/backends/raea.mjs';

export const D21_LOCK_PATH = 'engine/native/runtime.lock.json';
export const D21_SOURCE_DIR = 'packages/raea';
export const D21_RAEA_ENV_KEYS = Object.freeze(['RAEA_BIN', 'BEIMING_RAEA_BIN']);

/** 按仓内 D21 优先级（RAEA_BIN -> BEIMING_RAEA_BIN）从注入 env 解析 beiming-raea 路径。 */
export function resolveD21RaeaBinary(env = {}) {
  return resolveRaeaBinary(env, D21_RAEA_ENV_KEYS);
}

/** 使用仓内默认 D21 锁路径与环境变量键核验 beiming-raea 运行时。 */
export function verifyD21RaeaRuntime(opts = {}) {
  return verifyRaeaD21Lock({
    ...opts,
    lockPath: opts.lockPath ?? D21_LOCK_PATH,
    sourceDir: opts.sourceDir ?? D21_SOURCE_DIR,
    binaryEnvKeys: opts.binaryEnvKeys ?? D21_RAEA_ENV_KEYS,
  });
}

/** 创建绑定仓内默认 D21 锁路径与 RAEA_BIN 环境变量的 beiming-raea 渲染后端。 */
export function createD21RaeaBackend(opts = {}) {
  return createRaeaBackend({
    ...opts,
    lockPath: opts.lockPath ?? D21_LOCK_PATH,
    sourceDir: opts.sourceDir ?? D21_SOURCE_DIR,
    binaryEnvKeys: opts.binaryEnvKeys ?? D21_RAEA_ENV_KEYS,
  });
}
