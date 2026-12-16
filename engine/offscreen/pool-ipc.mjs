// 常驻离屏进程池的单个工作进程。runPoolIpc(args, gpuOptions) 按行串行处理 stdin 请求，直到 shutdown 或 EOF。
// stdout 仅供 JSON 响应，作品诊断转到 stderr。--film-root 允许执行该目录的作品代码，只能由启动方指定可信目录。
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';
import { usageError } from '../../core/foundation/cli.mjs';
import { sha256File } from '../../core/foundation/media-probe.mjs';
import { createGpuRuntime, registerTrustedWorkRoot, MAX_LINE_BYTES } from './daemon.mjs';
import {
  CHUNK_ENCODER_CHOICES, chunkEncoderStatus, chunkTimescale, ffmpegEncoderName, resolveChunkEncoder, startEncoder, verifyMp4Chunk,
} from './encode.mjs';
import { renderFrameList } from './frames.mjs';

const INVALID = 'contract.invalid-plan';
const UNSUPPORTED = 'contract.unsupported-backend';
const ENCODE_FAILED = 'worker.chunk-encode-failed';
const RENDER_FAILED = 'worker.render-failed';
const ABORTED = 'worker.aborted';
const WRITE_TIMEOUT_MS = 30_000;
const DEFAULT_FILMS = fileURLToPath(new URL('../../films/', import.meta.url));
const fail = (message, code = INVALID) => { throw Object.assign(new Error(message), { code }); };
const positiveInt = value => Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;

const UNC_OR_DEVICE_RE = /^[\\/]{2}/;
const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WIN_DRIVE_REL_RE = /^[a-zA-Z]:(?![\\/])/;

export function absolutePath(value, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (
    typeof value !== 'string'
    || value.includes('\0')
    || UNC_OR_DEVICE_RE.test(value)
    || WIN_DRIVE_REL_RE.test(value)
    || (platform === 'win32' ? !WIN_DRIVE_ABS_RE.test(value) : !pathApi.isAbsolute(value))
    || value.split(/[\\/]/).includes('..')
  ) {
    fail('路径必须为绝对路径，且不得包含 NUL、..、Windows 盘符相对路径或 UNC 路径');
  }
  return platform === process.platform ? path.resolve(value) : pathApi.resolve(value);
}

function trustedRoot(value, output = false) {
  const raw = absolutePath(value ?? path.join(tmpdir(), 'beiming-offscreen-out'));
  if (output) fs.mkdirSync(raw, { recursive: true, mode: 0o700 });
  if (value === undefined) {
    const info = fs.lstatSync(raw);
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
      fail('默认输出根必须是当前用户专属目录');
    }
  }
  const real = fs.realpathSync(raw);
  if (!fs.statSync(real).isDirectory()) fail('根路径必须是目录');
  return { raw, real, implicit: value === undefined };
}

const contained = rel => rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

function checkedPath(value, root) {
  const full = absolutePath(value);
  const rel = [root.raw, root.real].map(prefix => path.relative(prefix, full)).find(contained);
  if (rel === undefined) fail(root.implicit ? '路径越出默认输出根，请在启动时指定 --out-root' : '路径越出受控根目录');
  let current = root.real;
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) fail('路径不得经过符号链接');
  }
  return current;
}

const folded = value => value.normalize('NFC').toLowerCase();

function checkedOutput(value, { outRoot, filmRoot }, file) {
  const out = checkedPath(value, outRoot);
  const existing = fs.lstatSync(out, { bigint: true, throwIfNoEntry: false });
  if (out === outRoot.real || /[\\/]$/.test(value) || (existing && !existing.isFile())) fail('outPath 必须指向独立的输出文件');
  if (outRoot.implicit && !/\.(mp4|yuv|i420|yuv420p|raw)$/i.test(out)) fail('非标准媒体扩展名需要指定 --out-root');
  if (contained(path.relative(folded(path.dirname(file)), folded(out)))) fail('禁止写入作品目录');
  for (let dir = path.dirname(out); contained(path.relative(filmRoot.real, dir)); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'offscreen.mjs'))) fail('禁止写入作品目录');
    if (!path.relative(filmRoot.real, dir)) break;
  }
  if (existing) {
    const source = fs.statSync(file, { bigint: true });
    if ((existing.dev === source.dev && existing.ino === source.ino) || existing.nlink > 1n) fail('输出文件不得与源码共用文件身份');
  }
  return out;
}

