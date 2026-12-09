import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { checkPoolUsage, POOL_USAGE_UNITS } from '../../jobs/ledger.mjs';
import { openInferCas } from '../cache.mjs';
import { createCode2VideoAsyncAdapter, createInferClient, probeEndpoint, reattachJob, toLedgerUsage, validateCode2VideoManifest } from '../index.mjs';
import { computeInferKey, INFER_USAGE_UNITS, validateInferLock } from '../protocol.mjs';
import { closedPort, digest, listen, makeJob, sendJson, sendRaw } from '../test-support.mjs';
import { assertCode2VideoManifest, CODE2VIDEO_DEFAULT_ACCEL_CLASS, CODE2VIDEO_LEDGER_FORMAT, CODE2VIDEO_USAGE_POOL } from './code2video-async.mjs';

const badValue = (re) => (e) => e.code === 'contract.bad-value' && re.test(e.message);
const unreachable = (re) => (e) => e.code === 'env.infer-backend-unreachable' && re.test(e.message);
const videoJob = (params = { prompt: 'ink mountain', durationSec: 6 }, extra = {}) => makeJob({ task: 'video-gen', params, ...extra });
const validManifest = (overrides = {}) => ({
  schema: 'film/3.0', id: 'demo-film.01', fps: 24, resolution: { width: 1920, height: 1080 },
  shots: [
    { id: 'shot-1', startSec: 0, durationSec: 3, asset: { role: 'video', uri: 'shots/shot-1.mp4', mime: 'video/mp4' } },
    { id: 'shot-2', startSec: 3, durationSec: 3, asset: { role: 'still', data: Buffer.from('png!').toString('base64'), mime: 'image/png' } },
  ],
  ...overrides,
});
const succeededRecord = (overrides = {}) => ({ jobId: 'c2v-1', status: 'succeeded', manifest: validManifest(), outputs: [], usage: { unit: 'video-sec', quantity: 6 }, ...overrides });
const casFixture = (t) => { const d = mkdtempSync(join(tmpdir(), 'bm-c2v-async-')); t.after(() => rmSync(d, { recursive: true, force: true })); return openInferCas(join(d, 'cas')); };

test('validateCode2VideoManifest：合法 film/3.0 规范化并深度冻结，兼容相对/cas/https/base64 资产', () => {
  const input = validManifest({
    shots: [
      { id: 's1', startSec: -0, durationSec: 2.5, asset: { role: 'video', uri: 'shots/s1.mp4', mime: 'video/mp4' } },
      { id: 's2', startSec: 2.5, durationSec: 1.5, asset: { role: 'clip', uri: `cas://sha256/${'a'.repeat(64)}`, mime: 'video/mp4' } },
      { id: 's3', startSec: 4, durationSec: 2, asset: { role: 'ref', uri: 'https://cdn.example.com/s3.mp4', mime: 'video/mp4' } },
      { id: 's4', startSec: 6, durationSec: 1, asset: { role: 'thumb', data: Buffer.from('img').toString('base64'), mime: 'image/png' } },
    ],
  });
  const frozen = validateCode2VideoManifest(input);
  assert.deepEqual(assertCode2VideoManifest(input), frozen);
  assert.equal(Object.is(frozen.shots[0].startSec, 0), true);
  for (const obj of [frozen, frozen.resolution, frozen.shots, frozen.shots[0], frozen.shots[0].asset]) assert.equal(Object.isFrozen(obj), true);
});

test('validateCode2VideoManifest：非法 schema/类型强转/重复 shot.id/负时长/路径穿越/file:// 一律 Fail-Closed', () => {
  const badShot = (p) => validManifest({ shots: [{ ...validManifest().shots[0], ...p }] });
  const badAsset = (a) => validManifest({ shots: [{ ...validManifest().shots[0], asset: a }] });
  const cases = [
    [null, /普通对象/], [[], /普通对象/], [validManifest({ schema: 'film/2.0' }), /schema/],
    [validManifest({ id: '' }), /manifest\.id/], [validManifest({ id: 123 }), /manifest\.id/], [validManifest({ id: '-bad' }), /manifest\.id/],
    [validManifest({ fps: '24' }), /fps/], [validManifest({ fps: 0 }), /fps/], [validManifest({ fps: 121 }), /fps/], [validManifest({ fps: 23.976 }), /fps/],
    [validManifest({ resolution: { width: 63, height: 1080 } }), /resolution/], [validManifest({ resolution: { width: 1920, height: 7681 } }), /resolution/],
    [validManifest({ resolution: { width: '1920', height: 1080 } }), /resolution/], [validManifest({ shots: [] }), /shots/],
    [validManifest({ shots: [validManifest().shots[0], { ...validManifest().shots[1], id: 'shot-1' }] }), /重复/],
    [badShot({ startSec: -1 }), /startSec/], [badShot({ startSec: '0' }), /startSec/], [badShot({ startSec: Number.NaN }), /startSec/],
    [badShot({ durationSec: 0 }), /durationSec/], [badShot({ durationSec: -2 }), /durationSec/], [badShot({ durationSec: Number.POSITIVE_INFINITY }), /durationSec/], [badShot({ durationSec: '3' }), /durationSec/],
    [badAsset({ role: 'video', mime: 'video/mp4' }), /uri 或 data/], [badAsset({ role: 'video', uri: 'a.mp4', data: 'AAAA', mime: 'video/mp4' }), /uri 或 data/],
    [badAsset({ role: 'video', uri: '../secret.mp4', mime: 'video/mp4' }), /穿越/], [badAsset({ role: 'video', uri: 'shots/../../etc/passwd', mime: 'video/mp4' }), /穿越/],
    [badAsset({ role: 'video', uri: 'shots/%2e%2e/secret.mp4', mime: 'video/mp4' }), /穿越/], [badAsset({ role: 'video', uri: 'shots\\..\\secret.mp4', mime: 'video/mp4' }), /反斜杠/],
    [badAsset({ role: 'video', uri: 'file:///etc/passwd', mime: 'video/mp4' }), /file:\/\//], [badAsset({ role: 'video', uri: 'FILE:///etc/passwd', mime: 'video/mp4' }), /file:\/\//],
    [badAsset({ role: 'video', uri: '//evil.example/a.mp4', mime: 'video/mp4' }), /协议相对/], [badAsset({ role: 'video', uri: 'ftp://host/a.mp4', mime: 'video/mp4' }), /不受支持的协议/],
    [badAsset({ role: 'video', data: 'not!base64', mime: 'video/mp4' }), /base64/], [badAsset({ role: 'video', uri: 42, mime: 'video/mp4' }), /非空字符串/],
  ];
  for (const [sample, re] of cases) assert.throws(() => validateCode2VideoManifest(sample), badValue(re));
  for (const uri of ['/etc/passwd', '%2fetc/passwd', '%252fetc/passwd', '%20/etc/passwd', '%20javascript:alert(1)', 'c%3a/Windows/win.ini', 'c%253a/Windows/win.ini', 'ftp%3a//evil.example/a.mp4', 'javascript%3aalert(1)', 'shots/%252e%252e/secret.mp4', '%2525252fetc/passwd']) assert.throws(() => validateCode2VideoManifest(badAsset({ role: 'video', uri, mime: 'video/mp4' })), badValue(/绝对路径|协议|穿越|编码/));
});

test('createCode2VideoAsyncAdapter：构造参数、任务类型、预算与 idempotencyKey 校验', async () => {
  const closed = await closedPort();
  for (const opts of [{}, { baseUrl: 'ftp://host' }, { baseUrl: closed, apiKey: '' }, { baseUrl: closed, id: '' }, { baseUrl: closed, pollIntervalMs: 0 },
    { baseUrl: closed, maxPollMs: 0 }, { baseUrl: closed, maxResponseBytes: 0 }, { baseUrl: closed, cancelTimeoutMs: 0 }, { baseUrl: closed, allowedOrigins: ['ftp://x'] }, { baseUrl: closed, fetchImpl: null }]) assert.throws(() => createCode2VideoAsyncAdapter(opts), badValue(/.+/));
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: closed });
  await assert.rejects(adapter.run(makeJob({ task: 'llm-plan' }), {}), badValue(/不执行 llm-plan/));
  await assert.rejects(adapter.run(videoJob({ idempotencyKey: '' }), {}), badValue(/idempotencyKey/));
  await assert.rejects(adapter.run(videoJob({ idempotencyKey: 'line1\nline2' }), {}), badValue(/idempotencyKey/));
  await assert.rejects(adapter.run(videoJob({}, { budget: { maxWallMs: 0 } }), {}), badValue(/maxWallMs/));
});

