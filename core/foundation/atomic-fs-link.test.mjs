// AI 生成内容标识：无。
// core/foundation/atomic-fs.mjs atomicLinkNoClobber 的单元测试：不覆盖建硬链、围栏与符号链接 fail-closed、建链后复核、并发唯一赢家。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AtomicWriteError, atomicLinkNoClobber, fsRetryRm } from './atomic-fs.mjs';

async function tmp(t) {
  // macOS 的临时目录本身在符号链接下：围栏按真实路径比较，这里也先取真实路径
  const dir = syncFs.realpathSync(syncFs.mkdtempSync(path.join(os.tmpdir(), 'bm-link-')));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}
const write = (file, data) => fs.writeFile(file, data);
const exists = (file) => fs.lstat(file).then(() => true, () => false);
const link = (source, target, root, opts = {}) => atomicLinkNoClobber(source, target, { root, ...opts });
const rejected = (stage, code) => (err) => err instanceof AtomicWriteError && err.stage === stage && err.code === code;
const errOf = (code) => Object.assign(new Error(code), { code });
// Windows 没有建符号链接的特权时 EPERM：这一条符号链接样本退回普通路径并如实打印，不 skip 整个用例。
async function symlinkOrSkip(target, file, type) {
  try { await fs.symlink(target, file, type); return true; } catch (err) {
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'ENOENT')) { console.log(`[symlink-unavailable] ${type}：本机无法建符号链接，该样本按普通路径断言`); return false; }
    throw err;
  }
}

test('建硬链：与源同一个 inode、源多一个链接计数，返回目标绝对路径', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'AAAA');
  assert.equal(await link(src, dst, root), dst);
  const [a, b] = await Promise.all([fs.stat(src, { bigint: true }), fs.stat(dst, { bigint: true })]);
  assert.equal(b.ino, a.ino);
  assert.equal(a.nlink, 2n);
  assert.equal(await fs.readFile(dst, 'utf8'), 'AAAA');
  assert.deepEqual((await fs.readdir(root)).sort(), ['deliver.mp4', 'master.mp4']);
});

test('目标已存在（另一份母带及其既有硬链）：拒绝且三份内容逐字节完好，源不被多链', async (t) => {
  const root = await tmp(t);
  const master = path.join(root, 'master.mp4');
  const other = path.join(root, 'other.mp4');
  const prev = path.join(root, 'deliver.mp4');
  await write(master, 'MMMM');
  await write(other, 'OOOO');
  await fs.link(other, prev); // 交付位上已有的硬链
  await assert.rejects(link(master, prev, root), rejected('link', 'EEXIST'));
  assert.equal(await fs.readFile(prev, 'utf8'), 'OOOO');
  assert.equal(await fs.readFile(other, 'utf8'), 'OOOO');
  assert.equal(await fs.readFile(master, 'utf8'), 'MMMM');
  assert.equal((await fs.stat(master)).nlink, 1);
  assert.equal((await fs.stat(prev)).nlink, 2);
  // 目标是目录：同样按已存在拒绝
  await fs.mkdir(path.join(root, 'sub'));
  await assert.rejects(link(master, path.join(root, 'sub'), root), rejected('link', 'EEXIST'));
  assert.equal(await exists(path.join(root, 'sub', 'master.mp4')), false);
});

test('目标是符号链接（含悬空）：不跟随、不在它指向的地方落文件，一律按已存在拒绝', async (t) => {
  const root = await tmp(t);
  const master = path.join(root, 'master.mp4');
  const victim = path.join(root, 'victim.mp4');
  const dangling = path.join(root, 'dangling.mp4');
  await write(master, 'MMMM');
  await write(victim, 'VVVV');
  if (!await symlinkOrSkip(path.join(root, 'nowhere.mp4'), dangling, 'file')) {
    await write(dangling, 'legacy'); // 无符号链接权限：占位的普通文件同样必须原样保留
    await assert.rejects(link(master, dangling, root), rejected('link', 'EEXIST'));
    assert.equal(await fs.readFile(dangling, 'utf8'), 'legacy');
    return;
  }
  await assert.rejects(link(master, dangling, root), rejected('link', 'EEXIST'));
  assert.equal(await exists(path.join(root, 'nowhere.mp4')), false);
  await fs.unlink(dangling);
  await symlinkOrSkip(victim, dangling, 'file');
  await assert.rejects(link(master, dangling, root), rejected('link', 'EEXIST'));
  assert.equal(await fs.readFile(victim, 'utf8'), 'VVVV');
  assert.equal((await fs.lstat(dangling)).isSymbolicLink(), true);
});

