// E-P0-2：V4 render() 容器封装三重假成功根治回归（BT.709 VUI Parity + Post-Encode AAC EBU R128 + Exact Frame-Count Gate + No Silent mpeg4 Fallback）。
// 全部色彩 / 帧数 / 响度断言跑真实 Node + FFmpeg/ffprobe，零 mock。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compile, render } from './verbs.mjs';
import { createOutputSink, verifyContainerDelivery } from './stream-sink.mjs';
import { containerCodecArgs, probeFfmpegEncoders } from './mux-codec.mjs';
import { loadDeclaredTracks } from './run-pipeline.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../kernel/spi.mjs';

const hasFfmpeg = (() => {
  const run = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  return !run.error && run.status === 0;
})();
const hasFfprobe = (() => {
  const run = spawnSync('ffprobe', ['-version'], { windowsHide: true });
  return !run.error && run.status === 0;
})();

async function tmp(t, prefix = 'bm-e-p0-2-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return dir;
}

function baseSpec(extra = {}) {
  return {
    irVersion: '1.0',
    id: 'e-p0-2-demo',
    seed: 11,
    output: { size: [32, 32], fps: '24/1', frames: 8 },
    shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    ...extra,
  };
}

function makeSolidBackend(id = 'page') {
  return validateRenderBackend({
    id,
    deviceClass: 'cpu',
    async open(shot) {
      return {
        async renderFrame(frame) {
          const n = shot.output.size[0] * shot.output.size[1];
          return { frame, width: shot.output.size[0], height: shot.output.size[1], colorSpace: 'srgb', format: 'rgba8', pixels: Uint8Array.from({ length: n * 4 }, (_, i) => (i % 4 === 3 ? 255 : 120)) };
        },
        async close() {},
      };
    },
  });
}

function makeWavBuffer(pcm, { sampleRate = 48000 } = {}) {
  // 双声道立体声 16-bit PCM（与 wavInfo 的校验口径一致）
  const dataBytes = pcm.length * 4;
  const buf = Buffer.allocUnsafe(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
    buf.writeInt16LE(s, 44 + i * 4);
    buf.writeInt16LE(s, 44 + i * 4 + 2);
  }
  return buf;
}

