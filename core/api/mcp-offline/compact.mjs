// 北冥引擎 · MCP 回包瘦身：foldCopies 折叠连续同类节点，fitPreview 给回传的预览图限宽。
// 只靠 Node 自带模块和仓内 PNG 内核：预览图在内存里等比缩小，磁盘上的原图不动、不降质。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import { PngError, decodePng, encodePng, readPngInfo } from '../../foundation/index.mjs';
import { invalid } from '../errors-helper.mjs';
import { resolveSandboxPath } from '../transport.mjs';

export const SHOW_WIDTH = 512;
export const IMAGE_BYTES = 700_000;
const MIN_WIDTH = 64;
const MAX_PIXELS = 40_000_000;
// 读盘上限按 MAX_PIXELS 推：40M 像素的 8 位 RGBA 原始数据是 160 MiB，PNG 压缩后超不过它多少，留到 192 MiB。
export const MAX_FILE_BYTES = 192 * 1024 * 1024;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NUMBERED_ID_RE = /^(.*)_(\d+)$/;
const clampByte = (value) => Math.min(255, Math.max(0, Math.round(value)));

/** 一段节点的合并包围盒；任一成员没有 4 个有限数的 bbox 就返回 null。逐个归并，不把几十万个参数展开传给 Math.min / Math.max。 */
function mergedBBox(items) {
  let box = null;
  for (const { bbox } of items) {
    if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null;
    if (!box) box = [...bbox];
    else for (let k = 0; k < 4; k += 1) box[k] = k < 2 ? Math.min(box[k], bbox[k]) : Math.max(box[k], bbox[k]);
  }
  return box;
}

/** 连续 minRun 个及以上「同前缀、编号递增、状态一致」的节点折成 id 首..尾，带计数与合并包围盒；其余原样保留，顺序不变。 */
export function foldCopies(items, { minRun = 3 } = {}) {
  if (!Array.isArray(items)) throw invalid('节点数组，每项至少有 id 与 status', '/items', items);
  const out = [];
  let run = null;
  const flush = () => {
    if (!run) return;
    if (run.items.length >= minRun) {
      const bbox = mergedBBox(run.items);
      out.push({
        id: `${run.items[0].id}..${NUMBERED_ID_RE.exec(run.items.at(-1).id)[2]}`,
        count: run.items.length,
        status: run.status,
        ...(bbox ? { bbox } : {}),
      });
    } else out.push(...run.items);
    run = null;
  };
  // 按下标走：非法节点的报错路径要报它在原数组里的位置，不是折叠后输出里的位置。
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string') throw invalid('带字符串 id 的节点对象', `/items/${i}`, item);
    const numbered = NUMBERED_ID_RE.exec(item.id);
    if (run && numbered && run.prefix === numbered[1] && run.status === item.status && run.next === Number(numbered[2])) {
      run.items.push(item);
      run.next += 1;
    } else {
      flush();
      run = numbered ? { prefix: numbered[1], next: Number(numbered[2]) + 1, status: item.status, items: [item] } : null;
      if (!numbered) out.push(item);
    }
  }
  flush();
  return out;
}

/** JPEG 的 SOF 段里读宽高（只读头部不解码）：认不出返回 null。 */
function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < buf.length;) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const length = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  return null;
}

/**
 * 盒式滤波的等比缩小（面积平均）。先按透明度加权累加「颜色 × 透明度」，再除以累计透明度把颜色还原；
 * 累加的是颜色乘透明度，所以是除以 a，不是乘 255 / a（那会把通道放大 255 倍并在 Uint8Array 里回绕）。
 * 全透明像素没有颜色可言，记 0。透明边缘因此不发黑。
 */
function shrink({ width, height, data }, targetWidth) {
  const w = targetWidth;
  const h = Math.max(1, Math.round((height * w) / width));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x += 1) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const p = (sy * width + sx) * 4;
          r += data[p] * data[p + 3]; g += data[p + 1] * data[p + 3]; b += data[p + 2] * data[p + 3]; a += data[p + 3];
        }
      }
      const o = (y * w + x) * 4;
      const un = a ? 1 / a : 0;
      out[o] = clampByte(r * un); out[o + 1] = clampByte(g * un); out[o + 2] = clampByte(b * un); out[o + 3] = clampByte(a / ((y1 - y0) * (x1 - x0)));
    }
  }
  return { width: w, height: h, data: out };
}

/** 按 stat 到的体积分配、只读这么多：读的过程中文件变大也不会多占内存。 */
async function readExactly(target, size) {
  const handle = await fs.open(target, 'r');
  try {
    const buffer = Buffer.allocUnsafe(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** 把读进来的字节算成回传结果：PNG 头或像素解不出时抛 PngError，由 fitPreview 收成结构化拒收。 */
function previewOf(original, { maxWidth, maxBytes, minWidth }) {
  const isPng = original.subarray(0, 8).equals(PNG_SIG);
  const size = isPng ? readPngInfo(original) : jpegSize(original);
  if (!size) return { shown: false, reason: 'unsupported-format' };
  if (size.width > maxWidth && !isPng) return { shown: false, reason: 'too-wide', width: size.width, maxWidth, hint: `JPEG 在纯 Node 里缩不了：先用 ffmpeg -vf scale=${maxWidth}:-1 转成 PNG 再回传` };
  if (size.width * size.height > MAX_PIXELS) return { shown: false, reason: 'too-many-pixels', width: size.width, height: size.height };
  let image = isPng && size.width > maxWidth ? shrink(decodePng(original), maxWidth) : null;
  for (;;) {
    const bytes = image ? encodePng(image) : original;
    const width = image?.width ?? size.width;
    if (bytes.length <= maxBytes) {
      return { shown: true, width, height: image?.height ?? size.height, mimeType: isPng ? 'image/png' : 'image/jpeg', data: bytes.toString('base64') };
    }
    if (!isPng || width <= minWidth) return { shown: false, reason: 'image-bytes-over-limit', bytes: bytes.length, maxBytes };
    image = shrink(image ?? decodePng(original), Math.max(minWidth, width >> 1));
  }
}

/**
 * 回传预览图：宽超过 maxWidth 才等比缩小；字节数超过 maxBytes 继续减半，减到 minWidth 仍超就拒收（shown: false）。
 * show: false 是静默模式，不读文件。只收 PNG（可缩）与 JPEG（不缩：超宽直接拒收）。原图在磁盘上不动。
 * 读盘前先看是不是普通文件、有没有超过 maxFileBytes，超大文件不整块读进内存。
 */
export async function fitPreview(file, { show = true, sandboxRoot, maxWidth = SHOW_WIDTH, maxBytes = IMAGE_BYTES, maxFileBytes = MAX_FILE_BYTES, minWidth = MIN_WIDTH, at = '/file' } = {}) {
  if (show === false) return { shown: false, reason: 'silent' };
  const target = await resolveSandboxPath(sandboxRoot, file, { mode: 'read', at });
  const stat = await fs.stat(target);
  if (!stat.isFile()) return { shown: false, reason: 'not-a-regular-file' };
  if (stat.size > maxFileBytes) return { shown: false, reason: 'file-too-large', bytes: stat.size, maxBytes: maxFileBytes };
  const original = await readExactly(target, stat.size);
  try {
    return previewOf(original, { maxWidth, maxBytes, minWidth });
  } catch (err) {
    // 截断、CRC 错、隔行扫描、低位深是这张图本身解不出：按拒收返回，不能上抛成 INTERNAL_BUG；其它错误原样上抛，不吞。
    if (err instanceof PngError) return { shown: false, reason: 'png-undecodable', detail: err.message };
    throw err;
  }
}
