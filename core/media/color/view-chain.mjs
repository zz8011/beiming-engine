// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// agx-mhc 显示变换算子链：清单核对、原子目录发布、FFmpeg 滤镜图拼接与像素读数。
// 零 three 依赖、零 beiming/* 反向依赖；通过可选钩子注入错误构造器与外部工具执行器。

import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ffmpegPath } from '../../foundation/config.mjs';
import { escapeFilterValue, lfBytes, opsFilter, opsJson } from './agx.mjs';
import { agxChain } from './bake-agx.mjs';

export { lfBytes, opsFilter, opsJson };

export class ColorError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'ColorError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

const hex = (bytes) => createHash('sha256').update(bytes).digest('hex');
const coded = (code, message) => Object.assign(new Error(message), { code });

function assertSafeFileName(file, onBad) {
  if (typeof file !== 'string' || !file || file === '.' || file === '..' || /[/\\\0]/.test(file)) {
    throw onBad(`算子文件名不合法：${file}`);
  }
}

export function readChainLock(lockPath) {
  if (typeof lockPath !== 'string' || !lockPath) {
    throw new ColorError('usage.bad-argument', 'readChainLock 需要提供有效的清单路径');
  }
  return JSON.parse(readFileSync(lockPath, 'utf8'));
}

/** 用暂存目录替换目标目录：已有目录先挪到同级临时备份，替换失败回滚；回滚失败时保留备份并抛带备份路径的错误 */
function replaceDir(staged, target, tmp, onRaceVerify, fsOps = {}) {
  const lstat = fsOps.lstatSync ?? lstatSync;
  const rename = fsOps.renameSync ?? renameSync;
  if (onRaceVerify && lstat(target, { throwIfNoEntry: false })) {
    try {
      onRaceVerify();
      return;
    } catch { /* 目标当前不可用，继续用已校验的暂存目录替换 */ }
  }
  const backup = join(tmp, 'backup');
  let movedOld = false;
  if (lstat(target, { throwIfNoEntry: false })) {
    try {
      rename(target, backup);
      movedOld = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  try {
    rename(staged, target);
  } catch (err) {
    let rollbackErr = null;
    let rolledBack = false;
    if (movedOld && !lstat(target, { throwIfNoEntry: false }) && lstat(backup, { throwIfNoEntry: false })) {
      try {
        rename(backup, target);
        rolledBack = true;
      } catch (rbErr) {
        rollbackErr = rbErr;
      }
    }
    if (onRaceVerify && (err.code === 'EEXIST' || err.code === 'ENOTEMPTY' || err.code === 'EPERM' || err.code === 'EACCES')) {
      try {
        onRaceVerify();
        return;
      } catch { /* 保留原错 */ }
    }
    if (movedOld && !rolledBack) {
      let hasBackup;
      try {
        hasBackup = Boolean(lstat(backup, { throwIfNoEntry: false }));
      } catch {
        /* 无法确认备份状态时按仍存在处理，确保不误删 */
        hasBackup = true;
      }
      if (hasBackup) {
        const detail = rollbackErr
          ? `替换算子目录失败（${err.message}），且回滚旧目录失败（${rollbackErr.message}）；旧目录备份已保留在 ${backup}`
          : `替换算子目录失败（${err.message}），旧目录未能自动回滚；旧目录备份已保留在 ${backup}`;
        throw Object.assign(new Error(detail, { cause: err }), {
          ...(err.code ? { code: err.code } : {}),
          backupPath: backup,
          ...(rollbackErr ? { rollbackError: rollbackErr } : {}),
        });
      }
    }
    throw err;
  }
}

/** 用暂存目录替换目标目录并清理暂存工作目录；回滚失败时保留旧目录备份并报告路径 */
export function publishViewChainDir(staged, target, tmp, { onRaceVerify = null, fsOps = {} } = {}) {
  const lstat = fsOps.lstatSync ?? lstatSync;
  const rename = fsOps.renameSync ?? renameSync;
  const readdir = fsOps.readdirSync ?? readdirSync;
  const rm = fsOps.rmSync ?? rmSync;
  let preserveBackup = false;
  try {
    replaceDir(staged, target, tmp, onRaceVerify, { lstatSync: lstat, renameSync: rename });
  } catch (err) {
    if (err?.backupPath) preserveBackup = true;
    throw err;
  } finally {
    if (preserveBackup) {
      try {
        for (const name of readdir(tmp)) {
          if (name !== 'backup') rm(join(tmp, name), { recursive: true, force: true });
        }
      } catch { /* 保留旧目录备份优先 */ }
    } else {
      rm(tmp, { recursive: true, force: true });
    }
  }
}

function hasNonDirectoryAncestor(targetPath) {
  let cur = dirname(resolve(targetPath));
  while (true) {
    try {
      const st = statSync(cur);
      return !st.isDirectory();
    } catch (err) {
      if (err.code === 'ENOTDIR') return true;
      if (err.code === 'ENOENT') {
        let lst;
        try {
          lst = lstatSync(cur, { throwIfNoEntry: false });
        } catch (e) {
          if (e.code === 'ENOTDIR') return true;
          throw e;
        }
        if (lst) return true;
      } else {
        throw err;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/** dir 里的算子文件逐个对清单：多、少、类型不对、哈希对不上都报错。返回进锁的算子链 [{ file, sha256 }] */
export function verifyViewChain(dir, lock) {
  if (!lock || !Array.isArray(lock.chain)) {
    throw new ColorError('usage.bad-argument', 'verifyViewChain 需要有效的算子链清单 lock');
  }
  const hint = `（要 Blender ${Object.keys(lock.blender ?? {}).join(' 或 ')} 自带的色彩配置）`;
  const fail = (code, detail) => coded(code, `${lock.name} 的算子链和 view-chain-lock.json 对不上：${detail}${hint}`);
  let have = [];
  let dirStat = null;
  try {
    dirStat = statSync(dir);
  } catch (err) {
    if (err.code === 'ENOTDIR') throw fail('env.lib-mismatch', '算子目录的上级路径不是目录');
    if (err.code !== 'ENOENT') throw err;
    let linkStat = null;
    try {
      linkStat = lstatSync(dir, { throwIfNoEntry: false });
    } catch (e) {
      if (e.code !== 'ENOTDIR') throw e;
    }
    if (linkStat) throw fail('env.lib-mismatch', '算子目录不是目录');
    if (hasNonDirectoryAncestor(dir)) throw fail('env.lib-mismatch', '算子目录的上级路径不是目录');
  }
  if (dirStat) {
    if (!dirStat.isDirectory()) throw fail('env.lib-mismatch', '算子目录不是目录');
    have = readdirSync(dir);
  }
  const absent = lock.chain.filter((x) => !have.includes(x.file)).map((x) => `缺 ${x.file}`);
  const extra = have.filter((f) => !lock.chain.some((x) => x.file === f)).map((f) => `清单里没有 ${f}`);
  const badItems = [];
  for (const x of lock.chain) {
    if (!have.includes(x.file)) continue;
    const p = join(dir, x.file);
    let st;
    try {
      st = statSync(p);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        badItems.push(`${x.file} 不是普通文件`);
        continue;
      }
      throw err;
    }
    if (!st.isFile()) {
      badItems.push(`${x.file} 不是普通文件`);
      continue;
    }
    if (hex(readFileSync(p)) !== x.sha256) badItems.push(`${x.file} 的 sha256 对不上`);
  }
  const problems = [...absent, ...extra, ...badItems];
  if (problems.length) {
    throw fail(absent.length ? 'env.missing-tool' : 'env.lib-mismatch', problems.join('；'));
  }
  return lock.chain.map(({ file, sha256 }) => ({ file, sha256 }));
}

async function stageAndPublish({ blenderBin, dir, limitMs, verify = false, lock, scriptPath }) {
  const target = resolve(dir);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = mkdtempSync(join(dirname(target), '.view-chain-'));
  let handedOff = false;
  try {
    const c = await agxChain({ blenderBin, workDir: tmp, limitMs, scriptPath });
    const runs = [];
    for (const op of c.ops) {
      if (op.op === 'lut3d') runs.push({ cube: op.file });
      else if (runs.at(-1)?.ops) runs.at(-1).ops.push(op);
      else runs.push({ ops: [op] });
    }
    const staged = join(tmp, 'chain');
    mkdirSync(staged);
    const chain = runs.map((r, i) => {
      const file = `${String(i).padStart(2, '0')}-${r.cube ?? 'ops.json'}`;
      const bytes = r.cube ? lfBytes(readFileSync(join(c.luts, r.cube))) : Buffer.from(`${opsJson(r.ops)}\n`);
      writeFileSync(join(staged, file), bytes);
      return {
        file,
        from: r.cube ? `datafiles/colormanagement/luts/${r.cube}` : 'datafiles/colormanagement/config.ocio',
        sha256: hex(bytes),
      };
    });
    const verified = verify ? verifyViewChain(staged, lock) : null;
    handedOff = true;
    publishViewChainDir(staged, target, tmp, { onRaceVerify: verify ? () => verifyViewChain(target, lock) : null });
    return { blender: c.blender, ocio: c.ocio, chain, verified };
  } finally {
    if (!handedOff) rmSync(tmp, { recursive: true, force: true });
  }
}

/** 从 Blender 取算子链写进 dir（整目录替换）。返回 { blender, ocio, chain: [{ file, from, sha256 }] } */
export async function deriveViewChain({ blenderBin, dir, limitMs, scriptPath }) {
  const { blender, ocio, chain } = await stageAndPublish({ blenderBin, dir, limitMs, verify: false, scriptPath });
  return { blender, ocio, chain };
}

/** 目录核得过就用；核不过、又有 Blender 时先在暂存目录派生并核过清单再替换。返回 [{ file, sha256 }] */
export async function ensureViewChain({ blenderBin, dir, limitMs, lock, scriptPath }) {
  try {
    return verifyViewChain(dir, lock);
  } catch (e) {
    if (!blenderBin) throw e;
  }
  const { verified } = await stageAndPublish({ blenderBin, dir, limitMs, verify: true, lock, scriptPath });
  return verified;
}

/**
 * 照算子链的次序拼 FFmpeg 滤镜（输入、输出都是线性光 gbrpf32le）。
 * 每个文件读之前核 sha256，对不上报 contract.delivery-mismatch。
 */
export function chainFilter({ dir, chain }, { ErrorCtor = ColorError } = {}) {
  const bad = (message) => new ErrorCtor('usage.bad-argument', message);
  if (!Array.isArray(chain) || !chain.length) throw bad('算子链至少 1 项');
  return chain.map(({ file, sha256 }) => {
    assertSafeFileName(file, bad);
    const filePath = join(dir, file);
    if (!existsSync(filePath)) throw bad(`算子文件不存在：${file}（目录 ${dir}）`);
    const bytes = readFileSync(filePath);
    if (hex(bytes) !== sha256) {
      throw new ErrorCtor('contract.delivery-mismatch', `算子文件 ${file} 的 sha256 和锁里的 ${sha256} 不同`);
    }
    if (file.endsWith('.cube')) return `lut3d=file=${escapeFilterValue(filePath)}:interp=tetrahedral`;
    if (file.endsWith('.json')) return opsFilter(JSON.parse(bytes.toString('utf8')), bad);
    throw bad(`算子文件只认 .cube、.json：${file}`);
  }).join(',');
}

function defaultRunFfmpeg(bin, args, ErrorCtor) {
  const res = spawnSync(bin, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (res.error) {
    const code = res.error.code === 'ENOENT' ? 'env.ffmpeg-missing' : 'failure.ffmpeg';
    throw new ErrorCtor(code, `算子链读数失败：${res.error.message}`);
  }
  if (res.status !== 0) {
    const detail = res.stderr ? res.stderr.toString('utf8').trim() : `退出码 ${res.status ?? res.signal}`;
    throw new ErrorCtor('failure.ffmpeg', `算子链读数：${detail}`);
  }
}

/** 一行线性光像素（[r, g, b] 数组）过 -filter_complex 的 `[0:v]<graph>[o]`，读回同样多个 32 位浮点像素 */
export function ffmpegPixels(pixels, graph, workDir, { ErrorCtor = ColorError, runTool = null, ffmpegBin = null } = {}) {
  const w = pixels.length;
  const raw = Buffer.alloc(w * 12);
  const inPath = join(workDir, 'pixels-in.raw');
  const outPath = join(workDir, 'pixels-out.raw');
  // gbrpf32le 的平面次序 G、B、R
  [1, 2, 0].forEach((c, plane) => pixels.forEach((v, x) => raw.writeFloatLE(v[c], (plane * w + x) * 4)));
  const fmt = ['-f', 'rawvideo', '-pix_fmt', 'gbrpf32le'];
  const args = [
    '-nostdin', '-hide_banner', '-v', 'error', '-y', ...fmt, '-s', `${w}x1`, '-r', '24', '-i', inPath, '-an',
    '-filter_complex', `[0:v]${graph}[o]`, '-map', '[o]', '-frames:v', '1', ...fmt, outPath,
  ];
  try {
    writeFileSync(inPath, raw);
    const bin = ffmpegBin ?? ffmpegPath;
    if (runTool) runTool(bin, args, { what: '算子链读数' });
    else defaultRunFfmpeg(bin, args, ErrorCtor);
    const out = readFileSync(outPath);
    if (out.length !== raw.length) {
      throw new ErrorCtor('failure.ffmpeg', `算子链读数：ffmpeg 交回 ${out.length} 字节，应为 ${raw.length}`);
    }
    return pixels.map((_, x) => [2, 0, 1].map((plane) => out.readFloatLE((plane * w + x) * 4)));
  } finally {
    rmSync(inPath, { force: true });
    rmSync(outPath, { force: true });
  }
}
