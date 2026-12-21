// SPDX-License-Identifier: MIT
// 浏览器端 bootstrap 水合、令牌清洗与双镜头卡片同源回归测试（仅注入最小 DOM/location/history 桩）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createV4HttpServer } from '../server.mjs';
import { bootstrapBrowserWorkbench, createAuthImageLoader, createWorkbenchApp, hydrateFromExplain } from './app.mjs';
import { buildBboxSvgMarkup, createFramesState, ingestFrameReady } from './surface-frames.mjs';
import { mountFramesSurface } from './surface-frames-view.mjs';
import { computeCrosshairCameraDelta, createProbeController } from './surface-probe.mjs';
import { mountProbeSurface } from './surface-probe-view.mjs';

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
  const valid = [{ as: 'a', use: 'camera.orbit', params: {} }];
  // 水合结果包含按镜头索引的 cardsByShot（Map），确保切镜同步切换卡片。
  assert.deepEqual(hydrateFromExplain(dirty), { rev: 3, shotId: 's01', cards: valid, cardsByShot: new Map([['s01', valid]]) });
  assert.deepEqual(
    hydrateFromExplain({ ok: true, rev: -4, shots: [{ cards: [] }] }),
    { rev: 1, shotId: 's01', cards: [], cardsByShot: new Map([['s01', []]]) },
    '镜头缺合法 ID 时沿用旧归并口径（记在 s01 下），既有水合行为不变',
  );
  const two = { ok: true, rev: 9, shots: [{ id: 's01', cards }, { id: 's09', cards: [] }, { id: '__proto__', cards }] };
  assert.equal(hydrateFromExplain(two, { shotId: 's09' }).shotId, 's09');
  assert.equal(hydrateFromExplain(two, { shotId: 'nope' }).shotId, 's01', '指定镜头不存在时回落首个镜头');
  assert.deepEqual([...hydrateFromExplain(two).cardsByShot.keys()].sort(), ['__proto__', 's01', 's09'], '按镜头索引的卡片表覆盖全部合法镜头');
  assert.deepEqual(hydrateFromExplain(two).cardsByShot.get('__proto__'), cards, '镜头 ID 为 __proto__ 时必须按自有条目命中');
});

// 极简 DOM 桩：支持 createElement/createElementNS、dataset、style、attributes、focus 与事件派发。
function makeRoot({ mountAll = false } = {}) {
  const doc = { activeElement: null };
  const make = (tag) => ({
    tagName: tag, children: [], className: '', type: '', value: '', src: '', alt: '',
    dataset: {}, style: {}, attrs: {}, listeners: {}, ownText: '', ownerDocument: doc,
    get textContent() { return this.ownText + this.children.map((c) => c.textContent).join(''); },
    set textContent(v) { this.ownText = String(v); this.children = []; },
    append(...nodes) { this.children.push(...nodes); },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    focus() { doc.activeElement = this; },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    dispatch(type, ev = {}) { for (const fn of this.listeners[type] ?? []) fn(ev); },
    querySelectorAll(sel) {
      const out = [], isCls = sel.startsWith('.'), key = isCls ? sel.slice(1) : sel;
      const walk = (n) => { for (const c of n.children) { if (isCls ? String(c.className).split(/\s+/).includes(key) : c.tagName === key) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
  });
  const nodes = new Map();
  const el = (id) => nodes.get(id) ?? (nodes.set(id, Object.assign(make('div'), { id })), nodes.get(id));
  const root = el('workbench-root');
  const map = mountAll ? { '#surface-frames': el('surface-frames'), '#surface-events': el('surface-events'), '#surface-probe': el('surface-probe') } : { '#surface-probe': el('surface-probe') };
  root.querySelector = (s) => map[s] ?? null;
  Object.assign(doc, { getElementById: (id) => (id === 'workbench-root' ? root : null), createElement: make, createElementNS: (_ns, tag) => make(tag) });
  return { doc, root, frames: el('surface-frames'), events: el('surface-events'), probe: el('surface-probe') };
}

function paramInput(probeEl, key) {
  const row = probeEl.querySelectorAll('label').find((label) => label.children[0]?.textContent === key);
  return row?.children[1] ?? null;
}

// 用户在 Surface 3 表单里改参数：走真实控件的 change 事件 → controller.setCardParam 路径。
function editParam(probeEl, key, value) {
  const input = paramInput(probeEl, key);
  assert.ok(input, `probe 表单必须渲染出 ${key} 输入框`);
  input.value = value;
  input.dispatch('change');
}

const camCard = (distance) => ({ as: 'cam', use: 'camera.orbit@1', params: { distance } });
const TWO_SHOT_SPEC = {
  irVersion: '1.0', seed: 1, output: { size: [1280, 720], fps: '24/1', frames: 24 },
  shots: [
    { id: 's01', in: 0, out: 12, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [camCard(4)] },
    { id: 's02', in: 12, out: 24, backend: 'beiming-webgpu', module: 's02.mjs', colorRef: 'srgb', cards: [camCard(5)] },
  ],
};

// 真实内存控制面：工作台经回环 HTTP 建片、水合、提交，再从控制面回读两镜头的 cam.distance。
async function startTwoShotFilm(t) {
  const server = createV4HttpServer({});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const opened = await fetch(`${baseUrl}/v1/films`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'f_two', spec: TWO_SHOT_SPEC }) });
  assert.equal(opened.status, 201);
  const distances = async () => {
    const explain = await (await fetch(`${baseUrl}/v1/films/f_two?view=explain`)).json();
    return Object.fromEntries(explain.shots.map((shot) => [shot.id, shot.cards.find((card) => card.as === 'cam').params.distance]));
  };
  // bootstrap 发的是相对路径：中继到真实控制面（其余选项原样透传）。
  const fetchImpl = (url, init) => fetch(`${baseUrl}${url}`, init);
  return { baseUrl, distances, fetchImpl };
}

