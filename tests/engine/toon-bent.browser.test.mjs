// 卡通材质的弯曲法线贴图（engine/shade/toon.js 的 bentNormalMap / bentSkyTint）在真浏览器里的画面：
//   · 造型 A（边缘光）：斜放的面片，背光侧边缘光乘「相对锥体遮蔽」；中性贴图、力度 0、无效纹素都不改画面；
//     物体非均匀缩放与实例矩阵里的同样缩放，弯曲法线按法线矩阵的逆转置走，两者结果相同；
//   · 造型 B（天空冷光）：整面落在阴影档，天光朝向按弯曲法线取、量乘可见度；
//   · 带贴图的着色器编得过（控制台没有着色器报错）；同一组选项渲两次逐字节相同。
// 期望值的 CPU 算法：边缘光段 rp = 1 − ndv（rimPower 1 时指数为 1）、ap = smoothstep(tAp − fr, tAp + fr, rp)，再乘
//   mix(1, 比值, tint)；比值 = cone(R, 弯曲法线, 可见度) / max(cone(R, N, 1), 1e-4) 夹到 [0, 1]，R = reflect(−V, N)（视空间），
//   cone 是锥体遮蔽（可见锥 cos α = sqrt(1 − 遮蔽)，光锥半角 π/4，两球冠交的平滑阶跃近似）；
//   颜色在线性空间混合后按 sRGB 编码：v ≤ 0.0031308 时 12.92·v，否则 1.055·v^(1/2.4) − 0.055。
// 运行：node --test tests/engine/toon-bent.browser.test.mjs（没装 headless shell 时整组跳过）
import test from 'node:test';
import assert from 'node:assert/strict';
import { open, HEAD, TAIL } from './lib/browser.mjs';

let B = null;
test.before(async () => { B = await open(); });
test.after(async () => { if (B && !B.skip) await B.close(); });
const btest = (title, fn) => test(title, async t => { if (B.skip) return t.skip(B.skip); await fn(t); });

// 贴图像素（RGBA）、力度与期望中心像素（RGB）
const RIM = [
  ['不给贴图', {}, [64, 128, 255]],
  ['rimAmt 0（没有边缘光的底色）', { rimAmt: 0 }, [255, 128, 64]],
  ['中性贴图', { tex: [128, 128, 255, 255], tint: 1 }, [64, 128, 255]],
  ['全挡', { tex: [128, 128, 255, 0], tint: 1 }, [255, 128, 64]],
  ['全挡、力度 0', { tex: [128, 128, 255, 0], tint: 0 }, [64, 128, 255]],
  ['可见度一半', { tex: [128, 128, 255, 128], tint: 1 }, [222, 128, 154]],
  ['可见度一半、力度一半', { tex: [128, 128, 255, 128], tint: 0.5 }, [168, 128, 212]],
  ['弯曲法线偏向视线一侧', { tex: [191, 128, 238, 160], tint: 1 }, [104, 128, 245]],
  ['弯曲法线偏向另一侧', { tex: [64, 128, 238, 160], tint: 1 }, [253, 128, 76]],
  ['无效纹素', { tex: [128, 128, 128, 0], tint: 1 }, [64, 128, 255]],
  ['网格非均匀缩放', { tex: [191, 128, 238, 160], tint: 1, scale: true }, [159, 128, 219]],
  ['实例矩阵里非均匀缩放', { tex: [191, 128, 238, 160], tint: 1, inst: true }, [159, 128, 219]],
];
const SKY = [
  ['不给贴图', {}, [231, 121, 70]],
  ['skyAmt 0（没有天光）', { skyAmt: 0 }, [162, 81, 48]],
  ['弯曲法线背离天空', { tex: [250, 128, 163, 255], tint: 1 }, [162, 81, 48]],
  ['弯曲法线背离天空、力度一半', { tex: [250, 128, 163, 255], tint: 0.5 }, [231, 121, 70]],
  ['可见度 0、力度一半', { tex: [250, 128, 163, 0], tint: 0.5 }, [200, 103, 60]],
  ['可见度 0、力度 0', { tex: [250, 128, 163, 0], tint: 0 }, [231, 121, 70]],
];

