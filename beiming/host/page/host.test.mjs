import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { CliError, RenderError, describeError, exitCodeFor } from './errors.mjs';
import { chromeArgs, chromiumExecutablePath, defaultAngle } from './gpu.mjs';
import { loadCards, resolveServed, startServer, startSource } from './host.mjs';
import { clipStats, lumaStats, measureEntity, toScreen } from './measure.js';

// 相机在原点看向 −Z，竖直视场角 90 度，画面 200 × 100：投影矩阵第 6 个数是 1，第 1 个数是 高 ÷ 宽
const VIEW = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const PROJ = [0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.002002, -1, 0, 0, -0.2002002, 0];
const SIZE = [200, 100];

test('投到屏幕：原点在左上角，y 向下，深度是沿 −Z 的分量', () => {
  assert.deepEqual(toScreen(VIEW, PROJ, SIZE, [0, 0, -5]), { screen: [100, 50], depth: 5, w: 5 });
  const up = toScreen(VIEW, PROJ, SIZE, [0, 5, -5]);
  assert.ok(Math.abs(up.screen[1]) < 1e-9 && up.screen[0] === 100);
  const right = toScreen(VIEW, PROJ, SIZE, [2.5, 0, -5]);
  assert.ok(Math.abs(right.screen[0] - 125) < 1e-9);
  // 相机往 +X 挪 1 米（view 是相机矩阵的逆，平移是 −1），世界原点前方的点往左偏
  const moved = [...VIEW]; moved[12] = -1;
  assert.ok(toScreen(moved, PROJ, SIZE, [0, 0, -5]).screen[0] < 100);
});

test('实体的包围盒、屏占和平面深度范围', () => {
  const m = measureEntity(VIEW, PROJ, SIZE, [[-1, -1, -4], [1, 1, -4], [-1, 1, -6], [1, -1, -6]]);
  assert.deepEqual(m.bbox3d, [-1, -1, -6, 1, 1, -4]);
  assert.deepEqual(m.depth, [4, 6]);
  assert.deepEqual(m.bbox2d.map((v) => Math.round(v * 1e6) / 1e6), [87.5, 37.5, 112.5, 62.5]);
  assert.ok(Math.abs(m.pxArea - (25 * 25) / (200 * 100)) < 1e-12);
  // 一半在画面外：屏占只算画面里的那部分
  const half = measureEntity(VIEW, PROJ, SIZE, [[-20, -1, -5], [0, 1, -5]]);
  assert.ok(Math.abs(half.pxArea - (100 * 20) / (200 * 100)) < 1e-12);
});

