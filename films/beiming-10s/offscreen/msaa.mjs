import { attachGpuTimer, detachGpuTimer, markGpu, markGpuZero } from '../../../engine/offscreen/gputimer.mjs';
import { createFullscreen, glCoord } from '../../../engine/offscreen/tsl/pass.js';

function reversedIndex(THREE, geometry) {
  const index = geometry.index?.clone() ?? new THREE.Uint32BufferAttribute(
    Array.from({ length: geometry.attributes.position.count }, (_, offset) => offset), 1,
  );
  const indices = index.array;
  for (let offset = 0; offset < indices.length; offset += 3) {
    [indices[offset + 1], indices[offset + 2]] = [indices[offset + 2], indices[offset + 1]];
  }
  return index;
}

export function webglSamples({ THREE, TSL, renderer, width, height }, shots, samples) {
  const flipped = new THREE.RenderTarget(width, height, {
    type: THREE.HalfFloatType, samples, depthTexture: new THREE.DepthTexture(width, height, THREE.FloatType),
  });
  const fullscreen = createFullscreen({ THREE, renderer });
  const pixel = TSL.ivec2(glCoord(TSL, height));
  const resolve = fullscreen.material(TSL.texture(flipped.texture).load(pixel));
  resolve.depthNode = TSL.texture(flipped.depthTexture).load(pixel).x;
  resolve.depthFunc = THREE.AlwaysDepth;
  const scenes = new Map();
  for (const { id, shot } of shots) {
    if (id === 'B') continue;
    const winding = new Map();
    shot.scene.traverse(({ geometry, material }) => {
      if (!geometry) return;
      if (material.side !== THREE.DoubleSide) material.shadowSide = material.side;
      if (!winding.has(geometry)) winding.set(geometry, {
        original: geometry.index, reversed: reversedIndex(THREE, geometry),
      });
    });
    scenes.set(shot.scene, winding);
  }

  function render(scene, camera) {
    const target = renderer.getRenderTarget();
    const winding = scenes.get(scene);
    if (!winding || target?.samples !== samples) return renderer.render(scene, camera);
    camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    camera.updateProjectionMatrix();
    camera.projectionMatrix.elements[5] *= -1;
    try {
      for (const [geometry, indices] of winding) geometry.setIndex(indices.reversed);
      renderer.setRenderTarget(flipped);
      renderer.render(scene, camera);
    } finally {
      for (const [geometry, indices] of winding) geometry.setIndex(indices.original);
      camera.updateProjectionMatrix();
      renderer.setRenderTarget(target);
    }
    fullscreen.draw(resolve, target);
  }

  const view = new Proxy(renderer, {
    get(host, key) {
      if (key === 'render') return render;
      const value = Reflect.get(host, key, host);
      return typeof value === 'function' ? value.bind(host) : value;
    },
  });
  attachGpuTimer(view, { mark: label => markGpu(renderer, label), zero: label => markGpuZero(renderer, label) });
  return {
    renderer: view,
    dispose() {
      detachGpuTimer(view);
      for (const winding of scenes.values()) {
        for (const { reversed } of winding.values()) reversed.dispose();
      }
      flipped.depthTexture.dispose();
      flipped.dispose();
      resolve.dispose();
    },
  };
}
