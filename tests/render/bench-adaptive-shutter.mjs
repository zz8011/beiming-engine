#!/usr/bin/env node
// 自适应快门子时刻运动模糊（P0-2）改前（固定满采样）vs 改后（自适应快门）真实浏览器耗时与像素一致性基准。
// 用法：node tests/render/bench-adaptive-shutter.mjs
import { performance } from 'node:perf_hooks';
import { openFilm, closeServer } from '../../engine/render/page.mjs';
import { bt709Yuv420ToRgb, captureGpuFrame, createAdaptiveShutterStats } from '../../engine/render/lib/yuv.mjs';

const FIX = 'tests/render/fixtures/adaptive-shutter';
const W = 640, H = 360, FPS = 24, SAMPLES = 8, SHUTTER = 0.5, WORK = 40;

const SCENARIOS = [
  { id: 'static', label: '静止镜头（Static）', query: `mode=static&dur=2&fps=${FPS}&work=${WORK}`, frames: 12 },
  { id: 'slow', label: '缓动镜头（Slow ~3.5px）', query: `mode=slow&dur=2&fps=${FPS}&work=${WORK}`, frames: 12 },
  { id: 'mixed', label: '混合镜头（静止+缓动+快动）', query: `mode=mixed&dur=2&fps=${FPS}&work=${WORK}`, frames: 48 },
  { id: 'light-jump', label: '静止+灯光跳变（守卫保满）', query: `mode=light-jump&dur=2&fps=${FPS}&work=${WORK}`, frames: 12 },
];

function diffMetrics(rgbA, rgbB) {
  let maxDiff = 0, sse = 0;
  for (let i = 0; i < rgbA.length; i++) {
    const d = Math.abs(rgbA[i] - rgbB[i]);
    if (d > maxDiff) maxDiff = d;
    sse += d * d;
  }
  const psnr = sse === 0 ? Infinity : 10 * Math.log10((255 * 255 * rgbA.length) / sse);
  return { maxDiff, psnr };
}

async function runOne(sc, adaptiveShutter) {
  const film = await openFilm(FIX, {
    w: W, h: H, query: sc.query, gpu: 'software-ok',
    angle: process.env.BEIMING_ANGLE || 'swiftshader', handleSignals: false,
  });
  try {
    // 预热 1 帧避免首次着色器编译抖动
    await captureGpuFrame(film, 0, { w: W, h: H, format: 'yuv420', samples: 1, fps: FPS, dur: 2 });
    await film.page.evaluate(() => { globalThis.__RENDER_CALLS__ = 0; });
    const stats = createAdaptiveShutterStats();
    const rgbs = [];
    const t0 = performance.now();
    for (let f = 0; f < sc.frames; f++) {
      const buf = await captureGpuFrame(film, f / FPS, {
        w: W, h: H, format: 'yuv420', samples: SAMPLES, shutter: SHUTTER, fps: FPS, dur: 2,
        adaptiveShutter, onShutterStats: s => stats.record(s),
      });
      if (f === 0 || f === Math.floor(sc.frames / 2) || f === sc.frames - 1) {
        rgbs.push(bt709Yuv420ToRgb(buf, W, H));
      }
    }
    const elapsedMs = performance.now() - t0;
    const renderCalls = await film.page.evaluate(() => globalThis.__RENDER_CALLS__);
    return { elapsedMs, renderCalls, stats: stats.summary(), rgbs };
  } finally {
    await film.close();
  }
}

try {
  const rows = [];
  for (const sc of SCENARIOS) {
    const before = await runOne(sc, false);
    const after = await runOne(sc, true);
    let maxDiff = 0, minPsnr = Infinity;
    for (let i = 0; i < before.rgbs.length; i++) {
      const d = diffMetrics(before.rgbs[i], after.rgbs[i]);
      if (d.maxDiff > maxDiff) maxDiff = d.maxDiff;
      if (d.psnr < minPsnr) minPsnr = d.psnr;
    }
    const speedupPct = ((before.elapsedMs - after.elapsedMs) / before.elapsedMs) * 100;
    rows.push({
      id: sc.id,
      label: sc.label,
      frames: sc.frames,
      beforeMs: +before.elapsedMs.toFixed(1),
      afterMs: +after.elapsedMs.toFixed(1),
      speedupPct: +speedupPct.toFixed(1),
      beforeCalls: before.renderCalls,
      afterCalls: after.renderCalls,
      savedCalls: before.renderCalls - after.renderCalls,
      maxRgbDiff: maxDiff,
      minPsnr: Number.isFinite(minPsnr) ? +minPsnr.toFixed(2) : 'Inf',
      stats: after.stats,
    });
  }
  console.log(JSON.stringify({ config: { w: W, h: H, fps: FPS, samples: SAMPLES, shutter: SHUTTER, workMeshes: WORK }, rows }, null, 2));
} finally {
  await closeServer();
}
