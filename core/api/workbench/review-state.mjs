// 北冥引擎 · 工作台「修改单」纯浏览器状态、归一化、导入导出与聊天文本拼装（零 Node 导入）。
// SPDX-License-Identifier: MIT

import { formatCoord, formatFrameRange, pad4 } from './dom.mjs';
export { formatCoord };

export const REVIEW_SCHEMA = 'beiming.workbench-review/1';
export const REVIEW_CATEGORIES = Object.freeze(['构图', '光影', '动作', '字幕', '声音', '其他']);

const STORAGE_PREFIX = 'beiming.wb.review.v1:';
const MIN_BOX = 0.005;
const CAT_SET = new Set(REVIEW_CATEGORIES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EDIT_RANK = Object.freeze({ split: 0, cut_range: 1, range_note: 2, trim: 3, reorder: 4 });

const isPlain = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sameStrings = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const normCat = (raw, fb = '其他') => (typeof raw === 'string' && CAT_SET.has(raw) ? raw : fb);
const cleanStr = (v) => (typeof v === 'string' ? v.trim() : '');
const toFinite = (v) => ((typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) ? Number(v) : null);
const toInt = (v) => { const n = toFinite(v); return n === null ? null : Math.trunc(n); };

// 纯浏览器侧的确定性摘要：canonical JSON（对象键升序、数组保序）+ 同构纯 JS SHA-256（FIPS 180-4）。
// 零 node:* 导入以保持 workbench-spa 纯浏览器闭包；与 core/api/doc-digest.mjs 的 computeFilmDocDigest 输出比特级一致。
export const REVIEW_DIGEST_PREFIX = 'sha256:';
const isDigestHex64 = (v) => typeof v === 'string' && /^(?:sha256:)?[0-9a-f]{64}$/i.test(v);
const digestHex64 = (v) => (typeof v === 'string' ? v.replace(/^sha256:/i, '').toLowerCase() : v);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const SHA256_H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const UTF8_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;
const rotr32 = (x, n) => (x >>> n) | (x << (32 - n));

function encodeUtf8(str) {
  if (UTF8_ENCODER) return UTF8_ENCODER.encode(str);
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
        out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function sha256Hex(str) {
  const bytes = encodeUtf8(str);
  const msgLen = bytes.length;
  const paddedLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[msgLen] = 0x80;
  const hiBits = Math.floor(msgLen / 0x20000000);
  const loBits = (msgLen * 8) >>> 0;
  padded[paddedLen - 8] = (hiBits >>> 24) & 0xff;
  padded[paddedLen - 7] = (hiBits >>> 16) & 0xff;
  padded[paddedLen - 6] = (hiBits >>> 8) & 0xff;
  padded[paddedLen - 5] = hiBits & 0xff;
  padded[paddedLen - 4] = (loBits >>> 24) & 0xff;
  padded[paddedLen - 3] = (loBits >>> 16) & 0xff;
  padded[paddedLen - 2] = (loBits >>> 8) & 0xff;
  padded[paddedLen - 1] = loBits & 0xff;

  const h = new Uint32Array(SHA256_H0);
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = off + i * 4;
      w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('');
}

const canonicalReviewJson = (value) => {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (isPlain(v)) return Object.fromEntries(Object.entries(v).filter(([, val]) => val !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, walk(val)]));
    return v;
  };
  return JSON.stringify(walk(value));
};
export function computeReviewDigest(state = {}) {
  return `${REVIEW_DIGEST_PREFIX}${sha256Hex(canonicalReviewJson({
    annotations: Array.isArray(state?.annotations) ? state.annotations : [],
    edits: Array.isArray(state?.edits) ? state.edits : [],
  }))}`;
}

export function clampUnit(v) {
  const n = toFinite(v);
  if (n === null) return null;
  const r = Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000;
  return r === 0 ? 0 : r;
}

function cloneVal(v) {
  if (Array.isArray(v)) return v.map(cloneVal);
  if (!isPlain(v)) return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !FORBIDDEN_KEYS.has(k)).map(([k, val]) => [k, cloneVal(val)]));
}

const cleanOps = (ops) => (Array.isArray(ops) ? ops : [])
  .filter((x) => isPlain(x) && cleanStr(x.path))
  .map((x) => {
    const op = cleanStr(x.op) || 'set';
    return op !== 'remove' && Object.hasOwn(x, 'value') ? { op, path: x.path.trim(), value: cloneVal(x.value) } : { op, path: x.path.trim() };
  });

