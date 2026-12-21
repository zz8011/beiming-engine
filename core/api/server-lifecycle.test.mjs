// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { createV4ControlPlane, createV4HttpServer } from './server.mjs';
import { createV4McpServer } from './mcp.mjs';
import { attachGracefulClose, saveJob, serveJailedFile, toFilmIr } from './server-helpers.mjs';
import http from 'node:http';
import { compile as compileVerb } from './verbs.mjs';
import { registerBuiltinBackends } from '../backends/index.mjs';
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
  assert.deepEqual((await cold.getJobAsync(run.jobId)).job, plane.getJob(run.jobId).job);
  const metrics = await cold.inspectFilm('f');
  assert.deepEqual([metrics.render.jobId, metrics.render.current, metrics.render.frames], [run.jobId, true, 2]);
  await cold.commitFilm('f', { ops: [{ op: 'set', path: 'seed', value: 9 }] });
  assert.equal((await cold.inspectFilm('f')).render.current, false, '文档改了以后，旧成片标成不是当前版本');

  await fs.writeFile(path.join(dataDir, 'jobs', 'j_0000abcd.json'), JSON.stringify({ id: 'j_0000abcd', filmId: 'f', action: 'render', status: 'running', createdAt: '2026-01-01T00:00:00.000Z' }));
  const { job } = await createV4ControlPlane(opts).getJobAsync('j_0000abcd');
  assert.equal(job.status, 'failed');
  assert.match(job.error, /重启/);
  await fs.writeFile(path.join(dataDir, 'escape.json'), '{"id":"x","status":"succeeded"}');
  await assert.rejects(cold.getJobAsync('../escape'), (err) => err.code === 'NOT_FOUND');

  // 重启后去“取消”一份早已成功的作业：状态不变，成片记录还在（没读过影片的新进程也一样）。
  const later = createV4ControlPlane(opts);
  assert.equal((await later.cancelJob(run.jobId)).status, 'succeeded');
  assert.equal((await createV4ControlPlane(opts).getJobAsync(run.jobId)).job.status, 'succeeded');
  // 一份写坏的作业文件只当它不存在，别的影片指标照常能查。
  await fs.writeFile(path.join(dataDir, 'jobs', 'j_0000dead.json'), '{"id":"j_0000dead","stat');
  await assert.rejects(later.getJobAsync('j_0000dead'), (err) => err.code === 'NOT_FOUND');
  assert.equal((await later.inspectFilm('f')).render.jobId, run.jobId);
});

test('wait=0 出片刚成功、落盘还没写完时，指标已经查得到这次成片', async (t) => {
  const dataDir = await directory(t);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (...args) => { await sleep(40); return rename(...args); });
  const plane = createV4ControlPlane({ backends, dataDir, runHandler: () => ({ frames: 2 }) });
  t.after(() => plane.flush()); // 确定性排空后台落盘与事件写入，再让 directory() 清理临时目录
  await plane.compileOpen({ id: 'f', spec });
  const { jobId } = await plane.runAction('f', { action: 'render', wait: 0 });
  while ((await plane.getJob(jobId)).job.status === 'running') await nextTurn();
  assert.equal((await plane.inspectFilm('f')).render?.jobId, jobId);
  await plane.flush();
  assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'jobs', `${jobId}.json`), 'utf8')).status, 'succeeded');
});

test('server.close() 确定性等待 wait=0 延迟落盘与事件排空后再返回，且落盘未完时指标先可见', async (t) => {
  const dataDir = await directory(t);
  const persistEntered = Promise.withResolvers(), releasePersist = Promise.withResolvers();
  const rename = fs.rename.bind(fs);
  let jobRenames = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(path.dirname(String(to))) === 'jobs') {
      jobRenames += 1;
      if (jobRenames === 2) { persistEntered.resolve(); await releasePersist.promise; }
    }
    return rename(from, to);
  });
  const server = createV4HttpServer({ backends, dataDir, runHandler: () => ({ frames: 2 }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // t.after 按后进先出执行：异常退出时先放行落盘门禁，再等 server.close() 排空，最后才删除临时目录。
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.after(() => releasePersist.resolve());

  await server.controlPlane.compileOpen({ id: 'f', spec });
  const { jobId } = await server.controlPlane.runAction('f', { action: 'render', wait: 0 });
  await persistEntered.promise;
  assert.equal(server.controlPlane.getJob(jobId).job.status, 'succeeded');
  assert.equal((await server.controlPlane.inspectFilm('f')).render?.jobId, jobId, '落盘仍卡住时指标已可见');

  let closedDone = false;
  const closed = new Promise((resolve) => server.close(() => { closedDone = true; resolve(); }));
  await nextTurn();
  assert.equal(closedDone, false, '落盘未结算前 server.close() 不得提前返回');

  releasePersist.resolve();
  await closed;
  assert.equal(closedDone, true);
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'jobs')), [`${jobId}.json`]);
  assert.equal(JSON.parse(await fs.readFile(path.join(dataDir, 'jobs', `${jobId}.json`), 'utf8')).status, 'succeeded');
  const events = await fs.readFile(path.join(dataDir, 'films', 'f', 'events.ndjson'), 'utf8');
  assert.match(events, /"status":"succeeded"/);
});

