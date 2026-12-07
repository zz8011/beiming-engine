// 把 WonderX 的网页入口及运行资源打进同一个 HTML。预算按磁盘字节（十进制 MB）核算。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CliError, defineCommand, isMain, runCli } from '../lib/cli.mjs';
import { readFilmDocumentAsync } from '../lib/film-json.mjs';
import { loadLock } from '../fonts/lock.mjs';
import { checkExisting, plan, readFilm } from '../fonts/subset.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * vite 与 vite-plugin-singlefile 不再是仓库依赖：装了仍优先走 Vite；
 * 没装 vite 时用下面的纯 Node 内联器处理不含裸包导入的页面。
 */
function viteError(detail) {
  return new CliError('env.vite-missing', detail,
    { hint: '含裸包导入的单文件离线打包需要 Vite：另开一个目录运行 npm i --no-save vite@8.4.0 vite-plugin-singlefile@2.3.4，再把 BEIMING_VITE_DIR 指到该目录后重试' });
}
export async function loadVite() {
  const viteDir = process.env.BEIMING_VITE_DIR;
  const load = async (name) => {
    if (!viteDir) return import(name);
    const require = createRequire(path.join(path.resolve(viteDir), 'package.json'));
    return import(pathToFileURL(require.resolve(name)).href);
  };
  let vite;
  try { vite = await load('vite'); } catch (e) {
    if ((e?.code === 'ERR_MODULE_NOT_FOUND' || e?.code === 'MODULE_NOT_FOUND') && /(?:Cannot find package|Cannot find module) '?vite'?/.test(String(e?.message))) return null;
    throw viteError(`加载不了 vite（${String(e?.message ?? e).split('\n')[0]}）`);
  }
  try {
    const { viteSingleFile } = await load('vite-plugin-singlefile');
    return { build: vite.build, viteSingleFile };
  } catch (e) {
    throw viteError(`加载不了 vite-plugin-singlefile（${String(e?.message ?? e).split('\n')[0]}）`);
  }
}

// 同内容但不同路径的本地 ESM 若共用同一个 data: URI，浏览器与 Node 会把它们当成同一个模块实例（共享顶层状态）。
// 给内联模块附上源路径短哈希片段（#m=…），让每个本地文件各自成为独立实例。
const moduleTag = (key) => `#m=${createHash('sha256').update(String(key)).digest('hex').slice(0, 12)}`;
const dataModule = (code, key) => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}${key ? moduleTag(key) : ''}`;
const dataStyle = code => `data:text/css;base64,${Buffer.from(code).toString('base64')}`;
const isData = spec => /^data:/i.test(spec);
const isRelative = spec => spec.startsWith('./') || spec.startsWith('../');
const isExternal = spec => /^(?:https?:)?\/\//i.test(spec);
const inside = (file, root) => {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
function localFile(file, context) {
  let real;
  try { real = fsSync.realpathSync.native(file); }
  catch { throw new CliError('contract.offline', `本地文件不存在、悬空符号链接或无法解析：${file}`); }
  if (!context.allowedRoots.some(root => inside(real, root))) {
    throw new CliError('contract.offline', `本地资源越过允许目录或经符号链接逃逸：${file}`);
  }
  return real;
}
function importError(spec, file) {
  if (isExternal(spec)) return new CliError('contract.offline', `离线包禁止外链导入 ${JSON.stringify(spec)}（${file}）`);
  return viteError(`零依赖内联遇到外部裸包或不可静态解析的导入 ${JSON.stringify(spec)}（${file}）`);
}

const stringEscapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };
function readLiteral(code, start) {
  const quote = code[0], template = quote === '`';
  const invalid = () => new CliError('contract.offline', `无法解析 JavaScript 字面量（字符 ${start}）`);
  let value = '', chunk = 1;
  for (let pos = chunk; pos < code.length; pos++) {
    const char = code[pos];
    if (char === quote) return value + code.slice(chunk, pos);
    if (char === '\n' || char === '\r') {
      if (!template) throw invalid();
      if (char === '\r') {
        value += code.slice(chunk, pos) + '\n';
        if (code[pos + 1] === '\n') pos++;
        chunk = pos + 1;
      }
    }
    if (char !== '\\') continue;
    value += code.slice(chunk, pos);
    const escape = code[++pos];
    if (escape === undefined || /[1-9]/.test(escape) || (escape === '0' && /\d/.test(code[pos + 1]))) throw invalid();
    if (escape === 'x' || escape === 'u') {
      const braced = escape === 'u' && code[pos + 1] === '{';
      const first = pos + (braced ? 2 : 1);
      const end = braced ? code.indexOf('}', first) : first + (escape === 'x' ? 2 : 4);
      const digits = code.slice(first, end);
      if (end < first || end > code.length || !/^[0-9a-f]+$/i.test(digits)) throw invalid();
      const point = Number.parseInt(digits, 16);
      if (point > 0x10ffff) throw invalid();
      value += String.fromCodePoint(point);
      pos = braced ? end : end - 1;
    } else if (/[\r\n\u2028\u2029]/.test(escape)) {
      if (escape === '\r' && code[pos + 1] === '\n') pos++;
    } else {
      value += stringEscapes[escape] ?? escape;
    }
    chunk = pos + 1;
  }
  throw invalid();
}

