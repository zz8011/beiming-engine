import assert from 'node:assert/strict';
import test from 'node:test';
import { narrationTiming } from './narration-timing.mjs';

const width = 20, height = 6;
function measure(pcm, pattern) {
  const frames = Uint8Array.from({length: width * height * pattern.length}, (_, i) =>
    pattern[Math.floor(i / (width * height))] === 'x' ? 109 : 110);
  return narrationTiming(pcm, { frames, width, height }).value;
}

test('25 quiet windows qualify, 24 do not; trailing silence has no following onset', () => {
  const pcm = new Int16Array(160 * 77 + 19).fill(185);
  pcm.fill(184, 0, 25 * 160);
  pcm.fill(0, 26 * 160, 50 * 160);
  pcm.fill(0, 52 * 160);
  const v = measure(pcm, '...');
  assert.deepEqual(v.pauses, [{ startSec: 0, durationSec: 0.25 }, { startSec: 0.52, durationSec: 0.25 }]);
  assert.deepEqual(v.onsetsSec, [0.25]);
});

test('debounce allows a change on the seventh frame; blank ends align with audio', () => {
  const pattern = '...xxxx...xxxxxxxxxx...';
  const pcm = new Int16Array(16000);
  pcm.fill(200, 160 * 33);
  const v = measure(pcm, pattern);
  assert.deepEqual(v.changeFrames, [3, 10, 20]);
  assert.deepEqual(v.blanks, [{ startFrame: 0, endFrame: 3 }, { startFrame: 7, endFrame: 10 },
    { startFrame: 20, endFrame: 23 }]);
  assert.equal(v.alignment.candidates, 1);
  assert.equal(v.alignment.matches.length, 1);
  assert.ok(Math.abs(v.alignment.medianSec - 1 / 300) < 1e-12);
  assert.equal(measure(new Int16Array(16000), pattern).alignment.matches.length, 0);
});

test('appearance exactly 400 ms from a voice onset is outside the matching window', () => {
  const pcm = new Int16Array(16000);
  pcm.fill(200, 160 * 30);
  const v = measure(pcm, '...xxxxxxxxxxxxxxx...xxxxxxx...');
  assert.equal(v.blanks[1].endFrame, 21);
  assert.equal(v.alignment.candidates, 1);
  assert.deepEqual(v.alignment.matches, []);
  assert.equal(v.alignment.medianSec, null);
});

test('rejects incompatible samples, ROI sizes and incomplete frames', () => {
  const input = { frames: new Uint8Array(11), width: 3, height: 2 };
  assert.throws(() => narrationTiming(new Uint8Array(), input), TypeError);
  assert.throws(() => narrationTiming(new Int16Array(), input), RangeError);
  assert.throws(() => narrationTiming(new Int16Array(), {...input, width: 0}), RangeError);
});

test('two blank frames do not split a caption and six-frame jitter is suppressed', () => {
  const v = measure(new Int16Array(), '...xxxxxx..xxxxxxxxx');
  assert.deepEqual(v.blanks, [{ startFrame: 0, endFrame: 3 }]);
  assert.deepEqual(v.changeFrames, [3, 11]);
});

test('matches the only blank when both ends of a clip already show captions', () => {
  const pcm = new Int16Array(16000);
  pcm.fill(200, 30 * 160);
  const v = measure(pcm, 'xxxxxx...xxxx');
  assert.deepEqual(v.blanks, [{ startFrame: 6, endFrame: 9 }]);
  assert.equal(v.alignment.candidates, 1);
  assert.deepEqual(v.alignment.matches, [{ appearFrame: 9, onsetSec: 0.3, offsetSec: 0 }]);
});

const emptyRoi = { frames: new Uint8Array(), width: 1, height: 1 };

test('scene ink uses the first threshold crossing and first minimum; audio uses the first audible window after 200 ms', () => {
  const counts = new Uint16Array(90).fill(100);
  counts[31] = 95;
  counts[32] = 94;
  counts[35] = counts[36] = 2;
  const pcm = new Int16Array(32000);
  pcm.fill(500, 160 * 119, 160 * 120);
  pcm.fill(500, 160 * 125);
  const v = narrationTiming(pcm, {...emptyRoi, sceneInk: {counts, pauseStartsSec: [1]}}).value;
  assert.deepEqual(v.sceneTransitions, [{ pauseStartSec: 1, fadeStartFrame: 32, fadeEndFrame: 35,
    fadeFrames: 3, nextAudibleSec: 1.25, pauseToFadeEndSec: 35 / 30 - 1, fadeEndToAudioSec: 1.25 - 35 / 30 }]);
});

test('no decline, incomplete reference and silence give missing observations', () => {
  const counts = new Uint16Array(90).fill(100);
  const v = narrationTiming(new Int16Array(32000), {...emptyRoi, sceneInk: {counts, pauseStartsSec: [0.1, 1]}}).value;
  for (const t of v.sceneTransitions) {
    assert.equal(t.fadeStartFrame, null);
    assert.equal(t.nextAudibleSec, null);
    assert.equal(t.fadeEndToAudioSec, null);
  }
});

