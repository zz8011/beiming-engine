// 整条 A 风格后期链（engine/offscreen/tsl/look.js）对 GLSL 参考（engine/look/index.js 的 createLook，在无头 Chrome 的 WebGL 里跑）：
// 同一个场景（fixtures/ink-scene.mjs）、风格锁定 beiming-original.v1 的真实参数，bloom、调色、Kuwahara、墨线、纸纹、暗角、颗粒的合成结果过 M1 的质量门。
// 缺可选依赖、拿不到 GPU 适配器或没有无头浏览器时跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { diffRgba, meetsGate } from '../../engine/offscreen/diff.mjs';
import { startReference, PAGE_B64 } from './glsl-reference.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FIXTURE = `${ROOT}tests/offscreen/fixtures/look-work.mjs`;
const W = 320, H = 180;
const DEFAULTS = JSON.parse(readFileSync(`${ROOT}engine/style/beiming-original.v1.json`, 'utf8')).lookDefaults.params;

const REF_PAGE = `
import * as THREE from 'three';
import { createLook } from '/engine/look/index.js';
import { inkScene } from '/tests/offscreen/fixtures/ink-scene.mjs';
import { paperTile } from '/tests/offscreen/fixtures/look-paper.mjs';
${PAGE_B64}
const { W, H, ss, defaults, p, imagePaper, paperFile } = window.__ARGS;
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(1); renderer.setSize(W, H);
const look = createLook(renderer, W, H, { ss, msaa: 0, fps: 24, defaults, paperUrl: paperFile ? '/' + paperFile : null });
await look.ready;
const target = new THREE.WebGLRenderTarget(W, H, { type: THREE.UnsignedByteType, depthBuffer: false });
const { scene, camera } = inkScene(THREE, W, H);
const pp = { ...p, target };
if (imagePaper) {
  const { px, size, mid } = paperTile();
  const flipped = new Uint8Array(px.length);   // GL 的 DataTexture 第 0 行在下：把图片行序（自上而下）翻成自下而上，等于图片经 flipY 上传
  for (let y = 0; y < size; y++) flipped.set(px.subarray(y * size * 4, (y + 1) * size * 4), (size - 1 - y) * size * 4);
  const tex = new THREE.DataTexture(flipped, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.minFilter = tex.magFilter = THREE.LinearFilter; tex.needsUpdate = true;
  pp.paper = { ...(p.paper || {}), tex, mid };
}
look.render(scene, camera, pp);
const raw = new Uint8Array(W * H * 4);
renderer.readRenderTargetPixels(target, 0, 0, W, H, raw);
const out = new Uint8Array(W * H * 4);   // GL 读回自下而上，翻成自上而下
for (let y = 0; y < H; y++) out.set(raw.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
window.RESULT = { b64: b64(out) };
`;
const opaque = a => { const o = Uint8Array.from(a); for (let i = 3; i < o.length; i += 4) o[i] = 255; return o; };

async function setup(t) {
  let ref, gpu, createHost;
  try {
    ({ loadGpu: gpu } = await import('../../engine/offscreen/load.mjs'));
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await gpu();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();   // 适配器在这里才会拿，拿不到要在 try 里被跳过
    ref = await startReference();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) { t.skip(`整链对拍不可用：${e.message}`); return null; } throw e; }
  const tsl = async o => {
    globalThis.__LOOK = o;
    const host = await createHost({ gpu, width: W, height: H });
    try { return await host.renderFrame(await host.load(FIXTURE), 0); } finally { host.dispose(); }
  };
  const cmp = async (glsl, tslOpts = glsl) => {
    const base = { W, H, ss: 2, defaults: DEFAULTS };
    const g = await ref.render(REF_PAGE, { ...base, ...glsl });
    const px = await tsl({ ...base, ...tslOpts, paperFile: tslOpts.paperFile ? ROOT + tslOpts.paperFile : undefined });
    const d = diffRgba(opaque(px), opaque(g), { width: W, height: H });
    return { d, ok: meetsGate(d).ok, msg: `PSNR ${d.psnr} 最大差 ${d.maxDelta} 大差像素 ${d.bigPixels}`, px, g };
  };
  return { cmp, close: () => ref.close() };
}

