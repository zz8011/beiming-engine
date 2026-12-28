// PR-E2：core/api/mux-codec.mjs AAC 1024 样本前置延迟补偿、零尾缀门禁与真实 FFmpeg 端到端回归。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import {
  AAC_PREROLL_SAMPLES,
  assertZeroAacTail,
  buildAacPrerollTrimArgs,
  containerCodecArgs,
  encodeStereoFloatWav,
  probeFfmpegEncoders,
} from './mux-codec.mjs';

const hasFfmpeg = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
})();

const hasFfprobe = (() => {
  const r = spawnSync('ffprobe', ['-version'], { windowsHide: true });
  return !r.error && r.status === 0;
})();

function measureSineAlignment(pcmBuffer, refMono, prerollSamples) {
  const f = new Float32Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength / 4);
  const sampleCount = f.length / 2;
  let headEnergy = 0;
  for (let i = 0; i < prerollSamples; i++) {
    const s = f[i * 2];
    headEnergy += s * s;
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = prerollSamples; i < sampleCount - prerollSamples; i++) {
    const a = f[i * 2];
    const b = refMono[i];
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  return {
    headRms: Math.sqrt(headEnergy / prerollSamples),
    correlation: dot / Math.sqrt(normA * normB),
  };
}

test('PR-E2 mux-codec：AAC_PREROLL_SAMPLES=1024 参数、libx264 -bf 0 与 +faststart 保持', () => {
  assert.equal(AAC_PREROLL_SAMPLES, 1024);
  const enc = { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null };
  const args = containerCodecArgs('.mp4', 'out.mp4', enc, 'in.wav', 48000, { targetSamples: 48000 });
  const joined = args.join(' ');
  assert.ok(joined.includes('-bf 0'), '必须保留 libx264 -bf 0 确定性主带编码');
  assert.ok(joined.includes('-movflags +faststart'), '必须保留 -movflags +faststart');
  assert.ok(joined.includes('apad,atrim=start_sample=0:end_sample=48000,asetpts=PTS-STARTPTS'), '必须包含精确样本裁剪滤镜');
  assert.ok(!joined.includes('make_zero'), '不得加 -avoid_negative_ts make_zero 破坏 MP4 AAC elst 1024 样本前置延迟补偿');

  const trim = buildAacPrerollTrimArgs(48000);
  assert.equal(trim.plan.aacPrerollSamples, 1024);
  assert.equal(trim.containerDecodeTrimFilter, 'atrim=start_sample=0:end_sample=48000,asetpts=PTS-STARTPTS');
  assert.equal(trim.decodeTrimFilter, 'atrim=start_sample=1024:end_sample=49024,asetpts=PTS-STARTPTS');

  const ok = assertZeroAacTail({ actualSamples: 48000, targetSamples: 48000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.tailErrorSamples, 0);
  assert.equal(ok.aacPrerollSamples, 1024);
});

test('PR-E2 mux-codec 负测：尾缀 > 0 样本、截断 < 0 样本或非法 aacPrerollSamples 一律 fail-closed', () => {
  const enc = { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null };
  // 尾缀 > 0 样本必红
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 48000 + 1024, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === 1024,
  );
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 48001, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === 1,
  );
  // 截断 < 0 样本必红
  assert.throws(
    () => assertZeroAacTail({ actualSamples: 47999, targetSamples: 48000 }),
    (err) => err.code === 'VERIFY_DELIVERY' && err.received.tailErrorSamples === -1,
  );
  // 非法 aacPrerollSamples 必红
  for (const bad of [-1, 1.5, NaN, Infinity, '1024', 999999]) {
    assert.throws(() => assertZeroAacTail({ actualSamples: 48000, targetSamples: 48000, aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => buildAacPrerollTrimArgs(48000, { aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
    assert.throws(() => containerCodecArgs('.mp4', 'out.mp4', enc, 'in.wav', 48000, { targetSamples: 48000, aacPrerollSamples: bad }), { code: 'INVALID_ARGUMENT' });
  }
});

test('PR-E2 mux-codec 真 FFmpeg 端到端：MP4 AAC 封装 + 解码回读严格 0 尾缀误差', { skip: !hasFfmpeg }, async () => {
  const encoders = probeFfmpegEncoders('ffmpeg');
  if (!encoders.h264 || !encoders.aac) return;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-pr-e2-aac-'));
  try {
    const sampleRate = 48000;
    const targetSamples = 48000; // 1.0s @ 48 kHz（24 帧 @ 24fps）
    const left = new Float32Array(targetSamples);
    const right = new Float32Array(targetSamples);
    for (let i = 0; i < targetSamples; i++) {
      const s = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
      left[i] = s;
      right[i] = s;
    }
    const wavPath = path.join(dir, 'in.wav');
    const mp4Path = path.join(dir, 'out.mp4');
    await fs.writeFile(wavPath, encodeStereoFloatWav({ sampleRate, left, right }));

    const codecArgs = containerCodecArgs('.mp4', mp4Path, encoders, wavPath, sampleRate, { targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    const encRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=32x32:r=24:d=1',
      ...codecArgs,
    ], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(encRun.status, 0, encRun.stderr);

    const { containerDecodeTrimFilter, decodeTrimFilter } = buildAacPrerollTrimArgs(targetSamples, { aacPrerollSamples: AAC_PREROLL_SAMPLES, sampleRate });

    // 1) 容器级校验 + 解码（MP4 elst 跳过 1024 preroll，containerDecodeTrimFilter 跨 FFmpeg 版本精确收口末帧补零）
    if (hasFfprobe) {
      const probeRun = spawnSync('ffprobe', [
        '-hide_banner', '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=initial_padding,duration_ts,start_pts',
        '-of', 'json',
        mp4Path,
      ], { encoding: 'utf8', timeout: 30000, windowsHide: true });
      assert.equal(probeRun.status, 0, probeRun.stderr);
      const streamInfo = JSON.parse(probeRun.stdout).streams?.[0];
      assert.equal(Number(streamInfo?.initial_padding), AAC_PREROLL_SAMPLES, 'MP4 音频流必须声明 1024 preroll');
      assert.equal(Number(streamInfo?.duration_ts), targetSamples, 'MP4 elst 时长必须严格等于 48000 样本');
      assert.equal(Number(streamInfo?.start_pts), 0, 'MP4 音频流起点必须对齐 0');
    }
    const decRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-af', containerDecodeTrimFilter, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(decRun.status, 0, String(decRun.stderr ?? ''));
    const actualSamples = decRun.stdout.byteLength / 8;
    const report = assertZeroAacTail({ actualSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(report.tailErrorSamples, 0);
    const decAlign = measureSineAlignment(decRun.stdout, left, AAC_PREROLL_SAMPLES);
    assert.ok(decAlign.headRms > 0.1, `MP4 elst 生效后首 1024 样本不得为静音前导，实测 headRms=${decAlign.headRms}`);
    assert.ok(decAlign.correlation > 0.999, `MP4 elst 生效后波形必须与源正弦波同相，实测 corr=${decAlign.correlation}`);

    // 2) 裸 AAC 解码（跳过 edit list，无 preroll 补偿）：含 1024 前置延迟+帧尾填充 → 必红
    const rawRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-ignore_editlist', '1',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(rawRun.status, 0, String(rawRun.stderr ?? ''));
    const rawSamples = rawRun.stdout.byteLength / 8;
    assert.ok(rawSamples > targetSamples, `裸 AAC 帧数应大于目标 ${targetSamples}，实测 ${rawSamples}`);
    assert.throws(
      () => assertZeroAacTail({ actualSamples: rawSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES }),
      { code: 'VERIFY_DELIVERY' },
    );

    // 3) 裸 AAC 解码叠加 buildAacPrerollTrimArgs.decodeTrimFilter（跳过 1024 preroll 并精裁）→ 严格 0 尾缀
    const trimRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-ignore_editlist', '1',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-af', decodeTrimFilter, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(trimRun.status, 0, String(trimRun.stderr ?? ''));
    const trimmedSamples = trimRun.stdout.byteLength / 8;
    const trimmedReport = assertZeroAacTail({ actualSamples: trimmedSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(trimmedReport.tailErrorSamples, 0);
    const trimAlign = measureSineAlignment(trimRun.stdout, left, AAC_PREROLL_SAMPLES);
    assert.ok(trimAlign.headRms > 0.1, `decodeTrimFilter 裁剪后首 1024 样本不得为静音前导，实测 headRms=${trimAlign.headRms}`);
    assert.ok(trimAlign.correlation > 0.999, `decodeTrimFilter 裁剪后波形必须与源正弦波同相，实测 corr=${trimAlign.correlation}`);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});
