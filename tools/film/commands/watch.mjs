// 北冥仓库 · film review watch / answer / settle：新片的看片流程（film.json 写了 "flow": 1 的作品；判断在 engine/production/flow.js）。
//   watch   打包看片材料，打印给看片代理的那段话和预计用量；同一次运行的材料还没答完就接着用，不重新打包
//   answer  收答卷：第一遍过了才写第二遍的题；第二遍过了写审片记录、列毛病、重做送审页。不合格就退回，逐条说明差什么
//   settle  给还开着的毛病一个着落：改了（要有重出的画面作证）/ 不是毛病（写理由）/ 不改（要负责人的原话）
// 引擎不调模型、不联网看片：材料由做片的助手转给另一个没参与制作的代理，看片代理只写答卷文件。
import fs from 'node:fs';
import path from 'node:path';
import { ISSUE_STATE_LABELS, isWatchable, issueLine, issueNumberer, mustSettle, readWatch, shellPath, shotsKey, watchCanJudge } from '../../../engine/production/flow.js';
import { SETTLE_KINDS, WATCH_KINDS } from '../../../engine/production/vocab.js';
import { EXIT, FilmError, usage } from '../lib/exit.mjs';
import { ROOT, rel } from '../lib/repo.mjs';
import { assertFlow, buildRecord, flowOf, hashFiles, shownFiles, sourceOf, writeRecord } from '../lib/gates.mjs';
import { jobOf, listRuns } from '../lib/rundir.mjs';
import { envelope } from '../lib/output.mjs';
import { FORMATS, checkFirst, checkSecond, closePacket, makePacket, parseAnswers, runView, styleRefs, watchRecord, whatChanged, writeSecond } from '../lib/watch.mjs';
import { refreshPage } from '../lib/review-page.mjs';

const AGENT = { kind: 'ai', name: 'agent（beiming film review）' };
const contract = (code, message, hint) => new FilmError(EXIT.CONTRACT, code, message, hint);
const unfinished = state => state && state.stage !== 'done' && fs.existsSync(path.join(ROOT, state.dir, state.stage, 'task.md'));

/** 三个动作只管走看片流程的作品；返回它现在走到哪一步。 */
function flowFor(film, outRoot, action) {
  const flow = flowOf(film, { outRoot });
  if (!flow) throw usage(`${film.relDir} 没有走看片流程（film.json 里没有 "flow": 1），review ${action} 用不上`, '老作品照原来的规矩：beiming film review note / approve / reject');
  return flow;
}

// ───────────────────────── watch ─────────────────────────

function pickRun(film, flow, outRoot, wanted) {
  const runs = listRuns(outRoot), ready = r => r.run && isWatchable(r.run);
  // 小样的镜头表或帧率和现在这部片对不上就不算数，看了也白看；正式版照它自己的镜头表看
  const counts = r => r.run.final || shotsKey(r.run.expected.shots, r.run.expected.fps) === shotsKey(flow.film.shots, flow.film.output.fps);
  const r = wanted ? runs.find(x => x.id === wanted) : runs.find(x => ready(x) && counts(x)) ?? runs.find(ready);
  if (!r?.run) throw wanted ? usage(`找不到运行 ${wanted}`, `这台机器上的运行在 ${rel(outRoot)}/ 下；不写 --run 就看最近一次`) : contract('nothing-to-watch', `${film.relDir} 还没有可以看的小样或正式版`, flow.next);
  if (!ready(r)) {
    const why = !['build', 'animatic'].includes(jobOf(r.run)) ? '不是整片（样张直接给负责人看，不用看片代理看）' : r.run.profile?.sizeOverride ? '是改了画幅的工作版，不算小样' : r.run.final ? '还没过机器质检' : '没有跑完';
    throw contract('not-watchable', `运行 ${r.id} ${why}`, flow.next);
  }
  if (!counts(r)) {
    const fps = r.run.expected.fps, own = flow.film.output.fps;
    throw contract('watch-outdated', fps === own ? `运行 ${r.id} 之后镜头表改过，看这一版不算数` : `运行 ${r.id} 是每秒 ${fps} 帧，这部片是每秒 ${own} 帧，看这一版不算数`, `先重出一版小样：beiming film animatic ${shellPath(film.relDir)}`);
  }
  return r;
}

