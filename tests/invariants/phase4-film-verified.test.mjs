// AI 生成内容标识：无。
// P4-S2 film-verified 端到端验收套件测试：正序/乱序分片像素一致性、音频响度/真峰值/零相位拍点与负向破坏自检。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { buildReport as buildReportDirect } from './phase4-film-verified.mjs';
import { buildReport, TARGET } from '../../tools/verify/phase4-film-verified.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cliPath = path.resolve(repoRoot, 'tools/verify/phase4-film-verified.mjs');

test('film-verified 正序/乱序分片像素 SHA-256 100% 一致，音视频指标全绿（零相位拍点误差 < 1 sample）', async () => {
  const report = await buildReportDirect();
  assert.equal(report.exitCode, 0, `验收未通过：${JSON.stringify(report)}`);
  assert.equal(report.pass, true, '正常模式必须通过全部门禁');
  assert.equal(report.pixels.consistent, true, '正序与乱序分片像素哈希必须完全一致');
  assert.equal(report.pixels.outOfOrderVerified, true, '并发分片必须实际发生乱序执行，避免退化为同序伪检');
  assert.equal(report.pixels.mismatches.length, 0, '不应存在像素不匹配帧');
  assert.equal(report.pixels.uniqueFrameHashes, report.output.frames, '24 帧哈希应互异');
  assert.equal(report.video.blackFrames, 0, '不应存在黑帧');
  assert.equal(report.audio.expectedDelaySamples, 0, 'master 为零相位前瞻限幅，信号路径延迟必须为 0 samples');
  assert.equal(report.audio.meterConsistent, true, '独立 BS.1770-4 / 4× FIR 复测须与母带读数一致');
  assert.ok(Number.isFinite(report.audio.outputLufs), '输出响度必须可测');
  assert.ok(
    report.audio.outputLufs >= TARGET.loudness - TARGET.loudnessTolerance &&
    report.audio.outputLufs <= TARGET.loudness + TARGET.loudnessTolerance,
    `输出响度 ${report.audio.outputLufs} LUFS 不在 ${TARGET.loudness}±${TARGET.loudnessTolerance} 范围内`,
  );
  assert.ok(
    report.audio.outputDbTP <= TARGET.truePeak,
    `真峰值 ${report.audio.outputDbTP} dBTP 超过 ${TARGET.truePeak} dBTP`,
  );
  assert.ok(
    report.audio.maxBeatErrorSamples < TARGET.beatErrorSamples,
    `最大拍点误差 ${report.audio.maxBeatErrorSamples} sample(s) 超过 ${TARGET.beatErrorSamples} sample`,
  );
  assert.equal(report.audio.beats.length, 4, '应检验全部 4 个拍点 b0..b3');
  assert.ok(report.audio.beats.every((b) => b.errorSamples === 0), `各拍点误差应精确为 0：${JSON.stringify(report.audio.beats)}`);
  assert.equal(report.pixels.frames.length, 24, '应输出全部 24 帧 SHA-256');
  assert.ok(report.pixels.frames.every((f) => typeof f.sha256 === 'string' && f.sha256.length === 64), '每帧哈希为 64 位十六进制');

  console.log(
    `[P4-S2 PASS] frames=${report.pixels.frames.length} consistent=${report.pixels.consistent} ` +
    `outOfOrder=${report.pixels.outOfOrderVerified} blackFrames=${report.video.blackFrames} ` +
    `outputLUFS=${report.audio.outputLufs.toFixed(3)} truePeak=${report.audio.outputDbTP.toFixed(3)}dBTP ` +
    `maxBeatErrorSamples=${report.audio.maxBeatErrorSamples} ` +
    `frame0=${report.pixels.frames[0].sha256.slice(0, 12)} frame23=${report.pixels.frames[23].sha256.slice(0, 12)}`,
  );
});

test('故意破坏 1 帧像素：像素一致性自检失败且黑帧计数 > 0，退出码非 0', async () => {
  const report = await buildReportDirect({ sabotage: { pixelFrame: 5 } });
  assert.notEqual(report.exitCode, 0, '破坏像素后必须返回非 0 退出码');
  assert.equal(report.pixels.consistent, false, '破坏像素后正序/乱序哈希不应一致');
  assert.equal(report.pixels.mismatches.length, 1, '应精确报告 1 帧像素不匹配');
  assert.equal(report.pixels.mismatches[0].frame, 5, '不匹配帧号应为第 5 帧');
  assert.equal(report.video.blackFrames, 1, '被破坏的第 5 帧应被识别为黑帧');
});

