// PERF-03：按需 EXR 落盘走 worker_threads，主线程只负责出帧。
// 主出片链路（delivery.exr 不为 true）根本不调用这里：帧直接流进长驻 FFmpeg 的 stdin。
// 这里的 worker 只做「编码 + 写文件」这一件事，写完把字节数与耗时回传。
// 每个 worker 有自己的在飞表：一个线程出错只结掉它自己的 promise，别的线程照常干活；
// 线程异常退出与 close() 都会把在飞的 promise 全部结掉，绝不永挂。
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { badArgument } from './errors.mjs';
import { writeExr } from './exr.mjs';

const SELF = fileURLToPath(import.meta.url);

/** 随机后缀 + open('wx') + rename 原子发布：半截文件绝不出现在目标路径上 */
function publishBytes(path, bytes) {
  const tmp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, 'wx');
    try { writeSync(fd, bytes); } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

if (!isMainThread && parentPort) {
  parentPort.on('message', ({ id, path, spec }) => {
    try {
      const started = process.hrtime.bigint();
      const bytes = writeExr(spec);
      publishBytes(path, bytes);
      parentPort.postMessage({ id, ok: true, bytes: bytes.length, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    } catch (e) {
      parentPort.postMessage({ id, ok: false, message: e?.message ?? String(e) });
    }
  });
}

/**
 * 起一组 EXR 块写线程。返回 { write(path, spec), close() }。
 * write 返回 Promise<{ bytes, ms }>；spec 是 writeExr 的参数（{ width, height, channels, compression }）。
 * 通道数据会被结构化克隆进 worker（一次拷贝），主线程不阻塞。
 * 空闲线程 unref，不吊住进程退出；有在飞任务时临时 ref，写完再 unref。
 */
export function createExrWriter({ workers = 1 } = {}) {
  if (!Number.isSafeInteger(workers) || workers <= 0) throw badArgument(`EXR 写线程数必须是正整数，给的是 ${workers}`);
  let nextId = 1;
  let cursor = 0;
  let closed = false;

  const slots = Array.from({ length: workers }, () => {
    const slot = { worker: null, pending: new Map(), dead: null };
    const settleAll = (err) => {
      slot.dead ??= err;
      const entries = [...slot.pending.values()];
      slot.pending.clear();
      for (const entry of entries) entry.reject(err);
    };
    const worker = new Worker(SELF);
    slot.worker = worker;
    worker.unref();
    worker.on('message', (msg) => {
      const entry = slot.pending.get(msg.id);
      if (!entry) return;
      slot.pending.delete(msg.id);
      if (slot.pending.size === 0) worker.unref();
      if (msg.ok) entry.resolve({ bytes: msg.bytes, ms: msg.ms });
      else entry.reject(new Error(`EXR 写出失败：${msg.message}`));
    });
    worker.on('error', (e) => settleAll(e));
    worker.on('exit', (code) => settleAll(badArgument(`EXR 写线程意外退出（exit=${code}）`)));
    return slot;
  });

  return {
    // 只读暴露线程表，给单测做「杀掉一个线程」的变异注入
    workers: slots.map((s) => s.worker),
    write(path, spec) {
      if (closed) throw badArgument('EXR 写线程已关闭');
      // 跳过已死的线程：一个线程出错不影响其他线程继续干活
      let slot = null;
      for (let k = 0; k < slots.length; k++) {
        const cand = slots[(cursor + k) % slots.length];
        if (!cand.dead) { slot = cand; cursor = (cursor + k + 1) % slots.length; break; }
      }
      if (!slot) throw slots[0].dead;
      const id = nextId++;
      let entry;
      const promise = new Promise((resolve, reject) => { entry = { resolve, reject }; });
      entry.promise = promise;
      slot.pending.set(id, entry);
      slot.worker.ref();
      slot.worker.postMessage({ id, path, spec });
      return promise;
    },
    async close() {
      if (closed) return;
      closed = true;
      // 先让在飞的写完或失败，再收线程；terminate 触发的 exit 也会兜底结掉残余
      await Promise.allSettled(slots.flatMap((s) => [...s.pending.values()].map((e) => e.promise)));
      await Promise.all(slots.map((s) => s.worker.terminate()));
    },
  };
}

/** 同步写一份 EXR 文件（不想要线程时的直路），同样是原子发布 */
export function writeExrFile(path, spec) {
  const bytes = writeExr(spec);
  publishBytes(path, bytes);
  return bytes.length;
}