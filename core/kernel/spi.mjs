// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { CoreError, copyJson, plainRecord, pointer, unsafeKey } from './errors.mjs';

const deviceClasses = ['cpu', 'gpu'];
const grades = ['L1', 'L2'];
const builtinIds = ['webgpu', 'blender', 'pathtrace', 'page'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const id = value => text(value) && !unsafeKey(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const stringList = value => Array.isArray(value) && Array.from(value).every(id);

function requireValue(ok, path, received, expected, code = 'INVALID_SPI') {
  if (!ok) throw new CoreError({ code, path, received, expected });
}

// 数据载荷须检查嵌套字段和 Map 条目。
function checkKeys(value, path, seen = new Set(), depth = 0) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  requireValue(depth < 32, path, depth + 1, 'JSON 对象与数组最多嵌套 32 层', 'INVALID_VALUE');
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    const ctor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
    requireValue(typeof ctor === 'function' && ctor.prototype === prototype, path, '自定义原型', '普通对象或类实例');
  }
  if (ArrayBuffer.isView(value)) {
    for (const key of ['__proto__', 'constructor', 'prototype']) requireValue(!Object.hasOwn(value, key), pointer(path, key), key, '安全键名');
    return;
  }
  if (value instanceof Map) {
    for (const [key, item] of value) {
      requireValue(id(key), path, key, '安全字符串键');
      checkKeys(item, pointer(path, key), seen, depth + 1);
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    const at = pointer(path, key);
    requireValue(!unsafeKey(key), at, key, '安全键名');
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireValue('value' in field, at, key, '数据字段或方法');
    checkKeys(field.value, at, seen, depth + 1);
  }
}

function checkPayload(value) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), '', value, '数据对象');
  checkKeys(value, '');
}

function serviceField(handle, key) {
  try { return handle[key]; }
  catch { throw new CoreError({ code: 'INVALID_SPI', path: pointer('', key), expected: '可读取的 SPI 契约字段' }); }
}

function serviceMethod(handle, key) {
  const method = serviceField(handle, key);
  requireValue(typeof method === 'function', pointer('', key), typeof method, '函数');
  return method;
}

function contract(value, methods) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), '', typeof value, 'SPI 实例');
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    requireValue(!Object.hasOwn(value, key), pointer('', key), key, '安全键名');
  }
  for (const method of methods) serviceMethod(value, method);
  return value;
}

export function validatePackProvider(provider) {
  contract(provider, ['search', 'resolve', 'lockDigest']);
  const providerId = serviceField(provider, 'id');
  requireValue(id(providerId), '/id', providerId, '非空、安全的供应方标识');
  const exportIndexEntries = serviceField(provider, 'exportIndexEntries');
  requireValue(
    exportIndexEntries === undefined || typeof exportIndexEntries === 'function',
    '/exportIndexEntries',
    typeof exportIndexEntries,
    '函数或 undefined',
  );
  return provider;
}

export function validateRenderBackend(backend) {
  contract(backend, ['open']);
  const backendId = serviceField(backend, 'id'), deviceClass = serviceField(backend, 'deviceClass');
  requireValue(id(backendId), '/id', backendId, '非空、安全的后端标识');
  requireValue(deviceClasses.includes(deviceClass), '/deviceClass', deviceClass, 'cpu 或 gpu');
  const capabilities = serviceField(backend, 'capabilities');
  if (capabilities !== undefined) {
    requireValue(plainRecord(capabilities), '/capabilities', capabilities, '后端能力对象');
    checkKeys(capabilities, '/capabilities');
    for (const key of ['aov', 'sceneQuery']) {
      const list = capabilities[key];
      requireValue(list === undefined || stringList(list), `/capabilities/${key}`, list, '字符串数组');
    }
  }
  return backend;
}

