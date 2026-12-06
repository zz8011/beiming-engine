import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openShotCache } from '../jobs/index.mjs';
import * as pipeline from './pipeline.mjs';
import * as runtime from './runtime.mjs';
import { HEX, noFfmpeg, tmpRoot, lutPath, writeText, makeEngineRoot, singleThreeFilm, lockOf, fakePool, firstRed, makeIsolatedServerRepo } from './test.cache-engine-digest.fixtures.mjs';

test('R1【甲】#3：独立 verify 的 layerL2 按失败帧索引记录的 cacheEntry 精准作废旧版坏帧，保留同镜头新版好帧', { skip: noFfmpeg }, async () => {
  const engineRootA = makeEngineRoot('r1-3-ver-a');
  const engineRootB = makeEngineRoot('r1-3-ver-b');
  writeText(engineRootB, 'beiming/host/page/runtime.js', 'export const PAGE_HOST = 2;\n');

  const workRoot = join(tmpRoot, 'r1-3-work');
  mkdirSync(workRoot, { recursive: true });
  const film = singleThreeFilm();
  const lock = lockOf(engineRootA);
  const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));
  const indexFile = join(workRoot, 'deliver', 'frames-final.json');
  mkdirSync(dirname(indexFile), { recursive: true });

  // A 版写坏 0..5 帧包围盒并写入索引
  const resA = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3, 4, 5] }],
    outDir: join(workRoot, 'job-a'), pool: fakePool(0, { failBbox: true }), lutPath, cache, engineRoot: engineRootA,
  });
  pipeline.writeIndex(indexFile, workRoot, resA.records, { rev: 1, tier: 'final' });

  // 修正为 B 版后渲好 6..11 帧，按 mergeFrames 逻辑与 0..5 合并落盘索引
  const resB = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [6, 7, 8, 9, 10, 11] }],
    outDir: join(workRoot, 'job-b'), pool: fakePool(0.1, { failBbox: false }), lutPath, cache, engineRoot: engineRootB,
  });
  const prior = pipeline.readIndex(indexFile, workRoot);
  const keep = prior.records.filter((r) => !resB.records.some((n) => n.frame === r.frame));
  pipeline.writeIndex(indexFile, workRoot, [...keep, ...resB.records].sort((a, b) => a.frame - b.frame), { rev: 1, tier: 'final' });

  // 独立 verify（不传 versions，当前为 B 版）检出 0..5 共 6 帧包围盒失败
  const merged = pipeline.readIndex(indexFile, workRoot);
  const l2 = await pipeline.layerL2({
    film, lock, filmDir: workRoot, shots: film.shots, records: merged.records,
    pool: fakePool(0.1), scratch: join(workRoot, 'l2'), cache, tier: 'final', engineRoot: engineRootB,
  });
  assert.equal(l2.ok, false);
  assert.equal(l2.bbox.failures, 6);

  // 重跑 B 版好帧 6..11：必须命中 6/6！
  const rerunB = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [6, 7, 8, 9, 10, 11] }],
    outDir: join(workRoot, 'job-b-rerun'), pool: fakePool(0.1), lutPath, cache, engineRoot: engineRootB,
  });
  assert.deepEqual([rerunB.renderedFrames, rerunB.cachedFrames], [0, 6], 'B 版好帧 6..11 不得被误作废，必须命中 6/6');

  // 切回 A 版重跑刚判坏的 0..5：必须命中 0/6！
  const rerunA = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final',
    plan: [{ shot: film.shots[0], frames: [0, 1, 2, 3, 4, 5] }],
    outDir: join(workRoot, 'job-a-rerun'), pool: fakePool(0), lutPath, cache, engineRoot: engineRootA,
  });
  assert.deepEqual([rerunA.renderedFrames, rerunA.cachedFrames], [6, 0], 'A 版坏帧缓存必须已被精准作废，命中 0/6');
});

test('R1【甲】#4：buildShotCacheInputs 与 renderPlan 纳入 film.overlays 隐式引用的 two-d.overlay 卡摘要', { skip: noFfmpeg }, async () => {
  const engineRoot = makeEngineRoot('r1-4-overlays');
  writeText(engineRoot, 'beiming/cards/two-d/overlay/card.json', JSON.stringify({ id: 'two-d.overlay', version: '1.0.0' }));
  writeText(engineRoot, 'beiming/cards/two-d/overlay/three.js', 'export const OVERLAY_IMPL = 1;\n');

  const workRoot = join(tmpRoot, 'r1-4-work');
  mkdirSync(workRoot, { recursive: true });
  const film = {
    ...singleThreeFilm(),
    shots: [{
      id: 's02', in: 0, out: 12, source: 'three', host: 'page', mode: 'cards-data', colorRef: 'display', seed: 1002,
      cards: [],
    }],
    overlays: [{ id: 'cap', shot: 's02', anchor: 'screen', pos: [0.5, 0.9], text: 'Caption', in: 0, out: 12 }],
  };
  const lock = {
    ...lockOf(engineRoot),
    cards: {
      ...lockOf(engineRoot).cards,
      'two-d.overlay': { impl: ['source:three'], sha256: HEX('f'), version: '1.0.0' },
    },
  };

  const inputs1 = pipeline.buildShotCacheInputs({ film, lock, shot: film.shots[0], filmDir: workRoot, tier: 'final', engineRoot });
  assert.ok(inputs1.cards.some((c) => c.id === 'two-d.overlay'), 'lock.cards 中的 two-d.overlay 必须进入缓存键 cards 列表');

  const cache = openShotCache(join(workRoot, 'deliver', '.shot-cache'));
  const plan = [{ shot: film.shots[0], frames: Array.from({ length: 12 }, (_, i) => i) }];
  const r1 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final', plan,
    outDir: join(workRoot, 'ov-1'), pool: fakePool(0), lutPath, cache, engineRoot,
  });
  assert.deepEqual([r1.renderedFrames, r1.cachedFrames], [12, 0]);

  // 沿用同一片子与旧锁，仅改 two-d.overlay 的实现文件，第二轮必须 0 命中、重渲 12 帧
  writeText(engineRoot, 'beiming/cards/two-d/overlay/three.js', 'export const OVERLAY_IMPL = 2;\n');
  const r2 = await pipeline.renderPlan({
    film, lock, filmDir: workRoot, tier: 'final', plan,
    outDir: join(workRoot, 'ov-2'), pool: fakePool(0.25), lutPath, cache, engineRoot,
  });
  assert.deepEqual([r2.renderedFrames, r2.cachedFrames], [12, 0], '改 two-d.overlay 卡实现后必须使缓存失效重渲');
  assert.notEqual(firstRed(r2), firstRed(r1));
});

