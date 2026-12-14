// AI 生成内容标识：无。
// core/foundation/repro.mjs 的单元测试：复现包内容、脱敏、可执行脚本、失败时不留半套。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REPRO_FILES, ReproPayloadError, renderReproScript, shellQuote, writeReproBundle } from './repro.mjs';
import { runSubprocess } from './proc.mjs';

async function tmp(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bm-repro-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const payload = (extra = {}) => ({
  runId: 'run_01',
  ir: { irVersion: '1.0', seed: 7, output: { size: [1920, 1080], fps: '24/1', frames: 48 } },
  lock: { packs: [{ ref: 'basic@1', digest: `sha256:${'a'.repeat(64)}` }] },
  env: { FFMPEG: 'ffmpeg', BEIMING_MINIMAX_KEY: 'tok_never_write', NESTED: { password: 'hunter2', BEIMING_DEBUG: '1' } },
  argv: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }))', 'a b', "it's"],
  cwd: '.',
  trace: [{ ts: '2026-12-06T00:00:00.000Z', level: 'info', code: 'shot.start', token: 'tok_trace' }, { level: 'error', code: 'INTERNAL_BUG' }],
  stderr: 'x'.repeat(6000) + 'TAIL-END',
  ...extra,
});

test('复现包六个文件齐全：env 脱敏、trace 是 NDJSON、stderr 取末 4KB、repro.sh 可执行', async (t) => {
  const dir = await tmp(t);
  const { dir: bundle, files } = await writeReproBundle(path.join(dir, 'runs', 'run_01'), payload());
  assert.equal(bundle, path.join(dir, 'runs', 'run_01', 'repro'));
  assert.deepEqual(files, REPRO_FILES);
  assert.deepEqual((await fs.readdir(bundle)).sort(), [...REPRO_FILES].sort());
  const env = JSON.parse(await fs.readFile(path.join(bundle, 'env.json'), 'utf8'));
  assert.equal(env.runId, 'run_01');
  assert.equal(env.env.BEIMING_MINIMAX_KEY, '[已脱敏]');
  assert.equal(env.env.NESTED.password, '[已脱敏]');
  assert.equal(env.env.FFMPEG, 'ffmpeg');
  const trace = (await fs.readFile(path.join(bundle, 'trace.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(trace.map((r) => [r.code, r.token]), [['shot.start', '[已脱敏]'], ['INTERNAL_BUG', undefined]]);
  const tail = await fs.readFile(path.join(bundle, 'stderr.tail'), 'utf8');
  assert.ok(tail.endsWith('TAIL-END') && tail.length <= 4096);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(bundle, 'ir.json'), 'utf8')), payload().ir);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(bundle, 'lock.json'), 'utf8')), payload().lock);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(bundle, 'repro.sh'))).mode & 0o100, 0o100);
    assert.equal((await fs.stat(path.join(bundle, 'ir.json'))).mode & 0o111, 0, '普通文件不能有执行位（含 umask 0002）');
  }
});

test('repro.sh 能直接执行：回到记录的工作目录，参数原样传给命令', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tmp(t);
  await writeReproBundle(path.join(dir, 'runs', 'run_01'), payload());
  const result = await runSubprocess(path.join(dir, 'runs', 'run_01', 'repro', 'repro.sh'), [], { timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  assert.deepEqual(JSON.parse(result.stdout), { cwd: dir, args: ['a b', "it's"] });
});

test('相对工作目录按仓库根解析；绝对路径与坏输入在碰磁盘之前就拒绝', async (t) => {
  const dir = await tmp(t);
  const script = renderReproScript({ ...payload(), cwd: 'films/demo' });
  assert.ok(script.startsWith('#!/bin/sh\n') && script.includes('set -eu'));
  assert.ok(script.includes(`cd -- "$(dirname -- "$0")/"'../../../films/demo'`), script);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ cwd: path.resolve(dir) })), (err) => {
    assert.ok(err instanceof ReproPayloadError);
    assert.equal(err.code, 'REPRO_PAYLOAD_INVALID');
    assert.equal(err.problems[0].path, '/cwd');
    return true;
  });
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ argv: ['node', 'a\0b'] })), ReproPayloadError);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ trace: '{not json' })), SyntaxError);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ lock: undefined })), ReproPayloadError);
  for (const name of ['ir', 'lock', 'env']) {
    await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ [name]: () => 0 })), ReproPayloadError);
  }
  for (const trace of [[undefined], [Symbol('record')], [{ broken: undefined }], Array(1)]) {
    await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ trace })), ReproPayloadError);
  }
  for (const cwd of ['bad\tpath', 'bad\x01path', 'bad\x7fpath']) assert.throws(() => renderReproScript(payload({ cwd })), ReproPayloadError);
  assert.match(renderReproScript(payload({ argv: ['node', '--', ''] })), /exec 'node' '--' ''\n$/);
  assert.throws(() => renderReproScript(payload({ argv: [''] })), ReproPayloadError);
  await assert.rejects(fs.access(path.join(dir, 'runs')), { code: 'ENOENT' });
  assert.equal(shellQuote(`a'b c`), `'a'\\''b c'`);
  assert.throws(() => shellQuote('x\0y'), TypeError);
});

