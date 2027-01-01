// 新片的看片流程（engine/production/flow.js）：判断表每一行、毛病台账、换检出、老作品不受影响。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRIEF_SECTIONS } from '../../engine/production/brief.js';
import { flowLines, flowStatus, humanIssues, issueLedger, shellPath } from '../../engine/production/flow.js';
import { validateReview, writeReview } from '../../engine/production/review.js';
import { filmStatus, recordReview } from '../../engine/production/state.js';
import { minimalFilm, tempFilm } from './helpers.mjs';

const BRIEF = BRIEF_SECTIONS.map(s => `## ${s.title}\n\n这一节写了具体内容。\n`).join('\n');
const flowFilm = (over = {}) => minimalFilm({
  flow: 1, docs: { brief: 'brief.md' },
  shots: [{ id: 'S1', in: 0, out: 48, purpose: '红鞋踩进水里，水花往两边散开' }, { id: 'S2', in: 48, out: 96, purpose: '镜头推近，鞋跟断成两截' }], ...over,
});
const sha = c => c.repeat(64);
const SAID = { kind: 'human', name: '用户' }, AGENT = { kind: 'ai', name: 'agent' };
const said = (quote, at = '2026-12-01T10:00:00+08:00') => ({ reviewer: SAID, quote, source: { kind: 'session', ref: '会话第 3 条', at } });

/** 一部写好了的新片，外加造记录、造运行的快捷办法；时间一条比一条晚。 */
function setup(film = flowFilm(), files = { 'brief.md': BRIEF }) {
  const t = tempFilm(film, files);
  let n = 0;
  const at = () => new Date(Date.UTC(2026, 11, 2, 0, n++));
  const id = (d = at()) => `${d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-abcdef12`;
  const add = input => recordReview(t.dir, { recordedBy: AGENT, ...input }, { now: at() }).record;
  const run = (job, extra = {}) => {
    const runId = id();
    mkdirSync(join(t.dir, 'out', runId), { recursive: true });
    writeFileSync(join(t.dir, 'out', runId, 'run.json'), JSON.stringify({ job, outcome: 'complete', final: false, profile: {}, expected: { fps: 24, shots: film.shots.map(({ id: s, in: i, out }) => ({ id: s, in: i, out })) }, ...extra }));
    return runId;
  };
  let finals = 0;
  // 联系表每一版都一样：它只抽几格，不能拿它当「同一版」
  const final = (profile = 'web-1080p24', { qa = 'passed', key = sha('0123456789'[++finals]) } = {}) => {
    const runId = run('build', { final: true });
    mkdirSync(join(t.dir, 'review', 'runs'), { recursive: true });
    writeFileSync(join(t.dir, 'review', 'runs', `${runId}.json`), JSON.stringify({ schemaVersion: 1, runId, film: film.id, profile, files: [{ file: 'master.mp4', kind: 'master', sha256: key }, { file: 'contact.jpg', kind: 'contact', sha256: sha('c') }], qa: { status: qa, failed: [] } }));
    return { runId, profile, key, reviewed: [{ path: `out/${runId}/master.mp4`, sha256: key, kind: 'video' }, { path: `out/${runId}/contact.jpg`, sha256: sha('c'), kind: 'image' }] };
  };
  const answers = film.shots.map(s => ({ id: s.id, sees: '看到了', answers: Array(9).fill('是') }));
  const watch = (kind, on, issues = [], rechecks = []) => add({
    gate: kind === 'final' ? 'final' : 'animatic', decision: 'comment', reviewer: { kind: 'ai', name: '看片代理' }, summary: '看过了', reviewed: on.reviewed,
    issues, watch: { round: 1, kind, run: on.runId ?? on, profile: on.profile ?? 'web-1080p24', shots: answers, rechecks },
  });
  const settle = (list, extra = {}) => add({ gate: 'animatic', decision: 'comment', reviewer: AGENT, summary: '处置', settles: list, ...extra });
  const status = (opts = {}) => flowStatus(t.dir, opts);
  return { ...t, add, run, final, watch, settle, status, look: () => add({ gate: 'look', decision: 'approve', ...said('样张可以'), reviewed: [{ path: 'out/look.png', sha256: sha('a'), kind: 'image' }] }) };
}
const wrong = (id, over = {}) => ({ id, source: 'watch', questions: [2], certain: true, priority: 'P1', shot: 'S2', frame: 60, problem: '鞋跟没断', status: 'open', ...over });
const using = (fn, film) => { const s = setup(film); try { return fn(s); } finally { s.cleanup(); } };