const TELL = {
  first: dir => `你是这部片的第一个观众，没参与制作。只看 ${dir} 这个文件夹里的东西，别的文件、别的目录都不要打开。先读里面的 task.md，照着把图一张不落地看完，把答案填进同一个文件夹的 answers.json。填好以后只回一句“第一遍答完了”，然后等第二遍的题。`,
  second: dir => `第二遍的题在 ${dir}/task.md。照着答，填进同一个文件夹的 answers.json；第一遍的图可以再打开看，除此以外的文件、目录都不要打开。填好以后只回一句“第二遍答完了”。`,
};
/** 把哪段话给谁、答完敲什么：两遍说法一样，只差是新开一个还是接着用同一个代理。 */
function handOver(film, state) {
  const dir = `${state.dir}/${state.stage}`, prompt = TELL[state.stage](dir), next = `beiming film review answer ${shellPath(film.relDir)} --file ${dir}/answers.json`;
  return { prompt, next, text: [state.stage === 'first' ? '另开一个没参与制作的代理，把下面这段话原样给它：' : '把下面这段话原样给同一个代理：', '', `  ${prompt}`, '', `它答完以后：${next}`].join('\n') };
}

export async function watchCommand(opts, film, outRoot) {
  const flow = flowFor(film, outRoot, 'watch');
  if (flow.direct) throw usage('负责人说过这部片直接出，不用看片', flow.next ?? undefined);
  assertFlow(film, 'draft', { outRoot });
  const r = pickRun(film, flow, outRoot, opts.run), had = readWatch(r.dir), going = unfinished(had);
  const state = going ? had : await makePacket(film, r), t = handOver(film, state), n = state.images.length;
  const waiting = flow.issues.filter(x => x.state === 'open' && mustSettle(x) && x.run && x.run < r.id);
  const { unusable } = styleRefs(film, flow), warnings = [
    ...(waiting.length ? [{ code: 'watch-unsettled', message: `${waiting.map(x => x.id).join('、')} 还没说改没改，这次看片不会核对它们：先用 review settle 记上再看，省得再看一遍` }] : []),
    ...(unusable.length ? [{ code: 'style-ref-unusable', message: `画风参照里的 ${unusable.join('、')} 不是作品目录里的图片，没法给看片的代理：把图拷进作品目录，在需求「画风」一节写上它在作品里的路径，前面空一格` }] : []),
  ];
  // 实测：11 张图 17.5 万 token、37 张图 25.3 万，折成固定约 14 万，每张图另加约 3 千
  const tokens = 140000 + 3000 * n;
  return {
    env: envelope({ command: 'film review watch', outputs: [], warnings, data: { run: r.id, kind: state.kind, stage: state.stage, packet: state.packet, dir: `${state.dir}/${state.stage}`, images: n, tokens, prompt: t.prompt, next: t.next } }),
    human: [`看片材料${going ? '还没答完，接着用' : '打好了'}：${WATCH_KINDS[state.kind]} ${r.id}，${n} 张图，预计约 ${Math.round(tokens / 10000)} 万 token`, ...warnings.map(w => `[警告] ${w.message}`), t.text].join('\n'),
  };
}

// ───────────────────────── answer ─────────────────────────

function readAnswers(file, flow) {
  if (!file) throw usage('answer 要给 --file <答卷>', '答卷就是材料文件夹里填好的 answers.json');
  const at = [process.env.BEIMING_CWD || process.cwd(), ROOT].map(base => path.resolve(base, file)).find(f => fs.existsSync(f));
  if (!at) throw usage(`找不到答卷 ${file}`, `写材料文件夹里那份 answers.json 的路径；看完的材料已经收进运行目录，不用再交${flow.next ? `。现在要做的：${flow.next}` : ''}`);
  const a = parseAnswers(fs.readFileSync(at, 'utf8'));
  if (!a) throw contract('answers-invalid', `答卷 ${file} 不是能读的 JSON`, '请看片代理把 answers.json 按原来的结构重新填好');
  return a;
}

const sendBack = (which, bad) => contract('answers-incomplete', [`${which}没有收下，${bad.length} 处不对：`, ...bad.map(x => `  ${x}`)].join('\n'), '把这几条原样转给看片代理，让它改好答卷再交');

