// 离屏宿主的几何与时钟小工具：与宿主会话生命周期无关的纯辅助函数，拆出来让 host.mjs 保持在单文件行数上限内。

export function pointsOf(loaded, name, THREE) {
  const points = [];
  const v = new THREE.Vector3();
  const world = new THREE.Matrix4();
  loaded.entities[name].traverse((o) => {
    const pos = o.geometry?.attributes.position;
    if (!pos) return;
    for (let k = 0; k < (o.isInstancedMesh ? o.count : 1); k++) {
      if (o.isInstancedMesh) {
        o.getMatrixAt(k, world);
        world.premultiply(o.matrixWorld);
      } else {
        world.copy(o.matrixWorld);
      }
      for (let i = 0; i < pos.count; i++) {
        points.push(v.fromBufferAttribute(pos, i).applyMatrix4(world).toArray());
      }
    }
  });
  if (!points.length) throw new Error(`实体 ${name} 没有几何，量不出包围盒`);
  return points;
}

export function openGlProjection(camera, aspect, THREE) {
  const glCam = camera.clone(false);
  glCam.coordinateSystem = THREE.WebGLCoordinateSystem;
  glCam.aspect = aspect;
  glCam.updateProjectionMatrix();
  return [...glCam.projectionMatrix.elements];
}

export function createFrameClock() {
  const queue = new Map();
  let seq = 0;
  const self = {
    requestAnimationFrame: (cb) => { queue.set(++seq, cb); return seq; },
    cancelAnimationFrame: (id) => { queue.delete(id); },
  };
  return {
    self,
    tick(ms) {
      const cbs = [...queue.values()];
      queue.clear();
      for (const cb of cbs) cb(ms);
    },
  };
}
