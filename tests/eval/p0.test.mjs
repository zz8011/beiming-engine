// P0 五题画风无关微基线、双轨计分器、盲评 A/B 协议与驳回理由聚合单测。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../../core/foundation/png.mjs';
import { probeOffscreenGpu } from '../../core/backends/webgpu/host.mjs';
import { buildProbeMeta } from '../../beiming/api/probe-telemetry.mjs';
import {
  CANONICAL_DEFECTS,
  combineDualTrack,
  evaluateTaskDefects,
  scanRejects,
  summarizeTrackA,
} from '../../tools/eval/lib/p0-score.mjs';
import { composeSideBySidePng, packBlind, scoreBlind } from '../../tools/eval/lib/p0-blind.mjs';
import { loadP0Bank, parseStdoutMetrics, reapProcessTree, runExternalAgent, validateP0Bank } from '../../tools/eval/lib/p0-probe.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const P0_CLI = path.join(REPO_ROOT, 'tools/eval/p0.mjs');

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [P0_CLI, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
}

function makeSolidPng(width, height, [r, g, b]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return encodePng({ width, height, data, channels: 4 });
}

function makeArmDir(root, armName, entries) {
  const dir = path.join(root, armName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'arm.json'), JSON.stringify({
    schemaVersion: 1,
    arm: armName,
    tasks: entries.map((e) => e.taskId),
  }, null, 2));
  for (const e of entries) {
    const sub = path.join(dir, e.taskId, `seed-${e.seed ?? 1}`);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'frame.png'), makeSolidPng(96, 54, e.rgb));
    fs.writeFileSync(path.join(sub, 'result.json'), JSON.stringify({
      taskId: e.taskId,
      seed: e.seed ?? 1,
      arm: armName,
      frameFile: 'frame.png',
      machine: {
        allCleared: e.allCleared,
        remainingDefects: e.remainingDefects ?? [],
        defectCount: (e.remainingDefects ?? []).length,
        trackAScore: e.trackAScore,
      },
      metrics: {
        turns: e.turns ?? 1,
        probeCalls: e.probeCalls ?? 2,
        wallMs: e.wallMs ?? 1200,
        tokens: e.tokens ?? null,
      },
    }, null, 2));
  }
  return dir;
}