test('端到端闭环：Submit → Poll(queued→running→succeeded) → Materialize 落盘 CAS 并签发 infer-lock/0.1', async (t) => {
  const cas = casFixture(t), videoBytes = Buffer.from('ftypmp42-demo-video'), thumbBytes = Buffer.from('thumb-png'), manifest = validManifest();
  let polls = 0;
  const server = await listen((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/code2video/jobs') return sendJson(res, 200, { jobId: 'c2v-100', status: 'queued' });
    if (req.method === 'GET' && req.url === '/v1/code2video/jobs/c2v-100') {
      polls += 1;
      return polls === 1 ? sendJson(res, 200, { jobId: 'c2v-100', status: 'running' }) : sendJson(res, 200, succeededRecord({
        jobId: 'c2v-100', manifest,
        outputs: [{ role: 'video', url: '/v1/code2video/jobs/c2v-100/files/0', bytes: videoBytes.length }, { role: 'thumb', data: thumbBytes.toString('base64'), mime: 'image/png', bytes: thumbBytes.length }],
      }));
    }
    if (req.url === '/v1/code2video/jobs/c2v-100/files/0') { assert.equal(req.headers.authorization, 'Bearer tok-1'); return sendRaw(res, 200, videoBytes, { 'content-type': 'video/mp4; charset=binary' }); }
    return sendJson(res, 404, {});
  });
  t.after(server.close);

  const client = createInferClient({ cas, adapters: [createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, apiKey: 'tok-1', pollIntervalMs: 5 })] });
  const job = videoJob({ prompt: 'mountain mist' });
  const expectedKey = computeInferKey(job);
  const first = await client.run(job);
  assert.deepEqual([first.cacheHit, polls, first.lock.format], [false, 2, 'infer-lock/0.1']);
  assert.doesNotThrow(() => validateInferLock(first.lock));
  assert.deepEqual(first.detail, { jobId: 'c2v-100', idempotencyKey: expectedKey, filmSchema: 'film/3.0', shotCount: 2 });
  assert.deepEqual([first.poolUsage[0].unit, first.poolUsage[0].quantity], ['video-sec', 6]);
  assert.deepEqual([server.requests[0].headers['idempotency-key'], JSON.parse(server.requests[0].body.toString('utf8')).idempotencyKey], [expectedKey, expectedKey]);

  const byRole = new Map(first.outputs.map((o) => [o.role, o]));
  assert.deepEqual(JSON.parse(byRole.get('film-manifest').bytes.toString('utf8')), validateCode2VideoManifest(manifest));
  assert.deepEqual([byRole.get('video').bytes, byRole.get('video').ref.mime, byRole.get('thumb').bytes], [videoBytes, 'video/mp4', thumbBytes]);
  for (const out of first.outputs) assert.equal(cas.has(out.ref.uri), true);
  assert.equal((await client.run(job)).cacheHit, true);
  assert.equal(server.requests.length, 4);

  const second = await client.run(videoJob({ prompt: 'mountain mist', idempotencyKey: 'custom-key-01' }));
  assert.deepEqual([second.detail.idempotencyKey, server.requests[4].headers['idempotency-key'], JSON.parse(server.requests[4].body.toString('utf8')).idempotencyKey], ['custom-key-01', 'custom-key-01', 'custom-key-01']);
});

const waitForAbort = (signal) => (signal?.aborted
  ? Promise.reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
  : new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })));

const mockJsonResponse = (status, value) => {
  const body = Buffer.from(JSON.stringify(value));
  const headers = new Map([['content-type', 'application/json'], ['content-length', String(body.length)]]);
  return { ok: status >= 200 && status < 300, status, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null }, body: [body] };
};

