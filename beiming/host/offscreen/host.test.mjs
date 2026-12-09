import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadContracts } from '../../kernel/contracts/validate.mjs';
import { SourceError } from '../../sources/three/plan.mjs';
import { openOffscreenHost, probeOffscreenGpu } from './host.mjs';

function makeInput(entry) {
  return {
    film: 'offscreen-lifecycle-probe',
    output: { size: [32, 32], fps: '24/1' },
    shot: {
      id: 's01',
      in: 0,
      out: 2,
      source: 'three',
      host: 'offscreen',
      mode: 'native-code',
      entry,
      colorRef: 'display',
      seed: 7,
    },
  };
}

async function setupOffscreenSpies(t) {
  const probed = await probeOffscreenGpu();
  const THREE = probed.available ? probed.THREE : await import('three-webgpu/webgpu');
  const RendererProto = Object.getPrototypeOf(THREE.WebGPURenderer.prototype);
  const origRendererDispose = RendererProto.dispose;
  const origRendererInit = RendererProto.init;
  const origRendererSetSize = RendererProto.setSize;
  const origRendererSetRenderTarget = RendererProto.setRenderTarget;
  const origRendererRender = RendererProto.render;
  const origRendererReadback = RendererProto.readRenderTargetPixelsAsync;
  const origRtDispose = THREE.RenderTarget.prototype.dispose;
  const origGpuDesc = globalThis.navigator ? Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu') : undefined;

  let rendererDisposeCalls = 0;
  let rtDisposeCalls = 0;
  let deviceDestroyCalls = 0;
  let renderCalls = 0;
  let gpuDeviceProto = null;
  let origDeviceDestroy = null;

  if (probed.available) {
    gpuDeviceProto = globalThis.GPUDevice?.prototype ?? null;
    if (!gpuDeviceProto) {
      const sample = await probed.adapter.requestDevice();
      gpuDeviceProto = Object.getPrototypeOf(sample);
      sample.destroy();
    }
    origDeviceDestroy = gpuDeviceProto.destroy;
    gpuDeviceProto.destroy = function spiedDestroy(...args) {
      deviceDestroyCalls++;
      return origDeviceDestroy.apply(this, args);
    };
    RendererProto.dispose = async function spiedDispose(...args) {
      rendererDisposeCalls++;
      return origRendererDispose.apply(this, args);
    };
    RendererProto.render = function spiedRender(...args) {
      renderCalls++;
      return origRendererRender.apply(this, args);
    };
    THREE.RenderTarget.prototype.dispose = function spiedRtDispose(...args) {
      rtDisposeCalls++;
      return origRtDispose.apply(this, args);
    };
  } else {
    const fakeAdapter = {
      features: new Set(),
      async requestDevice() {
        return {
          destroy() {
            deviceDestroyCalls++;
          },
        };
      },
    };
    Object.defineProperty(globalThis.navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: async () => fakeAdapter },
    });
    RendererProto.init = async function stubInit() { return this; };
    RendererProto.setSize = function stubSetSize() {};
    RendererProto.setRenderTarget = function stubSetRenderTarget() {};
    RendererProto.render = function stubRender(scene) {
      renderCalls++;
      this.__stubAuxPass = null;
      scene.traverse((o) => {
        const material = Array.isArray(o.material) ? o.material[0] : o.material;
        if (material?.userData?.passNode) this.__stubAuxPass = material.userData.passNode.value;
      });
      if (this.__stubAuxPass !== null) {
        assert.equal(scene.background, null);
        assert.equal(scene.fog, null);
      }
    };
    RendererProto.readRenderTargetPixelsAsync = async function stubReadback(_rt, _x, _y, w, h) {
      const px = new Float32Array(w * h * 4);
      if (this.__stubAuxPass !== null) {
        const center = Math.floor(h / 2) * w + Math.floor(w / 2);
        if (this.__stubAuxPass === 0) px.set([4, 1, 0, 1], center * 4);
        else px.set([-Math.SQRT1_2, 0, Math.SQRT1_2, 1], center * 4);
        return px;
      }
      for (let i = 0; i < w * h; i++) {
        px[i * 4] = 0.25;
        px[i * 4 + 1] = 0.5;
        px[i * 4 + 2] = 0.75;
        px[i * 4 + 3] = 1;
      }
      return px;
    };
    RendererProto.dispose = async function stubDispose() { rendererDisposeCalls++; };
    THREE.RenderTarget.prototype.dispose = function stubRtDispose() { rtDisposeCalls++; };
  }

  t.after(() => {
    if (gpuDeviceProto && origDeviceDestroy) gpuDeviceProto.destroy = origDeviceDestroy;
    RendererProto.dispose = origRendererDispose;
    RendererProto.init = origRendererInit;
    RendererProto.setSize = origRendererSetSize;
    RendererProto.setRenderTarget = origRendererSetRenderTarget;
    RendererProto.render = origRendererRender;
    RendererProto.readRenderTargetPixelsAsync = origRendererReadback;
    THREE.RenderTarget.prototype.dispose = origRtDispose;
    if (!probed.available && origGpuDesc && globalThis.navigator) Object.defineProperty(globalThis.navigator, 'gpu', origGpuDesc);
  });

  return {
    usedRealGpu: probed.available,
    counts: () => ({ rendererDisposeCalls, rtDisposeCalls, deviceDestroyCalls, renderCalls }),
  };
}

