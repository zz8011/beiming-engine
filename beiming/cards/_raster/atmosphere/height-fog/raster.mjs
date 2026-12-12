// atmo.height-fog（TSL 光栅实现）：纯 three/tsl 解析指数高度雾与太阳内散射，挂载至 scene.fogNode。
// 零 GLSL 字符串拼接，数学口径与 atmo.height-fog/three.js 一致，并在对数域计算光学厚度与混色权重，杜绝负高度/俯拍 f32 溢出与 NaN。
import * as DefaultTHREE from 'three/webgpu';
import * as DefaultTSL from 'three/tsl';

export const DEFAULT_FOG_PARAMS = Object.freeze({
  heightScale: 28.0,
  mistDensity: 0.0023,
  airDensity: 0.0006,
  floorY: -10.0,
  sunDir: Object.freeze([0.25, 0.35, -0.9027735]),
  sunColor: Object.freeze([1.0, 0.66, 0.38]),
  phaseMode: 'power',
  hgG: 0.65,
  sunLit: 1.0,
  dusk: 0.0,
  gloom: 0.0,
  flash: 0.0,
});

// 按 Scene 维护代际化活跃挂载栈：
// 1) 同代内支持交错释放（先挂 A 再挂 B，先卸 A 再卸 B 不复活 A）；
// 2) 若外部第三方在 A/B 之间直接覆盖了 scene.fogNode，新挂载 B 开启新代并以该外部节点为恢复基准，旧代卸载不覆盖外部节点。
const sceneFogStacks = new WeakMap();

function badArg(message, ErrorType = RangeError) {
  return Object.assign(new ErrorType(message), { code: 'usage.bad-argument' });
}

function assertFiniteNumber(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw badArg(`atmo.height-fog 参数 ${name} 必须是有限数值，收到 ${String(value)}`);
  }
}

function assertVec3(name, value, { nonZero = false, nonNegative = false } = {}) {
  if (!Array.isArray(value) || value.length !== 3) {
    throw badArg(`atmo.height-fog 参数 ${name} 必须是长度为 3 的数值数组`, TypeError);
  }
  for (let i = 0; i < 3; i++) {
    assertFiniteNumber(`${name}[${i}]`, value[i]);
    if (nonNegative && value[i] < 0) {
      throw badArg(`atmo.height-fog 参数 ${name}[${i}] 不可为负，收到 ${value[i]}`);
    }
  }
  if (nonZero) {
    const len = Math.hypot(value[0], value[1], value[2]);
    if (!(len > 1e-8)) {
      throw badArg(`atmo.height-fog 参数 ${name} 不可为零向量`);
    }
  }
}

