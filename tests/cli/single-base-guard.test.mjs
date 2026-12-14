// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 回归守卫：锁住工具与非核心桥接的 film.json 读取器（core/foundation/film-json.mjs）与工具侧 CLI 底座（core/foundation/cli.mjs）计数各为 1，
// 防止后续改动回退为散写 JSON.parse(readFile*(...film.json))、直引 node:util parseArgs 或自拼 C2 信封与入口判定。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  describeNodeParseArgsError,
  hasFlagBeforeDelimiter,
  isMain,
  parseNodeArgs,
  wantsLiteralHelp,
} from '../../core/foundation/cli.mjs';
import {
  parseFilmDocument,
  readFilmDocument,
  readFilmDocumentAsync,
  tryParseFilmDocument,
  tryReadFilmDocument,
  tryReadFilmDocumentAsync,
} from '../../core/foundation/film-json.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CODE_EXT = new Set(['.js', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'out', '__pycache__', '.venv', '.cache', 'fixtures', '__fixtures__']);

function walkSourceFiles(relDir) {
  const out = [];
  const start = path.join(ROOT, relDir);
  if (!fs.existsSync(start)) return out;
  const go = dir => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) go(path.join(dir, ent.name));
        continue;
      }
      if (!CODE_EXT.has(path.extname(ent.name))) continue;
      if (/\.(?:test|spec)\.[^.]+$/i.test(ent.name)) continue;
      out.push(path.relative(ROOT, path.join(dir, ent.name)).split(path.sep).join('/'));
    }
  };
  go(start);
  return out.sort();
}

function stripJsComments(src) {
  return src.replace(
    /("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (m, str) => str || '',
  );
}

/**
 * 扫描单个源码文件中绕过 core/foundation/film-json.mjs 的 film.json / filmEffective 散读点。
 * 覆盖：单行 JSON.parse(readFile*(...))、两步（先读文本变量再 JSON.parse / 先拼路径变量再读并解析）、
 * 本地 readJson*(...film.json) 与 await json(...film.json)。
 * 说明：repo-check 规则通过公共上下文 ctx.readJson 读取通用 JSON 缓存，不在本守卫范围内。
 */
function findDirectFilmJsonReaders(rel, source) {
  if (rel === 'core/foundation/film-json.mjs') return [];
  const code = stripJsComments(source);
  const lines = code.split(/\r?\n/);
  const hits = new Set();

  // 逐行追踪指向 film.json 的路径变量与读取出的原始文本变量（仅在其声明行之后生效，避免误伤同名形参）
  const filmPathVars = new Map();
  const rawTextVars = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pathAssign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*['"]film\.json['"]/.exec(line);
    if (pathAssign) filmPathVars.set(pathAssign[1], i + 1);

    const filmRefPattern = filmPathVars.size
      ? new RegExp(`(?:film\\.json|filmEffective|${[...filmPathVars.keys()].map(v => `\\b${v}\\b`).join('|')})`)
      : /(?:film\.json|filmEffective)/;

    // 1. 单行直接 JSON.parse(readFileSync / readFile(... film.json / filmEffective / filmPathVar))
    if (/JSON\.parse\s*\([^)]*(?:readFileSync|readFile)\s*\(/.test(line) && filmRefPattern.test(line)) {
      hits.add(`${rel}:${i + 1}`);
      continue;
    }
    // 2. 本地 readJson* 辅助直读 film.json（排除 repo-check 上下文的通用 ctx.readJson）
    if (/(?<!ctx\.)\breadJson(?:File|Safe|IfExists|Sync)?\s*\([^)]*film\.json/.test(line)) {
      hits.add(`${rel}:${i + 1}`);
      continue;
    }
    // 3. 本地 json(path.join(..., 'film.json')) 包装直读
    if (/\bawait\s+json\s*\([^)]*film\.json/.test(line)) {
      hits.add(`${rel}:${i + 1}`);
      continue;
    }
    // 4. 在 film.json 分支里直接 JSON.parse(read(...).text)
    if (/film\\\.json/.test(line)) {
      const windowText = lines.slice(i, Math.min(lines.length, i + 4)).join('\n');
      if (/JSON\.parse\s*\(\s*read\(/.test(windowText)) {
        hits.add(`${rel}:${i + 1}`);
      }
    }
    // 5. 多行两步（单行读取调用）：先 const txt = (await) readFileSync/readFile(...film.json/filmPathVar...)，再 JSON.parse(txt)
    const textAssign = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:[A-Za-z_$][\w$]*\.)?readFile(?:Sync)?\s*\(([^)]*)\)/.exec(line);
    if (textAssign && filmRefPattern.test(textAssign[2])) {
      rawTextVars.set(textAssign[1], i + 1);
      continue;
    }
    for (const [varName, declLine] of rawTextVars) {
      if (new RegExp(`JSON\\.parse\\s*\\([^)]*\\b${varName}\\b`).test(line)) {
        hits.add(`${rel}:${declLine}`);
      }
    }
  }

  // 6. 调用本身跨多行的 readFileSync(...) / readFile(...) 赋给变量后再 JSON.parse(...)
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:[A-Za-z_$][\w$]*\.)?readFile(?:Sync)?\s*\(([\s\S]{0,240}?)\)/g)) {
    const [, varName, argsText] = m;
    const declLine = code.slice(0, m.index).split(/\r?\n/).length;
    const visiblePathVars = [...filmPathVars.entries()].filter(([, ln]) => ln <= declLine).map(([v]) => v);
    const refRe = visiblePathVars.length
      ? new RegExp(`(?:film\\.json|filmEffective|${visiblePathVars.map(v => `\\b${v}\\b`).join('|')})`)
      : /(?:film\.json|filmEffective)/;
    if (!refRe.test(argsText)) continue;
    const after = code.slice(m.index + m[0].length);
    if (new RegExp(`JSON\\.parse\\s*\\([\\s\\S]{0,120}?\\b${varName}\\b`).test(after)) {
      hits.add(`${rel}:${declLine}`);
    }
  }
  return [...hits];
}

