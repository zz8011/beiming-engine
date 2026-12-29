// 北冥仓库 · 出片编排 · 送审页：走看片流程的作品，播放页旁边多一栏，负责人打开就知道这一版有没有人看过、还有什么要自己定。
//   reviewPanel(film, { dir, run }, outRoot)       播放页清单（work/player.json）的 review 段；老作品返回 null，页面照旧
//   refreshPage(film, r, outRoot, warnings)        看完片、记了着落、记了负责人的话以后，把那次运行的 player.html 重做一遍（不重渲）
// 从上到下：谁看过、是不是小样 → 要负责人自己确认的 → 负责人提过、已经改好的 → 还没好的 → 改了没再看的 → 参考意见 → 解释过的 → 看不清的 → 修前修后 → 改过的镜头说明 → 没人查过的。
import fs from 'node:fs';
import path from 'node:path';
import { WATCH_FILE, issueLine, mustSettle, skippedFlow, watchCanJudge } from '../../../engine/production/flow.js';
import { finalReviewsFor } from '../../../engine/production/review.js';
import { HUMAN_DECISIONS, WATCH_QUESTIONS } from '../../../engine/production/vocab.js';
import { EXIT, FilmError } from './exit.mjs';
import { flowOf, hashFiles, shownFiles } from './gates.mjs';
import { exec, isolatedEnv } from './proc.mjs';
import { ROOT, findPython, rel, sha256File } from './repo.mjs';
import { writeAtomic } from './rundir.mjs';
import { kindOfRun, pairPage, runView } from './watch.mjs';

export const PLAYER = path.join(ROOT, 'tools/make_html.py');
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

