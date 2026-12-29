// 北冥引擎 · Foundation 层统一导出入口（仅 Node 标准库，0 外部依赖，不引用任何业务域）。
// 后续模块一律 `import { ... } from './core/foundation/index.mjs'`，不要绕过这里去拼各文件的相对路径。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export { AtomicWriteError, atomicWriteJson, atomicWriteFile, atomicWriteFileSync, atomicTempPath, atomicTempSuffix, isAtomicTempName } from './atomic-fs.mjs';
export { LOG_FIELDS, SLOW_FRAME_MS, STDERR_TAIL_BYTES, createLogger, redactForExternal, redactSecrets, tailBytes } from './logger.mjs';
export { ConfigError, ENV_KEYS, ENV_SCHEMA, ffmpegBins, loadConfig, nearestEnvKey } from './config.mjs';
export { YamlError, isMap, isPair, isScalar, isSeq, parse, parseDocument } from './yaml.mjs';
export { REPRO_DIR_NAME, REPRO_FILES, ReproPayloadError, renderReproScript, shellQuote, writeReproBundle } from './repro.mjs';
export { DEFAULT_GRACE_MS, DEFAULT_MAX_BUFFER, DEFAULT_TIMEOUT_MS, SubprocessError, killProcessTree, runSubprocess } from './proc.mjs';
export {
  BUSY_TIMEOUT_MS, SYNC_TX_TIMEOUT_MS, TX_RETRIES, SqliteRuntimeError, importSqlite, isSqliteBusy,
  openSqliteWal, openSqliteWalSync, withSqliteBusyRetrySync, withSqliteTx, withSqliteTxSync,
} from './sqlite-runtime.mjs';
export {
  parseFilmDocument, readFilmDocument, readFilmDocumentAsync, tryParseFilmDocument, tryReadFilmDocument, tryReadFilmDocumentAsync,
} from './film-json.mjs';
export { FLAVOR_STEMS } from './flavor-words.mjs';
export { PngError, decodePng, encodePng, readPngInfo } from './png.mjs';
export { inRanges, parseFont, parseUnicodeRange } from './font.mjs';
export {
  AIGC_FIELD_ORDER, AUDIO_POSITIONS, AUDIO_RHYTHM_MORSE_AI, EXPLICIT, LABELS, RECORD_KEYS, VIDEO_EDGE_POSITIONS,
  buildAigcFields, buildServiceProviderCode, docClaims, ffmpegAigcTagArgs, ffmpegMetadataArgs, fileHasC2pa,
  formatAigcTagJson, formatAppendixEJson, hasC2pa, implicitLabel, parseAigcTagJson, parseAppendixEJson,
  parseImplicitLabel, platesProvenance, readAigcMetadata, readMp4Comment, validateAudioExplicitLabel,
  validateServiceProviderCode, validateUscc, validateVideoExplicitLabel, writeAigcTag,
} from './aigc.mjs';
export { sha256File, topLevelBoxes } from './media-probe.mjs';
export { missingComponents, parseList, parseVersion } from './ffmpeg.mjs';
export { ROOT as REPO_ROOT, candidates as pythonCandidates, mainWorktreeRoot, probePython, pythonEnv, repoVenvDir, resolvePython, venvPython, whichExecutable } from './python.mjs';
