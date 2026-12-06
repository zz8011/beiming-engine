// pull-lease/0.1 无状态拉取租约协议测试：端到端调度、节点失联与断点续传故障恢复、服务重启恢复、Bearer 鉴权、413/404/405/500、超时与无挂起句柄。
// 绝不导入 beiming/api/*；所有 server / socket / 临时目录均在 t.after 中干净关闭。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  JobInterfaceError,
  PULL_LEASE_FORMAT,
  PullLeaseError,
  createLocalPullQueue,
  createPullLeaseClient,
  createPullLeaseHandler,
  createPullLeaseServer,
} from './index.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 客户端在发请求之前就拒下的参数错误是 JobInterfaceError（usage.bad-argument）；服务端交回的才是 PullLeaseError
const rejectedUsage = (err) => err instanceof JobInterfaceError && !(err instanceof PullLeaseError) && err.code === 'usage.bad-argument';
const SAMPLE_ENVELOPE = {
  idempotencyKey: 'shot-01-rev1',
  pool: 'render-gpu',
  lane: 'pathtrace',
  capsRequired: ['bvh', 'exr'],
  localityGroup: 'local',
  maxWallMs: 120_000,
  payload: { filmId: 'film_01', shot: 's01' },
};

test('pull-lease/0.1 端到端全链路：enqueue → claim → heartbeat → complete → getJob', async (t) => {
  let now = 100_000;
  const queue = createLocalPullQueue(null, { clock: () => now, defaultLeaseMs: 10_000 });
  const srv = await createPullLeaseServer({ queue });
  t.after(() => srv.close());

  const dispatcher = createPullLeaseClient({ baseUrl: srv.url });
  const worker = createPullLeaseClient({ baseUrl: srv.url, workerId: 'worker-01' });

  const enqueued = await dispatcher.enqueue(SAMPLE_ENVELOPE);
  assert.equal(enqueued.deduplicated, false);
  assert.equal(enqueued.state, 'queued');

  const dedup = await dispatcher.enqueue(SAMPLE_ENVELOPE);
  assert.equal(dedup.deduplicated, true);
  assert.equal(dedup.jobId, enqueued.jobId);

  const lease = await worker.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  assert.equal(lease.jobId, enqueued.jobId);
  assert.equal(lease.workerId, 'worker-01');
  assert.equal(lease.attempt, 1);
  assert.equal(lease.expiresAt, 110_000);

  now = 105_000;
  const part = { uri: `cas://sha256/${'1'.repeat(64)}`, kind: 'frame', frame: 1 };
  const hb = await worker.heartbeat(lease.leaseId, { progress: { done: 1, total: 2 }, partialArtifacts: [part], extendMs: 15_000 });
  assert.equal(hb.expiresAt, 120_000);
  assert.deepEqual(hb.partialArtifacts, [part]);

  const outcome = { outputUri: `cas://sha256/${'2'.repeat(64)}`, frames: 2 };
  const completed = await worker.complete(lease.leaseId, outcome);
  assert.equal(completed.state, 'succeeded');
  assert.deepEqual(completed.outcome, outcome);

  const fetched = await dispatcher.getJob(enqueued.jobId);
  assert.equal(fetched.state, 'succeeded');
  assert.deepEqual(fetched.partialArtifacts, [part]);
  assert.deepEqual(fetched.outcome, outcome);

  // close 幂等
  await srv.close();
  await srv.close();
});

test('拉取客户端和 HTTP 处理器仅转发业务字段和三个围栏字段', async t => {
  const received = [];
  const capture = (...args) => { received.push(args.at(-1)); return {}; };
  const queue = { ...createLocalPullQueue(null), heartbeat: capture, complete: capture, fail: capture };
  const srv = await createPullLeaseServer({ queue });
  t.after(() => srv.close());
  const client = createPullLeaseClient({ baseUrl: srv.url });
  const fence = { epoch: 2, leaseEpoch: 2, fencingToken: 2 };
  await client.complete('lease', {}, { ...fence, extra: () => {} });
  assert.deepEqual(received.pop(), fence);
  for (const action of ['heartbeat', 'complete', 'fail']) {
    const res = await fetch(`${srv.url}/pull-lease/v0.1/leases/lease/${action}`, {
      method: 'POST', body: JSON.stringify({ ...fence, progress: 1, extendMs: 30, partialArtifacts: [], retryable: true, extra: 'discard' }),
    });
    assert.equal(res.status, 200);
    const expected = { heartbeat: { progress: 1, extendMs: 30, partialArtifacts: [] }, complete: {}, fail: { retryable: true } };
    assert.deepEqual(received.pop(), { ...expected[action], ...fence });
  }
});