/** 只扫描 JS 代码与模板插值，保留源码偏移供导入改写。 */
function jsTokens(code) {
  const tokens = [];
  const stack = [{ kind: 'program', isBlock: true }];
  const afterStatement = prev => !prev || [';', 'else', 'do', 'try', 'finally'].includes(prev.value) ||
    prev.afterControl || prev.statementEnd || prev.label || (prev.value === '{' && stack.at(-1).isBlock);
  const member = () => ['.', '?.', '#'].includes(tokens.at(-1)?.value);
  // 函数、类和箭头函数的主体里可写语句；表达式主体结束后可接除号。
  const identifier = /[$_\p{ID_Start}][$\u{200c}\u{200d}\p{ID_Continue}]*/uy;
  const number = /(?:0[xX][\da-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?)/y;
  let templateText = false;
  let k = 0, regexAllowed = true;
  const push = (type, value, start, end) => tokens.push({ type, value, start, end });
  while (k < code.length) {
    const c = code[k];
    if (templateText) {
      if (c === '\\') { k += 2; continue; }
      if (c === '`') {
        push('template', '`', k, ++k);
        templateText = false;
        regexAllowed = false;
      } else if (code.startsWith('${', k)) {
        push('punct', '${', k, k += 2);
        stack.push({ kind: '${' });
        templateText = false;
        regexAllowed = true;
      } else k++;
      continue;
    }
    if (/\s/.test(c)) { k++; continue; }
    if (c === '/' && code[k + 1] === '/') { k += 2; while (k < code.length && !/[\r\n\u2028\u2029]/.test(code[k])) k++; continue; }
    if (c === '/' && code[k + 1] === '*') { k += 2; while (k < code.length && !(code[k] === '*' && code[k + 1] === '/')) k++; k = Math.min(code.length, k + 2); continue; }
    if (c === '"' || c === "'" || c === '`') {
      const start = k++;
      while (k < code.length && code[k] !== c) {
        if (c === '`' && code.startsWith('${', k)) break;
        if (code[k] === '\\') {
          k += code.startsWith('\\\r\n', k) ? 3 : 2;
          continue;
        }
        if (c !== '`' && /[\r\n]/.test(code[k])) break;
        k++;
      }
      if (code[k] === c) {
        const raw = code.slice(start, ++k);
        tokens.push({ type: c === '`' ? 'constant-template' : 'string', raw, start, end: k });
        regexAllowed = false;
      } else if (c === '`' && code.startsWith('${', k)) {
        push('template', '`', start, start + 1);
        templateText = true;
      } else {
        throw new CliError('contract.offline', `无法解析 JavaScript 字面量（字符 ${start}）`);
      }
      continue;
    }
    identifier.lastIndex = number.lastIndex = k;
    if (number.test(code)) {
      push('number', code.slice(k, number.lastIndex), k, k = number.lastIndex);
      regexAllowed = false;
      continue;
    }
    if (identifier.test(code)) {
      const start = k;
      const value = code.slice(k, k = identifier.lastIndex);
      const prev = tokens.at(-1), property = member();
      push('word', value, start, k);
      if (!property && (value === 'function' || value === 'class')) {
        const before = prev?.value === 'async' ? tokens.at(-3) : prev;
        const declaration = afterStatement(before) || ['export', 'default'].includes(before?.value);
        tokens.at(-1).declaration = declaration;
        if (value === 'class') stack.at(-1).classDeclaration = declaration;
      }
      regexAllowed = !property && /^(?:else|do|return|throw|case|delete|void|typeof|new|in|instanceof|of|yield|await)$/.test(value);
      continue;
    }
    if (c === '/' && regexAllowed) {
      const start = k++;
      let cls = false, closed = false;
      while (k < code.length && !/[\r\n\p{Zl}\p{Zp}]/u.test(code[k])) {
        if (code[k] === '\\') { k += 2; continue; }
        if (code[k] === '[') cls = true;
        if (code[k] === ']') cls = false;
        if (code[k++] === '/' && !cls) { closed = true; break; }
      }
      if (!closed) throw new CliError('contract.offline', `无法解析 JavaScript 正则（字符 ${start}）`);
      while (k < code.length && /[a-z]/i.test(code[k])) k++;
      push('regex', code.slice(start, k), start, k);
      regexAllowed = false;
      continue;
    }
    // 词法相邻的 ++ / -- 之后的 / 一定是除号，不是正则字面量的开头。
    // 若仍按正则扫，`x++ / 2; import "https://…"` 里的 import 会被整段吞进正则，外链导入就此漏检。
    if ((c === '+' || c === '-') && code[k + 1] === c) {
      push('punct', c + c, k, k += 2);
      regexAllowed = false;
      continue;
    }
    const prev = tokens.at(-1), parent = stack.at(-1);
    const op = ['=>', '??', '?.'].includes(code.slice(k, k + 2)) ? code.slice(k, k + 2) : c;
    const token = { type: 'punct', value: op, start: k, end: k + op.length };
    regexAllowed = true;
    if (op === '(') {
      const before = tokens.at(-2);
      const afterControl = /^(?:if|while|for|with|switch|catch)$/.test(prev?.value) && !['.', '?.', '#'].includes(before?.value);
      let index = tokens.length - 1;
      if (prev?.type === 'word' && prev.value !== 'function') index--;
      if (tokens[index]?.value === '*') index--;
      stack.push({ kind: '(', afterControl, declaration: tokens[index]?.value === 'function' ? tokens[index].declaration : undefined });
    } else if (op === ')') {
      if (parent?.kind === '(') stack.pop();
      token.afterControl = parent?.afterControl;
      token.declaration = parent?.declaration;
      regexAllowed = !!token.afterControl;
    } else if (op === '{') {
      const classBody = parent.classDeclaration !== undefined;
      const isBlock = classBody || prev?.value === ')' || prev?.value === '=>' || afterStatement(prev) || prev?.value === 'catch';
      const statementEnd = classBody ? parent.classDeclaration : isBlock && prev?.value !== '=>' && prev?.declaration !== false;
      stack.push({ kind: '{', isBlock, statementEnd });
      parent.classDeclaration = undefined;
    } else if (op === '}') {
      if (parent?.kind === '${') templateText = true;
      if (templateText || parent?.kind === '{') stack.pop();
      token.statementEnd = parent?.statementEnd;
      regexAllowed = !!token.statementEnd;
    } else if (op === '[') {
      stack.push({ kind: '[' });
    } else if (op === ']') {
      if (parent?.kind === '[') stack.pop();
      regexAllowed = false;
    } else if (op === '?') {
      parent.ternaries = (parent.ternaries ?? 0) + 1;
    } else if (op === ':') {
      token.label = !parent.ternaries && parent.isBlock;
      if (parent.ternaries) parent.ternaries--;
      if (prev?.value === 'class') parent.classDeclaration = undefined;
    }
    tokens.push(token);
    k = token.end;
  }
  return tokens;
}

const decodeJsToken = token => readLiteral(token.raw, token.start);
function propKey(token) {
  if (token?.type === 'word') return token.value;
  if (token?.type === 'string') return decodeJsToken(token);
}

function moduleImports(code, file, dataBase = true) {
  const tokens = jsTokens(code), found = [];
  let isModule = false;
  let staticModule = false;
  const punct = (index, value) => tokens[index]?.type === 'punct' && tokens[index].value === value;
  const word = (index, value) => tokens[index]?.type === 'word' && tokens[index].value === value;
  const afterGroup = (index, open, close) => {
    let depth = 0;
    for (; index < tokens.length; index++) {
      if (punct(index, open)) depth++;
      if (punct(index, close) && --depth === 0) return index + 1;
    }
    return tokens.length;
  };
  // import attributes：`with { type: 'json' }` / `assert { type: 'json' }`，
  // 以及动态 import 的第二参数 `{ with: { type: 'json' } }`。
  const typeIsJson = (from, end) => {
    for (let m = from; m < end - 1; m++) {
      if (punct(m + 1, ':') && propKey(tokens[m]) === 'type' && tokens[m + 2]?.type === 'string' && decodeJsToken(tokens[m + 2]) === 'json') return true;
    }
    return false;
  };
  const jsonAttrAfter = (from) => {
    let cursor = from;
    if (punct(cursor, ',')) cursor++;
    if (punct(cursor, '{')) {
      const inner = cursor + 1;
      if (!punct(inner + 1, ':') || !punct(inner + 2, '{') || !['with', 'assert'].includes(propKey(tokens[inner]))) return false;
      return typeIsJson(inner + 3, afterGroup(inner + 2, '{', '}'));
    }
    if (!punct(cursor + 1, '{') || !['with', 'assert'].includes(propKey(tokens[cursor]))) return false;
    return typeIsJson(cursor + 2, afterGroup(cursor + 1, '{', '}'));
  };
  const pushSpec = (spec, after) => {
    found.push({ ...spec, value: decodeJsToken(spec), json: jsonAttrAfter(after) });
  };
  for (let n = 0; n < tokens.length; n++) {
    const token = tokens[n];
    if (token.type !== 'word' || (token.value !== 'import' && token.value !== 'export')) continue;
    if (punct(n - 1, '.') || punct(n - 1, '?.') || punct(n - 1, '#')) continue;
    const importing = token.value === 'import';
    if (importing && punct(n + 1, '.') && word(n + 2, 'meta')) {
      isModule = true;
      staticModule = true;
      const key = punct(n + 3, '[') && punct(n + 5, ']') && ['string', 'constant-template'].includes(tokens[n + 4]?.type)
        ? decodeJsToken(tokens[n + 4]) : punct(n + 3, '.') ? tokens[n + 4]?.value : undefined;
      if (dataBase && ['url', 'resolve'].includes(key)) {
        throw viteError(`模块使用了 import.meta.${key}，纯 Node data-URI 离线打包无法提供相对路径基准，需要 vite 打包（${file}）`);
      }
      continue;
    }
    if (importing && punct(n + 1, '(')) {
      const arg = tokens[n + 2];
      if (!['string', 'constant-template'].includes(arg?.type) || (!punct(n + 3, ')') && !punct(n + 3, ','))) {
        const end = afterGroup(n + 1, '(', ')');
        if (word(n - 1, 'function')) continue;
        if (punct(end, '{')) {
          const gap = code.slice(tokens[end - 1].end, tokens[end].start);
          if (!/[\r\n\u2028\u2029]/.test(gap)) continue;
          const asMethod = code.slice(0, token.start) + 'default' + code.slice(token.end);
          const syntax = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: asMethod });
          if (syntax.status === 0) continue;
        }
        throw importError('(非常量表达式)', file);
      }
      // 动态 import() 在经典脚本里同样合法，不因此把脚本判成 module。
      pushSpec(arg, n + 3);
      isModule = true;
      continue;
    }
    const prev = tokens[n - 1];
    if (prev && !punct(n - 1, ';') && !punct(n - 1, '{') && !punct(n - 1, '}') &&
        !/[\n\r\u2028\u2029]/.test(code.slice(prev.end, token.start))) continue;
    let index = n + 1;
    if (importing && tokens[index]?.type === 'string') {
      pushSpec(tokens[index], index + 1);
      isModule = true;
      staticModule = true;
      continue;
    }
    if (importing && tokens[index]?.type === 'word') {
      index++;
      if (punct(index, ',')) index++;
    }
    if (punct(index, '{')) index = afterGroup(index, '{', '}');
    else if (punct(index, '*')) {
      index++;
      if (word(index, 'as')) index += 2;
    } else if (!importing) {
      if (/^(?:async|function|const|let|var|class|default)$/.test(tokens[index]?.value)) { isModule = true; staticModule = true; }
      continue;
    }
    if (!importing) { isModule = true; staticModule = true; }
    if (!word(index, 'from')) continue;
    const spec = tokens[index + 1];
    if (spec?.type !== 'string') throw importError('(缺失模块说明符)', file);
    pushSpec(spec, index + 2);
    isModule = true;
    staticModule = true;
  }
  return { imports: found, isModule, staticModule };
}

