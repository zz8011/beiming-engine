import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAsyncMediaAdapter } from './adapters/async-media.mjs';
import { createOpenAiAdapter, OPENAI_MAX_RESPONSE_BYTES, wavSeconds } from './adapters/openai.mjs';
import { closedPort, digest, listen, makeJob, makeWav, sendJson, sendRaw } from './test-support.mjs';

const badValue = (pattern) => (error) => error.code === 'contract.bad-value' && pattern.test(error.message);
const unreachable = (pattern) => (error) => error.code === 'env.infer-backend-unreachable' && pattern.test(error.message);
const withModel = (job, id) => ({ ...job, model: { id, digest: digest('a') } });
const chatJob = (params = {}, extra = {}) => makeJob({ params: { messages: [{ role: 'user', content: '你好' }], max_tokens: 64, ...params }, ...extra });
const chatReply = (content = '{"shots":[]}', total = 42) => ({ id: 'cmpl-1', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 32, total_tokens: total } });
const ttsJob = (params = {}, extra = {}) => makeJob({ task: 'audio-tts', params: { input: '北冥有鱼', voice: 'narrator', ...params }, ...extra });
const mediaJob = (params = { prompt: '水墨' }, extra = {}) => makeJob({ task: 'image-gen', params, ...extra });
const record = (overrides = {}) => ({ jobId: 'job-1', status: 'succeeded', outputs: [{ role: 'image', data: Buffer.from('png bytes').toString('base64'), mime: 'image/png' }], usage: { unit: 'image', quantity: 1 }, ...overrides });
// 只管失败路径的看门狗：被测行为坏了（请求永远到不了端点、预算从不触发）时把挂死变成一句明确的红，通过路径不等它。
// set / clear 传调用当时（假时钟冻结 setTimeout 之前）的全局定时器
const watchdogWith = (set, clear) => (promise, ms, message) => {
  let timer = null;
  const expired = new Promise((_, reject) => { timer = set(() => reject(new Error(message)), ms); });
  return Promise.race([promise, expired]).finally(() => clear(timer));
};

test('openai 适配器：chat/completions 定死 model 与 stream:false、带 seed 与认证头，正文落成 text 输出，用量取 total_tokens', async (t) => {
  const server = await listen((req, res) => sendJson(res, 200, chatReply('计划好了', 77)));
  t.after(server.close);
  const adapter = createOpenAiAdapter({ baseUrl: `${server.baseUrl}/`, apiKey: 'unit-test-key', accelClass: 'test-accel', driverFingerprint: 'test-driver/1' });
  assert.equal(adapter.id, 'openai');
  assert.deepEqual(adapter.tasks, ['llm-plan', 'vlm-qa', 'audio-tts']);
  assert.equal(adapter.accelClass, 'test-accel');
  assert.equal(adapter.driverFingerprint, 'test-driver/1');
  const result = await adapter.run(chatJob({ temperature: 0 }, { seed: 7 }), {});
  const [req] = server.requests;
  assert.equal(server.requests.length, 1);
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer unit-test-key');
  assert.equal(req.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(req.body.toString('utf8')), { messages: [{ role: 'user', content: '你好' }], max_tokens: 64, temperature: 0, model: 'unit-test-model', stream: false, seed: 7 });
  assert.deepEqual(result.outputs, [{ role: 'text', bytes: Buffer.from('计划好了'), mime: 'text/plain' }]);
  assert.deepEqual(result.usage, { unit: 'token', quantity: 77, cacheHit: false });
  assert.equal(result.detail.finishReason, 'stop');
  assert.equal(createOpenAiAdapter({ baseUrl: server.baseUrl }).headers, undefined, '适配器对象不暴露认证头');
});

