// 北冥仓库 · 出片编排 · 终渲摘要：<作品>/review/runs/<run-id>.json，随作品提交（成片与运行目录 out/ 不提交）。
// 运行目录换一份检出就没了。终渲出了成片（机器 QA 没过的也算），把运行记录里换了机器还有用的部分抄成摘要：
// 这部片出过哪几版、各版成片的指纹、机器 QA 过没过与没过在哪几项、用时、出片设备。审片记录按成片指纹（sha256）与它对上；
// 「重出终渲前上一版要有结论」（engine/production/review.js 的 previousFinalVerdict）与片型表（film stats）只读它，不读 out/。
// 这里管写；读（readFinalSummaries）在生产库 engine/production/review.js，film.js gate 与本包共用同一份。
// 摘要是 run.json 的派生物：film qa 补跑改了结论就重写同一个文件（只增不改的是审片记录）。
// 随作品入库，所以只留文件名与指纹：不带本机路径、命令行、主机名。
// 放在 review/ 下：各路线的步骤缓存按作品目录算指纹时不算 review/，多一份摘要不会让下一次出片的缓存失效。
import fs from 'node:fs';
import path from 'node:path';
import { jobOf, writeAtomic } from './rundir.mjs';
import { FINAL_SUMMARIES_DIR, readFinalSummaries } from '../../../engine/production/review.js';

export const FINALS_DIR = FINAL_SUMMARIES_DIR;
export { readFinalSummaries };
const FILE_KINDS = ['master', 'web', 'contact'];   // 给人看的三样：审片记录的 reviewed[] 绑定的就是它们

/** 一次终渲的运行记录（run.json）→ 摘要；不是终渲，或没出成片（中途失败、--to 提前停）时返回 null。 */
export function finalSummary(run) {
  if (!run?.final || jobOf(run) !== 'build' || !run.runId || !run.output?.sha256) return null;
  const tech = run.technicalAcceptance || {};
  // 机器这一侧的结论：passed 要 QA 通过且运行记录本身也记为通过（accepted 是在 passed 之上加了人的认可）；
  // QA 做完但运行记录不全、被降成 blocked 的不算通过
  const qaStatus = tech.status === 'failed' ? 'failed' : tech.status !== 'passed' ? 'not-run' : ['passed', 'accepted'].includes(run.status) ? 'passed' : 'blocked';
  const seconds = Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
  const base = p => String(p || '').split('/').pop();
  return {
    schemaVersion: 1, film: run.projectId ?? null, runId: run.runId, route: run.route ?? null, profile: run.profile?.id ?? null,
    sourceCommit: run.sourceCommit ?? null, dirty: !!run.dirty,
    startedAt: run.startedAt ?? null, finishedAt: run.finishedAt ?? null, seconds: Number.isFinite(seconds) ? seconds : null,
    device: run.actualDevice ?? null, graphicsBackend: run.actualGraphicsBackend ?? null, softwareFallback: !!run.softwareFallback,
    output: { file: run.output.file || base(run.output.path), sha256: run.output.sha256, width: run.output.width ?? null, height: run.output.height ?? null, fps: run.output.fps ?? null, frames: run.output.frames ?? null },
    files: (run.outputs || []).filter(o => FILE_KINDS.includes(o?.kind) && o.sha256).map(o => ({ file: base(o.path), kind: o.kind, sha256: o.sha256 })),
    qa: { status: qaStatus, failed: (tech.failed || []).map(x => x?.id).filter(Boolean) },
  };
}

/** 写（或按最新结论重写）一次终渲的摘要；返回 { path, summary }，不该有摘要的运行返回 null。 */
export function writeFinalSummary(filmDir, run) {
  const summary = finalSummary(run);
  if (!summary) return null;
  const file = path.join(filmDir, FINALS_DIR, `${summary.runId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(summary, null, 2)}\n`);
  return { path: file, summary };
}