const JS_MIME = /^(?:(?:text|application)\/(?:x-)?(?:java|ecma)script|text\/(?:javascript1\.[0-5]|jscript|livescript))$/i;
const JSON_MIME = /^application\/json$/i;
/**
 * 解出 data: URI 的 MIME 与正文：先剥离尾部 #fragment，再解析 MIME 与可选参数（;charset=utf-8、;base64）。
 * 非法百分号编码原本会以未捕获的 URIError 退 1，这里统一收成 contract.offline（退出 4）。
 */
function decodeDataBody(spec, file) {
  let url;
  try { url = new URL(spec); }
  catch { throw new CliError('contract.offline', `无法解析 data: URL（${file}）`); }
  url.hash = '';
  const serialized = url.href;
  const comma = serialized.indexOf(',');
  if (url.protocol !== 'data:' || comma < 0) throw new CliError('contract.offline', `离线包只接受带正文的 data: URI（${file}）`);
  const params = serialized.slice(5, comma).split(';').map(param => param.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '').toLowerCase());
  const mime = params.shift() ?? '';
  const base64 = params.at(-1) === 'base64';
  for (const param of params) {
    if (param !== 'base64' && param !== 'charset=utf-8') {
      throw new CliError('contract.offline', `data: URI 的参数不支持：${param}（${file}）`);
    }
  }
  let text;
  try {
    const body = decodeURIComponent(serialized.slice(comma + 1));
    text = base64 ? Buffer.from(atob(body), 'latin1').toString('utf8') : body;
  } catch {
    throw new CliError('contract.offline', `data: URI 的正文编码无效（${file}）`);
  }
  return { mime, text, serialized };
}
/**
 * data: 模块同样要做外链 / 裸包离线审计，否则 `import "data:text/javascript,import 'https://…'"` 直接绕过。
 * `json: true` 时按 JSON 模块核对（只校验 MIME 与 JSON.parse 合法性，不按 JS 模块扫导入）。
 * data: 模块内部只允许再递归导入 data:，任何其它说明符（含 ./ 与 ../ 相对路径）一律拒收。
 */
