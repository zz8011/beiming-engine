// 控制面三接口本地默认实现测试：FsJobStore（乐观并发与路径守卫）、LocalFsCas（去重/流式/短写循环/LRU/只读硬链接/隔离拷贝/符号链接守卫/跨进程锁）、
// LocalPullQueue（幂等/匹配/租约/过期回队/持久化/多实例互斥）。每条回归都对着一个会出错的改法：把对应的那行守卫去掉，这条必须红。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  JobInterfaceError,
  checkId,
  createFsJobStore,
  createLocalFsCas,
  createLocalPullQueue,
  exitCodeOf,
  httpStatusOf,
  isRegisteredCode,
} from './index.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 尽量创建符号链接；在无符号链接权限的 Windows 环境返回 false，由调用方走非符号链接分支，保持 0 skip。
function trySymlink(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error.code)) return false;
    throw error;
  }
}

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isPlainError = (error) => error instanceof Error && !(error instanceof JobInterfaceError);
const rejectedCode = (code) => (error) => error instanceof JobInterfaceError && error.code === code;
const blobFileOf = (cas, entry) => path.join(cas.root, 'blobs', entry.sha256.slice(0, 2), entry.sha256);
const POSIX = process.platform !== 'win32';
// 断言一个 0o444 的文件写不进去：root 不看权限位，Windows 上不走只读分支
const assertWriteDenied = (file, what) => {
  if (!POSIX || process.getuid?.() === 0) return;
  assert.throws(() => fs.writeFileSync(file, 'x'), (error) => error.code === 'EACCES', what);
};
const plainError = (pattern) => (error) => isPlainError(error) && pattern.test(error.message);

const LEDGER_URL = new URL('./ledger.mjs', import.meta.url).href;
const INTERFACES_URL = new URL('./interfaces.mjs', import.meta.url).href;
// 起一个子进程占住 lockFile 的锁（锁文件是 lockFile.lock）达 holdMs 毫秒：占住后往 stdout 写一行 held。
const HOLD_LOCK_SCRIPT = `
import fs from 'node:fs';
import { withFileLock } from ${JSON.stringify(LEDGER_URL)};
withFileLock(process.argv[1], () => {
  fs.writeSync(1, 'held\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]));
});
`;
function holdLockElsewhere(t, lockFile, holdMs) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOLD_LOCK_SCRIPT, lockFile, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { child.kill(); });
  const exited = once(child, 'exit');
  const held = new Promise((resolve, reject) => {
    let seen = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      seen += text;
      if (seen.includes('\n')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => { if (!seen.includes('\n')) reject(new Error(`占锁子进程没占上锁就退出了（退出码 ${code}）`)); });
  });
  return { held, exited };
}
// 起一个子进程打开持久化队列：收到 start 后反复 claim 到领空为止，把领到的 jobId 交回来。
const CLAIM_STORM_SCRIPT = `
import { createLocalPullQueue } from ${JSON.stringify(INTERFACES_URL)};
const queue = createLocalPullQueue(process.argv[1], { defaultLeaseMs: 60_000 });
process.send('ready');
process.once('message', async () => {
  const taken = [];
  for (;;) {
    const lease = await queue.claim({ workerId: process.argv[2], pools: ['p'], lanes: ['l'], localityGroup: 'local' });
    if (!lease) break;
    taken.push(lease.jobId);
  }
  process.send({ taken });
});
`;
function claimStormChild(dir, workerId) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', CLAIM_STORM_SCRIPT, dir, workerId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const ready = once(child, 'message');
  const taken = new Promise((resolve, reject) => {
    child.on('message', (message) => { if (message && Array.isArray(message.taken)) resolve(message.taken); });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`认领子进程 ${workerId} 没交回结果就退出了（退出码 ${code}）`)));
  });
  return {
    child,
    async start() {
      await ready;
      child.send('start');
    },
    async collect() {
      const jobIds = await taken;
      child.disconnect();
      assert.deepEqual(await once(child, 'exit'), [0, null], `认领子进程 ${workerId} 应正常退出`);
      return jobIds;
    },
  };
}
// 让 fs.promises.open 交回的句柄每次最多真写 limit 字节（模拟文件系统短写）；report 决定上报的 bytesWritten（不给就如实上报）。
// 交回的函数用来换行为；用完恢复。每次写都让出一轮事件循环，和真写盘一样。
function shortWrites(t) {
  const realOpen = fs.promises.open;
  let behavior = { limit: Infinity, report: null };
  let aborted = false;
  fs.promises.open = async (...args) => {
    const handle = await realOpen(...args);
    const realWrite = handle.write.bind(handle);
    handle.write = async (buffer, offset = 0, length = buffer.byteLength - offset) => {
      if (aborted) throw new Error('测试掐断了句柄');
      const { limit, report } = behavior;
      const { bytesWritten } = await realWrite(buffer, offset, Math.min(length, limit), null);
      await new Promise((resolve) => setImmediate(resolve));
      return { bytesWritten: report ? report({ asked: length, bytesWritten }) : bytesWritten, buffer };
    };
    return handle;
  };
  t.after(() => { fs.promises.open = realOpen; });
  // 掐断之后每次写都会报错。put 若在没有进展时空转，靠这一下让它停下来，测试才能干净地红。
  const abort = () => { aborted = true; };
  // 等待至多 limitMs：到点先掐断句柄，再报错。
  async function within(limitMs, work) {
    let timer;
    try {
      return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => { abort(); reject(new Error(`超过 ${limitMs} 毫秒没有结束`)); }, limitMs); })]);
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.assign((next) => { behavior = next; }, { within });
}
// 本进程活着时，锁文件里写着本进程 pid 的锁不会被当成陈旧锁清掉：用来稳定复现「等锁超时」。
const fakeHeldLock = (t, lockFile) => {
  fs.writeFileSync(lockFile, `${process.pid} ${randomUUID()}\n`);
  t.after(() => fs.rmSync(lockFile, { force: true }));
};

