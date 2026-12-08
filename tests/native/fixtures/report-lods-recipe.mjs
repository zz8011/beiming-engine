// 资产桥测试配方：一个盒子，报告里带一个配方自定义的 lods 字段（不是多级简化清单）。
import * as T from 'three';

export async function build() {
  const scene = new T.Scene(), mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshStandardMaterial());
  mesh.name = 'box';
  scene.add(mesh);
  return { scene, report: { lods: { high: 500 } } };
}
