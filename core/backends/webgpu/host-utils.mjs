// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

// WebGPU 离屏宿主纯工具与 RGBA 读回池（由 host.mjs 重导出，保持对外 API 不变）。

import { CoreError } from '../../kernel/errors.mjs';

function badArgument(message, path = '/', received = null) {
  return new CoreError({ code: 'INVALID_VALUE', path, received, expected: message });
}

/** 确定性帧时钟：构造 WebGPURenderer 时替换 globalThis.self 动画循环上下文。 */
export function createFrameClock() {
  let now = 0, rafId = 1;
  const callbacks = new Map();
  const self = {
    performance: { now: () => now },
    requestAnimationFrame(fn) { const id = rafId++; callbacks.set(id, fn); return id; },
    cancelAnimationFrame(id) { callbacks.delete(id); },
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    self,
    now: () => now,
    pending: () => callbacks.size,
    tick(ms) {
      now = ms;
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const fn of pending) fn(now);
    },
  };
}

/** 将线性光 Float32Array RGBA（[0..1]）或 Uint8Array / Uint8ClampedArray 转为 8-bit RGBA Uint8Array。 */
export function linearRgbaToUint8(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof Uint8ClampedArray) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (!(data instanceof Float32Array)) {
    throw badArgument('像素缓冲区必须是 Uint8Array、Uint8ClampedArray 或 Float32Array', '/data', typeof data);
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const clamped = v <= 0 || Number.isNaN(v) ? 0 : v >= 1 ? 1 : v;
    out[i] = Math.round(clamped * 255);
  }
  return out;
}

const COMPARE_OPT_KEYS = new Set(['width', 'height', 'minPsnr', 'maxDiff5Ratio']);

/** 双宿主像素对拍比较器：计算 RGB PSNR（dB）与单通道差值 > 5 的像素占比。 */
export function compareHostFrames(pageRgba, offscreenRgba, opts = {}) {
  if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw badArgument('compareHostFrames 的 opts 必须是普通对象', '/opts', opts);
  }
  for (const k of Object.keys(opts)) {
    if (!COMPARE_OPT_KEYS.has(k)) throw badArgument(`compareHostFrames 的 opts 不认识键 ${k}`, `/opts/${k}`, k);
  }
  const { width, height, minPsnr = 50, maxDiff5Ratio = 0.001 } = opts;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw badArgument(`width 与 height 必须是正整数，给的是 ${String(width)}×${String(height)}`, '/opts/width', width);
  }
  if (typeof minPsnr !== 'number' || !Number.isFinite(minPsnr) || minPsnr <= 0) {
    throw badArgument('minPsnr 必须是大于 0 的有限数', '/opts/minPsnr', minPsnr);
  }
  if (typeof maxDiff5Ratio !== 'number' || !Number.isFinite(maxDiff5Ratio) || maxDiff5Ratio < 0 || maxDiff5Ratio > 1) {
    throw badArgument('maxDiff5Ratio 必须是 [0, 1] 内的有限数', '/opts/maxDiff5Ratio', maxDiff5Ratio);
  }
  const p8 = linearRgbaToUint8(pageRgba);
  const o8 = linearRgbaToUint8(offscreenRgba);
  const pixelCount = width * height;
  const expectedLength = pixelCount * 4;
  if (p8.length !== expectedLength || o8.length !== expectedLength) {
    throw badArgument(`RGBA 缓冲区长度必须等于 ${expectedLength}`, '/pixels', [p8.length, o8.length]);
  }
  let sqErrorSum = 0;
  let diffOver5Count = 0;
  let maxChannelDiff = 0;
  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    const dr = Math.abs(p8[base] - o8[base]);
    const dg = Math.abs(p8[base + 1] - o8[base + 1]);
    const db = Math.abs(p8[base + 2] - o8[base + 2]);
    const m = Math.max(dr, dg, db);
    if (m > maxChannelDiff) maxChannelDiff = m;
    if (m > 5) diffOver5Count++;
    sqErrorSum += dr * dr + dg * dg + db * db;
  }
  const mse = sqErrorSum / (pixelCount * 3);
  const psnrDb = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
  const diffOver5Ratio = diffOver5Count / pixelCount;
  return {
    ok: psnrDb >= minPsnr && diffOver5Ratio <= maxDiff5Ratio,
    psnrDb,
    diffOver5Count,
    diffOver5Ratio,
    maxChannelDiff,
  };
}

/** 256 字节行对齐的 RGBA8 读回缓冲池（提交拷贝后立即释放目标供下一帧渲染）。 */
export function createRgbaReader({ device, width, height }) {
  const rowBytes = width * 4;
  const bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const bufferSize = bytesPerRow * height;
  const aligned = bytesPerRow === rowBytes;
  const free = [];
  let disposed = false;

  return {
    async readTexture(texture) {
      if (disposed) throw new Error('RgbaReader 已释放');
      const staging = free.pop() ?? device.createBuffer({
        size: bufferSize,
        usage: globalThis.GPUBufferUsage.COPY_DST | globalThis.GPUBufferUsage.MAP_READ,
      });
      let reusable = false;
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow }, { width, height, depthOrArrayLayers: 1 });
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(globalThis.GPUMapMode.READ);
        let pixels;
        try {
          const mapped = new Uint8Array(staging.getMappedRange());
          if (aligned) {
            pixels = mapped.slice();
          } else {
            pixels = new Uint8Array(rowBytes * height);
            for (let row = 0; row < height; row++) {
              const offset = row * bytesPerRow;
              pixels.set(mapped.subarray(offset, offset + rowBytes), row * rowBytes);
            }
          }
        } finally {
          staging.unmap();
        }
        reusable = true;
        return pixels;
      } finally {
        if (!reusable || disposed) staging.destroy();
        else free.push(staging);
      }
    },
    dispose() {
      disposed = true;
      while (free.length) free.pop().destroy();
    },
  };
}