async function bootTwoShot(t, search) {
  const { distances, fetchImpl } = await startTwoShotFilm(t);
  const dom = makeRoot();
  withGlobals(t, {
    document: dom.doc,
    location: { search, pathname: '/workbench/', hash: '' },
  });
  const app = await bootstrapBrowserWorkbench({ fetchImpl });
  t.after(() => app?.dispose());
  return { app, dom, distances };
}

test('P1-1 用例 A: ?shot=s02 水合后首个无关镜头 frame.ready 不得劫持目标，提交只写 s02 且 s01 完好', async (t) => {
  const { app, dom, distances } = await bootTwoShot(t, '?film=f_two&shot=s02');
  assert.deepEqual(await distances(), { s01: 4, s02: 5 }, '测试前提：双镜头 cam.distance 分别为 4 / 5');

  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 0, anchorKinds: ['shot-mid'] } });
  assert.equal(paramInput(dom.probe, 'distance')?.value, '5', '表单显示的仍是 s02 的卡片值');
  editParam(dom.probe, 'distance', '6');
  assert.equal((await app.commitProbe()).ok, true);

  assert.deepEqual(await distances(), { s01: 4, s02: 6 }, '用户在 s02 表单里的编辑只能写进 s02，s01 完好');
  assert.equal(app.framesState.selectedShotId, 's02', '显式指定的目标镜头不得被首个无关镜头的 frame.ready 劫持');
  assert.equal(app.probeController.overlay.shotId, 's02');
});

test('P1-1 用例 B: 显式 selectFrame 切到 s01 后 app.cards 与 probe 控件同步换为 s01 卡片，提交只改 s01', async (t) => {
  const { app, dom, distances } = await bootTwoShot(t, '?film=f_two&shot=s02');
  app.selectFrame({ shotId: 's01', frame: 0 });
  assert.deepEqual(app.cards, [camCard(4)], 'app.cards 必须同步切为 s01 卡片');
  assert.equal(app.probeController.cards, app.cards, 'probe 控制器与 app.cards 严格同源');
  assert.equal(paramInput(dom.probe, 'distance')?.value, '4', 'probe 控件必须同步显示 s01 的卡片值');

  editParam(dom.probe, 'distance', '7');
  assert.equal((await app.commitProbe()).ok, true);
  assert.deepEqual(await distances(), { s01: 7, s02: 5 }, '编辑只写 s01，s02 不受影响');

  app.selectFrame({ shotId: 's02', frame: 0 });
  assert.deepEqual(app.cards, [camCard(5)]);
  assert.equal(paramInput(dom.probe, 'distance')?.value, '5', '切回 s02 后控件同步显示 s02 的卡片值');
});

test('P1-1 用例 C: 未显式指定镜头时首帧自动选镜照旧，且 probe 卡片随目标镜头同步切换', async (t) => {
  const { app, dom } = await bootTwoShot(t, '?film=f_two');
  assert.equal(app.framesState.selectedShotId, null, '未显式选镜时保留首帧自动选镜（P1 #4865501487-A/B）');
  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's02', frame: 3, anchorKinds: ['shot-mid'] } });
  assert.equal(app.framesState.selectedShotId, 's02');
  assert.equal(app.probeController.overlay.shotId, 's02');
  assert.deepEqual(app.cards, [camCard(5)], '自动选到 s02 后卡片必须同步为 s02 的，绝不拿 s01 卡片往 s02 写');
  assert.equal(paramInput(dom.probe, 'distance')?.value, '5');
});

