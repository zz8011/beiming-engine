// 离屏出片 · pull-lease/0.1 分布式切片离线单测（PBT、心跳续租、超时回收、坏节点 Fail-Closed 隔离、安全边界、双向线协议互操作；无 GPU，仅真实 FFmpeg 合并项在缺 FFmpeg 时跳过）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertWorkerOutcome, buildLocalWorkerArgv, planShards, mergeAndVerify } from '../../tools/offscreen/farm.mjs';
import { assertShardId, createPullLeaseFarmServer, resolveSafeWorkPath, runPullLeaseWorker, schedulePullLeaseShards } from '../../tools/offscreen/pull-lease-farm.mjs';
import { createLocalFsCas, createLocalPullQueue, createPullLeaseClient, createPullLeaseServer, PullLeaseError } from '../../beiming/jobs/index.mjs';
import { FFMPEG } from '../../engine/render/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FARM = path.join(ROOT, 'tools/offscreen/farm.mjs');
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-farm-pl-'));
const sha256Buf = (buf) => createHash('sha256').update(buf).digest('hex');
const ffmpegOk = spawnSync(FFMPEG(), ['-version'], { stdio: 'ignore' }).status === 0;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const randInt = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

const stubPayload = (extra = {}) => ({
  work: 'tests/offscreen/fixtures/demo-ink.mjs', size: '160x96', width: 160, height: 96, fps: 24, inflight: 2,
  mode: 'pro', encoder: 'x264', pixFmt: 'yuv420p', crf: 14, cq: 7, qp: 12, preset: 'ultrafast',
  query: '', gop: 24, timescale: 12288, stitchable: false, daemon: 'off', socket: null, ...extra,
});

function fakeExecutor({ delayMs = 0, failWorker = null, failOnceShard = null, writeRealMp4 = false } = {}) {
  const seen = new Set();
  return async (payload, { outFile, lease, signal }) => {
    const count = payload.to - payload.from;
    const ms = typeof delayMs === 'function' ? delayMs(payload, lease) : delayMs;
    if (ms > 0) {
      await new Promise((res, rej) => {
        const t = setTimeout(res, ms); t.unref?.();
        signal?.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' })); }, { once: true });
      });
    }
    if (failWorker && lease.workerId === failWorker) throw Object.assign(new Error(`injected failure on ${lease.workerId}`), { code: 'failure.source-worker' });
    if (failOnceShard && payload.shardId === failOnceShard && !seen.has(payload.shardId)) {
      seen.add(payload.shardId);
      throw Object.assign(new Error(`transient failure on ${payload.shardId}`), { code: 'failure.source-worker' });
    }
    if (writeRealMp4) {
      const r = spawnSync(FFMPEG(), [
        '-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${payload.width}x${payload.height}:rate=${payload.fps}`,
        '-frames:v', String(count), '-vf', 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
        '-c:v', 'libx264', '-crf', '14', '-profile:v', 'high', '-g', String(payload.gop),
        '-video_track_timescale', String(payload.timescale), '-pix_fmt', 'yuv420p',
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', outFile,
      ], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    } else {
      fs.writeFileSync(outFile, Buffer.from(`MP4:${payload.from}:${payload.to}:${lease.workerId}:${lease.attempt}\n`));
    }
    return {
      frames: count, seconds: 0.05, renderFps: count / 0.05,
      encode: { encoder: 'x264', mode: 'pro', pixFmt: 'yuv420p', cq: null, qp: null },
      adapter: `sim-${lease.workerId}`, frameHashes: Array.from({ length: count }, (_, i) => `f-${payload.from + i}`),
    };
  };
}

test('PBT：100 组随机 [from,to)/seams/block/target 切分满足 100% 覆盖、零重叠与长度上界', () => {
  const rng = mulberry32(20261204);
  for (let trial = 0; trial < 100; trial++) {
    const from = randInt(rng, 0, 500), len = randInt(rng, 1, 1500), to = from + len;
    const block = randInt(rng, 1, 300), target = randInt(rng, 1, 24);
    const seams = Array.from({ length: randInt(rng, 0, 12) }, () => randInt(rng, from - 20, to + 20));
    const shards = planShards({ from, to, target, seams, block });
    assert.ok(shards.length >= Math.min(target, len));
    const covered = new Uint8Array(len);
    let cursor = from;
    for (const [a, b] of shards) {
      assert.equal(a, cursor);
      assert.ok(b > a && b - a <= block);
      for (let f = a; f < b; f++) { assert.equal(covered[f - from], 0); covered[f - from] = 1; }
      cursor = b;
    }
    assert.equal(cursor, to);
    assert.ok(covered.every((v) => v === 1));
  }
});

test('PBT：随机帧段与异构速度多节点 pull-lease 抢单，汇总帧哈希 100% 连续无重叠', async (t) => {
  const rng = mulberry32(99887766);
  for (let round = 0; round < 5; round++) {
    const dir = mkTmp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const from = randInt(rng, 0, 40), len = randInt(rng, 18, 72), to = from + len;
    const shards = planShards({ from, to, target: randInt(rng, 3, 8), seams: [from + Math.floor(len / 3)], block: randInt(rng, 6, 18) });
    const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 4000, maxAttempts: 3 });
    t.after(() => server.close());
    const workers = [10, 35, 60].map((delayMs, idx) => runPullLeaseWorker({
      baseUrl: server.url, authToken: server.authToken, workerId: `node-${idx}`, leaseMs: 4000, pollMs: 20, idleExitMs: 3000, executor: fakeExecutor({ delayMs }),
    }));
    const results = await schedulePullLeaseShards({ server, shards, basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 4000, retries: 1, pollMs: 25, farmTimeoutMs: 15_000 });
    await Promise.all(workers);
    assert.equal(results.length, shards.length);
    assert.ok(results.every((r) => r.ok && fs.existsSync(r.file)));
    assert.deepEqual(results.flatMap((r) => r.frameHashes), Array.from({ length: len }, (_, i) => `f-${from + i}`));
  }
});

