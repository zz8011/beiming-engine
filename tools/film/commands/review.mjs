// 北冥仓库 · film review：创作闸门的审阅记录（决定 D08）。只记录用户（或用户指定的审阅人）的原话；agent 不得自己批准。
// 记录格式与作品描述包 engine/production/review.js 相同（review/<闸>-<YYYY-MM-DD>[-n].json，见 lib/gates.mjs）：
//   approve <闸> <作品>   用户认可：--quote 原话 --source 出处 --reviewer 审阅人；reviewed 绑定被审那次运行的文件与 sha256
//   reject  <闸> <作品>   用户要求修改：同上，--issues 记逐条意见（「72: 雾太浓；S2: 天色太亮」，开头的数字另记成证据帧）；
//                        --issues-file 给结构化的问题条目（哪一帧或帧段，可再写哪一镜；十二层里的哪一层、多急），--must-change 写下次必须改什么
//   waive   <闸,闸> <作品> 豁免：--reason 必填；--quote/--source 给了才是用户豁免（才放行 --final），否则只记内部说明（comment）
//   note    <闸> <作品>   agent 自己的备注（decision = comment，reviewer = ai），留证据但不放行任何闸
//   status  <作品>        各闸当前状态
//   watch / answer / settle  <作品>   新片的看片流程：打包看片材料、收答卷、给毛病一个着落（commands/watch.mjs）
// final 闸的 approve 会把那次终渲的 run.json 写成 accepted（技术验收已通过、记录完整时）——这是「已交付」的唯一来源。
// 换了一份检出、那次终渲的运行目录不在本机时，final 闸按随作品提交的终渲摘要（review/runs/，lib/finals.mjs）里的成片指纹绑定，run.json 不回写。
// 用户的原话只记到用户看过的那一版：approve / reject 不带 --run 时不取本机没有运行目录的那一版，要写明；--run 写明的运行找不到时三种动作都不写记录。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, FilmError, usage } from '../lib/exit.mjs';
import { ROOT, rel } from '../lib/repo.mjs';
import { loadFilm } from '../lib/spec.mjs';
import { rebuildCommand } from '../lib/profiles.mjs';
import { humanIssues, isSample, issueLine, usesFlow } from '../../../engine/production/flow.js';
import { SETTLE_KINDS } from '../../../engine/production/vocab.js';
import { GATES, GATE_KIND, GATE_LABEL, STATE_LABEL, SOURCE_KINDS, flowOf, gateStatus, buildRecord, writeRecord, recordWaivers, hashFiles, shownFiles, sourceOf, repoRelIfInside, pathBaseOf, kindOfFile } from '../lib/gates.mjs';
import { readLatest, writeAtomic, listRuns, jobOf } from '../lib/rundir.mjs';
import { parseIssues, placeIssues } from '../lib/issues.mjs';
import { refreshPage } from '../lib/review-page.mjs';
import { runView } from '../lib/watch.mjs';
import { answerCommand, settleCommand, watchCommand } from './watch.mjs';
import { readFinalSummaries } from '../lib/finals.mjs';
import { envelope } from '../lib/output.mjs';

