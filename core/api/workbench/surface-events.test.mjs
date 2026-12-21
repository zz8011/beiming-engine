// SPDX-License-Identifier: MIT
// Pure in-memory regression tests for Surface 2 receipt formatting and SSE cursor handling.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createShotRenderReceipt } from '../../backends/webgpu/receipt.mjs';
import { AUDIO_STEM_TRACKS, connectEventsStream, createStemAudioMixer, formatReceiptBreakdown } from './surface-events.mjs';

function createStubEventSource() {
  let lastInstance = null;
  class StubEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.listeners = new Map();
      this.closed = false;
      lastInstance = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    emit(type, event) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn(event);
      }
    }
    close() {
      this.closed = true;
    }
  }
  return {
    StubEventSource,
    getLastInstance: () => lastInstance,
  };
}

test('formatReceiptBreakdown reads shot-render-receipt/1.0 producer fields and preserves legacy aliases', () => {
  const receipt = createShotRenderReceipt({
    jobId: 'job_webgpu_01',
    shotId: 's04',
    frame: 24,
    backendId: 'beiming-webgpu',
    gpuPassesMs: { geometry: 3, shading: 7 },
    timingMs: { wallTotalMs: 12 },
    gpuCounters: { vramPeakMB: 512 },
    cache: { stateKeyHit: true },
  });

  const formatted = formatReceiptBreakdown(receipt);
  assert.equal(formatted.backend, receipt.backendId);
  assert.deepEqual(formatted.frameRange, [receipt.frame, receipt.frame]);
  assert.equal(formatted.receiptId, receipt.jobId);
  assert.equal(formatted.shotId, 's04');
  assert.equal(formatted.gpuTotalMs, 10);
  assert.equal(formatted.wallTotalMs, 12);
  assert.equal(formatted.vramPeakMB, 512);
  assert.equal(formatted.stateKeyHit, true);

  const legacy = formatReceiptBreakdown({
    receiptId: 'rcpt_legacy_9',
    shotId: 's02',
    frameRange: [10, 20],
    backend: 'legacy-webgl',
    gpuPassesMs: { shading: 5 },
  });
  assert.equal(legacy.receiptId, 'rcpt_legacy_9');
  assert.deepEqual(legacy.frameRange, [10, 20]);
  assert.equal(legacy.backend, 'legacy-webgl');
});

test('connectEventsStream handles empty lastEventId, null ids, zero seq, and valid lastEventId priority', () => {
  const { StubEventSource, getLastInstance } = createStubEventSource();
  const events = [];
  const stream = connectEventsStream({
    baseUrl: 'http://127.0.0.1:8787',
    filmId: 'demo',
    since: 10,
    EventSourceImpl: StubEventSource,
    onEvent: (ev) => events.push(ev),
  });
  const source = getLastInstance();

  source.emit('message', {
    lastEventId: '',
    data: '{"seq":42,"type":"frame.ready","payload":{}}',
  });
  assert.equal(events.at(-1).seq, 42);
  assert.equal(stream.getLastEventId(), 42);

  // Separate stream at since=10 to verify cursor stays 10 when id is null and lastEventId is empty.
  const { StubEventSource: Stub2, getLastInstance: getLast2 } = createStubEventSource();
  const events2 = [];
  const stream2 = connectEventsStream({
    baseUrl: 'http://127.0.0.1:8787',
    filmId: 'demo',
    since: 10,
    EventSourceImpl: Stub2,
    onEvent: (ev) => events2.push(ev),
  });
  const source2 = getLast2();

  source2.emit('message', {
    lastEventId: '',
    data: '{"id":null,"type":"heartbeat","payload":{}}',
  });
  assert.equal(events2.at(-1).seq, 10);
  assert.equal(stream2.getLastEventId(), 10);

  source2.emit('message', {
    lastEventId: '   ',
    data: '{"seq":15,"type":"frame.ready","payload":{}}',
  });
  assert.equal(events2.at(-1).seq, 15);
  assert.equal(stream2.getLastEventId(), 15);

  source2.emit('message', {
    lastEventId: '55',
    data: '{"seq":42,"type":"frame.ready","payload":{}}',
  });
  assert.equal(events2.at(-1).seq, 55);
  assert.equal(stream2.getLastEventId(), 55);

  // Explicit zero seq values ('0' and 0) still parse as 0 rather than falling back.
  const { StubEventSource: Stub3, getLastInstance: getLast3 } = createStubEventSource();
  const events3 = [];
  const stream3 = connectEventsStream({
    baseUrl: 'http://127.0.0.1:8787',
    filmId: 'demo',
    since: 0,
    EventSourceImpl: Stub3,
    onEvent: (ev) => events3.push(ev),
  });
  const source3 = getLast3();

  source3.emit('message', {
    lastEventId: '0',
    data: '{"seq":42,"type":"frame.ready","payload":{}}',
  });
  assert.equal(events3.at(-1).seq, 0);
  assert.equal(stream3.getLastEventId(), 0);

  source3.emit('message', {
    lastEventId: '',
    data: '{"seq":0,"type":"frame.ready","payload":{}}',
  });
  assert.equal(events3.at(-1).seq, 0);
  assert.equal(stream3.getLastEventId(), 0);

  stream.close();
  stream2.close();
  stream3.close();
  assert.equal(source.closed, true);
});

