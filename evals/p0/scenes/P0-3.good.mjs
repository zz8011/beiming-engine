// P0-3 合格参考场景（exposure-contrast）：三点棚灯合理曝光，无死黑、无过曝、主背对比清晰分离。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x16202c);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 30);
  camera.position.set(0, 0.75, 3.2);
  camera.lookAt(0, 0.42, 0);
  camera.updateMatrixWorld(true);

  const ambient = new THREE.AmbientLight(0xc8d8e8, 0.45);
  const key = new THREE.DirectionalLight(0xfff0dc, 1.0);
  key.position.set(-2.2, 2.6, 2.4);
  const fill = new THREE.DirectionalLight(0x8ab0dc, 0.45);
  fill.position.set(2.4, 1.4, 2.2);
  const rim = new THREE.DirectionalLight(0xcce0f4, 0.35);
  rim.position.set(0, 2.8, -2.0);
  scene.add(ambient, key, fill, rim);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  const floor = track(
    new THREE.PlaneGeometry(3.2, 2.2),
    new THREE.MeshStandardNodeMaterial({ color: 0x263240, roughness: 0.9, metalness: 0.0, side: THREE.DoubleSide }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0.01, 0);

  const ballHero = track(
    new THREE.SphereGeometry(0.28, 48, 24),
    new THREE.MeshStandardNodeMaterial({ color: 0xd89648, roughness: 0.45, metalness: 0.12 }),
  );
  ballHero.name = 'ball.hero';
  ballHero.position.set(-0.35, 0.35, 0);

  const ballAccent = track(
    new THREE.SphereGeometry(0.22, 48, 24),
    new THREE.MeshStandardNodeMaterial({ color: 0x58a4d4, roughness: 0.5, metalness: 0.15 }),
  );
  ballAccent.name = 'ball.accent';
  ballAccent.position.set(0.45, 0.28, 0);

  scene.add(floor, ballHero, ballAccent);

  const applyFrame = () => { scene.updateMatrixWorld(true); };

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
          { name: 'ball.hero', role: 'hero', class: 'sphere', object: ballHero },
          { name: 'ball.accent', role: 'mustSee', class: 'sphere', object: ballAccent },
        ],
      };
    },
    dispose() {
      for (const x of disposable) x.dispose();
    },
  };
}
