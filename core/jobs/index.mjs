// 北冥引擎 · core/jobs 统一导出入口（Phase 3 · P3-S2）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export {
  DEVICE_CLASSES, TERMINAL_STATES, JobStoreError, SqliteJobStore, createSqliteJobStore,
  normalizeShards,
} from './sqlite-store.mjs';
export { createLegacyJobStoreAdapter } from './legacy-adapter.mjs';
export { createLocalExecutor, LocalExecutorError } from './local-executor.mjs';
