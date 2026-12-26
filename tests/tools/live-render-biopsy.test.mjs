// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 主干核心渲染链路 4 帧实渲真图业务活检门禁单测（零条件跳过，每条用例可独立 --test-name-pattern 单跑）：
// 正测跑真实 FilmIR → compileFilmIR → captureRun + createOutputSink → createCompositor → Mie Bloom → Halation
// → AgX-MHC → FFmpeg H.264 → PNG 抽帧活检；
// 负测覆盖北冥门禁全部 7 类负样本：①缺产物 ②测试全跳过 ③缺运行环境 ④上次结果残留（阶段间/阶段内）
// ⑤仅参考项可用 ⑥不可读/损坏/退化/静止/符号链接/非普通文件/缺 ftyp 输入 ⑦半途出错，
// 并含 M5 击杀（仅缺 ffprobe）、FFMPEG/FFPROBE env 解析、expectedFrames 校验、缺 H.264 编码器、不误删已有用户文件。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { ffmpegBins } from '../../core/foundation/config.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import {
  EXIT_CODE,
  REQUIRED_FRAMES,
  command,
  createBiopsyBackend,
  evaluateBiopsyArtifacts,
  runLiveRenderBiopsy,
} from '../qa/live-render-biopsy.mjs';

const VALID_MP4_HEADER = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41', 'latin1');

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

function requireMediaTools(env = process.env) {
  const bins = ffmpegBins(env);
  const ffmpeg = resolveExecutable(bins.ffmpeg, env);
  const ffprobe = resolveExecutable(bins.ffprobe, env);
  assert.ok(ffmpeg && ffprobe, `CI/开发机必须提供可用 ffmpeg 与 ffprobe（禁止静默跳过）：ffmpeg=${bins.ffmpeg} ffprobe=${bins.ffprobe}`);
  const a = spawnSync(ffmpeg, ['-version'], { env, stdio: 'ignore', windowsHide: true });
  const b = spawnSync(ffprobe, ['-version'], { env, stdio: 'ignore', windowsHide: true });
  assert.ok(!a.error && a.status === 0, `ffmpeg 不可执行：${ffmpeg}`);
  assert.ok(!b.error && b.status === 0, `ffprobe 不可执行：${ffprobe}`);
  return { ffmpeg, ffprobe };
}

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
  fs.writeFileSync(path.join(dir, 'biopsy.mp4'), VALID_MP4_HEADER);
  fs.writeFileSync(path.join(dir, 'biopsy-manifest.json'), JSON.stringify({ runId, role: 'candidate', width: w, height: h, frames: REQUIRED_FRAMES }));
  for (let i = 0; i < REQUIRED_FRAMES; i++) {
    fs.writeFileSync(path.join(framesDir, `frame_${String(i).padStart(3, '0')}.png`), makeRichPng(w, h, staticFrames ? 0 : i));
  }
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

test('CLI 元数据与空 --out 拒收：exitCodes 覆盖 0/1/2/3 且空字符串 --out 报 usage.bad-out', async (t) => {
  for (const code of [0, 1, 2, 3]) {
    assert.ok(typeof command.exitCodes?.[code] === 'string' && command.exitCodes[code].length > 0, `exitCodes 缺少 ${code}`);
  }
  const root = makeTmp(t);
  const reportPath = path.join(root, 'bad-out-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const res = await runLiveRenderBiopsy({ outDir: '', reportPath });
  assert.equal(res.exitCode, EXIT_CODE.USAGE);
  assert.equal(res.code, 'usage.bad-out');
  assert.equal(fs.existsSync(reportPath), false);
});

test('负样本 ① 缺产物：缺任意单帧或 mp4 或 frames 目录必判 FAIL', async (t) => {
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

  const d3 = makeTmp(t);
  seedValidArtifacts(d3);
  await fsRetryRm(path.join(d3, 'frames'), { recursive: true, force: true });
  const r3 = evaluateBiopsyArtifacts({ outDir: d3, expectedRunId: 'run_ok' });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'biopsy.missing-artifact');
});