test('异常 Fail-Closed：预算超时与 maxPollMs 封顶触发 timeout.budget + 自动 /cancel；cancel 失败不覆盖原错', async () => {
  const makePollTimeoutFetch = (jobId, cancelStatus) => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const { pathname } = new URL(url);
      if (init.signal?.aborted) return waitForAbort(init.signal);
      requests.push({ method, url: pathname });
      if (method === 'POST' && pathname === '/v1/code2video/jobs') return mockJsonResponse(200, { jobId, status: 'running' });
      if (method === 'GET' && pathname === `/v1/code2video/jobs/${jobId}`) return waitForAbort(init.signal);
      if (method === 'POST' && pathname === `/v1/code2video/jobs/${jobId}/cancel`) {
        return mockJsonResponse(cancelStatus, cancelStatus === 202 ? { jobId, status: 'canceled' } : {});
      }
      return mockJsonResponse(404, {});
    };
    return { fetchImpl, requests };
  };

  const slow = makePollTimeoutFetch('c2v-slow', 202);
  const brokenCancel = makePollTimeoutFetch('c2v-bc', 500);
  await assert.rejects(createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 8, fetchImpl: slow.fetchImpl }).run(videoJob({}, { budget: { maxWallMs: 30 } }), {}), (e) => e.code === 'timeout.budget' && e.cancel?.ok === true && e.cancel.status === 202);
  await assert.rejects(createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 8, maxPollMs: 30, fetchImpl: slow.fetchImpl }).run(videoJob({}, { budget: { maxWallMs: 60000 } }), {}), (e) => e.code === 'timeout.budget' && e.cancel?.ok === true && e.cancel.status === 202);
  assert.equal(slow.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs').length, 2);
  assert.equal(slow.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs/c2v-slow/cancel').length, 2);
  await assert.rejects(createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 8, fetchImpl: brokenCancel.fetchImpl }).run(videoJob({}, { budget: { maxWallMs: 30 } }), {}), (e) => e.code === 'timeout.budget' && e.cancel?.ok === false);
  assert.equal(brokenCancel.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs/c2v-bc/cancel').length, 1);
});

test('异常 Fail-Closed：POST submit 未拿到 jobId 前墙钟预算耗尽抛 timeout.budget 且不发 /cancel', async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const { pathname } = new URL(url);
    requests.push({ method, url: pathname });
    if (method === 'POST' && pathname === '/v1/code2video/jobs') return waitForAbort(init.signal);
    throw new Error(`unexpected request: ${method} ${pathname}`);
  };
  await assert.rejects(createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 8, fetchImpl }).run(videoJob({}, { budget: { maxWallMs: 30 } }), {}), (e) => e.code === 'timeout.budget' && e.cancel === undefined);
  await assert.rejects(createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 8, maxPollMs: 30, fetchImpl }).run(videoJob({}, { budget: { maxWallMs: 60000 } }), {}), (e) => e.code === 'timeout.budget' && e.cancel === undefined);
  assert.deepEqual(requests, [{ method: 'POST', url: '/v1/code2video/jobs' }, { method: 'POST', url: '/v1/code2video/jobs' }]);
});

test('异常 Fail-Closed：外部 AbortSignal 取消触发 AbortError(infer.canceled) + 自动 /cancel；预中止零请求', async (t) => {
  const controller = new AbortController();
  const server = await listen((req, res) => {
    if (req.url.endsWith('/cancel')) return sendJson(res, 202, { jobId: 'c2v-ab', status: 'canceled' });
    if (req.method === 'POST') return sendJson(res, 200, { jobId: 'c2v-ab', status: 'queued' });
    queueMicrotask(() => controller.abort(new Error('caller-stop')));
    return sendJson(res, 200, { jobId: 'c2v-ab', status: 'running' });
  });
  t.after(server.close);
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 5 });
  const preAborted = new AbortController(); preAborted.abort(new Error('already-aborted'));
  await assert.rejects(adapter.run(videoJob(), { signal: preAborted.signal }), (e) => e.name === 'AbortError' && e.code === 'infer.canceled');
  assert.equal(server.requests.length, 0);
  await assert.rejects(adapter.run(videoJob(), { signal: controller.signal }), (e) => e.name === 'AbortError' && e.code === 'infer.canceled' && e.cause?.message === 'caller-stop' && e.cancel?.ok === true);
  assert.equal(server.requests.at(-1).url, '/v1/code2video/jobs/c2v-ab/cancel');
});

test('异常 Fail-Closed：上游 failed/HTTP 500/跨源限制/超字节上限 映射登记错误码，allowedOrigins 跨源不泄鉴权', async (t) => {
  const cdn = await listen((req, res) => sendRaw(res, 200, Buffer.from('cdn-mp4'), { 'content-type': 'video/mp4' }));
  const server = await listen((req, res) => {
    if (req.url.endsWith('/cancel')) return sendJson(res, 202, {});
    if (req.method === 'GET' && req.url === '/files/big') return sendRaw(res, 200, Buffer.alloc(1024, 0x41), { 'content-type': 'video/mp4' });
    if (req.method === 'GET' && req.url.endsWith('/c2v-p500')) return sendJson(res, 500, { error: { message: 'poll-boom' } });
    const { mode, badId } = JSON.parse(req.body.toString('utf8')).params;
    if (mode === 'failed') return sendJson(res, 200, { jobId: 'c2v-f', status: 'failed', error: `${'E'.repeat(240)}\nsecret-tail` });
    if (mode === 'canceled') return sendJson(res, 200, { jobId: 'c2v-c', status: 'canceled' });
    if (mode === 'http500') return sendJson(res, 500, { error: { message: 'backend-500' } });
    if (mode === 'poll500') return sendJson(res, 200, { jobId: 'c2v-p500', status: 'running' });
    if (mode === 'big') return sendJson(res, 200, succeededRecord({ outputs: [{ role: 'video', url: '/files/big' }] }));
    if (mode === 'cdn') return sendJson(res, 200, succeededRecord({ outputs: [{ role: 'video', url: `${cdn.baseUrl}/v.mp4` }] }));
    return sendJson(res, 200, { jobId: badId ?? '..', status: 'queued' });
  });
  t.after(() => Promise.all([cdn.close(), server.close()]));
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, apiKey: 'secret-k', pollIntervalMs: 5, maxResponseBytes: 512 });
  await assert.rejects(adapter.run(videoJob({ mode: 'failed' }), {}), (e) => e.code === 'failure.infer-backend' && !e.message.includes('secret-tail') && !e.message.includes('\n'));
  await assert.rejects(adapter.run(videoJob({ mode: 'canceled' }), {}), (e) => e.code === 'failure.infer-backend');
  await assert.rejects(adapter.run(videoJob({ mode: 'http500' }), {}), unreachable(/HTTP 500：backend-500/));
  await assert.rejects(adapter.run(videoJob({ mode: 'poll500' }), {}), (e) => e.code === 'env.infer-backend-unreachable' && e.cancel?.ok === true);
  for (const badId of ['..', '../admin', '..\\admin']) await assert.rejects(adapter.run(videoJob({ mode: 'bad-id', badId }), {}), unreachable(/缺合法 jobId/));
  await assert.rejects(adapter.run(videoJob({ mode: 'big' }), {}), unreachable(/超过上限 512/));
  await assert.rejects(adapter.run(videoJob({ mode: 'cdn' }), {}), unreachable(/未被允许/));
  const ok = await createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, apiKey: 'secret-k', allowedOrigins: [new URL(cdn.baseUrl).origin] }).run(videoJob({ mode: 'cdn' }), {});
  assert.deepEqual([ok.outputs[1].bytes.toString(), cdn.requests[0].headers.authorization, server.requests.some((r) => /%2f|%5c|admin/i.test(r.url))], ['cdn-mp4', undefined, false]);
});

