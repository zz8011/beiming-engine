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
  DEFAULT_IDF_CAP,
  DEFAULT_RANK_DECAY_BASE,
  DEFAULT_RANK_DECAY_START,
  VALID_COST_BANDS,
  VALID_GRADES,
  VALID_NAMESPACES,
  createBm25Index,
  isEditDistanceOne,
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

test('PR-E7: 0.52^(k-2) 排序衰减精确数值边界与长剧情堆词防淹没', () => {
  assert.equal(DEFAULT_RANK_DECAY_BASE, 0.52);
  assert.equal(DEFAULT_RANK_DECAY_START, 2);

  // 4 个完全对称词项（同 tf、同 df，放 tags 避免 title 子串 exactBoost 叠加），验证 2 词无衰减、4 词按 1 + 1 + 0.52 + 0.52^2 精确衰减
  const symDocs = [
    { id: 'doc.sym', ns: 'card', grade: 'L1', costBand: 'low', title: 'symmetric', tags: ['alpha', 'beta', 'gamma', 'delta'] },
    { id: 'doc.pad1', ns: 'card', grade: 'L1', costBand: 'low', title: 'unrelated one' },
    { id: 'doc.pad2', ns: 'card', grade: 'L1', costBand: 'low', title: 'unrelated two' },
  ];
  const decayed = createBm25Index(symDocs);
  const undecayed = createBm25Index(symDocs, { rankDecayBase: 1 });

  // 2 词命中：k=1,2 权重均为 1，衰减前后分值严格相等
  const twoDec = decayed.search('alpha beta').hits[0].score;
  const twoRaw = undecayed.search('alpha beta').hits[0].score;
  assert.ok(Math.abs(twoDec - twoRaw) < 1e-9, `2 词命中不得衰减: ${twoDec} vs ${twoRaw}`);

  // 4 词命中：衰减后分值 / 未衰减分值 === (1 + 1 + 0.52 + 0.52^2) / 4
  const fourDec = decayed.search('alpha beta gamma delta').hits[0].score;
  const fourRaw = undecayed.search('alpha beta gamma delta').hits[0].score;
  const expectedRatio = (1 + 1 + 0.52 + 0.52 ** 2) / 4;
  assert.ok(Math.abs(fourDec / fourRaw - expectedRatio) < 1e-9, `4 词衰减比应为 ${expectedRatio}，实得 ${fourDec / fourRaw}`);

  // 查询词顺序无关（确定性）
  const shuffled = decayed.search('delta alpha gamma beta').hits[0].score;
  assert.ok(Math.abs(fourDec - shuffled) < 1e-12);

  // 长剧情堆词文档（body 堆 6 个弱词）在 0.52^(k-2) 衰减下不得压过精准短风格（title+tags 命中 2 个核心词）
  const antiStuffingDocs = [
    { id: 'style.concise', ns: 'card', grade: 'L1', costBand: 'low', title: 'sumi brush', tags: ['sumi', 'brush'], summary: 'clean ink' },
    { id: 'style.stuffed', ns: 'card', grade: 'L1', costBand: 'low', title: 'epic collage', body: 'sumi brush rain wind moon cloud river mountain' },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `pad.${i}`, ns: 'card', grade: 'L1', costBand: 'low', title: `filler ${i}` })),
  ];
  const antiIdx = createBm25Index(antiStuffingDocs);
  const res = antiIdx.search('sumi brush rain wind moon cloud river mountain');
  assert.equal(res.hits[0].doc.id, 'style.concise', '精准短风格必须在衰减后排在长文本堆词文档之前');
});

test('PR-E7: IDF <= 3.3 封顶数值边界（防止罕见生僻词单点劫持排序）', () => {
  assert.equal(DEFAULT_IDF_CAP, 3.3);
  const corpus = [
    { id: 'rare.doc', ns: 'card', grade: 'L1', costBand: 'low', title: 'xylophobe' },
    ...Array.from({ length: 120 }, (_, i) => ({
      id: `common.${i}`,
      ns: 'card',
      grade: 'L1',
      costBand: 'low',
      title: `scene template ${i}`,
    })),
  ];
  const capped = createBm25Index(corpus);
  const uncapped = createBm25Index(corpus, { idfCap: Infinity });

  const rareUncapped = uncapped.getIdf('xylophobe');
  const rareCapped = capped.getIdf('xylophobe');
  assert.ok(rareUncapped > 4.0, `121 文档中 df=1 的原始 IDF 应 > 4.0，实得 ${rareUncapped}`);
  assert.equal(rareCapped, 3.3, '封顶后 IDF 必须严格等于 3.3');
  assert.ok(capped.getIdf('scene') < 3.3, '高频词 IDF 不受 3.3 封顶影响');
});

