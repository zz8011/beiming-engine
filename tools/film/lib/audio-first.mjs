// SPDX-License-Identifier: MIT
// Audio-First 自动帧长回填（beiming film build --audio-first）：
// 纯 Node RIFF/WAVE 头探测实测毫秒 -> core/kernel/otio-spine.mjs BigInt 零漂移帧长回填 -> OTIO Clip.2 + org.wonderx.beiming 侧车。
// 严格 Fail-Closed：音频缺失、0 字节、损坏、0 时长、路径逃逸、符号链接越界或非法/未知 shot_id 一律以 EXIT.CONTRACT (4) 报错退出。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT, FilmError } from './exit.mjs';
import { ROOT, rel, sha256File } from './repo.mjs';
import { atomicWriteFileSync } from '../../../core/foundation/atomic-fs.mjs';

export const OTIO_FILENAME = 'timeline.otio';
const VALID_WAV_BITS = new Set([8, 16, 24, 32, 64]);
const MAX_HEADER_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const SHOT_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isValidShotId = value => (
  typeof value === 'string' && value.length >= 1 && value.length <= 64
  && SHOT_ID_RE.test(value) && !UNSAFE_KEYS.has(value.toLowerCase())
);
const OTIO_SPINE_BRIDGE = `
import { readFileSync } from 'node:fs';
const mod = await import(process.argv[1]);
const payload = JSON.parse(readFileSync(0, 'utf8'));
const backfilled = mod.backfillShotFramesFromAudioMs(payload.measured, payload.shots, payload.fps);
const otio = mod.filmIrToOtio({ id: payload.id, output: { fps: payload.fps, size: payload.size, frames: backfilled.frames }, shots: backfilled.shots });
process.stdout.write(JSON.stringify({ shots: backfilled.shots, frames: backfilled.frames, audio_backfill_otio_patch: backfilled.audio_backfill_otio_patch, otio }));
`;

function invokeOtioBackfill(payload) {
  const otioUrl = pathToFileURL(path.join(ROOT, 'core', 'kernel', 'otio-spine.mjs')).href;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', OTIO_SPINE_BRIDGE, otioUrl], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0];
    failAudioFirst('audio-first-backfill-failed', `Audio-First 帧长回填失败：${detail}`);
  }
  return JSON.parse(r.stdout);
}

const isWithinDir = (target, dir) => {
  const r = path.relative(path.resolve(dir), path.resolve(target));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

function failAudioFirst(code, message, hint = '检查 --audio-first 声明的 WAV 文件路径与内容（需为非空、未损坏、正时长的 RIFF/WAVE 文件）') {
  throw new FilmError(EXIT.CONTRACT, code, message, hint);
}

/** 校验相对音频路径必须严格位于 baseDir 内（禁绝对路径、.. 穿越、NUL 字节与符号链接逃逸）。 */
export function resolveContainedAudioPath(baseDir, rawPath, label = '音频文件') {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    failAudioFirst('audio-first-path-escape', `${label}路径非法：${String(rawPath)}`);
  }
  if (path.isAbsolute(rawPath) || path.posix.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath) || /^[a-zA-Z]:/.test(rawPath)) {
    failAudioFirst('audio-first-path-escape', `${label}不允许绝对路径：${rawPath}`);
  }
  const parts = rawPath.replaceAll('\\', '/').split('/').filter(Boolean);
  if (!parts.length || parts.some(p => p === '..')) {
    failAudioFirst('audio-first-path-escape', `${label}禁止路径穿越：${rawPath}`);
  }
  const baseAbs = path.resolve(baseDir);
  const baseReal = fs.existsSync(baseAbs) ? fs.realpathSync(baseAbs) : baseAbs;
  const candidate = path.resolve(baseAbs, ...parts);
  if (!isWithinDir(candidate, baseAbs) || candidate === baseAbs) {
    failAudioFirst('audio-first-path-escape', `${label}逃逸作品目录：${rawPath}`);
  }
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (err) {
    if (err?.code === 'ENOENT') failAudioFirst('audio-first-missing-wav', `${label}不存在：${rawPath}`);
    failAudioFirst('audio-first-invalid-wav', `${label}无法访问（${err?.code || err?.message}）：${rawPath}`);
  }
  if (!isWithinDir(real, baseReal) || real === baseReal) {
    failAudioFirst('audio-first-path-escape', `${label}符号链接逃逸作品目录：${rawPath}`);
  }
  return real;
}