async function readStream(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('错误码登记表与 HTTP 状态前缀表对齐', () => {
  assert.equal(isRegisteredCode('auth.policy-denied'), true);
  assert.equal(isRegisteredCode('busy.lease-expired'), true);
  assert.equal(exitCodeOf('auth.policy-denied'), 4);
  assert.equal(exitCodeOf('busy.lease-expired'), 5);
  assert.equal(httpStatusOf('auth.policy-denied'), 403);
  assert.equal(httpStatusOf('busy.lease-expired'), 409);
  assert.throws(() => new JobInterfaceError('unknown.code', 'x'), TypeError);

  // 认不出的码不抛裸 TypeError：退出码按运行失败计，HTTP 状态按 500
  for (const unknown of [undefined, null, 42, {}, '', 'nope.x']) {
    assert.equal(exitCodeOf(unknown), 1, `exitCodeOf(${String(unknown)})`);
    assert.equal(httpStatusOf(unknown), 500, `httpStatusOf(${String(unknown)})`);
  }
  assert.equal(httpStatusOf('nope.x'), 500);
  assert.equal(exitCodeOf('failure.unregistered-code'), 1);
  assert.equal(httpStatusOf('failure.unregistered-code'), 500, '前缀登记过的码仍按前缀表映射');
  assert.equal(httpStatusOf('busy.unregistered-code'), 409);

});

test('FsJobStore：片子创建、对象与函数补丁递增修订、乐观锁冲突不改盘', async (t) => {
  const store = createFsJobStore(path.join(makeTempDir(t, 'bm-store-'), 'data'));

  const created = await store.createFilm({ id: 'film_01', film: { title: '北冥', fps: 24 }, meta: { owner: 'studio' } });
  assert.deepEqual(created, { id: 'film_01', rev: 1, film: { fps: 24, title: '北冥' }, meta: { owner: 'studio' } });
  assert.deepEqual(await store.getFilm('film_01'), created);
  assert.equal(await store.getFilm('missing_film'), null);

  await assert.rejects(
    () => store.createFilm({ id: 'film_01', film: { title: 'dup' } }),
    (err) => err instanceof JobInterfaceError && err.code === 'busy.rev-conflict',
  );

  const rev2 = await store.putFilmRev('film_01', 1, { frames: 240 });
  assert.equal(rev2.rev, 2);
  assert.deepEqual(rev2.film, { fps: 24, frames: 240, title: '北冥' });

  const rev3 = await store.putFilmRev('film_01', 2, (draft, info) => {
    assert.equal(info.rev, 2);
    draft.shots = ['s01', 's02'];
  });
  assert.equal(rev3.rev, 3);
  assert.deepEqual(rev3.film.shots, ['s01', 's02']);

  const rev4 = await store.putFilmRev('film_01', 3, (draft) => ({ ...draft, title: '北冥·终版' }));
  assert.equal(rev4.rev, 4);
  assert.equal(rev4.film.title, '北冥·终版');

  const filePath = path.join(store.root, 'films', 'film_01.json');
  const beforeDisk = fs.readFileSync(filePath, 'utf8');
  await assert.rejects(
    () => store.putFilmRev('film_01', 2, { title: '过期写入' }),
    (err) => err instanceof JobInterfaceError && err.code === 'busy.rev-conflict' && err.latestRev === 4,
  );
  assert.equal(fs.readFileSync(filePath, 'utf8'), beforeDisk, '修订号冲突时不得改盘');

  await assert.rejects(
    () => store.putFilmRev('missing_film', 1, { title: 'x' }),
    (err) => err instanceof JobInterfaceError && err.code === 'usage.bad-argument',
  );

  const [r1, r2] = await Promise.allSettled([
    store.putFilmRev('film_01', 4, { tag: 'a' }),
    store.putFilmRev('film_01', 4, { tag: 'b' }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'busy.rev-conflict');
  assert.equal((await store.getFilm('film_01')).rev, 5);
});

test('FsJobStore：作业状态机、轮次乐观锁、非法标识符与符号链接拒收', async (t) => {
  const dir = makeTempDir(t, 'bm-store-job-');
  const store = createFsJobStore(path.join(dir, 'data'));

  const job = await store.createJob({ id: 'job-01', filmId: 'film_01', kind: 'render', payload: { shot: 's01' }, meta: { lane: 'gpu' } });
  assert.deepEqual(job, { id: 'job-01', filmId: 'film_01', kind: 'render', state: 'queued', attempt: 0, payload: { shot: 's01' }, meta: { lane: 'gpu' } });

  await assert.rejects(
    () => store.createJob({ id: 'job-01', filmId: 'film_01', kind: 'render' }),
    (err) => err.code === 'busy.rev-conflict',
  );

  const running = await store.updateJobState('job-01', 0, { state: 'running', meta: { worker: 'w1' } });
  assert.equal(running.state, 'running');
  assert.equal(running.attempt, 1);
  assert.deepEqual(running.meta, { lane: 'gpu', worker: 'w1' });

  const jobFile = path.join(store.root, 'jobs', 'job-01.json');
  const snapBefore = fs.readFileSync(jobFile, 'utf8');
  await assert.rejects(
    () => store.updateJobState('job-01', 0, { state: 'failed', error: '迟到写入' }),
    (err) => err.code === 'busy.rev-conflict' && err.latestAttempt === 1,
  );
  assert.equal(fs.readFileSync(jobFile, 'utf8'), snapBefore, 'attempt 冲突时不得改盘');

  const done = await store.updateJobState('job-01', 1, { state: 'succeeded', outcome: { frames: 24 } });
  assert.equal(done.state, 'succeeded');
  assert.equal(done.attempt, 1);
  assert.deepEqual(done.outcome, { frames: 24 });

  const explicit = await store.updateJobState('job-01', 1, { state: 'failed', nextAttempt: 2, error: new JobInterfaceError('timeout.budget', '超时') });
  assert.equal(explicit.attempt, 2);
  assert.deepEqual(explicit.error, { code: 'timeout.budget', message: '超时' });

  for (const badId of ['', '../etc', 'a/b', '.hidden', '-lead', 'con', 'NUL', 'a'.repeat(65)]) {
    assert.throws(() => checkId(badId), (err) => err.code === 'usage.bad-argument', `应拒绝非法 id：${badId}`);
  }
  await assert.rejects(
    () => store.createFilm({ id: 'bad_json', film: { x: Number.NaN } }),
    (err) => err.code === 'usage.bad-argument',
  );
  await assert.rejects(
    () => store.updateJobState('job-01', 2, { state: 'bogus' }),
    (err) => err.code === 'usage.bad-argument',
  );

  const secret = path.join(dir, 'outside.json');
  fs.writeFileSync(secret, '{"id":"escape","rev":1,"film":{},"meta":{}}\n');
  const linkPath = path.join(store.root, 'films', 'escape.json');
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (trySymlink(secret, linkPath, 'file')) {
    await assert.rejects(() => store.getFilm('escape'), (err) => err.code === 'contract.bad-path');
  } else {
    assert.equal(await store.getFilm('escape'), null);
  }
});

test('FsJobStore：等锁超时报 busy.rev-conflict 且不动盘，作业 meta 必须是普通对象', async (t) => {
  const store = createFsJobStore(path.join(makeTempDir(t, 'bm-store-lock-'), 'data'), { lockTimeoutMs: 40 });
  const created = await store.createJob({ id: 'job-lock', filmId: 'film_01', kind: 'render', meta: { lane: 'gpu' } });
  assert.deepEqual(created.meta, { lane: 'gpu' });

  const jobFile = path.join(store.root, 'jobs', 'job-lock.json');
  const beforeDisk = fs.readFileSync(jobFile, 'utf8');
  const lockFile = `${jobFile}.lock`;
  fakeHeldLock(t, lockFile);
  await assert.rejects(
    () => store.updateJobState('job-lock', 0, { state: 'running' }),
    (err) => err instanceof JobInterfaceError && err.code === 'busy.rev-conflict' && err.cause?.code === 'ETIMEDOUT',
  );
  assert.equal(fs.readFileSync(jobFile, 'utf8'), beforeDisk, '等锁超时不得改盘');
  fs.rmSync(lockFile);

  for (const meta of ['abc', 7, null, [], { nested: Number.NaN }]) {
    await assert.rejects(() => store.createJob({ id: 'job-meta', filmId: 'film_01', kind: 'render', meta }), rejectedCode('usage.bad-argument'), `createJob 应拒收 meta ${JSON.stringify(meta)}`);
    await assert.rejects(() => store.updateJobState('job-lock', 0, { state: 'running', meta }), rejectedCode('usage.bad-argument'), `updateJobState 应拒收 meta ${JSON.stringify(meta)}`);
  }
  assert.equal(await store.getJob('job-meta'), null, 'meta 非法时不落盘');
  assert.equal(fs.readFileSync(jobFile, 'utf8'), beforeDisk);
  assert.throws(() => createFsJobStore(path.join(makeTempDir(t, 'bm-store-timeout-'), 'data'), { lockTimeoutMs: 0 }), rejectedCode('usage.bad-argument'));

  // createJob 交回的就是刚写下去的那份，写完不再回读盘（回读到的可能已是别人改过的版本）：数一数为读而打开作业文件的次数
  const freshFile = path.join(store.root, 'jobs', 'job-fresh.json');
  const realOpenSync = fs.openSync;
  let reads = 0;
  fs.openSync = (file, ...rest) => {
    if (file === freshFile) reads += 1;
    return realOpenSync(file, ...rest);
  };
  let fresh;
  try {
    fresh = await store.createJob({ id: 'job-fresh', filmId: 'film_01', kind: 'render', meta: { a: 1 } });
  } finally {
    fs.openSync = realOpenSync;
  }
  assert.deepEqual(fresh.meta, { a: 1 });
  assert.equal(reads, 0, 'createJob 不得在写入之后回读盘');
  assert.deepEqual(await store.getJob('job-fresh'), fresh, '盘上那份与交回的一致');

  const updated = await store.updateJobState('job-lock', 0, { state: 'running', meta: { worker: 'w1' } });
  assert.deepEqual(updated.meta, { lane: 'gpu', worker: 'w1' });
});

test('LocalFsCas：流式与多输入写入、幂等去重、读取刷新与非法 URI 拒收', async (t) => {
  let now = 1000;
  const dir = makeTempDir(t, 'bm-cas-');
  const cas = createLocalFsCas(path.join(dir, 'cas'), { clock: () => now });

  const raw = Buffer.from('beiming-cas-payload-01');
  const expectedHex = createHash('sha256').update(raw).digest('hex');
  const first = await cas.put(raw, { mime: 'application/octet-stream', localityGroup: 'zone-a' });
  assert.deepEqual(first, {
    uri: `cas://sha256/${expectedHex}`,
    sha256: expectedHex,
    bytes: raw.length,
    mime: 'application/octet-stream',
    localityGroup: 'zone-a',
  });
  assert.equal(await cas.has(first.uri), true);
  assert.equal((await cas.stat(first.uri)).lastAccessMs, 1000);

  now = 2000;
  const fromStream = await cas.put(Readable.from([raw.subarray(0, 8), raw.subarray(8)]), { mime: 'text/plain', localityGroup: 'zone-b' });
  assert.equal(fromStream.uri, first.uri);
  assert.equal(fromStream.mime, 'application/octet-stream', '幂等去重保留首次写入的 mime');
  assert.equal(fromStream.localityGroup, 'zone-a');
  assert.equal((await cas.stat(first.uri)).lastAccessMs, 2000);

  now = 3000;
  const fromUint8 = await cas.put(new Uint8Array(Buffer.from('uint8-body')));
  const fromString = await cas.put('string-body', { mime: 'text/plain' });
  assert.equal(Buffer.compare(await readStream(await cas.getStream(fromUint8.uri)), Buffer.from('uint8-body')), 0);
  assert.equal((await readStream(await cas.getStream(fromString.uri))).toString('utf8'), 'string-body');

  now = 4500;
  const stream = await cas.getStream(first.uri);
  assert.equal(Buffer.compare(await readStream(stream), raw), 0);
  assert.equal((await cas.stat(first.uri)).lastAccessMs, 4500);

  const missingUri = `cas://sha256/${'0'.repeat(64)}`;
  assert.equal(await cas.has(missingUri), false);
  assert.equal(await cas.stat(missingUri), null);
  await assert.rejects(() => cas.getStream(missingUri), (err) => err.code === 'usage.bad-argument');

  for (const badUri of ['cas://md5/abc', `cas://sha256/${'A'.repeat(64)}`, 'cas://sha256/short', 'file:///etc/passwd']) {
    await assert.rejects(() => cas.has(badUri), (err) => err.code === 'usage.bad-argument', `应拒绝非法 URI：${badUri}`);
  }

  const empty = await cas.put(Buffer.alloc(0));
  assert.equal(empty.bytes, 0);
  assert.equal(await cas.has(empty.uri), true);
  assert.equal((await readStream(await cas.getStream(empty.uri))).length, 0);
  await assert.rejects(() => cas.put(12345), (err) => err.code === 'usage.bad-argument');
  await assert.rejects(() => cas.put(Readable.from([{ bad: true }])), (err) => err.code === 'usage.bad-argument');
});

test('LocalFsCas：maxBytes LRU 回收不淘汰新对象、超限不落盘且不留临时文件', async (t) => {
  let now = 10;
  const dir = makeTempDir(t, 'bm-cas-lru-');
  const cas = createLocalFsCas(path.join(dir, 'cas'), { maxBytes: 100, clock: () => now });

  const a = await cas.put(Buffer.alloc(40, 1));
  now = 20;
  const b = await cas.put(Buffer.alloc(40, 2));
  now = 30;
  await readStream(await cas.getStream(a.uri));
  now = 40;
  const c = await cas.put(Buffer.alloc(40, 3));

  assert.equal(await cas.has(a.uri), true, '最近访问过的 A 应保留');
  assert.equal(await cas.has(b.uri), false, '最久未用的 B 应被淘汰');
  assert.equal(await cas.has(c.uri), true, '新写入的 C 应保留');

  now = 50;
  const full = await cas.put(Buffer.alloc(100, 4));
  assert.equal(await cas.has(full.uri), true, '恰好占满预算的新对象绝不被自己淘汰');
  assert.equal(await cas.has(a.uri), false);
  assert.equal(await cas.has(c.uri), false);

  await assert.rejects(
    () => cas.put(Buffer.alloc(101, 5)),
    (err) => err instanceof JobInterfaceError && err.code === 'contract.over-budget',
  );
  await assert.rejects(
    () => cas.put(Readable.from([Buffer.alloc(60, 6), Buffer.alloc(60, 7)])),
    (err) => err instanceof JobInterfaceError && err.code === 'contract.over-budget',
  );
  assert.deepEqual(fs.readdirSync(path.join(cas.root, 'tmp')), [], '超限失败后 tmp 目录不得遗留临时文件');
  assert.equal(await cas.has(full.uri), true, '超限写入失败不得破坏已有对象');
});

test('LocalFsCas：时钟不前进时靠 keep 才不淘汰刚写入的对象', async (t) => {
  // 找两份内容，让后写入的 B 摘要排在先写入的 A 之前：同一时刻只能按 hex 排，没有 keep 的话先被淘汰的正是刚写入的 B
  let first = null;
  let second = null;
  for (let index = 0; second === null; index += 1) {
    const hex = sha256(`same-ts-${index}`);
    if (first === null) first = { index, hex };
    else if (hex < first.hex) second = { index, hex };
  }
  const cas = createLocalFsCas(path.join(makeTempDir(t, 'bm-cas-same-ts-'), 'cas'), { maxBytes: 16, clock: () => 1000 });
  const a = await cas.put(Buffer.from(`same-ts-${first.index}`));
  const b = await cas.put(Buffer.from(`same-ts-${second.index}`));
  assert.ok(a.bytes + b.bytes > 16 && a.bytes <= 16 && b.bytes <= 16);
  assert.ok(b.sha256 < a.sha256, '前提：B 的摘要在排序上排在 A 前面');
  assert.equal(await cas.has(b.uri), true, '刚写入的 B 有 keep 保护，不能被同时间戳的 A 挤掉');
  assert.equal(await cas.has(a.uri), false, '预算只够留一个：被淘汰的是先写入的 A');
});

test('LocalFsCas：短写循环写满、零进展立即拒、落盘长度对不上不发布截断的 blob', { timeout: 10_000 }, async (t) => {
  const dir = makeTempDir(t, 'bm-cas-short-');
  const behave = shortWrites(t);
  const raw = Buffer.from('0123456789');
  const uri = `cas://sha256/${sha256(raw)}`;
  const tmpIsEmpty = (cas) => assert.deepEqual(fs.readdirSync(path.join(cas.root, 'tmp')), [], '失败的 put 不得遗留暂存文件');

  // 文件系统一次只写 5 字节：接着写剩下的，交回的仍是完整内容的摘要
  behave({ limit: 5 });
  const honest = createLocalFsCas(path.join(dir, 'cas-honest'));
  const entry = await honest.put(raw);
  assert.equal(entry.sha256, sha256(raw));
  assert.equal(entry.bytes, 10);
  assert.equal(Buffer.compare(await readStream(await honest.getStream(entry.uri)), raw), 0);
  tmpIsEmpty(honest);

  // 如实上报「一个字节都没写」：立即拒，不空转（去掉零进展守卫这条会转到超时）
  behave({ limit: 0 });
  const stalled = createLocalFsCas(path.join(dir, 'cas-stalled'));
  await assert.rejects(() => behave.within(3_000, stalled.put(raw)), plainError(/没有前进/));
  assert.equal(await stalled.has(uri), false);
  tmpIsEmpty(stalled);

  // 谎报写满了、实际只落了一半：刷盘前核长度，拒且不发布截断的 blob
  behave({ limit: 5, report: ({ asked }) => asked });
  const lying = createLocalFsCas(path.join(dir, 'cas-lying'));
  await assert.rejects(() => lying.put(raw), plainError(/落盘 5 字节，应为 10 字节/));
  assert.equal(await lying.has(uri), false);
  assert.deepEqual(fs.readdirSync(path.join(lying.root, 'blobs')), [], '截断的 blob 不得发布');
  tmpIsEmpty(lying);

  // 空输入不写：摘要与长度都对得上，照常发布
  behave({ limit: 0 });
  const empty = await honest.put(Buffer.alloc(0));
  assert.equal(empty.bytes, 0);
  assert.equal(empty.sha256, sha256(Buffer.alloc(0)));
});

test('LocalFsCas：POSIX 以只读发布、物化硬链接写不坏共享产物；writable 给隔离的可写副本', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-ro-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const entry = await cas.put(Buffer.from('shared-frame-bytes'));
  const blob = blobFileOf(cas, entry);
  const content = () => fs.readFileSync(blob, 'utf8');
  if (POSIX) assert.equal(fs.statSync(blob).mode & 0o777, 0o444, 'blob 以只读发布');
  else assert.notEqual(fs.statSync(blob).mode & 0o200, 0, 'Windows 上 blob 不设只读');

  const d1 = await cas.materializeLocal(entry.uri, path.join(dir, 'w1', 'frame.bin'));
  const d2 = await cas.materializeLocal(entry.uri, path.join(dir, 'w2', 'frame.bin'));
  assert.equal(d1.linked, POSIX);
  assert.equal(d2.linked, POSIX);
  assert.equal(fs.readFileSync(d1.path, 'utf8'), 'shared-frame-bytes');
  assertWriteDenied(d1.path, '默认物化出的文件必须写不进去');
  assert.equal(content(), 'shared-frame-bytes');
  assert.equal((await readStream(await cas.getStream(entry.uri))).toString(), 'shared-frame-bytes');

  // 目标位已是一个 0o444 的文件：照样替换成功
  fs.chmodSync(d1.path, 0o444);
  const again = await cas.materializeLocal(entry.uri, d1.path);
  assert.equal(again.bytes, entry.bytes);
  assert.equal(fs.readFileSync(again.path, 'utf8'), 'shared-frame-bytes');

  // 硬链接退回拷贝：副本同样只读
  const realLinkSync = fs.linkSync;
  fs.linkSync = () => {
    const err = new Error('cross-device link');
    err.code = 'EXDEV';
    throw err;
  };
  let copied;
  try {
    copied = await cas.materializeLocal(entry.uri, path.join(dir, 'w4', 'frame.bin'));
  } finally {
    fs.linkSync = realLinkSync;
  }
  assert.equal(copied.linked, false);
  assertWriteDenied(copied.path, '退回拷贝出的文件也必须写不进去');

  // writable: true 跳过硬链接给隔离的可写副本：改写它，另一个副本与 getStream(uri) 都不受影响
  const writable = await cas.materializeLocal(entry.uri, path.join(dir, 'w3', 'frame.bin'), { writable: true });
  assert.equal(writable.linked, false);
  fs.writeFileSync(writable.path, 'worker-rewrote');
  assert.equal(fs.readFileSync(d2.path, 'utf8'), 'shared-frame-bytes');
  assert.equal(content(), 'shared-frame-bytes');
  assert.equal((await readStream(await cas.getStream(entry.uri))).toString(), 'shared-frame-bytes');
});

test('LocalFsCas：Windows 分支不设只读、物化一律隔离拷贝、只读目标位先清只读再替换（任意平台按 win32 分支跑）', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-win-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });

  const entry = await cas.put(Buffer.from('win-branch'));
  const blob = blobFileOf(cas, entry);
  assert.notEqual(fs.statSync(blob).mode & 0o200, 0, 'Windows 上 blob 不设只读，之后 rmSync 与 renameSync 覆盖都走得通');

  const realLinkSync = fs.linkSync;
  let links = 0;
  fs.linkSync = (...args) => { links += 1; return realLinkSync(...args); };
  t.after(() => { fs.linkSync = realLinkSync; });
  const d1 = await cas.materializeLocal(entry.uri, path.join(dir, 'w1', 'frame.bin'));
  const d2 = await cas.materializeLocal(entry.uri, path.join(dir, 'w2', 'frame.bin'));
  assert.equal(links, 0, 'Windows 上不建硬链接');
  assert.equal(d1.linked, false);
  assert.equal(d2.linked, false);
  fs.writeFileSync(d1.path, 'worker-rewrote');
  assert.equal(fs.readFileSync(d2.path, 'utf8'), 'win-branch', '隔离拷贝：改 d1 不影响 d2');
  assert.equal(fs.readFileSync(blob, 'utf8'), 'win-branch', '隔离拷贝：改 d1 不污染共享产物');

  // 目标位带只读属性时 NTFS 上 rename 覆盖报 EPERM：按这个语义挡 rename，必须先清掉只读才换得上
  const target = path.join(dir, 'w3', 'frame.bin');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'old');
  fs.chmodSync(target, 0o444);
  const realRenameSync = fs.renameSync;
  fs.renameSync = (from, to) => {
    const stat = fs.lstatSync(to, { throwIfNoEntry: false });
    if (stat && !(stat.mode & 0o200)) {
      const err = new Error('EPERM: operation not permitted, rename');
      err.code = 'EPERM';
      throw err;
    }
    return realRenameSync(from, to);
  };
  try {
    const replaced = await cas.materializeLocal(entry.uri, target);
    assert.equal(replaced.linked, false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'win-branch');
  } finally {
    fs.renameSync = realRenameSync;
  }
  assert.deepEqual(fs.readdirSync(path.dirname(target)).filter((name) => name.startsWith('.materialize-')), [], '暂存文件不遗留');
});

