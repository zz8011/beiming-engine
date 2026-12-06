// AI 生成内容标识：无。
// core/foundation/atomic-fs.mjs 的单元测试：并发原子写、零残片、失败路径的清理。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AtomicWriteError, atomicTempPath, atomicWriteFile, atomicWriteJson, isAtomicTempName } from './atomic-fs.mjs';

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bm-atomic-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const leftovers = async (dir) => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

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
  let reads = 0;
  let done = false;
  const reader = (async () => {
    for (;;) {
      try {
        const parsed = JSON.parse(await fs.readFile(target, 'utf8'));
        assert.ok(Number.isInteger(parsed.writer) && parsed.pad.length >= 20000 && parsed.pad === String(parsed.writer).repeat(parsed.pad.length / String(parsed.writer).length));
        reads += 1;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      await new Promise((resolve) => setImmediate(resolve));
      if (done) break;
    }
  })();
  try {
    for (let round = 0; round < 12; round++) {
      await Promise.all(Array.from({ length: 20 }, (_, i) => atomicWriteFile(target, JSON.stringify({ writer: i, pad: `${i}`.repeat(20000) }))));
    }
  } finally {
    done = true;
    await reader.catch(() => {});
  }
  await reader; // 写者失败时保留原异常；否则读者的断言失败也必须让测试失败
  assert.ok(reads > 0, '读者应当至少读到一次');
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
    await fs.rm(dir, { recursive: true, force: true });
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
