// V3-C5 v2.2.0 公开契约验收：纯 npm 整片渲染入口 + 可注入 beiming-page 宿主适配器 + npm pack 隔离验证。
// 正样本分母 7：① tarball 隔离内经公开入口跑通整片闭环；② 多镜 FilmIR 确定性 manifest/帧；③ pageHost 注入真实被调用；
//              ④ 默认无 pageHost 回退不炸；⑤ 省略 close 的合法 session 完整产出 manifest；⑥ npm pack 隔离解压子进程实跑；
//              ⑦ nested outDir（父目录预先不存在）完整产出且无暂存残留。
// 负样本分母 14：非法 pageHost×7、缺镜头×2、路径穿越、相对路径、损坏 IR、中途取消（含残留校验）、
//              最后一帧 render 期间 abort、最后一镜 close 期间 abort、
//              预存在 .staged 脏目录不被混入/误删、launchPageHost 返回 null/数组句柄、backend 契约×3、
//              class 实例 pageHost 在副作用前拒绝。
// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderFullFilm, validateRenderBackendAdapter, FullFilmError } from '../../beiming/api/fullfilm.mjs';
import { validatePageHost, launchPageHost, PageHostError } from '../../beiming/host/page/page-host.mjs';
import { startSource } from '../../beiming/host/page/host.mjs';
import { resolveNpmCliJs } from '../../tools/smoke-packed-packages.mjs';

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..');
const tmp = () => mkdtemp(join(tmpdir(), 'v220-fullfilm-'));
// 跨平台 npm 调用：CVE-2024-27980 下不直接 exec npm/npm.cmd，统一 process.execPath 跑 npm-cli.js
const npmCli = resolveNpmCliJs();
const runNpm = (args, opts = {}) => {
  if (!npmCli) throw new Error('解析不到 npm-cli.js，无法执行 npm pack 校验');
  return execFileSync(process.execPath, [npmCli, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
};
// 渲染自己创建的唯一暂存目录残留（mkdtemp 前缀 .fullfilm-staged-）
const leftoverStagings = async (dir) => (await readdir(dir)).filter((n) => n.startsWith('.fullfilm-staged-'));

const twoShotIr = {
  irVersion: '1.0', id: 'v220-accept', seed: 7,
  output: { size: [64, 36], fps: '24/1', frames: 6 },
  shots: [
    { id: 'intro', in: 0, out: 2, backend: 'page', module: 'intro.mjs', colorRef: 'srgb' },
    { id: 'outro', in: 2, out: 6, backend: 'page', module: 'outro.mjs', colorRef: 'srgb' },
  ],
};

// 确定性 mock 后端：每帧产出由 (shotId, f) 决定的纯数据，不含任何环境随机性
const mockBackend = () => {
  const opened = [];
  return {
    opened,
    async open(shot) {
      opened.push(shot.id);
      return {
        async render(f) { return { pixels: [shot.id.length, f] }; },
        async close() {},
      };
    },
  };
};

test('负：非法 pageHost（空对象/非对象/缺 launch/launch 非函数/字符串命令钩子）fail-closed', () => {
  const bads = [{}, null, 42, 'host', { launch: 'rm -rf /' }, { launch: {} }, { launch: () => {}, extra: 'a;curl x' }];
  for (const bad of bads) {
    assert.throws(() => validatePageHost(bad), (e) => e instanceof PageHostError && e.code === 'pagehost.invalid', JSON.stringify(bad));
  }
  assert.equal(bads.length, 7);
});

test('负：pageHost.launch 同步/异步抛错包成 pagehost.launch-failed；返回 null/非 plain-object 句柄统一 pagehost.invalid', async () => {
  await assert.rejects(() => launchPageHost({ launch: () => { throw new Error('sync boom'); } }), (e) => e.code === 'pagehost.launch-failed');
  await assert.rejects(() => launchPageHost({ launch: async () => { throw new Error('async boom'); } }), (e) => e.code === 'pagehost.launch-failed');
  await assert.rejects(() => launchPageHost({ launch: async () => ({}) }), (e) => e.code === 'pagehost.invalid');
  await assert.rejects(() => launchPageHost({ launch: async () => null }), (e) => e.code === 'pagehost.invalid');
  const arrayHandle = [{ newPage() {}, close() {} }];
  await assert.rejects(() => launchPageHost({ launch: async () => arrayHandle }), (e) => e.code === 'pagehost.invalid');
});

test('负：startSource 收到非法 pageHost 在副作用前拒绝', async () => {
  await assert.rejects(() => startSource({ pageHost: {} }), (e) => e.code === 'pagehost.invalid');
});

test('正：pageHost 注入的宿主被真实调用，stop 走宿主句柄关闭', async () => {
  const calls = { launch: 0, close: 0 };
  const pageHost = {
    async launch(opts) {
      calls.launch++;
      assert.ok(opts && typeof opts === 'object', 'launch 收到透传 opts');
      return { async newPage() { throw new Error('本用例不开页面'); }, async close() { calls.close++; } };
    },
  };
  const source = await startSource({ cards: [], pageHost });
  assert.equal(calls.launch, 1);
  assert.equal(typeof source.caps, 'function');
  await source.stop();
  assert.equal(calls.close, 1);
});

test('正：默认未注入 pageHost 平滑回退（不传该选项即原有路径，不抛契约错）', async () => {
  // 不启动真实浏览器：只验证 startSource 的签名回退——传非法以外的调用会在 launchBrowser 处因环境缺浏览器失败，
  // 这里用 signal 预先中止证明代码走的是原有 env 路径而非 pageHost 分支
  const ac = new AbortController();
  ac.abort(new Error('pre-aborted'));
  await assert.rejects(() => startSource({ cards: [], signal: ac.signal }), /pre-aborted/);
});

test('负：缺镜头/空镜头/损坏 IR/路径穿越/相对路径 fail-closed', async () => {
  const dir = await tmp();
  const backend = mockBackend();
  const base = { irVersion: '1.0', seed: 0, output: { size: [64, 36], fps: '24/1', frames: 2 } };
  await assert.rejects(() => renderFullFilm({ filmIR: { ...base, shots: [] }, backend, outDir: join(dir, 'a') }), (e) => e.code === 'filmir.invalid');
  await assert.rejects(() => renderFullFilm({ filmIR: { ...base }, backend, outDir: join(dir, 'b') }), (e) => e.code === 'filmir.invalid');
  await assert.rejects(() => renderFullFilm({
    filmIR: { ...base, output: { ...base.output, fps: 'nope' }, shots: twoShotIr.shots.slice(0, 1) },
    backend, outDir: join(dir, 'c'),
  }), (e) => e.code === 'filmir.invalid');
  await assert.rejects(() => renderFullFilm({ filmIR: twoShotIr, backend, outDir: `${dir}/sub/../escape` }), (e) => e.code === 'output.invalid');
  await assert.rejects(() => renderFullFilm({ filmIR: twoShotIr, backend, outDir: 'relative/out' }), (e) => e.code === 'output.invalid');
  assert.ok(!existsSync(join(dir, 'escape')), '失败的渲染不得留产物');
  assert.deepEqual(await leftoverStagings(dir), [], '失败渲染不得留暂存目录');
  await rm(dir, { recursive: true, force: true });
});

test('负：中途取消（AbortSignal）fail-closed 且无残留坏产物', async () => {
  const dir = await tmp();
  const outDir = join(dir, 'film');
  const ac = new AbortController();
  const backend = {
    async open() {
      return {
        async render(f) { if (f === 1) ac.abort(); return { f }; },
        async close() {},
      };
    },
  };
  await assert.rejects(() => renderFullFilm({ filmIR: twoShotIr, backend, outDir, signal: ac.signal }), (e) => e.name === 'AbortError' || e.code === 'ABORT_ERR');
  assert.ok(!existsSync(outDir), '取消后不得有坏产物目录');
  assert.deepEqual(await leftoverStagings(dir), [], '取消后不得留暂存目录');
  await rm(dir, { recursive: true, force: true });
});

test('负：最后一帧 render 期间触发 abort 且后端正常返回时 fail-closed 且无残留', async () => {
  const dir = await tmp();
  try {
    const outDir = join(dir, 'late-render');
    const ac = new AbortController();
    const lastFrame = twoShotIr.output.frames - 1;
    let lastCalled = false;
    const backend = {
      async open() {
        return {
          async render(f) {
            if (f === lastFrame) {
              lastCalled = true;
              ac.abort(new Error('late-render-abort'));
            }
            return { f };
          },
          async close() {},
        };
      },
    };
    await assert.rejects(
      () => renderFullFilm({ filmIR: twoShotIr, backend, outDir, signal: ac.signal }),
      (e) => e instanceof Error && e.message === 'late-render-abort',
    );
    assert.equal(lastCalled, true, '必须确实走到最后一帧 render');
    assert.ok(!existsSync(outDir), '取消后不得发布 outDir');
    assert.deepEqual(await leftoverStagings(dir), [], '取消后不得留暂存目录');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('负：最后一镜 session.close 期间触发 abort 且 close 正常返回时 fail-closed 且无残留', async () => {
  const dir = await tmp();
  try {
    const outDir = join(dir, 'late-close');
    const ac = new AbortController();
    const lastShotId = twoShotIr.shots.at(-1).id;
    let closeCalled = false;
    const backend = {
      async open(shot) {
        return {
          async render(f) { return { f }; },
          async close() {
            if (shot.id === lastShotId) {
              closeCalled = true;
              ac.abort(new Error('late-close-abort'));
            }
          },
        };
      },
    };
    await assert.rejects(
      () => renderFullFilm({ filmIR: twoShotIr, backend, outDir, signal: ac.signal }),
      (e) => e instanceof Error && e.message === 'late-close-abort',
    );
    assert.equal(closeCalled, true, '必须确实走到最后一镜 session.close');
    assert.ok(!existsSync(outDir), '取消后不得发布 outDir');
    assert.deepEqual(await leftoverStagings(dir), [], '取消后不得留暂存目录');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('正：省略 close 的合法 session 完整产出 manifest 且不抛错', async () => {
  const dir = await tmp();
  const outDir = join(dir, 'noclose');
  const backend = { async open() { return { async render(f) { return { f }; } }; } };
  const manifest = await renderFullFilm({ filmIR: twoShotIr, backend, outDir });
  assert.equal(manifest.totalFrames, 6);
  assert.ok(existsSync(join(outDir, 'manifest.json')));
  await rm(dir, { recursive: true, force: true });
});

test('负：预存在的 outDir.staged 脏目录不被混入新产物，也不在失败时被误删', async () => {
  const dir = await tmp();
  // 成功路径：外部 .staged 脏文件既不进 outDir，也原样保留
  const okDir = join(dir, 'ok');
  await mkdir(`${okDir}.staged`, { recursive: true });
  await writeFile(join(`${okDir}.staged`, 'stale.json'), '{"stale":true}\n');
  await renderFullFilm({ filmIR: twoShotIr, backend: mockBackend(), outDir: okDir });
  assert.equal(await readFile(join(`${okDir}.staged`, 'stale.json'), 'utf8'), '{"stale":true}\n', '外部 .staged 必须原样保留');
  assert.ok(!existsSync(join(okDir, 'stale.json')), '脏文件不得混入新 outDir');
  assert.ok(existsSync(join(okDir, 'manifest.json')));
  // 失败路径：渲染中途失败时外部 .staged 也不得被清掉
  const badDir = join(dir, 'bad');
  await mkdir(`${badDir}.staged`, { recursive: true });
  await writeFile(join(`${badDir}.staged`, 'keep.json'), '{"keep":true}\n');
  const failing = { async open() { return { async render() { throw new Error('render boom'); } }; } };
  await assert.rejects(() => renderFullFilm({ filmIR: twoShotIr, backend: failing, outDir: badDir }), /render boom/);
  assert.ok(!existsSync(badDir), '失败不得产出 outDir');
  assert.equal(await readFile(join(`${badDir}.staged`, 'keep.json'), 'utf8'), '{"keep":true}\n', '失败也不得误删外部 .staged');
  assert.deepEqual(await leftoverStagings(dir), [], '本次自建暂存目录必须清干净');
  await rm(dir, { recursive: true, force: true });
});

test('正：多镜 FilmIR 整片闭环，manifest 与逐帧汇总确定', async () => {
  const dir = await tmp();
  const run = async (tag) => {
    const outDir = join(dir, tag);
    const backend = mockBackend();
    const manifest = await renderFullFilm({ filmIR: twoShotIr, backend, outDir });
    assert.deepEqual(backend.opened, ['intro', 'outro']);
    assert.equal(manifest.totalFrames, 6);
    assert.equal(manifest.shots.length, 2);
    assert.equal(manifest.shots[0].frames.length, 2);
    assert.equal(manifest.shots[1].frames.length, 4);
    for (const shot of manifest.shots) {
      for (const fr of shot.frames) {
        assert.match(fr.sha256, /^sha256:[0-9a-f]{64}$/);
        const buf = await readFile(join(outDir, fr.file));
        const digest = createHash('sha256').update(buf).digest('hex');
        assert.equal(`sha256:${digest}`, fr.sha256, `${fr.file} 落盘字节摘要必须与 manifest 一致`);
      }
    }
    const onDisk = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
    assert.equal(onDisk.lockHash, manifest.lockHash, '落盘 manifest 与返回值一致');
    return manifest;
  };
  const m1 = await run('r1'), m2 = await run('r2');
  assert.equal(m1.lockHash, m2.lockHash, '同输入同种子两次整片渲染 lockHash 必须一致');
  assert.deepEqual(m1.shots.map((s) => s.frames.map((f) => f.sha256)), m2.shots.map((s) => s.frames.map((f) => f.sha256)));
  // 已存在的 outDir 拒绝覆盖
  await assert.rejects(() => renderFullFilm({ filmIR: twoShotIr, backend: mockBackend(), outDir: join(dir, 'r1') }), (e) => e.code === 'output.exists');
  await rm(dir, { recursive: true, force: true });
});

test('负：backend 契约校验（非对象/缺 open/字符串命令钩子）', () => {
  assert.throws(() => validateRenderBackendAdapter(null), (e) => e instanceof FullFilmError && e.code === 'backend.invalid');
  assert.throws(() => validateRenderBackendAdapter({}), (e) => e.code === 'backend.invalid');
  assert.throws(() => validateRenderBackendAdapter({ open() {}, cmd: 'a;b' }), (e) => e.code === 'backend.invalid');
});

test('负：class 实例 pageHost 在副作用前拒绝（浅拷贝会丢原型链上的 launch）', async () => {
  class ClassPageHost {
    async launch() { return { async newPage() {}, async close() {} }; }
  }
  assert.throws(() => validatePageHost(new ClassPageHost()), (e) => e instanceof PageHostError && e.code === 'pagehost.invalid');
  const customProto = Object.create(Object.prototype);
  customProto.launch = () => {};
  assert.throws(() => validatePageHost(Object.create(customProto)), (e) => e.code === 'pagehost.invalid', '自定义原型同样拒绝');
  // 字面量与 Object.create(null) 合法，且浅拷贝后 launch 不丢
  const nullProto = Object.create(null);
  nullProto.launch = () => {};
  for (const ok of [{ launch() {} }, nullProto]) {
    const frozen = validatePageHost(ok);
    assert.equal(typeof frozen.launch, 'function', '浅拷贝后 launch 不得丢失');
  }
  // startSource 入口在起任何服务前就拒绝，不会留孤儿进程
  await assert.rejects(() => startSource({ cards: [], pageHost: new ClassPageHost() }), (e) => e.code === 'pagehost.invalid');
});

test('正：launchPageHost 兼容 class 实例形态 browser 句柄（newPage/close 在原型链上合法）', async () => {
  class FakeBrowser {
    async newPage() {}
    async close() {}
  }
  const browser = await launchPageHost({ launch: async () => new FakeBrowser() });
  assert.ok(browser instanceof FakeBrowser, 'class 实例句柄必须原样交回');
  const plainHost = validatePageHost({ launch: async () => new FakeBrowser() });
  assert.ok((await launchPageHost(plainHost)) instanceof FakeBrowser, '经 validatePageHost 冻结副本后仍可启动');
});

test('正：nested outDir（父目录预先不存在）完整产出且无暂存残留', async () => {
  const dir = await tmp();
  const outDir = join(dir, 'nested', 'deep', 'film');
  const manifest = await renderFullFilm({ filmIR: twoShotIr, backend: mockBackend(), outDir });
  assert.equal(manifest.totalFrames, 6);
  assert.ok(existsSync(join(outDir, 'manifest.json')));
  assert.equal((await readdir(join(outDir, 'frames'))).length, 6);
  assert.deepEqual(await leftoverStagings(join(dir, 'nested', 'deep')), [], '成功路径不得留 .fullfilm-staged-* 残留');
  await rm(dir, { recursive: true, force: true });
});

const packFiles = () => {
  const out = runNpm(['pack', '--dry-run', '--json'], { cwd: REPO });
  return JSON.parse(out)[0].files.map((f) => f.path);
};

test('正：npm pack --dry-run 公开入口 100% 落进 tarball，隔离解压可直接 import 跑整片', async () => {
  const files = packFiles();
  const required = [
    'beiming/api/fullfilm.mjs', 'beiming/host/page/page-host.mjs',
    'core/kernel/errors.mjs', 'core/kernel/film-ir.mjs', 'core/kernel/spi.mjs', 'core/kernel/time.mjs',
    'core/foundation/redact-json.mjs',
  ];
  for (const r of required) assert.ok(files.includes(r), `tarball 缺公开入口文件 ${r}`);
  // 隔离安装验证：真实 npm pack 到临时目录解压，用子进程 import 公开入口跑整片闭环
  const dir = await tmp();
  const packed = runNpm(['pack', '--pack-destination', dir], { cwd: REPO }).trim().split('\n').at(-1).trim();
  execFileSync('tar', ['-xzf', join(dir, packed), '-C', dir]);
  const script = join(dir, 'isolated.mjs');
  // Windows 上裸绝对路径 import 会被 ESM 解析成 'c:' 协议（ERR_UNSUPPORTED_ESM_URL_SCHEME），必须转 file:// URL
  const fullfilmUrl = pathToFileURL(join(dir, 'package', 'beiming', 'api', 'fullfilm.mjs')).href;
  const pageHostUrl = pathToFileURL(join(dir, 'package', 'beiming', 'host', 'page', 'page-host.mjs')).href;
  const isolatedSource = `
import { renderFullFilm } from ${JSON.stringify(fullfilmUrl)};
import { validatePageHost } from ${JSON.stringify(pageHostUrl)};
const ir = { irVersion: '1.0', seed: 1, output: { size: [32, 18], fps: '24/1', frames: 2 },
  shots: [{ id: 's', in: 0, out: 2, backend: 'page', module: 's.mjs', colorRef: 'srgb' }] };
const backend = { async open() { return { async render(f) { return { f }; }, async close() {} }; } };
validatePageHost({ launch() {} });
const m = await renderFullFilm({ filmIR: ir, backend, outDir: process.argv[2] });
if (m.totalFrames !== 2 || m.shots.length !== 1) throw new Error('manifest 结构不符');
console.log('ISOLATED_OK ' + m.lockHash);
`;
  await import('node:fs/promises').then((fs) => fs.writeFile(script, isolatedSource));
  // 防退回裸路径：静态 import 源必须全是 file:// URL（Windows ESM 只认 scheme URL）
  const staticImports = isolatedSource.match(/^\s*import\s+[^'"]*from\s+['"]([^'"]+)['"]/gm) ?? [];
  assert.ok(staticImports.length >= 2, '隔离脚本至少静态 import 两个公开入口');
  for (const line of staticImports) assert.match(line, /from\s+['"]file:\/\//, `静态 import 必须走 file:// URL：${line}`);
  const outDir = join(dir, 'out');
  const res = execFileSync(process.execPath, [script, outDir], { encoding: 'utf8' });
  assert.match(res, /ISOLATED_OK sha256:[0-9a-f]{64}/);
  assert.ok(existsSync(join(outDir, 'manifest.json')));
  await rm(dir, { recursive: true, force: true });
});
