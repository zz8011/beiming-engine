import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { readSync } from 'node:fs';
import { MAX_MESSAGE } from './binary-channel.mjs';
import { copyMasked } from './mask.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function reader(socket, channel) {
  const frames = channel.connection();
  const header = Buffer.allocUnsafe(14);
  let buffered = 0, frame, message, total = 0;
  socket.on('close', () => { message?.cancel(); frames.cancel(); });
  function reply(opcode, bytes) {
    if (socket.writableLength > MAX_MESSAGE) throw new Error('excessive backpressure');
    socket.write(Buffer.concat([Buffer.of(0x80 | opcode, bytes.length), bytes]));
  }
  function finish() {
    if (frame.opcode < 8 && frame.fin) {
      const ack = message.finish();
      if (ack) reply(2, ack);
      message = null;
      total = 0;
    } else if (frame.opcode >= 8) {
      if (frame.opcode === 8) {
        if (frame.size === 1) throw new Error('invalid close');
        if (frame.size >= 2) {
          const code = frame.body.readUInt16BE();
          if (code < 1000 || code >= 5000 || (code >= 1015 && code < 3000) || [1004, 1005, 1006].includes(code)
            || !isUtf8(frame.body.subarray(2))) throw new Error('invalid close');
        }
        reply(8, frame.body);
        socket.end();
      } else if (frame.opcode === 9) reply(10, frame.body);
    }
    frame = null;
  }
  function consume(chunk) {
    try {
      let cursor = 0;
      while (cursor < chunk.length && !socket.writableEnded) {
        if (!frame) {
          let peek = chunk, start = cursor;
          if (buffered || chunk.length - cursor < 14) {
            const count = Math.min(14 - buffered, chunk.length - cursor);
            chunk.copy(header, buffered, cursor, cursor + count);
            peek = header;
            start = 0;
            if (buffered + count < 2) { buffered += count; return; }
          }
          const short = peek[start + 1] & 127, extended = short === 127 ? 8 : short === 126 ? 2 : 0;
          const length = 6 + extended;
          if (buffered + chunk.length - cursor < length) { buffered += chunk.length - cursor; return; }
          const opcode = peek[start] & 15, fin = Boolean(peek[start] & 128);
          if (peek[start] & 0x70 || !(peek[start + 1] & 128) || ![0, 2, 8, 9, 10].includes(opcode)) throw new Error('invalid frame');
          const size = extended === 8 ? Number(peek.readBigUInt64BE(start + 2)) : extended === 2 ? peek.readUInt16BE(start + 2) : short;
          if ((extended === 8 && size <= 65535) || (extended === 2 && size < 126)) throw new Error('invalid length');
          if (opcode >= 8) {
            if (!fin || size > 125) throw new Error('invalid control');
          } else {
            if (Boolean(message) !== (opcode === 0) || size + total > MAX_MESSAGE) throw new Error('invalid message');
            if (opcode === 2) message = frames.stream();
            total += size;
          }
          const key = peek.readInt32LE(start + length - 4);
          cursor += length - buffered;
          buffered = 0;
          frame = { size, fin, opcode, key, body: opcode >= 8 ? Buffer.allocUnsafe(size) : null, offset: 0 };
        }
        const end = Math.min(cursor + frame.size - frame.offset, chunk.length);
        const part = !cursor && end === chunk.length ? chunk : chunk.subarray(cursor, end);
        const shift = (frame.offset & 3) * 8;
        const mask = (frame.key >>> shift) | (frame.key << (32 - shift));
        if (frame.body) copyMasked(frame.body, frame.offset, part, mask);
        else message.write(part, mask);
        frame.offset += part.length;
        cursor = end;
        if (frame.offset === frame.size) finish();
      }
    } catch { socket.destroy(); }
  }
  const fd = socket._handle?.fd;
  if (process.platform === 'win32' || !Number.isInteger(fd) || fd < 0) return consume;
  const scratch = Buffer.allocUnsafeSlow(256 * 1024);
  return chunk => {
    consume(chunk);
    let read = 0;
    while (!socket.destroyed && !socket.writableEnded && !socket.readableLength && read < 4 * 1024 * 1024) {
      let length;
      const remaining = frame ? Math.min(scratch.length, frame.size - frame.offset) : 0;
      const target = remaining && frame.opcode < 8 ? message.destination?.(remaining) : undefined;
      const buffer = target ?? scratch;
      const requested = frame ? buffer.length : 14 - buffered;
      try { length = readSync(fd, buffer, 0, requested, null); }
      catch (error) {
        if (!['EAGAIN', 'EWOULDBLOCK', 'EINTR'].includes(error.code)) socket.destroy(error);
        break;
      }
      if (!length) break;
      consume(length === buffer.length ? buffer : buffer.subarray(0, length));
      read += length;
      if (length < requested) break;
    }
  };
}

export function installUpgrade(server, allowed, channel) {
  const sockets = new Set();
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const key = req.headers['sec-websocket-key'];
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (!allowed(req.url, req.headers.origin) || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket'
      || req.headers['sec-websocket-version'] !== '13' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const consume = reader(socket, channel);
    socket.on('data', consume);
    if (head.length) consume(head);
  });
  return () => { for (const socket of sockets) socket.destroy(); };
}
