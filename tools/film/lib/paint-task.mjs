// 北冥仓库 · 绘制贴图的后台任务（film paint-act 用 startJob 启动，tools/film/lib/worker.mjs 执行）。
//   paintTask(ctx) → { session, painted, reused, coverage, outputs, aigc, spentUsd }
//     ctx.args = { plan: 计划号, approval: 审批单文件名或 null, calls: 最多出几张图, ledger: 花费台账名或 null }
//     ctx.filmDir 绝对路径；ctx.signal 取消；ctx.emit 写事件
//   checkPaintOutputs({ out, envelope, loadRaw })：成功后的强检（溯源记录在、和绘制命令报的一致、内容合格；含 AI 生成内容时作品有声明），不合格抛 FilmError
// 工作期间当前目录是任务目录：一律用绝对路径。绘制命令只经 proc.exec 起（任务结束时工作进程会清理它）。
// 花钱的硬上限是传给绘制命令的 --max-calls（paint-act 核对时算出的张数）；要花钱就必须先认领到没人用过的花费预留。
// 无论成败都在 finally 里结算台账、更新成败记忆：花费 = 这次向出图后端发出的请求数 × 单价，
// 请求数取绘制会话记录里累计次数的前后差（失败、被取消的那次也在内）；任务结束后记录读不出来就按上限记。
import fs from 'node:fs';
import path from 'node:path';
import { checkProvenance } from '../../paint/lib/provenance.mjs';
import { sha256 } from '../../../core/foundation/cli.mjs';
import { EXIT, FilmError } from './exit.mjs';
import { exec } from './proc.mjs';
import { ROOT } from './repo.mjs';
import { loadFilm } from './spec.mjs';
import {
  absArgv, aigcProblems, callsMade, claimLedger, cleanPaintEnv, fromMicro, readMemory, readPlan, settleLedger, toMicro, updateMemory, writeMemory,
} from './spend.mjs';

const PAINT_CLI = path.join(ROOT, 'tools', 'paint', 'cli.mjs');
const STARTUP_SEC = 600;   // 起浏览器、投射与整合留的时间