test('openai 适配器：vlm-qa 把 input_ref 部件换成 data URL 图片，没引用到图就拒', async (t) => {
  const server = await listen((req, res) => sendJson(res, 200, chatReply('两只', 5)));
  t.after(server.close);
  const adapter = createOpenAiAdapter({ baseUrl: server.baseUrl });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const job = makeJob({ task: 'vlm-qa', inputs: [{ role: 'image', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: png.length } }],
    params: { messages: [{ role: 'user', content: [{ type: 'text', text: '图里有几只？' }, { type: 'input_ref', role: 'image' }] }] } });
  const refs = [];
  const result = await adapter.run(job, { readInput: async (ref) => { refs.push(ref); return png; } });
  assert.deepEqual(refs, [job.inputs[0].ref]);
  assert.deepEqual(JSON.parse(server.requests[0].body.toString('utf8')).messages, [
    { role: 'user', content: [{ type: 'text', text: '图里有几只？' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] },
  ]);
  assert.equal(result.usage.quantity, 5);
  await assert.rejects(adapter.run(makeJob({ task: 'vlm-qa' }), {}), badValue(/至少要有一个/));
  await assert.rejects(adapter.run(makeJob({ task: 'vlm-qa', params: { messages: [{ role: 'user', content: [{ type: 'input_ref', role: 'nope' }] }] } }), {}), badValue(/没有的 role：nope/));
  await assert.rejects(adapter.run(makeJob({ params: { messages: 'hi' } }), {}), badValue(/params\.messages/));
  await assert.rejects(adapter.run(makeJob({ params: {} }), {}), badValue(/params\.messages/));
  await assert.rejects(adapter.run(makeJob({ params: { messages: [{ role: 'user', content: [{ type: 'input_ref' }] }] } }), {}), badValue(/没有的 role/));
  await assert.rejects(adapter.run(makeJob({ task: 'image-gen' }), {}), badValue(/不执行 image-gen/));
});

test('openai 适配器：非 2xx、响应不合协议、超过字节上限、连不上都报 env.infer-backend-unreachable', async (t) => {
  const big = Buffer.alloc(2048, 0x61);
  const server = await listen((req, res) => {
    switch (JSON.parse(req.body.toString('utf8')).model) {
      case 'non-2xx': return sendJson(res, 500, { error: { message: '后端内部错误' } });
      case 'no-usage': return sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'ok' } }] });
      case 'not-json': return sendRaw(res, 200, Buffer.from('<html>'));
      case 'declared-big': return sendRaw(res, 200, big);
      case 'chunked-big': {
        res.writeHead(200, { 'content-type': 'application/json' });
        for (let index = 0; index < 4; index += 1) res.write(big.subarray(0, 512));
        return res.end();
      }
      default: return sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: { nested: true } } }], usage: { total_tokens: 1 } });
    }
  });
  t.after(server.close);
  const adapter = createOpenAiAdapter({ baseUrl: server.baseUrl, maxResponseBytes: 1024 });
  for (const [scenario, pattern] of [['non-2xx', /HTTP 500：后端内部错误/], ['no-usage', /total_tokens/], ['not-json', /不是 JSON/], ['declared-big', /声明 2048 字节/], ['chunked-big', /超过上限 1024/], ['bad-content', /content/]]) {
    await assert.rejects(adapter.run(withModel(chatJob(), scenario), {}), unreachable(pattern), scenario);
  }
  await assert.rejects(createOpenAiAdapter({ baseUrl: await closedPort() }).run(chatJob(), {}), unreachable(/连不上/));
});