const cloneAnn = (a) => (Array.isArray(a.pendingOps) ? { ...a, pendingOps: cleanOps(a.pendingOps) } : { ...a });
const cloneEdit = (e) => ({ ...e, ...(Array.isArray(e.fromOrder) ? { fromOrder: [...e.fromOrder] } : {}), ...(Array.isArray(e.toOrder) ? { toOrder: [...e.toOrder] } : {}) });
const validBounds = (s) => { const lo = toInt(s?.lo); const hi = toInt(s?.hi); return lo !== null && hi !== null && hi > lo ? { lo, hi } : null; };
const clampFrame = (f, b, incHi = false) => (b ? Math.max(b.lo, Math.min(incHi ? b.hi : b.hi - 1, f)) : Math.max(0, f));
const nonNegInt = (v) => { const n = toInt(v); return n !== null && n >= 0 ? n : null; };

function applyGeometry(rawKind, rawX, rawY, rawW, rawH, warnings, label = '') {
  const x = clampUnit(rawX);
  const y = clampUnit(rawY);
  if (x === null || y === null) return null;
  if (warnings && (Number(rawX) < 0 || Number(rawX) > 1 || Number(rawY) < 0 || Number(rawY) > 1)) warnings.push(`${label}坐标超出 0..1 范围，已裁剪`);
  if (rawKind === 'box') {
    const rw = clampUnit(rawW);
    const rh = clampUnit(rawH);
    const w = rw === null ? null : clampUnit(Math.min(rw, 1 - x));
    const h = rh === null ? null : clampUnit(Math.min(rh, 1 - y));
    if (w !== null && h !== null && w >= MIN_BOX && h >= MIN_BOX) {
      if (warnings && ((rw !== null && w < rw) || (rh !== null && h < rh))) warnings.push(`${label}框选尺寸超出画幅，已裁剪`);
      return { kind: 'box', x, y, w, h };
    }
    warnings?.push(`${label}框选过小，已转为点标注`);
  }
  return { kind: 'point', x, y };
}

function normalizeAnnotation(raw, { id, nowMs, bounds = null, warnings = null } = {}) {
  if (!isPlain(raw)) { warnings?.push('跳过格式无效的画面批注'); return null; }
  const note = cleanStr(raw.note);
  if (!note) { warnings?.push('跳过空说明的画面批注'); return null; }
  const rawFrame = toInt(raw.frame);
  if (rawFrame === null || (rawFrame < 0 && !bounds)) { warnings?.push('跳过帧号无效的画面批注'); return null; }
  const frame = clampFrame(rawFrame, bounds, false);
  if (warnings && frame !== rawFrame) warnings.push(`批注帧号 ${rawFrame} 超出影片范围，已裁剪为 ${frame}`);
  const geom = applyGeometry(raw.kind, raw.x, raw.y, raw.w, raw.h, warnings, `帧 ${pad4(frame)} 批注`);
  if (!geom) { warnings?.push(`跳过坐标无效的画面批注（帧 ${pad4(frame)}）`); return null; }
  const category = normCat(raw.category);
  if (warnings && raw.category != null && raw.category !== category) warnings.push(`批注分类「${String(raw.category)}」未登记，已归入「其他」`);
  const lf = nonNegInt(raw.localFrame);
  const rev = nonNegInt(raw.rev);
  const updatedAt = toInt(raw.updatedAt);
  const ops = cleanOps(raw.pendingOps);
  return {
    id: cleanStr(raw.id) || id, shotId: cleanStr(raw.shotId), frame, ...geom, category, note,
    ...(lf !== null ? { localFrame: lf } : {}), ...(rev !== null ? { rev } : {}),
    ...(ops.length > 0 ? { pendingOps: ops } : {}),
    createdAt: toInt(raw.createdAt) ?? nowMs, ...(updatedAt !== null ? { updatedAt } : {}),
  };
}

