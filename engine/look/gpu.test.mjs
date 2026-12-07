// engine 着色层（stage / form / shade / look）的 GPU 回归测试：node --test engine/look/gpu.test.mjs
// 本地起一个只读静态服务器（仓库根目录）+ 无头 Chrome（与 engine/render/page.mjs 同一套 BEIMING_ANGLE / BEIMING_CHROME），
// 每个用例是一张内存里的测试页，直接 import 仓库里的 engine 模块，在 GPU 上渲染后读回像素。
// 没装 chromium-headless-shell（npm run setup）时整组跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };
// 测试页：模块脚本里的 import 必须在顶层，报错（加载失败、顶层 await 抛错）由前面的普通脚本兜住，写进 RESULT.error
const HEAD = `<!doctype html><html><head><meta charset="utf-8">
<script type="importmap">{"imports":{"three":"/node_modules/three/build/three.module.js","three/addons/":"/node_modules/three/examples/jsm/"}}</script>
<script>
window.addEventListener('error', e => { window.RESULT ??= { error: String(e.message || e) }; });
window.addEventListener('unhandledrejection', e => { window.RESULT ??= { error: String(e.reason && e.reason.stack || e.reason) }; });
</script>
</head><body style="margin:0;background:#000"><script type="module">
`;
const TAIL = `
</script></body></html>`;
const PAGES = {};

let browser = null, server = null, port = 0, skip = null, soft = false;
test.before(async () => {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch { skip = '没有 playwright-core'; return; }
  server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    if (rel.startsWith('/__gpu__/')) { const body = PAGES[rel.slice(9)]; res.writeHead(body ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(body || ''); }
    const file = path.resolve(ROOT, '.' + rel);
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(data); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  const angle = process.env.BEIMING_ANGLE || (process.platform === 'darwin' ? 'metal' : 'default');
  try {
    browser = await chromium.launch({ executablePath: process.env.BEIMING_CHROME || undefined, args: [...(angle === 'default' ? [] : [`--use-angle=${angle}`]), '--enable-gpu', '--ignore-gpu-blocklist'] });
  } catch (e) { skip = '无头 Chrome 起不来（先 npm run setup）：' + String(e.message).split('\n')[0]; return; }
  // 软件渲染（CI 的 SwiftShader、没有显卡的 Linux）：大画幅的用例按比例缩小尺寸，时限放宽
  const probe = await browser.newPage();
  const gpu = await probe.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'), e = g && g.getExtension('WEBGL_debug_renderer_info'); return e ? String(g.getParameter(e.UNMASKED_RENDERER_WEBGL)) : ''; });
  await probe.close();
  soft = /swiftshader|llvmpipe|softpipe|software/i.test(gpu);
});
test.after(async () => { await browser?.close(); server?.close(); });

async function run(name, body, { w = 400, h = 300, timeout = 120000 } = {}) {
  PAGES[name] = HEAD + body + TAIL;
  const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  const logs = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') logs.push(m.text().slice(0, 200)); });
  try {
    // 测试页的模块用顶层 await 跑完整个用例，load 事件要等它跑完：导航只等提交，实际时限交给下面等 RESULT
    // （以前用 goto 默认的 30 秒，软件渲染下 R35 跑 60 秒就在 goto 上超时）
    const limit = soft ? timeout * 3 : timeout;
    await page.goto(`http://127.0.0.1:${port}/__gpu__/${name}`, { waitUntil: 'commit', timeout: limit });
    await page.waitForFunction(() => window.RESULT !== undefined, null, { timeout: limit });
    const r = await page.evaluate(() => window.RESULT);
    if (r.error) throw new Error(r.error);
    return Object.defineProperty(r, 'logs', { value: logs, enumerable: false });   // 控制台告警留着看，不混进结果的键
  } finally { await page.close(); }
}
const gpuTest = (title, fn) => test(title, async t => { if (skip) return t.skip(skip); await fn(t); });

gpuTest('R30 抠像面片：半透明的部分和身后的透明底板混合，不和清屏色（黑）混合；遮罩照样写深度', async () => {
  const r = await run('r30', `
import * as THREE from 'three';
import { plate, cutoutPlane, canvasLayer } from '/engine/stage/plates.js';
import { aimCamera, fillScreen } from '/engine/stage/camera.js';
const W = 400, H = 200, renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: false });
renderer.setPixelRatio(1); renderer.setSize(W, H); renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(30, W / H, 1, 5000); aimCamera(cam, new THREE.Vector3(), 0, 0);
const sky = canvasLayer(64, 32); sky.ctx.fillStyle = '#9C8FD8'; sky.ctx.fillRect(0, 0, 64, 32); sky.tex.needsUpdate = true;
const skyP = plate(sky.tex, 0); scene.add(skyP); fillScreen(skyP, cam, W, H, 1000);
const b = canvasLayer(W, H); b.ctx.fillStyle = 'rgba(42,45,82,0.6)'; b.ctx.fillRect(20, 50, 110, 100); b.ctx.fillStyle = 'rgba(42,45,82,1)'; b.ctx.fillRect(270, 50, 110, 100); b.tex.needsUpdate = true;
const birds = cutoutPlane(b.tex, { order: 9, cut: 0.45 }); scene.add(birds); fillScreen(birds, cam, W, H, 30);
const gl = renderer.getContext(), px = (x, y) => { const a = new Uint8Array(4); gl.readPixels(x, H - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, a); return [a[0], a[1], a[2]]; };
renderer.render(scene, cam); const semi = px(75, 100), opaque = px(325, 100);
const rt = new THREE.WebGLRenderTarget(W, H, { depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType) });
renderer.setRenderTarget(rt); renderer.render(scene, cam);
const dm = new THREE.ShaderMaterial({ uniforms: { t: { value: rt.depthTexture } }, vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }', fragmentShader: 'uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = vec4(vec3(texture2D(t, vUv).x < .9999 ? 1. : 0.), 1.); }' });
const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), dm); q.frustumCulled = false; const s2 = new THREE.Scene(); s2.add(q);
renderer.setRenderTarget(null); renderer.render(s2, cam);
window.RESULT = { semi, opaque, depthSemi: px(75, 100)[0] > 128, depthSky: px(200, 20)[0] > 128 };`);
  const want = [42, 45, 82].map((c, i) => 0.6 * c + 0.4 * [156, 143, 216][i]);   // 0.6 墨色 + 0.4 天空
  r.semi.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 3, `半透明处 ${r.semi} 应约为 ${want.map(Math.round)}`));
  assert.deepEqual(r.opaque, [42, 45, 82]);
  assert.equal(r.depthSemi, true, 'alpha ≥ cut 处仍写深度（Kuwahara 按它给前景小笔触）'); assert.equal(r.depthSky, false);
});

gpuTest('R31 bloom：同一个亮斑在 1040 与 2080 高的光晕剖面一致（相对画高）', async () => {
  const r = await run('r31', `
import * as THREE from 'three';
import { createFullscreen, renderTarget } from '/engine/look/pass.js';
import { createBloom } from '/engine/look/bloom.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64);
const fx = createFullscreen(renderer);
const DISC = fx.material('uniform vec2 uRes; varying vec2 vUv; void main(){ vec2 p = (vUv - .5) * uRes / uRes.y; gl_FragColor = vec4(vec3(length(p) < .01 ? 6. : 0.), 1.); }', { uRes: { value: new THREE.Vector2() } });
const COPY = fx.material('uniform sampler2D t; varying vec2 vUv; void main(){ gl_FragColor = vec4(texture2D(t, vUv).rgb, 1.); }', { t: { value: null } });
function prof(W, H) {
  const src = renderTarget(W, H); DISC.uniforms.uRes.value.set(W, H); fx.draw(DISC, src);
  const b = createBloom(fx, { refHeight: 1080 }); b.resize(W, H);
  COPY.uniforms.t.value = b.render(src.texture, { threshold: .72, knee: .25, radius: .65 });
  const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType }); fx.draw(COPY, rt);
  const row = new Float32Array(W * 4); renderer.readRenderTargetPixels(rt, 0, H >> 1, W, 1, row);
  const at = r => row[Math.min(W - 1, Math.round(W / 2 + r * H)) * 4];
  let eOut = 0; for (let x = W / 2; x < W; x++) if ((x - W / 2) / H > .1) eOut += row[x * 4] / H;
  return { c: at(0), r10: at(.1), r25: at(.25), r35: at(.35), eOut };
}
window.RESULT = { a: prof(1920, 1040), b: prof(3840, 2080) };`, { timeout: 180000 });
  for (const k of ['c', 'r10', 'r25', 'r35', 'eOut']) {
    const ratio = r.b[k] / r.a[k];
    assert.ok(ratio > .9 && ratio < 1.12, `${k}：2080 / 1040 = ${ratio.toFixed(3)}（修改前中心 1.45、0.25H 处 0.03、0.35H 处 0）`);
  }
});

gpuTest('R32 原生 4K：纸纹与颗粒缩回 1040 后与 1040 直出一致（同样的纹理、同样的幅度）', async () => {
  const r = await run('r32', `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64); renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#8a7fb8');
const cam = new THREE.PerspectiveCamera(30, 1920 / 1040, 1, 100);
async function shot(W, H, p) {
  const look = createLook(renderer, W, H, { paperUrl: '/assets/plates/paper.png' }); await look.ready;
  const rt = new THREE.WebGLRenderTarget(W, H);
  look.render(scene, cam, { t: 1, outline: false, kuwahara: false, bloom: false, grade: false, vignette: 0, ...p, target: rt });
  const b = new Uint8Array(W * H * 4); renderer.readRenderTargetPixels(rt, 0, 0, W, H, b); rt.dispose(); look.dispose();
  const L = new Float32Array(W * H); for (let i = 0; i < W * H; i++) L[i] = b[i * 4 + 1]; return L;
}
const down2 = (A, W, H) => { const w = W / 2, h = H / 2, o = new Float32Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = 2 * y * W + 2 * x; o[y * w + x] = (A[i] + A[i + 1] + A[i + W] + A[i + W + 1]) / 4; } return o; };
function st(a, b) { const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n; let va = 0, vb = 0, cv = 0; for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; va += x * x; vb += y * y; cv += x * y; } return { sa: Math.sqrt(va / n), sb: Math.sqrt(vb / n), corr: cv / Math.sqrt(va * vb) }; }
const out = {};
for (const [k, p] of [['paper', { paper: { strength: .14 }, grain: 0 }], ['grain', { paper: false, grain: .65 }]]) out[k] = st(await shot(1920, 1040, p), down2(await shot(3840, 2080, p), 3840, 2080));
window.RESULT = out;`, { timeout: 240000 });
  assert.ok(r.paper.corr > .95, `纸纹相关 ${r.paper.corr.toFixed(3)}（修改前约 0）`);
  assert.ok(r.grain.corr > .99, `颗粒相关 ${r.grain.corr.toFixed(3)}`);
  assert.ok(Math.abs(r.grain.sb / r.grain.sa - 1) < .03, `颗粒幅度比 ${(r.grain.sb / r.grain.sa).toFixed(3)}（修改前 0.5）`);
});