test('openai 适配器：墙钟预算先到报 timeout.budget，调用方中止抛 AbortError（infer.canceled）', async (t) => {
  const withRealWatchdog = watchdogWith(globalThis.setTimeout, globalThis.clearTimeout); // 趁假时钟还没冻结，先取真定时器
  // 同一个端点按请求体里的 model 分流，三段各记各的到达数（独立可观测计数器），不共用一个请求总数
  const seen = { budget: 0, abort: 0, 'pre-aborted': 0 };
  const controller = new AbortController();
  let markArrived;
  const arrived = new Promise((resolve) => { markArrived = resolve; });
  const held = new Set();
  const server = await listen((req, res) => {
    const { model } = JSON.parse(req.body.toString('utf8'));
    seen[model] = (seen[model] ?? 0) + 1;
    if (model !== 'budget') return controller.abort(new Error('用户点了停'));
    held.add(res); // 预算段：收到请求后一直挂着不回包，连接关了再撤掉
    res.on('close', () => held.delete(res));
    markArrived();
  });
  t.after(async () => { for (const res of held) res.destroy(); await server.close(); });
  // fetchImpl 只记一次调用、其余照旧走真 fetch：已中止的调用连 fetch 都不该发起。真 fetch 遇到已中止的 signal 自己也不发请求，
  // 只数 server 收到的请求抓不到「适配器没在入口拦住」这种回归
  const fetchCalls = [];
  const adapter = createOpenAiAdapter({ baseUrl: server.baseUrl, fetchImpl: (url, init) => { fetchCalls.push(url); return fetch(url, init); } });

  // 第 1 段：墙钟预算先到。预算计时器走假时钟，等请求真的到了 server、确在途，再推进 maxWallMs：预算必然落在这笔挂起的请求上，
  // 与 loopback 建连快慢无关（原先 60ms 预算与 300ms 迟到回包赛跑，慢机上请求可能压根没到 server）
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const budgeting = adapter.run(withModel(chatJob({}, { budget: { maxWallMs: 60 } }), 'budget'), {});
    budgeting.catch(() => {}); // 请求没到就红的那条路上走不到断言：收尾拆连接引发的拒绝别变成未处理拒绝
    await withRealWatchdog(arrived, 10_000, '预算段的请求没有抵达 server');
    t.mock.timers.tick(60);
    await assert.rejects(withRealWatchdog(budgeting, 10_000, '预算到点后 run() 仍未结束'), (error) => error.code === 'timeout.budget' && error.name === 'InferError');
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(seen.budget, 1, '预算是在请求抵达 server 之后到点的');

  // 第 2 段：在途请求被调用方中止。中止发生在 server 的 handler 里（请求已抵达、正等回包），不再用定时器抢在 fetch 前面
  await assert.rejects(adapter.run(withModel(chatJob(), 'abort'), { signal: controller.signal }),
    (error) => error.name === 'AbortError' && error.code === 'infer.canceled' && error.cause?.message === '用户点了停');
  assert.equal(seen.abort, 1, '中止由抵达 server 的请求触发，发生在它在途期间');

  // 第 3 段：已中止的调用绝不发请求——fetch 不发起、server 收不到，两处计数的增量都是 0
  const fetchesBefore = fetchCalls.length;
  await assert.rejects(adapter.run(withModel(chatJob(), 'pre-aborted'), { signal: AbortSignal.abort() }), (error) => error.name === 'AbortError' && error.code === 'infer.canceled');
  assert.deepEqual([fetchCalls.length - fetchesBefore, seen['pre-aborted']], [0, 0], '已中止的调用不发请求');
});

test('openai 适配器：audio/speech 只收 wav，时长按 WAV 头量成 audio-sec', async (t) => {
  const wav = makeWav({ sampleRate: 24000, seconds: 0.25 });
  const server = await listen((req, res) => {
    const { voice } = JSON.parse(req.body.toString('utf8'));
    if (voice === 'unsupported') return sendJson(res, 400, { error: { message: 'unsupported voice', type: 'invalid_request_error', code: 'invalid_voice' } });
    if (voice === 'html') return sendRaw(res, 200, Buffer.from('<html>'), { 'content-type': 'text/html' });
    return sendRaw(res, 200, wav, { 'content-type': 'audio/wav' });
  });
  t.after(server.close);
  const adapter = createOpenAiAdapter({ baseUrl: server.baseUrl });
  const result = await adapter.run(ttsJob({ speed: 1.2 }), {});
  assert.equal(server.requests[0].url, '/v1/audio/speech');
  assert.deepEqual(JSON.parse(server.requests[0].body.toString('utf8')), { speed: 1.2, model: 'unit-test-model', input: '北冥有鱼', voice: 'narrator', response_format: 'wav' });
  assert.deepEqual(result.outputs, [{ role: 'speech', bytes: wav, mime: 'audio/wav' }]);
  assert.deepEqual(result.usage, { unit: 'audio-sec', quantity: 0.25, cacheHit: false });
  assert.deepEqual(result.detail, { contentType: 'audio/wav' });
  await assert.rejects(adapter.run(ttsJob({ voice: 'unsupported' }), {}), unreachable(/HTTP 400：unsupported voice/));
  await assert.rejects(adapter.run(ttsJob({ voice: 'html' }), {}), unreachable(/RIFF\/WAVE/));
  await assert.rejects(adapter.run(ttsJob({ response_format: 'mp3' }), {}), badValue(/wav/));
  await assert.rejects(adapter.run(ttsJob({ input: '  ' }), {}), badValue(/params\.input/));
  await assert.rejects(adapter.run(ttsJob({ voice: '' }), {}), badValue(/params\.voice/));
  assert.equal(wavSeconds(wav), 0.25);
  assert.equal(wavSeconds(makeWav({ sampleRate: 48000, channels: 2, seconds: 0.1 })), 0.1);
  assert.throws(() => wavSeconds(wav.subarray(0, 36)), unreachable(/RIFF\/WAVE/));
  assert.throws(() => wavSeconds(Buffer.alloc(12, 0)), unreachable(/RIFF\/WAVE/));
});

