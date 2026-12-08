import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { MAX_MESSAGE, createBinaryFrameChannel } from './binary-channel.mjs';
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

test('非 wasm 内存目标经中转内存掩码：跨 4MiB 分块、非对齐偏移与原地路径一致', () => {
  const size = 5 * 1024 * 1024 + 37;
  const source = Buffer.alloc(size);
  for (let index = 0; index < size; index++) source[index] = (index * 7 + 3) & 0xff;
  const expected = Buffer.allocUnsafe(size);
  for (let index = 0; index < size; index++) expected[index] = source[index] ^ [0x15, 0x32, 0xaf, 0xf0][index & 3];
  // 普通 Buffer、SharedArrayBuffer 目标都没有自己的 wasm 内存，走的是中转内存这条新路径。
  // 预先填充非零哨兵（避免 allocUnsafe 在 MALLOC_PERTURB_ 环境下引入脏字节），校验前后保护字节原样保留。
  for (const target of [Buffer.allocUnsafe(size + 13), Buffer.from(new SharedArrayBuffer(size + 13))]) {
    target.fill(0x5a);
    copyMasked(target, 7, source, 0xf0af3215);
    assert.ok(target.subarray(7, 7 + size).equals(expected));
    // 目标前后的哨兵字节必须原样保留，中转写入不能越界。
    assert.equal(target[6], 0x5a);
    assert.equal(target[7 + size], 0x5a);
  }
  const inplace = Buffer.from(source);
  copyMasked(inplace, 0, inplace, 0xf0af3215);
  assert.ok(inplace.equals(expected));
});

test('原始 socket：跨分片大帧掩码偏移连续、控制帧穿插与异常帧拒收（node:http 回退）', { timeout: 30000 }, async t => {
  const size = 3 * 1024 * 1024 + 37;
  const channel = createBinaryFrameChannel();
  const server = await startFrameHttpServer(channel, undefined, { useNative: false });
  t.after(() => server.close());
  const id = channel.newId();
  const pixels = Buffer.alloc(size);
  for (let index = 0; index < size; index++) pixels[index] = (index * 31 + 7) & 0xff;

  function connect() {
    return new Promise((resolve, reject) => {
      const req = request(server.wsUrl.replace('ws:', 'http:'), {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': 'MTIzNDU2Nzg5MGFiY2RlZg==' },
      });
      req.on('upgrade', (_res, socket) => resolve(socket));
      req.on('response', (res) => { res.resume(); reject(new Error(`upgrade ${res.statusCode}`)); });
      req.on('error', reject);
      req.end();
    });
  }
  const KEY = [0x15, 0x32, 0xaf, 0xf0];
  // 客户端侧逐字节掩码独立实现，不复用被测的 copyMasked。
  function frame(opcode, fin, payload, head0 = (fin ? 0x80 : 0) | opcode) {
    const extended = payload.length < 126 ? 0 : payload.length <= 65535 ? 2 : 8;
    const head = Buffer.alloc(6 + extended);
    head[0] = head0;
    head[1] = 0x80 | (extended === 8 ? 127 : extended === 2 ? 126 : payload.length);
    if (extended === 8) head.writeBigUInt64BE(BigInt(payload.length), 2);
    else if (extended === 2) head.writeUInt16BE(payload.length, 2);
    head.writeUInt32LE(0xf0af3215, 2 + extended);
    const masked = Buffer.allocUnsafe(payload.length);
    for (let index = 0; index < payload.length; index++) masked[index] = payload[index] ^ KEY[index & 3];
    return Buffer.concat([head, masked]);
  }
  const frames = [];
  const socket = await connect();
  t.after(() => socket.destroy());
  let pending = Buffer.alloc(0);
  socket.on('data', (data) => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    while (pending.length >= 2 && pending.length >= 2 + (pending[1] & 127)) {
      const length = pending[1] & 127;
      frames.push({ opcode: pending[0] & 15, body: Buffer.from(pending.subarray(2, 2 + length)) });
      pending = pending.subarray(2 + length);
    }
  });
  const waitFor = async (predicate) => {
    for (let attempt = 0; attempt < 5000; attempt++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error('等待服务端帧超时');
  };

  // 通道的分块协议是一帧一块：帧头单独一帧，后续每块各占一帧；块长刻意不是 4 的倍数，
  // 逼出掩码偏移旋转与跨帧续传，中间再插一个 ping 验证控制帧不会打断消息。
  const parts = [frameHeader(21, id, 'color', size, true)];
  for (let cursor = 0; cursor < size;) {
    const count = Math.min(size - cursor, 100003);
    parts.push(pixels.subarray(cursor, cursor + count));
    cursor += count;
  }
  assert.ok(parts.length > 20);
  for (const [index, part] of parts.entries()) {
    if (index === 2) socket.write(frame(9, true, Buffer.of(1, 2, 3, 4)));
    socket.write(frame(2, true, part));
  }
  await waitFor(() => frames.some((entry) => entry.opcode === 2));
  assert.deepEqual(frames.find((entry) => entry.opcode === 10)?.body, Buffer.of(1, 2, 3, 4));
  const ack = frames.find((entry) => entry.opcode === 2).body;
  assert.equal(ack.readUInt32BE(0), 21);
  assert.equal(ack.readUInt32BE(4), 204);
  assert.ok(Buffer.from(channel.take(id, 'color')).equals(pixels));
  socket.end();

  // 构造仅含 14 字节大头的 64 位扩展长度掩码帧头（不分配巨型载荷），触发单帧/续传总长超限断连。
  function extendedHeader(opcode, fin, declaredSize) {
    const head = Buffer.alloc(14);
    head[0] = (fin ? 0x80 : 0) | opcode;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(declaredSize), 2);
    head.writeUInt32LE(0xf0af3215, 10);
    return head;
  }
  // 异常帧：RSV 位、未掩码、控制帧超长、单帧超 MAX_MESSAGE、两帧续传总长超 MAX_MESSAGE，都必须当场断开。
  for (const [name, bytes] of [
    ['RSV 位被置', Buffer.concat([Buffer.of(0xd2, 0x80), Buffer.of(1, 2, 3, 4)])],
    ['客户端帧未掩码', Buffer.of(0x82, 0x00, 0, 0, 0, 0)],
    ['控制帧超过 125 字节', Buffer.concat([Buffer.of(0x89, 0xfe, 0x00, 0x7e), Buffer.of(1, 2, 3, 4)])],
    ['单帧载荷超过 MAX_MESSAGE', extendedHeader(2, true, MAX_MESSAGE + 1)],
    ['两帧续传总长超过 MAX_MESSAGE', Buffer.concat([frame(2, false, Buffer.alloc(16)), extendedHeader(0, true, MAX_MESSAGE - 15)])],
  ]) {
    const bad = await connect();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`${name} 未在限时内断开`)), 3000);
    try {
      const closed = once(bad, 'close', { signal: ac.signal });
      bad.write(bytes);
      await closed;
      assert.ok(bad.destroyed, `${name} 必须断开连接`);
    } finally {
      clearTimeout(timer);
      bad.destroy();
    }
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
