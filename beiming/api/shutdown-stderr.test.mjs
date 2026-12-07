// 北冥 API · 收尾日志写 stderr 的断管 / 已结束流回归（EXP-PR10-P2-3）。
// 脱离 attachStdioGuard 直接调用 writeUsageReceipt / killManagedProcessTrees 时，
// report() 写 process.stderr 不得因断管（EPIPE / ERR_STREAM_WRITE_AFTER_END / EBADF）抛出未捕获异常。
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHUTDOWN_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'shutdown.mjs')).href;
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
