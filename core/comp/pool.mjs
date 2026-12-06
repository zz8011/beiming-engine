// PERF-01 / PERF-02 / PERF-05 持久 SharedArrayBuffer 切片线程池。
// 零每帧创建开销、Atomics.wait / Atomics.notify 同步唤醒（< 0.05ms）：
//   - 共享 WebAssembly.Memory（底层即 SharedArrayBuffer）在主线程与所有工作线程间零拷贝复用
//   - 主线程同步执行第 0 片，N-1 个持久工作线程并行执行第 1..N-1 片，按 64 字节缓存行对齐切分
//   - 所有工作线程均调用 .unref() 避免测试进程挂起，同时提供显式 close() / Symbol.dispose 彻底回收
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { badArgument } from './errors.mjs';
import { bakeSrgbLut } from './lut.mjs';
import { getInvA8ScaleTable, getSimdModule, syncLutBytes } from './simd-wasm.mjs';

export const DEFAULT_POOL_THREADS = Math.min(Math.max(1, availableParallelism()), 16);
export const DEFAULT_ARENA_BYTES = 256 * 1024 * 1024; // 256 MiB 虚拟地址空间（按需缺页提交物理内存）

const WORKER_URL = new URL('./pool-worker.mjs', import.meta.url);
const PAGE_BYTES = 65536;
const ALIGN_BYTES = 64;

// 共享 WebAssembly.Memory 前 64 KiB 静态查找表布局
const LUT_SRGB8_OFF = 0;      // 4097 bytes
const INV_SCALE_OFF = 4112;   // 1024 bytes (256 * f32)
const LUT1D_OFF = 8192;       // 56 KiB（容纳最多 14336 点 float32 LUT）
const ARENA_START = 65536;    // 64 KiB 起始，64 字节对齐

// 控制块槽位（与 pool-worker.mjs 严格同步）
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

export const POOL_OP = Object.freeze({
  SHUTDOWN: -1,
  LUT1D_F32: 1,
  LUT1D_U8: 2,
  ALPHA_OVER_F32: 3,
  ALPHA_OVER_SRGB8: 4,
  ENCODE_SRGB8: 5,
  DEINTERLEAVE_F32: 6,
  DEINTERLEAVE3_F32: 7,
  DEINTERLEAVE4_F32: 8,
});

const ERR_NONE = 0x7fffffff;
const MIN_PARALLEL_ITEMS = 4096;

function alignUp(n, align = ALIGN_BYTES) {
  return Math.ceil(n / align) * align;
}

function chunkBounds(totalCount, totalChunks, chunkIdx) {
  const rawStart = Math.floor((totalCount * chunkIdx) / totalChunks);
  const rawEnd = Math.floor((totalCount * (chunkIdx + 1)) / totalChunks);
  const start = chunkIdx === 0 ? 0 : (rawStart & ~15);
  const end = chunkIdx === totalChunks - 1 ? totalCount : (rawEnd & ~15);
  return [start, end];
}

function atomicMin(arr, index, value) {
  let cur = Atomics.load(arr, index);
  while (value < cur) {
    const prev = Atomics.compareExchange(arr, index, cur, value);
    if (prev === cur) return;
    cur = prev;
  }
}

