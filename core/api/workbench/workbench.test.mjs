// 北冥引擎 · Workbench v4 无头三面导演工作台单测（/probe 零污染、变基冲突、SSE 10 类事件、6 轨音频与人类审批）。
// SPDX-License-Identifier: MIT

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { dedupeOverlayOps, pathsOverlap, rebaseOverlay } from './rebase.mjs';
import {
  APPROVAL_KINDS,
  DEBUG_CHANNELS,
  FRAME_LANES,
  TURNTABLE_VIEWS,
  buildApprovalRequest,
  buildBboxSvgMarkup,
  createFramesState,
  ingestApprovalEvent,
  ingestAssetTurntable,
  ingestFrameReady,
  isValidChannel,
  resolveFrameUrl,
  submitHumanApproval,
} from './surface-frames.mjs';
import { mountFramesSurface } from './surface-frames-view.mjs';
import {
  AUDIO_STEM_TRACKS,
  WORKBENCH_EVENT_TYPES,
  buildEventsUrl,
  connectEventsStream,
  createEventsState,
  createStemAudioMixer,
  formatReceiptBreakdown,
  noteLink,
  reduceWorkbenchEvent,
} from './surface-events.mjs';
import { describeLogEntry } from './surface-events-view.mjs';
import {
  PROBE_DEBOUNCE_MS,
  computeCrosshairCameraDelta,
  createProbeController,
} from './surface-probe.mjs';
import { mountProbeSurface } from './surface-probe-view.mjs';
import { createWorkbenchApp, createAuthImageLoader, layoutFromFilm, linkAfterError } from './app.mjs';
import { resolveProtectedUrl } from './image-loader.mjs';
import { filmSpan } from './surface-strip.mjs';
import { mountStripSurface } from './surface-strip-view.mjs';
import { mountTopBar } from './top-bar.mjs';
import { createV4HttpServer } from '../server.mjs';
import { PATCH_GUARDS } from '../patch-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const okJson = (data) => ({ ok: true, status: 200, async json() { return data; } });

test('Surface 3: 20 consecutive /probe dispatches keep rev delta === 0, single Commit bumps rev + 1', async () => {
  let serverRev = 3;
  const probeCalls = [];
  const putCalls = [];

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (init.method === 'POST' && url.endsWith('/v1/films/f_42/probe')) {
      probeCalls.push({ url, body });
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ok: true,
            rev: serverRev,
            frameUrl: `/v1/films/f_42/artifacts/probe_${probeCalls.length}.webp`,
            receipt: { wallTotalMs: 42 },
          };
        },
      };
    }
    if (init.method === 'PUT' && url.endsWith('/v1/films/f_42/film')) {
      putCalls.push({ url, body });
      assert.equal(body.rev, serverRev);
      serverRev += 1;
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, rev: serverRev };
        },
      };
    }
    throw new Error(`Unexpected request: ${init.method} ${url}`);
  };

  const ctrl = createProbeController({
    filmId: 'f_42',
    shotId: 's02',
    baseRev: serverRev,
    frame: 180,
    fetchImpl: mockFetch,
  });

  const revBefore = serverRev;
  for (let i = 1; i <= 20; i++) {
    const res = await ctrl.setCardParam('grade', 'exposure', Number((i * 0.05).toFixed(2)), { immediate: true });
    assert.equal(res.ok, true);
    assert.equal(serverRev - revBefore, 0, `rev must remain unchanged on probe #${i}`);
    assert.equal(ctrl.overlay.baseRev, revBefore);
  }
  assert.equal(probeCalls.length, 20);
  assert.equal(putCalls.length, 0);
  assert.equal(ctrl.overlay.ops.length, 1, 'last-write-wins dedupe keeps 1 op for repeated param');
  assert.equal(ctrl.overlay.ops[0].value, 1.0);

  // Add a second distinct parameter before atomic Commit
  await ctrl.setCardParam('cam', 'toDist', 1.32, { immediate: true });
  assert.equal(serverRev, 3);

  const commitRes = await ctrl.commit({ latestRev: serverRev, historyRevs: [] });
  assert.equal(commitRes.ok, true);
  assert.equal(putCalls.length, 1, 'exactly one atomic PUT on commit');
  assert.equal(serverRev, revBefore + 1, 'single Commit increments rev by +1');
  assert.equal(commitRes.rev, 4);
  assert.equal(ctrl.overlay.baseRev, 4);
  assert.equal(ctrl.overlay.ops.length, 0);
  assert.deepEqual(
    putCalls[0].body.ops.map((o) => o.path),
    ['shots/s02/cards/grade/params/exposure', 'shots/s02/cards/cam/params/toDist'],
  );
  ctrl.dispose();
});

test('Surface 3: 150ms debounce cancellation and AbortController single-flight abort stale probes', async () => {
  assert.equal(PROBE_DEBOUNCE_MS, 150);

  // 1. Deterministic debounce cancellation using synthetic timers
  const timers = new Map();
  let nextTid = 1;
  let cleared = 0;
  let dispatched = 0;
  const ctrlDeb = createProbeController({
    filmId: 'f_deb',
    shotId: 's01',
    baseRev: 1,
    setTimeoutImpl: (fn, ms) => {
      assert.equal(ms, 150);
      const id = nextTid++;
      timers.set(id, fn);
      return id;
    },
    clearTimeoutImpl: (id) => {
      if (timers.delete(id)) cleared += 1;
    },
    fetchImpl: async () => {
      dispatched += 1;
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
  });

  ctrlDeb.setCardParam('ink', 'weight', 1.1);
  ctrlDeb.setCardParam('ink', 'weight', 1.2);
  const finalPromise = ctrlDeb.setCardParam('ink', 'weight', 1.3);
  assert.equal(cleared, 2, 'two earlier debounced timers must be cancelled');
  assert.equal(timers.size, 1);
  const [onlyFn] = timers.values();
  timers.clear();
  onlyFn();
  await finalPromise;
  assert.equal(dispatched, 1, 'burst collapses to single /probe dispatch');
  ctrlDeb.dispose();

  // 2. Single-flight AbortController aborts in-flight probe when a newer one fires
  const signals = [];
  let resolveSecond;
  const ctrlFlight = createProbeController({
    filmId: 'f_sf',
    shotId: 's01',
    baseRev: 2,
    fetchImpl: (_url, init) => new Promise((resolve, reject) => {
      signals.push(init.signal);
      if (signals.length === 1) {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      } else {
        resolveSecond = () => resolve({ ok: true, status: 200, async json() { return { ok: true, seq: 2 }; } });
      }
    }),
  });

  const p1 = ctrlFlight.setCardParam('cam', 'fov', 40, { immediate: true });
  const p2 = ctrlFlight.setCardParam('cam', 'fov', 55, { immediate: true });
  assert.equal(signals.length, 2);
  assert.equal(signals[0].aborted, true, 'first in-flight probe must be aborted');
  assert.equal(signals[1].aborted, false);
  assert.equal(ctrlFlight.stats.probeAbortedCount, 1);
  resolveSecond();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.aborted, true);
  assert.equal(r2.ok, true);

  // 3. Crosshair 2D drag produces deterministic camera deltas with zero R3F/Three
  const delta = computeCrosshairCameraDelta({ dx: 96, dy: -54, width: 960, height: 540, fovDeg: 45, dist: 3.0 });
  assert.equal(delta.yawDeg, -4.5);
  assert.ok(delta.pitchDeg > 0);
  assert.ok(delta.panX > 0);
  assert.ok(delta.panY > 0);
  ctrlFlight.dispose();
});