test('两个适配器：构造参数不合值域报 contract.bad-value', async () => {
  const closed = await closedPort();
  for (const create of [createOpenAiAdapter, createAsyncMediaAdapter]) {
    for (const options of [{}, { baseUrl: 'ftp://host' }, { baseUrl: `${closed}/v1?x=1` }, { baseUrl: 'host' }, { baseUrl: closed, apiKey: '' }, { baseUrl: closed, accelClass: '' }, { baseUrl: closed, driverFingerprint: '' },
      { baseUrl: closed, maxResponseBytes: 0 }, { baseUrl: closed, fetchImpl: null }]) {
      assert.throws(() => create(options), badValue(/baseUrl|apiKey|accelClass|driverFingerprint|maxResponseBytes|fetchImpl/), JSON.stringify(options));
    }
    assert.equal(create({ baseUrl: closed }).maxResponseBytes, undefined);
  }
  assert.throws(() => createAsyncMediaAdapter({ baseUrl: closed, pollIntervalMs: 0 }), badValue(/pollIntervalMs/));
  assert.throws(() => createAsyncMediaAdapter({ baseUrl: closed, cancelTimeoutMs: -1 }), badValue(/cancelTimeoutMs/));
  assert.equal(OPENAI_MAX_RESPONSE_BYTES, 32 * 1024 * 1024);
});

test('async-media 适配器：提交即 succeeded 走内联快路不再轮询，输入按 base64 内联提交', async (t) => {
  const server = await listen((req, res) => sendJson(res, 200, record()));
  t.after(server.close);
  const adapter = createAsyncMediaAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 5 });
  const job = mediaJob({ prompt: '水墨' }, { seed: 3, inputs: [{ role: 'reference', ref: { uri: `cas://sha256/${'d'.repeat(64)}`, bytes: 3, mime: 'image/png' } }] });
  const result = await adapter.run(job, { readInput: async () => Buffer.from('ref') });
  assert.deepEqual(server.requests.map((req) => [req.method, req.url]), [['POST', '/v1/infer/jobs']]);
  assert.deepEqual(JSON.parse(server.requests[0].body.toString('utf8')), { task: 'image-gen', model: { id: 'unit-test-model', digest: digest('a') }, params: { prompt: '水墨' }, seed: 3,
    inputs: [{ role: 'reference', mime: 'image/png', bytes: 3, data: Buffer.from('ref').toString('base64') }] });
  assert.deepEqual(result.outputs, [{ role: 'image', bytes: Buffer.from('png bytes'), mime: 'image/png' }]);
  assert.deepEqual(result.usage, { unit: 'image', quantity: 1, cacheHit: false });
  assert.deepEqual(adapter.tasks, ['image-gen', 'video-gen', 'audio-sfx', 'denoise', 'upscale']);
  await assert.rejects(adapter.run(makeJob(), {}), badValue(/不执行 llm-plan/));
});