export const reviewSpec = {
  positionals: [{ name: '动作', required: true }, { name: '闸', required: false }, { name: '作品目录', required: false }],   // watch / answer / settle 没有闸：第二个是作品目录，settle 第三个是毛病编号
  options: {
    '--quote': { type: 'string', arg: '<用户原话>', help: '用户的原话，逐字（approve / reject 必填；waive 给了才是用户豁免）' },
    '--source': { type: 'string', arg: '<出处>', help: '原话出处：会话 / 日期 / 消息位置（与 --quote 一起给）' },
    '--source-kind': { type: 'enum', values: ['session', 'chat', 'im', 'email', 'meeting', 'document', 'other'], arg: '<种类>', help: '出处种类（默认 session）' },
    '--said-at': { type: 'string', arg: '<ISO 时间>', help: '用户说这句话的时间（默认记录时刻，例 2026-11-10T15:32:00+08:00）' },
    '--reviewer': { type: 'string', arg: '<审阅人>', help: '谁看的（用户本人或用户指定的审阅人）' },
    '--reason': { type: 'string', arg: '<理由>', help: 'waive 的理由（必填）' },
    '--issues': { type: 'string', arg: '<意见>', help: '逐条意见，分号隔开；开头写在哪儿：72: 雾太浓（第 72 帧）、00:47 雾太浓（时间）、S3: 天色太亮（整个镜头），都不写就是整片的意见' },
    '--issues-file': { type: 'string', arg: '<文件.json>', help: '结构化的问题条目（JSON 数组，字段见 docs/creative-review/issue.schema.json）：frame 或 frames、layer、problem、priority 必填；走看片流程的片子记负责人的意见时可以不写 layer' },
    '--must-change': { type: 'string', arg: '<文字>', help: 'reject / note：下次必须改什么（不写时 reject 取 --issues 的文字）' },
    '--note': { type: 'string', arg: '<文字>', help: 'note：助手自己的备注；settle：怎么改的，或者为什么不是毛病' },
    '--as': { type: 'enum', values: Object.keys(SETTLE_KINDS), arg: '<着落>', help: 'settle：fixed 改了（要先重出）、not-a-problem 不是毛病、keep 负责人说不改（要带原话）' },
    '--file': { type: 'string', arg: '<答卷>', help: 'answer：看片代理填好的 answers.json' },
    '--run': { type: 'string', arg: '<run-id>', help: '被审、要看的那次运行（默认该闸对应的最近一次：stills / animatic / build；watch 默认最近一次完整的小样或正式版；final 闸最近一版不在本机时，approve / reject 要写明）' },
    '--events': { type: 'string', arg: '<id,id>', help: 'final：用户确认看到的事件 id（缺省取 film.json 的全部事件）' },
    '--style-ref': { type: 'string', arg: '<文件>', help: 'final：风格对照的依据（风格卡、style-lock、基线帧目录）' },
    '--out-root': { type: 'string', arg: '<目录>', help: '运行目录的上层（默认 <作品>/out）' },
  },
};