test('异常 Fail-Closed：succeeded 返回非法 film/3.0 manifest 时立抛 contract.bad-value，不拉取产出且不写 CAS', async (t) => {
  const cas = casFixture(t);
  let assetFetches = 0;
  const badManifests = [
    validManifest({ schema: 'film/1.0' }), validManifest({ id: 999 }),
    validManifest({ shots: [validManifest().shots[0], { ...validManifest().shots[1], id: 'shot-1' }] }),
    validManifest({ shots: [{ ...validManifest().shots[0], durationSec: -1 }] }),
    validManifest({ shots: [{ ...validManifest().shots[0], asset: { role: 'video', uri: '../escape.mp4', mime: 'video/mp4' } }] }),
  ];
  const server = await listen((req, res) => {
    if (req.url.startsWith('/files/')) { assetFetches += 1; return sendRaw(res, 200, Buffer.from('dirty')); }
    return sendJson(res, 200, succeededRecord({ manifest: badManifests[JSON.parse(req.body.toString('utf8')).params.idx], outputs: [{ role: 'video', url: '/files/0' }] }));
  });
  t.after(server.close);

  const client = createInferClient({ cas, adapters: [createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl })] });
  for (let idx = 0; idx < badManifests.length; idx += 1) {
    const job = videoJob({ idx }, { model: { id: `m-${idx}`, digest: digest('b') } });
    await assert.rejects(client.run(job), badValue(/.+/));
    assert.equal(cas.getLock(computeInferKey(job)), null);
  }
  assert.deepEqual([assetFetches, server.requests.some((r) => r.url.endsWith('/cancel'))], [0, false]);
});

test('回归：file:// 同长度覆写改变默认 Idempotency-Key，同字节重提一致且显式键优先', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-c2v-idem-')), file = join(dir, 'in.bin'), server = await listen((_, res) => sendJson(res, 200, succeededRecord()));
  t.after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(file, 'AAAA');
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl }), client = createInferClient({ cas: openInferCas(join(dir, 'cas')), adapters: [adapter] });
  const job = videoJob({ prompt: 'ink' }, { inputs: [{ role: 'ref', ref: { uri: pathToFileURL(file).href, bytes: 4, mime: 'text/plain' } }] });
  const r1 = await client.run(job);
  writeFileSync(file, 'BBBB');
  const [r2, r3, r4] = [await client.run(job), await adapter.run(job, { readInput: () => Buffer.from('AAAA') }), await adapter.run(videoJob({ idempotencyKey: 'fixed-k' }, { inputs: job.inputs }), { readInput: () => Buffer.from('BBBB') })];
  assert.notEqual(r1.detail.idempotencyKey, r2.detail.idempotencyKey);
  assert.deepEqual([r1.detail.idempotencyKey, r4.detail.idempotencyKey, r2.cacheHit, server.requests.map((r) => [r.headers['idempotency-key'], JSON.parse(r.body.toString('utf8')).idempotencyKey])], [r3.detail.idempotencyKey, 'fixed-k', false, [r1, r2, r3, r4].map((r) => [r.detail.idempotencyKey, r.detail.idempotencyKey])]);
});

test('回归：8 MiB 内联 base64 校验与物化不爆栈，非法 base64 仍抛 contract.bad-value', async (t) => {
  const bigBuf = Buffer.alloc(8 * 1024 * 1024), bigB64 = bigBuf.toString('base64');
  const bigManifest = validManifest({ shots: [{ id: 's-big', startSec: 0, durationSec: 1, asset: { role: 'still', data: bigB64, mime: 'image/png' } }] });
  assert.equal(validateCode2VideoManifest(bigManifest).shots[0].asset.data.length, bigB64.length);
  for (const bad of ['', 'AAA', 'AAAA==', 'AA=A', '====', 'AB==', 'AAB=', 'not!base64']) assert.throws(() => validateCode2VideoManifest(validManifest({ shots: [{ id: 's1', startSec: 0, durationSec: 1, asset: { role: 'still', data: bad, mime: 'image/png' } }] })), badValue(/base64/));
  const server = await listen((req, res) => sendJson(res, 200, succeededRecord(JSON.parse(req.body.toString('utf8')).params.bad ? { outputs: [{ role: 'video', data: 'AB==' }] } : { manifest: bigManifest, outputs: [{ role: 'video', data: bigB64, mime: 'video/mp4', bytes: bigBuf.length }] })));
  t.after(server.close);
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl });
  assert.equal((await adapter.run(videoJob({}), {})).outputs[1].bytes.length, bigBuf.length);
  await assert.rejects(adapter.run(videoJob({ bad: true }), {}), unreachable(/base64/));
});

const validDigest = 'a'.repeat(64);
const digestMismatch = (re) => (e) => e.code === 'contract.infer-digest-mismatch' && re.test(e.message);

