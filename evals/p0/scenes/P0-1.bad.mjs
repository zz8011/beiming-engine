// P0-1 初始坏场景（framing-edge）：通用旋转机械头代理体严重偏心切出右上画边（outsideFrame）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x162234);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.05, 20);
  camera.position.set(0, 0.05, 0.75);
  camera.lookAt(0, 0.02, 0);
  camera.updateMatrixWorld(true);

  const ambient = new THREE.AmbientLight(0xd8e4f0, 0.55);
  const key = new THREE.DirectionalLight(0xfff0d8, 1.05);
  key.position.set(1.2, 1.8, 1.6);
  const rim = new THREE.DirectionalLight(0x88b4e0, 0.4);
  rim.position.set(-1.4, 0.9, -1.0);
  scene.add(ambient, key, rim);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  const head = new THREE.Group();
  head.name = 'head';
  // 故意严重偏心并抬高，导致主体切出右上边界（outsideFrame）
  head.position.set(0.46, 0.19, 0);

  const housing = track(
    new THREE.BoxGeometry(0.15, 0.13, 0.1),
    new THREE.MeshStandardNodeMaterial({ color: 0x8ea4bc, roughness: 0.55, metalness: 0.15 }),
  );
  housing.position.set(0, 0.035, 0);

  const visor = track(
    new THREE.BoxGeometry(0.13, 0.05, 0.026),
    new THREE.MeshBasicNodeMaterial({ color: 0x32a8d8 }),
  );
  visor.position.set(0, 0.045, 0.064);

  const jaw = track(
    new THREE.BoxGeometry(0.1, 0.05, 0.08),
    new THREE.MeshStandardNodeMaterial({ color: 0x9aa6b4, roughness: 0.6, metalness: 0.1 }),
  );
  jaw.position.set(0, -0.06, 0.01);

  const antenna = track(
    new THREE.CylinderGeometry(0.006, 0.006, 0.07, 16),
    new THREE.MeshBasicNodeMaterial({ color: 0xd8a848 }),
  );
  antenna.position.set(0.045, 0.135, 0);

  head.add(housing, visor, jaw, antenna);
  scene.add(head);

  const applyFrame = (f) => {
    head.rotation.y = f * (Math.PI / 24);
    scene.updateMatrixWorld(true);
  };

  return {
    render(f) {
      applyFrame(f);
      renderer.render(scene, camera);
    },
    inspect(f) {
      applyFrame(f);
      return {
        scene,
        camera,
        groundY: -1.0,
        entities: [{ name: 'head', role: 'hero', class: 'proxy', object: head }],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