function normalizeEdit(raw, { id, nowMs, bounds = null, warnings = null } = {}) {
  if (!isPlain(raw) || typeof raw.type !== 'string') { warnings?.push('跳过格式无效的剪辑记录'); return null; }
  const editId = cleanStr(raw.id) || id;
  const note = cleanStr(raw.note);
  const updatedAt = toInt(raw.updatedAt);
  const ts = { createdAt: toInt(raw.createdAt) ?? nowMs, ...(updatedAt !== null ? { updatedAt } : {}) };
  if (raw.type === 'split') {
    const rawAt = toInt(raw.atFrame);
    if (rawAt === null || (rawAt < 0 && !bounds)) { warnings?.push('跳过帧号无效的切分记录'); return null; }
    const atFrame = clampFrame(rawAt, bounds, false);
    if (warnings && atFrame !== rawAt) warnings.push(`切分帧号 ${rawAt} 超出影片范围，已裁剪为 ${atFrame}`);
    const lf = nonNegInt(raw.localFrame);
    return { id: editId, type: 'split', shotId: cleanStr(raw.shotId), atFrame, ...(lf !== null ? { localFrame: lf } : {}), note, ...ts };
  }
  if (raw.type === 'cut_range' || raw.type === 'range_note') {
    const [a, b] = [toInt(raw.startFrame), toInt(raw.endFrame)];
    if (a === null || b === null || a === b || (!bounds && (a < 0 || b < 0))) { warnings?.push(`跳过起止无效的 ${raw.type} 记录`); return null; }
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const [startFrame, endFrame] = bounds ? [clampFrame(lo, bounds, false), clampFrame(hi, bounds, true)] : [lo, hi];
    if (warnings && (startFrame !== lo || endFrame !== hi)) warnings.push(`区间 ${lo}–${hi} 超出影片范围，已裁剪`);
    if (startFrame >= endFrame) { warnings?.push('跳过裁剪后为空的区间记录'); return null; }
    if (raw.type === 'cut_range') return { id: editId, type: 'cut_range', startFrame, endFrame, note, ...ts };
    if (!note) { warnings?.push('跳过空说明的区间批注'); return null; }
    const category = normCat(raw.category);
    if (warnings && raw.category != null && raw.category !== category) warnings.push(`区间批注分类「${String(raw.category)}」未登记，已归入「其他」`);
    return { id: editId, type: 'range_note', startFrame, endFrame, category, note, ...ts };
  }
  if (raw.type === 'trim') {
    const [shotId, edge, fromFrame, toFrame] = [cleanStr(raw.shotId), raw.edge === 'start' || raw.edge === 'end' ? raw.edge : null, nonNegInt(raw.fromFrame), nonNegInt(raw.toFrame)];
    if (!shotId || !edge || fromFrame === null || toFrame === null) { warnings?.push('跳过参数无效的调长记录'); return null; }
    const deltaFrames = toFrame - fromFrame;
    if (deltaFrames === 0) { warnings?.push(`跳过零帧变化的调长记录（${shotId}）`); return null; }
    return { id: editId, type: 'trim', shotId, edge, fromFrame, toFrame, deltaFrames, note, ...ts };
  }
  if (raw.type === 'reorder') {
    const cleanList = (arr) => (Array.isArray(arr) ? arr.map((s) => String(s ?? '').trim()).filter(Boolean) : []);
    const [fromOrder, toOrder] = [cleanList(raw.fromOrder), cleanList(raw.toOrder)];
    if (!fromOrder.length || !toOrder.length) { warnings?.push('跳过镜头列表为空的重排记录'); return null; }
    if (sameStrings(fromOrder, toOrder)) { warnings?.push('跳过未改变顺序的镜头重排记录'); return null; }
    return { id: editId, type: 'reorder', fromOrder, toOrder, note, ...ts };
  }
  warnings?.push(`跳过未知剪辑类型：${raw.type}`);
  return null;
}

const editKey = (e) => (e.type === 'split' ? `split:${e.atFrame}` : (e.type === 'trim' ? `trim:${e.shotId}:${e.edge}` : (e.type === 'reorder' ? 'reorder' : null)));
function dedupeEdits(list) {
  const out = [];
  for (const e of list) {
    const k = editKey(e);
    const idx = k ? out.findIndex((x) => editKey(x) === k) : -1;
    if (idx >= 0) out[idx] = e; else out.push(e);
  }
  return out;
}

