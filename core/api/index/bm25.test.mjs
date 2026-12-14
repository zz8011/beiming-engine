// 北冥引擎 · Wave 1-B 双语分词与 BM25 核心检索引擎聚焦单测（零外部依赖，锁定 core/api/index 底座）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  estimateTokens,
  stemAscii,
  tokenize,
  tokenizeWithWeights,
  truncateToTokens,
} from './tokenizer.mjs';
import {
  VALID_COST_BANDS,
  VALID_GRADES,
  VALID_NAMESPACES,
  createBm25Index,
} from './bm25.mjs';
import { buildProxiedIndexSlices, runIndexSearchBench } from './__bench__/index-search.bench.mjs';

const DOCS = [
  { id: 'atmo.height-fog', ns: 'card', grade: 'L1', costBand: 'low', title: '指数高度雾', summary: 'Exponential height fog', tags: ['fog', 'atmosphere', '雾'], backends: ['beiming-webgpu'] },
  { id: 'camera.orbit', ns: 'card', grade: 'L1', costBand: 'low', title: '环绕转台运镜', summary: 'Orbit turntable camera rig', tags: ['orbit', 'camera', 'turntable'], backends: ['beiming-webgpu'] },
  { id: 'recipe:stylized-ink-voyage-15s', ns: 'recipe', grade: 'L2', costBand: 'high', title: '水墨墨线片头', summary: 'Stylized ink outline cel short film', tags: ['ink', 'stylized', 'outline'], backends: ['beiming-page'] },
  { id: 'audio.master', ns: 'asset', grade: 'L1', costBand: 'mid', title: '响度母带', summary: 'Loudness LUFS mastering', tags: ['lufs', 'master', 'audio'], backends: ['beiming-webgpu'] },
  { id: 'cap:backend:beiming-pt', ns: 'capability', grade: 'L2', costBand: 'high', title: '路径追踪离屏渲染', summary: 'Path traced offline rendering', tags: ['pathtrace', 'pt', 'offline'], backends: ['beiming-pt'] },
];

test('estimateTokens 统一按 UTF-8 字节 ÷ 3.5 向上取整，空值与空串为 0', () => {
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('中'), 1);
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('abcdefg'), 2);
  assert.equal(estimateTokens('x'.repeat(8)), 3);
  const obj = { id: 'atmo.height-fog', title: '指数高度雾' };
  assert.equal(estimateTokens(obj), Math.ceil(Buffer.byteLength(JSON.stringify(obj), 'utf8') / 3.5));
});

test('truncateToTokens 预算裁剪：超预算截断、非法 maxTokens 返回空串、不劈裂代理对', () => {
  assert.equal(truncateToTokens('abc', 0), '');
  assert.equal(truncateToTokens('abc', NaN), '');
  assert.equal(truncateToTokens('abc', Infinity), '');
  assert.equal(truncateToTokens(null, 5), '');
  const short = 'abcdefg';
  assert.equal(truncateToTokens(short, estimateTokens(short)), short);
  const clipped = truncateToTokens('x'.repeat(100), 10);
  assert.ok(estimateTokens(clipped) <= 10, `裁剪结果 ${estimateTokens(clipped)} > 10`);
  assert.ok(clipped.endsWith('…'));
  const emoji = truncateToTokens('🎨'.repeat(10), 5);
  assert.ok(estimateTokens(emoji) <= 5);
  assert.deepEqual([...emoji].slice(-1), ['…']);
});

test('stemAscii 轻词干归一：ing/ies/ed/复数折叠，短词与 ss/us/is 词尾保留', () => {
  assert.equal(stemAscii('running'), 'runn');
  assert.equal(stemAscii('studies'), 'study');
  assert.equal(stemAscii('walked'), 'walk');
  assert.equal(stemAscii('boxes'), 'box');
  assert.equal(stemAscii('cats'), 'cat');
  assert.equal(stemAscii('class'), 'class');
  assert.equal(stemAscii('status'), 'status');
  assert.equal(stemAscii('analysis'), 'analysis');
  assert.equal(stemAscii('ABC'), 'abc');
});

test('中英双语分词：CJK unigram/bigram、ASCII camelCase 拆词、同义词双向扩展', () => {
  const zh = tokenizeWithWeights('高度雾');
  assert.equal(zh.get('高度雾'), 1.0);
  assert.equal(zh.get('高度'), 1.0);
  assert.equal(zh.get('度雾'), 1.0);
  assert.equal(zh.get('高'), 0.85);
  assert.equal(zh.get('fog'), 0.55);

  const en = tokenizeWithWeights('fog');
  assert.equal(en.get('fog'), 1.0);
  assert.equal(en.get('雾'), 0.55);

  const camel = tokenizeWithWeights('volumetricLight', { expandSynonyms: false });
  assert.equal(camel.get('volumetric'), 1.0);
  assert.equal(camel.get('light'), 1.0);

  const noBigram = tokenizeWithWeights('高度雾', { includeBigrams: false });
  assert.ok(!noBigram.has('高度'));
  assert.ok(!noBigram.has('度雾'));

  const terms = tokenize('环绕转台');
  assert.ok(terms.includes('环绕'));
  assert.ok(terms.includes('转台'));
  assert.deepEqual(tokenize(null), []);
  assert.equal(tokenizeWithWeights(null).size, 0);
});