/** 纯 Node 解析 RIFF/WAVE 头与 data 块，返回 BigInt 半值进一后的正整数实测毫秒；任何异常一律 Fail-Closed。 */
export function probeWavDurationMs(wavPath) {
  if (typeof wavPath !== 'string' || !wavPath.trim() || wavPath.includes('\0')) {
    failAudioFirst('audio-first-invalid-wav', `WAV 路径非法：${String(wavPath)}`);
  }
  let fd;
  try {
    fd = fs.openSync(wavPath, fs.constants.O_RDONLY);
  } catch (err) {
    if (err?.code === 'ENOENT') failAudioFirst('audio-first-missing-wav', `WAV 文件不存在：${wavPath}`);
    failAudioFirst('audio-first-invalid-wav', `无法打开 WAV 文件（${err?.code || err?.message}）：${wavPath}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) failAudioFirst('audio-first-invalid-wav', `WAV 目标不是普通文件：${wavPath}`);
    if (st.size < 44) failAudioFirst('audio-first-invalid-wav', `WAV 文件过小或为空（${st.size} 字节）：${wavPath}`);
    const scanLen = Math.min(st.size, MAX_HEADER_SCAN_BYTES);
    const buf = Buffer.allocUnsafe(scanLen);
    let readTotal = 0;
    while (readTotal < scanLen) {
      const n = fs.readSync(fd, buf, readTotal, scanLen - readTotal, readTotal);
      if (n === 0) break;
      readTotal += n;
    }
    if (readTotal < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      failAudioFirst('audio-first-invalid-wav', `不是合法的 RIFF/WAVE 文件：${wavPath}`);
    }
    let offset = 12;
    let fmt = null;
    let dataSize = null;
    let dataOffset = null;
    while (offset + 8 <= readTotal) {
      const id = buf.toString('ascii', offset, offset + 4);
      const size = buf.readUInt32LE(offset + 4);
      const payloadStart = offset + 8;
      if (id === 'fmt ') {
        if (size < 16 || payloadStart + 16 > readTotal) {
          failAudioFirst('audio-first-invalid-wav', `WAV fmt 块损坏或截断：${wavPath}`);
        }
        const audioFormat = buf.readUInt16LE(payloadStart);
        const channels = buf.readUInt16LE(payloadStart + 2);
        const sampleRate = buf.readUInt32LE(payloadStart + 4);
        const byteRate = buf.readUInt32LE(payloadStart + 8);
        const blockAlign = buf.readUInt16LE(payloadStart + 12);
        const bitsPerSample = buf.readUInt16LE(payloadStart + 14);
        const expectedBlockAlign = channels * (bitsPerSample / 8);
        const expectedByteRate = sampleRate * expectedBlockAlign;
        if (![1, 3, 65534].includes(audioFormat) || channels < 1 || channels > 32
          || sampleRate < 8000 || sampleRate > 384000 || !VALID_WAV_BITS.has(bitsPerSample)
          || blockAlign !== expectedBlockAlign || byteRate !== expectedByteRate) {
          failAudioFirst('audio-first-invalid-wav', `WAV 编码参数不合法（format=${audioFormat}, ch=${channels}, sr=${sampleRate}, bits=${bitsPerSample}, blockAlign=${blockAlign}/${expectedBlockAlign}, byteRate=${byteRate}/${expectedByteRate}）：${wavPath}`);
        }
        fmt = { channels, sampleRate, blockAlign };
      } else if (id === 'data') {
        dataOffset = payloadStart;
        dataSize = size;
        break;
      }
      const step = size + (size % 2);
      if (step < 0 || payloadStart + step > st.size) {
        failAudioFirst('audio-first-invalid-wav', `WAV 块长度越界（chunk=${id}, size=${size}）：${wavPath}`);
      }
      offset = payloadStart + step;
    }
    if (!fmt || dataSize === null || dataOffset === null) {
      failAudioFirst('audio-first-invalid-wav', `WAV 缺少 fmt 或 data 块：${wavPath}`);
    }
    if (dataSize === 0) failAudioFirst('audio-first-zero-duration', `WAV 时长为 0（data 块 0 字节）：${wavPath}`);
    if (dataOffset + dataSize > st.size) {
      failAudioFirst('audio-first-invalid-wav', `WAV data 块截断（声明 ${dataSize} 字节，文件仅剩 ${st.size - dataOffset} 字节）：${wavPath}`);
    }
    const sampleFrames = BigInt(Math.floor(dataSize / fmt.blockAlign));
    if (sampleFrames <= 0n) failAudioFirst('audio-first-zero-duration', `WAV 有效采样帧为 0：${wavPath}`);
    const sr = BigInt(fmt.sampleRate);
    const msBig = (2n * sampleFrames * 1000n + sr) / (2n * sr);
    if (msBig <= 0n || msBig > MAX_SAFE_BIGINT) {
      failAudioFirst('audio-first-zero-duration', `WAV 实测时长不合法（${msBig.toString()} ms）：${wavPath}`);
    }
    return Number(msBig);
  } finally {
    fs.closeSync(fd);
  }
}

/** 采集 --audio-first 实测音频并执行 BigInt 零漂移回填与 OTIO Clip.2 生成。 */
export function resolveAudioFirstPlan({ film, audio, fps, shots, width, height }) {
  if (!Array.isArray(shots) || !shots.length) {
    failAudioFirst('audio-first-no-shots', '--audio-first 需要至少一个镜头');
  }
  const baseDir = film.pathBase || film.dir;
  const knownIds = new Set();
  for (const s of shots) {
    if (!isValidShotId(s?.id)) {
      failAudioFirst('audio-first-invalid-shot-id', `镜头标识不合法：${String(s?.id)}`, 'shot_id 必须满足 ^[A-Za-z][A-Za-z0-9_-]*$（<=64 字符）且非保留键');
    }
    knownIds.add(s.id);
  }
  const shotWavMap = new Map();
  const rawAudioShots = film.raw?.audio?.shots;
  if (rawAudioShots !== undefined) {
    if (!rawAudioShots || typeof rawAudioShots !== 'object' || Array.isArray(rawAudioShots)) {
      failAudioFirst('audio-first-invalid-config', 'film.json 的 audio.shots 必须是 { [shot_id]: wavPath } 对象');
    }
    for (const [sid, rawPath] of Object.entries(rawAudioShots)) {
      if (!knownIds.has(sid)) failAudioFirst('audio-first-unknown-shot', `audio.shots 包含未知镜头标识：${sid}`);
      shotWavMap.set(sid, resolveContainedAudioPath(baseDir, rawPath, `镜头 ${sid} 的音频`));
    }
  }
  if (Array.isArray(film.raw?.shots)) {
    for (let i = 0; i < film.raw.shots.length; i++) {
      const rs = film.raw.shots[i];
      const sid = shots[i]?.id;
      if (!rs || !sid || rs.audio === undefined) continue;
      const rawPath = typeof rs.audio === 'string' ? rs.audio : (rs.audio && typeof rs.audio === 'object' ? rs.audio.wav ?? rs.audio.path : null);
      if (rawPath !== null && rawPath !== undefined) {
        shotWavMap.set(sid, resolveContainedAudioPath(baseDir, rawPath, `镜头 ${sid} 的音频`));
      }
    }
  }
  if (shotWavMap.size === 0 && audio?.mode === 'wav' && audio.path) {
    if (shots.length === 1) {
      const wavAbs = audio.override ? path.resolve(audio.path) : resolveContainedAudioPath(baseDir, path.relative(baseDir, audio.path), 'audio.wav');
      shotWavMap.set(shots[0].id, wavAbs);
    } else {
      failAudioFirst('audio-first-multi-shot-wav', `多镜头作品（${shots.length} 镜）启用 --audio-first 需为镜头声明 WAV（shots[i].audio 或 audio.shots）`);
    }
  }
  if (shotWavMap.size === 0) {
    failAudioFirst('audio-first-no-audio', '启用 --audio-first 但未找到任何可探测的 WAV 音频（需在 shots[i].audio、audio.shots 或单镜头 audio.wav 中提供）');
  }
  const measured = {};
  for (const [sid, wavPath] of shotWavMap.entries()) {
    measured[sid] = probeWavDurationMs(wavPath);
  }
  const fpsStr = `${fps}/1`;
  const result = invokeOtioBackfill({
    id: film.id,
    fps: fpsStr,
    size: [width, height],
    measured,
    shots,
  });
  const changes = [`Audio-First 回填 ${result.audio_backfill_otio_patch.length} 镜（总帧数 ${film.frameCount} → ${result.frames}）`];
  return {
    measured,
    shots: result.shots,
    frames: result.frames,
    audio_backfill_otio_patch: result.audio_backfill_otio_patch,
    otio: result.otio,
    changes,
  };
}

export function writeAudioFirstOtio(runDir, otio) {
  const file = path.join(runDir, OTIO_FILENAME);
  atomicWriteFileSync(file, `${JSON.stringify(otio, null, 2)}\n`, { encoding: 'utf8' });
  return { path: file, rel: rel(file), sha256: sha256File(file) };
}
