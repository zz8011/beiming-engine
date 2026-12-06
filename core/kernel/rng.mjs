// 隔离命名确定性随机流：基于计数器混洗，相同 (rootSeed, streamName, index) 在顺序或乱序调用下结果逐位一致。
// 零外部依赖纯函数，安全种子映射防 0 撞锁，不依赖墙钟或全局状态。

const MAX_UINT32 = 4294967295;
const SAFE_NOISE_MOD = 2147483646;

function assertRootSeed(seed) {
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > MAX_UINT32) {
    throw new RangeError(`根种子必须是 [0, ${MAX_UINT32}] 内的整数，给的是 ${String(seed)}`);
  }
  return seed >>> 0;
}

function assertStreamName(name) {
  if (typeof name !== 'string') {
    throw new TypeError(`随机流名必须是非空字符串，给的是 ${typeof name}`);
  }
  if (name.length === 0) {
    throw new RangeError('随机流名不能为空字符串');
  }
  return name;
}

function assertIndex(index) {
  if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) {
    throw new RangeError(`采样索引必须是不小于 0 的安全整数，给的是 ${String(index)}`);
  }
  return index;
}

/**
 * 安全噪点种子映射：将 uint32 种子稳定映射到 [1, 2147483646]，防止 0 值导致下游线性同余/噪点滤镜锁死。
 * 对 0 / 2147483647 / 4294967295 分别映射为 1 / 2 / 4，互异且可复现。
 */
export function safeNoiseSeed(seed) {
  const s = assertRootSeed(seed);
  return 1 + (s % SAFE_NOISE_MOD);
}

/** 32 位 SplitMix 终结器：将任意 uint32 种子充分打散，避免 0 或低熵输入撞锁。 */
function splitmix32(x) {
  let z = (x + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

/** 从 (rootSeed, streamName) 派生 128 位非零隔离密钥 [k0, k1, k2, k3]。 */
function deriveStreamKey(rootSeed, streamName) {
  const mapped = safeNoiseSeed(rootSeed);
  // 同时注入原始 32 位 rootSeed 与 safeNoiseSeed，既防 0 锁死又保留完整 32 位熵不碰撞
  let h1 = (1779033703 ^ splitmix32(rootSeed)) >>> 0;
  let h2 = (3144134277 ^ splitmix32(rootSeed ^ 0x6a09e667)) >>> 0;
  let h3 = (1013904242 ^ splitmix32(mapped)) >>> 0;
  let h4 = (2773480762 ^ splitmix32(streamName.length >>> 0)) >>> 0;

  for (let i = 0; i < streamName.length; i++) {
    const k = streamName.charCodeAt(i);
    h1 = (h2 ^ Math.imul(h1 ^ k, 597399067)) >>> 0;
    h2 = (h3 ^ Math.imul(h2 ^ k, 2869860233)) >>> 0;
    h3 = (h4 ^ Math.imul(h3 ^ k, 951274213)) >>> 0;
    h4 = (h1 ^ Math.imul(h4 ^ k, 2716044179)) >>> 0;
  }

  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067) >>> 0;
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233) >>> 0;
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213) >>> 0;
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179) >>> 0;

  let k0 = (h1 ^ h2 ^ h3 ^ h4) >>> 0;
  let k1 = (h2 ^ h1) >>> 0;
  let k2 = (h3 ^ h1) >>> 0;
  let k3 = (h4 ^ h1) >>> 0;

  // 反零保护：极端情况下绝不允许密钥退化为全零态
  if ((k0 | k1 | k2 | k3) === 0) {
    k0 = 0x9e3779b9;
    k1 = 0x7f4a7c15;
    k2 = 0xf39cc060;
    k3 = 0x5cedc834;
  }
  return [k0, k1, k2, k3];
}

/** 计数器型 4 轮 ARX + 乘法混洗器：纯 32 位整数算术，跨平台逐位一致，O(1) 支持任意非负安全整数 index。 */
function evalCounterU32(k0, k1, k2, k3, index) {
  const lo = index >>> 0;
  const hi = Math.floor(index / 4294967296) >>> 0;

  let s0 = (k0 ^ lo) >>> 0;
  let s1 = (k1 ^ hi) >>> 0;
  let s2 = (k2 ^ Math.imul(lo ^ 0x9e3779b9, 0x85ebca6b)) >>> 0;
  let s3 = (k3 ^ Math.imul(hi ^ 0xc2b2ae35, 0x27d4eb2f)) >>> 0;

  for (let r = 0; r < 4; r++) {
    s0 = (Math.imul(s0 ^ (s0 >>> 16), 0x7feb352d) + s1) >>> 0;
    s1 = (((s1 << 13) | (s1 >>> 19)) ^ s2) >>> 0;
    s2 = (Math.imul(s2 ^ (s2 >>> 15), 0x846ca68b) + s3) >>> 0;
    s3 = (((s3 << 17) | (s3 >>> 15)) ^ s0) >>> 0;
    s0 = (s0 + ((k3 + r) >>> 0)) >>> 0;
    s2 = (s2 ^ ((k1 + Math.imul(r + 1, 0x9e3779b9)) >>> 0)) >>> 0;
  }

  let h = (s0 ^ s1 ^ s2 ^ s3) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/**
 * 创建隔离的命名确定性随机流。
 * - u32At(index) / nextAt(index)：按任意索引 O(1) 确定性采样，乱序调用逐位一致且不影响顺序游标。
 * - u32() / next()：按内部游标从 0 起顺序采样，与 u32At(0), u32At(1), ... 逐位完全一致。
 * - fork(subStream)：派生独立子命名流。
 * 返回对象已冻结。
 */
export function createNamedRng(rootSeed, streamName) {
  const seed = assertRootSeed(rootSeed);
  const name = assertStreamName(streamName);
  const [k0, k1, k2, k3] = deriveStreamKey(seed, name);
  let cursor = 0;

  const u32At = (index) => evalCounterU32(k0, k1, k2, k3, assertIndex(index));
  const nextAt = (index) => u32At(index) / 4294967296;
  const u32 = () => {
    const idx = cursor;
    cursor += 1;
    return evalCounterU32(k0, k1, k2, k3, idx);
  };
  const next = () => u32() / 4294967296;
  const fork = (subStream) => createNamedRng(seed, `${name}/${assertStreamName(subStream)}`);

  return Object.freeze({
    rootSeed: seed,
    safeSeed: safeNoiseSeed(seed),
    streamName: name,
    name,
    u32At,
    nextAt,
    u32,
    next,
    fork,
  });
}
