// 北冥引擎 · 三层编译索引（L0 Router / L1 双语 BM25 + 分面 / L2 渐进披露）与外部 PackProvider 单元测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBuiltinMitPackProvider, createPackProviderRegistry } from '../../kernel/spi.mjs';
import { compileFilmIR } from '../../kernel/film-ir.mjs';
import { buildCapabilities, canonicalBackendId } from '../capabilities.mjs';
import { BUILTIN_RECIPES, loadCardsFromRoot, normalizeCardEntry } from './compiler.mjs';
import {
  createCompiledIndex,
  createCompiledIndexAsync,
  estimateTokens,
  fitSliceToTokens,
  L0_ROUTER_TOKEN_LIMIT,
  L1_ITEM_SUMMARY_TOKEN_LIMIT,
  L1_SEARCH_TOKEN_LIMIT,
  L2_SLICE_TOKEN_LIMIT,
} from './index.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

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
          summary: '经过验证的高空体积云预设积木，支持 WebGPU 与 beiming-r3D。',
          backends: ['beiming-webgpu', 'beiming-r3d'],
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

test('P1-1 异步 provider reject 被故障隔离且保留诊断信息，ready() 不抛错', async () => {
  const index = createCompiledIndex({
    packProviders: [
      { id: 'ok-provider', async exportIndexEntries() { return [{ id: 'ok-entry', ns: 'asset', title: 'ok', summary: 'ok', backends: ['beiming-webgpu'], grade: 'L1' }]; } },
      { id: 'boom-provider', async search() { await new Promise((r) => setTimeout(r, 1)); throw new Error('search-boom'); } },
    ],
  });
  await assert.doesNotReject(() => index.ready());
  assert.ok(index.get('ok-entry'), '成功 provider 的条目必须照常加载');
  const errors = index.stats().providerErrors;
  assert.ok(Array.isArray(errors));
  assert.ok(errors.some((e) => e.providerId === 'boom-provider' && e.error === 'search-boom'), '应保留 provider reject 诊断信息');
});

test('P1-1 子进程硬断言：延迟调用/不调用 ready() 均触发 0 次 unhandledRejection', () => {
  const moduleUrl = new URL('./index.mjs', import.meta.url).href;
  const script = `
import { createCompiledIndex } from ${JSON.stringify(moduleUrl)};
let unhandled = 0;
process.on('unhandledRejection', () => { unhandled += 1; });
const scenario = process.env.SCENARIO;
const provider = {
  id: 'boom',
  async exportIndexEntries() {
    await new Promise((r) => setTimeout(r, 5));
    throw new Error('provider-boom');
  },
};
const idx = createCompiledIndex({ packProviders: [provider] });
setTimeout(async () => {
  if (scenario === 'ready-late') await idx.ready();
  if (unhandled !== 0) {
    console.error('UNHANDLED_REJECTIONS=' + unhandled);
    process.exit(1);
  }
  process.exit(0);
}, 40);
`;
  for (const scenario of ['never-ready', 'ready-late']) {
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, SCENARIO: scenario },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `scenario=${scenario} 必须 0 次 unhandledRejection：\n${res.stderr}\n${res.stdout}`);
  }
});

test('P1-2 原型链注入防护：doc.backends 不泄漏 null/函数且 canonical 拒绝危险名', () => {
  assert.equal(canonicalBackendId('constructor'), null);
  const index = createCompiledIndex({
    packProviders: [{
      id: 'proto-probe',
      exportIndexEntries() {
        return [{
          id: 'evil-proto-probe',
          ns: 'asset',
          title: '原型链注入探针',
          summary: 'constructor __proto__ toString hasOwnProperty valueOf',
          backends: ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'],
          grade: 'L1',
          costBand: 'low',
        }];
      },
    }],
  });
  const doc = index.get('evil-proto-probe');
  assert.ok(doc);
  assert.ok(doc.backends.every((b) => typeof b === 'string'), 'doc.backends 不得泄漏函数');
  assert.equal(JSON.stringify(doc.backends).includes('null'), false, 'doc.backends 不得序列化为 null');
  assert.ok(!doc.backends.includes('constructor'));
  assert.ok(!doc.backends.includes('__proto__'));
});

