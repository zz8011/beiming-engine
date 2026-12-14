// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEVICE_REQUEST_TIMEOUT_MS,
  compareHostFrames,
  createFrameClock,
  createHost,
  createYuvPacker,
  installEngineEmptyDrawGuard,
  installTextureNodeNullGuard,
  linearRgbaToUint8,
  probeOffscreenGpu,
  releaseDevice,
  requestDeviceWithTimeout,
  rgbaToYuv420pCpu,
} from './host.mjs';

test('E4-1 防护 1: installEngineEmptyDrawGuard 丢弃 0 顶点与 drawRange.count===0 绘制并幂等', () => {
  const executed = [];
  let renderObjFn = null;
  const renderer = {
    backend: {
      draw(renderObject) {
        executed.push(renderObject.id);
      },
    },
    setRenderObjectFunction(fn) {
      renderObjFn = fn;
    },
  };

  const guard1 = installEngineEmptyDrawGuard(renderer);
  const guard2 = installEngineEmptyDrawGuard(renderer);
  assert.equal(guard1, guard2, '重复安装必须幂等');

  renderer.backend.draw({ id: 'zero-verts', geometry: { attributes: { position: { count: 0 } }, drawRange: { count: Infinity } } });
  renderer.backend.draw({ id: 'zero-range', geometry: { attributes: { position: { count: 36 } }, drawRange: { count: 0 } } });
  renderer.backend.draw({ id: 'valid', geometry: { attributes: { position: { count: 36 } }, drawRange: { count: 36 } } });

  assert.deepEqual(executed, ['valid']);
  assert.equal(guard1.droppedCount(), 2);

  const passed = [];
  renderer.setRenderObjectFunction((obj) => passed.push(obj.id));
  renderObjFn({ id: 'empty' }, null, null, { attributes: { position: { count: 0 } } });
  renderObjFn({ id: 'ok' }, null, null, { attributes: { position: { count: 3 }, drawRange: { count: 3 } } });
  assert.deepEqual(passed, ['ok']);
  assert.equal(guard1.droppedCount(), 3);
});

test('E4-1 防护 2: installTextureNodeNullGuard 兜底 1x1 黑色 DataTexture 且幂等', () => {
  class FakeDataTexture {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
      this.needsUpdate = false;
    }
  }
  class FakeTextureNode {
    constructor(value) {
      this.value = value;
      this.updatedWith = null;
    }
    update() {
      this.updatedWith = this.value;
    }
  }
  const fakeThree = { DataTexture: FakeDataTexture, TextureNode: FakeTextureNode };
  const h1 = installTextureNodeNullGuard(fakeThree);
  const h2 = installTextureNodeNullGuard(fakeThree);
  assert.equal(h1, h2);
  assert.equal(h1.patched, true);

  const nullNode = new FakeTextureNode(null);
  nullNode.update();
  assert.ok(nullNode.updatedWith instanceof FakeDataTexture);
  assert.equal(nullNode.updatedWith.width, 1);
  assert.equal(nullNode.updatedWith.height, 1);
  assert.deepEqual([...nullNode.updatedWith.data], [0, 0, 0, 255]);
  assert.equal(h1.fallbackCount(), 1);

  const validTex = new FakeDataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
  const okNode = new FakeTextureNode(validTex);
  okNode.update();
  assert.equal(okNode.updatedWith, validTex);
  assert.equal(h1.fallbackCount(), 1);
});

