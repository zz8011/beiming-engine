// AI 生成内容标识：无。
// core/api 5 动词的真实 SQLite + LocalExecutor 集成、安全红线与算法验收。
// SPDX-License-Identifier: MIT
export const BEIMING_TEST_SERIAL = '包含 preview 墙钟 SLO 上界，避免并发调度噪声';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  compile, preview, render, inspect, diff, applyJsonPatchFix, isPlan, exposure,
  mapCanonicalErrorCode, mapLegacyErrorCode,
} from './verbs.mjs';
import { writeFailureRepro } from './repro-helper.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../kernel/spi.mjs';
import { createSqliteJobStore } from '../jobs/index.mjs';
import { alphaOverToSrgb8 } from '../comp/alpha-over.mjs';
import { isFaststartFile, topLevelBoxesFile } from '../comp/faststart.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).error?.code !== 'ENOENT';

const spec = (extra = {}) => ({
  irVersion: '1.0', id: 'api-demo', seed: 7,
  output: { size: [32, 32], fps: '24/1', frames: 8 },
  shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'memory.mjs', colorRef: 'srgb', extensions: { 'test.suite': { passed: true } } }],
  events: [{ id: 'beat', at: 2, audio: { sfx: 'tick' }, data: { errorMs: 999 } }],
  ...extra,
});

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-api-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** 仅用于测试注入的确定性软渲夹具（绝不注册到默认后端表）。 */
function createTestSoftwareBackend(id = 'page', deviceClass = 'cpu', onFrame = () => {}) {
  const seen = { plans: [], frames: [] };
  const backend = validateRenderBackend({
    id, deviceClass, capabilities: { sceneQuery: ['bbox2d', 'textBoxes'] },
    async open(shot) {
      seen.plans.push(shot);
      return {
        async renderFrame(frame) {
          seen.frames.push(frame);
          await onFrame(frame);
          const width = shot.output.size[0], height = shot.output.size[1], count = width * height;
          const base = new Float32Array(count * 4), layer = new Float32Array(count * 4);
          for (let i = 0; i < count; i++) { base[i * 4 + 2] = 0.035; base[i * 4 + 3] = 1; }
          const w = Math.max(1, Math.floor(width / 3)), h = Math.max(1, Math.floor(height / 3));
          const x = (frame * 3 + (shot.seed ?? 0)) % Math.max(1, width - w), y = Math.floor((height - h) / 2);
          for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
            const idx = (row * width + col) * 4;
            layer[idx] = 0.75; layer[idx + 1] = 0.28 + (frame % 5) * 0.02; layer[idx + 2] = 0.08; layer[idx + 3] = 1;
          }
          const pixels = alphaOverToSrgb8(base, layer, new Uint8Array(count * 4), { simd: false });
          return {
            frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels,
            telemetry: {
              entities: [{ bbox2d: [x, y, x + w, y + h] }],
              texts: [{ text: 'Beiming', bbox2d: [1, 1, Math.min(width, 32), Math.min(height, 12)] }],
            },
          };
        },
        async close() {},
      };
    },
  });
  return { backend, seen };
}

function testRegistry(extraBackends = []) {
  const { backend } = createTestSoftwareBackend('page', 'cpu');
  return createRenderBackendRegistry({ backends: [backend, ...extraBackends] });
}

