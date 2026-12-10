import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script, runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { createNamedRng } from './rng.mjs';
import { SchemaRegistry, patternRoute } from './schema.mjs';

// 全仓 pattern 审计：仓内 schema JSON 与内联字面量里的 pattern 一律走线性快路径，不进 100ms 有界 vm。
// Windows runner 抢 CPU 时 100ms 墙钟会把线性 pattern 误判成超时（card.json 的 schemaErrors 出现
// 「Script execution timed out after 100ms」），所以这里断言的是路由而不是耗时：任何新 pattern 要么写成
// 线性形式并登记进 AUDITED_LINEAR_PATTERNS，要么被本文件拦下。
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const compile = pattern => new SchemaRegistry().compile({ type: 'string', pattern });
const LINE_ENDS = ['\n', '\r', String.fromCharCode(0x2028), String.fromCharCode(0x2029)];
const hasLineEnd = value => LINE_ENDS.some(char => value.includes(char));

// 等价改写对照表：旧 lookahead 写法 → 现行线性写法。`loose` 是经裁决收紧的样本：旧写法放行、现行写法拒绝，
// 全部含行终止符（旧写法 lookahead 里的 `.` 遇行终止符就停，只扫到第一行）。其余样本与种子随机差分要求逐字等价。
const REWRITES = [
  {
    name: '相对路径（card ×3 / question / layer-ref）',
    old: '^(?!/)(?!.*(^|/)\\.\\.(/|$))[^\\\\]+$',
    now: '^(?:[^/\\\\.][^/\\\\]*|\\.[^/\\\\.][^/\\\\]*|\\.\\.[^/\\\\]+|\\.)(?:/(?:[^/\\\\.][^/\\\\]*|\\.[^/\\\\.][^/\\\\]*|\\.\\.[^/\\\\]+|\\.)?)*$',
    accept: ['a', 'a/b', 'a//b', '.', './a', '...', 'a/..b', 'a/.x/b', 'a\n'],
    reject: ['', '/a', '..', '../a', 'a/..', 'a/../b', 'a\\b', 'a/b\\c'],
    loose: ['a\nb/../c', '\n/..', '\r./..'],
    alphabet: ['a', '/', '.', '\\', '\n', '\r', ':'],
  },
  {
    name: 'film / lock 的 entry',
    old: '^(?!/)(?![\\s\\S]*(^|/)\\.\\.(/|$))[^\\\\:]+$',
    now: '^(?:[^/\\\\:.][^/\\\\:]*|\\.[^/\\\\:.][^/\\\\:]*|\\.\\.[^/\\\\:]+|\\.)(?:/(?:[^/\\\\:.][^/\\\\:]*|\\.[^/\\\\:.][^/\\\\:]*|\\.\\.[^/\\\\:]+|\\.)?)*$',
    accept: ['a', 'a/b', 'a//b', '...', 'a/..b', 'a\nb'],
    reject: ['', '/a', '..', '../a', 'a/..', 'a/../b', 'a\\b', 'a:b', 'a\n/../b'],
    alphabet: ['a', '/', '.', '\\', ':', '\n'],
  },
  {
    name: 'scene-pack 路径',
    old: '^(?!/)(?!.*(^|/)\\.\\.(/|$)).+$',
    now: '^(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)(?:/(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)?)*$',
    accept: ['a', 'a/b', 'a//b', '.', '...', 'a/..b', 'a\\b'],
    reject: ['', '/a', '..', '../a', 'a/..', 'a/../b', 'a\nb'],
    alphabet: ['a', '/', '.', '\\', '\n', '\r'],
  },
  {
    name: 'ref-pack 的 .exr 路径',
    old: '^(?!/)(?!.*(^|/)\\.\\.(/|$)).+\\.exr$',
    now: '^(?:(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)(?:/(?:[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.[^/\\n\\r\\u2028\\u2029.][^/\\n\\r\\u2028\\u2029]*|\\.\\.[^/\\n\\r\\u2028\\u2029]+|\\.)?)*/[^/\\n\\r\\u2028\\u2029]*|[^/\\n\\r\\u2028\\u2029]+)\\.exr$',
    accept: ['a.exr', 'a/b.exr', 'a//b.exr', '...exr', '..exr', 'a/...exr', 'a/..b.exr'],
    reject: ['', '.exr', '/a.exr', '../a.exr', 'a/../b.exr', 'a\nb.exr', 'a.exe', 'a.exr/'],
    alphabet: ['a', '/', '.', '\\', '\n', ':', '.exr'],
  },
  {
    name: 'scene-pack 的 .f32 路径',
    old: '^(?!.*\\\\)(?!.*:)(?!.*//)[^/]+(?:/[^/]+)*\\.f32$',
    now: '^[^/\\\\:]+(?:/[^/\\\\:]+)*\\.f32$',
    accept: ['a.f32', 'a/b/c.f32', '..a.f32', 'a/..b.f32', 'x/.y.f32', 'a..f32'],
    reject: ['', '.f32', 'a.exe', '/a.f32', 'a//b.f32', 'a\\b.f32', 'a:b.f32', 'a.f32\n'],
    loose: ['a\n\\b.f32', '\n:a.f32', '\n\\a.f32'],
    alphabet: ['a', '/', '\\', ':', '.', '\n', '.f32'],
  },
  {
    name: 'ownership 路径',
    old: '^[a-z][a-z0-9-]*(/(?!\\.{1,2}(/|$))[A-Za-z0-9._-]+)*$',
    now: '^[a-z][a-z0-9-]*(?:/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\\.[A-Za-z0-9_-][A-Za-z0-9._-]*|\\.\\.[A-Za-z0-9._-]+))*$',
    accept: ['a', 'a/b', 'a/.x', 'a/...', 'a/x_y-1.v2', 'a/B'],
    reject: ['', 'A', '0', 'a_b', 'a/', 'a//b', 'a/.', 'a/..', 'a/b/../c'],
    alphabet: ['a', 'b', '/', '.', '_', '-', 'A', '1'],
  },
  {
    name: 'comp-job 名称',
    old: '^(?!\\.\\.?$)[^/\\\\:\\u0000]*[^/\\\\:\\u0000. ]$',
    now: '^[^/\\\\:\\u0000]*[^/\\\\:\\u0000. ]$',
    accept: ['a', 'ab', '.a', '...a', 'a b'],
    reject: ['', '.', '..', 'a.', 'a ', 'a/b', 'a\\b', 'a:b', 'a\u0000'],
    alphabet: ['a', '/', '\\', ':', '.', ' ', '\u0000'],
  },
  {
    name: 'material library 名称',
    old: '^(?=[\\s\\S]*\\S)[^\\u0000]+(?![\\s\\S])',
    now: '^\\s*[^\\s\\u0000][^\\u0000]*$',
    accept: ['a', ' a', 'a ', '\ta\nb', 'a.'],
    reject: ['', ' ', '\n\t', '\u0000', 'a\u0000', 'a\u0000b'],
    alphabet: ['a', ' ', '\t', '\u0000', '\n', '.'],
  },
];

