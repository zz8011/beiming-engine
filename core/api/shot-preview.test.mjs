// core/api/shot-preview 的单测：2s 全轴先算后切带声预演、硬编失败 Fail-Closed 降级软编、
// 320x180 灰屏单轨盲听封装、立体声 WAV 保真、单流时长门禁、强挂接 sfx-provenance-gate 与 7 类负样本覆盖。
// 本机/render 分片装有 ffmpeg+ffprobe 时跑真实子进程；无 ffmpeg 的纯 Node 分片（unit-shard/windows-paths）走确定性纯 JS MP4/ffprobe 桩（0 skip）。
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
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
import { wavInfo } from './media-inspect.mjs';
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

const hasRealFfmpeg = (() => {
  const f1 = spawnSync(ffmpegPath, ['-version'], { windowsHide: true, timeout: 5000 });
  const f2 = spawnSync(ffmpegBins().ffprobe, ['-version'], { windowsHide: true, timeout: 5000 });
  return !f1.error && f1.status === 0 && !f2.error && f2.status === 0;
})();

// 构造合法最小 faststart MP4 字节（ftyp -> moov -> mdat，>= 1024 字节），用于无 ffmpeg 纯 Node CI 分片。
function buildSyntheticFaststartMp4() {
  const box = (type, payload) => {
    const buf = Buffer.alloc(8 + payload.length);
    buf.writeUInt32BE(buf.length, 0);
    buf.write(type, 4, 4, 'ascii');
    payload.copy(buf, 8);
    return buf;
  };
  const ftyp = box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2avc1mp41', 'binary'));
  const moov = box('moov', Buffer.alloc(32, 0x01));
  const mdat = box('mdat', Buffer.alloc(1024, 0x2a));
  return Buffer.concat([ftyp, moov, mdat]);
}

// 统一执行器：有真实 ffmpeg+ffprobe 时直跑真实子进程；无 ffmpeg 分片用确定性纯 JS 桩严格校验参数并产出合法 MP4/ffprobe JSON。
function createMediaExec({ onFfmpeg, onFfprobe } = {}) {
  const metaByFile = new Map();
  return async (cmd, args, opts) => {
    const isProbe = args.includes('json') && args.includes('-show_entries');
    if (isProbe && onFfprobe) return onFfprobe(cmd, args, opts);
    if (!isProbe && onFfmpeg) {
      const intercepted = await onFfmpeg(cmd, args, opts);
      if (intercepted !== undefined) return intercepted;
    }
    if (hasRealFfmpeg) {
      return execFileAsync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: opts?.timeout ?? 30000 });
    }
    if (isProbe) {
      const target = args.at(-1);
      const info = metaByFile.get(target) ?? { width: 160, height: 90, duration: 2 };
      return {
        stdout: JSON.stringify({
          format: { duration: String(info.duration) },
          streams: [
            { codec_type: 'video', width: info.width, height: info.height, duration: String(info.duration) },
            { codec_type: 'audio', duration: String(info.duration) },
          ],
        }),
        stderr: '',
      };
    }
    const outFile = args.at(-1);
    const tIdx = args.indexOf('-t');
    const duration = tIdx >= 0 ? Number(args[tIdx + 1]) : 2;
    let width = 160, height = 90;
    const sIdx = args.indexOf('-s');
    if (sIdx >= 0 && /^\d+x\d+$/.test(args[sIdx + 1])) [width, height] = args[sIdx + 1].split('x').map(Number);
    const lavfiArg = args.find((a) => typeof a === 'string' && a.startsWith('color='));
    const mSize = lavfiArg && /:s=(\d+)x(\d+)/.exec(lavfiArg);
    if (mSize) { width = Number(mSize[1]); height = Number(mSize[2]); }
    await fs.writeFile(outFile, buildSyntheticFaststartMp4());
    metaByFile.set(outFile, { width, height, duration });
    return { stdout: '', stderr: '' };
  };
}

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

const realpathNativeSync = realpathSync.native ?? realpathSync;

async function withTempDir(fn) {
  const dir = realpathNativeSync(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-shot-preview-')));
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
  const plan = makePlan(96, '24/1');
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
  assert.equal(resolvePreviewWindow(makePlan(24, '24/1')).durationSec, 1);
});

