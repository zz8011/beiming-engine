// 北冥引擎 · 创作闸门的审片记录（决策 D08）：films/<名>/review/<闸>-<日期>[-n].json，一条记录一个文件，只增不改；
// 另认 films/<名>/review/waivers.json（{ "waivers": [ 豁免记录… ] }，给命令行之外录入的豁免用，每条按 decision = waive 校验）。
// 字段与验收题库 H6 对齐（tools/eval/lib/review.mjs）：gate、decision、quote（用户原话，逐字）、source（出处）、at（写记录的时间）。
// 三道闸 look（风格关键帧）→ animatic（动态预演）→ final（终渲成片），另有只记录、不阻断的 structure（导演方法 ⛔1 结构确认）。
// 对应 routes/directing/DIRECTING.md 的关口：⛔1 = structure、⛔2 = look、⛔3 = animatic、⛔4 = final。
//
// 规则（validateReview 逐条检查，不合格的记录在状态计算里当作不存在）：
//   - approve / reject / waive 只能由人做：reviewer.kind 必须是 human、reviewer.name 不能是 agent（vocab.js 的 isAgentName），并带用户原话 quote 与出处 source { kind, ref, at }。
//     记录里没有原话（或原话是占位符）就无效。agent 只能写 decision = comment（看片的答卷、毛病的着落、备注），永远推不动状态。
//   - approve 必须列出用户看过的文件 reviewed[{ path, sha256 }]；animatic 认可同时冻结当时的镜头表（timing），
//     之后切点改了，这条认可自动失效（status 显示 stale 与差异）；look 认可冻结 style 的 id / version。
//   - waive 只能用于 look / animatic（用户明确说跳过，原话入档）；final 不能豁免：没有用户对成片的认可，就没有「已交付」。
//   - reject 要写 rejectedOn（否定的维度，取 RUBRIC 的维度 id）与 mustChange（下次必须改什么）。
//   - 看片流程（flow.js）的两种记录都是 comment：watch 是看片代理的答卷；settles 是毛病的处置（改了 / 不是毛病 / 不改）。
//     「不改」是人的决定，和认可、否定一样要有用户原话与出处；毛病现在到哪一步由 flow.js 按时间推算，不回写旧记录。
//
// 接口：
//   buildReview(input, { now })        由命令行参数拼出记录：算所看文件的 sha256、冻结镜头表 / 风格版本
//   validateReview(record, { film, stored })  → { ok, diagnostics }；帧与镜头在不在作品里只在写记录时核对，stored = true（读回已写下的记录）不核对：
//                                      打回之后照意见改了镜头表，那条打回照样算数
//   writeReview(filmDir, record)       原子地新建 review/<闸>-<YYYY-MM-DD>[-n].json，不覆盖已有记录，返回 { path, sha256 }
//   readReviews(filmDir, { film })     → { records: [{ file, name, record, valid, diagnostics }], diagnostics }（含 waivers.json 的每一条，name 写成 waivers.json#<序号>）
//   recordTime(record)                 写记录的时间（at；旧记录的 recordedAt 也认）
//   gateVerdict(records, gate, film)   某道闸的当前结论：approved / waived / rejected / stale / missing，附依据记录
//   finalReviewsFor(records, shas, gate)   看过某版成片（按文件 sha256）的有效 final 记录（gate 默认 final）：人的认可 / 否定与 agent 的 comment 都在内
//   readFinalSummaries(filmDir)        入库的终渲摘要 review/runs/<run-id>.json（出片编排写，格式见 tools/film/lib/finals.mjs），按 run-id 从旧到新
//   previousFinalVerdict(filmDir, profile, records)  重出终渲前的判定：同一档位最近一版机器 QA 通过却没有看过它的 final 记录 → blocked
//   previousFinalProblem(verdict, filmArg)           blocked 时的拒绝理由与补记录的命令（film.js gate 与 beiming film build --final 共用）
//   validateCreativeAcceptance(c)      RenderResult.creativeAcceptance 的 v2 规则：accepted 至少要一条人工认可（带原话与出处）
//   常量：GATES、RECORD_GATES、DECISIONS、REVIEWER_KINDS、SOURCE_KINDS、RUBRIC_DIMENSIONS、VETOES、ISSUE_LAYERS、ISSUE_PRIORITIES
// 评分维度与一票否决项的含义见 docs/creative-review/SCORING-GUIDE.md（两边的 id 由测试保持一致）。
import { existsSync, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizeRelativePath, validateCreativeAcceptance as validateCreativeContract } from './project.js';
import { createExclusive, formatJson, readJsonFile, sha256File, sha256Text } from './io.js';
import { eventsSignature, timingSignature } from './timeline.js';
import {
  DECISIONS, HUMAN_DECISIONS, ISSUE_LAYERS, ISSUE_PRIORITIES, ISSUE_STATUSES, REVIEWER_KINDS, RUBRIC_DIMENSIONS, SETTLE_KINDS, SOURCE_KINDS, VERDICTS, VETOES,
  WATCH_ANSWERS, WATCH_KINDS, WATCH_QUESTIONS, isAgentName, isPlaceholderQuote,
} from './vocab.js';

// 取值表在 vocab.js（project.js 的 RenderResult 校验也用它）；这里转出，保持 review.js 的接口不变
export { DECISIONS, HUMAN_DECISIONS, ISSUE_LAYERS, ISSUE_PRIORITIES, ISSUE_STATUSES, REVIEWER_KINDS, RUBRIC_DIMENSIONS, SOURCE_KINDS, VERDICTS, VETOES, isPlaceholderQuote };

export const REVIEW_SCHEMA_VERSION = 1;
export const GATES = Object.freeze(['look', 'animatic', 'final']);
export const RECORD_GATES = Object.freeze(['structure', ...GATES]);

const FIELDS = ['schemaVersion', 'film', 'gate', 'decision', 'reviewer', 'quote', 'source', 'recordedBy', 'at', 'recordedAt', 'reviewed', 'timing', 'style',
  'shots', 'issues', 'scores', 'vetoes', 'evidenceFrames', 'rejectedOn', 'mustChange', 'summary', 'notes', 'watch', 'settles'];