test('EXP-PR106-P2-1: createStemAudioMixer fetch/decode/play/seek/pause/mute/error/race/dispose lifecycle', async () => {
  const sources = [];
  const gains = [];
  const fetches = [];
  let ctxClosed = false;
  let resumeCalls = 0;
  class FakeAudioContext {
    constructor() { this.destination = { kind: 'dest' }; }
    createGain() {
      const g = { gain: { value: 1 }, disconnected: false, connect(d) { this.dest = d; }, disconnect() { this.disconnected = true; } };
      gains.push(g);
      return g;
    }
    createBufferSource() {
      const s = {
        buffer: null, started: null, stopped: false, disconnected: false,
        connect(t) { this.target = t; },
        start(when, offset) { this.started = { when, offset }; },
        stop() { this.stopped = true; },
        disconnect() { this.disconnected = true; },
      };
      sources.push(s);
      return s;
    }
    resume() { resumeCalls += 1; return Promise.reject(new Error('autoplay blocked')); }
    async decodeAudioData(buf) {
      const tag = new TextDecoder().decode(buf);
      if (tag === 'BAD') throw new Error('decode failed');
      return { tag, duration: 10 };
    }
    close() { ctxClosed = true; }
  }
  const deferred = {};
  const fetchImpl = (url, init) => {
    fetches.push({ url, init });
    if (url === '/slow.wav') return new Promise((resolve) => { deferred.slow = resolve; });
    if (url === '/err.wav') return Promise.resolve({ ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } });
    const text = url === '/bad.wav' ? 'BAD' : url;
    return Promise.resolve({ ok: true, status: 200, async arrayBuffer() { return new TextEncoder().encode(text).buffer; } });
  };
  const mixer = createStemAudioMixer({ fps: 24, AudioContextImpl: FakeAudioContext, fetchImpl, headers: { Authorization: 'Bearer tok' } });
  await mixer.loadStems({ vo: '/vo.wav', music: '/err.wav', fx: '/bad.wav' });
  assert.equal(fetches[0].init?.headers, undefined, '/vo.wav 不在 /v1/ 下：不带 headers（见下方 Same-Origin /v1/ Bearer Guard 用例）');
  const snap1 = mixer.getSnapshot();
  assert.equal(snap1.tracks.find((t) => t.name === 'vo').loaded, true);
  assert.equal(snap1.tracks.find((t) => t.name === 'vo').status, 'ready');
  assert.equal(snap1.tracks.find((t) => t.name === 'music').status, 'error');
  assert.match(snap1.tracks.find((t) => t.name === 'music').error, /404/);
  assert.equal(snap1.tracks.find((t) => t.name === 'fx').status, 'error');
  assert.match(snap1.tracks.find((t) => t.name === 'fx').error, /decode failed/);

  mixer.setGain('vo', 0.5);
  assert.deepEqual(mixer.play(48), { playing: true, frame: 48, seconds: 2 });
  assert.equal(resumeCalls, 1);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].target, gains[0]);
  assert.deepEqual(sources[0].started, { when: 0, offset: 2 });
  assert.equal(gains[0].gain.value, 0.5);

  mixer.setMuted('vo', true);
  assert.equal(gains[0].gain.value, 0);
  mixer.setMuted('vo', false);
  mixer.setSolo('music', true);
  assert.equal(gains[0].gain.value, 0);
  mixer.setSolo('music', false);
  assert.equal(gains[0].gain.value, 0.5);

  assert.deepEqual(mixer.seekFrame(72), { frame: 72, seconds: 3 });
  assert.equal(sources[0].stopped, true);
  assert.equal(sources[0].disconnected, true);
  assert.deepEqual(sources[1].started, { when: 0, offset: 3 });
  assert.deepEqual(mixer.seekFrame(240), { frame: 240, seconds: 10 });
  assert.equal(sources.length, 2, 'duration <= offset skips creating source');
  assert.deepEqual(mixer.pause(), { playing: false, frame: 240, seconds: 10 });
  assert.equal(mixer.getSnapshot().playing, false);

  // In-flight duplicate loadStems with unchanged URL reuses the pending promise (no duplicate fetch).
  const beforeDedupFetches = fetches.length;
  const inflightA = mixer.loadStems({ vo: '/slow.wav' });
  const inflightB = mixer.loadStems({ vo: '/slow.wav' });
  assert.equal(fetches.length, beforeDedupFetches + 1, 'in-flight duplicate loadStems must not refetch');
  deferred.slow({ ok: true, status: 200, async arrayBuffer() { return new TextEncoder().encode('/slow.wav').buffer; } });
  const [resA, resB] = await Promise.all([inflightA, inflightB]);
  assert.equal(resA.find((x) => x.name === 'vo').ok, true);
  assert.equal(resB.find((x) => x.name === 'vo').ok, true);
  await mixer.loadStems({ vo: null });

  // Stale concurrent loadStems race is ignored and clearing to null resets state.
  const race1 = mixer.loadStems({ vo: '/slow.wav' });
  await mixer.loadStems({ vo: '/fast.wav' });
  deferred.slow({ ok: true, status: 200, async arrayBuffer() { return new TextEncoder().encode('/slow.wav').buffer; } });
  const r1 = await race1;
  assert.equal(r1.find((x) => x.name === 'vo').stale, true);
  assert.equal(mixer.getSnapshot().tracks.find((t) => t.name === 'vo').url, '/fast.wav');
  await mixer.loadStems({ vo: null });
  assert.equal(mixer.getSnapshot().tracks.find((t) => t.name === 'vo').status, 'idle');
  assert.equal(mixer.getSnapshot().tracks.find((t) => t.name === 'vo').loaded, false);

  const beforeIdemFetches = fetches.length;
  await mixer.loadStems({ vo: '/vo.wav' });
  assert.equal(fetches.length, beforeIdemFetches + 1);
  await mixer.loadStems({ vo: '/vo.wav' });
  assert.equal(fetches.length, beforeIdemFetches + 1, 'duplicate loadStems with ready URL is idempotent');
  mixer.play(24);
  sources.at(-1).onended?.();
  assert.equal(sources.at(-1).disconnected, true);
  mixer.play(24);
  mixer.dispose();
  assert.equal(sources.at(-1).stopped, true);
  assert.equal(sources.at(-1).disconnected, true);
  assert.equal(gains.every((g) => g.disconnected), true);
  assert.equal(ctxClosed, true);
  assert.equal(mixer.getSnapshot().playing, false);
  const afterDispose = await mixer.loadStems({ vo: '/after-dispose.wav' });
  assert.equal(afterDispose.find((x) => x.name === 'vo').ok, false);
  assert.equal(mixer.getSnapshot().tracks.find((t) => t.name === 'vo').url, '/vo.wav', 'loadStems after dispose must not mutate track url');
});

