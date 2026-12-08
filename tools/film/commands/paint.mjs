// 北冥仓库 · 绘制贴图的花费审批：先出计划（paint-plan），人批准（paint-approve），后台按批准执行（paint-act），只读查看（paint-status）。
// 库函数在 lib/spend.mjs（计划、审批单、台账、成败记忆）和 lib/paint-task.mjs（后台任务）；这里只有参数声明、说明和时钟。
// paint-approve 不进 MCP：批准花钱只能来自人的原话，agent 直接调的入口不能有它（见 tools/film/README.md）。
import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_KINDS } from '../../../engine/production/vocab.js';
import { EXIT, FilmError } from '../lib/exit.mjs';
import { sourceOf } from '../lib/gates.mjs';
import { listJobs, startJob } from '../lib/jobs.mjs';
import { envelope } from '../lib/output.mjs';
import { loadFilm } from '../lib/spec.mjs';
import {
  APPROVAL_NAME, buildApproval, createPlan, fromMicro, listPlans, modelRef, paintArgv, preflightAct, readLedgers, readMemory, readPlan,
  removeLedger, spentMicro, toMicro, validateApproval, writeApproval,
} from '../lib/spend.mjs';

const film = { key: 'filmDir', name: '作品目录', describe: '作品目录', required: true, path: true };
const planId = { key: 'planId', name: '计划号', describe: 'paint-plan 报的 16 位计划号', required: true };

export const paintPlanSpec = {
  positionals: [film, { key: 'model', name: '模型.glb', describe: 'glTF 二进制模型（要在仓库里）', required: true, path: true }],
  options: {
    '--backend': { type: 'enum', values: ['procedural', 'comfyui'], arg: '<名>', help: '出图后端，默认 comfyui' },
    '--workflow': { type: 'string', arg: '<文件>', path: true, help: 'ComfyUI 工作流 JSON' },
    '--local-url': { type: 'string', arg: '<地址>', help: '本机出图服务地址' },
    '--timeout-ms': { type: 'int', arg: '<毫秒>', help: '每视角时限' },
    '--prompt': { type: 'string', arg: '<文字>', help: '提示词' },
    '--negative': { type: 'string', arg: '<文字>', help: '反向提示词' },
    '--seed': { type: 'int', arg: '<整数>', help: '种子' },
    '--views': { type: 'int', arg: '<个数>', help: '视角上限' },
    '--view-size': { type: 'int', arg: '<像素>', help: '画面宽' },
    '--atlas-size': { type: 'int', arg: '<像素>', help: '贴图边长' },
    '--gpu': { type: 'string', arg: '<策略>', help: '显卡策略' },
    '--budget-usd': { type: 'number', min: 0, arg: '<美元>', help: '总预算（含已花），默认 0' },
  },
};
export const paintApproveSpec = {
  positionals: [film, planId],
  options: {
    '--max-spend-usd': { type: 'number', min: 0, arg: '<美元>', help: '批准的最高花费（必填）' },
    '--quote': { type: 'string', arg: '<原话>', help: '人批准时的原话，逐字（必填）' },
    '--source': { type: 'string', arg: '<出处>', help: '原话出处：会话 / 日期 / 消息位置（必填）' },
    '--source-kind': { type: 'enum', values: [...SOURCE_KINDS], arg: '<种类>', help: '出处种类（默认 session）' },
    '--said-at': { type: 'string', arg: '<ISO 时间>', help: '说这句话的时间（默认记录时刻）' },
    '--approver': { type: 'string', arg: '<名字>', help: '批准人（默认「用户」）' },
  },
};
export const paintActSpec = {
  positionals: [film, planId],
  options: { '--approval': { type: 'string', arg: '<文件名>', help: 'approvals/ 下的审批单文件名（估算为 0 时可省）' } },
};
export const paintStatusSpec = { positionals: [film], options: {} };