test('对抗 cwd/rootUp：shell 元字符只是字面路径，反斜杠注入与 .. 逃逸直接拒绝', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tmp(t);
  const hostileCwd = 'films/$(touch pwned)';
  await fs.mkdir(path.join(dir, hostileCwd), { recursive: true });
  const runDir = path.join(dir, 'runs', 'run_01');
  const { dir: bundle } = await writeReproBundle(runDir, payload({ cwd: hostileCwd }));
  const script = await fs.readFile(path.join(bundle, 'repro.sh'), 'utf8');
  assert.ok(script.includes(`/"'../../../${hostileCwd}'`), script);
  const result = await runSubprocess(path.join(bundle, 'repro.sh'), [], { cwd: dir, timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).cwd, path.join(dir, hostileCwd));
  await assert.rejects(fs.access(path.join(dir, 'pwned')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(bundle, 'pwned')), { code: 'ENOENT' });
  const badRoot = '../..\\"; touch pwned; #';
  await assert.rejects(writeReproBundle(path.join(dir, 'other', 'run'), payload({ rootUp: badRoot })), ReproPayloadError);
  for (const cwd of ['../outside', 'a/../../outside', ['C:', 'outside'].join('/'), '/tmp/outside', 'bad\\path', 'bad\npath']) {
    assert.throws(() => renderReproScript(payload({ cwd })), ReproPayloadError, cwd);
  }
  await assert.rejects(fs.access(path.join(dir, 'other')), { code: 'ENOENT' });
});

test('字符串 trace 逐行重序列化脱敏，stderr.tail 落盘前也脱敏', async (t) => {
  const dir = await tmp(t);
  const trace = `${JSON.stringify({ message: 'Bearer abcdefgh', token: 'tok_trace_secret' })}\n${JSON.stringify({ nested: { note: 'sk_live_abcdefgh' } })}`;
  const { dir: bundle } = await writeReproBundle(path.join(dir, 'run'), payload({ trace, stderr: 'x'.repeat(4090) + ' Bearer stderrsecret' }));
  const text = await fs.readFile(path.join(bundle, 'trace.ndjson'), 'utf8');
  const records = text.trim().split('\n').map(JSON.parse);
  assert.equal(records[0].message, 'Bearer [已脱敏]');
  assert.equal(records[0].token, '[已脱敏]');
  assert.equal(records[1].nested.note, '[令牌]');
  const stderr = await fs.readFile(path.join(bundle, 'stderr.tail'), 'utf8');
  assert.ok(!stderr.includes('stderrsecret'));
  assert.ok(stderr.endsWith('Bearer [已脱敏]'));
});

test('暂存写入中途失败：旧复现包逐字节保留，不留下半套或暂存目录', async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, 'runs', 'run_01');
  await writeReproBundle(runDir, payload());
  const bundle = path.join(runDir, 'repro');
  const before = Object.fromEntries(await Promise.all(REPRO_FILES.map(async (name) => [name, await fs.readFile(path.join(bundle, name), 'utf8')])));
  const reason = new Error('stop while staging');
  let checks = 0;
  const signal = { throwIfAborted() { if (++checks > 3) throw reason; } };
  await assert.rejects(writeReproBundle(runDir, payload({ runId: 'replacement' }), { signal }), (err) => err.cause === reason);
  for (const name of REPRO_FILES) assert.equal(await fs.readFile(path.join(bundle, name), 'utf8'), before[name]);
  assert.deepEqual((await fs.readdir(runDir)).sort(), ['repro']);
});

