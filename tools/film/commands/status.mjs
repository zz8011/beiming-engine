// 北冥仓库 · film status：一部作品现在在哪一步——闸门、各类运行最近一次的结果、下一步命令。只读。
// 「已交付（用户已认可）」只在最近一次终渲的 run.json 是 accepted 时出现（决定 D08）；其余情况分三件事写：已输出 / 技术检查 / 人工认可。
import path from 'node:path';
import { rel } from '../lib/repo.mjs';
import { loadFilm } from '../lib/spec.mjs';
import { flowData, flowLines, skippedFlow } from '../../../engine/production/flow.js';
import { GATES, GATE_LABEL, STATE_LABEL, flowOf, gateStatus, passes, previousFinal } from '../lib/gates.mjs';
import { listRuns, readLatest, jobOf } from '../lib/rundir.mjs';
import { envelope } from '../lib/output.mjs';

export const statusSpec = {
  positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }],
  options: {
    '--out-root': { type: 'string', arg: '<目录>', help: '运行目录的上层（默认 <作品>/out）' },
  },
};

export const STATUS_DOC = {
  summary: '一部作品现在在哪一步：闸门、各类运行最近一次的结果、下一步命令（只读）',
  usage: ['beiming film status <作品目录> [--out-root <目录>] [--json]'],
  description: [
    '闸门状态（look → animatic → final）、最近一次 stills / animatic / build / render 的结果与产物、下一步命令。',
    '「已交付（用户已认可）」只在最近一次终渲的 run.json 是 accepted 时出现；其余情况分三件事写：已输出 / 技术检查 / 人工认可。',
    '新片另列看片流程走到哪一步：需求和镜头说明、小样有没有人看过、每条毛病有没有着落、这一版正式版有没有人看过。',
    '入库的终渲摘要（review/runs/）最近一版有没有结论也列出：换了一份检出、运行目录不在本机时照样看得到；没有结论时重出终渲会被拒。',
  ],
  examples: ['beiming film status films/my-film'],
  exitCodes: { 0: '成功', 2: '用法错误' },
};


export function deliveryState(run) {
  if (!run) return { output: false, technical: 'not-run', creative: 'not-reviewed', delivered: false };
  return {
    output: ['passed', 'accepted'].includes(run.status), technical: run.technicalAcceptance?.status || 'not-run',
    creative: run.creativeAcceptance?.status || 'not-reviewed', delivered: run.status === 'accepted',
  };
}