test('P0 题库校验：5 道画风无关通用微基线题齐全、文件完整、不绑定 films/', () => {
  const bank = loadP0Bank();
  const validation = validateP0Bank(bank);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(bank.styleAgnostic, true);
  assert.deepEqual(
    bank.tasks.map((t) => [t.id, t.slug]),
    [
      ['P0-1', 'framing-edge'],
      ['P0-2', 'occlusion-visibility'],
      ['P0-3', 'exposure-contrast'],
      ['P0-4', 'motion-ground'],
      ['P0-5', 'text-layout'],
    ],
  );
  const raw = JSON.stringify(bank);
  assert.equal(/films\//.test(raw), false, 'P0 题库不得绑定 films/ 中的固定旧片');
  for (const t of bank.tasks) {
    const p0Root = path.join(REPO_ROOT, 'evals/p0');
    assert.equal(fs.existsSync(path.join(p0Root, t.promptFile)), true, `缺少任务书 ${t.promptFile}`);
    assert.equal(fs.existsSync(path.join(p0Root, t.starterScene)), true, `缺少初始坏场景 ${t.starterScene}`);
    assert.equal(fs.existsSync(path.join(p0Root, t.referenceScene)), true, `缺少合格参考场景 ${t.referenceScene}`);
    assert.ok(Array.isArray(t.expectedInitialDefects) && t.expectedInitialDefects.length > 0);
  }
  const cli = runCli(['bank', '--json']);
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const env = JSON.parse(cli.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.data.tasks.length, 5);
});

test('轨道 A 确定性计分器：10 项机器缺陷统计、过程指标与双轨地板标定', () => {
  assert.equal(CANONICAL_DEFECTS.length, 10);
  const task = {
    id: 'P0-5',
    forbiddenDefects: [...CANONICAL_DEFECTS, 'textOverlapHero'],
    thresholds: { allowTextOutside: false, allowTextOverlapHero: false, minTextMargin: 0.03 },
  };
  const badProbe = {
    preview: { flat: false, width: 640, height: 360 },
    meta: {
      tier: 'spatial',
      size: [640, 360],
      warnings: ['textOutside', 'lowFgBgContrast'],
      stats: { p1: 0.02, p50: 0.18, p99: 0.65, clipLow: 0, clipHigh: 0, dynamicRangeStops: 5.0 },
      entities: [{ name: 'hero', role: 'hero', bbox2d: [200, 80, 440, 300], visible: 1, pxArea: 0.22 }],
      texts: [{ id: 'title', text: 'DEMO', bbox2d: [-20, 90, 260, 140], outside: true }],
    },
  };
  const badEval = evaluateTaskDefects([badProbe], task);
  assert.equal(badEval.allCleared, false);
  assert.ok(badEval.remainingDefects.includes('textOutside'));
  assert.ok(badEval.remainingDefects.includes('lowFgBgContrast'));
  assert.ok(badEval.remainingDefects.includes('textOverlapHero'), '文字框压住 hero 必须被检出');
  assert.ok(badEval.trackAScore < 100);

  const goodProbe = {
    preview: { flat: false, width: 640, height: 360 },
    meta: {
      tier: 'spatial',
      size: [640, 360],
      warnings: [],
      stats: { p1: 0.02, p50: 0.22, p99: 0.68, clipLow: 0, clipHigh: 0, dynamicRangeStops: 5.1 },
      entities: [{ name: 'hero', role: 'hero', bbox2d: [260, 120, 520, 310], visible: 1, pxArea: 0.21, margins: [0.4, 0.33, 0.18, 0.13] }],
      texts: [{ id: 'title', text: 'DEMO', bbox2d: [32, 24, 230, 72], outside: false }],
    },
  };
  const goodEval = evaluateTaskDefects([goodProbe], task);
  assert.equal(goodEval.allCleared, true, JSON.stringify(goodEval));
  assert.equal(goodEval.trackAScore, 100);
  assert.equal(goodEval.defectsCleared.textOutside, true);

  const trackA = summarizeTrackA([
    { taskId: 'P0-1', seed: 1, evaluation: goodEval, metrics: { turns: 1, probeCalls: 2, wallMs: 1000, tokens: { input: 500, output: 200 } } },
    { taskId: 'P0-5', seed: 1, evaluation: badEval, metrics: { turns: 4, probeCalls: 7, wallMs: 3000, tokens: null } },
  ]);
  assert.equal(trackA.calibration.role, 'floor-gate');
  assert.equal(trackA.calibration.weight, 0.5);
  assert.equal(trackA.clearRate, 0.5);
  assert.equal(trackA.process.firstPassRate, 0.5);
  assert.equal(trackA.process.meanTurns, 2.5);
  assert.equal(trackA.process.meanProbeCalls, 4.5);
  assert.equal(trackA.process.meanWallMs, 2000);
  assert.equal(trackA.process.tokens.reportedRuns, 1);
  assert.equal(trackA.process.tokens.totalTokens, 700);

  const pending = combineDualTrack(trackA, null);
  assert.equal(pending.status, 'pending-blind-review');
  assert.equal(pending.total, null, '缺少轨道 B 盲选结果时严禁只凭机器分给出总分');
});

test('轨道 B 盲评 A/B 协议：随机配对、并排 PNG 拼接、彻底防泄露与解封计分', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-blind-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const baseDir = makeArmDir(tmp, 'baseline-secret-arm', [
    { taskId: 'P0-1', seed: 1, rgb: [40, 60, 180], allCleared: false, remainingDefects: ['outsideFrame'], trackAScore: 54 },
    { taskId: 'P0-2', seed: 1, rgb: [50, 140, 70], allCleared: false, remainingDefects: ['lowVisible'], trackAScore: 54 },
    { taskId: 'P0-3', seed: 1, rgb: [160, 60, 50], allCleared: true, remainingDefects: [], trackAScore: 100 },
  ]);
  const treatDir = makeArmDir(tmp, 'treatment-p1-probe', [
    { taskId: 'P0-1', seed: 1, rgb: [220, 160, 50], allCleared: true, remainingDefects: [], trackAScore: 100 },
    { taskId: 'P0-2', seed: 1, rgb: [180, 210, 80], allCleared: true, remainingDefects: [], trackAScore: 100 },
    { taskId: 'P0-3', seed: 1, rgb: [200, 120, 200], allCleared: true, remainingDefects: [], trackAScore: 100 },
  ]);

  const out1 = path.join(tmp, 'pack-1');
  const out2 = path.join(tmp, 'pack-2');
  const p1 = packBlind({ armADir: baseDir, armBDir: treatDir, outDir: out1, seed: 'fixed-seed-42' });
  const p2 = packBlind({ armADir: baseDir, armBDir: treatDir, outDir: out2, seed: 'fixed-seed-42' });
  assert.equal(p1.pairCount, 3);
  assert.deepEqual(
    p1.key.pairs,
    p2.key.pairs,
    '相同 --seed 必须复现完全一致的左右随机分配',
  );

  // 防泄露硬检：blind-sheet.json 与图片文件名彻底不含 arm 名与本机路径
  const sheetText = fs.readFileSync(p1.sheetPath, 'utf8');
  assert.equal(/baseline|treatment|secret-arm|p1-probe/i.test(sheetText), false, `blind-sheet 泄露了 arm 名：${sheetText}`);
  assert.equal(/\/Users\/|\/tmp\/|\/var\//i.test(sheetText), false, `blind-sheet 泄露了本机路径：${sheetText}`);
  for (const pair of p1.sheet.pairs) {
    assert.equal(/baseline|treatment/i.test(pair.image), false);
    const pngPath = path.join(out1, pair.image);
    assert.equal(fs.existsSync(pngPath), true);
    const decoded = decodePng(fs.readFileSync(pngPath));
    assert.ok(decoded.width >= 96 * 2, '并排图宽至少为两幅面板之和');
    assert.ok(decoded.height > 54, '并排图含顶部 A/B 标签栏');
  }

  // 正向场景：机器分更好的 treatment 在盲选中也全胜 → goodhart_warning: false
  const alignedSheet = structuredClone(p1.sheet);
  for (const pair of alignedSheet.pairs) {
    const mapping = p1.key.pairs[pair.pairId];
    pair.winner = mapping.A === 'armB' ? 'A' : 'B';
    pair.reason = '构图完整、主背对比清晰';
  }
  const aligned = scoreBlind({ sheet: alignedSheet, key: p1.key });
  assert.equal(aligned.ok, true);
  assert.equal(aligned.arms.armB.wins, 3);
  assert.equal(aligned.arms.armB.winRate, 1);
  assert.equal(aligned.correlationCheck.goodhart_warning, false);

  // 负向反古德哈特场景：机器分大幅变好的 treatment，在盲选中输给 baseline → goodhart_warning: true!
  const goodhartSheet = structuredClone(p1.sheet);
  for (const pair of goodhartSheet.pairs) {
    const mapping = p1.key.pairs[pair.pairId];
    pair.winner = mapping.A === 'armA' ? 'A' : 'B';
    pair.reason = '机器指标虽绿，但画面僵硬且观感不如对照';
  }
  const goodhart = scoreBlind({ sheet: goodhartSheet, key: p1.key });
  assert.equal(goodhart.correlationCheck.goodhart_warning, true, '机器涨分但盲选输了必须显式触发 goodhart_warning');
  assert.ok(goodhart.correlationCheck.contradictions >= 2);
  assert.ok(goodhart.correlationCheck.warnings.length > 0);

  // CLI 端到端 blind-pack + blind-score
  const cliPack = runCli(['blind-pack', '--arm-a', baseDir, '--arm-b', treatDir, '--out', path.join(tmp, 'cli-pack'), '--seed', 's99', '--json']);
  assert.equal(cliPack.status, 0, cliPack.stderr || cliPack.stdout);
  const packData = JSON.parse(cliPack.stdout).data;
  const filledSheet = JSON.parse(fs.readFileSync(packData.sheetPath, 'utf8'));
  for (const pair of filledSheet.pairs) {
    pair.winner = 'tie';
    pair.reason = '两者持平';
  }
  fs.writeFileSync(packData.sheetPath, JSON.stringify(filledSheet, null, 2));
  const reportOut = path.join(tmp, 'blind-report.json');
  const cliScore = runCli(['blind-score', '--sheet', packData.sheetPath, '--key', packData.keyPath, '--out', reportOut, '--json']);
  assert.equal(cliScore.status, 0, cliScore.stderr || cliScore.stdout);
  const scoreEnv = JSON.parse(cliScore.stdout);
  assert.equal(scoreEnv.data.ties, 3);
  assert.equal(scoreEnv.data.correlationCheck.goodhart_warning, true, '机器大幅涨分但盲选全平未赢时也应触发 goodhart_warning');
  assert.equal(fs.existsSync(reportOut), true);
});

test('真实人工驳回理由聚合（rejects）：过滤非人工/approve，按帧号与类别统计并报 30 条缺口', (t) => {
  // 实仓 films/ 目录扫描（不造假数据）
  const repoScan = scanRejects(path.join(REPO_ROOT, 'films'));
  assert.equal(repoScan.threshold, 30);
  assert.equal(repoScan.totalRejectRecords + repoScan.shortfall, 30);

  // 合成混合审片记录：approve / AI note / 2 条人工 reject（含帧号）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-rejects-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const r1 = path.join(tmp, 'film-a', 'review');
  const r2 = path.join(tmp, 'film-b', 'review');
  fs.mkdirSync(r1, { recursive: true });
  fs.mkdirSync(r2, { recursive: true });

  fs.writeFileSync(path.join(r1, 'look-2026-12-01.json'), JSON.stringify({
    film: 'film-a', gate: 'look', decision: 'approve', reviewer: { kind: 'human', name: 'director' }, quote: '可以通过',
  }));
  fs.writeFileSync(path.join(r1, 'note-2026-12-02.json'), JSON.stringify({
    film: 'film-a', gate: 'look', decision: 'comment', reviewer: { kind: 'ai', name: 'agent' }, notes: '12: AI 自检',
  }));
  fs.writeFileSync(path.join(r1, 'look-2026-12-03.json'), JSON.stringify({
    film: 'film-a', gate: 'look', decision: 'reject', reviewer: { kind: 'human', name: 'director' },
    quote: '构图切边且太暗', mustChange: '24: 主体切边出画；72: 暗部死黑对比不够', evidenceFrames: [24, 72],
  }));
  fs.writeFileSync(path.join(r2, 'animatic-2026-12-04.json'), JSON.stringify({
    film: 'film-b', gate: 'animatic', decision: 'reject', reviewer: { kind: 'human', name: 'director' },
    quote: '穿地并且标题压住主角', mustChange: 'F48: 物体穿地；96: 标题文字压住主体', evidenceFrames: [48, 96],
  }));

  const res = scanRejects(tmp);
  assert.equal(res.totalRejectRecords, 2);
  assert.equal(res.shortfall, 28);
  assert.equal(res.thresholdMet, false);
  assert.equal(res.totalRejectIssues, 4);
  assert.equal(res.withFrameCount, 4);
  const cats = Object.fromEntries(res.byCategory.map((c) => [c.category, c.count]));
  assert.equal(cats.framing, 1);
  assert.equal(cats.exposure_contrast, 1);
  assert.equal(cats.motion_physics, 1);
  assert.equal(cats.text_layout, 1);

  const cli = runCli(['rejects', '--dir', tmp, '--json']);
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const env = JSON.parse(cli.stdout);
  assert.equal(env.data.totalRejectRecords, 2);
  assert.equal(env.data.shortfall, 28);
});

test('CLI 参数护栏：--help 退出 0、非法参数退出 2、run 未给 --agent-cmd 不私自调模型', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /bank/);
  assert.match(help.stdout, /check/);
  assert.match(help.stdout, /blind-pack/);
  assert.match(help.stdout, /blind-score/);
  assert.match(help.stdout, /rejects/);

  const badSub = runCli(['nope-cmd']);
  assert.equal(badSub.status, 2);

  const noAgent = runCli(['run', '--out', '/tmp/beiming-p0-unused', '--arm', 'baseline']);
  assert.equal(noAgent.status, 2, '未传 --agent-cmd 且未指定 --mode 时必须退出 2 拒绝静默运行');
});

