// 北冥 A 档确定性校验原语统一导出（MIT，零 GPL 依赖）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

export {
  checkMeshManifold,
  checkMeshFile,
  detectManifoldBackend,
  parseObjToMesh,
  parseGltfToMesh,
  repairMeshWithManifold,
} from './manifold-gate.mjs';

export {
  validateGltfBuffer,
  validateGltfFile,
  detectGltfValidator,
} from './gltf-gate.mjs';

export {
  parseExrBuffer,
  checkExrExposure,
  checkExrFile,
  writeExrFloat32,
} from './exr-exposure-gate.mjs';

export {
  SCHEMA_VERSION,
  SCALE_16_TO_8,
  DEFAULT_BLOCK_SIZE,
  DEFAULT_MAX_PIXELS,
  DEFAULT_FAR_CHANNEL_THRESHOLD,
  DEFAULT_ADAPTIVE_FACTOR,
  DEFAULT_THRESHOLDS,
  MAX_ADAPTIVE_CAP,
  VisualDiffError,
  inspectPngSecurity,
  decodePngToRgb16,
  decodeMediaToRgb16ViaFfmpeg,
  evaluateVisualDiff16Bit,
  evaluateSequenceVisualDiff16Bit,
} from './visual-diff-gate.mjs';

export {
  BVH_GATE_SCHEMA_VERSION,
  BVH_GATE_EXIT_CODES,
  DEFAULT_BVH_OPTIONS,
  BvhGateError,
  normalizeIgnorePairs,
  validateBvhReport,
  detectBlenderBinary,
  runBvhInterpenetrationGate,
} from './bvh-gate.mjs';

export {
  STYLE_INDEX_EXIT_CODES,
  findStyles,
  showStyle,
  codeMapStyle,
  extractStyle,
} from './style-index-cli.mjs';

export {
  AV_REVIEW_GATE_SCHEMA_VERSION,
  MOTION_AV_GATE_EXIT_CODES,
  detectCadenceMismatch,
  detectRigidBoneDrift,
  compareTracks,
  validateAvReviewGateReport,
  AV_GATE_STATES,
  resolveReviewerModelRouting,
  evaluateAvReviewGate,
} from './motion-av-gate.mjs';

export {
  REHEARSAL_GATE_SCHEMA_VERSION,
  REHEARSAL_GATE_EXIT_CODES,
  REHEARSAL_GATE_CHECKS,
  fnv1aReverseFrameSignature,
  verifyFrameSignature,
  detectFootSlide,
  detectGraspAndWrist,
  detectEyeOcclusion,
  detectTextureSwim,
  runRehearsalGate,
} from './rehearsal-gate.mjs';