test('画面统计：Rec.709 亮度的百分位；溢出和压死按通道判', () => {
  const px = new Float32Array(100 * 4);
  for (let i = 0; i < 100; i++) px.set(i < 90 ? [0, 0, 0, 1] : i < 99 ? [0.5, 0.5, 0.5, 1] : [50, 50, 50, 1], i * 4);
  const s = lumaStats(px);
  assert.deepEqual(Object.keys(s), ['p1', 'p50', 'p99']);
  assert.deepEqual([s.p1, s.p50], [0, 0]);
  assert.ok(Math.abs(s.p99 - 0.5) < 1e-6);
  assert.ok(Math.abs(lumaStats(new Float32Array([0, 1, 0, 1])).p50 - 0.7152) < 1e-6);
  assert.deepEqual(clipStats(px), { clipHigh: 0.01, clipLow: 0.9 });
  // 只有一个通道到 1 也算溢出；有一个通道大于 0 就不算压死
  assert.deepEqual(clipStats(new Float32Array([1, 0, 0, 1, 0, 0.001, 0, 1])), { clipHigh: 0.5, clipLow: 0 });

  // 大画幅（超过 1024 像素，走保序基数选择路径）：含负值、-0、极小值、大 HDR 值、平坦分布与 NaN 回退，与 Float32Array.sort 逐位一致
  const refLuma = (rgba) => {
    const n = rgba.length / 4, luma = new Float32Array(n);
    for (let i = 0; i < n; i++) luma[i] = 0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2];
    luma.sort();
    const at = (q) => luma[Math.max(0, Math.ceil(q * n) - 1)];
    return { p1: at(0.01), p50: at(0.5), p99: at(0.99) };
  };
  const bigN = 4096;
  const rand = new Float32Array(bigN * 4);
  for (let i = 0; i < bigN; i++) {
    const v = (((i * 2654435761) >>> 0) / 4294967296 - 0.15) * 10;
    rand[i * 4] = v; rand[i * 4 + 1] = v * 0.8; rand[i * 4 + 2] = v * 1.2; rand[i * 4 + 3] = 1;
  }
  rand[0] = -0; rand[1] = -0; rand[2] = -0;
  rand[4] = -Infinity; rand[5] = 0; rand[6] = 0;
  rand[8] = Infinity; rand[9] = 0; rand[10] = 0;
  const flat = new Float32Array(bigN * 4);
  for (let i = 0; i < bigN; i++) flat.set(i < 4000 ? [0.05, 0.05, 0.05, 1] : [0.9, 0.9, 0.9, 1], i * 4);
  const withNan = new Float32Array(flat);
  withNan[12] = Number.NaN;
  for (const sample of [rand, flat, withNan]) {
    const expected = refLuma(sample);
    const actual = lumaStats(sample);
    assert.ok(Object.is(actual.p1, expected.p1) && Object.is(actual.p50, expected.p50) && Object.is(actual.p99, expected.p99),
      `大画幅 lumaStats 与 sort 不一致：actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
  }
});

test('静态服务只放行本系统的代码、three 和锁定的字体（含 routes/c-style/fonts 的分片与清单），跳不出去', () => {
  assert.match(resolveServed('/beiming/host/page/runtime.js'), /beiming[\\/]host[\\/]page[\\/]runtime\.js$/);
  assert.match(resolveServed('/node_modules/three/build/three.module.js?x=1'), /three\.module\.js$/);
  assert.match(resolveServed('/node_modules/three/build/three.core.js'), /three\.core\.js$/);
  assert.match(resolveServed('/routes/c-style/fonts/fonts.json'), /routes[\\/]c-style[\\/]fonts[\\/]fonts\.json$/);
  assert.match(resolveServed('/routes/c-style/fonts/mashanzheng-00.woff2'), /routes[\\/]c-style[\\/]fonts[\\/]mashanzheng-00\.woff2$/);
  for (const bad of [
    '/node_modules/three-webgpu/build/three.module.js', '/node_modules/three/package.json',
    '/package.json', '/beiming/../package.json', '/beiming/%2e%2e/%2e%2e/etc/passwd', '/engine/render/lib/gpu.mjs', '/beiming/README.md', '/%zz',
    '/routes/c-style/fonts/OFL.txt', '/routes/c-style/fonts/fetch.mjs', '/routes/c-style/fonts/README.md', '/routes/c-style/fonts/../fonts.json',
  ]) {
    assert.equal(resolveServed(bad), null, bad);
  }
});

test('静态服务放行 core/kernel 数学核，非法路径与非 JS 模块仍为 404', async (t) => {
  const repo = await mkdtemp(join(tmpdir(), 'beiming-kernel-assets-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await mkdir(join(repo, 'core/kernel'), { recursive: true });
  for (const ext of ['js', 'mjs', 'json', 'woff2']) await writeFile(join(repo, `core/kernel/asset.${ext}`), 'asset');
  const fixture = await startServer(repo);
  t.after(() => fixture.close());
  for (const [ext, status] of [['js', 200], ['mjs', 200], ['json', 404], ['woff2', 404]]) {
    assert.equal((await fetch(`${fixture.origin}/core/kernel/asset.${ext}`)).status, status, ext);
  }
  for (const name of ['time.mjs', 'interp.mjs']) {
    assert.match(resolveServed(`/core/kernel/${name}`), new RegExp(`core[\\\\/]kernel[\\\\/]${name.replace('.', '\\.')}$`));
  }
  const server = await startServer();
  t.after(() => server.close());
  for (const name of ['time.mjs', 'interp.mjs']) {
    const res = await fetch(`${server.origin}/core/kernel/${name}`);
    assert.equal(res.status, 200, name);
    assert.match(res.headers.get('content-type'), /^text\/javascript/);
    assert.match(await res.text(), /export /, name);
  }
  for (const bad of [
    '/core/kernel/time.js.map', '/core/kernel/README.md', '/core/kernel/time.txt',
    '/core/kernel/%2e%2e/api/runtime.mjs', '/core/kernel/%2e%2e/%2e%2e/package.json',
  ]) {
    assert.equal(resolveServed(bad), null, bad);
    assert.equal((await fetch(server.origin + bad)).status, 404, bad);
  }
});

test('静态服务照真实路径再判一遍：放行目录里的符号链接指到目录外面的、文件不存在的都是 404', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'beiming-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'fonts'));
  await mkdir(join(root, 'routes/c-style/fonts'), { recursive: true });
  await mkdir(join(root, 'core/kernel'), { recursive: true });
  await mkdir(join(root, 'outside'));
  await writeFile(join(root, 'core/kernel/time.mjs'), 'export const time = 1;');
  await writeFile(join(root, 'core/kernel/bad.json'), '{"bad":true}');
  await writeFile(join(root, 'fonts/ok.woff2'), 'ok');
  await writeFile(join(root, 'routes/c-style/fonts/mashanzheng-00.woff2'), 'shard0');
  await writeFile(join(root, 'routes/c-style/fonts/fonts.json'), '{"ok":true}');
  await writeFile(join(root, 'routes/c-style/fonts/OFL.txt'), 'ofl');
  await writeFile(join(root, 'outside/secret.woff2'), 'secret');
  await writeFile(join(root, 'outside/secret.json'), '{"secret":true}');
  await writeFile(join(root, 'outside/secret.mjs'), 'export const secret = true;');
  await writeFile(join(root, 'fonts/notes.md'), 'notes');
  try {
    await symlink(join(root, 'outside/secret.woff2'), join(root, 'fonts/leak.woff2'));
    await symlink(join(root, 'outside'), join(root, 'fonts/dir'));
    await symlink(join(root, 'fonts/ok.woff2'), join(root, 'fonts/alias.woff2'));
    await symlink(join(root, 'fonts/notes.md'), join(root, 'fonts/notes.woff2'));
    await symlink(join(root, 'outside/secret.mjs'), join(root, 'core/kernel/leak.mjs'));
    await symlink(join(root, 'outside/secret.woff2'), join(root, 'routes/c-style/fonts/leak.woff2'));
    await symlink(join(root, 'routes/c-style/fonts/OFL.txt'), join(root, 'routes/c-style/fonts/ofl.woff2'));
  } catch (e) {
    t.skip(`这台机器建不了符号链接：${e.code}`);
    return;
  }
  // 链接指到放行目录里面的同类文件照常给，交回的是真实路径
  const ok = await realpath(join(root, 'fonts/ok.woff2'));
  const shardOk = await realpath(join(root, 'routes/c-style/fonts/mashanzheng-00.woff2'));
  const jsonOk = await realpath(join(root, 'routes/c-style/fonts/fonts.json'));
  const kernelOk = await realpath(join(root, 'core/kernel/time.mjs'));
  assert.match(resolveServed('/core/kernel/time.mjs', root), /time\.mjs$/);
  assert.equal(resolveServed('/core/kernel/time.mjs', root), kernelOk);
  assert.equal(resolveServed('/core/kernel/bad.json', root), null);
  assert.equal(resolveServed('/core/kernel/leak.mjs', root), null);
  assert.deepEqual([resolveServed('/fonts/ok.woff2', root), resolveServed('/fonts/alias.woff2', root)], [ok, ok]);
  assert.deepEqual([resolveServed('/routes/c-style/fonts/mashanzheng-00.woff2', root), resolveServed('/routes/c-style/fonts/fonts.json', root)], [shardOk, jsonOk]);
  const bad = [
    '/fonts/leak.woff2', '/fonts/dir/secret.woff2', '/fonts/notes.woff2', '/fonts/none.woff2',
    '/routes/c-style/fonts/leak.woff2', '/routes/c-style/fonts/ofl.woff2', '/routes/c-style/fonts/OFL.txt', '/routes/c-style/fonts/other.json',
  ];
  for (const url of bad) assert.equal(resolveServed(url, root), null, url);

  const server = await startServer(root);
  t.after(() => server.close());
  const get = async (url) => { const res = await fetch(server.origin + url); return [res.status, await res.text()]; };
  assert.deepEqual(await get('/fonts/alias.woff2'), [200, 'ok']);
  assert.deepEqual(await get('/core/kernel/time.mjs'), [200, 'export const time = 1;']);
  assert.deepEqual(await get('/core/kernel/bad.json'), [404, '']);
  assert.deepEqual(await get('/core/kernel/leak.mjs'), [404, '']);
  for (const url of bad) assert.deepEqual(await get(url), [404, ''], url);
});

test('页面宿主保留浏览器原生的全局 Proxy，不注入 beiming.three.isProxy 全局标记', async (t) => {
  let source;
  try { source = await startSource(); } catch (e) { t.skip(`起不了浏览器：${String(e.message).split('\n')[0]}`); return; }
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-host-proxy-'));
  t.after(async () => {
    await source.stop();
    await rm(workspace, { recursive: true, force: true });
  });
  const entry = `data:text/javascript,${encodeURIComponent(`
    export function build(ctx) {
      const { THREE } = ctx;
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, ctx.size[0] / ctx.size[1], 0.1, 100);
      scene.add(camera);
      let proxySrc = '';
      try { proxySrc = Function.prototype.toString.call(globalThis.Proxy); } catch (e) { proxySrc = 'THREW:' + e.message; }
      let revocableSrc = '';
      try { revocableSrc = Function.prototype.toString.call(globalThis.Proxy.revocable); } catch (e) { revocableSrc = 'THREW:' + e.message; }
      const desc = Object.getOwnPropertyDescriptor(globalThis, Symbol.for('beiming.three.isProxy'));
      const proxied = new Proxy({ x: 7 }, { get(o, k, r) { return k === 'x' ? o.x + 1 : Reflect.get(o, k, r); } });
      return {
        scene,
        camera,
        entities: {},
        state() {},
        meta() {
          return {
            texts: [
              { id: 'proxy.src', text: proxySrc, bbox2d: [0, 0, 1, 1] },
              { id: 'revocable.src', text: revocableSrc, bbox2d: [0, 0, 1, 1] },
            ],
            readings: {
              hasProxySymbol: desc === undefined ? 0 : 1,
              proxyWorks: proxied.x,
            },
          };
        },
        dispose() {},
      };
    }
  `)}`;
  const session = await source.open(
    {
      film: 'host-proxy-probe',
      output: { size: [64, 64], fps: '24/1' },
      shot: { id: 's01', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', entry, colorRef: 'display', seed: 1 },
    },
    { lock: null, tier: 'final', workspace, filmDir: dirname(fileURLToPath(import.meta.url)) },
  );
  try {
    const { meta } = await session.render(0, {}, ['color']);
    const texts = Object.fromEntries(meta.texts.map((x) => [x.id, x.text]));
    assert.match(texts['proxy.src'], /^function Proxy\(\) \{ \[native code\] \}$/);
    assert.match(texts['revocable.src'], /^function revocable\(\) \{ \[native code\] \}$/);
    assert.equal(meta.readings.hasProxySymbol, 0);
    assert.equal(meta.readings.proxyWorks, 8);
  } finally {
    await session.close();
  }
});

test('three/page 无全局 Proxy 登记器时，camera.drift@1、camera.fit@1、camera.orbit@1 的 cards-data 镜头均可正常渲染第 0 帧', async (t) => {
  const dirs = ['cards/camera/drift', 'cards/camera/fit', 'cards/camera/orbit'];
  const lib = await loadCards(dirs);
  let source;
  try { source = await startSource({ cards: dirs }); } catch (e) { t.skip(`起不了浏览器：${String(e.message).split('\n')[0]}`); return; }
  const workspace = await mkdtemp(join(tmpdir(), 'beiming-host-cam-cards-'));
  t.after(async () => {
    await source.stop();
    await rm(workspace, { recursive: true, force: true });
  });
  const film = 'host-camera-cards-probe';
  const cases = [
    ['s01', 'camera.drift@1', { mode: 'linear', pos: [0, 0, 3], pushMeters: 0.5 }],
    ['s02', 'camera.fit@1', { bbox: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] }, aspect: 1 }],
    ['s03', 'camera.orbit@1', { target: [0, 0, 0], distance: 4, frames: 1 }],
  ];
  const lock = {
    format: 'lock/1.0',
    issuer: 'local',
    film,
    contracts: '0.1.0',
    seeds: { film: 20261124, s01: 11, s02: 12, s03: 13, probe: 14 },
    shots: { s01: { shutterSamples: 1 }, s02: { shutterSamples: 1 }, s03: { shutterSamples: 1 }, probe: { shutterSamples: 1 } },
    sources: { three: { version: '0.187.0', host: 'page' } },
    cards: Object.fromEntries(Object.entries(lib).map(([name, { card, sha256 }]) => {
      const { level, host, source: srcVer, gpu } = card.status[0];
      return [name, { version: card.version, impl: [...card.livesIn], sha256, verified: { level, host, source: srcVer, gpu } }];
    })),
    assets: {},
    templates: {},
    view: {},
  };
  const filmDir = dirname(fileURLToPath(import.meta.url));
  for (const [id, use, params] of cases) {
    const session = await source.open(
      {
        film,
        output: { size: [64, 64], fps: '24/1' },
        shot: { id, in: 0, out: 1, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display', cards: [{ as: 'cam', use, params }] },
      },
      { lock, tier: 'final', workspace, filmDir },
    );
    try {
      const { meta, layers } = await session.render(0, {}, ['color']);
      assert.deepEqual(layers.color.shape, [64, 64, 4], use);
      assert.deepEqual(layers.color.components, ['R', 'G', 'B', 'A'], use);
      assert.match(layers.color.hash, /^sha256:[0-9a-f]{64}$/, use);
      const raw = await readFile(join(workspace, layers.color.file));
      assert.equal(raw.byteLength, 64 * 64 * 4 * 4, use);
      assert.deepEqual(meta.ext?.['page.load']?.camera, { tracksHasCamera: true, from: 'tracks' }, use);
    } finally {
      await session.close();
    }
  }
  const probeEntry = `data:text/javascript,${encodeURIComponent(`
    export function build(ctx) {
      const { THREE } = ctx;
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
      scene.add(camera);
      return {
        scene,
        camera,
        entities: {},
        state() {},
        meta() {
          return {
            texts: [{ id: 'proxy.src', text: Function.prototype.toString.call(globalThis.Proxy), bbox2d: [0, 0, 1, 1] }],
            readings: { hasProxySymbol: Object.getOwnPropertyDescriptor(globalThis, Symbol.for('beiming.three.isProxy')) === undefined ? 0 : 1 },
          };
        },
        dispose() {},
      };
    }
  `)}`;
  const probe = await source.open(
    {
      film,
      output: { size: [64, 64], fps: '24/1' },
      shot: { id: 'probe', in: 0, out: 1, source: 'three', host: 'page', mode: 'native-code', entry: probeEntry, colorRef: 'display' },
    },
    { lock, tier: 'final', workspace, filmDir },
  );
  try {
    const { meta } = await probe.render(0, {}, ['color']);
    assert.equal(meta.texts[0].text, 'function Proxy() { [native code] }');
    assert.equal(meta.readings.hasProxySymbol, 0);
  } finally {
    await probe.close();
  }
});

test('stop 在 browser.close 抛错时仍关闭本地静态服务并保留原始错误', async (t) => {
  const origLaunch = chromium.launch;
  const listening = channel('beiming.frame-http.listening');
  let origin;
  let closeCalls = 0;
  const capture = (event) => { origin = event.origin; };
  listening.subscribe(capture);
  chromium.launch = async () => ({
    async close() {
      closeCalls++;
      throw new Error('browser close boom');
    },
  });
  t.after(() => {
    chromium.launch = origLaunch;
    listening.unsubscribe(capture);
  });

  const source = await startSource();
  assert.equal((await fetch(origin)).status, 200);
  await assert.rejects(() => source.stop(), /browser close boom/);
  assert.equal(closeCalls, 1);
  await assert.rejects(fetch(origin), /fetch failed/);
});

test('chromiumExecutablePath 只把缺包错误分类为 env.playwright-missing', () => {
  for (const code of ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']) {
    const missing = Object.assign(new Error('Cannot find module playwright-core'), { code });
    assert.throws(() => chromiumExecutablePath(() => { throw missing; }), e => {
      return e instanceof RenderError && e.code === 'env.playwright-missing' && e.hint.includes('npm ci（或 beiming setup）');
    });
  }
  const broken = new Error('playwright installation is corrupt');
  assert.throws(() => chromiumExecutablePath(() => { throw broken; }), e => e === broken);
});

test('BEIMING_ANGLE 在当前平台非法时 defaultAngle、chromeArgs 与 startSource 均直接报 usage.angle', async (t) => {
  const invalidAngle = process.platform === 'darwin' ? 'vulkan' : 'metal';
  const prevAngle = process.env.BEIMING_ANGLE;
  const origLaunch = chromium.launch;
  let launchCalls = 0;
  chromium.launch = async (...args) => {
    launchCalls++;
    return origLaunch.apply(chromium, args);
  };
  process.env.BEIMING_ANGLE = invalidAngle;
  t.after(() => {
    chromium.launch = origLaunch;
    if (prevAngle === undefined) delete process.env.BEIMING_ANGLE;
    else process.env.BEIMING_ANGLE = prevAngle;
  });

  const isUsageAngle = (e) => e instanceof RenderError && e.code === 'usage.angle' && e.exitCode === 2;
  assert.throws(() => defaultAngle(), isUsageAngle, 'defaultAngle 不得吞掉非法 BEIMING_ANGLE');
  assert.throws(() => chromeArgs(), isUsageAngle, 'chromeArgs 不得静默回退到非法 BEIMING_ANGLE');
  await assert.rejects(() => startSource(), isUsageAngle, 'startSource 必须先校验 ANGLE 后端');
  assert.equal(launchCalls, 0, '非法 BEIMING_ANGLE 时不得启动浏览器');
});

test('host/page/errors.mjs 派生 errors.json 退出码并识别跨副本 CliError/RenderError', () => {
  assert.equal(exitCodeFor('auth.base-readonly'), 4);
  assert.equal(exitCodeFor('timeout.render'), 124);
  assert.equal(exitCodeFor('timeoutfoo'), 1);
  assert.equal(new RenderError('auth.base-readonly', '无权写入').exitCode, 4);
  assert.equal(new RenderError('timeoutfoo', '非超时').exitCode, 1);

  class ForeignCliError extends Error {
    constructor(code, message, hint = null, exitCode = 2) {
      super(message);
      this.name = 'CliError';
      this.code = code;
      this.hint = hint;
      this.exitCode = exitCode;
    }
    toJSON() { return { code: this.code, message: this.message, hint: this.hint }; }
  }
  Object.defineProperty(ForeignCliError, 'name', { value: 'CliError' });
  class ForeignRenderError extends ForeignCliError {
    constructor(code, message, hint = null, exitCode = 2) {
      super(code, message, hint, exitCode);
      this.name = 'RenderError';
    }
  }
  Object.defineProperty(ForeignRenderError, 'name', { value: 'RenderError' });

  const foreign = new ForeignRenderError('usage.bad-value', '第一行\n第二行', null, 2);
  assert.equal(foreign instanceof CliError, true, '独立副本 RenderError 应满足 instanceof CliError');
  assert.equal(foreign instanceof RenderError, true, '独立副本 RenderError 应满足 instanceof RenderError');
  assert.deepEqual(describeError(foreign), {
    code: 'usage.bad-value',
    message: '第一行\n第二行',
    hint: null,
    exitCode: 2,
  });
});
