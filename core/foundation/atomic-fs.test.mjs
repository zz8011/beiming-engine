// AI 生成内容标识：无。
// core/foundation/atomic-fs.mjs 的单元测试：并发原子写、零残片、失败路径的清理。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { AtomicWriteError, WINDOWS_TRANSIENT_FS_CODES, atomicTempPath, atomicWriteFile, atomicWriteFileSync, atomicWriteJson, fsRetryRename, fsRetryRenameSync, fsRetryRm, fsRetryRmSync, isAtomicTempName, renameSyncWithRetry } from './atomic-fs.mjs';

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-atomic-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}
const leftovers = async (dir) => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

test('同步原子写保留权限并清理失败的暂存文件', async t => {
  const dir = await tmp(t);
  const file = path.join(dir, 'private');
  atomicWriteFileSync(file, 'first', { mode: 0o600 });
  atomicWriteFileSync(file, 'second');
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.throws(() => atomicWriteFileSync(file, {}), AtomicWriteError);
  assert.throws(() => atomicWriteFileSync(path.join(file, 'sub', 'file'), '', { mkdir: true }), { name: 'AtomicWriteError', stage: 'mkdir' });
  if (process.platform !== 'win32') {
    const mask = process.umask(0o777);
    try { atomicWriteFileSync(file, 'second', { mode: 0o640 }); }
    finally { process.umask(mask); }
    assert.equal((await fs.stat(file)).mode & 0o777, 0o640);
  }
  assert.equal(await fs.readFile(file, 'utf8'), 'second');
  assert.deepEqual(await leftovers(dir), []);
});

test('20 个并发写者写同一个目标：结果恰好是其中一个写者的完整内容，目录里零 .tmp 残片', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  const payloads = Array.from({ length: 20 }, (_, i) => JSON.stringify({ writer: i, pad: `${i}`.repeat(60000) }));
  const results = await Promise.allSettled(payloads.map((data) => atomicWriteFile(target, data)));
  assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
  const final = await fs.readFile(target, 'utf8');
  assert.ok(payloads.includes(final), '最终内容必须逐字节等于某一个写者的完整输入');
  assert.deepEqual(await leftovers(dir), []);
});

test('写到一半时读到的永远是完整文件：读者不会看到半截内容', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  await atomicWriteJson(target, { writer: 0, pad: '0'.repeat(20000) });
  async function read() {
    const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
    assert.ok(Number.isInteger(parsed.writer) && parsed.pad.length >= 20000 && parsed.pad === String(parsed.writer).repeat(parsed.pad.length / String(parsed.writer).length));
  }
  await read();
  let done = false;
  const reader = (async () => {
    while (!done) {
      await read();
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  const writers = (async () => {
    for (let round = 0; round < 12; round++) {
      await Promise.all(Array.from({ length: 20 }, (_, i) => atomicWriteFile(target, JSON.stringify({ writer: i, pad: `${i}`.repeat(20000) }))));
    }
  })().finally(() => { done = true; });
  for (const result of await Promise.allSettled([reader, writers])) if (result.status === 'rejected') throw result.reason;
  assert.deepEqual(await leftovers(dir), []);
});

test('atomicWriteJson：换行结尾的缩进 JSON，读回与写入的值相等', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'nested', 'a', 'b.json');
  assert.equal(await atomicWriteJson(target, { a: 1, list: [1, 2] }, { mkdir: true }), path.resolve(target));
  const text = await fs.readFile(target, 'utf8');
  assert.equal(text, `${JSON.stringify({ a: 1, list: [1, 2] }, null, 2)}\n`);
  assert.deepEqual(JSON.parse(text), { a: 1, list: [1, 2] });
  const circular = { name: 'loop' };
  circular.self = circular;
  await assert.rejects(atomicWriteJson(path.join(dir, 'bad.json'), circular), TypeError);
  await assert.rejects(fs.access(path.join(dir, 'bad.json')), { code: 'ENOENT' });
});

