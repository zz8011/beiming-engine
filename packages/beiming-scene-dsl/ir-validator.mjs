// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';

export const IR_BLOCKS = Object.freeze(['space_lighting', 'hero_character', 'water_caustics', 'kun_volume_ribbons']);
export const MAX_IR_TOKENS = 1200;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HEX_RE = /^#[0-9a-fA-F]{6}$/, ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const TARGET_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, EXPR_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,47}$/;
const REL_URI_RE = /^\/?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const HTTP_URI_RE = /^https?:\/\/(?:(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)*(?:[A-Za-z]|[A-Za-z][A-Za-z0-9-]*[A-Za-z0-9]|[0-9][0-9-]*[A-Za-z](?:[A-Za-z0-9-]*[A-Za-z0-9])?))(?::(?:[1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5]))?\/[A-Za-z0-9._~/-]*$/;
const IDX_RE = /^(?:0|[1-9]\d*)$/, PATCH_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export class SceneDslError extends Error {
  constructor(code, message) { super(message); this.name = 'SceneDslError'; this.code = code; }
}
const fail = (code, msg) => { throw new SceneDslError(code, msg); };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

export function deepClonePlain(value, path = '$', depth = 0) {
  if (depth > 20) fail('IR_DEPTH', `Max nesting exceeded at ${path}`);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : fail('IR_NUMBER', `Non-finite number at ${path}`);
  if (Array.isArray(value)) return value.map((item, i) => deepClonePlain(item, `${path}[${i}]`, depth + 1));
  if (!isObj(value)) fail('IR_TYPE', `Expected plain JSON value at ${path}`);
  const out = {};
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) fail('PROTO_POLLUTION', `Forbidden key "${k}" at ${path}`);
    out[k] = deepClonePlain(value[k], `${path}.${k}`, depth + 1);
  }
  return out;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const estimateTokens = (v) => Math.ceil((typeof v === 'string' ? v : JSON.stringify(v)).length / 3.5);
export const computeSnapshotId = (ir) => `snap_${createHash('sha256').update(canonicalJson(ir)).digest('hex')}`;

function exactKeys(obj, keys, label) {
  if (!isObj(obj)) fail('IR_TYPE', `${label} must be a plain object`);
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) fail('PROTO_POLLUTION', `Forbidden key "${k}" in ${label}`);
    if (!keys.includes(k)) fail('IR_UNKNOWN_KEY', `Unknown key "${k}" in ${label}`);
  }
  for (const k of keys) if (!hasOwn(obj, k)) fail('IR_MISSING_KEY', `Missing key "${k}" in ${label}`);
}

const num = (v, min, max, label, int = false) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || (int && !Number.isInteger(v))) fail('IR_NUMBER', `${label} must be finite${int ? ' int' : ''}`);
  if (v < min || v > max) fail('IR_RANGE', `${label}=${v} out of range [${min}, ${max}]`);
};
const vec3 = (v, label) => (Array.isArray(v) && v.length === 3 ? v.forEach((n, i) => num(n, -10000, 10000, `${label}[${i}]`)) : fail('IR_TYPE', `${label} must be [x,y,z]`));
const hex = (v, label) => (typeof v === 'string' && HEX_RE.test(v)) || fail('IR_COLOR', `${label} must be #RRGGBB`);
const bool = (v, label) => typeof v === 'boolean' || fail('IR_TYPE', `${label} must be boolean`);
const str = (v, re, label) => (typeof v === 'string' && re.test(v) && !v.includes('..')) || fail('IR_INJECTION', `Unsafe string at ${label}`);
const uri = (v, label) => {
  if (typeof v !== 'string' || !v.length || v.length > 256) fail('IR_URI', `Unsafe URI at ${label}`);
  const isHttp = HTTP_URI_RE.test(v);
  if (!isHttp && !REL_URI_RE.test(v)) fail('IR_URI', `Unsafe URI at ${label}`);
  if (isHttp && !URL.canParse(v)) fail('IR_URI', `Unsafe URI at ${label}`);
  if (v.replace(/^https?:\/\/[^/]+/, '').split('/').includes('..')) fail('IR_URI', `Path traversal at ${label}`);
};
const uniqArr = (arr, max, re, label) => {
  if (!Array.isArray(arr) || arr.length > max) fail('IR_RANGE', `${label} must be array(<=${max})`);
  const seen = new Set();
  arr.forEach((s, i) => { str(s, re, `${label}[${i}]`); if (seen.has(s)) fail('IR_DUP', `Duplicate "${s}" in ${label}`); seen.add(s); });
};