// 枚举口径：Git 跟踪的 schema 命名 JSON（`*schema*.json` 或 `*schema*/` 目录下）与非测试 JS/TS 源码里的内联字面量。
// Git 不可用即失败，不回退为目录遍历（同 beiming/kernel/guard.mjs）。
const SCHEMA_FILE = file => /(^|\/)[^/]*schema[^/]*\.json$/i.test(file) || /(^|\/)[^/]*schema[^/]*\//i.test(file);
const NOT_PRODUCT_SOURCE = /(?:^|\/)(?:tests?|cases|vendor|fixtures|node_modules|\.venv)(?:\/|$)|\.test\.[cm]?[jt]s$/;
const INLINE_TRIGGER = "pattern(Properties)?[[:space:]]*:[[:space:]]*['\"]";
const INLINE_LITERAL = /\bpattern(?:Properties)?\s*:\s*(['"])((?:\\.|(?!\1)[^\\\n])*)\1/g;

function git(args) {
  const run = spawnSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (run.error || run.status !== 0) assert.fail(`git ${args[0]} 不可用：${run.error ?? run.stderr}`);
  return run.stdout;
}

function* jsonPatterns(node) {
  if (Array.isArray(node)) {
    for (const item of node) yield* jsonPatterns(item);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'pattern' && typeof value === 'string') yield { kind: key, source: value };
    else if (key === 'patternProperties' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const source of Object.keys(value)) yield { kind: key, source };
    } else yield* jsonPatterns(value);
  }
}

function schemaJsonPatterns() {
  const hits = [];
  const files = git(['ls-files', '-z']).split('\0').filter(file => file.endsWith('.json') && SCHEMA_FILE(file));
  for (const file of files) {
    const text = readFileSync(join(repoRoot, file), 'utf8');
    if (!text.includes('"pattern')) continue;
    for (const hit of jsonPatterns(JSON.parse(text))) hits.push({ file, ...hit });
  }
  return { files, hits };
}

