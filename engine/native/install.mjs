#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 北冥引擎 · 原生层 · 预编译运行时自动拉取与安装（方案 B：零第三方依赖纯 Node 下载 + SHA-256 严格核验 + 原子落盘）。
//   node engine/native/install.mjs [--mirror <URL>] [--from <归档文件>] [--dest <目录>] [--format <auto|zst|gz|zip>] [--force] [--dry-run] [--postinstall] [--json]
// 环境变量：BEIMING_R3D_MIRROR（镜像基址覆写）、BEIMING_SKIP_R3D_INSTALL（设为 1/true 时 postinstall 自动跳过）。
// 退出码：0 成功（或 --postinstall 降级跳过）· 2 用法错误 · 3 环境/网络/发版清单未就绪 · 4 归档或文件校验/路径安全不通过。
import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import * as zlib from 'node:zlib';
import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { EXIT, bind, downloadNote, exitWith, fail, log, offCleanup, onCleanup, runQuick, sha256File } from './cli.mjs';
import { THEME_ASSET } from './runtime-assets.mjs';
import {
  DEFAULT_BINARY_NAME,
  INSTALL_MARK,
  RELEASE_MANIFEST_PATH,
  REPO_ROOT,
  assertReplaceable,
  binaryFileName,
  bundleLibName,
  cacheRoot,
  hashSdkTree,
  normalizeReleasePlatform,
  platformKey,
  readRegularTextFile,
  releasePlatformKey,
  sha256RegularFile,
  BUILD_HINT,
} from './runtime.mjs';

export { RELEASE_MANIFEST_PATH, normalizeReleasePlatform, releasePlatformKey };

const HEX64 = /^[0-9a-f]{64}$/;
const MAX_REDIRECTS = 5;
const VALID_FORMATS = new Set(['auto', 'zst', 'gz', 'zip']);
const DEFAULT_TIMEOUT_MS = 120_000;
const POSTINSTALL_TIMEOUT_MS = 30_000;

export function supportsNodeZstd() {
  return typeof zlib.createZstdDecompress === 'function';
}

export function tarBin(platform = process.platform, env = process.env, exists = existsSync) {
  if (platform !== 'win32') return 'tar';
  const sysRoot = (typeof env?.SystemRoot === 'string' && env.SystemRoot.trim())
    || (typeof env?.SYSTEMROOT === 'string' && env.SYSTEMROOT.trim())
    || 'C:\\Windows';
  const sysTar = win32.join(sysRoot, 'System32', 'tar.exe');
  if ((exists !== existsSync || process.platform === 'win32') && !exists(sysTar)) return 'tar';
  return sysTar;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function assertSafeRedirect(fromParsed, nextParsed) {
  if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
    throw new Error(`重定向协议非法：${nextParsed.protocol}`);
  }
  if (nextParsed.protocol === 'http:' && !isLoopbackHost(nextParsed.hostname)) {
    throw new Error(fromParsed?.protocol === 'https:'
      ? `拒绝非本机 HTTPS→HTTP 降级重定向：${nextParsed.toString()}`
      : `拒绝非本机明文 HTTP 重定向：${nextParsed.toString()}`);
  }
}

function isTruthyFlag(val) {
  if (val === true) return true;
  if (typeof val !== 'string') return false;
  const s = val.trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

export function defaultReleaseDest(version, {
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  releasePlatform = null,
} = {}) {
  const relPlat = normalizeReleasePlatform(releasePlatform || releasePlatformKey(platform, arch));
  return join(cacheRoot(env, platform), 'r3d', String(version), relPlat);
}

export async function loadReleaseManifest(manifestPath = RELEASE_MANIFEST_PATH, { root = REPO_ROOT } = {}) {
  const target = manifestPath
    ? resolve(manifestPath)
    : (root === REPO_ROOT ? RELEASE_MANIFEST_PATH : join(root, 'engine/native/runtime-release.json'));
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, 'utf8'));
  } catch (e) {
    throw fail(EXIT.ENV, 'release-manifest', `无法读取发版清单 ${target}：${e?.message || e}`, '确认 engine/native/runtime-release.json 存在且为合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schemaVersion !== 1 || !parsed.platforms || typeof parsed.platforms !== 'object') {
    throw fail(EXIT.ENV, 'release-manifest', `发版清单格式非法：${target}`, '需要 schemaVersion: 1、version 与 platforms 字段');
  }
  return parsed;
}

export function resolveDownloadUrl(manifest, archiveFile, { mirror = null, env = process.env } = {}) {
  const file = String(archiveFile || '').trim();
  if (!file) throw fail(EXIT.ENV, 'release-manifest', '发版清单缺少归档文件名');
  let rawUrl;
  if (/^https?:\/\//i.test(file)) {
    rawUrl = file;
  } else {
    const mirrorUrl = (typeof mirror === 'string' && mirror.trim())
      || (typeof env?.BEIMING_R3D_MIRROR === 'string' && env.BEIMING_R3D_MIRROR.trim())
      || (typeof manifest.releaseBase === 'string' && manifest.releaseBase.trim())
      || '';
    if (!mirrorUrl) {
      throw fail(EXIT.ENV, 'no-mirror', '发版清单缺少 releaseBase，且未指定 --mirror 或 BEIMING_R3D_MIRROR');
    }
    rawUrl = `${mirrorUrl.replace(/\/+$/, '')}/${file.replace(/^\/+/, '')}`;
  }
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw fail(EXIT.USAGE, 'bad-url', `无效的下载地址：${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw fail(EXIT.USAGE, 'bad-url', `仅允许 http/https 下载地址，拒绝协议 ${u.protocol}`);
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname)) {
    throw fail(EXIT.USAGE, 'bad-url', `仅允许 https 或本机回环（localhost/127.0.0.1/[::1]）的 http 下载地址，拒绝明文地址 ${u.toString()}`);
  }
  return u.toString();
}

function inferFormatFromFile(filePath) {
  const low = String(filePath || '').toLowerCase();
  if (low.endsWith('.tar.zst') || low.endsWith('.tzst')) return 'zst';
  if (low.endsWith('.tar.gz') || low.endsWith('.tgz')) return 'gz';
  if (low.endsWith('.zip')) return 'zip';
  return null;
}

function selectArchiveFormat(entry, { format = 'auto', from = null, platform = process.platform } = {}) {
  const archives = entry?.archives && typeof entry.archives === 'object' ? entry.archives : {};
  if (!VALID_FORMATS.has(format)) {
    throw fail(EXIT.USAGE, 'bad-format', `不支持的归档格式：${format}`, '可选值为 auto、zst、gz 或 zip');
  }
  if (from) {
    const chosen = format === 'auto' ? (inferFormatFromFile(from) || 'gz') : format;
    return { format: chosen, spec: archives[chosen] ?? null };
  }
  if (format !== 'auto') {
    if (format === 'zst' && !supportsNodeZstd()) {
      throw fail(EXIT.ENV, 'no-zstd', '当前 Node.js 版本不支持内置 zstd 解压（需要 Node >= 22.15）', '升级 Node.js 或改用 --format gz');
    }
    return { format, spec: archives[format] ?? null };
  }
  const order = platform === 'win32'
    ? (supportsNodeZstd() ? ['zst', 'zip', 'gz'] : ['zip', 'gz'])
    : (supportsNodeZstd() ? ['zst', 'gz'] : ['gz']);
  for (const cand of order) {
    const spec = archives[cand];
    if (spec && typeof spec.file === 'string' && spec.file && typeof spec.sha256 === 'string' && HEX64.test(spec.sha256)) {
      return { format: cand, spec };
    }
  }
  // 没有任何已就绪的 sha256（pending-ci）：回退返回首选格式以便调用方区分 pending-ci
  const fallback = order.find(c => archives[c]) || order[0];
  return { format: fallback, spec: archives[fallback] ?? null };
}

function downloadWithSha256(url, destFile, { timeoutMs = DEFAULT_TIMEOUT_MS, redirectsLeft = MAX_REDIRECTS } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let activeRes = null;
    let activeOut = null;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      if (activeRes && !activeRes.destroyed) activeRes.destroy();
      if (activeOut && !activeOut.destroyed) activeOut.destroy();
      rejectPromise(err);
    };
    const req = transport.get(parsed, {
      agent: false,
      headers: { 'user-agent': 'beiming-engine-installer/1.0', connection: 'close' },
      timeout: timeoutMs,
    }, (res) => {
      activeRes = res;
      const code = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          finishErr(new Error(`重定向次数超过上限（>${MAX_REDIRECTS}）`));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsed).toString();
        } catch {
          finishErr(new Error(`非法重定向地址：${res.headers.location}`));
          return;
        }
        const nextParsed = new URL(nextUrl);
        try {
          assertSafeRedirect(parsed, nextParsed);
        } catch (err) {
          finishErr(err);
          return;
        }
        downloadWithSha256(nextUrl, destFile, { timeoutMs, redirectsLeft: redirectsLeft - 1 })
          .then((r) => { if (!settled) { settled = true; resolvePromise(r); } })
          .catch(finishErr);
        return;
      }
      if (code !== 200) {
        res.resume();
        finishErr(new Error(`HTTP ${code}（${url}）`));
        return;
      }
      const hash = createHash('sha256');
      let bytes = 0;
      const note = downloadNote(log, Number(res.headers['content-length']));
      const out = createWriteStream(destFile);
      activeOut = out;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        hash.update(chunk);
        note(bytes);
      });
      res.on('error', (err) => {
        finishErr(err);
      });
      out.on('error', (err) => {
        finishErr(err);
      });
      out.on('finish', () => {
        if (!settled) {
          settled = true;
          resolvePromise({ sha256: hash.digest('hex'), bytes });
        }
      });
      res.pipe(out);
    });
    req.on('timeout', () => {
      const err = new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`);
      req.destroy(err);
      finishErr(err);
    });
    req.on('error', finishErr);
  });
}

