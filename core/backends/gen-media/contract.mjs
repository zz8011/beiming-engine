// 北冥引擎 · 开放生成式媒体插件契约（ext.gen-video/1.0 & ext.gen-image/1.0）：
// 三通道条件输入、PrevisWorld refClass 机械防呆（Fail-Closed）、retake_budget<=3 预算熔断与单镜 Shot-CAS 哈希。
// 纯 MIT 开放中立底座，复用仓内 isValidShotId 与 ALL_REF_CLASSES/HYBRID_REF_CLASSES 单一权威定义。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ALL_REF_CLASSES, HYBRID_REF_CLASSES } from '../../kernel/director-spec.mjs';
import { CoreError, plainRecord, pointer, unsafeKey } from '../../kernel/errors.mjs';
import { isValidShotId } from '../../kernel/otio-spine.mjs';

export const GEN_VIDEO_CONTRACT_FORMAT = 'ext.gen-video/1.0';
export const GEN_IMAGE_CONTRACT_FORMAT = 'ext.gen-image/1.0';
export const GEN_VIDEO_BACKEND_ID = 'ext.gen-video';
export const GEN_IMAGE_BACKEND_ID = 'ext.gen-image';
export const GEN_MEDIA_CONTRACTS = Object.freeze({
  [GEN_VIDEO_BACKEND_ID]: GEN_VIDEO_CONTRACT_FORMAT,
  [GEN_IMAGE_BACKEND_ID]: GEN_IMAGE_CONTRACT_FORMAT,
});
export const RETAKE_BUDGET_MIN = 1;
export const RETAKE_BUDGET_MAX = 3;
export const VALID_GEN_VIDEO_MODES = Object.freeze(['i2v', 'v2v', 't2v', 'control_v2v']);
export const VALID_GEN_IMAGE_MODES = Object.freeze(['t2i', 'i2i', 'control_i2i', 'inpaint']);
export const VALID_TARGET_STYLES = Object.freeze(['photoreal_ambient', 'stylized_2d', 'stylized_3d', 'hybrid_editorial', 'neutral']);
export const VALID_RENDER_TIERS = Object.freeze(['proxy_l1_animatic', 'webgpu_final', 'cycles_final', 'hybrid_l1_ref']);
export const VALID_REF_CLASSES = ALL_REF_CLASSES;
export const ALLOWED_HYBRID_REF_CLASSES = HYBRID_REF_CLASSES;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_GEN_MEDIA_FILE_BYTES = 512 * 1024 * 1024;
const HASH_CHUNK_BYTES = 1024 * 1024;
const OPEN_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
export const GEN_MEDIA_SCHEMA = Object.freeze(JSON.parse(fs.readFileSync(new URL('./contract.schema.json', import.meta.url), 'utf8')));

const BASE_REQ_KEYS = ['format', 'shot_id', 'mode', 'ref_class', 'render_tier', 'target_style', 'proxy_video', 'reference_pack', 'shot_card', 'retake_budget', 'attempt', 'seed', 'timeout_ms'];
const VIDEO_REQ_KEYS = new Set([...BASE_REQ_KEYS, 'forbid_l3_hero_i2v']);
const IMAGE_REQ_KEYS = new Set(BASE_REQ_KEYS);
const PROXY_VIDEO_KEYS = new Set(['path', 'depth_path', 'normal_path', 'mask_path', 'sha256', 'depth_sha256', 'normal_sha256', 'mask_sha256']);
const PROXY_CHANNELS = Object.freeze([['path', 'sha256'], ['depth_path', 'depth_sha256'], ['normal_path', 'normal_sha256'], ['mask_path', 'mask_sha256']]);
const REF_ITEM_KEYS = new Set(['id', 'ref_class', 'path', 'sha256', 'role']);
const SHOT_CARD_KEYS = new Set(['prompt', 'negative_prompt', 'camera_motion', 'focal_length_mm', 'action', 'duration_sec', 'fps', 'resolution', 'seed']);

const fail = (code, at, received, expected, message) => {
  throw new CoreError({ code, path: at, received, expected, ...(message ? { message } : {}) });
};

export function assertAllowedKeys(obj, allowed, at) {
  for (const key of Object.keys(obj)) {
    if (unsafeKey(key) || !allowed.has(key)) fail('UNKNOWN_FIELD', pointer(at, key), key, `仅允许 ${[...allowed].join(', ')}`);
  }
}