const primaryFrame = (e) => (e.type === 'split' ? e.atFrame : (e.type === 'trim' ? e.fromFrame : (e.type === 'reorder' ? Number.POSITIVE_INFINITY : e.startFrame)));
const secondaryFrame = (e) => (e.type === 'trim' ? e.toFrame : (e.type === 'cut_range' || e.type === 'range_note' ? e.endFrame : 0));
const sortAnnotations = (list) => list.map(cloneAnn).sort((a, b) => (a.frame - b.frame) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)) || String(a.id).localeCompare(String(b.id)));
const sortEdits = (list) => list.map(cloneEdit).sort((a, b) => (
  (primaryFrame(a) - primaryFrame(b)) || ((EDIT_RANK[a.type] ?? 99) - (EDIT_RANK[b.type] ?? 99))
  || (secondaryFrame(a) - secondaryFrame(b)) || String(a.shotId ?? '').localeCompare(String(b.shotId ?? ''))
  || String(a.edge ?? '').localeCompare(String(b.edge ?? '')) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)) || String(a.id).localeCompare(String(b.id))
));

function formatEditLine(e) {
  const tail = e.note ? `：${e.note}` : '';
  if (e.type === 'split') return `- [${e.shotId ? `${e.shotId} ` : ''}第 ${pad4(e.atFrame)} 帧] 切分${tail}`;
  if (e.type === 'cut_range') return `- [帧区间 ${formatFrameRange(e.startFrame, e.endFrame)}，共 ${e.endFrame - e.startFrame} 帧] 删段${tail}`;
  if (e.type === 'range_note') return `- [帧区间 ${formatFrameRange(e.startFrame, e.endFrame)}，共 ${e.endFrame - e.startFrame} 帧] [${e.category}] 区间批注：${e.note}`;
  if (e.type === 'trim') return `- [${e.shotId} ${e.edge === 'start' ? '入点' : '出点'}] 调长 ${e.deltaFrames > 0 ? `+${e.deltaFrames}` : e.deltaFrames}f（${pad4(e.fromFrame)} → ${pad4(e.toFrame)}）${tail}`;
  return `- 镜头重排：${e.fromOrder.join(' → ')} 改为 ${e.toOrder.join(' → ')}${tail}`;
}

function formatSummary(annotations, edits, pendingParamOps) {
  const lines = [];
  if (annotations.length) {
    lines.push(`画面批注（${annotations.length} 条）：`, ...annotations.map((a) => `- [${a.shotId ? `${a.shotId} ` : ''}第 ${pad4(a.frame)} 帧] [${a.category}] ${a.kind === 'box' ? `框 (${a.x}, ${a.y}, ${a.w}×${a.h})` : `点 (${a.x}, ${a.y})`}：${a.note}`));
  }
  if (edits.length) lines.push(`剪辑调整（${edits.length} 条）：`, ...edits.map(formatEditLine));
  if (pendingParamOps.length) {
    lines.push(`未提交参数改动（${pendingParamOps.length} 处）：`, ...pendingParamOps.map((op) => (op.op === 'remove' ? `- 删除 ${op.path}` : `- ${op.path} = ${JSON.stringify(op.value)}`)));
  }
  return lines.length ? lines.join('\n') : '暂无修改意见';
}

export function buildReviewDocument({ film = {}, shots = [], annotations = [], edits = [], pendingParamOps = [], exportedAt, stateDigest } = {}) {
  const cleanShots = (Array.isArray(shots) ? shots : [])
    .filter((s) => isPlain(s) && cleanStr(s.id))
    .map((s) => ({ id: s.id.trim(), start: toInt(s.start ?? s.in) ?? 0, end: toInt(s.end ?? s.out) ?? 0 }))
    .filter((s) => s.end > s.start);
  const rawSize = Array.isArray(film?.size) && film.size.length === 2 ? film.size.map(toInt) : null;
  const rawFps = toFinite(film?.fps);
  const derivedTotal = cleanShots.length ? Math.max(...cleanShots.map((s) => s.end)) - Math.min(...cleanShots.map((s) => s.start)) : 0;
  const explicitTotal = nonNegInt(film?.totalFrames);
  const sortedAnns = sortAnnotations(Array.isArray(annotations) ? annotations : []);
  const sortedEdits = sortEdits(Array.isArray(edits) ? edits : []);
  const ops = cleanOps(pendingParamOps);
  const ts = exportedAt != null ? new Date(exportedAt) : new Date();
  return {
    schema: REVIEW_SCHEMA,
    exportedAt: Number.isNaN(ts.getTime()) ? new Date().toISOString() : ts.toISOString(),
    film: {
      id: typeof film?.id === 'string' ? film.id : String(film?.id ?? ''),
      baseRev: nonNegInt(film?.baseRev) ?? 0,
      fps: rawFps !== null && rawFps > 0 ? rawFps : null,
      size: rawSize && rawSize[0] > 0 && rawSize[1] > 0 ? rawSize : null,
      totalFrames: explicitTotal ?? Math.max(0, derivedTotal),
    },
    shots: cleanShots, annotations: sortedAnns, edits: sortedEdits, pendingParamOps: ops,
    summary: formatSummary(sortedAnns, sortedEdits, ops),
    // 可选 CAS 摘要：只覆盖 annotations + edits，pendingParamOps 不进摘要。
    ...(stateDigest != null ? { stateDigest } : {}),
  };
}