const MAX_TAR_META_BYTES = 1024 * 1024;
const MAX_TAR_ENTRIES = 10_000;
const MAX_TAR_TOTAL_BYTES = 1024 * 1024 * 1024;
const MAX_TAR_STREAM_BYTES = MAX_TAR_TOTAL_BYTES + MAX_TAR_ENTRIES * 1024 + 16 * 1024 * 1024;
const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024;
const OPEN_NEW_FILE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
const PS_EXPAND_ARCHIVE_SCRIPT = 'Expand-Archive -LiteralPath $env:PS_ZIP_ARCHIVE_PATH -DestinationPath $env:PS_ZIP_DEST_PATH -Force';
const PS_EXPAND_ARCHIVE_ENCODED = Buffer.from(PS_EXPAND_ARCHIVE_SCRIPT, 'utf16le').toString('base64');

let crc32FallbackTable = null;
function crc32Update(buf, prev = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf, prev >>> 0) >>> 0;
  }
  if (!crc32FallbackTable) {
    crc32FallbackTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crc32FallbackTable[n] = c >>> 0;
    }
  }
  let c = ((prev >>> 0) ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = crc32FallbackTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function hasAsciiControlChar(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertSafeArchiveEntryPath(rawEntry, archiveLabel, { rejectBackslash = true } = {}) {
  if (typeof rawEntry !== 'string' || rawEntry.length === 0) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含空路径条目`);
  }
  if (hasAsciiControlChar(rawEntry)) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含非法控制字符路径条目`);
  }
  if (rejectBackslash && rawEntry.includes('\\')) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的反斜杠路径条目：${rawEntry}`);
  }
  const norm = rejectBackslash ? rawEntry : rawEntry.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含绝对路径条目：${rawEntry}`);
  }
  const segs = norm.split('/').filter(Boolean);
  if (segs.includes('..')) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含路径穿越条目：${rawEntry}`);
  }
  if (segs.some(seg => /^[A-Za-z]:/.test(seg))) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的 Windows 盘符路径段：${rawEntry}`);
  }
}

function normalizeTarEntrySegments(rawPath, archiveLabel) {
  assertSafeArchiveEntryPath(rawPath, archiveLabel, { rejectBackslash: true });
  const segs = [];
  for (const seg of rawPath.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含路径穿越条目：${rawPath}`);
    }
    segs.push(seg);
  }
  return segs;
}

function assertSafeArchiveEntries(listing, archiveLabel) {
  const lines = String(listing || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const rawEntry of lines) {
    assertSafeArchiveEntryPath(rawEntry, archiveLabel, { rejectBackslash: false });
  }
}

function readTarCString(buf, start, end) {
  const nul = buf.indexOf(0, start);
  const stop = nul >= 0 && nul < end ? nul : end;
  return buf.subarray(start, stop).toString('utf8');
}

function parseTarOctal(buf, start, end, { allowEmpty = false } = {}) {
  // 严格按原始 ASCII 字节校验（仅允许 0x20、'0'..'7' 与尾随 0x00/0x20），绝不用 String.prototype.trim() 剥离 Unicode 空白符（如 NBSP）
  if (!(buf instanceof Uint8Array) || start < 0 || end > buf.length || start >= end) return null;
  let allZero = true;
  for (let i = start; i < end; i++) {
    if (buf[i] !== 0) { allZero = false; break; }
  }
  if (allZero) return allowEmpty ? 0 : null;

  let i = start;
  while (i < end && buf[i] === 0x20) i++;
  const digitStart = i;
  let val = 0;
  while (i < end && buf[i] >= 0x30 && buf[i] <= 0x37) {
    val = val * 8 + (buf[i] - 0x30);
    if (!Number.isSafeInteger(val)) return null;
    i++;
  }
  if (i === digitStart) return null;
  while (i < end) {
    const b = buf[i];
    if (b !== 0x00 && b !== 0x20) return null;
    i++;
  }
  return val;
}

function parseTarSize(hdr) {
  const first = hdr[124];
  if ((first & 0x80) !== 0) {
    // GNU base-256 仅支持非负整数（bit 6 为符号位）
    if ((first & 0x40) !== 0) return null;
    let n = BigInt(first & 0x7f);
    for (let i = 125; i < 136; i++) {
      n = (n << 8n) | BigInt(hdr[i]);
    }
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(n);
  }
  return parseTarOctal(hdr, 124, 136, { allowEmpty: true });
}

function verifyTarChecksum(hdr) {
  const stored = parseTarOctal(hdr, 148, 156);
  if (stored === null) return false;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i++) {
    const b = (i >= 148 && i < 156) ? 0x20 : hdr[i];
    unsignedSum += b;
    signedSum += b < 128 ? b : b - 256;
  }
  return stored === unsignedSum || stored === signedSum;
}

function parsePaxRecords(buf, archiveLabel, { isGlobal = false } = {}) {
  const out = {};
  let offset = 0;
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset);
    if (sp <= offset) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 包含损坏的 PAX 扩展头`);
    }
    const lenStr = buf.subarray(offset, sp).toString('ascii');
    if (!/^[0-9]+$/.test(lenStr)) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 记录长度非法`);
    }
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= (sp - offset + 1) || offset + recLen > buf.length) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 记录越界`);
    }
    if (buf[offset + recLen - 1] !== 0x0a) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 记录缺少换行符`);
    }
    const body = buf.subarray(sp + 1, offset + recLen - 1);
    const eq = body.indexOf(0x3d);
    if (eq <= 0) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 记录缺少键值分隔符`);
    }
    const key = body.subarray(0, eq).toString('utf8');
    const val = body.subarray(eq + 1).toString('utf8');
    if (key === 'linkpath') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的链接扩展头（PAX linkpath）`);
    }
    if (key.startsWith('GNU.sparse.')) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的稀疏文件扩展头（PAX ${key}）`);
    }
    if (isGlobal && (key === 'size' || key === 'path')) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 的 PAX 全局扩展头包含禁止的 ${key} 字段`);
    }
    if (key === 'path') {
      if (Object.hasOwn(out, 'path')) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 的 PAX 扩展头重复定义 path`);
      }
      out.path = val;
    } else if (key === 'size') {
      if (Object.hasOwn(out, 'size')) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 的 PAX 扩展头重复定义 size`);
      }
      if (!/^[0-9]+$/.test(val)) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX size 非法`);
      }
      const parsed = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX size 超出范围`);
      }
      out.size = parsed;
    }
    offset += recLen;
  }
  return out;
}

function createStreamReader(iterable, { maxStreamBytes = MAX_TAR_STREAM_BYTES, archiveLabel = 'archive' } = {}) {
  const iter = iterable[Symbol.asyncIterator]();
  const queue = [];
  let headOffset = 0;
  let buffered = 0;
  let totalRead = 0;
  let ended = false;

  async function fillTo(minBytes) {
    while (buffered < minBytes && !ended) {
      const { value, done } = await iter.next();
      if (done) {
        ended = true;
        break;
      }
      if (value && value.length > 0) {
        totalRead += value.length;
        if (totalRead > maxStreamBytes) {
          throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 解压流超出大小上限（>${maxStreamBytes} 字节）`);
        }
        queue.push(value);
        buffered += value.length;
      }
    }
  }

  async function readExact(n, { allowCleanEof = false } = {}) {
    if (n === 0) return Buffer.alloc(0);
    await fillTo(n);
    if (buffered === 0 && allowCleanEof) return null;
    if (buffered < n) return undefined;
    if (queue.length > 0 && queue[0].length - headOffset >= n) {
      const chunk = queue[0].subarray(headOffset, headOffset + n);
      headOffset += n;
      buffered -= n;
      if (headOffset === queue[0].length) {
        queue.shift();
        headOffset = 0;
      }
      return chunk;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = queue[0];
      const avail = cur.length - headOffset;
      const take = Math.min(avail, n - written);
      cur.copy(out, written, headOffset, headOffset + take);
      written += take;
      headOffset += take;
      buffered -= take;
      if (headOffset === cur.length) {
        queue.shift();
        headOffset = 0;
      }
    }
    return out;
  }

  async function skipExact(n) {
    let left = n;
    while (left > 0) {
      if (buffered === 0) {
        await fillTo(1);
        if (buffered === 0) return false;
      }
      const cur = queue[0];
      const avail = cur.length - headOffset;
      const drop = Math.min(avail, left);
      headOffset += drop;
      buffered -= drop;
      left -= drop;
      if (headOffset === cur.length) {
        queue.shift();
        headOffset = 0;
      }
    }
    return true;
  }

  async function copyExact(n, onChunk) {
    let left = n;
    while (left > 0) {
      if (buffered === 0) {
        await fillTo(1);
        if (buffered === 0) return false;
      }
      const cur = queue[0];
      const avail = cur.length - headOffset;
      const take = Math.min(avail, left);
      const slice = cur.subarray(headOffset, headOffset + take);
      headOffset += take;
      buffered -= take;
      left -= take;
      if (headOffset === cur.length) {
        queue.shift();
        headOffset = 0;
      }
      await onChunk(slice);
    }
    return true;
  }

  return { readExact, skipExact, copyExact };
}

