// 北冥引擎 · D 路线（北冥光追，决定 D13）运行时、视锥投影、打包探针与真机 1 帧冒烟测试
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { runCli, sha256 } from '../../core/foundation/cli.mjs';
import * as pathtraceRuntime from '../../engine/pathtrace/runtime.mjs';
import {
  LOCK_PATH,
  command as runtimeCommand,
  detectPlatform,
  loadLock,
  probePathtraceGpu,
  resolvePathtrace,
} from '../../engine/pathtrace/runtime.mjs';
import {
  bundlePathtraceFilm,
  dropUnreadSampling,
  command as bundleCommand,
} from '../../engine/pathtrace/bundle.mjs';
import {
  MAX_WAFER_THICKNESS_M,
  createWaferHudMaterial,
  definePathtraceFilm,
  enforceWaferThickness,
  frameSeed,
  placeInCameraFrustum,
  projectBoxToPixels,
} from '../../engine/pathtrace/index.js';
import { loadCanvas } from '../../engine/offscreen/canvas.mjs';

const TITLE_FONT = { file: path.resolve(LOCK_PATH, '../../../fonts/NotoSansSC-var.woff2'), family: 'Noto Sans SC', weight: 400 };   // 随仓库的 58 个字，离线画片名用
const noCanvas = await loadCanvas().then(() => false, () => '缺可选依赖 @napi-rs/canvas');

function captureIo(env = {}) {
  let out = '';
  let err = '';
  const stdout = new Writable({
    write(chunk, _enc, cb) { out += chunk.toString(); cb(); },
  });
  const stderr = new Writable({
    write(chunk, _enc, cb) { err += chunk.toString(); cb(); },
  });
  return {
    stdout,
    stderr,
    env,
    signals: false,
    setExitCode: false,
    readOut: () => out,
    readErr: () => err,
  };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function writeMockSdk(sdkDir) {
  const sceneDir = path.join(sdkDir, 'packages', 'scene', 'src');
  const gameplayDir = path.join(sdkDir, 'packages', 'gameplay', 'src');
  fs.mkdirSync(sceneDir, { recursive: true });
  fs.mkdirSync(gameplayDir, { recursive: true });

  fs.writeFileSync(
    path.join(sceneDir, 'index.ts'),
    [
      'export class Color { r = 0; g = 0; b = 0; constructor(v: number = 0) { this.r = v; } }',
      'export class Scene { children: unknown[] = []; background: unknown = null; add(...xs: unknown[]) { this.children.push(...xs); return this; } }',
      'export class PerspectiveCamera {',
      '  fov: number; aspect: number; near: number; far: number;',
      '  position = { x: 0, y: 0, z: 5, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  up = { x: 0, y: 1, z: 0 };',
      '  target = { x: 0, y: 0, z: 0 };',
      '  constructor(fov = 45, aspect = 16 / 9, near = 0.05, far = 200) {',
      '    this.fov = fov; this.aspect = aspect; this.near = near; this.far = far;',
      '  }',
      '  lookAt(x: number, y: number, z: number) { this.target = { x, y, z }; return this; }',
      '}',
      'export class PlaneGeometry { w: number; h: number; constructor(w = 1, h = 1) { this.w = w; this.h = h; } }',
      'export class Mesh {',
      '  geometry: unknown; material: unknown; visible = true; movable = false;',
      '  position = { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  quaternion = { x: 0, y: 0, z: 0, w: 1, set(x: number, y: number, z: number, w: number) { this.x = x; this.y = y; this.z = z; this.w = w; } };',
      '  scale = { x: 1, y: 1, z: 1, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  constructor(geometry: unknown, material: unknown) { this.geometry = geometry; this.material = material; }',
      '}',
      'export class Texture { uri: string; constructor(uri: string) { this.uri = uri; } }',
    ].join('\n') + '\n',
  );

  fs.copyFileSync(new URL('../film/fixtures/mock-gameplay.mjs', import.meta.url), path.join(gameplayDir, 'index.ts'));
}

test('loadLock 读取并校验 runtime.lock.json 结构', async () => {
  const lock = loadLock();
  assert.equal(lock.schemaVersion, 1);
  assert.equal(lock.license, 'MIT');
  assert.match(lock.commit, /^[0-9a-f]{40}$/);
  assert.ok(lock.platforms['linux-x64']);
  assert.match(lock.platforms['linux-x64'].binarySha256, /^[0-9a-f]{64}$/);
  assert.equal(typeof lock.platforms['linux-x64'].oidn, 'boolean');
  assert.equal(path.basename(LOCK_PATH), 'runtime.lock.json');

  await withTempDir('bm-pt-lock-', async dir => {
    const badPath = path.join(dir, 'bad.lock.json');
    fs.writeFileSync(badPath, JSON.stringify({ schemaVersion: 1, version: '0.1.0', commit: 'short', platforms: {} }));
    assert.throws(
      () => loadLock(badPath),
      err => err.exitCode === 4 && String(err.code).startsWith('contract.'),
    );
  });
});

test('resolvePathtrace 与 probePathtraceGpu 处理缺失、哈希不匹配（退出码 3）、有效缓存与跨平台设备探测', async () => {
  await withTempDir('bm-pt-rt-', async dir => {
    const plat = detectPlatform();
    const binContent = Buffer.from('mock-pathtrace-binary-v1\n', 'utf8');
    const goodHash = sha256(binContent);
    const mockLock = {
      schemaVersion: 1,
      upstream: 'ThreeRT (meshy-dev/ThreeRT)',
      commit: 'c946cc96bdb08979224e851a7fc67a066b1b456b',
      version: '0.1.1-test',
      license: 'MIT',
      platforms: {
        [plat]: {
          binary: 'bin/threert-render',
          binarySha256: goodHash,
          oidn: false,
        },
      },
    };

    // 1. 缺失可执行文件 -> 退出码 3
    await assert.rejects(
      () => resolvePathtrace({ env: { HOME: dir, USERPROFILE: dir }, cwd: dir, lock: mockLock, platform: plat }),
      err => err.exitCode === 3 && err.code === 'env.pathtrace-missing',
    );

    // 2. 放入篡改内容 -> 哈希不匹配退出码 3
    const cacheRoot = path.join(dir, '.cache', 'beiming', 'pathtrace', mockLock.version);
    const binPath = path.join(cacheRoot, 'bin', 'threert-render');
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, 'corrupted-binary');

    await assert.rejects(
      () => resolvePathtrace({ env: { HOME: dir, USERPROFILE: dir }, cwd: dir, lock: mockLock, platform: plat }),
      err => err.exitCode === 3 && err.code === 'env.pathtrace-hash-mismatch',
    );

    // 3. 写入匹配哈希的二进制 -> verified = true
    fs.writeFileSync(binPath, binContent);
    const resolved = await resolvePathtrace({
      env: { HOME: dir, USERPROFILE: dir },
      cwd: dir,
      lock: mockLock,
      platform: plat,
    });
    assert.equal(resolved.exe, binPath);
    assert.equal(resolved.homeDir, cacheRoot);
    assert.equal(resolved.presetsDir, path.join(cacheRoot, 'presets'));
    assert.equal(resolved.sdkDir, path.join(cacheRoot, 'sdk'));
    assert.equal(resolved.binarySha256, goodHash);
    assert.equal(resolved.verified, true);
    assert.equal(resolved.oidn, false);

    // 4. 跨平台设备探测（用当前 node 原生可执行文件 + --import 预加载钩子，Linux / macOS / Windows 均不经 sh 或 .cmd）
    const hookPath = path.join(dir, 'gpu-info-hook.mjs');
    fs.writeFileSync(
      hookPath,
      'import path from "node:path";\n'
      + 'if (process.argv[1] && path.basename(process.argv[1]) === "info") {\n'
      + '  process.stdout.write(JSON.stringify({ adapter: "MockGPU", backend: "Vulkan", hwrt: true }) + "\\n");\n'
      + '  process.exit(0);\n'
      + '}\n',
    );
    const mockNodeOpts = [process.env.NODE_OPTIONS, `--import ${pathToFileURL(hookPath).href}`].filter(Boolean).join(' ');
    const probed = probePathtraceGpu(process.execPath, { env: { ...process.env, NODE_OPTIONS: mockNodeOpts } });
    assert.equal(probed.ok, true);
    assert.equal(probed.adapter, 'MockGPU');
    assert.equal(probed.hwrt, true);
  });
});

