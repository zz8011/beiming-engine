// startServer 的可选依赖注入与 PolicyHook 三钩子：缺省 100% 等价从前；注入时启动期核对形状；钩子拒绝就不建作业、不入队。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { computeFrameCacheKey } from '../jobs/cache.mjs';
import { createLocalFsCas, createLocalPullQueue, createPullLeaseClient, createPullLeaseServer } from '../jobs/index.mjs';
import { tools } from '../comp/index.mjs';
import { platesPack, writePack } from '../sources/core/chassis/scenepack.mjs';
import { SPP_MAX } from '../sources/core/source.mjs';
import { createBuiltinRegistry, createExecutorRegistry } from '../sources/index.mjs';
import { issueAccountToken, issueWorkspaceToken } from './auth.mjs';
import { ApiError, isRegistered } from './envelope.mjs';
import { buildShotCacheInputs } from './pipeline.mjs';
import { ensureLut, loadCardLibrary } from './runtime.mjs';
import { createStore } from './store.mjs';
import { startServer } from './server.mjs';
import { createWork, planOf, putDeliveryArtifacts } from './work.mjs';

const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'stopped']);
// 假的 core-render 是 #! 脚本，Windows 起不了
const NO_FAKE = process.platform === 'win32' && '假的 core-render 是 #! 脚本，Windows 上起不了';
const roots = [], opened = [];
after(async () => {
  for (const x of opened.reverse()) await x.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const tmpRoot = (prefix = 'beiming-api-di-') => { const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root); return root; };

async function serve(t, opts = {}) {
  const root = tmpRoot();
  const api = await startServer({ dataDir: root, port: 0, reviewer: null, ...opts });
  opened.push(api);
  const account = issueAccountToken(api.deps.dataDir, { name: 'di-account' });
  return { api, root, account };
}

async function call(api, method, path, token, body, expected) {
  const res = await fetch(api.url + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const env = JSON.parse(text);
  if (expected !== undefined) assert.equal(res.status, expected, `${method} ${path} ${text}`);
  return { status: res.status, env, text };
}

const createFilm = (api, account, extra = {}) => call(api, 'POST', '/v1/films', account, { template: 'title', output: { size: [160, 90], fps: '24/1', frames: 2 }, ...extra }, 200).then(r => r.env.data);
// 作业目录只数子目录：jobs/ 里还有队列自己的 instance.seq
const jobFiles = (root, film) => (existsSync(join(root, 'films', film, 'jobs')) ? readdirSync(join(root, 'films', film, 'jobs'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []);
const outcomeFile = (root, film, job) => join(root, 'films', film, 'deliver', job, 'outcome.json');
const jobRecord = (api, film, job) => JSON.parse(readFileSync(join(api.deps.dataDir, 'films', film, 'jobs', job, 'job.json'), 'utf8'));
const jobLedger = (api, film) => api.deps.store.readLedger(film).filter(r => r.step.startsWith('job.'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 等作业到终态（不要显卡也能跑：缺浏览器时作业很快 failed），交回 job-get 的 data */
async function settled(api, token, film, job) {
  for (let i = 0; i < 40; i++) {
    const { env } = await call(api, 'GET', `/v1/jobs/${job}?wait=5`, token);
    if (TERMINAL.has(env.data.status)) return env.data;
  }
  assert.fail(`作业 ${job} 一直没到终态`);
}

// 不让钩子异常的服务端日志刷进测试输出，顺便核对日志确实记了
function quietConsoleError(t) {
  const logs = [];
  const original = console.error;
  console.error = (...args) => { logs.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });
  return logs;
}

test('缺省启动：返回字段与从前一致，deps 只读且除了 store 全为空，建片查卡照常', async (t) => {
  const { api, root, account } = await serve(t);
  assert.deepEqual(Object.keys(api).sort(), ['close', 'deps', 'port', 'server', 'url', 'usageSummary']);
  assert.equal(Object.isFrozen(api.deps), true);
  assert.equal(api.deps.dataDir, resolve(root));
  assert.equal(typeof api.deps.store.commit, 'function');
  assert.deepEqual({ artifacts: api.deps.artifacts, queue: api.deps.queue, registry: api.deps.registry, infer: api.deps.infer, hooks: api.deps.hooks }, { artifacts: null, queue: null, registry: null, infer: null, hooks: null });
  const cards = await call(api, 'POST', '/v1/cards/search', account, { q: 'title' }, 200);
  assert.equal(cards.env.ok, true);
  const film = await createFilm(api, account);
  assert.equal(film.film, 'f_001');
  assert.equal(readdirSync(join(root, 'films')).length, 1);
});

test('注入的依赖原样挂在只读 deps 上：store、artifacts、queue、registry（别名 sourceRegistry）、infer、hooks', async (t) => {
  const injected = join(tmpRoot(), 'injected');
  const store = createStore(injected);
  const artifacts = { put: async () => {}, has: async () => false, getStream: async () => {}, materializeLocal: async () => {}, stat: async () => null };
  const queue = createLocalPullQueue();
  const registry = createExecutorRegistry();
  const infer = { run: async () => ({}) };
  const hooks = Object.freeze({ afterSettle: async () => {} });
  const { api } = await serve(t, { store, artifacts, queue, sourceRegistry: registry, infer, hooks });
  assert.equal(api.deps.store, store);
  assert.equal(api.deps.artifacts, artifacts);
  assert.equal(api.deps.queue, queue);
  assert.equal(api.deps.registry, registry);
  assert.equal(api.deps.infer, infer);
  assert.equal(api.deps.hooks.afterSettle, hooks.afterSettle);
  assert.equal(Object.isFrozen(api.deps.hooks), true);
  // 注入了 store：令牌与片子都跟着 store 的目录走
  assert.equal(api.deps.dataDir, resolve(injected));
  const account = issueAccountToken(injected, { name: 'who' });
  const film = await createFilm(api, account);
  assert.equal(existsSync(join(injected, 'films', film.film)), true);
});

test('启动期 fail-closed：hooks 有未知键或非函数、依赖缺方法、选项名不认识，都报 usage.bad-argument 且不建目录', async (t) => {
  const root = tmpRoot();
  const never = join(root, 'never');
  const cases = [
    [{ hooks: { beforeEnqueue() {}, afterSettle: 1 } }, /hooks 的值必须是函数：afterSettle/],
    [{ hooks: { beforeEnqueue() {}, onNotify: () => {} } }, /hooks 只接受 beforeEnqueue、resolvePoolTarget、afterSettle，不认识：onNotify/],
    [{ hooks: [] }, /hooks 必须是普通对象/],
    [{ hooks: 'nope' }, /hooks 必须是普通对象/],
    [{ hook: {} }, /startServer 不认识这些选项：hook/],
    [{ store: {} }, /store 必须是带 dataDir 的对象/],
    [{ store: createStore }, /store 必须是带 dataDir 的对象/],
    [{ store: { dataDir: '/tmp/x', commit() {} } }, /store 缺少方法：/],
    [{ artifacts: { put: async () => {} } }, /artifacts 缺少方法：/],
    [{ queue: { enqueue: async () => {} } }, /queue 缺少方法：/],
    [{ registry: { has: () => true } }, /registry 缺少方法：/],
    [{ registry: createExecutorRegistry(), sourceRegistry: createExecutorRegistry() }, /不能给两个不同的对象/],
    [{ infer: { predict: async () => {} } }, /infer 缺少方法：run/],
  ];
  for (const [opts, pattern] of cases) {
    await assert.rejects(startServer({ dataDir: never, port: 0, reviewer: null, ...opts }), (e) => e instanceof ApiError && e.code === 'usage.bad-argument' && pattern.test(e.message), JSON.stringify(Object.keys(opts)));
  }
  assert.equal(existsSync(never), false);
  // null 与省略等价（store 也一样：照旧用 dataDir 建默认的）
  const fine = await startServer({ dataDir: never, port: 0, reviewer: null, hooks: null, queue: null, artifacts: null, infer: null, registry: null, store: null });
  opened.push(fine);
  assert.equal(fine.deps.hooks, null);
  assert.equal(fine.deps.dataDir, resolve(never));
  assert.equal(typeof fine.deps.store.commit, 'function');
  // 两个别名一个给 null、一个给对象：不算冲突，按给了的那个来（只在一个别名里出现时不必再重复写一遍）
  const sourceRegistry = createExecutorRegistry();
  for (const aliases of [{ registry: null, sourceRegistry }, { registry: sourceRegistry, sourceRegistry: null }]) {
    const aliased = await startServer({ dataDir: join(root, 'aliased'), port: 0, reviewer: null, ...aliases });
    opened.push(aliased);
    assert.equal(aliased.deps.registry, sourceRegistry);
  }
  // 依赖只看形状不看原型：class 实例（比如带数据库的 JobStore）也能注入
  class ClassStore { constructor(dataDir) { Object.assign(this, createStore(dataDir)); } }
  const classStore = new ClassStore(join(root, 'class-store'));
  const withClass = await serve(t, { store: classStore });
  assert.equal(withClass.api.deps.store, classStore);
  assert.equal(withClass.api.deps.dataDir, join(root, 'class-store'));
  const film = await createFilm(withClass.api, withClass.account);
  assert.equal(film.rev, 1);
  assert.ok(existsSync(join(root, 'class-store', 'films', film.film)));
});

test('beforeEnqueue 拒绝：auth.policy-denied 出 403，不建作业不入队，后面的钩子不跑；reqCtx 只有协议元数据', async (t) => {
  const calls = [];
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: async (reqCtx, envelope) => { calls.push(['beforeEnqueue', reqCtx, envelope]); throw new ApiError('auth.policy-denied', '这部片不在允许范围内', { hint: '换一部片' }); },
      resolvePoolTarget: () => { calls.push(['resolvePoolTarget']); },
      afterSettle: () => { calls.push(['afterSettle']); },
    },
  });
  const film = await createFilm(api, account);
  for (const [kind, body] of [['render', { tier: 'draft' }], ['verify', {}], ['deliver', {}], ['review', {}]]) {
    const { status, env } = await call(api, 'POST', `/v1/films/${film.film}/${kind}`, film.token, body);
    assert.equal(status, 403, kind);
    assert.equal(env.format, 'envelope/0.1');
    assert.equal(env.ok, false);
    assert.equal(env.error.code, 'auth.policy-denied');
    assert.equal(env.error.message, '这部片不在允许范围内');
    assert.equal(env.error.hint, '换一部片');
    const [name, reqCtx, envelope] = calls.at(-1);
    assert.equal(name, 'beforeEnqueue');
    assert.deepEqual(Object.keys(reqCtx).sort(), ['account', 'filmId', 'requestId', 'route']);
    assert.equal(Object.isFrozen(reqCtx), true);
    // 工作区令牌只认片子不认账户：account 是 null
    assert.deepEqual([reqCtx.route, reqCtx.filmId, reqCtx.account], [kind, film.film, null]);
    assert.match(reqCtx.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.deepEqual([envelope.route, envelope.filmId, envelope.kind, envelope.rev], [kind, film.film, kind, 1]);
    assert.equal(typeof envelope.payload, 'object');
  }
  assert.deepEqual(calls.map((c) => c[0]), ['beforeEnqueue', 'beforeEnqueue', 'beforeEnqueue', 'beforeEnqueue']);
  assert.deepEqual(jobFiles(root, film.film), []);
  assert.deepEqual(jobLedger(api, film.film), []);
});

test('beforeEnqueue 抛非 ApiError（同步或异步）：包成 HTTP 500，不泄漏原文，不建作业', async (t) => {
  const logs = quietConsoleError(t);
  const secret = `/srv/private/${randomUUID()}`;
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: (reqCtx) => { if (reqCtx.route === 'render') throw new TypeError(`boom at ${secret}`); return Promise.reject(new Error(`async ${secret}`)); },
      afterSettle: () => assert.fail('被拒的作业不该有收尾'),
    },
  });
  const film = await createFilm(api, account);
  for (const kind of ['render', 'verify']) {
    const { status, text, env } = await call(api, 'POST', `/v1/films/${film.film}/${kind}`, film.token, { tier: 'draft' });
    assert.equal(status, 500, kind);
    assert.equal(env.ok, false);
    assert.equal(env.error.message, '服务端处理失败');
    assert.equal(text.includes(secret), false);
  }
  assert.deepEqual(jobFiles(root, film.film), []);
  assert.equal(logs.filter((l) => l.includes('[policy-hook] beforeEnqueue')).length, 2);
});