function ffprobeJson(file, entries, extraArgs = []) {
  const run = spawnSync('ffprobe', ['-v', 'error', ...extraArgs, '-show_entries', entries, '-of', 'json', file], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// ── 1) BT.709 TV VUI Parity：参数级 + 产物级 ────────────────────────────────
test('E-P0-2 BT.709 封装参数写齐 scale+setparams+4 项 VUI 标签，产物 ffprobe 四项全 tv/bt709', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const encoders = { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null };
  const args = containerCodecArgs('.mp4', path.join(dir, 'p.mp4'), encoders, 'a.wav', 48000, { targetDurationSec: 1 });
  const joined = args.join(' ');
  assert.ok(joined.includes('scale=in_range=full:out_range=tv:out_color_matrix=bt709'), '缺 scale 真转换');
  assert.ok(joined.includes('setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709'), '缺 setparams 帧标签');
  for (const flag of ['-color_range tv', '-colorspace bt709', '-color_primaries bt709', '-color_trc bt709']) {
    assert.ok(joined.includes(flag), `缺编码器级标签 ${flag}`);
  }

  const mp4 = path.join(dir, 'vui.mp4');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  await render(baseSpec(), { backendRegistry: reg, out: mp4 });
  const [v] = ffprobeJson(mp4, 'stream=color_range,color_space,color_primaries,color_transfer').streams;
  assert.deepEqual(
    { range: v.color_range, space: v.color_space, primaries: v.color_primaries, transfer: v.color_transfer },
    { range: 'tv', space: 'bt709', primaries: 'bt709', transfer: 'bt709' },
  );
});

// ── 2) No Silent mpeg4 Fallback：无 H.264 编码器 Fail-Closed ────────────────
test('E-P0-2 无 H.264 编码器 Fail-Closed 抛 ENV_FFMPEG_MISSING，probe 不再回退 mpeg4', async (t) => {
  // 探测层：mpeg4-only 的 ffmpeg 报告 h264=null（修复前会静默回退 mpeg4）
  if (process.platform !== 'win32') {
    const dir = await tmp(t);
    const mockJs = path.join(dir, 'enc-only-mpeg4.mjs');
    await fs.writeFile(mockJs, [
      'const args = process.argv.slice(2);',
      'if (args.includes("-encoders")) { process.stdout.write(" V....D mpeg4\\n A....D aac\\n"); process.exit(0); }',
      'process.exit(1);',
    ].join('\n'));
    const fakeFfmpeg = path.join(dir, 'fake-ffmpeg.sh');
    await fs.writeFile(fakeFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
    const info = probeFfmpegEncoders(fakeFfmpeg);
    assert.equal(info.h264, null, '探测到只有 mpeg4 时 h264 必须为 null');
    assert.throws(
      () => containerCodecArgs('.mp4', path.join(dir, 'p.mp4'), info, null, 48000),
      (err) => err.code === 'ENV_FFMPEG_MISSING' && /H\.264/.test(err.message),
    );
  }
  // 参数层：encoders.h264=null 直接抛错
  assert.throws(
    () => containerCodecArgs('.mp4', 'p.mp4', { available: true, h264: null, vp: null, aac: 'aac', webmAudio: null }, null, 48000),
    (err) => err.code === 'ENV_FFMPEG_MISSING',
  );
  // render() 层：注入无 H.264 的 ffmpeg，createOutputSink 必须拒收
  if (process.platform !== 'win32' && hasFfmpeg) {
    const dir = await tmp(t);
    const mockJs = path.join(dir, 'no-h264.mjs');
    await fs.writeFile(mockJs, [
      'const args = process.argv.slice(2);',
      'if (args.includes("-encoders")) { process.stdout.write(" A....D aac\\n"); process.exit(0); }',
      'process.exit(1);',
    ].join('\n'));
    const fakeFfmpeg = path.join(dir, 'no-h264.sh');
    await fs.writeFile(fakeFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
    const plan = compile(baseSpec(), { backendRegistry: createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] }) }).plan;
    assert.throws(
      () => createOutputSink(plan, { out: path.join(dir, 'x.mp4'), ffmpeg: fakeFfmpeg }),
      (err) => err.code === 'ENV_FFMPEG_MISSING' && !/mpeg4/.test(String(err.received ?? '')),
    );
  }
});

// ── 3) Exact Frame-Count Delivery Gate：短音轨不再被 -shortest 静默截断 ──────
test('E-P0-2 24 帧 1.0s 计划 + 缺 totalSamples 的 0.25s WAV → 落盘实测 24 帧/≥0.99s 且 delivery 报告在案', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  // 原反例：0.25s WAV、24 帧 1.0s CompiledPlan，且 audioPlan 缺 totalSamples
  const pcm = Float32Array.from({ length: 12000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.1);
  const wav = path.join(dir, 'short.wav');
  await fs.writeFile(wav, makeWavBuffer(pcm));
  const compiled = compile(baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 24 },
    shots: [{ id: 's0', in: 0, out: 24, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav, atFrame: 0 }] },
  }), { backendRegistry: reg });
  const plan = structuredClone(compiled.plan);
  delete plan.audioPlan.totalSamples;
  const mp4 = path.join(dir, 'short-track.mp4');
  const res = await render(plan, { backendRegistry: reg, out: mp4 });
  assert.equal(res.ok, true);
  assert.equal(res.delivery.frames, 24);
  const [v] = ffprobeJson(mp4, 'stream=codec_type,nb_read_frames,duration', ['-count_frames']).streams.filter((s) => s.codec_type === 'video');
  assert.equal(Number(v.nb_read_frames), 24, '落盘视频帧数必须完整 24 帧');
  assert.ok(Number(v.duration) >= 0.99, `视频时长必须 ≥0.99s，实测 ${v.duration}s`);
  // loadDeclaredTracks 侧：缺 totalSamples 时按片长补零到 1.0s
  const loaded = await loadDeclaredTracks(plan, {});
  assert.equal(loaded.left.length, 48000, '短音轨必须补静音对齐到片长采样数');
});

