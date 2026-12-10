// AI 生成内容标识：无。
// PR #26 R3 全部 7 P1 + 4 P2 + 2 P3 手术级回归单测。
// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { ffmpegPath } from '../foundation/config.mjs';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { wrapCoreError } from './errors-helper.mjs';
import { createOutputSink, writeAtomicTempAudio, writeAll } from './stream-sink.mjs';
import { containerCodecArgs, packetToMuxBytes } from './mux-codec.mjs';
import { captureRun, cloneTypedPixels } from './run-pipeline.mjs';
import { normalizePixels, srgbToLinear } from './media-inspect.mjs';
import { createWebGpuRenderBackend } from '../backends/webgpu/backend.mjs';
import { writeFailureRepro } from './repro-helper.mjs';
import { resolveSandboxPath, wireValue } from './transport.mjs';
import { runCli } from './cli.mjs';
import { createMcpServer } from './mcp.mjs';
import { createCoreHttpServer } from './http-compat.mjs';
import { createRenderBackendRegistry, validateRenderBackend } from '../kernel/spi.mjs';
import { createSqliteJobStore } from '../jobs/index.mjs';
import { isFaststartFile, topLevelBoxesFile } from '../comp/faststart.mjs';

const hasFfmpeg = (() => {
  const run = spawnSync('ffmpeg', ['-version'], { windowsHide: true });
  return !run.error && run.status === 0;
})();
const hasFfprobe = (() => {
  const run = spawnSync('ffprobe', ['-version'], { windowsHide: true });
  return !run.error && run.status === 0;
})();

async function tmp(t, prefix = 'bm-r3-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  return dir;
}