test('authToken frame image loader authenticates /v1 artifacts via Bearer + ObjectURL, blocks foreign token leaks, and revokes on dispose', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'beiming-wb-auth-img-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.mkdir(path.join(tmp, 'f_img'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'f_img', 'f0.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const server = createV4HttpServer({ authToken: 'img-secret', artifactsDir: tmp });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const open = await fetch(`${baseUrl}/v1/films`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer img-secret' },
    body: JSON.stringify({ id: 'f_img', spec: TWO_SHOT_SPEC }),
  });
  assert.equal(open.status, 201);
  assert.equal((await fetch(`${baseUrl}/v1/films/f_img/artifacts/f0.png`)).status, 401);

  const fetchedUrls = [], revoked = [];
  class FakeURL extends URL {
    static createObjectURL(b) { return `blob:test/${b.size}`; }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  const dom = makeRoot({ mountAll: true });
  const app = createWorkbenchApp({
    rootEl: dom.root, filmId: 'f_img', baseUrl, token: 'img-secret', URLImpl: FakeURL,
    fetchImpl: (url, init) => { fetchedUrls.push([String(url), init?.headers]); return fetch(url, init); },
  });
  t.after(() => app.dispose());

  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 0, passes: { beauty: '/v1/films/f_img/artifacts/f0.png' } } });
  for (let i = 0; i < 30 && !dom.frames.querySelectorAll('img')[0]?.src.startsWith('blob:'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(dom.frames.querySelectorAll('img')[0]?.src, 'blob:test/8');
  assert.equal(fetchedUrls[0][1]?.authorization, 'Bearer img-secret');

  const foreignImg = dom.doc.createElement('img');
  await app.imageLoader.bindImage(foreignImg, 'https://evil.example/v1/films/f_img/artifacts/f0.png');
  assert.equal(foreignImg.src, 'https://evil.example/v1/films/f_img/artifacts/f0.png');
  assert.equal(fetchedUrls.length, 1);

  app.dispose();
  assert.deepEqual(revoked, ['blob:test/8']);
});

test('telemetry events preserve approval signer input & focus; duplicate ?token= scrubs all; initialSelectedShotId derives initialShotId', async (t) => {
  const dom = makeRoot({ mountAll: true });
  const app = createWorkbenchApp({
    rootEl: dom.root, filmId: 'f_ui', initialSelectedShotId: 's02',
    cardsByShot: new Map([['s01', [camCard(4)]], ['s02', [camCard(5)]]]),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, rev: 2 }) }),
  });
  t.after(() => app.dispose());
  assert.equal(app.probeController.overlay.shotId, 's02');
  assert.equal(paramInput(dom.probe, 'distance')?.value, '5');

  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 4 } });
  assert.deepEqual([app.framesState.selectedShotId, app.framesState.selectedFrame], ['s02', 0]);
  app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's02', frame: 12 } });
  assert.deepEqual([app.framesState.selectedFrame, app.probeController.overlay.frame], [12, 12]);

  app.handleEvent({ seq: 3, type: 'approval.requested', payload: { approvalId: 'apr_1', kind: 'spend', estCostUsd: 1.5 } });
  const signerBefore = dom.frames.querySelectorAll('input').find((el) => el.dataset.approvalId === 'apr_1');
  signerBefore.focus();
  signerBefore.value = 'director-lin';
  signerBefore.dispatch('input');
  app.handleEvent({ seq: 4, type: 'job.state', payload: { jobId: 'j_1', status: 'running' } });
  app.handleEvent({ seq: 5, type: 'farm.slice.progress', payload: { jobId: 'j_1', sliceId: 'sl_1', progress: 0.5 } });
  assert.equal(dom.doc.activeElement, signerBefore, '高频遥测事件不得重建 Surface 1 DOM');
  assert.equal(signerBefore.value, 'director-lin');
  app.handleEvent({ seq: 6, type: 'frame.ready', payload: { shotId: 's02', frame: 18 } });
  const signerAfter = dom.frames.querySelectorAll('input').find((el) => el.dataset.approvalId === 'apr_1');
  assert.deepEqual([signerAfter.value, dom.doc.activeElement], ['director-lin', signerAfter]);

  editParam(dom.probe, 'distance', '6');
  assert.equal(paramInput(dom.probe, 'distance')?.value, '6', '输入变更后不得回弹旧值');
  assert.equal((await app.commitProbe()).ok, true);
  app.selectFrame({ shotId: 's01', frame: 0 });
  assert.equal(paramInput(dom.probe, 'distance')?.value, '4');
  app.selectFrame({ shotId: 's02', frame: 12 });
  assert.equal(paramInput(dom.probe, 'distance')?.value, '6', '切回 s02 后必须显示已提交的新值');

  const seen = [], replaced = [];
  withGlobals(t, {
    document: { getElementById: (id) => (id === 'workbench-root' ? rootStub : null) },
    location: { search: '?film=demo&token=&token=real_tok', pathname: '/workbench/', hash: '' },
    history: { replaceState: (...args) => replaced.push(args) },
  });
  const bootApp = await bootstrapBrowserWorkbench({
    fetchImpl: async (url, init = {}) => {
      seen.push([String(url), init]);
      if (String(url).includes('/events')) return new Promise(() => {});
      return { ok: true, json: async () => ({ ok: true, rev: 1, shots: [{ id: 's01', cards: [] }] }) };
    },
  });
  t.after(() => bootApp?.dispose());
  assert.equal(seen[0][1].headers.authorization, 'Bearer real_tok');
  assert.deepEqual(replaced, [[null, '', '/workbench/?film=demo']]);
});