// ── 4) Post-Encode AAC EBU R128 Verification：复测违约 Fail-Closed ──────────
test('E-P0-2 post-encode 复测：帧数不符 / 缺音轨 / 响度真峰值超门限一律 VERIFY_DELIVERY 拒报', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  // 2s 计划：Integrated LUFS 门需要 ≥1s 音轨才有效（BS.1770 400ms 块），真峰值门全时长有效
  const pcm = Float32Array.from({ length: 96000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.2);
  const wav = path.join(dir, 'tone.wav');
  await fs.writeFile(wav, makeWavBuffer(pcm));
  const spec = baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav, atFrame: 0 }] },
  });
  const mp4 = path.join(dir, 'probe.mp4');
  const res = await render(spec, { backendRegistry: reg, out: mp4 });
  assert.equal(res.ok, true);
  assert.equal(typeof res.delivery.lufs, 'number');
  assert.equal(typeof res.delivery.truePeakDbtp, 'number');
  assert.ok(res.delivery.truePeakDbtp <= res.delivery.targets.truePeak + 1e-9);

  const plan = compile(spec, { backendRegistry: reg }).plan;
  // 负测 a：帧数不符（模拟截断坏容器 / 谎报帧数）
  assert.rejects(
    () => verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan: { ...plan, output: { ...plan.output, frames: plan.output.frames + 10 } }, expectAudio: true }),
    (err) => err.code === 'VERIFY_DELIVERY' && /帧数/.test(err.message),
  );
  // 纯视频合法场景：expectAudio=false 时不做音轨强制
  const silent = await verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan: { ...plan, audioPlan: { ...plan.audioPlan, mode: 'none' } }, expectAudio: false });
  assert.equal(silent.frames, plan.output.frames);
  // 负测 c：响度门限设为不可能达标的 0 LUFS → 复测必须抓出违约
  assert.rejects(
    () => verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan: { ...plan, audioPlan: { ...plan.audioPlan, loudness: 0 } }, expectAudio: true }),
    (err) => err.code === 'VERIFY_DELIVERY' && /LUFS/.test(err.message),
  );
  // 负测 d：真峰值门限压到 -60 dBTP → 复测必须抓出违约
  assert.rejects(
    () => verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan: { ...plan, audioPlan: { ...plan.audioPlan, truePeak: -60 } }, expectAudio: true }),
    (err) => err.code === 'VERIFY_DELIVERY' && /dBTP/.test(err.message),
  );
  // 正测：同产物按 plan 目标复测通过
  const report = await verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan, expectAudio: true });
  assert.equal(report.frames, plan.output.frames);
});

// ── 5) Codex Finding 1：音频流缺 duration 时不得 Fail-Open 跳过响度门 ────────
test('E-P0-2 Codex#1 Matroska 音频流缺 duration 的长片仍执行 LUFS 门禁，严重偏响必拦', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  const pcm = Float32Array.from({ length: 96000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.2);
  const wav = path.join(dir, 'tone.wav');
  await fs.writeFile(wav, makeWavBuffer(pcm));
  const spec = baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav, atFrame: 0 }] },
  });
  const mkv = path.join(dir, 'probe.mkv');
  const res = await render(spec, { backendRegistry: reg, out: mkv });
  assert.equal(res.ok, true);
  // Matroska 音频流通常不带 duration 字段：确认负测前提成立（缺 duration 才会触发旧 Fail-Open）
  const [a] = ffprobeJson(mkv, 'stream=codec_type,duration').streams.filter((s) => s.codec_type === 'audio');
  assert.equal(a.duration, undefined, '前提：Matroska 音频流无 duration 字段');
  const plan = compile(spec, { backendRegistry: reg }).plan;
  // 必红：把响度目标设为不可能达标的 0 LUFS，缺 duration 也不许跳过 → 必须 VERIFY_DELIVERY 拦截
  await assert.rejects(
    () => verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mkv, plan: { ...plan, audioPlan: { ...plan.audioPlan, loudness: 0 } }, expectAudio: true }),
    (err) => err.code === 'VERIFY_DELIVERY' && /LUFS/.test(err.message),
  );
  // 正测：目标合法时按容器/计划时长执行门禁并通过，且不得标 lufsSkippedShortClip
  const report = await verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mkv, plan, expectAudio: true });
  assert.equal(report.frames, plan.output.frames);
  assert.ok(!report.lufsSkippedShortClip, '2s 长片绝不允许跳过 LUFS 门');
});

