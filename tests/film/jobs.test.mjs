import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { alive } from '../../engine/render/lib/lock.mjs';
import { FilmError } from '../../tools/film/lib/exit.mjs';
import { cancelJob, jobsRoot, listJobs, processStart, readEvents, readJob, resumeJob, startJob, waitJob, writeInside } from '../../tools/film/lib/jobs.mjs';
import { runWorker } from '../../tools/film/lib/worker.mjs';
import { killTree, killTreeWin32 } from '../../tools/film/lib/proc.mjs';
import { runCli } from './helpers.mjs';

export const BEIMING_TEST_SERIAL = '起后台工作进程并等它的状态变化';

const module = 'tests/film/fixtures/job-tasks.mjs';
const wait = { pollMs: 25, timeoutMs: 30000 };
const isBusy = e => e instanceof FilmError && e.exitCode === 5 && e.code === 'busy.job-active';

function work(t) {
  const film = fs.mkdtempSync(path.join(os.tmpdir(), 'film-job-'));
  const pids = new Set();
  t.after(async () => {
    try {
      for (const pid of pids) if (alive(pid)) assert.ok((await killTree(pid)).exited);
    } finally { fs.rmSync(film, { recursive: true, force: true }); }
  });
  const track = j => { pids.add(j.pid); return j; };
  return { film, track, start: (name, args) => startJob(film, { kind: name, module, export: name, args }).then(track),
    resume: id => resumeJob(film, id).then(track), finish: (id, options) => waitJob(film, id, { ...wait, ...options }) };
}

// 手工摆出一条任务记录：不经启动流程，状态和时间都由用例决定。
function plant(film, name, args, state) {
  const jobId = randomUUID(), dir = path.join(jobsRoot(film), jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId, module, kind: name, export: name, args, createdAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ pid: null, attempt: 1, startedAt: null, endedAt: null, error: null, result: null, ...state }));
  return { jobId, dir };
}

async function until(test) {
  const deadline = AbortSignal.timeout(30000);
  while (!test()) {
    assert.equal(deadline.aborted, false, '未在等待期内观察到预期状态');
    await sleep(25);
  }
}

test('启动确认先于任务完成，事件按序分页并交给等待方', async t => {
  const w = work(t);
  const j = await w.start('count', { n: 5, pauseAt: 1 });
  assert.equal(j.status, 'running');
  assert.equal(j.dir, path.join(jobsRoot(w.film), j.jobId));
  assert.equal(readJob(w.film, j.jobId).stale, false);
  const seen = [];
  const finished = w.finish(j.jobId, { onEvent: e => seen.push(e) });
  fs.writeFileSync(path.join(j.dir, 'continue'), '');
  const state = await finished;
  assert.deepEqual(state.result, { count: 5 });
  assert.equal(state.status, 'done');
  assert.equal(state.events, 5);
  assert.equal(state.attempt, 1);
  assert.deepEqual(seen.map(e => e.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(seen.map(e => e.data.step), [1, 2, 3, 4, 5]);
  assert.deepEqual(readEvents(w.film, j.jobId, { cursor: 2, limit: 2 }), { events: seen.slice(2, 4), nextCursor: 4 });
  assert.deepEqual(cancelJob(w.film, j.jobId), { requested: false, status: 'done' });
  await assert.rejects(w.resume(j.jobId), { exitCode: 2 });
});

test('任务异常保留错误消息，CLI 等待失败退出 1', async t => {
  const w = work(t);
  const j = await w.start('fail');
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'failed');
  assert.equal(state.error.message, '任务主动报错');
  assert.equal(fs.readFileSync(path.join(j.dir, 'events.ndjson'), 'utf8'), '');
  const cli = runCli(['job-status', w.film, j.jobId, '--wait', '--json'], { timeout: 30000 });
  assert.equal(cli.code, 1, cli.stderr);
  assert.equal(cli.json.data.status, 'failed');
  assert.equal(runCli(['job-status', w.film, j.jobId, '--json'], { timeout: 30000 }).code, 0);
});

test('同作品只运行一个任务，取消和等待后释放锁', async t => {
  const w = work(t);
  const j = await w.start('waitForCancel');
  await assert.rejects(w.start('count', { n: 1 }), isBusy);
  await assert.rejects(w.resume(j.jobId), { exitCode: 2 });
  await assert.rejects(w.finish(j.jobId, { timeoutMs: 10 }), { exitCode: 124 });
  await until(() => readJob(w.film, j.jobId).events === 1);
  const cancel = runCli(['job-cancel', w.film, j.jobId, '--json'], { timeout: 30000 });
  assert.equal(cancel.code, 0, cancel.stderr);
  assert.deepEqual(cancel.json.data, { requested: true, status: 'running' });
  const cli = runCli(['job-status', w.film, j.jobId, '--wait', '--json'], { timeout: 30000 });
  assert.equal(cli.code, 130, cli.stderr);
  assert.equal(cli.json.data.status, 'cancelled');
  assert.equal(JSON.parse(cli.stderr.split('\n')[0]).type, 'ready');
  const next = await w.start('count', { n: 2 });
  const done = runCli(['job-status', w.film, next.jobId, '--events', '--cursor', '1', '--wait', '--json'], { timeout: 30000 });
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.json.data.status, 'done');
  assert.deepEqual(done.json.data.events.map(e => e.seq), [2]);
  assert.equal(done.json.data.nextCursor, 2);
  assert.deepEqual(done.stderr.trim().split('\n').map(line => JSON.parse(line).seq), [1, 2]);
  assert.deepEqual(listJobs(w.film).map(job => job.jobId), [next.jobId, j.jobId]);
});