test('Surface 1 & 3 interactive invariants: bbox2d SVG, A/B wipe, 6-view turntable, lane cleanup, clamped crosshair, probe preview & safe errors', async () => {
  const dom = makeRoot({ mountAll: true });
  const fsState = createFramesState({ filmId: 'f_s1', rev: 1 });
  ingestFrameReady(fsState, {
    shotId: 's01', frame: 0, rev: 1, anchorKinds: ['cut-seam'], passes: { beauty: '/r1.webp' },
    bboxes: [{ id: 'ok', bbox: [10, 20, 80, 40] }, { id: 'bad', bbox: [Infinity, 0, 10, 10] }, { id: 'neg', bbox: [0, -Infinity, 10, 10] }],
  });
  ingestFrameReady(fsState, {
    shotId: 's01', frame: 0, rev: 2, anchorKinds: ['beat'], passes: { beauty: '/r2.webp' },
    bboxes: [{ id: 'ok', bbox: [10, 20, 80, 40] }, { id: 'bad', bbox: [Infinity, 0, 10, 10] }],
  });
  assert.deepEqual([fsState.lanes.cut.length, fsState.lanes.beat.length], [0, 1]);
  assert.equal(buildBboxSvgMarkup([{ id: 'bad', bbox: [Infinity, 0, 10, 10] }, { id: 'ok', bbox: [1, 2, 3, 4] }]).includes('Infinity'), false);

  fsState.activeChannel = 'bbox2d';
  fsState.wipePercent = 35;
  fsState.turntables.set('asset:prop@1', {
    assetRef: 'asset:prop@1', manifoldOk: true, projQaScore: 0.99,
    views: { front: '/tt/front.webp', back: '/tt/back.webp', left: '/tt/left.webp', right: '/tt/right.webp', top: '/tt/top.webp', iso: '/tt/iso.webp' },
  });
  mountFramesSurface(dom.frames, fsState);
  assert.deepEqual([dom.frames.querySelectorAll('svg').length, dom.frames.querySelectorAll('rect').length], [1, 1]);
  assert.equal(dom.frames.querySelectorAll('.wb-stage-img-wipe')[0]?.style.clipPath, 'inset(0 65% 0 0)');
  assert.equal(dom.frames.querySelectorAll('.wb-stage-img-base')[0]?.src, '/r1.webp');
  assert.equal(dom.frames.querySelectorAll('.wb-tt-img')[0]?.src, '/tt/front.webp');
  dom.frames.querySelectorAll('.wb-tt-view').find((b) => b.dataset.view === 'iso').dispatch('click');
  assert.equal(dom.frames.querySelectorAll('.wb-tt-img')[0]?.src, '/tt/iso.webp');

  assert.deepEqual(computeCrosshairCameraDelta({ dx: 96, dy: 54, fovDeg: 300 }), computeCrosshairCameraDelta({ dx: 96, dy: 54, fovDeg: 120 }));
  assert.deepEqual(computeCrosshairCameraDelta({ dx: 96, dy: 54, fovDeg: 2 }), computeCrosshairCameraDelta({ dx: 96, dy: 54, fovDeg: 10 }));

  let failProbe = false, unhandled = 0;
  const onUnhandled = () => { unhandled += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const ctl = createProbeController({
      filmId: 'f_s3', shotId: 's01', baseRev: 1, debounceMs: 0,
      cards: [{ as: 'shk', use: 'camera.shake@1', params: { amp: 0.2 } }, { as: 'cam', use: 'camera.orbit@1', params: { startAzimuthDeg: 0, elevationDeg: 0 } }],
      fetchImpl: async () => (failProbe ? Promise.reject(new Error('PROBE_500_BOOM')) : { ok: true, status: 200, json: async () => ({ ok: true, frameUrl: '/probe_ok.webp' }) }),
    });
    mountProbeSurface(dom.probe, ctl);
    const { applied } = ctl.applyCrosshairDrag({ dx: 96, dy: 0 }, { immediate: true });
    assert.equal(applied.length, 2, 'camera 查找必须跳过 camera.shake 命中 camera.orbit');
    assert.ok(ctl.overlay.ops.every((op) => op.path.startsWith('shots/s01/cards/cam/')));
    ctl.selectShot({ shotId: 's01', frame: 24 });
    assert.deepEqual([ctl.overlay.frame, ctl.overlay.ops.length], [24, 2]);
    await ctl.dispatchProbe();
    mountProbeSurface(dom.probe, ctl);
    assert.equal(dom.probe.querySelectorAll('.wb-probe-img')[0]?.src, '/probe_ok.webp');
    assert.equal(dom.probe.querySelectorAll('.wb-probe-img')[0]?.alt, 'probe s01 f24 rev=1');
    // 同镜切到其他帧时，旧帧 probe 预览不得错标为新帧渲染
    ctl.selectShot({ shotId: 's01', frame: 36 });
    mountProbeSurface(dom.probe, ctl);
    assert.equal(dom.probe.querySelectorAll('.wb-probe-img').length, 0, '同镜切帧后过期 probe 预览不得继续展示');
    // 即使外部残留不同帧的 lastProbe，渲染层同样校验 shotId/frame 一致性
    ctl.stats.lastProbe = { ok: true, status: 200, seq: 9, rev: 1, shotId: 's01', frame: 24, data: { frameUrl: '/stale.webp' } };
    mountProbeSurface(dom.probe, ctl);
    assert.equal(dom.probe.querySelectorAll('.wb-probe-img').length, 0, 'frame 不匹配的 lastProbe 不得渲染');
    // 试渲被服务端拒绝（如渲染未接通的 503）时，页面显示报错原文，不是只留空白
    assert.equal(dom.probe.querySelectorAll('.wb-probe-error').length, 0);
    ctl.stats.lastProbe = { ok: false, status: 503, seq: 10, rev: 1, shotId: 's01', frame: 36, data: { ok: false, error: { code: 'ENV_BACKEND_MISSING', message: '试渲没有可用的实现' } } };
    mountProbeSurface(dom.probe, ctl);
    assert.equal(dom.probe.querySelectorAll('.wb-probe-error')[0]?.textContent, 'probe 503 ENV_BACKEND_MISSING: 试渲没有可用的实现');
    assert.equal(dom.probe.querySelectorAll('.wb-probe-img').length, 0);
    failProbe = true;
    dom.probe.querySelectorAll('.wb-crosshair')[0].dispatch('click', { clientX: 200, clientY: 100 });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled, 0, 'crosshair probe 失败不得触发 unhandledRejection');
    ctl.dispose();
  } finally { process.off('unhandledRejection', onUnhandled); }
});