gpuTest('R33 卡通材质接 engine/look 的 ID 图：translucent 是软遮挡，noId 不挡线', async () => {
  const r = await run('r33', `
import * as THREE from 'three';
import { toonKind } from '/engine/shade/toon.js';
import { createIdPass } from '/engine/look/ids.js';
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const kind = toonKind({ name: 'gpu33' }), ids = createIdPass(renderer);
const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType) });
function idAt(front) {
  const scene = new THREE.Scene(), back = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshBasicMaterial()); back.userData.outline = true; scene.add(back);
  front.position.z = 1; scene.add(front); renderer.setRenderTarget(null); renderer.render(scene, cam); ids.render(scene, cam, rt);
  const b = new Float32Array(4); renderer.readRenderTargetPixels(rt, W / 2, H / 2, 1, 1, b); return Array.from(b);
}
const plane = o => { const m = kind.make({ color: '#ff8040', ...o }), mesh = new THREE.Mesh(new THREE.PlaneGeometry(.8, .8), m); kind.bind(mesh, m, { outline: false }); return mesh; };
window.RESULT = { translucent: idAt(plane({ translucent: true, opacity: .5 })), noId: idAt(plane({ noId: true })) };`);
  r.translucent.forEach((v, i) => assert.ok(Math.abs(v - [1, 0, 1, .5][i]) < 1e-3, `translucent 读回 ${r.translucent}（修改前 1, 0.108, 0.526, 1）`));
  assert.deepEqual(r.noId, [1, 0, 1, 1], `noId 读回 ${r.noId}（修改前 0,0,0,0 实心挡线）`);
});

gpuTest('R33 回归 noId 只管材质自己：挂在下面的普通实心子网格照常挡线 / 继承描边，多材质只跳过 noId 那一组', async () => {
  const r = await run('r33c', `
import * as THREE from 'three';
import { toonKind } from '/engine/shade/toon.js';
import { createIdPass } from '/engine/look/ids.js';
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const kind = toonKind({ name: 'gpu33c' }), ids = createIdPass(renderer);
const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType) });
const at = (x, y) => { const b = new Float32Array(4); renderer.readRenderTargetPixels(rt, x, y, 1, 1, b); return Array.from(b); };
const draw = s => { renderer.setRenderTarget(null); renderer.render(s, cam); ids.render(s, cam, rt); };
// 描边底板（ID 1）铺满画面；前面摆要测的东西
const base = () => { const s = new THREE.Scene(), back = new THREE.Mesh(new THREE.PlaneGeometry(1.8, 1.8), new THREE.MeshBasicMaterial()); back.userData.outline = true; s.add(back); return s; };
// noId 卡通父网格在左上（世界 -0.5, 0.5 → 像素 16, 48），普通不透明子网格挂在它下面、落在画面中心（像素 32, 32）
function family(outline) {
  const s = base(), m = kind.make({ noId: true }), parent = kind.bind(new THREE.Mesh(new THREE.PlaneGeometry(.4, .4), m), m, { outline });
  parent.position.set(-.5, .5, 1); s.add(parent);
  const child = new THREE.Mesh(new THREE.PlaneGeometry(.4, .4), new THREE.MeshBasicMaterial({ color: 0x336699 })); child.position.set(.5, -.5, 0); parent.add(child);
  draw(s); return { parent: at(16, 48), child: at(32, 32) };
}
// 一张面片两组材质：左上三角（像素 24, 40）是 noId 卡通材质，右下三角（像素 40, 24）是普通材质
// 软遮挡那组让 noId 材质也透明：它进透明队列、排在底板之后画，修改前沿用自身材质按软遮挡画，能读出差别
function multi(other, nOpts = {}) {
  const s = base(), g = new THREE.PlaneGeometry(1, 1); g.addGroup(0, 3, 0); g.addGroup(3, 3, 1);
  const mesh = new THREE.Mesh(g, [kind.make({ noId: true, ...nOpts }), other]); mesh.position.z = 1; s.add(mesh);
  draw(s); return { noId: at(24, 40), other: at(40, 24) };
}
window.RESULT = { off: family(false), on: family(true), solid: multi(new THREE.MeshBasicMaterial()),
  soft: multi(new THREE.MeshBasicMaterial({ transparent: true, opacity: .5 }), { transparent: true }) };`);
  const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-3, `${what} 读回 ${a}，应为 ${b}`));
  near(r.off.parent, [1, 0, 1, 1], 'outline:false 的 noId 父网格（不挡线，透出底板）');
  near(r.off.child, [0, 0, 0, 0], '它下面的普通实心子网格（实心挡线；上一轮 1,0,1,1 被跳过）');
  near(r.on.parent, [1, 0, 1, 1], 'outline:true 的 noId 父网格（自己不描边；修改前 2,0,1,1）');
  near(r.on.child, [2, 0, 1, 1], '它下面的子网格（照常继承描边拿到 ID 2；上一轮 1,0,1,1 被跳过）');
  near(r.solid.noId, [1, 0, 1, 1], '多材质 noId 组（修改前 0,0,0,0 实心挡线）');
  near(r.solid.other, [0, 0, 0, 0], '多材质普通组（实心挡线）');
  near(r.soft.noId, [1, 0, 1, 1], '多材质 noId 组，另一组软遮挡（修改前沿用自身材质按软遮挡画，alpha 压成 0：1,0,1,0）');
  near(r.soft.other, [1, 0, 1, .5], '多材质软遮挡组（alpha 0.5 半挡）');
});

gpuTest('R34 / R36 弯曲：四种形式的 rigid 模式都能编译且与 JS 镜像对位；两套弯曲进同一个实例化材质；preBend 不带换行', async () => {
  const r = await run('r34', `
import * as THREE from 'three';
import * as B from '/engine/form/bend.js';
import { toonKind } from '/engine/shade/toon.js';
import { createIdPass } from '/engine/look/ids.js';
const W = 200, H = 200, renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true }); renderer.setPixelRatio(1); renderer.setSize(W, H); renderer.shadowMap.enabled = true;
let bad = 0; renderer.debug.onShaderError = () => bad++;
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const gl = renderer.getContext();
function draw(scene) { renderer.setRenderTarget(null); renderer.setClearColor(0, 1); renderer.render(scene, cam); const px = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let n = 0, sx = 0, sy = 0, h = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const k = (y * W + x) * 4; h = (h * 31 + px[k]) >>> 0; if (px[k] + px[k + 1] + px[k + 2] > 0) { n++; sx += x + .5; sy += y + .5; } }
  return { n, cx: n ? sx / n / W * 2 - 1 : 0, cy: n ? sy / n / H * 2 - 1 : 0, h }; }
const F = { pitchWave: ['T', 'Amp', 'Wave', 'Omega', 'HalfL'], pitchYawWave: ['T', 'Amp', 'AmpZ', 'Wave', 'Omega', 'HalfL', 'PhZ'], pitchYawLinearWave: ['T', 'Amp', 'AmpZ', 'Wave', 'Omega', 'HalfL', 'PhZ'], frameWave: ['T', 'AmpY', 'AmpZ', 'Wave', 'Omega', 'HalfL', 'PhY'] };
const V = { T: .7, Amp: .35, AmpY: .35, AmpZ: .3, Wave: 1, Omega: 2, HalfL: 1, PhZ: .5, PhY: .3 };
const rigid = {}; let i = 0;
for (const [name, keys] of Object.entries(F)) {
  const p = 'gq' + (i++), u = 'u' + p[0].toUpperCase() + p.slice(1), f = B[name](p), U = {}; for (const k of keys) U[u + k] = { value: V[k] };
  const b0 = bad, hk = f.modeHooks(U, { mode: 'rigid' }), kind = toonKind({ name: 'gpu34' + name }), mat = kind.make({ uniforms: U, side: THREE.DoubleSide, ...hk });
  const P = new THREE.Vector3(-.55, .15, .1), ax = -.65, g = new THREE.PlaneGeometry(.03, .03); g.translate(P.x, P.y, P.z);
  g.setAttribute('aAnchor', new THREE.Float32BufferAttribute(new Array(g.attributes.position.count).fill(ax), 1));
  const mesh = new THREE.Mesh(g, mat); kind.bind(mesh, mat); mesh.userData.outlineVertex = hk.outlineVertex;
  const scene = new THREE.Scene(); scene.add(mesh); const L = new THREE.DirectionalLight(); L.position.set(1, 2, 3); L.castShadow = true; scene.add(L);
  const d = draw(scene); mesh.userData.outline = true;
  createIdPass(renderer).render(scene, cam, new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType) }));
  const e = f.js(U).rigid(P, ax, V.T, new THREE.Vector3());
  rigid[name] = { errors: bad - b0, pixels: d.n, dx: d.cx - e.x, dy: d.cy - e.y };
}
const Up = (p, a) => { const u = 'u' + p[0].toUpperCase() + p.slice(1); return { [u + 'T']: { value: .5 }, [u + 'Amp']: { value: a }, [u + 'Wave']: { value: 1 }, [u + 'Omega']: { value: 2 }, [u + 'HalfL']: { value: 1 } }; };
const join = (a, b) => { const o = {}; for (const k of ['vertexPars', 'vertexMainStart', 'vertexBegin', 'vertexNormal']) o[k] = (a[k] || '') + '\\n' + (b[k] || ''); return o; };
const geo = new THREE.BoxGeometry(.3, .3, .3), kind2 = toonKind({ name: 'gpu36' });
const inst = m => { const im = new THREE.InstancedMesh(geo, m, 2); im.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-.5, 0, 0)); im.setMatrixAt(1, new THREE.Matrix4().makeTranslation(.5, 0, 0)); const s = new THREE.Scene(); s.add(im); return s; };
const b1 = bad;
const two = draw(inst(kind2.make({ uniforms: { ...Up('aa', .3), ...Up('bb', .2) }, ...join(B.pitchWave('aa').hooks(), B.pitchWave('bb').hooks()) })));
const twoZero = draw(inst(kind2.make({ uniforms: { ...Up('aa', .3), ...Up('bb', 0) }, ...join(B.pitchWave('aa').hooks(), B.pitchWave('bb').hooks()) })));
const single = draw(inst(kind2.make({ uniforms: Up('aa', .3), ...B.pitchWave('aa').hooks() })));
const nl = (() => { const s = new THREE.Scene(); s.add(new THREE.Mesh(new THREE.PlaneGeometry(.3, .3), kind2.make({ uniforms: Up('cc', .2), ...B.pitchWave('cc').hooks({ preBend: 'transformed.x += 0.0;', extraNormal: 'objectNormal = objectNormal;' }) }))); return draw(s); })();
window.RESULT = { rigid, two: two.n, twoZeroHash: twoZero.h, singleHash: single.h, twoErrors: bad - b1, noNewline: nl.n };`, { w: 200, h: 200 });
  for (const [name, v] of Object.entries(r.rigid)) {
    assert.equal(v.errors, 0, `${name} rigid 编译失败（修改前 pitchWave 等三种各 3 个程序报 BendRigid 未定义）`);
    assert.ok(v.pixels > 0, `${name} 画出来了`);
    assert.ok(Math.abs(v.dx) < .01 && Math.abs(v.dy) < .01, `${name} GPU 与 JS rigid 对位：${v.dx.toFixed(4)}, ${v.dy.toFixed(4)}`);
  }
  assert.equal(r.twoErrors, 0); assert.ok(r.two > 0, '两套弯曲的实例化网格画出来了（修改前宏重定义、整批不画）');
  assert.equal(r.twoZeroHash, r.singleHash, '第二套振幅为 0 时与单套逐像素相同（逐层复合）');
  assert.ok(r.noNewline > 0, 'preBend / extraNormal 不带换行也能编译');
});