test('wait=0 后台落盘失败时 server.close() 仍完整排空结算且不留临时文件', async (t) => {
  const dataDir = await directory(t);
  const failEntered = Promise.withResolvers();
  const rename = fs.rename.bind(fs);
  let jobRenames = 0;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(path.dirname(String(to))) === 'jobs') {
      jobRenames += 1;
      if (jobRenames === 2) {
        failEntered.resolve();
        throw new Error('EIO: simulated rename failure');
      }
    }
    return rename(from, to);
  });
  const errors = [];
  const server = createV4HttpServer({
    backends, dataDir,
    logSink: { write(line) { errors.push(line); } },
    runHandler: () => ({ frames: 2 }),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await server.controlPlane.compileOpen({ id: 'f', spec });
  const { jobId } = await server.controlPlane.runAction('f', { action: 'render', wait: 0 });
  await failEntered.promise;
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'jobs')), [`${jobId}.json`], '失败的原子写须清理临时文件');
  const persisted = JSON.parse(await fs.readFile(path.join(dataDir, 'jobs', `${jobId}.json`), 'utf8'));
  assert.equal(persisted.status, 'failed');
  assert.match(persisted.error, /rename/);
  assert.ok(errors.some((line) => line.includes('simulated rename failure')), '后台落盘异常仍须如实记录');
});

test('server.close() 后重新 listen() 再次 close() 会真实关闭新监听并排空', async (t) => {
  const server = createV4HttpServer({});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const firstPort = server.address().port;
  assert.equal(server.listening, true);
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  assert.equal(server.listening, false);

  // 同一次关停结束后重复 close 不得报错（兼容 t.after 幂等收尾）
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));

  // 重新 listen 后必须真正关闭新监听，不能复用已完成的旧 closePromise
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  assert.equal(server.listening, true);
  const secondPort = server.address().port;
  assert.ok(firstPort > 0 && secondPort > 0);
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  assert.equal(server.listening, false);
});

test('BE-PR298-P2-1/2：close 事件晚于 flush() 完成；停机结算后再 close 必再排空', async (t) => {
  const order = [];
  const controlPlane = { async flush() { await sleep(30); order.push('flush'); } };
  const server = attachGracefulClose(http.createServer(), controlPlane);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.on('close', () => order.push('close'));

  let cbDone = false;
  const closed = new Promise((resolve) => server.close((err) => { assert.equal(err, undefined); cbDone = true; resolve(); }));
  await sleep(10);
  assert.deepEqual(order, [], 'HTTP 关闭后、flush 未完成前不得发 close 事件');
  server.close(); // 同一次停机内的重复调用复用 in-flight，不重复排空
  await closed;
  assert.equal(cbDone, true);
  assert.deepEqual(order, ['flush', 'close'], 'close 事件与回调都必须晚于 flush() 完成');
  assert.equal(server.listening, false);

  // 未重新 listen：结算后 drain 已置空，第二次 close 必须再跑一次 flush，且回调显式收到 err === undefined（BE-PR301-P2-2）
  let secondDone = false;
  let secondErr = Symbol('unset');
  await new Promise((resolve) => server.close((err) => { secondErr = err; secondDone = true; resolve(); }));
  assert.equal(secondDone, true, '重复 close 保持幂等不报错');
  assert.equal(secondErr, undefined, '已监听并关停后的二次 close 回调必须显式收到 err === undefined');
  assert.deepEqual(order, ['flush', 'close', 'flush', 'close'], '二次 close 必须再次 flush');

  // 从未监听过的服务：第 1 次与第 2 次 close 均如实回报 ERR_SERVER_NOT_RUNNING，不得静默吞错（BE-PR301-P2-1）
  const fresh = attachGracefulClose(http.createServer(), controlPlane);
  fresh.on('close', () => order.push('close'));
  const before = order.length;
  const err = await new Promise((resolve) => fresh.close(resolve));
  assert.equal(err?.code, 'ERR_SERVER_NOT_RUNNING');
  assert.deepEqual(order.slice(before), ['flush', 'close'], '启动失败早退路径也必须先排空再回报错误');
  const beforeSecond = order.length;
  const err2 = await new Promise((resolve) => fresh.close(resolve));
  assert.equal(err2?.code, 'ERR_SERVER_NOT_RUNNING', '从未 listen() 过的服务第 2 次 close() 不得吞掉 ERR_SERVER_NOT_RUNNING');
  assert.deepEqual(order.slice(beforeSecond), ['flush', 'close'], '从未 listen() 过的二次 close 仍须先排空再回报错误');
  const concurrentFresh = await Promise.all([
    new Promise((resolve) => fresh.close(resolve)),
    new Promise((resolve) => fresh.close(resolve)),
  ]);
  assert.deepEqual(concurrentFresh.map((e) => e?.code), ['ERR_SERVER_NOT_RUNNING', 'ERR_SERVER_NOT_RUNNING']);
});

