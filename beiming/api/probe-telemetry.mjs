// P1 试渲（probe）体检摘要：Tier-0 线性光像素直方图（复用 measure.js + query.mjs）+ Tier-1 空间/主背对比度汇总，
// 按异常严重度排序并严格卡在 <= 400 tokens 且 <= 1400 chars 预算内（预留 server.mjs 外壳字段）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { lumaStats, clipStats } from '../host/page/measure.js';
import {
  boxGap, CHAR_LIMIT, estimateTokens, LOW_VISIBLE, SMALL_AREA, statsSummary, TOKEN_LIMIT, withinBudget,
} from '../observe/query.mjs';

export { CHAR_LIMIT, estimateTokens, TOKEN_LIMIT, withinBudget };

// IEC 61966-2-1 精确 sRGB EOTF 查找表（0..255 -> 线性光 [0, 1]）。
const SRGB_TO_LINEAR_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_TO_LINEAR_LUT[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

const FLAG_WEIGHT = Object.freeze({
  outsideFrame: 5,
  nearClip: 4,
  belowGround: 4,
  lowVisible: 3,
  lowFgBgContrast: 2,
  smallArea: 1,
});
const ROLE_PRIORITY = Object.freeze({ hero: 2, mustSee: 1 });
const SERVER_ENVELOPE_PROBE = Object.freeze({ rev: 999999, transient: true, diskWrites: 0 });

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const isBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite);

function clipLabel(text, limit, index) {
  const str = String(text);
  const chars = Array.from(str);
  if (chars.length <= limit) return str;
  const tag = `…${index}…`;
  const keep = Math.max(2, limit - tag.length);
  const left = Math.ceil(keep / 2);
  const right = keep - left;
  return `${chars.slice(0, left).join('')}${tag}${right > 0 ? chars.slice(-right).join('') : ''}`;
}

/** 精确 sRGB8 RGBA -> Linear Float32 RGBA（alpha 线性归一化，不施 EOTF）。 */
export function rgba8ToLinearFloat32(pixels) {
  const len = pixels?.length ?? 0;
  if (len % 4 !== 0) {
    throw new RangeError(`rgba8ToLinearFloat32: 像素缓冲区长度必须是 4 的整数倍，实际为 ${len}`);
  }
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 4) {
    out[i] = SRGB_TO_LINEAR_LUT[pixels[i]];
    out[i + 1] = SRGB_TO_LINEAR_LUT[pixels[i + 1]];
    out[i + 2] = SRGB_TO_LINEAR_LUT[pixels[i + 2]];
    out[i + 3] = pixels[i + 3] / 255;
  }
  return out;
}

export function isFlatRgba8(pixels) {
  if (!pixels || pixels.length < 4) return true;
  const r0 = pixels[0], g0 = pixels[1], b0 = pixels[2];
  for (let i = 4; i < pixels.length; i += 4) {
    if (pixels[i] !== r0 || pixels[i + 1] !== g0 || pixels[i + 2] !== b0) return false;
  }
  return true;
}

function fitsEnvelopeBudget(candidate) {
  const wrapped = { ...candidate, format: 'meta/0.1', ...SERVER_ENVELOPE_PROBE };
  return withinBudget(JSON.stringify(wrapped), TOKEN_LIMIT, CHAR_LIMIT);
}

function normalizeBelowGround(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1e-4) return round(raw, 4);
  if (raw === true) return true;
  if (isPlain(raw) && typeof raw.depth === 'number' && Number.isFinite(raw.depth) && raw.depth > 1e-4) return round(raw.depth, 4);
  return null;
}

function normalizeNearClip(raw) {
  return raw === true || (isPlain(raw) && raw.clipped === true);
}

function normalizeContrast(raw) {
  if (!isPlain(raw) || !Number.isFinite(raw.contrastRatio)) return null;
  return {
    ...(Number.isFinite(raw.fgLumaP50) ? { fgLumaP50: round(raw.fgLumaP50, 4) } : {}),
    ...(Number.isFinite(raw.bgLumaP50) ? { bgLumaP50: round(raw.bgLumaP50, 4) } : {}),
    contrastRatio: round(raw.contrastRatio, 2),
    ...(Number.isFinite(raw.lumaDeltaStops) ? { lumaDeltaStops: round(raw.lumaDeltaStops, 2) } : {}),
    lowContrast: Boolean(raw.lowContrast),
  };
}