function isPosixUstarMagic(hdr) {
  return hdr[257] === 0x75
    && hdr[258] === 0x73
    && hdr[259] === 0x74
    && hdr[260] === 0x61
    && hdr[261] === 0x72
    && hdr[262] === 0x00;
}

async function ensureSafeDir(stagingDir, realStagingRoot, dirSegs, archiveLabel) {
  let cur = stagingDir;
  for (const seg of dirSegs) {
    cur = join(cur, seg);
    let st = null;
    try {
      st = await lstat(cur);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
    }
    if (!st) {
      await mkdir(cur, { mode: 0o755 });
      st = await lstat(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目标路径祖先不是普通目录：${dirSegs.join('/')}`);
    }
    const realCur = await realpath(cur);
    const rel = relative(realStagingRoot, realCur);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目标目录越界：${dirSegs.join('/')}`);
    }
  }
  return cur;
}

async function writeAllToHandle(fh, chunk) {
  let off = 0;
  while (off < chunk.length) {
    const { bytesWritten } = await fh.write(chunk, off, chunk.length - off);
    if (bytesWritten <= 0) {
      throw new Error('写入解压文件返回 0 字节');
    }
    off += bytesWritten;
  }
}

async function processTarStream(stream, archiveLabel, {
  stagingDir = null,
  realStagingRoot: providedRealStagingRoot = null,
  platform = process.platform,
  maxEntries = MAX_TAR_ENTRIES,
  maxTotalBytes = MAX_TAR_TOTAL_BYTES,
  maxStreamBytes = MAX_TAR_STREAM_BYTES,
} = {}) {
  let realStagingRoot = providedRealStagingRoot;
  if (stagingDir && !realStagingRoot) {
    await mkdir(stagingDir, { recursive: true });
    realStagingRoot = await realpath(stagingDir);
  }
  const reader = createStreamReader(stream, { maxStreamBytes, archiveLabel });
  const seenPaths = new Map();
  let zeroBlocks = 0;
  let entryCount = 0;
  let totalExtractedBytes = 0;
  let pendingLongName = null;
  let pendingPax = null;

  while (true) {
    const hdr = await reader.readExact(512, { allowCleanEof: true });
    if (hdr === null) break;
    if (hdr === undefined) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} tar 头部被截断`);
    }
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (hdr[i] !== 0) { allZero = false; break; }
    }
    if (allZero) {
      if (pendingLongName !== null || pendingPax !== null) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 存在悬空的 tar 扩展头`);
      }
      zeroBlocks++;
      continue;
    }
    if (zeroBlocks >= 2) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 在 tar 结束标记后夹带额外数据`);
    }
    zeroBlocks = 0;

    if (!verifyTarChecksum(hdr)) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} tar 头部校验和无效`);
    }

    const typeByte = hdr[156];
    const typeFlag = String.fromCharCode(typeByte);
    const headerSize = parseTarSize(hdr);
    if (headerSize === null) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} tar 条目大小字段非法`);
    }
    const headerMode = parseTarOctal(hdr, 100, 108, { allowEmpty: true });
    if (headerMode === null) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} tar 条目权限字段非法`);
    }

    const rawName = readTarCString(hdr, 0, 100);
    // 仅精确匹配 POSIX 6 字节 magic "ustar\0" 才读取 prefix（bytes 345..500），绝不把 GNU oldgnu "ustar  \0" 误判为 POSIX ustar
    const prefix = isPosixUstarMagic(hdr) ? readTarCString(hdr, 345, 500) : '';
    const baseName = prefix ? `${prefix}/${rawName}` : rawName;
    const linkName = readTarCString(hdr, 157, 257);

    if (typeFlag === 'x') {
      if (pendingPax !== null) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 同一条目包含多条待生效 PAX 'x' 扩展头`);
      }
      if (pendingLongName !== null) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 禁止混用 PAX 'x' 与 GNU 'L' 扩展头`);
      }
      if (headerSize > MAX_TAR_META_BYTES) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 扩展头超出大小上限`);
      }
      const meta = await reader.readExact(headerSize);
      if (!meta) throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 扩展头被截断`);
      const pad = (512 - (headerSize % 512)) % 512;
      if (pad > 0 && !(await reader.skipExact(pad))) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 填充字节被截断`);
      }
      pendingPax = parsePaxRecords(meta, archiveLabel, { isGlobal: false });
      continue;
    }

    if (typeFlag === 'g') {
      if (pendingPax !== null || pendingLongName !== null) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 在待生效扩展头与目标条目之间夹带 PAX 'g' 全局头`);
      }
      if (headerSize > MAX_TAR_META_BYTES) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 全局扩展头超出大小上限`);
      }
      const meta = await reader.readExact(headerSize);
      if (!meta) throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 全局扩展头被截断`);
      const pad = (512 - (headerSize % 512)) % 512;
      if (pad > 0 && !(await reader.skipExact(pad))) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 全局扩展头填充字节被截断`);
      }
      // 全局头禁止携带 size/path/linkpath/GNU.sparse.*，其余无关元数据（如 git archive comment）安全忽略
      parsePaxRecords(meta, archiveLabel, { isGlobal: true });
      continue;
    }

    if (typeFlag === 'L') {
      if (pendingLongName !== null) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 同一条目包含多条待生效 GNU 'L' 扩展头`);
      }
      if (pendingPax !== null) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 禁止混用 PAX 'x' 与 GNU 'L' 扩展头`);
      }
      if (headerSize <= 0 || headerSize > MAX_TAR_META_BYTES) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 头大小非法`);
      }
      const nameBuf = await reader.readExact(headerSize);
      if (!nameBuf) throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 被截断`);
      const pad = (512 - (headerSize % 512)) % 512;
      if (pad > 0 && !(await reader.skipExact(pad))) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 填充字节被截断`);
      }
      let end = nameBuf.length;
      while (end > 0 && nameBuf[end - 1] === 0) end--;
      const longName = nameBuf.subarray(0, end).toString('utf8');
      if (!longName) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含空的 GNU LongName 路径`);
      }
      pendingLongName = longName;
      continue;
    }

    if (typeFlag === 'K') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的链接条目（GNU LongLink）`);
    }

    const effectivePath = pendingPax?.path ?? pendingLongName ?? baseName;
    const effectiveSize = pendingPax?.size ?? headerSize;
    pendingLongName = null;
    pendingPax = null;

    if (typeFlag === '2') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的符号链接条目：${effectivePath}`);
    }
    if (typeFlag === '1') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的硬链接条目：${effectivePath}`);
    }
    if (typeByte !== 0 && typeFlag !== '0' && typeFlag !== '5') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的非常规 tar 条目类型（${typeFlag}）：${effectivePath}`);
    }
    if (linkName.length > 0) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 常规条目携带禁止的链接目标：${effectivePath}`);
    }

    // Tar 目录条目（typeflag '5' 或旧 V7/常规条目以 '/' 结尾）必须零大小，防止夹带隐藏内容
    const isDirEntry = typeFlag === '5'
      || ((typeByte === 0 || typeFlag === '0') && (rawName.endsWith('/') || baseName.endsWith('/') || effectivePath.endsWith('/')));
    if (isDirEntry && (headerSize !== 0 || effectiveSize !== 0)) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目录条目携带禁止的非零大小：${effectivePath}`);
    }

    // 独立校验 rawName、prefix 与合成路径，防止拼接掩盖绝对路径、反斜杠、Windows 盘符或控制字符
    if (rawName.length > 0) {
      assertSafeArchiveEntryPath(rawName, archiveLabel, { rejectBackslash: true });
    }
    if (prefix.length > 0) {
      assertSafeArchiveEntryPath(prefix, archiveLabel, { rejectBackslash: true });
    }
    const segs = normalizeTarEntrySegments(effectivePath, archiveLabel);

    if (entryCount + 1 > maxEntries) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 条目数超出上限（>${maxEntries}）`);
    }
    if (totalExtractedBytes + effectiveSize > maxTotalBytes) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 解压总字节数超出上限（>${maxTotalBytes}）`);
    }

    // 检查祖先目录不能与已落盘普通文件冲突
    for (let i = 1; i < segs.length; i++) {
      const ancKey = segs.slice(0, i).join('/');
      if (seenPaths.get(ancKey) === 'file') {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 路径祖先与已有普通文件冲突：${effectivePath}`);
      }
      seenPaths.set(ancKey, 'dir');
    }

    const normKey = segs.join('/');
    if (isDirEntry) {
      if (normKey.length > 0) {
        if (seenPaths.get(normKey) === 'file') {
          throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目录条目与已有普通文件冲突：${effectivePath}`);
        }
        seenPaths.set(normKey, 'dir');
        if (stagingDir) {
          await ensureSafeDir(stagingDir, realStagingRoot, segs, archiveLabel);
        }
      }
    } else {
      if (segs.length === 0) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 文件路径无效：${effectivePath}`);
      }
      if (seenPaths.has(normKey)) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含重复或冲突的文件路径条目：${effectivePath}`);
      }
      seenPaths.set(normKey, 'file');

      const pad = (512 - (effectiveSize % 512)) % 512;
      if (stagingDir) {
        const parentDir = await ensureSafeDir(stagingDir, realStagingRoot, segs.slice(0, -1), archiveLabel);
        const targetPath = join(parentDir, segs[segs.length - 1]);
        const relTarget = relative(stagingDir, targetPath);
        if (relTarget === '..' || relTarget.startsWith(`..${sep}`) || isAbsolute(relTarget)) {
          throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目标文件越界：${effectivePath}`);
        }
        const fileMode = (headerMode & 0o111) ? 0o755 : 0o644;
        let fh;
        try {
          fh = await open(targetPath, OPEN_NEW_FILE_FLAGS, fileMode);
        } catch (e) {
          if (e?.code === 'EEXIST' || e?.code === 'ELOOP' || e?.code === 'EISDIR') {
            throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目标文件已存在或为非法链接（拒绝覆写）：${effectivePath}`);
          }
          throw e;
        }
        try {
          if (effectiveSize > 0) {
            const ok = await reader.copyExact(effectiveSize, chunk => writeAllToHandle(fh, chunk));
            if (!ok) {
              throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 数据块被截断：${effectivePath}`);
            }
          }
          if (platform !== 'win32') {
            await fh.chmod(fileMode);
          }
        } finally {
          await fh.close();
        }
        if (pad > 0 && !(await reader.skipExact(pad))) {
          throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 数据填充块被截断：${effectivePath}`);
        }
      } else {
        const paddedSize = effectiveSize === 0 ? 0 : effectiveSize + pad;
        if (paddedSize > 0 && !(await reader.skipExact(paddedSize))) {
          throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 数据块被截断：${effectivePath}`);
        }
      }
    }

    totalExtractedBytes += effectiveSize;
    entryCount++;
  }

  if (pendingLongName !== null || pendingPax !== null) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 末尾存在悬空的 tar 扩展头`);
  }
  if (entryCount === 0) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 不包含任何有效条目`);
  }
}

