// 北冥引擎 · MCP 回包瘦身：foldCopies 折叠连续同类节点，fitPreview 给回传的预览图限宽。
// 只靠 Node 自带模块和仓内 PNG 内核：预览图在内存里等比缩小，磁盘上的原图不动、不降质。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs/promises';
import { decodePng, encodePng, readPngInfo } from '../../core/foundation/png.mjs';
import { invalid } from '../../core/api/errors-helper.mjs';
import { resolveSandboxPath } from '../../core/api/transport.mjs';

export const SHOW_WIDTH = 512;
export const IMAGE_BYTES = 700_000;
const MIN_WIDTH = 64;
const MAX_PIXELS = 40_000_000;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const NUMBERED_ID_RE = /^(.*)_(\d+)$/;

/** 连续 minRun 个及以上「同前缀、编号递增、状态一致」的节点折成 id 首..尾，带计数与合并包围盒；其余原样保留，顺序不变。 */
export function foldCopies(items, { minRun = 3 } = {}) {
  if (!Array.isArray(items)) throw invalid('节点数组，每项至少有 id 与 status', '/items', items);
  const out = [];
  let run = null;
  const flush = () => {
    if (!run) return;
    if (run.items.length >= minRun) {
      const boxes = run.items.map((item) => item.bbox);
      const merged = boxes.every((b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite));
      out.push({
        id: `${run.items[0].id}..${NUMBERED_ID_RE.exec(run.items.at(-1).id)[2]}`,
        count: run.items.length,
        status: run.status,
        ...(merged ? { bbox: [0, 1, 2, 3].map((k) => (k < 2 ? Math.min : Math.max)(...boxes.map((b) => b[k]))) } : {}),
      });
    } else out.push(...run.items);
    run = null;
  };
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string') throw invalid('带字符串 id 的节点对象', `/items/${out.length}`, item);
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

/** 盒式滤波的等比缩小（面积平均）。透明度先乘后除，透明边缘不发黑。 */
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
      const un = a ? 255 / a : 0;
      out[o] = r * un; out[o + 1] = g * un; out[o + 2] = b * un; out[o + 3] = Math.round(a / ((y1 - y0) * (x1 - x0)));
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * 回传预览图：宽超过 maxWidth 才等比缩小；字节数超过 maxBytes 继续减半，减到 minWidth 仍超就拒收（shown: false）。
 * show: false 是静默模式，不读文件。只收 PNG（可缩）与 JPEG（不缩：超宽直接拒收）。原图在磁盘上不动。
 */
export async function fitPreview(file, { show = true, sandboxRoot, maxWidth = SHOW_WIDTH, maxBytes = IMAGE_BYTES, minWidth = MIN_WIDTH, at = '/file' } = {}) {
  if (show === false) return { shown: false, reason: 'silent' };
  const original = await fs.readFile(await resolveSandboxPath(sandboxRoot, file, { mode: 'read', at }));
  const isPng = original.subarray(0, 8).equals(PNG_SIG);
  const size = isPng ? readPngInfo(original) : jpegSize(original);
  if (!size) return { shown: false, reason: 'unsupported-format' };
  if (size.width > maxWidth && !isPng) return { shown: false, reason: 'too-wide', width: size.width, maxWidth, hint: 'JPEG 在纯 Node 里缩不了：先用 ffmpeg -vf scale=512:-1 转成 PNG 再回传' };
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