// 分轨用例共用的最小 AudioContext：够解码与起播即可。
class StemAudioContext {
  constructor() { this.destination = {}; }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createBufferSource() { return { connect() {}, start() {}, stop() {}, disconnect() {} }; }
  async decodeAudioData(buf) { return { tag: new TextDecoder().decode(buf), duration: 10 }; }
  close() {}
}

const wavResponse = (url) => ({ ok: true, status: 200, async arrayBuffer() { return new TextEncoder().encode(url).buffer; } });
const STEM_API = 'http://127.0.0.1:4321';
const STEM_V1 = '/v1/films/f1/stems/vo.wav';
// 每行：[说明, 混音器额外配置, stems 依次落在各轨上的 [原地址, 实际请求地址, 鉴权头]]；鉴权头为 undefined 即整个 init 都不得传。
const STEM_BEARER_MATRIX = [
  ['有 baseUrl：同源 /v1/（根相对、无前导斜杠、绝对）解析成 baseUrl 下的地址并带 Bearer', { baseUrl: `${STEM_API}/` }, [
    [STEM_V1, `${STEM_API}${STEM_V1}`, 'Bearer tok'],
    [' v1/films/f1/stems/music.wav ', `${STEM_API}/v1/films/f1/stems/music.wav`, 'Bearer tok'],
    [` ${STEM_API}/v1/films/f1/stems/amb.wav `, `${STEM_API}/v1/films/f1/stems/amb.wav`, 'Bearer tok'],
  ]],
  ['有 baseUrl：跨源、协议相对、同源非 /v1/ 一律不带任何 headers', { baseUrl: `${STEM_API}/` }, [
    ['https://evil.example/steal.wav', 'https://evil.example/steal.wav', undefined],
    ['//evil.example/steal.wav', '//evil.example/steal.wav', undefined],
    ['https://evil.example/v1/films/f1/stems/amb.wav', 'https://evil.example/v1/films/f1/stems/amb.wav', undefined],
    ['//evil.example/v1/films/f1/stems/fx.wav', '//evil.example/v1/films/f1/stems/fx.wav', undefined],
    [`${STEM_API}/stems/foley.wav`, `${STEM_API}/stems/foley.wav`, undefined],
    ['stems/ui.wav', 'stems/ui.wav', undefined],
  ]],
  ...['data:text/plain,x', 'file:///x', '//evil.example'].map((baseUrl) => [
    `baseUrl 不透明或不可解析（${baseUrl}）：Fail-Closed`, { baseUrl }, [[STEM_V1, STEM_V1, undefined]],
  ]),
  ['有 baseUrl 但 URLImpl 不可用：Fail-Closed', { baseUrl: STEM_API, URLImpl: null }, [[STEM_V1, STEM_V1, undefined]]],
  ['无 baseUrl：只放行根相对 /v1/', {}, [
    [STEM_V1, STEM_V1, 'Bearer tok'],
    ['//evil.example/steal.wav', '//evil.example/steal.wav', undefined],
    ['https://evil.example/v1/films/f1/stems/music.wav', 'https://evil.example/v1/films/f1/stems/music.wav', undefined],
    ['/vo.wav', '/vo.wav', undefined],
  ]],
  ['没有 headers（无令牌）：同源 /v1/ 也不带鉴权头', { baseUrl: `${STEM_API}/`, headers: null }, [[STEM_V1, `${STEM_API}${STEM_V1}`, undefined]]],
];

