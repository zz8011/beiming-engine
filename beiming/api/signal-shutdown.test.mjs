export const BEIMING_TEST_SERIAL = '断言单调收尾截止时间上界、主线程预阻塞监督看门狗与真实受管进程树清理时序';

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { tools as mediaTools } from '../comp/index.mjs';
import { loadQueue } from '../jobs/index.mjs';
import { issueAccountToken } from './auth.mjs';
import { sourcePool } from './pipeline.mjs';
import { loadCardLibrary } from './runtime.mjs';
import { startServer } from './server.mjs';
import { checkUsageTargetSafety, FINALIZE_BUDGET_MS, killManagedProcessTrees, WATCHDOG_LAG_MS, watchdogControl, watchdogLoop, writeUsageReceipt } from './shutdown.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../..');
const CLI = join(HERE, 'cli.mjs');
const SHUTDOWN_URL = pathToFileURL(join(HERE, 'shutdown.mjs')).href;
const GPU_URL = pathToFileURL(join(HERE, '../host/page/gpu.mjs')).href;
const POSIX = process.platform !== 'win32';

function mediaSkip() {
  const { ffmpeg, ffprobe } = mediaTools();
  for (const [name, bin] of [['ffmpeg', ffmpeg], ['ffprobe', ffprobe]]) {
    if (!bin || spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 20000 }).status !== 0) return `缺少可执行的 ${name}`;
  }
  const probe = "import { launchBrowser } from './beiming/host/page/gpu.mjs'; const b = await launchBrowser(); await b.close();";
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: REPO, stdio: 'ignore', timeout: 30000 }).status !== 0 && '无头浏览器不可执行';
}

function listDescendantRows(rootPid) {
  if (!POSIX || !Number.isSafeInteger(rootPid) || rootPid <= 1) return [];
  try {
    const kids = new Map();
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8', timeout: 5000 }).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (!m) continue;
      const row = { pid: Number(m[1]), ppid: Number(m[2]), args: m[3] };
      (kids.get(row.ppid) ?? kids.set(row.ppid, []).get(row.ppid)).push(row);
    }
    const found = new Map(), queue = [rootPid];
    while (queue.length) {
      for (const c of kids.get(queue.shift()) ?? []) {
        if (!found.has(c.pid)) { found.set(c.pid, c); queue.push(c.pid); }
      }
    }
    return [...found.values()];
  } catch { return []; }
}

const listDescendantPids = (rootPid) => listDescendantRows(rootPid).map((r) => r.pid);
const isBrowserCmd = (args) => /chrome|chromium|headless[_-]shell|--beiming-launch=/i.test(String(args ?? ''));
const listDescendantBrowserPids = (rootPid) => listDescendantRows(rootPid).filter((r) => isBrowserCmd(r.args)).map((r) => r.pid);

const isPidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
async function waitPidsExit(pids, timeoutMs = 5000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    if (pids.every((p) => !isPidAlive(p))) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return pids.every((p) => !isPidAlive(p));
}

function isTcpPortOpen(wsUrl) {
  return new Promise((resolve) => {
    const u = new URL(wsUrl);
    const sock = net.connect(Number(u.port), u.hostname, () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
  });
}

async function waitPortClosed(wsUrl, timeoutMs = 3000) {
  const until = performance.now() + timeoutMs;
  while (performance.now() < until) {
    if (!(await isTcpPortOpen(wsUrl))) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !(await isTcpPortOpen(wsUrl));
}

function httpJson(baseUrl, method, path, token, body, agent) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, baseUrl);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      agent,
      headers: {
        authorization: `Bearer ${token}`,
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, env: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function spawnServe({ dataDir, receiptFile, ipc = false, extraArgs = [], t }) {
  const env = { ...process.env };
  if (receiptFile) env.BEIMING_USAGE_RECEIPT = receiptFile;
  else delete env.BEIMING_USAGE_RECEIPT;
  const child = spawn(process.execPath, [CLI, 'serve', '--data-dir', dataDir, '--port', '0', ...extraArgs], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])],
  });
  t?.after(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } } });
  let stdout = '', stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const url = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('exit', (code, sig) => reject(new Error(`serve 提前退出: code=${code} sig=${sig} stderr=${stderr}`)));
    child.stdout.on('data', (c) => {
      stdout += c;
      const line = stdout.split('\n').map((s) => s.trim()).find((s) => /^http:\/\/127\.0\.0\.1:\d+$/.test(s));
      if (line) resolve(line);
    });
  });
  return { child, url, getStderr: () => stderr };
}