test('不透明纯黑 [0,0,0,255] 帧：双端渲染仍判定为黑帧，blackFrames > 0 且退出码非 0', async () => {
  const report = await buildReportDirect({ sabotage: { opaqueBlackFrame: 5 } });
  assert.notEqual(report.exitCode, 0, '不透明纯黑帧必须触发非 0 退出码');
  assert.ok(report.video.blackFrames > 0, `不透明纯黑帧应被黑帧门禁识别，实得 blackFrames=${report.video.blackFrames}`);
  // 串行与乱序分片渲染同一不透明纯黑帧，像素哈希仍应一致，证明双端均被检测。
  assert.equal(report.pixels.consistent, true, '双端渲染相同纯黑帧时像素哈希应保持一致');
});

test('采样点数口径不一致时 Fail-Closed 抛错', async () => {
  await assert.rejects(
    () => buildReportDirect({ sabotage: { audioTotalSamples: 1 } }),
    /总采样点数口径不一致/,
    'FilmIR 采样点数与时间轴不一致时必须抛错',
  );
});

test('故意破坏拍点（+5 samples 与 -1 sample 边界）：事件偏移 >= 1 sample 时自检失败，退出码非 0', async () => {
  const late = await buildReportDirect({ sabotage: { beatEventId: 'b1', beatOffsetSamples: 5 } });
  assert.notEqual(late.exitCode, 0, '拍点滞后 +5 samples 后必须返回非 0 退出码');
  assert.equal(late.audio.maxBeatErrorSamples, 5, `预期检测到 +5 samples 偏移，实测 ${late.audio.maxBeatErrorSamples}`);

  const earlyBoundary = await buildReportDirect({ sabotage: { beatEventId: 'b2', beatOffsetSamples: -1 } });
  assert.notEqual(earlyBoundary.exitCode, 0, '拍点提前 -1 sample 边界也必须触发失败');
  assert.equal(earlyBoundary.audio.maxBeatErrorSamples, 1, `预期检测到 1 sample 边界偏移，实测 ${earlyBoundary.audio.maxBeatErrorSamples}`);
});

test('故意破坏响度（实缩放 PCM 到 -24 LUFS 与低于门限 -100 LUFS）：BS.1770-4 复测越界失败，退出码非 0', async () => {
  const lowFinite = await buildReportDirect({ sabotage: { loudness: -24 } });
  assert.notEqual(lowFinite.exitCode, 0, 'PCM 衰减到 -24 LUFS 后必须返回非 0 退出码');
  assert.ok(
    Number.isFinite(lowFinite.audio.outputLufs) &&
    lowFinite.audio.outputLufs < TARGET.loudness - TARGET.loudnessTolerance,
    `衰减后实测 ${lowFinite.audio.outputLufs} LUFS 应低于 ${TARGET.loudness - TARGET.loudnessTolerance}`,
  );

  const belowGate = await buildReportDirect({ sabotage: { loudness: -100 } });
  assert.notEqual(belowGate.exitCode, 0, 'PCM 衰减至 -70 LUFS 绝对门限以下必须返回非 0 退出码');
  assert.equal(belowGate.audio.outputLufs, -Infinity, '低于 -70 LUFS 门限时 BS.1770-4 应返回 -Infinity');
});

test('单因子真峰值越界（仅 +1 dB 增益）：响度仍在容差内，仅 4× 多相 FIR 真峰值自检失败，退出码非 0', async () => {
  const clipped = await buildReportDirect({ sabotage: { truePeakBoostDb: 1 } });
  assert.notEqual(clipped.exitCode, 0, '真峰值越界后必须返回非 0 退出码');
  // 单因子隔离：响度必须仍在合法区间，仅真峰值一项越界，确保删掉 outputDbTP 门禁后该用例必红。
  assert.ok(
    Number.isFinite(clipped.audio.outputLufs) &&
    clipped.audio.outputLufs >= TARGET.loudness - TARGET.loudnessTolerance &&
    clipped.audio.outputLufs <= TARGET.loudness + TARGET.loudnessTolerance,
    `单因子破坏下输出响度 ${clipped.audio.outputLufs} LUFS 应仍在 ${TARGET.loudness}±${TARGET.loudnessTolerance} 合法区间内`,
  );
  assert.ok(
    clipped.audio.outputDbTP > TARGET.truePeak,
    `破坏后真峰值 ${clipped.audio.outputDbTP} dBTP 应大于 ${TARGET.truePeak} dBTP`,
  );
});