test('open 在 import 或 build 抛错时会释放 renderer，并在锁退出后还原 globalThis.self', async (t) => {
  const spies = await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-open-'));
  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  delete globalThis.self;
  t.after(async () => {
    if (prevSelfDesc) Object.defineProperty(globalThis, 'self', prevSelfDesc);
    else delete globalThis.self;
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(join(dir, 'throw-build.shot.mjs'), 'export function build() { throw new Error("build boom"); }\n');
  await writeFile(join(dir, 'ok.shot.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      return { scene, camera, entities: {}, state() {}, dispose() {} };
    }
  `);

  const host = await openOffscreenHost();
  t.after(() => host.close().catch(() => {}));

  await assert.rejects(() => host.open(makeInput('missing.shot.mjs'), { filmDir: dir }));
  assert.equal(Object.hasOwn(globalThis, 'self'), false, 'import 失败后不得遗留 globalThis.self');
  assert.equal(spies.counts().rendererDisposeCalls, 1, 'import 失败必须释放 renderer');

  const sentinel = { tag: 'existing-self' };
  globalThis.self = sentinel;
  await assert.rejects(() => host.open(makeInput('throw-build.shot.mjs'), { filmDir: dir }), /build boom/);
  assert.equal(globalThis.self, sentinel, 'build 失败后必须还原原有的 globalThis.self');
  assert.equal(spies.counts().rendererDisposeCalls, 2, 'build 失败必须释放 renderer');

  const session = await host.open(makeInput('ok.shot.mjs'), { filmDir: dir });
  assert.equal(globalThis.self, sentinel, 'open 成功后也必须还原原有的 globalThis.self');
  await session.close();
  assert.equal(spies.counts().rendererDisposeCalls, 3);
});

test('open 初始化期间宿主关闭时拒绝登记会话并释放全部新会话资源', async (t) => {
  const spies = await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-open-close-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let notifyBuildStarted, releaseBuild;
  const buildStarted = new Promise((resolve) => { notifyBuildStarted = resolve; });
  const buildGate = new Promise((resolve) => { releaseBuild = resolve; });
  globalThis.__offscreenOpenCloseRace = { buildGate, notifyBuildStarted, disposeCalls: 0 };
  t.after(() => { delete globalThis.__offscreenOpenCloseRace; });
  await writeFile(join(dir, 'gated.shot.mjs'), `
    export async function build({ THREE }) {
      const race = globalThis.__offscreenOpenCloseRace;
      race.notifyBuildStarted();
      await race.buildGate;
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      return { scene, camera, entities: {}, state() {}, dispose() { race.disposeCalls++; } };
    }
  `);
  const host = await openOffscreenHost();
  const opening = host.open(makeInput('gated.shot.mjs'), { filmDir: dir });
  await buildStarted;
  await host.close();
  releaseBuild();
  await assert.rejects(opening, /离屏实验宿主已关闭/);
  assert.equal(globalThis.__offscreenOpenCloseRace.disposeCalls, 1);
  const counts = spies.counts();
  assert.equal(counts.rtDisposeCalls, 1);
  assert.equal(counts.rendererDisposeCalls, 1);
  assert.equal(counts.deviceDestroyCalls, 1);
});

test('session.close 与 host.close 在 loaded.dispose 抛错时仍释放 rt、renderer、其余会话并销毁 device', async (t) => {
  const spies = await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-close-'));
  const prevSelfDesc = Object.getOwnPropertyDescriptor(globalThis, 'self');
  t.after(async () => {
    if (prevSelfDesc) Object.defineProperty(globalThis, 'self', prevSelfDesc);
    else delete globalThis.self;
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(join(dir, 'throw-dispose.shot.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      return {
        scene,
        camera,
        entities: {},
        state() {},
        dispose() { throw new Error('dispose boom'); },
      };
    }
  `);
  await writeFile(join(dir, 'track-dispose.shot.mjs'), `
    export let closedCount = 0;
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      return {
        scene,
        camera,
        entities: {},
        state() {},
        dispose() { closedCount++; },
      };
    }
  `);

  const host = await openOffscreenHost();
  await host.open(makeInput('throw-dispose.shot.mjs'), { filmDir: dir });
  await host.open(makeInput('track-dispose.shot.mjs'), { filmDir: dir });

  await assert.rejects(() => host.close(), /dispose boom/);
  const c = spies.counts();
  assert.equal(c.rtDisposeCalls, 2, 'dispose 抛错后仍应释放两个会话的 rt');
  assert.equal(c.rendererDisposeCalls, 2, 'dispose 抛错后仍应释放两个会话的 renderer');
  assert.equal(c.deviceDestroyCalls, 1, 'session.close 抛错后仍应调用 device.destroy');
});

test('caps 声明离屏宿主实际支持的输出、查询、模式与 metaNull，并交出按需辅助层', async (t) => {
  await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-caps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'box.shot.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      camera.position.set(0, 0, 4);
      const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x808080 }));
      scene.add(box);
      return { scene, camera, entities: { box }, state() {}, meta() { return {}; }, dispose() { box.geometry.dispose(); box.material.dispose(); } };
    }
  `);

  const host = await openOffscreenHost({ cards: { 'fake.card': {} } });
  t.after(() => host.close().catch(() => {}));

  const c = host.caps();
  assert.equal(c.outputs.depth.type, 'f32');
  assert.equal(c.outputs.objectId.type, 'u32');
  assert.equal(c.outputs.normal.type, 'f32');
  assert.equal(c.outputs.motion, false);
  assert.equal(c.outputs.meta, true);
  assert.deepEqual(c.sceneQuery, ['bbox3d', 'anchor', 'belowGround']);
  assert.deepEqual(c.modes, ['native-code']);
  assert.deepEqual([...c.metaNull].sort(), ['lights', 'stats.noise', 'stats.tris']);

  const { validate } = await loadContracts();
  assert.deepEqual(validate(c, 'source', 'caps.schema.json').schemaErrors, []);

  const session = await host.open(makeInput('box.shot.mjs'), { filmDir: dir });
  t.after(() => session.close().catch(() => {}));
  const res = await session.render(0, {}, ['color', 'depth', 'objectId', 'normal']);
  assert.equal(res.layers.depth.data.length, 32 * 32);
  assert.equal(res.layers.objectId.data.length, 32 * 32);
  assert.equal(res.layers.normal.data.length, 32 * 32 * 3);
  assert.ok(res.layers.depth.data.some((value) => value > 0 && value < 1e10), '盒子所在像素必须有有限平面深度');
  assert.ok(res.layers.objectId.data.some((value) => value === 1), '盒子所在像素必须带实体编号 1');
  assert.ok(res.layers.normal.data.some((value) => value !== 0), '盒子所在像素必须有相机空间法线');
  assert.deepEqual(await session.query(0, { kind: 'bbox3d', of: ['box'] }), {
    kind: 'bbox3d',
    items: [{ a: 'box', value: Math.sqrt(3), unit: 'm', at: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] }],
  });
  await assert.rejects(
    () => session.render(0, {}, ['color', 'motion']),
    (e) => e instanceof SourceError && e.code === 'contract.unsupported-output',
    '未实现的 motion 辅助层必须报 contract.unsupported-output',
  );
});

test('AOV 忽略 scene.background 与 scene.fog：背景无命中，盒心保留实体编号', async (t) => {
  await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-aov-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'background.shot.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0xffffff);
      scene.fog = new THREE.Fog(0xffffff, 1, 10);
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      camera.position.set(0, 0, 4);
      const box = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x808080 }));
      box.rotation.y = -Math.PI / 4;
      scene.add(box);
      return { scene, camera, entities: { box }, state() {}, dispose() { box.geometry.dispose(); box.material.dispose(); } };
    }
  `);
  const host = await openOffscreenHost();
  t.after(() => host.close().catch(() => {}));
  const session = await host.open(makeInput('background.shot.mjs'), { filmDir: dir });
  t.after(() => session.close().catch(() => {}));
  const res = await session.render(0, {}, ['color', 'depth', 'normal', 'objectId']);
  const center = 16 * 32 + 16;
  assert.equal(res.layers.depth.data[0], 1e10);
  assert.deepEqual([...res.layers.normal.data.slice(0, 3)], [0, 0, 0]);
  assert.equal(res.layers.objectId.data[0], 0);
  assert.equal(res.layers.objectId.data[center], 1);
  assert.ok(res.layers.depth.data[center] > 0 && res.layers.depth.data[center] < 1e10);
  const normal = res.layers.normal.data.slice(center * 3, center * 3 + 3);
  assert.ok(normal[0] < -0.6 && Math.abs(Math.hypot(...normal) - 1) < 1e-5, String(normal));
});