test('1) api cli serve 渲染中收到 SIGINT / SIGTERM / IPC stop：不被浏览器抢先退出、写完账本与独立回执、无残留浏览器进程', { skip: mediaSkip(), timeout: 180000 }, async (t) => {
  const cases = [
    ...(POSIX ? [['SIGINT', 130, false], ['SIGTERM', 143, false]] : []),
    ['IPC', 143, true],
  ];
  for (const [mode, expectedCode, ipc] of cases) {
    const dir = mkdtempSync(join(tmpdir(), `beiming-api-sig-${mode}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dataDir = join(dir, 'data');
    const receiptFile = join(dir, 'usage.receipt.json');
    const account = issueAccountToken(dataDir, { name: `acct-${mode}` });
    const srv = await spawnServe({ dataDir, receiptFile, ipc, t });
    const agent = new http.Agent({ keepAlive: true });
    t.after(() => agent.destroy());

    assert.equal(existsSync(receiptFile), true, `${mode}: serve 启动后应写入未定稿占位回执`);
    assert.equal(JSON.parse(readFileSync(receiptFile, 'utf8')).final, false, `${mode}: 运行中占位回执 final 必须为 false`);

    const created = await httpJson(srv.url, 'POST', '/v1/films', account, {
      template: 'title',
      output: { size: [640, 360], fps: '24/1', frames: 60 },
    }, agent);
    assert.equal(created.status, 200, JSON.stringify(created.env));
    const { film, token } = created.env.data;

    const submitted = await httpJson(srv.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final' }, agent);
    assert.equal(submitted.status, 200, JSON.stringify(submitted.env));
    const jobId = submitted.env.data.job;

    let live;
    const waitUntil = performance.now() + 60000;
    while (performance.now() < waitUntil) {
      live = (await httpJson(srv.url, 'GET', `/v1/jobs/${jobId}`, token, undefined, agent)).env.data;
      if (live.cost?.frames >= 1 || !['queued', 'running'].includes(live.status)) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(live.status, 'running', `${mode}: 应在渲染途中发中断，实际状态 ${JSON.stringify(live)}`);
    assert.ok(live.cost.frames >= 1, `${mode}: 中断前至少应完成 1 帧：${JSON.stringify(live)}`);

    const descendants = listDescendantPids(srv.child.pid);
    if (POSIX) assert.ok(descendants.length > 1, `${mode}: 渲染期间应存在工作进程及浏览器后代进程`);

    const exited = new Promise((resolve) => srv.child.once('exit', (code, signal) => resolve({ code, signal })));
    if (mode === 'IPC') srv.child.send({ type: 'stop' });
    else process.kill(srv.child.pid, mode);

    const exitRes = await exited;
    assert.equal(exitRes.signal, null, `${mode}: 应自行收尾退出而非被信号终止，stderr=${srv.getStderr()}`);
    assert.equal(exitRes.code, expectedCode, `${mode}: 退出码应为 ${expectedCode}，stderr=${srv.getStderr()}`);

    const ledgerPath = join(dataDir, 'meta', `${film}.ledger.jsonl`);
    assert.equal(existsSync(ledgerPath), true, `${mode}: 账本文件必须存在`);
    const rows = readFileSync(ledgerPath, 'utf8').trim().split('\n').map(JSON.parse);
    const jobRow = rows.find((r) => r.step === 'job.render' && r.job === jobId);
    assert.ok(jobRow, `${mode}: 账本必须包含已取消的 job.render 行`);
    assert.equal(jobRow.status, 'canceled', JSON.stringify(jobRow));
    assert.ok(jobRow.frames >= live.cost.frames && jobRow.frames >= 1, JSON.stringify(jobRow));
    assert.ok(jobRow.gpuSeconds >= live.cost.gpuSeconds && jobRow.gpuSeconds > 0, JSON.stringify(jobRow));

    const outcome = JSON.parse(readFileSync(join(dataDir, 'films', film, 'deliver', jobId, 'outcome.json'), 'utf8'));
    assert.equal(outcome.frames, jobRow.frames);
    assert.equal(outcome.cost.gpuSeconds, jobRow.gpuSeconds);

    const q = loadQueue(join(dataDir, 'films', film));
    assert.equal(q.getJob(jobId).status, 'canceled');
    const summary = q.summarizeLedger();
    assert.equal(summary.complete, true, JSON.stringify(summary));
    assert.ok(summary.gpuSeconds > 0, JSON.stringify(summary));
    q.close();

    const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
    assert.equal(receipt.schemaVersion, 1);
    assert.equal(receipt.metered, true);
    assert.equal(receipt.final, true, JSON.stringify(receipt));
    assert.equal(receipt.costGap, undefined, JSON.stringify(receipt));
    assert.equal(receipt.cost.renderedFrames, jobRow.frames, JSON.stringify(receipt));
    assert.equal(receipt.cost.gpuSeconds, jobRow.gpuSeconds, JSON.stringify(receipt));

    if (descendants.length > 0) {
      assert.equal(await waitPidsExit(descendants, 5000), true, `${mode}: 退出后不得残留后代进程 (${descendants.join(',')})`);
    }
  }
});

test('2) api cli serve 检测到浏览器子进程拉起瞬间收到 SIGINT 时干净退出且无孤儿进程', { skip: !POSIX ? '需要 POSIX 信号' : mediaSkip(), timeout: 90000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-launch-sig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const receiptFile = join(dir, 'usage.receipt.json');
  const account = issueAccountToken(dataDir, { name: 'acct-launch' });
  const srv = await spawnServe({ dataDir, receiptFile, t });

  const baselinePids = new Set(listDescendantPids(srv.child.pid));
  const created = await httpJson(srv.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [640, 360], fps: '24/1', frames: 48 },
  });
  const { film, token } = created.env.data;
  const submitted = await httpJson(srv.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final' });
  assert.equal(submitted.status, 200);

  // 仅当观测到真实 Chromium/headless-shell 浏览器子进程产生后再发 SIGINT，杜绝非浏览器辅助进程造成假阳性
  const trackedBrowsers = new Set();
  const trackedAll = new Set();
  const waitUntil = performance.now() + 15000;
  while (performance.now() < waitUntil) {
    for (const p of listDescendantBrowserPids(srv.child.pid)) if (!baselinePids.has(p)) trackedBrowsers.add(p);
    for (const p of listDescendantPids(srv.child.pid)) if (!baselinePids.has(p)) trackedAll.add(p);
    if (trackedBrowsers.size > 0) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(trackedBrowsers.size > 0, '必须实际观测到新拉起的真实 Chromium 浏览器子进程后再发送中断信号');
  const poller = setInterval(() => {
    for (const p of listDescendantBrowserPids(srv.child.pid)) if (!baselinePids.has(p)) trackedBrowsers.add(p);
    for (const p of listDescendantPids(srv.child.pid)) if (!baselinePids.has(p)) trackedAll.add(p);
  }, 15);
  t.after(() => clearInterval(poller));

  const exited = new Promise((resolve) => srv.child.once('exit', (code, signal) => resolve({ code, signal })));
  process.kill(srv.child.pid, 'SIGINT');
  const exitRes = await exited;
  clearInterval(poller);

  assert.equal(exitRes.signal, null, srv.getStderr());
  assert.equal(exitRes.code, 130, srv.getStderr());
  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  assert.equal(receipt.final, true, JSON.stringify(receipt));
  assert.ok(receipt.cost || receipt.costGap, JSON.stringify(receipt));
  assert.equal(await waitPidsExit([...trackedBrowsers, ...trackedAll], 5000), true, `启动中中断后不得残留浏览器子进程 (${[...trackedBrowsers].join(',')})`);
});

test('3) 真实浏览器 browser.close 卡死时 work/server 按单调时限强杀真实进程树、关 WS 端口、诚实标不完整进待补账', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-hang-close-'));
  const realClosers = [];
  const realServers = [];
  const spawnedPids = [];
  const spawnedWs = [];
  const origLS = chromium.launchServer;
  const origConnect = chromium.connect;
  chromium.launchServer = async (...args) => {
    const s = await origLS.apply(chromium, args);
    realServers.push(s);
    if (s.process()?.pid) spawnedPids.push(s.process().pid);
    spawnedWs.push(s.wsEndpoint());
    return s;
  };
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    realClosers.push(b.close.bind(b));
    b.close = () => new Promise(() => {});
    return b;
  };
  t.after(async () => {
    chromium.launchServer = origLS;
    chromium.connect = origConnect;
    await Promise.allSettled(realClosers.map((fn) => fn()));
    await Promise.allSettled(realServers.map((s) => s.kill?.()));
    rmSync(dir, { recursive: true, force: true });
  });

  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-hang' });
  const api = await startServer({ dataDir, port: 0, stopTimeoutMs: 250 });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 2 },
  });
  const { film, token } = created.env.data;
  const submitted = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final', wait: 30 });
  assert.equal(submitted.status, 200);
  const jobId = submitted.env.data.job;
  let finalView = submitted.env.data;
  while (['queued', 'running'].includes(finalView.status)) {
    finalView = (await httpJson(api.url, 'GET', `/v1/jobs/${jobId}?wait=30`, token)).env.data;
  }

  assert.ok(spawnedPids.length > 0, '必须通过真实 launchServer 启动了浏览器进程');
  assert.equal(await waitPidsExit(spawnedPids, 3000), true, `清理超时后真实浏览器进程必须已被强杀 (${spawnedPids.join(',')})`);
  for (const ws of spawnedWs) assert.equal(await waitPortClosed(ws, 3000), true, `清理超时后 WS 端口必须已关闭 (${ws})`);

  const outcome = JSON.parse(readFileSync(join(dataDir, 'films', film, 'deliver', jobId, 'outcome.json'), 'utf8'));
  assert.equal(outcome.usageComplete, false, JSON.stringify(outcome));
  assert.equal(outcome.costGap, 'cleanup-timeout', JSON.stringify(outcome));
  assert.equal(outcome.frames, 2);
  assert.ok(outcome.cost.gpuSeconds > 0);

  const rows = readFileSync(join(dataDir, 'meta', `${film}.ledger.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  const jobRow = rows.find((r) => r.step === 'job.render' && r.job === jobId);
  assert.equal(jobRow.usageComplete, false);
  assert.equal(jobRow.costGap, 'cleanup-timeout');
  assert.ok(jobRow.gpuSeconds > 0);

  const q = loadQueue(join(dataDir, 'films', film));
  const summary = q.summarizeLedger();
  assert.equal(summary.complete, false, JSON.stringify(summary));
  assert.equal(summary.pendingSettlements, 1, JSON.stringify(summary));
  const endEvent = q.getJob(jobId).events.at(-1);
  assert.ok(endEvent.pendingSettlement);
  assert.equal(endEvent.pendingSettlement.received.renderedFrames, 2);
  assert.ok(endEvent.pendingSettlement.received.gpuSeconds > 0);
  q.close();

  const closeReport = await api.close();
  assert.equal(closeReport.usage.complete, false);
  assert.equal(closeReport.usage.cost, null);
  assert.equal(closeReport.usage.costGap, 'cleanup-timeout');
  assert.equal(closeReport.usage.partialCost.renderedFrames, 2);
  assert.ok(closeReport.usage.partialCost.gpuSeconds > 0);
});

test('4) 收尾单调时钟硬截止：异步挂死、主线程预先同步阻塞 450ms（80ms 截止由独立监督进程强杀）与 close 同步死锁预热看门狗', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 异步收尾挂死：主线程单调截止定时器触发，写出 shutdown-timeout 不完整回执（保留 partialCost、不报 cost）并以 143 退出
  const receiptAsync = join(dir, 'async-timeout.receipt.json');
  const asyncScript = `
    import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
    const fakeApi = {
      close: () => new Promise(() => {}),
      usageSummary: ({ costGap }) => ({
        complete: false, cost: null, costGap: costGap ?? 'shutdown-timeout',
        partialCost: { gpuSeconds: 1.25, renderedFrames: 3 },
        usageRecords: [{ job: 'j-1', step: 'job.render', status: 'final', gpuSeconds: 1.25, renderedFrames: 3 }],
      }),
    };
    installServerShutdown({ api: fakeApi, stopDeadlineMs: 250, receiptFile: ${JSON.stringify(receiptAsync)} });
    setInterval(() => {}, 60_000);
    process.stdout.write('READY\\n');
    await new Promise(() => {});
  `;
  const c1 = spawn(process.execPath, ['--input-type=module', '-e', asyncScript], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (c1.exitCode === null) { try { c1.kill('SIGKILL'); } catch { /* ignore */ } } });
  await new Promise((resolve, reject) => {
    let out = '';
    c1.on('error', reject);
    c1.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
  });
  const t0 = performance.now();
  const c1Done = new Promise((resolve) => c1.once('exit', (code, signal) => resolve({ code, signal })));
  c1.send({ type: 'stop' });
  const r1 = await c1Done;
  const elapsed1 = performance.now() - t0;
  assert.equal(r1.signal, null);
  assert.equal(r1.code, 143);
  assert.ok(elapsed1 >= 210, `不应早于截止点：${elapsed1.toFixed(1)}ms`);
  assert.ok(elapsed1 < 2000, `异步挂死应在合理上界内强制退出：${elapsed1.toFixed(1)}ms`);
  const rc1 = JSON.parse(readFileSync(receiptAsync, 'utf8'));
  assert.equal(rc1.final, true);
  assert.equal(rc1.cost, undefined);
  assert.equal(rc1.costGap, 'shutdown-timeout');
  assert.deepEqual(rc1.partialCost, { gpuSeconds: 1.25, renderedFrames: 3 });

  // 2) 主线程在收到 stop 前已同步阻塞 700ms，配置 80ms 截止：独立监督进程在主线程之外按时硬截止（不得让工作进程活到 SYNC_BLOCK_ENDED）并清理整棵后代进程树
  const receiptPreBlock = join(dir, 'preblock.receipt.json');
  const preBlockChildPidFile = join(dir, 'preblock-sleeper.pid');
  const workerScriptPath = join(dir, 'preblock-worker.mjs');
  writeFileSync(workerScriptPath, `
    import { spawn } from 'node:child_process';
    import { writeFileSync, writeSync } from 'node:fs';
    import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    sleeper.unref();
    writeFileSync(${JSON.stringify(preBlockChildPidFile)}, String(sleeper.pid));
    installServerShutdown({ api: { close: () => new Promise(() => {}), usageSummary: () => ({ complete: false, cost: null, costGap: 'shutdown-timeout' }) }, stopDeadlineMs: 80, receiptFile: ${JSON.stringify(receiptPreBlock)} });
    process.send?.({ type: 'usage', summary: { complete: true, cost: { gpuSeconds: 0.5, renderedFrames: 1 }, usageRecords: [{ job: 'j-pre', step: 'job.render', status: 'final', gpuSeconds: 0.5, renderedFrames: 1 }] } });
    setInterval(() => {}, 60_000);
    process.stdout.write('BLOCKING_NOW\\n');
    // 立即进入 700ms 主线程同步阻塞，模拟 FFmpeg 同步调用等场景；若没在阻塞结束前被强杀，会同步写出 SYNC_BLOCK_ENDED
    const until = performance.now() + 700;
    while (performance.now() < until) {}
    writeSync(2, 'SYNC_BLOCK_ENDED\\n');
    await new Promise(() => {});
  `);
  const supervisorScript = `
    import { superviseServerProcess } from ${JSON.stringify(SHUTDOWN_URL)};
    await superviseServerProcess({ args: [${JSON.stringify(workerScriptPath)}], stopDeadlineMs: 80, receiptFile: ${JSON.stringify(receiptPreBlock)} });
  `;
  const sup = spawn(process.execPath, ['--input-type=module', '-e', supervisorScript], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (sup.exitCode === null) { try { sup.kill('SIGKILL'); } catch { /* ignore */ } } });
  let supStderr = '';
  sup.stderr.on('data', (d) => { supStderr += d; });
  await new Promise((resolve, reject) => {
    let out = '';
    const onEarlyExit = (c, s) => reject(new Error(`supervisor 提前退出 code=${c} sig=${s} err=${supStderr}`));
    sup.on('error', reject);
    sup.once('exit', onEarlyExit);
    sup.stdout.on('data', (d) => {
      out += d;
      if (out.includes('BLOCKING_NOW')) {
        sup.removeListener('exit', onEarlyExit);
        resolve();
      }
    });
  });
  const preSleeperPid = Number(readFileSync(preBlockChildPidFile, 'utf8').trim());
  t.after(() => { try { process.kill(preSleeperPid, 'SIGKILL'); } catch { /* ignore */ } });
  assert.equal(isPidAlive(preSleeperPid), true);

  const tPre = performance.now();
  // 等进程退出且 stdout/stderr 管道关掉再判 stderr（与用例 11 同口径）：SYNC_BLOCK_ENDED 是同步写入，被 SIGKILL 就永远写不出来
  const supDone = new Promise((resolve) => {
    let done = false, timer = null;
    const finish = (code, signal, closed) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, signal, closed }); };
    sup.once('close', (code, signal) => finish(code, signal, true));
    sup.once('exit', (code, signal) => { timer = setTimeout(() => finish(code, signal, false), 5000); });
  });
  sup.send({ type: 'stop' });
  const rPre = await supDone;
  const elapsedPre = performance.now() - tPre;
  assert.equal(rPre.signal, null, supStderr);
  assert.equal(rPre.code, 143, supStderr);
  assert.equal(rPre.closed, true, `退出后 5 秒内 stdout/stderr 管道未关闭（退出用时 ${elapsedPre.toFixed(1)}ms）\n${supStderr}`);
  assert.ok(elapsedPre >= 60, `不应早于 80ms 截止点：${elapsedPre.toFixed(1)}ms`);
  // 因果断言替代跨进程墙钟上界：80ms 硬截止强退工作进程时，它活不过 700ms 同步阻塞；出现 SYNC_BLOCK_ENDED 说明硬截止晚于阻塞结束
  assert.ok(!supStderr.includes('SYNC_BLOCK_ENDED'), `主线程预阻塞 700ms 时，80ms 监督硬截止必须在阻塞结束前强退，但工作进程活到了阻塞结束（退出用时 ${elapsedPre.toFixed(1)}ms）\n${supStderr}`);
  assert.equal(await waitPidsExit([preSleeperPid], 3000), true, `监督强杀后子进程必须退出 (${preSleeperPid})`);
  const rcPre = JSON.parse(readFileSync(receiptPreBlock, 'utf8'));
  assert.equal(rcPre.final, false, `主线程预阻塞被监督强杀不得标定稿：${JSON.stringify(rcPre)}`);
  assert.equal(rcPre.cost, undefined);
  assert.equal(rcPre.costGap, 'shutdown-timeout');
  assert.deepEqual(rcPre.partialCost, { gpuSeconds: 0.5, renderedFrames: 1 });

  // 3) close() 内同步死锁：预热 SharedArrayBuffer Worker 看门狗强杀子进程树与宿主进程
  if (POSIX) {
    const receiptSync = join(dir, 'sync-deadlock.receipt.json');
    const childPidFile = join(dir, 'sleeper.pid');
    const syncScript = `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
      const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      sleeper.unref();
      writeFileSync(${JSON.stringify(childPidFile)}, String(sleeper.pid));
      const fakeApi = {
        close() { for (;;) {} },
        usageSummary: () => ({ complete: false, cost: null, costGap: 'shutdown-timeout', partialCost: null, usageRecords: [] }),
      };
      installServerShutdown({ api: fakeApi, stopDeadlineMs: 200, receiptFile: ${JSON.stringify(receiptSync)} });
      setInterval(() => {}, 60_000);
      process.stdout.write('READY\\n');
      await new Promise(() => {});
    `;
    const c2 = spawn(process.execPath, ['--input-type=module', '-e', syncScript], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    t.after(() => { if (c2.exitCode === null) { try { c2.kill('SIGKILL'); } catch { /* ignore */ } } });
    await new Promise((resolve, reject) => {
      let out = '';
      c2.on('error', reject);
      c2.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
    });
    const sleeperPid = Number(readFileSync(childPidFile, 'utf8').trim());
    t.after(() => { try { process.kill(-sleeperPid, 'SIGKILL'); } catch { /* ignore */ } });
    assert.equal(isPidAlive(sleeperPid), true);

    const t2 = performance.now();
    const c2Done = new Promise((resolve) => c2.once('exit', (code, signal) => resolve({ code, signal })));
    c2.send({ type: 'stop' });
    const r2 = await c2Done;
    const elapsed2 = performance.now() - t2;
    assert.ok(r2.signal === 'SIGKILL' || r2.code === 143, JSON.stringify(r2));
    assert.ok(elapsed2 < 2500, `预热看门狗应在合理上界内强杀死锁进程：${elapsed2.toFixed(1)}ms`);
    assert.equal(await waitPidsExit([sleeperPid], 3000), true, `看门狗强杀时必须先清理子进程树 (${sleeperPid})`);
    const rc2 = JSON.parse(readFileSync(receiptSync, 'utf8'));
    assert.equal(rc2.final, false);
    assert.equal(rc2.cost, undefined);
  }
});