test('runtime.mjs 与 bundle.mjs 满足 CLI --help 无副作用与 --json 信封规范', async () => {
  const helpIo = captureIo();
  const helpCode = await runCli(runtimeCommand, ['--help'], helpIo);
  assert.equal(helpCode, 0);
  assert.match(helpIo.readOut(), /pathtrace-runtime/);
  assert.equal(helpIo.readErr(), '');

  const bundleHelpIo = captureIo();
  const bundleHelpCode = await runCli(bundleCommand, ['--help'], bundleHelpIo);
  assert.equal(bundleHelpCode, 0);
  assert.match(bundleHelpIo.readOut(), /pathtrace-bundle/);

  const badOptIo = captureIo();
  const badCode = await runCli(runtimeCommand, ['--unknown-flag', '--json'], badOptIo);
  assert.equal(badCode, 2);
  const badEnv = JSON.parse(badOptIo.readOut());
  assert.equal(badEnv.schemaVersion, 1);
  assert.equal(badEnv.ok, false);
  assert.equal(badEnv.exitCode, 2);
  assert.equal(badEnv.error.code, 'usage.unknown-option');

  await withTempDir('bm-pt-cli-', async dir => {
    const plat = detectPlatform();
    const binBuf = Buffer.from('mock-pt-exe', 'utf8');
    const lockFile = path.join(dir, 'lock.json');
    const cacheHome = path.join(dir, '.cache', 'beiming', 'pathtrace', '0.1.1-mock');
    const exePath = path.join(cacheHome, 'bin', 'threert-render');
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, binBuf);
    fs.writeFileSync(lockFile, JSON.stringify({
      schemaVersion: 1,
      upstream: 'ThreeRT (meshy-dev/ThreeRT)',
      commit: 'c946cc96bdb08979224e851a7fc67a066b1b456b',
      version: '0.1.1-mock',
      license: 'MIT',
      platforms: {
        [plat]: { binary: 'bin/threert-render', binarySha256: sha256(binBuf), oidn: false },
      },
    }));

    // status --json 在缺少 presets/sdk 时仍返回运行时哈希状态（ok: true）
    const statusIo = captureIo({ HOME: dir, USERPROFILE: dir });
    const stCode = await runCli(runtimeCommand, ['status', '--lock', lockFile, '--json'], statusIo);
    assert.equal(stCode, 0);
    const stJson = JSON.parse(statusIo.readOut());
    assert.equal(stJson.ok, true);
    assert.equal(stJson.data.verified, true);
    assert.equal(stJson.data.presetsReady, false);

    // check --json 在缺少 presets/sdk 时退出 3
    const chkFailIo = captureIo({ HOME: dir, USERPROFILE: dir });
    const chkFailCode = await runCli(runtimeCommand, ['check', '--lock', lockFile, '--json'], chkFailIo);
    assert.equal(chkFailCode, 3);
    const chkFailJson = JSON.parse(chkFailIo.readOut());
    assert.equal(chkFailJson.error.code, 'env.pathtrace-incomplete');

    // 补齐 presets 与 sdk 后 check --json 退出 0
    fs.mkdirSync(path.join(cacheHome, 'presets'), { recursive: true });
    fs.writeFileSync(path.join(cacheHome, 'presets', 'cinematic.json'), '{}');
    fs.writeFileSync(path.join(cacheHome, 'presets', 'preview.json'), '{}');
    writeMockSdk(path.join(cacheHome, 'sdk'));

    const chkOkIo = captureIo({ HOME: dir, USERPROFILE: dir });
    const chkOkCode = await runCli(runtimeCommand, ['check', '--lock', lockFile, '--json'], chkOkIo);
    assert.equal(chkOkCode, 0);
    const chkOkJson = JSON.parse(chkOkIo.readOut());
    assert.equal(chkOkJson.ok, true);
    assert.equal(chkOkJson.data.presetsReady, true);
    assert.equal(chkOkJson.data.sdkReady, true);
  });
});

test('placeInCameraFrustum、projectBoxToPixels、createWaferHudMaterial 与 frameSeed 精度及防冲灰契约', () => {
  const s0 = frameSeed(2026, 0);
  const s0Again = frameSeed(2026, 0);
  const s1 = frameSeed(2026, 1);
  assert.equal(s0, s0Again);
  assert.notEqual(s0, s1);
  assert.ok(Number.isInteger(s0) && s0 >= 0 && s0 <= 0xffffffff);

  const camera = {
    fov: 42,
    near: 0.05,
    position: { x: -0.6, y: 0.35, z: 5.2 },
    up: { x: 0, y: 1, z: 0 },
    target: { x: 0.1, y: 0.05, z: 0 },
  };
  const mesh = {
    position: { x: 0, y: 0, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
  };

  const targetBox = [144, 88, 460, 108];
  const placed = placeInCameraFrustum(mesh, camera, 1.2, targetBox, 1920, 1080);
  assert.ok(placed.scale[2] <= MAX_WAFER_THICKNESS_M);
  assert.ok(mesh.scale.z <= MAX_WAFER_THICKNESS_M);

  const roundTrip = projectBoxToPixels(mesh, camera, 1920, 1080);
  assert.ok(roundTrip);
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(roundTrip[i] - targetBox[i]) < 1e-3,
      `第 ${i} 维像素误差过大：期望 ${targetBox[i]}，实际 ${roundTrip[i]}`,
    );
  }

  // 摄影机后方的包围盒返回 null
  const behind = projectBoxToPixels({ min: [-1, -1, 12], max: [1, 1, 14] }, camera, 1920, 1080);
  assert.equal(behind, null);

  // 防冲灰 HUD 材质注入 o.base = vec3<f32>(0.0); o.specular = 0.0; 且强制薄晶片约束
  const hudMat = createWaferHudMaterial({ uri: 'hud.png' }, { boost: 40 });
  assert.equal(hudMat.emissiveIntensity, 40);
  assert.equal(hudMat.maxThickness, MAX_WAFER_THICKNESS_M);
  assert.match(hudMat.shader.fn.code, /o\.base\s*=\s*vec3(?:<f32>)?\(0\.0\)\s*;/);
  assert.match(hudMat.shader.fn.code, /o\.specular\s*=\s*0\.0\s*;/);

  const thickMesh = { scale: { x: 2, y: 1, z: 0.5 } };
  enforceWaferThickness(thickMesh);
  assert.equal(thickMesh.scale.z, MAX_WAFER_THICKNESS_M);

  // definePathtraceFilm 纯帧号探针契约
  const def = definePathtraceFilm(({ width, height }) => ({
    scene: {},
    camera,
    renderFrame(_f, ctx) {
      assert.equal(ctx.width, width);
      assert.equal(ctx.height, height);
    },
    textsAt(f) {
      return f < 4 ? [{ id: 'title', text: '北冥光追', box: [120, 80, 300, 64], alpha: 1, font: '600 42px "Noto Sans SC"' }] : [];
    },
  }));
  assert.equal(def.evaluation, 'absolute');
  const probed = def.probeFilm({
    film: {
      schemaVersion: 2,
      output: { width: 1920, height: 1080, fps: 24, frameCount: 8 },
      shots: [{ id: 'S01', in: 0, out: 8 }],
    },
  });
  assert.equal(probed.frames.length, 8);
  assert.equal(probed.summary.length, 1);
  assert.equal(probed.summary[0].frameCount, 4);
});

test('definePathtraceFilm 的 set 钩子：载荷带出片编排的作业标记时写一行就删键，游戏状态只留 frame 与 hideTexts；没带的不写，格式不对的只删不写', () => {
  const def = definePathtraceFilm(() => ({ scene: {}, camera: {}, renderFrame() {} }));
  const logged = [];
  const info = console.info;
  console.info = (...a) => logged.push(a.map(String).join(' '));
  // 照宿主的走法：set 钩子靠 tx.set 往游戏状态里写，载荷里别的键不进状态
  const set = payload => { const state = {}; def.handlers.set({ set(k, v) { state[k] = v; } }, payload); return state; };
  const tag = nonce => `${nonce}:23`;
  try {
    const payload = { frame: 22, hideTexts: true, __beimingServeJob: tag('a'.repeat(32)) };
    assert.deepEqual(set(payload), { frame: 22, hideTexts: true });
    assert.deepEqual(logged, [`[beiming-job:${tag('a'.repeat(32))}]`], '标记原样交给 console.info，由渲染程序冠 [game] 写错误输出');
    assert.deepEqual(payload, { frame: 22, hideTexts: true }, '跑完 set 载荷里就不剩标记键');
    // 打包探测、MCP 后端发的作业不带标记：一个字都不写
    assert.deepEqual(set({ frame: 3 }), { frame: 3 });
    assert.deepEqual(set({ frame: 4, hideTexts: false, __beimingServeJob: undefined }), { frame: 4, hideTexts: false });
    assert.equal(logged.length, 1);
    // 格式不对的（带换行往错误输出塞行、位数不对、大写、作业号不是整数、不是字符串）：键照样删，错误输出一个字不写
    for (const bad of ['abc', `${tag('a'.repeat(32))}\n[game error] 伪造的一行`, tag('a'.repeat(31)), tag('A'.repeat(32)), `${'a'.repeat(32)}:1e7`, 23, null, { id: 23 }]) {
      const p = { frame: 5, __beimingServeJob: bad };
      assert.deepEqual(set(p), { frame: 5 });
      assert.deepEqual(Object.keys(p), ['frame'], `格式不对的标记 ${JSON.stringify(bad)} 也要删掉`);
    }
    assert.equal(logged.length, 1);
    // 旧运行时没有 __host_log：写不出标记只影响报错定位，作业不能因此失败
    console.info = () => { throw new Error('__host_log is not defined'); };
    assert.deepEqual(set({ frame: 6, __beimingServeJob: tag('b'.repeat(32)) }), { frame: 6 });
  } finally { console.info = info; }
});

test('打包时给了片名字体，作品工厂函数就拿到当前片名的字形；没给的旧作品拿到 null，启动数据不变', { skip: noCanvas }, async () => {
  await withTempDir('bm-pt-title-', async dir => {
    const sdkDir = path.join(dir, 'sdk'), filmDir = path.join(dir, 'film');
    writeMockSdk(sdkDir);
    fs.mkdirSync(filmDir);
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');
    fs.writeFileSync(path.join(filmDir, 'scene.ts'), [
      'import { PerspectiveCamera, Scene } from "@threert/scene";',
      `import { definePathtraceFilm } from ${JSON.stringify(engineIndexRel)};`,
      'export default definePathtraceFilm(({ title }) => ({',
      '  scene: new Scene(),',
      '  camera: new PerspectiveCamera(42, 1, 0.05, 100),',
      '  renderFrame() {},',
      '  textsAt() {',
      '    const text = title ? [title.text, title.em, title.width, title.font, title.alpha.length === title.width * title.height, Math.max(...title.alpha.slice(0, title.width)), title.alpha.includes(255)].join("|") : "没有字形";',
      '    return [{ id: "t", text, box: [0, 0, 10, 10] }];',
      '  },',
      '}));',
    ].join('\n'));
    const film = title => ({ schemaVersion: 2, id: 'pt-title', title, route: 'd', backend: 'pathtrace', entry: 'scene.ts', output: { width: 1920, height: 1080, fps: 24, frameCount: 1 }, shots: [{ id: 'S01', in: 0, out: 1 }], events: [] });
    const run = async (title, options) => {
      const r = await bundlePathtraceFilm({ filmDir, sdkDir, film: film(title), probeOut: path.join(dir, 'out'), ...options });
      return { text: r.probe.frames[0].items[0].text.split('|'), boot: JSON.parse(/__BEIMING_FILM_BOOT__ = (.*);/.exec(fs.readFileSync(r.bundlePath, 'utf8'))[1]) };
    };

    for (const options of [{}, { titleFont: null }]) {   // 出片链给没写 fonts 的旧作品传 null
      const old = await run('品牌短片', options);
      assert.deepEqual(old.text, ['没有字形']);
      assert.deepEqual(Object.keys(old.boot), ['film', 'width', 'height', 'fps']);
    }

    const hd = await run('品牌  短片·2026', { titleFont: TITLE_FONT });
    assert.deepEqual([hd.text[0], hd.text[1], ...hd.text.slice(3)], ['品牌 短片·2026', '130', 'Noto Sans SC', 'true', '0', 'true']);
    assert.equal((await run('概念样片', { titleFont: TITLE_FONT })).text[0], '概念样片', '改了片名，字形跟着变');
    assert.equal((await run('品牌短片', { titleFont: TITLE_FONT, width: 3840, height: 2160 })).text[1], '259', '4K 的字形按 4K 画');
    const long = await run('品牌短片概念样片远航洋淞口醒钟镜眼识别分发未已提送', { titleFont: TITLE_FONT });
    assert.ok(Number(long.text[2]) <= 1920 && Number(long.text[1]) < 130, `长片名的字形不超过画面宽：${long.text}`);

    // 直接运行打包脚本：--font 给字体文件，字族与字重取 film.json 的 fonts 第一项
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify({ ...film('品牌短片'), fonts: [{ family: '片名黑体', source: 'noto-sans-sc', weight: 300 }] }));
    const io = captureIo({});
    assert.equal(await runCli(bundleCommand, [filmDir, '--sdk', sdkDir, '--out', path.join(dir, 'cli'), '--font', TITLE_FONT.file, '--json'], io), 0, io.readErr());
    const cli = JSON.parse(fs.readFileSync(path.join(dir, 'cli/work/texts.json'), 'utf8')).frames[0].items[0].text.split('|');
    assert.deepEqual([cli[0], cli[3]], ['品牌短片', '片名黑体']);
  });
});