test('成功覆写已有 repro：整套替换，旧包里的额外文件也不会混入新包', async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, 'runs', 'run_01');
  const { dir: bundle } = await writeReproBundle(runDir, payload());
  await fs.writeFile(path.join(bundle, 'old-only.txt'), 'stale');
  await writeReproBundle(runDir, payload({ runId: 'new' }));
  assert.deepEqual((await fs.readdir(bundle)).sort(), [...REPRO_FILES].sort());
  assert.equal(JSON.parse(await fs.readFile(path.join(bundle, 'env.json'), 'utf8')).runId, 'new');
});

test('12 个写者按规范化目录排队，已发布的六个文件持续可读', async (t) => {
  const dir = await tmp(t);
  const { dir: bundle } = await writeReproBundle(dir, payload());
  let done = false;
  const read = async () => {
    const [ir, lock, env, trace, stderr, script] = await Promise.all(REPRO_FILES.map((name) => fs.readFile(path.join(bundle, name), 'utf8')));
    assert.ok(JSON.parse(ir).irVersion && JSON.parse(lock).packs && JSON.parse(env).runId);
    assert.ok(trace.trim().split('\n').every((line) => JSON.parse(line).level));
    assert.ok(stderr.endsWith('TAIL-END') && script.endsWith('\n'));
  };
  await read();
  const reading = (async () => { while (!done) await read(); })();
  const firstWriter = Promise.withResolvers();
  const releaseWriter = Promise.withResolvers();
  let started = 0;
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (target, ...options) => {
    if (target === bundle && ++started === 1) {
      firstWriter.resolve();
      await releaseWriter.promise;
    }
    return lstat(target, ...options);
  });
  const writing = Promise.all(Array.from({ length: 12 }, (_, index) =>
    writeReproBundle(index % 2 ? `${dir}/./` : dir, payload({ runId: String(index) })))).finally(() => { done = true; });
  await firstWriter.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const enteredWhileFirstWasPaused = started;
  releaseWriter.resolve();
  const [reader, writers] = await Promise.allSettled([reading, writing]);
  if (reader.status === 'rejected') throw reader.reason;
  if (writers.status === 'rejected') throw writers.reason;
  assert.equal(enteredWhileFirstWasPaused, 1);
  assert.equal(writers.value.length, 12);
  assert.equal(JSON.parse(await fs.readFile(path.join(bundle, 'env.json'), 'utf8')).runId, '11');
  assert.deepEqual(await fs.readdir(dir), ['repro']);
  assert.deepEqual((await fs.readdir(bundle)).sort(), [...REPRO_FILES].sort());
});

test('从真实父目录和符号链接同时首次发布共用一个队列', async (t) => {
  const parent = await tmp(t);
  const dir = path.join(parent, 'real');
  const alias = path.join(parent, 'alias');
  await fs.mkdir(dir);
  await fs.symlink(dir, alias, 'junction');
  const first = Promise.withResolvers();
  const resolved = Promise.withResolvers();
  const release = Promise.withResolvers();
  let parents = 0;
  let entered = 0;
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (...args) => {
    const canonical = await realpath(...args);
    if (++parents === 2) resolved.resolve();
    return canonical;
  });
  const lstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (path.basename(target) === 'repro' && ++entered === 1) {
      first.resolve();
      await release.promise;
    }
    return lstat(target, ...args);
  });
  const writers = Promise.all([dir, alias].map((run) => writeReproBundle(run, payload())));
  await Promise.all([first.promise, resolved.promise]);
  await new Promise((resolve) => setImmediate(resolve));
  const concurrent = entered;
  release.resolve();
  await writers;
  assert.equal(concurrent, 1);
  assert.deepEqual(await fs.readdir(dir), ['repro']);
});

test('第二次备份时中止，按原 reason 拒绝并逐字节回滚', { skip: process.platform === 'win32' }, async (t) => {
  const run = await tmp(t);
  const { dir } = await writeReproBundle(run, payload());
  const contents = () => Promise.all(REPRO_FILES.map((name) => fs.readFile(path.join(dir, name))));
  const before = await contents();
  const cp = fs.cp;
  const controller = new AbortController();
  const reason = new Error('cancel second backup');
  let backups = 0;
  t.mock.method(fs, 'cp', async (...args) => {
    await cp(...args);
    if (++backups === 2) controller.abort(reason);
  });
  await assert.rejects(writeReproBundle(run, payload({ ir: 'replacement' }), { signal: controller.signal }), (err) => err === reason);
  assert.equal(backups, 2);
  assert.deepEqual(await contents(), before);
  assert.deepEqual(await fs.readdir(run), ['repro']);
});