function registry(validate, initial, placeholders = []) {
  const placeholderSet = new Set(placeholders);
  const entries = new Map(placeholders.map(plugin => [plugin.id, plugin]));
  function validateRegistration(plugin, targetMap) {
    validate(plugin);
    const key = serviceField(plugin, 'id');
    requireValue(id(key) && (!targetMap.has(key) || placeholderSet.has(targetMap.get(key))), '/id', key, '可注册的唯一标识');
    return key;
  }
  function register(plugin) {
    const key = validateRegistration(plugin, entries);
    entries.set(key, plugin);
    return plugin;
  }
  // 初始批量装载先在暂存表全量校验，失败零污染。
  const staged = new Map(entries);
  for (const plugin of initial) {
    const key = validateRegistration(plugin, staged);
    staged.set(key, plugin);
  }
  entries.clear();
  for (const [k, v] of staged) entries.set(k, v);

  function _snapshot() {
    return Object.freeze({ entries: Object.freeze([...entries.entries()]) });
  }
  function restore(snap) {
    requireValue(plainRecord(snap) && Array.isArray(snap.entries), '/snapshot', snap, '由 _snapshot() 生成的注册表快照');
    const next = new Map();
    for (let i = 0; i < snap.entries.length; i++) {
      const pair = snap.entries[i];
      requireValue(Array.isArray(pair) && pair.length === 2, `/snapshot/entries/${i}`, pair, '[id, plugin] 二元组');
      const [key, plugin] = pair;
      requireValue(id(key), `/snapshot/entries/${i}/0`, key, '非空、安全的标识');
      validate(plugin);
      requireValue(serviceField(plugin, 'id') === key, `/snapshot/entries/${i}/1`, serviceField(plugin, 'id'), key);
      requireValue(!next.has(key), `/snapshot/entries/${i}/0`, key, '不重复的标识');
      next.set(key, plugin);
    }
    entries.clear();
    for (const [k, v] of next) entries.set(k, v);
  }
  return Object.freeze({
    register,
    unregister: key => entries.delete(key),
    has: key => entries.has(key),
    get: key => entries.get(key),
    list: () => [...entries.values()],
    _snapshot,
    restore,
  });
}

const descriptors = builtinIds.map(backend => Object.freeze({
  id: backend, deviceClass: backend === 'page' ? 'cpu' : 'gpu',
  async open() { throw new CoreError({ code: 'ENV_BACKEND_MISSING', path: '/backend', received: backend, expected: '由运行时注册该后端的实现' }); },
}));
export function createRenderBackendRegistry({ builtins = true, backends = [] } = {}) {
  return registry(validateRenderBackend, backends, builtins ? descriptors : []);
}

export function assertFinitePixelValue(value, path = '/pixels') {
  if (!Number.isFinite(value)) {
    throw new CoreError({
      code: 'VERIFY_PIXEL_NON_FINITE',
      path,
      received: String(value),
      expected: '有限像素数值',
      message: `${path} 含有非有限像素值 ${String(value)}`,
    });
  }
  return value;
}

const PIXEL_FORMAT_SPEC = Object.freeze({
  rgba8: Object.freeze({ channels: 4, bytesPerElement: 1, check: value => value instanceof Uint8Array || value instanceof Uint8ClampedArray, label: 'Uint8Array 或 Uint8ClampedArray' }),
  rgba16f: Object.freeze({ channels: 4, bytesPerElement: 2, check: value => value instanceof Uint16Array, label: 'Uint16Array' }),
  gbrpf32le: Object.freeze({ channels: 3, bytesPerElement: 4, check: value => value instanceof Float32Array, label: 'Float32Array' }),
  rgba32f: Object.freeze({ channels: 4, bytesPerElement: 4, check: value => value instanceof Float32Array, label: 'Float32Array' }),
});