test('整链对拍：风格锁定的真实参数；全部旋钮；图片纸纹；改任一项则质量门过不了', { timeout: 600000 }, async t => {
  const s = await setup(t);
  if (!s) return;
  try {
    const knobs = {
      t: 5 / 24, grade: { exposure: 1.3, warmth: 0.3, saturation: 0.7, shoulder: 0.8, lift: [0.05, 0.02, 0.1], gamma: 1.2, gain: [1, 0.95, 0.9] },
      outline: { width: 3.2, color: '#203040', tint: 0.4, darken: 0.3, breakup: 0.3 }, kuwahara: { radius: 3, farRadius: 7, farStart: 12, farEnd: 40 },
      bloom: { strength: 0.8, threshold: 0.5, radius: 0.8 }, paper: { strength: 0.2, scale: 2 }, vignette: 0.4, grain: { amount: 0.4, size: 3, holdFrames: 2 },
    };
    const cases = {
      '风格锁定的真实参数': { p: { t: 0, grade: { exposure: 1.6 } } },
      '全部旋钮': { p: knobs },
      '图片纸纹': { p: { t: 3 / 24, grade: { exposure: 1.6 }, paper: { strength: 0.14, scale: 1.5 } }, imagePaper: true },
      '风格锁定的纸纹图 paper.png': { p: { t: 0, grade: { exposure: 1.6 } }, paperFile: 'assets/plates/paper.png' },
    };
    for (const [name, o] of Object.entries(cases)) {
      const r = await s.cmp(o);
      console.log(name, r.msg);
      assert.ok(r.ok, `${name}：${r.msg}`);
      assert.ok(r.d.maxDelta <= 2, `${name}：最大差应在舍入范围内：${r.msg}`);
    }
    const base = cases['风格锁定的真实参数'];
    const wrong = {
      'bloom 关掉': { bloom: false }, '调色改了': { grade: { exposure: 1.6, warmth: 0.5 } }, '纸纹强度改了': { paper: { strength: 0.2 } },
      '墨线关掉': { outline: false }, '暗角改了': { vignette: 0.5 },   // Kuwahara 在平涂色块上几乎不改画面，它的敏感性见 kuwahara.test.mjs
    };
    for (const [name, patch] of Object.entries(wrong)) {
      const r = await s.cmp(base, { ...base, p: { ...base.p, ...patch } });
      assert.equal(r.ok, false, `${name}：质量门应该不过：${r.msg}`);
    }
    const real = cases['风格锁定的纸纹图 paper.png'];
    const proc = await s.cmp(real, { ...real, paperFile: undefined });
    assert.equal(proc.ok, false, `TSL 换回程序化纸纹时质量门应该不过（否则这一组没用上 paper.png）：${proc.msg}`);
  } finally { await s.close(); }
});

