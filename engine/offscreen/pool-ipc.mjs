// 常驻离屏进程池的单个工作进程。runPoolIpc(args, gpuOptions) 按行串行处理 stdin 请求，直到 shutdown 或 EOF。
// stdout 仅供 JSON 响应，作品诊断转到 stderr。--film-root 允许执行该目录的作品代码，只能由启动方指定可信目录。
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';
import { sha256File } from '../../tools/qa/lib/probe.mjs';
import { setFilmFps } from '../core/clock.js';
import { createGpuRuntime, MAX_LINE_BYTES } from './daemon.mjs';
import {
  CHUNK_ENCODER_CHOICES, chunkEncoderStatus, chunkTimescale, ffmpegEncoderName, resolveChunkEncoder, startEncoder, verifyMp4Chunk,
} from './encode.mjs';
import { renderFrameList } from './frames.mjs';

const INVALID = 'contract.invalid-plan';
const UNSUPPORTED = 'contract.unsupported-backend';
const ENCODE_FAILED = 'worker.chunk-encode-failed';
const RENDER_FAILED = 'worker.render-failed';
const ABORTED = 'worker.aborted';
const DEFAULT_FILMS = fileURLToPath(new URL('../../films/', import.meta.url));
const fail = (message, code = INVALID) => { throw Object.assign(new Error(message), { code }); };
const positiveInt = value => Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff;

function checkedPath(value, root) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || value.split(/[\\/]/).includes('..')) {
    fail('路径必须为绝对路径，且不得包含 NUL 或 ..');
  }
  const full = path.resolve(value);
  if (root) {
    const rel = path.relative(root, full);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) fail('路径越出受控根目录');
  }
  for (let current = full; current !== path.dirname(current); current = path.dirname(current)) {
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) fail('路径不得经过符号链接');
  }
  return full;
}

function renderPlan(request, { filmRoot, outRoot }) {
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
  const timescale = chunkTimescale(fps, encode?.timescale);
  const filmDir = checkedPath(request.filmDir, filmRoot);
  const file = checkedPath(path.join(filmDir, 'offscreen.mjs'), filmRoot);
  const out = checkedPath(request.outPath, outRoot);
  const existing = fs.lstatSync(out, { throwIfNoEntry: false });
  if (out === file || out === outRoot || /[\\/]$/.test(request.outPath) || (existing && !existing.isFile())) fail('outPath 必须指向独立的输出文件');
  if (!outRoot && !/\.(mp4|yuv|i420|yuv420p|raw)$/i.test(out)) fail('非标准媒体扩展名需要指定 --out-root');
  if (!fs.statSync(filmDir, { throwIfNoEntry: false })?.isDirectory()) fail('filmDir 不存在');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) fail('作品缺少 offscreen.mjs', UNSUPPORTED);
  return { file, out, width, height, fps, startFrame, endFrame, shardFrames, timescale, query: new URLSearchParams({ shotId }).toString() };
}

function* frameNumbers({ startFrame, endFrame }) {
  for (let frame = startFrame; frame < endFrame; frame++) yield frame;
}

async function renderI420({ params, host, work }) {
  setFilmFps(params.fps);
  await renderFrameList({
    host, work, frames: frameNumbers(params), format: 'yuv420p', signal: params.signal, onFrame: params.onFrame,
  });
}

async function render(runtime, request, plan, options, signal) {
  const started = process.hrtime.bigint();
  const { width, height, fps, shardFrames, timescale, out } = plan;
  const mp4 = request.outputMode === 'mp4_chunk';
  const encoder = mp4 ? await resolveChunkEncoder({ width, height, encoder: options.encoder }) : null;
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
      sink = startEncoder({ width, height, fps, out: partial, encoder, shardFrames, timescale, signal });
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
      } catch (error) { fail(error.message, ENCODE_FAILED); }
    } else {
      await handle.close();
    }
    const bytes = fs.statSync(partial).size;
    if (!mp4 && bytes !== shardFrames * frameBytes) fail('I420 输出字节数错误', RENDER_FAILED);
    const sha256 = await sha256File(partial);
    signal.throwIfAborted();
    checkedPath(out, options.outRoot);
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
    await handle.close();
    fs.rmSync(partial, { force: true });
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
  const { values } = parseArgs({ args, options: {
    'film-root': { type: 'string', default: DEFAULT_FILMS },
    'out-root': { type: 'string' },
    encoder: { type: 'string', default: 'auto' },
  } });
  const filmRoot = checkedPath(values['film-root']);
  const outRoot = values['out-root'] === undefined ? null : checkedPath(values['out-root']);
  const options = { filmRoot, outRoot, encoder: values.encoder };
  if (!CHUNK_ENCODER_CHOICES.includes(options.encoder)) fail(`--encoder 只能是 ${CHUNK_ENCODER_CHOICES.join('、')}`);
  const runtime = createGpuRuntime({ ...gpuOptions, workRoot: filmRoot, execJobFn: renderI420 });
  const controller = new AbortController();
  const stop = () => {
    controller.abort();
    process.stdin.destroy();
  };
  const write = process.stdout.write;
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdout.on('error', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    for await (const line of lines(process.stdin)) {
      const response = await respond(line, runtime, options, controller.signal);
      await new Promise((resolve, reject) => {
        write.call(process.stdout, `${JSON.stringify(response)}\n`, error => error ? reject(error) : resolve());
      });
      if (response.stopping || controller.signal.aborted) break;
    }
  } finally {
    await runtime.dispose();
    process.stdout.write = write;
    process.stdout.off('error', stop);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