export function assertFinitePixels(format, pixels, pathOrOpts = '/pixels', maybeOpts = undefined) {
  const path = typeof pathOrOpts === 'string' ? pathOrOpts : '/pixels';
  const opts = typeof pathOrOpts === 'string' ? maybeOpts : pathOrOpts;
  if (typeof format !== 'string' || !Object.hasOwn(PIXEL_FORMAT_SPEC, format)) {
    throw new CoreError({
      code: 'INVALID_VALUE',
      path: '/format',
      received: format,
      expected: 'rgba8、rgba16f、gbrpf32le 或 rgba32f',
    });
  }
  const spec = PIXEL_FORMAT_SPEC[format];
  if (!pixels || !ArrayBuffer.isView(pixels) || !spec.check(pixels)) {
    throw new CoreError({
      code: 'INVALID_VALUE',
      path,
      received: pixels?.constructor?.name ?? String(pixels),
      expected: `与 ${format} 匹配的 ${spec.label}`,
      message: `${path} 视图类型与格式 ${format} 不匹配（期望 ${spec.label}，收到 ${pixels?.constructor?.name ?? String(pixels)}）`,
    });
  }
  if (pixels.buffer?.detached === true) {
    throw new CoreError({
      code: 'INVALID_VALUE',
      path,
      received: 'detached ArrayBuffer',
      expected: '未分离的像素缓冲区',
    });
  }
  if (pixels.byteOffset % spec.bytesPerElement !== 0 || pixels.byteLength !== pixels.length * spec.bytesPerElement) {
    throw new CoreError({
      code: 'INVALID_VALUE',
      path,
      received: { byteOffset: pixels.byteOffset, byteLength: pixels.byteLength },
      expected: `按 ${spec.bytesPerElement} 字节对齐的 ${spec.label}`,
    });
  }
  if (opts && (Object.hasOwn(opts, 'width') || Object.hasOwn(opts, 'height'))) {
    requireValue(positive(opts.width), '/width', opts.width, '正整数像素', 'INVALID_VALUE');
    requireValue(positive(opts.height), '/height', opts.height, '正整数像素', 'INVALID_VALUE');
    const minElements = opts.width * opts.height * spec.channels;
    const minBytes = minElements * spec.bytesPerElement;
    if (pixels.length < minElements || pixels.byteLength < minBytes) {
      throw new CoreError({
        code: 'INVALID_VALUE',
        path,
        received: pixels.length,
        expected: `长度至少为 ${minElements}（${minBytes} 字节）的 ${spec.label}`,
        message: `${path} 像素缓冲区被截断：需要至少 ${minElements} 个元素（${minBytes} 字节），实际 ${pixels.length}（${pixels.byteLength} 字节）`,
      });
    }
  }
  if (opts?.minLength !== undefined) {
    requireValue(nonnegative(opts.minLength), `${path}/minLength`, opts.minLength, '非负整数最小长度', 'INVALID_VALUE');
    const minBytes = opts.minLength * spec.bytesPerElement;
    if (pixels.length < opts.minLength || pixels.byteLength < minBytes) {
      throw new CoreError({
        code: 'INVALID_VALUE',
        path,
        received: pixels.length,
        expected: `长度至少为 ${opts.minLength}（${minBytes} 字节）的 ${spec.label}`,
      });
    }
  }
  if (format === 'rgba16f') {
    for (let i = 0; i < pixels.length; i++) {
      const h = pixels[i];
      if ((h & 0x7c00) === 0x7c00) {
        const kind = (h & 0x03ff) !== 0 ? 'NaN' : ((h & 0x8000) ? '-Infinity' : 'Infinity');
        const hex = `0x${h.toString(16).padStart(4, '0')}`;
        throw new CoreError({
          code: 'VERIFY_PIXEL_NON_FINITE',
          path: `${path}/${i}`,
          received: `${kind}(${hex})`,
          expected: '有限像素数值',
          message: `${path}/${i} 含有非有限 float16 像素值 ${kind}（${hex}）`,
        });
      }
    }
    return pixels;
  }
  if (format === 'gbrpf32le' || format === 'rgba32f') {
    for (let i = 0; i < pixels.length; i++) {
      const v = pixels[i];
      if (!Number.isFinite(v)) {
        throw new CoreError({
          code: 'VERIFY_PIXEL_NON_FINITE',
          path: `${path}/${i}`,
          received: String(v),
          expected: '有限像素数值',
          message: `${path}/${i} 含有非有限浮点像素值 ${String(v)}`,
        });
      }
    }
  }
  return pixels;
}

