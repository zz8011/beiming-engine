// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createV4ControlPlane, createV4HttpServer } from './server.mjs';
import { serveJailedFile } from './server-helpers.mjs';
import { constants } from 'node:fs';

const spec = { irVersion: '1.0', id: 'example', seed: 0, output: { size: [2, 2], fps: '24/1', frames: 2 },
  shots: [{ id: 'shot', in: 0, out: 2, backend: 'page', module: 'shot.mjs', colorRef: 'srgb' }] };
async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-server-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
async function serve(t, opts) {
  const server = createV4HttpServer(opts);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('冷启动首个请求直接按 last-event-id 恢复事件', async (t) => {
  const dataDir = await directory(t);
  const old = createV4ControlPlane({ dataDir });
  await old.compileOpen({ id: 'f' });
  await old.commitFilm('f');
  const base = await serve(t, { dataDir });
  const res = await fetch(`${base}/v1/films/f/events?once=true`, { headers: { 'last-event-id': '1' } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /^id: 2\n/);
  assert.doesNotMatch(text, /id: 1\n/);
});

test('探帧通道与修订号对应渲染开始时的文档', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const plane = createV4ControlPlane({ async probeRenderer({ doc, channel }) {
    entered.resolve(); await release.promise; return { module: doc.shots[0].module, channel };
  } });
  await plane.compileOpen({ id: 'f', spec });
  const pending = plane.probe('f', { channel: 'depth' });
  await entered.promise;
  try { await plane.commitFilm('f', { ops: [{ op: 'set', path: 'shots/shot/module', value: 'next.mjs' }] }); }
  finally { release.resolve(); }
  const res = await pending;
  assert.deepEqual([res.rev, res.baseRev, res.receipt.rev, res.meta.rev, res.preview], [1, 1, 1, 1, { module: 'shot.mjs', channel: 'depth' }]);
});

test('dry-run、Layer-A 检查与正式提交共用资产摘要验证', async () => {
  const assetMeta = { hero: { digestMismatch: false } };
  const plane = createV4ControlPlane({ assetMeta });
  await plane.compileOpen({ id: 'f', spec: { ...spec, hero: 'asset:hero' } });
  assetMeta.hero.digestMismatch = true;
  const report = await plane.inspectFilm('f', { kind: 'layer-a' });
  assert.equal(report.diagnostics[0]?.code, 'VERIFY_ASSET_DIGEST_MISMATCH');
  for (const method of ['compileDryRun', 'commitFilm']) await assert.rejects(plane[method]('f'), { code: 'VERIFY_ASSET_DIGEST_MISMATCH' });
});

test('提交与冷启动后 lock 及 runHandler 对应当前文档，编译失败清空旧计划', async (t) => {
  const opts = { dataDir: await directory(t), runHandler: ({ film }) => film.plan?.lockHash };
  const plane = createV4ControlPlane(opts);
  const opened = await plane.compileOpen({ id: 'f', spec });
  await plane.commitFilm('f', { ops: [{ op: 'set', path: 'seed', value: 2 }] });
  const { lockHash } = await plane.compileRead('f', { view: 'lock' });
  assert.match(lockHash, /^sha256:/);
  assert.notEqual(lockHash, opened.lockHash);
  const cold = createV4ControlPlane(opts);
  assert.equal((await cold.runAction('f', { action: 'render' })).result, lockHash);
  await plane.commitFilm('f', { film: { ...spec, shots: [] } });
  assert.equal((await plane.compileRead('f', { view: 'lock' })).lockHash, null);
});

test('wait=0 在处理器完成前返回可查询 jobId，取消传播至处理器并保持终态', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const plane = createV4ControlPlane({ async runHandler(ctx) {
    entered.resolve(ctx); await release.promise; return 'done';
  } });
  await plane.compileOpen({ id: 'f' });
  const pending = plane.runAction('f', { action: 'render', wait: 0 });
  const ctx = await entered.promise;
  try {
    const early = await Promise.race([pending, nextTurn().then(() => null)]);
    assert.equal(early?.jobId, ctx.jobId);
    assert.equal(plane.getJob(early.jobId).job.status, 'running');
    await plane.cancelJob(early.jobId);
    assert.equal(ctx.signal.aborted, true);
  } finally { release.resolve(); await pending; }
  await nextTurn();
  assert.equal(plane.getJob(ctx.jobId).job.status, 'cancelled');
  assert.deepEqual(plane.films.get('f').events.filter((e) => e.type === 'job.state').map((e) => e.payload.status), ['running', 'cancelled']);
});

test('搜索按 renderMode 与显式 backend 交集筛选', async () => {
  const plane = createV4ControlPlane();
  const find = (backends) => plane.indexSearch({ q: 'beiming-webgpu', ns: 'capability', constraints: { renderMode: 'pathtrace', backends } });
  assert.ok(!(await find()).items.some((item) => item.id === 'cap:backend:beiming-webgpu'));
  assert.equal((await find(['webgpu'])).totalMatches, 0);
  const hits = await plane.indexSearch({ q: 'beiming-pt', constraints: { renderMode: 'pathtrace', backends: ['pathtrace'] } });
  assert.ok(hits.items.some((item) => item.id === 'cap:backend:beiming-pt'));
});

test('超出请求体上限的响应关闭连接', async (t) => {
  const base = await serve(t, { bodyLimit: 2, logSink: { write() {} } });
  const res = await fetch(`${base}/v1/films`, { method: 'POST', body: '{"id":"f"}' });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('connection'), 'close');
  await res.text();
});

test('静态文件经只读句柄读取，平台支持时开启 O_NOFOLLOW', async (t) => {
  const dir = await directory(t);
  await fs.writeFile(path.join(dir, 'doc.txt'), 'ok');
  const open = t.mock.method(fs, 'open');
  await serveJailedFile({ writeHead() {}, end(body) { assert.equal(String(body), 'ok'); } }, dir, ['doc.txt']);
  assert.equal(open.mock.callCount(), 1);
  const flags = open.mock.calls[0].arguments[1];
  if (constants.O_NOFOLLOW) assert.equal(flags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
});

test('SSE 仅向已发出响应头且连接可写的订阅者发送事件', async () => {
  const plane = createV4ControlPlane();
  await plane.compileOpen({ id: 'f' });
  const calls = [];
  for (const state of [{ headersSent: true }, { headersSent: false }, { headersSent: true, destroyed: true }]) {
    plane.films.get('f').sseClients.add({ ...state, write() { calls.push(state); } });
  }
  await plane.emitEvent('f', 'test');
  assert.deepEqual(calls, [{ headersSent: true }]);
});