test('beforeEnqueue 的补丁浅合并进作业信封并随作业记录落盘；返回非对象或改路由身份字段（route / filmId / kind / tier / rev，payload 里的 film / poolTarget / tier / rev）报 contract.bad-value 不入队，原地改动不生效', async (t) => {
  let mode = 'patch';
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: (reqCtx, envelope) => {
        if (mode === 'patch') return { payload: { ...envelope.payload, note: 'from-hook', nested: { keep: true } } };
        if (mode === 'string') return 'nope';
        if (mode === 'array') return [{ payload: {} }];
        if (mode === 'function') return () => {};
        if (mode === 'kind') return { kind: 'deliver' };
        if (mode === 'tier') return { tier: 'final' };
        if (mode === 'rev') return { rev: 2 };
        if (mode === 'route') return { route: 'deliver' };
        if (mode === 'filmId') return { filmId: 'f_999' };
        if (mode === 'payload') return { payload: null };
        // 替换整个 payload 也不行：tier、rev 在 payload 里也得原样保留（render 的 plan 是按 tier 算的）；片子号与池目标不归补丁管
        if (mode === 'payload-tier') return { payload: { ...envelope.payload, tier: 'final' } };
        if (mode === 'payload-rev') return { payload: { ...envelope.payload, rev: 2 } };
        if (mode === 'payload-film') return { payload: { ...envelope.payload, film: 'f_999' } };
        if (mode === 'payload-film-undefined') return { payload: { ...envelope.payload, film: undefined } };
        if (mode === 'payload-pool-target') return { payload: { ...envelope.payload, poolTarget: { pool: 'sneaky' } } };
        // 原地改信封再不返回补丁：钩子拿的是深拷贝，改动不生效
        if (mode === 'mutate') { envelope.payload.tier = 'final'; envelope.payload.note = 'sneaky'; envelope.tier = 'final'; return undefined; }
        return mode === 'null' ? null : undefined;
      },
    },
  });
  const film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;
  const first = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  const record = jobRecord(api, film.film, first.env.data.job);
  assert.equal(record.payload.note, 'from-hook');
  assert.deepEqual(record.payload.nested, { keep: true });
  assert.equal(record.payload.film, film.film);
  assert.equal(record.payload.rev, 1);
  await settled(api, film.token, film.film, first.env.data.job);
  for (mode of ['string', 'array', 'function', 'kind', 'payload', 'tier', 'rev', 'route', 'filmId', 'payload-tier', 'payload-rev', 'payload-film', 'payload-film-undefined', 'payload-pool-target']) {
    const { status, env } = await call(api, 'POST', path, film.token, { tier: 'draft' });
    assert.equal(status, 422, mode);
    assert.equal(env.error.code, 'contract.bad-value');
  }
  assert.equal(jobFiles(root, film.film).length, 1);
  for (mode of ['null', 'undefined', 'mutate']) {
    const { env } = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
    assert.deepEqual([jobRecord(api, film.film, env.data.job).payload.tier, jobRecord(api, film.film, env.data.job).payload.note], ['draft', undefined], mode);
    await settled(api, film.token, film.film, env.data.job);
  }
});

test('resolvePoolTarget：在 beforeEnqueue 之后、入队之前跑；规范化后随作业落盘并交给 afterSettle；非法返回值 422 不入队', async (t) => {
  const order = [], outcomes = [];
  const seen = {};
  const target = { pool: 'gpu', lane: 'draft', localityGroup: 'rack-1', tags: ['night', 'wide'] };
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: () => { order.push('before'); },
      resolvePoolTarget: (reqCtx, envelope) => {
        order.push('resolve');
        if (typeof mode === 'function') return mode(reqCtx, envelope);
        return mode;
      },
      afterSettle: (reqCtx, outcome, ledgerRow) => {
        outcomes.push({ reqCtx, outcome, ledgerRow });
        seen.settleCtx = reqCtx;
        // 通知发出的那一刻作业记录已经是终态：同步读 job.json（走 HTTP 回查要等下一轮事件循环，那时早就落定了，看不出区别）
        seen.jobStatus = jobRecord(api, film.film, outcome.job).status;
      },
    },
  });
  let mode = target;
  const film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;
  const { env } = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  const job = env.data.job;
  assert.deepEqual(order, ['before', 'resolve']);
  const record = jobRecord(api, film.film, job);
  assert.deepEqual(record.payload.poolTarget, target);
  const data = await settled(api, film.token, film.film, job);
  assert.equal(outcomes.length, 1);
  assert.ok(TERMINAL.has(seen.jobStatus), `通知发出时作业记录应已是终态，实际 ${seen.jobStatus}`);
  assert.equal(seen.jobStatus, data.status);
  // 契约签名是 afterSettle(reqCtx, jobOutcome, ledgerRow)：账本行是第三个参数，不在 jobOutcome 里
  const { reqCtx, outcome, ledgerRow } = outcomes[0];
  assert.deepEqual([reqCtx.route, reqCtx.filmId, reqCtx.account], ['render', film.film, null]);
  assert.deepEqual([outcome.job, outcome.kind, outcome.status, outcome.poolTarget, outcome.queueJobId], [job, 'render', data.status, target, null]);
  assert.ok(TERMINAL.has(outcome.status));
  assert.equal(Object.hasOwn(outcome, 'ledgerRow'), false);
  assert.equal(ledgerRow.step, 'job.render');
  assert.equal(ledgerRow.job, job);
  const row = jobLedger(api, film.film).find((r) => r.job === job);
  assert.ok(row, '账本里有这个作业的终态行');
  assert.equal(row.status, outcome.status);
  assert.equal(Object.hasOwn(ledgerRow, 'seq'), false);
  assert.equal(existsSync(outcomeFile(root, film.film, job)), true);
  assert.deepEqual(JSON.parse(readFileSync(outcomeFile(root, film.film, job), 'utf8')), outcome.outcome);
  // 轮询、删除已终态的作业都不会再通知一次
  for (let i = 0; i < 3; i++) await call(api, 'GET', `/v1/jobs/${job}?wait=1`, film.token);
  await call(api, 'DELETE', `/v1/jobs/${job}`, film.token, 200);
  await sleep(100);
  assert.equal(outcomes.length, 1);

  const bad = ['gpu', { pool: 1 }, { pool: '' }, { lane: 5 }, { localityGroup: null }, { tags: 'x' }, { tags: [1] }, { tags: [[1]] }, { tags: new Date(0) }, { extra: 'x' }, []];
  const before = jobFiles(root, film.film).length;
  for (mode of bad) {
    const res = await call(api, 'POST', path, film.token, { tier: 'draft' });
    assert.equal(res.status, 422, JSON.stringify(String(mode)));
    assert.equal(res.env.error.code, 'contract.bad-value');
  }
  mode = () => () => ({ pool: 'gpu' });
  assert.equal((await call(api, 'POST', path, film.token, { tier: 'draft' })).status, 422);
  mode = (reqCtx) => { throw new ApiError('auth.policy-denied', '池目标不让定'); };
  const denied = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([denied.status, denied.env.error.code], [403, 'auth.policy-denied']);
  mode = () => { throw new Error('pool resolver down'); };
  const crashed = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.equal(crashed.status, 500);
  assert.equal(crashed.text.includes('pool resolver down'), false);
  assert.equal(jobFiles(root, film.film).length, before);

  // 不返回、返回 null、返回空对象都等于没有目标；tags 也可以是普通对象
  for (mode of [undefined, null, {}]) {
    const res = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
    assert.equal(Object.hasOwn(jobRecord(api, film.film, res.env.data.job).payload, 'poolTarget'), false);
    await settled(api, film.token, film.film, res.env.data.job);
    assert.equal(outcomes.at(-1).outcome.poolTarget, null);
  }
  mode = { tags: { region: 'north', tier: 'gold' } };
  const tagged = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  assert.deepEqual(jobRecord(api, film.film, tagged.env.data.job).payload.poolTarget, { tags: { region: 'north', tier: 'gold' } });
});

test('afterSettle 异常隔离：钩子同步抛、异步拒都不动已落盘的结论与账本，没有 unhandledRejection', async (t) => {
  const logs = quietConsoleError(t);
  let unhandled = 0;
  const onRejection = () => { unhandled += 1; };
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  const outcomes = [];
  const { api, root, account } = await serve(t, {
    hooks: {
      afterSettle: (reqCtx, outcome, ledgerRow) => {
        outcomes.push({ ...outcome, ledgerRow });
        if (outcomes.length === 1) throw new Error('sync boom');
        return Promise.reject(new Error('async boom'));
      },
    },
  });
  const film = await createFilm(api, account);
  for (let i = 0; i < 2; i++) {
    const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
    await settled(api, film.token, film.film, env.data.job);
  }
  await sleep(150);
  assert.equal(outcomes.length, 2);
  for (const { job, status, ledgerRow } of outcomes) {
    assert.ok(TERMINAL.has(status));
    assert.equal(existsSync(outcomeFile(root, film.film, job)), true);
    assert.ok(jobLedger(api, film.film).some((r) => r.job === job && r.status === status));
    assert.equal(ledgerRow.job, job);
  }
  assert.equal(unhandled, 0);
  // 两次异常都只进服务端日志（由 work 发收尾通知的地方隔离）
  assert.equal(logs.filter((l) => l.includes('[onSettle] 作业')).length, 2);
});