test('pull-lease/0.1 故障恢复集成：节点 A 失联租约过期，迟到提交被 409 拒收，节点 B 继承 partialArtifacts 续渲完成', async (t) => {
  let now = 200_000;
  const queue = createLocalPullQueue(null, { clock: () => now, defaultLeaseMs: 5_000, maxAttempts: 3 });
  const srv = await createPullLeaseServer({ queue });
  t.after(() => srv.close());

  const clientA = createPullLeaseClient({ baseUrl: srv.url, workerId: 'worker-a' });
  const clientB = createPullLeaseClient({ baseUrl: srv.url, workerId: 'worker-b' });

  const { jobId } = await clientA.enqueue({ ...SAMPLE_ENVELOPE, idempotencyKey: 'failover-01' });
  const leaseA = await clientA.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  assert.equal(leaseA.attempt, 1);

  const flushed = [
    { uri: `cas://sha256/${'a'.repeat(64)}`, shot: 's01', frames: [0, 1] },
    { uri: `cas://sha256/${'b'.repeat(64)}`, shot: 's01', frames: [2, 3] },
  ];
  now = 202_000;
  const hbA = await clientA.heartbeat(leaseA.leaseId, { progress: { framesDone: 4 }, partialArtifacts: flushed });
  assert.equal(hbA.expiresAt, 207_000);

  // 模拟节点 A 失联，时钟推进越过 expiresAt
  now = 207_001;

  // 节点 A 迟到的 heartbeat / complete / fail 全被服务端以 HTTP 409 + busy.lease-expired 拒收
  for (const call of [
    () => clientA.heartbeat(leaseA.leaseId, { progress: { framesDone: 5 } }),
    () => clientA.complete(leaseA.leaseId, { stolen: true }),
    () => clientA.fail(leaseA.leaseId, 'late error', { retryable: false }),
  ]) {
    await assert.rejects(
      call,
      (err) => err instanceof PullLeaseError && err.status === 409 && err.code === 'busy.lease-expired' && err.exitCode === 5,
    );
  }

  // 节点 B 拉取：隐式收回过期租约，签发第 2 轮新租约并携带节点 A 已冲刷的中间产物
  const leaseB = await clientB.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  assert.equal(leaseB.jobId, jobId);
  assert.equal(leaseB.attempt, 2);
  assert.notEqual(leaseB.leaseId, leaseA.leaseId);
  assert.deepEqual(leaseB.partialArtifacts, flushed);

  // 节点 B 追加剩余片段并完成提交
  const tail = { uri: `cas://sha256/${'c'.repeat(64)}`, shot: 's01', frames: [4, 5] };
  await clientB.heartbeat(leaseB.leaseId, { progress: { framesDone: 6 }, partialArtifacts: [tail] });
  const done = await clientB.complete(leaseB.leaseId, { finalUri: `cas://sha256/${'d'.repeat(64)}` });
  assert.equal(done.state, 'succeeded');
  assert.equal(done.attempt, 2);
  assert.deepEqual(done.partialArtifacts, [...flushed, tail]);
});

