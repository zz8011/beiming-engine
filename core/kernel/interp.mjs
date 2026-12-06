// 镜头内子帧求值与插值：支持 shotFrames + 1 末边界样本直接插值，以及末帧无边界样本时的速度外推（线性 / 球面大圆）。
// 零外部依赖纯函数，页面与 Node 两端均可直接引用。

const BOUNDARY_MODES = new Set(['extrapolate', 'hold']);

function checkShotSample(f, sub, shotFrames) {
  if (!Number.isSafeInteger(shotFrames) || shotFrames < 1) throw new RangeError('镜头帧数必须是正整数');
  if (!Number.isSafeInteger(f) || f < 0 || f >= shotFrames) throw new RangeError('局部帧号越出镜头');
  if (typeof sub !== 'number' || !Number.isFinite(sub) || sub < 0 || sub >= 1) throw new RangeError('子帧相位必须在 [0, 1) 内');
}

function resolveOptions(options) {
  if (options === undefined) return { boundary: 'extrapolate', endSample: undefined };
  if (options === null || typeof options !== 'object') {
    throw new TypeError('插值选项必须是对象或 undefined');
  }
  const boundary = options.boundary ?? 'extrapolate';
  if (!BOUNDARY_MODES.has(boundary)) {
    throw new RangeError(`边界模式必须是 extrapolate 或 hold，给的是 ${boundary}`);
  }
  return { boundary, endSample: options.endSample };
}

function checkScalar(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('标量样本必须为有限数');
  }
  return value;
}

function tuple(value, size) {
  if (!(Array.isArray(value) || ArrayBuffer.isView(value)) || value.length !== size) {
    throw new TypeError(`样本必须有 ${size} 个分量`);
  }
  const result = Array.from(value);
  if (!result.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    throw new RangeError('样本必须为有限数');
  }
  return result;
}

function unit(value) {
  const q = tuple(value, 4);
  const length = Math.hypot(...q);
  if (!length || !Number.isFinite(length)) throw new RangeError('四元数无法归一化');
  return q.map((v) => v / length);
}

/**
 * 判定当前 (f, sub) 在样本序列上的求值方案：
 * - kind: 'exact'（sub === 0 或 hold 末帧或单帧无边界样本）
 * - kind: 'interp'（在 samples[f] 与 nextSample 之间按 t = sub 插值）
 * - kind: 'extrapolate'（末帧无边界样本且 shotFrames >= 2，按末两帧 samples[f - 1] -> samples[f] 速度外推 t = sub）
 */
function resolveSpan(samples, f, sub, shotFrames, options) {
  checkShotSample(f, sub, shotFrames);
  if (!samples || typeof samples.length !== 'number' || samples.length < shotFrames) {
    throw new RangeError('本镜头的样本不齐');
  }
  const { boundary, endSample } = resolveOptions(options);
  if (sub === 0) return { kind: 'exact' };
  if (f < shotFrames - 1) return { kind: 'interp', next: samples[f + 1], t: sub };
  // 末帧 f === shotFrames - 1 且 sub > 0
  // 多镜头拼接数组必须先按本镜头切片，或显式传 options.endSample / boundary；默认绝不把下个镜头样本当成本镜头边界。
  if (boundary === 'hold') return { kind: 'exact' };
  if (endSample !== undefined && endSample !== null) {
    return { kind: 'interp', next: endSample, t: sub };
  }
  // 恰好提供 shotFrames + 1 个样本且末边界样本非空时，直接插值（避免多镜头拼接数组跨硬切串味）
  if (samples.length === shotFrames + 1 && samples[shotFrames] !== undefined && samples[shotFrames] !== null) {
    return { kind: 'interp', next: samples[shotFrames], t: sub };
  }
  if (shotFrames >= 2) {
    return { kind: 'extrapolate', prev: samples[f - 1], t: sub };
  }
  return { kind: 'exact' };
}

/** 校验局部帧号和相位，按时间键契约取 f + sub。 */
export function clampShotSample(f, sub, shotFrames) {
  checkShotSample(f, sub, shotFrames);
  return f + sub;
}