function renderPlan(request, options) {
  const { filmRoot } = options;
  const { op, shotId, startFrame, endFrame, width, height, fps, outputMode, encode } = request;
  const shardFrames = endFrame - startFrame;
  if (typeof shotId !== 'string' || !shotId.trim() || shotId.includes('\0')) fail('shotId 必须是非空字符串');
  if (!Number.isSafeInteger(startFrame) || startFrame < 0 || !Number.isSafeInteger(endFrame) ||
      !positiveInt(shardFrames) || (op === 'render_frame' && shardFrames !== 1)) fail('帧区间非法，render_frame 只能渲染一帧');
  if (!positiveInt(width) || !positiveInt(height) || width % 2 || height % 2 || !positiveInt(fps)) fail('需要偶数宽高和正整数 fps');
  if (!['mp4_chunk', 'yuv420p_file'].includes(outputMode)) fail('不支持的 outputMode');
  if (outputMode === 'mp4_chunk' || encode !== undefined) {
    if (encode?.codec !== 'h264' || encode.pixFmt !== 'yuv420p' || encode.bf !== 0) fail('分段必须为 h264、yuv420p、bf=0');
    if (encode.gop !== undefined && !positiveInt(encode.gop)) fail('gop 必须为正整数');
  }
  const gop = encode?.gop;
  const timescale = chunkTimescale(fps, encode?.timescale);
  const filmDir = checkedPath(request.filmDir, filmRoot);
  const file = checkedPath(path.join(filmDir, 'offscreen.mjs'), filmRoot);
  if (!fs.statSync(filmDir, { throwIfNoEntry: false })?.isDirectory()) fail('filmDir 不存在');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) fail('作品缺少 offscreen.mjs', UNSUPPORTED);
  const out = checkedOutput(request.outPath, options, file);
  return { file, out, width, height, fps, startFrame, endFrame, shardFrames, gop, timescale, query: new URLSearchParams({ shotId }).toString() };
}

function* frameNumbers({ startFrame, endFrame }) {
  for (let frame = startFrame; frame < endFrame; frame++) yield frame;
}

async function renderI420({ params, host, work }) {
  await renderFrameList({
    host, work, frames: frameNumbers(params), format: 'yuv420p', signal: params.signal, onFrame: params.onFrame,
  });
}

async function render(runtime, request, plan, options, signal) {
  const started = process.hrtime.bigint();
  const { width, height, fps, shardFrames, gop, timescale, out } = plan;
  const mp4 = request.outputMode === 'mp4_chunk';
  const encoder = mp4 ? await resolveChunkEncoder({ width, height, encoder: options.encoder, signal }) : null;
  signal.throwIfAborted();
  const dir = path.dirname(out);
  const partial = path.join(dir, `.${randomUUID()}.partial`);
  fs.mkdirSync(dir, { recursive: true });
  checkedPath(dir, options.outRoot);
  const handle = await fs.promises.open(partial, 'wx', 0o600);
  let sink;
  try {
    if (mp4) {
      await handle.close();
      sink = startEncoder({ width, height, fps, out: partial, encoder, shardFrames, gop, timescale, signal });
    }
    const frameBytes = width * height * 3 / 2;
    const onFrame = async (frame, pixels) => {
      if (pixels.byteLength !== frameBytes) fail(`第 ${frame} 帧 I420 字节数错误`, RENDER_FAILED);
      if (sink) await sink.write(pixels);
      else await handle.writeFile(pixels);
    };
    await runtime.execute(request.op, { ...plan, onFrame, signal });
    if (mp4) {
      try {
        await sink.finish();
        await verifyMp4Chunk(partial, { ...plan, signal });
      } catch (error) {
        if (signal.aborted || error.name === 'AbortError') throw error;
        fail(error.message, ENCODE_FAILED);
      }
    } else {
      await handle.close();
    }
    const bytes = fs.statSync(partial).size;
    if (!mp4 && bytes !== shardFrames * frameBytes) fail('I420 输出字节数错误', RENDER_FAILED);
    const sha256 = await sha256File(partial);
    signal.throwIfAborted();
    checkedOutput(out, options, plan.file);
    fs.renameSync(partial, out);
    return {
      mode: request.outputMode, outPath: request.outPath, sha256, bytes, frames: shardFrames, fps, width, height, pixFmt: 'yuv420p',
      ...(mp4 ? { codec: 'h264', encoder: ffmpegEncoderName(encoder), container: 'mp4', timescale } : {}),
      elapsedMs: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
    };
  } catch (error) {
    await sink?.abort();
    throw error;
  } finally {
    try { await handle.close(); } catch (error) { console.error('关闭临时文件失败', error.message); }
    try { fs.rmSync(partial, { force: true }); } catch (error) { console.error('删除临时文件失败', error.message); }
  }
}

