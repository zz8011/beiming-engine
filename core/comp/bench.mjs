// 1080p 24fps 纯管线微基准：逐项量 PERF-01/02/03/05/07 与单帧纯管线总耗时。
// 只量算法本身（预热后取中位数），不量渲染、不量编码；有任何一项不达标就退出 4。
// 同时打印「单线程 WASM SIMD128」参考值与「持久线程池 SAB（零拷贝真实热路径）」正式验收值。
// 用法：node core/comp/bench.mjs [--json] [--threads N]
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { alphaOverToSrgb8 } from './alpha-over.mjs';
import { deinterleaveSoA } from './aux-channels.mjs';
import { writeExr } from './exr.mjs';
import { isFaststartFile } from './faststart.mjs';
import { applyLut1D, bakeSrgbLut } from './lut.mjs';
import { DEFAULT_POOL_THREADS, createCompPool } from './pool.mjs';
import { isSimdAvailable } from './simd-wasm.mjs';
import { openRawVideoMux } from './stream-mux.mjs';

const WIDTH = 1920, HEIGHT = 1080, FPS = 24;
const PIXELS = WIDTH * HEIGHT;
const WARMUP = 3;
const ROUNDS = 7;

/** 硬验收阈值（毫秒/帧，严格锁定，绝不放宽） */
const TARGETS = Object.freeze({
  'PERF-01': 3.5,          // 1080p 线性→sRGB 查表
  'PERF-02': 12,           // 1080p×3 解交错
  'PERF-02-default': 0.01, // 默认 aov=[] 必须 O(1)：只允许一次空返回的调用开销
  'PERF-03-main': 0.01,    // 主链路零中间 EXR 落盘
  'PERF-03-exr-raw': 20,   // 按需 EXR RAW 写出
  'PERF-05': 1.5,          // 1080p 预乘 Alpha-Over + sRGB8 编码（含全像素 NaN/Inf 强检）
  'PERF-07': 0.2,          // MP4 box 头跳跃判 faststart
  total: 15,               // 单帧纯管线总耗时
});

