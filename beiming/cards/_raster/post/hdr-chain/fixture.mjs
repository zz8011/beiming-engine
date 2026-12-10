import assert from 'node:assert/strict';
import { clearTimeout, setTimeout } from 'node:timers';
import * as THREE from 'three-webgpu/webgpu';
import { probeOffscreenGpu } from '../../../../../core/backends/webgpu/host.mjs';

export { THREE };
assert.equal(THREE.REVISION,'187');

export function pixels(width,height,f) {
  return Float32Array.from({ length:4*width*height }, (_,i) => f(Math.floor(i/4)%width, Math.floor(i/(4*width)),i%4));
}

export function texture(data,w,h) {
  const src = new THREE.DataTexture(data,w,h,THREE.RGBAFormat,THREE.FloatType);
  src.needsUpdate = true;
  return src;
}

export function maxError(actual,expected) {
  assert.equal(actual.length,expected.length);
  return actual.reduce((max,v,i) => Math.max(max,Math.abs(v-expected[i])),0);
}

export async function read(renderer,target) {
  const data = await renderer.readRenderTargetPixelsAsync(target,0,0,target.width,target.height);
  return target.texture.type === THREE.HalfFloatType ? Float32Array.from(data,THREE.DataUtils.fromHalfFloat) : data;
}

function canvas() {
  return { width:1,height:1,style:{},addEventListener(){},removeEventListener(){},getContext(){return null;} };
}

// Exercise the real node builder without requesting a device or issuing GPU commands.
export function buildRenderer() {
  const renderer = new THREE.WebGPURenderer({canvas:canvas()});
  renderer.backend.renderer = renderer;
  renderer.backend.device = { limits:{maxUniformBufferBindingSize:65536,maxTextureDimension2D:8192}, features:new Set() };
  renderer.hasFeature = () => false;
  renderer._bindings = { getSharedBindGroup: group => group };
  const shaders = [];
  renderer.render = (quad,camera) => {
    const builder = renderer.backend.createNodeBuilder(quad,renderer);
    builder.scene = new THREE.Scene();
    builder.camera = camera;
    builder.context.material = quad.material;
    builder.build();
    assert.match(builder.fragmentShader,/@fragment/);
    shaders.push(builder.fragmentShader);
  };
  return { renderer,shaders };
}

async function bounded(request) {
  let timer;
  try {
    return await Promise.race([request, new Promise(resolve => { timer = setTimeout(() => resolve(null),5000); })]);
  } finally { clearTimeout(timer); }
}

export async function withGpu(t, run) {
  const probe = await bounded(probeOffscreenGpu());
  if (!probe?.available) return t.skip(probe?.reason ?? 'Dawn adapter probe timed out');
  const pending = probe.adapter.requestDevice();
  let device;
  try { device = await bounded(pending); }
  catch (error) { return t.skip('Dawn device unavailable: ' + error.message); }
  if (!device) {
    pending.then(late => late.destroy(),() => {});
    return t.skip('Dawn device request timed out');
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis,'self');
  let renderer;
  try {
    globalThis.self = { requestAnimationFrame:() => 0, cancelAnimationFrame(){} };
    renderer = new THREE.WebGPURenderer({device,canvas:canvas(),antialias:false});
    await renderer.init();
    assert.equal(renderer.backend.isWebGPUBackend,true);
    device.pushErrorScope('validation');
    try { await run(renderer); }
    finally { assert.equal(await device.popErrorScope(),null); }
  } finally {
    try { await renderer?.dispose(); }
    finally {
      device.destroy();
      if (previous) Object.defineProperty(globalThis,'self',previous);
      else delete globalThis.self;
    }
  }
}
