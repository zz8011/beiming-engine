// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 主干核心渲染链路的真 FFmpeg 端到端活检用例：正测 / ownsTmp / 仅缺 ffprobe / 半途出错 / 自定义 ffprobe 与 FFMPEG、FFPROBE 透传，
// 走真实 FilmIR → compileFilmIR → captureRun + createOutputSink → createCompositor → Mie Bloom → Halation → AgX-MHC → FFmpeg H.264 → PNG 抽帧活检。
// 文件名故意不带 .test：run-tests.mjs 只认 *.test.mjs，而 unit-matrix（Node 22）与 windows-paths (tests-other) 按「全集不重不漏」会跑到每个 *.test.mjs
// 且不装 FFmpeg。这里每条用例都要真 ffmpeg + ffprobe + H.264 编码器，缺了就断言失败，不写任何 skip；
// 由 .github/workflows/ci.yml 的 render (tests-rest-b) 显式 node --test，并用 tests/ci/blender-skips.mjs 读回 TAP 判零跳过。
//   node --test tests/qa/live-render-biopsy.live.mjs
// 不依赖系统 FFmpeg 的负样本在 tests/tools/live-render-biopsy.test.mjs。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { ffmpegBins } from '../../core/foundation/config.mjs';
import {
  EXIT_CODE,
  REQUIRED_FRAMES,
  createBiopsyBackend,
  runLiveRenderBiopsy,
} from './live-render-biopsy.mjs';

function resolveExecutable(name, env = process.env) {
  if (path.isAbsolute(name)) {
    try { return fs.statSync(name).isFile() ? name : null; } catch { return null; }
  }
  const pathVal = env.PATH ?? env.Path ?? '';
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* ignore */ }
    }
  }
  return null;
}

// 每条用例入口现调，结果不缓存：缺工具是断言失败而不是 skip
function requireMediaTools(env = process.env) {
  const bins = ffmpegBins(env);
  const ffmpeg = resolveExecutable(bins.ffmpeg, env);
  const ffprobe = resolveExecutable(bins.ffprobe, env);
  assert.ok(ffmpeg && ffprobe, `本文件只认系统 ffmpeg 与 ffprobe（缺了就失败，不跳过）：ffmpeg=${bins.ffmpeg} ffprobe=${bins.ffprobe}`);
  const a = spawnSync(ffmpeg, ['-version'], { env, stdio: 'ignore', windowsHide: true });
  const b = spawnSync(ffprobe, ['-version'], { env, stdio: 'ignore', windowsHide: true });
  assert.ok(!a.error && a.status === 0, `ffmpeg 不可执行：${ffmpeg}`);
  assert.ok(!b.error && b.status === 0, `ffprobe 不可执行：${ffprobe}`);
  const encoders = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { env, encoding: 'utf8', windowsHide: true });
  assert.ok(!encoders.error && encoders.status === 0 && /^\s*V\S+\s+(?:libx264|libopenh264)\b/m.test(encoders.stdout ?? ''), `ffmpeg 缺 H.264 编码器：${ffmpeg}`);
  return { ffmpeg, ffprobe };
}

function makeTmp(t, prefix = 'bm-biopsy-live-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 5, baseDelayMs: 25 }));
  return dir;
}

test('正测：真实 4 帧渲染链路（compileFilmIR + AgX + Mie/Halation + FFmpeg H.264 + PNG 抽帧活检）全绿', async (t) => {
  requireMediaTools();
  const outDir = path.join(makeTmp(t), 'run');
  const reportPath = path.join(path.dirname(outDir), 'report.json');
  const res = await runLiveRenderBiopsy({ outDir, reportPath, size: [64, 64] });
  assert.equal(res.exitCode, EXIT_CODE.OK, res.error ?? 'expected PASS');
  assert.equal(res.ok, true);
  assert.equal(res.ephemeral, false);
  assert.equal(res.renderedFrames, REQUIRED_FRAMES);
  assert.equal(res.checksSkipped, 0);
  assert.ok(res.checksPassed === res.checksTotal && res.checksTotal >= 8);
  assert.ok(fs.existsSync(res.mp4Path) && fs.statSync(res.mp4Path).size > 0);
  assert.equal(res.frames.length, REQUIRED_FRAMES);
  for (const f of res.frames) {
    assert.ok(fs.existsSync(f.path) && f.bytes > 0);
    assert.equal(f.width, 64);
    assert.equal(f.height, 64);
    assert.ok(f.lumaMean > 0.02 && f.lumaMean < 0.96, `mean=${f.lumaMean}`);
    assert.ok(f.lumaStddev >= 0.015, `stddev=${f.lumaStddev}`);
    assert.equal(f.healthPass, true);
  }
  assert.ok(res.diffs.length >= 4);
  for (const d of res.diffs) {
    assert.ok(d.meanAbsDiff > 0.001 && d.changedRatio > 0, `frame ${d.from}->${d.to} 应有真实动态变化`);
  }
  const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(saved.schema, 'beiming.live-render-biopsy/v1');
  assert.equal(saved.ok, true);
  assert.equal(saved.runId, res.runId);
  console.log(`BIOPSY_POSITIVE_OK frames=${res.renderedFrames} mean=${res.frames[0].lumaMean.toFixed(4)} std=${res.frames[0].lumaStddev.toFixed(4)} diff01=${res.diffs[0].meanAbsDiff.toFixed(4)} checks=${res.checksPassed}/${res.checksTotal}`);
});

