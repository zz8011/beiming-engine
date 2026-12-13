// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { createV4ControlPlane, createV4HttpServer } from './server.mjs';
import { saveJob, serveJailedFile } from './server-helpers.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';
import { constants } from 'node:fs';

const spec = { irVersion: '1.0', id: 'example', seed: 0, output: { size: [2, 2], fps: '24/1', frames: 2 },
  shots: [{ id: 'shot', in: 0, out: 2, backend: 'page', module: 'shot.mjs', colorRef: 'srgb' }] };
// 样例镜头用网页后端：内核里它只有占位，要显式登记进注册表，控制面才认它可用。
const backends = createRenderBackendRegistry();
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
  const plane = createV4ControlPlane({ backends, async probeRenderer({ doc, channel }) {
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
  const plane = createV4ControlPlane({ backends, assetMeta });
  await plane.compileOpen({ id: 'f', spec: { ...spec, hero: 'asset:hero' } });
  assetMeta.hero.digestMismatch = true;
  const report = await plane.inspectFilm('f', { kind: 'layer-a' });
  assert.equal(report.diagnostics[0]?.code, 'VERIFY_ASSET_DIGEST_MISMATCH');
  for (const method of ['compileDryRun', 'commitFilm']) await assert.rejects(plane[method]('f'), { code: 'VERIFY_ASSET_DIGEST_MISMATCH' });
});

test('提交与冷启动后 lock 及 runHandler 对应当前文档，编译失败清空旧计划', async (t) => {
  const opts = { backends, dataDir: await directory(t), runHandler: ({ film }) => film.plan?.lockHash };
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
    assert.equal((await plane.getJob(early.jobId)).job.status, 'running');
    await plane.cancelJob(early.jobId);
    assert.equal(ctx.signal.aborted, true);
  } finally { release.resolve(); await pending; }
  await nextTurn();
  assert.equal((await plane.getJob(ctx.jobId)).job.status, 'cancelled');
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

test('作业落盘：重启后查得到；落盘时还在跑的读回来算失败；作业号不能带路径', async (t) => {
  const dataDir = await directory(t);
  const opts = { backends, dataDir, runHandler: ({ film }) => ({ lockHash: film.plan.lockHash, frames: 2 }) };
  const plane = createV4ControlPlane(opts);
  await plane.compileOpen({ id: 'f', spec });
  assert.equal((await plane.inspectFilm('f')).render, null, '还没出过片');
  const run = await plane.runAction('f', { action: 'render' });
  const cold = createV4ControlPlane(opts);
  assert.deepEqual((await cold.getJob(run.jobId)).job, (await plane.getJob(run.jobId)).job);
  const metrics = await cold.inspectFilm('f');
  assert.deepEqual([metrics.render.jobId, metrics.render.current, metrics.render.frames], [run.jobId, true, 2]);
  await cold.commitFilm('f', { ops: [{ op: 'set', path: 'seed', value: 9 }] });
  assert.equal((await cold.inspectFilm('f')).render.current, false, '文档改了以后，旧成片标成不是当前版本');

  await fs.writeFile(path.join(dataDir, 'jobs', 'j_0000abcd.json'), JSON.stringify({ id: 'j_0000abcd', filmId: 'f', action: 'render', status: 'running', createdAt: '2026-01-01T00:00:00.000Z' }));
  const { job } = await createV4ControlPlane(opts).getJob('j_0000abcd');
  assert.equal(job.status, 'failed');
  assert.match(job.error, /重启/);
  await fs.writeFile(path.join(dataDir, 'escape.json'), '{"id":"x","status":"succeeded"}');
  await assert.rejects(cold.getJob('../escape'), (err) => err.code === 'NOT_FOUND');

  // 重启后去“取消”一份早已成功的作业：状态不变，成片记录还在（没读过影片的新进程也一样）。
  const later = createV4ControlPlane(opts);
  assert.equal((await later.cancelJob(run.jobId)).status, 'succeeded');
  assert.equal((await createV4ControlPlane(opts).getJob(run.jobId)).job.status, 'succeeded');
  // 一份写坏的作业文件只当它不存在，别的影片指标照常能查。
  await fs.writeFile(path.join(dataDir, 'jobs', 'j_0000dead.json'), '{"id":"j_0000dead","stat');
  await assert.rejects(later.getJob('j_0000dead'), (err) => err.code === 'NOT_FOUND');
  assert.equal((await later.inspectFilm('f')).render.jobId, run.jobId);
});

test('wait=0 出片刚成功、落盘还没写完时，指标已经查得到这次成片', async (t) => {
  const dataDir = await directory(t);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (...args) => { await sleep(40); return rename(...args); });
  const plane = createV4ControlPlane({ backends, dataDir, runHandler: () => ({ frames: 2 }) });
  await plane.compileOpen({ id: 'f', spec });
  const { jobId } = await plane.runAction('f', { action: 'render', wait: 0 });
  while ((await plane.getJob(jobId)).job.status === 'running') await nextTurn();
  assert.equal((await plane.inspectFilm('f')).render?.jobId, jobId);
  await sleep(120); // 等排着队的落盘写完，再让临时目录被清掉
});

test('同一份作业连着落盘两次：先发的写得慢，也盖不掉后发的状态', async (t) => {
  const dataDir = await directory(t);
  const rename = fs.rename.bind(fs);
  let slowFirst = true;
  t.mock.method(fs, 'rename', async (...args) => { if (slowFirst) { slowFirst = false; await sleep(40); } return rename(...args); });
  const job = { id: 'j_00000001', filmId: 'f', action: 'render', status: 'running' };
  const first = saveJob(dataDir, job);
  job.status = 'cancelled';
  await Promise.all([first, saveJob(dataDir, job)]);
  assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'jobs', 'j_00000001.json'), 'utf8')).status, 'cancelled');
});

test('工作台地址不带末尾斜杠时跳到带斜杠的地址，查询参数原样带上', async (t) => {
  const base = await serve(t, {});
  const res = await fetch(`${base}/workbench?film=f&shot=s01`, { redirect: 'manual' });
  assert.deepEqual([res.status, res.headers.get('location'), res.headers.get('cache-control')], [308, '/workbench/?film=f&shot=s01', 'no-store']); // 地址里可能带令牌，跳转不许被缓存
  assert.equal((await fetch(`${base}/workbench?film=f`)).headers.get('content-type'), 'text/html; charset=utf-8');
});

test('网页后端在内核里只有占位：没登记宿主时能力清单报需要适配，登记后才算可用', async () => {
  const status = async (opts) => (await createV4ControlPlane(opts).capabilities()).backends.find((b) => b.id === 'beiming-page').status;
  assert.equal(await status({}), 'adapter-required');
  assert.equal(await status({ backends }), 'available');
});
