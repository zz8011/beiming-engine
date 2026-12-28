// core/api/shot-preview 的单测：2s 全轴先算后切带声预演、硬编失败 Fail-Closed 降级软编、
// 320x180 灰屏单轨盲听封装、强挂接 sfx-provenance-gate 与 7 类负样本覆盖。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { CoreError } from '../kernel/errors.mjs';
import { compileFilmIR } from '../kernel/film-ir.mjs';
import { createRenderBackendRegistry } from '../kernel/spi.mjs';
import { fsRetryRm } from '../foundation/atomic-fs.mjs';
import { ffmpegBins, ffmpegPath } from '../foundation/config.mjs';
import { encodeStereoFloatWav } from './mux-codec.mjs';
import {
  BLIND_SLATE_SIZE,
  DEFAULT_PREVIEW_DURATION_SEC,
  SOFTWARE_PREVIEW_ENCODER,
  renderBlindAudioSlate,
  renderShotPreview,
  resolvePreviewWindow,
} from './shot-preview.mjs';

const execFileAsync = promisify(execFile);
const VALID_SHA256 = 'a'.repeat(64);
const REAL_PROVENANCE = Object.freeze({
  sourceKind: 'library_foley',
  assetId: 'foley_cloth_rustle_01',
  uri: 'sfx://library/foley/cloth_rustle_01.wav',
  sha256: VALID_SHA256,
});

// 生成通过声学物理检测的真实感调制多谐波冲击包络样本（非静音、非单频正弦、非平坦白噪）。
function makeRealisticFoleyAudio(durationSec = 4, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let rng = 0x12345678;
  const nextRand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return (rng / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    // 周期性击打瞬态 + 指数衰减 + 多谐波 + 调制纹理，包络调制 CV > 0.35
    const hitPhase = t % 0.5;
    const env = Math.exp(-hitPhase * 12) * (0.25 + 0.75 * Math.sin(Math.PI * Math.min(1, hitPhase / 0.015)));
    const tone = 0.45 * Math.sin(2 * Math.PI * 190 * t)
      + 0.3 * Math.sin(2 * Math.PI * 417 * t)
      + 0.2 * Math.sin(2 * Math.PI * 863 * t)
      + 0.25 * nextRand();
    const s = Math.max(-0.9, Math.min(0.9, env * tone * 0.7));
    left[i] = s;
    right[i] = s * 0.92;
  }
  return { left, right, sampleRate, channels: 2 };
}

function makePureSineAudio(durationSec = 4, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    left[i] = v;
    right[i] = v;
  }
  return { left, right, sampleRate, channels: 2 };
}

function makeSilenceAudio(durationSec = 4, sampleRate = 48000) {
  const n = Math.round(durationSec * sampleRate);
  return { left: new Float32Array(n), right: new Float32Array(n), sampleRate, channels: 2 };
}