async function readGzipExactAt(fh, position, length, archiveLabel) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (bytesRead === 0) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档读取越界或被截断（${archiveLabel}）`);
    }
    total += bytesRead;
  }
  return buf;
}

async function parseSingleMemberGzipHeader(fh, fileSize, archiveLabel) {
  if (fileSize < 18) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 gzip 归档（${archiveLabel}）：文件长度不足`);
  }
  const fixed = await readGzipExactAt(fh, 0, 10, archiveLabel);
  if (fixed[0] !== 0x1f || fixed[1] !== 0x8b || fixed[2] !== 0x08) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 gzip 归档头部（${archiveLabel}）`);
  }
  const flg = fixed[3];
  if ((flg & 0xe0) !== 0) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档包含非法保留标志位（${archiveLabel}）`);
  }
  const headerChunks = [fixed];
  let pos = 10;
  const maxHeaderEnd = Math.min(fileSize - 8, MAX_TAR_META_BYTES);

  const readCStringField = async () => {
    while (pos < maxHeaderEnd) {
      const want = Math.min(256, maxHeaderEnd - pos);
      const chunk = await readGzipExactAt(fh, pos, want, archiveLabel);
      const nul = chunk.indexOf(0);
      if (nul >= 0) {
        headerChunks.push(chunk.subarray(0, nul + 1));
        pos += nul + 1;
        return;
      }
      headerChunks.push(chunk);
      pos += chunk.length;
    }
    throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档头部字符串字段未终止或超限（${archiveLabel}）`);
  };

  if ((flg & 0x04) !== 0) {
    if (pos + 2 > maxHeaderEnd) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档 FEXTRA 头部被截断（${archiveLabel}）`);
    }
    const xlenBuf = await readGzipExactAt(fh, pos, 2, archiveLabel);
    const xlen = xlenBuf.readUInt16LE(0);
    headerChunks.push(xlenBuf);
    pos += 2;
    if (pos + xlen > maxHeaderEnd) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档 FEXTRA 载荷越界（${archiveLabel}）`);
    }
    if (xlen > 0) {
      headerChunks.push(await readGzipExactAt(fh, pos, xlen, archiveLabel));
      pos += xlen;
    }
  }
  if ((flg & 0x08) !== 0) await readCStringField();
  if ((flg & 0x10) !== 0) await readCStringField();
  if ((flg & 0x02) !== 0) {
    if (pos + 2 > fileSize - 8) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档 FHCRC 头部被截断（${archiveLabel}）`);
    }
    const crcBuf = await readGzipExactAt(fh, pos, 2, archiveLabel);
    const expectedCrc16 = crcBuf.readUInt16LE(0);
    const actualCrc16 = crc32Update(Buffer.concat(headerChunks)) & 0xffff;
    if (actualCrc16 !== expectedCrc16) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档头部 CRC16 校验失败（${archiveLabel}）`);
    }
    pos += 2;
  }
  if (pos + 8 > fileSize) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档长度不足（${archiveLabel}）`);
  }
  return pos;
}