test('BM25 相关性排序：中文、英文与跨语同义词查询均召回正确 Top-1', () => {
  const index = createBm25Index(DOCS);
  assert.equal(index.size, 5);
  assert.equal(index.postingTerms > 0, true);

  const zh = index.search('高度雾');
  assert.equal(zh.hits[0].doc.id, 'atmo.height-fog');
  assert.ok(zh.hits[0].score > 0);

  const en = index.search('loudness lufs master');
  assert.equal(en.hits[0].doc.id, 'audio.master');
  assert.ok(en.hits[0].score > 0);

  const cross = index.search('fog');
  assert.equal(cross.hits[0].doc.id, 'atmo.height-fog');

  const stats = index.getLastQueryStats();
  assert.equal(stats.totalDocs, 5);
});

test('namespace/grade/costBand 分面硬约束过滤与 0 命中 relaxedHints', () => {
  assert.deepEqual(VALID_NAMESPACES, ['card', 'recipe', 'asset', 'capability', 'prior', 'content']);
  assert.deepEqual(VALID_COST_BANDS, ['low', 'mid', 'high']);
  assert.deepEqual(VALID_GRADES, ['L1', 'L2']);
  const index = createBm25Index(DOCS);

  const recipes = index.search('', { ns: 'recipe' });
  assert.equal(recipes.totalMatches, 1);
  assert.ok(recipes.hits.every((h) => h.doc.ns === 'recipe'));

  const high = index.search('', { costBand: 'high' });
  assert.equal(high.totalMatches, 2);
  assert.ok(high.hits.every((h) => h.doc.costBand === 'high'));

  const l2 = index.search('', { minGrade: 'L2' });
  assert.equal(l2.totalMatches, 2);
  assert.ok(l2.hits.every((h) => h.gradeRank === 2));

  const zero = index.search('雾', { ns: 'recipe', costBand: 'low' });
  assert.equal(zero.totalMatches, 0);
  assert.deepEqual(zero.hits, []);
  assert.ok(zero.relaxedHints.length > 0);
  assert.ok(zero.relaxedHints.some((h) => h.wouldMatch > 0));
});

test('非法入参 Fail-Closed：未知分面、非法 limit、空索引均安全返回不抛异常', () => {
  const index = createBm25Index(DOCS);

  const unknownNs = index.search('雾', { ns: 'nope' });
  assert.equal(unknownNs.totalMatches, 0);
  assert.deepEqual(unknownNs.hits, []);
  assert.ok(unknownNs.relaxedHints.length > 0);

  const badLimit = index.search('', { limit: -5 });
  assert.equal(badLimit.hits.length, 5);
  const capped = index.search('', { limit: 100 });
  assert.equal(capped.hits.length, 5);

  assert.equal(index.search(null).totalMatches, 5);

  const empty = createBm25Index();
  assert.equal(empty.size, 0);
  assert.equal(empty.postingTerms, 0);
  const miss = empty.search('anything');
  assert.equal(miss.totalMatches, 0);
  assert.deepEqual(miss.hits, []);
  assert.ok(miss.relaxedHints.length > 0);
});

test('P1-2 原型链注入防护：危险属性名索引/检索零异常且不污染原型', () => {
  const dangerous = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];
  const index = createBm25Index([{
    id: 'evil-proto-probe',
    ns: 'card',
    grade: 'L1',
    costBand: 'low',
    title: 'constructor __proto__ toString hasOwnProperty valueOf',
    summary: '原型链危险名探针',
    tags: dangerous,
    backends: dangerous,
  }]);

  for (const q of dangerous) {
    assert.doesNotThrow(() => index.search(q), `search(${q}) 不得抛错`);
    assert.doesNotThrow(() => index.search('', { backends: [q] }), `backend 过滤 ${q} 不得抛错`);
  }

  // backends 分面必须精确命中且排除未声明后端。
  const exact = index.search('', { backends: ['constructor'] });
  assert.equal(exact.totalMatches, 1, 'backends:["constructor"] 精确命中 1 条');
  assert.deepEqual(exact.hits.map((h) => h.doc.id), ['evil-proto-probe']);
  const noMatch = index.search('', { backends: ['not-a-backend'] });
  assert.equal(noMatch.totalMatches, 0, '未声明的 backend 不得命中');
  assert.deepEqual(noMatch.hits, []);
  assert.equal(noMatch.relaxedHints.find((h) => h.filter === 'backends')?.removedValue, 'not-a-backend');
  const mixed = index.search('', { backends: ['not-a-backend', 'constructor'] });
  assert.equal(mixed.totalMatches, 1, '多值过滤按「任一命中」而非全中');

  const hits = index.search('', {});
  for (const hit of hits.hits) {
    assert.ok(hit.doc.backends.every((b) => typeof b === 'string'), 'doc.backends 不得泄漏函数');
    assert.ok(JSON.stringify(hit.doc).includes('[Function') === false);
  }

  // 原型未被污染，Object.prototype 保持原状
  assert.equal({}.constructor, Object);
  assert.equal(Object.prototype.constructor, Object);
  assert.equal({}.polluted, undefined);
});

