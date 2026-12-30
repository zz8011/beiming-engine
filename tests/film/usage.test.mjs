// 出片编排的显卡秒（四条路线 + 单帧/帧段）：
//   1. METERED_COMMANDS / settleUsage / renderUsage / usageData：覆盖 A/C 页面、离屏、原生 B、光追 D 与 build/animatic/stills/render
//   2. 中断收尾、看门狗截止、IPC stop、强杀未确认退出省略 cost、单步超时加取消
//   3. 光追 D 路线（pathtrace-steps.mjs）：正常精确累加 trace_ms + readback_ms、缓存命中报 0、中断冻结、强杀未确认省略 cost、缺 timings_ms 标 costGap
//   4. 原生 B 路线（native-steps.mjs）：缓存复用报 0、有效 times.ms_per_frame 报 cost、无分段计时标 costGap、多批静帧保留记录并汇总
//   5. 端到端 film stills / film render 帧段 / film build --renderer offscreen：正常、缓存复用报 0、中断冻结、守护进程标 costGap
//   node --test tests/film/usage.test.mjs
export const BEIMING_TEST_SERIAL = '断言中断收尾与慢帧计量上下界（墙钟敏感），串行跑避免抖动';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  renderUsage, settleUsage, usageData, closeSession, METERED_COMMANDS, STOP_DEADLINE_MS,
} from '../../tools/film/lib/session.mjs';
import { exec, killAll } from '../../tools/film/lib/proc.mjs';
import { pathtraceFrameMs, renderPathtraceFrames, createPathtraceStep } from '../../tools/film/lib/pathtrace-steps.mjs';
import { cachedStillsDevice, nativeSteps, nativeStills, preflightVerdict, probeVerdict, r3dInfo } from '../../tools/film/lib/native-steps.mjs';
import { defaultReleaseCacheDirs } from '../../engine/native/runtime.mjs';
import { preflight as envPreflight } from '../../tools/env/preflight.mjs';
import { browserOk } from '../ci/browser.mjs';
import { ROOT, CLI, runCli, makeWork, cleanupTestRoot, hasTool, removeLink, withoutFlow } from './helpers.mjs';
import { repoVenvDir } from '../../core/foundation/python.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { hasFFmpeg, setup as nativeWork } from '../native/fixtures/fake-runtime.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const IS_WIN = process.platform === 'win32';

