// packages/audio：零外部依赖的内存音频母带与帧率精确对齐。
export {
  ABS_GATE_LUFS, REL_GATE_LU, designPolyphase, integratedLoudness, kWeightingFilters,
  measureLoudness, truePeakDb, truePeakLinear,
} from './bs1770.mjs';
export { LIMITER_MARGIN_DB, LOOKAHEAD, MAX_GAIN_DB, master } from './master.mjs';
export {
  AAC_PREROLL_SAMPLES, MAX_AAC_PREROLL_SAMPLES, SAMPLE_RATE, anchorStart,
  computeAacPrerollPlan, filmSampleCount, frameToSample, globalSample,
  normalizeAacPrerollSamples, parseRational, trimAacPrerollSamples,
} from './timeline.mjs';
export {
  ALLOWED_LICENSES, AUDIO_LOCK_SCHEMA, AudioLockError, BLOCKED_NON_COMMERCIAL_MODELS,
  POLICY_GPU_BNE_FIRST, POLICY_REAL_FIRST, VALID_POLICIES, VALID_TIERS,
  assertCommercialSafeProvenance, computeCueKey, loadAudioLock, safeUnderDir, saveAudioLock,
  sha256File, validateAudioLock, validateLockEntry, validateRelPath, verifyLockEntry,
} from './audio-lock.mjs';
export {
  BNE_MAGIC, BNE_MAGIC_BYTES, BNE_MAX_PACK_BYTES, BNE_MIN_VALID_BYTES,
  CORE_BNE_MANIFEST_SCHEMA, CoreBneError, inspectBneHeader, loadCoreBneManifest, matchCoreBneAsset,
} from './core-bne.mjs';
export { SfxResolveError, resolveSfx, resolveSfxBatch } from './resolve-sfx.mjs';
export {
  SFX_GATE_CODES, FORBIDDEN_SYNTH_SOURCE_KINDS, DEFAULT_SFX_GATE_THRESHOLDS,
  assertRealSfxProvenance, parseWavPcm, analyzeSfxAcoustics, evaluateRealSfxGate,
} from './sfx-provenance-gate.mjs';
