// 近处细节层（engine/shade/detail-layer.js）接进卡通材质、环境穹顶图（engine/stage/env-dome.js）贴上球面，在真浏览器里的画面：
//   · 固有色：总量为 0 时整幅与不加这一层的材质族逐字节相同；打开后只在朝上、近处、没被保护的面上按
//     「细粒度亮度 ÷ 粗一级亮度」改固有色，数值与 detailMix 的处理器复算一致；
//   · 法线：法线钩子按细节高度改法线，坡度有上限；力度为 0、高度图是平的、总量为 0 时不改；
//   · 穹顶：一像素宽的竖直渐变图交给 domePlate 后，屏幕上的颜色就是图里对应仰角的字节；
//   · 着色器编得过（控制台没有着色器报错）；同一组选项渲两次逐字节相同。
// 处理器复算：固有色在线性空间乘 detailMix 的 factor，再按 sRGB 编码（v ≤ 0.0031308 时 12.92·v，否则 1.055·v^(1/2.4) − 0.055）；
//   穹顶按仰角在图的相邻两行之间线性插值（贴图按 sRGB 解码后插值，再编码）。
// 运行：node --test tests/engine/shade-detail-layer.browser.test.mjs（没装 headless shell 时整组跳过）
import test from 'node:test';
import assert from 'node:assert/strict';
import { open, HEAD, TAIL } from './lib/browser.mjs';
import { detailMix } from '../../engine/shade/detail-layer.js';
import { envDomeImage } from '../../engine/stage/env-dome.js';

let B = null;
test.before(async () => { B = await open(); });
test.after(async () => { if (B && !B.skip) await B.close(); });
const btest = (title, fn) => test(title, async t => { if (B.skip) return t.skip(B.skip); await fn(t); });

// 选项：fam 材质族（none 不加这一层、layer 加、keep 加并带保护图）；d 覆盖细节参数；tex 细节图（tone 明暗、height 高度、flat 平）；
//   camY 相机高度；shift 地面沿 −x 平移；tilt 地面绕 z 轴转 30°；map 材质带 1×1 白贴图；keepR 保护图的值；hooks 给法线钩子；pass 1 = 法线遍。
// 期望是中心像素（RGB）；same 指「整幅字节与第几行相同」。
const TONE = [
  ['不加这一层的材质族', { fam: 'none' }, [128, 128, 128]],
  ['加这一层', {}, [141, 141, 141]],
  ['相机高 7（视距淡出一半）', { camY: 7 }, [135, 135, 135]],
  ['总量 0', { d: { detailAmount: 0 } }, [128, 128, 128], 0],
  ['地面倾斜 30°（不算朝上）', { tilt: true }, [128, 128, 128]],
  ['图集纹素大小 0（粗一级退回原图）', { d: { detailTexelMetres: 0 } }, [128, 128, 128]],
  ['保护图全白', { fam: 'keep', map: true, keepR: 255 }, [128, 128, 128]],
  ['保护图全黑', { fam: 'keep', map: true, keepR: 0 }, [141, 141, 141]],
  ['保护图全白但材质没有贴图（保护不起作用）', { fam: 'keep', keepR: 255 }, [141, 141, 141]],
];
const BUMP = [
  ['不加这一层的材质族', { fam: 'none', pass: 1, shift: 0.5 }, [128, 128, 255]],
  ['不给钩子', { tex: 'height', pass: 1, shift: 0.5 }, [128, 128, 255]],
  ['给钩子', { tex: 'height', pass: 1, shift: 0.5, hooks: true }, [70, 128, 242]],
  ['给钩子、坡度上限 0.25', { tex: 'height', pass: 1, shift: 0.5, hooks: true, d: { detailSlopeCap: 0.25 } }, [97, 128, 251]],
  ['给钩子、凹凸力度 0', { tex: 'height', pass: 1, shift: 0.5, hooks: true, d: { detailBumpScale: 0 } }, [128, 128, 255]],
  ['给钩子、地面往另一侧平移', { tex: 'height', pass: 1, shift: -0.5, hooks: true }, [185, 128, 242]],
  ['给钩子、相机高 7', { tex: 'height', pass: 1, shift: 0.5, hooks: true, camY: 7 }, [112, 128, 254]],
  ['给钩子、总量 0', { tex: 'height', pass: 1, shift: 0.5, hooks: true, d: { detailAmount: 0 } }, [128, 128, 255], 0],
  ['给钩子、高度图是平的', { tex: 'flat', pass: 1, shift: 0.5, hooks: true }, [128, 128, 255], 0],
  ['给钩子、颜色遍（高度图的明暗全等，比值 1）', { tex: 'height', pass: 0, shift: 0.5, hooks: true }, [128, 128, 128]],
];
const DOME = [[Math.PI / 3, [161, 128, 94]], [0.3, [27, 128, 228]], [-0.6, [130, 159, 189]]];
const DOME_H = 64;
const domeGradient = () => {
  const colours = new Float32Array(96);
  for (let b = 0; b < 32; b++) colours.set([b / 31, 0.5, 1 - b / 31], 3 * b);
  return { colours };
};