test('PR290-P1-1 Same-Origin /v1/ Bearer Guard：分轨请求只给同源 /v1/ 地址带 Authorization', async (t) => {
  for (const [label, extra, stems] of STEM_BEARER_MATRIX) {
    const fetches = [];
    const mixer = createStemAudioMixer({
      AudioContextImpl: StemAudioContext, headers: { authorization: 'Bearer tok' }, ...extra,
      fetchImpl: async (url, init) => { fetches.push([url, init]); return wavResponse(url); },
    });
    t.after(() => mixer.dispose());
    const loaded = await mixer.loadStems(Object.fromEntries(stems.map(([raw], idx) => [AUDIO_STEM_TRACKS[idx], raw])));
    assert.ok(loaded.filter((track) => track.url).every((track) => track.status === 'ready'), `${label}：不带鉴权头的分轨也照常加载`);
    assert.deepEqual(
      fetches.map(([url, init]) => [url, init?.headers === undefined ? undefined : { headers: init.headers }]),
      stems.map(([, url, auth]) => [url, auth === undefined ? undefined : { headers: { authorization: auth } }]),
      label,
    );
  }
});

// 每行：[说明, 从可切换的 fetchImpl 里挑出同步失败的实现, 首次失败的错误原文, 重试后的错误原文（null = 重试应成功）]。
const STEM_SYNC_FAILURES = [
  ['fetchImpl: null', () => null, 'fetch unavailable', 'fetch unavailable'],
  ['fetchImpl: undefined', () => undefined, 'fetch unavailable', 'fetch unavailable'],
  ['fetchImpl 同步抛错', (flaky) => flaky, 'sync boom', null],
];

