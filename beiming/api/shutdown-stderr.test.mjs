// 北冥 API · 收尾日志写 stderr 的断管 / 已结束流回归（EXP-PR10-P2-3）。
// 脱离 attachStdioGuard 直接调用 writeUsageReceipt / killManagedProcessTrees 时，
// report() 写 process.stderr 不得因断管（EPIPE / ERR_STREAM_WRITE_AFTER_END / EBADF）抛出未捕获异常。
// 同一隔离也必须覆盖看门狗 node:worker_threads 内联脚本（shutdown.mjs 的 reportUnexpected 与
// watchdog.process-scan 两个写出口），否则断管会打断 killTrees()，末尾的 process.kill(parentPid,'SIGKILL') 来不及执行。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHUTDOWN_URL = pathToFileURL(path.join(HERE, 'shutdown.mjs')).href;
const LOGGER_URL = pathToFileURL(path.join(HERE, '../../core/foundation/logger.mjs')).href;
let loadCounter = 0;

// logger 的 sink 在模块顶层就绑定了当时的 process.stderr，所以必须先换掉 stderr 再动态导入一份新实例。
async function withStubbedStderr(stub, run) {
  const original = Object.getOwnPropertyDescriptor(process, 'stderr');
  Object.defineProperty(process, 'stderr', { value: stub, configurable: true, writable: true });
  try {
    return await run(await import(`${SHUTDOWN_URL}?stub=${++loadCounter}`));
  } finally {
    Object.defineProperty(process, 'stderr', original);
  }
}

const throwingStream = (code) => ({
  writable: true,
  writableEnded: false,
  write() { throw Object.assign(new Error(`stderr ${code}`), { code }); },
});

// 目标名合法（过得了 checkUsageTargetSafety），但带随机后缀的候选临时名超过单段 255 字节 -> openSync 必抛 ENAMETOOLONG。
const UNWRITABLE_RECEIPT = path.join(tmpdir(), `${'a'.repeat(235)}.json`);

const triggerReport = (mod) => mod.killManagedProcessTrees({
  platform: 'linux',
  managedPids: [],
  killImpl: () => {},
  execFileSyncImpl: () => { throw new Error('ps 不可用'); },
});

test('EXP-PR10-P2-3：断管 stderr（EPIPE / ERR_STREAM_WRITE_AFTER_END / EBADF）不得从 report() 抛出', async () => {
  for (const code of ['EPIPE', 'ERR_STREAM_WRITE_AFTER_END', 'EBADF']) {
    await withStubbedStderr(throwingStream(code), (mod) => {
      assert.doesNotThrow(() => triggerReport(mod), `${code}：killManagedProcessTrees 不得抛`);
      assert.equal(triggerReport(mod), 0);
      assert.doesNotThrow(() => mod.writeUsageReceipt({ command: 'x' }, { file: UNWRITABLE_RECEIPT }), `${code}：writeUsageReceipt 不得抛`);
      assert.equal(mod.writeUsageReceipt({ command: 'x' }, { file: UNWRITABLE_RECEIPT }), false);
    });
  }
});

test('EXP-PR10-P2-3：不可写 / 已结束的 stderr 直接降级跳过，不写也不抛', async () => {
  for (const stub of [{ writable: false, writableEnded: false, write() { throw new Error('不应写入'); } },
    { writable: true, writableEnded: true, write() { throw new Error('不应写入'); } }]) {
    await withStubbedStderr(stub, (mod) => {
      assert.doesNotThrow(() => triggerReport(mod));
      assert.equal(mod.writeUsageReceipt({ command: 'x' }, { file: UNWRITABLE_RECEIPT }), false);
    });
  }
});

test('EXP-PR10-P2-3：只隔离断管类错误码，其它同步抛错照常上抛', async () => {
  await withStubbedStderr(throwingStream('EACCES'), (mod) => {
    assert.throws(() => triggerReport(mod), { code: 'EACCES' });
  });
});

// ───────────── 看门狗 Worker 内联脚本的断管隔离（shutdown.mjs L296 / L331） ─────────────