test('注入 QueueDriver：准入镜像进拉取租约队列（池目标进 envelope），afterSettle 带队列作业号；钩子拒绝或队列拒收时本地也不建作业', async (t) => {
  const leaseQueue = createLocalPullQueue();
  const leaseServer = await createPullLeaseServer({ queue: leaseQueue, authToken: 'lease-secret' });
  opened.push(leaseServer);
  const client = createPullLeaseClient({ baseUrl: leaseServer.url, authToken: 'lease-secret' });
  // 包一层记下服务端交给 QueueDriver 的入队信封（快照不回显幂等键）
  const enqueued = [];
  const queue = { ...client, enqueue: (envelope) => { enqueued.push(envelope); return client.enqueue(envelope); } };
  const settles = [];
  const { api, account } = await serve(t, {
    queue,
    hooks: {
      // 只有渲染作业定池目标；核验作业不定，看缺省值
      resolvePoolTarget: (reqCtx) => (reqCtx.route === 'render' ? { pool: 'gpu-pool', lane: 'draft', localityGroup: 'rack-1', tags: ['night'] } : undefined),
      afterSettle: (reqCtx, outcome) => { settles.push({ reqCtx, outcome }); },
    },
  });
  const film = await createFilm(api, account);
  const render = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft', budget: { maxTriangles: 1, spp: 1, maxWallMs: 123456 } }, 200);
  const job = render.env.data.job;
  await settled(api, film.token, film.film, job);
  const settle = settles.find((s) => s.outcome.job === job);
  assert.ok(settle);
  assert.equal(typeof settle.outcome.queueJobId, 'string');
  assert.deepEqual((await leaseQueue.listJobs()).map((j) => [j.jobId, j.state]), [[settle.outcome.queueJobId, 'queued']]);
  // 工作节点按池、道、亲和组领到这一条：信封是 pull-lease/0.1 的形状，payload 指回本地的片子
  const lease = await leaseQueue.claim({ workerId: 'w1', pools: ['gpu-pool'], lanes: ['draft'], caps: [], localityGroup: 'rack-1', leaseMs: 30_000 });
  assert.ok(lease, '领不到镜像的作业');
  assert.equal(lease.jobId, settle.outcome.queueJobId);
  assert.equal(lease.envelope.pool, 'gpu-pool');
  assert.equal(lease.envelope.lane, 'draft');
  assert.equal(lease.envelope.localityGroup, 'rack-1');
  assert.equal(lease.envelope.maxWallMs, 123456);
  assert.deepEqual(lease.envelope.capsRequired, []);
  assert.deepEqual(lease.envelope.payload, { film: film.film, kind: 'render', tier: 'draft', rev: 1, tags: ['night'] });
  assert.match(settle.reqCtx.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(enqueued[0].idempotencyKey, `${film.film}:render:${settle.reqCtx.requestId}`);
  assert.equal(enqueued.length, 1);
  // 没给池目标：pool 取 local、道取作业种类、亲和组取 default，没声明预算的作业按不限时
  const verify = await call(api, 'POST', `/v1/films/${film.film}/verify`, film.token, {}, 200);
  const verifyRow = (await leaseQueue.listJobs()).find((j) => j.state === 'queued');
  assert.ok(verifyRow);
  const { payload: queuePayload, ...routing } = verifyRow.envelope;
  assert.deepEqual([routing.pool, routing.lane, routing.localityGroup, routing.maxWallMs], ['local', 'verify', 'default', 2 ** 31 - 1]);
  assert.equal(queuePayload.film, film.film);
  assert.equal(enqueued[1].idempotencyKey.startsWith(`${film.film}:verify:`), true);
  await settled(api, film.token, film.film, verify.env.data.job);

  // 钩子拒绝：队列里不多出条目
  const { api: deniedApi, account: deniedAccount, root: deniedRoot } = await serve(t, {
    queue: client,
    hooks: { beforeEnqueue: () => { throw new ApiError('auth.policy-denied', '不收'); } },
  });
  const deniedFilm = await createFilm(deniedApi, deniedAccount);
  const queuedBefore = (await leaseQueue.listJobs()).length;
  await call(deniedApi, 'POST', `/v1/films/${deniedFilm.film}/render`, deniedFilm.token, { tier: 'draft' }, 403);
  assert.equal((await leaseQueue.listJobs()).length, queuedBefore);
  assert.equal(jobFiles(deniedRoot, deniedFilm.film).length, 0);

  // 队列拒收：按它给的错误码出响应，本地不建作业
  const broken = { enqueue: async () => { throw Object.assign(new Error('队列写不进去'), { code: 'busy.rev-conflict' }); }, claim: async () => null, heartbeat: async () => {}, complete: async () => {}, fail: async () => {}, getJob: async () => null };
  const { api: brokenApi, account: brokenAccount, root: brokenRoot } = await serve(t, { queue: broken });
  const brokenFilm = await createFilm(brokenApi, brokenAccount);
  const rejected = await call(brokenApi, 'POST', `/v1/films/${brokenFilm.film}/render`, brokenFilm.token, { tier: 'draft' });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.env.error.code, 'busy.rev-conflict');
  assert.deepEqual(jobFiles(brokenRoot, brokenFilm.film), []);

  // 委托作业的镜像放在建片落盘之前：队列拒收时 409，且不留下没有作业的片子
  const delegate = { delegate: { endpoint: 'http://127.0.0.1:1/v1', apiKey: 'k', directorModel: 'd', workerModel: 'w' } };
  const { api: orphanApi, account: orphanAccount, root: orphanRoot } = await serve(t, { ...delegate, queue: broken });
  const orphan = await call(orphanApi, 'POST', '/v1/films', orphanAccount, { mode: 'delegate', brief: '做一部关于海的片子' });
  assert.equal(orphan.status, 409, orphan.text);
  assert.deepEqual(readdirSync(join(orphanRoot, 'films')), []);
  // 镜像成功：委托作业的 afterSettle 带真实片子号（准入时还没有）与队列作业号；委托预算的 wallSeconds 折成镜像的 maxWallMs
  const delegateSettles = [];
  const { api: okApi, account: okAccount } = await serve(t, { ...delegate, queue: client, hooks: { afterSettle: (reqCtx, outcome) => { delegateSettles.push({ reqCtx, outcome }); } } });
  const created = await call(okApi, 'POST', '/v1/films', okAccount, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } }, 200);
  await settled(okApi, created.env.data.token, created.env.data.film, created.env.data.job);
  const delegateSettle = delegateSettles.find((s) => s.outcome.job === created.env.data.job);
  assert.ok(delegateSettle, '委托作业到终态后应通知 afterSettle');
  assert.deepEqual([delegateSettle.reqCtx.route, delegateSettle.reqCtx.filmId, delegateSettle.reqCtx.account, delegateSettle.outcome.kind], ['films-create', created.env.data.film, 'di-account', 'delegate']);
  const mirrored = (await leaseQueue.listJobs()).find((j) => j.jobId === delegateSettle.outcome.queueJobId);
  assert.deepEqual([mirrored.envelope.pool, mirrored.envelope.lane, mirrored.envelope.localityGroup, mirrored.envelope.maxWallMs], ['local', 'delegate', 'default', 300_000]);
  assert.deepEqual(mirrored.envelope.payload, { film: created.env.data.film, kind: 'delegate', tier: null, rev: 1 });
});

test('注入 ExecutorRegistry：帧源池按它取执行器，空注册表让渲染作业以 contract.unknown-source 失败', async (t) => {
  const outcomes = [];
  const { api, account } = await serve(t, { registry: createExecutorRegistry(), hooks: { afterSettle: (reqCtx, outcome) => { outcomes.push(outcome); } } });
  const film = await createFilm(api, account);
  const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
  await settled(api, film.token, film.film, env.data.job);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(outcomes[0].outcome.code, 'contract.unknown-source');
});

test('films-create 委托模式：beforeEnqueue 在建片之前跑，拒绝时 403 且不留下片子', async (t) => {
  const seen = [];
  const { api, root, account } = await serve(t, {
    delegate: { endpoint: 'http://127.0.0.1:1/v1', apiKey: 'k', directorModel: 'd', workerModel: 'w' },
    hooks: { beforeEnqueue: (reqCtx, envelope) => { seen.push({ reqCtx, envelope }); throw new ApiError('auth.policy-denied', '委托不做'); } },
  });
  const { status, env } = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子' });
  assert.equal(status, 403);
  assert.equal(env.error.code, 'auth.policy-denied');
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].reqCtx.route, seen[0].reqCtx.filmId, seen[0].reqCtx.account], ['films-create', null, 'di-account']);
  assert.deepEqual([seen[0].envelope.kind, seen[0].envelope.payload.brief], ['delegate', '做一部关于海的片子']);
  assert.deepEqual(readdirSync(join(root, 'films')), []);
});

test('委托作业：beforeEnqueue 补丁里的 brief 与预算交给编排器（改写后的 brief 进模型请求，wallSeconds 折成镜像的 maxWallMs）', async (t) => {
  // 假的模型端点：记下请求体就回 500，编排器不重试、作业很快 failed
  const asks = [];
  const model = createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => { asks.push(text); res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  const queue = createLocalPullQueue();
  const { api, account } = await serve(t, {
    delegate: { endpoint: `http://127.0.0.1:${model.address().port}/v1`, apiKey: 'k', directorModel: 'd', workerModel: 'w' },
    queue,
    hooks: { beforeEnqueue: (reqCtx, envelope) => ({ payload: { ...envelope.payload, brief: `${envelope.payload.brief}（策略附注）`, budget: { ...envelope.payload.budget, wallSeconds: 7 } } }) },
  });
  const { env } = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } }, 200);
  const done = await settled(api, env.data.token, env.data.film, env.data.job);
  assert.equal(done.status, 'failed');
  assert.equal(asks.length, 1);
  // 导演收到的需求一行是补丁改写后的，不是请求体里的原话
  assert.equal(JSON.parse(asks[0]).messages.at(-1).content.split('\n')[1], '需求：做一部关于海的片子（策略附注）', asks[0].slice(0, 300));
  const [mirrored] = await queue.listJobs();
  assert.deepEqual([mirrored.envelope.lane, mirrored.envelope.maxWallMs], ['delegate', 7000]);
});

/** 交付要 ffmpeg 与无头浏览器（title 模版只走 three，不要 Blender）：缺一样就跳过，口径同 api.test */
function mediaSkip() {
  const { ffmpeg, ffprobe } = tools();
  for (const [name, bin] of [['ffmpeg', ffmpeg], ['ffprobe', ffprobe]]) {
    if (!bin || spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 20000 }).status !== 0) return `缺少可执行的 ${name}`;
  }
  const probe = "import {chromium} from 'playwright-core'; const b=await chromium.launch({headless:true,executablePath:process.env.BEIMING_CHROME || undefined,args:['--mute-audio']}); await b.close()";
  if (spawnSync(process.execPath, ['--input-type=module', '-e', probe], { stdio: 'ignore', timeout: 30000 }).status !== 0) return '无头浏览器不可执行';
  return false;
}