test('未支持的语义显式抛错（debug、纸纹 anchor / scaleMode、色调映射），不静默画错', { timeout: 120000 }, async t => {
  let gpu, createHost;
  try {
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏出片不可用：${e.message}`); throw e; }
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const { inkScene } = await import('./fixtures/ink-scene.mjs');
  const host = await createHost({ gpu, width: 64, height: 36 }), { THREE, TSL, renderer } = host;
  const look = createLook({ THREE, TSL, renderer }, { width: 64, height: 36, ss: 1 });
  const { scene, camera } = inkScene(THREE, 64, 36);
  try {
    const bad = {
      'paper.url': { paper: { strength: 0.1, url: '/assets/plates/paper.png' } },
    };
    for (const [name, p] of Object.entries(bad)) {
      const before = renderer.getRenderTarget();
      assert.throws(() => look.render(scene, camera, p), e => /^unsupported\./.test(e.code) && /未支持|不支持|没有/.test(e.message), name);
      assert.equal(renderer.getRenderTarget(), before, `${name}：渲染目标没有还原`);
    }
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    assert.throws(() => createLook({ THREE, TSL, renderer }, { width: 64, height: 36 }), e => e.code === 'unsupported.look');
  } finally { renderer.toneMapping = THREE.NoToneMapping; look.dispose(); host.dispose(); }
});

test('MSAA：msaa = 4 能出画面，与 msaa = 0 只在边缘上不同（深度与墨线照常工作）', { timeout: 120000 }, async t => {
  let gpu, createHost;
  try {
    ({ createHost } = await import('../../core/backends/webgpu/host.mjs'));
    gpu = await (await import('../../engine/offscreen/load.mjs')).loadGpu();
    (await createHost({ gpu, width: 64, height: 64 })).dispose();
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏出片不可用：${e.message}`); throw e; }
  const render = async msaa => {
    globalThis.__LOOK = { defaults: DEFAULTS, p: { t: 0, grade: { exposure: 1.6 } }, ss: 2, msaa };
    const host = await createHost({ gpu, width: W, height: H });
    try { return await host.renderFrame(await host.load(FIXTURE), 0); } finally { host.dispose(); }
  };
  const a = await render(0), b = await render(4);
  const d = diffRgba(opaque(b), opaque(a), { width: W, height: H });
  console.log(`msaa 4 对 0：PSNR ${d.psnr} 最大差 ${d.maxDelta} 大差像素 ${d.bigPixels}`);
  assert.ok(d.psnr > 30, `msaa 4 的画面应该与 msaa 0 相近：PSNR ${d.psnr}`);
  assert.ok(d.maxDelta > 0, 'msaa 4 应该真的改变了边缘（否则没生效）');
});

function makeTslMock() {
  const makeHarness = () => {
    const uniforms = [];
    const spyTSL = new Proxy(TSL, {
      get(target, prop, recv) {
        if (prop === 'uniform') {
          return (...args) => {
            const u = target.uniform(...args);
            uniforms.push(u);
            return u;
          };
        }
        return Reflect.get(target, prop, recv);
      },
    });
    let curRT = null, curMrt = null;
    const clearColor = new THREE.Color();
    let clearAlpha = 1;
    const renderer = {
      toneMapping: THREE.NoToneMapping,
      shadowMap: { autoUpdate: false },
      getRenderTarget: () => curRT,
      setRenderTarget: rt => { curRT = rt; },
      getClearColor: c => c.copy(clearColor),
      getClearAlpha: () => clearAlpha,
      setClearColor: (c, a = 1) => { clearColor.set(c); clearAlpha = a; },
      getMRT: () => curMrt,
      setMRT: m => { curMrt = m; },
      clear() {},
      render() {},
    };
    return { THREE, TSL: spyTSL, renderer, uniforms };
  };
  return { THREE, TSL, makeHarness };
}

function locateSeeds(look, uniforms, scene, camera) {
  look.render(scene, camera, { t: 0, outline: false, grain: { amount: 0.4, holdFrames: 1 } });
  const g0 = uniforms.map(u => u.value);
  look.render(scene, camera, { t: 10, outline: false, grain: { amount: 0.4, holdFrames: 1 } });
  const grainNodes = uniforms.filter((u, i) => u.value !== g0[i]);
  assert.equal(grainNodes.length, 1, '应该唯一识别出颗粒种子 uniform');

  look.render(scene, camera, { t: 0, outline: { width: 2, opacity: 1, boilHold: 2 }, grain: { amount: 0.4, holdFrames: 1 } });
  const b0 = uniforms.map(u => u.value);
  look.render(scene, camera, { t: 10, outline: { width: 2, opacity: 1, boilHold: 2 }, grain: { amount: 0.4, holdFrames: 1 } });
  const boilNodes = uniforms.filter((u, i) => u !== grainNodes[0] && u.value !== b0[i]);
  assert.equal(boilNodes.length, 1, '应该唯一识别出墨线沸腾种子 uniform');
  return { grainSeed: grainNodes[0], boilSeed: boilNodes[0] };
}

