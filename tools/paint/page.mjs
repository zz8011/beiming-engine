// 北冥工具 · 绘制命令的浏览器页面（只被 tools/paint/cli.mjs 加载）：用 three 读模型、用显卡画画面几何。
// 不发任何请求、不写任何东西；类型化数组一律写成 { type, base64 } 交回 Node 端按类型名还原。
//   paintLoad(base64 的 glb) → { verts, tris, uvs?, triPart, partNames }，同时建好这个模型的画面几何绘制器；
//                              模型读不出来或没有网格时回 { error: 原因 }，不抛错
//   paintScreen(view, w, h)  → readScreenGeometry 形状的画面几何
//   READY                     两个函数都挂好后为 true
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { fromGeometry, mergeMeshes } from '/engine/form/bvh.js';
import { createAtlasProjector } from '/engine/paint/atlas-project.js';

const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setSize(1, 1, false);
let projector = null;

function toBase64(array) {
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

const pack = obj => Object.fromEntries(Object.entries(obj).map(([key, value]) =>
  [key, ArrayBuffer.isView(value) ? { type: value.constructor.name, base64: toBase64(value) } : value]));

globalThis.paintLoad = async b64 => {
  const text = atob(b64), bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  let gltf;
  try { gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(bytes.buffer, '', resolve, reject)); } catch (error) {
    return { error: '读不出来（' + String(error?.message ?? error).split('\n')[0] + '）' };
  }
  gltf.scene.updateMatrixWorld(true);
  const parts = [];
  gltf.scene.traverse(object => {
    if (!object.isMesh || !object.geometry) return;
    const geo = object.geometry.clone().applyMatrix4(object.matrixWorld);
    parts.push(fromGeometry(geo, { partName: object.name || 'part' + parts.length }));
    geo.dispose();
  });
  if (!parts.length) return { error: '文件里没有网格' };
  const mesh = mergeMeshes(parts);
  projector?.dispose();
  projector = createAtlasProjector({ THREE, renderer }, mesh);
  const { verts, tris, uvs, triPart, partNames } = mesh;
  return pack(uvs ? { verts, tris, uvs, triPart, partNames } : { verts, tris, triPart, partNames });
};

globalThis.paintScreen = (view, w, h) => {
  if (!projector) throw new Error('还没有读模型：先调 paintLoad');
  return pack(projector.renderScreen(view, w, h));
};

globalThis.READY = true;