test('注入 ArtifactStore：交付六件套再存一份进产物库，data.artifactStore 记逐件 uri 且摘要与库里的字节对得上；存不进去的如实列出', { skip: mediaSkip(), timeout: 300000 }, async (t) => {
  const root = tmpRoot('beiming-api-di-cas-');
  const cas = createLocalFsCas(join(root, 'cas'));
  // 第二个进库的视频存不进去（同步抛，报已登记的 contract.over-budget），其余五件照存
  let videos = 0;
  const artifacts = {
    put: (source, meta) => {
      if (meta?.mime === 'video/mp4' && ++videos === 2) throw Object.assign(new Error('产物库满了'), { code: 'contract.over-budget' });
      return cas.put(source, meta);
    },
    has: (uri) => cas.has(uri),
    getStream: (uri) => cas.getStream(uri),
    materializeLocal: (...args) => cas.materializeLocal(...args),
    stat: (uri) => cas.stat(uri),
  };
  const { api, account } = await serve(t, { artifacts });
  assert.equal(api.deps.artifacts, artifacts);
  const film = await createFilm(api, account);
  // 清掉音频事件：两帧的片子过不了响度门，清了才出得了六件套（硬门过不过不影响产物库这一步）
  await call(api, 'PUT', `/v1/films/${film.film}/film`, film.token, { format: 'patch/0.1', rev: film.rev, ops: [{ op: 'set', path: 'events', value: [] }] }, 200);
  let { status, env, text } = await call(api, 'POST', `/v1/films/${film.film}/deliver`, film.token, { wait: 30 });
  while (['queued', 'running'].includes(env.data?.status)) ({ env } = await call(api, 'GET', `/v1/jobs/${env.data.job}?wait=30`, film.token));
  const full = env.outputs?.find((o) => o.kind === 'response');
  if (full) env = await (await fetch(api.url + full.url, { headers: { authorization: `Bearer ${film.token}` } })).json();
  // 硬门没过也是 422 带六件套：这里只看产物库这一步
  assert.ok([200, 422].includes(status), text);
  assert.deepEqual(env.outputs.map((o) => basename(o.url)).sort(), ['contact.png', 'film.lock', 'master.mp4', 'report.json', 'run.json', 'web.mp4']);
  const { stored, uris, failed } = env.data.artifactStore;
  assert.deepEqual([stored, failed.length], [5, 1]);
  const { name: failedName, code } = failed[0];
  assert.ok(['master.mp4', 'web.mp4'].includes(failedName), failedName);
  assert.equal(code, 'contract.over-budget');
  assert.equal(isRegistered(code), true);
  assert.deepEqual(Object.keys(uris).sort(), env.outputs.map((o) => basename(o.url)).sort());
  for (const item of env.outputs) {
    const name = basename(item.url);
    if (name === failedName) {
      assert.equal(uris[name], null);
      continue;
    }
    // uri 按内容寻址，正好等于交付六件套自己记的 sha256；库里的字节再读出来核一遍
    assert.equal(uris[name], `cas://sha256/${item.sha256}`, name);
    assert.equal(await cas.has(uris[name]), true);
    const hash = createHash('sha256');
    for await (const chunk of await cas.getStream(uris[name])) hash.update(chunk);
    assert.equal(hash.digest('hex'), item.sha256, name);
  }
  assert.ok(jobRecord(api, film.film, env.data.job).steps.some((s) => s.name === 'artifacts'));
});

test('准入期间片子被改：钩子批的是旧修订的信封，作业按 busy.rev-conflict（409）拒绝且不建作业', async (t) => {
  let film, bump = false;
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: async () => {
        if (!bump) return;
        bump = false;
        await call(api, 'PUT', `/v1/films/${film.film}/film`, film.token, { format: 'patch/0.1', rev: film.rev, ops: [{ op: 'set', path: 'title', value: '准入期间改的' }] }, 200);
      },
    },
  });
  film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;
  const still = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  assert.equal(jobRecord(api, film.film, still.env.data.job).payload.rev, 1);
  await settled(api, film.token, film.film, still.env.data.job);
  bump = true;
  const { status, env } = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.equal(status, 409, env.error?.message);
  assert.equal(env.error.code, 'busy.rev-conflict');
  assert.equal(jobFiles(root, film.film).length, 1);
});

/* ---------------- 本地预准入、收尾对账、准入期间的修订核对 ---------------- */

/** 在数据目录里种一部带核心镜头的片子（s01 核心帧源、s02 three，修订 0，签了锁）再起服务，交回账户令牌与这部片的工作区令牌。
 *  查找表用解析式的兜底表、不去烘焙：这台机器有没有 Blender 都一样 */
async function serveCore(t, opts = {}) {
  const root = tmpRoot('beiming-api-di-core-');
  const store = createStore(root);
  const film = {
    format: 'film/3.0', id: 'f_001', output: { size: [64, 36], fps: '24/1', frames: 2 },
    shots: [
      { id: 's01', in: 0, out: 1, colorRef: 'display', source: 'core', host: 'offscreen', mode: 'build-script', entry: 'shots/pack' },
      { id: 's02', in: 1, out: 2, colorRef: 'display', source: 'three', host: 'page', mode: 'cards-data' },
    ],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } }, predicates: { base: ['floor@1'] }, delivery: { master: 'h264-crf14-bt709' },
  };
  writePack(store.workspace('f_001').resolve('shots/pack'), platesPack());
  const prev = process.env.BEIMING_BLENDER;
  process.env.BEIMING_BLENDER = join(root, 'no-such-blender');
  t.after(() => { if (prev === undefined) delete process.env.BEIMING_BLENDER; else process.env.BEIMING_BLENDER = prev; });
  store.writeMeta('f_001', { id: 'f_001' });
  await store.commit('f_001', film, 0, { library: loadCardLibrary(), lut: await ensureLut(root) });
  const api = await startServer({ dataDir: root, port: 0, reviewer: null, store, ...opts });
  opened.push(api);
  return { api, root, film: 'f_001', account: issueAccountToken(root, { name: 'di-account' }), token: issueWorkspaceToken(root, 'f_001', { account: 'di-account' }) };
}

/** 包一层记下交给 QueueDriver 的每一条入队信封，再交给真的本地队列：镜像了什么、镜像了几次都看得到 */
function spiedQueue() {
  const local = createLocalPullQueue();
  const enqueued = [];
  const driver = {};
  for (const name of ['claim', 'heartbeat', 'complete', 'fail', 'getJob']) driver[name] = (...args) => local[name](...args);
  driver.enqueue = (entry) => { enqueued.push(entry); return local.enqueue(entry); };
  return { local, enqueued, driver };
}

/** 作业行一写就写不了盘的 store（其余照常）：模拟结论在、账本不在 */
function ledgerFailingStore(dir) {
  const real = createStore(dir);
  return {
    ...real,
    ledger: (id, row) => {
      if (String(row?.step).startsWith('job.')) throw Object.assign(new Error('disk full'), { code: 'EIO' });
      return real.ledger(id, row);
    },
  };
}

/** 只发租约不抢卡的调度器：作业停在 acquire 里等放行（或者等取消），测试想什么时候让执行器开跑都行 */
function gatedScheduler() {
  let open = () => {};
  const gate = new Promise((resolve) => { open = resolve; });
  const scheduler = {
    request: ({ kind }) => ({ kind, vramMB: 1 }),
    acquire: (request, { signal }) => new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      gate.then(() => { signal.removeEventListener('abort', onAbort); resolve({ ...request, signal: new AbortController().signal, release() {} }); });
    }),
  };
  return { scheduler, release: () => open() };
}

/** 不经 HTTP、直接看作业记录等到终态（结论文件读不了的时候 GET 作业会 500，用这个等），交回终态 */
async function settledOnDisk(api, film, job) {
  for (let i = 0; i < 3000; i++) {
    const { status } = jobRecord(api, film, job);
    if (TERMINAL.has(status)) return status;
    await sleep(20);
  }
  return assert.fail(`作业 ${job} 60 秒内没到终态`);
}

/** 起一个只会回 500 的假模型端点：编排器不重试、委托作业很快 failed */
async function failingModel(t) {
  const asks = [];
  const model = createServer((req, res) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => { asks.push(text); res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  return { asks, endpoint: `http://127.0.0.1:${model.address().port}/v1` };
}

/** 假的 core-render：只答准入的 pack-info（每帧一行 0 个三角形，声明了预算就过），每次调用把子命令记进 log；serve 不应答直接退出，作业很快 failed。
 *  这条测试里 BEIMING_CORE_RENDER 指向它，测完复原。交回 packInfo()：到现在为止起了几次 pack-info */
function countingRenderer(t) {
  const root = tmpRoot('beiming-api-di-renderer-');
  const log = join(root, 'calls.log');
  const bin = join(root, 'core-render');
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const [cmd] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, cmd + '\\n');
if (cmd === 'pack-info') {
  const i = process.argv.indexOf('--frames');
  process.stdout.write(process.argv[i + 1].split(',').map(() => '{"triangles":0}').join('\\n') + '\\n');
} else process.exit(9);
`, { mode: 0o755 });
  const prev = process.env.BEIMING_CORE_RENDER;
  process.env.BEIMING_CORE_RENDER = bin;
  t.after(() => { if (prev === undefined) delete process.env.BEIMING_CORE_RENDER; else process.env.BEIMING_CORE_RENDER = prev; });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { packInfo: () => calls().filter((cmd) => cmd === 'pack-info').length };
}

/** 假模型端点：收到请求先通知测试（entered），等测试放行（release）再回 500。想在编排还在跑的时候动磁盘就用这个 */
async function gatedModel(t) {
  let enter, open;
  const entered = new Promise((resolve) => { enter = resolve; });
  const gate = new Promise((resolve) => { open = resolve; });
  const model = createServer((req, res) => {
    req.resume();
    req.on('end', async () => { enter(); await gate; res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(() => { model.closeAllConnections(); model.close(); });
  return { entered, release: () => open(), endpoint: `http://127.0.0.1:${model.address().port}/v1` };
}

test('本地预准入在镜像之前：含核心镜头的终渲档核验、核心渲染缺预算或墙钟超档、委托预算 wallSeconds 为小数，都在入队前拒收，queue.enqueue 一次都不调、不建本地作业', async (t) => {
  const { enqueued, driver } = spiedQueue();
  let delegatePatch = null;
  const { api, root, account, token } = await serveCore(t, {
    queue: driver,
    delegate: { endpoint: 'http://127.0.0.1:1/v1', apiKey: 'k', directorModel: 'd', workerModel: 'w' },
    hooks: {
      beforeEnqueue: (reqCtx, envelope) => {
        if (envelope.kind !== 'delegate') return;
        // 路由合同只收整数秒：小数只能从钩子补丁进来，预准入照样拦
        delegatePatch = { payload: { ...envelope.payload, budget: { ...envelope.payload.budget, wallSeconds: 0.5 } } };
        return delegatePatch;
      },
    },
  });
  const cases = [
    ['verify', { tier: 'final' }, 422, 'contract.unsupported-mode'],
    ['render', { tier: 'draft' }, 400, 'usage.budget-required'],
    ['render', { tier: 'draft', budget: { maxTriangles: 1000, spp: 1, maxWallMs: 600001 } }, 422, 'contract.over-budget'],
  ];
  for (const [kind, body, status, code] of cases) {
    const res = await call(api, 'POST', `/v1/films/f_001/${kind}`, token, body);
    assert.deepEqual([res.status, res.env.error?.code], [status, code], `${kind} ${JSON.stringify(body)}：${res.text}`);
  }
  const delegated = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } });
  assert.deepEqual([delegated.status, delegated.env.error?.code], [400, 'usage.bad-argument'], delegated.text);
  assert.ok(delegatePatch, '委托补丁应已交给预准入');
  assert.equal(enqueued.length, 0);
  assert.deepEqual(jobFiles(root, 'f_001'), []);
  assert.deepEqual(readdirSync(join(root, 'films')), ['f_001']);
});