/** 要逐条有着落的毛病的编号：看片代理提的 W1…，人提的 H1…，全片连续编号。 */
export const ISSUE_ID = /^[WH][1-9]\d*$/;
export const WAIVERS_FILE = 'waivers.json';

/** 写记录的时间：at（现行写法）；早期记录写的是 recordedAt。 */
export const recordTime = record => record?.at ?? record?.recordedAt;
const SHA = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.trim().length > 0;

const PRIVATE_PATH = /(\/Users\/[^/\s]+|\/home\/[^/\s]+|[A-Za-z]:\\Users\\|~\/\.)/;

// ───────────────────────── 校验 ─────────────────────────

export function validateReview(record, { film = null, stored = false } = {}) {
  const placed = stored ? null : film;
  const diagnostics = [];
  const err = (code, path, message, hint = '') => diagnostics.push({ level: 'error', code, path, message, hint });
  const warn = (code, path, message, hint = '') => diagnostics.push({ level: 'warning', code, path, message, hint });
  if (!isObj(record)) { err('review-invalid', '$', '审片记录必须是 JSON 对象'); return { ok: false, diagnostics }; }
  for (const k of Object.keys(record)) if (!FIELDS.includes(k)) warn('review-unknown-field', k, `未知字段 ${k}`);
  if (record.schemaVersion !== REVIEW_SCHEMA_VERSION) err('review-schema', 'schemaVersion', `schemaVersion 必须是 ${REVIEW_SCHEMA_VERSION}`);
  if (!isStr(record.film)) err('review-film', 'film', 'film 写作品 id');
  else if (film && record.film !== film.id) err('review-film', 'film', `记录属于作品 ${record.film}，不是 ${film.id}`);
  if (!RECORD_GATES.includes(record.gate)) err('review-gate', 'gate', `gate 只能是 ${RECORD_GATES.join(' / ')}`);
  if (!DECISIONS.includes(record.decision)) err('review-decision', 'decision', `decision 只能是 ${DECISIONS.join(' / ')}`);
  const keeps = Array.isArray(record.settles) && record.settles.some(x => x?.as === 'keep');
  const human = HUMAN_DECISIONS.includes(record.decision) || keeps, act = keeps ? '「不改」' : record.decision;

  const rv = record.reviewer;
  if (!isObj(rv) || !REVIEWER_KINDS.includes(rv.kind) || !isStr(rv.name)) err('review-reviewer', 'reviewer', 'reviewer 是 { kind: human | ai, name }');
  else if (human && rv.kind !== 'human') {
    err('review-ai-decision', 'reviewer.kind', `${act} 只能由用户或指定审片人做；agent 不能自己批准、否决或豁免`, 'agent 的话写 decision = comment；用户的结论由用户说、你照原话记录');
  } else if (human && isAgentName(rv.name)) {
    err('review-agent-reviewer', 'reviewer.name', `reviewer 写的是 agent（${JSON.stringify(rv.name)}）：${act} 只能由用户或指定审片人做，agent 不能自己批准、否决或豁免`,
      '用户的结论由他说；reviewer 写用户或指定审片人（命令行默认「用户」），录入的 agent 写在 recordedBy');
  }

  if (human) {
    if (!isStr(record.quote)) err('review-quote-missing', 'quote', '没有用户原话：这条记录无效', '把用户说的话原样写进 quote（含标点），不要改写、不要概括');
    else if (isPlaceholderQuote(record.quote)) err('review-quote-placeholder', 'quote', `quote 是占位符或自评口吻（${JSON.stringify(record.quote)}）：这条记录无效`, '只能写用户的原话');
    const s = record.source;
    if (!isObj(s)) err('review-source-missing', 'source', '没有出处：source 写 { kind, ref, at }', '例：{ "kind": "session", "ref": "Claude Code 会话，2026-11-10 用户第 14 条消息", "at": "2026-11-10T15:32:00+08:00" }');
    else {
      if (!SOURCE_KINDS.includes(s.kind)) err('review-source-kind', 'source.kind', `source.kind 只能是 ${SOURCE_KINDS.join(' / ')}`);
      if (!isStr(s.ref)) err('review-source-ref', 'source.ref', 'source.ref 写能找回这句话的出处（会话、消息、邮件、会议纪要）');
      else if (isPlaceholderQuote(s.ref)) err('review-source-ref', 'source.ref', `source.ref 是占位符：${JSON.stringify(s.ref)}`);
      if (!(isStr(s.at) && ISO.test(s.at) && !Number.isNaN(Date.parse(s.at)))) err('review-source-at', 'source.at', 'source.at 写用户说这句话的时间（ISO 8601，如 2026-11-10T15:32:00+08:00）');
      for (const k of ['ref']) if (isStr(s[k]) && PRIVATE_PATH.test(s[k])) warn('review-private-path', `source.${k}`, '出处里有本机路径：记录随作品入库，改写成不含用户名的说法');
    }
    if (isStr(record.quote) && PRIVATE_PATH.test(record.quote)) warn('review-private-path', 'quote', '原话里有本机路径：记录会入库，确认可以公开');
  } else if (record.decision === 'comment' && !isStr(record.summary) && !isStr(record.quote) && !Array.isArray(record.issues)) {
    err('review-comment-empty', 'summary', 'comment 记录要写 summary（备注，例如"代理检查通过 / 未通过"）、issues 或 quote 之一');
  }

  const rb = record.recordedBy;
  if (!isObj(rb) || !isStr(rb.name) || !REVIEWER_KINDS.includes(rb.kind)) err('review-recorded-by', 'recordedBy', 'recordedBy 是录入这条记录的人或 agent：{ kind: human | ai, name }');
  const at = recordTime(record);
  if (record.at !== undefined && record.recordedAt !== undefined) err('review-at', 'at', 'at 与 recordedAt 只写一个（recordedAt 是旧写法）');
  else if (!(isStr(at) && ISO.test(at) && !Number.isNaN(Date.parse(at)))) err('review-at', 'at', 'at 写录入这条记录的时间（ISO 8601，如 2026-11-10T15:40:00+08:00）');
  else {
    if (record.recordedAt !== undefined) warn('review-legacy-field', 'recordedAt', 'recordedAt 是旧写法，现行字段名是 at（写记录的时间）');
    // 记录只能在用户说话之后写（验收题库 H6 同一规则）：允许 2 秒的时钟误差
    const said = Date.parse(record.source?.at ?? '');
    if (human && Number.isFinite(said) && Date.parse(at) + 2000 < said) err('review-at-before-quote', 'at', `记录时间 ${at} 早于用户说这句话的时间 ${record.source.at}：原话只能在听到之后记`, '核对 source.at 写的是用户说话的时间、at 是录入时间');
  }

  if (record.decision === 'waive') {
    if (record.gate === 'final') err('review-final-waive', 'gate', 'final 不能豁免：「已交付 · 用户已认可」必须有用户对成片的认可原话', '用户不看片就要交，状态停在 qa-passed，对外写「技术检查通过，未经用户审看」');
    if (record.gate === 'structure') err('review-structure-waive', 'gate', 'structure 只记录、不阻断，不需要豁免');
  }

  const files = record.reviewed;
  if (files !== undefined && !Array.isArray(files)) err('review-files', 'reviewed', 'reviewed 是 [{ path, sha256, kind }]');
  else if (Array.isArray(files)) files.forEach((x, i) => {
    const p = `reviewed[${i}]`;
    if (!isObj(x)) { err('review-files', p, '必须是对象'); return; }
    const n = normalizeRelativePath(x.path);
    if (!n.ok) err('review-files', `${p}.path`, `路径相对作品的路径基准：${n.message}`);
    if (!(typeof x.sha256 === 'string' && SHA.test(x.sha256))) err('review-files', `${p}.sha256`, 'sha256 是 64 位小写十六进制');
  });
  if (record.decision === 'approve' && GATES.includes(record.gate) && !(Array.isArray(files) && files.length)) {
    err('review-files-missing', 'reviewed', `${record.gate} 的认可必须列出用户看过的文件（路径与 sha256）`, '认可针对的是具体版本：风格帧 / 预演片 / 成片，换了文件就要重新给用户看');
  }

  if (record.gate === 'animatic' && record.decision === 'approve') {
    const t = record.timing;
    if (!isObj(t) || !Number.isInteger(t.fps) || !Number.isInteger(t.frameCount) || !Array.isArray(t.shots) || !SHA.test(t.timingSha256 ?? '') || !SHA.test(t.eventsSha256 ?? '')) {
      err('review-timing', 'timing', 'animatic 认可必须冻结当时的镜头表：timing { fps, frameCount, shots, timingSha256, eventsSha256 }（buildReview 会自动生成）');
    }
  }
  if (record.gate === 'look' && record.decision === 'approve' && film?.style && !(isObj(record.style) && isStr(record.style.id) && record.style.version !== undefined)) {
    err('review-style', 'style', 'look 认可必须冻结当时的风格：style { id, version }（buildReview 会自动生成）');
  }

  if (record.shots !== undefined) {
    if (!Array.isArray(record.shots)) err('review-shots', 'shots', 'shots 是逐镜结论 [{ id, verdict, note }]');
    else record.shots.forEach((s, i) => {
      if (!isObj(s) || !isStr(s.id) || !VERDICTS.includes(s.verdict)) err('review-shots', `shots[${i}]`, `每镜写 { id, verdict: ${VERDICTS.join(' | ')}, note }`);
      else if (placed && !placed.shots.some(x => x.id === s.id)) err('review-shots', `shots[${i}].id`, `作品里没有镜头 ${s.id}`);
    });
  }
  if (record.issues !== undefined) {
    if (!Array.isArray(record.issues)) err('review-issues', 'issues', 'issues 是问题条目数组（见 docs/creative-review/issue.schema.json）');
    else record.issues.forEach((x, i) => diagnostics.push(...validateIssue(x, { film: placed, path: `issues[${i}]` })));
  }
  if (record.watch !== undefined) validateWatch(record, err);
  if (record.settles !== undefined) {
    if (record.decision !== 'comment' || !Array.isArray(record.settles) || !record.settles.length) err('review-settles', 'settles', '处置写成 comment 记录里的数组 [{ id, as, note }]', 'beiming film review settle <作品> <编号>');
    else record.settles.forEach((x, i) => {
      if (!isObj(x) || !ISSUE_ID.test(x.id ?? '') || !Object.hasOwn(SETTLE_KINDS, x.as)) err('review-settles', `settles[${i}]`, `每条写 { id: 毛病编号, as: ${Object.keys(SETTLE_KINDS).join(' | ')}, note }`);
      else if (x.as !== 'keep' && !isStr(x.note)) err('review-settles', `settles[${i}].note`, x.as === 'fixed' ? '「改了」要写明怎么改的' : '「不是毛病」要写理由，会原样列给负责人看');
    });
  }
  if (record.scores !== undefined) {
    if (!isObj(record.scores)) err('review-scores', 'scores', 'scores 是 { 维度 id: 1–10 }');
    else for (const [k, v] of Object.entries(record.scores)) {
      if (!Object.hasOwn(RUBRIC_DIMENSIONS, k)) err('review-scores', `scores.${k}`, `没有评分维度 ${k}；可用：${Object.keys(RUBRIC_DIMENSIONS).join(' / ')}`);
      else if (!(Number.isInteger(v) && v >= 1 && v <= 10)) err('review-scores', `scores.${k}`, '分数是 1–10 的整数（锚点见 docs/creative-review/SCORING-GUIDE.md）');
    }
  }
  if (record.vetoes !== undefined) {
    if (!Array.isArray(record.vetoes) || record.vetoes.some(v => !Object.hasOwn(VETOES, v))) err('review-vetoes', 'vetoes', `vetoes 取值：${Object.keys(VETOES).join(' / ')}`);
  }
  if (record.evidenceFrames !== undefined && !(Array.isArray(record.evidenceFrames) && record.evidenceFrames.every(f => Number.isInteger(f) && f >= 0))) {
    err('review-evidence-frames', 'evidenceFrames', 'evidenceFrames 是非负整数帧号数组');
  }
  if (record.decision === 'reject') {
    if (!(Array.isArray(record.rejectedOn) && record.rejectedOn.length)) warn('review-reject-dimensions', 'rejectedOn', '否定要写清维度（rejectedOn：取 RUBRIC 的维度 id），下一轮才知道改哪里');
    else if (record.rejectedOn.some(d => !Object.hasOwn(RUBRIC_DIMENSIONS, d))) err('review-reject-dimensions', 'rejectedOn', `rejectedOn 取值：${Object.keys(RUBRIC_DIMENSIONS).join(' / ')}`);
    if (!isStr(record.mustChange)) warn('review-reject-must-change', 'mustChange', '写下"下次必须改什么"（从用户原话里提炼，原话照样保留在 quote）');
  }
  return { ok: !diagnostics.some(d => d.level === 'error'), diagnostics };
}

