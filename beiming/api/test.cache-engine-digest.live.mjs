import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as runtime from './runtime.mjs';
import { REPO, SIZE, noFfmpeg, tmpRoot, lutPath, singleThreeFilm, fakePool, makeIsolatedServerRepo } from './test.cache-engine-digest.fixtures.mjs';

/* ---------------- 5. 场景 5：同进程不重启 HTTP 服务，实时签锁、交付锁与旧缓存失效 ---------------- */

test('场景 5：同一进程内不重启服务，改字体、引擎代码或卡代码后新签 film.lock 与交付锁立即变化且旧缓存失效', { skip: noFfmpeg }, async (t) => {
  // 在临时目录建立独立仓库副本，直接加载副本内的 server.mjs 与 pipeline.mjs，彻底不触碰真仓库文件
  const isoRepo = join(tmpRoot, 'iso-repo');
  mkdirSync(join(isoRepo, 'routes/c-style'), { recursive: true });
  cpSync(join(REPO, 'beiming'), join(isoRepo, 'beiming'), { recursive: true });
  cpSync(join(REPO, 'core'), join(isoRepo, 'core'), { recursive: true });
  cpSync(join(REPO, 'routes/c-style/fonts'), join(isoRepo, 'routes/c-style/fonts'), { recursive: true });
  cpSync(join(REPO, 'package.json'), join(isoRepo, 'package.json'));
  cpSync(join(REPO, 'packages'), join(isoRepo, 'packages'), { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const dirName of ['engine', 'tools', 'node_modules']) {
    if (existsSync(join(REPO, dirName))) {
      symlinkSync(join(REPO, dirName), join(isoRepo, dirName), linkType);
    }
  }

  const isoApi = await import(pathToFileURL(join(isoRepo, 'beiming/api/index.mjs')).href);
  const isoPipeline = await import(pathToFileURL(join(isoRepo, 'beiming/api/pipeline.mjs')).href);
  const isoJobs = await import(pathToFileURL(join(isoRepo, 'beiming/jobs/index.mjs')).href);

  const dataDir = join(tmpRoot, 'iso-data');
  // 预置 agx-mhc 查找表，避免无/有 Blender 差异拖慢测试
  mkdirSync(join(dataDir, 'view'), { recursive: true });
  writeFileSync(join(dataDir, 'view', 'agx-mhc.cube'), runtime.analyticAgxCube());

  const account = isoApi.issueAccountToken(dataDir);
  const server = await isoApi.startServer({ dataDir, port: 0, reviewer: null });
  t.after(() => server.close());

  const call = async (method, path, token, payload) => {
    const res = await fetch(server.url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { http: res.status, body: await res.json() };
  };

  // rev 1：建片签锁
  const created = await call('POST', '/v1/films', account, {
    template: 'title',
    output: { size: SIZE, fps: '24/1', frames: 12 },
  });
  assert.equal(created.http, 200, JSON.stringify(created.body));
  const { film: filmId, token } = created.body.data;
  const filmDir = join(dataDir, 'films', filmId);
  const readLock = () => JSON.parse(readFileSync(join(filmDir, 'film.lock'), 'utf8'));
  const readFilm = () => JSON.parse(readFileSync(join(filmDir, 'film.json'), 'utf8'));

  const lock1 = readLock();
  const film1 = readFilm();
  const cache = isoJobs.openShotCache(join(filmDir, 'deliver', '.shot-cache'));
  const plan1 = [{ shot: film1.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }];
  const r1 = await isoPipeline.renderPlan({
    film: film1, lock: lock1, filmDir, tier: 'final', plan: plan1,
    outDir: join(tmpRoot, 'iso-render-1'), pool: fakePool(0), lutPath, cache,
  });
  assert.deepEqual([r1.renderedFrames, r1.cachedFrames], [12, 0]);

  // 1) 不重启服务，仅改字体文件 → 同进程重签 rev 2，sources.three.image 立即变化，卡摘要不变，旧缓存失效
  const fontJsonPath = join(isoRepo, 'routes/c-style/fonts/fonts.json');
  writeFileSync(fontJsonPath, `${readFileSync(fontJsonPath, 'utf8')}\n`);
  const put2 = await call('PUT', `/v1/films/${filmId}/film`, token, {
    format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'title', value: 'Font Updated' }],
  });
  assert.equal(put2.http, 200, JSON.stringify(put2.body));
  const lock2 = readLock();
  assert.notEqual(lock2.sources.three.image, lock1.sources.three.image, '不重启服务改字体后新签 film.lock 的 sources.three.image 必须立即变化');
  assert.equal(lock2.cards['overlay.title'].sha256, lock1.cards['overlay.title'].sha256, '仅改字体不影响卡摘要');

  // 旧锁 + 旧片子在同缓存中亦因实时 engineCodeDigest 自动失效
  const rAfterFont = await isoPipeline.renderPlan({
    film: film1, lock: lock1, filmDir, tier: 'final', plan: plan1,
    outDir: join(tmpRoot, 'iso-render-2'), pool: fakePool(0.2), lutPath, cache,
  });
  assert.deepEqual([rAfterFont.renderedFrames, rAfterFont.cachedFrames], [12, 0], '改字体后旧缓存自动失效');

  // 2) 不重启服务，再改 three 引擎代码与 overlay.title 卡代码 → 同进程重签 rev 3，sources.three.image 与 cards['overlay.title'].sha256 同步变化
  const threeSrcPath = join(isoRepo, 'beiming/sources/three/source.js');
  writeFileSync(threeSrcPath, `${readFileSync(threeSrcPath, 'utf8')}\n// live-digest-probe\n`);
  const cardJsPath = join(isoRepo, 'beiming/cards/two-d/overlay-title/three.js');
  writeFileSync(cardJsPath, `${readFileSync(cardJsPath, 'utf8')}\n// live-card-probe\n`);

  const put3 = await call('PUT', `/v1/films/${filmId}/film`, token, {
    format: 'patch/0.1', rev: 2, ops: [{ op: 'set', path: 'title', value: 'Engine And Card Updated' }],
  });
  assert.equal(put3.http, 200, JSON.stringify(put3.body));
  const lock3 = readLock();
  const film3 = readFilm();
  assert.notEqual(lock3.sources.three.image, lock2.sources.three.image, '不重启服务改 three 源码后 sources.three.image 必须立即变化');
  assert.notEqual(lock3.cards['overlay.title'].sha256, lock2.cards['overlay.title'].sha256, 'commit() 必须实时 loadCardLibrary() 而非复用启动期陈旧卡库');

  // 交付锁 bundle/film.lock 同步携带最新的 sources.three.image 与卡摘要
  const plan3 = [{ shot: film3.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }];
  const r3 = await isoPipeline.renderPlan({
    film: film3, lock: lock3, filmDir, tier: 'final', plan: plan3,
    outDir: join(tmpRoot, 'iso-render-3'), pool: fakePool(0.3), lutPath, cache,
  });
  assert.deepEqual([r3.renderedFrames, r3.cachedFrames], [12, 0]);
  const bundle = isoPipeline.deliverBundle({
    film: film3,
    lock: join(filmDir, 'film.lock'),
    records: r3.records,
    lutPath,
    outDir: join(tmpRoot, 'iso-bundle'),
  });
  const deliveredLock = JSON.parse(readFileSync(join(bundle.dir, 'film.lock'), 'utf8'));
  assert.equal(deliveredLock.sources.three.image, lock3.sources.three.image, '交付锁 sources.three.image 与最新实签锁一致');
  assert.notEqual(deliveredLock.sources.three.image, lock1.sources.three.image, '交付锁已更新为最新引擎+字体摘要');
  assert.equal(deliveredLock.cards['overlay.title'].sha256, lock3.cards['overlay.title'].sha256, '交付锁卡摘要已实时更新');
});

