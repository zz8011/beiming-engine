import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWebGpuRenderBackend, isCompiledShotPlan, parseFpsNumber } from './webgpu/backend.mjs';
import { createAuxPass } from './webgpu/aov.mjs';
import * as THREE from 'three-webgpu/webgpu';
export const BEIMING_TEST_SERIAL = '验证挂起读回响应 AbortSignal 的墙钟上界，需独占串行避免并发抖动';

test('辅助层材质替换中途抛错后已替换的网格恢复原材质', async () => {
  const scene = new THREE.Scene();
  const first = new THREE.Mesh(), second = new THREE.Mesh();
  const material = first.material;
  const failure = new Error('unavailable material');
  Object.defineProperty(second.material, 'side', { get() { throw failure; } });
  scene.add(first, second);
  const pass = createAuxPass(THREE, THREE.TSL, { scene, entities: {} }, { entities: [] });
  const renderer = { getClearColor: () => new THREE.Color(), getClearAlpha: () => 1, setClearColor() {} };
  try {
    await assert.rejects(pass.draw(renderer, {}, [1, 1], 0), (error) => error === failure);
    assert.equal(first.material, material);
  } finally { pass.dispose(); }
});

test('RenderBackend 把宿主结果收成零 Base64 的 FramePacket，并透传 AOV 与 sceneQuery', async () => {
  const calls = [];
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async (frame, opts, want) => {
          calls.push({ frame, opts, want });
          return {
            width: 1,
            height: 1,
            colorF32: new Float32Array([0, 0.5, 1, 1]),
            layers: { depth: { data: new Float32Array([2]) } },
            meta: { frame: 7, entities: [{ name: 'box' }], texts: [], stats: { luma: { p50: 0.5 } } },
          };
        },
        query: async (frame, query) => ({ kind: query.kind, frame }),
        close: async () => calls.push('close'),
      }),
      close: async () => calls.push('host-close'),
    }),
  });
  assert.equal(backend.id, 'webgpu');
  assert.equal(backend.deviceClass, 'gpu');
  assert.deepEqual(backend.capabilities, { aov: ['depth', 'normal', 'objectId'], sceneQuery: ['bbox3d', 'anchor', 'belowGround'] });

  const session = await backend.open({ input: { shot: {} }, env: {} });
  const packet = await session.renderFrame(2, { aov: ['depth'] });
  assert.equal(packet.frame, 7);
  assert.equal(packet.format, 'rgba16f');
  assert.deepEqual([...packet.pixels], [0x0000, 0x3800, 0x3c00, 0x3c00]);
  assert.deepEqual([...packet.aux.get('depth')], [2]);
  assert.deepEqual(calls[0].want, ['color', 'meta', 'depth']);
  assert.deepEqual(await session.queryScene(2, { kind: 'bbox3d' }), { kind: 'bbox3d', frame: 2 });
  await session.close();
  assert.deepEqual(calls.slice(-2), ['close', 'host-close']);
  await assert.rejects(() => session.renderFrame(2), /已经关闭/);
  await assert.rejects(() => session.inspectFrame(2), /已经关闭/);
  await assert.rejects(() => session.queryScene(2, { kind: 'bbox3d' }), /已经关闭/);
});

test('RenderBackend 拒绝未知 AOV 与缺 input/env 的 shotPlan', async () => {
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({ open: async () => ({ render: async () => ({}), close: async () => {} }), close: async () => {} }),
  });
  await assert.rejects(() => backend.open({ input: {} }), /input 与 env/);
  const session = await backend.open({ input: {}, env: {} });
  await assert.rejects(() => session.renderFrame(0, { aov: ['motion'] }), /aov 只能是/);
});

test('host.open 抛错时恰好关闭宿主一次并保留原始错误', async () => {
  let closeCalls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => { throw new Error('open boom'); },
      close: async () => { closeCalls++; },
    }),
  });
  await assert.rejects(() => backend.open({ input: {}, env: {} }), /open boom/);
  assert.equal(closeCalls, 1);
});

test('session.close 抛错时仍在 finally 路径恰好关闭宿主一次', async () => {
  let closeCalls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({ close: async () => { throw new Error('session close boom'); } }),
      close: async () => { closeCalls++; },
    }),
  });
  const session = await backend.open({ input: {}, env: {} });
  await assert.rejects(() => session.close(), /session close boom/);
  await session.close().catch(() => {});
  assert.equal(closeCalls, 1);
});