test('LocalFsCas：materializeLocal 硬链接、EXDEV 退回拷贝与符号链接拒收', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-mat-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const entry = await cas.put(Buffer.from('frame-rgba-bytes'));

  const dest = path.join(dir, 'work', 'frame.bin');
  const linked = await cas.materializeLocal(entry.uri, dest);
  assert.equal(linked.uri, entry.uri);
  assert.equal(linked.path, path.resolve(dest));
  assert.equal(linked.bytes, entry.bytes);
  assert.equal(linked.linked, POSIX, 'POSIX 走硬链接，Windows 走隔离拷贝');
  assert.equal(fs.readFileSync(dest, 'utf8'), 'frame-rgba-bytes');

  const origLinkSync = fs.linkSync;
  fs.linkSync = () => {
    const err = new Error('cross-device link');
    err.code = 'EXDEV';
    throw err;
  };
  let copied;
  try {
    copied = await cas.materializeLocal(entry.uri, path.join(dir, 'work', 'copy.bin'));
  } finally {
    fs.linkSync = origLinkSync;
  }
  assert.equal(copied.linked, false);
  assert.equal(fs.readFileSync(copied.path, 'utf8'), 'frame-rgba-bytes');
  assertWriteDenied(copied.path, '退回拷贝出的文件也必须写不进去');

  const dirTarget = path.join(dir, 'existing-dir');
  fs.mkdirSync(dirTarget);
  await assert.rejects(() => cas.materializeLocal(entry.uri, dirTarget), (err) => err.code === 'contract.bad-path');

  const dangling = path.join(dir, 'dangling-link');
  if (trySymlink(path.join(dir, 'nonexistent'), dangling, 'file')) {
    await assert.rejects(() => cas.materializeLocal(entry.uri, dangling), (err) => err.code === 'contract.bad-path');
  } else {
    assert.equal(await cas.has(entry.uri), true);
  }

  const fakeHex = 'f'.repeat(64);
  const shardDir = path.join(cas.root, 'blobs', 'ff');
  fs.mkdirSync(shardDir, { recursive: true });
  const target = path.join(dir, 'outside.bin');
  fs.writeFileSync(target, 'secret');
  const blobLink = path.join(shardDir, fakeHex);
  if (trySymlink(target, blobLink, 'file')) {
    const fakeUri = `cas://sha256/${fakeHex}`;
    assert.equal(await cas.has(fakeUri), false);
    assert.equal(await cas.stat(fakeUri), null);
    await assert.rejects(() => cas.getStream(fakeUri), (err) => err.code === 'contract.bad-path');
  } else {
    assert.equal(await cas.has(`cas://sha256/${fakeHex}`), false);
  }
});

