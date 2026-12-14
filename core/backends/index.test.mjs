// 北冥引擎 · core/backends 统一入口（Unified Backends Registry）契约测试：
// 全后端接入、自定义后缀守卫与 caps/1.0 规范后端标识同源。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { CoreError } from '../kernel/errors.mjs';
import { validateRenderBackend } from '../kernel/spi.mjs';
import { isCanonicalBackendId } from './caps.mjs';
import createRenderBackendDefault, {
  BACKEND_ALIAS_MAP,
  BACKEND_ID_RE,
  BUILTIN_CAPS_DESCRIPTORS,
  CANONICAL_BACKEND_IDS,
  CAPS_FORMAT,
  PLUGIN_MANIFEST_FORMAT,
  createCoreRenderBackend,
  requireInjectedLoadModule,
  createRenderBackend,
  getBuiltinCapsDescriptor,
  resolveBackendAlias,
  validateCapsDescriptor,
  validatePluginManifest,
} from './index.mjs';
import * as registry from './index.mjs';

const VALID_DIGEST = `sha256:${'a'.repeat(64)}`;
const CAPS_BASE = { format: CAPS_FORMAT, renderMode: 'external', deviceClass: 'gpu', transport: 'ipc-jsonl' };
const MANIFEST_BASE = { format: PLUGIN_MANIFEST_FORMAT, id: 'ext.rb', version: '1.0.0', kind: 'render-backend', backendId: 'ext.rb', license: 'MIT', entry: 'index.mjs', executorDigest: VALID_DIGEST };
/** 规范后端标识总长上界，与 resolveBackendAlias 的别名语法上界一致。 */
const BACKEND_ID_MAX_LENGTH = 64;
const unavailable = (error) => error.code === 'ENV_BACKEND_UNAVAILABLE' && error.exitCode === 3 && error.httpStatus === 503;
/** 未注入实现（占位描述符）用 ENV_BACKEND_MISSING，与「已接入但环境不可用」的 ENV_BACKEND_UNAVAILABLE 可区分。 */
const missing = (error) => error.code === 'ENV_BACKEND_MISSING' && error.exitCode === 3 && error.httpStatus === 503 && error.legacyCode === 'env.backend-missing';
const invalidValue = (path) => (error) => error.code === 'INVALID_VALUE' && error.path === path;

/** 稳定桶导出面：[来源模块, 导出名]，每一项都必须与来源模块是同一引用（零包装、零漂移）。 */
const BARREL_EXPORTS = [
  ['./frame-packet.mjs', ['assertFramePacket', 'createFramePacket', 'float32ToFloat16', 'rgba16fFromFloat32', 'framePacketByteLength']],
  ['./caps.mjs', ['BACKEND_ID_RE', 'BUILTIN_CAPS_DESCRIPTORS', 'CANONICAL_BACKEND_IDS', 'CAPS_FORMAT', 'VALID_DETERMINISM', 'VALID_PIXEL_FORMATS', 'VALID_RENDER_MODES', 'VALID_TRANSPORTS', 'createCapsDescriptor', 'getBuiltinCapsDescriptor', 'validateCapsDescriptor']],
  ['./plugin-manifest.mjs', ['PLUGIN_KINDS', 'PLUGIN_MANIFEST_FORMAT', 'VALID_ISOLATION', 'validatePluginManifest']],
  ['./ipc-jsonl.mjs', ['DEFAULT_IPC_TIMEOUT_MS', 'createIpcJsonlBackend', 'createIpcJsonlClient', 'decodeIpcFramePacket']],
  ['./raea.mjs', ['computeDirectorySha256', 'createRaeaBackend', 'resolveRaeaBinary', 'verifyRaeaD21Lock']],
  ['./pathtrace.mjs', ['PATHTRACE_BACKEND_ENV_KEYS', 'createPathtraceBackend', 'resolvePathtraceBinary']],
  ['./blender.mjs', ['BLENDER_ENV_KEYS', 'createBlenderBackend', 'resolveBlenderBinary']],
  ['./webgpu/backend.mjs', ['createWebGpuRenderBackend', 'isCompiledShotPlan', 'parseFpsNumber']],
  ['./webgpu/host.mjs', ['DEVICE_REQUEST_TIMEOUT_MS', 'compareHostFrames', 'createFrameClock', 'createHost', 'createRgbaReader', 'installEngineEmptyDrawGuard', 'installTextureNodeNullGuard', 'linearRgbaToUint8', 'openDefaultWebGpuHost', 'openOffscreenHost', 'probeOffscreenGpu', 'releaseDevice', 'requestDeviceWithTimeout']],
  ['./webgpu/aov.mjs', ['NO_HIT_DEPTH', 'createAuxPass']],
  ['./page/binary-channel.mjs', ['createBinaryFrameChannel', 'MAX_MESSAGE']],
];

