// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 10 ms signed mono PCM windows, one-byte grayscale caption ROI, shared time origin.
import { parseRationalFps } from '../../../core/kernel/time.mjs';

const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 768000;
const MAX_RATE_TERM = 1_000_000;

function gcd(a, b) {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

// 10 ms 音频格要求采样率可被 100 整除，保证每窗样本数为整数且窗长恒为 10 ms。
function readSampleRate(sampleRate) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate < MIN_SAMPLE_RATE ||
    sampleRate > MAX_SAMPLE_RATE || sampleRate % 100 !== 0) {
    throw new RangeError(`Expected 10 ms-aligned sampleRate in [${MIN_SAMPLE_RATE}, ${MAX_SAMPLE_RATE}] Hz`);
  }
}

// 复用内核有理数帧率解析；限制分子/分母规模以保证帧号×tick 在全程处于安全整数域。
function readFrameRate(fps) {
  const { num: numBig, den: denBig } = parseRationalFps(fps);
  if (numBig > BigInt(MAX_RATE_TERM) || denBig > BigInt(MAX_RATE_TERM)) {
    throw new RangeError('Expected fps numerator and denominator <= 1000000');
  }
  const num = Number(numBig), den = Number(denBig);
  const scale = gcd(num, 100);
  const frameTicks = 100 * den / scale;
  const windowTicks = num / scale;
  return { num, den, frameTicks, windowTicks,
    ticksPerSec: 100 * windowTicks, limitTicks: 40 * windowTicks };
}

function readPauses(pcm, keepAudible, window) {
  const pauses = [], onsetWindows = [];
  const count = Math.floor(pcm.length / window);
  const quietEnergy = window * 32768 ** 2 * 10 ** (-45 / 10);
  const audible = keepAudible ? new Uint8Array(count) : null;
  let quiet = 0;
  for (let i = 0; i <= count; i++) {
    if (i < count) {
      let energy = 0;
      for (let k = i * window; k < (i + 1) * window; k++) energy += pcm[k] ** 2;
      if (energy < quietEnergy) {
        quiet++;
        continue;
      }
      if (audible) audible[i] = 1;
    }
    if (quiet >= 25) {
      pauses.push({ startSec: (i - quiet) / 100, durationSec: quiet / 100 });
      if (i < count) onsetWindows.push(i);
    }
    quiet = 0;
  }
  return { pauses, onsetWindows, audible };
}

function readCaptions(frames, width, height) {
  const size = width * height;
  const count = frames.length / size;
  const changeFrames = [], blanks = [];
  if (count === 0) return { changeFrames, blanks };
  let prev = new Uint32Array(Math.ceil(width / 2));
  let next = new Uint32Array(prev.length);
  let previousInk = 0, blankLength = 0, lastChange = -7;
  for (let i = 0; i < count; i++) {
    let ink = 0;
    next.fill(0);
    let pixel = i * size;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++, pixel++) {
        if (frames[pixel] >= 110) continue;
        ink++;
        if (x % 2 === 0) next[x / 2]++;
      }
    }
    let change = 0;
    for (let x = 0; x < next.length; x++) change += Math.abs(next[x] - prev[x]);
    if (i > 0 && i - lastChange > 6 && change > Math.max(40, Math.max(ink, previousInk) / 8)) {
      changeFrames.push(i);
      lastChange = i;
    }
    if (ink < 20) blankLength++;
    else {
      if (blankLength >= 3) blanks.push({ startFrame: i - blankLength, endFrame: i });
      blankLength = 0;
    }
    previousInk = ink;
    [prev, next] = [next, prev];
  }
  if (blankLength >= 3) blanks.push({ startFrame: count - blankLength, endFrame: count });
  return { changeFrames, blanks };
}

function align(blanks, onsets, videoFrames, rate) {
  const interior = blanks.filter(({ startFrame, endFrame }) => startFrame > 0 && endFrame < videoFrames);
  const matches = [];
  let nearest = 0;
  for (const { endFrame } of interior) {
    if (onsets.length === 0) break;
    // ticksPerSec = 100*num/gcd(num,100) 使整帧与 10 ms 音频格同为整数 tick，保持 0.4 s 边界严格比较。
    const appear = endFrame * rate.frameTicks;
    while (nearest + 1 < onsets.length &&
      Math.abs(appear - onsets[nearest + 1] * rate.windowTicks) < Math.abs(appear - onsets[nearest] * rate.windowTicks)) nearest++;
    const delta = appear - onsets[nearest] * rate.windowTicks;
    if (Math.abs(delta) < rate.limitTicks) {
      matches.push({ appearFrame: endFrame, onsetSec: onsets[nearest] / 100, offsetSec: delta / rate.ticksPerSec });
    }
  }
  const offsets = matches.map(m => m.offsetSec).sort((a, b) => a - b);
  return { candidates: interior.length, matches, medianSec: offsets[Math.floor(offsets.length / 2)] ?? null,
    minSec: offsets[0] ?? null, maxSec: offsets.at(-1) ?? null };
}

function numericSeries(series, valid, name) {
  if (!Array.isArray(series) && !(ArrayBuffer.isView(series) && typeof series.length === 'number')) {
    throw new TypeError('Expected a numeric sequence for ' + name);
  }
  for (const value of series) if (!valid(value)) throw new RangeError('Invalid value in ' + name);
}

