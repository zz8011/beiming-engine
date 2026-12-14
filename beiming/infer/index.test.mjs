import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { checkPoolUsage, POOL_USAGE_UNITS } from '../jobs/ledger.mjs';
import { createAsyncMediaAdapter } from './adapters/async-media.mjs';
import { createOpenAiAdapter } from './adapters/openai.mjs';
import { openInferCas } from './cache.mjs';
import { createInferClient } from './index.mjs';
import { computeInferKey, INFER_USAGE_UNITS, validateInferLock } from './protocol.mjs';
import { digest, listen, makeJob, makeWav, closedPort, sendJson, sendRaw } from './test-support.mjs';
// 错误码是否在仓库错误码表登记过（errors.json）
const isRegistered = (code) => JSON.parse(readFileSync(new URL('../kernel/contracts/errors/errors.json', import.meta.url), 'utf8')).codes.some((c) => c.code === code);

const hexOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bad = (pattern) => (error) => error.code === 'contract.bad-value' && pattern.test(error.message);

function casFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bm-infer-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { cas: openInferCas(join(dir, 'cas')), dir };
}

// 内存适配器：不连网，记下 run 次数、拿到的 signal 与读到的输入；result 是返回值或按作业算返回值的函数
function stub({ id = 'stub', tasks = ['llm-plan'], accelClass = 'test-class', driverFingerprint = 'stub/0', result } = {}) {
  const state = { calls: 0, signals: [], inputs: [] };
  return {
    id, tasks, accelClass, driverFingerprint, state,
    async run(job, { signal, readInput } = {}) {
      state.calls += 1;
      state.signals.push(signal);
      for (const input of job.inputs ?? []) state.inputs.push(Buffer.from(await readInput(input.ref)));
      if (typeof result === 'function') return result(job);
      return result ?? { outputs: [{ role: 'text', bytes: Buffer.from(`${id}:${job.task}`), mime: 'text/plain' }], usage: { unit: 'token', quantity: 7, cacheHit: false }, detail: { adapter: id } };
    },
  };
}
const text = (value) => ({ outputs: [{ role: 'text', bytes: Buffer.from(value) }], usage: { unit: 'token', quantity: 3, cacheHit: false } });
const ttsJob = (overrides = {}) => makeJob({ task: 'audio-tts', params: { input: '北冥有鱼', voice: 'narrator' }, ...overrides });

test('infer 客户端：首次执行物化进 CAS 并签发锁，第二次 100% 命中、零请求、用量记 0', async (t) => {
  const { cas } = casFixture(t);
  const adapter = stub();
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob({ seed: 11 });
  const requestKey = computeInferKey(job);
  const first = await client.run(job);
  assert.equal(first.cacheHit, false);
  assert.equal(first.requestKey, requestKey);
  assert.equal(adapter.state.calls, 1);
  assert.equal(first.lock.requestKey, requestKey);
  assert.deepEqual([first.lock.modelId, first.lock.modelDigest, first.lock.seed], ['unit-test-model', digest('a'), 11]);
  assert.deepEqual(first.lock.executor, { adapter: 'stub', accelClass: 'test-class', driverFingerprint: 'stub/0' });
  assert.deepEqual(first.lock.outputs, [{ role: 'text', ref: { uri: `cas://sha256/${hexOf(Buffer.from('stub:llm-plan'))}`, bytes: 13, mime: 'text/plain' } }]);
  assert.deepEqual([first.lock.usage.unit, first.lock.usage.quantity, first.lock.usage.cacheHit], ['token', 7, false]);
  assert.equal(first.lock.usage.wallMs >= 0, true);
  validateInferLock(first.lock);
  assert.equal(cas.getLock(requestKey).outputs[0].ref.uri, first.lock.outputs[0].ref.uri, '锁落进了 CAS');
  assert.equal(cas.read(first.outputs[0].ref.uri).toString(), 'stub:llm-plan');
  assert.deepEqual(first.outputs.map((output) => output.bytes.toString()), ['stub:llm-plan']);
  assert.deepEqual(first.detail, { adapter: 'stub' });
  // poolUsage 是账本 0.2 的合法条目：池 infer、类别随适配器、单位与数量随产出、未命中
  assert.deepEqual(checkPoolUsage(first.poolUsage), first.poolUsage);
  assert.deepEqual({ ...first.poolUsage[0], wallMs: 0 }, { pool: 'infer', accelClass: 'test-class', unit: 'token', quantity: 7, wallMs: 0, cacheHit: false });
  assert.equal(first.poolUsage[0].wallMs, first.lock.usage.wallMs);

  const second = await client.run(job);
  assert.equal(second.cacheHit, true);
  assert.equal(adapter.state.calls, 1, '命中不再调适配器');
  assert.deepEqual(second.lock, first.lock);
  assert.deepEqual(second.outputs, first.outputs);
  assert.equal(second.poolUsage[0].quantity, 0);
  assert.equal(second.poolUsage[0].cacheHit, true);
  assert.equal(second.poolUsage[0].unit, 'token');
  assert.equal(second.poolUsage[0].wallMs >= 0, true);
  assert.deepEqual(checkPoolUsage(second.poolUsage), second.poolUsage);
  assert.equal(Object.hasOwn(second, 'detail'), false);
  // 换 budget 不换请求内容：仍是同一个请求键，照样命中
  assert.equal((await client.run({ ...job, budget: { maxWallMs: 1 } })).cacheHit, true);
  assert.equal(adapter.state.calls, 1);
  // 调用方给 adapter 参数也不改变命中判断
  assert.equal((await client.run(job, { adapter: 'stub' })).cacheHit, true);
  assert.equal((await client.run(job, { lock: first.lock })).cacheHit, true);
  assert.equal(adapter.state.calls, 1);
});