test('草稿档的核心核验作业：墙钟预算取这一档的上限（600000）进镜像与本地作业记录，不是不限时的 2147483647', async (t) => {
  const settles = [];
  const { local, enqueued, driver } = spiedQueue();
  const { api, token } = await serveCore(t, { queue: driver, hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) } });
  const { env } = await call(api, 'POST', '/v1/films/f_001/verify', token, { tier: 'draft' }, 200);
  const job = env.data.job;
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].maxWallMs, 600000);
  assert.equal((await local.listJobs())[0].envelope.maxWallMs, 600000);
  assert.deepEqual(jobRecord(api, 'f_001', job).payload.budget, { maxWallMs: 600000 });
  const data = await settled(api, token, 'f_001', job);
  assert.equal(settles.length, 1);
  assert.equal(settles[0].outcome.status, data.status);
  assert.equal(settles[0].ledgerRow.status, data.status);
});

test('核心预算只跑一遍（single-pass preadmit）：没注入 queue 时 /render 的准入只在 submit 跑，注入 queue 时在 mirror 之前跑一遍、submit 不再跑第二遍，' +
  '同一次请求 core-render pack-info 只起一次；缺预算照样 400，绕过服务端直接调 work.submit 不带 preadmitted 仍完整校验预算', { skip: NO_FAKE }, async (t) => {
  const renderer = countingRenderer(t);
  const budget = { maxTriangles: 1, spp: SPP_MAX.draft, maxWallMs: 600000 };
  // 缺省路径：没注入 queue，mirror 是空操作，准入整个留给 submit 跑一遍（与改造前完全一样）
  const plain = await serveCore(t);
  let res = await call(plain.api, 'POST', '/v1/films/f_001/render', plain.token, { tier: 'draft' }, 400);
  assert.equal(res.env.error.code, 'usage.budget-required');
  assert.equal(renderer.packInfo(), 0, '缺预算在起 core-render 之前就拒');
  res = await call(plain.api, 'POST', '/v1/films/f_001/render', plain.token, { tier: 'draft', budget }, 200);
  assert.equal(renderer.packInfo(), 1, '缺省路径：一次请求 pack-info 只起一次');
  await settled(plain.api, plain.token, 'f_001', res.env.data.job);
  assert.equal(renderer.packInfo(), 1, '作业执行途中不再起 pack-info');
  assert.deepEqual(jobRecord(plain.api, 'f_001', res.env.data.job).payload.budget, budget);

  // 注入 queue：准入在 mirror 之前跑一遍（镜像用的是归一化后的预算），submit 带上 preadmitted、核心预算不再跑第二遍
  const { enqueued, driver } = spiedQueue();
  const mirrored = await serveCore(t, { queue: driver });
  res = await call(mirrored.api, 'POST', '/v1/films/f_001/render', mirrored.token, { tier: 'draft' }, 400);
  assert.deepEqual([res.status, res.env.error.code], [400, 'usage.budget-required'], res.text);
  assert.equal(renderer.packInfo(), 1);
  res = await call(mirrored.api, 'POST', '/v1/films/f_001/render', mirrored.token, { tier: 'draft', budget }, 200);
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].maxWallMs, 600000);
  assert.equal(renderer.packInfo(), 2, '注入 queue 的路径：一次请求 pack-info 也只起一次');
  await settled(mirrored.api, mirrored.token, 'f_001', res.env.data.job);
  assert.equal(renderer.packInfo(), 2);
  assert.deepEqual(jobRecord(mirrored.api, 'f_001', res.env.data.job).payload.budget, budget);

  // 绕过服务端直接调 work（服务端之外的调用方都走这条路）。nextJobId 抛错的 store 把 submit 拦在建作业之前：准入跑没跑、跑了几次只看 pack-info 的次数
  const plan = [{ shot: 's01', frames: [0] }, { shot: 's02', frames: [1] }];
  const direct = createWork({ store: { ...mirrored.api.deps.store, nextJobId: () => { throw new Error('不建作业'); } }, library: loadCardLibrary, reviewer: null });
  // 不带 preadmitted：完整准入，缺预算就拒
  assert.throws(() => direct.submit('f_001', 'render', { tier: 'draft', rev: 1, plan }), (e) => e.code === 'usage.budget-required');
  const payload = direct.preadmit('f_001', 'render', { tier: 'draft', rev: 1, budget, plan });
  assert.equal(renderer.packInfo(), 3);
  assert.throws(() => direct.submit('f_001', 'render', payload), /不建作业/);
  assert.equal(renderer.packInfo(), 4, '不带 preadmitted 的 submit 再跑一遍核心预算');
  assert.throws(() => direct.submit('f_001', 'render', payload, {}, { preadmitted: true }), /不建作业/);
  assert.equal(renderer.packInfo(), 4, '带 preadmitted 的 submit 不再跑核心预算');
});

test('交付产物进产物库：上传流显式创建、挂了 error 监听，存成了、同步抛、异步拒三种情况都关掉（destroy 且 close 已触发）；存不进去的 code 都是登记过的', async (t) => {
  const dir = join(tmpRoot(), 'bundle');
  mkdirSync(dir);
  const names = ['master.mp4', 'web.mp4', 'contact.png', 'report.json', 'run.json', 'film.lock'];
  for (const n of names) writeFileSync(join(dir, n), n);
  const streams = [], closed = [];
  const artifacts = {
    // 第一个视频同步抛（报的还是没登记的码），第二个异步拒，其余照存
    put: (source, meta) => {
      streams.push(source);
      source.on('close', () => closed.push(meta.mime));
      if (meta.mime !== 'video/mp4') return Promise.resolve({ uri: `cas://sha256/${meta.mime.length}`, bytes: meta.mime.length });
      if (streams.length === 1) throw Object.assign(new Error('同步抛'), { code: 'failure.unregistered' });
      return Promise.reject(Object.assign(new Error('异步拒'), { code: 'no-such-code' }));
    },
  };
  const { stored, unstored } = await putDeliveryArtifacts(artifacts, dir, names);
  assert.equal(streams.length, 6);
  assert.equal(streams.every((s) => s.destroyed), true);
  for (let i = 0; i < 200 && closed.length < 6; i++) await sleep(5);
  assert.equal(closed.length, 6);
  assert.deepEqual(unstored, [{ name: 'master.mp4', code: 'contract.bad-value' }, { name: 'web.mp4', code: 'contract.bad-value' }]);
  assert.equal(unstored.every((u) => isRegistered(u.code) === true), true);
  assert.deepEqual(Object.keys(stored).sort(), ['contact.png', 'film.lock', 'report.json', 'run.json']);
});

test('账本写不了盘：作业记录落成 failed，afterSettle 的 status 取落盘的终态、ok 为 false，没落盘的账本行交 null，落了盘的结论照交', async (t) => {
  const settles = [];
  const { api, account } = await serve(t, { store: ledgerFailingStore(tmpRoot()), hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) } });
  const film = await createFilm(api, account);
  const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
  const job = env.data.job;
  const data = await settled(api, film.token, film.film, job);
  assert.equal(data.status, 'failed');
  assert.equal(jobRecord(api, film.film, job).status, 'failed');
  assert.equal(settles.length, 1);
  const [{ outcome, ledgerRow }] = settles;
  assert.deepEqual([outcome.status, outcome.ok, ledgerRow], ['failed', false, null]);
  // 结论落了盘就照交：交出去的就是 outcome.json 里那一份；账本里没有这个作业的行
  assert.deepEqual(outcome.outcome, JSON.parse(readFileSync(outcomeFile(api.deps.dataDir, film.film, job), 'utf8')));
  assert.deepEqual(jobLedger(api, film.film), []);
});

test('结论与账本都写不了盘：作业 failed，afterSettle 的 outcome 与 ledgerRow 都是 null，status failed、ok false', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const settles = [];
  const { api, account } = await serve(t, { store: ledgerFailingStore(tmpRoot()), hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) } });
  const film = await createFilm(api, account);
  const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
  const job = env.data.job;
  const jobDir = join(api.deps.dataDir, 'films', film.film, 'deliver', job);
  // 执行器一建出作业目录，就在结论的位置放一个目录：结论是先写临时文件再改名落盘的，改名撞上 EISDIR 就写不进去
  for (let i = 0; i < 2500 && !existsSync(jobDir); i++) await sleep(2);
  assert.equal(existsSync(jobDir), true, '执行器没建出作业目录');
  mkdirSync(join(jobDir, 'outcome.json'));
  assert.equal(await settledOnDisk(api, film.film, job), 'failed');
  const record = jobRecord(api, film.film, job);
  assert.match(String(record.error ?? ''), /落盘失败/);
  assert.equal(settles.length, 1);
  const [{ outcome, ledgerRow }] = settles;
  assert.deepEqual([outcome.status, outcome.ok, outcome.outcome, ledgerRow], ['failed', false, null, null]);
  assert.deepEqual(jobLedger(api, film.film), []);
  // 把占位的目录清掉，之后照常能查作业
  rmSync(join(jobDir, 'outcome.json'), { recursive: true, force: true });
  assert.equal((await settled(api, film.token, film.film, job)).status, 'failed');
});

test('排队中取消且账本写不了盘：afterSettle 恰好通知一次（ledgerRow 为 null），之后的轮询与删除不再通知', async (t) => {
  const settles = [];
  // 调度器一直不放行：作业停在排队，只有取消能让它到终态
  const { scheduler } = gatedScheduler();
  const { api, account } = await serve(t, { scheduler, store: ledgerFailingStore(tmpRoot()), hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) } });
  const film = await createFilm(api, account);
  const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
  const job = env.data.job;
  assert.equal(jobRecord(api, film.film, job).status, 'queued');
  assert.equal((await call(api, 'DELETE', `/v1/jobs/${job}`, film.token, undefined, 200)).env.data.status, 'canceled');
  assert.equal(settles.length, 1);
  assert.deepEqual([settles[0].outcome.status, settles[0].outcome.ok, settles[0].outcome.outcome, settles[0].ledgerRow], ['canceled', false, null, null]);
  assert.equal(existsSync(outcomeFile(api.deps.dataDir, film.film, job)), false);
  for (let i = 0; i < 3; i++) await call(api, 'GET', `/v1/jobs/${job}?wait=1`, film.token);
  await call(api, 'DELETE', `/v1/jobs/${job}`, film.token, undefined, 200);
  await sleep(100);
  assert.equal(settles.length, 1);
  assert.equal(jobFiles(api.deps.dataDir, film.film).length, 1);
});

test('委托作业的结论或账本写不了盘：按 failed 通知、ok 为 false、不留下说成功的结论，不会出现 succeeded 配 ok false', async (t) => {
  const model = await failingModel(t);
  const settles = [];
  const { api, account } = await serve(t, {
    delegate: { endpoint: model.endpoint, apiKey: 'k', directorModel: 'd', workerModel: 'w' },
    store: ledgerFailingStore(tmpRoot()),
    hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) },
  });
  const { env } = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } }, 200);
  const { film: filmId, job } = env.data;
  assert.equal((await settled(api, env.data.token, filmId, job)).status, 'failed');
  assert.equal(model.asks.length, 1);
  assert.equal(settles.length, 1);
  const [{ outcome, ledgerRow }] = settles;
  assert.deepEqual([outcome.status, outcome.ok, outcome.outcome, ledgerRow], ['failed', false, null, null]);
  assert.equal(jobRecord(api, filmId, job).status, 'failed');
  assert.equal(existsSync(outcomeFile(api.deps.dataDir, filmId, job)), false);
});