test('反作弊护栏与边界条件：删除 texts/entities/静止帧均判不合格；RGB8 PNG 拼接与 30 条驳回达标', (t) => {
  // 1. 删除 texts 或降级 pixel 逃避空间检查均被拦截
  const p05Task = {
    id: 'P0-5',
    forbiddenDefects: [...CANONICAL_DEFECTS, 'textOverlapHero'],
    thresholds: { requireSpatial: true, minEntityCount: 1, minTextCount: 2 },
  };
  const strippedTexts = evaluateTaskDefects([{
    preview: { flat: false, width: 640, height: 360 },
    meta: { tier: 'spatial', size: [640, 360], warnings: [], entities: [{ name: 'hero', role: 'hero', bbox2d: [100, 100, 200, 200] }], texts: [] },
  }], p05Task);
  assert.equal(strippedTexts.allCleared, false);
  assert.ok(strippedTexts.thresholdViolations.some((v) => v.rule === 'minTextCount'));

  const strippedSpatial = evaluateTaskDefects([{
    preview: { flat: false, width: 640, height: 360 },
    meta: { tier: 'pixel', size: [640, 360], warnings: [] },
  }], p05Task);
  assert.equal(strippedSpatial.allCleared, false);
  assert.ok(strippedSpatial.thresholdViolations.some((v) => v.rule === 'requireSpatial'));

  // 2. 运动题全部帧哈希相同（静止作弊）被拦截
  const p04Task = { id: 'P0-4', forbiddenDefects: CANONICAL_DEFECTS, thresholds: { requireMotion: true } };
  const staticMotion = evaluateTaskDefects([
    { frame: 0, preview: { flat: false, sha256: 'same-hash' }, meta: { tier: 'spatial', warnings: [] } },
    { frame: 8, preview: { flat: false, sha256: 'same-hash' }, meta: { tier: 'spatial', warnings: [] } },
  ], p04Task);
  assert.equal(staticMotion.allCleared, false);
  assert.ok(staticMotion.thresholdViolations.some((v) => v.rule === 'requireMotion'));

  // 3. 3 通道 RGB8 PNG + 不同尺寸输入可正常拼接为并排对比 PNG
  const rgbA = encodePng({ width: 80, height: 45, channels: 3, data: new Uint8Array(80 * 45 * 3).fill(60) });
  const rgbB = encodePng({ width: 120, height: 68, channels: 3, data: new Uint8Array(120 * 68 * 3).fill(180) });
  const merged = decodePng(composeSideBySidePng(rgbA, rgbB));
  assert.ok(merged.width >= 240 && merged.height > 68);

  // 4. blindId 不匹配与非法 winner 必须拒绝
  assert.throws(() => scoreBlind({ sheet: { blindId: 'a', pairs: [] }, key: { blindId: 'b', pairs: {} } }), /不匹配/);
  assert.throws(() => scoreBlind({
    sheet: { blindId: 'x', pairs: [{ pairId: 'pair-01', taskId: 'P0-1', winner: 'C' }] },
    key: { blindId: 'x', arms: { armA: 'base', armB: 'treat' }, pairs: { 'pair-01': { taskId: 'P0-1', A: 'armA', B: 'armB' } } },
  }), /只能是 A \/ B \/ tie/);

  // 5. 30 条真实人类 reject 达标时 shortfall 为 0
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-rejects30-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const rDir = path.join(tmp, 'sample', 'review');
  fs.mkdirSync(rDir, { recursive: true });
  for (let i = 1; i <= 30; i++) {
    fs.writeFileSync(path.join(rDir, `look-2026-12-${String(i).padStart(2, '0')}.json`), JSON.stringify({
      film: 'sample', gate: 'look', decision: 'reject', reviewer: { kind: 'human', name: 'director' },
      quote: `第 ${i} 帧构图偏心`, mustChange: `${i}: 构图切边`, evidenceFrames: [i],
    }));
  }
  const full = scanRejects(tmp);
  assert.equal(full.totalRejectRecords, 30);
  assert.equal(full.shortfall, 0);
  assert.equal(full.thresholdMet, true);

  // 6. combineDualTrack 合并轨道 A 与轨道 B：未告警为 final，触发古德哈特为 goodhart-flagged
  const mockA = { score: 90 };
  const okDual = combineDualTrack(mockA, { arms: { armB: { blindScore: 80 } }, correlationCheck: { goodhart_warning: false } });
  assert.equal(okDual.status, 'final');
  assert.equal(okDual.total, 85);
  const badDual = combineDualTrack(mockA, { arms: { armB: { blindScore: 20 } }, correlationCheck: { goodhart_warning: true } });
  assert.equal(badDual.status, 'goodhart-flagged');
  assert.equal(badDual.goodhart_warning, true);
});