test('infer 客户端：传入的锁命中零请求；CAS 缺产出就重跑并与参考锁核对；strictLock 下摘要漂移拦下且旧锁不被覆盖', async (t) => {
  const { cas } = casFixture(t);
  const adapter = stub();
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob();
  const first = await client.run(job);
  const other = casFixture(t).cas;
  // 另一个 CAS 里只有锁没有产出：命中不了，重跑一次；产出一致就不报漂移，新锁写进这个 CAS
  const fresh = createInferClient({ cas: other, adapters: [adapter] });
  const rerun = await fresh.run(job, { lock: first.lock });
  assert.deepEqual([rerun.cacheHit, rerun.drift ?? null, adapter.state.calls], [false, null, 2]);
  assert.deepEqual(rerun.lock.outputs, first.lock.outputs);
  assert.equal(other.getLock(computeInferKey(job)).outputs[0].ref.uri, first.lock.outputs[0].ref.uri);
  assert.equal(rerun.lock.usage.wallMs >= 0 && rerun.lock.createdAt >= first.lock.createdAt, true);

  // 后端换了产出：宽松模式记 drift 并签发反映实际产出的新锁
  const drifted = stub({ result: text('changed answer') });
  const lenientClient = createInferClient({ cas, adapters: [drifted] });
  rmSync(join(cas.root, 'sha256', first.lock.outputs[0].ref.uri.slice(-64).slice(0, 2)), { recursive: true });
  const lenient = await lenientClient.run(job, { lock: first.lock, strictLock: false });
  assert.equal(lenient.cacheHit, false);
  assert.deepEqual(lenient.drift, [{ role: 'text', field: 'uri', expected: first.lock.outputs[0].ref.uri, actual: `cas://sha256/${hexOf(Buffer.from('changed answer'))}` }]);
  assert.equal(lenient.lock.outputs[0].ref.uri, `cas://sha256/${hexOf(Buffer.from('changed answer'))}`);

  // 严格模式（默认）：同样的漂移直接抛 contract.infer-digest-mismatch，旧锁原样保留
  const strictAdapter = stub({ result: text('changed again') });
  const strictClient = createInferClient({ cas, adapters: [strictAdapter] });
  const locked = cas.getLock(computeInferKey(job));
  rmSync(join(cas.root, 'sha256', lenient.lock.outputs[0].ref.uri.slice(-64).slice(0, 2)), { recursive: true });
  await assert.rejects(strictClient.run(job, { lock: lenient.lock }), (error) => error.code === 'contract.infer-digest-mismatch' && /text（uri）/.test(error.message));
  assert.equal(strictAdapter.state.calls, 1, '拦下之前适配器已经跑过');
  assert.deepEqual(cas.getLock(computeInferKey(job)), locked, '旧锁没被覆盖');
  validateInferLock(locked);
  assert.equal(lockFiles(cas).length, 1, '没有多出锁文件');

  // 传入的锁与作业不配：请求键不一致、锁本身不合法，都在调适配器之前拒
  const guarded = stub();
  const guard = createInferClient({ cas, adapters: [guarded] });
  await assert.rejects(guard.run(makeJob({ params: { messages: [{ role: 'user', content: '另一句' }] } }), { lock: first.lock }), bad(/请求键不一致/));
  await assert.rejects(guard.run(job, { lock: { ...first.lock, usage: { wallMs: 1, unit: 'image', quantity: 1, cacheHit: true } } }), (error) => /^IL2：/.test(error.message));
  await assert.rejects(guard.run(job, { lock: { ...first.lock, outputs: [] } }), /outputs 至少 1 项/);
  await assert.rejects(guard.run(job, { lock: { ...first.lock, requestKey: digest('f') } }), bad(/请求键不一致/));
  await assert.rejects(guard.run(job, { strictLock: 'yes' }), bad(/strictLock/));
  await assert.rejects(guard.run({ ...job, extra: 1 }), (error) => error.code === 'contract.unknown-key');
  await assert.rejects(guard.run({ ...job, budget: { maxWallMs: 0 } }), /budget\.maxWallMs/);
  assert.equal(guarded.state.calls, 0);
  assert.equal(lockFiles(cas).length, 1, '被拒的调用没有落锁');
});