test('委托作业连 failed 终态都写不了盘（persisted terminal state guard）：job.json 停在 running 时 afterSettle 一次都不通知，只记服务端日志', { timeout: 60_000 }, async (t) => {
  const logs = quietConsoleError(t);
  const model = await gatedModel(t);
  const settles = [];
  const { api, account } = await serve(t, {
    delegate: { endpoint: model.endpoint, apiKey: 'k', directorModel: 'd', workerModel: 'w' },
    hooks: { afterSettle: (reqCtx, outcome, ledgerRow) => settles.push({ outcome, ledgerRow }) },
  });
  const { env } = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } }, 200);
  const { film, job } = env.data;
  const file = join(api.deps.dataDir, 'films', film, 'jobs', job, 'job.json');
  assert.equal(jobRecord(api, film, job).status, 'running');
  await model.entered;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    return renameSync(from, to);
  });
  model.release();
  for (let i = 0; i < 3000 && !logs.some((l) => l.startsWith('[delegate] 作业')); i++) await sleep(20);
  await sleep(100);
  assert.equal(existsSync(outcomeFile(api.deps.dataDir, film, job)), true);
  assert.equal(jobLedger(api, film).some((r) => r.step === 'job.delegate' && r.job === job), false, '终态未落盘时不得提前写入终态账本行');
  assert.equal(jobRecord(api, film, job).status, 'running');
  assert.equal(settles.length, 0);
  const logged = logs.filter((l) => l.startsWith('[delegate] 作业'));
  assert.equal(logged.length, 1);
  assert.match(logged[0], /原子写入失败（rename）.*作业记录仍是 running，不发收尾通知$/);
});

test('委托作业的 brief 与预算统一取准入合并后的：meta.json 存收紧后的 budget.tokens，后面的 token 预留（/review 的 budgetCheck）按收紧后的上限拦', { skip: mediaSkip(), timeout: 300000 }, async (t) => {
  const model = await failingModel(t);
  const verdicts = [];
  // 假审片模型：不发票，只把预算核对的结论报回来
  const reviewer = {
    review: async ({ budgetCheck }) => {
      const verdict = budgetCheck({ maxOutputTokens: 5000, estimatedInputTokens: 500 });
      verdicts.push(verdict);
      return { ballots: [], stoppedReason: verdict.ok ? 'model-stopped' : 'budget.tokens' };
    },
  };
  const delegate = { endpoint: model.endpoint, apiKey: 'k', directorModel: 'd', workerModel: 'w' };
  const tightened = (reqCtx, envelope) => (envelope.kind === 'delegate'
    ? { payload: { ...envelope.payload, brief: `${envelope.payload.brief}（策略改写）`, budget: { ...envelope.payload.budget, tokens: 20 } } }
    : undefined);
  const create = async (hooks) => {
    const { api, account } = await serve(t, { delegate, reviewer, hooks });
    const { env } = await call(api, 'POST', '/v1/films', account, { mode: 'delegate', brief: '做一部关于海的片子', budget: { tokens: 200_000, wallSeconds: 300 } }, 200);
    const { film, token: workspace } = env.data;
    const meta = JSON.parse(readFileSync(join(api.deps.dataDir, 'meta', `${film}.json`), 'utf8'));
    // 委托作业本身很快失败（假模型回 500）；草稿渲出来才有审片材料
    await settled(api, workspace, film, env.data.job);
    const { env: rendered } = await call(api, 'POST', `/v1/films/${film}/render`, workspace, { tier: 'draft' }, 200);
    const done = await settled(api, workspace, film, rendered.data.job);
    assert.equal(done.status, 'succeeded', `草稿渲染没成功：${JSON.stringify(done)}`);
    const before = verdicts.length;
    const { env: reviewed } = await call(api, 'POST', `/v1/films/${film}/review`, workspace, { brief: '看看片名' }, 200);
    return { meta, review: reviewed.data, verdict: verdicts.slice(before) };
  };
  const tight = await create({ beforeEnqueue: tightened });
  assert.equal(tight.meta.brief, '做一部关于海的片子（策略改写）');
  assert.deepEqual(tight.meta.budget, { tokens: 20, wallSeconds: 300 });
  assert.deepEqual([tight.review.status, tight.review.stoppedReason], ['not-run', 'budget.tokens']);
  assert.deepEqual([tight.verdict.length, tight.verdict[0].ok, tight.verdict[0].reason, tight.verdict[0].cap], [1, false, 'budget.tokens', 20]);
  // 对照：没有钩子收紧，同样的核对放得过去
  const loose = await create({});
  assert.equal(loose.meta.brief, '做一部关于海的片子');
  assert.deepEqual(loose.meta.budget, { tokens: 200_000, wallSeconds: 300 });
  assert.deepEqual([loose.review.status, loose.review.stoppedReason], ['not-run', 'model-stopped']);
  assert.deepEqual([loose.verdict.length, loose.verdict[0].ok, loose.verdict[0].cap], [1, true, 200_000]);
});

test('镜像进队列期间片子被改：/render 在同步 submit 之前再核对修订号，按 busy.rev-conflict（409）拒且不建本地作业', async (t) => {
  const local = createLocalPullQueue();
  let open, entered;
  const gate = new Promise((resolve) => { open = resolve; });
  const mirroring = new Promise((resolve) => { entered = resolve; });
  const queue = {
    enqueue: async (entry) => { entered(); await gate; return local.enqueue(entry); },
    claim: async () => null, heartbeat: async () => {}, complete: async () => {}, fail: async () => {}, getJob: async () => null,
  };
  const { api, root, account } = await serve(t, { queue });
  const film = await createFilm(api, account);
  const pending = call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' });
  await mirroring;
  await call(api, 'PUT', `/v1/films/${film.film}/film`, film.token, { format: 'patch/0.1', rev: film.rev, ops: [{ op: 'set', path: 'title', value: '镜像期间改的' }] }, 200);
  open();
  const { status, env } = await pending;
  assert.equal(status, 409, env.error?.message);
  assert.equal(env.error.code, 'busy.rev-conflict');
  assert.deepEqual(env.data, { latestRev: 2 });
  assert.deepEqual(jobFiles(root, film.film), []);
  assert.deepEqual(jobLedger(api, film.film), []);
  // 镜像已经进了外部队列：本地不建的这条作业在队列里留成没人认领的条目（镜像在前的代价，按租约超时回收）
  assert.equal((await local.listJobs()).length, 1);
});

