#!/usr/bin/env node
// 北冥 · 对照试验复评：读一份已有的对照试验记录（多个模型 × 多个任务 × 多个分组，每条试验若干轮），
// 按固定判分规则对每一轮重新判定是否通过，与记录里的结果比对，再按分组汇总通过率、用量和耗时。
// 只复评：不调用任何模型、不联网，也不重新测量网格；记录里的量由产生记录的一方测好写进来。
//
//   node tools/eval/ablation.mjs --regrade <记录.json> [--strict] [--json]
//
// 导出：
//   TRIALS_SCHEMA、REPORT_SCHEMA  记录与报告的格式名。
//   RULES  判分门槛（冻结）：高度容差、落地容差、贴图落在单位方格内的最低占比、凸包顶点上限、凹度余量。
//   checkTrials(doc) → doc 原样返回；格式不对时抛 CliError('contract.ablation-schema', '<位置> <问题>')。
//   gradeTurn(task, turn) → 未通过原因的数组，空数组表示通过。
//   regrade(doc) → 报告（schema beiming.eval-ablation/1）。
//   ablationVerdict(report) → 复评与记录不一致时返回 CliError，否则 null。
//   command  供 runCli 使用的命令声明。
// 退出码：0 成功 · 2 用法错误或记录文件不存在 · 4 记录格式不对，或（--strict）复评与记录不一致。

import { readFile } from 'node:fs/promises';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { redactLocalPaths } from './lib/paths.mjs';

export const TRIALS_SCHEMA = 'beiming.ablation-trials/1';
export const REPORT_SCHEMA = 'beiming.eval-ablation/1';
export const RULES = Object.freeze({ heightTol: 0.08, groundTol: 0.04, uvInUnitMin: 0.95, hullVertsMax: 34, concavitySlack: 0.01 });

const r4 = x => Math.round(x * 1e4) / 1e4;

// ── 记录格式检查：从外到内、按出现先后，第一处不对就抛 ──

const bad = (where, problem) => { throw new CliError('contract.ablation-schema', `${where} ${problem}`); };
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyStr = v => typeof v === 'string' && v.length > 0;
const nonNegInt = v => Number.isInteger(v) && v >= 0;
const nonNeg = v => Number.isFinite(v) && v >= 0;
const nullOrFinite = v => v === null || Number.isFinite(v);

function need(ok, where, problem) { if (!ok) bad(where, problem); }

function checkTask(t, at) {
  need(isObj(t), at, '不是对象');
  need(Number.isFinite(t.targetHeight) && t.targetHeight > 0, `${at}.targetHeight`, '要是正数');
  need(t.maxTris === null || (Number.isInteger(t.maxTris) && t.maxTris > 0), `${at}.maxTris`, '要是正整数或 null');
  need(typeof t.requireUv === 'boolean', `${at}.requireUv`, '不是布尔值');
  need(nonNeg(t.minUvArea), `${at}.minUvArea`, '要是非负数');
  const h = t.hulls;
  need(h === null || (isObj(h) && Number.isInteger(h.min) && Number.isInteger(h.max) && h.min >= 1 && h.min <= h.max && nonNeg(h.maxConcavity)),
    `${at}.hulls`, '要是 null 或 {min,max,maxConcavity}，1 ≤ min ≤ max');
}

function checkMetrics(m, at) {
  need(isObj(m), at, '不是对象');
  need(typeof m.watertight === 'boolean', `${at}.watertight`, '不是布尔值');
  need(nonNegInt(m.components), `${at}.components`, '要是非负整数');
  for (const k of ['height', 'minY']) need(Number.isFinite(m[k]), `${at}.${k}`, '不是有限数');
  need(nonNegInt(m.tris), `${at}.tris`, '要是非负整数');
  for (const k of ['uvInUnit', 'uvArea']) need(nullOrFinite(m[k]), `${at}.${k}`, '要是 null 或有限数');
  need(Number.isFinite(m.meshVolume), `${at}.meshVolume`, '不是有限数');
  need(Array.isArray(m.hulls), `${at}.hulls`, '要是数组');
  m.hulls.forEach((h, k) => {
    const hat = `${at}.hulls[${k}]`;
    need(isObj(h), hat, '不是对象');
    need(nonNegInt(h.verts), `${hat}.verts`, '要是非负整数');
    for (const key of ['watertight', 'convex']) need(typeof h[key] === 'boolean', `${hat}.${key}`, '不是布尔值');
    need(nonNeg(h.volume), `${hat}.volume`, '要是非负数');
  });
}

