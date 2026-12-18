// P0-5 初始坏场景（text-layout）：标题文字框越界（textOutside）且副标题直接压住 3D hero 主体（textOverlapHero）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x162232);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 30);
  camera.position.set(0, 0.35, 4.0);
  camera.lookAt(0, 0.2, 0);
  camera.updateMatrixWorld(true);

  const ambient = new THREE.AmbientLight(0xd0e0f0, 0.5);
  const key = new THREE.DirectionalLight(0xfff0dc, 1.0);
  key.position.set(2.2, 3.0, 2.8);
  const rim = new THREE.DirectionalLight(0x88b4e0, 0.4);
  rim.position.set(-2.4, 1.5, -1.6);
  scene.add(ambient, key, rim);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  const hero = track(
    new THREE.BoxGeometry(0.95, 0.95, 0.95),
    new THREE.MeshStandardNodeMaterial({ color: 0xd8903c, roughness: 0.48, metalness: 0.12 }),
  );
  hero.name = 'hero';
  hero.position.set(0, 0.2, 0);
  scene.add(hero);

  const applyFrame = (f) => {
    hero.rotation.set(0.25, 0.5 + f * 0.05, 0);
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
        entities: [{ name: 'hero', role: 'hero', class: 'sculpture', object: hero }],
        // 故意：title 超出左边界（textOutside），subtitle 压在画面中心 hero 上（textOverlapHero）
        texts: [
          {
            id: 'title',
            text: 'UNIVERSAL RENDER BENCHMARK',
            bbox2d: [Math.round(-0.08 * width), Math.round(0.05 * height), Math.round(0.48 * width), Math.round(0.16 * height)],
          },
          {
            id: 'subtitle',
            text: 'SPATIAL TELEMETRY DEMO',
            bbox2d: [Math.round(0.32 * width), Math.round(0.42 * height), Math.round(0.68 * width), Math.round(0.56 * height)],
          },
        ],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