test('CLI 入口 tools/verify/phase4-film-verified.mjs 与包装 API 均端到端通过且无逆向依赖', async () => {
  const { stdout: helpOut } = await execFileAsync(process.execPath, [cliPath, '--help'], { cwd: repoRoot });
  assert.match(helpOut, /phase4-film-verified\.mjs/, '--help 应打印用法');

  const { stdout } = await execFileAsync(process.execPath, [cliPath], { cwd: repoRoot });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.exitCode, 0, 'CLI 报告退出码必须为 0');
  assert.equal(parsed.pass, true, 'CLI 报告 pass 必须为 true');
  assert.equal(parsed.pixels.consistent, true, 'CLI 报告正/乱序像素一致');
  assert.equal(parsed.pixels.outOfOrderVerified, true, 'CLI 报告确认并发分片乱序执行');
  assert.equal(parsed.video.blackFrames, 0, 'CLI 报告 0 黑帧');
  assert.equal(parsed.audio.maxBeatErrorSamples, 0, 'CLI 报告最大拍点误差必须为 0');

  const viaWrapper = await buildReport({ sabotage: { loudness: -100 } });
  assert.notEqual(viaWrapper.exitCode, 0, '经 tools/verify 包装调用负向用例必须返回非 0');
  assert.equal(viaWrapper.audio.outputLufs, -Infinity, '包装 RPC 须保真还原 -Infinity');
});

test('CLI --out-dir 缺值/空串/下一参数为标志位时 Fail-Closed 返回非 0', async () => {
  for (const args of [['--out-dir'], ['--out-dir', ''], ['--out-dir', '--verbose']]) {
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, ...args], { cwd: repoRoot }),
      (err) => err.code !== 0 && /--out-dir/.test(String(err.stderr)),
      `参数 ${JSON.stringify(args)} 应触发 Fail-Closed（非 0 退出且提示 --out-dir）`,
    );
  }
});

test('CLI 相对 --out-dir 基于调用方 cwd 解析，不写歪到仓库根', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-cli-outdir-'));
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliPath, '--out-dir', './out'],
      { cwd: tmp },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.exitCode, 0, '相对 --out-dir 正常模式应通过');
    const reportPath = path.join(tmp, 'out', 'p4-film-verified-report.json');
    await assert.doesNotReject(
      () => fs.access(reportPath),
      `报告应写在调用方 cwd 下的 ${reportPath}（旧实现会误写到仓库根）`,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('buildReport 相对 outDir 基于调用方 cwd 解析（仓外 cwd 不写歪到仓库根）', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'p4-api-outdir-'));
  try {
    // 仓外 cwd 起一个子进程调导出 API：--rpc 子进程以仓库根为 cwd 运行，相对路径必须先按调用方 cwd 解析。
    const script = [
      `import { buildReport } from ${JSON.stringify(pathToFileURL(cliPath).href)};`,
      'const report = await buildReport({ outDir: "./out" });',
      'if (report.exitCode !== 0) { console.error(JSON.stringify(report)); process.exit(1); }',
    ].join('\n');
    await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { cwd: tmp });
    const reportPath = path.join(tmp, 'out', 'p4-film-verified-report.json');
    await assert.doesNotReject(
      () => fs.access(reportPath),
      `报告应写在调用方 cwd 下的 ${reportPath}（旧实现会误写到仓库根）`,
    );
    // 绝对 outDir 与缺省 outDir 不受影响：绝对路径原样透传，缺省仍走 runner 的临时目录。
    const abs = path.join(tmp, 'abs-out');
    const script2 = [
      `import { buildReport } from ${JSON.stringify(pathToFileURL(cliPath).href)};`,
      `const report = await buildReport({ outDir: ${JSON.stringify(abs)} });`,
      'if (report.exitCode !== 0) { console.error(JSON.stringify(report)); process.exit(1); }',
    ].join('\n');
    await execFileAsync(process.execPath, ['--input-type=module', '-e', script2], { cwd: tmp });
    await assert.doesNotReject(() => fs.access(path.join(abs, 'p4-film-verified-report.json')), '绝对 outDir 应原样透传');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