test('PR290-P1-2 Non-TDZ Pending-Promise Cleanup：loadStems 在首个 await 前失败时不抛 ReferenceError，错误态落轨且可重试', async (t) => {
  // fetchImpl: undefined 走的是默认参数 globalThis.fetch，置空后才是「取不到 fetch」。
  const savedFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', { value: undefined, configurable: true, writable: true });
  t.after(() => { if (savedFetch) Object.defineProperty(globalThis, 'fetch', savedFetch); else delete globalThis.fetch; });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const [label, pick, firstError, retryError] of STEM_SYNC_FAILURES) {
    let failing = true;
    const fetches = [];
    const flaky = (url) => {
      if (failing) throw new Error('sync boom');
      fetches.push(url);
      return Promise.resolve(wavResponse(url));
    };
    const mixer = createStemAudioMixer({ AudioContextImpl: StemAudioContext, fetchImpl: pick(flaky) });
    t.after(() => mixer.dispose());
    const voOf = (results) => results.find((track) => track.name === 'vo');
    const voState = () => mixer.getSnapshot().tracks.find((track) => track.name === 'vo');

    const failed = voOf(await mixer.loadStems({ vo: STEM_V1 }));
    assert.equal(failed.error, firstError, `${label}：必须拿到受控错误原文，而不是盖掉它的 ReferenceError`);
    assert.deepEqual([failed.ok, failed.status], [false, 'error']);
    assert.deepEqual([voState().status, voState().error, voState().loaded], ['error', firstError, false], `${label}：错误态记在轨上`);

    failing = false;
    const retry = mixer.loadStems({ vo: STEM_V1 });
    const duplicate = mixer.loadStems({ vo: STEM_V1 });
    assert.equal(voOf(await retry).error ?? null, retryError, `${label}：同一地址必须能重试`);
    if (retryError === null) {
      assert.equal(voOf(await duplicate).status, 'ready');
      assert.deepEqual(fetches, [STEM_V1], `${label}：重试真的再发请求，在途期间重复加载复用同一个 Promise、只发一次`);
      assert.equal(voState().status, 'ready');
    }
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, [], '同步失败不得留下 unhandledRejection');
});

const NAME_FILTERED_EVT = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_EVT_ITEMS = ['BE290-P2-4', 'BE290-P2-3'];
const p2EvtSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_EVT ? [] : P2_EVT_ITEMS.filter((id) => !p2EvtSeen.has(id));
  assert.deepEqual(missing, [], `surface-events P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2EvtSeen.size}/${P2_EVT_ITEMS.length} scope=surface-events${NAME_FILTERED_EVT ? ' name-filtered，未判定' : ''} (${P2_EVT_ITEMS.join(' ')})`);
});

test('BE290-P2-4: loadStems 对 rawUrl 执行 trim，纯空白串保持 idle 且 fetch 0 次调用', async (t) => {
  const fetches = [];
  const mixer = createStemAudioMixer({
    AudioContextImpl: StemAudioContext,
    fetchImpl: async (url, init) => { fetches.push([url, init]); return wavResponse(url); },
  });
  t.after(() => mixer.dispose());

  // 初次传入纯空白/空串：保持 idle 且零 fetch
  const res = await mixer.loadStems({ vo: '   ', music: '\t\n', amb: '' });
  assert.equal(fetches.length, 0, '纯空白分轨 URL 不得触发 fetch');
  for (const name of ['vo', 'music', 'amb']) {
    const r = res.find((x) => x.name === name);
    const tr = mixer.getSnapshot().tracks.find((x) => x.name === name);
    assert.deepEqual([r.ok, r.status, r.url], [true, 'idle', null]);
    assert.deepEqual([tr.status, tr.url, tr.error, tr.loaded], ['idle', null, null, false]);
  }

  // 带首尾空白的有效 URL 正常 trim 后加载，再用纯空白串可重置回 idle（仍 0 次额外 fetch）
  await mixer.loadStems({ vo: '  /vo.wav  ' });
  assert.deepEqual(fetches.map(([url, init]) => [url, init?.headers]), [['/vo.wav', undefined]]);
  assert.equal(mixer.getSnapshot().tracks.find((x) => x.name === 'vo').url, '/vo.wav');
  await mixer.loadStems({ vo: '   \t ' });
  assert.equal(fetches.length, 1, '纯空白串重置轨道时不得触发 fetch');
  const vo = mixer.getSnapshot().tracks.find((x) => x.name === 'vo');
  assert.deepEqual([vo.status, vo.url, vo.loaded], ['idle', null, false]);
  p2EvtSeen.add('BE290-P2-4');
});