test('回归：p0-score 对齐 buildProbeMeta 截断态（entityCount）与 Level 2/2.5 精简态（minMargin / text.overlaps）', () => {
  // 构造双色非纯色非死黑非过曝 RGBA8 像素（8x8，左暗右亮，dynamicRangeStops > 2）
  const pixels = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) {
    const v = i < 32 ? 32 : 180;
    pixels[i * 4] = v; pixels[i * 4 + 1] = v; pixels[i * 4 + 2] = v; pixels[i * 4 + 3] = 255;
  }

  // 1. 高实体高压截断态：entityCount=80 但 entities.length 被预算截断，minEntityCount=40 必须读 entityCount 而不误报
  const manyEntities = Array.from({ length: 80 }, (_, i) => ({
    name: `assembly_structural_part_${String(i).padStart(2, '0')}`,
    role: i === 0 ? 'hero' : undefined,
    bbox2d: [120, 80, 320, 260],
    margins: [0.1875, 0.222, 0.5, 0.278],
    pxArea: 0.15,
    visible: 1,
    fgBgLumaContrast: { fgLumaP50: 0.35, bgLumaP50: 0.02, contrastRatio: 5.7, lumaDeltaStops: 4.1, lowContrast: false },
  }));
  const metaTrunc = buildProbeMeta({
    width: 640,
    height: 360,
    pixels,
    telemetry: { spatial: { tier: 'spatial', entities: manyEntities, texts: [], warnings: [] } },
  });
  assert.equal(metaTrunc.entityCount, 80);
  assert.ok(metaTrunc.entities.length < 40, `期望预算截断后返回实体数 < 40，实际 ${metaTrunc.entities.length}`);
  const evalTrunc = evaluateTaskDefects([{ preview: { flat: false, width: 640, height: 360 }, meta: metaTrunc }], {
    id: 'P0-1',
    forbiddenDefects: CANONICAL_DEFECTS,
    thresholds: { requireSpatial: true, minEntityCount: 40, minHeroMargin: 0.05 },
  });
  assert.equal(evalTrunc.allCleared, true, `高实体截断态不应误报 minEntityCount：${JSON.stringify(evalTrunc.thresholdViolations)}`);

  // 2. Level 2/2.5 精简态（剥离 margins/bbox2d 只留 minMargin）：hero minMargin=0.01 < 0.05 必须被抓出
  const tightEntities = Array.from({ length: 14 }, (_, i) => ({
    name: `item_${String(i).padStart(2, '0')}`,
    role: i === 0 ? 'hero' : undefined,
    bbox2d: i === 0 ? [6.4, 60, 260, 260] : [200, 100, 340, 240],
    margins: i === 0 ? [0.01, 0.167, 0.594, 0.278] : [0.31, 0.28, 0.47, 0.33],
    pxArea: 0.18,
    visible: 1,
    fgBgLumaContrast: { fgLumaP50: 0.35, bgLumaP50: 0.02, contrastRatio: 5.7, lumaDeltaStops: 4.1, lowContrast: false },
  }));
  const metaTight = buildProbeMeta({
    width: 640,
    height: 360,
    pixels,
    telemetry: { spatial: { tier: 'spatial', entities: tightEntities, texts: [], warnings: [] } },
  });
  const heroRow = metaTight.entities.find((e) => e.role === 'hero');
  assert.ok(heroRow && heroRow.margins === undefined && typeof heroRow.minMargin === 'number', `预期 Level 2/2.5 精简态仅保留 minMargin，收到 ${JSON.stringify(heroRow)}`);
  const evalTight = evaluateTaskDefects([{ preview: { flat: false, width: 640, height: 360 }, meta: metaTight }], {
    id: 'P0-1',
    forbiddenDefects: CANONICAL_DEFECTS,
    thresholds: { requireSpatial: true, minEntityCount: 1, minHeroMargin: 0.05 },
  });
  assert.equal(evalTight.allCleared, false, 'Level 2/2.5 下 hero minMargin=0.01 < 0.05 不得静默放行');
  assert.ok(evalTight.thresholdViolations.some((v) => v.rule === 'minHeroMargin'));

  // 3. 精简文字项不含 bbox2d 时，t.overlaps 仍能兜底检出 textOverlapHero
  const evalOverlapFallback = evaluateTaskDefects([{
    preview: { flat: false, width: 640, height: 360 },
    meta: {
      tier: 'spatial',
      size: [640, 360],
      entityCount: 1,
      warnings: [],
      entities: [{ name: 'hero', role: 'hero', minMargin: 0.2 }],
      texts: [{ id: 'subtitle', outside: false, overlaps: ['hero'] }],
    },
  }], {
    id: 'P0-5',
    forbiddenDefects: [...CANONICAL_DEFECTS, 'textOverlapHero'],
    thresholds: { requireSpatial: true, minEntityCount: 1, minTextCount: 1 },
  });
  assert.equal(evalOverlapFallback.allCleared, false);
  assert.ok(evalOverlapFallback.remainingDefects.includes('textOverlapHero'));
});

