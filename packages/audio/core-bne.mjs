// 北冥引擎 · .bne 核心参数拟合音效包容器校验与元数据索引（零外部依赖，严格 Rank-2 DAG）。
// 魔数与体积预算对齐 engine/audio/bne/codec.py（BNE1 + LZMA 压缩流）及 §6.4 零版权核心底座包约定（<= 15 MiB）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_LICENSES,
  assertCommercialSafeProvenance,
  safeUnderDir,
  validateRelPath,
} from './audio-lock.mjs';

export const BNE_MAGIC = 'BNE1';
export const BNE_MAGIC_BYTES = Object.freeze([0x42, 0x4e, 0x45, 0x31]);
export const BNE_MIN_VALID_BYTES = 8;
export const BNE_MAX_PACK_BYTES = 15 * 1024 * 1024;
export const CORE_BNE_MANIFEST_SCHEMA = 'beiming.core-bne-manifest/1';

const HEX64_RE = /^[0-9a-f]{64}$/;
const TOKEN_RE = /[0-9a-zA-Z\u4e00-\u9fff]+/g;

export class CoreBneError extends Error {
  constructor(message, code = 'AUDIO_BNE_INVALID') {
    super(message);
    this.name = 'CoreBneError';
    this.code = code;
  }
}

function tokenize(text) {
  const out = new Set();
  const str = String(text || '').toLowerCase();
  const matches = str.match(TOKEN_RE) ?? [];
  for (const m of matches) {
    out.add(m);
    if (/[\u4e00-\u9fff]/.test(m) && m.length > 1) {
      for (let i = 0; i < m.length - 1; i++) out.add(m.slice(i, i + 2));
    }
  }
  return out;
}

export function inspectBneHeader(input, { maxBytes = BNE_MAX_PACK_BYTES } = {}) {
  let buf;
  if (typeof input === 'string') {
    let stat;
    try {
      stat = fs.statSync(input);
    } catch {
      throw new CoreBneError(`找不到 .bne 音效包文件：${path.basename(input)}`, 'AUDIO_BNE_MISSING');
    }
    if (!stat.isFile()) throw new CoreBneError(`路径不是普通文件：${path.basename(input)}`);
    if (stat.size < BNE_MIN_VALID_BYTES) {
      throw new CoreBneError(`.bne 文件截断或过短（${stat.size} B < ${BNE_MIN_VALID_BYTES} B）`);
    }
    if (stat.size > maxBytes) {
      throw new CoreBneError(`.bne 文件体积 ${stat.size} B 超过上限 ${maxBytes} B`);
    }
    buf = fs.readFileSync(input);
  } else if (input instanceof Uint8Array) {
    if (input.byteLength < BNE_MIN_VALID_BYTES) {
      throw new CoreBneError(`.bne 字节流截断或过短（${input.byteLength} B）`);
    }
    if (input.byteLength > maxBytes) {
      throw new CoreBneError(`.bne 字节流体积 ${input.byteLength} B 超过上限 ${maxBytes} B`);
    }
    buf = input;
  } else {
    throw new CoreBneError('inspectBneHeader 需要文件路径或 Uint8Array');
  }

  for (let i = 0; i < 4; i++) {
    if (buf[i] !== BNE_MAGIC_BYTES[i]) {
      throw new CoreBneError('非法 .bne 魔数（期望 BNE1）');
    }
  }
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return Object.freeze({ magic: BNE_MAGIC, bytes: buf.byteLength, sha256, valid: true });
}

function normalizeManifestItems(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CoreBneError('core .bne 清单根节点须为对象');
  }
  if (raw.schema !== undefined && raw.schema !== CORE_BNE_MANIFEST_SCHEMA) {
    throw new CoreBneError(`core .bne 清单 schema 不匹配（期望 ${CORE_BNE_MANIFEST_SCHEMA}）`);
  }
  const container = raw.assets ?? raw.entries ?? raw.items ?? null;
  if (Array.isArray(container)) return container;
  if (container && typeof container === 'object') {
    return Object.entries(container).map(([id, item]) => (
      typeof item === 'string' ? { id, path: item } : { id, ...item }
    ));
  }
  throw new CoreBneError('core .bne 清单缺少 assets / entries / items');
}