async function auditDataModule(spec, file, opts = {}) {
  const { json = false, stack = [] } = opts;
  const { mime, text, serialized } = decodeDataBody(spec, file);
  const key = createHash('sha256').update(serialized).digest('hex');
  if (stack.includes(key)) throw new CliError('contract.offline', `data: 模块循环导入（${file}）`);
  if (json) {
    if (!JSON_MIME.test(mime)) throw new CliError('contract.offline', `离线包只接受 data: 的 JSON 模块：${spec.slice(0, 80)}（${file}）`);
    try { JSON.parse(text); }
    catch { throw new CliError('contract.offline', `data: JSON 模块的正文不是合法 JSON：${spec.slice(0, 80)}（${file}）`); }
    return;
  }
  if (!JS_MIME.test(mime)) throw new CliError('contract.offline', `离线包只接受 data: 的 JavaScript 模块：${spec.slice(0, 80)}（${file}）`);
  for (const inner of moduleImports(text, file).imports) {
    if (!isData(inner.value)) {
      throw new CliError('contract.offline', `data: 模块内禁止导入非 data: 说明符 ${JSON.stringify(inner.value)}（${file}）`);
    }
    await auditDataModule(inner.value, file, { json: inner.json === true, stack: [...stack, key] });
  }
}

/** 内联本地 ESM；data 模块保留浏览器原生导入/导出与模块作用域。 */
async function inlineModule(file, context, stack = []) {
  file = localFile(file, context);
  const key = canonicalEntryPath(file);
  if (stack.includes(key)) throw viteError(`零依赖内联不支持循环 ESM 导入：${file}`);
  if (context.modules.has(key)) return context.modules.get(key);
  const source = await fs.readFile(file, 'utf8');
  const code = await rewriteImports(source, moduleImports(source, file).imports, file, context, [...stack, key]);
  context.modules.set(key, code);
  return code;
}

/** 本地 ESM 的 data: URI：附源路径短哈希片段，同内容不同路径不会合并成同一个模块实例。 */
async function moduleUri(file, context, stack) {
  const real = localFile(file, context);
  return dataModule(await inlineModule(real, context, stack), canonicalEntryPath(real));
}

async function rewriteImports(code, imports, file, context, stack) {
  for (let n = imports.length - 1; n >= 0; n--) {
    const match = imports[n], spec = match.value;
    if (isData(spec)) { await auditDataModule(spec, file, { json: match.json === true }); continue; }
    if (!isRelative(spec)) throw importError(spec, file);
    const dependency = localFile(path.resolve(path.dirname(file), spec), context);
    // `with { type: 'json' }`：按 JSON 模块内联成 data:application/json，属性原样留在源码里，
    // 否则 import(uri) 会报 ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE。
    const inlined = match.json
      ? `data:application/json;base64,${await fs.readFile(dependency, 'base64')}${moduleTag(canonicalEntryPath(dependency))}`
      : await moduleUri(dependency, context, stack);
    code = code.slice(0, match.start) + JSON.stringify(inlined) + code.slice(match.end);
  }
  return code;
}

const MIME = { '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2' };
async function inlineStyle(file, context, stack = []) {
  file = localFile(file, context);
  const key = canonicalEntryPath(file);
  if (stack.includes(key)) throw new CliError('contract.offline', `CSS @import 循环：${file}`);
  if (context.styles.has(key)) return context.styles.get(key);
  const source = await fs.readFile(file, 'utf8');
  const chunks = [];
  let last = 0;
  for (const { value, kind, start, end } of cssReferences(source, file)) {
    if (isData(value) || (kind === 'url' && value.startsWith('#'))) continue;
    if (!isRelative(value)) throw new CliError('contract.offline', `CSS ${kind} 禁止外链、绝对路径或越界资源：${value}`);
    const asset = localFile(path.resolve(path.dirname(file), value), context);
    let uri;
    if (kind === '@import') {
      uri = dataStyle(await inlineStyle(asset, context, [...stack, key]));
    } else {
      const mime = MIME[path.extname(asset).toLowerCase()];
      if (!mime) throw new CliError('contract.offline', `CSS 资源类型不支持：${value}`);
      uri = `data:${mime};base64,${await fs.readFile(asset, 'base64')}`;
    }
    chunks.push(source.slice(last, start), JSON.stringify(uri));
    last = end;
  }
  const css = chunks.join('') + source.slice(last);
  context.styles.set(key, css);
  return css;
}

const htmlEntities = new Map(Object.entries({
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'",
  semi: ';', colon: ':', comma: ',', num: '#', sol: '/', bsol: '\\', lpar: '(', rpar: ')', Tab: '\t', NewLine: '\n',
}));
const auditedAttributes = new Set(['src', 'href', 'data', 'poster', 'srcset', 'type', 'rel', 'media', 'style', 'http-equiv', 'content']);