const assertSha256 = (v, at) => (typeof v === 'string' && SHA256_HEX_RE.test(v) ? v : fail('INVALID_VALUE', at, v, '64 位小写十六进制 sha256 摘要'));
const assertEnum = (v, list, at) => (typeof v === 'string' && list.includes(v) ? v : fail('INVALID_VALUE', at, v, list.join(' | ')));
const assertInt = (v, min, max, at, code = 'INVALID_VALUE') => (Number.isInteger(v) && v >= min && v <= max ? v : fail(code, at, v, `整数 ${min}..${max}`));

/** 词法级相对路径校验：拒绝空串、空字节、绝对路径（POSIX/Windows 盘符/UNC）及 `..` 目录穿越。 */
export function assertSafeRelativePath(raw, at) {
  if (typeof raw !== 'string') fail('INVALID_PATH_TRAVERSAL', at, raw, '工作区内非空相对路径');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    fail('INVALID_PATH_TRAVERSAL', at, raw, '禁止空路径、空字节与绝对路径');
  }
  const parts = trimmed.replaceAll('\\', '/').split('/');
  if (parts.some((p) => p === '' || p === '..' || unsafeKey(p))) fail('INVALID_PATH_TRAVERSAL', at, raw, '禁止目录穿越（..）与非法路径段');
  return parts.join('/');
}

/** 磁盘级工作区 containment 校验：拒绝符号链接与 realpath 逃逸到 workspaceRoot 之外。 */
export function assertSafeWorkspacePath(workspaceRoot, relPath, at) {
  const safeRel = assertSafeRelativePath(relPath, at);
  const rootReal = fs.realpathSync(workspaceRoot);
  let cur = rootReal;
  for (const seg of safeRel.split('/')) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) fail('INVALID_PATH_TRAVERSAL', at, relPath, '禁止符号链接逃逸');
    const rel = path.relative(rootReal, fs.realpathSync(cur));
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      fail('INVALID_PATH_TRAVERSAL', at, relPath, '路径不得逃逸工作区根目录');
    }
  }
  return safeRel;
}

const checkPath = (raw, at, root) => (root ? assertSafeWorkspacePath(root, raw, at) : assertSafeRelativePath(raw, at));

/** 受控 fd 绑定流式 SHA-256 校验：O_NOFOLLOW+O_NONBLOCK 打开、fstatSync 体积上限与普通文件校验、1 MiB 分块读，杜绝 OOM 与 TOCTOU。 */
export function hashWorkspaceFileSync(root, relPath, at, { maxBytes = MAX_GEN_MEDIA_FILE_BYTES, expectedBytes = null, bytesAt = at } = {}) {
  const safePath = assertSafeWorkspacePath(root, relPath, at);
  const abs = path.join(fs.realpathSync(root), safePath);
  let fd;
  try { fd = fs.openSync(abs, OPEN_NOFOLLOW_FLAGS); } catch (err) {
    if (err?.code === 'ELOOP') fail('INVALID_PATH_TRAVERSAL', at, relPath, '禁止符号链接逃逸');
    fail('VERIFY_ASSET_MISSING', at, relPath, `工作区内可读普通文件（${err?.code ?? err?.message}）`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('VERIFY_ASSET_MISSING', at, relPath, '工作区内真实存在的普通文件');
    if (fs.constants.O_NOFOLLOW === undefined) {
      const lst = fs.lstatSync(abs, { throwIfNoEntry: false });
      if (!lst || lst.isSymbolicLink()) fail('INVALID_PATH_TRAVERSAL', at, relPath, '禁止符号链接逃逸');
      if (!lst.isFile() || (st.ino !== 0 && (lst.dev !== st.dev || lst.ino !== st.ino))) fail('VERIFY_ASSET_MISSING', at, relPath, '文件在打开期间被替换');
    }
    if (st.size > maxBytes) fail('VERIFY_ASSET_TOO_LARGE', bytesAt, st.size, `<= ${maxBytes} 字节`);
    if (expectedBytes !== null && st.size !== expectedBytes) fail('VERIFY_DIGEST_MISMATCH', bytesAt, st.size, expectedBytes);
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let total = 0;
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      total += n;
      if (total > maxBytes || total > st.size) fail('VERIFY_ASSET_TOO_LARGE', bytesAt, total, `<= ${Math.min(maxBytes, st.size)} 字节`);
      hash.update(buf.subarray(0, n));
    }
    if (expectedBytes !== null && total !== expectedBytes) fail('VERIFY_DIGEST_MISMATCH', bytesAt, total, expectedBytes);
    return { safePath, bytes: total, sha256: hash.digest('hex') };
  } finally {
    fs.closeSync(fd);
  }
}

