// 帧序列路径的纯函数：按帧号展开 %d / %Nd / %0Nd 占位符，以及文件名里占位符的合法性判定。
// 只做字符串运算，不碰文件系统，也不抛业务错误。
import { basename, dirname } from 'node:path';

/** 帧序列里第 i 个文件的路径：只替换文件名里的 %d / %Nd / %0Nd（统一零填充，与 FFmpeg image2 一致） */
export function framePath(pattern, index) {
  const sep = Math.max(pattern.lastIndexOf('/'), pattern.lastIndexOf('\\'));
  const dir = sep >= 0 ? pattern.slice(0, sep + 1) : '';
  const name = sep >= 0 ? pattern.slice(sep + 1) : pattern;
  return dir + name.replace(/%0?(\d*)d/, (_, width) => String(index).padStart(width ? Number(width) : 0, '0'));
}

/**
 * 文件名里是否恰好有一个合法的占位符（宽度不超过 255），目录部分不许带 %。
 * allowUnpadded 为真时收 %d 与 %0Nd（底图序列），否则只收带零填充的 %0Nd（叠加序列）。
 */
export function hasValidPattern(pattern, { allowUnpadded = false } = {}) {
  if (typeof pattern !== 'string' || pattern.includes('\0') || dirname(pattern).includes('%')) return false;
  const re = allowUnpadded ? /^[^%]*%(?:d|0([1-9]\d*)d)[^%]*$/ : /^[^%]*%0([1-9]\d*)d[^%]*$/;
  const m = re.exec(basename(pattern));
  if (!m) return false;
  return m[1] === undefined || Number(m[1]) <= 255;
}