export async function answerCommand(opts, film, outRoot) {
  const flow = flowFor(film, outRoot, 'answer'), a = readAnswers(opts.file, flow);
  const states = listRuns(outRoot).map(r => ({ r, state: readWatch(r.dir) })).filter(x => x.state);
  const { r, state } = states.find(x => x.state.packet === a.packet) ?? {};
  const waiting = states.find(x => unfinished(x.state))?.state;
  if (!r) throw contract('answers-stale', `这份答卷答的不是现在的材料（材料编号 ${a.packet ?? '没写'}）`, waiting ? `现在等的是 ${waiting.dir}/${waiting.stage}/answers.json` : flow.next);
  const stage = Object.keys(FORMATS).find(k => FORMATS[k] === a.format);
  if (!stage) throw contract('answers-invalid', `答卷的 format 不认识：${a.format ?? '没写'}`, `用材料文件夹里那份 ${state.dir}/${state.stage}/answers.json 填，不要自己新建`);
  if (state.stage === 'done') throw contract('answers-closed', '这份材料已经看完并写过记录了', flow.next);
  if (stage === 'second' && state.stage === 'first') throw contract('first-missing', '第一遍还没有交，第二遍不能先收', handOver(film, state).next);
  if (stage === 'first' && state.stage === 'second') throw contract('answers-closed', '第一遍已经收下了，现在等的是第二遍', handOver(film, state).next);

  if (stage === 'first') {
    const bad = checkFirst(state, a);
    if (bad.length) throw sendBack('第一遍', bad);
    const next = await writeSecond(film, flow, { ...r, outRoot }, { ...state, first: { watcher: a.watcher, shots: a.shots, retell: a.retell, unclear: a.unclear } }), t = handOver(film, next);
    return {
      env: envelope({ command: 'film review answer', outputs: [], warnings: [], data: { run: r.id, stage: 'second', packet: next.packet, dir: `${next.dir}/second`, prompt: t.prompt, next: t.next } }),
      human: `第一遍收下了，${state.images.length} 张图的码都对。第二遍的题写好了。\n${t.text}`,
    };
  }

  const view = runView(film, r.run), bad = checkSecond(state, view, a, flow.issues.some(x => ['explained', 'wontfix'].includes(x.state)));
  if (bad.length) throw sendBack('第二遍', bad);
  const { watch, issues } = watchRecord(view, state, a, issueNumberer(flow.records));
  const must = issues.filter(mustSettle), minor = issues.length - must.length, again = watch.rechecks.filter(x => !x.ok);
  const unsure = watch.shots.flatMap(s => s.answers.flatMap((v, i) => (v === '看不清' ? [`${s.id} 第 ${i + 1} 题`] : [])));
  const summary = `看片（${WATCH_KINDS[watch.kind]} ${r.id}）：${watch.shots.length} 个镜头，新提 ${issues.length} 条毛病，其中必须有着落的 ${must.length} 条${watch.rechecks.length ? `；上次改过的 ${watch.rechecks.length} 条里 ${again.length} 条还没好` : ''}。看片代理的结论：${watch.verdict}`;
  const record = await buildRecord(film, {
    gate: watch.kind === 'final' ? 'final' : 'animatic', decision: 'comment', reviewer: { kind: 'ai', name: String(state.first.watcher ?? '').trim() || '看片代理' }, recordedBy: AGENT,
    reviewed: hashFiles(film, shownFiles(r.dir, r.run)), summary, watch, issues,
  }, { view });
  const file = await writeRecord(film, record, { view });
  await closePacket(r.dir, state);
  const warnings = [], page = await refreshPage(film, r, outRoot, warnings), after = flowOf(film, { outRoot });
  return {
    env: envelope({ command: 'film review answer', outputs: [{ path: file, sha256: null, kind: 'review' }, ...page], warnings, data: { run: r.id, stage: 'done', record: file, issues, rechecks: watch.rechecks, top: watch.top, unsure, next: after.next } }),
    human: [
      `看片记录写好了：${file}`, `  ${summary}`,
      ...watch.top.map(t => `  最该先改：${t}`), ...must.map(x => `  ${issueLine(x)}`), minor ? `  另有 ${minor} 条供参考，在送审页上` : null,
      again.length ? `  还没好：${again.map(x => x.id).join('、')}` : null, unsure.length ? `  看不清：${unsure.join('、')}` : null, ...warnings.map(w => `[警告] ${w.message}`),
      after.next ? `下一步：${after.next}` : null,
    ].filter(Boolean).join('\n'),
  };
}

// ───────────────────────── settle ─────────────────────────

