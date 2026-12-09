// 北冥引擎 · Agent API 统一入口（保留 5 动词 SDK 兼容导出 + 新增 v4 单源控制面与推理网关导出）。
// SPDX-License-Identifier: MIT
export {
  compile, preview, render, inspect, diff, applyJsonPatchFix, isPlan, exposure,
  createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE,
} from './verbs.mjs';
export { runCli, isMain } from './cli.mjs';
export { createMcpServer, createV4McpServer, runStdioMcp } from './mcp.mjs';
export { createCoreHttpHandler, createCoreHttpServer } from './http-compat.mjs';
export {
  CONTRACT_VERSION, CONTRACT_VERBS, CONTRACT_VERB_NAMES, HTTP_ONLY_ENDPOINTS, HTTP_ONLY_NAMES,
  RUN_ACTIONS, FORBIDDEN_APPROVAL_VERBS, RETIRED_ROUTES, SAFETY_ANNOTATIONS,
  untuple, buildToolDefinitions, resolveRetiredRoute,
} from './contract.mjs';
export { PATCH_GUARDS, runPatchGuards, buildRefusalEnvelope } from './patch-guard.mjs';
export { rebaseDisjointOps, createV4ControlPlane, createV4HttpHandler, createV4HttpServer } from './server.mjs';
export { resolveBeimingHome, ensureSecureHome, connectSingletonDaemon, runMcpConnect } from './mcp-connect.mjs';
export { checkPosixPermissions, checkRuntimeLock, generateMcpConfig, runDoctor, formatDoctorReport } from './doctor.mjs';
export { createInferCas, computeRequestDigest, computePayloadDigest } from './infer/cas.mjs';
export { createInferGateway, INFER_KINDS, isLoopbackEndpoint } from './infer/gateway.mjs';
export { buildCapabilities, buildCapabilitiesRouter } from './capabilities.mjs';
export { createCompiledIndex } from './index/index.mjs';
