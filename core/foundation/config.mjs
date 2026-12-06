// 新架构唯一允许直接读取环境变量的入口：core/* 与 packages/* 其它源码禁止直读 process.env。
import process from 'node:process';

/** FFmpeg 可执行文件路径（可由 FFMPEG 环境变量覆盖，否则在 PATH 中找 ffmpeg）。 */
export const ffmpegPath = (process.env.FFMPEG || '').trim() || 'ffmpeg';
