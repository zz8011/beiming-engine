// bench.mjs 的发送线程：经 127.0.0.1 TCP loopback 上的持久 HTTP/1.1 连接（keep-alive，每帧不再握手）逐帧 POST 8,294,400 字节，
// 模拟浏览器进程（Chromium 独立进程/核）与 Node 接收进程并行流水线的发送侧。载荷按帧号加盐、在本线程现生成，不经共享内存。
import { Agent, request } from 'node:http';
import { parentPort, workerData } from 'node:worker_threads';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';

const { origin, ids, bytes, warmup, seed, chunk, probes, probeStep } = workerData;

// 载荷分两层：底图与位置相关、只铺一次；每帧按帧号算出的盐改写整帧首尾、每个 64KB 块的首尾各 16 字节和抽样的位置。
// 主线程用同一规则独立再算期望值；池里残留的旧缓冲只要有一块没被新数据盖住，那一块的盐就对不上
function base(out) {
  for (let i = 0; i < out.length; i++) out[i] = (i * seed) & 0xff;
}
const saltOf = (frame) => (frame * 97 + 11) & 0xff;
const probeAt = (k) => {
  let at = (k * probeStep) % bytes;
  if (at % chunk < 32) at += 32;
  else if (at % chunk >= chunk - 32) at -= 32;
  return at;
};
function salt(out, frame) {
  const s = saltOf(frame);
  for (let at = 0; at < out.length; at += chunk) {
    const end = Math.min(at + chunk, out.length);
    for (let k = 0; k < 16; k++) { out[at + k] = (s + k) & 0xff; out[end - 1 - k] = (s * 31 + 7 + k) & 0xff; }
  }
  for (let k = 1; k <= probes; k++) out[probeAt(k)] = (s * 13 + k) & 0xff;
}

// 两块载荷交替用，下一帧在这一帧在途时加盐，帧与帧之间连接不空下来
const buffers = [new Uint8Array(bytes), new Uint8Array(bytes)];
buffers.forEach(base);
const payloads = buffers.map((b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
const channel = createBinaryFrameChannel();

function send(id, payload) {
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
salt(buffers[0], 0);
for (let i = 0; i < ids.length; i++) {
  const inflight = send(ids[i], payloads[i % 2]);
  if (i + 1 < ids.length) salt(buffers[(i + 1) % 2], i + 1);
  const ms = await inflight;
  if (i >= warmup) samples.push(ms);
}
agent.destroy();
parentPort.postMessage({ samples });