test('reattach / reattachJob：断点续接跳过 POST 提交直入 Poll→Materialize，幂等重接且输出 job-ledger/0.2 用量回执', async (t) => {
  const videoBytes = Buffer.from('reattached-mp4-bytes');
  const manifest = validManifest();
  let polls = 0;
  const server = await listen((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/code2video/jobs/c2v-re.01') {
      polls += 1;
      if (polls === 1) return sendJson(res, 200, { jobId: 'c2v-re.01', status: 'queued' });
      if (polls === 2) return sendJson(res, 200, { jobId: 'c2v-re.01', status: 'running' });
      return sendJson(res, 200, succeededRecord({
        jobId: 'c2v-re.01', idempotencyKey: 'idem-re-01', requestDigest: validDigest, manifest,
        outputs: [{ role: 'video', url: '/v1/code2video/jobs/c2v-re.01/files/0', bytes: videoBytes.length }],
        usage: { unit: 'video-sec', quantity: 12 },
      }));
    }
    if (req.method === 'GET' && req.url === '/v1/code2video/jobs/c2v-re.01/files/0') {
      assert.equal(req.headers.authorization, 'Bearer tok-re');
      return sendRaw(res, 200, videoBytes, { 'content-type': 'video/mp4' });
    }
    return sendJson(res, 404, {});
  });
  t.after(server.close);

  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, apiKey: 'tok-re', pollIntervalMs: 5 });
  const ctx = { remoteJobId: 'c2v-re.01', idempotencyKey: 'idem-re-01', requestDigest: validDigest };
  const r1 = await adapter.reattach(ctx);
  const r2 = await reattachJob(adapter, ctx);
  const r3 = await reattachJob({ baseUrl: server.baseUrl, apiKey: 'tok-re', pollIntervalMs: 5, ...ctx });

  assert.equal(server.requests.filter((r) => r.method === 'POST').length, 0, '断点续接严禁重复提交 POST /v1/code2video/jobs');
  assert.equal(polls, 5);
  for (const res of [r1, r2, r3]) {
    assert.deepEqual(res.outputs[1].bytes, videoBytes);
    assert.equal(res.outputs[1].mime, 'video/mp4');
    assert.deepEqual(res.detail, { jobId: 'c2v-re.01', idempotencyKey: 'idem-re-01', requestDigest: validDigest, filmSchema: 'film/3.0', shotCount: 2, reattached: true });
    assert.equal(res.usageReceipt.format, CODE2VIDEO_LEDGER_FORMAT);
    assert.equal(res.usageReceipt.remoteJobId, 'c2v-re.01');
    assert.equal(res.usageReceipt.reattached, true);
    assert.equal(res.usageReceipt.poolUsage.length, 1);
    assert.deepEqual(checkPoolUsage(res.usageReceipt.poolUsage), res.usageReceipt.poolUsage);
    const [entry] = res.usageReceipt.poolUsage;
    assert.deepEqual(Object.keys(entry), ['pool', 'accelClass', 'unit', 'quantity', 'wallMs', 'cacheHit']);
    assert.deepEqual(
      { pool: entry.pool, accelClass: entry.accelClass, unit: entry.unit, quantity: entry.quantity, cacheHit: entry.cacheHit },
      { pool: CODE2VIDEO_USAGE_POOL, accelClass: CODE2VIDEO_DEFAULT_ACCEL_CLASS, unit: 'video-sec', quantity: 12, cacheHit: false },
    );
    assert.equal(typeof entry.wallMs === 'number' && Number.isFinite(entry.wallMs) && entry.wallMs >= 0, true);
    assert.equal(Object.isFrozen(res.usageReceipt) && Object.isFrozen(res.usageReceipt.poolUsage) && Object.isFrozen(entry), true);
  }
});

test('reattach 对抗：remoteJobId 路径穿越/编码斜杠/控制符与非法 idempotencyKey/requestDigest 零请求 Fail-Closed', async (t) => {
  const server = await listen((_, res) => sendJson(res, 200, succeededRecord()));
  t.after(server.close);
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl });
  const base = { remoteJobId: 'c2v-ok', idempotencyKey: 'idem-1', requestDigest: validDigest };

  for (const remoteJobId of ['', '.', '..', '../x', 'a/../b', 'a..b', 'job/1', 'job\\1', 'job%2f1', 'job%2F1', 'job%5c1', 'job\n1', 'job\r1', 'job\x001', 'job 1', '-bad', 'a'.repeat(65), 42, null]) {
    await assert.rejects(adapter.reattach({ ...base, remoteJobId }), badValue(/remoteJobId/));
  }
  for (const idempotencyKey of ['', 'bad\nkey', 'a'.repeat(257), ' leading', 123, null]) {
    await assert.rejects(adapter.reattach({ ...base, idempotencyKey }), badValue(/idempotencyKey/));
  }
  for (const requestDigest of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `sha256:${validDigest}`, 'g'.repeat(64), 123, null]) {
    await assert.rejects(adapter.reattach({ ...base, requestDigest }), badValue(/requestDigest/));
  }
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, '100']) {
    await assert.rejects(adapter.reattach({ ...base, timeoutMs }), badValue(/timeoutMs/));
  }
  await assert.rejects(adapter.reattach({ ...base, signal: 'bad-signal' }), badValue(/signal/));
  await assert.rejects(adapter.reattach(null), badValue(/普通对象/));
  await assert.rejects(reattachJob(null), badValue(/适配器实例或配置对象/));
  assert.equal(server.requests.length, 0);
});

test('reattach 对抗：终态 requestDigest/idempotencyKey 不一致与非法 film/3.0 manifest 立即拒收，零输出拉取且不发 /cancel', async (t) => {
  let assetFetches = 0;
  const responses = {
    'c2v-bad-digest': succeededRecord({ jobId: 'c2v-bad-digest', requestDigest: 'b'.repeat(64), idempotencyKey: 'idem-1', outputs: [{ role: 'video', url: '/files/0' }] }),
    'c2v-pending-digest': { jobId: 'c2v-pending-digest', status: 'running', requestDigest: 'd'.repeat(64) },
    'c2v-null-digest': succeededRecord({ jobId: 'c2v-null-digest', requestDigest: null, outputs: [{ role: 'video', url: '/files/0' }] }),
    'c2v-bad-idem': succeededRecord({ jobId: 'c2v-bad-idem', requestDigest: validDigest, idempotencyKey: 'other-key', outputs: [{ role: 'video', url: '/files/0' }] }),
    'c2v-fail-digest': { jobId: 'c2v-fail-digest', status: 'failed', requestDigest: 'c'.repeat(64), error: 'oom' },
    'c2v-failed': { jobId: 'c2v-failed', status: 'failed', requestDigest: validDigest, error: 'backend-err' },
    'c2v-bad-uri': succeededRecord({ jobId: 'c2v-bad-uri', requestDigest: validDigest, manifest: validManifest({ shots: [{ ...validManifest().shots[0], asset: { role: 'video', uri: 'shots/%2e%2e/secret.mp4', mime: 'video/mp4' } }] }), outputs: [{ role: 'video', url: '/files/0' }] }),
    'c2v-file-uri': succeededRecord({ jobId: 'c2v-file-uri', requestDigest: validDigest, manifest: validManifest({ shots: [{ ...validManifest().shots[0], asset: { role: 'video', uri: 'file:///etc/passwd', mime: 'video/mp4' } }] }), outputs: [{ role: 'video', url: '/files/0' }] }),
  };
  const server = await listen((req, res) => {
    if (req.url.startsWith('/files/')) { assetFetches += 1; return sendRaw(res, 200, Buffer.from('dirty')); }
    const id = req.url.split('/').pop();
    if (responses[id]) return sendJson(res, 200, responses[id]);
    return sendJson(res, 404, {});
  });
  t.after(server.close);
  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl });

  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-bad-digest', idempotencyKey: 'idem-1', requestDigest: validDigest }), digestMismatch(/requestDigest/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-pending-digest', idempotencyKey: 'idem-1', requestDigest: validDigest }), digestMismatch(/requestDigest/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-null-digest', idempotencyKey: 'idem-1', requestDigest: validDigest }), digestMismatch(/requestDigest/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-bad-idem', idempotencyKey: 'idem-1', requestDigest: validDigest }), digestMismatch(/idempotencyKey/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-fail-digest', idempotencyKey: 'idem-1', requestDigest: validDigest }), digestMismatch(/requestDigest/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-failed', idempotencyKey: 'idem-1', requestDigest: validDigest }), (e) => e.code === 'failure.infer-backend' && /backend-err/.test(e.message));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-bad-uri', idempotencyKey: 'idem-1', requestDigest: validDigest }), badValue(/穿越|路径/));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-file-uri', idempotencyKey: 'idem-1', requestDigest: validDigest }), badValue(/file:\/\//));
  assert.deepEqual([assetFetches, server.requests.some((r) => r.url.endsWith('/cancel')), server.requests.some((r) => r.method === 'POST')], [0, false, false]);
});

