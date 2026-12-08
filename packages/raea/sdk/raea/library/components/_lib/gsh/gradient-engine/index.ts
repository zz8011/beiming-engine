// From remocn (https://github.com/Remocn/remocn), MIT, (c) 2026 Remocn: see ../../../CREDITS.md. Changed for beiming-raea: imports and fonts.
export type { ExportLimits, ExportRenderer } from "./export";
export {
  createExportRenderer,
  getExportLimits,
  resolveParamsColors,
} from "./export";
export { staticFallbackCss } from "./fallback";
export type { GradientKindDefinition } from "./kind";
export { getKind, kindDefaults, listKinds, registerKind } from "./kinds";
export {
  LOOP_RADIUS,
  loopPhase,
  loopVector,
  loopVectorAtPhase,
  splitTiles,
  videoFrameTimes,
} from "./loop";
export type { MountedGradient, MountOptions } from "./mount";
export { mountGradient } from "./mount";
export {
  defaultParams,
  mergeParams,
  normalizeParams,
  parseParams,
  serializeParams,
} from "./params";
export {
  contextStats,
  MAX_LIVE_CONTEXTS,
  PIXEL_BUDGET,
  PRIMARY_PIXEL_BUDGET,
  paceStats,
  resetPace,
  setPixelBudget,
  takePaintStats,
} from "./scheduler";
export type {
  FrameInput,
  GradientKind,
  GradientParams,
  GradientRenderer,
  RenderTarget,
} from "./types";