/** 看片代理的答卷（beiming film review answer 写）：看的哪一次运行、每镜看到什么和九题的答案、改过的毛病复看得怎么样。 */
function validateWatch(record, err) {
  const w = record.watch, bad = (path, message) => err('review-watch', path, message, '看片记录由 beiming film review answer 核对答卷后写，不要手写');
  if (record.decision !== 'comment' || !['animatic', 'final'].includes(record.gate)) bad('watch', '看片记录是 comment，gate 写 animatic（看小样）或 final（看正式版）');
  if (!isObj(w)) { bad('watch', 'watch 是 { kind, run, shots, retell, … }'); return; }
  if (!Object.hasOwn(WATCH_KINDS, w.kind)) bad('watch.kind', `kind 只能是 ${Object.keys(WATCH_KINDS).join(' / ')}`);
  if (!isStr(w.run)) bad('watch.run', 'run 写看的是哪一次运行');
  const row = x => isObj(x) && isStr(x.id) && isStr(x.sees) && Array.isArray(x.answers) && x.answers.length === WATCH_QUESTIONS.length && x.answers.every(a => a === null || WATCH_ANSWERS.includes(a));
  if (!(Array.isArray(w.shots) && w.shots.length && w.shots.every(row))) bad('watch.shots', `每镜写 { id, sees, answers }，answers 是 ${WATCH_QUESTIONS.length} 个答案（${WATCH_ANSWERS.join(' / ')}，不问的写 null）`);
  if (w.rechecks !== undefined && !(Array.isArray(w.rechecks) && w.rechecks.every(x => isObj(x) && ISSUE_ID.test(x.id ?? '') && typeof x.ok === 'boolean'))) bad('watch.rechecks', '复看写 [{ id: 毛病编号, ok: true | false }]');
}