/** 校验并规范化高度雾参数；非法值（负密度、非有限数、非法相位模式、零方向等）立即抛 usage.bad-argument。 */
export function validateFogParams(params = {}, base = DEFAULT_FOG_PARAMS) {
  if (params !== null && params !== undefined && (typeof params !== 'object' || Array.isArray(params))) {
    throw badArg('atmo.height-fog 参数必须是对象', TypeError);
  }
  const merged = { ...base, ...(params ?? {}) };

  assertFiniteNumber('heightScale', merged.heightScale);
  if (!(merged.heightScale > 0)) {
    throw badArg(`atmo.height-fog 参数 heightScale 必须大于 0，收到 ${merged.heightScale}`);
  }

  assertFiniteNumber('mistDensity', merged.mistDensity);
  if (merged.mistDensity < 0) {
    throw badArg(`atmo.height-fog 参数 mistDensity 不可为负，收到 ${merged.mistDensity}`);
  }

  assertFiniteNumber('airDensity', merged.airDensity);
  if (merged.airDensity < 0) {
    throw badArg(`atmo.height-fog 参数 airDensity 不可为负，收到 ${merged.airDensity}`);
  }

  assertFiniteNumber('floorY', merged.floorY);

  assertFiniteNumber('sunLit', merged.sunLit);
  if (merged.sunLit < 0) {
    throw badArg(`atmo.height-fog 参数 sunLit 不可为负，收到 ${merged.sunLit}`);
  }

  assertFiniteNumber('dusk', merged.dusk);
  if (merged.dusk < 0 || merged.dusk > 1) {
    throw badArg(`atmo.height-fog 参数 dusk 必须位于 [0, 1]，收到 ${merged.dusk}`);
  }

  assertFiniteNumber('gloom', merged.gloom);
  if (merged.gloom < 0 || merged.gloom > 1) {
    throw badArg(`atmo.height-fog 参数 gloom 必须位于 [0, 1]，收到 ${merged.gloom}`);
  }

  assertFiniteNumber('flash', merged.flash);
  if (merged.flash < 0) {
    throw badArg(`atmo.height-fog 参数 flash 不可为负，收到 ${merged.flash}`);
  }

  if (merged.phaseMode !== 'power' && merged.phaseMode !== 'hg') {
    throw badArg(`atmo.height-fog 参数 phaseMode 仅支持 "power" 或 "hg"，收到 ${String(merged.phaseMode)}`);
  }

  assertFiniteNumber('hgG', merged.hgG);
  if (!(merged.hgG > -1 && merged.hgG < 1)) {
    throw badArg(`atmo.height-fog 参数 hgG 必须位于 (-1, 1)，收到 ${merged.hgG}`);
  }

  assertVec3('sunDir', merged.sunDir, { nonZero: true });
  assertVec3('sunColor', merged.sunColor, { nonNegative: true });

  const sLen = Math.hypot(merged.sunDir[0], merged.sunDir[1], merged.sunDir[2]);
  return {
    heightScale: merged.heightScale,
    mistDensity: merged.mistDensity,
    airDensity: merged.airDensity,
    floorY: merged.floorY,
    sunDir: [merged.sunDir[0] / sLen, merged.sunDir[1] / sLen, merged.sunDir[2] / sLen],
    sunColor: [merged.sunColor[0], merged.sunColor[1], merged.sunColor[2]],
    phaseMode: merged.phaseMode,
    hgG: merged.hgG,
    sunLit: merged.sunLit,
    dusk: merged.dusk,
    gloom: merged.gloom,
    flash: merged.flash,
  };
}