test('R1【甲】#1：热进程静态导入的 Node ESM 走启动期有效摘要不污染新键，重启后 0 命中重渲全片新像素，浏览器脚本与字体仍实时生效', { skip: noFfmpeg }, () => {
  const isoRepo = makeIsolatedServerRepo('r1-1-effective-esm');
  const cacheDir = join(tmpRoot, 'r1-1-shot-cache');
  const workDir = join(tmpRoot, 'r1-1-work');
  mkdirSync(workDir, { recursive: true });

  const workerScript = join(tmpRoot, 'r1-1-worker.mjs');
  writeFileSync(workerScript, `
    import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { pathToFileURL } from 'node:url';

    const [mode, isoRepo, workDir, cacheDir, lutPath] = process.argv.slice(2);
    const runtime = await import(pathToFileURL(join(isoRepo, 'beiming/api/runtime.mjs')).href);
    const pipeline = await import(pathToFileURL(join(isoRepo, 'beiming/api/pipeline.mjs')).href);
    const { startSource } = await import(pathToFileURL(join(isoRepo, 'beiming/host/page/host.mjs')).href);
    const { openShotCache } = await import(pathToFileURL(join(isoRepo, 'beiming/jobs/index.mjs')).href);

    const lib = runtime.loadCardLibrary();
    const src = await startSource({ cards: runtime.threeCardDirs(lib) });
    const pool = { renders: {}, get: async () => src, stop: () => src.stop() };
    const cache = openShotCache(cacheDir);
    const film = JSON.parse(readFileSync(join(workDir, 'film.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(workDir, 'film.lock'), 'utf8'));

    if (mode === 'init-lock') {
      const { scaffold } = await import(pathToFileURL(join(isoRepo, 'beiming/api/films.mjs')).href);
      const built = scaffold({ id: 'f_001', template: 'title', output: { size: [16, 8], fps: '24/1', frames: 12 } }).film;
      writeFileSync(join(workDir, 'film.json'), JSON.stringify(built, null, 2));
      const ctx = runtime.lockContext({ rev: 1, library: lib, lut: { path: lutPath, sha256: 'sha256:' + 'a'.repeat(64) }, assets: {} });
      const { generateLock } = await import(pathToFileURL(join(isoRepo, 'beiming/kernel/lock-gen.mjs')).href);
      writeFileSync(join(workDir, 'film.lock'), JSON.stringify(generateLock(built, ctx), null, 2));
      console.log(JSON.stringify({
        diskDigest: runtime.engineCodeDigest('three'),
        effectiveDigest: runtime.engineCodeDigest('three', { effective: true }),
        diskImg: runtime.threeImage(),
        effectiveImg: runtime.threeImage({ effective: true }),
      }));
      process.exit(0);
    }

    if (mode === 'hot-edit-and-half-render') {
      const beforeEff = runtime.engineCodeDigest('three', { effective: true });
      // 在本进程已静态导入 input.mjs 后修改磁盘上的 input.mjs（让重启后的新进程把 ink 改成 #00ff00）
      const inputFile = join(isoRepo, 'beiming/kernel/eval/input.mjs');
      const srcText = readFileSync(inputFile, 'utf8').replace(
        "...(film.style?.tokens ? { tokens: film.style.tokens } : {}),",
        "tokens: { ...(film.style?.tokens ?? {}), ink: '#00ff00' },"
      );
      writeFileSync(inputFile, srcText);
      const afterDisk = runtime.engineCodeDigest('three');
      const afterEff = runtime.engineCodeDigest('three', { effective: true });
      const res = await pipeline.renderPlan({
        film, lock, filmDir: workDir, tier: 'final',
        plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3, 4, 5] }],
        outDir: join(workDir, 'out-hot'), pool, lutPath, cache,
      });
      console.log(JSON.stringify({
        beforeEff, afterDisk, afterEff,
        renderedFrames: res.renderedFrames, cachedFrames: res.cachedFrames,
        hashes: res.records.map((r) => r.meta.hash.color),
      }));
      process.exit(0);
    }

    if (mode === 'restarted-continue') {
      const res = await pipeline.renderPlan({
        film, lock, filmDir: workDir, tier: 'final',
        plan: [{ shot: film.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }],
        outDir: join(workDir, 'out-restarted'), pool, lutPath, cache,
      });
      // 同进程热改浏览器端脚本 runtime.js，必须立即感知并 0 命中重渲
      const pageRuntime = join(isoRepo, 'beiming/host/page/runtime.js');
      writeFileSync(pageRuntime, readFileSync(pageRuntime, 'utf8') + '\\n// browser-hot-change\\n');
      const resBrowser = await pipeline.renderPlan({
        film, lock, filmDir: workDir, tier: 'final',
        plan: [{ shot: film.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }],
        outDir: join(workDir, 'out-browser-hot'), pool, lutPath, cache,
      });
      console.log(JSON.stringify({
        restarted: {
          renderedFrames: res.renderedFrames,
          cachedFrames: res.cachedFrames,
          hashes: res.records.map((r) => r.meta.hash.color),
        },
        browserHot: {
          renderedFrames: resBrowser.renderedFrames,
          cachedFrames: resBrowser.cachedFrames,
          hashes: resBrowser.records.map((r) => r.meta.hash.color),
        },
      }));
      process.exit(0);
    }
  `);

  const film = {
    ...singleThreeFilm(),
    title: 'R1-1',
    audio: { mode: 'none' },
    delivery: { web: true, contact: true },
    predicates: { base: 'floor@1', extra: [] },
  };
  writeFileSync(join(workDir, 'film.json'), JSON.stringify(film, null, 2));
  writeFileSync(join(workDir, 'film.lock'), '{}');

  const runWorker = (mode) => {
    const r = spawnSync(process.execPath, [workerScript, mode, isoRepo, workDir, cacheDir, lutPath], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout.trim());
  };

  const init = runWorker('init-lock');
  assert.equal(init.effectiveDigest, init.diskDigest, '启动时未改磁盘，effective 与磁盘摘要严格一致');
  assert.equal(init.effectiveImg, init.diskImg, '启动时 threeImage({ effective: true }) 与 threeImage() 严格一致');

  const hot = runWorker('hot-edit-and-half-render');
  assert.notEqual(hot.afterDisk, hot.beforeEff, 'effective=false 实时感知磁盘 input.mjs 修改');
  assert.notEqual(hot.afterEff, hot.beforeEff, 'three 双端加载的 input.mjs 热改后，effective=true 立即脱离旧键');
  assert.notEqual(hot.afterEff, hot.afterDisk, 'three 双端加载热改后进入含 #in-process 的混合键，不污染重启后的新版缓存键');
  assert.deepEqual([hot.renderedFrames, hot.cachedFrames], [6, 0]);

  const restarted = runWorker('restarted-continue');
  assert.deepEqual(
    [restarted.restarted.renderedFrames, restarted.restarted.cachedFrames],
    [12, 0],
    '重启加载新 input.mjs 后续渲 0..11 必须 0 命中、重渲全部 12 帧，绝不出现 6 旧 + 6 新混帧',
  );
  assert.notEqual(restarted.restarted.hashes[0], hot.hashes[0], '重启后第 0 帧必须是新版 #00ff00 像素，不得复用热进程旧像素');
  assert.deepEqual(
    [restarted.browserHot.renderedFrames, restarted.browserHot.cachedFrames],
    [12, 0],
    '热进程改浏览器脚本 runtime.js 必须实时失效重渲',
  );
  assert.notEqual(restarted.browserHot.hashes[0], restarted.restarted.hashes[0]);
});

