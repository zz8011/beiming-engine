// P0 CI 止血回归负测（R2）：Windows env-smoke「C 路线出正式版」192/192 帧后 300s 静默挂死
// （main run 51966440687 与 R1 PR #384 run 51974306165，exitCode=124 timeout.stalled）。
// R1 证伪与 R2 根因：
//   1. Windows 上 Node 子进程管道句柄默认可继承，并发浏览器 / FFmpeg 拷走 stdin 管道写端导致 EOF 丢失；
//      实测 FFmpeg 8.1.3 即使带 -frames:v，libx264 lookahead（40 > 24 帧/块）与 sch_stop() 等待 in#0
//      demuxer 线程仍会阻塞在 stdin 读端且不写 moov → R1 单靠 -frames:v 在真机 CI 被证伪。
//   2. 同一句柄继承机制也会让子进程（ffmpeg/ffprobe）已 exit 后 stdout/stderr 管道仍被兄弟进程持有，
//      导致 Node 'close' 事件永不触发，await run() / waitProcessExit 永久挂起。
//   3. 收尾阶段第 5 路探测/重放浏览器（openProbe → openFilm）若在 launchBrowser / 初始化页面 /
//      patchCheck 卡住，原代码缺乏 timeoutMs 与 AbortSignal 守卫。
// R2 根治：
//   - Windows（shouldSpoolChunkInput）上块编码器与 planMode 将帧落盘到 workDir 临时缓冲文件并关闭流，
//     再以 stdio:['ignore','ignore','inherit'] + windowsHide:true + -i <spoolFile> 启动 FFmpeg（逐字节同码流）；
//   - chunks.mjs（waitProcessExit）与 ffmpeg.mjs（run/must/probe/streamSignature）补 exit 后 closeGraceMs
//     销毁管道结算、即时 abort 结算、迟到 spawn error 吞错防崩溃与超时守卫（timeout.ffmpeg / timeout.ffprobe）；
//   - gpu.mjs（launchBrowser）与 page.mjs（openFilm）补全 timeoutMs / AbortSignal 守卫；
//   - video.mjs 在合并分块与核对码流阶段输出客观阶段日志。
//   node --test tests/render/ffmpeg-stdin-eof-hardening.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { renderRange, shouldSpoolChunkInput, waitProcessExit } from '../../engine/render/lib/chunks.mjs';
import { run as runChild, must as mustChild, probe as probeFile } from '../../engine/render/lib/ffmpeg.mjs';
import { launchBrowser } from '../../engine/render/lib/gpu.mjs';
import { RenderError } from '../../engine/render/lib/errors.mjs';

const mkTmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmDir = dir => fsRetryRm(dir, { recursive: true, force: true, maxRetries: 10, baseDelayMs: 50, maxDelayMs: 200 });
const sha256File = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const FRAME_BYTES = 8;
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0
  && spawnSync('ffprobe', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

function makeMockFilm(capture, { dur = 1, pageFps = 24 } = {}) {
  let fatal = null;
  let rejectFailed;
  const failed = new Promise((_, reject) => { rejectFailed = reject; });
  failed.catch(() => {});
  return {
    origin: 'http://127.0.0.1:1',
    page: {
      evaluate: async (fn, arg) => {
        if (arg && typeof arg === 'object' && 'frame' in arg && 'fps' in arg) {
          return { f: arg.frame, t: arg.frame / arg.fps, texts: [], runs: [], dom: [], plates: [], contrast: [] };
        }
        const src = String(fn);
        if (src.includes('document.fonts')) return { faces: [], set: [], errors: [] };
        if (src.includes('platesErr')) return { three: false, platesErr: null };
        return 0;
      },
      viewportSize: () => ({ width: 16, height: 16 }),
    },
    contract: { dur, pageFps, texts: false },
    info: { renderer: 'SwiftShader', angle: 'swiftshader', software: true },
    requests: new Map(),
    external: [],
    warnings: [],
    check() { if (fatal) throw fatal; },
    failed,
    capture,
    close: async () => {},
    fail(err) { if (!fatal) { fatal = err; rejectFailed(err); } },
  };
}

// 假 FFmpeg（POSIX 直跑）：严格验证 Windows spool 模式必须传真实缓冲文件 + stdin 非管道（stdio[0]='ignore'）+ -frames:v；
// 若退回 -i - 则模拟 FFmpeg 8 缺少 EOF 的永久挂起。
const FAKE_SPOOL_FFMPEG = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const iIdx = argv.indexOf('-i');
const src = iIdx >= 0 ? argv[iIdx + 1] : null;
const nIdx = argv.indexOf('-frames:v');
const N = nIdx >= 0 ? Number(argv[nIdx + 1]) : null;
const out = argv[argv.length - 1];
const markerDir = process.env.BM_FAKE_MARKER_DIR || '';

if (!src || src === '-') {
  // 模拟 FFmpeg 8.1.3 在 stdin 写端被继承（EOF 丢失）时即使带 -frames:v 仍永久挂起
  setInterval(() => {}, 3600000);
} else {
  let stdinIsPipe = false;
  try { stdinIsPipe = fs.fstatSync(0).isFIFO(); } catch { stdinIsPipe = false; }
  const spoolBuf = fs.readFileSync(src);
  fs.writeFileSync(out, JSON.stringify({ frames: N, bytes: spoolBuf.length }));
  if (markerDir) {
    fs.writeFileSync(path.join(markerDir, 'ff-' + process.pid + '.json'), JSON.stringify({
      src,
      inputIsFile: src !== '-' && fs.existsSync(src),
      stdinIsPipe,
      framesArg: N,
      spoolBytes: spoolBuf.length,
      firstByte: spoolBuf[0] ?? null,
      lastByte: spoolBuf[spoolBuf.length - 1] ?? null,
    }));
  }
  process.exit(0);
}
`;

const FAKE_FFPROBE = `#!/usr/bin/env node
const fs = require('node:fs');
const file = process.argv[process.argv.length - 1];
const frames = Number(JSON.parse(fs.readFileSync(file, 'utf8')).frames);
process.stdout.write(JSON.stringify({
  streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', profile: 'High', level: 31,
    width: 16, height: 16, pix_fmt: 'yuv420p', color_range: 'tv', color_space: 'bt709',
    color_primaries: 'bt709', color_transfer: 'bt709', r_frame_rate: '24/1', avg_frame_rate: '24/1',
    nb_read_packets: String(frames) }],
  format: { duration: String(frames / 24), size: String(fs.statSync(file).size) },
}));
`;

const FAKE_HANG_FFPROBE = `#!/usr/bin/env node
setInterval(() => {}, 60000);
`;

function writeExecutable(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

function makeTinyPng(w = 16, h = 16, seed = 0) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + w * 3) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = ((x + seed) * 16) & 255;
      raw[row + 2 + x * 3] = ((y + seed) * 16) & 255;
      raw[row + 3 + x * 3] = (128 + seed * 17) & 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('1. 平台策略与真 FFmpeg 逐字节等价：Windows spool 与管道模式产出逐字节一致的 MP4 与 QA 遥测（含 -dec 0:0），零残留/零泄漏', { skip: !hasFfmpeg ? '缺少 FFmpeg' : false }, async () => {
  assert.equal(shouldSpoolChunkInput('win32'), true, 'win32 必须默认启用分块临时缓冲模式');
  assert.equal(shouldSpoolChunkInput('linux'), false, 'linux 默认保留管道直喂模式');
  assert.equal(shouldSpoolChunkInput('darwin'), false, 'darwin 默认保留管道直喂模式');

  const dirPipe = mkTmp('bm-spool-pipe-');
  const dirSpool = mkTmp('bm-spool-file-');
  const pngs = Array.from({ length: 6 }, (_, i) => makeTinyPng(16, 16, i));
  const qaSpec = { width: 16, height: 16, frames: 6, fps: 24, plates: { maxStdPx: 2, minCoverage: 0.9 }, evaluation: [] };
  let samples = 0;
  try {
    const runMode = async (workDir, spoolInput) => {
      const live = new Set();
      const ac = new AbortController();
      let idx = 0;
      const film = makeMockFilm(async () => pngs[idx++]);
      const res = await renderRange({
        dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 3], [3, 6]], workers: 1,
        intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
        workDir, qaSpec, openOptions: {}, firstFilm: film, signal: ac.signal, live, frameTimeoutMs: 60_000, spoolInput,
      });
      assert.equal(live.size, 0, `spoolInput=${spoolInput} 收尾后 live 子进程集合必须清零`);
      assert.equal(getEventListeners(ac.signal, 'abort').length, 0, `spoolInput=${spoolInput} 不得泄漏 abort 监听`);
      assert.deepEqual(
        fs.readdirSync(workDir).filter(n => n.includes('.partial') || n.endsWith('.in') || n.endsWith('.gray')),
        [],
        `spoolInput=${spoolInput} 不得残留临时文件或灰度碎片`,
      );
      return res;
    };

    const rPipe = await runMode(dirPipe, false);
    const rSpool = await runMode(dirSpool, true);
    assert.equal(rPipe.stats.renderedFrames, 6);
    assert.equal(rSpool.stats.renderedFrames, 6);
    assert.deepEqual(rSpool.hashes, rPipe.hashes, '两模式帧哈希必须完全一致');
    assert.deepEqual(rSpool.qaRecords.telemetry, rPipe.qaRecords.telemetry, '两模式 -dec 0:0 QA 视觉遥测必须完全一致');
    samples++;

    for (let i = 0; i < rPipe.files.master.length; i++) {
      assert.equal(sha256File(rSpool.files.master[i]), sha256File(rPipe.files.master[i]), `第 ${i} 块 MP4 必须逐字节一致`);
    }
    samples++;
    assert.equal(samples, 2);
    process.stderr.write(`[ffmpeg-stdin-eof-hardening] real-ffmpeg spool vs pipe bit-identical+telemetry verified samples=${samples}/2\n`);
  } finally {
    await rmDir(dirPipe);
    await rmDir(dirSpool);
  }
});

test('2. 负测：Windows spool 模式必须以封闭缓冲文件 + stdin=ignore 启 FFmpeg（退回 -i - 必挂死），零临时文件残留', { skip: process.platform === 'win32' ? '假编码器是 node shebang 脚本，win32 由测试 1/3/4/5/6/7 覆盖' : false }, async () => {
  const dir = mkTmp('bm-spool-neg-');
  const live = new Set();
  const ac = new AbortController();
  const prevEnv = {
    FFMPEG: process.env.FFMPEG,
    FFPROBE: process.env.FFPROBE,
    BM_FAKE_MARKER_DIR: process.env.BM_FAKE_MARKER_DIR,
  };
  let samples = 0;
  try {
    const markerDir = path.join(dir, 'markers');
    fs.mkdirSync(markerDir, { recursive: true });
    process.env.FFMPEG = writeExecutable(dir, 'fake-ffmpeg.cjs', FAKE_SPOOL_FFMPEG);
    process.env.FFPROBE = writeExecutable(dir, 'fake-ffprobe.cjs', FAKE_FFPROBE);
    process.env.BM_FAKE_MARKER_DIR = markerDir;

    let fed = 0;
    const film = makeMockFilm(async () => { fed++; return Buffer.alloc(FRAME_BYTES, fed); });
    const run = renderRange({
      dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 3]], workers: 1,
      intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264', '-preset', 'ultrafast'] }],
      workDir: dir, openOptions: {}, firstFilm: film, signal: ac.signal, live, frameTimeoutMs: 60_000,
      spoolInput: true,
    });
    const HANG = Symbol('stall');
    let watchdog;
    const winner = await Promise.race([
      run.then(r => ({ ok: r }), e => ({ err: e })),
      // watchdog: 假编码器毫秒级完成，仅防 spoolInput 失效退回 -i - 导致测试永久挂起
      new Promise(r => { watchdog = setTimeout(() => r(HANG), 10_000); }),
    ]);
    clearTimeout(watchdog);
    if (winner === HANG) {
      ac.abort(new Error('watchdog: spoolInput 未生效，退回 stdin 管道导致收尾挂死'));
      await run.catch(() => {});
      assert.fail('spoolInput 场景下块收尾挂死');
    }
    if (winner.err) throw winner.err;
    assert.equal(fed, 3);
    assert.equal(winner.ok.stats.renderedFrames, 3);
    samples++;

    const markers = fs.readdirSync(markerDir).filter(n => n.endsWith('.json'));
    assert.equal(markers.length, 1);
    const m = JSON.parse(fs.readFileSync(path.join(markerDir, markers[0]), 'utf8'));
    assert.equal(m.inputIsFile, true, 'spool 模式必须把真实缓冲文件传给 -i');
    assert.equal(m.stdinIsPipe, false, 'spool 模式必须使用 stdio[0]=ignore，严禁打开 stdin 管道');
    assert.equal(m.framesArg, 3, '必须保留 -frames:v 3 强约束帧数');
    assert.equal(m.spoolBytes, 3 * FRAME_BYTES, '缓冲文件必须写满 3 帧字节且已关闭后再启 FFmpeg');
    assert.equal(m.firstByte, 1);
    assert.equal(m.lastByte, 3);
    samples++;

    assert.equal(live.size, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.partial') || n.endsWith('.in')), [], '收尾后必须删除缓冲文件与半成品');
    assert.ok(fs.existsSync(path.join(dir, 'master-000000-000003.mp4')));
    samples++;
    assert.equal(samples, 3);
    process.stderr.write(`[ffmpeg-stdin-eof-hardening] spool-file + stdin=ignore negative verified samples=${samples}/3\n`);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await rmDir(dir);
  }
});

test('3. 负测：chunks.mjs waitProcessExit 与 spool 模式中途 abort——管道句柄被继承拖住 close 时按 closeGraceMs 结算，abort 零残留（全平台）', async () => {
  const dir = mkTmp('bm-chunks-wait-abort-');
  const holderPidFile = path.join(dir, 'holder.pid');
  let samples = 0;
  try {
    // 3a: 真实 piped stdio + 脱离孙进程继承 stdout/stderr 拖住 'close'，验证 waitProcessExit 的 closeGraceMs 兜底生效
    const childCode = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
        detached: true,
        stdio: ['ignore', process.stdout, process.stderr],
        windowsHide: true,
      });
      fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));
      holder.unref();
      process.exit(0);
    `;
    const child = spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let closeObserved = false;
    child.once('close', () => { closeObserved = true; });
    const waited = waitProcessExit(child, { closeGraceMs: 120 });
    const HANG = Symbol('wait-hang');
    let watchdog;
    const winner = await Promise.race([
      waited,
      // watchdog: 若 waitProcessExit 缺少 closeGraceMs 销毁管道兜底，'close' 被孙进程阻塞永不触发
      new Promise(r => { watchdog = setTimeout(() => r(HANG), 5_000); }),
    ]);
    clearTimeout(watchdog);
    assert.notEqual(winner, HANG, 'waitProcessExit 在 exit 后 close 被继承句柄拖住时不得永久挂起');
    assert.equal(winner.code, 0);
    assert.equal(closeObserved, false, '结算必须由 closeGraceMs 触发（而非管道自然关闭），消除假绿');
    samples++;

    // 3b: spool 模式中途 abort 清理 .chunk-*.in 与 abort 监听
    const live = new Set();
    const ac = new AbortController();
    const reason = new Error('injected-spool-abort');
    let n = 0;
    const film = makeMockFilm(async () => {
      n++;
      if (n === 2) ac.abort(reason);
      return Buffer.alloc(FRAME_BYTES, n);
    });
    await assert.rejects(
      renderRange({
        dir: '.', query: '', w: 16, h: 16, fps: 24, chunks: [[0, 4]], workers: 1,
        intermediate: 'png', outputs: [{ kind: 'master', vf: 'format=yuv420p', args: ['-c:v', 'libx264'] }],
        workDir: dir, openOptions: {}, firstFilm: film, signal: ac.signal, live, frameTimeoutMs: 60_000,
        spoolInput: true,
      }),
      err => err === reason,
    );
    assert.equal(live.size, 0);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0);
    assert.deepEqual(fs.readdirSync(dir).filter(n => n.endsWith('.in') || n.includes('.partial')), [], 'abort 后不得残留 .in 缓冲文件');
    samples++;
    assert.equal(samples, 2);
    process.stderr.write(`[ffmpeg-stdin-eof-hardening] waitProcessExit closeGrace + spool abort verified samples=${samples}/2\n`);
  } finally {
    try {
      if (fs.existsSync(holderPidFile)) process.kill(Number(fs.readFileSync(holderPidFile, 'utf8').trim()), 'SIGKILL');
    } catch { /* 孙进程已退出 */ }
    await rmDir(dir);
  }
});

