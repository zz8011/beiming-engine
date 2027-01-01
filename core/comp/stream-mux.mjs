// PERF-03：零中间落盘的流式封装。
// 帧字节直接写进一个长驻 FFmpeg 的 stdin（-f rawvideo），整片只起一次进程；
// 背压靠 stdin 的 drain 事件，不做轮询、不加缓冲层。
// 子进程提前退出时 stdin 会抛 EPIPE：这里统一收进 failure，由 write/finish/abort 显式拒绝，绝不进程级崩溃。
import { spawn } from 'node:child_process';
import { badArgument } from './errors.mjs';

// 每种像素格式的真实每像素字节数与色度下采样步长（yuv420p 要求宽高都是偶数）
const PIXEL_FORMATS = {
  rgba: { bytesPerPixel: 4, align: 1 },
  rgb24: { bytesPerPixel: 3, align: 1 },
  gbrpf32le: { bytesPerPixel: 12, align: 1 },
  yuv420p: { bytesPerPixel: 1.5, align: 2 },
};

/** rawvideo 输入参数（不含编码与输出） */
export function rawVideoInputArgs({ width, height, fps, pixFmt = 'yuv420p' }) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw badArgument(`帧尺寸必须是正整数，给的是 ${width}x${height}`);
  }
  const fmt = PIXEL_FORMATS[pixFmt];
  if (!fmt) throw badArgument(`不认识的像素格式 ${pixFmt}（只收 ${Object.keys(PIXEL_FORMATS).join('、')}）`);
  if (width % fmt.align !== 0 || height % fmt.align !== 0) {
    throw badArgument(`${pixFmt} 要求宽高都是 ${fmt.align} 的整数倍，给的是 ${width}x${height}`);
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
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw badArgument('timeoutMs 必须是 1..2147483647 的整数');
  const input = rawVideoInputArgs({ width, height, fps, pixFmt });
  const frameBytes = width * height * PIXEL_FORMATS[pixFmt].bytesPerPixel;
  const child = spawn(ffmpeg, [...input, ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  let failure = null;
  let timer = null;
  let accepting = true;
  const closed = new Promise((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', (e) => { failure ??= e; resolve({ code: null, signal: null }); });
  });
  // 子进程先退出时写 stdin 会异步抛 EPIPE / ERR_STREAM_DESTROYED，必须挂处理器，否则整进程崩
  child.stdin.on('error', (e) => { failure ??= e; });
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { failure ??= new Error(`流式封装超过 ${timeoutMs} 毫秒没有结束，已终止`); child.kill('SIGKILL'); }, timeoutMs);
    timer.unref?.();
  };
  arm();
  child.stderr.on('data', (d) => { stderr = `${stderr}${d}`.slice(-8192); });

  const write = (bytes) => new Promise((resolve, reject) => {
    if (!accepting) return reject(badArgument('流式封装已结束写入'));
    if (failure) return reject(failure);
    if (bytes?.byteLength !== frameBytes) {
      return reject(badArgument(`一帧 ${pixFmt} ${width}x${height} 要 ${frameBytes} 字节，给的是 ${bytes?.byteLength}`));
    }
    arm();
    child.stdin.write(bytes, (err) => (err ? reject(failure ?? err) : resolve()));
  });

  return {
    frameBytes,
    write,
    async finish() {
      accepting = false;
      child.stdin.end();
      const { code, signal } = await closed;
      clearTimeout(timer);
      if (failure) throw failure;
      if (code !== 0) throw new Error(`流式封装失败：ffmpeg 退出码 ${code ?? signal}：${stderr.trim().split('\n').slice(-3).join(' | ')}`);
      return code;
    },
    async abort(reason) {
      accepting = false;
      failure ??= reason ?? new Error('流式封装已中止');
      clearTimeout(timer);
      if (child.pid) child.kill('SIGKILL');   // 没启动起来时没有进程号，叫停会停掉自己这一整组进程
      await closed;
    },
  };
}
