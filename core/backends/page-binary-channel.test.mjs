import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createBinaryFrameChannel } from './page/binary-channel.mjs';

async function start(options = { maxBytes: 1024 }) {
  const channel = createBinaryFrameChannel(options);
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

function rawPost(origin, path, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = request(`${origin}${path}`, { method: 'POST', headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('二进制通道只收签发过且未取走、未吊销的帧', async (t) => {
  const server = await start();
  t.after(() => server.close());
  assert.equal((await rawPost(server.origin, '/__beiming/frame/not-issued/color', { 'content-length': '1' }, 'x')).status, 404);

  const dropped = server.channel.newId();
  assert.equal(server.channel.drop(dropped), true);
  assert.equal(server.channel.drop(dropped), false);
  assert.equal((await rawPost(server.origin, `/__beiming/frame/${dropped}/color`, { 'content-length': '1' }, 'x')).status, 404);

  const taken = server.channel.newId();
  assert.equal((await rawPost(server.origin, `/__beiming/frame/${taken}/color`, { 'content-length': '1' }, 'x')).status, 204);
  server.channel.take(taken, 'color');
  assert.equal((await rawPost(server.origin, `/__beiming/frame/${taken}/color`, { 'content-length': '1' }, 'x')).status, 403);
  assert.equal(server.channel.pending(), 0);
});

test('Content-Length 缺失、空串或只含空白时一律 400，不进接收流程', async (t) => {
  const server = await start();
  t.after(() => server.close());
  const id = server.channel.newId();
  const path = `/__beiming/frame/${id}/color`;
  const { port } = new URL(server.origin);
  const missing = await new Promise((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1', () => socket.end(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => resolve(Number(text.match(/^HTTP\/1\.1 (\d+)/)?.[1])));
    socket.on('error', reject);
  });
  assert.equal(missing, 400);
  assert.equal((await rawPost(server.origin, path, { 'content-length': '' })).status, 400);
  assert.equal((await rawPost(server.origin, path, { 'content-length': ' ' })).status, 400);
  assert.equal((await rawPost(server.origin, path, { 'content-length': '+1' }, 'x')).status, 400);
  const direct = createBinaryFrameChannel({ maxBytes: 1024 });
  const directId = direct.newId();
  let directStatus, directMessage;
  const res = { writeHead(status) { directStatus = status; return this; }, end(message) { directMessage = message; return this; } };
  assert.equal(await direct.handle({ url: `/__beiming/frame/${directId}/color`, method: 'POST', headers: { 'content-length': '' } }, res), true);
  assert.equal(directStatus, 400);
  assert.equal(directMessage, 'missing or malformed content-length');
  assert.equal(direct.pending(), 0);
  assert.equal(server.channel.pending(), 0);
});

test('onFrame 的异常在 204 之后交给 onFrameError，不改写响应', async (t) => {
  const expected = new Error('consumer failed');
  let reported;
  const server = await start({
    maxBytes: 1024,
    onFrame: () => { throw expected; },
    onFrameError: (error) => { reported = error; },
  });
  t.after(() => server.close());
  const id = server.channel.newId();
  const response = await fetch(server.channel.url(server.origin, id, 'color'), { method: 'POST', body: new Uint8Array([1, 2, 3]) });
  assert.equal(response.status, 204);
  assert.equal(reported, expected);
  assert.deepEqual([...server.channel.take(id, 'color')], [1, 2, 3]);
});

test('直接交付走同一白名单，取完归还的接收缓冲按长度复用', async (t) => {
  const server = await start();
  t.after(() => server.close());
  assert.throws(() => server.channel.deliver('unknown', 'color', new Uint8Array(4)), /HTTP 404/);
  assert.throws(() => server.channel.deliver(server.channel.newId(), 'color', new Uint16Array(4)), /不是 Uint8Array/);
  const id = server.channel.newId();
  server.channel.deliver(id, 'depth', Uint8Array.from([9, 8]));
  assert.deepEqual([...server.channel.take(id, 'depth')], [9, 8]);
  assert.throws(() => server.channel.deliver(id, 'depth', new Uint8Array(2)), /HTTP 403/);

  const first = server.channel.newId();
  await fetch(server.channel.url(server.origin, first, 'color'), { method: 'POST', body: new Uint8Array([1, 2, 3, 4]) });
  const original = server.channel.take(first, 'color');
  assert.equal(server.channel.release(original), true);
  assert.equal(server.channel.release(original), false);
  const second = server.channel.newId();
  await fetch(server.channel.url(server.origin, second, 'color'), { method: 'POST', body: new Uint8Array([5, 6, 7, 8]) });
  const reused = server.channel.take(second, 'color');
  assert.equal(reused, original);
  assert.deepEqual([...reused], [5, 6, 7, 8]);
  assert.equal(server.channel.release(reused), true);
  assert.equal(server.channel.release(new Uint8Array(4)), false);
});

test('收流期间层名已被占用，吊销后忽略迟到的结束事件', async () => {
  const channel = createBinaryFrameChannel();
  const id = channel.newId();
  const requestForFrame = () => Object.assign(new PassThrough(), {
    url: `/__beiming/frame/${id}/color`, method: 'POST', headers: { 'content-length': '2' },
  });
  const response = () => ({ writeHead(code) { this.status = code; return this; }, end() {} });
  const first = requestForFrame(), result = response();
  const reading = channel.handle(first, result);
  first.write(Buffer.of(7));
  const duplicate = response();
  await channel.handle(requestForFrame(), duplicate);
  assert.equal(duplicate.status, 409);
  assert.throws(() => channel.deliver(id, 'color', Uint8Array.of(2)), /409/);
  channel.drop(id);
  first.end(Buffer.of(8));
  await reading;
  assert.equal(result.status, 404);
  assert.equal(channel.pending(), 0);
});

test('直接传输独占缓冲并校验层名', () => {
  const channel = createBinaryFrameChannel(), id = channel.newId();
  const source = Buffer.of(1, 2);
  assert.throws(() => channel.deliver(id, 'bad name', source), /非法帧名/);
  channel.deliver(id, 'color', source);
  source.fill(0);
  const first = channel.take(id, 'color');
  assert.deepEqual([...first], [1, 2]);
  assert.equal(channel.release(first), true);
  assert.equal(channel.release(first), false);
  channel.deliver(id, 'depth', Buffer.of(3, 4));
  channel.deliver(id, 'normal', Buffer.of(5, 6));
  assert.deepEqual([...channel.take(id, 'depth')], [3, 4]);
  assert.deepEqual([...channel.take(id, 'normal')], [5, 6]);
});