function makeWavBuffer(samples, { sampleRate = 48000, codec = 1, bits = 16, channels = 2 } = {}) {
  const bytesPerSample = bits / 8;
  const pcm = Buffer.alloc(samples.length * channels * bytesPerSample);
  for (let i = 0; i < samples.length; i++) {
    const val = samples[i];
    for (let c = 0; c < channels; c++) {
      const off = (i * channels + c) * bytesPerSample;
      if (bits === 16) pcm.writeInt16LE(Math.round(val * 32767), off);
      else if (codec === 3) pcm.writeFloatLE(val, off);
      else pcm.writeInt32LE(Math.round(val * 2147483647), off);
    }
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(codec, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  header.writeUInt16LE(channels * bytesPerSample, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

test('P1-8 compile 多轮输出确定性等价与合法计时，未知字段给出可机械应用补丁', (t) => {
  const runs = Array.from({ length: 5 }, () => compile(spec()));
  const times = runs.map((r) => r.compileMs).sort((a, b) => a - b);
  const medianMs = times[2];
  t.diagnostic(`compile(spec) 5-run median = ${medianMs.toFixed(3)} ms (all=${times.map((v) => v.toFixed(3)).join(',')})`);
  const [first] = runs;
  assert.match(first.lockHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(first.plan.events[0].sampleIndex, 4000n);
  for (const result of runs) {
    assert.equal(result.ok, true);
    assert.ok(typeof result.runId === 'string' && result.runId.length > 0);
    assert.ok(Number.isFinite(result.compileMs) && result.compileMs >= 0, `compileMs 应为非负有限数，实测 ${result.compileMs}`);
    assert.equal(result.lockHash, first.lockHash);
    assert.equal(result.plan.lockHash, result.lockHash);
    assert.deepEqual(result.plan, first.plan);
  }
  const bad = spec();
  bad.output.framerate = '24';
  Reflect.deleteProperty(bad.output, 'fps');
  assert.throws(() => compile(bad), (error) => {
    assert.equal(error.code, 'UNKNOWN_FIELD');
    assert.equal(typeof error.toEnvelope, 'function');
    const fixed = applyJsonPatchFix(bad, error.fix);
    assert.equal(compile(fixed).ok, true);
    return true;
  });
});

test('P1-2 默认后端注册表不含假 page 软渲桩，未注入后端时 preview/render 抛 ENV_BACKEND_MISSING', async () => {
  assert.equal(compile(spec()).ok, true);
  await assert.rejects(() => preview(spec()), (err) => {
    assert.equal(err.code, 'ENV_BACKEND_MISSING');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });
  await assert.rejects(() => render(spec()), (err) => {
    assert.equal(err.code, 'ENV_BACKEND_MISSING');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });
});

test('preview 的 at 点名取帧：去重并按帧号排序；越界、空数组、非整数拒绝', async () => {
  const compiled = compile(spec());
  const total = compiled.plan.output.frames;
  const result = await preview(compiled.plan, { at: [total - 1, 1, 1], scale: 0.5, backendRegistry: testRegistry() });
  assert.deepEqual(result.frames.map((f) => f.frame), [1, total - 1]);
  for (const at of [[], [total], [-1], [0.5], 3]) {
    await assert.rejects(() => preview(compiled.plan, { at, backendRegistry: testRegistry() }), { code: 'INVALID_ARGUMENT' }, JSON.stringify(at));
  }
});

test('preview 4 帧 <= 1s + P2-5 重算 previewLockHash / baseLockHash', async () => {
  const compiled = compile(spec());
  const result = await preview(compiled.plan, { frames: 4, scale: 0.5, backendRegistry: testRegistry() });
  assert.deepEqual(result.frames.map((f) => f.frame), [0, 2, 5, 7]);
  assert.equal(result.previewMs <= 1000, true, `previewMs=${result.previewMs}`);
  assert.equal(result.baseLockHash, compiled.lockHash);
  assert.match(result.previewLockHash, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(result.previewLockHash, result.baseLockHash);
  assert.equal(result.lockHash, result.previewLockHash);
  assert.equal(result.plan.lockHash, result.previewLockHash);
  for (const frame of result.frames) {
    assert.equal(frame.width, 16); assert.equal(frame.height, 16); assert.equal(frame.format, 'rgba8');
    assert.equal(frame.pixels.length, 1024); assert.match(frame.sha256, /^[0-9a-f]{64}$/);
    assert.equal(frame.meta.bbox2d.length, 4); assert.equal(frame.meta.textBoxes.length, 1);
    assert.equal(frame.meta.exposure.isBlack, false); assert.ok(frame.meta.exposure.meanLuma > 0);
  }
});

test('P1-3 流式乱序重排（cpu->gpu->cpu）+ muxFn 复用 scratch buffer 零覆写 + 默认不驻留全量像素', async (t) => {
  const dir = await tmp(t);
  const { backend: cpuBe, seen: cpuSeen } = createTestSoftwareBackend('cpu_be', 'cpu');
  const { backend: gpuBe, seen: gpuSeen } = createTestSoftwareBackend('gpu_be', 'gpu');
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [cpuBe, gpuBe] });
  const multiShot = spec({
    output: { size: [16, 16], fps: '24/1', frames: 6 },
    shots: [
      { id: 's0', in: 0, out: 2, backend: 'cpu_be', module: 'm0.mjs', colorRef: 'srgb' },
      { id: 's1', in: 2, out: 4, backend: 'gpu_be', module: 'm1.mjs', colorRef: 'srgb' },
      { id: 's2', in: 4, out: 6, backend: 'cpu_be', module: 'm2.mjs', colorRef: 'srgb' },
    ],
  });
  const muxOrder = [];
  const packetOrder = [];
  const scratch = new Uint8Array(1);
  const outPath = path.join(dir, 'reordered.bin');
  const result = await render(multiShot, {
    backendRegistry,
    out: outPath,
    muxFn: (packet) => {
      muxOrder.push(packet.frame);
      scratch[0] = packet.frame;
      return scratch;
    },
    onPacket: (packet) => { packetOrder.push(packet.frame); },
  });
  // LocalExecutor 先跑完 cpu 分片（0,1,4,5）再跑 gpu 分片（2,3），消费侧必须严格重排为 [0,1,2,3,4,5]。
  assert.deepEqual(cpuSeen.frames, [0, 1, 4, 5]);
  assert.deepEqual(gpuSeen.frames, [2, 3]);
  assert.deepEqual(muxOrder, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(packetOrder, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual([...await fs.readFile(outPath)], [0, 1, 2, 3, 4, 5]);
  // 默认 render 不保留像素数组，仅保留摘要；keepFrames: true 才保留像素。
  assert.equal(result.frames.length, 6);
  assert.equal(result.frames[0].pixels, undefined);
  assert.match(result.frames[0].sha256, /^[0-9a-f]{64}$/);
  const kept = await render(multiShot, { backendRegistry, keepFrames: true });
  assert.ok(kept.frames[0].pixels instanceof Uint8Array);
});

test('P1-1 render({ out }) 无 muxFn 禁把裸 RGBA 写进 .mp4；缺 ffmpeg Fail-Closed；真实 ffmpeg 封装有效 ftyp MP4', async (t) => {
  const dir = await tmp(t);
  const backendRegistry = testRegistry();
  const missingMp4 = path.join(dir, 'no-ffmpeg.mp4');
  await assert.rejects(() => render(spec(), { backendRegistry, out: missingMp4, ffmpeg: 'nonexistent-ffmpeg-binary-xyz' }), (err) => {
    assert.equal(err.code, 'ENV_FFMPEG_MISSING');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });
  await assert.rejects(() => fs.stat(missingMp4), { code: 'ENOENT' });

  const badExt = path.join(dir, 'unknown.foo');
  await assert.rejects(() => render(spec(), { backendRegistry, out: badExt }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    return true;
  });

  const rawOut = path.join(dir, 'frames.rgba');
  const rawRes = await render(spec(), { backendRegistry, out: rawOut });
  assert.equal((await fs.stat(rawRes.out)).size, 8 * 32 * 32 * 4);

  if (hasFfmpeg) {
    const mp4Out = path.join(dir, 'real.mp4');
    const mp4Res = await render(spec(), { backendRegistry, out: mp4Out });
    assert.equal(mp4Res.ok, true);
    const boxes = topLevelBoxesFile(mp4Out);
    assert.ok(boxes.includes('ftyp'), `boxes=${boxes.join(',')}`);
    assert.equal(isFaststartFile(mp4Out), true);
  }
});

test('P2-3 render 透传 audio.sampleRate（44100）、音轨缺失 Fail-Closed、不等长声道抛 INVALID_ARGUMENT + P2-5 delivery 校验', async (t) => {
  const dir = await tmp(t);
  const store = await createSqliteJobStore(':memory:');
  t.after(async () => { await store.close(); });
  const backendRegistry = testRegistry();
  const n = 4410, left = new Float32Array(n), right = new Float32Array(n);
  for (let i = 0; i < n; i++) left[i] = right[i] = Math.sin(i / 20) * 0.1;

  const res = await render(spec(), { backendRegistry, jobStore: store, audio: { left, right, sampleRate: 44100 } });
  assert.equal(res.audio.sampleRate, 44100);
  assert.equal(res.inspection.audio.sampleRate, 44100);

  // 不等长声道抛 INVALID_ARGUMENT，非 INTERNAL_BUG，不写 repro/
  await assert.rejects(() => render(spec(), {
    backendRegistry, runDir: dir, runId: 'run_bad_audio',
    audio: { left: new Float32Array(10), right: new Float32Array(8), sampleRate: 48000 },
  }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.equal(err.reproDir, null);
    return true;
  });
  await assert.rejects(() => fs.stat(path.join(dir, 'runs', 'run_bad_audio')), { code: 'ENOENT' });

  // 声明了音轨文件但缺失，Fail-Closed（不静默返回 ok:true, audio:null）
  const trackMissingSpec = spec({ audio: { mode: 'track', tracks: [{ path: path.join(dir, 'missing.wav') }] } });
  await assert.rejects(() => render(trackMissingSpec, { backendRegistry }), (err) => {
    assert.equal(err.code, 'NOT_FOUND');
    return true;
  });

  // 合并 opts.delivery 必须重新过 Schema 校验
  await assert.rejects(() => render(spec(), { backendRegistry, delivery: { web: 'yes' } }), (err) => {
    assert.equal(err.code, 'INVALID_VALUE');
    return true;
  });
  await assert.rejects(() => render(spec(), { backendRegistry, delivery: { bogus: 1 } }), (err) => {
    assert.equal(err.code, 'UNKNOWN_FIELD');
    return true;
  });
});

test('P2-1 exposure 支持 rgba16f（0x3c00 全白）与 gbrpf32le + videoInfo 自动回算无 meta 黑帧', async () => {
  const halfWhite = new Uint16Array(4 * 4 * 4).fill(0x3c00);
  const expHalf = exposure({ width: 4, height: 4, format: 'rgba16f', pixels: halfWhite });
  assert.ok(Math.abs(expHalf.meanLuma - 1.0) < 1e-6, `meanLuma=${expHalf.meanLuma}`);
  assert.equal(expHalf.isBlack, false);

  const planar = new Float32Array(4 * 4 * 3);
  for (let i = 0; i < 16; i++) {
    planar[i] = 0.5;          // G
    planar[16 + i] = 0.25;    // B
    planar[32 + i] = 0.75;    // R
  }
  const expPlanar = exposure({ width: 4, height: 4, format: 'gbrpf32le', pixels: planar });
  const expectedLuma = 0.2126 * 0.75 + 0.7152 * 0.5 + 0.0722 * 0.25;
  assert.ok(Math.abs(expPlanar.meanLuma - expectedLuma) < 1e-6);
  assert.equal(expPlanar.isBlack, false);

  // 无 meta 帧由 videoInfo 自动回算曝光并检出黑帧
  const blackRaw = { frame: 0, width: 4, height: 4, format: 'rgba16f', pixels: new Uint16Array(4 * 4 * 4) };
  const whiteRaw = { frame: 1, width: 4, height: 4, format: 'rgba16f', pixels: halfWhite };
  const report = await inspect({ frames: [blackRaw, whiteRaw] });
  assert.deepEqual(report.video.blackFrames, [0]);
});

test('P2-2 diff 计入 Alpha、支持 rgba16f/gbrpf32le 无 NaN、按 frame 帧号配对输出交集与缺失/多余帧', () => {
  const transRed = new Uint8Array(4 * 4 * 4);
  const opaqueRed = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    transRed[i * 4] = 255; transRed[i * 4 + 3] = 0;
    opaqueRed[i * 4] = 255; opaqueRed[i * 4 + 3] = 255;
  }
  const alphaDiff = diff(
    { frames: [{ frame: 0, width: 4, height: 4, format: 'rgba8', pixels: transRed }] },
    { frames: [{ frame: 0, width: 4, height: 4, format: 'rgba8', pixels: opaqueRed }] },
  );
  assert.equal(alphaDiff.frames[0].identical, false);
  assert.ok(Number.isFinite(alphaDiff.frames[0].psnr));
  assert.ok(alphaDiff.frames[0].ssim < 1);

  const hfA = new Uint16Array(4 * 4 * 4).fill(0x3c00);
  const hfB = new Uint16Array(4 * 4 * 4).fill(0x3800);
  const hfDiff = diff(
    { frames: [{ frame: 0, width: 4, height: 4, format: 'rgba16f', pixels: hfA }] },
    { frames: [{ frame: 0, width: 4, height: 4, format: 'rgba16f', pixels: hfB }] },
  );
  assert.equal(Number.isNaN(hfDiff.frames[0].psnr), false);
  assert.equal(Number.isNaN(hfDiff.frames[0].ssim), false);

  const plA = new Float32Array(4 * 4 * 3).fill(0.5);
  const plB = new Float32Array(4 * 4 * 3).fill(0.75);
  const plDiff = diff(
    { frames: [{ frame: 0, width: 4, height: 4, format: 'gbrpf32le', pixels: plA }] },
    { frames: [{ frame: 0, width: 4, height: 4, format: 'gbrpf32le', pixels: plB }] },
  );
  assert.equal(Number.isNaN(plDiff.frames[0].psnr), false);
  assert.equal(Number.isNaN(plDiff.frames[0].ssim), false);

  // [0,7] vs [0,2,5,7] 仅比较交集 [0,7]，不错位、无重复帧，且标明 missingFrames / extraFrames
  const frameObj = (n) => ({ frame: n, width: 4, height: 4, format: 'rgba8', pixels: opaqueRed });
  const paired = diff(
    { frames: [frameObj(0), frameObj(7)] },
    { frames: [frameObj(0), frameObj(2), frameObj(5), frameObj(7)] },
  );
  assert.deepEqual(paired.frames.map((f) => f.frame), [0, 7]);
  assert.deepEqual(paired.missingFrames, []);
  assert.deepEqual(paired.extraFrames, [2, 5]);
  assert.equal(paired.frames.every((f) => f.identical), true);
});

test('P2-4 inspect 校验 WAV 截断/codec、MP4 诚实标注已探测字段、beatsFor 真实计算忽略假 errorMs', async (t) => {
  const dir = await tmp(t);
  // 1) 24 字节截断 fmt WAV 抛规范 INVALID_ARGUMENT（非 RangeError）
  const truncWav = path.join(dir, 'trunc.wav');
  const badBuf = Buffer.alloc(24);
  badBuf.write('RIFF', 0); badBuf.writeUInt32LE(16, 4); badBuf.write('WAVEfmt ', 8); badBuf.writeUInt32LE(16, 16);
  await fs.writeFile(truncWav, badBuf);
  await assert.rejects(() => inspect(truncWav), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.notEqual(err.name, 'RangeError');
    return true;
  });

  // 2) 非法 codec（codec=6 A-law）拒绝
  const badCodecWav = path.join(dir, 'alaw.wav');
  await fs.writeFile(badCodecWav, makeWavBuffer(new Float32Array(100), { codec: 6, bits: 16 }));
  await assert.rejects(() => inspect(badCodecWav), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    return true;
  });

  // 3) MP4 诚实标注已探测字段，不回显 opts.spec 的未解析宽高/帧数
  const mp4 = path.join(dir, 'fast.mp4');
  const box = (type, size = 16) => { const b = Buffer.alloc(size); b.writeUInt32BE(size, 0); b.write(type, 4); return b; };
  await fs.writeFile(mp4, Buffer.concat([box('ftyp'), box('moov'), box('mdat')]));
  const mp4Report = await inspect(mp4, { spec: spec() });
  assert.equal(mp4Report.specs.faststart, true);
  assert.deepEqual(mp4Report.specs.boxes, ['ftyp', 'moov', 'mdat']);
  assert.equal(mp4Report.specs.fileBytes, 48);
  assert.equal(mp4Report.specs.width, null);
  assert.equal(mp4Report.specs.frames, null);

  // 4) beatsFor 忽略假 data.errorMs=999，基于真实 sampleIndex/fps 与 PCM 瞬态计算
  const compiled = compile(spec());
  const report = await inspect({ frames: [], plan: compiled.plan });
  assert.equal(report.beats.maxErrorMs, 0); // 4000 / 48000 == 2 / 24 精确 0ms，绝不回读 999

  // 带 24 采样（0.5ms @ 48kHz）延迟瞬态的真实 PCM 音频
  const click = new Float32Array(9600);
  click[4024] = 0.9;
  const clickReport = await inspect({ frames: [], plan: compiled.plan, audio: { left: click, right: click, sampleRate: 48000 } });
  assert.ok(Math.abs(clickReport.beats.maxErrorMs - 0.5) < 0.05, `maxErrorMs=${clickReport.beats.maxErrorMs}`);
});

test('P0-2 + P1-5 P0 崩溃单点写可执行 repro.sh（无绝对路径、禁 argv 注入、禁污染 CWD、Abort/400 不写 repro）', async (t) => {
  const dir = await tmp(t);
  const { backend } = createTestSoftwareBackend('crash', 'cpu', (frame) => {
    if (frame === 1) throw new Error('fixture P0 crash');
  });
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [backend] });
  const input = spec({ shots: [{ ...spec().shots[0], backend: 'crash' }] });

  // 1) runId 路径穿越直接 Fail-Closed 拒绝
  for (const badId of ['../evil', 'a/b', '', 'x'.repeat(129)]) {
    await assert.rejects(() => render(input, { backendRegistry, runDir: dir, runId: badId }), (err) => {
      assert.equal(err.code, 'INVALID_ARGUMENT');
      return true;
    });
  }

  // 2) 未传 runDir 时绝不在 CWD 建 ./runs/
  const beforeCwdRuns = await fs.stat(path.join(process.cwd(), 'runs')).catch(() => null);
  await assert.rejects(() => render(input, { backendRegistry }), (err) => err.code === 'INTERNAL_BUG');
  const afterCwdRuns = await fs.stat(path.join(process.cwd(), 'runs')).catch(() => null);
  assert.equal(Boolean(afterCwdRuns), Boolean(beforeCwdRuns));

  // 3) AbortSignal 取消保留 ABORTED 语义且不写 repro/
  const ac = new AbortController();
  ac.abort(new Error('user cancel'));
  await assert.rejects(() => render(input, { backendRegistry, runDir: dir, runId: 'run_abort', signal: ac.signal }), (err) => {
    assert.equal(err.code, 'ABORTED');
    assert.equal(err.reproDir, null);
    return true;
  });
  await assert.rejects(() => fs.stat(path.join(dir, 'runs', 'run_abort')), { code: 'ENOENT' });

  // 4) 400 参数错不写 repro/
  await assert.rejects(() => render({ ...input, bogusField: 1 }, { backendRegistry, runDir: dir, runId: 'run_400' }), (err) => {
    assert.equal(err.code, 'UNKNOWN_FIELD');
    assert.equal(err.reproDir, null);
    return true;
  });
  await assert.rejects(() => fs.stat(path.join(dir, 'runs', 'run_400')), { code: 'ENOENT' });

  // 5) 真实 P0 崩溃：单点落 1 份 repro/，忽略外部恶意 argv，真实加载 ir.json 重放
  let failure;
  try {
    await render(input, { backendRegistry, runDir: dir, runId: 'run_p0', argv: ['sh', '-c', 'echo injected'] });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure);
  assert.equal(failure.code, 'INTERNAL_BUG');
  const runsList = await fs.readdir(path.join(dir, 'runs'));
  assert.deepEqual(runsList, ['run_p0'], '应严格单点只写 1 份 run_p0 目录');
  const reproDir = path.join(dir, 'runs', 'run_p0', 'repro');
  assert.equal(failure.reproDir, reproDir);
  const script = path.join(reproDir, 'repro.sh');
  const text = await fs.readFile(script, 'utf8');
  assert.ok(!text.includes(REPO_ROOT) && !text.includes(dir));
  assert.ok(!text.includes('injected'));
  const execLine = text.trimEnd().split('\n').at(-1);
  assert.equal(execLine, `exec 'sh' '-c' 'CLI="\${BEIMING_ROOT:-.}/$0"; exec node "$CLI" "$@"' 'core/api/cli.mjs' 'render' '--input' 'runs/run_p0/repro/ir.json' '--json'`);

  let replay;
  if (process.platform === 'win32') {
    // repro.sh 用 sh -c 按 ${BEIMING_ROOT:-.}/$0 解析入口，Windows 上按同一语义直接用仓根入口重放。
    replay = spawnSync(process.execPath, [
      path.join(REPO_ROOT, 'core/api/cli.mjs'), 'render', '--input', 'runs/run_p0/repro/ir.json', '--json',
    ], { cwd: dir, encoding: 'utf8' });
  } else {
    assert.ok((await fs.stat(script)).mode & 0o100);
    await fs.symlink(path.join(REPO_ROOT, 'core'), path.join(dir, 'core'));
    replay = spawnSync('sh', [script], { encoding: 'utf8' });
  }
  const replayed = JSON.parse(replay.stdout);
  assert.equal(replayed.ok, false);
  assert.equal(replayed.errors[0].path, '/shots/0/backend');
});

test('P2-6 isPlan 严格校验 + P2-7 applyJsonPatchFix 健壮性 + P3-2 全部 5 动词错误带 toEnvelope', async () => {
  assert.equal(isPlan({ lockHash: 'fake', shots: [] }), false);
  assert.equal(isPlan(compile(spec()).plan), true);
  await assert.rejects(() => preview({ lockHash: 'fake', shots: [] }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.equal(typeof err.toEnvelope, 'function');
    assert.equal(err.toEnvelope('r1').ok, false);
    return true;
  });
  await assert.rejects(() => render({ lockHash: 'fake', shots: [] }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });
  await assert.rejects(() => inspect(null), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });
  assert.throws(() => diff(null, {}), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT');
    assert.equal(typeof err.toEnvelope, 'function');
    return true;
  });

  // P2-7: 拒绝 "" 与 "00" 数组下标、缺 value 抛 INVALID_ARGUMENT、支持 BigInt 安全克隆
  for (const badPath of ['/list/', '/list/00', '/list/01']) {
    assert.throws(() => applyJsonPatchFix({ list: [1] }, [{ op: 'add', path: badPath, value: 2 }]), (e) => e.code === 'INVALID_ARGUMENT');
  }
  assert.throws(() => applyJsonPatchFix({ a: 1 }, [{ op: 'add', path: '/b' }]), (e) => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => applyJsonPatchFix({ a: 1 }, [{ op: 'replace', path: '/a' }]), (e) => e.code === 'INVALID_ARGUMENT');
  const withBigInt = { sampleIndex: 4000n, list: [1, 2] };
  const patched = applyJsonPatchFix(withBigInt, [{ op: 'add', path: '/list/-', value: 3n }]);
  assert.equal(patched.sampleIndex, 4000n);
  assert.deepEqual(patched.list, [1, 2, 3n]);

  // Canonical/Legacy 双向映射 + 原型污染拒绝
  for (const code of ['UNKNOWN_FIELD', 'AUTH_MISSING', 'AUTH_INVALID_TOKEN', 'AUTH_SCOPE_DENIED', 'ENV_BACKEND_MISSING', 'VERIFY_DIGEST_MISMATCH', 'CONFLICT_REV', 'CONFLICT_LEASE_STALE', 'TIMEOUT_LEASE_EXPIRED', 'INTERNAL_BUG']) {
    const mapped = mapCanonicalErrorCode(code);
    assert.equal(mapCanonicalErrorCode(mapLegacyErrorCode(mapped.legacyCode).code).legacyCode, mapped.legacyCode);
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => applyJsonPatchFix({}, [{ op: 'add', path: `/${key}/x`, value: 1 }]));
  }
  assert.equal({}.x, undefined);
});

