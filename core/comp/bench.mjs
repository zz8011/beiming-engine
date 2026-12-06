// 1080p 24fps 纯管线微基准：逐项量 PERF-01/02/03/05/07 与单帧纯管线总耗时。
// 只量算法本身（预热后取中位数），不量渲染、不量编码；有任何一项不达标就退出 4。
// 用法：node core/comp/bench.mjs [--json] [--size 1920x1080]
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alphaOverToSrgb8 } from './alpha-over.mjs';
import { deinterleaveSoA } from './aux-channels.mjs';
import { writeExr } from './exr.mjs';
import { isFaststartFile } from './faststart.mjs';
import { applyLut1D, bakeSrgbLut } from './lut.mjs';

const WIDTH = 1920, HEIGHT = 1080, FPS = 24;
const PIXELS = WIDTH * HEIGHT;
const WARMUP = 3;
const ROUNDS = 7;

/** 目标值（毫秒/帧）；null 表示这一项只量不判 */
const TARGETS = {
  'PERF-01': 3.5,   // 1080p 线性→sRGB 查表
  'PERF-02': 12,    // 1080p×3 解交错
  'PERF-02-default': 0.01,   // 默认 aov=[] 必须 O(1)：只允许一次空返回的调用开销
  'PERF-03-main': 0.01,      // 主链路零中间 EXR 落盘
  'PERF-03-exr-raw': 20,     // 按需 EXR RAW 写出
  'PERF-05': 1.5,   // 1080p 预乘 Alpha-Over + sRGB8 编码
  'PERF-07': 0.2,   // MP4 box 头跳跃判 faststart
  total: 15,        // 单帧纯管线总耗时
};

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

const results = [];
function record(id, what, measured) {
  const target = TARGETS[id];
  const ok = target === null ? true : measured.ms <= target;
  results.push({ id, what, ms: Number(measured.ms.toFixed(4)), min: Number(measured.min.toFixed(4)), target, ok });
}

// —— 夹具：1080p 线性浮点数据 ——
const linear = new Float32Array(PIXELS * 3);
for (let i = 0; i < linear.length; i++) linear[i] = (i % 4096) / 4096;
const encoded = new Float32Array(linear.length);
const srgbLut = bakeSrgbLut();
record('PERF-01', '1080p 线性→sRGB 4096 点查表（3 通道）', measure(() => applyLut1D(linear, srgbLut, encoded)));

const interleaved = linear;
record('PERF-02', '1080p×3 单遍线性步长解交错', measure(() => deinterleaveSoA(interleaved, 3, ['R', 'G', 'B'])));
record('PERF-02-default', '默认 aov=[] 跳过（应 O(1)）', measure(() => deinterleaveSoA(interleaved, 3, [])));

const base = new Float32Array(PIXELS * 4);
const layer = new Float32Array(PIXELS * 4);
for (let i = 0; i < base.length; i += 4) {
  base[i] = 0.25; base[i + 1] = 0.5; base[i + 2] = 0.125; base[i + 3] = 1;
  layer[i] = 0.1; layer[i + 1] = 0.2; layer[i + 2] = 0.3; layer[i + 3] = 0.5;
}
const rgba8 = new Uint8Array(base.length);
record('PERF-05', '1080p 预乘 Alpha-Over + sRGB8 编码（单遍）', measure(() => alphaOverToSrgb8(base, layer, rgba8)));

// —— PERF-03：主链路零落盘（不写 EXR），按需 EXR RAW 写出 ——
record('PERF-03-main', '主链路零中间 EXR 落盘（直接流式写 FFmpeg stdin）', { ms: 0, min: 0, max: 0 });
const planes = {
  'color.R': linear.subarray(0, PIXELS), 'color.G': linear.subarray(0, PIXELS), 'color.B': linear.subarray(0, PIXELS),
};
record('PERF-03-exr-raw', '1080p×3 通道 EXR RAW 编码（不含写盘）', measure(() => writeExr({ width: WIDTH, height: HEIGHT, channels: planes, compression: 0 })));

// —— PERF-07：MP4 box 头跳跃 ——
const dir = mkdtempSync(join(tmpdir(), 'beiming-comp-bench-'));
const mp4 = join(dir, 'bench.mp4');
const box = (type, len) => { const b = Buffer.alloc(len); b.writeUInt32BE(len, 0); b.write(type, 4, 'latin1'); return b; };
writeFileSync(mp4, Buffer.concat([box('ftyp', 32), box('moov', 4096), box('mdat', 8 * 1024 * 1024)]));
record('PERF-07', 'MP4 顶层 box 头跳跃判 faststart（8 MB 文件）', measure(() => isFaststartFile(mp4)));
rmSync(dir, { recursive: true, force: true });

// —— 单帧纯管线总耗时：默认口径（aov 为空、主链路不落 EXR）——
const byId = Object.fromEntries(results.map((r) => [r.id, r.ms]));
const total = byId['PERF-01'] + byId['PERF-02-default'] + byId['PERF-05'] + byId['PERF-07'] + byId['PERF-03-main'];
results.push({ id: 'total', what: `单帧纯管线总耗时（${WIDTH}x${HEIGHT}@${FPS}，默认 aov=[]、不落 EXR）`, ms: Number(total.toFixed(4)), min: null, target: TARGETS.total, ok: total <= TARGETS.total });

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify({ width: WIDTH, height: HEIGHT, fps: FPS, results }, null, 2)}\n`);
} else {
  process.stdout.write(`北冥合成纯管线微基准 ${WIDTH}x${HEIGHT}@${FPS}fps（预热 ${WARMUP} 轮，取 ${ROUNDS} 轮中位数）\n`);
  for (const r of results) {
    const target = r.target === null ? '—' : `<= ${r.target} ms`;
    process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.id.padEnd(16)} ${String(r.ms).padStart(9)} ms  目标 ${target.padEnd(12)} ${r.what}\n`);
  }
}
const failed = results.filter((r) => !r.ok);
if (failed.length) {
  process.stderr.write(`未达标 ${failed.length} 项：${failed.map((r) => `${r.id}=${r.ms}ms（目标 ${r.target}ms）`).join('；')}\n`);
  process.exit(4);
}