test('LocalPullQueue：幂等入队与冲突、FIFO 与能力匹配、心跳续期与过期拒收', async (t) => {
  let now = 10_000;
  const q = createLocalPullQueue(null, { clock: () => now, defaultLeaseMs: 5_000, maxAttempts: 2 });

  const envA = { idempotencyKey: 'key-a', pool: 'render', lane: 'gpu', capsRequired: ['cuda', 'exr'], localityGroup: 'dc1', maxWallMs: 60_000, payload: { b: 2, a: 1 } };
  const first = await q.enqueue(envA);
  assert.equal(first.deduplicated, false);
  assert.equal(first.state, 'queued');

  const dup = await q.enqueue({ ...envA, capsRequired: ['exr', 'cuda', 'cuda'], payload: { a: 1, b: 2 } });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.jobId, first.jobId);

  await assert.rejects(
    () => q.enqueue({ ...envA, maxWallMs: 90_000 }),
    (err) => err instanceof JobInterfaceError && err.code === 'busy.rev-conflict',
  );

  const envB = { idempotencyKey: 'key-b', pool: 'render', lane: 'gpu', capsRequired: ['exr'], localityGroup: 'dc1', maxWallMs: 30_000 };
  const second = await q.enqueue(envB);

  // 缺能力或亲和域不匹配时领不到
  assert.equal(await q.claim({ workerId: 'w0', pools: ['render'], lanes: ['gpu'], caps: ['cuda'], localityGroup: 'dc1' }), null);
  assert.equal(await q.claim({ workerId: 'w0', pools: ['render'], lanes: ['gpu'], caps: ['cuda', 'exr'], localityGroup: 'dc2' }), null);

  // FIFO：同时满足 A 和 B 时先领 A
  const leaseA = await q.claim({ workerId: 'w1', pools: ['render'], lanes: ['gpu'], caps: ['cuda', 'exr'], localityGroup: 'dc1' });
  assert.equal(leaseA.jobId, first.jobId);
  assert.equal(leaseA.attempt, 1);
  assert.equal(leaseA.expiresAt, 15_000);

  // 对外快照不泄露 leaseId
  const snapA = await q.getJob(first.jobId);
  assert.equal(snapA.state, 'leased');
  assert.equal('leaseId' in snapA.lease, false);

  // 边界时刻 clock === expiresAt 仍可心跳续期，并合并去重 partialArtifacts
  now = 15_000;
  const art1 = { uri: `cas://sha256/${'1'.repeat(64)}`, shot: 's01' };
  const art2 = { uri: `cas://sha256/${'2'.repeat(64)}`, shot: 's02' };
  const hb1 = await q.heartbeat(leaseA.leaseId, { progress: { frame: 10 }, partialArtifacts: [art1], extendMs: 4_000 });
  assert.equal(hb1.expiresAt, 19_000);
  assert.deepEqual(hb1.partialArtifacts, [art1]);

  now = 17_000;
  const hb2 = await q.heartbeat(leaseA.leaseId, { partialArtifacts: [art1, art2] });
  assert.equal(hb2.expiresAt, 22_000);
  assert.deepEqual(hb2.partialArtifacts, [art1, art2]);
  assert.deepEqual((await q.getJob(first.jobId)).lease.progress, { frame: 10 }, '未传 progress 时应保留上次进度');

  // 过期后迟到的 heartbeat / complete / fail 一律报 busy.lease-expired 且不得修改状态
  now = 22_001;
  await assert.rejects(() => q.heartbeat(leaseA.leaseId, { progress: { frame: 99 } }), (err) => err.code === 'busy.lease-expired');
  await assert.rejects(() => q.complete(leaseA.leaseId, { done: true }), (err) => err.code === 'busy.lease-expired');
  await assert.rejects(() => q.fail(leaseA.leaseId, 'boom', { retryable: false }), (err) => err.code === 'busy.lease-expired');
  const stillLeased = await q.getJob(first.jobId);
  assert.equal(stillLeased.state, 'leased', '过期拒绝不得静默改变作业状态');
  assert.deepEqual(stillLeased.lease.progress, { frame: 10 });

  // claim 隐式触发 reap：A 回到队尾，先领到队头的 B，再领到重试的 A 且保留 partialArtifacts
  const leaseB = await q.claim({ workerId: 'w2', pools: ['render'], lanes: ['gpu'], caps: ['cuda', 'exr'], localityGroup: 'dc1' });
  assert.equal(leaseB.jobId, second.jobId);

  const leaseA2 = await q.claim({ workerId: 'w2', pools: ['render'], lanes: ['gpu'], caps: ['cuda', 'exr'], localityGroup: 'dc1' });
  assert.equal(leaseA2.jobId, first.jobId);
  assert.equal(leaseA2.attempt, 2);
  assert.notEqual(leaseA2.leaseId, leaseA.leaseId);
  assert.deepEqual(leaseA2.partialArtifacts, [art1, art2], '重试接管应完整保留已冲刷的中间产物');

  // 第 2 轮再次过期（到达 maxAttempts=2）：reap 直接判 failed 且 lastError.code 为 busy.lease-expired
  now = leaseA2.expiresAt + 1;
  const reaped = await q.reapExpiredLeases();
  assert.equal(reaped.reaped.length, 2);
  const failedA = await q.getJob(first.jobId);
  assert.equal(failedA.state, 'failed');
  assert.equal(failedA.lastError.code, 'busy.lease-expired');

  // B 被收回还有轮次（attempt=1 < 2），重新领走并完成
  const leaseB2 = await q.claim({ workerId: 'w3', pools: ['render'], lanes: ['gpu'], caps: ['exr'], localityGroup: 'dc1' });
  assert.equal(leaseB2.jobId, second.jobId);
  const doneB = await q.complete(leaseB2.leaseId, { output: 'cas://sha256/' + '3'.repeat(64) });
  assert.equal(doneB.state, 'succeeded');
  assert.equal((await q.listJobs({ state: 'succeeded' })).length, 1);
  assert.equal((await q.listJobs({ state: 'failed' })).length, 1);

  await assert.rejects(() => q.complete(leaseB2.leaseId, {}), (err) => err.code === 'busy.lease-expired');
});