test('EXP-PR26-P2-3 仓外产物根的 repro.sh 经 BEIMING_ROOT 定位仓根 CLI（零宿主机绝对路径）', { skip: process.platform === 'win32' ? '需要 sh' : false }, async (t) => {
  const dir = await tmp(t); // os.tmpdir()：仓外产物根，<dir>/core/api/cli.mjs 不存在
  const runId = 'run_w1b1_repro';
  const bundleDir = await writeFailureRepro({
    verb: 'compile',
    error: new Error('injected w1-b1 boom'),
    input: spec(),
    lock: {},
    env: {},
    runDir: dir,
    runId,
  });
  assert.equal(bundleDir, path.join(dir, 'runs', runId, 'repro'));

  const script = path.join(bundleDir, 'repro.sh');
  const text = await fs.readFile(script, 'utf8');
  // 脚本里只有仓内相对入口，绝不写宿主机绝对路径
  assert.equal(text.includes(REPO_ROOT), false);
  assert.equal(text.includes(dir), false);
  assert.equal(/\/Users\/|\/home\/|[A-Za-z]:\\\\/.test(text), false);
  assert.match(text, /'core\/api\/cli\.mjs' 'compile' '--input' 'runs\/run_w1b1_repro\/repro\/ir\.json' '--json'/);
  assert.match(text, /BEIMING_ROOT/);

  // 不建 core 软链：只靠 BEIMING_ROOT=<repoRoot> 就能在仓外目录真实跑通
  await assert.rejects(() => fs.stat(path.join(dir, 'core')), { code: 'ENOENT' });
  const replay = spawnSync('sh', [script], {
    encoding: 'utf8',
    env: { ...process.env, BEIMING_ROOT: REPO_ROOT },
  });
  assert.equal(replay.status, 0, `stderr=${replay.stderr}`);
  assert.equal(replay.error, undefined);
  const replayed = JSON.parse(replay.stdout);
  assert.equal(replayed.ok, true);

  // 不设 BEIMING_ROOT 且仓外目录没有 core/：必须失败而不是静默跑别的入口
  const missing = spawnSync('sh', [script], { encoding: 'utf8', env: { ...process.env, BEIMING_ROOT: undefined } });
  assert.notEqual(missing.status, 0);
});