function normalizeEdgeTouch(raw) {
  if (!isPlain(raw)) return null;
  const edges = ['left', 'top', 'right', 'bottom'].filter((k) => raw[k] === true);
  return edges.length ? edges : null;
}

function normalizeEntity(e, index, width, height) {
  const name = String(e.name ?? `entity_${index}`);
  const role = e.role === 'hero' || e.role === 'mustSee' ? e.role : undefined;
  const bbox2d = isBox(e.bbox2d) ? e.bbox2d.map((v) => round(v, 1)) : null;
  let margins = isBox(e.margins) ? e.margins.map((v) => round(v, 3)) : null;
  if (!margins && isBox(e.bbox2d) && width > 0 && height > 0) {
    const b = e.bbox2d;
    margins = [b[0] / width, b[1] / height, (width - b[2]) / width, (height - b[3]) / height].map((v) => round(v, 3));
  }
  const pxArea = typeof e.pxArea === 'number' && Number.isFinite(e.pxArea) ? round(e.pxArea, 4) : null;
  const maskArea = typeof e.maskArea === 'number' && Number.isFinite(e.maskArea) ? round(e.maskArea, 4) : null;
  const visible = typeof e.visible === 'number' && Number.isFinite(e.visible) ? round(e.visible, 3) : null;
  const outsideFrame = e.outsideFrame === true || (margins !== null && margins.some((v) => v < 0));
  const fgBgLumaContrast = normalizeContrast(e.fgBgLumaContrast);
  const belowGround = normalizeBelowGround(e.belowGround);
  const nearClip = normalizeNearClip(e.nearClip);
  const edgeTouch = normalizeEdgeTouch(e.edgeTouch);

  const flags = [];
  if (outsideFrame) flags.push('outsideFrame');
  if (nearClip) flags.push('nearClip');
  if (belowGround !== null) flags.push('belowGround');
  if (visible !== null && visible < LOW_VISIBLE) flags.push('lowVisible');
  if (fgBgLumaContrast?.lowContrast) flags.push('lowFgBgContrast');
  if (pxArea !== null && pxArea < SMALL_AREA) flags.push('smallArea');

  let maxWeight = 0, totalWeight = 0;
  for (const f of flags) {
    const w = FLAG_WEIGHT[f] ?? 1;
    if (w > maxWeight) maxWeight = w;
    totalWeight += w;
  }
  return {
    index, name, role, bbox2d, rawBbox2d: isBox(e.bbox2d) ? e.bbox2d : null,
    margins, minMargin: margins ? Math.min(...margins) : null,
    pxArea, maskArea, visible, fgBgLumaContrast, belowGround, nearClip, edgeTouch,
    flags, maxWeight, totalWeight, rolePrio: ROLE_PRIORITY[role] ?? 0,
  };
}