test('infer 客户端：CAS 里的产出被删或被改都算未命中，重跑修复后再次命中', async (t) => {
  const { cas } = casFixture(t);
  const adapter = stub();
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob();
  const blob = join(cas.root, 'sha256', hexOf(Buffer.from('stub:llm-plan')).slice(0, 2), hexOf(Buffer.from('stub:llm-plan')));
  const first = await client.run(job);
  assert.equal(exists(blob), true);
  rmSync(blob);
  const repaired = await client.run(job);
  assert.deepEqual([repaired.cacheHit, adapter.state.calls], [false, 2]);
  assert.equal(repaired.drift, undefined, '产出与锁一致，不算漂移');
  assert.equal((await client.run(job)).cacheHit, true);
  assert.equal(adapter.state.calls, 2);
  // 字节数一样但内容变了：摘要对不上，同样未命中
  writeFileSync(blob, Buffer.from('stub:llm-plam'));
  const again = await client.run(job);
  assert.deepEqual([again.cacheHit, adapter.state.calls], [false, 3]);
  assert.equal(again.outputs[0].bytes.toString(), 'stub:llm-plan');
  assert.equal((await client.run(job)).cacheHit, true);
  assert.equal(first.cacheHit, false);
});

const exists = (file) => statSync(file, { throwIfNoEntry: false }) !== undefined;
// CAS 里的锁文件（locks/<ab>/<hex>.json）个数；locks 目录还没建就是 0
const lockFiles = (cas) => exists(join(cas.root, 'locks')) ? readdirSync(join(cas.root, 'locks'), { recursive: true }).filter((name) => name.endsWith('.json')) : [];