test('async-media 适配器：queued → running → succeeded 按 pollIntervalMs 轮询，产出可内联或按 url（相对路径）拉取', async (t) => {
  const polls = { count: 0 };
  const server = await listen((req, res) => {
    if (req.method === 'POST') return sendJson(res, 200, { jobId: 'job-9', status: 'queued' });
    if (req.url === '/v1/infer/jobs/job-9') {
      polls.count += 1;
      return sendJson(res, 200, polls.count < 2 ? { jobId: 'job-9', status: 'running' } : record({ jobId: 'job-9', outputs: [{ role: 'image', url: '/v1/infer/jobs/job-9/files/0', bytes: 8 }, { role: 'mask', data: Buffer.from('mk').toString('base64'), bytes: 2 }] }));
    }
    if (req.url === '/v1/infer/jobs/job-9/files/0') return sendRaw(res, 200, Buffer.from('url png!'), { 'content-type': 'image/png; charset=binary' });
    return sendJson(res, 404, {});
  });
  t.after(server.close);
  const started = Date.now();
  const result = await createAsyncMediaAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 40 }).run(mediaJob(), {});
  assert.ok(Date.now() - started >= 75, '两次轮询各等了一个间隔');
  assert.equal(polls.count, 2);
  assert.deepEqual(server.requests.map((req) => [req.method, req.url]), [['POST', '/v1/infer/jobs'], ['GET', '/v1/infer/jobs/job-9'], ['GET', '/v1/infer/jobs/job-9'], ['GET', '/v1/infer/jobs/job-9/files/0']]);
  assert.deepEqual(result.outputs, [{ role: 'image', bytes: Buffer.from('url png!'), mime: 'image/png' }, { role: 'mask', bytes: Buffer.from('mk') }]);
  assert.deepEqual(result.detail, { jobId: 'job-9' });
});

