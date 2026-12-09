// 北冥引擎 · 三层编译索引（L0 Router / L1 双语 BM25 + 分面 / L2 渐进披露）与外部 PackProvider 单元测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuiltinMitPackProvider, createPackProviderRegistry } from '../../kernel/spi.mjs';
import { compileFilmIR } from '../../kernel/film-ir.mjs';
import { buildCapabilities } from '../capabilities.mjs';
import { loadCardsFromRoot, normalizeCardEntry } from './compiler.mjs';
import {
  BUILTIN_RECIPES,
  createCompiledIndex,
  createCompiledIndexAsync,
  estimateTokens,
  L0_ROUTER_TOKEN_LIMIT,
  L1_ITEM_SUMMARY_TOKEN_LIMIT,
  L1_SEARCH_TOKEN_LIMIT,
  L2_SLICE_TOKEN_LIMIT,
} from './index.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

test('estimateTokens 统一遵循 Math.ceil(utf8Bytes / 3.5)', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefg'), 2);
  assert.equal(estimateTokens('x'.repeat(8)), 3);
  assert.equal(estimateTokens('中'), 1);
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('x'.repeat(1400)), 400);
  const obj = { id: 'atmo.height-fog', title: '解析指数高度雾' };
  assert.equal(estimateTokens(obj), Math.ceil(Buffer.byteLength(JSON.stringify(obj), 'utf8') / 3.5));
});

test('L0 Router < 1,500 tok，聚合全量 OSS 技术卡、能力、配方、资产与先验', () => {
  const index = createCompiledIndex({ root: REPO_ROOT });
  const r = index.router();
  const tokens = estimateTokens(JSON.stringify(r));
  assert.ok(tokens < L0_ROUTER_TOKEN_LIMIT, `L0 Router ${tokens} >= ${L0_ROUTER_TOKEN_LIMIT}`);
  assert.ok(r.index.byNamespace.card >= 50, `应自动加载 OSS 卡库，实际 ${r.index.byNamespace.card}`);
  assert.ok(r.index.byNamespace.recipe >= 6);
  assert.ok(r.index.byNamespace.capability >= 10);
  assert.ok(r.index.byNamespace.asset >= 4);
  assert.ok(r.index.byNamespace.prior >= 4);
});

test('双语 CN + EN 检索套件实现 100% Top-3 召回且 L1 严格 < 1,200 tok', () => {
  const index = createCompiledIndex({ root: REPO_ROOT });

  const cases = [
    // 10 中文查询
    { q: '高度雾', expectAny: ['atmo.height-fog', 'recipe:stylized-ink-voyage-15s'] },
    { q: 'AO 缝隙勾线 墨线', expectAny: ['mat.ao-ink', 'prior:ink-edge-clarity'] },
    { q: '环绕转台', expectAny: ['camera.orbit', 'recipe:hero-prop-turntable-12s'] },
    { q: '路径追踪 产品揭示', expectAny: ['recipe:pathtrace-product-reveal-12s', 'cap:backend:beiming-pt'] },
    { q: '拟音 音效 锁定', expectAny: ['asset:resolve-sfx-lock', 'audio.event-mix'] },
    { q: '响度母带', expectAny: ['audio.master', 'prior:audio-lufs-truepeak'] },
    { q: '网格修复 四边重拓扑', expectAny: ['asset:hullyeah-retopo-uv'] },
    { q: 'Forma 水密实体', expectAny: ['asset.forma', 'asset:forma-manifold-prop'] },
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
    { q: 'forma manifold cad glb', expectAny: ['asset.forma', 'asset:forma-manifold-prop'] },
    { q: 'potemkin ktx2 pbr paint', expectAny: ['asset:potemkin-pbr-atlas'] },
    { q: 'volumetric light shaft', expectAny: ['post.volumetric', 'recipe:multi-pass-vfx-teaser-12s'] },
  ];

  let hitsInTop3 = 0;
  for (const tc of cases) {
    const res = index.search(tc.q);
    const totalTok = estimateTokens(JSON.stringify(res));
    assert.ok(totalTok < L1_SEARCH_TOKEN_LIMIT, `L1 超预算 (${tc.q}): ${totalTok} >= ${L1_SEARCH_TOKEN_LIMIT}`);
    assert.equal(res.tokenEstimate, totalTok);
    for (const item of res.items) {
      assert.ok(estimateTokens(item.summary) <= L1_ITEM_SUMMARY_TOKEN_LIMIT, `摘要超 90 tok: ${item.id}`);
      assert.ok(['L1', 'L2'].includes(item.grade), `非法 grade: ${item.grade}`);
      assert.ok(Array.isArray(item.notWhen));
      assert.ok(Array.isArray(item.backends));
    }
    const top3Ids = res.items.slice(0, 3).map((i) => i.id);
    if (tc.expectAny.some((id) => top3Ids.includes(id))) {
      hitsInTop3 += 1;
    } else {
      assert.fail(`Query "${tc.q}" 未在 Top-3 命中 ${tc.expectAny.join('|')}，实际 Top-3=${top3Ids.join(',')}`);
    }
  }
  assert.equal(hitsInTop3, cases.length, '双语 Top-3 召回率必须为 100%');
});