test('没有 flow 标记的作品不归它管', () => {
  const t = tempFilm(minimalFilm());
  try { assert.equal(flowStatus(t.dir), null); } finally { t.cleanup(); }
  // 新建的片子把标记删掉了：照老作品走，但看状态会写明
  const skipped = tempFilm(flowFilm({ flow: undefined }), { 'brief.md': BRIEF });
  try { assert.deepEqual(filmStatus(skipped.dir).diagnostics.filter(d => d.code === 'flow-skipped').map(d => d.level), ['warning']); } finally { skipped.cleanup(); }
});

test('没写清楚：动态预演和正式出片都挡，逐处点名；写好以后第一件事是出样张', () => {
  const s = setup(flowFilm({ docs: undefined, shots: [{ id: 'S1', in: 0, out: 48, purpose: '高级质感' }, { id: 'S2', in: 48, out: 72 }, { id: 'S3', in: 72, out: 96, purpose: '' }] }), {});
  try {
    const r = s.status();
    assert.match(r.blocks.draft.message, /brief\.md：没有这个文件[\s\S]*S1[\s\S]*S2 的说明：空着[\s\S]*S3 的说明：空着/);
    assert.match(r.blocks.final.message, /没写清楚；样张还没有给负责人看过/);
    assert.match(r.next, /^把 brief\.md/);
  } finally { s.cleanup(); }
  using(s2 => {
    assert.equal(s2.status().blocks.draft, null);
    assert.match(s2.status().next, /^出样张给负责人看：beiming film stills .*\n等的时候先做：出一版小样/);
  });
});

test('样张：没认可只挡正式出片；豁免只免这一步；打回以后要重出', () => using(s => {
  const stills = s.run('stills');
  assert.match(s.status().next, new RegExp(`把样张给负责人看（.*${stills}/contact\\.jpg）`));
  s.watch('animatic', s.run('animatic'));
  assert.equal(s.status().blocks.draft, null);
  assert.equal(s.status().blocks.final.message, '还不能正式出片：样张还没有给负责人看过');
  s.add({ gate: 'look', decision: 'reject', ...said('太暗'), issues: [{ id: 'H1', scope: 'film', problem: '太暗', priority: 'P1' }] });
  assert.match(s.status().blocks.final.message, /1 条毛病没有着落；负责人打回了样张/);
  assert.match(s.status().next, /负责人打回了样张（「太暗」），改好重出/);
  const waive = { gate: 'look', decision: 'waive', ...said('这部不用看样张'), at: '2026-12-02T09:00:00+08:00' };
  assert.doesNotMatch(s.status({ pending: [waive] }).blocks.final.message, /样张/);   // 命令里带的豁免一起算
  s.settle([{ id: 'H1', as: 'keep' }], said('就这样吧'));
  s.add({ gate: 'look', decision: 'waive', ...said('这部不用看样张') });
  assert.equal(s.status().blocks.final, null);
}));

test('小样：没有就先出，有了要有人看过；改过画幅的、镜头表对不上的不算；切点一变就作废', () => using(s => {
  s.look();
  assert.match(s.status().next, /^出一版小样/);
  s.run('build', { profile: { sizeOverride: true } });
  s.run('animatic', { expected: { fps: 24, shots: [{ id: 'S1', in: 0, out: 96 }] } });
  assert.match(s.status().next, /^出一版小样/);
  const id = s.run('build');
  assert.match(s.status().next, /^这一版小样没有人看过，另找一个没参与制作的代理看片：beiming film review watch/);
  s.watch('work', id);
  assert.equal(s.status().blocks.final, null);
  assert.match(s.status().next, /^正式出片：beiming film build .* --final$/);
  writeFileSync(s.file, JSON.stringify(flowFilm({ shots: [{ ...flowFilm().shots[0], out: 40 }, { ...flowFilm().shots[1], in: 40 }] })));
  assert.match(s.status().blocks.final.message, /小样还没有人看过/);
}));