test('5) 跨平台受管进程树清理：Windows 主线程强退执行 taskkill /T /F；POSIX 绝不误杀同进程组旁观进程', async (t) => {
  // 1) Windows 分支：合并 managedPids + Get-CimInstance 直接子进程，逐根执行 taskkill /T /F，绝不误杀 parentPid
  const taskkillCalls = [];
  const winCount = killManagedProcessTrees({
    platform: 'win32',
    parentPid: 1000,
    managedPids: [2001],
    execFileSyncImpl: () => '2002\r\n2003\r\n1000\r\n',
    spawnSyncImpl: (bin, args) => { taskkillCalls.push([bin, ...args]); return { status: 0 }; },
  });
  assert.equal(winCount, 3);
  assert.deepEqual(
    taskkillCalls.sort((a, b) => a[2].localeCompare(b[2])),
    [
      ['taskkill', '/PID', '2001', '/T', '/F'],
      ['taskkill', '/PID', '2002', '/T', '/F'],
      ['taskkill', '/PID', '2003', '/T', '/F'],
    ],
  );

  // 2) POSIX 旁观进程保护（模拟表）：子进程 200 落入外部旁观进程 7777 的进程组时，只杀后代 200 与 201，绝不杀 -7777 或 7777；后代自建组 300 及其孤儿孙进程 301 则全杀
  const killedTargets = [];
  const fakePs = [
    '   1    0    1',
    '  50    1   50',
    ' 100   50  100', // parentPid
    ' 200  100 7777', // 子进程加入外部旁观组 7777
    ' 201  200 7777', // 孙进程
    '7777    1 7777', // 旁观进程（组长）
    '7778 7777 7777', // 旁观进程的子进程
    ' 300  100  300', // 后代自建独立进程组（detached）
    ' 301    1  300', // 300 的孤儿孙进程（仍属自建组 300）
  ].join('\n');
  killManagedProcessTrees({
    platform: 'darwin',
    parentPid: 100,
    managedPids: [],
    execFileSyncImpl: () => fakePs,
    killImpl: (target, sig) => { killedTargets.push([target, sig]); },
  });
  const killedIds = new Set(killedTargets.map(([id]) => id));
  assert.equal(killedIds.has(200), true);
  assert.equal(killedIds.has(201), true);
  assert.equal(killedIds.has(-300), true);
  assert.equal(killedIds.has(300), true);
  assert.equal(killedIds.has(301), true);
  assert.equal(killedIds.has(-7777), false, '绝不得按外部进程组误杀旁观组 -7777');
  assert.equal(killedIds.has(7777), false, '绝不得误杀旁观进程 7777');
  assert.equal(killedIds.has(7778), false, '绝不得误杀旁观进程的子进程 7778');

  // 3) POSIX 真实旁观进程存活验证：真实子进程清理只杀受管目标，不伤同会话旁观子进程
  if (POSIX) {
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    t.after(() => {
      try { bystander.kill('SIGKILL'); } catch { /* ignore */ }
      try { process.kill(-victim.pid, 'SIGKILL'); } catch { /* ignore */ }
    });
    assert.equal(isPidAlive(bystander.pid), true);
    assert.equal(isPidAlive(victim.pid), true);
    killManagedProcessTrees({ parentPid: process.pid, managedPids: [victim.pid], includeChildrenOfParent: false });
    assert.equal(await waitPidsExit([victim.pid], 3000), true, '受管子进程必须被强杀');
    assert.equal(isPidAlive(bystander.pid), true, '同进程旁观进程必须保持存活');
  }
});

test('6) 关停期间同步关闭新作业准入：已接收请求头、关停等待期才送达请求体的 POST /render 被拒且不入队', { skip: mediaSkip(), timeout: 90000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-admission-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-adm' });
  const api = await startServer({ dataDir, port: 0, stopTimeoutMs: 10000 });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [640, 360], fps: '24/1', frames: 48 },
  });
  const { film, token } = created.env.data;
  const sub1 = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final' });
  assert.equal(sub1.status, 200);
  const job1 = sub1.env.data.job;

  // 等作业 1 真正跑起来，让 api.close() 进入取消等待期
  const until = performance.now() + 30000;
  while (performance.now() < until) {
    const v = (await httpJson(api.url, 'GET', `/v1/jobs/${job1}`, token)).env.data;
    if (v.status === 'running' && v.cost?.frames >= 1) break;
    await new Promise((r) => setTimeout(r, 30));
  }

  // 在 api.close() 前先把 POST /render 请求头发出，故意留着请求体不发
  const u = new URL(`/v1/films/${film}/render`, api.url);
  const bodyBuf = Buffer.from(JSON.stringify({ tier: 'draft' }));
  const lateResp = new Promise((resolve) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': bodyBuf.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, env: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { resolve({ status: res.statusCode, env: null }); }
      });
    });
    req.on('error', (err) => resolve({ status: 0, err: err.code ?? err.message }));
    req.flushHeaders();
    // 等服务端收完请求头进入 readBody 后再发起关停，再把请求体送完
    setTimeout(() => {
      const closing = api.close();
      setTimeout(() => { req.end(bodyBuf); }, 15);
      closing.catch(() => {});
    }, 30);
  });

  const late = await lateResp;
  await api.close();
  assert.notEqual(late.status, 200, `关停期偷渡请求绝不得返回 200：${JSON.stringify(late)}`);
  if (late.status > 0) {
    assert.equal(late.status, 503, JSON.stringify(late));
    assert.equal(late.env?.ok, false);
    assert.equal(late.env?.error?.code, 'busy.rev-conflict');
  }
  const q = loadQueue(join(dataDir, 'films', film));
  assert.deepEqual(q.listJobs().map((j) => j.id), [job1], '关停期间不得有任何新作业入队');
  q.close();
});