add('pos', '2s 带声预演（实时渲染帧 + sfx-provenance-gate）产出可播 MP4 与完整 proof', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const plan = makePlan(96, '24/1', reg);
  const out = path.join(dir, 'clip_2s.mp4');
  const res = await renderShotPreview(plan, {
    out,
    backendRegistry: reg,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec: createMediaExec(),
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
  assert.deepEqual(await fs.readdir(dir), ['clip_2s.mp4'], '不得残留临时文件');
}));

add('pos', 'sourceVideoPath 全轴先算后切：从 4s 源片切出 [1s, 3s] 的 2s 带声预演', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const srcMp4 = path.join(dir, 'full_4s.mp4');
  if (hasRealFfmpeg) {
    await execFileAsync(ffmpegPath, [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=4',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      srcMp4,
    ], { windowsHide: true, timeout: 30000 });
  } else {
    await fs.writeFile(srcMp4, buildSyntheticFaststartMp4());
  }
  const seenFilters = [];
  const out = path.join(dir, 'trimmed_2s.mp4');
  const res = await renderShotPreview(plan, {
    out,
    sourceVideoPath: srcMp4,
    startSec: 1,
    durationSec: 2,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec: createMediaExec({
      onFfmpeg: (_cmd, args) => {
        const vfIdx = args.indexOf('-vf');
        if (vfIdx >= 0) seenFilters.push(args[vfIdx + 1]);
      },
    }),
    runId: 'run_trim_pos',
  });
  assert.equal(res.ok, true);
  assert.equal(res.window.startSec, 1);
  assert.equal(res.window.endSec, 3);
  assert.ok(seenFilters.some((f) => f.includes('trim=start=1:duration=2')));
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
    exec: createMediaExec({
      onFfmpeg: (_cmd, args) => {
        const idx = args.indexOf('-c:v');
        if (idx >= 0) attemptedCodecs.push(args[idx + 1]);
        if (idx >= 0 && args[idx + 1] === 'h264_nvenc') {
          const err = new Error('No NVENC capable devices found');
          err.code = 'EHWFAIL';
          throw err;
        }
      },
    }),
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
  const baseExec = createMediaExec();
  const res = await renderBlindAudioSlate(plan, {
    out,
    audio: makeRealisticFoleyAudio(4),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing('h264_videotoolbox'),
    exec: (cmd, args, opts) => {
      const mapped = hasRealFfmpeg
        ? args.map((a) => (a === 'h264_videotoolbox' ? 'libx264' : a === '-q:v' ? '-crf' : a === '65' ? '28' : a))
        : args;
      return baseExec(cmd, mapped, opts);
    },
    runId: 'run_hw_ok',
  });
  assert.equal(res.codec.encoder, 'h264_videotoolbox');
  assert.equal(res.codec.isHardware, true);
  assert.equal(res.codec.fallbackReason, null);
}));

add('pos', '320x180 中性灰屏单轨盲听封装：输出分辨率 320x180、带音频、时长对齐 2s', () => withTempDir(async (dir) => {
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
    exec: createMediaExec(),
    runId: 'run_blind_320x180',
  });
  assert.equal(res.mode, 'blind-audio');
  assert.deepEqual([res.slate.width, res.slate.height], [...BLIND_SLATE_SIZE]);
  assert.equal(res.slate.color, '#808080');
  assert.equal(res.slate.stemName, 'foley');
  assert.equal(res.sfxGate.status, 'PASS');
  assert.equal(res.proof.width, 320);
  assert.equal(res.proof.height, 180);
  if (hasRealFfmpeg) {
    const probe = await execFileAsync(ffmpegBins().ffprobe, [
      '-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'json', out,
    ], { encoding: 'utf8', windowsHide: true });
    const streams = JSON.parse(probe.stdout).streams;
    const v = streams.find((s) => s.codec_type === 'video');
    const a = streams.find((s) => s.codec_type === 'audio');
    assert.equal(v.width, 320);
    assert.equal(v.height, 180);
    assert.ok(a, '盲听 MP4 必须含音频流');
  }
}));

