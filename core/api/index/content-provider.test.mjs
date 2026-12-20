// 北冥引擎 · npm 内容包（beiming-engine）索引提供者、capabilities 状态与 MCP 八动词集成测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCapabilities, buildCapabilitiesRouter, ROUTER_TOKEN_LIMIT } from '../capabilities.mjs';
import { CONTRACT_VERBS } from '../contract.mjs';
import { createV4McpServer } from '../mcp.mjs';
import { createV4ControlPlane, createV4HttpServer } from '../server.mjs';
import { VALID_NAMESPACES } from './bm25.mjs';
import {
  CONTENT_NAMESPACE,
  CONTENT_PACKAGE,
  PACK_KINDS,
  createContentPackProvider,
  inspectContentPack,
} from './content-provider.mjs';
import { createCompiledIndex, estimateTokens, L1_SEARCH_TOKEN_LIMIT, L2_SLICE_TOKEN_LIMIT } from './index.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function loadExpectedPackCounts() {
  const req = createRequire(import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(req.resolve(`${CONTENT_PACKAGE}/package.json`), 'utf8'));
  const catalog = JSON.parse(fs.readFileSync(req.resolve(`${CONTENT_PACKAGE}/catalog.json`), 'utf8'));
  const allowed = new Set(PACK_KINDS);
  const counts = Object.fromEntries(PACK_KINDS.map((kind) => [kind, 0]));
  for (const item of catalog.items ?? []) {
    if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim() && allowed.has(item.kind)) {
      counts[item.kind] += 1;
    }
  }
  const declared = pkg?.beimingContent?.counts;
  if (declared && typeof declared === 'object') {
    for (const kind of PACK_KINDS) {
      if (typeof declared[kind] === 'number') {
        assert.equal(counts[kind], declared[kind], `beimingContent.counts.${kind} 与 catalog.json 过滤结果一致`);
      }
    }
  }
  const total = PACK_KINDS.reduce((sum, kind) => sum + counts[kind], 0);
  for (const kind of PACK_KINDS) {
    assert.ok(counts[kind] > 0, `${CONTENT_PACKAGE} 类别 ${kind} 条目数必须 > 0`);
  }
  assert.ok(total > 0, `${CONTENT_PACKAGE} 可取条目总数必须 > 0`);
  return { counts, total };
}