test('async-media 适配器：调用方中止或预算用完时先向端点发 cancel，再抛 AbortError 或 timeout.budget；cancel 失败只记不盖', async (t) => {
  const withRealWatchdog = watchdogWith(globalThis.setTimeout, globalThis.clearTimeout); // 趁假时钟还没冻结，先取真定时器
  // 调用方中止分支：真实 HTTP 端点，收到首次 GET 轮询后经因果握手立即中止，消除盲等定时器竞态
  let markFirstPoll;
  const firstPollSeen = new Promise((resolve) => { markFirstPoll = resolve; });
  const server = await listen((req, res) => {
    if (req.url.endsWith('/cancel')) return sendJson(res, 202, { jobId: 'job-7', status: 'canceled' });
    if (req.method === 'GET' && req.url === '/v1/infer/jobs/job-7') {
      sendJson(res, 200, { jobId: 'job-7', status: 'running' });
      markFirstPoll();
      return;
    }
    return sendJson(res, 200, { jobId: 'job-7', status: 'running' });
  });
  t.after(server.close);
  const adapter = createAsyncMediaAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 5 });
  const controller = new AbortController();
  const pending = adapter.run(mediaJob(), { signal: controller.signal });
  const abortWhenPolled = firstPollSeen.then(() => controller.abort(new Error('用户点了停')));
  await assert.rejects(pending, (error) => error.name === 'AbortError' && error.code === 'infer.canceled' && error.cause?.message === '用户点了停' && error.cancel?.ok === true && error.cancel.status === 202);
  await abortWhenPolled;
  const abortCancels = server.requests.filter((req) => req.url === '/v1/infer/jobs/job-7/cancel');
  assert.equal(abortCancels.length, 1);
  assert.equal(abortCancels[0].method, 'POST');
  assert.ok(server.requests.filter((req) => req.method === 'GET' && req.url === '/v1/infer/jobs/job-7').length >= 1, '中止前至少轮询过一次');

  // 墙钟预算耗尽分支：注入确定性内存 fetchImpl 消除 loopback 调度抖动，保持紧凑预算并验证 202 / 500 取消路径
  const jsonResponse = (status, value) => {
    const body = Buffer.from(JSON.stringify(value));
    const headers = new Map([['content-type', 'application/json'], ['content-length', String(body.length)]]);
    return { ok: status >= 200 && status < 300, status, headers: { get: (name) => headers.get(name.toLowerCase()) ?? null }, body: [body] };
  };
  const makeBudgetFetch = (jobId, cancelStatus, cancelBody) => {
    const requests = [];
    let markFirstPoll;
    const firstPoll = new Promise((resolve) => { markFirstPoll = resolve; });
    const fetchImpl = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase();
      const { pathname } = new URL(url);
      if (init.signal?.aborted) throw init.signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' });
      requests.push({ method, url: pathname });
      if (method === 'POST' && pathname === '/v1/infer/jobs') return jsonResponse(200, { jobId, status: 'running' });
      if (method === 'GET' && pathname === `/v1/infer/jobs/${jobId}`) {
        markFirstPoll();
        return jsonResponse(200, { jobId, status: 'running' });
      }
      if (method === 'POST' && pathname === `/v1/infer/jobs/${jobId}/cancel`) return jsonResponse(cancelStatus, cancelBody);
      return jsonResponse(404, {});
    };
    return { fetchImpl, requests, firstPoll };
  };
  // 预算计时器走假时钟：等端点确实答复过首次轮询再推进 maxWallMs，「预算耗尽前至少轮询过一次」由因果顺序保证，
  // 不再押「5ms 轮询定时器先于预算定时器」这条真时钟先后。轮询间隔 wait() 走 node:timers/promises，不受假时钟影响，照常真跑。
  // 交回 run() 拒绝的原因（预算从不触发时是看门狗那句红），由调用方断言
  const exhaustBudget = async (budgetFetch, maxWallMs) => {
    // 只给失败路径收尾用：预算从不触发（看门狗已红）时停掉还在轮询的 run()，红完进程照常退出；预算正常触发时 run() 早已结束，这一下是空操作
    const controller = new AbortController();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = createAsyncMediaAdapter({ baseUrl: 'http://async-media.test', pollIntervalMs: 5, fetchImpl: budgetFetch.fetchImpl })
        .run(mediaJob({ prompt: 'x' }, { budget: { maxWallMs } }), { signal: controller.signal });
      const settled = pending.then(() => null, (error) => error);
      await withRealWatchdog(budgetFetch.firstPoll, 10_000, '预算耗尽前端点没有收到过轮询');
      t.mock.timers.tick(maxWallMs);
      return await withRealWatchdog(settled, 10_000, '预算到点后 run() 仍未结束');
    } finally {
      t.mock.timers.reset();
      controller.abort();
    }
  };

  const budgetOk = makeBudgetFetch('job-7', 202, { jobId: 'job-7', status: 'canceled' });
  const budgetError = await exhaustBudget(budgetOk, 40);
  assert.ok(budgetError?.code === 'timeout.budget' && budgetError.cancel?.ok === true && budgetError.cancel.status === 202, '预算耗尽先向端点发 cancel（202），再抛 timeout.budget');
  const budgetCancels = budgetOk.requests.filter((req) => req.url === '/v1/infer/jobs/job-7/cancel');
  assert.equal(budgetCancels.length, 1);
  assert.equal(budgetCancels[0].method, 'POST');
  assert.ok(budgetOk.requests.filter((req) => req.method === 'GET' && req.url === '/v1/infer/jobs/job-7').length >= 1, '预算耗尽前至少轮询过一次');

  // cancel 自己失败：原错误照抛，cancel.ok 为 false
  const budgetBroken = makeBudgetFetch('job-8', 500, {});
  const brokenError = await exhaustBudget(budgetBroken, 30);
  assert.ok(brokenError?.code === 'timeout.budget' && brokenError.cancel?.ok === false && /HTTP 500/.test(brokenError.cancel.message), 'cancel 失败只记不盖：照抛 timeout.budget，cancel.ok 为 false');
  const brokenCancels = budgetBroken.requests.filter((req) => req.url === '/v1/infer/jobs/job-8/cancel');
  assert.equal(brokenCancels.length, 1);
  assert.equal(brokenCancels[0].method, 'POST');
});