test('LocalPullQueue：可重试失败回队、不可重试直接失败、磁盘持久化重启恢复', async (t) => {
  let now = 50_000;
  const qDir = path.join(makeTempDir(t, 'bm-queue-disk-'), 'queue');
  const q1 = createLocalPullQueue(qDir, { clock: () => now, defaultLeaseMs: 10_000, maxAttempts: 3 });

  const { jobId } = await q1.enqueue({ idempotencyKey: 'disk-1', pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 5_000 });
  const lease1 = await q1.claim({ workerId: 'w1', pools: ['p'], lanes: ['l'], localityGroup: 'local' });
  const art = { uri: `cas://sha256/${'a'.repeat(64)}` };
  await q1.heartbeat(lease1.leaseId, { progress: 0.4, partialArtifacts: [art] });

  // 模拟进程重启：用同一 queueDir 重新打开队列，租约、进度与中间产物完整恢复
  const q2 = createLocalPullQueue(qDir, { clock: () => now, defaultLeaseMs: 10_000, maxAttempts: 3 });
  const restored = await q2.getJob(jobId);
  assert.equal(restored.state, 'leased');
  assert.deepEqual(restored.partialArtifacts, [art]);

  // 用原有 leaseId 上报可重试失败 → 回队 queued 并保留 partialArtifacts
  const retried = await q2.fail(lease1.leaseId, new JobInterfaceError('failure.source-worker', '短暂掉线'), { retryable: true });
  assert.equal(retried.state, 'queued');
  assert.equal(retried.lastError.code, 'failure.source-worker');
  assert.deepEqual(retried.partialArtifacts, [art]);

  // 重新领走后上报不可重试失败 → 立即 failed
  const lease2 = await q2.claim({ workerId: 'w2', pools: ['p'], lanes: ['l'], localityGroup: 'local' });
  assert.equal(lease2.attempt, 2);
  assert.deepEqual(lease2.partialArtifacts, [art]);
  const terminal = await q2.fail(lease2.leaseId, '脚本错误', { retryable: false });
  assert.equal(terminal.state, 'failed');
  assert.equal(terminal.lastError.message, '脚本错误');

  await assert.rejects(() => q2.enqueue({ pool: 'p' }), (err) => err.code === 'usage.bad-argument');
  await assert.rejects(() => q2.listJobs({ state: 'unknown' }), (err) => err.code === 'usage.bad-argument');

  const brokenDir = path.join(makeTempDir(t, 'bm-queue-broken-'), 'queue');
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, 'queue.json'), '{"format":"wrong","jobs":[]}\n');
  assert.throws(() => createLocalPullQueue(brokenDir), /队列文件损坏/);
});

