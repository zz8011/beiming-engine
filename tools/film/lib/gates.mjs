// 北冥仓库 · 出片编排 · 创作闸门记录（决定 D08：look → animatic → final）。
// 记录格式与判定以 engine/production/review.js 为唯一真源：一条记录一个文件，只增不改，随作品源码提交：
//   films/<名>/review/<闸>-<YYYY-MM-DD>[-n].json（另认 review/waivers.json）
//   { schemaVersion: 1, film, gate: structure|look|animatic|final, decision: approve|reject|waive|comment,
//     reviewer: { kind: human|ai, name }, quote（用户原话）, source: { kind, ref, at }, recordedBy: { kind, name }, at（兼容历史 recordedAt）,
//     reviewed: [{ path, sha256, kind }]（用户看过的文件，路径相对作品的路径基准）, timing（animatic 认可冻结的镜头表）,
//     style（look 认可冻结的风格 id / version）, summary, notes, evidenceFrames, mustChange … }
// 规则（与 review.js 的 validateReview 同一实现）：
//   - approve / reject / waive 只能由人做：reviewer.kind = human 且 reviewer.name 不能是 agent 名，带用户原话 quote 与出处 source { kind, ref, at }；原话是占位符或自评口吻的无效。
//   - agent 只能写 decision = comment（看片的答卷、毛病的着落、备注、内部豁免说明），永远推不动闸门。
//   - approve 必须列出用户看过的文件与 sha256；animatic 认可冻结镜头表，之后切点改了这条认可自动失效（stale）；look 认可冻结风格版本。
//   - waive 只能用于 look / animatic；final 不能豁免。没有用户原话的 --waive 只记一条 comment（内部豁免说明），不放行终渲。
//   - 每道闸取最后一条有效的人工决定：approved / waived / rejected / stale / missing。
// 重出终渲（assertPreviousFinalReviewed，不分交付模式，不是人工闸）：同一档位最近一版终渲的摘要（review/runs/）机器 QA 通过时，
//   要先有一条看过那版成片的 final 记录——用户的 approve / reject 或 agent 的 comment 任一种；上一版 QA 没过、或没有摘要（旧终渲）不拦。
//   判定是 review.js 的 previousFinalVerdict，与 film.js gate final 同一份。
// 新片（film.json 写了 "flow": 1）：能不能出整片、能不能正式出片、下一步是什么，都取 engine/production/flow.js 的判断（assertFlow），上面这条也并在里面。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GATES, RECORD_GATES, DECISIONS, HUMAN_DECISIONS, SOURCE_KINDS,
  buildReview, validateReview, writeReview, readReviews, gateVerdict, previousFinalVerdict, previousFinalProblem, recordTime,
  timingSnapshot, isoLocal, isPlaceholderQuote,
} from '../../../engine/production/review.js';
import { flowStatus, usesFlow } from '../../../engine/production/flow.js';
import { EXIT, FilmError } from './exit.mjs';
import { ROOT, rel, sha256File } from './repo.mjs';
import { jobOf } from './rundir.mjs';

export {
  GATES, RECORD_GATES, DECISIONS, HUMAN_DECISIONS, SOURCE_KINDS,
  timingSnapshot, isoLocal, isPlaceholderQuote,
};
export const GATE_KIND = { look: 'stills', animatic: 'animatic', final: 'build' };
export const GATE_LABEL = { look: '风格关键帧（look）', animatic: '动态预演（animatic）', final: '终渲成片（final）' };
export const STATE_LABEL = { approved: '已认可', waived: '已豁免（用户原话）', rejected: '要修改', stale: '认可已失效', missing: '待审' };

// ───────────────────────── 作品描述包的库（唯一真源：engine/production/review.js） ─────────────────────────