test('rebaseOverlay: disjoint shots/s1/* vs shots/s2/* auto-rebases; overlapping shots/s1/cards/0 returns 409 CONFLICT_REV', () => {
  assert.equal(pathsOverlap('shots/s1/cards/0/params/exposure', 'shots/s1/cards/0'), true);
  assert.equal(pathsOverlap('shots/s1/cards/0', 'shots/s2/cards/0'), false);
  assert.deepEqual(
    dedupeOverlayOps([
      { op: 'set', path: '/shots/s1/cards/0/params/exposure', value: 0.1 },
      { op: 'set', path: 'shots/s1/cards/0/params/exposure', value: 0.4 },
    ]),
    [{ op: 'set', path: 'shots/s1/cards/0/params/exposure', value: 0.4 }],
  );

  // Disjoint concurrent edits in shots/s2/* -> auto-rebase cleanly
  const okRebase = rebaseOverlay({
    baseRev: 2,
    latestRev: 4,
    shotId: 's1',
    overlayOps: [{ op: 'set', path: 'shots/s1/cards/0/params/exposure', value: 0.25 }],
    historyRevs: [
      { rev: 3, ops: [{ op: 'set', path: 'shots/s2/cards/0/params/fov', value: 35 }] },
      { rev: 4, ops: [{ op: 'set', path: 'audio/cues/0/gain', value: 0.9 }] },
    ],
  });
  assert.equal(okRebase.ok, true);
  assert.equal(okRebase.rebased, true);
  assert.equal(okRebase.targetRev, 4);
  assert.equal(okRebase.ops.length, 1);

  // Overlapping edit on shots/s1/cards/0 -> exact 409 CONFLICT_REV
  const conflict = rebaseOverlay({
    baseRev: 2,
    latestRev: 3,
    shotId: 's1',
    overlayOps: [{ op: 'set', path: 'shots/s1/cards/0/params/exposure', value: 0.25 }],
    historyRevs: [
      { rev: 3, ops: [{ op: 'set', path: 'shots/s1/cards/0', value: { use: 'post.grade@1' } }] },
    ],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.code, 'CONFLICT_REV');
  assert.equal(conflict.legacyCode, 'busy.rev-conflict');
  assert.deepEqual(conflict.changed, ['shots/s1/cards/0']);

  // Host shot deleted -> exact 409 CONFLICT_REV with shotDeleted: true
  const deleted = rebaseOverlay({
    baseRev: 2,
    latestRev: 3,
    shotId: 's1',
    overlayOps: [{ op: 'set', path: 'shots/s1/cards/0/params/exposure', value: 0.25 }],
    historyRevs: [
      { rev: 3, ops: [{ op: 'remove', path: 'shots/s1' }] },
    ],
  });
  assert.equal(deleted.ok, false);
  assert.equal(deleted.status, 409);
  assert.equal(deleted.code, 'CONFLICT_REV');
  assert.equal(deleted.shotDeleted, true);
  assert.deepEqual(deleted.changed, ['shots/s1']);
});

test('Surface 2: SSE reducer handles all 10 event families, Last-Event-ID resume, 5-dim Critic QA jump, and 6-track stem mixer', () => {
  assert.equal(WORKBENCH_EVENT_TYPES.length, 12);
  assert.equal(buildEventsUrl({ baseUrl: 'http://127.0.0.1:8787', filmId: 'f_42', since: 19 }), 'http://127.0.0.1:8787/v1/films/f_42/events?since=19');

  const state = createEventsState({ filmId: 'f_42', rev: 1 });
  const events = [
    { seq: 1, type: 'agent.tool.start', payload: { verb: 'compile', requestId: 'req_1' } },
    { seq: 2, type: 'agent.tool.end', payload: { verb: 'compile', requestId: 'req_1', ok: false, errorCode: 'CAPABILITY_UNSUPPORTED', refusalKeep: { guard: 'capability-boundary' }, tokens: 140, wallMs: 12 } },
    { seq: 3, type: 'film.rev.bumped', payload: { prevRev: 1, rev: 2, ops: [{ op: 'set', path: 'shots/s02/cards/cam/params/fov', value: 42 }], touchedShots: ['s02'], actor: 'agent' } },
    { seq: 4, type: 'job.state', payload: { jobId: 'j_109', status: 'running', stage: 'render', pool: 'gpu', stateKeyHits: 5, vramMB: 3840 } },
    { seq: 5, type: 'farm.slice.progress', payload: { jobId: 'j_109', sliceId: 'sl_1', workerNode: 'gpu-01', progress: 0.5 } },
    { seq: 6, type: 'frame.ready', payload: { jobId: 'j_109', shotId: 's02', frame: 144, anchorKinds: ['cut-seam'], deltaE00: 7.4 } },
    {
      seq: 7,
      type: 'receipt.recorded',
      payload: {
        receiptId: 'rcpt_144',
        shotId: 's02',
        frameRange: [144, 144],
        backend: 'beiming-pt',
        outcome: 'settled',
        timingMs: { gpuTotalMs: 142.8, wallTotalMs: 183.5 },
        gpuPassesMs: { geometry: 11.4, bvhTrace: 96.2, shading: 22.8, postGrade: 12.4 },
        gpuCounters: { vramPeakMB: 3840 },
        cache: { stateKeyHit: false },
      },
    },
    { seq: 8, type: 'asset.fab.ready', payload: { assetRef: 'asset:fab-core@1', geometryHash: '64b:abcd', manifoldOk: true, projQaScore: 0.98 } },
    {
      seq: 9,
      type: 'qa.verdict',
      payload: {
        layer: 'critic-5d',
        gate: 'framing-and-continuity',
        ok: false,
        shotId: 's02',
        diagnostics: [{ code: 'cut.seam-jump', atFrames: [144], severity: 'error', message: 'deltaE00 spike' }],
        dimensions: [
          { dimension: 'composition', score: 0.92, ok: true },
          { dimension: 'lighting', score: 0.88, ok: true },
          { dimension: 'continuity', score: 0.45, ok: false, frame: 145, message: 'silhouette drift' },
          { dimension: 'motion', score: 0.91, ok: true },
          { dimension: 'audio-sync', score: 0.95, ok: true },
        ],
      },
    },
    { seq: 10, type: 'audio.stems.ready', payload: { rev: 2, durationFrames: 288, stems: { vo: '/a/vo.wav', music: '/a/music.wav' }, lufs: -14.0, truePeakDb: -1.1 } },
    { seq: 11, type: 'approval.requested', payload: { approvalId: 'apr_d08', kind: 'spend', estCostUsd: 1.75, status: 'pending' } },
    { seq: 12, type: 'approval.resolved', payload: { approvalId: 'apr_d08', kind: 'spend', estCostUsd: 1.75, status: 'approved', signedBy: 'director-lin' } },
  ];

  for (const ev of events) {
    const res = reduceWorkbenchEvent(state, ev);
    assert.equal(res.handled, true, `event ${ev.type} must be handled`);
  }

  assert.equal(state.lastEventId, 12);
  assert.equal(state.rev, 2);
  assert.equal(state.toolCalls.length, 2);
  assert.equal(state.toolCalls[1].refusalKeep.guard, 'capability-boundary');
  assert.equal(state.jobs.get('j_109').vramMB, 3840);
  assert.equal(state.farmSlices.size, 1);
  assert.equal(state.framesReadyCount, 1);
  assert.equal(state.receipts.length, 1);
  assert.equal(state.receipts[0].passes.length, 4);
  assert.equal(formatReceiptBreakdown(events[6].payload).passes[1].name, 'bvhTrace');
  assert.equal(state.assetsReady.length, 1);
  assert.equal(state.qaJumpTargets.length, 2);
  assert.deepEqual(state.qaJumpTargets.map((t) => t.frame), [144, 145]);
  assert.equal(state.qaJumpTargets[1].dimension, 'continuity');
  assert.equal(state.audioMix.durationFrames, 288);
  assert.equal(state.approvals.get('apr_d08').signedBy, 'director-lin');

  // Verify Last-Event-ID resume via mock EventSource
  const captured = [];
  class FakeEventSource {
    constructor(url, init) {
      this.url = url;
      this.init = init;
      this.listeners = new Map();
      captured.push(this);
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    emit(type, ev) { this.listeners.get(type)?.(ev); }
    close() { this.closed = true; }
  }
  const received = [];
  const conn = connectEventsStream({
    baseUrl: 'http://127.0.0.1:9000',
    filmId: 'f_42',
    lastEventId: 12,
    EventSourceImpl: FakeEventSource,
    onEvent: (e) => received.push(e),
  });
  assert.equal(captured[0].url, 'http://127.0.0.1:9000/v1/films/f_42/events?since=12');
  assert.equal(captured[0].init.headers['Last-Event-ID'], '12');
  captured[0].emit('frame.ready', { lastEventId: '13', data: JSON.stringify({ shotId: 's01', frame: 24 }) });
  assert.equal(conn.getLastEventId(), 13);
  assert.equal(received[0].type, 'frame.ready');
  conn.close();

  // Verify 6-track integer-frame-locked WebAudio stem mixer
  assert.deepEqual([...AUDIO_STEM_TRACKS], ['vo', 'music', 'amb', 'fx', 'foley', 'ui']);
  const mixer = createStemAudioMixer({ fps: 24, AudioContextImpl: null });
  const seeked = mixer.seekFrame(48.9);
  assert.deepEqual(seeked, { frame: 48, seconds: 2 });
  mixer.setMuted('fx', true);
  assert.equal(mixer.effectiveGain('fx'), 0);
  assert.equal(mixer.effectiveGain('vo'), 1);
  mixer.setSolo('vo', true);
  assert.equal(mixer.effectiveGain('vo'), 1);
  assert.equal(mixer.effectiveGain('music'), 0);
  mixer.dispose();
});

test('createStemAudioMixer.dispose() 清空各轨 gainNode，其后 setMuted/setSolo/setGain 不再写旧 AudioContext GainNode', () => {
  class FakeAudioContext {
    constructor() { this.destination = {}; this.gains = []; this.closed = false; }
    createGain() {
      const node = { gain: { value: 1 }, connect() {}, disconnect() {} };
      this.gains.push(node);
      return node;
    }
    close() { this.closed = true; }
  }
  const mixer = createStemAudioMixer({ fps: 24, AudioContextImpl: FakeAudioContext });
  const ctx = mixer.ensureAudioContext();
  assert.equal(ctx.gains.length, 6);
  mixer.setMuted('vo', true);
  const beforeDispose = ctx.gains.map((node) => node.gain.value);
  assert.deepEqual(beforeDispose, [0, 1, 1, 1, 1, 1]);
  mixer.dispose();
  assert.equal(ctx.closed, true);
  mixer.setMuted('vo', false);
  mixer.setSolo('music', true);
  mixer.setGain('fx', 0.5);
  assert.deepEqual(ctx.gains.map((node) => node.gain.value), beforeDispose, 'dispose 后不得再写已断开的 GainNode');
});

test('Surface 1: 4-lane filmstrip, channels, 6-view turntable, and Human-Only D08/D11 approval payload', async () => {
  assert.equal(FRAME_LANES.length, 4);
  assert.equal(DEBUG_CHANNELS.length, 16);
  assert.equal(TURNTABLE_VIEWS.length, 6);
  assert.deepEqual([...APPROVAL_KINDS], ['spend', 'look', 'animatic', 'final']);

  for (const ch of ['beauty', 'ink', 'normal', 'id', 'depth', 'luma', 'bbox2d', 'debug:0', 'debug:15', 'aov:specular']) {
    assert.equal(isValidChannel(ch), true, `channel ${ch} must be valid`);
  }
  assert.equal(isValidChannel('debug:16'), false);

  const fsState = createFramesState({ filmId: 'f_42', rev: 2 });
  ingestFrameReady(fsState, { shotId: 's01', frame: 0, anchorKinds: ['shot-head'], passes: { beauty: '/f0.webp', 'aov:albedo': '/f0_alb.webp' }, bboxes: [{ id: 'hero', bbox: [10, 20, 100, 120] }] });
  ingestFrameReady(fsState, { shotId: 's01', frame: 144, anchorKinds: ['cut-seam', 'beat', 'energy'], deltaE00: 6.2, passes: { beauty: '/f144.webp', ink: '/f144_ink.webp' } });
  assert.equal(fsState.lanes.shot.length, 1);
  assert.equal(fsState.lanes.cut.length, 1);
  assert.equal(fsState.lanes.beat.length, 1);
  assert.equal(fsState.lanes.energy.length, 1);
  assert.equal(resolveFrameUrl(fsState.framesByKey.get('s01:0'), 'aov:albedo'), '/f0_alb.webp');
  assert.match(buildBboxSvgMarkup([{ id: 'hero', bbox: [10, 20, 100, 120] }]), /<rect x="10" y="20"/);

  const tt = ingestAssetTurntable(fsState, { assetRef: 'asset:core@1', turntableUrl: '/tt/core.webp', manifoldOk: true, projQaScore: 0.99 });
  assert.equal(Object.keys(tt.views).length, 6);

  // Human-Only D08/D11 approval request validation + HTTP dispatch
  assert.throws(() => buildApprovalRequest({ filmId: 'f_42', approvalId: 'apr_1', decision: 'approve', signedBy: '' }), /signedBy/);
  assert.throws(() => buildApprovalRequest({ filmId: 'f_42', approvalId: 'apr_1', decision: 'auto', signedBy: 'human' }), /decision/);

  const reqs = [];
  const apRes = await submitHumanApproval({
    baseUrl: 'http://127.0.0.1:8787',
    token: 'tok_human',
    filmId: 'f_42',
    approvalId: 'apr_d08_spend',
    decision: 'approve',
    kind: 'spend',
    signedBy: 'director-lin',
    reason: 'Approved cloud texture pass',
    estCostUsd: 2.5,
    fetchImpl: async (url, init) => {
      reqs.push({ url, init });
      return { ok: true, status: 200, async json() { return { ok: true, status: 'approved' }; } };
    },
  });
  assert.equal(apRes.ok, true);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].url, 'http://127.0.0.1:8787/v1/films/f_42/approvals/apr_d08_spend');
  assert.equal(reqs[0].init.method, 'POST');
  assert.equal(reqs[0].init.headers['x-beiming-human-approval'], '1');
  assert.equal(reqs[0].init.headers.authorization, 'Bearer tok_human');
  const parsedBody = JSON.parse(reqs[0].init.body);
  assert.equal(parsedBody.humanConfirmed, true);
  assert.equal(parsedBody.signedBy, 'director-lin');
  assert.equal(parsedBody.reviewer, 'director-lin');
  assert.equal(parsedBody.quote, 'Approved cloud texture pass');
  assert.equal(parsedBody.kind, 'spend');
  assert.equal(parsedBody.estCostUsd, 2.5);

  // Default quote fallback when reason/quote omitted (required by createV4HttpServer)
  const fallbackReq = buildApprovalRequest({
    filmId: 'f_42',
    approvalId: 'apr_d08_reject',
    decision: 'reject',
    kind: 'spend',
    signedBy: 'director-lin',
  });
  assert.equal(fallbackReq.body.reviewer, 'director-lin');
  assert.equal(fallbackReq.body.quote, 'reject spend by director-lin');
  assert.equal(fallbackReq.body.decision, 'reject');
});

test('App orchestrator wires S1/S2/S3 cross-surface jumps, rebased commit, and zero-framework closure', async () => {
  const puts = [];
  const app = createWorkbenchApp({
    filmId: 'f_orch',
    initialRev: 1,
    initialShotId: 's01',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (init.method === 'PUT') {
        puts.push({ url, body });
        return { ok: true, status: 200, async json() { return { ok: true, rev: body.rev + 1 }; } };
      }
      return { ok: true, status: 200, async json() { return { ok: true }; } };
    },
  });

  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's01', frame: 12, anchorKinds: ['shot-mid'], passes: { beauty: '/b.webp' } } });
  app.handleEvent({ seq: 2, type: 'qa.verdict', payload: { layer: 'critic-5d', gate: 'look', ok: false, shotId: 's01', dimensions: [{ dimension: 'lighting', frame: 36, ok: false }] } });
  app.jumpToQaTarget(app.eventsState.qaJumpTargets[0]);
  assert.equal(app.framesState.selectedFrame, 36);
  assert.equal(app.probeController.overlay.frame, 36);
  assert.equal(app.audioMixer.getSnapshot().frame, 36);

  // User edits s01 in memory while Agent bumps rev 1 -> 2 on disjoint shot s02
  await app.probeController.setCardParam('ink', 'weight', 1.25, { immediate: true });
  app.handleEvent({
    seq: 3,
    type: 'film.rev.bumped',
    payload: { prevRev: 1, rev: 2, ops: [{ op: 'set', path: 'shots/s02/cards/cam/params/fov', value: 50 }] },
  });
  const committed = await app.commitProbe();
  assert.equal(committed.ok, true);
  assert.equal(committed.rebased, true);
  assert.equal(committed.rev, 3);
  assert.equal(puts[0].body.rev, 2);
  app.dispose();

  // Verify zero node:* or forbidden framework imports across all workbench production files
  const forbiddenRe = /from\s+['"](?:node:|react|@react-three|zustand|next|web-ifc|three)/i;
  for (const file of fs.readdirSync(HERE).filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))) {
    const src = fs.readFileSync(path.join(HERE, file), 'utf8');
    assert.equal(forbiddenRe.test(src), false, `${file} must contain zero node:* or framework imports`);
  }
});

// EXP-PR110-P2-1 / P2-2：PR #110 复核遗留的两条 pre-next-phase 契约衔接回归（先红后绿）。
test('EXP-PR110-P2-1: commit/selectShot/resetOverlay/dispose 取消在途 probe 后旧结果不得回灌 state', async () => {
  const cancels = [['commit', { latestRev: 1, historyRevs: [] }], ['selectShot', { shotId: 's02', baseRev: 7 }], ['resetOverlay'], ['dispose']];
  for (const [cancel, arg] of cancels) {
    for (const jsonAbort of [false, true]) {
      const results = [];
      let release;
      const gate = new Promise((r) => { release = r; });
      const ctl = createProbeController({
        filmId: 'f1', shotId: 's01', baseRev: 1, onProbeResult: (r) => results.push(r),
        // 响应头已到而 res.json() 仍挂起；jsonAbort=true 时 abort 让 json() 抛 AbortError（会被 fallback 吞掉）。
        fetchImpl: async (_url, { signal } = {}) => ({ ok: true, status: 200, json: () => new Promise((resolve, reject) => {
          if (jsonAbort) signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
          gate.then(() => resolve({ probe: 'stale', shotId: 's01' }));
        }) }),
      });
      try {
        const p = ctl.dispatchProbe();
        await new Promise((r) => setTimeout(r, 0));
        ctl[cancel](arg);
        release();
        const tag = `${cancel}/jsonAbort=${jsonAbort}`;
        assert.deepEqual(await p, { aborted: true, seq: 1 }, `${tag}: 已取消的在途 probe 必须 aborted`);
        assert.deepEqual(results, [], `${tag}: onProbeResult 不得收到已取消的 probe`);
        assert.deepEqual([ctl.stats.lastProbe, ctl.stats.probeCompletedCount, ctl.stats.probeAbortedCount], [null, 0, 1], `${tag}: stats 不得被旧 probe 回灌`);
      } finally {
        ctl.dispose();
      }
    }
  }
});