test('7) 并发审片共享补渲第 1 帧成功第 2 帧抛错时，片级账本绝不重复计费（严格只记 1 帧）', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-review-dup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-rev' });
  const fakeReviewer = {
    review: async () => ({ model: 'fake', grade: '好', opinions: [], suggestedPredicates: [] }),
  };
  const api = await startServer({ dataDir, port: 0, reviewer: fakeReviewer });
  t.after(() => api.close().catch(() => {}));

  // 创建单镜头片再扩展成双镜头（让 reviewKeyframeNumbers 选出 2 个关键帧），先草稿渲染当前 rev
  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 12 },
  });
  const { film, token } = created.env.data;
  const cur = (await httpJson(api.url, 'GET', `/v1/films/${film}/film`, token)).env.data;
  const s0 = cur.film.shots[0];
  const putRes = await httpJson(api.url, 'PUT', `/v1/films/${film}/film`, token, {
    ...cur.film,
    format: 'film/3.0',
    rev: cur.rev,
    shots: [
      { ...s0, id: 's01', in: 0, out: 6 },
      { ...s0, id: 's02', in: 6, out: 12 },
    ],
  });
  assert.equal(putRes.status, 200, JSON.stringify(putRes.env));

  const draft = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'draft', wait: 30 });
  assert.equal(draft.status, 200);
  let draftView = draft.env.data;
  while (['queued', 'running'].includes(draftView.status)) {
    draftView = (await httpJson(api.url, 'GET', `/v1/jobs/${draftView.job}?wait=30`, token)).env.data;
  }
  assert.equal(draftView.status, 'succeeded', JSON.stringify(draftView));

  // 拦截审片补渲期的页面渲染：第 1 帧正常出帧，第 2 帧耗时后抛错
  const origConnect = chromium.connect;
  let reviewRenderCalls = 0;
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    const origNewPage = b.newPage.bind(b);
    b.newPage = async (...pArgs) => {
      const p = await origNewPage(...pArgs);
      const origEval = p.evaluate.bind(p);
      p.evaluate = async (fn, arg) => {
        if (Array.isArray(arg) && arg.length === 4 && Array.isArray(arg[2])) {
          reviewRenderCalls += 1;
          if (reviewRenderCalls === 1) {
            await new Promise((r) => setTimeout(r, 120));
            return origEval(fn, arg);
          }
          await new Promise((r) => setTimeout(r, 80));
          throw new Error('simulated second keyframe GPU failure');
        }
        return origEval(fn, arg);
      };
      return p;
    };
    return b;
  };
  t.after(() => { chromium.connect = origConnect; });

  const [rA, rB] = await Promise.all([
    httpJson(api.url, 'POST', `/v1/films/${film}/review`, token, {}),
    httpJson(api.url, 'POST', `/v1/films/${film}/review`, token, {}),
  ]);
  assert.notEqual(rA.status, 200);
  assert.notEqual(rB.status, 200);

  const ledgerRows = readFileSync(join(dataDir, 'meta', `${film}.ledger.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  const reviewRows = ledgerRows.filter((r) => r.step === 'review');
  const totalReviewFrames = reviewRows.reduce((n, r) => n + (r.frames ?? 0), 0);
  assert.equal(totalReviewFrames, 1, `并发共享补渲失败只允许计费 1 帧，实际账本：${JSON.stringify(reviewRows)}`);
  assert.equal(reviewRows.filter((r) => (r.frames ?? 0) > 0).length, 1, `只有发起方允许落非零帧数账目：${JSON.stringify(reviewRows)}`);
  assert.equal(reviewRows.some((r) => r.usageComplete === false), true, `失败帧必须标 usageComplete: false：${JSON.stringify(reviewRows)}`);
});

test('8) 帧源中途抛错（非信号中止）不丢已耗显卡秒、保留已完成帧数且标不完整进待补账', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-src-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-srcerr' });
  const api = await startServer({ dataDir, port: 0 });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 2 },
  });
  const { film, token } = created.env.data;

  // 第 0 帧正常出帧，第 1 帧消耗 >= 150ms 后抛出渲染异常（无中断信号，浏览器随后正常关闭）
  const origConnect = chromium.connect;
  let calls = 0;
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    const origNewPage = b.newPage.bind(b);
    b.newPage = async (...pArgs) => {
      const p = await origNewPage(...pArgs);
      const origEval = p.evaluate.bind(p);
      p.evaluate = async (fn, arg) => {
        if (Array.isArray(arg) && arg.length === 4 && Array.isArray(arg[2])) {
          calls += 1;
          if (calls === 2) {
            await new Promise((r) => setTimeout(r, 180));
            throw new Error('simulated WebGL GPU crash mid-frame');
          }
        }
        return origEval(fn, arg);
      };
      return p;
    };
    return b;
  };
  t.after(() => { chromium.connect = origConnect; });

  const sub = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final', wait: 30 });
  let view = sub.env.data;
  while (['queued', 'running'].includes(view.status)) {
    view = (await httpJson(api.url, 'GET', `/v1/jobs/${view.job}?wait=30`, token)).env.data;
  }
  assert.equal(view.status, 'failed');

  const outcome = JSON.parse(readFileSync(join(dataDir, 'films', film, 'deliver', view.job, 'outcome.json'), 'utf8'));
  assert.equal(outcome.frames, 1, '已完成帧数必须保留');
  assert.ok(outcome.cost.gpuSeconds >= 0.15, `必须包含失败帧已耗显卡秒：${JSON.stringify(outcome.cost)}`);
  assert.equal(outcome.usageComplete, false, JSON.stringify(outcome));
  assert.equal(outcome.costGap, 'source-error-inflight', JSON.stringify(outcome));

  const q = loadQueue(join(dataDir, 'films', film));
  const summary = q.summarizeLedger();
  assert.equal(summary.complete, false, `中途帧源出错绝不可结为完整账：${JSON.stringify(summary)}`);
  assert.equal(summary.pendingSettlements, 1);
  const endEv = q.getJob(view.job).events.at(-1);
  assert.equal(endEv.pendingSettlement.received.renderedFrames, 1);
  assert.ok(endEv.pendingSettlement.received.gpuSeconds >= 0.15);
  q.close();

  const closeRes = await api.close();
  assert.equal(closeRes.usage.complete, false);
  assert.equal(closeRes.usage.cost, null);
  assert.equal(closeRes.usage.costGap, 'source-error-inflight');
  assert.equal(closeRes.usage.partialCost.renderedFrames, 1);
  assert.ok(closeRes.usage.partialCost.gpuSeconds >= 0.15);
});

test('9) 片级账本落盘失败时不丢失待补账与已测用量，关停汇总严格保持不完整', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-persist-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-persist' });
  const api = await startServer({ dataDir, port: 0 });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 2 },
  });
  const { film, token } = created.env.data;

  // 在第 2 帧完成前把片级账本路径替换成同名目录，使 store.ledger() 必抛 EISDIR（跨平台含 root 均生效）
  const ledgerPath = join(dataDir, 'meta', `${film}.ledger.jsonl`);
  const origConnect = chromium.connect;
  let calls = 0;
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    const origNewPage = b.newPage.bind(b);
    b.newPage = async (...pArgs) => {
      const p = await origNewPage(...pArgs);
      const origEval = p.evaluate.bind(p);
      p.evaluate = async (fn, arg) => {
        const res = await origEval(fn, arg);
        if (Array.isArray(arg) && arg.length === 4 && Array.isArray(arg[2])) {
          calls += 1;
          if (calls === 2) {
            rmSync(ledgerPath, { recursive: true, force: true });
            mkdirSync(ledgerPath, { recursive: true });
          }
        }
        return res;
      };
      return p;
    };
    return b;
  };
  t.after(() => { chromium.connect = origConnect; });

  const sub = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final', wait: 30 });
  let view = sub.env.data;
  while (['queued', 'running'].includes(view.status)) {
    view = (await httpJson(api.url, 'GET', `/v1/jobs/${view.job}?wait=30`, token)).env.data;
  }

  const q = loadQueue(join(dataDir, 'films', film));
  const summary = q.summarizeLedger();
  assert.equal(summary.complete, false, `落盘失败绝不可判完整：${JSON.stringify(summary)}`);
  assert.equal(summary.pendingSettlements, 1, JSON.stringify(summary));
  const endEv = q.getJob(view.job).events.at(-1);
  assert.ok(endEv.pendingSettlement, JSON.stringify(endEv));
  assert.equal(endEv.pendingSettlement.received.renderedFrames, 2);
  assert.ok(endEv.pendingSettlement.received.gpuSeconds > 0);
  q.close();

  const closeRes = await api.close();
  assert.equal(closeRes.usage.complete, false, `落盘失败后关停汇总绝不可少算报完整：${JSON.stringify(closeRes.usage)}`);
  assert.equal(closeRes.usage.cost, null);
  assert.equal(closeRes.usage.costGap, 'ledger-write-failed');
  assert.equal(closeRes.usage.partialCost.renderedFrames, 2);
  assert.ok(closeRes.usage.partialCost.gpuSeconds > 0);
});

test('10) 回执路径守卫异常隔离（/dev/null/usage.json）、拒绝末级与悬空符号链接、父目录链接处理、二次信号强退与非法 --stop-timeout', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-receipt-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 非法 --stop-timeout 退出 2
  const badTimeout = spawnSync(process.execPath, [CLI, 'serve', '--data-dir', join(dir, 'bad'), '--port', '0', '--stop-timeout', 'abc'], {
    cwd: REPO, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(badTimeout.status, 2, badTimeout.stderr);

  // 2) 源码与未核验 JSON 均拒绝覆盖
  const codeFile = join(dir, 'index.mjs');
  writeFileSync(codeFile, 'export const keep = 1;\n');
  assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0, renderedFrames: 0 } }, { file: codeFile }), false);
  assert.equal(readFileSync(codeFile, 'utf8'), 'export const keep = 1;\n');

  const foreignJson = join(dir, 'foreign.json');
  writeFileSync(foreignJson, '{"hello":"world"}\n');
  assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0, renderedFrames: 0 } }, { file: foreignJson }), false);
  assert.equal(readFileSync(foreignJson, 'utf8'), '{"hello":"world"}\n');

  if (POSIX) {
    // 3) /dev/null/usage.json（ENOTDIR）：绝不抛异常，且不阻断信号处理器安装与强退清理子进程
    assert.equal(checkUsageTargetSafety('/dev/null/usage.json').ok, false);
    assert.equal(writeUsageReceipt({ final: false }, { file: '/dev/null/usage.json' }), false);

    const pidFile = join(dir, 'enotdir-kid.pid');
    const enotdirScript = `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
      const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      kid.unref();
      writeFileSync(${JSON.stringify(pidFile)}, String(kid.pid));
      installServerShutdown({ api: { close: () => new Promise(() => {}), usageSummary: () => ({ complete: false }) }, stopDeadlineMs: 10000, receiptFile: '/dev/null/usage.json' });
      setInterval(() => {}, 60_000);
      process.stdout.write('READY\\n');
      await new Promise(() => {});
    `;
    const cDev = spawn(process.execPath, ['--input-type=module', '-e', enotdirScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (cDev.exitCode === null) { try { cDev.kill('SIGKILL'); } catch { /* ignore */ } } });
    await new Promise((resolve, reject) => {
      let out = '', err = '';
      cDev.stderr.on('data', (d) => { err += d; });
      cDev.on('error', reject);
      cDev.once('exit', (c, s) => reject(new Error(`提前退出 code=${c} sig=${s} err=${err}`)));
      cDev.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
    });
    const kidPid = Number(readFileSync(pidFile, 'utf8').trim());
    t.after(() => { try { process.kill(-kidPid, 'SIGKILL'); } catch { /* ignore */ } });
    const exitedDev = new Promise((resolve) => cDev.once('exit', (code, signal) => resolve({ code, signal })));
    process.kill(cDev.pid, 'SIGINT');
    await new Promise((r) => setTimeout(r, 60));
    process.kill(cDev.pid, 'SIGINT');
    const resDev = await exitedDev;
    assert.equal(resDev.signal, null);
    assert.equal(resDev.code, 130);
    assert.equal(await waitPidsExit([kidPid], 3000), true, '回执路径 ENOTDIR 时强退仍必须清掉子进程树');

    // 4) 普通末级符号链接与悬空末级符号链接均拒绝写入/替换
    const realTarget = join(dir, 'verified.json');
    assert.equal(writeUsageReceipt({ final: false }, { file: realTarget }), true);
    const normalLink = join(dir, 'normal-link.json');
    symlinkSync(realTarget, normalLink);
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 1, renderedFrames: 1 } }, { file: normalLink }), false);
    assert.equal(lstatSync(normalLink).isSymbolicLink(), true, '普通末级符号链接不得被替换');
    assert.equal(JSON.parse(readFileSync(realTarget, 'utf8')).final, false, '符号链接目标不得被改写');

    const danglingLink = join(dir, 'dangling-link.json');
    symlinkSync(join(dir, 'not-exist-target.json'), danglingLink);
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 1, renderedFrames: 1 } }, { file: danglingLink }), false);
    assert.equal(lstatSync(danglingLink).isSymbolicLink(), true, '悬空末级符号链接不得被覆盖或替换');

    // 5) 父目录符号链接：指向真实目录可写新回执、仍拒未核验文件；悬空父目录链接拒绝写入
    const realSubDir = join(dir, 'real-sub');
    mkdirSync(realSubDir);
    const parentLink = join(dir, 'parent-link');
    symlinkSync(realSubDir, parentLink);
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0.2, renderedFrames: 1 } }, { file: join(parentLink, 'ok.receipt.json') }), true);
    assert.equal(existsSync(join(realSubDir, 'ok.receipt.json')), true);
    writeFileSync(join(realSubDir, 'unverified.json'), '{"a":1}\n');
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0.2, renderedFrames: 1 } }, { file: join(parentLink, 'unverified.json') }), false);

    const deadParentLink = join(dir, 'dead-parent-link');
    symlinkSync(join(dir, 'missing-dir'), deadParentLink);
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0.2, renderedFrames: 1 } }, { file: join(deadParentLink, 'x.receipt.json') }), false);
    // 更上层的悬空祖先链接（如 悬空链接/subdir/x.receipt.json）也必须被拒绝
    assert.equal(checkUsageTargetSafety(join(deadParentLink, 'subdir', 'nested', 'x.receipt.json')).ok, false);
    assert.equal(writeUsageReceipt({ final: true, cost: { gpuSeconds: 0.2, renderedFrames: 1 } }, { file: join(deadParentLink, 'subdir', 'nested', 'x.receipt.json') }), false);

    // 6) 二次 SIGINT 立即强退并写入 interrupted-force-exit 缺口回执（保留 partialCost）
    const receiptDouble = join(dir, 'double-sig.receipt.json');
    const doubleScript = `
      import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
      const fakeApi = {
        close: () => new Promise(() => {}),
        usageSummary: ({ costGap }) => ({
          complete: false, cost: null, costGap: costGap ?? 'interrupted-force-exit',
          partialCost: { gpuSeconds: 0.75, renderedFrames: 2 },
          usageRecords: [{ job: 'j-2', step: 'job.render', status: 'final', gpuSeconds: 0.75, renderedFrames: 2 }],
        }),
      };
      installServerShutdown({ api: fakeApi, stopDeadlineMs: 10000, receiptFile: ${JSON.stringify(receiptDouble)} });
      setInterval(() => {}, 60_000);
      process.stdout.write('READY\\n');
      await new Promise(() => {});
    `;
    const cDbl = spawn(process.execPath, ['--input-type=module', '-e', doubleScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { if (cDbl.exitCode === null) { try { cDbl.kill('SIGKILL'); } catch { /* ignore */ } } });
    await new Promise((resolve, reject) => {
      let out = '';
      cDbl.on('error', reject);
      cDbl.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
    });
    const exitedDbl = new Promise((resolve) => cDbl.once('exit', (code, signal) => resolve({ code, signal })));
    process.kill(cDbl.pid, 'SIGINT');
    await new Promise((r) => setTimeout(r, 80));
    process.kill(cDbl.pid, 'SIGINT');
    const resDbl = await exitedDbl;
    assert.equal(resDbl.signal, null);
    assert.equal(resDbl.code, 130);
    const rcDbl = JSON.parse(readFileSync(receiptDouble, 'utf8'));
    assert.equal(rcDbl.final, true);
    assert.equal(rcDbl.cost, undefined);
    assert.equal(rcDbl.costGap, 'interrupted-force-exit');
    assert.deepEqual(rcDbl.partialCost, { gpuSeconds: 0.75, renderedFrames: 2 });
  }
});

test('11) 真实作业逐帧实时检查点：首个作业完成 1 帧后主线程同步阻塞，80ms 硬截止强退回执如实保留已完成帧与显卡秒（零手工伪造 IPC）', { skip: !POSIX ? '需要 POSIX 信号' : mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-live-ckpt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const receiptFile = join(dir, 'live-ckpt.receipt.json');
  const account = issueAccountToken(dataDir, { name: 'acct-live-ckpt' });

  // 仅在 --internal-worker 内于第 2 帧渲染前同步阻塞 700ms（模拟第 1 帧完成后 EXR 写入/组包阻塞主线程），不伪造任何 IPC 用量消息。
  // 阻塞结束后同步写一行 SYNC_BLOCK_ENDED 到 stderr：这是因果标记，主线程活过这 700ms 才写得出来，测试据此断言强退早于阻塞结束，不看墙钟。
  const preloadFile = join(dir, 'block-after-frame1.mjs');
  const pwUrl = import.meta.resolve('playwright-core');
  writeFileSync(preloadFile, `
    import { writeSync } from 'node:fs';
    import { chromium } from ${JSON.stringify(pwUrl)};
    if (process.argv.includes('--internal-worker')) {
      const origConnect = chromium.connect;
      let frameCalls = 0;
      chromium.connect = async (...args) => {
        const b = await origConnect.apply(chromium, args);
        const origNewPage = b.newPage.bind(b);
        b.newPage = async (...pArgs) => {
          const p = await origNewPage(...pArgs);
          const origEval = p.evaluate.bind(p);
          p.evaluate = async (fn, arg) => {
            if (Array.isArray(arg) && arg.length === 4 && Array.isArray(arg[2])) {
              frameCalls += 1;
              if (frameCalls === 2) {
                process.stdout.write('SYNC_BLOCK_AFTER_FRAME\\n');
                const until = performance.now() + 700;
                while (performance.now() < until) {}
                writeSync(2, 'SYNC_BLOCK_ENDED\\n');
              }
            }
            return origEval(fn, arg);
          };
          return p;
        };
        return b;
      };
    }
  `);

  const env = {
    ...process.env,
    BEIMING_USAGE_RECEIPT: receiptFile,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--import=${pathToFileURL(preloadFile).href}`,
  };
  const child = spawn(process.execPath, [CLI, 'serve', '--data-dir', dataDir, '--port', '0', '--stop-timeout', '80'], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } } });

  let stdout = '', stderr = '';
  let resolveUrl, resolveBlock, rejectEarly;
  const urlP = new Promise((res, rej) => { resolveUrl = res; rejectEarly = rej; });
  const blockP = new Promise((res) => { resolveBlock = res; });
  child.stderr.on('data', (c) => { stderr += c; });
  child.once('exit', (code, sig) => rejectEarly?.(new Error(`serve 提前退出 code=${code} sig=${sig} stderr=${stderr}`)));
  child.stdout.on('data', (c) => {
    stdout += c;
    const line = stdout.split('\n').map((s) => s.trim()).find((s) => /^http:\/\/127\.0\.0\.1:\d+$/.test(s));
    if (line && resolveUrl) { const fn = resolveUrl; resolveUrl = null; fn(line); }
    if (stdout.includes('SYNC_BLOCK_AFTER_FRAME') && resolveBlock) { const fn = resolveBlock; resolveBlock = null; fn(); }
  });

  const url = await urlP;
  const created = await httpJson(url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 3 },
  });
  const { film, token } = created.env.data;
  const sub = await httpJson(url, 'POST', `/v1/films/${film}/render`, token, { tier: 'final' });
  assert.equal(sub.status, 200);

  await blockP;
  rejectEarly = null;
  const browserPids = listDescendantBrowserPids(child.pid);
  assert.ok(browserPids.length > 0, '阻塞瞬间应存在真实浏览器子进程');

  const t0 = performance.now();
  // 等进程退出且 stdout/stderr 管道关掉再读 stderr：标记是在主线程里同步写的，进程被 SIGKILL 就永远写不出来。
  // 管道万一被别的进程拖着不关，退出 5 秒后也按已收集的 stderr 判，不让测试挂着；closed 记下走的是正常关管道还是这个兜底。
  const exited = new Promise((resolve) => {
    let done = false, timer = null;
    const finish = (code, signal, closed) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, signal, closed }); };
    child.once('close', (code, signal) => finish(code, signal, true));
    child.once('exit', (code, signal) => { timer = setTimeout(() => finish(code, signal, false), 5000); });
  });
  process.kill(child.pid, 'SIGTERM');
  const exitRes = await exited;
  const elapsed = performance.now() - t0;

  assert.equal(exitRes.signal, null, stderr);
  assert.equal(exitRes.code, 143, stderr);
  // 管道跟着进程一起关掉才算干净退出：走了 5 秒兜底说明有子进程还拖着 stdout/stderr 没放
  assert.equal(exitRes.closed, true, `退出后 5 秒内 stdout/stderr 管道没有关掉（退出用时 ${elapsed.toFixed(1)}ms）\n${stderr}`);
  // 因果断言而不是墙钟上界：80ms 硬截止强退的是被阻塞的工作进程，它活不过 700ms 的同步循环；出现 SYNC_BLOCK_ENDED 就说明强退晚于阻塞结束。
  // 监督进程退出前还要起 node 写兜底回执，并发负载下这段耗时没有可靠上界，不再用固定毫秒死线判。
  assert.ok(!stderr.includes('SYNC_BLOCK_ENDED'), `80ms 硬截止必须在 700ms 主线程阻塞结束前强退，但工作进程活到了阻塞结束（退出用时 ${elapsed.toFixed(1)}ms）\n${stderr}`);
  assert.ok(elapsed >= 60, `不应早于 80ms 截止点：${elapsed.toFixed(1)}ms`);
  assert.equal(await waitPidsExit(browserPids, 3000), true, `强退后真实浏览器进程必须退出 (${browserPids.join(',')})`);

  const receipt = JSON.parse(readFileSync(receiptFile, 'utf8'));
  assert.equal(receipt.final, false, JSON.stringify(receipt));
  assert.equal(receipt.cost, undefined, JSON.stringify(receipt));
  assert.equal(receipt.costGap, 'shutdown-timeout', JSON.stringify(receipt));
  assert.ok(receipt.partialCost, `首个作业完成 1 帧后硬退不得缺少 partialCost：${JSON.stringify(receipt)}`);
  assert.equal(receipt.partialCost.renderedFrames, 1, JSON.stringify(receipt));
  assert.ok(receipt.partialCost.gpuSeconds > 0, JSON.stringify(receipt));
});