test('帧率绑在各自的 look 实例上：不写按 24，bindFps(30) 后颗粒在 t=1/30 按 30 算种子；显式 fps 优先，进程全局帧率不影响', async () => {
  const env = makeTslMock();
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const { filmFps, setFilmFps } = await import('../../engine/core/clock.js');
  const prevFps = filmFps();
  const hAuto = env.makeHarness();
  const hFixed = env.makeHarness();
  const lookAuto = createLook(hAuto, { width: 32, height: 18, ss: 1 });
  const lookFixed = createLook(hFixed, { width: 32, height: 18, ss: 1, fps: 24 });
  const scene = new env.THREE.Scene();
  const camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
  const grain = { t: 1 / 30, outline: false, grain: { amount: 0.4, holdFrames: 1 } };

  try {
    setFilmFps(24);
    const autoU = locateSeeds(lookAuto, hAuto.uniforms, scene, camera);
    const fixedU = locateSeeds(lookFixed, hFixed.uniforms, scene, camera);

    lookAuto.render(scene, camera, grain);
    assert.equal(autoU.grainSeed.value, 0, '不写 fps 按 24：t=1/30 颗粒种子应为 0');

    setFilmFps(30);
    lookAuto.render(scene, camera, grain);
    assert.equal(autoU.grainSeed.value, 0, '进程全局帧率改成 30 不影响已建好的实例');

    lookAuto.bindFps(30);
    lookAuto.render(scene, camera, grain);
    assert.equal(autoU.grainSeed.value, 1, '绑成 30fps 后 t=1/30 颗粒种子应为 1');

    lookFixed.bindFps(30);
    lookFixed.render(scene, camera, grain);
    assert.equal(fixedU.grainSeed.value, 0, '显式 fps: 24 的实例不被 bindFps 改写');
  } finally {
    setFilmFps(prevFps);
    lookAuto.dispose();
    lookFixed.dispose();
  }
});

test('帧率绑在各自的 look 实例上：bindFps(30) 后墨线 boilHold=2 在 t=4/30 与 t=6/30 按 30 算种子，显式 fps 优先', async () => {
  const env = makeTslMock();
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const { filmFps, setFilmFps } = await import('../../engine/core/clock.js');
  const prevFps = filmFps();
  const hAuto = env.makeHarness();
  const hFixed = env.makeHarness();
  const lookAuto = createLook(hAuto, { width: 32, height: 18, ss: 1 });
  const lookFixed = createLook(hFixed, { width: 32, height: 18, ss: 1, fps: 24 });
  const scene = new env.THREE.Scene();
  const camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
  const boil = t => ({ t, outline: { width: 2, opacity: 1, boilHold: 2 } });

  try {
    setFilmFps(24);
    const autoU = locateSeeds(lookAuto, hAuto.uniforms, scene, camera);
    const fixedU = locateSeeds(lookFixed, hFixed.uniforms, scene, camera);

    lookAuto.render(scene, camera, boil(4 / 30));
    assert.equal(autoU.boilSeed.value, 1, '不写 fps 按 24：t=4/30 且 boilHold=2 沸腾种子应为 1');

    setFilmFps(30);
    lookAuto.render(scene, camera, boil(4 / 30));
    assert.equal(autoU.boilSeed.value, 1, '进程全局帧率改成 30 不影响已建好的实例');

    lookAuto.bindFps(30);
    lookAuto.render(scene, camera, boil(4 / 30));
    assert.equal(autoU.boilSeed.value, 2, '绑成 30fps 后 t=4/30 且 boilHold=2 沸腾种子应为 2');

    lookAuto.render(scene, camera, boil(6 / 30));
    assert.equal(autoU.boilSeed.value, 3, '绑成 30fps 后 t=6/30 且 boilHold=2 沸腾种子应为 3');

    lookFixed.bindFps(30);
    lookFixed.render(scene, camera, boil(4 / 30));
    assert.equal(fixedU.boilSeed.value, 1, '显式 fps: 24 的实例不被 bindFps 改写');
  } finally {
    setFilmFps(prevFps);
    lookAuto.dispose();
    lookFixed.dispose();
  }
});