export function checkTrials(doc) {
  need(isObj(doc) && doc.schema === TRIALS_SCHEMA, 'schema', '应为 ' + TRIALS_SCHEMA);
  need(doc.example === undefined || typeof doc.example === 'boolean', 'example', '不是布尔值');
  need(Array.isArray(doc.arms) && doc.arms.length > 0, 'arms', '要是非空数组');
  doc.arms.forEach((a, i) => need(nonEmptyStr(a), `arms[${i}]`, '不是非空字符串'));
  need(new Set(doc.arms).size === doc.arms.length, 'arms', '有重名');
  need(Array.isArray(doc.tasks) && doc.tasks.length > 0, 'tasks', '要是非空数组');
  const ids = new Set();
  doc.tasks.forEach((t, i) => {
    need(isObj(t), `tasks[${i}]`, '不是对象');
    need(nonEmptyStr(t.id), `tasks[${i}].id`, '不是非空字符串');
    need(!ids.has(t.id), `tasks[${i}].id`, '重名：' + t.id);
    ids.add(t.id);
    checkTask(t, `tasks[${i}]`);
  });
  need(Array.isArray(doc.trials), 'trials', '要是数组');
  doc.trials.forEach((tr, i) => {
    const at = `trials[${i}]`;
    need(isObj(tr), at, '不是对象');
    need(nonEmptyStr(tr.model), `${at}.model`, '不是非空字符串');
    need(ids.has(tr.task), `${at}.task`, '没有这个任务：' + tr.task);
    need(doc.arms.includes(tr.arm), `${at}.arm`, '没有这个分组：' + tr.arm);
    need(Array.isArray(tr.turns) && tr.turns.length > 0, `${at}.turns`, '要是非空数组');
    tr.turns.forEach((u, j) => {
      const ut = `${at}.turns[${j}]`;
      need(isObj(u), ut, '不是对象');
      need(u.turn === j + 1, `${ut}.turn`, '应为 ' + (j + 1));
      need(nonNegInt(u.tokens), `${ut}.tokens`, '要是非负整数');
      need(nonNeg(u.engineMs), `${ut}.engineMs`, '要是非负数');
      need(u.error === null || typeof u.error === 'string', `${ut}.error`, '要是 null 或字符串');
      need(typeof u.passed === 'boolean', `${ut}.passed`, '不是布尔值');
      if (u.error === null) need(u.metrics !== undefined, `${ut}.metrics`, '缺少（error 为 null 时必填）');
      if (u.metrics !== undefined) checkMetrics(u.metrics, `${ut}.metrics`);
    });
  });
  return doc;
}

// ── 判分：报错只给一条原因，其余全部列出 ──

export function gradeTurn(task, turn) {
  if (turn.error !== null) return ['运行报错'];
  const m = turn.metrics, why = [];
  if (!m.watertight) why.push('不封闭');
  if (m.components !== 1) why.push('不止一个连通块');
  if (Math.abs(m.height - task.targetHeight) > RULES.heightTol) why.push('高度不对');
  if (Math.abs(m.minY) > RULES.groundTol) why.push('没有落地');
  if (task.maxTris !== null && m.tris > task.maxTris) why.push('面数超了');
  if (task.requireUv) {
    if (m.uvInUnit === null || m.uvInUnit < RULES.uvInUnitMin) why.push('贴图出界');
    if (m.uvArea === null || m.uvArea < task.minUvArea) why.push('贴图面积不够');
  }
  if (task.hulls !== null) {
    const hs = m.hulls;
    if (hs.length < task.hulls.min || hs.length > task.hulls.max) why.push('凸包个数不对');
    if (hs.some(h => !h.watertight || !h.convex || h.verts > RULES.hullVertsMax)) why.push('凸包不合格');
    if (hs.length > 0) {
      const sum = hs.reduce((s, h) => s + h.volume, 0);
      const concavity = Math.max(0, (sum - m.meshVolume) / Math.max(sum, 1e-9));
      if (concavity > task.hulls.maxConcavity + RULES.concavitySlack) why.push('凹度超了');
    }
  }
  return why;
}

// ── 汇总 ──

const mean = xs => xs.length ? r4(xs.reduce((a, b) => a + b, 0) / xs.length) : null;
function median(xs) {
  if (!xs.length) return null;
  const s = Float64Array.from(xs).sort(), h = s.length >> 1;
  return r4(s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2);
}

function summarize(doc, verdicts, keep) {
  return doc.arms.map(arm => {
    const picked = doc.trials.map((tr, i) => [tr, verdicts[i]]).filter(([tr, v]) => tr.arm === arm && keep(tr, v));
    const n = picked.length, pass = k => picked.filter(([, v]) => v.passedAt !== null && v.passedAt <= k).length;
    const rate = k => n ? r4(pass(k) / n) : null;
    const first = picked.map(([tr]) => tr.turns[0].tokens);
    const total = picked.map(([tr]) => tr.turns.reduce((s, u) => s + u.tokens, 0));
    const engine = picked.filter(([, v]) => v.passedAt !== null).map(([tr, v]) => tr.turns[v.passedAt - 1].engineMs);
    return { arm, trials: n, pass1: pass(1), pass2: pass(2), pass3: pass(3), pass1Rate: rate(1), pass2Rate: rate(2), pass3Rate: rate(3),
      firstTurnTokensMean: mean(first), firstTurnTokensMedian: median(first), totalTokensMean: mean(total),
      firstPassEngineMsMean: mean(engine), firstPassEngineMsMedian: median(engine) };
  });
}

