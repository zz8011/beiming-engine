// 终渲摘要、「重出终渲前上一版要有结论」与片型表（film stats）的契约测试（不渲染，秒级）：node --test tests/film/finals.test.mjs
//   终渲摘要：终渲出了成片，运行记录与机器 QA 结论的摘要写进 <作品>/review/runs/<run-id>.json，随作品提交（成片不提交）；
//   重出终渲：同一档位的上一版机器 QA 不是明确没过、却没有任何结论（用户认可 / 用户打回 / agent 的审片意见）时拒绝，退出码 4，不建运行目录；
//   片型表：只读，按路线与作品站分类汇总一个目录下全部作品的终渲、机器 QA 与审片记录。
// 出片本身要渲染，这里先占住作品锁，把 build 停在闸门之后、开运行目录之前：过了闸门的拿不到锁（退出码 5），被闸门拦下的是 4。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { ROOT, TEST_ROOT, runCli, makeWork, cleanupTestRoot } from './helpers.mjs';
import { FINALS_DIR, finalSummary, writeFinalSummary, readFinalSummaries } from '../../tools/film/lib/finals.mjs';
import { buildReview, writeReview } from '../../engine/production/review.js';
import { assertPreviousFinalReviewed } from '../../tools/film/lib/gates.mjs';
import { loadFilm } from '../../tools/film/lib/spec.mjs';

const works = [], tmpDirs = [];
after(() => { for (const w of works) w.cleanup(); for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); cleanupTestRoot(); });

const PROFILE = 'web-1080p24';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const work = () => { const w = makeWork('c'); works.push(w); return w; };
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const summaryFile = (w, id) => path.join(w.dir, FINALS_DIR, `${id}.json`);

// 一次终渲的运行目录与 run.json（内容够 review / qa / 摘要用）；qa = failed 时技术验收带一项没过的硬门
function fakeFinal(w, id, { qa = 'passed', profile = PROFILE } = {}) {
  const dir = path.join(w.dir, 'out', id);
  fs.mkdirSync(path.join(dir, 'qa'), { recursive: true });
  const files = { 'master.mp4': `master ${id}`, 'web.mp4': `web ${id}`, 'contact.jpg': `contact ${id}` };
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), body);
  const spec = readJson(path.join(w.dir, 'film.json'));
  const out = n => ({ path: `${w.rel}/out/${id}/${n}`, sha256: sha256(files[n]), kind: n.split('.')[0] });
  fs.writeFileSync(path.join(dir, 'qa', 'report.json'), `${JSON.stringify({ schemaVersion: 1, ok: qa === 'passed', input: { path: 'master.mp4', sha256: sha256(files['master.mp4']) }, checks: [] }, null, 2)}\n`);
  const run = {
    schemaVersion: 1, projectId: w.name, shotId: 'film', route: 'c', backend: 'canvas', title: spec.title, film: w.rel, runId: id, runDir: `${w.rel}/out/${id}`,
    job: 'build', kind: 'final', final: true, outcome: 'complete', status: qa === 'passed' ? 'passed' : 'failed',
    startedAt: '2026-12-21T02:00:00.000Z', finishedAt: '2026-12-21T02:03:20.000Z',
    sourceCommit: 'a'.repeat(40), dirty: false, argv: ['build', w.rel, '--final', '--out-root', '/Users/someone/elsewhere'], rerun: `node tools/film/cli.mjs build ${w.rel} --final --out-root /Users/someone/elsewhere`,
    actualDevice: 'TestGPU', actualGraphicsBackend: 'metal', actualEncoder: 'libx264', softwareFallback: false,
    profile: { id: profile, width: spec.output.width, height: spec.output.height, fps: spec.output.fps },
    expected: { frames: spec.output.frameCount },
    output: { ...out('master.mp4'), file: 'master.mp4', width: spec.output.width, height: spec.output.height, fps: spec.output.fps, frames: spec.output.frameCount },
    outputs: [out('master.mp4'), out('web.mp4'), out('contact.jpg')],
    technicalAcceptance: qa === 'passed'
      ? { status: 'passed', evidence: ['qa/report.json'], failed: [] }
      : { status: 'failed', evidence: ['qa/report.json'], failed: [{ id: 'texts.duration', value: 0.4, expected: 0.8 }, { id: 'delivery.loudness', value: -19, expected: -16 }] },
    creativeAcceptance: { status: 'not-reviewed', reviews: [] },
  };
  fs.writeFileSync(path.join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
  return { id, dir, run, masterSha: run.output.sha256 };
}

// 占住作品锁：本测试进程还活着，锁就有效
function holdLock(w) {
  const out = path.join(w.dir, 'out');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, '.lock'), JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), command: 'test', kind: 'test' }));
}
const final = (w, extra = []) => runCli(['build', w.rel, '--final', '--profile', PROFILE, ...extra, '--json']);
const assertPastGate = (r, what) => { assert.equal(r.code, 5, `${what}：应当过了闸门、停在作品锁（退出码 5），实际 ${r.code}：${r.json?.error?.message || r.stderr}`); assert.equal(r.json.error.code, 'busy.film-busy'); };
const assertBlocked = (r, id, what) => {
  assert.equal(r.code, 4, `${what}：应当被拦（退出码 4），实际 ${r.code}：${r.json?.error?.message || r.stderr}`);
  assert.equal(r.json.error.code, 'contract.previous-final-unreviewed');
  assert.ok(r.json.error.message.includes(id), `要点名是哪一版：${r.json.error.message}`);
};

