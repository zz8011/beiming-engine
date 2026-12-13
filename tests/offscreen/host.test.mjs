// 离屏出片 · 出片宿主与流水线读回（core/backends/webgpu/host.mjs + engine/offscreen/{load,frames}.mjs）：真的在 Node + Dawn 里渲演示作品 fixtures/demo-ink.mjs。
// 没装可选依赖 webgpu 或拿不到 GPU 适配器时整组跳过，跳过原因写在用例名后面。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadGpu, loadWorkModule, toOffscreenCliError } from '../../engine/offscreen/load.mjs';
import { createHost } from '../../core/backends/webgpu/host.mjs';
import { renderFrames } from '../../engine/offscreen/frames.mjs';

const W = 320, H = 180, WORK = fileURLToPath(new URL('./fixtures/demo-ink.mjs', import.meta.url));
const sha = b => createHash('sha256').update(b).digest('hex').slice(0, 16);
let gpu = null, why = null;
before(async () => {
  try { gpu = await loadGpu(); (await createHost({ gpu, width: 64, height: 64 })).dispose(); }
  catch (e) { if (!e.code?.startsWith('env.') && !e.code?.startsWith('ENV_')) throw e; why = String(e.message).split('\n')[0]; }
});
const skipped = () => `离屏出片不可用：${why}`;
const fresh = async () => { const host = await createHost({ gpu, width: W, height: H }); return { host, work: await host.load(WORK) }; };

test('同一帧渲两次逐字节相同；尺寸是 RGBA8', async t => {
  if (why) return t.skip(skipped());
  const { host, work } = await fresh();
  const a = Buffer.from(await host.renderFrame(work, 7)), b = Buffer.from(await host.renderFrame(work, 7));
  assert.equal(a.length, W * H * 4);
  assert.ok(a.equals(b));
  host.dispose();
});

test('随机访问：只渲第 30 帧 = 从第 0 帧顺序渲到 30 的第 30 帧', async t => {
  if (why) return t.skip(skipped());
  const one = await fresh(), seq = await fresh();
  const direct = Buffer.from(await one.host.renderFrame(one.work, 30));
  let last;
  for (let f = 0; f <= 30; f++) last = Buffer.from(await seq.host.renderFrame(seq.work, f));
  assert.ok(direct.equals(last));
  one.host.dispose(); seq.host.dispose();
});

test('流水线读回：在途 1 帧与 3 帧，输出逐字节相同，且各帧互不相同', async t => {
  if (why) return t.skip(skipped());
  const run = async inflight => {
    const { host, work } = await fresh(), h = [];
    await renderFrames({ host, work, from: 0, to: 12, inflight, onFrame: (f, px) => { h[f] = sha(px); } });
    host.dispose();
    return h;
  };
  const a = await run(1), b = await run(3);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, 12);   // 作品在转、纸纹一拍二沸腾：12 帧互不相同
});

test('renderFrames 按帧号顺序回调，onFrame 返回的 Promise 会被等待', async t => {
  if (why) return t.skip(skipped());
  const { host, work } = await fresh(), order = [];
  let busy = false;
  await renderFrames({ host, work, from: 2, to: 8, inflight: 3, onFrame: async f => {
    assert.equal(busy, false, '上一帧的 onFrame 还没结束就调了下一帧');
    busy = true; await new Promise(r => setTimeout(r, 5)); order.push(f); busy = false;
  } });
  assert.deepEqual(order, [2, 3, 4, 5, 6, 7]);
  host.dispose();
});

test('超出实际设备纹理尺寸上限：报 INVALID_VALUE（CLI 映射为 usage.bad-value），不生成黑帧', async t => {
  if (why) return t.skip(skipped());
  const h = await createHost({ gpu, width: 64, height: 64 });
  try {
    await assert.rejects(
      createHost({ gpu, width: h.device.limits.maxTextureDimension2D + 2, height: 16, device: h.device }),
      e => e.code === 'INVALID_VALUE' && e.exitCode === 2 && toOffscreenCliError(e).code === 'usage.bad-value',
    );
  } finally { h.dispose(); }
});

test('共用 GPUDevice 的错误必须被两个宿主捕获，不能返回黑帧并成功', async t => {
  if (why) return t.skip(skipped());
  const a = await fresh();
  const b = await createHost({ gpu, width: W, height: H, device: a.host.device });
  const bw = await b.load(WORK);
  try {
    const ev = new Event('uncapturederror');
    Object.defineProperty(ev, 'error', { value: new Error('injected GPU error') });
    a.host.device.dispatchEvent(ev);
    await assert.rejects(async () => a.host.renderFrame(a.work, 0), e => e.code === 'INTERNAL_BUG' && e.path === '/gpu' && toOffscreenCliError(e).code === 'failure.gpu');
    await assert.rejects(async () => b.renderFrame(bw, 0), e => e.code === 'INTERNAL_BUG' && e.path === '/gpu' && toOffscreenCliError(e).code === 'failure.gpu');
  } finally { b.dispose(); a.host.dispose(); }
});

test('renderFrames：inflight 不是 ≥ 1 的数抛 RangeError（不需要 GPU）', async () => {
  await assert.rejects(renderFrames({ host: null, work: null, from: 0, to: 1, inflight: 0, onFrame() {} }), RangeError);
});

