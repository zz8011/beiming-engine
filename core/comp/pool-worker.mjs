// core/comp/pool.mjs 的持久工作线程：常驻 Atomics.wait，零每帧创建开销。
// 直接绑定共享 WebAssembly.Memory（SharedArrayBuffer），通过动态原子窃取分块（work-stealing）
// 并行跑 WASM SIMD128 内核，天然免疫单核降频或宿主机背景负载造成的长尾木桶效应。
import { parentPort, workerData } from 'node:worker_threads';
import { instantiateSimd } from './simd-wasm.mjs';

// 与 pool.mjs 严格一致的控制块槽位布局（热原子槽按 64 字节缓存行隔离，避免伪共享）
const CTRL = {
  EPOCH: 0,
  OP: 1,
  ACTIVE_WORKERS: 2,
  TOTAL_CHUNKS: 3,
  COUNT: 4,
  P0: 5,
  P1: 6,
  P2: 7,
  P3: 8,
  P4: 9,
  P5: 10,
  F0: 11,
  F1: 12,
  F2: 13,
  DONE_COUNT: 16,
  ERR_PIXEL: 32,
  READY_COUNT: 48,
  NEXT_CHUNK: 56,
  FAILED: 64,
  RUNNING: 65,
};

const OP = {
  SHUTDOWN: -1,
  LUT1D_F32: 1,
  LUT1D_U8: 2,
  ALPHA_OVER_F32: 3,
  ALPHA_OVER_SRGB8: 4,
  ENCODE_SRGB8: 5,
  DEINTERLEAVE_F32: 6,
  DEINTERLEAVE3_F32: 7,
  DEINTERLEAVE4_F32: 8,
};

const { memory, module: wasmModule, ctrlBuffer, workerId, lutSrgb8Off, invScaleOff } = workerData;
const ctrl = new Int32Array(ctrlBuffer);
const ctrlF32 = new Float32Array(ctrlBuffer);

/** 失败上报：只写独立的 FAILED 槽（绝不碰 READY_COUNT / DONE_COUNT），唤醒主线程后立即报错误 */
function reportFailure(err) {
  Atomics.store(ctrl, CTRL.FAILED, 1);
  Atomics.notify(ctrl, CTRL.READY_COUNT);
  Atomics.notify(ctrl, CTRL.DONE_COUNT);
  parentPort?.postMessage({ type: 'pool-worker-error', workerId, message: err?.message ?? String(err) });
}

process.once('uncaughtExceptionMonitor', reportFailure);
process.once('unhandledRejection', (error) => { reportFailure(error); process.exit(1); });
process.once('exit', () => {
  if (Atomics.load(ctrl, CTRL.OP) !== OP.SHUTDOWN) reportFailure(new Error('CompPool 工作线程退出'));
});

// 直接复用主线程编译好的 WebAssembly.Module，全线程池共享 V8 TurboFan 机器码缓存
let wasm = null;
try {
  wasm = wasmModule
    ? new WebAssembly.Instance(wasmModule, { env: { mem: memory } }).exports
    : instantiateSimd(memory, { shared: true });
  if (!wasm) throw new Error('当前运行时不支持 WebAssembly SIMD128 共享内存内核');
} catch (err) {
  reportFailure(err);
}

function atomicMin(arr, index, value) {
  let cur = Atomics.load(arr, index);
  while (value < cur) {
    const prev = Atomics.compareExchange(arr, index, cur, value);
    if (prev === cur) return;
    cur = prev;
  }
}

/** 计算第 chunkIdx 块 [start, end)：内边界按 16 元素（64 字节 = 1 缓存行）对齐 */
function chunkBounds(totalCount, totalChunks, chunkIdx) {
  const rawStart = Math.floor((totalCount * chunkIdx) / totalChunks);
  const rawEnd = Math.floor((totalCount * (chunkIdx + 1)) / totalChunks);
  const start = chunkIdx === 0 ? 0 : (rawStart & ~15);
  const end = chunkIdx === totalChunks - 1 ? totalCount : (rawEnd & ~15);
  return [start, end];
}

