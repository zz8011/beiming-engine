// SPDX-License-Identifier: MIT
// 整片时间条的数据部分：帧号换算、连续换帧、小图排队。纯内存，不碰页面。

import test from 'node:test';
import assert from 'node:assert/strict';
import { mountStripSurface } from './surface-strip-view.mjs';
import {
  SCRUB_MAX_WIDTH, THUMB_WIDTH, cellFrames, createScrubber, createThumbLoader, filmSpan, frameAtRatio, parseFps, playFrameAt, shotAt,
} from './surface-strip.mjs';

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const span = filmSpan(new Map([['s02', [24, 48]], ['s01', [0, 24]]]));

test('帧率：数和 "24/1" 这种分数都认，读不出来就是 null', () => {
  assert.equal(parseFps('24/1'), 24);
  assert.equal(parseFps(25), 25);
  assert.ok(Math.abs(parseFps('30000/1001') - 29.97) < 0.01);
  for (const bad of ['', 'abc', 0, '0/1', '24/0', null, undefined, '-24']) assert.equal(parseFps(bad), null, String(bad));
});

test('整片范围：镜头按起点排好；帧号、横向位置、格子三者互相换算', () => {
  assert.deepEqual(span, { shots: [{ id: 's01', start: 0, end: 24 }, { id: 's02', start: 24, end: 48 }], lo: 0, hi: 48 });
  assert.equal(filmSpan(new Map()), null);
  assert.equal(filmSpan(new Map([['s01', [5, 5]], ['s02', ['a', 3]]])), null, '形状不对的镜头不要');
  assert.equal(shotAt(span, 23).id, 's01');
  assert.equal(shotAt(span, 24).id, 's02');
  assert.equal(shotAt(filmSpan(new Map([['a', [0, 10]], ['b', [20, 30]]])), 15).id, 'a', '落在空档里归前一个镜头');
  assert.equal(frameAtRatio(span, 0), 0);
  assert.equal(frameAtRatio(span, 0.5), 24);
  assert.equal(frameAtRatio(span, 1), 47, '最右边是最后一帧，不越界');
  assert.equal(frameAtRatio(span, -3), 0);
  assert.equal(frameAtRatio(span, 9), 47);
  assert.deepEqual(cellFrames(span, 4), [0, 12, 24, 36]);
  assert.equal(cellFrames(span, 16).join(','), '0,3,6,9,12,15,18,21,24,27,30,33,36,39,42,45');
  assert.equal(cellFrames(span, 500).length, 48, '帧数比格数少时一帧一格');
  assert.deepEqual(cellFrames(span, 0), [0]);
});

test('播放到哪一帧：按真实时间走，到头回到这一段的开头', () => {
  assert.equal(playFrameAt({ from: 0, lo: 0, hi: 48, fps: 24, elapsedMs: 0 }), 0);
  assert.equal(playFrameAt({ from: 0, lo: 0, hi: 48, fps: 24, elapsedMs: 1000 }), 24);
  assert.equal(playFrameAt({ from: 46, lo: 0, hi: 48, fps: 24, elapsedMs: 125 }), 1, '过了最后一帧从头再来');
  assert.equal(playFrameAt({ from: 46, lo: 24, hi: 48, fps: 24, elapsedMs: 125 }), 25, '只在这一段里循环');
});

test('连续换帧·拖动：一次只渲一帧，渲的时候又挪了几次，只渲最后停的那一帧', async () => {
  const shown = [];
  let release;
  let idle = 0;
  const scrubber = createScrubber({ show: (frame) => { shown.push(frame); return new Promise((resolve) => { release = resolve; }); }, onIdle: () => { idle += 1; } });
  scrubber.seek(1);
  scrubber.seek(2);
  scrubber.seek(3);
  await tick();
  assert.deepEqual(shown, [1], '上一帧还没渲完，不发下一帧');
  assert.equal(scrubber.busy, true);
  release(true);
  await tick();
  assert.deepEqual(shown, [1, 3], '中间的第 2 帧直接跳过');
  release(true);
  await tick();
  assert.equal(scrubber.busy, false);
  assert.equal(idle, 1);
});

test('连续换帧·播放：渲不过来就跳帧、不拖慢；渲得快就等到下一帧的时刻；一帧没出来就停', async () => {
  // 渲一帧要 100 毫秒（24 帧每秒时两帧多一点）：应该跳着放，而不是一帧一帧慢放。
  let clock = 0;
  const slow = [];
  const slowPlayer = createScrubber({
    now: () => clock,
    show: async (frame) => { slow.push(frame); clock += 100; return slow.length < 5; },
  });
  slowPlayer.play({ from: 0, lo: 0, hi: 48, fps: 24 });
  assert.equal(slowPlayer.playing, true);
  for (let i = 0; i < 20 && slowPlayer.busy; i += 1) await tick();
  assert.deepEqual(slow, [0, 2, 4, 7, 9], '第 n 次渲的是 n×100 毫秒那一刻的帧');
  assert.equal(slowPlayer.playing, false, '有一帧没出来，播放停下');

  // 渲得比帧率快：每一帧都放到，中间等到下一帧的时刻。
  clock = 0;
  const fast = [];
  const waits = [];
  const fastPlayer = createScrubber({
    now: () => clock,
    wait: async (ms) => { waits.push(Math.round(ms)); clock += ms; },
    show: async (frame) => { fast.push(frame); if (fast.length === 4) fastPlayer.stop(); return true; },
  });
  fastPlayer.play({ from: 46, lo: 0, hi: 48, fps: 24 });
  for (let i = 0; i < 40 && fastPlayer.busy; i += 1) await tick();
  assert.deepEqual(fast, [46, 47, 0, 1], '一帧不落，到头从头再来');
  assert.deepEqual(waits, [42, 42, 42], '每次等到下一帧的时刻');
});