test('4. 负测：ffmpeg.mjs run() 子进程已 exit 但孙进程继承 stdout/stderr 拖住 close 时，必须在 closeGraceMs 后结算（全平台）', async () => {
  const dir = mkTmp('bm-run-closegrace-');
  const holderPidFile = path.join(dir, 'holder.pid');
  const live = new Set();
  const childCode = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
      detached: true,
      stdio: ['ignore', process.stdout, process.stderr],
      windowsHide: true,
    });
    fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid));
    holder.unref();
    process.stdout.write('{"ok":true}\\n', () => process.exit(0));
  `;
  try {
    const p = runChild(process.execPath, ['-e', childCode], { capture: true, live, closeGraceMs: 120 });
    const HANG = Symbol('close-hang');
    let watchdog;
    const winner = await Promise.race([
      p.then(r => ({ ok: r }), e => ({ err: e })),
      // watchdog: 若未实现 exit 后 closeGraceMs 销毁管道兜底，run() 会被孙进程继承句柄永久挂死
      new Promise(r => { watchdog = setTimeout(() => r(HANG), 5_000); }),
    ]);
    clearTimeout(watchdog);
    assert.notEqual(winner, HANG, '子进程已 exit 但 close 被继承句柄阻塞时，run() 绝不能永久挂起');
    if (winner.err) throw winner.err;
    assert.equal(winner.ok.code, 0);
    assert.match(winner.ok.stdout, /\{"ok":true\}/);
    assert.equal(live.size, 0);
    process.stderr.write('[ffmpeg-stdin-eof-hardening] ffmpeg.run closeGraceMs fallback verified samples=1/1\n');
  } finally {
    try {
      if (fs.existsSync(holderPidFile)) process.kill(Number(fs.readFileSync(holderPidFile, 'utf8').trim()), 'SIGKILL');
    } catch { /* 孙进程已退出 */ }
    await rmDir(dir);
  }
});

test('5. 负测：ffmpeg.mjs must() / probe() / run() 超时、中止与迟到 spawn ENOENT 必须安全结算且零监听泄漏', async () => {
  const live = new Set();
  let samples = 0;

  // 5a: must() 超时 → RenderError('timeout.ffmpeg', exitCode=124)
  await assert.rejects(
    mustChild(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], '卡死编码', { timeoutMs: 120, live }),
    err => err instanceof RenderError && err.code === 'timeout.ffmpeg' && err.exitCode === 124,
  );
  assert.equal(live.size, 0, '超时杀进程后 live 必须清零');
  samples++;

  // 5b: run() 外部 abort 立即杀进程结算且零监听泄漏
  const ac = new AbortController();
  const reason = new Error('abort-hung-child');
  const p = runChild(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { signal: ac.signal, live });
  // watchdog: 触发卡死子进程的外部中止以验证 run() 即时结算，非精度断言
  const abortTimer = setTimeout(() => ac.abort(reason), 80);
  try {
    await assert.rejects(p, err => err === reason);
  } finally {
    clearTimeout(abortTimer);
  }
  assert.equal(live.size, 0, 'abort 杀进程后 live 必须清零');
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'run() 不得泄漏 abort 监听');
  samples++;

  // 5c: abort 抢在异步 spawn ENOENT 之前结算时，迟到的 ChildProcess 'error' 不得触发未捕获异常崩进程
  const acEnoent = new AbortController();
  const enoentReason = new Error('abort-before-enoent');
  const pEnoent = runChild(path.join(os.tmpdir(), 'definitely-nonexistent-ffmpeg-binary-xyz'), [], { signal: acEnoent.signal, live });
  acEnoent.abort(enoentReason);
  await assert.rejects(pEnoent, err => err === enoentReason);
  // watchdog: 留一个事件循环拍让异步 spawn ENOENT 落地，验证 error 监听仍在而不炸主进程
  await new Promise(r => setTimeout(r, 30));
  assert.equal(live.size, 0);
  assert.equal(getEventListeners(acEnoent.signal, 'abort').length, 0);
  samples++;

  // 5d: probe() 超时 → RenderError('timeout.ffprobe', exitCode=124)（POSIX 假 ffprobe）
  if (process.platform !== 'win32') {
    const dir = mkTmp('bm-probe-timeout-');
    const prev = process.env.FFPROBE;
    try {
      process.env.FFPROBE = writeExecutable(dir, 'hang-ffprobe.cjs', FAKE_HANG_FFPROBE);
      await assert.rejects(
        probeFile(path.join(dir, 'dummy.mp4'), { timeoutMs: 120, live }),
        err => err instanceof RenderError && err.code === 'timeout.ffprobe' && err.exitCode === 124,
      );
      assert.equal(live.size, 0);
      samples++;
    } finally {
      if (prev === undefined) delete process.env.FFPROBE; else process.env.FFPROBE = prev;
      await rmDir(dir);
    }
  }
  assert.ok(samples >= 3);
  process.stderr.write(`[ffmpeg-stdin-eof-hardening] ffmpeg timeout+abort+late-enoent verified samples=${samples}\n`);
});

test('6. 负测与契约：launchBrowser 预中止立即失败且零泄漏；openFilm 必须以 readyMs + signal 守卫启动/初始化/补丁检查', async () => {
  const ac = new AbortController();
  const reason = new Error('pre-aborted-browser-launch');
  ac.abort(reason);
  await assert.rejects(launchBrowser({ signal: ac.signal, timeoutMs: 5000 }), err => err === reason);
  assert.equal(getEventListeners(ac.signal, 'abort').length, 0);

  const gpuSrc = fs.readFileSync(path.resolve('engine/render/lib/gpu.mjs'), 'utf8');
  const pageSrc = fs.readFileSync(path.resolve('engine/render/page.mjs'), 'utf8');
  assert.match(gpuSrc, /timeout:\s*timeoutMs/, 'launchBrowser 必须向 chromium.launch 透传 timeout');
  assert.match(gpuSrc, /e\?\.name === 'TimeoutError'[\s\S]*?'timeout\.page'/, 'launchBrowser 超时必须映射 timeout.page');
  assert.match(gpuSrc, /launch\.then\(b => b\.close\(\)\.catch/, 'launchBrowser 中止后迟到实例必须关闭');
  assert.match(pageSrc, /launchBrowser\(\{\s*angle:\s*ANGLE,\s*handleSignals,\s*timeoutMs:\s*readyMs,\s*signal\s*\}\)/, 'openFilm 必须向 launchBrowser 传 readyMs 与 signal');
  assert.match(pageSrc, /action:\s*'初始化页面',\s*code:\s*'timeout\.page'/, 'openFilm 必须用 guardFilmOp 守卫页面初始化');
  assert.match(pageSrc, /patchCheck\(page,\s*'页面就绪之前：'\)[\s\S]*?action:\s*'核对着色器补丁',\s*code:\s*'timeout\.page'/, 'openFilm 必须用 guardFilmOp 守卫 READY 后 patchCheck');
  process.stderr.write('[ffmpeg-stdin-eof-hardening] browser launch + openFilm guard verified samples=7/7\n');
});

test('7. 源码契约：chunks.mjs 双输出分支 + Windows spool + video.mjs planMode 与收尾阶段日志不得回退', () => {
  const chunksSrc = fs.readFileSync(path.resolve('engine/render/lib/chunks.mjs'), 'utf8');
  const videoSrc = fs.readFileSync(path.resolve('engine/render/video.mjs'), 'utf8');
  let samples = 0;

  const chunkHits = chunksSrc.match(/'-frames:v',\s*String\(b - a\)/g) ?? [];
  assert.equal(chunkHits.length, 2, `chunks.mjs 两个输出分支都必须带 -frames:v <块帧数>（实得 ${chunkHits.length} 处）`);
  assert.doesNotMatch(chunksSrc, /outputs\[0\]\.args,\s*partial\[0\]\)/, '不得回退为无 -frames:v 的单输出写法');
  samples++;

  assert.match(chunksSrc, /shouldSpoolChunkInput\s*=\s*\(platform = process\.platform\)\s*=>\s*platform === 'win32'/, 'win32 必须默认走临时文件缓冲模式');
  assert.match(chunksSrc, /stdio:\s*\[spoolInput \? 'ignore' : 'pipe',\s*'ignore',\s*'inherit'\],\s*windowsHide:\s*true/, 'spool 模式必须使用 stdin:ignore 与 windowsHide:true');
  assert.match(chunksSrc, /export function waitProcessExit\(child,\s*\{\s*closeGraceMs/, 'chunks.mjs 必须用 waitProcessExit 守卫 exit-after-close 挂起');
  samples++;

  assert.match(videoSrc, /shouldSpoolChunkInput\(\)/, 'video.mjs planMode 在 Windows 上也必须使用临时文件缓冲');
  assert.match(videoSrc, /'-frames:v',\s*String\(k\)/, 'video.mjs planMode 的 lane 编码器必须带 -frames:v k');
  assert.match(videoSrc, /log\.info\(`合并 \$\{chunks\.length\} 个分块…`\)/, 'video.mjs 合并分块前必须输出客观阶段日志');
  assert.match(videoSrc, /log\.info\('核对母版视频码流…'\)/, 'video.mjs 核对码流前必须输出客观阶段日志');
  samples++;

  assert.equal(samples, 3);
  process.stderr.write(`[ffmpeg-stdin-eof-hardening] source contract verified samples=${samples}/3\n`);
});