test('EXP-PR110-P2-2: 十字准星只写相机卡已声明参数（drift 的二元 pan / orbit 的角度），未支持相机不写 op', async () => {
  const honest = PATCH_GUARDS.find((g) => g.id === 'honest-card-params');
  const driftDef = { params: { yawDeg: { range: [-180, 180] }, pitchDeg: { range: [-90, 90] }, pan: { type: 'data' } } }; // 同源 beiming/cards/camera/drift/card.json
  const mk = (cards) => createProbeController({ filmId: 'f1', shotId: 's01', baseRev: 1, cards, fetchImpl: async () => okJson({ ok: true, rev: 2 }) });
  const drag = { dx: 96, dy: -54, width: 960, height: 540, fovDeg: 45, dist: 3.0 };
  const pairsOf = (ctl) => ctl.overlay.ops.map((op) => [op.path.slice('shots/s01/cards/cam/params/'.length), op.value]);
  const names = (ctl) => pairsOf(ctl).map(([name]) => name);

  const driftCtl = mk([{ as: 'cam', use: 'camera.drift@1', params: { yawDeg: 0, pitchDeg: 0, pan: [0, 0] } }]);
  try {
    const { applied } = driftCtl.applyCrosshairDrag(drag);
    assert.deepEqual(names(driftCtl), ['yawDeg', 'pitchDeg', 'pan'], '不得再写未声明的 panX / panY');
    const candidate = { shots: [{ id: 's01', cards: [{ as: 'cam', use: 'camera.drift@1', params: Object.fromEntries(applied) }] }] };
    assert.equal(honest.run({}, candidate, [], { cards: { 'camera.drift@1': driftDef } }), null, '准星候选补丁必须通过 honest-card-params');
    assert.equal((await driftCtl.commit({ latestRev: 1, historyRevs: [] })).ok, true);
    assert.deepEqual(driftCtl.overlay.ops, [], '提交成功后二元数组 pan 必须随 ops 一并剥离');
  } finally {
    driftCtl.dispose();
  }

  const orbitCtl = mk([{ as: 'cam', use: 'camera.orbit@1', params: { startAzimuthDeg: 0, elevationDeg: 0 } }]);
  const { delta } = orbitCtl.applyCrosshairDrag(drag);
  // camera.orbit 的 elevation 轴与 drift 的 pitch 反向（求值里绕本地 X 转 −e）。
  assert.deepEqual(pairsOf(orbitCtl), [['startAzimuthDeg', delta.yawDeg], ['elevationDeg', -delta.pitchDeg]]);
  orbitCtl.dispose();

  const splineCtl = mk([{ as: 'cam', use: 'camera.spline@1', params: { keys: [] } }]);
  assert.deepEqual(names(splineCtl), [], '未支持的相机卡：准星不写任何 op');
  assert.equal((await splineCtl.applyCrosshairDrag(drag).promise).unsupported, true);
  splineCtl.dispose();

  // app.mjs 与 surface-probe.mjs 的 camera 卡片契约：同一份 cards 同时驱动表单与准星映射。
  const app = createWorkbenchApp({ filmId: 'f1', cards: [{ as: 'cam', use: 'camera.drift@1', params: {} }], fetchImpl: async () => okJson({ ok: true }) });
  app.probeController.applyCrosshairDrag(drag);
  assert.deepEqual(names(app.probeController), ['yawDeg', 'pitchDeg', 'pan'], 'app.mjs 必须把 cards 传给 probe 控制器');
  app.dispose();
});

// Codex P1 #4865501487 场景 A：首帧自动选中必须同步三面目标（probe shot/frame、audio cursor、后续提交落 s02 而非 initialShotId）。
test('P1 #4865501487-A: 首帧自动选中同步三面，随后编辑提交写入 s02 而非 s01', async () => {
  const puts = [];
  const app = createWorkbenchApp({
    filmId: 'f_sync',
    initialRev: 1,
    initialShotId: 's01',
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (init.method === 'PUT') {
        puts.push({ url, body });
        return { ok: true, status: 200, async json() { return { ok: true, rev: body.rev + 1 }; } };
      }
      return okJson({ ok: true });
    },
  });

  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's02', frame: 12, anchorKinds: ['shot-mid'], passes: { beauty: '/b12.webp' } } });

  assert.equal(app.framesState.selectedShotId, 's02', 'Surface 1 选中 s02');
  assert.equal(app.framesState.selectedFrame, 12, 'Surface 1 选中 12');
  assert.equal(app.probeController.overlay.shotId, 's02', 'probe shotId 同步为 s02');
  assert.equal(app.probeController.overlay.frame, 12, 'probe frame 同步为 12');
  assert.equal(app.audioMixer.getSnapshot().frame, 12, 'audio cursor 同步为 12');

  await app.probeController.setCardParam('ink', 'weight', 1.5, { immediate: true });
  const committed = await app.commitProbe();
  assert.equal(committed.ok, true);
  assert.equal(puts.length, 1);
  assert.ok(puts[0].body.ops.length >= 1, '提交必须带 op');
  assert.ok(puts[0].body.ops.every((op) => op.path.startsWith('shots/s02/')), `提交必须写 s02：${JSON.stringify(puts[0].body.ops)}`);
  assert.ok(!puts[0].body.ops.some((op) => op.path.startsWith('shots/s01/')), '绝不写 s01');
  app.dispose();
});

// Codex P1 #4865501487 场景 B：已有 dirty overlay 时，后续（乃至先于首帧的）frame.ready 都不得重置/丢失在编编辑。
test('P1 #4865501487-B: 已有 dirty overlay 时 frame.ready 不得重置/丢失在编编辑', async () => {
  const fetchImpl = async () => okJson({ ok: true });

  // B1：首帧已同步 → 用户编辑形成 dirty → 后续普通 frame.ready（不同镜头）不得触碰 overlay / audio cursor。
  const app = createWorkbenchApp({ filmId: 'f_keep', initialRev: 1, initialShotId: 's01', fetchImpl });
  app.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's02', frame: 12 } });
  await app.probeController.setCardParam('ink', 'weight', 1.5, { immediate: true });
  const before = {
    shotId: app.probeController.overlay.shotId,
    frame: app.probeController.overlay.frame,
    baseRev: app.probeController.overlay.baseRev,
    ops: app.probeController.overlay.ops.map((op) => ({ ...op })),
  };
  assert.equal(before.ops.length, 1);

  app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's03', frame: 7 } });
  assert.equal(app.probeController.overlay.shotId, before.shotId);
  assert.equal(app.probeController.overlay.frame, before.frame);
  assert.equal(app.probeController.overlay.baseRev, before.baseRev);
  assert.deepEqual(app.probeController.overlay.ops, before.ops, '后续 frame.ready 不得重置/丢失 dirty ops');
  assert.equal(app.audioMixer.getSnapshot().frame, before.frame, '后续 frame.ready 不得移动 audio cursor');
  app.dispose();

  // B2：用户先于首帧编辑（dirty 在 s01）→ 首帧自动选中 s02@12 时不得丢弃在编编辑（不迁移目标，只保持原样）。
  const early = createWorkbenchApp({ filmId: 'f_early', initialRev: 1, initialShotId: 's01', fetchImpl });
  await early.probeController.setCardParam('cam', 'fov', 55, { immediate: true });
  assert.equal(early.probeController.overlay.shotId, 's01');
  assert.equal(early.probeController.overlay.ops.length, 1);

  early.handleEvent({ seq: 1, type: 'frame.ready', payload: { shotId: 's02', frame: 12 } });
  assert.equal(early.framesState.selectedShotId, 's02', 'Surface 1 仍会自动选中 s02');
  assert.equal(early.framesState.selectedFrame, 12);
  assert.equal(early.probeController.overlay.shotId, 's01', 'dirty overlay 不得被自动切换迁移/重置');
  assert.equal(early.probeController.overlay.frame, 0);
  assert.equal(early.probeController.overlay.ops.length, 1, '首帧前的在编编辑必须保留');
  assert.equal(early.audioMixer.getSnapshot().frame, 0);
  early.dispose();
});

test('Bearer auth SSE: createWorkbenchApp.connect() authenticates against createV4HttpServer(authToken) and disposes cleanly', async (t) => {
  const server = createV4HttpServer({ authToken: 'secret-tok' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { 'content-type': 'application/json', authorization: 'Bearer secret-tok' };

  const openRes = await fetch(`${baseUrl}/v1/films`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      id: 'f_auth_sse',
      spec: {
        irVersion: '1.0',
        seed: 1,
        output: { size: [1280, 720], fps: '24/1', frames: 24 },
        shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
      },
    }),
  });
  assert.equal(openRes.status, 201);

  const unauthRes = await fetch(`${baseUrl}/v1/films/f_auth_sse/events?once=true`);
  assert.equal(unauthRes.status, 401);

  const app = createWorkbenchApp({
    filmId: 'f_auth_sse',
    baseUrl,
    token: 'secret-tok',
    fetchImpl: globalThis.fetch,
  });
  t.after(() => app.dispose());

  app.connect();
  const put1 = await fetch(`${baseUrl}/v1/films/f_auth_sse/film`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      baseRev: 1,
      shotId: 's01',
      ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_v2.mjs' }],
    }),
  });
  assert.equal(put1.status, 200);

  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && (!app.eventsState.connected || app.eventsState.rev < 2)) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(app.eventsState.connected, true);
  assert.equal(app.eventsState.rev, 2);
  assert.equal(app.framesState.rev, 2);
  assert.ok(app.eventsState.lastEventId >= 1);

  // Live push on the already-open authenticated SSE stream (not just initial replay)
  const put2 = await fetch(`${baseUrl}/v1/films/f_auth_sse/film`, {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      baseRev: 2,
      shotId: 's01',
      ops: [{ op: 'set', path: 'shots/s01/module', value: 's01_v3.mjs' }],
    }),
  });
  assert.equal(put2.status, 200);
  const deadline2 = Date.now() + 2000;
  while (Date.now() < deadline2 && app.eventsState.rev < 3) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(app.eventsState.rev, 3);
  assert.equal(app.framesState.rev, 3);
  app.dispose();
});

test('connectEventsStream boundary: token uses fetch SSE with Bearer/Last-Event-ID/reconnect; blank token uses EventSourceImpl', async () => {
  // 1. Blank/whitespace token stays on EventSourceImpl and never calls fetchImpl
  for (const blankTok of [undefined, '', '   ']) {
    const seen = [];
    class StubES {
      constructor(url, init) { this.url = url; this.init = init; seen.push(this); }
      addEventListener() {}
      close() { this.closed = true; }
    }
    const conn = connectEventsStream({
      baseUrl: 'http://127.0.0.1:9000',
      filmId: 'f_blank',
      lastEventId: 4,
      token: blankTok,
      EventSourceImpl: StubES,
      fetchImpl: () => { throw new Error('fetchImpl must not be called without token'); },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].init.headers['Last-Event-ID'], '4');
    conn.close();
    assert.equal(seen[0].closed, true);
  }

  // 2. Non-empty token uses streaming fetch SSE, parses chunked frames, and reconnects with Last-Event-ID
  const enc = new TextEncoder();
  const requests = [];
  const timers = new Map();
  let nextTid = 1;
  let cancelledCount = 0;
  let attempt = 0;
  let holdAbortSignal = null;

  const mockFetch = (url, init) => {
    attempt += 1;
    requests.push({ url, headers: init.headers, signal: init.signal });
    if (attempt === 1) {
      return Promise.resolve({ ok: false, status: 503, body: { cancel: async () => {} } });
    }
    if (attempt === 2) {
      const splitUtf8 = enc.encode('中文');
      const streamChunks = [
        enc.encode(': keepalive\r\n'),
        enc.encode('id: 7\r\nevent: frame.ready\r\ndata: {"type":"frame.ready",\r\n'),
        enc.encode('data: "payload":{"shotId":"s01","frame":9,"note":"'),
        splitUtf8.slice(0, 2),
        Buffer.concat([splitUtf8.slice(2), enc.encode('"}}\r\n\r\n')]),
        enc.encode('id: 11\nevent: job.state\ndata: {"jobId":"j_9","status":"done"}\n\n'),
      ];
      let idx = 0;
      const body = {
        getReader: () => ({
          async read() {
            if (idx < streamChunks.length) return { done: false, value: streamChunks[idx++] };
            return { done: true, value: undefined };
          },
          async cancel() { cancelledCount += 1; },
        }),
      };
      return Promise.resolve({ ok: true, status: 200, body });
    }
    holdAbortSignal = init.signal;
    let releaseRead;
    let replayed = false;
    return Promise.resolve({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          // 重连时多要回的那最后一条（序号 11）先到，之后一直挂着
          read: () => {
            if (replayed) return new Promise((r) => { releaseRead = r; });
            replayed = true;
            return Promise.resolve({ done: false, value: enc.encode('id: 11\nevent: job.state\ndata: {"jobId":"j_9","status":"done"}\n\n') });
          },
          cancel: async () => { cancelledCount += 1; releaseRead?.({ done: true, value: undefined }); },
        }),
      },
    });
  };

  const events = [];
  let opens = 0;
  let errors = 0;
  const conn = connectEventsStream({
    baseUrl: 'http://127.0.0.1:9000',
    filmId: 'f_tok',
    token: '  tok_abc  ',
    fetchImpl: mockFetch,
    EventSourceImpl: function ThrowingES() { throw new Error('EventSource must not be used when token is set'); },
    setTimeoutImpl: (fn) => { const id = nextTid++; timers.set(id, fn); return id; },
    clearTimeoutImpl: (id) => { timers.delete(id); },
    onOpen: () => { opens += 1; },
    onError: () => { errors += 1; },
    onEvent: (ev) => events.push(ev),
  });

  // Wait for attempt 1 (503) to fail and schedule reconnect
  for (let i = 0; i < 10 && timers.size === 0; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests[0].headers.Accept, 'text/event-stream');
  assert.equal(requests[0].headers.Authorization, 'Bearer tok_abc');
  assert.equal(requests[0].headers['Last-Event-ID'], undefined);
  assert.equal(errors, 1);
  assert.equal(timers.size, 1);

  // Trigger reconnect -> attempt 2 delivers multi-line SSE + UTF-8 split across chunks, then ends
  const t1 = [...timers.keys()][0];
  const fn1 = timers.get(t1);
  timers.delete(t1);
  fn1();
  for (let i = 0; i < 20 && timers.size === 0; i++) await new Promise((r) => setTimeout(r, 0));

  assert.equal(opens, 1);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { seq: 7, type: 'frame.ready', payload: { shotId: 's01', frame: 9, note: '中文' } });
  assert.deepEqual(events[1], { seq: 11, type: 'job.state', payload: { jobId: 'j_9', status: 'done' } });
  assert.equal(conn.getLastEventId(), 11);

  // Trigger reconnect -> attempt 3 多要回最后一条（控制面没有新事件时不先回响应头，要让它立刻有东西可发）：
  // 带 Last-Event-ID: 10 和 ?since=10；重放回来的序号 11 按序号丢掉，不再报一遍。
  const t2 = [...timers.keys()][0];
  const fn2 = timers.get(t2);
  timers.delete(t2);
  fn2();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests[2].url, 'http://127.0.0.1:9000/v1/films/f_tok/events?since=10');
  assert.equal(requests[2].headers['Last-Event-ID'], '10');
  assert.equal(requests[2].headers.Authorization, 'Bearer tok_abc');
  assert.equal(opens, 2);
  assert.equal(events.length, 2, '重放回来的最后一条不重复报');
  assert.equal(conn.getLastEventId(), 11);

  const errorsBeforeClose = errors;
  conn.close();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(holdAbortSignal.aborted, true);
  assert.equal(cancelledCount, 1, 'close() must cancel active ReadableStream reader');
  assert.equal(timers.size, 0);
  assert.equal(errors, errorsBeforeClose, 'close() must not emit onError or schedule reconnect');

  // Verify close() clears pending reconnect timer on HTTP 401
  const pendingTimers = new Set();
  const conn401 = connectEventsStream({
    baseUrl: 'http://127.0.0.1:9000',
    filmId: 'f_401',
    token: 'bad_tok',
    fetchImpl: async () => ({ ok: false, status: 401, body: { cancel: async () => {} } }),
    setTimeoutImpl: (fn) => { const id = nextTid++; pendingTimers.add(id); void fn; return id; },
    clearTimeoutImpl: (id) => { pendingTimers.delete(id); },
  });
  for (let i = 0; i < 10 && pendingTimers.size === 0; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(pendingTimers.size, 1);
  conn401.close();
  assert.equal(pendingTimers.size, 0, 'close() must clear pending reconnect timer');
});