test('失败后并发续跑只接受一次，已完成的步不重复', async t => {
  const w = work(t);
  const j = await w.start('count', { n: 4, failAt: 2 });
  assert.equal((await w.finish(j.jobId)).status, 'failed');
  const [resumed, other] = await Promise.allSettled([w.resume(j.jobId), w.resume(j.jobId)]);
  assert.equal(resumed.status, 'fulfilled');
  assert.ok(isBusy(other.reason));
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  assert.equal(state.attempt, 2);
  const { events } = readEvents(w.film, j.jobId);
  assert.deepEqual(events.map(e => [e.seq, e.data.step]), [[1, 1], [2, 2], [3, 3], [4, 4]]);
  assert.equal(state.result.count, 4);
});

test('工作进程突然消失后标记失联，从最后的检查点续跑', async t => {
  const w = work(t);
  const j = await w.start('count', { n: 4, pauseAt: 2 });
  await until(() => readJob(w.film, j.jobId).events === 2);
  // 暂停后无法处理温和退出信号，从而模拟来不及记录终态的进程退出。
  if (process.platform !== 'win32') process.kill(j.pid, 'SIGSTOP');
  assert.ok((await killTree(j.pid, { graceMs: 0 })).exited);
  const stale = await w.finish(j.jobId);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.stale, true);
  const cli = runCli(['job-status', w.film, j.jobId, '--wait', '--json'], { timeout: 30000 });
  assert.equal(cli.code, 1, cli.stderr);
  assert.equal(cli.json.data.status, 'stale');
  await w.resume(j.jobId);
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  assert.equal(state.attempt, 2);
  assert.deepEqual(readEvents(w.film, j.jobId).events.map(e => e.data.step), [1, 2, 3, 4]);
});

test('心跳逾期时，仍存在的进程也会报告失联', t => {
  const { film } = work(t);
  const jobId = randomUUID();
  const dir = path.join(jobsRoot(film), jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId, kind: 'count' }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ status: 'running', pid: process.pid, attempt: 1 }));
  const heartbeat = path.join(dir, 'heartbeat');
  fs.writeFileSync(heartbeat, '');
  assert.equal(readJob(film, jobId).status, 'running');
  fs.utimesSync(heartbeat, 0, 0);
  assert.equal(readJob(film, jobId).status, 'stale');
});

test('取消后可续跑，取消标记不会传给下一次尝试', async t => {
  const w = work(t);
  const j = await w.start('count', { n: 2, pauseAt: 1 });
  await until(() => readJob(w.film, j.jobId).events === 1);
  cancelJob(w.film, j.jobId);
  assert.equal((await w.finish(j.jobId)).status, 'cancelled');
  await w.resume(j.jobId);
  assert.equal((await w.finish(j.jobId)).result.count, 2);
  assert.equal(fs.existsSync(path.join(j.dir, 'cancel.json')), false);
});

test('任务未响应取消也会退出并释放锁', async t => {
  const w = work(t);
  const j = await w.start('ignoreCancel');
  await until(() => readJob(w.film, j.jobId).events === 1);
  cancelJob(w.film, j.jobId);
  assert.equal((await w.finish(j.jobId)).status, 'cancelled');
  await until(() => !alive(j.pid));
  assert.equal(fs.existsSync(path.join(jobsRoot(w.film), 'active.lock')), false);
});

test('事件超过上限只追加一个截断标记', async t => {
  const { film } = work(t);
  const jobId = randomUUID();
  const dir = path.join(jobsRoot(film), jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId, module, kind: 'flood', export: 'flood', args: { n: 10008 } }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ status: 'queued', attempt: 1 }));
  assert.equal((await runWorker(dir)).status, 'done');
  assert.equal(fs.readFileSync(path.join(dir, 'events.ndjson'), 'utf8').trimEnd().split('\n').length, 10001);
  const { events, nextCursor } = readEvents(film, jobId, { cursor: 9999 });
  assert.deepEqual(events.map(e => [e.seq, e.type]), [[10000, 'item'], [10001, 'truncated']]);
  assert.equal(nextCursor, 10001);
});

