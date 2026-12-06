// 1080p 二进制帧通道微基准：发送方跑在独立 worker 线程（模拟浏览器是独立进程/核），接收方在主线程，
// 两端经真实 127.0.0.1 TCP loopback HTTP POST 收发 1920×1080 RGBA8，SHA-256 校验，不用 SharedArrayBuffer 或内存捷径代替传输。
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

// 每帧到达立刻取走并还池（生产路径也是逐帧消费），只留最近两帧防池化复用覆盖掉待校验的末帧
let arrived = 0;
const retained = [];
const channel = createBinaryFrameChannel({
  onFrame: ({ id, name }) => {
    retained.push(channel.take(id, name));
    arrived++;
    if (retained.length > 2) channel.release(retained.shift());
  },
});
const server = createServer({ highWaterMark: 1024 * 1024 }, async (req, res) => {
  if (await channel.handle(req, res)) return;
  res.writeHead(404).end();
});
server.on('connection', (socket) => socket.setNoDelay(true));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const pixels = new Uint8Array(BYTES);
for (let i = 0; i < pixels.length; i++) pixels[i] = (i * SEED) & 0xff;
const expected = createHash('sha256').update(pixels).digest('hex');

// 发送线程逐帧 POST 并自测每一帧从发出到 204 回来的毫秒数；帧 id 由主线程的通道签发
const ids = Array.from({ length: WARMUP + SAMPLES }, () => channel.newId());
const worker = new Worker(new URL('./bench-sender.mjs', import.meta.url), {
  workerData: { origin, ids, bytes: BYTES, warmup: WARMUP, seed: SEED },
});
const { samples } = await new Promise((resolve, reject) => {
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', (code) => { if (code !== 0) reject(new Error(`bench 发送线程异常退出（code ${code}）`)); });
});
await worker.terminate();

// 每一帧都必须真的到过通道（onFrame 里 take 不到会直接抛错让基准失败）；末帧做完整性校验
if (arrived !== ids.length) throw new Error(`只收到 ${arrived}/${ids.length} 帧`);
const received = retained.at(-1);
const actual = createHash('sha256').update(received).digest('hex');
const sorted = [...samples].sort((a, b) => a - b);
const medianMs = sorted[Math.floor(sorted.length / 2)];
const packet = createFramePacket({ frame: 0, width: WIDTH, height: HEIGHT, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(received) });
const result = {
  width: WIDTH,
  height: HEIGHT,
  bytes: BYTES,
  samples: SAMPLES,
  medianMs,
  minMs: sorted[0],
  maxMs: sorted.at(-1),
  limitMs: LIMIT_MS,
  sha256Matches: actual === expected,
  framePacketBytes: packet.pixels.byteLength,
};
console.log(JSON.stringify(result, null, 2));
await new Promise((resolve) => server.close(resolve));
if (!result.sha256Matches || medianMs > LIMIT_MS) process.exitCode = 1;