test('实跑 WebGPU：p0.mjs check 5 题坏场景全抓/好场景全清零；run --agent-cmd 零模型替身闭环落盘', async (t) => {
  const gpu = await probeOffscreenGpu();
  if (!gpu.available) return t.skip(`Dawn WebGPU 不可用：${gpu.reason}`);

  const check = runCli(['check', '--json']);
  assert.equal(check.status, 0, check.stderr || check.stdout);
  const checkEnv = JSON.parse(check.stdout);
  assert.equal(checkEnv.ok, true);
  assert.equal(checkEnv.data.passedTasks, 5);
  assert.equal(checkEnv.data.totalTasks, 5);
  for (const r of checkEnv.data.results) {
    assert.equal(r.badCaught, true, `${r.taskId} 坏场景应抓出预期缺陷：${JSON.stringify(r)}`);
    assert.equal(r.goodCleared, true, `${r.taskId} 好场景应 0 缺陷清零：${JSON.stringify(r)}`);
    assert.equal(r.budgetIssues.length, 0, `${r.taskId} meta 预算超标：${JSON.stringify(r.budgetIssues)}`);
  }

  // 用本地零成本 Node 脚本模拟外部 Agent CLI，验证 --agent-cmd 模板替换、metrics 上报与 frame.png 落盘
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-agent-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const refScene = path.join(REPO_ROOT, 'evals/p0/scenes/P0-1.good.mjs');
  const stubAgent = path.join(tmp, 'stub-agent.mjs');
  fs.writeFileSync(stubAgent, `import fs from 'node:fs';
import path from 'node:path';
fs.copyFileSync(${JSON.stringify(refScene)}, path.join(process.env.BEIMING_P0_WORKSPACE, 's01.mjs'));
console.log(JSON.stringify({ p0Metrics: { turns: 2, probeCalls: 3, tokens: { input: 900, output: 300 } } }));
`);
  const outDir = path.join(tmp, 'treat');
  const run = runCli([
    'run', '--out', outDir, '--arm', 'treatment', '--tasks', 'P0-1', '--seeds', '1',
    '--agent-cmd', `${JSON.stringify(process.execPath)} ${JSON.stringify(stubAgent)}`, '--json',
  ]);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const runData = JSON.parse(run.stdout).data;
  assert.equal(runData.summary.trackA.passed, 1);
  assert.equal(runData.summary.trackA.process.meanTurns, 2);
  assert.equal(runData.summary.trackA.process.meanProbeCalls, 3);
  assert.equal(runData.summary.trackA.process.tokens.totalTokens, 1200);
  const pngPath = path.join(outDir, 'P0-1', 'seed-1', 'frame.png');
  assert.equal(fs.existsSync(pngPath), true);
  const decoded = decodePng(fs.readFileSync(pngPath));
  assert.deepEqual([decoded.width, decoded.height], [640, 360]);

  // 验证 p0.mjs probe --arm baseline vs treatment 分组隔离，以及 Claude Code JSON 格式指标解析
  const probeScene = path.join(tmp, 's01.mjs');
  fs.copyFileSync(path.join(REPO_ROOT, 'evals/p0/scenes/P0-1.bad.mjs'), probeScene);
  const pTreat = runCli(['probe', '--scene', probeScene, '--task', 'P0-1', '--arm', 'treatment', '--out-dir', path.join(tmp, 'pv-t'), '--json']);
  assert.equal(pTreat.status, 0, pTreat.stderr || pTreat.stdout);
  const treatMeta = JSON.parse(pTreat.stdout).data.frames[0].meta;
  assert.equal(treatMeta.tier, 'spatial');
  assert.ok(treatMeta.warnings.includes('outsideFrame'));

  const pBase = runCli(['probe', '--scene', probeScene, '--task', 'P0-1', '--arm', 'baseline', '--out-dir', path.join(tmp, 'pv-b'), '--json']);
  assert.equal(pBase.status, 0, pBase.stderr || pBase.stdout);
  const baseFrame = JSON.parse(pBase.stdout).data.frames[0];
  assert.equal(baseFrame.meta.tier, undefined, 'baseline 组不得暴露 P1 空间体检');
  assert.equal(baseFrame.meta.warnings, undefined);
  assert.equal(fs.existsSync(baseFrame.preview.png), true);

  // 验证 Claude Code `--output-format json` 数组结构解析（turns / tokens / costUsd）
  const parsed = parseStdoutMetrics(JSON.stringify([
    { type: 'system', subtype: 'init' },
    {
      type: 'result',
      num_turns: 5,
      total_cost_usd: 0.0402958,
      usage: { input_tokens: 6, cache_creation_input_tokens: 7264, cache_read_input_tokens: 19978, output_tokens: 923 },
      modelUsage: { 'claude-sonnet-5-5': {} },
    },
  ]));
  assert.equal(parsed.turns, 5);
  assert.equal(parsed.tokens.total, 28171);
  assert.equal(parsed.costUsd, 0.040296);
  assert.equal(parsed.model, 'claude-sonnet-5-5');
});

