// 墨线 pass 吞吐微基准（D2-1 粗网格边缘遮罩）：只量 ink.render（边缘 → 遮罩 → 笔画）的墙钟时间。
// 方法与 gpu.test.mjs 同一套：本地只读静态服务器（仓库根目录）+ 无头 Chrome（BEIMING_ANGLE / BEIMING_CHROME），
// 页面直接 import 仓库里的 engine 模块，标定场景 640×480 · ss=2（ID/边缘/笔画 1280×960），
// 每个计时窗连打 --per 帧（默认 10）再除回去，稀释 performance.now() 的 0.1 ms 量化噪声；
// 跑 N 次排序取中位数；没装 chromium 时退出码 2（跳过）。
// 用法：node engine/look/ink.perf.mjs [--iters 30] [--warmup 5] [--per 10] [--json]
/* global process */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIME = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };

const argv = process.argv.slice(2);
const num = (name, dflt) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] !== undefined ? Number(argv[i + 1]) : dflt; };
const ITERS = Math.max(3, num('iters', 30));
const WARMUP = Math.max(0, num('warmup', 5));
const PER = Math.max(1, num('per', 10));
const AS_JSON = argv.includes('--json');

// 测试页骨架与 gpu.test.mjs 相同：模块脚本的 import 在顶层，报错由前面的普通脚本兜住写进 RESULT.error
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

