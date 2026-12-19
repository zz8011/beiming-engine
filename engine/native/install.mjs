#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 北冥引擎 · 原生层 · 预编译运行时自动拉取与安装（方案 B：零第三方依赖纯 Node 下载 + SHA-256 严格核验 + 原子落盘）。
//   node engine/native/install.mjs [--mirror <URL>] [--from <归档文件>] [--dest <目录>] [--format <auto|zst|gz|zip>] [--force] [--dry-run] [--postinstall] [--json]
// 环境变量：BEIMING_R3D_MIRROR（镜像基址覆写）、BEIMING_SKIP_R3D_INSTALL（设为 1/true 时 postinstall 自动跳过）。
// 退出码：0 成功（或 --postinstall 降级跳过）· 2 用法错误 · 3 环境/网络/发版清单未就绪 · 4 归档或文件校验/路径安全不通过。
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { EXIT, bind, exitWith, fail, log, offCleanup, onCleanup, runQuick, sha256File } from './cli.mjs';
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
  if (fromParsed.protocol === 'https:' && nextParsed.protocol === 'http:' && !isLoopbackHost(nextParsed.hostname)) {
    throw new Error(`拒绝非本机 HTTPS→HTTP 降级重定向：${nextParsed.toString()}`);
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
      const out = createWriteStream(destFile);
      activeOut = out;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        hash.update(chunk);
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
const MAX_ZIP_CD_BYTES = 64 * 1024 * 1024;
const PS_EXPAND_ARCHIVE_SCRIPT = 'Expand-Archive -LiteralPath $env:PS_ZIP_ARCHIVE_PATH -DestinationPath $env:PS_ZIP_DEST_PATH -Force';
const PS_EXPAND_ARCHIVE_ENCODED = Buffer.from(PS_EXPAND_ARCHIVE_SCRIPT, 'utf16le').toString('base64');

function assertSafeArchiveEntryPath(rawEntry, archiveLabel) {
  if (typeof rawEntry !== 'string' || rawEntry.length === 0) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含空路径条目`);
  }
  if (rawEntry.includes('\0')) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含非法空字符路径条目`);
  }
  const norm = rawEntry.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含绝对路径条目：${rawEntry}`);
  }
  const segs = norm.split('/').filter(Boolean);
  if (segs.includes('..')) {
    throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含路径穿越条目：${rawEntry}`);
  }
}

function assertSafeArchiveEntries(listing, archiveLabel) {
  const lines = String(listing || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const rawEntry of lines) {
    assertSafeArchiveEntryPath(rawEntry, archiveLabel);
  }
}

function readTarCString(buf, start, end) {
  const nul = buf.indexOf(0, start);
  const stop = nul >= 0 && nul < end ? nul : end;
  return buf.subarray(start, stop).toString('utf8');
}