test('E4-1 防护 3: requestDeviceWithTimeout 超时与中止均抛 ENV_BACKEND_UNAVAILABLE 并强制销毁晚到设备', async () => {
  assert.equal(DEVICE_REQUEST_TIMEOUT_MS, 15_000);

  let destroyedLate = 0;
  let resolveLate;
  const slowAdapter = {
    requestDevice() {
      return new Promise((resolve) => {
        resolveLate = resolve;
      });
    },
  };

  await assert.rejects(
    () => requestDeviceWithTimeout(slowAdapter, {}, { timeoutMs: 20 }),
    (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3 && err.httpStatus === 503,
  );
  // 模拟超时后底层驱动晚到返回设备，必须立即强制 destroy 防显存泄漏
  resolveLate({ destroy() { destroyedLate++; } });
  await delay(10);
  assert.equal(destroyedLate, 1, '超时后晚到的 GPUDevice 必须被立即销毁');

  // AbortSignal 中止同样拒绝并销毁晚到设备
  let destroyedAborted = 0;
  let resolveAbort;
  const abortAdapter = {
    requestDevice() {
      return new Promise((resolve) => { resolveAbort = resolve; });
    },
  };
  const ac = new AbortController();
  const pending = requestDeviceWithTimeout(abortAdapter, {}, { timeoutMs: 5000, signal: ac.signal });
  ac.abort('cancelled');
  await assert.rejects(() => pending, (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3);
  resolveAbort({ destroy() { destroyedAborted++; } });
  await delay(10);
  assert.equal(destroyedAborted, 1);

  // releaseDevice 容忍销毁异常与空值
  assert.equal(releaseDevice(null), false);
  assert.equal(releaseDevice({ destroy() { throw new Error('already-destroyed'); } }), false);
});

test('createHost: 缺 WebGPU Fail-Closed，初始化失败或画幅超限时强制释放自有 GPUDevice', async () => {
  await assert.rejects(
    () => createHost({ width: 32, height: 32, probe: async () => ({ available: false, reason: 'missing-dawn' }) }),
    (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3,
  );

  // 画幅超过 maxTextureDimension2D 时立即释放刚申请的 device
  let destroyed = 0;
  const fakeDevice = {
    limits: { maxTextureDimension2D: 64 },
    destroy() { destroyed++; },
    addEventListener() {},
    removeEventListener() {},
  };
  const fakeGpu = {
    THREE: { TextureNode: null },
    TSL: {},
    adapter: { features: new Set(), async requestDevice() { return fakeDevice; } },
  };
  await assert.rejects(
    () => createHost({ gpu: fakeGpu, width: 128, height: 32 }),
    (err) => err.code === 'INVALID_VALUE',
  );
  assert.equal(destroyed, 1);

  // renderer.init() 失败时释放 renderer 与自有 device
  let initFailDeviceDestroyed = 0;
  let rendererDisposed = 0;
  const fakeGpuInitFail = {
    THREE: {
      TextureNode: null,
      WebGPURenderer: class {
        async init() { throw new Error('boom-init'); }
        async dispose() { rendererDisposed++; }
      },
    },
    TSL: {},
    adapter: {
      features: new Set(),
      async requestDevice() {
        return { limits: { maxTextureDimension2D: 1024 }, destroy() { initFailDeviceDestroyed++; } };
      },
    },
  };
  await assert.rejects(() => createHost({ gpu: fakeGpuInitFail, width: 32, height: 32 }), /boom-init/);
  assert.equal(rendererDisposed, 1);
  assert.equal(initFailDeviceDestroyed, 1);
});

test('createFrameClock / compareHostFrames / linearRgbaToUint8 纯函数回归', () => {
  const clock = createFrameClock();
  const seen = [];
  const id = clock.self.requestAnimationFrame((t) => seen.push(t));
  clock.self.cancelAnimationFrame(id);
  clock.tick(100);
  assert.deepEqual(seen, []);
  clock.self.requestAnimationFrame((t) => seen.push(t));
  clock.tick(250);
  assert.deepEqual(seen, [250]);
  assert.equal(clock.now(), 250);

  const a = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]);
  const b = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255]);
  assert.equal(compareHostFrames(a, b, { width: 2, height: 1 }).psnrDb, Infinity);
  assert.deepEqual([...linearRgbaToUint8(new Float32Array([-1, 0, 0.5, 2]))], [0, 0, 128, 255]);
});

test('实跑：Node + Dawn 真实离屏宿主创建、渲染与 LIFO 清理', async (t) => {
  const probed = await probeOffscreenGpu();
  if (!probed.available) {
    t.skip(`Dawn WebGPU 不可用：${probed.reason}`);
    return;
  }
  const host = await createHost({ gpu: probed, width: 32, height: 32, fps: 24 });
  try {
    const work = await host.load({
      build({ THREE, renderer, width, height }) {
        const scene = new THREE.Scene();
        scene.background = new THREE.Color(0x224466);
        const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
        camera.position.set(0, 0, 3);
        // 放入一个 0 顶点网格检验空绘防护不崩溃
        const emptyGeo = new THREE.BufferGeometry();
        emptyGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
        const emptyMesh = new THREE.Mesh(emptyGeo, new THREE.MeshBasicMaterial());
        const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
        scene.add(emptyMesh, box);
        return {
          render(f) {
            box.rotation.y = f * 0.2;
            renderer.render(scene, camera);
          },
          dispose() {
            emptyGeo.dispose();
            emptyMesh.material.dispose();
            box.geometry.dispose();
            box.material.dispose();
          },
        };
      },
    });
    const px = await host.renderFrame(work, 0);
    assert.equal(px.length, 32 * 32 * 4);
    assert.equal(host.isFaulted(), false);

    // YUV420p GPU 打包（renderFrameYuv 与 stepFrame + readFrame('yuv420p')）必须与 CPU 参考实现逐字节一致
    const expectedYuv = rgbaToYuv420pCpu(px, 32, 32);
    const yuvDirect = await host.renderFrameYuv(work, 0);
    assert.equal(yuvDirect.length, 32 * 32 * 1.5);
    assert.deepEqual(yuvDirect, expectedYuv, 'renderFrameYuv 须与 rgbaToYuv420pCpu 逐字节一致');

    host.stepFrame(work, 0);
    const yuvRead = await host.readFrame(work, 'yuv420p');
    assert.deepEqual(yuvRead, expectedYuv, 'stepFrame + readFrame(yuv420p) 须与 rgbaToYuv420pCpu 逐字节一致');
  } finally {
    await host.dispose();
  }
});

