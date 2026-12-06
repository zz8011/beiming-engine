// PERF-02：辅助通道（AOV）解交错。交错平面 → 结构体数组（SoA），
// 单遍线性步长直写 Float32Array，不用 filter 闭包；默认 aov 为空时整段 O(1) 跳过。
import { assertPositiveInt, badArgument } from './errors.mjs';

/**
 * 从交错平面里取出第 at 路通道，直接写进 out（长度 = 像素数）。
 * interleaved：Float32Array，channels 路交错；at：0 <= at < channels。
 * 不传 out 时按像素数新建一块 Float32Array。
 */
export function deinterleaveChannel(interleaved, channels, at, out) {
  assertPositiveInt(channels, '交错路数');
  if (!Number.isSafeInteger(at) || at < 0 || at >= channels) throw badArgument(`通道下标 ${at} 超出 [0, ${channels})`);
  if (!(interleaved instanceof Float32Array) && !(interleaved instanceof Uint32Array)) {
    throw badArgument('交错平面必须是 Float32Array 或 Uint32Array');
  }
  if (interleaved.length % channels !== 0) throw badArgument(`交错平面长度 ${interleaved.length} 不是 ${channels} 的整数倍`);
  const pixels = interleaved.length / channels;
  const dest = out ?? new Float32Array(pixels);
  if (dest.length !== pixels) throw badArgument(`输出长度 ${dest.length} 与像素数 ${pixels} 不一致`);
  // 单遍线性步长：读指针每次前进 channels，写指针每次前进 1。
  for (let i = 0, j = at; i < pixels; i++, j += channels) dest[i] = interleaved[j];
  return dest;
}

/**
 * 一次解出多路通道。names 是通道名数组（按交错顺序），返回 { 名字: Float32Array }。
 * names 为空数组时什么都不做，直接返回空对象（默认 delivery.aov = [] 的零开销路径）。
 */
export function deinterleaveSoA(interleaved, channels, names = []) {
  if (!Array.isArray(names)) throw badArgument('通道名必须是数组');
  if (names.length === 0) return {};
  if (names.length > channels) throw badArgument(`要 ${names.length} 路通道，交错平面只有 ${channels} 路`);
  const out = {};
  for (let k = 0; k < names.length; k++) out[names[k]] = deinterleaveChannel(interleaved, channels, k);
  return out;
}

/**
 * 按 delivery.aov 决定要不要解交错：空数组（或 undefined）时 O(1) 返回空对象，
 * 不碰像素、不分配内存——这是主出片链路默认走的路径。
 */
export function deinterleaveAov(interleaved, channels, aov) {
  const names = aov ?? [];
  if (names.length === 0) return {};
  return deinterleaveSoA(interleaved, channels, names);
}
