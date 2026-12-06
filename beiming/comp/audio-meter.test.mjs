import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { master } from '../../packages/audio/master.mjs';
import { masterAudio, measureAac, measureLoudness, writeWav } from './audio.mjs';
import { tools } from './tool.mjs';

const sampleRate = 48000;
const hasFfmpeg = () => {
  try {
    const probe = spawnSync(tools().ffmpeg, ['-version'], { stdio: 'ignore' });
    if (probe.error?.code === 'ENOENT') return false;
    if (probe.error) throw probe.error;
    assert.equal(probe.status, 0);
    return true;
  }
  catch (error) { if (error.code !== 'env.ffmpeg-missing') throw error; return false; }
};

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-meter-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stereoSignal(name) {
  const left = new Float32Array(10 * sampleRate), right = new Float32Array(left.length);
  let seed = 0x51ed270b;
  const noise = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  for (let index = 0; index < left.length; index++) {
    const time = index / sampleRate;
    const envelope = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.7 * time);
    if (name === 'transients') {
      left[index] = 0.22 * Math.sin(2 * Math.PI * 440 * time) + 0.12 * envelope * noise();
      right[index] = 0.2 * Math.sin(2 * Math.PI * 997 * time + 0.4) + 0.1 * envelope * noise();
      if (index % 48000 < 96) { left[index] += 0.55; right[index] += 0.5; }
    } else if (typeof name === 'number') {
      left[index] = right[index] = 0.7 * Math.sin(2 * Math.PI * name * time + 0.05);
    } else {
      const amp = name === 'AM' ? 0.01 + 0.99 * envelope ** 8 : name === '0.3x' ? 0.3 : 1;
      left[index] = amp * noise();
      right[index] = amp * noise();
    }
  }
  return { left, right };
}

