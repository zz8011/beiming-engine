// PERF-03：按需 EXR 落盘走 worker_threads，主线程只负责出帧。
// 主出片链路（delivery.exr 不为 true）根本不调用这里：帧直接流进长驻 FFmpeg 的 stdin。
// 这里的 worker 只做「编码 + 写文件」这一件事，写完把字节数与耗时回传。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { badArgument } from './errors.mjs';
import { writeExr } from './exr.mjs';

const SELF = fileURLToPath(import.meta.url);

if (!isMainThread && parentPort) {
  parentPort.on('message', ({ id, path, spec }) => {
    try {
      const started = process.hrtime.bigint();
      const bytes = writeExr(spec);
      writeFileSync(path, bytes);
      parentPort.postMessage({ id, ok: true, bytes: bytes.length, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    } catch (e) {
      parentPort.postMessage({ id, ok: false, message: e?.message ?? String(e) });
    }
  });
}

/**
 * 起一个 EXR 块写线程。返回 { write(path, spec), close() }。
 * write 返回 Promise<{ bytes, ms }>；spec 是 writeExr 的参数（{ width, height, channels, compression }）。
 * 通道数据会被结构化克隆进 worker（一次拷贝），主线程不阻塞。
 */
export function createExrWriter({ workers = 1 } = {}) {
  if (!Number.isSafeInteger(workers) || workers <= 0) throw badArgument(`EXR 写线程数必须是正整数，给的是 ${workers}`);
  const pool = Array.from({ length: workers }, () => new Worker(SELF));
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  for (const worker of pool) {
    worker.on('message', (msg) => {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve({ bytes: msg.bytes, ms: msg.ms });
      else entry.reject(new Error(`EXR 写出失败：${msg.message}`));
    });
    worker.on('error', (e) => {
      for (const entry of pending.values()) entry.reject(e);
      pending.clear();
    });
  }
  return {
    write(path, spec) {
      if (closed) throw badArgument('EXR 写线程已关闭');
      const id = nextId++;
      const worker = pool[id % pool.length];
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ id, path, spec });
      });
    },
    async close() {
      closed = true;
      await Promise.all(pool.map((worker) => worker.terminate()));
    },
  };
}

/** 同步写一份 EXR 文件（不想要线程时的直路） */
export function writeExrFile(path, spec) {
  const bytes = writeExr(spec);
  writeFileSync(path, bytes);
  return bytes.length;
}
