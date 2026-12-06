// 兼容薄转发入口：具体实现统一收拢在 core/kernel/interp.mjs（BM-SPEC-2026-CORE-02 §1.2 & §4.2 INV-01）。
// 为完整兼容既有 beiming/kernel/eval 调用方与单测契约，interpVec3 / interpQuat 在未显式传入 options.boundary 时默认走 hold 模式；
// 新代码应直接使用 core/kernel/interp.mjs（默认 extrapolate，支持 shotFrames + 1 边界样本与末帧速度外推）或显式传入 { boundary: 'extrapolate' }。
import {
  clampShotSample,
  evalClosedForm,
  interpQuat as coreInterpQuat,
  interpScalar,
  interpVec3 as coreInterpVec3,
  slerpQuat,
} from '../../../core/kernel/interp.mjs';

export { clampShotSample, evalClosedForm, interpScalar, slerpQuat };

function legacyOptions(options) {
  if (options === undefined) return { boundary: 'hold' };
  if (options === null || typeof options !== 'object') return options;
  return options.boundary === undefined ? { ...options, boundary: 'hold' } : options;
}

export function interpVec3(samples, f, sub, shotFrames, options) {
  return coreInterpVec3(samples, f, sub, shotFrames, legacyOptions(options));
}

export function interpQuat(samples, f, sub, shotFrames, options) {
  return coreInterpQuat(samples, f, sub, shotFrames, legacyOptions(options));
}
