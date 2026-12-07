// AI 生成内容标识：无。
// P4-S2 film-verified 标杆短片与乱序分片 SHA-256 端到端验收引擎。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { compileFilmIR } from '../../core/kernel/film-ir.mjs';
import { createRenderBackendRegistry } from '../../core/kernel/spi.mjs';
import { createLocalExecutor } from '../../core/jobs/index.mjs';
import {
  SAMPLE_RATE,
  filmSampleCount,
  frameToSample,
  master,
  measureLoudness,
} from '../../packages/audio/index.mjs';
import { FILM_SPEC, TARGET } from '../../tools/verify/phase4-film-verified.mjs';

export { FILM_SPEC, TARGET };

const entryFile = fileURLToPath(import.meta.url);
// 对称拍点搜索半径（±240 samples = ±5 ms @ 48 kHz），远小于 12000 samples 拍点间距，
// 同时覆盖正向与负向拍点偏移，避免漏检提前或滞后拍点。
const BEAT_SEARCH_RADIUS = 240;
const METER_AGREEMENT_TOLERANCE = 1e-4;
const NON_FINITE_TAG = '__nonFinite';

function replaceNonFinite(_key, value) {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { [NON_FINITE_TAG]: Number.isNaN(value) ? 'NaN' : (value < 0 ? '-Infinity' : 'Infinity') };
  }
  return value;
}

function hashPixels(packet) {
  const { buffer, byteOffset, byteLength } = packet.pixels;
  return createHash('sha256').update(Buffer.from(buffer, byteOffset, byteLength)).digest('hex');
}

function isBlackFrame(packet) {
  const { pixels } = packet;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] !== 0 || pixels[i + 1] !== 0 || pixels[i + 2] !== 0) return false;
  }
  return true;
}

function clonePacket(packet) {
  return {
    frame: packet.frame,
    width: packet.width,
    height: packet.height,
    colorSpace: packet.colorSpace,
    format: packet.format,
    pixels: new Uint8Array(packet.pixels),
  };
}

export function createP4VerifyBackend(opts = {}) {
  const { onFrame, sabotageFrame = -1, opaqueBlackFrame = -1, shotMicrotaskYields = null } = opts;
  return {
    id: 'p4-verify',
    deviceClass: 'cpu',
    capabilities: { aov: [] },
    async open(shotPlan) {
      const seed = shotPlan.seed ?? 0;
      const shotId = shotPlan.id ?? 'shot';
      const yieldSteps = shotMicrotaskYields?.[shotId] ?? 0;
      return {
        async renderFrame(frame) {
          // 仅改变并发分片调度顺序以触发真实乱序执行，绝不参与像素计算。
          for (let step = 0; step < yieldSteps; step += 1) {
            await Promise.resolve();
          }
          const [w, h] = shotPlan.output?.size ?? [64, 36];
          const pixels = new Uint8Array(w * h * 4);
          const base = frame * 7 + seed;
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const i = (y * w + x) * 4;
              pixels[i + 0] = ((base + x * 3 + y * 5) % 251) + 4;
              pixels[i + 1] = ((base + x * 5 + y * 3) % 241) + 8;
              pixels[i + 2] = ((base + x * 7 + y * 11) % 239) + 6;
              pixels[i + 3] = 255;
            }
          }
          if (frame === sabotageFrame) {
            pixels.fill(0);
          }
          // 不透明纯黑：RGB 全 0 但 alpha 保持 255，用于验证黑帧检测只看 RGB 三通道。
          if (frame === opaqueBlackFrame) {
            for (let i = 0; i < pixels.length; i += 4) {
              pixels[i + 0] = 0;
              pixels[i + 1] = 0;
              pixels[i + 2] = 0;
              pixels[i + 3] = 255;
            }
          }
          const packet = { frame, width: w, height: h, colorSpace: 'srgb', format: 'rgba8', pixels };
          if (onFrame) onFrame(shotId, clonePacket(packet));
          return packet;
        },
        async close() {},
      };
    },
  };
}

async function tmpDir(prefix = 'bm-p4-verify-') {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

// 起点达峰（i = 0 处 cos(0) = 1、exp(0) = 1，幅度 0.8 >> 背景 0.15）的指数衰减瞬态脉冲。
// 零相位限幅器在峰点周围 ±(L/2) = ±24 采样点内增益恒定，因此母带后脉冲峰值严格保持在起点 i = 0。
function audioBurst(sampleRate, length = 96, freq = 2000, amplitude = 0.8) {
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const decay = 8;
  for (let i = 0; i < length; i += 1) {
    const env = Math.exp(-i / decay);
    const sample = amplitude * env * Math.cos((2 * Math.PI * freq * i) / sampleRate);
    left[i] = sample;
    right[i] = sample;
  }
  return { left, right };
}

function fillBackground(left, right, sampleRate, amplitude = 0.15, freq = 440) {
  for (let i = 0; i < left.length; i += 1) {
    const sample = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate);
    left[i] = sample;
    right[i] = sample;
  }
}

