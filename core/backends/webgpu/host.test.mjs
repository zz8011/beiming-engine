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
  installEngineEmptyDrawGuard,
  installTextureNodeNullGuard,
  linearRgbaToUint8,
  probeOffscreenGpu,
  releaseDevice,
  requestDeviceWithTimeout,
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
  } finally {
    await host.dispose();
  }
});