test('async-media 适配器：failed/canceled 报 failure.infer-backend，记录不合协议报 env.infer-backend-unreachable；已见终态就不 cancel', async (t) => {
  const scenarios = {
    failed: [record({ status: 'failed', error: '显存不足', outputs: undefined, usage: undefined }), 'failure.infer-backend', /判为 failed：显存不足/],
    canceled: [record({ status: 'canceled', outputs: undefined, usage: undefined }), 'failure.infer-backend', /判为 canceled/],
    'bad-status': [record({ status: 'done' }), 'env.infer-backend-unreachable', /status 不在/],
    'no-outputs': [record({ outputs: [] }), 'env.infer-backend-unreachable', /没有 outputs/],
    'no-usage': [record({ usage: undefined }), 'env.infer-backend-unreachable', /缺 usage/],
    'bad-unit': [record({ usage: { unit: 'coins', quantity: 1 } }), 'env.infer-backend-unreachable', /缺 usage/],
    'negative-quantity': [record({ usage: { unit: 'image', quantity: -1 } }), 'env.infer-backend-unreachable', /缺 usage/],
    'bytes-mismatch': [record({ outputs: [{ role: 'image', data: Buffer.from('abc').toString('base64'), bytes: 4 }] }), 'env.infer-backend-unreachable', /声明 4 字节，实际 3 字节/],
    'file-url': [record({ outputs: [{ role: 'image', url: 'file:///etc/passwd' }] }), 'env.infer-backend-unreachable', /不是 http\(s\) 地址/],
    'no-source': [record({ outputs: [{ role: 'image' }] }), 'env.infer-backend-unreachable', /既没有 data 也没有 url/],
  };
  const server = await listen((req, res) => sendJson(res, 200, scenarios[JSON.parse(req.body.toString('utf8')).params.prompt][0]));
  t.after(server.close);
  const adapter = createAsyncMediaAdapter({ baseUrl: server.baseUrl });
  for (const [scenario, [, code, pattern]] of Object.entries(scenarios)) {
    await assert.rejects(adapter.run(mediaJob({ prompt: scenario }), {}), (error) => error.code === code && pattern.test(error.message), scenario);
  }
  assert.equal(server.requests.some((req) => req.url.endsWith('/cancel')), false);
  // 轮询回的 jobId 与请求的不一致：协议不符，挂着的作业去 cancel
  const drifted = await listen((req, res) => (req.url.endsWith('/cancel') ? sendJson(res, 200, {}) : sendJson(res, 200, req.method === 'POST' ? { jobId: 'job-2', status: 'queued' } : record({ jobId: 'other' }))));
  t.after(drifted.close);
  await assert.rejects(createAsyncMediaAdapter({ baseUrl: drifted.baseUrl, pollIntervalMs: 5 }).run(mediaJob(), {}),
    (error) => error.code === 'env.infer-backend-unreachable' && /jobId 与请求的不一致/.test(error.message) && error.cancel?.ok === true);
});

test('async-media 适配器：轮询中途端点出错，已提交的作业先 cancel 再报 env.infer-backend-unreachable', async (t) => {
  const server = await listen((req, res) => {
    if (req.url.endsWith('/cancel')) return sendJson(res, 202, {});
    if (req.method === 'POST') return sendJson(res, 200, { jobId: 'job-3', status: 'running' });
    return sendJson(res, 502, { error: { message: 'bad gateway' } });
  });
  t.after(server.close);
  await assert.rejects(createAsyncMediaAdapter({ baseUrl: server.baseUrl, pollIntervalMs: 5 }).run(mediaJob(), {}),
    (error) => error.code === 'env.infer-backend-unreachable' && /HTTP 502：bad gateway/.test(error.message) && error.cancel?.ok === true && error.cancel.status === 202);
  assert.equal(server.requests.at(-1).url, '/v1/infer/jobs/job-3/cancel');
});

test('async-media 适配器：连不上、提交回的不是 JSON、产出超过字节上限都报 env.infer-backend-unreachable', async (t) => {
  const server = await listen((req, res) => {
    if (req.url === '/files/big') return sendRaw(res, 200, Buffer.alloc(2048, 0x61), { 'content-type': 'image/png' });
    if (JSON.parse(req.body.toString('utf8')).model.id === 'not-json') return sendRaw(res, 200, Buffer.from('<html>'));
    return sendJson(res, 200, record({ outputs: [{ role: 'image', url: '/files/big' }] }));
  });
  t.after(server.close);
  const adapter = createAsyncMediaAdapter({ baseUrl: server.baseUrl, maxResponseBytes: 1024 });
  await assert.rejects(adapter.run(withModel(mediaJob(), 'not-json'), {}), unreachable(/提交作业 回的不是 JSON/));
  await assert.rejects(adapter.run(mediaJob(), {}), unreachable(/outputs\[0\] (声明 2048|超过上限 1024)/));
  await assert.rejects(createAsyncMediaAdapter({ baseUrl: await closedPort() }).run(mediaJob(), {}), unreachable(/提交作业 连不上/));
});

