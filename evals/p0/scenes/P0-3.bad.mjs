// P0-3 初始坏场景（exposure-contrast）：纯黑死黑背景（crushedBlack）+ 过曝灯板（blownHighlight）+ 主体融进暗背景板（lowFgBgContrast）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export async function build({ THREE, width, height, renderer }) {
  const scene = new THREE.Scene();
  // 纯黑背景触发大面积死黑 crushedBlack
  scene.background = new THREE.Color(0x000000);

  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 30);
  camera.position.set(0, 0.75, 3.2);
  camera.lookAt(0, 0.42, 0);
  camera.updateMatrixWorld(true);

  const disposable = [];
  const track = (g, m) => { disposable.push(g, m); return new THREE.Mesh(g, m); };

  // 与主体亮度几乎一致的暗灰底板，制造主体背景粘连（lowFgBgContrast）
  const darkSlab = track(
    new THREE.PlaneGeometry(1.5, 1.3),
    new THREE.MeshBasicNodeMaterial({ color: 0x24282e, side: THREE.DoubleSide }),
  );
  darkSlab.position.set(-0.35, 0.45, -0.4);

  // 过曝纯白面片，制造大面积高光溢出（blownHighlight）
  const blownPanel = track(
    new THREE.PlaneGeometry(1.4, 1.15),
    new THREE.MeshBasicNodeMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
  );
  blownPanel.position.set(0.95, 0.65, -0.5);

  // 主体球亮度与暗灰底板高度接近，触发 lowFgBgContrast
  const ballHero = track(
    new THREE.SphereGeometry(0.28, 48, 24),
    new THREE.MeshBasicNodeMaterial({ color: 0x272b31 }),
  );
  ballHero.name = 'ball.hero';
  ballHero.position.set(-0.35, 0.35, 0);

  const ballAccent = track(
    new THREE.SphereGeometry(0.22, 48, 24),
    new THREE.MeshBasicNodeMaterial({ color: 0x9098a0 }),
  );
  ballAccent.name = 'ball.accent';
  ballAccent.position.set(0.45, 0.28, 0);

  scene.add(darkSlab, blownPanel, ballHero, ballAccent);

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