test('pull-lease/0.1 服务端重启恢复与 fail 重试耗尽', async (t) => {
  let now = 300_000;
  const qDir = path.join(makeTempDir(t, 'bm-pl-persist-'), 'queue');
  const srv1 = await createPullLeaseServer({
    queue: createLocalPullQueue(qDir, { clock: () => now, defaultLeaseMs: 8_000, maxAttempts: 2 }),
  });
  const c1 = createPullLeaseClient({ baseUrl: srv1.url, workerId: 'w-1' });
  const { jobId } = await c1.enqueue({ ...SAMPLE_ENVELOPE, idempotencyKey: 'restart-01' });
  const lease1 = await c1.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  const art = { uri: `cas://sha256/${'e'.repeat(64)}` };
  await c1.heartbeat(lease1.leaseId, { partialArtifacts: [art] });
  await srv1.close();

  // 使用同一持久化目录重启服务
  const srv2 = await createPullLeaseServer({
    queue: createLocalPullQueue(qDir, { clock: () => now, defaultLeaseMs: 8_000, maxAttempts: 2 }),
  });
  t.after(() => srv2.close());
  const c2 = createPullLeaseClient({ baseUrl: srv2.url, workerId: 'w-2' });

  const jobBefore = await c2.getJob(jobId);
  assert.equal(jobBefore.state, 'leased');
  assert.deepEqual(jobBefore.partialArtifacts, [art]);

  // 可重试失败 → 回队，w-2 接管第 2 轮，再以不可重试失败结束
  const retried = await c2.fail(lease1.leaseId, { code: 'failure.source-worker', message: '瞬时故障' }, { retryable: true });
  assert.equal(retried.state, 'queued');

  const lease2 = await c2.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  assert.equal(lease2.attempt, 2);
  assert.deepEqual(lease2.partialArtifacts, [art]);

  const terminal = await c2.fail(lease2.leaseId, '不可恢复错误', { retryable: false });
  assert.equal(terminal.state, 'failed');
  assert.equal(terminal.lastError.message, '不可恢复错误');
});

test('pull-lease/0.1 Bearer 鉴权：缺失或错误令牌全拒 403 + auth.policy-denied', async (t) => {
  const queue = createLocalPullQueue();
  const token = `tok-${randomUUID()}`;
  const wrongToken = `tok-${randomUUID()}`;
  const srv = await createPullLeaseServer({ queue, authToken: token });
  t.after(() => srv.close());

  const noAuth = createPullLeaseClient({ baseUrl: srv.url, workerId: 'w1' });
  const wrongAuth = createPullLeaseClient({ baseUrl: srv.url, authToken: wrongToken, workerId: 'w1' });
  const validAuth = createPullLeaseClient({ baseUrl: srv.url, authToken: token, workerId: 'w1' });

  for (const client of [noAuth, wrongAuth]) {
    await assert.rejects(
      () => client.enqueue(SAMPLE_ENVELOPE),
      (err) => err instanceof PullLeaseError && err.status === 403 && err.code === 'auth.policy-denied' && err.exitCode === 4,
    );
    await assert.rejects(
      () => client.getJob('j-missing'),
      (err) => err instanceof PullLeaseError && err.status === 403 && err.code === 'auth.policy-denied',
    );
  }

  // 非 Bearer 格式请求头也拒 403
  const res = await fetch(`${srv.url}/pull-lease/v0.1/jobs/j-any`, { headers: { authorization: `Basic ${token}` } });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.format, PULL_LEASE_FORMAT);
  assert.equal(body.ok, false);
  assert.equal(body.error.code, 'auth.policy-denied');

  // 正确令牌放行
  const { jobId } = await validAuth.enqueue(SAMPLE_ENVELOPE);
  const got = await validAuth.getJob(jobId);
  assert.equal(got.jobId, jobId);
});