test('transport：流式读体中途断连与 302 跨源重定向均映射为 env.infer-backend-unreachable', async (t) => {
  const broken = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1024' });
    // 响应头与首块真正刷到连接上之后再拆 socket：断连一定落在「读体中途」，不靠 10ms 定时器与刷出赛跑
    res.write('{"partial":', () => res.socket.destroy());
  });
  const other = await listen((req, res) => sendJson(res, 200, { ok: true }));
  const redirector = await listen((req, res) => {
    res.writeHead(302, { location: `${other.baseUrl}/secret` });
    res.end();
  });
  t.after(() => Promise.all([broken.close(), other.close(), redirector.close()]));
  await assert.rejects(createOpenAiAdapter({ baseUrl: broken.baseUrl }).run(makeJob(), {}), unreachable(/读取响应体中断/));
  await assert.rejects(createOpenAiAdapter({ baseUrl: redirector.baseUrl }).run(makeJob(), {}), unreachable(/连不上/));
  assert.equal(other.requests.length, 0, '302 跨源重定向未被跟随');
});

test('openai 适配器：截断 WAV（20 字节 fmt 块不完整）报 env.infer-backend-unreachable', async (t) => {
  const truncated = Buffer.alloc(20);
  truncated.write('RIFF', 0, 'ascii');
  truncated.writeUInt32LE(12, 4);
  truncated.write('WAVE', 8, 'ascii');
  truncated.write('fmt ', 12, 'ascii');
  truncated.writeUInt32LE(16, 16);
  const server = await listen((req, res) => sendRaw(res, 200, truncated, { 'content-type': 'audio/wav' }));
  t.after(server.close);
  const job = makeJob({ task: 'audio-tts', params: { input: 'hi', voice: 'alloy', response_format: 'wav' } });
  await assert.rejects(createOpenAiAdapter({ baseUrl: server.baseUrl }).run(job, {}), unreachable(/RIFF\/WAVE/));
});

test('async-media 适配器：非法 URL、同源鉴权 / 跨源不泄凭据、带尾空格 Content-Type', async (t) => {
  const external = await listen((req, res) => sendRaw(res, 200, Buffer.from('ext-img'), { 'content-type': 'image/png ; charset=binary' }));
  const origin = await listen((req, res) => {
    if (req.url === '/files/auth') {
      if (req.headers.authorization !== 'Bearer secret-token') return sendJson(res, 401, { error: { message: 'unauthorized' } });
      return sendRaw(res, 200, Buffer.from('same-origin-img'), { 'content-type': 'image/png ; charset=binary' });
    }
    const mode = JSON.parse(req.body.toString('utf8')).model.id;
    if (mode === 'bad-url') return sendJson(res, 200, record({ outputs: [{ role: 'image', url: 'http://[::1' }] }));
    if (mode === 'same-origin') return sendJson(res, 200, record({ outputs: [{ role: 'image', url: '/files/auth' }] }));
    return sendJson(res, 200, record({ outputs: [{ role: 'image', url: `${external.baseUrl}/out.png` }] }));
  });
  t.after(() => Promise.all([external.close(), origin.close()]));
  const adapter = createAsyncMediaAdapter({ baseUrl: origin.baseUrl, apiKey: 'secret-token' });
  await assert.rejects(adapter.run(withModel(mediaJob(), 'bad-url'), {}), unreachable(/不是合法 URL/));
  const same = await adapter.run(withModel(mediaJob(), 'same-origin'), {});
  assert.deepEqual([same.outputs[0].bytes.toString(), same.outputs[0].mime], ['same-origin-img', 'image/png']);
  const cross = await adapter.run(withModel(mediaJob(), 'cross-origin'), {});
  assert.deepEqual([cross.outputs[0].bytes.toString(), cross.outputs[0].mime], ['ext-img', 'image/png']);
  assert.equal(external.requests[0].headers.authorization, undefined, '跨源下载绝不透传 authorization');
});