test('three-frame motion threshold is strict; joins 0.2s gaps and splits 0.3s gaps', () => {
  const meanDifferences = [0, 3, 3, 0.6, 0.6, 0.6, 0, 3, 3, 0, 0, 0, 0, 0, 0, 1, 1, 1, 99];
  const run = d => narrationTiming(new Int16Array(), {...emptyRoi,
    regionalMotion: {meanDifferences: d, startSec: 2}}).value.motionIntervals;
  assert.deepEqual(run(meanDifferences), [{startSec: 2, endSec: 2.3}, {startSec: 2.5, endSec: 2.6}]);
  assert.deepEqual(run(new Uint8Array(10)), []);
  assert.throws(() => run([0, NaN, 2]), RangeError);
});

test('the first regional frame has no predecessor', () => {
  assert.throws(() => narrationTiming(new Int16Array(), {...emptyRoi,
    regionalMotion: { meanDifferences: [3, 0, 0], startSec: 0 }}), RangeError);
});

test('a grid anchor of 1.15 s starts listening at 1.35 s; off-grid anchors floor', () => {
  const pcm = new Int16Array(32000);
  pcm.fill(500, 134 * 160, 136 * 160);
  const value = narrationTiming(pcm, {...emptyRoi, sceneInk: {
    counts: new Uint8Array(90), pauseStartsSec: [1.1499999, 1.15, 1.159],
  }}).value;
  assert.deepEqual(value.sceneTransitions.map(s => s.nextAudibleSec), [1.34, 1.35, 1.35]);
});

test('a 1.2 s fade anchor uses reference frame 6, while the preceding fractional frame uses 5', () => {
  const counts = new Uint16Array(95).fill(100);
  counts[5] = 1000;
  const v = narrationTiming(new Int16Array(), {...emptyRoi, sceneInk: {counts, pauseStartsSec: [1.1999999, 1.2]}}).value;
  assert.deepEqual(v.sceneTransitions.map(t => t.fadeStartFrame), [20, null]);
});

// 内部空白段固定为 [3, 12)，12 帧在各帧率下的出现时刻与 10 ms 音频格做精确有理数对齐。
const ALIGN_PATTERN = 'xxx.........xxxxxxxxxx';
let verifiedCases = 0;
function runAlignment({ sampleRate = 16000, fps = 30, onsetWindow, pattern = ALIGN_PATTERN }) {
  const window = sampleRate / 100;
  const pcm = new Int16Array(window * 300).fill(185);
  pcm.fill(0, 0, onsetWindow * window);
  const frames = Uint8Array.from({ length: width * height * pattern.length }, (_, i) =>
    pattern[Math.floor(i / (width * height))] === 'x' ? 109 : 110);
  return narrationTiming(pcm, { frames, width, height, sampleRate, fps });
}

function checkAlignmentCase(options, expectedOffset) {
  const out = runAlignment(options);
  const endFrame = options.endFrame ?? 12;
  assert.deepEqual(out.value.blanks, [{ startFrame: 3, endFrame }]);
  assert.deepEqual(out.value.onsetsSec, [options.onsetWindow / 100]);
  assert.equal(out.value.alignment.candidates, 1);
  assert.equal(out.value.alignment.matches.length, expectedOffset === null ? 0 : 1);
  if (expectedOffset !== null) {
    assert.equal(out.value.alignment.matches[0].appearFrame, endFrame);
    assert.equal(out.value.alignment.matches[0].onsetSec, options.onsetWindow / 100);
    assert.ok(Math.abs(out.value.alignment.matches[0].offsetSec - expectedOffset) < 1e-12,
      `fps=${JSON.stringify(options.fps)} onset=${options.onsetWindow} offset=${out.value.alignment.matches[0].offsetSec}`);
  }
  verifiedCases++;
}

test('multi-rate alignment: 24 fps and 30 fps capture positive, zero and negative subtitle offsets', () => {
  for (const sampleRate of [16000, 48000]) {
    checkAlignmentCase({ sampleRate, fps: 24, onsetWindow: 48 }, 0.02);
    checkAlignmentCase({ sampleRate, fps: 24, onsetWindow: 50 }, 0);
    checkAlignmentCase({ sampleRate, fps: 24, onsetWindow: 52 }, -0.02);
    checkAlignmentCase({ sampleRate, fps: 30, onsetWindow: 37 }, 0.03);
    checkAlignmentCase({ sampleRate, fps: 30, onsetWindow: 43 }, -0.03);
  }
});

test('NTSC 30000/1001 and 24000/1001 align exactly from string or { num, den } without float drift', () => {
  checkAlignmentCase({ sampleRate: 48000, fps: '30000/1001', onsetWindow: 37 }, 0.0304);
  checkAlignmentCase({ sampleRate: 48000, fps: '30000/1001', onsetWindow: 43 }, -0.0296);
  checkAlignmentCase({ sampleRate: 24000, fps: { num: 30000, den: 1001 }, onsetWindow: 37 }, 0.0304);
  checkAlignmentCase({ sampleRate: 48000, fps: '24000/1001', onsetWindow: 50 }, 0.0005);
});