test('拒绝无效任务号、未知任务和仓库外的模块', async t => {
  const { film } = work(t);
  for (const id of [path.join('..', 'outside'), randomUUID()]) {
    for (const query of [readJob, readEvents, cancelJob]) assert.throws(() => query(film, id), { code: 'usage.no-such-job', exitCode: 2 });
    await assert.rejects(resumeJob(film, id), { exitCode: 2 });
  }
  await assert.rejects(startJob(film, { kind: 'test', module: path.join(film, 'outside.mjs'), export: 'count' }), { code: 'usage.path-escape' });
  assert.deepEqual(listJobs(film), []);
});

test('确认不了锁里的进程还是不是工作进程时，续跑不动它也不接管', async t => {
  const w = work(t);
  // 一个和任务无关的进程，正好占着旧锁里记的进程号；任务记下的启动时刻和它对不上
  const stranger = w.track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  const hourAgo = new Date(Date.now() - 3600000);
  const { jobId, dir } = plant(w.film, 'count', { n: 2 }, {
    status: 'running', pid: stranger.pid, pidStart: hourAgo.getTime(), host: os.hostname(), startedAt: hourAgo.toISOString(),
  });
  fs.writeFileSync(path.join(dir, 'heartbeat'), '');
  fs.utimesSync(path.join(dir, 'heartbeat'), hourAgo, hourAgo);
  const lock = path.join(jobsRoot(w.film), 'active.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: stranger.pid, host: os.hostname(), started: hourAgo.toISOString(), argv: [dir], nonce: 'old' }));
  assert.equal(readJob(w.film, jobId).status, 'stale');
  await assert.rejects(w.resume(jobId), isBusy);
  assert.equal(alive(stranger.pid), true);
  assert.equal(readJob(w.film, jobId).attempt, 1);
  // 人确认过那个进程和任务无关、删掉锁之后，才续得上
  fs.rmSync(lock);
  await w.resume(jobId);
  const state = await w.finish(jobId);
  assert.equal(state.status, 'done');
  assert.equal(state.attempt, 2);
  assert.equal(alive(stranger.pid), true);
});

test('卡死但还活着的工作进程：核对身份后结束它再续跑', async t => {
  const w = work(t);
  const j = await w.start('hang');
  await until(() => readJob(w.film, j.jobId).events === 1);
  fs.utimesSync(path.join(j.dir, 'heartbeat'), 0, 0);
  assert.equal(readJob(w.film, j.jobId).status, 'stale');
  assert.equal(alive(j.pid), true);
  if (process.platform === 'win32') {
    await assert.rejects(w.resume(j.jobId), isBusy);
    return;
  }
  await w.resume(j.jobId);
  assert.equal(alive(j.pid), false);
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  assert.equal(state.attempt, 2);
  assert.deepEqual(state.result, { resumed: true });
});

test('刚读到「在跑」工作进程就写完终态退出了：报终态，不报失联', t => {
  const { film } = work(t);
  const { jobId, dir } = plant(film, 'count', { n: 1 }, { status: 'running', pid: 2 ** 30, host: os.hostname(), startedAt: new Date().toISOString() });
  const file = path.join(dir, 'state.json'), running = fs.readFileSync(file, 'utf8');
  const read = fs.readFileSync;
  let swapped = false;
  t.mock.method(fs, 'readFileSync', (...args) => {
    const text = read(...args);
    if (!swapped && text === running) {
      swapped = true;
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(running), status: 'done', result: { count: 1 } }));
    }
    return text;
  });
  const job = readJob(film, jobId);
  assert.equal(swapped, true);
  assert.equal(job.status, 'done');
  assert.equal(job.stale, false);
  assert.deepEqual(job.result, { count: 1 });
});

test('状态文件正被别的进程开着、改名暂时被拒时，写入方等一下再换，不丢这次写入', t => {
  const { film } = work(t);
  fs.writeFileSync(path.join(film, 'state.json'), 'old');
  const rename = fs.renameSync;
  let refused = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (refused < 3) {
      refused++;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    return rename(...args);
  });
  writeInside(film, 'state.json', 'new');
  assert.equal(refused, 3);
  assert.equal(fs.readFileSync(path.join(film, 'state.json'), 'utf8'), 'new');
  assert.deepEqual(fs.readdirSync(film).filter(name => name.endsWith('.tmp')), []);
});

test('排队后没人接手的任务算失联，可以续跑', async t => {
  const w = work(t);
  const { jobId, dir } = plant(w.film, 'count', { n: 2 }, { status: 'queued' });
  assert.equal(readJob(w.film, jobId).status, 'queued');
  fs.utimesSync(path.join(dir, 'state.json'), 0, 0);
  assert.equal(readJob(w.film, jobId).status, 'stale');
  await w.resume(jobId);
  const state = await w.finish(jobId);
  assert.equal(state.status, 'done');
  assert.equal(state.attempt, 2);
});