function makeRegistry() {
  const reg = createRenderBackendRegistry();
  reg.register({
    id: 'mock_preview',
    deviceClass: 'cpu',
    async open(shot) {
      const [w, h] = shot.output.size;
      return {
        async renderFrame(frame) {
          const pixels = new Uint8Array(w * h * 4);
          for (let i = 0; i < pixels.length; i += 4) {
            pixels[i] = (frame * 17) & 0xff;
            pixels[i + 1] = 110;
            pixels[i + 2] = 180;
            pixels[i + 3] = 255;
          }
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  });
  return reg;
}

function makePlan(frames = 96, fps = '24/1', reg = makeRegistry()) {
  return compileFilmIR({
    irVersion: '1.0',
    id: 'shot_preview_test',
    seed: 7,
    output: { size: [160, 90], fps, frames, colorSpace: 'bt709' },
    shots: [
      { id: 's1', in: 0, out: Math.floor(frames / 2), backend: 'mock_preview', module: 'shots/s1.js', colorRef: 'srgb' },
      { id: 's2', in: Math.floor(frames / 2), out: frames, backend: 'mock_preview', module: 'shots/s2.js', colorRef: 'srgb' },
    ],
  }, { backends: reg });
}

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-shot-preview-'));
  try { return await fn(dir); } finally {
    await fsRetryRm(dir, { recursive: true, force: true });
  }
}

const okProbeListing = (...encoders) => () => ({
  status: 0,
  signal: null,
  stdout: `Encoders:\n V..... = Video\n ------\n V....D libx264 soft\n${encoders.map((e) => ` V....D ${e} hw`).join('\n')}\n`,
});

const tally = { pos: 0, neg: 0 };
const CASES = { pos: [], neg: [] };
const add = (kind, name, fn) => CASES[kind].push({ name, fn });

// ── 正样本 ──
add('pos', 'resolvePreviewWindow 默认 2s 全轴先算后切窗口与 shotId/显式区间', () => {
  const plan = makePlan(96, '24/1'); // 4s
  const wDefault = resolvePreviewWindow(plan);
  assert.equal(wDefault.strategy, 'full-axis-render-then-trim');
  assert.equal(wDefault.startSec, 0);
  assert.equal(wDefault.durationSec, DEFAULT_PREVIEW_DURATION_SEC);
  assert.equal(wDefault.endSec, 2);
  assert.equal(wDefault.fullDurationSec, 4);
  const wShot = resolvePreviewWindow(plan, { shotId: 's2', durationSec: 1.5 });
  assert.equal(wShot.startSec, 2);
  assert.equal(wShot.endSec, 3.5);
  const wEnd = resolvePreviewWindow(plan, { startSec: 1, endSec: 2.5 });
  assert.equal(wEnd.durationSec, 1.5);
  const shortPlan = makePlan(24, '24/1'); // 1s < 2s
  assert.equal(resolvePreviewWindow(shortPlan).durationSec, 1);
});

add('pos', '2s 带声预演（实时渲染帧 + 真实 FFmpeg + sfx-provenance-gate）产出可播 MP4 与完整 proof', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const plan = makePlan(96, '24/1', reg);
  const out = path.join(dir, 'clip_2s.mp4');
  const res = await renderShotPreview(plan, {
    out,
    backendRegistry: reg,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(), // 强制无硬编走软编，跨机确定
    scale: 1,
    runId: 'run_clip_pos_1',
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'clip');
  assert.equal(res.out, out);
  assert.equal(res.window.strategy, 'full-axis-render-then-trim');
  assert.ok(Math.abs(res.window.actualDurationSec - 2) <= 0.08);
  assert.equal(res.codec.encoder, SOFTWARE_PREVIEW_ENCODER);
  assert.equal(res.codec.isHardware, false);
  assert.equal(res.codec.fallbackReason, 'no-hardware-encoder');
  assert.equal(res.sfxGate.status, 'PASS');
  assert.equal(res.proof.faststart, true);
  assert.ok(res.proof.fileBytes > 1000);
  const remaining = await fs.readdir(dir);
  assert.deepEqual(remaining, ['clip_2s.mp4'], '不得残留临时文件');
}));

add('pos', 'sourceVideoPath 全轴先算后切：从 4s 源片切出 [1s, 3s] 的 2s 带声预演', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const srcMp4 = path.join(dir, 'full_4s.mp4');
  await execFileAsync(ffmpegPath, [
    '-y', '-hide_banner', '-nostdin',
    '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    srcMp4,
  ], { windowsHide: true, timeout: 30000 });
  const out = path.join(dir, 'trimmed_2s.mp4');
  const res = await renderShotPreview(plan, {
    out,
    sourceVideoPath: srcMp4,
    startSec: 1,
    durationSec: 2,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    runId: 'run_trim_pos',
  });
  assert.equal(res.ok, true);
  assert.equal(res.window.startSec, 1);
  assert.equal(res.window.endSec, 3);
  assert.ok(Math.abs(res.window.actualDurationSec - 2) <= 0.08);
}));

