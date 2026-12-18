// 4 个公开校准场景的通用 WebGPU/TSL 离屏适配（与画风完全无关）：
// 复用 beiming/calib/index.mjs 规格与 shot-three.js 相同的几何、相机、灯光和运动公式，
// 为离屏宿主提供 render(f) / inspect(f) / dispose() 完整实现，供 P1 体检与 P0 通用微基线共用。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { PUBLIC_CALIB_SCENES, resolveCalibScene } from './index.mjs';

export { PUBLIC_CALIB_SCENES };

const SCENE_ROLES = Object.freeze({
  'hdr-post@1': Object.freeze({
    'gray.18': 'hero',
    'ev.0': 'mustSee',
    'white.1': 'mustSee',
    'black.0': 'mustSee',
    'spark.1000': 'mustSee',
  }),
  'studio-balls@1': Object.freeze({
    'ball.gray': 'hero',
    'ball.chrome': 'hero',
    'ball.white': 'hero',
    'ball.black': 'hero',
    ruler: 'mustSee',
  }),
  'boxes-explode@1': Object.freeze({
    'box.near_ld': 'hero',
    'box.near_rd': 'hero',
    'box.near_lu': 'hero',
    'box.near_ru': 'hero',
    'box.far_ld': 'mustSee',
    'box.far_rd': 'mustSee',
    'box.far_lu': 'mustSee',
    'box.far_ru': 'mustSee',
  }),
  'mech-head-proxy@1': Object.freeze({
    'head.housing': 'hero',
    'head.visor': 'hero',
    'head.jaw': 'mustSee',
    'head.sensor': 'mustSee',
    'head.antenna': 'mustSee',
  }),
});

const SCENE_GROUND_Y = Object.freeze({
  'studio-balls@1': 0,
});

const isVec3 = (a) => Array.isArray(a) && a.length === 3 && a.every((x) => typeof x === 'number' && Number.isFinite(x));

function unitAxis(THREE, axis, where) {
  if (!isVec3(axis)) throw new RangeError(`${where} 必须是 3 个有限数组成的非零向量`);
  const len = Math.hypot(axis[0], axis[1], axis[2]);
  if (!(len > 1e-9)) throw new RangeError(`${where} 不能为零向量（长度必须大于 1e-9）`);
  return new THREE.Vector3(axis[0] / len, axis[1] / len, axis[2] / len);
}

