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

test('pull-lease/0.1 maxRetries > 0：非瞬时错误、不可重试方法、4xx HTML 与本地 NaN 校验均原样抛出不重试不伪造 attempts', async (t) => {
  const token = `tok-${randomUUID()}`;
  const queue = createLocalPullQueue();
  const handler = createPullLeaseHandler({ queue, authToken: token });
  let hits = 0;
  let routeMode = 'normal';
  const server = http.createServer((req, res) => {
    hits += 1;
    if (routeMode === 'html-403') {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>403 Forbidden</body></html>');
      return;
    }
    if (routeMode === 'html-400') {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }
    if (routeMode === 'html-401') {
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>Unauthorized</html>');
      return;
    }
    if (routeMode === 'html-404') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>Not Found</html>');
      return;
    }
    if (routeMode === 'redirect-302') {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
      return;
    }
    if (routeMode === '502-always') {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad Gateway');
      return;
    }
    if (routeMode === '502-then-409') {
      if (hits === 1) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Gateway');
        return;
      }
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
      res.end(`${JSON.stringify({ format: PULL_LEASE_FORMAT, ok: false, exitCode: 5, error: { code: 'busy.rev-conflict', message: '版本冲突' } })}\n`);
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 重试参数输入守卫
  for (const badOpts of [{ maxRetries: -1 }, { maxRetries: 1.5 }, { retryDelayMs: -1 }, { retryMaxDelayMs: -1 }]) {
    assert.throws(() => createPullLeaseClient({ baseUrl, ...badOpts }), rejectedUsage);
  }

  // 1) 403 错令牌：仅命中 1 次，原样抛 auth.policy-denied，不包装为 timeout.budget
  const badAuth = createPullLeaseClient({ baseUrl, authToken: `wrong-${randomUUID()}`, workerId: 'w1', maxRetries: 3, retryDelayMs: 5 });
  hits = 0;
  await assert.rejects(
    () => badAuth.getJob('j-any'),
    (err) => err instanceof PullLeaseError && err.status === 403 && err.code === 'auth.policy-denied' && err.exitCode === 4 && err.attempts === undefined,
  );
  assert.equal(hits, 1, '403 错令牌不得重试');

  const client = createPullLeaseClient({ baseUrl, authToken: token, workerId: 'w1', maxRetries: 3, retryDelayMs: 5 });

  // 2) 404 不存在作业：仅命中 1 次，原样抛 usage.bad-argument
  hits = 0;
  await assert.rejects(
    () => client.getJob('j-missing'),
    (err) => err instanceof PullLeaseError && err.status === 404 && err.code === 'usage.bad-argument' && err.attempts === undefined,
  );
  assert.equal(hits, 1, '404 不得重试');

  // 3) 409 幂等键冲突：先入队一次，再冲突入队仅命中 1 次，原样抛 busy.rev-conflict
  await client.enqueue(SAMPLE_ENVELOPE);
  hits = 0;
  await assert.rejects(
    () => client.enqueue({ ...SAMPLE_ENVELOPE, maxWallMs: 999_999 }),
    (err) => err instanceof PullLeaseError && err.status === 409 && err.code === 'busy.rev-conflict' && err.attempts === undefined,
  );
  assert.equal(hits, 1, '409 冲突不得重试');

  // 4) 400 / 401 / 403 / 404 非 JSON HTML / 纯文本错误页：一律非瞬时，仅命中 1 次即原样抛出
  for (const [mode, expectedStatus] of [['html-400', 400], ['html-401', 401], ['html-403', 403], ['html-404', 404]]) {
    routeMode = mode;
    hits = 0;
    await assert.rejects(
      () => client.getJob('j-html'),
      (err) => err instanceof PullLeaseError && err.status === expectedStatus && err.code === 'usage.bad-argument' && /非 JSON 响应/.test(err.message) && err.attempts === undefined,
    );
    assert.equal(hits, 1, `${mode} 非 JSON 错误页不得重试`);
  }

  // 5) 非网络 TypeError（HTTP 302 触发 redirect: 'error'）：不得当作网络瞬时故障重试
  routeMode = 'redirect-302';
  hits = 0;
  await assert.rejects(
    () => client.getJob('j-redir'),
    (err) => err instanceof TypeError && !(err instanceof PullLeaseError),
  );
  assert.equal(hits, 1, '非网络 TypeError 不得重试');

  // 6) claim 与无 idempotencyKey 的 enqueue 不可重试：即使 502 也只打 1 次并原样抛出
  routeMode = '502-always';
  hits = 0;
  await assert.rejects(
    () => client.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' }),
    (err) => err instanceof PullLeaseError && err.status === 502 && err.attempts === undefined,
  );
  assert.equal(hits, 1, 'claim 不可重试');

  const noKeyEnvelope = { ...SAMPLE_ENVELOPE };
  delete noKeyEnvelope.idempotencyKey;
  hits = 0;
  await assert.rejects(
    () => client.enqueue(noKeyEnvelope),
    (err) => err instanceof PullLeaseError && err.status === 502 && err.attempts === undefined,
  );
  assert.equal(hits, 1, '无 idempotencyKey 的 enqueue 不可重试');

  // 7) 首次瞬时 502 后第 2 次收到非瞬时 409：原样抛 409，绝不篡改为 timeout.budget 或伪造 attempts
  routeMode = '502-then-409';
  hits = 0;
  await assert.rejects(
    () => client.getJob('j-mid-409'),
    (err) => err instanceof PullLeaseError && err.status === 409 && err.code === 'busy.rev-conflict' && err.attempts === undefined,
  );
  assert.equal(hits, 2, '第 1 次 502 重试后遇 409 必须立即停止');

  // 8) canonicalJson NaN 本地报错：hits = 0，原样抛 JobInterfaceError，不篡改为 PullLeaseError
  routeMode = 'normal';
  hits = 0;
  await assert.rejects(
    () => client.enqueue({ ...SAMPLE_ENVELOPE, payload: { bad: Number.NaN } }),
    rejectedUsage,
  );
  await assert.rejects(
    () => client.heartbeat('lease-1', { progress: { done: Number.NaN } }),
    rejectedUsage,
  );
  assert.equal(hits, 0, '本地纯 JSON 校验失败不得发起任何网络请求');
});

test('pull-lease/0.1 maxRetries > 0：complete / fail 首包已提交但响应截断时绝不自动重放触发假 CONFLICT_LEASE_STALE', async (t) => {
  const queue = createLocalPullQueue();
  const handler = createPullLeaseHandler({ queue });
  let truncateNext = false;
  let truncatedHits = 0;

  const server = http.createServer((req, res) => {
    if (truncateNext && /\/leases\/[^/]+\/(?:complete|fail)$/.test(req.url ?? '')) {
      truncatedHits += 1;
      const stub = {
        status: 0, headers: {}, body: '', writableEnded: false, destroyed: false, headersSent: false,
        once() { return stub; },
        writeHead(status, headers) { stub.status = status; stub.headers = { ...headers }; stub.headersSent = true; },
        end(payload) { stub.body = payload ?? ''; stub.writableEnded = true; },
      };
      handler(req, stub).then(() => {
        const payload = stub.body ?? '';
        res.writeHead(stub.status || 200, { ...stub.headers, 'content-length': String(Buffer.byteLength(payload) + 64), connection: 'close' });
        res.write(payload.slice(0, Math.max(0, payload.length - 4)));
        req.socket.destroy();
      }).catch(() => req.socket.destroy());
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));

  const client = createPullLeaseClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, workerId: 'w-trunc', maxRetries: 3, retryDelayMs: 5 });

  // 场景 A：complete 已在服务端落盘清空 lease，随后响应截断 → 客户端仅打 1 次并抛传输错，调用方经 getJob 对账确认 succeeded
  const jobA = await client.enqueue({ ...SAMPLE_ENVELOPE, idempotencyKey: 'trunc-complete' });
  const leaseA = await client.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  truncateNext = true;
  truncatedHits = 0;
  await assert.rejects(
    () => client.complete(leaseA.leaseId, { ok: true }, { epoch: leaseA.epoch }),
    (err) => err.code !== 'CONFLICT_LEASE_STALE' && err.code !== 'timeout.budget' && !(err instanceof PullLeaseError),
  );
  assert.equal(truncatedHits, 1, 'complete 截断后绝不得自动重放');
  truncateNext = false;
  const reconciledA = await client.getJob(jobA.jobId);
  assert.equal(reconciledA.state, 'succeeded');
  assert.deepEqual(reconciledA.outcome, { ok: true });

  // 场景 B：fail 已在服务端落盘清空 lease，随后响应截断 → 客户端仅打 1 次并抛传输错，调用方经 getJob 对账确认 failed
  const jobB = await client.enqueue({ ...SAMPLE_ENVELOPE, idempotencyKey: 'trunc-fail' });
  const leaseB = await client.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: ['bvh', 'exr'], localityGroup: 'local' });
  truncateNext = true;
  truncatedHits = 0;
  await assert.rejects(
    () => client.fail(leaseB.leaseId, 'fatal boom', { retryable: false, epoch: leaseB.epoch }),
    (err) => err.code !== 'CONFLICT_LEASE_STALE' && err.code !== 'timeout.budget' && !(err instanceof PullLeaseError),
  );
  assert.equal(truncatedHits, 1, 'fail 截断后绝不得自动重放');
  truncateNext = false;
  const reconciledB = await client.getJob(jobB.jobId);
  assert.equal(reconciledB.state, 'failed');
  assert.equal(reconciledB.lastError.message, 'fatal boom');
});