test('临时文件名每次不同、同目录、可识别；目标已存在时 rename 覆盖后内容是新文件', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'a.txt');
  await atomicWriteFile(target, 'old');
  const names = new Set(Array.from({ length: 50 }, () => atomicTempPath(target)));
  assert.equal(names.size, 50);
  for (const name of names) {
    assert.equal(path.dirname(name), path.resolve(dir));
    assert.ok(isAtomicTempName(path.basename(name)), name);
  }
  await atomicWriteFile(target, 'new');
  assert.equal(await fs.readFile(target, 'utf8'), 'new');
  assert.equal(isAtomicTempName('state.json.tmp'), false, '固定名 .tmp 不是原子写的临时文件');
  for (const name of ['evil\nfoo.1-a-000000000000.tmp', '.1-a-000000000000.tmp', 'foo.1-a-000000000000.tmp\n']) assert.equal(isAtomicTempName(name), false);
});

test('fsync 与 close 完成后中止，rename 前直接抛 reason 并清理暂存', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  await fs.writeFile(target, 'old');
  const controller = new AbortController();
  const reason = new Error('abort after close');
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { await close(); controller.abort(reason); };
    return handle;
  });
  const promotion = t.mock.method(fs, 'rename');
  await assert.rejects(atomicWriteFile(target, 'new', { signal: controller.signal }), (err) => err === reason);
  assert.equal(promotion.mock.callCount(), 0);
  assert.equal(await fs.readFile(target, 'utf8'), 'old');
  assert.deepEqual(await leftovers(dir), []);
});

test('写入途中被中止：临时文件被清掉，目标保持旧内容，抛出中止原因', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'a.bin');
  await atomicWriteFile(target, 'old');
  const reason = new Error('stopped mid-write');
  let checks = 0;
  // 只用到 AbortSignal 的公开接口：第一次查（开工前）未中止，第二次查（写完后）已中止，确定性地落在「写到一半」
  const signal = { reason, get aborted() { return ++checks > 1; }, throwIfAborted() { if (this.aborted) throw this.reason; } };
  await assert.rejects(atomicWriteFile(target, Buffer.alloc(4 * 1024 * 1024, 1), { signal }), (err) => {
    assert.ok(err instanceof AtomicWriteError);
    assert.equal(err.stage, 'write');
    assert.equal(err.cause, reason);
    return true;
  });
  assert.equal(await fs.readFile(target, 'utf8'), 'old');
  assert.deepEqual(await leftovers(dir), []);
});

test('开工前就已中止：直接抛出中止原因，不产生任何文件', async (t) => {
  const dir = await tmp(t);
  const ac = new AbortController();
  const reason = new Error('cancelled before start');
  ac.abort(reason);
  await assert.rejects(atomicWriteFile(path.join(dir, 'a.txt'), 'x', { signal: ac.signal }), (err) => err === reason);
  assert.deepEqual(await fs.readdir(dir), []);
});

test('rename 失败（目标是目录）：报 AtomicWriteError，临时文件不残留，原目录内容不变', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'occupied');
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, 'keep.txt'), 'keep');
  await assert.rejects(atomicWriteFile(target, 'data'), (err) => {
    assert.ok(err instanceof AtomicWriteError);
    assert.equal(err.stage, 'rename');
    assert.equal(typeof err.cause.code, 'string');
    return true;
  });
  assert.deepEqual(await fs.readdir(target), ['keep.txt']);
  assert.deepEqual(await leftovers(dir), []);
});

test('open 失败（目录只读）：报 AtomicWriteError 且不留残片', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-atomic-ro-'));
  const locked = path.join(dir, 'locked');
  await fs.mkdir(locked);
  await fs.chmod(locked, 0o500);
  try {
  await assert.rejects(atomicWriteFile(path.join(locked, 'a.txt'), 'x'), (err) => {
    assert.ok(err instanceof AtomicWriteError);
    assert.equal(err.stage, 'open');
    assert.equal(err.code, 'EACCES');
    return true;
  });
    assert.deepEqual(await fs.readdir(locked), []);
  } finally {
    await fs.chmod(locked, 0o700);
    await fsRetryRm(dir, { recursive: true, force: true });
  }
});

test('未显式传 mode 时精确保留已有文件权限，显式 mode 仍用于新文件', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'private.json');
  await fs.writeFile(target, 'old', { mode: 0o600 });
  await fs.chmod(target, 0o600);
  await atomicWriteFile(target, 'new');
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  await fs.chmod(target, 0o666);
  await atomicWriteFile(target, 'newer');
  assert.equal((await fs.stat(target)).mode & 0o777, 0o666, 'chmod 不受 umask 影响');
});