test('LocalFsCas：构造期与发布前都验 blobs/meta/tmp，回收不吞路径错误，物化不得落进产物库', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-guard-');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);

  // blobs/meta/tmp 是普通文件：构造直接拒，不挪走也不盖掉
  const asFile = path.join(dir, 'as-file');
  fs.mkdirSync(asFile, { recursive: true });
  fs.writeFileSync(path.join(asFile, 'meta'), 'x');
  assert.throws(() => createLocalFsCas(asFile), rejectedCode('contract.bad-path'));
  assert.equal(fs.readFileSync(path.join(asFile, 'meta'), 'utf8'), 'x', '不替调用方动那个文件');

  // 是指向库外的符号链接：同样拒，也不往链接指向的目录里建东西
  const linked = path.join(dir, 'linked');
  fs.mkdirSync(linked);
  const canSymlink = trySymlink(outside, path.join(linked, 'meta'), 'dir');
  if (canSymlink) {
    assert.throws(() => createLocalFsCas(linked), rejectedCode('contract.bad-path'));
    assert.deepEqual(fs.readdirSync(outside), []);
  } else {
    assert.equal(typeof createLocalFsCas(linked).put, 'function');
  }

  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const first = await cas.put(Buffer.from('first'));
  const secondHex = sha256('second');
  const secondUri = `cas://sha256/${secondHex}`;
  const metaDir = path.join(cas.root, 'meta');
  const publishedNothing = async () => {
    assert.equal(await cas.has(secondUri), false);
    assert.equal(fs.existsSync(path.join(cas.root, 'blobs', secondHex.slice(0, 2), secondHex)), false, '被拒的 put 不留孤儿 blob');
    assert.equal(await cas.has(first.uri), true);
    assert.deepEqual(fs.readdirSync(path.join(cas.root, 'tmp')), []);
  };
  // 构造之后 meta 被换成普通文件：发布前再验一次路径链，put 必拒
  fs.renameSync(metaDir, `${metaDir}.moved`);
  fs.writeFileSync(metaDir, 'not a dir');
  await assert.rejects(() => cas.put(Buffer.from('second')), rejectedCode('contract.bad-path'));
  await publishedNothing();
  fs.rmSync(metaDir);
  fs.renameSync(`${metaDir}.moved`, metaDir);

  // 换成指向库外的符号链接：同样拒（不然元数据就被写到了库外）
  if (canSymlink) {
    fs.renameSync(metaDir, `${metaDir}.moved`);
    fs.symlinkSync(outside, metaDir, 'dir');
    await assert.rejects(() => cas.put(Buffer.from('second')), rejectedCode('contract.bad-path'));
    await publishedNothing();
    assert.deepEqual(fs.readdirSync(outside), []);
    fs.unlinkSync(metaDir);
    fs.renameSync(`${metaDir}.moved`, metaDir);
  }
  const second = await cas.put(Buffer.from('second'));
  assert.equal(second.uri, secondUri);

  // 物化目标落在产物库里（已有的 blob、库里尚不存在的路径、库根本身、以 .. 开头的库内文件名如 ..evil）：一律拒，库里的字节完好
  const blobOfFirst = blobFileOf(cas, first);
  for (const inside of [
    blobOfFirst,
    path.join(cas.root, 'blobs', 'zz', 'new.bin'),
    path.join(cas.root, 'tmp', 'x.bin'),
    cas.root,
    path.join(cas.root, '..evil'),
    path.join(cas.root, '..evil', 'nested.bin'),
  ]) {
    await assert.rejects(() => cas.materializeLocal(second.uri, inside), rejectedCode('contract.bad-path'), inside);
  }
  assert.equal(fs.existsSync(path.join(cas.root, '..evil')), false, '库内 ..evil 路径不得落盘');
  // 对照：库外兄弟路径（名以 .. 开头但相对路径以 .. + path.sep 逃出库根）仍允许物化
  const outsideDots = path.join(dir, '..outside.bin');
  const okOutside = await cas.materializeLocal(second.uri, outsideDots);
  assert.equal(fs.readFileSync(okOutside.path, 'utf8'), 'second');
  if (canSymlink) {
    fs.symlinkSync(cas.root, path.join(dir, 'cas-link'), 'dir');
    await assert.rejects(() => cas.materializeLocal(second.uri, path.join(dir, 'cas-link', 'meta', `${second.sha256}.json`)), rejectedCode('contract.bad-path'));
  }
  assert.equal(fs.readFileSync(blobOfFirst, 'utf8'), 'first');
  assert.deepEqual(fs.readdirSync(path.join(cas.root, 'tmp')), []);

  // 暂存文件在落到目标位之前被换成符号链接：拒收，目标位不留东西
  if (canSymlink) {
    const realLinkSync = fs.linkSync;
    fs.linkSync = (source, destination) => fs.symlinkSync(source, destination, 'file');
    try {
      if (POSIX) await assert.rejects(() => cas.materializeLocal(second.uri, path.join(dir, 'swapped.bin')), rejectedCode('contract.bad-path'));
      else fs.linkSync = realLinkSync;
    } finally {
      fs.linkSync = realLinkSync;
    }
    if (POSIX) {
      assert.equal(fs.existsSync(path.join(dir, 'swapped.bin')), false);
      assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith('.materialize-')), []);
    }
  }

  // 目标的上一级是普通文件：ENOTDIR 归一成 contract.bad-path
  const plain = path.join(dir, 'plain');
  fs.writeFileSync(plain, 'x');
  await assert.rejects(() => cas.materializeLocal(second.uri, path.join(plain, 'child.bin')), rejectedCode('contract.bad-path'));
  // 检查之后、建目录之前上一级才变成普通文件（竞态）：ENOTDIR 同样归一成 contract.bad-path
  const child = path.join(plain, 'child.bin');
  const realLstatSync = fs.lstatSync;
  fs.lstatSync = (file, options) => (file === child ? undefined : realLstatSync(file, options));
  try {
    await assert.rejects(() => cas.materializeLocal(second.uri, child), rejectedCode('contract.bad-path'));
  } finally {
    fs.lstatSync = realLstatSync;
  }

  // 回收途中元数据类型不对（目录，或符号链接）：原样上抛 contract.bad-path，不当成「最久没访问」静默回收
  const small = createLocalFsCas(path.join(dir, 'small'), { maxBytes: 20 });
  const old = await small.put(Buffer.alloc(12, 1));
  const metaFile = path.join(small.root, 'meta', `${old.sha256}.json`);
  fs.renameSync(metaFile, `${metaFile}.moved`);
  fs.mkdirSync(metaFile);
  await assert.rejects(() => small.put(Buffer.alloc(12, 2)), rejectedCode('contract.bad-path'));
  assert.equal(await small.has(old.uri), true, '元数据类型不对的旧对象不被回收');
  fs.rmdirSync(metaFile);
  if (canSymlink) {
    fs.symlinkSync(path.join(outside, 'nowhere.json'), metaFile, 'file');
    await assert.rejects(() => small.put(Buffer.alloc(12, 3)), rejectedCode('contract.bad-path'));
    assert.equal(await small.has(old.uri), true);
    fs.unlinkSync(metaFile);
  }
  fs.renameSync(`${metaFile}.moved`, metaFile);
  // 对照：元数据内容损坏的当作最久没访问，先回收它保住刚写入的
  fs.writeFileSync(metaFile, '{broken');
  const fresh = await small.put(Buffer.alloc(12, 4));
  assert.equal(await small.has(old.uri), false);
  assert.equal(await small.has(fresh.uri), true);
});