test('YUV420p 纯函数校验：中性灰 Cb=Cr=128、有限范围钳制与非法宽高/长度拒绝', () => {
  // 任意灰度中性色（R=G=B）在 16 位定点系数下严格满足 Cb=Cr=128
  const w = 16, h = 16;
  const gray = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = i & 0xff;
    gray[i * 4] = v; gray[i * 4 + 1] = v; gray[i * 4 + 2] = v; gray[i * 4 + 3] = 255;
  }
  const yuv = rgbaToYuv420pCpu(gray, w, h);
  assert.equal(yuv.length, w * h * 1.5);
  for (let i = 0; i < w * h; i++) {
    assert.ok(yuv[i] >= 16 && yuv[i] <= 235, `Y[${i}]=${yuv[i]} 超出 [16,235]`);
  }
  for (let i = w * h; i < yuv.length; i++) {
    assert.equal(yuv[i], 128, `中性灰的色度字节 [${i}] 必须恒为 128`);
  }

  assert.throws(() => rgbaToYuv420pCpu(new Uint8Array(3 * 2 * 4), 3, 2), RangeError);
  assert.throws(() => rgbaToYuv420pCpu(new Uint8Array(2 * 3 * 4), 2, 3), RangeError);
  assert.throws(() => rgbaToYuv420pCpu(new Uint8Array(4), 4, 4), RangeError);
  assert.throws(() => createYuvPacker({ device: {}, width: 5, height: 4 }), RangeError);
});

test('createHost.load：字符串路径透传 cacheBust、支持 gpu.loadModule 回退并挂载 work.__module，且校验 readFrame 格式', async () => {
  const calls = [];
  const fakeDevice = {
    limits: { maxTextureDimension2D: 2048 },
    addEventListener() {},
    removeEventListener() {},
    destroy() {},
  };
  const makeFakeThree = () => ({
    SRGBColorSpace: 'srgb',
    TextureNode: null,
    RenderTarget: class { constructor(w, h) { this.width = w; this.height = h; this.texture = {}; } dispose() {} },
    RenderPipeline: class { dispose() {} },
    WebGPURenderer: class {
      constructor() { this.backend = { isWebGPUBackend: true, device: fakeDevice, get: () => null }; }
      async init() {}
      setSize() {}
      setRenderTarget() {}
      async readRenderTargetPixelsAsync(_rt, _x, _y, w, h) { return new Uint8Array(w * h * 4); }
      async dispose() {}
    },
  });

  // 1) 未提供 loadModule 且 gpu 未带 loadModule 时拒绝字符串路径
  const hostNoLoader = await createHost({
    gpu: { THREE: makeFakeThree(), TSL: {}, adapter: { features: new Set(), async requestDevice() { return fakeDevice; } } },
    width: 16, height: 16,
  });
  try {
    await assert.rejects(() => hostNoLoader.load('/tmp/work.mjs'), (err) => err.code === 'INVALID_VALUE');
  } finally {
    await hostNoLoader.dispose();
  }

  // 2) 通过 gpu.loadModule 装载字符串路径并透传 { cacheBust }，同时挂上不可枚举的 work.__module
  const loadedMod = {
    DUR: 4.5,
    build() { return { render() {} }; },
  };
  const hostViaGpu = await createHost({
    gpu: {
      THREE: makeFakeThree(),
      TSL: {},
      adapter: { features: new Set(), async requestDevice() { return fakeDevice; } },
      async loadModule(file, opts) { calls.push({ from: 'gpu', file, opts }); return loadedMod; },
    },
    width: 16, height: 16,
  });
  try {
    const work = await hostViaGpu.load('/tmp/demo.mjs', { cacheBust: 'sig123' });
    assert.deepEqual(calls, [{ from: 'gpu', file: '/tmp/demo.mjs', opts: { cacheBust: 'sig123' } }]);
    assert.equal(work.__module, loadedMod);
    assert.equal(work.__module.DUR, 4.5);
    assert.equal(Object.keys(work).includes('__module'), false, '__module 应保持不可枚举');

    // readFrame 非法格式抛 INVALID_VALUE
    assert.throws(() => hostViaGpu.readFrame(work, 'rgb24'), (err) => err.code === 'INVALID_VALUE');
    // readFrame('rgba') 走回退读回路径正常返回
    const rgba = await hostViaGpu.readFrame(work, 'rgba');
    assert.equal(rgba.length, 16 * 16 * 4);
  } finally {
    await hostViaGpu.dispose();
  }

  // 3) 显式 loadModule 优先于 gpu.loadModule
  const explicitCalls = [];
  const hostExplicit = await createHost({
    gpu: {
      THREE: makeFakeThree(),
      TSL: {},
      adapter: { features: new Set(), async requestDevice() { return fakeDevice; } },
      async loadModule() { throw new Error('should-not-use-gpu-loader'); },
    },
    loadModule: async (file, opts) => { explicitCalls.push({ file, opts }); return loadedMod; },
    width: 16, height: 16,
  });
  try {
    const work = await hostExplicit.load('/tmp/explicit.mjs', { cacheBust: 'v2' });
    assert.deepEqual(explicitCalls, [{ file: '/tmp/explicit.mjs', opts: { cacheBust: 'v2' } }]);
    assert.equal(work.__module, loadedMod);
  } finally {
    await hostExplicit.dispose();
  }
});