function freezeState(p) {
  return Object.freeze({
    ...p,
    sunDir: Object.freeze([...p.sunDir]),
    sunColor: Object.freeze([...p.sunColor]),
  });
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstepScalar = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const mixScalar = (a, b, t) => a + (b - a) * t;

/** 归一化指数高度积分因子 g(u) = (1 - exp(-u)) / u，u >= 0 时恒落在 (0, 1]，|u| < 1e-3 用四阶泰勒展开。 */
function normalizedExpAvgScalar(absDelta) {
  if (absDelta < 1e-3) {
    const d2 = absDelta * absDelta;
    return 1 - 0.5 * absDelta + d2 / 6 - (d2 * absDelta) / 24;
  }
  return (1 - Math.exp(-absDelta)) / absDelta;
}

/** 纯 CPU Henyey-Greenstein 散射相位函数（同 three.js 口径）。 */
export function henyeyGreenstein(cosTheta, g = 0.65) {
  assertFiniteNumber('cosTheta', cosTheta);
  assertFiniteNumber('g', g);
  if (!(g > -1 && g < 1)) throw badArg(`hgG 必须位于 (-1, 1)，收到 ${g}`);
  const g2 = g * g;
  const denom = Math.max(1 + g2 - 2 * g * cosTheta, 1e-4);
  return (1 - g2) / (4 * Math.PI * Math.pow(denom, 1.5));
}

function computeOpticalDepthInternal(cameraPos, worldPos, p) {
  const dx = worldPos[0] - cameraPos[0];
  const dyRaw = worldPos[1] - cameraPos[1];
  const dz = worldPos[2] - cameraPos[2];
  const dist = Math.hypot(dx, dyRaw, dz);
  if (dist <= 1e-12) {
    return {
      distance: 0,
      mist: 0,
      air: 0,
      total: 0,
      transmittance: 1,
      factor: 0,
      hasMist: false,
      hasAir: false,
      logMist: Number.NEGATIVE_INFINITY,
      logAir: Number.NEGATIVE_INFINITY,
    };
  }
  const k = 1.0 / Math.max(p.heightScale, 1e-4);
  const y0 = Math.max(cameraPos[1], p.floorY);
  const y1 = Math.max(worldPos[1], p.floorY);
  const yMin = Math.min(y0, y1);
  const absDelta = Math.abs(k * (y1 - y0));

  const hasMist = p.mistDensity > 0;
  const hasAir = p.airDensity > 0;

  let logMist = Number.NEGATIVE_INFINITY;
  let mist = 0;
  if (hasMist) {
    const gFactor = normalizedExpAvgScalar(absDelta);
    logMist = Math.log(p.mistDensity) + Math.log(dist) + Math.log(gFactor) - k * yMin;
    mist = Math.exp(logMist);
  }

  let logAir = Number.NEGATIVE_INFINITY;
  let air = 0;
  if (hasAir) {
    logAir = Math.log(p.airDensity) + Math.log(dist);
    air = p.airDensity * dist;
  }

  const total = mist + air;
  const tmClamped = hasMist ? Math.exp(Math.min(logMist, 4.5)) : 0;
  const taClamped = hasAir ? Math.exp(Math.min(logAir, 4.5)) : 0;
  const totalClamped = Math.min(tmClamped + taClamped, 80.0);
  const transmittance = hasMist || hasAir ? Math.exp(-totalClamped) : 1;
  const factor = hasMist || hasAir ? 1 - transmittance : 0;
  return { distance: dist, mist, air, total, transmittance, factor, hasMist, hasAir, logMist, logAir };
}

/** 纯 CPU 解析光学厚度积分（对数域防溢出、零密度短路、|k*dy| < 1e-3 四阶泰勒展开）。 */
export function opticalDepth(cameraPos, worldPos, params = {}) {
  assertVec3('cameraPos', cameraPos);
  assertVec3('worldPos', worldPos);
  const p = validateFogParams(params);
  const { distance, mist, air, total, transmittance, factor } = computeOpticalDepthInternal(cameraPos, worldPos, p);
  return { distance, mist, air, total, transmittance, factor };
}

/** 纯 CPU 解析指数高度雾求值（对数域 softmax 混色权重 + 零密度短路，任意负高度/极小 heightScale 下恒有限无 NaN）。 */
export function evaluateHeightFog(col, worldPos, cameraPos, params = {}) {
  assertVec3('col', col);
  assertVec3('worldPos', worldPos);
  assertVec3('cameraPos', cameraPos);
  const p = validateFogParams(params);
  const internal = computeOpticalDepthInternal(cameraPos, worldPos, p);
  const tau = {
    distance: internal.distance,
    mist: internal.mist,
    air: internal.air,
    total: internal.total,
    transmittance: internal.transmittance,
    factor: internal.factor,
  };
  if (tau.distance <= 1e-5 || (!internal.hasMist && !internal.hasAir)) {
    return { color: [col[0], col[1], col[2]], fogColor: [0, 0, 0], ...tau };
  }

  const vx = (worldPos[0] - cameraPos[0]) / tau.distance;
  const vy = (worldPos[1] - cameraPos[1]) / tau.distance;
  const vz = (worldPos[2] - cameraPos[2]) / tau.distance;
  const cosT = vx * p.sunDir[0] + vy * p.sunDir[1] + vz * p.sunDir[2];
  const fw = Math.max(cosT, 0);

  let phMist;
  let phAir;
  if (p.phaseMode === 'hg') {
    const hg = henyeyGreenstein(cosT, p.hgG) * 4 * Math.PI;
    phMist = 0.35 + 0.65 * hg;
    phAir = 0.15 + 0.55 * hg;
  } else {
    const f2 = fw * fw;
    const f6 = f2 * f2 * f2;
    const f14 = f6 * f6 * f2;
    phMist = 0.42 + 0.50 * f2 + 1.3 * f14;
    phAir = 0.10 + 0.55 * f2 + 1.2 * f14;
  }

  const sky0 = [
    mixScalar(0.33, 0.17, p.dusk),
    mixScalar(0.38, 0.22, p.dusk),
    mixScalar(0.54, 0.42, p.dusk),
  ];
  const sky = [
    mixScalar(sky0[0], 0.150, p.gloom * 0.85),
    mixScalar(sky0[1], 0.180, p.gloom * 0.85),
    mixScalar(sky0[2], 0.250, p.gloom * 0.85),
  ];

  const airSkyK = mixScalar(1.04, 0.90, smoothstepScalar(40, 260, worldPos[1]));
  const flColMist = [0.40 * p.flash, 0.50 * p.flash, 0.85 * p.flash];
  const flColAir = [0.26 * p.flash, 0.33 * p.flash, 0.55 * p.flash];

  // 对数域 softmax 归一化双介质权重，杜绝 Inf/Inf 与 0*Inf
  let wMist;
  let wAir;
  if (internal.hasMist && internal.hasAir) {
    const maxLog = Math.max(internal.logMist, internal.logAir);
    const em = Math.exp(internal.logMist - maxLog);
    const ea = Math.exp(internal.logAir - maxLog);
    const invSum = 1 / (em + ea);
    wMist = em * invSum;
    wAir = ea * invSum;
  } else if (internal.hasMist) {
    wMist = 1;
    wAir = 0;
  } else {
    wMist = 0;
    wAir = 1;
  }

  const fogColor = [0, 0, 0];
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const mistC = sky[c] * 0.92 + p.sunColor[c] * (p.sunLit * phMist * 0.86) + flColMist[c];
    const airC = sky[c] * airSkyK + p.sunColor[c] * (p.sunLit * phAir) + flColAir[c];
    fogColor[c] = mistC * wMist + airC * wAir;
    out[c] = mixScalar(col[c], fogColor[c], tau.factor);
  }
  return { color: out, fogColor, ...tau };
}