test('settleUsage / renderUsage：四条路线与四个渲染命令均受计量，只认定稿并精确求和，缺项/未定稿/未确认退出报 costGap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const rec1 = path.join(dir, 'w1.run.json');
    const rec2 = path.join(dir, 'w2.run.json');
    const ctx = (command, route, usageRecords, renderer) => ({ command, film: { route }, opts: { renderer }, usageRecords });
    assert.deepEqual(Object.keys(METERED_COMMANDS).sort(), ['animatic', 'build', 'render', 'stills']);

    // 四条路线没走到渲染或缓存复用（usageRecords 为空）：一律精确报 0
    for (const [cmd, route, renderer] of [
      ['build', 'a', undefined], ['animatic', 'c', undefined],
      ['build', 'a', 'offscreen'], ['stills', 'c', 'offscreen'],
      ['build', 'b', undefined], ['stills', 'b', undefined],
      ['build', 'd', undefined], ['render', 'd', undefined],
      ['stills', 'a', undefined], ['render', 'c', undefined],
    ]) {
      assert.deepEqual(settleUsage(ctx(cmd, route, [], renderer)), { cost: { gpuSeconds: 0, renderedFrames: 0 }, gap: null, verified: { gpuSeconds: 0, renderedFrames: 0 }, records: [] }, `${cmd}/${route}/${renderer}`);
    }

    // 缺记录、快照（final:false）、unmetered、异常数：一律 cost=null 并带明确 gap
    assert.deepEqual(settleUsage(ctx('build', 'a', [rec1])), { cost: null, gap: 'usage-record-missing', verified: null, records: [{ source: rec1, status: 'gap', gap: 'usage-record-missing' }] });
    fs.writeFileSync(rec1, JSON.stringify({ status: 'failed', usage: { gpuSeconds: 3.25, renderedFrames: 7, final: false } }));
    assert.deepEqual(settleUsage(ctx('build', 'a', [rec1])), { cost: null, gap: 'usage-not-final', verified: null, records: [{ source: rec1, status: 'gap', gap: 'usage-not-final' }] });
    fs.writeFileSync(rec1, JSON.stringify({ usage: { gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'offscreen-daemon' } }));
    assert.deepEqual(settleUsage(ctx('build', 'a', [rec1], 'offscreen')), { cost: null, gap: 'offscreen-daemon', verified: null, records: [{ source: rec1, status: 'gap', gap: 'offscreen-daemon' }] });
    fs.writeFileSync(rec1, JSON.stringify({ usage: { gpuSeconds: null, renderedFrames: null, final: true, unmetered: 'native-no-frame-timings' } }));
    assert.deepEqual(settleUsage(ctx('build', 'b', [rec1])), { cost: null, gap: 'native-no-frame-timings', verified: null, records: [{ source: rec1, status: 'gap', gap: 'native-no-frame-timings' }] });

    // 多路定稿求和（按毫秒整数相加，无浮点尾差）
    fs.writeFileSync(rec1, JSON.stringify({ usage: { gpuSeconds: 0.105, renderedFrames: 3, final: true } }));
    fs.writeFileSync(rec2, JSON.stringify({ usage: { gpuSeconds: 0.205, renderedFrames: 4, final: true } }));
    const sOk = settleUsage(ctx('stills', 'a', [rec1, rec2]));
    assert.deepEqual(sOk.cost, { gpuSeconds: 0.31, renderedFrames: 7 });
    assert.equal(sOk.gap, null);
    assert.equal(sOk.records.length, 2);
    assert.deepEqual(renderUsage(ctx('render', 'd', [rec1, rec2])), { gpuSeconds: 0.31, renderedFrames: 7 });

    // 一批定稿 + 一批失测：cost 必须为 null（不造假完整），但必须保全前一批的已核实小计与逐批账据
    fs.writeFileSync(rec1, JSON.stringify({ usage: { gpuSeconds: 1.5, renderedFrames: 3, final: true } }));
    fs.writeFileSync(rec2, JSON.stringify({ usage: { gpuSeconds: 0.4, renderedFrames: 1, final: false } }));
    const sPartial = settleUsage(ctx('stills', 'a', [rec1, rec2]));
    assert.equal(sPartial.cost, null);
    assert.equal(sPartial.gap, 'usage-not-final');
    assert.deepEqual(sPartial.verified, { gpuSeconds: 1.5, renderedFrames: 3 });
    assert.equal(sPartial.records.length, 2);
    assert.equal(sPartial.records[0].status, 'final');
    assert.equal(sPartial.records[1].status, 'gap');

    // 任一路子进程未确认退出：即使全部记录都写着 final:true，也必须省略 cost 并标 exit-unconfirmed，同时保全已定稿批次的账据
    fs.writeFileSync(rec2, JSON.stringify({ usage: { gpuSeconds: 0.5, renderedFrames: 2, final: true } }));
    const sUnconf = settleUsage(ctx('build', 'a', [rec1, rec2]), { allExited: false });
    assert.equal(sUnconf.cost, null);
    assert.equal(sUnconf.gap, 'exit-unconfirmed');
    assert.deepEqual(sUnconf.verified, { gpuSeconds: 2, renderedFrames: 5 });
    assert.equal(renderUsage(ctx('build', 'd', [rec1]), { allExited: false }), null);

    // 求和溢出校验：超过安全整数上限必须拒收并标 usage-overflow
    fs.writeFileSync(rec1, JSON.stringify({ usage: { gpuSeconds: 1, renderedFrames: Number.MAX_SAFE_INTEGER, final: true } }));
    fs.writeFileSync(rec2, JSON.stringify({ usage: { gpuSeconds: 1, renderedFrames: 1, final: true } }));
    const sOverflow = settleUsage(ctx('stills', 'a', [rec1, rec2]));
    assert.equal(sOverflow.cost, null);
    assert.equal(sOverflow.gap, 'usage-overflow');

    // usageData 形状（保留 partialCost 与 usageRecords）
    assert.deepEqual(usageData({ usage: { gpuSeconds: 1.5, renderedFrames: 3 }, costGap: null }), { cost: { gpuSeconds: 1.5, renderedFrames: 3 } });
    assert.deepEqual(usageData({ usage: null, costGap: 'render-daemon' }), { costGap: 'render-daemon' });
    assert.deepEqual(usageData({ usage: null, costGap: 'usage-not-final', usageEvidence: { verified: { gpuSeconds: 1.5, renderedFrames: 3 }, records: [{ source: 'a', status: 'final', gpuSeconds: 1.5, renderedFrames: 3 }] } }), {
      costGap: 'usage-not-final',
      partialCost: { gpuSeconds: 1.5, renderedFrames: 3 },
      usageRecords: [{ source: 'a', status: 'final', gpuSeconds: 1.5, renderedFrames: 3 }],
    });
    assert.equal(usageData({ usage: null, costGap: null }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('没登记计量的非渲染命令（mix、assemble、qa、check……）既不报 cost 也不报 costGap', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const rec = path.join(dir, 'r.json');
    fs.writeFileSync(rec, JSON.stringify({ usage: { gpuSeconds: 1, renderedFrames: 1, final: true } }));
    for (const command of ['mix', 'assemble', 'qa', 'check', 'plan', 'status']) {
      for (const records of [[], [rec]]) {
        assert.deepEqual(settleUsage({ command, film: { route: 'a' }, opts: {}, usageRecords: records }), { cost: null, gap: null, verified: null, records: [] }, `${command} 不应报用量`);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('停止渲染器：先发 IPC 停止通知、等它自己收尾退出（跨平台），killAll 返回时它的定稿已经写好', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const started = path.join(dir, 'started'), final = path.join(dir, 'final');
    const script = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},'1');process.on('message',m=>{if(m&&m.type==='stop')setTimeout(()=>{fs.writeFileSync(${JSON.stringify(final)},'1');process.exit(143)},500)});setInterval(()=>{},1000);`;
    const running = exec(process.execPath, ['-e', script], { quiet: true, ipcStop: true, label: '测试子进程' }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await sleep(50);
    assert.ok(fs.existsSync(started));
    await killAll();
    assert.ok(fs.existsSync(final), 'killAll 返回时子进程的定稿还没写');
    await running;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('中断：别处的信号处理抢先 process.exit（例如浏览器启动器默认的）也被挡下，收尾跑完、信封写出后才以 130 退出', { skip: IS_WIN && 'Windows 上无法向自己发 SIGINT' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const marker = path.join(dir, 'cleaned');
    const session = pathToFileURL(path.join(ROOT, 'tools/film/lib/session.mjs')).href;
    const code = `import fs from 'node:fs';
      import { installSignals, onInterrupt } from ${JSON.stringify(session)};
      installSignals();
      onInterrupt(() => fs.writeFileSync(${JSON.stringify(marker)}, '1'));
      process.on('SIGINT', () => process.exit(130));
      setInterval(() => {}, 1000);
      process.kill(process.pid, 'SIGINT');`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, 'build', '--json'], { encoding: 'utf8', timeout: 60000 });
    assert.equal(r.status, 130, r.stderr);
    assert.ok(fs.existsSync(marker), '收尾没跑完就被别处的退出抢走了');
    const env = JSON.parse(r.stdout);
    assert.equal(env.exitCode, 130);
    assert.equal(env.error.code, 'signal.sigint');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('中断收尾的截止：看门狗与主线程共用同一个 30 秒单调截止点，同步卡死到点即结束且不发信封', { skip: IS_WIN && 'Windows 上无法向自己发 SIGINT', timeout: 90000 }, async () => {
  const session = pathToFileURL(path.join(ROOT, 'tools/film/lib/session.mjs')).href;
  const code = `import { installSignals, onInterrupt } from ${JSON.stringify(session)};
    installSignals();
    onInterrupt(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${STOP_DEADLINE_MS + 8000}));
    setInterval(() => {}, 1000);
    process.kill(process.pid, 'SIGINT');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, 'build', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', tSig = null;
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => {
    stderr += d;
    if (tSig === null && stderr.includes('收到 SIGINT')) tSig = performance.now();
  });
  const { code: status, signal } = await new Promise(r => child.on('close', (c, s) => r({ code: c, signal: s })));
  assert.notEqual(tSig, null, `未看到中断提示：${stderr}`);
  const ms = performance.now() - tSig;
  assert.equal(stdout.trim(), '', '过了截止还发了信封');
  assert.notEqual(status, 0);
  assert.equal(signal, 'SIGKILL', `看门狗应以 SIGKILL 结束同步阻塞进程：code=${status} signal=${signal}`);
  assert.ok(ms >= STOP_DEADLINE_MS - 100 && ms <= STOP_DEADLINE_MS + 750, `看门狗应与主线程共用 ${STOP_DEADLINE_MS} 毫秒截止点，实测 ${Math.round(ms)} 毫秒`);
});

function makeMiniCtx(dir, { command = 'build', kind = 'build', route = 'a', renderer = undefined, rec = null } = {}) {
  const runDir = path.join(dir, 'run'), work = path.join(runDir, 'work'), tmp = path.join(runDir, 'tmp'), logs = path.join(runDir, 'logs');
  fs.mkdirSync(work, { recursive: true }); fs.mkdirSync(tmp, { recursive: true }); fs.mkdirSync(logs, { recursive: true });
  const ctx = {
    command, kind, final: false, opts: renderer ? { renderer } : {},
    film: { id: 'test', route, backend: route === 'b' ? 'native' : route === 'd' ? 'pathtrace' : 'web', title: 't', dir, relDir: 'test', raw: null, shots: [{ id: 'S1', in: 0, out: 24, raw: {} }] },
    profile: { id: 'web-1080p24', source: 'default', lufs: -16, lufsTol: 2, truePeak: -1 },
    width: 64, height: 64, fps: 24, frames: 24, shots: [{ id: 'S1', in: 0, out: 24, raw: {} }], cuts: [],
    outRoot: dir, run: { id: 'r1', dir: runDir, work, tmp, logs },
    lock: { release() {} }, legacy: { restore: () => [] },
    tools: {}, git: { commit: '0000000', dirty: false },
    env: { ...process.env },
    warnings: [], notes: [], startedAt: new Date().toISOString(), repoBefore: null,
    art: {}, meta: {}, steps: [], timing: {}, qa: null, technical: null, gpu: null,
    nativeDevice: null, r3d: null, ptRuntime: null, outputs: [], sizeWork: false, filmEffective: null,
    usageRecords: rec ? [rec] : [],
    log() {},
    warn(code, message) { this.warnings.push({ code, message }); },
    note() {},
    fail(exitCode, code, message) { const e = new Error(message); e.exitCode = exitCode; e.code = code; throw e; },
    rel: p => path.relative(ROOT, p),
    logFile: s => path.join(logs, `${s}.log`),
    relLog: s => `logs/${s}.log`,
    hashJson: v => String(JSON.stringify(v).length),
    hashTree: () => 'tree-hash',
    fileHash: () => 'file-hash',
  };
  ctx.exec = (cmd, args, o = {}) => exec(cmd, args, { cwd: ROOT, env: ctx.env, quiet: true, ...o }).then(
    r => { if (r?.exited === false) ctx.exitUnconfirmed = true; return r; },
    e => { if (e?.details?.exited === false) ctx.exitUnconfirmed = true; throw e; },
  );
  return ctx;
}

test('强杀分支：IPC 宽限超时后未确认子进程退出时，即使运行记录已写定稿也必须省略 cost 并标 costGap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  let stuckPid = null;
  try {
    const started = path.join(dir, 'started'), rec = path.join(dir, 'video.mp4.run.json');
    const script = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(started)},String(process.pid));process.on('message',m=>{if(m&&m.type==='stop')fs.writeFileSync(${JSON.stringify(rec)},JSON.stringify({status:'failed',usage:{gpuSeconds:2.5,renderedFrames:4,final:true}}));});setInterval(()=>{},1000);`;
    const running = exec(process.execPath, ['-e', script], {
      quiet: true, ipcStop: true, label: '卡在清理的渲染器',
      stopGraceMs: 250, forceWaitMs: 200,
      killTree: async () => ({ count: 1, exited: false }),
    }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await sleep(30);
    assert.ok(fs.existsSync(started));
    stuckPid = Number(fs.readFileSync(started, 'utf8'));

    const ctx = makeMiniCtx(dir, { rec });
    await closeSession(ctx, { error: new Error('interrupted'), complete: false });
    assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8')).usage.final, true, '前置条件：磁盘上已写定稿');
    assert.equal(ctx.usage, null, '子进程未确认退出时，不得附带 cost');
    assert.equal(ctx.costGap, 'exit-unconfirmed');

    try { process.kill(stuckPid, 'SIGKILL'); } catch { /* 子进程已退出 */ }
    await running;
    const after = await killAll();
    assert.equal(after.allExited, true);
  } finally {
    if (stuckPid) { try { process.kill(stuckPid, 'SIGKILL'); } catch { /* 子进程已退出 */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('强杀分支：IPC 宽限超时后强杀成功，killAll 须等子进程实际退出后才返回 allExited: true', { skip: IS_WIN && '测试 POSIX 忽略 SIGTERM 后走 SIGKILL 分支' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const started = path.join(dir, 'started');
    const script = `const fs=require('fs');process.on('SIGTERM',()=>{});process.on('message',()=>{});fs.writeFileSync(${JSON.stringify(started)},String(process.pid));setInterval(()=>{},1000);`;
    const running = exec(process.execPath, ['-e', script], { quiet: true, ipcStop: true, stopGraceMs: 200, killGraceMs: 200, forceWaitMs: 2000, label: '硬杀测试子进程' }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await sleep(30);
    const pid = Number(fs.readFileSync(started, 'utf8'));
    const stopped = await killAll();
    assert.equal(stopped.allExited, true, JSON.stringify(stopped));
    assert.equal(stopped.results[0].graceful, false);
    assert.equal(stopped.results[0].exited, true);
    let stillAlive = false;
    try { process.kill(pid, 0); stillAlive = true; } catch (e) { stillAlive = e.code === 'EPERM'; }
    assert.equal(stillAlive, false, 'killAll 返回时子进程必须已经退出');
    await running;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('单步超时后紧接取消：复用同一个停止请求，只发一次 IPC stop，渲染器来得及写定稿', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-usage-'));
  try {
    const started = path.join(dir, 'started'), stops = path.join(dir, 'stops'), final = path.join(dir, 'final');
    const script = `const fs=require('fs');
      let n=0;
      fs.writeFileSync(${JSON.stringify(started)},'1');
      process.on('message',m=>{
        if(!m||m.type!=='stop')return;
        n++;
        fs.appendFileSync(${JSON.stringify(stops)},n+'\\n');
        if(n>1)process.exit(143);
        setTimeout(()=>{fs.writeFileSync(${JSON.stringify(final)},'1');process.exit(143);},500);
      });
      setInterval(()=>{},1000);`;
    const running = exec(process.execPath, ['-e', script], { quiet: true, ipcStop: true, timeoutSec: 0.3, stopGraceMs: 3000, label: '超时加取消测试' }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(started); i++) await sleep(20);
    for (let i = 0; i < 100 && !fs.existsSync(stops); i++) await sleep(20);
    assert.ok(fs.existsSync(stops), '单步超时应先发出一次 IPC stop');
    const stopped = await killAll();
    assert.equal(stopped.allExited, true, JSON.stringify(stopped));
    assert.equal(fs.readFileSync(stops, 'utf8').trim().split('\n').length, 1, '不应发送第二次 IPC stop');
    assert.ok(fs.existsSync(final), '第二次 IPC stop 提前杀掉了子进程，没来得及写定稿');
    await running;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ───────────────────────── D 路线（光追）计量测试 ─────────────────────────

function writeTinyPng(file) {
  const raw = Buffer.alloc(4);
  const crc = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
    return (c ^ 0xffffffff) >>> 0;
  };
  const ch = (t, d) => {
    const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0);
    const tb = Buffer.from(t, 'ascii');
    const cb = Buffer.alloc(4); cb.writeUInt32BE(crc(Buffer.concat([tb, d])), 0);
    return Buffer.concat([l, tb, d, cb]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', ihdr), ch('IDAT', zlib.deflateSync(raw)), ch('IEND', Buffer.alloc(0))]));
}

function makeMockPathtrace(dir, { mode = 'normal', pidFile = null } = {}) {
  const presetsDir = path.join(dir, 'pt-presets'), sdkDir = path.join(dir, 'pt-sdk');
  fs.mkdirSync(presetsDir, { recursive: true }); fs.mkdirSync(sdkDir, { recursive: true });
  for (const name of ['cinematic', 'preview']) fs.writeFileSync(path.join(presetsDir, `${name}.json`), JSON.stringify({ name, native: { spp: 16, denoise: false } }));
  const hook = path.join(dir, `mock-pt-${mode}.mjs`);
  const pngB64 = (() => { const f = path.join(dir, 'tiny.png'); writeTinyPng(f); const b = fs.readFileSync(f).toString('base64'); fs.rmSync(f); return b; })();
  fs.writeFileSync(hook, `import fs from 'node:fs';
import path from 'node:path';
const PNG = Buffer.from(${JSON.stringify(pngB64)}, 'base64');
const sub = process.argv[1] ? path.basename(process.argv[1]) : '';
if (sub === 'info' && process.argv.length === 2) {
  process.stdout.write(JSON.stringify({ adapter: 'Mock RTX', backend: 'Vulkan', device_type: 'DiscreteGpu', hwrt: true }) + '\\n');
  process.exit(0);
}
if (sub === 'serve' && process.argv[2] === '--presets') {
  const mode = ${JSON.stringify(mode)};
  const pidFile = ${JSON.stringify(pidFile)};
  if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
  const raw = fs.readFileSync(0, 'utf8');
  const jobs = raw.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean).map(l => JSON.parse(l));
  process.stdout.write(JSON.stringify({ ready: true, adapter: 'Mock RTX', init_ms: 500 }) + '\\n');
  if (mode === 'normal') {
    for (const j of jobs) {
      fs.mkdirSync(path.dirname(j.out), { recursive: true });
      fs.writeFileSync(j.out, PNG);
      process.stdout.write(JSON.stringify({ id: j.id, ok: true, stats: { timings_ms: { gpu_init_ms: 500, script_ms: 50, bvh_ms: 80, trace_ms: 80, readback_ms: 20, denoise_ms: 400, post_ms: 30, encode_ms: 200 } } }) + '\\n');
    }
    process.exit(0);
  }
  if (mode === 'missing-timings') {
    for (const j of jobs) {
      fs.mkdirSync(path.dirname(j.out), { recursive: true });
      fs.writeFileSync(j.out, PNG);
      process.stdout.write(JSON.stringify({ id: j.id, ok: true, stats: {} }) + '\\n');
    }
    process.exit(0);
  }
  if (mode === 'partial-missing-timings') {
    for (let idx = 0; idx < jobs.length; idx++) {
      const j = jobs[idx];
      fs.mkdirSync(path.dirname(j.out), { recursive: true });
      fs.writeFileSync(j.out, PNG);
      const stats = idx === 0 ? { timings_ms: { trace_ms: 90, readback_ms: 20, denoise_ms: 300 } } : {};
      process.stdout.write(JSON.stringify({ id: j.id, ok: true, stats }) + '\\n');
    }
    process.exit(0);
  }
  if (mode === 'slow-hang') {
    const j0 = jobs[0];
    fs.mkdirSync(path.dirname(j0.out), { recursive: true });
    fs.writeFileSync(j0.out, PNG);
    process.stdout.write(JSON.stringify({ id: j0.id, ok: true, stats: { timings_ms: { trace_ms: 100, readback_ms: 10, denoise_ms: 500 } } }) + '\\n');
    // 第 2 帧阻塞等中断/强杀（--import 预加载模块须同时保活事件循环并用顶层 await 阻止 Node 继续加载 argv[1]）
    if (process.env.MOCK_PT_IGNORE_TERM === '1') process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
}
`);
  const runtime = {
    async resolvePathtrace() {
      return { exe: process.execPath, presetsDir, sdkDir, version: '0.1.1-test', platform: `${process.platform}-${os.arch()}`, binarySha256: 'a'.repeat(64), verified: true, oidn: false };
    },
  };
  const bundler = {
    async bundlePathtraceFilm({ outBundle, width, height, fps, film }) {
      fs.mkdirSync(path.dirname(outBundle), { recursive: true });
      fs.writeFileSync(outBundle, '// mock bundle\n');
      return { bundleSha256: 'b'.repeat(64), frameCount: film.output.frameCount, fps, width, height };
    },
  };
  const envPatch = { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${pathToFileURL(hook).href}`].filter(Boolean).join(' ') };
  return { runtime, bundler, envPatch };
}