test('正测：ownsTmp 模式不暴露已删除临时目录路径且先清陈旧 reportPath', async (t) => {
  requireMediaTools();
  const root = makeTmp(t);
  const reportPath = path.join(root, 'ephemeral-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const res = await runLiveRenderBiopsy({ reportPath, size: [64, 64] });
  assert.equal(res.exitCode, EXIT_CODE.OK, res.error ?? 'expected PASS');
  assert.equal(res.ephemeral, true);
  assert.equal(res.mp4Path, null);
  assert.equal(res.frames.length, REQUIRED_FRAMES);
  assert.ok(res.frames.every((f) => f.path === null), 'ownsTmp 清理后不得泄露临时帧路径');
  const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(saved.runId, res.runId);
  assert.equal(saved.ephemeral, true);
});

test('负样本 ③ 缺运行环境（真 ffmpeg 在场）：仅缺 ffprobe 必在预检拦下 exit 3，不得进入渲染或落盘后退回 exit 1（M5 击杀）', async (t) => {
  const { ffmpeg } = requireMediaTools();
  const root = makeTmp(t);
  const reportPath = path.join(root, 'stale-report.json');
  const outDir = path.join(root, 'out-probe');
  const missingFfprobe = path.join(root, 'nonexistent-ffprobe');
  const rendered = [];
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const res = await runLiveRenderBiopsy({
    outDir, reportPath, ffmpegBin: ffmpeg, ffprobeBin: missingFfprobe,
    backendFactory: (opts) => createBiopsyBackend({ ...opts, onFrame: (frame) => rendered.push(frame) }),
  });
  assert.equal(res.exitCode, EXIT_CODE.ENV, `预期 exit 3，实际 ${res.exitCode} err=${res.error}`);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ENV_MISSING', '仅缺 ffprobe 必须在预检拦下，不得放行到渲染或落盘复测后退回 exit 1');
  assert.equal(res.error, `缺少可用的 ffprobe（-version 预检未通过）：${missingFfprobe}`);
  assert.deepEqual(rendered, [], '不得进入渲染');
  assert.equal(fs.existsSync(outDir), false, '预检拦下后不得创建输出目录');
  assert.equal(fs.existsSync(reportPath), false, '预检缺环境失败必须删除陈旧 reportPath（pitfall-339-02）');
});

test('负样本 ⑦ 半途出错：渲染第 2 帧抛错必 exit 1 并清理本轮半成品', async (t) => {
  requireMediaTools();
  const root = makeTmp(t);
  const outDir = path.join(root, 'crash');
  const reportPath = path.join(root, 'crash-report.json');
  const res = await runLiveRenderBiopsy({
    outDir,
    reportPath,
    size: [64, 64],
    backendFactory: (opts) => createBiopsyBackend({
      ...opts,
      onFrame: (frame) => {
        if (frame === 2) throw new Error('模拟第 2 帧渲染中断');
      },
    }),
  });
  assert.equal(res.exitCode, EXIT_CODE.FAIL);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'biopsy.mid-run-error');
  assert.equal(fs.existsSync(path.join(outDir, 'biopsy.mp4')), false, '半途出错不得遗留半成品视频');
  assert.equal(fs.existsSync(path.join(outDir, 'frames')), false, '半途出错不得遗留半成品帧目录');
  const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(saved.ok, false);
});

test('自定义 ffprobeBin 与 FFMPEG/FFPROBE env：空 PATH 下仍透传给 output sink 并完成落盘复测', async (t) => {
  const { ffmpeg: realFfmpeg, ffprobe: realFfprobe } = requireMediaTools();
  const root = makeTmp(t);
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(emptyPathDir, { recursive: true });
  const sentinel = path.join(root, 'ffprobe-calls.log');

  let customFfprobe = realFfprobe;
  if (process.platform !== 'win32') {
    const wrapper = path.join(root, 'custom-ffprobe');
    fs.writeFileSync(wrapper, '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$BIOPSY_FFPROBE_LOG"\nexec "$BIOPSY_REAL_FFPROBE" "$@"\n', { mode: 0o755 });
    customFfprobe = wrapper;
  }

  const prevPath = process.env.PATH;
  const prevLog = process.env.BIOPSY_FFPROBE_LOG;
  const prevReal = process.env.BIOPSY_REAL_FFPROBE;
  const env = {
    ...process.env,
    PATH: emptyPathDir,
    FFMPEG: realFfmpeg,
    FFPROBE: customFfprobe,
    BIOPSY_FFPROBE_LOG: sentinel,
    BIOPSY_REAL_FFPROBE: realFfprobe,
  };
  process.env.PATH = emptyPathDir;
  process.env.BIOPSY_FFPROBE_LOG = sentinel;
  process.env.BIOPSY_REAL_FFPROBE = realFfprobe;
  try {
    // 不传 ffmpegBin / ffprobeBin，直接验证 ffmpegBins(env) 解析与透传
    const res = await runLiveRenderBiopsy({ outDir: path.join(root, 'run-env'), size: [64, 64], env });
    assert.equal(res.exitCode, EXIT_CODE.OK, res.error ?? 'FFMPEG/FFPROBE env 应成功完成落盘校验');
    assert.equal(res.ok, true);
    assert.equal(res.renderedFrames, REQUIRED_FRAMES);
    assert.equal(res.checksSkipped, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(sentinel), true, 'output sink 必须实际调用 ffmpegBins(env) 解析出的 ffprobe');
      assert.match(fs.readFileSync(sentinel, 'utf8'), /-count_frames/);
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevLog === undefined) delete process.env.BIOPSY_FFPROBE_LOG; else process.env.BIOPSY_FFPROBE_LOG = prevLog;
    if (prevReal === undefined) delete process.env.BIOPSY_REAL_FFPROBE; else process.env.BIOPSY_REAL_FFPROBE = prevReal;
  }
});
