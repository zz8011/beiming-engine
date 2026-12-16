// tools/rtx/capture-bench.mjs 的异常清理测试：在临时沙盒里用桩页面与桩 FFmpeg 复现
// 打开多路浏览器中途失败与取帧编码中途失败，核对已开的浏览器、WebSocket 服务与 FFmpeg 子进程均已清理。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const IS_WIN = process.platform === 'win32';

function makeSandbox(t, { scenario }) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-capbench-test-')));
  const pidDir = path.join(base, 'ffmpeg-pids');
  t.after(() => cleanupSandbox(base, pidDir));

  fs.mkdirSync(path.join(base, 'tools', 'rtx'), { recursive: true });
  fs.mkdirSync(path.join(base, 'engine', 'render', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'tools/rtx/capture-bench.mjs'), path.join(base, 'tools/rtx/capture-bench.mjs'));
  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(base, 'core/foundation'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(base, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(base, 'node_modules'), IS_WIN ? 'junction' : 'dir');

  const logFile = path.join(base, 'events.jsonl');
  const fakeFf = path.join(base, 'fake-ffmpeg.cjs');

  if (!IS_WIN) {
    // 桩 FFmpeg：若是探测/解码命令立即退出 0；若是 lane 编码命令则原子写入 PID 并保持存活直到被终止
    fs.writeFileSync(fakeFf, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('-encoders')) { process.stdout.write(''); process.exit(0); }
if (args.includes('-f') && args[args.indexOf('-f') + 1] === 'rawvideo' && args.includes('image2pipe')) {
  process.stdout.write(Buffer.alloc(64));
  process.exit(0);
}
${writePidSnippet(pidDir)}
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  }

  fs.writeFileSync(path.join(base, 'engine/render/lib/ffmpeg.mjs'), `
export const COLOR = { png: 'format=yuv420p', jpeg: 'format=yuv420p' };
export const TAGS = [];
export const x264Args = () => ['-c:v', 'libx264'];
export const FFMPEG = () => ${JSON.stringify(IS_WIN ? process.execPath : fakeFf)};
`);

  fs.writeFileSync(path.join(base, 'engine/render/page.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const log = ev => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(ev) + '\\n');
let opened = 0;
export async function openFilm() {
  const id = ++opened;
  if (${JSON.stringify(scenario)} === 'open-fail-3rd' && id === 3) {
    throw new Error('模拟第 3 路浏览器打开失败');
  }
  log({ type: 'open', id });
  let closed = false;
  let wsOpened = false;
  return {
    gpu: 'MockGPU',
    info: { angle: 'metal' },
    page: {
      async unroute() {},
      async evaluate(fn, arg) {
        const src = String(fn);
        if (src.includes('__cap.open')) {
          wsOpened = true;
          log({ type: 'ws-open', id, url: arg });
          return;
        }
        if (src.includes('__cap.send')) {
          throw new Error('模拟 WebSocket 推帧失败');
        }
        if (src.includes('__cap.shut')) {
          wsOpened = false;
          log({ type: 'ws-shut', id });
          return;
        }
        if (src.includes('__cap.grab')) return Buffer.alloc(64).toString('base64');
        if (src.includes('__cap.time')) return 0.5;
        return { W: 4, H: 4 };
      },
    },
    async capture() {
      if (${JSON.stringify(scenario)} === 'lane-png-fail' && globalThis.__inLane) {
        ${waitPidSnippet(pidDir)}
        throw new Error('模拟截图取帧失败');
      }
      return Buffer.from('png');
    },
    async close() {
      if (!closed) { closed = true; log({ type: 'close', id }); }
    },
  };
}
let renderCalls = 0;
export async function renderFrame() {
  renderCalls++;
  // 预热与一致性检查之后进入 lane 阶段
  if (renderCalls >= 2) globalThis.__inLane = true;
}
export async function closeServer() {
  log({ type: 'close-server' });
}
`);

  return { base, logFile, pidDir };
}

function writePidSnippet(pidDir) {
  return `const _pidDir = ${JSON.stringify(pidDir)};
fs.mkdirSync(_pidDir, { recursive: true });
const _pidTmp = path.join(_pidDir, '.' + process.pid + '.tmp');
const _pidDst = path.join(_pidDir, process.pid + '.pid');
fs.writeFileSync(_pidTmp, String(process.pid) + '\\n');
fs.renameSync(_pidTmp, _pidDst);`;
}

function waitPidSnippet(pidDir) {
  return `const _pidDir = ${JSON.stringify(pidDir)};
const _hasValidPid = () => fs.existsSync(_pidDir) && fs.readdirSync(_pidDir).some(name => {
  if (!name.endsWith('.pid')) return false;
  const pid = Number(fs.readFileSync(path.join(_pidDir, name), 'utf8').trim());
  return Number.isInteger(pid) && pid > 0;
});
while (!_hasValidPid()) await new Promise(r => setTimeout(r, 10));`;
}

function readEvents(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

function readPids(pidDir) {
  if (!fs.existsSync(pidDir)) return [];
  const pids = [];
  for (const name of fs.readdirSync(pidDir)) {
    if (!name.endsWith('.pid')) continue;
    const pid = Number(fs.readFileSync(path.join(pidDir, name), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

function cleanupSandbox(base, pidDir) {
  try {
    for (const pid of readPids(pidDir)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function assertNonZeroExit(r, label) {
  assert.equal(r.error, undefined, `${label} 子进程执行出错：${r.error?.message}\nstderr:\n${r.stderr}`);
  assert.equal(r.signal, null, `${label} 子进程被信号中断（${r.signal}）\nstderr:\n${r.stderr}`);
  assert.notEqual(r.status, null, `${label} 子进程退出码为 null\nstderr:\n${r.stderr}`);
  assert.notEqual(r.status, 0, `${label} 应非零退出\nstderr:\n${r.stderr}`);
}

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('并发打开多路浏览器中途失败时，已打开的浏览器全部关闭不泄漏', t => {
  const sb = makeSandbox(t, { scenario: 'open-fail-3rd' });
  const r = spawnSync(process.execPath, [
    path.join(sb.base, 'tools/rtx/capture-bench.mjs'), '.',
    '--out', path.join(sb.base, 'out'), '--frames', '4', '--reps', '1', '--lanes', '1,3',
  ], { cwd: sb.base, encoding: 'utf8', timeout: 15_000 });
  assertNonZeroExit(r, '第 3 路失败');
  const events = readEvents(sb.logFile);
  const opens = events.filter(e => e.type === 'open').map(e => e.id).sort();
  const closes = events.filter(e => e.type === 'close').map(e => e.id).sort();
  assert.deepEqual(opens, [1, 2], '前两路浏览器已打开');
  assert.deepEqual(closes, [1, 2], `异常退出时前两路浏览器必须全部关闭，实际：${JSON.stringify(events)}`);
});

test('lane 截图取帧异常时，FFmpeg 子进程被终止且浏览器全部关闭', { skip: IS_WIN ? 'Windows 不支持直接 spawn 脚本作为 FFmpeg' : false }, t => {
  const sb = makeSandbox(t, { scenario: 'lane-png-fail' });
  const r = spawnSync(process.execPath, [
    path.join(sb.base, 'tools/rtx/capture-bench.mjs'), '.',
    '--out', path.join(sb.base, 'out'), '--frames', '4', '--reps', '1', '--lanes', '1', '--single', 'png',
  ], { cwd: sb.base, encoding: 'utf8', timeout: 15_000 });
  assertNonZeroExit(r, 'lane 截图取帧异常');
  const pids = readPids(sb.pidDir);
  assert.ok(pids.length >= 1, '应已启动 FFmpeg 子进程');
  for (const pid of pids) {
    assert.equal(isAlive(pid), false, `FFmpeg 进程 ${pid} 在异常后仍存活（泄漏）`);
  }
  const events = readEvents(sb.logFile);
  const opens = events.filter(e => e.type === 'open').map(e => e.id);
  const closes = events.filter(e => e.type === 'close').map(e => e.id);
  assert.deepEqual(closes, opens, `浏览器未关闭：${JSON.stringify(events)}`);
});

test('lane WebSocket 推帧异常时，关闭页面连接与 WSS、终止 FFmpeg 并关闭浏览器', { skip: IS_WIN ? 'Windows 不支持直接 spawn 脚本作为 FFmpeg' : false }, t => {
  const base2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-capbench-ws-')));
  const pidDir2 = path.join(base2, 'ws-ffmpeg-pids');
  const logFile2 = path.join(base2, 'ws-events.jsonl');
  t.after(() => cleanupSandbox(base2, pidDir2));
  fs.mkdirSync(path.join(base2, 'tools', 'rtx'), { recursive: true });
  fs.mkdirSync(path.join(base2, 'engine', 'render', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'tools/rtx/capture-bench.mjs'), path.join(base2, 'tools/rtx/capture-bench.mjs'));
  fs.cpSync(path.join(ROOT, 'core/foundation'), path.join(base2, 'core/foundation'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(base2, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(base2, 'node_modules'), 'dir');

  const fakeFf2 = path.join(base2, 'fake-ffmpeg.cjs');
  fs.writeFileSync(fakeFf2, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('-encoders')) { process.stdout.write(''); process.exit(0); }
const out = args.at(-1) || '';
if (args.includes('image2pipe') && args.includes('rawvideo')) { process.stdout.write(Buffer.alloc(64)); process.exit(0); }
if (out.includes('rgba-ws')) {
  ${writePidSnippet(pidDir2)}
  setInterval(() => {}, 1000);
} else {
  process.stdin.resume();
  process.stdin.on('end', () => {
    if (out.endsWith('.mp4')) fs.writeFileSync(out, 'ok');
    process.exit(0);
  });
}
`, { mode: 0o755 });

  fs.writeFileSync(path.join(base2, 'engine/render/lib/ffmpeg.mjs'), `
export const COLOR = { png: 'format=yuv420p', jpeg: 'format=yuv420p' };
export const TAGS = [];
export const x264Args = () => ['-c:v', 'libx264'];
export const FFMPEG = () => ${JSON.stringify(fakeFf2)};
`);

  fs.writeFileSync(path.join(base2, 'engine/render/page.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const log = ev => fs.appendFileSync(${JSON.stringify(logFile2)}, JSON.stringify(ev) + '\\n');
let opened = 0;
export async function openFilm() {
  const id = ++opened;
  log({ type: 'open', id });
  let closed = false;
  return {
    gpu: 'MockGPU',
    info: { angle: 'metal' },
    page: {
      async unroute() {},
      async evaluate(fn, arg) {
        const src = String(fn);
        if (src.includes('__cap.open')) { log({ type: 'ws-open', id, url: arg }); return; }
        if (src.includes('__cap.send')) {
          ${waitPidSnippet(pidDir2)}
          throw new Error('模拟 WebSocket 推帧失败');
        }
        if (src.includes('__cap.shut')) { log({ type: 'ws-shut', id }); return; }
        if (src.includes('__cap.grab')) return Buffer.alloc(64).toString('base64');
        if (src.includes('__cap.time')) return 0.5;
        return { W: 4, H: 4 };
      },
    },
    async capture() { return Buffer.from('png'); },
    async close() { if (!closed) { closed = true; log({ type: 'close', id }); } },
  };
}
export async function renderFrame() {}
export async function closeServer() { log({ type: 'close-server' }); }
`);

  const r = spawnSync(process.execPath, [
    path.join(base2, 'tools/rtx/capture-bench.mjs'), '.',
    '--out', path.join(base2, 'out'), '--frames', '4', '--reps', '1', '--lanes', '1', '--single', 'png,rgba-ws',
  ], { cwd: base2, encoding: 'utf8', timeout: 15_000 });
  assertNonZeroExit(r, 'lane WebSocket 推帧异常');
  const pids = readPids(pidDir2);
  assert.ok(pids.length >= 1, '应已启动 rgba-ws 的 FFmpeg 进程');
  for (const pid of pids) {
    assert.equal(isAlive(pid), false, `rgba-ws 的 FFmpeg 进程 ${pid} 在异常后仍存活（泄漏）`);
  }
  const events = readEvents(logFile2);
  assert.ok(events.some(e => e.type === 'ws-open'), '应已打开 WebSocket');
  assert.ok(events.some(e => e.type === 'ws-shut'), `异常后应调用 window.__cap.shut() 清理页面连接：${JSON.stringify(events)}`);
  assert.deepEqual(
    events.filter(e => e.type === 'close').map(e => e.id),
    events.filter(e => e.type === 'open').map(e => e.id),
    `异常后所有浏览器均应关闭：${JSON.stringify(events)}`,
  );
});

test('BE-PR251-P2-1：cleanupSandbox 内 readPids 抛出读取异常时，finally 仍保证删除临时沙盒目录', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-capbench-cleanup-')));
  const badPidDir = path.join(base, 'not-a-dir');
  fs.writeFileSync(badPidDir, 'corrupt', 'utf8');
  assert.throws(() => cleanupSandbox(base, badPidDir), { code: 'ENOTDIR' });
  assert.equal(fs.existsSync(base), false, '即使 readPids 抛错，finally 也必须清理 base 临时目录');
});
