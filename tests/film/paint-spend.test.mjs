// 绘制贴图花费审批的库函数（tools/film/lib/spend.mjs）：微美元、计划、AI 生成声明、审批单、台账、执行前核对、成败记忆。
// 纯 Node，不起进程；绘制干跑用带价替身（产品代码里只有零花费后端）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isoLocal } from '../../engine/production/review.js';
import {
  buildApproval, callsMade, claimLedger, cleanPaintEnv, createPlan, listPlans, memoryWarnings, preflightAct, readMemory, readPlan, reserveLedger,
  settleLedger, spentMicro, toMicro, updateMemory, validateApproval, viewKey, writeApproval,
} from '../../tools/film/lib/spend.mjs';

const RAW = { id: 'spend-t', aigc: { contains: true, tools: ['ComfyUI'] } };
const FILM = { id: 'spend-t', raw: RAW };
const NOW = new Date('2026-12-07T12:00:00Z');
const MODEL = { path: 'models/cube.glb', sha256: 'c'.repeat(64) };
const ARGV = ['models/cube.glb', '--backend', 'comfyui', '--seed', '1'];
const DATA = { session: 'a1b2c3d4e5f60718', backend: 'comfyui', aigc: true, unitUsd: 0.04, views: 12, timeoutMs: 600000, recorded: 2, done: false };

// 带价干跑替身：没给 --out 时还没读到会话记录（recorded 0），给了才是这部作品里的进度
const fakeDry = (data = {}) => async argv => (argv.includes('--out') ? { ...DATA, ...data } : { ...DATA, ...data, recorded: 0, done: false });

function work(t, raw = RAW) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paint-spend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'film.json'), JSON.stringify(raw));
  return dir;
}

const plan = (t, extra = {}) => createPlan({ filmDir: work(t), film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry(), ...extra });

const approval = (p, extra = {}) => ({
  ...buildApproval({
    film: 'spend-t', plan: p, maxSpendUsd: 0.4, quote: '可以，按这个花', approver: '用户', now: NOW,
    source: { kind: 'session', ref: '会话第 12 条', at: '2026-12-07T11:59:00Z' },
  }),
  ...extra,
});

test('01 微美元：整数相加不丢精度，负数和非数抛 RangeError', () => {
  assert.equal(toMicro(0.1) + toMicro(0.2), toMicro(0.3));
  assert.throws(() => toMicro(-1), RangeError);
  assert.throws(() => toMicro(NaN), RangeError);
});

test('02 出计划：估算、计划号稳定、不重写、参数不同号不同', async t => {
  const filmDir = work(t);
  const args = { filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, dryRun: fakeDry() };
  const a = await createPlan({ ...args, now: NOW });
  assert.equal(a.plan.calls, 10);
  assert.equal(a.plan.estimateUsd, 0.4);
  assert.equal(a.plan.approvalRequired, true);
  assert.equal(a.remainingUsd, 1);
  assert.equal(a.overBudget, false);
  assert.match(a.plan.id, /^[0-9a-f]{16}$/);
  assert.equal(a.file, `out/paint-plans/${a.plan.id}.json`);
  assert.equal(a.plan.out, 'out/paint/a1b2c3d4e5f60718');
  const b = await createPlan({ ...args, now: new Date('2026-12-09T08:00:00Z') });
  assert.equal(b.plan.id, a.plan.id);
  assert.equal(b.created, false);
  assert.equal(b.plan.createdAt, isoLocal(NOW));
  const onDisk = JSON.parse(fs.readFileSync(path.join(filmDir, a.file), 'utf8'));
  assert.equal(onDisk.createdAt, isoLocal(NOW));
  const c = await createPlan({ ...args, argv: [...ARGV.slice(0, 4), '2'], now: NOW });
  assert.notEqual(c.plan.id, a.plan.id);
  // 计划号是内容的摘要：出计划之后改了内容（哪怕只是多画几张）就不认
  assert.equal(readPlan(filmDir, a.plan.id).calls, 10);
  fs.writeFileSync(path.join(filmDir, a.file), JSON.stringify({ ...onDisk, views: 40 }));
  assert.throws(() => readPlan(filmDir, a.plan.id), e => e.code === 'contract.paint-plan-invalid' && e.exitCode === 4);
});