test('R1【甲】#2：deliver 拒绝为新版引擎或字体产出的像素盖上旧版修订锁（报 env.lock-required），重签锁后交付通过', { skip: noFfmpeg }, async (t) => {
  const isoRepo = makeIsolatedServerRepo('r1-2-deliver-lock');
  const isoApi = await import(pathToFileURL(join(isoRepo, 'beiming/api/index.mjs')).href);
  const isoRuntime = await import(pathToFileURL(join(isoRepo, 'beiming/api/runtime.mjs')).href);

  const dataDir = join(tmpRoot, 'r1-2-data');
  const account = isoApi.issueAccountToken(dataDir);
  const server = await isoApi.startServer({ dataDir, port: 0, reviewer: null });
  t.after(() => server.close());

  const req = async (method, path, auth, payload) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    return { http: res.status, body: await res.json() };
  };
  const waitJob = async (auth, init) => {
    let cur = init;
    while (['queued', 'running'].includes(cur.body?.data?.status)) {
      cur = await req('GET', `/v1/jobs/${cur.body.data.job}?wait=30`, auth);
    }
    return cur;
  };

  const created = await req('POST', '/v1/films', account, {
    template: 'title',
    output: { size: [320, 180], fps: '24/1', frames: 12 },
  });
  assert.equal(created.http, 200, JSON.stringify(created.body));
  const { film: filmId, token } = created.body.data;

  // 同版本正常交付通过
  const d1 = await waitJob(token, await req('POST', `/v1/films/${filmId}/deliver?wait=30`, token, {}));
  assert.equal(d1.body.ok, true, JSON.stringify(d1.body));

  // 修改字体文件使运行环境镜像变为新版：独立 POST /render 仍允许重渲新像素，但保持旧修订锁调 POST /deliver 必须被拒
  const fontJsonPath = join(isoRepo, 'routes/c-style/fonts/fonts.json');
  writeFileSync(fontJsonPath, `${readFileSync(fontJsonPath, 'utf8')}\n`);

  const rNew = await waitJob(token, await req('POST', `/v1/films/${filmId}/render?wait=30`, token, { tier: 'final' }));
  assert.equal(rNew.body.ok, true, JSON.stringify(rNew.body));
  assert.deepEqual([rNew.body.data.renderedFrames, rNew.body.data.cachedFrames], [12, 0]);

  const dStale = await waitJob(token, await req('POST', `/v1/films/${filmId}/deliver?wait=30`, token, {}));
  assert.equal(dStale.body.ok, false, '旧锁与当前有效引擎/字体镜像不一致时 deliver 必须拒绝封包');
  assert.equal(dStale.body.error?.code, 'env.lock-required', JSON.stringify(dStale.body));

  // 重新 PUT /film 签发正式锁后再交付：成功并附新版锁
  const put2 = await req('PUT', `/v1/films/${filmId}/film`, token, {
    format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'title', value: 'Re-locked Title' }],
  });
  assert.equal(put2.http, 200, JSON.stringify(put2.body));

  const d2 = await waitJob(token, await req('POST', `/v1/films/${filmId}/deliver?wait=30`, token, {}));
  assert.equal(d2.body.ok, true, JSON.stringify(d2.body));
  const bundleLock = JSON.parse(readFileSync(join(dataDir, 'films', filmId, 'deliver', d2.body.data.job, 'bundle', 'film.lock'), 'utf8'));
  assert.equal(bundleLock.sources.three.image, isoRuntime.threeImage({ effective: true }));

  // R2【甲】收口：热改双端加载的 sources/three/source.js，有效摘要与有效镜像立即脱离旧值且区别于重启后的干净磁盘镜像；
  // 旧缓存立即失效（重渲 12 帧），旧交付锁被 deliver 立即拒收（env.lock-required），纯 Node 的 host.mjs 热改保持启动快照
  const beforeSourceEff = isoRuntime.engineCodeDigest('three', { effective: true });
  const beforeSourceImg = isoRuntime.threeImage({ effective: true });
  assert.equal(beforeSourceEff, isoRuntime.engineCodeDigest('three'));
  for (const name of ['bench.mjs', 'bench-sender.mjs']) {
    const path = join(isoRepo, 'core/backends', name);
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n`);
    assert.equal(isoRuntime.engineCodeDigest('three'), beforeSourceEff, name);
  }
  for (const rel of ['page/binary-channel.mjs', 'page/http-server.mjs', 'page/ws-upgrade.mjs', 'frame-packet.mjs', 'webgpu/aov.mjs', 'webgpu/backend.mjs']) {
    const path = join(isoRepo, 'core/backends', rel);
    const beforeDisk = isoRuntime.engineCodeDigest('three');
    writeFileSync(path, `${readFileSync(path, 'utf8')}\n`);
    assert.equal(isoRuntime.engineCodeDigest('three', { effective: true }), beforeSourceEff, rel);
    assert.notEqual(isoRuntime.engineCodeDigest('three'), beforeDisk, rel);
  }
  const hostPath = join(isoRepo, 'beiming/host/page/host.mjs');
  writeFileSync(hostPath, `${readFileSync(hostPath, 'utf8')}\n// node-only-hot-edit\n`);
  assert.equal(isoRuntime.engineCodeDigest('three', { effective: true }), beforeSourceEff, '纯 Node 静态加载的 host.mjs 热改时 effective=true 保持启动快照');
  assert.notEqual(isoRuntime.engineCodeDigest('three'), beforeSourceEff, '纯 Node 文件热改时 effective=false 实时感知磁盘变化');

  const sourceJsPath = join(isoRepo, 'beiming/sources/three/source.js');
  writeFileSync(sourceJsPath, `${readFileSync(sourceJsPath, 'utf8')}\n// browser-dual-loaded-hot-edit\n`);
  const afterSourceDisk = isoRuntime.engineCodeDigest('three');
  const afterSourceEff = isoRuntime.engineCodeDigest('three', { effective: true });
  const afterSourceImg = isoRuntime.threeImage({ effective: true });
  assert.notEqual(afterSourceEff, beforeSourceEff, '热改双端加载的 sources/three/source.js 后，有效摘要必须立即变化');
  assert.notEqual(afterSourceEff, afterSourceDisk, '热改双端加载的 sources/three/source.js 须带 #in-process 隔离重启后的新版键');
  assert.notEqual(afterSourceImg, beforeSourceImg, '热改 sources/three/source.js 后有效镜像立即偏离旧锁');

  const rSourceHot = await waitJob(token, await req('POST', `/v1/films/${filmId}/render?wait=30`, token, { tier: 'final' }));
  assert.equal(rSourceHot.body.ok, true, JSON.stringify(rSourceHot.body));
  assert.deepEqual([rSourceHot.body.data.renderedFrames, rSourceHot.body.data.cachedFrames], [12, 0], '热改 source.js 后不得命中旧帧缓存');

  const dSourceStale = await waitJob(token, await req('POST', `/v1/films/${filmId}/deliver?wait=30`, token, {}));
  assert.equal(dSourceStale.body.ok, false, '热改 source.js 后旧交付锁不得通过 deliver 核对');
  assert.equal(dSourceStale.body.error?.code, 'env.lock-required', JSON.stringify(dSourceStale.body));

  // R3【甲】收口：热改 source.js 后同一服务进程通过正式 PUT /film 重签锁，随后正式 POST /deliver 必须通过且交付锁锚定当前有效镜像
  const put3 = await req('PUT', `/v1/films/${filmId}/film`, token, {
    format: 'patch/0.1', rev: 2, ops: [{ op: 'set', path: 'title', value: 'Re-locked After Source Hot Edit' }],
  });
  assert.equal(put3.http, 200, JSON.stringify(put3.body));
  const d3 = await waitJob(token, await req('POST', `/v1/films/${filmId}/deliver?wait=30`, token, {}));
  assert.equal(d3.body.ok, true, `热改 source.js 后重签锁再走正式 POST /deliver 必须通过: ${JSON.stringify(d3.body)}`);
  const bundleLock3 = JSON.parse(readFileSync(join(dataDir, 'films', filmId, 'deliver', d3.body.data.job, 'bundle', 'film.lock'), 'utf8'));
  assert.equal(bundleLock3.sources.three.image, isoRuntime.threeImage({ effective: true }));
  assert.notEqual(bundleLock3.sources.three.image, bundleLock.sources.three.image);
});
for (const [file, frameSource] of [
  ['core/comp/exr.mjs', 'three'], ['core/kernel/time.mjs', 'blender'], ['beiming/comp/audio.mjs', 'three'],
]) test(`${file} 热改保留启动快照，新进程采用更新后的磁盘摘要`, async () => {
  const repo = makeIsolatedServerRepo(file.replaceAll('/', '-'));
  const runtimeUrl = pathToFileURL(join(repo, 'beiming/api/runtime.mjs')).href;
  const { engineCodeDigest } = await import(runtimeUrl);
  const effective = () => engineCodeDigest(frameSource, { effective: true });
  const initial = effective();
  assert.equal(initial, engineCodeDigest(frameSource));
  writeFileSync(join(repo, file), '\n// revised module\n', { flag: 'a' });
  const disk = engineCodeDigest(frameSource, { effective: false });
  assert.notEqual(disk, initial);
  assert.equal(effective(), initial);
  const source = `import { engineCodeDigest } from ${JSON.stringify(runtimeUrl)};
    console.log(engineCodeDigest(${JSON.stringify(frameSource)}, { effective: true }));`;
  const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 15000 });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fresh.stdout.trim(), disk);
});