test('任务结束时它起的子进程一并结束，之后才放锁', async t => {
  const w = work(t);
  const j = await w.start('orphan');
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'failed');
  assert.equal(state.error.message, '留下子进程后失败');
  const { pid } = readEvents(w.film, j.jobId).events[0].data;
  w.track({ pid });
  assert.equal(alive(pid), false);
});

test('目标进程已先自行退出后再调用 killTree 直接确认退出', async () => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise(resolve => child.once('exit', resolve));
  assert.equal(alive(child.pid), false);
  assert.deepEqual(await killTree(child.pid), { count: 0, exited: true });
});

test('存活进程树调用 killTree 后父进程与孙进程都退出', async t => {
  const script = 'const { spawn } = require("child_process"); const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);';
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
  let grandchildPid = null;
  t.after(async () => {
    if (alive(parent.pid)) await killTree(parent.pid);
    if (grandchildPid && alive(grandchildPid)) await killTree(grandchildPid);
  });
  grandchildPid = await new Promise((resolve, reject) => {
    parent.stdout.once('data', d => resolve(Number(String(d).trim())));
    parent.once('error', reject);
  });
  assert.equal(alive(parent.pid), true);
  assert.equal(alive(grandchildPid), true);
  assert.equal((await killTree(parent.pid)).exited, true);
  assert.equal(alive(parent.pid), false);
  assert.equal(alive(grandchildPid), false);
});

test('Windows 分支：taskkill 退出码 1/255 竞态下核实根与后代全退才判 exited: true', async () => {
  // 假进程号避开当前测试进程 PID（Windows 上 4244 等 4 的倍数可能恰好撞上 process.pid，被 winDescendants 按自保逻辑跳过）
  const root = process.pid + 1, child = root + 1, newbornPid = root + 2;
  const table = new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: 1100 }]]);
  for (const status of [1, 255]) {
    let calls = 0, snaps = 0;
    const res = await killTreeWin32(root, {
      taskkill: () => { calls++; return { status, error: null }; },
      isAlive: () => calls === 0,
      snapshot: () => (snaps++ === 0 ? table : new Map()),
    });
    assert.deepEqual(res, { count: 1, exited: true });
    assert.equal(calls, 1);
  }
  let leafCalls = 0;
  const leaf = await killTreeWin32(root, {
    taskkill: () => { leafCalls++; return { status: 1 }; }, isAlive: () => leafCalls === 0,
    snapshot: () => new Map([[root, { ppid: 1, start: 1000 }]]),
  });
  assert.deepEqual(leaf, { count: 1, exited: true });
  let bornCalls = 0, bornSnaps = 0;
  const newborn = await killTreeWin32(root, {
    taskkill: () => { bornCalls++; return { status: 1 }; }, isAlive: () => bornCalls === 0,
    snapshot: () => (++bornSnaps === 1
      ? new Map([[root, { ppid: 1, start: 1000 }]])
      : new Map([[root, { ppid: 1, start: 1000 }], [newbornPid, { ppid: root, start: 1200 }]])),
  });
  assert.deepEqual(newborn, { count: 1, exited: false }, '初始快照后新派生的存活后代也必须检出');
  let staleCalls = 0, staleSnaps = 0;
  const staleLink = await killTreeWin32(root, {
    taskkill: () => { staleCalls++; return { status: 1 }; }, isAlive: () => staleCalls === 0,
    snapshot: () => (++staleSnaps === 1
      ? new Map([[root, { ppid: 1, start: 10000 }], [child, { ppid: root, start: 1100 }]])
      : new Map([[child, { ppid: root, start: 1100 }]])),
  });
  assert.deepEqual(staleLink, { count: 1, exited: true }, '启动早于根实例的陈旧 PPID 进程不是本实例后代，不得误判未退出');
  let reuseChildCalls = 0, reuseChildSnaps = 0;
  const reusedChild = await killTreeWin32(root, {
    taskkill: () => { reuseChildCalls++; return { status: 1 }; }, isAlive: () => reuseChildCalls === 0,
    snapshot: () => (++reuseChildSnaps === 1
      ? new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: 1100 }]])
      : new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: 1200 }]])),
  });
  assert.deepEqual(reusedChild, { count: 1, exited: false }, '原后代退出后同号被新后代复用时不得掩盖新实例存活');
  let vanishSnaps = 0;
  const vanished = await killTreeWin32(root, {
    forceWaitMs: 30,
    taskkill: () => ({ status: 1 }),
    isAlive: () => vanishSnaps < 2,
    snapshot: () => (++vanishSnaps < 2 ? new Map([[root, { ppid: 1, start: 1000 }]]) : new Map()),
  });
  assert.deepEqual(vanished, { count: 1, exited: true }, '补杀前快照确认根与后代均已退出时不得误报 false');

  // 回归验证：注入 selfPid 与宿主机 PID 隔离，确保即使快照出现 4244 也不受宿主 process.pid 偶合干扰，且自保分支仍跳过 selfPid
  for (const [selfPid, expectedExited] of [[4241, false], [4244, true]]) {
    let selfCalls = 0, selfSnaps = 0;
    const collision = await killTreeWin32(4242, {
      selfPid,
      taskkill: () => { selfCalls++; return { status: 1 }; },
      isAlive: () => selfCalls === 0,
      snapshot: () => (++selfSnaps === 1
        ? new Map([[4242, { ppid: 1, start: 1000 }]])
        : new Map([[4242, { ppid: 1, start: 1000 }], [4244, { ppid: 4242, start: 1200 }]])),
    });
    assert.deepEqual(collision, { count: 1, exited: expectedExited }, `selfPid=${selfPid} 判定边界`);
  }
});