test('03 已完整做完：0 次出图、不用审批', async t => {
  const { plan: p } = await plan(t, { dryRun: fakeDry({ done: true, recorded: 12 }) });
  assert.equal(p.calls, 0);
  assert.equal(p.estimateUsd, 0);
  assert.equal(p.approvalRequired, false);
});

test('04 AI 生成声明：没声明或工具没列 ComfyUI 就拒绝；程序化后端不查', async t => {
  for (const aigc of [{ contains: false }, { contains: true, tools: ['Other'] }]) {
    await assert.rejects(plan(t, { film: { id: 'spend-t', raw: { aigc } } }), e => e.code === 'contract.paint-aigc' && e.exitCode === 4);
  }
  const r = await plan(t, { film: { id: 'spend-t', raw: { aigc: { contains: false } } }, dryRun: fakeDry({ backend: 'procedural', aigc: false, unitUsd: 0 }) });
  assert.equal(r.plan.estimateUsd, 0);
});

test('05 审批单校验：agent、占位原话、出处、时间、额度各报一条', async t => {
  const { plan: p } = await plan(t);
  assert.deepEqual(validateApproval(approval(p), { filmId: 'spend-t' }), []);
  for (const name of ['Claude', '助手', 'AI 审片']) {
    const problems = validateApproval(approval(p, { approver: { kind: 'human', name } }), { filmId: 'spend-t' });
    assert.equal(problems.length, 1, name);
    assert.match(problems[0], /agent/);
  }
  for (const quote of ['待补', '（用户原话）']) {
    assert.deepEqual(validateApproval(approval(p, { quote }), { filmId: 'spend-t' }), ['没有人的原话（或是占位符）']);
  }
  const src = extra => approval(p, { source: { kind: 'session', ref: '会话第 12 条', at: '2026-12-07T11:59:00Z', ...extra } });
  assert.equal(validateApproval(src({ kind: 'web' }), { filmId: 'spend-t' }).length, 1);
  assert.equal(validateApproval(src({ at: '2026-12-07T11:59:00' }), { filmId: 'spend-t' }).length, 1);
  assert.deepEqual(validateApproval(src({ at: '2026-12-07T13:00:00Z' }), { filmId: 'spend-t' }), ['记录时间早于说这句话的时间']);
  assert.deepEqual(validateApproval(approval(p, { maxSpendUsd: 0.3 }), { filmId: 'spend-t' }), ['批准额度低于计划估算']);
});

test('06 写审批单：按日期命名、第二份加 -2，不碰 review/', async t => {
  const filmDir = work(t);
  const { plan: p } = await createPlan({ filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry() });
  const day = isoLocal(NOW).slice(0, 10);
  assert.equal(writeApproval(filmDir, approval(p)).file, `approvals/spend-${day}.json`);
  assert.equal(writeApproval(filmDir, approval(p)).file, `approvals/spend-${day}-2.json`);
  assert.equal(fs.existsSync(path.join(filmDir, 'review')), false);
});

test('07 台账：占用后剩余变少，同一审批单只用一次，按实花结算', async t => {
  const filmDir = work(t);
  reserveLedger(filmDir, { approval: 'spend-2026-12-07.json', plan: 'a'.repeat(16), reservedUsd: 0.4 });
  assert.equal(toMicro(1) - spentMicro(filmDir), toMicro(0.6));
  assert.throws(() => reserveLedger(filmDir, { approval: 'spend-2026-12-07.json', plan: 'a'.repeat(16), reservedUsd: 0.4 }),
    e => e.code === 'contract.paint-approval-used');
  settleLedger(filmDir, 'spend-2026-12-07.json', { spentUsd: 0.12, status: 'done' });
  assert.equal(toMicro(1) - spentMicro(filmDir), toMicro(0.88));
  // 台账不在产物目录里：清掉 out/ 之后已花不清零，审批单也不能再用
  fs.rmSync(path.join(filmDir, 'out'), { recursive: true, force: true });
  assert.equal(fs.existsSync(path.join(filmDir, 'approvals', 'used', 'spend-2026-12-07.json')), true);
  assert.equal(toMicro(1) - spentMicro(filmDir), toMicro(0.88));
  assert.throws(() => reserveLedger(filmDir, { approval: 'spend-2026-12-07.json', plan: 'a'.repeat(16), reservedUsd: 0.4 }),
    e => e.code === 'contract.paint-approval-used');
});