gpuTest('R37 壁画层：本像素的结果不受相邻像素 toonMuralK 是否为 0 影响（导数在一致控制流里）', async () => {
  const r = await run('r37', `
import * as THREE from 'three';
import { muralLayer } from '/engine/shade/surface.js';
import { NOISE_GLSL } from '/engine/shade/noise.glsl.js';
const W = 128, H = 128, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const mat = new THREE.ShaderMaterial({ uniforms: { ...muralLayer.uniforms({ ...muralLayer.defaults, muralAmt: 1 }), uPattern: { value: 0 } }, depthTest: false,
  vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0., 1.); }',
  fragmentShader: muralLayer.pars + NOISE_GLSL + 'uniform float uPattern;\\nvoid main(){ vec4 diffuseColor = vec4(.55, .42, .33, 1.); vec3 vToonObj = vec3(gl_FragCoord.xy * .37, 2.);\\n' + muralLayer.vars + 'if (uPattern > .5 && mod(floor(gl_FragCoord.x), 2.) > .5) toonMuralK = 0.;\\n' + muralLayer.post + 'gl_FragColor = diffuseColor; }' });
const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat); q.frustumCulled = false; const scene = new THREE.Scene(); scene.add(q);
const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
const read = p => { mat.uniforms.uPattern.value = p; renderer.setRenderTarget(rt); renderer.render(scene, new THREE.Camera()); const b = new Float32Array(W * H * 4); renderer.readRenderTargetPixels(rt, 0, 0, W, H, b); return b; };
const A = read(0), Bm = read(1); let changed = 0, keep = 0;
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const k = (y * W + x) * 4; const d = Math.max(Math.abs(A[k] - Bm[k]), Math.abs(A[k + 1] - Bm[k + 1]), Math.abs(A[k + 2] - Bm[k + 2]));
  if (x % 2 === 0) { if (d > 1e-6) changed++; } else if (Math.abs(Bm[k] - .55) < 1e-6 && Math.abs(Bm[k + 2] - .33) < 1e-6) keep++; }
window.RESULT = { changed, keep, total: W * H / 2 };`, { w: 128, h: 128 });
  assert.equal(r.changed, 0, `K > 0 的像素被邻列拖变了 ${r.changed} 个（修改前是全部）`);
  assert.equal(r.keep, r.total, 'K = 0 的像素不改色');
});

gpuTest('R40 / R42 ID 图：材质不可见的物体不挡线、不描边；反复 createLook → dispose 不漏 ID 程序，不删共享全屏几何', async () => {
  const r = await run('r40', `
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { createIdPass } from '/engine/look/ids.js';
import { createLook } from '/engine/look/index.js';
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const rt = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthTexture: new THREE.DepthTexture(W, H, THREE.FloatType) });
const ids = createIdPass(renderer);
const read = s => { ids.render(s, cam, rt); const b = new Float32Array(4); renderer.readRenderTargetPixels(rt, W / 2, H / 2, 1, 1, b); return Array.from(b); };
const scene = new THREE.Scene(), back = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 1.6), new THREE.MeshBasicMaterial()); back.userData.outline = true; scene.add(back);
const ghost = new THREE.Mesh(new THREE.BoxGeometry(.6, .6, .6), new THREE.MeshBasicMaterial({ visible: false })); ghost.position.z = 1; scene.add(ghost);
const ghostId = read(scene);
let shared = 0; new FullScreenQuad(new THREE.MeshBasicMaterial())._mesh.geometry.addEventListener('dispose', () => shared++);
const s2 = new THREE.Scene(); for (let i = 0; i < 6; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(.2, .2, .2), new THREE.MeshBasicMaterial()); m.position.x = -.8 + i * .3; m.userData.outline = true; s2.add(m); }
const pc = new THREE.PerspectiveCamera(40, 1, .1, 20); pc.position.set(0, 0, 3); pc.updateMatrixWorld();
const used = [];
for (let k = 0; k < 3; k++) { const look = createLook(renderer, W, H, {}); await look.ready; look.render(s2, pc, { t: 0, target: new THREE.WebGLRenderTarget(W, H) }); look.dispose(); used.push(renderer.info.programs.reduce((a, p) => a + p.usedTimes, 0)); }
window.RESULT = { ghostId, used, shared };`, { w: 64, h: 64 });
  assert.deepEqual(r.ghostId, [1, 0, 1, 1], `隐形盒子挡在前面时读回 ${r.ghostId}（修改前 0,0,0,0）`);
  assert.equal(r.used[2], r.used[0], `程序引用数 ${r.used}（修改前每轮 +6）`);
  assert.equal(r.shared, 0, 'look.dispose 不再删 three 全局共享的全屏几何');
});

gpuTest('R43 程序化纸纹：画面小于 128 像素也量得到中性点；1040 与 2080 的中性点一致', async () => {
  const r = await run('r43', `
import * as THREE from 'three';
import { createFullscreen } from '/engine/look/pass.js';
import { createPaper } from '/engine/look/paper.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64);
const fx = createFullscreen(renderer), out = {};
for (const [w, h] of [[160, 96], [127, 720], [1920, 1040], [3840, 2080]]) {
  const p = createPaper(fx, renderer, { refHeight: 1080 }); p.resize(w, h); p.prepare();
  const b = new Uint8Array(w * h * 4); renderer.readRenderTargetPixels(p.target, 0, 0, w, h, b); let s = 0; for (let i = 0; i < b.length; i += 4) s += b[i] / 255;
  out[w + 'x' + h] = { mid: p.layer({ strength: .12 }).mid, mean: s / (w * h) }; p.dispose();
}
window.RESULT = out;`, { timeout: 180000 });
  for (const [k, v] of Object.entries(r)) assert.ok(Math.abs(v.mid - v.mean) < .005, `${k}：中性点 ${v.mid.toFixed(4)}，整幅均值 ${v.mean.toFixed(4)}（修改前小画面是 0）`);
  assert.ok(Math.abs(r['1920x1040'].mid - r['3840x2080'].mid) < .002, '换分辨率中性点不漂（修改前 0.529 / 0.538）');
});

gpuTest('R35 墨线：宽线、farScale > 1 时在 2080 高与 1040 高的线宽占画高一致（圆头笔不被搜索窗截掉）', async () => {
  const r = await run('r35', `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64);
const scene = new THREE.Scene(), sq = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: '#888' })); sq.userData.outline = true; sq.position.z = -5; scene.add(sq);
async function lw(W, H, ol) {
  const cam = new THREE.OrthographicCamera(-W / H, W / H, 1, -1, .1, 100), look = createLook(renderer, W, H, { ss: 2 }); await look.ready;
  look.render(scene, cam, { t: 0, outline: { wobble: 0, breakup: 0, pressure: 0, near: 1, far: 2, ...ol }, kuwahara: false, bloom: false, paper: false, vignette: 0, grain: 0, target: new THREE.WebGLRenderTarget(W, H) });
  const L = look.targets.line, b = new Uint8Array(L.width * 4); renderer.readRenderTargetPixels(L, 0, L.height >> 1, L.width, 1, b);
  let s = 0; for (let x = 0; x < L.width / 2; x++) s += b[x * 4] / 255; look.dispose(); return s / 2 / H;
}
// 软件渲染下宽度取高度的 0.75 倍（方块仍整块在画面里，线宽只按画高标定）：像素量降到 4 成，2080 / 1040 的比较不变
const SOFT = ${soft}, wOf = h => SOFT ? h * 3 / 4 : h * 24 / 13;
const out = {}; for (const [k, ol] of Object.entries({ w6: { width: 6, farScale: 1 }, far3: { width: 2.6, farScale: 3 } })) out[k] = (await lw(wOf(2080), 2080, ol)) / (await lw(wOf(1040), 1040, ol));
window.RESULT = out;`, { timeout: 180000 });
  for (const [k, v] of Object.entries(r)) assert.ok(Math.abs(v - 1) < .02, `${k}：2080 / 1040 线宽比 ${v.toFixed(3)}（修改前 w6 为 0.735、far3 为 0.833）`);
});

// CRAFT-12 的新选项（默认都关）：纸纹锚点跟着画面里的一点走；scaleMode 'refHeight' 让图片纸纹在非整数倍画幅上相对画高一样大
const PAPER_PROBE = `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64); renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#8a7fb8');
const cam = new THREE.PerspectiveCamera(30, 1, 1, 100);
async function lum(W, H, paper) {
  const look = createLook(renderer, W, H, { paperUrl: '/assets/plates/paper.png' }); await look.ready;
  const rt = new THREE.WebGLRenderTarget(W, H);
  look.render(scene, cam, { t: 1, outline: false, kuwahara: false, bloom: false, grade: false, vignette: 0, grain: 0, paper, target: rt });
  const b = new Uint8Array(W * H * 4); renderer.readRenderTargetPixels(rt, 0, 0, W, H, b); rt.dispose(); look.dispose();
  const L = new Float32Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) L[y * W + x] = b[((H - 1 - y) * W + x) * 4 + 1];   // 行序翻成左上为原点
  return L;
}
// a 平移 (dx, dy) 后与 b 的差（只看两者都在画内的部分）：返回平均绝对差
function shiftErr(a, b, W, H, dx, dy) { let s = 0, n = 0; for (let y = 8; y < H - 8; y++) for (let x = 8; x < W - 8; x++) { const xs = x - dx, ys = y - dy; if (xs < 0 || ys < 0 || xs >= W || ys >= H) continue; s += Math.abs(b[y * W + x] - a[ys * W + xs]); n++; } return s / n; }
`;