test('BACKEND_ALIAS_MAP 与 resolveBackendAlias 覆盖全部别名与幂等规范 ID', () => {
  const cases = [
    ['webgpu', 'beiming-webgpu'],
    ['three', 'beiming-webgpu'],
    ['raster-tsl', 'beiming-webgpu'],
    ['page', 'beiming-page'],
    ['legacy-page', 'beiming-page'],
    ['raea', 'beiming-raea'],
    ['ext.raea', 'beiming-raea'],
    ['pathtrace', 'beiming-pt'],
    ['ext.pt', 'beiming-pt'],
    ['core', 'beiming-core-pt'],
    ['ext.vork', 'beiming-vork'],
    ['blender', 'ext.blender'],
    ['beiming-webgpu', 'beiming-webgpu'],
    ['beiming-page', 'beiming-page'],
    ['beiming-raea', 'beiming-raea'],
    ['beiming-pt', 'beiming-pt'],
    ['beiming-vork', 'beiming-vork'],
    ['beiming-core-pt', 'beiming-core-pt'],
    ['ext.blender', 'ext.blender'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveBackendAlias(input), expected, `resolveBackendAlias(${input})`);
    assert.equal(BACKEND_ALIAS_MAP[input], expected, `BACKEND_ALIAS_MAP[${input}]`);
  }
});

test('resolveBackendAlias 拒绝非法类型、空白、控制字符、不安全键与未知非规范 ID', () => {
  const invalid = [undefined, null, 5, '', '  ', '\t', 'HasUpper', '__proto__', 'constructor', 'prototype', 'foo', 'custom-backend'];
  for (const input of invalid) {
    assert.throws(() => resolveBackendAlias(input), invalidValue('/id'), `input=${String(input)}`);
  }
});

test('resolveBackendAlias 合法自定义直通 ID 返回对应 canonicalId', () => {
  assert.equal(resolveBackendAlias('beiming-custom-1'), 'beiming-custom-1');
  assert.equal(resolveBackendAlias('ext.my-renderer'), 'ext.my-renderer');
  assert.equal(resolveBackendAlias('ext.my.renderer.sub'), 'ext.my.renderer.sub');
  assert.equal(createRenderBackend({ id: 'beiming-custom-1' }).canonicalId, 'beiming-custom-1');
  assert.equal(createRenderBackend({ id: 'ext.my-renderer' }).canonicalId, 'ext.my-renderer');
});

test('resolveBackendAlias 拒绝空后缀、连续点与非法首尾字符的自定义 ID', () => {
  const invalid = ['beiming-', 'ext.', 'ext..', 'ext.a..b', 'beiming-.x', 'ext.-a'];
  for (const input of invalid) {
    assert.throws(() => resolveBackendAlias(input), invalidValue('/id'), `input=${input}`);
  }
});

test('createRenderBackend 设备类冲突 Fail-Closed 拒收', () => {
  assert.throws(() => createRenderBackend({ id: 'page', deviceClass: 'gpu' }), invalidValue('/deviceClass'));
  assert.throws(() => createRenderBackend({ id: 'webgpu', deviceClass: 'cpu' }), invalidValue('/deviceClass'));
  assert.throws(() => createRenderBackend({ id: 'webgpu', deviceClass: 'bogus' }), invalidValue('/deviceClass'));
  assert.equal(createRenderBackend({ id: 'page', deviceClass: 'cpu' }).deviceClass, 'cpu');
  assert.equal(createRenderBackend({ id: 'webgpu', deviceClass: 'gpu' }).deviceClass, 'gpu');
});