test('回归：出完片后调度多留两个轮询周期再返回，空等着的独立节点看得到 done 正常收工', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 4000, maxAttempts: 2 });
  t.after(() => server.close().catch(() => {}));
  // idleExitMs 0 = 只等协调器完成；慢节点干唯一一片，另一个节点全程空等轮询
  const mk = (workerId, delayMs) => runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId, leaseMs: 4000, pollMs: 100, idleExitMs: 0, executor: fakeExecutor({ delayMs }) });
  const busy = mk('node-busy', 300);
  await new Promise((r) => setTimeout(r, 100));
  const idle = mk('node-idle', 0);
  let doneAt = 0;
  const results = await schedulePullLeaseShards({ server, shards: [[0, 6]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 4000, retries: 1, pollMs: 100, farmTimeoutMs: 15_000, onShardDone: () => { doneAt = performance.now(); } });
  const lingered = performance.now() - doneAt;
  await server.close();
  assert.ok(results.every((r) => r.ok));
  assert.ok(lingered >= 190, `最后一片完成后只留了 ${lingered.toFixed(0)}ms，不足两个轮询周期（200ms）`);
  const [b, i] = await Promise.all([busy, idle]);
  assert.equal(b.completed + i.completed, 1);
  assert.equal(b.lastError ?? i.lastError, null);
});

test('pull-lease 心跳续租：渲染耗时超过 leaseMs 时心跳自动延寿，一次完成不重派', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000;
  const reaped = [];
  const server = await createPullLeaseFarmServer({
    queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'),
    clock: () => now, defaultLeaseMs: 350, maxAttempts: 2, onReap: (ev) => reaped.push(ev),
  });
  t.after(() => server.close());
  let heartbeats = 0, releaseRender = null;
  const renderDoneP = new Promise((r) => { releaseRender = r; });
  const wp = runPullLeaseWorker({
    baseUrl: server.url, authToken: server.authToken, workerId: 'node-hb', leaseMs: 350, heartbeatMs: 90, pollMs: 20, idleExitMs: 2000,
    executor: async (payload, ctx) => {
      await new Promise((res, rej) => {
        if (ctx.signal?.aborted) return rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' }));
        const onAbort = () => rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' }));
        ctx.signal?.addEventListener('abort', onAbort, { once: true });
        renderDoneP.then(() => { ctx.signal?.removeEventListener('abort', onAbort); res(); });
      });
      return fakeExecutor()(payload, ctx);
    },
    onEvent: (ev) => {
      if (ev.type === 'claimed') now += 200;
      if (ev.type === 'heartbeat') {
        heartbeats++;
        now += 250; // 每次真实 HTTP 心跳续租后推进逻辑时钟 250ms（< leaseMs），累计跨越 2.7× leaseMs
        if (heartbeats >= 3) releaseRender();
      }
    },
  });
  const results = await schedulePullLeaseShards({ server, shards: [[0, 12]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 350, retries: 1, pollMs: 40, farmTimeoutMs: 15_000 });
  await wp;
  assert.equal(results[0].ok, true);
  assert.equal(results[0].attempts, 1);
  assert.equal(reaped.length, 0);
  assert.ok(heartbeats >= 3, `应至少续租 3 次，实测 ${heartbeats}`);
  assert.ok(now - 1_000_000 >= 950, `逻辑时钟应远超单次 leaseMs（350ms），实测 ${now - 1_000_000}ms`);
});

test('pull-lease 租约过期自动回收重派：假死节点超时被回收，健康节点接管完成且迟到提交被拒', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000;
  const reaped = [];
  const server = await createPullLeaseFarmServer({
    queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), clock: () => now, defaultLeaseMs: 500, maxAttempts: 3, maxWorkerFailures: 2, onReap: (ev) => reaped.push(ev),
  });
  t.after(() => server.close());
  const sched = schedulePullLeaseShards({ server, shards: [[0, 12], [12, 24]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 500, retries: 2, pollMs: 20, farmTimeoutMs: 15_000 });
  const stalled = createPullLeaseClient({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-stalled' });
  const staleLease = await stalled.claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local', leaseMs: 500 });
  assert.ok(staleLease);
  now += 600;
  const healthy = await runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-healthy', leaseMs: 500, heartbeatMs: 150, pollMs: 20, idleExitMs: 1000, executor: fakeExecutor({ delayMs: 5 }) });
  const results = await sched;
  assert.equal(healthy.completed, 2);
  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].workerId, 'node-stalled');
  assert.ok(results.every((r) => r.ok && r.workerId === 'node-healthy'));
  assert.equal(results[0].attempts, 2);
  await assert.rejects(
    () => stalled.complete(staleLease.leaseId, { from: 0, to: 12, frames: 12, sha256: '0'.repeat(64), artifactUri: `cas://sha256/${'0'.repeat(64)}`, encode: {} }),
    (err) => err instanceof PullLeaseError && err.code === 'busy.lease-expired' && err.status === 409,
  );
});