function formatEntity(row, level) {
  if (level === 0) {
    return {
      name: row.name,
      ...(row.role ? { role: row.role } : {}),
      ...(row.flags.length ? { flags: row.flags } : {}),
      ...(row.margins ? { margins: row.margins } : {}),
      ...(row.bbox2d ? { bbox2d: row.bbox2d } : {}),
      ...(row.pxArea !== null ? { pxArea: row.pxArea } : {}),
      ...(row.maskArea !== null ? { maskArea: row.maskArea } : {}),
      ...(row.visible !== null ? { visible: row.visible } : {}),
      ...(row.fgBgLumaContrast ? { fgBgLumaContrast: row.fgBgLumaContrast } : {}),
      ...(row.edgeTouch ? { edgeTouch: row.edgeTouch } : {}),
      ...(row.belowGround !== null ? { belowGround: row.belowGround } : {}),
      ...(row.nearClip ? { nearClip: true } : {}),
    };
  }
  if (level === 1) {
    return {
      name: row.name,
      ...(row.role ? { role: row.role } : {}),
      ...(row.flags.length ? { flags: row.flags } : {}),
      ...(row.margins ? { margins: row.margins } : {}),
      ...(row.pxArea !== null ? { pxArea: row.pxArea } : {}),
      ...(row.visible !== null ? { visible: row.visible } : {}),
      ...(row.fgBgLumaContrast ? { fgBgLumaContrast: { contrastRatio: row.fgBgLumaContrast.contrastRatio, lowContrast: row.fgBgLumaContrast.lowContrast } } : {}),
      ...(row.belowGround !== null ? { belowGround: row.belowGround } : {}),
      ...(row.nearClip ? { nearClip: true } : {}),
    };
  }
  if (level === 2 || (level === 2.5 && (row.flags.length > 0 || row.role))) {
    return {
      name: clipLabel(row.name, 28, row.index),
      ...(row.role ? { role: row.role } : {}),
      ...(row.flags.length ? { flags: row.flags } : {}),
      ...(row.minMargin !== null ? { minMargin: row.minMargin } : {}),
      ...(row.pxArea !== null ? { pxArea: row.pxArea } : {}),
      ...(row.visible !== null ? { visible: row.visible } : {}),
      ...(row.fgBgLumaContrast ? { fgBgLumaContrast: { contrastRatio: row.fgBgLumaContrast.contrastRatio, lowContrast: row.fgBgLumaContrast.lowContrast } } : {}),
      ...(row.belowGround !== null ? { belowGround: row.belowGround } : {}),
      ...(row.nearClip ? { nearClip: true } : {}),
    };
  }
  return {
    name: clipLabel(row.name, 24, row.index),
    ...(row.role ? { role: row.role } : {}),
    ...(row.flags.length ? { flags: row.flags } : {}),
  };
}

function normalizeTexts(rawTexts, entities, width, height) {
  if (!Array.isArray(rawTexts) || rawTexts.length === 0) return [];
  const subjects = entities.some((e) => e.role) ? entities.filter((e) => e.role) : entities;
  const rows = rawTexts.map((t, i) => {
    const id = String(t?.id ?? `text_${i}`);
    const b = isBox(t?.bbox2d) ? t.bbox2d : null;
    const outside = Boolean(t?.outside === true || (b && (b[0] < 0 || b[1] < 0 || b[2] > width || b[3] > height)));
    const overlaps = b ? subjects.filter((e) => e.rawBbox2d && boxGap(b, e.rawBbox2d) === 0).map((e) => e.name) : [];
    return {
      index: i, id, outside, overlaps,
      bbox2d: b ? b.map((v) => round(v, 1)) : null,
    };
  });
  rows.sort((a, b) => Number(b.outside) - Number(a.outside) || (b.overlaps.length - a.overlaps.length) || (a.index - b.index));
  return rows;
}

function formatText(row, compact) {
  return {
    id: compact ? clipLabel(row.id, 20, row.index) : row.id,
    ...(row.bbox2d && !compact ? { bbox2d: row.bbox2d } : {}),
    outside: row.outside,
    ...(row.overlaps.length ? { overlaps: compact ? row.overlaps.slice(0, 2).map((n, j) => clipLabel(n, 18, j)) : row.overlaps } : {}),
  };
}

function fitPrefix(build, rows) {
  let best = null;
  for (let n = 0; n <= rows.length; n++) {
    const candidate = build(rows.slice(0, n), n < rows.length);
    if (!fitsEnvelopeBudget(candidate)) break;
    best = candidate;
  }
  return best;
}