export async function statusCommand(opts, positionals) {
  const film = loadFilm(positionals[0]);
  const outRoot = opts.outRoot ? path.resolve(opts.outRoot) : film.outRoot;
  const gates = await gateStatus(film);
  const runs = listRuns(outRoot);
  const latest = {};
  for (const k of ['stills', 'animatic', 'build', 'render']) {
    const id = readLatest(outRoot, k);
    const r = runs.find(x => x.id === id);
    latest[k] = r ? { id: r.id, dir: rel(r.dir), status: r.run?.status, final: !!r.run?.final, technical: r.run?.technicalAcceptance?.status || null, creative: r.run?.creativeAcceptance?.status || null, outputs: (r.run?.outputs || []).map(o => o.path) } : null;
  }
  const lastFinal = runs.find(x => jobOf(x.run) === 'build' && x.run?.final && ['passed', 'accepted'].includes(x.run?.status)) || null;
  const failedLast = runs[0]?.run && ['failed', 'blocked'].includes(runs[0].run.status) ? { id: runs[0].id, kind: jobOf(runs[0].run), status: runs[0].run.status, error: runs[0].run.error } : null;
  const d = film.relDir;
  // 同一档位最近一版终渲（入库的摘要）有没有结论：没有时 build --final 会被拒
  const flow = flowOf(film, { outRoot });
  const prev = flow ? flow.previous : await previousFinal(film, film.profileId);
  let next;
  if (flow?.next) next = flow.next;
  else if (!flow && gates.look.required && !passes(gates.look)) next = latest.stills ? `把 ${latest.stills.dir}/contact.jpg 给用户看，按原话记录：beiming film review approve look ${d} --quote … --source … --reviewer …` : `出风格关键帧：beiming film stills ${d}`;
  else if (!flow && gates.animatic.required && !passes(gates.animatic)) next = latest.animatic ? `把 ${latest.animatic.dir}/animatic.mp4 给用户看，按原话记录：beiming film review approve animatic ${d} --quote … --source … --reviewer …` : `出动态预演：beiming film animatic ${d}`;
  else if (prev?.blocked && lastFinal?.id !== prev.runId) next = `上一版终渲 ${prev.runId} 还没有结论，重出前先记：beiming film review note final ${d} --run ${prev.runId} --note "<结论>"（用户看过的按原话记 beiming film review approve|reject final ${d} --run ${prev.runId} …）`;
  else if (gates.final.state === 'rejected' && prev?.reviews.some(x => gates.final.record?.endsWith(`/${x}`))) next = `用户打回了最近一版终渲 ${prev.runId}（「${gates.final.quote}」）：照意见改完重出 beiming film build ${d} --final`;
  else if (flow && !lastFinal) next = '负责人已经认可这一版成片。再改的话，改完重新出一版给负责人看';   // 换了检出，那次运行不在本机
  else if (!lastFinal) next = `终渲：beiming film build ${d} --final`;
  else if (lastFinal.run.status !== 'accepted') {
    next = lastFinal.run.technicalAcceptance?.status !== 'passed' ? `机器 QA 未通过或未运行：看 ${rel(lastFinal.dir)}/qa/，修好后重新终渲`
      : lastFinal.run.creativeAcceptance?.status === 'accepted' ? `用户的认可已记下，但运行记录还不能标为 accepted（看 ${rel(lastFinal.dir)}/run.json 的 warnings）：补 --events <事件 id> 或 --style-ref <风格对照依据> 后再记一次 beiming film review approve final ${d} …；在那之前不要对外称「已交付」`
        : `成片给用户看，按原话记录：beiming film review approve final ${d} --run ${lastFinal.id} --quote … --source … --reviewer …`;
  }
  else next = flow ? '已交付（负责人已认可）。再改的话，改完重新出一版给负责人看' : '已交付（用户已认可）。改动后要重新走 animatic / final 闸。';
  const fs = deliveryState(lastFinal?.run);
  // 新片的小样由看片把关，不等负责人；负责人自己说过话的，照旧显示他的话
  const watched = g => (flow && g === 'animatic' && gates[g].state === 'missing' ? `看片把关  ${flow.sampleWatched ? '有人看过' : '还没有人看过'}` : null);
  const lines = [
    `${film.title}（${film.relDir}，${film.routeInfo.brand}）· ${film.width}×${film.height}@${film.fps} · ${film.frameCount} 帧${film.profileId ? ` · 档位 ${film.profileId}` : ''}`,
    '闸门：',
    ...GATES.map(g => `  ${GATE_LABEL[g].padEnd(14)} ${watched(g) ?? `${gates[g].required ? '必审' : '可选'}  ${STATE_LABEL[gates[g].state] || gates[g].state}`}${gates[g].at ? `  ${gates[g].at}` : ''}${gates[g].quote ? `  「${gates[g].quote}」` : ''}${['stale', 'rejected'].includes(gates[g].state) && gates[g].reason ? `  ${gates[g].reason}` : ''}`),
    '最近运行：',
    ...['stills', 'animatic', 'build', 'render'].map(k => `  ${k.padEnd(9)} ${latest[k] ? `${latest[k].id}  ${latest[k].status}${latest[k].final ? '（终渲）' : ''}  技术 ${latest[k].technical || '-'}` : '—'}`),
    failedLast ? `最近一次失败：${failedLast.id}（${failedLast.kind}，${failedLast.status}）${failedLast.error?.message ? `：${failedLast.error.message}` : ''}` : null,
    gates.invalid?.length ? `⚠ ${gates.invalid.length} 条闸门记录不合格、不放行任何闸：${gates.invalid.slice(0, 3).map(x => `${x.file}（${x.problems.join('；')}）`).join('、')}` : null,
    `终渲状态：${lastFinal ? `${lastFinal.id} · 已输出 ✓ · 技术检查 ${fs.technical} · 人工认可 ${fs.creative}${fs.delivered ? ' · 已交付（用户已认可）' : ''}` : '还没有终渲'}`,
    prev ? `入库的终渲摘要：最近一版 ${prev.runId}（档位 ${prev.profile}）· 机器 QA ${prev.qa} · ${prev.qa !== 'passed' ? '重出前不需要另记结论' : prev.blocked ? '还没有结论（重出终渲前要先记）' : `已有结论 ${prev.reviews.join('、')}`}` : null,
    ...(flow ? flowLines(flow) : []),
    skippedFlow(film.raw) ? '⚠ 这部片没走看片流程：film.json 里的 "flow": 1 被去掉了' : null,
    `下一步：${next}`,
  ].filter(Boolean);
  return {
    env: envelope({ command: 'film status', outputs: [], runJson: lastFinal ? rel(path.join(lastFinal.dir, 'run.json')) : null, warnings: (gates.invalid || []).map(x => ({ code: 'review-invalid', message: `${x.file}：${x.problems.join('；')}` })), data: { film: d, title: film.title, route: film.route, gates, gateRecordsBy: gates.by, invalidRecords: gates.invalid || [], latest, lastFinal: lastFinal ? { id: lastFinal.id, ...fs } : null, lastFailure: failedLast, previousFinal: prev, ...(flow ? { flow: flowData(flow) } : {}), next } }),
    human: lines.join('\n'),
  };
}