test('R1【甲】#5：engineCodeDigest 纳入契约合法的带点号扩展帧源目录（如 ext.demo），同时拒绝路径穿越名', () => {
  const root = makeEngineRoot('r1-5-ext-source');
  writeText(root, 'beiming/sources/ext.demo/worker.mjs', 'export const v = 1;\n');
  const d1 = runtime.engineCodeDigest('ext.demo', { root });

  writeText(root, 'beiming/sources/ext.demo/worker.mjs', 'export const v = 2;\n');
  const d2 = runtime.engineCodeDigest('ext.demo', { root });
  assert.notEqual(d2, d1, '修改 beiming/sources/ext.demo/worker.mjs 必须使 engineCodeDigest("ext.demo") 变化');

  // 拒绝 .. 与路径分隔符，不得越出 beiming/sources/
  writeText(root, 'beiming/secret.mjs', 'export const SECRET = 1;\n');
  const bad1 = runtime.engineCodeDigest('..', { root });
  const bad2 = runtime.engineCodeDigest('ext..demo', { root });
  const bad3 = runtime.engineCodeDigest('ext/demo', { root });
  writeText(root, 'beiming/secret.mjs', 'export const SECRET = 2;\n');
  assert.equal(runtime.engineCodeDigest('..', { root }), bad1, '.. 不得扫入父目录文件');
  assert.equal(runtime.engineCodeDigest('ext..demo', { root }), bad2);
  assert.equal(runtime.engineCodeDigest('ext/demo', { root }), bad3);
});

test('R1【甲】#6：服务启动后迁移卡目录并重签锁，渲染与审片补渲作业实时读取最新卡库目录而不再报 env.missing-tool', { skip: noFfmpeg }, async (t) => {
  const isoRepo = makeIsolatedServerRepo('r1-6-dynamic-cards');
  const isoApi = await import(pathToFileURL(join(isoRepo, 'beiming/api/index.mjs')).href);

  const dataDir = join(tmpRoot, 'r1-6-data');
  const account = isoApi.issueAccountToken(dataDir);
  const fakeReviewer = {
    async review() {
      return {
        verdict: { pass: true, confidence: 0.9, summary: 'ok', opinions: [] },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  const server = await isoApi.startServer({ dataDir, port: 0, reviewer: fakeReviewer });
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

  // 服务启动后迁移 overlay.title 目录，并同步更新实现入口文件名与 card.json 清单
  const oldCardDir = join(isoRepo, 'beiming/cards/two-d/overlay-title');
  const newCardDir = join(isoRepo, 'beiming/cards/two-d/overlay-title-migrated');
  renameSync(oldCardDir, newCardDir);
  renameSync(join(newCardDir, 'three.js'), join(newCardDir, 'entry-v2.js'));
  const cardJsonFile = join(newCardDir, 'card.json');
  const cardJson = JSON.parse(readFileSync(cardJsonFile, 'utf8'));
  cardJson.impl[0].entry = 'cards/two-d/overlay-title-migrated/entry-v2.js';
  cardJson.impl[0].selftest = 'cards/two-d/overlay-title-migrated/selftest.test.mjs';
  writeFileSync(cardJsonFile, `${JSON.stringify(cardJson, null, 2)}\n`);

  // PUT /film 重签新锁成功
  const put2 = await req('PUT', `/v1/films/${filmId}/film`, token, {
    format: 'patch/0.1', rev: 1, ops: [{ op: 'set', path: 'title', value: 'Migrated Card' }],
  });
  assert.equal(put2.http, 200, JSON.stringify(put2.body));

  // 紧接着渲染第 0 帧：不得因 createWork 持有启动期旧目录报 env.missing-tool
  const renderRes = await waitJob(token, await req('POST', `/v1/films/${filmId}/render?wait=30`, token, {
    tier: 'draft', shots: ['s01'], frames: [0],
  }));
  assert.equal(renderRes.body.ok, true, `迁移卡目录后渲染不得报 env.missing-tool：${JSON.stringify(renderRes.body)}`);
  assert.equal(renderRes.body.data.renderedFrames, 1);

  // 审片补渲原尺寸关键帧（work.mjs 另一处 sourcePool 调用点）同样必须实时获取最新卡目录
  const reviewRes = await req('POST', `/v1/films/${filmId}/review`, token, { brief: '核对片名画面' });
  assert.equal(reviewRes.http, 200, `迁移卡目录后审片补渲不得报 env.missing-tool：${JSON.stringify(reviewRes.body)}`);
  assert.equal(reviewRes.body.ok, true);
});