test('infer 客户端：适配器按任务认领、显式指定、兜底；没有适配器报 env.missing-tool；构造参数不合法直接拒', async (t) => {
  const { cas } = casFixture(t);
  const a = stub({ id: 'a', tasks: ['llm-plan'] });
  const b = stub({ id: 'b', tasks: ['audio-tts', 'image-gen'], result: (job) => ({ outputs: [{ role: 'speech', bytes: Buffer.from(job.params.input) }], usage: { unit: 'audio-sec', quantity: 0.5, cacheHit: false } }) });
  const client = createInferClient({ cas, adapters: [a, b] });
  assert.equal((await client.run(makeJob())).lock.executor.adapter, 'a');
  assert.equal((await client.run(ttsJob())).lock.executor.adapter, 'b');
  assert.deepEqual([a.state.calls, b.state.calls], [1, 1]);
  // 显式指定：id 或适配器对象都行；不执行这项任务的、不存在的 id 都拒
  assert.equal((await client.run(ttsJob({ params: { input: '第二句', voice: 'narrator' } }), { adapter: 'b' })).lock.executor.adapter, 'b');
  assert.equal((await client.run(makeJob({ params: { messages: [{ role: 'user', content: '二' }] } }), { adapter: a })).lock.executor.adapter, 'a');
  await assert.rejects(client.run(makeJob(), { adapter: 'b' }), bad(/适配器 b 不执行 llm-plan/));
  await assert.rejects(client.run(makeJob(), { adapter: 'nope' }), bad(/没有 id 为 nope 的适配器/));
  assert.deepEqual([a.state.calls, b.state.calls], [2, 2], '被拒的调用没有碰到适配器');
  // 没人认领：env.missing-tool；设了 defaultAdapter 就交给它
  const upscale = makeJob({ task: 'upscale', params: { scale: 2 } });
  await assert.rejects(client.run(upscale), (error) => error.code === 'env.missing-tool' && /upscale/.test(error.message) && error.hint !== '');
  assert.deepEqual([a.state.calls, b.state.calls], [2, 2]);
  const withDefault = createInferClient({ cas, adapters: [a, b], defaultAdapter: 'a' });
  assert.equal((await withDefault.run(makeJob({ params: { messages: [{ role: 'user', content: '默认兜底' }] } }))).lock.executor.adapter, 'a');
  assert.equal((await withDefault.run(upscale)).lock.executor.adapter, 'a', '没人认领的任务交给 defaultAdapter');
  await assert.rejects(withDefault.run(upscale, { adapter: b }), bad(/适配器 b 不执行 upscale/));
  assert.equal((await withDefault.run(ttsJob({ params: { input: '第三句', voice: 'narrator' } }))).lock.executor.adapter, 'b');
  const byObject = createInferClient({ cas, adapters: { a, b }, defaultAdapter: a });
  assert.equal((await byObject.run(upscale)).lock.executor.adapter, 'a');
  assert.equal((await byObject.run(makeJob({ params: { messages: [{ role: 'user', content: '三' }] } }))).lock.executor.adapter, 'a');
  // 构造参数
  assert.throws(() => createInferClient({ cas: {}, adapters: [a] }), bad(/缺 put/));
  assert.throws(() => createInferClient({ cas, adapters: [] }), bad(/至少要有一个适配器/));
  assert.throws(() => createInferClient({ cas, adapters: [a, stub({ id: 'a' })] }), bad(/id 重复：a/));
  assert.throws(() => createInferClient({ cas, adapters: [{ id: 'x' }] }), bad(/要有 id、tasks/));
  assert.throws(() => createInferClient({ cas, adapters: [a], defaultAdapter: 'zzz' }), bad(/defaultAdapter zzz 不在 adapters 里/));
  assert.throws(() => createInferClient({ adapters: [a] }), bad(/缺 put/));
  assert.equal(isRegistered('env.missing-tool'), true);
});

test('infer 客户端：输入引用 cas:// 要在 CAS 里，file:// 读本地文件；字节数不符、符号链接、不存在都拒', async (t) => {
  const { cas, dir } = casFixture(t);
  const echo = stub({ result: () => text('ok') });
  const client = createInferClient({ cas, adapters: [echo] });
  const refBytes = Buffer.from('参考图 bytes');
  const casRef = { uri: cas.put(refBytes, { mime: 'image/png' }).uri, bytes: refBytes.length, mime: 'image/png' };
  const run = (ref) => client.run(makeJob({ inputs: [{ role: 'reference', ref }], params: { messages: [{ role: 'user', content: '看图' }] } }), { adapter: echo });
  await run(casRef);
  await run({ uri: casRef.uri, bytes: refBytes.length });
  assert.deepEqual([echo.state.inputs, echo.state.calls], [[refBytes, refBytes], 2]);
  await assert.rejects(run({ uri: `cas://sha256/${'e'.repeat(64)}`, bytes: 3 }), bad(/不在 CAS 里/));
  const misdeclared = new RegExp(`声明 ${refBytes.length + 1} 字节，实际 ${refBytes.length} 字节`);
  await assert.rejects(run({ ...casRef, bytes: refBytes.length + 1 }), bad(misdeclared));
  assert.equal(echo.state.inputs.length, 2, '读不到的输入没有交给适配器');
  assert.equal(lockFiles(cas).length, 2, '读不到输入的作业没有落锁');

  const file = join(dir, '参考 图.bin');
  writeFileSync(file, refBytes);
  const local = { uri: pathToFileURL(file).href, bytes: refBytes.length };
  await run(local);
  assert.deepEqual(echo.state.inputs[2], refBytes);
  await assert.rejects(run({ ...local, bytes: 1 }), bad(new RegExp(`声明 1 字节，实际 ${refBytes.length} 字节`)));
  await assert.rejects(run({ uri: pathToFileURL(join(dir, 'nonexistent', 'ref.bin')).href, bytes: refBytes.length }), bad(/不存在/));
  await assert.rejects(run({ uri: pathToFileURL(dir).href, bytes: refBytes.length }), bad(/不是普通文件/));
  await assert.rejects(run({ uri: 'file://localhost', bytes: refBytes.length }), bad(/不是有效的本地文件 URI|不是普通文件/));
  try {
    symlinkSync(file, join(dir, 'link.bin'));
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return t.skip(`这台机器建不了符号链接：${error.code}`);
    throw error;
  }
  await assert.rejects(run({ uri: pathToFileURL(join(dir, 'link.bin')).href, bytes: refBytes.length }), bad(/不是普通文件（符号链接不算）/));
  assert.deepEqual([echo.state.inputs.length, lockFiles(cas).length], [3, 3], '读不到输入的作业既没拿到输入也没落锁');
  // 协议层先拒的引用根本到不了客户端
  await assert.rejects(run({ uri: 'file://remote-host/share/ref.png', bytes: refBytes.length }), (error) => /^IJ1：/.test(error.message));
  await assert.rejects(run({ uri: 'file:///data/../ref.png', bytes: refBytes.length }), (error) => /^IJ1：/.test(error.message));
});

