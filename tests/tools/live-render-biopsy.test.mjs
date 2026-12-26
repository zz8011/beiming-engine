// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 主干核心渲染链路 4 帧实渲真图业务活检门禁单测：
// 正测跑真实 FilmIR → render() → createCompositor → Mie Bloom → Halation → AgX → FFmpeg H.264 → PNG 抽帧活检；
// 负测覆盖北冥门禁全部 7 类负样本：①缺产物 ②测试全跳过 ③缺运行环境 ④上次结果残留（阶段间/阶段内）
// ⑤仅参考项可用 ⑥不可读/损坏/退化/静止输入 ⑦半途出错。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import {
  EXIT_CODE,
  REQUIRED_FRAMES,
  createBiopsyBackend,
  evaluateBiopsyArtifacts,
  runLiveRenderBiopsy,
} from '../qa/live-render-biopsy.mjs';

const hasFfmpeg = (() => {
  const a = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true });
  const b = spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true });
  return !a.error && a.status === 0 && !b.error && b.status === 0;
})();

function makeTmp(t, prefix = 'bm-biopsy-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 5, baseDelayMs: 25 }));
  return dir;
}

function makeRichPng(w, h, offset = 0) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4;
    const v = 30 + (((x + offset * 7) * 3 + y * 2) % 190);
    data[o] = v;
    data[o + 1] = Math.min(235, v + 20);
    data[o + 2] = Math.max(25, 220 - v);
    data[o + 3] = 255;
  }
  return encodePng({ width: w, height: h, data, channels: 4 });
}

function seedValidArtifacts(dir, { w = 64, h = 64, runId = 'run_ok', staticFrames = false } = {}) {
  const framesDir = path.join(dir, 'frames');
  fs.mkdirSync(framesDir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'biopsy.mp4'), Buffer.from('ftyp-placeholder'));
  fs.writeFileSync(path.join(dir, 'biopsy-manifest.json'), JSON.stringify({ runId, role: 'candidate', width: w, height: h, frames: REQUIRED_FRAMES }));
  for (let i = 0; i < REQUIRED_FRAMES; i++) {
    fs.writeFileSync(path.join(framesDir, `frame_${String(i).padStart(3, '0')}.png`), makeRichPng(w, h, staticFrames ? 0 : i));
  }
}

const negCovered = new Set();