async function runSingleMemberTarGz(gzPath, archiveLabel, options = {}) {
  const maxStreamBytes = options.maxStreamBytes ?? MAX_TAR_STREAM_BYTES;
  const fh = await open(gzPath, 'r');
  let src = null;
  let inflate = null;
  try {
    const { size: fileSize } = await fh.stat();
    const headerLen = await parseSingleMemberGzipHeader(fh, fileSize, archiveLabel);
    let realStagingRoot = options.realStagingRoot ?? null;
    if (options.stagingDir && !realStagingRoot) {
      await mkdir(options.stagingDir, { recursive: true });
      realStagingRoot = await realpath(options.stagingDir);
    }
    let streamError = null;
    const onStreamError = (err) => {
      if (err && !streamError) streamError = err;
    };
    src = createReadStream(gzPath, { start: headerLen });
    inflate = zlib.createInflateRaw();
    // 必须先于 pipe 与任何 await 同步绑定 error 监听，避免损坏流在消费者挂上前崩溃进程
    src.on('error', (err) => {
      onStreamError(err);
      if (!inflate.destroyed) inflate.destroy(err);
    });
    inflate.on('error', onStreamError);
    src.pipe(inflate);

    let crc = 0;
    let rawUncompressedBytes = 0;
    async function* monitoredTarStream() {
      if (streamError) throw streamError;
      for await (const chunk of inflate) {
        rawUncompressedBytes += chunk.length;
        if (rawUncompressedBytes > maxStreamBytes) {
          throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 解压流超出大小上限（>${maxStreamBytes} 字节）`);
        }
        crc = crc32Update(chunk, crc);
        yield chunk;
      }
      if (streamError) throw streamError;
    }

    await processTarStream(monitoredTarStream(), archiveLabel, { ...options, realStagingRoot });
    if (streamError) throw streamError;

    // 严格拒绝多段拼接 gzip 流或尾随垃圾字节：单段成员必须在 headerLen + deflateBytes + 8 字节处精确到达 EOF
    const trailerOffset = headerLen + inflate.bytesWritten;
    if (trailerOffset + 8 > fileSize) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档尾部被截断（${archiveLabel}）`);
    }
    if (trailerOffset + 8 < fileSize) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 包含禁止的多段拼接 gzip 流或尾随数据`);
    }
    const trailer = await readGzipExactAt(fh, trailerOffset, 8, archiveLabel);
    const expectedCrc = trailer.readUInt32LE(0);
    const expectedIsize = trailer.readUInt32LE(4);
    const actualIsize = Number(BigInt(rawUncompressedBytes) & 0xffffffffn);
    if ((crc >>> 0) !== expectedCrc || actualIsize !== expectedIsize) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `gzip 归档完整性校验失败（CRC32/ISIZE 不匹配：${archiveLabel}）`);
    }
  } catch (e) {
    if (e?.exitCode === EXIT.CONTRACT) throw e;
    throw fail(EXIT.CONTRACT, 'archive-extract', `无法解析 tar.gz 归档（${archiveLabel}）：${e?.message || e}`);
  } finally {
    if (src && inflate) src.unpipe(inflate);
    src?.destroy();
    inflate?.destroy();
    await fh.close();
  }
}

export async function assertSafeTarFile(tarPath, archiveLabel = basename(tarPath)) {
  const src = createReadStream(tarPath);
  try {
    await processTarStream(src, archiveLabel, { stagingDir: null });
  } catch (e) {
    if (e?.exitCode === EXIT.CONTRACT) throw e;
    throw fail(EXIT.CONTRACT, 'archive-extract', `无法校验 tar 归档（${archiveLabel}）：${e?.message || e}`);
  } finally {
    src.destroy();
  }
}

export async function assertSafeTarGzFile(gzPath, archiveLabel = basename(gzPath), options = {}) {
  await runSingleMemberTarGz(gzPath, archiveLabel, { ...options, stagingDir: null });
}

export async function extractTarGzFile(gzPath, stagingDir, archiveLabel = basename(gzPath), options = {}) {
  await runSingleMemberTarGz(gzPath, archiveLabel, { ...options, stagingDir });
}

export async function assertSafeTarZstFile(zstPath, archiveLabel = basename(zstPath), options = {}) {
  await extractTarZstFile(zstPath, null, archiveLabel, options);
}

export async function extractTarZstFile(zstPath, stagingDir, archiveLabel = basename(zstPath), options = {}) {
  if (!supportsNodeZstd()) {
    throw fail(EXIT.ENV, 'no-zstd', '当前 Node.js 不支持内置 zstd 解压（需要 Node >= 22.15）', '升级 Node.js 或使用 --format gz');
  }
  let fh = null;
  let src = null;
  let zstd = null;
  try {
    fh = await open(zstPath, 'r');
    const { size: fileSize } = await fh.stat();
    let realStagingRoot = options.realStagingRoot ?? null;
    if (stagingDir && !realStagingRoot) {
      await mkdir(stagingDir, { recursive: true });
      realStagingRoot = await realpath(stagingDir);
    }
    let streamError = null;
    const onStreamError = (err) => {
      if (err && !streamError) streamError = err;
    };
    src = fh.createReadStream({ autoClose: false });
    zstd = zlib.createZstdDecompress();
    // 必须先于 pipe 与任何 await 同步绑定 error 监听，避免损坏流在消费者挂上前崩溃进程
    src.on('error', (err) => {
      onStreamError(err);
      if (!zstd.destroyed) zstd.destroy(err);
    });
    zstd.on('error', onStreamError);
    src.pipe(zstd);
    await processTarStream(zstd, archiveLabel, { ...options, stagingDir, realStagingRoot });
    if (streamError) throw streamError;
    if (zstd.bytesWritten !== fileSize) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `zstd 归档字节长度不匹配（${archiveLabel}：已解 ${zstd.bytesWritten} / 文件 ${fileSize}）`);
    }
  } catch (e) {
    if (e?.exitCode === EXIT.CONTRACT) throw e;
    throw fail(EXIT.CONTRACT, 'archive-extract', `zstd 解压失败（${archiveLabel}）：${e?.message || e}`);
  } finally {
    if (src && zstd) src.unpipe(zstd);
    src?.destroy();
    zstd?.destroy();
    await fh?.close();
  }
}

async function readExactAt(fh, position, length, archiveLabel) {
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const { bytesRead } = await fh.read(buf, total, length - total, position + total);
    if (bytesRead === 0) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `zip 归档读取越界或被截断（${archiveLabel}）`);
    }
    total += bytesRead;
  }
  return buf;
}

export async function assertSafeZipFile(zipPath, archiveLabel = basename(zipPath)) {
  const fh = await open(zipPath, 'r');
  try {
    const { size: fileSize } = await fh.stat();
    if (fileSize < 22) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 zip 归档（${archiveLabel}）：文件长度不足`);
    }
    const tailSize = Math.min(fileSize, 22 + 65535);
    const tailOffset = fileSize - tailSize;
    const tailBuf = await readExactAt(fh, tailOffset, tailSize, archiveLabel);

    let eocdRel = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailSize) {
          eocdRel = i;
          break;
        }
      }
    }
    if (eocdRel < 0) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 zip 归档（${archiveLabel}）：找不到中央目录结束记录`);
    }
    const eocdOffset = tailOffset + eocdRel;
    let diskNum = tailBuf.readUInt16LE(eocdRel + 4);
    let cdDisk = tailBuf.readUInt16LE(eocdRel + 6);
    let entriesOnDisk = tailBuf.readUInt16LE(eocdRel + 8);
    let totalEntries = tailBuf.readUInt16LE(eocdRel + 10);
    let cdSize = tailBuf.readUInt32LE(eocdRel + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdRel + 16);

    if (
      diskNum === 0xffff || cdDisk === 0xffff || entriesOnDisk === 0xffff
      || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
    ) {
      if (eocdOffset < 20) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 ZIP64 归档（${archiveLabel}）：缺少定位记录`);
      }
      const loc = await readExactAt(fh, eocdOffset - 20, 20, archiveLabel);
      if (loc.readUInt32LE(0) !== 0x07064b50) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 ZIP64 归档（${archiveLabel}）：定位签名不符`);
      }
      const z64OffBig = loc.readBigUInt64LE(8);
      if (z64OffBig > BigInt(fileSize - 56)) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 ZIP64 归档（${archiveLabel}）：目录记录偏移越界`);
      }
      const z64 = await readExactAt(fh, Number(z64OffBig), 56, archiveLabel);
      if (z64.readUInt32LE(0) !== 0x06064b50) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 ZIP64 归档（${archiveLabel}）：目录记录签名不符`);
      }
      diskNum = z64.readUInt32LE(16);
      cdDisk = z64.readUInt32LE(20);
      const entriesDiskBig = z64.readBigUInt64LE(24);
      const totalBig = z64.readBigUInt64LE(32);
      const cdSizeBig = z64.readBigUInt64LE(40);
      const cdOffBig = z64.readBigUInt64LE(48);
      if (
        entriesDiskBig > BigInt(Number.MAX_SAFE_INTEGER) || totalBig > BigInt(Number.MAX_SAFE_INTEGER)
        || cdSizeBig > BigInt(MAX_ZIP_CD_BYTES) || cdOffBig > BigInt(fileSize)
      ) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `ZIP64 中央目录超出安全范围（${archiveLabel}）`);
      }
      entriesOnDisk = Number(entriesDiskBig);
      totalEntries = Number(totalBig);
      cdSize = Number(cdSizeBig);
      cdOffset = Number(cdOffBig);
    }

    if (diskNum !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `不支持多卷 zip 归档（${archiveLabel}）`);
    }
    if (totalEntries <= 0 || cdSize <= 0 || cdSize > MAX_ZIP_CD_BYTES || cdOffset < 0 || cdOffset + cdSize > eocdOffset) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `无效的 zip 中央目录范围（${archiveLabel}）`);
    }

    const cdBuf = await readExactAt(fh, cdOffset, cdSize, archiveLabel);
    let pos = 0;
    for (let idx = 0; idx < totalEntries; idx++) {
      if (pos + 46 > cdSize || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 中央目录条目损坏（${archiveLabel}）`);
      }
      const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
      const hostOs = versionMadeBy >> 8;
      const compSize32 = cdBuf.readUInt32LE(pos + 20);
      const uncompSize32 = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttr = cdBuf.readUInt32LE(pos + 38);
      let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

      if (pos + 46 + nameLen + extraLen + commentLen > cdSize) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 中央目录条目越界（${archiveLabel}）`);
      }
      const entryName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
      const extraBuf = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

      let unresolvedZip64Offset = localHeaderOffset === 0xffffffff;
      let epos = 0;
      while (epos + 4 <= extraBuf.length) {
        const headerId = extraBuf.readUInt16LE(epos);
        const dataSize = extraBuf.readUInt16LE(epos + 2);
        if (epos + 4 + dataSize > extraBuf.length) break;
        const data = extraBuf.subarray(epos + 4, epos + 4 + dataSize);
        if (headerId === 0x0001 && unresolvedZip64Offset) {
          let zoff = 0;
          if (uncompSize32 === 0xffffffff) zoff += 8;
          if (compSize32 === 0xffffffff) zoff += 8;
          if (zoff + 8 <= data.length) {
            const offBig = data.readBigUInt64LE(zoff);
            if (offBig > BigInt(cdOffset)) {
              throw fail(EXIT.CONTRACT, 'archive-extract', `zip 条目 ZIP64 本地头偏移越界（${archiveLabel}）`);
            }
            localHeaderOffset = Number(offBig);
            unresolvedZip64Offset = false;
          }
        } else if (headerId === 0x7075 && dataSize >= 5) {
          const unicodePath = data.subarray(5).toString('utf8');
          assertSafeArchiveEntryPath(unicodePath, archiveLabel, { rejectBackslash: false });
        }
        epos += 4 + dataSize;
      }
      if (unresolvedZip64Offset) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 条目缺少有效的 ZIP64 本地头偏移（${archiveLabel}）：${entryName}`);
      }

      const unixMode = (externalAttr >>> 16) & 0xffff;
      const fileType = unixMode & 0o170000;
      if (fileType === 0o120000) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的符号链接条目：${entryName}`);
      }
      if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的非常规 zip 条目类型：${entryName}`);
      }
      if ((hostOs === 0 || hostOs === 10 || hostOs === 11 || hostOs === 14) && (externalAttr & 0x0400) !== 0) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的链接/重解析点条目：${entryName}`);
      }

      assertSafeArchiveEntryPath(entryName, archiveLabel, { rejectBackslash: false });

      if (localHeaderOffset < 0 || localHeaderOffset + 30 > cdOffset) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 本地文件头偏移越界（${archiveLabel}）：${entryName}`);
      }
      const lfh = await readExactAt(fh, localHeaderOffset, 30, archiveLabel);
      if (lfh.readUInt32LE(0) !== 0x04034b50) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 本地文件头签名无效（${archiveLabel}）：${entryName}`);
      }
      const lfhNameLen = lfh.readUInt16LE(26);
      if (localHeaderOffset + 30 + lfhNameLen > cdOffset) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 本地文件头路径越界（${archiveLabel}）：${entryName}`);
      }
      const lfhName = (await readExactAt(fh, localHeaderOffset + 30, lfhNameLen, archiveLabel)).toString('utf8');
      if (lfhName !== entryName) {
        throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 本地头与中央目录路径不一致：${lfhName}`);
      }

      pos += 46 + nameLen + extraLen + commentLen;
    }

    if (pos !== cdSize) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `zip 中央目录存在未解析尾随字节（${archiveLabel}）`);
    }
  } finally {
    await fh.close();
  }
}

export function buildPowerShellExpandInvocation(archivePath, stagingDir, env = process.env) {
  if (String(archivePath || '').includes('\0') || String(stagingDir || '').includes('\0')) {
    throw fail(EXIT.CONTRACT, 'archive-path', '解压路径包含非法空字符');
  }
  return {
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', PS_EXPAND_ARCHIVE_ENCODED],
    env: {
      ...env,
      PS_ZIP_ARCHIVE_PATH: archivePath,
      PS_ZIP_DEST_PATH: stagingDir,
    },
  };
}

export async function assertStagingNoEscape(stagingDir) {
  const realRoot = await realpath(stagingDir);
  const walk = async (cur) => {
    const entries = await readdir(cur, { withFileTypes: true });
    for (const ent of entries) {
      const full = join(cur, ent.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        throw fail(EXIT.CONTRACT, 'archive-path', `解压目录包含禁止的符号链接：${relative(stagingDir, full)}`);
      }
      if (!st.isFile() && !st.isDirectory()) {
        throw fail(EXIT.CONTRACT, 'archive-path', `解压目录包含禁止的非常规文件条目：${relative(stagingDir, full)}`);
      }
      if (st.isFile() && st.nlink > 1) {
        throw fail(EXIT.CONTRACT, 'archive-path', `解压目录包含禁止的硬链接条目：${relative(stagingDir, full)}`);
      }
      const realFull = await realpath(full);
      const rel = relative(realRoot, realFull);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw fail(EXIT.CONTRACT, 'archive-path', `解压目录包含越界条目：${relative(stagingDir, full)}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(stagingDir);
}