export function evalClosedForm(fn, f, sub, shotFrames) {
  return fn(clampShotSample(f, sub, shotFrames));
}

/** 标量轨道子帧插值：默认末帧支持 shotFrames + 1 边界样本直接插值，或按末两帧速度线性外推。 */
export function interpScalar(samples, f, sub, shotFrames, options) {
  const span = resolveSpan(samples, f, sub, shotFrames, options);
  const curr = checkScalar(samples[f]);
  if (span.kind === 'exact') return curr;
  if (span.kind === 'interp') {
    const next = checkScalar(span.next);
    return curr * (1 - span.t) + next * span.t;
  }
  const prev = checkScalar(span.prev);
  return curr + (curr - prev) * span.t;
}

/** 三维向量子帧插值：默认末帧支持 shotFrames + 1 边界样本直接插值，或按末两帧速度线性外推。 */
export function interpVec3(samples, f, sub, shotFrames, options) {
  const span = resolveSpan(samples, f, sub, shotFrames, options);
  const curr = tuple(samples[f], 3);
  if (span.kind === 'exact') return curr;
  if (span.kind === 'interp') {
    const next = tuple(span.next, 3);
    const t = span.t;
    return curr.map((v, i) => v * (1 - t) + next[i] * t);
  }
  const prev = tuple(span.prev, 3);
  const t = span.t;
  return curr.map((v, i) => v + (v - prev[i]) * t);
}

/** 四元数短弧球面线性插值（t ∈ [0, 1]）。 */
export function slerpQuat(q0, q1, t) {
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 1) {
    throw new RangeError('插值相位必须在 [0, 1] 内');
  }
  const a = unit(q0);
  let b = unit(q1);
  let dot = a.reduce((sum, v, i) => sum + v * b[i], 0);
  if (dot < 0) {
    b = b.map((v) => -v);
    dot = -dot;
  }
  if (dot > 0.9995) return unit(a.map((v, i) => v + t * (b[i] - v)));
  const clampedDot = Math.min(1, dot);
  const theta = Math.acos(clampedDot);
  const sinTheta = Math.sin(theta);
  if (sinTheta < 1e-12) return unit(a.map((v, i) => v + t * (b[i] - v)));
  const w0 = Math.sin((1 - t) * theta) / sinTheta;
  const w1 = Math.sin(t * theta) / sinTheta;
  return unit(a.map((v, i) => w0 * v + w1 * b[i]));
}

/** 按末两帧等角速度沿短弧大圆外推四元数（t > 0 为超过 qCurr 的相位）。 */
function extrapolateQuat(qPrev, qCurr, t) {
  const a = unit(qPrev);
  let b = unit(qCurr);
  let dot = a.reduce((sum, v, i) => sum + v * b[i], 0);
  if (dot < 0) {
    b = b.map((v) => -v);
    dot = -dot;
  }
  if (dot > 1 - 1e-10) {
    return unit(b.map((v, i) => v + t * (v - a[i])));
  }
  const clampedDot = Math.min(1, dot);
  const theta = Math.acos(clampedDot);
  const sinTheta = Math.sin(theta);
  if (sinTheta < 1e-6) {
    return unit(b.map((v, i) => v + t * (v - a[i])));
  }
  const w0 = -Math.sin(t * theta) / sinTheta;
  const w1 = Math.sin((1 + t) * theta) / sinTheta;
  return unit(a.map((v, i) => w0 * v + w1 * b[i]));
}

/** 四元数轨道子帧插值：默认末帧支持 shotFrames + 1 边界样本直接球面插值，或按末两帧等角速度大圆外推。 */
export function interpQuat(samples, f, sub, shotFrames, options) {
  const span = resolveSpan(samples, f, sub, shotFrames, options);
  if (span.kind === 'exact') return unit(samples[f]);
  if (span.kind === 'interp') return slerpQuat(samples[f], span.next, span.t);
  return extrapolateQuat(span.prev, samples[f], span.t);
}
