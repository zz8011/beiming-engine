// P0-4 合格参考场景（motion-ground）：多体平滑抛物线运动，全程不穿地（minY >= 0）、不近裁、不切边。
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
    const u = f / 23;
    // 全程悬浮安全高度（对角半高 <= 0.44，中心 y >= 0.55，确保绝不穿地）
    crateA.position.set(-0.95 + 0.04 * f, 0.58 + 0.52 * Math.sin(u * Math.PI), 0);
    crateA.rotation.set(f * 0.06, f * 0.1, 0);

    // 深度保持在 z <= 0.8，远离近裁面
    crateB.position.set(0.05 + 0.02 * f, 0.72 + 0.35 * Math.sin((u + 0.25) * Math.PI), -0.3 + 0.04 * f);
    crateB.rotation.set(0, f * 0.08, f * 0.05);

    crateC.position.set(1.0 - 0.025 * f, 0.62 + 0.32 * Math.cos(f * 0.16), -0.15);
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