test('pull-lease/0.1 TimeoutError 与 maxRetries=0 默认兼容：幂等超时耗尽报真实 attempts，非幂等 1 次原样抛出', async (t) => {
  const timers = new Set();
  let hits = 0;
  let succeedAfter = Number.POSITIVE_INFINITY;
  const slowServer = http.createServer((req, res) => {
    hits += 1;
    if (hits > succeedAfter) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify({ format: PULL_LEASE_FORMAT, ok: true, data: { jobId: 'j-recovered', state: 'queued' } })}\n`);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!res.writableEnded) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`${JSON.stringify({ format: PULL_LEASE_FORMAT, ok: true, data: null })}\n`);
      }
    }, 5_000);
    timer.unref();
    timers.add(timer);
    req.once('close', () => {
      clearTimeout(timer);
      timers.delete(timer);
    });
  });
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return new Promise((resolve) => { slowServer.closeAllConnections?.(); slowServer.close(resolve); });
  });
  const baseUrl = `http://127.0.0.1:${slowServer.address().port}`;

  // 1) 幂等请求 TimeoutError 耗尽：真实 attempts = maxRetries + 1，报 timeout.budget (504 / exitCode 124)
  const retryClient = createPullLeaseClient({ baseUrl, workerId: 'w1', timeoutMs: 40, maxRetries: 2, retryDelayMs: 5 });
  hits = 0;
  await assert.rejects(
    () => retryClient.getJob('j-slow'),
    (err) => err instanceof PullLeaseError
      && err.code === 'timeout.budget'
      && err.status === 504
      && err.exitCode === 124
      && err.attempts === 3
      && err.cause?.name === 'TimeoutError',
  );
  assert.equal(hits, 3, '幂等超时耗尽应精确尝试 3 次');

  // 2) 非幂等请求（claim）遇 TimeoutError：仅 1 次即原样抛 TimeoutError，不包装为 timeout.budget
  hits = 0;
  await assert.rejects(
    () => retryClient.claim({ pools: ['render-gpu'], lanes: ['pathtrace'], caps: [], localityGroup: 'local' }),
    (err) => err.name === 'TimeoutError' && !(err instanceof PullLeaseError),
  );
  assert.equal(hits, 1, '非幂等 claim 超时不得重试');

  // 3) 幂等请求前 1 次超时、第 2 次恢复：自动重试收敛成功
  succeedAfter = 1;
  hits = 0;
  const recovered = await retryClient.getJob('j-recovered');
  assert.equal(recovered.jobId, 'j-recovered');
  assert.equal(hits, 2);

  // 4) 默认 maxRetries = 0 兼容：幂等超时只打 1 次，原样抛 TimeoutError（无 timeout.budget 包装）
  succeedAfter = Number.POSITIVE_INFINITY;
  const defaultClient = createPullLeaseClient({ baseUrl, timeoutMs: 40 });
  hits = 0;
  await assert.rejects(
    () => defaultClient.getJob('j-default-zero'),
    (err) => err.name === 'TimeoutError' && !(err instanceof PullLeaseError) && err.attempts === undefined,
  );
  assert.equal(hits, 1, 'maxRetries=0 默认不重试');
});

test('pull-lease/0.1 429 Retry-After 秒数与 HTTP-date 解析及 retryMaxDelayMs 退避上限', async (t) => {
  let hits = 0;
  let scripted = () => ({ status: 200, headers: {}, body: JSON.stringify({ format: PULL_LEASE_FORMAT, ok: true, data: { ok: true } }) });

  const server = http.createServer((req, res) => {
    hits += 1;
    const reply = scripted(hits);
    res.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8', ...reply.headers });
    res.end(reply.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const err429 = JSON.stringify({ format: PULL_LEASE_FORMAT, ok: false, error: { code: 'busy.rev-conflict', message: 'rate limited' } });

  // 1) maxRetries=0 验证 Retry-After 解析值（秒数、HTTP-date 未来/过去、非法值）及 retryMaxDelayMs 封顶
  const inspectClient = createPullLeaseClient({ baseUrl, maxRetries: 0, retryMaxDelayMs: 60 });

  scripted = () => ({ status: 429, headers: { 'retry-after': '0' }, body: err429 });
  await assert.rejects(() => inspectClient.getJob('j-ra-0'), (err) => err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs === 0);

  scripted = () => ({ status: 429, headers: { 'retry-after': '12' }, body: err429 });
  await assert.rejects(() => inspectClient.getJob('j-ra-sec'), (err) => err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs === 60);

  const futureHttpDate = new Date(Date.now() + 60_000).toUTCString();
  scripted = () => ({ status: 429, headers: { 'retry-after': futureHttpDate }, body: err429 });
  await assert.rejects(() => inspectClient.getJob('j-ra-future'), (err) => err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs === 60);

  const pastHttpDate = new Date(Date.now() - 60_000).toUTCString();
  scripted = () => ({ status: 429, headers: { 'retry-after': pastHttpDate }, body: err429 });
  await assert.rejects(() => inspectClient.getJob('j-ra-past'), (err) => err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs === 0);

  for (const invalid of ['-5', '1.5', 'not-a-date']) {
    scripted = () => ({ status: 429, headers: { 'retry-after': invalid }, body: err429 });
    await assert.rejects(
      () => inspectClient.getJob('j-ra-bad'),
      (err) => err instanceof PullLeaseError && err.status === 429 && err.retryAfterMs === undefined,
      `非法 Retry-After ${JSON.stringify(invalid)} 应忽略并回退到指数退避`,
    );
  }

  // 2) maxRetries > 0：极大 Retry-After 秒数与未来 HTTP-date 必须受 retryMaxDelayMs 封顶，过去日期与 0 秒不等待
  const recordedDelays = [];
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    if (new Error().stack?.includes('pull-lease.mjs')) recordedDelays.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  });

  const retryClient = createPullLeaseClient({ baseUrl, maxRetries: 2, retryDelayMs: 500, retryMaxDelayMs: 30, timeoutMs: 2_000 });

  for (const [label, retryAfter, expectedDelays] of [
    ['秒数 120s', '120', [30, 30]],
    ['未来 HTTP-date', futureHttpDate, [30, 30]],
    ['过去 HTTP-date', pastHttpDate, []],
    ['0 秒', '0', []],
  ]) {
    hits = 0;
    recordedDelays.length = 0;
    scripted = (attempt) => (attempt <= 2
      ? { status: 429, headers: { 'retry-after': retryAfter }, body: err429 }
      : { status: 200, headers: {}, body: JSON.stringify({ format: PULL_LEASE_FORMAT, ok: true, data: { label } }) });
    const data = await retryClient.getJob('j-ra-cap');
    assert.equal(data.label, label);
    assert.equal(hits, 3, `${label} 应在第 3 次收敛`);
    assert.deepEqual(recordedDelays, expectedDelays, `${label} 的实际退避等待序列必须匹配 retryMaxDelayMs 上限`);
  }

  // 3) 502 指数退避（20 -> 40 -> 50）验证倍增与 retryMaxDelayMs 封顶
  const backoffClient = createPullLeaseClient({ baseUrl, maxRetries: 3, retryDelayMs: 20, retryMaxDelayMs: 50, timeoutMs: 2_000 });
  hits = 0;
  recordedDelays.length = 0;
  scripted = (attempt) => (attempt <= 3
    ? { status: 502, headers: { 'content-type': 'text/plain' }, body: 'Bad Gateway' }
    : { status: 200, headers: {}, body: JSON.stringify({ format: PULL_LEASE_FORMAT, ok: true, data: { capped: true } }) });
  const capped = await backoffClient.getJob('j-backoff-cap');
  assert.deepEqual(capped, { capped: true });
  assert.equal(hits, 4);
  assert.deepEqual(recordedDelays, [20, 40, 50], '指数退避必须严格按 min(20 * 2^attempt, 50) 封顶');
});