export function validateSceneIr(ir) {
  exactKeys(ir, IR_BLOCKS, 'ir');
  const { space_lighting: sl, hero_character: hc, water_caustics: wc, kun_volume_ribbons: kr } = ir;
  exactKeys(sl, ['gi_lightmap_uri', 'exposure', 'ambient_kelvin', 'key_lights', 'fog'], 'space_lighting');
  uri(sl.gi_lightmap_uri, 'space_lighting.gi_lightmap_uri');
  num(sl.exposure, 0, 16, 'space_lighting.exposure');
  num(sl.ambient_kelvin, 1000, 20000, 'space_lighting.ambient_kelvin');
  if (!Array.isArray(sl.key_lights) || sl.key_lights.length > 16) fail('IR_RANGE', 'key_lights must be array(<=16)');
  const lightIds = new Set();
  sl.key_lights.forEach((l, i) => {
    const p = `space_lighting.key_lights[${i}]`;
    exactKeys(l, ['id', 'color_hex', 'intensity', 'position'], p);
    str(l.id, ID_RE, `${p}.id`);
    if (lightIds.has(l.id)) fail('IR_DUP', `Duplicate key_light id "${l.id}"`);
    lightIds.add(l.id); hex(l.color_hex, `${p}.color_hex`); num(l.intensity, 0, 1000, `${p}.intensity`); vec3(l.position, `${p}.position`);
  });
  exactKeys(sl.fog, ['color_hex', 'density'], 'space_lighting.fog');
  hex(sl.fog.color_hex, 'space_lighting.fog.color_hex'); num(sl.fog.density, 0, 10, 'space_lighting.fog.density');

  exactKeys(hc, ['glb_uri', 'gnm_expressions', 'breathing_hz', 'gaze_target', 'sss_skin'], 'hero_character');
  uri(hc.glb_uri, 'hero_character.glb_uri');
  if (!isObj(hc.gnm_expressions)) fail('IR_TYPE', 'gnm_expressions must be object');
  const exprKeys = Object.keys(hc.gnm_expressions);
  if (exprKeys.length > 64) fail('IR_RANGE', 'gnm_expressions exceeds 64 entries');
  for (const k of exprKeys) {
    if (FORBIDDEN_KEYS.has(k)) fail('PROTO_POLLUTION', `Forbidden key "${k}" in gnm_expressions`);
    str(k, EXPR_KEY_RE, `gnm_expressions.${k}`); num(hc.gnm_expressions[k], 0, 1, `gnm_expressions.${k}`);
  }
  num(hc.breathing_hz, 0, 5, 'hero_character.breathing_hz'); vec3(hc.gaze_target, 'hero_character.gaze_target');
  exactKeys(hc.sss_skin, ['scatter_color_hex', 'thickness', 'subsurface_scale'], 'hero_character.sss_skin');
  hex(hc.sss_skin.scatter_color_hex, 'sss_skin.scatter_color_hex'); num(hc.sss_skin.thickness, 0, 10, 'sss_skin.thickness'); num(hc.sss_skin.subsurface_scale, 0, 10, 'sss_skin.subsurface_scale');

  exactKeys(wc, ['enabled', 'grid_size', 'wave_speed', 'damping', 'caustic_intensity', 'caustic_kelvin', 'receive_mask_targets'], 'water_caustics');
  bool(wc.enabled, 'water_caustics.enabled'); num(wc.grid_size, 8, 1024, 'water_caustics.grid_size', true);
  num(wc.wave_speed, 0, 20, 'water_caustics.wave_speed'); num(wc.damping, 0, 1, 'water_caustics.damping');
  num(wc.caustic_intensity, 0, 20, 'water_caustics.caustic_intensity'); num(wc.caustic_kelvin, 1000, 20000, 'water_caustics.caustic_kelvin');
  uniqArr(wc.receive_mask_targets, 64, TARGET_RE, 'water_caustics.receive_mask_targets');

  exactKeys(kr, ['enabled', 'particle_count', 'curl_freq', 'curl_amp', 'spline_points', 'volume_glow'], 'kun_volume_ribbons');
  bool(kr.enabled, 'kun_volume_ribbons.enabled'); num(kr.particle_count, 0, 200000, 'kun_volume_ribbons.particle_count', true);
  num(kr.curl_freq, 0, 50, 'kun_volume_ribbons.curl_freq'); num(kr.curl_amp, 0, 100, 'kun_volume_ribbons.curl_amp');
  if (!Array.isArray(kr.spline_points) || kr.spline_points.length > 64) fail('IR_RANGE', 'spline_points must be array(<=64)');
  if (kr.enabled && kr.spline_points.length < 2) fail('IR_RANGE', 'spline_points needs >=2 points when enabled');
  kr.spline_points.forEach((pt, i) => vec3(pt, `spline_points[${i}]`));
  exactKeys(kr.volume_glow, ['color_hex', 'opacity', 'density'], 'kun_volume_ribbons.volume_glow');
  hex(kr.volume_glow.color_hex, 'volume_glow.color_hex'); num(kr.volume_glow.opacity, 0, 1, 'volume_glow.opacity'); num(kr.volume_glow.density, 0, 10, 'volume_glow.density');

  const json = JSON.stringify(ir), tokens = estimateTokens(json);
  if (tokens > MAX_IR_TOKENS) fail('IR_TOKEN_BUDGET', `Scene IR exceeds ${MAX_IR_TOKENS} tokens (${tokens})`);
  return { tokens, bytes: Buffer.byteLength(json, 'utf8') };
}