test('正测：真实 4 帧渲染链路（render + AgX + Mie/Halation + FFmpeg H.264 + PNG 抽帧活检）全绿', { skip: !hasFfmpeg }, async (t) => {
  const outDir = path.join(makeTmp(t), 'run');
  const reportPath = path.join(path.dirname(outDir), 'report.json');
  const res = await runLiveRenderBiopsy({ outDir, reportPath, size: [64, 64] });
  assert.equal(res.exitCode, EXIT_CODE.OK, res.error ?? 'expected PASS');
  assert.equal(res.ok, true);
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

test('负样本 ① 缺产物：缺任意单帧或 mp4 必判 FAIL', async (t) => {
  const d1 = makeTmp(t);
  seedValidArtifacts(d1);
  await fsRetryRm(path.join(d1, 'frames', 'frame_002.png'));
  const r1 = evaluateBiopsyArtifacts({ outDir: d1, expectedRunId: 'run_ok' });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'biopsy.missing-artifact');

  const d2 = makeTmp(t);
  seedValidArtifacts(d2);
  await fsRetryRm(path.join(d2, 'biopsy.mp4'));
  const r2 = evaluateBiopsyArtifacts({ outDir: d2, expectedRunId: 'run_ok' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'biopsy.missing-artifact');
  negCovered.add('1-missing-artifact');
});

test('负样本 ② 测试全跳过：0 执行 / 全跳过 / 部分跳过必判 FAIL', (t) => {
  const d = makeTmp(t);
  seedValidArtifacts(d);
  for (const checksMeta of [{ total: 4, passed: 0, skipped: 4 }, { total: 0, passed: 0, skipped: 0 }, { total: 4, passed: 3, skipped: 1 }]) {
    const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_ok', checksMeta });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'biopsy.all-skipped');
  }
  negCovered.add('2-all-skipped');
});

test('负样本 ③ 缺运行环境：缺 ffmpeg/ffprobe 必 exit 3 且清理陈旧 reportPath', async (t) => {
  const root = makeTmp(t);
  const reportPath = path.join(root, 'stale-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const res = await runLiveRenderBiopsy({
    outDir: path.join(root, 'out'),
    reportPath,
    ffmpegBin: path.join(root, 'nonexistent-ffmpeg'),
    ffprobeBin: path.join(root, 'nonexistent-ffprobe'),
  });
  assert.equal(res.exitCode, EXIT_CODE.ENV);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ENV_MISSING');
  assert.equal(fs.existsSync(reportPath), false, '预检缺环境失败必须删除陈旧 reportPath（pitfall-339-02）');
  negCovered.add('3-missing-env');
});

test('负样本 ④ 上次结果残留（阶段内 + 阶段间）：旧目录残留 / runId 不匹配 / 预检失败清旧报告', async (t) => {
  const root = makeTmp(t);
  // 阶段内：runId 不匹配
  const staleDir = path.join(root, 'stale-run');
  seedValidArtifacts(staleDir, { runId: 'run_old' });
  const v = evaluateBiopsyArtifacts({ outDir: staleDir, expectedRunId: 'run_new' });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'biopsy.stale-artifact');

  // 阶段内：目录残留拒绝盲跑
  const reportPath = path.join(root, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, old: true }));
  if (hasFfmpeg) {
    const r = await runLiveRenderBiopsy({ outDir: staleDir, reportPath, clean: false });
    assert.equal(r.exitCode, EXIT_CODE.FAIL);
    assert.equal(r.code, 'biopsy.stale-artifact');
    assert.equal(fs.existsSync(reportPath), false, '检测到残留产物失败须删除陈旧 reportPath');
  }

  // 阶段间：非法参数预检失败必须删除陈旧 reportPath
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, old: true }));
  const badSize = await runLiveRenderBiopsy({ outDir: path.join(root, 'fresh'), reportPath, size: [33, 33] });
  assert.equal(badSize.exitCode, EXIT_CODE.USAGE);
  assert.equal(fs.existsSync(reportPath), false, '非法参数预检失败须删除陈旧 reportPath');
  negCovered.add('4-stale-artifact');
});

test('负样本 ⑤ 仅参考项可用：仅有 reference/ 或 ref_*.png 或 reference 清单必判 FAIL', (t) => {
  const d1 = makeTmp(t);
  fs.mkdirSync(path.join(d1, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(d1, 'frames', 'ref_000.png'), makeRichPng(64, 64, 0));
  const r1 = evaluateBiopsyArtifacts({ outDir: d1 });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'biopsy.reference-only');

  const d2 = makeTmp(t);
  seedValidArtifacts(d2, { runId: 'run_ref' });
  fs.writeFileSync(path.join(d2, 'biopsy-manifest.json'), JSON.stringify({ runId: 'run_ref', role: 'reference' }));
  const r2 = evaluateBiopsyArtifacts({ outDir: d2, expectedRunId: 'run_ref' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'biopsy.reference-only');
  negCovered.add('5-reference-only');
});

test('负样本 ⑥ 不可读/损坏/错尺寸/纯黑/纯白/静止帧必判 FAIL', (t) => {
  const cases = [
    ['corrupt', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), Buffer.from('not-a-valid-png')), 'biopsy.corrupted-input'],
    ['dim', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), makeRichPng(32, 32, 1)), 'biopsy.dimension-mismatch'],
    ['black', (d) => {
      const buf = new Uint8Array(64 * 64 * 4);
      for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
      fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: buf, channels: 4 }));
    }, 'biopsy.degenerate-black'],
    ['white', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(255), channels: 4 })), 'biopsy.degenerate-white'],
  ];
  for (const [label, mutate, code] of cases) {
    const d = makeTmp(t);
    seedValidArtifacts(d);
    mutate(d);
    const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_ok' });
    assert.equal(r.ok, false, label);
    assert.equal(r.code, code, label);
  }
  const ds = makeTmp(t);
  seedValidArtifacts(ds, { staticFrames: true });
  const rs = evaluateBiopsyArtifacts({ outDir: ds, expectedRunId: 'run_ok' });
  assert.equal(rs.ok, false);
  assert.equal(rs.code, 'biopsy.static-frames');
  negCovered.add('6-corrupted-or-degenerate');
});