test('挂起的读回在 abort 后立即退出并触发清理，迟到的失败已被接收', async () => {
  const controller = new AbortController(), read = Promise.withResolvers(), close = Promise.withResolvers();
  let closing = false;
  const backend = createWebGpuRenderBackend({ openHost: async () => ({
    open: async () => ({ render: () => read.promise, close: () => { closing = true; return close.promise; } }),
    close: async () => {},
  }) });
  const session = await backend.open({ input: {}, env: { signal: controller.signal } });
  const rendered = session.renderFrame(0);
  await Promise.resolve();
  const began = performance.now();
  controller.abort(new Error('stop readback'));
  await assert.rejects(rendered, /stop readback/);
  assert.ok(performance.now() - began < 50);
  assert.equal(closing, true);
  read.reject(new Error('late GPU error'));
  close.resolve();
  await session.close();
});

test('inspectFrame 与 queryScene 尊重中止信号且不调用已中止的宿主', async () => {
  const controller = new AbortController();
  let calls = 0;
  const backend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async () => { calls++; return { meta: {} }; },
        query: async () => { calls++; return {}; },
        close: async () => {},
      }),
      close: async () => {},
    }),
  });
  const session = await backend.open({ input: {}, env: {} }, controller.signal);
  controller.abort(new Error('stop requested'));
  await assert.rejects(() => session.inspectFrame(0), /stop requested/);
  await assert.rejects(() => session.queryScene(0, { kind: 'bbox3d' }), /stop requested/);
  assert.equal(calls, 0);
});

for (const stage of ['host', 'session', 'renderFrame', 'inspectFrame', 'queryScene']) {
  test(`异步 ${stage} 期间取消，丢弃结果并释放已获得的资源`, async () => {
    const controller = new AbortController(), reason = new Error('cancelled in flight');
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const closed = [];
    async function pause(at, value) {
      if (at === stage) {
        entered.resolve();
        await finish.promise;
      }
      return value;
    }
    const backend = createWebGpuRenderBackend({
      openHost: ({ signal }) => {
        assert.equal(signal, controller.signal);
        return pause('host', {
          close: () => closed.push('host'),
          open: (_input, env) => {
            assert.equal(env.signal, signal);
            return pause('session', {
              close: () => closed.push('session'),
              render: (_frame, _opts, want) => pause(want.includes('color') ? 'renderFrame' : 'inspectFrame', {}),
              query: () => pause('queryScene', {}),
            });
          },
        });
      },
    });
    const opening = backend.open({ input: {}, env: { signal: controller.signal } });
    const operation = ['host', 'session'].includes(stage) ? opening : (await opening)[stage](0);
    await entered.promise;
    controller.abort(reason);
    finish.resolve();
    await assert.rejects(operation, (error) => error === reason);
    assert.deepEqual(closed, stage === 'host' ? ['host'] : ['session', 'host']);
  });
}

test('EXP-PR26-P2-1 构造参数校验、parseFpsNumber 与 isCompiledShotPlan 边界校验', async () => {
  assert.throws(() => createWebGpuRenderBackend(), TypeError);
  assert.throws(() => createWebGpuRenderBackend({}), TypeError);
  assert.throws(() => createWebGpuRenderBackend({ openHost: 'bad', openOffscreenHost: async () => ({}) }), TypeError);
  assert.throws(() => createWebGpuRenderBackend({ openHost: async () => ({}), openOffscreenHost: 123 }), TypeError);
  assert.throws(() => createWebGpuRenderBackend({ openOffscreenHost: async () => ({}), resolveModulePath: 'bad' }), TypeError);

  assert.equal(parseFpsNumber(24), 24);
  assert.equal(parseFpsNumber('24/1'), 24);
  assert.ok(Math.abs(parseFpsNumber('30000/1001') - 30000 / 1001) < 1e-12);
  for (const badFps of [0, -24, NaN, Infinity, -Infinity, '0/1', '24/0', '-24/1', '24', 'abc', '', null, undefined, {}]) {
    assert.throws(() => parseFpsNumber(badFps), TypeError, `应拒绝非法 fps: ${String(badFps)}`);
  }

  assert.equal(isCompiledShotPlan({ output: { size: [16, 16], fps: '24/1' }, module: 'm.mjs' }), true);
  for (const bad of [
    null,
    undefined,
    [],
    {},
    { output: { size: [16] }, module: 'm.mjs' },
    { output: { size: [0, 16] }, module: 'm.mjs' },
    { output: { size: [16, -4] }, module: 'm.mjs' },
    { output: { size: [16.5, 16] }, module: 'm.mjs' },
    { output: { size: [16, 16] }, module: '' },
    { output: { size: [16, 16] }, module: '   ' },
  ]) {
    assert.equal(isCompiledShotPlan(bad), false);
  }

  // 仅配置 openOffscreenHost 时拒绝 Legacy { input, env }
  const offscreenOnly = createWebGpuRenderBackend({ openOffscreenHost: async () => ({}) });
  await assert.rejects(() => offscreenOnly.open({ input: {}, env: {} }), TypeError);
});