test('光追 D 路线：pathtraceFrameMs 仅计 trace_ms + readback_ms(+aux_ms)，拒绝缺失、异常与溢出字段', () => {
  assert.equal(pathtraceFrameMs({ stats: { timings_ms: { gpu_init_ms: 500, script_ms: 20, trace_ms: 80, readback_ms: 20, denoise_ms: 300, encode_ms: 100 } } }), 100);
  assert.equal(pathtraceFrameMs({ stats: { timings_ms: { trace_ms: 4.2 } } }), 4.2);
  assert.equal(pathtraceFrameMs({ stats: { timings_ms: { trace_ms: 10, readback_ms: 2.5, aux_ms: 1.5 } } }), 14);
  for (const bad of [null, {}, { stats: {} }, { stats: { timings_ms: {} } }, { stats: { timings_ms: { trace_ms: -1 } } }, { stats: { timings_ms: { trace_ms: NaN } } }, { stats: { timings_ms: { trace_ms: 5, readback_ms: -2 } } }, { stats: { timings_ms: { trace_ms: Number.MAX_VALUE, readback_ms: Number.MAX_VALUE } } }]) {
    assert.equal(pathtraceFrameMs(bad), null, JSON.stringify(bad));
  }
});

test('光追 D 路线：正常完成精确计 trace_ms+readback_ms、缓存复用报 0、中断冻结、强杀未确认省略 cost、缺 timings 标 costGap', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-pt-usage-'));
  let stuckPid = null;
  try {
    const filmDir = path.join(dir, 'film');
    fs.mkdirSync(filmDir, { recursive: true });
    fs.writeFileSync(path.join(filmDir, 'scene.ts'), '// scene\n');
    const outRoot = path.join(dir, 'out');
    const makePtCtx = (sub, envPatch) => {
      const ctx = makeMiniCtx(path.join(dir, sub), { command: 'stills', kind: 'stills', route: 'd' });
      ctx.film.dir = filmDir;
      ctx.film.entry = 'scene.ts';
      ctx.film.raw = { id: 'test', route: 'd', output: { width: 64, height: 64, fps: 24, frameCount: 24 } };
      ctx.film.pathtrace = { preset: 'cinematic', spp: 16, denoise: 'none', seed: 1 };
      ctx.outRoot = outRoot;
      ctx.env = { ...ctx.env, ...envPatch };
      return ctx;
    };

    // 1) 正常完成：3 帧 × (80 + 20)ms = 0.300s（排除 init/script/bvh/denoise/encode）
    const mock1 = makeMockPathtrace(dir, { mode: 'normal' });
    const ctx1 = makePtCtx('run1', mock1.envPatch);
    const r1 = await renderPathtraceFrames(ctx1, [0, 1, 2], path.join(ctx1.run.dir, 'stills'), { runtime: mock1.runtime, bundler: mock1.bundler });
    assert.equal(r1.rendered, 3);
    await closeSession(ctx1, { complete: true });
    assert.deepEqual(ctx1.usage, { gpuSeconds: 0.3, renderedFrames: 3 });
    assert.equal(ctx1.costGap, null);

    // 2) 缓存复用：同 3 帧全部命中 pt-frames 缓存 → 精确报 0
    const ctx2 = makePtCtx('run2', mock1.envPatch);
    const r2 = await renderPathtraceFrames(ctx2, [0, 1, 2], path.join(ctx2.run.dir, 'stills'), { runtime: mock1.runtime, bundler: mock1.bundler });
    assert.equal(r2.rendered, 0);
    await closeSession(ctx2, { complete: true });
    assert.deepEqual(ctx2.usage, { gpuSeconds: 0, renderedFrames: 0 });
    assert.equal(ctx2.costGap, null);

    // 3) 缺 timings_ms：不得报 0，必须省略 cost 并标 costGap
    const mockMissing = makeMockPathtrace(dir, { mode: 'missing-timings' });
    const ctx3 = makePtCtx('run3', mockMissing.envPatch);
    ctx3.opts.noCache = true;
    await renderPathtraceFrames(ctx3, [0, 1], path.join(ctx3.run.dir, 'stills'), { runtime: mockMissing.runtime, bundler: mockMissing.bundler });
    await closeSession(ctx3, { complete: true });
    assert.equal(ctx3.usage, null, '缺 timings_ms 不得报 cost');
    assert.equal(ctx3.costGap, 'pathtrace-timings-missing');

    // 3b) 同批部分缺 timings_ms：第 0 帧已核验 0.110s、第 1 帧缺 timings_ms → 仍标 pathtrace-timings-missing 待补账，
    //     且必须保全第 0 帧已核验小计 { gpuSeconds: 0.11, renderedFrames: 1 } 并透传到 run.json 与信封 partialCost
    const mockPartialMissing = makeMockPathtrace(dir, { mode: 'partial-missing-timings' });
    const ctx3b = makePtCtx('run3b', mockPartialMissing.envPatch);
    ctx3b.opts.noCache = true;
    await renderPathtraceFrames(ctx3b, [0, 1], path.join(ctx3b.run.dir, 'stills'), { runtime: mockPartialMissing.runtime, bundler: mockPartialMissing.bundler });
    const body3b = await closeSession(ctx3b, { complete: true });
    assert.equal(ctx3b.usage, null, '同批缺一帧计时时不得报完整 cost');
    assert.equal(ctx3b.costGap, 'pathtrace-timings-missing');
    assert.deepEqual(ctx3b.usageEvidence?.verified, { gpuSeconds: 0.11, renderedFrames: 1 }, '单批缺一帧计时必须保全其余已核验帧小计');
    assert.deepEqual(usageData(ctx3b)?.partialCost, { gpuSeconds: 0.11, renderedFrames: 1 });
    assert.deepEqual(body3b.usage?.verified, { gpuSeconds: 0.11, renderedFrames: 1 });

    // 4) 中断负对照（严禁把在途帧墙钟虚计为显卡秒）：第 1 帧实测 0.11s，第 2 帧阻塞 300ms+ 未返回 timings 期间触发 closeSession →
    //    绝不报 0.41s 完整 cost，必须标 costGap='pathtrace-inflight-unmetered' 进待补账，并只保全第 1 帧已核实小计 { gpuSeconds: 0.11, renderedFrames: 1 }
    const pidFile4 = path.join(dir, 'pt4.pid');
    const mockHang = makeMockPathtrace(dir, { mode: 'slow-hang', pidFile: pidFile4 });
    const ctx4 = makePtCtx('run4', mockHang.envPatch);
    ctx4.opts.noCache = true;
    const p4 = renderPathtraceFrames(ctx4, [0, 1], path.join(ctx4.run.dir, 'stills'), { runtime: mockHang.runtime, bundler: mockHang.bundler }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(pidFile4); i++) await sleep(30);
    assert.ok(fs.existsSync(pidFile4), 'mock threert-render 未启动');
    await sleep(350);   // 第 1 帧已完成 (0.11s)，第 2 帧未执行/阻塞在脚本/BVH/降噪阶段
    const body4 = await closeSession(ctx4, { error: new Error('interrupted'), complete: false });
    await p4;
    assert.equal(ctx4.usage, null, `在途帧无分段计时时绝不得把墙钟虚计为完整 cost：${JSON.stringify(ctx4.usage)}`);
    assert.equal(ctx4.costGap, 'pathtrace-inflight-unmetered');
    assert.deepEqual(ctx4.usageEvidence?.verified, { gpuSeconds: 0.11, renderedFrames: 1 }, '必须保全第 1 帧已核实小计且不混入第 2 帧墙钟');
    assert.deepEqual(usageData(ctx4)?.partialCost, { gpuSeconds: 0.11, renderedFrames: 1 });
    assert.deepEqual(body4.usage?.verified, { gpuSeconds: 0.11, renderedFrames: 1 });

    // 5) 强杀未确认退出（killTree 返回 exited:false）：必须省略 cost 且标 exit-unconfirmed
    const pidFile5 = path.join(dir, 'pt5.pid');
    const mockStuck = makeMockPathtrace(dir, { mode: 'slow-hang', pidFile: pidFile5 });
    const ctx5 = makePtCtx('run5', { ...mockStuck.envPatch, MOCK_PT_IGNORE_TERM: '1' });
    ctx5.opts.noCache = true;
    const origExec5 = ctx5.exec;
    ctx5.exec = (cmd, args, o = {}) => origExec5(cmd, args, { ...o, ...(args[0] === 'serve' ? { killTree: async () => ({ count: 1, exited: false }), forceWaitMs: 150 } : {}) });
    const p5 = renderPathtraceFrames(ctx5, [0, 1], path.join(ctx5.run.dir, 'stills'), { runtime: mockStuck.runtime, bundler: mockStuck.bundler }).catch(e => e);
    for (let i = 0; i < 100 && !fs.existsSync(pidFile5); i++) await sleep(30);
    stuckPid = Number(fs.readFileSync(pidFile5, 'utf8').trim());
    await sleep(200);
    await closeSession(ctx5, { error: new Error('interrupted'), complete: false });
    assert.equal(ctx5.usage, null, '子进程未确认退出时必须省略 cost');
    assert.equal(ctx5.costGap, 'exit-unconfirmed');
    try { process.kill(stuckPid, 'SIGKILL'); } catch { /* 子进程已退出 */ }
    await p5;
    await killAll();

    // 6) 整片光追排除机器 QA 对照帧（state.hideTexts=true）：缓存未命中时只计成片帧，不计 QA 对照帧
    const qaDir = path.join(dir, 'qa-contrast');
    fs.mkdirSync(qaDir, { recursive: true });
    const mockQa = makeMockPathtrace(qaDir, { mode: 'normal' });
    const makeBuildPtCtx = sub => {
      const ctx = makePtCtx(sub, mockQa.envPatch);
      ctx.command = 'build';
      ctx.kind = 'build';
      ctx.frames = 3;
      ctx.shots = [];
      ctx.film.id = 'test-qa';
      ctx.film.raw = { id: 'test-qa', route: 'd', output: { width: 64, height: 64, fps: 24, frameCount: 3 } };
      ctx.outRoot = path.join(qaDir, 'out');
      fs.writeFileSync(path.join(ctx.run.work, 'scene.bundle.js'), '// bundle\n');
      ctx.art.bundle = path.join(ctx.run.work, 'scene.bundle.js');
      const textsPath = path.join(ctx.run.work, 'texts.json');
      fs.writeFileSync(textsPath, JSON.stringify({ frames: [{ frame: 1, items: [{ text: '片名', alpha: 1 }] }] }));
      ctx.art.texts = textsPath;
      ctx.media = {
        FFMPEG: () => 'mock-ffmpeg',
        probe: async () => ({ frames: 3, width: 64, height: 64, fps: 24, fpsRaw: '24/1', color: {}, pixFmt: 'yuv420p' }),
        encoderInfo: () => 'libx264',
      };
      // 桩掉 FFmpeg 编码步（只验证 pathtrace 计量排除 QA 对照帧）
      const realExec = ctx.exec;
      ctx.exec = (cmd, args, o = {}) => {
        if (cmd === ctx.media.FFMPEG()) {
          fs.writeFileSync(args.at(-1), 'mock-mp4');
          return Promise.resolve({ code: 0, stdout: '', stderr: '', exited: true });
        }
        return realExec(cmd, args, o);
      };
      return ctx;
    };
    const ptStep = createPathtraceStep({ runtime: mockQa.runtime, bundler: mockQa.bundler });
    // 6a) 成片 3 帧 + 1 张 QA 对照帧均未命中缓存：只计 3 张成片帧 (0.3s)，绝不计第 4 张 QA 对照帧
    const ctxQa1 = makeBuildPtCtx('qa1');
    const rQa1 = await ptStep.run(ctxQa1);
    assert.equal(rQa1.rendered, 3);
    assert.equal(rQa1.contrastFrames, 1);
    await closeSession(ctxQa1, { complete: true });
    assert.deepEqual(ctxQa1.usage, { gpuSeconds: 0.3, renderedFrames: 3 }, `QA 对照帧不得计入成片账本：${JSON.stringify(ctxQa1.usage)}`);

    // 6b) 成片 3 帧命中缓存，删掉对照帧缓存使其重渲：成片新渲 0 帧 → 精确报 0
    const ptCacheRoot = path.join(qaDir, 'out', 'cache', 'pt-frames');
    let removedOff = 0;
    for (const k of fs.readdirSync(ptCacheRoot)) {
      const offPng = path.join(ptCacheRoot, k, 'off_000001.png');
      if (fs.existsSync(offPng)) { fs.rmSync(offPng); removedOff++; }
    }
    assert.equal(removedOff, 1, '应找到并删除对照帧缓存以触发单独重渲 QA 帧');
    const ctxQa2 = makeBuildPtCtx('qa2');
    const rQa2 = await ptStep.run(ctxQa2);
    assert.equal(rQa2.rendered, 0);
    await closeSession(ctxQa2, { complete: true });
    assert.deepEqual(ctxQa2.usage, { gpuSeconds: 0, renderedFrames: 0 }, `只重渲 QA 对照帧时成片显卡秒应为 0：${JSON.stringify(ctxQa2.usage)}`);
  } finally {
    if (stuckPid) { try { process.kill(stuckPid, 'SIGKILL'); } catch { /* 子进程已退出 */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B 路线渲染程序：没设 R3D_BIN 时自动用 beiming install r3d 装好的那份；版本换了说过期，没装过说没有', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-b-auto-'));
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine/native/runtime.lock.json'), 'utf8'));
    const env = { XDG_CACHE_HOME: dir, LOCALAPPDATA: dir };
    assert.equal(r3dInfo({ env }).reason, 'unset');
    const [home] = defaultReleaseCacheDirs(lock.version, { env });
    const exe = path.join(home, 'bin', process.platform === 'win32' ? 'beiming-r3d.exe' : 'beiming-r3d');
    const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
    const mark = (sourceTree) => put(path.join(home, '.beiming-runtime.json'), JSON.stringify({ installMode: 'release', sourceTree, binarySha256: '0'.repeat(64) }));
    put(exe, '');
    put(path.join(home, 'share/beiming_r3d/VERSION'), `${lock.version}\n`);
    mark(lock.sourceTree);
    const found = r3dInfo({ env });
    assert.deepEqual([found.ok, found.bin], [true, exe]);
    mark('f'.repeat(40));
    assert.equal(r3dInfo({ env }).reason, 'stale');
    assert.equal(r3dInfo({ env: { ...env, R3D_BIN: path.join(dir, 'none') } }).reason, 'missing', '自己设了 R3D_BIN 就只认它');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('film check 的原生预检：素材没准备、准备后又改了清单，算作品的毛病，写明原因和命令；缺工具才算缺环境', () => {
  const said = (code, reason, hint) => preflightVerdict({ code, stderr: `${reason}\n提示：${hint}\n` }, '1.0');
  const stale = said(4, '错误[contract.stale-assets]：film.json 的素材清单（images）在 prepare 之后改过', '重新准备：beiming b prepare films/x --only images');
  assert.equal(stale.status, 'fail');
  assert.equal(stale.reason, true, '最后那句「检查不通过」要带上原因');
  assert.match(stale.message, /素材清单（images）在 prepare 之后改过/);
  assert.equal(stale.hint, '重新准备：beiming b prepare films/x --only images（film build 会自动做）');
  assert.equal(said(3, '错误[env.missing-assets]：media/ 缺少：a.png', '先准备素材：beiming b prepare films/x').status, 'fail');
  assert.deepEqual(said(3, '错误[env.no-ffmpeg]：找不到 FFmpeg', '运行 beiming setup'), { status: 'env', message: '原生预检不通过：找不到 FFmpeg', hint: '运行 beiming setup' });
  assert.equal(preflightVerdict({ code: 0 }, '1.0').status, 'pass');
});

test('film check 真跑一遍原生预检：准备以后又改了清单，写成作品的毛病，不说缺环境', { skip: !hasFFmpeg && '本机没有带 libx264 的 FFmpeg' }, async () => {
  const s = nativeWork();
  try {
    const f = path.join(s.film, 'film.json'), film = JSON.parse(fs.readFileSync(f, 'utf8'));
    film.native.images[0].edge = { left: 0.2 };
    fs.writeFileSync(f, JSON.stringify(film));
    const native = runCli(['check', s.film, '--json'], { env: s.env }).json.data.checks.find(c => c.id === 'native');
    assert.equal(native.status, 'fail', JSON.stringify(native));
    assert.match(native.message, /素材清单（images）在 prepare 之后改过/);
  } finally { await fsRetryRm(s.root, { recursive: true, force: true }); }
});

test('film check 的原生试渲：写错了、模型互相插进去都算作品的毛病；没有显卡、正忙只说没试成', () => {
  const failed = '原生草图帧失败（运行时退出码 1）：';
  const clips = probeVerdict(`${failed}beiming_r3d: error clips  frame 12  a.glb, b.glb: a.glb passes 0.07 m into b.glb: move a.glb +0.41 along world y`, 'films/x');
  assert.equal(clips.status, 'fail');
  assert.match(clips.message, /^试渲不通过：clips .*move a\.glb \+0\.41/);
  assert.doesNotMatch(probeVerdict(`${failed}beiming_r3d: error clips  frame 0  a.glb: move it EXPOSURE  mean luma 0.50, p01 0.07`, 'films/x').message, /EXPOSURE/, '跟在后面的曝光读数不是原因');
  assert.equal(probeVerdict(`${failed}REFUSED  no clip "Idel" (it has Idle)`, 'films/x').message, '试渲不通过：no clip "Idel" (it has Idle)');
  const noFont = probeVerdict('原生草图帧：这台机器上没有字体能画「试」，画面上会变成方框', 'films/x', '把字体放进 media/fonts/');
  assert.deepEqual([noFont.status, noFont.message, noFont.hint], ['fail', '试渲不通过：这台机器上没有字体能画「试」，画面上会变成方框', '把字体放进 media/fonts/'], '怎么补字体要带出来');
  assert.equal(probeVerdict('原生草图帧：这台机器上没有这款字体（Foo），用它写的 SVG 字画不出来', 'films/x', '换一款').status, 'fail');
  for (const why of [`${failed}REFUSED  no GPU adapter`, '原生试渲 失败（退出码 5）：共享工作站空闲后再渲', '找不到运行时']) assert.deepEqual(probeVerdict(why, 'films/x'), { status: 'info', message: `没有试渲：${why}` });
});

test('原生 B 路线（native-steps.mjs）：登记 native/run.json 与多批静帧记录、启用 ipcStop、缓存复用报 0', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-b-steps-'));
  const origRaea = process.env.R3D_BIN;
  try {
    // 假 R3D_BIN（仅用于 r3dInfo() 通过检查）
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine/native/runtime.lock.json'), 'utf8'));
    const rtBin = path.join(dir, 'rt', 'bin');
    fs.mkdirSync(rtBin, { recursive: true });
    fs.mkdirSync(path.join(dir, 'rt', 'share', 'beiming_r3d'), { recursive: true });
    const fakeBin = path.join(rtBin, 'beiming-r3d');
    fs.writeFileSync(fakeBin, '');
    fs.writeFileSync(path.join(dir, 'rt', 'share', 'beiming_r3d', 'VERSION'), `${lock.version}\n`);
    fs.writeFileSync(path.join(dir, 'rt', '.beiming-runtime.json'), JSON.stringify({
      schemaVersion: 2,
      sourceDir: lock.sourceDir,
      sourceTree: lock.sourceTree,
      version: lock.version,
      binaryName: lock.binaryName,
      binarySha256: '0'.repeat(64),
    }) + '\n');
    process.env.R3D_BIN = fakeBin;

    // 0) r3dInfo 在 runtime.lock.json 缺失、损坏或缺字段时必须 fail-closed（ok: false）
    const missingLock = r3dInfo({ env: { R3D_BIN: fakeBin }, lockFile: path.join(dir, 'no-such.lock.json') });
    assert.equal(missingLock.ok, false, '缺失 runtime.lock.json 时 r3dInfo 不得返回 ok: true');
    assert.equal(missingLock.reason, 'bad-lock');
    const badLockFile = path.join(dir, 'bad.lock.json');
    fs.writeFileSync(badLockFile, '{not-json');
    assert.equal(r3dInfo({ env: { R3D_BIN: fakeBin }, lockFile: badLockFile }).reason, 'bad-lock');
    fs.writeFileSync(badLockFile, JSON.stringify({ schemaVersion: 2 }));
    assert.equal(r3dInfo({ env: { R3D_BIN: fakeBin }, lockFile: badLockFile }).reason, 'bad-lock');
    assert.equal(r3dInfo({ env: { R3D_BIN: fakeBin } }).binarySha256, '0'.repeat(64));

    // 1) nativeStep：登记 native/run.json 并启用 ipcStop，有效定稿经 closeSession 结算
    const ctx1 = makeMiniCtx(path.join(dir, 'r1'), { command: 'build', kind: 'build', route: 'b' });
    const calls1 = [];
    ctx1.exec = async (cmd, args, o = {}) => {
      calls1.push({ cmd, args, ipcStop: o.ipcStop });
      const rd = args[args.indexOf('--run-dir') + 1];
      fs.mkdirSync(rd, { recursive: true });
      fs.writeFileSync(path.join(rd, 'master.mp4'), 'mp4');
      fs.writeFileSync(path.join(rd, 'run.json'), JSON.stringify({ usage: { gpuSeconds: 1.25, renderedFrames: 24, final: true } }));
      return { code: 0, stdout: '', stderr: '', seconds: 0.1, exited: true };
    };
    const step = nativeSteps({ kind: 'build' }).find(s => s.id === 'native');
    await step.run(ctx1);
    assert.equal(calls1[0].ipcStop, true, 'native.mjs 应启用 ipcStop');
    await closeSession(ctx1, { complete: true });
    assert.deepEqual(ctx1.usage, { gpuSeconds: 1.25, renderedFrames: 24 });

    // 2) nativeStep 整步复用缓存（restored）：不登记记录 → 精确报 0
    const ctx2 = makeMiniCtx(path.join(dir, 'r2'), { command: 'build', kind: 'build', route: 'b' });
    step.restored(ctx2, { gpu: 'Mock', device: null });
    await closeSession(ctx2, { complete: true });
    assert.deepEqual(ctx2.usage, { gpuSeconds: 0, renderedFrames: 0 });

    // 3) nativeStills 多批静帧（>200 帧分 2 批）：每批独立保留 run.json 供 closeSession 汇总，且启用 ipcStop
    const ctx3 = makeMiniCtx(path.join(dir, 'r3'), { command: 'stills', kind: 'stills', route: 'b' });
    const calls3 = [];
    ctx3.exec = async (cmd, args, o = {}) => {
      calls3.push({ ipcStop: o.ipcStop });
      const rd = args[args.indexOf('--run-dir') + 1];
      const frames = args[args.indexOf('--at') + 1].split(',').map(Number);
      fs.mkdirSync(path.join(rd, 'stills'), { recursive: true });
      for (const f of frames) fs.writeFileSync(path.join(rd, 'stills', `f${String(f).padStart(6, '0')}.png`), 'png');
      fs.writeFileSync(path.join(rd, 'run.json'), JSON.stringify({ actualDevice: 'MockGPU', actualGraphicsBackend: 'metal', usage: { gpuSeconds: 0.5, renderedFrames: frames.length, final: true } }));
      return { code: 0, stdout: '', stderr: '', seconds: 0.1, exited: true };
    };
    const many = Array.from({ length: 205 }, (_, i) => i);
    await nativeStills(ctx3, many, path.join(dir, 'dest'));
    assert.equal(calls3.length, 2);
    assert.ok(calls3.every(c => c.ipcStop === true));
    assert.deepEqual(ctx3.nativeDevice, { device: 'MockGPU', backend: 'metal', encoder: null }, '关键帧也要记实际用的显卡，不然运行记录不全');
    assert.deepEqual(cachedStillsDevice(path.join(dir, 'dest')), ctx3.nativeDevice, '全部复用缓存帧时从这里取');
    await closeSession(ctx3, { complete: true });
    assert.deepEqual(ctx3.usage, { gpuSeconds: 1, renderedFrames: 205 });
  } finally {
    if (origRaea === undefined) delete process.env.R3D_BIN; else process.env.R3D_BIN = origRaea;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const hasOffscreenGpu = spawnSync(process.execPath, ['--input-type=module', '-e',
  "try { const { loadGpu } = await import('./engine/offscreen/load.mjs'); const { createHost } = await import('./core/backends/webgpu/host.mjs'); await (await createHost({ gpu: await loadGpu(), width: 64, height: 64 })).dispose(); } catch(e) { process.exitCode=1; }"],
{ cwd: ROOT, stdio: 'ignore', timeout: 60000 }).status === 0;
const basePf = await envPreflight(['ffmpeg', 'python'], { env: process.env });
const pyExe = process.env.BEIMING_PYTHON || basePf.checks.find(c => c.id === 'python.interpreter')?.found?.split('（')[0] || 'python3';
const hasPy = basePf.ok && spawnSync(pyExe, ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
const skipPageFrames = (!browserOk || !hasTool('ffmpeg') || !hasPy) && '需要无头浏览器、FFmpeg 与 Python 3.12 + Pillow';
const skipOffFrames = (!hasOffscreenGpu || !hasTool('ffmpeg') || !hasPy) && '需要离屏 WebGPU、FFmpeg 与 Python 3.12 + Pillow';

test('端到端 film stills / film render 帧段（页面路线）：正常多路汇总、缓存命中报 0、IPC stop 中断冻结', { skip: skipPageFrames, timeout: 240000 }, async () => {
  const w = makeWork('c', { fonts: false });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-film-stills-'));
  try {
    // 1) film stills 首轮（--workers 2，4 帧）：data.cost 计 4 帧且 gpuSeconds > 0
    const r1 = runCli(['stills', w.rel, '--frames', '0,4,8,12', '--size', '64x64', '--workers', '2', '--gpu', 'software-ok', '--out-root', tmpDir, '--json']);
    assert.equal(r1.code, 0, r1.stderr.slice(-1500));
    assert.ok(r1.json?.data?.cost, `首轮 film stills 应带 data.cost：${r1.stdout}`);
    assert.equal(r1.json.data.cost.renderedFrames, 4);
    assert.ok(r1.json.data.cost.gpuSeconds > 0, JSON.stringify(r1.json.data.cost));

    // 2) film stills 次轮复用帧缓存：精确报 0
    const r2 = runCli(['stills', w.rel, '--frames', '0,4,8,12', '--size', '64x64', '--workers', '2', '--gpu', 'software-ok', '--out-root', tmpDir, '--json']);
    assert.equal(r2.code, 0, r2.stderr.slice(-1500));
    assert.deepEqual(r2.json?.data?.cost, { gpuSeconds: 0, renderedFrames: 0 });

    // 3) film render 帧段（帧 0 命中缓存，帧 1/2/3 新渲）：只计新渲的 3 帧
    const r3 = runCli(['render', w.rel, '--frames', '0:4', '--size', '64x64', '--workers', '1', '--gpu', 'software-ok', '--out-root', tmpDir, '--json']);
    assert.equal(r3.code, 0, r3.stderr.slice(-1500));
    assert.equal(r3.json?.data?.cost?.renderedFrames, 3, `帧 0 复用、帧 1/2/3 新渲应计 3 帧：${JSON.stringify(r3.json?.data)}`);
    assert.ok(r3.json.data.cost.gpuSeconds > 0);

    // 4) film stills 中途收到 IPC stop（受控慢页）：冻结计量、退出 143 且信封带部分 data.cost
    const fSpec = JSON.parse(fs.readFileSync(path.join(w.real, 'film.json'), 'utf8'));
    const fDur = (fSpec.output?.frameCount ?? 24) / (fSpec.output?.fps ?? 24);
    const child = spawn(process.execPath, [CLI, 'stills', w.rel, '--page', 'tests/render/fixtures/page', '--frames', '0,1,2,3,4,5', '--no-cache', '--size', '64x64', '--workers', '1', '--gpu', 'software-ok', '--query', `dur=${fDur}&slow=1200`, '--out-root', tmpDir, '--json'], {
      cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const closed = new Promise(r => child.on('close', c => r(c)));
    const gotFirst = new Promise(resolve => child.stderr.on('data', () => { if (/f0\.00\.jpg|f0\.jpg/.test(err)) resolve(true); }));
    const hit = await Promise.race([gotFirst, closed.then(() => false), sleep(60000).then(() => false)]);
    assert.equal(hit, true, `未等到首帧输出：${err.slice(-1500)}`);
    await sleep(600);
    child.send({ type: 'stop' });
    const stopCode = await closed;
    assert.equal(stopCode, 143, err.slice(-1500));
    const stopEnv = JSON.parse(out);
    assert.ok(stopEnv.data?.cost, `IPC stop 中断 film stills 应带 data.cost：${out}`);
    assert.ok(stopEnv.data.cost.renderedFrames >= 1 && stopEnv.data.cost.renderedFrames < 6, JSON.stringify(stopEnv.data.cost));
    assert.ok(stopEnv.data.cost.gpuSeconds >= stopEnv.data.cost.renderedFrames * 1.2 + 0.2, JSON.stringify(stopEnv.data.cost));
  } finally {
    w.cleanup();
    cleanupTestRoot();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('端到端 film stills / film build（--renderer offscreen）：正常报 cost、缓存命中报 0、守护进程模式标 costGap', { skip: skipOffFrames, timeout: 240000 }, async () => {
  // offscreen/args.mjs 按真实路径校对作品须在仓库内：在系统临时目录搭隔离仓库沙盒（同 audio-pipeline.test.mjs），不往真实仓库 films/ 写临时文件
  const sandboxLinks = ['node_modules', 'assets', 'media', 'fonts', '.venv'];
  let sandbox = null;
  let tmpDir = null;
  let sockDir = null;
  try {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-film-offsandbox-')));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-film-off-'));
    sockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-film-offsock-'));
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(sandbox, 'package.json'));
    // 清单在 tests/render/partial-trees.json（tools/new-film.mjs 等要引 core/ 下的文件）
    for (const rel of JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/render/partial-trees.json'), 'utf8')).filmSandbox) {
      fs.cpSync(path.join(ROOT, rel), path.join(sandbox, rel), { recursive: true, filter: src => !src.includes('__pycache__') });
    }
    for (const rel of sandboxLinks) {
      const src = rel === '.venv' ? repoVenvDir(ROOT)?.dir : path.join(ROOT, rel);
      if (src && fs.existsSync(src)) fs.symlinkSync(src, path.join(sandbox, rel), IS_WIN ? 'junction' : 'dir');
    }
    fs.mkdirSync(path.join(sandbox, 'films'), { recursive: true });
    const sandboxCli = path.join(sandbox, 'tools/film/cli.mjs');
    const runSandboxCli = args => {
      const r = spawnSync(process.execPath, [sandboxCli, ...args], { cwd: sandbox, encoding: 'utf8', timeout: 600000, maxBuffer: 64 << 20 });
      let json = null;
      try { json = JSON.parse(r.stdout); } catch { /* 不是 JSON */ }
      return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', json };
    };
    const name = `p06t-offu-${process.pid}-${Date.now()}`;
    const relDir = `films/${name}`;
    const realDir = path.join(sandbox, relDir);
    const mk = spawnSync(process.execPath, [path.join(sandbox, 'tools/new-film.mjs'), 'c', name, '--backend', 'webgpu', '--title', '离屏计量'], { cwd: sandbox, encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr || mk.stdout);
    withoutFlow(realDir);
    const w = { rel: relDir, dir: realDir };
    // 1) film stills --renderer offscreen 首轮
    const r1 = runSandboxCli(['stills', w.rel, '--frames', '0,4,8', '--size', '64x64', '--out-root', tmpDir, '--json']);
    assert.equal(r1.code, 0, r1.stderr.slice(-1500));
    assert.equal(r1.json?.data?.cost?.renderedFrames, 3, r1.stdout);
    assert.ok(r1.json.data.cost.gpuSeconds > 0, JSON.stringify(r1.json.data.cost));

    // 2) film stills 次轮复用帧缓存 → 0
    const r2 = runSandboxCli(['stills', w.rel, '--frames', '0,4,8', '--size', '64x64', '--out-root', tmpDir, '--json']);
    assert.equal(r2.code, 0, r2.stderr.slice(-1500));
    assert.deepEqual(r2.json?.data?.cost, { gpuSeconds: 0, renderedFrames: 0 });

    // 3) film build --renderer offscreen（--no-qa --audio none --size 64x64）：首轮报 cost，次轮缓存复用报 0
    const r3 = runSandboxCli(['build', w.rel, '--renderer', 'offscreen', '--audio', 'none', '--no-qa', '--size', '64x64', '--out-root', tmpDir, '--json']);
    assert.equal(r3.code, 0, r3.stderr.slice(-1500));
    assert.ok(r3.json?.data?.cost?.renderedFrames > 0, r3.stdout);
    assert.ok(r3.json.data.cost.gpuSeconds > 0, JSON.stringify(r3.json.data.cost));

    const r4 = runSandboxCli(['build', w.rel, '--renderer', 'offscreen', '--audio', 'none', '--no-qa', '--size', '64x64', '--out-root', tmpDir, '--json']);
    assert.equal(r4.code, 0, r4.stderr.slice(-1500));
    assert.deepEqual(r4.json?.data?.cost, { gpuSeconds: 0, renderedFrames: 0 });

    // 3b) film build --renderer offscreen 慢帧中途收到 IPC stop：冻结计量、退出 143 并附带部分 data.cost
    const slowOff = path.join(realDir, 'offscreen.mjs');
    const origOff = fs.readFileSync(slowOff, 'utf8');
    fs.writeFileSync(slowOff, fs.readFileSync(path.join(ROOT, 'tests/offscreen/fixtures/slow-work.mjs'), 'utf8'));
    try {
      const stopChild = spawn(process.execPath, [sandboxCli, 'build', w.rel, '--renderer', 'offscreen', '--audio', 'none', '--no-qa', '--no-cache', '--size', '64x64', '--query', 'slow=250', '--out-root', tmpDir, '--json'], {
        cwd: sandbox, env: process.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      let sOut = '', sErr = '';
      stopChild.stdout.on('data', d => { sOut += d; });
      stopChild.stderr.on('data', d => { sErr += d; });
      const sClosed = new Promise(r => stopChild.on('close', c => r(c)));
      const sStarted = new Promise(resolve => stopChild.stderr.on('data', () => { if (/▶ 逐帧渲染/.test(sErr)) resolve(true); }));
      const sHit = await Promise.race([sStarted, sClosed.then(() => false), sleep(30000).then(() => false)]);
      assert.equal(sHit, true, `离屏 build 未进入逐帧渲染：${sErr.slice(-1500)}`);
      await sleep(1200);
      stopChild.send({ type: 'stop' });
      assert.equal(await sClosed, 143, sErr.slice(-1500));
      const sEnv = JSON.parse(sOut);
      assert.ok(sEnv.data?.cost, `IPC stop 中断离屏 build 应带 data.cost：${sOut}`);
      assert.ok(sEnv.data.cost.renderedFrames >= 1, JSON.stringify(sEnv.data.cost));
      assert.ok(sEnv.data.cost.gpuSeconds > 0, JSON.stringify(sEnv.data.cost));
    } finally {
      fs.writeFileSync(slowOff, origOff);
    }

    // 4) 离屏接入常驻守护进程（BEIMING_OFFSCREEN_DAEMON）：从沙盒内导入 daemon.mjs 与 sandboxCli 共用沙盒根，退出码 0 但省略 cost 并标 costGap='offscreen-daemon'
    const { createDaemonServer: createSandboxDaemonServer } = await import(pathToFileURL(path.join(sandbox, 'engine/offscreen/daemon.mjs')).href);
    const raw64 = Buffer.alloc((64 * 3 + 1) * 64);
    const crc = buf => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (c ^ 0xffffffff) >>> 0; };
    const ch = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length, 0); const tb = Buffer.from(t, 'ascii'); const cb = Buffer.alloc(4); cb.writeUInt32BE(crc(Buffer.concat([tb, d])), 0); return Buffer.concat([l, tb, d, cb]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(64, 0); ihdr.writeUInt32BE(64, 4); ihdr[8] = 8; ihdr[9] = 2;
    const png64 = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), ch('IHDR', ihdr), ch('IDAT', zlib.deflateSync(raw64)), ch('IEND', Buffer.alloc(0))]);
    const sock = IS_WIN ? `\\\\.\\pipe\\beiming-film-off64-${process.pid}-${Date.now()}` : path.join(sockDir, 'd64.sock');
    const srv = await createSandboxDaemonServer({
      socketPath: sock, idleTimeoutSec: 0, maxCachedWorks: 2,
      loadGpuFn: async () => ({ THREE: {}, TSL: {} }),
      requestDeviceFn: async () => ({ lost: new Promise(() => {}), adapterInfo: { vendor: 'mock', architecture: null, description: 'mock' }, addEventListener() {}, removeEventListener() {}, destroy() {} }),
      createHostFn: async ({ device, width, height, fps }) => ({ device, width, height, fps, isFaulted: () => false, async load() { return { render() {}, dispose() {} }; }, dispose() {} }),
      execJobFn: async ({ params }) => {
        fs.mkdirSync(params.out, { recursive: true });
        for (const f of params.frameList) fs.writeFileSync(path.join(params.out, `f${String(f).padStart(6, '0')}.png`), png64);
        return { data: { frames: params.frameList.length, adapter: { vendor: 'mock', architecture: null, description: 'mock' } }, outputs: [], warnings: [], humanLines: [] };
      },
    });
    try {
      const rDm = await new Promise(resolve => {
        const c = spawn(process.execPath, [sandboxCli, 'stills', w.rel, '--frames', '1,2', '--no-cache', '--size', '64x64', '--out-root', tmpDir, '--json'], {
          cwd: sandbox, env: { ...process.env, BEIMING_OFFSCREEN_DAEMON: sock }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '', stderr = '';
        c.stdout.on('data', d => { stdout += d; });
        c.stderr.on('data', d => { stderr += d; });
        c.on('close', code => resolve({ code, stdout, stderr }));
      });
      assert.equal(rDm.code, 0, rDm.stderr.slice(-1500));
      const envDm = JSON.parse(rDm.stdout);
      assert.equal(envDm.data?.cost, undefined, `走离屏守护进程不得报 cost：${rDm.stdout}`);
      assert.equal(envDm.data?.costGap, 'offscreen-daemon');
    } finally { await srv.close(); }
  } finally {
    if (sandbox) {
      for (const rel of sandboxLinks) removeLink(path.join(sandbox, rel));
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
    cleanupTestRoot();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (sockDir) fs.rmSync(sockDir, { recursive: true, force: true });
  }
});