test('finalSummary：终渲的运行记录 → 摘要（成片指纹、机器 QA 结论与没过的项、用时、出片设备），不带本机路径与命令行；不是终渲或没有成片时不出摘要', () => {
  const w = work();
  const bad = fakeFinal(w, '20261221-020000-abcdef12', { qa: 'failed' });
  const s = finalSummary(bad.run);
  assert.equal(s.schemaVersion, 1);
  assert.deepEqual([s.film, s.runId, s.route, s.profile], [w.name, bad.id, 'c', PROFILE]);
  assert.equal(s.output.sha256, bad.masterSha);
  assert.equal(s.output.file, 'master.mp4');
  assert.deepEqual(s.files.map(f => [f.file, f.kind]), [['master.mp4', 'master'], ['web.mp4', 'web'], ['contact.jpg', 'contact']]);
  assert.ok(s.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256)));
  assert.deepEqual(s.qa, { status: 'failed', failed: ['texts.duration', 'delivery.loudness'] });
  assert.equal(s.seconds, 200);
  assert.deepEqual([s.device, s.graphicsBackend, s.softwareFallback], ['TestGPU', 'metal', false]);
  const text = JSON.stringify(s);
  assert.ok(!text.includes('/Users/') && !text.includes('--out-root') && !text.includes(w.rel), `摘要随作品入库，不能带本机路径、仓库路径与命令行：${text}`);
  const good = fakeFinal(w, '20261221-020500-abcdef12');
  assert.deepEqual(finalSummary(good.run).qa, { status: 'passed', failed: [] });
  assert.equal(finalSummary({ ...good.run, status: 'accepted' }).qa.status, 'passed', '用户认可是在机器通过之上加的');
  assert.equal(finalSummary({ ...good.run, status: 'blocked' }).qa.status, 'blocked', 'QA 做完但运行记录不全、被降成 blocked 的不算通过');
  assert.equal(finalSummary({ ...bad.run, final: false, kind: 'preview' }), null, '工作版不出摘要');
  assert.equal(finalSummary({ ...bad.run, output: null }), null, '没出成片（中途失败、--to 提前停）不出摘要');
});

test('终渲摘要写在 <作品>/review/runs/<run-id>.json：git 跟踪它、不跟踪成片；审片记录的读取与闸门状态不受影响', () => {
  const w = work();
  const a = fakeFinal(w, '20261221-030000-abcdef12'), b = fakeFinal(w, '20261221-020000-abcdef12', { qa: 'failed' });
  assert.equal(FINALS_DIR, 'review/runs');
  const wa = writeFinalSummary(w.dir, a.run), wb = writeFinalSummary(w.dir, b.run);
  assert.equal(wa.path, summaryFile(w, a.id));
  assert.deepEqual(readJson(wb.path), finalSummary(b.run));
  assert.equal(writeFinalSummary(w.dir, { ...a.run, final: false }), null);
  assert.deepEqual(readFinalSummaries(w.dir).map(x => x.summary.runId), [b.id, a.id], '按 run-id 从旧到新');
  // 同一次运行重写即覆盖（film qa 补跑后结论以最新为准），不多出文件
  writeFinalSummary(w.dir, { ...a.run, technicalAcceptance: { status: 'failed', failed: [{ id: 'texts.duration' }] } });
  assert.deepEqual(fs.readdirSync(path.join(w.dir, FINALS_DIR)).sort(), [`${b.id}.json`, `${a.id}.json`]);
  assert.equal(readFinalSummaries(w.dir).at(-1).summary.qa.status, 'failed');
  // 手改坏的摘要（不是 JSON、缺字段、文件条目没有指纹）不算数，也不让读取的一方出错
  const bad = (name, body) => fs.writeFileSync(path.join(w.dir, FINALS_DIR, name), typeof body === 'string' ? body : JSON.stringify(body));
  bad('20261231-000000-aaaaaaa1.json', '{ 不是 JSON');
  bad('20261231-000000-aaaaaaa2.json', { runId: '20261231-000000-aaaaaaa2' });
  bad('20261231-000000-aaaaaaa3.json', { runId: '20261231-000000-aaaaaaa3', profile: PROFILE, qa: { status: 'passed' }, files: [null, { file: 'master.mp4' }] });
  assert.deepEqual(readFinalSummaries(w.dir).map(x => x.summary.runId), [b.id, a.id]);
  for (const n of ['aaaaaaa1', 'aaaaaaa2', 'aaaaaaa3']) fs.rmSync(path.join(w.dir, FINALS_DIR, `20261231-000000-${n}.json`));
  const ignored = p => spawnSync('git', ['check-ignore', '-q', p], { cwd: ROOT }).status;
  if (ignored('films/du/out/x/master.mp4') !== 128) {   // 128 = 不是 git 检出
    assert.equal(ignored(`films/du/${FINALS_DIR}/${a.id}.json`), 1, '摘要不该被 .gitignore 忽略（要随作品提交）');
    assert.equal(ignored(`films/du/out/${a.id}/master.mp4`), 0, '成片不入库');
  }
  const st = runCli(['status', w.rel, '--json']);
  assert.equal(st.code, 0, st.stderr);
  assert.deepEqual(st.json.data.invalidRecords, []);
  assert.deepEqual(st.json.warnings, [], 'review/runs/ 不该被当成不合格的审片记录');
  assert.equal(st.json.data.gates.final.state, 'missing');
});

test('重出终渲：同一档位的上一版机器 QA 通过却没有结论 → 退出码 4，点名哪一版与补记录的命令，不建运行目录；工作版不受影响', () => {
  const w = work();
  holdLock(w);
  assertPastGate(final(w), '还没有终渲过');
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');
  writeFinalSummary(w.dir, v1.run);
  const before = fs.readdirSync(path.join(w.dir, 'out')).sort();
  const r = final(w);
  assertBlocked(r, v1.id, '上一版没有结论');
  assert.match(r.json.error.hint, new RegExp(`review note final ${w.rel} --run ${v1.id}`), `提示要给出能照抄的命令：${r.json.error.hint}`);
  assert.match(r.json.error.hint, /review (approve\|)?reject/);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'out')).sort(), before, '被拦时不建运行目录');
  assertBlocked(final(w, ['--delivery-mode', 'automatic']), v1.id, '显式 automatic 同样拦');
  assertPastGate(runCli(['build', w.rel, '--profile', PROFILE, '--json']), '工作版（不加 --final）');
  assertPastGate(runCli(['animatic', w.rel, '--json']), '动态预演');
});