test('createHost：初始化完成或失败后还原 globalThis.self；recordFault 容忍空 info；dispose 单个资源抛错不跳过其余清理', async () => {
  const events = [];
  const makeMockDevice = () => {
    const listeners = new Map();
    return {
      limits: { maxTextureDimension2D: 8192 },
      addEventListener(type, fn) { listeners.set(type, fn); events.push(`add:${type}`); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); events.push(`rm:${type}`); },
      emit(type, ev) { listeners.get(type)?.(ev); },
      destroy() { events.push('device.destroy'); },
    };
  };
  const makeMockGpu = ({ initFail = false, rendererDisposes = [] } = {}) => ({
    THREE: {
      SRGBColorSpace: 'srgb',
      WebGPURenderer: class MockWebGPURenderer {
        constructor({ device }) { this.backend = { isWebGPUBackend: true, device }; }
        async init() { if (initFail) throw new Error('init boom'); }
        setSize() {}
        dispose() { rendererDisposes.push('renderer.dispose'); events.push('renderer.dispose'); }
      },
      RenderTarget: class MockRenderTarget {
        dispose() { events.push('target.dispose'); }
      },
      RenderPipeline: class MockRenderPipeline {
        dispose() { events.push('pipeline.dispose'); }
      },
    },
    TSL: {},
  });

  const hadSelf = Object.prototype.hasOwnProperty.call(globalThis, 'self');
  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const sentinel = { marker: 'original-self' };
  globalThis.self = sentinel;
  try {
    // 1. 成功初始化后必须还原 globalThis.self
    const dev1 = makeMockDevice();
    const host1 = await createHost({ gpu: makeMockGpu(), width: 32, height: 32, device: dev1, loadModule: loadWorkModule });
    assert.equal(globalThis.self, sentinel, 'createHost 成功后必须还原 globalThis.self');

    // 2. recordFault 收到空 info 不抛 TypeError
    assert.doesNotThrow(() => dev1.emit('uncapturederror', { error: null }));
    assert.equal(host1.isFaulted(), true);

    // 3. pipeline 与 work 同时注册，work.dispose 抛错时仍须完成其余清理
    host1.pipeline({});
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-host-dispose-'));
    const workFile = path.join(tmpDir, 'bad-dispose.mjs');
    fs.writeFileSync(workFile, 'export function build() { return { render() {}, dispose() { throw new Error("work dispose boom"); } }; }\n');
    try {
      await host1.load(workFile);
      events.length = 0;
      await assert.rejects(() => host1.dispose(), /work dispose boom/);
      assert.ok(events.includes('pipeline.dispose'), '应继续释放 pipeline');
      assert.ok(events.includes('rm:uncapturederror'), '应继续移除 GPU 错误监听');
      assert.ok(events.includes('target.dispose'), '应继续释放 RenderTarget');
      assert.ok(events.includes('renderer.dispose'), '应继续释放 renderer');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. 初始化失败时同样必须还原 globalThis.self
    const dev2 = makeMockDevice();
    await assert.rejects(() => createHost({ gpu: makeMockGpu({ initFail: true }), width: 32, height: 32, device: dev2 }), /init boom/);
    assert.equal(globalThis.self, sentinel, 'createHost 初始化失败后必须还原 globalThis.self');
  } finally {
    if (hadSelf && prevSelfDesc) Object.defineProperty(globalThis, 'self', prevSelfDesc);
    else delete globalThis.self;
  }
});

test('createHost：renderer.dispose() 返回异步拒绝 Promise 时等待其落定后再销毁自有设备并抛出拒绝', async () => {
  const events = [];
  let rejectRendererDispose;
  const ownDevice = {
    limits: { maxTextureDimension2D: 8192 },
    addEventListener(type) { events.push(`add:${type}`); },
    removeEventListener(type) { events.push(`rm:${type}`); },
    destroy() { events.push('ownDevice.destroy'); },
  };
  const mockGpu = {
    THREE: {
      SRGBColorSpace: 'srgb',
      WebGPURenderer: class {
        constructor({ device }) { this.backend = { isWebGPUBackend: true, device }; }
        async init() {}
        setSize() {}
        dispose() {
          events.push('renderer.dispose:start');
          return new Promise((_res, rej) => { rejectRendererDispose = rej; });
        }
      },
      RenderTarget: class { dispose() { events.push('target.dispose'); } },
      RenderPipeline: class { dispose() { events.push('pipeline.dispose'); } },
    },
    TSL: {},
  };

  const hadNav = Object.prototype.hasOwnProperty.call(globalThis, 'navigator');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      gpu: {
        async requestAdapter() {
          return { features: new Set(), async requestDevice() { return ownDevice; } };
        },
      },
    },
    configurable: true,
  });
  try {
    const host = await createHost({ gpu: mockGpu, width: 32, height: 32 });
    host.pipeline({});
    events.length = 0;

    const disposePromise = host.dispose();
    // renderer.dispose() 尚未落定时，绝不可提前销毁自有设备（等异步清理队列推进到 renderer.dispose()）
    await new Promise(r => setImmediate(r));
    assert.ok(events.includes('renderer.dispose:start'), '应已发起 renderer.dispose()');
    assert.equal(events.includes('ownDevice.destroy'), false, 'renderer.dispose() 落定前不得提前调用 ownDevice.destroy()');

    events.push('renderer.dispose:reject');
    rejectRendererDispose(new Error('async renderer dispose boom'));

    assert.ok(disposePromise && typeof disposePromise.then === 'function', 'host.dispose() 应返回 Promise 以传播异步清理结果');
    await assert.rejects(() => disposePromise, /async renderer dispose boom/);
    assert.deepEqual(events, [
      'pipeline.dispose',
      'target.dispose',
      'rm:uncapturederror',
      'renderer.dispose:start',
      'renderer.dispose:reject',
      'ownDevice.destroy',
    ]);
  } finally {
    if (hadNav && prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete globalThis.navigator;
  }
});