test('宽松 umask 下覆写复现包保留原权限', { skip: process.platform === 'win32' }, async (t) => {
  const run = await tmp(t);
  const { dir } = await writeReproBundle(run, payload());
  const file = path.join(dir, 'env.json');
  await fs.chmod(file, 0o600);
  const previous = process.umask(0o002);
  try { await writeReproBundle(run, payload({ runId: 'private' })); }
  finally { process.umask(previous); }
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).runId, 'private');
});

test('显式声明 0o755 的 repro.sh 覆写后仍是 0755（0644 -> 0755），没声明权限的普通文件继续继承旧权限', { skip: process.platform === 'win32' }, async (t) => {
  const run = await tmp(t);
  const { dir } = await writeReproBundle(run, payload());
  const script = path.join(dir, 'repro.sh');
  const plain = path.join(dir, 'ir.json');
  await fs.chmod(script, 0o644);
  await fs.chmod(plain, 0o600);
  const previous = process.umask(0o022);
  try { await writeReproBundle(run, payload({ runId: 'explicit-mode' })); }
  finally { process.umask(previous); }
  assert.equal((await fs.stat(script)).mode & 0o777, 0o755, '显式声明的可执行位不能被旧文件的 0644 覆盖');
  assert.equal((await fs.stat(plain)).mode & 0o777, 0o600, '没声明权限的普通文件继续继承旧权限');
});

test('已发布的文件替换中途失败时恢复旧版本，后续写者仍能成功', async (t) => {
  const dir = await tmp(t);
  const { dir: bundle } = await writeReproBundle(dir, payload());
  const rename = fs.rename;
  const reason = new Error('replacement failed');
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === path.join(bundle, 'lock.json')) throw reason;
    return rename(from, to);
  });
  await assert.rejects(writeReproBundle(dir, payload({ ir: { changed: true } })), (err) => err === reason);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(bundle, 'ir.json'), 'utf8')), payload().ir);
  assert.deepEqual(await fs.readdir(dir), ['repro']);
  t.mock.restoreAll();
  const stderr = 'Bearer ' + 'SYNTH_SECRET_987654321' + 'x'.repeat(4096 - 22);
  await writeReproBundle(dir, payload({ stderr }));
  assert.equal(await fs.readFile(path.join(bundle, 'stderr.tail'), 'utf8'), 'Bearer [已脱敏]');
});

test('暂存目录内 6 个复现文件并发直接落盘，不做逐文件串行阻塞与冗余 .tmp rename', async (t) => {
  const dir = await tmp(t);
  let inFlight = 0;
  let peakInFlight = 0;
  const openedNames = [];
  const firstOpened = Promise.withResolvers();
  const release = Promise.withResolvers();
  const origOpen = fs.open;
  t.mock.method(fs, 'open', async (target, ...args) => {
    const base = path.basename(String(target));
    const isStagedFile = REPRO_FILES.includes(base);
    if (isStagedFile) {
      openedNames.push(base);
      if (++inFlight > peakInFlight) peakInFlight = inFlight;
      if (inFlight === 1) firstOpened.resolve();
      await release.promise;
    } else if (args[0] === 'wx' && base.endsWith('.tmp')) {
      assert.fail(`私有暂存目录内不应再创建嵌套临时文件：${base}`);
    }
    try { return await origOpen(target, ...args); }
    finally { if (isStagedFile) inFlight--; }
  });
  const pending = writeReproBundle(path.join(dir, 'runs', 'parallel'), payload());
  await firstOpened.promise;
  await new Promise((resolve) => setImmediate(resolve));
  const concurrent = peakInFlight;
  release.resolve();
  const { dir: bundle } = await pending;
  assert.equal(concurrent, REPRO_FILES.length, '6 个复现文件必须在暂存目录内并发落盘');
  assert.deepEqual(openedNames.sort(), [...REPRO_FILES].sort());
  assert.deepEqual((await fs.readdir(bundle)).sort(), [...REPRO_FILES].sort());
});