test('围栏：.. 逃逸、符号链接目录逃逸、围栏外的源一律拒绝，围栏之外不落任何文件；缺 root 直接 TypeError', async (t) => {
  const base = await tmp(t);
  const root = path.join(base, 'film');
  await fs.mkdir(path.join(root, 'out'), { recursive: true });
  const src = path.join(root, 'out', 'final.mp4');
  const outside = path.join(base, 'outside.mp4');
  await write(src, 'MMMM');
  await write(outside, 'XXXX');
  await assert.rejects(link(src, path.join(root, 'out', '..', '..', 'escape.mp4'), root), rejected('fence', 'EOUTSIDE_ROOT'));
  assert.equal(await exists(path.join(base, 'escape.mp4')), false);
  await assert.rejects(link(outside, path.join(root, 'out', 'x.mp4'), root), rejected('fence', 'EOUTSIDE_ROOT'));
  assert.equal(await exists(path.join(root, 'out', 'x.mp4')), false);
  // 目标目录不存在：不代建目录，fail-closed
  await assert.rejects(link(src, path.join(root, 'out', 'nodir', 'x.mp4'), root), rejected('fence', 'ENOENT'));
  for (const bad of [() => atomicLinkNoClobber(src, path.join(root, 'x.mp4')), () => link(src, path.join(root, 'x.mp4'), ' '), () => link('', path.join(root, 'x.mp4'), root)]) {
    await assert.rejects(bad, TypeError);
  }
  if (await symlinkOrSkip(base, path.join(root, 'out', 'escape'), 'dir')) {
    // 围栏里的目录名指向围栏外：解析后的真实位置在 root 之外
    await assert.rejects(link(src, path.join(root, 'out', 'escape', 'stolen.mp4'), root), rejected('fence', 'EOUTSIDE_ROOT'));
    assert.equal(await exists(path.join(base, 'stolen.mp4')), false);
  }
  // 围栏自己也在符号链接下（macOS 临时目录同理）：真实路径对真实路径，正常放行
  const viaLink = path.join(base, 'alias');
  if (await symlinkOrSkip(root, viaLink, 'dir')) {
    await link(path.join(viaLink, 'out', 'final.mp4'), path.join(viaLink, 'out', 'ok.mp4'), viaLink);
    assert.equal((await fs.stat(path.join(root, 'out', 'ok.mp4'))).nlink, 2);
  }
});

test('源是符号链接、目录或不存在：拒绝，目标不产生', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'MMMM');
  if (await symlinkOrSkip(src, path.join(root, 'alias.mp4'), 'file')) {
    await assert.rejects(link(path.join(root, 'alias.mp4'), dst, root), rejected('stat', 'ESOURCE_SYMLINK'));
    assert.equal(await exists(dst), false);
  }
  await fs.mkdir(path.join(root, 'sub'));
  await assert.rejects(link(path.join(root, 'sub'), dst, root), rejected('stat', 'ESOURCE_NOT_FILE'));
  await assert.rejects(link(path.join(root, 'missing.mp4'), dst, root), rejected('stat', 'ENOENT'));
  assert.equal(await exists(dst), false);
});

test('lstat 之后才被别人建出的同名目标（link 报 EEXIST）：按已存在处理，Windows 上也绝不重试', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  await write(src, 'MMMM');
  let calls = 0;
  await assert.rejects(link(src, path.join(root, 'deliver.mp4'), root, {
    platform: 'win32',
    linkFn: async () => { calls += 1; throw errOf('EEXIST'); },
    sleepFn: async () => assert.fail('EEXIST 不得退避重试'),
  }), rejected('link', 'EEXIST'));
  assert.equal(calls, 1);
});

