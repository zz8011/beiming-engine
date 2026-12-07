// 资产桥测试模块：三个带贴图的方块——不透明 64×64、半透明 64×64、不透明 30×30（宽高不是 4 的倍数）。
import * as T from 'three';

function texture(size, alpha) {
  const data = new Uint8Array(4 * size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = 4 * (y * size + x);
      // 三个通道各走各的方向：一条直线拟合不了，压缩后一定有误差，画质比对才有意义
      data[i] = Math.round(128 + 100 * Math.sin(0.12 * x + 0.07 * y));
      data[i + 1] = Math.round(128 + 100 * Math.cos(0.1 * y - 0.04 * x));
      data[i + 2] = Math.round(128 + 100 * Math.sin(0.06 * (x - y)));
      data[i + 3] = alpha(x, y);
    }
  }
  const t = new T.DataTexture(data, size, size, T.RGBAFormat);
  t.colorSpace = T.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

export function createTexturedParts() {
  const group = new T.Group();
  group.name = 'parts';
  const parts = [
    ['opaque', texture(64, () => 255), false],
    ['glass', texture(64, x => (x < 32 ? 255 : 128)), true],
    ['odd', texture(30, () => 255), false],
  ];
  parts.forEach(([name, map, transparent], i) => {
    const material = new T.MeshStandardMaterial({ map, transparent });
    material.name = name;
    const mesh = new T.Mesh(new T.BoxGeometry(1, 1, 1), material);
    mesh.name = name;
    mesh.position.x = 2 * i;
    group.add(mesh);
  });
  return group;
}

// 一个带不透明贴图的球（面数够做多级简化）。
export function createTexturedBall() {
  const material = new T.MeshStandardMaterial({ map: texture(64, () => 255) });
  material.name = 'skin';
  const mesh = new T.Mesh(new T.SphereGeometry(1, 32, 24), material);
  mesh.name = 'ball';
  return mesh;
}
