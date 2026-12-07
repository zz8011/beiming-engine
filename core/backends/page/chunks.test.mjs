import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createBinaryFrameChannel } from './binary-channel.mjs';
import { MAX_PREFIX, frameHeader, pixelChunks } from './frame-wire.mjs';
import { startFrameHttpServer } from './http-server.mjs';
import { copyMasked, maskedBuffer, receiveBuffer } from './mask.mjs';

for (const useNative of [true, false]) {
  test(`分块 FIFO、错序、溢出、单消息兼容与断线归还（native=${useNative}）`, { timeout: 10000 }, async t => {
    const size = 1024;
    const channel = createBinaryFrameChannel({ maxBytes: size });
    const server = await startFrameHttpServer(channel, undefined, { useNative });
    t.after(() => server.close());
    const id = channel.newId();
    const header = (seq, name, length, chunked = true) => frameHeader(seq, id, name, length, chunked);
    async function connect() {
      const socket = new WebSocket(server.wsUrl);
      socket.binaryType = 'arraybuffer';
      await once(socket, 'open');
      return socket;
    }
    const socket = await connect();
    async function exchange(connection, ...messages) {
      const ack = once(connection, 'message');
      for (const message of messages) connection.send(message);
      const [{ data }] = await ack;
      assert.equal(data.byteLength, 8);
      const view = new DataView(data);
      return [view.getUint32(0), view.getUint32(4)];
    }
    assert.deepEqual(await exchange(socket, Buffer.of(1, 2)), [0, 400]);
    assert.deepEqual(await exchange(socket, header(1, 'color', size + 1)), [1, 413]);
    assert.deepEqual(await exchange(socket, header(2, 'color', size), header(3, 'depth', 7)), [2, 400]);
    assert.deepEqual(await exchange(socket, header(4, 'color', 2), Buffer.alloc(3)), [4, 400]);
    assert.deepEqual(await exchange(socket, header(5, 'color', 2), Buffer.alloc(0)), [5, 400]);
    assert.deepEqual(await exchange(socket, Buffer.concat([header(6, 'color', 1, false), Buffer.of(33)])), [6, 204]);
    assert.deepEqual([...channel.take(id, 'color')], [33]);
    assert.deepEqual(await exchange(socket, header(7, 'empty', 0)), [7, 204]);
    assert.equal(channel.take(id, 'empty').length, 0);
    channel.deliver(id, 'seed', Buffer.alloc(size));
    const seed = channel.take(id, 'seed');
    channel.release(seed);
    socket.send(header(8, 'depth', size));
    socket.send(Buffer.alloc(333));
    const closed = once(socket, 'close');
    socket.close();
    await closed;
    const retry = await connect();
    const pixels = Uint8Array.from({ length: size }, (_, index) => index % 251);
    assert.deepEqual(await exchange(retry, header(9, 'depth', size), ...pixelChunks(pixels, 127)), [9, 204]);
    const data = channel.take(id, 'depth');
    assert.deepEqual(data, pixels);
    assert.equal(data.buffer, seed.buffer);
    assert.equal(channel.pending(), 0);
    retry.close();
  });
}

for (const useNative of [true, false]) {
  test(`HTTP close 幂等且拒绝非法 WebSocket 版本与 Key（native=${useNative}）`, { timeout: 10000 }, async () => {
    const server = await startFrameHttpServer(createBinaryFrameChannel(), undefined, { useNative });
    try {
      const url = server.wsUrl.replace(/^ws:/, 'http:');
      for (const headers of [
        { 'Sec-WebSocket-Version': '12', 'Sec-WebSocket-Key': 'MDEyMzQ1Njc4OWFiY2RlZg==' },
        { 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'not-a-valid-key' },
        // 24 字节但不是合法 Base64：能通过 uWebSockets.js 的 C++ 预检，必须由 upgrade 回调里的正则拦下。
        { 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': '!!!!!!!!!!!!!!!!!!!!!!!!' },
      ]) {
        const req = request(url, { method: 'GET', headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers } });
        req.end();
        const [response] = await once(req, 'response');
        assert.equal(response.statusCode, 403);
        response.resume();
      }
      const first = server.close();
      assert.strictEqual(server.close(), first);
      await first;
      assert.strictEqual(server.close(), first);
      await first;
    } finally {
      // 断言失败时也必须释放监听句柄，否则 node --test 会一直等到挂死。
      await server.close();
    }
  });
}