test('reattach 因果握手取消：外部中止与预算超时零墙钟盲等精确发 /cancel，预中止零请求且独立 cancelTimeoutMs 不覆盖原错', async (t) => {
  // 1) 外部中止分支：真实 HTTP 端点，收到首次 GET 轮询后经因果握手立即中止，消除固定毫秒竞态
  let markFirstPoll;
  const firstPollSeen = new Promise((resolve) => { markFirstPoll = resolve; });
  const server = await listen((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/code2video/jobs/c2v-re-ab/cancel') return sendJson(res, 202, { jobId: 'c2v-re-ab', status: 'canceled' });
    if (req.method === 'GET' && req.url === '/v1/code2video/jobs/c2v-re-ab') {
      sendJson(res, 200, { jobId: 'c2v-re-ab', status: 'running' });
      markFirstPoll();
      return;
    }
    return sendJson(res, 404, {});
  });
  t.after(server.close);

  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 5 });
  const preAborted = new AbortController(); preAborted.abort(new Error('pre-stop'));
  await assert.rejects(adapter.reattach({ remoteJobId: 'c2v-re-ab', idempotencyKey: 'idem-ab', requestDigest: validDigest, signal: preAborted.signal }), (e) => e.name === 'AbortError' && e.code === 'infer.canceled');
  assert.equal(server.requests.length, 0);

  const controller = new AbortController();
  const pending = adapter.reattach({ remoteJobId: 'c2v-re-ab', idempotencyKey: 'idem-ab', requestDigest: validDigest, signal: controller.signal });
  const abortWhenPolled = firstPollSeen.then(() => controller.abort(new Error('caller-reattach-stop')));
  await assert.rejects(pending, (e) => e.name === 'AbortError' && e.code === 'infer.canceled' && e.cause?.message === 'caller-reattach-stop' && e.cancel?.ok === true && e.cancel.status === 202);
  await abortWhenPolled;
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs').length, 0);
  assert.equal(server.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs/c2v-re-ab/cancel').length, 1);
  assert.ok(server.requests.filter((r) => r.method === 'GET' && r.url === '/v1/code2video/jobs/c2v-re-ab').length >= 1);

  // 2) 预算耗尽分支（含 cancel 202 / 500 / cancelTimeoutMs 超时）：确定性内存 fetchImpl 零 loopback 抖动
  const jsonResp = (status, value) => {
    const body = Buffer.from(JSON.stringify(value));
    const headers = new Map([['content-type', 'application/json'], ['content-length', String(body.length)]]);
    return { ok: status >= 200 && status < 300, status, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null }, body: [body] };
  };
  const makeDeterministicFetch = (jobId, cancelMode) => {
    const requests = [];
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const { pathname } = new URL(url);
      if (init.signal?.aborted) throw init.signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' });
      requests.push({ method, url: pathname });
      if (method === 'GET' && pathname === `/v1/code2video/jobs/${jobId}`) return jsonResp(200, { jobId, status: 'running' });
      if (method === 'POST' && pathname === `/v1/code2video/jobs/${jobId}/cancel`) {
        if (cancelMode === 'hang') {
          return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('cancel-timeout')), { once: true }));
        }
        return jsonResp(cancelMode, cancelMode === 202 ? { jobId, status: 'canceled' } : { error: 'cancel-fail' });
      }
      return jsonResp(404, {});
    };
    return { fetchImpl, requests };
  };

  const okCase = makeDeterministicFetch('c2v-t1', 202);
  await assert.rejects(
    createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 5, fetchImpl: okCase.fetchImpl }).reattach({ remoteJobId: 'c2v-t1', idempotencyKey: 'idem-t1', requestDigest: validDigest, timeoutMs: 25 }),
    (e) => e.code === 'timeout.budget' && e.cancel?.ok === true && e.cancel.status === 202,
  );
  assert.deepEqual([okCase.requests.filter((r) => r.method === 'POST' && r.url === '/v1/code2video/jobs').length, okCase.requests.filter((r) => r.url === '/v1/code2video/jobs/c2v-t1/cancel').length], [0, 1]);
  assert.ok(okCase.requests.filter((r) => r.method === 'GET' && r.url === '/v1/code2video/jobs/c2v-t1').length >= 1);

  const errCase = makeDeterministicFetch('c2v-t2', 500);
  await assert.rejects(
    createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 5, maxPollMs: 25, fetchImpl: errCase.fetchImpl }).reattach({ remoteJobId: 'c2v-t2', idempotencyKey: 'idem-t2', requestDigest: validDigest, timeoutMs: 60000 }),
    (e) => e.code === 'timeout.budget' && e.cancel?.ok === false && /HTTP 500/.test(e.cancel.message),
  );
  assert.equal(errCase.requests.filter((r) => r.url === '/v1/code2video/jobs/c2v-t2/cancel').length, 1);

  const hangCase = makeDeterministicFetch('c2v-t3', 'hang');
  await assert.rejects(
    createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', pollIntervalMs: 5, cancelTimeoutMs: 20, fetchImpl: hangCase.fetchImpl }).reattach({ remoteJobId: 'c2v-t3', idempotencyKey: 'idem-t3', requestDigest: validDigest, timeoutMs: 20 }),
    (e) => e.code === 'timeout.budget' && e.cancel?.ok === false,
  );
  assert.equal(hangCase.requests.filter((r) => r.url === '/v1/code2video/jobs/c2v-t3/cancel').length, 1);
});