/** 根据校准场景 ID 与离屏宿主上下文构建 WebGPU/TSL 离屏作品（含 render / inspect / dispose）。 */
export function buildCalibWork(sceneId, ctx) {
  const { id, scene: spec } = resolveCalibScene(sceneId);
  const { THREE, renderer } = ctx;
  const width = ctx.width ?? ctx.size?.[0] ?? spec.camera.widthPx;
  const height = ctx.height ?? ctx.size?.[1] ?? spec.camera.heightPx;
  const { camera: cam, backgroundLinear, objects, lights = [] } = spec;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color().setRGB(...backgroundLinear);
  const camera = new THREE.PerspectiveCamera(cam.yFovDeg, width / height, cam.nearM, cam.farM);
  camera.position.set(...cam.positionM);
  camera.up.set(...cam.upDir);
  camera.lookAt(...cam.lookAtM);

  const GEOMETRY = {
    box: (o) => new THREE.BoxGeometry(...o.sizeM),
    plane: (o) => new THREE.PlaneGeometry(...o.sizeM),
    sphere: (o) => new THREE.SphereGeometry(o.radiusM, 64, 32),
    cylinder: (o) => new THREE.CylinderGeometry(o.radiusM, o.radiusM, o.heightM, 128),
  };

  const roles = SCENE_ROLES[id] ?? {};
  const groundY = Object.hasOwn(SCENE_GROUND_Y, id) ? SCENE_GROUND_Y[id] : null;
  const StandardMat = THREE.MeshStandardNodeMaterial ?? THREE.MeshStandardMaterial;
  const BasicMat = THREE.MeshBasicNodeMaterial ?? THREE.MeshBasicMaterial;
  const meshById = Object.create(null);
  const entities = [];
  const disposable = [];

  for (const o of objects) {
    if (!GEOMETRY[o.shape] || (o.motion && !['linear', 'spin'].includes(o.motion.kind))) {
      throw new Error(`不认识物体 ${o.id} 的形状或运动`);
    }
    if ('material' in o && o.material !== undefined) {
      if (!o.material || typeof o.material !== 'object' || Array.isArray(o.material)) {
        throw new Error(`物体 ${o.id} 的材质必须是对象`);
      }
      if (Object.hasOwn(o.material, 'kind') && o.material.kind !== 'standard') {
        throw new Error(`不认识物体 ${o.id} 的材质种类 ${JSON.stringify(o.material.kind)}`);
      }
    }
    if (o.rotation) unitAxis(THREE, o.rotation.axisDir, `物体 ${o.id} 的 rotation.axisDir`);
    if (o.motion?.kind === 'spin') unitAxis(THREE, o.motion.axisDir, `物体 ${o.id} 的 motion.axisDir`);

    const geometry = GEOMETRY[o.shape](o);
    const common = { toneMapped: false, side: o.shape === 'plane' ? THREE.DoubleSide : THREE.FrontSide };
    const material = o.material
      ? new StandardMat({ ...common, roughness: o.material.roughnessRatio, metalness: o.material.metallicRatio })
      : new BasicMat(common);
    material.color.setRGB(...(o.material?.baseColorLinear ?? o.emissionLinear));
    if (o.material) material.emissive.setRGB(...o.emissionLinear);

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = o.id;
    scene.add(mesh);
    meshById[o.id] = mesh;
    const role = roles[o.id];
    entities.push({
      name: o.id,
      ...(role ? { role } : {}),
      class: o.shape,
      object: mesh,
    });
    disposable.push(geometry, material);
  }

  for (const l of lights) {
    if (l.kind !== 'point') throw new Error(`不认识灯 ${l.id} 的种类`);
    const light = new THREE.PointLight(new THREE.Color().setRGB(...l.colorLinear), l.powerW / (4 * Math.PI), 0, 2);
    light.name = l.id;
    light.position.set(...l.positionM);
    scene.add(light);
    if (typeof light.dispose === 'function') disposable.push(light);
  }

  const v = (a) => new THREE.Vector3(...a);
  const quat = (axis, angle, where) => new THREE.Quaternion().setFromAxisAngle(unitAxis(THREE, axis, where), angle);

  function updateState(f, sub = 0) {
    const t = f + sub;
    for (const o of objects) {
      const m = o.motion;
      const mesh = meshById[o.id];
      const rs = o.rotation
        ? quat(o.rotation.axisDir, o.rotation.angleRad, `物体 ${o.id} 的 rotation.axisDir`)
        : new THREE.Quaternion();
      if (m?.kind === 'spin') {
        const rm = quat(m.axisDir, m.angularVelocityRadPerFrame * t, `物体 ${o.id} 的 motion.axisDir`);
        mesh.quaternion.copy(rm).multiply(rs);
        mesh.position.copy(v(o.positionM).sub(v(m.pivotM)).applyQuaternion(rm).add(v(m.pivotM)));
      } else {
        mesh.quaternion.copy(rs);
        mesh.position.copy(v(o.positionM)).addScaledVector(v(m?.velocityMPerFrame ?? [0, 0, 0]), t);
      }
    }
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
  }

  updateState(0, 0);

  return {
    scene,
    camera,
    entities,
    render(f) {
      updateState(f, 0);
      renderer.render(scene, camera);
    },
    inspect(f) {
      updateState(f, 0);
      return {
        scene,
        camera,
        entities,
        texts: [],
        groundY,
      };
    },
    dispose() {
      for (const item of disposable) item.dispose();
    },
  };
}

/** 返回可供 createHost().load(...) 直接装载的校准场景离屏模块对象。 */
export function createCalibOffscreenModule(sceneId) {
  const { id, ref, scene: spec } = resolveCalibScene(sceneId);
  return {
    id,
    ref,
    spec,
    build(ctx) {
      return buildCalibWork(ref, ctx);
    },
  };
}