/** 问题条目：定位到帧与层，才能返修（T16：失败镜头可定位到动作 / 模型 / 灯光 / 后期层）。「配乐太吵」这类没有时间的写 scope: "film"。 */
export function validateIssue(issue, { film = null, path = 'issue' } = {}) {
  const out = [];
  const err = (code, p, message) => out.push({ level: 'error', code, path: p, message, hint: '' });
  if (!isObj(issue)) { err('issue-invalid', path, '问题条目必须是对象'); return out; }
  const n = film?.output?.frameCount;
  const hasFrame = issue.frame !== undefined, hasRange = issue.frames !== undefined, whole = issue.scope === 'film';
  if (issue.scope !== undefined && !whole) err('issue-scope', `${path}.scope`, 'scope 只有一种写法："film"，表示说的是整部片');
  if (whole ? hasFrame || hasRange || issue.shot !== undefined : hasFrame === hasRange) err('issue-frames', path, '写 frame（单帧）或 frames: [in, out)（区间）之一；说的是整部片就写 scope: "film"，不写帧和镜头');
  if (hasFrame && !(Number.isInteger(issue.frame) && issue.frame >= 0 && (n === undefined || issue.frame < n))) err('issue-frames', `${path}.frame`, `frame 是 [0, ${n ?? 'frameCount'}) 里的整数帧`);
  if (hasRange && !(Array.isArray(issue.frames) && issue.frames.length === 2 && issue.frames.every(Number.isInteger) && issue.frames[0] >= 0 && issue.frames[1] > issue.frames[0] && (n === undefined || issue.frames[1] <= n))) {
    err('issue-frames', `${path}.frames`, 'frames 是半开区间 [in, out)，整数帧，在片长之内');
  }
  if (issue.shot !== undefined && film && !film.shots.some(s => s.id === issue.shot)) err('issue-shot', `${path}.shot`, `作品里没有镜头 ${issue.shot}`);
  // 看片流程里提的（写着 source）只说看到了什么，可以不猜是哪一层；别的打回要定位到层才好返修
  if (issue.layer === undefined ? issue.source === undefined : !Object.hasOwn(ISSUE_LAYERS, issue.layer)) err('issue-layer', `${path}.layer`, `layer 取值：${Object.keys(ISSUE_LAYERS).join(' / ')}`);
  if (issue.dimension !== undefined && !Object.hasOwn(RUBRIC_DIMENSIONS, issue.dimension)) err('issue-dimension', `${path}.dimension`, `dimension 取值：${Object.keys(RUBRIC_DIMENSIONS).join(' / ')}`);
  if (!isStr(issue.problem)) err('issue-problem', `${path}.problem`, 'problem 写看到了什么问题（现象，不写猜测的原因）');
  if (!ISSUE_PRIORITIES.includes(issue.priority)) err('issue-priority', `${path}.priority`, `priority 取值：${ISSUE_PRIORITIES.join(' / ')}`);
  if (issue.status !== undefined && !ISSUE_STATUSES.includes(issue.status)) err('issue-status', `${path}.status`, `status 取值：${ISSUE_STATUSES.join(' / ')}`);
  if (issue.region !== undefined && !(Array.isArray(issue.region) && issue.region.length === 4 && issue.region.every(v => typeof v === 'number' && v >= 0 && v <= 1))) {
    err('issue-region', `${path}.region`, 'region 是画面比例坐标 [x, y, w, h]，都在 0–1 之间');
  }
  if (issue.questions !== undefined && !(Array.isArray(issue.questions) && issue.questions.length && issue.questions.every(n => WATCH_QUESTIONS.some(q => q.n === n)))) err('issue-questions', `${path}.questions`, `questions 是看片九题的题号数组，题号 1–${WATCH_QUESTIONS.length}`);
  if (issue.certain !== undefined && typeof issue.certain !== 'boolean') err('issue-certain', `${path}.certain`, 'certain 是 true（确定）或 false（不确定）');
  if (issue.source !== undefined && !['watch', 'human'].includes(issue.source)) err('issue-source', `${path}.source`, 'source 是 watch（看片代理提的）或 human（人提的）');
  if (issue.expected !== undefined && !isStr(issue.expected)) err('issue-expected', `${path}.expected`, 'expected 写本来该看到什么');
  if (issue.evidence !== undefined && !(Array.isArray(issue.evidence) && issue.evidence.every(isStr))) err('issue-evidence', `${path}.evidence`, 'evidence 是证据文件路径数组');
  return out;
}

