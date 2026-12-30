// 北冥引擎 · 新片的看片流程：缺什么、能不能正式出片、下一步做什么，全仓库只在这里判一次。
// 管的是 film.json 写了 "flow": 1 的作品（beiming new 写入）；没有它的作品 flowStatus 返回 null，各命令照原来的规矩走。
//
//   flowStatus(目录, { loaded, outRoot, profile, pending })
//       → { film, filmDir, records, gates, direct, written, sampleWatched, issues, open, stuck, rounds, previous, finals, blocks: { draft, final }, next }
//       finals 是每个要交的档位最近一版过了质检的正式版：有没有人看过、负责人怎么说、之后是不是又改过（见 datesFinal）
//       blocks.draft 挡动态预演和工作版，blocks.final 挡正式出片，都是 null 或 { message, hint }；next 是下一步那一句，没有要做的了是 null
//       pending 是这次命令一起带来的豁免（还没写盘）：判断时一起算，放行了调用方才写记录
//   flowLines(flow) / flowData(flow)   看状态时打印的几行；--json 里给出去的那一份（不带本机绝对路径）
//   issueLedger(records)          每条毛病现在到哪一步：提出 → 处置 → 复看，按审片记录的时间推算，不回写旧记录
//   issueNumberer(records)        给新毛病编号：看片代理提的 W1…，人提的 H1…，全片连续
//   humanIssues(records, input)   负责人的意见逐条编号；打回却没逐条写的，那句话记成一条整片的意见
//
// 正式出片从上往下看，缺的一起说：
//   1 需求和镜头说明写清楚了（只有这一条也挡动态预演和工作版）      2、3 这张镜头表的小样有人看过（只管第一次正式出片）
//   4 必须处置的毛病都有着落；说改了却没法和原来那一版比的，先有人看过    5 负责人认可过样张（每部新片都要）
//   6 重出同一档位：上一版有人看过（助手自己的备注不算），或者已经过时（见 datesFinal）    7 没碰到返修上限
// 人的决定不拦：按原话认可或豁免 animatic，2、3 和看片代理之前提的毛病都算过；look 和 animatic 都豁免就是「直接出」，只剩人提的意见要有着落。
// 放行只看随作品提交的东西（film.json、brief.md、review/），换一份检出照样判得对；out/ 里的运行只用来决定下一步说哪一句。
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { BRIEF_FILE, writeNext, writtenProblems } from './brief.js';
import { assertValidFilm, loadFilm } from './film-core.js';
import { REPO_ROOT } from './io.js';
import { GATES, HUMAN_DECISIONS, ISSUE_ID, finalReviewsFor, gateVerdict, previousFinalProblem, previousFinalVerdict, readFinalSummaries, readReviews, recordTime, timingSnapshot } from './review.js';
import { RUN_ID_RE, jobOf, runsNewestFirst } from './runs.js';
import { SETTLE_KINDS } from './vocab.js';

/** 正式版连着看这么多次（第一次加两轮返修）还有没改好的，就请负责人定。 */
export const MAX_FINAL_WATCHES = 3;
/** 看片材料的登记：<运行目录>/work/watch.json，stage 是 first（等第一遍）/ second（等第二遍）/ done。 */
export const WATCH_FILE = 'work/watch.json';

// 走到哪一步，登记里就要有哪些：少了的不能接着用
const WATCH_NEEDS = {
  first: s => Array.isArray(s.images),
  second: s => typeof s.first.retell === 'string' && [s.images, s.first.shots, s.first.unclear, s.second.asked, s.second.rechecks, s.second.gone].every(Array.isArray),
  done: () => true,
};
/** 那次运行的看片登记；没打包过、坏了、缺字段都返回 null，重新打一份就行。 */
export function readWatch(dir) {
  try {
    const s = JSON.parse(readFileSync(join(dir, WATCH_FILE), 'utf8'));
    return ['packet', 'dir', 'run', 'kind'].every(k => typeof s[k] === 'string') && WATCH_NEEDS[s.stage](s) ? s : null;
  } catch { return null; }
}