test('createRenderBackend 默认绑定 beiming-webgpu 宿主并在缺 WebGPU 时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE', async () => {
  let probeCalls = 0;
  const webgpu = createRenderBackend({
    id: 'webgpu',
    probe: async () => {
      probeCalls++;
      return { available: false, reason: 'simulated-no-webgpu' };
    },
  });
  assert.equal(webgpu.id, 'beiming-webgpu');
  assert.equal(webgpu.canonicalId, 'beiming-webgpu');
  assert.equal(webgpu.deviceClass, 'gpu');
  // 默认宿主 createHost() 只交 color pixels、无 queryScene，capabilities 按实收窄。
  assert.deepEqual(webgpu.capabilities, { aov: [], sceneQuery: [] });
  assert.ok(Object.isFrozen(webgpu));
  assert.equal(validateRenderBackend(webgpu), webgpu);

  await assert.rejects(
    () => webgpu.open({ output: { size: [16, 16], fps: '24/1' }, module: 'plan.mjs' }),
    (error) => unavailable(error) && error.legacyCode === 'env.backend-unavailable',
  );
  assert.equal(probeCalls, 1, '未手动注入宿主时必须经由默认 core/backends/webgpu/host.mjs 路径探测');

  // 无手动宿主参数直接构造 beiming-webgpu 同样绑定到真实 WebGPU 适配层（空计划触发参数校验而非 missingHostBackend）
  const bareWebgpu = createRenderBackend({ id: 'beiming-webgpu' });
  assert.equal(validateRenderBackend(bareWebgpu), bareWebgpu);
  await assert.rejects(() => bareWebgpu.open({}), TypeError);
});

test('createRenderBackend 缺宿主时返回冻结描述符且 open() Fail-Closed 抛 ENV_BACKEND_MISSING', async () => {
  const page = createRenderBackend({ id: 'page' });
  assert.equal(page.id, 'beiming-page');
  assert.equal(page.deviceClass, 'cpu');
  assert.deepEqual(page.capabilities, { aov: [], sceneQuery: [] });
  assert.equal(validateRenderBackend(page), page);
  await assert.rejects(
    () => page.open({}),
    (error) => missing(error) && error.received === 'beiming-page' && error.expected === '由运行时注入该后端的宿主实现',
  );

  // 未提供 command 的自定义后缀后端（beiming-* / ext.*）同样 Fail-Closed，并提示可用 command 接入。
  for (const id of ['beiming-custom-1', 'ext.my-renderer']) {
    const custom = createRenderBackend({ id });
    assert.equal(custom.id, id);
    assert.equal(custom.canonicalId, id);
    assert.equal(custom.deviceClass, 'gpu');
    assert.ok(Object.isFrozen(custom));
    assert.equal(validateRenderBackend(custom), custom);
    await assert.rejects(() => custom.open({}), (error) => missing(error) && error.received === id && String(error.expected).includes('command'), id);
  }
});

test('createRenderBackend 注入离屏宿主后 renderFrame 透传 format 与 aov', async () => {
  const calls = [];
  const backend = createRenderBackend({
    id: 'three',
    openOffscreenHost: async ({ width, height }) => ({
      load: async () => ({ work: true }),
      renderFrame: async (work, frame, opts) => {
        calls.push({ work, frame, opts });
        if (opts.aov?.length) {
          return {
            width,
            height,
            colorF32: new Float32Array(width * height * 4),
            layers: { depth: { data: new Float32Array(width * height) } },
            meta: { frame, entities: [], texts: [], stats: { luma: null } },
          };
        }
        return new Uint8Array(width * height * 4).fill(200);
      },
      dispose: async () => {},
    }),
  });

  assert.equal(backend.id, 'beiming-webgpu');
  assert.equal(backend.canonicalId, 'beiming-webgpu');
  assert.equal(backend.deviceClass, 'gpu');
  // 注入宿主自带 AOV 实现：沿用规范描述符能力（收窄只针对默认宿主）。
  assert.deepEqual(backend.capabilities, { aov: ['depth', 'normal', 'objectId'], sceneQuery: ['bbox3d', 'anchor', 'belowGround'] });
  assert.ok(Object.isFrozen(backend));
  assert.equal(validateRenderBackend(backend), backend);

  const session = await backend.open({ output: { size: [2, 2], fps: 24 }, module: 'plan.module' });
  const rgba8 = await session.renderFrame(0, { format: 'rgba8' });
  assert.equal(rgba8.format, 'rgba8');
  assert.deepEqual([...rgba8.pixels], new Array(16).fill(200));

  const aov = await session.renderFrame(1, { aov: ['depth'] });
  assert.equal(aov.format, 'rgba16f');
  assert.ok(aov.aux.has('depth'));

  const bare = await session.renderFrame(2);
  assert.equal(bare.format, 'rgba8');
  assert.deepEqual(calls.map((call) => call.frame), [0, 1, 2]);
});