export async function extractArchive(archivePath, format, stagingDir, _workDir, { run = runQuick, platform = process.platform, env = process.env } = {}) {
  await mkdir(stagingDir, { recursive: true });
  const label = basename(archivePath);
  if (format === 'zst') {
    await extractTarZstFile(archivePath, stagingDir, label, { platform });
  } else if (format === 'gz') {
    await extractTarGzFile(archivePath, stagingDir, label, { platform });
  } else if (format === 'zip') {
    const tar = tarBin(platform, env);
    await assertSafeZipFile(archivePath, label);
    let list = null;
    try {
      list = run(tar, ['-tf', archivePath], { timeoutMs: 30_000, label: 'tar -tf' });
    } catch (e) {
      if (platform !== 'win32') {
        throw fail(EXIT.CONTRACT, 'archive-extract', `无法解包 zip 归档（${label}）：${e?.message || e}`);
      }
    }
    if (list && list.status === 0) {
      assertSafeArchiveEntries(list.stdout, label);
      const ext = run(tar, ['-xf', archivePath, '-C', stagingDir], { timeoutMs: 180_000, label: 'tar -xf' });
      if (ext.status !== 0) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `zip 解包失败（${label}）：${(ext.stderr || ext.stdout || '').trim()}`);
      }
    } else if (platform === 'win32') {
      const psInv = buildPowerShellExpandInvocation(archivePath, stagingDir, env);
      const ps = run('powershell', psInv.args, { env: psInv.env, timeoutMs: 180_000, label: 'powershell Expand-Archive' });
      if (ps.status !== 0) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `PowerShell 解压 zip 失败：${(ps.stderr || ps.stdout || '').trim()}`);
      }
    } else {
      throw fail(EXIT.CONTRACT, 'archive-extract', `无法解包 zip 归档（${label}）：${(list?.stderr || list?.stdout || '').trim()}`);
    }
  } else {
    throw fail(EXIT.USAGE, 'bad-format', `未知归档格式：${format}`);
  }
  await assertStagingNoEscape(stagingDir);

  // 允许归档根目录直出 bin/ + share/，也兼容单层包装目录 <top>/bin/ + <top>/share/
  if (existsSync(join(stagingDir, 'bin'))) return stagingDir;
  const kids = (await readdir(stagingDir, { withFileTypes: true })).filter(e => !e.name.startsWith('.'));
  if (kids.length === 1 && kids[0].isDirectory() && existsSync(join(stagingDir, kids[0].name, 'bin'))) {
    return join(stagingDir, kids[0].name);
  }
  throw fail(EXIT.CONTRACT, 'archive-layout', `归档 ${label} 缺少 bin/ 目录`);
}

async function verifyInstalledDir(destDir, manifest, entry, expectedArchiveSha256, { platform = process.platform } = {}) {
  const markPath = join(destDir, INSTALL_MARK);
  if (!existsSync(markPath)) return null;
  let meta;
  try {
    meta = JSON.parse(await readFile(markPath, 'utf8'));
  } catch {
    return null;
  }
  if (!meta || typeof meta !== 'object' || meta.installMode !== 'release') return null;
  if (meta.version !== manifest.version || meta.sourceTree !== manifest.sourceTree) return null;
  if (expectedArchiveSha256 && meta.archiveSha256 && meta.archiveSha256 !== expectedArchiveSha256) return null;

  const binName = entry.binaryName || binaryFileName(manifest.binaryName || DEFAULT_BINARY_NAME, platform);
  const libName = entry.bundleLibName || bundleLibName(platform);
  const exe = join(destDir, 'bin', binName);
  const libFile = join(destDir, 'bin', libName);
  const shareDir = join(destDir, 'share', 'beiming_r3d');
  const versionFile = join(shareDir, 'VERSION');
  const sdkDir = join(shareDir, 'sdk');
  const themeFile = join(shareDir, THEME_ASSET);
  if (!existsSync(exe) || !existsSync(libFile) || !existsSync(versionFile) || !existsSync(sdkDir) || !existsSync(themeFile)) {
    return null;
  }
  try {
    const { text: verText } = await readRegularTextFile(versionFile);
    if (verText !== manifest.version) return null;
    const binSha = await sha256RegularFile(exe);
    if (binSha !== entry.binarySha256 || binSha !== meta.binarySha256) return null;
    const libSha = await sha256RegularFile(libFile);
    if (libSha !== entry.bundleSha256 || libSha !== meta.bundleSha256) return null;
    const sdkSha = hashSdkTree(sdkDir);
    if (sdkSha !== meta.sdkSha256 || (HEX64.test(entry.sdkSha256 || '') && sdkSha !== entry.sdkSha256)) return null;
    const themeSha = await sha256RegularFile(themeFile);
    if (themeSha !== meta.themeSha256 || (HEX64.test(entry.themeSha256 || '') && themeSha !== entry.themeSha256)) return null;
    return { exe, binarySha256: binSha, bundleSha256: libSha, sdkSha256: sdkSha, themeSha256: themeSha, archiveSha256: meta.archiveSha256 ?? null };
  } catch {
    return null;
  }
}

function postinstallSkip(reason, message, extra = {}) {
  log(`提示：${message}`);
  return { status: 'skipped', reason, installed: false, cached: false, postinstall: true, ...extra };
}

export const R3D_RIGHTS_HOLD_CODE = 'rights.r3d-distribution-suspended';
export const R3D_RIGHTS_HOLD_REASON = 'rights-hold';

const isR3dDistributionSuspended = () => true;

