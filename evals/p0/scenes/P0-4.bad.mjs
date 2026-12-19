// P0-4 初始坏场景（motion-ground）：crate_a 下陷穿地（belowGround），crate_b 冲入相机近裁面（nearClip）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x162230);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.35, 40);
  camera.position.set(0, 1.15, 5.2);
  camera.lookAt(0, 0.8, 0);
  camera.updateMatrixWorld(true);

  const ambient = new THREE.AmbientLight(0xd0deec, 0.5);
  const key = new THREE.DirectionalLight(0xfff0dc, 1.0);
  key.position.set(2.5, 4.0, 3.0);
  const fill = new THREE.DirectionalLight(0x88b0d8, 0.4);
  fill.position.set(-2.5, 2.0, 2.0);
  scene.add(ambient, key, fill);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  const floor = track(
    new THREE.PlaneGeometry(6.0, 4.0),
    new THREE.MeshStandardNodeMaterial({ color: 0x243140, roughness: 0.9, metalness: 0.0, side: THREE.DoubleSide }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, 0);

  const crateA = track(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardNodeMaterial({ color: 0xd4883a, roughness: 0.5, metalness: 0.1 }),
  );
  crateA.name = 'crate_a';

  const crateB = track(
    new THREE.BoxGeometry(0.45, 0.45, 0.45),
    new THREE.MeshStandardNodeMaterial({ color: 0x4ca8d4, roughness: 0.5, metalness: 0.1 }),
  );
  crateB.name = 'crate_b';

  const crateC = track(
    new THREE.BoxGeometry(0.42, 0.42, 0.42),
    new THREE.MeshStandardNodeMaterial({ color: 0x78c068, roughness: 0.5, metalness: 0.1 }),
  );
  crateC.name = 'crate_c';

  scene.add(floor, crateA, crateB, crateC);

  const applyFrame = (f) => {
    // 故意：crateA 下陷穿地（f=16 时 minY = -0.85 < 0）
    crateA.position.set(-0.85 + 0.03 * f, 0.52 - 0.07 * f, 0);
    crateA.rotation.set(f * 0.06, f * 0.1, 0);

    // 故意：crateB 冲进相机近裁面（相机 z=5.2, near=0.35；f=16 时前端 z > 5.0）
    crateB.position.set(0.2, 1.05, 0.4 + 0.29 * f);
    crateB.rotation.set(0, f * 0.08, f * 0.05);

    crateC.position.set(0.95 - 0.02 * f, 0.55 + 0.25 * Math.sin(f * 0.2), -0.2);
    crateC.rotation.set(f * 0.05, f * 0.09, 0);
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
        groundY: 0,
        entities: [
          { name: 'crate_a', role: 'hero', class: 'box', object: crateA },
          { name: 'crate_b', role: 'mustSee', class: 'box', object: crateB },
          { name: 'crate_c', role: 'mustSee', class: 'box', object: crateC },
        ],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