test('createRenderBackend 拒绝未知非规范 ID 与非对象入参', () => {
  assert.throws(() => createRenderBackend({ id: 'foo' }), invalidValue('/id'));
  assert.throws(() => createRenderBackend(null), (error) => error.code === 'INVALID_VALUE');
  assert.throws(() => createRenderBackend([]), (error) => error.code === 'INVALID_VALUE');
  assert.throws(() => createRenderBackend({}), invalidValue('/id'));
});

test('createCoreRenderBackend 与 default 导出指向同一入口', () => {
  assert.equal(createCoreRenderBackend, createRenderBackend);
  assert.equal(createRenderBackendDefault, createRenderBackend);
});

test('Unified Backends Registry：7 个内置规范后端幂等解析、持有 caps/1.0 描述符并产出合法 RenderBackend', () => {
  assert.deepEqual([...CANONICAL_BACKEND_IDS], ['beiming-webgpu', 'beiming-page', 'beiming-raea', 'beiming-pt', 'beiming-vork', 'beiming-core-pt', 'ext.blender']);
  for (const id of CANONICAL_BACKEND_IDS) {
    const descriptor = BUILTIN_CAPS_DESCRIPTORS[id];
    assert.equal(descriptor.backendId, id);
    assert.equal(resolveBackendAlias(id), id);
    assert.equal(getBuiltinCapsDescriptor(id), descriptor);
    const backend = createRenderBackend({ id });
    assert.equal(backend.id, id);
    assert.equal(backend.canonicalId, id);
    assert.equal(backend.deviceClass, descriptor.deviceClass);
    assert.equal(validateRenderBackend(backend), backend);
  }
  // 第 8 类规范后端 ext.<id>：同样有 caps/1.0 兜底描述符。
  assert.equal(getBuiltinCapsDescriptor('ext.custom-plug').backendId, 'ext.custom-plug');
});

test('createRenderBackend 接入全部 8 类规范后端并在缺二进制/锁失配时 Fail-Closed 抛 ENV_BACKEND_UNAVAILABLE (exitCode=3)', async () => {
  // [规范 ID, 失败时的 CoreError.path, expected 提示片段]：提示逐后端不同，证明请求确实到达各自适配器而非统一占位描述符。
  const unreachable = [
    ['beiming-raea', '/raea/runtimeLock', 'lockPath'],
    ['beiming-pt', '/backend', 'BEIMING_PT_BIN'],
    ['beiming-vork', '/backend', 'BEIMING_VORK_BIN'],
    ['beiming-core-pt', '/backend', 'BEIMING_CORE_RENDER'],
    ['ext.blender', '/backend', 'BEIMING_BLENDER'],
  ];
  for (const [id, path, hint] of unreachable) {
    const backend = createRenderBackend({ id, env: {} });
    assert.equal(backend.id, id);
    assert.equal(backend.canonicalId, id);
    assert.equal(backend.deviceClass, 'gpu');
    assert.equal(validateRenderBackend(backend), backend);
    await assert.rejects(
      () => backend.open({ id: 's1' }),
      (error) => unavailable(error) && error.path === path && `${error.message} ${error.expected}`.includes(hint),
      `${id} 应经由自身适配器 Fail-Closed`,
    );
  }

  // 第 8 类 ext.<id>：未提供 command 时退回缺宿主占位描述符（ENV_BACKEND_MISSING，而非环境不可用）。
  const custom = createRenderBackend({ id: 'ext.custom-plug', env: {} });
  assert.equal(custom.id, 'ext.custom-plug');
  assert.equal(custom.deviceClass, 'gpu');
  assert.equal(validateRenderBackend(custom), custom);
  await assert.rejects(() => custom.open({ id: 's1' }), (error) => missing(error) && error.received === 'ext.custom-plug');
});