const PAGE = HEAD + `
import * as THREE from 'three';
import { build, W, H, P_BASE } from '/engine/look/r187-look-regression.scene.mjs';
import { lookParams, LOOK_BASE } from '/engine/look/index.js';
import { createFullscreen, renderTarget } from '/engine/look/pass.js';
import { createIdPass } from '/engine/look/ids.js';
import { createInk } from '/engine/look/ink.js';

const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(1); renderer.setSize(W, H);
const gl = renderer.getContext();
const dbg = gl.getExtension('WEBGL_debug_renderer_info');
const gpu = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));

const { scene, camera } = build();
camera.updateMatrixWorld(true);

// 和 createLook 的 alloc 同构：ss=2 → ID/边缘/笔画都在 1280×960
const SS = 2, K = H / 1080, LW = W * SS, LH = H * SS;
const NEAREST = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
const idRT = new THREE.WebGLRenderTarget(LW, LH, { type: THREE.HalfFloatType, ...NEAREST, depthTexture: new THREE.DepthTexture(LW, LH, THREE.FloatType) });
const edge = renderTarget(LW, LH, NEAREST);
const line = renderTarget(LW, LH, { type: THREE.UnsignedByteType });

const fx = createFullscreen(renderer);
const idsPass = createIdPass(renderer);
const ink = createInk(fx);

const LP = lookParams({ outline: P_BASE.outline, fog: P_BASE.fog }, LOOK_BASE);
const maxWidth = idsPass.render(scene, camera, idRT) || 1;
const args = { ids: idRT, edge, line, camera, p: LP.outline, fog: LP.fog, t: P_BASE.t, k: K, ss: SS, maxWidth, fps: 24 };

// 一个计时窗连打 PER 帧再除回去：performance.now() 在这条链路上被量化到 0.1 ms，
// 单帧计时量 0.2 ms 的 pass 等于用米尺量睫毛；连打 10 帧把量化噪声稀释 10 倍。
const PER = ${PER};
const px1 = new Uint8Array(4);
function once() {
  gl.finish();
  const t0 = performance.now();
  for (let i = 0; i < PER; i++) ink.render(args);
  // readPixels 强制整条管线同步（fx.draw 之后绑定的正是 line 这个 UnsignedByte RT），比单独 finish 更稳
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px1);
  return (performance.now() - t0) / PER;
}
for (let i = 0; i < ${WARMUP}; i++) once();
const times = [];
for (let i = 0; i < ${ITERS}; i++) times.push(once());
times.sort((a, b) => a - b);
// 内容体检：全量回读 edge（HalfFloat→Uint16）与 line（UnsignedByte→Uint8），确认两个 pass 真画了东西
function stats(rt, Typed) {
  const buf = new Typed(rt.width * rt.height * 4);
  renderer.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, buf);
  let nz = 0, mx = 0;
  for (let i = 0; i < buf.length; i += 4) { if (buf[i] !== 0) nz++; if (buf[i] > mx) mx = buf[i]; }
  return { nonZero: nz, total: rt.width * rt.height, maxRaw: mx };
}
const edgeStats = stats(edge, Uint16Array);
const lineStats = stats(line, Uint8Array);

// 窗口模拟（CPU 侧，忽略 wobble 位移的近似）：每像素取 floor(中心)±4 的窗口，
// 统计像素命中率、命中窗内平均非空 4×4 块数、平均边缘纹素数 —— 解释块级循环的账
const windowSim = (() => {
  const buf = new Uint16Array(edge.width * edge.height * 4);
  renderer.readRenderTargetPixels(edge, 0, 0, edge.width, edge.height, buf);
  const W2 = edge.width, H2 = edge.height;
  const MW = Math.ceil(W2 / 4), MH = Math.ceil(H2 / 4);
  const blockHit = new Uint8Array(MW * MH);
  for (let p = 0, i = 0; p < H2; p++) for (let q = 0; q < W2; q++, i += 4) {
    if (buf[i] !== 0) blockHit[(p >> 2) * MW + (q >> 2)] = 1;
  }
  let nonEmpty = 0;
  for (let i = 0; i < blockHit.length; i++) nonEmpty += blockHit[i];
  let hitPx = 0, sumBlocks = 0, sumEdge = 0;
  const seen = new Uint8Array(9);
  for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
    let nEdge = 0, nBlock = 0;
    seen.fill(0);
    const bx0 = x >> 2, by0 = y >> 2;
    for (let dy = -4; dy <= 4; dy++) {
      const ey = y + dy;
      if (ey < 0 || ey >= H2) continue;
      const rowBase = ey * W2, byi = (ey >> 2) - by0;
      for (let dx = -4; dx <= 4; dx++) {
        const ex = x + dx;
        if (ex < 0 || ex >= W2) continue;
        if (buf[(rowBase + ex) * 4] !== 0) {
          nEdge++;
          const si = (byi + 1) * 3 + ((ex >> 2) - bx0 + 1);
          if (si >= 0 && si < 9 && !seen[si]) { seen[si] = 1; nBlock++; }
        }
      }
    }
    if (nEdge > 0) { hitPx++; sumBlocks += nBlock; sumEdge += nEdge; }
  }
  const total = W2 * H2;
  return {
    blocks: MW * MH, nonEmptyBlocks: nonEmpty, blockOcc: +(nonEmpty / (MW * MH)).toFixed(4),
    hitFrac: +(hitPx / total).toFixed(4),
    avgBlocksPerHit: hitPx ? +(sumBlocks / hitPx).toFixed(2) : 0,
    avgEdgePerHit: hitPx ? +(sumEdge / hitPx).toFixed(1) : 0,
  };
})();

// 分 pass 拆解：EXT_disjoint_timer_query_webgl2 给每笔 draw 打 GPU ns 时间戳
// （墙钟在 ANGLE/Chrome 链路上量化到 0.1 ms，单笔 0.03 ms 的 draw 量不动，只能靠 GPU 计时器）
const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
const passNames = new Map([[edge, 'edge'], [line, 'stroke']]);
const split = { edge: [], mask: [], stroke: [] };
const _draw = fx.draw.bind(fx);
const pending = [];
fx.draw = (mat, target) => {
  const name = passNames.get(target) || 'mask';
  if (!tq) { _draw(mat, target); split[name].push(NaN); return; }
  const q = gl.createQuery();
  gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
  _draw(mat, target);
  gl.endQuery(tq.TIME_ELAPSED_EXT);
  pending.push({ q, name });
};
for (let i = 0; i < 40; i++) ink.render(args);
fx.draw = _draw;
let spins0 = -1;
if (tq) {
  let spins = 0;
  while (pending.length && spins++ < 200) {
    const still = [];
    for (const p of pending) {
      if (gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) {
        split[p.name].push(gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6);
        gl.deleteQuery(p.q);
      } else still.push(p);
    }
    pending.length = 0; pending.push(...still);
    if (pending.length) await new Promise(r => setTimeout(r, 4));
  }
  spins0 = spins;
}
const med = a => { const b = a.filter(x => x === x).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN; };
const splitMs = { edge: med(split.edge), mask: med(split.mask), stroke: med(split.stroke) };

window.RESULT = {
  gpu, W, H, SS, K, LW, LH, maxWidth, n: ${ITERS}, warmup: ${WARMUP},
  medianMs: times[${ITERS} >> 1], minMs: times[0], maxMs: times[${ITERS} - 1],
  meanMs: times.reduce((a, b) => a + b, 0) / ${ITERS},
  edgeStats, lineStats, windowSim, splitMs, tq: !!tq, pendingLeft: pending.length, spinDone: spins0,
  tqKeys: tq ? (() => { const names = new Set(); for (let o = tq; o; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (/QUERY|TIMER|TIME/.test(k)) names.add(k); return [...names].sort().join(',') + ' | core AVAIL=' + gl.QUERY_RESULT_AVAILABLE + ' RES=' + gl.QUERY_RESULT; })() : null,
  samples: times,
};
` + TAIL;