export const usesFlow = raw => raw?.flow === 1;
/** 本来是新片（需求文件是 beiming new 写的），flow 标记却没了：看状态和送审页要写明。 */
export const skippedFlow = raw => !usesFlow(raw) && raw?.docs?.brief === BRIEF_FILE;
export const isHumanRecord = rec => HUMAN_DECISIONS.includes(rec.decision) || (rec.settles ?? []).some(s => s.as === 'keep');
/** 这条记录说的是哪一次运行：看片记录直接写着；人的记录从所看文件的路径里认。 */
export const runOf = rec => rec.watch?.run ?? (rec.reviewed ?? []).flatMap(x => String(x.path ?? '').split('/')).find(p => RUN_ID_RE.test(p)) ?? null;
/** 说的是哪一种片子：stills / animatic / work / final。改了没有要拿同一种的比（工作版和正式版可以互相比）。 */
export const kindOf = rec => rec.watch?.kind ?? { look: 'stills', final: 'final' }[rec.gate] ?? ((rec.reviewed ?? []).some(x => /(^|\/)animatic\.mp4$/.test(x.path)) ? 'animatic' : 'work');
const REMAKE = Object.freeze({ stills: 'beiming film stills', animatic: 'beiming film animatic', work: 'beiming film build', final: 'beiming film build' });
// 只管那一次出片的选项：换了它们重出，画面或声音不一样不等于片子改过
export const ONE_OFF = ['--profile', '--mode', '--encoder', '--renderer', '--query', '--audio', '--page'];
/** 那次运行带了哪些这样的选项，写成命令行的样子；没带是空串。--profile 写的就是这部片自己的档位，不算带。 */
export function oneOff(run, flags = ONE_OFF) {
  const argv = run?.argv ?? [], swapped = (run?.warnings ?? []).some(w => w.code === 'profile-override');
  return argv.flatMap((a, i) => {
    const [flag, inline] = a.split(/=(.*)/s);
    return flags.includes(flag) && (flag !== '--profile' || swapped) ? [`${flag} ${shellPath(inline ?? argv[i + 1])}`] : [];
  }).sort().join(' ');
}
/** 重出同一种片子的命令；那一版带了什么选项、样张挑了哪几帧，重出也带上，两版才比得了。 */
export const remake = (kind, arg, run) => [REMAKE[kind], arg, oneOff(run, [...ONE_OFF, '--frames', '--times'])].filter(Boolean).join(' ');
/** 命令里的路径：带空格之类的加引号，复制下来就能跑。 */
export const shellPath = p => (/^[\p{L}\p{N}._/:@+-]+$/u.test(p) ? p : `"${p}"`);

// ───────────────────────── 毛病台账 ─────────────────────────

export const mustSettle = x => x.source === 'human' || ['P0', 'P1'].includes(x.priority);
/** 看片代理能不能判它改好没有：整片的意见、只改了声音的，它判不了，等负责人下一次认可或打回。 */
export const watchCanJudge = x => x.scope !== 'film' && x.settle?.changed !== 'sound';
const unproven = x => mustSettle(x) && watchCanJudge(x) && ['open', 'fixed'].includes(x.state);
/**
 * 改好了它，之前出的正式版就过时、不用补看：负责人提的，或者正式版上看出来（再看还没好）、必须处置的。
 * 参考意见和小样上看出来的不算：不然随手改一处、记一句「改了」，没人看过的正式版就能一直重出，返修上限也数不到。
 */
const datesFinal = x => x.settle?.as === 'fixed' && mustSettle(x) && (x.source === 'human' || x.gate === 'final' || x.last.kind === 'final');
/** 从上一条带负责人原话的记录数起，正式版看过几次：几个档位各数各的（每个档位都要看一遍，加在一起会提前到上限），取最多的那个。 */
const countFinalWatches = (seen, rec) => (isHumanRecord(rec) ? {} : rec.watch?.kind === 'final' ? { ...seen, [rec.watch.profile]: (seen[rec.watch.profile] ?? 0) + 1 } : seen);
const roundsOf = seen => Math.max(0, ...Object.values(seen));