export function formatReviewForChat(doc, { includeSummary = true } = {}) {
  const json = JSON.stringify(doc ?? {}, null, 2);
  if (!includeSummary) return json;
  const id = doc?.film?.id ? String(doc.film.id) : '';
  const rev = toInt(doc?.film?.baseRev);
  const filmText = id ? (rev !== null ? `「${id}」（版本 ${rev}）` : `「${id}」`) : '当前影片';
  const anns = Array.isArray(doc?.annotations) ? doc.annotations : [];
  const eds = Array.isArray(doc?.edits) ? doc.edits : [];
  const ops = cleanOps(doc?.pendingParamOps);
  const opPart = ops.length ? `、${ops.length} 处未提交参数改动` : '';
  const summary = cleanStr(doc?.summary) || formatSummary(anns, eds, ops);
  return `以下是我对影片${filmText}的修改意见（共 ${anns.length} 条画面批注、${eds.length} 条剪辑调整${opPart}）：\n${summary}\n\n\`\`\`json\n${json}\n\`\`\``;
}

const safeParseJson = (t) => { try { return { ok: true, value: JSON.parse(t, (k, v) => { if (FORBIDDEN_KEYS.has(k)) throw new Error(`FORBIDDEN_KEY:${k}`); return v; }) }; } catch (error) { return { ok: false, error }; } };
const isReviewObj = (v) => isPlain(v) && (v.schema === REVIEW_SCHEMA || (!Object.hasOwn(v, 'schema') && (Array.isArray(v.annotations) || Array.isArray(v.edits))));
function extractJsonCandidate(rawText) {
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) return trimmed;
  const lines = trimmed.split(/\r?\n/);
  let bestJson = null, bestPlain = null, forbidden = null, firstJson = null, firstPlain = null;
  for (let i = 0; i < lines.length; i += 1) {
    const open = lines[i].match(/^```([^`\n]*)$/);
    if (!open) continue;
    const end = lines.findIndex((l, k) => k > i && /^```\s*$/.test(l));
    if (end < 0) break;
    const lang = open[1].trim().split(/\s+/)[0].toLowerCase();
    const isJson = lang === 'json';
    const isPlainFence = lang === '';
    const body = lines.slice(i + 1, end).join('\n').trim();
    i = end;
    if (!isJson && !(isPlainFence && body.startsWith('{'))) continue;
    if (isJson) firstJson ??= body; else firstPlain ??= body;
    const parsed = safeParseJson(body);
    if (!parsed.ok) { if (!forbidden && String(parsed.error?.message ?? '').startsWith('FORBIDDEN_KEY:')) forbidden = body; }
    else if (isReviewObj(parsed.value)) { if (isJson) bestJson = body; else bestPlain = body; }
  }
  return forbidden ?? bestJson ?? bestPlain ?? firstJson ?? firstPlain ?? trimmed.match(/```(?:json)?\s+(\{[\s\S]*\})\s*```/i)?.[1].trim() ?? trimmed;
}

function collectNormalized(rawList, normalizeFn, prefix, ctx) {
  const seen = new Set();
  const out = [];
  let seq = 1;
  for (const raw of rawList ?? []) {
    const item = normalizeFn(raw, { id: `${prefix}${seq}`, ...ctx });
    if (!item) continue;
    while (seen.has(item.id)) { seq += 1; item.id = `${prefix}${seq}`; }
    seen.add(item.id);
    seq += 1;
    out.push(item);
  }
  return out;
}

export function parseReviewImport(rawText, { span } = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) return { ok: false, error: '导入内容为空' };
  const parsed = safeParseJson(extractJsonCandidate(rawText));
  if (!parsed.ok) {
    const msg = String(parsed.error?.message ?? parsed.error);
    return { ok: false, error: msg.startsWith('FORBIDDEN_KEY:') ? `导入数据包含非法键名「${msg.slice(14)}」，已拒绝` : `JSON 解析失败：${msg}` };
  }
  const root = parsed.value;
  if (!isPlain(root)) return { ok: false, error: '导入内容必须是 JSON 对象' };
  const hasSchema = Object.hasOwn(root, 'schema') && root.schema !== undefined;
  if (hasSchema && root.schema !== REVIEW_SCHEMA) return { ok: false, error: `不支持的修改单协议版本：${String(root.schema)}` };
  if (root.annotations !== undefined && !Array.isArray(root.annotations)) return { ok: false, error: 'annotations 字段必须是数组' };
  if (root.edits !== undefined && !Array.isArray(root.edits)) return { ok: false, error: 'edits 字段必须是数组' };
  if (!hasSchema && !Array.isArray(root.annotations) && !Array.isArray(root.edits)) return { ok: false, error: '缺少 schema，且未提供有效的 annotations 或 edits 数组' };
  const warnings = [];
  const ctx = { nowMs: Date.now(), bounds: validBounds(span), warnings };
  return {
    ok: true,
    annotations: collectNormalized(root.annotations, normalizeAnnotation, 'n', ctx),
    edits: dedupeEdits(collectNormalized(root.edits, normalizeEdit, 'e', ctx)),
    // 文档自带 baseRev / stateDigest 原样透出，供 importFromText 做可选 CAS 校验。
    ...(root.film && isPlain(root.film) && root.film.baseRev != null ? { baseRev: toInt(root.film.baseRev) } : {}),
    ...(root.stateDigest != null ? { stateDigest: root.stateDigest } : {}),
    warnings,
  };
}

function defaultStorage() {
  try { return globalThis.localStorage ?? null; } catch (err) { return { __initError: String(err?.message ?? err) }; }
}

export function createReviewState({ filmId = '', storage = defaultStorage(), now = () => Date.now(), onChange } = {}) {
  const storageKey = `${STORAGE_PREFIX}${filmId}`;
  let lastStorageError = storage?.__initError ?? '';
  const store = storage?.__initError ? null : storage;
  let listener = typeof onChange === 'function' ? onChange : null;
  let annotations = [];
  let edits = [];
  let undoSnapshot = null;
  let nextAnn = 1;
  let nextEdit = 1;

  const syncCounters = () => {
    for (const a of annotations) { const m = /^n(\d+)$/.exec(String(a.id)); if (m) nextAnn = Math.max(nextAnn, Number(m[1]) + 1); }
    for (const e of edits) { const m = /^e(\d+)$/.exec(String(e.id)); if (m) nextEdit = Math.max(nextEdit, Number(m[1]) + 1); }
  };
  const persist = () => {
    if (!store || typeof store.setItem !== 'function') return;
    try { store.setItem(storageKey, JSON.stringify({ schema: REVIEW_SCHEMA, annotations, edits })); lastStorageError = ''; }
    catch (err) { lastStorageError = String(err?.message ?? err); }
  };
  const commit = () => { persist(); listener?.(); };
  const pushEdit = (raw) => {
    const item = normalizeEdit(raw, { id: `e${nextEdit}`, nowMs: now() });
    if (!item) return null;
    nextEdit += 1;
    edits.push(item);
    commit();
    return cloneEdit(item);
  };
  const upsertEdit = (idx, fields, note, fresh) => {
    const item = idx >= 0
      ? { ...edits[idx], ...fields, note: note !== undefined ? cleanStr(note) : edits[idx].note, updatedAt: now() }
      : { id: `e${nextEdit++}`, ...fresh, note: cleanStr(note), createdAt: now() };
    if (idx >= 0) edits[idx] = item; else edits.push(item);
    commit();
    return cloneEdit(item);
  };
  const dropAt = (list, idx) => { if (idx < 0) return false; list.splice(idx, 1); commit(); return true; };
  const mergeUnique = (target, incoming, cloneFn, prefix, nextId) => {
    const ids = new Set(target.map((x) => x.id));
    for (const raw of incoming) {
      const c = cloneFn(raw);
      while (ids.has(c.id)) c.id = `${prefix}${nextId()}`;
      ids.add(c.id);
      target.push(c);
    }
  };
  const snapshot = () => ({ annotations: annotations.map(cloneAnn), edits: edits.map(cloneEdit) });
  // 冲突对象始终带齐 { expectedRev, actualRev, expectedDigest, actualDigest } 四元组（派单契约），只填失配的那一对。
  const casReject = (field, expected, actual) => {
    const rev = annotations.length + edits.length;
    return {
      ok: false, code: 'CONFLICT_REV', field,
      error: `CAS 校验失败：${field} 期望 ${String(expected)}，当前实际为 ${String(actual)}；修改单未被写入。`,
      expectedRev: field === 'expectedRev' ? expected : rev, actualRev: field === 'expectedRev' ? actual : rev,
      expectedDigest: field === 'expectedDigest' ? expected : computeReviewDigest({ annotations, edits }),
      actualDigest: field === 'expectedDigest' ? actual : computeReviewDigest({ annotations, edits }),
    };
  };
  // 可选 CAS：expected* 只在调用方显式传入时才校验；命中即返回结构化冲突，绝不触碰当前状态与撤销快照。
  // doc.stateDigest 只是文档内容摘要的透出，绝不隐式充当目标工作台的前置条件，否则跨工作台/跨影片导入必误报冲突。
  const checkCas = (opts = {}) => {
    if (opts.expectedRev != null && opts.expectedRev !== annotations.length + edits.length) return casReject('expectedRev', opts.expectedRev, annotations.length + edits.length);
    if (opts.expectedDigest != null) {
      const actual = computeReviewDigest({ annotations, edits });
      const matches = isDigestHex64(opts.expectedDigest) && digestHex64(opts.expectedDigest) === digestHex64(actual);
      if (!matches) return casReject('expectedDigest', opts.expectedDigest, actual);
    }
    return null;
  };

  if (store && typeof store.getItem === 'function') {
    try {
      const saved = store.getItem(storageKey);
      const res = typeof saved === 'string' && saved.trim() ? parseReviewImport(saved) : null;
      if (res?.ok) { annotations = res.annotations; edits = res.edits; syncCounters(); }
    } catch (err) { lastStorageError = String(err?.message ?? err); }
  }

  return {
    get annotations() { return annotations.map(cloneAnn); },
    get edits() { return edits.map(cloneEdit); },
    get count() { return annotations.length + edits.length; },
    get canUndoClear() { return undoSnapshot !== null; },
    get lastStorageError() { return lastStorageError; },

    addAnnotation(input = {}) {
      const item = normalizeAnnotation({ kind: 'point', category: '其他', ...input }, { id: `n${nextAnn}`, nowMs: now() });
      if (!item) return null;
      nextAnn += 1; annotations.push(item); commit();
      return cloneAnn(item);
    },
    updateAnnotation(id, patch = {}) {
      const idx = annotations.findIndex((a) => a.id === id);
      if (idx < 0 || !isPlain(patch)) return null;
      const cur = annotations[idx];
      const note = Object.hasOwn(patch, 'note') ? cleanStr(patch.note) : cur.note;
      if (!note) return null;
      const category = Object.hasOwn(patch, 'category') ? normCat(patch.category, cur.category) : cur.category;
      const kind = Object.hasOwn(patch, 'kind') ? patch.kind : ((Object.hasOwn(patch, 'w') || Object.hasOwn(patch, 'h')) ? 'box' : cur.kind);
      const geom = applyGeometry(kind, Object.hasOwn(patch, 'x') ? patch.x : cur.x, Object.hasOwn(patch, 'y') ? patch.y : cur.y, Object.hasOwn(patch, 'w') ? patch.w : cur.w, Object.hasOwn(patch, 'h') ? patch.h : cur.h);
      if (!geom) return null;
      const updated = { ...cur, ...geom, category, note, updatedAt: now() };
      if (geom.kind === 'point') { delete updated.w; delete updated.h; }
      annotations[idx] = updated; commit();
      return cloneAnn(updated);
    },
    removeAnnotation: (id) => dropAt(annotations, annotations.findIndex((a) => a.id === id)),
    addSplit({ shotId = '', atFrame, localFrame, note } = {}) {
      const fr = nonNegInt(atFrame);
      if (fr === null) return null;
      const idx = edits.findIndex((e) => e.type === 'split' && e.atFrame === fr);
      const lf = nonNegInt(localFrame);
      if (idx < 0) return pushEdit({ type: 'split', shotId, atFrame: fr, localFrame, note: note ?? '' });
      return upsertEdit(idx, { ...(cleanStr(shotId) ? { shotId: shotId.trim() } : {}), ...(lf !== null ? { localFrame: lf } : {}) }, note, null);
    },
    addCutRange: ({ startFrame, endFrame, note = '' } = {}) => pushEdit({ type: 'cut_range', startFrame, endFrame, note }),
    addRangeNote: ({ startFrame, endFrame, category = '其他', note } = {}) => pushEdit({ type: 'range_note', startFrame, endFrame, category, note }),
    setTrim({ shotId = '', edge, fromFrame, toFrame, note } = {}) {
      const [sid, from, to] = [cleanStr(shotId), nonNegInt(fromFrame), nonNegInt(toFrame)];
      if (!sid || (edge !== 'start' && edge !== 'end') || from === null || to === null) return null;
      const idx = edits.findIndex((e) => e.type === 'trim' && e.shotId === sid && e.edge === edge);
      if (to === from) { dropAt(edits, idx); return null; }
      const body = { fromFrame: from, toFrame: to, deltaFrames: to - from };
      return upsertEdit(idx, body, note, { type: 'trim', shotId: sid, edge, ...body });
    },
    setReorder({ fromOrder, toOrder, note } = {}) {
      if (!Array.isArray(fromOrder) || !Array.isArray(toOrder)) return null;
      const [from, to] = [fromOrder, toOrder].map((arr) => arr.map((s) => String(s ?? '').trim()).filter(Boolean));
      if (!from.length || !to.length) return null;
      const idx = edits.findIndex((e) => e.type === 'reorder');
      if (sameStrings(from, to)) { dropAt(edits, idx); return null; }
      return upsertEdit(idx, { fromOrder: from, toOrder: to }, note, { type: 'reorder', fromOrder: from, toOrder: to });
    },
    updateEdit(id, patch = {}) {
      const idx = edits.findIndex((e) => e.id === id);
      if (idx < 0 || !isPlain(patch)) return null;
      const cur = edits[idx];
      const note = Object.hasOwn(patch, 'note') ? cleanStr(patch.note) : cur.note;
      if (cur.type === 'range_note' && !note) return null;
      edits[idx] = { ...cur, note, updatedAt: now(), ...(cur.type === 'range_note' && Object.hasOwn(patch, 'category') ? { category: normCat(patch.category, cur.category) } : {}) };
      commit();
      return cloneEdit(edits[idx]);
    },
    removeEdit: (id) => dropAt(edits, edits.findIndex((e) => e.id === id)),
    clearAll() {
      if (!annotations.length && !edits.length) return false;
      undoSnapshot = snapshot(); annotations = []; edits = []; commit();
      return true;
    },
    undoClear() {
      if (!undoSnapshot) return false;
      annotations = undoSnapshot.annotations.map(cloneAnn); edits = undoSnapshot.edits.map(cloneEdit);
      undoSnapshot = null; syncCounters(); commit();
      return true;
    },
    get digest() { return computeReviewDigest({ annotations, edits }); },
    importFromText(rawText, { mode = 'replace', span, expectedRev, expectedDigest } = {}) {
      if (mode !== 'replace' && mode !== 'merge') return { ok: false, error: `不支持的导入模式：${String(mode)}` };
      const res = parseReviewImport(rawText, { span });
      if (!res.ok) return res;
      const conflict = checkCas({ expectedRev, expectedDigest });
      if (conflict) return conflict;
      if (mode === 'replace') {
        undoSnapshot = snapshot();
        annotations = res.annotations.map(cloneAnn); edits = res.edits.map(cloneEdit);
      } else {
        mergeUnique(annotations, res.annotations, cloneAnn, 'n', () => nextAnn++);
        mergeUnique(edits, res.edits, cloneEdit, 'e', () => nextEdit++);
        edits = dedupeEdits(edits);
      }
      syncCounters(); commit();
      return { ok: true, annotations: res.annotations, edits: res.edits, warnings: res.warnings };
    },
    exportDocument(ctx = {}) {
      const film = isPlain(ctx?.film) ? { ...ctx.film, id: ctx.film.id ?? filmId } : { id: filmId };
      // 导出默认携带 CAS 摘要；显式传 stateDigest: null 可去掉（老调用方不读该字段）。
      const withDigest = Object.hasOwn(ctx, 'stateDigest') ? ctx : { ...ctx, stateDigest: computeReviewDigest({ annotations, edits }) };
      return buildReviewDocument({ ...withDigest, film, exportedAt: ctx?.exportedAt ?? new Date(now()).toISOString(), annotations, edits });
    },
    dispose() { listener = null; },
  };
}