let lib = undefined;
let skipFilmLoad = false;
// 保留旧测试入口：审片规则统一由 engine/production/review.js 执行；传入 true 时跳过读盘加载 film.json，改用 filmView(film)。
export function useBuiltinReviewLib(on = true) {
  skipFilmLoad = Boolean(on);
  lib = undefined;
}
export async function productionLib() {
  if (lib !== undefined) return lib;
  lib = { review: { buildReview, validateReview, writeReview, readReviews, gateVerdict, recordTime }, film: null };
  const fj = path.join(ROOT, 'engine/production/film.js');
  if (fs.existsSync(fj)) {
    try {
      const film = await import(pathToFileURL(fj).href);
      if (typeof film.loadFilm === 'function') lib = { ...lib, film };
    } catch { /* 读不到 film.js 时退回 filmView */ }
  }
  return lib;
}

// 作品描述包看到的作品对象（它的 loadFilm 读不懂或跳过读盘时退回 filmView(film)）。片型表（commands/stats.mjs）也用它：审片记录算不算数只有这一个口径
export async function resolveFilm(L, film) {
  if (!skipFilmLoad && L?.film) {
    try {
      const r = L.film.loadFilm(film.dir);
      if (r?.ok) return r.film;
    } catch { /* 退回 filmView */ }
  }
  return filmView(film);
}

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = v => typeof v === 'string' && v.trim().length > 0;
const ISO = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

// 编排器视角的作品 → 签名与校验要用的最小视图（output、shots、events、style）
export function filmView(film) {
  const raw = film.raw || {};
  const output = isObj(raw.output) ? { fps: raw.output.fps, frameCount: raw.output.frameCount } : { fps: film.fps, frameCount: film.frameCount };
  const shots = Array.isArray(raw.shots) && raw.shots.length ? raw.shots : [{ id: 'S1', in: 0, out: film.frameCount }];
  const events = Array.isArray(raw.events) ? raw.events : [];
  const style = isObj(raw.style) && isStr(raw.style.id) ? { id: raw.style.id, version: raw.style.version } : null;
  return { id: film.id, output, shots, events, style };
}

/** 一条记录的问题（error 级，直接转调 engine/production/review.js 的 validateReview）；空数组 = 合格。 */
export function reviewProblems(r, { filmId = null } = {}) {
  const v = validateReview(r, { film: null });
  const p = v.diagnostics.filter(d => d.level === 'error').map(d => d.message);
  if (filmId && isObj(r) && isStr(r.film) && r.film !== filmId) {
    p.push(`记录属于作品 ${r.film}，不是 ${filmId}`);
  }
  return p;
}

// ───────────────────────── 对外接口（编排器只用这几个） ─────────────────────────

/** 路径基准：普通作品是作品目录；镜像作品（film.json 的 mirror.paths = "repo"，如 films/beiming-10s）是仓库根。 */
export const pathBaseOf = film => film.pathBase || film.dir;

/**
 * 拼一条记录（还没写盘）；view 是所看那次运行自己的镜头表（lib/watch.mjs 的 runView），不给就按现在的 film.json。input = { gate, decision, reviewer?: {kind,name}, quote?, source?: {kind,ref,at}, recordedBy?, reviewed?: [绝对路径或 {path,sha256,kind}], summary?, notes?, evidenceFrames?, mustChange? }
 */
export async function buildRecord(film, input, { now = new Date(), view = null } = {}) {
  const base = pathBaseOf(film);
  const reviewed = (input.reviewed || []).map(x => {
    if (typeof x === 'string') return { path: path.relative(base, x).split(path.sep).join('/'), sha256: sha256File(x), kind: kindOfFile(x) };
    return x;
  });
  const L = await productionLib();
  const extra = {};
  for (const k of ['summary', 'notes', 'evidenceFrames', 'mustChange', 'rejectedOn', 'issues', 'shots', 'scores', 'vetoes', 'watch', 'settles']) if (input[k] !== undefined) extra[k] = input[k];
  const pf = view ?? await resolveFilm(L, film);
  return buildReview({
    film: pf, pathBase: base, gate: input.gate, decision: input.decision, quote: input.quote, source: input.source,
    reviewer: input.reviewer, recordedBy: input.recordedBy, reviewed, ...extra,
  }, { now });
}