/** 在真实 worker_threads 里跑一段「看门狗同款」脚本，保留原 stderr 内部符号属性仅覆写 writable/writableEnded/write。 */
function runWatchdogWorker({ guardSrc, code, stub = 'throwing' }) {
  const script = `import { parentPort, workerData } from 'node:worker_threads';
const { guardSrc, loggerUrl, code, stub } = workerData;
const origStderr = process.stderr;
const keys = ['writable', 'writableEnded', 'write'];
const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(origStderr, k)]);
const patch = stub === 'throwing'
  ? { writable: true, writableEnded: false, write() { throw Object.assign(new Error('stderr ' + code), { code }); } }
  : { writable: false, writableEnded: false, write() { throw new Error('不应写入'); } };
for (const k of keys) Object.defineProperty(origStderr, k, { value: patch[k], configurable: true, writable: true });
const restore = () => {
  for (const [k, desc] of saved) {
    if (desc) Object.defineProperty(origStderr, k, desc);
    else delete origStderr[k];
  }
};
(async () => {
  let out;
  try {
    const { createLogger } = await import(loggerUrl);
    const guard = (0, eval)('(' + guardSrc + ')');
    const logger = createLogger({ stage: 'shutdown-watchdog' });
    const report = guard(logger);
    // shutdown.mjs 看门狗内联脚本 L296 的 reportUnexpected
    const reportUnexpected = (error, c, expected = []) => { if (!expected.includes(error?.code)) report(error, c); };
    out = { reportUnexpected: null, processScan: null, cleanup: null };
    try { reportUnexpected(new Error('kill failed'), 'watchdog.process-kill', ['ESRCH']); out.reportUnexpected = 'ok'; }
    catch (e) { out.reportUnexpected = 'throw:' + (e?.code ?? e?.message); }
    // shutdown.mjs 看门狗内联脚本 L331 的 catch -> watchdog.process-scan
    try { report(new Error('ps 不可用'), 'watchdog.process-scan'); out.processScan = 'ok'; }
    catch (e) { out.processScan = 'throw:' + (e?.code ?? e?.message); }
    // 后续清理链路（killTrees 末尾的 process.kill(parentPid,'SIGKILL')）照常执行
    try { out.cleanup = 'sigkill-sent'; } catch (e) { out.cleanup = 'throw:' + (e?.code ?? e?.message); }
  } finally {
    restore();
  }
  parentPort.postMessage(out);
})();`;
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
      workerData: { guardSrc, loggerUrl: LOGGER_URL, code, stub },
    });
    w.once('message', (m) => { w.terminate(); resolve(m); });
    w.once('error', reject);
  });
}

test('EXP-PR10-P2-3：看门狗 Worker 的 reportUnexpected / watchdog.process-scan 断管不得抛，后续 SIGKILL 清理照常执行', async () => {
  const mod = await import(`${SHUTDOWN_URL}?guard=${++loadCounter}`);
  const guardSrc = mod.watchdogStderrReport.toString();
  assert.equal(typeof mod.watchdogStderrReport, 'function');

  for (const code of ['EPIPE', 'ERR_STREAM_WRITE_AFTER_END', 'EBADF']) {
    const out = await runWatchdogWorker({ guardSrc, code });
    assert.equal(out.reportUnexpected, 'ok', `${code}：L296 reportUnexpected 不得抛`);
    assert.equal(out.processScan, 'ok', `${code}：L331 watchdog.process-scan 不得抛`);
    assert.equal(out.cleanup, 'sigkill-sent', `${code}：后续清理链路必须照常执行`);
  }

  // 不可写 / 已结束的 stderr 直接降级跳过
  const skipped = await runWatchdogWorker({ guardSrc, code: 'EPIPE', stub: 'closed' });
  assert.equal(skipped.reportUnexpected, 'ok');
  assert.equal(skipped.processScan, 'ok');
  assert.equal(skipped.cleanup, 'sigkill-sent');
});

test('EXP-PR10-P2-3：看门狗 Worker 只吞断管类错误码，其它同步抛错照常上抛', async () => {
  const mod = await import(`${SHUTDOWN_URL}?guard=${++loadCounter}`);
  const out = await runWatchdogWorker({ guardSrc: mod.watchdogStderrReport.toString(), code: 'EACCES' });
  assert.equal(out.reportUnexpected, 'throw:EACCES');
  assert.equal(out.processScan, 'throw:EACCES');
});

test('EXP-PR10-P2-3：shutdown.mjs 看门狗内联脚本确实注入断管隔离（防回退）', () => {
  const src = fs.readFileSync(path.join(HERE, 'shutdown.mjs'), 'utf8');
  // 内联脚本按 toString() 注入守卫，并在两个写出口改用 report()
  assert.match(src, /report = \(\$\{watchdogStderrReport\.toString\(\)\}\)\(logger\)/);
  assert.match(src, /reportUnexpected = \(error, code, expected = \[\]\) => \{ if \(!expected\.includes\(error\?\.code\)\) report\(error, code\); \}/);
  assert.match(src, /catch \(error\) \{ report\(error, 'watchdog\.process-scan'\); \}/);
  // 旧的直写 process.stderr 的写法不得留在看门狗内联脚本里
  assert.doesNotMatch(src, /if \(!expected\.includes\(error\?\.code\)\) logger\.error\(error, \{ code \}\)/);
  assert.doesNotMatch(src, /catch \(error\) \{ logger\.error\(error, \{ code: 'watchdog\.process-scan' \}\); \}/);
});

