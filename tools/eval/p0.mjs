#!/usr/bin/env node
// 北冥 P0 画风无关通用微基线评测入口：
//   node tools/eval/p0.mjs bank [--json]
//   node tools/eval/p0.mjs check [--tasks P0-1,...] [--max-width 640] [--json]
//   node tools/eval/p0.mjs run --out <dir> [--tasks P0-1,...] [--seeds 1] [--arm baseline|treatment] [--agent-cmd "..."] [--max-turns 8] [--json]
//   node tools/eval/p0.mjs blind-pack --arm-a <dirA> --arm-b <dirB> --out <dir> [--seed <seed>] [--key-out <file>] [--json]
//   node tools/eval/p0.mjs blind-score --sheet <blind-sheet.json> --key <sealed-key.json> [--out <report.json>] [--json]
//   node tools/eval/p0.mjs rejects [--dir <dir>] [--threshold 30] [--json]
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import path from 'node:path';
import { EXIT, isMain, runCli, usageError } from './lib/cli.mjs';
import { sha256File, writeJson } from './lib/files.mjs';
import { packBlind, scoreBlind } from './lib/p0-blind.mjs';
import { P0_BANK_FILE, REPO_ROOT, loadP0Bank, runDeterministicCheck, runP0Benchmark, runSingleSceneProbe, validateP0Bank } from './lib/p0-probe.mjs';
import { REJECT_THRESHOLD, scanRejects } from './lib/p0-score.mjs';
import { redactLocalPaths, toPosix } from './lib/paths.mjs';

function formatBankText(bank, validation) {
  const lines = [
    `P0 通用微基线题库（${bank.bankId}，画风无关=${bank.styleAgnostic}）：${bank.tasks.length} 题，${validation.ok ? '全部合格' : `${validation.errors.length} 处不合格`}`,
    ...bank.tasks.map((t) => `  ${t.id.padEnd(5)} ${t.slug.padEnd(22)} ${t.title}  检查帧 [${t.checkFrames.join(',')}]  预期初始缺陷：${t.expectedInitialDefects.join(', ')}`),
  ];
  if (!validation.ok) lines.push('', '校验错误：', ...validation.errors.map((e) => `  - ${e}`));
  return lines.join('\n');
}

function formatCheckText(res) {
  const lines = [
    `P0 确定性 WebGPU probe 自检：${res.passedTasks}/${res.totalTasks} 通过（耗时 ${res.wallMs}ms）`,
    ...res.results.map((r) => [
      `  ${r.ok ? '✓' : '✗'} ${r.taskId} (${r.slug})  ${r.wallMs}ms`,
      `    坏场景检出：${r.badDetectedDefects.join(', ') || '无'}${r.missingInitialDefects.length ? `  [漏检：${r.missingInitialDefects.join(', ')}]` : ''}`,
      `    好场景清零：${r.goodCleared ? '0 缺陷' : `残留 ${r.goodRemainingDefects.join(', ')} 违例 ${r.goodThresholdViolations.length}`}`,
      ...(r.budgetIssues.length ? [`    预算超标：${JSON.stringify(r.budgetIssues)}`] : []),
    ].join('\n')),
  ];
  return lines.join('\n');
}

function formatBlindScoreText(report) {
  const { arms, ties, judged, totalPairs, correlationCheck: cc } = report;
  const lines = [
    `P0 盲评解封报告（${report.blindId}）：已评 ${judged}/${totalPairs} 组`,
    `  ${arms.armA.name}：胜 ${arms.armA.wins}（胜率 ${arms.armA.winRate ?? '—'}，盲选分 ${arms.armA.blindScore ?? '—'}）`,
    `  ${arms.armB.name}：胜 ${arms.armB.wins}（胜率 ${arms.armB.winRate ?? '—'}，盲选分 ${arms.armB.blindScore ?? '—'}）`,
    `  平局：${ties}（平局率 ${report.tieRate ?? '—'}）`,
    `  反古德哈特检查：goodhart_warning=${cc.goodhart_warning}（机器领先组 ${cc.machineAdvantagePairs}，盲选对齐胜 ${cc.alignedWins} / 平 ${cc.alignedTies} / 反转输 ${cc.contradictions}）`,
    ...cc.warnings.map((w) => `  [GOODHART 告警] ${w}`),
  ];
  return lines.join('\n');
}

function formatRejectsText(res) {
  const lines = [
    `真实人类 review reject 统计：扫描 ${res.scannedFiles} 个记录文件，有效人工驳回 ${res.totalRejectRecords} 条（带帧号问题 ${res.withFrameCount}/${res.totalRejectIssues}）`,
    `  统计门槛：${res.threshold} 条  |  当前缺口：${res.shortfall} 条  |  达标：${res.thresholdMet ? '是' : '否'}`,
    ...res.byCategory.map((c) => `  - ${c.category.padEnd(18)} ${String(c.count).padStart(3)} 条（${Math.round(c.share * 100)}%）${c.sampleFrames.length ? `  示例帧 [${c.sampleFrames.join(',')}]` : ''}`),
  ];
  return lines.join('\n');
}