test('重出终渲：上一版机器 QA 没给出结论（not-run）或运行记录不全（blocked）：出片程序写出的摘要读得回来，和没过一样不要求结论，作品不会卡死', () => {
  for (const state of ['not-run', 'blocked']) {
    const w = work();
    holdLock(w);
    const f = fakeFinal(w, '20261221-020000-abcdef12');
    const run = { ...f.run, ...(state === 'not-run' ? { status: 'blocked', technicalAcceptance: { status: 'not-run', evidence: [], failed: [] } } : { status: 'blocked' }) };
    fs.writeFileSync(path.join(f.dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
    assert.equal(writeFinalSummary(w.dir, run).summary.qa.status, state, '出片程序写出的就是这个结论');
    assert.deepEqual(readFinalSummaries(w.dir).errors, [], `出片程序自己写出的摘要（${state}）不能被当成坏数据`);
    assertPastGate(final(w), `上一版 ${state}`);
    const st = runCli(['status', w.rel]);
    assert.match(st.stdout, new RegExp(`机器 QA ${state} · 重出前不需要另记结论`), st.stdout);
  }
});

test('重出终渲：上一版有了结论就放行——agent 的审片意见、用户打回（问题条目记到帧与层）、用户认可，任一种都算', () => {
  // agent 的审片意见
  const w1 = work();
  holdLock(w1);
  const a = fakeFinal(w1, '20261221-020000-abcdef12');
  writeFinalSummary(w1.dir, a.run);
  assertBlocked(final(w1), a.id, '还没有结论');
  const unbound = runCli(['review', 'note', 'look', w1.rel, '--note', '代理检查：风格帧没问题', '--json']);
  assert.equal(unbound.code, 0, unbound.stderr);
  assertBlocked(final(w1), a.id, '别的闸的记录不算这一版的结论');
  const note = runCli(['review', 'note', 'final', w1.rel, '--run', a.id, '--note', '代理检查未通过：片尾片名停留不足，重出', '--json']);
  assert.equal(note.code, 0, note.stderr);
  assert.ok(readJson(path.join(ROOT, note.json.data.record)).reviewed.some(x => x.sha256 === a.masterSha), '审片意见要绑定到这一版成片');
  assertPastGate(final(w1), 'agent 记了审片意见');

  // 用户打回：原话、出处、问题条目（帧、镜头、层、优先级）、下次必须改什么
  const w2 = work();
  holdLock(w2);
  const b = fakeFinal(w2, '20261221-020000-abcdef12');
  writeFinalSummary(w2.dir, b.run);
  const issues = path.join(w2.real, 'issues.json');
  fs.writeFileSync(issues, JSON.stringify([{ frames: [0, 2], shot: 'S1', layer: 'text', dimension: 'avText', problem: '片名还没看清片子就结束了', fix: '片名写完后至少停 20 帧', priority: 'P1' }]));
  const rej = runCli(['review', 'reject', 'final', w2.rel, '--run', b.id, '--quote', '结尾太赶了，片名还没看清就没了', '--source', '测试会话第 5 条', '--reviewer', '测试用户', '--issues-file', issues, '--must-change', '片名写完后多停一会儿', '--json']);
  assert.equal(rej.code, 0, rej.stderr);
  const rec = readJson(path.join(ROOT, rej.json.data.record));
  assert.deepEqual([rec.decision, rec.reviewer.kind, rec.quote, rec.source.ref], ['reject', 'human', '结尾太赶了，片名还没看清就没了', '测试会话第 5 条']);
  assert.deepEqual([rec.issues[0].layer, rec.issues[0].shot, rec.issues[0].frames], ['text', 'S1', [0, 2]]);
  assert.equal(rec.mustChange, '片名写完后多停一会儿');
  assert.ok(rec.reviewed.some(x => x.sha256 === b.masterSha));
  assertPastGate(final(w2), '用户打回已记下');

  // 用户认可
  const w3 = work();
  holdLock(w3);
  const c = fakeFinal(w3, '20261221-020000-abcdef12');
  writeFinalSummary(w3.dir, c.run);
  const ok = runCli(['review', 'approve', 'final', w3.rel, '--run', c.id, '--quote', '可以，就这版', '--source', '测试会话第 6 条', '--reviewer', '测试用户', '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  assertPastGate(final(w3), '用户认可已记下');
});

test('重出终渲：上一版机器 QA 没过、换了交付档位、规则生效之前的旧终渲（没有摘要）都不拦；只看同一档位最近的一版', () => {
  const w = work();
  holdLock(w);
  // 规则生效之前的旧终渲：有运行目录、没有摘要
  fakeFinal(w, '20261101-020000-abcdef12');
  assertPastGate(final(w), '旧终渲没有摘要');
  // 机器 QA 没过的上一版：原因已经在 QA 报告里
  const failed = fakeFinal(w, '20261221-020000-abcdef12', { qa: 'failed' });
  writeFinalSummary(w.dir, failed.run);
  assertPastGate(final(w), '上一版机器 QA 没过');
  // 更早的一版 QA 通过但没结论：只看最近的一版
  const older = fakeFinal(w, '20261220-020000-abcdef12');
  writeFinalSummary(w.dir, older.run);
  assertPastGate(final(w), '更早的版本不追究');
  // 换交付档位出片不是重做
  const latest = fakeFinal(w, '20261222-020000-abcdef12');
  writeFinalSummary(w.dir, latest.run);
  assertBlocked(final(w), latest.id, '同一档位的上一版没有结论');
  const fj = path.join(w.dir, 'film.json');
  const spec = readJson(fj);
  spec.deliveries = [PROFILE, 'vertical-1080x1920-30'];
  fs.writeFileSync(fj, `${JSON.stringify(spec, null, 2)}\n`);
  assertPastGate(runCli(['build', w.rel, '--final', '--profile', 'vertical-1080x1920-30', '--json']), '另一个交付档位');
});

test('放行的依据（写进新一版 run.json 的 gates.previousFinal）：上一版是哪次运行、它的机器 QA 结论、算作结论的审片记录', async () => {
  const w = work();
  const film = () => loadFilm(w.dir);
  assert.equal(await assertPreviousFinalReviewed(film(), PROFILE), null, '没有终渲过');
  const failed = fakeFinal(w, '20261220-020000-abcdef12', { qa: 'failed' });
  writeFinalSummary(w.dir, failed.run);
  assert.deepEqual(await assertPreviousFinalReviewed(film(), PROFILE), { runId: failed.id, qa: 'failed', reviews: [] });
  const passed = fakeFinal(w, '20261221-020000-abcdef12');
  writeFinalSummary(w.dir, passed.run);
  await assert.rejects(() => assertPreviousFinalReviewed(film(), PROFILE), e => e.exitCode === 4 && e.short === 'previous-final-unreviewed' && e.message.includes(passed.id));
  const note = runCli(['review', 'note', 'final', w.rel, '--run', passed.id, '--note', '代理检查通过', '--json']);
  assert.equal(note.code, 0, note.stderr);
  assert.deepEqual(await assertPreviousFinalReviewed(film(), PROFILE), { runId: passed.id, qa: 'passed', reviews: [`review/${path.basename(note.json.data.record)}`] });
  assert.equal(await assertPreviousFinalReviewed(film(), 'vertical-1080x1920-30'), null, '别的档位没有上一版');
});

test('换一份检出重出终渲（有摘要、没有那次的运行目录）：照样拦；review 按摘要里的成片指纹补记录后放行', () => {
  const w = work();
  holdLock(w);
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');
  writeFinalSummary(w.dir, v1.run);
  fs.rmSync(v1.dir, { recursive: true, force: true });
  assertBlocked(final(w), v1.id, '运行目录不在这份检出里');
  // 状态命令读得到入库的摘要：上一版是哪次、缺结论；下一步是先记结论，不是直接终渲
  const st = runCli(['status', w.rel, '--json']);
  assert.equal(st.code, 0, st.stderr);
  assert.deepEqual(st.json.data.previousFinal, { runId: v1.id, profile: PROFILE, qa: 'passed', reviews: [], blocked: true });
  assert.ok(st.json.data.next.includes(v1.id) && !st.json.data.next.startsWith('终渲'), st.json.data.next);
  assert.match(runCli(['status', w.rel]).stdout, new RegExp(`入库的终渲摘要.*${v1.id}.*还没有结论`));
  const rej = runCli(['review', 'reject', 'final', w.rel, '--run', v1.id, '--quote', '颜色太灰了，重出一版', '--source', '测试会话第 7 条', '--reviewer', '测试用户', '--json']);
  assert.equal(rej.code, 0, rej.stderr);
  assert.ok(readJson(path.join(ROOT, rej.json.data.record)).reviewed.some(x => x.sha256 === v1.masterSha), '按摘要里的成片指纹绑定');
  assert.ok(rej.json.warnings.some(x => x.code === 'run-not-local'), '要说明 run.json 没有回写');
  assert.match(rej.json.warnings.find(x => x.code === 'reject-unlocated').message, /--must-change/, '只有原话的打回：提醒没有定位到层，也没写下次必须改什么');
  assert.ok(!fs.existsSync(v1.dir), '不该为了补记录凭空建运行目录');
  assertPastGate(final(w), '补了打回记录');
  const st2 = runCli(['status', w.rel, '--json']).json.data;
  assert.deepEqual([st2.previousFinal.blocked, st2.previousFinal.reviews.length], [false, 1]);
  // 认可同样按摘要绑定；那次的 run.json 不在本机，标不成 accepted，要如实说
  const ok = runCli(['review', 'approve', 'final', w.rel, '--run', v1.id, '--quote', '这一版可以了', '--source', '测试会话第 9 条', '--reviewer', '测试用户', '--json']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.data.accepted, null);
  assert.ok(ok.json.warnings.some(x => x.code === 'run-not-local' && /accepted/.test(x.message)), '要说明那次运行没有标成 accepted');
  // 写明了 --run 却没有这一版（多半是抄错了版号）：与 approve / reject 一样拒绝，不留下一条绑不上、又改不了的记录
  const recordsBefore = fs.readdirSync(path.join(w.dir, 'review')).sort();
  const typo = runCli(['review', 'note', 'final', w.rel, '--run', '20261223-020000-abcdef12', '--note', '没有这一版', '--json']);
  assert.equal(typo.code, 2, typo.stderr);
  assert.equal(typo.json.error.code, 'usage.run-unknown');
  assert.match(typo.json.error.hint, /最近一版/, '说清去掉 --run 会记到哪一版');
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'review')).sort(), recordsBefore, '不写记录');
});

test('用户的认可与打回不默认记到本机没有的那一版：最近一版只有入库的摘要时，不带 --run 退出码 2、点名那一版、不写记录；写明 --run 才记；agent 的 note 照旧取最近一版', () => {
  const w = work();
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');   // 本机留着运行目录的旧版
  writeFinalSummary(w.dir, v1.run);
  const v2 = fakeFinal(w, '20261222-020000-abcdef12');   // 另一份检出出的新版：这里只有入库的摘要
  writeFinalSummary(w.dir, v2.run);
  fs.rmSync(v2.dir, { recursive: true, force: true });
  const recordsNow = () => fs.readdirSync(path.join(w.dir, 'review')).filter(n => n.endsWith('.json')).sort();
  const before = recordsNow();
  const said = ['--quote', '可以，就这版', '--source', '测试会话第 10 条', '--reviewer', '测试用户', '--json'];
  for (const action of ['approve', 'reject']) {
    const r = runCli(['review', action, 'final', w.rel, ...said]);
    assert.equal(r.code, 2, `${action} 不带 --run 应当被拒绝，实际 ${r.code}：${r.json?.error?.message || r.stderr}`);
    assert.ok(r.json.error.message.includes(v2.id), `要点名是哪一版：${r.json.error.message}`);
    assert.ok(`${r.json.error.hint}`.includes(`--run ${v2.id}`), `要给出写法：${r.json.error.hint}`);
  }
  assert.deepEqual(recordsNow(), before, '被拒绝时不写记录');
  const ok = runCli(['review', 'approve', 'final', w.rel, '--run', v1.id, ...said]);
  assert.equal(ok.code, 0, ok.stderr);
  const rec = readJson(path.join(ROOT, ok.json.data.record));
  assert.deepEqual([rec.reviewed.some(x => x.sha256 === v1.masterSha), rec.reviewed.some(x => x.sha256 === v2.masterSha)], [true, false], '记到写明的那一版');
  const note = runCli(['review', 'note', 'final', w.rel, '--note', '重出原因：换了字体', '--json']);
  assert.equal(note.code, 0, note.stderr);
  assert.ok(readJson(path.join(ROOT, note.json.data.record)).reviewed.some(x => x.sha256 === v2.masterSha), 'agent 的审片意见不带 --run 时取最近一版（按摘要绑定）');
});

test('film qa 补跑改了结论：摘要跟着更新，上一版变成机器 QA 没过后不再要结论', () => {
  const w = work();
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');
  writeFinalSummary(w.dir, v1.run);
  fs.mkdirSync(path.join(v1.dir, 'work'), { recursive: true });
  fs.writeFileSync(path.join(v1.dir, 'work', 'geometry.json'), `${JSON.stringify({ format: 'beiming.qa.geometry/1', props: [{ name: 'crate' }] })}\n`);
  const qa = runCli(['qa', w.rel, '--run', v1.id, '--json']);
  assert.equal(qa.code, 4, qa.stderr);
  assert.equal(readJson(summaryFile(w, v1.id)).qa.status, 'failed', '补跑没过：摘要要跟着改');
  assert.ok(qa.json.outputs.some(o => o.kind === 'final-summary'), '信封要列出更新了的摘要');
  holdLock(w);
  assertPastGate(final(w), '上一版补跑后机器 QA 没过');
});

test('film qa 审不了的终渲（母版或生效描述不见了）：提示重新出片的命令带 --final', async () => {
  const w = work();
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');
  const hint = () => { const r = runCli(['qa', w.rel, '--run', v1.id, '--json']); assert.equal(r.code, 4, r.stderr); return [r.json.error.code, r.json.error.hint]; };
  fs.writeFileSync(path.join(v1.dir, 'run.json'), JSON.stringify({ ...v1.run, filmEffective: { path: `${w.rel}/out/${v1.id}/film.effective.json` } }));
  assert.deepEqual(hint(), ['contract.qa-effective-missing', `重新出片：beiming film build ${w.rel} --final`]);
  await fsRetryRm(path.join(v1.dir, 'master.mp4'));
  assert.deepEqual(hint(), ['contract.qa-no-master', `重新出片：beiming film build ${w.rel} --final`]);
  fs.writeFileSync(path.join(v1.dir, 'run.json'), JSON.stringify({ ...v1.run, profile: { id: 'uhd-2160p24' } }));
  const specFile = path.join(w.dir, 'film.json');
  fs.writeFileSync(specFile, JSON.stringify({ ...readJson(specFile), deliveries: [PROFILE, 'uhd-2160p24'] }));
  assert.deepEqual(hint(), ['contract.qa-no-master', `重新出片：beiming film build ${w.rel} --final --profile uhd-2160p24`], '换过档位的要带上，不然照敲出来是另一种规格');
});

test('review --issues-file：问题条目按 issue.schema 校验，不合格不写记录；缺原话、署名是 agent 的打回照旧拒绝', () => {
  const w = work();
  const v1 = fakeFinal(w, '20261221-020000-abcdef12');
  const reviewDir = path.join(w.dir, 'review');
  const count = () => (fs.existsSync(reviewDir) ? fs.readdirSync(reviewDir).filter(n => n.endsWith('.json')).length : 0);
  const base = ['review', 'reject', 'final', w.rel, '--run', v1.id, '--source', '测试会话第 8 条'];
  const f = path.join(w.real, 'issues.json');
  const withIssues = body => { fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body)); return runCli([...base, '--quote', '这里不对', '--reviewer', '测试用户', '--issues-file', f, '--json']); };
  const badLayer = withIssues([{ frame: 1, layer: '氛围', problem: '太灰', priority: 'P1' }]);
  assert.equal(badLayer.code, 4, badLayer.stderr);
  assert.match(badLayer.json.error.message, /layer/);
  // 文件内容不对是内容不合格（退出码 4，与 film.js review --issues-file 同一口径）；文件不存在是用法错误
  for (const [body, what] of [['{ 不是 JSON', '不是 JSON'], [{ layer: 'text' }, '不是数组'], [[], '空数组']]) {
    const bad = withIssues(body);
    assert.equal(bad.code, 4, `${what}：${bad.stderr}`);
    assert.equal(bad.json.error.code, 'contract.issues-invalid', what);
  }
  assert.equal(runCli([...base, '--quote', '这里不对', '--reviewer', '测试用户', '--issues-file', path.join(w.real, 'nope.json'), '--json']).code, 2, '文件不存在');
  assert.equal(runCli([...base, '--reviewer', '测试用户', '--json']).code, 2, '没有原话');
  assert.equal(runCli(['review', 'approve', 'final', w.rel, '--run', v1.id, '--quote', '可以', '--source', '测试会话第 8 条', '--reviewer', '测试用户', '--must-change', '片尾加长', '--json']).code, 2, '--must-change 不用于 approve');
  const agent = runCli([...base, '--quote', '这里不对', '--reviewer', 'agent', '--json']);
  assert.equal(agent.code, 4, 'agent 不能替人打回');
  assert.equal(count(), 0, '不合格的都没有写记录');
  // 没有问题条目的打回照样能记，但要提醒没有定位到层
  const plain = runCli([...base, '--quote', '这里不对', '--reviewer', '测试用户', '--json']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.ok(plain.json.warnings.some(x => x.code === 'reject-unlocated'), '没有 --issues-file 的打回要提醒：片型表里算「没定位到层」');
  // note 也能带问题条目与「下次必须改什么」；带 BOM 的文件（Windows 记事本存的）照读
  fs.writeFileSync(f, `\uFEFF${JSON.stringify([{ frame: 1, layer: 'lighting', problem: '主体压在暗部', priority: 'P2' }])}`);
  const note = runCli(['review', 'note', 'final', w.rel, '--run', v1.id, '--note', '代理检查未通过', '--issues-file', f, '--must-change', '主体提亮一档', '--json']);
  assert.equal(note.code, 0, note.stderr);
  assert.deepEqual(note.json.warnings, []);
  const noted = readJson(path.join(ROOT, note.json.data.record));
  assert.deepEqual([noted.issues[0].layer, noted.mustChange, noted.decision], ['lighting', '主体提亮一档', 'comment']);
  // 指了运行却没绑上（那一版机器 QA 没过，不能拿来审）：意见照记，但提醒它不算那一版的结论
  const failed = fakeFinal(w, '20261222-020000-abcdef12', { qa: 'failed' });
  writeFinalSummary(w.dir, failed.run);
  const loose = runCli(['review', 'note', 'final', w.rel, '--run', failed.id, '--note', '代理检查未通过', '--json']);
  assert.equal(loose.code, 0, loose.stderr);
  assert.ok(loose.json.warnings.some(x => x.code === 'note-unbound'), JSON.stringify(loose.json.warnings));
  assert.deepEqual(readJson(path.join(ROOT, loose.json.data.record)).reviewed ?? [], []);
});