let browser = null, server = null;
async function main() {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch { console.error('没有 playwright-core（先 npm run setup）'); process.exit(2); }
  server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    if (rel === '/__inkperf__/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
    const file = path.resolve(ROOT, '.' + rel);
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => { if (err) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }); res.end(data); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const angle = process.env.BEIMING_ANGLE || (process.platform === 'darwin' ? 'metal' : 'default');
  try {
    browser = await chromium.launch({ executablePath: process.env.BEIMING_CHROME || undefined, args: [...(angle === 'default' ? [] : [`--use-angle=${angle}`]), '--enable-gpu', '--ignore-gpu-blocklist'] });
  } catch (e) { console.error('无头 Chrome 起不来（先 npm run setup）：' + String(e.message).split('\n')[0]); process.exit(2); }
  const page = await browser.newPage({ viewport: { width: 640, height: 480 }, deviceScaleFactor: 1 });
  page.on('console', m => { if (m.type() === 'error') console.error('[page]', m.text().slice(0, 300)); });
  await page.goto(`http://127.0.0.1:${port}/__inkperf__/`, { waitUntil: 'commit' });
  await page.waitForFunction(() => window.RESULT !== undefined);
  const r = await page.evaluate(() => window.RESULT);
  await browser.close(); browser = null; server.close(); server = null;
  if (r.error) { console.error('页面报错：' + r.error); process.exit(1); }
  if (AS_JSON) { console.log(JSON.stringify(r)); return; }
  const f = x => x.toFixed(2).padStart(7);
  console.log(`墨线 pass 微基准 · 标定场景 ${r.W}×${r.H} ss=${r.SS}（ID/边缘/笔画 ${r.LW}×${r.LH}）· k=${r.K.toFixed(4)} maxWidth=${r.maxWidth}`);
  console.log(`GPU   ${r.gpu}`);
  console.log(`n=${r.n}（预热 ${r.warmup}）  median ${f(r.medianMs)} ms   mean ${f(r.meanMs)}   min ${f(r.minMs)}   max ${f(r.maxMs)}`);
  const pct = x => (100 * x.nonZero / x.total).toFixed(2) + '%';
  console.log(`体检  edge 非零 ${pct(r.edgeStats)}（raw max ${r.edgeStats.maxRaw}）   line 非零 ${pct(r.lineStats)}（raw max ${r.lineStats.maxRaw}）`);
  if (r.windowSim) {
    const w = r.windowSim;
    console.log(`窗口  块占用 ${(100 * w.blockOcc).toFixed(1)}%   像素命中 ${(100 * w.hitFrac).toFixed(1)}%   命中窗均 ${w.avgBlocksPerHit} 非空块 / ${w.avgEdgePerHit} 边缘纹素`);
  }
  const s = r.splitMs;
  const f3 = x => Number.isFinite(x) ? x.toFixed(3) : ' -- ';
  const sum = [s.edge, s.mask, s.stroke].every(Number.isFinite) ? (s.edge + s.mask + s.stroke).toFixed(3) : ' -- ';
  console.log(`拆解  edge ${f3(s.edge)} ms   mask ${f3(s.mask)} ms   stroke ${f3(s.stroke)} ms   GPU 合计 ${sum} ms`);
}
main().finally(() => { try { browser?.close(); } catch { /* 已关 */ } try { server?.close(); } catch { /* 已关 */ } });