test('负样本 ② 测试全跳过与非法 expectedFrames：0/负数/NaN/小数必判 FAIL', (t) => {
  const d = makeTmp(t);
  seedValidArtifacts(d);
  for (const checksMeta of [{ total: 4, passed: 0, skipped: 4 }, { total: 0, passed: 0, skipped: 0 }, { total: 4, passed: 3, skipped: 1 }]) {
    const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_ok', checksMeta });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'biopsy.all-skipped');
  }
  for (const expectedFrames of [0, -1, Number.NaN, 1.5, REQUIRED_FRAMES - 1]) {
    const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_ok', expectedFrames });
    assert.equal(r.ok, false, `expectedFrames=${expectedFrames}`);
    assert.equal(r.code, 'biopsy.invalid-options', `expectedFrames=${expectedFrames}`);
  }
});

test('负样本 ③ 缺运行环境：双缺与仅缺 ffprobe（M5 击杀）必 exit 3 且清理陈旧 reportPath', async (t) => {
  const { ffmpeg } = requireMediaTools();
  const root = makeTmp(t);
  const reportPath = path.join(root, 'stale-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const bothMissing = await runLiveRenderBiopsy({
    outDir: path.join(root, 'out-both'),
    reportPath,
    ffmpegBin: path.join(root, 'nonexistent-ffmpeg'),
    ffprobeBin: path.join(root, 'nonexistent-ffprobe'),
  });
  assert.equal(bothMissing.exitCode, EXIT_CODE.ENV);
  assert.equal(bothMissing.ok, false);
  assert.equal(bothMissing.code, 'ENV_MISSING');
  assert.equal(fs.existsSync(reportPath), false, '预检缺环境失败必须删除陈旧 reportPath（pitfall-339-02）');

  // 击杀 M5：仅缺 ffprobe 时不得放行进入渲染或落盘后退回 exit 1
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const probeOnlyMissing = await runLiveRenderBiopsy({
    outDir: path.join(root, 'out-probe'),
    reportPath,
    ffmpegBin: ffmpeg,
    ffprobeBin: path.join(root, 'nonexistent-ffprobe'),
  });
  assert.equal(probeOnlyMissing.exitCode, EXIT_CODE.ENV);
  assert.equal(probeOnlyMissing.ok, false);
  assert.equal(probeOnlyMissing.code, 'ENV_MISSING');
  assert.equal(fs.existsSync(reportPath), false);
});

test('负样本 ③b 缺 H.264 编码器：ffmpeg 无 libx264/libopenh264 时归入 exit 3', async (t) => {
  const { ffprobe } = requireMediaTools();
  if (process.platform === 'win32') return;
  const root = makeTmp(t);
  const fakeFfmpeg = path.join(root, 'fake-ffmpeg-no-h264');
  fs.writeFileSync(fakeFfmpeg, '#!/bin/sh\nif [ "$1" = "-version" ]; then echo "ffmpeg version fake"; exit 0; fi\nif [ "$1" = "-encoders" ] || [ "$2" = "-encoders" ]; then exit 0; fi\nexit 0\n', { mode: 0o755 });
  const res = await runLiveRenderBiopsy({
    outDir: path.join(root, 'no-h264'),
    size: [64, 64],
    ffmpegBin: fakeFfmpeg,
    ffprobeBin: ffprobe,
  });
  assert.equal(res.exitCode, EXIT_CODE.ENV, `预期 exit 3，实际 ${res.exitCode} err=${res.error}`);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ENV_FFMPEG_MISSING');
});