test('原始像素等于完整 BEGIN 头时仍能逐字节传输', () => {
  const channel = createBinaryFrameChannel();
  const id = channel.newId();
  for (const name of ['c', 'pixel'.repeat(10), 'pixel'.repeat(24)]) {
    const pixels = frameHeader(0, id, name, 42, true);
    assert.ok(pixels.length <= MAX_PREFIX);
    const connection = channel.connection();
    assert.equal(connection.receive(frameHeader(42, id, name, pixels.length, true)), null);
    const chunks = [...pixelChunks(pixels)];
    assert.equal(chunks.length, 2);
    assert.equal(connection.receive(chunks[0]), null);
    assert.equal(connection.receive(chunks[1]).readUInt32BE(4), 204);
    assert.deepEqual(channel.take(id, name), pixels);
  }
});

test('BEGIN 立即预留池缓冲且只在完整像素到达后确认', () => {
  const channel = createBinaryFrameChannel();
  const id = channel.newId();
  const connection = channel.connection();
  assert.equal(connection.receive(frameHeader(1, id, 'color', 3, true)), null);
  assert.throws(() => channel.deliver(id, 'color', Buffer.of(7)), /409/);
  assert.equal(connection.receive(Buffer.of(1)), null);
  assert.equal(channel.pending(), 0);
  assert.equal(connection.receive(Buffer.of(2, 3)).readUInt32BE(4), 204);
  assert.deepEqual([...channel.take(id, 'color')], [1, 2, 3]);
});

test('掩码保持非对齐偏移、SIMD 尾字节与不同底层缓冲一致', () => {
  const size = 512 * 1024 + 11;
  const arena = maskedBuffer(size * 2 + 32);
  const source = arena.subarray(3, size + 3);
  for (let index = 0; index < size; index++) source[index] = index % 251;
  const expected = source.map((byte, index) => byte ^ [0x15, 0x32, 0xaf, 0xf0][index % 4]);
  for (const target of [arena.subarray(size + 5), receiveBuffer(size + 13), Buffer.alloc(size + 13)]) {
    assert.throws(() => copyMasked(target, -1, source, 0), RangeError);
    assert.throws(() => copyMasked(target, target.length, source, 0), RangeError);
    copyMasked(target, 7, source, 0xf0af3215);
    assert.deepEqual(target.subarray(7, 7 + size), expected);
  }
});

test('掩码拒绝同底层缓冲的非原地重叠切片，保留原地与 SharedArrayBuffer 非重叠路径', () => {
  for (const length of [16, 256]) {
    const bytes = new Uint8Array(length + 1);
    const source = bytes.subarray(0, length);
    assert.throws(() => copyMasked(bytes.subarray(1), 0, source, 0xf0af3215), { name: 'RangeError', message: /重叠/ });
    assert.throws(() => copyMasked(bytes.subarray(0, length), 0, bytes.subarray(1), 0xf0af3215), { name: 'RangeError', message: /重叠/ });
    const inplace = source.map((byte, index) => byte ^ [0x15, 0x32, 0xaf, 0xf0][index % 4]);
    copyMasked(source, 0, source, 0xf0af3215);
    assert.deepEqual(source, inplace);
  }
  const shared = new SharedArrayBuffer(32);
  const source = new Uint8Array(shared, 0, 16);
  const target = new Uint8Array(shared, 16, 16);
  assert.doesNotThrow(() => copyMasked(target, 0, source, 0));
  assert.throws(() => copyMasked(new Uint8Array(shared, 8, 16), 0, source, 0), { name: 'RangeError', message: /重叠/ });
});