export class CompPool {
  constructor({ threads = DEFAULT_POOL_THREADS, arenaBytes = DEFAULT_ARENA_BYTES, dispatchTimeoutMs = 30_000 } = {}) {
    if (!Number.isSafeInteger(threads) || threads < 1 || threads > 64) {
      throw badArgument(`线程池线程数必须是 [1, 64] 内的整数，给的是 ${threads}`);
    }
    if (!Number.isSafeInteger(arenaBytes) || arenaBytes < 256 * 1024) {
      throw badArgument(`共享内存区大小必须 >= 256 KiB，给的是 ${arenaBytes}`);
    }
    if (!Number.isFinite(dispatchTimeoutMs) || dispatchTimeoutMs <= 0) {
      throw badArgument(`dispatchTimeoutMs 必须是正数，给的是 ${dispatchTimeoutMs}`);
    }

    const pages = Math.ceil(arenaBytes / PAGE_BYTES);
    this.threads = threads;
    this.workerCount = threads - 1;
    this.arenaBytes = pages * PAGE_BYTES;
    this.dispatchTimeoutMs = dispatchTimeoutMs;
    this.memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    this.buffer = this.memory.buffer;
    this.u8 = new Uint8Array(this.buffer);
    this.f32 = new Float32Array(this.buffer);
    this.module = getSimdModule({ shared: true });
    this.wasm = this.module ? new WebAssembly.Instance(this.module, { env: { mem: this.memory } }).exports : null;
    if (!this.wasm) throw badArgument('当前运行时不支持 WebAssembly SIMD128 共享内存内核');

    // 预填静态查找表（sRGB8 4097B + 反预乘缩放表 1024B）
    const { table } = bakeSrgbLut();
    const srgb8 = Uint8Array.from(table, (v) => Math.round(255 * v));
    this.u8.set(srgb8, LUT_SRGB8_OFF);
    this.f32.set(getInvA8ScaleTable(), INV_SCALE_OFF >> 2);

    this.arenaPtr = ARENA_START;
    this.closed = false;
    this._workerError = null;
    this._lutCache = null;

    // FAILED 独占一条缓存行（槽 64 = 字节 256），与 READY_COUNT / DONE_COUNT 完全分离：
    // 失败信号绝不写进计数槽，避免与 Atomics.add(..., 1) 竞态互相清零。
    this.ctrlBuffer = new SharedArrayBuffer(320);
    this.ctrl = new Int32Array(this.ctrlBuffer);
    this.ctrlF32 = new Float32Array(this.ctrlBuffer);
    this.workers = [];
    this._ready = this.workerCount === 0;

    const startWorker = (id) => {
      const worker = new Worker(WORKER_URL, {
        // 绝不透传宿主 execArgv：--test / --max-old-space-size / --stack-trace-limit 等
        // 在 Worker 里是非法 flag，会直接抛 ERR_WORKER_INVALID_EXEC_ARGV。
        execArgv: [],
        workerData: {
          memory: this.memory,
          module: this.module,
          ctrlBuffer: this.ctrlBuffer,
          workerId: id,
          lutSrgb8Off: LUT_SRGB8_OFF,
          invScaleOff: INV_SCALE_OFF,
        },
      });
      this.workers.push(worker);
      const failWorker = (err) => {
        this._workerError ??= err;
        Atomics.store(this.ctrl, CTRL.FAILED, 1);
        Atomics.notify(this.ctrl, CTRL.READY_COUNT);
        Atomics.notify(this.ctrl, CTRL.DONE_COUNT);
        this._halt();
      };
      worker.on('message', (msg) => {
        if (msg?.type === 'pool-worker-error') failWorker(badArgument(`CompPool 工作线程 #${id} 执行失败：${msg.message}`));
      });
      worker.on('error', (err) => failWorker(err));
      worker.on('exit', (code) => {
        if (!this.closed) failWorker(badArgument(`CompPool 工作线程 #${id} 意外退出（exit=${code}）`));
      });
      // 允许事件循环在调用方未显式 close 时也能正常退出，避免测试进程挂起
      worker.unref();
    };
    try {
      for (let id = 1; id <= this.workerCount; id++) startWorker(id);
    } catch (error) {
      this._halt();
      throw error;
    }
  }