function thumbServer({ failAt = null } = {}) {
  const calls = [];
  const pending = [];
  const fetchImpl = (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: init.headers });
    return new Promise((resolve, reject) => {
      const entry = { frame: body.frame, done: false };
      entry.answer = () => { entry.done = true; resolve(body.frame === failAt ? { ok: false, status: 503 } : { ok: true, json: async () => ({ preview: { dataUrl: `data:r${body.baseRev}f${body.frame}` } }) }); };
      init.signal?.addEventListener('abort', () => { entry.done = true; reject(new DOMException('aborted', 'AbortError')); });
      pending.push(entry);
    });
  };
  return { calls, pending, fetchImpl, answerNext: async () => { pending.find((e) => !e.done)?.answer(); await tick(); await tick(); } };
}
const CELLS = [{ shotId: 's01', frame: 0 }, { shotId: 's01', frame: 12 }, { shotId: 's02', frame: 24 }];

test('小图：按格子顺序一次只要一张，要的是已提交版本的小尺寸画面', async () => {
  const server = thumbServer();
  let changed = 0;
  const loader = createThumbLoader({ filmId: 'f1', baseUrl: 'http://h', token: 'tok', fetchImpl: server.fetchImpl, onChange: () => { changed += 1; } });
  loader.set(3, CELLS);
  assert.equal(loader.hasWork, true);
  loader.resume();
  await tick();
  assert.equal(server.calls.length, 1, '一次只要一张');
  assert.equal(server.calls[0].url, 'http://h/v1/films/f1/probe');
  assert.equal(server.calls[0].headers.authorization, 'Bearer tok');
  assert.deepEqual(server.calls[0].body, { filmId: 'f1', baseRev: 3, shotId: 's01', frame: 0, tier: 'proxy', maxWidth: THUMB_WIDTH, ops: [] });
  assert.ok(THUMB_WIDTH < SCRUB_MAX_WIDTH);
  await server.answerNext();
  await server.answerNext();
  await server.answerNext();
  assert.deepEqual(server.calls.map((c) => c.body.frame), [0, 12, 24]);
  assert.deepEqual(loader.get(12), { url: 'data:r3f12', rev: 3, stale: false });
  assert.equal(changed, 3);
  assert.equal(loader.hasWork, false);
  assert.equal(loader.running, false);
});

test('小图：让路时正在要的那张也不要了，不算失败，接着补时还从它开始', async () => {
  const server = thumbServer();
  const loader = createThumbLoader({ filmId: 'f1', fetchImpl: server.fetchImpl });
  loader.set(1, CELLS);
  loader.resume();
  await tick();
  loader.stop();
  await tick();
  assert.equal(server.pending[0].done, true, '在途的那张被叫停');
  assert.equal(loader.get(0), null);
  assert.equal(loader.hasWork, true, '被叫停不算失败');
  await tick();
  assert.equal(server.calls.length, 1, '让路期间不再发请求');
  loader.resume();
  await tick();
  assert.equal(server.calls.length, 2);
  assert.equal(server.calls[1].body.frame, 0, '还从被掐断的那张开始');
});

test('小图：有一张没要到就不往下要了（后台不带渲染时不连着发注定失败的请求），说了再试才接着要', async () => {
  const server = thumbServer({ failAt: 12 });
  const loader = createThumbLoader({ filmId: 'f1', fetchImpl: server.fetchImpl });
  loader.set(1, CELLS);
  loader.resume();
  await tick();
  await server.answerNext();
  await server.answerNext();
  assert.deepEqual(server.calls.map((c) => c.body.frame), [0, 12]);
  assert.equal(loader.hasWork, false, '没要到之后算没有要补的');
  loader.resume();
  await tick();
  assert.equal(server.calls.length, 2, '没人说再试之前不再要');
  loader.retry();
  assert.equal(loader.hasWork, true);
  loader.resume();
  await tick();
  assert.equal(server.calls.length, 3);
});