test('infer 客户端：已中止的 signal 不碰缓存也不发请求；适配器的失败原样透传且不落锁', async (t) => {
  const { cas } = casFixture(t);
  const adapter = stub();
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob();
  const first = await client.run(job);
  const controller = new AbortController();
  const reason = new Error('调用方叫停');
  controller.abort(reason);
  for (const cached of [first.lock, undefined]) {
    await assert.rejects(client.run(job, { lock: cached, signal: controller.signal }), (error) => error.name === 'AbortError' && error.code === 'infer.canceled' && error.cause === reason);
  }
  assert.equal(adapter.state.calls, 1);
  const fresh = makeJob({ params: { messages: [{ role: 'user', content: '未缓存' }] } });
  await assert.rejects(client.run(fresh, { signal: controller.signal }), (error) => error.code === 'infer.canceled');
  assert.equal(adapter.state.calls, 1);
  assert.equal(cas.getLock(computeInferKey(fresh)), null);

  // 适配器抛的错原样交回调用方（码不丢），不签锁
  const failing = stub({ result: () => { throw Object.assign(new Error('后端连不上'), { code: 'env.infer-backend-unreachable' }); } });
  const failingClient = createInferClient({ cas, adapters: [failing] });
  await assert.rejects(failingClient.run(fresh), (error) => error.code === 'env.infer-backend-unreachable' && error.message === '后端连不上');
  assert.equal(cas.getLock(computeInferKey(fresh)), null);
});

test('infer 客户端：适配器产出先过形状——空产出、重复 role、坏字节、用量不实都拒；合法的 mime 与 weightsSha256 进锁', async (t) => {
  const { cas } = casFixture(t);
  const run = (result) => createInferClient({ cas, adapters: [stub({ result: () => result })] }).run(makeJob());
  for (const [result, pattern] of [
    [null, /run 必须解析为/],
    [{}, /run 必须解析为/],
    [{ outputs: [], usage: { unit: 'token', quantity: 1, cacheHit: false } }, /run 必须解析为/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a') }, { role: 'text', bytes: Buffer.from('b') }], usage: { unit: 'token', quantity: 1, cacheHit: false } }, /outputs 每项必须是/],
    [{ outputs: [{ role: 'Bad', bytes: Buffer.from('a') }], usage: { unit: 'token', quantity: 1, cacheHit: false } }, /outputs 每项必须是/],
    [{ outputs: [{ role: 'text', bytes: 'a' }], usage: { unit: 'token', quantity: 1, cacheHit: false } }, /outputs 每项必须是/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a'), mime: 'bad' }], usage: { unit: 'token', quantity: 1, cacheHit: false } }, /outputs 每项必须是/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a') }], usage: { unit: 'seconds', quantity: 1, cacheHit: false } }, /usage 必须是/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a') }], usage: { unit: 'token', quantity: -1, cacheHit: false } }, /usage 必须是/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a') }], usage: { unit: 'token', quantity: 1, cacheHit: true } }, /usage 必须是/],
    [{ outputs: [{ role: 'text', bytes: Buffer.from('a') }], usage: { unit: 'token', quantity: 1, cacheHit: false }, weightsSha256: 'abc' }, /weightsSha256 必须是/],
  ]) {
    await assert.rejects(run(result), bad(pattern), JSON.stringify(result));
  }
  assert.deepEqual(lockFiles(cas), [], '坏产出不落锁');
  const good = await run({ outputs: [{ role: 'text', bytes: Buffer.from('答案'), mime: 'text/x-plan' }, { role: 'plan', bytes: Uint8Array.from([1, 2, 3]) }], usage: { unit: 'token', quantity: 2.5, cacheHit: false }, weightsSha256: digest('c'), detail: { finish: 'stop' } });
  assert.deepEqual(good.lock.outputs.map((output) => output.ref), [
    { uri: `cas://sha256/${hexOf(Buffer.from('答案'))}`, bytes: Buffer.byteLength('答案'), mime: 'text/x-plan' },
    { uri: `cas://sha256/${hexOf(Buffer.from([1, 2, 3]))}`, bytes: 3 },
  ]);
  assert.deepEqual([good.lock.weightsSha256, good.detail, good.poolUsage[0].quantity, good.poolUsage[0].unit], [digest('c'), { finish: 'stop' }, 2.5, 'token']);
  const plain = await createInferClient({ cas, adapters: [stub({ result: () => text('没有权重摘要的产出') })] }).run(makeJob({ params: { messages: [{ role: 'user', content: '另一个作业' }] } }));
  assert.equal(plain.cacheHit, false);
  assert.equal(Object.hasOwn(plain.lock, 'weightsSha256'), false);
  assert.equal(Object.hasOwn(plain, 'detail'), false);
});