export function issueLedger(records) {
  const list = [], order = ['look', 'animatic', 'final'];
  let watches = {};
  for (const { name, record: rec } of records.filter(r => r.valid)) {
    const said = ['approve', 'waive'].includes(rec.decision), rank = order.indexOf(rec.gate);
    for (const x of list) {
      if (said && rank > 0 && x.source === 'watch' && ['open', 'fixed'].includes(x.state)) x.state = 'passed';
      else if (rec.decision === 'approve' && x.source === 'human' && x.state === 'fixed' && order.indexOf(x.gate) <= rank) x.state = 'verified';
      const again = rec.watch?.rechecks?.find(c => c.id === x.id);
      if (again && x.state === 'fixed') {
        x.state = again.ok ? 'verified' : 'open';
        x.recheck = { ...again, record: name };
        if (!again.ok) x.last = { run: rec.watch.run, kind: rec.watch.kind };
      }
      const settle = rec.settles?.find(s => s.id === x.id);
      if (settle) {
        // 镜头整个删掉的，毛病跟着没了，不用再确认
        x.state = settle.changed === 'shot-removed' ? 'verified' : SETTLE_KINDS[settle.as].status;
        x.settle = { ...settle, record: name, at: recordTime(rec), ...(rec.quote ? { quote: rec.quote } : {}) };
      }
    }
    // 整片重新看过一遍，以前提的参考意见以这次的为准；必须有着落的不跟着作废，这次复看说还没好的也留着
    if (rec.watch) for (const x of list) if (x.source === 'watch' && x.state === 'open' && !mustSettle(x) && x.recheck?.record !== name) x.state = 'replaced';
    // 只收看片答卷和人的决定里的条目：助手自己的备注（note）不算谁提的意见；没编号的是走看片流程之前的旧意见，不追
    if (rec.watch || HUMAN_DECISIONS.includes(rec.decision)) {
      const seen = { run: runOf(rec), kind: kindOf(rec) };   // last：最近一次看到毛病还在的那一版，再说「改了」要和它不一样
      for (const i of rec.issues ?? []) if (ISSUE_ID.test(i.id ?? '')) list.push({ ...i, source: rec.watch ? 'watch' : 'human', gate: rec.gate, ...seen, last: seen, record: name, state: 'open' });
    }
    // 返修到头、该负责人定的：负责人没说到的那几条，之后也只能接着改，不能由助手说「不是毛病」
    watches = countFinalWatches(watches, rec);
    if (roundsOf(watches) >= MAX_FINAL_WATCHES) for (const x of list) if (unproven(x)) x.capped = true;
  }
  return list;
}

export function issueNumberer(records) {
  const max = { W: 0, H: 0 };
  for (const r of records) for (const i of r.record?.issues ?? []) if (ISSUE_ID.test(i?.id ?? '')) max[i.id[0]] = Math.max(max[i.id[0]], Number(i.id.slice(1)));
  return letter => `${letter}${++max[letter]}`;
}

export function humanIssues(records, { decision, issues, mustChange, quote }) {
  const number = issueNumberer(records);
  const list = issues?.length ? issues : decision === 'reject' ? [{ scope: 'film', problem: mustChange || quote }] : [];
  return list.map(i => ({ priority: 'P1', ...i, id: number('H'), source: 'human', status: 'open' }));
}

/** 毛病现在到哪一步，给人看的说法。 */
export const ISSUE_STATE_LABELS = Object.freeze({ open: '还没有着落', fixed: '改了，等确认', verified: '确认改好', wontfix: '负责人说不改', explained: '解释过，不是毛病', passed: '负责人认可时一并算过', replaced: '是以前提的参考意见，后来整片又看过一遍，不再算' });
/** 「S02 第 63 帧」「整片」：一条毛病说的是哪里。 */
export const whereOf = x => (x.scope === 'film' ? '整片' : `${x.shot ? `${x.shot} ` : ''}第 ${x.frame ?? `${x.frames[0]}–${x.frames[1] - 1}`} 帧`);
export const issueLine = x => `${x.id}  ${whereOf(x)}  ${x.problem}${x.state === 'open' && x.recheck?.why ? `（改过以后再看：${x.recheck.why}）` : ''}`;

// ───────────────────────── 本机的运行 ─────────────────────────

/** 两张镜头表是不是同一张。 */
export const shotsKey = (shots, fps) => JSON.stringify([fps, (shots ?? []).map(s => [s.id, s.in, s.out])]);
/** 是不是一次完整的小样：动态预演或工作版，跑完了，没改过画幅。 */
export const isSample = run => (jobOf(run) === 'animatic' || (jobOf(run) === 'build' && !run.final)) && run.outcome === 'complete' && !run.profile?.sizeOverride;
/** 能不能拿去看片：完整的小样，或者过了质检的正式版。 */
export const isWatchable = run => isSample(run) || (jobOf(run) === 'build' && run.final && ['passed', 'accepted'].includes(run.status));