gpuTest('R61 纸纹锚点：锚点在屏幕上平移 (dx, dy) 时纸纹整块跟着平移（误差 < 1 像素），不写锚点的纸纹钉在屏幕上', async () => {
  const r = await run('r61', PAPER_PROBE + `
const W = 320, H = 240, base = { strength: 0.6, scale: 1 };
const ref = await lum(W, H, { ...base, anchor: { pos: [160, 120], origin: [160, 120], zoom: 1 } });
const still = await lum(W, H, base);
const moved = await lum(W, H, { ...base, anchor: { pos: [167, 116], origin: [160, 120], zoom: 1 } });
const best = []; for (let dy = -6; dy <= 2; dy++) for (let dx = 4; dx <= 10; dx++) best.push([shiftErr(ref, moved, W, H, dx, dy), dx, dy]);
best.sort((a, b) => a[0] - b[0]);
let sd = 0, m = 0; for (const v of ref) m += v; m /= ref.length; for (const v of ref) sd += (v - m) ** 2; sd = Math.sqrt(sd / ref.length);
window.RESULT = { same: shiftErr(ref, still, W, H, 0, 0), best: best[0], second: best[1], unshifted: shiftErr(ref, moved, W, H, 0, 0), sd };`, { w: 64, h: 64 });
  assert.ok(r.sd > 2, `纸纹要看得出来（亮度标准差 ${r.sd.toFixed(2)}）`);
  assert.ok(r.same < 1e-9, `锚点在铺纸那一点（pos = origin, zoom = 1）时与不写锚点逐像素相同：${r.same}`);
  assert.deepEqual(r.best.slice(1), [7, -4], `纸纹位移 = 锚点位移 (7, −4)，实际最佳 ${r.best.slice(1)}`);
  assert.ok(r.best[0] < 0.6 && r.best[0] * 3 < r.unshifted, `平移后对齐的残差 ${r.best[0].toFixed(3)}（不平移 ${r.unshifted.toFixed(2)}）`);
});

// CRAFT-12 验收「开启 anchor 后，推镜段纸纹位移与锚层误差 ≤ 1px」：R61 只验了平移，这里验推镜（锚点处放大 + 平移）
gpuTest('R64 纸纹锚点推镜：锚点处放大 1.5 倍并平移时，纸纹绕锚点等比放大、跟着走（位置误差 ≤ 1 像素）', async t => {
  const r = await run('r64', PAPER_PROBE + `
const W = 320, H = 240, base = { strength: 0.6, scale: 1 }, Z = 1.5, P = [171, 113], O = [160, 120];
const ref = await lum(W, H, { ...base, anchor: { pos: O, origin: O, zoom: 1 } });
const pushed = await lum(W, H, { ...base, anchor: { pos: P, origin: O, zoom: Z } });
function bil(A, x, y) { const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, g = (i, j) => A[j * W + i]; return (g(x0, y0) * (1 - fx) + g(x0 + 1, y0) * fx) * (1 - fy) + (g(x0, y0 + 1) * (1 - fx) + g(x0 + 1, y0 + 1) * fx) * fy; }
// 推镜后像素中心 c 在铺纸那一帧的位置 = (c − 锚点) / z + origin（左上为原点，像素中心 +0.5）；只看映射回去仍离边 8 像素以内的部分
function err(px, py, z) { let s = 0, n = 0; for (let y = 8; y < H - 8; y++) for (let x = 8; x < W - 8; x++) { const rx = (x + .5 - px) / z + O[0] - .5, ry = (y + .5 - py) / z + O[1] - .5; if (rx < 8 || ry < 8 || rx > W - 9 || ry > H - 9) continue; s += Math.abs(pushed[y * W + x] - bil(ref, rx, ry)); n++; } return s / n; }
const grid = []; for (let dy = -3; dy <= 3; dy += .5) for (let dx = -3; dx <= 3; dx += .5) grid.push([err(P[0] + dx, P[1] + dy, Z), dx, dy]);
grid.sort((a, b) => a[0] - b[0]);
window.RESULT = { best: grid[0], noZoom: err(P[0], P[1], 1), wrongZoom: err(P[0], P[1], 1.25), pinned: err(O[0], O[1], 1) };`, { w: 64, h: 64 });
  t.diagnostic(`R64 最佳对位偏差 (${r.best[1]}, ${r.best[2]}) 像素、残差 ${r.best[0].toFixed(3)}；只平移不放大 ${r.noZoom.toFixed(2)}、放大量写错（1.25）${r.wrongZoom.toFixed(2)}、纸钉在屏幕上 ${r.pinned.toFixed(2)}`);
  assert.ok(Math.hypot(r.best[1], r.best[2]) <= 1, `推镜后纸纹的对位偏差 (${r.best[1]}, ${r.best[2]}) 超过 1 像素`);
  for (const k of ['noZoom', 'wrongZoom', 'pinned']) assert.ok(r.best[0] * 3 < r[k], `按锚点放大对位的残差 ${r.best[0].toFixed(3)} 要明显小于 ${k} 的 ${r[k].toFixed(2)}`);
});

gpuTest('R62 纸纹 scaleMode：refHeight 下 1440 高与 1080 高的纸纹平铺尺寸相对画高一致；默认 pixel 按整数倍（与以前相同）', async () => {
  const r = await run('r62', `
import * as THREE from 'three';
import { createPaper } from '/engine/look/paper.js';
import { createFullscreen } from '/engine/look/pass.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64);
const fx = createFullscreen(renderer), paper = createPaper(fx, renderer, { url: '/assets/plates/paper.png' }); await paper.ready;
const out = {};
for (const H of [1080, 1440, 2160]) {
  const k = H / 1080, kp = Math.max(1, Math.round(k));
  const px = paper.layer({ strength: .12, scale: 1 }, kp, k), rh = paper.layer({ strength: .12, scale: 1, scaleMode: 'refHeight' }, kp, k);
  out[H] = { pixel: px.w / H, ref: rh.w / H, anchor: 'anchor' in px, pxTexels: 'texels' in px, texels: rh.texels };
}
let bad = null; try { paper.layer({ strength: .1, scaleMode: 'zoom' }, 1, 1); } catch (e) { bad = String(e.message); }
window.RESULT = { out, bad };`, { w: 64, h: 64 });
  const { out, bad } = r;
  assert.ok(Math.abs(out[1440].ref / out[1080].ref - 1) < 1e-9 && Math.abs(out[2160].ref / out[1080].ref - 1) < 1e-9, `refHeight：平铺尺寸 / 画高 一致 ${JSON.stringify(out)}`);
  assert.ok(Math.abs(out[1440].pixel / out[1080].pixel - 1080 / 1440) < 1e-9, 'pixel（默认）：1440 高按整数倍 1，纸纹相对画面变细（与以前相同）');
  assert.ok(Math.abs(out[2160].pixel / out[1080].pixel - 1) < 1e-9, 'pixel：2160 高按整数倍 2，与 1080 相对一致（R32）');
  assert.ok(!out[1080].anchor, '不写锚点时 layer 的结果不带 anchor 字段（走默认着色器）');
  for (const H of [1080, 1440, 2160]) {
    assert.equal(out[H].pxTexels, false, 'pixel 模式不带 texels（compose 用默认着色器，与以前逐像素相同）');
    assert.deepEqual(out[H].texels, [1024, 1024], 'refHeight 模式带纸纹图的像素数，compose 据此按面积取样（R63）');
  }
  assert.match(bad || '', /scaleMode 只能是 pixel \/ refHeight/);
});


// CRAFT-12 的验收：新模式（纸纹 scaleMode 'refHeight' + 颗粒 size）下，同一平涂区 1080 直出与高分辨率缩回 1080 的高频能量差 ≤ 3%。
// 高频能量 = 亮度减 5×5 盒模糊后的标准差（审计 CRAFT-12 的量法）；缩回 1080 用按面积的盒滤波（2160 → 1080 就是 2×2 平均）。
const HF_PROBE = `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(64, 64); renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#8a7fb8');   // 平涂区：整幅一个颜色，只剩纸纹与颗粒
const cam = new THREE.PerspectiveCamera(30, 1, 1, 100);
async function lum(W, H, p) {
  const look = createLook(renderer, W, H, { paperUrl: '/assets/plates/paper.png', ss: 1 }); await look.ready;
  const rt = new THREE.WebGLRenderTarget(W, H);
  look.render(scene, cam, { t: 1, outline: false, kuwahara: false, bloom: false, grade: false, vignette: 0, ...p, target: rt });
  const b = new Uint8Array(W * H * 4); renderer.readRenderTargetPixels(rt, 0, 0, W, H, b); rt.dispose(); look.dispose();
  const L = new Float32Array(W * H); for (let i = 0; i < W * H; i++) L[i] = .2126 * b[i * 4] + .7152 * b[i * 4 + 1] + .0722 * b[i * 4 + 2]; return L;
}
// 按面积重采样（可缩可放）：目标像素 = 它在源图上盖住的各像素按重叠长度加权（逐轴）
function axisW(N, n) { const s = N / n, w = []; for (let j = 0; j < n; j++) { const a = j * s, b = a + s, r = []; for (let x = Math.floor(a); x < Math.ceil(b - 1e-9); x++) { const o = Math.min(b, x + 1) - Math.max(a, x); if (o > 1e-9) r.push([x, o / s]); } w.push(r); } return w; }
function resample(A, W, H, w, h) {
  const wx = axisW(W, w), wy = axisW(H, h), T = new Float32Array(w * H), O = new Float32Array(w * h);
  for (let y = 0; y < H; y++) for (let j = 0; j < w; j++) { let s = 0; for (const [x, k] of wx[j]) s += A[y * W + x] * k; T[y * w + j] = s; }
  for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) { let s = 0; for (const [y, k] of wy[i]) s += T[y * w + j] * k; O[i * w + j] = s; }
  return O;
}
function hf(L, w, h, m = 8) { let s = 0, s2 = 0, n = 0; for (let y = m; y < h - m; y++) for (let x = m; x < w - m; x++) { let b = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) b += L[(y + dy) * w + x + dx]; const d = L[y * w + x] - b / 25; s += d; s2 += d * d; n++; } const mu = s / n; return Math.sqrt(s2 / n - mu * mu); }
function corr(a, b) { const n = a.length; let ma = 0, mb = 0; for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; } ma /= n; mb /= n; let va = 0, vb = 0, cv = 0; for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; va += x * x; vb += y * y; cv += x * y; } return cv / Math.sqrt(va * vb); }
`;