test('12) 硬截止路径零同步 ps：注入慢速 ps 时 80ms 监督硬截止不等待且不额外调用 ps，按时强杀工作进程与已登记受管子进程', { skip: !POSIX ? '需要 POSIX ps' : false, timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-slow-ps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 注入慢速 ps 到 PATH 最前：每次被调用立即记录 PID，休眠 2s 后才落盘 DONE 并执行真实 ps
  // onStop 最多启动 1 次异步预扫（硬截止时被 cancelProbe 强杀，绝不会跑完 2s 落盘 DONE）；硬截止路径本身不得同步调用 ps
  const realPs = existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';
  const fakeBin = join(dir, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const psStartLog = join(dir, 'ps-starts.log');
  const psDoneLog = join(dir, 'ps-done.log');
  const fakePs = join(fakeBin, 'ps');
  writeFileSync(fakePs, [
    '#!/bin/sh',
    `printf '%s\\n' "$$" >> ${JSON.stringify(psStartLog)}`,
    'trap \'kill "$sp" 2>/dev/null; exit 143\' TERM INT',
    'sleep 2 </dev/null >/dev/null 2>&1 &',
    'sp=$!',
    'wait "$sp"',
    `printf 'DONE\\n' >> ${JSON.stringify(psDoneLog)}`,
    `exec ${realPs} "$@"`,
    '',
  ].join('\n'), 'utf8');
  chmodSync(fakePs, 0o755);

  const sleeperPidFile = join(dir, 'managed-sleeper.pid');
  const workerFile = join(dir, 'slow-ps-worker.mjs');
  writeFileSync(workerFile, `
    import { spawn } from 'node:child_process';
    import { writeFileSync, writeSync } from 'node:fs';
    import { listManagedEntries, onManagedPidChange, registerManagedPid } from ${JSON.stringify(GPU_URL)};
    import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
    const sendManaged = (entries) => { try { if (process.connected) process.send({ type: 'managed-pids', entries }); } catch { /* ignore */ } };
    onManagedPidChange(sendManaged);
    installServerShutdown({ api: { close: () => new Promise(() => {}), usageSummary: () => ({ complete: false }) }, stopDeadlineMs: 80, isSupervisedWorker: true });
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    sleeper.unref();
    registerManagedPid(sleeper.pid, { detached: true });
    sendManaged(listManagedEntries());
    writeFileSync(${JSON.stringify(sleeperPidFile)}, String(sleeper.pid));
    setTimeout(() => {
      process.stdout.write('BLOCKING_NOW\\n');
      const until = performance.now() + 700;
      while (performance.now() < until) {}
      writeSync(2, 'SYNC_BLOCK_ENDED\\n');
    }, 30);
    setInterval(() => {}, 60_000);
  `);
  const supScript = `
    import { superviseServerProcess } from ${JSON.stringify(SHUTDOWN_URL)};
    await superviseServerProcess({ args: [${JSON.stringify(workerFile)}], stopDeadlineMs: 80 });
  `;
  const sup = spawn(process.execPath, ['--input-type=module', '-e', supScript], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(() => { if (sup.exitCode === null) { try { sup.kill('SIGKILL'); } catch { /* ignore */ } } });
  let supStderr = '';
  sup.stderr.on('data', (d) => { supStderr += d; });
  await new Promise((resolve, reject) => {
    let out = '';
    const onEarlyExit = (c, s) => reject(new Error(`提前退出 code=${c} sig=${s} err=${supStderr}`));
    sup.on('error', reject);
    sup.once('exit', onEarlyExit);
    sup.stdout.on('data', (d) => {
      out += d;
      if (out.includes('BLOCKING_NOW')) {
        sup.removeListener('exit', onEarlyExit);
        resolve();
      }
    });
  });
  const sleeperPid = Number(readFileSync(sleeperPidFile, 'utf8').trim());
  t.after(() => { try { process.kill(-sleeperPid, 'SIGKILL'); } catch { /* ignore */ } });
  assert.equal(isPidAlive(sleeperPid), true);

  const t0 = performance.now();
  const exited = new Promise((resolve) => {
    let done = false, timer = null;
    const finish = (code, signal, closed) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, signal, closed }); };
    sup.once('close', (code, signal) => finish(code, signal, true));
    sup.once('exit', (code, signal) => { timer = setTimeout(() => finish(code, signal, false), 5000); });
  });
  sup.send({ type: 'stop' });
  const res = await exited;
  const elapsed = performance.now() - t0;

  assert.equal(res.signal, null, supStderr);
  assert.equal(res.code, 143, supStderr);
  assert.equal(res.closed, true, `退出后 5 秒内 stdout/stderr 管道未关闭（退出用时 ${elapsed.toFixed(1)}ms）\n${supStderr}`);
  assert.ok(elapsed >= 60, `不应早于 80ms 截止点：${elapsed.toFixed(1)}ms`);
  // 因果断言替代 260ms 墙钟上界：
  // 1) 硬截止必须在 700ms 主线程阻塞结束前强杀工作进程（若同步等待了慢速 ps，会晚于阻塞结束）
  // 2) 慢速 ps（2s）不得被等到跑完落盘 DONE
  // 3) 整个停止流程最多仅有 onStop 启动的 1 次异步预扫，硬截止路径零额外 ps 调用，且异步预扫在硬截止时被取消退出
  assert.ok(!supStderr.includes('SYNC_BLOCK_ENDED'), `注入慢速 ps 时，硬截止不得阻塞延迟到 700ms 阻塞结束（退出用时 ${elapsed.toFixed(1)}ms）\n${supStderr}`);
  assert.equal(existsSync(psDoneLog), false, '硬截止路径不得等待慢速 ps 执行完成');
  const psPids = existsSync(psStartLog) ? readFileSync(psStartLog, 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
  assert.ok(psPids.length <= 1, `硬截止路径不得额外调用 ps（只允许 onStop 最多 1 次异步预扫），实测调用 ${psPids.length} 次`);
  if (psPids.length > 0) {
    assert.equal(await waitPidsExit(psPids, 3000), true, `硬截止触发后异步预扫 ps 必须被取消退出 (${psPids.join(',')})`);
  }
  assert.equal(await waitPidsExit([sleeperPid], 3000), true, `硬截止强杀后受管子进程必须退出 (${sleeperPid})`);
});

test('13) 按 PID 强杀监督进程（POSIX SIGKILL / Windows child.kill）时工作进程感知 IPC 断开立即退出并释放 HTTP 端口可立即复用', { timeout: 45000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-sup-kill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const srv = await spawnServe({ dataDir, extraArgs: ['--stop-timeout', '2000'], t });
  const port = Number(new URL(srv.url).port);
  const workerPids = POSIX ? listDescendantPids(srv.child.pid) : [];
  if (POSIX) assert.ok(workerPids.length > 0, '应存在托管的 HTTP 工作进程');

  // 直接终止监督进程（POSIX SIGKILL / Windows TerminateProcess），监督进程无机会发 IPC stop
  const supExited = new Promise((resolve) => srv.child.once('exit', (code, signal) => resolve({ code, signal })));
  if (POSIX) process.kill(srv.child.pid, 'SIGKILL');
  else srv.child.kill('SIGTERM');
  await supExited;

  if (POSIX) {
    assert.equal(await waitPidsExit(workerPids, 4000), true, `监督进程被按 PID 强杀后工作进程必须感知断开并退出 (${workerPids.join(',')})`);
  }

  // 在同一端口重绑新 HTTP 服务（Windows 允许工作进程收到 IPC disconnect 后数毫秒释放监听句柄），绝不得长期占用报 EADDRINUSE
  const probeServer = http.createServer((_req, res) => res.end('ok'));
  t.after(() => { try { probeServer.close(); } catch { /* ignore */ } });
  const bindUntil = performance.now() + 4000;
  let bound = false;
  let lastErr = null;
  while (performance.now() < bindUntil) {
    try {
      await new Promise((resolve, reject) => {
        const onErr = (err) => { probeServer.removeListener('listening', onOk); reject(err); };
        const onOk = () => { probeServer.removeListener('error', onErr); resolve(); };
        probeServer.once('error', onErr);
        probeServer.once('listening', onOk);
        probeServer.listen(port, '127.0.0.1');
      });
      bound = true;
      break;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 40));
    }
  }
  assert.equal(bound, true, `按 PID 停服务后必须能立即复用原端口 ${port}：${lastErr?.code ?? lastErr?.message}`);
  assert.equal(probeServer.address().port, port, '按 PID 停服务后必须能立即复用原端口');
  await new Promise((resolve) => probeServer.close(resolve));
});