export function validateFramePacket(packet) {
  checkPayload(packet);
  requireValue(nonnegative(packet.frame), '/frame', packet.frame, '非负整数帧');
  for (const key of ['width', 'height']) requireValue(positive(packet[key]), `/${key}`, packet[key], '正整数像素');
  requireValue(['linear-rec709', 'srgb'].includes(packet.colorSpace), '/colorSpace', packet.colorSpace, 'linear-rec709 或 srgb');
  if (packet.colorRef !== undefined) {
    requireValue(packet.colorRef === 'scene' || packet.colorRef === 'display', '/colorRef', packet.colorRef, 'scene 或 display');
  }
  const formats = { rgba8: Uint8Array, rgba16f: Uint16Array, gbrpf32le: Float32Array };
  requireValue(typeof packet.format === 'string' && Object.hasOwn(formats, packet.format), '/format', packet.format, 'rgba8、rgba16f 或 gbrpf32le');
  const channels = packet.format === 'gbrpf32le' ? 3 : 4;
  requireValue(packet.pixels instanceof formats[packet.format] && packet.pixels.length === channels * packet.width * packet.height,
    '/pixels', packet.pixels?.length, '与帧尺寸、格式匹配的像素缓冲区');
  assertFinitePixels(packet.format, packet.pixels, '/pixels', { width: packet.width, height: packet.height });
  if (packet.aux !== undefined) {
    requireValue(packet.aux instanceof Map, '/aux', packet.aux, 'AOV Map');
    const pixels = packet.width * packet.height;
    const components = { depth: 1, normal: 3, motion: 2, objectId: 1 };
    for (const [key, plane] of packet.aux) {
      const path = pointer('/aux', key);
      requireValue(ArrayBuffer.isView(plane) && (plane instanceof Float32Array || plane instanceof Uint32Array), path, typeof plane, 'Float32Array 或 Uint32Array');
      if (Object.hasOwn(components, key)) {
        const Type = key === 'objectId' ? Uint32Array : Float32Array;
        requireValue(plane instanceof Type, path, plane, Type.name);
        requireValue(plane.length === pixels * components[key], path, plane.length, pixels * components[key]);
      } else {
        requireValue(plane.length > 0 && plane.length % pixels === 0, path, plane.length, '像素数的正整数倍');
      }
    }
  }
  if (packet.telemetry !== undefined) {
    requireValue(plainRecord(packet.telemetry), '/telemetry', packet.telemetry, '帧遥测对象');
    for (const key of ['entities', 'texts']) {
      const values = packet.telemetry[key];
      requireValue(values === undefined || Array.isArray(values), `/telemetry/${key}`, values, '数组');
    }
  }
  return packet;
}

// 积木的摘要锁定原始内容；调用方覆盖值仅参与作品计划的内容锁。
const catalog = [
  ['solid-bg', 'background', 'solid', 'L1', { color: '#18202a' }],
  ['title-card', 'type', 'title', 'L1', { text: '标题', align: 'center' }],
  ['grid-calib', 'calibration', 'grid', 'L1', { columns: 16, rows: 9 }],
  ['gradient-sky', 'background', 'gradient', 'L2', { top: '#19334e', bottom: '#dae4ee' }],
  ['beat-pulse', 'animation', 'beat', 'L2', { periodFrames: 12, amplitude: 1 }],
].map(([name, domain, intent, grade, params]) => {
  const pack = copyJson({ ref: `mit/${name}@1`, providerId: 'mit', license: 'MIT', domain, intent, grade, backends: builtinIds, params });
  return Object.freeze({ ...pack, digest: `sha256:${createHash('sha256').update(JSON.stringify(pack)).digest('hex')}` });
});

function lookup(ref) {
  const pack = catalog.find(item => item.ref === ref);
  requireValue(pack, '/ref', ref, '已登记的 MIT 积木引用', 'INVALID_PACK_REF');
  return pack;
}