add('pos', '[Codex P2-1] audioPath 加载立体声 WAV 保留独立左右声道声像（不塌缩为单声道）', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const base = makeRealisticFoleyAudio(4);
  // 左声道保持原信号，右声道衰减反相，确保左右声道差异显著且单声道和仍非静音
  const stereoIn = {
    left: base.left,
    right: Float32Array.from(base.left, (v) => v * 0.2),
    sampleRate: base.sampleRate,
    channels: 2,
  };
  const wavPath = path.join(dir, 'stereo_pan.wav');
  await fs.writeFile(wavPath, encodeStereoFloatWav(stereoIn));
  const out = path.join(dir, 'stereo_blind.mp4');
  let capturedStereo = null;
  await renderBlindAudioSlate(plan, {
    out,
    audioPath: wavPath,
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec: createMediaExec({
      onFfmpeg: async (_cmd, args) => {
        const wavArg = args.find((a) => typeof a === 'string' && a.endsWith('.wav'));
        if (wavArg) capturedStereo = wavInfo(await fs.readFile(wavArg));
      },
    }),
    runId: 'run_stereo_preserve',
  });
  assert.ok(capturedStereo, '应捕获送入 ffmpeg 的临时立体声 WAV');
  let maxChannelDiff = 0;
  for (let i = 0; i < Math.min(4096, capturedStereo.left.length); i++) {
    maxChannelDiff = Math.max(maxChannelDiff, Math.abs(capturedStereo.left[i] - capturedStereo.right[i]));
  }
  assert.ok(maxChannelDiff > 0.15, `立体声左右声道必须独立保留，实际最大差值=${maxChannelDiff}`);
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
    exec: createMediaExec(),
    runId: 'run_sandbox_ok',
  });
  assert.equal(res.ok, true);
  assert.equal(res.out, out);
}));

add('pos', '非规范别名路径（Windows 8.3 短路径 / POSIX 父目录别名）沙箱内外均统一返回 canonical realpath', (t) => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  const realRoot = path.join(dir, 'real_root');
  await fs.mkdir(realRoot, { recursive: true });
  const wavPath = path.join(realRoot, 'in.wav');
  await fs.writeFile(wavPath, encodeStereoFloatWav(makeRealisticFoleyAudio(4)));
  const aliasRoot = path.join(dir, 'alias_root');
  try {
    await fs.symlink(realRoot, aliasRoot);
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.diagnostic('Windows 无 symlink 权限，验证常规规范化路径等价');
      const res = await renderBlindAudioSlate(plan, {
        out: path.join(realRoot, 'sub', '..', 'sub', 'safe.mp4'),
        audioPath: wavPath,
        sandboxRoot: realRoot,
        sfxProvenance: REAL_PROVENANCE,
        probeExec: okProbeListing(),
        exec: createMediaExec(),
        runId: 'run_canon_win',
      });
      assert.equal(res.out, path.join(realRoot, 'sub', 'safe.mp4'));
      return;
    }
    throw err;
  }
  const exec = createMediaExec();
  const r1 = await renderBlindAudioSlate(plan, {
    out: path.join(aliasRoot, 'sub', 'a.mp4'),
    audioPath: path.join(aliasRoot, 'in.wav'),
    sandboxRoot: aliasRoot,
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec,
    runId: 'run_canon_1',
  });
  assert.equal(r1.out, path.join(realRoot, 'sub', 'a.mp4'));
  const r2 = await renderBlindAudioSlate(plan, {
    out: path.join(aliasRoot, 'sub', 'b.mp4'),
    audioPath: path.join(aliasRoot, 'in.wav'),
    sandboxRoot: realRoot,
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec,
    runId: 'run_canon_2',
  });
  assert.equal(r2.out, path.join(realRoot, 'sub', 'b.mp4'));
  const r3 = await renderBlindAudioSlate(plan, {
    out: path.join(aliasRoot, 'sub', 'c.mp4'),
    audioPath: path.join(aliasRoot, 'in.wav'),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec,
    runId: 'run_canon_3',
  });
  assert.equal(r3.out, path.join(realRoot, 'sub', 'c.mp4'));
}));

