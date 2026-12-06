import { randomBytes, randomFillSync, createHash } from 'node:crypto';
import { request } from 'node:http';
import { Worker } from 'node:worker_threads';
import { copyMasked } from './page/mask.mjs';
import { CHUNK_BYTES, pixelChunks } from './page/frame-wire.mjs';

export async function benchmarkSocket(url, payloadLength, stride = CHUNK_BYTES) {
  const key = randomBytes(16).toString('base64');
  const socket = await new Promise((resolve, reject) => {
    const req = request(url.replace('ws:', 'http:'), {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': key },
    });
    req.on('upgrade', (res, socket) => {
      const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      if (res.headers['sec-websocket-accept'] === accept) resolve(socket);
      else { socket.destroy(); reject(new Error('invalid WebSocket handshake')); }
    });
    req.on('error', reject);
    req.on('response', (res) => { res.resume(); reject(new Error(`upgrade: ${res.statusCode}`)); });
    req.end();
  });
  socket.setNoDelay(true);
  const storage = Buffer.from(new SharedArrayBuffer(payloadLength * 2 + 64 * (2 + Math.ceil(payloadLength / stride))));
  const packet = storage.subarray(0, payloadLength);
  let offset = payloadLength;
  const chunks = Array.from(pixelChunks(packet, stride), (source) => {
    const extended = source.length < 126 ? 0 : source.length <= 65535 ? 2 : 8;
    offset = Math.ceil((offset + 6 + extended) / 64) * 64;
    const wire = storage.subarray(offset - 6 - extended, offset + source.length);
    wire[0] = 0x82;
    wire[1] = 128 | (extended === 8 ? 127 : extended === 2 ? 126 : source.length);
    if (extended === 8) wire.writeBigUInt64BE(BigInt(source.length), 2);
    if (extended === 2) wire.writeUInt16BE(source.length, 2);
    offset += source.length;
    return { wire, source, maskAt: 2 + extended };
  });
  const ready = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(new URL('./bench-mask.mjs', import.meta.url), { workerData: { chunks, ready } });
  await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  let pending, partial = Buffer.alloc(0);
  worker.on('error', error => { pending?.reject(error); socket.destroy(); });
  socket.on('data', (data) => {
    partial = partial.length ? Buffer.concat([partial, data]) : data;
    if (partial.length < 10) return;
    if (partial.length !== 10 || partial[0] !== 0x82 || partial[1] !== 8) pending?.reject(new Error('非法 WebSocket ACK'));
    else pending?.resolve(new DataView(partial.buffer, partial.byteOffset + 2, 8));
    partial = Buffer.alloc(0);
    pending = null;
  });
  socket.on('error', (error) => pending?.reject(error));
  socket.on('close', () => pending?.reject(new Error('WebSocket 已断开')));
  return {
    packet,
    send(header) {
      if (socket.destroyed) throw new Error('WebSocket 已断开');
      pending = Promise.withResolvers();
      const begin = Buffer.allocUnsafe(6 + header.length);
      begin.set([0x82, 128 | header.length]);
      copyMasked(begin, 6, header, randomFillSync(begin, 2, 4).readUInt32LE(2));
      socket.write(begin);
      Atomics.store(ready, 0, 0);
      worker.postMessage(null);
      for (let index = 0; index < chunks.length; index++) {
        while (Atomics.load(ready, 0) <= index) {
          if (Atomics.wait(ready, 0, index, 1000) === 'timed-out') throw new Error('发送掩码线程超时');
        }
        socket.write(chunks[index].wire);
      }
      return pending.promise;
    },
    close() { socket.destroy(); return worker.terminate(); },
  };
}
