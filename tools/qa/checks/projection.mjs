// 北冥 QA · projection：多视角投射绘制。不看成片，只读绘制贴图时写下的投射质检记录 projection.json
// （格式是 engine/look/proj-critic.js 的 projectionRecord；qa report 默认读运行目录的 work/projection.json，也可 --projection 指定）。四项，阈值都从档位的 projection 段取：
//   ① projection.bleed（硬门）：各视角里被判为轮廓溢色、清除掉的观测占比（carved / observed），超过 maxBleedShare 的视角逐个列出；
//      value 是占比最高的那个视角的占比，全部视角合起来的占比记在 evidence.share。
//   ② projection.seam（软项）：贴图接缝两侧色差与同侧色差之比超过 maxSeamContrast 记注意；接缝边少于 minSeamEdges 时不判
//      （贴图只有一两块时比值没有意义）。
//   ③ projection.coverage（硬门）：模型表面已绘制的比例低于 minCoverage 不通过。
//   ④ projection.fidelity（软项）：各视角互相投过去比颜色，能对上的采样比例低于 minSupport、或某个部件的平均差（0–255）
//      超过 maxMae 记注意；记录里没有多视角复核结果（validation 为 null）时记为没执行。
//
//   runProjectionFromJson({ projectionFile, profile, root }) → { checks, warnings, summary }
//     projectionFile  记录文件路径；读不出、version 不是 1、缺字段、判定要用的数不是合理的数时抛用法错误
//                     （和别的记录不合规时一样，退出 2）：记录有毛病不能悄悄判通过
//     profile         已解析的档位，要有 projection 段的六个键且都是数，缺一个或不是数就抛用法错误（不兜底）
//     root            报告里的路径相对它（缺省当前目录）
import fs from 'node:fs';
import path from 'node:path';
import { makeCheck, finding, settle, notRun } from '../lib/checks.mjs';
import { usageError } from '../lib/cli-kit.mjs';

const KEYS = ['maxBleedShare', 'minCoverage', 'minSeamEdges', 'maxSeamContrast', 'maxMae', 'minSupport'];
const pct = (x, d = 1) => (x * 100).toFixed(d);
const num = x => typeof x === 'number' && Number.isFinite(x);
const count = x => Number.isInteger(x) && x >= 0;
const share = x => num(x) && x >= 0 && x <= 1;