function writeUniforms(uniforms, p) {
  uniforms.uFogParams.value.set(
    1.0 / Math.max(p.heightScale, 1e-4),
    p.mistDensity,
    p.airDensity,
    p.floorY,
  );
  uniforms.uFogEnv.value.set(p.sunLit, p.dusk, p.gloom, p.flash);
  uniforms.uFogSunDir.value.set(p.sunDir[0], p.sunDir[1], p.sunDir[2], p.hgG);
  uniforms.uFogSunCol.value.set(p.sunColor[0], p.sunColor[1], p.sunColor[2], p.phaseMode === 'hg' ? 1 : 0);
}

/**
 * 构建纯 TSL 解析指数高度雾节点与动态 uniform 控制器。
 * 返回的 fogNode 可直接挂载至 scene.fogNode。
 */
export function createHeightFogNode(params = {}, deps = {}) {
  const THREE = deps.THREE ?? DefaultTHREE;
  const TSL = deps.TSL ?? DefaultTSL;
  const {
    Fn,
    abs,
    cameraPosition,
    dot,
    exp,
    float,
    fog,
    length,
    log,
    max,
    min,
    mix,
    normalize,
    positionWorld,
    pow,
    select,
    smoothstep,
    uniform,
    vec3,
    vec4,
  } = TSL;

  const initial = validateFogParams(params);
  let current = { ...initial, sunDir: [...initial.sunDir], sunColor: [...initial.sunColor] };
  let disposed = false;

  const uniforms = {
    uFogParams: uniform(new THREE.Vector4()),
    uFogEnv: uniform(new THREE.Vector4()),
    uFogSunDir: uniform(new THREE.Vector4()),
    uFogSunCol: uniform(new THREE.Vector4()),
  };
  writeUniforms(uniforms, current);

  // 无量纲归一化积分因子 g(u) = (1 - exp(-u)) / u ∈ (0, 1]；u < 1e-3 时四阶泰勒展开。
  // 不含 exp(-k * yMin)，因此任何高低差或负高度均不会在 f32 中产生溢出或 0/0。
  const atmoNormAvg = Fn(([absDelta]) => {
    const isSmall = absDelta.lessThan(1e-3);
    const d2 = absDelta.mul(absDelta);
    const taylor = float(1.0)
      .sub(absDelta.mul(0.5))
      .add(d2.mul(1.0 / 6.0))
      .sub(d2.mul(absDelta).mul(1.0 / 24.0));
    const safeAbsDelta = select(isSmall, float(1.0), absDelta);
    const analytic = float(1.0).sub(exp(safeAbsDelta.negate())).div(safeAbsDelta);
    return select(isSmall, taylor, analytic);
  });

  // 返回 vec4(fogColor.rgb, factor) 供 scene.fogNode 消费。
  // 在对数域计算双层光学厚度、softmax 混色权重与限幅衰减因子，杜绝 Inf/Inf 与 0*Inf = NaN。
  const evaluateFogVec4 = Fn(([wp, cam]) => {
    const vRaw = wp.sub(cam);
    const d = length(vRaw);
    const v = vRaw.div(max(d, float(1e-6)));

    const k = uniforms.uFogParams.x;
    const mistRho = uniforms.uFogParams.y;
    const airRho = uniforms.uFogParams.z;
    const floorY = uniforms.uFogParams.w;

    const y0 = max(cam.y, floorY);
    const y1 = max(wp.y, floorY);
    const yMin = min(y0, y1);
    const absDelta = abs(k.mul(y1.sub(y0)));
    const gFactor = atmoNormAvg(absDelta);

    const hasDist = d.greaterThan(1e-5);
    const hasMist = hasDist.and(mistRho.greaterThan(0.0));
    const hasAir = hasDist.and(airRho.greaterThan(0.0));
    const hasAny = hasMist.or(hasAir);

    const logD = log(max(d, float(1e-38)));
    const logTm = log(max(mistRho, float(1e-38)))
      .add(logD)
      .add(log(max(gFactor, float(1e-38))))
      .sub(k.mul(yMin));
    const logTa = log(max(airRho, float(1e-38))).add(logD);

    // 对数域 softmax 权重：双层同时开启时 exp 参数 <= 0、分母 ∈ [1, 2]，绝不溢出或 0/0
    const maxLog = max(logTm, logTa);
    const em = exp(logTm.sub(maxLog));
    const ea = exp(logTa.sub(maxLog));
    const invSum = float(1.0).div(em.add(ea));
    const both = hasMist.and(hasAir);
    const wMist = select(both, em.mul(invSum), select(hasMist, float(1.0), float(0.0)));
    const wAir = select(both, ea.mul(invSum), select(hasAir, float(1.0), float(0.0)));

    // 光学厚度在 exp 前按 ln(90)≈4.5 限幅，总厚度限幅至 80（1 - exp(-80) === 1.0 in f32）
    const tmClamped = select(hasMist, exp(min(logTm, float(4.5))), float(0.0));
    const taClamped = select(hasAir, exp(min(logTa, float(4.5))), float(0.0));
    const totalClamped = min(tmClamped.add(taClamped), float(80.0));
    const factor = select(hasAny, float(1.0).sub(exp(totalClamped.negate())), float(0.0));

    const cosT = dot(v, normalize(uniforms.uFogSunDir.xyz));
    const fw = max(cosT, float(0.0));

    // power 相位
    const f2 = fw.mul(fw);
    const f6 = f2.mul(f2).mul(f2);
    const f14 = f6.mul(f6).mul(f2);
    const phMistPow = float(0.42).add(f2.mul(0.50)).add(f14.mul(1.3));
    const phAirPow = float(0.10).add(f2.mul(0.55)).add(f14.mul(1.2));

    // Henyey-Greenstein 相位（4*PI 因子与 1/(4*PI) 精确约去）
    const g = uniforms.uFogSunDir.w;
    const g2 = g.mul(g);
    const hgDenom = max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosT)), float(1e-4));
    const hg4pi = float(1.0).sub(g2).div(pow(hgDenom, float(1.5)));
    const phMistHg = float(0.35).add(hg4pi.mul(0.65));
    const phAirHg = float(0.15).add(hg4pi.mul(0.55));

    const isHg = uniforms.uFogSunCol.w.greaterThan(0.5);
    const phMist = select(isHg, phMistHg, phMistPow);
    const phAir = select(isHg, phAirHg, phAirPow);

    const sky0 = mix(vec3(0.33, 0.38, 0.54), vec3(0.17, 0.22, 0.42), uniforms.uFogEnv.y);
    const sky = mix(sky0, vec3(0.150, 0.180, 0.250), uniforms.uFogEnv.z.mul(0.85));
    const key = uniforms.uFogSunCol.rgb;
    const lit = uniforms.uFogEnv.x;
    const fl = uniforms.uFogEnv.w;

    const mist = sky.mul(0.92).add(key.mul(lit.mul(phMist).mul(0.86))).add(vec3(0.40, 0.50, 0.85).mul(fl));
    const airSkyK = mix(float(1.04), float(0.90), smoothstep(float(40.0), float(260.0), wp.y));
    const air = sky.mul(airSkyK).add(key.mul(lit.mul(phAir))).add(vec3(0.26, 0.33, 0.55).mul(fl));

    const fogCol = mist.mul(wMist).add(air.mul(wAir));
    return vec4(fogCol, factor);
  });

  const fogResult = evaluateFogVec4(positionWorld, cameraPosition).toVar('atmoHeightFogResult');
  const colorNode = fogResult.xyz;
  const factorNode = fogResult.w;
  const fogNode = fog(colorNode, factorNode);

  function setState(partial = {}) {
    if (disposed) throw badArg('atmo.height-fog 节点已释放，不可继续更新', Error);
    const validated = validateFogParams(partial, current);
    current = validated;
    writeUniforms(uniforms, current);
    return freezeState(current);
  }

  function reset() {
    if (disposed) throw badArg('atmo.height-fog 节点已释放，不可重置', Error);
    current = { ...initial, sunDir: [...initial.sunDir], sunColor: [...initial.sunColor] };
    writeUniforms(uniforms, current);
    return freezeState(current);
  }

  return {
    fogNode,
    colorNode,
    factorNode,
    uniforms,
    setState,
    reset,
    getState() {
      return freezeState(current);
    },
    evaluate(col, worldPos, cameraPos, overrides = {}) {
      return evaluateHeightFog(col, worldPos, cameraPos, { ...current, ...overrides });
    },
    opticalDepth(cameraPos, worldPos, overrides = {}) {
      return opticalDepth(cameraPos, worldPos, { ...current, ...overrides });
    },
    dispose() {
      disposed = true;
    },
  };
}