test('混合帧率同批出片：24 fps 作品同一帧的颗粒种子，单独渲与同一进程里再建一部 30 fps 作品之后渲相同；30 fps 作品按自己的帧率', async t => {
  const env = makeTslMock();
  let createFilm;
  try {
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    ({ createFilm } = await import('../../engine/offscreen/film.mjs'));
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏 Canvas 不可用：${e.message}`); throw e; }
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const { filmFps, setFilmFps } = await import('../../engine/core/clock.js');
  const prevFps = filmFps();
  const works = [];
  // 与批量出片同一条路：每部作品各建宿主、各建 look（不写 fps）、各交给 film.work，同一进程里交替出帧
  const makeWork = async fps => {
    const h = env.makeHarness();
    const scene = new env.THREE.Scene();
    const camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
    const look = createLook(h, { width: 32, height: 18, ss: 1 });
    const seeds = locateSeeds(look, h.uniforms, scene, camera);
    const film = await createFilm({ THREE: env.THREE, TSL: h.TSL, renderer: h.renderer, pipeline: () => ({ render() {} }), width: 32, height: 18 });
    const work = film.work({
      dur: 2, fps, look,
      shots: [{ in: 0, shot: { scene, camera, update() {}, look: tt => ({ t: tt, outline: false, grain: { amount: 0.4, holdFrames: 1 } }) } }],
    });
    works.push(work);
    return { work, seeds };
  };

  try {
    const a = await makeWork(24);
    a.work.render(12);
    const alone = a.seeds.grainSeed.value;
    assert.equal(alone, 12, '24 fps 作品第 12 帧单独渲：颗粒种子 12');

    const b = await makeWork(30);   // 同批的另一部作品：构建时会把进程全局帧率设成 30
    assert.equal(filmFps(), 30);
    b.work.render(12);
    assert.equal(b.seeds.grainSeed.value, 12, '30 fps 作品第 12 帧按自己的帧率：颗粒种子 12（按 24 算会是 9）');

    a.work.render(12);
    assert.equal(a.seeds.grainSeed.value, alone, '24 fps 作品第 12 帧同批重渲：颗粒种子不变');
  } finally {
    setFilmFps(prevFps);
    for (const w of works) w.dispose();
  }
});

test('混合帧率同批出片：镜头里省略帧率的 heldTime(f, n) 不随同一进程里另一部帧率不同的作品变化', { todo: '省略帧率时读的是进程全局帧率，后建的作品会改掉它；要改时钟模块的取值方式，待单独的修复合入' }, async t => {
  const env = makeTslMock();
  let createFilm;
  try {
    await (await import('../../engine/offscreen/canvas.mjs')).loadCanvas();
    ({ createFilm } = await import('../../engine/offscreen/film.mjs'));
  } catch (e) { if (String(e.code).startsWith('env.') || String(e.code).startsWith('ENV_')) return t.skip(`离屏 Canvas 不可用：${e.message}`); throw e; }
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const { filmFps, setFilmFps, heldTime } = await import('../../engine/core/clock.js');
  const prevFps = filmFps();
  const works = [];
  const makeWork = async fps => {
    const h = env.makeHarness(), rec = {};
    const scene = new env.THREE.Scene(), camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
    const film = await createFilm({ THREE: env.THREE, TSL: h.TSL, renderer: h.renderer, pipeline: () => ({ render() {} }), width: 32, height: 18 });
    const work = film.work({
      dur: 2, fps, look: createLook(h, { width: 32, height: 18, ss: 1 }),
      shots: [{ in: 0, shot: { scene, camera, update(_t, f) { rec.held = heldTime(f, 2); }, look: tt => ({ t: tt, outline: false }) } }],
    });
    works.push(work);
    return { work, rec };
  };
  try {
    const a = await makeWork(24);
    a.work.render(5);
    const alone = a.rec.held;
    assert.equal(alone, 4 / 24, '24 fps 作品第 5 帧一拍二：停在第 4 帧的时刻');
    await makeWork(30);
    a.work.render(5);
    assert.equal(a.rec.held, alone, '同批再建一部 30 fps 作品之后重渲同一帧，量化结果不变');
  } finally {
    setFilmFps(prevFps);
    for (const w of works) w.dispose();
  }
});

test('未支持的 stage 显式抛 unsupported.look，关闭状态不误报', async () => {
  const env = makeTslMock();
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const h = env.makeHarness();
  const look = createLook(h, { width: 32, height: 18, ss: 1 });
  const lookStageDefault = createLook(h, { width: 32, height: 18, ss: 1, defaults: { stage: { lights: [{ pos: [0, 2, 0] }] } } });
  const scene = new env.THREE.Scene();
  const camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
  const isUnsupportedLook = e => e?.code === 'unsupported.look' && /未支持|不支持|没有/.test(e?.message);

  try {
    const unsupportedCases = {
      'stage.lights': { stage: { lights: [{ pos: [0, 2, 0] }] } },
      'stage.haze': { stage: { haze: [{ y: 0 }] } },
      'stage.dof': { stage: { dof: { focus: 10 } } },
      'stage.shaft': { stage: { shaft: 1 } },
    };
    for (const [name, p] of Object.entries(unsupportedCases)) {
      const before = h.renderer.getRenderTarget();
      assert.throws(() => look.render(scene, camera, p), isUnsupportedLook, `${name} 应抛 unsupported.look`);
      assert.equal(h.renderer.getRenderTarget(), before, `${name} 抛错后渲染目标应保持不变`);
    }

    assert.throws(() => lookStageDefault.render(scene, camera, {}), isUnsupportedLook, 'defaults.stage 开启时应抛 unsupported.look');
    assert.doesNotThrow(() => lookStageDefault.render(scene, camera, { stage: false }), 'p.stage=false 显式关闭 defaults.stage 时不应抛错');

    for (const p of [{ stage: null }, { stage: false }, { stage: { lights: [], haze: [] } }]) {
      assert.doesNotThrow(() => look.render(scene, camera, p), `关闭 stage 时不应抛错：${JSON.stringify(p)}`);
    }
  } finally {
    look.dispose();
    lookStageDefault.dispose();
  }
});

test('未支持的各向异性 Kuwahara（kuwahara.anisotropy）显式抛 unsupported.look，各向同性与关闭态不误报', async () => {
  const env = makeTslMock();
  const { createLook } = await import('../../engine/offscreen/tsl/look.js');
  const h = env.makeHarness();
  const look = createLook(h, { width: 32, height: 18, ss: 1 });
  const scene = new env.THREE.Scene();
  const camera = new env.THREE.PerspectiveCamera(45, 32 / 18, 0.1, 100);
  const isUnsupportedLook = e => e?.code === 'unsupported.look' && /未支持|不支持|没有/.test(e?.message);

  try {
    const unsupportedCases = {
      'kuwahara.anisotropy 显式参数': { kuwahara: { radius: 4, strength: 1, anisotropy: 0.8 } },
      'kuwahara.anisotropy 继承默认强度': { kuwahara: { anisotropy: 1 } },
    };
    for (const [name, p] of Object.entries(unsupportedCases)) {
      const before = h.renderer.getRenderTarget();
      assert.throws(() => look.render(scene, camera, p), isUnsupportedLook, `${name} 应抛 unsupported.look`);
      assert.equal(h.renderer.getRenderTarget(), before, `${name} 抛错后渲染目标应保持不变`);
    }

    for (const p of [
      { kuwahara: { radius: 4, strength: 1, anisotropy: 0 } },
      { kuwahara: { radius: 4, strength: 0, anisotropy: 1 } },
      { kuwahara: false },
    ]) {
      assert.doesNotThrow(() => look.render(scene, camera, p), `各向同性或关闭 Kuwahara 不应抛错：${JSON.stringify(p)}`);
    }
  } finally {
    look.dispose();
  }
});
