// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 主干核心渲染链路 4 帧实渲真图业务活检门禁的负样本回归：零依赖系统 ffmpeg/ffprobe、零条件跳过，每条用例可独立 --test-name-pattern 单跑。
// 本文件是 *.test.mjs，按全集不重不漏的守卫会在不装 FFmpeg 的 unit-matrix（Node 22）与 windows-paths（tests-other）里跑，
// 所以凡是先过「ffmpeg/ffprobe 在场」预检才走得到的分支，一律经 runLiveRenderBiopsy 的 probeBinary 注入点声明在场
//（只在函数 API 上有，CLI 入口不传），之后的残留拦截、编码器探测、清理、报错映射照旧走真实代码。
// 真 FFmpeg 的端到端（正测 / ownsTmp / 仅缺 ffprobe / 半途出错 / 自定义路径透传）在 tests/qa/live-render-biopsy.live.mjs，只在装 FFmpeg 的 render 分片硬跑。
// 负测覆盖北冥门禁 7 类负样本中的 ①缺产物 ②测试全跳过 ③缺运行环境 ④上次结果残留（阶段间/阶段内）
// ⑤仅参考项可用 ⑥不可读/损坏/退化/静止/符号链接/非普通文件/缺 ftyp 输入，
// 并含 M5 击杀（仅缺 ffprobe）、FFMPEG/FFPROBE env 透传到预检、expectedFrames 校验、缺 H.264 编码器、不误删已有用户文件。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { readSystemPathEnv } from '../../core/foundation/config.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import {
  EXIT_CODE,
  REQUIRED_FRAMES,
  command,
  createBiopsyBackend,
  evaluateBiopsyArtifacts,
  runLiveRenderBiopsy,
} from '../qa/live-render-biopsy.mjs';

const SCRIPT = fileURLToPath(new URL('../qa/live-render-biopsy.mjs', import.meta.url));
const VALID_MP4_HEADER = Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41', 'latin1');

function makeTmp(t, prefix = 'bm-biopsy-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 5, baseDelayMs: 25 }));
  return dir;
}

// PATH 只留指定目录：先删掉大小写各异的旧键（Windows 上叫 Path），等价于不装 FFmpeg 的分片
function envWithPath(dir, extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(readSystemPathEnv(env))) delete env[key];
  return { ...env, PATH: dir, ...extra };
}

// 记录渲染帧数：预检、残留拦截、编码器探测任一处拦下都不得走到这里
function renderingBackend(seen) {
  return (opts) => createBiopsyBackend({ ...opts, onFrame: (frame) => seen.push(frame) });
}