test('PR-E7: 1-edit didYouMean 仅返回结构化建议，绝不静默改写查询或污染主结果', () => {
  assert.equal(isEditDistanceOne('fog', 'fogg'), true);
  assert.equal(isEditDistanceOne('camera', 'camra'), true);
  assert.equal(isEditDistanceOne('outline', 'outlin'), true);
  assert.equal(isEditDistanceOne('fog', 'fag'), true);
  assert.equal(isEditDistanceOne('fog', 'fog'), false);
  assert.equal(isEditDistanceOne('fog', 'foxxx'), false);
  assert.equal(isEditDistanceOne(null, 'fog'), false);

  const index = createBm25Index(DOCS);

  // 纯 1-edit 错词：hits 必为空（不改写），didYouMean 给出编辑距离 1 建议
  const typo = index.search('camra');
  assert.equal(typo.totalMatches, 0);
  assert.deepEqual(typo.hits, []);
  assert.ok(typo.didYouMean.some((d) => d.token === 'camra' && d.suggestion === 'camera' && d.editDistance === 1));

  // 混合查询（正常词 + 1-edit 错词）：主结果与只查正常词一致，didYouMean 单独提示错词
  const exactOnly = index.search('orbit');
  const mixed = index.search('orbit camra');
  assert.deepEqual(mixed.hits.map((h) => h.doc.id), exactOnly.hits.map((h) => h.doc.id));
  assert.ok(mixed.didYouMean.some((d) => d.token === 'camra' && d.suggestion === 'camera' && d.editDistance === 1));

  // 2-edit 以上错词不出 didYouMean
  const farTypo = index.search('camxxx');
  assert.deepEqual(farTypo.didYouMean, []);

  // 关闭 didYouMean 时返回空数组
  const noSuggest = createBm25Index(DOCS, { enableDidYouMean: false });
  assert.deepEqual(noSuggest.search('camra').didYouMean, []);
});

test('PR-E7: 同词槽同义词去重防扇出——volumetric light shaft 在大语料与多灯光卡干扰下稳居 Top-2', () => {
  const corpus = [
    { id: 'post.volumetric', ns: 'card', grade: 'L1', costBand: 'low', title: '阴影体积光', summary: '按视线在有高度衰减的薄霭中积分形成亮束', tags: ['post', 'volumetric'] },
    { id: 'recipe:multi-pass-vfx-teaser-12s', ns: 'recipe', grade: 'L2', costBand: 'high', title: '多通道体积光与冲击波预告 12s', summary: '阴影体积光束 + 发光体点光池', tags: ['recipe', 'volumetric', '体积光'] },
    { id: 'light.emit-pool', ns: 'card', grade: 'L1', costBand: 'low', title: '发光体合成点光池', summary: '单盏点光源位置与半径', tags: ['lighting', 'light', 'emit'] },
    { id: 'light.studio', ns: 'card', grade: 'L1', costBand: 'low', title: '摄影棚布光方案', summary: '矩形面光反射带与明暗层次', tags: ['lighting', 'light', 'studio'] },
    { id: 'card:lighting.craft-deformed-point-shadow', ns: 'content', grade: 'L1', costBand: 'low', title: '变形点光源阴影', summary: 'Point light shadow craft', tags: ['light', 'lighting', 'shadow', '灯光', '光源'] },
    ...Array.from({ length: 240 }, (_, i) => ({ id: `content:style:${i}`, ns: 'content', grade: 'L1', costBand: 'low', title: `Style ${i}`, summary: `Generic style ${i}`, tags: ['style', 'render'] })),
  ];
  const idx = createBm25Index(corpus);
  const top2 = idx.search('volumetric light shaft', { limit: 3 }).hits.slice(0, 2).map((h) => h.doc.id);
  assert.ok(top2.includes('post.volumetric'), `Top-2 应含 post.volumetric，实得 ${top2}`);
  assert.ok(top2.includes('recipe:multi-pass-vfx-teaser-12s'), `Top-2 应含 recipe:multi-pass-vfx-teaser-12s，实得 ${top2}`);
});

test('PR-E7 R3 (#5077545658): 无空格中文多概念查询 `相机雾` 保留独立概念同义词，双概念文档排第 1', () => {
  const idx = createBm25Index([
    { id: 'doc.both', ns: 'card', grade: 'L1', costBand: 'low', title: '双概念', tags: ['camera', '雾'] },
    { id: 'doc.fog', ns: 'card', grade: 'L1', costBand: 'low', title: '单雾', tags: ['雾'] },
    { id: 'doc.pad', ns: 'card', grade: 'L1', costBand: 'low', title: '无关', tags: ['abc'] },
  ]);
  const res = idx.search('相机雾');
  assert.equal(res.hits[0].doc.id, 'doc.both');
});

test('PR-E7 R3 (#5077557419): 重复词查询 `fog fog` 不泄漏同义词回声加成，聚焦文档稳居第 1', () => {
  const idx = createBm25Index([
    { id: 'doc.syn', ns: 'card', grade: 'L1', costBand: 'low', title: 'syn', summary: 'fog mist haze atmosphere' },
    { id: 'doc.focus', ns: 'card', grade: 'L1', costBand: 'low', title: 'focus', summary: 'fog' },
    { id: 'doc.cam', ns: 'card', grade: 'L1', costBand: 'low', title: 'cam', summary: 'camera' },
  ]);
  assert.equal(idx.search('fog').hits[0].doc.id, 'doc.focus');
  assert.equal(idx.search('fog fog').hits[0].doc.id, 'doc.focus');
});
