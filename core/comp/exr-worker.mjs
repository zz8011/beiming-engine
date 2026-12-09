// PERF-03：按需 EXR 落盘走 worker_threads，主线程只负责出帧。
// 主出片链路（delivery.exr 不为 true）根本不调用这里：帧直接流进长驻 FFmpeg 的 stdin。
// 这里的 worker 只做「编码 + 写文件」这一件事，写完把字节数与耗时回传。
// 每个 worker 有自己的在飞表：一个线程出错只结掉它自己的 promise，别的线程照常干活；
// 线程异常退出与 close() 都会把在飞的 promise 全部结掉，绝不永挂。
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { badArgument } from './errors.mjs';
import { writeExr } from './exr.mjs';
import { publishBytes } from './atomic-file.mjs';

const SELF = fileURLToPath(import.meta.url);

if (!isMainThread && parentPort && workerData?.beimingExrWorker === true) {
  parentPort.on('message', ({ id, path, spec }) => {
    try {
      const started = process.hrtime.bigint();
      const bytes = writeExr(spec);
      publishBytes(path, bytes);
      parentPort.postMessage({ id, ok: true, bytes: bytes.length, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    } catch (e) {
      parentPort.postMessage({ id, ok: false, message: e?.message ?? String(e), ...(typeof e?.code === 'string' && e.code ? { code: e.code } : {}) });
    }
  });
}

/**
 * 起一组 EXR 块写线程。返回 { write(path, spec), close() }。
 * write 返回 Promise<{ bytes, ms }>；spec 是 writeExr 的参数（{ width, height, channels, compression }）。
 * 通道数据会被结构化克隆进 worker（一次拷贝），主线程不阻塞。
 * 空闲线程 unref，不吊住进程退出；有在飞任务时临时 ref，写完再 unref。
 */
export function createExrWriter(options = {}) {
  const workers = typeof options === 'number' ? options : options.workers ?? 1;
  if (!Number.isSafeInteger(workers) || workers <= 0) throw badArgument(`EXR 写线程数必须是正整数，给的是 ${workers}`);
  let nextId = 1;
  let cursor = 0;
  let closePromise;

  const slots = [];
  function startSlot() {
    const slot = { worker: null, pending: new Map(), dead: null };
    const settleAll = (err) => {
      slot.dead ??= err;
      const entries = [...slot.pending.values()];
      slot.pending.clear();
      for (const entry of entries) entry.reject(err);
    };
    const worker = new Worker(SELF, { execArgv: [], workerData: { beimingExrWorker: true } });
    slot.worker = worker;
    slots.push(slot);
    worker.on('message', (msg) => {
      const entry = slot.pending.get(msg.id);
      if (!entry) return;
      slot.pending.delete(msg.id);
      if (slot.pending.size === 0) worker.unref();
      if (msg.ok) entry.resolve({ bytes: msg.bytes, ms: msg.ms });
      else entry.reject(Object.assign(new Error(`EXR 写出失败：${msg.message}`), typeof msg.code === 'string' && msg.code ? { code: msg.code } : {}));
    });
    worker.on('error', (e) => settleAll(e));
    worker.on('exit', (code) => settleAll(badArgument(`EXR 写线程意外退出（exit=${code}）`)));
    worker.unref();
  }
  try {
    for (let index = 0; index < workers; index++) startSlot();
  } catch (error) {
    for (const slot of slots) void slot.worker.terminate();
    throw error;
  }

  return {
    // 只读暴露线程表，给单测做「杀掉一个线程」的变异注入
    workers: slots.map((s) => s.worker),
    write(path, spec) {
      if (closePromise) throw badArgument('EXR 写线程已关闭');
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
      try {
        const transfer = [];
        const channels = Object.fromEntries(Object.entries(spec.channels ?? {}).map(([name, plane]) => {
          if (ArrayBuffer.isView(plane) && (plane.buffer instanceof SharedArrayBuffer || plane.byteLength !== plane.buffer.byteLength)) {
            const snapshot = new plane.constructor(plane);
            transfer.push(snapshot.buffer);
            return [name, snapshot];
          }
          return [name, plane];
        }));
        slot.worker.postMessage({ id, path, spec: { ...spec, channels } }, transfer);
      } catch (error) {
        slot.pending.delete(id);
        if (slot.pending.size === 0) slot.worker.unref();
        entry.reject(error);
      }
      return promise;
    },
    close() {
      closePromise ??= Promise.allSettled(slots.flatMap((s) => [...s.pending.values()].map((e) => e.promise)))
        .then(() => Promise.all(slots.map((s) => s.worker.terminate()))).then(() => undefined);
      return closePromise;
    },
  };
}

/** 同步写一份 EXR 文件（不想要线程时的直路），同样是原子发布 */
export function writeExrFile(path, spec) {
  const bytes = writeExr(spec);
  publishBytes(path, bytes);
  return bytes.length;
}