export const kindOfFile = f => (/\.(mp4|mov)$/i.test(f) ? 'video' : /\.(jpe?g|png|webp)$/i.test(f) ? 'image' : /\.html?$/i.test(f) ? 'page' : 'file');

/** 校验并写一条记录（只增不改）；不合格抛 FilmError(4)。返回仓库相对路径。 */
export async function writeRecord(film, record, { view = null } = {}) {
  const L = await productionLib();
  const pf = view ?? await resolveFilm(L, film);
  const v = validateReview(record, { film: pf });
  const errs = v.diagnostics.filter(d => d.level === 'error');
  if (errs.length) throw new FilmError(EXIT.CONTRACT, 'review-invalid', `审片记录不合格，没有写入：${errs.map(d => d.message).join('；')}`, errs.find(d => d.hint)?.hint || '按 beiming film review --help 的写法补全');
  const r = writeReview(film.dir, record);
  return rel(r.path);
}

/** 各道闸的现状：{ look, animatic, final }，每道 { required, state, record, quote, source, at, reason, invalid[], comments }；另有不可枚举的 diagnostics。 */
export async function gateStatus(film, { deliveryMode = 'automatic' } = {}) {
  const L = await productionLib();
  const pf = await resolveFilm(L, film);
  const { records, diagnostics } = readReviews(film.dir, { film: pf });
  const out = {};
  for (const g of GATES) {
    const v = gateVerdict(records, g, pf);
    out[g] = {
      required: deliveryMode === 'review' || (usesFlow(film.raw) && g !== 'animatic'), state: v.status, label: STATE_LABEL[v.status] || v.status,
      record: v.record?.file ? rel(path.join(film.dir, 'review', v.record.file)) : null, quote: v.record?.quote ?? null,
      source: v.record?.source ?? null, at: v.record?.at ?? v.record?.recordedAt ?? null, reason: v.reason ?? null,
      invalid: v.invalid || [], comments: v.comments || 0, reviewed: v.reviewed || [],
    };
  }
  const invalid = records.filter(r => !r.valid).map(r => ({ file: rel(r.file), problems: r.diagnostics.filter(d => d.level === 'error').map(d => d.message) }));
  Object.defineProperty(out, 'invalid', { value: invalid, enumerable: false });
  Object.defineProperty(out, 'diagnostics', { value: diagnostics, enumerable: false });
  Object.defineProperty(out, 'by', { value: 'engine/production/review.js', enumerable: false });
  return out;
}

export const passes = s => s.state === 'approved' || s.state === 'waived';

/** 新片走到哪一步（engine/production/flow.js）；没有 flow 标记的作品是 null。 */
export const flowOf = (film, opts = {}) => flowStatus(film.dir, { outRoot: film.outRoot, ...opts });

/** 新片过不过得去：stage 是 draft（动态预演、工作版）或 final（正式出片）。过不去抛 FilmError(4)；过得去返回现状，老作品返回 null。 */
export function assertFlow(film, stage, opts = {}) {
  const flow = flowOf(film, opts), refused = flow?.blocks[stage];
  if (refused) throw new FilmError(EXIT.CONTRACT, 'gate-blocked', refused.message, refused.hint);
  return flow;
}