/** 根据像素（rgba8）与可选底层遥测（telemetry.spatial）构建严格在预算内的 probe meta 摘要。 */
export function buildProbeMeta({ width, height, pixels, flat = isFlatRgba8(pixels), telemetry = null } = {}) {
  const linear = rgba8ToLinearFloat32(pixels);
  const stats = linear.length >= 4
    ? statsSummary({ luma: lumaStats(linear), ...clipStats(linear) })
    : { p1: 0, p50: 0, p99: 0, clipHigh: 0, clipLow: 1, dynamicRangeStops: 0 };

  const warnings = new Set();
  if (flat) warnings.add('flatFrame');
  if (stats.clipLow >= 0.5 || (stats.clipLow >= 0.25 && stats.p50 < 0.01) || stats.p99 < 0.03) warnings.add('crushedBlack');
  if (stats.clipHigh >= 0.15 || stats.p50 > 0.85) warnings.add('blownHighlight');
  if (!flat && stats.dynamicRangeStops < 1.0) warnings.add('lowDynamicRange');

  const spatial = isPlain(telemetry) && isPlain(telemetry.spatial) ? telemetry.spatial : null;
  if (Array.isArray(spatial?.warnings)) {
    for (const w of spatial.warnings) if (typeof w === 'string' && w.trim()) warnings.add(w.trim());
  }
  if (Array.isArray(spatial?.probes?.belowGround) && spatial.probes.belowGround.length > 0) warnings.add('belowGround');
  if (Array.isArray(spatial?.probes?.nearClip) && spatial.probes.nearClip.length > 0) warnings.add('nearClip');

  const rawEntities = Array.isArray(spatial?.entities) ? spatial.entities : [];
  const hasSpatial = Boolean(spatial && spatial.tier === 'spatial') || rawEntities.length > 0;
  const entities = rawEntities.map((e, i) => normalizeEntity(e, i, width, height));
  for (const e of entities) for (const f of e.flags) warnings.add(f);

  const texts = normalizeTexts(spatial?.texts, entities, width, height);
  for (const t of texts) {
    if (t.outside) warnings.add('textOutside');
    if (t.overlaps.length > 0) warnings.add('textOverlapHero');
  }

  const warningList = [...warnings];
  if (!hasSpatial) {
    const pixelMeta = {
      tier: 'pixel', size: [width, height], flat, stats, warnings: warningList, truncated: false,
      ...(texts.length ? { texts: texts.map((t) => formatText(t, false)) } : {}),
    };
    if (fitsEnvelopeBudget(pixelMeta)) return pixelMeta;
    return { tier: 'pixel', size: [width, height], flat, stats, warnings: warningList.slice(0, 12), truncated: true };
  }

  entities.sort((a, b) => (b.maxWeight - a.maxWeight) || (b.totalWeight - a.totalWeight) || (b.rolePrio - a.rolePrio) || (a.index - b.index));
  const anomalyCount = entities.filter((e) => e.flags.length > 0).length;

  const makeMeta = (entList, txtList, truncated) => ({
    tier: 'spatial',
    size: [width, height],
    flat,
    stats,
    warnings: warningList,
    entityCount: entities.length,
    returnedEntities: entList.length,
    truncated,
    entities: entList,
    ...(txtList !== undefined ? { texts: txtList } : {}),
  });

  // 1. 优先保留全部实体（从完整到精简逐级降细节，Level 2.5 保留 hero/mustSee/异常实体的数值读数）。
  for (const [level, compactTexts] of [[0, false], [1, false], [2, true], [2.5, true], [3, true]]) {
    const formatted = entities.map((row) => formatEntity(row, level));
    const clipped = level >= 2 && formatted.some((row, i) => row.name !== entities[i].name);
    const txtList = texts.length ? texts.map((t) => formatText(t, compactTexts)) : undefined;
    const candidate = makeMeta(formatted, txtList, clipped);
    if (fitsEnvelopeBudget(candidate)) return candidate;
  }

  // 2. 实体过多时按异常严重度优先前缀截断：先保所有异常实体带完整数值，再退到最小摘要。
  const targetAnomalies = Math.max(1, anomalyCount);
  const compactTextList = texts.length ? texts.map((t) => formatText(t, true)) : undefined;
  for (const level of [1, 2]) {
    const formatted = entities.map((row) => formatEntity(row, level));
    const best = fitPrefix((prefix, cut) => makeMeta(prefix, compactTextList, cut || level >= 2), formatted);
    if (best && best.returnedEntities >= Math.min(entities.length, targetAnomalies)) return best;
  }

  const minimal = entities.map((row) => formatEntity(row, 3));
  const bestWithTexts = fitPrefix((prefix, cut) => makeMeta(prefix, compactTextList, cut || true), minimal);
  if (bestWithTexts && (bestWithTexts.returnedEntities > 0 || entities.length === 0)) return bestWithTexts;

  const bestNoTexts = fitPrefix((prefix) => makeMeta(prefix, undefined, true), minimal);
  if (bestNoTexts) return bestNoTexts;

  // 3. 兜底：极端长告警/长字段也保证 100% 不超 400 tokens / 1400 chars。
  return {
    tier: 'spatial', size: [width, height], flat, stats, warnings: warningList.slice(0, 12),
    entityCount: entities.length, returnedEntities: 0, truncated: true, entities: [],
  };
}
