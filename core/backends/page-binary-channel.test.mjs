import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';

async function start() {
  const channel = createBinaryFrameChannel({ maxBytes: 1024 });
  const server = createServer(async (req, res) => {
    if (await channel.handle(req, res)) return;
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { channel, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('二进制通道原样接收 TypedArray，不经过 JSON 或 Base64', async (t) => {
  const server = await start();
  t.after(() => server.close());
  const id = server.channel.newId();
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const response = await fetch(server.channel.url(server.origin, id, 'color'), { method: 'POST', body: bytes });
  assert.equal(response.status, 204);
  assert.deepEqual([...server.channel.take(id, 'color')], [...bytes]);
  assert.equal(server.channel.pending(), 0);
});

test('二进制通道拒绝错误路径、重复帧、超限与缺失帧', async (t) => {
  const server = await start();
  t.after(() => server.close());
  const id = server.channel.newId();
  assert.equal((await fetch(`${server.origin}/__beiming/frame/${id}/bad name`, { method: 'POST', body: 'x' })).status, 400);
  assert.equal((await fetch(server.channel.url(server.origin, id, 'color'), { method: 'POST', body: new Uint8Array(1025) })).status, 413);
  assert.equal((await fetch(server.channel.url(server.origin, id, 'color'), { method: 'POST', body: new Uint8Array(4) })).status, 204);
  assert.equal((await fetch(server.channel.url(server.origin, id, 'color'), { method: 'POST', body: new Uint8Array(4) })).status, 409);
  assert.throws(() => server.channel.take(id, 'depth'), /没有到达/);
});