export async function settleCommand(opts, film, outRoot, idList) {
  const flow = flowFor(film, outRoot, 'settle'), as = opts.as, ids = [...new Set(String(idList ?? '').split(/[,，、\s]+/).filter(Boolean).map(s => s.toUpperCase()))];
  if (!ids.length) throw usage('settle 要写毛病编号', `例：beiming film review settle ${shellPath(film.relDir)} W3 --as fixed --note "<怎么改的>"；编号看 beiming film status ${shellPath(film.relDir)}`);
  if (!as) throw usage('settle 要写 --as：fixed（改了）、not-a-problem（不是毛病）或 keep（负责人说不改）');
  if (as === 'keep') {
    if (!opts.quote || !opts.source || !opts.reviewer) throw usage('「不改」是负责人的决定：要写 --quote "<原话>" --source "<出处>" --reviewer "<负责人>"', '负责人没说过不改，就去问；不要替他说');
  } else if (!opts.note?.trim()) throw usage(`${as === 'fixed' ? '「改了」要写 --note "<怎么改的>"' : '「不是毛病」要写 --note "<理由>"，会原样列给负责人看'}`);
  const settles = ids.map(id => {
    const x = flow.issues.find(i => i.id === id);
    if (!x) throw contract('issue-unknown', `没有编号 ${id} 的毛病`, `现有的：${flow.issues.map(i => i.id).join('、') || '一条也没有'}`);
    if (as !== 'keep' && flow.stuck.includes(x)) throw contract('settle-human', `正式版看了 ${flow.rounds} 次，${id} 还没确认改好，要负责人定`, flow.next);
    // 助手只给还开着的记：同一条反复记「改了」，没人看过的正式版就能反复重出。负责人改口说不改的，说过改了、解释过的也记得上
    if (!(as === 'keep' ? ['open', 'fixed', 'explained'] : ['open']).includes(x.state)) {
      throw contract('issue-closed', `${id} 已经有着落了：${ISSUE_STATE_LABELS[x.state]}`, `不用再记：接着改的，重出以后直接看片；负责人又提了要求的，按原话重新提：beiming film review reject <look|animatic|final> ${shellPath(film.relDir)} --quote "<原话>" --source "<出处>" --reviewer "<负责人>"`);
    }
    if (as === 'not-a-problem' && x.source === 'human') throw contract('settle-human', `${id} 是负责人提的，不能由助手说不是毛病`, '改好了用 --as fixed；负责人改口说不改，用 --as keep 带原话');
    if (as === 'not-a-problem' && (x.capped || (x.recheck && !x.recheck.ok))) {
      throw contract('settle-human', `${id} ${x.capped ? '列给负责人定过，负责人没说不改' : '说过改了，再看还是没好'}，不能由助手说不是毛病`, '接着改，重出以后用 --as fixed；或者列给负责人定，负责人说不改的用 --as keep 带原话');
    }
    return { x, entry: { id, as, ...(opts.note ? { note: opts.note.trim() } : {}), ...(as === 'fixed' ? whatChanged(film, x, outRoot) : {}) } };
  });
  // 审片记录按关口分开：跟着毛病是在哪一关提的走。上面全部过了才写
  const said = as === 'keep' ? { reviewer: { kind: 'human', name: opts.reviewer }, quote: opts.quote, source: sourceOf(opts.source, { kind: opts.sourceKind || 'session', at: opts.saidAt || null }) } : { reviewer: { kind: 'ai', name: 'agent' } };
  const files = [];
  for (const gate of [...new Set(settles.map(s => s.x.gate))]) {
    const mine = settles.filter(s => s.x.gate === gate).map(s => s.entry);
    const rec = await buildRecord(film, { gate, decision: 'comment', recordedBy: AGENT, ...said, summary: `${mine.map(s => s.id).join('、')}：${SETTLE_KINDS[as].label}${opts.note ? `。${opts.note.trim()}` : ''}`, settles: mine });
    files.push(await writeRecord(film, rec));
  }
  const newest = listRuns(outRoot).find(r => r.run && fs.existsSync(path.join(r.dir, 'player.html')));
  const warnings = [], page = newest ? await refreshPage(film, newest, outRoot, warnings) : [], after = flowOf(film, { outRoot });
  const HOW = { picture: '画面变了', sound: '画面一帧没变，只有声音变了', 'shot-removed': '这一镜已经删掉，算改好', unknown: '和原来那一版没法比（那一版不在这台机器上、里面没有这一镜，或者这部片的画幅、帧率改过），照你写的记' };
  return {
    env: envelope({ command: 'film review settle', outputs: [...files.map(f => ({ path: f, sha256: null, kind: 'review' })), ...page], warnings, data: { settles: settles.map(s => s.entry), records: files, next: after.next } }),
    human: [
      ...settles.map(({ x, entry }) => `${entry.id} 记成「${SETTLE_KINDS[as].label}」${entry.changed ? `（${HOW[entry.changed]}${entry.changed === 'shot-removed' ? '' : watchCanJudge({ ...x, settle: entry }) && !flow.direct ? '，下一次看片时确认' : '，等负责人下一次认可或打回时确认'}）` : ''}`),
      `  记录 ${files.join('、')}`, ...warnings.map(w => `[警告] ${w.message}`), after.next ? `下一步：${after.next}` : null,
    ].filter(Boolean).join('\n'),
  };
}