function readRun(out) {
  try { return JSON.parse(fs.readFileSync(path.join(out, 'paint-run.json'), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new FilmError(EXIT.CONTRACT, 'paint-session', `绘制会话记录读不出来：${e.message}`, '删掉这个会话目录重新出计划');
  }
}

const provenanceError = message => new FilmError(EXIT.CONTRACT, 'paint-provenance', message, '重跑 film paint-act；还不对就删掉会话目录重新出计划');

export function checkPaintOutputs({ out, envelope, loadRaw }) {
  const entry = envelope.outputs?.find(o => o.kind === 'provenance');
  let text;
  try { text = fs.readFileSync(path.join(out, 'provenance.json')); } catch { throw provenanceError('没有溯源记录 provenance.json'); }
  if (!entry || entry.sha256 !== sha256(text)) throw provenanceError('溯源记录和绘制命令报的不一致');
  let doc;
  try { doc = JSON.parse(text); } catch { throw provenanceError('溯源记录不是 JSON'); }
  const [problem] = checkProvenance(doc);
  if (problem !== undefined) throw provenanceError(`溯源记录不合格：${problem}`);
  if (doc.aigc.contains) {
    const [p] = aigcProblems(loadRaw(), true);
    if (p) throw new FilmError(EXIT.CONTRACT, 'paint-aigc', p, '在 film.json 写 "aigc": { "contains": true, "kinds": ["visual"], "tools": ["ComfyUI"] }');
  }
}

// cli 只给测试换成替身用
export async function paintTask(ctx, { cli = PAINT_CLI } = {}) {
  const { filmDir } = ctx;
  const plan = readPlan(filmDir, ctx.args.plan);
  const cap = ctx.args.calls, ledger = ctx.args.ledger ?? null;
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > plan.calls) {
    throw new FilmError(EXIT.USAGE, 'paint-task-args', '后台任务的参数不对：出图张数要是不超过计划的非负整数', '用 film paint-act 启动');
  }
  const unit = toMicro(plan.unitUsd);
  if (ledger === null && cap * unit > 0) {
    throw new FilmError(EXIT.CONTRACT, 'paint-approval-required', '这次出图要花钱，却没有花费预留', '用 film paint-act 带审批单启动');
  }
  const out = path.join(filmDir, ...plan.out.split('/'));
  // 台账只由认领它的这个任务改写
  if (ledger !== null) claimLedger(filmDir, ledger, path.basename(ctx.jobDir));
  ctx.emit('paint-start', { plan: plan.id, session: plan.session, calls: cap });

  const timeoutSec = Math.ceil(cap * plan.timeoutMs / 1000) + STARTUP_SEC;
  let res = null, failure = null, envelope = null, started = false, beforeRun = null, before = new Set(), spentUsd;
  try {
    beforeRun = readRun(out);
    before = new Set(Object.keys(beforeRun?.views ?? {}));
    started = true;
    res = await exec(process.execPath, [cli, ...absArgv(plan.argv), '--out', out, '--max-calls', String(cap), '--json'], {
      cwd: ROOT, env: cleanPaintEnv(process.env), signal: ctx.signal, timeoutSec, quiet: true,
      okCodes: [0, 1, 2, 3, 4, 5, 124, 130, 143], label: 'paint',
    });
    try { envelope = JSON.parse(res.stdout); } catch { envelope = null; }
  } catch (e) {
    failure = e;
  } finally {
    let run = null, made = 0;
    if (started) {
      // 记录读不出来就不知道发了几次请求：按上限记，只会多记
      try { run = readRun(out); made = callsMade(beforeRun, run); } catch { made = cap; }
    }
    spentUsd = fromMicro(made * unit);
    const after = Object.keys(run?.views ?? {});
    const code = res ? res.code : failure?.exitCode ?? EXIT.RUN;
    const cancelled = ctx.signal.aborted || code === 130 || code === 143;
    if (ledger !== null) settleLedger(filmDir, ledger, { spentUsd, status: code === 0 ? 'done' : cancelled ? 'cancelled' : 'failed' });
    if (run?.plan) {
      let failedView = null, error = null;
      // 被取消不是哪个视角出图失败：不记进成败记忆
      if (!cancelled && [1, 3, 124].includes(code)) {
        const done = new Set(after);
        failedView = run.plan.waves.flat().find(id => !done.has(String(id))) ?? null;
        error = [envelope?.error?.code, failure?.code].find(c => typeof c === 'string') ?? null;
      }
      const mem = updateMemory(readMemory(filmDir), {
        meshSha: plan.model.sha256, session: plan.session, planViews: run.plan.views, before, after, failedView, error,
      });
      writeMemory(filmDir, mem);
    }
  }
  if (failure) throw failure;
  if (!envelope) throw new FilmError(EXIT.RUN, 'paint-envelope', '绘制命令的输出读不出来', null);
  if (!envelope.ok) throw new FilmError(envelope.exitCode, envelope.error?.code, envelope.error?.message ?? '绘制失败', envelope.error?.hint ?? null);

  checkPaintOutputs({ out, envelope, loadRaw: () => loadFilm(filmDir).raw });
  const { data } = envelope;
  // 画了几张照绘制命令报的：图被删后补画的视角在记录里前后都有，按记录的差数不出来
  ctx.emit('paint-done', { session: data.session, painted: data.painted, spentUsd });
  // 产物路径相对作品目录（信封里的是相对仓库根，作品链进 films/ 时会是绝对路径）
  const outputs = data.outputs.map(o => ({ path: `${plan.out}/${o.path}`, sha256: o.sha256 }));
  return { session: data.session, painted: data.painted, reused: data.reused, coverage: data.coverage, outputs, aigc: data.aigc, spentUsd };
}
