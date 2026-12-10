// SPDX-License-Identifier: MIT
// EXP-PR116-P2-1：浏览器端 bootstrap 的水合与令牌清洗回归（零 DOM 依赖，只注入最小 document/location/history 桩）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { bootstrapBrowserWorkbench, hydrateFromExplain } from './app.mjs';

const cards = [{ as: 'cam', use: 'camera.orbit', params: { radius: 4 } }, { as: 'fx', use: 'fog.height', params: { density: 0.2 } }];

function withGlobals(t, globals) {
  const before = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => {
    for (const [key, desc] of Object.entries(before)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  });
}

const rootStub = { querySelector: () => null };

test('EXP-PR116-P2-1: bootstrapBrowserWorkbench 先带 Bearer 水合 explain 的 cards 与 rev，并把 ?token= 从地址栏清洗掉', async (t) => {
  const seen = [];
  const replaced = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push([String(url), init]);
    // SSE 连接在 fetch 流路径上永远挂起：不产生定时器与真实网络，dispose 时由 AbortController 收掉。
    if (String(url).includes('/events')) return new Promise(() => {});
    return { ok: true, json: async () => ({ ok: true, filmId: 'demo-film', rev: 7, shots: [{ id: 's02', backend: 'beiming-webgpu', cards }] }) };
  };
  withGlobals(t, {
    document: { getElementById: (id) => (id === 'workbench-root' ? rootStub : null) },
    location: { search: '?film=demo-film&token=tok_scrub', pathname: '/workbench/', hash: '#s1' },
    history: { replaceState: (...args) => replaced.push(args) },
  });

  const app = await bootstrapBrowserWorkbench({ fetchImpl });
  t.after(() => app?.dispose());

  assert.equal(seen[0][0], '/v1/films/demo-film?view=explain', '挂载前必须先请求影片 explain');
  assert.deepEqual(seen[0][1].headers, { authorization: 'Bearer tok_scrub' }, 'authToken 模式下水合请求必须带 Bearer');
  assert.ok(seen[0][1].signal instanceof AbortSignal, '水合请求必须可中止（挂起时不得无限阻塞挂载）');
  assert.deepEqual(app.cards, cards, '浏览器直开必须用服务端 explain 的 cards 冷启动，而不是恒为 []');
  assert.equal(app.framesState.rev, 7, '初始 rev 必须取自服务端当前影片版本');
  assert.equal(app.eventsState.rev, 7);
  assert.equal(app.probeController.overlay.shotId, 's02', '初始镜头取 explain 的首个镜头');
  assert.deepEqual(replaced, [[null, '', '/workbench/?film=demo-film#s1']], '?token= 读过一次即从地址栏清洗，其余查询参数与 hash 原样保留');
  assert.equal(seen.filter(([url]) => String(url).includes('view=explain')).length, 1, 'explain 只请求一次');
});

test('EXP-PR116-P2-1: 水合失败 Fail-Open 回落空 cards 冷启动且不抛；无 ?token= 不改写地址栏也不带鉴权头', async (t) => {
  const replaced = [];
  const seen = [];
  const failing = async (url, init = {}) => {
    seen.push([String(url), init]);
    if (String(url).includes('/events')) return new Promise(() => {});
    return { ok: false, status: 404, json: async () => ({}) };
  };
  withGlobals(t, {
    document: { getElementById: (id) => (id === 'workbench-root' ? rootStub : null) },
    location: { search: '?film=demo-film', pathname: '/workbench/', hash: '' },
    history: { replaceState: (...args) => replaced.push(args) },
  });

  const app = await bootstrapBrowserWorkbench({ fetchImpl: failing });
  t.after(() => app?.dispose());
  assert.equal(app.framesState.rev, 1);
  assert.deepEqual(app.cards, []);
  assert.equal(seen[0][0], '/v1/films/demo-film?view=explain');
  assert.deepEqual(seen[0][1].headers, {}, '无令牌时不得伪造鉴权头');
  assert.deepEqual(replaced, [], '没有令牌可清洗时不得触碰历史记录');

  const offline = await bootstrapBrowserWorkbench({
    fetchImpl: async () => { throw new Error('网络不可达'); },
    hydrateTimeoutMs: 50,
  });
  t.after(() => offline?.dispose());
  assert.deepEqual(offline.cards, [], 'fetch 抛错也必须挂载出工作台');
  assert.equal(offline.framesState.rev, 1);
});

test('EXP-PR116-P2-1: hydrateFromExplain 只收合法 cards，rev/镜头缺失时回落安全默认', () => {
  assert.equal(hydrateFromExplain(null), null);
  assert.equal(hydrateFromExplain({ ok: false, shots: [] }), null);
  assert.equal(hydrateFromExplain({ ok: true }), null, '缺 shots 不得水合');
  assert.equal(hydrateFromExplain({ ok: true, shots: [] }), null, '空影片没有可水合的镜头');
  const dirty = { ok: true, rev: 3, shots: [{ id: 's01', cards: [{ as: 'a', use: 'camera.orbit', params: {} }, null, 'str', { as: 'b' }, { as: 'c', use: '  ' }] }] };
  assert.deepEqual(hydrateFromExplain(dirty), { rev: 3, shotId: 's01', cards: [{ as: 'a', use: 'camera.orbit', params: {} }] });
  assert.deepEqual(hydrateFromExplain({ ok: true, rev: -4, shots: [{ cards: [] }] }), { rev: 1, shotId: 's01', cards: [] });
  assert.equal(hydrateFromExplain({ ok: true, rev: 9, shots: [{ id: 's01', cards }, { id: 's09', cards: [] }] }, { shotId: 's09' }).shotId, 's09');
  assert.equal(hydrateFromExplain({ ok: true, rev: 9, shots: [{ id: 's01', cards }, { id: 's09', cards: [] }] }, { shotId: 'nope' }).shotId, 's01', '指定镜头不存在时回落首个镜头');
});