test('same-shot frame switch preserves baseRev for conflict detection; shared cards commit isolates per shot', async (t) => {
  const dom = makeRoot({ mountAll: true });
  const puts = [];
  const app = createWorkbenchApp({
    rootEl: dom.root, filmId: 'f_iso', initialRev: 1, initialShotId: 's01',
    cards: [camCard(4)],
    fetchImpl: async (_url, init = {}) => {
      const body = JSON.parse(init.body ?? '{}');
      if (init.method === 'PUT') {
        puts.push(body);
        return { ok: true, status: 200, json: async () => ({ ok: true, rev: body.rev + 1 }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });
  t.after(() => app.dispose());

  // 同镜有脏编辑时并发 rev 递增 + 同镜切帧：保留原 baseRev=1，触发 409 重叠冲突检测
  editParam(dom.probe, 'distance', '9');
  assert.equal(app.probeController.overlay.baseRev, 1);
  app.handleEvent({
    seq: 1, type: 'film.rev.bumped',
    payload: { prevRev: 1, rev: 2, ops: [{ op: 'set', path: 'shots/s01/cards/cam/params/distance', value: 8 }] },
  });
  app.selectFrame({ shotId: 's01', frame: 12 });
  assert.deepEqual([app.probeController.overlay.frame, app.probeController.overlay.baseRev, app.probeController.overlay.ops.length], [12, 1, 1]);
  const conflict = await app.commitProbe();
  assert.equal(conflict.ok, false, '保留原 baseRev=1 后必须检出与 rev=2 的重叠冲突');
  assert.equal(conflict.code, 'CONFLICT_REV');
  assert.equal(puts.length, 0);

  // 丢弃脏编辑后同镜切帧，baseRev 同步推进到最新 rev=2
  app.probeController.resetOverlay();
  app.selectFrame({ shotId: 's01', frame: 18 });
  assert.equal(app.probeController.overlay.baseRev, 2);

  // 共享 cards 模式下提交 s01 更改不得污染 s02 初始值，切回 s01 保留已提交值
  editParam(dom.probe, 'distance', '7');
  assert.equal((await app.commitProbe()).ok, true);
  app.selectFrame({ shotId: 's02', frame: 0 });
  assert.equal(paramInput(dom.probe, 'distance')?.value, '4', '提交 s01 后切到 s02 必须保持共享初始值 4');
  app.selectFrame({ shotId: 's01', frame: 18 });
  assert.equal(paramInput(dom.probe, 'distance')?.value, '7', '切回 s01 后保留已提交值 7');
});

test('PR136-P1-4: resolveProtectedUrl 同源统一解析相对/带空白/绝对路径并阻断外域与协议相对 URL Bearer 泄漏', async (t) => {
  const apiBase = 'http://127.0.0.1:4321';
  const fetched = [];
  let seq = 0;
  const revoked = [];
  class FakeURL extends URL {
    static createObjectURL() { seq += 1; return `blob:p1-4/${seq}`; }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  const loader = createAuthImageLoader({
    token: 'tok-p1-4',
    baseUrl: `${apiBase}/`,
    URLImpl: FakeURL,
    fetchImpl: async (url, init = {}) => {
      fetched.push([String(url), init.headers?.authorization]);
      return { ok: true, blob: async () => new Blob([url]) };
    },
  });
  t.after(() => loader.dispose());

  // 1) 绝对同源 URL 带 Bearer 请求规范化 parsed.href
  const imgAbs = { src: '', dataset: {} };
  await loader.bindImage(imgAbs, `${apiBase}/v1/films/f1/artifacts/abs.png`);
  assert.equal(imgAbs.src, 'blob:p1-4/1');
  assert.deepEqual(fetched[0], [`${apiBase}/v1/films/f1/artifacts/abs.png`, 'Bearer tok-p1-4']);

  // 2) 无前导斜杠相对路径、./ 相对路径、带前导空白路径均解析为 apiBase 绝对同源 URL，绝不传未拼接相对串
  for (const [raw, expectedUrl] of [
    ['v1/films/f1/artifacts/rel1.png', `${apiBase}/v1/films/f1/artifacts/rel1.png`],
    ['./v1/films/f1/artifacts/rel2.png', `${apiBase}/v1/films/f1/artifacts/rel2.png`],
    [' /v1/films/f1/artifacts/rel3.png ', `${apiBase}/v1/films/f1/artifacts/rel3.png`],
  ]) {
    const img = { src: '', dataset: {} };
    await loader.bindImage(img, raw);
    assert.ok(img.src.startsWith('blob:p1-4/'), `${raw} 必须通过受保护加载生成 ObjectURL`);
    assert.deepEqual(fetched.at(-1), [expectedUrl, 'Bearer tok-p1-4'], `${raw} 必须解析并请求同源绝对 URL`);
  }
  const countAfterProtected = fetched.length;
  assert.equal(countAfterProtected, 4);

  // 3) 跨源/外域及协议相对 URL 绝不触发带 Bearer 的 fetchImpl（删除 parsed.origin === apiOrigin 检查必红）
  for (const evil of [
    'https://evil.example/v1/films/f1/artifacts/f0.png',
    '//evil.example/v1/films/f1/artifacts/f0.png',
  ]) {
    const img = { src: '', dataset: {} };
    await loader.bindImage(img, evil);
    assert.equal(img.src, evil);
  }
  assert.equal(fetched.length, countAfterProtected, '外域与协议相对 URL 不得触发带 Bearer 的 fetchImpl');
});

test('PR136-P1-6: createAuthImageLoader 按 maxCacheEntries 执行 LRU 淘汰并调用 revokeObjectURL', async (t) => {
  const apiBase = 'http://127.0.0.1:4321';
  let created = 0;
  const createdUrls = [];
  const revokedUrls = [];
  class FakeURL extends URL {
    static createObjectURL() {
      created += 1;
      const u = `blob:lru/${created}`;
      createdUrls.push(u);
      return u;
    }
    static revokeObjectURL(u) { revokedUrls.push(u); }
  }
  const loader = createAuthImageLoader({
    token: 'tok-lru',
    baseUrl: apiBase,
    URLImpl: FakeURL,
    maxCacheEntries: 3,
    fetchImpl: async (url) => ({ ok: true, blob: async () => new Blob([url]) }),
  });
  t.after(() => loader.dispose());

  // 绑定 3 张图：f1(blob:lru/1), f2(blob:lru/2), f3(blob:lru/3)
  for (const name of ['f1.png', 'f2.png', 'f3.png']) {
    await loader.bindImage({ src: '', dataset: {} }, `/v1/films/f1/artifacts/${name}`);
  }
  assert.equal(loader.cache.size, 3);
  assert.equal(created, 3);
  assert.deepEqual(revokedUrls, []);

  // 命中 f1 刷新其 LRU 顺序 -> 当前最久未使用顺序变为 f2, f3, f1
  const hitImg = { src: '', dataset: {} };
  await loader.bindImage(hitImg, '/v1/films/f1/artifacts/f1.png');
  assert.equal(hitImg.src, 'blob:lru/1');
  assert.equal(created, 3, '缓存命中不得重复创建 ObjectURL');

  // 继续绑定 f4、f5 -> 精确淘汰最久未使用的 f2(blob:lru/2) 与 f3(blob:lru/3)，保留 f1/f4/f5
  await loader.bindImage({ src: '', dataset: {} }, '/v1/films/f1/artifacts/f4.png');
  await loader.bindImage({ src: '', dataset: {} }, '/v1/films/f1/artifacts/f5.png');
  assert.equal(loader.cache.size, 3);
  assert.equal(created, 5);
  assert.deepEqual(revokedUrls, ['blob:lru/2', 'blob:lru/3'], '超出上限必须按 LRU 顺序精确回收最早的 2 个 ObjectURL');
  assert.equal(loader.cache.has(`${apiBase}/v1/films/f1/artifacts/f1.png`), true, '命中刷新 LRU 的 f1 必须保留');
});

test('EXP-PR241-P2-1: 首帧自动试渲期间 SSE 回放同帧不中止、异帧重派发、手动切帧仍中止且完成后不重渲', async (t) => {
  const makeApp = (extra = {}) => {
    const probes = [];
    const dom = makeRoot({ mountAll: true });
    const app = createWorkbenchApp({
      rootEl: dom.root, filmId: 'f_auto', initialRev: 1, initialShotId: 's01', ...extra,
      fetchImpl: (url, init = {}) => {
        if (!String(url).includes('/probe')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
        const body = JSON.parse(init.body ?? '{}');
        let resolve;
        const promise = new Promise((r, rej) => {
          resolve = () => r({ ok: true, status: 200, json: async () => ({ ok: true, frameUrl: `/p_${body.shotId}_${body.frame}.webp` }) });
          init.signal?.addEventListener('abort', () => rej(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        });
        probes.push({ body, signal: init.signal, resolve });
        return promise;
      },
    });
    t.after(() => app.dispose());
    return { app, probes };
  };

  // (a) 同 shot/frame SSE 回放：保留在途 auto-probe 并正常落帧
  const same = makeApp();
  const pSame = same.app.probeController.dispatchProbe({ auto: true });
  assert.equal(same.app.probeController.stats.autoProbing, true);
  same.app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 0 } });
  assert.equal(same.app.probeController.stats.probeAbortedCount, 0);
  assert.equal(same.probes.length, 1);
  assert.equal(same.probes[0].signal.aborted, false);
  same.probes[0].resolve();
  const rSame = await pSame;
  assert.equal(rSame.ok, true);
  assert.equal(same.app.probeController.stats.autoProbing, false);
  assert.equal(same.app.probeController.stats.lastProbe?.frame, 0);

  // (c1) auto-probe 完成后再收到 frame.ready 不得额外重渲
  same.app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's02', frame: 12 } });
  assert.equal(same.probes.length, 1);

  // (b) 异 shot/frame SSE 回放：中止旧 auto-probe 并自动补发新帧 auto-probe
  const diff = makeApp();
  const pOld = diff.app.probeController.dispatchProbe({ auto: true });
  diff.app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's02', frame: 24 } });
  assert.equal(diff.app.probeController.stats.probeAbortedCount, 1);
  assert.equal(diff.probes[0].signal.aborted, true);
  assert.equal((await pOld).aborted, true);
  assert.equal(diff.probes.length, 2);
  assert.equal(diff.probes[1].body.shotId, 's02');
  assert.equal(diff.probes[1].body.frame, 24);
  diff.probes[1].resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(diff.app.probeController.stats.lastProbe?.shotId, 's02');
  assert.equal(diff.app.probeController.stats.lastProbe?.frame, 24);
  assert.equal(diff.app.probeController.stats.autoProbing, false);

  // (b2) 首帧 auto-probe 期间先收到 film.rev.bumped 再收到同 shot/frame 的 frame.ready：旧 rev 中止后必须按新 rev 补发 auto-probe
  const revBumped = makeApp();
  const pOldRev = revBumped.app.probeController.dispatchProbe({ auto: true });
  revBumped.app.handleEvent({ seq: 1, type: 'film.rev.bumped', payload: { rev: 3 } });
  revBumped.app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's01', frame: 0 } });
  assert.equal((await pOldRev).aborted, true);
  assert.equal(revBumped.probes.length, 2);
  assert.equal(revBumped.probes[1].body.baseRev, 3);
  revBumped.probes[1].resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(revBumped.app.probeController.stats.lastProbe?.rev, 3);
  assert.equal(revBumped.app.probeController.stats.autoProbing, false);

  // (b3) 已锁定选中（selectionBefore === selectionAfter）时遇到 film.rev.bumped + frame.ready：同样中止旧 rev 并按新 rev 补发
  const lockedRev = makeApp({ initialSelectedShotId: 's01' });
  const pLockedOld = lockedRev.app.probeController.dispatchProbe({ auto: true });
  lockedRev.app.handleEvent({ seq: 1, type: 'film.rev.bumped', payload: { rev: 4 } });
  lockedRev.app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's01', frame: 0 } });
  assert.equal((await pLockedOld).aborted, true);
  assert.equal(lockedRev.probes.length, 2);
  assert.equal(lockedRev.probes[1].body.baseRev, 4);
  lockedRev.probes[1].resolve();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(lockedRev.app.probeController.stats.lastProbe?.rev, 4);
  assert.equal(lockedRev.app.probeController.stats.autoProbing, false);

  // (c2) 手动 selectFrame 或非 auto probe 仍干净中止在途请求
  const manual = makeApp();
  const pAuto = manual.app.probeController.dispatchProbe({ auto: true });
  manual.app.selectFrame({ shotId: 's01', frame: 6 });
  assert.equal(manual.probes[0].signal.aborted, true);
  assert.equal((await pAuto).aborted, true);
  const pMan = manual.app.probeController.dispatchProbe({ auto: false });
  assert.equal(manual.app.probeController.stats.autoProbing, false);
  manual.app.probeController.selectShot({ shotId: 's01', frame: 6, preserveInFlight: false });
  assert.equal(manual.probes[1].signal.aborted, true);
  assert.equal((await pMan).aborted, true);
});

