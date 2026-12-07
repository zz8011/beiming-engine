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

// 插件可由类实现。检查自有数据和能力声明，保留方法的原始接收者。
function checkKeys(value, path, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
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
      checkKeys(item, pointer(path, key), seen);
    }
  }
  for (const key of Reflect.ownKeys(value)) {
    const at = pointer(path, key);
    requireValue(!unsafeKey(key), at, key, '安全键名');
    const field = Object.getOwnPropertyDescriptor(value, key);
    requireValue('value' in field, at, key, '数据字段或方法');
    checkKeys(field.value, at, seen);
  }
}

function contract(value, methods) {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), '', value, 'SPI 实例');
  checkKeys(value, '');
  for (const method of methods) requireValue(typeof value[method] === 'function', pointer('', method), typeof value[method], '函数');
  return value;
}

export function validatePackProvider(provider) {
  contract(provider, ['search', 'resolve', 'lockDigest']);
  requireValue(id(provider.id), '/id', provider.id, '非空、安全的供应方标识');
  return provider;
}

export function validateRenderBackend(backend) {
  contract(backend, ['open']);
  requireValue(id(backend.id), '/id', backend.id, '非空、安全的后端标识');
  requireValue(deviceClasses.includes(backend.deviceClass), '/deviceClass', backend.deviceClass, 'cpu 或 gpu');
  if (backend.capabilities !== undefined) {
    requireValue(plainRecord(backend.capabilities), '/capabilities', backend.capabilities, '后端能力对象');
    for (const key of ['aov', 'sceneQuery']) {
      const list = backend.capabilities[key];
      requireValue(list === undefined || stringList(list), `/capabilities/${key}`, list, '字符串数组');
    }
  }
  return backend;
}

function registry(validate, initial) {
  const entries = new Map();
  function register(plugin) {
    validate(plugin);
    requireValue(!entries.has(plugin.id), '/id', plugin.id, '尚未注册的标识');
    entries.set(plugin.id, plugin);
    return plugin;
  }
  for (const plugin of initial) register(plugin);
  return Object.freeze({ register, unregister: key => entries.delete(key), has: key => entries.has(key), get: key => entries.get(key), list: () => [...entries.values()] });
}

const descriptors = builtinIds.map(backend => Object.freeze({
  id: backend, deviceClass: backend === 'page' ? 'cpu' : 'gpu',
  async open() { throw new CoreError({ code: 'ENV_BACKEND_MISSING', path: '/backend', received: backend, expected: '由运行时注册该后端的实现' }); },
}));
export function createRenderBackendRegistry({ builtins = true, backends = [] } = {}) {
  return registry(validateRenderBackend, [...(builtins ? descriptors : []), ...backends]);
}

export function validateFramePacket(packet) {
  contract(packet, []);
  requireValue(nonnegative(packet.frame), '/frame', packet.frame, '非负整数帧');
  for (const key of ['width', 'height']) requireValue(positive(packet[key]), `/${key}`, packet[key], '正整数像素');
  requireValue(['linear-rec709', 'srgb'].includes(packet.colorSpace), '/colorSpace', packet.colorSpace, 'linear-rec709 或 srgb');
  const formats = { rgba8: Uint8Array, rgba16f: Uint16Array, gbrpf32le: Float32Array };
  requireValue(typeof packet.format === 'string' && Object.hasOwn(formats, packet.format), '/format', packet.format, 'rgba8、rgba16f 或 gbrpf32le');
  const channels = packet.format === 'gbrpf32le' ? 3 : 4;
  requireValue(packet.pixels instanceof formats[packet.format] && packet.pixels.length === channels * packet.width * packet.height,
    '/pixels', packet.pixels?.length, '与帧尺寸、格式匹配的像素缓冲区');
  if (packet.aux !== undefined) {
    requireValue(packet.aux instanceof Map, '/aux', packet.aux, 'AOV Map');
    for (const [key, plane] of packet.aux) requireValue(plane instanceof Float32Array || plane instanceof Uint32Array, pointer('/aux', key), plane, '浮点或无符号 32 位缓冲区');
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
  contract(shard, []);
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
    enqueue: store.enqueue.bind(store), heartbeat: store.heartbeat.bind(store), finish: store.finish.bind(store),
    async claim(...args) {
      const shard = await store.claim(...args);
      return shard === null ? null : validateClaimedShard(shard);
    },
  });
}

export function validateClusterExecutor(executor) {
  contract(executor, ['execute']);
  requireValue(['local', 'cluster'].includes(executor.mode), '/mode', executor.mode, 'local 或 cluster');
  return executor;
}

export function adaptClusterExecutor(mode, execute) {
  return Object.freeze(validateClusterExecutor({ mode, execute }));
}