/** 仅当文件从 node:util 导入 parseArgs（命名导入或命名空间调用 util.parseArgs）时返回 true。 */
function importsNodeUtilParseArgs(source) {
  const code = stripJsComments(source);
  for (const m of code.matchAll(/\bimport\s+([^;]*?)\s+from\s+['"]node:util['"]/g)) {
    const clause = m[1];
    if (/\bparseArgs\b/.test(clause)) return true;
    const ns = /\*\s+as\s+([A-Za-z_$][\w$]*)/.exec(clause);
    if (ns && new RegExp(`\\b${ns[1]}\\.parseArgs\\b`).test(code)) return true;
  }
  return false;
}

/** 匹配任意手拼的 C2 命令信封对象字面量（含 schemaVersion: 1 及 exitCode / command / outputs / warnings，支持嵌套对象如 error: { ... }）。 */
function constructsCommandEnvelopeLiteral(source) {
  const code = stripJsComments(source);
  for (const m of code.matchAll(/\bschemaVersion\s*:\s*1\b/g)) {
    let depth = 0;
    let start = -1;
    for (let i = m.index - 1; i >= 0; i--) {
      if (code[i] === '}') depth++;
      else if (code[i] === '{') {
        if (depth === 0) { start = i; break; }
        depth--;
      }
    }
    if (start < 0) continue;
    depth = 0;
    let end = -1;
    for (let i = start; i < code.length && i - start < 2000; i++) {
      if (code[i] === '{') depth++;
      else if (code[i] === '}') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end < 0) continue;
    const block = code.slice(start, end);
    if (/\bexitCode\b/.test(block) && /\bcommand\b/.test(block) && /\boutputs\b/.test(block) && /\bwarnings\b/.test(block)) {
      return true;
    }
  }
  return false;
}

test('静态守卫：全仓工具与引擎源码中 film.json 原始读取器计数严格为 1（core/foundation/film-json.mjs）', () => {
  const files = [...walkSourceFiles('tools'), ...walkSourceFiles('engine')];
  const directReaders = [];

  for (const rel of files) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    directReaders.push(...findDirectFilmJsonReaders(rel, raw));
  }

  assert.deepEqual(
    directReaders,
    [],
    `发现绕过 core/foundation/film-json.mjs 的 film.json 散读点：\n${directReaders.join('\n')}`,
  );
  assert.ok(fs.existsSync(path.join(ROOT, 'core/foundation/film-json.mjs')));
});

test('静态守卫：tools/ 与 core/foundation/ 合起来 CLI 底座计数严格为 1（core/foundation/cli.mjs）', () => {
  const files = [...walkSourceFiles('core/foundation'), ...walkSourceFiles('tools')];

  // 1. 直接从 node:util 导入 parseArgs 的文件只能是 core/foundation/cli.mjs
  const nodeParseArgsUsers = [];
  // 2. 直接构造 C2 命令信封字面量的文件只能是 core/foundation/cli.mjs
  const rawEnvelopeBuilders = [];
  // 3. 自实现 isMain / isEntry / invokedDirectly 的文件只能是 core/foundation/cli.mjs（单文件上传的 tools/remote/agent.mjs 与独立的 tools/work-plan.mjs 除外）
  const entryDetectors = [];
  const ENTRY_ALLOWLIST = new Set(['tools/remote/agent.mjs', 'tools/work-plan.mjs']);

  for (const rel of files) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const code = stripJsComments(raw);

    if (importsNodeUtilParseArgs(raw)) {
      nodeParseArgsUsers.push(rel);
    }

    if (constructsCommandEnvelopeLiteral(raw)) {
      rawEnvelopeBuilders.push(rel);
    }

    if (
      !ENTRY_ALLOWLIST.has(rel) &&
      (/\bfunction\s+(?:isMain|isEntry)\s*\(/.test(code) ||
        /\bconst\s+(?:isMain|invokedDirectly)\s*=/.test(code) ||
        /process\.argv\[1\]\s*&&\s*path\.resolve\(process\.argv\[1\]\)\s*===\s*fileURLToPath/.test(code))
    ) {
      entryDetectors.push(rel);
    }
  }

  assert.deepEqual(nodeParseArgsUsers, ['core/foundation/cli.mjs'], 'tools/ 与 CLI 底座里只有 core/foundation/cli.mjs 允许直接导入 node:util 的 parseArgs');
  assert.deepEqual(rawEnvelopeBuilders, ['core/foundation/cli.mjs'], 'tools/ 与 CLI 底座里只有 core/foundation/cli.mjs 允许手拼 C2 信封字面量');
  assert.deepEqual(entryDetectors, ['core/foundation/cli.mjs'], 'tools/ 与 CLI 底座里只有 core/foundation/cli.mjs 允许实现 isMain 入口判定');

  // 4. 关键工具 CLI 模块全部复用 core/foundation/cli.mjs
  const mustDependOnCliBase = [
    'tools/c-runtime.mjs',
    'tools/compliance/lib/cli.mjs',
    'tools/env/lib/cli.mjs',
    'tools/eval/lib/cli.mjs',
    'tools/film/lib/args.mjs',
    'tools/film/lib/output.mjs',
    'tools/qa/cli.mjs',
    'tools/qa/lib/cli-kit.mjs',
    'tools/rtx/capture-bench.mjs',
    'tools/run-tests.mjs',
    'tools/site-qa.mjs',
    'tools/nightly/rebuild.mjs',
    'tools/repo-check/rules/qa/index.mjs',
  ];
  for (const rel of mustDependOnCliBase) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /core\/foundation\/cli\.mjs['"]/, `${rel} 必须复用 core/foundation/cli.mjs`);
  }
});

test('守卫自测：检测器覆盖单行/多行 film.json 散读、精准 node:util parseArgs 与任意命名的 C2 信封字面量且无误报', () => {
  // film.json 散读正例：单行与多行先读再解析
  assert.deepEqual(
    findDirectFilmJsonReaders('tools/x.mjs', `const doc = JSON.parse(fs.readFileSync(path.join(dir, 'film.json'), 'utf8'));`),
    ['tools/x.mjs:1'],
  );
  assert.deepEqual(
    findDirectFilmJsonReaders(
      'tools/x.mjs',
      `const p = path.join(dir, 'film.json');\nconst raw = fs.readFileSync(p, 'utf8');\nconst doc = JSON.parse(raw);`,
    ),
    ['tools/x.mjs:2'],
  );
  assert.deepEqual(
    findDirectFilmJsonReaders(
      'tools/x.mjs',
      `const raw = fs.readFileSync(\n  path.join(dir, 'film.json'),\n  'utf8',\n);\nconst doc = JSON.parse(raw);`,
    ),
    ['tools/x.mjs:1'],
  );
  // film.json 反例：经 core/foundation/film-json.mjs 读取后紧邻读取 lock.json 不误报
  assert.deepEqual(
    findDirectFilmJsonReaders(
      'tools/x.mjs',
      `const rawFilm = readFilmDocument(path.join(dir, 'film.json')).value;\nconst rawLock = JSON.parse(fs.readFileSync(path.join(dir, 'lock.json'), 'utf8'));`,
    ),
    [],
  );

  // node:util parseArgs 正反例（含共享 parseArgs 导入在前的顺序）
  assert.equal(importsNodeUtilParseArgs(`import { parseArgs } from 'node:util';`), true);
  assert.equal(importsNodeUtilParseArgs(`import * as u from 'node:util';\nu.parseArgs({ args: [] });`), true);
  assert.equal(
    importsNodeUtilParseArgs(`import { stripVTControlCharacters } from 'node:util';\nimport { parseArgs } from './lib/cli.mjs';`),
    false,
  );
  assert.equal(
    importsNodeUtilParseArgs(`import { parseArgs } from './lib/cli.mjs';\nimport { stripVTControlCharacters } from 'node:util';`),
    false,
  );

  // C2 信封字面量正反例（任意函数名、带嵌套 error 对象均能捕获，非信封对象不误报）
  assert.equal(
    constructsCommandEnvelopeLiteral(`const mk = () => ({ schemaVersion: 1, ok: false, exitCode: 2, command: 'x', error: null, outputs: [], warnings: [] });`),
    true,
  );
  assert.equal(
    constructsCommandEnvelopeLiteral(`const mk = () => ({ schemaVersion: 1, ok: false, exitCode: 2, command: 'x', error: { code: 'e', message: 'm' }, outputs: [], warnings: [] });`),
    true,
  );
  assert.equal(
    constructsCommandEnvelopeLiteral(`const usage = { schemaVersion: 1, command: 'pathtrace serve', usage: {} };`),
    false,
  );
});

test('core/foundation/film-json.mjs：宽松读取辅助保留 BOM 剥离、null 文档区分与缺失容错', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-film-json-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const validFile = path.join(dir, 'film.json');
  fs.writeFileSync(validFile, '\uFEFF{"title":"demo","output":{"fps":24}}', 'utf8');
  assert.equal(readFilmDocument(validFile, { stripBom: true }).value.title, 'demo');
  assert.equal((await readFilmDocumentAsync(validFile, { stripBom: true })).value.output.fps, 24);
  assert.equal(tryReadFilmDocument(validFile, { stripBom: true })?.value.title, 'demo');
  assert.equal((await tryReadFilmDocumentAsync(validFile, { stripBom: true }))?.value.title, 'demo');

  const nullFile = path.join(dir, 'null.json');
  fs.writeFileSync(nullFile, 'null', 'utf8');
  assert.deepEqual(tryReadFilmDocument(nullFile), { value: null, text: 'null' });
  assert.deepEqual(tryParseFilmDocument('null'), { value: null, text: 'null' });

  const brokenFile = path.join(dir, 'broken.json');
  fs.writeFileSync(brokenFile, '{bad', 'utf8');
  assert.equal(tryReadFilmDocument(brokenFile), null);
  assert.equal(await tryReadFilmDocumentAsync(brokenFile), null);
  assert.equal(tryParseFilmDocument('{bad'), null);
  assert.equal(tryReadFilmDocument(path.join(dir, 'missing.json')), null);
  assert.equal(await tryReadFilmDocumentAsync(path.join(dir, 'missing.json')), null);
  assert.throws(() => parseFilmDocument('{bad'));
});