test('open(wx) 遇 EEXIST 不删除别的写者已经创建的临时文件', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  const originalOpen = fs.open;
  let occupied;
  fs.open = async (file, flags, ...rest) => {
    if (flags !== 'wx') return originalOpen(file, flags, ...rest);
    occupied = file;
    await (await originalOpen(file, 'wx')).close();
    await fs.writeFile(file, 'other writer');
    const err = new Error('already exists');
    err.code = 'EEXIST';
    throw err;
  };
  t.after(() => { fs.open = originalOpen; });
  await assert.rejects(atomicWriteFile(target, 'ours', { fsyncDir: false }), (err) => err.code === 'EEXIST');
  assert.equal(await fs.readFile(occupied, 'utf8'), 'other writer');
});

test('Windows NTFS 共享锁只对有界错误码重试 rename，其他平台不吞错', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  const originalRename = fs.rename;
  let calls = 0;
  fs.rename = async (...args) => {
    calls += 1;
    if (calls <= 2) {
      const err = new Error('sharing violation');
      err.code = 'EPERM';
      throw err;
    }
    return originalRename(...args);
  };
  t.after(() => { fs.rename = originalRename; });
  if (process.platform === 'win32') {
    await atomicWriteFile(target, 'complete', { fsyncDir: false });
    assert.equal(calls, 3);
    assert.equal(await fs.readFile(target, 'utf8'), 'complete');
  } else {
    await assert.rejects(atomicWriteFile(target, 'complete', { fsyncDir: false }), (err) => err.stage === 'rename' && err.code === 'EPERM');
    assert.equal(calls, 1);
  }
});

async function windowsAtomicFs() {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    return await import(new URL('./atomic-fs.mjs?windows-backoff', import.meta.url));
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

test('Windows 同步 rename 对目录仅试一次，对共享冲突至多重试八次', async t => {
  const dir = await tmp(t);
  const { atomicWriteFileSync: write } = await windowsAtomicFs();
  const rename = t.mock.method(syncFs, 'renameSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  assert.throws(() => write(dir, 'data'), { name: 'AtomicWriteError', stage: 'rename' });
  assert.equal(rename.mock.callCount(), 1);
  rename.mock.resetCalls();
  assert.throws(() => write(path.join(dir, 'file'), 'data'), { name: 'AtomicWriteError', code: 'EBUSY' });
  assert.equal(rename.mock.callCount(), 9);
  assert.deepEqual(await leftovers(dir), []);
});

test('E-P1-6 renameSyncWithRetry：本机一次成功 + Windows 模拟首次 EPERM/EBUSY 注入后重试成功', async t => {
  const dir = await tmp(t);
  const src = path.join(dir, 'a.tmp'), dst = path.join(dir, 'a');
  // 正例（本机平台）：一次 rename 直接成功
  await fs.writeFile(src, 'payload');
  renameSyncWithRetry(src, dst);
  assert.equal(await fs.readFile(dst, 'utf8'), 'payload');

  // win32 模拟：首次 EPERM / EBUSY 注入失败，重试应成功（engine/offscreen 视频交接路径的原语）
  const { renameSyncWithRetry: winRename } = await windowsAtomicFs();
  const original = syncFs.renameSync;
  for (const code of ['EPERM', 'EBUSY']) {
    let calls = 0;
    syncFs.renameSync = (...args) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error(code), { code });
      return original.apply(syncFs, args);
    };
    try {
      await fs.writeFile(src, 'payload');
      winRename(src, dst);
      assert.equal(calls, 2, `${code} 首次失败应恰好重试一次后成功`);
      assert.equal(await fs.readFile(dst, 'utf8'), 'payload');
    } finally {
      syncFs.renameSync = original;
    }
  }
  assert.deepEqual(await leftovers(dir), []);
  console.log('pos_cases=3 neg_cases=0');
});