test('createAuthImageLoader：非法 / 不透明 baseUrl 时 resolveProtectedUrl Fail-Closed，绝不把 Bearer 带到外站', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, blob: async () => ({}) }; };
  class FakeURL extends URL {
    static createObjectURL() { return 'blob:fake'; }
    static revokeObjectURL() {}
  }
  for (const baseUrl of ['//evil.example', 'not a url', 'data:text/plain,x', 'file:///etc']) {
    const loader = createAuthImageLoader({ token: 't', baseUrl, fetchImpl, URLImpl: FakeURL, maxCacheEntries: 8 });
    const img = { dataset: {} };
    await loader.bindImage(img, '/v1/films/f1/artifacts/a.webp');
    assert.deepEqual(calls, [], `baseUrl=${baseUrl} 时不得发起任何特权请求`);
    assert.equal(img.src, '/v1/films/f1/artifacts/a.webp', 'Fail-Closed 时退回原始相对 URL，不带 Bearer');
    loader.dispose();
  }
  const ok = createAuthImageLoader({ token: 't', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL, maxCacheEntries: 8 });
  const img = { dataset: {} };
  await ok.bindImage(img, '/v1/films/f1/artifacts/a.webp');
  assert.deepEqual(calls, ['https://api.example.com/v1/films/f1/artifacts/a.webp'], '合法 baseUrl 仍放行同源 /v1/');
  ok.dispose();
});

test('createAuthImageLoader：rev 版本化缓存键——同 URL 不同 rev 各取一次，同 rev 命中缓存', async () => {
  const calls = [];
  let n = 0;
  class FakeURL extends URL {
    static createObjectURL() { return `blob:fake-${n++}`; }
    static revokeObjectURL() {}
  }
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, blob: async () => ({}) }; };
  const loader = createAuthImageLoader({ token: 't', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL, maxCacheEntries: 8 });
  await loader.bindImage({ dataset: {} }, '/v1/x.webp', 1);
  await loader.bindImage({ dataset: {} }, '/v1/x.webp', 2);
  await loader.bindImage({ dataset: {} }, '/v1/x.webp', 1);
  assert.equal(calls.length, 2, `rev=1 与 rev=2 各取一次、同 rev 命中缓存，实得 ${calls.length}`);
  loader.dispose();
});

test('createAuthImageLoader：极小 maxCacheEntries 下并发绑定不淘汰「已建未绑定」的 URL', async () => {
  const created = [], revoked = [];
  let n = 0;
  class FakeURL extends URL {
    static createObjectURL() { const u = `blob:fake-${n++}`; created.push(u); return u; }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  const gates = [];
  const fetchImpl = () => new Promise((res) => gates.push(() => res({ ok: true, blob: async () => ({}) })));
  const loader = createAuthImageLoader({ token: 't', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL, maxCacheEntries: 1 });
  const imgA = { dataset: {} }, imgB = { dataset: {} };
  const pA = loader.bindImage(imgA, '/v1/a.webp', 1);
  const pB = loader.bindImage(imgB, '/v1/b.webp', 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gates.length, 2, '两个请求都应已发起');
  gates[0](); gates[1]();
  await Promise.all([pA, pB]);
  assert.ok(imgA.src && imgB.src && imgA.src !== imgB.src, '两个并发绑定都应拿到各自的对象 URL（pin 保护未绑定 URL 不被提前淘汰）');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(loader.cache.size <= 1, `绑定结算后必须补淘汰回到上界 1，实得 ${loader.cache.size}`);
  loader.dispose();
});

test('createAuthImageLoader：大批并发绑定结算后必须补淘汰恢复缓存上界（不因临时 pin 永久超限）', async () => {
  let n = 0;
  class FakeURL extends URL {
    static createObjectURL() { return `blob:fake-${n++}`; }
    static revokeObjectURL() {}
  }
  const fetchImpl = async () => ({ ok: true, blob: async () => ({}) });
  const loader = createAuthImageLoader({ token: 't', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL, maxCacheEntries: 2 });
  const imgs = Array.from({ length: 100 }, () => ({ dataset: {} }));
  await Promise.all(imgs.map((img, i) => loader.bindImage(img, `/v1/img-${i}.webp`, 1)));
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(loader.cache.size <= 2, `100 并发绑定结算后缓存必须回到上界 2，实得 ${loader.cache.size}`);
  loader.dispose();
});

// EXP-PR205-P2-2 定向反事实：时序刻意让两次 createObjectURL 先于第一个 img.src setter，
// 补淘汰只能在「已 createObjectURL 但尚未绑定到 img」的阶段保护 pin；img.src 赋值那一刻
// 对象 URL 绝不能已被 revoke（浏览器随后才读 blob）。去掉 createAuthImageLoader 里的
// pinned.add(objUrl) 时，fake-0 会在 imgB 的 setCacheEntry 里被当作未绑定条目提前淘汰，
// 使 imgA 赋值瞬间的 revokedAtAssign 翻红（旧 37/37、8/8 证据漏检点）。
// 注：本用例只锁定「赋值瞬间未 revoke + 结算后缓存上界」，不要求已赋值的旧 URL 跨结算永久存活。
test('createAuthImageLoader：img.src 赋值时对象 URL 必须未被 revoke（补淘汰不得回收已绑定 URL，去 pinned.add 必红）', async () => {
  const created = [], revoked = [];
  let n = 0;
  class FakeURL extends URL {
    static createObjectURL() { const u = `blob:fake-${n++}`; created.push(u); return u; }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  // 同步 blob gate：两次 createObjectURL 一定先于第一个 setter（bindImage 的 pending 链）。
  const gates = [];
  const fetchImpl = () => new Promise((res) => gates.push(() => res({ ok: true, blob: async () => ({}) })));
  const loader = createAuthImageLoader({ token: 't', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL, maxCacheEntries: 1 });
  const imgA = { dataset: {} }, imgB = { dataset: {} };
  const srcAtAssignA = [];
  Object.defineProperty(imgA, 'src', {
    get() { return this._src ?? ''; },
    set(v) { this._src = v; srcAtAssignA.push({ url: v, revokedAtAssign: revoked.includes(v) }); },
  });
  const pA = loader.bindImage(imgA, '/v1/a.webp', 1);
  const pB = loader.bindImage(imgB, '/v1/b.webp', 1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gates.length, 2, '两个请求都应已发起');
  // 释放两个同步 gate：A 先 createObjectURL(fake-0) 并入缓存，B 再 createObjectURL(fake-1)。
  gates[0](); gates[1]();
  await Promise.all([pA, pB]);
  // 断言 1（去 pin 必红）：imgA 的 src setter 执行那一刻，其对象 URL 绝不能已被 revoke。
  assert.equal(srcAtAssignA.length, 1, 'imgA 必须恰好被赋值一次 src');
  assert.equal(srcAtAssignA[0].revokedAtAssign, false, 'img.src 赋值那一刻对象 URL 绝不能已被 revoke（浏览器随后才读 blob）');
  // 断言 2：绑定结算 → 微任务补淘汰后，缓存必须回到上界 1，不得因临时 pin 永久超限。
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(loader.cache.size <= 1, `补淘汰必须恢复上界 1，实得 ${loader.cache.size}`);
  // 断言 3：淘汰收口确已发生——两条各建一次，上界 1 下恰有一条被回收；
  // 缓存中保留的那条必须仍存活（未被 revoke），淘汰只打在上界之外的那条。
  assert.equal(created.length, 2, '必须恰好两次 createObjectURL（先于第一个 setter 登记）');
  assert.equal(revoked.length, 1, `上界 1 下补淘汰必须恰好回收一条，revoked=${JSON.stringify(revoked)}`);
  const kept = loader.cache.values().next().value;
  assert.ok(kept && !revoked.includes(kept), `缓存保留条目不得已被 revoke，kept=${kept} revoked=${JSON.stringify(revoked)}`);
  loader.dispose();
});

// EXP-PR205-P2-1 单元层：审批真实结果必须回传视图；失败/在途保留签名草稿，成功只清同一份草稿。
function makeApprovalDomStub() {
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
  Object.assign(doc, { createElement: make, createElementNS: (_ns, tag) => make(tag) });
  return { doc, frames: make('div') };
}

function signerInputOf(rootEl) {
  const inputs = rootEl.querySelectorAll('input').filter((n) => n.className === 'wb-input' && n.dataset?.approvalId);
  return inputs[0] ?? null;
}

function approveBtnOf(rootEl) {
  const btns = rootEl.querySelectorAll('button').filter((n) => n.dataset?.decision === 'approve');
  return btns[0] ?? null;
}

test('EXP-PR205-P2-1 单元：审批失败后 frame.ready 重渲保留签名草稿，且 handler 必须拿到真实结果', async () => {
  const dom = makeApprovalDomStub();
  const state = createFramesState({ filmId: 'f_p2_1' });
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2fail', kind: 'spend', estCostUsd: 12 });
  let handlerCalls = 0;
  let release = null;
  let result = { ok: true, status: 200 };
  const handlers = {
    onSubmitApproval: (p) => {
      handlerCalls += 1;
      return new Promise((res) => { release = () => res(result); });
    },
  };
  const view = mountFramesSurface(dom.frames, state, handlers);

  const input = signerInputOf(dom.frames);
  assert.ok(input, '审批卡片必须渲染签名输入框');
  input.value = '  人类签名A  ';
  input.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  assert.equal(handlerCalls, 1, '点击 Approve 必须调用 onSubmitApproval 恰好一次');

  // 在途期间来一帧 frame.ready → app 层会 framesView.render()：重建 DOM 后草稿必须原样恢复。
  ingestFrameReady(state, { shotId: 's01', frame: 0, anchorKinds: ['shot-mid'] });
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '  人类签名A  ', '在途重渲后签名草稿必须原样保留（含空白）');

  // 失败结算（!res.ok）：草稿仍保留，重渲后可直接重试。
  result = { ok: false, status: 409 };
  release();
  await new Promise((r) => setTimeout(r, 0));
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '  人类签名A  ', '提交失败后草稿必须保留供重试，绝不随 Promise settle 无条件清除');
});