test('bundlePathtraceFilm 使用隔离模拟 SDK 打包 scene.ts（同时兼容 index.js 与 index.ts 导入）并导出 events / timeline / texts.json', async () => {
  await withTempDir('bm-pt-bundle-', async dir => {
    const sdkDir = path.join(dir, 'sdk');
    writeMockSdk(sdkDir);

    for (const ext of ['index.js', 'index.ts']) {
      const filmDir = path.join(dir, `film-${ext.replace('.', '-')}`);
      fs.mkdirSync(filmDir, { recursive: true });
      const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', ext)).split(path.sep).join('/');

      const filmJson = {
        schemaVersion: 2,
        id: 'unit-pt',
        title: '光追单元测例',
        route: 'd',
        backend: 'pathtrace',
        entry: 'scene.ts',
        output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 12 },
        shots: [
          { id: 'S01', in: 0, out: 6 },
          { id: 'S02', in: 6, out: 12 },
        ],
        events: [
          { id: 'hit.open', frame: 0, shot: 'S01', audio: 'sub' },
          { id: 'hit.cut', frame: 6, shot: 'S02', audio: 'impact' },
        ],
        pathtrace: { preset: 'cinematic', spp: 16, animaticSpp: 4, denoise: 'auto', seed: 2026 },
      };
      fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(filmJson, null, 2));

      const sceneTs = [
        'import { Mesh, PerspectiveCamera, PlaneGeometry, Scene, Texture } from "@threert/scene";',
        `import { createWaferHudMaterial, definePathtraceFilm, frameSeed, placeInCameraFrustum, projectBoxToPixels } from ${JSON.stringify(engineIndexRel)};`,
        '',
        'export default definePathtraceFilm(({ width, height }) => {',
        '  const scene = new Scene();',
        '  const camera = new PerspectiveCamera(42, width / height, 0.05, 100);',
        '  camera.position.set(0, 0, 5);',
        '  camera.lookAt(0, 0, 0);',
        '  const hudMat = createWaferHudMaterial(new Texture("hud.png"), { boost: 30 });',
        '  const card = new Mesh(new PlaneGeometry(1, 1), hudMat);',
        '  scene.add(card);',
        '  return {',
        '    scene,',
        '    camera,',
        '    renderFrame(frame, ctx) {',
        '      const jitter = (frameSeed(ctx.seed, frame) % 5) * 0.0001;',
        '      card.visible = !ctx.hideTexts;',
        '      placeInCameraFrustum(card, camera, 1.0 + jitter, [160, 96, 360, 72], width, height);',
        '    },',
        '    textsAt(frame, ctx) {',
        '      const box = projectBoxToPixels(card, camera, width, height);',
        '      if (!box || frame < 2) return [];',
        '      return [{ id: "hud.main", text: `SHOT-${ctx.shot}`, box, alpha: 1, font: "600 32px \\"Barlow Condensed\\"" }];',
        '    },',
        '  };',
        '});',
      ].join('\n');
      fs.writeFileSync(path.join(filmDir, 'scene.ts'), sceneTs);

      const outDir = path.join(dir, `run-out-${ext.replace('.', '-')}`);
      const res = await bundlePathtraceFilm({ filmDir, sdkDir, probeOut: outDir });
      assert.ok(fs.existsSync(res.bundlePath), ext);
      assert.ok(fs.existsSync(res.eventsPath), ext);
      assert.ok(fs.existsSync(res.timelinePath), ext);
      assert.ok(fs.existsSync(res.textsPath), ext);

      const ev = JSON.parse(fs.readFileSync(res.eventsPath, 'utf8'));
      assert.equal(ev.dur, 0.5);
      assert.equal(ev.ev.length, 2);

      const tl = JSON.parse(fs.readFileSync(res.timelinePath, 'utf8'));
      assert.equal(tl.frameCount, 12);
      assert.equal(tl.shots.length, 2);

      const texts = JSON.parse(fs.readFileSync(res.textsPath, 'utf8'));
      assert.equal(texts.frames.length, 12);
      assert.equal(texts.frames[0].items.length, 0);
      assert.equal(texts.frames[3].items.length, 1);
      assert.equal(texts.frames[3].items[0].text, 'SHOT-S01');
      assert.equal(texts.frames[8].items[0].text, 'SHOT-S02');
      assert.equal(texts.summary.length, 2);
      assert.ok(Math.abs(texts.frames[3].items[0].box[0] - 160) < 0.5);
    }
  });
});