describe('INV-03 delivered WAV and AAC', { skip: !hasFfmpeg() && 'FFmpeg unavailable' }, () => {
  for (const name of [60, 1000, 10000, 15000, 20000, 'transients', 'white', '0.3x', 'AM']) {
    test(`WAV ${name}`, t => {
      const input = stereoSignal(name);
      const result = master(input);
      const file = join(workspace(t), 'master.wav');
      writeFileSync(file, writeWav(result));
      const meter = measureLoudness(file, { ownWav: true });
      t.diagnostic(`PCM ${result.integrated.toFixed(3)} LUFS / ${result.truePeak.toFixed(3)} dBTP, FFmpeg ${meter.integrated} LUFS / ${meter.truePeak} dBTP`);
      assert.ok(Math.abs(meter.integrated - result.integrated) <= 0.1);
      assert.ok(Math.abs(meter.integrated + 14) <= 0.1);
      assert.ok(meter.truePeak <= -1);
      assert.ok(Math.abs(meter.truePeak - result.truePeak) <= 0.25);
    });
  }

  for (const name of ['32-point pulse', 'square', 'Dirac']) {
    test(`WAV ${name} respects the ebur128 peak ceiling`, t => {
      const channel = new Float32Array(sampleRate);
      const signs = '++--+++++++-+++++-++--+--+++++-+';
      for (let index = 0; index < channel.length; index++) {
        if (name === 'square') channel[index] = Math.sin(2 * Math.PI * 1000 * index / sampleRate) >= 0 ? 1 : -1;
        else if (name === 'Dirac') channel[index] = Number(index === 24000);
        else {
          const tap = index % 850 - 100;
          if (tap >= 0 && tap < signs.length) channel[index] = signs[tap] === '+' ? 1 : -1;
        }
      }
      const file = join(workspace(t), 'master.wav');
      const result = master({ left: channel, right: channel });
      writeFileSync(file, writeWav(result));
      const meter = measureLoudness(file, { ownWav: true });
      t.diagnostic(`PCM ${result.truePeak.toFixed(3)} dBTP, FFmpeg ${meter.truePeak} dBTP`);
      assert.ok(meter.truePeak <= -1);
    });
  }

  for (const name of ['sigB', 'LCG burst', '23 kHz', '18800 samples']) {
    test(`masterAudio preflight ${name}`, t => {
      const dir = workspace(t);
      const length = name === '23 kHz' ? 2 * sampleRate : name === '18800 samples' ? 18800 : 10 * sampleRate;
      const left = new Float32Array(length), right = new Float32Array(length);
      let seed = 0x51ed270b;
      const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
      for (let index = 0; index < length; index++) {
        const phase = 2 * Math.PI * 1000 * index / sampleRate;
        if (name === 'LCG burst') {
          const amp = index % 24000 < 600 ? 0.9 : 0.002;
          left[index] = amp * random();
          right[index] = amp * random();
        } else if (name === 'sigB') {
          const burst = index % sampleRate < 96 ? 0.9 * Math.sin(12 * phase + Math.PI / 4) : 0;
          left[index] = right[index] = 10 ** (-30 / 20) * (Math.sin(phase) + 0.45 * Math.sin(20 * phase)) + burst;
        } else if (name === '23 kHz') {
          left[index] = right[index] = 0.2 * (Math.sin(phase) + 0.45 * Math.sin(23 * phase));
        } else left[index] = right[index] = 0.06 * Math.cos(phase);
      }
      if (name === 'sigB' || name === 'LCG burst') {
        const input = { left, right };
        const first = master(input);
        const replay = master(input, { gainDb: first.gainDb, ceilingDb: first.ceilingDb });
        assert.ok(Math.abs(first.integrated - replay.integrated) < 1e-5);
        assert.ok(Math.abs(first.truePeak - replay.truePeak) < 1e-5);
      }
      const result = masterAudio({ left, right }, dir);
      t.diagnostic(`${result.preflightRetries} retries, WAV ${result.integrated.toFixed(3)} LUFS`);
      if (name === 'sigB' || name === 'LCG burst') assert.ok(result.preflightRetries <= 2);
      const wav = measureLoudness(result.path, { ownWav: true });
      t.diagnostic(`FFmpeg WAV ${wav.integrated} LUFS / ${wav.truePeak} dBTP`);
      if (name === '18800 samples') assert.equal(result.integrated, -Infinity);
      else assert.ok(Math.abs(wav.integrated + 14) <= 1);
      assert.ok(wav.truePeak <= -1);
      for (const rate of ['320k', '192k']) {
        const meter = measureAac(join(dir, `aac-${rate}.mp4`));
        t.diagnostic(`${rate} ${meter.integrated} LUFS / ${meter.truePeak} dBTP`);
        assert.ok(Math.abs(meter.integrated + 14) <= 1);
        assert.ok(meter.truePeak <= -1);
      }
    });
  }

  test('low-level gates and the +40 dB gain ceiling agree with ebur128', t => {
    const dir = workspace(t);
    for (const [segments, options] of [
      [[[0.5, -45], [1.5, -67], [8, -71]], {}],
      [[[5, -65], [5, -71]], { loudness: -24 }],
      [[[2, -75]], { gainDb: 30 }],
    ]) {
      const channel = new Float32Array(segments.reduce((total, [seconds]) => total + seconds, 0) * sampleRate);
      let offset = 0;
      for (const [seconds, level] of segments) {
        for (let index = 0; index < seconds * sampleRate; index++) {
          channel[offset++] = 10 ** (level / 20) * Math.sin(2 * Math.PI * 1000 * index / sampleRate);
        }
      }
      const result = master({ left: channel, right: channel }, options);
      const file = join(dir, 'gated.wav');
      writeFileSync(file, writeWav(result));
      const meter = measureLoudness(file, { ownWav: true });
      t.diagnostic(`PCM ${result.integrated.toFixed(3)} LUFS, FFmpeg ${meter.integrated} LUFS`);
      assert.ok(Math.abs(meter.integrated - result.integrated) <= 0.1);
    }
  });

  test('fixed gain pushes reconstructed peaks into the final delivery trim', t => {
    const dir = workspace(t);
    for (const name of [10000, 'white', 'AM']) {
      const result = master(stereoSignal(name), { gainDb: 3, ceilingDb: 3 });
      assert.ok(result.passes.some(pass => pass.step === 'true-peak-trim'));
      const file = join(dir, 'trim.wav');
      writeFileSync(file, writeWav(result));
      const meter = measureLoudness(file, { ownWav: true });
      t.diagnostic(`${name} near ceiling, FFmpeg ${meter.truePeak} dBTP`);
      assert.ok(meter.truePeak <= -1);
      assert.ok(Math.abs(meter.truePeak - result.truePeak) <= 0.25);
      assert.ok(Math.abs(meter.integrated - result.integrated) <= 0.1);
    }
  });

  test('dual-rate AAC preflight centers 1 kHz + 20 kHz', t => {
    const dir = workspace(t);
    const channel = Float32Array.from({ length: 3 * sampleRate }, (_, index) => {
      const phase = 2 * Math.PI * 1000 * index / sampleRate;
      return 0.2 * (Math.sin(phase) + 0.4 * Math.sin(20 * phase));
    });
    const result = masterAudio({ left: channel, right: channel }, dir);
    assert.ok(Math.abs(result.integrated + 14) <= 1);
    for (const rate of ['320k', '192k']) {
      const meter = measureAac(join(dir, `aac-${rate}.mp4`));
      t.diagnostic(`${rate} ${meter.integrated} LUFS / ${meter.truePeak} dBTP`);
      assert.ok(Math.abs(meter.integrated + 14) <= 1);
      assert.ok(meter.truePeak <= -1);
    }
  });
});