test('07b 结算：按绘制会话记录里出图次数的前后差算，不封顶；记录被重建过就按新记录的全算', () => {
  assert.equal(callsMade(null, null), 0);
  assert.equal(callsMade(null, { calls: 12 }), 12);
  assert.equal(callsMade({ calls: 10 }, { calls: 12 }), 2);
  assert.equal(callsMade({ calls: 3 }, { calls: 3 }), 0);
  // 旧记录没有这一项：当 0
  assert.equal(callsMade({ views: {} }, { calls: 4 }), 4);
  assert.equal(callsMade({ calls: 10 }, { calls: 4 }), 4);
  assert.equal(callsMade({ calls: 2 }, { calls: -1 }), 0);
});

test('07c 认领台账：只认没人领过的预留；领过的、结算过的、不在的都拒绝', async t => {
  const filmDir = work(t), name = 'spend-2026-12-07.json';
  const used = e => e.code === 'contract.paint-approval-used' && e.exitCode === 4;
  assert.throws(() => claimLedger(filmDir, name, 'job-1'), used);
  reserveLedger(filmDir, { approval: name, plan: 'a'.repeat(16), reservedUsd: 0.4 });
  assert.equal(claimLedger(filmDir, name, 'job-1').jobId, 'job-1');
  assert.throws(() => claimLedger(filmDir, name, 'job-1'), used);
  assert.throws(() => claimLedger(filmDir, name, 'job-2'), used);
  settleLedger(filmDir, name, { spentUsd: 0.12, status: 'done' });
  assert.throws(() => claimLedger(filmDir, name, 'job-3'), used);
  assert.equal(spentMicro(filmDir), toMicro(0.12));
  fs.writeFileSync(path.join(filmDir, 'approvals', 'used', 'spend-2026-12-08.json'), '{');
  assert.throws(() => claimLedger(filmDir, 'spend-2026-12-08.json', 'job-4'), used);
});

test('08 执行前核对：要审批、批错计划、计划过期、超预算、全部合格', async t => {
  const filmDir = work(t);
  const { plan: p } = await createPlan({ filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry() });
  const act = extra => preflightAct({ filmDir, film: FILM, plan: p, approvalName: null, dryRun: fakeDry(), ...extra });
  await assert.rejects(act(), e => e.code === 'contract.paint-approval-required' && e.exitCode === 4);
  const other = writeApproval(filmDir, approval({ ...p, id: 'b'.repeat(16) })).file.slice('approvals/'.length);
  await assert.rejects(act({ approvalName: other }), e => e.code === 'contract.paint-approval-mismatch');
  const ok = writeApproval(filmDir, approval(p, { maxSpendUsd: 0.5 })).file.slice('approvals/'.length);
  await assert.rejects(act({ approvalName: ok, dryRun: fakeDry({ unitUsd: 0.06 }) }), e => e.code === 'contract.paint-plan-stale');
  reserveLedger(filmDir, { approval: 'spend-2000-01-01.json', plan: 'c'.repeat(16), reservedUsd: 0.7 });
  await assert.rejects(act({ approvalName: ok }), e => e.code === 'contract.paint-over-budget');
  fs.rmSync(path.join(filmDir, 'approvals', 'used', 'spend-2000-01-01.json'));
  // 已画的视角图不在了：要出 12 张，比计划的 10 张多，即使没超过批准额度也要重新出计划
  await assert.rejects(act({ approvalName: ok, dryRun: fakeDry({ recorded: 0 }) }), e => e.code === 'contract.paint-plan-stale' && /12 张/.test(e.message));
  assert.equal(fs.existsSync(path.join(filmDir, 'approvals', 'used', ok)), false);
  const r = await act({ approvalName: ok });
  assert.equal(r.reservedUsd, 0.4);
  assert.equal(r.calls, 10);
  const ledger = JSON.parse(fs.readFileSync(path.join(filmDir, 'approvals', 'used', ok), 'utf8'));
  assert.deepEqual(ledger, { approval: ok, plan: p.id, jobId: null, reservedUsd: 0.4, spentUsd: null, status: 'reserved' });
});