function validateProxyVideo(raw, at, root, verifyDigests) {
  if (!plainRecord(raw)) fail('INVALID_VALUE', at, raw, 'proxy_video 普通对象');
  assertAllowedKeys(raw, PROXY_VIDEO_KEYS, at);
  const out = {};
  for (const [pathKey, shaKey] of PROXY_CHANNELS) {
    if (raw[pathKey] === undefined) {
      if (raw[shaKey] !== undefined) fail('INVALID_VALUE', pointer(at, shaKey), raw[shaKey], `需同时提供 ${pathKey}`);
      continue;
    }
    const safePath = checkPath(raw[pathKey], pointer(at, pathKey), root);
    out[pathKey] = safePath;
    if (raw[shaKey] !== undefined) out[shaKey] = assertSha256(raw[shaKey], pointer(at, shaKey));
    if (verifyDigests && root) {
      const actual = hashWorkspaceFileSync(root, safePath, pointer(at, pathKey)).sha256;
      if (out[shaKey] !== undefined && actual !== out[shaKey]) fail('VERIFY_ASSET_DIGEST_MISMATCH', pointer(at, shaKey), out[shaKey], actual);
      out[shaKey] = actual;
    }
  }
  if (out.path === undefined) fail('INVALID_VALUE', pointer(at, 'path'), raw.path, '工作区内非空相对路径');
  return Object.freeze(out);
}

function validateReferencePack(raw, at, root, verifyDigests) {
  if (!Array.isArray(raw)) fail('INVALID_VALUE', at, raw, 'reference_pack 数组');
  const seen = new Set();
  return Object.freeze(raw.map((item, i) => {
    const itemAt = pointer(at, i);
    if (!plainRecord(item)) fail('INVALID_VALUE', itemAt, item, 'reference_pack 元素对象');
    assertAllowedKeys(item, REF_ITEM_KEYS, itemAt);
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || id.length > 64 || unsafeKey(id) || seen.has(id)) fail('INVALID_VALUE', pointer(itemAt, 'id'), item.id, 'reference_pack 内唯一安全标识（<=64）');
    seen.add(id);
    const ref_class = assertEnum(item.ref_class, VALID_REF_CLASSES, pointer(itemAt, 'ref_class'));
    const safePath = checkPath(item.path, pointer(itemAt, 'path'), root);
    const sha256 = assertSha256(item.sha256, pointer(itemAt, 'sha256'));
    if (verifyDigests && root) {
      const actual = hashWorkspaceFileSync(root, safePath, pointer(itemAt, 'path')).sha256;
      if (actual !== sha256) fail('VERIFY_ASSET_DIGEST_MISMATCH', pointer(itemAt, 'sha256'), sha256, actual);
    }
    const out = { id, ref_class, path: safePath, sha256 };
    if (item.role !== undefined) {
      if (typeof item.role !== 'string' || !item.role.trim() || item.role.trim().length > 64) fail('INVALID_VALUE', pointer(itemAt, 'role'), item.role, '非空 role（<=64）');
      out.role = item.role.trim();
    }
    return Object.freeze(out);
  }));
}