test('every pattern in tracked schema JSON takes the linear fast path (zero bounded VM entries)', t => {
  const { files, hits } = schemaJsonPatterns();
  assert.ok(files.length > 0, '枚举不到 schema JSON');
  assert.ok(hits.length > 0, '枚举不到 pattern');
  const bounded = hits.filter(hit => patternRoute(hit.source) !== 'linear');
  assert.deepEqual(bounded, [], `以下 pattern 仍会进 100ms vm，改成线性形式并登记进 AUDITED_LINEAR_PATTERNS：\n${bounded.map(hit => `  ${hit.file} [${hit.kind}] ${hit.source}`).join('\n')}`);
  // 真实路由复核：不只看分类器，把每条 distinct pattern 真编译一遍，断言一次都没进有界 vm。
  const calls = t.mock.method(Script.prototype, 'runInContext', () => {
    throw new Error('pattern entered the bounded VM');
  });
  for (const source of new Set(hits.map(hit => hit.source))) compile(source)('x');
  assert.equal(calls.mock.callCount(), 0);
  t.diagnostic(`schema JSON: ${files.length} files, ${hits.length} patterns, ${new Set(hits.map(hit => hit.source)).size} distinct, bounded VM entries ${calls.mock.callCount()}`);
});

test('inline pattern literals in non-test sources take the linear fast path', t => {
  const run = spawnSync('git', ['-C', repoRoot, 'grep', '-l', '-z', '-E', INLINE_TRIGGER, '--', '*.mjs', '*.js', '*.cjs', '*.ts'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (run.error || run.status > 1) assert.fail(`git grep 不可用：${run.error ?? run.stderr}`);
  const hits = [];
  for (const file of run.stdout.split('\0').filter(Boolean)) {
    if (NOT_PRODUCT_SOURCE.test(file)) continue;
    // 只求值引号字面量本身（正则保证体内没有未转义的同名引号），拿到与 JS 引擎一致的解码结果。
    for (const match of readFileSync(join(repoRoot, file), 'utf8').matchAll(INLINE_LITERAL)) hits.push({ file, source: runInNewContext(match[1] + match[2] + match[1]) });
  }
  assert.ok(hits.length > 0, '枚举不到内联 pattern 字面量');
  assert.ok(hits.some(hit => hit.source === '^[A-Za-z0-9_-]+\\.(glb|stl)$'), 'API 契约的资产文件名 pattern 应在枚举范围内');
  const bounded = hits.filter(hit => patternRoute(hit.source) !== 'linear');
  assert.deepEqual(bounded, [], `以下内联 pattern 仍会进 100ms vm：\n${bounded.map(hit => `  ${hit.file} ${hit.source}`).join('\n')}`);
  t.diagnostic(`inline literals: ${new Set(hits.map(hit => hit.file)).size} files, ${hits.length} patterns, bounded VM entries 0`);
});

test('the audit classifier still sends unaudited patterns to the bounded VM', () => {
  assert.equal(patternRoute('^(a+)+$'), 'vm');
  for (const { old } of REWRITES) assert.equal(patternRoute(old), 'vm', old);
  assert.equal(patternRoute('^#[0-9A-F]{6}$'), 'linear');
});

test('rewritten schema patterns keep the verdicts of the lookahead forms they replaced', t => {
  const inRepo = new Set(schemaJsonPatterns().hits.map(hit => hit.source));
  for (const { name, old, now, accept, reject, loose = [], alphabet } of REWRITES) {
    const before = new RegExp(old, 'u');
    const after = compile(now);
    assert.ok(!inRepo.has(old), `${name}: 旧 lookahead 写法仍在仓内`);
    assert.ok(inRepo.has(now), `${name}: 现行写法与仓内 schema 里的 pattern 不一致`);
    assert.equal(patternRoute(now), 'linear', name);
    for (const value of [...accept, ...reject]) assert.equal(after(value), before.test(value), `${name}: ${JSON.stringify(value)}`);
    for (const value of accept) assert.equal(after(value), true, `${name} 应接受 ${JSON.stringify(value)}`);
    for (const value of reject) assert.equal(after(value), false, `${name} 应拒绝 ${JSON.stringify(value)}`);
    for (const value of loose) {
      assert.equal(before.test(value), true, `${name}: 收紧样本应被旧写法放行 ${JSON.stringify(value)}`);
      assert.equal(after(value), false, `${name}: 收紧样本应被现行写法拒绝 ${JSON.stringify(value)}`);
      assert.ok(hasLineEnd(value), `${name}: 收紧只应发生在含行终止符的串上`);
    }
    // 种子随机差分：逐字等价的对照要求两边判定相同；收紧的对照要求不含行终止符的串判定相同、其余只许更严。
    const rng = createNamedRng(20261210, name);
    let compared = 0;
    for (let index = 0; index < 6000; index++) {
      const length = rng.u32() % 16;
      let value = '';
      for (let step = 0; step < length; step++) value += alphabet[rng.u32() % alphabet.length];
      const expected = before.test(value);
      const actual = after(value);
      if (!loose.length || !hasLineEnd(value)) assert.equal(actual, expected, `${name}: ${JSON.stringify(value)}`);
      else assert.ok(!actual || expected, `${name}: 改写后不得放宽 ${JSON.stringify(value)}`);
      compared++;
    }
    t.diagnostic(`${name}: ${accept.length + reject.length} boundary samples, ${compared} seeded samples, ${loose.length} tightened`);
  }
});