// ───────────────────────── 生成与写入 ─────────────────────────

const dateStamp = d => {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
export function isoLocal(d = new Date()) {
  const p = n => String(n).padStart(2, '0'), off = -d.getTimezoneOffset(), s = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${s}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}

export function timingSnapshot(film) {
  return {
    fps: film.output.fps,
    frameCount: film.output.frameCount,
    shots: film.shots.map(s => [s.id, s.in, s.out]),
    timingSha256: sha256Text(timingSignature(film)),
    eventsSha256: sha256Text(eventsSignature(film)),
  };
}

/**
 * 拼出一条记录。reviewed 里只给 path 时，从 pathBase 读文件算 sha256（文件必须存在）。
 * @param {{ film: object, pathBase: string, gate: string, decision: string, quote?: string, source?: object, reviewer?: object,
 *           recordedBy?: object, reviewed?: Array<{path: string, sha256?: string, kind?: string}>, [k: string]: unknown }} input
 */
export function buildReview(input, { now = new Date() } = {}) {
  const { film, pathBase, gate, decision } = input;
  const reviewed = (input.reviewed ?? []).map(x => {
    if (x.sha256) return { path: x.path, sha256: x.sha256, ...(x.kind ? { kind: x.kind } : {}) };
    const n = normalizeRelativePath(x.path);
    if (!n.ok) throw Object.assign(new Error(`所看文件的路径不合格：${x.path}（${n.message}）`), { code: 'review-files', exitCode: 2 });
    const abs = resolve(pathBase, ...n.segments);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw Object.assign(new Error(`所看文件不存在：${x.path}（相对 ${pathBase}）`), { code: 'review-files', exitCode: 2 });
    return { path: n.path, sha256: sha256File(abs), ...(x.kind ? { kind: x.kind } : {}) };
  });
  const record = {
    schemaVersion: REVIEW_SCHEMA_VERSION,
    film: film.id,
    gate,
    decision,
    reviewer: input.reviewer ?? { kind: 'human', name: '用户' },
    quote: input.quote,
    source: input.source,
    recordedBy: input.recordedBy ?? { kind: 'ai', name: 'agent' },
    at: isoLocal(now),
    reviewed: reviewed.length ? reviewed : undefined,
    timing: gate === 'animatic' ? timingSnapshot(film) : undefined,
    style: gate === 'look' && film.style ? { id: film.style.id, version: film.style.version } : undefined,
  };
  for (const k of ['shots', 'issues', 'scores', 'vetoes', 'evidenceFrames', 'rejectedOn', 'mustChange', 'summary', 'notes', 'watch', 'settles']) {
    if (input[k] !== undefined) record[k] = input[k];
  }
  return JSON.parse(JSON.stringify(record));   // 去掉 undefined 字段
}

export function reviewDir(filmDir) {
  return join(resolve(filmDir), 'review');
}

export function writeReview(filmDir, record) {
  const dir = reviewDir(filmDir);
  mkdirSync(dir, { recursive: true });
  const d = new Date(Date.parse(recordTime(record)));
  const stem = `${record.gate}-${dateStamp(Number.isNaN(d.getTime()) ? new Date() : d)}`;
  const names = [`${stem}.json`, ...Array.from({ length: 98 }, (_, i) => `${stem}-${i + 2}.json`)];
  const text = formatJson(record);
  const path = createExclusive(dir, names, text);
  return { path, sha256: sha256Text(text) };
}

const REVIEW_FILE = /^(structure|look|animatic|final)-\d{4}-\d{2}-\d{2}(-\d+)?\.json$/;

export function readReviews(filmDir, { film = null } = {}) {
  const dir = reviewDir(filmDir);
  const records = [], diagnostics = [];
  if (!existsSync(dir)) return { records, diagnostics };
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue;
    const file = join(dir, name);
    if (name === WAIVERS_FILE) { readWaiversFile(file, { film, records, diagnostics }); continue; }
    if (!REVIEW_FILE.test(name)) {
      diagnostics.push({ level: 'warning', code: 'review-file-name', path: `review/${name}`, message: `review/${name} 不是 <闸>-<YYYY-MM-DD>[-n].json，状态计算不读它`, hint: '用 film.js review 生成记录' });
      continue;
    }
    const r = readJsonFile(file);
    if (!r.ok) {
      records.push({ file, name, record: null, valid: false, diagnostics: [{ level: 'error', code: r.code, path: `review/${name}`, message: r.message, hint: '' }] });
      continue;
    }
    const v = validateReview(r.value, { film, stored: true });
    const gateFromName = name.split('-')[0];
    if (r.value?.gate && r.value.gate !== gateFromName) v.diagnostics.push({ level: 'error', code: 'review-gate-name', path: `review/${name}`, message: `文件名是 ${gateFromName}，记录里写的是 ${r.value.gate}`, hint: '' });
    const valid = !v.diagnostics.some(d => d.level === 'error');
    records.push({ file, name, record: r.value, valid, diagnostics: v.diagnostics });
  }
  // 先按录入时间，同一秒内按文件序号（<闸>-<日期>.json 是第 1 条，-2、-3… 依次往后）：最后一条才是现行结论
  const seq = name => { const m = /-(\d+)\.json$/.exec(name.replace(/^[a-z]+-\d{4}-\d{2}-\d{2}/, '')) ?? /#(\d+)$/.exec(name); return m ? Number(m[1]) : 1; };
  const day = name => (/\d{4}-\d{2}-\d{2}/.exec(name) ?? [''])[0];
  records.sort((a, b) => (Date.parse(recordTime(a.record) ?? '') || 0) - (Date.parse(recordTime(b.record) ?? '') || 0)
    || day(a.name).localeCompare(day(b.name)) || seq(a.name) - seq(b.name) || a.name.localeCompare(b.name));
  return { records, diagnostics };
}

/**
 * review/waivers.json：{ "schemaVersion": 1, "waivers": [ { gate, quote, source, reviewer, recordedBy, at, … } ] }（也接受直接写数组）。
 * 每条按 decision = waive 的审片记录校验（没写 decision 的补上；写了别的判错），与单独的记录文件一起参与闸门结论。
 */
function readWaiversFile(file, { film, records, diagnostics }) {
  const r = readJsonFile(file);
  if (!r.ok) { records.push({ file, name: WAIVERS_FILE, record: null, valid: false, diagnostics: [{ level: 'error', code: r.code, path: `review/${WAIVERS_FILE}`, message: r.message, hint: '' }] }); return; }
  const list = Array.isArray(r.value) ? r.value : r.value?.waivers;
  if (!Array.isArray(list)) { diagnostics.push({ level: 'error', code: 'review-waivers-invalid', path: `review/${WAIVERS_FILE}`, message: `${WAIVERS_FILE} 要写成 { "waivers": [ … ] }`, hint: '每条是一条豁免记录：gate、quote（用户原话）、source、at' }); return; }
  list.forEach((w, i) => {
    const name = `${WAIVERS_FILE}#${i + 1}`;
    if (!isObj(w)) { records.push({ file, name, record: null, valid: false, diagnostics: [{ level: 'error', code: 'review-invalid', path: `review/${name}`, message: '每条豁免是一个对象', hint: '' }] }); return; }
    // 文件就在作品的 review/ 里：作品 id 与版本号可以省略
    const record = { schemaVersion: REVIEW_SCHEMA_VERSION, decision: 'waive', ...(film?.id ? { film: film.id } : {}), ...w };
    const v = validateReview(record, { film, stored: true });
    if (w.decision !== undefined && w.decision !== 'waive') v.diagnostics.push({ level: 'error', code: 'review-waivers-decision', path: `review/${name}`, message: `${WAIVERS_FILE} 里只放豁免（decision = waive），这里是 ${w.decision}`, hint: '认可与否定写成单独的 review/<闸>-<日期>.json' });
    records.push({ file, name, record, valid: !v.diagnostics.some(d => d.level === 'error'), diagnostics: v.diagnostics });
  });
}

/**
 * 某道闸的结论：取这道闸最后一条有效的人工决定（comment 不算）。
 * approve 还要核对它冻结的内容与现在一致：animatic 比镜头表，look 比风格版本；final 的成片比对在 state.js 做。
 */
export function gateVerdict(records, gate, film) {
  const mine = records.filter(r => r.record?.gate === gate);
  const invalid = mine.filter(r => !r.valid);
  const decisions = mine.filter(r => r.valid && HUMAN_DECISIONS.includes(r.record.decision));
  const comments = mine.filter(r => r.valid && r.record.decision === 'comment');
  const base = { gate, records: mine.length, invalid: invalid.map(r => r.name), comments: comments.length };
  const last = decisions.at(-1);
  if (!last) return { ...base, status: 'missing', record: null, reason: invalid.length ? `有 ${invalid.length} 条无效记录（${invalid.map(r => r.name).join('、')}），不算数` : '没有记录' };
  const rec = last.record, at = { file: last.name, quote: rec.quote, source: rec.source, at: recordTime(rec) };
  if (rec.decision === 'reject') return { ...base, status: 'rejected', record: at, reason: `用户否定：${rec.quote}` };
  if (rec.decision === 'waive') return { ...base, status: 'waived', record: at, reason: `用户豁免：${rec.quote}` };
  if (gate === 'animatic' && film) {
    const now = timingSnapshot(film), was = rec.timing;
    if (was?.timingSha256 !== now.timingSha256) {
      const diff = shotDiff(was?.shots ?? [], now.shots);
      return { ...base, status: 'stale', record: at, reason: `认可之后镜头表改过：${diff.join('；') || '帧率或总帧数变了'}`, diff };
    }
    if (was?.eventsSha256 !== now.eventsSha256) return { ...base, status: 'approved', record: at, reason: '认可之后事件表改过（切点没变）：建议把改动告诉用户', eventsChanged: true };
  }
  if (gate === 'look' && film?.style && rec.style && (rec.style.id !== film.style.id || String(rec.style.version) !== String(film.style.version))) {
    return { ...base, status: 'stale', record: at, reason: `认可的是风格 ${rec.style.id}@${rec.style.version}，现在是 ${film.style.id}@${film.style.version}` };
  }
  return { ...base, status: 'approved', record: at, reason: `用户认可：${rec.quote}`, reviewed: rec.reviewed ?? [] };
}

/** 看过这版成片的 final 审片记录：有效、gate = final、reviewed[] 里有这版成片的文件指纹（shas 是 sha256 的 Set）。 */
export function finalReviewsFor(records, shas, gate = 'final') {
  return records.filter(r => r.valid && r.record?.gate === gate && (r.record.reviewed ?? []).some(x => shas.has(x.sha256)));
}

export const FINAL_SUMMARIES_DIR = 'review/runs';
// 出片程序（tools/film/lib/finals.mjs 的 finalSummary）会写出的四种；not-run / blocked 的版本不能拿来审（review.mjs 只认 passed），所以和 failed 一样不要求结论
const FINAL_QA_ALLOWED_STATUSES = Object.freeze(['passed', 'failed', 'not-run', 'blocked']);
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

function validateFinalSummaryObject(summary, fileName) {
  if (!isPlainObj(summary)) return { reason: `终渲摘要 ${fileName} 必须是普通 JSON 对象`, runId: null, qa: 'invalid' };
  const runId = isStr(summary.runId) ? summary.runId : null;
  const qaStatus = isPlainObj(summary.qa) && typeof summary.qa.status === 'string' ? summary.qa.status : 'invalid';
  if (!runId) return { reason: `终渲摘要 ${fileName} 缺少合法 runId`, runId: null, qa: qaStatus };
  if (!isStr(summary.film)) return { reason: `终渲摘要 ${fileName} 缺少合法作品身份 film`, runId, qa: qaStatus };
  if (!isStr(summary.profile)) return { reason: `终渲摘要 ${fileName} 缺少合法档位 profile`, runId, qa: qaStatus };
  if (!Array.isArray(summary.files) || !summary.files.every(f => isPlainObj(f) && isStr(f.file) && typeof f.sha256 === 'string' && SHA.test(f.sha256))) {
    return { reason: `终渲摘要 ${fileName} 的 files 结构非法（每项须含 file 与 64 位小写十六进制 sha256）`, runId, qa: qaStatus };
  }
  if (!isPlainObj(summary.qa)) return { reason: `终渲摘要 ${fileName} 缺少合法 qa 对象`, runId, qa: 'invalid' };
  if (typeof summary.qa.status !== 'string' || !FINAL_QA_ALLOWED_STATUSES.includes(summary.qa.status)) {
    return { reason: `终渲摘要 ${fileName} 的 qa.status 非法（收到 ${JSON.stringify(summary.qa.status)}；仅允许 ${FINAL_QA_ALLOWED_STATUSES.join(' / ')}）`, runId, qa: qaStatus };
  }
  return null;
}

function resolveFilmId(filmDir, explicitFilmId = null) {
  if (isStr(explicitFilmId)) return { ok: true, id: explicitFilmId.trim() };
  const doc = readJsonFile(join(resolve(filmDir), 'film.json'));
  if (!doc.ok) return { ok: false, reason: `无法读取 film.json 核对作品身份（${doc.message}）` };
  if (!isStr(doc.value?.id)) return { ok: false, reason: 'film.json 缺少合法作品身份 id' };
  return { ok: true, id: doc.value.id };
}

/**
 * 一部作品入库的终渲摘要：<作品>/review/runs/<run-id>.json（出片编排在终渲出了成片时写，随作品提交；格式见 tools/film/lib/finals.mjs），
 * 按 run-id 从旧到新（run-id 以 UTC 时间开头）。返回合法摘要数组，并在不可枚举的 errors 属性上记录全部损坏、不可读、非法类型或结构非法的摘要。
 */
export function readFinalSummaries(filmDir) {
  const dir = join(resolve(filmDir), FINAL_SUMMARIES_DIR);
  const out = [];
  const errors = [];
  const attach = arr => Object.defineProperty(arr, 'errors', { value: errors, enumerable: false });
  let names;
  try {
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory()) {
      errors.push({ file: dir, name: FINAL_SUMMARIES_DIR, code: 'final-summary-dir-invalid', reason: `${FINAL_SUMMARIES_DIR} 不是目录`, runId: null, qa: 'invalid' });
      return attach(out);
    }
    names = readdirSync(dir).sort();
  } catch (e) {
    if (e.code === 'ENOENT') return attach(out);
    errors.push({ file: dir, name: FINAL_SUMMARIES_DIR, code: 'final-summary-unreadable', reason: `无法读取 ${FINAL_SUMMARIES_DIR}（${e.code ?? e.message}）`, runId: null, qa: 'invalid' });
    return attach(out);
  }
  for (const name of names) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue;
    const file = join(dir, name);
    let st;
    try {
      st = lstatSync(file);
    } catch (e) {
      errors.push({ file, name, code: 'final-summary-unreadable', reason: `无法读取文件状态（${e.code ?? e.message}）`, runId: null, qa: 'invalid' });
      continue;
    }
    if (!st.isFile()) {
      errors.push({ file, name, code: 'final-summary-invalid-type', reason: st.isSymbolicLink() ? '不允许符号链接' : '不是普通文件', runId: null, qa: 'invalid' });
      continue;
    }
    const r = readJsonFile(file);
    if (!r.ok) {
      errors.push({ file, name, code: `final-summary-${r.code}`, reason: r.message, runId: null, qa: 'invalid' });
      continue;
    }
    const summary = r.value;
    const invalid = validateFinalSummaryObject(summary, name);
    if (invalid) {
      errors.push({ file, name, code: 'final-summary-invalid', ...invalid });
      continue;
    }
    out.push({ file, name, summary });
  }
  out.sort((a, b) => (a.summary.runId < b.summary.runId ? -1 : a.summary.runId > b.summary.runId ? 1 : 0));
  return attach(out);
}