test('负样本 ④ 上次结果残留（阶段内 + 阶段间）：旧目录残留 / 非 png / 不误删已有用户文件', async (t) => {
  requireMediaTools();
  const root = makeTmp(t);
  const staleDir = path.join(root, 'stale-run');
  seedValidArtifacts(staleDir, { runId: 'run_old' });
  const v = evaluateBiopsyArtifacts({ outDir: staleDir, expectedRunId: 'run_new' });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'biopsy.stale-artifact');

  const reportPath = path.join(root, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, old: true }));
  const r = await runLiveRenderBiopsy({ outDir: staleDir, reportPath, clean: false });
  assert.equal(r.exitCode, EXIT_CODE.FAIL);
  assert.equal(r.code, 'biopsy.stale-artifact');
  assert.equal(fs.existsSync(reportPath), false, '检测到残留产物失败须删除陈旧 reportPath');

  // 非 png 残留文件同样必须被 detectStaleEntries 拦截
  const nonPngDir = path.join(root, 'non-png');
  fs.mkdirSync(path.join(nonPngDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(nonPngDir, 'frames', 'leftover.txt'), 'keep');
  const rNonPng = await runLiveRenderBiopsy({ outDir: nonPngDir, clean: false });
  assert.equal(rNonPng.exitCode, EXIT_CODE.FAIL);
  assert.equal(rNonPng.code, 'biopsy.stale-artifact');
  assert.equal(fs.readFileSync(path.join(nonPngDir, 'frames', 'leftover.txt'), 'utf8'), 'keep');

  // Codex 5060051645：clean:false 时目录中放普通文件 frames + 已有 biopsy.mp4，失败后不得删除用户原有文件
  const userDir = path.join(root, 'user-owned');
  fs.mkdirSync(userDir, { recursive: true });
  const userFramesFile = path.join(userDir, 'frames');
  const userMp4File = path.join(userDir, 'biopsy.mp4');
  fs.writeFileSync(userFramesFile, 'user-frames-file');
  fs.writeFileSync(userMp4File, VALID_MP4_HEADER);
  const rUser = await runLiveRenderBiopsy({ outDir: userDir, clean: false });
  assert.equal(rUser.exitCode, EXIT_CODE.FAIL);
  assert.equal(rUser.code, 'biopsy.stale-artifact');
  assert.equal(fs.lstatSync(userFramesFile).isFile(), true, '不得删除用户原有普通文件 frames');
  assert.equal(fs.readFileSync(userFramesFile, 'utf8'), 'user-frames-file');
  assert.equal(fs.existsSync(userMp4File), true, '不得删除用户原有 biopsy.mp4');
  assert.deepEqual(fs.readFileSync(userMp4File), VALID_MP4_HEADER);

  // 阶段间：非法参数预检失败必须删除陈旧 reportPath
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, old: true }));
  const badSize = await runLiveRenderBiopsy({ outDir: path.join(root, 'fresh'), reportPath, size: [33, 33] });
  assert.equal(badSize.exitCode, EXIT_CODE.USAGE);
  assert.equal(fs.existsSync(reportPath), false, '非法参数预检失败须删除陈旧 reportPath');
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
});

test('负样本 ⑥ 不可读/损坏/错尺寸/纯黑/纯白/低方差/健康失败/静止帧必判 FAIL', (t) => {
  const cases = [
    ['corrupt', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), Buffer.from('not-a-valid-png')), 'biopsy.corrupted-input'],
    ['dim', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), makeRichPng(32, 32, 1)), 'biopsy.dimension-mismatch'],
    ['black', (d) => {
      const buf = new Uint8Array(64 * 64 * 4);
      for (let i = 3; i < buf.length; i += 4) buf[i] = 255;
      fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: buf, channels: 4 }));
    }, 'biopsy.degenerate-black'],
    ['white', (d) => fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(255), channels: 4 })), 'biopsy.degenerate-white'],
    ['low-variance', (d) => {
      const buf = new Uint8Array(64 * 64 * 4);
      for (let i = 0; i < 64 * 64; i++) {
        const v = 128 + (i % 2);
        buf[i * 4] = v; buf[i * 4 + 1] = v; buf[i * 4 + 2] = v; buf[i * 4 + 3] = 255;
      }
      fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: buf, channels: 4 }));
    }, 'biopsy.low-variance'],
    ['health-failed', (d) => {
      // 大面积死黑 + 少量高亮白块：绕过均值/最大值/方差粗筛，但必须被 evaluateFrameHealth(dead-black-ratio) 拦下
      const buf = new Uint8Array(64 * 64 * 4);
      for (let i = 0; i < 64 * 64; i++) {
        const bright = i < 400;
        const v = bright ? 200 : 0;
        buf[i * 4] = v; buf[i * 4 + 1] = v; buf[i * 4 + 2] = v; buf[i * 4 + 3] = 255;
      }
      fs.writeFileSync(path.join(d, 'frames', 'frame_001.png'), encodePng({ width: 64, height: 64, data: buf, channels: 4 }));
    }, 'biopsy.health-failed'],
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
});