add('pos', '[Codex #5077190306] linear-rec709 + colorRef:display 浮点帧(0.25)经 sRGB OETF 编码为 RGB 137，scene 仍走 AgX 编码为 RGB 129', () => withTempDir(async (dir) => {
  const captureFirstRgb = async (colorRef, runId) => {
    const reg = createRenderBackendRegistry();
    reg.register({
      id: 'float_color_be',
      deviceClass: 'cpu',
      async open(shot) {
        const [w, h] = shot.output.size;
        const count = w * h;
        return {
          async renderFrame(frame) {
            const pixels = new Float32Array(count * 3);
            pixels.fill(0.25);
            return { frame, width: w, height: h, colorSpace: 'linear-rec709', colorRef, format: 'gbrpf32le', pixels };
          },
          async close() {},
        };
      },
    });
    const plan = compileFilmIR({
      irVersion: '1.0',
      id: `color_ref_${colorRef}`,
      seed: 1,
      output: { size: [16, 16], fps: '24/1', frames: 24, colorSpace: 'bt709' },
      shots: [{ id: 's1', in: 0, out: 24, backend: 'float_color_be', module: 'shots/s1.js', colorRef: 'linear' }],
    }, { backends: reg });
    let capturedRgb = null;
    await renderShotPreview(plan, {
      out: path.join(dir, `${colorRef}.mp4`),
      durationSec: 1,
      scale: 1,
      backendRegistry: reg,
      audio: makeRealisticFoleyAudio(1),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: createMediaExec({
        onFfmpeg: async (_cmd, args) => {
          const iIdx = args.indexOf('-i');
          const rawPath = iIdx >= 0 ? args[iIdx + 1] : null;
          if (rawPath && rawPath.endsWith('.rgba')) {
            const buf = await fs.readFile(rawPath);
            capturedRgb = [buf[0], buf[1], buf[2]];
          }
        },
      }),
      runId,
    });
    return capturedRgb;
  };
  assert.deepEqual(await captureFirstRgb('display', 'run_color_display'), [137, 137, 137]);
  assert.deepEqual(await captureFirstRgb('scene', 'run_color_scene'), [129, 129, 129]);
}));

add('pos', '[Codex #5077190292] 多帧连续实时预览按连续 shot 仅开启 1 次后端会话并精准切片预览窗口', () => withTempDir(async (dir) => {
  let openCalls = 0;
  let closeCalls = 0;
  const renderedFrames = [];
  const reg = createRenderBackendRegistry();
  reg.register({
    id: 'batch_session_be',
    deviceClass: 'cpu',
    async open(shot) {
      openCalls += 1;
      const [w, h] = shot.output.size;
      return {
        async renderFrame(frame) {
          renderedFrames.push(frame);
          const pixels = new Uint8Array(w * h * 4);
          const tag = (frame * 3) & 0xff;
          for (let i = 0; i < pixels.length; i += 4) {
            pixels[i] = tag;
            pixels[i + 1] = 110;
            pixels[i + 2] = 180;
            pixels[i + 3] = 255;
          }
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() { closeCalls += 1; },
      };
    },
  });
  const plan = compileFilmIR({
    irVersion: '1.0',
    id: 'batch_session_test',
    seed: 5,
    output: { size: [16, 16], fps: '24/1', frames: 72, colorSpace: 'bt709' },
    shots: [{ id: 's1', in: 0, out: 72, backend: 'batch_session_be', module: 'shots/s1.js', colorRef: 'srgb' }],
  }, { backends: reg });
  let rawBuf = null;
  const res = await renderShotPreview(plan, {
    out: path.join(dir, 'batch_2s.mp4'),
    startSec: 0.5,
    durationSec: 2,
    scale: 1,
    backendRegistry: reg,
    audio: makeRealisticFoleyAudio(3),
    sfxProvenance: REAL_PROVENANCE,
    probeExec: okProbeListing(),
    exec: createMediaExec({
      onFfmpeg: async (_cmd, args) => {
        const iIdx = args.indexOf('-i');
        const rawPath = iIdx >= 0 ? args[iIdx + 1] : null;
        if (rawPath && rawPath.endsWith('.rgba')) rawBuf = await fs.readFile(rawPath);
      },
    }),
    runId: 'run_batch_session',
  });
  assert.equal(res.ok, true);
  assert.equal(openCalls, 1, '连续 72 帧单镜头只应开启 1 次后端会话');
  assert.equal(closeCalls, 1, '连续 72 帧单镜头只应关闭 1 次后端会话');
  assert.equal(renderedFrames.length, 72);
  const frameBytes = 16 * 16 * 4;
  assert.equal(rawBuf.length, 48 * frameBytes, '预览 rawvideo 必须精确切片为 [12, 60) 共 48 帧');
  for (let i = 0; i < 48; i++) {
    assert.equal(rawBuf[i * frameBytes], ((12 + i) * 3) & 0xff);
  }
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
    exec: createMediaExec(),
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
  const plan = makePlan(96, '24/1');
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
      exec: createMediaExec({
        onFfprobe: async () => ({
          stdout: JSON.stringify({
            format: { duration: '4.50' },
            streams: [
              { codec_type: 'video', width: 320, height: 180, duration: '4.50' },
              { codec_type: 'audio', duration: '4.50' },
            ],
          }),
          stderr: '',
        }),
      }),
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_PREVIEW_TRIM',
  );
  assert.deepEqual(await fs.readdir(dir), [], '时长错切失败后不得残留任何输出或临时文件');
}));