test('Windows 瞬态 EPERM/EBUSY 有界重试后成功；重试耗尽、EXDEV、非 Windows 一律零重试原样报错', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  await write(src, 'MMMM');
  const sleeps = [];
  const transient = ['EPERM', 'EBUSY'];
  const flaky = async (...args) => { const code = transient.shift(); if (code) throw errOf(code); return fs.link(...args); };
  await link(src, path.join(root, 'a.mp4'), root, { platform: 'win32', linkFn: flaky, sleepFn: async (ms) => sleeps.push(ms) });
  assert.equal((await fs.stat(path.join(root, 'a.mp4'))).nlink, 2);
  assert.deepEqual(sleeps, [2, 4]);
  // 重试次数的断言一律显式注入 platform：宿主是 Windows 时默认值就是 win32，「非 win32 零重试」不能靠宿主平台来碰
  let calls = 0;
  const always = async () => { calls += 1; throw errOf('EPERM'); };
  const backoffs = [];
  const sleep = async (ms) => { backoffs.push(ms); };
  await assert.rejects(link(src, path.join(root, 'b.mp4'), root, { platform: 'win32', linkFn: always, sleepFn: sleep }), rejected('link', 'EPERM'));
  assert.equal(calls, 1 + 3, '首次 + 3 次重试后停手');
  assert.deepEqual(backoffs, [2, 4, 6], '退避间隔');
  for (const platform of ['linux', 'darwin']) {
    calls = 0;
    backoffs.length = 0;
    await assert.rejects(link(src, path.join(root, `c-${platform}.mp4`), root, { platform, linkFn: always, sleepFn: sleep }), rejected('link', 'EPERM'));
    assert.equal(calls, 1, `${platform} 零重试`);
    assert.deepEqual(backoffs, [], `${platform} 不得退避`);
  }
  calls = 0;
  backoffs.length = 0;
  await assert.rejects(link(src, path.join(root, 'd.mp4'), root, { platform: 'win32', linkFn: async () => { calls += 1; throw errOf('EXDEV'); }, sleepFn: sleep }), rejected('link', 'EXDEV'));
  assert.equal(calls, 1, 'win32 上非瞬态错误也零重试');
  assert.deepEqual(backoffs, []);
  assert.equal(await exists(path.join(root, 'd.mp4')), false);
});

test('建链后复核：link 实际落下的不是源文件的硬链（别的 inode）就撤掉并报错，不留残片', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'MMMM');
  await assert.rejects(link(src, dst, root, { linkFn: (s, d) => fs.copyFile(s, d) }), rejected('verify', 'ELINK_MISMATCH'));
  assert.equal(await exists(dst), false);
  assert.equal((await fs.stat(src)).nlink, 1);
  if (await symlinkOrSkip(src, path.join(root, 'probe.mp4'), 'file')) {
    await fs.unlink(path.join(root, 'probe.mp4'));
    await assert.rejects(link(src, dst, root, { linkFn: (s, d) => fs.symlink(s, d, 'file') }), rejected('verify', 'ELINK_MISMATCH'));
    assert.equal(await exists(dst), false);
  }
});

test('确定性负测：Windows NTFS 64 位 File ID 超过 Number.MAX_SAFE_INTEGER 截断折叠时，bigint:true 复核必拒收并撤除残片', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'MMMM');
  // 模拟 Windows NTFS 64 位 File Reference Number：(SequenceNumber << 48) | MftRecordNumber
  const srcIno = (0x0100n << 48n) | 100n;
  const dstIno = (0x0100n << 48n) | 101n;
  assert.notEqual(srcIno, dstIno);
  assert.equal(Number(srcIno), Number(dstIno), '边界前提：双精度 Number 会把两枚不同 MFT 记录折叠到同一值');
  const seenBigintFlags = [];
  const lstatFn = async (p, opts) => {
    if (p === src || p === dst) seenBigintFlags.push(Boolean(opts?.bigint));
    const st = await fs.lstat(p, opts);
    const override = p === src ? srcIno : p === dst ? dstIno : undefined;
    if (override !== undefined) {
      Object.defineProperty(st, 'ino', { value: opts?.bigint ? override : Number(override), configurable: true });
    }
    return st;
  };
  await assert.rejects(
    link(src, dst, root, { platform: 'win32', linkFn: (s, d) => fs.copyFile(s, d), lstatFn, sleepFn: async () => {} }),
    rejected('verify', 'ELINK_MISMATCH'),
  );
  assert.deepEqual(seenBigintFlags, [true, false, true], 'stat 与 verify 两阶段必须显式请求 bigint:true');
  assert.equal(await exists(dst), false, '被拒收后不得保留复制文件残片');
  assert.equal((await fs.stat(src, { bigint: true })).nlink, 1n);
  assert.deepEqual(await fs.readdir(root), ['master.mp4']);
});