// Compare on the seconds clock so rounding in seconds * rate cannot change sides.
function gridFloor(seconds, num, den) {
  const nearest = Math.round(seconds * num / den);
  return seconds < nearest * den / num ? nearest - 1 : nearest;
}

function sceneTransitions({ counts, pauseStartsSec }, audible, rate) {
  numericSeries(counts, n => Number.isSafeInteger(n) && n >= 0, 'counts');
  numericSeries(pauseStartsSec, n => Number.isFinite(n) && n >= 0 && n < counts.length * rate.den / rate.num, 'pauseStartsSec');
  const secondFrames = Math.max(1, Math.round(rate.num / rate.den));
  const baselineFrames = Math.max(1, Math.round(0.2 * rate.num / rate.den));
  const beforeFrames = Math.round(0.5 * rate.num / rate.den);
  const afterFrames = Math.round(1.6 * rate.num / rate.den);
  const scanFrames = Math.round((4 / 3) * rate.num / rate.den);
  return Array.from(pauseStartsSec, pauseStartSec => {
    const anchorFrame = gridFloor(pauseStartSec, rate.num, rate.den);
    const reference = anchorFrame - secondFrames;
    const limit = Math.min(counts.length, anchorFrame + afterFrames);
    let fadeStartFrame = null, fadeEndFrame = null;
    if (reference >= 0 && reference + baselineFrames <= counts.length) {
      let baseline = 0;
      for (let i = reference; i < reference + baselineFrames; i++) baseline += counts[i];
      const threshold = baseline / baselineFrames * 0.95;
      for (let i = Math.max(0, anchorFrame - beforeFrames); i < limit; i++) {
        if (counts[i] >= threshold) continue;
        fadeStartFrame = fadeEndFrame = i;
        for (let j = i + 1; j < Math.min(i + scanFrames, limit); j++) {
          if (counts[j] < counts[fadeEndFrame]) fadeEndFrame = j;
        }
        break;
      }
    }
    const anchorWindow = gridFloor(pauseStartSec, 100, 1);
    const firstAudible = audible.indexOf(1, anchorWindow + 20);
    const nextAudibleSec = firstAudible < 0 ? null : firstAudible / 100;
    const fadeEndSec = fadeEndFrame === null ? null : fadeEndFrame * rate.den / rate.num;
    return { pauseStartSec, fadeStartFrame, fadeEndFrame,
      fadeFrames: fadeEndFrame === null ? null : fadeEndFrame - fadeStartFrame, nextAudibleSec,
      pauseToFadeEndSec: fadeEndSec === null ? null : fadeEndSec - pauseStartSec,
      fadeEndToAudioSec: fadeEndSec === null || nextAudibleSec === null ? null : nextAudibleSec - fadeEndSec };
  });
}

function motionIntervals({ meanDifferences, startSec }, rate) {
  if (!Number.isFinite(startSec) || startSec < 0) throw new RangeError('Invalid motion startSec');
  numericSeries(meanDifferences, n => Number.isFinite(n) && n >= 0 && n <= 255, 'meanDifferences');
  if (meanDifferences.length && meanDifferences[0] !== 0) throw new RangeError('Expected zero difference at first frame');
  const intervals = [];
  let last = -Infinity;
  for (let i = 0; i + 2 < meanDifferences.length; i += 3) {
    if ((meanDifferences[i] + meanDifferences[i + 1] + meanDifferences[i + 2]) / 3 <= 0.6) continue;
    const endSec = startSec + (i + 3) * rate.den / rate.num;
    if (i - last > 0.25 * rate.num / rate.den) intervals.push({ startSec: startSec + i * rate.den / rate.num, endSec });
    else intervals.at(-1).endSec = endSec;
    last = i;
  }
  return intervals;
}

export function narrationTiming(pcm, { frames, width, height, sampleRate = 16000, fps = 30, sceneInk, regionalMotion } = {}) {
  if (!(pcm instanceof Int16Array) || !(frames instanceof Uint8Array)) throw new TypeError('Expected Int16 PCM and Uint8 ROI');
  readSampleRate(sampleRate);
  const rate = readFrameRate(fps);
  const size = width * height;
  if (![width, height, size].every(n => Number.isSafeInteger(n) && n > 0) || frames.length % size !== 0) {
    throw new RangeError('Invalid caption ROI dimensions or incomplete frame');
  }
  const videoFrames = frames.length / size;
  if (!Number.isSafeInteger(videoFrames * rate.frameTicks)) throw new RangeError('Video duration exceeds exact frame clock range');
  const window = sampleRate / 100;
  const { pauses, onsetWindows, audible } = readPauses(pcm, sceneInk !== undefined, window);
  const { blanks, changeFrames } = readCaptions(frames, width, height);
  return { metric: 'metric:narration.timing', unit: 's',
    value: { pauses, onsetsSec: onsetWindows.map(i => i / 100), changeFrames, blanks, alignment: align(blanks, onsetWindows, videoFrames, rate),
      ...(sceneInk === undefined ? {} : { sceneTransitions: sceneTransitions(sceneInk, audible, rate) }),
      ...(regionalMotion === undefined ? {} : { motionIntervals: motionIntervals(regionalMotion, rate) }) },
    details: { sampleRate, fps, width, height, audioWindows: Math.floor(pcm.length / window), videoFrames } };
}