gpuTest('R63 纸纹 refHeight + 颗粒 size：原生 4K 缩回 1080 与 1080 直出的高频能量差 ≤ 3%；1440 上颗粒 size 3 等比、纸纹不比理想放大多损失', async t => {
  const r = await run('r63', HF_PROBE + `
const w = 540, h = 1080, out = {};   // 宽取高的一半：结论只跟画高有关，像素量省一半
const PAPER = { strength: .14, scaleMode: 'refHeight' };
const CASES = { new1: { paper: PAPER, grain: { amount: .65, size: 1 } }, new3: { paper: PAPER, grain: { amount: .65, size: 3 } },
  grain3: { paper: false, grain: { amount: .65, size: 3 } }, paper: { paper: PAPER, grain: 0 }, legacy: { paper: { strength: .14 }, grain: .65 } };
const HS = { new1: [2160], new3: [2160, 1440], grain3: [1440], paper: [2160, 1440], legacy: [2160] };
for (const [k, p] of Object.entries(CASES)) {
  const a = await lum(w, h, p), o = { hf1080: hf(a, w, h) };
  for (const H of HS[k]) { const W = H / 2, B = resample(await lum(W, H, p), W, H, w, h); o[H] = { r: hf(B, w, h) / o.hf1080, c: corr(a, B) }; }
  // 1440 的理想：把 1080 直出按面积放大到 1440 再缩回（整像素画面在非整数倍上能做到的最好），纸纹不该比它多损失
  if (k === 'paper') o.ideal1440 = hf(resample(resample(a, w, h, 720, 1440), 720, 1440, w, h), w, h) / o.hf1080;
  out[k] = o;
}
window.RESULT = out;`, { w: 64, h: 64, timeout: 240000 });
  const pct = v => `${((v - 1) * 100).toFixed(1)}%`;
  // 实测值写进测试输出（node --test 的诊断行），复核不用另写探针
  for (const [k, o] of Object.entries(r)) {
    const parts = Object.entries(o).filter(([H]) => /^\d+$/.test(H)).map(([H, v]) => `${H} 缩回 1080 高频 ${pct(v.r)}、相关 ${v.c.toFixed(4)}`);
    t.diagnostic(`R63 ${k}：${parts.join('；')}${o.ideal1440 ? `；1440 理想放大 ${pct(o.ideal1440)}` : ''}`);
  }
  for (const k of ['new1', 'new3', 'paper']) {
    assert.ok(Math.abs(r[k][2160].r - 1) <= .03, `${k}：2160 缩回 1080 的高频能量 ${pct(r[k][2160].r)}（双线性取样纸纹时 −6% 到 −20%）`);
    assert.ok(r[k][2160].c > .99, `${k}：2160 缩回 1080 与 1080 直出相关 ${r[k][2160].c.toFixed(4)}`);
  }
  assert.ok(Math.abs(r.grain3[1440].r - 1) <= .03 && r.grain3[1440].c > .99, `颗粒 size 3（1080 / 1440 上 3 / 4 像素）：1440 缩回 1080 ${pct(r.grain3[1440].r)}，相关 ${r.grain3[1440].c.toFixed(4)}`);
  assert.ok(r.paper.ideal1440 < .97, `1440 的理想放大本身就损失高频（${pct(r.paper.ideal1440)}）：整像素画面做不到逐像素等比，所以 1440 只比理想`);
  assert.ok(Math.abs(r.paper[1440].r / r.paper.ideal1440 - 1) <= .03, `纸纹 1440：${pct(r.paper[1440].r)}，理想 ${pct(r.paper.ideal1440)}——面积取样不比理想多损失（双线性是 −23%）`);
  assert.ok(r.paper[1440].c > .98, `纸纹 1440 缩回 1080 与 1080 直出相关 ${r.paper[1440].c.toFixed(4)}（纸纹相对画高一样大、对得上位置）`);
  // 默认 pixel 模式不在这条验收里（旧输出逐像素不变，由金标准守）：记一下它 4K 缩回的高频损失，供对照
  assert.ok(r.legacy[2160].r < .97, `默认模式（双线性、整数倍 kp）2160 缩回 1080：${pct(r.legacy[2160].r)}——新模式就是为它加的`);
});

gpuTest('Anisotropic Kuwahara：anisotropy=0 与不传逐字节一致；开启 anisotropy>0 零着色器报错且顺斜棱保留锐度', async () => {
  const r = await run('aniso_kw', `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const W = 128, H = 128, renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(1); renderer.setSize(W, H); renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NoToneMapping;
let shaderErrors = 0; renderer.debug.onShaderError = () => shaderErrors++;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#223344');
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const texData = new Uint8Array(64 * 64 * 4);
for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
  const k = (y * 64 + x) * 4;
  const side = x * 0.7 + y * 0.7 > 42;
  const n = ((x * 73 + y * 37) & 31) - 16;
  texData[k] = Math.max(0, Math.min(255, (side ? 235 : 45) + n));
  texData[k + 1] = Math.max(0, Math.min(255, (side ? 180 : 75) - n));
  texData[k + 2] = Math.max(0, Math.min(255, (side ? 105 : 120) + (n >> 1)));
  texData[k + 3] = 255;
}
const dTex = new THREE.DataTexture(texData, 64, 64, THREE.RGBAFormat); dTex.colorSpace = THREE.SRGBColorSpace; dTex.needsUpdate = true;
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: dTex }));
scene.add(quad);
async function grab(kw) {
  const look = createLook(renderer, W, H, { ss: 1, refHeight: 128 }); await look.ready;
  const rt = new THREE.WebGLRenderTarget(W, H);
  look.render(scene, cam, { t: 0, outline: false, bloom: false, paper: false, grade: false, vignette: 0, grain: 0, kuwahara: kw, target: rt });
  const b = new Uint8Array(W * H * 4); renderer.readRenderTargetPixels(rt, 0, 0, W, H, b);
  rt.dispose(); look.dispose();
  return b;
}
const defPx = await grab({ radius: 6, strength: 1, q: 8 });
const zeroPx = await grab({ radius: 6, strength: 1, q: 8, anisotropy: 0 });
const anisoPx = await grab({ radius: 6, strength: 1, q: 8, anisotropy: 1.4, tensorSigma: 1.5 });
let zeroDiff = 0, anisoDiff = 0;
for (let i = 0; i < defPx.length; i++) {
  zeroDiff = Math.max(zeroDiff, Math.abs(defPx[i] - zeroPx[i]));
  anisoDiff += Math.abs(defPx[i] - anisoPx[i]);
}
const centerAniso = [anisoPx[(96 * W + 96) * 4], anisoPx[(96 * W + 96) * 4 + 1], anisoPx[(96 * W + 96) * 4 + 2]];
window.RESULT = { shaderErrors, zeroDiff, anisoMeanDiff: anisoDiff / (W * H * 4), centerAniso };`, { w: 128, h: 128 });
  assert.equal(r.shaderErrors, 0, '各向异性 Kuwahara 着色器零编译报错');
  assert.equal(r.zeroDiff, 0, 'anisotropy=0 与不传参数逐字节完全一致');
  assert.ok(r.anisoMeanDiff > 0.2, `开启各向异性后在斜细条边缘应有椭圆定向笔触差异：${r.anisoMeanDiff}`);
  assert.ok(r.centerAniso[0] > 180, `细斜条中心颜色未被法向背景吞蚀：${r.centerAniso}`);
});

// 暗场舞台光（engine/look/stage.js）：默认关时像素与以前逐字节相同；局部暖光只亮受光面、作用距离外不变；分层雾只落在高度带与视距窗里；确定性
const STAGE_PROBE = `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const W = 240, H = 180, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const scene = new THREE.Scene(); scene.background = new THREE.Color('#101018');
const mk = (w, h, pos, rot) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: '#303030' })); m.position.set(...pos); m.rotation.set(...rot); scene.add(m); return m; };
mk(60, 60, [0, 0, 0], [-Math.PI / 2, 0, 0]);   // 地面（法线朝上）
mk(60, 8, [0, 4, -8], [0, 0, 0]);              // 背墙：y 0..8，法线朝相机
const cam = new THREE.PerspectiveCamera(40, W / H, .1, 200); cam.position.set(0, 4, 12); cam.lookAt(0, 2, -4); cam.updateMatrixWorld();
const rt = new THREE.WebGLRenderTarget(W, H), buf = new Uint8Array(W * H * 4);
const look = createLook(renderer, W, H, { ss: 1, msaa: 0 }); await look.ready;
const OFF = { t: 0, outline: false, kuwahara: false, bloom: false, grade: false, vignette: 0, paper: false, grain: 0 };
function grab(stage, t = 0) { look.render(scene, cam, { ...OFF, t, stage, target: rt }); renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); return buf.slice(); }
const lum = (img, x, y) => { const i = ((H - 1 - y) * W + x) * 4; return .2126 * img[i] + .7152 * img[i + 1] + .0722 * img[i + 2]; };
const px = p => { const v = new THREE.Vector3(...p).project(cam); return [Math.floor((v.x * .5 + .5) * W), Math.floor((-v.y * .5 + .5) * H)]; };
const same = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
const A = grab(undefined), B = grab({ lights: [], haze: [] });
const L = { lights: [{ pos: [0, 1.5, 0], range: 6, intensity: 2, color: '#ffffff' }] };
const C = grab(L), C2 = grab(L), mid = grab({ ...L, lights: [{ ...L.lights[0], step1: .95 }] });
const at = (img, p) => lum(img, ...px(p));
const near = [0, 0, 0], side = [2, 0, 0], far = [0, 0, -7], wallIn = [0, 1, -8.01], wallOut = [0, 5, -8.01], groundNear = [0, 0, 4];
const Z = grab({ haze: [{ y: 1, thick: .5, density: 1, color: '#ffffff', start: 10, end: 60, noise: 0 }] });
const Z2 = grab({ haze: [{ y: 1, thick: .5, density: 1, color: '#ffffff', start: 10, end: 60, noise: .8, drift: .3, seed: 3 }] }), Z3 = grab({ haze: [{ y: 1, thick: .5, density: 1, color: '#ffffff', start: 10, end: 60, noise: .8, drift: .3, seed: 3 }] }, 2);
window.RESULT = { off: same(A, B), det: same(C, C2), a: [at(A, near), at(A, side), at(A, far)], c: [at(C, near), at(C, side), at(C, far)], mid: at(mid, side) / at(A, side),
  haze: [at(A, wallIn), at(Z, wallIn), at(A, wallOut), at(Z, wallOut), at(A, groundNear), at(Z, groundNear)], noisy: !same(Z, Z2), drift: !same(Z2, Z3), logs: [] };
scene.clear();
const wall = mk(8, 8, [0,0,0], [0,0,0]); wall.material.side = THREE.DoubleSide;
window.RESULT.facing = [1,-1].map(sign => {
  cam.position.set(2*sign, 0, 8*sign); cam.lookAt(0,0,0); cam.updateMatrixWorld();
  return [sign,-sign].map(z => at(grab({lights:[{pos:[0,0,2*z],range:6,color:'#ffffff',intensity:2}]}), [0,0,0]));
});`;
gpuTest('R65 暗场舞台光：默认关时逐字节不变；局部暖光只亮受光面、距离外不变；分层雾只落在高度带与视距窗里；结果确定', async t => {
  const r = await run('r65', STAGE_PROBE, { w: 64, h: 64 });
  t.diagnostic(`R65 亮度 不开舞台光 ${r.a.map(v => v.toFixed(1))} / 开 ${r.c.map(v => v.toFixed(1))}（近、侧、远）；step1 .95 时侧点 ${r.mid.toFixed(2)}×；雾 墙带内 ${r.haze[0].toFixed(1)}→${r.haze[1].toFixed(1)}、带外 ${r.haze[2].toFixed(1)}→${r.haze[3].toFixed(1)}、视距窗内近处 ${r.haze[4].toFixed(1)}→${r.haze[5].toFixed(1)}`);
  const bad = r.logs.filter(l => !/GL Driver Message/.test(l));   // 读回像素的性能提示不算
  assert.ok(r.off && bad.length === 0, `stage 不写与写空表逐字节相同，且没有着色器告警 ${JSON.stringify(bad)}`);
  assert.ok(r.det, '同一帧渲两次逐字节相同');
  assert.ok(r.c[0] > r.a[0] * 1.4, `灯正下方的受光面要明显提亮（${r.a[0].toFixed(1)} → ${r.c[0].toFixed(1)}）`);
  assert.ok(r.c[1] > r.a[1] * 1.1, `斜下方仍在亮档里的点要提亮（${r.a[1].toFixed(1)} → ${r.c[1].toFixed(1)}）`);
  assert.ok(Math.abs(r.c[2] - r.a[2]) <= 1, `作用距离外的点不变（${r.a[2].toFixed(1)} → ${r.c[2].toFixed(1)}）`);
  assert.ok(r.mid < r.c[1] / r.a[1] - 0.2, `step1 抬到 .95：侧点掉出亮档只剩半档，提亮量变小（${(r.c[1] / r.a[1]).toFixed(2)}× → ${r.mid.toFixed(2)}×）`);
  assert.ok(r.haze[1] > r.haze[0] + 20, `高度带里的墙面被雾提亮（${r.haze[0].toFixed(1)} → ${r.haze[1].toFixed(1)}）`);
  assert.ok(Math.abs(r.haze[3] - r.haze[2]) <= 1, `高度带外的墙面不变（${r.haze[2].toFixed(1)} → ${r.haze[3].toFixed(1)}）`);
  assert.ok(Math.abs(r.haze[5] - r.haze[4]) <= 1, `视距近于 start 的点不加雾（${r.haze[4].toFixed(1)} → ${r.haze[5].toFixed(1)}）`);
  t.diagnostic(`正反机位（灯在相机侧 / 背面）：${JSON.stringify(r.facing)}`);
  for (const [front, back] of r.facing) assert.ok(front > back + 10, `相机侧要更亮：${front} / ${back}`);
  assert.ok(r.noisy && r.drift, '带噪声的雾与不带的不同；t 变了雾会漂');
});