test('the 0.4 s matching boundary stays strict at 24 fps and 30000/1001', () => {
  const pattern = 'xxx' + '.'.repeat(39) + 'xxxxxxxxxx'; // 内部空白段 [3, 42)
  checkAlignmentCase({ fps: 24, endFrame: 42, onsetWindow: 135, pattern }, null); // +0.400 s
  checkAlignmentCase({ fps: 24, endFrame: 42, onsetWindow: 215, pattern }, null); // -0.400 s
  checkAlignmentCase({ fps: 24, endFrame: 42, onsetWindow: 136, pattern }, 0.39);
  checkAlignmentCase({ fps: '30000/1001', endFrame: 42, onsetWindow: 100, pattern }, null); // 1.4014 - 1.00 = 0.4014 s > 0.4 s
  checkAlignmentCase({ fps: '30000/1001', endFrame: 42, onsetWindow: 101, pattern }, 0.3914);
});

test('48 kHz pauses and onsets keep the 10 ms clock; 24 fps scene fade and NTSC motion scale by frame duration', () => {
  const pcm = new Int16Array(48000 * 2).fill(500);
  pcm.fill(0, 480 * 20, 480 * 45);
  pcm.fill(0, 480 * 120, 480 * 135);
  const counts = new Uint16Array(72).fill(100);
  counts[25] = 94;
  counts[27] = counts[28] = 2;
  const v = narrationTiming(pcm, { ...emptyRoi, sampleRate: 48000, fps: 24,
    sceneInk: { counts, pauseStartsSec: [1] },
    regionalMotion: { meanDifferences: [0, 3, 3, 0.6, 0.6, 0.6, 0, 3, 3, 0, 0, 0, 0, 0, 0, 1, 1, 1], startSec: 2 } }).value;
  assert.deepEqual(v.pauses, [{ startSec: 0.2, durationSec: 0.25 }]);
  assert.deepEqual(v.onsetsSec, [0.45]);
  assert.deepEqual(v.sceneTransitions, [{ pauseStartSec: 1, fadeStartFrame: 25, fadeEndFrame: 27,
    fadeFrames: 2, nextAudibleSec: 1.35, pauseToFadeEndSec: 0.125, fadeEndToAudioSec: 1.35 - 27 / 24 }]);
  assert.deepEqual(v.motionIntervals, [{ startSec: 2, endSec: 2.375 }, { startSec: 2.625, endSec: 2.75 }]);

  const ntsc = narrationTiming(new Int16Array(), { ...emptyRoi, fps: '30000/1001',
    regionalMotion: { meanDifferences: [0, 3, 3, 0, 0, 0, 0, 0, 0, 1, 1, 1], startSec: 2 } }).value;
  assert.deepEqual(ntsc.motionIntervals, [
    { startSec: 2, endSec: 2 + 3003 / 30000 },
    { startSec: 2 + 9009 / 30000, endSec: 2 + 12012 / 30000 },
  ]);
  assert.deepEqual(narrationTiming(pcm, { ...emptyRoi, sampleRate: 48000, fps: 24 }).details,
    { sampleRate: 48000, fps: 24, width: 1, height: 1, audioWindows: 200, videoFrames: 0 });
});

test('invalid sample rates and frame rates fail closed with RangeError and leave frozen inputs untouched', () => {
  const pcm = new Int16Array(480);
  const input = { frames: new Uint8Array(120), width: 20, height: 6 };
  for (const sampleRate of [0, -16000, NaN, Infinity, -Infinity, 16000.5, 22050, 1000, 1000000, '16000']) {
    assert.throws(() => narrationTiming(pcm, { ...input, sampleRate }), RangeError, `sampleRate=${sampleRate}`);
  }
  for (const fps of [0, -30, NaN, Infinity, 23.976, 2 ** 53, 1000001, '30000/0', '30000/-1001', 'abc',
    { num: 30000, den: 0 }, { num: -1, den: 1001 }, { num: 30000, den: NaN }]) {
    assert.throws(() => narrationTiming(pcm, { ...input, fps }), RangeError, `fps=${JSON.stringify(fps)}`);
  }
  const frozenFps = Object.freeze({ num: 30000, den: 1001 });
  const frozenInk = Object.freeze({ counts: Object.freeze(new Array(90).fill(100)), pauseStartsSec: Object.freeze([1]) });
  const out = narrationTiming(pcm, Object.freeze({ ...input, fps: frozenFps, sceneInk: frozenInk })).value;
  assert.equal(out.sceneTransitions.length, 1);
});

test('summary prints the verified multi-rate sample denominator', () => {
  assert.ok(verifiedCases >= 10, `expected >= 10 verified cases, got ${verifiedCases}`);
  console.log(`# narration_timing_cases_verified=${verifiedCases}`);
});
