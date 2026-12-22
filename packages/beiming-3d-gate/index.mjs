// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Public entry for @beiming/beiming-3d-gate (Slice 1A: contract schema + static GLB gate).

import { fileURLToPath } from 'node:url';

export { BUDGET_PROFILES } from './budgets.mjs';
export { compactGateResult, gateInspectGlb } from './inspect-glb.mjs';

export const SCHEMA_PATH = fileURLToPath(
  new URL('./schemas/beiming-3d-gate.mcp.schema.json', import.meta.url),
);