test('换一份检出：out/ 不在，看过、处置过的照样放行', () => using(s => {
  s.look();
  s.watch('work', s.run('build'), [wrong('W1')]);
  s.settle([{ id: 'W1', as: 'not-a-problem', note: '鞋跟在下一镜断' }]);
  assert.equal(s.status({ outRoot: join(s.dir, '别的机器上没有的目录') }).blocks.final, null);
}));

test('毛病：没着落的挡住并列出编号和位置；参考意见不挡；处置完放行', () => using(s => {
  s.look();
  s.watch('work', s.run('build'), [wrong('W1'), wrong('W2', { priority: 'P2', certain: false })]);
  const b = s.status().blocks.final;
  assert.match(b.message, /1 条毛病没有着落\n {2}W1 {2}S2 第 60 帧 {2}鞋跟没断/);
  assert.doesNotMatch(b.message, /W2/);
  assert.match(b.hint, /beiming film build .*settle .* W1 --as fixed/);
  s.settle([{ id: 'W1', as: 'fixed', note: '重做了断口', run: s.run('build'), changed: 'picture' }]);
  assert.equal(s.status().blocks.final, null);
}));

test('负责人认可小样或成片：看片代理之前提的算过，之后再提的不算过；负责人自己提的始终要有着落', () => using(s => {
  s.look();
  const id = s.run('animatic');
  s.watch('animatic', id, [wrong('W1')]);
  s.add({ gate: 'animatic', decision: 'approve', ...said('可以，字再大一点'), reviewed: [{ path: `out/${id}/animatic.mp4`, sha256: sha('b'), kind: 'video' }], issues: [{ id: 'H1', scope: 'film', problem: '字再大一点', priority: 'P1' }] });
  assert.deepEqual(s.status().open.map(x => x.id), ['H1']);
  s.watch('animatic', id, [wrong('W2')]);
  assert.deepEqual(s.status().open.map(x => x.id), ['H1', 'W2']);
}));

test('两道都豁免就是直接出：没写说明也放行，看片代理提的不管，第二次照旧认一句备注', () => {
  const s = setup(flowFilm({ docs: undefined, shots: minimalFilm().shots }), {});
  try {
    for (const gate of ['look', 'animatic']) s.add({ gate, decision: 'waive', ...said('这部不用走流程，直接出') });
    assert.equal(s.status().blocks.draft, null);
    assert.equal(s.status().blocks.final, null);
    const f = s.final();
    assert.match(s.status().next, /^把成片给负责人看/);
    assert.match(s.status().blocks.final.message, /还没有任何结论/);
    s.add({ gate: 'final', decision: 'comment', reviewer: AGENT, summary: '字太小，重出', reviewed: f.reviewed });
    assert.equal(s.status().blocks.final, null);
  } finally { s.cleanup(); }
});