// ───────────────────────── 片型表 ─────────────────────────

// 一个放作品的目录：甲（路线 a，分类「手绘与水墨」）终渲三版，第一版机器 QA 通过却被打回、第三版被认可；乙（路线 a，没有分类）只有 agent 的审片意见；
// 丙（路线 c，分类「平面与信息图」）终渲一版、没人看过；另有一个不是作品的目录
function statsFixture() {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TEST_ROOT, 'stats-'));
  tmpDirs.push(root);
  const film = (name, route, title) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'film.json'), `${JSON.stringify({ schemaVersion: 1, id: name, title, route, output: { fps: 24, frameCount: 48 }, shots: [{ id: 'S1', in: 0, out: 48 }] }, null, 2)}\n`);
    return { dir, view: { id: name, output: { fps: 24, frameCount: 48 }, shots: [{ id: 'S1', in: 0, out: 48 }], events: [], style: null } };
  };
  const run = (name, id, qa) => ({
    schemaVersion: 1, projectId: name, runId: id, route: 'a', job: 'build', kind: 'final', final: true, status: qa, startedAt: '2026-12-20T02:00:00.000Z', finishedAt: '2026-12-20T02:01:00.000Z',
    profile: { id: PROFILE }, output: { path: `out/${id}/master.mp4`, sha256: sha256(`${name} ${id}`), width: 1920, height: 1080, fps: 24, frames: 48 },
    outputs: [{ path: `out/${id}/master.mp4`, sha256: sha256(`${name} ${id}`), kind: 'master' }],
    technicalAcceptance: { status: qa, failed: qa === 'failed' ? [{ id: 'texts.duration' }] : [] },
  });
  const review = (f, input, at) => writeReview(f.dir, buildReview({ film: f.view, pathBase: f.dir, recordedBy: { kind: 'ai', name: 'agent' }, ...input }, { now: new Date(at) }));
  const human = (quote, at) => ({ reviewer: { kind: 'human', name: '测试用户' }, quote, source: { kind: 'session', ref: '测试会话', at } });
  const seen = (name, id) => [{ path: `out/${id}/master.mp4`, sha256: sha256(`${name} ${id}`), kind: 'video' }];

  const jia = film('jia', 'a', '甲');
  const ids = ['20261220-020000-abcdef12', '20261221-020000-abcdef12', '20261222-020000-abcdef12'];
  for (const [id, qa] of [[ids[0], 'passed'], [ids[1], 'failed'], [ids[2], 'passed']]) writeFinalSummary(jia.dir, run('jia', id, qa));
  review(jia, { gate: 'look', decision: 'reject', ...human('整体太灰', '2026-12-19T10:00:00+08:00'), mustChange: '提亮' }, '2026-12-19T10:01:00+08:00');
  review(jia, {
    gate: 'final', decision: 'reject', ...human('结尾太赶了', '2026-12-20T12:00:00+08:00'), reviewed: seen('jia', ids[0]), mustChange: '片名多停一会儿',
    issues: [{ frame: 40, layer: 'text', problem: '片名停留不足', priority: 'P1' }, { frames: [0, 12], layer: 'lighting', problem: '开场主体太暗', priority: 'P2' }, { frame: 20, layer: 'lighting', problem: '逆光过曝', priority: 'P2' }],
  }, '2026-12-20T12:01:00+08:00');
  review(jia, { gate: 'final', decision: 'approve', ...human('可以，就这版', '2026-12-22T12:00:00+08:00'), reviewed: seen('jia', ids[2]) }, '2026-12-22T12:01:00+08:00');

  const yi = film('yi', 'a', '乙');
  review(yi, { gate: 'final', decision: 'comment', reviewer: { kind: 'ai', name: 'agent' }, summary: '代理检查通过' }, '2026-12-21T09:00:00+08:00');

  const bing = film('bing', 'c', '丙');
  writeFinalSummary(bing.dir, { ...run('bing', ids[0], 'passed'), route: 'c' });

  fs.mkdirSync(path.join(root, 'notes'));
  fs.writeFileSync(path.join(root, 'notes', 'readme.txt'), '不是作品');
  const meta = path.join(root, 'meta.json');
  fs.writeFileSync(meta, JSON.stringify({ families: [{ key: 'paint', title: '手绘与水墨' }, { key: 'graphic', title: '平面与信息图' }], works: { jia: { family: 'paint' }, bing: { family: 'graphic' } } }));
  return { root, meta, ids, jia, review, human, seen };
}