const subcommands = {
  bank: {
    spec: {
      summary: '校验并列出 5 道画风无关 P0 通用微基线题库',
      usage: 'node tools/eval/p0.mjs bank [--json]',
    },
    async handler() {
      const bank = loadP0Bank(P0_BANK_FILE);
      const validation = validateP0Bank(bank);
      return {
        exitCode: validation.ok ? EXIT.OK : EXIT.CONTRACT,
        data: { bankId: bank.bankId, styleAgnostic: bank.styleAgnostic, ok: validation.ok, errors: validation.errors, tasks: bank.tasks },
        text: formatBankText(bank, validation),
        error: validation.ok ? null : { code: 'bank-invalid', message: validation.errors.join('；'), hint: '修正 evals/p0/tasks.json 或补齐缺失文件' },
      };
    },
  },

  check: {
    spec: {
      summary: '零大模型成本确定性自检：实跑真实 WebGPU probe，验证 5 题坏场景全抓住、好场景全清零',
      usage: 'node tools/eval/p0.mjs check [--tasks P0-1,...] [--max-width 640] [--json]',
      options: {
        tasks: { type: 'list', desc: '仅检查指定题号（逗号分隔，默认全部 5 题）' },
        'max-width': { type: 'number', min: 64, desc: 'probe 渲染最大宽度（像素）' },
      },
    },
    async handler({ opts }, ctx) {
      const res = await runDeterministicCheck({ taskIds: opts.tasks, maxWidth: opts['max-width'], log: ctx.log });
      return {
        exitCode: res.ok ? EXIT.OK : EXIT.CONTRACT,
        data: res,
        text: formatCheckText(res),
        error: res.ok ? null : { code: 'check-failed', message: `${res.totalTasks - res.passedTasks}/${res.totalTasks} 题确定性自检未通过`, hint: '查看每题的 badDetectedDefects 与 goodRemainingDefects' },
      };
    },
  },

  run: {
    spec: {
      summary: '按种子落盘运行单臂评测（需显式 --agent-cmd；或用 --mode starter|reference 跑零模型冒烟）',
      usage: 'node tools/eval/p0.mjs run --out <dir> [--tasks P0-1,...] [--seeds 1] [--arm baseline|treatment] [--agent-cmd "..."] [--max-turns 8] [--mode starter|reference] [--json]',
      options: {
        out: { type: 'string', desc: '输出目录（必填）' },
        tasks: { type: 'list', desc: '仅运行指定题号（默认全部 5 题）' },
        seeds: { type: 'number', min: 1, default: 1, desc: '每题重复种子数' },
        arm: { type: 'string', choices: ['baseline', 'treatment'], default: 'treatment', desc: '实验分组名' },
        'agent-cmd': { type: 'string', desc: '外部 Agent CLI 命令模板（支持 {workspace} {promptFile} {taskId} {seed} {arm} {maxTurns}）' },
        'max-turns': { type: 'number', min: 1, default: 8, desc: '最大收敛轮次预算' },
        'timeout-sec': { type: 'number', min: 10, default: 180, desc: '单次外部 Agent 超时（秒）' },
        'max-width': { type: 'number', min: 64, desc: 'probe 最大渲染宽度' },
        mode: { type: 'string', choices: ['starter', 'reference'], desc: '无 --agent-cmd 时的零大模型流水线冒烟模式' },
      },
    },
    async handler({ opts }, ctx) {
      if (!opts.out) throw usageError('run 必须提供 --out <目录>');
      if (!opts['agent-cmd'] && !opts.mode) {
        throw usageError('请提供 --agent-cmd "<命令>"，或传 --mode starter|reference 进行零大模型成本冒烟（绝不私自调用付费模型）');
      }
      const res = await runP0Benchmark({
        outDir: opts.out,
        taskIds: opts.tasks,
        seeds: opts.seeds,
        arm: opts.arm,
        agentCmd: opts['agent-cmd'] ?? null,
        mode: opts.mode ?? null,
        maxTurns: opts['max-turns'],
        timeoutSec: opts['timeout-sec'],
        maxWidth: opts['max-width'],
        log: ctx.log,
      });
      const armJson = path.join(path.resolve(opts.out), 'arm.json');
      return {
        data: res,
        outputs: [{ path: armJson, sha256: sha256File(armJson), kind: 'p0-arm' }],
        text: `P0 单臂运行完成（arm=${opts.arm}，mode=${res.summary.mode}）：通过 ${res.summary.trackA.passed}/${res.summary.trackA.runs}，轨道 A 均分 ${res.summary.trackA.score ?? '—'} → ${res.outDir}`,
      };
    },
  },

  'blind-pack': {
    spec: {
      summary: '生成防泄露成对盲评包：随机分配 A/B、并排 PNG、blind-sheet.json 与 sealed-key.json',
      usage: 'node tools/eval/p0.mjs blind-pack --arm-a <dirA> --arm-b <dirB> --out <dir> [--seed <seed>] [--key-out <file>] [--json]',
      options: {
        'arm-a': { type: 'string', desc: 'A 组运行目录（如 baseline）' },
        'arm-b': { type: 'string', desc: 'B 组运行目录（如 treatment）' },
        out: { type: 'string', desc: '盲评输出目录' },
        seed: { type: 'string', desc: '随机种子（不传则用密码学真随机）' },
        'key-out': { type: 'string', desc: '密封密钥单独落盘路径（默认 <out>/sealed-key.json）' },
      },
    },
    async handler({ opts }) {
      const packed = packBlind({
        armADir: opts['arm-a'],
        armBDir: opts['arm-b'],
        outDir: opts.out,
        seed: opts.seed,
        keyOut: opts['key-out'],
      });
      return {
        data: {
          blindId: packed.blindId,
          pairCount: packed.pairCount,
          sheetPath: toPosix(packed.sheetPath),
          keyPath: toPosix(packed.keyPath),
        },
        outputs: [
          { path: packed.sheetPath, sha256: sha256File(packed.sheetPath), kind: 'blind-sheet' },
          { path: packed.keyPath, sha256: sha256File(packed.keyPath), kind: 'sealed-key' },
        ],
        text: `已生成盲评包（${packed.blindId}，共 ${packed.pairCount} 组）：\n  盲评表：${toPosix(packed.sheetPath)}\n  密封密钥（严禁发给评审人）：${toPosix(packed.keyPath)}`,
      };
    },
  },

  'blind-score': {
    spec: {
      summary: '解封盲评结果，计算胜率/平局率并执行反古德哈特相关性检查',
      usage: 'node tools/eval/p0.mjs blind-score --sheet <blind-sheet.json> --key <sealed-key.json> [--out <report.json>] [--json]',
      options: {
        sheet: { type: 'string', desc: '已填好的 blind-sheet.json 路径' },
        key: { type: 'string', desc: '对应的 sealed-key.json 路径' },
        out: { type: 'string', desc: '可选：把解封报告写到该 JSON 文件' },
      },
    },
    async handler({ opts }) {
      const report = scoreBlind({ sheetPath: opts.sheet, keyPath: opts.key });
      const outputs = [];
      if (opts.out) {
        const outPath = path.resolve(opts.out);
        writeJson(outPath, redactLocalPaths(report).value);
        outputs.push({ path: outPath, sha256: sha256File(outPath), kind: 'blind-report' });
      }
      return {
        data: report,
        outputs,
        text: formatBlindScoreText(report),
      };
    },
  },

  probe: {
    spec: {
      summary: '对单个场景模块执行真实 WebGPU 试渲（供 Agent 在评测闭环中按 baseline/treatment 分组调用）',
      usage: 'node tools/eval/p0.mjs probe --scene <s01.mjs> --task <P0-1> [--arm baseline|treatment] [--out-dir <dir>] [--max-width 640] [--json]',
      options: {
        scene: { type: 'string', desc: '待试渲的 WebGPU 场景文件（必填）' },
        task: { type: 'string', default: 'P0-1', desc: '对应题号（决定分辨率与检查帧）' },
        arm: { type: 'string', choices: ['baseline', 'treatment'], default: 'treatment', desc: '分组模式：treatment 输出 P1 体检，baseline 仅输出基础像素预览' },
        'out-dir': { type: 'string', desc: '可选：保存试渲 PNG 到该目录' },
        'max-width': { type: 'number', min: 64, desc: '最大渲染宽度（像素）' },
      },
    },
    async handler({ opts }) {
      const res = await runSingleSceneProbe({
        sceneFile: opts.scene,
        taskId: opts.task,
        arm: opts.arm,
        outDir: opts['out-dir'] ?? null,
        maxWidth: opts['max-width'],
      });
      return {
        data: res,
        text: `probe (${res.taskId}, arm=${res.arm}) 完成，共 ${res.frames.length} 帧：\n`
          + res.frames.map((f) => `  f=${f.frame} ${f.preview.width}x${f.preview.height} flat=${f.preview.flat}${f.meta?.warnings ? ` warnings=[${f.meta.warnings.join(',')}]` : ''}`).join('\n'),
      };
    },
  },

  rejects: {
    spec: {
      summary: '扫描指定目录（默认 films/）里的真实人类 review reject 驳回意见并统计距 30 条门槛缺口',
      usage: 'node tools/eval/p0.mjs rejects [--dir <dir>] [--threshold 30] [--json]',
      options: {
        dir: { type: 'string', desc: '要扫描的作品根目录或审片目录（默认 films/）' },
        threshold: { type: 'number', min: 1, default: REJECT_THRESHOLD, desc: '统计样本门槛' },
      },
    },
    async handler({ opts }) {
      const target = opts.dir ? path.resolve(opts.dir) : path.join(REPO_ROOT, 'films');
      const res = scanRejects(target, { threshold: opts.threshold });
      return {
        data: res,
        text: formatRejectsText(res),
      };
    },
  },
};

if (isMain(import.meta.url)) {
  await runCli({
    command: 'tools/eval/p0.mjs',
    summary: '北冥 P0 画风无关通用微基线、双轨计分器、盲评 A/B 协议与驳回理由聚合',
    subcommands,
  });
}