test('Fail-Closed 隔离：坏节点连续失败被隔离，篡改摘要被拒收，健康节点接管完成全片', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const quarantinedEvents = [];
  const server = await createPullLeaseFarmServer({
    queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 3000, maxAttempts: 4, maxWorkerFailures: 2, onQuarantine: (ev) => quarantinedEvents.push(ev),
  });
  t.after(() => server.close());
  const sched = schedulePullLeaseShards({ server, shards: [[0, 8], [8, 16], [16, 24]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 3000, retries: 3, pollMs: 25, farmTimeoutMs: 15_000 });
  const rogue = createPullLeaseClient({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-rogue' });
  for (let i = 0; i < 2; i++) {
    const l = await rogue.claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local' });
    assert.ok(l);
    await assert.rejects(
      () => rogue.complete(l.leaseId, { from: l.envelope.payload.from, to: l.envelope.payload.to, frames: 8, sha256: 'f'.repeat(64), artifactUri: `cas://sha256/${'f'.repeat(64)}`, encode: { encoder: 'x264' } }),
      (err) => err instanceof PullLeaseError && err.code === 'contract.delivery-mismatch' && err.status === 422,
    );
  }
  await assert.rejects(
    () => rogue.claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local' }),
    (err) => err instanceof PullLeaseError && err.code === 'auth.policy-denied' && err.status === 403,
  );
  assert.ok(quarantinedEvents.some((e) => e.workerId === 'node-rogue'));
  const [badSum, goodSum] = await Promise.all([
    runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-broken', leaseMs: 3000, pollMs: 20, idleExitMs: 2000, maxConsecutiveFailures: 2, executor: fakeExecutor({ failWorker: 'node-broken' }) }),
    runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-good', leaseMs: 3000, pollMs: 20, idleExitMs: 2000, executor: fakeExecutor({ delayMs: 15 }) }),
  ]);
  const results = await sched;
  assert.equal(badSum.completed, 0);
  assert.ok(goodSum.completed >= 3);
  assert.ok(results.every((r) => r.ok && r.workerId === 'node-good'));
  assert.ok(server.queue.isQuarantined('node-rogue'));
});

test('安全边界：路径穿越、越界符号链接、缺令牌、摘要不符与超体积上传全部 Fail-Closed 拦截', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = path.join(dir, 'outside.mjs');
  fs.writeFileSync(outside, 'export default {};\n');
  fs.mkdirSync(path.join(dir, 'root'), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, 'root', 'escape.mjs'));
  for (const badPath of ['../outside.mjs', '/etc/passwd', 'a\0b.mjs', 'escape.mjs', '']) {
    assert.throws(() => resolveSafeWorkPath(path.join(dir, 'root'), badPath), (e) => e?.code === 'contract.bad-path');
  }
  for (const badId of ['../evil', 'a/b', 'a..b', '', 'x'.repeat(129)]) {
    assert.throws(() => assertShardId(badId), (e) => e?.code === 'contract.bad-path');
  }
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), authToken: 'secret-token-123', maxArtifactBytes: 64 });
  t.after(() => server.close());
  await server.queue.enqueue({
    idempotencyKey: 'sec-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 60_000, maxAttempts: 2,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  const lease = await createPullLeaseClient({ baseUrl: server.url, authToken: 'secret-token-123', workerId: 'node-sec' }).claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local' });
  assert.equal((await fetch(`${server.url}/farm/v0.1/artifacts/shard-000000-000004`, { method: 'PUT', body: 'abc' })).status, 403);
  assert.equal((await fetch(`${server.url}/farm/v0.1/artifacts/shard-000000-000004`, { method: 'PUT', headers: { authorization: 'Bearer secret-token-123', 'x-lease-id': lease.leaseId, 'x-shard-sha256': sha256Buf(Buffer.from('other')) }, body: 'actual-bytes' })).status, 422);
  assert.equal(await server.cas.stat(`cas://sha256/${sha256Buf(Buffer.from('actual-bytes'))}`), null, '摘要不符不应在 CAS 留下孤立 blob');
  assert.equal((await fetch(`${server.url}/farm/v0.1/artifacts/shard-000000-000004`, { method: 'PUT', headers: { authorization: 'Bearer secret-token-123', 'x-lease-id': lease.leaseId }, body: 'x'.repeat(128) })).status, 413);
});

test('端到端：双工作节点经 pull-lease 并行出片 + CAS 上传 + mergeAndVerify 无接缝通过', { skip: !ffmpegOk && '没有 FFmpeg' }, async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 15_000, maxAttempts: 2 });
  t.after(() => server.close());
  const shards = planShards({ from: 0, to: 48, target: 4, seams: [24], block: 24 });
  const workOut = path.join(dir, 'work');
  fs.mkdirSync(workOut, { recursive: true });
  const workers = [
    runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-a', leaseMs: 15_000, pollMs: 25, idleExitMs: 5000, executor: fakeExecutor({ writeRealMp4: true, failOnceShard: 'shard-000012-000024' }) }),
    runPullLeaseWorker({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-b', leaseMs: 15_000, pollMs: 25, idleExitMs: 5000, executor: fakeExecutor({ writeRealMp4: true }) }),
  ];
  const results = await schedulePullLeaseShards({ server, shards, basePayload: stubPayload(), workDir: workOut, leaseMs: 15_000, retries: 2, pollMs: 30, farmTimeoutMs: 30_000 });
  await Promise.all(workers);
  assert.ok(results.every((r) => r.ok));
  const merged = await mergeAndVerify({ files: results.map((r) => r.file), out: path.join(dir, 'final.mp4'), from: 0, to: 48, fps: 24, width: 160, height: 96, timescale: 12288, workDir: workOut });
  assert.equal(merged.verify.frames, 48);
  assert.equal(merged.verify.pts.ok, true);
  assert.equal(merged.verify.colorOk, true);
  assert.equal(merged.verify.md5Continuous, true);
});