/**
 * 重出终渲前的判定（D08 的修订；不分交付模式，不是人工闸）：同一交付档位最近一版终渲（以摘要为准）机器 QA 通过，
 * 却没有任何看过它的 final 审片记录（用户的认可 / 否定，或 agent 的 comment）时 blocked——为什么重出、上一版哪里不行，要先记下来。
 * 任何损坏/不可读/非法结构/不在四种之内的 qa.status/归属作品不匹配/非法 profile 均 fail-closed 返回 blocked=true 并附原因。
 * 上一版机器 QA 不是通过（failed / not-run / blocked）不拦：没过的原因已在摘要里，没给出结论的那一版本来就不能拿来审；这个档位没有摘要（没出过，或这条规则之前的旧终渲）返回 null。
 * @returns {{ runId: string | null, profile: string | null, qa: string, reviews: string[], blocked: boolean, reason?: string, diagnostics?: object[] } | null}
 */
export function previousFinalVerdict(filmDir, profile, records, { filmId = null, shasOf = s => new Set(s.files.map(f => f.sha256)) } = {}) {
  if (!isStr(profile)) {
    const reason = `交付档位 profile 缺失、为空或非法（收到 ${JSON.stringify(profile)}）`;
    return { runId: null, profile: typeof profile === 'string' ? profile : null, qa: 'invalid', reviews: [], blocked: true, reason, diagnostics: [{ file: null, name: null, code: 'final-profile-invalid', reason }] };
  }
  const targetProfile = profile.trim();
  const owner = resolveFilmId(filmDir, filmId);
  if (!owner.ok) {
    return { runId: null, profile: targetProfile, qa: 'invalid', reviews: [], blocked: true, reason: owner.reason, diagnostics: [{ file: join(resolve(filmDir), 'film.json'), name: 'film.json', code: 'final-film-unknown', reason: owner.reason }] };
  }
  const entries = readFinalSummaries(filmDir);
  if (entries.errors?.length) {
    const lastErr = entries.errors.at(-1);
    const reason = `终渲摘要校验失败：${entries.errors.map(e => `${e.name}（${e.reason}）`).join('；')}`;
    return { runId: lastErr.runId ?? null, profile: targetProfile, qa: lastErr.qa ?? 'invalid', reviews: [], blocked: true, reason, diagnostics: entries.errors };
  }
  const foreign = entries.filter(x => x.summary.film !== owner.id);
  if (foreign.length) {
    const diagnostics = foreign.map(x => ({ file: x.file, name: x.name, code: 'final-summary-film-mismatch', reason: `终渲摘要 ${x.name} 归属作品 ${JSON.stringify(x.summary.film)}，与当前作品 ${owner.id} 不符` }));
    const reason = diagnostics.map(d => d.reason).join('；');
    return { runId: foreign.at(-1).summary.runId, profile: targetProfile, qa: 'invalid', reviews: [], blocked: true, reason, diagnostics };
  }
  const prev = entries.filter(x => x.summary.profile === targetProfile).at(-1)?.summary;
  if (!prev) return null;
  const qa = prev.qa.status;
  if (qa !== 'passed') return { runId: prev.runId, profile: targetProfile, qa, reviews: [], blocked: false };
  const reviews = finalReviewsFor(records, shasOf(prev)).map(r => `review/${r.name}`);
  return { runId: prev.runId, profile: targetProfile, qa, reviews, blocked: !reviews.length };
}