test('真机 GPU 1 帧冒烟（当本地缓存运行时与 GPU 可用时执行，产物写临时目录并自动清理）', async t => {
  let rt;
  try {
    rt = await resolvePathtrace();
  } catch {
    t.skip('本地未安装光追运行时缓存，跳过真机 1 帧冒烟');
    return;
  }
  if (!fs.existsSync(path.join(rt.presetsDir, 'preview.json')) || !fs.existsSync(path.join(rt.sdkDir, 'packages', 'scene'))) {
    t.skip('本地光追缓存缺少 presets 或 sdk，跳过真机 1 帧冒烟');
    return;
  }
  const gpu = probePathtraceGpu(rt.exe);
  if (!gpu.ok) {
    t.skip(`当前环境无可用 Vulkan/Metal/DX12 光追设备（${gpu.error}），跳过真机 1 帧冒烟`);
    return;
  }

  let cleanedDir = '';
  await withTempDir('bm-pt-gpu-smoke-', async dir => {
    cleanedDir = dir;
    const filmDir = path.join(dir, 'smoke-film');
    fs.mkdirSync(filmDir, { recursive: true });
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');

    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify({
      schemaVersion: 2,
      id: 'gpu-smoke',
      title: '光追单帧冒烟',
      route: 'd',
      backend: 'pathtrace',
      entry: 'scene.ts',
      output: { profile: 'web-1080p24', width: 320, height: 180, fps: 24, frameCount: 2 },
      shots: [{ id: 'S01', in: 0, out: 2 }],
      events: [],
      pathtrace: { preset: 'preview', spp: 2, animaticSpp: 2, denoise: 'auto', seed: 2026 },
    }, null, 2));

    fs.writeFileSync(path.join(filmDir, 'scene.ts'), [
      'import { BoxGeometry, Color, Mesh, MeshStandardMaterial, PerspectiveCamera, PlaneGeometry, RectAreaLight, Scene } from "@threert/scene";',
      `import { definePathtraceFilm } from ${JSON.stringify(engineIndexRel)};`,
      '',
      'export default definePathtraceFilm(({ width, height }) => {',
      '  const scene = new Scene();',
      '  scene.background = new Color(0x0a0e17);',
      '  const floor = new Mesh(new PlaneGeometry(12, 12), new MeshStandardMaterial({ color: 0x1e2636, roughness: 0.2, metalness: 0.85 }));',
      '  floor.rotation.x = -Math.PI * 0.5;',
      '  floor.position.set(0, -0.8, 0);',
      '  scene.add(floor);',
      '  const monolith = new Mesh(new BoxGeometry(1.1, 1.4, 0.5), new MeshStandardMaterial({ color: 0xd8e6f5, roughness: 0.18, metalness: 0.92 }));',
      '  monolith.movable = true;',
      '  scene.add(monolith);',
      '  const key = new RectAreaLight(new Color(0xf0f6ff), 120, 4.0, 2.5);',
      '  key.position.set(1.8, 2.2, 3.4);',
      '  key.lookAt(0, 0, 0);',
      '  scene.add(key);',
      '  const camera = new PerspectiveCamera(42, width / height, 0.05, 80);',
      '  camera.position.set(0, 0.25, 4.2);',
      '  camera.lookAt(0, 0, 0);',
      '  camera.setManualExposure(4.5);',
      '  scene.add(camera);',
      '  return {',
      '    scene,',
      '    camera,',
      '    renderFrame(frame) {',
      '      monolith.rotation.y = 0.35 + frame * 0.1;',
      '    },',
      '  };',
      '});',
    ].join('\n'));

    const bundled = await bundlePathtraceFilm({ filmDir, sdkDir: rt.sdkDir, probeOut: path.join(dir, 'out') });
    const { code } = await dropUnreadSampling(bundled.bundlePath, [0]);
    assert.doesNotMatch(code.split('\n', 1)[0], /spp/i, '真场景库也要看得出场景没读过采样数');
    fs.writeFileSync(bundled.bundlePath, code);
    const outPng = path.join(dir, 'frame_000000.png');
    const jobLine = JSON.stringify({
      id: 1,
      game: bundled.bundlePath,
      assets: filmDir,
      room: 'gpu-smoke',
      seed: 2026,
      state: { frame: 0 },
      seq: 1,
      time: 0,
      spp: 2,
      preset: 'preview',
      width: 320,
      height: 180,
      out: outPng,
    }) + '\n';

    const proc = spawnSync(rt.exe, ['serve', '--presets', rt.presetsDir], {
      input: jobLine,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(proc.status, 0, `threert-render serve 退出异常：${proc.stderr || proc.stdout}`);
    const lines = proc.stdout.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    const jobRes = lines.find(x => x.id === 1);
    assert.ok(jobRes?.ok, `单帧光追作业失败：${JSON.stringify(jobRes)}`);

    const pngBuf = fs.readFileSync(outPng);
    assert.deepEqual([...pngBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(pngBuf.readUInt32BE(16), 320);
    assert.equal(pngBuf.readUInt32BE(20), 180);
    assert.ok(pngBuf.length > 512);
  });

  assert.equal(fs.existsSync(cleanedDir), false, '临时渲染目录应已彻底清理');
});

function writeTemplateMockSdk(sdkDir) {
  const sceneDir = path.join(sdkDir, 'packages', 'scene', 'src');
  const gameplayDir = path.join(sdkDir, 'packages', 'gameplay', 'src');
  fs.mkdirSync(sceneDir, { recursive: true });
  fs.mkdirSync(gameplayDir, { recursive: true });

  fs.writeFileSync(
    path.join(sceneDir, 'index.ts'),
    [
      'export class Color { value: number; constructor(v: number = 0) { this.value = v; } }',
      'export class MaterialFunction {',
      '  name: string; params: Record<string, number>; code: string;',
      '  constructor(name: string, spec: { params?: Record<string, number>; code?: string } = {}) {',
      '    this.name = name; this.params = spec.params ?? {}; this.code = spec.code ?? "";',
      '  }',
      '  with(params: Record<string, number>) { return { fn: this, params: { ...this.params, ...params } }; }',
      '}',
      'export class SkyGradient {',
      '  opts: Record<string, unknown>; glow: unknown = null;',
      '  constructor(opts: Record<string, unknown> = {}) { this.opts = opts; }',
      '  setGlow(color: number, intensity: number, spread: number) { this.glow = { color, intensity, spread }; }',
      '}',
      'export class MeshStandardMaterial {',
      '  name: string; emissiveIntensity: number; shader: unknown = null;',
      '  constructor(opts: Record<string, unknown> = {}) {',
      '    this.name = String(opts.name ?? "");',
      '    this.emissiveIntensity = Number(opts.emissiveIntensity ?? 0);',
      '  }',
      '}',
      'export class MeshPhysicalMaterial extends MeshStandardMaterial {}',
      'export class PlaneGeometry { w: number; h: number; constructor(w = 1, h = 1) { this.w = w; this.h = h; } }',
      'export class BoxGeometry { w: number; h: number; d: number; constructor(w = 1, h = 1, d = 1) { this.w = w; this.h = h; this.d = d; } }',
      'export class Group {',
      '  children: unknown[] = []; movable = false;',
      '  add(...xs: unknown[]) { this.children.push(...xs); return this; }',
      '}',
      'export class Scene extends Group { background: unknown = null; environment: unknown = null; fog: unknown = null; }',
      'export class Mesh {',
      '  geometry: unknown; material: unknown; visible = true; movable = false;',
      '  position = { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  rotation = { x: 0, y: 0, z: 0 };',
      '  quaternion = { x: 0, y: 0, z: 0, w: 1, set(x: number, y: number, z: number, w: number) { this.x = x; this.y = y; this.z = z; this.w = w; } };',
      '  scale = { x: 1, y: 1, z: 1, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  constructor(geometry: unknown, material: unknown) { this.geometry = geometry; this.material = material; }',
      '}',
      'export class RectAreaLight {',
      '  color: unknown; intensity: number; width: number; height: number; card = true; movable = false;',
      '  position = { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  target = { x: 0, y: 0, z: 0 };',
      '  constructor(color: unknown, intensity = 1, width = 1, height = 1) { this.color = color; this.intensity = intensity; this.width = width; this.height = height; }',
      '  lookAt(x: number, y: number, z: number) { this.target = { x, y, z }; return this; }',
      '}',
      'export class SpotLight {',
      '  color: unknown; intensity: number; movable = false;',
      '  position = { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  target = { position: { x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } } };',
      '  constructor(color: unknown, intensity = 1) { this.color = color; this.intensity = intensity; }',
      '}',
      'export class PerspectiveCamera {',
      '  fov: number; aspect: number; near: number; far: number; exposure = 1;',
      '  position = { x: 0, y: 0, z: 5, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; } };',
      '  up = { x: 0, y: 1, z: 0 };',
      '  target = { x: 0, y: 0, z: 0 };',
      '  constructor(fov = 45, aspect = 16 / 9, near = 0.05, far = 200) {',
      '    this.fov = fov; this.aspect = aspect; this.near = near; this.far = far;',
      '  }',
      '  lookAt(x: number, y: number, z: number) { this.target = { x, y, z }; return this; }',
      '  setManualExposure(v: number) { this.exposure = v; }',
      '}',
      'export class Texture { uri: string; constructor(uri: string) { this.uri = uri; } }',
      'export class DataTexture { width: number; height: number; data: Uint8Array; wrap = "repeat"; constructor(width: number, height: number, data: Uint8Array) { this.width = width; this.height = height; this.data = data; } }',
    ].join('\n') + '\n',
  );

  fs.writeFileSync(
    path.join(gameplayDir, 'index.ts'),
    [
      'export function defineGame<T>(g: T): T { return g; }',
      'export function installNodeHost(g: unknown): unknown {',
      '  (globalThis as Record<string, unknown>).__threert = g;',
      '  return g;',
      '}',
    ].join('\n') + '\n',
  );
}

function evalPathtraceBundle(bundlePath) {
  const code = fs.readFileSync(bundlePath, 'utf8');
  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    JSON,
    Error,
    TypeError,
    RangeError,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox, { filename: bundlePath, timeout: 60000 });
  return sandbox.__BEIMING_PT_MOD__;
}

function findMaterialByName(node, name) {
  if (!node || typeof node !== 'object') return null;
  if (node.material?.name === name) return node.material;
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      const hit = findMaterialByName(child, name);
      if (hit) return hit;
    }
  }
  return null;
}

