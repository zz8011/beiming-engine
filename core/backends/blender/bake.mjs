// 北冥引擎 · 装配烘焙作业：一次性调用 Blender 或离线 Python 求解接触位姿并输出 asm-baked/0.1。
// 严禁直读 process.env；未显式传入 env 时经 core/foundation/config.mjs 读取已登记的可执行路径变量。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildChildEnv, readRegisteredEnv, readSystemPathEnv } from '../../foundation/config.mjs';
import { findBlender } from './find-blender.mjs';

const run = promisify(execFile);
const driver = join(dirname(fileURLToPath(import.meta.url)), '../../../beiming/sources/blender/bake.py');
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function readConfiguredEnv(env) {
  if (env !== undefined) return record(env) ? env : {};
  // 只取表内键、不整表校验：宿主机多一个未登记的 BEIMING_* / BM_ 变量时，显式配置的可执行文件不能被连带清空。
  return { ...readSystemPathEnv(), ...readRegisteredEnv() };
}

function blenderCommand(explicit, rawEnv) {
  if (explicit) return explicit;
  if (rawEnv.BLENDER_BIN) return findBlender({ ...rawEnv, BEIMING_BLENDER: rawEnv.BLENDER_BIN });
  return findBlender(rawEnv);
}

/** Read a serialized asm-baked/0.1 job without invoking either engine. */
export async function loadBakedAssembly(path) {
  const job = JSON.parse(await readFile(path, 'utf8'));
  if (job?.format !== 'asm-baked/0.1' || !record(job.parts) || !Array.isArray(job.steps) ||
      typeof job.recipeSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(job.recipeSha256)) {
    throw new Error('Invalid asm-baked/0.1 document');
  }
  for (const [name, part] of Object.entries(job.parts)) {
    const m = part?.matrix4x4;
    if (!Array.isArray(m) || m.length !== 4 || !m.every((row) => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite)) ||
        typeof part.touched !== 'boolean' || !(part.parent === null || (typeof part.parent === 'string' && Object.hasOwn(job.parts, part.parent)))) {
      throw new Error(`Invalid baked part: ${name}`);
    }
  }
  return job;
}

/** Bake world-space Y-up proxy meshes. With outPath, publish exactly the solver's UTF-8 bytes. */
export async function bakeAssembly({ recipe, meshes, outPath, engine = 'auto', blenderBin, pythonBin, env }) {
  if (!['auto', 'blender', 'python'].includes(engine)) throw new TypeError(`Unknown assembly engine: ${engine}`);
  if (!record(recipe)) throw new TypeError('recipe must be an object');
  const rawEnv = readConfiguredEnv(env);
  const blender = engine !== 'python' && blenderCommand(blenderBin, rawEnv);
  if (engine === 'blender' && !blender) throw new Error('Blender not found; set blenderBin or BEIMING_BLENDER');
  const dest = outPath === undefined ? null : resolve(outPath);
  const parent = dest ? dirname(dest) : tmpdir();
  if (dest) await mkdir(parent, { recursive: true });
  // A private sibling directory keeps simultaneous jobs isolated and rename on the same volume.
  const work = await mkdtemp(join(parent, '.asm-bake-'));
  try {
    const input = join(work, 'input.json');
    const output = join(work, 'asm.baked.json');
    await writeFile(input, JSON.stringify({ recipe, ...(meshes === undefined ? {} : { meshes }) }));
    const bin = blender || (pythonBin ?? rawEnv.BEIMING_PYTHON ?? rawEnv.BEIMING_PY ?? rawEnv.PYTHON ??
      (process.platform === 'win32' ? 'python' : 'python3'));
    const args = blender
      ? ['-b', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '-P', driver, '--']
      : ['-B', '-X', 'utf8', driver];
    const childOverrides = { PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' };
    const execOpts = {
      env: env !== undefined
        ? buildChildEnv(childOverrides, rawEnv)
        : buildChildEnv({ ...rawEnv, ...childOverrides }),
      windowsHide: true,
    };
    try {
      await run(bin, [...args, input, output], execOpts);
    } catch (error) {
      // Some Blender builds report Python failures on stdout even with --python-exit-code.
      throw new Error(`Assembly bake failed: ${[error.stderr, error.stdout].filter(Boolean).join('\n').trim() || error.message}`, { cause: error });
    }
    const baked = await loadBakedAssembly(output);
    if (dest) await rename(output, dest);
    return baked;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export { bakeAssembly as evaluate };
