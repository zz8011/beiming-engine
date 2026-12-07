// SPDX-License-Identifier: MIT
// 北冥 · 旧 B 路线外部 RenderBackend 插件壳（P4-S1）
// 把外部原生 GPU 运行时（RAEA）封装为可选 RenderBackend 插件，符合 core/kernel/spi.mjs 的 validateRenderBackend 契约。
// 零 beiming/* 依赖、零 process.env 直读；参数、二进制路径、spawn 实现全部由调用方注入。
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { setTimeout, clearTimeout } from 'node:timers';

const DEFAULT_TIMEOUT_MS = 120000;

function createEnvMissingToolError(expected) {
  const err = new Error(`缺少外部原生运行时：${expected}`);
  err.name = 'CoreError';
  err.code = 'ENV_MISSING_TOOL';
  err.httpStatus = 503;
  err.exitCode = 3;
  err.legacyCode = 'env.missing-tool';
  err.hint = '设置 binaryPath 或提供 spawnImpl；缺 RAEA 时运行 engine/native/runtime.mjs fetch --accept-license';
  return err;
}

function createAbortError() {
  const err = new Error('渲染已取消');
  err.name = 'AbortError';
  return err;
}

function createTimeoutError(ms) {
  const err = new Error(`插件壳渲染超时（${ms}ms）`);
  err.name = 'TimeoutError';
  err.code = 'TIMEOUT_RENDER';
  return err;
}

function assertId(value) {
  if (typeof value === 'string' && value.trim().length > 0 && !/^(?:__proto__|constructor|prototype)$/.test(value)) return value;
  throw new TypeError('id 须为非空安全字符串');
}

function assertDeviceClass(value) {
  if (value === 'cpu' || value === 'gpu') return value;
  throw new TypeError('deviceClass 须为 cpu 或 gpu');
}

function normalizeCapabilities(capabilities) {
  if (capabilities === undefined) return { tags: ['native-raea', 'external-plugin'] };
  if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
    return { tags: ['native-raea', 'external-plugin'], ...capabilities };
  }
  return { tags: ['native-raea', 'external-plugin'] };
}

function validateFramePacketMinimal(packet) {
  if (!packet || typeof packet !== 'object') throw new TypeError('帧包须为对象');
  for (const key of ['frame', 'width', 'height', 'colorSpace', 'format', 'pixels']) {
    if (!(key in packet)) throw new TypeError(`帧包缺少 ${key}`);
  }
  if (!Number.isInteger(packet.frame) || packet.frame < 0) throw new TypeError('frame 须为非负整数');
  if (!Number.isInteger(packet.width) || packet.width <= 0) throw new TypeError('width 须为正整数');
  if (!Number.isInteger(packet.height) || packet.height <= 0) throw new TypeError('height 须为正整数');
  if (!['linear-rec709', 'srgb'].includes(packet.colorSpace)) throw new TypeError('colorSpace 须为 linear-rec709 或 srgb');
  if (!['rgba8', 'rgba16f', 'gbrpf32le'].includes(packet.format)) throw new TypeError('format 须为 rgba8 / rgba16f / gbrpf32le');
  if (!ArrayBuffer.isView(packet.pixels)) throw new TypeError('pixels 须为 TypedArray');
  const channels = packet.format === 'gbrpf32le' ? 3 : 4;
  const expected = packet.width * packet.height * channels;
  if (packet.pixels.length !== expected) throw new TypeError(`pixels 长度 ${packet.pixels.length} 与 ${expected} 不符`);
  return packet;
}

export function createNativePluginShellBackend(options = {}) {
  const binaryPath = options.binaryPath;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const id = assertId(options.id ?? 'native-raea');
  const deviceClass = assertDeviceClass(options.deviceClass ?? 'gpu');
  const capabilities = normalizeCapabilities(options.capabilities);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const env = options.env;

  if (!binaryPath || typeof binaryPath !== 'string') {
    throw createEnvMissingToolError('binaryPath 未提供');
  }

  const backend = {
    id,
    deviceClass,
    capabilities,
    open() {
      let closed = false;

      async function render(frameDesc, signal) {
        if (closed) throw new Error('插件壳会话已关闭');
        if (signal?.aborted) throw createAbortError();

        const args = ['--render-frame', JSON.stringify(frameDesc)];
        return new Promise((resolve, reject) => {
          let settled = false;
          const chunks = [];
          const errChunks = [];
          let timer = null;
          let child;
          let abortHandler;

          function cleanup() {
            if (timer) { clearTimeout(timer); timer = null; }
            if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
          }

          function finish(err, value) {
            if (settled) return;
            settled = true;
            cleanup();
            if (err) reject(err);
            else resolve(value);
          }

          try {
            child = spawnImpl(binaryPath, args, { env });
          } catch (e) {
            return finish(e);
          }

          if (!child || typeof child.on !== 'function') {
            return finish(new TypeError('spawnImpl 须返回 EventEmitter 式子进程'));
          }

          if (signal) {
            abortHandler = () => {
              try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
              finish(createAbortError());
            };
            signal.addEventListener('abort', abortHandler, { once: true });
          }

          timer = setTimeout(() => {
            try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
            finish(createTimeoutError(timeoutMs));
          }, timeoutMs);

          child.stdout?.on('data', d => chunks.push(d));
          child.stderr?.on('data', d => errChunks.push(d));
          child.on('error', e => finish(e));
          child.on('exit', (code) => {
            if (settled) return;
            if (code !== 0) {
              const stderr = Buffer.concat(errChunks).toString('utf8').trim();
              return finish(new Error(`外部渲染器退出码 ${code}${stderr ? `：${stderr}` : ''}`));
            }
            let packet;
            try {
              packet = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (typeof packet.pixels === 'string') packet.pixels = Buffer.from(packet.pixels, 'base64');
            } catch (e) {
              return finish(new Error(`无法解析帧包：${e.message}`));
            }
            try {
              finish(null, validateFramePacketMinimal(packet));
            } catch (e) {
              finish(e);
            }
          });
        });
      }

      return Object.freeze({
        render,
        async close() {
          if (closed) return;
          closed = true;
        },
      });
    },
  };

  return Object.freeze(backend);
}