test('EXP-PR205-P2-1 单元：成功结算只清同一审批的草稿，之后新输入必须保留', async () => {
  const dom = makeApprovalDomStub();
  const state = createFramesState({ filmId: 'f_p2_1b' });
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2ok', kind: 'paint', estCostUsd: 8 });
  let resolveFn = null;
  const handlers = { onSubmitApproval: () => new Promise((res) => { resolveFn = res; }) };
  const view = mountFramesSurface(dom.frames, state, handlers);

  const input = signerInputOf(dom.frames);
  input.value = '  签名B  ';
  input.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  resolveFn({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  view.render();
  // 成功后该审批已解决（不再 pending）：若同卡片重渲（例如另有 pending），草稿必须已清。
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2ok', kind: 'paint', estCostUsd: 8 });
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '', '成功结算必须清掉该审批自身的旧草稿');

  const input2 = signerInputOf(dom.frames);
  input2.value = '签名C-后续编辑';
  input2.dispatch('input');
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '签名C-后续编辑', '成功结算不得影响之后的新编辑（草稿只清同一份）');
});

test('EXP-PR205-P2-1 单元：延迟成功——请求在途后同审批的新编辑必须保留（含逐字重输同样文本）', async () => {
  const dom = makeApprovalDomStub();
  const state = createFramesState({ filmId: 'f_p2_1c' });
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2flight', kind: 'spend', estCostUsd: 20 });
  let resolveFn = null;
  const handlers = { onSubmitApproval: () => new Promise((res) => { resolveFn = res; }) };
  const view = mountFramesSurface(dom.frames, state, handlers);

  // 场景 1：A 发出后在途重新编辑 → 延迟成功不得清掉这份新草稿（身份比较，非字符串比较）。
  const input = signerInputOf(dom.frames);
  input.value = '在途签名A';
  input.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  input.value = '在途签名A-新编辑';
  input.dispatch('input');
  resolveFn({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2flight', kind: 'spend', estCostUsd: 20 });
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '在途签名A-新编辑', '延迟成功只能清提交快照那一份，在途新编辑必须原样保留');

  // 场景 2：逐字重输同样文本——旧请求的成功结算也不得清掉这份「内容相同但身份不同」的草稿。
  const input2 = signerInputOf(dom.frames);
  input2.value = '在途签名A';
  input2.dispatch('input');
  resolveFn({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2flight', kind: 'spend', estCostUsd: 20 });
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '在途签名A', '内容相同的在途新输入也绝不被旧结算按字符串相等误清');

  // 对照：无在途新编辑时，成功结算照常清掉草稿本身。
  const input3 = signerInputOf(dom.frames);
  input3.value = '无在途编辑';
  input3.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  resolveFn({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2flight', kind: 'spend', estCostUsd: 20 });
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '', '没有在途新编辑时成功结算必须清掉该审批自身的草稿');
});

test('EXP-PR205-P2-1 集成：createWorkbenchApp 的 onSubmitApproval 必须回传真实结果（失败不得吞成 undefined）', async () => {
  const dom = makeApprovalDomStub();
  const rootStub = { querySelector: (sel) => (sel === '#surface-frames' ? dom.frames : null) };
  const gates = [];
  const fetchImpl = (url, init = {}) => new Promise((res) => {
    gates.push(() => res(String(url).includes('/approvals/') ? { ok: false, status: 409, json: async () => ({ error: 'conflict' }) } : { ok: true, status: 200, json: async () => ({}) }));
    void init;
  });
  const app = createWorkbenchApp({ rootEl: rootStub, filmId: 'f_p2i', baseUrl: 'https://api.example.com', fetchImpl });
  app.handleEvent({ seq: 1, type: 'approval.requested', payload: { approvalId: 'ap_p2int', kind: 'spend', estCostUsd: 3 } });

  const input = signerInputOf(dom.frames);
  assert.ok(input, '集成路径必须渲染出审批卡片');
  input.value = '签名D';
  input.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  // 审批请求经 fetchImpl 门控：放行并等待真实结算传回视图层。
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(gates.length >= 1, '点击 Approve 必须真实发出审批请求');
  gates.forEach((g) => g());
  await new Promise((r) => setTimeout(r, 5));
  // 失败结算后重渲：草稿必须仍在（真实 !ok 结果已被视图层拿到，而非被 catch 吞掉）。
  app.handleEvent({ seq: 2, type: 'frame.ready', payload: { shotId: 's01', frame: 0, anchorKinds: ['shot-mid'] } });
  assert.equal(signerInputOf(dom.frames).value, '签名D', '审批失败经真实结果传回后，签名草稿必须保留');
  app.imageLoader?.dispose?.();
});

test('EXP-PR205-P2-1 单元：同文恢复场景——独立点击发出第二个请求，逐字重输的在途新请求结算前必须真实保留，成功结算按各自 Promise 独立清（仅比文本实现必红）', async () => {
  const dom = makeApprovalDomStub();
  const state = createFramesState({ filmId: 'f_p2_1d' });
  ingestApprovalEvent(state, 'approval.requested', { approvalId: 'ap_p2same', kind: 'spend', estCostUsd: 20 });
  const gates = [];
  const handlers = { onSubmitApproval: () => new Promise((res) => gates.push(res)) };
  const view = mountFramesSurface(dom.frames, state, handlers);

  // 第 1 次点击：真实发出第 1 个请求（gates[0]），提交草稿为对象 D1。
  const input1 = signerInputOf(dom.frames);
  input1.value = '同文签名';
  input1.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  assert.equal(gates.length, 1, '第一次点击必须发出第一个请求');

  // 重渲（模拟在途期间 app 层 framesView.render()）后还是同一个签名框：草稿文本与 D1 内容逐字相同。
  view.render();
  const input2 = signerInputOf(dom.frames);
  assert.equal(input2, input1, '重渲不得重建签名输入框：重建会丢焦点、打断输入法组字');
  assert.equal(input2.value, '同文签名', '重渲后草稿文本必须原样恢复');
  // 独立点击触发第 2 个请求：input 事件登记新的不可变草稿对象（文本相同、身份不同），
  // 此刻第 2 个请求真实在途（gates[1] 未放行），旧请求的结算快照仍是 D1。
  input2.value = '同文签名';
  input2.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  assert.equal(gates.length, 2, '第二次点击必须发出第二个独立请求（不得复用已结算的 resolver）');

  // 明确结算第 1 个请求（成功）：只清提交快照那一份；第 2 份「内容相同、身份不同」
  // 的在途草稿必须原样保留——仅按 .text 比较的实现会在这一断言翻红。
  gates[0]({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '同文签名', '第 1 个请求结算后，第 2 个在途请求的同文草稿必须原样保留');

  // 第 2 个请求成功结算：清掉它自己的快照草稿。
  gates[1]({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '', '第 2 个请求结算后其自身草稿必须被清掉');

  // 同 ID 重开草稿：成功清草稿之后重新输入并再次点击，独立第 3 个请求照常发出、结算后照常清。
  const input3 = signerInputOf(dom.frames);
  input3.value = '同文签名-重开';
  input3.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  assert.equal(gates.length, 3, '同 ID 重开后新点击必须发出新的独立请求');
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '同文签名-重开', '第 3 个请求在途期间草稿必须保留');
  gates[2]({ ok: true, status: 200 });
  await new Promise((r) => setTimeout(r, 0));
  view.render();
  assert.equal(signerInputOf(dom.frames).value, '', '第 3 个请求结算后草稿必须清掉（同 ID 重开闭环）');
});

test('EXP-PR205-P2-1 集成：真实 app 成功结算后同 ID 重开——第 2 次点击必须发出第二个真实请求并成功清草稿（不得被吞成 undefined）', async () => {
  const dom = makeApprovalDomStub();
  const rootStub = { querySelector: (sel) => (sel === '#surface-frames' ? dom.frames : null) };
  const gates = [];
  const approvals = [];
  const fetchImpl = (url, init = {}) => new Promise((res) => {
    gates.push(() => {
      if (String(url).includes('/approvals/')) {
        approvals.push(JSON.parse(String(init.body ?? '{}')));
        res({ ok: true, status: 200, json: async () => ({ ok: true, status: 'approved' }) });
      } else {
        res({ ok: true, status: 200, json: async () => ({}) });
      }
    });
  });
  const app = createWorkbenchApp({ rootEl: rootStub, filmId: 'f_p2i2', baseUrl: 'https://api.example.com', fetchImpl });
  app.handleEvent({ seq: 1, type: 'approval.requested', payload: { approvalId: 'ap_p2int2', kind: 'spend', estCostUsd: 3 } });

  // 第 1 轮：输入 → 点击 → 放行 → 真实成功结算（app 层回传 { ok:true }）。
  const input1 = signerInputOf(dom.frames);
  assert.ok(input1, '集成路径必须渲染出审批卡片');
  input1.value = '签名E';
  input1.dispatch('input');
  approveBtnOf(dom.frames).dispatch('click');
  assert.ok(gates.length >= 1, '第 1 次点击必须真实发出审批请求');
  gates.splice(0).forEach((g) => g());
  await new Promise((r) => setTimeout(r, 5));
  // 成功结算后 app 层 ingest approval.resolved + renderAll：卡片应已移除，草稿被清。
  assert.equal(signerInputOf(dom.frames), null, '真实成功结算后审批卡片必须移除');
  assert.equal(approvals.length, 1, `必须真实收到 1 次审批请求，实得 ${approvals.length}`);
  assert.equal(approvals[0].signedBy, '签名E', '审批请求必须携带签名人');

  // 同 ID 重开：再次收到 approval.requested → 卡片重渲（空草稿）→ 输入并点击。
  app.handleEvent({ seq: 2, type: 'approval.requested', payload: { approvalId: 'ap_p2int2', kind: 'spend', estCostUsd: 3 } });
  const input2 = signerInputOf(dom.frames);
  assert.ok(input2, '同 ID 重开后审批卡片必须重新渲染');
  assert.equal(input2.value, '', '重开后的草稿必须为空（旧草稿不残留）');
  input2.value = '签名E-重开';
  input2.dispatch('input');
  const before = gates.length;
  approveBtnOf(dom.frames).dispatch('click');
  assert.ok(gates.length > before, '同 ID 重开后必须能再次真实发出第 2 个审批请求');
  gates.splice(0).forEach((g) => g());
  await new Promise((r) => setTimeout(r, 5));
  // 区分「未返回值被吞」与「真实成功」：第 2 次请求确实到达 fetchImpl 且结算为 ok。
  // 卡片先于结果回传移除（approval.resolved 触发重渲时已从待处理表删除），
  // 即使 handler 把成功结果吞成 undefined 卡片也照样消失——因此「卡片消失」本身
  // 不能证明结果回传，须以同 ID 重开后草稿框为空断言第二份签名未残留。
  assert.equal(approvals.length, 2, `同 ID 重开后必须真实收到第 2 次审批请求，实得 ${approvals.length}`);
  assert.equal(approvals[1].signedBy, '签名E-重开', '第 2 次审批请求必须携带新签名人');
  assert.equal(signerInputOf(dom.frames), null, '第 2 次真实成功结算后卡片必须移除（卡片先于结果回传由 resolved 重渲移除）');
  app.handleEvent({ seq: 3, type: 'approval.requested', payload: { approvalId: 'ap_p2int2', kind: 'spend', estCostUsd: 3 } });
  const input3 = signerInputOf(dom.frames);
  assert.ok(input3, '第二次结算后再次打开同一审批');
  assert.equal(input3.value, '', '第二次结算后同 ID 再打开不应残留第二份签名');
  app.imageLoader?.dispose?.();
});

test('createProbeController：resetOverlay 清空 lastProbe（丢弃后预览随之消失）', async () => {
  const fetchImpl = async (_url, init = {}) => (init.method === 'POST'
    ? { ok: true, status: 200, json: async () => ({ ok: true, rev: 2, frameUrl: '/v1/x.webp' }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, rev: 2 }) });
  const ctl = createProbeController({ filmId: 'f1', shotId: 's01', baseRev: 1, fetchImpl });
  await ctl.dispatchProbe();
  assert.ok(ctl.stats.lastProbe, 'probe 成功后应有 lastProbe');
  ctl.resetOverlay();
  assert.equal(ctl.stats.lastProbe, null, 'resetOverlay 必须清空 lastProbe');
});

test('记录：作业开始和结束各占一行，失败带报错原文；连出的帧并成一行；头一回连上不记', () => {
  const state = createEventsState({ filmId: 'f1' });
  const push = (type, payload, timestamp) => reduceWorkbenchEvent(state, { type, payload, timestamp });
  push('job.state', { jobId: 'j1', action: 'render', status: 'running' }, '2026-12-14T03:00:00Z');
  push('job.state', { jobId: 'j1', action: 'render', status: 'running', stage: 'encode' }, '2026-12-14T03:00:01Z');
  push('farm.slice.progress', { jobId: 'j1', sliceId: 'a', progress: 0.5 });
  assert.equal(state.log.length, 1, '同一个状态的补充改在原来那一行上');
  assert.deepEqual(
    (({ text, note, progress, live }) => ({ text, note, progress, live }))(describeLogEntry(state.log[0])),
    { text: '开始出片', note: 'encode · j1', progress: 0.5, live: true },
  );
  push('job.state', { jobId: 'j1', status: 'failed', error: { code: 'ENV_BACKEND_MISSING', message: '没有渲染后端' } }, '2026-12-14T03:00:03Z');
  assert.equal(state.log.length, 2);
  assert.equal(describeLogEntry(state.log[0]).live, false, '结束之后开始那一行不再算进行中');
  const failed = describeLogEntry(state.log[1]);
  assert.equal(failed.text, '出片失败');
  assert.equal(failed.note, '用了 3.0 秒 · j1');
  assert.match(failed.raw, /ENV_BACKEND_MISSING.*没有渲染后端/);

  push('frame.ready', { shotId: 's01', frame: 3 });
  push('frame.ready', { shotId: 's01', frame: 4 });
  const frames = state.log.filter((e) => e.kind === 'frames');
  assert.equal(frames.length, 1);
  assert.equal(describeLogEntry(frames[0]).text, '出了 2 帧，最新');
  assert.equal(describeLogEntry(frames[0]).jumps[0].frame, 4);

  const before = state.log.length;
  noteLink(state, true, 1);
  assert.equal(state.log.length, before, '头一回连上不记（否则会排在回放的旧事件前面）');
  noteLink(state, false, 2);
  noteLink(state, false, 3);
  noteLink(state, true, 4);
  assert.deepEqual(state.log.slice(before).map((e) => describeLogEntry(e).text), ['连接断了，正在重连', '重新连上了']);
});

test('layoutFromFilm：从影片文档取画幅比例和各镜头的帧范围，形状不对的一律不要', () => {
  const layout = layoutFromFilm({ ok: true, doc: { output: { size: [1080, 1920] }, shots: [
    { id: 's01', in: 0, out: 24 }, { id: 's02', in: 24, out: 48 }, { id: 'bad', in: 5, out: 5 }, { in: 0, out: 9 },
  ] } });
  assert.equal(layout.aspect, 1080 / 1920);
  assert.deepEqual([...layout.shotRanges], [['s01', [0, 24]], ['s02', [24, 48]]]);
  assert.equal(layoutFromFilm({ ok: true, doc: { shots: [] } }).aspect, null);
  assert.equal(layoutFromFilm({ ok: false, error: {} }), null);
  assert.equal(layoutFromFilm(null), null);
});

test('试渲面：放弃之后能恢复一次；没连上后台时画框里显示原文', async () => {
  const { doc } = makeApprovalDomStub();
  const root = doc.createElement('div');
  const ctl = createProbeController({
    filmId: 'f1', shotId: 's01', baseRev: 1,
    cards: [{ as: 'cam', use: 'camera.orbit@1', params: { distance: 4 } }],
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  const view = mountProbeSurface(root, ctl);
  ctl.setCardParam('cam', 'distance', 6.5).catch(() => {});
  view.render();
  const discard = () => root.querySelectorAll('.wb-btn-quiet')[0];
  const commit = () => root.querySelectorAll('.wb-btn-primary')[0];
  assert.equal(discard().textContent, '放弃');
  assert.equal(commit().disabled, false);

  discard().dispatch('click');
  assert.equal(ctl.overlay.ops.length, 0);
  assert.equal(discard().textContent, '恢复改动');
  assert.equal(commit().disabled, true, '没有改动时提交不可点');

  discard().dispatch('click');
  assert.deepEqual(ctl.overlay.ops.map((op) => op.value), [6.5]);
  assert.equal(discard().textContent, '放弃');

  await assert.rejects(ctl.dispatchProbe());
  assert.equal(ctl.stats.lastProbe.status, 0);
  view.render();
  assert.match(root.querySelectorAll('.wb-probe-error')[0].textContent, /没连上后台服务：fetch failed/);
});

test('换镜头：手上有没提交的改动时先问一句，人说不换就什么都不动', () => {
  const dom = makeApprovalDomStub();
  const probeRoot = dom.doc.createElement('div');
  const answers = [];
  let allow = false;
  const app = createWorkbenchApp({
    rootEl: { querySelector: (sel) => (sel === '#surface-probe' ? probeRoot : null) },
    filmId: 'f_leave', initialShotId: 's01',
    cardsByShot: { s01: [{ as: 'cam', use: 'camera.orbit@1', params: { distance: 4 } }], s02: [] },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true }),
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
    confirmImpl: (message) => { answers.push(message); return allow; },
  });
  const select = probeRoot.querySelectorAll('select')[0];
  const pick = (shotId) => { select.value = shotId; select.dispatch('change'); };

  app.probeController.setCardParam('cam', 'distance', 6).catch(() => {});
  pick('s02');
  assert.equal(answers.length, 1);
  assert.match(answers[0], /s01 有 1 处改动还没提交，换到 s02 会丢掉/);
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.ops.length, 1, '人说不换，改动必须原样留着');
  assert.equal(select.value, 's01', '下拉框回到原来的镜头');

  allow = true;
  pick('s02');
  assert.equal(app.probeController.overlay.shotId, 's02');
  assert.equal(app.probeController.overlay.frame, 24, '换镜头落到那个镜头的第一帧');

  pick('s01');
  assert.equal(answers.length, 2, '没有改动时换镜头不问');
  app.dispose();
});

// 审查退回过的一类：换镜头前的确认只看了点击带来的镜头号，镜头号是后来才补上的入口就漏问了。
// 下面两条守住“不管从哪个入口换镜头，有没提交的改动就先问；人说不换，改动和左右两边的选中都不动”。
function mountAppWithUnsavedEdit() {
  const dom = makeApprovalDomStub();
  const roots = { '#surface-frames': dom.doc.createElement('div'), '#surface-events': dom.doc.createElement('div'), '#surface-probe': dom.doc.createElement('div') };
  const asked = [];
  const app = createWorkbenchApp({
    rootEl: { querySelector: (sel) => roots[sel] ?? null },
    filmId: 'f_guard', initialShotId: 's01',
    cardsByShot: { s01: [{ as: 'cam', use: 'camera.orbit@1', params: { distance: 4 } }], s02: [] },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true }),
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
    confirmImpl: (message) => { asked.push(message); return false; },
  });
  const buttonIn = (sel, text) => roots[sel].querySelectorAll('button').find((b) => b.textContent.startsWith(text));
  return { app, asked, buttonIn };
}