add('pos', '硬编探测命中但运行期失败时 Fail-Closed 自动降级 libx264 并在 proof 如实记录 fallbackReason', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'fallback_slate.mp4');
  const attemptedCodecs = [];
  const res = await renderBlindAudioSlate(plan, {
    out,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing('h264_nvenc'),
    exec: async (cmd, args, opts) => {
      const idx = args.indexOf('-c:v');
      if (idx >= 0) attemptedCodecs.push(args[idx + 1]);
      if (idx >= 0 && args[idx + 1] === 'h264_nvenc') {
        const err = new Error('No NVENC capable devices found');
        err.code = 'EHWFAIL';
        throw err;
      }
      return execFileAsync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: opts?.timeout ?? 30000 });
    },
    runId: 'run_hw_fallback',
  });
  assert.deepEqual(attemptedCodecs, ['h264_nvenc', 'libx264']);
  assert.equal(res.codec.probedEncoder, 'h264_nvenc');
  assert.equal(res.codec.encoder, 'libx264');
  assert.equal(res.codec.isHardware, false);
  assert.match(res.codec.fallbackReason, /^hw-encode-failed:h264_nvenc:/);
  assert.equal(res.proof.codec.encoder, 'libx264');
  assert.equal(res.proof.codec.isHardware, false);
}));

add('pos', '硬编探测命中且运行期成功时如实回报硬件编码器（不误报软编）', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'hw_ok.mp4');
  const res = await renderBlindAudioSlate(plan, {
    out,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing('h264_videotoolbox'),
    exec: async (cmd, args, opts) => {
      // 仅替换编码器名以在无真卡环境验证硬编成功分支与 proof 字段
      const mapped = args.map((a) => (a === 'h264_videotoolbox' ? 'libx264' : a === '-q:v' ? '-crf' : a === '65' ? '28' : a));
      return execFileAsync(cmd, mapped, { encoding: 'utf8', windowsHide: true, timeout: opts?.timeout ?? 30000 });
    },
    runId: 'run_hw_ok',
  });
  assert.equal(res.codec.encoder, 'h264_videotoolbox');
  assert.equal(res.codec.isHardware, true);
  assert.equal(res.codec.fallbackReason, null);
}));

add('pos', '320x180 中性灰屏单轨盲听封装：实测输出分辨率 320x180、带音频、时长对齐 2s', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const wavPath = path.join(dir, 'foley_stem.wav');
  await fs.writeFile(wavPath, encodeStereoFloatWav(makeRealisticFoleyAudio(4)));
  const out = path.join(dir, 'blind_foley.mp4');
  const res = await renderBlindAudioSlate(plan, {
    out,
    audioPath: wavPath,
    stemName: 'foley',
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    runId: 'run_blind_320x180',
  });
  assert.equal(res.mode, 'blind-audio');
  assert.deepEqual([res.slate.width, res.slate.height], [...BLIND_SLATE_SIZE]);
  assert.equal(res.slate.color, '#808080');
  assert.equal(res.slate.stemName, 'foley');
  assert.equal(res.sfxGate.status, 'PASS');
  const probe = await execFileAsync(ffmpegBins().ffprobe, [
    '-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', out,
  ], { encoding: 'utf8', windowsHide: true });
  const streams = JSON.parse(probe.stdout).streams;
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  assert.equal(v.width, 320);
  assert.equal(v.height, 180);
  assert.ok(a, '盲听 MP4 必须含音频流');
}));

add('pos', 'sandboxRoot 内合法路径读写均放行', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const wavPath = path.join(dir, 'in.wav');
  await fs.writeFile(wavPath, encodeStereoFloatWav(makeRealisticFoleyAudio(4)));
  const out = path.join(dir, 'sub', 'safe_blind.mp4');
  const res = await renderBlindAudioSlate(plan, {
    out,
    audioPath: wavPath,
    sandboxRoot: dir,
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    runId: 'run_sandbox_ok',
  });
  assert.equal(res.ok, true);
  assert.equal(res.out, out);
}));

add('pos', 'renderShotPreview 传 blindAudio:true 自动路由到 320x180 灰屏盲听', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'routed_blind.mp4');
  const res = await renderShotPreview(plan, {
    out,
    blindAudio: true,
    stemName: 'ambience',
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    runId: 'run_route_blind',
  });
  assert.equal(res.mode, 'blind-audio');
  assert.equal(res.slate.stemName, 'ambience');
}));