export async function installRuntime(options = {}) {
  if (isR3dDistributionSuspended()) {
    if (options?.postinstall) {
      return postinstallSkip(
        R3D_RIGHTS_HOLD_REASON,
        'B 路线原生运行时（beiming-r3d）因权利核验已暂停自动拉取，已跳过且不影响 A/C/D 路线与主包安装',
      );
    }
    throw new CliError(
      R3D_RIGHTS_HOLD_CODE,
      'B 路线原生运行时（beiming-r3d）因权利核验已暂停公开归档分发与自动拉取；商业与默认出片请使用已清权 A/C/D 路线',
      {
        hint: '请改用已清权 A / C / D 路线（如 beiming new c my-film）或内置 beiming-for3d；权利核验期间禁止自动拉取未清权 B 归档。',
        exitCode: EXIT.CONTRACT,
      },
    );
  }
  try {
    return await installRuntimeImpl(options);
  } catch (e) {
    if (options?.postinstall) {
      const reason = e?.code === 'usage.bad-url' ? 'invalid-mirror'
        : (e?.code === 'EACCES' || e?.code === 'EPERM' || e?.code === 'EROFS') ? 'cache-unwritable'
        : 'postinstall-error';
      return postinstallSkip(
        reason,
        `自动安装预编译运行时失败（${e?.message || e}），已跳过且不阻断主包安装；需要 B 路线时请运行 beiming install r3d`,
      );
    }
    throw e;
  }
}