test('Windows 分支：根与子进程均退出后仍能跨快照检出新生孤儿孙进程', async () => {
  const root = process.pid + 1, child = root + 1;
  const before = new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: 1100 }]]);
  for (const [status, start, reusedAt, exited] of [
    [1, 1200, null, false], [255, null, null, false], [1, 1099, null, true],
    [255, 1200, 1300, false], [1, 1300, 1300, true],
  ]) {
    const after = new Map([[child + 1, { ppid: child, start }]]);
    if (reusedAt !== null) after.set(child, { ppid: 1, start: reusedAt });
    let alive = true;
    const result = await killTreeWin32(root, {
      taskkill: () => { alive = false; return { status }; }, isAlive: () => alive,
      snapshot: () => alive ? before : after,
    });
    assert.deepEqual(result, { count: 1, exited }, `status=${status} start=${start} reusedAt=${reusedAt}`);
  }
});

test('Windows 分支：实钟小数毫秒与剩余预算归一化为正整数超时，耗尽后不再起子进程', async () => {
  const root = process.pid + 1;
  let calls = 0;
  const checkTimeout = t => { assert.ok(Number.isInteger(t) && t >= 1, `timeout 必须是正整数，实收 ${t}`); };
  const res = await killTreeWin32(root, {
    forceWaitMs: 40,
    taskkill: t => { checkTimeout(t); return { status: ++calls === 1 ? 1 : 0 }; },
    isAlive: () => calls < 2,
    snapshot: t => { checkTimeout(t); return new Map([[root, { ppid: 1, start: 1000 }]]); },
  });
  assert.deepEqual(res, { count: 1, exited: true });
  assert.equal(calls, 2);

  let clock = 0.2, spawned = 0;
  const exhausted = await killTreeWin32(root, {
    taskkillTimeoutMs: 0.4, forceWaitMs: 0.4, now: () => clock,
    taskkill: () => { spawned++; return { status: 1 }; },
    isAlive: () => true,
    snapshot: () => { clock += 1; return new Map([[root, { ppid: 1, start: 1000 }]]); },
  });
  assert.deepEqual(exhausted, { count: 1, exited: false });
  assert.equal(spawned, 0);
});

test('Windows 分支：taskkill 工具报错或根死孙活时一律 fail-closed 返回 exited: false', async () => {
  const root = process.pid + 1, child = root + 1;
  for (const code of ['ETIMEDOUT', 'ENOENT']) {
    let calls = 0;
    const res = await killTreeWin32(root, {
      taskkill: () => { calls++; return { status: null, error: Object.assign(new Error(code), { code }) }; },
      isAlive: () => calls === 0,
      snapshot: () => new Map([[root, { ppid: 1, start: 1000 }]]),
    });
    assert.deepEqual(res, { count: 1, exited: false });
    assert.equal(calls, 1);
  }
  const tree = new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: 1100 }]]);
  for (const status of [1, 5, 255]) {
    let calls = 0;
    const left = await killTreeWin32(root, {
      taskkill: () => { calls++; return { status }; }, isAlive: () => calls === 0, snapshot: () => tree,
    });
    assert.deepEqual(left, { count: 1, exited: false }, `status=${status} 仍有存活后代`);
  }
  let snaps = 0, unknownCalls = 0;
  const unknown = await killTreeWin32(root, {
    taskkill: () => { unknownCalls++; return { status: 1 }; }, isAlive: () => unknownCalls === 0, snapshot: () => (++snaps === 1 ? tree : null),
  });
  assert.deepEqual(unknown, { count: 1, exited: false }, '无法核实后代退出时不得放行');

  for (const [beforeStart, afterStart] of [[null, null], [null, 1100], [1100, null]]) {
    let n = 0, c = 0;
    const nullStart = await killTreeWin32(root, {
      taskkill: () => { c++; return { status: 1 }; }, isAlive: () => c === 0,
      snapshot: () => (++n === 1
        ? new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: beforeStart }]])
        : new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: afterStart }]])),
    });
    assert.deepEqual(nullStart, { count: 1, exited: false }, `start ${beforeStart}→${afterStart} 仍在快照中不得误判已退`);
  }
  let goneSnaps = 0, goneCalls = 0;
  const nullGone = await killTreeWin32(root, {
    taskkill: () => { goneCalls++; return { status: 1 }; }, isAlive: () => goneCalls === 0,
    snapshot: () => (++goneSnaps === 1
      ? new Map([[root, { ppid: 1, start: 1000 }], [child, { ppid: root, start: null }]])
      : new Map([[root, { ppid: 1, start: 1000 }]])),
  });
  assert.deepEqual(nullGone, { count: 1, exited: true }, 'start 缺失的后代确已不在后置快照中可判退出');
});