test('EXP-PR26-P2-1 标准 CompiledShotPlan + openOffscreenHost 产出 rgba8/srgb FramePacket，并验证关闭幂等与拒收', async () => {
  const events = [];
  const rawPixels = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
  const backend = createWebGpuRenderBackend({
    resolveModulePath: (mod, plan) => `/resolved/${plan.id}/${mod}`,
    openOffscreenHost: async ({ width, height, fps, shotPlan, signal }) => {
      events.push({ kind: 'openHost', width, height, fps, shotId: shotPlan.id, hasSignal: signal !== undefined });
      const works = [];
      return {
        async load(modulePath) {
          events.push({ kind: 'load', modulePath });
          const work = {
            tag: 'work-obj',
            dispose: async () => { events.push('work-dispose'); },
          };
          works.push(work);
          return work;
        },
        async renderFrame(work, frame, opts) {
          events.push({ kind: 'renderFrame', workTag: work.tag, frame, opts });
          return rawPixels;
        },
        dispose: async () => {
          for (const w of works) await w.dispose?.();
          events.push('host-dispose');
        },
      };
    },
  });

  const shotPlan = { id: 's0', output: { size: [2, 2], fps: '30000/1001' }, module: 'scene.mjs', colorRef: 'srgb' };
  const session = await backend.open(shotPlan);
  assert.equal(events[0].kind, 'openHost');
  assert.equal(events[0].width, 2);
  assert.equal(events[0].height, 2);
  assert.ok(Math.abs(events[0].fps - 30000 / 1001) < 1e-12);
  assert.deepEqual(events[1], { kind: 'load', modulePath: '/resolved/s0/scene.mjs' });

  const packet = await session.renderFrame(3);
  assert.equal(packet.frame, 3);
  assert.equal(packet.width, 2);
  assert.equal(packet.height, 2);
  assert.equal(packet.colorSpace, 'srgb');
  assert.equal(packet.format, 'rgba8');
  assert.deepEqual([...packet.pixels], [...rawPixels]);
  assert.equal(packet.aux, undefined);

  // Uint8Array 路径请求 AOV 必须 Fail-Closed
  await assert.rejects(() => session.renderFrame(3, { aov: ['depth'] }), /没有交出 depth 辅助层/);
  await assert.rejects(() => session.renderFrame(3, { aov: ['motion'] }), /aov 只能是/);

  // 宿主未实现 inspectFrame / queryScene 时的约定行为
  assert.deepEqual(await session.inspectFrame(3), { frame: 3, width: 2, height: 2, entities: [], texts: [] });
  await assert.rejects(() => session.queryScene(3, { kind: 'bbox3d' }), /不支持 queryScene/);

  // 幂等关闭：work.dispose 与 host.dispose 各恰好一次
  await Promise.all([session.close(), session.close()]);
  await session.close();
  assert.deepEqual(events.slice(-2), ['work-dispose', 'host-dispose']);
  assert.equal(events.filter((e) => e === 'work-dispose').length, 1);
  assert.equal(events.filter((e) => e === 'host-dispose').length, 1);

  // 关闭后全部调用拒收
  await assert.rejects(() => session.renderFrame(4), /已经关闭/);
  await assert.rejects(() => session.inspectFrame(4), /已经关闭/);
  await assert.rejects(() => session.queryScene(4, { kind: 'bbox3d' }), /已经关闭/);
});