export const PAINT_PLAN_DOC = {
  summary: '只读地算出绘制贴图要出几张图、花多少钱，存成计划',
  usage: ['npm run film -- paint-plan <作品目录> <模型.glb> [--backend procedural|comfyui] [--workflow 文件] [绘制选项…] [--budget-usd 美元] [--json]'],
  description: [
    '两次干跑绘制命令（不联系出图服务、不起浏览器），按后端报的单价算估算，计划存到 <作品>/out/paint-plans/<计划号>.json。',
    '估算为 0 的计划直接 film paint-act；大于 0 的先由人批准（film paint-approve）。环境变量里的 BEIMING_PAINT_*、COMFY_URL 不算数，只认命令行选项。',
  ],
  exitCodes: { 0: '已出计划', 2: '用法错误（含模型不在仓库里、绘制选项不对）', 3: '缺外部环境（如 comfyui 没给工作流）', 4: '作品没声明 AI 生成内容、工作流不合格' },
};
export const PAINT_APPROVE_DOC = {
  summary: '把人批准花钱的原话记成审批单（approvals/spend-<日期>.json）',
  usage: ['npm run film -- paint-approve <作品目录> <计划号> --max-spend-usd <美元> --quote "<原话>" --source "<出处>" [--source-kind 种类] [--said-at ISO 时间] [--approver 名字] [--json]'],
  description: ['只记人的原话，agent 不能自己批；额度不能低于计划估算，也不能超过剩余预算。审批单随作品提交，只增不改，每张只用一次。'],
  exitCodes: { 0: '已记审批单', 2: '用法错误（没有这份计划、缺原话或出处）', 4: '审批单不合格或超预算' },
};
export const PAINT_ACT_DOC = {
  summary: '核对计划与审批后，在后台任务里绘制贴图',
  usage: ['npm run film -- paint-act <作品目录> <计划号> [--approval spend-<日期>.json] [--json]'],
  description: [
    '先重新干跑核对计划还有效、审批单合格、额度和预算够，再启动后台任务并立刻返回任务号；用 film job-status <作品> <任务号> --wait 等结果。',
    '后台任务最多只出核对时算出的张数（不超过计划），到了上限就停；花费按实际向出图后端发出的请求数结算，失败和被取消的那次也算。',
  ],
  exitCodes: { 0: '已启动', 2: '用法错误（没有这份计划或审批单）', 4: '计划过期（模型或参数变了、要出的图比计划多）、要审批、审批不合格、超额度或超预算', 5: '作品已有活动任务' },
};
export const PAINT_STATUS_DOC = {
  summary: '只读列出绘制计划、审批、花费、后台任务和绘制会话',
  usage: ['npm run film -- paint-status <作品目录> [--json]'],
  exitCodes: { 0: '查询成功', 2: '用法错误', 4: '成败记忆或台账读不出来' },
};

const KEYS = ['backend', 'workflow', 'localUrl', 'timeoutMs', 'prompt', 'negative', 'seed', 'views', 'viewSize', 'atlasSize', 'gpu'];

export async function paintPlanCommand(opts, [filmDir, model]) {
  // 记录时间要用真实时间，库函数一律由调用方传入 now
  const now = new Date();
  const f = loadFilm(filmDir);
  const ref = modelRef(model);
  const argv = paintArgv(ref.path, Object.fromEntries(KEYS.map(k => [k, opts[k]])));
  const r = await createPlan({ filmDir: path.resolve(filmDir), film: f, model: ref, argv, budgetUsd: opts.budgetUsd ?? 0, now });
  const { plan } = r;
  const next = plan.approvalRequired
    ? `要先由人批准：film paint-approve ${filmDir} ${plan.id} --max-spend-usd <美元> --quote "<原话>" --source "<出处>"`
    : `不用审批，直接：film paint-act ${filmDir} ${plan.id}`;
  const human = [
    `计划 ${plan.id}：最多出 ${plan.calls} 张视角图（共 ${plan.views} 个，已画 ${plan.recorded}），单价 ${plan.unitUsd} 美元，估算 ${plan.estimateUsd} 美元。`,
    `预算 ${plan.budgetUsd} 美元，已花 ${r.spentUsd}，剩余 ${r.remainingUsd}${r.overBudget ? '（估算超过剩余预算，批准时会被拦下）' : ''}。`,
    ...plan.warnings.map(w => `提醒：${w.message}。${w.hint}`),
    next,
  ].join('\n');
  return {
    env: envelope({ command: 'film paint-plan', warnings: plan.warnings, data: { plan, file: r.file, spentUsd: r.spentUsd, remainingUsd: r.remainingUsd, overBudget: r.overBudget } }),
    human,
  };
}

export function paintApproveCommand(opts, [filmDir, id]) {
  // 记录时间要用真实时间，库函数一律由调用方传入 now
  const now = new Date();
  const dir = path.resolve(filmDir);
  const f = loadFilm(filmDir);
  const plan = readPlan(dir, id);
  if (!opts.quote || !opts.source) throw new FilmError(EXIT.USAGE, 'paint-approve-quote', '审批要记人的原话和出处', '加 --quote "<人的原话>" --source "<出处>"');
  if (opts.maxSpendUsd === undefined) throw new FilmError(EXIT.USAGE, 'paint-approve-max', '审批要写批准的最高花费', '加 --max-spend-usd <美元>');
  const source = sourceOf(opts.source, { kind: opts.sourceKind || 'session', at: opts.saidAt || null }, now);
  const rec = buildApproval({ film: f.id, plan, maxSpendUsd: opts.maxSpendUsd, quote: opts.quote, source, approver: opts.approver ?? '用户', now });
  const [problem] = validateApproval(rec, { filmId: f.id });
  if (problem) throw new FilmError(EXIT.CONTRACT, 'paint-approval-invalid', problem, '花钱只记人的原话；agent 自己的判断不能当批准');
  const spent = spentMicro(dir), remaining = toMicro(plan.budgetUsd) - spent;
  if (toMicro(opts.maxSpendUsd) > remaining) {
    throw new FilmError(EXIT.CONTRACT, 'paint-over-budget',
      `批准额度 ${opts.maxSpendUsd} 超过剩余预算 ${fromMicro(remaining)}（预算 ${plan.budgetUsd}，已花 ${fromMicro(spent)}）`, '加大 --budget-usd 重新出计划，或降低批准额度');
  }
  const w = writeApproval(dir, rec);
  return {
    env: envelope({ command: 'film paint-approve', data: { file: w.file, sha256: w.sha256, plan: plan.id, maxSpendUsd: opts.maxSpendUsd } }),
    human: `已记审批单 ${w.file}；下一步：film paint-act ${filmDir} ${plan.id} --approval ${path.basename(w.file)}`,
  };
}