test('createRenderBackend 自定义后缀后端提供 command 时接入 ipc-jsonl 适配器，可执行文件缺失 Fail-Closed', async () => {
  for (const id of ['ext.custom-plug', 'beiming-custom-plug']) {
    const backend = createRenderBackend({ id, command: '/nonexistent/beiming-custom-backend', env: {} });
    assert.equal(backend.id, id);
    assert.equal(backend.canonicalId, id);
    assert.ok(Object.isFrozen(backend));
    assert.equal(validateRenderBackend(backend), backend);
    await assert.rejects(
      () => backend.open({ id: 's1' }),
      (error) => unavailable(error) && error.path === '/backend' && String(error.message).includes('缺少可执行文件'),
      id,
    );
  }
});

test('Unified Backends Registry 稳定桶导出与各来源模块同一引用（零包装漂移）', async () => {
  for (const [modulePath, names] of BARREL_EXPORTS) {
    const source = await import(modulePath);
    for (const name of names) {
      assert.notEqual(source[name], undefined, `${modulePath} 应导出 ${name}`);
      assert.equal(registry[name], source[name], `index.${name} 必须直接来自 ${modulePath}`);
    }
  }
  assert.equal(registry.createRenderBackend, createRenderBackend);
  assert.equal(registry.createCoreRenderBackend, createRenderBackend);
  assert.equal(registry.default, createRenderBackend);
  assert.equal(registry.BACKEND_ALIAS_MAP, BACKEND_ALIAS_MAP);
  assert.equal(registry.resolveBackendAlias, resolveBackendAlias);
});