function executeChunk(op, totalCount, totalChunks, chunkIdx) {
  const [start, end] = chunkBounds(totalCount, totalChunks, chunkIdx);
  const n = end - start;
  if (n <= 0 || !wasm) return -1;

  // 若更靠前的像素已命中非有限值，提前退出避免无谓计算（仍保证返回全局最小下标）
  if (op === OP.ALPHA_OVER_F32 || op === OP.ALPHA_OVER_SRGB8 || op === OP.ENCODE_SRGB8) {
    if (start >= Atomics.load(ctrl, CTRL.ERR_PIXEL)) return -1;
  }

  const p0 = ctrl[CTRL.P0];
  const p1 = ctrl[CTRL.P1];
  const p2 = ctrl[CTRL.P2];
  const p3 = ctrl[CTRL.P3];
  const p4 = ctrl[CTRL.P4];

  switch (op) {
    case OP.LUT1D_F32:
      wasm.lut1d_f32(p0 + (start << 2), p1, p2 + (start << 2), n, ctrlF32[CTRL.F0], ctrlF32[CTRL.F1], ctrlF32[CTRL.F2]);
      return -1;
    case OP.LUT1D_U8:
      wasm.lut1d_u8(p0 + (start << 2), p1, p2 + start, n, ctrlF32[CTRL.F0], ctrlF32[CTRL.F1], ctrlF32[CTRL.F2]);
      return -1;
    case OP.ALPHA_OVER_F32: {
      const err = wasm.alpha_over_f32(p0 + (start << 4), p1 + (start << 4), p2 + (start << 4), n);
      return err >= 0 ? start + err : -1;
    }
    case OP.ALPHA_OVER_SRGB8: {
      const err = wasm.alpha_over_srgb8(p0 + (start << 4), p1 + (start << 4), p2 + (start << 2), lutSrgb8Off, invScaleOff, n);
      return err >= 0 ? start + err : -1;
    }
    case OP.ENCODE_SRGB8: {
      const err = wasm.encode_srgb8(p0 + (start << 4), p1 + (start << 2), lutSrgb8Off, invScaleOff, n);
      return err >= 0 ? start + err : -1;
    }
    case OP.DEINTERLEAVE_F32:
      wasm.deinterleave_f32(p0 + start * p2 * 4, p1 + (start << 2), n, p2, p3);
      return -1;
    case OP.DEINTERLEAVE3_F32:
      wasm.deinterleave3_f32(p0 + start * 12, p1 + (start << 2), p2 + (start << 2), p3 + (start << 2), n);
      return -1;
    case OP.DEINTERLEAVE4_F32:
      wasm.deinterleave4_f32(p0 + (start << 4), p1 + (start << 2), p2 + (start << 2), p3 + (start << 2), p4 + (start << 2), n);
      return -1;
    default:
      return -1;
  }
}

// 必须在通知 READY_COUNT 前固定初始世代为 0，防止主线程首轮派发抢先递增 EPOCH 导致漏唤醒
let lastEpoch = 0;

// 通知主线程：本工作线程已就绪（初始化失败时只等主线程收 FAILED 后关机）
Atomics.add(ctrl, CTRL.READY_COUNT, 1);
Atomics.notify(ctrl, CTRL.READY_COUNT);

while (wasm) {
  Atomics.wait(ctrl, CTRL.EPOCH, lastEpoch);
  const epoch = Atomics.load(ctrl, CTRL.EPOCH);
  if (epoch === lastEpoch) continue;
  lastEpoch = epoch;

  const op = Atomics.load(ctrl, CTRL.OP);
  if (op === OP.SHUTDOWN) break;
  if (Atomics.load(ctrl, CTRL.FAILED) !== 0) break;

  const activeWorkers = Atomics.load(ctrl, CTRL.ACTIVE_WORKERS);
  if (workerId <= activeWorkers) {
    const totalCount = Atomics.load(ctrl, CTRL.COUNT);
    const totalChunks = Atomics.load(ctrl, CTRL.TOTAL_CHUNKS);
    let failed = false;
    Atomics.add(ctrl, CTRL.RUNNING, 1);
    try {
      while (Atomics.load(ctrl, CTRL.FAILED) === 0) {
        const chunkIdx = Atomics.add(ctrl, CTRL.NEXT_CHUNK, 1);
        if (chunkIdx >= totalChunks) break;
        const errIdx = executeChunk(op, totalCount, totalChunks, chunkIdx);
        if (errIdx >= 0) atomicMin(ctrl, CTRL.ERR_PIXEL, errIdx);
      }
    } catch (err) {
      failed = true;
      reportFailure(err);
    } finally {
      if (Atomics.sub(ctrl, CTRL.RUNNING, 1) === 1 && Atomics.load(ctrl, CTRL.FAILED)) {
        Atomics.notify(ctrl, CTRL.RUNNING);
      }
    }
    if (failed || Atomics.load(ctrl, CTRL.FAILED) || Atomics.load(ctrl, CTRL.EPOCH) !== epoch) break;

    const finished = Atomics.add(ctrl, CTRL.DONE_COUNT, 1) + 1;
    if (finished === activeWorkers) {
      Atomics.notify(ctrl, CTRL.DONE_COUNT, 1);
    }
  }
}