test('小图：版本变了，旧图先留着并标成旧的；新版本的要到之后换掉', async () => {
  const server = thumbServer();
  const loader = createThumbLoader({ filmId: 'f1', fetchImpl: server.fetchImpl });
  loader.set(1, CELLS.slice(0, 1));
  loader.resume();
  await tick();
  await server.answerNext();
  assert.deepEqual(loader.get(0), { url: 'data:r1f0', rev: 1, stale: false });
  loader.set(2, CELLS.slice(0, 1));
  assert.deepEqual(loader.get(0), { url: 'data:r1f0', rev: 1, stale: true });
  assert.equal(loader.hasWork, true);
  loader.resume();
  await tick();
  await server.answerNext();
  assert.deepEqual(loader.get(0), { url: 'data:r2f0', rev: 2, stale: false });
});

test('小图：跨版本返回相同受保护 URL 时，get(frame) 仍准确暴露实际缓存版本 rev', async () => {
  const stableUrl = '/v1/films/f1/artifacts/s01_0000.png';
  const loader = createThumbLoader({
    filmId: 'f1',
    fetchImpl: async () => ({ ok: true, json: async () => ({ preview: { frameUrl: stableUrl } }) }),
  });
  loader.set(1, CELLS.slice(0, 1));
  loader.resume();
  await tick();
  assert.deepEqual(loader.get(0), { url: stableUrl, rev: 1, stale: false });
  loader.set(2, CELLS.slice(0, 1));
  assert.deepEqual(loader.get(0), { url: stableUrl, rev: 1, stale: true }, '新版本尚未取回前，rev 保持旧图版本 1');
  loader.resume();
  await tick();
  assert.deepEqual(loader.get(0), { url: stableUrl, rev: 2, stale: false }, '新版本取回后即使 URL 不变，rev 也更新为 2');
});

test('P1-3: createScrubber.dispose() 取消帧间等待定时器且不再触发 onIdle；createThumbLoader.dispose() 后不再续发', async () => {
  const shown = [];
  let idleCalls = 0;
  const scrubber = createScrubber({
    show: async (frame) => { shown.push(frame); return true; },
    onIdle: () => { idleCalls += 1; },
  });
  scrubber.play({ from: 0, lo: 0, hi: 24, fps: 24 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(shown.length, 1);
  scrubber.dispose();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(idleCalls, 0, 'dispose 后帧间等待结束不得再回调 onIdle');
  assert.equal(shown.length, 1, 'dispose 后不得继续渲染后续帧');

  const server = thumbServer();
  const loader = createThumbLoader({ filmId: 'f1', fetchImpl: server.fetchImpl });
  loader.set(1, CELLS);
  loader.dispose();
  loader.retry();
  loader.resume();
  await tick();
  assert.equal(server.calls.length, 0, 'dispose 后 thumbLoader 不得再发任何试渲请求');
});

test('EXP-PR241-P2-3: 触控轻点在 pointerup 换帧不调 setPointerCapture；触控拖动与鼠标按下照常捕获', () => {
  const captures = [];
  const makeEl = (tag) => {
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(), className: '', textContent: '', hidden: false, style: {}, dataset: {},
      children: [], clientWidth: 480,
      setAttribute() {}, getAttribute() { return null; },
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener(type, fn) { const arr = listeners.get(type); if (arr) listeners.set(type, arr.filter((f) => f !== fn)); },
      emit(type, ev) { for (const fn of listeners.get(type) ?? []) fn({ type, ...ev }); },
      getBoundingClientRect() { return { left: 0, width: 480, height: 48 }; },
      setPointerCapture(id) { captures.push(id); },
    };
    return node;
  };
  const seeks = [];
  const ctrl = {
    overlay: { shotId: 's01', frame: 0, baseRev: 1, ops: [], maxWidth: 640 },
    stats: { lastProbe: null, pending: false, probing: false },
    selectShot({ frame }) { this.overlay.frame = frame; },
    dispatchProbe() { seeks.push(this.overlay.frame); return Promise.resolve({ ok: true }); },
  };
  const strip = mountStripSurface({ createElement: makeEl }, ctrl, { span });
  const track = strip.el.children[1];

  // (a) 触控轻点（pointerdown -> pointerup，未超拖动阈值）：换帧且不调用 setPointerCapture
  track.emit('pointerdown', { pointerType: 'touch', pointerId: 11, button: 0, clientX: 240 });
  track.emit('pointerup', { pointerType: 'touch', pointerId: 11, button: 0, clientX: 242 });
  assert.equal(seeks.at(-1), 24);
  assert.deepEqual(captures, [], 'pointerup 轻点严禁调用 setPointerCapture');

  // (b) 触控拖动（pointerdown -> pointermove 超阈值）与鼠标按下：正常调用 setPointerCapture
  track.emit('pointerdown', { pointerType: 'touch', pointerId: 22, button: 0, clientX: 100 });
  track.emit('pointermove', { pointerType: 'touch', pointerId: 22, button: 0, clientX: 120 });
  track.emit('pointerup', { pointerType: 'touch', pointerId: 22, button: 0, clientX: 120 });
  track.emit('pointerdown', { pointerType: 'mouse', pointerId: 33, button: 0, clientX: 300 });
  assert.deepEqual(captures, [22, 33]);
  strip.dispose();
});