test('PR290-P1-1: 工作台把 baseUrl 交给分轨混音器——同源 /v1/ 分轨带 Bearer，外站分轨不带任何 headers', async (t) => {
  const apiBase = 'http://127.0.0.1:4321';
  const fetches = [];
  const app = createWorkbenchApp({
    rootEl: makeRoot().root, filmId: 'f_stems', baseUrl: `${apiBase}/`, token: 'tok_stems',
    fetchImpl: async (url, init) => {
      fetches.push([url, init]);
      return { ok: true, status: 200, async arrayBuffer() { return new ArrayBuffer(0); } };
    },
  });
  t.after(() => app.dispose());
  app.handleEvent({ seq: 1, type: 'audio.stems.ready', payload: { rev: 1, stems: { vo: '/v1/films/f1/stems/vo.wav', music: '//evil.example/steal.wav' } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    fetches.map(([url, init]) => [url, init?.headers === undefined ? undefined : { headers: init.headers }]),
    [
      [`${apiBase}/v1/films/f1/stems/vo.wav`, { headers: { authorization: 'Bearer tok_stems' } }],
      ['//evil.example/steal.wav', undefined],
    ],
  );
  assert.ok(fetches.every(([, init]) => init?.signal instanceof globalThis.AbortSignal));
});

test('PR290-P1-2: 分轨加载经 audio.stems.ready 触发而同步失败时，handleEvent 不留下 unhandledRejection', async (t) => {
  // fetchImpl: undefined 走的是默认参数 globalThis.fetch，置空后与 null 同为「取不到 fetch」。
  const savedFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', { value: undefined, configurable: true, writable: true });
  t.after(() => { if (savedFetch) Object.defineProperty(globalThis, 'fetch', savedFetch); else delete globalThis.fetch; });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const event = { seq: 1, type: 'audio.stems.ready', payload: { rev: 1, stems: { vo: '/v1/films/f1/stems/vo.wav', music: '/v1/films/f1/stems/music.wav' } } };
  const tracks = [];
  for (const fetchImpl of [null, undefined, () => { throw new Error('sync boom'); }]) {
    const app = createWorkbenchApp({ rootEl: makeRoot().root, filmId: 'f_stems', fetchImpl });
    app.handleEvent(event);
    tracks.push(...['vo', 'music'].map((name) => app.audioMixer.getSnapshot().tracks.find((track) => track.name === name)));
    app.dispose();
  }
  // 混音器自己也结不清的回执（异常对象的 message 一读就抛，catch 里记错误态时二次抛出）同样要由调用处接住。
  const hostile = createWorkbenchApp({
    rootEl: makeRoot().root, filmId: 'f_stems',
    fetchImpl: () => Promise.reject({ get message() { throw new Error('getter boom'); } }),
  });
  t.after(() => hostile.dispose());
  hostile.handleEvent(event);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, [], '分轨加载失败的回执必须在调用处接住');
  assert.deepEqual([...new Set(tracks.map((track) => track.status))], ['error'], '失败原文记在轨上');
  assert.deepEqual([...new Set(tracks.map((track) => track.error))].sort(), ['fetch unavailable', 'sync boom']);
});

test('PR290-P1-3 Non-Mutating Auto-Probe Re-Anchor：锁定非首镜头时遇 rev 变更，auto-probe 重锚到同一帧的新 rev，不篡改选中帧', (t) => {
  const probes = [];
  const app = createWorkbenchApp({
    rootEl: makeRoot({ mountAll: true }).root, filmId: 'f_reanchor', initialRev: 1,
    initialShotId: 's02', initialSelectedShotId: 's02', shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: (url, init = {}) => {
      if (!String(url).includes('/probe')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        probes.push({ body: JSON.parse(init.body), signal: init.signal, resolve: () => resolve({ ok: true, status: 200, json: async () => ({ ok: true }) }) });
      });
    },
  });
  // 断言全部同步得出；收尾把在途试渲都结算掉，回归时用例不会挂在永不回包的请求上。
  t.after(() => { for (const probe of probes) probe.resolve(); app.dispose(); });
  const target = (probe) => [probe.body.shotId, probe.body.frame, probe.body.baseRev];

  app.probeController.dispatchProbe({ auto: true });
  assert.deepEqual(target(probes[0]), ['s02', 24, 1], '打开页面先渲锁定镜头的首帧 s02:24');
  app.handleEvent({ seq: 1, type: 'film.rev.bumped', payload: { rev: 4 } });
  app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's01', frame: 0, rev: 4 } });

  // (a) 旧 rev 的 auto-probe 被中止，按 s02:24@rev4 重发，而不是未选帧的占位帧 s02:0
  assert.equal(probes[0].signal.aborted, true);
  assert.deepEqual(probes.map(target), [['s02', 24, 1], ['s02', 24, 4]]);
  // (b) 别的镜头来了帧不等于人选了帧：未选帧状态原样保留
  assert.deepEqual(
    [app.framesState.selectedShotId, app.framesState.selectedFrame, app.framesState.hasSelectedFrame],
    ['s02', 0, false],
  );
  // (c) s02 自己的真实帧到了：照常选中，不被上一步锁死在镜头范围外的帧 0
  app.handleEvent({ seq: 3, type: 'frame.ready', payload: { shotId: 's02', frame: 30, rev: 4 } });
  assert.deepEqual(
    [app.framesState.selectedShotId, app.framesState.selectedFrame, app.framesState.hasSelectedFrame],
    ['s02', 30, true],
  );
  assert.deepEqual(target(probes.at(-1)), ['s02', 30, 4], '试渲目标跟着选中的 s02:30 走');
});
