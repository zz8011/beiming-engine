// Tests for E2 Asymmetric A/V Media Compiler (engine/production/asymmetric-assembler.mjs).
// All media samples are synthesized live via real ffmpeg/ffprobe; zero-sample runs fail.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  AsymmetricAssemblerError,
  applyRaisedCosineCrossfade,
  assembleAsymmetricAV,
  detectSpliceDiscontinuity,
  hashVideoElementaryStream,
  publishFileAtomic,
  verifyLoudness,
} from '../../engine/production/asymmetric-assembler.mjs';

function makeClosedGopSegment(outPath, {
  duration = 1, width = 320, height = 180, fps = 24, freq = 440, videoSrc = 'testsrc2',
  colorSpace = 'bt709', colorTrc = 'bt709', colorPrimaries = 'bt709',
  audioDuration = duration, openGop = false, bframes = 2, timescale = null,
} = {}) {
  const x264 = openGop ? 'open-gop=1:b-pyramid=normal' : 'open-gop=0';
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `${videoSrc}=size=${width}x${height}:rate=${fps}:duration=${duration}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${audioDuration}`,
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-g', String(fps), '-keyint_min', String(fps), '-sc_threshold', '0',
    '-bf', String(bframes), '-x264-params', x264,
    '-colorspace', colorSpace, '-color_trc', colorTrc, '-color_primaries', colorPrimaries,
    ...(timescale ? ['-video_track_timescale', String(timescale)] : []),
    '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '192k',
    outPath,
  ], { stdio: 'pipe' });
}

function makeFloat32Wav(outPath, samples, sampleRate = 48000, channels = 2) {
  const dataBytes = samples.byteLength;
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0);
  hdr.writeUInt32LE(36 + dataBytes, 4);
  hdr.write('WAVE', 8);
  hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(3, 20);
  hdr.writeUInt16LE(channels, 22);
  hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * channels * 4, 28);
  hdr.writeUInt16LE(channels * 4, 32);
  hdr.writeUInt16LE(32, 34);
  hdr.write('data', 36);
  hdr.writeUInt32LE(dataBytes, 40);
  writeFileSync(outPath, Buffer.concat([hdr, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]));
}

function listE2TempDirs() {
  return readdirSync(tmpdir()).filter(n => n.startsWith(`beiming-e2-${process.pid}-`));
}