test('EXP-PR56-R1-P2-3：caps/1.0 BackendId Canonical Regex 与 resolveBackendAlias 的 PR #50 后缀语法同源，描述符与插件清单可往返后端工厂', () => {
  assert.ok(Object.isFrozen(BACKEND_ID_RE), '导出的规范正则必须冻结，禁止被消费方改写');
  const accepted = [
    ...CANONICAL_BACKEND_IDS,
    'beiming-custom-1',
    'beiming-my_renderer',
    'ext.my-renderer',
    'ext.my.renderer.sub',
    'ext.3d',
    `beiming-${'a'.repeat(BACKEND_ID_MAX_LENGTH - 'beiming-'.length)}`,
    `ext.${'a'.repeat(BACKEND_ID_MAX_LENGTH - 'ext.'.length)}`,
  ];
  for (const id of accepted) {
    assert.equal(resolveBackendAlias(id), id, `resolveBackendAlias(${id})`);
    assert.equal(BACKEND_ID_RE.test(id), true, `BACKEND_ID_RE.test(${id})`);
    assert.equal(isCanonicalBackendId(id), true, `isCanonicalBackendId(${id})`);
    assert.equal(validateCapsDescriptor({ ...CAPS_BASE, backendId: id }).backendId, id);
    assert.equal(validatePluginManifest({ ...MANIFEST_BASE, backendId: id }).backendId, id);
    assert.equal(createRenderBackend({ id }).id, id);
  }

  const rejected = [
    'beiming-',
    'ext.',
    'ext..',
    'ext.a..b',
    'beiming-.x',
    'ext.-a',
    'ext._x',
    'beiming-web.gpu',
    'bad-id',
    'Ext.x',
    `beiming-${'a'.repeat(BACKEND_ID_MAX_LENGTH - 'beiming-'.length + 1)}`,
    `ext.${'a'.repeat(BACKEND_ID_MAX_LENGTH - 'ext.'.length + 1)}`,
  ];
  for (const id of rejected) {
    assert.throws(() => resolveBackendAlias(id), invalidValue('/id'), `resolveBackendAlias(${id})`);
    assert.equal(BACKEND_ID_RE.test(id), false, `BACKEND_ID_RE.test(${id})`);
    assert.equal(isCanonicalBackendId(id), false, `isCanonicalBackendId(${id})`);
    assert.throws(() => validateCapsDescriptor({ ...CAPS_BASE, backendId: id }), invalidValue('/caps/backendId'), `caps backendId=${id}`);
    assert.throws(() => validatePluginManifest({ ...MANIFEST_BASE, backendId: id }), invalidValue('/manifest/backendId'), `manifest backendId=${id}`);
  }

  // 单源约束：规范后端 ID 的类型/文法/不安全键判定只存在于 caps.mjs 的 isCanonicalBackendId 一处；
  // 描述符、清单与后端工厂都经由该谓词，任何站点再手写 BACKEND_ID_RE.test(...) 即判漂移。
  const source = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  assert.equal((source('./caps.mjs').match(/BACKEND_ID_RE\.test\(/g) ?? []).length, 1, 'caps.mjs 只许在 isCanonicalBackendId 内判定一次');
  for (const rel of ['./plugin-manifest.mjs', './index.mjs']) {
    assert.ok(!source(rel).includes('BACKEND_ID_RE.test('), `${rel} 不得绕过 isCanonicalBackendId 手写文法判定`);
    assert.ok(source(rel).includes('isCanonicalBackendId('), `${rel} 必须经由单源谓词判定`);
  }
});

test('EXP-PR56-R1-P2-1：plugin-manifest 字符串数组先 trim 再做 unsafeKey 校验，带空白的危险键 Fail-Closed', () => {
  const common = { format: PLUGIN_MANIFEST_FORMAT, version: '1.0.0', license: 'MIT', entry: 'index.mjs', executorDigest: VALID_DIGEST };
  const listFields = [
    ['ext.pack', 'card-pack', { cards: ['card.a@1'] }, 'namespaces'],
    ['ext.aud', 'audio-provider', { commercialLicense: true }, 'tiers'],
    ['ext.qa', 'qa-probe', {}, 'metrics'],
  ];
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    for (const padded of [` ${key} `, `\t${key}\n`, `${key}\t`]) {
      assert.throws(
        () => validatePluginManifest({ ...common, id: 'ext.pack', kind: 'card-pack', cards: [padded] }),
        invalidValue('/manifest/cards/0'),
        `cards=${JSON.stringify(padded)}`,
      );
      for (const [id, kind, extra, field] of listFields) {
        assert.throws(
          () => validatePluginManifest({ ...common, id, kind, ...extra, [field]: [padded] }),
          invalidValue(`/manifest/${field}/0`),
          `${field}=${JSON.stringify(padded)}`,
        );
      }
    }
  }

  // 合法条目：通过校验的值就是去空白后返回的值；纯空白与非字符串条目仍 Fail-Closed。
  const pack = validatePluginManifest({ ...common, id: 'ext.pack', kind: 'card-pack', cards: [' card.a@1 '], namespaces: [' card '] });
  assert.deepEqual([...pack.cards], ['card.a@1']);
  assert.deepEqual([...pack.namespaces], ['card']);
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.qa', kind: 'qa-probe', metrics: ['   '] }), invalidValue('/manifest/metrics/0'));
  assert.throws(() => validatePluginManifest({ ...common, id: 'ext.qa', kind: 'qa-probe', metrics: [5] }), invalidValue('/manifest/metrics/0'));
});

/**
 * 让真实 openDefaultWebGpuHost 一路走到 host.load 的最小假 GPU 栈：不碰 Dawn，读回恒交单色 RGBA。
 * calls / disposed 记录宿主工厂探测与释放的次数，供断言装载的先后与资源不泄漏。
 */
function fakeGpuStack() {
  const stats = { calls: 0, disposed: 0 };
  const pixels = new Uint8Array(16).fill(200);
  const device = { limits: { maxTextureDimension2D: 4096 }, addEventListener() {}, removeEventListener() {}, destroy() {} };
  class WebGPURenderer {
    constructor({ device: owned }) { this.backend = { isWebGPUBackend: true, device: owned }; }
    async init() {}
    setSize() {}
    setRenderTarget() {}
    async readRenderTargetPixelsAsync() { return pixels; }
    async dispose() { stats.disposed += 1; }
  }
  return {
    stats,
    probe: async () => {
      stats.calls += 1;
      return {
        available: true,
        THREE: { WebGPURenderer, RenderTarget: class {}, SRGBColorSpace: 'srgb' },
        TSL: {},
        adapter: { features: [], requestDevice: async () => device },
      };
    },
  };
}

