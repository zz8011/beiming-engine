// 北冥引擎 · 硬件编码器探测：只给显式 codecMode='fast' 的预览路径用，终渲母带永远走确定性软件编码。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { ffmpegPath } from '../foundation/config.mjs';
import { badArgument } from './errors.mjs';

// 只认 H.264（与母带同 codec）。先后与 engine/offscreen/encode.mjs 的 HW_ENCODERS 一致，QSV 排在 VAAPI 之后。
// 不写死平台与显卡型号：只看 ffmpeg 自己报的清单，清单反映的是「这个 ffmpeg 编进了哪些编码器」。
export const HARDWARE_ENCODERS = Object.freeze(['h264_nvenc', 'h264_amf', 'h264_vaapi', 'h264_qsv', 'h264_videotoolbox']);

// -encoders 每行：6 位标志、编码器名、说明。图例行（如「 V..... = Video」）名字的位置是「=」，不在名字字符集里，自然落选。
const ENCODER_ROW = /^\s*[VAS][A-Za-z.]{5}\s+([A-Za-z0-9_]+)/gm;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;
const FAST = 'fast';
const NONE = Object.freeze([]);

/** 从 `ffmpeg -encoders` 的清单文本里挑出编进了的硬件编码器，按 HARDWARE_ENCODERS 的先后排序（纯函数）。 */
export function listHardwareEncoders(listing) {
  const listed = new Set([...String(listing ?? '').matchAll(ENCODER_ROW)].map((row) => row[1]));
  return HARDWARE_ENCODERS.filter((name) => listed.has(name));
}

/**
 * codecMode 算不算 fast 的唯一口径：去掉首尾空白、不分大小写，数组与 String 对象按字符串化后的值算。
 * render() 的硬拒与这里的放行共用它：守卫认定的集合必须盖住消费方认定的集合，否则 `['fast']` 这类值会从缝里漏过去。
 */
export function isFastCodecMode(value) {
  if (value === null || value === undefined) return false;
  try { return String(value).trim().toLowerCase() === FAST; } catch { return false; } // 转不成字符串的对象（如无原型的对象）算不上 fast
}

// 与 core/api/mux-codec.mjs 探测软件编码器用同一组参数与超时。参数走数组、不经 shell，路径里的空格与元字符不会被当成命令。
function execEncoders(cmd, args) {
  return spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 1 << 20, windowsHide: true });
}

// 只回传形如 ENOENT / ETIMEDOUT / SIGKILL 的符号码；别的字符串可能是本机路径，不往外带。
const safeCode = (code) => (typeof code === 'string' && SAFE_CODE.test(code) ? code : null);

/**
 * 探测预览路径可用的硬件 H.264 编码器。只有显式 codecMode='fast' 才探测，其余一律拒绝。
 * opts：{ codecMode, ffmpeg?（可执行文件，默认取 config.mjs 的 ffmpegPath，认 FFMPEG 环境变量）, exec?（注入 (cmd, args) => spawnSync 形状的结果，单测用） }
 * 返回冻结的 { encoder, candidates, reason, errorCode }，探测失败一律 encoder=null、reason 写明是哪一种，绝不猜成「有硬件编码器」：
 *   · reason=null：encoder 是清单里排最前的硬件编码器，candidates 按先后列全；
 *   · reason='no-hardware-encoder'：探测成功但清单里没有，调用方回落到自己的软件编码器（这里不替它断言软件编码器可用）；
 *   · reason='timeout' | 'exec-error' | 'nonzero-exit' | 'no-output'：探测本身没成。
 * 清单只说明 ffmpeg 编进了该编码器，不保证机器上真有对应硬件：调用方编码失败时仍要回落软件编码。结果不缓存，由调用方决定。
 */
export function probeHardwareEncoder(opts = {}) {
  const { codecMode, ffmpeg = ffmpegPath, exec = execEncoders } = opts ?? {};
  if (!isFastCodecMode(codecMode)) {
    throw badArgument(`硬件编码只给显式 codecMode='fast' 的预览路径用，收到的是 ${codecMode === undefined ? 'undefined' : typeof codecMode}`);
  }
  if (typeof ffmpeg !== 'string' || ffmpeg.trim().length === 0) throw badArgument('probeHardwareEncoder 需要 ffmpeg 可执行路径');
  if (typeof exec !== 'function') throw badArgument('exec 必须是 (cmd, args) => 子进程结果 的函数');
  const outcome = (reason, candidates, errorCode) => Object.freeze({ encoder: candidates[0] ?? null, candidates, reason, errorCode });
  let run;
  try { run = exec(ffmpeg, ['-hide_banner', '-encoders']); } catch (error) { run = { error }; }
  if (run?.error) return outcome(run.error.code === 'ETIMEDOUT' ? 'timeout' : 'exec-error', NONE, safeCode(run.error.code));
  if (run?.status !== 0) return outcome('nonzero-exit', NONE, safeCode(run?.signal));
  if (typeof run.stdout !== 'string') return outcome('no-output', NONE, null);
  const candidates = Object.freeze(listHardwareEncoders(run.stdout));
  return outcome(candidates.length ? null : 'no-hardware-encoder', candidates, null);
}