test('EXP-PR26-P2-4 render audioPlan.mode=script 未传 PCM/tracks 时 Fail-Closed 抛 ENV_AUDIO_UNRENDERED', async () => {
  const backendRegistry = testRegistry();
  const scriptSpec = spec({ audio: { mode: 'script', script: 'sound.py' } });
  assert.equal(compile(scriptSpec).plan.audioPlan.mode, 'script');

  // 既没有 opts.audio PCM，也没有 audioPlan.tracks：拒绝，绝不静默返回 ok:true, audio:null
  await assert.rejects(() => render(scriptSpec, { backendRegistry }), (err) => {
    assert.equal(err.code, 'ENV_AUDIO_UNRENDERED');
    assert.equal(typeof err.toEnvelope, 'function');
    assert.equal(err.toEnvelope('r1').ok, false);
    return true;
  });

  // 空 tracks 数组同样拒绝
  await assert.rejects(() => render(spec({ audio: { mode: 'script', script: 'sound.py', tracks: [] } }), { backendRegistry }), (err) => {
    assert.equal(err.code, 'ENV_AUDIO_UNRENDERED');
    return true;
  });

  // 已传 opts.audio PCM：正常出片，不受影响
  const n = 480, left = new Float32Array(n), right = new Float32Array(n);
  const res = await render(scriptSpec, { backendRegistry, audio: { left, right, sampleRate: 48000 } });
  assert.equal(res.ok, true);
  assert.equal(res.audio.channels, 2);

  // mode=none（默认）不传音频仍按原语义成功
  const silent = await render(spec(), { backendRegistry });
  assert.equal(silent.ok, true);
  assert.equal(silent.audio, null);
});