test('分面硬约束过滤与 0 命中必返回可操作 relaxedHints[]', () => {
  const index = createCompiledIndex({ root: REPO_ROOT });

  const recipesOnly = index.search('短片', { ns: 'recipe', costBand: 'low' });
  assert.ok(recipesOnly.totalMatches >= 1);
  assert.ok(recipesOnly.items.every((i) => i.ns === 'recipe' && i.costBand === 'low'));

  // 矛盾分面触发 0 命中
  const zeroFacet = index.search('高度雾', { ns: 'recipe', costBand: 'high', backends: ['beiming-page'] });
  assert.equal(zeroFacet.totalMatches, 0);
  assert.deepEqual(zeroFacet.items, []);
  assert.ok(zeroFacet.relaxedHints.length > 0, '0 命中必须返回非空 relaxedHints[]');
  assert.ok(zeroFacet.relaxedHints.some((h) => h.wouldMatch > 0));
  assert.ok(estimateTokens(JSON.stringify(zeroFacet)) < L1_SEARCH_TOKEN_LIMIT);

  // 完全未知词触发 0 命中
  const zeroGibberish = index.search('zzz_nonexistent_quantum_banana_999');
  assert.equal(zeroGibberish.totalMatches, 0);
  assert.deepEqual(zeroGibberish.items, []);
  assert.ok(zeroGibberish.relaxedHints.length > 0);
  assert.ok(zeroGibberish.relaxedHints[0].wouldMatch > 0);
});

test('L2 get(id, { sections }) 支持按节渐进披露且每节严格 < 1,500 tok', () => {
  const bloatedParams = Object.fromEntries(
    Array.from({ length: 120 }, (_, i) => [`param_${i}`, { type: 'string', default: 'v'.repeat(90), desc: '超长参数说明'.repeat(10) }]),
  );
  const index = createCompiledIndex({
    root: REPO_ROOT,
    assets: [{
      id: 'asset:oversized-probe',
      ns: 'asset',
      title: '超大参数测试资产',
      summary: '用于验证 L2 单节严格截断在 1,500 tok 以内',
      backends: ['beiming-webgpu'],
      grade: 'L2',
      costBand: 'low',
      sections: {
        params: bloatedParams,
        blueprint: { steps: Array.from({ length: 200 }, (_, i) => `step-${i}-${'x'.repeat(40)}`) },
        pitfalls: ['注意预算'],
        examples: ['example-1'],
      },
    }],
  });

  const full = index.get('asset:oversized-probe');
  assert.ok(full);
  for (const [sec, slice] of Object.entries(full.sections)) {
    const tok = estimateTokens(JSON.stringify(slice));
    assert.ok(tok < L2_SLICE_TOKEN_LIMIT, `L2 切片 ${sec} 超限: ${tok} >= ${L2_SLICE_TOKEN_LIMIT}`);
  }

  const partial = index.get('atmo.height-fog', { sections: ['params', 'pitfalls'] });
  assert.ok(partial);
  assert.deepEqual(Object.keys(partial.sections).sort(), ['params', 'pitfalls']);
  assert.ok(estimateTokens(JSON.stringify(partial.sections.params)) < L2_SLICE_TOKEN_LIMIT);
  assert.equal(index.get('nonexistent-card-id'), null);
});

