// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { fileURLToPath } from 'node:url';

export const SCHEMA_URL = new URL('./schemas/beiming-scene-dsl.ir.schema.json', import.meta.url).href;
export const SCHEMA_PATH = fileURLToPath(SCHEMA_URL);

export {
  IR_BLOCKS, MAX_IR_TOKENS, SceneDslError, applyJsonPatch, canonicalJson,
  computeSnapshotId, decodeJsonPointer, deepClonePlain, estimateTokens, validateSceneIr,
} from './ir-validator.mjs';
export { compileSceneToTsl, kelvinToHex } from './tsl-compiler.mjs';
export { createSceneStore, sceneCreate, sceneGet, scenePatch, sceneRollback } from './store.mjs';