test('BE290-P2-3: loadStems 接入 AbortControllerImpl 与跨轨同 URL 去重，切轨/清空/dispose 主动中止在途请求', async (t) => {
  const controllers = [];
  class FakeAbortController {
    constructor() {
      this.aborted = false;
      this.signal = { aborted: false };
      controllers.push(this);
    }
    abort() {
      this.aborted = true;
      this.signal.aborted = true;
    }
  }
  const pending = new Map();
  const fetchCalls = [];
  const fetchImpl = (url, init) => {
    fetchCalls.push({ url, init });
    return new Promise((resolve, reject) => {
      pending.set(url, { resolve, reject, signal: init?.signal });
    });
  };
  const mixer = createStemAudioMixer({
    AudioContextImpl: StemAudioContext,
    AbortControllerImpl: FakeAbortController,
    fetchImpl,
  });
  t.after(() => mixer.dispose());

  // 1) 切轨 URL 必须中止上一条在途请求
  const pA = mixer.loadStems({ vo: '/a.wav' });
  const acA = controllers[0];
  assert.equal(acA.aborted, false);
  assert.equal(fetchCalls[0].init?.signal, acA.signal);
  const pB = mixer.loadStems({ vo: '/b.wav' });
  const acB = controllers[1];
  assert.equal(acA.aborted, true, '切轨时上一条在途请求必须被 abort');
  assert.equal(acB.aborted, false);
  pending.get('/a.wav').reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  assert.equal((await pA).find((x) => x.name === 'vo').stale, true);

  // 2) 清空轨道 URL (null) 必须中止在途请求
  await mixer.loadStems({ vo: null });
  assert.equal(acB.aborted, true, '清空轨道 URL 时在途请求必须被 abort');
  pending.get('/b.wav').reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  assert.equal((await pB).find((x) => x.name === 'vo').stale, true);

  // 3) 跨轨并发同 URL 去重：只发 1 次 HTTP；单轨切走不误中止另一轨，两端全部就绪且独立 decode
  const beforeShared = fetchCalls.length;
  const pShared = mixer.loadStems({ vo: '/shared.wav', music: '/shared.wav' });
  assert.equal(fetchCalls.length, beforeShared + 1, '并发同 URL 分轨必须共享同一次在途 fetch');
  const acShared = controllers.at(-1);
  const pVoSwitch = mixer.loadStems({ vo: '/vo-new.wav', music: '/shared.wav' });
  assert.equal(acShared.aborted, false, 'music 仍在等待同 URL 时，vo 切走不得中止共享请求');
  pending.get('/shared.wav').resolve(wavResponse('/shared.wav'));
  pending.get('/vo-new.wav').resolve(wavResponse('/vo-new.wav'));
  const [sharedRes, voSwitchRes] = await Promise.all([pShared, pVoSwitch]);
  assert.equal(sharedRes.find((x) => x.name === 'vo').stale, true);
  assert.equal(sharedRes.find((x) => x.name === 'music').status, 'ready');
  assert.equal(voSwitchRes.find((x) => x.name === 'music').status, 'ready');
  assert.equal(voSwitchRes.find((x) => x.name === 'vo').status, 'ready');

  // 4) dispose() 主动中止仍在途的共享请求
  const pDispose = mixer.loadStems({ amb: '/dispose.wav', fx: '/dispose.wav' });
  const acDispose = controllers.at(-1);
  assert.equal(acDispose.aborted, false);
  mixer.dispose();
  assert.equal(acDispose.aborted, true, 'dispose() 必须主动中止所有在途请求');
  pending.get('/dispose.wav').reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await pDispose;

  // 5) 未显式注入 AbortControllerImpl 时回退 globalThis.AbortController
  let fallbackSignal = null;
  const fallbackMixer = createStemAudioMixer({
    AudioContextImpl: StemAudioContext,
    fetchImpl: (_url, init) => new Promise((resolve) => { fallbackSignal = init?.signal ?? null; pending.set('/fb.wav', { resolve }); }),
  });
  fallbackMixer.loadStems({ vo: '/fb.wav' });
  assert.equal(fallbackSignal?.aborted, false, '缺省 AbortControllerImpl 应回退全局 AbortController');
  fallbackMixer.dispose();
  assert.equal(fallbackSignal?.aborted, true);
  pending.get('/fb.wav')?.resolve(wavResponse('/fb.wav'));
  p2EvtSeen.add('BE290-P2-3');
});
