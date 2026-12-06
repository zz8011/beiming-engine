// 合成核心的硬门错误：像素非有限值一律 Fail-Fast，绝不静默变 0 或夹住。
// code 用规范错误码 VERIFY_PIXEL_NON_FINITE（BM-SPEC-2026-CORE-02 §4.2 INV-02）。

export const PIXEL_NON_FINITE = 'VERIFY_PIXEL_NON_FINITE';

export class CompInvariantError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'CompInvariantError';
    this.code = code;
    this.detail = detail;
  }
}

/** 像素里有 NaN / ±Infinity：抛 VERIFY_PIXEL_NON_FINITE，带上通道、像素下标与收到的值 */
export function pixelNonFinite(index, channel, value) {
  return new CompInvariantError(
    PIXEL_NON_FINITE,
    `第 ${index} 个像素的 ${channel} 通道不是有限数（收到 ${value}）：线性光合成不做静默归零`,
    { index, channel, value },
  );
}

/** 参数错误：与旧路径的 usage.bad-argument 同码，便于既有调用方继续按码分支 */
export function badArgument(message) {
  return new CompInvariantError('usage.bad-argument', message);
}

/** 整数尺寸 / 长度校验的公共断言 */
export function assertPositiveInt(value, what) {
  if (!Number.isSafeInteger(value) || value <= 0) throw badArgument(`${what} 必须是正整数，给的是 ${value}`);
  return value;
}