test('EXP-PR53-P2-2: 空查询对重复 ns 先去重，不重复计分也不虚高 totalMatches', () => {
  const index = createBm25Index(DOCS);
  const single = index.search('', { ns: ['card'] });
  const dup = index.search('', { ns: ['card', 'card', 'card'] });
  assert.equal(single.totalMatches, 2);
  assert.equal(dup.totalMatches, single.totalMatches);
  const ids = dup.hits.map((h) => h.doc.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, ids.length, '重复 ns 不得产生重复命中');
  // relaxedHints 的 removedValue 同样不带重复项
  const miss = index.search('雾', { ns: ['asset', 'asset'] });
  const hint = miss.relaxedHints.find((h) => h.filter === 'ns');
  assert.equal(hint?.removedValue, 'asset');
});

test('bench proxiedBm25Docs array proxy catches O(N) slice/map/spread/ownKeys copies and passes real bench', async () => {
  for (const op of [
    (docs) => docs.slice(),
    (docs) => docs.map((d) => d),
    (docs) => [...docs],
    (docs) => Object.keys(docs),
  ]) {
    const h = buildProxiedIndexSlices(40);
    h.arm();
    h.beginOp('search');
    op(h.proxiedBm25Docs);
    h.endOp();
    h.disarm();
    assert.ok(h.counters.fullCopies >= 1, '全表拷贝必须触发 fullCopies 计数');
    assert.ok(h.counters.fullEnumerations >= 1, '全表枚举必须触发 fullEnumerations 计数');
  }
  const benchRes = await runIndexSearchBench({ sliceCount: 100, iterations: 10 });
  assert.equal(benchRes.counters.fullCopies, 0);
  assert.equal(benchRes.counters.fullEnumerations, 0);
});

test('doc 与 filter 两侧对称规范化后端别名与大小写', () => {
  const index = createBm25Index([
    { id: 'doc.webgpu', ns: 'card', grade: 'L1', costBand: 'low', title: '雾效节点', summary: 'WebGPU fog', tags: ['fog'], backends: ['WebGPU'] },
    { id: 'doc.pt', ns: 'card', grade: 'L2', costBand: 'high', title: '路径追踪节点', summary: 'Offline pathtrace', tags: ['fog'], backends: ['pathtrace'] },
    { id: 'doc.blender', ns: 'asset', grade: 'L1', costBand: 'mid', title: '外部模型节点', summary: 'Blender bridge', tags: ['fog'], backends: ['  BLENDER  '] },
  ]);

  assert.deepEqual(index.search('', { backends: ['beiming-webgpu'] }).hits.map((h) => h.doc.id), ['doc.webgpu']);
  assert.deepEqual(index.search('', { backends: ['webgpu'] }).hits.map((h) => h.doc.id), ['doc.webgpu']);
  assert.deepEqual(index.search('', { backends: ['Three'] }).hits.map((h) => h.doc.id), ['doc.webgpu']);
  assert.deepEqual(index.search('', { backends: ['beiming-pt'] }).hits.map((h) => h.doc.id), ['doc.pt']);
  assert.deepEqual(index.search('', { backends: ['PATHTRACE'] }).hits.map((h) => h.doc.id), ['doc.pt']);
  assert.deepEqual(index.search('', { backends: ['ext.pt'] }).hits.map((h) => h.doc.id), ['doc.pt']);
  assert.deepEqual(index.search('', { backends: ['ext.blender'] }).hits.map((h) => h.doc.id), ['doc.blender']);
  assert.deepEqual(index.search('', { backends: ['blender'] }).hits.map((h) => h.doc.id), ['doc.blender']);

  const miss = index.search('fog', { backends: ['beiming-page'] });
  assert.equal(miss.totalMatches, 0);
  assert.deepEqual(miss.hits, []);
  assert.equal(miss.relaxedHints.find((h) => h.filter === 'backends')?.removedValue, 'beiming-page');
});