  /** 立刻停机并回收工作线程（幂等；失败路径与显式 close 共用） */
  _halt() {
    if (this.closed) return;
    this.closed = true;
    if (Atomics.load(this.ctrl, CTRL.FAILED)) {
      const deadline = performance.now() + Math.min(100, this.dispatchTimeoutMs);
      let running;
      while ((running = Atomics.load(this.ctrl, CTRL.RUNNING)) > 0) {
        const left = deadline - performance.now();
        if (left <= 0) break;
        Atomics.wait(this.ctrl, CTRL.RUNNING, running, left);
      }
    }
    for (const w of this.workers) void w.terminate();
    this.workers.length = 0;
  }

  /** 失败优先：只要工作线程报过错就立即关闭并抛出，绝不覆写失败状态、绝不挂满超时 */
  _failFast() {
    if (this._workerError || Atomics.load(this.ctrl, CTRL.FAILED) !== 0) {
      const err = this._workerError ?? badArgument('CompPool 工作线程异常退出');
      this._halt();
      throw err;
    }
  }

  /** 同步等待全部持久工作线程进入 Atomics.wait 就绪态（仅首次调用生效） */
  waitReady(timeoutMs = 10_000) {
    this._failFast();
    if (this._ready || this.closed) return;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      this._failFast();
      const ready = Atomics.load(this.ctrl, CTRL.READY_COUNT);
      if (ready >= this.workerCount) {
        this._ready = true;
        return;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        this.close();
        throw badArgument(`CompPool 等待 ${this.workerCount} 个工作线程就绪超时（仅就绪 ${ready} 个）`);
      }
      Atomics.wait(this.ctrl, CTRL.READY_COUNT, ready, Math.min(50, left));
    }
  }

  get active() {
    this._failFast();
    return !this.closed;
  }

  /** 判断视图是否直接位于本池共享 WASM 内存中（零拷贝路径） */
  ownsBuffer(view) {
    return view != null && view.buffer === this.buffer;
  }

  /** 在共享内存区分配 64 字节对齐的 Float32Array（零拷贝帧缓冲） */
  allocFloat32(length) {
    return this._alloc(Float32Array, length);
  }

  /** 在共享内存区分配 64 字节对齐的 Uint8Array（零拷贝帧缓冲） */
  allocUint8(length) {
    return this._alloc(Uint8Array, length);
  }

  /** 在共享内存区分配 64 字节对齐的 Uint32Array */
  allocUint32(length) {
    return this._alloc(Uint32Array, length);
  }

  _alloc(Type, length) {
    if (this.closed) throw badArgument('CompPool 已关闭');
    if (!Number.isSafeInteger(length) || length < 0) throw new RangeError('分配长度必须是非负安全整数');
    const ptr = alignUp(this.arenaPtr);
    const next = ptr + length * Type.BYTES_PER_ELEMENT;
    if (next > this.arenaBytes) {
      throw badArgument(`共享内存区不足：需要 ${next} 字节，容量 ${this.arenaBytes} 字节`);
    }
    const view = new Type(this.buffer, ptr, length);
    this.arenaPtr = next;
    return view;
  }

  /** 归零共享内存区分配游标（复用整片帧缓冲） */
  resetArena() {
    if (this.closed) throw badArgument('CompPool 已关闭');
    this.arenaPtr = ARENA_START;
  }

  /** 将 1D Float32 LUT 写入共享静态表区（同表引用 + 内容指纹缓存，原地改表元素也不会返回过期值） */
  loadLut1dF32(table) {
    return this._loadLut1d(table, 'f32');
  }

  /** 将 1D Uint8 LUT 写入共享静态表区 */
  loadLut1dU8(table) {
    return this._loadLut1d(table, 'u8');
  }

  _loadLut1d(table, kind) {
    this._lutCache = syncLutBytes(table, kind === 'u8' ? Uint8Array : Float32Array, this.buffer,
      LUT1D_OFF, ARENA_START - LUT1D_OFF, this._lutCache);
    return this._lutCache === null ? -1 : LUT1D_OFF;
  }

  /** 执行主线程分到的单个块 [start, end)，返回全局错误像素下标或 -1 */
  _runMainChunk(op, totalCount, totalChunks, chunkIdx, p0, p1, p2, p3, p4, f0, f1, f2) {
    const [start, end] = chunkBounds(totalCount, totalChunks, chunkIdx);
    const n = end - start;
    if (n <= 0) return -1;
    switch (op) {
      case POOL_OP.LUT1D_F32:
        this.wasm.lut1d_f32(p0 + (start << 2), p1, p2 + (start << 2), n, f0, f1, f2);
        return -1;
      case POOL_OP.LUT1D_U8:
        this.wasm.lut1d_u8(p0 + (start << 2), p1, p2 + start, n, f0, f1, f2);
        return -1;
      case POOL_OP.ALPHA_OVER_F32: {
        const err = this.wasm.alpha_over_f32(p0 + (start << 4), p1 + (start << 4), p2 + (start << 4), n);
        return err >= 0 ? start + err : -1;
      }
      case POOL_OP.ALPHA_OVER_SRGB8: {
        const err = this.wasm.alpha_over_srgb8(p0 + (start << 4), p1 + (start << 4), p2 + (start << 2), LUT_SRGB8_OFF, INV_SCALE_OFF, n);
        return err >= 0 ? start + err : -1;
      }
      case POOL_OP.ENCODE_SRGB8: {
        const err = this.wasm.encode_srgb8(p0 + (start << 4), p1 + (start << 2), LUT_SRGB8_OFF, INV_SCALE_OFF, n);
        return err >= 0 ? start + err : -1;
      }
      case POOL_OP.DEINTERLEAVE_F32:
        this.wasm.deinterleave_f32(p0 + start * p2 * 4, p1 + (start << 2), n, p2, p3);
        return -1;
      case POOL_OP.DEINTERLEAVE3_F32:
        this.wasm.deinterleave3_f32(p0 + start * 12, p1 + (start << 2), p2 + (start << 2), p3 + (start << 2), n);
        return -1;
      case POOL_OP.DEINTERLEAVE4_F32:
        this.wasm.deinterleave4_f32(p0 + (start << 4), p1 + (start << 2), p2 + (start << 2), p3 + (start << 2), p4 + (start << 2), n);
        return -1;
      default:
        throw badArgument(`未知池操作码：${op}`);
    }
  }

  /** 同步派发一批动态窃取任务：主线程与工作线程按原子块号负载均衡，返回首个错误像素下标或 -1 */
  dispatch(op, count, { p0 = 0, p1 = 0, p2 = 0, p3 = 0, p4 = 0, f0 = 0, f1 = 0, f2 = 0 } = {}) {
    this._failFast();
    if (this.closed) throw badArgument('CompPool 已关闭，无法继续派发任务');
    if (count <= 0) return -1;

    const useWorkers = this.workerCount > 0 && count >= MIN_PARALLEL_ITEMS;
    if (!useWorkers) {
      return this._runMainChunk(op, count, 1, 0, p0, p1, p2, p3, p4, f0, f1, f2);
    }

    if (!this._ready) this.waitReady();
    const activeWorkers = this.workerCount;
    const totalThreads = activeWorkers + 1;
    // 每线程约 4 块（每块至少 1024 元素），兼顾零原子开销与负载均衡抗抖动
    const totalChunks = Math.min(Math.max(totalThreads, Math.floor(count / 1024)), totalThreads * 4);
    const ctrl = this.ctrl;
    ctrl[CTRL.OP] = op;
    ctrl[CTRL.ACTIVE_WORKERS] = activeWorkers;
    ctrl[CTRL.TOTAL_CHUNKS] = totalChunks;
    ctrl[CTRL.COUNT] = count;
    ctrl[CTRL.P0] = p0;
    ctrl[CTRL.P1] = p1;
    ctrl[CTRL.P2] = p2;
    ctrl[CTRL.P3] = p3;
    ctrl[CTRL.P4] = p4;
    this.ctrlF32[CTRL.F0] = f0;
    this.ctrlF32[CTRL.F1] = f1;
    this.ctrlF32[CTRL.F2] = f2;
    Atomics.store(ctrl, CTRL.NEXT_CHUNK, 1);
    Atomics.store(ctrl, CTRL.DONE_COUNT, 0);
    Atomics.store(ctrl, CTRL.ERR_PIXEL, ERR_NONE);
    Atomics.add(ctrl, CTRL.EPOCH, 1);
    try {
      Atomics.notify(ctrl, CTRL.EPOCH);
      return this._finishDispatch(op, count, totalChunks, activeWorkers, p0, p1, p2, p3, p4, f0, f1, f2);
    } catch (error) {
      this._workerError ??= error;
      Atomics.store(ctrl, CTRL.FAILED, 1);
      Atomics.notify(ctrl, CTRL.EPOCH);
      Atomics.notify(ctrl, CTRL.DONE_COUNT);
      this._halt();
      throw error;
    }
  }

  _finishDispatch(op, count, totalChunks, activeWorkers, p0, p1, p2, p3, p4, f0, f1, f2) {
    const ctrl = this.ctrl;
    // 主线程同步参与动态窃取
    let chunkIdx = 0;
    while (chunkIdx < totalChunks) {
      this._failFast();
      const err = this._runMainChunk(op, count, totalChunks, chunkIdx, p0, p1, p2, p3, p4, f0, f1, f2);
      if (err >= 0) atomicMin(ctrl, CTRL.ERR_PIXEL, err);
      chunkIdx = Atomics.add(ctrl, CTRL.NEXT_CHUNK, 1);
    }

    // 主线程先短自旋（微秒级收口，零系统调用），未完成再进入有限超时 Atomics.wait（Fail-Closed 防永挂）
    let spins = 0;
    let deadline = 0;
    while (true) {
      this._failFast();
      const done = Atomics.load(ctrl, CTRL.DONE_COUNT);
      if (done >= activeWorkers) break;
      if (spins < 2000) {
        spins++;
        continue;
      }
      if (deadline === 0) deadline = Date.now() + this.dispatchTimeoutMs;
      const left = deadline - Date.now();
      if (left <= 0) {
        throw badArgument(`CompPool 等待 ${activeWorkers} 个工作线程完成超时（已完成 ${done} 个）`);
      }
      Atomics.wait(ctrl, CTRL.DONE_COUNT, done, Math.min(10, left));
    }

    const finalErr = Atomics.load(ctrl, CTRL.ERR_PIXEL);
    return finalErr < ERR_NONE ? finalErr : -1;
  }

  /**
   * 在临时保存/恢复游标下把非池缓冲拷入共享区并行跑完再写回（用于外部 ArrayBuffer / SharedArrayBuffer 兼容）。
   * 若剩余空间不足返回 false，由调用方平滑退回单线程瓦片 SIMD。
   */
  withTempViews(neededBytes, fn) {
    if (this.closed) throw badArgument('CompPool 已关闭');
    const saved = this.arenaPtr;
    if (alignUp(saved) + neededBytes > this.arenaBytes) return { ok: false, result: undefined };
    try {
      return { ok: true, result: fn() };
    } finally {
      if (!this.closed) this.arenaPtr = saved;
    }
  }

  /** 显式关闭所有持久工作线程 */
  close() {
    if (this.closed) return;
    if (this.workers.length > 0) {
      Atomics.store(this.ctrl, CTRL.OP, POOL_OP.SHUTDOWN);
      Atomics.add(this.ctrl, CTRL.EPOCH, 1);
      Atomics.notify(this.ctrl, CTRL.EPOCH);
    }
    this._halt();
  }

  [Symbol.dispose]() {
    this.close();
  }
}

export function createCompPool(options) {
  return new CompPool(options);
}