test('光追模版 scene.ts 按整数帧镜头表与事件表求值：切 30fps / retime 不提前切镜不冻帧、动作时长一致且尊重 film.json 预设', { skip: noCanvas }, async () => {
  const repoRoot = path.resolve(LOCK_PATH, '../../..');
  const tplSceneSrc = fs.readFileSync(path.join(repoRoot, 'routes/d-pathtrace/template/scene.ts'), 'utf8');
  const tplFilmRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'routes/d-pathtrace/template/film.json'), 'utf8'));

  await withTempDir('bm-pt-tpl-timing-', async dir => {
    const sdkDir = path.join(dir, 'sdk');
    writeTemplateMockSdk(sdkDir);

    async function runVariant(tag, filmJson) {
      const filmDir = path.join(dir, tag);
      fs.mkdirSync(filmDir, { recursive: true });
      const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');
      const patchedScene = tplSceneSrc.replace('../../engine/pathtrace/index.js', engineIndexRel);
      fs.writeFileSync(path.join(filmDir, 'scene.ts'), patchedScene);
      fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(filmJson, null, 2));

      const bundled = await bundlePathtraceFilm({ filmDir, sdkDir, probeOut: path.join(dir, `out-${tag}`), titleFont: TITLE_FONT });
      const mod = evalPathtraceBundle(bundled.bundlePath);
      const setupRes = mod.setup({});
      const emberMat = findMaterialByName(setupRes.scene, 'amber-core-seam');
      assert.ok(emberMat, `${tag}: 应找到暖金导光核材质`);
      const sampleAt = f => {
        mod.frame({ time: f / filmJson.output.fps, state: { frame: f, hideTexts: false } });
        return {
          fov: setupRes.camera.fov,
          camZ: setupRes.camera.position.z,
          ember: emberMat.emissiveIntensity,
        };
      };
      return { bundled, setupRes, sampleAt };
    }

    // 1. 24fps 基准（72 帧，S01 [0,36)，S02 [36,72)，sweep-strike=12，reveal-lock=40）
    const film24 = {
      ...tplFilmRaw,
      id: 'tpl-24',
      title: '品牌短片',
    };
    const r24 = await runVariant('v24', film24);

    // 2. 切 30fps（90 帧，S01 [0,45)，S02 [45,90)，sweep-strike=15，reveal-lock=50，preset=preview）
    const film30 = {
      ...tplFilmRaw,
      id: 'tpl-30',
      title: '概念样片',
      output: { profile: 'web-1080p30', width: 1920, height: 1080, fps: 30, frameCount: 90 },
      fps: 30,
      dur: 3,
      shots: [
        { id: 'S01', in: 0, out: 45, evaluation: 'absolute', transition: 'cut' },
        { id: 'S02', in: 45, out: 90, evaluation: 'absolute', transition: 'cut' },
      ],
      events: [
        { id: 'sweep-strike', frame: 15, shot: 'S01', audio: 'arc-sweep', visual: 'grazing-flare', domain: 'sfx' },
        { id: 'reveal-lock', frame: 50, shot: 'S02', audio: 'anvil-lock', visual: 'monolith-reveal', domain: 'sfx' },
      ],
      pathtrace: { ...tplFilmRaw.pathtrace, preset: 'preview' },
    };
    const r30 = await runVariant('v30', film30);

    // preset 不能被模版硬编码 'cinematic' 覆盖
    assert.equal(r30.setupRes.options.preset, 'preview', 'film.json 的 pathtrace.preset 不应被模版硬编码覆盖');

    // 30fps 第 36 帧仍属于 S01，不得提前切镜或提前出标题
    assert.equal(r30.sampleAt(36).fov, 36, '30fps 第 36 帧仍应处于 S01（fov 36）');
    assert.equal(r30.bundled.probe.frames[36].items.length, 0, '30fps 第 36 帧不应提前出现 S02 铭牌文字');
    assert.equal(r30.sampleAt(44).fov, 36, '30fps 第 44 帧仍应处于 S01');
    assert.equal(r30.sampleAt(45).fov, 40, '30fps 第 45 帧应切入 S02（fov 40）');
    assert.equal(r30.bundled.probe.frames[45].items.length, 1, '30fps 第 45 帧应显示铭牌文字');
    assert.equal(r30.bundled.probe.frames[45].items[0].alpha, 0.94, '30fps 第 45 帧锁止前铭牌透明度应为 0.94');
    assert.equal(r30.bundled.probe.frames[50].items[0].alpha, 1, '30fps 第 50 帧（reveal-lock）起铭牌透明度应为 1');

    // 30fps 第 71–89 帧不能冻住：相机应持续推进
    const z71 = r30.sampleAt(71).camZ;
    const z80 = r30.sampleAt(80).camZ;
    const z89 = r30.sampleAt(89).camZ;
    assert.ok(z89 < z80 && z80 < z71, `30fps 第 71–89 帧镜头应持续推进，实际 z=[${z71}, ${z80}, ${z89}]`);
    assert.ok(Math.abs(z71 - z89) > 0.05, `30fps 第 71–89 帧推进幅度过小（疑似冻帧）：${Math.abs(z71 - z89)}`);

    // 24fps 与 30fps 同物理时刻的动作时长一致
    assert.ok(Math.abs(r24.sampleAt(12).ember - r30.sampleAt(15).ember) < 1e-6, 't=0.5s 掠射峰值强度在 24fps 与 30fps 下应一致');
    assert.ok(Math.abs(r24.sampleAt(16).ember - r30.sampleAt(20).ember) < 1e-6, 't=0.5s+1/6s 掠射脉冲衰减宽度在 24fps 与 30fps 下应一致');
    assert.ok(Math.abs(r24.sampleAt(40).ember - r30.sampleAt(50).ember) < 1e-6, 'reveal-lock 瞬间强度在 24fps 与 30fps 下应一致');
    assert.ok(Math.abs(r24.sampleAt(52).ember - r30.sampleAt(65).ember) < 1e-6, 'reveal-lock 后 +0.5s 衰减在 24fps 与 30fps 下应一致');

    // 3. retime 改切点后（24fps，S01 [0,48)，S02 [48,96)，sweep-strike=18，reveal-lock=54）
    const filmRetime = {
      ...tplFilmRaw,
      id: 'tpl-retime',
      title: '远航',
      output: { profile: 'web-1080p24', width: 1920, height: 1080, fps: 24, frameCount: 96 },
      fps: 24,
      dur: 4,
      shots: [
        { id: 'S01', in: 0, out: 48, evaluation: 'absolute', transition: 'cut' },
        { id: 'S02', in: 48, out: 96, evaluation: 'absolute', transition: 'cut' },
      ],
      events: [
        { id: 'sweep-strike', frame: 18, shot: 'S01', audio: 'arc-sweep', visual: 'grazing-flare', domain: 'sfx' },
        { id: 'reveal-lock', frame: 54, shot: 'S02', audio: 'anvil-lock', visual: 'monolith-reveal', domain: 'sfx' },
      ],
    };
    const rRet = await runVariant('vretime', filmRetime);
    assert.equal(rRet.sampleAt(36).fov, 36, 'retime 后第 36 帧仍应在 S01');
    assert.equal(rRet.bundled.probe.frames[47].items.length, 0, 'retime 后第 47 帧仍不应显示 S02 铭牌');
    assert.equal(rRet.sampleAt(48).fov, 40, 'retime 后第 48 帧才应切至 S02');
    assert.equal(rRet.bundled.probe.frames[53].items[0].alpha, 0.94, 'retime 后第 53 帧应在锁止前');
    assert.equal(rRet.bundled.probe.frames[54].items[0].alpha, 1, 'retime 后第 54 帧应锁止');
    assert.ok(rRet.sampleAt(95).camZ < rRet.sampleAt(71).camZ, 'retime 后第 71–95 帧不得冻住');
  });
});

test('光追模版的片名：整个第二镜都是当前片名的字形，底牌跟着字走，太长整行缩小，关字只关字不关底牌', { skip: noCanvas }, async () => {
  const repoRoot = path.resolve(LOCK_PATH, '../../..');
  const tplFilm = JSON.parse(fs.readFileSync(path.join(repoRoot, 'routes/d-pathtrace/template/film.json'), 'utf8'));
  const long = '品牌短片概念样片远航洋淞口醒钟镜眼识别分发未已提送品牌短片';   // 30 个字
  const land = { left: 0.05, top: 0.05, right: 0.05, bottom: 0.05 }, tall = { left: 0.06, top: 0.08, right: 0.12, bottom: 0.18 };

  await withTempDir('bm-pt-tpl-title-', async dir => {
    const sdkDir = path.join(dir, 'sdk'), filmDir = path.join(dir, 'film');
    writeTemplateMockSdk(sdkDir);
    fs.mkdirSync(filmDir);
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');
    fs.writeFileSync(path.join(filmDir, 'scene.ts'),
      fs.readFileSync(path.join(repoRoot, 'routes/d-pathtrace/template/scene.ts'), 'utf8').replace('../../engine/pathtrace/index.js', engineIndexRel));
    const bundle = (title, width, height, options = { titleFont: TITLE_FONT }) =>
      bundlePathtraceFilm({ filmDir, sdkDir, probeOut: path.join(dir, 'out'), film: { ...tplFilm, id: 'tpl-title', title }, width, height, ...options });

    const measured = {};
    for (const [tag, title, W, H, safe] of [
      ['短', '品牌短片·2026', 1920, 1080, land], ['长', long, 1920, 1080, land],
      ['4K', '品牌短片·2026', 3840, 2160, land], ['竖屏长', long, 1080, 1920, tall],
    ]) {
      const { bundlePath, probe } = await bundle(title, W, H);
      assert.deepEqual(Array.from(probe.frames, f => f.items.map(i => i.text).join()), [...Array(36).fill(''), ...Array(36).fill(title)], `${tag}：第二镜每一帧都报片名`);
      const mod = evalPathtraceBundle(bundlePath), { scene, camera } = mod.setup({});
      const meshOf = name => scene.children.find(m => m.material?.name === name);
      const glyphs = meshOf('title-glyphs'), plate = meshOf('title-plate');
      const tex = glyphs.material.shader.textures.HudTex;
      assert.ok(!('d' in glyphs.geometry), '字贴在平板上：贴在方块上会从背面透出反字');
      assert.equal(tex.wrap, 'clamp');
      assert.equal(tex.data.length, tex.width * tex.height * 4);

      mod.frame({ time: 0, state: { frame: 0, hideTexts: false } });
      assert.deepEqual([glyphs.visible, plate.visible], [false, false], '第一镜没有片名');
      mod.frame({ time: 0, state: { frame: 54, hideTexts: true } });
      assert.deepEqual([glyphs.visible, plate.visible], [false, true], '关字只关字，底牌留着');
      mod.frame({ time: 0, state: { frame: 54, hideTexts: false } });
      assert.deepEqual([glyphs.visible, plate.visible], [true, true]);

      const [x, y, w, h] = projectBoxToPixels(glyphs, camera, W, H), [px, py, pw, ph] = projectBoxToPixels(plate, camera, W, H);
      probe.frames[54].items[0].box.forEach((v, i) => assert.ok(Math.abs(v - [x, y, w, h][i]) < 0.6, `${tag}：报的框就是这行字的外框`));
      assert.ok(Math.abs(w / h - tex.width / tex.height) < 0.01, `${tag}：字没有被拉扁`);
      assert.ok(px < x && py < y && px + pw > x + w && py + ph > y + h, `${tag}：底牌包住整行字`);
      assert.ok(px >= safe.left * W && py >= safe.top * H && px + pw <= W * (1 - safe.right) && py + ph <= H * (1 - safe.bottom), `${tag}：整块牌子在安全区里`);
      measured[tag] = { x, y, w, h };
    }
    assert.ok(measured['长'].w <= 0.341 * 1920 && measured['长'].h < 0.6 * measured['短'].h, '长片名整行缩小');
    assert.ok(Math.abs(measured['4K'].w - 2 * measured['短'].w) < 4, '4K 的版式就是 1080p 的两倍');

    await assert.rejects(bundle('品牌短片', 1920, 1080, {}), e => e.exitCode === 4 && /没有片名/.test(e.message) && /film\.json.*fonts/.test(e.hint), '没带片名字体打包时，提示说清要写 fonts，不悄悄少一行字，也不答非所问');
  });
});