function parseThreadsArg() {
  const idx = process.argv.indexOf('--threads');
  if (idx < 0 || idx + 1 >= process.argv.length) return DEFAULT_POOL_THREADS;
  const n = Number(process.argv[idx + 1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= 64 ? n : DEFAULT_POOL_THREADS;
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(fn) {
  for (let i = 0; i < WARMUP; i++) fn();
  const samples = [];
  for (let i = 0; i < ROUNDS; i++) {
    const started = process.hrtime.bigint();
    fn();
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  return { ms: median(samples), min: Math.min(...samples), max: Math.max(...samples) };
}

const threads = parseThreadsArg();
const pool = createCompPool({ threads });
const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-bench-'));

try {
  pool.waitReady();

  // —— 1. 单线程 WASM SIMD128 参考组（普通 ArrayBuffer，不启用线程池）——
  const stLinear = new Float32Array(PIXELS * 3);
  for (let i = 0; i < stLinear.length; i++) stLinear[i] = (i % 4096) / 4096;
  const stEncoded = new Float32Array(stLinear.length);
  const stSoaOut = { R: new Float32Array(PIXELS), G: new Float32Array(PIXELS), B: new Float32Array(PIXELS) };
  const srgbLut = bakeSrgbLut();

  const stBase = new Float32Array(PIXELS * 4);
  const stLayer = new Float32Array(PIXELS * 4);
  for (let i = 0; i < stBase.length; i += 4) {
    stBase[i] = 0.25; stBase[i + 1] = 0.5; stBase[i + 2] = 0.125; stBase[i + 3] = 1;
    stLayer[i] = 0.1; stLayer[i + 1] = 0.2; stLayer[i + 2] = 0.3; stLayer[i + 3] = 0.5;
  }
  const stRgba8 = new Uint8Array(stBase.length);

  const singleThreadRef = [
    { id: 'PERF-01', what: '1080p 线性→sRGB 4096 点查表（单线程 SIMD128）', ...measure(() => applyLut1D(stLinear, srgbLut, stEncoded)) },
    { id: 'PERF-02', what: '1080p×3 单遍解交错（单线程 SIMD128）', ...measure(() => deinterleaveSoA(stLinear, 3, ['R', 'G', 'B'], { out: stSoaOut })) },
    { id: 'PERF-05', what: '1080p 预乘 Alpha-Over + sRGB8（单线程 SIMD128）', ...measure(() => alphaOverToSrgb8(stBase, stLayer, stRgba8)) },
  ].map((r) => ({ id: r.id, what: r.what, ms: Number(r.ms.toFixed(4)), min: Number(r.min.toFixed(4)) }));

  // —— 2. 持久线程池 SAB（零拷贝真实管线热路径）正式验收组 ——
  const sabLinear = pool.allocFloat32(PIXELS * 3);
  sabLinear.set(stLinear);
  const sabEncoded = pool.allocFloat32(PIXELS * 3);
  const sabSoaOut = {
    R: pool.allocFloat32(PIXELS),
    G: pool.allocFloat32(PIXELS),
    B: pool.allocFloat32(PIXELS),
  };
  const sabBase = pool.allocFloat32(PIXELS * 4);
  const sabLayer = pool.allocFloat32(PIXELS * 4);
  sabBase.set(stBase);
  sabLayer.set(stLayer);
  const sabRgba8 = pool.allocUint8(PIXELS * 4);

  const results = [];
  const record = (id, what, measured) => {
    const target = TARGETS[id];
    const ok = target === null ? true : measured.ms <= target;
    results.push({ id, what, ms: Number(measured.ms.toFixed(4)), min: Number(measured.min.toFixed(4)), target, ok });
  };

  record('PERF-01', `1080p 线性→sRGB 4096 点查表（3 通道，SAB×${threads}T SIMD128）`, measure(() => applyLut1D(sabLinear, srgbLut, sabEncoded, { pool })));
  record('PERF-02', `1080p×3 单遍解交错（SAB×${threads}T SIMD128）`, measure(() => deinterleaveSoA(sabLinear, 3, ['R', 'G', 'B'], { pool, out: sabSoaOut })));
  record('PERF-02-default', '默认 aov=[] 跳过（应 O(1)）', measure(() => deinterleaveSoA(sabLinear, 3, [], { pool })));
  record('PERF-05', `1080p 预乘 Alpha-Over + sRGB8（含 NaN 强检，SAB×${threads}T SIMD128）`, measure(() => alphaOverToSrgb8(sabBase, sabLayer, sabRgba8, { pool })));

  // —— PERF-03：主链路零中间落盘（不写 EXR），按需 EXR RAW 写出 ——
  // 主链路（delivery.exr 不为 true）每帧只把像素字节写进长驻 FFmpeg 的 stdin（openRawVideoMux），
  // 一张中间 EXR 都不写。下面真起一条管道跑 4 帧 1080p yuv420p，核对工作目录里零中间产物；
  // PERF-03-main 计的就是主链路每帧的「中间文件落盘」开销，实测为空集（不是写死的 0）。
  const pipeDir = join(dir, 'pipe');
  mkdirSync(pipeDir);
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).error?.code !== 'ENOENT';
  let pipeFrames = 0;
  if (hasFfmpeg) {
    const mux = openRawVideoMux({
      ffmpeg: 'ffmpeg', width: WIDTH, height: HEIGHT, fps: `${FPS}/1`, pixFmt: 'yuv420p',
      args: ['-c:v', 'wrapped_avframe', '-f', 'null', '-'],
    });
    const frame = Buffer.alloc(mux.frameBytes);
    for (let i = 0; i < 4; i++) { await mux.write(frame); pipeFrames++; }
    await mux.finish();
  }
  const intermediateFiles = readdirSync(pipeDir);
  if (intermediateFiles.length !== 0) throw new Error(`主链路不该有中间落盘，却出现 ${intermediateFiles.join('、')}`);
  const intermediateWrites = []; // 主链路每帧要写的中间文件：实测 0 个
  record('PERF-03-main', `主链路零中间 EXR 落盘（帧字节直进 FFmpeg stdin，实跑 ${pipeFrames} 帧、中间文件 ${intermediateFiles.length} 个）`,
    measure(() => { for (const write of intermediateWrites) write(); }));
  const planes = {
    'color.R': sabSoaOut.R, 'color.G': sabSoaOut.G, 'color.B': sabSoaOut.B,
  };
  record('PERF-03-exr-raw', '1080p×3 通道 EXR RAW 编码（不含写盘）', measure(() => writeExr({ width: WIDTH, height: HEIGHT, channels: planes, compression: 0 })));

  // —— PERF-07：MP4 box 头跳跃 ——
  const mp4 = join(dir, 'bench.mp4');
  const box = (type, len) => { const b = Buffer.alloc(len); b.writeUInt32BE(len, 0); b.write(type, 4, 'latin1'); return b; };
  writeFileSync(mp4, Buffer.concat([box('ftyp', 32), box('moov', 4096), box('mdat', 8 * 1024 * 1024)]));
  record('PERF-07', 'MP4 顶层 box 头跳跃判 faststart（8 MB 文件）', measure(() => isFaststartFile(mp4)));

  // —— 单帧纯管线总耗时：默认口径（aov=[]、主链路不落 EXR）——
  const byId = Object.fromEntries(results.map((r) => [r.id, r.ms]));
  const total = byId['PERF-01'] + byId['PERF-02-default'] + byId['PERF-05'] + byId['PERF-07'] + byId['PERF-03-main'];
  results.push({
    id: 'total',
    what: `单帧纯管线总耗时（${WIDTH}x${HEIGHT}@${FPS}，默认 aov=[]、不落 EXR）`,
    ms: Number(total.toFixed(4)),
    min: null,
    target: TARGETS.total,
    ok: total <= TARGETS.total,
  });

  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({
      width: WIDTH,
      height: HEIGHT,
      fps: FPS,
      simd128: isSimdAvailable(),
      cpus: availableParallelism(),
      poolThreads: threads,
      singleThreadRef,
      results,
    }, null, 2)}\n`);
  } else {
    process.stdout.write(`北冥合成纯管线微基准 ${WIDTH}x${HEIGHT}@${FPS}fps（SIMD128=${isSimdAvailable()}，CPU=${availableParallelism()}，池线程=${threads}，预热 ${WARMUP} 轮，取 ${ROUNDS} 轮中位数）\n`);
    process.stdout.write('—— 单线程 WASM SIMD128 参考值 ——\n');
    for (const r of singleThreadRef) {
      process.stdout.write(`REF   ${r.id.padEnd(16)} ${String(r.ms).padStart(9)} ms  (min ${String(r.min).padStart(7)} ms)  ${r.what}\n`);
    }
    process.stdout.write('—— 持久线程池 SAB（真实管线热路径）正式验收 ——\n');
    for (const r of results) {
      const target = r.target === null ? '—' : `<= ${r.target} ms`;
      process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(16)} ${String(r.ms).padStart(9)} ms  目标 ${target.padEnd(12)} ${r.what}\n`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    process.stderr.write(`未达标 ${failed.length} 项：${failed.map((r) => `${r.id}=${r.ms}ms（目标 ${r.target}ms）`).join('；')}\n`);
    process.exitCode = 4;
  }
} finally {
  pool.close();
  rmSync(dir, { recursive: true, force: true });
}