test('打回之后照意见改镜头再重出：打回照样算上一版的结论，片型表不会倒回更早的认可；--issues-file 的相对路径按敲命令时所在的目录算', () => {
  const w = work();
  holdLock(w);
  const [v1, v2] = ['20261221-020000-abcdef12', '20261222-020000-abcdef12'].map(id => fakeFinal(w, id));
  for (const v of [v1, v2]) writeFinalSummary(w.dir, v.run);
  const said = (quote, n) => ['--quote', quote, '--source', `测试会话第 ${n} 条`, '--reviewer', '测试用户', '--json'];
  const ok = runCli(['review', 'approve', 'final', w.rel, '--run', v1.id, ...said('可以，就这版', 11)]);
  assert.equal(ok.code, 0, ok.stderr);
  const cwd = fs.mkdtempSync(path.join(TEST_ROOT, 'issues-'));
  tmpDirs.push(cwd);
  fs.writeFileSync(path.join(cwd, 'issues.json'), JSON.stringify([{ frame: 40, shot: 'S1', layer: 'edit', problem: '开头停太久', priority: 'P1' }]));
  const rej = runCli(['review', 'reject', 'final', w.rel, '--run', v2.id, '--issues-file', 'issues.json', '--must-change', '开头缩短', ...said('这版不行，开头太拖', 12)], { env: { BEIMING_CWD: cwd } });
  assert.equal(rej.code, 0, rej.json?.error?.message || rej.stderr);
  assert.match(runCli(['status', w.rel, '--json']).json.data.next, /打回.*build .* --final/, '刚打回：下一步是改完重出，不是请用户认可');
  const file = path.join(w.dir, 'film.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"S1"', '"S9"'));
  assertPastGate(final(w), '上一版已经打回，改了镜头名不该变成没有结论');
  const row = runCli(['stats', path.dirname(w.real), '--json']).json.data.films.find(f => f.id === w.name);
  assert.deepEqual([row.approved, row.rejects, row.invalidReviews, row.rejectLayers], [false, 1, 0, { edit: 1 }]);
});