// 取同一机位的中央竖带，保留两种原生像素密度。
const DOF_EDGE_PROBE = `
import * as THREE from 'three';
import { createFullscreen, renderTarget } from '/engine/look/pass.js';
import { createStageLight } from '/engine/look/stage.js';
const renderer = new THREE.WebGLRenderer({ antialias: false });
const fx = createFullscreen(renderer), stage = createStageLight(fx);
const cam = new THREE.PerspectiveCamera(40, 16 / 9, .1, 100);
const scene = new THREE.Scene();
for (const [x, color] of [[-20, 0x000000], [20, 0xffffff]]) {
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial({ color }));
  wall.position.set(x, 0, -20); scene.add(wall);
}
const widths = [];
for (const scale of [1, 2]) {
  const W = 128 * scale, H = 1080 * scale, fullWidth = 1920 * scale;
  cam.setViewOffset(fullWidth, H, (fullWidth - W) / 2, 0, W, H);
  const source = renderTarget(W, H, { depthBuffer: true, depthTexture: new THREE.DepthTexture(W, H) });
  const target = renderTarget(W, H, { type: THREE.UnsignedByteType });
  renderer.setRenderTarget(source); renderer.render(scene, cam);
  const results = [];
  for (const focus of [10, 15, 20]) {
    stage.render({ src: source.texture, depth: source.depthTexture, camera: cam, p: { dof: { focus, far: 10 } } }, target);
    const pixels = new Uint8Array(W * scale * 4);
    renderer.readRenderTargetPixels(target, 0, H / 2 - scale, W, scale, pixels);
    const row = [];
    for (let x = 0; x < W; x += scale) {
      let sum = 0;
      for (let y = 0; y < scale; y++) for (let dx = 0; dx < scale; dx++) sum += pixels[(y * W + x + dx) * 4];
      row.push(sum / (scale * scale));
    }
    function crossing(level) {
      const x = row.findIndex(value => value >= level);
      return x - 1 + (level - row[x - 1]) / (row[x] - row[x - 1]);
    }
    results.push(crossing(229.5) - crossing(25.5));
  }
  widths.push(results); source.dispose(); target.dispose();
}
window.RESULT = { widths };`;
gpuTest('景深在 1080p 与 2160p 折回后的焦外、过渡与焦内边缘宽度一致', async t => {
  const { widths } = await run('dof-edge', DOF_EDGE_PROBE);
  t.diagnostic(`10%–90% 边缘宽度（1080p 像素）：${JSON.stringify(widths)}`);
  for (const [far, mid, sharp] of widths) assert.ok(far > mid && mid > sharp && sharp < 1.5);
  widths[0].forEach((w, i) => assert.ok(Math.abs(w - widths[1][i]) < 1, `第 ${i} 条边缘相差须小于一个参考像素`));
});

// 暗场舞台光 · 体积光与景深（engine/look/stage.js）：体积光只在「雾层 × 灯的锥角 × 没被挡」的那段视线上加光，遮挡物背后的雾不加；
// 景深把焦外的墙顶边缘抹软，焦平面挪到墙上就恢复清晰；两样都确定，且不开时逐字节不变
const STAGE2_PROBE = `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
const W = 240, H = 180, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H); renderer.shadowMap.enabled = true;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#101018');
const mk = (w, h, pos, rot, color = '#303030') => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color })); m.position.set(...pos); m.rotation.set(...rot); scene.add(m); return m; };
mk(60, 60, [0, 0, 0], [-Math.PI / 2, 0, 0]);
mk(60, 8, [0, 4, -8], [0, 0, 0]);
mk(2, 8, [0, 4, -7.9], [0, 0, 0], '#c0c0c0');   // 墙上一道亮竖条：景深看它的边缘
const spot = new THREE.SpotLight('#ffffff', 1, 60, .35, .1); spot.position.set(0, 14, 8); spot.target.position.set(0, 0, -8);
spot.castShadow = true; spot.shadow.mapSize.set(512, 512); spot.userData.stageLight = true; scene.add(spot, spot.target);
const slab = new THREE.Mesh(new THREE.BoxGeometry(12, .4, 12), new THREE.MeshBasicMaterial({ color: '#303030' }));   // 右半边的百叶：挡住右半锥角
slab.position.set(6, 8.4, -1.6); slab.castShadow = true; scene.add(slab);
const cam = new THREE.PerspectiveCamera(40, W / H, .1, 200); cam.position.set(0, 4, 12); cam.lookAt(0, 2, -4); cam.updateMatrixWorld();
const rt = new THREE.WebGLRenderTarget(W, H), buf = new Uint8Array(W * H * 4);
const look = createLook(renderer, W, H, { ss: 1, msaa: 0 }); await look.ready;
const OFF = { t: 0, outline: false, kuwahara: false, bloom: false, grade: false, vignette: 0, paper: false, grain: 0 };
function grab(stage, t = 0) { look.render(scene, cam, { ...OFF, t, stage, target: rt }); renderer.readRenderTargetPixels(rt, 0, 0, W, H, buf); return buf.slice(); }
const lum = (img, x, y) => { const i = ((H - 1 - y) * W + x) * 4; return .2126 * img[i] + .7152 * img[i + 1] + .0722 * img[i + 2]; };
const px = p => { const v = new THREE.Vector3(...p).project(cam); return [Math.floor((v.x * .5 + .5) * W), Math.floor((-v.y * .5 + .5) * H)]; };
const same = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
const HZ = { haze: [{ y: 3, thick: 6, density: .03, color: '#ffffff', start: 0, end: 60, noise: 0 }] };
const A = grab(undefined), Z = grab(HZ), V = grab({ ...HZ, shaft: { strength: .5, steps: 32 } }), V2 = grab({ ...HZ, shaft: { strength: .5, steps: 32 } });
const at = (img, p) => lum(img, ...px(p));
const lit = [-4, 3, -8.01], shadowed = [4, 3, -8.01];
// 景深：在亮竖条的右边缘（x = 1）横着扫一行，记相邻两列的最大亮度跳变；边缘被抹软后跳变变小
const [x0, row] = px([1, 4, -7.9]);
const jump = img => { let m = 0; for (let x = x0 - 8; x < x0 + 8; x++) m = Math.max(m, Math.abs(lum(img, x + 1, row) - lum(img, x, row))); return m; };
const D = grab({ dof: { focus: 12, far: 6 } }), D2 = grab({ dof: { focus: 12, far: 6 } }), D3 = grab({ dof: { focus: 20, near: 4, far: 30 } });   // 焦平面挪到竖条上
const B = grab({ lights: [], haze: [], dof: false, shaft: false });
window.RESULT = { off: same(A, B), z: [at(Z, lit), at(Z, shadowed)], v: [at(V, lit), at(V, shadowed)], det: same(V, V2) && same(D, D2), jump: [jump(A), jump(D), jump(D3)], logs: [] };`;
gpuTest('R66 暗场体积光与景深：光只加在没被挡的雾上、遮挡物背后不变；焦外边缘变软、对焦后恢复；关闭时逐字节不变；结果确定', async t => {
  const r = await run('r66', STAGE2_PROBE, { w: 64, h: 64 });
  t.diagnostic(`R66 亮度 只开雾 ${r.z.map(v => v.toFixed(1))} / 加体积光 ${r.v.map(v => v.toFixed(1))}（被照亮的墙、被百叶挡住的墙）；竖条边缘的亮度跳变 清晰 ${r.jump[0].toFixed(1)} / 焦平面在近处 ${r.jump[1].toFixed(1)} / 焦平面在竖条上 ${r.jump[2].toFixed(1)}`);
  const bad = r.logs.filter(l => !/GL Driver Message/.test(l));
  assert.ok(r.off && bad.length === 0, `stage.dof / shaft 写 false 与不写逐字节相同，且没有着色器告警 ${JSON.stringify(bad)}`);
  assert.ok(r.det, '同一帧渲两次逐字节相同');
  assert.ok(r.v[0] > r.z[0] + 8, `视线穿过被灯照亮的雾时，墙面要被体积光提亮（${r.z[0].toFixed(1)} → ${r.v[0].toFixed(1)}）`);
  assert.ok(r.v[1] - r.z[1] <= Math.max(1.5, (r.v[0] - r.z[0]) * 0.12), `视线只穿过被百叶挡住的雾时基本不变（${r.z[1].toFixed(1)} → ${r.v[1].toFixed(1)}）`);
  assert.ok(r.jump[1] < r.jump[0] * 0.6, `焦平面在近处时，远处的墙顶边缘要变软（跳变 ${r.jump[0].toFixed(1)} → ${r.jump[1].toFixed(1)}）`);
  assert.ok(r.jump[2] > r.jump[0] * 0.85, `焦平面挪到竖条上时边缘恢复清晰（${r.jump[2].toFixed(1)} / ${r.jump[0].toFixed(1)}）`);
});