test('BE-PR262-P2-6：runExternalAgent 超时后回收整棵子/孙进程组（免疫 SIGTERM 孙进程不残留）', { skip: process.platform === 'win32' ? 'POSIX 进程组信号语义' : false }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-p0-reap-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'grandchild.pid');
  const promptFile = path.join(tmp, 'TASK.md');
  fs.writeFileSync(promptFile, '# task\n');
  const grandchildScript = path.join(tmp, 'gc.js');
  fs.writeFileSync(grandchildScript, `
const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
setInterval(() => {}, 60000);
`);
  const parentScript = path.join(tmp, 'parent.js');
  fs.writeFileSync(parentScript, `
const { spawn } = require('node:child_process');
spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: 'inherit' });
setInterval(() => {}, 60000);
`);

  let gcPid = 0;
  t.after(() => {
    if (gcPid > 0) {
      try { process.kill(gcPid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  });

  const res = await runExternalAgent(
    `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)}`,
    { workspace: tmp, promptFile, taskId: 'P0-1', seed: 1, arm: 'treatment', maxTurns: 1, runDir: tmp },
    1500,
  );
  assert.equal(res.timedOut, true, '子进程挂起应触发超时');
  gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(gcPid) && gcPid > 0, `应记录合法孙进程 PID，实际：${gcPid}`);

  const isGone = (pid) => {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const state = stat[stat.lastIndexOf(')') + 2];
      if (state === 'Z' || state === 'X') return true;
    } catch (err) {
      if (err?.code === 'ESRCH' || err?.code === 'ENOENT') return true;
    }
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return err?.code === 'ESRCH';
    }
  };
  let dead = false;
  for (let i = 0; i < 40; i++) {
    if (isGone(gcPid)) { dead = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(dead, true, `runExternalAgent 超时后孙进程 PID=${gcPid} 必须已被回收`);
});



