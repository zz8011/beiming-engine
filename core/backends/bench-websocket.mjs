import { randomBytes, randomFillSync, createHash } from 'node:crypto';
import { request } from 'node:http';
import { copyMasked, maskedBuffer } from './page/mask.mjs';

export async function benchmarkSocket(url, messageLength) {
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
  const storage = maskedBuffer(messageLength * 2 + 16);
  const wire = storage.subarray(0, 16 + messageLength), header = wire.subarray(2, 16), packet = storage.subarray(wire.length);
  header.set([0x82, 0xff]);
  header.writeBigUInt64BE(BigInt(messageLength), 2);
  let pending, partial = Buffer.alloc(0);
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
    send() {
      if (socket.destroyed) throw new Error('WebSocket 已断开');
      pending = Promise.withResolvers();
      const key = randomFillSync(header, 10, 4).readUInt32LE(10);
      const stride = 256 * 1024;
      for (let start = 0; start < messageLength; start += stride) {
        const end = Math.min(start + stride, messageLength);
        copyMasked(wire, start + 16, packet.subarray(start, end), key);
        socket.write(wire.subarray(start === 0 ? 2 : start + 16, end + 16));
      }
      return pending.promise;
    },
    close: () => socket.destroy(),
  };
}