async function* lines(input) {
  const buffer = Buffer.allocUnsafe(MAX_LINE_BYTES);
  let length = 0;
  for await (const chunk of input) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const size = end - offset;
      if (length + size <= MAX_LINE_BYTES) chunk.copy(buffer, length, offset, end);
      length += size;
      if (newline < 0) break;
      yield length > MAX_LINE_BYTES ? null : buffer.subarray(0, length);
      length = 0;
      offset = end + 1;
    }
  }
  if (length) yield length > MAX_LINE_BYTES ? null : buffer.subarray(0, length);
}

const decoder = new TextDecoder('utf-8', { fatal: true });

async function respond(line, runtime, options, signal) {
  let id = null;
  let code = INVALID;
  try {
    if (!line) fail('请求超过 4 MiB');
    const request = JSON.parse(decoder.decode(line));
    if (typeof request?.id !== 'string' || !request.id.trim()) fail('id 必须是非空字符串');
    id = request.id;
    if (request.op === 'shutdown') return { id, ok: true, stopping: true };
    if (request.op === 'ping') {
      return { id, ok: true, op: 'ping', runtime: runtime.stats(), encoders: await chunkEncoderStatus() };
    }
    if (!['render_shard', 'render_frame'].includes(request.op)) fail('未知 op');
    const plan = renderPlan(request, options);
    code = RENDER_FAILED;
    return { id, ok: true, ...await render(runtime, request, plan, options, signal) };
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError') code = ABORTED;
    else if (['env.offscreen-deps', 'env.webgpu-unavailable', UNSUPPORTED].includes(error?.code)) code = UNSUPPORTED;
    else if (['failure.ffmpeg', 'env.ffmpeg', ENCODE_FAILED].includes(error?.code)) code = ENCODE_FAILED;
    else if ([INVALID, 'usage.bad-value', 'usage.work-outside-repo'].includes(error?.code)) code = INVALID;
    return { id, ok: false, code, message: String(error?.message ?? error).slice(0, 1000) };
  }
}

export async function runPoolIpc(args = process.argv.slice(3), gpuOptions = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      'film-root': { type: 'string', default: DEFAULT_FILMS },
      'out-root': { type: 'string' },
      encoder: { type: 'string', default: 'auto' },
    } }));
  } catch (error) {
    throw usageError('bad-value', error.message, '用法：node engine/offscreen/cli.mjs pool-ipc [--film-root <作品根目录>] [--out-root <输出根目录>] [--encoder <名字>]');
  }
  let filmRoot, outRoot;
  try {
    filmRoot = trustedRoot(values['film-root']);
    outRoot = trustedRoot(values['out-root'], true);
  } catch (error) {
    if (error?.code === INVALID) throw usageError('bad-value', error.message, '请传入合法的绝对目录路径');
    throw error;
  }
  const options = { filmRoot, outRoot, encoder: values.encoder };
  if (!CHUNK_ENCODER_CHOICES.includes(options.encoder)) {
    throw usageError('bad-value', `--encoder 只能是 ${CHUNK_ENCODER_CHOICES.join('、')}`, null);
  }
  registerTrustedWorkRoot(filmRoot.real);   // 先登记再建运行时：仓库外作品根的本地相对子模块也要透传 ?v，换 fps 等参数重新加载时不留陈旧模块缓存
  const runtime = createGpuRuntime({ ...gpuOptions, workRoot: filmRoot.real, execJobFn: renderI420 });
  const controller = new AbortController();
  let unblockWrite;
  let stoppedBySignal = false;
  const onStdinError = () => {};
  const stop = () => {
    controller.abort();
    process.stdin.destroy();
    unblockWrite?.();
  };
  const onSignal = () => {
    stoppedBySignal = true;
    stop();
  };
  const write = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdin.on('error', onStdinError);
  process.stdout.on('error', stop);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    for await (const line of lines(process.stdin)) {
      const response = await respond(line, runtime, options, controller.signal);
      if (controller.signal.aborted) break;
      const timeout = setTimeout(stop, WRITE_TIMEOUT_MS);
      try {
        await new Promise(resolve => {
          unblockWrite = resolve;
          write.call(process.stdout, `${JSON.stringify(response)}\n`, error => {
            unblockWrite = null;
            if (error) stop();
            resolve();
          });
        });
      } finally {
        clearTimeout(timeout);
      }
      if (response.stopping || controller.signal.aborted) break;
    }
  } catch (error) {
    const abortedStream = error?.code === 'ERR_STREAM_PREMATURE_CLOSE' || error?.code === 'ABORT_ERR' || error?.name === 'AbortError';
    if (!controller.signal.aborted || !abortedStream) throw error;
  } finally {
    await runtime.dispose();
    process.stdout.write = write;
    process.stdin.off('error', onStdinError);
    process.stdout.off('error', stop);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  if (stoppedBySignal) process.exitCode = 0;
  if (unblockWrite) process.exit(process.exitCode ?? 0);
}