const page = (tone, bump, dome) => HEAD + `
import * as THREE from 'three';
import { toonKind, setToonShared } from '/engine/shade/toon.js';
import { detailLayer, detailNormalHooks } from '/engine/shade/detail-layer.js';
import { envDomeImage } from '/engine/stage/env-dome.js';
import { domePlate } from '/engine/stage/dome.js';
const errs = [], keep = console.error.bind(console), keepW = console.warn.bind(console);
console.error = (...a) => { errs.push(a.map(String).join(' ').slice(0, 300)); keep(...a); };
console.warn = (...a) => { errs.push(a.map(String).join(' ').slice(0, 300)); keepW(...a); };
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const gl = renderer.getContext();
const KINDS = { none: toonKind({ name: 'dwNone' }), layer: toonKind({ name: 'dw', layers: [detailLayer()] }), keep: toonKind({ name: 'dwKeep', layers: [detailLayer({ keep: true })] }) };
const tex2 = (r, g, mag) => {
  const a = new Uint8Array(16); for (let i = 0; i < 4; i++) a.set([r[i], g[i], 0, 255], 4 * i);
  const t = new THREE.DataTexture(a, 2, 2, THREE.RGBAFormat); t.wrapS = t.wrapT = THREE.MirroredRepeatWrapping;
  t.generateMipmaps = true; t.magFilter = mag; t.minFilter = THREE.NearestMipmapNearestFilter; t.needsUpdate = true; return t;
};
const one = v => { const t = new THREE.DataTexture(new Uint8Array([v, v, v, 255]), 1, 1, THREE.RGBAFormat); t.needsUpdate = true; return t; };
const TEX = { tone: tex2([150, 90, 90, 150], [128, 128, 128, 128], THREE.NearestFilter),
  height: tex2([128, 128, 128, 128], [0, 255, 0, 255], THREE.LinearFilter), flat: tex2([128, 128, 128, 128], [128, 128, 128, 128], THREE.LinearFilter) };
const read = (x, y, w, h) => { const a = new Uint8Array(4 * w * h); gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; };
const hash = a => { let h = 2166136261; for (let i = 0; i < a.length; i++) h = Math.imul(h ^ a[i], 16777619); return (h >>> 0).toString(16); };
const out = () => { const c = read(32, 32, 1, 1); return { c: [c[0], c[1], c[2]], h: hash(read(0, 0, W, H)) }; };
function shot(o) {
  const fam = o.fam || 'layer', kind = KINDS[fam], tex = o.tex || 'tone';
  setToonShared(kind.shared, { pass: o.pass || 0 });
  const scene = new THREE.Scene(), sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.set(0, 5, 0); scene.add(sun);
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, o.camY || 3, 0); cam.up.set(0, 0, -1); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
  const geo = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2); if (o.tilt) geo.rotateZ(Math.PI / 6);
  const D = fam === 'none' ? {} : { detailMap: TEX[tex], detailAmount: 1, detailMetres: 1, detailTexelMetres: 1, ...(tex === 'tone' ? {} : { detailDepth: .25 }),
    ...(o.keepR !== undefined ? { detailKeepMap: one(o.keepR) } : {}), ...(o.d || {}) };
  const m = kind.make({ ...(o.hooks ? detailNormalHooks() : {}), color: '#808080', edgeNoise: 0, rimAmt: 0, objectId: 5, ...(o.map ? { map: one(255) } : {}), ...D });
  const mesh = new THREE.Mesh(geo, m); mesh.position.x = -(o.shift || 0);
  kind.bind(mesh, m, { castShadow: false, receiveShadow: false }); scene.add(mesh); scene.updateMatrixWorld();
  renderer.render(scene, cam);
  return out();
}
const img = envDomeImage({ colours: new Float32Array(${JSON.stringify(Array.from(domeGradient().colours))}) }, { height: ${DOME_H} });
const domeTex = new THREE.DataTexture(img.rgba, 1, ${DOME_H}); domeTex.colorSpace = THREE.SRGBColorSpace; domeTex.magFilter = domeTex.minFilter = THREE.LinearFilter; domeTex.needsUpdate = true;
function domeShot(pitch) {
  const scene = new THREE.Scene(); scene.add(domePlate(domeTex, 0, 10, 0, 2 * Math.PI, -Math.PI / 2, Math.PI / 2));
  const cam = new THREE.PerspectiveCamera(10, 1, .1, 100); cam.rotation.set(pitch, 0, 0, 'YXZ'); cam.updateMatrixWorld();
  renderer.render(scene, cam);
  return out();
}
const tone = ${JSON.stringify(tone)}.map(shot), bump = ${JSON.stringify(bump)}.map(shot), dome = ${JSON.stringify(dome)}.map(domeShot);
const again = shot(${JSON.stringify(tone[1])});
window.RESULT = { tone, bump, dome, again, errs };
` + TAIL;