test('LocalFsCas：getStream 打开后核不出普通文件就拒收并关掉句柄，元数据坏了也不留句柄', async (t) => {
  const cas = createLocalFsCas(path.join(makeTempDir(t, 'bm-cas-fd-'), 'cas'));
  const entry = await cas.put(Buffer.from('fd-check'));
  const blob = blobFileOf(cas, entry);
  const assertClosed = (fd) => assert.throws(() => fs.fstatSync(fd), (error) => error.code === 'EBADF', '拒收时句柄必须关掉');

  // lstat 之后、open 之前 blob 被换成了目录（竞态）：open 交回的句柄核不出普通文件 → contract.bad-path
  const realOpenSync = fs.openSync;
  let openedFd = null;
  fs.openSync = (file, ...rest) => {
    const fd = file === blob ? realOpenSync(path.join(cas.root, 'tmp'), 'r') : realOpenSync(file, ...rest);
    if (file === blob) openedFd = fd;
    return fd;
  };
  try {
    await assert.rejects(() => cas.getStream(entry.uri), rejectedCode('contract.bad-path'));
  } finally {
    fs.openSync = realOpenSync;
  }
  assertClosed(openedFd);

  // 元数据损坏：打开之后读元数据失败，同样不留句柄，也不留下「访问过」的记录
  const metaFile = path.join(cas.root, 'meta', `${entry.sha256}.json`);
  const metaText = fs.readFileSync(metaFile, 'utf8');
  fs.writeFileSync(metaFile, '{broken');
  try {
    await assert.rejects(() => cas.getStream(entry.uri), plainError(/产物元数据损坏|合法 JSON/));
    assert.equal(fs.readFileSync(metaFile, 'utf8'), '{broken', '拒收时不得改写元数据');
  } finally {
    fs.writeFileSync(metaFile, metaText);
  }
  assert.equal((await readStream(await cas.getStream(entry.uri))).toString(), 'fd-check');
});

test('LocalFsCas 与 LocalPullQueue：发布与状态迁移真的在跨进程文件锁里，别的进程占着锁时要等它放行', { timeout: 20_000 }, async (t) => {
  const dir = makeTempDir(t, 'bm-lock-wait-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const casHolder = holdLockElsewhere(t, path.join(cas.root, '.cas'), 600);
  await casHolder.held;
  let started = performance.now();
  const entry = await cas.put(Buffer.from('after-lock'));
  const casWaited = performance.now() - started;
  assert.deepEqual(await casHolder.exited, [0, null]);
  assert.ok(casWaited >= 250, `产物库被别的进程占着锁时 put 必须等它放行，实际等了 ${casWaited.toFixed(1)} 毫秒`);
  assert.equal(await cas.has(entry.uri), true);

  const qDir = path.join(dir, 'queue');
  const queue = createLocalPullQueue(qDir);
  const queueHolder = holdLockElsewhere(t, path.join(qDir, '.queue'), 600);
  await queueHolder.held;
  started = performance.now();
  const { jobId } = await queue.enqueue({ idempotencyKey: 'after-lock', pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 1000 });
  const queueWaited = performance.now() - started;
  assert.deepEqual(await queueHolder.exited, [0, null]);
  assert.ok(queueWaited >= 250, `队列被别的进程占着锁时 enqueue 必须等它放行，实际等了 ${queueWaited.toFixed(1)} 毫秒`);
  assert.equal((await queue.getJob(jobId)).state, 'queued');
});

test('LocalPullQueue：同一目录两个实例经文件锁互斥，认领恰有一方领到、入队互不覆盖', async (t) => {
  const qDir = path.join(makeTempDir(t, 'bm-queue-two-'), 'queue');
  const q1 = createLocalPullQueue(qDir, { defaultLeaseMs: 60_000 });
  const q2 = createLocalPullQueue(qDir, { defaultLeaseMs: 60_000 });
  const envelope = (key) => ({ idempotencyKey: key, pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 1000 });
  const claimArgs = { workerId: 'w', pools: ['p'], lanes: ['l'], localityGroup: 'local' };

  // a 是在 q2 打开之后入的队：q2 必须读盘上最新的一份才领得到；领走之后 q1 再领必须落空
  const a = await q1.enqueue(envelope('a'));
  const leaseA = await q2.claim(claimArgs);
  assert.equal(leaseA.jobId, a.jobId);
  assert.equal(await q1.claim(claimArgs), null, '已被 q2 领走的作业 q1 再领必须落空');

  // 反过来：b 由 q2 入队，q1 领到，q2 落空
  const b = await q2.enqueue(envelope('b'));
  const leaseB = await q1.claim(claimArgs);
  assert.equal(leaseB.jobId, b.jobId);
  assert.equal(await q2.claim(claimArgs), null);

  // 两边同时入队互不覆盖：盘上四条都在，幂等键跨实例照样去重与冲突
  const [c, d, dup] = [await q1.enqueue(envelope('c')), await q2.enqueue(envelope('d')), await q2.enqueue(envelope('c'))];
  assert.equal(c.deduplicated, false);
  assert.equal(d.deduplicated, false);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.jobId, c.jobId);
  await assert.rejects(() => q2.enqueue({ ...envelope('c'), maxWallMs: 2000 }), (err) => err.code === 'busy.rev-conflict' && err.jobId === c.jobId);
  const saved = JSON.parse(fs.readFileSync(path.join(qDir, 'queue.json'), 'utf8'));
  const allIds = [a.jobId, b.jobId, c.jobId, d.jobId].sort();
  assert.deepEqual(saved.jobs.map((job) => job.jobId).sort(), allIds, '盘上不得丢掉任何一方入的队');
  for (const queue of [q1, q2]) {
    assert.deepEqual((await queue.listJobs()).map((job) => job.jobId).sort(), allIds, '读操作读盘上最新的一份');
    assert.deepEqual((await queue.listJobs({ state: 'leased' })).map((job) => job.jobId).sort(), [a.jobId, b.jobId].sort());
  }

  // 一边交的结果与心跳，另一边读得到；租约号只在持有它的那一边有效之外也认（都在盘上）
  const part = { uri: `cas://sha256/${'1'.repeat(64)}` };
  await q1.heartbeat(leaseB.leaseId, { progress: { done: 1 }, partialArtifacts: [part] });
  assert.deepEqual((await q2.getJob(b.jobId)).partialArtifacts, [part]);
  await q2.complete(leaseA.leaseId, { ok: true });
  assert.equal((await q1.getJob(a.jobId)).state, 'succeeded');
  await assert.rejects(() => q1.heartbeat(leaseA.leaseId, {}), rejectedCode('busy.lease-expired'));

  // 等锁超时报 busy.rev-conflict，盘上不动
  const lockFile = path.join(qDir, '.queue.lock');
  const beforeDisk = fs.readFileSync(path.join(qDir, 'queue.json'), 'utf8');
  fakeHeldLock(t, lockFile);
  const impatient = createLocalPullQueue(qDir, { lockTimeoutMs: 40 });
  await assert.rejects(() => impatient.enqueue(envelope('e')), (err) => err.code === 'busy.rev-conflict' && err.cause?.code === 'ETIMEDOUT');
  assert.equal(fs.readFileSync(path.join(qDir, 'queue.json'), 'utf8'), beforeDisk);
});

test('LocalPullQueue：四个进程同时认领，每条作业恰好被领走一次', { timeout: 20_000 }, async (t) => {
  const qDir = path.join(makeTempDir(t, 'bm-queue-storm-'), 'queue');
  const queue = createLocalPullQueue(qDir);
  const jobIds = new Set();
  for (let index = 0; index < 24; index += 1) jobIds.add((await queue.enqueue({ idempotencyKey: `storm-${index}`, pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 1000 })).jobId);

  const workers = ['storm-a', 'storm-b', 'storm-c', 'storm-d'].map((workerId) => {
    const worker = claimStormChild(qDir, workerId);
    t.after(() => { worker.child.kill(); });
    return worker;
  });
  await Promise.all(workers.map((worker) => worker.start()));
  const taken = (await Promise.all(workers.map((worker) => worker.collect()))).flat();
  assert.equal(taken.length, 24, '24 条作业每条恰好被领走一次');
  assert.deepEqual([...new Set(taken)].sort(), [...jobIds].sort());
  assert.equal((await queue.listJobs({ state: 'leased' })).length, 24);
});