async function installRuntimeImpl({
  manifestPath = RELEASE_MANIFEST_PATH,
  manifest = null,
  root = REPO_ROOT,
  mirror = null,
  from = null,
  dest = null,
  platform = process.platform,
  arch = process.arch,
  releasePlatform = null,
  format = 'auto',
  force = false,
  dryRun = false,
  postinstall = false,
  env = process.env,
  timeoutMs = null,
  run = runQuick,
  renameFn = rename,
} = {}) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : (postinstall ? POSTINSTALL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (postinstall) {
    if (isTruthyFlag(env?.BEIMING_SKIP_R3D_INSTALL)) {
      return postinstallSkip('skip-env', `检测到 BEIMING_SKIP_R3D_INSTALL，已跳过原生运行时预编译包下载；需要 B 路线时：${BUILD_HINT}`);
    }
    if (isTruthyFlag(env?.CI)) {
      return postinstallSkip('ci-env', `检测到 CI 环境，已跳过原生运行时预编译包下载；需要 B 路线时：${BUILD_HINT}`);
    }
  }

  let relManifest;
  try {
    relManifest = manifest ?? await loadReleaseManifest(manifestPath, { root });
  } catch (e) {
    if (postinstall) return postinstallSkip('manifest-unavailable', `无法读取发版清单，已跳过自动安装（${e?.message || e}）`);
    throw e;
  }

  const relPlat = normalizeReleasePlatform(releasePlatform || releasePlatformKey(platform, arch));
  const entry = relManifest.platforms?.[relPlat];
  if (!entry || typeof entry !== 'object') {
    if (postinstall) {
      return postinstallSkip('unsupported-platform', `当前平台 ${relPlat} 暂无预编译运行时包，已跳过；需要 B 路线时：${BUILD_HINT}`, { platform: relPlat });
    }
    throw fail(EXIT.ENV, 'unsupported-platform', `发版清单不含当前平台 ${relPlat}`, BUILD_HINT);
  }

  const resolvedDest = resolve(dest || defaultReleaseDest(relManifest.version, { env, platform, arch, releasePlatform: relPlat }));
  const { format: chosenFormat, spec: archiveSpec } = selectArchiveFormat(entry, { format, from, platform });
  const archiveShaReady = typeof archiveSpec?.sha256 === 'string' && HEX64.test(archiveSpec.sha256);
  const binaryShaReady = typeof entry.binarySha256 === 'string' && HEX64.test(entry.binarySha256);
  const bundleShaReady = typeof entry.bundleSha256 === 'string' && HEX64.test(entry.bundleSha256);

  if (!archiveShaReady || !binaryShaReady || !bundleShaReady) {
    if (postinstall) {
      return postinstallSkip('pending-release', `当前版本 ${relManifest.version}（${relPlat}）预编译包尚未发布（${entry.status || 'pending-ci'}），已跳过；需要 B 路线时：${BUILD_HINT}`, { platform: relPlat, version: relManifest.version, dest: resolvedDest });
    }
    if (dryRun) {
      return { status: 'pending-release', dryRun: true, installed: false, cached: false, platform: relPlat, version: relManifest.version, dest: resolvedDest };
    }
    throw fail(EXIT.ENV, 'release-pending', `当前版本 ${relManifest.version}（${relPlat}）的发版校验和尚未就绪（${entry.status || 'pending-ci'}）`, BUILD_HINT);
  }

  // 幂等缓存命中检查：已安装且校验完全一致则零网络请求直接返回
  if (!force) {
    const existing = await verifyInstalledDir(resolvedDest, relManifest, entry, archiveSpec.sha256, { platform });
    if (existing) {
      log(`命中已验证缓存（${relManifest.version}，${relPlat}）：${existing.exe}`);
      return {
        status: 'cached',
        installed: true,
        cached: true,
        dryRun: Boolean(dryRun),
        installMode: 'release',
        exe: existing.exe,
        dest: resolvedDest,
        version: relManifest.version,
        sourceTree: relManifest.sourceTree,
        platform: relPlat,
        format: chosenFormat,
        archiveSha256: existing.archiveSha256 ?? archiveSpec.sha256,
        binarySha256: existing.binarySha256,
        bundleSha256: existing.bundleSha256,
        sdkSha256: existing.sdkSha256,
        themeSha256: existing.themeSha256,
      };
    }
  }

  const fromAbs = from ? resolve(from) : null;
  const sourceUrl = fromAbs ? null : resolveDownloadUrl(relManifest, archiveSpec.file, { mirror, env });

  if (dryRun) {
    return {
      status: 'dry-run',
      dryRun: true,
      installed: false,
      cached: false,
      platform: relPlat,
      version: relManifest.version,
      format: chosenFormat,
      source: fromAbs || sourceUrl,
      dest: resolvedDest,
      expectedArchiveSha256: archiveSpec.sha256,
    };
  }

  if (fromAbs) {
    let st;
    try { st = await lstat(fromAbs); } catch { st = null; }
    if (!st || !st.isFile()) {
      throw fail(EXIT.USAGE, 'bad-archive', `本地归档文件不存在或不是普通文件：${fromAbs}`);
    }
  }

  try {
    await assertReplaceable(resolvedDest);
  } catch (e) {
    if (postinstall) return postinstallSkip('dest-not-replaceable', `缓存目录不可替换，已跳过自动安装（${e?.message || e}）`, { dest: resolvedDest });
    throw e;
  }

  await mkdir(dirname(resolvedDest), { recursive: true });
  const workDir = await mkdtemp(join(dirname(resolvedDest), `.${basename(resolvedDest)}.install-`));
  const dropWork = onCleanup(() => rm(workDir, { recursive: true, force: true }));

  try {
    let archivePath;
    let actualArchiveSha256;
    if (fromAbs) {
      archivePath = fromAbs;
      actualArchiveSha256 = await sha256File(fromAbs);
    } else {
      archivePath = join(workDir, basename(archiveSpec.file));
      log(`拉取预编译运行时 ${relManifest.version}（${relPlat}，${chosenFormat}）：${sourceUrl}`);
      try {
        const dl = await downloadWithSha256(sourceUrl, archivePath, { timeoutMs: effectiveTimeoutMs });
        actualArchiveSha256 = dl.sha256;
      } catch (e) {
        if (postinstall) {
          return postinstallSkip('download-failed', `自动下载预编译运行时失败（${e?.message || e}），不阻断安装；需要 B 路线时请运行 beiming install r3d 或设置 BEIMING_R3D_MIRROR`, { platform: relPlat, url: sourceUrl });
        }
        throw fail(EXIT.ENV, 'download-failed', `下载预编译运行时失败：${e?.message || e}`, '检查网络、设置镜像 BEIMING_R3D_MIRROR，或离线使用 --from <本地压缩包>');
      }
    }

    if (actualArchiveSha256 !== archiveSpec.sha256) {
      const err = fail(EXIT.CONTRACT, 'archive-hash', `归档 SHA-256 校验失败：实际 ${actualArchiveSha256}，期望 ${archiveSpec.sha256}`, '下载文件可能已损坏或被篡改，请重试或切换可信镜像');
      if (postinstall) return postinstallSkip('archive-hash-mismatch', `${err.message}，已丢弃临时文件且不阻断安装`);
      throw err;
    }

    const stagingRoot = join(workDir, 'stage');
    let extractRoot;
    try {
      extractRoot = await extractArchive(archivePath, chosenFormat, stagingRoot, workDir, { run, platform, env });
    } catch (e) {
      if (postinstall) return postinstallSkip('extract-failed', `解压预编译运行时失败（${e?.message || e}），已清理临时文件且不阻断安装`);
      throw e;
    }

    // 校验解压后的二进制、配套动态库、VERSION、SDK 与主题样式表（全部 Fail-Closed）
    const expectedBinName = entry.binaryName || binaryFileName(relManifest.binaryName || DEFAULT_BINARY_NAME, platform);
    const expectedLibName = entry.bundleLibName || bundleLibName(platform);
    const stagedBin = join(extractRoot, 'bin', expectedBinName);
    const stagedLib = join(extractRoot, 'bin', expectedLibName);
    const stagedShare = join(extractRoot, 'share', 'beiming_r3d');
    const stagedVersionFile = join(stagedShare, 'VERSION');
    const stagedSdkDir = join(stagedShare, 'sdk');
    const stagedThemeFile = join(stagedShare, THEME_ASSET);

    const verifyExtracted = async () => {
      if (!existsSync(stagedBin)) throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内缺少可执行文件 bin/${expectedBinName}`);
      if (platform !== 'win32') await chmod(stagedBin, 0o755);
      const binSha = await sha256RegularFile(stagedBin).catch(() => null);
      if (!binSha || binSha !== entry.binarySha256) {
        throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内可执行文件 SHA-256 不符：实际 ${binSha ?? '不可读'}，期望 ${entry.binarySha256}`);
      }
      if (!existsSync(stagedLib)) throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内缺少配套动态库 bin/${expectedLibName}`);
      if (platform !== 'win32') await chmod(stagedLib, 0o755);
      const libSha = await sha256RegularFile(stagedLib).catch(() => null);
      if (!libSha || libSha !== entry.bundleSha256) {
        throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内配套动态库 SHA-256 不符：实际 ${libSha ?? '不可读'}，期望 ${entry.bundleSha256}`);
      }
      let verText;
      try {
        ({ text: verText } = await readRegularTextFile(stagedVersionFile));
      } catch {
        throw fail(EXIT.CONTRACT, 'runtime-hash', '归档内缺少有效的 share/beiming_r3d/VERSION');
      }
      if (verText !== relManifest.version) {
        throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内 VERSION（${verText}）与发版清单（${relManifest.version}）不符`);
      }
      let sdkSha;
      try {
        sdkSha = hashSdkTree(stagedSdkDir);
      } catch {
        throw fail(EXIT.CONTRACT, 'runtime-hash', '归档内缺少或无法读取 share/beiming_r3d/sdk');
      }
      if (HEX64.test(entry.sdkSha256 || '') && sdkSha !== entry.sdkSha256) {
        throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内 SDK 哈希不符：实际 ${sdkSha}，期望 ${entry.sdkSha256}`);
      }
      const themeSha = await sha256RegularFile(stagedThemeFile).catch(() => null);
      if (!themeSha || (HEX64.test(entry.themeSha256 || '') && themeSha !== entry.themeSha256)) {
        throw fail(EXIT.CONTRACT, 'runtime-hash', `归档内主题样式表 SHA-256 不符：实际 ${themeSha ?? '不可读'}，期望 ${entry.themeSha256 || '有效文件'}`);
      }
      return { binSha, libSha, sdkSha, themeSha };
    };

    let verified;
    try {
      verified = await verifyExtracted();
    } catch (e) {
      if (postinstall) return postinstallSkip('verify-failed', `归档内容核验失败（${e?.message || e}），已清理临时文件且不阻断安装`);
      throw e;
    }

    const installMeta = {
      schemaVersion: 2,
      installMode: 'release',
      releaseVersion: relManifest.version,
      releaseTag: relManifest.releaseTag ?? null,
      sourceDir: 'packages/r3d',
      sourceTree: relManifest.sourceTree,
      version: relManifest.version,
      platform: entry.platformDir || platformKey(platform, arch),
      releasePlatform: relPlat,
      binaryName: relManifest.binaryName || DEFAULT_BINARY_NAME,
      bundleLibName: expectedLibName,
      archiveFile: archiveSpec.file,
      archiveSha256: actualArchiveSha256,
      binarySha256: verified.binSha,
      bundleSha256: verified.libSha,
      sdkSha256: verified.sdkSha,
      themeSha256: verified.themeSha,
      installedAt: new Date().toISOString(),
    };
    await writeFile(join(extractRoot, INSTALL_MARK), JSON.stringify(installMeta, null, 2) + '\n');
    if (platform !== 'win32') await chmod(extractRoot, 0o755);

    // 原子替换：备份旧目录 → rename 新目录 → 失败回滚 → 删除备份
    await assertReplaceable(resolvedDest);
    let destExists = true;
    try { await lstat(resolvedDest); } catch (e) { if (e?.code === 'ENOENT') destExists = false; else throw e; }
    let backup = null;
    if (destExists) {
      backup = join(dirname(resolvedDest), `.${basename(resolvedDest)}.old-${process.pid}-${Date.now()}`);
      await renameFn(resolvedDest, backup);
    }
    try {
      await renameFn(extractRoot, resolvedDest);
    } catch (swapErr) {
      if (backup) {
        try { await renameFn(backup, resolvedDest); } catch { /* 尽力回滚 */ }
      }
      throw swapErr;
    }
    if (backup) await rm(backup, { recursive: true, force: true }).catch(() => {});

    const exe = join(resolvedDest, 'bin', expectedBinName);
    log(`预编译运行时已安装（${relManifest.version}，${relPlat}，${chosenFormat}）：${exe}`);
    return {
      status: 'installed',
      installed: true,
      cached: false,
      installMode: 'release',
      exe,
      dest: resolvedDest,
      version: relManifest.version,
      sourceTree: relManifest.sourceTree,
      platform: relPlat,
      format: chosenFormat,
      archiveSha256: actualArchiveSha256,
      binarySha256: verified.binSha,
      bundleSha256: verified.libSha,
      sdkSha256: verified.sdkSha,
      themeSha256: verified.themeSha,
    };
  } finally {
    offCleanup(dropWork);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export const command = defineCommand({
  name: 'native:install',
  summary: 'B 路线预编译原生运行时（beiming-r3d）安装入口（权利核验期间已暂停公开归档分发与自动拉取）',
  usage: [
    'node engine/native/install.mjs [--mirror <URL>] [--from <归档>] [--dest <目录>] [--format <auto|zst|gz|zip>] [--force] [--dry-run] [--postinstall] [--json]',
  ],
  description: [
    '  当前 B 路线原生运行时（beiming-r3d）因权利核验处于 rights-hold 暂停状态：',
    '  - 传 --postinstall 时零网络、零落盘安全跳过（reason: rights-hold，退出码 0），不阻断主包安装与 A/C/D 路线；',
    '  - 默认显式调用严格 Fail-Closed 拒绝（错误码 rights.r3d-distribution-suspended，退出码 4），商业与默认出片请使用已清权 A/C/D 路线。',
  ],
  options: {
    'release-manifest': { type: 'string', arg: '<文件>', describe: '自定义发版清单路径（默认 engine/native/runtime-release.json）' },
    mirror: { type: 'string', arg: '<URL>', describe: '镜像基址（覆盖 BEIMING_R3D_MIRROR 与清单默认 releaseBase）' },
    from: { type: 'string', arg: '<归档>', describe: '离线安装：从本地 .tar.zst / .tar.gz / .zip 归档安装并做同等 SHA-256 核验' },
    dest: { type: 'string', arg: '<目录>', describe: '安装目标目录（默认 <缓存>/beiming/r3d/<版本>/<平台>/）' },
    platform: { type: 'string', arg: '<平台>', describe: '目标平台标识（默认当前平台，如 darwin-arm64 / linux-x64 / win32-x64）' },
    format: { type: 'string', arg: '<auto|zst|gz|zip>', default: 'auto', describe: '归档格式（默认 auto：Node >= 22.15 优先 zst，否则 gz/zip）' },
    force: { type: 'boolean', describe: '忽略已验证缓存，强制重新拉取并覆盖安装' },
    'dry-run': { type: 'boolean', describe: '仅输出安装计划，不访问网络也不写入磁盘' },
    postinstall: { type: 'boolean', describe: 'npm postinstall 非阻断模式（遇 CI / BEIMING_SKIP_R3D_INSTALL / 离线 / 失败均退出 0）' },
  },
  exitCodes: { 0: '成功（或 postinstall 安全跳过）', 2: '用法错误', 3: '网络/环境/清单未就绪', 4: '校验或归档安全不通过' },
  examples: [
    'node engine/native/install.mjs --dry-run --json',
    'node engine/native/install.mjs --mirror https://mirror.example.com/beiming-r3d',
    'node engine/native/install.mjs --from ./beiming-r3d-0.1.0-checkout-darwin-arm64.tar.zst',
    'node engine/native/install.mjs --postinstall',
  ],
  async run(ctx) {
    bind(ctx);
    const a = ctx.opts;
    const data = await installRuntime({
      manifestPath: a['release-manifest'] || RELEASE_MANIFEST_PATH,
      mirror: a.mirror || null,
      from: a.from || null,
      dest: a.dest || null,
      releasePlatform: a.platform || null,
      format: a.format || 'auto',
      force: Boolean(a.force),
      dryRun: Boolean(a['dry-run']),
      postinstall: Boolean(a.postinstall),
      env: ctx.env ?? process.env,
    });
    return { data };
  },
});

if (isMain(import.meta.url)) await exitWith(runCli(command));
