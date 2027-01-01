// 北冥仓库 · 出片编排 · 看片：把一次小样或正式版打成看图单和题，核对答卷，核对「改了」是不是真改了。命令在 commands/watch.mjs。
//
//   makePacket(film, r)                    第一遍的材料：每镜一张图（开头、中间、结尾、细节局部、从头到尾八格、要紧那一下的连续五格），加题和空白答卷；不写片名、镜头说明
//   checkFirst(state, 答卷) / checkSecond(state, view, 答卷)   → 不合格的地方逐条写明；空数组 = 收下
//   writeSecond(film, flow, r, state)      第一遍收下以后才写的第二遍：镜头说明、旁白、画风参照、改过的毛病（修前修后并排）
//   watchRecord(film, view, state, 答卷)    收下的答卷 → 审片记录的 watch 与 issues
//   whatChanged(film, 毛病, outRoot)        标「改了」时拿重出的那一次和提毛病的那一次比：画面、声音变没变
//
// 材料放在做片目录最外层的 .watch/<编号>/{first,second}/，不放进作品目录：路径会把片名告诉看片的代理。随机码和看的是哪次运行记在
// <运行目录>/work/watch.json；看完整份材料搬进 <运行目录>/watch/<编号>/ 留底。帧号一律按作品自己的帧率（film.json）写，
// 那次运行换了帧率的，取帧时再换算。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fsRetryRm } from '../../../core/foundation/atomic-fs.mjs';
import { fileInside, styleOf } from '../../../engine/production/brief.js';
import { ONE_OFF, WATCH_FILE, oneOff, remake, whereOf, watchCanJudge } from '../../../engine/production/flow.js';
import { WATCH_ANSWERS, WATCH_KINDS, WATCH_QUESTIONS } from '../../../engine/production/vocab.js';
import { EXIT, FilmError } from './exit.mjs';
import { CHANGE_GRID, extractFrames, frameChanges } from './media.mjs';
import { exec, isolatedEnv } from './proc.mjs';
import { ROOT, findPython, rel, sha256File } from './repo.mjs';
import { jobOf, listRuns, writeAtomic } from './rundir.mjs';
import { onInterrupt } from './session.mjs';