export function loadCoreBneManifest(packDir, { manifestFile = 'manifest.json', maxPackBytes = BNE_MAX_PACK_BYTES } = {}) {
  const absPack = path.resolve(packDir);
  const manifestPath = safeUnderDir(absPack, manifestFile);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new CoreBneError(`无法读取 core .bne 清单：${err.message}`);
  }
  assertCommercialSafeProvenance(raw, 'core-bne manifest');

  const items = normalizeManifestItems(raw);
  const seenIds = new Set();
  const assets = [];
  let totalBytes = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') throw new CoreBneError('core .bne 资产条目须为对象');
    assertCommercialSafeProvenance(item, 'core-bne asset');
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seenIds.has(id)) throw new CoreBneError(`core .bne 资产 id 缺失或重复：${String(item.id)}`);
    seenIds.add(id);

    const relPath = validateRelPath(item.path ?? item.file);
    const fullPath = safeUnderDir(absPack, relPath);
    const lic = typeof item.license === 'string' ? item.license.trim().toLowerCase() : '';
    if (!ALLOWED_LICENSES.includes(lic)) {
      throw new CoreBneError(`core .bne 资产 ${id} 许可缺失或不在白名单：${String(item.license)}`, 'AUDIO_LICENSE_REJECTED');
    }

    const header = inspectBneHeader(fullPath, { maxBytes: maxPackBytes });
    if (item.sha256 !== undefined) {
      const want = typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : '';
      if (!HEX64_RE.test(want) || want !== header.sha256) {
        throw new CoreBneError(`core .bne 资产 ${id} sha256 与清单不符`, 'AUDIO_BNE_DIGEST_MISMATCH');
      }
    }
    totalBytes += header.bytes;
    if (totalBytes > maxPackBytes) {
      throw new CoreBneError(`core .bne 底座包总大小 ${totalBytes} B 超过上限 ${maxPackBytes} B`);
    }

    const dur = item.duration_s ?? item.durationS ?? 1.0;
    if (typeof dur !== 'number' || !Number.isFinite(dur) || dur <= 0) {
      throw new CoreBneError(`core .bne 资产 ${id} duration_s 须为有限正数`);
    }
    const tags = Array.isArray(item.tags) ? item.tags.map(t => String(t).trim()).filter(Boolean) : [];
    const category = typeof item.category === 'string' ? item.category.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : id;

    assets.push(Object.freeze({
      id,
      title,
      category,
      tags: Object.freeze(tags),
      relPath,
      fullPath,
      license: lic,
      bytes: header.bytes,
      sha256: header.sha256,
      durationS: Number(dur.toFixed(6)),
      sampleRate: Number.isSafeInteger(item.sr) && item.sr > 0 ? item.sr : 48000,
    }));
  }

  assets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return Object.freeze({
    schema: CORE_BNE_MANIFEST_SCHEMA,
    packDir: '.',
    totalBytes,
    assets: Object.freeze(assets),
  });
}

export function matchCoreBneAsset(manifest, { query = '', category = '', tags = [] } = {}) {
  if (!manifest?.assets?.length) return null;
  const qNorm = String(query || '').trim().toLowerCase();
  const catNorm = String(category || '').trim().toLowerCase();
  const qTokens = tokenize([query, category, ...(Array.isArray(tags) ? tags : [])].join(' '));
  if (!qNorm && !catNorm && qTokens.size === 0) return null;

  let best = null;
  let bestScore = 0;
  for (const asset of manifest.assets) {
    let score = 0;
    const idLow = asset.id.toLowerCase();
    const catLow = asset.category.toLowerCase();
    if (qNorm && idLow === qNorm) score += 100;
    if (catNorm && catLow === catNorm) score += 25;
    const docTokens = tokenize([asset.id, asset.title, asset.category, ...asset.tags].join(' '));
    let overlap = 0;
    for (const tok of qTokens) {
      if (docTokens.has(tok)) overlap += 1;
    }
    score += overlap * 10;
    if (score > bestScore || (score === bestScore && score > 0 && best && asset.id < best.id)) {
      bestScore = score;
      best = asset;
    }
  }
  return bestScore > 0 ? best : null;
}
