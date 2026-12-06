// PERF-03：零中间落盘的流式封装。
// 帧字节直接写进一个长驻 FFmpeg 的 stdin（-f rawvideo），整片只起一次进程；
// 背压靠 stdin 的 drain 事件，不做轮询、不加缓冲层。
import { spawn } from 'node:child_process';
import { badArgument } from './errors.mjs';

/** rawvideo 输入参数（不含编码与输出） */
export function rawVideoInputArgs({ width, height, fps, pixFmt = 'yuv420p' }) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw badArgument(`帧尺寸必须是正整数，给的是 ${width}x${height}`);
  }
  if (typeof fps !== 'string' || !/^[1-9][0-9]*\/[1-9][0-9]*$/.test(fps)) throw badArgument(`帧率要写成 "分子/分母"，给的是 ${fps}`);
  return ['-hide_banner', '-nostdin', '-v', 'error', '-f', 'rawvideo', '-pixel_format', pixFmt,
    '-video_size', `${width}x${height}`, '-framerate', fps, '-i', 'pipe:0'];
}

/**
 * 起一条长驻的 rawvideo → 编码输出管道。
 * opts：{ ffmpeg, width, height, fps, pixFmt?, args（编码与输出参数，数组）, timeoutMs? }
 * 返回 { write(bytes): Promise<void>, finish(): Promise<number>, abort(reason?): Promise<void>, frameBytes }
 */
export function openRawVideoMux(opts) {
  const { ffmpeg, width, height, fps, pixFmt = 'yuv420p', args = [], timeoutMs = 600000 } = opts ?? {};
  if (typeof ffmpeg !== 'string' || ffmpeg.length === 0) throw badArgument('openRawVideoMux 需要 ffmpeg 可执行路径');
  if (!Array.isArray(args)) throw badArgument('args 必须是字符串数组');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw badArgument('timeoutMs 必须是有限正整数');
  const input = rawVideoInputArgs({ width, height, fps, pixFmt });
  const child = spawn(ffmpeg, [...input, ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  let failure = null;
  let timer = null;
  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', (e) => { failure ??= e; resolve({ code: null, signal: null }); });
  });
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { failure ??= new Error(`流式封装超过 ${timeoutMs} 毫秒没有结束，已终止`); child.kill('SIGKILL'); }, timeoutMs);
    timer.unref?.();
  };
  arm();
  child.stderr.on('data', (d) => { stderr = `${stderr}${d}`.slice(-8192); });

  const write = (bytes) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    arm();
    child.stdin.write(bytes, (err) => (err ? reject(err) : resolve()));
  });

  return {
    frameBytes: width * height * (pixFmt === 'rgba' ? 4 : pixFmt === 'rgb24' ? 3 : 1.5),
    write,
    async finish() {
      child.stdin.end();
      const { code, signal } = await closed;
      if (timer) clearTimeout(timer);
      if (failure) throw failure;
      if (code !== 0) throw new Error(`流式封装失败：ffmpeg 退出码 ${code ?? signal}：${stderr.trim().split('\n').slice(-3).join(' | ')}`);
      return code;
    },
    async abort(reason) {
      failure ??= reason ?? new Error('流式封装已中止');
      if (timer) clearTimeout(timer);
      child.kill('SIGKILL');
      await closed;
    },
  };
}