test('core/foundation/cli.mjs：parseNodeArgs、hasFlagBeforeDelimiter 与 isMain 符号链接兼容', t => {
  const parsed = parseNodeArgs(['--flag', '--name=val', 'pos1'], {
    options: { flag: { type: 'boolean' }, name: { type: 'string' } },
    allowPositionals: true,
  });
  assert.deepEqual({ ...parsed.values }, { flag: true, name: 'val' });
  assert.deepEqual(parsed.positionals, ['pos1']);

  assert.throws(
    () => parseNodeArgs(['--nope'], { options: {} }),
    err => describeNodeParseArgsError(err)?.code === 'usage.unknown-option',
  );

  assert.equal(hasFlagBeforeDelimiter(['--json', '--', '-h'], ['-h']), false);
  assert.equal(hasFlagBeforeDelimiter(['-h', '--', '--json'], ['-h']), true);
  assert.equal(wantsLiteralHelp(['--', '-h']), true);
  assert.equal(wantsLiteralHelp(['--', '-h'], { stopAtDelimiter: true }), false);

  // isMain 在符号链接路径下依然返回 true，且不匹配其他脚本
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-ismain-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'entry.mjs');
  const other = path.join(dir, 'other.mjs');
  fs.writeFileSync(target, 'export {};\n');
  fs.writeFileSync(other, 'export {};\n');

  const prevArgv1 = process.argv[1];
  t.after(() => { process.argv[1] = prevArgv1; });

  process.argv[1] = target;
  assert.equal(isMain(pathToFileURL(target).href), true);
  assert.equal(isMain(pathToFileURL(other).href), false);

  if (process.platform !== 'win32') {
    const link = path.join(dir, 'entry-link.mjs');
    fs.symlinkSync(target, link);
    process.argv[1] = link;
    assert.equal(isMain(pathToFileURL(target).href), true);
  }
});