test('重出：上一版没人看过要先看片，助手的备注不算；看过一次以后切点再变也不用退回去出小样', () => using(s => {
  s.look();
  s.watch('work', s.run('build'));
  const f = s.final();
  s.add({ gate: 'final', decision: 'comment', reviewer: AGENT, summary: '我觉得可以', reviewed: f.reviewed });
  const b = s.status().blocks.final;
  assert.match(b.message, /正式版 .* 还没有人看过/);
  assert.match(b.hint, new RegExp(`review watch .* --run ${f.runId}`));
  assert.doesNotMatch(b.hint, /review note/);
  assert.equal(s.status({ profile: 'web-4k24' }).blocks.final, null);   // 换交付档位不是重出
  const line = () => flowLines(s.status()).at(-1).split(/\s+/).at(-1);
  assert.equal(line(), '这一版还没有人看过');
  s.watch('final', f);
  assert.equal(line(), '有人看过');
  assert.match(s.status().next, /^把成片给负责人看/);
  const later = s.run('animatic');
  assert.match(s.status().next, new RegExp(`^正式版 ${f.runId} 之后又出过小样（${later}）：作品改过的，先重出正式版：beiming film build .* --final；没改过，就把成片给负责人看.*--run ${f.runId}`));
  writeFileSync(s.file, JSON.stringify(flowFilm({ shots: [{ ...flowFilm().shots[0], out: 40 }, { ...flowFilm().shots[1], in: 40 }] })));
  assert.equal(s.status().blocks.final, null);
  s.add({ gate: 'final', decision: 'reject', ...said('字太小'), reviewed: f.reviewed, issues: [{ id: 'H1', scope: 'film', problem: '字太小', priority: 'P1' }] });
  assert.equal(line(), '负责人看过，要求修改');
}));

test('出了两个档位的正式版：每个档位各看各的、各给负责人看，出完片和看状态说的是同一句；内容一样的重出版接着算；改过以后都要重出', () => using(s => {
  s.look();
  s.watch('work', s.run('build'), [wrong('W1', { priority: 'P2', certain: false })]);
  const web = s.final(), master = s.final('master-1080p24'), lines = () => flowLines(s.status()).filter(x => x.includes('正式版')).map(x => x.trim().split(/ {2,}/).slice(1));
  assert.deepEqual(lines(), [[web.runId, 'web-1080p24', '这一版还没有人看过'], [master.runId, 'master-1080p24', '这一版还没有人看过']]);
  assert.match(s.status().next, new RegExp(`^正式版 ${web.runId}（web-1080p24）还没有人看过.*--run ${web.runId}`));
  s.watch('final', web);
  assert.deepEqual(lines().map(x => x[2]), ['有人看过', '这一版还没有人看过'], '联系表一样不算看过');
  assert.match(s.status().next, new RegExp(`--run ${master.runId}`));
  s.watch('final', master);
  const again = s.final('web-1080p24', { key: web.key }), approve = f => s.add({ gate: 'final', decision: 'approve', ...said('可以'), reviewed: f.reviewed });
  assert.deepEqual(lines()[0], [again.runId, 'web-1080p24', '有人看过']);
  assert.match(s.status().next, new RegExp(`^把成片给负责人看.*--run ${again.runId}`));
  approve(again);
  assert.match(s.status().next, new RegExp(`^把成片给负责人看.*--run ${master.runId}`));
  approve(master);
  assert.equal(s.status().next, null);
  const fix = id => s.settle([{ id, as: 'fixed', note: '改了', run: s.run('build'), changed: 'picture' }]);
  fix('W1');
  assert.equal(s.status().next, null, '负责人都认可了，顺手改一条参考意见，不用再出一遍');
  s.add({ gate: 'look', decision: 'reject', ...said('整体再亮一点'), issues: [{ id: 'H1', scope: 'film', problem: '整体再亮一点', priority: 'P1' }] });
  s.look();
  fix('H1');
  assert.deepEqual(lines().map(x => x[2]), ['之后又改过，要重出', '之后又改过，要重出'], '负责人的话，在哪一关说的都算');
  assert.match(s.status().next, /^正式出片：beiming film build \S+ --final$/);
  s.watch('final', s.final());
  assert.match(s.status().next, /^正式出片：beiming film build \S+ --final --profile master-1080p24$/);
}, flowFilm({ deliveries: ['web-1080p24', 'master-1080p24'] })));