test('/review 等 beforeEnqueue 期间片子被改：按 busy.rev-conflict（409）拒，不进审片', async (t) => {
  let open, entered;
  const gate = new Promise((resolve) => { open = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  const { api, root, account } = await serve(t, {
    reviewer: { review: async () => assert.fail('修订冲突的审片不该跑到模型') },
    hooks: {
      beforeEnqueue: async (reqCtx) => {
        if (reqCtx.route !== 'review') return;
        entered();
        await gate;
      },
    },
  });
  const film = await createFilm(api, account);
  const pending = call(api, 'POST', `/v1/films/${film.film}/review`, film.token, { brief: '看看片名' });
  await waiting;
  await call(api, 'PUT', `/v1/films/${film.film}/film`, film.token, { format: 'patch/0.1', rev: film.rev, ops: [{ op: 'set', path: 'title', value: '审片准入期间改的' }] }, 200);
  open();
  const { status, env } = await pending;
  assert.equal(status, 409, env.error?.message);
  assert.equal(env.error.code, 'busy.rev-conflict');
  assert.deepEqual(env.data, { latestRev: 2 });
  // 审片根本没开始：没有为这次修订建审片目录
  assert.equal(existsSync(join(root, 'films', film.film, 'deliver', 'review')), false);
});

test('钩子补丁改了 frames 或 shots：渲染计划与镜头校验按合并后的重算（作业记录里的 plan 就是补丁的范围，镜头不在片子里就 400）；补丁直接给 plan 报 422', async (t) => {
  let patch = null;
  const { api, root, account } = await serve(t, { hooks: { beforeEnqueue: (reqCtx, envelope) => (patch ? { payload: { ...envelope.payload, ...patch } } : undefined) } });
  const film = await createFilm(api, account);
  const shot = api.deps.store.readFilm(film.film).shots[0].id;
  const path = `/v1/films/${film.film}/render`;
  patch = { frames: [1] };
  const { env } = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  assert.deepEqual(jobRecord(api, film.film, env.data.job).payload.plan, [{ shot, frames: [1] }]);
  await settled(api, film.token, film.film, env.data.job);
  // 镜头不在片子里：合并后按补丁的 shots 重算，400，不建作业
  patch = { shots: ['nope'] };
  const unknownShot = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([unknownShot.status, unknownShot.env.error?.code], [400, 'usage.bad-argument'], unknownShot.text);
  // 渲染计划不归补丁管：只能改 shots、frames 让服务端重算
  patch = { plan: [{ shot, frames: [0] }] };
  const direct = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([direct.status, direct.env.error?.code], [422, 'contract.bad-value'], direct.text);
  patch = null;
  const verify = await call(api, 'POST', `/v1/films/${film.film}/verify`, film.token, { tier: 'draft' });
  assert.equal(verify.status, 200, verify.text);
  assert.equal(jobFiles(root, film.film).length, 2);
});

test('钩子补丁只改 frames：实际渲染出来的帧就是补丁的范围', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const { api, account } = await serve(t, { hooks: { beforeEnqueue: (reqCtx, envelope) => (envelope.kind === 'render' ? { payload: { ...envelope.payload, frames: [1] } } : undefined) } });
  const film = await createFilm(api, account);
  const { env } = await call(api, 'POST', `/v1/films/${film.film}/render`, film.token, { tier: 'draft' }, 200);
  const data = await settled(api, film.token, film.film, env.data.job);
  assert.equal(data.status, 'succeeded', JSON.stringify(data));
  assert.deepEqual([data.expectedCount, data.actualCount, data.items.map((item) => item.frame)], [1, 1, [1]]);
});

test('beforeEnqueue 的补丁与 resolvePoolTarget 的 tags 只收纯 JSON：循环引用、BigInt、函数、undefined、非有限数都报 422 不入队；钩子交出补丁后再异步改它，改不到已入队的', async (t) => {
  let mode = 'cyclic', late = null;
  const cyclic = () => { const value = { tags: { a: 1 } }; value.tags.self = value.tags; return value; };
  const local = createLocalPullQueue();
  // 入队要等一轮事件循环：钩子交出补丁之后排上的异步改动有机会在本地作业建起来之前落地
  const queue = { enqueue: async (entry) => { await new Promise((resolve) => setImmediate(resolve)); return local.enqueue(entry); }, claim: async () => null, heartbeat: async () => {}, complete: async () => {}, fail: async () => {}, getJob: async () => null };
  const { api, root, account } = await serve(t, {
    queue,
    hooks: {
      beforeEnqueue: (reqCtx, envelope) => {
        if (mode === 'cyclic') return cyclic();
        if (mode === 'bigint') return { payload: { note: 1n } };
        if (mode === 'function') return { payload: { note: () => {} } };
        if (mode === 'undefined') return { payload: { note: undefined } };
        if (mode === 'nan') return { payload: { note: NaN } };
        if (mode === 'symbol-value') return { payload: { note: Symbol('s') } };
        if (mode === 'late') {
          late = { payload: { ...envelope.payload, note: 'first' } };
          setTimeout(() => { late.payload.note = 'changed-after-return'; late.payload.extra = 'sneaky'; }, 0);
          return late;
        }
        return undefined;
      },
      resolvePoolTarget: (reqCtx, envelope) => {
        if (mode === 'tags-cyclic') return cyclic();
        if (mode === 'tags-bigint') return { tags: { a: 1n } };
        if (mode === 'late') return { tags: { team: 'night' } };
        return undefined;
      },
    },
  });
  const film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;
  for (mode of ['cyclic', 'bigint', 'function', 'undefined', 'nan', 'symbol-value', 'tags-cyclic', 'tags-bigint']) {
    const res = await call(api, 'POST', path, film.token, { tier: 'draft' });
    assert.deepEqual([res.status, res.env.error?.code], [422, 'contract.bad-value'], `${mode}：${res.text}`);
    assert.match(res.env.error.message, /纯 JSON/);
  }
  assert.deepEqual(jobFiles(root, film.film), []);
  mode = 'late';
  const { env } = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
  for (let i = 0; i < 20 && late.payload.note !== 'changed-after-return'; i++) await sleep(5);
  assert.equal(late.payload.note, 'changed-after-return');
  const record = jobRecord(api, film.film, env.data.job);
  // 入队的是钩子交出那一刻的深拷贝：事后的改动既改不到补丁合并出来的字段，也塞不进新字段
  assert.deepEqual([record.payload.note, Object.hasOwn(record.payload, 'extra')], ['first', false]);
  assert.deepEqual(record.payload.poolTarget, { tags: { team: 'night' } });
});

test('钩子与队列用没法转成文本的值报错（Object.create(null)、Symbol）：仍是干净的 500，日志照记，不建作业、不崩', async (t) => {
  const logs = quietConsoleError(t);
  let unhandled = 0;
  const onRejection = () => { unhandled += 1; };
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  let mode = 'null-proto';
  const queue = { enqueue: async () => { if (mode === 'queue-symbol') throw Symbol('queue'); return { jobId: 'q-1' }; }, claim: async () => null, heartbeat: async () => {}, complete: async () => {}, fail: async () => {}, getJob: async () => null };
  const { api, root, account } = await serve(t, {
    queue,
    hooks: {
      beforeEnqueue: (reqCtx) => {
        if (reqCtx.route !== 'render') return;
        if (mode === 'null-proto') return Promise.reject(Object.create(null));
        if (mode === 'symbol') throw Symbol('hook');
        return undefined;
      },
      resolvePoolTarget: () => { if (mode === 'resolve-symbol') throw Symbol('resolve'); return undefined; },
      afterSettle: () => {
        if (mode === 'settle-null-proto') return Promise.reject(Object.create(null));
        if (mode === 'settle-symbol') throw Symbol('settle');
        return undefined;
      },
    },
  });
  const film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;
  for (mode of ['null-proto', 'symbol', 'resolve-symbol', 'queue-symbol']) {
    const { status, env, text } = await call(api, 'POST', path, film.token, { tier: 'draft' });
    assert.equal(status, 500, `${mode}：${text}`);
    assert.deepEqual([env.ok, env.error.code, env.error.message], [false, 'usage.bad-argument', '服务端处理失败']);
  }
  assert.deepEqual(jobFiles(root, film.film), []);
  assert.equal(logs.filter((l) => l.startsWith('[policy-hook]')).length, 3);
  assert.equal(logs.filter((l) => l.startsWith('[queue]')).length, 1);
  // 收尾通知抛出同样的值：已落盘的结论与账本不动，只进日志
  for (mode of ['settle-null-proto', 'settle-symbol']) {
    const { env } = await call(api, 'POST', path, film.token, { tier: 'draft' }, 200);
    const data = await settled(api, film.token, film.film, env.data.job);
    assert.ok(TERMINAL.has(data.status));
    assert.equal(existsSync(outcomeFile(root, film.film, env.data.job)), true);
    assert.equal(jobLedger(api, film.film).filter((r) => r.job === env.data.job && r.status === data.status).length, 1);
  }
  await sleep(150);
  assert.equal(logs.filter((l) => l.startsWith('[onSettle]')).length, 2);
  assert.equal(unhandled, 0);
});

/* ---------------- 缓存键驱动身份、准入映射释放、委托终态对账、计划参数校验与队列错误脱敏 ---------------- */

test('DI 注入同名替身 three / blender 驱动：按内建驱动身份判定是否省略 executorDigest，替身驱动必须纳入 executorDigest 隔离缓存键', () => {
  const root = tmpRoot('beiming-api-di-cache-id-');
  const lock = { format: 'film-lock/0.1', film: 'f_001', rev: 1, sources: {}, cards: {}, assets: {}, seeds: {}, shots: {} };
  const keyOf = (inputs) => {
    const { determinism: _d, tier, samples, size, subs, firstSubs: _f, layers, ...five } = inputs;
    return computeFrameCacheKey({ ...five, renderSpec: { tier, samples, size, frame: 0, subs, layers } }).key;
  };
  const d1 = `sha256:${'a'.repeat(64)}`;
  const d2 = `sha256:${'b'.repeat(64)}`;
  const builtin = createBuiltinRegistry();
  for (const source of ['three', 'blender']) {
    const shot = { id: 's01', in: 0, out: 2, colorRef: 'display', source, host: source === 'three' ? 'page' : 'blender', mode: 'cards-data' };
    const film = { format: 'film/3.0', id: 'f_001', output: { size: [160, 90], fps: '24/1', frames: 2 }, shots: [shot], events: [] };
    const realDriver = builtin.get(source);
    const builtinInputs = buildShotCacheInputs({ film, lock, shot, filmDir: root, tier: 'final', registry: builtin });
    assert.equal(builtinInputs.runtimeEnv.executorDigest, undefined, `${source} 内建驱动保持省略 executorDigest`);
    assert.equal(Object.keys(builtinInputs.runtimeEnv).length, 5);

    // DI 注入同名替身驱动（静态 executorDigest）
    const fakeV1 = createExecutorRegistry([{
      ...realDriver,
      executorDigest: d1,
      start: () => ({ stop: async () => {} }),
    }]);
    const fakeV2 = createExecutorRegistry([{
      ...realDriver,
      executorDigest: d2,
      start: () => ({ stop: async () => {} }),
    }]);
    // DI 注入同名替身驱动（caps().executorDigest 覆盖）
    const fakeCaps = createExecutorRegistry([{
      ...realDriver,
      caps: () => ({ ...realDriver.caps(), executorDigest: d2 }),
      start: () => ({ stop: async () => {} }),
    }]);
    // DI 克隆内建驱动仅替换 start（保留原 static executorDigest）：身份已非内建，仍必须纳入 executorDigest 区分缓存键
    const fakeCloned = createExecutorRegistry([{
      ...realDriver,
      start: () => ({ stop: async () => {} }),
    }]);

    const inV1 = buildShotCacheInputs({ film, lock, shot, filmDir: root, tier: 'final', registry: fakeV1 });
    const inV2 = buildShotCacheInputs({ film, lock, shot, filmDir: root, tier: 'final', registry: fakeV2 });
    const inCaps = buildShotCacheInputs({ film, lock, shot, filmDir: root, tier: 'final', registry: fakeCaps });
    const inCloned = buildShotCacheInputs({ film, lock, shot, filmDir: root, tier: 'final', registry: fakeCloned });

    assert.equal(inV1.runtimeEnv.executorDigest, d1, `${source} DI 替身驱动必须携带静态 executorDigest`);
    assert.equal(inV2.runtimeEnv.executorDigest, d2);
    assert.equal(inCaps.runtimeEnv.executorDigest, d2, `${source} DI 替身驱动 caps().executorDigest 必须进键`);
    assert.equal(inCloned.runtimeEnv.executorDigest, realDriver.executorDigest, `${source} 替换 start 的克隆替身必须纳入 executorDigest`);
    assert.notEqual(keyOf(inV1), keyOf(builtinInputs), `${source} 替身驱动不得与内建驱动共享缓存键`);
    assert.notEqual(keyOf(inCloned), keyOf(builtinInputs), `${source} 替换 start 的克隆替身不得与内建驱动共享缓存键`);
    assert.notEqual(keyOf(inV1), keyOf(inV2), `${source} 不同版本替身驱动不得共享缓存键`);
  }
});

test('admissions 映射零泄漏：q.runJob 同步抛错、返回 rejected Promise，以及 submitDelegate 在首笔 save 之前/之中抛错均原子释放', async (t) => {
  let unhandled = 0;
  const onRejection = () => { unhandled += 1; };
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));

  const root = tmpRoot('beiming-api-di-adm-leak-');
  const store = createStore(root);
  const film = {
    format: 'film/3.0', id: 'f_001', output: { size: [160, 90], fps: '24/1', frames: 2 },
    shots: [{ id: 's01', in: 0, out: 2, colorRef: 'display', source: 'three', host: 'page', mode: 'cards-data' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } }, predicates: { base: ['floor@1'] }, delivery: { master: 'h264-crf14-bt709' },
  };
  store.writeMeta('f_001', { id: 'f_001' });
  await store.commit('f_001', film, 1, { library: loadCardLibrary(), lut: await ensureLut(root) });

  // 1) q.runJob 同步抛错
  const syncFailWork = createWork({
    store, library: loadCardLibrary, reviewer: null,
    openQueue: () => ({
      enqueue: () => {},
      runJob: () => { throw new Error('runJob sync boom'); },
      close: () => {},
    }),
  });
  assert.throws(
    () => syncFailWork.submit('f_001', 'render', { tier: 'draft', rev: 1, plan: [{ shot: 's01', frames: [0] }] }, { onSettle: () => {} }),
    /runJob sync boom/,
  );
  assert.equal(syncFailWork.pendingAdmissions(), 0, 'q.runJob 同步抛错后 admissions 不得残留');

  // 2) q.runJob 返回 rejected Promise
  const asyncFailWork = createWork({
    store, library: loadCardLibrary, reviewer: null,
    openQueue: () => ({
      enqueue: () => {},
      runJob: () => Promise.reject(new Error('runJob async reject')),
      close: () => {},
    }),
  });
  asyncFailWork.submit('f_001', 'render', { tier: 'draft', rev: 1, plan: [{ shot: 's01', frames: [0] }] }, { onSettle: () => {} });
  for (let i = 0; i < 50 && asyncFailWork.pendingAdmissions() > 0; i++) await sleep(5);
  assert.equal(asyncFailWork.pendingAdmissions(), 0, 'q.runJob 异步 reject 后 admissions 必须由 finally 释放');

  // 3) submitDelegate 在首笔 save() 之前（jobFile 抛错）
  const jobFileFailWork = createWork({
    store, library: loadCardLibrary, reviewer: null,
    openQueue: () => ({
      jobFile: () => { throw new Error('jobFile boom'); },
      close: () => {},
    }),
  });
  assert.throws(() => jobFileFailWork.submitDelegate('f_001', async () => ({ status: 'succeeded' }), { onSettle: () => {} }), /jobFile boom/);
  assert.equal(jobFileFailWork.pendingAdmissions(), 0, 'submitDelegate jobFile 抛错后 admissions 不得残留');

  // 4) submitDelegate 在首笔 save() 之前（store.rev 抛错）
  const revFailWork = createWork({
    store: { ...store, rev: () => { throw new Error('rev boom'); } },
    library: loadCardLibrary, reviewer: null,
  });
  assert.throws(() => revFailWork.submitDelegate('f_001', async () => ({ status: 'succeeded' }), { onSettle: () => {} }), /rev boom/);
  assert.equal(revFailWork.pendingAdmissions(), 0, 'submitDelegate store.rev 抛错后 admissions 不得残留');

  // 5) submitDelegate 在首笔 save() 中抛错
  const saveFailWork = createWork({
    store, library: loadCardLibrary, reviewer: null,
    writeDelegateJob: () => { throw new Error('save boom'); },
  });
  assert.throws(() => saveFailWork.submitDelegate('f_001', async () => ({ status: 'succeeded' }), { onSettle: () => {} }), /save boom/);
  assert.equal(saveFailWork.pendingAdmissions(), 0, 'submitDelegate save 抛错后 admissions 不得残留');
  assert.equal(unhandled, 0, '不得产生未处理的 Promise rejection');
});