test('infer 客户端端到端：OpenAI 兼容适配器跑通问答与语音，异步媒体适配器走内联快路；用量进账本 0.2', async (t) => {
  const { cas } = casFixture(t);
  const wav = makeWav({ seconds: 0.25 });
  const server = await listen((record, res) => {
    if (record.url === '/v1/chat/completions') return sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: '分镜计划' }, finish_reason: 'stop' }], usage: { total_tokens: 12 }, model: 'unit-test-model' });
    if (record.url === '/v1/audio/speech') return sendRaw(res, 200, wav, { 'content-type': 'audio/wav' });
    if (record.url === '/v1/infer/jobs') return sendJson(res, 200, { jobId: 'job-1', status: 'succeeded', outputs: [{ role: 'image', mime: 'image/png', bytes: 4, data: Buffer.from([1, 2, 3, 4]).toString('base64') }], usage: { unit: 'image', quantity: 1 } });
    return sendJson(res, 404, { error: 'not found' });
  });
  t.after(() => server.close());
  const client = createInferClient({ cas, adapters: [createOpenAiAdapter({ baseUrl: server.baseUrl }), createAsyncMediaAdapter({ baseUrl: server.baseUrl })] });
  const plan = await client.run(makeJob({ model: { id: 'unit-test-model', digest: digest('a') }, params: { messages: [{ role: 'user', content: '列三个镜头' }], max_tokens: 256 } }));
  assert.deepEqual([plan.cacheHit, plan.lock.executor, plan.lock.usage.unit, plan.lock.usage.quantity, plan.outputs[0].bytes.toString()], [false, { adapter: 'openai', accelClass: 'remote-openai', driverFingerprint: 'openai-compat' }, 'token', 12, '分镜计划']);
  const speech = await client.run(ttsJob({ budget: { maxWallMs: 8000 } }));
  assert.deepEqual([speech.lock.executor.adapter, speech.lock.usage.unit, speech.lock.usage.quantity, speech.outputs[0].bytes.equals(wav)], ['openai', 'audio-sec', 0.25, true]);
  const image = await client.run(makeJob({ task: 'image-gen', params: { prompt: '北冥' }, budget: { maxWallMs: 8000 } }));
  assert.deepEqual([image.lock.executor, image.lock.usage.unit, image.lock.outputs], [{ adapter: 'async-media', accelClass: 'remote-async', driverFingerprint: 'async-media/0.1' }, 'image', [{ role: 'image', ref: { uri: `cas://sha256/${hexOf(Buffer.from([1, 2, 3, 4]))}`, bytes: 4, mime: 'image/png' } }]]);
  assert.deepEqual(server.requests.map((record) => record.url), ['/v1/chat/completions', '/v1/audio/speech', '/v1/infer/jobs']);
  for (const result of [plan, speech, image]) assert.deepEqual(checkPoolUsage(result.poolUsage), result.poolUsage);
  // 三条用量都进得了账本：单位表是同一张
  assert.deepEqual([...POOL_USAGE_UNITS], [...INFER_USAGE_UNITS]);
  assert.deepEqual([plan, speech, image].map((result) => result.poolUsage[0].unit).every((unit) => POOL_USAGE_UNITS.includes(unit)), true);
  // 再跑一遍：零请求
  for (const [job, result] of [[makeJob({ params: { messages: [{ role: 'user', content: '列三个镜头' }], max_tokens: 256 } }), plan], [ttsJob({ budget: { maxWallMs: 8000 } }), speech], [makeJob({ task: 'image-gen', params: { prompt: '北冥' }, budget: { maxWallMs: 8000 } }), image]]) {
    const again = await client.run(job);
    assert.equal(again.cacheHit, true);
    assert.deepEqual(again.outputs, result.outputs);
  }
  assert.equal(server.requests.length, 3);
});

