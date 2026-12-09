// 北冥仓库 · 改动文件静态检查门禁的路径归一化（tools/repo-check/lint-changed.mjs 与其回归单测共用）。
// 两侧对称规范化：cwd 与检查器回报的路径都可能经软链，统一 realpath 后再算相对路径；
// 目标不存在时退回「父目录 realpath + 文件名」，仍解析不了才原样返回。
import fs from 'node:fs';
import path from 'node:path';

export function realpathWithFallback(target) {
  try { return fs.realpathSync(target); } catch {
    try { return path.join(fs.realpathSync(path.dirname(target)), path.basename(target)); } catch { return target; }
  }
}

/** 把检查器回报的文件路径归一成相对 realCwd 的 POSIX 风格路径（realCwd 由调用方在循环外缓存一次）。 */
export function relativeReportPath(realCwd, runCwd, file) {
  return path.relative(realCwd, realpathWithFallback(path.resolve(runCwd, file))).replaceAll('\\', '/');
}