test('CLI 参数契约与回归：非法参数/daemon/ready-file 重合退出 2、错令牌退出 4、缺 FFmpeg 退出 3、空队列 worker 存活到 idleExitMs', async (t) => {
  for (const [args, code] of [
    [['worker', '--json'], 'usage.missing-coordinator'],
    [['worker', '--coordinator', 'not-a-url', '--json'], 'usage.bad-argument'],
    [['worker', '--coordinator', 'http://127.0.0.1:1', '--daemon', 'on', '--json'], 'usage.bad-value'],
    [['worker', '--coordinator', 'http://127.0.0.1:1', '--socket', '/tmp/s.sock', '--json'], 'usage.bad-value'],
    [['render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', 'o.mp4', '--frames', '0:4', '--transport', 'ssh', '--json'], 'usage.bad-value'],
    [['render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', 'o.mp4', '--frames', '0:4', '--transport', 'pull-lease', '--listen', 'bad', '--json'], 'usage.bad-value'],
    [['render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', 'o.mp4', '--frames', '0:4', '--transport', 'pull-lease', '--daemon', 'auto', '--json'], 'usage.bad-value'],
    [['render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', 'o.mp4', '--frames', '0:4', '--transport', 'pull-lease', '--socket', '/tmp/s.sock', '--json'], 'usage.bad-value'],
    [['render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', 'o.mp4', '--frames', '0:4', '--transport', 'pull-lease', '--ready-file', 'o.mp4', '--json'], 'usage.bad-value'],
  ]) {
    const r = spawnSync(process.execPath, [FARM, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, `${args.join(' ')}\n${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).error.code, code);
  }
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), authToken: 'good-tok' });
  t.after(() => server.close());
  const badAuth = await new Promise((res) => execFile(process.execPath, [FARM, 'worker', '--coordinator', server.url, '--auth-token', 'wrong-tok', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 15_000 }, (err, stdout, stderr) => res({ status: err?.code ?? 0, stdout, stderr })));
  assert.equal(badAuth.status, 4, badAuth.stderr);
  assert.equal(JSON.parse(badAuth.stdout).error.code, 'auth.policy-denied');
  // P1 回归：空队列独立 worker 必须保持轮询定时器引用，存活 >= 1000ms 并返回合法 JSON 汇总
  const t0 = Date.now();
  const idleRes = await new Promise((res) => execFile(process.execPath, [FARM, 'worker', '--coordinator', server.url, '--auth-token', 'good-tok', '--idle-exit-ms', '1200', '--poll-ms', '100', '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 15_000 }, (err, stdout, stderr) => res({ status: err?.code ?? 0, stdout, stderr })));
  const elapsed = Date.now() - t0;
  assert.equal(idleRes.status, 0, idleRes.stderr);
  assert.ok(elapsed >= 1000, `空队列 worker 提前退出：${elapsed}ms < 1000ms`);
  const idleEnv = JSON.parse(idleRes.stdout);
  assert.equal(idleEnv.ok, true);
  assert.equal(idleEnv.data.completed, 0);
  const missing = path.join(dir, 'no-ffmpeg');
  const envFail = await new Promise((res) => execFile(process.execPath, [FARM, 'render', 'tests/offscreen/fixtures/demo-ink.mjs', '--out', path.join(dir, 'o.mp4'), '--frames', '0:2', '--size', '64x64', '--slots', '1', '--transport', 'pull-lease', '--poll-ms', '50', '--work-dir', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 15_000, env: { ...process.env, FFMPEG: missing, FFPROBE: missing } }, (err, stdout, stderr) => res({ status: err?.code ?? 0, stdout, stderr })));
  assert.equal(envFail.status, 3, envFail.stderr);
  assert.match(JSON.parse(envFail.stdout).error.code, /^env\./);
});

test('双向 HTTP 线协议互操作：beiming/jobs 客户端 ↔ farm 服务端，以及 farm worker ↔ beiming/jobs 服务端', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // ① beiming/jobs createPullLeaseClient → tools/offscreen createPullLeaseFarmServer
  const farmSrv = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q1'), casDir: path.join(dir, 'c1'), authToken: 'interop-tok', defaultLeaseMs: 5000 });
  t.after(() => farmSrv.close());
  const jobsClient = createPullLeaseClient({ baseUrl: farmSrv.url, authToken: 'interop-tok', workerId: 'jobs-cli-1' });
  const enq1 = await jobsClient.enqueue({ idempotencyKey: 'io-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000006', from: 0, to: 6 } });
  const l1 = await jobsClient.claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local', leaseMs: 5000 });
  assert.equal(l1.jobId, enq1.jobId);
  const hb1 = await jobsClient.heartbeat(l1.leaseId, { progress: { pct: 50 }, extendMs: 5000 });
  assert.equal(hb1.leaseId, l1.leaseId);
  const body = Buffer.from('interop-mp4-bytes');
  const sha = sha256Buf(body);
  const up = await fetch(`${farmSrv.url}/farm/v0.1/artifacts/shard-000000-000006`, { method: 'PUT', headers: { authorization: 'Bearer interop-tok', 'x-lease-id': l1.leaseId, 'x-shard-sha256': sha }, body });
  assert.equal(up.status, 200);
  const { data: stored } = await up.json();
  const done1 = await jobsClient.complete(l1.leaseId, { from: 0, to: 6, frames: 6, sha256: sha, artifactUri: stored.uri, encode: { encoder: 'x264', mode: 'pro', pixFmt: 'yuv420p' } });
  assert.equal(done1.state, 'succeeded');
  assert.equal((await jobsClient.getJob(enq1.jobId)).state, 'succeeded');

  // ② tools/offscreen runPullLeaseWorker → beiming/jobs createPullLeaseServer（无 /farm/v0.1/status 时继续轮询直到 idleExitMs）
  const jobsQueue = createLocalPullQueue(path.join(dir, 'q2'), { defaultLeaseMs: 5000, maxAttempts: 2 });
  const jobsCas = createLocalFsCas(path.join(dir, 'c2'));
  const jobsSrv = await createPullLeaseServer({ queue: jobsQueue, authToken: 'interop-tok' });
  t.after(() => jobsSrv.close());
  const enq2 = await jobsQueue.enqueue({ idempotencyKey: 'io-2', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000008', from: 0, to: 8 } });
  let hb2 = 0, enq3 = null;
  const sum = await runPullLeaseWorker({
    baseUrl: jobsSrv.url, authToken: 'interop-tok', workerId: 'farm-w-1', leaseMs: 5000, heartbeatMs: 80, pollMs: 25, idleExitMs: 300,
    executor: fakeExecutor({ delayMs: 120 }),
    uploadArtifact: async ({ filePath }) => jobsCas.put(fs.createReadStream(filePath), { mime: 'video/mp4', localityGroup: 'local' }),
    onEvent: async (ev) => {
      if (ev.type === 'heartbeat') hb2++;
      if (ev.type === 'completed' && !enq3) {
        enq3 = await jobsQueue.enqueue({ idempotencyKey: 'io-3', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, payload: { ...stubPayload(), shardIndex: 1, shardId: 'shard-000008-000016', from: 8, to: 16 } });
      }
    },
  });
  assert.equal(sum.completed, 2, '无 /farm/v0.1/status 的纯 pull-lease 服务端应持续拉单直到空转超时');
  assert.ok(hb2 >= 1);
  for (const jobId of [enq2.jobId, enq3.jobId]) {
    const snap = await jobsQueue.getJob(jobId);
    assert.equal(snap.state, 'succeeded');
    assert.equal(snap.outcome.frames, 8);
    assert.equal(await jobsCas.has(snap.outcome.artifactUri), true);
  }
});

test('P1-1 回归：全部 worker 连续失败被隔离退出后，调度器因无活跃节点立即 Fail-Closed 抛错退出（非超时）', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 2000, maxAttempts: 5, maxWorkerFailures: 2 });
  t.after(() => server.close());
  let alive = 1;
  const wp = runPullLeaseWorker({
    baseUrl: server.url, authToken: server.authToken, workerId: 'node-doom', leaseMs: 2000, pollMs: 20, idleExitMs: 1000, maxConsecutiveFailures: 2,
    executor: fakeExecutor({ failWorker: 'node-doom' }),
  }).finally(() => { alive--; });
  let caught = null;
  await assert.rejects(
    () => schedulePullLeaseShards({ server, shards: [[0, 8], [8, 16]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 2000, retries: 4, pollMs: 25, farmTimeoutMs: 60_000, hasLiveWorkers: () => alive > 0 }),
    (err) => { caught = err; return err?.code === 'failure.shards'; },
  );
  await wp;
  assert.equal(alive, 0);
  assert.notEqual(caught?.code, 'timeout.budget', '应由 hasLiveWorkers Fail-Closed 退出而非等 farmTimeoutMs 超时');
});

test('P1-2 回归：协调器断联停机超过 leaseMs 后，worker 本地截止守卫自动触发 signal.aborted 中止执行器', async (t) => {
  const dir = mkTmp();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const withRealWatchdog = (promise, ms, message) => {
    let timer = null;
    const wd = new Promise((_res, rej) => { timer = realSetTimeout(() => rej(new Error(message)), ms); });
    return Promise.race([promise, wd]).finally(() => realClearTimeout(timer));
  };
  t.after(() => {
    t.mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const LEASE_MS = 30_000;
  const HEARTBEAT_MS = 10_000;
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: LEASE_MS, maxAttempts: 2 });
  t.after(() => server.close().catch(() => {}));
  await server.queue.enqueue({
    idempotencyKey: 'disconnect-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 300_000, maxAttempts: 2,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  // 用假时钟确定性推进心跳与本地 deadlineTimer，彻底消除 150ms/50ms 真时钟窗口受慢机事件循环抖动的影响
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let markExecEntered, markFirstHb;
  const execEnteredP = new Promise((r) => { markExecEntered = r; });
  const firstHbP = new Promise((r) => { markFirstHb = r; });
  let heartbeats = 0, aborted = false, execSignal = null;
  const wp = runPullLeaseWorker({
    baseUrl: server.url, authToken: server.authToken, workerId: 'node-dc',
    leaseMs: LEASE_MS, heartbeatMs: HEARTBEAT_MS, pollMs: 20, idleExitMs: 500, maxConsecutiveFailures: 1,
    onEvent: (ev) => {
      if (ev.type === 'heartbeat') { heartbeats++; markFirstHb(); }
    },
    executor: async (_payload, { signal }) => {
      execSignal = signal;
      markExecEntered();
      return await new Promise((_res, rej) => {
        if (signal.aborted) { aborted = true; return rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' })); }
        signal.addEventListener('abort', () => { aborted = true; rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' })); }, { once: true });
      });
    },
  });
  await withRealWatchdog(execEnteredP, 10_000, 'worker 应在限定时间内抢单进入执行器');
  assert.equal(execSignal.aborted, false, '协调器在线时执行器不得被提前中止');
  // 1) 在线阶段推进一个心跳周期，验证心跳真实续租且租约未过期
  t.mock.timers.tick(HEARTBEAT_MS);
  await withRealWatchdog(firstHbP, 10_000, '协调器在线时心跳续租必须成功');
  assert.ok(heartbeats >= 1, `在线阶段应至少成功续租 1 次，实测 ${heartbeats}`);
  assert.equal(execSignal.aborted, false, '续租后执行器应保持运行');
  // 2) 关闭协调器模拟断联：推进半个 leaseMs 仍不得误中止；越过完整 leaseMs 后本地截止守卫必须立刻触发 signal.aborted
  await server.close();
  t.mock.timers.tick(LEASE_MS / 2);
  await new Promise((r) => setImmediate(r));
  assert.equal(aborted, false, '断联未满 leaseMs 前本地截止守卫不得提前中止');
  t.mock.timers.tick(LEASE_MS / 2);
  const sum = await withRealWatchdog(wp, 10_000, '断联超过 leaseMs 后本地截止守卫未触发中止');
  assert.equal(aborted, true, '执行器必须在本地截止守卫到期时被 signal.aborted 自动中止');
  assert.equal(sum.failed, 1);
  assert.equal(sum.lastError?.code, 'busy.lease-expired');
});

test('P2 回归：延迟心跳在切片完成后返回不再重装 deadlineTimer，零残留活跃 timer', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const farmSrv = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 60_000, maxAttempts: 2 });
  t.after(() => farmSrv.close());
  farmSrv.setTotalShards(1);
  await farmSrv.queue.enqueue({
    idempotencyKey: 'late-hb-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 60_000, maxAttempts: 2,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  let markHbStarted, releaseHb, hbResponded;
  const hbStartedP = new Promise((r) => { markHbStarted = r; });
  const releaseHbP = new Promise((r) => { releaseHb = r; });
  const hbDoneP = new Promise((r) => { hbResponded = r; });
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    if (req.url?.includes('/heartbeat')) {
      markHbStarted();
      await releaseHbP;
      const payload = JSON.stringify({ format: 'pull-lease/0.1', ok: true, data: { leaseId: 'late', expiresAt: Date.now() + 60_000 } }) + '\n';
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload, hbResponded);
      return;
    }
    const headers = { ...req.headers }; delete headers.host;
    const up = await fetch(`${farmSrv.url}${req.url}`, { method: req.method, headers, body });
    const text = await up.text();
    res.writeHead(up.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.closeIdleConnections?.(); proxy.close(r); proxy.closeAllConnections?.(); }));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  let lateHbEvent = false, completedFlag = false;
  const sum = await runPullLeaseWorker({
    baseUrl: proxyUrl, authToken: farmSrv.authToken, workerId: 'node-late-hb', leaseMs: 60_000, heartbeatMs: 20, pollMs: 20, idleExitMs: 500,
    executor: async (payload, ctx) => { await hbStartedP; return fakeExecutor()(payload, ctx); },
    onEvent: (ev) => { if (ev.type === 'completed') completedFlag = true; if (ev.type === 'heartbeat' && completedFlag) lateHbEvent = true; },
  });
  assert.equal(sum.completed, 1);
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  releaseHb();
  await hbDoneP;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
  const timeoutsAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  assert.equal(lateHbEvent, false, '切片完成后迟到的心跳回调不得再触发事件或重装定时器');
  assert.ok(timeoutsAfter <= timeoutsBefore, `迟到心跳残留了活跃 Timeout：before=${timeoutsBefore}, after=${timeoutsAfter}`);
});

test('P2 回归（claim 在途中止）：client.claim 在途期间外层 signal 中止立即取消请求且不启动执行器', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const farmSrv = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 10_000, maxAttempts: 2 });
  t.after(() => farmSrv.close());
  await farmSrv.queue.enqueue({
    idempotencyKey: 'inflight-claim-abort', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, maxAttempts: 2,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  let markClaimArrived, resolveClaim, holdTimer = null, claimReleased = false;
  const claimArrivedP = new Promise((r) => { markClaimArrived = r; });
  const releaseClaimP = new Promise((r) => { resolveClaim = r; });
  const releaseClaim = (forward = true) => { claimReleased = true; resolveClaim(forward); };
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    if (req.url?.endsWith('/claim')) {
      markClaimArrived();
      holdTimer = setTimeout(() => releaseClaim(true), 5000);
      holdTimer.unref?.();
      if (!(await releaseClaimP)) return res.destroy();
    }
    if (res.destroyed || res.closed) return;
    const headers = {};
    for (const k of ['authorization', 'content-type', 'accept']) if (req.headers[k]) headers[k] = req.headers[k];
    try {
      const up = await fetch(`${farmSrv.url}${req.url}`, { method: req.method, headers, body });
      const text = await up.text();
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(up.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      }
    } catch { if (!res.writableEnded && !res.destroyed) res.destroy(); }
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { clearTimeout(holdTimer); releaseClaim(false); return new Promise((r) => { proxy.closeIdleConnections?.(); proxy.close(r); proxy.closeAllConnections?.(); }); });
  const ctrl = new AbortController();
  let executorCalled = false;
  const wp = runPullLeaseWorker({
    baseUrl: `http://127.0.0.1:${proxy.address().port}`, authToken: farmSrv.authToken, workerId: 'node-abort-claim',
    leaseMs: 10_000, pollMs: 20, idleExitMs: 2000, signal: ctrl.signal,
    executor: async (payload, ctx) => { executorCalled = true; return fakeExecutor()(payload, ctx); },
  });
  await claimArrivedP;
  ctrl.abort();
  const sum = await wp;
  assert.equal(claimReleased, false, '外层 signal 中止必须在代理释放 claim 之前就让 runPullLeaseWorker 退出');
  clearTimeout(holdTimer);
  releaseClaim(false);
  assert.equal(executorCalled, false, '外层 signal 已中止时不得调用执行器');
  assert.equal(sum.completed, 0);
  assert.equal(sum.failed, 0);
});

test('P2 回归（受管 worker 空转）：本机受管 worker 启动参数固定 --idle-exit-ms 0，单节点崩溃后健康节点存活接管回收切片', async (t) => {
  const argv = buildLocalWorkerArgv({
    coordinator: 'http://127.0.0.1:9999', authTokenFile: '/tmp/tok', workerId: 'local-1',
    opts: { pool: 'offscreen', lane: 'render', 'locality-group': 'local', 'lease-ms': 60000, 'poll-ms': 300, 'idle-exit-ms': 15000, 'max-worker-failures': 3 },
    caps: ['webgpu'], workDir: '/tmp/w',
  });
  const idleIdx = argv.indexOf('--idle-exit-ms');
  assert.ok(idleIdx >= 0, '受管 worker 参数必须显式包含 --idle-exit-ms');
  assert.equal(argv[idleIdx + 1], '0', '本机受管 worker 必须固定传 --idle-exit-ms 0');

  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 使用服务端可注入 clock 控制崩溃节点租约过期时机，配合宽裕的 10s 租约，彻底消除 250ms/80ms 窄续租窗口对慢机卡顿的依赖
  let now = 1_000_000;
  const LEASE_MS = 10_000;
  const reaped = [];
  const server = await createPullLeaseFarmServer({
    queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'),
    clock: () => now, defaultLeaseMs: LEASE_MS, maxAttempts: 2, onReap: (ev) => reaped.push(ev),
  });
  t.after(() => server.close());
  const schedAbort = new AbortController();
  const sched = schedulePullLeaseShards({
    server, shards: [[0, 6], [6, 12]], basePayload: stubPayload(), workDir: path.join(dir, 'out'),
    leaseMs: LEASE_MS, retries: 1, pollMs: 20, farmTimeoutMs: 10_000, signal: schedAbort.signal,
  });
  t.after(() => { schedAbort.abort(); return sched.catch(() => {}); });
  const crashed = createPullLeaseClient({ baseUrl: server.url, authToken: server.authToken, workerId: 'node-crashed' });
  const abandoned = await crashed.claim({ pools: ['offscreen'], lanes: ['render'], caps: ['webgpu'], localityGroup: 'local', leaseMs: LEASE_MS });
  assert.ok(abandoned);
  let markFirstDone;
  const firstDoneP = new Promise((r) => { markFirstDone = r; });
  let healthySettled = false;
  const healthyP = runPullLeaseWorker({
    baseUrl: server.url, authToken: server.authToken, workerId: 'node-managed',
    leaseMs: LEASE_MS, heartbeatMs: 3_000, pollMs: 20, idleExitMs: 0,
    executor: fakeExecutor(),
    onEvent: (ev) => { if (ev.type === 'completed') markFirstDone(); },
  }).then((res) => { healthySettled = true; return res; });
  // 1) 等待健康节点完成首片并在无活可领期间保持空转存活（idleExitMs=0 不得早退）
  await firstDoneP;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(healthySettled, false, '崩溃节点租约尚未回收前，idleExitMs=0 的受管节点必须保持存活空转');
  assert.equal(reaped.length, 0, '推进时钟前崩溃节点租约尚未过期');
  // 2) 确定性推进服务端时钟越过 LEASE_MS，触发崩溃节点租约回收，健康节点接管完成第二片
  now += LEASE_MS + 1;
  const healthy = await healthyP;
  assert.equal(healthy.completed, 2, 'idleExitMs=0 受管节点应存活至崩溃节点租约回收并完成全部切片');
  const results = await sched;
  assert.equal(reaped.length, 1, '崩溃节点过期租约必须被回收一次');
  assert.equal(reaped[0].workerId, 'node-crashed');
  assert.ok(results.every((r) => r.ok && r.workerId === 'node-managed'));
});

test('P2 回归（墙钟预算）：maxWallMs 预算定时器不可被心跳续期重置，触顶上报 timeout.budget 且零残留 timer', async (t) => {
  // 租约 600 ms、预算 900 ms：机器一卡几百毫秒时，租约不会抢在预算定时器前过期
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 600, maxAttempts: 1 });
  t.after(() => server.close());
  const enq = await server.queue.enqueue({
    idempotencyKey: 'wall-budget-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 900, maxAttempts: 1,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  let heartbeats = 0, aborted = false, sentinelExpired = false;
  const failedCodes = [];
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const sum = await runPullLeaseWorker({
    baseUrl: server.url, authToken: server.authToken, workerId: 'node-budget',
    leaseMs: 600, heartbeatMs: 30, pollMs: 20, idleExitMs: 500, maxConsecutiveFailures: 1,
    onEvent: (ev) => {
      if (ev.type === 'heartbeat') heartbeats++;
      if (ev.type === 'failed') failedCodes.push(ev.code);
    },
    executor: async (_payload, { signal }) => await new Promise((_res, rej) => {
      if (signal.aborted) { aborted = true; return rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' })); }
      const sentinel = setTimeout(() => { sentinelExpired = true; rej(new Error('budget timer did not fire')); }, 2000);
      sentinel.unref?.();
      signal.addEventListener('abort', () => { clearTimeout(sentinel); aborted = true; rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' })); }, { once: true });
    }),
  });
  const timeoutsAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const jobSnap = await server.queue.getJob(enq.jobId);
  assert.ok(heartbeats >= 2, `心跳应正常续租超过 leaseMs，实测 ${heartbeats} 次`);
  assert.equal(aborted, true, '超过 maxWallMs 必须中止执行器');
  assert.equal(sentinelExpired, false, 'maxWallMs 预算定时器应在哨兵超时前触发');
  assert.equal(sum.lastError?.code, 'timeout.budget');
  assert.ok(failedCodes.includes('timeout.budget'));
  assert.equal(jobSnap.lastError?.code, 'timeout.budget', '协调器侧应记录 timeout.budget');
  assert.ok(timeoutsAfter <= timeoutsBefore, `预算定时器结束后不得残留活跃 Timeout：before=${timeoutsBefore}, after=${timeoutsAfter}`);
});

test('P2 回归（失败阈值退出码）：独立 farm worker 耗尽 maxConsecutiveFailures 时非 env/非隔离亦必非 0 退出（含 completed > 0 场景）', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), authToken: 'exhaust-tok', defaultLeaseMs: 5000, maxAttempts: 3, maxWorkerFailures: 5 });
  t.after(() => server.close());
  await server.queue.enqueue({
    idempotencyKey: 'bad-work-1', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, maxAttempts: 3,
    payload: { ...stubPayload({ work: 'films/nonexistent-p2-4/missing.mjs' }), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  const cliRes = await new Promise((res) => execFile(
    process.execPath,
    [FARM, 'worker', '--coordinator', server.url, '--auth-token', 'exhaust-tok', '--worker-id', 'node-exhaust-cli', '--max-worker-failures', '1', '--poll-ms', '50', '--idle-exit-ms', '1000', '--json'],
    { cwd: ROOT, encoding: 'utf8', timeout: 15_000 },
    (err, stdout, stderr) => res({ status: err?.code ?? 0, stdout, stderr }),
  ));
  assert.equal(cliRes.status, 4, `contract.bad-path 耗尽阈值须退出 4（非 0）：${cliRes.stderr}`);
  const env = JSON.parse(cliRes.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'contract.bad-path');
  assert.equal(server.queue.isQuarantined('node-exhaust-cli'), false, '未达协调器隔离阈值时仍须因本地阈值耗尽返回非 0');

  // completed > 0 后连续失败耗尽 maxConsecutiveFailures 同样触发非 0；已恢复的瞬态失败不误判
  const server2 = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q2'), casDir: path.join(dir, 'cas2'), defaultLeaseMs: 5000, maxAttempts: 2, maxWorkerFailures: 5 });
  t.after(() => server2.close());
  for (const [i, from, to] of [[0, 0, 4], [1, 4, 8]]) {
    await server2.queue.enqueue({
      idempotencyKey: `partial-exhaust-${i}`, pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: 30_000, maxAttempts: 2,
      payload: { ...stubPayload(), shardIndex: i, shardId: `shard-00000${from}-00000${to}`, from, to },
    });
  }
  const partialSum = await runPullLeaseWorker({
    baseUrl: server2.url, authToken: server2.authToken, workerId: 'node-partial-exhaust',
    leaseMs: 5000, pollMs: 20, idleExitMs: 500, maxConsecutiveFailures: 1,
    executor: async (payload, ctx) => {
      if (payload.shardIndex === 1) throw Object.assign(new Error('second shard failed'), { code: 'failure.source-worker' });
      return fakeExecutor()(payload, ctx);
    },
  });
  assert.equal(partialSum.completed, 1);
  assert.equal(partialSum.quarantined, false);
  assert.equal(partialSum.failureLimitReached, true);
  assert.throws(() => assertWorkerOutcome(partialSum), (e) => e?.code === 'failure.source-worker' && e?.exitCode === 1);
  assert.doesNotThrow(() => assertWorkerOutcome({
    workerId: 'node-recovered', completed: 2, failed: 1, quarantined: false, failureLimitReached: false,
    lastError: { code: 'failure.source-worker', message: 'recovered transient error' },
  }));
});

test('P2 回归（complete 在途预算触顶）：maxWallMs 在 client.complete 在途期间到期必须取消请求并上报 timeout.budget', async (t) => {
  const dir = mkTmp();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const withRealWatchdog = (promise, ms, message) => {
    let timer = null;
    const wd = new Promise((_res, rej) => { timer = realSetTimeout(() => rej(new Error(message)), ms); });
    return Promise.race([promise, wd]).finally(() => realClearTimeout(timer));
  };
  t.after(() => {
    t.mock.timers.reset();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const WALL_BUDGET_MS = 350;
  const farmSrv = await createPullLeaseFarmServer({ queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'), defaultLeaseMs: 60_000, maxAttempts: 1 });
  t.after(() => farmSrv.close());
  const enq = await farmSrv.queue.enqueue({
    idempotencyKey: 'inflight-complete-budget', pool: 'offscreen', lane: 'render', capsRequired: ['webgpu'], localityGroup: 'local', maxWallMs: WALL_BUDGET_MS, maxAttempts: 1,
    payload: { ...stubPayload(), shardIndex: 0, shardId: 'shard-000000-000004', from: 0, to: 4 },
  });
  let markCompleteSeen, resolveComplete, holdTimer = null, completeSeen = false, completeReleased = false;
  const completeSeenP = new Promise((r) => { markCompleteSeen = r; });
  const releaseCompleteP = new Promise((r) => { resolveComplete = r; });
  const releaseComplete = (forward = true) => { completeReleased = true; resolveComplete(forward); };
  const proxy = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    if (req.method === 'POST' && /\/leases\/[^/]+\/complete$/.test(req.url || '')) {
      completeSeen = true;
      markCompleteSeen();
      holdTimer = realSetTimeout(() => releaseComplete(true), 5000);
      holdTimer.unref?.();
      if (!(await releaseCompleteP)) return res.destroy();
    }
    if (res.destroyed || res.closed) return;
    const headers = {};
    for (const k of ['authorization', 'content-type', 'accept', 'x-lease-id', 'x-shard-sha256']) {
      if (req.headers[k]) headers[k] = req.headers[k];
    }
    try {
      const up = await fetch(`${farmSrv.url}${req.url}`, { method: req.method, headers, body });
      const text = await up.text();
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      }
    } catch { if (!res.writableEnded && !res.destroyed) res.destroy(); }
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { realClearTimeout(holdTimer); releaseComplete(false); return new Promise((r) => { proxy.closeIdleConnections?.(); proxy.close(r); proxy.closeAllConnections?.(); }); });
  // 用假时钟冻结 budgetTimer：保证 worker 走完渲染、摘要、上传并真正进入 /complete 在途后，再确定性触发 maxWallMs 预算边界
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failedCodes = [];
  const wp = runPullLeaseWorker({
    baseUrl: `http://127.0.0.1:${proxy.address().port}`, authToken: farmSrv.authToken, workerId: 'node-complete-budget',
    leaseMs: 60_000, heartbeatMs: 20_000, pollMs: 20, idleExitMs: 500, maxConsecutiveFailures: 1,
    onEvent: (ev) => { if (ev.type === 'failed') failedCodes.push(ev.code); },
    executor: fakeExecutor(),
  });
  await withRealWatchdog(completeSeenP, 10_000, 'worker 应先进入 /complete 在途阶段');
  assert.equal(completeSeen, true, '必须进入 /complete 在途阶段后再由预算触发中止');
  assert.equal(completeReleased, false, '触发 maxWallMs 前代理尚未释放 /complete');
  t.mock.timers.tick(WALL_BUDGET_MS);
  const sum = await withRealWatchdog(wp, 10_000, 'maxWallMs 到期后在途 /complete 未被取消');
  assert.equal(completeReleased, false, 'maxWallMs 预算触发必须在代理释放 complete 之前就中止请求');
  realClearTimeout(holdTimer);
  releaseComplete(false);
  const jobSnap = await farmSrv.queue.getJob(enq.jobId);
  assert.equal(sum.completed, 0);
  assert.equal(sum.failed, 1);
  assert.equal(sum.lastError?.code, 'timeout.budget');
  assert.ok(failedCodes.includes('timeout.budget'));
  assert.equal(jobSnap.lastError?.code, 'timeout.budget', '协调器侧应记录 timeout.budget');
});

test('P0 回归（慢心跳自重排）：单次心跳 RTT 跨越 heartbeatMs 时立即自重排续租不丢 tick，维持单在途、一次完成且零残留 timer', async (t) => {
  const dir = mkTmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = 2_000_000;
  const reaped = [];
  const farmSrv = await createPullLeaseFarmServer({
    queueDir: path.join(dir, 'q'), casDir: path.join(dir, 'cas'),
    clock: () => now, defaultLeaseMs: 500, maxAttempts: 2, onReap: (ev) => reaped.push(ev),
  });
  t.after(() => farmSrv.close());
  // 注入 210ms 心跳延迟（> heartbeatMs=150，旧 setInterval 丢 tick 后 150+300+210=660 > leaseMs=500 必断租；自重排 setTimeout 在 360+210=570 < 650 稳定续租）
  let inFlight = 0, peakInFlight = 0;
  const pendingProxyReqs = new Set();
  const proxy = http.createServer(async (req, res) => {
    const done = Promise.withResolvers();
    pendingProxyReqs.add(done.promise);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const isHb = req.method === 'POST' && /\/leases\/[^/]+\/heartbeat$/.test(req.url || '');
    if (isHb) {
      peakInFlight = Math.max(peakInFlight, ++inFlight);
      await new Promise((r) => { const timer = setTimeout(r, 210); timer.unref?.(); });
    }
    try {
      const headers = {};
      for (const k of ['authorization', 'content-type', 'accept', 'x-lease-id', 'x-shard-sha256']) {
        if (req.headers[k]) headers[k] = req.headers[k];
      }
      const up = await fetch(`${farmSrv.url}${req.url}`, { method: req.method, headers, body });
      const text = await up.text();
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json', 'content-length': Buffer.byteLength(text) });
        res.end(text);
      }
    } catch {
      if (!res.writableEnded && !res.destroyed) res.destroy();
    } finally {
      if (isHb) inFlight--;
      done.resolve();
      pendingProxyReqs.delete(done.promise);
    }
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { proxy.closeIdleConnections?.(); proxy.close(r); proxy.closeAllConnections?.(); }));
  let heartbeats = 0, releaseRender = null;
  const renderDoneP = new Promise((r) => { releaseRender = r; });
  const timeoutsBefore = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const wp = runPullLeaseWorker({
    baseUrl: `http://127.0.0.1:${proxy.address().port}`, authToken: farmSrv.authToken, workerId: 'node-slow-hb',
    leaseMs: 500, heartbeatMs: 150, pollMs: 20, idleExitMs: 2000,
    executor: async (payload, ctx) => {
      await new Promise((res, rej) => {
        if (ctx.signal?.aborted) return rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' }));
        const onAbort = () => rej(Object.assign(new Error('aborted'), { code: 'busy.lease-expired' }));
        ctx.signal?.addEventListener('abort', onAbort, { once: true });
        renderDoneP.then(() => { ctx.signal?.removeEventListener('abort', onAbort); res(); });
      });
      return fakeExecutor()(payload, ctx);
    },
    onEvent: (ev) => {
      if (ev.type === 'claimed') now += 250;
      if (ev.type === 'heartbeat') {
        heartbeats++;
        now += 300;
        if (heartbeats >= 3) releaseRender();
      }
    },
  });
  const results = await schedulePullLeaseShards({ server: farmSrv, shards: [[0, 12]], basePayload: stubPayload(), workDir: path.join(dir, 'out'), leaseMs: 500, retries: 1, pollMs: 40, farmTimeoutMs: 15_000 });
  await wp;
  await Promise.all([...pendingProxyReqs]);
  await new Promise((r) => setImmediate(r));
  const timeoutsAfter = process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  assert.equal(results[0].ok, true);
  assert.equal(results[0].attempts, 1, '慢心跳自重排不得丢 tick 导致租约过期重派');
  assert.equal(reaped.length, 0);
  assert.equal(peakInFlight, 1, '全程只允许单在途心跳');
  assert.equal(inFlight, 0);
  assert.ok(heartbeats >= 3, `应至少续租 3 次，实测 ${heartbeats}`);
  assert.ok(timeoutsAfter <= timeoutsBefore, `结束后不得残留活跃 Timeout：before=${timeoutsBefore}, after=${timeoutsAfter}`);
});