/** blocked 的判定 → 给人看的拒绝理由与补记录的命令。 */
export function previousFinalProblem(v, filmArg = '<作品>') {
  if (v?.reason) {
    return {
      message: `拒绝终渲：${v.reason}`,
      hint: '请检查并修复或移除 review/runs/ 下损坏、不可读、结构/枚举非法或归属作品不符的终渲摘要，并确认 --profile 参数合法后重试',
    };
  }
  return {
    message: `拒绝终渲：上一版终渲 ${v.runId}（档位 ${v.profile}）机器 QA 通过，但还没有任何审片结论`,
    hint: `重出之前先把上一版的结论记下来，任一种都算——agent 看过成片后写审片意见：beiming film review note final ${filmArg} --run ${v.runId} --note "<这一版哪里不行、这次改什么>"（--issues-file 可把问题记到帧与层）；`
      + `用户看过的按原话记：beiming film review approve|reject final ${filmArg} --run ${v.runId} --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>"。agent 不得替用户写原话`,
  };
}

function shotDiff(before, after) {
  const out = [];
  const b = new Map(before.map(([id, i, o]) => [id, [i, o]])), a = new Map(after.map(([id, i, o]) => [id, [i, o]]));
  for (const [id, [i, o]] of a) {
    const old = b.get(id);
    if (!old) out.push(`新增镜头 ${id} [${i}, ${o})`);
    else if (old[0] !== i || old[1] !== o) out.push(`${id} [${old[0]}, ${old[1]}) → [${i}, ${o})`);
  }
  for (const id of b.keys()) if (!a.has(id)) out.push(`删掉了镜头 ${id}`);
  return out;
}

// ───────────────────────── RenderResult.creativeAcceptance（v2 规则） ─────────────────────────

/**
 * creativeAcceptance: { status, reviews: [{ reviewerKind, reviewer, decision, quote, source, scores, vetoes, evidenceFrames }] }
 * 规则实现在 project.js 的 validateCreativeAcceptance；这里按 strict（运行记录口径）包一层，返回带 level 的诊断：
 * accepted 至少要一条 reviewerKind = human、decision = approve、带原话与出处的评审；只有 AI 评审时最多是 ai-reviewed。
 */
export function validateCreativeAcceptance(creative, { path = 'creativeAcceptance' } = {}) {
  const r = validateCreativeContract(creative, { path });
  const out = r.diagnostics.map(d => ({ level: 'error', hint: '', ...d }));
  if (creative && typeof creative === 'object' && creative.status === 'accepted' && !r.humanApproved) {
    out.push({ level: 'error', code: 'creative-accepted-without-human', path: `${path}.status`, message: 'accepted 至少要一条人工认可（reviewerKind = human、decision = approve、带原话与出处）', hint: '只有 AI 评审时最多写 ai-reviewed' });
  }
  return out;
}