test('pull-lease/0.1 边界与错误码映射：413 超限、404/405、400 畸形 JSON、500 隐去内部细节', async (t) => {
  const queue = createLocalPullQueue();
  const srv = await createPullLeaseServer({ queue, maxBodyBytes: 256 });
  t.after(() => srv.close());

  const client = createPullLeaseClient({ baseUrl: srv.url, workerId: 'w1' });

  // 请求体超过 maxBodyBytes → 413 + usage.bad-argument（含带 content-length 与分块流式两种）
  await assert.rejects(
    () => client.enqueue({ ...SAMPLE_ENVELOPE, payload: { pad: 'x'.repeat(512) } }),
    (err) => err instanceof PullLeaseError && err.status === 413 && err.code === 'usage.bad-argument',
  );

  const chunked413 = await new Promise((resolve, reject) => {
    const req = http.request(`${srv.url}/pull-lease/v0.1/enqueue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      reject(err);
    });
    req.write('{"pad":"');
    req.end(`${'y'.repeat(400)}"}`);
  });
  assert.equal(chunked413.status, 413);
  assert.equal(chunked413.body.error.code, 'usage.bad-argument');

  // 超限拒收后服务端仍保持健康，可继续处理正常请求
  const { jobId } = await client.enqueue(SAMPLE_ENVELOPE);
  assert.equal((await client.getJob(jobId)).state, 'queued');

  // 404 不存在的作业与未知路径
  await assert.rejects(
    () => client.getJob('j-nonexistent'),
    (err) => err instanceof PullLeaseError && err.status === 404 && err.code === 'usage.bad-argument',
  );
  const unknown = await fetch(`${srv.url}/pull-lease/v0.1/no-such-route`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, 'usage.bad-argument');

  // 405 方法不对带 Allow 头
  const wrongMethod = await fetch(`${srv.url}/pull-lease/v0.1/enqueue`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST');
  assert.equal((await wrongMethod.json()).error.code, 'usage.bad-argument');

  // 400 非法 JSON 与非对象 JSON
  const badJson = await fetch(`${srv.url}/pull-lease/v0.1/enqueue`, { method: 'POST', body: '{broken' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, 'usage.bad-argument');

  const arrayJson = await fetch(`${srv.url}/pull-lease/v0.1/enqueue`, { method: 'POST', body: '[1,2,3]' });
  assert.equal(arrayJson.status, 400);
  assert.equal((await arrayJson.json()).error.code, 'usage.bad-argument');

  // 409 幂等键冲突正确映射状态码
  await assert.rejects(
    () => client.enqueue({ ...SAMPLE_ENVELOPE, maxWallMs: 999_999 }),
    (err) => err instanceof PullLeaseError && err.status === 409 && err.code === 'busy.rev-conflict',
  );

  // 纯 handler 挂载到外部 http.Server + 未知内部异常回 500 且不泄露内部报错文本
  const faultyQueue = {
    async enqueue() { throw new Error('internal-secret-stack-detail'); },
    async claim() { return null; },
    async heartbeat() { return null; },
    async complete() { return null; },
    async fail() { return null; },
    async getJob() { return null; },
  };
  const handler = createPullLeaseHandler({ queue: faultyQueue });
  const rawServer = http.createServer((req, res) => { handler(req, res); });
  await new Promise((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { rawServer.closeAllConnections?.(); rawServer.close(resolve); }));
  const rawClient = createPullLeaseClient({ baseUrl: `http://127.0.0.1:${rawServer.address().port}` });
  await assert.rejects(
    () => rawClient.enqueue(SAMPLE_ENVELOPE),
    (err) => err instanceof PullLeaseError && err.status === 500 && err.code === 'usage.bad-argument' && !err.message.includes('internal-secret'),
  );
});

test('pull-lease/0.1 输入守卫：令牌不含空白与控制字符、Bearer 不分大小写、baseUrl 不带查询串与凭据', async (t) => {
  const token = `tok-${randomUUID()}`;
  const srv = await createPullLeaseServer({ queue: createLocalPullQueue(), authToken: token });
  t.after(() => srv.close());

  // 客户端：带空白或控制字符的令牌发不出去（会被塞进 Authorization 头），创建时就拒
  for (const badToken of ['', 'a b', 'a\tb', 'a\nb', 'a\x00b', 'a\x7fb', ' tok', 7, {}]) {
    assert.throws(() => createPullLeaseClient({ baseUrl: srv.url, authToken: badToken }), (err) => err.code === 'usage.bad-argument', `应拒收 authToken ${JSON.stringify(badToken)}`);
  }
  // 服务端：同样的令牌配进来，请求头永远对不上 Bearer 规则，启动时就拒
  for (const badToken of ['a b', 'a\nb', 'a\x7fb']) {
    assert.throws(() => createPullLeaseHandler({ queue: createLocalPullQueue(), authToken: badToken }), (err) => err.code === 'usage.bad-argument');
    await assert.rejects(() => createPullLeaseServer({ queue: createLocalPullQueue(), authToken: badToken }), (err) => err.code === 'usage.bad-argument');
  }
  assert.equal(createPullLeaseClient({ baseUrl: srv.url, authToken: null }).baseUrl, srv.url);

  // auth-scheme 不分大小写：bearer、BEARER 都认，鉴权过了之后才是 404（作业不存在）
  for (const scheme of ['bearer', 'BEARER', 'BeArEr']) {
    const res = await fetch(`${srv.url}/pull-lease/v0.1/jobs/j-any`, { headers: { authorization: `${scheme} ${token}` } });
    assert.equal(res.status, 404, `scheme ${scheme} 应通过鉴权`);
    assert.equal((await res.json()).error.code, 'usage.bad-argument');
  }

  // baseUrl 只留协议、主机与路径：查询串、片段、用户名密码、别的协议、非字符串都拒
  for (const badUrl of ['http://127.0.0.1:1/api?x=1', 'http://127.0.0.1:1/api#frag', 'http://user:pw@127.0.0.1:1', 'http://u@127.0.0.1:1', 'ftp://127.0.0.1:1', 'not a url', '', undefined]) {
    assert.throws(() => createPullLeaseClient({ baseUrl: badUrl }), (err) => err.code === 'usage.bad-argument', `应拒收 baseUrl ${JSON.stringify(badUrl)}`);
  }
  assert.equal(createPullLeaseClient({ baseUrl: 'http://127.0.0.1:1/base///' }).baseUrl, 'http://127.0.0.1:1/base');
});

test('pull-lease/0.1 错误对象上的 status 只在 100 到 599 的整数内采信，其余按错误码前缀表', async (t) => {
  // 队列驱动抛出的错误挂着不合规矩的 status：不能让 writeHead 收到 999 或字符串
  const queueOf = (status) => ({
    async enqueue() { throw new JobInterfaceError('usage.bad-argument', `状态码 ${status}`, { status }); },
    async claim() { return null; },
    async heartbeat() { return null; },
    async complete() { return null; },
    async fail() { return null; },
    async getJob() { throw new JobInterfaceError('busy.lease-expired', `状态码 ${status}`, { status, leaseId: 'lease-x' }); },
  });
  const cases = [[999, 400, 409], [600, 400, 409], [99, 400, 409], [0, 400, 409], [-1, 400, 409], [1.5, 400, 409], ['422', 400, 409], [null, 400, 409], [undefined, 400, 409]];
  for (const [status, enqueueStatus, getJobStatus] of cases) {
    const srv = await createPullLeaseServer({ queue: queueOf(status) });
    t.after(() => srv.close());
    const enqueued = await fetch(`${srv.url}/pull-lease/v0.1/enqueue`, { method: 'POST', body: '{}' });
    assert.equal(enqueued.status, enqueueStatus, `status ${JSON.stringify(status)}：enqueue`);
    assert.equal((await enqueued.json()).error.code, 'usage.bad-argument');
    const got = await fetch(`${srv.url}/pull-lease/v0.1/jobs/j-any`);
    assert.equal(got.status, getJobStatus, `status ${JSON.stringify(status)}：getJob`);
    assert.equal((await got.json()).error.code, 'busy.lease-expired');
    // 合法的 status 照采信：JobInterfaceError 上挂的 status 就是最终响应状态
    const custom = await createPullLeaseServer({ queue: { ...queueOf(429), enqueue: async () => { throw new JobInterfaceError('busy.rev-conflict', '限流', { status: 429 }); } } });
    t.after(() => custom.close());
    const limited = await fetch(`${custom.url}/pull-lease/v0.1/enqueue`, { method: 'POST', body: '{}' });
    assert.equal(limited.status, 429);
  }
});

test('pull-lease/0.1 客户端只透传 1 到 255 的 exitCode，请求体按纯 JSON 规则在本地拒收', async (t) => {
  // 假服务端按 jobId 交回指定的 exitCode 与错误码
  const scripted = {
    'e-zero': { exitCode: 0, expect: 1 },
    'e-neg': { exitCode: -1, expect: 1 },
    'e-big': { exitCode: 999, expect: 1 },
    'e-str': { exitCode: '3', expect: 1 },
    'e-seven': { exitCode: 7, expect: 7 },
    'e-max': { exitCode: 255, expect: 255 },
    'e-one': { exitCode: 1, expect: 1 },
    // 0 不采信：按错误码自己的前缀表折算，超时是 124
    'e-zero-timeout': { exitCode: 0, code: 'timeout.budget', expect: 124 },
    'e-null': { exitCode: null, code: 'usage.bad-argument', expect: 2 },
  };
  const fakeServer = http.createServer((req, res) => {
    const { exitCode, code = 'failure.source-worker' } = scripted[req.url.split('/').pop()];
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(`${JSON.stringify({ format: PULL_LEASE_FORMAT, ok: false, exitCode, error: { code, message: 'x' } })}\n`);
  });
  await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { fakeServer.closeAllConnections?.(); fakeServer.close(resolve); }));
  const client = createPullLeaseClient({ baseUrl: `http://127.0.0.1:${fakeServer.address().port}` });

  for (const [jobId, { code = 'failure.source-worker', expect }] of Object.entries(scripted)) {
    await assert.rejects(() => client.getJob(jobId), (err) => err instanceof PullLeaseError && err.exitCode === expect && err.code === code, `${jobId} 应折算成 exitCode ${expect}`);
  }

  // 请求体里的 NaN、Infinity、undefined、循环引用在本地就拒：不然 JSON.stringify 会悄悄写成 null 或丢键，服务端收到的是另一份请求
  let requests = 0;
  const counting = http.createServer((req) => {
    requests += 1;
    req.resume();
  });
  await new Promise((resolve) => counting.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { counting.closeAllConnections?.(); counting.close(resolve); }));
  const local = createPullLeaseClient({ baseUrl: `http://127.0.0.1:${counting.address().port}`, workerId: 'w1' });
  const cyclic = { frame: 1 };
  cyclic.self = cyclic;
  for (const envelope of [{ ...SAMPLE_ENVELOPE, payload: { v: Number.NaN } }, { ...SAMPLE_ENVELOPE, payload: { v: Number.POSITIVE_INFINITY } }, { ...SAMPLE_ENVELOPE, payload: { v: undefined } }, { ...SAMPLE_ENVELOPE, payload: cyclic }]) {
    await assert.rejects(() => local.enqueue(envelope), (err) => rejectedUsage(err) && /纯 JSON/.test(err.message));
  }
  await assert.rejects(() => local.claim({ pools: ['p'], lanes: [Number.NaN] }), rejectedUsage);
  await assert.rejects(() => local.heartbeat('lease-1', { progress: { done: Number.NaN } }), rejectedUsage);
  await assert.rejects(() => local.complete('lease-1', { frames: [Number.POSITIVE_INFINITY] }), rejectedUsage);
  await assert.rejects(() => local.fail('lease-1', { message: 'x', code: Number.NaN }), rejectedUsage);
  assert.equal(requests, 0, '本地拒收的请求不发出去');

  // 用真队列核对：本地拒收的心跳不改变服务端状态
  const queue = createLocalPullQueue();
  const srv = await createPullLeaseServer({ queue });
  t.after(() => srv.close());
  const real = createPullLeaseClient({ baseUrl: srv.url, workerId: 'w1' });
  const { jobId } = await real.enqueue(SAMPLE_ENVELOPE);
  const lease = await real.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  assert.equal(lease.jobId, jobId);
  await assert.rejects(() => real.heartbeat(lease.leaseId, { progress: { done: Number.NaN } }), rejectedUsage);
  assert.equal((await real.getJob(jobId)).lease.progress, null, 'NaN 进度不得落到服务端');
  await real.heartbeat(lease.leaseId, { progress: { done: 1, total: 2 } });
  assert.deepEqual((await real.getJob(jobId)).lease.progress, { done: 1, total: 2 }, '合法进度照常落到服务端');
});