test('换镜头：记录里不带镜头号的帧号，按最后落到的镜头去问；人说不换，改动原样留着', () => {
  const { app, asked, buttonIn } = mountAppWithUnsavedEdit();
  app.probeController.setCardParam('cam', 'distance', 6).catch(() => {});
  // 后台推来别的镜头的帧：左边的选中跟过去了，右边因为有改动留在 s01。
  app.handleEvent({ type: 'frame.ready', payload: { shotId: 's02', frame: 30, rev: 1, url: '/v1/x.webp' } });
  app.handleEvent({ type: 'qa.verdict', payload: { ok: false, layer: 'L1', diagnostics: [{ code: 'x', frame: 30 }] } });
  buttonIn('#surface-events', '0030').dispatch('click');
  assert.equal(asked.length, 1, '换镜头之前必须问一次');
  assert.match(asked[0], /s01 有 1 处改动还没提交，换到 s02 会丢掉/);
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.ops.length, 1);
  app.dispose();
});

test('换镜头：片条上点别的镜头的帧、人说不换，左边的选中也不动，之后也不会绕过确认', () => {
  const { app, asked, buttonIn } = mountAppWithUnsavedEdit();
  app.handleEvent({ type: 'frame.ready', payload: { shotId: 's01', frame: 2, rev: 1, url: '/v1/a.webp' } });
  app.handleEvent({ type: 'frame.ready', payload: { shotId: 's02', frame: 30, rev: 1, url: '/v1/b.webp' } });
  app.probeController.setCardParam('cam', 'distance', 6).catch(() => {});
  buttonIn('#surface-frames', '0030').dispatch('click');
  assert.equal(asked.length, 1);
  assert.equal(app.framesState.selectedShotId, 's01', '人说不换，左边不能已经换过去');
  assert.equal(app.framesState.selectedFrame, 2);
  app.handleEvent({ type: 'qa.verdict', payload: { ok: false, layer: 'L1', diagnostics: [{ code: 'x', frame: 30 }] } });
  buttonIn('#surface-events', '0030').dispatch('click');
  assert.equal(app.probeController.overlay.shotId, 's01');
  assert.equal(app.probeController.overlay.ops.length, 1, '改动不能被悄悄清掉');
  app.dispose();
});

// 验收退回过：输入框里填了值还没确认就换了镜头，旧输入框被拿掉时浏览器补发的 change 把这个值记到了新镜头头上。
test('参数行：换了镜头之后，旧镜头输入框补发的 change 不记到新镜头头上', () => {
  const dom = makeApprovalDomStub();
  const probeRoot = dom.doc.createElement('div');
  const cam = (distance) => [{ as: 'cam', use: 'camera.orbit@1', params: { distance } }];
  const app = createWorkbenchApp({
    rootEl: { querySelector: (sel) => (sel === '#surface-probe' ? probeRoot : null) },
    filmId: 'f_stale', initialShotId: 's01',
    cardsByShot: { s01: cam(4), s02: cam(9) },
    shotRanges: new Map([['s01', [0, 24]], ['s02', [24, 48]]]),
    fetchImpl: async () => okJson({ ok: true }),
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  const paramInput = () => probeRoot.querySelectorAll('.wb-param-row')[0].children.find((c) => c.tagName === 'input');
  const stale = paramInput();
  assert.equal(stale.value, '4');
  app.selectFrame({ shotId: 's02', frame: 24 });
  stale.value = '6.5';
  stale.dispatch('change');
  assert.equal(app.probeController.overlay.shotId, 's02');
  assert.deepEqual(app.probeController.overlay.ops, [], '旧镜头的值不能变成新镜头的改动');
  // 新镜头自己的输入框照常能改。
  paramInput().value = '7';
  paramInput().dispatch('change');
  assert.equal(app.probeController.overlay.ops.length, 1);
  assert.match(app.probeController.overlay.ops[0].path, /^shots\/s02\//);
  app.dispose();
});

// ---------- 整片时间条、后台停了 ----------

// 时间条页面用的控制器替身：只记下被要求换到哪、渲了哪一帧按多宽。
function stripHarness({ ops = [], rev = 1, onSelect = null, bindImage = null, fetchImpl = null } = {}) {
  const { doc } = makeApprovalDomStub();
  const sent = [];
  const selected = [];
  const ctl = {
    overlay: { shotId: 's01', frame: 0, ops, maxWidth: 1440, baseRev: rev },
    stats: { lastProbe: null, pending: false, probing: false },
    dispatchProbe() { sent.push({ frame: ctl.overlay.frame, shotId: ctl.overlay.shotId, width: ctl.overlay.maxWidth }); return Promise.resolve({ ok: true }); },
  };
  const thumbs = [];
  const state = { rev, down: false };
  const view = mountStripSurface(doc, ctl, {
    span: filmSpan(new Map([['s01', [0, 24]], ['s02', [24, 48]]])), fps: 24, aspect: 16 / 9, filmId: 'f1',
    rev: () => state.rev, down: () => state.down,
    ...(bindImage ? { bindImage } : {}),
    fetchImpl: fetchImpl ?? (async (_url, init) => { thumbs.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ preview: { dataUrl: 'data:x' } }) }; }),
    onSelectFrame: (target) => {
      selected.push(target);
      if (onSelect?.(target) === false) return false;
      Object.assign(ctl.overlay, target);
      return undefined;
    },
  });
  const track = view.el.querySelectorAll('.wb-reel-track')[0];
  track.getBoundingClientRect = () => ({ left: 0, width: 480 });
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); };
  return { view, ctl, track, sent, selected, thumbs, state, settle, play: view.el.querySelectorAll('.wb-reel-play')[0] };
}

test('时间条：点一下只要一张和画框一样清楚的；按住拖开之后按小尺寸连着要，松手补一张清楚的', async () => {
  const h = stripHarness();
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 120 });
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 120 });
  await h.settle();
  assert.deepEqual(h.sent, [{ frame: 12, shotId: 's01', width: 1440 }], '点一下就一次请求，照画框的宽度');
  assert.equal(h.view.streaming, false);

  h.sent.length = 0;
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 120 });
  h.track.dispatch('pointermove', { pointerType: 'mouse', clientX: 300 });
  assert.equal(h.view.streaming, true, '拖着的时候算连续换帧');
  await h.settle();
  h.track.dispatch('pointermove', { pointerType: 'mouse', clientX: 360 });
  await h.settle();
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 360 });
  await h.settle();
  assert.deepEqual(h.sent.map((p) => `${p.shotId}:${p.frame}@${p.width}`), ['s01:12@1440', 's02:30@640', 's02:36@640', 's02:36@1440'],
    '按下那一帧照画框的宽度要，拖开之后按小尺寸，松手补一张清楚的');
  assert.equal(h.ctl.overlay.maxWidth, 1440, '小尺寸只管拖动时的那几次请求，画框的宽度原样留着');
  assert.equal(h.track.attrs['aria-valuetext'], '镜头 s02，第 36 帧');
  h.view.dispose();
});

