// Tests for E2 Asymmetric A/V Media Compiler (engine/production/asymmetric-assembler.mjs).
// Pure Node unit tests always run (0 skip, zero ffmpeg binary dependency).
// Real FFmpeg/FFprobe E2E tests probe binary availability and run 0-skip locally & in CI render (tests-rest-b).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import {
  AsymmetricAssemblerError,
  applyRaisedCosineCrossfade,
  assertSafePath,
  assembleAsymmetricAV,
  buildConcatManifest,
  detectSpliceDiscontinuity,
  exactSamplesPerFrame,
  hashVideoElementaryStream,
  parseRational,
  publishFileAtomic,
  verifyLoudness,
} from '../../engine/production/asymmetric-assembler.mjs';

const hasBin = cmd => spawnSync(cmd, ['-version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
const ffmpegSkip = !hasBin('ffmpeg') || !hasBin('ffprobe') ? '缺少 FFmpeg / ffprobe' : false;

function listE2TempDirs() {
  return readdirSync(tmpdir()).filter(n => n.startsWith(`beiming-e2-${process.pid}-`));
}

function makeClosedGopSegment(outPath, {
  duration = 1, width = 320, height = 180, fps = 24, rFrameRate = null, freq = 440, videoSrc = 'testsrc2',
  colorSpace = 'bt709', colorTrc = 'bt709', colorPrimaries = 'bt709',
  audioDuration = duration, openGop = false, bframes = 2, timescale = null,
} = {}) {
  const x264 = openGop ? 'open-gop=1:b-pyramid=normal' : 'open-gop=0';
  const rateStr = rFrameRate ?? String(fps);
  const gop = Math.round(fps);
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `${videoSrc}=size=${width}x${height}:rate=${rateStr}:duration=${duration}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=${audioDuration}`,
    '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-g', String(gop), '-keyint_min', String(gop), '-sc_threshold', '0',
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
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + dataBytes, 4); hdr.write('WAVE', 8);
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(3, 20);
  hdr.writeUInt16LE(channels, 22); hdr.writeUInt32LE(sampleRate, 24);
  hdr.writeUInt32LE(sampleRate * channels * 4, 28); hdr.writeUInt16LE(channels * 4, 32); hdr.writeUInt16LE(32, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(dataBytes, 40);
  writeFileSync(outPath, Buffer.concat([hdr, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)]));
}

describe('E2 Asymmetric A/V Media Compiler (Pure Node)', () => {
  let root;
  let dummySeg;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'beiming-e2-unit-'));
    dummySeg = join(root, 'dummy.mp4');
    writeFileSync(dummySeg, Buffer.from('not-a-valid-mp4-stream-001122334455'));
  });

  after(async () => {
    await fsRetryRm(root, { recursive: true, force: true });
  });

  it('U1. Computes exact rational samplesPerFrame (24000/1001 @ 48kHz === 2002) and rejects non-integer ratios', () => {
    assert.deepEqual(parseRational('24000/1001'), { num: 24000, den: 1001 });
    assert.deepEqual(parseRational('24'), { num: 24, den: 1 });
    assert.equal(parseRational('0/1'), null);
    assert.equal(parseRational('24/0'), null);
    assert.equal(parseRational('invalid'), null);

    // Exact BigInt arithmetic avoids float 48000 / (24000/1001) = 2001.9999999999998 drift
    assert.equal(exactSamplesPerFrame(48000, '24000/1001'), 2002);
    assert.equal(exactSamplesPerFrame(48000, { num: 24000, den: 1001 }), 2002);
    assert.equal(exactSamplesPerFrame(48000, '24/1'), 2000);
    assert.equal(exactSamplesPerFrame(48000, '25/1'), 1920);
    assert.equal(exactSamplesPerFrame(48000, '48000/1001'), 1001);

    assert.equal(exactSamplesPerFrame(44100, '24/1'), null);
    assert.equal(exactSamplesPerFrame(48000, '30000/1001'), null);
  });

  it('U2. Generates video-derived duration directives in concat manifest with cross-platform paths', () => {
    const manifest = buildConcatManifest([
      { path: 'work\\seg\'1.mp4', durationSec: 1.0 },
      { path: 'work/seg2.mp4', durationSec: 1.001 },
    ]);
    assert.equal(
      manifest,
      "file 'work/seg'\\''1.mp4'\nduration 1.000000\nfile 'work/seg2.mp4'\nduration 1.001000\n",
    );
  });

  it('U3. Preserves exact timeline positions across 101 segments (0-sample cumulative drift) and detects step pulses', () => {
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

    const rawStep = new Float32Array(4000 * 2);
    rawStep.fill(-0.9, 0, 2000 * 2);
    rawStep.fill(0.9, 2000 * 2);
    const stepCheck = detectSpliceDiscontinuity(rawStep, [2000], { channels: 2, threshold: 0.25 });
    assert.equal(stepCheck.ok, false);
    assert.ok(stepCheck.maxDelta > 1.5);

    // Normal 8kHz @ 48kHz A=0.3 continuous sine has |d1| up to 0.26-0.30 (> 0.25) and MUST pass;
    // a step spike injected at splice on top of 8kHz MUST still fail red.
    const make8k = (nFrames, phaseOffset = 0) => {
      const b = new Float32Array(nFrames * 2);
      for (let f = 0; f < nFrames; f++) {
        const v = 0.3 * Math.sin(2 * Math.PI * 8000 * (phaseOffset + f) / 48000);
        b[f * 2] = v;
        b[f * 2 + 1] = v;
      }
      return b;
    };
    const hf1 = make8k(4800, 0), hf2 = make8k(4800, 4800);
    const hfCont = new Float32Array(9600 * 2);
    hfCont.set(hf1, 0);
    hfCont.set(hf2, 4800 * 2);
    assert.equal(detectSpliceDiscontinuity(hfCont, [4800], { channels: 2, windowSamples: 144, threshold: 0.25 }).ok, true);
    const hfRes = applyRaisedCosineCrossfade([hf1, hf2], { sampleRate: 48000, channels: 2, crossfadeMs: 3 });
    assert.equal(detectSpliceDiscontinuity(hfRes.pcm, hfRes.spliceOffsets, { channels: 2, windowSamples: hfRes.fadeSamples, threshold: 0.25 }).ok, true);

    const hfSpike = new Float32Array(hfCont);
    hfSpike[4800 * 2] = -0.95;
    hfSpike[4800 * 2 + 1] = -0.95;
    assert.equal(detectSpliceDiscontinuity(hfSpike, [4800], { channels: 2, windowSamples: 16, threshold: 0.25 }).ok, false);
  });

  it('U4. Publishes cross-FS atomically (EXDEV staging) and fails closed on non-EXDEV errors', async () => {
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

    let copyCalled = false;
    await assert.rejects(
      () => publishFileAtomic(srcFile, destFile, {
        async renameFn() { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
        async copyFn() { copyCalled = true; },
      }),
      err => err.code === 'EACCES',
    );
    assert.equal(copyCalled, false);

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
  });

  it('U5. Defends path security, invalid inputs, non-integer audioOffsetSamples, and abort cleanup without ffmpeg', async () => {
    const beforeTmp = new Set(listE2TempDirs());

    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [join(root, 'missing.mp4')], outputPath: join(root, 'o1.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INPUT_MISSING',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [], outputPath: join(root, 'o2.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    const subDir = join(root, 'sandbox');
    mkdirSync(subDir, { recursive: true });
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [join(subDir, '..', 'dummy.mp4')], outputPath: join(subDir, 'o3.mp4'), baseDir: subDir }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
    );
    const linkPath = join(root, 'link-dummy.mp4');
    let symlinkCreated = false;
    try { symlinkSync(dummySeg, linkPath); symlinkCreated = true; } catch { /* Windows without symlink privilege */ }
    if (symlinkCreated) {
      assert.throws(
        () => assertSafePath(linkPath, { baseDir: root }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
      );
    }
    // Symlinked ancestor subdir inside baseDir pointing outside must fail-closed on both read and write
    const outsideDir = join(root, 'outside-target');
    const outsideNested = join(outsideDir, 'nested');
    mkdirSync(outsideNested, { recursive: true });
    writeFileSync(join(outsideNested, 'secret.mp4'), 'secret');
    const escapeLink = join(subDir, 'escape-sub');
    let dirLinkCreated = false;
    try { symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir'); dirLinkCreated = true; } catch { /* Windows without symlink privilege */ }
    if (dirLinkCreated) {
      assert.throws(
        () => assertSafePath(join(escapeLink, 'nested', 'secret.mp4'), { baseDir: subDir }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
      );
      assert.throws(
        () => assertSafePath(join(escapeLink, 'nested', 'out.mp4'), { baseDir: subDir, allowMissing: true }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
      );
      assert.throws(
        () => assertSafePath(join(escapeLink, 'newdir', 'out.mp4'), { baseDir: subDir, allowMissing: true }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PATH_SECURITY',
      );
    }
    assert.throws(
      () => applyRaisedCosineCrossfade([new Float32Array(1000)], { crossfadeMs: 1 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'o4.mp4'), baseDir: root, audioCodec: 'mp3' }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({
        segments: [{ path: dummySeg, audioOffsetSamples: 1.5 }],
        outputPath: join(root, 'o5.mp4'),
        baseDir: root,
      }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'o6.mp4'), baseDir: root, signal: ac.signal }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_ABORTED',
    );
    assert.deepEqual(listE2TempDirs().filter(d => !beforeTmp.has(d)), []);
  });

  it('U6. Rejects NaN / Infinity / -Infinity across all public API numeric options (Fail-Closed)', async () => {
    const nonFinite = [NaN, Infinity, -Infinity];
    const pcm = new Float32Array(4800 * 2);
    const stepPcm = new Float32Array(4000 * 2);
    stepPcm.fill(-0.9, 0, 2000 * 2);
    stepPcm.fill(0.9, 2000 * 2);
    const nanPcm = new Float32Array(4000 * 2);
    nanPcm[2000 * 2] = NaN;

    for (const bad of nonFinite) {
      // 1) crossfadeMs / sampleRate / channels in applyRaisedCosineCrossfade & assembleAsymmetricAV
      assert.throws(
        () => applyRaisedCosineCrossfade([pcm], { crossfadeMs: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      assert.throws(
        () => applyRaisedCosineCrossfade([pcm], { sampleRate: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      assert.throws(
        () => applyRaisedCosineCrossfade([pcm], { channels: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      await assert.rejects(
        () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'bad-cf.mp4'), baseDir: root, crossfadeMs: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );

      // 2) spliceDeltaThreshold / spliceWindowSamples in detectSpliceDiscontinuity & assembleAsymmetricAV
      assert.throws(
        () => detectSpliceDiscontinuity(stepPcm, [2000], { threshold: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      assert.throws(
        () => detectSpliceDiscontinuity(stepPcm, [2000], { windowSamples: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      await assert.rejects(
        () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'bad-th.mp4'), baseDir: root, spliceDeltaThreshold: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );

      // 3) maxAlignDriftSamples / spliceWindowSamples / sampleRate / channels in assembleAsymmetricAV
      await assert.rejects(
        () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'bad-dr.mp4'), baseDir: root, maxAlignDriftSamples: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );
      await assert.rejects(
        () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'bad-win.mp4'), baseDir: root, spliceWindowSamples: bad }),
        err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
      );

      // 4) verifyLoudness & assembleAsymmetricAV loudness numeric options
      for (const field of ['targetLufs', 'lufsTolerance', 'maxTruePeakDbtp']) {
        await assert.rejects(
          () => verifyLoudness(dummySeg, { [field]: bad }),
          err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
        );
        await assert.rejects(
          () => assembleAsymmetricAV({ segments: [dummySeg], outputPath: join(root, 'bad-loud.mp4'), baseDir: root, [field]: bad }),
          err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
        );
      }
    }
    // NaN inside PCM samples at splice must also fail discontinuity check
    assert.equal(detectSpliceDiscontinuity(nanPcm, [2000], { channels: 2, threshold: 0.25 }).ok, false);
  });
});

describe('E2 Asymmetric A/V Media Compiler (FFmpeg E2E)', { skip: ffmpegSkip }, () => {
  let root;
  let seg1, seg2, seg3, seg23976, segLongEmbeddedAudio;
  let segOpenGop, segMidCut, segWrongRes, segWrongColor, segWrongTimeBase, segVfr, segShortAudio;
  let hotAudio, quietAudio, longAudio, rep1sAudio, corruptFile;
  let totalRealSamplesTested = 0;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'beiming-e2-ff-'));
    seg1 = join(root, 'seg1.mp4');
    seg2 = join(root, 'seg2.mp4');
    seg3 = join(root, 'seg3.mp4');
    seg23976 = join(root, 'seg-23976.mp4');
    segLongEmbeddedAudio = join(root, 'seg-long-embedded-audio.mp4');
    segOpenGop = join(root, 'seg-opengop.mp4');
    segMidCut = join(root, 'seg-midcut.mp4');
    segWrongRes = join(root, 'seg-wrong-res.mp4');
    segWrongColor = join(root, 'seg-wrong-color.mp4');
    segWrongTimeBase = join(root, 'seg-wrong-tb.mp4');
    segVfr = join(root, 'seg-vfr.mp4');
    segShortAudio = join(root, 'seg-short-audio.mp4');
    hotAudio = join(root, 'hot-clipping.wav');
    quietAudio = join(root, 'quiet.wav');
    longAudio = join(root, 'long-180s.m4a');
    rep1sAudio = join(root, 'rep-1s.wav');
    corruptFile = join(root, 'corrupt.mp4');

    makeClosedGopSegment(seg1, { duration: 1, freq: 330, videoSrc: 'testsrc2' });
    makeClosedGopSegment(seg2, { duration: 1, freq: 440, videoSrc: 'smptebars' });
    makeClosedGopSegment(seg3, { duration: 1, freq: 550, videoSrc: 'rgbtestsrc' });
    makeClosedGopSegment(seg23976, { duration: 1.001, fps: 24, rFrameRate: '24000/1001', audioDuration: 1.001, freq: 440 });
    makeClosedGopSegment(segLongEmbeddedAudio, { duration: 1, audioDuration: 2, freq: 330, videoSrc: 'testsrc2' });
    makeClosedGopSegment(segOpenGop, { duration: 2, freq: 440, openGop: true, bframes: 3 });

    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', '0.3', '-i', seg1, '-c', 'copy', segMidCut], { stdio: 'pipe' });
    makeClosedGopSegment(segWrongRes, { duration: 1, width: 640, height: 360, freq: 440 });
    makeClosedGopSegment(segWrongColor, { duration: 1, colorSpace: 'bt470bg', colorTrc: 'gamma28', colorPrimaries: 'bt470bg', freq: 440 });
    makeClosedGopSegment(segWrongTimeBase, { duration: 1, timescale: 24000, freq: 440 });
    // VFR / PTS gap stream (drop frame 10 with passthrough PTS)
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1',
      '-vf', "select='not(eq(n,10))'", '-fps_mode', 'passthrough', '-c:v', 'libx264', '-profile:v', 'high',
      '-pix_fmt', 'yuv420p', '-g', '24', '-bf', '0', '-x264-params', 'open-gop=0', segVfr,
    ], { stdio: 'pipe' });
    makeClosedGopSegment(segShortAudio, { duration: 1, audioDuration: 0.5, freq: 440 });

    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-af', 'volume=20dB', '-ac', '2', '-c:a', 'pcm_f32le', hotAudio], { stdio: 'pipe' });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=2', '-af', 'volume=-20dB', '-ac', '2', '-c:a', 'pcm_f32le', quietAudio], { stdio: 'pipe' });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=180', '-ac', '2', '-c:a', 'aac', '-b:a', '64k', longAudio], { stdio: 'pipe' });
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=1', '-ac', '2', '-c:a', 'pcm_f32le', rep1sAudio], { stdio: 'pipe' });
    writeFileSync(corruptFile, Buffer.from('not-a-valid-mp4-stream-001122334455'));
  });

  after(async () => {
    assert.ok(totalRealSamplesTested > 0, 'Must test > 0 real ffmpeg samples');
    await fsRetryRm(root, { recursive: true, force: true });
  });

  it('1. Rejects Open-GOP, non-IDR start, corrupt input, and video parameter/time_base mismatches', async () => {
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [corruptFile], outputPath: join(root, 'bad-corrupt.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_PROBE_FAILED',
    );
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
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [segVfr], outputPath: join(root, 'bad-vfr.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_NON_CFR_TIMING',
    );
    totalRealSamplesTested += 7;
  });

  it('2. Rejects audio frame-boundary misalignment and end-to-end splice step-pulse discontinuity', async () => {
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, segShortAudio], outputPath: join(root, 'bad-drift.mp4'), baseDir: root }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, seg2], outputPath: join(root, 'bad-sr.mp4'), baseDir: root, sampleRate: 44100 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_AUDIO_FRAME_BOUNDARY',
    );
    const spikeWav1 = join(root, 'spike1.wav');
    const spikeWav2 = join(root, 'spike2.wav');
    const buf1 = new Float32Array(48000 * 2).fill(0.1);
    const buf2 = new Float32Array(48000 * 2).fill(0.1);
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

  it('4. Rejects EBU R128 loudness and true-peak violations (including NaN/Infinity gates)', async () => {
    await assert.rejects(
      () => verifyLoudness(hotAudio, { targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_LOUDNESS_OUT_OF_SPEC',
    );
    await assert.rejects(
      () => verifyLoudness(quietAudio, { targetLufs: -14.0, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_LOUDNESS_OUT_OF_SPEC',
    );
    await assert.rejects(
      () => verifyLoudness(hotAudio, { targetLufs: NaN, lufsTolerance: 1.0, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => verifyLoudness(hotAudio, { targetLufs: -14.0, lufsTolerance: Infinity, maxTruePeakDbtp: -1.5 }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, segShortAudio], outputPath: join(root, 'nan-drift.mp4'), baseDir: root, maxAlignDriftSamples: NaN }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, seg2], outputPath: join(root, 'nan-cf.mp4'), baseDir: root, crossfadeMs: NaN }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    await assert.rejects(
      () => assembleAsymmetricAV({ segments: [seg1, seg2], outputPath: join(root, 'nan-th.mp4'), baseDir: root, spliceDeltaThreshold: NaN }),
      err => err instanceof AsymmetricAssemblerError && err.code === 'E2_INVALID_INPUT',
    );
    totalRealSamplesTested += 4;
    console.log(`[E2-METRICS] NaN/Inf fail-closed: totalRealSamplesTested=${totalRealSamplesTested}`);
  });

  it('5. Assembles 3-segment Closed-GOP media to AAC (.mp4) and Opus (.mkv) with bit-exact SHA-256 and EBU R128', async () => {
    const pre1 = await hashVideoElementaryStream(seg1, 'h264');
    const pre2 = await hashVideoElementaryStream(seg2, 'h264');
    const pre3 = await hashVideoElementaryStream(seg3, 'h264');
    const beforeTmp = new Set(listE2TempDirs());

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
    assert.equal(resAac.videoVerification.sampleDenominator, 3);
    assert.equal(resAac.videoVerification.totalPackets, 72);
    assert.equal(resAac.videoVerification.allBitExact, true);
    assert.equal(resAac.videoVerification.closedGopVerified, true);
    for (const s of resAac.videoVerification.segments) assert.equal(s.preSha256, s.postSha256);
    assert.ok(Math.abs(resAac.audioVerification.loudness.integratedLufs - (-14.0)) <= 1.0);
    assert.ok(resAac.audioVerification.loudness.truePeakDbtp <= -1.5);
    assert.equal(resAac.audioVerification.spliceCheck.ok, true);
    assert.equal(resAac.audioVerification.totalSamples, 144000);
    assert.deepEqual(resAac.audioVerification.segmentStarts, [0, 48000, 96000]);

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
    assert.equal(resOpus.videoVerification.allBitExact, true);
    assert.ok(Math.abs(resOpus.audioVerification.loudness.integratedLufs - (-14.0)) <= 1.0);
    assert.ok(resOpus.audioVerification.loudness.truePeakDbtp <= -1.5);
    assert.equal(resOpus.audioVerification.spliceCheck.ok, true);
    assert.deepEqual(listE2TempDirs().filter(d => !beforeTmp.has(d)), []);

    console.log(`[E2-METRICS] AAC: denom=${resAac.videoVerification.sampleDenominator}, packets=${resAac.videoVerification.totalPackets}, I=${resAac.audioVerification.loudness.integratedLufs} LUFS, TP=${resAac.audioVerification.loudness.truePeakDbtp} dBTP, maxSpliceDelta=${resAac.audioVerification.spliceCheck.maxDelta}, sha0=${resAac.videoVerification.segments[0].postSha256.slice(0, 12)}`);
    console.log(`[E2-METRICS] Opus: denom=${resOpus.videoVerification.sampleDenominator}, packets=${resOpus.videoVerification.totalPackets}, I=${resOpus.audioVerification.loudness.integratedLufs} LUFS, TP=${resOpus.audioVerification.loudness.truePeakDbtp} dBTP, maxSpliceDelta=${resOpus.audioVerification.spliceCheck.maxDelta}, sha0=${resOpus.videoVerification.segments[0].postSha256.slice(0, 12)}`);
    totalRealSamplesTested += 6;
  });

  it('6. Supports rational 24000/1001 fps (2002 samples/frame @ 48kHz) and video-only concat boundary over longer embedded audio', async () => {
    // 1) Rational 24000/1001 fps exact alignment (24 frames * 2002 = 48048 samples)
    const out23976 = join(root, 'assembled-23976.mp4');
    const res23976 = await assembleAsymmetricAV({
      segments: [seg23976],
      outputPath: out23976,
      baseDir: root,
    });
    assert.equal(res23976.ok, true);
    assert.equal(res23976.audioVerification.samplesPerFrame, 2002);
    assert.equal(res23976.videoVerification.allBitExact, true);

    // 2) Seg1 has 1s video + 2s embedded audio + 1s replacement audioPath; Seg2 has 1s video.
    // Video-only demux + video-derived concat duration keeps output total ~2.0s and seg2 start PTS at 1.000s (not 2.0s).
    const preLongV = await hashVideoElementaryStream(segLongEmbeddedAudio, 'h264');
    const pre2 = await hashVideoElementaryStream(seg2, 'h264');
    const outBoundary = join(root, 'assembled-video-boundary.mp4');
    const resBoundary = await assembleAsymmetricAV({
      segments: [
        { path: segLongEmbeddedAudio, audioPath: rep1sAudio, expectedVideoSha256: preLongV.streamSha256, unmodified: true },
        { path: seg2, expectedVideoSha256: pre2.streamSha256, unmodified: true },
      ],
      outputPath: outBoundary,
      baseDir: root,
    });
    assert.equal(resBoundary.ok, true);
    assert.equal(resBoundary.videoVerification.allBitExact, true);
    const probeOut = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'format=duration:stream=duration:packet=pts_time',
      '-of', 'json', outBoundary,
    ], { encoding: 'utf8' }));
    const totalDur = Number(probeOut.format.duration);
    const seg2StartPts = Number(probeOut.packets[preLongV.packetCount].pts_time);
    assert.ok(Math.abs(totalDur - 2.0) < 0.05, `Expected ~2.0s total duration, got ${totalDur}s`);
    assert.ok(Math.abs(seg2StartPts - 1.0) < 0.02, `Expected seg2 start PTS at 1.0s, got ${seg2StartPts}s`);
    totalRealSamplesTested += 3;
  });

  it('7. Streams >64 MiB decoded PCM (180s) without maxBuffer error and cleans temp dirs', async () => {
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
    totalRealSamplesTested += 1;
  });
});
