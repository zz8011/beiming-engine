// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 做法参考 pascalorg/editor@470a4857:packages/viewer/src/lib/scene-pass-mrt.ts:1-33

// 单遍 28 B/sample MaterialBlending MRT 与材质位掩码：
// RT0 output (RGBA16F, 8B) + RT1 inkId (RGBA16F, 8B, MaterialBlending)
// + RT2 normal (RGBA16F 8B / draft RGBA8 4B, MaterialBlending) + RT3 passMask (RGBA8, 4B, MaterialBlending)
// 总宽 <= 28 B/sample <= 32 B/sample WebGPU 基线限额，透明粒子标 SKIP_INK 写 alpha=0 不覆写底层实体轮廓。

export const MATERIAL_FLAGS = Object.freeze({
  SKIP_INK: 1 << 0,         // 1: 写入 inkId/normal alpha=0，不描边亦不覆写底层实体
  SKIP_BLOOM: 1 << 1,       // 2: passMask.g=0，阻断 HUD/字幕/平牌触发泛光
  UNLIT: 1 << 2,            // 4: passMask.r=0，排除已烘固有色出屏幕空间 AO
  PROTECT_KUWAHARA: 1 << 3, // 8: passMask.b=1，保护灯点/排字笔画免被 Kuwahara 抹糊
});

export const WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE = 32;

export const MRT_ATTACHMENTS = Object.freeze([
  Object.freeze({ index: 0, name: 'output', format: 'rgba16f', bytesPerSample: 8, filter: 'linear', materialBlending: false }),
  Object.freeze({ index: 1, name: 'inkId', format: 'rgba16f', bytesPerSample: 8, filter: 'nearest', materialBlending: true }),
  Object.freeze({ index: 2, name: 'normal', format: 'rgba16f', bytesPerSample: 8, filter: 'nearest', materialBlending: true }),
  Object.freeze({ index: 3, name: 'passMask', format: 'rgba8', bytesPerSample: 4, filter: 'nearest', materialBlending: true }),
]);

/** 计算单遍 MRT 每采样总字节数，并 Fail-Closed 校核不超过 32 B/sample 基线限额。 */
export function computeMrtBytesPerSample({ normalFormat = 'rgba16f' } = {}) {
  if (normalFormat !== 'rgba16f' && normalFormat !== 'rgba8') {
    throw new RangeError(`normalFormat 仅支持 rgba16f 或 rgba8，收到 ${String(normalFormat)}`);
  }
  const normalBytes = normalFormat === 'rgba8' ? 4 : 8;
  const total = 8 + 8 + normalBytes + 4;
  if (total > WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE) {
    throw new RangeError(`MRT 带宽 ${total} B/sample 超出 WebGPU 基线上限 ${WEBGPU_MAX_COLOR_BYTES_PER_SAMPLE} B/sample`);
  }
  return total;
}

/** 计算材质标记对应的 passMask 通道权重 [aoWeight, bloomWeight, kuwaProtect]。 */
export function evaluatePassMaskWeights(material) {
  const flags = material?.userData?.beimingFlags ?? 0;
  return [
    (flags & MATERIAL_FLAGS.UNLIT) ? 0 : 1,
    (flags & MATERIAL_FLAGS.SKIP_BLOOM) ? 0 : 1,
    (flags & MATERIAL_FLAGS.PROTECT_KUWAHARA) ? 1 : 0,
  ];
}

/** 计算物体对应的 inkId uniform 参数 [baseId, perInstance, widthMul, alpha]。 */
export function evaluateInkIdUniform(object, material, lookupObjectId) {
  const flags = material?.userData?.beimingFlags ?? 0;
  if (flags & MATERIAL_FLAGS.SKIP_INK) return [0, 0, 0, 0];
  const entry = lookupObjectId ? lookupObjectId(object) : null;
  if (!entry) return [0, 0, 0, 0];
  return [entry.baseId ?? 0, entry.perInstance ?? 0, entry.widthMul ?? 1, entry.alpha ?? 1];
}

/**
 * 为 THREE.BatchedMesh 构建基于 _indirectTexture 的逻辑实例号节点（vertex -> fragment varying）。
 * 兼容 three@0.187.0 的 WebGPU 实现，batchingIdNode = builder.getDrawIndex() === null ? instanceIndex : drawIndex。
 */