test('14) 上游关闭 stdout/stderr 管道后监督进程不因 EPIPE 提前崩溃，持续监督并能干净停机无孤儿', { skip: !POSIX ? '需要 POSIX 管道与信号' : false, timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-epipe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workerPidFile = join(dir, 'epipe-worker.pid');
  const workerFile = join(dir, 'epipe-worker.mjs');
  writeFileSync(workerFile, `
    import { writeFileSync } from 'node:fs';
    import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
    writeFileSync(${JSON.stringify(workerPidFile)}, String(process.pid));
    installServerShutdown({ api: { close: async () => ({ complete: true }), usageSummary: () => ({ complete: true, cost: { gpuSeconds: 0, renderedFrames: 0 } }) }, stopDeadlineMs: 2000, isSupervisedWorker: true });
    process.stdout.write('READY\\n');
    setInterval(() => {
      process.stdout.write('tick-out ' + 'x'.repeat(256) + '\\n');
      process.stderr.write('tick-err ' + 'y'.repeat(256) + '\\n');
    }, 15);
  `);
  const supScript = `
    import { superviseServerProcess } from ${JSON.stringify(SHUTDOWN_URL)};
    await superviseServerProcess({ args: [${JSON.stringify(workerFile)}], stopDeadlineMs: 2000 });
  `;
  const sup = spawn(process.execPath, ['--input-type=module', '-e', supScript], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (sup.exitCode === null) { try { sup.kill('SIGKILL'); } catch { /* ignore */ } } });
  await new Promise((resolve, reject) => {
    let out = '';
    sup.on('error', reject);
    sup.once('exit', (c, s) => reject(new Error(`READY 前提前退出 code=${c} sig=${s}`)));
    sup.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
  });
  const workerPid = Number(readFileSync(workerPidFile, 'utf8').trim());
  t.after(() => { try { process.kill(workerPid, 'SIGKILL'); } catch { /* ignore */ } });

  // 上游主动关闭两个输出管道的读端，制造真实 EPIPE
  sup.stdout.destroy();
  sup.stderr.destroy();
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(sup.exitCode, null, '输出管道断开后监督进程绝不得因 EPIPE 提前崩溃');
  assert.equal(isPidAlive(workerPid), true, '管道断开期间工作进程应持续受监督运行');

  const exited = new Promise((resolve) => sup.once('exit', (code, signal) => resolve({ code, signal })));
  sup.send({ type: 'stop' });
  const res = await exited;
  assert.equal(res.signal, null);
  assert.equal(res.code, 143);
  assert.equal(await waitPidsExit([workerPid], 3000), true, '停机后工作进程必须退出无残留');
});

test('15) sourcePool 启动浏览器握手卡住时以原始字符串 canceled 中止，pool.stop 如实返回不完整与超时状态', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-pool-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ac = new AbortController();
  let enteredLaunchServer = false;
  const origLS = chromium.launchServer;
  chromium.launchServer = () => {
    enteredLaunchServer = true;
    queueMicrotask(() => ac.abort('canceled'));
    return new Promise(() => {});
  };
  t.after(() => { chromium.launchServer = origLS; });

  const pool = sourcePool({ library: loadCardLibrary(), workspace: dir, signal: ac.signal, stopTimeoutMs: 120 });
  const getP = pool.get('three');
  await assert.rejects(() => getP);
  assert.equal(enteredLaunchServer, true, '必须在实际进入 launchServer 后才触发中止');
  const stopRes = await pool.stop({ timeoutMs: 250 });
  assert.equal(stopRes.ok, false, JSON.stringify(stopRes));
  assert.equal(stopRes.complete, false, JSON.stringify(stopRes));
  assert.equal(stopRes.timedOut, true, JSON.stringify(stopRes));
  assert.ok(stopRes.errors.length > 0, JSON.stringify(stopRes));
});

test('16) 关停发生在审片补渲完成、进入 L5 准入检查前：跳过模型调用返回 503 且片级账本如实记下已完成补渲帧与显卡秒', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-rev-pre-l5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-pre-l5' });
  let reviewerCalls = 0;
  const fakeReviewer = {
    review: async () => { reviewerCalls += 1; return { model: 'fake', grade: '好', opinions: [], suggestedPredicates: [] }; },
  };
  const api = await startServer({ dataDir, port: 0, reviewer: fakeReviewer });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 6 },
  });
  const { film, token } = created.env.data;
  const draft = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'draft', wait: 30 });
  let draftView = draft.env.data;
  while (['queued', 'running'].includes(draftView.status)) {
    draftView = (await httpJson(api.url, 'GET', `/v1/jobs/${draftView.job}?wait=30`, token)).env.data;
  }
  assert.equal(draftView.status, 'succeeded');

  // 补渲渲染与预览转换完成后、帧源池关闭浏览器时触发 api.close()：补渲正常返回，随后进入 L5 前的 assertNotClosing() 抛 503
  const origConnect = chromium.connect;
  let closeTriggered = false;
  let closePromise = null;
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    const origClose = b.close.bind(b);
    b.close = async () => {
      if (!closeTriggered) {
        closeTriggered = true;
        closePromise = api.close();
      }
      return origClose();
    };
    return b;
  };
  t.after(() => { chromium.connect = origConnect; });

  const revRes = await httpJson(api.url, 'POST', `/v1/films/${film}/review`, token, {});
  const closeReport = await (closePromise ?? api.close());

  assert.equal(closeTriggered, true, '应在审片补渲清理浏览器阶段触发关停');
  assert.equal(reviewerCalls, 0, '关停期间绝不得调用 L5 审片模型');
  assert.equal(revRes.status, 503, JSON.stringify(revRes));
  assert.equal(revRes.env?.error?.code, 'busy.rev-conflict', JSON.stringify(revRes.env));

  const ledgerRows = readFileSync(join(dataDir, 'meta', `${film}.ledger.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  const reviewRows = ledgerRows.filter((r) => r.step === 'review');
  assert.equal(reviewRows.length, 1, JSON.stringify(reviewRows));
  assert.equal(reviewRows[0].frames, 1, `跳过 L5 的 503 审片绝不得漏记已完成补渲帧：${JSON.stringify(reviewRows[0])}`);
  assert.ok(reviewRows[0].gpuSeconds > 0, `跳过 L5 的 503 审片绝不得漏记已完成补渲显卡秒：${JSON.stringify(reviewRows[0])}`);
  assert.ok(closeReport.usage.cost?.renderedFrames >= 1 || closeReport.usage.partialCost?.renderedFrames >= 1, JSON.stringify(closeReport.usage));
});

test('17) 审片补渲失败叠加片级账本写失败时按请求标识原地合并缺口记录，绝不把同一份已核实用量汇总两次', { skip: mediaSkip(), timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-rev-double-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, 'data');
  const account = issueAccountToken(dataDir, { name: 'acct-dbl-fail' });
  const fakeReviewer = {
    review: async () => ({ model: 'fake', grade: '好', opinions: [], suggestedPredicates: [] }),
  };
  const api = await startServer({ dataDir, port: 0, reviewer: fakeReviewer });
  t.after(() => api.close().catch(() => {}));

  const created = await httpJson(api.url, 'POST', '/v1/films', account, {
    template: 'title',
    output: { size: [160, 90], fps: '24/1', frames: 12 },
  });
  const { film, token } = created.env.data;
  const cur = (await httpJson(api.url, 'GET', `/v1/films/${film}/film`, token)).env.data;
  const s0 = cur.film.shots[0];
  const putRes = await httpJson(api.url, 'PUT', `/v1/films/${film}/film`, token, {
    ...cur.film,
    format: 'film/3.0',
    rev: cur.rev,
    shots: [
      { ...s0, id: 's01', in: 0, out: 6 },
      { ...s0, id: 's02', in: 6, out: 12 },
    ],
  });
  assert.equal(putRes.status, 200);

  const draft = await httpJson(api.url, 'POST', `/v1/films/${film}/render`, token, { tier: 'draft', wait: 30 });
  let draftView = draft.env.data;
  while (['queued', 'running'].includes(draftView.status)) {
    draftView = (await httpJson(api.url, 'GET', `/v1/jobs/${draftView.job}?wait=30`, token)).env.data;
  }
  assert.equal(draftView.status, 'succeeded');
  const draftRenderedFrames = draftView.cost.frames;

  // 第 1 帧补渲成功，第 2 帧把片级账本替换成同名目录（令随后 store.ledger 必抛 EISDIR）并抛出帧源错误
  const ledgerPath = join(dataDir, 'meta', `${film}.ledger.jsonl`);
  const origConnect = chromium.connect;
  let calls = 0;
  chromium.connect = async (...args) => {
    const b = await origConnect.apply(chromium, args);
    const origNewPage = b.newPage.bind(b);
    b.newPage = async (...pArgs) => {
      const p = await origNewPage(...pArgs);
      const origEval = p.evaluate.bind(p);
      p.evaluate = async (fn, arg) => {
        if (Array.isArray(arg) && arg.length === 4 && Array.isArray(arg[2])) {
          calls += 1;
          if (calls === 2) {
            rmSync(ledgerPath, { recursive: true, force: true });
            mkdirSync(ledgerPath, { recursive: true });
            await new Promise((r) => setTimeout(r, 80));
            throw new Error('simulated ENOSPC on second review keyframe');
          }
        }
        return origEval(fn, arg);
      };
      return p;
    };
    return b;
  };
  t.after(() => { chromium.connect = origConnect; });

  const revRes = await httpJson(api.url, 'POST', `/v1/films/${film}/review`, token, {});
  assert.notEqual(revRes.status, 200);

  const closeRes = await api.close();
  assert.equal(closeRes.usage.complete, false, JSON.stringify(closeRes.usage));
  assert.equal(closeRes.usage.cost, null, JSON.stringify(closeRes.usage));
  const reviewRecords = closeRes.usage.usageRecords.filter((r) => r.step === 'review');
  assert.equal(reviewRecords.length, 1, `双失败不得追加第二条审片记录：${JSON.stringify(reviewRecords)}`);
  assert.equal(reviewRecords[0].verified.renderedFrames, 1, JSON.stringify(reviewRecords[0]));
  assert.ok(reviewRecords[0].verified.gpuSeconds > 0, JSON.stringify(reviewRecords[0]));
  assert.ok(reviewRecords[0].gaps.includes('source-error-inflight'), JSON.stringify(reviewRecords[0]));
  assert.ok(reviewRecords[0].gaps.includes('ledger-write-failed'), JSON.stringify(reviewRecords[0]));
  // 总 partialCost 严格等于 draft 帧数 + 1 帧补渲（绝不是 +2 帧）
  assert.equal(closeRes.usage.partialCost.renderedFrames, draftRenderedFrames + 1, JSON.stringify(closeRes.usage));
});

test('18) installServerShutdown 硬截止退场不同步拉起 ps/PowerShell 等外部程序，不被看门狗以退出码 1 抢杀，精确返回 143 与定稿回执', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-fast-hard-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receiptFile = join(dir, 'fast-hard-exit.receipt.json'), syncLog = join(dir, 'sync-calls.json');
  // 硬截止退场不能同步等 ps / PowerShell / taskkill 这类外部程序：它们在忙机器上要几百毫秒，会把退场拖到看门狗以退出码 1 抢杀。
  // 子进程在加载停机模块之前包住所有同步拉起外部程序的接口，退出时写出调用过的程序名；按调用记录判断，不按总时长判断
  // （总时长里还有一次同步写回执，在共享的 CI 机器上偶尔要约 400ms）
  const script = `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const syncCalls = [];
    for (const name of ['execFileSync', 'execSync', 'spawnSync']) {
      const orig = cp[name];
      cp[name] = function (cmd, ...rest) { syncCalls.push(String(cmd)); return orig.call(this, cmd, ...rest); };
    }
    syncBuiltinESMExports();
    const write = fs.writeFileSync;
    process.on('exit', () => write(${JSON.stringify(syncLog)}, JSON.stringify(syncCalls)));
    const { installServerShutdown } = await import(${JSON.stringify(SHUTDOWN_URL)});
    const fakeApi = {
      close: () => new Promise(() => {}),
      usageSummary: ({ costGap }) => ({
        complete: false, cost: null, costGap: costGap ?? 'shutdown-timeout',
        partialCost: { gpuSeconds: 0.42, renderedFrames: 2 },
      }),
    };
    installServerShutdown({ api: fakeApi, stopDeadlineMs: 180, receiptFile: ${JSON.stringify(receiptFile)} });
    setInterval(() => {}, 60_000);
    process.stdout.write('READY\\n');
    await new Promise(() => {});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } } });
  await new Promise((resolve, reject) => {
    let out = '', err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.once('exit', (c, s) => reject(new Error(`提前退出 code=${c} sig=${s} err=${err}`)));
    child.stdout.on('data', (d) => { out += d; if (out.includes('READY')) resolve(); });
  });

  const t0 = performance.now();
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.send({ type: 'stop' });
  const res = await exited;
  const elapsed = performance.now() - t0;

  assert.equal(res.signal, null);
  assert.equal(res.code, 143, `不得被看门狗以退出码 1 抢杀，实测 code=${res.code} elapsed=${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed >= 150, `不得早于 180ms 截止退出，实测 ${elapsed.toFixed(1)}ms`);
  assert.deepEqual(JSON.parse(readFileSync(syncLog, 'utf8')), [], '硬截止退场不得同步拉起外部程序（ps、PowerShell、taskkill 等）');
  const rc = JSON.parse(readFileSync(receiptFile, 'utf8'));
  assert.equal(rc.final, true);
  assert.equal(rc.cost, undefined);
  assert.equal(rc.costGap, 'shutdown-timeout');
  assert.deepEqual(rc.partialCost, { gpuSeconds: 0.42, renderedFrames: 2 });
});

// 第 19、20 条共用：子进程装好收尾守卫后等看门狗回报就绪（握手一），收到 go 才在同一段同步代码里触发停机；
// 汇总桩被收尾调用时先把调用参数同步写进分支文件（握手二：证明走的是哪条收尾），再按 hold 卡住主线程。
// hold：'past-watchdog' 卡到「原看门狗时限之后再过 HOLD_MS」（按子进程自己的单调时钟算，与调度快慢无关）；'forever' 永不返回。
const SHUTDOWN_LIMIT_MS = 200, HOLD_MS = 600;
async function runFinalizeChild(t, dir, name, { trigger, hold, sleepers = false }) {
  const receiptFile = join(dir, `${name}.receipt.json`), branchFile = join(dir, `${name}.branch.json`), pidFile = join(dir, `${name}.pids.json`);
  const holdSrc = hold === 'forever'
    ? 'for (;;) {}'
    : `const until = armedBy + ${BigInt(SHUTDOWN_LIMIT_MS + WATCHDOG_LAG_MS + HOLD_MS) * 1_000_000n}n; while (process.hrtime.bigint() < until) {}`;
  const script = `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { installServerShutdown } from ${JSON.stringify(SHUTDOWN_URL)};
    import { registerManagedPid } from ${JSON.stringify(GPU_URL)};
    if (${sleepers}) {
      const sleep = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      const managed = sleep(), loose = sleep();
      managed.unref(); loose.unref();
      registerManagedPid(managed.pid, { detached: true });
      writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ managed: managed.pid, loose: loose.pid }));
    }
    let armedBy = null;
    const usageSummary = (args) => {
      writeFileSync(${JSON.stringify(branchFile)}, JSON.stringify(args));
      ${holdSrc}
      return args.complete
        ? { complete: true, cost: { gpuSeconds: 0.5, renderedFrames: 4 }, costGap: null }
        : { complete: false, cost: null, costGap: args.costGap, partialCost: { gpuSeconds: 0.75, renderedFrames: 5 } };
    };
    const close = ${trigger === 'close-done' ? 'async () => ({ complete: true })' : '() => new Promise(() => {})'};
    const shutdown = installServerShutdown({ api: { close, usageSummary }, stopDeadlineMs: ${SHUTDOWN_LIMIT_MS}, receiptFile: ${JSON.stringify(receiptFile)} });
    const ready = await shutdown.watchdogReady();
    process.on('message', (m) => {
      if (m?.type !== 'go') return;
      process.emit('SIGTERM'); // 开始停机：看门狗按「截止 + ${WATCHDOG_LAG_MS}ms」上弦
      armedBy = process.hrtime.bigint(); // 上弦时刻的上界
      ${trigger === 'second-signal' ? "process.emit('SIGTERM'); // 无监督时二次停止信号：同一段同步代码里进入强退收尾并交接" : '// close 已完成：接下来的微任务里进入定稿收尾并交接，先于任何计时器'}
    });
    setInterval(() => {}, 60_000);
    process.stdout.write(\`READY \${ready}\\n\`);
    await new Promise(() => {});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } } });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const ready = await new Promise((resolve, reject) => {
    let out = '';
    child.on('error', reject);
    child.once('exit', (c, sg) => reject(new Error(`${name}: 提前退出 code=${c} sig=${sg} err=${err}`)));
    child.stdout.on('data', (d) => { out += d; const m = /READY (\w+)/.exec(out); if (m) resolve(m[1]); });
  });
  assert.equal(ready, 'true', `${name}: 看门狗没有回报就绪，err=${err}`);
  const pids = sleepers ? JSON.parse(readFileSync(pidFile, 'utf8')) : null;
  if (pids) t.after(() => { for (const p of [pids.managed, pids.loose]) { try { process.kill(POSIX ? -p : p, 'SIGKILL'); } catch { /* ignore */ } } });
  const t0 = performance.now();
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.send({ type: 'go' });
  const res = await exited;
  return {
    ...res, err, pids, elapsed: performance.now() - t0,
    branch: existsSync(branchFile) ? JSON.parse(readFileSync(branchFile, 'utf8')) : null,
    receipt: JSON.parse(readFileSync(receiptFile, 'utf8')),
  };
}

test('19) 主线程进入收尾后与看门狗原子交接：同步收尾跨过原看门狗时限也写完回执并精确返回 143，收尾卡死仍在上限后被强杀（握手确认看门狗就绪与收尾分支）', { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-finalize-handover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const HELD_MS = SHUTDOWN_LIMIT_MS + WATCHDOG_LAG_MS + HOLD_MS;
  const expectClean = (r, name) => {
    assert.equal(r.signal, null, `${name}: 收尾中的主线程被看门狗 SIGKILL 抢杀 err=${r.err}`);
    assert.equal(r.code, 143, `${name}: 收尾中的主线程被看门狗以退出码 ${r.code} 抢杀 err=${r.err}`);
    assert.ok(r.elapsed >= HELD_MS, `${name}: 主线程应卡过原看门狗时限后自行退出，实测 ${r.elapsed.toFixed(1)}ms`);
  };

  await t.test('强退收尾（二次停止信号同步触发 forceExitWithGap）：同步汇总卡过原看门狗时限，写完缺口回执再以 143 退出', async () => {
    const r = await runFinalizeChild(t, dir, 'force', { trigger: 'second-signal', hold: 'past-watchdog' });
    assert.deepEqual(r.branch, { complete: false, costGap: 'interrupted-force-exit' }, '应由强退收尾调用汇总');
    expectClean(r, 'force');
    assert.equal(r.receipt.final, true);
    assert.equal(r.receipt.cost, undefined);
    assert.equal(r.receipt.costGap, 'interrupted-force-exit');
    assert.deepEqual(r.receipt.partialCost, { gpuSeconds: 0.75, renderedFrames: 5 });
  });

  await t.test('定稿收尾（close 已完成，微任务里进入 finalizeClose）：同步汇总卡过原看门狗时限，写完完整回执再以 143 退出', async () => {
    const r = await runFinalizeChild(t, dir, 'close', { trigger: 'close-done', hold: 'past-watchdog' });
    assert.deepEqual(r.branch, { complete: true, costGap: null }, '应由定稿收尾调用汇总');
    expectClean(r, 'close');
    assert.equal(r.receipt.final, true);
    assert.equal(r.receipt.costGap, undefined);
    assert.deepEqual(r.receipt.cost, { gpuSeconds: 0.5, renderedFrames: 4 });
  });

  await t.test('收尾卡死：强退收尾里的同步汇总永不返回，看门狗不早于收尾上限动手、动手后宿主退出，绝不挂住', async () => {
    const r = await runFinalizeChild(t, dir, 'stuck', { trigger: 'second-signal', hold: 'forever' });
    assert.deepEqual(r.branch, { complete: false, costGap: 'interrupted-force-exit' }, '应已在强退收尾里交接');
    if (POSIX) assert.equal(r.signal, 'SIGKILL', JSON.stringify({ code: r.code, signal: r.signal, err: r.err }));
    else assert.equal(r.code, 1, JSON.stringify({ code: r.code, signal: r.signal, err: r.err }));
    assert.ok(r.elapsed >= FINALIZE_BUDGET_MS, `看门狗应给收尾留满上限 ${FINALIZE_BUDGET_MS}ms，实测 ${r.elapsed.toFixed(1)}ms 就动手`);
    assert.ok(r.elapsed < FINALIZE_BUDGET_MS + 5000, `收尾卡死须在上限后被强杀，实测 ${r.elapsed.toFixed(1)}ms`);
    assert.equal(r.receipt.final, false, `卡死时回执停在未定稿占位：${JSON.stringify(r.receipt)}`);
  });
});

// Windows 上看门狗只等一次 250ms 的 taskkill /T 清理整棵树（既有做法，另案改），这里只在 POSIX 上核对
test('20) 收尾卡死被看门狗强杀时清理进程树：已登记的独立进程组子进程与未登记子进程都不留', { skip: !POSIX ? '需要 POSIX 进程组；Windows 上的树清理另案处理' : false, timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'beiming-api-watchdog-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await runFinalizeChild(t, dir, 'tree', { trigger: 'second-signal', hold: 'forever', sleepers: true });
  assert.equal(r.signal, 'SIGKILL', JSON.stringify({ code: r.code, signal: r.signal, err: r.err }));
  assert.equal(await waitPidsExit([r.pids.managed], 3000), true, `已登记子进程必须被清理 (${r.pids.managed})`);
  assert.equal(await waitPidsExit([r.pids.loose], 3000), true, `未登记子进程必须被清理 (${r.pids.loose})`);
});

// 第 21、22 条共用：经 NODE_OPTIONS 把预加载模块注入被测命令派生的每个 node 进程
const withPreload = (file) => ({ ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(file).href}`].filter(Boolean).join(' ') });