test('P1-3 fitSliceToTokens 按 JSON.stringify 度量：控制字符/转义字符不超预算且不劈裂代理对', () => {
  const controlHeavy = '\u001b'.repeat(5500);
  const escapeHeavy = 'a\n"b\\c\td\u0000\u001f'.repeat(200);
  const evilKey = controlHeavy.slice(0, 20);

  for (const budget of [1500, 400, 120, 40]) {
    const fitted = fitSliceToTokens({ ctrl: controlHeavy, mixed: escapeHeavy, [evilKey]: controlHeavy }, budget);
    const tokens = estimateTokens(JSON.stringify(fitted));
    assert.ok(tokens <= budget, `预算 ${budget} 超限: ${tokens}`);
  }

  // 直接以默认 L2 预算跑大 value，硬断言 <= L2_SLICE_TOKEN_LIMIT
  const fittedDefault = fitSliceToTokens({ ctrl: controlHeavy }, L2_SLICE_TOKEN_LIMIT - 40);
  assert.ok(estimateTokens(JSON.stringify(fittedDefault)) <= L2_SLICE_TOKEN_LIMIT);

  // 截断边界必须保持 UTF-16 代理对完整
  const emojiHeavy = '🎨'.repeat(400) + '尾';
  const clipped = fitSliceToTokens({ emoji: emojiHeavy }, 100);
  assert.ok(estimateTokens(JSON.stringify(clipped)) <= 100);
  assert.equal(hasLoneSurrogate(clipped.emoji ?? ''), false, '字符串截断不得产生孤立代理项');
});

// 顶层字符串与顶层数组直接调用 fitSliceToTokens 的预算不变式校验。
test('EXP-PR74-P2-1/P2-2: fitSliceToTokens 顶层字符串/数组按 JSON 转义后度量不超预算，_truncated 标记只在放得下时追加', () => {
  const tokens = (value) => estimateTokens(JSON.stringify(value));
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `item-${i}`, note: 'x'.repeat(60) }));

  // 顶层数组：预算不足容纳截断标记时不得强行追加。
  for (const budget of [1, 2, 5, 8, 9, 10, 24, 40, 120, 400]) {
    const fitted = fitSliceToTokens(items, budget);
    assert.ok(Array.isArray(fitted), `预算 ${budget} 必须仍返回数组`);
    assert.ok(tokens(fitted) <= budget, `数组预算 ${budget} 超限: ${tokens(fitted)}`);
  }
  const marked = fitSliceToTokens(items, 120);
  assert.equal(marked.at(-1)?._truncated, true, '预算充足时必须追加 _truncated 标记');
  assert.equal(marked.at(-1).omitted, items.length - (marked.length - 1));
  assert.ok(marked.length - 1 < items.length, '用例前提：预算 120 确实发生截断');
  const intact = fitSliceToTokens(items, 400);
  assert.deepEqual(intact, items, '放得下时原样返回');

  // 顶层字符串：必须按 JSON 转义后的表示度量（引号/反斜杠/换行各膨胀 1 字节），按原始串度量会超预算。
  const escapeHeavy = '"\\\n\t'.repeat(1500);
  assert.ok(estimateTokens(escapeHeavy) < tokens(escapeHeavy) / 1.4, '用例前提：JSON 转义后显著膨胀');
  for (const budget of [10, 40, 400, 1200]) {
    const fitted = fitSliceToTokens(escapeHeavy, budget);
    assert.equal(typeof fitted, 'string', `预算 ${budget} 必须仍返回字符串`);
    assert.ok(tokens(fitted) <= budget, `字符串预算 ${budget} 超限: ${tokens(fitted)}`);
    assert.ok(fitted.length < escapeHeavy.length, `预算 ${budget} 必须发生截断`);
    assert.equal(hasLoneSurrogate(fitted), false);
  }

  // 对象分支 _truncated 守卫：预算 4 放不下 {"_truncated":2}（5 tok）时不得强行追加。
  const tiny = fitSliceToTokens({ a: 'z'.repeat(500), b: 2 }, 4);
  assert.ok(tokens(tiny) <= 4, `对象预算 4 超限: ${tokens(tiny)}`);
  assert.equal(Object.hasOwn(tiny, '_truncated'), false, '放不下时不得强行追加 _truncated');
  const roomy = fitSliceToTokens({ a: 'z'.repeat(500), b: 2 }, 60);
  assert.equal(roomy._truncated, 1, '放得下时照常标记被省略的键数');
});