const lin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const enc = v => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

btest('近处细节层与环境穹顶：固有色、法线、穹顶三张表逐项对表；总量为 0 时与不加这一层逐字节相同；编得过、渲两次逐字节相同', async () => {
  // 表里的数先和处理器复算对上：打开细节层的两行 = 底色在线性空间乘 detailMix 的 factor
  const lit = d => Math.round(255 * enc(lin(128 / 255) * detailMix({ fine: 150 / 255, coarse: 120 / 255, facingUp: 1, viewDistance: d }).factor));
  assert.equal(lit(3), TONE[1][2][0], '视距 3 的处理器复算');
  assert.equal(lit(7), TONE[2][2][0], '视距 7 的处理器复算');
  // 穹顶：仰角 pitch 落在图的第 (pitch + π/2)/π·高 − 0.5 行，相邻两行线性插值
  const img = envDomeImage(domeGradient(), { height: DOME_H });
  const domeAt = pitch => {
    const y = (pitch + Math.PI / 2) / Math.PI * DOME_H - 0.5, y0 = Math.floor(y), f = y - y0;
    return [0, 1, 2].map(c => { const a = lin(img.rgba[4 * y0 + c] / 255), b = lin(img.rgba[4 * (y0 + 1) + c] / 255); return Math.round(255 * enc(a + (b - a) * f)); });
  };
  for (const [pitch, want] of DOME) assert.ok(domeAt(pitch).every((v, k) => Math.abs(v - want[k]) <= 1), `仰角 ${pitch} 的处理器复算 ${domeAt(pitch)} 对表 ${want}`);

  const pg = await B.page('shade-detail-layer', page(TONE.map(r => r[1]), BUMP.map(r => r[1]), DOME.map(r => r[0])), { w: 64, h: 64 });
  try {
    const r = await pg.result();
    assert.deepEqual(r.errs.filter(l => /WebGLProgram|Shader Error|ERROR:/.test(l)), [], '着色器没有报错');
    const off = [];
    const near = (want, got) => want.every((v, k) => Math.abs(v - got[k]) <= 1);
    const check = (rows, got, tag) => rows.forEach(([name, , want, same], i) => {
      if (!near(want, got[i].c)) off.push(`${tag}「${name}」期望 ${want} 实测 ${got[i].c}`);
      if (same !== undefined && got[i].h !== got[same].h) off.push(`${tag}「${name}」整幅应与「${rows[same][0]}」逐字节相同`);
    });
    check(TONE, r.tone, '固有色'); check(BUMP, r.bump, '法线');
    DOME.forEach(([pitch, want], i) => { if (!near(want, r.dome[i].c)) off.push(`穹顶 仰角 ${pitch} 期望 ${want} 实测 ${r.dome[i].c}`); });
    assert.deepEqual(off, [], `与表不符（${B.gpu}）`);
    assert.equal(r.again.h, r.tone[1].h, '同一组选项渲两次逐字节相同');
  } finally { await pg.close(); }
});