test('21) 监督进程硬截止与兜底回执：先杀工作进程，确认它已退出才交给子进程写兜底；回执所在的卷卡死或工作进程杀不掉时都按原退出码按时退出', { timeout: 120000 }, async (t) => {
  // 子场景共用：不理停止请求、只能被强杀的工作进程，挂着预加载模块、80ms 截止的监督进程
  const runSupervisor = async (st, name, preloadSrc, workerPrelude = '') => {
    const dir = mkdtempSync(join(tmpdir(), `beiming-api-sup-${name}-`));
    const files = { receipt: join(dir, 'usage.json'), workerPid: join(dir, 'worker.pid'), mark: join(dir, 'fallback-saw.txt'), stuckPid: join(dir, 'stuck.pid') };
    const leftovers = [];
    let sup = null;
    st.after(() => { // 先清进程再删目录
      if (sup && sup.exitCode === null && sup.signalCode === null) { try { sup.kill('SIGKILL'); } catch { /* ignore */ } }
      for (const p of leftovers) { try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(dir, { recursive: true, force: true });
    });
    const workerFile = join(dir, 'worker.mjs'), preloadFile = join(dir, 'preload.mjs');
    writeFileSync(workerFile, `
      import { writeFileSync } from 'node:fs';
      import { writeUsageReceipt } from ${JSON.stringify(SHUTDOWN_URL)};
      writeFileSync(${JSON.stringify(files.workerPid)}, String(process.pid));
      ${workerPrelude.replaceAll('RECEIPT', JSON.stringify(files.receipt))}
      process.on('message', () => {});
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 60_000);
      process.stdout.write('WORKER_READY\\n');
    `);
    writeFileSync(preloadFile, preloadSrc(files));
    const supervisorScript = `
      import { superviseServerProcess } from ${JSON.stringify(SHUTDOWN_URL)};
      await superviseServerProcess({ args: [${JSON.stringify(workerFile)}], stopDeadlineMs: 80, receiptFile: ${JSON.stringify(files.receipt)} });
    `;
    sup = spawn(process.execPath, ['--input-type=module', '-e', supervisorScript], { env: withPreload(preloadFile), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let err = '';
    sup.stderr.on('data', (d) => { err += d; });
    await new Promise((resolve, reject) => {
      let out = '';
      sup.on('error', reject);
      sup.once('exit', (c, sg) => reject(new Error(`${name}: 监督进程提前退出 code=${c} sig=${sg} err=${err}`)));
      sup.stdout.on('data', (d) => { out += d; if (out.includes('WORKER_READY')) resolve(); });
    });
    const workerPid = Number(readFileSync(files.workerPid, 'utf8'));
    leftovers.push(workerPid);
    const t0 = performance.now();
    const exited = new Promise((resolve) => sup.once('exit', (code, signal) => resolve({ code, signal })));
    sup.send({ type: 'stop' });
    // 只在出错时用到的上限：监督进程挂死时测试不跟着挂
    const res = await Promise.race([exited, new Promise((r) => { setTimeout(() => r(null), 20000).unref(); })]);
    const elapsed = performance.now() - t0;
    const stuckPid = existsSync(files.stuckPid) ? Number(readFileSync(files.stuckPid, 'utf8')) : null;
    if (stuckPid) leftovers.push(stuckPid);
    assert.ok(res, `${name}: 监督进程必须按收尾上限退出，20 秒仍未退出 err=${err}`);
    assert.deepEqual(res, { code: 143, signal: null }, `${name}: 监督进程应按原停机退出码自行退出，不是被强杀 err=${err}`);
    assert.ok(elapsed < FINALIZE_BUDGET_MS + 8000, `${name}: 监督进程应在收尾上限后不久退出，实测 ${elapsed.toFixed(0)}ms`);
    return {
      files, workerPid, supPid: sup.pid, stuckPid,
      mark: existsSync(files.mark) ? readFileSync(files.mark, 'utf8') : null,
      receipt: JSON.parse(readFileSync(files.receipt, 'utf8')),
    };
  };
  // 预加载共用：兜底回执（带缺口）那一次写入开始时，记下工作进程还在不在、写入发生在哪个进程
  const markFallback = (files) => `
    const realKill = process.kill.bind(process), write = fs.writeFileSync;
    const workerPid = () => { try { return Number(fs.readFileSync(${JSON.stringify(files.workerPid)}, 'utf8')); } catch { return 0; } };
    const isFallback = (data) => typeof data === 'string' && data.includes('"costGap"');
    const mark = () => {
      let alive = false;
      try { realKill(workerPid(), 0); alive = true; } catch { /* ignore */ }
      write(${JSON.stringify(files.mark)}, alive ? 'worker-alive' : 'worker-gone');
      write(${JSON.stringify(files.stuckPid)}, String(process.pid));
    };`;

  await t.test('回执所在的卷卡死：兜底回执在工作进程退出后、在别的进程里写，卡死也不拖住监督进程', async (st) => {
    // 预加载进监督进程、工作进程和写回执的子进程：只卡住兜底回执那一次写入。不管它在哪个进程里写，卡住的都是那个进程
    const r = await runSupervisor(st, 'receipt-hang', (files) => `
      import fs from 'node:fs';
      ${markFallback(files)}
      fs.writeFileSync = function (target, data, ...rest) {
        if (isFallback(data)) { mark(); const block = new Int32Array(new SharedArrayBuffer(4)); for (;;) Atomics.wait(block, 0, 0, 1000); }
        return write.call(this, target, data, ...rest);
      };
    `);
    assert.equal(r.mark, 'worker-gone', '兜底回执只能在工作进程确实退出之后才开始写');
    assert.ok(r.stuckPid && r.stuckPid !== r.supPid, `卡在写回执里的不得是监督进程自己 (${r.stuckPid})`);
    assert.equal(await waitPidsExit([r.stuckPid], 5000), true, `监督进程放弃等待时须结束卡住的写回执子进程，免得它之后迟到提交 (${r.stuckPid})`);
    assert.equal(await waitPidsExit([r.workerPid], 5000), true, `工作进程必须退出 (${r.workerPid})`);
    assert.equal(r.receipt.final, false, '兜底没写成时回执停在未定稿的占位');
  });

  await t.test('工作进程杀不掉：确认不了它已退出就不写兜底回执，免得覆盖它之后写下的定稿', async (st) => {
    // 预加载拦下对工作进程的所有强杀（POSIX 信号、child.kill、Windows taskkill），模拟杀不掉的工作进程
    const r = await runSupervisor(st, 'unkillable', (files) => `
      import cp from 'node:child_process';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      ${markFallback(files)}
      process.kill = (pid, sig) => (Math.abs(Number(pid)) === workerPid() ? true : realKill(pid, sig));
      const childKill = cp.ChildProcess.prototype.kill;
      cp.ChildProcess.prototype.kill = function (sig) { return this.pid === workerPid() ? true : childKill.call(this, sig); };
      const spawn = cp.spawn;
      cp.spawn = function (cmd, args, ...rest) {
        if (cmd === 'taskkill' && Array.isArray(args) && args.includes(String(workerPid()))) return spawn.call(this, process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
        return spawn.call(this, cmd, args, ...rest);
      };
      syncBuiltinESMExports();
      fs.writeFileSync = function (target, data, ...rest) {
        if (isFallback(data)) mark();
        return write.call(this, target, data, ...rest);
      };
    `);
    assert.equal(r.mark, null, `工作进程没确认退出前不得写兜底回执，实际写入时工作进程 ${r.mark}`);
    assert.equal(r.receipt.final, false, '没写兜底时回执停在未定稿的占位');
  });

  await t.test('工作进程已写好定稿、写兜底的子进程读回执时碰到一次 I/O 错误：读不准就不写，定稿保持不变', async (st) => {
    // 只在写兜底的子进程里注入（命令行没有脚本路径的是监督进程或它，监督进程不读回执）：它第一次读回执时抛一次 EIO
    const r = await runSupervisor(st, 'final-eio', (files) => `
      import fs from 'node:fs';
      import path from 'node:path';
      const read = fs.readFileSync, write = fs.writeFileSync;
      let failed = process.argv.length > 1;
      fs.readFileSync = function (p, ...rest) {
        if (!failed && typeof p === 'string' && path.basename(p) === 'usage.json') {
          failed = true;
          write(${JSON.stringify(`${files.mark}.eio`)}, String(process.pid));
          throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
        }
        return read.call(this, p, ...rest);
      };
    `, "writeUsageReceipt({ command: 'beiming/api/cli.mjs serve', final: true, cost: { gpuSeconds: 1.5, renderedFrames: 6 } }, { file: RECEIPT });");
    assert.ok(existsSync(`${r.files.mark}.eio`), '写兜底的子进程应当读过回执并碰到注入的 I/O 错误');
    assert.equal(r.receipt.final, true, `已写好的定稿不得被兜底覆盖：${JSON.stringify(r.receipt)}`);
    assert.deepEqual(r.receipt.cost, { gpuSeconds: 1.5, renderedFrames: 6 });
    assert.equal(r.receipt.costGap, undefined);
  });
});

test('22) 工作进程装关停守卫之前 IPC 就已断开：补上错过的断开，走完停机写定稿回执并退出，不留孤儿', { timeout: 120000 }, async (t) => {
  // 预加载模块只扣住工作进程：停在启动入口之前，IPC 断开后才放行，断开事件就发生在关停守卫装上之前
  const holdWorker = (dir, workerPidFile) => {
    const holdFile = join(dir, 'hold.mjs');
    writeFileSync(holdFile, `
      import { renameSync, writeFileSync } from 'node:fs';
      if (process.argv.includes('--internal-worker')) {
        writeFileSync(${JSON.stringify(`${workerPidFile}.tmp`)}, String(process.pid));
        renameSync(${JSON.stringify(`${workerPidFile}.tmp`)}, ${JSON.stringify(workerPidFile)});
        await new Promise((resolve) => process.once('disconnect', resolve));
      }
    `);
    return holdFile;
  };
  const waitFile = async (file, proc, err) => {
    const until = performance.now() + 30000;
    while (!existsSync(file) && proc.exitCode === null && performance.now() < until) await new Promise((r) => setTimeout(r, 40));
    assert.ok(existsSync(file), `工作进程没有启动 err=${err()}`);
    return Number(readFileSync(file, 'utf8'));
  };
  const completeReceipt = (rc) => {
    assert.equal(rc.final, true, `工作进程须走完停机流程写定稿回执：${JSON.stringify(rc)}`);
    assert.ok(rc.cost && !rc.costGap, `应是关闭完成后的完整回执：${JSON.stringify(rc)}`);
  };

  const cleanup = (st, dir, procs) => st.after(() => {
    for (const p of procs()) { try { process.kill(p, 'SIGKILL'); } catch { /* ignore */ } }
    rmSync(dir, { recursive: true, force: true });
  });

  await t.test('启动期间父进程主动断开 IPC（两平台）：工作进程按停机退出码 143 退出', async (st) => {
    const dir = mkdtempSync(join(tmpdir(), 'beiming-api-early-disconnect-'));
    let worker = null;
    cleanup(st, dir, () => (worker && worker.exitCode === null && worker.signalCode === null ? [worker.pid] : []));
    const receiptFile = join(dir, 'usage.json'), workerPidFile = join(dir, 'worker.pid');
    const env = { ...withPreload(holdWorker(dir, workerPidFile)), BEIMING_USAGE_RECEIPT: receiptFile };
    worker = spawn(process.execPath, [CLI, 'serve', '--data-dir', join(dir, 'data'), '--port', '0', '--stop-timeout', '20000', '--internal-worker'], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let err = '';
    worker.stderr.on('data', (d) => { err += d; });
    await waitFile(workerPidFile, worker, () => err);
    const exited = new Promise((resolve) => worker.once('exit', (code, signal) => resolve({ code, signal })));
    worker.disconnect();
    // 只在出错时用到的上限：工作进程没补上断开时会一直跑
    const res = await Promise.race([exited, new Promise((r) => { setTimeout(() => r(null), 45000).unref(); })]);
    assert.ok(res, `IPC 在装守卫前断开后工作进程必须自行停机退出，不得一直运行 err=${err}`);
    assert.deepEqual(res, { code: 143, signal: null }, `err=${err}`);
    completeReceipt(JSON.parse(readFileSync(receiptFile, 'utf8')));
  });

  // Windows 上监督进程派生的工作进程在它的作业对象里，监督进程一结束工作进程就被系统一并结束
  await t.test('启动期间监督进程被 SIGKILL（POSIX）：工作进程不变成孤儿', { skip: !POSIX ? 'Windows 上工作进程随监督进程一起被系统结束' : false }, async (st) => {
    const dir = mkdtempSync(join(tmpdir(), 'beiming-api-startup-orphan-'));
    let sup = null, workerPid = null;
    cleanup(st, dir, () => [sup?.pid, workerPid].filter(Boolean));
    const receiptFile = join(dir, 'usage.json'), workerPidFile = join(dir, 'worker.pid');
    const env = { ...withPreload(holdWorker(dir, workerPidFile)), BEIMING_USAGE_RECEIPT: receiptFile };
    sup = spawn(process.execPath, [CLI, 'serve', '--data-dir', join(dir, 'data'), '--port', '0', '--stop-timeout', '20000'], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    sup.stderr.on('data', (d) => { err += d; });
    workerPid = await waitFile(workerPidFile, sup, () => err);
    const supExited = new Promise((resolve) => sup.once('exit', resolve));
    process.kill(sup.pid, 'SIGKILL');
    await supExited;
    assert.equal(await waitPidsExit([workerPid], 45000), true, `监督进程在启动期间被杀后工作进程必须自行停机退出，不得变成孤儿 (${workerPid})`);
    completeReceipt(JSON.parse(readFileSync(receiptFile, 'utf8')));
  });
});

test('23) 看门狗孤儿分支到点强杀也走原子交接：主线程恰在这一刻接手收尾时不杀；无人接手时照常强杀', () => {
  const run = (onSupervisorCheck) => {
    const sab = new SharedArrayBuffer(16);
    const ctrl = new Int32Array(sab, 0, 2), dl = new BigInt64Array(sab, 8, 1);
    let kills = 0;
    watchdogLoop({
      ctrl, dl, now: () => 0n, supervisorPid: 4242, graceNs: 0n,
      supAlive: () => { onSupervisorCheck?.(ctrl, dl); return false; },
      killTrees: () => { kills += 1; },
      wait: (seen) => { if (seen === 3) Atomics.store(ctrl, 0, 2); }, // 主线程写完回执交还看门狗
    });
    return { kills, state: Atomics.load(ctrl, 0) };
  };
  // 监督进程已死、孤儿宽限到点的同一刻，主线程进入收尾：时限延后，状态从待命换成收尾中
  const raced = run((ctrl, dl) => { Atomics.store(dl, 0, 1_000_000_000n); Atomics.store(ctrl, 0, 3); });
  assert.deepEqual(raced, { kills: 0, state: 2 }, '主线程已接手收尾时孤儿分支不得强杀');
  assert.deepEqual(run(null), { kills: 1, state: 4 }, '无人接手时孤儿到点由看门狗接管强杀');
});

test('24) 看门狗接管强杀后主线程交还它：不终止看门狗线程、不改状态、原地等它杀完；没接管时照常停掉', () => {
  const WAIT_MS = 300;
  const sab = new SharedArrayBuffer(16);
  const ctrl = new Int32Array(sab, 0, 2), dl = new BigInt64Array(sab, 8, 1);
  let terminated = 0, during = null;
  const control = watchdogControl(sab, { terminate() { terminated += 1; return Promise.resolve(); } });
  control.arm(1n); // 截止早已过去
  watchdogLoop({
    ctrl, dl, now: () => 2n, supervisorPid: 0, graceNs: 0n, supAlive: () => true,
    wait: () => assert.fail('截止已过，看门狗不应再等'),
    killTrees: () => {
      // 看门狗清理进程树的中途，主线程写完回执来交还看门狗
      const t0 = performance.now();
      const stopped = control.release(WAIT_MS);
      during = { stopped, terminated, state: Atomics.load(ctrl, 0), waited: performance.now() - t0 };
    },
  });
  assert.equal(during?.terminated, 0, '不得终止正在清理进程树的看门狗线程');
  assert.equal(during.state, 4, '不得改掉看门狗已接管强杀的状态');
  assert.equal(during.stopped, false);
  assert.ok(during.waited >= WAIT_MS / 2, `主线程应原地等看门狗杀完，实测只等了 ${during.waited.toFixed(1)}ms`);

  const sab2 = new SharedArrayBuffer(16);
  let terminated2 = 0;
  const idle = watchdogControl(sab2, { terminate() { terminated2 += 1; return Promise.resolve(); } });
  idle.finalizing(FINALIZE_BUDGET_MS);
  assert.equal(idle.release(WAIT_MS), true);
  assert.equal(terminated2, 1, '没接管强杀时交还即停掉看门狗线程');
  assert.equal(Atomics.load(new Int32Array(sab2, 0, 2), 0), 2);
});