test('收口后的独立工具入口保持帮助、裸 -- 拒收、未知参数顺序与 C2 JSON 信封兼容', () => {
  const siteQaHelp = spawnSync(process.execPath, [path.join(ROOT, 'tools/site-qa.mjs'), '--help'], { encoding: 'utf8' });
  assert.equal(siteQaHelp.status, 0);
  assert.match(siteQaHelp.stdout, /用法：node tools\/site-qa\.mjs/);

  const siteQaBad = spawnSync(process.execPath, [path.join(ROOT, 'tools/site-qa.mjs'), '--no-such-flag'], { encoding: 'utf8' });
  assert.equal(siteQaBad.status, 2);
  assert.match(siteQaBad.stderr, /不认识的参数：--no-such-flag/);

  const qaRule = path.join(ROOT, 'tools/repo-check/rules/qa/index.mjs');
  const qaBareDash = spawnSync(process.execPath, [qaRule, '--'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(qaBareDash.status, 2);
  assert.match(qaBareDash.stderr, /未知参数 --/);

  const qaOrder = spawnSync(process.execPath, [qaRule, 'first', '--second'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(qaOrder.status, 2);
  assert.match(qaOrder.stderr, /未知参数 first --second/);

  const qaDashJson = spawnSync(process.execPath, [qaRule, '--', '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(qaDashJson.status, 2);
  assert.match(qaDashJson.stderr, /^未知参数 --\n/);

  const qaRuleJson = spawnSync(process.execPath, [qaRule, '--json'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(qaRuleJson.status, 0, qaRuleJson.stderr);
  const env = JSON.parse(qaRuleJson.stdout);
  assert.equal(env.schemaVersion, 1);
  assert.equal(env.ok, true);
  assert.equal(env.command, 'repo-check qa');
});