function validateShotCard(raw, at) {
  if (!plainRecord(raw)) fail('INVALID_VALUE', at, raw, 'shot_card 普通对象');
  assertAllowedKeys(raw, SHOT_CARD_KEYS, at);
  if (typeof raw.prompt !== 'string' || !raw.prompt.trim() || raw.prompt.length > 4000) fail('INVALID_VALUE', pointer(at, 'prompt'), raw.prompt, '非空 prompt（<=4000）');
  const out = { prompt: raw.prompt.trim() };
  if (raw.negative_prompt !== undefined) {
    if (typeof raw.negative_prompt !== 'string' || raw.negative_prompt.length > 2000) fail('INVALID_VALUE', pointer(at, 'negative_prompt'), raw.negative_prompt, '字符串（<=2000）');
    out.negative_prompt = raw.negative_prompt;
  }
  for (const [k, max] of [['camera_motion', 200], ['action', 500]]) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] !== 'string' || !raw[k].trim() || raw[k].length > max) fail('INVALID_VALUE', pointer(at, k), raw[k], `非空字符串（<=${max}）`);
      out[k] = raw[k].trim();
    }
  }
  for (const [k, max] of [['focal_length_mm', 1200], ['duration_sec', 120]]) {
    if (raw[k] !== undefined) {
      if (typeof raw[k] !== 'number' || !Number.isFinite(raw[k]) || raw[k] <= 0 || raw[k] > max) fail('INVALID_VALUE', pointer(at, k), raw[k], `(0, ${max}] 有限正数`);
      out[k] = raw[k];
    }
  }
  if (raw.fps !== undefined) out.fps = assertInt(raw.fps, 1, 120, pointer(at, 'fps'));
  if (raw.resolution !== undefined) {
    if (!Array.isArray(raw.resolution) || raw.resolution.length !== 2 || !raw.resolution.every((n) => Number.isSafeInteger(n) && n >= 2 && n % 2 === 0)) {
      fail('INVALID_VALUE', pointer(at, 'resolution'), raw.resolution, '正偶数宽高 [w, h]');
    }
    out.resolution = Object.freeze([raw.resolution[0], raw.resolution[1]]);
  }
  if (raw.seed !== undefined) out.seed = assertInt(raw.seed, 0, Number.MAX_SAFE_INTEGER, pointer(at, 'seed'));
  return Object.freeze(out);
}

/** PrevisWorld refClass 机械防呆红线：写实空镜 I2V / hybrid_l1_ref 永久禁止 l3_hero。 */
function enforcePrevisWorldRefClass(req, isVideo) {
  const forbidden = req.render_tier === 'hybrid_l1_ref'
    || (isVideo && req.mode === 'i2v' && req.target_style === 'photoreal_ambient')
    || (isVideo && req.forbid_l3_hero_i2v === true);
  if (!forbidden) return;
  if (req.ref_class === 'l3_hero') {
    fail('PREVISWORLD_L3_HERO_I2V_FORBIDDEN', '/request/ref_class', 'l3_hero', ALLOWED_HYBRID_REF_CLASSES.join(' | '),
      'PrevisWorld 机械防呆拦截：写实空镜 I2V / hybrid_l1_ref 永久禁止传入 l3_hero，请改用 l1_blockout 或 still_frame');
  }
  for (let i = 0; i < req.reference_pack.length; i++) {
    if (req.reference_pack[i].ref_class === 'l3_hero') {
      fail('PREVISWORLD_L3_HERO_I2V_FORBIDDEN', `/request/reference_pack/${i}/ref_class`, 'l3_hero', ALLOWED_HYBRID_REF_CLASSES.join(' | '),
        'PrevisWorld 机械防呆拦截：reference_pack 中禁止携带 l3_hero 驱动底图用于写实空镜 I2V / hybrid_l1_ref');
    }
  }
}

