// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Public entry for @beiming/beiming-3d-gate (Slice 1A static GLB gate + Slice 1B WebGPU CDP gate & MCP stdio server).

import { fileURLToPath } from 'node:url';

export { BUDGET_PROFILES } from './budgets.mjs';
export { compactGateResult, gateInspectGlb } from './inspect-glb.mjs';
export { gateInspectWebgpuScene } from './webgpu-gate.mjs';
export { createGateMcpHandler, startGateMcpStdio } from './mcp-server.mjs';

export const SCHEMA_PATH = fileURLToPath(
  new URL('./schemas/beiming-3d-gate.mcp.schema.json', import.meta.url),
);