// 终渲前的闸门检查：返回放行依据；不满足时抛 FilmError(4)，信息里给出补记录的确切命令。新片先过 assertFlow（flow 就是它返回的现状）
export function assertFinalAllowed(film, status, { deliveryMode = 'automatic', flow = null } = {}) {
  if (deliveryMode === 'automatic') return flow
    ? [{ mode: 'flow', checked: true, look: status.look.record, watched: flow.records.filter(r => r.valid && r.record.watch).map(r => `review/${r.name}`), issues: flow.issues.length }]
    : [{ mode: 'automatic', checked: false }];
  if (deliveryMode !== 'review') throw new FilmError(EXIT.USAGE, 'delivery-mode', 'delivery-mode 只能是 automatic 或 review');
  const blockers = ['look', 'animatic'].filter(g => !passes(status[g]));
  if (!blockers.length) return ['look', 'animatic'].map(g => ({ gate: g, state: status[g].state, record: status[g].record || null }));
  const desc = blockers.map(g => {
    const s = status[g];
    const why = s.state === 'missing' ? (s.invalid.length ? `只有不合格的记录（${s.invalid.join('、')}）` : s.comments ? '只有 agent 的记录（不放行）' : '没有用户认可的记录')
      : s.state === 'rejected' ? (s.at ? `用户要求修改（${s.at}）` : '用户要求修改') : s.state === 'stale' ? `认可已失效：${s.reason}` : s.state;
    return `${GATE_LABEL[g]}：${why}`;
  }).join('；');
  const d = film.relDir;
  const first = blockers[0];
  const make = first === 'look' ? `beiming film stills ${d}` : `beiming film animatic ${d}`;
  throw new FilmError(EXIT.CONTRACT, 'gate-blocked', `拒绝终渲：${desc}`,
    `按顺序过闸：先 ${make}，把产物给用户看，用户认可后按原话记录 beiming film review approve ${first} ${d} --quote "<用户原话>" --source "<出处>" --reviewer "<审阅人>"` +
    `${blockers.length > 1 ? `，再过 ${blockers.slice(1).join('、')}` : ''}；` +
    `用户明确说不用看时记豁免：beiming film review waive ${blockers.join(',')} ${d} --reason "<理由>" --quote "<用户原话>" --source "<出处>"。agent 不得自己批准，也不得替用户写原话`);
}

/** 同一交付档位最近一版终渲（入库的摘要）有没有结论：{ runId, profile, qa, reviews[], blocked }，没有摘要时 null。build --final 与 film status 共用。 */
export async function previousFinal(film, profileId) {
  const L = await productionLib();
  return previousFinalVerdict(film.dir, profileId, readReviews(film.dir, { film: await resolveFilm(L, film) }).records, { filmId: film.id });
}

// 重出终渲前的检查（D08 的修订）：同一交付档位的上一版终渲机器 QA 通过，却没有任何看过它的 final 审片记录时拒绝——
// 为什么重出、上一版哪里不行，要先记下来（用户认可 / 打回，或 agent 的审片意见，任一种都算；不需要用户原话，automatic 模式不因此变成人工闸）。
// 上一版以随作品提交的终渲摘要为准，换一份检出照样生效：机器 QA 没过的不拦（原因已在摘要里），换交付档位出片不是重出，
// 这条规则之前的旧终渲没有摘要、不追究。返回放行依据 { runId, qa, reviews[] }（写进新一版 run.json 的 gates.previousFinal），没有上一版时 null。
export async function assertPreviousFinalReviewed(film, profileId) {
  const v = await previousFinal(film, profileId);
  if (!v) return null;
  if (!v.blocked) return { runId: v.runId, qa: v.qa, reviews: v.reviews };
  const p = previousFinalProblem(v, film.relDir);
  throw new FilmError(EXIT.CONTRACT, 'previous-final-unreviewed', p.message, p.hint);
}

const isStrictSubpath = r => Boolean(r) && r !== '..' && !r.startsWith(`..${path.sep}`) && !r.startsWith('../') && !path.isAbsolute(r);

/** 真实存在且 realpath 严格位于 root 内的路径转 POSIX 仓内相对路径；不存在、越界（含符号链接逃逸、Windows 跨盘符）返回 null。 */
export function repoRelIfInside(p, root = ROOT) {
  let target, base;
  try { target = fs.realpathSync(p); base = fs.realpathSync(root); } catch { return null; }
  const r = path.relative(base, target);
  return isStrictSubpath(r) ? r.split(path.sep).join('/') : null;
}