export function createBuiltinMitPackProvider() {
  return Object.freeze({
    id: 'mit',
    async search(query = {}) {
      requireValue(plainRecord(query), '', query, '积木查询条件对象');
      checkKeys(query, '');
      for (const key of ['domain', 'intent', 'backend']) {
        requireValue(query[key] === undefined || text(query[key]), `/${key}`, query[key], '非空字符串');
      }
      const { domain, intent, backend, minGrade = 'L1', limit = catalog.length } = query;
      requireValue(grades.includes(minGrade), '/minGrade', minGrade, 'L1 或 L2');
      requireValue(nonnegative(limit), '/limit', limit, '非负整数');
      return catalog.filter(pack => (!domain || pack.domain === domain) && (!intent || pack.intent === intent)
        && (!backend || pack.backends.includes(backend)) && grades.indexOf(pack.grade) >= grades.indexOf(minGrade)).slice(0, limit);
    },
    async resolve(ref, ctx) {
      requireValue(plainRecord(ctx), '', ctx, '含 backend 的上下文');
      checkKeys(ctx, '');
      requireValue(ctx.authHeader === undefined || typeof ctx.authHeader === 'string', '/authHeader', ctx.authHeader, '鉴权头字符串');
      const { backend, overrides = {}, expectedDigest } = ctx;
      const pack = lookup(ref);
      requireValue(pack.backends.includes(backend), '/backend', backend, '积木支持的后端');
      requireValue(expectedDigest === undefined || expectedDigest === pack.digest, '/expectedDigest', expectedDigest, pack.digest, 'VERIFY_DIGEST_MISMATCH');
      requireValue(plainRecord(overrides), '/overrides', overrides, '参数对象');
      const { digest, providerId, grade } = pack;
      return Object.freeze({ ref, digest, providerId, backend, grade, params: copyJson({ ...pack.params, ...overrides }, '/params') });
    },
    async lockDigest(ref) { return lookup(ref).digest; },
  });
}

export function createPackProviderRegistry({ builtins = true, providers = [] } = {}) {
  return registry(validatePackProvider, [...(builtins ? [createBuiltinMitPackProvider()] : []), ...providers]);
}

export function validateJobStore(store) {
  return contract(store, ['enqueue', 'claim', 'heartbeat', 'finish']);
}

export function validateClaimedShard(shard) {
  checkPayload(shard);
  for (const key of ['shardId', 'jobId', 'shotId', 'backend']) requireValue(id(shard[key]), `/${key}`, shard[key], '非空标识');
  requireValue(deviceClasses.includes(shard.deviceClass), '/deviceClass', shard.deviceClass, 'cpu 或 gpu');
  requireValue(nonnegative(shard.startFrame), '/startFrame', shard.startFrame, '非负整数帧');
  requireValue(nonnegative(shard.endFrame) && shard.endFrame > shard.startFrame, '/endFrame', shard.endFrame, '大于起始帧的整数');
  requireValue(nonnegative(shard.epoch), '/epoch', shard.epoch, '非负整数租约代数');
  requireValue(nonnegative(shard.leaseExpiresAt), '/leaseExpiresAt', shard.leaseExpiresAt, '非负整数毫秒时间戳');
  return shard;
}

/** 存储层可以是已有对象。保持 this、异步结果和租约异常，统一校验出队结果。 */
export function adaptJobStore(store) {
  validateJobStore(store);
  return Object.freeze({
    enqueue: serviceMethod(store, 'enqueue').bind(store), heartbeat: serviceMethod(store, 'heartbeat').bind(store), finish: serviceMethod(store, 'finish').bind(store),
    async claim(...args) {
      const shard = await serviceMethod(store, 'claim').apply(store, args);
      return shard === null ? null : validateClaimedShard(shard);
    },
  });
}

export function validateClusterExecutor(executor) {
  contract(executor, ['execute']);
  const mode = serviceField(executor, 'mode');
  requireValue(['local', 'cluster'].includes(mode), '/mode', mode, 'local 或 cluster');
  return executor;
}

export function adaptClusterExecutor(mode, execute) {
  return Object.freeze(validateClusterExecutor({ mode, execute }));
}