test('并发 close() 跨越异步 flush 边界只排空与发事件各 1 次，重新 listen() 后不被上一次停机误触发', async (t) => {
  let flushCalls = 0;
  let flushEntered = Promise.withResolvers();
  let releaseFlush = Promise.withResolvers();
  const controlPlane = {
    async flush() {
      flushCalls += 1;
      flushEntered.resolve();
      await releaseFlush.promise;
      await sleep(15);
    },
  };
  const server = attachGracefulClose(http.createServer(), controlPlane);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  t.after(() => releaseFlush.resolve());
  let closeEvents = 0;
  server.on('close', () => { closeEvents += 1; });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const settled = [false, false, false, false];
  const pending = [0, 1].map((idx) => new Promise((resolve) => server.close((err) => { settled[idx] = true; resolve(err); })));
  // 同步断言：复用闸门的并发 close() 若再调一次 rawClose，会各挂一个 once('close')
  assert.equal(server.listenerCount('close'), 1, '并发 close() 不得叠加 once(close) 监听器');
  await flushEntered.promise;
  // BE-PR301-P2-2：在真实异步 flush() 进行中（跨微任务/timer 边界，此时 server.listening 已为 false）追加并发 close()，击杀 M2
  pending.push(new Promise((resolve) => server.close((err) => { settled[2] = true; resolve(err); })));
  await sleep(10);
  pending.push(new Promise((resolve) => server.close((err) => { settled[3] = true; resolve(err); })));
  assert.deepEqual(settled, [false, false, false, false], '异步 flush 未完成前，所有并发 close() 回调均不得提前结算');
  assert.equal(closeEvents, 0, '异步 flush 未完成前不得发出 close 事件');
  assert.equal(flushCalls, 1, '并发 close() 必须复用同一 in-flight flush()，不得重入');

  releaseFlush.resolve();
  const results = await Promise.all(pending);
  assert.deepEqual(results, [undefined, undefined, undefined, undefined], '并发 close() 回调必须全部收到 err === undefined');
  assert.deepEqual(settled, [true, true, true, true]);
  assert.equal(flushCalls, 1, '同一次停机的并发 close() 只能执行 1 次 flush()');
  await nextTurn();
  assert.equal(closeEvents, 1, '同一次停机的并发 close() 只能发 1 次 close 事件');
  assert.equal(server.listenerCount('close'), 1, '放行后不得残留 once(close) 监听器');

  // 为 t.after 收尾准备已放行的门禁，避免重新 listen 后测试结束阻塞
  flushEntered = Promise.withResolvers();
  releaseFlush = Promise.withResolvers();
  releaseFlush.resolve();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  await nextTurn(); await sleep(10);
  assert.equal(closeEvents, 1, '重新 listen() 后不得被上一次停机的残余 emitCloseNT 误触发 close');
  assert.equal(server.listening, true);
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

test('P1-1: cancelJob 在影片未水合时仍显式落盘，终态作业不被覆盖且跨重启保持一致', async (t) => {
  const dataDir = await directory(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const plane = createV4ControlPlane({
    backends,
    dataDir,
    async runHandler(ctx) {
      entered.resolve(ctx);
      await release.promise;
      return { frames: 2 };
    },
  });
  await plane.compileOpen({ id: 'f', spec });
  const pending = plane.runAction('f', { action: 'render', wait: 0 });
  const ctx = await entered.promise;
  try {
    // 模拟影片尚未水合（films.get('f') 为空，emitEvent 会直接返回 null）：取消仍须显式写盘。
    plane.films.delete('f');
    const base = await serve(t, { controlPlane: plane });
    const res = await fetch(`${base}/v1/jobs/${ctx.jobId}`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, jobId: ctx.jobId, status: 'cancelled' });
  } finally {
    release.resolve();
    await pending;
  }
  const cold = createV4ControlPlane({ backends, dataDir });
  assert.equal((await cold.getJobAsync(ctx.jobId)).job.status, 'cancelled', '重启后仍须读到 cancelled，不得退回 running/failed');

  // 终态（succeeded）在冷启动未水合影片时收到 DELETE：状态不变且重启后仍为 succeeded。
  const donePlane = createV4ControlPlane({ backends, dataDir, runHandler: () => ({ frames: 2 }) });
  await donePlane.compileOpen({ id: 'f_done', spec });
  const doneRun = await donePlane.runAction('f_done', { action: 'render' });
  const coldBase = await serve(t, { backends, dataDir });
  const cancelRes = await fetch(`${coldBase}/v1/jobs/${doneRun.jobId}`, { method: 'DELETE' });
  assert.deepEqual(await cancelRes.json(), { ok: true, jobId: doneRun.jobId, status: 'succeeded' });
  const afterRes = await fetch(`${coldBase}/v1/jobs/${doneRun.jobId}`);
  assert.equal((await afterRes.json()).job.status, 'succeeded');
});

test('P1-2: 公开 SDK plane.getJob(id) 保持同步签名，冷启动读盘走 getJobAsync 与 HTTP/MCP', async (t) => {
  const dataDir = await directory(t);
  const plane = createV4ControlPlane({ backends, dataDir, runHandler: () => ({ frames: 2 }) });
  await plane.compileOpen({ id: 'f', spec });
  const run = await plane.runAction('f', { action: 'render' });
  const syncRes = plane.getJob(run.jobId);
  assert.equal(syncRes instanceof Promise, false, 'plane.getJob(id) 必须同步返回对象，而非 Promise');
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.job.status, 'succeeded');
  assert.throws(() => plane.getJob('j_00000000'), { code: 'NOT_FOUND' }, '不存在的作业同步抛 NOT_FOUND');

  // 冷启动实例：内存未命中时同步 getJob 抛 NOT_FOUND，异步 getJobAsync / HTTP / MCP 均可从磁盘读回。
  const cold = createV4ControlPlane({ backends, dataDir });
  assert.throws(() => cold.getJob(run.jobId), { code: 'NOT_FOUND' });
  assert.equal((await cold.getJobAsync(run.jobId)).job.status, 'succeeded');
  const base = await serve(t, { controlPlane: cold });
  const httpRes = await fetch(`${base}/v1/jobs/${run.jobId}`);
  assert.equal((await httpRes.json()).job.status, 'succeeded');
  const mcp = createV4McpServer({ controlPlane: createV4ControlPlane({ backends, dataDir }) });
  const rpc = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'job', arguments: { jobId: run.jobId } } });
  assert.equal(JSON.parse(rpc.result.content[0].text).job.status, 'succeeded');
});