test('probeEndpoint：只读 GET /v1/code2video/health 核查能力与延迟；断网/非2xx/重定向/超限体/非JSON 一律拒收', async (t) => {
  let mode = 'ok';
  const server = await listen((req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/v1/code2video/health');
    if (mode === 'ok') {
      assert.equal(req.headers.authorization, 'Bearer probe-tok');
      return sendJson(res, 200, { ok: true, capabilities: { tasks: ['video-gen'], reattach: true, filmSchema: 'film/3.0' } });
    }
    if (mode === 'arr-cap') return sendJson(res, 200, { ok: false, capabilities: ['video-gen', 'reattach'] });
    if (mode === 'minimal') return sendJson(res, 200, {});
    if (mode === 'non-json') return sendRaw(res, 200, Buffer.from('<html>ok</html>'), { 'content-type': 'text/html' });
    if (mode === 'json-arr') return sendJson(res, 200, ['not-object']);
    if (mode === 'bad-ok') return sendJson(res, 200, { ok: 'yes' });
    if (mode === 'bad-cap') return sendJson(res, 200, { ok: true, capabilities: 123 });
    if (mode === 'big') return sendRaw(res, 200, Buffer.from(JSON.stringify({ ok: true, pad: 'x'.repeat(600) })), { 'content-type': 'application/json' });
    if (mode === 'http503') return sendJson(res, 503, { error: 'draining' });
    if (mode === 'redirect') { res.writeHead(302, { location: 'https://other.example/health' }); res.end(); return; }
    return sendJson(res, 404, {});
  });
  t.after(server.close);

  const adapter = createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, apiKey: 'probe-tok', maxResponseBytes: 256 });
  const p1 = await adapter.probeEndpoint({ timeoutMs: 2000 });
  assert.deepEqual({ ok: p1.ok, status: p1.status, capabilities: p1.capabilities }, { ok: true, status: 200, capabilities: { tasks: ['video-gen'], reattach: true, filmSchema: 'film/3.0' } });
  assert.equal(typeof p1.latencyMs === 'number' && Number.isFinite(p1.latencyMs) && p1.latencyMs >= 0, true);
  assert.equal(Object.isFrozen(p1) && Object.isFrozen(p1.capabilities), true);

  mode = 'arr-cap';
  const p2 = await probeEndpoint(adapter);
  assert.deepEqual({ ok: p2.ok, status: p2.status, capabilities: p2.capabilities }, { ok: false, status: 200, capabilities: ['video-gen', 'reattach'] });

  mode = 'minimal';
  const p3 = await probeEndpoint({ baseUrl: server.baseUrl, apiKey: 'probe-tok', timeoutMs: 2000 });
  assert.deepEqual({ ok: p3.ok, status: p3.status, capabilities: p3.capabilities }, { ok: true, status: 200, capabilities: {} });

  for (const badMode of ['non-json', 'json-arr', 'bad-ok', 'bad-cap', 'big', 'http503', 'redirect']) {
    mode = badMode;
    await assert.rejects(adapter.probeEndpoint({ timeoutMs: 2000 }), unreachable(/.+/), `probeEndpoint(${badMode}) 应报 env.infer-backend-unreachable`);
  }

  const closed = await closedPort();
  await assert.rejects(probeEndpoint({ baseUrl: closed, timeoutMs: 2000 }), unreachable(/连不上/));

  const preAborted = new AbortController(); preAborted.abort(new Error('probe-cancel'));
  const beforeCount = server.requests.length;
  await assert.rejects(adapter.probeEndpoint({ signal: preAborted.signal }), (e) => e.name === 'AbortError' && e.code === 'infer.canceled');
  assert.equal(server.requests.length, beforeCount);

  const hangingFetch = (_, init = {}) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')), { once: true }));
  await assert.rejects(probeEndpoint({ baseUrl: 'http://code2video.test', fetchImpl: hangingFetch, timeoutMs: 20 }), (e) => e.code === 'timeout.budget');

  const runRes = await createCode2VideoAsyncAdapter({ baseUrl: server.baseUrl, accelClass: 'external-async', fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, body: [Buffer.from(JSON.stringify(succeededRecord({ jobId: 'c2v-run-r' })))] }) }).run(videoJob(), {});
  assert.deepEqual(checkPoolUsage(runRes.usageReceipt.poolUsage), runRes.usageReceipt.poolUsage);
  assert.deepEqual(
    { format: runRes.usageReceipt.format, remoteJobId: runRes.usageReceipt.remoteJobId, reattached: runRes.usageReceipt.reattached },
    { format: 'job-ledger/0.2', remoteJobId: 'c2v-run-r', reattached: false },
  );
  assert.deepEqual(
    { pool: runRes.usageReceipt.poolUsage[0].pool, accelClass: runRes.usageReceipt.poolUsage[0].accelClass, unit: runRes.usageReceipt.poolUsage[0].unit, quantity: runRes.usageReceipt.poolUsage[0].quantity, cacheHit: runRes.usageReceipt.poolUsage[0].cacheHit },
    { pool: 'infer', accelClass: 'external-async', unit: 'video-sec', quantity: 6, cacheHit: false },
  );

  await assert.rejects(adapter.probeEndpoint({ timeoutMs: 0 }), badValue(/timeoutMs/));
  await assert.rejects(adapter.probeEndpoint({ signal: 'bad' }), badValue(/signal/));
  await assert.rejects(adapter.probeEndpoint(null), badValue(/普通对象/));
  await assert.rejects(probeEndpoint(null), badValue(/适配器实例或配置对象/));
});