function findRun(outRoot, test) {
  for (const r of runsNewestFirst(outRoot)) if (r.run && test(r.run, r.id)) return r;
  return null;
}
/** run-id 以 UTC 时间开头，可以和记录时间比先后。 */
const runTime = id => Date.parse(id.replace(/^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2}).*$/, '$1-$2-$3T$4:$5:$6Z'));

// ───────────────────────── 判断 ─────────────────────────

export function flowStatus(target, { loaded = null, outRoot = null, profile = null, pending = [] } = {}) {
  const L = loaded ?? loadFilm(target);
  if (!usesFlow(L.raw)) return null;
  const film = assertValidFilm(L), filmDir = resolve(L.filmDir), out = outRoot ?? join(filmDir, 'out');
  const rel = p => relative(REPO_ROOT, p).split(sep).join('/') || '.';
  const arg = shellPath(rel(filmDir));
  const records = [...readReviews(filmDir, { film }).records, ...pending.map(record => ({ name: '（这次命令里带的）', valid: true, record }))];
  const valid = records.filter(r => r.valid);

  const gates = Object.fromEntries(GATES.map(g => [g, gateVerdict(records, g, film)]));
  const settled = g => ['approved', 'waived'].includes(gates[g].status);
  const direct = gates.look.status === 'waived' && gates.animatic.status === 'waived';
  const written = writtenProblems(filmDir, film);
  const now = timingSnapshot(film).timingSha256;
  const seen = rec => Boolean(rec.watch) || HUMAN_DECISIONS.includes(rec.decision);
  const sampleWatched = settled('animatic') || valid.some(({ record: r }) => (r.gate === 'final' ? seen(r) : r.gate === 'animatic' && r.watch && r.timing?.timingSha256 === now));

  const issues = issueLedger(records).filter(x => !(direct && x.source === 'watch'));
  // 因为删了镜头才算改好的，镜头又加回来，毛病也跟着回来
  for (const x of issues) if (x.settle?.changed === 'shot-removed' && film.shots.some(s => s.id === x.shot)) x.state = 'open';
  const open = issues.filter(x => x.state === 'open' && mustSettle(x));
  // 说改了，却没法和提毛病那一版比：光凭一句话不放行，要先有人看过这一版
  const unproved = direct ? [] : issues.filter(x => x.state === 'fixed' && x.settle.changed === 'unknown' && mustSettle(x) && watchCanJudge(x));
  const rounds = roundsOf(valid.reduce((seen, r) => countFinalWatches(seen, r.record), {}));
  // 返修到头了还没确认改好的：只有负责人能定
  const stuck = rounds < MAX_FINAL_WATCHES ? [] : issues.filter(unproven);

  // 新片只认看片记录和人的记录；「直接出」的片子没人看片，照旧认助手的一句备注，不然第二次就卡住
  const wanted = profile ?? film.output.profile;
  // 只认成片自己的指纹：联系表只抽了几格，改到的地方可能不在里面，它一样不等于这一版看过了
  const shasOf = s => new Set(s.files.filter(f => f.kind !== 'contact').map(f => f.sha256));
  const previous = previousFinalVerdict(filmDir, wanted, direct ? records : records.filter(r => !r.valid || seen(r.record)), { filmId: film.id, shasOf });
  const summaries = readFinalSummaries(filmDir).map(x => x.summary), last = summaries.at(-1) ?? null;
  const finals = [...new Set([film.output.profile, ...film.deliveries])].flatMap(p => {
    const s = summaries.findLast(x => x.profile === p && x.qa.status === 'passed');
    if (!s) return [];
    const about = finalReviewsFor(records, shasOf(s)).map(r => r.record);
    return [{ runId: s.runId, profile: p, watched: about.some(r => r.watch), verdict: about.findLast(r => HUMAN_DECISIONS.includes(r.decision))?.decision ?? null,
      outdated: issues.filter(datesFinal).some(({ settle: x }) => (x.run ? x.run > s.runId : Date.parse(x.at) > runTime(s.runId))) }];
  });

  // 已经过时的那一版不用补看：为什么重出，写在那条毛病的着落里了
  if (previous?.blocked && !previous.reason && finals.some(f => f.runId === previous.runId && f.outdated)) previous.blocked = false;

  const ids = list => list.map(x => x.id).join('、');
  const said = '--quote "<原话>" --source "<出处>" --reviewer "<负责人>"';
  const final = p => `beiming film build ${arg} --final${p === film.output.profile ? '' : ` --profile ${p}`}`;
  const version = f => (finals.length > 1 ? `${f.runId}（${f.profile}）` : `${f.runId} `);
  const watch = (runId, option = '') => {
    const p = readWatch(join(out, runId));
    return p && p.stage !== 'done' && existsSync(resolve(REPO_ROOT, p.dir))
      ? `看片材料打好了，等看片的代理答完：beiming film review answer ${arg} --file ${shellPath(`${p.dir}/${p.stage}/answers.json`)}`
      : `另找一个没参与制作的代理看片：beiming film review watch ${arg}${option}`;
  };
  const watchFinal = f => `正式版 ${version(f)}还没有人看过，${existsSync(join(out, f.runId)) ? watch(f.runId, ` --run ${f.runId}`)
    : `成片不在这台机器上：到出它的那台机器上看片，或者请负责人看过以后按原话记：beiming film review approve|reject final ${arg} --run ${f.runId} ${said}`}`;
  const showFinal = runId => `把成片给负责人看（${rel(join(out, runId, 'player.html'))}），看完按原话记：beiming film review approve final ${arg} --run ${runId} ${said}；要改的用 reject，再用 --issues 逐条写`;

  const sameShots = r => shotsKey(r.expected?.shots, r.expected?.fps) === shotsKey(film.shots, film.output.fps);
  const makeSample = `出一版小样：beiming film animatic ${arg}（出工作版也行：beiming film build ${arg}）`;

  // 样张以外走到哪一步：停在第一条不满足的。有 why 的挡正式出片，draft 的连动态预演和工作版也挡
  const step = (() => {
    if (written.length && !direct) return { draft: true, why: '需求和镜头说明还没写清楚', lines: written.map(x => `${x.where}：${x.why}`), next: writeNext(arg, written) };
    // 上一版正式版还没人看过时，看它一遍就连小样这一条也满足了，不用先退回去出小样
    if (!sampleWatched && !previous?.blocked) {
      const run = findRun(out, r => isSample(r) && sameShots(r));
      return { why: '这张镜头表的小样还没有人看过', next: run ? `这一版小样没有人看过，${watch(run.id)}` : makeSample };
    }
    if (stuck.length) {
      return { why: `正式版看了 ${rounds} 次，还有 ${stuck.length} 条毛病没确认改好，要负责人定`, lines: stuck.map(issueLine),
        next: `把 ${ids(stuck)} 列给负责人定；负责人说不改的，按原话记：beiming film review settle ${arg} ${stuck.map(x => x.id).join(',')} --as keep ${said}；负责人说接着改的，按原话记打回：beiming film review reject final ${arg} ${said}` };
    }
    if (open.length) {
      return { why: `${open.length} 条毛病没有着落`, lines: [...open.map(issueLine), '每条三选一：改了 / 不是毛病（写理由；负责人提的、说过改了又没好的不能选）/ 不改（要负责人的原话）'],
        next: `给 ${ids(open)} 一个着落。改好的先重出（${remake(open[0].last.kind, arg, findRun(out, (r, id) => id === open[0].last.run)?.run)}）再记：beiming film review settle ${arg} ${open[0].id} --as fixed --note "<怎么改的>"；`
          + `${open.some(x => x.source === 'watch' && !x.recheck && !x.capped) ? '不是毛病的换成 --as not-a-problem，写理由；' : ''}负责人说不改的换成 --as keep，带原话` };
    }
    if (unproved.length) {
      const since = unproved.map(x => x.settle.run).sort().at(-1), run = findRun(out, (r, id) => id >= since && isWatchable(r) && sameShots(r));
      return { why: `${unproved.length} 条毛病说改了，但没法和原来那一版比，要先有人看过`, lines: unproved.map(issueLine), next: run ? watch(run.id, ` --run ${run.id}`) : makeSample };
    }
    if (previous?.reason) return { why: previous.reason, next: previousFinalProblem(previous, arg).hint };
    if (previous?.blocked) {
      return direct ? { why: `正式版 ${previous.runId} 还没有任何结论`, next: `${showFinal(previous.runId)}。负责人还没看就要重出的，先记一句为什么：beiming film review note final ${arg} --run ${previous.runId} --note "<为什么重出>"` }
        : { why: `正式版 ${version(previous)}还没有人看过`, next: watchFinal(previous) };
    }
    if (last && last.qa.status !== 'passed') return { next: `机器质检没过，照 ${rel(join(out, last.runId, 'qa', 'report.md'))} 改好再出：${final(last.profile)}` };
    const outdated = finals.find(f => f.outdated), unseen = finals.find(f => !f.watched && !f.verdict), unsaid = finals.find(f => f.verdict !== 'approve');
    if (!finals.length || outdated) return { next: `正式出片：${final(outdated?.profile ?? wanted)}` };
    if (unseen && !direct) return { next: watchFinal(unseen) };
    // 作品改没改过这里看不出来：之后又出过小样，就把两种都说清
    const newer = unsaid && findRun(out, (r, id) => id > unsaid.runId && isSample(r));
    return { next: unsaid ? `${newer ? `正式版 ${version(unsaid)}之后又出过小样（${newer.id}）：作品改过的，先重出正式版：${final(unsaid.profile)}；没改过，就` : ''}${showFinal(unsaid.runId)}` : null };
  })();
  const showLook = () => {
    const since = gates.look.record ? Date.parse(gates.look.record.at) : 0;
    const run = findRun(out, (r, id) => jobOf(r) === 'stills' && r.outcome === 'complete' && runTime(id) > since);
    if (run) return `把样张给负责人看（${rel(join(run.dir, 'contact.jpg'))}），点头后按原话记：beiming film review approve look ${arg} ${said}`;
    return `${gates.look.status === 'rejected' ? `负责人打回了样张（「${gates.look.record.quote}」），改好重出` : '出样张给负责人看'}：beiming film stills ${arg}`;
  };

  // 负责人还没点头：先拿样张给负责人看，等的时候别的照做，只有正式出片要等。说明没写好时先写说明
  const next = settled('look') || step.draft ? step.next : `${showLook()}${step.why ? `\n等的时候先做：${step.next}` : ''}`;
  const why = [step.why, settled('look') ? null : { missing: '样张还没有给负责人看过', rejected: '负责人打回了样张', stale: `样张要重新给负责人看：${gates.look.reason}` }[gates.look.status]].filter(Boolean);
  const refuse = head => ({ message: [head, ...(step.lines ?? []).map(x => `  ${x}`)].join('\n'), hint: next });
  const blocks = { draft: step.draft ? refuse(`先不出整片：${step.why}`) : null, final: why.length ? refuse(`还不能正式出片：${why.join('；')}`) : null };
  return { film, filmDir, records, gates, direct, written, sampleWatched, issues, open, stuck, rounds, previous, finals, blocks, next };
}