function validateCore(raw, { expectedFormat, allowedKeys, validModes, isVideo, workspaceRoot = null, verifyDigests = false }) {
  if (!plainRecord(raw)) fail('INVALID_VALUE', '/request', raw, `${expectedFormat} 普通对象`);
  assertAllowedKeys(raw, allowedKeys, '/request');
  if (raw.format !== expectedFormat) fail('INVALID_VALUE', '/request/format', raw.format, expectedFormat);
  if (!isValidShotId(raw.shot_id)) fail('INVALID_VALUE', '/request/shot_id', raw.shot_id, '合法 shot_id（字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64）');
  const mode = assertEnum(raw.mode, validModes, '/request/mode');
  const ref_class = assertEnum(raw.ref_class, VALID_REF_CLASSES, '/request/ref_class');
  if (raw.render_tier !== undefined) assertEnum(raw.render_tier, VALID_RENDER_TIERS, '/request/render_tier');
  if (raw.target_style !== undefined) assertEnum(raw.target_style, VALID_TARGET_STYLES, '/request/target_style');
  if (isVideo && raw.forbid_l3_hero_i2v !== undefined && typeof raw.forbid_l3_hero_i2v !== 'boolean') {
    fail('INVALID_VALUE', '/request/forbid_l3_hero_i2v', raw.forbid_l3_hero_i2v, '布尔值');
  }
  const retake_budget = assertInt(raw.retake_budget, RETAKE_BUDGET_MIN, RETAKE_BUDGET_MAX, '/request/retake_budget', 'RETAKE_BUDGET_EXCEEDED');
  const attempt = assertInt(raw.attempt ?? 1, 1, retake_budget, '/request/attempt', 'RETAKE_BUDGET_EXCEEDED');
  if (raw.seed !== undefined) assertInt(raw.seed, 0, Number.MAX_SAFE_INTEGER, '/request/seed');
  if (raw.timeout_ms !== undefined) assertInt(raw.timeout_ms, 1000, 3_600_000, '/request/timeout_ms');

  const normalized = Object.freeze({
    format: expectedFormat, shot_id: raw.shot_id, mode, ref_class,
    ...(raw.render_tier !== undefined ? { render_tier: raw.render_tier } : {}),
    ...(raw.target_style !== undefined ? { target_style: raw.target_style } : {}),
    ...(isVideo && raw.forbid_l3_hero_i2v !== undefined ? { forbid_l3_hero_i2v: raw.forbid_l3_hero_i2v } : {}),
    ...(raw.proxy_video !== undefined ? { proxy_video: validateProxyVideo(raw.proxy_video, '/request/proxy_video', workspaceRoot, verifyDigests) } : {}),
    reference_pack: validateReferencePack(raw.reference_pack, '/request/reference_pack', workspaceRoot, verifyDigests),
    shot_card: validateShotCard(raw.shot_card, '/request/shot_card'),
    retake_budget, attempt,
    ...(raw.seed !== undefined ? { seed: raw.seed } : {}),
    ...(raw.timeout_ms !== undefined ? { timeout_ms: raw.timeout_ms } : {}),
  });
  enforcePrevisWorldRefClass(normalized, isVideo);
  return normalized;
}

export const validateGenVideoRequest = (raw, opts = {}) => validateCore(raw, {
  expectedFormat: GEN_VIDEO_CONTRACT_FORMAT, allowedKeys: VIDEO_REQ_KEYS, validModes: VALID_GEN_VIDEO_MODES,
  isVideo: true, workspaceRoot: opts.workspaceRoot ?? null, verifyDigests: opts.verifyDigests === true,
});

export const validateGenImageRequest = (raw, opts = {}) => validateCore(raw, {
  expectedFormat: GEN_IMAGE_CONTRACT_FORMAT, allowedKeys: IMAGE_REQ_KEYS, validModes: VALID_GEN_IMAGE_MODES,
  isVideo: false, workspaceRoot: opts.workspaceRoot ?? null, verifyDigests: opts.verifyDigests === true,
});

export const buildGenVideoRequest = (input, opts = {}) => (
  plainRecord(input) ? validateGenVideoRequest({ format: GEN_VIDEO_CONTRACT_FORMAT, ...input }, opts)
    : fail('INVALID_VALUE', '/request', input, `${GEN_VIDEO_CONTRACT_FORMAT} 请求参数对象`)
);

export const buildGenImageRequest = (input, opts = {}) => (
  plainRecord(input) ? validateGenImageRequest({ format: GEN_IMAGE_CONTRACT_FORMAT, ...input }, opts)
    : fail('INVALID_VALUE', '/request', input, `${GEN_IMAGE_CONTRACT_FORMAT} 请求参数对象`)
);

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  return out;
}

/** 确定性单镜 Shot-CAS 缓存键：只依赖该镜规范化输入（不含传输层 timeout_ms），改单镜绝不波及其他镜头。 */
export function computeGenShotHash(req, opts = {}) {
  const validated = req?.format === GEN_IMAGE_CONTRACT_FORMAT ? validateGenImageRequest(req, opts) : validateGenVideoRequest(req, opts);
  const { timeout_ms: _ignored, ...casPayload } = validated;
  return createHash('sha256').update(JSON.stringify(canonicalize(casPayload))).digest('hex');
}
