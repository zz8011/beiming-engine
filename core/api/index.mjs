// 北冥引擎 · Agent API 统一入口（5 动词 SDK 兼容导出 + v4 单源控制面 / MCP / 连接器导出）。
// SPDX-License-Identifier: MIT
export {
  compile, preview, render, inspect, diff, applyJsonPatchFix, isPlan, exposure,
  createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE,
} from './verbs.mjs';
export { runCli, isMain } from './cli.mjs';
export { createV4McpServer, runStdioMcp } from './mcp.mjs';
export { createCoreHttpHandler, createCoreHttpServer } from './http-compat.mjs';
export { createV4ControlPlane, createV4HttpHandler, createV4HttpServer } from './server.mjs';
export { connectSingletonDaemon, ensureSecureHome, resolveBeimingHome, runMcpConnect } from './mcp-connect.mjs';
export { INGEST_RECEIPT_VERSION, ingestDirectorSpec } from './director-spec-ingest.mjs';
