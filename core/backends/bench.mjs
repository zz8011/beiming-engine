// 1080p 二进制帧通道微基准：发送方跑在独立 worker 线程（模拟浏览器是独立进程/核），接收方在主线程，
// 两端经真实 127.0.0.1 TCP loopback 上的持久 HTTP/1.1 连接逐帧收发 1920×1080 RGBA8，不用 SharedArrayBuffer 或内存捷径代替传输。
// 接收缓冲取自预先写过的池、核完就还池再复用（生产路径也是逐帧消费）；每帧的盐不同，到达时逐块核对记号，最近几帧另做 SHA-256。
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';
import { createFramePacket } from './frame-packet.mjs';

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
// 留下来做完整 SHA-256 的帧数：池里同一长度的缓冲最多两块，留四帧保证被核的帧都是池里复用过的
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

/** 到达时核对每块首尾与抽样像素；留下的帧稍后再独立生成整帧并做 SHA-256 */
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
const channel = createBinaryFrameChannel({
  poolSizes: [BYTES, BYTES],
  onFrame: ({ data }) => {
    const frame = arrived++;
    if (!intact(data, frame)) corrupt.push(frame);
    retained.push({ frame, data });
    if (retained.length > RETAIN) channel.release(retained.shift().data);
  },
});
const server = createServer({ highWaterMark: 1024 * 1024 }, async (req, res) => {
  if (await channel.handle(req, res)) return;
  res.writeHead(404).end();
});
server.on('connection', (socket) => socket.setNoDelay(true));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// 发送线程逐帧 POST 并自测每一帧从发出到 204 回来的毫秒数；帧 id 由主线程的通道签发
const ids = Array.from({ length: WARMUP + SAMPLES }, () => channel.newId());
const worker = new Worker(new URL('./bench-sender.mjs', import.meta.url), {
  workerData: { origin, ids, bytes: BYTES, warmup: WARMUP, seed: SEED, chunk: CHUNK, probes: PROBES, probeStep: PROBE_STEP },
});
const { samples } = await new Promise((resolve, reject) => {
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', (code) => { if (code !== 0) reject(new Error(`bench 发送线程异常退出（code ${code}）`)); });
});
await worker.terminate();

// 每一帧都必须真的到过通道：到达次序就是帧号，少一帧直接让基准失败
if (arrived !== ids.length) throw new Error(`只收到 ${arrived}/${ids.length} 帧`);
const expected = new Uint8Array(BYTES);
base(expected);
for (const { frame, data } of retained) {
  salt(expected, frame);
  if (digest(data) !== digest(expected)) corrupt.push(frame);
}
const sorted = [...samples].sort((a, b) => a - b);
const medianMs = sorted[Math.floor(sorted.length / 2)];
const packet = createFramePacket({ frame: 0, width: WIDTH, height: HEIGHT, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(retained.at(-1).data) });
const result = {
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
await new Promise((resolve) => server.close(resolve));
if (!result.sha256Matches || medianMs > LIMIT_MS) process.exitCode = 1;