export const REVIEW_DOC = {
  summary: '创作闸门的审阅记录（决定 D08）：只记用户（或用户指定的审阅人）的原话，agent 不得自己批准',
  usage: [
    'beiming film review approve <look|animatic|final> <作品目录> --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>" [--run <run-id>] [--issues "…"]',
    'beiming film review reject  <look|animatic|final> <作品目录> --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>" [--issues "72: 雾太浓；S2: 天色太亮"] [--issues-file <文件.json>] [--must-change "…"]',
    'beiming film review waive   <look,animatic> <作品目录> --reason "<理由>" [--quote "<用户原话>" --source "<出处>"]',
    'beiming film review note    <look|animatic|final> <作品目录> --note "<备注>" [--run <run-id>] [--issues "…"] [--issues-file <文件.json>]',
    'beiming film review status  <作品目录>',
    'beiming film review watch   <作品目录> [--run <run-id>]',
    'beiming film review answer  <作品目录> --file <答卷>',
    'beiming film review settle  <作品目录> <编号,编号> --as fixed --note "<怎么改的>"',
    'beiming film review settle  <作品目录> <编号,编号> --as not-a-problem --note "<理由>"',
    'beiming film review settle  <作品目录> <编号,编号> --as keep --quote "<负责人原话>" --source "<出处>" --reviewer "<负责人>"',
  ],
  description: [
    '三道闸（决定 D08）：look 风格关键帧（film stills）→ animatic 动态预演（film animatic）→ final 终渲（film build --final）。',
    '记录写在 <作品>/review/<闸>-<YYYY-MM-DD>[-n].json（随作品源码提交，格式同作品描述包 engine/production/review.js）。',
    '铁律：approve / reject / waive 只记用户（或用户指定的审阅人）说过的原话，原话要能在会话里逐字找到；agent 不得自己批准，',
    '也不得把「技术检查通过」写成「用户认可」。agent 自己的检查结论用 note（记成 comment，不放行任何闸）。',
    '没有用户原话的 waive 只记一条内部说明（comment），只用于自检，不放行终渲；final 闸不能豁免。',
    'final 闸 approve 后，那次终渲的 run.json 才会是 accepted——「已交付 / 用户已认可」只能由它生成。',
    '重出终渲之前，同一档位的上一版（机器 QA 通过的）要先有一条看过它的 final 记录：approve / reject，或 agent 的 note（加 --run <run-id>）；新片要有人看过才算，agent 的 note 不算。',
    '打回要记到能定位：--issues-file 给问题条目（JSON 数组，每条 frame 或 frames: [in, out)、shot、layer、problem、priority；',
    '  layer 取 model / material / lighting / plate / post / performance / camera / edit / overlay / text / sound / tech），--must-change 写下次必须改什么。',
    '那次终渲的运行目录不在本机（换了检出）时，final 闸按 review/runs/ 里的终渲摘要绑定成片指纹，run.json 不回写。',
    '',
    '新片的看片（beiming new 建的作品，film.json 里有 "flow": 1）：',
    '  watch   把最近一次完整的小样或正式版打成看片材料，打印给看片代理的那段话和预计用量。看片的要另找，不能是做这部片的。',
    '  answer  收它填好的答卷：第一遍只看图，过了才给第二遍的题；第二遍逐镜答题（一共九道，没给画风参照的不问画风那两道，只有一个镜头的不问和前后镜头比的那道），过了写成审片记录，送审页跟着更新。答漏、图上的码抄错、答「否」没写哪一帧，都会退回。',
    '  settle  给毛病一个着落。看片代理提的编号 W…，负责人提的编号 H…；必须有着落的没处理完，出不了正式片。',
    '          「改了」要先重出，那一镜的画面真的变了才收（负责人提的、说字幕旁白对不上的，声音变了也算）。选项要和那一版一样：换个档位、编码、声音重出的，',
    '          只单独渲几帧的，都不算。那一版不在这台机器上之类没法比的，照写的记，但要先有人看过才放行正式出片。',
    '          负责人提的、说过改了再看还没好的，不能记「不是毛病」；正式版看过三次还没确认改好的，只认负责人的话。',
    '          只收还没有着落的，记过的不用再记。负责人改口的：不改了用 keep，又要改的用 reject 按原话重新提。',
    '看片代理提的毛病不拦负责人：负责人按原话认可以后，之前提的都算过。',
  ],
  examples: [
    'beiming film review approve look films/my-film --quote "这版颜色可以" --source "会话 2026-11-10 第 12 条" --reviewer 用户',
    'beiming film review status films/my-film',
    'beiming film review watch films/my-film',
    'beiming film review settle films/my-film W3,W5 --as fixed --note "鞋跟断口重做，断面露出来了"',
  ],
  exitCodes: { 0: '成功', 2: '用法错误', 4: '没有可审的运行，记录、答卷不合格，或「改了」没有新画面作证', 5: '作品正被另一次运行占用' },
};

const FLOW_ACTIONS = { watch: watchCommand, answer: answerCommand, settle: settleCommand };
const ACTIONS = ['approve', 'reject', 'waive', 'note', 'status', ...Object.keys(FLOW_ACTIONS)];

// --issues-file：结构化的问题条目（JSON 数组）。这里只管读得出来、是非空数组；逐条的字段由审片记录的校验把关。
// 与 engine/production/cli.js 的 film.js review --issues-file 同一口径：文件不存在是用法错误，内容不对是不合格（退出码 4），都不写记录
function readIssuesFile(file) {
  if (!file) return undefined;
  let text;
  try { text = fs.readFileSync(path.resolve(process.env.BEIMING_CWD || process.cwd(), file), 'utf8').replace(/^\uFEFF/, ''); } catch (e) { throw usage(`--issues-file 读不了：${file}（${e.code === 'ENOENT' ? '文件不存在' : e.code || e.message}）`, '给一个 JSON 文件，内容是问题条目数组'); }
  const bad = why => new FilmError(EXIT.CONTRACT, 'issues-invalid', `--issues-file ${why}：${file}`, '内容是问题条目数组，例：[{ "frame": 72, "layer": "text", "problem": "片名停留不足", "priority": "P1" }]；字段见 docs/creative-review/issue.schema.json');
  let v;
  try { v = JSON.parse(text); } catch { throw bad('不是合法 JSON'); }
  if (!Array.isArray(v) || !v.length) throw bad('要是非空的问题条目数组');
  return v;
}