function parseTarOctal(buf, start, end, { allowEmpty = false } = {}) {
  const raw = readTarCString(buf, start, end).trim();
  if (!raw) {
    if (allowEmpty) return 0;
    return null;
  }
  if (!/^[0-7]+$/.test(raw)) return null;
  const val = Number.parseInt(raw, 8);
  return Number.isSafeInteger(val) && val >= 0 ? val : null;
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

function parsePaxRecords(buf, archiveLabel) {
  const out = {};
  let offset = 0;
  while (offset < buf.length) {
    const sp = buf.indexOf(0x20, offset);
    if (sp <= offset) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 包含损坏的 PAX 扩展头`);
    }
    const lenStr = buf.subarray(offset, sp).toString('ascii');
    if (!/^\d+$/.test(lenStr)) {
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
    if (key === 'path') {
      out.path = val;
    } else if (key === 'size') {
      if (!/^\d+$/.test(val)) {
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

function createStreamReader(iterable) {
  const iter = iterable[Symbol.asyncIterator]();
  const queue = [];
  let headOffset = 0;
  let buffered = 0;
  let ended = false;

  async function fillTo(minBytes) {
    while (buffered < minBytes && !ended) {
      const { value, done } = await iter.next();
      if (done) {
        ended = true;
        break;
      }
      if (value && value.length > 0) {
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

  return { readExact, skipExact };
}

function isPosixUstarMagic(hdr) {
  return hdr[257] === 0x75
    && hdr[258] === 0x73
    && hdr[259] === 0x74
    && hdr[260] === 0x61
    && hdr[261] === 0x72
    && hdr[262] === 0x00;
}

async function assertSafeTarStream(stream, archiveLabel) {
  const reader = createStreamReader(stream);
  let zeroBlocks = 0;
  let entryCount = 0;
  let pendingLongName = null;
  let pendingPax = null;
  const globalPax = {};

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

    const rawName = readTarCString(hdr, 0, 100);
    // 仅精确匹配 POSIX 6 字节 magic "ustar\0" 才读取 prefix（bytes 345..500），绝不把 GNU oldgnu "ustar  \0" 误判为 POSIX ustar
    const prefix = isPosixUstarMagic(hdr) ? readTarCString(hdr, 345, 500) : '';
    const baseName = prefix ? `${prefix}/${rawName}` : rawName;
    const linkName = readTarCString(hdr, 157, 257);

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (headerSize > MAX_TAR_META_BYTES) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 扩展头超出大小上限`);
      }
      const meta = await reader.readExact(headerSize);
      if (!meta) throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 扩展头被截断`);
      const pad = (512 - (headerSize % 512)) % 512;
      if (pad > 0 && !(await reader.skipExact(pad))) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 PAX 填充字节被截断`);
      }
      const parsed = parsePaxRecords(meta, archiveLabel);
      if (typeFlag === 'x') {
        pendingPax = { ...(pendingPax || {}), ...parsed };
      } else {
        Object.assign(globalPax, parsed);
      }
      continue;
    }

    if (typeFlag === 'L') {
      if (headerSize > MAX_TAR_META_BYTES) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 头超出大小上限`);
      }
      const nameBuf = await reader.readExact(headerSize);
      if (!nameBuf) throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 被截断`);
      const pad = (512 - (headerSize % 512)) % 512;
      if (pad > 0 && !(await reader.skipExact(pad))) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 的 GNU LongName 填充字节被截断`);
      }
      let end = nameBuf.length;
      while (end > 0 && nameBuf[end - 1] === 0) end--;
      pendingLongName = nameBuf.subarray(0, end).toString('utf8');
      continue;
    }

    if (typeFlag === 'K') {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 包含禁止的链接条目（GNU LongLink）`);
    }

    const effectivePath = pendingPax?.path ?? pendingLongName ?? globalPax.path ?? baseName;
    const effectiveSize = pendingPax?.size ?? globalPax.size ?? headerSize;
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

    // Tar 目录条目（typeflag '5' 或旧 V7/常规条目以 '/' 结尾）必须零大小，防止跳过被 GNU tar 当作后续头的夹带内容
    const isDirEntry = typeFlag === '5'
      || ((typeByte === 0 || typeFlag === '0') && (rawName.endsWith('/') || baseName.endsWith('/') || effectivePath.endsWith('/')));
    if (isDirEntry && (headerSize !== 0 || effectiveSize !== 0)) {
      throw fail(EXIT.CONTRACT, 'archive-path', `归档 ${archiveLabel} 目录条目携带禁止的非零大小：${effectivePath}`);
    }

    // 即使在合法 POSIX "ustar\0" 下也先独立校验 rawName 与非空 prefix，防止 prefix 拼接掩盖绝对路径或 Windows 盘符
    if (rawName.length > 0) {
      assertSafeArchiveEntryPath(rawName, archiveLabel);
    }
    if (prefix.length > 0) {
      assertSafeArchiveEntryPath(prefix, archiveLabel);
    }
    assertSafeArchiveEntryPath(effectivePath, archiveLabel);

    const paddedSize = effectiveSize === 0 ? 0 : effectiveSize + ((512 - (effectiveSize % 512)) % 512);
    if (paddedSize > 0 && !(await reader.skipExact(paddedSize))) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 数据块被截断：${effectivePath}`);
    }
    entryCount++;
  }

  if (pendingLongName !== null || pendingPax !== null) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 末尾存在悬空的 tar 扩展头`);
  }
  if (entryCount === 0) {
    throw fail(EXIT.CONTRACT, 'archive-extract', `归档 ${archiveLabel} 不包含任何有效条目`);
  }
}

export async function assertSafeTarFile(tarPath, archiveLabel = basename(tarPath)) {
  const src = createReadStream(tarPath);
  try {
    await assertSafeTarStream(src, archiveLabel);
  } catch (e) {
    if (e?.exitCode === EXIT.CONTRACT) throw e;
    throw fail(EXIT.CONTRACT, 'archive-extract', `无法校验 tar 归档（${archiveLabel}）：${e?.message || e}`);
  } finally {
    src.destroy();
  }
}