test('pull-lease/0.1 没读完请求体就回的 403/404/405 带 connection: close', async (t) => {
  const token = `tok-${randomUUID()}`;
  const srv = await createPullLeaseServer({ queue: createLocalPullQueue(), authToken: token });
  t.after(() => srv.close());
  const authed = { authorization: `Bearer ${token}` };
  // 用 http.request 把请求体整段发出去再等响应：这类错误在读体之前就判了，连接必须用完即关
  const send = (method, route, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request(`${srv.url}${route}`, { method, headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, allow: res.headers.allow, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', (err) => {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return resolve({ reset: true });
      reject(err);
    });
    req.end(JSON.stringify(body));
  });

  const denied = await send('POST', '/pull-lease/v0.1/enqueue', SAMPLE_ENVELOPE);
  assert.equal(denied.status ?? (denied.reset && 403), 403);
  assert.equal(denied.connection, 'close', '403 鉴权失败时请求体没读完');
  const unknown = await send('POST', '/pull-lease/v0.1/no-such-route', SAMPLE_ENVELOPE, authed);
  assert.equal(unknown.status ?? (unknown.reset && 404), 404);
  assert.equal(unknown.connection, 'close', '404 路由不存在时请求体没读完');
  const wrongMethod = await send('GET', '/pull-lease/v0.1/enqueue', SAMPLE_ENVELOPE, authed);
  assert.equal(wrongMethod.status ?? (wrongMethod.reset && 405), 405);
  assert.equal(wrongMethod.allow, 'POST');
  assert.equal(wrongMethod.connection, 'close', '405 方法不对时请求体没读完');

  // 对照：读完请求体之后才判的错误（400 非法 JSON）不带 connection: close
  const parsed = await send('POST', '/pull-lease/v0.1/enqueue', { bad: true }, { ...authed, 'content-type': 'text/plain' });
  assert.equal(parsed.status, 400);
  assert.notEqual(parsed.connection, 'close', '读完请求体才判的错误不必关连接');
});