test('pathtrace.overlay = "page" 在场景入口与打包探测阶段明确拒绝（退出码 4），手册亦如实标明未实现', async () => {
  const repoRoot = path.resolve(LOCK_PATH, '../../..');
  const dummyCamera = { fov: 42, near: 0.05, position: { x: 0, y: 0, z: 5 }, up: { x: 0, y: 1, z: 0 }, target: { x: 0, y: 0, z: 0 } };
  const def = definePathtraceFilm(() => ({
    scene: {},
    camera: dummyCamera,
    renderFrame() {},
  }));

  const pageOverlayFilm = {
    schemaVersion: 2,
    id: 'overlay-reject',
    title: '叠层拒绝测试',
    route: 'd',
    backend: 'pathtrace',
    entry: 'scene.ts',
    output: { width: 1920, height: 1080, fps: 24, frameCount: 4 },
    shots: [{ id: 'S01', in: 0, out: 4 }],
    events: [],
    pathtrace: { preset: 'cinematic', spp: 8, animaticSpp: 4, denoise: 'auto', seed: 2026, overlay: 'page' },
  };

  assert.throws(
    () => def.probeFilm({ film: pageOverlayFilm }),
    err => err.exitCode === 4 && /overlay/.test(err.message) && /尚未实现/.test(err.message),
    'probeFilm 应对 pathtrace.overlay="page" 抛出退出码 4 的明确拒绝错误',
  );
  assert.throws(
    () => def.createInstance({ film: pageOverlayFilm }),
    err => err.exitCode === 4 && /overlay/.test(err.message) && /尚未实现/.test(err.message),
    'createInstance 应对 pathtrace.overlay="page" 抛出退出码 4 的明确拒绝错误',
  );

  // overlay="none" 与省略 overlay 保持正常
  const noneFilm = { ...pageOverlayFilm, pathtrace: { ...pageOverlayFilm.pathtrace, overlay: 'none' } };
  assert.equal(def.probeFilm({ film: noneFilm }).frameCount, 4);

  // bundlePathtraceFilm 路径同样在探测阶段拒绝并返回退出码 4
  await withTempDir('bm-pt-overlay-reject-', async dir => {
    const sdkDir = path.join(dir, 'sdk');
    writeMockSdk(sdkDir);
    const filmDir = path.join(dir, 'film-overlay');
    fs.mkdirSync(filmDir, { recursive: true });
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(pageOverlayFilm, null, 2));
    fs.writeFileSync(
      path.join(filmDir, 'scene.ts'),
      [
        'import { PerspectiveCamera, Scene } from "@threert/scene";',
        `import { definePathtraceFilm } from ${JSON.stringify(engineIndexRel)};`,
        'export default definePathtraceFilm(({ width, height }) => ({',
        '  scene: new Scene(),',
        '  camera: new PerspectiveCamera(42, width / height, 0.05, 100),',
        '  renderFrame() {},',
        '}));',
      ].join('\n'),
    );

    await assert.rejects(
      () => bundlePathtraceFilm({ filmDir, sdkDir, probeOut: path.join(dir, 'out') }),
      err => err.exitCode === 4 && /overlay/.test(err.message) && /尚未实现/.test(err.message),
      'bundlePathtraceFilm 应对 pathtrace.overlay="page" 以退出码 4 拒绝',
    );
  });

  // 两份 D 路线手册必须如实标明 overlay="page" 尚未实现
  const routeManual = fs.readFileSync(path.join(repoRoot, 'routes/d-pathtrace/README.md'), 'utf8');
  const engManual = fs.readFileSync(path.join(repoRoot, 'docs/routes/pathtrace.md'), 'utf8');
  assert.match(routeManual, /`overlay`[^\n]*尚未实现/, 'routes/d-pathtrace/README.md 应如实标明 overlay="page" 尚未实现');
  assert.match(engManual, /`overlay`[^\n]*尚未实现/, 'docs/routes/pathtrace.md 应如实标明 overlay="page" 尚未实现');

  // 退出码 4 是上面打包那条，2 由 tests/film/cli.test.mjs 实跑核对
  for (const m of [routeManual, engManual]) assert.match(m, /`overlay`[^\n]*`beiming film check`[^\n]*退出码 4[^\n]*`stills`[^\n]*退出码 2/);
});

function writeHoistingMockEsbuild(sdkDir, markerFile) {
  fs.writeFileSync(path.join(sdkDir, 'package.json'), JSON.stringify({ name: 'mock-pathtrace-sdk', version: '0.0.1' }));
  const esbuildDir = path.join(sdkDir, 'node_modules', 'esbuild');
  fs.mkdirSync(esbuildDir, { recursive: true });
  fs.writeFileSync(path.join(esbuildDir, 'package.json'), JSON.stringify({ name: 'esbuild', version: '0.0.1-mock', main: 'index.js' }));
  fs.writeFileSync(
    path.join(esbuildDir, 'index.js'),
    `const fs = require('node:fs');
const path = require('node:path');
const nodeModule = require('node:module');
const MARKER = ${JSON.stringify(markerFile)};

function parseBindings(body) {
  return body.split(',').map(s => s.trim()).filter(Boolean).map(p => {
    const clean = p.replace(/^type\\s+/, '').trim();
    const m = /^([A-Za-z_$][\\w$]*)\\s+as\\s+([A-Za-z_$][\\w$]*)$/.exec(clean);
    return m ? { imported: m[1], local: m[2] } : { imported: clean, local: clean };
  });
}

function stripTs(src, file) {
  if (!file.endsWith('.ts')) return src;
  return nodeModule.stripTypeScriptTypes(src, { mode: 'strip', sourceUrl: path.basename(file) });
}

exports.build = async function build(opts) {
  fs.writeFileSync(MARKER, 'invoked');
  const resolveHooks = [];
  for (const plugin of opts.plugins || []) {
    if (plugin && typeof plugin.setup === 'function') {
      plugin.setup({
        onResolve(filterSpec, cb) { resolveHooks.push({ filter: filterSpec.filter, cb }); },
        onLoad() {},
      });
    }
  }

  function resolveSpec(spec, resolveDir) {
    for (const h of resolveHooks) {
      if (h.filter.test(spec)) {
        const res = h.cb({ path: spec, resolveDir });
        if (res && res.path) return res.path;
      }
    }
    const abs = path.resolve(resolveDir, spec);
    for (const c of [abs, abs + '.ts', abs + '.js', abs + '.mjs']) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    }
    throw new Error('mock esbuild cannot resolve: ' + spec);
  }

  const idByPath = new Map();
  const mods = [];

  function compile(absPath, rawSource, resolveDir) {
    if (idByPath.has(absPath)) return idByPath.get(absPath);
    const id = mods.length;
    idByPath.set(absPath, id);
    mods.push({ id, code: '' });

    let js = stripTs(rawSource, absPath);
    const hoistedImports = [];

    // 模拟真实 ESM / esbuild 语义：将所有静态 import 声明提升到模块体顶部语句之前求值
    js = js.replace(
      /(^|\\n)[ \\t]*import\\s+(?:type\\s+[^;]*?from\\s+(['"])([^'"]+)\\2|([\\s\\S]*?)\\s+from\\s+(['"])([^'"]+)\\5|(['"])([^'"]+)\\7)[ \\t]*;?/g,
      (_full, lead, _qType, typeSpec, clause, _qFrom, fromSpec, _qBare, bareSpec) => {
        if (typeSpec) return lead;
        const spec = bareSpec || fromSpec;
        const target = resolveSpec(spec, resolveDir);
        const depId = compile(target, fs.readFileSync(target, 'utf8'), path.dirname(target));
        if (bareSpec) {
          hoistedImports.push('__req(' + depId + ');');
          return lead;
        }
        const trimmed = clause.trim();
        if (trimmed.startsWith('{')) {
          const binds = parseBindings(trimmed.slice(1, -1));
          const d = binds.map(b => (b.imported === b.local ? b.imported : b.imported + ': ' + b.local)).join(', ');
          hoistedImports.push('const { ' + d + ' } = __req(' + depId + ');');
        } else {
          hoistedImports.push('const ' + trimmed + ' = __req(' + depId + ').default;');
        }
        return lead;
      },
    );

    const localExports = [];
    js = js.replace(/(^|\\n)[ \\t]*export\\s+\\{([^}]*)\\}\\s+from\\s+(['"])([^'"]+)\\3[ \\t]*;?/g, (_m, lead, body, _q, spec) => {
      const target = resolveSpec(spec, resolveDir);
      const depId = compile(target, fs.readFileSync(target, 'utf8'), path.dirname(target));
      const binds = parseBindings(body);
      const tmp = '__re_' + depId + '_' + hoistedImports.length;
      hoistedImports.push('const ' + tmp + ' = __req(' + depId + ');');
      const props = binds.map(b => 'Object.defineProperty(__exports, ' + JSON.stringify(b.local) + ', { enumerable: true, get: () => ' + tmp + '[' + JSON.stringify(b.imported) + '] });').join(' ');
      return lead + props;
    });
    js = js.replace(/(^|\\n)[ \\t]*export\\s+default\\s+/g, '$1__exports.default = ');
    js = js.replace(/(^|\\n)[ \\t]*export\\s+(async\\s+function|function|class)\\s+([A-Za-z_$][\\w$]*)/g, (_m, lead, kw, name) => {
      localExports.push({ imported: name, local: name });
      return lead + kw + ' ' + name;
    });
    js = js.replace(/(^|\\n)[ \\t]*export\\s+(const|let|var)\\s+([A-Za-z_$][\\w$]*)/g, (_m, lead, kw, name) => {
      localExports.push({ imported: name, local: name });
      return lead + kw + ' ' + name;
    });

    const tail = localExports
      .map(b => 'Object.defineProperty(__exports, ' + JSON.stringify(b.local) + ', { enumerable: true, configurable: true, get: () => ' + b.imported + ' });')
      .join('\\n');
    mods[id].code = hoistedImports.join('\\n') + '\\n' + js + '\\n' + tail;
    return id;
  }

  const entryId = compile(opts.stdin.sourcefile || 'entry.ts', opts.stdin.contents, opts.stdin.resolveDir);
  const table = mods.map(m => '  ' + m.id + ': function(__exports, __req) {\\n' + m.code + '\\n  }').join(',\\n');
  const iife = [
    '(() => {',
    '  const __cache = Object.create(null);',
    '  const __modules = {',
    table,
    '  };',
    '  function __req(id) {',
    '    if (__cache[id]) return __cache[id].exports;',
    '    const m = { exports: {} };',
    '    __cache[id] = m;',
    '    __modules[id](m.exports, __req);',
    '    return m.exports;',
    '  }',
    '  __req(' + entryId + ');',
    '})();',
  ].join('\\n');
  const banner = opts.banner && opts.banner.js ? opts.banner.js + '\\n' : '';
  const line = opts.stdin && fs.readFileSync(path.join(opts.stdin.resolveDir, 'scene.ts'), 'utf8').split('\\n').findIndex(l => l.includes('RoundedBox')) + 1;
  return { outputFiles: [{ text: banner + iife + '\\n' }], warnings: line ? [{ id: 'import-is-undefined', text: 'Import "RoundedBoxGeometry" will always be undefined', location: { file: 'films/x/scene.ts', line } }] : [] };
};
`,
  );
}