describe('E2 Asymmetric A/V Media Compiler', () => {
  let root;
  let seg1, seg2, seg3;
  let segOpenGop, segMidCut, segWrongRes, segWrongColor, segWrongTimeBase, segShortAudio;
  let hotAudio, quietAudio, longAudio, corruptFile;
  let totalRealSamplesTested = 0;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'beiming-e2-test-'));
    seg1 = join(root, 'seg1.mp4');
    seg2 = join(root, 'seg2.mp4');
    seg3 = join(root, 'seg3.mp4');
    segOpenGop = join(root, 'seg-opengop.mp4');
    segMidCut = join(root, 'seg-midcut.mp4');
    segWrongRes = join(root, 'seg-wrong-res.mp4');
    segWrongColor = join(root, 'seg-wrong-color.mp4');
    segWrongTimeBase = join(root, 'seg-wrong-tb.mp4');
    segShortAudio = join(root, 'seg-short-audio.mp4');
    hotAudio = join(root, 'hot-clipping.wav');
    quietAudio = join(root, 'quiet.wav');
    longAudio = join(root, 'long-180s.m4a');
    corruptFile = join(root, 'corrupt.mp4');

    makeClosedGopSegment(seg1, { duration: 1, freq: 330, videoSrc: 'testsrc2' });
    makeClosedGopSegment(seg2, { duration: 1, freq: 440, videoSrc: 'smptebars' });
    makeClosedGopSegment(seg3, { duration: 1, freq: 550, videoSrc: 'rgbtestsrc' });
    makeClosedGopSegment(segOpenGop, { duration: 2, freq: 440, openGop: true, bframes: 3 });

    // Cut mid-GOP with stream copy so first packet is NOT a keyframe/IDR.
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-ss', '0.3', '-i', seg1, '-c', 'copy', segMidCut,
    ], { stdio: 'pipe' });

    makeClosedGopSegment(segWrongRes, { duration: 1, width: 640, height: 360, freq: 440 });
    makeClosedGopSegment(segWrongColor, { duration: 1, colorSpace: 'bt470bg', colorTrc: 'gamma28', colorPrimaries: 'bt470bg', freq: 440 });
    makeClosedGopSegment(segWrongTimeBase, { duration: 1, timescale: 24000, freq: 440 });
    makeClosedGopSegment(segShortAudio, { duration: 1, audioDuration: 0.5, freq: 440 });

    // Loudness negative samples: clipping hot (-1 LUFS / ~0 dBTP) and too quiet (-30 LUFS).
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2',
      '-af', 'volume=20dB', '-ac', '2', '-c:a', 'pcm_f32le', hotAudio,
    ], { stdio: 'pipe' });
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2',
      '-af', 'volume=-20dB', '-ac', '2', '-c:a', 'pcm_f32le', quietAudio,
    ], { stdio: 'pipe' });
    // 180s audio -> 180 * 48000 * 2 * 4 = 69.12 MiB decoded Float32 PCM (> 64 MiB maxBuffer).
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=180',
      '-ac', '2', '-c:a', 'aac', '-b:a', '64k', longAudio,
    ], { stdio: 'pipe' });
    writeFileSync(corruptFile, Buffer.from('not-a-valid-mp4-stream-001122334455'));
  });

  after(async () => {
    assert.ok(totalRealSamplesTested > 0, 'Must test > 0 real ffmpeg samples');
    await fsRetryRm(root, { recursive: true, force: true });
  });

  it('1. Rejects Open-GOP, non-IDR splice start, and video parameter mismatches', async () => {
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [segOpenGop, seg2], outputPath: join(root, 'bad-og.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_NOT_CLOSED_GOP',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [segMidCut, seg2], outputPath: join(root, 'bad-mid.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_NOT_CLOSED_GOP',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, segWrongRes], outputPath: join(root, 'bad-res.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_VIDEO_PARAM_MISMATCH',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, segWrongColor], outputPath: join(root, 'bad-clr.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_VIDEO_PARAM_MISMATCH',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, segWrongTimeBase], outputPath: join(root, 'bad-tb.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_VIDEO_PARAM_MISMATCH' && err.details?.key === 'time_base',
    );
    totalRealSamplesTested += 5;
  });

  it('2. Rejects audio frame-boundary misalignment and splice step-pulse discontinuity', async () => {
    // Non-integer audioOffsetSamples
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [{ path: seg1, audioOffsetSamples: 1.5 }, seg2],
        outputPath: join(root, 'bad-off.mp4'),
        baseDir: root,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    // Audio sample count drift exceeding frame boundary
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [seg1, segShortAudio],
        outputPath: join(root, 'bad-drift.mp4'),
        baseDir: root,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    // Non-integer samplesPerFrame (44100 / 24 = 1837.5)
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [seg1, seg2],
        outputPath: join(root, 'bad-sr.mp4'),
        baseDir: root,
        sampleRate: 44100,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    // Direct step-pulse discontinuity detection
    const rawStep = new Float32Array(4000 * 2);
    rawStep.fill(-0.9, 0, 2000 * 2);
    rawStep.fill(0.9, 2000 * 2);
    const stepCheck = detectSpliceDiscontinuity(rawStep, [2000], { channels: 2, threshold: 0.25 });
    assert.equal(stepCheck.ok, false);
    assert.ok(stepCheck.maxDelta > 1.5);

    // End-to-end step impulse injected inside splice window -> E2_AUDIO_SPLICE_DISCONTINUITY
    const spikeWav1 = join(root, 'spike1.wav');
    const spikeWav2 = join(root, 'spike2.wav');
    const buf1 = new Float32Array(48000 * 2).fill(0.1);
    const buf2 = new Float32Array(48000 * 2).fill(0.1);
    // Inject sharp step pulse right at center of 3ms (144-sample) crossfade region (sample 72 of seg2).
    buf2[71 * 2] = -0.95; buf2[71 * 2 + 1] = -0.95;
    buf2[72 * 2] = 0.95; buf2[72 * 2 + 1] = 0.95;
    makeFloat32Wav(spikeWav1, buf1);
    makeFloat32Wav(spikeWav2, buf2);
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [{ path: seg1, audioPath: spikeWav1 }, { path: seg2, audioPath: spikeWav2 }],
        outputPath: join(root, 'bad-spike.mp4'),
        baseDir: root,
        strictExactSamples: true,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_SPLICE_DISCONTINUITY',
    );
    totalRealSamplesTested += 3;
  });

  it('3. Detects unmodified shot video elementary stream SHA-256 tampering', async () => {
    const h1 = await hashVideoElementaryStream(seg1, 'h264');
    const h2 = await hashVideoElementaryStream(seg2, 'h264');
    assert.equal(h1.packetCount, 24);
    assert.match(h1.streamSha256, /^[0-9a-f]{64}$/);
    const tamperedHash = `${h1.streamSha256.slice(0, -1)}${h1.streamSha256.endsWith('0') ? '1' : '0'}`;

    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [{ path: seg1, expectedVideoSha256: tamperedHash }, seg2],
        outputPath: join(root, 'bad-sha.mp4'),
        baseDir: root,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_VIDEO_SHA256_MISMATCH',
    );
    // Substituting seg2 where seg1's baseline hash is expected must also fail red.
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [{ path: seg2, expectedVideoSha256: h1.streamSha256 }, { path: seg3, expectedVideoSha256: h2.streamSha256 }],
        outputPath: join(root, 'bad-sub.mp4'),
        baseDir: root,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_VIDEO_SHA256_MISMATCH',
    );
    totalRealSamplesTested += 2;
  });

  it('4. Rejects EBU R128 loudness and true-peak violations', async () => {
    await assert.rejects(
      () => verifyLoudness(hotAudio, { targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_LOUDNESS_OUT_OF_SPEC',
    );
    await assert.rejects(
      () => verifyLoudness(quietAudio, { targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_LOUDNESS_OUT_OF_SPEC',
    );
    totalRealSamplesTested += 2;
  });

  it('5. Assembles 3-segment Closed-GOP media to AAC (.mp4) and Opus (.mkv) with bit-exact SHA-256 and EBU R128', async () => {
    const pre1 = await hashVideoElementaryStream(seg1, 'h264');
    const pre2 = await hashVideoElementaryStream(seg2, 'h264');
    const pre3 = await hashVideoElementaryStream(seg3, 'h264');
    const beforeTmp = new Set(listE2TempDirs());

    // AAC (.mp4)
    const outAac = join(root, 'assembled-aac.mp4');
    const resAac = await assembleAsymmetricAV({
      segments: [
        { path: seg1, expectedVideoSha256: pre1.streamSha256, unmodified: true },
        { path: seg2, expectedVideoSha256: pre2.streamSha256, unmodified: true },
        { path: seg3, expectedVideoSha256: pre3.streamSha256, unmodified: true },
      ],
      outputPath: outAac,
      baseDir: root,
      audioCodec: 'aac',
      crossfadeMs: 3,
    });
    assert.equal(resAac.ok, true);
    assert.equal(resAac.audioCodec, 'aac');
    assert.equal(resAac.videoVerification.sampleDenominator, 3);
    assert.equal(resAac.videoVerification.totalPackets, 72);
    assert.equal(resAac.videoVerification.allBitExact, true);
    assert.equal(resAac.videoVerification.closedGopVerified, true);
    for (const s of resAac.videoVerification.segments) {
      assert.equal(s.bitExact, true);
      assert.equal(s.preSha256, s.postSha256);
    }
    assert.ok(Math.abs(resAac.audioVerification.loudness.integratedLufs - (-14.0)) <= 1.0);
    assert.ok(resAac.audioVerification.loudness.truePeakDbtp <= -1.5);
    assert.equal(resAac.audioVerification.spliceCheck.ok, true);
    assert.equal(resAac.audioVerification.totalSamples, 144000);
    assert.deepEqual(resAac.audioVerification.segmentStarts, [0, 48000, 96000]);

    // Opus (.mkv)
    const outOpus = join(root, 'assembled-opus.mkv');
    const resOpus = await assembleAsymmetricAV({
      segments: [
        { path: seg1, expectedVideoSha256: pre1.streamSha256, unmodified: true },
        { path: seg2, expectedVideoSha256: pre2.streamSha256, unmodified: true },
        { path: seg3, expectedVideoSha256: pre3.streamSha256, unmodified: true },
      ],
      outputPath: outOpus,
      baseDir: root,
      audioCodec: 'opus',
      crossfadeMs: 5,
    });
    assert.equal(resOpus.ok, true);
    assert.equal(resOpus.audioCodec, 'opus');
    assert.equal(resOpus.videoVerification.sampleDenominator, 3);
    assert.equal(resOpus.videoVerification.allBitExact, true);
    assert.ok(Math.abs(resOpus.audioVerification.loudness.integratedLufs - (-14.0)) <= 1.0);
    assert.ok(resOpus.audioVerification.loudness.truePeakDbtp <= -1.5);
    assert.equal(resOpus.audioVerification.spliceCheck.ok, true);

    // Verify 100% temp dir cleanup (zero new beiming-e2-* leaked).
    const leaked = listE2TempDirs().filter(d => !beforeTmp.has(d));
    assert.deepEqual(leaked, []);
    console.log(`[E2-METRICS] AAC: denom=${resAac.videoVerification.sampleDenominator}, packets=${resAac.videoVerification.totalPackets}, I=${resAac.audioVerification.loudness.integratedLufs} LUFS, TP=${resAac.audioVerification.loudness.truePeakDbtp} dBTP, maxSpliceDelta=${resAac.audioVerification.spliceCheck.maxDelta}, sha0=${resAac.videoVerification.segments[0].postSha256.slice(0, 12)}`);
    console.log(`[E2-METRICS] Opus: denom=${resOpus.videoVerification.sampleDenominator}, packets=${resOpus.videoVerification.totalPackets}, I=${resOpus.audioVerification.loudness.integratedLufs} LUFS, TP=${resOpus.audioVerification.loudness.truePeakDbtp} dBTP, maxSpliceDelta=${resOpus.audioVerification.spliceCheck.maxDelta}, sha0=${resOpus.videoVerification.segments[0].postSha256.slice(0, 12)}`);
    totalRealSamplesTested += 6;
  });

  it('6. Defends against 7-class negative samples (missing, corrupt, zero-seg, traversal, symlink, invalid opts, abort cleanup)', async () => {
    const beforeTmp = new Set(listE2TempDirs());

    // 1) Missing input
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [join(root, 'missing.mp4')], outputPath: join(root, 'o1.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INPUT_MISSING',
    );
    // 2) Corrupt file
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [corruptFile], outputPath: join(root, 'o2.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PROBE_FAILED',
    );
    // 3) Zero segments
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [], outputPath: join(root, 'o3.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    // 4) Path traversal escaping baseDir
    const subDir = join(root, 'sandbox');
    mkdirSync(subDir, { recursive: true });
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [join(subDir, '..', 'seg1.mp4')], outputPath: join(subDir, 'o4.mp4'), baseDir: subDir }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
    );
    // 5) Symlink input rejected
    const linkPath = join(root, 'link-seg1.mp4');
    symlinkSync(seg1, linkPath);
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [linkPath], outputPath: join(root, 'o5.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
    );
    // 6) Out-of-range crossfadeMs & unsupported codec
    assert.throws(
      () => applyRaisedCosineCrossfade([new Float32Array(1000)], { crossfadeMs: 1 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1], outputPath: join(root, 'o6.mp4'), baseDir: root, audioCodec: 'mp3' }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    // 7) Abnormal abort cleans up temp dirs
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, seg2], outputPath: join(root, 'o7.mp4'), baseDir: root, signal: ac.signal }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_ABORTED',
    );
    const leaked = listE2TempDirs().filter(d => !beforeTmp.has(d));
    assert.deepEqual(leaked, []);
    totalRealSamplesTested += 1;
  });

  it('7. Preserves exact timeline positions across 101 segments (0-sample cumulative drift)', () => {
    const segFrames = 48000;
    const count = 101;
    const segs = Array.from({ length: count }, (_, idx) => {
      const buf = new Float32Array(segFrames * 2);
      const freq = 330 + (idx % 5) * 55;
      for (let f = 0; f < segFrames; f++) {
        const v = 0.5 * Math.sin(2 * Math.PI * freq * f / 48000);
        buf[f * 2] = v;
        buf[f * 2 + 1] = v;
      }
      return buf;
    });
    const res = applyRaisedCosineCrossfade(segs, { sampleRate: 48000, channels: 2, crossfadeMs: 3 });
    assert.equal(res.totalSamples, count * segFrames);
    assert.equal(res.segmentStarts.length, count);
    for (let i = 0; i < count; i++) assert.equal(res.segmentStarts[i], i * segFrames);
    const halfFade = Math.floor(res.fadeSamples / 2);
    const lastStart = res.segmentStarts[count - 1];
    const lastSeg = segs[count - 1];
    for (let f = halfFade; f < segFrames - 96; f += 500) {
      assert.equal(res.pcm[(lastStart + f) * 2], lastSeg[f * 2]);
    }
    const check = detectSpliceDiscontinuity(res.pcm, res.spliceOffsets, { channels: 2, windowSamples: res.fadeSamples, threshold: 0.25 });
    assert.equal(check.ok, true);
    assert.equal(check.spliceCount, count - 1);
  });

  it('8. Streams >64 MiB decoded PCM without maxBuffer error and publishes cross-FS atomically', async () => {
    const beforeTmp = new Set(listE2TempDirs());
    const outLong = join(root, 'assembled-long-180s.mp4');
    const resLong = await assembleAsymmetricAV({
      segments: [{ path: seg1, audioPath: longAudio, expectedAudioSamples: 180 * 48000 }],
      outputPath: outLong,
      baseDir: root,
      audioCodec: 'aac',
      maxAlignDriftSamples: 4096,
    });
    assert.equal(resLong.ok, true);
    assert.equal(resLong.audioVerification.totalSamples, 180 * 48000);
    assert.equal(resLong.videoVerification.allBitExact, true);
    assert.deepEqual(listE2TempDirs().filter(d => !beforeTmp.has(d)), []);

    // Atomic cross-filesystem publish (EXDEV) & fail-closed on non-EXDEV errors
    const pubDir = join(root, 'pub');
    mkdirSync(pubDir, { recursive: true });
    const srcFile = join(root, 'pub-src.bin');
    const destFile = join(pubDir, 'target.mp4');
    writeFileSync(srcFile, 'new-video-payload');
    writeFileSync(destFile, 'existing-intact-payload');

    let copyDest = null;
    let renamedStage = null;
    let calls = 0;
    await publishFileAtomic(srcFile, destFile, {
      async renameFn(src, dst) {
        calls++;
        if (calls === 1) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
        renamedStage = src;
        writeFileSync(dst, readFileSync(src));
      },
      async copyFn(src, dst) {
        copyDest = dst;
        writeFileSync(dst, readFileSync(src));
      },
    });
    assert.notEqual(copyDest, destFile);
    assert.equal(dirname(copyDest), dirname(destFile));
    assert.equal(renamedStage, copyDest);
    assert.equal(readFileSync(destFile, 'utf8'), 'new-video-payload');

    // Non-EXDEV error must rethrow directly without calling copyFn
    let copyCalled = false;
    await assert.rejects(
      () => publishFileAtomic(srcFile, destFile, {
        async renameFn() { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
        async copyFn() { copyCalled = true; },
      }),
      err => err.code === 'EACCES',
    );
    assert.equal(copyCalled, false);

    // Failed EXDEV stage cleans up stageTemp and preserves existing destFile
    writeFileSync(destFile, 'preserved-payload');
    let cleanedTemp = null;
    await assert.rejects(
      () => publishFileAtomic(srcFile, destFile, {
        async renameFn() { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); },
        async copyFn() { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); },
        async rmFn(p) { cleanedTemp = p; },
      }),
      err => err.code === 'ENOSPC',
    );
    assert.ok(cleanedTemp && dirname(cleanedTemp) === dirname(destFile));
    assert.equal(readFileSync(destFile, 'utf8'), 'preserved-payload');
    totalRealSamplesTested += 1;
  });
});