test('08b 执行前核对：要出的图比计划少（接着画）放行并按现在的张数预留；计划时已做完、现在又要出图就算过期', async t => {
  const filmDir = work(t);
  const { plan: p } = await createPlan({ filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry() });
  const ok = writeApproval(filmDir, approval(p, { maxSpendUsd: 0.5 })).file.slice('approvals/'.length);
  const r = await preflightAct({ filmDir, film: FILM, plan: p, approvalName: ok, dryRun: fakeDry({ recorded: 9 }) });
  assert.deepEqual([r.calls, r.reservedUsd, r.ledger], [3, 0.12, ok]);
  const { plan: done } = await createPlan({ filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry({ recorded: 12, done: true }) });
  assert.equal(done.calls, 0);
  await assert.rejects(preflightAct({ filmDir, film: FILM, plan: done, dryRun: fakeDry({ recorded: 11, done: false }) }),
    e => e.code === 'contract.paint-plan-stale');
});

test('08c 列计划：读不出来或被改过的那份只交回计划号，不挡住别的', async t => {
  const filmDir = work(t);
  const { plan: p } = await createPlan({ filmDir, film: FILM, model: MODEL, argv: ARGV, budgetUsd: 1, now: NOW, dryRun: fakeDry() });
  const bad = 'f'.repeat(16);
  fs.writeFileSync(path.join(filmDir, 'out', 'paint-plans', `${bad}.json`), '{');
  const list = listPlans(filmDir);
  assert.deepEqual(list.map(x => [x.id, x.invalid === true]).sort(), [[p.id, false], [bad, true]].sort());
});

test('09 成败记忆：视角键取整、成败计数、提醒、坏文件报错', t => {
  assert.equal(viewKey({ position: [1.23449, -0.0004, 2], dir: [0, 0, -1] }), '1.234,0.000,2.000|0.000,0.000,-1.000');
  const planViews = [0, 1, 2].map(i => ({ position: [i, 0, 0], dir: [0, 0, -1] }));
  const mem = { schema: 'beiming-paint-memory/v1', meshes: {} };
  const frozen = JSON.stringify(mem);
  const next = updateMemory(mem, { meshSha: 'm', session: 's', planViews, before: [], after: ['0', '1'], failedView: 2, error: 'env.paint-local-down' });
  assert.equal(JSON.stringify(mem), frozen);
  const warnings = memoryWarnings(next, 'm');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /2\.000,0\.000,0\.000\|0\.000,0\.000,-1\.000/);
  assert.match(warnings[0].message, /env\.paint-local-down/);
  assert.equal(warnings[0].code, 'paint.view-failed-before');
  const filmDir = work(t);
  fs.mkdirSync(path.join(filmDir, 'out'));
  fs.writeFileSync(path.join(filmDir, 'out', 'paint-memory.json'), '{');
  assert.throws(() => readMemory(filmDir), e => e.code === 'contract.paint-memory');
});

test('10 计划只认命令行选项：去掉出图相关的环境变量', () => {
  assert.deepEqual(cleanPaintEnv({ BEIMING_PAINT_BACKEND: 'x', COMFY_URL: 'y', PATH: 'p' }), { PATH: 'p' });
});
