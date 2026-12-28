// 随包离线文档（docs find / cat、单符号 spec）与 MCP 离线原语（edits 原子补丁、fold_copies、预览控宽），
// 外加三条防静默铁律的静态扫描：硬规 <= 15 条、铁律检索得到、公仓落点没被悄悄改掉（改掉必红）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_VERSION, buildToolDefinitions } from '../../core/api/contract.mjs';
import { estimateTokens } from '../../core/api/index/tokenizer.mjs';
import { frameToSampleIndex } from '../../core/kernel/time.mjs';
import { filmSampleCount } from '../../packages/audio/timeline.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { decodePng, encodePng, readPngInfo } from '../../core/foundation/png.mjs';
import { DOCS_TOKEN_BUDGET, catDoc, docsMeta, findDocs, lookupSpec } from '../../core/api/offline-docs/index.mjs';
import { HARD_RULES, IRON_RULES } from '../../core/api/offline-docs/rules.mjs';
import { callOfflineTool } from '../../core/api/mcp-offline/hub.mjs';
import { applyAtomicEdits, applyEditsToFile } from '../../core/api/mcp-offline/edits.mjs';
import { IMAGE_BYTES, MAX_FILE_BYTES, SHOW_WIDTH, fitPreview, foldCopies } from '../../core/api/mcp-offline/compact.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tokens = (value) => estimateTokens(JSON.stringify(value));
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const refusal = (fn) => { try { return fn(); } catch (err) { return err; } };
const refusalAsync = async (fn) => { try { await fn(); } catch (err) { return err; } return null; };

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-mcp-offline-'));
  t.after(() => fsRetryRm(dir, { recursive: true, force: true }));
  return dir;
}

// 确定性噪声图：各通道互不相关，PNG 压不动，正好逼出字节上限兜底。
function png(width, height, seed = 1) {
  const data = new Uint8Array(width * height * 4);
  let x = seed;
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c += 1) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; data[i + c] = x >>> 24; }
    data[i + 3] = 255;
  }
  return encodePng({ width, height, data });
}

// 只带 SOF0 头的假 JPEG：够读出宽高，不需要真能解码。
const jpeg = (width, height) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 1, 0x11, 0, 0, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);

