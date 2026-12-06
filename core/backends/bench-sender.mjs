// bench.mjs 的发送线程：真实经 127.0.0.1 TCP loopback 逐帧 HTTP POST 8,294,400 字节，
// 模拟浏览器进程（Chromium 独立进程/核）与 Node 接收进程并行流水线的发送侧。载荷由种子在本线程独立生成，不经共享内存。
import { Agent, request } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';

const { origin, ids, bytes, warmup, seed } = workerData;
const pixels = new Uint8Array(bytes);
for (let i = 0; i < pixels.length; i++) pixels[i] = (i * seed) & 0xff;
const payload = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const channel = createBinaryFrameChannel();

function send(id) {
  return new Promise((resolve, reject) => {
    const started = process.hrtime.bigint();
    const req = request(channel.url(origin, id, 'color'), {
      method: 'POST',
      agent,
      headers: { 'content-type': 'application/octet-stream', 'content-length': bytes },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        if (res.statusCode !== 204) reject(new Error(`frame upload failed with HTTP ${res.statusCode}`));
        else resolve(Number(process.hrtime.bigint() - started) / 1e6);
      });
    });
    req.on('socket', (socket) => socket.setNoDelay(true));
    req.on('error', reject);
    req.end(payload);
  });
}

const samples = [];
for (let i = 0; i < ids.length; i++) {
  const ms = await send(ids[i]);
  if (i >= warmup) samples.push(ms);
}
agent.destroy();
parentPort.postMessage({ samples });