/** --source 的文字 → { kind, ref, at }。kind 缺省 session；at 缺省是录入时间（用户刚在会话里说的）。 */
export function sourceOf(ref, { kind = 'session', at = null } = {}, now = new Date()) {
  if (!SOURCE_KINDS.includes(kind)) throw new FilmError(EXIT.USAGE, 'source-kind', `--source-kind 只能是 ${SOURCE_KINDS.join(' / ')}，收到「${kind}」`);
  if (at && (!ISO.test(at) || Number.isNaN(Date.parse(at)))) throw new FilmError(EXIT.USAGE, 'said-at', `--said-at 要写 ISO 8601 时间（如 2026-11-10T15:32:00+08:00），收到「${at}」`);
  // 记录随作品提交：真实存在的仓内文件转相对路径；真实存在的仓外文件拒绝落盘以防本机路径泄漏；不存在的非文件出处（如 /wechat/group）原样保留
  let out = ref;
  if (path.isAbsolute(ref)) {
    if (fs.existsSync(ref)) {
      const inside = repoRelIfInside(ref);
      if (!inside) throw new FilmError(EXIT.USAGE, 'source-outside-repo', `--source 指向仓库外的文件，不能写入随作品提交的审片记录：${path.basename(ref)}`, '把出处文件放到仓库内再引用，或改写非路径文字出处');
      out = inside;
    } else {
      const lex = path.relative(path.resolve(ROOT), path.resolve(ref));
      if (isStrictSubpath(lex)) out = lex.split(path.sep).join('/');
    }
  }
  return { kind, ref: out, at: at || isoLocal(now) };
}

/** 一次运行里拿给人看的文件：样张、动态预演、成片各是哪几个。 */
export function shownFiles(dir, run) {
  const p = n => path.join(dir, n), job = jobOf(run);
  if (job === 'animatic') return [p('animatic.mp4'), p('contact.jpg')];
  if (job === 'build') return [p('master.mp4'), p('web.mp4'), p('contact.jpg')];
  return [p('contact.jpg'), ...(fs.existsSync(p('stills')) ? fs.readdirSync(p('stills')).sort().map(n => path.join(p('stills'), n)) : [])];
}

/** 用户看过的文件 → [{ path（相对路径基准）, sha256, kind }] */
export function hashFiles(film, files) {
  const base = pathBaseOf(film);
  return files.filter(f => f && fs.existsSync(f)).map(f => ({ path: path.relative(base, f).split(path.sep).join('/'), sha256: sha256File(f), kind: kindOfFile(f) }));
}

/**
 * 出片时一并记豁免（build --waive）：有用户原话 → 每道闸一条 waive 记录（reviewer = human）；
 * 没有 → 每道闸一条 comment（内部豁免说明，不放行终渲）。返回 { files, kind: user|internal }。
 */
export async function recordWaivers(film, gates, { reason, quote = null, source = null, sourceKind, saidAt, reviewer = null, recordedBy = null }) {
  const user = !!(quote && source);
  const files = [];
  for (const gate of gates) {
    const now = new Date();
    const rec = user
      ? await buildRecord(film, { gate, decision: 'waive', reviewer: { kind: 'human', name: reviewer || '用户' }, quote, source: sourceOf(source, { kind: sourceKind || 'session', at: saidAt || null }, now), recordedBy: recordedBy || { kind: 'ai', name: 'agent' }, summary: `豁免理由：${reason}` }, { now })
      : await buildRecord(film, { gate, decision: 'comment', reviewer: { kind: 'ai', name: 'agent' }, recordedBy: recordedBy || { kind: 'ai', name: 'agent' }, summary: `内部豁免说明（没有用户原话，不放行终渲）：${reason}` }, { now });
    files.push(await writeRecord(film, rec));
  }
  return { files, kind: user ? 'user' : 'internal' };
}