test('两个档位只看过一个就改了：另一个那一版已经过时，不用补看，直接重出；看片次数各数各的', () => using(s => {
  s.look();
  s.watch('work', s.run('build'));
  const web = s.final(), master = 'master-1080p24', fix = id => s.settle([{ id, as: 'fixed', note: '改了', run: s.run('build'), changed: 'picture' }]);
  s.final(master);
  s.watch('final', web, [wrong('W1')]);
  fix('W1');
  s.watch('work', s.run('build'), [], [{ id: 'W1', ok: false }]);   // 中间拿工作版又看过一次，还没好
  fix('W1');
  assert.match(s.status().next, /^正式出片：\S+ film build \S+ --final$/);
  s.watch('final', s.final(), [], [{ id: 'W1', ok: true }]);
  assert.match(s.status().next, new RegExp(`^正式出片：.* --profile ${master}$`));
  assert.equal(s.status({ profile: master }).blocks.final, null, '照下一步敲不会被拒');
  s.watch('final', s.final(master), [wrong('W2')]);
  assert.match(s.status().blocks.final.message, /1 条毛病没有着落/, '网页档看过两次、母版档看过一次，没到上限');
  fix('W2');
  s.watch('final', s.final(), [], [{ id: 'W2', ok: false }]);
  assert.match(s.status().blocks.final.message, /正式版看了 3 次，还有 1 条毛病没确认改好，要负责人定/);
}, flowFilm({ deliveries: ['web-1080p24', 'master-1080p24'] })));

test('正式版没人看过，记一句「改了」不能让它过时、跳过看片直接重出：只有正式版上看出来的、负责人提的才算', () => {
  const two = flowFilm({ deliveries: ['web-1080p24', 'master-1080p24'] });
  const prepare = (s, issues) => {
    s.look();
    s.watch('work', s.run('build'), issues);
    const fix = id => s.settle([{ id, as: 'fixed', note: '改了', run: s.run('build'), changed: 'picture' }]);
    fix('W1');
    return { fix, web: s.final(), master: s.final('master-1080p24'), unseen: profile => /还没有人看过/.test(s.status({ profile }).blocks.final?.message) };
  };
  using(s => {
    const { fix, web, unseen } = prepare(s, [wrong('W1'), wrong('W2', { priority: 'P2', certain: false })]);
    for (const id of ['W2', 'W1']) { fix(id); assert.ok(unseen('web-1080p24') && unseen('master-1080p24'), `${id} 是小样上看出来的`); }
    s.watch('final', web, [wrong('W3', { priority: 'P2', certain: false })], [{ id: 'W1', ok: true }]);
    fix('W3');
    assert.ok(unseen('master-1080p24'), 'W3 是参考意见');
  }, two);
  using(s => {   // 小样上提的，正式版上再看还没好：和正式版上看出来的一样算，另一个档位那一版不用再看
    const { fix, web } = prepare(s, [wrong('W1')]);
    s.watch('final', web, [], [{ id: 'W1', ok: false }]);
    fix('W1');
    assert.equal(s.status({ profile: 'master-1080p24' }).blocks.final, null);
  }, two);
});

test('删了镜头才算改好的，镜头又加回来，毛病跟着回来', () => using(s => {
  s.watch('work', s.run('build'), [wrong('W1')]);
  const [one, two] = flowFilm().shots, write = shots => writeFileSync(s.file, JSON.stringify(flowFilm({ shots, events: [] })));
  write([{ ...one, out: 96 }]);
  s.settle([{ id: 'W1', as: 'fixed', note: '删了这一镜', run: s.run('build'), changed: 'shot-removed' }]);
  assert.equal(s.status().issues[0].state, 'verified');
  write([one, two]);
  assert.deepEqual(s.status().open.map(x => x.id), ['W1']);
}));

test('返修上限：正式版看满三次还有没确认改好的，交给负责人定；一句原话就放行', () => using(s => {
  s.look();
  s.watch('work', s.run('build'), [wrong('W1')]);
  for (let i = 0; i < 3; i++) {
    s.settle([{ id: 'W1', as: 'fixed', note: '又改了一次', run: s.run('build'), changed: 'picture' }]);
    assert.equal(s.status().blocks.final, null, `第 ${i + 1} 次`);
    const f = s.final();
    s.watch('final', f, [], [{ id: 'W1', ok: false }]);
  }
  assert.match(s.status().blocks.final.message, /正式版看了 3 次，还有 1 条毛病没确认改好，要负责人定\n {2}W1/);
  s.settle([{ id: 'W1', as: 'fixed', note: '再改', run: s.run('build'), changed: 'picture' }]);
  assert.match(s.status().blocks.final.message, /要负责人定/);
  s.settle([{ id: 'W1', as: 'keep' }], said('那条不改，出吧'));
  assert.equal(s.status().blocks.final, null);
}));