test('确定性负测（fail-closed 边界）：unsafe Number、ino=0 或 nlink=1 一律按 ELINK_MISMATCH 拒收并清理残片', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'MMMM');
  const unsafeNum = Number((0x0100n << 48n) | 100n);
  assert.equal(Number.isSafeInteger(unsafeNum), false);

  const cases = [
    ['lstat 忽略 bigint 返回不安全 Number', () => ({ ino: unsafeNum, dev: 1, nlink: 2 })],
    ['文件系统返回 ino=0n（无有效 File ID）', () => ({ ino: 0n, dev: 1n, nlink: 2n })],
    ['目标 nlink=1n（非同一文件的硬链计数）', () => ({ ino: 99999n, dev: 1n, nlink: 1n })],
  ];
  for (const [label, makeFields] of cases) {
    const lstatFn = async (p, opts) => {
      const st = await fs.lstat(p, opts);
      if (p === src || p === dst) {
        const fields = makeFields(p);
        for (const [k, v] of Object.entries(fields)) {
          Object.defineProperty(st, k, { value: v, configurable: true });
        }
      }
      return st;
    };
    await assert.rejects(
      link(src, dst, root, { linkFn: (s, d) => fs.copyFile(s, d), lstatFn }),
      rejected('verify', 'ELINK_MISMATCH'),
      label,
    );
    assert.equal(await exists(dst), false, `${label}：必须撤掉残片`);
  }
  assert.deepEqual(await fs.readdir(root), ['master.mp4']);
});

test('已中止的信号：建链前抛出中止原因，什么都不产生', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  await write(src, 'MMMM');
  const ac = new AbortController();
  ac.abort('stop');
  await assert.rejects(link(src, path.join(root, 'deliver.mp4'), root, { signal: ac.signal }), /stop/);
  assert.equal((await fs.stat(src)).nlink, 1);
  assert.equal(await exists(path.join(root, 'deliver.mp4')), false);
});

test('24 个并发写者抢同一个目标名：恰好一个成功，其余全是 EEXIST，目标是源的硬链且目录无残片', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  const dst = path.join(root, 'deliver.mp4');
  await write(src, 'MMMM');
  const results = await Promise.allSettled(Array.from({ length: 24 }, () => link(src, dst, root)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const failures = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
  assert.equal(failures.length, 23);
  for (const err of failures) assert.ok(rejected('link', 'EEXIST')(err), `非 EEXIST 的失败：${err?.message}`);
  const [a, b] = await Promise.all([fs.stat(src, { bigint: true }), fs.stat(dst, { bigint: true })]);
  assert.equal(b.ino, a.ino);
  assert.equal(a.nlink, 2n);
  assert.equal(await fs.readFile(dst, 'utf8'), 'MMMM');
  assert.deepEqual((await fs.readdir(root)).sort(), ['deliver.mp4', 'master.mp4']);
});

test('24 个并发写者各链各的目标名：全部成功，每个都是源的硬链', async (t) => {
  const root = await tmp(t);
  const src = path.join(root, 'master.mp4');
  await write(src, 'MMMM');
  const targets = Array.from({ length: 24 }, (_, i) => path.join(root, `d${i}.mp4`));
  const results = await Promise.allSettled(targets.map((dst) => link(src, dst, root)));
  assert.deepEqual(results.filter((r) => r.status === 'rejected'), []);
  const ino = (await fs.stat(src, { bigint: true })).ino;
  for (const dst of targets) assert.equal((await fs.stat(dst, { bigint: true })).ino, ino);
  assert.equal((await fs.stat(src, { bigint: true })).nlink, 25n);
});
