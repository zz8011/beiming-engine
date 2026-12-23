// @beiming/lookdev-loop 统一导出与 MCP 契约编排入口（MIT，零依赖、零 Playwright、零 GPL）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { composeContactSheet, DEFAULT_CHANNELS, generateLuminanceHeatmap, SHEET_HEIGHT, SHEET_WIDTH, SUMMARY_SLOT_RECT } from './contact-sheet.mjs';
import {
  ALLOWED_CHANNELS,
  ALLOWED_TARGET_TYPES,
  captureExternalProcessDriver,
  captureWebgpuUrlCdp,
  createDefaultDrivers,
  MAX_PATH_OR_URL_LEN,
  resolveSafeWorkspacePath,
  runLookdevCapture,
  SCHEMA_PATH,
  validateCaptureRequest,
} from './drivers.mjs';
import { startLookdevMcpStdio } from './mcp-server.mjs';
import { analyzeFrameMetrics, assertFrame, computeSsim, DEFAULT_THRESHOLDS, evaluateLookdevGate, validateThresholds } from './metrics.mjs';
import { decodePng, encodePng, MAX_PNG_DIM, readFileNoFollow, writePngAtomic } from './png-codec.mjs';

export function buildCapturePlan(req) {
  const v = validateCaptureRequest(req);
  return { ...v, driver: v.target_type === 'webgpu_url' ? 'chromium-cdp-external' : `${v.target_type}-external` };
}
export {
  ALLOWED_CHANNELS, ALLOWED_TARGET_TYPES, analyzeFrameMetrics, assertFrame, captureExternalProcessDriver,
  captureWebgpuUrlCdp, composeContactSheet, computeSsim, createDefaultDrivers, decodePng, DEFAULT_CHANNELS,
  DEFAULT_THRESHOLDS, encodePng, evaluateLookdevGate, generateLuminanceHeatmap, MAX_PATH_OR_URL_LEN,
  MAX_PNG_DIM, readFileNoFollow, resolveSafeWorkspacePath, runLookdevCapture, SCHEMA_PATH, SHEET_HEIGHT,
  SHEET_WIDTH, startLookdevMcpStdio, SUMMARY_SLOT_RECT, validateCaptureRequest, validateThresholds, writePngAtomic,
};