test('Windows 分支：两轮补杀共享单调截止预算，首轮耗尽预算后绝不启动第二轮', async () => {
  const root = process.pid + 1;
  let clock = 0, calls = 0;
  const res = await killTreeWin32(root, {
    taskkillTimeoutMs: 15000, forceWaitMs: 2000, now: () => clock,
    taskkill: timeout => { calls++; assert.ok(timeout <= 17000); clock += 17000; return { status: 1 }; },
    isAlive: () => true,
    snapshot: () => new Map([[root, { ppid: 1, start: 1000 }]]),
    sleep: async ms => { clock += ms; },
  });
  assert.deepEqual(res, { count: 1, exited: false });
  assert.equal(calls, 1);
  assert.ok(clock <= 17000);
});

test('Windows 分支：首轮后 20ms PID 被新进程复用时第二轮 taskkill 0 次调用', async () => {
  const root = process.pid + 1;
  for (const reusedStart of [9000, 1100]) {
    let clock = 0, calls = 0;
    const res = await killTreeWin32(root, {
      forceWaitMs: 200, now: () => clock,
      taskkill: () => { calls++; return { status: 1 }; },
      isAlive: () => true, // 原进程 A 退出后 PID 立即被进程 B 占用，探测恒为真
      snapshot: () => new Map([[root, { ppid: 1, start: clock < 20 ? 1000 : reusedStart }]]),
      sleep: async () => { clock += 20; },
    });
    assert.deepEqual(res, { count: 1, exited: false });
    assert.equal(calls, 1, `启动时刻差 ${reusedStart - 1000}ms 的复用进程 B 严禁补杀`);
  }
});

test('Windows 分支：首轮失败且同实例仍存活时补杀；杀不死时严格返回 exited: false', async () => {
  const root = process.pid + 1;
  const snap = () => new Map([[root, { ppid: 1, start: 1000 }]]);
  let calls = 0;
  const killed = await killTreeWin32(root, {
    forceWaitMs: 80, taskkill: () => ({ status: ++calls === 1 ? 1 : 0 }),
    isAlive: () => calls < 2, snapshot: snap,
  });
  assert.deepEqual(killed, { count: 1, exited: true });
  assert.equal(calls, 2);

  let stuckCalls = 0;
  const stuck = await killTreeWin32(root, {
    forceWaitMs: 60, taskkill: () => { stuckCalls++; return { status: 1 }; },
    isAlive: () => true, snapshot: snap,
  });
  assert.deepEqual(stuck, { count: 1, exited: false });
  assert.equal(stuckCalls, 2);

  let notFoundCalls = 0;
  const alreadyGone = await killTreeWin32(root, {
    taskkill: () => { notFoundCalls++; return { status: 128 }; }, isAlive: () => false, snapshot: snap,
  });
  assert.deepEqual(alreadyGone, { count: 0, exited: true });
  assert.equal(notFoundCalls, 0);
});

test('上一次尝试留下的半行事件不挡住后面的事件', async t => {
  const w = work(t);
  const j = await w.start('count', { n: 4, failAt: 2 });
  assert.equal((await w.finish(j.jobId)).status, 'failed');
  fs.appendFileSync(path.join(j.dir, 'events.ndjson'), '{"seq":3,"at":');
  await w.resume(j.jobId);
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  assert.deepEqual(readEvents(w.film, j.jobId).events.map(e => [e.seq, e.data.step]), [[1, 1], [2, 2], [3, 3], [4, 4]]);
});