export const FORMATS = Object.freeze({ first: 'beiming.watch/first@1', second: 'beiming.watch/second@1' });
/** 超过这么多秒的镜头分成几张图看。 */
const LONG_SHOT_SEC = 5;
const CODE_CHARS = 'ABCDEFGHJKMNPQRTUVWXY346789';   // 去掉 0/O、1/I/L、2/Z、5/S 这些容易看混的
const newCode = () => Array.from({ length: 4 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
const isStr = v => typeof v === 'string' && v.trim().length > 0;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

/** 送审页用的修前、修后两张图。 */
export const pairPage = (dir, id) => ['before', 'after'].map(k => path.join(dir, 'work/pairs', `${id}-${k}.jpg`));
export const kindOfRun = run => (jobOf(run) === 'build' ? (run.final ? 'final' : 'work') : jobOf(run));
const videoOf = (dir, run) => path.join(dir, jobOf(run) === 'animatic' ? 'animatic.mp4' : 'master.mp4');

/** 那次运行出片时的作品：镜头表用它自己的，帧号换回作品帧率；at(f) 是作品第 f 帧在那次成片里的帧号，from 反过来。 */
export function runView(film, run) {
  const e = run.expected, k = e.fps / film.fps;
  const now = new Map((film.raw.shots ?? []).map(s => [s.id, s]));
  const soft = new Set((film.raw.events ?? []).filter(x => x.sync === 'soft' || x.sync === 'none').map(x => x.id));   // 缓起声、铺底声的事件多半不是要紧的那一下
  return {
    id: film.id, profile: run.profile?.id ?? null, output: { fps: film.fps, frameCount: Math.round(e.frames / k) }, events: film.raw.events ?? [], style: film.raw.style ?? null,
    shots: e.shots.map(s => ({ ...now.get(s.id), id: s.id, in: Math.round(s.in / k), out: Math.round(s.out / k) })),
    beats: (e.events ?? []).map(x => ({ id: x.id, frame: Math.round(x.frame / k), soft: soft.has(x.id) })),   // 出那一版时片子登记的事件（灯亮、水滴落下）
    at: f => clamp(Math.round(f * k), 0, e.frames - 1), from: f => Math.round(f / k),
  };
}

// ───────────────────────── 第一遍 ─────────────────────────

/** 看图单取哪些帧：每镜一张，长镜头每 5 秒一张；只有一两帧的镜头也不越界。moved(f) 是第 f 帧和前一帧差多少，between(i, j) 是两帧逐块差多少，beats 是片子登记的事件。 */
export function sheetPlan(shots, fps, moved = () => 0, beats = [], between = () => null) {
  const digits = Math.max(2, String(shots.length).length);
  return shots.flatMap((s, i) => {
    const n = Math.max(1, Math.ceil((s.out - s.in) / (LONG_SHOT_SEC * fps)));
    const odd = unusual(between, s.in, s.out, Math.max(1, Math.round(fps / 6)));
    return Array.from({ length: n }, (_, k) => {
      const a = s.in + Math.round((s.out - s.in) * k / n), b = s.in + Math.round((s.out - s.in) * (k + 1) / n) - 1;
      const mid = Math.floor((a + b) / 2);
      return {
        shot: s.id, file: `${String(i + 1).padStart(digits, '0')}-${s.id}${n > 1 ? `-${k + 1}` : ''}.jpg`, frames: [a, b],
        cells: [Math.min(a + 3, mid), mid, b],   // 尾格取最后一帧：最后一两帧才冒出来的东西也要看得见
        crop: mid, ...(i === shots.length - 1 && k === n - 1 ? { tail: b } : {}),   // 片名和构图最后停在片尾那一帧
        even: onBeats(spread(a, b, moved), beats, a, b),
        strips: moments(a, b, fps, odd, beats).map(x => ({ frames: around(x.frame, a, b, fps), zoom: x.zoom })),
      };
    });
  });
}
/**
 * 从头到尾八格：一半按时间分，一半按画面变了多少分，动得多的地方取得密，停着不动的地方不重复取。
 * 只看头、中、尾，或者只按时间分，一闪而过的动作会被说成“没有出现”。
 */
function spread(a, b, moved) {
  const n = b - a + 1, change = Array.from({ length: n }, (_, i) => (i ? moved(a + i) : 0)), all = change.reduce((s, v) => s + v, 0);
  const step = (all ? 2 * n : n) / 8, picked = [];
  let sum = 0, next = step / 2;
  for (let i = 0; i < n; i++) {
    sum += 1 + (all ? change[i] * n / all : 0);
    if (sum <= next) continue;
    picked.push(a + i);
    while (next < sum) next += step;
  }
  return picked;
}
/** 片子登记的事件是要紧的一刻：离它最近的那一格挪到它身上；几个事件挤在一起只挪一格，不把别处取空。 */
function onBeats(picked, beats, a, b) {
  const row = [...picked];
  for (const { frame } of beats) {
    if (frame < a || frame > b) continue;
    const i = row.reduce((best, f, k) => (Math.abs(f - frame) < Math.abs(row[best] - frame) ? k : best), 0);
    if (row[i] === picked[i]) row[i] = frame;
  }
  return row.sort((p, q) => p - q);
}
/**
 * 第 f 帧前后各 r 帧之间，每一块比它平时（同样间隔的中位数）多变了多少。隔开几帧比首尾：草来回晃会抵消，进出画面、光色慢慢转暖越积越多，
 * 匀速推的镜头平时就在变，多出来的就少。切镜两边不拿来比。
 */
function unusual(between, from, to, r) {
  const size = CHANGE_GRID.cols * CHANGE_GRID.rows;
  const inside = Array.from({ length: Math.max(0, to - from - 2 * r) }, (_, i) => between(from + i, from + i + 2 * r));
  const usual = Array.from({ length: size }, (_, q) => inside.map(d => d?.[q] ?? 0).sort((x, y) => x - y)[inside.length >> 1] ?? 0);
  // 平时就在大变的块，同样多出几级更不稀奇，再打个折
  return f => { const d = between(f - r, f + r); return usual.map((u, q) => { const over = Math.max(0, (d?.[q] ?? 0) - u); return over * over / (over + u + 2); }); };
}
const NOTABLE = 1;   // 一块平均色前后只多变了不到一级，看不出来
/** 连续格取哪一两刻：有事件就在事件附近挑最不寻常的（缓起声、铺底声的事件靠后）；另有一处至少一秒开外、够得上它三成的，再取一刻。都没动静就取中间。 */
function moments(a, b, fps, odd, beats) {
  const r = Math.max(1, Math.round(fps / 6)), still = [{ frame: Math.floor((a + b) / 2), zoom: null }];
  const all = [];
  for (let frame = a + 1 + r; frame <= b - r; frame++) { const by = odd(frame); all.push({ frame, by, v: Math.max(...by) }); }
  // 一下子的变化（灯亮）前后几帧分数一样高：取正中那一帧，连续格才能两头都看到
  const best = list => { const top = Math.max(...list.map(x => x.v)), tied = list.filter(x => x.v >= top - 1e-6); return tied[tied.length >> 1]; };
  const inside = beats.filter(e => e.frame >= a && e.frame <= b), firm = inside.filter(e => !e.soft);
  // 事情多半在结果帧之后展开（光开始扫过来、鸟踩上去再收翅），往后看得比往前远
  const near = list => list.map(e => best(all.filter(x => x.frame >= e.frame - fps / 4 && x.frame <= e.frame + fps * 3 / 4))).filter(x => x?.v >= NOTABLE);
  const events = near(firm.length ? firm : inside);
  const first = best(events.length ? events : all);
  if (!(first?.v >= NOTABLE)) return still;
  const other = x => Math.abs(x.frame - first.frame) >= fps && x.v >= Math.max(NOTABLE, first.v * 0.3);
  // 第二刻：还有陪衬的事件（扑翅、脚步）先看它们，没有再看整段
  const second = best(near(inside.filter(e => e.soft)).filter(other)) ?? best(all.filter(other));
  return [first, second].filter(Boolean).sort((p, q) => p.frame - q.frame).map(x => ({ frame: x.frame, zoom: zoomOn(x.by) }));
}
/** 把变化够得上最大那一块三成半的几块框在一起，四周留一块余量：按画面比例截的一框 { x, y, side }（都是占整幅的几分之几）和框住的中心在框里的位置 at。要框大半幅就不截。 */
function zoomOn(by) {
  const { cols, rows } = CHANGE_GRID, top = Math.max(...by), hot = by.flatMap((v, q) => (v >= top * 0.35 ? [q] : []));
  const xs = hot.map(q => q % cols), ys = hot.map(q => Math.floor(q / cols));
  const [l, r, t, b] = [Math.min(...xs), Math.max(...xs) + 1, Math.min(...ys), Math.max(...ys) + 1];
  const side = Math.max((r - l + 2) / cols, (b - t + 2) / rows, 0.25);   // 最小截四分之一宽：再小放大就糊了
  if (side > 0.7) return null;
  const cx = (l + r) / 2 / cols, cy = (t + b) / 2 / rows, x = clamp(cx - side / 2, 0, 1 - side), y = clamp(cy - side / 2, 0, 1 - side);
  return { x, y, side, at: [(cx - x) / side, (cy - y) / side] };
}
// 前后连续五格，每格隔 1/12 秒
const around = (f, a, b, fps) => { const step = Math.max(1, Math.round(fps / 12)); return [...new Set([-2, -1, 0, 1, 2].map(j => clamp(f + j * step, a, b)))]; };

/** 取帧、拼图：都在 <运行目录>/work 下的临时目录里做，完了删掉。 */
async function withTools(dir, work) {
  const py = await findPython();
  if (!py.ok) throw new FilmError(EXIT.ENV, 'python-missing', py.error, py.hint);
  const tmp = path.join(dir, 'work', `tmp-watch-${process.pid}`);
  const clean = () => fsRetryRm(tmp, { recursive: true, force: true });
  const undo = onInterrupt(clean), env = isolatedEnv(process.env, tmp);
  const run = (cmd, args, o = {}) => exec(cmd, args, { env, ...o });
  try {
    return await work({
      frames: (video, list, name, maxWidth) => extractFrames(run, video, list, path.join(tmp, name), { maxWidth }),
      changes: video => frameChanges(run, video, tmp),
      draw: m => {
        const file = path.join(tmp, 'sheets.json');
        fs.writeFileSync(file, JSON.stringify(m));
        return run(py.cmd, [...py.args, path.join(ROOT, 'tools/contact_sheet.py'), '--watch', file], { label: '看片图（tools/contact_sheet.py）', timeoutSec: 600, quiet: true, sweep: false });
      },
    });
  } finally { await clean(); undo(); }
}

const writeJson = (file, v) => writeAtomic(file, `${JSON.stringify(v, null, 2)}\n`);
const saveState = (dir, state) => writeJson(path.join(dir, WATCH_FILE), state);

export async function makePacket(film, { id, dir, run }) {
  const view = runView(film, run);
  let sheets;
  const packet = crypto.randomBytes(4).toString('hex'), first = path.join(ROOT, '.watch', packet, 'first');
  try {
    await withTools(dir, async t => {
      const { all, between } = await t.changes(videoOf(dir, run));
      sheets = sheetPlan(view.shots, film.fps, f => all[view.at(f)] ?? 0, view.beats, (i, j) => between(view.at(i), view.at(j))).map(s => ({ ...s, code: newCode() }));
      // 只有细节局部要原尺寸，别的格子最宽八百来个点：4K 片子不必每帧都存一张 4K 图
      const got = await t.frames(videoOf(dir, run), sheets.flatMap(s => [...s.cells, ...s.even, ...s.strips.flatMap(x => x.frames)]).map(view.at), 'frames', 1600);
      const full = await t.frames(videoOf(dir, run), sheets.flatMap(s => [s.crop, s.tail ?? s.crop]).map(view.at), 'full');
      const pic = f => ({ file: got.get(view.at(f)), frame: f }), native = f => ({ file: full.get(view.at(f)), frame: f });
      fs.mkdirSync(first, { recursive: true });
      await t.draw({ sheets: sheets.map(s => ({ ...s, out: path.join(first, s.file), cells: s.cells.map(pic), crop: native(s.crop), ...(s.tail === undefined ? {} : { tail: native(s.tail) }), even: s.even.map(pic), strips: s.strips.map(x => ({ zoom: x.zoom, cells: x.frames.map(pic) })) })) });
    });
    const codes = shot => Object.fromEntries(sheets.filter(s => s.shot === shot).map(s => [s.file, '']));
    writeJson(path.join(first, 'answers.json'), { format: FORMATS.first, packet, watcher: '', shots: view.shots.map(s => ({ id: s.id, codes: codes(s.id), sees: '' })), retell: '', unclear: [] });
    fs.writeFileSync(path.join(first, 'task.md'), firstTask(sheets, view.shots, film.fps, kindOfRun(run) === 'animatic'));
  } catch (e) { await fsRetryRm(path.dirname(first), { recursive: true, force: true }); throw e; }
  const state = { packet, dir: `.watch/${packet}`, stage: 'first', run: id, kind: kindOfRun(run), at: new Date().toISOString(), images: sheets.map(({ shot, file, code }) => ({ shot, file, code })) };
  saveState(dir, state);
  return state;
}

const firstTask = (sheets, shots, fps, draft) => `# 第一遍：只看图

你是这部片的第一个观众，没参与制作，也不知道它是怎么做的。只看这个文件夹里的东西，别的文件、别的目录都不要打开。

## 图怎么看

每个镜头一张图，超过 ${LONG_SHOT_SEC} 秒的镜头分成几张。前三格是开头、中间、结尾三个瞬间；标着 DETAIL 的格子是细节最多的一块，原尺寸，用来看细节（取自中间那个瞬间，最后一张图另有一格取自片尾停住的画面）；往下是从头到尾取的几格，动得多的地方取得密一些，用来看中间发生过什么；最下面一排或两排是画面变化最不寻常的那一刻前后连续的几个瞬间，从左到右每格隔 1/12 秒，用来看动作和变化。连续格多半只截了发生变化的那一块放大看，第一格角上的小图里框出截的是哪里。每格上方印着帧号，图的左上角印着镜头号和起止帧，右上角是一个四位码。${draft ? '画面底边要是有一条带刻度的线，那是试看版用来标时间的，正式版没有，不算画面。' : ''}

| 镜头 | 起止帧 | 时长 | 图 |
|---|---|---|---|
${shots.map(s => `| ${s.id} | ${s.in}–${s.out - 1} | ${((s.out - s.in) / fps).toFixed(1)} 秒 | ${sheets.filter(x => x.shot === s.id).map(x => x.file).join('、')} |`).join('\n')}

## 要做的

按顺序把图一张不落地看完，再把 answers.json 里空着的地方填上（只填空，不改结构）：

- codes：每张图右上角的四位码，照着抄
- sees：只凭画面，这个镜头里发生了什么，写一句话
- retell：把全片从头到尾讲一遍
- unclear：观众看不懂的地方，每条写 { "shot": "镜头号", "what": "哪里看不懂" }；没有就留空
- watcher：你是谁（写模型名就行）

看到什么写什么。拿不准的写明是猜的，不要为了讲得通去补画面里没有的东西。
`;

// ───────────────────────── 核对答卷 ─────────────────────────

/** 答卷的文字 → 对象：外面包了代码围栏、开头带文件头标记的也认；读不出来返回 null。 */
export function parseAnswers(text) {
  const s = String(text).replace(/^\uFEFF/, ''), a = s.indexOf('{'), b = s.lastIndexOf('}');
  try { const v = JSON.parse(s.slice(a, b + 1)); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

const rowsOf = a => new Map((Array.isArray(a.shots) ? a.shots : []).map(r => [r?.id, r ?? {}]));
const codeOf = v => String(v ?? '').trim().toUpperCase();
const codeProblem = (what, got, want) => (codeOf(got) === want ? null : isStr(got) ? `${what} 的码不对：写的是 ${codeOf(got)}` : `${what} 的码没有抄`);

export function checkFirst(state, a) {
  const rows = rowsOf(a), bad = [];
  for (const shot of new Set(state.images.map(x => x.shot))) {
    const r = rows.get(shot);
    if (!r) { bad.push(`${shot} 没有答`); continue; }
    if (!isStr(r.sees)) bad.push(`${shot} 没写看到了什么（sees）`);
    for (const x of state.images.filter(i => i.shot === shot)) bad.push(codeProblem(x.file, r.codes?.[x.file], x.code));
  }
  if (!isStr(a.retell)) bad.push('没有把全片讲一遍（retell）');
  if (!Array.isArray(a.unclear) || a.unclear.some(x => !isStr(x?.what))) bad.push('看不懂的地方（unclear）要写成 [{ "shot": "镜头号", "what": "哪里看不懂" }]，没有就留 []');
  return bad.filter(Boolean);
}

const asks = x => [x?.questions ?? []].flat().map(Number);
const certainOf = v => ({ true: true, false: false, 确定: true, 不确定: false })[String(v)];

/** settled：任务里列了「已经有结论的」。和「上次的毛病」一样不用再提，答题时不算它们；忘了的，退回时说清改哪边。 */
export function checkSecond(state, view, a, settled = false) {
  const rows = rowsOf(a), bad = [], { asked, rechecks } = state.second;
  const issues = Array.isArray(a.issues) ? a.issues : [];
  if (!Array.isArray(a.issues)) bad.push('issues 要写成数组，没有毛病就留 []');
  for (const s of view.shots) {
    const r = rows.get(s.id);
    if (!r) { bad.push(`${s.id} 没有答`); continue; }
    for (const n of asked) {
      const v = r.answers?.[n], mine = issues.some(x => x?.shot === s.id && asks(x).includes(n));
      if (!WATCH_ANSWERS.includes(v)) bad.push(`${s.id} 第 ${n} 题${isStr(v) ? `答的是「${v}」` : '没有答'}：只能写 ${WATCH_ANSWERS.join(' / ')}`);
      else if (v === '否' && !mine) bad.push(`${s.id} 第 ${n} 题答了「否」，issues 里没有对应的一条（写清哪一帧、什么位置${settled || rechecks.length ? '；只有任务里列过的旧毛病，就改答「是」' : ''}）`);
      else if (v !== '否' && mine) bad.push(`${s.id} 第 ${n} 题答的是「${v}」，issues 里却写了它的毛病：两处要对得上`);
    }
  }
  issues.forEach((x, i) => {
    const s = view.shots.find(v => v.id === x?.shot), at = `issues 第 ${i + 1} 条${s ? `（${s.id}）` : ''}`;
    if (!s) { bad.push(`${at} 没写是哪个镜头（shot）`); return; }
    if (!asks(x).length || asks(x).some(n => !asked.includes(n))) bad.push(`${at} 没写是第几题（questions 写题号的数组，只能是 ${asked.join(' / ')}）`);
    if (!Number.isInteger(x.frame)) bad.push(`${at} 没写哪一帧（frame，照图上印的帧号）`);
    else if (x.frame < s.in || x.frame >= s.out) bad.push(`${at} 写的第 ${x.frame} 帧不在这个镜头里（${s.in}–${s.out - 1}）`);
    for (const [k, what] of [['place', '画面哪个位置'], ['problem', '看到了什么'], ['should', '本来该看到什么']]) if (!isStr(x[k])) bad.push(`${at} 没写${what}（${k}）`);
    if (certainOf(x.certain) === undefined) bad.push(`${at} 没写确定还是不确定（certain：true / false）`);
  });
  const again = new Map((Array.isArray(a.rechecks) ? a.rechecks : []).map(r => [r?.id, r ?? {}]));
  for (const q of rechecks) {
    const r = again.get(q.id), choices = q.file ? PAIR_ANSWERS : WATCH_ANSWERS;
    if (!r) { bad.push(`改过的毛病 ${q.id} 没有答`); continue; }
    if (q.file) bad.push(codeProblem(`${q.id} 并排图`, r.code, q.code));
    if (!choices.includes(r.answer)) bad.push(`改过的毛病 ${q.id} ${isStr(r.answer) ? `答的是「${r.answer}」` : '没有答'}：只能写 ${choices.join(' / ')}`);
    else if (!['左', '右', '否'].includes(r.answer) && !isStr(r.why)) bad.push(`改过的毛病 ${q.id} 答了「${r.answer}」，没写为什么（why）`);
  }
  if (!VERDICTS.includes(a.verdict)) bad.push(`没有写结论（verdict：${VERDICTS.join(' / ')}）`);
  return bad.filter(Boolean);
}
const PAIR_ANSWERS = ['左', '右', '看不出区别'];
const VERDICTS = ['可以给人看', '先改再给人看'];

// ───────────────────────── 第二遍 ─────────────────────────

/** 每个镜头里说的旁白：作品目录的 dialogue.json；这次出片合成过配音的用真实起止时间。没有这个文件返回 null。 */
export function narration(film, runDir, shots) {
  const lines = readJson(path.join(film.dir, 'dialogue.json'))?.lines;
  if (!Array.isArray(lines)) return null;
  const real = new Map((readJson(path.join(runDir, 'audio/dialogue/voice.json'))?.lines ?? []).map(l => [l.id, [l.onset * film.fps, l.end * film.fps]]));
  const spans = lines.map(l => { const a = l.at ?? l.t * film.fps; return [l.text, ...(real.get(l.id) ?? [a, l.end ?? a + 1])]; });
  return new Map(shots.map(s => [s.id, spans.filter(([, a, b]) => a < s.out && b > s.in).map(([text]) => text)]));
}

/** 画风参照：负责人认可过的样张（文件还在、指纹对得上才算），加需求画风一节里写明的图；都只收作品目录里的，给不出去的列在 unusable。 */
export function styleRefs(film, flow) {
  const base = film.pathBase || film.dir, look = flow.gates.look;
  const stills = look.status !== 'approved' ? [] : look.reviewed.filter(x => /(^|\/)stills\//.test(x.path)).map(x => ({ ...x, abs: fileInside(base, x.path) }));
  const approved = stills.filter(x => x.abs && sha256File(x.abs) === x.sha256).map(x => x.abs);
  const some = approved.length <= 6 ? approved : Array.from({ length: 6 }, (_, i) => approved[Math.round(i * (approved.length - 1) / 5)]);   // 排在 images 最前面的 liked 张
  const { text, images, unusable } = styleOf(film.dir, film.raw);
  // 样张还在、却解析到了作品目录外：out 整个链到别的盘就是这样
  return { text, images: [...some, ...images], liked: some.length, unusable: [...stills.filter(x => !x.abs && fs.existsSync(path.resolve(base, x.path))).map(x => x.path), ...unusable] };
}

/** 旧画面第 f 帧，到新画面里是第几帧：镜头的头尾和两版都登记了的事件对齐，中间按比例。只按比例，节奏改过的镜头会错过要看的那一下。 */
export function frameMap(from, to, was = [], now = []) {
  const at = new Map(now.map(e => [e.id, e.frame])), pins = [[from.in, to.in]];
  for (const e of [...was].sort((p, q) => p.frame - q.frame)) {
    const [f, g] = pins.at(-1), n = at.get(e.id);
    if (n !== undefined && e.frame > f && e.frame < from.out && n > g && n < to.out) pins.push([e.frame, n]);
  }
  pins.push([from.out, to.out]);
  return f => {
    const k = pins.findIndex(([p]) => f < p), i = k < 0 ? pins.length - 1 : Math.max(1, k), [f0, g0] = pins[i - 1], [f1, g1] = pins[i];
    return clamp(g0 + Math.round((f - f0) * (g1 - g0) / (f1 - f0 || 1)), to.in, to.out - 1);   // 换过帧率的，一帧的镜头头尾会是同一帧
  };
}

/** 一条毛病在某次运行里对应的画面：正中一帧，加前后（或整段里）几格。 */
function pictureAt(x, to, fps, move = f => f) {
  const [a, b] = x.frames ?? [x.frame, x.frame + 1];
  const mid = move(Math.floor((a + b - 1) / 2));
  return { mid, strip: x.frames ? [...new Set([0, 1, 2, 3, 4].map(i => move(a + Math.round((b - 1 - a) * i / 4))))] : around(mid, to.in, to.out - 1, fps) };
}

/** 改过、等确认的毛病怎么问：提毛病那次的画面还在就左右并排，不在就只问现在还看不看得到；那一镜已经删掉的不用问。 */
function recheckPlan(film, flow, { id, run, outRoot }, view) {
  const runs = new Map(listRuns(outRoot).map(r => [r.id, r]));
  const shape = r => r.expected.width / r.expected.height;
  return flow.issues.filter(x => x.state === 'fixed' && watchCanJudge(x) && !(x.settle.run > id)).map(x => {
    const old = runs.get(x.run), was = old?.run?.expected ? runView(film, old.run) : null;
    const shotId = x.shot ?? (was ?? view).shots.find(s => s.in <= (x.frame ?? x.frames[0]) && (x.frame ?? x.frames[0]) < s.out)?.id;
    const to = view.shots.find(s => s.id === shotId), from = was?.shots.find(s => s.id === shotId);
    if (!to) return { issue: x, gone: true };
    if (!from || Math.abs(shape(old.run) - shape(run)) > 0.01) return { issue: x };
    const move = frameMap(from, to, was.beats, view.beats), now = pictureAt(x, to, film.fps, move), before = pictureAt(x, from, film.fps);
    if (jobOf(old.run) === 'stills') {
      const still = (readJson(path.join(old.dir, 'frames.json'))?.frames ?? []).filter(f => f.frame >= from.in && f.frame < from.out).sort((p, q) => Math.abs(p.frame - before.mid) - Math.abs(q.frame - before.mid))[0];
      const file = still && path.join(old.dir, 'stills', path.basename(still.path));
      return file && fs.existsSync(file) ? { issue: x, old: { still: file, mid: still.frame }, now: { mid: move(still.frame), strip: [] } } : { issue: x };
    }
    return fs.existsSync(videoOf(old.dir, old.run)) ? { issue: x, old: { ...before, video: videoOf(old.dir, old.run), at: was.at, run: old.id }, now } : { issue: x };
  });
}

/** 这一次问哪几题：没给画风参照的不问画风那两道，只有一个镜头的不问「和前后镜头比」。 */
export const questionsFor = ({ styled, shots }) => WATCH_QUESTIONS.filter(q => (styled || !q.styled) && (shots > 1 || !q.compared));

export async function writeSecond(film, flow, r, state) {
  const { dir, run } = r, view = runView(film, run), home = path.join(ROOT, state.dir, 'second');
  const style = styleRefs(film, flow), styled = state.kind !== 'animatic' && style.images.length > 0;
  const plan = recheckPlan(film, flow, r, view), pairs = plan.filter(p => p.old).map(p => ({ ...p, code: newCode(), newSide: crypto.randomInt(2) ? '左' : '右' }));
  fs.mkdirSync(home, { recursive: true });
  if (pairs.length) {
    await withTools(dir, async t => {
      const now = await t.frames(videoOf(dir, run), pairs.flatMap(p => [p.now.mid, ...p.now.strip]).map(view.at), 'now');
      const before = new Map();
      for (const o of pairs.map(p => p.old).filter(o => o.video)) {
        if (before.has(o.run)) continue;
        before.set(o.run, await t.frames(o.video, pairs.filter(p => p.old.run === o.run).flatMap(p => [p.old.mid, ...p.old.strip]).map(o.at), `old-${o.run}`));
      }
      const side = (map, at, x) => ({ file: map.get(at(x.mid)), frame: x.mid, strip: x.strip.map(f => map.get(at(f))) });
      await t.draw({ pairs: pairs.map(p => {
        const n = side(now, view.at, p.now), o = p.old.still ? { file: p.old.still, frame: p.old.mid, strip: [] } : side(before.get(p.old.run), p.old.at, p.old);
        // 看片代理拿到的左右随机、不写哪边是新的；给负责人看的送审页另存两张，写明修前修后
        const [was, fixed] = pairPage(dir, p.issue.id);
        return { out: path.join(home, 'pairs', `${p.issue.id}.jpg`), id: p.issue.id, code: p.code, ...(p.newSide === '左' ? { left: n, right: o, page: { left: fixed, right: was } } : { left: o, right: n, page: { left: was, right: fixed } }) };
      }) });
    });
  }
  const refs = styled ? style.images.map((f, i) => ({ from: f, to: `style/${i + 1}${path.extname(f).toLowerCase()}`, name: i < style.liked ? '' : `（上面写的 ${path.relative(film.dir, f).split(path.sep).join('/')}）` })) : [];
  if (refs.length) fs.mkdirSync(path.join(home, 'style'), { recursive: true });
  for (const x of refs) fs.copyFileSync(x.from, path.join(home, x.to));
  const asked = questionsFor({ styled, shots: view.shots.length }), sound = !!run.audioHash;
  const rechecks = plan.filter(p => !p.gone).map(p => { const pair = pairs.find(x => x.issue === p.issue); return { id: p.issue.id, ...(pair ? { file: `pairs/${p.issue.id}.jpg`, code: pair.code, newSide: pair.newSide } : {}) }; });
  writeJson(path.join(home, 'answers.json'), {
    format: FORMATS.second, packet: state.packet, shots: view.shots.map(s => ({ id: s.id, answers: Object.fromEntries(asked.map(q => [q.n, ''])) })),
    issues: [], ...(rechecks.length ? { rechecks: rechecks.map(q => ({ id: q.id, ...(q.file ? { code: '' } : {}), answer: '', why: '' })) } : {}), top: [], verdict: '',
  });
  fs.writeFileSync(path.join(home, 'task.md'), secondTask({ view, state, asked, sound, style, refs, spoken: narration(film, dir, view.shots), rechecks: rechecks.map(q => ({ ...q, issue: flow.issues.find(x => x.id === q.id) })), settled: flow.issues.filter(x => ['explained', 'wontfix'].includes(x.state)) }));
  const next = { ...state, stage: 'second', second: { asked: asked.map(q => q.n), rechecks, gone: plan.filter(p => p.gone).map(p => p.issue.id) } };
  saveState(dir, next);
  return next;
}

const secondTask = ({ view, state, asked, sound, style, refs, spoken, rechecks, settled }) => `# 第二遍：对着说明看

图还是第一遍那些，在 ../first/，可以再打开。这一遍告诉你每个镜头要拍什么，逐镜回答下面 ${asked.length} 题。

## 题

${asked.map(q => `${q.n}. ${q.name}：${q.ask}`).join('\n')}

每题只能答「是」「否」「看不清」。题号不连着的，是这部片用不上、没问的题。

## 规矩

- 每个「否」都要在 answers.json 的 issues 里有交代。一件事只写一条：同一件事让这一镜好几道题都答「否」，就把这几题的题号都写进 questions；不同的事分开写。写成这样：
  { "shot": "镜头号", "questions": [题号, 题号], "frame": 图上印的帧号, "place": "画面哪个位置", "problem": "看到了什么", "should": "本来该看到什么", "certain": true 或 false }
- 只说看到的现象，不说该怎么改。拿不准的写 "certain": false。
- 说明里点名的动作：图上取到了那一刻却没看见，答「否」，certain 写 false；图上没取到那一刻（两格之间还有没取到的画面），答「看不清」。
- 「看不清」不算通过，也不算毛病。
- 连续几格里正在进行的动作不要当成错。安静、留白、简单、暗，本身不是毛病。没有问题就不写，不要凑数。
- top 写最该先改的，最多五条，按严重程度排，带镜头号；没有就留空。哪一题都装不下的毛病（镜头动得顺不顺、颗粒前后不一样这些）也写在这里。
${sound ? '- 这部片有声音，图里听不到。要靠声音才明白的地方答「看不清」。\n' : ''}- verdict 写「${VERDICTS.join('」或「')}」。

## 画风

${style.text || '没有写。'}
${!refs.length && style.images.length ? '\n上面写到的图片这次没有附：动态预演不比画风，不用找。\n' : ''}${[['负责人认可过的样子', refs.slice(0, style.liked)], ['作品自己定的画风参考', refs.slice(style.liked)]].filter(([, list]) => list.length).map(([what, list]) => `\n${what}，第 7、9 题拿它比：${list.map(x => x.to + x.name).join('、')}\n`).join('')}
## 每个镜头要拍什么
${view.shots.map(s => `
### ${s.id}（第 ${s.in}–${s.out - 1} 帧，图 ${state.images.filter(x => x.shot === s.id).map(x => x.file).join('、')}）

要拍的：${s.purpose ?? '没有写'}${spoken ? `\n旁白：${spoken.get(s.id).join(' ') || '这一镜没有旁白'}` : ''}
`).join('')}${rechecks.length ? `
## 上次的毛病，说是改好了

逐条看，答在 answers.json 的 rechecks 里。答「看不出区别」「是」「看不清」的，在 why 里写一句为什么；轻了但没好透的，也在 why 里写还剩什么。这里列着的不用再写进 issues，逐镜答题时也不算它们：那一题只有这里的毛病，就答「是」。对比图两边印着各自的帧号，取的是同一个动作的那一刻，动作挪过时间的，两边帧号不一样。
${rechecks.map(({ id, file, issue: x }) => `
- ${id}（${!file ? whereOf(x) : x.scope === 'film' ? '整片' : x.shot || '对比图上那一刻'}）：${x.problem}${x.expected ? `。本来该看到：${x.expected}` : ''}
  ${file ? `看 ${file}，抄下右上角的码。这条毛病，哪一边更轻？答「左」「右」「看不出区别」。说明里要的东西被删掉、压暗、虚化，不算更轻；说明里已经不要的东西整个没了，算更轻。` : '没有旧图可以比。这条说的毛病，现在还看得到吗？答「是」「否」「看不清」。'}`).join('\n')}
` : ''}${settled.length ? `
## 已经有结论的，不用再提

逐镜答题时不算它们：那一题只有这里的毛病，就答「是」。
${settled.map(x => `
- ${whereOf(x)}：${x.problem}（${x.state === 'wontfix' ? '负责人说不改' : `解释过：${x.settle.note}`}）`).join('')}
` : ''}`;

// ───────────────────────── 记录 ─────────────────────────

export function watchRecord(view, state, a, number) {
  const rows = rowsOf(a), first = rowsOf(state.first), { asked, rechecks, gone } = state.second;
  const again = new Map((a.rechecks ?? []).map(r => [r.id, r]));
  return {
    watch: {
      kind: state.kind, run: state.run, profile: view.profile,
      shots: view.shots.map(s => ({ id: s.id, sees: first.get(s.id).sees.trim(), answers: WATCH_QUESTIONS.map(q => (asked.includes(q.n) ? rows.get(s.id).answers[q.n] : null)), purpose: s.purpose ?? null })),
      retell: state.first.retell.trim(), unclear: state.first.unclear,
      rechecks: [...rechecks.map(q => ({ id: q.id, ok: again.get(q.id).answer === (q.file ? q.newSide : '否'), how: q.file ? '修前修后并排' : '没有旧图可比', ...(isStr(again.get(q.id).why) ? { why: again.get(q.id).why.trim() } : {}) })), ...gone.map(id => ({ id, ok: true, how: '这一镜已经删掉' }))],
      top: (Array.isArray(a.top) ? a.top : []).filter(isStr).slice(0, 5), verdict: a.verdict,
    },
    issues: a.issues.map(x => {
      const qs = WATCH_QUESTIONS.filter(q => asks(x).includes(q.n)), certain = certainOf(x.certain);
      return { id: number('W'), shot: x.shot, frame: x.frame, questions: qs.map(q => q.n), problem: `${x.place.trim()}：${x.problem.trim()}`, expected: x.should.trim(), certain, source: 'watch', priority: certain && qs.some(q => q.must) ? 'P1' : 'P2', status: 'open' };
    }),
  };
}

/** 收下以后：材料整份搬进运行目录留底，登记改成看完了。 */
export async function closePacket(dir, state) {
  const keep = path.join(dir, 'watch', state.packet), from = path.join(ROOT, state.dir);
  // 记录已经写了，先登记再搬：搬材料时出错，重交一次也不会多写一条
  saveState(dir, { ...state, stage: 'done', dir: path.relative(ROOT, keep).split(path.sep).join('/') });
  await fs.promises.cp(from, keep, { recursive: true });
  await fsRetryRm(from, { recursive: true, force: true });
}

// ───────────────────────── 改了没有 ─────────────────────────

/** 本机有、却读不出来或者空了的运行记录：当成「没有、没法比」就等于照写的记，要停下说清楚。 */
const broken = file => new FilmError(EXIT.CONTRACT, 'run-record-broken', `${rel(file)} 坏了，没法核对改没改到`, '有备份就换回来；没有就把这次运行的文件夹整个挪到别处，再记一次');
const COMPARABLE = { stills: ['stills'], animatic: ['animatic'], work: ['work', 'final'], final: ['work', 'final'] };
const KIND_NAME = { stills: '样张', ...WATCH_KINDS };

/**
 * 说「改了」要有新画面作证：拿最近一次看到毛病还在的那一版，和它以后同一种片子、同样选项出的最近一次比（动态预演画质从简，只能和动态预演比）。
 * 那一镜逐帧全同就是没改；第 3 题的毛病和人提的意见，声音变了也算。没有新画面可比就抛 FilmError。
 * 页面渲染的 A、C 按镜头分段编码，没动的镜头逐帧全同；B、D 和离屏是整条编码，别处一改这一镜的指纹也会变，没真改的要靠下一次看片抓出来。
 */
export function whatChanged(film, x, outRoot) {
  const { run: before, kind } = x.last, name = KIND_NAME[kind], all = listRuns(outRoot), runs = all.filter(r => r.run), old = runs.find(r => r.id === before) ?? null;
  // 直接敲底层渲染命令调画面，写的记录本来就没有镜头表，也没有 outcome（出片命令一开始就写上）：不是坏了，也不拿它比
  const bad = all.find(r => !Array.isArray(r.run?.expected?.shots) && !(r.run?.command && !r.run.outcome) && !(before && r.id < before) && fs.existsSync(path.join(r.dir, 'run.json')));
  if (bad) throw broken(path.join(bad.dir, 'run.json'));
  const spec = r => JSON.stringify([r.run.profile?.id, r.run.backend, oneOff(r.run, ONE_OFF.filter(f => f !== '--profile'))]);
  const shotOf = r => (x.shot ? r.run.expected.shots.find(s => s.id === x.shot) : { in: 0, out: Infinity });
  // 那一版里这一镜的画面：从镜头开头数第几帧 → 指纹。样张只有挑出来的几帧，不一定挑到这一镜
  const pictures = r => {
    const { in: from, out: to } = shotOf(r) ?? { in: 0, out: 0 };
    if (kind !== 'stills') return new Map((r.run.frameHashes ?? []).slice(from, to).map((hash, i) => [i, hash]));
    const file = path.join(r.dir, 'frames.json'), shown = readJson(file)?.frames;
    if (!(Array.isArray(shown) && shown.every(f => f?.sha256)) && fs.existsSync(file)) throw broken(file);
    return new Map((shown ?? []).filter(f => f.frame >= from && f.frame < to).map(f => [f.frame - from, f.sha256]));
  };
  const was = old ? pictures(old) : new Map(), later = runs.filter(r => COMPARABLE[kind].includes(kindOfRun(r.run)) && r.run.outcome === 'complete' && !r.run.profile?.sizeOverride
    && !(before && r.id <= before) && (!shotOf(r) || pictures(r).size));
  const comparable = r => spec(r) === spec(old) && (!shotOf(r) || !was.size || [...pictures(r).keys()].some(f => was.has(f)));
  // 换个档位、编码或声音重出一版不能当凭据。只有这部片自己的档位改过（负责人要改成竖屏），原来那种再也出不来了，才照写的记，等人看过再算数
  const now = !old ? later[0] : later.find(comparable) ?? (oneOff(old.run) ? undefined : later.find(r => !oneOff(r.run) && spec(r) !== spec(old)));
  if (!now) {
    throw new FilmError(EXIT.CONTRACT, 'settle-not-remade', `${x.id} ${before === x.run ? `是看${name}时提的` : `上次说改好了，看${name} ${before} 时还没好`}，之后${
      !later.length ? `还没有重出过${kind === 'stills' && x.shot ? `有 ${x.shot} 的` : ''}${name}，不知道改没改到${kind === 'animatic' ? '（工作版、正式版的画质和它不一样，不能拿来比）' : ''}`
        : later.some(r => spec(r) === spec(old)) ? `重出的${name}和那一版挑的不是同样几帧，没法比` : '重出的和那一版用的出片选项不一样（档位、编码、声音这些），没法比'}`,
      `先重出再记：${remake(kind, film.relDir, old?.run)}`);
  }
  if (!shotOf(now)) return { run: now.id, changed: 'shot-removed' };
  if (!was.size || spec(old) !== spec(now)) return { run: now.id, changed: 'unknown' };
  // 两次出的样张不一定是同样几帧，只比两边都有的；整片的，这一镜长短变了也算变
  const is = pictures(now);
  if ([...was].some(([f, hash]) => is.has(f) && is.get(f) !== hash) || (kind !== 'stills' && is.size !== was.size)) return { run: now.id, changed: 'picture' };
  const heard = x.source === 'human' || WATCH_QUESTIONS.some(q => q.sound && x.questions?.includes(q.n));
  if (heard && (old.run.audioHash ?? null) !== (now.run.audioHash ?? null)) return { run: now.id, changed: 'sound' };
  throw new FilmError(EXIT.CONTRACT, 'settle-unchanged', `${x.id} 说改了，但${x.shot ? ` ${x.shot} 的` : '整片的'}画面${heard ? '和声音都' : ''}和${before === x.run ? '提毛病' : '上次看'}那一版一模一样（${old.id} → ${now.id}）`,
    `只改镜头说明，或者只换个档位、编码、声音重出，都不算改。真改了画面${heard ? '或声音' : ''}再重出：${remake(kind, film.relDir, old.run)}`);
}
