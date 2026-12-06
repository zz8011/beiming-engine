import { parentPort, workerData } from 'node:worker_threads';
import { frameHeader } from './page/frame-wire.mjs';
import { benchmarkSocket } from './bench-websocket.mjs';

const { wsUrl, ids, bytes, warmup, seed, chunk, probes, probeStep } = workerData;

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

const prefix = frameHeader(0, ids[0], 'color', bytes).length;
const socket = await benchmarkSocket(wsUrl, prefix + bytes);
const packet = socket.packet;
const payload = packet.subarray(prefix);
base(payload);

const samples = [];
for (let i = 0; i < ids.length; i++) {
  salt(payload, i);
  packet.set(frameHeader(i, ids[i], 'color', bytes));
  const started = performance.now();
  const response = await socket.send();
  const ms = performance.now() - started;
  socket.restore();
  if (response.byteLength !== 8 || response.getUint32(0) !== i || response.getUint32(4) !== 204) throw new Error('非法帧 ACK');
  if (i >= warmup) samples.push(ms);
  const checked = new Promise((resolve) => parentPort.once('message', resolve));
  parentPort.postMessage({ frame: i });
  await checked;
}
socket.close();
parentPort.postMessage({ samples });
