// 北冥引擎 · Agent API 统一入口。
// SPDX-License-Identifier: MIT
export {
  compile, preview, render, inspect, diff, applyJsonPatchFix, isPlan, exposure,
  createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE,
} from './verbs.mjs';
export { runCli, isMain } from './cli.mjs';
export { createMcpServer, runStdioMcp } from './mcp.mjs';
export { createCoreHttpHandler, createCoreHttpServer } from './http-compat.mjs';