export async function assertSafeTarGzFile(gzPath, archiveLabel = basename(gzPath)) {
  const src = createReadStream(gzPath);
  const gunzip = zlib.createGunzip();
  src.on('error', err => gunzip.destroy(err));
  src.pipe(gunzip);
  try {
    await assertSafeTarStream(gunzip, archiveLabel);
  } catch (e) {
    if (e?.exitCode === EXIT.CONTRACT) throw e;
    throw fail(EXIT.CONTRACT, 'archive-extract', `无法校验 tar.gz 归档（${archiveLabel}）：${e?.message || e}`);
  } finally {
    src.unpipe(gunzip);
    src.destroy();
    gunzip.destroy();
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
          assertSafeArchiveEntryPath(unicodePath, archiveLabel);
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

      assertSafeArchiveEntryPath(entryName, archiveLabel);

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

async function extractArchive(archivePath, format, stagingDir, workDir, { run = runQuick, platform = process.platform, env = process.env } = {}) {
  await mkdir(stagingDir, { recursive: true });
  const label = basename(archivePath);
  const tar = tarBin(platform, env);
  if (format === 'zst') {
    if (!supportsNodeZstd()) {
      throw fail(EXIT.ENV, 'no-zstd', '当前 Node.js 不支持内置 zstd 解压（需要 Node >= 22.15）', '升级 Node.js 或使用 --format gz');
    }
    const rawTar = join(workDir, 'payload.tar');
    try {
      await pipeline(createReadStream(archivePath), zlib.createZstdDecompress(), createWriteStream(rawTar));
    } catch (e) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `zstd 解压失败（${label}）：${e?.message || e}`);
    }
    try {
      await assertSafeTarFile(rawTar, label);
      const ext = run(tar, ['-xf', rawTar, '-C', stagingDir], { timeoutMs: 180_000, label: 'tar -xf' });
      if (ext.status !== 0) {
        throw fail(EXIT.CONTRACT, 'archive-extract', `tar 解包失败（${label}）：${(ext.stderr || ext.stdout || '').trim()}`);
      }
    } finally {
      await rm(rawTar, { force: true }).catch(() => {});
    }
  } else if (format === 'gz') {
    await assertSafeTarGzFile(archivePath, label);
    const ext = run(tar, ['-xzf', archivePath, '-C', stagingDir], { timeoutMs: 180_000, label: 'tar -xzf' });
    if (ext.status !== 0) {
      throw fail(EXIT.CONTRACT, 'archive-extract', `tar 解包失败（${label}）：${(ext.stderr || ext.stdout || '').trim()}`);
    }
  } else if (format === 'zip') {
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

export async function installRuntime(options = {}) {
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
      return postinstallSkip('skip-env', '检测到 BEIMING_SKIP_R3D_INSTALL，已跳过原生运行时预编译包下载（需要时运行 beiming install r3d）');
    }
    if (isTruthyFlag(env?.CI)) {
      return postinstallSkip('ci-env', '检测到 CI 环境，已跳过原生运行时预编译包下载（需要时运行 beiming install r3d）');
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
      return postinstallSkip('unsupported-platform', `当前平台 ${relPlat} 暂无预编译运行时包，已跳过；需要 B 路线时请从源码构建（node engine/native/runtime.mjs build）`, { platform: relPlat });
    }
    throw fail(EXIT.ENV, 'unsupported-platform', `发版清单不含当前平台 ${relPlat}`, '请从仓内源码构建：node engine/native/runtime.mjs build');
  }

  const resolvedDest = resolve(dest || defaultReleaseDest(relManifest.version, { env, platform, arch, releasePlatform: relPlat }));
  const { format: chosenFormat, spec: archiveSpec } = selectArchiveFormat(entry, { format, from, platform });
  const archiveShaReady = typeof archiveSpec?.sha256 === 'string' && HEX64.test(archiveSpec.sha256);
  const binaryShaReady = typeof entry.binarySha256 === 'string' && HEX64.test(entry.binarySha256);
  const bundleShaReady = typeof entry.bundleSha256 === 'string' && HEX64.test(entry.bundleSha256);

  if (!archiveShaReady || !binaryShaReady || !bundleShaReady) {
    if (postinstall) {
      return postinstallSkip('pending-release', `当前版本 ${relManifest.version}（${relPlat}）预编译包尚未发布（${entry.status || 'pending-ci'}），已跳过；可稍后运行 beiming install r3d 或源码构建`, { platform: relPlat, version: relManifest.version, dest: resolvedDest });
    }
    if (dryRun) {
      return { status: 'pending-release', dryRun: true, installed: false, cached: false, platform: relPlat, version: relManifest.version, dest: resolvedDest };
    }
    throw fail(EXIT.ENV, 'release-pending', `当前版本 ${relManifest.version}（${relPlat}）的发版校验和尚未就绪（${entry.status || 'pending-ci'}）`, '等待 CI 发布并填入 engine/native/runtime-release.json，或运行 node engine/native/runtime.mjs build 从源码构建');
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
  summary: '下载、校验并安装 B 路线预编译原生运行时（beiming-r3d）到默认缓存',
  usage: [
    'node engine/native/install.mjs [--mirror <URL>] [--from <归档>] [--dest <目录>] [--format <auto|zst|gz|zip>] [--force] [--dry-run] [--postinstall] [--json]',
  ],
  description: [
    '  从 GitHub Releases 或 BEIMING_R3D_MIRROR 镜像拉取当前平台的预编译 beiming-r3d 运行时压缩包，',
    '  严格核验归档与内部二进制/动态库/SDK/主题 SHA-256 后原子落盘到 <缓存>/beiming/r3d/<版本>/<平台>/。',
    '  传 --postinstall 时供 npm postinstall 钩子调用：任何跳过、离线或下载失败均安全退出 0，不阻断主包安装。',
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