function baseSpec(extra = {}) {
  return {
    irVersion: '1.0',
    id: 'r3-demo',
    seed: 11,
    output: { size: [32, 32], fps: '24/1', frames: 8 },
    shots: [{ id: 'intro', in: 0, out: 8, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    ...extra,
  };
}

function makeSolidBackend(id = 'page', deviceClass = 'cpu', format = 'rgba8') {
  return validateRenderBackend({
    id,
    deviceClass,
    async open(shot) {
      return {
        async renderFrame(frame) {
          const w = shot.output.size[0], h = shot.output.size[1], count = w * h;
          if (format === 'rgba16f') {
            const pixels = new Uint16Array(count * 4);
            for (let i = 0; i < count; i++) {
              const o = i * 4;
              pixels[o] = 0x3800; // 0.5
              pixels[o + 1] = 0x3400; // 0.25
              pixels[o + 2] = 0x3c00; // 1.0
              pixels[o + 3] = 0x3c00;
            }
            return { frame, width: w, height: h, colorSpace: shot.colorRef === 'linear' ? 'linear-rec709' : 'srgb', format: 'rgba16f', pixels };
          }
          if (format === 'gbrpf32le') {
            const pixels = new Float32Array(count * 3);
            pixels.fill(0.4);
            return { frame, width: w, height: h, colorSpace: shot.colorRef === 'linear' ? 'linear-rec709' : 'srgb', format: 'gbrpf32le', pixels };
          }
          const pixels = new Uint8Array(count * 4);
          for (let i = 0; i < pixels.length; i += 4) {
            pixels[i] = (40 + frame * 15) & 0xff;
            pixels[i + 1] = 120;
            pixels[i + 2] = 200;
            pixels[i + 3] = 255;
          }
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  });
}

function makeWavBuffer(samples, { sampleRate = 48000, codec = 1, bits = 16, channels = 2 } = {}) {
  const bytesPerSample = bits / 8;
  const pcm = Buffer.alloc(samples.length * channels * bytesPerSample);
  for (let i = 0; i < samples.length; i++) {
    const val = samples[i];
    for (let c = 0; c < channels; c++) {
      const off = (i * channels + c) * bytesPerSample;
      if (bits === 16) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(val * 32767))), off);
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

function ffprobeStreams(filePath) {
  const run = spawnSync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels', '-of', 'json', filePath,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout).streams;
}

async function listen(t, opts = {}) {
  const server = createCoreHttpServer(opts);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close((err) => (err ? reject(err) : resolve()));
  }));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function postJson(base, verb, body) {
  const res = await fetch(`${base}/v1/${verb}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

test('P1-1 容器落盘真实合流母带 AAC 音轨（opts.audio 与 declared WAV）、faststart 且零临时 WAV 残留', async (t) => {
  // 无 ffmpeg 环境也校验：缺少 AAC 编码器时 Fail-Closed 抛 ENV_FFMPEG_MISSING，绝不静默丢音轨
  assert.throws(
    () => containerCodecArgs('.mp4', 'probe.mp4', { available: true, h264: 'libx264', vp: null, aac: null, webmAudio: null }, 'a.wav', 48000),
    (err) => err.code === 'ENV_FFMPEG_MISSING',
  );
  const aacArgs = containerCodecArgs('.mp4', 'probe.mp4', { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null }, 'a.wav', 48000);
  assert.ok(aacArgs.includes('-c:a') && aacArgs.includes('aac') && aacArgs.includes('+faststart'));

  if (!hasFfmpeg || !hasFfprobe) { t.skip('缺少 ffmpeg 或 ffprobe，跳过容器音轨合流实测'); return; }
  const dir = await tmp(t, 'bm-r3-p1-1-');
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const n = 16000;
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.25;

  // 1) opts.audio -> MP4 含 video + audio 双流、faststart:true、零临时文件残留
  const avDir = path.join(dir, 'opts-audio');
  await fs.mkdir(avDir, { recursive: true });
  const avMp4 = path.join(avDir, 'av.mp4');
  const res = await render(baseSpec(), { backendRegistry, out: avMp4, audio: { left: tone, right: tone, sampleRate: 48000 } });
  assert.equal(res.ok, true);
  assert.equal(res.audio.channels, 2);
  assert.equal(res.inspection.specs.faststart, true);
  assert.equal(isFaststartFile(avMp4), true);
  const streams = ffprobeStreams(avMp4);
  assert.deepEqual(streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
  assert.equal(streams.find((s) => s.codec_type === 'audio').codec_name, 'aac');
  assert.deepEqual(await fs.readdir(avDir), ['av.mp4'], '结束后临时 WAV 必须清理干净零残留');

  // 2) declared WAV track -> MP4 同样含真实双流且零残留
  const trackDir = path.join(dir, 'track-audio');
  await fs.mkdir(trackDir, { recursive: true });
  const srcWav = path.join(dir, 'src.wav');
  await fs.writeFile(srcWav, makeWavBuffer(tone, { sampleRate: 48000 }));
  const trackMp4 = path.join(trackDir, 'track.mp4');
  const trackSpec = baseSpec({ audio: { mode: 'track', tracks: [{ path: srcWav, atFrame: 0 }] } });
  const trackRes = await render(trackSpec, { backendRegistry, out: trackMp4 });
  assert.equal(trackRes.ok, true);
  assert.equal(isFaststartFile(trackMp4), true);
  assert.deepEqual(ffprobeStreams(trackMp4).map((s) => s.codec_type).sort(), ['audio', 'video']);
  assert.deepEqual(await fs.readdir(trackDir), ['track.mp4']);

  // 3) 渲染中途崩溃 abort 时，临时 WAV 与临时 MP4 全部零残留
  const crashDir = path.join(dir, 'crash-audio');
  await fs.mkdir(crashDir, { recursive: true });
  const crashBackend = validateRenderBackend({
    id: 'page',
    deviceClass: 'cpu',
    async open(shot) {
      const inner = await makeSolidBackend('page').open(shot);
      return {
        async renderFrame(frame) {
          if (frame === 1) throw new Error('boom mid-render');
          return inner.renderFrame(frame);
        },
        async close() { await inner.close(); },
      };
    },
  });
  await assert.rejects(
    () => render(baseSpec(), {
      backendRegistry: createRenderBackendRegistry({ builtins: false, backends: [crashBackend] }),
      out: path.join(crashDir, 'abort.mp4'),
      audio: { left: tone, right: tone, sampleRate: 48000 },
    }),
    (err) => err.code === 'INTERNAL_BUG',
  );
  assert.deepEqual(await fs.readdir(crashDir), [], 'abort 后不得残留临时 WAV 或临时容器');
});

test('P1-2 复用同一 Buffer 实例绝不因 Buffer.prototype.slice() 别名覆写 preview 与乱序 render 像素', async () => {
  // 1) cloneTypedPixels 对 Buffer / Uint16Array / Float32Array 均产生独立拷贝
  const srcBuf = Buffer.from([1, 2, 3, 4]);
  const cloned8 = cloneTypedPixels(srcBuf);
  srcBuf[0] = 99;
  assert.equal(cloned8[0], 1);
  assert.equal(cloned8 instanceof Uint8Array, true);

  const src16 = new Uint16Array([0x3c00, 0x3800]);
  const cloned16 = cloneTypedPixels(src16);
  src16[0] = 0;
  assert.equal(cloned16[0], 0x3c00);

  const src32 = new Float32Array([0.25, 0.75]);
  const cloned32 = cloneTypedPixels(src32);
  src32[0] = 0;
  assert.equal(cloned32[0], 0.25);

  // 2) preview([0, 7]) 使用复用单 Buffer 的合法 rgba8 后端
  let sharedPreviewBuf = null;
  const reuseBackend = validateRenderBackend({
    id: 'reuse_cpu',
    deviceClass: 'cpu',
    async open(shot) {
      const byteLen = shot.output.size[0] * shot.output.size[1] * 4;
      sharedPreviewBuf = Buffer.alloc(byteLen);
      return {
        async renderFrame(frame) {
          const marker = (frame + 1) * 19;
          sharedPreviewBuf.fill(marker);
          return {
            frame,
            width: shot.output.size[0],
            height: shot.output.size[1],
            colorSpace: 'srgb',
            format: 'rgba8',
            pixels: sharedPreviewBuf,
          };
        },
        async close() {},
      };
    },
  });
  const regPrev = createRenderBackendRegistry({ builtins: false, backends: [reuseBackend] });
  const prevSpec = baseSpec({ shots: [{ id: 'intro', in: 0, out: 8, backend: 'reuse_cpu', module: 'm.mjs', colorRef: 'srgb' }] });
  const prev = await preview(prevSpec, { frames: 2, scale: 0.5, backendRegistry: regPrev });
  assert.deepEqual(prev.frames.map((f) => f.frame), [0, 7]);
  assert.equal(prev.frames[0].pixels[0], 19, '第 0 帧首字节不得被第 7 帧覆写');
  assert.equal(prev.frames[1].pixels[0], 152);
  for (const f of prev.frames) {
    assert.equal(createHash('sha256').update(f.pixels).digest('hex'), f.sha256);
  }

  // 3) cpu -> gpu -> cpu 乱序 render：帧 4 缓存期间被帧 5 复用同一 Buffer 时绝不覆写帧 4
  const sharedCpuBuf = Buffer.alloc(16 * 16 * 4);
  const cpuReuse = validateRenderBackend({
    id: 'cpu_reuse',
    deviceClass: 'cpu',
    async open(shot) {
      return {
        async renderFrame(frame) {
          sharedCpuBuf.fill(frame * 31 + 7);
          return { frame, width: shot.output.size[0], height: shot.output.size[1], colorSpace: 'srgb', format: 'rgba8', pixels: sharedCpuBuf };
        },
        async close() {},
      };
    },
  });
  const gpuBe = makeSolidBackend('gpu_be', 'gpu');
  const regMulti = createRenderBackendRegistry({ builtins: false, backends: [cpuReuse, gpuBe] });
  const multiSpec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 6 },
    shots: [
      { id: 's0', in: 0, out: 2, backend: 'cpu_reuse', module: 'm0.mjs', colorRef: 'srgb' },
      { id: 's1', in: 2, out: 4, backend: 'gpu_be', module: 'm1.mjs', colorRef: 'srgb' },
      { id: 's2', in: 4, out: 6, backend: 'cpu_reuse', module: 'm2.mjs', colorRef: 'srgb' },
    ],
  });
  const delivered = [];
  const rendered = await render(multiSpec, {
    backendRegistry: regMulti,
    keepFrames: true,
    onPacket: (pkt) => {
      delivered.push({ frame: pkt.frame, first: pkt.pixels[0], sha256: createHash('sha256').update(pkt.pixels).digest('hex') });
    },
  });
  assert.deepEqual(delivered.map((d) => d.frame), [0, 1, 2, 3, 4, 5]);
  assert.equal(delivered[4].first, 4 * 31 + 7, '缓存帧 4 不得被帧 5 覆写');
  assert.equal(delivered[5].first, 5 * 31 + 7);
  assert.equal(delivered[4].sha256, rendered.frames[4].sha256);
  assert.equal(rendered.frames[4].pixels[0], 4 * 31 + 7);
});

test('P1-3 HTTP POST /v1/render 与 MCP render 接收含合法 FilmIR.audio 的裸 FilmIR 返回 200 ok:true', async (t) => {
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const rawFilmIr = baseSpec({ audio: { mode: 'none', loudness: -14 } });

  const { base } = await listen(t, { backendRegistry });
  const httpRes = await postJson(base, 'render', rawFilmIr);
  assert.equal(httpRes.status, 200, JSON.stringify(httpRes.body));
  assert.equal(httpRes.body.ok, true);
  assert.equal(httpRes.body.audio, null);

  // Wrapper 形态传入真实 PCM 覆盖仍然正常工作
  const pcmRes = await postJson(base, 'render', {
    spec: rawFilmIr,
    audio: { left: [0, 0.1, 0, -0.1], right: [0, 0.1, 0, -0.1], sampleRate: 48000 },
  });
  assert.equal(pcmRes.status, 200, JSON.stringify(pcmRes.body));
  assert.equal(pcmRes.body.audio.channels, 2);

  // MCP tools/call render 直接传裸 FilmIR（含 audio:{mode:'none', loudness:-14}）同样成功
  const mcp = createMcpServer({ backendRegistry });
  const reply = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'render', arguments: rawFilmIr },
  });
  assert.equal(reply.result.isError, undefined);
  const parsed = JSON.parse(reply.result.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.audio, null);
});

test('P1-4 原型 getter 合法 RenderBackend 类实例跑通 preview() 与 render()', async () => {
  class ProtoSession {
    constructor(shot) { this.shot = shot; }
    async renderFrame(frame) {
      const w = this.shot.output.size[0], h = this.shot.output.size[1];
      const pixels = new Uint8Array(w * h * 4).fill(180);
      return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
    }
    async close() {}
  }
  class ProtoBackend {
    get id() { return 'proto'; }
    get deviceClass() { return 'cpu'; }
    get capabilities() { return { sceneQuery: ['bbox2d'] }; }
    async open(shot) { return new ProtoSession(shot); }
  }
  const protoInstance = new ProtoBackend();
  assert.deepEqual(Object.keys(protoInstance), [], '确认 id/deviceClass/capabilities 均在原型 getter 上');
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [protoInstance] });
  const protoSpec = baseSpec({ shots: [{ id: 'intro', in: 0, out: 8, backend: 'proto', module: 'm.mjs', colorRef: 'srgb' }] });

  const prev = await preview(protoSpec, { frames: 2, scale: 0.5, backendRegistry });
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.frames.map((f) => f.frame), [0, 7]);

  const rend = await render(protoSpec, { backendRegistry });
  assert.equal(rend.ok, true);
  assert.equal(rend.frames.length, 8);
});

test('P1-5 24fps 48帧 FilmIR 在 atFrame=24(1.0s) 声明 16000Hz WAV 自动重采样至 48000Hz 消除 3x 错位', async (t) => {
  const dir = await tmp(t, 'bm-r3-p1-5-');
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });

  // 16000 Hz, 0.25s = 4000 采样，起始脉冲在 sample 0，末脉冲在 sample 3999
  const wav16k = new Float32Array(4000);
  for (let i = 0; i < 400; i++) wav16k[i] = Math.sin((2 * Math.PI * 1000 * i) / 16000) * 0.5;
  wav16k[3999] = 0.5;
  const wav16kPath = path.join(dir, 'click-16k.wav');
  await fs.writeFile(wav16kPath, makeWavBuffer(wav16k, { sampleRate: 16000 }));

  const spec48 = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav16kPath, atFrame: 24 }] },
  });
  const res = await render(spec48, { backendRegistry });
  assert.equal(res.ok, true);
  assert.equal(res.audio.sampleRate, 48000);
  const durationSec = res.audio.left.length / res.audio.sampleRate;
  assert.equal(durationSec, 2.0, `期望 2.0s，实际 ${durationSec}s`);
  const firstNonZeroIndex = res.audio.left.findIndex((v) => Math.abs(v) > 1e-4);
  assert.ok(Math.abs(firstNonZeroIndex - 48000) <= 48, `期望落在 48000 ± 48，实际 ${firstNonZeroIndex}`);
  let lastNonZeroIndex = -1;
  for (let i = res.audio.left.length - 1; i >= 0; i--) {
    if (Math.abs(res.audio.left[i]) > 1e-4) { lastNonZeroIndex = i; break; }
  }
  assert.ok(lastNonZeroIndex >= 59970 && lastNonZeroIndex <= 60000, `期望末脉冲落在 59970..60000，实际 ${lastNonZeroIndex}`);

  // 混合不同采样率（16kHz + 44.1kHz）多轨同样统一重采样到 48000 Hz
  const wav44k = new Float32Array(4410);
  wav44k[0] = 0.4;
  const wav44kPath = path.join(dir, 'hit-44k.wav');
  await fs.writeFile(wav44kPath, makeWavBuffer(wav44k, { sampleRate: 44100 }));
  const dualSpec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wav16kPath, atFrame: 24 }, { path: wav44kPath, atFrame: 12 }] },
  });
  const dualRes = await render(dualSpec, { backendRegistry });
  assert.equal(dualRes.audio.sampleRate, 48000);
  assert.equal(dualRes.audio.left.length, 96000);
  const firstDual = dualRes.audio.left.findIndex((v) => Math.abs(v) > 1e-4);
  assert.ok(Math.abs(firstDual - 24000) <= 48, `atFrame=12 (0.5s) 应落在 24000 ± 48，实际 ${firstDual}`);
});

test('P1-6 beatsFor 对真实 PCM 全静音与 +200ms 延迟绝不回退 0ms', async () => {
  const plan = compile(baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 48 },
    shots: [{ id: 's0', in: 0, out: 48, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    events: [{ id: 'hit', at: 12, audio: { sfx: 'kick' } }],
  })).plan;

  // 1) 全静音 48kHz PCM：报 unmatchedEvents.length === 1、aligned === false、maxErrorMs !== 0（为 null）
  const silent = new Float32Array(96000);
  const silentReport = await inspect({ frames: [], plan, audio: { left: silent, right: silent, sampleRate: 48000 } });
  assert.notEqual(silentReport.beats.maxErrorMs, 0);
  assert.equal(silentReport.beats.maxErrorMs, null);
  assert.equal(silentReport.beats.aligned, false);
  assert.equal(silentReport.beats.unmatchedEvents.length, 1);
  assert.equal(silentReport.beats.unmatchedEvents[0].id, 'hit');

  // 2) +200ms 延迟脉冲（0.7s = 33600 采样）：报真实大偏移 >= 190ms 且 aligned === false
  const delayed = new Float32Array(96000);
  delayed[33600] = 0.9;
  const delayedReport = await inspect({ frames: [], plan, audio: { left: delayed, right: delayed, sampleRate: 48000 } });
  assert.notEqual(delayedReport.beats.maxErrorMs, 0);
  assert.ok(delayedReport.beats.maxErrorMs >= 190 && delayedReport.beats.maxErrorMs <= 210, `maxErrorMs=${delayedReport.beats.maxErrorMs}`);
  assert.equal(delayedReport.beats.aligned, false);

  // 3) 精准对齐脉冲（0.5s = 24000 采样）：maxErrorMs === 0 且 aligned === true
  const alignedPcm = new Float32Array(96000);
  alignedPcm[24000] = 0.9;
  const okReport = await inspect({ frames: [], plan, audio: { left: alignedPcm, right: alignedPcm, sampleRate: 48000 } });
  assert.equal(okReport.beats.maxErrorMs, 0);
  assert.equal(okReport.beats.aligned, true);
  assert.deepEqual(okReport.beats.unmatchedEvents, []);
});

test('P1-7 多镜头混合像素格式（rgba8 + rgba16f / gbrpf32le）容器封装零崩溃产出有效 ftyp MP4', async (t) => {
  // 无 ffmpeg 时先校验全部 6 种像素转换字节长度与数值正确性
  const p8 = { width: 4, height: 4, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(4 * 4 * 4).fill(128) };
  const p16 = { width: 4, height: 4, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array(4 * 4 * 4).fill(0x3c00) };
  const p32 = { width: 4, height: 4, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array(4 * 4 * 3).fill(0.5) };
  for (const pkt of [p8, p16, p32]) {
    assert.equal(packetToMuxBytes(pkt, 'rgba').byteLength, 4 * 4 * 4);
    assert.equal(packetToMuxBytes(pkt, 'gbrpf32le').byteLength, 4 * 4 * 12);
  }
  assert.equal(packetToMuxBytes(p16, 'rgba')[0], 255);

  if (!hasFfmpeg) { t.skip('缺少 ffmpeg，跳过多镜头混合像素容器封装实测'); return; }
  const dir = await tmp(t, 'bm-r3-p1-7-');
  const reg = createRenderBackendRegistry({
    builtins: false,
    backends: [
      makeSolidBackend('be8', 'cpu', 'rgba8'),
      makeSolidBackend('be16', 'gpu', 'rgba16f'),
    ],
  });

  // 1) s0(rgba8, srgb) + s1(rgba16f, srgb) -> 管道按 rgba 启动，s1 自动转 rgba8
  const mixedSrgb = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 6 },
    shots: [
      { id: 's0', in: 0, out: 3, backend: 'be8', module: 'm0.mjs', colorRef: 'srgb' },
      { id: 's1', in: 3, out: 6, backend: 'be16', module: 'm1.mjs', colorRef: 'srgb' },
    ],
  });
  const outSrgb = path.join(dir, 'mixed-srgb.mp4');
  const res1 = await render(mixedSrgb, { backendRegistry: reg, out: outSrgb });
  assert.equal(res1.ok, true);
  assert.ok(topLevelBoxesFile(outSrgb).includes('ftyp'));
  assert.equal(isFaststartFile(outSrgb), true);

  // 2) s0(rgba8, srgb) + s1(rgba16f, linear) -> 管道按 gbrpf32le 启动，s0 自动转 gbrpf32le
  const mixedLinear = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 6 },
    shots: [
      { id: 's0', in: 0, out: 3, backend: 'be8', module: 'm0.mjs', colorRef: 'srgb' },
      { id: 's1', in: 3, out: 6, backend: 'be16', module: 'm1.mjs', colorRef: 'linear' },
    ],
  });
  const outLinear = path.join(dir, 'mixed-linear.mp4');
  const res2 = await render(mixedLinear, { backendRegistry: reg, out: outLinear });
  assert.equal(res2.ok, true);
  assert.ok(topLevelBoxesFile(outLinear).includes('ftyp'));
});

test('P2-1 preview() 透传原始 sourceShot（真实 id/in/out）使后端收到真实 localFrame 而非全 0', async () => {
  const observed = [];
  const spyBackend = validateRenderBackend({
    id: 'page',
    deviceClass: 'cpu',
    async open(shot) {
      return {
        async renderFrame(frame) {
          observed.push({ id: shot.id, in: shot.in, out: shot.out, frame, localFrame: frame - shot.in });
          const w = shot.output.size[0], h = shot.output.size[1];
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(w * h * 4).fill(120) };
        },
        async close() {},
      };
    },
  });
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [spyBackend] });
  const prev = await preview(baseSpec(), { frames: 4, scale: 0.5, backendRegistry });
  assert.equal(prev.ok, true);
  assert.deepEqual(observed.map((o) => o.id), ['intro', 'intro', 'intro', 'intro']);
  assert.deepEqual(observed.map((o) => o.in), [0, 0, 0, 0]);
  assert.deepEqual(observed.map((o) => o.out), [8, 8, 8, 8]);
  assert.deepEqual(observed.map((o) => o.localFrame), [0, 2, 5, 7]);

  // 多镜头验证：s0(0..4) + s1(4..12)
  observed.length = 0;
  const twoShot = baseSpec({
    output: { size: [32, 32], fps: '24/1', frames: 12 },
    shots: [
      { id: 's0', in: 0, out: 4, backend: 'page', module: 'a.mjs', colorRef: 'srgb' },
      { id: 's1', in: 4, out: 12, backend: 'page', module: 'b.mjs', colorRef: 'srgb' },
    ],
  });
  await preview(twoShot, { frames: 4, scale: 0.5, backendRegistry });
  assert.deepEqual(observed.map((o) => o.id), ['s0', 's1', 's1', 's1']);
  assert.deepEqual(observed.map((o) => o.localFrame), [0, 0, 3, 7]);
});

test('P2-2 悬空 symlink 父目录写模式 Fail-Closed 返回 403 PERMISSION_DENIED 且不写 repro/', async (t) => {
  const sandbox = await tmp(t, 'bm-r3-sbx-');
  const outside = await tmp(t, 'bm-r3-out-');
  const runDir = await tmp(t, 'bm-r3-repro-');
  const backendRegistry = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const { base } = await listen(t, { sandboxRoot: sandbox, runDir, backendRegistry });

  if (process.platform !== 'win32') {
    const dangling = path.join(sandbox, 'dangling-dir');
    await fs.symlink(path.join(outside, 'does-not-exist-target'), dangling);

    await assert.rejects(
      () => resolveSandboxPath(sandbox, 'dangling-dir/out.rgba', { mode: 'write', at: '/out' }),
      (err) => err.code === 'PERMISSION_DENIED' && err.httpStatus === 403,
    );

    for (const rel of ['dangling-dir/out.rgba', 'dangling-dir/nested/out.rgba']) {
      const res = await postJson(base, 'render', { spec: baseSpec(), out: rel });
      assert.equal(res.status, 403, `${rel} 应返回 403，实际 ${res.status}`);
      assert.equal(res.body.errors[0].code, 'PERMISSION_DENIED');
    }
    await assert.rejects(() => fs.stat(path.join(runDir, 'runs')), { code: 'ENOENT' });
  } else {
    // Windows 无 symlink 权限时仍校验写模式越界 403 Fail-Closed
    const res = await postJson(base, 'render', { spec: baseSpec(), out: '../escape.rgba' });
    assert.equal(res.status, 403);
    assert.equal(res.body.errors[0].code, 'PERMISSION_DENIED');
  }
});

test('P2-3 直接调用 writeFailureRepro 传入非法 runId 抛 INVALID_ARGUMENT 且不写盘', async (t) => {
  const dir = await tmp(t, 'bm-r3-repro-direct-');
  for (const badId of ['../escape', 'a/b', '', 'bad id', 'x'.repeat(129), undefined]) {
    await assert.rejects(
      () => writeFailureRepro({
        verb: 'render',
        error: new Error('direct boom'),
        input: {},
        lock: {},
        env: {},
        runDir: dir,
        runId: badId,
      }),
      (err) => err.code === 'INVALID_ARGUMENT',
    );
  }
  assert.deepEqual(await fs.readdir(dir), []);
});

test('P2-4 原子校验先检 tempOut 不污染 targetOut + normalizePixels 对齐稳健化', async (t) => {
  // 1) 构造非对齐 Buffer slab 偏移后解码 rgba16f / gbrpf32le base64 绝不抛 RangeError
  const src16 = new Uint16Array([0x3c00, 0x3800, 0x3400, 0x0000]);
  const b64_16 = Buffer.from(src16.buffer).toString('base64');
  const src32 = new Float32Array([0.25, 0.5, 0.75]);
  const b64_32 = Buffer.from(src32.buffer).toString('base64');
  const poolKeepers = [];
  for (let i = 0; i < 8; i++) {
    poolKeepers.push(Buffer.alloc(1)); // 故意偏移 Buffer 共享池至奇数 byteOffset
    const u16 = normalizePixels({ format: 'rgba16f', pixelsBase64: b64_16 });
    assert.ok(u16 instanceof Uint16Array);
    assert.equal(u16.byteOffset % 2, 0);
    assert.deepEqual([...u16], [0x3c00, 0x3800, 0x3400, 0x0000]);

    poolKeepers.push(Buffer.alloc(1));
    const f32 = normalizePixels({ format: 'gbrpf32le', pixelsBase64: b64_32 });
    assert.ok(f32 instanceof Float32Array);
    assert.equal(f32.byteOffset % 4, 0);
    assert.deepEqual([...f32], [0.25, 0.5, 0.75]);
  }
  assert.ok(poolKeepers.length === 16);

  // 2) 原子校验顺序：失败时不覆写已有 targetOut 且零残留
  const dir = await tmp(t, 'bm-r3-atomic-');
  const targetOut = path.join(dir, 'existing.mp4');
  await fs.writeFile(targetOut, 'EXISTING_VALID_SENTINEL');
  const plan = compile(baseSpec({ output: { size: [4, 4], fps: '24/1', frames: 1 }, shots: [{ id: 's0', in: 0, out: 1, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }] })).plan;

  // 跨平台校验：空 muxFn 失败绝不污染已有 targetOut
  const emptySink = createOutputSink(plan, { out: targetOut, muxFn: () => undefined });
  await emptySink.writePacket({ frame: 0, width: 4, height: 4, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(64) }, { plan, frame: 0 });
  await assert.rejects(() => emptySink.finish(), (err) => err.code === 'INVALID_ARGUMENT');
  assert.equal(await fs.readFile(targetOut, 'utf8'), 'EXISTING_VALID_SENTINEL');

  if (process.platform !== 'win32') {
    // POSIX 模拟产出无 ftyp 盒坏 MP4 的 ffmpeg，验证先检 tempOut 失败时不 rename 覆写 targetOut 且零残留
    const mockJs = path.join(dir, 'fake-ffmpeg.mjs');
    await fs.writeFile(mockJs, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args.includes("-encoders")) { process.stdout.write(" V....D libx264\\n A....D aac\\n"); process.exit(0); }',
      'process.stdin.resume();',
      'process.stdin.on("end", () => { fs.writeFileSync(args.at(-1), Buffer.from("NOT_A_VALID_MP4_BOX_DATA")); process.exit(0); });',
    ].join('\n'));
    const fakeFfmpeg = path.join(dir, 'fake-ffmpeg.sh');
    await fs.writeFile(fakeFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });

    const sink = createOutputSink(plan, { out: targetOut, ffmpeg: fakeFfmpeg });
    await sink.writePacket({ frame: 0, width: 4, height: 4, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(64) }, { plan, frame: 0 });
    await assert.rejects(() => sink.finish(), (err) => err.code === 'INVALID_ARGUMENT');
    assert.equal(await fs.readFile(targetOut, 'utf8'), 'EXISTING_VALID_SENTINEL', '校验失败绝不可污染正式目标路径');
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp') || name.endsWith('.wav'));
    assert.deepEqual(leftovers, [], '失败后 tempOut 必须已清理干净');
  }
});

test('P3-1 CLI inspect JSON 同时兼容 body.plan 与 body.spec + P3-2 transport checks 实际透传生效', async (t) => {
  const dir = await tmp(t, 'bm-r3-p3-');
  const compiled = compile(baseSpec());
  const wirePlan = wireValue(compiled.plan);

  async function runCliMem(args, stdinText = '') {
    let stdout = '', stderr = '';
    const input = Readable.from([stdinText]);
    const output = new Writable({ write(c, _e, cb) { stdout += c.toString('utf8'); cb(); } });
    const error = new Writable({ write(c, _e, cb) { stderr += c.toString('utf8'); cb(); } });
    const code = await runCli(args, { input, output, error });
    return { code, stdout, stderr };
  }

  // P3-1: CLI inspect stdin 传 { target, plan }（无 spec 键）正确识别 plan
  const stdinRes = await runCliMem(['inspect', '--json'], JSON.stringify({ target: { frames: [] }, plan: wirePlan }));
  assert.equal(stdinRes.code, 0, stdinRes.stderr);
  const stdinOut = JSON.parse(stdinRes.stdout);
  assert.equal(stdinOut.ok, true);
  assert.equal(stdinOut.specs.width, 32);
  assert.equal(stdinOut.specs.frames, 8);

  // P3-1: CLI inspect --input <file.json> 传 { target, plan } 同样生效
  const filePath = path.join(dir, 'inspect-plan.json');
  await fs.writeFile(filePath, JSON.stringify({ target: { frames: [] }, plan: wirePlan }));
  const fileRes = await runCliMem(['inspect', '--json', '--input', filePath]);
  assert.equal(fileRes.code, 0, fileRes.stderr);
  assert.equal(JSON.parse(fileRes.stdout).specs.frames, 8);

  // P3-2: HTTP /v1/inspect 透传 checks，真实筛选返回段；非法 checks 返 400
  const { base } = await listen(t);
  const onlySpecs = await postJson(base, 'inspect', { target: { frames: [] }, plan: wirePlan, checks: ['specs'] });
  assert.equal(onlySpecs.status, 200);
  assert.deepEqual(onlySpecs.body.checks, ['specs']);
  assert.equal(onlySpecs.body.specs.frames, 8);
  assert.equal(onlySpecs.body.audio, undefined);
  assert.equal(onlySpecs.body.video, undefined);
  assert.equal(onlySpecs.body.beats, undefined);

  const viaOptions = await postJson(base, 'inspect', { target: { frames: [] }, options: { spec: wirePlan, checks: ['audio', 'beats'] } });
  assert.equal(viaOptions.status, 200);
  assert.deepEqual(viaOptions.body.checks, ['audio', 'beats']);
  assert.ok(viaOptions.body.audio && viaOptions.body.beats);
  assert.equal(viaOptions.body.specs, undefined);
  assert.equal(viaOptions.body.video, undefined);

  const badChecks = await postJson(base, 'inspect', { target: { frames: [] }, checks: ['unknown_check'] });
  assert.equal(badChecks.status, 400);
  assert.equal(badChecks.body.errors[0].code, 'INVALID_ARGUMENT');

  // P3-2: MCP inspect 同样真实透传 checks
  const mcp = createMcpServer();
  const mcpReply = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'inspect', arguments: { target: { frames: [] }, plan: wirePlan, checks: ['beats'] } },
  });
  const mcpBody = JSON.parse(mcpReply.result.content[0].text);
  assert.equal(mcpBody.ok, true);
  assert.deepEqual(mcpBody.checks, ['beats']);
  assert.ok(mcpBody.beats);
  assert.equal(mcpBody.specs, undefined);
});

test('R4 P1-1 gbrpf32le 线性转 sRGB OETF 归一化（含直测与双镜头 MP4 实测亮度差 <= 4/255）', async (t) => {
  const toF32 = (buf) => new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const halfF32 = toF32(packetToMuxBytes({ width: 2, height: 2, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: new Uint16Array(16).fill(0x3800) }, 'gbrpf32le'));
  assert.ok(Math.abs(halfF32[0] - 0.735357) < 0.002, `期望约 0.735，实际 ${halfF32[0]}`);
  const clampF32 = toF32(packetToMuxBytes({ width: 2, height: 2, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array([0.5, -0.5, 2.5, NaN, 0.5, 0, 1, Infinity, 0.5, 0, 1, -Infinity]) }, 'gbrpf32le'));
  assert.ok(Math.abs(clampF32[0] - 0.735357) < 0.002);
  assert.deepEqual([clampF32[1], clampF32[2], clampF32[3], clampF32[7], clampF32[11]], [0, 1, 0, 0, 0]);
  if (!hasFfmpeg) { t.skip('缺少 ffmpeg，跳过混合色彩空间 MP4 解码实测'); return; }
  const dir = await tmp(t, 'bm-r4-p1-1-');
  const mkSolid = (id, deviceClass, format, fillFn) => validateRenderBackend({
    id, deviceClass,
    async open(shot) {
      return {
        async renderFrame(frame) { const [w, h] = shot.output.size; return { frame, width: w, height: h, colorSpace: shot.colorRef === 'linear' ? 'linear-rec709' : 'srgb', format, pixels: fillFn(w * h) }; },
        async close() {},
      };
    },
  });
  const reg = createRenderBackendRegistry({
    builtins: false,
    backends: [
      mkSolid('srgb188', 'cpu', 'rgba8', (n) => Uint8Array.from({ length: n * 4 }, (_, i) => (i % 4 === 3 ? 255 : 188))),
      mkSolid('lin05', 'gpu', 'rgba16f', (n) => Uint16Array.from({ length: n * 4 }, (_, i) => (i % 4 === 3 ? 0x3c00 : 0x3800))),
    ],
  });
  const mp4 = path.join(dir, 'mixed-oetf.mp4');
  await render(baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 6 },
    shots: [
      { id: 's0', in: 0, out: 3, backend: 'srgb188', module: 'a.mjs', colorRef: 'srgb' },
      { id: 's1', in: 3, out: 6, backend: 'lin05', module: 'b.mjs', colorRef: 'linear' },
    ],
  }), { backendRegistry: reg, out: mp4 });
  const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', mp4, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { windowsHide: true });
  assert.equal(dec.status, 0, dec.stderr?.toString('utf8'));
  const frameBytes = 16 * 16 * 3;
  assert.equal(dec.stdout.length, 6 * frameBytes);
  const avgRgb = (idx) => {
    const sums = [0, 0, 0], base = idx * frameBytes;
    for (let i = 0; i < frameBytes; i += 3) { sums[0] += dec.stdout[base + i]; sums[1] += dec.stdout[base + i + 1]; sums[2] += dec.stdout[base + i + 2]; }
    return sums.map((s) => s / (16 * 16));
  };
  for (let f = 0; f < 3; f++) {
    const a = avgRgb(f), b = avgRgb(f + 3);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(a[c] - b[c]) <= 4, `帧${f}与帧${f + 3}通道${c}亮度差过大: ${a[c]} vs ${b[c]}`);
  }
});

test('R4 P1-2 声明 WAV 按 totalSamples 裁切、-shortest 锁流长且片外尾音不污染响度', async (t) => {
  assert.ok(containerCodecArgs('.mp4', 'p.mp4', { available: true, h264: 'libx264', vp: null, aac: 'aac', webmAudio: null }, 'a.wav', 48000).includes('-shortest'));
  assert.ok(containerCodecArgs('.webm', 'p.webm', { available: true, h264: null, vp: 'libvpx', aac: null, webmAudio: 'libopus' }, 'a.wav', 48000).includes('-shortest'));
  const dir = await tmp(t, 'bm-r4-p1-2-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const shortPcm = Float32Array.from({ length: 48000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.063);
  const overPcm = new Float32Array(96000);
  overPcm.set(shortPcm, 0);
  for (let i = 48000; i < 96000; i++) overPcm[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.8;
  const shortWav = path.join(dir, 'short.wav'), overWav = path.join(dir, 'overlong.wav'), overMp4 = path.join(dir, 'overlong.mp4');
  await fs.writeFile(shortWav, makeWavBuffer(shortPcm, { sampleRate: 48000 }));
  await fs.writeFile(overWav, makeWavBuffer(overPcm, { sampleRate: 48000 }));
  const mkSpec = (wavPath) => baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 24 },
    shots: [{ id: 's0', in: 0, out: 24, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    audio: { mode: 'track', tracks: [{ path: wavPath, atFrame: 0 }] },
  });
  const shortRes = await render(mkSpec(shortWav), { backendRegistry: reg });
  const overRes = await render(mkSpec(overWav), { backendRegistry: reg, ...(hasFfmpeg && hasFfprobe ? { out: overMp4 } : {}) });
  assert.equal(overRes.audio.left.length, 48000);
  assert.ok(Math.abs(overRes.audio.gainDb - shortRes.audio.gainDb) < 0.01, `gainDb 偏差: ${overRes.audio.gainDb} vs ${shortRes.audio.gainDb}`);
  const rms = (arr) => Math.sqrt(arr.reduce((s, v) => s + v * v, 0) / arr.length);
  assert.ok(Math.abs(rms(overRes.audio.left) - rms(shortRes.audio.left)) < 1e-4);
  if (!hasFfmpeg || !hasFfprobe) { t.skip('缺少 ffmpeg 或 ffprobe，跳过容器时长实测'); return; }
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,duration', '-of', 'json', overMp4], { encoding: 'utf8', windowsHide: true });
  assert.equal(probe.status, 0, probe.stderr);
  const info = JSON.parse(probe.stdout);
  for (const dur of [Number(info.format.duration), ...info.streams.map((s) => Number(s.duration))]) {
    assert.ok(dur >= 0.9 && dur <= 1.15, `期望时长约 1.0s (<=1.15s)，实际 ${dur}s`);
  }
});

test('R4 P1-3 重复 runId 保留 409 CONFLICT_REV 不写 repro/，wrapCoreError 保留规范码与 404 NOT_FOUND', async (t) => {
  const store = await createSqliteJobStore(':memory:');
  t.after(() => store.close());
  const runDir = await tmp(t, 'bm-r4-p1-3-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  assert.equal((await render(baseSpec(), { backendRegistry: reg, jobStore: store, runId: 'dup_r4', runDir })).ok, true);
  await assert.rejects(
    () => render(baseSpec(), { backendRegistry: reg, jobStore: store, runId: 'dup_r4', runDir }),
    (err) => err.code === 'CONFLICT_REV' && err.httpStatus === 409 && err.exitCode === 5 && err.reproDir === null,
  );
  await assert.rejects(() => fs.stat(path.join(runDir, 'runs')), { code: 'ENOENT' });
  for (const [code, httpStatus, exitCode] of [
    ['CONFLICT_LEASE_STALE', 409, 5], ['NOT_FOUND', 404, 2], ['UNKNOWN_FIELD', 400, 2],
    ['AUTH_MISSING', 401, 4], ['AUTH_INVALID_TOKEN', 401, 4], ['AUTH_SCOPE_DENIED', 403, 4],
  ]) {
    const w = wrapCoreError(Object.assign(new Error(`err ${code}`), { code }), '/test');
    assert.deepEqual([w.code, w.httpStatus, w.exitCode], [code, httpStatus, exitCode]);
  }
});

test('R4 P2-1 diff 检测 sampleRate 差异 + P3-1 .mov/.m4v faststart + P3-3 beatsFor unmatched 返回 null', async (t) => {
  const sine = Float32Array.from({ length: 4800 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5);
  const mismatch = diff({ frames: [], audio: { left: sine, right: sine, sampleRate: 48000 } }, { frames: [], audio: { left: sine, right: sine, sampleRate: 24000 } });
  assert.equal(mismatch.sampleRateMismatch, true);
  assert.ok(mismatch.maxAudioDelta > 0.2, `期望非零音频差，实际 ${mismatch.maxAudioDelta}`);
  assert.ok(mismatch.paramDiff.some((p) => p.path === '/audio/sampleRate' && p.before === 48000 && p.after === 24000));
  const same = diff({ frames: [], audio: { left: sine, right: sine, sampleRate: 48000 } }, { frames: [], audio: { left: sine, right: sine, sampleRate: 48000 } });
  assert.deepEqual([same.sampleRateMismatch, same.maxAudioDelta, same.paramDiff.length], [false, 0, 0]);
  const br = await inspect({ frames: [], beats: { measured: true, errorsMs: [], unmatchedEvents: [{ id: 'ev1' }] } });
  assert.deepEqual([br.beats.maxErrorMs, br.beats.aligned], [null, false]);
  if (!hasFfmpeg) { t.skip('缺少 ffmpeg，跳过 .mov/.m4v faststart 回填实测'); return; }
  const dir = await tmp(t, 'bm-r4-p3-1-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  for (const ext of ['.mov', '.m4v']) {
    const res = await render(baseSpec(), { backendRegistry: reg, out: path.join(dir, `out${ext}`) });
    assert.equal(res.inspection.specs.faststart, true);
    assert.ok(res.inspection.specs.boxes.includes('ftyp'));
  }
});

// ── Line B0：core/api 可插拔 executor / createExecutor 注入 ──
function extPacket(frame, w, h) {
  const pixels = new Uint8Array(w * h * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = (40 + frame * 15) & 0xff;
    pixels[i + 1] = 120;
    pixels[i + 2] = 200;
    pixels[i + 3] = 255;
  }
  return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
}

function extSha(frame, w, h) {
  return createHash('sha256').update(extPacket(frame, w, h).pixels).digest('hex');
}

test('B0-1 注入异构 gpu+cpu 外部 executor：乱序到帧仍按 0,1,2,3 有序投递且 sha256 正确', async () => {
  const gpuBe = makeSolidBackend('gpu_ext', 'gpu');
  const cpuBe = makeSolidBackend('cpu_ext', 'cpu');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [gpuBe, cpuBe] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 4 },
    shots: [
      { id: 's0', in: 0, out: 2, backend: 'gpu_ext', module: 'm0.mjs', colorRef: 'srgb' },
      { id: 's1', in: 2, out: 4, backend: 'cpu_ext', module: 'm1.mjs', colorRef: 'srgb' },
    ],
  });
  const seenExecOpts = [];
  const executor = {
    async execute(plan, execOpts) {
      seenExecOpts.push(execOpts);
      // 方式 A：经注入的 backends 渲染，乱序先出帧 2 再出帧 0（cpu 与 gpu 混合完成）
      for (const frame of [2, 0]) {
        const shot = plan.shots.find((s) => frame >= s.in && frame < s.out);
        const session = await execOpts.backends.get(shot.backend).open({ ...shot, output: plan.output });
        await session.renderFrame(frame);
        await session.close();
      }
      // 方式 B：远端 worker 自己从 CAS 拉回字节，未过 renderFrame 的帧 3、1 直接带回
      const [w, h] = plan.output.size;
      return { mode: 'remote-cluster', frames: [extPacket(3, w, h), extPacket(1, w, h)] };
    },
  };
  const delivered = [];
  const rendered = await render(spec, {
    backendRegistry: reg,
    keepFrames: true,
    executor,
    onPacket: (pkt) => delivered.push({ frame: pkt.frame, sha256: createHash('sha256').update(pkt.pixels).digest('hex') }),
  });
  assert.deepEqual(delivered.map((d) => d.frame), [0, 1, 2, 3]);
  assert.deepEqual(rendered.frames.map((f) => f.frame), [0, 1, 2, 3]);
  for (const f of rendered.frames) {
    assert.equal(f.sha256, extSha(f.frame, 16, 16), `帧 ${f.frame} 的 sha256 不符`);
    assert.equal(createHash('sha256').update(f.pixels).digest('hex'), f.sha256);
  }
  assert.deepEqual(delivered.map((d) => d.sha256), rendered.frames.map((f) => f.sha256));
  assert.equal(seenExecOpts.length, 1);
  assert.equal(typeof seenExecOpts[0].backends?.get, 'function');
  assert.equal(typeof seenExecOpts[0].outDir, 'string');
  assert.equal(typeof seenExecOpts[0].jobId, 'string');
});

test('B0-2 createExecutor 工厂收到 { backends, jobStore, concurrency, envSnapshot, logger } 并跑通 render()/preview()', async () => {
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({ output: { size: [16, 16], fps: '24/1', frames: 8 } });
  const ctxs = [];
  const createExecutor = (ctx) => {
    ctxs.push(ctx);
    return {
      async execute(plan) {
        const [w, h] = plan.output.size;
        const frames = plan.shots.flatMap((s) => Array.from({ length: s.out - s.in }, (_, i) => extPacket(s.in + i, w, h)));
        return { mode: 'factory', frames };
      },
    };
  };
  const rendered = await render(spec, { backendRegistry: reg, keepFrames: true, createExecutor });
  assert.deepEqual(rendered.frames.map((f) => f.frame), [0, 1, 2, 3, 4, 5, 6, 7]);
  for (const f of rendered.frames) assert.equal(f.sha256, extSha(f.frame, 16, 16));
  assert.equal(ctxs.length, 1);
  const ctx = ctxs[0];
  assert.equal(typeof ctx.backends?.get, 'function');
  assert.ok(ctx.jobStore, 'createExecutor 必须收到 jobStore');
  assert.equal(ctx.concurrency, 1);
  assert.deepEqual(ctx.envSnapshot, {});
  assert.equal(typeof ctx.logger?.error, 'function');

  const prev = await preview(spec, { frames: 2, scale: 0.5, backendRegistry: reg, createExecutor });
  assert.deepEqual(prev.frames.map((f) => f.frame), [0, 7]);
  for (const f of prev.frames) {
    assert.equal(f.sha256, extSha(f.frame, 8, 8));
    assert.equal(createHash('sha256').update(f.pixels).digest('hex'), f.sha256);
  }
  assert.equal(ctxs.length, 2);
  assert.equal(ctxs[1].concurrency, 1);
});

test('B0-3 Fail-Closed：executor 与 createExecutor 同时传入 / 无 execute / 工厂返回无效对象 均抛 INVALID_ARGUMENT', async () => {
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec();
  const validExecutor = { async execute() { return { frames: [] }; } };
  const cases = [
    { name: '同时传入 executor 与 createExecutor', opts: { executor: validExecutor, createExecutor: () => validExecutor }, path: '/options/executor' },
    { name: 'executor 缺 execute 方法', opts: { executor: { run() {} } }, path: '/options/executor' },
    { name: 'executor 不是对象', opts: { executor: 'nope' }, path: '/options/executor' },
    { name: 'createExecutor 返回无效对象', opts: { createExecutor: () => ({}) }, path: '/options/executor' },
    { name: 'createExecutor 不是函数', opts: { createExecutor: 'nope' }, path: '/options/createExecutor' },
  ];
  for (const c of cases) {
    await assert.rejects(
      () => render(spec, { backendRegistry: reg, ...c.opts }),
      (err) => {
        assert.equal(err.code, 'INVALID_ARGUMENT', `${c.name}: ${err.message}`);
        assert.equal(err.path, c.path, `${c.name}: ${err.message}`);
        return true;
      },
    );
  }
});

// ── 外部执行器不变量：完整帧集校验、并发失败关闭门控与取消信号 ──
test('R1-P1-1a 方式 B 缺帧 render 拒收 VERIFY_INCOMPLETE_FRAMES 且输出目录零产物残留', async (t) => {
  const dir = await tmp(t, 'bm-r1-p1-1a-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 3 },
    shots: [{ id: 's0', in: 0, out: 3, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  // 3 帧计划只带回帧 0 与 2，缺失帧 1。
  const executor = {
    async execute(plan) {
      const [w, h] = plan.output.size;
      return { mode: 'partial', frames: [extPacket(0, w, h), extPacket(2, w, h)] };
    },
  };
  await assert.rejects(
    () => render(spec, { backendRegistry: reg, executor, out: path.join(dir, 'partial.raw') }),
    (err) => {
      assert.equal(err.code, 'VERIFY_INCOMPLETE_FRAMES', err.message);
      assert.equal(err.path, '/frames');
      assert.equal(err.httpStatus, 422);
      assert.equal(err.exitCode, 4);
      return true;
    },
  );
  assert.deepEqual(await fs.readdir(dir), [], '残缺帧集不得落盘任何产物或 .tmp');
});

test('R1-P1-1b 方式 B 空帧 preview 拒收 VERIFY_INCOMPLETE_FRAMES', async () => {
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = { async execute() { return { frames: [] }; } };
  await assert.rejects(
    () => preview(spec, { backendRegistry: reg, executor }),
    (err) => {
      assert.equal(err.code, 'VERIFY_INCOMPLETE_FRAMES', err.message);
      assert.equal(err.path, '/frames');
      assert.equal(err.httpStatus, 422);
      assert.equal(err.exitCode, 4);
      return true;
    },
  );
});

test('R1-P1-2 方式 A 并发 renderFrame 失败时排空投递链，收敛后零 .tmp 残留', async (t) => {
  const dir = await tmp(t, 'bm-r1-p1-2-');
  const failingBackend = validateRenderBackend({
    id: 'page',
    deviceClass: 'cpu',
    async open(shot) {
      const w = shot.output.size[0], h = shot.output.size[1];
      return {
        async renderFrame(frame) {
          if (frame === 1) {
            await new Promise((resolve) => setTimeout(resolve, 8));
            throw new Error('fixture frame 1 failed');
          }
          const pixels = new Uint8Array(w * h * 4).fill(80);
          return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
        },
        async close() {},
      };
    },
  });
  const reg = createRenderBackendRegistry({ builtins: false, backends: [failingBackend] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = {
    async execute(plan, execOpts) {
      const shot = plan.shots.find((s) => 0 >= s.in && 0 < s.out);
      const session = await execOpts.backends.get(shot.backend).open({ ...shot, output: plan.output });
      try {
        // 帧 0 的投递链在 muxFn 里慢 25–40 ms，帧 1 在 5–10 ms 主动抛错：
        // 失败时帧 0 尚未落盘，sink.abort() 与其 writePacket 构成竞态。
        await Promise.all([session.renderFrame(0), session.renderFrame(1)]);
      } finally {
        await session.close();
      }
    },
  };
  let frame0Started = false;
  let frame0Settled = false;
  const slowMuxFn = async (packet) => {
    if (packet.frame === 0) {
      frame0Started = true;
      await new Promise((resolve) => setTimeout(resolve, 30));
      frame0Settled = true;
    }
    return packet.pixels;
  };
  await assert.rejects(
    () => render(spec, { backendRegistry: reg, executor, out: path.join(dir, 'concurrent.raw'), muxFn: slowMuxFn }),
    (err) => {
      assert.equal(err.code, 'INTERNAL_BUG', err.message);
      return true;
    },
  );
  // 反事实 M3 强断言：render() 一旦 reject 返回，在途帧 0 投递必须已落定（无需依赖额外 setTimeout 收敛）。
  assert.equal(frame0Started, true, '测试前提：失败时帧 0 的投递链确实已在途');
  assert.equal(frame0Settled, true, 'render() reject 返回前，在途帧 0 投递必须已完成排空落定');
  // 额外静默窗口复核：确认无迟到写入与零 .tmp 残留。
  await new Promise((resolve) => setTimeout(resolve, 60));
  const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));
  assert.equal(leftovers.length, 0, `失败收敛后不得残留 .tmp：${leftovers.join(', ')}`);
});

test('外部执行器方式 A 反向时序并发失败：先败触发 abort 后延迟帧不回调 onPacket 且零 .tmp/句柄残留', async (t) => {
  const dir = await tmp(t, 'bm-reverse-concurrent-');
  let frame0Resolved = false;
  const reverseFailingBackend = validateRenderBackend({
    id: 'page',
    deviceClass: 'cpu',
    async open(shot) {
      const w = shot.output.size[0], h = shot.output.size[1];
      return {
        async renderFrame(frame) {
          if (frame === 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error('fixture frame 1 failed early');
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
          frame0Resolved = true;
          return extPacket(frame, w, h);
        },
        async close() {},
      };
    },
  });
  const reg = createRenderBackendRegistry({ builtins: false, backends: [reverseFailingBackend] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = {
    async execute(plan, execOpts) {
      const shot = plan.shots[0];
      const session = await execOpts.backends.get(shot.backend).open({ ...shot, output: plan.output });
      try {
        await Promise.all([session.renderFrame(0), session.renderFrame(1)]);
      } finally {
        await session.close();
      }
    },
  };
  let rejected = false;
  let onPacketAfterReject = 0;
  await assert.rejects(
    () => render(spec, {
      backendRegistry: reg,
      executor,
      out: path.join(dir, 'reverse-concurrent.raw'),
      onPacket: () => {
        if (rejected) onPacketAfterReject += 1;
      },
    }),
    (err) => {
      assert.equal(err.code, 'INTERNAL_BUG', err.message);
      return true;
    },
  );
  rejected = true;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(frame0Resolved, true, '测试前提：延迟的帧 0 必须在 render() reject 后的等待窗口内完成');
  assert.equal(onPacketAfterReject, 0, 'render() reject 之后不得再回调 opts.onPacket');
  const entries = await fs.readdir(dir);
  const leftovers = entries.filter((name) => name.endsWith('.tmp'));
  assert.equal(leftovers.length, 0, `失败收敛后不得残留 .tmp：${leftovers.join(', ')}`);
  assert.deepEqual(entries, [], `失败收敛后输出目录不得出现新文件或未关闭句柄产物：${entries.join(', ')}`);

  // 纵深防御：createOutputSink 在 abort() 之后收到 writePacket 亦不得建档或泄漏句柄。
  const sinkDir = await tmp(t, 'bm-sink-closed-');
  const sink = createOutputSink(compile(spec, { backendRegistry: reg }).plan, {
    out: path.join(sinkDir, 'aborted.raw'),
  });
  await sink.abort(new Error('aborted'));
  await sink.writePacket(extPacket(0, 16, 16), {});
  assert.deepEqual(await fs.readdir(sinkDir), [], 'sink.abort() 后再调用 writePacket 不得新建任何临时文件');
});

test('外部执行器方式 B 取消信号：onPacket(0) 触发 abort 立即中断交付后续帧并抛 ABORTED', async (t) => {
  const dir = await tmp(t, 'bm-mode-b-abort-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = {
    async execute(plan) {
      const [w, h] = plan.output.size;
      return { mode: 'remote-batch', frames: [extPacket(0, w, h), extPacket(1, w, h)] };
    },
  };
  const ac = new AbortController();
  const delivered = [];
  await assert.rejects(
    () => render(spec, {
      backendRegistry: reg,
      executor,
      signal: ac.signal,
      out: path.join(dir, 'aborted-2f.raw'),
      onPacket: (pkt) => {
        delivered.push(pkt.frame);
        if (pkt.frame === 0) ac.abort(new Error('cancel'));
      },
    }),
    (err) => {
      assert.equal(err.code, 'ABORTED', err.message);
      assert.equal(err.httpStatus, 499);
      assert.equal(err.exitCode, 130);
      return true;
    },
  );
  assert.deepEqual(delivered, [0], 'onPacket(0) 中止后不得继续交付帧 1');
  assert.deepEqual(await fs.readdir(dir), [], '中止后不得残留任何输出或 .tmp 文件');

  // 单帧末帧在 onPacket(0) 触发取消亦须在返回前抛 ABORTED，不可返回 ok: true。
  const spec1 = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 1 },
    shots: [{ id: 's0', in: 0, out: 1, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const ac1 = new AbortController();
  const delivered1 = [];
  await assert.rejects(
    () => render(spec1, {
      backendRegistry: reg,
      executor: {
        async execute(plan) {
          const [w, h] = plan.output.size;
          return { mode: 'remote-batch', frames: [extPacket(0, w, h)] };
        },
      },
      signal: ac1.signal,
      onPacket: (pkt) => {
        delivered1.push(pkt.frame);
        ac1.abort(new Error('cancel-last'));
      },
    }),
    (err) => err.code === 'ABORTED',
  );
  assert.deepEqual(delivered1, [0]);
});

test('EXP-PR36-P2-1 容器合流音轨 .tmp.wav 写入 ENOSPC 与并发 abort 时零临时 WAV 与产物残留', async (t) => {
  const tone = Float32Array.from({ length: 4800 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.25);
  const audio = { left: tone, right: tone, sampleRate: 48000 };
  const origWriteFile = fs.writeFile.bind(fs);

  // Part A：writeAtomicTempAudio 全平台无条件直测（不依赖 ffmpeg）
  const directEnospcDir = await tmp(t, 'bm-exp-pr36-p2-1-direct-enospc-');
  const directEnospc = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      await origWriteFile(filePath, Buffer.from('PARTIAL_WAV_DATA'), opts);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    await assert.rejects(
      () => writeAtomicTempAudio(path.join(directEnospcDir, 'direct.mp4'), audio, () => false),
      (err) => err?.code === 'ENOSPC',
    );
  } finally {
    directEnospc.mock.restore();
  }
  assert.deepEqual(await fs.readdir(directEnospcDir), [], '直测 ENOSPC 后目录必须为空');

  const directEexistDir = await tmp(t, 'bm-exp-pr36-p2-1-direct-eexist-');
  let directExisting = null;
  const directEexist = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      await origWriteFile(filePath, Buffer.from('PREEXISTING_SENTINEL'), { mode: 0o600 });
      directExisting = filePath;
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    await assert.rejects(
      () => writeAtomicTempAudio(path.join(directEexistDir, 'direct.mp4'), audio, () => false),
      (err) => err?.code === 'EEXIST',
    );
  } finally {
    directEexist.mock.restore();
  }
  assert.ok(directExisting, '测试前提：必须命中注入路径');
  assert.equal(await fs.readFile(directExisting, 'utf8'), 'PREEXISTING_SENTINEL', 'EEXIST 不得误删既有文件');

  const directCloseDir = await tmp(t, 'bm-exp-pr36-p2-1-direct-close-');
  let directClosed = false;
  const directClose = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    const r = await origWriteFile(filePath, data, opts);
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) directClosed = true;
    return r;
  });
  let directResult;
  try {
    directResult = await writeAtomicTempAudio(path.join(directCloseDir, 'direct.mp4'), audio, () => directClosed);
  } finally {
    directClose.mock.restore();
  }
  assert.equal(directResult, null);
  assert.deepEqual(await fs.readdir(directCloseDir), [], '写入期间关闭后目录必须为空');

  // Part B：render() / createOutputSink() 端到端
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  // ffmpegPath env parity：与生产 createOutputSink() 同源探测（尊重 FFMPEG 环境变量）
  const hasConfiguredFfmpeg = spawnSync(ffmpegPath, ['-version'], { windowsHide: true }).status === 0;
  const missingDir = await tmp(t, 'bm-exp-pr36-p2-1-missing-ffmpeg-');
  await assert.rejects(
    () => render(spec, { backendRegistry: reg, out: path.join(missingDir, 'no-ffmpeg.mp4'), audio, ffmpeg: path.join(missingDir, 'nonexistent-ffmpeg-bin') }),
    (err) => err?.code === 'ENV_FFMPEG_MISSING',
  );
  assert.deepEqual(await fs.readdir(missingDir), [], 'ENV_FFMPEG_MISSING 拒止后零临时或残留文件');
  if (!hasConfiguredFfmpeg && process.platform === 'win32') return;
  let ffmpegOpt;
  if (!hasConfiguredFfmpeg) {
    const fakeDir = await tmp(t, 'bm-exp-pr36-p2-1-fake-ffmpeg-');
    const mockJs = path.join(fakeDir, 'fake-ffmpeg.mjs');
    await fs.writeFile(mockJs, [
      'if (process.argv.includes("-encoders")) { process.stdout.write(" V....D libx264\\n A....D aac\\n"); process.exit(0); }',
      'process.stdin.resume();',
      'setTimeout(() => process.exit(0), 8000);',
      'process.stdin.on("end", () => process.exit(0));',
    ].join('\n'));
    const fakeFfmpeg = path.join(fakeDir, 'fake-ffmpeg.sh');
    await fs.writeFile(fakeFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
    ffmpegOpt = fakeFfmpeg;
  }

  // 1) render() 经 useFfmpeg 写 .tmp.wav 半途落盘后抛 ENOSPC：必须拒收且清理掉半截 .tmp.wav，目录零残留
  const enospcDir = await tmp(t, 'bm-exp-pr36-p2-1-enospc-');
  const seenEnospcPaths = [];
  const enospcMock = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      seenEnospcPaths.push(filePath);
      await origWriteFile(filePath, Buffer.from('PARTIAL_WAV_DATA'), opts);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    await assert.rejects(
      () => render(spec, { backendRegistry: reg, out: path.join(enospcDir, 'enospc.mp4'), audio, ...(ffmpegOpt ? { ffmpeg: ffmpegOpt } : {}) }),
      (err) => {
        assert.equal(err.code, 'INTERNAL_BUG', err.message);
        assert.equal(err.cause?.code, 'ENOSPC');
        return true;
      },
    );
  } finally {
    enospcMock.mock.restore();
  }
  assert.equal(seenEnospcPaths.length, 1, '测试前提：必须真实命中 .tmp.wav 写入注入路径');
  assert.deepEqual(await fs.readdir(enospcDir), [], 'ENOSPC 后输出目录不得残留 *.tmp* / *.wav / 产物');

  // 2) EEXIST 保护：遇到已存在同名路径时只向上抛错，不得误删既有文件
  const eexistDir = await tmp(t, 'bm-exp-pr36-p2-1-eexist-');
  const existingPaths = [];
  const eexistMock = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      await origWriteFile(filePath, Buffer.from('PREEXISTING_SENTINEL'), { mode: 0o600 });
      existingPaths.push(filePath);
      throw Object.assign(new Error('file already exists'), { code: 'EEXIST' });
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    const plan = compile(spec, { backendRegistry: reg }).plan;
    const sink = createOutputSink(plan, { out: path.join(eexistDir, 'eexist.mp4'), masteredAudio: audio, ...(ffmpegOpt ? { ffmpeg: ffmpegOpt } : {}) });
    await assert.rejects(
      () => sink.writePacket(extPacket(0, 16, 16), { plan, frame: 0 }),
      (err) => err?.code === 'EEXIST',
    );
    await sink.abort();
  } finally {
    eexistMock.mock.restore();
  }
  assert.equal(existingPaths.length, 1);
  assert.equal(await fs.readFile(existingPaths[0], 'utf8'), 'PREEXISTING_SENTINEL', 'EEXIST 不可误删已有文件');

  // 3) 写 .tmp.wav 在途遭遇并发 abort()（render 取消信号 + createOutputSink 竞态 abort）：均按预期拒收且目录零残留
  const abortRenderDir = await tmp(t, 'bm-exp-pr36-p2-1-abort-render-');
  const ac = new AbortController();
  const seenAbortRenderPaths = [];
  const abortRenderMock = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      seenAbortRenderPaths.push(filePath);
      await origWriteFile(filePath, data, opts);
      ac.abort(new Error('abort during wav write'));
      return;
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    await assert.rejects(
      () => render(spec, { backendRegistry: reg, out: path.join(abortRenderDir, 'aborted.mp4'), audio, signal: ac.signal, ...(ffmpegOpt ? { ffmpeg: ffmpegOpt } : {}) }),
      (err) => err.code === 'ABORTED',
    );
  } finally {
    abortRenderMock.mock.restore();
  }
  assert.equal(seenAbortRenderPaths.length, 1);
  assert.deepEqual(await fs.readdir(abortRenderDir), [], 'render 并发取消后输出目录不得残留 *.tmp* / *.wav / 产物');

  const abortRaceDir = await tmp(t, 'bm-exp-pr36-p2-1-abort-race-');
  let markInFlight;
  const inFlight = new Promise((resolve) => { markInFlight = resolve; });
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const raceMock = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      await origWriteFile(filePath, Buffer.from('PARTIAL_RACE_WAV'), opts);
      markInFlight();
      await writeGate;
      throw Object.assign(new Error('no space left on device during abort'), { code: 'ENOSPC' });
    }
    return origWriteFile(filePath, data, opts);
  });
  try {
    const plan = compile(spec, { backendRegistry: reg }).plan;
    const sink = createOutputSink(plan, { out: path.join(abortRaceDir, 'race.mp4'), masteredAudio: audio, ...(ffmpegOpt ? { ffmpeg: ffmpegOpt } : {}) });
    const pendingWrite = sink.writePacket(extPacket(0, 16, 16), { plan, frame: 0 });
    await inFlight;
    const abortDone = sink.abort(new Error('concurrent abort'));
    releaseWrite();
    await assert.rejects(() => pendingWrite, (err) => err?.code === 'ENOSPC');
    await abortDone;
  } finally {
    raceMock.mock.restore();
  }
  assert.deepEqual(await fs.readdir(abortRaceDir), [], '并发 abort + writeFile 抛错收敛后输出目录不得残留任何临时文件');

  // 5) microtask abort race：isClosed() 复核通过后、writePacket 的 await 恢复前 abort()，不得残留 .tmp.wav / 子进程
  const microDir = await tmp(t, 'bm-exp-pr36-p2-1-microtask-');
  let microSink = null;
  let microHit = 0;
  const microMock = t.mock.method(fs, 'writeFile', async (filePath, data, opts) => {
    const r = await origWriteFile(filePath, data, opts);
    if (typeof filePath === 'string' && filePath.endsWith('.tmp.wav')) {
      microHit += 1;
      // 两级 microtask：排在 writeAtomicTempAudio 恢复(isClosed 复核)之后、writePacket 恢复之前
      queueMicrotask(() => queueMicrotask(() => { void microSink.abort(new Error('microtask-boundary-abort')); }));
    }
    return r;
  });
  try {
    const plan = compile(spec, { backendRegistry: reg }).plan;
    microSink = createOutputSink(plan, { out: path.join(microDir, 'micro.mp4'), masteredAudio: audio, ...(ffmpegOpt ? { ffmpeg: ffmpegOpt } : {}) });
    await microSink.writePacket(extPacket(0, 16, 16), { plan, frame: 0 });
    await microSink.abort();
  } finally {
    microMock.mock.restore();
  }
  assert.equal(microHit, 1, '测试前提：必须命中 .tmp.wav 写入注入路径');
  assert.deepEqual(await fs.readdir(microDir), [], 'microtask 边界 abort 后输出目录不得残留 .tmp.wav / 产物');
});

test('EXP-PR36-P2-2 方式 B 缺帧在投递前即抛 VERIFY_INCOMPLETE_FRAMES，onPacket 与 sink 零回调且零残留', async (t) => {
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 3 },
    shots: [{ id: 's0', in: 0, out: 3, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = {
    async execute(plan) {
      const [w, h] = plan.output.size;
      return { mode: 'remote-partial', frames: [extPacket(0, w, h), extPacket(2, w, h)] };
    },
  };

  // 1) 直写 .raw 路径：抛 VERIFY_INCOMPLETE_FRAMES，onPacket 严格为 0 次，输出目录零残留
  const rawDir = await tmp(t, 'bm-exp-pr36-p2-2-raw-');
  const deliveredRaw = [];
  await assert.rejects(
    () => render(spec, {
      backendRegistry: reg,
      executor,
      out: path.join(rawDir, 'partial.raw'),
      onPacket: (pkt) => deliveredRaw.push(pkt.frame),
    }),
    (err) => {
      assert.equal(err.code, 'VERIFY_INCOMPLETE_FRAMES', err.message);
      assert.equal(err.path, '/frames');
      assert.equal(err.expected, 3);
      assert.equal(err.received, 2);
      assert.equal(err.httpStatus, 422);
      assert.equal(err.exitCode, 4);
      assert.match(err.message, /缺失 \[1\]/);
      return true;
    },
  );
  assert.equal(deliveredRaw.length, 0, `缺帧时不得提前触发 onPacket，实际收到 [${deliveredRaw.join(', ')}]`);
  assert.deepEqual(await fs.readdir(rawDir), [], '缺帧拒收后输出目录必须零文件残留');

  // 2) 带 muxFn 路径：验证 sink.writePacket / muxFn 与 onPacket 同样严格 0 次触发
  const muxDir = await tmp(t, 'bm-exp-pr36-p2-2-mux-');
  let muxCalls = 0;
  let onPacketCalls = 0;
  await assert.rejects(
    () => render(spec, {
      backendRegistry: reg,
      executor,
      out: path.join(muxDir, 'partial.bin'),
      muxFn: (pkt) => {
        muxCalls += 1;
        return pkt.pixels;
      },
      onPacket: () => {
        onPacketCalls += 1;
      },
    }),
    (err) => err.code === 'VERIFY_INCOMPLETE_FRAMES',
  );
  assert.equal(muxCalls, 0, '缺帧时不得提前触发 sink.writePacket / muxFn');
  assert.equal(onPacketCalls, 0, '缺帧时不得提前触发 onPacket');
  assert.deepEqual(await fs.readdir(muxDir), [], '缺帧拒收后输出目录必须零文件残留');
});

test('EXP-PR26-P2-1 标准 CompiledShotPlan 经 WebGPU SPI (openOffscreenHost) 贯通 compile -> preview -> render', async () => {
  const opened = [];
  let workDisposes = 0;
  let hostDisposes = 0;
  const openOffscreenHost = async ({ width, height, fps, shotPlan }) => {
    opened.push({ width, height, fps, module: shotPlan.module, colorRef: shotPlan.colorRef, hasEnv: Object.hasOwn(shotPlan, 'env') });
    const works = [];
    return {
      async load(modulePath) {
        const work = {
          modulePath,
          dispose: async () => { workDisposes += 1; },
        };
        works.push(work);
        return work;
      },
      async renderFrame(_work, frame) {
        const pixels = new Uint8Array(width * height * 4);
        for (let i = 0; i < pixels.length; i += 4) {
          pixels[i] = (20 + frame * 30) & 0xff;
          pixels[i + 1] = 110;
          pixels[i + 2] = 210;
          pixels[i + 3] = 255;
        }
        return pixels;
      },
      async dispose() {
        for (const w of works) await w.dispose?.();
        hostDisposes += 1;
      },
    };
  };

  const registry = createRenderBackendRegistry({
    builtins: false,
    backends: [createWebGpuRenderBackend({ openOffscreenHost })],
  });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 4 },
    shots: [{ id: 's0', in: 0, out: 4, backend: 'webgpu', module: 'films/demo/shot.mjs', colorRef: 'srgb' }],
  });

  const compiled = compile(spec, { backendRegistry: registry });
  assert.equal(compiled.ok, true);

  const prev = await preview(compiled.plan, { frames: 2, scale: 0.5, backendRegistry: registry });
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.frames.map((f) => f.frame), [0, 3]);
  for (const frame of prev.frames) {
    assert.equal(frame.width, 8);
    assert.equal(frame.height, 8);
    assert.equal(frame.colorSpace, 'srgb');
    assert.equal(frame.format, 'rgba8');
    assert.equal(frame.pixels[0], (20 + frame.frame * 30) & 0xff);
    assert.equal(frame.pixels[1], 110);
    assert.equal(frame.pixels[2], 210);
    assert.equal(frame.pixels[3], 255);
  }

  const rendered = await render(compiled.plan, { backendRegistry: registry, keepFrames: true });
  assert.equal(rendered.ok, true);
  assert.deepEqual(rendered.frames.map((f) => f.frame), [0, 1, 2, 3]);
  for (const frame of rendered.frames) {
    assert.equal(frame.width, 16);
    assert.equal(frame.height, 16);
    assert.equal(frame.colorSpace, 'srgb');
    assert.equal(frame.format, 'rgba8');
    assert.equal(frame.pixels[0], (20 + frame.frame * 30) & 0xff);
  }

  assert.equal(opened.length, 3, 'preview 2 帧 + render 1 镜头共打开宿主 3 次');
  assert.equal(opened[0].width, 8);
  assert.equal(opened[2].width, 16);
  assert.equal(opened[2].fps, 24);
  assert.equal(opened[2].module, 'films/demo/shot.mjs');
  assert.equal(opened[2].colorRef, 'srgb');
  assert.equal(opened[2].hasEnv, false, '未传 env 时 forwardShot 不应注入多余 env 字段');
  assert.equal(workDisposes, 3, '每次会话结束必须调用 work.dispose()');
  assert.equal(hostDisposes, 3, '每次会话结束必须调用 host.dispose()');
});

test('EXP-PR26-P2-2 帧摘要保留 colorSpace，且 diff 跨传递函数（srgb vs linear-rec709）按 IEC 61966-2-1 线性光校准比对', async () => {
  // 1) preview() 与 render()（含 keepFrames=true 与 false）帧摘要均保留 colorSpace
  const reg = createRenderBackendRegistry({
    builtins: false,
    backends: [
      makeSolidBackend('be_srgb', 'cpu', 'rgba8'),
      makeSolidBackend('be_lin', 'gpu', 'rgba16f'),
    ],
  });
  const spec = baseSpec({
    output: { size: [8, 8], fps: '24/1', frames: 4 },
    shots: [
      { id: 's0', in: 0, out: 2, backend: 'be_srgb', module: 'a.mjs', colorRef: 'srgb' },
      { id: 's1', in: 2, out: 4, backend: 'be_lin', module: 'b.mjs', colorRef: 'linear' },
    ],
  });
  const prev = await preview(spec, { frames: 2, scale: 1, backendRegistry: reg });
  assert.deepEqual(prev.frames.map((f) => f.colorSpace), ['srgb', 'linear-rec709']);

  const kept = await render(spec, { backendRegistry: reg, keepFrames: true });
  assert.deepEqual(kept.frames.map((f) => f.colorSpace), ['srgb', 'srgb', 'linear-rec709', 'linear-rec709']);

  const summaryOnly = await render(spec, { backendRegistry: reg, keepFrames: false });
  assert.deepEqual(summaryOnly.frames.map((f) => f.colorSpace), ['srgb', 'srgb', 'linear-rec709', 'linear-rec709']);

  // 2) 全填 0.5 的 gbrpf32le：srgb vs linear-rec709 在线性光下显著不同（0.214 vs 0.5），绝不可误判 identical
  const w = 8, h = 8, count = w * h;
  const halfSrgb = { frame: 0, width: w, height: h, colorSpace: 'srgb', format: 'gbrpf32le', pixels: new Float32Array(count * 3).fill(0.5) };
  const halfLin = { frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array(count * 3).fill(0.5) };
  const mismatch = diff({ frames: [halfSrgb] }, { frames: [halfLin] });
  assert.equal(mismatch.frames[0].identical, false);
  assert.ok(Number.isFinite(mismatch.frames[0].psnr) && mismatch.frames[0].psnr < Infinity, `期望有限 PSNR，实际 ${mismatch.frames[0].psnr}`);
  assert.deepEqual(mismatch.changedRanges, [{ start: 0, end: 0 }]);

  // 3) 光学等价：srgb 0.5 与 linear-rec709 srgbToLinear(0.5) 应高一致（psnr > 60, ssim > 0.99）
  const linVal = srgbToLinear(0.5);
  const eqLin = { frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'gbrpf32le', pixels: new Float32Array(count * 3).fill(linVal) };
  const opticalEq = diff({ frames: [halfSrgb] }, { frames: [eqLin] });
  assert.ok(opticalEq.frames[0].psnr > 60, `期望光学等价 PSNR > 60，实际 ${opticalEq.frames[0].psnr}`);
  assert.ok(opticalEq.frames[0].ssim > 0.99, `期望光学等价 SSIM > 0.99，实际 ${opticalEq.frames[0].ssim}`);

  // 4) 同空间同像素保持 identical: true, psnr: Infinity, ssim: 1
  const sameSrgb = diff({ frames: [halfSrgb] }, { frames: [{ ...halfSrgb, pixels: new Float32Array(halfSrgb.pixels) }] });
  assert.deepEqual(sameSrgb.frames[0], { frame: 0, psnr: Infinity, ssim: 1, identical: true });
  assert.deepEqual(sameSrgb.changedRanges, []);

  // 5) Alpha 通道绝不经 sRGB EOTF 转换（rgba8 srgb a=128 vs rgba16f linear a=128/255 仍高度一致）
  const srgbByte = 128;
  const linRgb = srgbToLinear(srgbByte / 255);
  const f16 = (v) => {
    const f32 = new Float32Array([v]);
    const bits = new Uint32Array(f32.buffer)[0];
    const sign = (bits >>> 16) & 0x8000;
    const exp = ((bits >>> 23) & 0xff) - 127 + 15;
    const man = (bits & 0x7fffff) >>> 13;
    return sign | (exp << 10) | man;
  };
  const pxRgba8 = new Uint8Array(count * 4).fill(srgbByte);
  const pxRgba16 = new Uint16Array(count * 4);
  for (let i = 0; i < count; i++) {
    const o = i * 4;
    pxRgba16[o] = f16(linRgb);
    pxRgba16[o + 1] = f16(linRgb);
    pxRgba16[o + 2] = f16(linRgb);
    pxRgba16[o + 3] = f16(srgbByte / 255);
  }
  const alphaPreserved = diff(
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels: pxRgba8 }] },
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'rgba16f', pixels: pxRgba16 }] },
  );
  assert.ok(alphaPreserved.frames[0].psnr > 60, `Alpha 不得走 EOTF，实际 PSNR=${alphaPreserved.frames[0].psnr}`);
  assert.ok(alphaPreserved.frames[0].ssim > 0.99, `Alpha 不得走 EOTF，实际 SSIM=${alphaPreserved.frames[0].ssim}`);

  // 6) 纯哈希回退分支：无 pixels、同 sha256、不同 colorSpace 绝不判 identical: true
  const hashOnlyDiff = diff(
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'srgb', format: 'gbrpf32le', sha256: 'abc123' }] },
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'gbrpf32le', sha256: 'abc123' }] },
  );
  assert.deepEqual(hashOnlyDiff.frames[0], { frame: 0, psnr: 0, ssim: 0, identical: false });
  assert.deepEqual(hashOnlyDiff.changedRanges, [{ start: 0, end: 0 }]);

  const hashOnlySame = diff(
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'gbrpf32le', sha256: 'abc123' }] },
    { frames: [{ frame: 0, width: w, height: h, colorSpace: 'linear-rec709', format: 'gbrpf32le', sha256: 'abc123' }] },
  );
  assert.deepEqual(hashOnlySame.frames[0], { frame: 0, psnr: Infinity, ssim: 1, identical: true });
});

test('EXP-PR36-P2-3 captureRun 失败时 onAbort 先于 deliveryChain 排空执行，快速解除背压并零 .tmp 残留', { timeout: 10000 }, async (t) => {
  // Part A：全平台直测 captureRun，在途 onOrderedPacket 阻塞在仅由 onAbort 唤醒的 Promise 上
  const reg = createRenderBackendRegistry({
    builtins: false,
    backends: [validateRenderBackend({
      id: 'page',
      deviceClass: 'cpu',
      async open(shot) {
        const [w, h] = shot.output.size;
        return {
          async renderFrame(frame) {
            if (frame === 1) {
              await new Promise((resolve) => setTimeout(resolve, 15));
              throw new Error('frame 1 boom while packet 0 blocked');
            }
            return extPacket(frame, w, h);
          },
          async close() {},
        };
      },
    })],
  });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const plan = compile(spec, { backendRegistry: reg }).plan;
  const order = [];
  const unblock = Promise.withResolvers();
  let packet0Settled = false;
  const concurrentExecutor = {
    async execute(execPlan, execOpts) {
      const shot = execPlan.shots[0];
      const session = await execOpts.backends.get(shot.backend).open({ ...shot, output: execPlan.output });
      try {
        await Promise.all([session.renderFrame(0), session.renderFrame(1)]);
      } finally {
        await session.close();
      }
    },
  };
  await assert.rejects(
    () => captureRun(plan, { backendRegistry: reg, executor: concurrentExecutor }, {
      onOrderedPacket: async (packet) => {
        if (packet.frame === 0) {
          order.push('packet0-enter');
          await unblock.promise;
          packet0Settled = true;
          order.push('packet0-settled');
        }
      },
      onAbort: async () => {
        order.push('onAbort');
        unblock.resolve();
      },
    }),
    /frame 1 boom while packet 0 blocked/,
  );
  assert.equal(packet0Settled, true, 'captureRun reject 返回前在途 onOrderedPacket 必须已落定');
  assert.deepEqual(order, ['packet0-enter', 'onAbort', 'packet0-settled']);

  // Part B：POSIX 端到端 render() + .mp4 背压假 FFmpeg 进程，验证 onAbort -> sink.abort 强杀挂起子进程并清理 .tmp
  if (process.platform !== 'win32') {
    const dir = await tmp(t, 'bm-exp-pr36-p2-3-backpressure-');
    const outDir = path.join(dir, 'out');
    await fs.mkdir(outDir, { recursive: true });
    const marker = path.join(dir, 'ffmpeg-self-exited.marker');
    const mockJs = path.join(dir, 'fake-stuck-ffmpeg.mjs');
    await fs.writeFile(mockJs, [
      'import fs from "node:fs";',
      'const args = process.argv.slice(2);',
      'if (args.includes("-encoders")) { process.stdout.write(" V....D libx264\\n A....D aac\\n"); process.exit(0); }',
      'fs.writeFileSync(args.at(-1), Buffer.from("PARTIAL_BACKPRESSURE_MP4"));',
      'process.stdin.pause();',
      `setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, "1"); process.exit(0); }, 30000);`,
    ].join('\n'));
    const fakeFfmpeg = path.join(dir, 'fake-stuck-ffmpeg.sh');
    await fs.writeFile(fakeFfmpeg, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });

    // 512x512 RGBA8 = 1 MiB >> 64 KiB OS pipe buffer，确保子进程不读 stdin 时 mux.write 真实阻塞在背压上
    const bpBackend = validateRenderBackend({
      id: 'page',
      deviceClass: 'cpu',
      async open(shot) {
        const [w, h] = shot.output.size;
        return {
          async renderFrame(frame) {
            if (frame === 1) {
              const deadline = performance.now() + 300;
              while (performance.now() < deadline) {
                const files = await fs.readdir(outDir);
                if (files.some((name) => name.endsWith('.tmp'))) break;
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
              throw new Error('frame 1 failed under ffmpeg backpressure');
            }
            return { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels: new Uint8Array(w * h * 4).fill(99) };
          },
          async close() {},
        };
      },
    });
    const bpReg = createRenderBackendRegistry({ builtins: false, backends: [bpBackend] });
    const bpSpec = baseSpec({
      output: { size: [512, 512], fps: '24/1', frames: 2 },
      shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
    });
    let frame1Failed = false;
    const bpExecutor = {
      async execute(execPlan, execOpts) {
        const shot = execPlan.shots[0];
        const session = await execOpts.backends.get(shot.backend).open({ ...shot, output: execPlan.output });
        try {
          await Promise.all([
            session.renderFrame(0),
            session.renderFrame(1).catch((err) => { frame1Failed = true; throw err; }),
          ]);
        } finally {
          await session.close();
        }
      },
    };
    await assert.rejects(
      () => render(bpSpec, {
        backendRegistry: bpReg,
        executor: bpExecutor,
        out: path.join(outDir, 'stuck.mp4'),
        ffmpeg: fakeFfmpeg,
      }),
      (err) => err.code === 'INTERNAL_BUG',
    );
    assert.equal(frame1Failed, true, '测试前提：帧 1 必须抛出失败');
    assert.equal(existsSync(marker), false, '背压挂起子进程须由 onAbort 强杀而非等待 30s 自行退出');
    assert.deepEqual(await fs.readdir(outDir), [], '背压失败收敛后输出目录不得残留 .tmp 或半成品产物');
  }
});

test('B0-4 输出帧分辨率与 plan.output.size 不匹配在 renderFrame 与外部 executor 两条路径均抛 INVALID_ARGUMENT', async () => {
  const wrongBackend = validateRenderBackend({
    id: 'wrong', deviceClass: 'cpu',
    async open() {
      return {
        async renderFrame(frame) { return extPacket(frame, 8, 8); },
        async close() {},
      };
    },
  });
  const wrongReg = createRenderBackendRegistry({ builtins: false, backends: [wrongBackend] });
  const specA = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'wrong', module: 'm.mjs', colorRef: 'srgb' }],
  });
  await assert.rejects(() => render(specA, { backendRegistry: wrongReg }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT', err.message);
    assert.equal(err.path, '/output/size');
    assert.match(err.message, /16x16/);
    return true;
  });

  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const specB = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const executor = { async execute() { return { frames: [extPacket(0, 8, 8), extPacket(1, 8, 8)] }; } };
  await assert.rejects(() => render(specB, { backendRegistry: reg, executor }), (err) => {
    assert.equal(err.code, 'INVALID_ARGUMENT', err.message);
    assert.equal(err.path, '/output/size');
    assert.match(err.message, /16x16/);
    return true;
  });
});

test('P2-Codex-4841003957 方式 B 批次第 0 帧尺寸正确、第 1 帧尺寸错误：整批预校验拒收且 onPacket 0 帧', async (t) => {
  const dir = await tmp(t, 'bm-r3-codex-4841003957-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 2 },
    shots: [{ id: 's0', in: 0, out: 2, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  // 外部执行器带回：第 0 帧尺寸正确 16x16，第 1 帧尺寸错误 8x8。
  const executor = { async execute() { return { frames: [extPacket(0, 16, 16), extPacket(1, 8, 8)] }; } };
  let onPacketCalls = 0;
  await assert.rejects(
    () => render(spec, {
      backendRegistry: reg,
      executor,
      out: path.join(dir, 'batch.raw'),
      onPacket: () => {
        onPacketCalls += 1;
      },
    }),
    (err) => {
      assert.equal(err.code, 'INVALID_ARGUMENT', err.message);
      assert.equal(err.path, '/output/size');
      assert.match(err.message, /16x16/);
      return true;
    },
  );
  assert.equal(onPacketCalls, 0, '第 1 帧尺寸不匹配时必须在任何投递/回调前整批拒收，onPacket 严格为 0 次');
  assert.deepEqual(await fs.readdir(dir), [], '尺寸预校验拒收后输出目录必须零文件残留');
});

// EXP-PR48-P2-2：既有用例只用 8x8 vs 16x16（宽高同时不符），删掉高度或宽度任一分支校验的变异都能存活；
// 这里用「宽对高错」「宽错高对」分别钉死 renderFrame 直送与外部执行器批量带回两条路径。
test('EXP-PR48-P2-2: 仅宽或仅高不符的帧（16x8 / 8x16）在两条路径同样整批拒收且 onPacket 0 帧', async (t) => {
  for (const [w, h] of [[16, 8], [8, 16]]) {
    const wrongBackend = validateRenderBackend({
      id: 'wrong', deviceClass: 'cpu',
      async open() {
        return {
          async renderFrame(frame) { return extPacket(frame, w, h); },
          async close() {},
        };
      },
    });
    const spec = baseSpec({
      output: { size: [16, 16], fps: '24/1', frames: 2 },
      shots: [{ id: 's0', in: 0, out: 2, backend: 'wrong', module: 'm.mjs', colorRef: 'srgb' }],
    });
    const refuses = (err) => {
      assert.equal(err.code, 'INVALID_ARGUMENT', `${w}x${h}: ${err.message}`);
      assert.equal(err.path, '/output/size');
      assert.match(err.message, /16x16/);
      return true;
    };
    await assert.rejects(
      () => render(spec, { backendRegistry: createRenderBackendRegistry({ builtins: false, backends: [wrongBackend] }) }),
      refuses,
    );

    const dir = await tmp(t, `bm-r3-p2-dim-${w}x${h}-`);
    const executor = { async execute() { return { frames: [extPacket(0, w, h), extPacket(1, w, h)] }; } };
    let onPacketCalls = 0;
    await assert.rejects(
      () => render(spec, {
        backendRegistry: createRenderBackendRegistry({ builtins: false, backends: [wrongBackend] }),
        executor,
        out: path.join(dir, 'batch.raw'),
        onPacket: () => { onPacketCalls += 1; },
      }),
      refuses,
    );
    assert.equal(onPacketCalls, 0, `${w}x${h}: 尺寸预校验拒收前不得投递任何帧`);
    assert.deepEqual(await fs.readdir(dir), [], `${w}x${h}: 拒收后输出目录必须零文件残留`);
  }
});

test('stream-sink writeAll 短写补全全部字节，写 0 字节显式抛错', async () => {
  const bytes = Buffer.from('abcdefghij');
  const calls = [];
  const written = [];
  const fh = {
    async write(buf, offset, length) {
      calls.push([offset, length]);
      const n = calls.length === 1 ? 3 : length;
      written.push(Buffer.from(buf.subarray(offset, offset + n)));
      return { bytesWritten: n };
    },
  };
  assert.equal(await writeAll(fh, bytes), bytes.byteLength);
  // EXP-PR48-P2-2：钉死每次续写的 (offset, length) 与实际落盘字节的拼接顺序——offset 恒 0 的变异会写出 abcabcdefgh。
  assert.deepEqual(calls, [[0, 10], [3, 7]]);
  assert.equal(Buffer.concat(written).toString('latin1'), 'abcdefghij', '短写补全后落盘内容必须逐字节等于原字节');

  const zeroFh = { async write() { return { bytesWritten: 0 }; } };
  await assert.rejects(() => writeAll(zeroFh, bytes), (err) => err.code === 'INVALID_ARGUMENT');
});

test('T1.4 captureRun 外部执行器透传 jobId/selectedFrames/onShardReady 与流式乱序重排原子 rename', async (t) => {
  const dir = await tmp(t, 'bm-t14-stream-ok-');
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 4 },
    shots: [{ id: 's0', in: 0, out: 4, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const plan = compile(spec, { backendRegistry: reg }).plan;
  const outFile = path.join(dir, 'stream.raw');

  // 1) 非流式 preview：验证透传 plan.jobId / selectedFrames，且 onShardReady 为 undefined
  const seenPreview = [];
  const prevExec = {
    async execute(execPlan, execOpts) {
      seenPreview.push({ planJobId: execPlan.jobId, optJobId: execOpts.jobId, selectedFrames: execOpts.selectedFrames, hasShardCb: execOpts.onShardReady !== undefined });
      const [w, h] = execPlan.output.size;
      return { frames: execOpts.selectedFrames.map((f) => extPacket(f, w, h)) };
    },
  };
  const prevRes = await preview(spec, { frames: 2, scale: 0.5, backendRegistry: reg, executor: prevExec, runId: 'run_t14_prev' });
  assert.equal(prevRes.ok, true);
  assert.deepEqual(seenPreview, [{ planJobId: 'run_t14_prev', optJobId: 'run_t14_prev', selectedFrames: [0, 3], hasShardCb: false }]);

  // 2) 流式模式：乱序分片 [2, 3] -> [0] -> [1] 经滑动窗口重排为 0,1,2,3；落盘期间仅存在 .part.<pid>.<rand>，完成后原子 rename
  const delivered = [];
  let sawPartDuringStream = false;
  let sawTargetDuringStream = false;
  const streamExec = {
    async execute(execPlan, execOpts) {
      assert.equal(execPlan.jobId, 'run_t14_stream');
      assert.equal(execOpts.jobId, 'run_t14_stream');
      assert.equal(execOpts.selectedFrames, null);
      assert.equal(typeof execOpts.onShardReady, 'function');
      const [w, h] = execPlan.output.size;
      // 先送提前帧 [2, 3]：游标仍在 0，不得提前投递
      await execOpts.onShardReady({ shardId: 's-late', frames: [extPacket(2, w, h), extPacket(3, w, h)] });
      assert.deepEqual(delivered, [], '帧 0 未到前不得提前投递提前帧');
      // 再送帧 0：仅推进帧 0，并写出 .part.<pid>.<rand> 临时文件而非最终目标
      await execOpts.onShardReady(extPacket(0, w, h));
      assert.deepEqual(delivered, [0]);
      const midFiles = await fs.readdir(dir);
      sawPartDuringStream = midFiles.some((name) => /^stream\.raw\.part\.\d+\.[0-9a-f]{8}$/.test(name));
      sawTargetDuringStream = midFiles.includes('stream.raw');
      // 最后送帧 1：窗口连续推进 1, 2, 3
      await execOpts.onShardReady([extPacket(1, w, h)]);
      assert.deepEqual(delivered, [0, 1, 2, 3]);
      return { mode: 'cluster-stream', frames: [0, 1, 2, 3] };
    },
  };
  const res = await captureRun(plan, {
    runId: 'run_t14_stream',
    backendRegistry: reg,
    executor: streamExec,
    streaming: true,
    out: outFile,
    onPacket: (pkt) => delivered.push(pkt.frame),
  });
  assert.equal(sawPartDuringStream, true, '流式写入期间应使用 <out>.part.<pid>.<rand> 临时文件');
  assert.equal(sawTargetDuringStream, false, '流式未完成前绝不能暴露最终目标文件');
  assert.equal(res.out, outFile);
  assert.deepEqual(res.frames.map((f) => f.frame), [0, 1, 2, 3]);
  assert.deepEqual(await fs.readdir(dir), ['stream.raw']);
  const bytes = await fs.readFile(outFile);
  assert.equal(bytes.byteLength, 4 * 16 * 16 * 4);
  for (let f = 0; f < 4; f++) {
    const slice = bytes.subarray(f * 1024, (f + 1) * 1024);
    assert.deepEqual([...slice], [...extPacket(f, 16, 16).pixels], `流式落盘帧 ${f} 字节顺序不符`);
  }
});

test('T1.4 流式模式中途中止、重复帧、缺帧与分片报错立即终止并删除 .part 临时文件', async (t) => {
  const reg = createRenderBackendRegistry({ builtins: false, backends: [makeSolidBackend('page')] });
  const spec = baseSpec({
    output: { size: [16, 16], fps: '24/1', frames: 3 },
    shots: [{ id: 's0', in: 0, out: 3, backend: 'page', module: 'm.mjs', colorRef: 'srgb' }],
  });
  const plan = compile(spec, { backendRegistry: reg }).plan;

  // 1) 中途 AbortController 取消：立刻删除 .part 临时文件，目标文件不存在
  const dirAbort = await tmp(t, 'bm-t14-abort-');
  const ac = new AbortController();
  await assert.rejects(
    () => captureRun(plan, {
      backendRegistry: reg,
      streaming: true,
      out: path.join(dirAbort, 'aborted.raw'),
      signal: ac.signal,
      executor: {
        async execute(execPlan, execOpts) {
          const [w, h] = execPlan.output.size;
          await execOpts.onShardReady([extPacket(0, w, h)]);
          assert.ok((await fs.readdir(dirAbort)).some((n) => n.includes('.part.')), '前提：已生成 .part 临时文件');
          ac.abort(new Error('mid-stream stop'));
          await execOpts.onShardReady([extPacket(1, w, h)]);
        },
      },
    }),
    /mid-stream stop/,
  );
  assert.deepEqual(await fs.readdir(dirAbort), [], '中途中止后不得残留任何 .part 或目标文件');

  // 2) 重复帧：抛 VERIFY_DUPLICATE_FRAME (422/4) 并立刻删除 .part
  const dirDup = await tmp(t, 'bm-t14-dup-');
  await assert.rejects(
    () => captureRun(plan, {
      backendRegistry: reg,
      streaming: true,
      out: path.join(dirDup, 'dup.raw'),
      executor: {
        async execute(execPlan, execOpts) {
          const [w, h] = execPlan.output.size;
          await execOpts.onShardReady([extPacket(0, w, h)]);
          await execOpts.onShardReady([extPacket(0, w, h)]);
        },
      },
    }),
    (err) => err.code === 'VERIFY_DUPLICATE_FRAME' && err.httpStatus === 422 && err.exitCode === 4,
  );
  assert.deepEqual(await fs.readdir(dirDup), [], '重复帧失败后不得残留任何 .part 文件');

  // 3) 乱序缺帧（只到 0 和 2，缺 1）：抛 VERIFY_INCOMPLETE_FRAMES (422/4) 并立刻删除 .part
  const dirMiss = await tmp(t, 'bm-t14-miss-');
  await assert.rejects(
    () => captureRun(plan, {
      backendRegistry: reg,
      streaming: true,
      out: path.join(dirMiss, 'miss.raw'),
      executor: {
        async execute(execPlan, execOpts) {
          const [w, h] = execPlan.output.size;
          await execOpts.onShardReady([extPacket(2, w, h), extPacket(0, w, h)]);
          return { frames: [0, 2] };
        },
      },
    }),
    (err) => err.code === 'VERIFY_INCOMPLETE_FRAMES' && err.httpStatus === 422 && err.exitCode === 4,
  );
  assert.deepEqual(await fs.readdir(dirMiss), [], '缺帧拒收后不得残留任何 .part 或目标文件');

  // 4) 中途分片执行器抛错：立刻删除 .part
  const dirErr = await tmp(t, 'bm-t14-err-');
  await assert.rejects(
    () => captureRun(plan, {
      backendRegistry: reg,
      streaming: true,
      out: path.join(dirErr, 'err.raw'),
      executor: {
        async execute(execPlan, execOpts) {
          const [w, h] = execPlan.output.size;
          await execOpts.onShardReady([extPacket(0, w, h)]);
          throw new Error('worker crashed mid-stream');
        },
      },
    }),
    /worker crashed mid-stream/,
  );
  assert.deepEqual(await fs.readdir(dirErr), [], '分片异常后不得残留任何 .part 文件');
});