function findRun(film, outRoot, gate, runId, flow = null) {
  const kind = GATE_KIND[gate];
  // final 闸审的是最近一次成功的终渲（工作版 build 不算）：本机的运行目录与随作品提交的终渲摘要里取 run-id 最新的；其余闸取该类运行的 latest 指针
  const entries = gate === 'final' ? readFinalSummaries(film.dir) : [];
  if (gate === 'final') {
    const invalid = [...(entries.errors || [])];
    for (const e of entries) {
      if (typeof e.summary.film !== 'string' || !e.summary.film.trim() || e.summary.film !== film.id) {
        invalid.push({ name: e.name, reason: `摘要归属作品 ${JSON.stringify(e.summary.film)} 与当前作品 ${film.id} 不符` });
      }
    }
    if (invalid.length) {
      throw new FilmError(
        EXIT.CONTRACT,
        'final-summary-invalid',
        `终渲摘要校验失败：${invalid.map(x => `${x.name}：${x.reason}`).join('；')}`,
        '请检查并修复或移除 review/runs/ 下损坏、不可读、结构/枚举非法或不属于当前作品的终渲摘要',
      );
    }
  }
  const summaries = entries.map(x => x.summary);
  const id = runId || (gate === 'final'
    ? [listRuns(outRoot).find(x => jobOf(x.run) === 'build' && x.run?.final && ['passed', 'accepted'].includes(x.run?.status))?.id, summaries.filter(x => x.qa?.status === 'passed').at(-1)?.runId].filter(Boolean).sort().at(-1) || null
    // 新片的小样出动态预演或工作版都行，取最近的一次
    : flow && gate === 'animatic' ? listRuns(outRoot).find(x => x.run && isSample(x.run))?.id ?? null : readLatest(outRoot, kind));
  const cmd = { stills: 'stills', animatic: 'animatic', build: 'build' }[kind];
  if (!id) throw new FilmError(EXIT.CONTRACT, 'nothing-to-review', `${GATE_LABEL[gate]}没有可审的运行：还没有成功的 ${kind} 运行`, `先出给用户看的东西：beiming film ${cmd} ${film.relDir}${kind === 'build' ? ' --final' : ''}`);
  const dir = path.join(outRoot, id);
  let run;
  try { run = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')); } catch {
    // 换了一份检出：那次终渲的运行目录不在本机，但随作品提交的摘要在——按摘要里的成片指纹绑定
    const summary = summaries.find(x => x.runId === id);
    if (!summary) throw new FilmError(EXIT.USAGE, 'run-unknown', `找不到运行 ${id}（${rel(dir)}/run.json）`, gate === 'final' ? '核对版号：本机的运行目录和随作品提交的终渲摘要里都没有它。不带 --run 时 note 会记到最近一版，不是这一版' : undefined);
    if (summary.film !== film.id) throw new FilmError(EXIT.CONTRACT, 'final-summary-film-mismatch', `终渲摘要 ${id} 归属作品 ${JSON.stringify(summary.film)}，与当前作品 ${film.id} 不符`);
    if (summary.qa?.status !== 'passed') throw new FilmError(EXIT.CONTRACT, 'run-not-passed', `运行 ${id} 的机器 QA 是 ${summary.qa?.status || 'not-run'}，不能拿来审`, '终渲要先过机器 QA 门；修好后重新终渲');
    const base = pathBaseOf(film);
    return { id, dir: null, run: null, reviewed: summary.files.map(f => ({ path: path.relative(base, path.join(dir, f.file)).split(path.sep).join('/'), sha256: f.sha256, kind: kindOfFile(f.file) })) };
  }
  const work = gate === 'animatic' && jobOf(run) === 'build' && !run.final && !run.profile?.sizeOverride;   // 工作版也是小样
  if (jobOf(run) !== kind && !work) throw new FilmError(EXIT.USAGE, 'run-kind', `运行 ${id} 是 ${jobOf(run)}，${GATE_LABEL[gate]}要审的是 ${kind}`);
  // look / animatic 审的是给用户看的东西：编排跑完（outcome = complete）就能审；final 审交付件，必须技术验收通过
  const viewable = gate === 'final' ? ['passed', 'accepted'].includes(run.status) : (run.outcome === 'complete' || ['passed', 'accepted'].includes(run.status));
  if (!viewable) throw new FilmError(EXIT.CONTRACT, 'run-not-passed', `运行 ${id} 的状态是 ${run.status}${run.outcome ? `（${run.outcome}）` : ''}，不能拿来审`, gate === 'final' ? '终渲要先过机器 QA 门；修好后重新终渲' : '先修好并重新出给用户看的东西');
  if (gate === 'final' && !run.final) throw new FilmError(EXIT.CONTRACT, 'final-needs-final-run', `运行 ${id} 不是终渲（没加 --final），final 闸只审终渲`, rebuildCommand(film, { final: true, profile: run.profile }));
  return { id, dir, run };
}

