// P1-9：EXR 写线程的在飞 promise 必须全部结算 —— 正常 write()+close()、线程异常退出、单线程故障隔离。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readExr } from './exr.mjs';
import { createExrWriter, writeExrFile } from './exr-worker.mjs';

function spec(width, height) {
  const n = width * height;
  return {
    width,
    height,
    compression: 0,
    channels: {
      'color.R': Float32Array.from({ length: n }, (_, i) => (i % 256) / 256),
      'color.G': Float32Array.from({ length: n }, (_, i) => (i % 128) / 128),
      'color.B': Float32Array.from({ length: n }, (_, i) => (i % 64) / 64),
    },
  };
}

function workDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-exr-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('write() + close()：多线程全部写完并结算，原子发布后目录里零 .tmp 残留', async (t) => {
  const dir = workDir(t);
  const writer = createExrWriter({ workers: 3 });
  const paths = Array.from({ length: 9 }, (_, i) => join(dir, `f${i}.exr`));
  const results = await Promise.all(paths.map((p) => writer.write(p, spec(32, 24))));
  await writer.close();
  for (const [i, r] of results.entries()) {
    assert.ok(r.bytes > 0 && Number.isFinite(r.ms));
    assert.equal(r.bytes, readFileSync(paths[i]).length);
    const decoded = readExr(readFileSync(paths[i]), { requiredChannels: ['color.R', 'color.G', 'color.B'] });
    assert.equal(decoded.width, 32);
    assert.equal(decoded.height, 24);
  }
  assert.deepEqual(readdirSync(dir).sort(), paths.map((p) => p.slice(dir.length + 1)).sort());
  assert.throws(() => writer.write(join(dir, 'late.exr'), spec(4, 4)), (e) => e.code === 'usage.bad-argument');
  await writer.close(); // 幂等
});

test('线程异常退出：在飞的 write 立刻被拒绝，绝不永挂；close() 也照常收尾', async (t) => {
  const dir = workDir(t);
  const writer = createExrWriter({ workers: 1 });
  // 大帧保证 terminate 时编码还在飞
  const inflight = writer.write(join(dir, 'big.exr'), spec(1024, 1024));
  const settled = inflight.then(() => 'resolved', () => 'rejected');
  await writer.workers[0].terminate();
  const outcome = await Promise.race([settled, new Promise((r) => setTimeout(() => r('hung'), 3000))]);
  assert.equal(outcome, 'rejected', '线程被杀后在飞的 promise 必须被拒绝');
  await assert.rejects(() => inflight, /意外退出/);
  await writer.close();
  assert.equal(existsSync(join(dir, 'big.exr')), false, '半截文件不得出现在目标路径上');
  assert.deepEqual(readdirSync(dir), []);
});

test('单线程故障隔离：杀掉一个线程只结掉它自己的在飞任务，其余线程继续写完', async (t) => {
  const dir = workDir(t);
  const writer = createExrWriter({ workers: 2 });
  const doomed = writer.write(join(dir, 'doomed.exr'), spec(1024, 1024)); // cursor 0 → workers[0]
  const doomedSettled = doomed.then(() => 'resolved', () => 'rejected');
  await writer.workers[0].terminate();
  assert.equal(await Promise.race([doomedSettled, new Promise((r) => setTimeout(() => r('hung'), 3000))]), 'rejected');

  const ok = await Promise.all([0, 1, 2].map((i) => writer.write(join(dir, `ok${i}.exr`), spec(16, 16))));
  for (const r of ok) assert.ok(r.bytes > 0);
  await writer.close();
  assert.deepEqual(readdirSync(dir).sort(), ['ok0.exr', 'ok1.exr', 'ok2.exr']);
});

test('writeExrFile 同步直路也是原子发布：失败不留临时文件', (t) => {
  const dir = workDir(t);
  const p = join(dir, 'sync.exr');
  assert.ok(writeExrFile(p, spec(8, 8)) > 0);
  assert.deepEqual(readdirSync(dir), ['sync.exr']);
  assert.throws(() => writeExrFile(join(dir, 'missing', 'x.exr'), spec(8, 8)));
  assert.deepEqual(readdirSync(dir), ['sync.exr']);
});