test('Windows 重试遇到目录立刻失败，文件的退避可被 abort 唤醒', async (t) => {
  const { renameWithRetry } = await windowsAtomicFs();
  let code;
  const attempt = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error(code), { code }); });
  const inspect = t.mock.method(fs, 'lstat', async () => ({ isDirectory: () => true }));
  for (code of ['EPERM', 'EACCES', 'EBUSY']) {
    attempt.mock.resetCalls();
    await assert.rejects(renameWithRetry('temp', 'target'), { code });
    assert.equal(attempt.mock.callCount(), 1);
  }
  const controller = new AbortController();
  const reason = new Error('stop during retry');
  const sleeping = Promise.withResolvers();
  const sleep = timers.setTimeout;
  const timer = t.mock.method(timers, 'setTimeout', (delay, value, options) => {
    // watchdog: timers.setTimeout mock 占位定时器（由 controller.abort 立即唤醒），非断言尺子
    const pending = sleep(60_000, value, { ...options, ref: false });
    sleeping.resolve(delay);
    return pending;
  });
  syncBuiltinESMExports();
  t.after(() => { timer.mock.restore(); syncBuiltinESMExports(); });
  attempt.mock.resetCalls();
  inspect.mock.mockImplementation(async () => ({ isDirectory: () => false }));
  const result = assert.rejects(renameWithRetry('temp', 'target', controller.signal), (err) => err === reason);
  assert.ok(await sleeping.promise >= 2);
  assert.equal(attempt.mock.callCount(), 9);
  controller.abort(reason);
  await Promise.race([result, new Promise((_, reject) => setImmediate(() => reject(new Error('退避仍在等待定时器'))))]);
  attempt.mock.resetCalls();
  timer.mock.resetCalls();
  timer.mock.mockImplementation(async () => {});
  await assert.rejects(renameWithRetry('temp', 'target'), { code });
  assert.equal(timer.mock.callCount(), 50);
  assert.equal(attempt.mock.callCount(), 1 + 8 + 50);
});

