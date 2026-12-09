// SPDX-License-Identifier: MIT
// Pure in-memory regression tests for Surface 2 receipt formatting and SSE cursor handling.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createShotRenderReceipt } from '../../backends/webgpu/receipt.mjs';
import { connectEventsStream, formatReceiptBreakdown } from './surface-events.mjs';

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