// ── 负样本（覆盖 7 类负样本：缺产物/0样本/缺环境/旧残留/仅参考项/坏输入与逃逸/半途出错） ──
add('neg', '[类6-假音效] 塞入 numpy_noise 假音效溯源 Fail-Closed 必红拒产', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'reject_numpy.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: { ...REAL_PROVENANCE, sourceKind: 'numpy_noise' },
      probeExec: okProbeListing(),
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_SYNTHETIC_SOURCE_REJECTED',
  );
  assert.equal(await fs.stat(out).catch(() => null), null, '拒产后不得生成输出文件');
}));

add('neg', '[类6-假音效] 缺失 sfxProvenance 时 Fail-Closed 必红拒产', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'reject_missing_prov.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, { out, audio: makeRealisticFoleyAudio(4), probeExec: okProbeListing() }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_PROVENANCE_MISSING',
  );
  assert.equal(await fs.stat(out).catch(() => null), null);
}));

add('neg', '[类6-假音效] 正弦纯音（即使伪造合法溯源）被声学门禁拦截必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'reject_sine.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makePureSineAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_PURE_TONE_DETECTED',
  );
  assert.equal(await fs.stat(out).catch(() => null), null);
}));

add('neg', '[类6-假音效] 静音轨被声学门禁拦截必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'reject_silence.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makeSilenceAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_SILENCE_DETECTED',
  );
}));

add('neg', '[类6-时长错切参数] 越界、非正时长、负起点与起止冲突全部必红', () => {
  const plan = makePlan(96, '24/1'); // 4s
  const isInvalid = (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT';
  assert.throws(() => resolvePreviewWindow(plan, { startSec: -0.1 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { startSec: 4 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { durationSec: 0 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { durationSec: -2 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { startSec: 3, durationSec: 2 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { startSec: 1, durationSec: 1, endSec: 3 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { trimToleranceSec: 0 }), isInvalid);
  assert.throws(() => resolvePreviewWindow(plan, { shotId: 'nonexistent' }), isInvalid);
});

add('neg', '[类6-时长错切产物] ffprobe 实测时长偏离期望超过容差时 Fail-Closed 必红且清理临时产物', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'bad_trim.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      durationSec: 2,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: async (cmd, args, opts) => {
        if (String(cmd).includes('ffprobe') || args.includes('json')) {
          return {
            stdout: JSON.stringify({
              format: { duration: '4.50' },
              streams: [
                { codec_type: 'video', width: 320, height: 180, duration: '4.50' },
                { codec_type: 'audio', duration: '4.50' },
              ],
            }),
            stderr: '',
          };
        }
        return execFileAsync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: opts?.timeout ?? 30000 });
      },
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_PREVIEW_TRIM',
  );
  assert.deepEqual(await fs.readdir(dir), [], '时长错切失败后不得残留任何输出或临时文件');
}));

add('neg', '[类1-缺产物] 缺失音频源时 Fail-Closed 必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, { out: path.join(dir, 'no_audio.mp4'), sfxProvenance: REAL_PROVENANCE }),
    (err) => err instanceof CoreError && err.code === 'ENV_AUDIO_UNRENDERED',
  );
}));

add('neg', '[类1-缺产物] 编码器退出 0 但未产出文件时 Fail-Closed 必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'empty_out.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: async () => ({ stdout: '', stderr: '' }),
    }),
    (err) => err instanceof CoreError && err.code === 'ENV_ENCODE_FAILED',
  );
  assert.deepEqual(await fs.readdir(dir), []);
}));

add('neg', '[类3-缺环境] ffmpeg ENOENT 时 Fail-Closed 报 ENV_FFMPEG_MISSING', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'no_ffmpeg.mp4'),
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: () => ({ status: null, signal: null, stdout: '', error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }),
    }),
    (err) => err instanceof CoreError && err.code === 'ENV_FFMPEG_MISSING',
  );
}));

add('neg', '[类3-缺环境] envUnavailableReason 非空时 Fail-Closed 报 SFX_ENV_UNAVAILABLE', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'env_unavail.mp4'),
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      envUnavailableReason: 'audio-sandbox-offline',
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_ENV_UNAVAILABLE',
  );
}));