async function validateAccepted(body, runDir) {
  const p05 = path.join(ROOT, 'engine/production/film.js');
  const { validateRenderResult } = await import('../../../engine/production/project.js');
  const r = validateRenderResult(body, { strict: true, runDir, expectedFrameCount: body.expected?.frames });
  return { ok: r.ok, diagnostics: r.diagnostics, validator: fs.existsSync(p05) ? 'engine/production/project.js（P05 的 validate-result 合入后改用它）' : 'engine/production/project.js' };
}

export async function reviewCommand(opts, positionals) {
  const [action, gateArg, dirArg] = positionals;
  if (!ACTIONS.includes(action)) throw usage(`review 的动作只能是 ${ACTIONS.join(' / ')}，收到「${action}」`);
  const gateless = action === 'status' || Object.hasOwn(FLOW_ACTIONS, action), filmArg = gateless ? gateArg : dirArg;
  if (gateless && action !== 'settle' && dirArg) throw usage(`review ${action} 只要 <作品目录>`);
  if (!filmArg) throw usage(`缺少参数：${gateless ? '作品目录' : '闸 与 作品目录'}`, `例：beiming film review ${gateless ? `${action} films/my-film` : `${action} look films/my-film`}`);
  const film = loadFilm(filmArg);
  const outRoot = opts.outRoot ? path.resolve(opts.outRoot) : film.outRoot;
  if (Object.hasOwn(FLOW_ACTIONS, action)) return FLOW_ACTIONS[action](opts, film, outRoot, dirArg);
  const warnings = [];

  if (action === 'status') {
    const st = await gateStatus(film);
    const lines = GATES.map(g => `${GATE_LABEL[g].padEnd(14)} ${st[g].required ? '必审' : '可选'}  ${STATE_LABEL[st[g].state] || st[g].state}${st[g].at ? `  ${st[g].at}` : ''}${st[g].quote ? `  「${st[g].quote}」` : ''}${st[g].state !== 'approved' && st[g].reason ? `  ${st[g].reason}` : ''}`);
    for (const x of st.invalid) lines.push(`  ✗ 不算数的记录 ${x.file}：${x.problems.join('；')}`);
    return { env: envelope({ command: 'film review status', outputs: [], warnings, data: { film: film.relDir, by: st.by, gates: st, invalid: st.invalid } }), human: lines.join('\n') };
  }

  const gates = action === 'waive' ? String(gateArg).split(',').map(s => s.trim()).filter(Boolean) : [gateArg];
  for (const g of gates) if (!GATES.includes(g)) throw usage(`闸只能是 ${GATES.join(' / ')}，收到「${g}」`);
  if ((opts.quote && !opts.source) || (!opts.quote && opts.source)) throw usage('--quote 与 --source 要一起给：原话和它的出处缺一不可');
  const now = new Date();
  const recordedBy = { kind: 'ai', name: 'agent（beiming film review）' };
  // 新片每记完一条都说下一步；老作品照旧不说
  const after = () => {
    if (!usesFlow(film.raw)) return { data: {}, line: '' };
    const { next } = flowOf(film, { outRoot });
    return { data: { next }, line: `\n${next ? `下一步：${next}` : '这部片的流程走完了。'}` };
  };

  if (opts.quote) sourceOf(opts.source, { kind: opts.sourceKind || 'session', at: opts.saidAt || null }, now);   // --source-kind / --said-at 写错了先报
  if (action === 'waive') {
    if (gates.includes('final')) throw usage('final 闸不能豁免：终渲必须由用户看过成片后 approve');
    if (!opts.reason) throw usage('waive 要写 --reason <理由>');
    const r = await recordWaivers(film, gates, { reason: opts.reason, quote: opts.quote, source: opts.source, sourceKind: opts.sourceKind, saidAt: opts.saidAt, reviewer: opts.reviewer, recordedBy });
    if (r.kind === 'internal') warnings.push({ code: 'waiver-internal', message: '没有 --quote / --source：只记了内部豁免说明（comment），只用于自检，不放行 --final' });
    const n = after();
    return { env: envelope({ command: 'film review waive', outputs: r.files.map(f => ({ path: f, sha256: null, kind: 'review' })), warnings, data: { gates, kind: r.kind, records: r.files, ...n.data } }), human: `已记${r.kind === 'user' ? '用户豁免' : '内部豁免说明（不放行 --final）'}：${gates.join('、')} → ${r.files.join('、')}${n.line}` };
  }

  const gate = gates[0];
  const flow = usesFlow(film.raw) ? flowOf(film, { outRoot }) : null, asFilm = { ...film, strict: Boolean(flow) };
  if (opts.mustChange && action === 'approve') throw usage('--must-change 只用于 reject / note');
  const issueItems = readIssuesFile(opts.issuesFile);
  // 问题条目写了评分维度的，否定的维度（rejectedOn）就取它们
  const dimensions = [...new Set((issueItems || []).map(x => x?.dimension).filter(Boolean))];
  const seen = r => r.reviewed || hashFiles(film, shownFiles(r.dir, r.run));
  if (action === 'note') {
    if (!opts.note) throw usage('note 要写 --note <备注>');
    const issues = parseIssues(opts.issues, asFilm);
    let reviewed = [], unbound = '那次运行里没有可绑定的成片文件';
    try { reviewed = seen(findRun(film, outRoot, gate, opts.run, flow)); } catch (e) { if ((opts.run && e.short === 'run-unknown') || e.short === 'final-summary-invalid' || e.short === 'final-summary-film-mismatch') throw e; unbound = e.message; /* 备注可以不绑定运行；写明的运行根本找不到（多半是抄错了版号）或摘要校验失败才拒绝，不留绑不上或被污染的记录 */ }
    if (opts.run && !reviewed.length) warnings.push({ code: 'note-unbound', message: `这条审片意见没有绑定到运行 ${opts.run}（${unbound}）：它不算那一版的结论` });
    const rec = await buildRecord(film, { gate, decision: 'comment', reviewer: { kind: 'ai', name: opts.reviewer || 'agent' }, recordedBy, summary: opts.note, notes: issues.notes, evidenceFrames: issues.frames, reviewed, issues: issueItems, mustChange: opts.mustChange }, { now });
    const file = await writeRecord(film, rec), n = after();
    return { env: envelope({ command: 'film review note', outputs: [{ path: file, sha256: null, kind: 'review' }], warnings, data: { gate, decision: 'comment', record: file, ...n.data } }), human: [`已记备注（comment，不放行任何闸）→ ${file}`, ...warnings.map(w => `[警告] ${w.message}`)].join('\n') + n.line };
  }

  if (!opts.quote || !opts.source) throw usage(`${action} 要给 --quote "<用户原话>" 与 --source "<出处>"`, 'approve / reject 只能记录用户（或用户指定的审阅人）说过的原话；agent 自己的结论用 review note');
  if (!opts.reviewer) throw usage(`${action} 要给 --reviewer "<审阅人>"（用户本人或用户指定的人）`);
  if (opts.quote.trim().length < 2) throw usage('--quote 太短：要逐字写用户的原话');
  if ((opts.events || opts.styleRef) && gate !== 'final') throw usage('--events / --style-ref 只用于 final 闸');
  if (opts.events && film.events.length) {
    const ids = new Set(film.events.map(e => e.id));
    const bad = opts.events.split(',').map(x => x.trim()).filter(x => x && !ids.has(x));
    if (bad.length) throw usage(`--events 里有 film.json 事件表没有的 id：${bad.join('、')}`, `可用：${[...ids].join('、')}`);
  }
  const styleRefAbs = opts.styleRef ? path.resolve(opts.styleRef) : null;
  if (styleRefAbs && !fs.existsSync(styleRefAbs)) throw usage(`--style-ref 指的文件不存在：${opts.styleRef}`, '给风格卡、style-lock 或基线帧的路径（相对当前目录）');
  const styleRefRel = styleRefAbs ? repoRelIfInside(styleRefAbs) : null;
  if (styleRefAbs && !styleRefRel) throw usage(`--style-ref 必须在仓库内（真实路径不能逃出仓库）：${path.basename(styleRefAbs)}`, '把风格卡、style-lock 或基线帧放到仓库内再引用');
  const source = sourceOf(opts.source, { kind: opts.sourceKind || 'session', at: opts.saidAt || null }, now);   // 先查写法（用法错误不必等找运行）
  const r = findRun(film, outRoot, gate, opts.run, flow);
  // 用户的原话只记到用户看过的那一版：最近一版只有入库的摘要（运行目录不在本机）时不替用户猜，要写明 --run
  if (!opts.run && !r.dir) throw usage(`最近一版通过机器 QA 的终渲 ${r.id} 不在这份检出里（只有入库的摘要）：用户看的是哪一版，要用 --run 写明`, `看的就是它：加 --run ${r.id}；看的是本机留着的另一版：加那一版的运行号（运行目录的名字）`);
  const decision = action === 'approve' ? 'approve' : 'reject';
  // 新片按所看那次运行自己的镜头表记（看完又改了镜头表的，认可的仍是看过的那一张）；意见逐条编号，之后每条都要有着落
  const seenRun = flow ? r.run?.expected : null, view = seenRun ? runView(film, r.run) : null;
  const issues = parseIssues(opts.issues, seenRun ? { fps: seenRun.fps, frameCount: seenRun.frames, shots: seenRun.shots, from: view.from } : asFilm);
  const mustChange = decision === 'reject' ? opts.mustChange || issues.notes : undefined;
  const items = flow ? humanIssues(flow.records, { decision, issues: placeIssues([...(issueItems ?? []), ...issues.items], view ?? film), mustChange: opts.mustChange, quote: opts.quote }) : issueItems;
  const rec = await buildRecord(film, {
    gate, decision, reviewer: { kind: 'human', name: opts.reviewer }, quote: opts.quote, source, recordedBy,
    reviewed: seen(r), notes: issues.notes, evidenceFrames: issues.frames, issues: items?.length ? items : undefined,
    ...(mustChange ? { mustChange } : {}), ...(decision === 'reject' && dimensions.length ? { rejectedOn: dimensions } : {}),
  }, { now, view });
  const file = await writeRecord(film, rec, { view });
  const outputs = [{ path: file, sha256: null, kind: 'review' }];
  let human = `已记 ${GATE_LABEL[gate]}：${decision === 'approve' ? '认可' : '要修改'}（${opts.reviewer}：「${opts.quote}」）→ ${file}`;
  let accepted = null;
  if (flow && items.length) human += `\n${items.map(x => `  ${issueLine(x)}`).join('\n')}`;
  if (decision === 'reject' && !issueItems && !flow) warnings.push({ code: 'reject-unlocated', message: `这条打回没有结构化的问题条目，片型表里只能算「没有定位到层」：下次用 --issues-file 记到哪一帧或帧段（可再写哪一镜）、哪一层（见 beiming film review --help）${mustChange ? '' : '；也没有写下次必须改什么（--must-change）'}` });
  if (!r.dir) warnings.push({ code: 'run-not-local', message: `运行 ${r.id} 的运行目录不在这份检出里：记录已按终渲摘要里的成片指纹绑定，那次的 run.json 没有回写${decision === 'approve' ? '（要把那次运行标成 accepted，得在留着运行目录的那份检出里记这条认可）' : ''}` });

  if (gate === 'final' && r.dir) {
    // 把那次终渲的 run.json 写成用户认可；status = accepted 还要求技术验收已通过、校验器认可
    const f = path.join(r.dir, 'run.json');
    const body = JSON.parse(fs.readFileSync(f, 'utf8'));
    const review = { reviewerKind: 'human', reviewer: opts.reviewer, decision, quote: opts.quote, source, record: `review/${path.basename(file)}`, recordedAt: rec.at ?? rec.recordedAt, ...(issues.frames ? { evidenceFrames: issues.frames } : {}) };
    const ca = body.creativeAcceptance || {};
    ca.reviews = [...(ca.reviews || []), review];
    if (decision === 'approve') {
      ca.status = 'accepted';
      // 用户确认看到的事件：作品声明了事件表时只认表里的 id；没有事件表时记用户说的可见事件（原样文字）
      const declared = film.events.map(e => e.id).filter(Boolean);
      const ev = opts.events ? opts.events.split(',').map(s => s.trim()).filter(Boolean) : declared;
      ca.events = ev.map(id => ({ id, declared: declared.includes(id), confirmedBy: opts.reviewer, record: file }));
      if (opts.styleRef) ca.styleComparison = [{ against: styleRefRel, by: opts.reviewer, record: file }];
      body.creativeAcceptance = ca;
      const tech = body.technicalAcceptance?.status;
      if (tech === 'passed') {
        const trial = { ...body, status: 'accepted' };
        const v = await validateAccepted(trial, r.dir);
        if (v.ok) { body.status = 'accepted'; accepted = true; }
        else {
          accepted = false;
          warnings.push({ code: 'accepted-incomplete', message: `用户认可已记下，但运行还不能标为 accepted：${v.diagnostics.map(d => d.message).join('；')}（补 --style-ref <风格对照依据> 或 --events 后再 approve 一次）` });
        }
      } else {
        accepted = false;
        warnings.push({ code: 'accepted-without-technical', message: `用户认可已记下，但这次终渲的技术验收是 ${tech}：机器 QA 通过前不能称「已交付」` });
      }
    } else { ca.status = 'rejected'; body.creativeAcceptance = ca; }
    writeAtomic(f, JSON.stringify(body, null, 2) + '\n');
    outputs.push({ path: rel(f), sha256: null, kind: 'run-json' });
    if (accepted) human += `\n运行 ${r.id} 已标为 accepted：可以称「已交付（用户已认可）」。`;
    else if (decision === 'approve') human += `\n运行 ${r.id} 还不是 accepted（见警告），不要对外称「已交付」。`;
  }
  if (flow && r.dir) outputs.push(...await refreshPage(film, r, outRoot, warnings));
  if (warnings.length) human += '\n' + warnings.map(w => `[警告] ${w.message}`).join('\n');
  const n = after();
  human += n.line;
  return { env: envelope({ command: `film review ${action}`, outputs, runJson: gate === 'final' && r.dir ? rel(path.join(r.dir, 'run.json')) : null, warnings, data: { gate, decision, record: file, run: r.id, accepted, ...(flow ? { issues: items } : {}), ...n.data } }), human };
}