// expected = [[名字, 路径], …]，顺序与报错一致
function assertEnvMissing(res, expected, label = '') {
  assert.equal(res.exitCode, EXIT_CODE.ENV, `${label}预期 exit 3，实际 ${res.exitCode} err=${res.error}`);
  assert.equal(res.ok, false, label);
  assert.equal(res.code, 'ENV_MISSING', `${label}必须在 -version 预检拦下，不得放行到封装阶段后以 ENV_FFMPEG_MISSING 充数`);
  assert.equal(res.error, `缺少可用的 ${expected.map(([name]) => name).join(' 与 ')}（-version 预检未通过）：${expected.map(([, bin]) => bin).join('，')}`, label);
  assert.equal(res.renderedFrames, 0, label);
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

test('CLI 入口在无 FFmpeg 时 Fail-Closed：exit 3、点名缺席者、清陈旧报告（预检替身只在函数 API 上，CLI 拿不到）', (t) => {
  const root = makeTmp(t);
  const reportPath = path.join(root, 'cli-report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const outDir = path.join(root, 'cli-out');
  const r = spawnSync(process.execPath, [SCRIPT, '--out', outDir, '--report', reportPath], {
    env: envWithPath(path.dirname(process.execPath), { FFMPEG: path.join(root, 'nonexistent-ffmpeg'), FFPROBE: path.join(root, 'nonexistent-ffprobe') }),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  const output = `${r.stdout}${r.stderr}`;
  assert.ifError(r.error);
  assert.equal(r.status, EXIT_CODE.ENV, output);
  assert.match(output, /env\.missing-media-tools/);
  assert.match(output, /缺少可用的 ffmpeg 与 ffprobe（-version 预检未通过）/);
  assert.equal(fs.existsSync(reportPath), false, '预检失败须清陈旧 reportPath');
  assert.equal(fs.existsSync(outDir), false, '预检失败不得创建输出目录');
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

test('负样本 ③ 缺运行环境：双缺 / 仅缺 ffmpeg / 仅缺 ffprobe（M5 击杀）必在预检拦下 exit 3、点名缺席者且不进渲染', async (t) => {
  const root = makeTmp(t);
  const reportPath = path.join(root, 'stale-report.json');
  const absentFfmpeg = path.join(root, 'nonexistent-ffmpeg');
  const absentFfprobe = path.join(root, 'nonexistent-ffprobe');

  // 双缺走真实探测（不注入替身）：路径不存在即判缺席
  const bothOut = path.join(root, 'out-both');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const bothMissing = await runLiveRenderBiopsy({ outDir: bothOut, reportPath, ffmpegBin: absentFfmpeg, ffprobeBin: absentFfprobe });
  assertEnvMissing(bothMissing, [['ffmpeg', absentFfmpeg], ['ffprobe', absentFfprobe]], '双缺：');
  assert.equal(fs.existsSync(reportPath), false, '预检缺环境失败必须删除陈旧 reportPath（pitfall-339-02）');
  assert.equal(fs.existsSync(bothOut), false, '双缺：预检拦下后不得创建输出目录');

  // 「在场」的只是一个不存在的路径：预检一旦放行，后面任何一步都会以别的错误码失败（M5：仅缺 ffprobe 时不得放行进入渲染或落盘后退回 exit 1）
  const presentFfmpeg = path.join(root, 'present-ffmpeg');
  const presentFfprobe = path.join(root, 'present-ffprobe');
  for (const [label, bins, expected] of [
    ['仅缺 ffmpeg：', { ffmpegBin: absentFfmpeg, ffprobeBin: presentFfprobe }, [['ffmpeg', absentFfmpeg]]],
    ['仅缺 ffprobe：', { ffmpegBin: presentFfmpeg, ffprobeBin: absentFfprobe }, [['ffprobe', absentFfprobe]]],
  ]) {
    const outDir = path.join(root, `out-${expected[0][0]}`);
    const seen = [];
    const rendered = [];
    fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
    const res = await runLiveRenderBiopsy({
      outDir, reportPath, ...bins,
      probeBinary: (bin) => { seen.push(bin); return bin === presentFfmpeg || bin === presentFfprobe; },
      backendFactory: renderingBackend(rendered),
    });
    assertEnvMissing(res, expected, label);
    assert.deepEqual(seen, [bins.ffmpegBin, bins.ffprobeBin], `${label}两个可执行文件都要逐个探测`);
    assert.deepEqual(rendered, [], `${label}不得进入渲染`);
    assert.equal(fs.existsSync(outDir), false, `${label}预检拦下后不得创建输出目录`);
    assert.equal(fs.existsSync(reportPath), false, `${label}须清陈旧 reportPath`);
  }
});

test('FFMPEG/FFPROBE env 透传到预检：空 PATH 下仍按 env 解析出的路径点名缺席者', async (t) => {
  const root = makeTmp(t);
  const emptyPathDir = path.join(root, 'empty-path');
  fs.mkdirSync(emptyPathDir, { recursive: true });
  const reportPath = path.join(root, 'report.json');
  const envFfmpeg = path.join(root, 'env-ffmpeg');
  const envFfprobe = path.join(root, 'env-ffprobe');

  // 不传 ffmpegBin / ffprobeBin，走真实探测：两个名字只能来自 env.FFMPEG / env.FFPROBE，PATH 里没有任何可执行文件
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, stale: true }));
  const both = await runLiveRenderBiopsy({ outDir: path.join(root, 'run-both'), reportPath, env: envWithPath(emptyPathDir, { FFMPEG: envFfmpeg, FFPROBE: envFfprobe }) });
  assertEnvMissing(both, [['ffmpeg', envFfmpeg], ['ffprobe', envFfprobe]]);
  assert.equal(fs.existsSync(reportPath), false);

  // 只给 FFPROBE（FFMPEG 置空，不受宿主环境里同名变量影响）时 FFMPEG 回落成裸名 ffmpeg，同样被点名
  const probeOnly = await runLiveRenderBiopsy({ outDir: path.join(root, 'run-probe'), reportPath, env: envWithPath(emptyPathDir, { FFMPEG: '', FFPROBE: envFfprobe }) });
  assertEnvMissing(probeOnly, [['ffmpeg', 'ffmpeg'], ['ffprobe', envFfprobe]]);
});

test('负样本 ③b 缺 H.264 编码器：归入 exit 3 / ENV_FFMPEG_MISSING，不渲染、不留半成品', async (t) => {
  const root = makeTmp(t);

  // 答不出编码器表的可执行文件 = node 自己（-hide_banner -encoders 非零退出），各平台一致；-version 不是它的合法选项，所以预检用替身声明在场
  const outDir = path.join(root, 'no-h264');
  const reportPath = path.join(root, 'no-h264-report.json');
  const rendered = [];
  const unprobeable = await runLiveRenderBiopsy({
    outDir, reportPath, size: [64, 64],
    ffmpegBin: process.execPath, ffprobeBin: path.join(root, 'present-ffprobe'),
    probeBinary: () => true,
    backendFactory: renderingBackend(rendered),
  });
  assert.equal(unprobeable.exitCode, EXIT_CODE.ENV, `预期 exit 3，实际 ${unprobeable.exitCode} err=${unprobeable.error}`);
  assert.equal(unprobeable.ok, false);
  assert.equal(unprobeable.code, 'ENV_FFMPEG_MISSING');
  assert.deepEqual(rendered, [], '缺编码器不得进入渲染');
  assert.equal(fs.existsSync(path.join(outDir, 'frames')), false, '缺编码器不得遗留半成品帧目录');
  assert.equal(fs.existsSync(path.join(outDir, 'biopsy.mp4')), false, '缺编码器不得遗留半成品视频');
  const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(saved.ok, false);
  assert.equal(saved.exitCode, EXIT_CODE.ENV);

  // 脚本型替身要靠 shebang 才能被 spawn 起来，只在非 Windows 上走真实预检，精确覆盖「答得出编码器表但其中没有 libx264/libopenh264」
  if (process.platform === 'win32') return;
  const writeFakeFfmpeg = (name, encoders) => {
    const file = path.join(root, name);
    fs.writeFileSync(file, [
      '#!/bin/sh',
      'case " $* " in',
      '  *" -version "*) echo "ffmpeg version fake"; exit 0 ;;',
      `  *" -encoders "*) printf '%s\\n' ${encoders.map((line) => `'${line}'`).join(' ')}; exit 0 ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });
    return file;
  };
  const table = ['Encoders:', ' V..... mpeg4                 MPEG-4 part 2', ' A..... aac                   AAC (Advanced Audio Coding)'];
  const trueStub = writeFakeFfmpeg('true-stub', []);
  const noH264 = await runLiveRenderBiopsy({ outDir: path.join(root, 'encoders-no-h264'), ffmpegBin: writeFakeFfmpeg('fake-ffmpeg-no-h264', table), ffprobeBin: trueStub, size: [64, 64] });
  assert.equal(noH264.exitCode, EXIT_CODE.ENV, `预期 exit 3，实际 ${noH264.exitCode} err=${noH264.error}`);
  assert.equal(noH264.code, 'ENV_FFMPEG_MISSING');
  assert.match(noH264.error, /缺少可用 H\.264 编码器（libx264\/libopenh264）/);

  // 对照：同一张表补上 libx264 就不再卡在编码器探测，往后进入真实渲染，由不产出的假 ffmpeg 以非 ENV 的 exit 1 失败
  const withH264 = await runLiveRenderBiopsy({ outDir: path.join(root, 'encoders-with-h264'), ffmpegBin: writeFakeFfmpeg('fake-ffmpeg-with-h264', [...table, ' V..... libx264                libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)']), ffprobeBin: trueStub, size: [64, 64] });
  assert.equal(withH264.exitCode, EXIT_CODE.FAIL, `对照应走到渲染后才失败，实际 exit ${withH264.exitCode} err=${withH264.error}`);
  assert.equal(withH264.code, 'biopsy.mid-run-error');
});

test('负样本 ④ 上次结果残留（阶段内 + 阶段间）：旧目录残留 / 非 png / 不误删已有用户文件', async (t) => {
  const root = makeTmp(t);
  const staleDir = path.join(root, 'stale-run');
  seedValidArtifacts(staleDir, { runId: 'run_old' });
  const v = evaluateBiopsyArtifacts({ outDir: staleDir, expectedRunId: 'run_new' });
  assert.equal(v.ok, false);
  assert.equal(v.code, 'biopsy.stale-artifact');

  // 下面三处都在残留拦截处终止、碰不到真实可执行文件：预检用替身声明 ffmpeg/ffprobe 在场，必须真打到残留拦截码而不是 exit 3
  const precheckPasses = () => true;
  const reportPath = path.join(root, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({ ok: true, old: true }));
  const r = await runLiveRenderBiopsy({ outDir: staleDir, reportPath, clean: false, probeBinary: precheckPasses });
  assert.equal(r.exitCode, EXIT_CODE.FAIL, `预期 exit 1，实际 ${r.exitCode} err=${r.error}`);
  assert.equal(r.code, 'biopsy.stale-artifact');
  assert.equal(fs.existsSync(reportPath), false, '检测到残留产物失败须删除陈旧 reportPath');

  // 非 png 残留文件同样必须被 detectStaleEntries 拦截
  const nonPngDir = path.join(root, 'non-png');
  fs.mkdirSync(path.join(nonPngDir, 'frames'), { recursive: true });
  fs.writeFileSync(path.join(nonPngDir, 'frames', 'leftover.txt'), 'keep');
  const rNonPng = await runLiveRenderBiopsy({ outDir: nonPngDir, clean: false, probeBinary: precheckPasses });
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
  const rUser = await runLiveRenderBiopsy({ outDir: userDir, clean: false, probeBinary: precheckPasses });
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

  // --clean：只清上次的活检产物（frames / biopsy.mp4 / biopsy-manifest.json），目录里别的文件不动，并且必须越过残留拦截继续往下走
  //（这里的 ffmpeg 答不出编码器表，所以往下走到封装阶段才以 exit 3 结束）
  const cleanDir = path.join(root, 'clean-run');
  seedValidArtifacts(cleanDir, { runId: 'run_old' });
  const userNote = path.join(cleanDir, 'notes.txt');
  fs.writeFileSync(userNote, 'user-notes');
  const rClean = await runLiveRenderBiopsy({ outDir: cleanDir, clean: true, ffmpegBin: process.execPath, ffprobeBin: path.join(root, 'present-ffprobe'), probeBinary: precheckPasses });
  assert.equal(rClean.exitCode, EXIT_CODE.ENV, `预期 exit 3，实际 ${rClean.exitCode} err=${rClean.error}`);
  assert.equal(rClean.code, 'ENV_FFMPEG_MISSING', '--clean 之后必须越过残留拦截');
  assert.equal(fs.existsSync(path.join(cleanDir, 'frames')), false, '--clean 须清掉上次的 frames');
  assert.equal(fs.existsSync(path.join(cleanDir, 'biopsy.mp4')), false, '--clean 须清掉上次的 biopsy.mp4');
  assert.equal(fs.existsSync(path.join(cleanDir, 'biopsy-manifest.json')), false, '--clean 须清掉上次的活检清单');
  assert.equal(fs.readFileSync(userNote, 'utf8'), 'user-notes', '--clean 不得删活检产物以外的用户文件');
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