test('默认 WebGPU 宿主的模块加载契约：字符串 module 只认调用方显式注入的 loadModule，缺省由契约桩以结构化错误拒绝', async () => {
  const entry = 'films/demo/out/shots/plan.mjs';
  // 契约桩：缺省加载器的全部行为就是这一条结构化错误；提示不得误导为可改传 { build } 对象（工厂入口只认字符串 module）。
  const stubError = (() => { try { requireInjectedLoadModule(entry); } catch (err) { return err; } })();
  assert.ok(stubError instanceof CoreError && stubError.code === 'INVALID_VALUE' && stubError.path === '/module');
  assert.equal(stubError.received, entry);
  assert.match(String(stubError.expected), /createRenderBackend\(\{ id, loadModule \}\) 显式注入作品模块加载器/);
  assert.doesNotMatch(String(stubError.expected), /\{ build \}/);
  // 工厂入口：调用方注入的探测与加载器经默认宿主生效；无 GPU 时宿主先以 ENV_BACKEND_UNAVAILABLE 收场，装载不会先于宿主发生。
  const shotPlan = { output: { size: [2, 2], fps: '24/1' }, module: entry, colorRef: 'srgb' };
  let probeCalls = 0;
  const loaded = [];
  const backend = createRenderBackend({
    id: 'webgpu',
    probe: async () => { probeCalls += 1; return { available: false, reason: 'simulated-no-webgpu' }; },
    loadModule: async (modulePath) => { loaded.push(modulePath); return { build() {} }; },
  });
  await assert.rejects(() => backend.open(shotPlan), unavailable);
  assert.equal(probeCalls, 1, '默认宿主必须使用调用方注入的探测函数');
  assert.deepEqual(loaded, [], '宿主就绪之前不得装载作品模块');
  // 工厂入口只认字符串 module：改传 { build } 对象在探测宿主之前即 Fail-Closed，不会绕过加载器。
  await assert.rejects(async () => backend.open({ ...shotPlan, module: { build() {} } }), /标准 CompiledShotPlan/);
  assert.equal(probeCalls, 1, '非法 module 不得触发宿主探测');
  assert.deepEqual(loaded, []);

  // 宿主可用、未注入加载器：open() 真实走到默认宿主的 load(modulePath)，由契约桩拒绝，宿主随即被释放。
  const noLoader = fakeGpuStack();
  const bare = createRenderBackend({ id: 'webgpu', probe: async () => noLoader.probe() });
  await assert.rejects(
    () => bare.open(shotPlan),
    (error) => error instanceof CoreError
      && error.code === stubError.code && error.path === stubError.path
      && error.received === stubError.received && error.expected === stubError.expected,
  );
  assert.equal(noLoader.stats.calls, 1, '默认宿主必须探测调用方注入的假 GPU 栈');
  assert.equal(noLoader.stats.disposed, 1, '装载被拒后默认宿主必须已释放');

  // 宿主可用、显式注入加载器：宿主就绪后以作品模块路径原样调用，装载出的作品对象就是会话渲染所用的那一个。
  const stack = fakeGpuStack();
  const calls = [];
  const drawn = [];
  const injected = createRenderBackend({
    id: 'webgpu',
    probe: async () => { calls.push('probe'); return stack.probe(); },
    loadModule: async (modulePath) => { calls.push(modulePath); return { build: async () => ({ render: (f) => drawn.push(f) }) }; },
  });
  const session = await injected.open(shotPlan);
  assert.deepEqual(calls, ['probe', entry], '装载必须在宿主探测之后，且传入的是作品模块路径原样');
  const packet = await session.renderFrame(3, { format: 'rgba8' });
  assert.equal(packet.frame, 3);
  assert.deepEqual([...packet.pixels], new Array(16).fill(200));
  assert.deepEqual(drawn, [3], '会话渲染必须落在注入加载器装载出的作品对象上');
  await session.close();
  assert.equal(stack.stats.disposed, 1, '会话关闭后默认宿主必须已释放');
});