test('film stats：按路线与作品站分类汇总——作品数、终渲版数、机器 QA 通过版数、用户认可部数、打回条数与集中的层、机器 QA 通过却被打回的清单；没有分类的作品点名', () => {
  const { root, meta, ids } = statsFixture();
  const r = runCli(['stats', root, '--meta', meta, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.command, 'film stats');
  const d = r.json.data;
  assert.deepEqual(d.totals, { films: 3, finals: 4, finalsQaPassed: 3, filmsWithReviews: 2, reviews: 4, watches: 0, settles: 0, invalidReviews: 0, approvedFilms: 1, rejects: 2, unlocatedRejects: 1 });
  assert.deepEqual(d.types.map(t => t.route), ['a', 'c']);
  const [a, c] = d.types;
  assert.match(a.brand, /北冥风格路线/);
  assert.deepEqual([a.films, a.finals, a.finalsQaPassed, a.approvedFilms, a.rejects], [2, 3, 2, 1, 2]);
  assert.deepEqual(a.rejectLayers, { lighting: 2, text: 1 }, '打回集中在哪几层：多的在前');
  assert.deepEqual(Object.keys(a.rejectLayers), ['lighting', 'text']);
  // 片型 = 路线 + 分类：路线那一行是小计，路线下每个分类各给同样的六个数
  assert.deepEqual(a.families, [
    { key: 'paint', title: '手绘与水墨', films: ['jia'], finals: 3, finalsQaPassed: 2, approvedFilms: 1, rejects: 2, unlocatedRejects: 1, rejectLayers: { lighting: 2, text: 1 } },
    { key: null, title: '未分类', films: ['yi'], finals: 0, finalsQaPassed: 0, approvedFilms: 0, rejects: 0, unlocatedRejects: 0, rejectLayers: {} },
  ]);
  assert.deepEqual([c.films, c.finals, c.finalsQaPassed, c.approvedFilms, c.rejects], [1, 1, 1, 0, 0]);
  assert.deepEqual(c.families, [{ key: 'graphic', title: '平面与信息图', films: ['bing'], finals: 1, finalsQaPassed: 1, approvedFilms: 0, rejects: 0, unlocatedRejects: 0, rejectLayers: {} }]);
  assert.equal(d.passedButRejected.length, 1);
  assert.deepEqual([d.passedButRejected[0].film, d.passedButRejected[0].runId, d.passedButRejected[0].quote, d.passedButRejected[0].layers], ['jia', ids[0], '结尾太赶了', ['text', 'lighting']]);
  assert.match(d.passedButRejected[0].record, /^review\/final-\d{4}-\d{2}-\d{2}\.json$/);
  assert.deepEqual(d.unclassified, ['yi']);
  assert.deepEqual(d.films.map(f => f.id), ['bing', 'jia', 'yi']);
  // 给人看的版本：同样的数字，没有分类的点名
  const h = runCli(['stats', root, '--meta', meta]);
  assert.equal(h.code, 0, h.stderr);
  for (const s of ['3 部作品', '终渲 4 版', '未分类', 'yi', '手绘与水墨', '结尾太赶了', ids[0], '灯光（lighting）2', '没有定位到层',
    '手绘与水墨：作品 1 部（jia）· 终渲 3 版 · 机器 QA 通过 2 版 · 用户认可 1 部 · 打回 2 条', '未分类：作品 1 部（yi）· 终渲 0 版 · 机器 QA 通过 0 版 · 用户认可 0 部 · 打回 0 条']) assert.ok(h.stdout.includes(s), `输出里要有「${s}」：\n${h.stdout}`);
  // 同一版被打回两次：清单里两条记录，版数只算一版
  const fx = statsFixture();
  fx.review(fx.jia, { gate: 'final', decision: 'reject', ...fx.human('还是太赶', '2026-12-20T15:00:00+08:00'), reviewed: fx.seen('jia', fx.ids[0]), mustChange: '结尾再放慢' }, '2026-12-20T15:01:00+08:00');
  const twice = runCli(['stats', fx.root, '--meta', fx.meta, '--json']);
  assert.deepEqual(twice.json.data.passedButRejected.map(x => [x.runId, x.quote]), [[fx.ids[0], '结尾太赶了'], [fx.ids[0], '还是太赶']]);
  assert.match(runCli(['stats', fx.root, '--meta', fx.meta]).stdout, /机器 QA 通过却被用户打回（1 版，2 条打回）/);
  assert.match(h.stdout, /机器 QA 通过却被用户打回（1 版，1 条打回）/);
  // 分类文件里没有的作品全部算未分类；片型表是只读的
  const before = fs.readdirSync(root, { recursive: true }).sort();
  const noMeta = runCli(['stats', root, '--meta', path.join(root, 'none.json'), '--json']);
  assert.equal(noMeta.code, 2, '指定的分类文件不存在是用法错误');
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before, 'stats 不写任何文件');
});