const page = (rim, sky) => HEAD + `
import * as THREE from 'three';
import { toonKind, setToonShared } from '/engine/shade/toon.js';
const errs = [], keep = console.error.bind(console), keepW = console.warn.bind(console);
console.error = (...a) => { errs.push(a.map(String).join(' ').slice(0, 300)); keep(...a); };
console.warn = (...a) => { errs.push(a.map(String).join(' ').slice(0, 300)); keepW(...a); };
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const gl = renderer.getContext();
const rimKind = toonKind({ name: 'bentRim' }), skyKind = toonKind({ name: 'bentSky' });
setToonShared(skyKind.shared, { skyDir: [0, 0, 1] });
const texOf = p => { const t = new THREE.DataTexture(new Uint8Array(p), 1, 1, THREE.RGBAFormat); t.magFilter = t.minFilter = THREE.NearestFilter; t.needsUpdate = true; return t; };
const read = (x, y, w, h) => { const a = new Uint8Array(4 * w * h); gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; };
const hash = a => { let h = 2166136261; for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i], 16777619); return (h >>> 0).toString(16); };
const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 3);
function shot(kind, geo, sunZ, base, o) {
  const scene = new THREE.Scene(), sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.set(0, 0, sunZ); scene.add(sun);
  const m = kind.make({ ...base, ...(o.rimAmt !== undefined ? { rimAmt: o.rimAmt } : {}), ...(o.skyAmt !== undefined ? { skyAmt: o.skyAmt } : {}),
    ...(o.tex ? { bentNormalMap: texOf(o.tex), bentSkyTint: o.tint } : {}) });
  let mesh;
  if (o.inst) {
    mesh = new THREE.InstancedMesh(geo, m, 1);
    mesh.setMatrixAt(0, new THREE.Matrix4().compose(new THREE.Vector3(), rot, new THREE.Vector3(2, 1, 1)));
  } else {
    mesh = new THREE.Mesh(geo, m);
    if (kind === rimKind) mesh.rotation.y = Math.PI / 3;
    if (o.scale) mesh.scale.set(2, 1, 1);
  }
  kind.bind(mesh, m, { castShadow: false, receiveShadow: false }); scene.add(mesh);
  scene.updateMatrixWorld();
  renderer.render(scene, cam);
  const c = read(32, 32, 1, 1);
  return { c: [c[0], c[1], c[2]], h: hash(read(0, 0, W, H)) };
}
const RIM_BASE = { color: '#ff8040', edgeNoise: 0, rimColor: '#4080ff', rimAmt: 1, rimPower: 1, rimInside: 0, rimDirK: 0 };
const SKY_BASE = { color: '#ff8040', edgeNoise: 0, skyAmt: 1, rimAmt: 0 };
const rimShot = o => shot(rimKind, new THREE.PlaneGeometry(6, 2), 5, RIM_BASE, o);
const skyShot = o => shot(skyKind, new THREE.PlaneGeometry(2, 2), -5, SKY_BASE, o);
const rim = ${JSON.stringify(rim)}.map(rimShot), sky = ${JSON.stringify(sky)}.map(skyShot);
const again = [rimShot(${JSON.stringify(rim[6])}), skyShot(${JSON.stringify(sky[4])})];
window.RESULT = { rim, sky, again, errs };
` + TAIL;

btest('卡通材质的弯曲法线贴图：边缘光的锥体遮蔽与天空冷光的朝向和量，逐项对表；编得过、渲两次逐字节相同', async () => {
  const pg = await B.page('toon-bent', page(RIM.map(r => r[1]), SKY.map(r => r[1])), { w: 64, h: 64 });
  try {
    const r = await pg.result();
    assert.deepEqual(r.errs.filter(l => /WebGLProgram|Shader Error|ERROR:/.test(l)), [], '着色器没有报错');
    const off = [];
    const check = (rows, got, tag) => rows.forEach(([name, , want], i) => {
      if (!want.every((v, k) => Math.abs(v - got[i].c[k]) <= 1)) off.push(`${tag}「${name}」期望 ${want} 实测 ${got[i].c}`);
    });
    check(RIM, r.rim, '边缘光'); check(SKY, r.sky, '天空冷光');
    assert.deepEqual(off, [], `与表不符（${B.gpu}）`);
    assert.equal(r.again[0].h, r.rim[6].h, '边缘光：同一组选项渲两次逐字节相同');
    assert.equal(r.again[1].h, r.sky[4].h, '天空冷光：同一组选项渲两次逐字节相同');
  } finally { await pg.close(); }
});