add('neg', '[类4-上次结果残留] reportRunId 与当前 runId 不一致时 Fail-Closed 报 SFX_STALE_REPORT', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'stale_report.mp4'),
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      runId: 'run_current',
      reportRunId: 'run_previous_stale',
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_STALE_REPORT',
  );
}));

add('neg', '[类4-上次结果残留] 目标路径已有旧文件且本次运行失败时不得覆盖旧文件也不得残留临时文件', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'existing.mp4');
  await fs.writeFile(out, 'STALE_PREVIOUS_BYTES');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: async () => { throw new Error('mid-flight-crash'); },
    }),
    (err) => err instanceof CoreError && err.code === 'ENV_ENCODE_FAILED',
  );
  assert.equal(await fs.readFile(out, 'utf8'), 'STALE_PREVIOUS_BYTES', '失败不得破坏原文件');
  assert.deepEqual(await fs.readdir(dir), ['existing.mp4'], '失败后不得残留临时文件');
}));

add('neg', '[类5-仅参考项可用] advisoryScore 试图覆盖硬闸时 Fail-Closed 报 SFX_ADVISORY_OVERRIDE_FORBIDDEN', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'advisory.mp4'),
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      advisoryScore: 0.99,
      overrideWithAdvisory: true,
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_ADVISORY_OVERRIDE_FORBIDDEN',
  );
}));

add('neg', '[类6-损坏输入] audioPath 指向损坏 WAV 时 Fail-Closed 必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const badWav = path.join(dir, 'corrupt.wav');
  await fs.writeFile(badWav, 'NOT_A_VALID_RIFF_WAVE_FILE_AT_ALL_000000000000');
  await assert.rejects(
    renderBlindAudioSlate(plan, { out: path.join(dir, 'bad_wav.mp4'), audioPath: badWav, sfxProvenance: REAL_PROVENANCE }),
    (err) => err instanceof CoreError && err.code === 'INVALID_ARGUMENT',
  );
}));

add('neg', '[类6-路径逃逸与符号链接] sandboxRoot 外路径与 symlink 读写均必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const sub = path.join(dir, 'sandbox');
  await fs.mkdir(sub);
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(sub, '..', 'escape.mp4'),
      sandboxRoot: sub,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
    }),
    (err) => err instanceof CoreError && err.code === 'PERMISSION_DENIED',
  );
  const realTarget = path.join(dir, 'outside.mp4');
  await fs.writeFile(realTarget, 'x');
  const linkPath = path.join(sub, 'link.mp4');
  await fs.symlink(realTarget, linkPath);
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: linkPath,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
    }),
    (err) => err instanceof CoreError && err.code === 'PERMISSION_DENIED',
  );
}));

add('neg', '[类7-半途出错] 硬编与软编均失败时 Fail-Closed 且零临时文件残留', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const out = path.join(dir, 'both_fail.mp4');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing('h264_nvenc'),
      exec: async () => { throw new Error('codec-boom'); },
    }),
    (err) => err instanceof CoreError && err.code === 'ENV_ENCODE_FAILED',
  );
  assert.deepEqual(await fs.readdir(dir), [], '半途出错后不得残留任何临时文件');
}));

for (const kind of ['pos', 'neg']) {
  for (const { name, fn } of CASES[kind]) test(`[${kind}] ${name}`, () => { tally[kind] += 1; return fn(); });
}

test('[类2-0样本防护] 样本分母：正负样本够数且每条都实际执行（pos >= 8，neg >= 16；0 样本判 FAIL）', (t) => {
  const line = `PR-E4 shot-preview 样本分母 pos=${tally.pos}/${CASES.pos.length} neg=${tally.neg}/${CASES.neg.length}`;
  t.diagnostic(line);
  assert.deepEqual(tally, { pos: CASES.pos.length, neg: CASES.neg.length }, line);
  assert.ok(CASES.pos.length >= 8, `pos 不足 8：${line}`);
  assert.ok(CASES.neg.length >= 16, `neg 不足 16：${line}`);
});