const FINAL_SAID = { approve: '负责人认可了', reject: '负责人看过，要求修改', waive: '负责人说不用看' };

export const flowData = ({ film, filmDir, records, gates, ...rest }) => rest;

export function flowLines(f) {
  if (f.direct) return ['看片流程：负责人说过直接出，不再看片，只管负责人提的意见', ...f.open.map(x => `    ${issueLine(x)}`)];
  const minor = f.issues.filter(x => x.state === 'open').length - f.open.length;
  const count = [...Object.entries(ISSUE_STATE_LABELS).map(([state, label]) => [state === 'open' ? f.open.length : f.issues.filter(x => x.state === state).length, label]), [minor, '参考意见，不挡出片']]
    .filter(([n]) => n).map(([n, label]) => `${n} 条${label}`);
  return [
    '看片流程：',
    `  需求和镜头说明  ${f.written.length ? `还差 ${f.written.length} 处` : '写清楚了'}`,
    `  小样            ${f.sampleWatched ? '看过了' : '还没有人看过'}`,
    `  毛病            ${count.length ? count.join('，') : '没有'}`,
    ...f.open.map(x => `    ${issueLine(x)}`),
    ...f.finals.map(v => `  正式版          ${v.runId}${f.finals.length > 1 ? `  ${v.profile}` : ''}  ${v.outdated ? '之后又改过，要重出' : FINAL_SAID[v.verdict] ?? (v.watched ? '有人看过' : '这一版还没有人看过')}`),
  ];
}