function scaleStereo(left, right, factor) {
  const outL = new Float32Array(left.length);
  const outR = new Float32Array(right.length);
  for (let i = 0; i < left.length; i += 1) {
    outL[i] = left[i] * factor;
    outR[i] = right[i] * factor;
  }
  return { left: outL, right: outR };
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function buildReport(options = {}) {
  const {
    outDir: explicitOutDir,
    spec = FILM_SPEC,
    sabotage = null,
    keepArtifacts = false,
    verbose = false,
  } = options;

  if (TARGET.sampleRate !== SAMPLE_RATE) {
    throw new Error(`采样率口径不一致：TARGET=${TARGET.sampleRate} vs packages/audio=${SAMPLE_RATE}`);
  }

  const autoTemp = !explicitOutDir;
  const outDir = explicitOutDir ?? await tmpDir();
  const log = verbose ? (...args) => console.error(...args) : () => {};

  try {
    await fs.mkdir(outDir, { recursive: true });

    const compileRegistry = createRenderBackendRegistry({
      builtins: false,
      backends: [createP4VerifyBackend()],
    });
    let compiled = compileFilmIR(spec, { backends: compileRegistry });
    // 负向自检：模拟 FilmIR 采样点口径与时间轴不一致，验证 Fail-Closed。
    if (sabotage?.audioTotalSamples !== undefined) {
      compiled = { ...compiled, audioPlan: { ...compiled.audioPlan, totalSamples: sabotage.audioTotalSamples } };
    }

    const quietLogger = verbose
      ? undefined
      : {
        boundary() {},
        error(err) { console.error(err); },
      };

    async function renderRun(name, concurrency, runOpts = {}) {
      const packetMap = new Map();
      const renderOrder = [];
      const backend = createP4VerifyBackend({
        sabotageFrame: runOpts.sabotageFrame ?? -1,
        opaqueBlackFrame: runOpts.opaqueBlackFrame ?? -1,
        shotMicrotaskYields: runOpts.shotMicrotaskYields ?? null,
        onFrame: (_, packet) => {
          renderOrder.push(packet.frame);
          packetMap.set(packet.frame, packet);
        },
      });
      const backends = createRenderBackendRegistry({ builtins: false, backends: [backend] });
      const runDir = path.join(outDir, name);
      await fs.mkdir(runDir, { recursive: true });
      const executor = createLocalExecutor({ backends, concurrency, logger: quietLogger });
      const result = await executor.execute(compiled, { outDir: runDir, jobId: `p4-${name}-${randomUUID()}` });
      const frames = result.frames.map((f) => {
        const packet = packetMap.get(f.frame);
        const independentHash = hashPixels(packet);
        if (independentHash !== f.hash) {
          throw new Error(`帧 ${f.frame} 的 LocalExecutor 哈希与独立 SHA-256 不一致`);
        }
        return { shotId: f.shotId, frame: f.frame, hash: independentHash };
      });
      return { frames, packetMap, renderOrder };
    }

    // 乱序分片：给较早镜头增加确定的微任务让步，强制后段分片在并发 2 下交错/先于前段执行。
    const parallelYields = {};
    compiled.shots.forEach((shot, idx) => {
      parallelYields[shot.id] = Math.max(0, (compiled.shots.length - 1 - idx) * 2);
    });

    const serialRun = await renderRun('serial', 1, {
      sabotageFrame: sabotage?.pixelFrame ?? -1,
      opaqueBlackFrame: sabotage?.opaqueBlackFrame ?? -1,
    });
    const parallelRun = await renderRun('parallel', Math.max(2, compiled.shots.length), {
      opaqueBlackFrame: sabotage?.opaqueBlackFrame ?? -1,
      shotMicrotaskYields: parallelYields,
    });

    const byFrame = (frames) => {
      const map = new Map();
      for (const entry of frames) map.set(entry.frame, entry.hash);
      return map;
    };
    const serialMap = byFrame(serialRun.frames);
    const parallelMap = byFrame(parallelRun.frames);

    const frameSha256 = [];
    let pixelConsistent = true;
    let blackFrames = 0;
    const pixelMismatches = [];

    for (let frame = 0; frame < compiled.output.frames; frame += 1) {
      const sHash = serialMap.get(frame);
      const pHash = parallelMap.get(frame);
      const consistent = sHash === pHash && sHash !== undefined;
      if (!consistent) {
        pixelConsistent = false;
        pixelMismatches.push({ frame, serial: sHash, parallel: pHash });
      }
      frameSha256.push({ frame, sha256: sHash ?? null });

      const packet = serialRun.packetMap.get(frame);
      if (packet && isBlackFrame(packet)) blackFrames += 1;
    }

    const outOfOrderVerified = compiled.shots.length > 1
      ? !arraysEqual(serialRun.renderOrder, parallelRun.renderOrder)
      : true;
    const uniqueFrameHashes = new Set(frameSha256.map((f) => f.sha256).filter(Boolean)).size;

    const totalSamples = filmSampleCount(compiled.output.frames, compiled.output.fps, SAMPLE_RATE);
    if (compiled.audioPlan?.totalSamples !== undefined && Number(compiled.audioPlan.totalSamples) !== totalSamples) {
      throw new Error(`总采样点数口径不一致：FilmIR=${compiled.audioPlan.totalSamples} vs timeline=${totalSamples}`);
    }

    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);

    fillBackground(left, right, SAMPLE_RATE, 0.15, 440);

    const burst = audioBurst(SAMPLE_RATE, 96, 2000, 0.8);

    const eventBeats = [];
    for (const event of compiled.events) {
      if (!event.audio) continue;
      const sample = frameToSample(event.frame, event.sub, compiled.output.fps, SAMPLE_RATE);
      if (event.sampleIndex !== undefined && Number(event.sampleIndex) !== sample) {
        throw new Error(`事件 ${event.id} 采样点口径不一致：FilmIR=${event.sampleIndex} vs timeline=${sample}`);
      }
      let offset = 0;
      if (sabotage?.beatEventId !== undefined && sabotage.beatEventId === event.id) {
        offset = sabotage.beatOffsetSamples ?? 5;
      }
      const start = sample + offset;
      eventBeats.push({ id: event.id, frame: event.frame, expectedSample: sample, actualStart: start });
      for (let i = 0; i < burst.left.length; i += 1) {
        const pos = start + i;
        if (pos >= 0 && pos < totalSamples) {
          left[pos] += burst.left[i];
          right[pos] += burst.right[i];
        }
      }
    }

    const mastered = master(
      { left, right },
      { loudness: TARGET.loudness, truePeak: TARGET.truePeak, sampleRate: SAMPLE_RATE },
    );

    let deliveredLeft = mastered.left;
    let deliveredRight = mastered.right;
    let audioGainSabotaged = false;

    if (sabotage?.loudness !== undefined) {
      const deltaDb = sabotage.loudness - mastered.integrated;
      const scaled = scaleStereo(deliveredLeft, deliveredRight, 10 ** (deltaDb / 20));
      deliveredLeft = scaled.left;
      deliveredRight = scaled.right;
      audioGainSabotaged = true;
    }

    if (sabotage?.truePeakBoostDb !== undefined) {
      const scaled = scaleStereo(deliveredLeft, deliveredRight, 10 ** (sabotage.truePeakBoostDb / 20));
      deliveredLeft = scaled.left;
      deliveredRight = scaled.right;
      audioGainSabotaged = true;
    }

    // 对最终交付 PCM 做独立的 BS.1770-4 积分响度与 4× 多相 FIR 真峰值复测，不盲信元数据。
    const independentMeter = measureLoudness(deliveredLeft, deliveredRight, { sampleRate: SAMPLE_RATE });
    const outputLufs = independentMeter.integrated;
    const outputDbTP = independentMeter.truePeak;
    const meterConsistent = audioGainSabotaged || (
      Math.abs(outputLufs - mastered.integrated) <= METER_AGREEMENT_TOLERANCE &&
      Math.abs(outputDbTP - mastered.truePeak) <= METER_AGREEMENT_TOLERANCE
    );

    // 真实物理延迟模型（实证依据：packages/audio/master.mjs & packages/audio/bs1770.mjs）：
    //   1) master.mjs 的 limiterGain() 对每个采样点 i 取中心对称窗口 [i-L, i+L] 的最小值，
    //      再做中心对称半径 L/2 的滑动平均，并在 render() 中逐点相乘 out[i] = in[i] * pre * gain[i]；
    //      这是严格零相位处理，信号路径延迟恒为 0 samples（绝不引入 +LOOKAHEAD 延迟）。
    //   2) bs1770.mjs 的 4× 多相 FIR 仅存在于真峰值计量路径，不串联在音频输出信号路径上。
    // 因此母带输出中每个拍点脉冲的峰值期望位置严格为 eventSample（expectedDelay = 0）。
    const expectedDelay = 0;
    const beatErrors = [];
    for (const beat of eventBeats) {
      const expected = beat.expectedSample + expectedDelay;
      const searchStart = Math.max(0, expected - BEAT_SEARCH_RADIUS);
      const searchEnd = Math.min(deliveredLeft.length, expected + BEAT_SEARCH_RADIUS + 1);
      let peakIndex = expected;
      let peakValue = -1;
      for (let i = searchStart; i < searchEnd; i += 1) {
        const v = Math.abs(deliveredLeft[i]) + Math.abs(deliveredRight[i]);
        if (v > peakValue) {
          peakValue = v;
          peakIndex = i;
        }
      }
      beatErrors.push({
        id: beat.id,
        frame: beat.frame,
        expectedSample: expected,
        peakSample: peakIndex,
        errorSamples: peakIndex - expected,
      });
    }
    const maxBeatError = beatErrors.reduce((max, b) => Math.max(max, Math.abs(b.errorSamples)), 0);

    const pass =
      pixelConsistent &&
      outOfOrderVerified &&
      uniqueFrameHashes === compiled.output.frames &&
      blackFrames === 0 &&
      meterConsistent &&
      Number.isFinite(outputLufs) &&
      outputLufs >= TARGET.loudness - TARGET.loudnessTolerance &&
      outputLufs <= TARGET.loudness + TARGET.loudnessTolerance &&
      Number.isFinite(outputDbTP) &&
      outputDbTP <= TARGET.truePeak &&
      maxBeatError < TARGET.beatErrorSamples;

    const report = {
      id: compiled.id,
      lockHash: compiled.lockHash,
      output: compiled.output,
      pass,
      exitCode: pass ? 0 : 1,
      pixels: {
        consistent: pixelConsistent,
        outOfOrderVerified,
        uniqueFrameHashes,
        serialRenderOrder: serialRun.renderOrder,
        parallelRenderOrder: parallelRun.renderOrder,
        mismatches: pixelMismatches,
        frames: frameSha256,
      },
      video: {
        blackFrames,
      },
      audio: {
        outputLufs,
        outputDbTP,
        masterIntegratedLufs: mastered.integrated,
        masterTruePeakDbTP: mastered.truePeak,
        meterConsistent,
        expectedDelaySamples: expectedDelay,
        sampleRate: SAMPLE_RATE,
        beats: beatErrors,
        maxBeatErrorSamples: maxBeatError,
      },
    };

    const reportPath = path.join(outDir, 'p4-film-verified-report.json');
    await fs.writeFile(reportPath, JSON.stringify(report, null, 2));

    log(`P4-S2 report written to ${reportPath}`);
    log(`  pixelConsistent=${pixelConsistent} outOfOrder=${outOfOrderVerified} blackFrames=${blackFrames} LUFS=${outputLufs} dBTP=${outputDbTP} maxBeatError=${maxBeatError}`);

    return report;
  } finally {
    if (autoTemp && !keepArtifacts) {
      await fs.rm(outDir, { recursive: true, force: true });
    }
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv = process.argv.slice(2)) {
  if (argv.includes('--rpc')) {
    const raw = (await readStdin()).trim();
    const options = raw ? JSON.parse(raw) : {};
    const report = await buildReport(options);
    process.stdout.write(`${JSON.stringify(report, replaceNonFinite)}\n`);
    return report.exitCode;
  }
  const help = argv.includes('--help') || argv.includes('-h');
  if (help) {
    console.log('Usage: node tools/verify/phase4-film-verified.mjs [--out-dir <dir>] [--keep-artifacts] [--verbose]');
    console.log('Exit codes: 0 pass, 1 fail');
    return 0;
  }
  const outDirIdx = argv.indexOf('--out-dir');
  let outDir;
  if (outDirIdx >= 0) {
    const value = argv[outDirIdx + 1];
    if (value === undefined || value === '' || value.startsWith('-')) {
      console.error('Error: --out-dir 需要一个非空且不以 "-" 开头的路径参数');
      return 1;
    }
    outDir = value;
  }
  const keepArtifacts = argv.includes('--keep-artifacts');
  const verbose = argv.includes('--verbose');
  const report = await buildReport({ outDir, keepArtifacts, verbose });
  console.log(JSON.stringify(report, null, 2));
  return report.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(entryFile)) {
  runCli().then((code) => { process.exitCode = code; }, (err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