test('infer 客户端：换端点只改 baseUrl——同一份 CAS 里已缓存的作业不再发请求，新作业走新端点', async (t) => {
  const { cas } = casFixture(t);
  const answer = (content) => async (record, res) => sendJson(res, 200, { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { total_tokens: 5 } });
  const first = await listen(answer('旧端点'));
  const second = await listen(answer('新端点'));
  t.after(() => Promise.all([first.close(), second.close()]));
  const job = makeJob();
  const before = await createInferClient({ cas, adapters: [createOpenAiAdapter({ baseUrl: first.baseUrl })] }).run(job);
  assert.equal(before.outputs[0].bytes.toString(), '旧端点');
  const client = createInferClient({ cas, adapters: [createOpenAiAdapter({ baseUrl: second.baseUrl })] });
  const hit = await client.run(job);
  assert.deepEqual([hit.cacheHit, hit.outputs[0].bytes.toString(), second.requests.length, first.requests.length], [true, '旧端点', 0, 1]);
  const other = makeJob({ params: { messages: [{ role: 'user', content: '另一问' }] } });
  const miss = await client.run(other);
  assert.deepEqual([miss.cacheHit, miss.outputs[0].bytes.toString(), second.requests.length], [false, '新端点', 1]);
  // 端点不在：env.infer-backend-unreachable，不落锁
  const dead = await createInferClient({ cas, adapters: [createOpenAiAdapter({ baseUrl: await closedPort() })] }).run(makeJob({ params: { messages: [{ role: 'user', content: '没人应' }] } })).catch((error) => error);
  assert.equal(dead.code, 'env.infer-backend-unreachable');
  assert.equal(lockFiles(cas).length, 2, '失败的那次没有落锁');
});

test('infer 客户端：锁文件与产出在 CAS 里的落点跨平台一致，根目录带中文与空格也照常', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bm-infer-cjk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cas = openInferCas(join(dir, '推理 缓存', 'cas'));
  const job = ttsJob();
  const { lock } = await createInferClient({ cas, adapters: [stub({ id: 'tts', tasks: ['audio-tts'], result: () => ({ outputs: [{ role: 'speech', bytes: Buffer.from('声音') }], usage: { unit: 'audio-sec', quantity: 1, cacheHit: false } }) })] }).run(job);
  const files = readdirSync(cas.root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => relative(cas.root, join(entry.parentPath ?? entry.path, entry.name)).split('\\').join('/'));
  assert.deepEqual(files.sort(), [`locks/${lock.requestKey.slice(7, 9)}/${lock.requestKey.slice(7)}.json`, `sha256/${hexOf(Buffer.from('声音')).slice(0, 2)}/${hexOf(Buffer.from('声音'))}`]);
  assert.equal(readFileSync(join(cas.root, 'locks', lock.requestKey.slice(7, 9), `${lock.requestKey.slice(7)}.json`), 'utf8').endsWith('}\n'), true);
});

test('infer 客户端：cas:// 输入磁盘等长篡改 fail-closed 报 contract.infer-digest-mismatch', async (t) => {
  const { cas } = casFixture(t);
  const original = Buffer.from('abcdef01');
  const ref = cas.put(original);
  const hex = ref.uri.slice('cas://sha256/'.length);
  writeFileSync(join(cas.root, 'sha256', hex.slice(0, 2), hex), Buffer.from('abcdef02'));
  const adapter = stub({ result: ({ readInput }) => { readInput(ref); return text('ok'); } });
  const client = createInferClient({ cas, adapters: [adapter] });
  await assert.rejects(
    client.run(makeJob({ inputs: [{ role: 'reference', ref }] })),
    (error) => error.code === 'contract.infer-digest-mismatch' && /实际内容摘要与 URI 不一致/.test(error.message),
  );
});