gpuTest('卡通材质的遮蔽 / 法线贴图：遮蔽把亮面压进阴影档（只读 R 通道，力度 0 不压），法线贴图改分档；不给或给中性贴图时画面不变', async () => {
  const r = await run('toon-ao-normal', `
import * as THREE from 'three';
import { toonKind } from '/engine/shade/toon.js';
const W = 64, H = 64, renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true }); renderer.setPixelRatio(1); renderer.setSize(W, H);
const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, .1, 20); cam.position.set(0, 0, 5); cam.updateMatrixWorld();
const gl = renderer.getContext(), plainKind = toonKind({ name: 'gpuAo' });
// 两个纹素的横条：左半、右半各一个值（最近邻取样，读点离中缝远）
const tex = (l, r) => { const t = new THREE.DataTexture(new Uint8Array([...l, 255, ...r, 255]), 2, 1, THREE.RGBAFormat); t.magFilter = t.minFilter = THREE.NearestFilter; t.needsUpdate = true; return t; };
const K = [0, 0, 0], Wh = [255, 255, 255], UP = [128, 128, 255];
function shot(o, kind = plainKind) {
  const scene = new THREE.Scene(), sun = new THREE.DirectionalLight(0xffffff, 1); sun.position.set(0, 0, 5); scene.add(sun);
  const m = kind.make({ color: '#ff8040', edgeNoise: 0, rimAmt: 0, ...o }), mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m);
  kind.bind(mesh, m, { castShadow: false, receiveShadow: false }); scene.add(mesh);
  renderer.render(scene, cam);
  const at = x => { const a = new Uint8Array(4); gl.readPixels(x, H / 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, a); return [a[0], a[1], a[2]]; };
  return [at(16), at(48)];
}
window.RESULT = {
  base: shot({}),
  white: shot({ aoMap: tex(Wh, Wh), aoIntensity: 1 }),
  half: shot({ aoMap: tex(K, Wh), aoIntensity: 1 }),
  off: shot({ aoMap: tex(K, K), aoIntensity: 0 }),
  orm: shot({ ormMap: tex([0, 255, 255], [255, 0, 0]), aoIntensity: 1 }),
  ormMid: shot({ ormMap: tex([140, 255, 0], [140, 0, 255]), aoIntensity: 1 }),
  ormRef: shot({ ormMap: tex([140, 0, 0], [140, 0, 0]), aoIntensity: 1 }),
  hook: shot({ aoMap: tex(K, Wh), aoIntensity: 1 }, toonKind({ name: 'gpuAoHook', glsl: 'float gpuAoGain() { return 1.0; }' })),
  flat: shot({ normalMap: tex(UP, UP) }),
  tilt: shot({ normalMap: tex(UP, [255, 128, 128]) }),
  both: shot({ normalMap: tex(UP, UP), aoMap: tex(K, Wh), aoIntensity: 1 }),
};`, { w: 64, h: 64 });
  assert.deepEqual(r.logs.filter(l => /WebGLProgram|Shader Error|ERROR:/.test(l)), [], '带贴图的几种组合都编得过');
  const [lit] = r.base, [shade] = r.half, near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 1);
  assert.deepEqual(r.base[1], lit, '整面一个颜色（正对主光的亮面）');
  assert.ok(lit.every((v, i) => v - shade[i] >= 5), `遮蔽全黑的一半落进阴影档：${lit} → ${shade}`);
  assert.deepEqual(r.half[1], lit, '遮蔽全白的一半不变');
  assert.deepEqual(r.white, r.base, '遮蔽贴图全白：与不给贴图逐像素相同');
  assert.deepEqual(r.off, r.base, 'aoIntensity = 0：给了全黑的遮蔽也不压');
  assert.deepEqual(r.orm, [shade, lit], 'ormMap 只读 R 通道：R = 0 压暗，R = 255 时 G、B 是 0 也不压');
  // R = 140/255 正落在亮 / 一影的羽化带里（step1 0.55 ± feather1 0.02 的一半），G 或 B 哪怕只掺进一点，颜色就会和只有 R 的读数不同
  assert.deepEqual(r.ormMid, r.ormRef, `R 相同时，单独把 G 拉满、单独把 B 拉满，都与 G、B 为 0 的读数相同：${r.ormMid} / ${r.ormRef}`);
  assert.ok(lit.every((v, i) => v - r.ormRef[0][i] >= 1 && r.ormRef[0][i] - shade[i] >= 1), `这个 R 值确实在羽化带里（颜色在亮档与阴影档之间）：${r.ormRef[0]}`);
  assert.deepEqual(r.hook, r.half, '材质族的 glsl 钩子末尾没有换行，和遮蔽贴图一起用也编得过、画面相同');
  assert.ok(near(r.flat[0], lit) && near(r.flat[1], lit), `中性法线贴图不改画面：${r.flat}`);
  assert.ok(near(r.tilt[0], lit) && near(r.tilt[1], shade), `法线贴图把法线压到侧面的一半掉进阴影档：${r.tilt}`);
  assert.ok(near(r.both[0], shade) && near(r.both[1], lit), `两种贴图一起给：${r.both}`);
});

// 几何诊断视图（engine/look/diag-gbuf.js + debug.js 的 zebra / clay / ao / curvature）共用的小场景：
// 地面、球（凸）、贴地的盒子、开口朝相机的半球壳（从里面看是凹面）、一个两实例的实例化网格
const DIAG_SCENE = `
import * as THREE from 'three';
const W = 320, H = 240, renderer = new THREE.WebGLRenderer({ antialias: false }); renderer.setPixelRatio(1); renderer.setSize(W, H);
let shaderErrors = 0; renderer.debug.onShaderError = () => shaderErrors++;
const scene = new THREE.Scene(); scene.background = new THREE.Color('#406080');
const std = new THREE.MeshStandardMaterial({ color: '#cccccc' });
scene.add(new THREE.HemisphereLight('#ffffff', '#404040', 1));
const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), std); ground.rotation.x = -Math.PI / 2; scene.add(ground);
const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 64, 32), std); sphere.position.set(-1.7, 1, 0); scene.add(sphere);
const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), std); box.position.set(1.4, .6, 0); scene.add(box);
box.onBeforeRender = (r, s, c, g, m) => { m.color.set('#cccccc'); };   // 物体回调去改自己材质的属性：几何缓冲那一遍挂的是别的材质，不能因此报错
const bowl = new THREE.Mesh(new THREE.SphereGeometry(.9, 48, 24, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }));
bowl.position.set(0, 1.2, -2.5); bowl.rotation.x = 70 * Math.PI / 180; scene.add(bowl);
const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(.4, .4, .4), std, 2);
inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(3, .2, 1)); inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(3, .2, -.5)); scene.add(inst);
const cam = new THREE.PerspectiveCamera(40, W / H, .1, 100); cam.position.set(0, 3.5, 7); cam.lookAt(0, .6, 0); cam.updateMatrixWorld();
// 不算几何的东西：挡在镜头前的透明底板（带一个实心的子物体）、加色的光晕片、不写深度的天空球、一串点
const plate = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: .3 }));
plate.position.set(0, 2.6, 5); plate.lookAt(cam.position); plate.layers.set(0); scene.add(plate);
const child = new THREE.Mesh(new THREE.BoxGeometry(.5, .5, .5), std); plate.add(child); child.position.set(0, 0, -30);   // 透明父物体下的实心子物体照常进缓冲
const glow = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshBasicMaterial({ color: '#332211', blending: THREE.AdditiveBlending, depthWrite: false }));
glow.position.set(0, 2.4, 4.5); glow.lookAt(cam.position); scene.add(glow);
scene.add(new THREE.Mesh(new THREE.SphereGeometry(50, 16, 8), new THREE.MeshBasicMaterial({ color: '#406080', side: THREE.BackSide, depthWrite: false })));
scene.add(new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 3, 3), new THREE.Vector3(1, 3, 3)]), new THREE.PointsMaterial({ size: 40 })));
scene.updateMatrixWorld();
const px = p => { const v = new THREE.Vector3(...p).project(cam); return [Math.floor((v.x * .5 + .5) * W), Math.floor((-v.y * .5 + .5) * H)]; };
const idx = (x, y) => ((H - 1 - y) * W + x) * 4;   // 读回的行序自下而上
`;