test('新宿主三道默认防护端到端定住：缺 position 属性几何体丢弃、空纹理兜底黑图、15 秒申请显卡超时', async () => {
  // 1) 防护 1：createHost 自动安装空绘防护，彻底缺少 position 属性的几何体（非仅 count===0）也被丢弃，不进入底层 draw
  const drawn = [];
  class FakeDataTexture {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; this.needsUpdate = false; }
  }
  class FakeTextureNode {
    constructor(value) { this.value = value; this.seen = null; }
    update() { this.seen = this.value; }
  }
  const fakeDevice = {
    limits: { maxTextureDimension2D: 2048 },
    addEventListener() {},
    removeEventListener() {},
    destroy() {},
  };
  const fakeThree = {
    SRGBColorSpace: 'srgb',
    DataTexture: FakeDataTexture,
    TextureNode: FakeTextureNode,
    RenderTarget: class { constructor(w, h) { this.width = w; this.height = h; this.texture = {}; } dispose() {} },
    RenderPipeline: class { dispose() {} },
    WebGPURenderer: class {
      constructor() {
        this.backend = {
          isWebGPUBackend: true,
          device: fakeDevice,
          get: () => null,
          draw(renderObject) { drawn.push(renderObject.id); },
        };
      }
      async init() {}
      setSize() {}
      setRenderTarget() {}
      async dispose() {}
    },
  };
  const host = await createHost({
    gpu: { THREE: fakeThree, TSL: {}, adapter: { features: new Set(), async requestDevice() { return fakeDevice; } } },
    width: 16, height: 16,
  });
  try {
    // 缺 position 属性的几何体、null 几何体应被丢弃；正常含顶点的几何体正常绘制
    host.renderer.backend.draw({ id: 'no-position-attr', geometry: { attributes: {} } });
    host.renderer.backend.draw({ id: 'no-attributes', geometry: {} });
    host.renderer.backend.draw({ id: 'has-position', geometry: { attributes: { position: { count: 3 } } } });
    assert.deepEqual(drawn, ['has-position'], '缺少 position 属性的空几何体必须被静默丢弃');

    // 2) 防护 2：createHost 自动安装空纹理补丁，TextureNode.value 为 null 时兜底 1x1 黑色 DataTexture
    const node = new FakeTextureNode(null);
    node.update();
    assert.ok(node.seen instanceof FakeDataTexture);
    assert.deepEqual([node.seen.width, node.seen.height, ...node.seen.data], [1, 1, 0, 0, 0, 255]);
  } finally {
    await host.dispose();
  }

  // 3) 防护 3：createHost 默认使用 15 秒（DEVICE_REQUEST_TIMEOUT_MS）超时保护，适配器挂死时抛 ENV_BACKEND_UNAVAILABLE 并销毁晚到设备
  assert.equal(DEVICE_REQUEST_TIMEOUT_MS, 15_000);
  let lateDestroyed = 0;
  let resolveLate;
  const hangingGpu = {
    THREE: fakeThree,
    TSL: {},
    adapter: {
      features: new Set(),
      requestDevice() { return new Promise((resolve) => { resolveLate = resolve; }); },
    },
  };
  await assert.rejects(
    () => createHost({ gpu: hangingGpu, width: 16, height: 16, timeoutMs: 20 }),
    (err) => err.code === 'ENV_BACKEND_UNAVAILABLE' && err.exitCode === 3,
  );
  resolveLate({ destroy() { lateDestroyed++; } });
  await delay(10);
  assert.equal(lateDestroyed, 1, '超时后晚到 GPUDevice 必须被自动销毁');
});
