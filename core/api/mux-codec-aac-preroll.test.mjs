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

    // 1) 容器级解码（MP4 elst 生效）：严格 48000 样本，尾缀误差 0
    const decRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(decRun.status, 0, String(decRun.stderr ?? ''));
    const actualSamples = decRun.stdout.byteLength / 8;
    const report = assertZeroAacTail({ actualSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(report.tailErrorSamples, 0);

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
    const { decodeTrimFilter } = buildAacPrerollTrimArgs(targetSamples, { aacPrerollSamples: AAC_PREROLL_SAMPLES, sampleRate });
    const trimRun = spawnSync('ffmpeg', [
      '-hide_banner', '-nostdin', '-v', 'error', '-ignore_editlist', '1',
      '-i', mp4Path,
      '-map', '0:a:0', '-vn', '-af', decodeTrimFilter, '-f', 'f32le', '-ac', '2', '-ar', String(sampleRate), 'pipe:1',
    ], { timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    assert.equal(trimRun.status, 0, String(trimRun.stderr ?? ''));
    const trimmedSamples = trimRun.stdout.byteLength / 8;
    const trimmedReport = assertZeroAacTail({ actualSamples: trimmedSamples, targetSamples, aacPrerollSamples: AAC_PREROLL_SAMPLES });
    assert.equal(trimmedReport.tailErrorSamples, 0);
  } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});