test('EXP-PR26-P2-1 离屏宿主结构化 { colorF32, layers, meta } 与自定义 inspectFrame/queryScene/pixels 回包', async () => {
  const backend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { return { dispose() {} }; },
      async renderFrame(_work, frame) {
        if (frame === 0) {
          return {
            width: 1,
            height: 1,
            colorF32: new Float32Array([0, 0.5, 1, 1]),
            layers: { depth: { data: new Float32Array([4.5]) } },
            meta: { frame: 9, entities: [{ name: 'hero' }], texts: [{ text: '北冥' }], stats: { luma: { p50: 0.4 } } },
          };
        }
        return {
          frame,
          width: 1,
          height: 1,
          format: 'gbrpf32le',
          colorSpace: 'linear-rec709',
          pixels: new Float32Array([0.2, 0.3, 0.4]),
          layers: { objectId: new Uint32Array([42]) },
        };
      },
      async inspectFrame(_work, frame) { return { frame, custom: true }; },
      async queryScene(_work, frame, query) { return { frame, kind: query.kind, hit: true }; },
      async dispose() {},
    }),
  });

  const session = await backend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  const p0 = await session.renderFrame(0, { aov: ['depth'] });
  assert.equal(p0.frame, 9);
  assert.equal(p0.format, 'rgba16f');
  assert.equal(p0.colorSpace, 'linear-rec709');
  assert.deepEqual([...p0.pixels], [0x0000, 0x3800, 0x3c00, 0x3c00]);
  assert.deepEqual([...p0.aux.get('depth')], [4.5]);
  assert.deepEqual(p0.telemetry, { entities: [{ name: 'hero' }], texts: [{ text: '北冥' }], luma: { p50: 0.4 } });

  // 缺请求的 AOV 必须 Fail-Closed
  await assert.rejects(() => session.renderFrame(0, { aov: ['normal'] }), /没有交出 normal 辅助层/);

  const p1 = await session.renderFrame(1, { aov: ['objectId'] });
  assert.equal(p1.format, 'gbrpf32le');
  assert.equal(p1.colorSpace, 'linear-rec709');
  assert.deepEqual([...p1.aux.get('objectId')], [42]);
  assert.equal(p1.telemetry, undefined);

  assert.deepEqual(await session.inspectFrame(1), { frame: 1, custom: true });
  assert.deepEqual(await session.queryScene(1, { kind: 'anchor' }), { frame: 1, kind: 'anchor', hit: true });
  await session.close();
});