export function regrade(doc) {
  const tasks = new Map(doc.tasks.map(t => [t.id, t])), changed = [];
  const verdicts = doc.trials.map((tr, i) => {
    const turns = tr.turns.map(u => {
      const reasons = gradeTurn(tasks.get(tr.task), u), passed = reasons.length === 0;
      if (passed !== u.passed) changed.push({ trial: i, model: tr.model, task: tr.task, arm: tr.arm, turn: u.turn, recorded: u.passed, regraded: passed, reasons });
      return { turn: u.turn, passed, reasons };
    });
    return { model: tr.model, task: tr.task, arm: tr.arm, passedAt: turns.find(u => u.passed)?.turn ?? null, turns };
  });
  const all = summarize(doc, verdicts, () => true), base = all[0];
  const diff = (a, b) => a === null || b === null ? null : r4(a - b);
  const arms = all.map(s => ({ ...s, vsFirst: {
    pass1RateDelta: diff(s.pass1Rate, base.pass1Rate),
    pass3RateDelta: diff(s.pass3Rate, base.pass3Rate),
    firstTurnTokensRatio: s.firstTurnTokensMean === null || !base.firstTurnTokensMean ? null : r4(s.firstTurnTokensMean / base.firstTurnTokensMean),
  } }));
  const models = [...new Set(doc.trials.map(tr => tr.model))];
  return {
    schema: REPORT_SCHEMA, example: doc.example === true, trials: doc.trials.length,
    turns: doc.trials.reduce((s, tr) => s + tr.turns.length, 0), arms,
    byModel: models.map(model => ({ model, arms: summarize(doc, verdicts, tr => tr.model === model) })),
    byTask: doc.tasks.map(t => ({ task: t.id, arms: summarize(doc, verdicts, tr => tr.task === t.id) })),
    changed, verdicts,
  };
}

export function ablationVerdict(report) {
  if (!report.changed.length) return null;
  const c = report.changed[0], word = p => p ? '通过' : '不通过';
  return new CliError('contract.ablation-changed',
    `${report.changed.length} 轮的判定与记录不一致，第一处：trials[${c.trial}]（${c.model} / ${c.task} / ${c.arm}）第 ${c.turn} 轮，记录 ${word(c.recorded)}，复评 ${word(c.regraded)}`,
    '记录里的 passed 与判分规则对不上：先确认判分规则没被改，再决定是否更新记录');
}

export const command = defineCommand({
  name: 'eval:ablation',
  summary: '对已有的对照试验记录重新判分、重新汇总（不调用任何模型）',
  usage: ['eval:ablation --regrade <记录.json> [--strict] [--json]'],
  options: {
    regrade: { type: 'string', arg: '<记录.json>', describe: '要复评的试验记录（beiming.ablation-trials/1）' },
    strict: { type: 'boolean', describe: '复评与记录不一致时退出 4' },
  },
  exitCodes: { 0: '成功', 2: '用法错误或记录文件不存在', 4: '记录格式不对，或（--strict）复评与记录不一致' },
  run: async ctx => {
    const file = ctx.opts.regrade;
    if (file === null) throw new CliError('usage.missing', '要用 --regrade 指定试验记录', '例如：npm run eval:ablation -- --regrade evals/ablation/trials.json');
    let text;
    try { text = await readFile(file, 'utf8'); }
    catch { throw new CliError('usage.no-file', redactLocalPaths('读不到试验记录：' + file).value, null); }
    let doc;
    try { doc = JSON.parse(text); }
    catch (e) { throw new CliError('contract.ablation-schema', '记录不是合法 JSON：' + String(e.message).split('\n')[0], null); }
    const report = regrade(checkTrials(doc)), data = redactLocalPaths(report).value;
    const lines = data.arms.map(a => `${a.arm}：${a.trials} 条，一轮通过 ${a.pass1}，三轮内通过 ${a.pass3}，首轮用量均值 ${a.firstTurnTokensMean}`);
    lines.push(`与记录不一致 ${data.changed.length} 轮（共 ${data.trials} 条 ${data.turns} 轮）`);
    ctx.out(lines.join('\n'));
    const warnings = data.example ? [{ code: 'ablation.example', message: '这是示例记录，不是真实试验结果' }] : [];
    const error = ctx.opts.strict ? ablationVerdict(report) : null;
    return error ? { error, data, warnings } : { data, warnings };
  },
});

if (isMain(import.meta.url)) runCli(command);