function decodeAttribute(raw, name) {
  const invalid = () => new CliError('contract.offline', `属性 ${name} 含不支持的 HTML 字符引用`);
  const value = raw.replace(/&#(?:[xX]([0-9A-Fa-f]+)|(\d+));?|&#|&([a-zA-Z][a-zA-Z0-9]*)(;?)/g,
    (reference, hex, decimal, named, semicolon, offset) => {
      if (named) {
        if (!semicolon && (!/^(?:amp|AMP|lt|LT|gt|GT|quot|QUOT)$/.test(named) || raw[offset + reference.length] === '=')) return reference;
        if (!htmlEntities.has(named)) throw invalid();
        return htmlEntities.get(named);
      }
      if (!hex && !decimal) throw invalid();
      const point = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
      if (!point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) || (point >= 0x80 && point <= 0x9f)) throw invalid();
      return String.fromCodePoint(point);
    });
  if (name !== 'media' && /&(?:[a-zA-Z][a-zA-Z0-9]*|#[^\s&;]*);/.test(value)) throw invalid();
  return value;
}

const htmlSpace = c => c !== undefined && /[\t\n\f\r ]/.test(c);
const rawElements = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);

function scanHtmlTags(html) {
  const tags = [];
  const invalid = () => new CliError('contract.offline', `HTML 标签、注释或原始文本未闭合（字符 ${i}）`);
  let i = 0;
  function attributes(attrs) {
    while (i < html.length) {
      if (html[i] === '>') return ++i;
      if (htmlSpace(html[i]) || html[i] === '/') { i++; continue; }
      const start = i++;
      while (i < html.length && !htmlSpace(html[i]) && !'=/>'.includes(html[i])) i++;
      const name = html.slice(start, i).toLowerCase();
      while (htmlSpace(html[i])) i++;
      let value = '';
      if (html[i] === '=') {
        i++;
        while (htmlSpace(html[i])) i++;
        const quote = html[i];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, ++i);
          if (end < 0) throw invalid();
          value = html.slice(i, end);
          i = end + 1;
        } else {
          const from = i;
          while (i < html.length && !htmlSpace(html[i]) && html[i] !== '>') i++;
          value = html.slice(from, i);
        }
      }
      if (attrs && !attrs.has(name)) attrs.set(name, auditedAttributes.has(name) ? decodeAttribute(value, name) : value);
    }
    throw invalid();
  }
  while ((i = html.indexOf('<', i)) !== -1) {
    const start = i++;
    if (html.startsWith('!--', i)) {
      i += 3;
      if (html[i] === '>') { i++; continue; }
      if (html.startsWith('->', i)) { i += 2; continue; }
      const close = /--!?>/g;
      close.lastIndex = i;
      if (!close.exec(html)) throw invalid();
      i = close.lastIndex;
      continue;
    }
    if (html[i] === '!' || html[i] === '?') {
      i = html.indexOf('>', i);
      if (i < 0) throw invalid();
      i++;
      continue;
    }
    const closing = html[i] === '/';
    if (closing) i++;
    if (i === html.length || !/[A-Za-z]/.test(html[i])) continue;
    const from = i++;
    while (i < html.length && !htmlSpace(html[i]) && !'/>'.includes(html[i])) i++;
    const name = html.slice(from, i).toLowerCase(), attrStart = i;
    const attrs = new Map();
    const tagEnd = attributes(closing ? null : attrs);
    if (closing) continue;
    let bodyEnd = tagEnd;
    if (rawElements.has(name)) {
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig');
      close.lastIndex = i;
      const match = close.exec(html);
      if (match) {
        bodyEnd = match.index;
        i = close.lastIndex;
        attributes(null);
      } else {
        if (name === 'script' || name === 'style') throw invalid();
        bodyEnd = i = html.length;
      }
    }
    tags.push({ name, start, end: i, tagEnd, bodyStart: tagEnd, bodyEnd, rawAttrs: html.slice(attrStart, tagEnd - 1), attrs });
  }
  return tags;
}

const isJsType = type => !type || type === 'module' || JS_MIME.test(type.split(';', 1)[0].trim());

function auditStyleUri(uri, file) {
  const { mime, text } = decodeDataBody(uri, file);
  if (mime.toLowerCase() === 'text/css') auditCssOffline(text, file);
}

function* cssReferences(css, file) {
  const invalid = () => new CliError('contract.offline', `CSS 含未离线化的资源或无法解析的地址（${file}）`);
  // 在标识符和字符串各自的边界内解码。转义产生的引号、括号属于值本身。
  const escape = /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|\r\n|([\s\S]))/iy;
  let i = 0;
  function escaped() {
    escape.lastIndex = i;
    const match = escape.exec(css);
    if (!match) throw invalid();
    i = escape.lastIndex;
    if (!match[1]) return /[\r\n\f]/.test(match[0].slice(1)) ? '' : match[2];
    const point = parseInt(match[1], 16);
    return !point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) ? '�' : String.fromCodePoint(point);
  }
  function string() {
    const quote = css[i++];
    let value = '';
    while (i < css.length && css[i] !== quote) {
      if (/[\r\n\f]/.test(css[i])) throw invalid();
      value += css[i] === '\\' ? escaped() : css[i++];
    }
    if (css[i++] !== quote) throw invalid();
    return value;
  }
  const whitespace = () => { while (htmlSpace(css[i])) i++; };
  function url() {
    whitespace();
    const start = i;
    let value = '';
    if (css[i] === '"' || css[i] === "'") value = string();
    else while (i < css.length && css[i] !== ')' && !htmlSpace(css[i])) value += css[i] === '\\' ? escaped() : css[i++];
    const end = i;
    whitespace();
    if (css[i++] !== ')') throw invalid();
    return { start, end, value };
  }
  const functions = [];
  let importing = false;
  while (i < css.length) {
    if (htmlSpace(css[i])) { whitespace(); continue; }
    if (css.startsWith('/*', i)) {
      i = css.indexOf('*/', i + 2);
      if (i < 0) throw invalid();
      i += 2;
      continue;
    }
    const quoted = css[i] === '"' || css[i] === "'";
    const imageSet = functions.at(-1) === 'image-set';
    let target;
    if (quoted) {
      const start = i, value = string();
      if (importing || imageSet) target = { value, start, end: i };
    } else {
      const at = css[i] === '@';
      if (at) i++;
      let name = '';
      while (i < css.length && /[\w\u0080-￿\\-]/.test(css[i])) name += css[i] === '\\' ? escaped() : css[i++];
      name = name.toLowerCase();
      if (at && name === 'import' && !importing) { importing = true; continue; }
      if (css[i] === '(' && !at) {
        i++;
        if (name === 'url') target = url();
        else functions.push(name === '-webkit-image-set' ? 'image-set' : name);
      } else if (!name && !at) {
        if (css[i++] === ')') functions.pop();
      }
    }
    if (importing && !target) throw invalid();
    if (target) {
      yield { ...target, kind: importing ? '@import' : imageSet ? 'image-set' : 'url' };
      importing = false;
    }
  }
  if (importing) throw invalid();
}