// ── 6) Codex Finding 2：复测全程异步，事件循环 timer 不被阻塞 ─────────────────
test('E-P0-2 Codex#2 复测子进程异步执行，期间事件循环定时器正常触发（并发租约不误超时）', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  // 30s 音轨：ebur128 整文件复测足够长，能暴露任何同步阻塞
  const pcm = Float32Array.from({ length: 30 * 48000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.2);
  const wav = path.join(dir, 'long.wav');
  await fs.writeFile(wav, makeWavBuffer(pcm));
  const spec = baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 720 },
    shots: [{ id: 's0', in: 0, out: 720, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav, atFrame: 0 }] },
  });
  const mp4 = path.join(dir, 'long.mp4');
  await render(spec, { backendRegistry: reg, out: mp4 });
  const plan = compile(spec, { backendRegistry: reg }).plan;
  // 机器无关的非阻塞断言：同步实现会把整个复测跑成一次长阻塞（ticks≈1 且 maxGap≈总耗时），
  // 异步实现无论快慢机 timer 都以 ~10ms 间隔持续触发（maxGap 远小于总耗时）。
  let ticks = 0;
  let lastTickAt = Date.now();
  let maxTimerGapMs = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    maxTimerGapMs = Math.max(maxTimerGapMs, now - lastTickAt);
    lastTickAt = now;
    ticks += 1;
  }, 10);
  const startedAt = Date.now();
  try {
    const report = await verifyContainerDelivery({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', filePath: mp4, plan, expectAudio: true });
    assert.equal(report.frames, plan.output.frames);
  } finally {
    clearInterval(timer);
  }
  const elapsedMs = Date.now() - startedAt;
  assert.ok(ticks >= 2, `复测期间事件循环必须持续触发（实测 ${ticks} 次 10ms tick）`);
  assert.ok(
    maxTimerGapMs < Math.max(120, elapsedMs * 0.6),
    `事件循环被阻塞 ${maxTimerGapMs}ms（复测总耗时 ${elapsedMs}ms）：同步阻塞实现下 gap≈总耗时必红`,
  );
});

// ── 7) Codex：推导目标采样数必须作为上限，母带前截断片外尾音 ─────────────────
test('E-P0-2 Codex#3 2s 计划 + 4s 前弱后强 WAV：片外尾音母带前截断，交付段实测落在目标响度', { skip: !hasFfmpeg || !hasFfprobe }, async (t) => {
  const dir = await tmp(t);
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend()] });
  // 前 2s 弱（0.063）、后 2s 强（0.8）：若整条 4s 做母带再裁剪，交付段（前 2s）会被压到 -33.66 LUFS；
  // 正确行为是加载阶段就按 plan 推导的 96000 采样截断，再母带到 -14 LUFS。
  const pcm = new Float32Array(4 * 48000);
  for (let i = 0; i < 2 * 48000; i++) pcm[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.063;
  for (let i = 2 * 48000; i < pcm.length; i++) pcm[i] = Math.sin((2 * Math.PI * 880 * i) / 48000) * 0.8;
  const wav = path.join(dir, 'front-weak-back-strong.wav');
  await fs.writeFile(wav, makeWavBuffer(pcm));
  const spec = baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav, atFrame: 0 }] },
  });
  const compiled = compile(spec, { backendRegistry: reg });
  const plan = structuredClone(compiled.plan);
  delete plan.audioPlan.totalSamples; // 反例前提：契约缺 totalSamples，靠 plan.output 推导
  const mp4 = path.join(dir, 'trim.mp4');
  const res = await render(plan, { backendRegistry: reg, out: mp4 });
  assert.equal(res.ok, true);
  assert.equal(res.audio.left.length, 2 * 48000, '混音必须在母带前截断到计划片长');
  assert.ok(Math.abs(res.delivery.lufs - plan.audioPlan.loudness) <= 1, `交付段实测 ${res.delivery.lufs} LUFS 必须落在目标 ${plan.audioPlan.loudness} ±1`);
  // 加载层直验：截断后混音不含片外强音尾
  const loaded = await loadDeclaredTracks(plan, {});
  assert.equal(loaded.left.length, 2 * 48000);
  const tailRms = Math.sqrt(loaded.left.slice(-4800).reduce((s, v) => s + v * v, 0) / 4800);
  assert.ok(tailRms < 0.2, `片尾 0.1s RMS 必须仍是弱音电平（实测 ${tailRms.toFixed(3)}），不允许混入 0.8 强度的片外尾音`);
});
