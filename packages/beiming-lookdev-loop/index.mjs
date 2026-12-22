// @beiming/lookdev-loop 统一导出与 MCP 契约编排入口（MIT，零依赖、零 Playwright、零 GPL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { composeContactSheet, DEFAULT_CHANNELS, generateLuminanceHeatmap, SHEET_HEIGHT, SHEET_WIDTH, SUMMARY_SLOT_RECT } from './contact-sheet.mjs';
import { analyzeFrameMetrics, assertFrame, computeSsim, DEFAULT_THRESHOLDS, evaluateLookdevGate, validateThresholds } from './metrics.mjs';
import { decodePng, encodePng, lookdevError, MAX_PNG_DIM, writePngAtomic } from './png-codec.mjs';

export const SCHEMA_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'schemas', 'beiming-lookdev-loop.mcp.schema.json');
export const ALLOWED_TARGET_TYPES = Object.freeze(['webgpu_url', 'bob_script', 'blender_py']);
export const ALLOWED_CHANNELS = DEFAULT_CHANNELS;

const isUnsafeRelPath = (p) => typeof p !== 'string' || p.trim().length === 0 || p.includes('\0') || path.isAbsolute(p) || path.win32.isAbsolute(p) || /^[A-Za-z]:/.test(p) || /^[/\\]{2}/.test(p) || p.split(/[/\\]/).includes('..') || /^(?:\.\.\/|\.\.$)/.test(path.posix.normalize(p.replace(/\\/g, '/')));
export function resolveSafeWorkspacePath(relPath, cwd = process.cwd()) {
  if (isUnsafeRelPath(relPath)) throw lookdevError('PATH_TRAVERSAL', `path escapes workspace boundary: ${String(relPath)}`);
  const segs = relPath.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (segs.length === 0) throw lookdevError('PATH_TRAVERSAL', `invalid workspace-relative path: ${String(relPath)}`);
  let root, realLast;
  try { root = fs.realpathSync(cwd); } catch (err) { throw lookdevError('PATH_TRAVERSAL', `cannot resolve workspace root: ${err?.code ?? err?.message}`); }
  let last = root, cur = root;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) { if (err?.code === 'ENOENT') break; throw lookdevError('PATH_TRAVERSAL', `cannot inspect path segment: ${relPath} (${err?.code ?? err?.message})`); }
    if (st.isSymbolicLink()) throw lookdevError('PATH_TRAVERSAL', `symlink path rejected: ${relPath}`);
    last = cur;
  }
  try { realLast = fs.realpathSync(last); } catch (err) { throw lookdevError('PATH_TRAVERSAL', `cannot resolve real path: ${relPath} (${err?.code ?? err?.message})`); }
  const rel = path.relative(root, realLast);
  if (rel !== '' && (/^\.\.(?:[/\\]|$)/.test(rel) || path.isAbsolute(rel))) throw lookdevError('PATH_TRAVERSAL', `resolved path escapes workspace boundary: ${relPath}`);
  return path.join(root, ...segs);
}
function assertSafeSource(targetType, source) {
  if (typeof source !== 'string' || source.trim().length === 0 || source.includes('\0')) throw lookdevError('INVALID_SOURCE', 'source must be a non-empty string without null bytes');
  if (targetType === 'webgpu_url') {
    let url; try { url = new URL(source); } catch { throw lookdevError('INVALID_SOURCE', `invalid URL: ${source}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw lookdevError('INVALID_SOURCE', `disallowed URL protocol: ${url.protocol}`);
    return source;
  }
  if (isUnsafeRelPath(source)) throw lookdevError('PATH_TRAVERSAL', `source path escapes workspace boundary: ${source}`);
  return source;
}
export function validateCaptureRequest(req) {
  if (!req || typeof req !== 'object') throw lookdevError('INVALID_REQUEST', 'request must be an object');
  if (!ALLOWED_TARGET_TYPES.includes(req.target_type)) throw lookdevError('INVALID_TARGET_TYPE', `unsupported target_type: ${String(req.target_type)}`);
  const source = assertSafeSource(req.target_type, req.source);
  if (req.previous_sheet_path !== undefined && isUnsafeRelPath(req.previous_sheet_path)) throw lookdevError('PATH_TRAVERSAL', `invalid previous_sheet_path: ${req.previous_sheet_path}`);
  if (req.output_path !== undefined && isUnsafeRelPath(req.output_path)) throw lookdevError('PATH_TRAVERSAL', `invalid output_path: ${req.output_path}`);
  if (typeof req.camera_rig_id !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(req.camera_rig_id)) throw lookdevError('INVALID_CAMERA_RIG', `invalid camera_rig_id: ${String(req.camera_rig_id)}`);
  const channels = req.channels ?? [...ALLOWED_CHANNELS], seen = new Set();
  if (!Array.isArray(channels) || channels.length === 0) throw lookdevError('INVALID_CHANNELS', 'channels must be a non-empty array');
  for (const ch of channels) {
    if (!ALLOWED_CHANNELS.includes(ch)) throw lookdevError('INVALID_CHANNEL', `unsupported channel: ${String(ch)}`);
    if (seen.has(ch)) throw lookdevError('INVALID_CHANNELS', `duplicate channel: ${ch}`);
    seen.add(ch);
  }
  const out = { target_type: req.target_type, source, camera_rig_id: req.camera_rig_id, channels, thresholds: validateThresholds(req.thresholds) };
  if (req.previous_sheet_path !== undefined) out.previous_sheet_path = req.previous_sheet_path;
  if (req.output_path !== undefined) out.output_path = req.output_path;
  return out;
}
// Slice 2B extension point: external process drivers for webgpu_url (system Chromium CDP), bob_script, blender_py.
export function buildCapturePlan(req) { const v = validateCaptureRequest(req); return { ...v, driver: v.target_type === 'webgpu_url' ? 'chromium-cdp-external' : `${v.target_type}-external` }; }
const toFrame = (v) => (v instanceof Uint8Array ? decodePng(v) : v);
export function runLookdevCapture({ request, frames, previousSheetPng = null, outputPath = null }) {
  const valid = validateCaptureRequest(request);
  // 读写路径均在落盘/读盘前过逐段 lstat + realpath 边界校验，封死 symlink 目录与悬空 symlink 逃逸。
  const outRaw = outputPath ?? valid.output_path ?? null, safeOutPath = outRaw !== null ? resolveSafeWorkspacePath(outRaw) : null;
  const safePrevPath = valid.previous_sheet_path !== undefined ? resolveSafeWorkspacePath(valid.previous_sheet_path) : null;
  if (!frames || typeof frames !== 'object' || Array.isArray(frames) || Object.keys(frames).length === 0) {
    return { schema_version: 1, pass: false, target_type: valid.target_type, camera_rig_id: valid.camera_rig_id, channels: valid.channels, contact_sheet: null, metrics: null, thresholds: { black_clip_max_pct: valid.thresholds.black_clip_max_pct ?? DEFAULT_THRESHOLDS.blackClipMaxPct, white_clip_max_pct: valid.thresholds.white_clip_max_pct ?? DEFAULT_THRESHOLDS.whiteClipMaxPct }, errors: [{ code: 'MISSING_FRAMES', message: 'frames map is empty or missing' }] };
  }
  const decoded = Object.fromEntries(Object.entries(frames).map(([k, v]) => [k, toFrame(v)]));
  for (const [k, f] of Object.entries(decoded)) assertFrame(f, k);
  const primaryKey = decoded.beauty ? 'beauty' : valid.channels.find((ch) => ch !== 'luminance_heatmap' && decoded[ch]) ?? Object.keys(decoded).find((ch) => ch !== 'luminance_heatmap') ?? valid.channels.find((ch) => decoded[ch]);
  if (!primaryKey) throw lookdevError('MISSING_CHANNEL', `required channel missing: ${valid.channels[0]}`);
  let prevRef = previousSheetPng;
  if (prevRef == null && safePrevPath !== null) {
    try { prevRef = fs.readFileSync(safePrevPath); } catch (err) { throw lookdevError('PNG_READ_FAILED', `cannot read previous_sheet_path: ${err.message}`); }
  }
  const baseMetrics = analyzeFrameMetrics(decoded[primaryKey]);
  const baseSheet = composeContactSheet({ frames: decoded, cameraRigId: valid.camera_rig_id, targetType: valid.target_type, channels: valid.channels, metrics: baseMetrics, gate: null });
  const ssimResult = prevRef != null ? computeSsim(decodePng(baseSheet.png), toFrame(prevRef), { excludeRect: SUMMARY_SLOT_RECT }) : null;
  const metrics = { ...baseMetrics, ssim: ssimResult ? ssimResult.ssim : null, diff_ratio: ssimResult ? ssimResult.diff_ratio : null, changed_region_ratio: ssimResult ? ssimResult.changed_region_ratio : null };
  const gate = evaluateLookdevGate({ metrics: baseMetrics, ssimResult, thresholds: valid.thresholds });
  const finalSheet = composeContactSheet({ frames: decoded, cameraRigId: valid.camera_rig_id, targetType: valid.target_type, channels: valid.channels, metrics, gate, outputPath: safeOutPath });
  return {
    schema_version: 1, pass: gate.pass, target_type: valid.target_type, camera_rig_id: valid.camera_rig_id, channels: valid.channels,
    contact_sheet: { path: finalSheet.path, file_url: finalSheet.path ? pathToFileURL(finalSheet.path).href : null, format: 'png', width: SHEET_WIDTH, height: SHEET_HEIGHT, sha256: finalSheet.sha256, slots: finalSheet.slots },
    metrics, thresholds: gate.thresholds, errors: gate.errors,
  };
}
export { composeContactSheet, analyzeFrameMetrics, assertFrame, computeSsim, generateLuminanceHeatmap, evaluateLookdevGate, validateThresholds, decodePng, encodePng, writePngAtomic, MAX_PNG_DIM, SHEET_WIDTH, SHEET_HEIGHT, SUMMARY_SLOT_RECT, DEFAULT_CHANNELS, DEFAULT_THRESHOLDS };