test('EXP-PR64-P2-2: 6 份内置配方蓝图对齐 FilmIR 1.0 schema，经 compileFilmIR 校验零 UNKNOWN_FIELD', () => {
  assert.equal(BUILTIN_RECIPES.length, 6);
  for (const recipe of BUILTIN_RECIPES) {
    const ir = compileFilmIR(recipe.sections.blueprint);
    assert.equal(ir.irVersion, '1.0');
    assert.equal(ir.output.fps, '24/1');
    assert.ok(Array.isArray(ir.shots) && ir.shots.length > 0, `${recipe.id} 蓝图必须含镜头`);
    assert.equal(ir.shots.at(-1).out, ir.output.frames, `${recipe.id} 镜头必须覆盖全片`);
    for (const shot of ir.shots) {
      assert.ok(Number.isInteger(shot.in) && Number.isInteger(shot.out) && shot.out > shot.in);
      assert.ok(typeof shot.module === 'string' && shot.module.trim());
      assert.ok(['linear', 'srgb'].includes(shot.colorRef));
    }
  }
});

test('EXP-PR64-P2-4: normalizeCardEntry 原样保留 card.pitfalls 数组', () => {
  const cards = loadCardsFromRoot(REPO_ROOT);
  const studio = cards.find((c) => c.id === 'light.studio');
  assert.ok(studio && Array.isArray(studio.pitfalls) && studio.pitfalls.length > 0);
  const entry = normalizeCardEntry(studio);
  assert.ok(entry);
  assert.deepEqual(entry.sections.pitfalls.list, studio.pitfalls);
  // 没有 pitfalls 数组的卡不得凭空造出 list 键
  const bare = normalizeCardEntry({ id: 'probe.bare', kind: 'probe', title: 't', intent: 'i' });
  assert.ok(bare);
  assert.equal(Object.hasOwn(bare.sections.pitfalls, 'list'), false);
});

test('PR-E7: createCompiledIndex.search 透传 1-edit didYouMean、纳入 tokenEstimate 且绝不篡改主结果', () => {
  const index = createCompiledIndex({ root: REPO_ROOT });
  const typo = index.search('camra');
  assert.equal(typo.totalMatches, 0);
  assert.deepEqual(typo.items, []);
  assert.ok(Array.isArray(typo.didYouMean) && typo.didYouMean.some((d) => d.token === 'camra' && d.suggestion === 'camera' && d.editDistance === 1));
  assert.equal(typo.tokenEstimate, estimateTokens(JSON.stringify(typo)));
  assert.ok(typo.tokenEstimate < L1_SEARCH_TOKEN_LIMIT);

  // 混合查询：主结果与仅查精确词一致，didYouMean 单独透传错词建议
  const exact = index.search('orbit');
  const mixed = index.search('orbit camra');
  assert.deepEqual(mixed.items.map((i) => i.id), exact.items.map((i) => i.id));
  assert.ok(mixed.didYouMean.some((d) => d.token === 'camra' && d.suggestion === 'camera' && d.editDistance === 1));
  assert.equal(mixed.tokenEstimate, estimateTokens(JSON.stringify(mixed)));
  assert.ok(mixed.tokenEstimate < L1_SEARCH_TOKEN_LIMIT);
});

test('PR-E7 R3 (#5077557426): 超长 1-edit 建议受 L1 预算约束，不得超 1200 tok 或挤空有效 items', () => {
  const longTok = 'x'.repeat(2200);
  const variant = `${longTok.slice(0, -1)}y`;
  const provider = {
    id: 'pack-long-token',
    exportIndexEntries() {
      return [{
        id: 'pack:long-token',
        ns: 'card',
        grade: 'L1',
        costBand: 'low',
        title: 'Long Token Card',
        summary: 'Pack card with huge token',
        body: longTok,
      }];
    },
  };
  const index = createCompiledIndex({ root: REPO_ROOT, packProviders: [provider] });
  const res = index.search(`camera ${variant}`);
  assert.ok(res.totalMatches > 0);
  assert.ok(res.items.length > 0, '超长 didYouMean 不得把有效 items 挤空');
  assert.ok(res.tokenEstimate < L1_SEARCH_TOKEN_LIMIT, `tokenEstimate ${res.tokenEstimate} >= ${L1_SEARCH_TOKEN_LIMIT}`);
  assert.equal(res.tokenEstimate, estimateTokens(JSON.stringify(res)));
});