test('时间条：手上有没提交的改动时，拖动、键盘、播放都不出当前镜头；点别的镜头照常先问', async () => {
  const asked = [];
  const h = stripHarness({ ops: [{ op: 'set', path: '/x', value: 1 }], onSelect: (target) => { if (target.shotId !== 's01') { asked.push(target); return false; } return undefined; } });
  // 从本镜头里按下、拖到第二个镜头的位置：停在本镜头最后一帧
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 100 });
  h.track.dispatch('pointermove', { pointerType: 'mouse', clientX: 450 });
  await h.settle();
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 450 });
  await h.settle();
  assert.equal(h.ctl.overlay.frame, 23);
  assert.ok(h.sent.every((p) => p.shotId === 's01' && p.frame <= 23));
  assert.deepEqual(asked, [], '拖动不触发换镜头的确认');
  // 键盘 End 也停在本镜头最后一帧
  h.ctl.overlay.frame = 5;
  h.track.dispatch('keydown', { key: 'End' });
  await h.settle();
  assert.equal(h.ctl.overlay.frame, 23);
  // 播放只在本镜头里
  h.sent.length = 0;
  h.play.dispatch('click');
  await new Promise((r) => setTimeout(r, 120));
  h.play.dispatch('click');
  await h.settle();
  assert.ok(h.sent.length > 0 && h.sent.every((p) => p.shotId === 's01'), JSON.stringify(h.sent));
  // 直接点第二个镜头的位置：这是明确要换镜头，照常去问；人说不换，什么都不动
  h.sent.length = 0;
  const before = h.ctl.overlay.frame;
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 400 });
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 400 });
  await h.settle();
  assert.deepEqual(asked, [{ shotId: 's02', frame: 40 }]);
  assert.equal(h.ctl.overlay.frame, before);
  assert.deepEqual(h.sent, []);
  h.view.dispose();
});

test('时间条：手指竖着滑是翻页，不换帧；横着拖开才换；后台停了时点不动', async () => {
  const h = stripHarness();
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'touch', pointerId: 2, clientX: 200 });
  h.track.dispatch('pointermove', { pointerType: 'touch', clientX: 203 });
  h.track.dispatch('pointercancel', { pointerType: 'touch', pointerId: 2 });
  await h.settle();
  assert.deepEqual(h.sent, [], '竖着滑走，浏览器收回了这一下');
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'touch', pointerId: 2, clientX: 200 });
  h.track.dispatch('pointermove', { pointerType: 'touch', clientX: 240 });
  await h.settle();
  h.track.dispatch('pointerup', { pointerType: 'touch', pointerId: 2, clientX: 240 });
  await h.settle();
  assert.equal(h.ctl.overlay.frame, 24);
  h.sent.length = 0;
  h.state.down = true;
  h.view.render();
  assert.equal(h.play.disabled, true);
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 20 });
  h.track.dispatch('keydown', { key: 'ArrowRight' });
  await h.settle();
  assert.deepEqual(h.sent, []);
  h.view.dispose();
});

test('时间条小图：只在人自己的试渲成功之后、只补人所在的那个镜头；别人改出新版本时不在背后连着要，旧图标成旧的', async () => {
  const h = stripHarness();
  const idle = () => new Promise((r) => setTimeout(r, 420));
  const cells = h.view.el.querySelectorAll('.wb-reel-cell');
  const inShot = (id) => cells.filter((c) => (id === 's01') === (Number(c.textContent) < 24));
  await idle();
  assert.equal(h.thumbs.length, 0, '还没有一次成功的试渲，不要图');
  // 页面一打开自己渲的那一帧：不算人要的
  h.ctl.stats.lastProbe = { ok: true, auto: true, rev: 1, shotId: 's01', frame: 0, data: { rev: 1 } };
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, 0, '一打开自动渲的那一帧不当由头：人什么都没点，页面不在背后连着要图');
  // 人在 s01 上试渲成功
  h.ctl.stats.lastProbe = { ok: true, auto: false, rev: 1, shotId: 's01', frame: 0, data: { rev: 1 } };
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, inShot('s01').length, '只补人所在的镜头');
  assert.ok(h.thumbs.every((b) => b.shotId === 's01' && b.maxWidth === 160 && b.ops.length === 0 && b.baseRev === 1),
    '别的镜头一张都不要：控制面同一个镜头里后到的试渲会顶掉先到的，代理可能正在那边跑');
  assert.ok(inShot('s01').every((c) => 'has' in c.dataset && !('stale' in c.dataset)));
  assert.ok(inShot('s02').every((c) => !('has' in c.dataset)));
  // 别人改出了版本 2
  h.state.rev = 2;
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, inShot('s01').length, '不在背后重取');
  assert.ok(inShot('s01').every((c) => 'stale' in c.dataset));
  // 人去了 s02，在版本 2 上试渲成功：补 s02 的，s01 的旧图留着（还是旧的）
  Object.assign(h.ctl.overlay, { shotId: 's02', frame: 30 });
  h.ctl.stats.lastProbe = { ok: true, rev: 2, shotId: 's02', frame: 30, data: { rev: 2 } };
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, cells.length);
  assert.ok(h.thumbs.slice(inShot('s01').length).every((b) => b.shotId === 's02' && b.baseRev === 2));
  assert.ok(inShot('s02').every((c) => 'has' in c.dataset && !('stale' in c.dataset)));
  assert.ok(inShot('s01').every((c) => 'stale' in c.dataset));
  // 页面自己在忙（试渲在途）时让路
  h.state.rev = 3;
  h.ctl.stats.lastProbe = { ok: true, rev: 3, shotId: 's02', frame: 30, data: { rev: 3 } };
  h.ctl.stats.probing = true;
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, cells.length, '试渲在途时不要图');
  h.view.dispose();
});

test('时间条小图：人离开了那个镜头就不再补它的（哪怕新镜头那一张没渲出来）；回来了接着补', async () => {
  const h = stripHarness();
  const idle = () => new Promise((r) => setTimeout(r, 420));
  // 人在 s01 试渲成功，还没等到空闲就换到了 s02；s02 那一张没渲出来（没有新的成功结果）
  h.ctl.stats.lastProbe = { ok: true, rev: 1, shotId: 's01', frame: 0, data: { rev: 1 } };
  h.view.render();
  h.ctl.overlay.shotId = 's02';
  h.ctl.overlay.frame = 30;
  h.view.render();
  await idle();
  assert.equal(h.thumbs.length, 0, '人已经不在 s01：不在背后去要 s01 的图（代理可能正在 s01 上跑试渲，会被顶掉）');
  // 画面被带到别的镜头（比如代理出了一帧）时也一样：空闲定时器已经排上了，到点也不发
  h.ctl.overlay.shotId = 's01';
  h.view.render();
  h.ctl.overlay.shotId = 's02';
  await idle();
  assert.equal(h.thumbs.length, 0, '定时器到点时人已经不在那个镜头，不发');
  // 回到 s01，定时器排上之后人改了参数（一次试渲在等着发，时间条这一块没重画）：到点也不发
  h.ctl.overlay.shotId = 's01';
  h.view.render();
  h.ctl.stats.pending = true;
  await idle();
  assert.equal(h.thumbs.length, 0, '人的试渲在等着发，小图不抢在前面');
  // 闲下来了：接着补
  h.ctl.stats.pending = false;
  h.view.render();
  await idle();
  assert.ok(h.thumbs.length > 0 && h.thumbs.every((b) => b.shotId === 's01'));
  h.view.dispose();
});

test('时间条小图：跨版本返回相同 URL 时按 url+rev 重绑并透传小图实际 rev（旧图垫底不误传新 rev）', async () => {
  const binds = [];
  const thumbReqs = [];
  const h = stripHarness({
    bindImage: (img, url, rev) => { binds.push({ img, url, rev }); img.src = `${url}@rev=${rev}`; },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      thumbReqs.push(body);
      // 跨版本返回完全相同的受保护路径，复现稳定 URL 场景
      return { ok: true, json: async () => ({ preview: { frameUrl: `/v1/films/f1/artifacts/${body.shotId}_f${body.frame}.png` } }) };
    },
  });
  const idle = () => new Promise((r) => setTimeout(r, 420));
  const cells = () => h.view.el.querySelectorAll('.wb-reel-cell');
  const s01Cells = () => cells().filter((c) => Number(c.children[1].textContent) < 24);

  // rev 1：手动试渲成功后补齐 s01 小图，全部绑定到 rev=1
  h.ctl.stats.lastProbe = { ok: true, rev: 1, shotId: 's01', frame: 0, data: { rev: 1 } };
  h.view.render();
  await idle();
  const s01Count = s01Cells().length;
  assert.ok(s01Count > 0);
  assert.equal(binds.length, s01Count);
  assert.ok(binds.every((b) => b.rev === 1));
  assert.ok(s01Cells().every((c) => 'has' in c.dataset && !('stale' in c.dataset)));

  // 切到 rev 2 但未触发新版本补图：不重复绑定，且标为 stale；
  // 即使发生格子重建，垫底的旧缓存小图也必须用其自身实际版本 thumb.rev=1 绑定，不得误传新版本 2
  h.state.rev = 2;
  h.view.render();
  assert.equal(binds.length, s01Count, '仅 rev 变化而旧图仍为 rev=1 时不应重复绑定');
  assert.ok(s01Cells().every((c) => 'stale' in c.dataset));

  h.track.clientWidth = 240; // 改变格数触发 buildCells 重建，但缓存里第 0 帧仍是 rev=1
  h.view.render();
  const rebuildBinds = binds.slice(s01Count);
  assert.ok(rebuildBinds.length > 0, '重建格子后命中旧缓存的小图应重新绑定');
  assert.ok(rebuildBinds.every((b) => b.rev === 1), '垫底旧图重绑时必须透传 thumb.rev=1 而非当前 rev=2');

  // 恢复默认宽度并手动试渲 rev 2：即使服务端返回完全相同的 URL，所有 s01 格子也必须重新绑定到 rev=2
  h.track.clientWidth = 0;
  h.ctl.stats.lastProbe = { ok: true, rev: 2, shotId: 's01', frame: 0, data: { rev: 2 } };
  const beforeRev2Refresh = binds.length;
  h.view.render();
  await idle();
  const rev2Binds = binds.slice(beforeRev2Refresh).filter((b) => b.rev === 2);
  assert.equal(rev2Binds.length, s01Count, '跨 rev 同 URL 刷新后，每个 s01 小图格子都必须以 rev=2 重新绑定');
  assert.ok(s01Cells().every((c) => 'has' in c.dataset && !('stale' in c.dataset)));
  assert.ok(s01Cells().every((c) => c.querySelectorAll('img')[0].src.endsWith('@rev=2')));

  // 同版本同 URL 再次 render 不得重复绑定
  const afterRev2 = binds.length;
  h.view.render();
  assert.equal(binds.length, afterRev2);
  h.view.dispose();
});

test('试渲：页面一打开自己发的那一次在结果上标着 auto，请求体里没有这个字段', async () => {
  const bodies = [];
  const ctl = createProbeController({
    filmId: 'f1', shotId: 's01', baseRev: 1,
    fetchImpl: async (_url, init) => { bodies.push(JSON.parse(init.body)); return okJson({ preview: { dataUrl: 'data:pic' }, rev: 1 }); },
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  await ctl.dispatchProbe({ auto: true });
  assert.equal(ctl.stats.lastProbe.auto, true);
  await ctl.dispatchProbe();
  assert.equal(ctl.stats.lastProbe.auto, false);
  assert.ok(bodies.every((body) => !('auto' in body)));
});

test('时间条：一张试渲迟迟不回时，点一下、按键、停播放都不等它', async () => {
  const h = stripHarness();
  const never = new Promise(() => {});
  const sent = [];
  h.ctl.dispatchProbe = () => { sent.push(h.ctl.overlay.frame); return sent.length === 1 ? never : Promise.resolve({ ok: true }); };
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 120 });
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 120 });
  await h.settle();
  assert.deepEqual(sent, [12], '第一张发出去了，一直没回');
  h.track.dispatch('pointerdown', { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 300 });
  h.track.dispatch('pointerup', { pointerType: 'mouse', pointerId: 1, clientX: 300 });
  await h.settle();
  assert.deepEqual(sent, [12, 30], '再点一下马上发，不被前一张卡住');
  h.track.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
  await h.settle();
  assert.deepEqual(sent, [12, 30, 31]);
  h.view.dispose();
});