test('任务文件是别处文件的另一个名字时，不读也不接着跑', async t => {
  const w = work(t);
  const vault = path.join(w.film, 'vault.json');
  const secret = JSON.stringify({ status: 'done', attempt: 1, result: '别处的内容', step: 3 });
  fs.writeFileSync(vault, secret);
  const j = await w.start('count', { n: 4, failAt: 2 });
  assert.equal((await w.finish(j.jobId)).status, 'failed');

  const checkpoint = path.join(j.dir, 'checkpoint.json');
  fs.rmSync(checkpoint);
  fs.linkSync(vault, checkpoint);
  await w.resume(j.jobId);
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'failed');
  assert.equal(state.error.code, 'usage.path-escape');
  assert.deepEqual(readEvents(w.film, j.jobId).events.map(e => e.data.step), [1, 2]);

  fs.rmSync(checkpoint);
  const stateFile = path.join(j.dir, 'state.json');
  fs.rmSync(stateFile);
  fs.linkSync(vault, stateFile);
  for (const query of [readJob, readEvents, cancelJob]) assert.throws(() => query(w.film, j.jobId), { code: 'usage.path-escape', exitCode: 2 });
  await assert.rejects(w.resume(j.jobId), { code: 'usage.path-escape' });
  assert.equal(fs.readFileSync(vault, 'utf8'), secret);

  if (process.platform !== 'win32') {
    // 符号链接同样不跟随（Windows 上建文件符号链接要额外权限，这一段只在别的系统上跑）
    fs.rmSync(stateFile);
    fs.symlinkSync(vault, stateFile);
    assert.throws(() => readJob(w.film, j.jobId), { code: 'usage.path-escape' });
  }
});

test('别的机器上跑的任务只看心跳，不看这里的进程号', t => {
  const w = work(t);
  const { jobId, dir } = plant(w.film, 'count', { n: 2 }, { status: 'running', pid: 2 ** 30, host: `${os.hostname()}-elsewhere`, startedAt: new Date().toISOString() });
  fs.writeFileSync(path.join(dir, 'heartbeat'), '');
  assert.equal(readJob(w.film, jobId).status, 'running');
  fs.utimesSync(path.join(dir, 'heartbeat'), 0, 0);
  assert.equal(readJob(w.film, jobId).status, 'stale');
});

test('上一次留下的进程还在时不让续跑，它们没了才放行', async t => {
  const w = work(t);
  const left = w.track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  const { jobId } = plant(w.film, 'count', { n: 2 }, { status: 'failed', host: os.hostname(), orphans: [{ pid: left.pid, start: processStart(left.pid) }] });
  await assert.rejects(w.resume(jobId), isBusy);
  assert.equal(readJob(w.film, jobId).attempt, 1);
  assert.ok((await killTree(left.pid)).exited);
  await w.resume(jobId);
  const state = await w.finish(jobId);
  assert.equal(state.status, 'done');
  assert.deepEqual(state.orphans, []);
});

test('任务跑着时把任务目录里的名字换成别处文件的另一个名字，也写不到别处', async t => {
  const w = work(t);
  const vault = path.join(w.film, 'vault.txt');
  fs.writeFileSync(vault, '别处的内容');
  const before = fs.statSync(vault).mtimeMs;
  const j = await w.start('stepped', { n: 2 });
  await until(() => readJob(w.film, j.jobId).events === 1);
  // 工作进程正开着的心跳和事件文件，加上「文件名.进程号.tmp」这种猜得到的临时文件名
  const planted = ['heartbeat', 'events.ndjson', `checkpoint.json.${j.pid}.tmp`, `state.json.${j.pid}.tmp`].map(name => path.join(j.dir, name));
  for (const file of planted.slice(0, 2)) fs.rmSync(file);
  for (const file of planted) fs.linkSync(vault, file);
  fs.writeFileSync(path.join(j.dir, 'go1'), '');
  await until(() => JSON.parse(fs.readFileSync(path.join(j.dir, 'checkpoint.json'), 'utf8')).step === 2);
  await sleep(700); // 心跳每半秒一次：等过至少一次
  for (const file of planted) fs.rmSync(file);
  fs.writeFileSync(path.join(j.dir, 'go2'), '');
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  assert.deepEqual(state.result, { count: 2 });
  assert.equal(fs.readFileSync(vault, 'utf8'), '别处的内容');
  assert.equal(fs.statSync(vault).mtimeMs, before);
});

test('父进程先退出、留在工作进程组里的后台进程也一并结束', { skip: process.platform === 'win32' && 'Windows 上父进程一退出，它不带 detached 起的子进程就被系统一并结束，留不下这样的进程' }, async t => {
  const w = work(t);
  const j = await w.start('adopted');
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'done');
  w.track(state.result);
  assert.equal(alive(state.result.pid), false);
});

test('收尾清子进程时再收到结束信号，也清完、记下终态才退出', { skip: process.platform === 'win32' && 'Windows 上没有接得住的结束信号' }, async t => {
  const w = work(t);
  const j = await w.start('stubborn');
  await until(() => readJob(w.film, j.jobId).events === 1);
  const { pid } = readEvents(w.film, j.jobId).events[0].data;
  w.track({ pid });
  await sleep(300); // 子进程不理会结束信号，工作进程这时正等在两秒半的宽限期里
  process.kill(j.pid, 'SIGTERM');
  const state = await w.finish(j.jobId);
  assert.equal(state.status, 'failed');
  assert.equal(state.error.message, '留下子进程后失败');
  assert.deepEqual(state.orphans, []);
  assert.equal(alive(pid), false);
});

