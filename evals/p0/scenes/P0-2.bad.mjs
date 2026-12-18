// P0-2 初始坏场景（occlusion-visibility）：前景遮挡板挡住 hero 主体（visible < 0.5，触发 lowVisible）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x162230);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 30);
  camera.position.set(0, 0.65, 4.2);
  camera.lookAt(0, 0.6, 0);
  camera.updateMatrixWorld(true);

  const ambient = new THREE.AmbientLight(0xd0deec, 0.5);
  const key = new THREE.DirectionalLight(0xfff0dc, 1.0);
  key.position.set(2.5, 3.2, 3.0);
  const fill = new THREE.DirectionalLight(0x8ab0d8, 0.4);
  fill.position.set(-2.5, 1.5, 2.0);
  scene.add(ambient, key, fill);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  const hero = track(
    new THREE.BoxGeometry(0.75, 0.95, 0.75),
    new THREE.MeshStandardNodeMaterial({ color: 0xd8903c, roughness: 0.5, metalness: 0.1 }),
  );
  hero.name = 'hero';
  hero.position.set(0, 0.55, 0);

  // 故意挡在相机与 hero 之间的前景遮挡板
  const blocker = track(
    new THREE.BoxGeometry(1.15, 1.35, 0.16),
    new THREE.MeshStandardNodeMaterial({ color: 0x4b6178, roughness: 0.7, metalness: 0.05 }),
  );
  blocker.name = 'blocker';
  blocker.position.set(0.0, 0.72, 1.55);

  scene.add(hero, blocker);

  const applyFrame = (f) => {
    hero.rotation.y = f * 0.08;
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
          { name: 'hero', role: 'hero', class: 'subject', object: hero },
          { name: 'blocker', role: 'mustSee', class: 'prop', object: blocker },
        ],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