export function runProjectionFromJson({ projectionFile, profile, root = process.cwd() }) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(projectionFile, 'utf8'));
  } catch (e) {
    throw usageError(`projection.json 读不出来：${e.message}`);
  }
  if (doc?.version !== 1) throw usageError('projection.json 的版本不是 1');
  if (!Array.isArray(doc.gate?.views) || !doc.critic?.metrics) throw usageError('projection.json 缺 gate.views 或 critic.metrics');
  const th = profile.projection || {};
  for (const k of KEYS) {
    if (th[k] === undefined) throw usageError(`档位缺 projection.${k}`);
    if (!num(th[k])) throw usageError(`档位的 projection.${k} 要是数（收到 ${JSON.stringify(th[k])}）`);
  }
  const { gate, critic, validation } = doc;
  // 判定要用的每个数先查一遍：缺了、不是数、超出合理范围的记录按不合规处理，不拿去比大小
  const need = (ok, where) => { if (!ok) throw usageError(`projection.json 的 ${where} 不合规`); };
  need(gate.views.length > 0, 'gate.views（至少要有一个视角）');
  gate.views.forEach((v, i) => {
    need(v && count(v.view), `gate.views[${i}].view`);
    need(count(v.observed) && count(v.carved) && v.carved <= v.observed, `gate.views[${i}] 的 observed / carved`);
  });
  need(new Set(gate.views.map(v => v.view)).size === gate.views.length, 'gate.views（视角编号有重复）');
  need(share(critic.metrics.coverage), 'critic.metrics.coverage');
  need(num(critic.metrics.seamContrast) && critic.metrics.seamContrast >= 0, 'critic.metrics.seamContrast');
  need(count(critic.metrics.seamEdges), 'critic.metrics.seamEdges');
  if (validation !== null && validation !== undefined) {
    need(typeof validation === 'object' && share(validation.support), 'validation.support');
    need(validation.parts === undefined || Array.isArray(validation.parts), 'validation.parts');
    (validation.parts || []).forEach((q, i) => {
      need(q && count(q.part) && count(q.samples), `validation.parts[${i}] 的 part / samples`);
      // 没有采样的部件平均差没有意义（写成 JSON 会是 null），不查也不判
      need(q.samples === 0 || (num(q.mae) && q.mae >= 0), `validation.parts[${i}].mae`);
    });
  }

  const bleed = makeCheck('projection.bleed', { expected: { max: th.maxBleedShare } });
  let observed = 0, carved = 0, worst = 0;
  for (const v of gate.views) {
    observed += v.observed; carved += v.carved;
    if (v.observed > 0) worst = Math.max(worst, v.carved / v.observed);
    if (v.observed > 0 && v.carved / v.observed > th.maxBleedShare) {
      finding(bleed, { key: `view-${v.view}`, target: `视角 ${v.view}`,
        message: `视角 ${v.view} 有 ${pct(v.carved / v.observed)}% 的观测是轮廓溢色，超过 ${pct(th.maxBleedShare)}%`,
        hint: '检查这个视角的画面几何与出的图是否对齐，把这个视角重画' });
    }
  }
  bleed.value = worst;
  bleed.evidence = { observed, carved, views: gate.views.length, share: observed > 0 ? carved / observed : 0 };

  const m = critic.metrics;
  const seam = makeCheck('projection.seam', { expected: { max: th.maxSeamContrast, minEdges: th.minSeamEdges } });
  seam.value = m.seamContrast;
  seam.evidence = { edges: m.seamEdges };
  if (m.seamEdges >= th.minSeamEdges && m.seamContrast > th.maxSeamContrast) {
    finding(seam, { message: `接缝两侧色差是同侧的 ${m.seamContrast.toFixed(2)} 倍，超过 ${th.maxSeamContrast}`, hint: '换视角顺序，或重跑接缝整合' });
  }

  const coverage = makeCheck('projection.coverage', { expected: { min: th.minCoverage } });
  coverage.value = m.coverage;
  if (m.coverage < th.minCoverage) {
    finding(coverage, { message: `已绘制表面 ${pct(m.coverage)}%，低于 ${Math.round(th.minCoverage * 100)}%`, hint: '按记录里的补画建议加视角' });
  }

  const fidelity = makeCheck('projection.fidelity', { expected: { maxMae: th.maxMae, minSupport: th.minSupport } });
  const checks = [settle(bleed), settle(seam), settle(coverage)];
  if (validation === null || validation === undefined) {
    checks.push(notRun(fidelity, '没有多视角复核结果（projection.json 的 validation 为空）'));
  } else {
    fidelity.value = num(validation.mae) ? validation.mae : null;
    fidelity.evidence = { support: validation.support };
    if (validation.support < th.minSupport) {
      finding(fidelity, { key: 'support', message: `能互相对上的采样只有 ${pct(validation.support)}%，低于 ${Math.round(th.minSupport * 100)}%` });
    }
    for (const p of validation.parts || []) {
      if (p.samples > 0 && p.mae > th.maxMae) {
        finding(fidelity, { key: `part-${p.part}`, target: `部件 ${p.part}`,
          message: `部件 ${p.part} 各视角平均差 ${p.mae.toFixed(1)}（0–255），超过 ${th.maxMae}`, hint: '看是哪个视角对不上，单独重画这个部件' });
      }
    }
    checks.push(settle(fidelity));
  }

  const r = path.relative(root, path.resolve(projectionFile));
  const file = (r.startsWith('..') || path.isAbsolute(r) ? path.resolve(projectionFile) : r).split(path.sep).join('/');
  return { checks, warnings: [], summary: { file, decision: gate.decision, score: critic.score, verdict: critic.verdict } };
}