test('Windows 排队取消立刻清理临时文件，第三写者等待第一写者，队尾释放', { timeout: 5000 }, async (t) => {
  const { atomicWriteFile: windowsWrite, renameWithRetry } = await windowsAtomicFs();
  const dir = await tmp(t);
  const target = path.join(dir, 'state.json');
  const release = Promise.withResolvers();
  const entered = [];
  t.mock.method(fs, 'rename', async (from) => {
    entered.push(from);
    if (from === 'first') await release.promise;
  });
  const queued = Promise.withResolvers();
  const controller = new AbortController();
  const listen = controller.signal.addEventListener.bind(controller.signal);
  t.mock.method(controller.signal, 'addEventListener', (...args) => { listen(...args); queued.resolve(); });
  const key = path.resolve(target).toLowerCase();
  const deletes = t.mock.method(Map.prototype, 'delete');
  const first = renameWithRetry('first', path.relative(process.cwd(), target));
  const second = windowsWrite(target, 'second', { signal: controller.signal });
  try {
    await queued.promise;
    assert.equal((await leftovers(dir)).length, 1);
    const reason = new Error('cancel queued writer');
    controller.abort(reason);
    await assert.rejects(second, (err) => err === reason);
    assert.deepEqual(await leftovers(dir), []);
    assert.ok(!deletes.mock.calls.some((call) => call.arguments[0] === key));
    const third = renameWithRetry('third', target);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(entered, ['first']);
    release.resolve();
    await Promise.all([first, third]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(entered, ['first', 'third']);
    const removals = deletes.mock.calls.filter((call) => call.arguments[0] === key);
    assert.equal(removals.length, 1);
    assert.equal(removals[0].this.has(key), false);
  } finally {
    release.resolve();
  }
});

test('Windows 最后一个排队写者中止且无后来写者，前任完成后清除目标键', async (t) => {
  const { renameWithRetry } = await windowsAtomicFs();
  const release = Promise.withResolvers();
  const rename = t.mock.method(fs, 'rename', () => release.promise);
  const target = path.join(await tmp(t), 'tail');
  const deletes = t.mock.method(Map.prototype, 'delete');
  const writer = renameWithRetry('first', target);
  const controller = new AbortController();
  const cancelled = renameWithRetry('last', target, controller.signal);
  controller.abort();
  try {
    await Promise.race([
      assert.rejects(cancelled, (err) => err === controller.signal.reason),
      new Promise((_, reject) => setImmediate(() => reject(new Error('取消仍在等待前任')))),
    ]);
  } finally {
    release.resolve();
    await writer;
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rename.mock.callCount(), 1);
  const key = path.resolve(target).toLowerCase();
  assert.ok(deletes.mock.calls.some((call) => call.arguments[0] === key && !call.this.has(key)));
});

test('undefined JSON、空目标路径与 mkdir 失败都在对应边界明确报错', async (t) => {
  const dir = await tmp(t);
  const target = path.join(dir, 'undefined.json');
  await assert.rejects(atomicWriteJson(target, undefined), TypeError);
  await assert.rejects(fs.access(target), { code: 'ENOENT' });
  await assert.rejects(atomicWriteFile('', 'x'), TypeError);
  await assert.rejects(atomicWriteFile(null, 'x'), TypeError);
  const file = path.join(dir, 'not-a-directory');
  await fs.writeFile(file, 'x');
  await assert.rejects(atomicWriteFile(path.join(file, 'child'), 'x', { mkdir: true }), (err) => {
    assert.ok(err instanceof AtomicWriteError);
    assert.equal(err.stage, 'mkdir');
    return true;
  });
});

test('fsRetryRename/fsRetryRm 同步与异步：仅 win32 瞬态 EPERM/EBUSY/EACCES 指数退避，非 win32 与 ENOENT/EISDIR/ENOSPC fail-closed 零重试', async (t) => {
  const mkErr = (code) => Object.assign(new Error(`sim ${code}`), { code });
  const nonTransient = ['ENOENT', 'EISDIR', 'ENOSPC'];
  const transient = [...WINDOWS_TRANSIENT_FS_CODES];
  let negSamples = 0;

  // 1) win32 瞬态错误：前 2 次失败第 3 次成功，退避单调非递减且有界
  for (const code of transient) {
    let calls = 0; const delays = [];
    fsRetryRenameSync('a', 'b', {
      platform: 'win32',
      renameFn: () => { if (++calls <= 2) throw mkErr(code); },
      lstatFn: () => ({ isDirectory: () => false }),
      sleepSync: (ms) => delays.push(ms),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);

    calls = 0; delays.length = 0;
    await fsRetryRename('a', 'b', {
      platform: 'win32',
      renameFn: async () => { if (++calls <= 2) throw mkErr(code); },
      lstatFn: async () => ({ isDirectory: () => false }),
      sleepFn: async (ms) => delays.push(ms),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);

    calls = 0; delays.length = 0;
    fsRetryRmSync('a', {
      platform: 'win32', recursive: true, force: true,
      rmFn: () => { if (++calls <= 2) throw mkErr(code); },
      sleepSync: (ms) => delays.push(ms),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);

    calls = 0; delays.length = 0;
    await fsRetryRm('a', {
      platform: 'win32', recursive: true, force: true,
      rmFn: async () => { if (++calls <= 2) throw mkErr(code); },
      sleepFn: async (ms) => delays.push(ms),
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);
  }

  // 2) 非 win32（linux / darwin）与非瞬态错（ENOENT/EISDIR/ENOSPC）一律 0 重试、0 等待立即抛出
  for (const platform of ['linux', 'darwin', 'win32']) {
    const codes = platform === 'win32' ? nonTransient : [...transient, ...nonTransient];
    for (const code of codes) {
      for (const op of ['renameSync', 'rename', 'rmSync', 'rm']) {
        let calls = 0, sleeps = 0;
        const expected = mkErr(code);
        if (op === 'renameSync') {
          assert.throws(() => fsRetryRenameSync('a', 'b', { platform, renameFn: () => { calls++; throw expected; }, sleepSync: () => { sleeps++; } }), e => e === expected);
        } else if (op === 'rename') {
          await assert.rejects(() => fsRetryRename('a', 'b', { platform, renameFn: async () => { calls++; throw expected; }, sleepFn: async () => { sleeps++; } }), e => e === expected);
        } else if (op === 'rmSync') {
          assert.throws(() => fsRetryRmSync('a', { platform, rmFn: () => { calls++; throw expected; }, sleepSync: () => { sleeps++; } }), e => e === expected);
        } else {
          await assert.rejects(() => fsRetryRm('a', { platform, rmFn: async () => { calls++; throw expected; }, sleepFn: async () => { sleeps++; } }), e => e === expected);
        }
        assert.equal(calls, 1, `${op} ${platform}/${code} 必须零重试`);
        assert.equal(sleeps, 0, `${op} ${platform}/${code} 不得退避`);
        negSamples += 1;
      }
    }
  }

  // 3) win32 rename 目标是目录时首错即抛
  let dirCalls = 0, dirSleeps = 0;
  assert.throws(() => fsRetryRenameSync('a', 'dir', { platform: 'win32', renameFn: () => { dirCalls++; throw mkErr('EPERM'); }, lstatFn: () => ({ isDirectory: () => true }), sleepSync: () => { dirSleeps++; } }), { code: 'EPERM' });
  assert.equal(dirCalls, 1); assert.equal(dirSleeps, 0); negSamples += 1;

  // 4) 耗尽有界重试后原样抛出，预中止 signal 零调用
  let exhCalls = 0;
  await assert.rejects(() => fsRetryRm('a', { platform: 'win32', maxRetries: 2, rmFn: async () => { exhCalls++; throw mkErr('EBUSY'); }, sleepFn: async () => {} }), { code: 'EBUSY' });
  assert.equal(exhCalls, 3); negSamples += 1;

  // 5) Codex P2-1：recursive:true 在 win32 下自动重试瞬态 ENOTEMPTY；recursive:false、非 win32 与 ENOENT 仍零重试 fail-closed
  let recSyncCalls = 0;
  const recSyncDelays = [];
  fsRetryRmSync('dir', {
    platform: 'win32', recursive: true, force: true,
    rmFn: () => { if (++recSyncCalls <= 2) throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => recSyncDelays.push(ms),
  });
  assert.equal(recSyncCalls, 3);
  assert.deepEqual(recSyncDelays, [10, 20]);

  let recAsyncCalls = 0;
  const recAsyncDelays = [];
  await fsRetryRm('dir', {
    platform: 'win32', recursive: true, force: true,
    rmFn: async () => { if (++recAsyncCalls <= 2) throw mkErr('ENOTEMPTY'); },
    sleepFn: async (ms) => recAsyncDelays.push(ms),
  });
  assert.equal(recAsyncCalls, 3);
  assert.deepEqual(recAsyncDelays, [10, 20]);

  for (const [label, platform, recursive, code] of [
    ['win32-nonrec-enotempty', 'win32', false, 'ENOTEMPTY'],
    ['linux-rec-enotempty', 'linux', true, 'ENOTEMPTY'],
    ['darwin-rec-enotempty', 'darwin', true, 'ENOTEMPTY'],
    ['win32-rec-enoent', 'win32', true, 'ENOENT'],
  ]) {
    let sc = 0, ss = 0, ac2 = 0, as2 = 0;
    assert.throws(() => fsRetryRmSync('t', { platform, recursive, rmFn: () => { sc++; throw mkErr(code); }, sleepSync: () => { ss++; } }), { code }, label);
    assert.equal(sc, 1, `sync ${label} 必须零重试`);
    assert.equal(ss, 0, `sync ${label} 不得退避`);
    await assert.rejects(() => fsRetryRm('t', { platform, recursive, rmFn: async () => { ac2++; throw mkErr(code); }, sleepFn: async () => { as2++; } }), { code }, label);
    assert.equal(ac2, 1, `async ${label} 必须零重试`);
    assert.equal(as2, 0, `async ${label} 不得退避`);
    negSamples += 2;
  }

  // 6) 同步原语不内置阻塞等待：缺省 sleepSync 入口即 fail-closed 抛 TypeError，底层调用零发生
  let noSleeperCalls = 0;
  assert.throws(() => fsRetryRmSync('dir', { platform: 'win32', recursive: true, maxRetries: 2, rmFn: () => { noSleeperCalls++; throw mkErr('ENOTEMPTY'); } }), TypeError);
  assert.equal(noSleeperCalls, 0); negSamples += 1;

  const ac = new AbortController(); ac.abort(new Error('pre-aborted'));
  let sigCalls = 0;
  await assert.rejects(() => fsRetryRename('a', 'b', { platform: 'win32', signal: ac.signal, renameFn: async () => { sigCalls++; } }), /pre-aborted/);
  assert.equal(sigCalls, 0); negSamples += 1;

  t.diagnostic(`fsRetryRename/fsRetryRm fail-closed 负测样本=${negSamples}`);
});

test('同步原语 fail-closed：缺省 sleepSync 入口即抛 TypeError；注入 spy sleeper 后退避序列与调用次数确定可断言', () => {
  const mkErr = (code) => Object.assign(new Error(`sim ${code}`), { code });

  // 缺省 / 非函数 sleepSync：任何平台都在碰文件系统之前抛 TypeError（不空转耗尽重试、不阻塞主线程）
  for (const platform of ['linux', 'win32']) {
    let calls = 0;
    const boom = () => { calls++; throw mkErr('EPERM'); };
    assert.throws(() => fsRetryRenameSync('a', 'b', { platform, renameFn: boom }), TypeError);
    assert.throws(() => fsRetryRmSync('t', { platform, rmFn: boom }), TypeError);
    assert.throws(() => fsRetryRmSync('t', { platform, rmFn: boom, sleepSync: null }), TypeError);
    assert.throws(() => fsRetryRenameSync('a', 'b', { platform, renameFn: boom, sleepSync: 'noop' }), TypeError);
    assert.equal(calls, 0, `${platform} 缺省 sleepSync 时底层调用必须零发生`);
  }

  // 注入 spy sleeper：重试次数不变，退避毫秒序列逐档可断言（与机器快慢无关，不量墙钟）
  let calls = 0; const delays = [];
  fsRetryRmSync('dir', {
    platform: 'win32', recursive: true, maxRetries: 2, baseDelayMs: 15,
    rmFn: () => { if (++calls <= 2) throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => delays.push(ms),
  });
  assert.equal(calls, 3, '注入 spy sleeper 不减少重试次数');
  assert.deepEqual(delays, [15, 30]);

  calls = 0; delays.length = 0;
  fsRetryRenameSync('a', 'b', {
    platform: 'win32', maxRetries: 2, baseDelayMs: 15,
    renameFn: () => { if (++calls <= 2) throw mkErr('EPERM'); },
    lstatFn: () => ({ isDirectory: () => false }),
    sleepSync: (ms) => delays.push(ms),
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [15, 30]);

  // fail-closed：非 win32 与非瞬态错误（ENOENT/EISDIR/ENOSPC）首错即抛，spy sleeper 零调用
  for (const [platform, code] of [['linux', 'EBUSY'], ['darwin', 'EPERM'], ['win32', 'ENOENT'], ['win32', 'EISDIR'], ['win32', 'ENOSPC']]) {
    let c = 0, sleeps = 0;
    assert.throws(() => fsRetryRmSync('t', { platform, recursive: true, rmFn: () => { c++; throw mkErr(code); }, sleepSync: () => { sleeps++; } }), { code });
    assert.equal(c, 1, `${platform}/${code} 必须零重试`);
    assert.equal(sleeps, 0, `${platform}/${code} 不得退避等待`);
  }
});

test('fsRetryRmSync 真实文件系统：递归强删后目标必不存在（实现掏空为 return 即红）', () => {
  const base = syncFs.mkdtempSync(path.join(os.tmpdir(), 'bm-rmreal-'));
  const target = path.join(base, 'tree', 'sub');
  syncFs.mkdirSync(target, { recursive: true });
  syncFs.writeFileSync(path.join(target, 'a.txt'), 'payload');
  // 真实文件系统用例不关心等待时长，注入空 sleeper 让重试保持确定性
  const sleepSync = () => {};
  fsRetryRmSync(target, { recursive: true, force: true, sleepSync });
  assert.equal(syncFs.existsSync(target), false, '被删目录必须不存在');
  assert.equal(syncFs.existsSync(path.join(base, 'tree')), true, '父目录不在本次删除范围内');
  fsRetryRmSync(base, { recursive: true, force: true, sleepSync });
  assert.equal(syncFs.existsSync(base), false, '清理后基目录必须不存在');
});

test('fsRetryRmSync/fsRetryRename 契约：maxDelayMs 封顶指数退避、超限即抛、无 fast-path 分流', async () => {
  const mkErr = (code) => Object.assign(new Error(`sim ${code}`), { code });

  // win32 下每次调用都失败：指数退避 [10,20,40,80] 被 maxDelayMs=25 封顶为 [10,20,25,25]，第 5 次调用后原样抛出
  const delays = [];
  let calls = 0;
  assert.throws(() => fsRetryRmSync('t', {
    platform: 'win32', recursive: true, maxRetries: 4, baseDelayMs: 10, maxDelayMs: 25,
    rmFn: () => { calls += 1; throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => delays.push(ms),
  }), { code: 'ENOTEMPTY' });
  assert.equal(calls, 5, '必须恰好调用 1+maxRetries 次后耗尽');
  assert.deepEqual(delays, [10, 20, 25, 25], '退避必须指数增长且被 maxDelayMs 封顶');

  // 异步 rename 同一条契约（maxDelayMs=12 封顶 [8,12,12]）
  const adelays = [];
  let acalls = 0;
  await assert.rejects(() => fsRetryRename('a', 'b', {
    platform: 'win32', maxRetries: 3, baseDelayMs: 8, maxDelayMs: 12,
    renameFn: async () => { acalls += 1; throw mkErr('EPERM'); },
    lstatFn: async () => ({ isDirectory: () => false }),
    sleepFn: async (ms) => { adelays.push(ms); },
  }), { code: 'EPERM' });
  assert.equal(acalls, 4);
  assert.deepEqual(adelays, [8, 12, 12]);

  // EACCES 在 win32 下同样走有界退避循环并被兑现（不再分流给不重试 EACCES 的原生路径）
  const eaccesDelays = [];
  let eaccesCalls = 0;
  fsRetryRmSync('t', {
    platform: 'win32', recursive: false, maxRetries: 2,
    rmFn: () => { eaccesCalls += 1; if (eaccesCalls <= 2) throw mkErr('EACCES'); },
    sleepSync: (ms) => eaccesDelays.push(ms),
  });
  assert.equal(eaccesCalls, 3, 'EACCES 必须按 retryCodes 重试直至成功');
  assert.deepEqual(eaccesDelays, [10, 20]);
});

test('退避序列：只传 baseDelayMs/maxDelayMs 未传 maxRetries 时按传入上限生成（Codex P2 #5057272799）', async () => {
  const mkErr = (code) => Object.assign(new Error(`sim ${code}`), { code });

  // maxRetries 独立默认（5 次）：base 3 / max 12 → [3, 6, 12, 12, 12]，任何一档都不得超过 maxDelayMs
  const delays = [];
  let calls = 0;
  assert.throws(() => fsRetryRmSync('t', {
    platform: 'win32', recursive: true, baseDelayMs: 3, maxDelayMs: 12,
    rmFn: () => { calls += 1; throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => delays.push(ms),
  }), { code: 'ENOTEMPTY' });
  assert.equal(calls, 6, '未传 maxRetries 时仍按默认 5 次重试有界耗尽');
  assert.deepEqual(delays, [3, 6, 12, 12, 12]);
  assert.ok(delays.every((ms) => ms <= 12), '退避不得越过调用方给的 maxDelayMs');

  // 异步原语同一条契约
  const adelays = [];
  let acalls = 0;
  await assert.rejects(() => fsRetryRm('t', {
    platform: 'win32', recursive: true, baseDelayMs: 3, maxDelayMs: 12,
    rmFn: async () => { acalls += 1; throw mkErr('ENOTEMPTY'); },
    sleepFn: async (ms) => { adelays.push(ms); },
  }), { code: 'ENOTEMPTY' });
  assert.equal(acalls, 6);
  assert.deepEqual(adelays, [3, 6, 12, 12, 12]);

  // 一个参数都不传仍是 [10, 20, 40, 80, 160]；显式 delaysMs 优先于指数生成
  const defaults = [];
  assert.throws(() => fsRetryRmSync('t', {
    platform: 'win32', recursive: true,
    rmFn: () => { throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => defaults.push(ms),
  }), { code: 'ENOTEMPTY' });
  assert.deepEqual(defaults, [10, 20, 40, 80, 160]);

  const explicit = [];
  assert.throws(() => fsRetryRmSync('t', {
    platform: 'win32', recursive: true, delaysMs: [1, 2], baseDelayMs: 3, maxDelayMs: 12,
    rmFn: () => { throw mkErr('ENOTEMPTY'); },
    sleepSync: (ms) => explicit.push(ms),
  }), { code: 'ENOTEMPTY' });
  assert.deepEqual(explicit, [1, 2]);
});