export function createBatchedIndirectIdNode(TSL, batchMesh) {
  if (!TSL || !batchMesh?._indirectTexture) {
    throw new TypeError('createBatchedIndirectIdNode 需要 TSL 与带 _indirectTexture 的 BatchedMesh');
  }
  const indirectTex = batchMesh._indirectTexture;
  const { Fn, float, int, ivec2, instanceIndex, drawIndex, textureLoad, textureSize, varying } = TSL;
  const vertexIndirectId = Fn((_, builder) => {
    const batchingIdNode = builder.getDrawIndex() === null ? instanceIndex : drawIndex;
    const size = int(textureSize(textureLoad(indirectTex), 0).x).toConst();
    const idx = int(batchingIdNode).toConst();
    const x = idx.mod(size).toConst();
    const y = idx.div(size).toConst();
    return float(textureLoad(indirectTex, ivec2(x, y)).x);
  })();
  return varying(vertexIndirectId, 'vBeimingBatchIndirectId');
}

/**
 * 构建单遍 4 附件 MRT 节点（output + inkId + normal + passMask），RT1–RT3 启用 MaterialBlending。
 * 宿主可注入 three/webgpu 与 three/tsl，或在无 GPU 单测中传入桩。
 */
export function createScenePassMrt({ THREE, TSL }, lookupObjectId, { resolveInstanceId = null } = {}) {
  if (!THREE || !TSL) throw new TypeError('createScenePassMrt 需要 { THREE, TSL }');
  const { Fn, uniform, mrt, output, diffuseColor, normalView, normalize, float, vec4, floor, instanceIndex } = TSL;
  const materialBlend = new THREE.BlendMode(THREE.MaterialBlending);

  const uId = uniform(new THREE.Vector4()).onObjectUpdate(({ object, material }, self) => {
    const [x, y, z, w] = evaluateInkIdUniform(object, material, lookupObjectId);
    self.value.set(x, y, z, w);
  });

  const uMask = uniform(new THREE.Vector4(1, 1, 0, 1)).onObjectUpdate(({ material }, self) => {
    const [ao, bloom, kuwa] = evaluatePassMaskWeights(material);
    const skipInk = (material?.userData?.beimingFlags ?? 0) & MATERIAL_FLAGS.SKIP_INK;
    self.value.set(ao, bloom, kuwa, skipInk ? 0 : 1);
  });

  const inkIdNode = Fn(() => {
    const instOffset = resolveInstanceId ? resolveInstanceId() : float(instanceIndex);
    const vId = uId.x.add(uId.y.mul(instOffset));
    const hi = floor(vId.div(2048));
    return vec4(vId.sub(hi.mul(2048)), hi, uId.z, uId.w.mul(diffuseColor.a));
  })();

  const normalNode = vec4(normalize(normalView).mul(0.5).add(0.5), uMask.w.mul(diffuseColor.a));
  const passMaskNode = vec4(uMask.x, uMask.y, uMask.z, diffuseColor.a);

  return mrt({
    output,
    inkId: inkIdNode,
    normal: normalNode,
    passMask: passMaskNode,
  })
    .setClearColor('inkId', 0x000000, 0)
    .setClearColor('normal', 0x8080ff, 0)
    .setClearColor('passMask', 0xffffff, 0)
    .setBlendMode('inkId', materialBlend)
    .setBlendMode('normal', materialBlend)
    .setBlendMode('passMask', materialBlend);
}

/** 创建 4 附件单遍场景 MRT RenderTarget（<= 28 B/sample），配置对应纹理名与过滤模式。 */
export function createMrtRenderTarget(THREE, width, height, { normalFormat = 'rgba16f', depthBuffer = true } = {}) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`MRT RenderTarget 尺寸必须是正整数，收到 ${width}x${height}`);
  }
  const bytesPerSample = computeMrtBytesPerSample({ normalFormat });
  const depthTexture = depthBuffer ? new THREE.DepthTexture(width, height, THREE.FloatType) : null;
  const target = new THREE.RenderTarget(width, height, {
    count: 4,
    type: THREE.HalfFloatType,
    samples: 0,
    depthBuffer,
    ...(depthTexture ? { depthTexture } : {}),
  });
  const names = ['output', 'inkId', 'normal', 'passMask'];
  for (let i = 0; i < names.length; i++) {
    const tex = target.textures?.[i];
    if (!tex) continue;
    tex.name = names[i];
    if (i > 0) {
      tex.minFilter = THREE.NearestFilter;
      tex.magFilter = THREE.NearestFilter;
    }
    if (i === 3 || (i === 2 && normalFormat === 'rgba8')) {
      tex.type = THREE.UnsignedByteType;
    }
  }
  target.userData = { ...(target.userData ?? {}), bytesPerSample, normalFormat };
  return target;
}