test('esbuild 打包 ESM 场景时启动标记 __BEIMING_FILM_BOOT__ 在导入模块求值前已生效', async () => {
  await withTempDir('bm-pt-boot-hoist-', async dir => {
    const esbuildMarker = path.join(dir, 'esbuild.invoked');
    const sdkWithEsbuild = path.join(dir, 'sdk-esbuild');
    writeMockSdk(sdkWithEsbuild);
    writeHoistingMockEsbuild(sdkWithEsbuild, esbuildMarker);

    const sdkBuiltin = path.join(dir, 'sdk-builtin');
    writeMockSdk(sdkBuiltin);

    const filmDir = path.join(dir, 'film');
    fs.mkdirSync(filmDir, { recursive: true });
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');

    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify({
      schemaVersion: 2,
      id: 'boot-order',
      title: '启动顺序测例',
      route: 'd',
      backend: 'pathtrace',
      entry: 'scene.ts',
      output: { width: 1280, height: 720, fps: 30, frameCount: 6 },
      shots: [{ id: 'S01', in: 0, out: 6 }],
      events: [],
      pathtrace: { preset: 'preview', spp: 8, animaticSpp: 4, denoise: 'auto', seed: 7777, overlay: 'none' },
    }, null, 2));

    fs.writeFileSync(path.join(filmDir, 'scene.ts'), [
      'import { PerspectiveCamera, Scene } from "@threert/scene";',
      `import { definePathtraceFilm } from ${JSON.stringify(engineIndexRel)};`,
      '(globalThis as Record<string, unknown>).__BOOT_SEEN_AT_IMPORT__ = (globalThis as Record<string, unknown>).__BEIMING_FILM_BOOT__ ?? null;',
      'export default definePathtraceFilm(({ width, height }) => ({',
      '  scene: new Scene(),',
      '  camera: new PerspectiveCamera(42, width / height, 0.05, 100),',
      '  renderFrame() {},',
      '}));',
    ].join('\n'));

    for (const [label, sdkDir] of [['esbuild', sdkWithEsbuild], ['builtin', sdkBuiltin]]) {
      const outDir = path.join(dir, `out-${label}`);
      const res = await bundlePathtraceFilm({ filmDir, sdkDir, probeOut: outDir });
      if (label === 'esbuild') {
        assert.equal(fs.existsSync(esbuildMarker), true, 'esbuild 测试用例必须真实走入 esbuild 打包分支');
      }
      const code = fs.readFileSync(res.bundlePath, 'utf8');
      const sandbox = {
        console, Math, Number, String, Boolean, Array, Object, Map, Set, JSON, Error, TypeError, RangeError,
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(code, sandbox, { filename: res.bundlePath, timeout: 60000 });

      assert.ok(sandbox.__BOOT_SEEN_AT_IMPORT__, `${label}: 导入 scene.ts 时 __BEIMING_FILM_BOOT__ 必须已定义`);
      assert.equal(sandbox.__BOOT_SEEN_AT_IMPORT__.width, 1280, `${label}: 启动标记中的 width 应已就绪`);
      assert.equal(sandbox.__BOOT_SEEN_AT_IMPORT__.film.pathtrace.seed, 7777, `${label}: 启动标记中的 seed 应已就绪`);
      assert.equal(sandbox.__BEIMING_PT_MOD__.seed, 7777, `${label}: definePathtraceFilm 顶层求值应读到 film.json 的 seed 而非默认值 2026`);
    }

    // 用了渲染程序没有的类：说出是哪个、第几行、去哪查，不只剩「(void 0) is not a constructor」
    fs.writeFileSync(path.join(filmDir, 'scene.ts'), 'export default () => {};\nconst RoundedBox = undefined; new RoundedBox();\n');
    await assert.rejects(bundlePathtraceFilm({ filmDir, sdkDir: sdkWithEsbuild, probeOut: path.join(dir, 'out-lost') }),
      e => /RoundedBoxGeometry（scene\.ts 第 2 行）/.test(e.message) && /LOOKDEV/.test(e.hint));
  });
});

test('交给渲染程序的场景包只带场景代码读过的采样数：没读过，改采样数后一个字节都不变（esbuild 与内置打包器都是）', async () => {
  await withTempDir('bm-pt-sampling-', async dir => {
    const esbuildMarker = path.join(dir, 'esbuild.invoked');
    const sdks = [path.join(dir, 'sdk-esbuild'), path.join(dir, 'sdk-builtin')];
    for (const sdkDir of sdks) writeMockSdk(sdkDir);
    writeHoistingMockEsbuild(sdks[0], esbuildMarker);
    const filmDir = path.join(dir, 'film');
    fs.mkdirSync(filmDir);
    const engineIndexRel = path.relative(filmDir, path.resolve(LOCK_PATH, '..', 'index.js')).split(path.sep).join('/');
    const bundle = async (sdkDir, body, sampling, exported = 'def') => {
      fs.writeFileSync(path.join(filmDir, 'scene.ts'), [
        `import { definePathtraceFilm } from ${JSON.stringify(engineIndexRel)};`,
        'const def = definePathtraceFilm(({ film }) => {',
        `  let name = ''; ${body}`,
        '  return { scene: {}, camera: {}, options: { name }, renderFrame() {} };',
        '});',
        `export default ${exported};`,
      ].join('\n'));
      const { bundlePath } = await bundlePathtraceFilm({
        filmDir, sdkDir, probeOut: path.join(dir, 'out'),
        film: {
          schemaVersion: 2, id: 'sampling', route: 'd', backend: 'pathtrace', entry: 'scene.ts',
          output: { width: 64, height: 36, fps: 24, frameCount: 4 }, shots: [{ id: 'S01', in: 0, out: 2 }, { id: 'S02', in: 2, out: 4 }],
          marks: [], pathtrace: { preset: 'cinematic', seed: 7, ...sampling },
        },
      });
      return (await dropUnreadSampling(bundlePath, [0, 1, 2, 3])).code;
    };
    const before = { spp: 24, animaticSpp: 4, shotSpp: { S02: 48 } }, after = { spp: 32, animaticSpp: 8, shotSpp: { S02: 40 } };
    const cases = [
      ['name = String(film.pathtrace.seed);', '不变'],
      ['name = String(film.pathtrace.shotSpp.S02);', '变'],
      ['name = String(Object.keys({ ...film.pathtrace }).length);', '变'],
      ['name = JSON.stringify(film);', '变'],
      ['name = String(Object.getOwnPropertyNames(film.pathtrace).length);', '变'],
      ["name = 'spp' in film.pathtrace ? 'a' : 'b';", '变'],
      ["name = String(film.pathtrace.hasOwnProperty('spp'));", '变'],
      ['name = String(globalThis.__BEIMING_FILM_BOOT__.film.pathtrace.animaticSpp);', '变'],
      // 渲染时才走到的地方：关文字的对照帧、frame >= 1 正常显示文字帧、Promise 回调、宿主来取数才执行的取值函数、换过的 frame 按时间才读
      ['return { scene: {}, camera: {}, renderFrame(f, ctx) { if (ctx.hideTexts) name = film.pathtrace.spp; } };', '变'],
      ['return { scene: {}, camera: {}, renderFrame(f, ctx) { if (f >= 1 && !ctx.hideTexts) name = film.pathtrace.shotSpp.S02; } };', '变'],
      ['return { scene: {}, camera: {}, renderFrame(f, ctx) { if (f >= 1 && !ctx.hideTexts) name = film.pathtrace.spp; } };', '变'],
      ['let at; return { scene: {}, camera: {}, renderFrame(f) { at = f; Promise.resolve().then(() => { if (at === 2) name = film.pathtrace.spp; }); } };', '变'],
      ['let ready; Promise.resolve().then(() => { ready = true; }); return { scene: {}, camera: {}, renderFrame(f, ctx) { if (ready && f === 0 && !ctx.hideTexts) name = film.pathtrace.spp; } };', '变'],
      ['return { scene: { get light() { return film.pathtrace.spp; } }, camera: {}, renderFrame() {} };', '变'],
      ['let late; return { scene: { get light() { return late && film.pathtrace.spp; } }, camera: {}, renderFrame() { late = false; Promise.resolve().then(() => { late = true; }); } };', '变'],
      ['', '变', '{ ...def, frame({ time }) { return time > 0.1 && globalThis.__BEIMING_FILM_BOOT__.film.pathtrace.spp; } }'],
      // 场景只许建一次的，照样看得出没读过；用了物理的（碰撞回调要引擎真回话才执行）、跑不通的看不出来，当作读过
      ["if (globalThis.built) throw new Error('建了两次'); globalThis.built = true;", '不变'],
      ['', '变', "{ ...def, frame() { globalThis.__engine.physics('contacts', {}); } }"],
      ['', '变', "{ ...def, frame() { throw new Error('这一帧跑不通'); } }"],
    ];
    let sampleCount = 0;
    for (const sdkDir of sdks) {
      for (const [body, want, exported] of cases) {
        sampleCount++;
        const same = await bundle(sdkDir, body, before, exported) === await bundle(sdkDir, body, after, exported);
        assert.equal(same ? '不变' : '变', want, `${path.basename(sdkDir)}：${exported ?? body}`);
      }

      // frame >= 1 && !ctx.hideTexts 读取 shotSpp / spp 时，dropUnreadSampling 必须保留对应字段
      const probeSamples = [];
      for (const field of ['shotSpp', 'spp']) {
        const expr = field === 'shotSpp' ? 'film.pathtrace.shotSpp.S02' : 'film.pathtrace.spp';
        const out = await bundle(sdkDir, `return { scene: {}, camera: {}, renderFrame(f, ctx) { if (f >= 1 && !ctx.hideTexts) name = String(${expr}); } };`, before);
        const start = out.indexOf('{'), end = out.indexOf(';\n');
        const boot = JSON.parse(out.slice(start, end));
        probeSamples.push(field);
        assert.ok(field in (boot.film.pathtrace || {}), `${path.basename(sdkDir)}：frame>=1 && !hideTexts 读取 ${field} 后必须保留该字段`);
      }
      assert.ok(probeSamples.length > 0, '样本分母不得为 0');

      // 读到的就是 film.json 里的数；看读没读的那一遍里场景代码就地改过 film，也不会带进来（带进来是 2 48）
      const code = await bundle(sdkDir, 'film.marks.push(1); name = `${film.marks.length} ${film.pathtrace.shotSpp.S02}`;', before);
      const sandbox = {};
      sandbox.globalThis = sandbox;
      vm.runInNewContext(code, sandbox);
      assert.equal(sandbox.__BEIMING_PT_MOD__.setup({}).options.name, '1 48');
    }
    assert.ok(sampleCount > 0, '样本分母不得为 0');
    console.log(`dropUnreadSampling 回归样本分母: ${sampleCount}（含 frame>=1 && !hideTexts）`);
    assert.ok(fs.existsSync(esbuildMarker), 'esbuild 那一轮必须真的走 esbuild 分支');
  });
});