test('pull-lease/0.1 响应头已发出或连接已断时，处理器不再往响应里写', async () => {
  const handler = createPullLeaseHandler({ queue: createLocalPullQueue() });
  const request = { headers: {}, url: '/pull-lease/v0.1/jobs/j-1', method: 'GET', readableEnded: true, destroy() {} };
  // 处理器走到写响应那一步时，响应已经被别处写走或连接已断：再写只会抛错，这里必须安静地结束
  for (const state of [{ headersSent: true }, { destroyed: true }, { writableEnded: true }]) {
    const res = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      ...state,
      writeHead() { throw new Error('ERR_HTTP_HEADERS_SENT: 响应头已发出'); },
      end() { throw new Error('写已结束的响应'); },
    };
    await handler(request, res);
  }
  // 对照：正常的响应照常写出
  const res = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    status: null,
    body: null,
    writeHead(status) { this.headersSent = true; this.status = status; },
    end(body) { this.writableEnded = true; this.body = body; },
  };
  await handler(request, res);
  assert.equal(res.status, 404, '作业不存在：对照的正常错误响应照常写出');
  assert.equal(JSON.parse(res.body).error.code, 'usage.bad-argument');
});

test('pull-lease/0.1 客户端：响应协议不符拒收与请求超时中止', async (t) => {
  const timers = new Set();
  const fakeServer = http.createServer((req, res) => {
    if (req.url === '/pull-lease/v0.1/jobs/j-badformat') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"format":"other/0.1","ok":true,"data":{}}');
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`{"format":"${PULL_LEASE_FORMAT}","ok":true,"data":null}`);
      }
    }, 5_000);
    timer.unref();
    timers.add(timer);
    req.once('close', () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  });
  await new Promise((resolve) => fakeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return new Promise((resolve) => { fakeServer.closeAllConnections?.(); fakeServer.close(resolve); });
  });

  const client = createPullLeaseClient({ baseUrl: `http://127.0.0.1:${fakeServer.address().port}`, timeoutMs: 80 });

  await assert.rejects(
    () => client.getJob('j-badformat'),
    (err) => err instanceof PullLeaseError && err.code === 'usage.bad-argument',
  );

  await assert.rejects(
    () => client.getJob('j-slow'),
    (err) => err.name === 'TimeoutError' || err.name === 'AbortError',
  );
});