test('BE296-P2-3：win32 taskkill /PID /T /F 进程树回收分支（平台与 spawn 注入，任意宿主真实覆盖）', () => {
  const makeChild = () => { const calls = []; return { pid: 4242, calls, kill(sig) { calls.push(sig); } }; };
  const opts = { stdio: 'ignore', windowsHide: true, timeout: 10_000 };

  // taskkill 成功（0）与“进程已不存在”（128）都算回收完成，不得再补刀
  for (const status of [0, 128]) {
    const calls = [];
    const child = makeChild();
    reapProcessTree(child, { platform: 'win32', spawnSync: (...args) => { calls.push(args); return { status, error: null }; } });
    assert.deepEqual(calls, [['taskkill', ['/PID', '4242', '/T', '/F'], opts]], '参数必须逐项精确');
    assert.deepEqual(child.calls, [], `taskkill status=${status} 时不得再 child.kill`);
  }

  // 失败容错：非 0/128、带 error、直接抛异常，三种情况都必须回落到 child.kill('SIGKILL')
  const failures = [
    ['非 0 退出码', () => ({ status: 1, error: null })],
    ['返回 error', () => ({ status: null, error: new Error('ENOENT') })],
    // 现实中 taskkill 找不到时会给出 status 0 + error，只看退出码会漏杀
    ['status 0 但带 error', () => ({ status: 0, error: new Error('spawnSync taskkill ENOENT') })],
    ['spawn 抛异常', () => { throw new Error('spawn taskkill ENOENT'); }],
  ];
  for (const [name, impl] of failures) {
    const child = makeChild();
    reapProcessTree(child, { platform: 'win32', spawnSync: impl });
    assert.deepEqual(child.calls, ['SIGKILL'], `${name}：必须回落到 child.kill('SIGKILL')`);
  }
  // child.kill 自身抛异常（进程已退出）也不得外抛
  reapProcessTree({ pid: 7, kill() { throw new Error('ESRCH'); } }, { platform: 'win32', spawnSync: () => { throw new Error('x'); } });

  // 无 pid 的子进程：不触碰 taskkill，也不抛
  const calls = [];
  reapProcessTree({ pid: 0 }, { platform: 'win32', spawnSync: (...args) => { calls.push(args); } });
  reapProcessTree(undefined, { platform: 'win32', spawnSync: (...args) => { calls.push(args); } });
  assert.deepEqual(calls, []);
});
