// P1-9：EXR 写线程的在飞 promise 必须全部结算 —— 正常 write()+close()、线程异常退出、单线程故障隔离。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { readExr } from './exr.mjs';
import { createExrWriter, writeExrFile } from './exr-worker.mjs';
import { createCompPool } from './pool.mjs';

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

test('普通 Worker 导入同步 EXR 写出函数后能自行退出', { timeout: 5000 }, async (t) => {
  const source = `import { parentPort } from 'node:worker_threads';
    import { writeExrFile } from ${JSON.stringify(new URL('./exr-worker.mjs', import.meta.url).href)};
    if (typeof writeExrFile === 'function') parentPort.postMessage('ready');`;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`));
  t.after(() => worker.terminate());
  const result = await Promise.all([once(worker, 'message'), once(worker, 'exit')]);
  assert.deepEqual(result, [['ready'], [0]]);
});

test('提交时快照共享通道，并发 close 一起等待最后一次发布', async (t) => {
  const path = join(workDir(t), 'frame.exr');
  const pool = createCompPool({ threads: 1, arenaBytes: 262144 });
  t.after(() => pool.close());
  const writer = createExrWriter();
  const plane = pool.allocFloat32(1024).fill(0.25);
  const write = writer.write(path, { width: 32, height: 32, channels: { R: plane } });
  plane.fill(0.75);
  const first = writer.close(), second = writer.close();
  assert.equal(first, second);
  await second;
  assert.ok(readExr(readFileSync(path)).channels.R.every(value => value === 0.25));
  await write;
});

test('同步 DataCloneError 后 close 能完成', { timeout: 2000 }, async (t) => {
  const writer = createExrWriter();
  await assert.rejects(writer.write(join(workDir(t), 'frame.exr'), { ...spec(1, 1), fn() {} }), { name: 'DataCloneError' });
  await writer.close();
});

test('宿主 --input-type=module 下由真实线程写盘', (t) => {
  const path = join(workDir(t), 'module-mode.exr');
  const source = `import { createExrWriter } from ${JSON.stringify(new URL('./exr-worker.mjs', import.meta.url).href)};
    const writer = createExrWriter(1);
    try { await writer.write(process.argv[1], { width: 1, height: 1, channels: { R: Float32Array.of(0.5) } }); }
    finally { await writer.close(); }`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, path], { encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(readExr(readFileSync(path)).channels.R, Float32Array.of(0.5));
});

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

test('写线程出错透传 worker 侧 err.code（与 writeExrFile 对齐）；原错误没有 code 时不凭空编一个', async (t) => {
  const dir = workDir(t);
  const writer = createExrWriter({ workers: 1 });
  try {
    const missing = join(dir, 'missing', 'x.exr');
    assert.throws(() => writeExrFile(missing, spec(8, 8)), { code: 'ENOENT' });
    await assert.rejects(writer.write(missing, spec(8, 8)), (e) => e instanceof Error && e.code === 'ENOENT' && /^EXR 写出失败：/.test(e.message));
    // writeExr 的参数校验错误本身不带 code：主线程照实交出原消息，不加 code 键
    await assert.rejects(writer.write(join(dir, 'bad.exr'), { width: 0, height: 1, channels: {} }), (e) => e instanceof Error && !Object.hasOwn(e, 'code') && /EXR 写出失败：EXR: 无效尺寸/.test(e.message));
    // 出过错的线程照常可用
    assert.ok((await writer.write(join(dir, 'ok.exr'), spec(8, 8))).bytes > 0);
  } finally { await writer.close(); }
  assert.deepEqual(readdirSync(dir), ['ok.exr'], '失败的写出不留 .tmp');
});