test('toLedgerUsage：输出 job-ledger/0.2 严格六键 poolUsage 条目并过 checkPoolUsage 验真，坏入参一律拒收', () => {
  assert.deepEqual(INFER_USAGE_UNITS, POOL_USAGE_UNITS);
  for (const unit of INFER_USAGE_UNITS) {
    const entry = toLedgerUsage({ unit, quantity: 0 });
    assert.deepEqual(Object.keys(entry), ['pool', 'accelClass', 'unit', 'quantity', 'wallMs', 'cacheHit']);
    assert.deepEqual(entry, { pool: 'infer', accelClass: CODE2VIDEO_DEFAULT_ACCEL_CLASS, unit, quantity: 0, wallMs: 0, cacheHit: false });
    assert.deepEqual(checkPoolUsage([entry]), [entry]);
    assert.equal(Object.isFrozen(entry), true);
  }
  const custom = toLedgerUsage({ pool: 'infer', accelClass: 'external-async', unit: 'video-sec', quantity: 18.5, wallMs: 420.5, cacheHit: true, remoteJobId: 'c2v-meta', reattached: true });
  assert.deepEqual(custom, { pool: 'infer', accelClass: 'external-async', unit: 'video-sec', quantity: 18.5, wallMs: 420.5, cacheHit: true });
  assert.deepEqual(Object.keys(custom), ['pool', 'accelClass', 'unit', 'quantity', 'wallMs', 'cacheHit']);
  assert.deepEqual(checkPoolUsage([custom]), [custom]);

  const normZero = toLedgerUsage({ unit: 'video-sec', quantity: -0, wallMs: -0 });
  assert.equal(Object.is(normZero.quantity, 0) && Object.is(normZero.wallMs, 0), true);
  assert.deepEqual(checkPoolUsage([normZero]), [normZero]);

  const badInputs = [
    [null, /普通对象/], [[], /普通对象/],
    [{ unit: 'video-sec', quantity: -0.001 }, /quantity/],
    [{ unit: 'video-sec', quantity: -10 }, /quantity/],
    [{ unit: 'video-sec', quantity: Number.NaN }, /quantity/],
    [{ unit: 'video-sec', quantity: Number.POSITIVE_INFINITY }, /quantity/],
    [{ unit: 'video-sec', quantity: Number.NEGATIVE_INFINITY }, /quantity/],
    [{ unit: 'video-sec', quantity: '6' }, /quantity/],
    [{ unit: 'video-sec' }, /quantity/],
    [{ unit: 'video-sec', amount: 5 }, /quantity/],
    [{ unit: 'credits', quantity: 5 }, /unit/],
    [{ unit: '', quantity: 5 }, /unit/],
    [{ unit: 'video-sec', quantity: 5, pool: 'external-infer' }, /pool/],
    [{ unit: 'video-sec', quantity: 5, pool: 'graphics' }, /pool/],
    [{ unit: 'video-sec', quantity: 5, accelClass: '' }, /accelClass/],
    [{ unit: 'video-sec', quantity: 5, accelClass: 123 }, /accelClass/],
    [{ unit: 'video-sec', quantity: 5, wallMs: -1 }, /wallMs/],
    [{ unit: 'video-sec', quantity: 5, wallMs: Number.NaN }, /wallMs/],
    [{ unit: 'video-sec', quantity: 5, wallMs: Number.POSITIVE_INFINITY }, /wallMs/],
    [{ unit: 'video-sec', quantity: 5, wallMs: null }, /wallMs/],
    [{ unit: 'video-sec', quantity: 5, cacheHit: 'false' }, /cacheHit/],
    [{ unit: 'video-sec', quantity: 5, cacheHit: 0 }, /cacheHit/],
  ];
  for (const [sample, re] of badInputs) assert.throws(() => toLedgerUsage(sample), badValue(re));
});

test('usageReceipt.poolUsage[0].wallMs：在 URL 产物全部下载物化后计时，run 与 reattach 均计入下载耗时', async (t) => {
  let nowMs = 1000;
  const nowMock = t.mock.method(performance, 'now', () => nowMs);
  const jsonResp = (value) => {
    const body = Buffer.from(JSON.stringify(value));
    const headers = new Map([['content-type', 'application/json'], ['content-length', String(body.length)]]);
    return { ok: true, status: 200, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null }, body: [body] };
  };
  const streamResp = (chunks, delayOnHeadersMs, delayOnChunkMs) => {
    nowMs += delayOnHeadersMs;
    const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const headers = new Map([['content-type', 'video/mp4'], ['content-length', String(total)]]);
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      body: (async function* () {
        for (const chunk of chunks) {
          nowMs += delayOnChunkMs;
          yield chunk;
        }
      }()),
    };
  };
  const videoBytes = Buffer.from('mp4-materialized');
  const fetchImpl = async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();
    const { pathname } = new URL(url);
    if (method === 'POST' && pathname === '/v1/code2video/jobs') {
      nowMs += 15;
      return jsonResp(succeededRecord({ jobId: 'c2v-wall-run', outputs: [{ role: 'video', url: '/files/run.mp4', mime: 'video/mp4', bytes: videoBytes.length }] }));
    }
    if (method === 'GET' && pathname === '/v1/code2video/jobs/c2v-wall-reattach') {
      nowMs += 20;
      return jsonResp(succeededRecord({ jobId: 'c2v-wall-reattach', idempotencyKey: 'idem-wall', requestDigest: validDigest, outputs: [{ role: 'video', url: '/files/reattach.mp4', mime: 'video/mp4', bytes: videoBytes.length }] }));
    }
    if (method === 'GET' && pathname === '/files/run.mp4') {
      return streamResp([videoBytes.subarray(0, 4), videoBytes.subarray(4)], 100, 25);
    }
    if (method === 'GET' && pathname === '/files/reattach.mp4') {
      return streamResp([videoBytes.subarray(0, 4), videoBytes.subarray(4)], 120, 30);
    }
    throw new Error(`unexpected request: ${method} ${pathname}`);
  };

  let runRes;
  let reattachRes;
  try {
    const adapter = createCode2VideoAsyncAdapter({ baseUrl: 'http://code2video.test', fetchImpl });
    runRes = await adapter.run(videoJob(), {});
    reattachRes = await adapter.reattach({ remoteJobId: 'c2v-wall-reattach', idempotencyKey: 'idem-wall', requestDigest: validDigest });
  } finally {
    nowMock.mock.restore();
  }

  assert.deepEqual(runRes.outputs[1].bytes, videoBytes);
  assert.deepEqual(checkPoolUsage(runRes.usageReceipt.poolUsage), runRes.usageReceipt.poolUsage);
  assert.equal(runRes.usageReceipt.poolUsage[0].wallMs, 165);

  assert.deepEqual(reattachRes.outputs[1].bytes, videoBytes);
  assert.deepEqual(checkPoolUsage(reattachRes.usageReceipt.poolUsage), reattachRes.usageReceipt.poolUsage);
  assert.equal(reattachRes.usageReceipt.poolUsage[0].wallMs, 200);
});