test('P1-7: 不带 spec 的 compileOpen({id}) 建默认片并渲染后，lockHash 与 metrics.render.current 跨重启一致', async (t) => {
  const dataDir = await directory(t);
  const webgpuBackends = createRenderBackendRegistry({ builtins: false });
  registerBuiltinBackends(webgpuBackends, { only: ['beiming-webgpu'] });
  const opts = {
    backends: webgpuBackends,
    dataDir,
    // 与 beiming/api/render-runtime.mjs 一致：从影片文档实编得出 plan.lockHash
    runHandler: ({ film }) => ({ lockHash: compileVerb(toFilmIr(film.doc), { backendRegistry: webgpuBackends }).plan.lockHash, frames: 24 }),
  };
  const plane = createV4ControlPlane(opts);
  const opened = await plane.compileOpen({ id: 'def1' });
  assert.match(opened.lockHash ?? '', /^sha256:/, '默认建片也须经 compileWorkspace 编译出 lockHash');
  assert.equal((await plane.compileRead('def1', { view: 'lock' })).lockHash, opened.lockHash);

  const run = await plane.runAction('def1', { action: 'render' });
  assert.equal(run.status, 'succeeded');
  const before = await plane.inspectFilm('def1', { kind: 'metrics' });
  assert.equal(before.render.current, true, '重启前 metrics.render.current 必须为 true');

  const cold = createV4ControlPlane(opts);
  assert.equal((await cold.compileRead('def1', { view: 'lock' })).lockHash, opened.lockHash, '重启前后 lockHash 必须一致');
  const after = await cold.inspectFilm('def1', { kind: 'metrics' });
  assert.equal(after.render.current, true, '重启后 metrics.render.current 同样为 true，不得翻转');

  await cold.commitFilm('def1', { ops: [{ op: 'set', path: 'seed', value: 7 }] });
  assert.equal((await cold.inspectFilm('def1', { kind: 'metrics' })).render.current, false, '改片后旧成片应标为非当前');
});
