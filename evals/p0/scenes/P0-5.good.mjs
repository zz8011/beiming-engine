// P0-5 合格参考场景（text-layout）：3D hero 居右构图，主副标题文字稳落左侧安全区、与主体零重叠。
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
  // 主体落于画面右侧三分线，为左侧标题留出干净空间
  hero.position.set(0.85, 0.2, 0);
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
        texts: [
          {
            id: 'title',
            text: 'UNIVERSAL RENDER BENCHMARK',
            bbox2d: [Math.round(0.06 * width), Math.round(0.14 * height), Math.round(0.44 * width), Math.round(0.26 * height)],
          },
          {
            id: 'subtitle',
            text: 'SPATIAL TELEMETRY DEMO',
            bbox2d: [Math.round(0.06 * width), Math.round(0.30 * height), Math.round(0.40 * width), Math.round(0.40 * height)],
          },
        ],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