test('复看：改好了记成确认，没改好重新打开；只改了声音的不归看片代理判', () => {
  const rec = (record, i) => ({ name: `r${i}`, valid: true, record });
  const base = [
    { gate: 'animatic', decision: 'comment', watch: { kind: 'work', run: 'r', rechecks: [] }, issues: [wrong('W1'), wrong('W2'), { ...wrong('W3'), questions: [3] }] },
    { gate: 'animatic', decision: 'comment', settles: [{ id: 'W1', as: 'fixed', note: 'x' }, { id: 'W2', as: 'fixed', note: 'x' }, { id: 'W3', as: 'fixed', note: 'x', changed: 'sound' }] },
    { gate: 'final', decision: 'comment', watch: { kind: 'final', run: 'r2', rechecks: [{ id: 'W1', ok: true }, { id: 'W2', ok: false }] } },
  ];
  assert.deepEqual(issueLedger(base.map(rec)).map(x => x.state), ['verified', 'open', 'fixed']);
  // 助手自己备注里的条目、没编号的旧意见，不进台账
  assert.deepEqual(issueLedger([rec({ gate: 'final', decision: 'comment', issues: [wrong('W9')] }, 0), rec({ gate: 'final', decision: 'reject', issues: [{ frame: 1, problem: '旧意见', priority: 'P1' }] }, 1)]), []);
});

test('负责人的意见逐条接着编号；打回没逐条写的，记成一条整片的意见', () => {
  const had = [{ record: { issues: [{ id: 'H2' }, { id: 'W7' }] } }];
  assert.deepEqual(humanIssues(had, { decision: 'approve', issues: [{ frame: 3, problem: '太暗' }] }), [{ priority: 'P1', frame: 3, problem: '太暗', id: 'H3', source: 'human', status: 'open' }]);
  assert.deepEqual(humanIssues([], { decision: 'reject', quote: '不行' }).map(x => [x.id, x.scope, x.problem]), [['H1', 'film', '不行']]);
  assert.deepEqual(humanIssues([], { decision: 'approve', quote: '可以' }), []);
});

test('处置记录：没写理由、不改没有原话、助手替人说不改，都不收', () => {
  const film = flowFilm(), base = { schemaVersion: 1, film: film.id, gate: 'final', decision: 'comment', reviewer: AGENT, recordedBy: AGENT, at: '2026-12-01T10:00:00+08:00', summary: '处置' };
  const bad = extra => validateReview({ ...base, ...extra }, { film }).diagnostics.filter(d => d.level === 'error').map(d => d.code);
  assert.deepEqual(bad({ settles: [{ id: 'W1', as: 'not-a-problem', note: '画面是对的' }] }), []);
  assert.deepEqual(bad({ settles: [{ id: 'W1', as: 'not-a-problem' }] }), ['review-settles']);
  assert.deepEqual(bad({ settles: [{ id: 'W1', as: 'keep' }] }), ['review-ai-decision', 'review-quote-missing', 'review-source-missing']);
  assert.deepEqual(bad({ settles: [{ id: 'W1', as: 'keep' }], ...said('不改了') }), []);
});

test('目录带空格的命令加引号，中文不用加', () => {
  assert.equal(shellPath('films/我的片'), 'films/我的片');
  assert.equal(shellPath('films/my film'), '"films/my film"');
});

test('无效的记录不算数：写了一条不合格的看片记录，照样算没人看过', () => using(s => {
  s.look();
  writeReview(s.dir, { schemaVersion: 1, film: 'tfilm', gate: 'animatic', decision: 'comment', reviewer: AGENT, recordedBy: AGENT, at: '2026-12-02T10:00:00+08:00', summary: 'x', watch: { kind: 'work' } });
  assert.match(s.status().blocks.final.message, /小样还没有人看过/);
}));