test('PR95-default-webgpu-capabilities-match：默认宿主 capabilities 按真实实现收窄（仅 color pixels），注入宿主保留规范能力', () => {
  const descriptor = BUILTIN_CAPS_DESCRIPTORS['beiming-webgpu'];
  // 默认宿主路径（未注入 openHost / openOffscreenHost）：createHost() 的 renderFrame 只返回 Uint8Array 且无 queryScene，
  // 与 wrapOffscreenSession 的「Uint8Array 宿主交不出辅助层」契约一致，故 aov / sceneQuery 为空。
  for (const options of [
    {},
    { probe: async () => ({ available: false, reason: 'no-gpu' }) },
    { loadModule: async () => ({ build() {} }) }, // 显式注入加载器不改变默认宿主的能力口径
  ]) {
    const backend = createRenderBackend({ id: 'webgpu', ...options });
    assert.deepEqual(backend.capabilities, { aov: [], sceneQuery: [] }, `options=${JSON.stringify(options)}`);
    assert.ok(Object.isFrozen(backend.capabilities) && Object.isFrozen(backend.capabilities.aov) && Object.isFrozen(backend.capabilities.sceneQuery));
    assert.equal(validateRenderBackend(backend), backend);
    // 收窄后的能力仍是 caps/1.0 规范描述符的子集（宿主日后补齐实现时最多放宽到描述符口径）
    for (const name of backend.capabilities.aov) assert.ok(descriptor.aov.includes(name), `aov ${name}`);
    for (const name of backend.capabilities.sceneQuery) assert.ok(descriptor.sceneQuery.includes(name), `sceneQuery ${name}`);
  }
  // 注入宿主自带实现（如支持 depth AOV 的离屏宿主）：实现归调用方负责，沿用规范描述符能力。
  assert.deepEqual(
    createRenderBackend({ id: 'webgpu', openOffscreenHost: async () => ({}) }).capabilities,
    { aov: [...descriptor.aov], sceneQuery: [...descriptor.sceneQuery] },
  );
});

test('内置后端走同一份清单：每个内置后端的清单都合规，按清单登记后登记表里的后端和清单一一对应', async () => {
  const { builtinBackendManifests, registerBuiltinBackends, registerManifestBackend, assertLoadablePlugin } = await import('./index.mjs');
  const { createRenderBackendRegistry } = await import('../kernel/spi.mjs');
  const manifests = builtinBackendManifests();
  assert.deepEqual(manifests.map((m) => m.backendId), [...CANONICAL_BACKEND_IDS]);
  for (const m of manifests) {
    assert.deepEqual(validatePluginManifest(JSON.parse(JSON.stringify(m))), m, `${m.id} 的清单过得了 validatePluginManifest`);
    assert.equal(m.kind, 'render-backend');
    assert.equal(m.isolation, 'in-process');
    assert.doesNotThrow(() => assertLoadablePlugin(m));
    assert.ok(fs.existsSync(new URL(m.entry, new URL('./index.mjs', import.meta.url))), `${m.id} 的入口 ${m.entry} 在 core/backends/ 里`);
    assert.deepEqual(m.caps, BUILTIN_CAPS_DESCRIPTORS[m.backendId]);
  }
  const registry = createRenderBackendRegistry({ builtins: false });
  const registered = registerBuiltinBackends(registry);
  assert.deepEqual(registered, manifests);
  assert.deepEqual(registry.list().map((b) => b.id).sort(), manifests.map((m) => m.backendId).sort());
  for (const m of manifests) assert.equal(registry.get(m.backendId).canonicalId, m.backendId);

  // 同一个函数拒绝清单和后端对不上、以及这一版不装的种类与隔离方式；被拒的不进登记表。
  const other = createRenderBackendRegistry({ builtins: false });
  const webgpu = manifests[0];
  assert.throws(() => registerManifestBackend(other, { ...webgpu, backendId: 'ext.other', caps: undefined }, createRenderBackend({ id: 'beiming-webgpu' })), (e) => e instanceof CoreError && e.path === '/backend/id');
  assert.throws(() => registerManifestBackend(other, { ...webgpu, isolation: 'subprocess' }, createRenderBackend({ id: 'beiming-webgpu' })), (e) => e.code === 'CAPABILITY_UNSUPPORTED' && /subprocess/.test(e.message));
  assert.throws(() => assertLoadablePlugin({ kind: 'audio-provider' }), (e) => e.code === 'CAPABILITY_UNSUPPORTED' && /audio-provider/.test(e.message));
  assert.equal(other.list().length, 0);
});
