// 兼容薄转发入口：具体实现统一收拢在 core/kernel/interp.mjs（BM-SPEC-2026-CORE-02 §1.2 & §4.2 INV-01）。
// 为完整兼容既有 beiming/kernel/eval 调用方与单测契约，interpVec3 / interpQuat 在未显式传入 options 时默认走 hold 模式；
// 一旦显式给出 options.endSample 而未写 boundary，则按 core 的 extrapolate 边界口径使用末边界样本，绝不静默丢弃 endSample。
// core/kernel/interp.mjs 的 interpScalar 与 interpVec3 / interpQuat 默认均为 extrapolate；本兼容层只转发 interpScalar，故其默认口径不变。
// 新代码应直接使用 core/kernel/interp.mjs，或显式传入 { boundary: 'extrapolate' } / { boundary: 'hold' }。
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
  if (options.boundary !== undefined) return options;
  const endSample = options.endSample;
  return { endSample, boundary: endSample != null ? 'extrapolate' : 'hold' };
}

export function interpVec3(samples, f, sub, shotFrames, options) {
  return coreInterpVec3(samples, f, sub, shotFrames, legacyOptions(options));
}

export function interpQuat(samples, f, sub, shotFrames, options) {
  return coreInterpQuat(samples, f, sub, shotFrames, legacyOptions(options));
}