test('任务文件被换成管道时查询立刻报错，不会卡住', { skip: process.platform === 'win32' && 'Windows 的文件系统里没有管道文件', timeout: 20000 }, async t => {
  const w = work(t);
  const j = await w.start('count', { n: 1 });
  assert.equal((await w.finish(j.jobId)).status, 'done');
  const events = path.join(j.dir, 'events.ndjson');
  fs.rmSync(events);
  execFileSync('mkfifo', [events]);
  assert.throws(() => readJob(w.film, j.jobId), { code: 'usage.path-escape' });
});

test('任务跑着时把任务目录整个换成指向别处的链接，状态和检查点也不写到别处', { skip: process.platform === 'win32' && 'Windows 不让改名正被进程当作当前目录的目录' }, async t => {
  const w = work(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'film-elsewhere-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  for (const name of ['checkpoint.json', 'state.json']) fs.writeFileSync(path.join(outside, name), '别处的内容');
  const j = await w.start('stepped', { n: 2 });
  await until(() => readJob(w.film, j.jobId).events === 1);
  const moved = path.join(w.film, 'moved');
  fs.renameSync(j.dir, moved);
  fs.symlinkSync(outside, j.dir);
  const stateOf = () => JSON.parse(fs.readFileSync(path.join(moved, 'state.json'), 'utf8'));
  // 任务按它拿到的绝对路径等放行文件：这个路径现在通到别处
  fs.writeFileSync(path.join(j.dir, 'go1'), '');
  await until(() => JSON.parse(fs.readFileSync(path.join(moved, 'checkpoint.json'), 'utf8')).step === 2);
  fs.writeFileSync(path.join(j.dir, 'go2'), '');
  await until(() => stateOf().status !== 'running');
  assert.equal(stateOf().status, 'done');
  assert.deepEqual(stateOf().result, { count: 2 });
  assert.deepEqual(fs.readdirSync(outside).sort(), ['checkpoint.json', 'go1', 'go2', 'state.json'], '别处没有多出文件');
  for (const name of ['checkpoint.json', 'state.json']) assert.equal(fs.readFileSync(path.join(outside, name), 'utf8'), '别处的内容');
  assert.throws(() => readJob(w.film, j.jobId), { code: 'usage.path-escape' }, '查询方不跟着链接走');
});

test('任务目录一开始就是指向别处的链接时，工作进程不开工也不往里写', { skip: process.platform === 'win32' && 'Windows 上建目录链接要特权' }, async t => {
  const w = work(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'film-elsewhere-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const { dir } = plant(w.film, 'count', { n: 1 }, { status: 'queued' });
  for (const name of fs.readdirSync(dir)) fs.renameSync(path.join(dir, name), path.join(outside, name));
  fs.rmdirSync(dir);
  fs.symlinkSync(outside, dir);
  const before = fs.readFileSync(path.join(outside, 'state.json'), 'utf8'), cwd = process.cwd();
  await assert.rejects(runWorker(dir), { code: 'usage.path-escape' });
  assert.equal(process.cwd(), cwd, '当前目录还原');
  assert.equal(fs.readFileSync(path.join(outside, 'state.json'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(outside).sort(), ['job.json', 'state.json']);
});

test('启动锁被换成管道时启动立刻报错，不会卡住', { skip: process.platform === 'win32' && 'Windows 的文件系统里没有管道文件', timeout: 20000 }, async t => {
  const w = work(t);
  fs.mkdirSync(jobsRoot(w.film), { recursive: true });
  execFileSync('mkfifo', [path.join(jobsRoot(w.film), 'launch.lock')]);
  await assert.rejects(w.start('count', { n: 1 }), { code: 'usage.path-escape' });
  assert.deepEqual(listJobs(w.film), []);
});

test('别的机器还握着新鲜的锁时续跑直接报忙：不改状态、不删取消标记；锁过期了才接管', async t => {
  const w = work(t);
  const past = new Date(Date.now() - 60000);
  const { jobId, dir } = plant(w.film, 'count', { n: 1 }, { status: 'running', pid: 4242, host: 'elsewhere', startedAt: past.toISOString() });
  fs.writeFileSync(path.join(dir, 'heartbeat'), ''); fs.utimesSync(path.join(dir, 'heartbeat'), past, past);
  fs.writeFileSync(path.join(dir, 'cancel.json'), '{}');
  const lock = path.join(jobsRoot(w.film), 'active.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: 4242, host: 'elsewhere', started: past.toISOString(), argv: [dir], nonce: 'n' }));
  assert.equal(readJob(w.film, jobId).status, 'stale', '按这里的时钟心跳已经落后');
  const before = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  await assert.rejects(w.resume(jobId), isBusy);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), before, '状态原样');
  assert.ok(fs.existsSync(path.join(dir, 'cancel.json')), '取消标记还在');
  const old = new Date(Date.now() - 6 * 60000); fs.utimesSync(lock, old, old);
  await w.resume(jobId);
  assert.equal((await w.finish(jobId)).status, 'done');
});