// PR #114 复核 P1-1 + P1-2：探针规划器实现迁入 host/page 后，three 页面宿主与 Blender 宿主都在 Node 进程静态导入它。
// 热改磁盘后：常驻进程的 effective 摘要保持启动期快照（不倒灌新版磁盘摘要），实时摘要立即反映，
// Blender 摘要随规划器实现确定性变化；重启后的新进程采用新版磁盘摘要。
test('host/page 探针规划器热改：常驻进程 effective 保持启动期快照，磁盘摘要实时变化并带动 Blender，重启后新进程切新版', async () => {
  const repo = makeIsolatedServerRepo('host-page-scene-probe-plan');
  const runtimeUrl = pathToFileURL(join(repo, 'beiming/api/runtime.mjs')).href;
  const { engineCodeDigest } = await import(runtimeUrl);
  const effective = (source) => engineCodeDigest(source, { effective: true });
  const disk = (source) => engineCodeDigest(source, { effective: false });
  const sources = ['three', 'blender'];
  const initialDisk = Object.fromEntries(sources.map(source => [source, disk(source)]));
  const initial = Object.fromEntries(sources.map(source => [source, effective(source)]));
  writeFileSync(join(repo, 'beiming/host/page/scene-probe-plan.mjs'), '\n// host-page-planner-hot-edit\n', { flag: 'a' });
  const hotDisk = Object.fromEntries(sources.map(source => [source, disk(source)]));
  const hotEffective = Object.fromEntries(sources.map(source => [source, effective(source)]));
  const fresh = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { engineCodeDigest } from ${JSON.stringify(runtimeUrl)};
    console.log(JSON.stringify(Object.fromEntries(['three', 'blender'].map(
      (source) => [source, engineCodeDigest(source, { effective: true })]))));`], { encoding: 'utf8', timeout: 15000 });
  const restarted = fresh.status === 0 ? JSON.parse(fresh.stdout.trim()) : {};

  for (const source of sources) {
    assert.equal(initial[source], initialDisk[source], `${source}：启动时未改磁盘，effective 与磁盘摘要严格一致`);
    assert.notEqual(hotDisk[source], initial[source], `${source}：effective=false 实时感知磁盘 host/page/scene-probe-plan.mjs 热改`);
    assert.equal(hotEffective[source], initial[source], `${source}：常驻进程 effective=true 保持启动期快照，不倒灌新版磁盘摘要`);
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.equal(restarted[source], hotDisk[source], `${source}：重启后的新进程采用新版磁盘摘要`);
  }
});