gpuTest('几何诊断视图：zebra / clay / ao / curvature 画面合理、无 NaN、同一帧两次逐字节相同；旧路径不多绘制、不多分配，用完释放', async t => {
  const r = await run('diag-views', DIAG_SCENE + `
import { createLook } from '/engine/look/index.js';
const look = createLook(renderer, W, H, { ss: 1, msaa: 0 }); await look.ready;
const rtF = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType });
const OFF = { t: 0, kuwahara: false, bloom: false, grade: false, vignette: 0, paper: false, grain: 0 };
renderer.info.autoReset = false;
const calls = p => { renderer.info.reset(); look.render(scene, cam, { ...OFF, ...p, target: rtF }); return renderer.info.render.calls; };
const grab = v => { look.render(scene, cam, { ...OFF, debug: v, target: rtF }); const b = new Float32Array(W * H * 4); renderer.readRenderTargetPixels(rtF, 0, 0, W, H, b); return b; };
// 场景本身一次渲染的绘制次数（几何缓冲那一遍就是这么多）
renderer.setRenderTarget(rtF); renderer.info.reset(); renderer.render(scene, cam); const S = renderer.info.render.calls; renderer.setRenderTarget(null);
const base = { none: [calls({}), calls({})], depth: calls({ debug: 'depth' }), kuwahara: calls({ debug: 'kuwahara' }) };
const lazy0 = look.diag.allocated, tex0 = renderer.info.memory.textures;
const views = {};
for (const v of ['zebra', 'clay', 'ao', 'curvature']) {
  const a = grab(v), b = grab(v);
  let nan = 0, same = true, sum = 0, sum2 = 0;
  for (let i = 0; i < a.length; i++) { if (!Number.isFinite(a[i])) nan++; if (a[i] !== b[i]) same = false; }
  for (let i = 0; i < W * H; i++) { const l = (a[i * 4] + a[i * 4 + 1] + a[i * 4 + 2]) / 3; sum += l; sum2 += l * l; }
  const at = p => { const i = idx(...px(p)); return [a[i], a[i + 1], a[i + 2]]; };
  views[v] = { nan, same, std: Math.sqrt(sum2 / (W * H) - (sum / (W * H)) ** 2), bg: (() => { const i = idx(W >> 1, 2); return [a[i], a[i + 1], a[i + 2]]; })(),
    sphere: at([-1.7, 1, 0]), bowl: at([0, 1.2, -2.5]), flat: at([0, 0, 2.2]), corner: at([1.4, 0, .68]),
    lit: at([-1.7 - .5, 1 + .6, .62]), dark: at([-1.7 + .55, 1 - .35, .76]) };
  if (v === 'zebra') {   // 沿球心那一列从上到下数明暗交替（带迟滞，0.35 / 0.65）
    const [x, y0] = px([-1.7, 1.9, 0]), [, y1] = px([-1.7, .15, .3]);
    let s = -1, n = 0; for (let y = y0; y <= y1; y++) { const l = a[idx(x, y)]; const k = l > .65 ? 1 : l < .35 ? 0 : s; if (s >= 0 && k !== s) n++; s = k; }
    views[v].flips = n;
  }
}
const lazy1 = look.diag.allocated, tex1 = renderer.info.memory.textures;
const zebraCalls = calls({ debug: 'zebra' }), depthAfter = calls({ debug: 'depth' });
look.diag.dispose();
window.RESULT = { S, base, lazy0, lazy1, tex0, tex1, tex2: renderer.info.memory.textures, lazy2: look.diag.allocated, zebraCalls, depthAfter, views, shaderErrors };`, { w: 320, h: 240 });
  t.diagnostic(`绘制次数 场景 ${r.S} / 不开调试 ${r.base.none} / depth ${r.base.depth} / kuwahara ${r.base.kuwahara} / zebra ${r.zebraCalls}；纹理 ${r.tex0} → ${r.tex1} → ${r.tex2}`);
  for (const [k, v] of Object.entries(r.views)) t.diagnostic(`${k}：标准差 ${v.std.toFixed(3)} 球 ${v.sphere.map(x => x.toFixed(2))} 碗 ${v.bowl.map(x => x.toFixed(2))} 平地 ${v.flat.map(x => x.toFixed(2))} 夹角 ${v.corner.map(x => x.toFixed(2))} 受光 ${v.lit.map(x => x.toFixed(2))} 背光 ${v.dark.map(x => x.toFixed(2))}${v.flips !== undefined ? ` 交替 ${v.flips}` : ''}`);
  assert.equal(r.shaderErrors, 0, '没有着色器编译错误');
  // 老路径不多画：第一帧多出的次数是程序化纸纹第一次生成；之后不开调试与 depth / kuwahara 的绘制次数相同（调试视图只是把合成那一步换成一次全屏绘制）
  assert.ok(r.base.none[0] >= r.base.none[1], '第一帧不比之后少');
  assert.deepEqual([r.base.depth, r.base.kuwahara], [r.base.none[1], r.base.none[1]], '旧调试视图的绘制次数与不开调试相同');
  assert.equal(r.lazy0, false, '只用过旧视图时几何缓冲没有分配');
  assert.equal(r.lazy1, true, '用过新视图后几何缓冲已分配');
  assert.equal(r.zebraCalls - r.base.depth, 6, `新视图只多画一遍实心物体（地面、球、盒子、半球壳、实例化网格、子物体各一次；整个场景一遍是 ${r.S} 次）`);
  assert.equal(r.depthAfter, r.base.depth, '切回旧视图后不再画几何缓冲');
  assert.ok(r.tex1 > r.tex0, `新视图占了纹理（${r.tex0} → ${r.tex1}）`);
  assert.equal(r.lazy2, false, 'dispose 后回到未分配'); assert.equal(r.tex2, r.tex0, 'dispose 后纹理数回落');
  for (const [k, v] of Object.entries(r.views)) {
    assert.equal(v.nan, 0, `${k} 没有 NaN`); assert.ok(v.same, `${k} 同一帧连渲两次逐字节相同`);
    assert.ok(v.std > .04, `${k} 画面有明暗变化（标准差 ${v.std.toFixed(3)}）`);
    assert.ok(v.bg.every(c => Math.abs(c - v.bg[0]) < 1e-6) && Math.abs(v.bg[0] - .12) < .01, `${k} 背景是统一的深灰 ${v.bg}`);
    assert.ok(Math.max(...v.sphere.map((c, i) => Math.abs(c - v.bg[i]))) > .05, `${k} 有几何处与背景不同`);
  }
  const Z = r.views.zebra, C = r.views.curvature, A = r.views.ao, L = r.views.clay;
  assert.ok(Z.flips >= 4, `zebra 在球面上数出多条明暗交替（${Z.flips}）`);
  assert.ok(C.sphere[0] > C.sphere[2] + .1, `curvature 球面偏红 ${C.sphere}`);
  assert.ok(C.bowl[2] > C.bowl[0] + .1, `curvature 碗内（凹）偏蓝 ${C.bowl}`);
  assert.ok(Math.abs(C.flat[0] - C.flat[2]) < .05, `curvature 平地接近灰 ${C.flat}`);
  assert.ok(A.corner[0] < A.flat[0] - .1, `ao 盒子贴地的夹角比开阔处暗（${A.corner[0].toFixed(2)} / ${A.flat[0].toFixed(2)}）`);
  assert.ok(L.lit[0] > L.dark[0] + .1, `clay 受光面比背光面亮（${L.lit[0].toFixed(2)} / ${L.dark[0].toFixed(2)}）`);
});

gpuTest('几何诊断缓冲：懒分配、换尺寸重建、dispose 释放；readMrtAttachment 读回单位法线与已知深度，实例化网格也画进去', async () => {
  const r = await run('diag-gbuf', DIAG_SCENE + `
import { createDiagGbuf, readMrtAttachment } from '/engine/look/diag-gbuf.js';
const g = createDiagGbuf(renderer), tex0 = renderer.info.memory.textures, a0 = g.allocated;
renderer.setClearColor('#123456', .5); renderer.autoClear = true;
g.render(scene, cam, W, H);
const stateOk = renderer.getRenderTarget() === null && renderer.getClearAlpha() === .5 && renderer.autoClear === true && scene.overrideMaterial === null && scene.background?.isColor;
const N = readMrtAttachment(renderer, g.target, 0), P = readMrtAttachment(renderer, g.target, 1);
let covered = 0, worst = 0;
for (let i = 0; i < W * H; i++) if (N[i * 4 + 3] > .5) { covered++; worst = Math.max(worst, Math.abs(Math.hypot(N[i * 4], N[i * 4 + 1], N[i * 4 + 2]) - 1)); }
// 球心那个像素：沿像素中心的视线求交，交点的视空间深度就是该像素的线性深度
const [sx, sy] = px([-1.7, 1, 0]), ray = new THREE.Raycaster();
ray.setFromCamera(new THREE.Vector2((sx + .5) / W * 2 - 1, 1 - (sy + .5) / H * 2), cam);
const hit = ray.intersectObject(sphere)[0].point.clone().applyMatrix4(cam.matrixWorldInverse);
const one = readMrtAttachment(renderer, g.target, 1, { x: sx, y: H - 1 - sy, w: 1, h: 1 });
const [ix, iy] = px([3, .4, 1]), instN = N[idx(ix, iy) + 3];
const sky = N[idx(W >> 1, 2) + 3], [cx, cy] = px(child.getWorldPosition(new THREE.Vector3())), childN = N[idx(cx, cy) + 3];
const layersOk = plate.layers.mask === 1 && glow.layers.mask === 1 && child.layers.mask === 1;
const tex1 = renderer.info.memory.textures, a1 = g.allocated;
g.render(scene, cam, W / 2, H / 2); const half = [g.target.width, g.target.height], tex2 = renderer.info.memory.textures;
g.dispose();
window.RESULT = { a0, a1, a2: g.allocated, tex0, tex1, tex2, tex3: renderer.info.memory.textures, half, stateOk, covered, worst, depth: [one[3], -hit.z], posZ: [one[2], hit.z], instN, sky, childN, layersOk, shaderErrors };`, { w: 320, h: 240 });
  assert.equal(r.shaderErrors, 0, '没有着色器编译错误');
  assert.equal(r.a0, false, 'createDiagGbuf 本身不分配'); assert.equal(r.a1, true, '第一次 render 后分配');
  assert.equal(r.tex1 - r.tex0, 3, `两张附件 + 深度纹理（${r.tex0} → ${r.tex1}）`);
  assert.deepEqual(r.half, [160, 120], '尺寸变了重建'); assert.equal(r.tex2, r.tex1, '重建不泄漏纹理');
  assert.equal(r.a2, false, 'dispose 后回到未分配'); assert.equal(r.tex3, r.tex0, 'dispose 后纹理数回落');
  assert.ok(r.stateOk, '渲染目标、清屏色、autoClear、overrideMaterial、背景原样还原');
  assert.ok(r.covered > 1000, `有几何的像素 ${r.covered}`);
  assert.ok(r.worst <= .01, `法线模长在 1±0.01 内（最差偏 ${r.worst}）`);
  assert.ok(Math.abs(r.depth[0] - r.depth[1]) < .01 * r.depth[1], `线性深度 ${r.depth[0]} 与求交得到的 ${r.depth[1]} 一致`);
  assert.ok(Math.abs(r.posZ[0] - r.posZ[1]) < .01 * Math.abs(r.posZ[1]), `位置 z ${r.posZ[0]} 与 ${r.posZ[1]} 一致`);
  assert.equal(r.instN, 1, '实例化网格画进了几何缓冲');
  assert.equal(r.sky, 0, '透明底板、加色光晕、不写深度的天空、点都不进缓冲：只被它们盖住的像素仍是背景');
  assert.equal(r.childN, 1, '透明父物体下的实心子物体照常进缓冲');
  assert.ok(r.layersOk, '被跳过物体的 layers 画完原样还原');
});