test('颜色帧允许 Line，辅助层按当前子帧的可见性检查 Points', async (t) => {
  await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-primitive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'primitive.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
      const line = new THREE.Line(), points = new THREE.Points();
      points.name = 'animated points';
      points.visible = false;
      scene.add(line, points);
      return { scene, camera, entities: {}, state(f) { line.visible = !f; points.visible = !!f; }, dispose() {} };
    }
  `);
  const host = await openOffscreenHost();
  t.after(() => host.close());
  const session = await host.open(makeInput('primitive.mjs'), { filmDir: dir });
  await session.render(0, {}, ['color']);
  await assert.rejects(session.render(1, {}, ['color', 'depth']), (error) => error instanceof SourceError && error.code === 'contract.unsupported-object' && error.message.includes('animated points'));
});

test('render 补齐 meta/0.1 全部必填字段与契约口径，涵盖颜色帧、仅元数据帧与场景参考镜头', async (t) => {
  const spies = await setupOffscreenSpies(t);
  const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, 'meta.shot.mjs'), `
    export function build({ THREE }) {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 2, 0.1, 100);
      camera.position.set(0, 0, 5);
      const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x6080a0 }));
      scene.add(box);
      return {
        scene,
        camera,
        entities: { box },
        state(f, sub) { box.position.x = (f + sub) * 0.1; },
        meta() {
          return {
            anchors: { 'box#center': [box.position.x, 0, 0] },
            texts: [{ id: 'caption', text: '测试字幕', bbox2d: [0, 0, 32, 16] }],
            readings: { shiftX: box.position.x },
          };
        },
        dispose() { box.geometry.dispose(); box.material.dispose(); },
      };
    }
  `);

  const { validate } = await loadContracts();
  const host = await openOffscreenHost();
  t.after(() => host.close().catch(() => {}));

  const displayInput = {
    film: 'offscreen-meta-film',
    output: { size: [64, 32], fps: '24/1' },
    events: { events: [{ id: 'beat', kind: 'named', frame: 11 }] },
    shot: {
      id: 's01',
      in: 10,
      out: 14,
      source: 'three',
      host: 'offscreen',
      mode: 'native-code',
      entry: 'meta.shot.mjs',
      colorRef: 'display',
      seed: 19,
      roles: { hero: 'box' },
      shutter: { angleDeg: 180, samples: 2 },
    },
  };

  const session = await host.open(displayInput, { filmDir: dir, tier: 'draft' });
  t.after(() => session.close().catch(() => {}));

  // 1. 颜色帧（含草稿缩放、快门子帧、事件、锚点、文字框缩放与读数）
  const colorRes = await session.render(1, {}, ['color', 'meta']);
  assert.equal(colorRes.meta.format, 'meta/0.1');
  assert.equal(colorRes.meta.frame, 11);
  assert.equal(colorRes.meta.shotFrame, 1);
  assert.equal(colorRes.meta.seed, 19);
  assert.equal(colorRes.meta.fps, '24/1');
  assert.deepEqual(colorRes.meta.size, [32, 16]);
  assert.equal(colorRes.meta.colorRef, 'display');
  assert.deepEqual(colorRes.meta.units, { meter: 1, up: 'Y', hand: 'right' });
  assert.equal(colorRes.meta.camera.shutterAngleDeg, 180);
  assert.equal(colorRes.meta.lights, null);
  assert.deepEqual(colorRes.meta.events, [{ id: 'beat', frame: 11 }]);
  assert.deepEqual(colorRes.meta.texts, [{ id: 'caption', text: '测试字幕', bbox2d: [0, 0, 16, 8] }]);
  assert.equal(colorRes.meta.stats.noise, null);
  assert.equal(colorRes.meta.stats.tris, null);
  assert.equal(typeof colorRes.meta.stats.clipHigh, 'number');
  assert.equal(typeof colorRes.meta.stats.clipLow, 'number');
  assert.equal(colorRes.meta.entities.length, 1);
  assert.equal(colorRes.meta.entities[0].role, 'hero');
  assert.equal(colorRes.meta.entities[0].visible, null);
  assert.ok(colorRes.meta.entities[0].anchors?.center);
  const expectedHash = `sha256:${createHash('sha256').update(Buffer.from(colorRes.colorF32.buffer, colorRes.colorF32.byteOffset, colorRes.colorF32.byteLength)).digest('hex')}`;
  assert.equal(colorRes.meta.hash.color, expectedHash);
  assert.equal(colorRes.meta.ext?.['three.experimental'], true);

  const vColor = validate(colorRes.meta);
  assert.deepEqual([vColor.schemaErrors, vColor.violations], [[], {}]);

  // 2. 仅元数据调用（want=['meta']）：不得渲染像素，stats 与 hash.color 必须为 null（M6）
  const beforeRenderCalls = spies.counts().renderCalls;
  const metaOnlyRes = await session.render(1, {}, ['meta']);
  assert.equal(spies.counts().renderCalls, beforeRenderCalls, '仅请求 meta 时不得调用渲染');
  assert.equal(metaOnlyRes.rgba, null);
  assert.equal(metaOnlyRes.colorF32, null);
  assert.equal(metaOnlyRes.meta.stats, null);
  assert.equal(metaOnlyRes.meta.hash.color, null);
  assert.equal(metaOnlyRes.meta.timing.renderMs, 0);
  assert.equal(metaOnlyRes.meta.timing.readbackMs, 0);
  const vOnly = validate(metaOnlyRes.meta);
  assert.deepEqual([vOnly.schemaErrors, vOnly.violations], [[], {}]);

  // 3. 场景参考镜头（colorRef='scene'）：stats 不得含 clipHigh/clipLow（M10）
  const sceneSession = await host.open(
    { ...displayInput, shot: { ...displayInput.shot, id: 's02', colorRef: 'scene' } },
    { filmDir: dir, tier: 'final' },
  );
  t.after(() => sceneSession.close().catch(() => {}));
  const sceneRes = await sceneSession.render(0, {}, ['color', 'meta']);
  assert.equal(Object.hasOwn(sceneRes.meta.stats, 'clipHigh'), false);
  assert.equal(Object.hasOwn(sceneRes.meta.stats, 'clipLow'), false);
  const vScene = validate(sceneRes.meta);
  assert.deepEqual([vScene.schemaErrors, vScene.violations], [[], {}]);
});

test('原始 meta 直接通过 meta/0.1 严格校验', async (t) => {
    await setupOffscreenSpies(t);
    const dir = await mkdtemp(join(tmpdir(), 'beiming-offscreen-strict-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'empty.shot.mjs'), `
      export function build({ THREE }) {
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
        return { scene, camera, entities: {}, state() {}, meta() { return {}; }, dispose() {} };
      }
    `);
    const { validate } = await loadContracts();
    const host = await openOffscreenHost();
    t.after(() => host.close().catch(() => {}));
    const session = await host.open(makeInput('empty.shot.mjs'), { filmDir: dir });
    t.after(() => session.close().catch(() => {}));
  const res = await session.render(0, {}, ['color', 'meta']);
  assert.deepEqual(validate(res.meta).schemaErrors, []);
});
