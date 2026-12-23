// 纯 npm 整片渲染编程入口（v2.2.0 公开契约）：外部调用方仅 import { renderFullFilm } from 'beiming-engine-server/fullfilm'
// 注入确定性 RenderBackend 适配器即可驱动「整片编译 → 逐帧渲染 → manifest 汇总」闭环，无需检出源码仓或拼接内部脚本路径。
// 契约红线：损坏 FilmIR、缺失/空镜头、输出路径穿越、中途取消一律 fail-closed；失败时清掉本次暂存目录，不留坏产物。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isAbsolute } from 'node:path';
import { compileFilmIR } from '../../core/kernel/film-ir.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const pad = (n) => String(n).padStart(4, '0');

/** 整片入口的标准错误：code 供调用方分支，message 只描述约束不泄内路径。 */
export class FullFilmError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'FullFilmError';
    this.code = code;
  }
}

const plainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 注入 backend 的契约校验：{ id?, open(shot, { signal }) -> session }，session 必须有 render(f)。
 * 注入侧不得携带字符串命令钩子（防任意 shell 拼接）；校验失败在产生任何副作用前拒绝。
 */
export function validateRenderBackendAdapter(backend) {
  if (!plainObject(backend)) throw new FullFilmError('backend.invalid', 'backend 必须是注入的适配器对象');
  for (const [key, value] of Object.entries(backend)) {
    if (typeof value === 'string' && /[;&|`$()]/.test(value)) {
      throw new FullFilmError('backend.invalid', `backend.${key} 不允许携带可执行字符串`);
    }
  }
  if (typeof backend.open !== 'function') throw new FullFilmError('backend.invalid', 'backend.open 必须是函数');
  return backend;
}

// 与内核 lockHash 同一套规范化：键排序、去 undefined，保证 manifest 确定性
function canonical(value) {
  if (typeof value === 'bigint') return `${value}n`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 输出目录红线：必须绝对路径、不得含 .. 穿越段（resolve 之前的原始串就要干净）。 */
function checkOutDir(outDir) {
  if (typeof outDir !== 'string' || !outDir) throw new FullFilmError('output.invalid', 'outDir 必须是非空字符串');
  if (!isAbsolute(outDir)) throw new FullFilmError('output.invalid', 'outDir 必须是绝对路径');
  if (outDir.split(/[\\/]+/).includes('..')) throw new FullFilmError('output.invalid', 'outDir 不允许路径穿越（..）');
}

/**
 * 整片渲染：compileFilmIR 编译 → 逐镜头 open/render → 逐帧规范化落盘 → manifest 原子汇总。
 * outDir 不存在才被创建（用暂存目录 + rename 收尾）；任何失败/取消都清掉暂存目录。
 */
export async function renderFullFilm({ filmIR, backend, outDir, signal } = {}) {
  if (!plainObject(filmIR)) throw new FullFilmError('filmir.invalid', 'filmIR 必须是对象');
  validateRenderBackendAdapter(backend);
  checkOutDir(outDir);
  signal?.throwIfAborted();
  let plan;
  try {
    plan = compileFilmIR(filmIR);
  } catch (e) {
    throw new FullFilmError('filmir.invalid', `FilmIR 编译失败：${e.message}`, { cause: e });
  }
  if (existsSync(outDir)) throw new FullFilmError('output.exists', 'outDir 已存在，拒绝覆盖');
  // nested outDir 的父目录可能尚不存在（如 /tmp/new/render/film）：先补建父目录，否则 mkdtemp 抛 ENOENT。
  // 失败清理只删本次 staged，绝不触碰 parentDir，防误伤并发同父目录的其他渲染。
  const parentDir = dirname(outDir);
  await mkdir(parentDir, { recursive: true });
  // staging 用 mkdtemp 唯一目录：绝复用外部已存在的 ${outDir}.staged（防脏文件混入或误删别人的暂存）
  const staged = await mkdtemp(join(parentDir, '.fullfilm-staged-'));
  const frameDir = join(staged, 'frames');
  try {
    await mkdir(frameDir, { recursive: true });
    const shots = [];
    for (const shot of plan.shots) {
      signal?.throwIfAborted();
      const session = await backend.open(shot, { signal });
      if (!plainObject(session) || typeof session.render !== 'function') {
        throw new FullFilmError('backend.invalid', 'backend.open 必须交回带 render(f) 的会话');
      }
      const frames = [];
      try {
        for (let f = shot.in; f < shot.out; f++) {
          signal?.throwIfAborted();
          const result = await session.render(f, { signal });
          signal?.throwIfAborted();
          const text = canonical({ shot: shot.id, frame: f, result });
          const payload = `${text}\n`;
          const file = `frames/f${pad(f)}.json`; // manifest 的 file 字段保持 POSIX 格式以保跨平台确定性
          await writeFile(join(staged, file), payload);
          frames.push({ frame: f, file, sha256: `sha256:${sha256(payload)}` });
        }
      } finally {
        // close 是可选契约：只在它是函数时收尾，同步/异步抛错一律吞掉不掩盖主渲染异常
        if (typeof session.close === 'function') {
          await Promise.resolve().then(() => session.close()).catch(() => {});
        }
      }
      signal?.throwIfAborted();
      shots.push({ id: shot.id ?? null, in: shot.in, out: shot.out, frames });
    }
    const manifest = {
      entry: 'beiming/fullfilm@1', id: plan.id, lockHash: plan.lockHash,
      output: plan.output, totalFrames: plan.output.frames, shots,
    };
    await writeFile(join(staged, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    signal?.throwIfAborted();
    await rename(staged, outDir);
    return manifest;
  } catch (e) {
    await rm(staged, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
