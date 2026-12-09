// 薄兼容适配层：Blender 可执行文件发现完整实现已迁入 core/backends/blender/find-blender.mjs，
// 与 beiming/sources/blender/host.mjs 共享同一套实现；此处仅在无参调用时透传 process.env。
import process from 'node:process';
import { findBlender as findBlenderInEnv } from '../../core/backends/blender/find-blender.mjs';

/** 找 Blender：默认透传 process.env，委托给 core/backends/blender/find-blender.mjs。 */
export function findBlender(env = process.env, options) {
  return findBlenderInEnv(env, options);
}