test('负样本 ⑦ 半途出错：渲染第 2 帧抛错必 exit 1 并清理半成品', { skip: !hasFfmpeg }, async (t) => {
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
  negCovered.add('7-mid-run-error');
  assert.equal(negCovered.size, 7, `必须覆盖全部 7 类负样本，实际 ${negCovered.size}`);
  console.log(`BIOPSY_NEG_CATEGORIES=${negCovered.size}/7`);
});

function resolveExecutable(name) {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch { /* ignore */ }
    }
  }
  return null;
}

test('负样本 ⑥b 相邻重复定格帧：[A, A, A, B]（首尾不同但中间定格）必判 FAIL', (t) => {
  const d = makeTmp(t);
  seedValidArtifacts(d, { runId: 'run_partial_freeze' });
  const frameA = makeRichPng(64, 64, 0);
  const frameB = makeRichPng(64, 64, 3);
  for (const [i, buf] of [[0, frameA], [1, frameA], [2, frameA], [3, frameB]]) {
    fs.writeFileSync(path.join(d, 'frames', `frame_${String(i).padStart(3, '0')}.png`), buf);
  }
  const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_partial_freeze' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'biopsy.static-frames');
  assert.match(r.error, /帧 0→1/);
});

test('自定义 ffprobeBin：PATH 不含 ffprobe 时仍透传给 output sink 并完成落盘复测', { skip: !hasFfmpeg }, async (t) => {
  const realFfmpeg = resolveExecutable('ffmpeg');
  const realFfprobe = resolveExecutable('ffprobe');
  assert.ok(realFfmpeg && realFfprobe, '必须解析到真实 ffmpeg/ffprobe 绝对路径');

  const root = makeTmp(t);
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(emptyPathDir, { recursive: true });
  const outDir = path.join(root, 'run');
  const sentinel = path.join(root, 'ffprobe-calls.log');

  let customFfprobe = realFfprobe;
  if (process.platform !== 'win32') {
    const wrapper = path.join(root, 'custom-ffprobe');
    fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$BIOPSY_FFPROBE_LOG"\nexec "$BIOPSY_REAL_FFPROBE" "$@"\n`, { mode: 0o755 });
    customFfprobe = wrapper;
  }

  const prevPath = process.env.PATH;
  const prevLog = process.env.BIOPSY_FFPROBE_LOG;
  const prevReal = process.env.BIOPSY_REAL_FFPROBE;
  const env = { ...process.env, PATH: emptyPathDir, BIOPSY_FFPROBE_LOG: sentinel, BIOPSY_REAL_FFPROBE: realFfprobe };
  process.env.PATH = emptyPathDir;
  process.env.BIOPSY_FFPROBE_LOG = sentinel;
  process.env.BIOPSY_REAL_FFPROBE = realFfprobe;
  try {
    const res = await runLiveRenderBiopsy({
      outDir,
      size: [64, 64],
      ffmpegBin: realFfmpeg,
      ffprobeBin: customFfprobe,
      env,
    });
    assert.equal(res.exitCode, EXIT_CODE.OK, res.error ?? '自定义 ffprobeBin 应成功完成落盘校验');
    assert.equal(res.ok, true);
    assert.equal(res.renderedFrames, REQUIRED_FRAMES);
    assert.equal(res.checksSkipped, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.existsSync(sentinel), true, 'output sink 必须实际调用传入的自定义 ffprobeBin');
      const calls = fs.readFileSync(sentinel, 'utf8');
      assert.match(calls, /-count_frames/, '落盘复测应通过自定义 ffprobeBin 执行 -count_frames');
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH; else process.env.PATH = prevPath;
    if (prevLog === undefined) delete process.env.BIOPSY_FFPROBE_LOG; else process.env.BIOPSY_FFPROBE_LOG = prevLog;
    if (prevReal === undefined) delete process.env.BIOPSY_REAL_FFPROBE; else process.env.BIOPSY_REAL_FFPROBE = prevReal;
  }
});