/** I01：带 #函数 的落点查函数体；整文件落点查每个 1×1 面片网格（模板里的全屏与公告板写法）建出来后的 3 行。返回违规处。 */
function frustumViolations(src, fn) {
  if (!fn) return src.split(/(?=new THREE\.Mesh\(new THREE\.PlaneGeometry\(1, 1\))/).slice(1).filter((tail) => !/\.frustumCulled\s*=\s*false/.test(tail.split('\n').slice(0, 3).join('\n')));
  const start = src.indexOf(`function ${fn}(`);
  const body = start < 0 ? '' : src.slice(start).split('\n}')[0];
  return /\.frustumCulled\s*=\s*false/.test(body) ? [] : [`${fn} 没关视锥剔除`];
}

/** I02：数组里的 --python / -P 必须和 --python-exit-code、1 同在。返回违规行号。 */
function blenderViolations(src) {
  const bad = [];
  for (const hit of src.matchAll(/(['"`])(?:--python|-P)\1/g)) {
    const open = src.lastIndexOf('[', hit.index);
    const close = src.indexOf(']', hit.index);
    if (open < 0 || close < 0 || !/'--python-exit-code'\s*,\s*'1'/.test(src.slice(open, close))) bad.push(`L${src.slice(0, hit.index).split('\n').length}`);
  }
  return bad;
}

test('硬规 <= 15 条、ID 唯一，三条防静默铁律与 Contact Sheet SOP 都在检索集合里', () => {
  assert.ok(HARD_RULES.length <= 15, `硬规 ${HARD_RULES.length} 条，上限 15`);
  assert.equal(new Set(HARD_RULES.map((r) => r.id)).size, HARD_RULES.length);
  assert.deepEqual(IRON_RULES.map((r) => r.id), ['I01', 'I02', 'I03']);
  const index = findDocs();
  assert.ok(index.items.some((item) => item.id === 'sop:contact-sheet'));
  for (const id of [...IRON_RULES.map((r) => r.id), 'sop:contact-sheet']) {
    const { title, body } = catDoc(id).doc;
    assert.match(`${title} ${body}`, id === 'sop:contact-sheet' ? /3×2（6 格）.*4×2（8 格）/s : { I01: /frustumCulled = false/, I02: /--python-exit-code 1/, I03: /round\(DUR/ }[id], id);
  }
});

test('docs find 不带关键词：精炼 core 索引 <= 1,200 tokens，只有 id 与标题，不 dump 正文', () => {
  const index = findDocs();
  assert.ok(tokens(index) <= DOCS_TOKEN_BUDGET, `${tokens(index)} tokens`);
  assert.equal(index.total, index.items.length);
  assert.ok(index.items.length >= 20);
  assert.ok(index.items.every((item) => Object.keys(item).join() === 'id,title'));
});

test('三条铁律都检索得到，回包 <= 1,200 tokens，带与 package.json、契约同版本的元数据', () => {
  const { version } = JSON.parse(read('package.json'));
  for (const [query, id] of [['frustumCulled', 'I01'], ['python-exit-code', 'I02'], ['N_FRAMES', 'I03'], ['N_SAMPLES', 'I03'], ['contact sheet', 'sop:contact-sheet']]) {
    const found = findDocs(query);
    assert.equal(found.items[0].id, id, query);
    assert.ok(tokens(found) <= DOCS_TOKEN_BUDGET, query);
    assert.deepEqual(found.meta, { version, contract: CONTRACT_VERSION, docs: docsMeta().docs });
  }
  assert.deepEqual(findDocs('frustumCulled').meta, docsMeta());
});

test('spec：传符号名给单符号精准 spec（含契约动词的入参 schema），<= 1,200 tokens', () => {
  const spec = lookupSpec('applyAtomicEdits');
  assert.equal(spec.spec.rule, 'R05');
  assert.equal(spec.spec.ref, 'core/api/mcp-offline/edits.mjs');
  const verb = lookupSpec('run');
  assert.equal(verb.spec.kind, 'verb');
  assert.equal(verb.spec.contract, CONTRACT_VERSION);
  assert.deepEqual(verb.spec.inputSchema, buildToolDefinitions().find((tool) => tool.name === 'run').inputSchema, '动词 schema 与 tools/list 同源');
  for (const symbol of ['--python-exit-code', 'SHOW_WIDTH', 'frameToSampleIndex']) assert.ok(tokens(lookupSpec(symbol)) <= DOCS_TOKEN_BUDGET, symbol);
});

test('必红负测：越界路径、不存在的 ID 或符号一律 Fail-Closed，并附近似候选', () => {
  for (const bad of ['../../etc/passwd', '..\\..\\win.ini', '/etc/passwd', '', 'a/b', null, 7]) {
    const err = refusal(() => catDoc(bad));
    assert.equal(err.code, 'INVALID_ARGUMENT', String(bad));
    assert.ok(err.didYouMean.length > 0, `${bad} 没给候选`);
  }
  assert.equal(refusal(() => catDoc('R99')).code, 'NOT_FOUND');
  assert.equal(refusal(() => catDoc('R99')).didYouMean[0], 'R09');
  assert.equal(refusal(() => lookupSpec('../../x')).code, 'INVALID_ARGUMENT');
  const unknown = refusal(() => lookupSpec('nope'));
  assert.equal(unknown.code, 'NOT_FOUND');
  assert.ok(unknown.didYouMean.length > 0);
  assert.equal(unknown.didYouMean.length, 3);
  assert.equal(refusal(() => lookupSpec('foldCopie')).didYouMean[0], 'foldCopies');
});

test('必红回归：标识里的 .. 一律 INVALID_ARGUMENT（不是 NOT_FOUND），符号名报错文案列的字符与实际放行的一致', () => {
  for (const bad of ['R01..', 'a..b', 'verb:run..', 'a/b..']) {
    const err = refusal(() => catDoc(bad));
    assert.equal(err.code, 'INVALID_ARGUMENT', `catDoc(${bad})`);
    assert.ok(err.didYouMean.length > 0, bad);
  }
  for (const bad of ['a..b', 'foldCopies..']) assert.equal(refusal(() => lookupSpec(bad)).code, 'INVALID_ARGUMENT', `lookupSpec(${bad})`);
  // 单个点不是路径片段：照常进检索集合，再报不存在。
  assert.equal(refusal(() => catDoc('a.b')).code, 'NOT_FOUND');
  assert.equal(refusal(() => lookupSpec('a.b')).code, 'NOT_FOUND');
  // 文档 ID 带 :（verb:run）；符号名不带，所以符号名的报错文案不许列 :。
  assert.equal(catDoc('verb:run').doc.id, 'verb:run');
  assert.equal(refusal(() => lookupSpec('a:b')).code, 'INVALID_ARGUMENT');
  const message = refusal(() => lookupSpec('../x')).message;
  assert.doesNotMatch(message, /:/, '符号名不放行 :，文案就不能说放行');
  for (const [symbol, code] of [['-', 'NOT_FOUND'], ['_', 'NOT_FOUND'], ['a.b', 'NOT_FOUND'], ['.a', 'INVALID_ARGUMENT'], ['a b', 'INVALID_ARGUMENT']]) {
    assert.equal(refusal(() => lookupSpec(symbol)).code, code, `文案承诺放行 ${JSON.stringify(symbol)} 的字符`);
  }
});

test('applyAtomicEdits：全部唯一命中才返回新文本，$ 与 & 不当替换语法', () => {
  assert.equal(applyAtomicEdits('a=1\nb=2\n', [['a=1', 'a=$&1'], ['b=2', '']]), 'a=$&1\n\n');
  assert.equal(applyAtomicEdits('const x = 1;\n', [['x = 1', 'x = 2']]), 'const x = 2;\n');
});

test('applyAtomicEdits 必红：命中 0 次、多于 1 次、非法项，都整批拒绝', () => {
  const text = 'alpha\nbeta\ngamma\nbeta\n';
  const zero = refusal(() => applyAtomicEdits(text, [['alpa', 'x']]));
  assert.equal(zero.code, 'NOT_FOUND');
  assert.match(zero.didYouMean[0], /^near it: L1 alpha$/);
  const many = refusal(() => applyAtomicEdits(text, [['beta', 'x']]));
  assert.equal(many.code, 'INVALID_ARGUMENT');
  assert.deepEqual(many.didYouMean, ['L2: beta', 'L4: beta']);
  for (const bad of [[], 'x', [['', 'y']], [['beta', 'beta']], [['alpha']], [['alpha', 1]], [null]]) {
    const err = refusal(() => applyAtomicEdits(text, bad));
    assert.equal(err.code, 'INVALID_ARGUMENT', JSON.stringify(bad));
  }
});

test('applyEditsToFile：出沙箱、没配沙箱、经符号链接都拒绝；失败时原文件 0 字节改动，成功时原子落盘', async (t) => {
  const root = scratch(t);
  const outside = path.join(path.dirname(root), `beiming-mcp-outside-${path.basename(root)}.txt`);
  t.after(() => fsRetryRm(outside, { force: true }));
  const before = '{"title":"a","frames":24}\n';
  fs.writeFileSync(path.join(root, 'spec.json'), before);
  fs.writeFileSync(outside, 'outside\n');
  fs.symlinkSync(outside, path.join(root, 'link.txt'));
  const edits = [['"frames":24', '"frames":48']];
  const denied = [];
  for (const [file, opts] of [
    ['../' + path.basename(outside), { sandboxRoot: root }],
    ['spec.json', {}],
    ['spec.json', { sandboxRoot: path.join(root, 'missing') }],
    ['link.txt', { sandboxRoot: root }],
  ]) denied.push((await refusalAsync(() => applyEditsToFile(file, edits, opts))).code);
  assert.deepEqual(denied, ['PERMISSION_DENIED', 'PERMISSION_DENIED', 'PERMISSION_DENIED', 'PERMISSION_DENIED']);
  assert.equal((await refusalAsync(() => applyEditsToFile('absent.json', edits, { sandboxRoot: root }))).code, 'NOT_FOUND');
  assert.equal((await refusalAsync(() => applyEditsToFile('spec.json', [['"frames":25', '1']], { sandboxRoot: root }))).code, 'NOT_FOUND');
  assert.equal(fs.readFileSync(path.join(root, 'spec.json'), 'utf8'), before, '被拒的补丁不能动文件');
  assert.deepEqual(await applyEditsToFile('spec.json', edits, { sandboxRoot: root }), { applied: 1, bytes: [Buffer.byteLength(before), Buffer.byteLength(before)] });
  assert.equal(fs.readFileSync(path.join(root, 'spec.json'), 'utf8'), '{"title":"a","frames":48}\n');
  assert.deepEqual(fs.readdirSync(root).sort(), ['link.txt', 'spec.json'], '不留临时文件');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside\n');
});

test('必红回归：重叠命中也算多处，count === 1 不许被非重叠计数放过；落盘入口原文件 100% 不变', async (t) => {
  // 每一组按非重叠计数都是 1 处或被少数了，修复前 'aaa' 这类会被当成唯一命中放行。
  for (const [text, pair, hits] of [['aaa', ['aa', 'X'], 2], ['abababa', ['aba', 'Y'], 3], ['aaaa\n', ['aaa', ''], 2], ['ab\nab\nab', ['ab\nab', 'Z'], 2], ['a\na\na', ['a\na', 'Q'], 2]]) {
    const err = refusal(() => applyAtomicEdits(text, [pair]));
    assert.equal(err.code, 'INVALID_ARGUMENT', JSON.stringify([text, pair]));
    assert.match(err.message, new RegExp(`命中 ${hits} 次`), JSON.stringify([text, pair]));
  }
  assert.deepEqual(refusal(() => applyAtomicEdits('aaa', [['aa', 'X']])).didYouMean, ['L1: aaa']);
  assert.deepEqual(refusal(() => applyAtomicEdits('a\na\na', [['a\na', 'Q']])).didYouMean, ['L1: a', 'L2: a']);
  // 两条补丁的原文区间一包含一（'aa\n' 与 'aa'），同样整批拒绝。
  assert.equal(refusal(() => applyAtomicEdits('aa\n', [['aa\n', 'aaa\n'], ['aa', 'X']])).code, 'INVALID_ARGUMENT');
  // 真正唯一的照常放行。
  assert.deepEqual([applyAtomicEdits('aab\n', [['aa', 'X']]), applyAtomicEdits('abac\n', [['aba', 'Y']])], ['Xb\n', 'Yc\n']);
  const root = scratch(t);
  const before = Buffer.from('xaaa\n');
  fs.writeFileSync(path.join(root, 'note.txt'), before);
  const err = await refusalAsync(() => applyEditsToFile('note.txt', [['aa', 'X']], { sandboxRoot: root }));
  assert.equal(err.code, 'INVALID_ARGUMENT');
  const after = fs.readFileSync(path.join(root, 'note.txt'));
  assert.deepEqual([after.length, after.toString('utf8'), after.equals(before)], [before.length, before.toString('utf8'), true], '重叠歧义补丁不许动文件');
  assert.deepEqual(fs.readdirSync(root), ['note.txt'], '不留临时文件');
});

test('必红回归：多条补丁命中的原文区间必须互不重叠，替换只按原文区间做一次，不被前一条的 new 带偏', async (t) => {
  // 修复前这些会按顺序替换：后一条去改前一条刚写出来的字，写出残缺文本（my_、my_=2、my_b=2、a_Q_c）。
  for (const [text, edits] of [
    ['a_b_c', [['a_b', 'P'], ['b_c', 'Q']]],
    ['a_b_c', [['a_b', 'a_b_c'], ['b_c', 'Q']]],
    ['x beta=2\n', [['beta=2', 'my_beta=2'], ['beta=2', '']]],
    ['x beta=2\n', [['beta=2', 'my_beta=2'], ['beta', '']]],
    ['x beta=2\n', [['beta', 'my_beta'], ['beta=2', 'b=2']]],
  ]) {
    const err = refusal(() => applyAtomicEdits(text, edits));
    assert.equal(err?.code, 'INVALID_ARGUMENT', JSON.stringify([text, edits]));
    assert.match(err.message, /互不重叠/, JSON.stringify([text, edits]));
  }
  // 合法的多条：各改各的原文区间。前一条的 new 里正好带着后一条的 old，也只按原文区间替换一次。
  assert.deepEqual([
    applyAtomicEdits('alpha\nbeta\ngamma\nbeta\n', [['gamma', 'gamma alpha'], ['alpha', 'x']]),
    applyAtomicEdits('a=1\nb=2\n', [['a=1', 'a=b=2\n'], ['b=2', '']]),
    applyAtomicEdits('x.y\n', [['x', 'y'], ['y', 'x']]),
    applyAtomicEdits('a_b_c\n', [['a_b', 'P'], ['_c', 'Q']]),
    applyAtomicEdits('abcdef', [['ab', 'X'], ['cd', 'Y'], ['ef', 'Z']]),
  ], ['x\nbeta\ngamma alpha\nbeta\n', 'a=b=2\n\n\n', 'y.x\n', 'PQ\n', 'XYZ']);
  // 落盘入口：区间重叠或重复的补丁整批拒绝，原文件字节与内容 100% 不变。
  const root = scratch(t);
  const before = Buffer.from('x beta=2\n');
  fs.writeFileSync(path.join(root, 'note.txt'), before);
  for (const edits of [[['beta=2', 'my_beta=2'], ['beta=2', '']], [['beta=2', 'my_beta=2'], ['beta', '']]]) {
    assert.equal((await refusalAsync(() => applyEditsToFile('note.txt', edits, { sandboxRoot: root }))).code, 'INVALID_ARGUMENT');
  }
  const after = fs.readFileSync(path.join(root, 'note.txt'));
  assert.deepEqual([after.length, after.toString('utf8'), after.equals(before)], [before.length, before.toString('utf8'), true], '区间重叠的补丁不许动文件');
  assert.deepEqual(fs.readdirSync(root), ['note.txt'], '不留临时文件');
});

test('必红回归：补丁数组的空洞按非法项拒绝（CoreError，不是 TypeError）；读目录转成标准 CoreError，文件不动', async (t) => {
  const withHole = (index, pair) => { const edits = []; edits[index] = pair; return edits; };
  for (const edits of [withHole(1, ['a', 'b']), Object.assign(withHole(0, ['a', 'b']), { 2: ['c', 'd'] })]) {
    const err = refusal(() => applyAtomicEdits('a\nc\n', edits));
    assert.equal(err?.name, 'CoreError', JSON.stringify(edits));
    assert.equal(err.code, 'INVALID_ARGUMENT', JSON.stringify(edits));
    assert.match(err.path, /^\/edits\/\d$/);
  }
  const root = scratch(t);
  fs.mkdirSync(path.join(root, 'dir'));
  fs.writeFileSync(path.join(root, 'dir', 'inner.txt'), 'aaa\n');
  const err = await refusalAsync(() => applyEditsToFile('dir', [['a', 'b']], { sandboxRoot: root }));
  assert.equal(err?.name, 'CoreError');
  assert.equal(err.code, 'INVALID_ARGUMENT');
  assert.equal((await refusalAsync(() => applyEditsToFile('dir', [['a', 'b']], { sandboxRoot: root }))).path, '/file');
  assert.equal(fs.readFileSync(path.join(root, 'dir', 'inner.txt'), 'utf8'), 'aaa\n');
  assert.deepEqual(fs.readdirSync(root), ['dir'], '不留临时文件');
});

test('foldCopies：连续 3 个及以上同前缀、编号递增、状态一致的节点折成 首..尾 + 计数 + 合并包围盒', async (t) => {
  const leaves = Array.from({ length: 94 }, (_, i) => ({ id: `leaf_${i}`, status: 'done', bbox: [i, 0, i + 1, 10] }));
  assert.deepEqual(foldCopies(leaves), [{ id: 'leaf_0..93', count: 94, status: 'done', bbox: [0, 0, 94, 10] }]);
  assert.deepEqual(foldCopies([{ id: 'leaf_0', status: 'done' }, { id: 'leaf_1', status: 'done' }, { id: 'root' }, { id: 'leaf_2', status: 'done' }]).map((item) => item.id), ['leaf_0', 'leaf_1', 'root', 'leaf_2']);
  assert.deepEqual(foldCopies([{ id: 'n_1', status: 'a' }, { id: 'n_3', status: 'a' }, { id: 'n_4', status: 'b' }, { id: 'n_5', status: 'c' }]).map((item) => item.id), ['n_1', 'n_3', 'n_4', 'n_5']);
  assert.deepEqual(foldCopies([{ id: 'a_0', status: 's' }, { id: 'a_1', status: 's', bbox: [0, 0, 1, 1] }, { id: 'a_2', status: 's' }]), [{ id: 'a_0..2', count: 3, status: 's' }]);
  assert.equal(refusal(() => foldCopies('x')).code, 'INVALID_ARGUMENT');
  assert.equal(refusal(() => foldCopies([{ id: 1 }])).code, 'INVALID_ARGUMENT');
  const { items, bytes } = await callOfflineTool('fold_copies', { items: leaves });
  assert.deepEqual([items.length, items[0].id, items[0].count], [1, 'leaf_0..93', 94]);
  assert.ok(bytes[1] * 20 < bytes[0], `${bytes[0]} -> ${bytes[1]} 字节`);
  t.diagnostic(`fold_copies 实测：94 个节点 JSON ${bytes[0]} 字节 -> ${bytes[1]} 字节（${(bytes[0] / bytes[1]).toFixed(1)} 倍）`);
});

test('必红回归：大段连续节点的合并包围盒不用展开传参；非法节点的报错路径是它在原数组里的下标', () => {
  const big = Array.from({ length: 200_000 }, (_, i) => ({ id: `leaf_${i}`, status: 'done', bbox: [i, -i, i + 2, i + 3] }));
  assert.deepEqual(foldCopies(big).map(({ count, bbox }) => [count, bbox]), [[200_000, [0, -199_999, 200_001, 200_002]]]);
  const err = refusal(() => foldCopies([{ id: 'a_0', status: 's' }, { id: 'a_1', status: 's' }, { id: 'a_2', status: 's' }, { id: 'a_3', status: 's' }, null]));
  assert.equal(err?.name, 'CoreError');
  assert.equal(err.code, 'INVALID_ARGUMENT');
  assert.equal(err.path, '/items/4');
  assert.equal(refusal(() => foldCopies([{ id: 'root' }, { status: 's' }])).path, '/items/1');
});

test('fitPreview：宽图等比缩到 SHOW_WIDTH=512，字节不超过 IMAGE_BYTES，超限拒收，磁盘原图不动', async (t) => {
  const root = scratch(t);
  const original = png(2048, 1024);
  fs.writeFileSync(path.join(root, 'wide.png'), original);
  const preview = await fitPreview('wide.png', { sandboxRoot: root });
  assert.equal(SHOW_WIDTH, 512);
  assert.equal(IMAGE_BYTES, 700_000);
  assert.deepEqual([preview.shown, preview.width, preview.height, preview.mimeType], [true, 512, 256, 'image/png']);
  const bytes = Buffer.from(preview.data, 'base64');
  assert.equal(readPngInfo(bytes).width, 512);
  assert.ok(bytes.length <= IMAGE_BYTES, `${bytes.length} 字节`);
  assert.deepEqual(fs.readFileSync(path.join(root, 'wide.png')), original, '原图不降质');
  const fallback = await fitPreview('wide.png', { sandboxRoot: root, maxBytes: 200_000 });
  assert.deepEqual([fallback.shown, fallback.width, Buffer.from(fallback.data, 'base64').length <= 200_000], [true, 256, true]);
  const refused = await fitPreview('wide.png', { sandboxRoot: root, maxBytes: 1000 });
  assert.deepEqual([refused.shown, refused.reason, refused.maxBytes, refused.bytes > 1000], [false, 'image-bytes-over-limit', 1000, true]);
});

// 每个输出像素盖住原图 2×2：偶数列一种颜色、奇数列一种颜色，输出就是两者按透明度加权的平均。
function stripedPng(even, odd, width = 1024, height = 512) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set((i / 4) % 2 === 0 ? even : odd, i);
  return encodePng({ width, height, data });
}

/** 缩放后解码，返回输出里出现过的全部像素（去重），用来断言「只有这一种像素」。 */
async function pixelsOf(t, image, label) {
  const root = scratch(t);
  fs.writeFileSync(path.join(root, 'in.png'), image);
  const preview = await fitPreview('in.png', { sandboxRoot: root });
  assert.deepEqual([preview.shown, preview.width, preview.height], [true, 512, 256], label);
  assert.deepEqual(fs.readFileSync(path.join(root, 'in.png')), image, `${label}：原图不降质`);
  const { data } = decodePng(Buffer.from(preview.data, 'base64'));
  assert.equal(data.length, 512 * 256 * 4, label);
  const seen = new Set();
  for (let i = 0; i < data.length; i += 4) seen.add(`${data[i]},${data[i + 1]},${data[i + 2]},${data[i + 3]}`);
  return [...seen];
}

test('必红回归：缩放后的像素值要还原（反预乘是除以累计透明度），不回绕、不出 NaN', async (t) => {
  for (const [source, expected] of [
    [[10, 20, 30, 255], '10,20,30,255'],      // 纯色不透明：修复前回绕成 246,236,226
    [[100, 150, 200, 128], '100,150,200,128'], // 半透明：颜色不被透明度改写
    [[255, 255, 255, 255], '255,255,255,255'], // 上边界不溢出
    [[1, 2, 3, 1], '1,2,3,1'],               // 透明度 1：平均值不被放大
    [[7, 8, 9, 0], '0,0,0,0'],               // 全透明：没有颜色可言，不出 NaN
  ]) {
    assert.deepEqual(await pixelsOf(t, stripedPng(source, source), `纯色 ${source}`), [expected], `纯色 ${source}：缩放后只应有这一种像素`);
  }
  assert.deepEqual(await pixelsOf(t, stripedPng([200, 0, 0, 255], [0, 0, 200, 255]), '红蓝各半'), ['100,0,100,255']);
  // 一半全透明、一半不透明：平均的是「颜色 × 透明度」，还原后颜色还是 200,40,60，只有透明度减半。
  assert.deepEqual(await pixelsOf(t, stripedPng([0, 0, 0, 0], [200, 40, 60, 255]), '透明与不透明各半'), ['200,40,60,128']);
  assert.deepEqual(await pixelsOf(t, stripedPng([100, 150, 200, 128], [0, 0, 0, 255]), '半透明与不透明各半'), ['33,50,67,192']);
});

test('fitPreview：窄图原样回传不重编码；show:false 静默不读文件；JPEG 不缩，超宽拒收；越界路径拒绝', async (t) => {
  const root = scratch(t);
  const narrow = png(300, 200);
  fs.writeFileSync(path.join(root, 'narrow.png'), narrow);
  fs.writeFileSync(path.join(root, 'sheet.jpg'), jpeg(4000, 3000));
  fs.writeFileSync(path.join(root, 'small.jpg'), jpeg(480, 320));
  fs.writeFileSync(path.join(root, 'other.gif'), Buffer.from('GIF89a not supported'));
  assert.deepEqual(await fitPreview('narrow.png', { sandboxRoot: root }), { shown: true, width: 300, height: 200, mimeType: 'image/png', data: narrow.toString('base64') });
  assert.deepEqual(await fitPreview('absent.png', { sandboxRoot: root, show: false }), { shown: false, reason: 'silent' });
  assert.equal((await fitPreview('sheet.jpg', { sandboxRoot: root })).reason, 'too-wide');
  assert.deepEqual(await fitPreview('small.jpg', { sandboxRoot: root }), { shown: true, width: 480, height: 320, mimeType: 'image/jpeg', data: jpeg(480, 320).toString('base64') });
  assert.equal((await fitPreview('other.gif', { sandboxRoot: root })).reason, 'unsupported-format');
  assert.deepEqual(await fitPreview('narrow.png', { show: false, sandboxRoot: root }), { shown: false, reason: 'silent' });
  const escaped = await refusalAsync(() => fitPreview('../narrow.png', { sandboxRoot: root }));
  assert.equal(escaped.code, 'PERMISSION_DENIED');
  assert.equal((await refusalAsync(() => fitPreview('narrow.png', {}))).code, 'PERMISSION_DENIED');
});

test('必红回归：预览先看文件类型与体积再读盘：目录与超过读取上限的文件不整块读入，合法大图照常缩放', async (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.writeFileSync(path.join(root, 'sub', 'x.txt'), 'x');
  assert.deepEqual(await fitPreview('sub', { sandboxRoot: root }), { shown: false, reason: 'not-a-regular-file' });
  const original = png(2048, 1024);
  fs.writeFileSync(path.join(root, 'wide.png'), original);
  const size = fs.statSync(path.join(root, 'wide.png')).size;
  assert.deepEqual(await fitPreview('wide.png', { sandboxRoot: root, maxFileBytes: size - 1 }), { shown: false, reason: 'file-too-large', bytes: size, maxBytes: size - 1 });
  const preview = await fitPreview('wide.png', { sandboxRoot: root, maxFileBytes: size });
  assert.deepEqual([preview.shown, preview.width, preview.height], [true, 512, 256], '刚好到上限的合法大图照常缩放');
  assert.deepEqual(fs.readFileSync(path.join(root, 'wide.png')), original, '原图不降质');
  // 默认上限也要真的生效：比 MAX_FILE_BYTES 多一个字节的稀疏文件（不占盘）在读盘前就被拒。
  assert.ok(Number.isSafeInteger(MAX_FILE_BYTES) && MAX_FILE_BYTES > 0, '要有默认读盘上限');
  const huge = path.join(root, 'huge.png');
  fs.closeSync(fs.openSync(huge, 'w'));
  fs.truncateSync(huge, MAX_FILE_BYTES + 1);
  assert.deepEqual(await fitPreview('huge.png', { sandboxRoot: root }), { shown: false, reason: 'file-too-large', bytes: MAX_FILE_BYTES + 1, maxBytes: MAX_FILE_BYTES });
});

// 改 IHDR 的一个字节并重算 CRC：造出隔行扫描、低位深这类结构合法、但内核明确不收的 PNG。
function patchIHDR(image, patch) {
  const out = Buffer.from(image);
  for (const [offset, value] of Object.entries(patch)) out[Number(offset)] = value;
  let crc = 0xffffffff;
  for (const byte of out.subarray(12, 29)) { crc ^= byte; for (let k = 0; k < 8; k += 1) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1; }
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
  return out;
}

test('必红回归：解不出的 PNG（截断、缺 IEND、CRC 错、隔行扫描、低位深）按 shown:false 拒收，不抛 PngError', async (t) => {
  const root = scratch(t);
  const valid = png(1024, 512);
  const crcBad = Buffer.from(valid);
  crcBad[60] ^= 0xff;
  const broken = {
    truncated: valid.subarray(0, 48),
    'no-iend': valid.subarray(0, valid.length - 12),
    'crc-bad': crcBad,
    adam7: patchIHDR(valid, { 28: 1 }),
    '4-bit': patchIHDR(valid, { 24: 4, 25: 0 }),
  };
  for (const [name, image] of Object.entries(broken)) {
    fs.writeFileSync(path.join(root, `${name}.png`), image);
    const preview = await fitPreview(`${name}.png`, { sandboxRoot: root });
    assert.deepEqual([preview.shown, preview.reason, typeof preview.detail], [false, 'png-undecodable', 'string'], name);
    assert.deepEqual(await callOfflineTool('preview', { file: `${name}.png` }, { sandboxRoot: root }), preview, `${name}：经工具入口也是结构化拒收`);
    assert.deepEqual(fs.readFileSync(path.join(root, `${name}.png`)), image, `${name}：原图不动`);
  }
  assert.match((await fitPreview('adam7.png', { sandboxRoot: root })).detail, /隔行扫描/);
  assert.match((await fitPreview('4-bit.png', { sandboxRoot: root })).detail, /位深/);
  assert.match((await fitPreview('truncated.png', { sandboxRoot: root })).detail, /截断/);
  // 与解码无关的错误不吞：越界路径照旧上抛 PERMISSION_DENIED。
  assert.equal((await refusalAsync(() => fitPreview('../adam7.png', { sandboxRoot: root }))).code, 'PERMISSION_DENIED');
});

test('callOfflineTool：五个离线工具统一分派，未知工具与非法参数 Fail-Closed', async (t) => {
  const root = scratch(t);
  const index = await callOfflineTool('docs', {});
  assert.ok(tokens(index) <= DOCS_TOKEN_BUDGET);
  assert.equal((await callOfflineTool('docs', { op: 'cat', id: 'I02' })).doc.id, 'I02');
  assert.equal((await callOfflineTool('docs', { q: '原子写' })).items[0].id, 'R04');
  assert.equal((await callOfflineTool('spec', { symbol: 'foldCopies' })).spec.rule, 'R10');
  fs.writeFileSync(path.join(root, 'note.md'), 'hello\n');
  assert.equal((await callOfflineTool('edits', { file: 'note.md', edits: [['hello', 'hi']] }, { sandboxRoot: root })).applied, 1);
  assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), 'hi\n');
  for (const [name, args] of [['paint-approve', {}], ['docs', null], ['docs', { op: 'get' }], ['spec', { symbol: '../x' }], ['fold_copies', { items: 'x' }], ['edits', { file: 'note.md', edits: [['hi', 'hey', 'extra']] }]]) {
    const err = await refusalAsync(() => callOfflineTool(name, args, { sandboxRoot: root }));
    assert.equal(err?.code, 'INVALID_ARGUMENT', name);
  }
});

test('防静默扫描：三条铁律在公仓的落点都成立；去掉任一处即红', () => {
  const [frustum, blender, sampling] = IRON_RULES;
  for (const site of frustum.sites) {
    const [file, fn] = site.split('#');
    const src = read(file);
    assert.deepEqual(frustumViolations(src, fn), [], site);
    assert.ok(frustumViolations(src.replace(/\.frustumCulled = false;/, ''), fn).length > 0, `${site}：去掉 frustumCulled = false 必须被扫出来`);
  }
  for (const file of blender.sites) {
    const src = read(file);
    assert.deepEqual(blenderViolations(src), [], file);
    assert.ok(blenderViolations(src.replace(/'--python-exit-code',\s*'1',\s*/g, '')).length > 0, `${file}：去掉 --python-exit-code 1 必须被扫出来`);
  }
  assert.deepEqual(blenderViolations("const a = ['-b', '--python-exit-code', '1', '-P', s]; const b = ['-b', '--python', s];"), ['L1']);
  // I03：帧数与采样数四舍五入，截断会少一个采样（29.97fps 一帧 = 1601.6 个采样）。
  for (const site of sampling.sites) assert.ok(read(site.split('#')[0]).includes(site.split('#')[1]), site);
  for (const [fps, num, den] of [['24/1', 24, 1], ['30000/1001', 30000, 1001], ['24000/1001', 24000, 1001]]) {
    for (const frames of [1, 5, 100]) {
      const expected = Math.round((frames * den * 48000) / num);
      assert.equal(frameToSampleIndex(frames, fps, 48000), expected, `${fps} × ${frames} 帧`);
      assert.equal(filmSampleCount(frames, fps, 48000), expected, `${fps} × ${frames} 帧`);
    }
  }
  assert.equal(frameToSampleIndex(1, '30000/1001', 48000), 1602);
});
