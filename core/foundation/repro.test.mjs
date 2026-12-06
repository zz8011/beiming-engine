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
  env: { FFMPEG: 'ffmpeg', BEIMING_API_TOKEN: 'tok_never_write', NESTED: { password: 'hunter2', BEIMING_DEBUG: '1' } },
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
  assert.equal(env.env.BEIMING_API_TOKEN, '[已脱敏]');
  assert.equal(env.env.NESTED.password, '[已脱敏]');
  assert.equal(env.env.FFMPEG, 'ffmpeg');
  const trace = (await fs.readFile(path.join(bundle, 'trace.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(trace.map((r) => [r.code, r.token]), [['shot.start', '[已脱敏]'], ['INTERNAL_BUG', undefined]]);
  const tail = await fs.readFile(path.join(bundle, 'stderr.tail'), 'utf8');
  assert.ok(tail.endsWith('TAIL-END') && tail.length <= 4096);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(bundle, 'ir.json'), 'utf8')), payload().ir);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(bundle, 'lock.json'), 'utf8')), payload().lock);
  assert.equal((await fs.stat(path.join(bundle, 'repro.sh'))).mode & 0o777, 0o755);
  assert.equal((await fs.stat(path.join(bundle, 'ir.json'))).mode & 0o222, 0o200, '普通文件不是可执行位 0755');
});

test('repro.sh 能直接执行：回到记录的工作目录，参数原样传给命令', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tmp(t);
  await writeReproBundle(path.join(dir, 'runs', 'run_01', 'x'), payload());
  const result = await runSubprocess(path.join(dir, 'runs', 'run_01', 'x', 'repro', 'repro.sh'), [], { timeoutMs: 20_000 });
  assert.equal(result.exitCode, 0, `stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  assert.deepEqual(JSON.parse(result.stdout), { cwd: path.join(dir, 'runs'), args: ['a b', "it's"] });
});

test('相对工作目录按仓库根解析；绝对路径与坏输入在碰磁盘之前就拒绝', async (t) => {
  const dir = await tmp(t);
  const script = renderReproScript({ ...payload(), cwd: 'films/demo' });
  assert.ok(script.startsWith('#!/bin/sh\n') && script.includes('set -eu'));
  assert.ok(script.includes(`/../../films/demo"`), script);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ cwd: path.resolve(dir) })), (err) => {
    assert.ok(err instanceof ReproPayloadError);
    assert.equal(err.code, 'REPRO_PAYLOAD_INVALID');
    assert.equal(err.problems[0].path, '/cwd');
    return true;
  });
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ argv: ['node', 'a\0b'] })), ReproPayloadError);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ trace: '{not json' })), SyntaxError);
  await assert.rejects(writeReproBundle(path.join(dir, 'runs', 'r'), payload({ lock: undefined })), ReproPayloadError);
  await assert.rejects(fs.access(path.join(dir, 'runs')), { code: 'ENOENT' });
  assert.equal(shellQuote(`a'b c`), `'a'\\''b c'`);
  assert.throws(() => shellQuote('x\0y'), TypeError);
});

test('写到一半失败：删掉本次已写出的文件，不留半套复现包', async (t) => {
  const dir = await tmp(t);
  const runDir = path.join(dir, 'runs', 'run_01');
  await fs.mkdir(path.join(runDir, 'repro', 'trace.ndjson'), { recursive: true }); // 让第 4 个文件的 rename 必然失败
  await assert.rejects(writeReproBundle(runDir, payload()), (err) => err.stage === 'rename');
  assert.deepEqual(await fs.readdir(path.join(runDir, 'repro')), ['trace.ndjson']);
});