test('试渲面：时间条连着换帧时，旧画面一直垫到新的到，不摘、不压暗、不提示；平常换帧照旧', async () => {
  const { doc } = makeApprovalDomStub();
  const root = doc.createElement('div');
  let release;
  const ctl = createProbeController({
    filmId: 'f1', shotId: 's01', baseRev: 1,
    fetchImpl: () => new Promise((resolve) => { release = () => resolve(okJson({ preview: { dataUrl: 'data:pic' }, rev: 1 })); }),
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  let streaming = false;
  const view = mountProbeSurface(root, ctl, { streaming: () => streaming, rev: () => 1 });
  const first = ctl.dispatchProbe();
  release();
  await first;
  view.render();
  const pic = () => root.querySelectorAll('.wb-probe-img').length;
  assert.equal(pic(), 1);
  // 连续换帧：换了帧、下一张还没发出去的那一下，旧画面还在
  streaming = true;
  ctl.selectShot({ shotId: 's01', frame: 5 });
  view.render();
  assert.equal(pic(), 1, '旧画面垫着');
  assert.ok(!('busy' in root.querySelectorAll('.wb-view')[0].dataset), '不压暗');
  // 平常换帧（不是连续换帧）：没有在途的试渲就不留过期的画面
  streaming = false;
  ctl.selectShot({ shotId: 's01', frame: 6 });
  view.render();
  assert.equal(pic(), 0);
  view.dispose?.();
});

test('试渲面：别人改出了新版本、画面还是旧版本渲的，右上角说出来', async () => {
  const { doc } = makeApprovalDomStub();
  const root = doc.createElement('div');
  const ctl = createProbeController({
    filmId: 'f1', shotId: 's01', baseRev: 1,
    fetchImpl: async () => okJson({ preview: { dataUrl: 'data:pic' }, rev: 1 }),
    setTimeoutImpl: () => 0, clearTimeoutImpl: () => {},
  });
  let rev = 1;
  const view = mountProbeSurface(root, ctl, { rev: () => rev });
  await ctl.dispatchProbe();
  view.render();
  assert.equal(root.querySelectorAll('.wb-at-tr')[0].textContent, '');
  rev = 2;
  view.render();
  assert.equal(root.querySelectorAll('.wb-at-tr')[0].textContent, '画面还是版本 1 的，点“试渲”更新');
  view.dispose?.();
});

test('后台停了：请求连着三次到不了才算；后台回了话（哪怕是拒绝）就不算；记录里另记一行', () => {
  const net = new TypeError('fetch failed');
  let s = { link: 'on', misses: 0 };
  s = linkAfterError(s, new Error('SSE stream ended'));
  assert.deepEqual(s, { link: 'lost', misses: 1 });
  s = linkAfterError(s, net);
  assert.deepEqual(s, { link: 'lost', misses: 2 }, '断了一两下只算正在重连');
  s = linkAfterError(s, net);
  assert.deepEqual(s, { link: 'down', misses: 3 });
  assert.equal(linkAfterError(s, net).link, 'down');
  assert.deepEqual(linkAfterError(s, new Error('SSE HTTP 401')), { link: 'failed', misses: 0 }, '回了话说明后台还在');
  assert.deepEqual(linkAfterError({ link: 'wait', misses: 0 }, net), { link: 'failed', misses: 1 });
  assert.deepEqual(linkAfterError({ link: 'wait', misses: 2 }, undefined), { link: 'down', misses: 3 }, '浏览器自带的事件流不给原因，也按到不了算');

  const state = createEventsState({ filmId: 'f1' });
  noteLink(state, true, 1);
  noteLink(state, false, 2);
  noteLink(state, false, 3);
  noteLink(state, false, 4, true);
  noteLink(state, false, 5, true);
  noteLink(state, true, 6);
  assert.deepEqual(state.log.map((e) => describeLogEntry(e).text), ['连接断了，正在重连', '后台停了', '重新连上了']);
});

test('顶栏：后台停了时把能动手的地方冻住（含记录里的跳帧按钮），停了之后才画出来的节点再画一次也冻得住；回来后全部解开', () => {
  const asked = [];
  let nodes = [];
  const inputs = [{ readOnly: false }];
  const root = {
    dataset: {},
    querySelectorAll(sel) { asked.push(sel); return sel === '.wb-form input' ? inputs : nodes; },
  };
  const { doc } = makeApprovalDomStub();
  const byId = { 'workbench-root': root, 'wb-down': doc.createElement('div'), 'wb-link': doc.createElement('span') };
  doc.getElementById = (id) => byId[id] ?? null;
  const bar = mountTopBar(doc, 'f1');
  nodes = [{ inert: false }];
  bar.render({ rev: 1, link: 'down', dirty: 2 });
  assert.ok(asked.some((sel) => sel.includes('#surface-events .wb-thumb')), '记录里的跳帧按钮也在冻结范围里：停着的时候点它会换帧，有改动时还会丢改动');
  assert.ok(asked.some((sel) => sel.includes('.wb-reel') && sel.includes('.wb-actions')));
  assert.equal(nodes[0].inert, true);
  assert.equal(inputs[0].readOnly, true, '参数只是不能改：不整块失效，人还要选中复制');
  assert.match(byId['wb-down'].textContent, /还有 2 处改动没提交/);
  // 停了之后别的块又重画了一遍：新节点在下一次顶栏重画时冻住
  nodes = [{ inert: false }];
  bar.render({ rev: 1, link: 'down', dirty: 2 });
  assert.equal(nodes[0].inert, true);
  bar.render({ rev: 1, link: 'on', dirty: 2 });
  assert.equal(nodes[0].inert, false);
  assert.equal(inputs[0].readOnly, false);
  assert.equal(byId['wb-down'].hidden, true);
});

test('P1-3: 播放首帧后调用 app.dispose()，帧间等待与空闲定时器不再复活，后续零 /probe 请求', async () => {
  const { doc } = makeApprovalDomStub();
  const root = doc.createElement('div');
  const s1 = doc.createElement('section'); s1.id = 'surface-frames';
  const s2 = doc.createElement('section'); s2.id = 'surface-events';
  const s3 = doc.createElement('section'); s3.id = 'surface-probe';
  root.append(s1, s2, s3);
  const byId = { '#surface-frames': s1, '#surface-events': s2, '#surface-probe': s3 };
  root.querySelector = (sel) => byId[sel] ?? null;
  const probeCalls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    probeCalls.push({ url, body });
    return okJson({ rev: 1, preview: { dataUrl: `data:image/png;base64,f${body.frame ?? 0}` } });
  };
  const app = createWorkbenchApp({
    rootEl: root,
    filmId: 'f1',
    baseUrl: 'http://127.0.0.1:1',
    fps: 24,
    shotRanges: new Map([['s01', [0, 24]]]),
    fetchImpl,
  });
  // 先完成一次手动试渲（允许时间条后台补小图），随后点播放进入首帧+帧间等待
  await app.probeController.dispatchProbe();
  const playBtn = s3.querySelectorAll('.wb-reel-play')[0];
  assert.ok(playBtn, '时间条播放按钮应已挂载');
  playBtn.listeners.click[0]();
  await new Promise((r) => setTimeout(r, 52));
  app.dispose();
  const afterDispose = probeCalls.length;
  // 等过 THUMB_IDLE_MS（300ms）与帧间隔：确认没有任何定时复活发出的 maxWidth=160 小图或其他试渲请求
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(probeCalls.length, afterDispose, `dispose() 后不得再发任何 /probe 请求，多发出：${JSON.stringify(probeCalls.slice(afterDispose))}`);
});

test('P1-4: 复用 imgMain 快速切换帧时乱序回包按代次丢弃并释放过期 objectURL，画面与标签不错位', async () => {
  const created = [], revoked = [];
  let seq = 0;
  class FakeURL extends URL {
    static createObjectURL(blob) { const u = `blob:order-${seq++}-${blob.tag}`; created.push(u); return u; }
    static revokeObjectURL(u) { revoked.push(u); }
  }
  const gates = new Map();
  const fetchImpl = (url) => new Promise((resolve) => {
    const tag = new URL(url).pathname.split('/').pop();
    gates.set(tag, () => resolve({ ok: true, blob: async () => ({ tag }) }));
  });
  const loader = createAuthImageLoader({ token: 'tok', baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL });
  const { doc } = makeApprovalDomStub();
  const root = doc.createElement('div');
  const state = createFramesState({ filmId: 'f1', rev: 1 });
  ingestFrameReady(state, { shotId: 's01', frame: 0, rev: 1, passes: { beauty: '/v1/films/f1/artifacts/f0.png' } });
  ingestFrameReady(state, { shotId: 's01', frame: 1, rev: 1, passes: { beauty: '/v1/films/f1/artifacts/f1.png' } });
  const view = mountFramesSurface(root, state, { bindImage: loader.bindImage });
  const imgMain = root.querySelectorAll('.wb-stage-img')[0];

  // 先选第 0 帧（慢回），立刻切到第 1 帧（快回）
  state.selectedShotId = 's01'; state.selectedFrame = 0; view.render();
  await new Promise((r) => setTimeout(r, 0));
  state.selectedShotId = 's01'; state.selectedFrame = 1; view.render();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(gates.has('f0.png') && gates.has('f1.png'), '两帧请求均已发出');

  // 第 1 帧先回来 -> imgMain 展示 f1
  gates.get('f1.png')();
  await new Promise((r) => setTimeout(r, 0));
  assert.match(imgMain.src, /^blob:order-\d+-f1\.png$/);
  const currentSrc = imgMain.src;

  // 第 0 帧迟到 -> 必须被代次校验丢弃且立刻 revokeObjectURL，不得覆盖 imgMain
  gates.get('f0.png')();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(imgMain.src, currentSrc, '乱序迟到的第 0 帧不得覆盖当前第 1 帧画面');
  assert.ok(revoked.some((u) => u.endsWith('-f0.png')), `过期 objectURL 必须被 revokeObjectURL 释放，实际 revoked=${JSON.stringify(revoked)}`);
  assert.ok(![...loader.cache.values()].some((u) => u.endsWith('-f0.png')), '过期响应不得写入缓存');

  // 慢异步回包被同步非受保护地址（data:）或缓存命中抢先时，同样按代次丢弃并释放
  const img2 = { dataset: {}, src: '' };
  const pSlow = loader.bindImage(img2, '/v1/films/f1/artifacts/f2.png', 1);
  await new Promise((r) => setTimeout(r, 0));
  await loader.bindImage(img2, 'data:image/png;base64,sync', 1);
  assert.equal(img2.src, 'data:image/png;base64,sync');
  gates.get('f2.png')();
  assert.equal(await pSlow, null);
  assert.equal(img2.src, 'data:image/png;base64,sync', '慢回包不得覆盖后到的同步赋值');
  assert.ok(revoked.some((u) => u.endsWith('-f2.png')), '被同步赋值取代的异步回包也须释放 objectURL');

  const img3 = { dataset: {}, src: '' };
  const pSlow3 = loader.bindImage(img3, '/v1/films/f1/artifacts/f3.png', 1);
  await new Promise((r) => setTimeout(r, 0));
  await loader.bindImage(img3, '/v1/films/f1/artifacts/f1.png', 1); // 命中缓存
  assert.equal(img3.src, currentSrc);
  gates.get('f3.png')();
  assert.equal(await pSlow3, null);
  assert.equal(img3.src, currentSrc, '慢回包不得覆盖后到的缓存命中');
  assert.ok(revoked.some((u) => u.endsWith('-f3.png')), '被缓存命中取代的异步回包也须释放 objectURL');

  loader.dispose();
});

const NAME_FILTERED_WB = process.execArgv.some((a) => /^--test-(name|skip)-pattern/.test(a));
const P2_WB_ITEMS = ['BE290-P2-1', 'BE290-P2-2'];
const p2WbSeen = new Set();
after(() => {
  const missing = NAME_FILTERED_WB ? [] : P2_WB_ITEMS.filter((id) => !p2WbSeen.has(id));
  assert.deepEqual(missing, [], `workbench P2 未取到样本: ${missing.join(', ')}`);
  console.log(`# p2_items_verified=${p2WbSeen.size}/${P2_WB_ITEMS.length} scope=workbench${NAME_FILTERED_WB ? ' name-filtered，未判定' : ''} (${P2_WB_ITEMS.join(' ')})`);
});

test('BE290-P2-1: resolveProtectedUrl 在无 baseUrl 且无 location.origin 时以哨兵 origin 归一化并拒绝路径穿越', () => {
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: undefined, configurable: true, writable: true });
  try {
    assert.equal(resolveProtectedUrl('/v1/films/f1/artifacts/a.webp'), '/v1/films/f1/artifacts/a.webp');
    assert.equal(resolveProtectedUrl('/v1/films/f1/artifacts/a.webp?rev=2#p'), '/v1/films/f1/artifacts/a.webp?rev=2#p');
    assert.equal(resolveProtectedUrl('/v1/films/f1/artifacts/../thumb.webp'), '/v1/films/f1/thumb.webp');
    for (const bad of [
      '/v1/../secret',
      '/v1/a/../../secret',
      '/v1/..',
      '/v1/%2e%2e/secret',
      '/v1\\..\\secret',
      '/secret',
      '//evil.example/v1/a',
      'https://evil.example/v1/a',
      'v1/films/f1/a.webp',
    ]) {
      assert.equal(resolveProtectedUrl(bad), null, `无 baseCandidate 时必须拒绝：${bad}`);
    }
    assert.equal(resolveProtectedUrl('/v1/films/f1/a.webp', { URLImpl: null }), null, 'URLImpl 不可用时 Fail-Closed');
  } finally {
    if (savedLocation) Object.defineProperty(globalThis, 'location', savedLocation);
    else delete globalThis.location;
  }
  p2WbSeen.add('BE290-P2-1');
});

test('BE290-P2-2: 空令牌 + 同源 /v1/ 地址回退直赋 img.src 且不发 fetch（杀 M5 去掉 !cleanToken || 变异）', async () => {
  const fetchCalls = [];
  const fetchImpl = async (url, init) => { fetchCalls.push({ url, init }); return { ok: true, blob: async () => ({}) }; };
  class FakeURL extends URL {
    static createObjectURL() { return 'blob:should-not-create'; }
    static revokeObjectURL() {}
  }
  for (const blankToken of ['', '   ']) {
    const loader = createAuthImageLoader({ token: blankToken, baseUrl: 'https://api.example.com', fetchImpl, URLImpl: FakeURL });
    const img = { dataset: {}, src: '' };
    const out = await loader.bindImage(img, '/v1/films/f1/artifacts/a.webp', 1);
    assert.equal(fetchCalls.length, 0, `token=${JSON.stringify(blankToken)} 时不得发起带 Bearer 的 fetch`);
    assert.equal(img.src, '/v1/films/f1/artifacts/a.webp', '应直赋原始地址');
    assert.equal(out, '/v1/films/f1/artifacts/a.webp');
    assert.equal(img.dataset.authSrc, undefined, '未走鉴权通道时不得写入 authSrc');
    assert.equal(loader.cache.size, 0, '不得写入对象 URL 缓存');
    loader.dispose();
  }
  p2WbSeen.add('BE290-P2-2');
});