test('submitDelegate 首次 finish() 瞬时失败而兜底 finish(failed) 成功：job.json 与 ledger.jsonl 终态严格一致为 failed，无 succeeded 账本残留', async () => {
  const root = tmpRoot('beiming-api-di-del-split-');
  const store = createStore(root);
  const film = {
    format: 'film/3.0', id: 'f_001', output: { size: [160, 90], fps: '24/1', frames: 2 },
    shots: [{ id: 's01', in: 0, out: 2, colorRef: 'display', source: 'three', host: 'page', mode: 'cards-data' }],
    style: { view: { scene: 'agx-mhc', display: 'srgb' } }, predicates: { base: ['floor@1'] }, delivery: { master: 'h264-crf14-bt709' },
  };
  store.writeMeta('f_001', { id: 'f_001' });
  await store.commit('f_001', film, 1, { library: loadCardLibrary(), lut: await ensureLut(root) });

  let writeCalls = 0;
  const writeDelegateJob = (file, target) => {
    writeCalls += 1;
    // 第 1 次写 running 成功；第 2 次首次 finish('succeeded') 注入瞬时 EIO；第 3 次兜底 finish('failed') 成功
    if (writeCalls === 2) throw Object.assign(new Error('transient disk error'), { code: 'EIO' });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, `${JSON.stringify(target, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  };

  const settles = [];
  const work = createWork({ store, library: loadCardLibrary, reviewer: null, writeDelegateJob });
  const jobId = work.submitDelegate('f_001', async () => ({
    status: 'succeeded', bestRev: 1, cost: { tokens: 88, gpuSeconds: 0 }, outputs: [],
  }), {
    poolTarget: { pool: 'local' },
    onSettle: (outcome, ledgerRow) => {
      const diskStatus = JSON.parse(readFileSync(join(root, 'films', 'f_001', 'jobs', outcome.job, 'job.json'), 'utf8')).status;
      settles.push({ outcome, ledgerRow, diskStatus });
    },
  });

  await work.wait('f_001', jobId, 5);
  assert.equal(writeCalls, 3, '应依次经历 running 落盘、首次 finish 失败、兜底 finish(failed) 成功');
  const jobJson = JSON.parse(readFileSync(join(root, 'films', 'f_001', 'jobs', jobId, 'job.json'), 'utf8'));
  const ledgerRows = store.readLedger('f_001').filter((r) => r.step === 'job.delegate' && r.job === jobId);
  assert.equal(jobJson.status, 'failed');
  assert.equal(jobJson.events.filter((e) => e.type === 'step-end').length, 1, '终态事件链不得重复');
  assert.equal(ledgerRows.length, 1, 'ledger.jsonl 应仅记录唯一一条收敛终态行');
  assert.equal(ledgerRows[0].status, 'failed', 'ledger.jsonl 终态必须与 job.json 严格一致，不得残留 succeeded');
  assert.equal(ledgerRows[0].ok, false);
  assert.equal(existsSync(outcomeFile(root, 'f_001', jobId)), false, '过期 succeeded outcome.json 必须清除');
  assert.equal(settles.length, 1);
  assert.equal(settles[0].diskStatus, 'failed', 'afterSettle 回调同步可见已落盘的 failed 终态');
  assert.deepEqual([settles[0].outcome.status, settles[0].outcome.ok, settles[0].outcome.outcome], ['failed', false, null]);
  assert.equal(settles[0].ledgerRow?.status, 'failed');
  assert.equal(settles[0].ledgerRow?.ok, false);
  assert.equal(work.pendingAdmissions(), 0);
});

test('beforeEnqueue 注入非法 shots / frames 与 planOf 直接校验：拒绝非数组、负数、浮点数、NaN、字符串、稀疏数组，统一报 contract.bad-value（422）不入队', async (t) => {
  let patch = null;
  let resolveCalls = 0;
  const { api, root, account } = await serve(t, {
    hooks: {
      beforeEnqueue: (reqCtx, envelope) => (patch ? { payload: { ...envelope.payload, ...patch } } : undefined),
      resolvePoolTarget: () => { resolveCalls += 1; return undefined; },
    },
  });
  const film = await createFilm(api, account);
  const storedFilm = api.deps.store.readFilm(film.film);
  const badPatches = [
    ['render', { frames: [0.5] }],
    ['render', { frames: [-1] }],
    ['render', { frames: ['0'] }],
    ['render', { frames: [true] }],
    ['render', { frames: [null] }],
    ['render', { frames: '01' }],
    ['render', { frames: 123 }],
    ['render', { frames: null }],
    ['render', { frames: { length: 1 } }],
    ['render', { shots: 's01' }],
    ['render', { shots: 123 }],
    ['render', { shots: null }],
    ['render', { shots: { length: 1 } }],
    ['render', { shots: [1] }],
    ['render', { shots: [''] }],
    ['render', { shots: [null] }],
    ['verify', { shots: 's01' }],
    ['verify', { shots: [42] }],
    ['verify', { shots: null }],
  ];
  for (const [kind, badPatch] of badPatches) {
    patch = badPatch;
    const { status, env, text } = await call(api, 'POST', `/v1/films/${film.film}/${kind}`, film.token, { tier: 'draft' });
    assert.deepEqual([status, env.error?.code], [422, 'contract.bad-value'], `${kind} ${JSON.stringify(badPatch)}：${text}`);
  }
  assert.equal(resolveCalls, 0, '非法补丁在 resolvePoolTarget 之前就被拦截');
  assert.deepEqual(jobFiles(root, film.film), [], '任何非法补丁都不应建作业');

  // 直接调用 planOf 同样 fail-closed 拦截（含 NaN、Infinity、稀疏数组等）
  const sparseFrames = [];
  sparseFrames[1] = 0;
  const sparseShots = [];
  sparseShots[1] = storedFilm.shots[0].id;
  for (const badArgs of [
    { frames: [Number.NaN] },
    { frames: [Number.POSITIVE_INFINITY] },
    { frames: [-1] },
    { frames: [0.5] },
    { frames: ['0'] },
    { frames: sparseFrames },
    { frames: '0' },
    { frames: null },
    { shots: 's01' },
    { shots: null },
    { shots: [123] },
    { shots: [''] },
    { shots: sparseShots },
  ]) {
    assert.throws(
      () => planOf(storedFilm, { tier: 'draft', ...badArgs }),
      (e) => e instanceof ApiError && e.code === 'contract.bad-value' && e.status === 422,
      `planOf 应拒绝 ${JSON.stringify(badArgs)}`,
    );
  }
});

test('mirrorToQueue 出站错误白名单脱敏：绝不透传外部 QueueDriver 原样 message / hint / data / diagnostics / status，敏感凭据与路径响应体零泄露', async (t) => {
  const logs = quietConsoleError(t);
  const secrets = [
    'sk_live_secret_token_998877',
    'bm_deadbeefcafebabe01234567',
    '/srv/internal/queue/creds.conf',
    'redis://admin:superpass@queue.example.invalid:6379/0',
    'at internalQueuePush (/app/private/driver.mjs:42:9)',
    'secret-diag-payload',
  ];
  let nextErr = null;
  const queue = {
    enqueue: async () => { throw nextErr; },
    claim: async () => null, heartbeat: async () => {}, complete: async () => {}, fail: async () => {}, getJob: async () => null,
  };
  const { api, root, account } = await serve(t, { queue });
  const film = await createFilm(api, account);
  const path = `/v1/films/${film.film}/render`;

  // 1) 白名单已登记码（普通 Error 带敏感字段 + 伪造 status）
  nextErr = Object.assign(
    new Error(`Auth failed Bearer ${secrets[0]} at ${secrets[2]}\n  ${secrets[4]}`),
    {
      code: 'busy.rev-conflict',
      status: 418,
      hint: `check ${secrets[3]}`,
      data: { token: secrets[1], host: 'queue.example.invalid' },
      diagnostics: [{ code: 'busy.rev-conflict', message: secrets[5] }],
    },
  );
  const r1 = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([r1.status, r1.env.error?.code], [409, 'busy.rev-conflict'], r1.text);
  assert.deepEqual(r1.env.data, {});
  assert.deepEqual(r1.env.diagnostics, []);
  for (const s of secrets) assert.equal(r1.text.includes(s), false, `响应体泄露了 ${s}`);

  // 2) 白名单已登记码（ApiError 带敏感字段）
  nextErr = new ApiError('auth.policy-denied', `Denied ${secrets[0]} ${secrets[2]}`, {
    status: 403,
    hint: secrets[3],
    data: { leak: secrets[1] },
    diagnostics: [{ code: 'auth.policy-denied', message: secrets[5] }],
  });
  const r2 = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([r2.status, r2.env.error?.code], [403, 'auth.policy-denied'], r2.text);
  assert.deepEqual(r2.env.data, {});
  assert.deepEqual(r2.env.diagnostics, []);
  for (const s of secrets) assert.equal(r2.text.includes(s), false, `ApiError 响应体泄露了 ${s}`);

  // 3) 非白名单已登记码：收敛为 500，同样零泄露
  nextErr = Object.assign(
    new Error(`Worker crash ${secrets[0]} ${secrets[2]}`),
    { code: 'failure.source-worker', hint: secrets[3], data: { leak: secrets[1] }, diagnostics: [{ code: 'failure.source-worker', message: secrets[5] }] },
  );
  const r3 = await call(api, 'POST', path, film.token, { tier: 'draft' });
  assert.deepEqual([r3.status, r3.env.error?.code, r3.env.error?.message], [500, 'usage.bad-argument', '服务端处理失败'], r3.text);
  assert.deepEqual(r3.env.data, {});
  assert.deepEqual(r3.env.diagnostics, []);
  for (const s of secrets) assert.equal(r3.text.includes(s), false, `500 响应体泄露了 ${s}`);

  assert.deepEqual(jobFiles(root, film.film), []);
  assert.equal(logs.filter((l) => l.startsWith('[queue]')).length, 3);
});