const callMcp = async (mcp, id, name, args = {}) => {
  const res = await mcp.handleMessage({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return JSON.parse(res.result.content[0].text);
};

test('命名空间 content 已注册到 VALID_NAMESPACES 与 contract.mjs 的 index 契约', () => {
  assert.ok(VALID_NAMESPACES.includes('content'));
  const indexVerb = CONTRACT_VERBS.find((v) => v.name === 'index');
  assert.ok(indexVerb);
  assert.ok(indexVerb.inputSchema.properties.namespaces.items.enum.includes('content'));
});

test('content-provider 只收包内可取的四类（style/card/manual/template），排除 case 与 film，且仅读盘一次', () => {
  assert.deepEqual([...PACK_KINDS], ['style', 'card', 'manual', 'template']);
  let readCount = 0;
  const provider = createContentPackProvider({
    readFile: (p, enc) => {
      if (String(p).endsWith('catalog.json')) readCount += 1;
      return fs.readFileSync(p, enc);
    },
  });
  assert.equal(provider.id, CONTENT_PACKAGE);
  const first = provider.exportIndexEntries();
  const second = provider.exportIndexEntries();
  assert.equal(readCount, 1, '总目录应只读取一次，不重复读盘');
  assert.equal(first.error, undefined);
  assert.equal(second.items.length, first.items.length);

  const expected = loadExpectedPackCounts();
  const items = first.items;
  assert.equal(provider.info.installed, true);
  assert.equal(provider.info.status, '已装');
  assert.match(provider.info.version ?? '', /^2\./);
  assert.deepEqual(provider.info.counts, expected.counts);
  assert.equal(items.length, expected.total);
  assert.ok(items.every((it) => it.ns === CONTENT_NAMESPACE));
  assert.equal(items.some((it) => it.id.startsWith('case:') || it.id.startsWith('film:')), false, 'case 与 film 不得进入内容包索引');
});

test('MCP 八动词 index 搜索水墨/绘图仪/双重曝光与 op=get 详情完全达标（含 HTTP %2F 路径往返）', async (t) => {
  const mcp = createV4McpServer();

  // 验收 1：不带过滤搜“水墨”，内容包风格排在前三
  const inkRes = await callMcp(mcp, 1, 'index', { op: 'search', q: '水墨', limit: 6 });
  assert.ok(estimateTokens(JSON.stringify(inkRes)) < L1_SEARCH_TOKEN_LIMIT);
  const inkTop3 = inkRes.items.slice(0, 3).map((it) => it.id);
  assert.ok(
    inkTop3.includes('style:bm/brush-bleed-rice') || inkTop3.includes('style:bm/dry-brush-scroll'),
    `q="水墨" 前三应含水墨风格，实际 Top-3: ${inkTop3.join(', ')}`,
  );

  // 验收 2：搜“绘图仪”“双重曝光”，第一名与 beiming content find 一致
  const plotter = await callMcp(mcp, 2, 'index', { op: 'search', q: '绘图仪', limit: 5 });
  assert.equal(plotter.items[0]?.id, 'style:bm/flatbed-pen-plotter');

  const doubleExp = await callMcp(mcp, 3, 'index', { op: 'search', q: '双重曝光', limit: 5 });
  assert.equal(doubleExp.items[0]?.id, 'style:bm/darkroom-double-exp');

  // 验收 3：op=get 返回标题、摘要、标签、入口文件、说明文档位置与取用命令提示
  const detail = await callMcp(mcp, 4, 'index', { op: 'get', id: 'style:bm/darkroom-double-exp' });
  assert.equal(detail.id, 'style:bm/darkroom-double-exp');
  assert.equal(detail.ns, 'content');
  assert.equal(detail.title, '双重曝光');
  assert.ok(typeof detail.summary === 'string' && detail.summary.length > 0);
  assert.ok(Array.isArray(detail.tags) && detail.tags.includes('双重曝光'));
  assert.equal(detail.sections.blueprint.entry, 'beiming/cards/post/craft-style-darkroom-double-exp/comp.mjs');
  assert.equal(detail.sections.blueprint.doc, 'routes/directing/craft/styles/cartoon-and-film.md#darkroom-double-exp');
  assert.match(detail.sections.examples.fetch, /beiming content get style:bm\/darkroom-double-exp --to <空目录>/);
  for (const [sec, tok] of Object.entries(detail.sliceTokens)) {
    assert.ok(tok < L2_SLICE_TOKEN_LIMIT, `L2 ${sec} 超预算: ${tok}`);
  }

  // 验收 4：按 content 命名空间过滤时，结果全部来自内容包
  const onlyContent = await callMcp(mcp, 5, 'index', { op: 'search', q: '水墨', namespaces: ['content'], limit: 6 });
  assert.ok(onlyContent.totalMatches >= 2);
  assert.ok(onlyContent.items.every((it) => it.ns === 'content'));
  assert.ok(
    ['style:bm/brush-bleed-rice', 'style:bm/dry-brush-scroll'].includes(onlyContent.items[0]?.id),
    `ns=content 搜水墨首位应为水墨风格，实际: ${onlyContent.items[0]?.id}`,
  );

  // HTTP 往返验证（含斜杠 ID 的 URL 编码 %2F）
  const server = createV4HttpServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const remoteMcp = createV4McpServer({ apiUrl: `http://127.0.0.1:${port}` });
  const remoteDetail = await callMcp(remoteMcp, 6, 'index', { op: 'get', id: 'style:bm/darkroom-double-exp' });
  assert.equal(remoteDetail.id, 'style:bm/darkroom-double-exp');
  assert.equal(remoteDetail.sections.blueprint.entry, detail.sections.blueprint.entry);
});

test('验收 4：带 root 建仓内索引时，不带过滤原有 72 张技术卡与能力清单 Top-3 召回全部保持', () => {
  const provider = createContentPackProvider();
  const idx = createCompiledIndex({ root: REPO_ROOT, packProviders: [provider] });
  const cases = [
    // 10 中文查询
    { q: '高度雾', expectAny: ['atmo.height-fog', 'recipe:stylized-ink-voyage-15s'] },
    { q: 'AO 缝隙勾线 墨线', expectAny: ['mat.ao-ink', 'prior:ink-edge-clarity'] },
    { q: '环绕转台', expectAny: ['camera.orbit', 'recipe:hero-prop-turntable-12s'] },
    { q: '路径追踪 产品揭示', expectAny: ['recipe:pathtrace-product-reveal-12s', 'cap:backend:beiming-pt'] },
    { q: '拟音 音效 锁定', expectAny: ['asset:resolve-sfx-lock', 'audio.event-mix'] },
    { q: '响度母带', expectAny: ['audio.master', 'prior:audio-lufs-truepeak'] },
    { q: '网格修复 四边重拓扑', expectAny: ['asset:hullyeah-retopo-uv'] },
    { q: 'beiming-for3D 水密实体', expectAny: ['asset.for3d', 'asset:for3d-manifold-prop'] },
    { q: '多视图绘制 KTX2', expectAny: ['asset:potemkin-pbr-atlas'] },
    { q: '动态排版片头 10s', expectAny: ['recipe:kinetic-title-10s', 'overlay.title'] },
    // 10 英文查询
    { q: 'exponential height fog', expectAny: ['atmo.height-fog', 'recipe:stylized-ink-voyage-15s'] },
    { q: 'ao ink outline', expectAny: ['mat.ao-ink', 'prior:ink-edge-clarity'] },
    { q: 'orbit turntable camera', expectAny: ['camera.orbit', 'recipe:hero-prop-turntable-12s'] },
    { q: 'pathtrace studio reveal', expectAny: ['recipe:pathtrace-product-reveal-12s', 'cap:backend:beiming-pt'] },
    { q: 'foley sfx resolve lock', expectAny: ['asset:resolve-sfx-lock', 'audio.event-mix'] },
    { q: 'lufs loudness master', expectAny: ['audio.master', 'prior:audio-lufs-truepeak'] },
    { q: 'hullyeah quad retopo uv', expectAny: ['asset:hullyeah-retopo-uv'] },
    { q: 'for3d manifold cad glb', expectAny: ['asset.for3d', 'asset:for3d-manifold-prop'] },
    { q: 'potemkin ktx2 pbr paint', expectAny: ['asset:potemkin-pbr-atlas'] },
    { q: 'volumetric light shaft', expectAny: ['post.volumetric', 'recipe:multi-pass-vfx-teaser-12s'] },
  ];
  for (const tc of cases) {
    const res = idx.search(tc.q);
    const top3 = res.items.slice(0, 3).map((i) => i.id);
    assert.ok(tc.expectAny.some((id) => top3.includes(id)), `q="${tc.q}" Top-3 未命中 ${tc.expectAny.join('|')}，实际 ${top3.join(',')}`);
  }
});

test('验收 5 & 6：capabilities 报告内容包已装与条目数；缺包或解析失败时降级不崩、报“未装”与装法，并在诊断里记录原因且不泄露本机路径', async () => {
  const expected = loadExpectedPackCounts();
  const capsFull = buildCapabilities();
  assert.equal(capsFull.product, 'beiming-engine', '既有 product 字段保持不变');
  assert.equal(capsFull.contentPack.installed, true);
  assert.equal(capsFull.contentPack.status, '已装');
  assert.match(capsFull.contentPack.version ?? '', /^2\./);
  assert.deepEqual(capsFull.contentPack.counts, expected.counts);

  const capsRouter = buildCapabilitiesRouter(capsFull);
  assert.ok(estimateTokens(JSON.stringify(capsRouter)) < ROUTER_TOKEN_LIMIT);
  assert.equal(capsRouter.contentPack.installed, true);
  assert.deepEqual(capsRouter.contentPack.counts, expected.counts);

  // 场景 A：依赖缺失（MODULE_NOT_FOUND）
  const secretHost = '/opt/private-host-dir/studio-secret';
  const missingProvider = createContentPackProvider({
    resolve: () => {
      const err = new Error(`Cannot find module '${secretHost}/node_modules/beiming-engine/catalog.json'`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    },
  });
  const missingInfo = missingProvider.info;
  assert.equal(missingInfo.installed, false);
  assert.equal(missingInfo.status, '未装');
  assert.match(missingInfo.installHint, /npm install/);
  assert.equal(JSON.stringify(missingInfo).includes(secretHost), false, '绝不泄露本机绝对路径');

  const missingCaps = buildCapabilities({ contentPack: missingInfo });
  assert.equal(missingCaps.contentPack.installed, false);
  assert.equal(missingCaps.contentPack.status, '未装');
  assert.equal(buildCapabilitiesRouter(missingCaps).contentPack.status, '未装');

  const missingIdx = createCompiledIndex({ root: REPO_ROOT, packProviders: [missingProvider] });
  assert.equal(missingIdx.stats().byNamespace.content, 0);
  assert.ok(missingIdx.stats().providerErrors.some((e) => e.providerId === CONTENT_PACKAGE && /MODULE_NOT_FOUND|未找到/.test(e.error)));
  assert.ok(missingIdx.router().index.providerErrors?.some((e) => e.providerId === CONTENT_PACKAGE));
  // 其余条目仍可正常检索
  assert.ok(missingIdx.search('高度雾').totalMatches >= 1);

  // 场景 B：JSON 解析失败
  const corruptProvider = createContentPackProvider({
    resolve: (spec) => `${secretHost}/fake/${spec}`,
    readFile: (p) => (String(p).endsWith('package.json') ? '{"version":"2.0.0"}' : '{broken json'),
  });
  const corruptPlane = createV4ControlPlane({ contentProvider: corruptProvider });
  const corruptCaps = await corruptPlane.capabilities({ view: 'full' });
  assert.equal(corruptCaps.contentPack.installed, false);
  assert.equal(corruptCaps.contentPack.status, '未装');
  assert.equal(JSON.stringify(corruptCaps).includes(secretHost), false, '解析失败诊断也不得泄露本机路径');
  const searchWhileBroken = await corruptPlane.indexSearch({ q: '高度雾' });
  assert.ok(searchWhileBroken.totalMatches >= 1, '内容包损坏时原有索引照常工作');
  const contentOnlyBroken = await corruptPlane.indexSearch({ q: '水墨', namespaces: ['content'] });
  assert.equal(contentOnlyBroken.totalMatches, 0);
  assert.ok(inspectContentPack({
    resolve: () => { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; },
  }).status === '未装');
});

test('零 mock 路径防泄漏：含空格目录的损坏 package.json（ERR_INVALID_PACKAGE_CONFIG）与非常见根路径 EACCES 绝不外泄本机路径', (t) => {
  // 场景 1：真实含空格临时目录 + 损坏 package.json
  const secretToken = 'secret space folder';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bm-${secretToken}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, 'node_modules', CONTENT_PACKAGE);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), '{broken json', 'utf8');
  const fromUrl = pathToFileURL(path.join(dir, 'entry.mjs')).href;

  const badPkgProvider = createContentPackProvider({ from: fromUrl });
  const badPkgInfo = badPkgProvider.info;
  assert.equal(badPkgInfo.installed, false);
  assert.equal(badPkgInfo.status, '未装');
  assert.match(badPkgInfo.reason, /ERR_INVALID_PACKAGE_CONFIG/);
  assert.equal(JSON.stringify(badPkgInfo).includes(secretToken), false, '含空格目录名不得经 reason 外泄');
  assert.equal(JSON.stringify(badPkgInfo).includes('node_modules'), false, '包路径不得经 reason 外泄');

  const idx = createCompiledIndex({ packProviders: [badPkgProvider] });
  const serializedDiag = JSON.stringify({ stats: idx.stats(), router: idx.router() });
  assert.equal(serializedDiag.includes(secretToken), false, '索引诊断不得外泄含空格宿主目录');
  assert.ok(idx.stats().providerErrors.some((e) => e.providerId === CONTENT_PACKAGE && /ERR_INVALID_PACKAGE_CONFIG/.test(e.error)));

  // 场景 2：非常见前缀（/srv、/usr/local、含空格）触发 EACCES / 自定义无 code 错误
  const exoticSecret = 'custom-secret-tenant';
  for (const makeErr of [
    () => Object.assign(new Error(`EACCES: permission denied, open '/srv/${exoticSecret} dir/catalog.json'`), { code: 'EACCES' }),
    () => new RangeError(`bad offset in /usr/local/${exoticSecret} path/catalog.json`),
    () => new Error(`unexpected failure at /root/${exoticSecret}/catalog.json`),
  ]) {
    const info = inspectContentPack({
      resolve: () => `/srv/${exoticSecret} dir/catalog.json`,
      readFile: () => { throw makeErr(); },
    });
    assert.equal(info.installed, false);
    assert.equal(info.status, '未装');
    assert.equal(JSON.stringify(info).includes(exoticSecret), false, `不得外泄路径标记: ${JSON.stringify(info)}`);
    assert.equal(JSON.stringify(info).includes('/srv/'), false);
    assert.equal(JSON.stringify(info).includes('/usr/local/'), false);
    assert.equal(JSON.stringify(info).includes('/root/'), false);
  }
});