function auditCssOffline(css, file) {
  for (const { kind, value } of cssReferences(css, file)) {
    if (kind === 'url' && value.startsWith('#')) continue;
    if (!isData(value)) throw new CliError('contract.offline', `CSS ${kind} 含未离线化的资源（${file}）`);
    if (kind === '@import') auditStyleUri(value, file);
  }
}

function auditSrcset(value) {
  let i = 0;
  while (i < value.length) {
    if (htmlSpace(value[i]) || value[i] === ',') { i++; continue; }
    const start = i;
    while (i < value.length && !htmlSpace(value[i])) i++;
    const url = value.slice(start, i);
    if (!isData(url)) throw new CliError('contract.offline', 'srcset 含未离线化的候选资源');
    if (url.endsWith(',')) continue;
    let parens = false;
    while (i < value.length) {
      const c = value[i++];
      if (c === ',' && !parens) break;
      if (c === '(') parens = true;
      if (c === ')') parens = false;
    }
  }
}

const resourceTags = new Set(['img', 'audio', 'source', 'iframe', 'embed', 'object', 'track', 'input', 'area', 'base']);
async function auditHtmlOffline(html, file) {
  if (/data:video\/mp4/i.test(html)) throw new CliError('contract.offline', '离线包包含 MP4 视频');
  for (const { name, attrs, bodyStart, bodyEnd } of scanHtmlTags(html)) {
    if (name === 'video') throw new CliError('contract.offline', '离线包包含视频标签');
    if (attrs.has('style')) auditCssOffline(attrs.get('style'), file);
    if (attrs.has('srcset')) auditSrcset(attrs.get('srcset'));
    if (resourceTags.has(name) || name === 'link') {
      for (const key of name === 'link' ? ['href'] : ['src', 'href', 'data', 'poster']) {
        if (!attrs.has(key)) continue;
        const url = attrs.get(key);
        if (!isData(url) || /^data:video\/mp4/i.test(url)) throw new CliError('contract.offline', `<${name}> 的 ${key} 含禁止的资源`);
        if (name === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attrs.get('rel'))) auditStyleUri(url, file);
      }
    }
    if (name === 'meta' && attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh') {
      const content = attrs.get('content') ?? '';
      const target = content.match(/^\s*[\d.]*\s*(?:[;,]\s*)?(?:url\s*=\s*)?['"]?([\s\S]*)/i)?.[1];
      if (target && !isData(target)) throw new CliError('contract.offline', 'meta refresh 含未离线化的跳转地址');
    }
    if (name === 'style') auditCssOffline(html.slice(bodyStart, bodyEnd), file);
    if (name !== 'script') continue;
    const body = html.slice(bodyStart, bodyEnd);
    const js = isJsType(attrs.get('type')?.trim().toLowerCase());
    if (attrs.has('src')) {
      const src = attrs.get('src');
      if (!isData(src)) throw new CliError('contract.offline', `离线包仍依赖外部脚本文件：${src}`);
      if (js) await auditDataModule(src, file);
      continue;
    }
    if (!body.trim() || !js) continue;
    for (const spec of moduleImports(body, file, false).imports) {
      if (isData(spec.value)) { await auditDataModule(spec.value, file, { json: spec.json === true }); continue; }
      throw new CliError('contract.offline', `内联脚本仍依赖未打包的模块：${spec.value}`);
    }
  }
}

async function inlineWithoutVite(root, outDir, embedded) {
  const allowedRoots = [root, path.join(ROOT, 'engine'), path.join(ROOT, 'src')].map(dir => {
    try { return fsSync.realpathSync.native(dir); } catch { return null; }
  }).filter(Boolean);
  const context = { modules: new Map(), styles: new Map(), allowedRoots };
  const indexFile = path.join(root, 'index.html');
  const html = await fs.readFile(localFile(indexFile, context), 'utf8');
  async function inlineLink(attrs, tag) {
    if (attrs.get('rel')?.trim().toLowerCase() !== 'stylesheet' || !attrs.has('href') || isData(attrs.get('href'))) return tag;
    const href = attrs.get('href');
    if (!isRelative(href)) throw new CliError('contract.offline', `样式表必须是允许目录内的相对文件：${href}`);
    const css = await inlineStyle(path.resolve(root, href), context);
    // media 属性原样透传，否则打印 / 小屏样式表会被无条件套用。
    const media = attrs.get('media');
    const mediaAttr = media === undefined ? '' : ` media="${media.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}"`;
    return `<style${mediaAttr}>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
  }
  let needsAssets = true;
  const takeAssets = () => {
    if (!needsAssets) return '';
    needsAssets = false;
    return `<script>window.__WX_ASSETS=${JSON.stringify(embedded).replaceAll('<', '\\u003c')};</script>`;
  };
  async function inlineScript(attrs, text, body, tag) {
    const type = attrs.get('type')?.trim().toLowerCase();
    if (type === 'importmap') return '';
    if (!isJsType(type)) return tag;
    let code, uri;
    if (attrs.has('src')) {
      const src = attrs.get('src');
      if (isData(src)) return takeAssets() + tag;
      if (type !== 'module' || !src || /^[a-zA-Z][a-zA-Z0-9+.-]*:|^[/\\]/.test(src)) {
        throw new CliError('contract.offline', `离线包仍依赖外部脚本文件：${src}`);
      }
      // 文件型入口同样走 moduleUri：与被 import 的同一路径共用 canonicalEntryPath 生成的 #m= 片段，
      // 否则 src 入口无 key、与依赖的 data: URI 不同，同一个模块会被浏览器初始化两次。
      uri = await moduleUri(path.resolve(root, src), context);
    } else {
      if (!body.trim()) return tag;
      const { isModule, staticModule, imports } = moduleImports(body, indexFile);
      if (type !== 'module' && !isModule) return tag;
      code = await rewriteImports(body, imports, indexFile, context, []);
      // 经典脚本（无 type="module"）只含动态 import() 时保持经典语义：只把说明符换成 data: URI，不改 type。
      if (type !== 'module' && !staticModule) {
        return `${takeAssets()}<script${text}>${code}</script>`;
      }
      if (type && type !== 'module') return `<script${text}>${code}</script>`;
      uri = dataModule(code);
    }
    return `${takeAssets()}<script type="module" src="${uri}"></script>`;
  }
  const chunks = [];
  let last = 0;
  for (const { name, attrs, start, end, rawAttrs, bodyStart, bodyEnd } of scanHtmlTags(html)) {
    if (name !== 'script' && name !== 'link') continue;
    const tag = html.slice(start, end);
    chunks.push(html.slice(last, start), name === 'link' ? await inlineLink(attrs, tag)
      : await inlineScript(attrs, rawAttrs, html.slice(bodyStart, bodyEnd), tag));
    last = end;
  }
  chunks.push(html.slice(last));
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'index.html'), chunks.join(''));
}
function repoRel(p) {
  const abs = path.resolve(p);
  const r = path.relative(ROOT, abs);
  if (!r) return '.';
  if (r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r)) return abs.split(path.sep).join('/');
  return r.split(path.sep).join('/');
}

// 用操作系统原生 realpath 规整入口路径，避免 Windows 8.3 短路径、目录大小写或符号链接/目录联接导致 Vite 模块 ID 失配
function canonicalEntryPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return '';
  let resolved = p;
  if (!/[?#]/.test(p)) {
    try { resolved = fsSync.realpathSync.native(p); } catch { /* 合成测试路径或不存在文件保留原串 */ }
  }
  const posix = resolved.replaceAll('\\', '/');
  return (process.platform === 'win32' || /^[A-Za-z]:\//.test(posix)) ? posix.toLowerCase() : posix;
}

export const isFilmEntry = (id, entry) => {
  const a = canonicalEntryPath(id);
  const b = canonicalEntryPath(entry);
  return Boolean(a) && a === b;
};

export function checkEmbedded(html, embedded) {
  if (!html.includes('window.__WX_ASSETS=') || !embedded.manifest.fonts.length ||
      !Object.values(embedded).filter(v => typeof v === 'string').every(uri => html.includes(uri))) {
    throw new CliError('contract.assets', '终包缺少内联资源或字体');
  }
}

export function verifyAssetIntegrity(data, expected, label) {
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (expected?.bytes != null && data.length !== expected.bytes) {
    throw new CliError('contract.assets', `${label} 字节数不符：期望 ${expected.bytes}，实测 ${data.length}`);
  }
  if (expected?.sha256 && sha256 !== expected.sha256) {
    throw new CliError('contract.assets', `${label} SHA-256 不符：期望 ${expected.sha256}，实测 ${sha256}`);
  }
  return sha256;
}

async function pack(root) {
  // 字幕改了、旧子集缺字时打包会成功、演示却在启动时报缺字：先用字体子集同一套核对拦下
  const stale=checkExisting(path.join(root,'fonts'),plan(loadLock(),readFilm(root).fam));
  if (stale.length) throw new CliError('contract.font',`字体子集过期：${stale.join('；')}`,`先跑 npm run fonts:subset -- ${path.relative(process.cwd(),root)||'.'}`);
  const finalDir=path.join(root,'out/standalone');
  // 先打到候选目录，全部检查通过才替换正式成品，失败时上一版可交付的 HTML 和报告都不动
  const outDir=path.join(root,'out/standalone.tmp');
  await fs.rm(outDir,{recursive:true,force:true});
  try {
    const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
    const manifest=await json(path.join(root,'fonts/fonts.json'));
    const styles=path.resolve('engine/style');
    const film=(await readFilmDocumentAsync(path.join(root,'film.json'))).value;
    const cfg=film.standalone??{};
    const embedded={film,manifest,styles:{},licenses:[]};
    const registry=await json(path.join(styles,'registry.json'));
    embedded.styles['registry.json']=registry;
    const styleId=embedded.film.style?.id;
    const styleVer=embedded.film.style?.version;
    const entry=styleId!=null && styleVer!=null
      ? registry.styles.find(s=>s.id===styleId && s.version===styleVer)
      : null;
    if (!entry) {
      throw new CliError('contract.style', `film.json 缺少已登记的 style（收到 ${styleId ?? '未写'}@${styleVer ?? '未写'}）`, '核对 film.json 的 style.id 与 style.version 是否登记在 engine/style/registry.json');
    }
    embedded.styles[entry.file]=await json(path.join(styles,entry.file));
    const bill=[];
    async function add(file,mime,kind='asset',key=file,expected=null) {
      const abs=path.isAbsolute(file)?file:path.join(root,file);
      const data=await fs.readFile(abs);
      if (!data.length || (mime === 'font/woff2' && data.toString('ascii',0,4) !== 'wOF2')) throw new CliError('contract.assets', `无效的 ${file}`);
      const sha256=verifyAssetIntegrity(data,expected,key);
      embedded[key]=`data:${mime};base64,${data.toString('base64')}`;
      bill.push({file:key,kind,raw:data.length,inline:Buffer.byteLength(embedded[key]),sha256});
    }
    for (const spec of embedded.film.fonts) {
      if (!manifest.fonts.some(f => f.family === spec.family && String(f.weight) === String(spec.weight))) {
        throw new CliError('contract.font', `清单缺少必需字族 ${spec.family}（${spec.weight}）`);
      }
    }
    for(const f of manifest.fonts) await add(`fonts/${f.file}`,'font/woff2','font');
    const plates=Array.isArray(cfg.plates)?cfg.plates:['plates/clouds_far.webp','plates/proscenium.webp','plates/paper.webp'];
    for(const file of plates) await add(file,'image/webp','plate');
    if (cfg.audioManifest) {
      const audioManifest=await json(path.join(root,cfg.audioManifest));
      embedded.audioManifest=audioManifest;
      const baseDir=path.dirname(path.join(root,cfg.audioManifest));
      for(const item of audioManifest.assets??[]) {
        await add(path.join(baseDir,item.file),item.mime||'audio/ogg',item.kind||'audio',item.key,{bytes:item.bytes,sha256:item.sha256});
      }
    }
    if (cfg.provenance) {
      embedded.provenance=await json(path.join(root,cfg.provenance));
    }
    for(const name of (await fs.readdir(path.join(root,'fonts'))).filter(n=>n.endsWith('.txt'))) embedded.licenses.push({name,text:await fs.readFile(path.join(root,'fonts',name),'utf8')});
    embedded.licenses.push({name:'three-0.170.0-LICENSE',text:await fs.readFile('node_modules/three/LICENSE','utf8')});
    for(const lic of cfg.extraLicenses??[]) {
      const spec=typeof lic==='string'?{path:lic}:lic;
      const abs=spec.path.startsWith('repo:')?path.resolve(spec.path.slice(5)):path.join(root,spec.path);
      const data=await fs.readFile(abs);
      const name=spec.name||path.basename(abs);
      verifyAssetIntegrity(data,spec.sha256?{sha256:spec.sha256}:null,name);
      embedded.licenses.push({name,text:data.toString('utf8')});
    }
    const three=await json('node_modules/three/package.json');
    if(three.version!=='0.170.0') throw Error(`需要 three 0.170.0，当前为 ${three.version}`);
    const vite = await loadVite();
    if (vite) {
      const { build, viteSingleFile } = vite;
      await build({root,logLevel:'silent',configFile:false,base:'./',publicDir:false,plugins:[{
        name:'offline-assets',transformIndexHtml:{order:'pre',handler(html) {
          for (const tag of scanHtmlTags(html).reverse()) {
            if (tag.name === 'script' && tag.attrs.get('type')?.trim().toLowerCase() === 'importmap') {
              html = html.slice(0, tag.start) + html.slice(tag.end);
            }
          }
          return html;
        }},
        transform(code,id){if(isFilmEntry(id,path.join(root,'main.js'))) return `window.__WX_ASSETS=${JSON.stringify(embedded).replaceAll('<','\\u003c')};\n${code}`;},
      },viteSingleFile()],build:{target:'es2022',outDir,emptyOutDir:false,modulePreload:false,assetsInlineLimit:Infinity,license:false}});
    } else {
      await inlineWithoutVite(root, outDir, embedded);
    }
    const html=await fs.readFile(path.join(outDir,'index.html'),'utf8');
    await auditHtmlOffline(html, path.join(root, 'index.html'));
    checkEmbedded(html, embedded);
    if (!/<meta charset="utf-8">/i.test(html.slice(0, 1024))) throw new CliError('contract.encoding', '离线 HTML 的前 1024 字节缺 UTF-8 声明');
    const bytes=Buffer.byteLength(html); if(bytes>5500000) throw new CliError('contract.size',`超过 5.5 MB 硬顶，文件 ${bytes} B`);
    const sha256=createHash('sha256').update(html,'utf8').digest('hex');
    const byKind={};
    for(const item of bill) {
      byKind[item.kind]??={count:0,raw:0,inline:0};
      byKind[item.kind].count++; byKind[item.kind].raw+=item.raw; byKind[item.kind].inline+=item.inline;
    }
    const inlineAssetsBytes=bill.reduce((a,b)=>a+b.inline,0);
    const licensesBytes=Buffer.byteLength(JSON.stringify(embedded.licenses));
    const summary={bytes,sha256,hardCapBytes:5500000,targetRangeBytes:[3100000,3600000],codeAndRuntimeBytes:bytes-inlineAssetsBytes-licensesBytes,licensesBytes,inlineAssetsBytes,byKind,bill};
    await fs.mkdir(finalDir,{recursive:true});
    await fs.rename(path.join(outDir,'index.html'),path.join(finalDir,'index.html'));
    await fs.writeFile(path.join(root,'out/standalone-size.json'),JSON.stringify(summary,null,2)+'\n');
    return summary;
  } finally {
    await fs.rm(outDir,{recursive:true,force:true}).catch(()=>{});
  }
}

export const command=defineCommand({
  name:'standalone:build',summary:'把 WonderX 网页、字体、底板与许可打成可离线打开的单文件 HTML',
  usage:['npm run standalone:build -- films/wonderx-m0'],
  positionals:[{name:'film',label:'<作品目录>',describe:'WonderX 作品目录'}],
  async run(ctx) {
    const filmRoot=path.resolve(ctx.args.film);
    const undo=ctx.onCleanup(()=>fs.rm(path.join(filmRoot,'out/standalone.tmp'),{recursive:true,force:true}).catch(()=>{}));
    let data;
    try { data=await pack(filmRoot); } finally { undo(); }
    const htmlPath=path.join(filmRoot,'out/standalone/index.html');
    const sizePath=path.join(filmRoot,'out/standalone-size.json');
    const sizeSha256=createHash('sha256').update(await fs.readFile(sizePath)).digest('hex');
    ctx.out(`单文件 ${data.bytes} B，资源明细在 ${ctx.args.film}/out/standalone-size.json`);
    return {
      data,
      outputs: [
        { path: repoRel(htmlPath), sha256: data.sha256, kind: 'html' },
        { path: repoRel(sizePath), sha256: sizeSha256, kind: 'report' },
      ],
    };
  },
});
if(isMain(import.meta.url)) await runCli(command);