test('负样本 ⑥b 相邻重复定格帧：[A, A, A, B] 与 [A, A, B, B] 必判 FAIL', (t) => {
  const frameA = makeRichPng(64, 64, 0);
  const frameB = makeRichPng(64, 64, 3);
  for (const [label, seq] of [['AAAB', [frameA, frameA, frameA, frameB]], ['AABB', [frameA, frameA, frameB, frameB]]]) {
    const d = makeTmp(t);
    seedValidArtifacts(d, { runId: 'run_partial_freeze' });
    seq.forEach((buf, i) => fs.writeFileSync(path.join(d, 'frames', `frame_${String(i).padStart(3, '0')}.png`), buf));
    const r = evaluateBiopsyArtifacts({ outDir: d, expectedRunId: 'run_partial_freeze' });
    assert.equal(r.ok, false, label);
    assert.equal(r.code, 'biopsy.static-frames', label);
    assert.match(r.error, /帧 0→1/, label);
  }
});

test('负样本 ⑥c P1-3 结构伪造与权限异常：frames 文件/000、mp4 目录/软链/缺 ftyp、损坏清单必判 FAIL', async (t) => {
  // ① frames 为普通文件（跨平台触发 ENOTDIR）
  const dFile = makeTmp(t);
  seedValidArtifacts(dFile);
  await fsRetryRm(path.join(dFile, 'frames'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dFile, 'frames'), 'not-a-directory');
  const rFile = evaluateBiopsyArtifacts({ outDir: dFile, expectedRunId: 'run_ok' });
  assert.equal(rFile.ok, false);
  assert.equal(rFile.code, 'biopsy.corrupted-input');

  // ①b Linux 非 root 下 frames 权限 0o000（EACCES）
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const dPerm = makeTmp(t);
    seedValidArtifacts(dPerm);
    const fDir = path.join(dPerm, 'frames');
    fs.chmodSync(fDir, 0o000);
    try {
      const rPerm = evaluateBiopsyArtifacts({ outDir: dPerm, expectedRunId: 'run_ok' });
      assert.equal(rPerm.ok, false);
      assert.equal(rPerm.code, 'biopsy.corrupted-input');
    } finally {
      fs.chmodSync(fDir, 0o755);
    }
  }

  // ② biopsy.mp4 为目录
  const dMp4Dir = makeTmp(t);
  seedValidArtifacts(dMp4Dir);
  await fsRetryRm(path.join(dMp4Dir, 'biopsy.mp4'));
  fs.mkdirSync(path.join(dMp4Dir, 'biopsy.mp4'));
  fs.writeFileSync(path.join(dMp4Dir, 'biopsy.mp4', 'inner'), 'x');
  const rMp4Dir = evaluateBiopsyArtifacts({ outDir: dMp4Dir, expectedRunId: 'run_ok' });
  assert.equal(rMp4Dir.ok, false);
  assert.equal(rMp4Dir.code, 'biopsy.corrupted-input');

  // ③ biopsy.mp4 为符号链接（Windows 无软链权限时显式捕获 EPERM）
  const dSym = makeTmp(t);
  seedValidArtifacts(dSym);
  const realMp4 = path.join(dSym, 'real.mp4');
  fs.writeFileSync(realMp4, VALID_MP4_HEADER);
  await fsRetryRm(path.join(dSym, 'biopsy.mp4'));
  let symlinkCreated = false;
  try {
    fs.symlinkSync(realMp4, path.join(dSym, 'biopsy.mp4'));
    symlinkCreated = true;
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
  }
  if (symlinkCreated) {
    const rSym = evaluateBiopsyArtifacts({ outDir: dSym, expectedRunId: 'run_ok' });
    assert.equal(rSym.ok, false);
    assert.equal(rSym.code, 'biopsy.corrupted-input');
  }

  // ④ 损坏 manifest.json 与缺 ftyp 的伪造 biopsy.mp4
  const dMan = makeTmp(t);
  seedValidArtifacts(dMan);
  fs.writeFileSync(path.join(dMan, 'biopsy-manifest.json'), '{not-json');
  const rMan = evaluateBiopsyArtifacts({ outDir: dMan, expectedRunId: 'run_ok' });
  assert.equal(rMan.ok, false);
  assert.equal(rMan.code, 'biopsy.corrupted-input');

  const dBadMp4 = makeTmp(t);
  seedValidArtifacts(dBadMp4);
  fs.writeFileSync(path.join(dBadMp4, 'biopsy.mp4'), Buffer.from('not-an-iso-bmff-container-payload'));
  const rBadMp4 = evaluateBiopsyArtifacts({ outDir: dBadMp4, expectedRunId: 'run_ok' });
  assert.equal(rBadMp4.ok, false);
  assert.equal(rBadMp4.code, 'biopsy.corrupted-input');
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