export function reviewPanel(film, { dir, run }, outRoot) {
  const flow = flowOf(film, { outRoot }), sample = kindOfRun(run) !== 'final';
  if (!flow) return skippedFlow(film.raw) ? { head: [{ text: '这部片没走看片流程', warn: true }], groups: [] } : null;
  // 和看状态同一个口径：片子一个字节没变的重出版，上一版的看片和负责人的话接着算数
  const view = runView(film, run), films = new Set(hashFiles(film, shownFiles(dir, run)).filter(f => f.kind === 'video').map(f => f.sha256));
  const about = finalReviewsFor(flow.records, films, sample ? 'animatic' : 'final').map(r => r.record);
  const watched = about.findLast(r => r.watch), said = about.findLast(r => HUMAN_DECISIONS.includes(r.decision));
  const head = [
    sample && { text: '这是小样，不是成片', warn: true },
    !watched && !said && { text: `这一版还没有人看过${flow.direct ? '（负责人说过直接出）' : ''}`, warn: true },
    watched && { text: `${watched.reviewer.name}看过这一版，结论：${watched.watch.verdict}` },
    said && { text: `${said.reviewer.name}${said.decision === 'approve' ? '认可了这一版' : '要求修改这一版'}：「${said.quote}」` },
  ].filter(Boolean);

  // 帧号按这一版自己的写，和播放页右下角对得上；毛病是看别的版提的，那一帧已经不在同一镜里，就指到那一镜开头
  const item = (x, more) => {
    const s = view.shots.find(v => v.id === x.shot), f = x.frame ?? x.frames?.[0];
    if (x.scope === 'film' || (x.shot && !s)) return { id: x.id, where: x.scope === 'film' ? '整片' : `${x.shot}，这一版里没有这个镜头`, text: x.problem, more };
    const frame = view.at(s && !(f >= s.in && f < s.out) ? s.in : f);
    return { id: x.id, frame, where: `${x.shot ? `${x.shot} ` : ''}第 ${frame} 帧${x.frames ? '起' : ''}`, text: x.problem, more };
  };
  const should = x => (x.expected ? `本来该看到：${x.expected}` : undefined);
  const fixed = flow.issues.filter(x => x.state === 'fixed'), byHand = x => flow.direct || !watchCanJudge(x);
  const how = x => `怎么改的：${x.settle.note}${{ sound: '（画面一帧没变，只有声音变了）', unknown: '（和原来那一版没法比，程序没核对过是不是真的变了）' }[x.settle.changed] ?? ''}`;
  const open = flow.issues.filter(x => x.state === 'open'), last = watched?.watch;
  const groups = [
    ['请你确认：改过了，要你自己看、自己听', fixed.filter(byHand).map(x => item(x, how(x)))],
    ['你提过的，改好了', flow.issues.filter(x => x.source === 'human' && x.state === 'verified').map(x => item(x, `${how(x)}${x.recheck?.ok ? '。看片代理比过修前修后，认为改好了' : ''}`))],
    ['看片代理说最该先改的', (last?.top ?? []).map(t => item({ scope: 'film', problem: t }))],
    ['还没好的', open.filter(mustSettle).map(x => item(x, x.recheck ? `说改好了，再看还是没好${x.recheck.why ? `：${x.recheck.why}` : ''}` : should(x)))],
    ['改过了，还没有人再看', fixed.filter(x => !byHand(x)).map(x => item(x, how(x)))],
    ['看片代理的参考意见，不挡出片', open.filter(x => !mustSettle(x)).map(x => item(x, should(x)))],
    ['说过不是毛病的', flow.issues.filter(x => x.state === 'explained').map(x => item(x, `理由：${x.settle.note}`))],
    ['看不清、看不懂的', !last ? [] : [
      ...last.shots.flatMap(s => s.answers.flatMap((v, i) => (v === '看不清' ? [{ shot: s.id, frames: shotFrames(view, s.id), problem: `看不清：${WATCH_QUESTIONS[i].ask.split(/[（：]/)[0]}` }] : []))),
      ...last.unclear.map(u => (view.shots.some(s => s.id === u.shot) ? { shot: u.shot, frames: shotFrames(view, u.shot), problem: u.what } : { scope: 'film', problem: u.what })),
    ].map(x => item(x))],
  ].filter(([, items]) => items.length).map(([title, items]) => ({ title, items }));

  // 修前修后：这一版复看时比过的那两块画面
  const state = readJson(path.join(dir, WATCH_FILE)), byId = new Map(flow.issues.map(x => [x.id, x]));
  const pairs = !last || state?.stage !== 'done' ? [] : last.rechecks.flatMap(c => {
    const files = pairPage(dir, c.id);
    if (!byId.has(c.id) || !files.every(f => fs.existsSync(f))) return [];
    const [before, after] = files.map(f => path.relative(dir, f).split(path.sep).join('/'));
    return [{ before, after, caption: `${issueLine(byId.get(c.id))}。看片代理认为${c.ok ? '改好了' : '还没好'}${c.ok && c.why ? `（${c.why}）` : ''}` }];
  });
  // 看过小样以后又改过的镜头说明：说明跟着画面改、把毛病说没了，要让负责人看得见
  const sampled = flow.records.findLast(r => r.valid && r.record.watch && r.record.watch.kind !== 'final')?.record.watch;
  const purposes = (sampled?.shots ?? []).flatMap(s => {
    const now = flow.film.shots.find(v => v.id === s.id)?.purpose;
    return now !== undefined && s.purpose && now !== s.purpose ? [{ shot: s.id, was: s.purpose, now }] : [];
  });
  return { head, groups, pairs, purposes, unchecked: '旁白的音色、配乐好不好听、带声音全速看的节奏：看片代理看不了这几样，请你自己听一遍、看一遍。' };
}
const shotFrames = (view, id) => { const s = view.shots.find(v => v.id === id); return [s.in, s.out]; };

export async function refreshPage(film, { dir, run }, outRoot, warnings) {
  const manifest = path.join(dir, 'work/player.json'), meta = readJson(manifest), html = path.join(dir, 'player.html');
  const video = ['web.mp4', 'animatic.mp4', 'master.mp4'].map(n => path.join(dir, n)).find(f => fs.existsSync(f));
  if (!meta || !video) return [];   // 样张没有播放页
  try {
    writeAtomic(manifest, JSON.stringify({ ...meta, review: reviewPanel(film, { dir, run }, outRoot) }, null, 1));
    const py = await findPython();
    if (!py.ok) throw new FilmError(EXIT.ENV, 'python-missing', py.error, py.hint);
    await exec(py.cmd, [...py.args, PLAYER, video, html, '--meta', manifest, '--embed', meta.embed ?? 'auto'], { env: isolatedEnv(process.env, path.join(dir, 'work')), label: '送审页', timeoutSec: 600, quiet: true, sweep: false });
    // 运行记录里登记的指纹跟着换
    const file = path.join(dir, 'run.json'), body = readJson(file), sha256 = sha256File(html);
    for (const o of body.outputs ?? []) if (o.kind === 'player') o.sha256 = sha256;
    writeAtomic(file, `${JSON.stringify(body, null, 2)}\n`);
    return [{ path: rel(html), sha256, kind: 'player' }];
  } catch (e) {
    warnings.push({ code: 'page-not-refreshed', message: `记录写好了，送审页没有重做成：${e.message}` });
    return [];
  }
}
