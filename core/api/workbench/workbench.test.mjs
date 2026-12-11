// 北冥引擎 · Workbench v4 无头三面导演工作台单测（/probe 零污染、变基冲突、SSE 10 类事件、6 轨音频与人类审批）。
// SPDX-License-Identifier: MIT

import test from 'node:test';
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
  ingestAssetTurntable,
  ingestFrameReady,
  isValidChannel,
  resolveFrameUrl,
  submitHumanApproval,
} from './surface-frames.mjs';
import {
  AUDIO_STEM_TRACKS,
  WORKBENCH_EVENT_TYPES,
  buildEventsUrl,
  connectEventsStream,
  createEventsState,
  createStemAudioMixer,
  formatReceiptBreakdown,
  reduceWorkbenchEvent,
} from './surface-events.mjs';
import {
  PROBE_DEBOUNCE_MS,
  computeCrosshairCameraDelta,
  createProbeController,
} from './surface-probe.mjs';
import { createWorkbenchApp, createAuthImageLoader } from './app.mjs';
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
  for (const file of ['app.mjs', 'rebase.mjs', 'surface-frames.mjs', 'surface-events.mjs', 'surface-probe.mjs']) {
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
    return Promise.resolve({
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: () => new Promise((r) => { releaseRead = r; }),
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

  // Trigger reconnect -> attempt 3 must carry Last-Event-ID: 11 and ?since=11
  const t2 = [...timers.keys()][0];
  const fn2 = timers.get(t2);
  timers.delete(t2);
  fn2();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests[2].url, 'http://127.0.0.1:9000/v1/films/f_tok/events?since=11');
  assert.equal(requests[2].headers['Last-Event-ID'], '11');
  assert.equal(requests[2].headers.Authorization, 'Bearer tok_abc');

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
