#!/usr/bin/env node
// 北冥引擎 · beiming-raea IPC-JSONL 桥接 worker：把 caps/open/query/probe/render/close NDJSON 请求翻译到真实 D21 beiming-raea CLI 子命令。
// 绝不向 stdout 打印裸文本（否则破坏 JSONL 帧），诊断信息一律走 stderr；open 不空参 spawn beiming-raea（空参会打印 help 直接退出）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { inflateSync } from 'node:zlib';

const RAW = process.argv.slice(2);
function flagValue(name) {
  const i = RAW.indexOf(name);
  return i >= 0 && i + 1 < RAW.length ? RAW[i + 1] : null;
}
const raeaBin = flagValue('--raea-bin');

const CAPS = Object.freeze({
  format: 'caps/1.0',
  backendId: 'beiming-raea',
  renderMode: 'realtime-native',
  deviceClass: 'gpu',
  transport: 'ipc-jsonl',
  formats: Object.freeze(['rgba8']),
  aov: Object.freeze([]),
  sceneQuery: Object.freeze([]),
  determinism: 'hash-same-machine',
  maxResolution: Object.freeze([3840, 2160]),
  supportsProbe: true,
});

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIM = 16384;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 零依赖纯 Node PNG 解码器：校验签名、CRC32、IHDR、IDAT 解压、5 种 PNG filter 还原并输出 rgba8 Buffer。 */
function decodePngToRgba8(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('缺少合法 PNG 文件签名');
  }
  let offset = 8;
  let ihdr = null;
  let sawIend = false;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) throw new Error(`PNG 块 ${type} 长度越界`);
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf, offset + 4, dataEnd);
    if (actualCrc !== expectedCrc) throw new Error(`PNG 块 ${type} CRC32 校验失败`);

    if (ihdr === null) {
      if (type !== 'IHDR' || length !== 13) throw new Error('PNG 首个块必须是 13 字节 IHDR');
      const width = buf.readUInt32BE(dataStart);
      const height = buf.readUInt32BE(dataStart + 4);
      const bitDepth = buf[dataStart + 8];
      const colorType = buf[dataStart + 9];
      const compression = buf[dataStart + 10];
      const filterMethod = buf[dataStart + 11];
      const interlace = buf[dataStart + 12];
      if (width === 0 || height === 0 || width > MAX_PNG_DIM || height > MAX_PNG_DIM) {
        throw new Error(`PNG 尺寸非法：${width}x${height}`);
      }
      if (bitDepth !== 8) throw new Error(`不支持的 PNG 位深：${bitDepth}（仅支持 8-bit）`);
      if (colorType !== 2 && colorType !== 6) {
        throw new Error(`不支持的 PNG 颜色类型：${colorType}（仅支持 RGB=2 与 RGBA=6）`);
      }
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`不支持的 PNG 压缩/滤波方法：compression=${compression}, filter=${filterMethod}`);
      }
      if (interlace !== 0) throw new Error(`不支持隔行扫描 PNG（interlace=${interlace}）`);
      ihdr = { width, height, colorType };
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!ihdr || idatChunks.length === 0 || !sawIend) {
    throw new Error('PNG 结构不完整（缺少 IHDR、IDAT 或 IEND）');
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const { width, height, colorType } = ihdr;
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedBytes = height * (1 + stride);
  if (inflated.length !== expectedBytes) {
    throw new Error(`PNG 解压长度不符：实际 ${inflated.length}，期望 ${expectedBytes}`);
  }

  const rgba = Buffer.allocUnsafe(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  let inPos = 0;

  for (let y = 0; y < height; y++) {
    const filterType = inflated[inPos++];
    if (filterType === 0) {
      for (let x = 0; x < stride; x++) cur[x] = inflated[inPos++];
    } else if (filterType === 1) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let x = 0; x < stride; x++) {
        cur[x] = (inflated[inPos++] + prev[x]) & 0xff;
      }
    } else if (filterType === 3) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + ((left + prev[x]) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let x = 0; x < stride; x++) {
        const left = x >= bpp ? cur[x - bpp] : 0;
        const up = prev[x];
        const upLeft = x >= bpp ? prev[x - bpp] : 0;
        cur[x] = (inflated[inPos++] + paethPredictor(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error(`非法 PNG 滤波类型：${filterType}`);
    }

    const rowOut = y * width * 4;
    if (colorType === 6) {
      rgba.set(cur, rowOut);
    } else {
      for (let px = 0; px < width; px++) {
        const src = px * 3;
        const dst = rowOut + px * 4;
        rgba[dst] = cur[src];
        rgba[dst + 1] = cur[src + 1];
        rgba[dst + 2] = cur[src + 2];
        rgba[dst + 3] = 255;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }

  return { width, height, rgba };
}

let tmpDirs = [];
let sessionState = { entry: null, width: null, height: null };

function normalizeNonEmptyString(val) {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function normalizePositiveInt(val) {
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

function extractEntry(source) {
  if (!source || typeof source !== 'object') return null;
  return normalizeNonEmptyString(source.entry)
    ?? normalizeNonEmptyString(source.scenePath)
    ?? normalizeNonEmptyString(source.scene?.entry)
    ?? normalizeNonEmptyString(source.scene?.scenePath);
}

function extractSize(source) {
  if (!source || typeof source !== 'object') return { width: null, height: null };
  const res = Array.isArray(source.resolution)
    ? source.resolution
    : (Array.isArray(source.output?.size) ? source.output.size : null);
  return {
    width: normalizePositiveInt(source.width) ?? normalizePositiveInt(res?.[0]),
    height: normalizePositiveInt(source.height) ?? normalizePositiveInt(res?.[1]),
  };
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function failResult(id, code, message) {
  send({ id, ok: false, error: { code, message } });
}

/** 运行时环境：防 BEIMING_RAEA_HOME 污染，并显式标记无源码树校验。 */
function runtimeEnv() {
  const env = { ...process.env, BEIMING_RAEA_NO_TREE: '1' };
  delete env.BEIMING_RAEA_HOME;
  return env;
}

/** 有界调用真实 beiming-raea 二进制（Windows 的 .cmd/.bat 经 shell 执行，其余直接 spawn）。 */
function execRaea(args, { timeoutMs = 30_000 } = {}) {
  const base = { env: runtimeEnv(), timeout: timeoutMs, windowsHide: true, encoding: 'utf8' };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(raeaBin ?? '')) {
    return spawnSync(raeaBin, args, { ...base, shell: true });
  }
  return spawnSync(raeaBin, args, base);
}

function sha256FileSync(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 有界探针：读 --version 首行作为运行时版本元数据。 */
function probeVersion() {
  const r = execRaea(['--version'], { timeoutMs: 5000 });
  const first = String(r.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
  if (r.error) return { ok: false, reason: r.error.message };
  if (r.status !== 0 || !first) return { ok: false, reason: `--version 失败（code=${String(r.status)}）` };
  return { ok: true, version: first };
}

function removeDirQuiet(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
}

function cleanupTmp() {
  for (const d of tmpDirs) removeDirQuiet(d);
  tmpDirs = [];
}

function handle(req) {
  const { id, op, params } = req;
  try {
    if (op === 'caps') {
      send({ id, ok: true, result: CAPS });
      return;
    }
    if (op === 'open') {
      if (!raeaBin) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', '缺少 --raea-bin 参数'); return; }
      if (!isExecutableFile(raeaBin)) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', 'beiming-raea 可执行文件不存在或不可执行'); return; }
      const shot = params?.shot;
      const fromShot = extractSize(shot);
      const fromParams = extractSize(params);
      sessionState = {
        entry: extractEntry(shot) ?? extractEntry(params),
        width: fromShot.width ?? fromParams.width,
        height: fromShot.height ?? fromParams.height,
      };
      send({ id, ok: true, result: { opened: true, sessionId: `raea-${process.pid}-${Date.now().toString(36)}`, binarySha256: sha256FileSync(raeaBin) } });
      return;
    }
    if (op === 'probe') {
      const v = probeVersion();
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `probe 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { ok: true, version: v.version, executable: raeaBin, frame: params?.frame ?? 0 } });
      return;
    }
    if (op === 'query') {
      const v = probeVersion();
      if (!v.ok) { failResult(id, 'ENV_BACKEND_UNAVAILABLE', `query 失败：${v.reason}`); return; }
      send({ id, ok: true, result: { version: v.version } });
      return;
    }
    if (op === 'render') {
      const opts = params?.opts;
      const entry = extractEntry(params) ?? extractEntry(opts) ?? sessionState.entry;
      if (!entry) {
        failResult(id, 'CAPABILITY_UNSUPPORTED', 'RAEA render 需要场景输入（entry/scenePath），本桥接不支持无场景渲染');
        return;
      }
      const frameRaw = params?.frame ?? opts?.frame ?? 0;
      const frame = Number.isSafeInteger(frameRaw) && frameRaw >= 0 ? frameRaw : 0;
      const fromParams = extractSize(params);
      const fromOpts = extractSize(opts);
      const width = fromParams.width ?? fromOpts.width ?? sessionState.width;
      const height = fromParams.height ?? fromOpts.height ?? sessionState.height;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-raea-render-'));
      tmpDirs.push(tmpDir);
      const outFile = path.join(tmpDir, 'frame.png');
      const cliArgs = ['render', entry, '-o', outFile, '--frame', String(frame)];
      if (width !== null) cliArgs.push('--w', String(width));
      if (height !== null) cliArgs.push('--h', String(height));

      try {
        const r = execRaea(cliArgs, { timeoutMs: 120_000 });
        if (r.error || r.status !== 0) {
          failResult(id, 'ENV_BACKEND_UNAVAILABLE', `beiming-raea render 失败（code=${String(r.status ?? r.error?.code ?? 'spawn')}）：${String(r.stderr ?? r.error?.message ?? '').trim().slice(0, 300)}`);
          return;
        }
        let rawPng;
        try {
          rawPng = fs.readFileSync(outFile);
        } catch (err) {
          failResult(id, 'INVALID_VALUE', `render 未生成可读取的 PNG 输出文件：${err.message}`);
          return;
        }
        let decoded;
        try {
          decoded = decodePngToRgba8(rawPng);
        } catch (err) {
          failResult(id, 'INVALID_VALUE', `render 输出 PNG 解码失败：${err.message}`);
          return;
        }
        send({
          id,
          ok: true,
          result: {
            frame,
            width: decoded.width,
            height: decoded.height,
            colorSpace: 'srgb',
            format: 'rgba8',
            pixelsBase64: decoded.rgba.toString('base64'),
          },
        });
      } finally {
        removeDirQuiet(tmpDir);
        tmpDirs = tmpDirs.filter((d) => d !== tmpDir);
      }
      return;
    }
    if (op === 'close') {
      sessionState = { entry: null, width: null, height: null };
      cleanupTmp();
      send({ id, ok: true, result: { closed: true } });
      rl.close();
      process.exit(0);
      return;
    }
    failResult(id, 'INVALID_ARGUMENT', `未知 op：${String(op)}`);
  } catch (err) {
    failResult(id, 'INTERNAL_BUG', err?.message ?? String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    send({ id: null, ok: false, error: { code: 'INVALID_JSON', message: '请求行不是合法 JSON' } });
    return;
  }
  if (!req || typeof req !== 'object' || Array.isArray(req) || !Number.isFinite(req.id)) {
    send({ id: null, ok: false, error: { code: 'INVALID_VALUE', message: '请求必须是带数字 id 的对象' } });
    return;
  }
  handle(req);
});

// 宿主关闭 stdin（EPIPE/abort）时干净退出，绝不抛未捕获错误。
process.stdin.on('error', () => { cleanupTmp(); process.exit(0); });
process.on('SIGTERM', () => { cleanupTmp(); process.exit(0); });
process.on('SIGINT', () => { cleanupTmp(); process.exit(0); });