test('动态注入外部 PackProvider.exportIndexEntries() 并严格剔除 grade === L0 条目', () => {
  const externalProvider = {
    id: 'ext-packs',
    exportIndexEntries() {
      return [
        {
          id: 'ext/volumetric-cloud@1',
          ns: 'asset',
          title: '自定义体积云资产 / Custom Volumetric Cloud Pack',
          summary: '经过验证的高空体积云预设积木，支持 WebGPU 与 Raea。',
          backends: ['beiming-webgpu', 'beiming-raea'],
          grade: 'L2',
          costBand: 'mid',
          notWhen: ['纯 2D 扁平片头'],
          tags: ['cloud', 'volumetric', '体积云'],
        },
        {
          id: 'ext/neon-grid@1',
          ns: 'asset',
          title: '霓虹标定网格 / Neon Calibration Grid',
          summary: 'L1 级别外部网格积木。',
          backends: ['beiming-webgpu'],
          grade: 'L1',
          costBand: 'low',
        },
        {
          id: 'ext/draft-unverified-l0@1',
          ns: 'asset',
          title: '未验证 L0 草稿积木 / Unverified L0 Secret Draft',
          summary: '绝对不能进入索引的 L0 条目。',
          backends: ['beiming-webgpu'],
          grade: 'L0',
          costBand: 'low',
          tags: ['unverified-l0-sentinel'],
        },
        {
          id: 'ext/lowercase-l0@1',
          ns: 'asset',
          title: '小写 l0 草案',
          summary: '同样必须被剔除。',
          backends: ['beiming-webgpu'],
          grade: 'l0',
          costBand: 'low',
          tags: ['unverified-l0-sentinel'],
        },
      ];
    },
  };

  const index = createCompiledIndex({ root: REPO_ROOT, packProviders: [externalProvider] });
  assert.equal(index.stats().excludedL0Count, 2, '应精确剔除 2 条 L0 条目');

  const cloudHit = index.search('体积云 volumetric cloud', { ns: 'asset' });
  assert.ok(cloudHit.items.some((i) => i.id === 'ext/volumetric-cloud@1'));
  assert.ok(index.get('ext/neon-grid@1'));

  const l0Search = index.search('unverified-l0-sentinel');
  assert.equal(l0Search.totalMatches, 0, 'L0 条目严禁出现在搜索结果中');
  assert.equal(index.get('ext/draft-unverified-l0@1'), null, 'L0 条目严禁通过 get() 返回');
  assert.equal(index.get('ext/lowercase-l0@1'), null, '小写 l0 条目严禁通过 get() 返回');
});

test('异步 PackProvider（无 exportIndexEntries 时回退 search()）经 ready() 自动聚合且剔除 L0', async () => {
  const asyncFallbackProvider = {
    id: 'async-fallback',
    async search() {
      return [
        { ref: 'async/aurora-ribbon@1', title: '极光丝带 / Aurora Ribbon', intent: '异步回退积木', backends: ['beiming-webgpu'], grade: 'L1' },
        { ref: 'async/forbidden-l0@1', title: '异步 L0 草案', intent: '不可见', backends: ['beiming-webgpu'], grade: 'L0' },
      ];
    },
    async resolve() { return {}; },
    async lockDigest() { return 'sha256:0'; },
  };

  const registry = createPackProviderRegistry({ builtins: true, providers: [asyncFallbackProvider] });
  assert.ok(createBuiltinMitPackProvider().id === 'mit');

  const index = await createCompiledIndexAsync({ root: REPO_ROOT, packProviders: registry });
  assert.ok(index.get('mit/solid-bg@1'), '应经 search() 回退加载内置 MIT 积木');
  assert.ok(index.get('async/aurora-ribbon@1'), '应经 search() 回退加载异步 L1 积木');
  assert.equal(index.get('async/forbidden-l0@1'), null, '异步回退也必须严格剔除 L0');
  assert.equal(index.stats().excludedL0Count, 1);
});

test('EXP-PR59-P2-1: SPI 短名别名归一化为规范 backendId 后匹配蓝图', () => {
  const caps = buildCapabilities({ backends: [{ id: 'blender' }, { id: 'pathtrace' }] });
  assert.equal(caps.backends.find((b) => b.id === 'ext.blender')?.status, 'available');
  assert.equal(caps.backends.find((b) => b.id === 'beiming-pt')?.status, 'available');
  assert.ok(!caps.backends.some((b) => b.renderMode === 'realtime-native' && b.id === 'blender'), '短名不得多出 realtime-native 行');
});