test('infer 客户端：file:// 输入原地等长改写不命中旧缓存', async (t) => {
  const { cas, dir } = casFixture(t);
  const file = join(dir, 'in-place.bin');
  writeFileSync(file, Buffer.from('aaaa'));
  const ref = { uri: pathToFileURL(file).href, bytes: 4 };
  let calls = 0;
  const adapter = {
    id: 'file-echo',
    tasks: ['llm-plan'],
    accelClass: 'test-class',
    driverFingerprint: 'file-echo/0',
    async run(_job, { readInput }) {
      calls += 1;
      return text(readInput(ref).toString('utf8'));
    },
  };
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob({ inputs: [{ role: 'reference', ref }] });
  const first = await client.run(job);
  assert.deepEqual([first.cacheHit, first.outputs[0].bytes.toString(), calls], [false, 'aaaa', 1]);
  const hit = await client.run(job);
  assert.deepEqual([hit.cacheHit, hit.outputs[0].bytes.toString(), calls], [true, 'aaaa', 1]);
  // 原地等长改写：长度与 URI 都不变，但内容变了，不能静默命中旧缓存
  writeFileSync(file, Buffer.from('bbbb'));
  const updated = await client.run(job);
  assert.deepEqual([updated.cacheHit, updated.outputs[0].bytes.toString(), calls], [false, 'bbbb', 2]);
});

test('infer 客户端：外部传入 lock 的 modelId/modelDigest/seed 与作业不符报 contract.infer-digest-mismatch', async (t) => {
  const { cas } = casFixture(t);
  const client = createInferClient({ cas, adapters: [stub()] });
  const job = makeJob({ seed: 7 });
  const { lock } = await client.run(job);
  for (const patch of [{ modelId: 'other-model' }, { modelDigest: digest('f') }, { seed: 8 }]) {
    await assert.rejects(
      client.run(job, { lock: { ...lock, ...patch } }),
      (error) => error.code === 'contract.infer-digest-mismatch',
    );
  }
});

test('infer 客户端：并发首次 strictLock 双跑漂移不静默覆盖先落盘锁', async (t) => {
  const { cas } = casFixture(t);
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let count = 0;
  const adapter = {
    id: 'race',
    tasks: ['llm-plan'],
    accelClass: 'test-class',
    driverFingerprint: 'race/0',
    async run() {
      const turn = ++count;
      if (turn === 1) return text('winner');
      await secondGate;
      return text('drifted');
    },
  };
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob();
  const p1 = client.run(job, { strictLock: true });
  const p2 = client.run(job, { strictLock: true });
  const first = await p1;
  assert.equal(first.outputs[0].bytes.toString(), 'winner');
  releaseSecond();
  await assert.rejects(p2, (error) => error.code === 'contract.infer-digest-mismatch');
  // 磁盘上的锁仍是先落盘的 winner
  const stored = cas.getLock(first.requestKey);
  assert.equal(stored.outputs[0].ref.uri, first.outputs[0].ref.uri);
});

test('infer 客户端：并发首次 strictLock:false 漂移返回漂移明细且 lock 与 outputs 一致', async (t) => {
  const { cas } = casFixture(t);
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  let count = 0;
  const adapter = {
    id: 'race-loose',
    tasks: ['llm-plan'],
    accelClass: 'test-class',
    driverFingerprint: 'race-loose/0',
    async run() {
      const turn = ++count;
      if (turn === 1) return text('winner');
      await secondGate;
      return text('drifted');
    },
  };
  const client = createInferClient({ cas, adapters: [adapter] });
  const job = makeJob();
  const p1 = client.run(job, { strictLock: false });
  const p2 = client.run(job, { strictLock: false });
  const first = await p1;
  assert.equal(first.outputs[0].bytes.toString(), 'winner');
  releaseSecond();
  const second = await p2;
  assert.ok(Array.isArray(second.drift) && second.drift.length > 0);
  assert.equal(second.lock.outputs[0].ref.uri, second.outputs[0].ref.uri);
  assert.equal(cas.getLock(second.requestKey).outputs[0].ref.uri, second.outputs[0].ref.uri);
});
