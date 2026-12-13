import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { createHost, createRgbaReader } from '../../core/backends/webgpu/host.mjs';
import { loadGpu } from '../../engine/offscreen/load.mjs';
import { createIdPass } from '../../engine/offscreen/tsl/idpass.js';
import { createInk } from '../../engine/offscreen/tsl/ink.js';
import { createLook } from '../../engine/offscreen/tsl/look.js';

function mockReadback(t, width, height = 3) {
  const usage = { COPY_DST: 8, MAP_READ: 1 };
  const mode = { READ: 1 };
  for (const [key, value] of Object.entries({ GPUBufferUsage: usage, GPUMapMode: mode })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  const buffers = [], maps = [];
  const failures = { submit: false, range: false };
  const rowBytes = width * 4, bytesPerRow = Math.ceil(rowBytes / 256) * 256;
  const frame = f => Uint8Array.from({ length: rowBytes * height }, (_, i) => (i + 19 * f) % 251);
  const device = {
    createBuffer({ size, usage: flags }) {
      assert.equal(size, bytesPerRow * height);
      assert.equal(flags, usage.COPY_DST | usage.MAP_READ);
      const data = new ArrayBuffer(size);
      let state = 'free';
      const buffer = {
        data,
        get state() { return state; },
        mapAsync(access) {
          assert.equal(access, mode.READ);
          assert.equal(state, 'free');
          state = 'pending';
          return new Promise((resolve, reject) => maps.push({
            resolve() { state = 'mapped'; resolve(); },
            reject() { reject(new Error('map failed')); },
          }));
        },
        getMappedRange() {
          assert.equal(state, 'mapped');
          if (failures.range) throw new Error('mapped range failed');
          return data;
        },
        unmap() { assert.equal(state, 'mapped'); state = 'free'; },
        destroy() { assert.notEqual(state, 'destroyed'); state = 'destroyed'; },
      };
      buffers.push(buffer);
      return buffer;
    },
    createCommandEncoder() {
      let copy;
      return {
        copyTextureToBuffer({ texture }, target, extent) {
          assert.equal(target.bytesPerRow, bytesPerRow);
          assert.deepEqual(extent, { width, height, depthOrArrayLayers: 1 });
          copy = () => {
            assert.equal(target.buffer.state, 'free');
            const padded = new Uint8Array(target.buffer.data).fill(255);
            const pixels = frame(texture.f);
            for (let row = 0; row < height; row++) {
              padded.set(pixels.subarray(row * rowBytes, (row + 1) * rowBytes), row * bytesPerRow);
            }
          };
        },
        finish: () => copy,
      };
    },
    queue: {
      submit([copy]) {
        if (failures.submit) throw new Error('submit failed');
        copy();
      },
    },
  };
  return { reader: createRgbaReader({ device, width, height }), buffers, maps, frame, failures };
}

for (const width of [64, 10]) {
  test(`RGBA 池逐字节解包并复用单缓冲：宽 ${width}`, async t => {
    const { reader, buffers, maps, frame } = mockReadback(t, width);
    const results = [];
    for (let f = 0; f < 3; f++) {
      const pending = reader.readTexture({ f });
      maps.shift().resolve();
      results.push(await pending);
    }
    assert.deepEqual(results, [frame(0), frame(1), frame(2)]);
    assert.equal(buffers.length, 1);
    reader.dispose();
    assert.equal(buffers[0].state, 'destroyed');
  });
}

test('RGBA 池隔离三个在途读回并复用空闲缓冲，关闭后销毁在途缓冲', async t => {
  const { reader, buffers, maps, frame } = mockReadback(t, 10);
  const batch = [0, 1, 2].map(f => reader.readTexture({ f }));
  assert.equal(buffers.length, 3);
  for (const map of maps.splice(0).reverse()) map.resolve();
  assert.deepEqual(await Promise.all(batch), [frame(0), frame(1), frame(2)]);
  const last = reader.readTexture({ f: 3 });
  assert.equal(buffers.length, 3);
  reader.dispose();
  assert.equal(buffers.filter(b => b.state === 'destroyed').length, 2);
  maps.shift().resolve();
  assert.deepEqual(await last, frame(3));
  assert.ok(buffers.every(b => b.state === 'destroyed'));
  await assert.rejects(reader.readTexture({ f: 4 }), /已释放/);
  reader.dispose();
});

test('RGBA 池销毁提交失败、映射失败与读取映射失败的缓冲，后续可以重试', async t => {
  const { reader, buffers, maps, frame, failures } = mockReadback(t, 64);
  failures.submit = true;
  await assert.rejects(reader.readTexture({ f: 0 }), /submit failed/);
  failures.submit = false;
  const mapFailure = reader.readTexture({ f: 1 });
  maps.shift().reject();
  await assert.rejects(mapFailure, /map failed/);
  failures.range = true;
  const rangeFailure = reader.readTexture({ f: 2 });
  maps.shift().resolve();
  await assert.rejects(rangeFailure, /mapped range failed/);
  assert.equal(buffers.length, 3);
  assert.ok(buffers.every(b => b.state === 'destroyed'));
  failures.range = false;
  const retry = reader.readTexture({ f: 3 });
  maps.shift().resolve();
  assert.deepEqual(await retry, frame(3));
  assert.equal(buffers.length, 4);
  reader.dispose();
});

function mockHostOptions() {
  const targets = [], events = [];
  class RenderTarget {
    constructor(_width, _height, options) {
      this.depthBuffer = options.depthBuffer ?? true;
      this.texture = {};
      targets.push(this);
    }
    dispose() { events.push('target.dispose'); }
  }
  class WebGPURenderer {
    backend = { isWebGPUBackend: true, device };
    async init() {}
    setSize() {}
    setRenderTarget(rt) { this.target = rt; }
    async readRenderTargetPixelsAsync(rt) {
      assert.equal(rt, this.target);
      return rt;
    }
    dispose() { events.push('renderer.dispose'); }
  }
  const device = {
    limits: { maxTextureDimension2D: 1024 },
    addEventListener() {},
    removeEventListener(name) { events.push(`rm:${name}`); },
  };
  const gpu = { THREE: { RenderTarget, WebGPURenderer } };
  return { targets, events, options: { gpu, device, width: 64, height: 32 } };
}

test('宿主仅在作品显式声明时选择无深度目标，并延后创建该目标', async () => {
  const { options, targets, events } = mockHostOptions();
  const host = await createHost(options);
  try {
    assert.equal(targets.length, 1);
    const direct = { render() { assert.equal(host.renderer.target, targets[0]); } };
    const post = { depthBuffer: false, render() { assert.equal(host.renderer.target, targets[1]); } };
    host.stepFrame(post, 0);
    assert.equal(targets.length, 2);
    assert.equal(targets[1].depthBuffer, false);
    assert.equal(await host.renderFrame(direct, 1), targets[0]);
    assert.equal(targets[0].depthBuffer, true);
    assert.equal(await host.renderFrame(post, 2), targets[1]);
  } finally { await host.dispose(); }
  assert.deepEqual(events, ['target.dispose', 'target.dispose', 'rm:uncapturederror', 'renderer.dispose']);
});

test('零帧宿主按原序释放目标，宿主无深度选项直接传给默认目标', async () => {
  const { options, targets, events } = mockHostOptions();
  const host = await createHost(options);
  await host.dispose();
  assert.deepEqual(events, ['target.dispose', 'rm:uncapturederror', 'renderer.dispose']);
  const noDepth = await createHost({ ...options, depthBuffer: false });
  try {
    assert.equal(targets[1].depthBuffer, false);
    const rt = await noDepth.renderFrame({ depthBuffer: false, render() {} }, 0);
    assert.equal(rt, targets[1]);
    assert.equal(targets.length, 2);
  } finally { await noDepth.dispose(); }
});

test('双遍场景与 ID 按自动清屏设置决定是否显式清屏', async t => {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(), target = new THREE.RenderTarget(16, 16);
  const events = [];
  let rt;
  const renderer = {
    toneMapping: THREE.NoToneMapping,
    shadowMap: { autoUpdate: true },
    getRenderTarget: () => rt,
    setRenderTarget(value) { rt = value; },
    getClearColor: color => color.set(0),
    getClearAlpha: () => 0,
    setClearColor() {},
    clear(...args) { events.push(args); },
    render(currentScene) { if (currentScene === scene) events.push('render'); },
  };
  const ctx = { THREE, TSL, renderer };
  const idpass = createIdPass(ctx), look = createLook(ctx, { width: 16, height: 16, ss: 2 });
  t.after(() => { idpass.dispose(); look.dispose(); target.dispose(); });
  for (const [autoClear, autoClearDepth, expected] of [
    [true, true, ['render']],
    [false, true, [[true, true, true], 'render']],
    [true, false, [[true, true, true], 'render']],
  ]) {
    Object.assign(renderer, { autoClear, autoClearDepth });
    for (const render of [() => idpass.render(scene, camera, target), () => look.render(scene, camera, { outline: false })]) {
      events.length = 0;
      render();
      assert.deepEqual(events, expected);
    }
  }
});

test('墨线使用单通道目标，六个纹理节点关闭矩阵更新', async t => {
  const calls = [];
  const ink = createInk({ THREE, renderer: {}, TSL: {
    ...TSL,
    texture(value) {
      const tex = TSL.texture(value);
      t.mock.method(tex, 'setUpdateMatrix', enabled => { calls.push(enabled); return tex; });
      return tex;
    },
  } }, { width: 16, height: 16 });
  t.after(() => ink.dispose());
  assert.equal(ink.line.texture.format, THREE.RedFormat);
  assert.equal(ink.line.texture.type, THREE.UnsignedByteType);
  assert.equal(ink.line.texture.minFilter, THREE.LinearFilter);
  assert.equal(ink.line.texture.magFilter, THREE.LinearFilter);
  assert.deepEqual(calls, Array(6).fill(false));
});

async function webGpuHost(t, width, height) {
  try {
    const host = await createHost({ gpu: await loadGpu(), width, height });
    t.after(() => host.dispose());
    return host;
  } catch (err) {
    if (!err.code?.startsWith('env.') && !err.code?.startsWith('ENV_')) throw err;
    t.skip(`WebGPU 不可用：${err.message}`);
    return null;
  }
}

for (const [width, height] of [[256, 64], [320, 180], [321, 180]]) {
  test(`WebGPU RGBA 池对 Three.js 读回逐字节相同：${width}×${height}`, async t => {
    const host = await webGpuHost(t, width, height);
    if (!host) return;
    const { TSL, renderer } = host;
    const { x, y } = TSL.screenCoordinate;
    const pipe = host.pipeline(TSL.vec4(x.div(width), y.div(height), TSL.float(0.25), TSL.float(1)));
    const work = { depthBuffer: false, render() { pipe.render(); } };
    const threeReadback = t.mock.method(renderer.backend, 'copyTextureToBuffer');
    const pixels = await host.renderFrame(work, 0);
    assert.equal(threeReadback.mock.callCount(), 0);
    const target = renderer.getRenderTarget();
    assert.equal(target.depthBuffer, false);
    const gpuTexture = renderer.backend.get(target.texture).texture;
    assert.match(gpuTexture.format, /^rgba8unorm(?:-srgb)?$/);
    const expected = await renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
    assert.equal(pixels.length, width * height * 4);
    assert.notEqual(pixels[0], pixels[(width - 1) * 4]);
    assert.notEqual(pixels[1], pixels[(height - 1) * width * 4 + 1]);
    let maxDelta = 0;
    for (let i = 0; i < pixels.length; i++) maxDelta = Math.max(maxDelta, Math.abs(pixels[i] - expected[i]));
    assert.equal(maxDelta, 0);
    if (width === 256) {
      const yuv = await host.renderFrameYuv(work, 1);
      assert.equal(renderer.getRenderTarget(), target);
      assert.equal(yuv.length, width * height * 1.5);
    }
  });
}

test('WebGPU 墨线边缘 WGSL 恰好读取九次深度，无 UV 矩阵乘', async t => {
  const host = await webGpuHost(t, 16, 16);
  if (!host) return;
  const { THREE, renderer } = host;
  const ink = createInk(host, { width: 16, height: 16 });
  t.after(() => ink.dispose());
  const programs = [];
  const createProgram = renderer.backend.createProgram.bind(renderer.backend);
  t.mock.method(renderer.backend, 'createProgram', program => {
    if (program.stage === 'fragment') programs.push(program.code);
    return createProgram(program);
  });
  ink.render({ scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), t: 0, p: {
    width: 1, wobble: 0, warp: 60, boilHold: 1, pressure: 0, breakup: 0,
    inner: 0.6, silhouette: 0.12, depthThreshold: 0.03, near: 1, far: 10, farScale: 1, opacity: 1,
  } });
  const edge = programs.find(code => code.includes('texture_depth_2d'));
  assert.ok(edge, '应编译墨线边缘片元着色器');
  const [, binding] = edge.match(/var\s+(\w+)\s*:\s*texture_depth_2d\s*;/) ?? [];
  assert.ok(binding, '应绑定深度纹理');
  assert.equal([...edge.matchAll(new RegExp(`textureLoad\\(\\s*${binding}\\s*,`, 'g'))].length, 9);
  for (const code of programs) assert.doesNotMatch(code, /mat3x3/);
  assert.equal(renderer.backend.get(ink.line.texture).texture.format, 'r8unorm');
});
