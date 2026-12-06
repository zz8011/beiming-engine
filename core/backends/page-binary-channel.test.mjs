import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';
import { frameHeader } from './page/frame-wire.mjs';
import { startFrameHttpServer } from './page/http-server.mjs';

for (const useNative of [true, false]) {
  test(`持久 WS 鉴权、逐帧 ACK、并发互斥、吊销及主动断开（useNative=${useNative}）`, async (t) => {
    const channel = createBinaryFrameChannel({ maxBytes: 4 });
    const server = await startFrameHttpServer(channel, undefined, { useNative });
    let closed = false;
    t.after(() => { if (!closed) return server.close(); });
    const id = channel.newId();
    function upgrade(url, origin) {
      return new Promise((resolve, reject) => {
        const req = request(url.replace('ws:', 'http:'), {
          headers: { Origin: origin, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': 13, 'Sec-WebSocket-Key': 'MTIzNDU2Nzg5MGFiY2RlZg==' },
        }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
        req.on('error', reject);
        req.end();
      });
    }
    assert.equal(await upgrade(server.wsUrl, 'https://foreign.invalid'), 403);
    assert.equal(await upgrade(server.wsUrl + 'x', server.origin), 403);
    assert.equal(await upgrade(server.wsUrl, server.origin), 101);
    assert.equal((await fetch(`${server.origin}/__beiming/frame/${id}/color`, { method: 'POST', body: 'x' })).status, 404);
    const socket = new WebSocket(server.wsUrl), second = new WebSocket(server.wsUrl);
    socket.binaryType = second.binaryType = 'arraybuffer';
    await Promise.all([once(socket, 'open'), once(second, 'open')]);
    let next = 0;
    async function send(connection, payload, transfer = id, name = 'color') {
      const seq = next++;
      const ack = once(connection, 'message');
      connection.send(Buffer.concat([frameHeader(seq, transfer, name, payload.length), Buffer.from(payload)]));
      const [{ data }] = await ack;
      assert.equal(data.byteLength, 8);
      const result = new DataView(data);
      assert.equal(result.getUint32(0), seq);
      return result.getUint32(4);
    }
    assert.equal(await send(socket, [1, 2, 3, 4, 5]), 413);
    const statuses = await Promise.all([send(socket, [1, 2]), send(second, [1, 2])]);
    assert.deepEqual(statuses.sort(), [204, 409]);
    assert.deepEqual([...channel.take(id, 'color')], [1, 2]);
    assert.equal(await send(socket, [1]), 403);
    channel.drop(id);
    assert.equal(await send(socket, [1], id, 'depth'), 404);
    assert.equal(channel.pending(), 0);
    const ended = Promise.all([once(socket, 'close'), once(second, 'close')]);
    await server.close();
    closed = true;
    await ended;
  });
}

test('池化缓冲每次借用独立，迟到归还不污染在用视图', () => {
  const channel = createBinaryFrameChannel();
  const get = (value) => {
    const id = channel.newId();
    channel.deliver(id, 'color', Uint8Array.of(value));
    return channel.take(id, 'color');
  };
  const first = get(1);
  assert.equal(channel.release(first), true);
  const second = get(2);
  assert.equal(first.buffer, second.buffer);
  assert.notEqual(first, second);
  assert.equal(channel.release(first), false);
  const third = get(3);
  assert.notEqual(third.buffer, second.buffer);
  assert.equal(second[0], 2);
});

test('接收同步拷入自有缓冲，通道拒收非法层名、非字节视图与畸形包', () => {
  let reported;
  const failure = new Error('consumer');
  const channel = createBinaryFrameChannel({ onFrame() { throw failure; }, onFrameError(error) { reported = error; } });
  const id = channel.newId();
  const packet = Buffer.concat([frameHeader(11, id, 'depth', 1), Buffer.of(7)]);
  assert.equal(channel.receive(packet).readUInt32BE(4), 204);
  packet.fill(0);
  assert.equal(channel.take(id, 'depth')[0], 7);
  assert.equal(reported, failure);
  assert.throws(() => channel.deliver(id, '../bad', packet), /非法帧名/);
  assert.throws(() => channel.deliver(id, 'color', new Uint16Array(2)), /不是 Uint8Array/);
  assert.equal(channel.receive(packet).readUInt32BE(4), 400);
  assert.equal(channel.receive(Buffer.of(1)).readUInt32BE(4), 400);
});

test('跨分片的接收预留层名，取消后可重试，吊销时拒绝迟到提交', () => {
  const channel = createBinaryFrameChannel(), id = channel.newId();
  const header = frameHeader(1, id, 'color', 3);
  const first = channel.stream();
  first.write(header.subarray(0, 9), 0);
  first.write(header.subarray(9), 0);
  assert.throws(() => channel.deliver(id, 'color', Buffer.of(1)), /409/);
  first.cancel();
  const short = channel.stream();
  short.write(header, 0);
  assert.equal(short.finish().readUInt32BE(4), 400);
  const last = channel.stream();
  last.write(header, 0);
  channel.drop(id);
  last.write(Buffer.of(1, 2, 3), 0);
  assert.equal(last.finish().readUInt32BE(4), 404);
  assert.equal(channel.pending(), 0);
});
