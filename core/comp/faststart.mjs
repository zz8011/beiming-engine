// PERF-07：MP4 顶层盒子跳跃扫描，O(1) 内存判 faststart（moov 在 mdat 之前）。
// 只读每个顶层盒子的 8 或 16 字节头，绝不把整份成片读进内存；判定时读到 mdat 头就停。
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { badArgument } from './errors.mjs';

/**
 * 读 at 处的顶层盒子头。语义与内存版一致：
 * 截断的 64 位扩展盒、size < 8、越过文件末尾的盒子都到此为止（返回 null）。
 */
function readBoxHeader(fd, header, at, total) {
  if (at + 8 > total || readSync(fd, header, 0, 8, at) < 8) return null;
  let size = header.readUInt32BE(0);
  const type = header.toString('latin1', 4, 8);
  if (size === 1) {
    if (at + 16 > total || readSync(fd, header, 0, 16, at) < 16) return null;
    const large = header.readBigUInt64BE(8);
    if (large < 16n || large > BigInt(total - at)) return null;
    size = Number(large);
  } else if (size === 0) {
    size = total - at;
  } else if (size < 8) {
    return null;
  }
  if (size > total - at) return null;
  return { type, size };
}

/** 顺着顶层盒子跳着读出盒型序列（盒子头缓冲是函数局部的，不共享） */
export function topLevelBoxesFile(path) {
  if (typeof path !== 'string' || path.length === 0) throw badArgument('faststart 判定需要一个文件路径');
  const fd = openSync(path, 'r');
  try {
    const total = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    const out = [];
    let at = 0;
    for (;;) {
      const box = readBoxHeader(fd, header, at, total);
      if (!box) break;
      out.push(box.type);
      at += box.size;
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

/** moov 在 mdat 之前才算 faststart；缺任一个都算不是。读到 mdat 头立刻收工，不扫后面的盒子 */
export function isFaststartFile(path) {
  if (typeof path !== 'string' || path.length === 0) throw badArgument('faststart 判定需要一个文件路径');
  const fd = openSync(path, 'r');
  try {
    const total = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    let at = 0;
    let sawMoov = false;
    for (;;) {
      const box = readBoxHeader(fd, header, at, total);
      if (!box) return false;
      if (box.type === 'mdat') return sawMoov;
      if (box.type === 'moov') sawMoov = true;
      at += box.size;
    }
  } finally {
    closeSync(fd);
  }
}

/** 内存版（给已有调用方与单测对拍用）：语义与文件版完全相同 */
export function topLevelBoxes(buf) {
  const out = [];
  let at = 0;
  while (at + 8 <= buf.length) {
    let size = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    if (size === 1) {
      if (at + 16 > buf.length) break;
      const large = buf.readBigUInt64BE(at + 8);
      if (large < 16n || large > BigInt(buf.length - at)) break;
      size = Number(large);
    } else if (size === 0) {
      size = buf.length - at;
    } else if (size < 8) {
      break;
    }
    if (size > buf.length - at) break;
    out.push(type);
    at += size;
  }
  return out;
}

export function isFaststart(buf) {
  const boxes = topLevelBoxes(buf);
  const moov = boxes.indexOf('moov');
  const mdat = boxes.indexOf('mdat');
  return moov >= 0 && mdat >= 0 && moov < mdat;
}