export async function paintActCommand(opts, [filmDir, id]) {
  const dir = path.resolve(filmDir);
  const f = loadFilm(filmDir);
  const plan = readPlan(dir, id);
  const pre = await preflightAct({ filmDir: dir, film: f, plan, approvalName: opts.approval ?? null });
  let job;
  try {
    job = await startJob(dir, { kind: 'paint', module: 'tools/film/lib/paint-task.mjs', export: 'paintTask', args: { plan: plan.id, approval: pre.approval, calls: pre.calls, ledger: pre.ledger } });
  } catch (e) {
    if (pre.ledger) removeLedger(dir, pre.ledger);
    throw e;
  }
  return {
    env: envelope({ command: 'film paint-act', data: { jobId: job.jobId, plan: plan.id, approval: pre.approval, reservedUsd: pre.reservedUsd, calls: pre.calls } }),
    human: `已在后台开画（任务 ${job.jobId}，最多出 ${pre.calls} 张）。等结果：film job-status ${filmDir} ${job.jobId} --wait；取消：film job-cancel ${filmDir} ${job.jobId}`,
  };
}

export function paintStatusCommand(opts, [filmDir]) {
  const dir = path.resolve(filmDir);
  loadFilm(filmDir);
  const approvalsDir = path.join(dir, 'approvals');
  const approvals = fs.existsSync(approvalsDir) ? fs.readdirSync(approvalsDir).filter(n => APPROVAL_NAME.test(n)).sort().map(n => {
    let rec = null;
    try { rec = JSON.parse(fs.readFileSync(path.join(approvalsDir, n), 'utf8')); } catch { /* 坏的审批单由规范检查报 */ }
    return { name: n, plan: rec?.plan?.id ?? null };
  }) : [];
  const ledgers = readLedgers(dir);
  const all = listPlans(dir);
  // 读不出来或被改过的计划排在最后，只列计划号
  const plans = [
    ...all.filter(p => !p.invalid).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)).map(p => ({
      id: p.id, createdAt: p.createdAt, calls: p.calls, estimateUsd: p.estimateUsd, budgetUsd: p.budgetUsd,
      approvals: approvals.filter(a => a.plan === p.id).map(a => a.name),
      used: ledgers.filter(l => l.plan === p.id).at(-1)?.status ?? null,
    })),
    ...all.filter(p => p.invalid),
  ];
  const jobs = listJobs(dir).filter(j => j.kind === 'paint').map(({ jobId, status, startedAt }) => ({ jobId, status, startedAt }));
  const paintDir = path.join(dir, 'out', 'paint');
  const sessions = (fs.existsSync(paintDir) ? fs.readdirSync(paintDir).sort() : []).flatMap(name => {
    try {
      const run = JSON.parse(fs.readFileSync(path.join(paintDir, name, 'paint-run.json'), 'utf8'));
      return [{ session: name, partial: run.partial !== false, views: Object.keys(run.views ?? {}).length }];
    } catch { return []; }
  });
  const memory = { meshes: Object.keys(readMemory(dir).meshes).length };
  const spentUsd = fromMicro(spentMicro(dir));
  const data = { plans, spentUsd, jobs, sessions, memory };
  const human = [
    `计划 ${plans.length} 份，已花 ${spentUsd} 美元`,
    ...plans.map(p => (p.invalid ? `  ${p.id}  读不出来或被改过，删掉后重新 film paint-plan`
      : `  ${p.id}  ${p.createdAt}  ${p.calls} 张  估算 ${p.estimateUsd}  审批 ${p.approvals.join('、') || '无'}  ${p.used ?? '未用'}`)),
    `后台任务 ${jobs.length} 个`, ...jobs.map(j => `  ${j.jobId}  ${j.status}`),
    `绘制会话 ${sessions.length} 个`, ...sessions.map(s => `  ${s.session}  ${s.partial ? '未完' : '完成'}  ${s.views} 个视角`),
  ].join('\n');
  return { env: envelope({ command: 'film paint-status', data }), human };
}