function assertSceneLike(scene) {
  if (!scene || typeof scene !== 'object' || !(scene.isScene === true || 'fogNode' in scene || typeof scene.add === 'function')) {
    throw badArg('applyHeightFog 需要有效的 Three.js Scene 对象', TypeError);
  }
}

function mountFogOnScene(scene, fogNode) {
  let record = sceneFogStacks.get(scene);
  if (record && record.stack.length > 0 && scene.fogNode !== record.stack[record.stack.length - 1].fogNode) {
    // 外部第三方直接改写了 scene.fogNode：将旧代标为已替代，以当前外部节点为新代恢复基准。
    record.detached = true;
    record = null;
  }
  if (!record) {
    record = {
      hadOwn: Object.hasOwn(scene, 'fogNode'),
      original: scene.fogNode,
      stack: [],
      detached: false,
    };
    sceneFogStacks.set(scene, record);
  }
  const ownerRecord = record;
  const entry = { fogNode };
  ownerRecord.stack.push(entry);
  scene.fogNode = fogNode;

  let active = true;
  return function unmount() {
    if (!active) return false;
    active = false;
    const idx = ownerRecord.stack.indexOf(entry);
    if (idx >= 0) {
      ownerRecord.stack.splice(idx, 1);
    }
    if (ownerRecord.detached) {
      return true;
    }
    const wasCurrent = scene.fogNode === entry.fogNode;
    if (ownerRecord.stack.length > 0) {
      if (wasCurrent) {
        scene.fogNode = ownerRecord.stack[ownerRecord.stack.length - 1].fogNode;
      }
    } else {
      if (wasCurrent) {
        if (ownerRecord.hadOwn) {
          scene.fogNode = ownerRecord.original;
        } else {
          delete scene.fogNode;
        }
      }
      if (sceneFogStacks.get(scene) === ownerRecord) {
        sceneFogStacks.delete(scene);
      }
    }
    return true;
  };
}

