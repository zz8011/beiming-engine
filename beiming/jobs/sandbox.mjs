// 北冥引擎 · beiming/jobs/sandbox.mjs 兼容转发层（权威实现见 core/jobs/sandbox.mjs）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import process from 'node:process';
import { resolveHostAuditPath, tryAppendProcessAudit } from './ledger.mjs';
import {
  planSandboxExec as corePlanSandboxExec,
  runInWorkspaceSandbox as coreRunInWorkspaceSandbox,
} from '../../core/jobs/sandbox.mjs';

export {
  AUTHOR_MODE,
  enforceAuthorMode,
  resolveWorkspace,
  buildContainerSpec,
  validateContainerSpec,
  detectSandboxBackend,
  WarmProcessPool,
} from '../../core/jobs/sandbox.mjs';

const defaultAuditPort = Object.freeze({ resolveHostAuditPath, tryAppendProcessAudit });

export function planSandboxExec(spec, options = {}) {
  if (!options || typeof options !== 'object') return corePlanSandboxExec(spec, options);
  return corePlanSandboxExec(spec, {
    ...options,
    env: Object.hasOwn(options, 'env') ? options.env : process.env,
  });
}

export function runInWorkspaceSandbox(options = {}) {
  if (!options || typeof options !== 'object') return coreRunInWorkspaceSandbox(options);
  return coreRunInWorkspaceSandbox({
    ...options,
    env: Object.hasOwn(options, 'env') ? options.env : process.env,
    auditPort: Object.hasOwn(options, 'auditPort') ? options.auditPort : defaultAuditPort,
  });
}