test('runtime.mjs 统一默认缓存路径与运行时/GPU 探测出口（含多行 JSON 与软件渲染识别）', async () => {
  assert.equal(typeof pathtraceRuntime.defaultPathtraceCacheDir, 'function', '应导出 defaultPathtraceCacheDir');
  assert.equal(typeof pathtraceRuntime.defaultPathtraceCacheDirs, 'function', '应导出 defaultPathtraceCacheDirs');
  assert.equal(typeof pathtraceRuntime.parsePathtraceGpuInfo, 'function', '应导出 parsePathtraceGpuInfo');
  assert.equal(typeof pathtraceRuntime.isSoftwarePathtraceGpu, 'function', '应导出 isSoftwarePathtraceGpu');
  assert.equal(typeof pathtraceRuntime.probePathtraceRuntime, 'function', '应导出 probePathtraceRuntime');

  await withTempDir('bm-pt-unified-rt-', async dir => {
    const version = '0.1.1-unified';
    const binBuf = Buffer.from('unified-pt-bin', 'utf8');
    const binHash = sha256(binBuf);

    // 1. 空白 XDG_CACHE_HOME 应回退到 ~/.cache，不误解析到 cwd
    const primary = pathtraceRuntime.defaultPathtraceCacheDir(version, {
      env: { HOME: dir, USERPROFILE: dir, XDG_CACHE_HOME: '   ' },
      cwd: path.join(dir, 'other-cwd'),
    });
    assert.equal(primary, path.join(dir, '.cache', 'beiming', 'pathtrace', version));

    // 2. macOS 平台在 ~/.cache 缺失时可命中 ~/Library/Caches 回退目录；设 XDG_CACHE_HOME 时严格隔离
    const macFallbackRoot = path.join(dir, 'Library', 'Caches', 'beiming', 'pathtrace', version);
    const macExe = path.join(macFallbackRoot, 'bin', 'threert-render');
    fs.mkdirSync(path.dirname(macExe), { recursive: true });
    fs.writeFileSync(macExe, binBuf);
    const macLock = {
      schemaVersion: 1,
      upstream: 'ThreeRT (meshy-dev/ThreeRT)',
      commit: 'c946cc96bdb08979224e851a7fc67a066b1b456b',
      version,
      license: 'MIT',
      platforms: { 'macos-arm64': { binary: 'bin/threert-render', binarySha256: binHash, oidn: false } },
    };
    const macResolved = await resolvePathtrace({
      env: { HOME: dir, USERPROFILE: dir },
      cwd: dir,
      lock: macLock,
      platform: 'macos-arm64',
    });
    assert.equal(macResolved.exe, macExe);
    assert.equal(macResolved.homeDir, macFallbackRoot);

    const xdgDir = path.join(dir, 'strict-xdg');
    await assert.rejects(
      () => resolvePathtrace({
        env: { HOME: dir, USERPROFILE: dir, XDG_CACHE_HOME: xdgDir },
        cwd: dir,
        lock: macLock,
        platform: 'macos-arm64',
      }),
      err => err.exitCode === 3 && err.code === 'env.pathtrace-missing',
    );

    // 3. Windows 平台在 ~/.cache 缺失时可命中 LOCALAPPDATA 回退目录
    const winLocalApp = path.join(dir, 'win-local-app');
    const winFallbackRoot = path.join(winLocalApp, 'beiming', 'pathtrace', version);
    const winExe = path.join(winFallbackRoot, 'bin', 'threert-render.exe');
    fs.mkdirSync(path.dirname(winExe), { recursive: true });
    fs.writeFileSync(winExe, binBuf);
    const winLock = {
      schemaVersion: 1,
      upstream: 'ThreeRT (meshy-dev/ThreeRT)',
      commit: 'c946cc96bdb08979224e851a7fc67a066b1b456b',
      version,
      license: 'MIT',
      platforms: { 'windows-x64': { binary: 'bin/threert-render.exe', binarySha256: binHash, oidn: true } },
    };
    const winResolved = await resolvePathtrace({
      env: { HOME: dir, USERPROFILE: dir, LOCALAPPDATA: winLocalApp },
      cwd: dir,
      lock: winLock,
      platform: 'windows-x64',
    });
    assert.equal(winResolved.exe, winExe);
    assert.equal(winResolved.homeDir, winFallbackRoot);

    // 4. 多行格式化 JSON 与软件渲染识别
    const multiHook = path.join(dir, 'gpu-multiline-hook.mjs');
    fs.writeFileSync(
      multiHook,
      'import path from "node:path";\n'
      + 'if (process.argv[1] && path.basename(process.argv[1]) === "info") {\n'
      + '  process.stdout.write(JSON.stringify({ adapter: "PrettyGPU", backend: "Vulkan", device_type: "DiscreteGpu", hwrt: true }, null, 2) + "\\n");\n'
      + '  process.exit(0);\n'
      + '}\n',
    );
    const multiOpts = [process.env.NODE_OPTIONS, `--import ${pathToFileURL(multiHook).href}`].filter(Boolean).join(' ');
    const prettyGpu = probePathtraceGpu(process.execPath, { env: { ...process.env, NODE_OPTIONS: multiOpts } });
    assert.equal(prettyGpu.ok, true);
    assert.equal(prettyGpu.adapter, 'PrettyGPU');
    assert.equal(prettyGpu.hwrt, true);
    assert.equal(prettyGpu.software, false);

    assert.equal(pathtraceRuntime.isSoftwarePathtraceGpu({ adapter: 'llvmpipe (LLVM 17)', device_type: 'Other' }), true);
    assert.equal(pathtraceRuntime.isSoftwarePathtraceGpu({ adapter: 'softpipe' }), true);
    assert.equal(pathtraceRuntime.isSoftwarePathtraceGpu({ adapter: 'Microsoft Basic Render Driver' }), true);
    assert.equal(pathtraceRuntime.isSoftwarePathtraceGpu({ adapter: 'Unknown', device_type: 'Cpu' }), true);
    assert.equal(pathtraceRuntime.isSoftwarePathtraceGpu({ adapter: 'Apple M3 Max', device_type: 'IntegratedGpu' }), false);

    // 5. 统一运行时探测出口 probePathtraceRuntime
    fs.mkdirSync(path.join(macFallbackRoot, 'presets'), { recursive: true });
    fs.writeFileSync(path.join(macFallbackRoot, 'presets', 'cinematic.json'), '{}');
    fs.writeFileSync(path.join(macFallbackRoot, 'presets', 'preview.json'), '{}');
    writeMockSdk(path.join(macFallbackRoot, 'sdk'));

    const unified = await pathtraceRuntime.probePathtraceRuntime({
      env: { HOME: dir, USERPROFILE: dir },
      cwd: dir,
      lock: macLock,
      platform: 'macos-arm64',
    });
    assert.equal(unified.exe, macExe);
    assert.equal(unified.verified, true);
    assert.equal(unified.presetsReady, true);
    assert.equal(unified.sdkReady, true);
    assert.equal(unified.gpu, null);
  });
});

test('bundlePathtraceFilm 对不含 probeFilm 的场景入口同样以退出码 4 拒绝 pathtrace.overlay="page"，不落入默认探测分支', async () => {
  await withTempDir('bm-pt-overlay-raw-entry-', async dir => {
    const sdkDir = path.join(dir, 'sdk');
    writeMockSdk(sdkDir);

    const filmDir = path.join(dir, 'film-raw-overlay');
    fs.mkdirSync(filmDir, { recursive: true });
    const rawOverlayFilm = {
      schemaVersion: 2,
      id: 'raw-overlay-reject',
      title: '裸入口叠层拒绝测试',
      route: 'd',
      backend: 'pathtrace',
      entry: 'scene.ts',
      output: { width: 1920, height: 1080, fps: 24, frameCount: 4 },
      shots: [{ id: 'S01', in: 0, out: 4 }],
      events: [],
      pathtrace: { preset: 'cinematic', spp: 8, animaticSpp: 4, denoise: 'auto', seed: 2026, overlay: 'page' },
    };
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(rawOverlayFilm, null, 2));
    // 导出普通函数（不经 definePathtraceFilm，无 probeFilm），检验打包入口不会落入默认探测分支
    fs.writeFileSync(
      path.join(filmDir, 'scene.ts'),
      [
        'import { PerspectiveCamera, Scene } from "@threert/scene";',
        'export default function () {',
        '  return { scene: new Scene(), camera: new PerspectiveCamera(42, 16 / 9, 0.05, 100) };',
        '}',
      ].join('\n'),
    );

    const outDir = path.join(dir, 'out-page');
    await assert.rejects(
      () => bundlePathtraceFilm({ filmDir, sdkDir, probeOut: outDir }),
      err => err.exitCode === 4
        && err.code === 'contract.pathtrace-overlay-unsupported'
        && /overlay/.test(err.message)
        && /尚未实现/.test(err.message),
      '裸场景入口配置 pathtrace.overlay="page" 时，打包入口必须直接以退出码 4 拒绝而非落入默认探测分支',
    );
    assert.equal(fs.existsSync(path.join(outDir, 'work', 'scene.bundle.js')), false, '拒绝前不应写出 scene.bundle.js');

    // 其他未知 overlay 值也应以同样错误码拒绝
    const badOverlayFilm = { ...rawOverlayFilm, pathtrace: { ...rawOverlayFilm.pathtrace, overlay: 'dom' } };
    fs.writeFileSync(path.join(filmDir, 'film.json'), JSON.stringify(badOverlayFilm, null, 2));
    await assert.rejects(
      () => bundlePathtraceFilm({ filmDir, sdkDir, probeOut: path.join(dir, 'out-dom') }),
      err => err.exitCode === 4 && err.code === 'contract.pathtrace-overlay-unsupported',
    );
  });
});