test('EXP-PR26-P2-1 CompiledShotPlan 路径的非法 fps、load 失败、无效宿主、open 兼容与 abort 单次清理', async () => {
  // 1) 非法 fps 与预先 abort 在调用工厂前即拒收
  let factoryCalls = 0;
  const guarded = createWebGpuRenderBackend({
    openOffscreenHost: async () => { factoryCalls += 1; return {}; },
  });
  await assert.rejects(() => guarded.open({ output: { size: [4, 4], fps: '0/1' }, module: 'm.mjs' }), TypeError);
  await assert.rejects(() => guarded.open({ output: { size: [4, 4], fps: -1 }, module: 'm.mjs' }), TypeError);
  await assert.rejects(() => guarded.open({ output: { size: [4, 4] }, module: 'm.mjs' }), TypeError);
  const preAborted = new AbortController();
  preAborted.abort(new Error('already aborted'));
  await assert.rejects(
    () => guarded.open({ output: { size: [4, 4], fps: '24/1' }, module: 'm.mjs' }, preAborted.signal),
    /already aborted/,
  );
  assert.equal(factoryCalls, 0);

  // 2) host.load 抛错时清理 host 恰好一次并保留原错
  let disposeCount = 0;
  const loadFails = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { throw new Error('load module failed'); },
      async renderFrame() { return new Uint8Array(16); },
      async dispose() { disposeCount += 1; },
    }),
  });
  await assert.rejects(() => loadFails.open({ output: { size: [2, 2], fps: '24/1' }, module: 'bad.mjs' }), /load module failed/);
  assert.equal(disposeCount, 1);

  // 3) host.load 与 host.dispose 双失败抛 AggregateError
  const doubleFails = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { throw new Error('load boom'); },
      async renderFrame() { return new Uint8Array(16); },
      async dispose() { throw new Error('dispose boom'); },
    }),
  });
  await assert.rejects(
    () => doubleFails.open({ output: { size: [2, 2], fps: '24/1' }, module: 'bad.mjs' }),
    (err) => err instanceof AggregateError && err.errors.length === 2,
  );

  // 4) 无效宿主形状：先清理 host 再抛 TypeError
  let badDispose = 0;
  const badHost = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({ dispose() { badDispose += 1; } }),
  });
  await assert.rejects(
    () => badHost.open({ output: { size: [2, 2], fps: '24/1' }, module: 'm.mjs' }),
    (err) => err instanceof TypeError && /load\/renderFrame 或 open/.test(err.message),
  );
  assert.equal(badDispose, 1);

  // 5) 宿主仅实现 open() 时走透传路径并复用生命周期
  const openEvents = [];
  const openCompat = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async open(input, env) {
        openEvents.push({ module: input.module, hasSignal: env.signal !== undefined });
        return {
          render: async (frame) => ({
            width: 1,
            height: 1,
            colorF32: new Float32Array([1, 0, 0, 1]),
            meta: { frame, entities: [], texts: [] },
          }),
          query: async () => ({}),
          close: async () => openEvents.push('session-close'),
        };
      },
      close: async () => openEvents.push('host-close'),
    }),
  });
  const compatSession = await openCompat.open({ output: { size: [1, 1], fps: '24/1' }, module: 'compat.mjs' });
  const compatPkt = await compatSession.renderFrame(2);
  assert.equal(compatPkt.format, 'rgba16f');
  await compatSession.close();
  assert.deepEqual(openEvents, [{ module: 'compat.mjs', hasSignal: false }, 'session-close', 'host-close']);

  // 6) 离屏宿主在 host / load / renderFrame 阶段被 abort 时的资源单次释放
  for (const stage of ['host', 'load', 'renderFrame']) {
    const controller = new AbortController();
    const reason = new Error(`offscreen abort at ${stage}`);
    const entered = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const cleaned = [];
    async function pause(at, value) {
      if (at === stage) {
        entered.resolve();
        await finish.promise;
      }
      return value;
    }
    const works = [];
    const backend = createWebGpuRenderBackend({
      openOffscreenHost: ({ signal }) => {
        assert.equal(signal, controller.signal);
        return pause('host', {
          dispose: () => {
            for (const w of works) w.dispose?.();
            cleaned.push('host');
          },
          load: async () => {
            const work = await pause('load', { dispose: () => { cleaned.push('work'); } });
            works.push(work);
            return work;
          },
          renderFrame: () => pause('renderFrame', new Uint8Array(4)),
        });
      },
    });
    const opening = backend.open({ output: { size: [1, 1], fps: '24/1' }, module: 'm.mjs' }, controller.signal);
    const op = stage === 'renderFrame' ? (await opening).renderFrame(0) : opening;
    await entered.promise;
    controller.abort(reason);
    finish.resolve();
    await assert.rejects(op, (error) => error === reason);
    assert.deepEqual(cleaned, stage === 'host' ? ['host'] : ['work', 'host']);
  }
});

test('EXP-PR43-R2 离屏宿主按 dispose/close 所有权单次释放 work，避免非幂等 work.dispose 双重调用', async () => {
  // 1) 自有 works 的 host.dispose() 宿主（对齐 engine/offscreen/host.mjs:169,212）
  let workDisposeCalls = 0;
  let hostDisposeCalls = 0;
  const ownedHostBackend = createWebGpuRenderBackend({
    openOffscreenHost: async () => {
      const works = [];
      return {
        async load() {
          const work = {
            async dispose() {
              workDisposeCalls += 1;
              if (workDisposeCalls > 1) throw new Error('double dispose');
            },
          };
          works.push(work);
          return work;
        },
        async renderFrame() {
          return new Uint8Array(4);
        },
        async dispose() {
          hostDisposeCalls += 1;
          for (const w of works) await w.dispose?.();
        },
      };
    },
  });
  const ownedSession = await ownedHostBackend.open({ output: { size: [1, 1], fps: '24/1' }, module: 'owned.mjs' });
  await ownedSession.renderFrame(0);
  await ownedSession.close();
  assert.equal(workDisposeCalls, 1);
  assert.equal(hostDisposeCalls, 1);

  // 2) 仅 host.close() 的自定义离屏宿主（不实现 host.dispose）
  let closeOnlyWorkDisposeCalls = 0;
  let hostCloseCalls = 0;
  const closeOrder = [];
  const closeOnlyBackend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() {
        return {
          async dispose() {
            closeOnlyWorkDisposeCalls += 1;
            if (closeOnlyWorkDisposeCalls > 1) throw new Error('double dispose');
            closeOrder.push('work-dispose');
          },
        };
      },
      async renderFrame() {
        return new Uint8Array(4);
      },
      async close() {
        hostCloseCalls += 1;
        closeOrder.push('host-close');
      },
    }),
  });
  const closeOnlySession = await closeOnlyBackend.open({ output: { size: [1, 1], fps: '24/1' }, module: 'close-only.mjs' });
  await closeOnlySession.renderFrame(0);
  await closeOnlySession.close();
  assert.equal(closeOnlyWorkDisposeCalls, 1);
  assert.equal(hostCloseCalls, 1);
  assert.deepEqual(closeOrder, ['work-dispose', 'host-close']);
});