export function decodeJsonPointer(ptr) {
  if (typeof ptr !== 'string') fail('PATCH_PATH', `Invalid JSON Pointer: ${String(ptr)}`);
  if (ptr === '') return [];
  if (!ptr.startsWith('/')) fail('PATCH_PATH', `Invalid JSON Pointer: ${ptr}`);
  const parts = ptr.slice(1).split('/');
  if (parts.length > 16) fail('PATCH_PATH', `JSON Pointer too deep: ${ptr}`);
  return parts.map((raw) => {
    if (/~(?![01])/.test(raw)) fail('PATCH_PATH', `Invalid escape in JSON Pointer: ${ptr}`);
    const seg = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (FORBIDDEN_KEYS.has(seg)) fail('PROTO_POLLUTION', `Forbidden pointer segment "${seg}" in ${ptr}`);
    return seg;
  });
}

const arrIdx = (seg, len, dash) => (dash && seg === '-') ? len : (!IDX_RE.test(seg) ? fail('PATCH_PATH', `Invalid index "${seg}"`)
  : Number(seg) > len || (!dash && Number(seg) === len) ? fail('PATCH_RANGE', `Index ${seg} out of bounds`) : Number(seg));

function resolveParent(root, segs) {
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (Array.isArray(cur)) cur = cur[arrIdx(s, cur.length, false)];
    else if (isObj(cur) && hasOwn(cur, s)) cur = cur[s];
    else fail('PATCH_PATH', `Parent segment "${s}" not found`);
  }
  return [cur, segs[segs.length - 1]];
}

const getAt = (r, segs) => {
  if (!segs.length) return r;
  const [p, k] = resolveParent(r, segs);
  return Array.isArray(p) ? p[arrIdx(k, p.length, false)] : (isObj(p) && hasOwn(p, k) ? p[k] : fail('PATCH_PATH', `Missing "${k}"`));
};
const addAt = (r, segs, val) => {
  const [p, k] = resolveParent(r, segs);
  if (Array.isArray(p)) p.splice(arrIdx(k, p.length, true), 0, val);
  else if (isObj(p)) p[k] = val; else fail('PATCH_PATH', `Target parent not container at "${k}"`);
};
const removeAt = (r, segs) => {
  if (!segs.length) fail('PATCH_PATH', 'Cannot remove document root');
  const [p, k] = resolveParent(r, segs);
  if (Array.isArray(p)) return p.splice(arrIdx(k, p.length, false), 1)[0];
  if (isObj(p) && hasOwn(p, k)) { const old = p[k]; delete p[k]; return old; }
  return fail('PATCH_PATH', `Cannot remove missing "${k}"`);
};

export function applyJsonPatch(baseIr, patch) {
  if (!Array.isArray(patch) || !patch.length || patch.length > 128) fail('PATCH_INVALID', 'json_patch must be non-empty array (<=128 ops)');
  let draft = deepClonePlain(baseIr);
  for (let i = 0; i < patch.length; i++) {
    const op = patch[i];
    if (!isObj(op) || !PATCH_OPS.has(op.op)) fail('PATCH_OP', `Invalid patch op at ${i}`);
    exactKeys(op, op.op === 'remove' ? ['op', 'path'] : (op.op === 'move' || op.op === 'copy') ? ['op', 'path', 'from'] : ['op', 'path', 'value'], `patch[${i}]`);
    const segs = decodeJsonPointer(op.path);
    if (op.op === 'add') {
      const val = deepClonePlain(op.value, `patch[${i}].value`);
      if (!segs.length) draft = val; else addAt(draft, segs, val);
    } else if (op.op === 'remove') removeAt(draft, segs);
    else if (op.op === 'replace') {
      const val = deepClonePlain(op.value, `patch[${i}].value`);
      if (!segs.length) draft = val;
      else {
        const [p, k] = resolveParent(draft, segs);
        if (Array.isArray(p)) p[arrIdx(k, p.length, false)] = val;
        else if (isObj(p) && hasOwn(p, k)) p[k] = val; else fail('PATCH_PATH', `Cannot replace missing "${k}"`);
      }
    } else if (op.op === 'copy') {
      const val = deepClonePlain(getAt(draft, decodeJsonPointer(op.from)));
      if (!segs.length) draft = val; else addAt(draft, segs, val);
    } else if (op.op === 'move') {
      const from = decodeJsonPointer(op.from);
      if (segs.length > from.length && from.every((s, idx) => segs[idx] === s)) fail('PATCH_PATH', 'Cannot move into own descendant');
      if (from.length === segs.length && from.every((s, idx) => segs[idx] === s)) { getAt(draft, from); continue; }
      const moved = removeAt(draft, from);
      if (!segs.length) draft = moved; else addAt(draft, segs, moved);
    } else if (canonicalJson(getAt(draft, segs)) !== canonicalJson(deepClonePlain(op.value, `patch[${i}].value`))) {
      fail('PATCH_TEST_FAILED', `Test op failed at ${op.path}`);
    }
  }
  validateSceneIr(draft);
  return draft;
}
