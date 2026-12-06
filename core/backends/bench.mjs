// 1080p 二进制帧通道微基准：发送方跑在独立 worker 线程（模拟浏览器是独立进程/核），接收方在主线程，
// 两端经真实 127.0.0.1 WebSocket 逐帧收发 1920×1080 RGBA8，回 ACK 前逐块验盐，测量窗口内四帧再核对 SHA-256。
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';
import { startFrameHttpServer } from './page/http-server.mjs';
import { createFramePacket } from './frame-packet.mjs';
import { CHUNK_BYTES } from './page/frame-wire.mjs';

const WIDTH = 1920;
const HEIGHT = 1080;
const BYTES = WIDTH * HEIGHT * 4;
const LIMIT_MS = 1.5;
const WARMUP = 30;
const SAMPLES = 40;
const SEED = 31;
// 接收端按 64KB 的块把数据拷进缓冲：每个块的第一个字节都按盐和偏移核一次，哪一块没被新数据盖住当场露出来
const CHUNK = 64 * 1024;
// 除块边界外再按固定步长抽这些位置核对填充值
const PROBES = 4096;
const PROBE_STEP = 51749;
// 分布在测量窗口里的四帧做整帧 SHA-256。
const RETAIN = 4;

const saltOf = (frame) => (frame * 97 + 11) & 0xff;
const probeAt = (k) => {
  let at = (k * PROBE_STEP) % BYTES;
  if (at % CHUNK < 32) at += 32;
  else if (at % CHUNK >= CHUNK - 32) at -= 32;
  return at;
};
function base(out) {
  for (let i = 0; i < out.length; i++) out[i] = (i * SEED) & 0xff;
}
function salt(out, frame) {
  const s = saltOf(frame);
  for (let at = 0; at < out.length; at += CHUNK) {
    const end = Math.min(at + CHUNK, out.length);
    for (let k = 0; k < 16; k++) { out[at + k] = (s + k) & 0xff; out[end - 1 - k] = (s * 31 + 7 + k) & 0xff; }
  }
  for (let k = 1; k <= PROBES; k++) out[probeAt(k)] = (s * 13 + k) & 0xff;
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** 到达时核对每块首尾与抽样像素 */
function intact(data, frame) {
  if (data.length !== BYTES) return false;
  const s = saltOf(frame);
  for (let at = 0; at < BYTES; at += CHUNK) {
    const end = Math.min(at + CHUNK, BYTES);
    for (let k = 0; k < 16; k++) {
      if (data[at + k] !== ((s + k) & 0xff) || data[end - 1 - k] !== ((s * 31 + 7 + k) & 0xff)) return false;
    }
  }
  for (let k = 1; k <= PROBES; k++) if (data[probeAt(k)] !== ((s * 13 + k) & 0xff)) return false;
  return true;
}

const corrupt = [];
const retained = [];
let arrived = 0;
const useNative = !process.argv.includes('--node-http');
const expected = new Uint8Array(BYTES);
base(expected);
function onFrame({ id }) {
  const frame = arrived++;
  if (id !== ids[frame]) throw new Error(`帧序不符：${id}/${frame}`);
  const data = channel.take(id, 'color');
  channel.drop(id);
  if (!intact(data, frame)) corrupt.push(frame);
  if (frame >= WARMUP && (frame - WARMUP + 1) % (SAMPLES / RETAIN) === 0) {
    salt(expected, frame);
    if (digest(data) !== digest(expected)) corrupt.push(frame);
    retained.push({ frame, data });
  } else channel.release(data);
}
const channel = createBinaryFrameChannel({ poolSizes: [BYTES], maskedPool: !useNative, onFrame });
const server = await startFrameHttpServer(channel, undefined, { useNative });

const ids = Array.from({ length: WARMUP + SAMPLES }, () => channel.newId());
const stride = Number(process.argv.find(arg => arg.startsWith('--chunk-kib='))?.slice(12) ?? CHUNK_BYTES / 1024) * 1024;
if (![256, 512, 1024].includes(stride / 1024)) throw new Error('非法分块大小');
const worker = new Worker(new URL('./bench-sender.mjs', import.meta.url), {
  workerData: { wsUrl: server.wsUrl, ids, bytes: BYTES, warmup: WARMUP, seed: SEED, chunk: CHUNK, probes: PROBES, probeStep: PROBE_STEP, stride },
});
const { samples } = await new Promise((resolve, reject) => {
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', (code) => { if (code !== 0) reject(new Error(`bench 发送线程异常退出（code ${code}）`)); });
});
await worker.terminate();

// 每一帧都必须真的到过通道：到达次序就是帧号，少一帧直接让基准失败
if (arrived !== ids.length) throw new Error(`只收到 ${arrived}/${ids.length} 帧`);
const sorted = [...samples].sort((a, b) => a - b);
const medianMs = sorted[Math.floor(sorted.length / 2)];
const packet = createFramePacket({ frame: 0, width: WIDTH, height: HEIGHT, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(retained.at(-1).data) });
const result = {
  transport: server.transport,
  chunkBytes: stride,
  width: WIDTH,
  height: HEIGHT,
  bytes: BYTES,
  samples: SAMPLES,
  medianMs,
  minMs: sorted[0],
  maxMs: sorted.at(-1),
  limitMs: LIMIT_MS,
  verifiedFrames: arrived,
  sha256Frames: retained.length,
  corruptFrames: [...new Set(corrupt)],
  sha256Matches: corrupt.length === 0,
  framePacketBytes: packet.pixels.byteLength,
};
console.log(JSON.stringify(result, null, 2));
await server.close();
if (!result.sha256Matches || medianMs > LIMIT_MS) process.exitCode = 1;