// 写访问元数据失败或建流失败时，已经打开的句柄必须关掉再拒收。meta/ 设成只读是真实的 EACCES，
// 但 root 不看权限位、Windows 的只读目录不拦建文件：这两种环境靠 clock 抛错的分支（任意平台都真触发）兜住同一条清理路径。
test('LocalFsCas：getStream 刷访问时间或建流失败时关掉已打开的句柄再拒收，不留泄漏', async (t) => {
  const cas = createLocalFsCas(path.join(makeTempDir(t, 'bm-cas-touch-'), 'cas'));
  const entry = await cas.put(Buffer.from('touch-fail'));
  const blob = blobFileOf(cas, entry);
  const metaDir = path.join(cas.root, 'meta');
  const metaFile = path.join(metaDir, `${entry.sha256}.json`);
  const metaBefore = fs.readFileSync(metaFile, 'utf8');
  // 劫持 openSync 抓住 getStream 打开的句柄号；getStream 在第一个 await 之前就同步打开了 blob，reject 之前号码还没被复用
  const realOpenSync = fs.openSync;
  let openedFd = null;
  fs.openSync = (file, ...rest) => {
    const fd = realOpenSync(file, ...rest);
    if (file === blob) openedFd = fd;
    return fd;
  };
  t.after(() => { fs.openSync = realOpenSync; });
  const assertFailsClosed = async (what, run, rejects) => {
    openedFd = null;
    await assert.rejects(run, rejects, what);
    assert.equal(typeof openedFd, 'number', `${what}：测试没抓到 getStream 打开的句柄`);
    assert.throws(() => fs.fstatSync(openedFd), (error) => error.code === 'EBADF', `${what}：拒收时句柄必须关掉`);
    assert.equal(fs.readFileSync(metaFile, 'utf8'), metaBefore, `${what}：拒收时不得改写元数据`);
  };

  // 分支一：只读的 meta/ 下 atomicWrite 建不了暂存目录（EACCES）；root 与 Windows 跳过，由分支二覆盖同一条路径
  if (POSIX && process.getuid?.() !== 0) {
    fs.chmodSync(metaDir, 0o555);
    try {
      await assertFailsClosed('meta/ 只读', () => cas.getStream(entry.uri), (error) => isPlainError(error) && error.code === 'EACCES');
    } finally {
      fs.chmodSync(metaDir, 0o755);
    }
  }
  // 分支二：clock() 抛错或返回非安全整数，clockNow 在 touch 之前失败
  for (const [clock, rejects] of [
    [() => { throw new Error('clock-exploded'); }, plainError(/clock-exploded/)],
    [() => Number.NaN, rejectedCode('usage.bad-argument')],
  ]) {
    const broken = createLocalFsCas(cas.root, { clock });
    await assertFailsClosed('clock 坏了', () => broken.getStream(entry.uri), rejects);
  }
  // 分支三：createReadStream 同步抛错
  const realCreateReadStream = fs.createReadStream;
  fs.createReadStream = () => { throw new Error('stream-exploded'); };
  try {
    // 建流在刷访问时间之后才失败：元数据已经记了这次访问，这里只核句柄
    openedFd = null;
    await assert.rejects(() => cas.getStream(entry.uri), plainError(/stream-exploded/), 'createReadStream 抛错');
    assert.equal(typeof openedFd, 'number', 'createReadStream 抛错：测试没抓到 getStream 打开的句柄');
    assert.throws(() => fs.fstatSync(openedFd), (error) => error.code === 'EBADF', 'createReadStream 抛错：拒收时句柄必须关掉');
  } finally {
    fs.createReadStream = realCreateReadStream;
  }
  assert.equal((await readStream(await cas.getStream(entry.uri))).toString(), 'touch-fail');
});

// 目标位已经是这个 blob 的硬链接时，POSIX 的 rename(pending, target) 两边是同一个节点：成功返回、什么都不做，
// pending 原样留在盘上。不清理的话，同一个产物每重复物化一次就多一个 .materialize-*.tmp、多一个指向 blob 的链接，磁盘空间收不回。
test('LocalFsCas：同一产物反复物化到已是它硬链接的目标位，不留 .materialize-*.tmp，链接数不涨', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-same-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const entry = await cas.put(Buffer.from('repeat-materialize'));
  const work = path.join(dir, 'work');
  const target = path.join(work, 'frame.bin');
  const leftovers = () => fs.readdirSync(work).filter((name) => name.startsWith('.materialize-'));
  for (let round = 1; round <= 3; round += 1) {
    const result = await cas.materializeLocal(entry.uri, target);
    assert.equal(result.linked, POSIX, `第 ${round} 次物化：POSIX 走硬链接，Windows 走隔离拷贝`);
    assert.equal(fs.readFileSync(target, 'utf8'), 'repeat-materialize', `第 ${round} 次物化后目标位还在且内容完好`);
    assert.deepEqual(leftovers(), [], `第 ${round} 次物化后目录里不留暂存文件`);
  }
  if (POSIX) {
    // 1 个 blob + 1 个 target：残留的 pending 每个都是指向同一节点的链接，会让 nlink 大于 2
    const blobStat = fs.statSync(blobFileOf(cas, entry));
    assert.equal(blobStat.nlink, 2, 'blob 只被自己和目标位两个名字引用');
    assert.equal(fs.statSync(target).ino, blobStat.ino, '目标位确实是 blob 的硬链接：走的是同节点 rename 无操作的那条路径');
  }
  assert.equal((await readStream(await cas.getStream(entry.uri))).toString(), 'repeat-materialize');
});

test('LocalFsCas 与 LocalPullQueue：chmodSync 失败清理 pending、NaN 写入量拦截、loadTable 共享冲突退避重试', async (t) => {
  const dir = makeTempDir(t, 'bm-cas-edge-');
  const cas = createLocalFsCas(path.join(dir, 'cas'));
  const entry = await cas.put(Buffer.from('edge-payload'));

  // copyFileSync 成功后 chmodSync 失败：pending 必须在 finally 里清掉，不得残留 .materialize-*.tmp
  const work = path.join(dir, 'chmod-fail');
  const realChmodSync = fs.chmodSync;
  fs.chmodSync = (file, mode) => {
    if (path.basename(String(file)).startsWith('.materialize-')) {
      const err = new Error('simulated chmod failure');
      err.code = 'EPERM';
      throw err;
    }
    return realChmodSync(file, mode);
  };
  try {
    await assert.rejects(
      () => cas.materializeLocal(entry.uri, path.join(work, 'out.bin'), { writable: true }),
      (err) => err.code === 'EPERM',
    );
  } finally {
    fs.chmodSync = realChmodSync;
  }
  assert.deepEqual(fs.readdirSync(work).filter((name) => name.startsWith('.materialize-')), [], 'chmodSync 失败时不得遗留 pending 暂存文件');

  // put() 零进展守卫：bytesWritten 为 NaN 时同样立即拒绝，不得悄悄退出写循环
  const behave = shortWrites(t);
  behave({ limit: 1, report: () => Number.NaN });
  await assert.rejects(() => cas.put(Buffer.from('nan-write-check')), plainError(/没有前进/));

  // LocalPullQueue.loadTable() 碰到瞬态共享冲突（EBUSY）时退避重试后成功读回队列
  const qDir = path.join(dir, 'queue');
  const q = createLocalPullQueue(qDir);
  const { jobId } = await q.enqueue({ idempotencyKey: 'retry-read', pool: 'p', lane: 'l', capsRequired: [], localityGroup: 'local', maxWallMs: 5_000 });
  const queueFile = path.join(qDir, 'queue.json');
  const realOpenSync = fs.openSync;
  let busyHits = 0;
  fs.openSync = (target, ...rest) => {
    if (target === queueFile && busyHits < 2) {
      busyHits += 1;
      const err = new Error('EBUSY: simulated sharing violation');
      err.code = 'EBUSY';
      throw err;
    }
    return realOpenSync(target, ...rest);
  };
  try {
    const snap = await q.getJob(jobId);
    assert.equal(snap.jobId, jobId);
    assert.equal(busyHits, 2, '应触发两次 EBUSY 并经 retrySharing 退避重试读回');
  } finally {
    fs.openSync = realOpenSync;
  }
});
