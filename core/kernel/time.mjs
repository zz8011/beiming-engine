// 确定性时间线与有理数时钟：整数帧、归一化子帧相位 [0, 1)、快门采样窗口、BigInt 无漂移帧↔时间/采样点换算。
// 零外部依赖纯函数，页面与 Node 两端均可直接引用。

const OPEN = { start: 0, center: -0.5, end: -1 };
const RATIONAL_RE = /^[1-9]\d*(?:\/[1-9]\d*)?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function assertIntMin(value, min, what) {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`${what} 必须是不小于 ${min} 的整数，给的是 ${value}`);
  }
  return value;
}

function assertNonNegFrameBigInt(frame, what = '帧号') {
  if (typeof frame === 'bigint') {
    if (frame < 0n) throw new RangeError(`${what} 必须是不小于 0 的整数，给的是 ${frame}`);
    return frame;
  }
  if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
    throw new RangeError(`${what} 必须是不小于 0 的安全整数，给的是 ${frame}`);
  }
  return BigInt(frame);
}

function assertPositiveBigInt(value, what) {
  if (typeof value === 'bigint') {
    if (value <= 0n) throw new RangeError(`${what} 必须是正整数，给的是 ${value}`);
    return value;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${what} 必须是正安全整数，给的是 ${value}`);
  }
  return BigInt(value);
}

function gcdBigInt(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x;
}

/** 镜头局部帧号换成全片帧号。 */
export const globalFrame = (f, shotIn) => assertIntMin(f, 0, '镜头局部帧号') + assertIntMin(shotIn, 0, '镜头起始帧');

/** 把 f 压到不超过它的最近一个 n 的倍数。一拍二是 hold(f, 2)。 */
export const hold = (f, n) => assertIntMin(f, 0, 'f') - (f % assertIntMin(n, 1, 'n'));

/**
 * 归一化 (frame, sub) 使其恒满足整数 frame' 与 0 <= sub' < 1。
 * 专门防御 IEEE-754 负子帧舍入越界（例如 sub = -Number.EPSILON / 4 时 Math.floor(sub) = -1 而 sub - (-1) === 1）。
 */
export function normalizeFrameSub(frame, sub) {
  if (typeof frame !== 'number' || !Number.isSafeInteger(frame)) {
    throw new RangeError(`帧号必须是安全整数，给的是 ${frame}`);
  }
  if (typeof sub !== 'number' || !Number.isFinite(sub)) {
    throw new RangeError(`子帧相位必须是有限数，给的是 ${sub}`);
  }
  let delta = Math.floor(sub);
  if (!Number.isSafeInteger(delta)) {
    throw new RangeError(`子帧相位对应的整帧偏移超出安全整数范围: ${delta}`);
  }
  let frac = sub - delta;
  // 防御微小负数（如 -Number.EPSILON / 4）在 +1 后舍入成精确 1.0 的越界
  if (frac >= 1) {
    const carry = Math.floor(frac);
    delta += carry;
    frac -= carry;
    if (frac >= 1) {
      delta += 1;
      frac = 0;
    }
  }
  if (frac < 0) {
    delta -= 1;
    frac += 1;
    if (frac >= 1) {
      delta += 1;
      frac = 0;
    }
  }
  if (frac === 0) frac = 0;
  const nextFrame = frame + delta;
  if (!Number.isSafeInteger(nextFrame)) {
    throw new RangeError(`归一化后的帧号超出安全整数范围: ${nextFrame}`);
  }
  return { frame: nextFrame === 0 ? 0 : nextFrame, sub: frac };
}

/**
 * 一帧的子帧采样相位（相对这一帧的起点，单位帧）。窗口长度 w 是快门角 ÷ 360，照快门位置放（时间键契约 5.5）：
 * start（缺省）在帧起点打开，[0, w)；center 以帧起点为中心，[-w/2, w/2)；end 在帧起点关上，[-w, 0)。
 * 负相位落在上一帧，调用方应通过 normalizeFrameSub(f, sub) 归约到合法 (frame', sub') 且 0 <= sub' < 1。
 * 采样在窗口里居中分层：第 i 个取 open + (i + 0.5) / samples * w（T14 运算次序）。
 */
export function shutterSubs(angleDeg, samples, position = 'start') {
  if (typeof angleDeg !== 'number' || !(angleDeg >= 0 && angleDeg <= 360)) {
    throw new RangeError(`快门角必须在 [0, 360] 度，给的是 ${angleDeg}`);
  }
  assertIntMin(samples, 1, '子帧采样数');
  if (!Object.hasOwn(OPEN, position)) {
    throw new RangeError(`快门位置必须是 start、center、end 之一，给的是 ${position}`);
  }
  if (angleDeg === 0 && samples > 1) {
    throw Object.assign(new RangeError(`快门角是 0，子帧采样数却是 ${samples}`), { code: 'contract.shutter-conflict' });
  }
  const w = angleDeg / 360;
  const open = OPEN[position] * w;
  return Array.from({ length: samples }, (_, i) => open + ((i + 0.5) / samples) * w);
}

/**
 * 将第 f 帧的快门子帧相位统一经 normalizeFrameSub 归约为 { frame, sub } 列表，恒满足 0 <= sub < 1。
 * 用于镜头局部帧时，调用方须先经 shotShutterAt 截断首帧的 center / end 窗口；本函数只归一化相位，不负责镜头起点截断。
 */
export function shutterFrameSamples(f, angleDeg, samples, position = 'start') {
  assertIntMin(f, 0, '帧号');
  return shutterSubs(angleDeg, samples, position).map((sub) => normalizeFrameSub(f, sub));
}

/**
 * 出片链渲镜头第 f 帧（局部帧号）时交给帧源的快门覆盖（RenderOpts.shutter，时间键契约 5.5）。
 */
export function shotShutterAt(angleDeg, position, f) {
  if (f !== 0 || !(angleDeg > 0) || position === 'start') return null;
  return position === 'center' ? { angleDeg: angleDeg / 2, position: 'start' } : { angleDeg: 0, samples: 1, position: 'start' };
}

/**
 * 解析有理数帧率为约分后的正 BigInt 分子/分母：{ num: bigint, den: bigint }。
 * 支持形如 "24/1"、"24000/1001"、"30000/1001"、"24" 的字符串，正安全整数/BigInt，或已解析对象 { num, den }。
 * 严格拒绝非整数浮点（如 23.976）与零/负数，防止静默时间漂移。
 */
export function parseRationalFps(fps) {
  let num;
  let den;
  if (typeof fps === 'string') {
    if (!RATIONAL_RE.test(fps)) {
      throw new RangeError(`有理数帧率格式非法，期望 "num/den" 或正整数字符串，给的是 ${JSON.stringify(fps)}`);
    }
    const slash = fps.indexOf('/');
    if (slash === -1) {
      num = BigInt(fps);
      den = 1n;
    } else {
      num = BigInt(fps.slice(0, slash));
      den = BigInt(fps.slice(slash + 1));
    }
  } else if (typeof fps === 'number' || typeof fps === 'bigint') {
    num = assertPositiveBigInt(fps, '帧率');
    den = 1n;
  } else if (fps !== null && typeof fps === 'object') {
    num = assertPositiveBigInt(fps.num, '帧率分子');
    den = assertPositiveBigInt(fps.den, '帧率分母');
  } else {
    throw new TypeError(`帧率必须是有理数字符串、正整数或 { num, den } 对象，给的是 ${typeof fps}`);
  }
  const g = gcdBigInt(num, den);
  return Object.freeze({ num: num / g, den: den / g });
}

/**
 * 用 BigInt 计算精确有理数秒：{ num: bigint, den: bigint }（已约分）。
 */
export function frameToRationalSeconds(frame, fps) {
  const f = assertNonNegFrameBigInt(frame, '帧号');
  const { num, den } = parseRationalFps(fps);
  const secNum = f * den;
  const g = gcdBigInt(secNum, num);
  return Object.freeze({ num: secNum / g, den: num / g });
}

function rationalToDouble(numerator, denominator) {
  if (numerator === 0n) return 0;
  let exponent = numerator.toString(2).length - denominator.toString(2).length;
  if (exponent > 1024) return Infinity;
  if (exponent < -1075) return 0;
  const belowPower = exponent >= 0 ? numerator < (denominator << BigInt(exponent)) : (numerator << BigInt(-exponent)) < denominator;
  if (belowPower) exponent--;
  const unit = Math.max(-1074, exponent - 52);
  if (unit < 0) numerator <<= BigInt(-unit);
  else denominator <<= BigInt(unit);
  let significand = numerator / denominator;
  const twiceRemainder = (numerator % denominator) * 2n;
  if (twiceRemainder > denominator || (twiceRemainder === denominator && (significand & 1n))) significand++;
  return Number(significand) * 2 ** unit;
}

/**
 * 用 BigInt 先算精确商余再转换为秒，避免长片累乘浮点漂移。
 * 可选传入子帧相位 sub（经 normalizeFrameSub 归一化）。
 */
export function frameToSeconds(frame, fps, sub = 0) {
  if (typeof sub !== 'number' || !Number.isFinite(sub)) {
    throw new RangeError(`子帧相位必须是有限数，给的是 ${sub}`);
  }
  const { num, den } = parseRationalFps(fps);
  let frameBig;
  let normSub = 0;
  if (sub !== 0) {
    if (typeof frame === 'bigint') {
      throw new TypeError('传入非零子帧相位时帧号必须是安全整数 number');
    }
    const norm = normalizeFrameSub(frame, sub);
    if (norm.frame < 0) {
      throw new RangeError(`归一化后的帧号不能小于 0，给的是 ${norm.frame}`);
    }
    frameBig = BigInt(norm.frame);
    normSub = norm.sub;
  } else {
    frameBig = assertNonNegFrameBigInt(frame, '帧号');
  }
  const totalNum = frameBig * den;
  if (num > MAX_SAFE_BIGINT || den > MAX_SAFE_BIGINT || frameBig > MAX_SAFE_BIGINT) {
    if (normSub === 0) return rationalToDouble(totalNum, num);
    const bits = new DataView(new ArrayBuffer(8));
    bits.setFloat64(0, normSub);
    const packed = bits.getBigUint64(0);
    const exponent = Number(packed >> 52n);
    const implicitBit = 1n << 52n;
    const mantissa = (packed % implicitBit) + (exponent ? implicitBit : 0n);
    const shift = BigInt(1075 - Math.max(1, exponent));
    return rationalToDouble((totalNum << shift) + mantissa * den, num << shift);
  }
  const whole = totalNum / num;
  const rem = totalNum % num;
  const baseSec = Number(whole) + Number(rem) / Number(num);
  if (normSub === 0) return baseSec;
  return baseSec + (normSub * Number(den)) / Number(num);
}

/**
 * 基于全局 BigInt 有理数算术将帧号换算为音频采样点索引，彻底消除非整帧率（如 24000/1001、30000/1001）长片音画漂移。
 * rounding 支持 'round'（默认，最近整数，半值进一）、'floor'、'ceil'。
 */
export function frameToSampleIndex(frame, fps, sampleRate = 48000, rounding = 'round') {
  const f = assertNonNegFrameBigInt(frame, '帧号');
  const { num, den } = parseRationalFps(fps);
  const rate = assertPositiveBigInt(sampleRate, '音频采样率');
  const numerator = f * den * rate;
  const q = numerator / num;
  const r = numerator % num;
  let result;
  if (rounding === 'round') {
    result = r * 2n >= num ? q + 1n : q;
  } else if (rounding === 'floor') {
    result = q;
  } else if (rounding === 'ceil') {
    result = r === 0n ? q : q + 1n;
  } else {
    throw new RangeError(`舍入模式必须是 round、floor 或 ceil，给的是 ${rounding}`);
  }
  if (result > MAX_SAFE_BIGINT) {
    throw new RangeError(`采样点索引超出安全整数范围: ${result}`);
  }
  return Number(result);
}