test('T0.2 renderFrame({ format: rgba8|rgba16f, aov }) 确定性线性转 sRGB8 且保留 AOV', async () => {
  // 1) 离屏宿主返回 colorF32 与 rgba16f 时请求 format:'rgba8' 确定性转 sRGB8（0.5 -> 188，alpha 0.5 -> 128）
  const offBackend = createWebGpuRenderBackend({
    openOffscreenHost: async () => ({
      async load() { return {}; },
      async renderFrame(_work, frame) {
        if (frame === 0) {
          return {
            width: 1,
            height: 1,
            colorF32: new Float32Array([0.5, 0, 1, 0.5]),
            layers: { depth: { data: new Float32Array([3.25]) } },
            meta: { frame: 0, entities: [{ name: 'hero' }], texts: [] },
          };
        }
        return {
          frame: 1,
          width: 1,
          height: 1,
          colorSpace: 'linear-rec709',
          format: 'rgba16f',
          pixels: new Uint16Array([0x3800, 0x0000, 0x3c00, 0x3c00]),
          layers: { objectId: new Uint32Array([7]) },
        };
      },
      async dispose() {},
    }),
  });
  const offSession = await offBackend.open({ output: { size: [1, 1], fps: 24 }, module: 'm.mjs' });
  const f0 = await offSession.renderFrame(0, { format: 'rgba8', aov: ['depth'] });
  assert.equal(f0.format, 'rgba8');
  assert.equal(f0.colorSpace, 'srgb');
  assert.ok(f0.pixels instanceof Uint8Array);
  assert.deepEqual([...f0.pixels], [188, 0, 255, 128]);
  assert.deepEqual([...f0.aux.get('depth')], [3.25]);
  assert.deepEqual(f0.telemetry, { entities: [{ name: 'hero' }], texts: [], luma: null });

  const f1 = await offSession.renderFrame(1, { format: 'rgba8', aov: ['objectId'] });
  assert.equal(f1.format, 'rgba8');
  assert.equal(f1.colorSpace, 'srgb');
  assert.deepEqual([...f1.pixels], [188, 0, 255, 255]);
  assert.deepEqual([...f1.aux.get('objectId')], [7]);

  const f1Raw = await offSession.renderFrame(1, { format: 'rgba16f', aov: ['objectId'] });
  assert.equal(f1Raw.format, 'rgba16f');
  assert.equal(f1Raw.colorSpace, 'linear-rec709');
  assert.deepEqual([...f1Raw.pixels], [0x3800, 0x0000, 0x3c00, 0x3c00]);
  await assert.rejects(() => offSession.renderFrame(0, { format: 'yuv420p' }), TypeError);
  await offSession.close();

  // 2) Legacy openHost 路径同样支持 format:'rgba8' 线性转 sRGB8 + AOV
  const legBackend = createWebGpuRenderBackend({
    openHost: async () => ({
      open: async () => ({
        render: async (frame) => ({
          width: 1,
          height: 1,
          colorF32: new Float32Array([0.5, 0.5, 0.5, 1]),
          layers: { depth: { data: new Float32Array([9]) } },
          meta: { frame, entities: [], texts: [] },
        }),
        close: async () => {},
      }),
      close: async () => {},
    }),
  });
  const legSession = await legBackend.open({ input: {}, env: {} });
  const legPkt = await legSession.renderFrame(4, { format: 'rgba8', aov: ['depth'] });
  assert.equal(legPkt.format, 'rgba8');
  assert.equal(legPkt.colorSpace, 'srgb');
  assert.deepEqual([...legPkt.pixels], [188, 188, 188, 255]);
  assert.deepEqual([...legPkt.aux.get('depth')], [9]);
  await legSession.close();
});
