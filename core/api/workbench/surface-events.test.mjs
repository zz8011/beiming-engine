// SPDX-License-Identifier: MIT
// Pure in-memory regression tests for Surface 2 receipt formatting and SSE cursor handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createShotRenderReceipt } from '../../backends/webgpu/receipt.mjs';
import { connectEventsStream, createStemAudioMixer, formatReceiptBreakdown } from './surface-events.mjs';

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
  assert.deepEqual(fetches[0].init, { headers: { Authorization: 'Bearer tok' } });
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