test('CNV-BEIMING-EXP-59: doc 侧 backends 经 canonical 规范化对齐 ext.*', () => {
  const index = createCompiledIndex({ root: REPO_ROOT, packProviders: [{ id: 'alias-probe', exportIndexEntries() { return [{ id: 'ext/alias-blender@1', ns: 'asset', title: '别名后端探针', summary: 'blender 短名归一化为 ext.blender', backends: ['blender'], grade: 'L1', costBand: 'low' }]; } }] });
  assert.deepEqual(index.get('ext/alias-blender@1').backends, ['ext.blender']);
  assert.ok(index.search('别名后端', { backends: ['ext.blender'] }).items.some((i) => i.id === 'ext/alias-blender@1'));
});

test('EXP-PR64-P2-2: 6 份内置配方蓝图直通 compileFilmIR() 零 UNKNOWN_FIELD', () => {
  assert.equal(BUILTIN_RECIPES.length, 6);
  for (const recipe of BUILTIN_RECIPES) {
    const ir = compileFilmIR(recipe.sections.blueprint);
    assert.equal(ir.irVersion, '1.0');
    assert.equal(ir.output.fps, '24/1');
    assert.ok(Array.isArray(ir.shots) && ir.shots.length > 0);
    for (const shot of ir.shots) {
      assert.ok(Number.isInteger(shot.in) && Number.isInteger(shot.out) && shot.out > shot.in);
      assert.ok(typeof shot.module === 'string' && shot.module.trim());
      assert.ok(['linear', 'srgb'].includes(shot.colorRef));
    }
  }
});

test('EXP-PR64-P2-3: 大量引号/反斜杠超长字符串按 JSON 序列化预算截断到 <= 1,500 tok', () => {
  const quoteHeavy = '"\\'.repeat(1500);
  // 回归守卫：原始串序列化后确实超预算，但裸字符串 token 估算不超（正是旧逻辑漏判的场景）。
  assert.ok(estimateTokens(JSON.stringify(quoteHeavy)) > L2_SLICE_TOKEN_LIMIT - 40);
  assert.ok(estimateTokens(quoteHeavy) <= L2_SLICE_TOKEN_LIMIT - 40);

  const index = createCompiledIndex({
    root: REPO_ROOT,
    assets: [{
      id: 'asset:quote-heavy-probe', ns: 'asset', title: '转义重串探针', summary: '引号反斜杠超长字符串',
      backends: ['beiming-webgpu'], grade: 'L2', costBand: 'low',
      sections: { examples: quoteHeavy },
    }],
  });
  const slice = index.get('asset:quote-heavy-probe', { sections: ['examples'] });
  assert.ok(slice);
  const tok = estimateTokens(JSON.stringify(slice.sections.examples));
  assert.ok(tok <= L2_SLICE_TOKEN_LIMIT - 40, `转义重串切片超预算: ${tok}`);
  assert.ok(tok < L2_SLICE_TOKEN_LIMIT);
});

test('EXP-PR64-P2-1: 同步创建 + 延迟 reject 不触发 unhandledRejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const rejectingProvider = {
      id: 'rejecting-probe',
      exportIndexEntries() {
        return new Promise((resolve, reject) => {
          setTimeout(() => reject(new Error('provider-down-rejection')), 10);
        });
      },
    };
    const index = createCompiledIndex({ root: REPO_ROOT, packProviders: [rejectingProvider] });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(unhandled.some((r) => r?.message === 'provider-down-rejection'), false, '未调用 ready() 时不得触发 unhandledRejection');
    await index.ready();
    assert.ok(index.get('recipe:kinetic-title-10s'), 'ready() 吞掉 reject 后索引仍可用');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

test('EXP-PR64-P2-4: normalizeCardEntry 原样保留 card.pitfalls 数组', () => {
  const cards = loadCardsFromRoot(REPO_ROOT);
  const studio = cards.find((c) => c.id === 'light.studio');
  assert.ok(studio && Array.isArray(studio.pitfalls) && studio.pitfalls.length > 0);
  const entry = normalizeCardEntry(studio);
  assert.ok(entry);
  assert.deepEqual(entry.sections.pitfalls.list, studio.pitfalls);
});