add('neg', '[Codex P2-3 单流时长] 容器 2s 但视频流仅 0.25s（或音频流仅 0.5s）均 Fail-Closed 必红', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  for (const [label, vDur, aDur] of [['video', '0.25', '2.00'], ['audio', '2.00', '0.50']]) {
    const out = path.join(dir, `short_${label}.mp4`);
    await assert.rejects(
      renderBlindAudioSlate(plan, {
        out,
        durationSec: 2,
        audio: makeRealisticFoleyAudio(4),
        sfxProvenance: REAL_PROVENANCE,
        probeExec: okProbeListing(),
        exec: createMediaExec({
          onFfprobe: async () => ({
            stdout: JSON.stringify({
              format: { duration: '2.00' },
              streams: [
                { codec_type: 'video', width: 320, height: 180, duration: vDur },
                { codec_type: 'audio', duration: aDur },
              ],
            }),
            stderr: '',
          }),
        }),
      }),
      (err) => err instanceof CoreError && err.code === 'VERIFY_PREVIEW_TRIM' && err.received?.stream === label,
    );
  }
  assert.deepEqual(await fs.readdir(dir), [], '单流时长失败后不得残留临时文件');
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

add('neg', '[Codex #5077190299] sfxAssets 数组中任一 asset 含过期 reportRunId（含自填 expectedRunId 绕过企图）必抛 VERIFY_SFX_STALE_REPORT', () => withTempDir(async (dir) => {
  const plan = makePlan(96, '24/1');
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'stale_asset_single.mp4'),
      audio: makeRealisticFoleyAudio(4),
      runId: 'run_current',
      sfxAssets: [{ provenance: REAL_PROVENANCE, reportRunId: 'run_old' }],
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_STALE_REPORT' && err.path === '/sfxAssets/0',
  );
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'stale_asset_second.mp4'),
      audio: makeRealisticFoleyAudio(4),
      runId: 'run_current',
      sfxAssets: [
        { provenance: REAL_PROVENANCE, reportRunId: 'run_current' },
        { provenance: REAL_PROVENANCE, reportRunId: 'run_old' },
      ],
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_STALE_REPORT' && err.path === '/sfxAssets/1',
  );
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(dir, 'stale_asset_spoof.mp4'),
      audio: makeRealisticFoleyAudio(4),
      runId: 'run_current',
      sfxAssets: [{ provenance: REAL_PROVENANCE, reportRunId: 'run_old', expectedRunId: 'run_old' }],
    }),
    (err) => err instanceof CoreError && err.code === 'VERIFY_SFX_STALE_REPORT' && err.path === '/sfxAssets/0',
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
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: linkPath,
      sandboxRoot: sub,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
    }),
    (err) => err instanceof CoreError && err.code === 'PERMISSION_DENIED',
  );
  const outsideDir = path.join(dir, 'outside_dir');
  await fs.mkdir(outsideDir);
  const linkDir = path.join(sub, 'link_dir');
  await fs.symlink(outsideDir, linkDir);
  await assert.rejects(
    renderBlindAudioSlate(plan, {
      out: path.join(linkDir, 'escaped.mp4'),
      sandboxRoot: sub,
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

add('neg', '[类8-streaming 直写隔离] streaming:true + 预演编码失败不覆写既有 out（16B 哨兵原样保留且 muxFn 零调用）', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const plan = makePlan(96, '24/1', reg);
  const out = path.join(dir, 'sentinel.mp4');
  const sentinel = Buffer.from('E4SENTINEL16B!!!');
  assert.equal(sentinel.length, 16);
  await fs.writeFile(out, sentinel);
  let muxCalls = 0;
  await assert.rejects(
    renderShotPreview(plan, {
      out,
      streaming: true,
      muxFn: () => { muxCalls += 1; return Buffer.from([1, 2, 3, 4]); },
      backendRegistry: reg,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: async () => { throw new Error('encode-boom'); },
      scale: 1,
      runId: 'run_streaming_sentinel',
    }),
    (err) => err instanceof CoreError,
  );
  const after = await fs.readFile(out);
  assert.equal(muxCalls, 0, `预演帧捕获阶段禁止流式 muxFn 直写（负样本统计 muxFn 实际调用 ${muxCalls} 次，期望 0）`);
  assert.deepEqual(after, sentinel, `编码失败后既有 out 必须 100% 原样保留（实际 ${after.length}B，期望哨兵 ${sentinel.length}B）`);
  assert.deepEqual(await fs.readdir(dir), ['sentinel.mp4'], '失败后不得残留任何临时文件');
}));

add('neg', '[类8-streaming 直写隔离] streaming:true + 相对路径 out 不得逃逸 sandboxRoot 写入 CWD', () => withTempDir(async (dir) => {
  const reg = makeRegistry();
  const plan = makePlan(96, '24/1', reg);
  const sandbox = path.join(dir, 'sandbox');
  await fs.mkdir(sandbox);
  const relOut = 'bm_e4_rel_escape_probe.mp4';
  const cwdProbe = path.resolve(relOut);
  await fsRetryRm(cwdProbe, { force: true });
  try {
    const res = await renderShotPreview(plan, {
      out: relOut,
      sandboxRoot: sandbox,
      streaming: true,
      muxFn: () => Buffer.from([1, 2, 3, 4]),
      backendRegistry: reg,
      audio: makeRealisticFoleyAudio(4),
      sfxProvenance: REAL_PROVENANCE,
      probeExec: okProbeListing(),
      exec: createMediaExec(),
      scale: 1,
      runId: 'run_streaming_rel_escape',
    });
    assert.equal(res.ok, true);
    const expectedInSandbox = path.join(sandbox, relOut);
    assert.equal(res.out, expectedInSandbox, `相对 out 必须落在 sandboxRoot 内（实际 ${res.out}）`);
    await fs.access(expectedInSandbox);
    const escaped = await fs.access(cwdProbe).then(() => true, () => false);
    assert.equal(escaped, false, `streaming:true 绝不允许经 path.resolve 逃逸写 CWD（负样本统计：发现逃逸文件 ${cwdProbe}）`);
  } finally {
    await fsRetryRm(cwdProbe, { force: true });
    await fsRetryRm(`${cwdProbe}.part.${process.pid}.`, { force: true });
  }
}));

for (const kind of ['pos', 'neg']) {
  for (const { name, fn } of CASES[kind]) test(`[${kind}] ${name}`, () => { tally[kind] += 1; return fn(); });
}

test('[类2-0样本防护] 样本分母：正负样本够数且每条都实际执行（pos >= 12，neg >= 18；0 样本判 FAIL）', (t) => {
  const line = `PR-E4 shot-preview 样本分母 pos=${tally.pos}/${CASES.pos.length} neg=${tally.neg}/${CASES.neg.length} realFfmpeg=${hasRealFfmpeg}`;
  t.diagnostic(line);
  assert.deepEqual(tally, { pos: CASES.pos.length, neg: CASES.neg.length }, line);
  assert.ok(CASES.pos.length >= 12, `pos 不足 12：${line}`);
  assert.ok(CASES.neg.length >= 18, `neg 不足 18：${line}`);
});