test('film stats：审片记录算不算数与闸门同一口径——属于别的作品的记录不计入，也不算这部作品被认可', () => {
  // 一部真作品（生产库读得进它的 film.json），review/ 里混进一条属于别的作品的认可
  const w = work();
  const root = fs.mkdtempSync(path.join(TEST_ROOT, 'stats-'));
  tmpDirs.push(root);
  const dir = path.join(root, w.name);
  fs.cpSync(w.real, dir, { recursive: true });
  writeReview(dir, buildReview({
    film: { id: 'someone-else', output: { fps: 24, frameCount: 48 }, shots: [{ id: 'S1', in: 0, out: 48 }], events: [], style: null }, pathBase: dir, recordedBy: { kind: 'ai', name: 'agent' },
    gate: 'final', decision: 'approve', reviewer: { kind: 'human', name: '测试用户' }, quote: '可以，就这版', source: { kind: 'session', ref: '测试会话', at: '2026-12-20T12:00:00+08:00' },
    reviewed: [{ path: 'out/x/master.mp4', sha256: sha256('x'), kind: 'video' }],
  }, { now: new Date('2026-12-20T12:01:00+08:00') }));
  const r = runCli(['stats', root, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.data.films.length, 1);
  const row = r.json.data.films[0];
  assert.deepEqual([row.reviews, row.invalidReviews, row.approved], [0, 1, false], '别的作品的认可不算这部作品的');
  assert.match(runCli(['stats', root]).stdout, /另有 1 条不合格的记录没有计入/);
});

test('film stats：两版成片指纹相同（内容没变的重出）时，同一条打回挂在两版下，条数只数一条', () => {
  const fx = statsFixture();
  const twin = '20261223-020000-abcdef12';
  const first = readJson(path.join(fx.jia.dir, FINALS_DIR, `${fx.ids[0]}.json`));
  fs.writeFileSync(path.join(fx.jia.dir, FINALS_DIR, `${twin}.json`), `${JSON.stringify({ ...first, runId: twin }, null, 2)}\n`);
  const r = runCli(['stats', fx.root, '--meta', fx.meta, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.data.passedButRejected.map(x => x.runId), [fx.ids[0], twin]);
  assert.match(runCli(['stats', fx.root, '--meta', fx.meta]).stdout, /机器 QA 通过却被用户打回（2 版，1 条打回）/);
});

test('film stats：读不懂的、属于别的作品的终渲摘要不计入版数，并点名文件；分类表里写了没登记的分类也点名', () => {
  const fx = statsFixture();
  const runs = path.join(fx.jia.dir, FINALS_DIR);
  fs.writeFileSync(path.join(runs, `${fx.ids[1]}.json`), '{ 坏了');
  fs.copyFileSync(path.join(fx.root, 'bing', FINALS_DIR, `${fx.ids[0]}.json`), path.join(runs, 'from-bing.json'));
  fs.writeFileSync(fx.meta, JSON.stringify({ families: [{ key: 'paint', title: '手绘与水墨' }], works: { jia: { family: 'paint' }, bing: { family: 'graphik' } } }));
  const r = runCli(['stats', fx.root, '--meta', fx.meta, '--json']);
  assert.equal(r.code, 0, r.stderr);
  const jia = r.json.data.films.find(f => f.id === 'jia');
  assert.deepEqual([jia.finals, jia.finalsQaPassed], [2, 2], '坏的那份与别的作品的那份都不算');
  const w = Object.fromEntries(r.json.warnings.map(x => [x.code, x.message]));
  assert.ok(w['final-summary-skipped'].includes(`${fx.ids[1]}.json`) && w['final-summary-skipped'].includes('from-bing.json'), w['final-summary-skipped']);
  assert.match(w['family-unknown'], /bing.*graphik/);
});

test('film stats：目录与 --meta 的相对路径按使用者敲命令时所在的目录算（beiming 入口在仓库根起子进程，敲命令的目录留在 BEIMING_CWD）', () => {
  const { root, meta } = statsFixture();
  const r = runCli(['stats', '.', '--meta', path.basename(meta), '--json'], { env: { BEIMING_CWD: root } });
  assert.equal(r.code, 0, r.json?.error?.message || r.stderr);
  assert.equal(r.json.data.totals.films, 3, '读的是使用者所在的那个目录，不是仓库根');
});

test('film stats：默认扫仓库的 films/；空目录给零；不存在的目录是用法错误；--help 不扫任何东西', () => {
  const d = runCli(['stats', '--json']);
  assert.equal(d.code, 0, d.stderr);
  assert.ok(d.json.data.totals.films >= 3 && d.json.data.films.some(f => f.id === 'du'), '默认是仓库的 films/');
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const empty = fs.mkdtempSync(path.join(TEST_ROOT, 'stats-empty-'));
  tmpDirs.push(empty);
  const e = runCli(['stats', empty, '--json']);
  assert.equal(e.code, 0, e.stderr);
  assert.equal(e.json.data.totals.films, 0);
  assert.deepEqual(e.json.data.types, []);
  assert.equal(runCli(['stats', path.join(empty, 'nope'), '--json']).code, 2);
  const help = runCli(['stats', '--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /片型表/);
});

// ───────────────────────── P1 Fail-Closed 回归测试 ─────────────────────────

test('P1-1/P1-2/P1-4 fail-closed：损坏/不可读/非法 qa.status/跨作品摘要均阻断重出终渲与 review 绑定', (ctx) => {
  const w = work();
  holdLock(w);
  const v1 = fakeFinal(w, '20261221-020000-abcdef12', { qa: 'failed' });
  writeFinalSummary(w.dir, v1.run);
  assertPastGate(final(w), '合法 failed 摘要可重出');

  const runsDir = path.join(w.dir, FINALS_DIR);
  const badFile = path.join(runsDir, '20261222-020000-bad00000.json');
  const clearBad = () => {
    try { fs.chmodSync(badFile, 0o644); } catch { /* 忽略 */ }
    fs.rmSync(badFile, { recursive: true, force: true });
  };
  const validShape = over => ({
    schemaVersion: 1, film: w.name, runId: '20261222-020000-bad00000', profile: PROFILE,
    files: [{ file: 'master.mp4', kind: 'master', sha256: sha256('bad') }], qa: { status: 'failed' }, ...over,
  });

  const cases = [
    ['损坏 JSON', '{ broken'],
    ['数组结构', '[]'],
    ['缺失 qa', JSON.stringify({ schemaVersion: 1, film: w.name, runId: '20261222-020000-bad00000', profile: PROFILE, files: [{ file: 'master.mp4', kind: 'master', sha256: sha256('bad') }] })],
    ['qa.status=PASSED', JSON.stringify(validShape({ qa: { status: 'PASSED' } }))],
    ['qa.status=ok', JSON.stringify(validShape({ qa: { status: 'ok' } }))],
    ['qa.status=""', JSON.stringify(validShape({ qa: { status: '' } }))],
    ['缺失 film', JSON.stringify({ schemaVersion: 1, runId: '20261222-020000-bad00000', profile: PROFILE, files: [{ file: 'master.mp4', kind: 'master', sha256: sha256('bad') }], qa: { status: 'failed' } })],
    ['跨作品 film', JSON.stringify(validShape({ film: 'other-film' }))],
  ];
  try {
    for (const [label, body] of cases) {
      fs.writeFileSync(badFile, body);
      const b = final(w);
      assert.equal(b.code, 4, `${label} build --final 应阻断`);
      assert.equal(b.json.error.code, 'contract.previous-final-unreviewed', label);
      const rv = runCli(['review', 'note', 'final', w.rel, '--note', '测试', '--json']);
      assert.equal(rv.code, 4, `${label} review note 应阻断`);
      assert.equal(rv.json.error.code, 'contract.final-summary-invalid', label);
      clearBad();
    }

    // 不可读摘要文件（chmod 000）
    if (process.platform !== 'win32') {
      fs.writeFileSync(badFile, JSON.stringify(validShape({})));
      fs.chmodSync(badFile, 0o000);
      let denied = false;
      try { fs.readFileSync(badFile, 'utf8'); } catch (e) { denied = e.code === 'EACCES' || e.code === 'EPERM'; }
      if (denied) {
        const b = final(w);
        assert.equal(b.code, 4, 'chmod 000 build --final 应阻断');
        assert.match(b.json.error.message, /bad00000\.json/);
        const rv = runCli(['review', 'note', 'final', w.rel, '--note', '测试', '--json']);
        assert.equal(rv.code, 4, 'chmod 000 review note 应阻断');
        assert.equal(rv.json.error.code, 'contract.final-summary-invalid');
      } else {
        ctx.diagnostic?.('当前环境对 chmod 000 仍有读权限，跳过不可读权限断言以免假通过');
      }
    }
  } finally {
    clearBad();
  }
});