/**
 * 将解析指数高度雾节点挂载至 scene.fogNode，支持运行时动态更新 uniform 与交错/外部替换安全释放还原。
 */
export function applyHeightFog(scene, params = {}, deps = {}) {
  assertSceneLike(scene);
  const handle = createHeightFogNode(params, deps);
  const unmount = mountFogOnScene(scene, handle.fogNode);

  function restore() {
    const removed = unmount();
    if (removed) handle.dispose();
    return removed;
  }

  return {
    scene,
    fogNode: handle.fogNode,
    colorNode: handle.colorNode,
    factorNode: handle.factorNode,
    uniforms: handle.uniforms,
    setState: handle.setState,
    reset: handle.reset,
    getState: handle.getState,
    evaluate: handle.evaluate,
    opticalDepth: handle.opticalDepth,
    restore,
    dispose: restore,
  };
}

/**
 * 面向光栅宿主的 create 入口：若提供 ctx.scene 自动挂载 scene.fogNode，支持按帧无残留 apply 与 meta 读数。
 */
export function create(ctx = {}, params = {}) {
  const THREE = ctx?.THREE ?? DefaultTHREE;
  const TSL = ctx?.TSL ?? DefaultTSL;
  const deps = { THREE, TSL };

  const attached = ctx?.scene ? applyHeightFog(ctx.scene, params, deps) : null;
  const core = attached ?? createHeightFogNode(params, deps);
  const extras = new Set();

  const anchor = new THREE.Group();
  anchor.name = 'atmo.height-fog';

  function attachToScene(scene) {
    assertSceneLike(scene);
    const unmount = mountFogOnScene(scene, core.fogNode);
    const restore = () => {
      extras.delete(restore);
      return unmount();
    };
    extras.add(restore);
    return restore;
  }

  return {
    object: anchor,
    fogNode: core.fogNode,
    colorNode: core.colorNode,
    factorNode: core.factorNode,
    uniforms: core.uniforms,
    setState: core.setState,
    reset: core.reset,
    getState: core.getState,
    evaluate: core.evaluate,
    opticalDepth: core.opticalDepth,
    attachToScene,
    apply(_f, _sub = 0, state = null) {
      core.reset();
      if (state) core.setState(state);
    },
    meta() {
      const st = core.getState();
      return {
        heightScale: st.heightScale,
        mistDensity: st.mistDensity,
        airDensity: st.airDensity,
        floorY: st.floorY,
        phaseMode: st.phaseMode,
        dusk: st.dusk,
        gloom: st.gloom,
        flash: st.flash,
      };
    },
    dispose() {
      for (const restore of [...extras]) restore();
      core.dispose();
    },
  };
}
