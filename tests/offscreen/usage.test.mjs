// 离屏渲染器（engine/offscreen）的显卡秒计量与停止收尾测试：
//   1. 流水线计量器（createGpuMeter 的 enqueue / readback）：在途重叠不重复计、空档不算、stop 后同步冻结
//   2. renderFrameList / renderFrames：stateKey 复用不计、慢编码 onFrame 不计、报错与 signal 中止同步冻结且不调 onFrame
//   3. engine/offscreen/cli.mjs render / stills：正常完成写定稿并带 data.cost；SIGTERM / IPC stop 中断冻结并收尾写定稿；失败路径也写定稿带 cost
//   4. 守护进程模式（--daemon on）：本进程量不准真实显卡秒，定稿标 unmetered、省略 data.cost 并标 data.costGap
//   node --test tests/offscreen/usage.test.mjs
export const BEIMING_TEST_SERIAL = '含慢帧中断与定时上下界断言，串行避免 CPU 抖动';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGpuMeter, writeUsageFile } from '../../engine/render/lib/usage.mjs';
import { renderFrameList, renderFrames } from '../../engine/offscreen/frames.mjs';
import { runBatch } from '../../engine/offscreen/batch.mjs';
import { createDaemonServer } from '../../engine/offscreen/daemon.mjs';
import { FFMPEG } from '../../engine/render/lib/ffmpeg.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = join(ROOT, 'engine/offscreen/cli.mjs');
const SLOW_WORK = 'tests/offscreen/fixtures/slow-work.mjs';
const STATE_WORK = 'tests/offscreen/fixtures/state-key-work.mjs';
const IS_WIN = process.platform === 'win32';
const tmp = () => mkdtempSync(join(tmpdir(), 'beiming-offscreen-usage-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ipcPath = (dir, name) => (IS_WIN ? `\\\\.\\pipe\\beiming-off-u-${process.pid}-${name}-${Date.now()}` : join(dir, `${name}.sock`));

const probeGpu = spawnSync(process.execPath, ['--input-type=module', '-e',
  "try { const { loadGpu } = await import('./engine/offscreen/load.mjs'); const { createHost } = await import('./core/backends/webgpu/host.mjs'); await (await createHost({ gpu: await loadGpu(), width: 64, height: 64 })).dispose(); } catch(e) { console.error(e.message); process.exitCode=(e.code?.startsWith('env.')||e.code?.startsWith('ENV_'))?3:1; }"],
{ cwd: ROOT, encoding: 'utf8', timeout: 60000 });
const noGpu = probeGpu.status !== 0 && `离屏出片不可用：${probeGpu.stderr.trim()}`;
const ffmpegOk = spawnSync(FFMPEG(), ['-version'], { stdio: 'ignore' }).status === 0;
const noEncode = noGpu || (!ffmpegOk && '没有 FFmpeg');

test('createGpuMeter 流水线模式（enqueue/readback）：单队列多帧在途不重复计、空档不算、stop 同步冻结', async () => {
  const m = createGpuMeter();
  m.enqueue(0);
  await sleep(40);
  m.enqueue(0);   // 第 2 帧在途：与第 1 帧共享同一队列，不翻倍计
  await sleep(40);
  m.readback(0);
  assert.equal(m.usage().renderedFrames, 1);
  await sleep(40);
  m.readback(0);  // 在途归零：停止计时
  const mid = m.usage();
  assert.equal(mid.renderedFrames, 2);
  assert.ok(mid.gpuSeconds >= 0.10 && mid.gpuSeconds < 0.22, `三段共约 0.12s，不应按在途数翻倍：${JSON.stringify(mid)}`);
  await sleep(80);  // 空档（等编码器/写盘）：不计入
  assert.equal(m.usage().gpuSeconds, mid.gpuSeconds, '在途归零后的空档不得计入显卡秒');
  // 在途时 stop：冻结到此刻，之后晚到的 readback 一律忽略
  m.enqueue(0);
  await sleep(45);
  m.stop();
  const frozen = m.usage({ final: true });
  assert.equal(frozen.renderedFrames, 2, '未读回的帧不计入 renderedFrames');
  assert.ok(frozen.gpuSeconds >= mid.gpuSeconds + 0.035, `在途帧应计到 stop 那一刻：${JSON.stringify(frozen)}`);
  await sleep(40);
  m.readback(0);
  m.enqueue(0);
  assert.deepEqual(m.usage({ final: true }), frozen, 'stop 后事件不得改动用量');
});

test('renderFrameList：stateKey 复用帧不计显卡秒、慢 onFrame 编码不计、报错与 signal 中止同步冻结且立即退出', { timeout: 15000 }, async () => {
  // 1) stateKey 复用 + 慢 onFrame
  const m1 = createGpuMeter();
  let renderCalls = 0;
  const host1 = {
    renderFrameYuv(_work, f) {
      renderCalls++;
      return sleep(25).then(() => new Uint8Array([f]));
    },
  };
  const work1 = { stateKey: f => String(Math.floor(f / 2)) };
  const seen = [];
  await renderFrames({
    host: host1, work: work1, from: 0, to: 6, inflight: 2, format: 'yuv420p', gpuMeter: m1,
    onFrame: async (f, px) => { seen.push([f, px[0]]); await sleep(35); },
  });
  assert.equal(renderCalls, 3, '6 帧每 2 帧复用应只渲 3 帧');
  assert.equal(seen.length, 6);
  const u1 = m1.usage({ final: true });
  assert.equal(u1.renderedFrames, 3, '复用的帧不得计入 renderedFrames');
  assert.ok(u1.gpuSeconds >= 0.06 && u1.gpuSeconds < 0.25, `不应计入 6×35ms 的慢 onFrame：${JSON.stringify(u1)}`);

  // 2) onFrame 出错：同步冻结，后续晚到的读回不增加 renderedFrames 与 gpuSeconds
  const m2 = createGpuMeter();
  let resolveLate;
  let n2 = 0;
  const host2 = {
    renderFrame() {
      n2++;
      if (n2 === 1) return sleep(20).then(() => new Uint8Array([1]));
      return new Promise(r => { resolveLate = () => r(new Uint8Array([2])); });
    },
  };
  await assert.rejects(() => renderFrameList({
    host: host2, work: {}, frames: [0, 1], inflight: 2, gpuMeter: m2,
    onFrame: async () => { throw new Error('encoder boom'); },
  }), /encoder boom/);
  const frozen2 = m2.usage({ final: true });
  assert.equal(frozen2.renderedFrames, 1);
  await sleep(50);
  resolveLate();
  await sleep(20);
  assert.deepEqual(m2.usage({ final: true }), frozen2, '失败后晚到的读回不得增加用量');

  // 3) signal 中止：在途读回挂住时立即退出 drain、不调用 onFrame
  const m3 = createGpuMeter();
  const ac = new AbortController();
  let onFrameCalls = 0;
  const host3 = {
    renderFrame() { return new Promise(() => {}); },   // 永不解决的读回
  };
  const t0 = performance.now();
  setTimeout(() => { m3.stop(); ac.abort(new Error('stopped')); }, 60);
  await assert.rejects(() => renderFrameList({
    host: host3, work: {}, frames: [0, 1], inflight: 1, gpuMeter: m3, signal: ac.signal,
    onFrame: async () => { onFrameCalls++; },
  }), /stopped/);
  const wall = performance.now() - t0;
  assert.equal(onFrameCalls, 0, '中止后不得调用 onFrame');
  assert.ok(wall < 400, `中止后应立即跳出挂住的读回，实际等了 ${Math.round(wall)}ms`);
  assert.equal(m3.usage({ final: true }).renderedFrames, 0);
  assert.ok(m3.usage({ final: true }).gpuSeconds >= 0.045);

  // 4) 负对照（后帧异步读回先失败）：第 1 帧先拒绝、第 0 帧后完成时，必须立刻停表、禁止提交第 3 帧、唤醒 drain 且保留首个错误
  const m4 = createGpuMeter();
  const submitted = [];
  const calledOnFrame = [];
  let resolve0, reject1;
  const host4 = {
    renderFrame(_w, f) {
      submitted.push(f);
      if (f === 0) return new Promise(r => { resolve0 = () => r(new Uint8Array([0])); });
      if (f === 1) return new Promise((_, rej) => { reject1 = rej; });
      return new Promise(() => {});
    },
  };
  const run4 = renderFrameList({
    host: host4, work: {}, frames: [0, 1, 2, 3, 4], inflight: 3, gpuMeter: m4,
    onFrame: async f => { calledOnFrame.push(f); },
  });
  const expectErr4 = assert.rejects(() => run4, /frame-1-readback-failed/);
  await sleep(10);
  assert.deepEqual(submitted, [0, 1, 2]);
  reject1(new Error('frame-1-readback-failed'));
  await expectErr4;
  resolve0();
  await sleep(10);
  assert.deepEqual(submitted, [0, 1, 2], `后帧读回失败后绝不得再提交新帧：${JSON.stringify(submitted)}`);
  assert.deepEqual(calledOnFrame, [], `后帧失败后不得再调 onFrame：${JSON.stringify(calledOnFrame)}`);
  assert.equal(m4.usage({ final: true }).renderedFrames, 0, '失败后晚完成的第 0 帧不得计入 renderedFrames');
});

test('offscreen cli（--daemon on）：走常驻守护进程量不准显卡秒，定稿标 unmetered、省略 data.cost 并带 data.costGap', { timeout: 30000 }, async () => {
  const dir = tmp();
  const sock = ipcPath(dir, 'usage');
  const usageFile = join(dir, 'daemon.usage.json');
  try {
    const srv = await createDaemonServer({
      socketPath: sock,
      idleTimeoutSec: 0,
      maxCachedWorks: 2,
      loadGpuFn: async () => ({ THREE: {}, TSL: {} }),
      requestDeviceFn: async () => ({ lost: new Promise(() => {}), adapterInfo: { vendor: 'mock', architecture: null, description: 'mock' }, addEventListener() {}, removeEventListener() {}, destroy() {} }),
      createHostFn: async ({ device, width, height, fps }) => ({ device, width, height, fps, isFaulted: () => false, async load() { return { render() {}, dispose() {} }; }, dispose() {} }),
      execJobFn: async ({ params }) => ({ data: { frames: params.frameList?.length ?? 2, width: params.width, height: params.height }, outputs: [], warnings: [], humanLines: [] }),
    });
    try {
      const r = await new Promise(resolve => {
        const c = spawn(process.execPath, [CLI, 'stills', STATE_WORK, '--out', join(dir, 'st'), '--frames', '0,1', '--size', '64x64', '--daemon', 'on', '--socket', sock, '--usage', usageFile, '--json'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        c.stdout.on('data', d => { stdout += d; });
        c.stderr.on('data', d => { stderr += d; });
        c.on('close', status => resolve({ status, stdout, stderr }));
      });
      assert.equal(r.status, 0, r.stderr);
      const env = JSON.parse(r.stdout);
      assert.equal(env.data.cost, undefined, '守护进程模式不得报 data.cost');
      assert.equal(env.data.costGap, 'offscreen-daemon', '守护进程模式必须报 data.costGap');
      const rec = JSON.parse(readFileSync(usageFile, 'utf8'));
      assert.equal(rec.usage.final, true);
      assert.equal(rec.usage.unmetered, 'offscreen-daemon');
      assert.equal(rec.usage.gpuSeconds, null);
      assert.equal(rec.usage.renderedFrames, null);
    } finally { await srv.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('offscreen cli（真 Dawn）：render / stills 正常完成写定稿并带 data.cost，stateKey 复用不重复计', { skip: noEncode, timeout: 120000 }, () => {
  const dir = tmp();
  try {
    // 1) render（--query slow=80，4 帧 → 至少 0.3s）
    const outMp4 = join(dir, 'v.mp4'), uMp4 = join(dir, 'v.usage.json');
    const r1 = spawnSync(process.execPath, [CLI, 'render', SLOW_WORK, '--out', outMp4, '--frames', '0:4', '--size', '64x64', '--query', 'slow=80', '--usage', uMp4, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.equal(r1.status, 0, r1.stderr);
    const e1 = JSON.parse(r1.stdout);
    const rec1 = JSON.parse(readFileSync(uMp4, 'utf8')).usage;
    assert.equal(rec1.final, true);
    assert.equal(rec1.renderedFrames, 4);
    assert.ok(rec1.gpuSeconds >= 0.28, JSON.stringify(rec1));
    assert.deepEqual(e1.data.cost, { gpuSeconds: rec1.gpuSeconds, renderedFrames: 4 });
    assert.equal(e1.data.costGap, undefined);

    // 2) stills
    const stDir = join(dir, 'st'), uSt = join(dir, 'st.usage.json');
    const r2 = spawnSync(process.execPath, [CLI, 'stills', SLOW_WORK, '--out', stDir, '--frames', '0,2,5', '--size', '64x64', '--query', 'slow=60', '--usage', uSt, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.equal(r2.status, 0, r2.stderr);
    const e2 = JSON.parse(r2.stdout);
    const rec2 = JSON.parse(readFileSync(uSt, 'utf8')).usage;
    assert.equal(rec2.final, true);
    assert.equal(rec2.renderedFrames, 3);
    assert.ok(rec2.gpuSeconds >= 0.16, JSON.stringify(rec2));
    assert.deepEqual(e2.data.cost, { gpuSeconds: rec2.gpuSeconds, renderedFrames: 3 });

    // 3) stateKey 复用（yuv420p，6 帧只实际渲 3 帧）
    const outSk = join(dir, 'sk.mp4'), uSk = join(dir, 'sk.usage.json');
    const r3 = spawnSync(process.execPath, [CLI, 'render', STATE_WORK, '--out', outSk, '--frames', '0:6', '--size', '64x64', '--pix-fmt', 'yuv420p', '--usage', uSk, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.equal(r3.status, 0, r3.stderr);
    const rec3 = JSON.parse(readFileSync(uSk, 'utf8')).usage;
    assert.equal(rec3.final, true);
    assert.equal(rec3.renderedFrames, 3, `stateKey 复用后只应计 3 帧：${JSON.stringify(rec3)}`);
    assert.deepEqual(JSON.parse(r3.stdout).data.cost, { gpuSeconds: rec3.gpuSeconds, renderedFrames: 3 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('offscreen cli（真 Dawn）：渲染报错与 IPC stop 中断均同步冻结、清理半成品并写 final:true 定稿', { skip: noEncode, timeout: 120000 }, async () => {
  const dir = tmp();
  try {
    // 1) 第 2 帧抛错：已完成帧与报错前已用时间写定稿且带 data.cost，不留半成品
    const outErr = join(dir, 'err.mp4'), uErr = join(dir, 'err.usage.json');
    const rErr = spawnSync(process.execPath, [CLI, 'render', SLOW_WORK, '--out', outErr, '--frames', '0:6', '--size', '64x64', '--inflight', '1', '--query', 'slow=80&failAt=2', '--usage', uErr, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
    assert.equal(rErr.status, 1, rErr.stderr);
    const recErr = JSON.parse(readFileSync(uErr, 'utf8')).usage;
    assert.equal(recErr.final, true);
    assert.equal(recErr.renderedFrames, 2);
    assert.ok(recErr.gpuSeconds >= 0.14, JSON.stringify(recErr));
    assert.deepEqual(JSON.parse(rErr.stdout).data.cost, { gpuSeconds: recErr.gpuSeconds, renderedFrames: 2 });
    assert.equal(existsSync(outErr), false);
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.partial')), []);

    // 2) IPC { type: 'stop' } 中断慢渲染：冻结计量、清理半成品、写 final:true 定稿，且信号信封与独立计量回执都带 data.cost
    const outStop = join(dir, 'stop.mp4'), uStop = join(dir, 'stop.usage.json'), rStop = join(dir, 'stop.receipt.json');
    const child = spawn(process.execPath, [CLI, 'render', SLOW_WORK, '--out', outStop, '--frames', '0:40', '--size', '64x64', '--inflight', '1', '--query', 'slow=300', '--usage', uStop, '--json'], {
      cwd: ROOT, env: { ...process.env, BEIMING_USAGE_RECEIPT: rStop }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const closed = new Promise(r => child.on('close', c => r(c)));
    // 等占位文件写好后约 1.1s（已进入逐帧渲染）发 IPC stop
    for (let i = 0; i < 100 && !existsSync(uStop); i++) await sleep(50);
    assert.ok(existsSync(uStop), '占位计量文件未写出');
    await sleep(1200);
    child.send({ type: 'stop' });
    const code = await closed;
    assert.equal(code, 143, stderr);
    const recStop = JSON.parse(readFileSync(uStop, 'utf8')).usage;
    assert.equal(recStop.final, true, '中断收尾后应写出定稿');
    assert.ok(recStop.renderedFrames >= 1 && recStop.renderedFrames < 40, JSON.stringify(recStop));
    assert.ok(recStop.gpuSeconds > 0, JSON.stringify(recStop));
    const envStop = JSON.parse(stdout);
    assert.equal(envStop.exitCode, 143);
    assert.deepEqual(envStop.data?.cost, { gpuSeconds: recStop.gpuSeconds, renderedFrames: recStop.renderedFrames }, `取消信封必须带出已定稿 cost：${stdout}`);
    const receiptStop = JSON.parse(readFileSync(rStop, 'utf8'));
    assert.equal(receiptStop.final, true);
    assert.deepEqual(receiptStop.cost, { gpuSeconds: recStop.gpuSeconds, renderedFrames: recStop.renderedFrames });
    assert.equal(existsSync(outStop), false);
    assert.deepEqual(readdirSync(dir).filter(f => f.includes('.partial')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const command of ['batch', 'render']) {
  test(`offscreen ${command}：SIGTERM 回收四个 SIGSTOP 的 VAAPI 探针并写零用量定稿`, { skip: process.platform !== 'linux' || noGpu, timeout: 30000 }, async () => {
    const dir = tmp();
    const dri = join(dir, 'dri.mjs'), fake = join(dir, 'ffmpeg'), usage = join(dir, 'usage.json');
    writeFileSync(dri, `import fs from 'node:fs';
      const readDirectory = fs.readdirSync;
      fs.readdirSync = (path, ...options) => path === '/dev/dri'
        ? ['renderD128', 'renderD129', 'renderD130', 'renderD131'] : readDirectory(path, ...options);
    `);
    writeFileSync(fake, '#!/bin/sh\n: > "$0.pid.$$"\nkill -STOP $$\nexit 1\n', { mode: 0o755 });
    const pids = () => readdirSync(dir).filter(name => /^ffmpeg\.pid\.\d+$/.test(name)).map(name => Number(name.split('.').at(-1)));
    const args = command === 'batch'
      ? [SLOW_WORK, SLOW_WORK, '--out-dir', join(dir, 'batch'), '--concurrency', '2']
      : [SLOW_WORK, '--out', join(dir, 'render.mp4'), '--daemon', 'off'];
    const child = spawn(process.execPath, ['--import', dri, CLI, command, ...args, '--frames', '0:4', '--size', '320x180',
      '--encoder', 'vaapi', '--usage', usage, '--json'], { cwd: ROOT, env: { ...process.env, FFMPEG: fake }, timeout: 20000, killSignal: 'SIGKILL' });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      const stopped = () => pids().filter(pid => /^State:\s+T/m.test(readFileSync(`/proc/${pid}/status`, 'utf8')));
      for (let attempt = 0; attempt < 500 && child.exitCode === null && stopped().length < 4; attempt++) await sleep(20);
      assert.equal(stopped().length, 4, `${stdout}\n${stderr}`);
      assert.equal(pids().length, 4, `${stdout}\n${stderr}`);
      const start = performance.now();
      child.kill('SIGTERM');
      assert.equal(await closed, 143, stderr);
      assert.ok(performance.now() - start < 3500, `等待探针超时：${stdout}`);
      const result = JSON.parse(stdout);
      assert.equal(result.error.code, 'signal.sigterm');
      assert.deepEqual(result.data.cost, { gpuSeconds: 0, renderedFrames: 0 });
      assert.equal(result.data.costGap, undefined);
      assert.equal(JSON.parse(readFileSync(usage, 'utf8')).usage.final, true);
      for (const pid of pids()) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally {
      child.kill('SIGKILL');
      await closed;
      for (const pid of pids()) {
        try {
          if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(fake)) process.kill(pid, 'SIGKILL');
        } catch (error) { assert.ok(['ESRCH', 'ENOENT'].includes(error.code)); }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('offscreen cli：--usage 路径冲突（源码、成片、静帧、events-out 与符号链接别名）首次写入前即拒绝', { timeout: 30000 }, () => {
  const dir = tmp();
  const repoTmp = mkdtempSync(join(ROOT, 'out/bm-off-usage-conflict-'));
  try {
    const workCopy = join(repoTmp, 'work.mjs');
    const workSrc = readFileSync(join(ROOT, SLOW_WORK), 'utf8');
    writeFileSync(workCopy, workSrc);
    const outMp4 = join(dir, 'movie.mp4');
    const eventsOut = join(dir, 'events.json');

    // 1) --usage 与 --out 相同（含悬空符号链接别名）
    const rSameOut = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', outMp4, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rSameOut.status, 2, rSameOut.stderr);
    assert.equal(JSON.parse(rSameOut.stdout).error?.code, 'usage.usage-path-conflict');
    assert.equal(existsSync(outMp4), false, '冲突拒绝前不得写出占位文件');

    if (!IS_WIN) {
      const danglingToOut = join(dir, 'link-to-out.json');
      symlinkSync(outMp4, danglingToOut);
      const rLinkOut = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', danglingToOut, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      assert.equal(rLinkOut.status, 2, rLinkOut.stderr);
      assert.equal(JSON.parse(rLinkOut.stdout).error?.code, 'usage.usage-path-conflict');
      assert.equal(existsSync(outMp4), false);

      const linkToWork = join(dir, 'link-to-work.json');
      symlinkSync(workCopy, linkToWork);
      const rLinkWork = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', linkToWork, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      assert.equal(rLinkWork.status, 2, rLinkWork.stderr);
      assert.equal(JSON.parse(rLinkWork.stdout).error?.code, 'usage.usage-path-conflict');
      assert.equal(readFileSync(workCopy, 'utf8'), workSrc, '冲突拒绝前绝不得覆盖源码');
    }

    // 2) --usage 指向输入源码本身
    const rSameWork = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', workCopy, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rSameWork.status, 2, rSameWork.stderr);
    assert.equal(JSON.parse(rSameWork.stdout).error?.code, 'usage.usage-path-conflict');
    assert.equal(readFileSync(workCopy, 'utf8'), workSrc, '源码必须逐字节完好');

    // 3) --usage 指向 --events-out
    const rEvents = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--events-out', eventsOut, '--usage', eventsOut, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rEvents.status, 2, rEvents.stderr);
    assert.equal(JSON.parse(rEvents.stdout).error?.code, 'usage.usage-path-conflict');

    // 4) stills：--usage 指向输出目录或选中静帧文件
    const stDir = join(dir, 'stills-out');
    const rStDir = spawnSync(process.execPath, [CLI, 'stills', workCopy, '--out', stDir, '--frames', '0,2', '--size', '64x64', '--usage', stDir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rStDir.status, 2, rStDir.stderr);
    assert.equal(JSON.parse(rStDir.stdout).error?.code, 'usage.usage-path-conflict');
    const rStFile = spawnSync(process.execPath, [CLI, 'stills', workCopy, '--out', stDir, '--frames', '0,2', '--size', '64x64', '--usage', join(stDir, 'f000002.png'), '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rStFile.status, 2, rStFile.stderr);
    assert.equal(JSON.parse(rStFile.stdout).error?.code, 'usage.usage-path-conflict');

    // 5) 作品间接依赖源码（如 films/chendu/story.js）与任意已有非计量 JSON 文件（如 film.json）绝不得被覆盖；仅新建或已核验计量 JSON 允许写入
    const depSrcPath = join(repoTmp, 'story.js');
    const depSrcContent = 'export const STORY = "do-not-overwrite";\n';
    writeFileSync(depSrcPath, depSrcContent);
    const rDepSrc = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', depSrcPath, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rDepSrc.status, 2, `指向间接依赖源码 story.js 必须退出 2，实际 ${rDepSrc.status}：${rDepSrc.stderr}`);
    assert.equal(JSON.parse(rDepSrc.stdout).error?.code, 'usage.usage-path-conflict');
    assert.equal(readFileSync(depSrcPath, 'utf8'), depSrcContent, 'story.js 必须一字未改');

    // 真实作品 films/chendu/offscreen.mjs + --usage films/chendu/story.js（若存在）同样绝不得覆盖
    const chenduWork = join(ROOT, 'films/chendu/offscreen.mjs');
    const chenduStory = join(ROOT, 'films/chendu/story.js');
    if (existsSync(chenduWork) && existsSync(chenduStory)) {
      const origStory = readFileSync(chenduStory, 'utf8');
      const rChendu = spawnSync(process.execPath, [CLI, 'render', chenduWork, '--out', outMp4, '--frames', '0:1', '--size', '64x64', '--usage', chenduStory, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      assert.equal(rChendu.status, 2, rChendu.stderr);
      assert.equal(JSON.parse(rChendu.stdout).error?.code, 'usage.usage-path-conflict');
      assert.equal(readFileSync(chenduStory, 'utf8'), origStory, 'films/chendu/story.js 必须一字未改');
    }

    // 已有非计量 JSON（例如 film.json）也必须被拒绝且不被覆盖
    const nonUsageJson = join(dir, 'film.json');
    const nonUsageContent = JSON.stringify({ id: 'demo', title: 'keep-me' }, null, 2) + '\n';
    writeFileSync(nonUsageJson, nonUsageContent);
    const rNonUsage = spawnSync(process.execPath, [CLI, 'render', workCopy, '--out', outMp4, '--frames', '0:2', '--size', '64x64', '--usage', nonUsageJson, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rNonUsage.status, 2, `指向非计量 JSON 必须退出 2，实际 ${rNonUsage.status}：${rNonUsage.stderr}`);
    assert.equal(JSON.parse(rNonUsage.stdout).error?.code, 'usage.usage-path-conflict');
    assert.equal(readFileSync(nonUsageJson, 'utf8'), nonUsageContent, '非计量 JSON 必须一字未改');

    // writeUsageFile 自身也不得覆盖非计量已有文件，但允许覆盖已核验计量记录
    assert.throws(() => writeUsageFile(nonUsageJson, { schemaVersion: 1, command: 'offscreen render', usage: { gpuSeconds: 0, renderedFrames: 0, final: false } }), /usage|计量|覆盖/);
    assert.equal(readFileSync(nonUsageJson, 'utf8'), nonUsageContent);
    const validUsageJson = join(dir, 'existing.usage.json');
    writeUsageFile(validUsageJson, { schemaVersion: 1, command: 'offscreen render', usage: { gpuSeconds: 0.1, renderedFrames: 1, final: true } });
    writeUsageFile(validUsageJson, { schemaVersion: 1, command: 'offscreen render', usage: { gpuSeconds: 0.2, renderedFrames: 2, final: true } });
    assert.equal(JSON.parse(readFileSync(validUsageJson, 'utf8')).usage.renderedFrames, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repoTmp, { recursive: true, force: true });
  }
});

test('renderFrameList：编码回压（onFrame 挂起）期间后帧读回失败须立即唤醒退出并冻结计量', { timeout: 5000 }, async () => {
  const submitted = [];
  let rejectFrame1 = null;
  const host = {
    renderFrame(_w, f) {
      submitted.push(f);
      if (f === 0) return Promise.resolve(new Uint8Array(16));
      if (f === 1) return new Promise((_res, rej) => { rejectFrame1 = rej; });
      return Promise.resolve(new Uint8Array(16));
    },
  };
  const meter = createGpuMeter();
  let enteredOnFrame = false;
  const run = renderFrameList({
    host, work: {}, frames: [0, 1, 2], inflight: 2, gpuMeter: meter,
    onFrame: async () => {
      enteredOnFrame = true;
      // 模拟 FFmpeg 编码管道回压导致 onFrame 长时间挂起
      await new Promise(() => {});
    },
  });
  const expectErr = assert.rejects(() => run, /readback-under-backpressure/);
  for (let i = 0; i < 40 && !enteredOnFrame; i++) await sleep(5);
  assert.equal(enteredOnFrame, true, '第 0 帧应已进入挂起的 onFrame');
  const tFail = performance.now();
  rejectFrame1(new Error('readback-under-backpressure'));
  await Promise.race([
    expectErr,
    sleep(1000).then(() => { throw new Error('编码回压挂住 onFrame 拖死退出'); }),
  ]);
  const elapsedMs = performance.now() - tFail;
  assert.ok(elapsedMs < 500, `后帧读回失败后应立即退出，实际耗时 ${elapsedMs.toFixed(1)}ms`);
  assert.deepEqual(submitted, [0, 1], '失败后不得继续提交第 2 帧');
  const frozen = meter.usage({ final: true });
  await sleep(80);
  assert.deepEqual(meter.usage({ final: true }), frozen, '计量器在失败瞬间已冻结');
});

test('runBatch：必须 await 全部异步 dispose() 完成并核验清理结果（慢清理与清理拒绝）', { timeout: 15000 }, async () => {
  const dir = tmp();
  try {
    const fakeDevice = { adapterInfo: { vendor: 'mock', architecture: 'mock', description: 'mock' } };
    const workFile = join(ROOT, SLOW_WORK);
    // 1) 异步慢清理（120ms）：runBatch 返回前必须等全部 work/host 的 dispose() 完成
    let disposeDone = 0;
    const slowHostFn = async () => ({
      device: fakeDevice,
      async load() { return {}; },
      renderFrame() { return sleep(15).then(() => new Uint8Array(4 * 4 * 4)); },
      async dispose() {
        await sleep(120);
        disposeDone += 1;
      },
    });
    const rSlow = await runBatch(
      [{ id: 'slow-dispose', mode: 'stills', file: workFile, out: join(dir, 'st-slow'), frameList: [0, 1], width: 4, height: 4, fps: 24, inflight: 1, query: '' }],
      { gpu: {}, device: fakeDevice, createHostFn: slowHostFn, concurrency: 1 },
    );
    assert.equal(disposeDone, 1, 'runBatch 返回前必须 await 异步 dispose() 完成');
    assert.equal(rSlow.cleanupOk, true);
    assert.ok(rSlow.cost && rSlow.cost.renderedFrames === 2, JSON.stringify(rSlow));
    assert.equal(rSlow.usage?.final, true);

    // 2) 异步 dispose() 拒绝：不得报 cleanupOk:true 或完整 cost，必须报 cleanup-failed 且保留已核验小计
    const failHostFn = async () => ({
      device: fakeDevice,
      async load() { return {}; },
      renderFrame() { return sleep(20).then(() => new Uint8Array(4 * 4 * 4)); },
      async dispose() {
        await sleep(40);
        throw new Error('async-dispose-boom');
      },
    });
    const rFail = await runBatch(
      [{ id: 'bad-dispose', mode: 'stills', file: workFile, out: join(dir, 'st-bad'), frameList: [0, 1], width: 4, height: 4, fps: 24, inflight: 1, query: '' }],
      { gpu: {}, device: fakeDevice, createHostFn: failHostFn, concurrency: 1 },
    );
    assert.equal(rFail.cleanupOk, false, '异步 dispose() 拒绝时 cleanupOk 必须为 false');
    assert.equal(rFail.cost, undefined, '清理失败时不得返回完整 cost');
    assert.equal(rFail.costGap, 'cleanup-failed');
    assert.equal(rFail.partialCost?.renderedFrames, 2, `清理失败时必须保留已核验小计：${JSON.stringify(rFail)}`);
    assert.ok(rFail.partialCost?.gpuSeconds > 0);
    assert.equal(rFail.usage?.unmetered, 'cleanup-failed');
    assert.deepEqual(rFail.usage?.verified, rFail.partialCost);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('offscreen batch（真 Dawn）：回报汇总 data.cost、写独立定长回执，部分作业失败仍如实计量其余作业', { skip: noEncode, timeout: 120000 }, () => {
  const dir = tmp();
  try {
    const manifest = join(dir, 'batch.json');
    const usageFile = join(dir, 'batch.usage.json');
    const receiptFile = join(dir, 'batch.receipt.json');
    writeFileSync(manifest, JSON.stringify({
      jobs: [
        { id: 'ok-stills', mode: 'stills', work: SLOW_WORK, out: join(dir, 'st-ok'), frames: '0,1', size: '64x64', query: 'slow=60' },
        { id: 'fail-render', mode: 'render', work: SLOW_WORK, out: join(dir, 'v-fail.mp4'), frames: '0:4', size: '64x64', inflight: 1, query: 'slow=60&failAt=1' },
      ],
    }));
    // --usage 与 batch 清单或作业输出冲突也拒绝
    const rBad = spawnSync(process.execPath, [CLI, 'batch', manifest, '--usage', manifest, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(rBad.status, 2, rBad.stderr);
    assert.equal(JSON.parse(rBad.stdout).error?.code, 'usage.usage-path-conflict');

    // 部分失败（failFast=false）：ok-stills 2 帧 + fail-render 第 0 帧共 3 帧全部如实计入 cost 与回执
    const r = spawnSync(process.execPath, [CLI, 'batch', manifest, '--concurrency', '2', '--usage', usageFile, '--json'], {
      cwd: ROOT, env: { ...process.env, BEIMING_USAGE_RECEIPT: receiptFile }, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(r.status, 1, r.stderr);
    const env = JSON.parse(r.stdout);
    assert.ok(env.data?.cost, `offscreen batch 必须回报 data.cost：${r.stdout}`);
    assert.equal(env.data.cost.renderedFrames, 3, JSON.stringify(env.data.cost));
    assert.ok(env.data.cost.gpuSeconds >= 0.14, JSON.stringify(env.data.cost));
    const uRec = JSON.parse(readFileSync(usageFile, 'utf8')).usage;
    assert.equal(uRec.final, true);
    assert.deepEqual({ gpuSeconds: uRec.gpuSeconds, renderedFrames: uRec.renderedFrames }, env.data.cost);
    const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
    assert.equal(receipt.final, true);
    assert.deepEqual(receipt.cost, env.data.cost);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
