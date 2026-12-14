// 把 WonderX 的网页入口及运行资源打进同一个 HTML。预算按磁盘字节（十进制 MB）核算。
import { createHash } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CliError, defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { readFilmDocumentAsync } from '../../core/foundation/film-json.mjs';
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
const isLocalAsset = spec => Boolean(spec) && !/^[\s/]|^[a-z][a-z0-9+.-]*:|\\/i.test(spec) &&
  Array.from(spec).every(c => c.charCodeAt(0) >= 32);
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

let acornParser;
function parser() {
  if (acornParser) return acornParser;
  let acorn;
  try { acorn = createRequire(import.meta.url)('acorn'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw new CliError('env.vite-missing', '离线内联需要 vite 或开发依赖 acorn，请先运行 npm ci 或安装 vite');
  }
  // 兼容旧工程的静态 assert 属性，仅在 Acorn 的导入属性文法入口识别。
  acornParser = acorn.Parser.extend(Base => class extends Base {
    parseWithClause() {
      if (!this.isContextual('assert') || this.canInsertSemicolon()) return super.parseWithClause();
      const start = this.start, end = this.end;
      this.type = acorn.tokTypes._with;
      const attributes = super.parseWithClause();
      attributes.legacyKeyword = { start, end };
      return attributes;
    }
  });
  return acornParser;
}

function constantString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
}
const propertyKey = p => (!p.computed && p.key.type === 'Identifier') ? p.key.name : constantString(p.key);
const hasProperty = (obj, keys, test) => obj?.type === 'ObjectExpression' && obj.properties.some(p =>
  p.type === 'Property' && keys.includes(propertyKey(p)) && test(p.value));

function analyzeScript(code, file, sourceType = 'module', dataBase = true) {
  const annexB = () => new CliError('contract.offline', `离线脚本禁止 HTML 注释（${file}）`);
  if (sourceType === 'script' && /<!--|^\s*-->/m.test(code)) throw annexB();
  const parse = type => parser().parse(code, { ecmaVersion: 'latest', sourceType: type, allowHashBang: true,
    onComment(_block, _text, start) {
      if (code.startsWith('<!--', start) || code.startsWith('-->', start)) throw annexB();
    },
  });
  let ast;
  try {
    try { ast = parse(sourceType); }
    catch (error) {
      if (sourceType !== 'script' || !(error instanceof SyntaxError)) throw error;
      ast = parse('module'); // 历史页面允许无 type 的内联 ESM 入口。
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CliError('contract.offline', `JavaScript 字面量或语法无效（${file}）：${error.message}`);
  }
  const imports = [];
  let staticModule = false, isModule = false;
  function visit(node, parent) {
    if (!node?.type) return;
    if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ExportDefaultDeclaration'].includes(node.type)) {
      staticModule = isModule = true;
      if (node.source) {
        const { start, end, value } = node.source;
        const legacy = node.attributes?.legacyKeyword;
        if (legacy && !dataBase) throw new CliError('contract.offline', '最终模块必须使用标准 with 导入属性');
        imports.push({ start, end, value, legacy, json: node.attributes?.some(p => propertyKey(p) === 'type' && p.value.value === 'json') });
      }
    } else if (node.type === 'ImportExpression') {
      isModule = true;
      const value = constantString(node.source);
      if (typeof value !== 'string') {
        if (!dataBase) throw new CliError('contract.offline', `离线模块的动态导入必须使用常量说明符（${file}）`);
        const prefix = node.source.operator === '+' && constantString(node.source.left);
        throw importError(prefix && isExternal(prefix) ? prefix : '(非常量表达式)', file);
      }
      const json = hasProperty(node.options, ['with', 'assert'], obj => hasProperty(obj, ['type'], v => constantString(v) === 'json'));
      imports.push({ start: node.source.start, end: node.source.end, value, json });
    } else if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      staticModule = isModule = true;
      if (dataBase && parent.type === 'MemberExpression' && parent.object === node) {
        const key = parent.computed ? constantString(parent.property) : parent.property.name;
        if (['url', 'resolve'].includes(key)) throw viteError(`纯 Node 内联无法提供 import.meta.${key} 路径基准（${file}）`);
      }
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) { for (const item of child) visit(item, node); }
      else if (child?.type) visit(child, node);
    }
  }
  visit(ast);
  if (sourceType === 'script' && ast.sourceType === 'module' && !staticModule) {
    throw new CliError('contract.offline', `经典脚本含仅模块可用的语法（${file}）`);
  }
  return { imports, staticModule, isModule };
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
  for (const inner of analyzeScript(text, file, opts.sourceType, false).imports) {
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
  let source = await fs.readFile(file, 'utf8');
  if (path.extname(file) === '.json') {
    try { JSON.parse(source); } catch { throw new CliError('contract.offline', `本地 JSON 模块格式无效（${file}）`); }
    source = `export default JSON.parse(${JSON.stringify(source)});`;
  }
  const code = await rewriteImports(source, analyzeScript(source, file).imports, file, context, [...stack, key]);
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
    if (match.legacy) code = code.slice(0, match.legacy.start) + 'with' + code.slice(match.legacy.end);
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

const MIME = { '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.woff': 'font/woff', '.woff2': 'font/woff2' };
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
    if (!isLocalAsset(value)) throw new CliError('contract.offline', `CSS ${kind} 禁止外链、绝对路径或越界资源：${value}`);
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
// 页面描述只开放离线演示使用的元素、属性以及无副作用的自定义数据/无障碍标签。
const elements = new Set(('html head meta title link style body script main header footer nav section article aside div span p ' +
  'h1 h2 h3 h4 h5 h6 a strong em b i small br hr pre code ul ol li figure figcaption canvas img picture source ' +
  'audio track button input label output table thead tbody tr td th').split(' '));
const allowedAttributes = new Set(('id class lang dir title role hidden tabindex style charset name content http-equiv ' +
  'type rel media src href srcset data poster alt width height loading decoding async defer crossorigin ' +
  'min max step value disabled checked for controls loop muted preload').split(' '));

const auditedAttributes = new Set(['src', 'href', 'data', 'poster', 'srcset', 'type', 'rel', 'style', 'http-equiv', 'content']);

function decodeAttribute(raw, name) {
  const invalid = () => new CliError('contract.offline', `属性 ${name} 含不支持的 HTML 字符引用`);
  const value = raw.replace(/&#(?:[xX]([0-9A-Fa-f]+)|(\d+));?|&([a-zA-Z][a-zA-Z0-9]*);?|&#/g,
    (reference, hex, decimal, named) => {
      if (named) {
        if (!reference.endsWith(';') || !htmlEntities.has(named)) throw invalid();
        return htmlEntities.get(named);
      }
      if (!hex && !decimal) throw invalid();
      const point = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
      if (!point || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff) || (point >= 0x80 && point <= 0x9f)) throw invalid();
      return String.fromCodePoint(point);
    });
  if (auditedAttributes.has(name) && /&[a-zA-Z#]/.test(value)) throw invalid();
  return value;
}

const htmlSpace = c => c !== undefined && /[\t\n\f\r ]/.test(c);
const rawElements = new Set(['script', 'style', 'title']);

function scanHtmlTags(html) {
  const tags = [];
  const invalid = () => new CliError('contract.offline', `HTML 标签、属性、注释或原始文本格式无效（字符 ${i}）`);
  let i = 0;
  function attributes(attrs) {
    while (i < html.length) {
      if (html[i] === '>') return ++i;
      if (htmlSpace(html[i]) || html[i] === '/') { i++; continue; }
      const start = i++;
      while (i < html.length && !htmlSpace(html[i]) && !'=/>'.includes(html[i])) i++;
      const name = html.slice(start, i).toLowerCase();
      if (attrs && !allowedAttributes.has(name) && !/^(?:data|aria)-[a-z0-9_-]+$/.test(name)) {
        throw new CliError('contract.offline', `离线 HTML 不支持属性 ${name}`);
      }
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
          if (/['"][^\s]*=/.test(value)) throw invalid();
        }
      }
      if (attrs && !attrs.has(name)) attrs.set(name, decodeAttribute(value, name));
    }
    throw invalid();
  }
  let preamble = true;
  while (i < html.length) {
    const start = html.indexOf('<', i);
    if (start < 0) break;
    const textStart = i === 0 && html[0] === '\uFEFF' ? 1 : i;
    if (preamble && /[^\t\n\f\r ]/.test(html.slice(textStart, start))) preamble = false;
    i = start + 1;
    if (html.startsWith('!--', i)) {
      i += 3;
      const end = html.indexOf('--', i);
      if (end < 0 || html[end + 2] !== '>' || html[i] === '>' || html.startsWith('->', i)) throw invalid();
      i = end + 3;
      continue;
    }
    if (html[i] === '?') throw invalid();
    if (html[i] === '!') {
      const end = html.indexOf('>', i);
      if (end < 0 || !/^!doctype[\t\n\f\r ]+html[\t\n\f\r ]*$/i.test(html.slice(i, end))) throw invalid();
      i = end + 1;
      continue;
    }
    const closing = html[i] === '/';
    if (closing) i++;
    if (i === html.length || !/[A-Za-z]/.test(html[i])) {
      if (closing) throw invalid();
      preamble = false;
      continue;
    }
    const from = i++;
    while (i < html.length && !htmlSpace(html[i]) && !'/>'.includes(html[i])) i++;
    const name = html.slice(from, i).toLowerCase(), attrStart = i;
    if (!elements.has(name)) throw new CliError('contract.offline', `离线 HTML 不支持标签 <${name}>`);
    const attrs = new Map();
    const tagEnd = attributes(closing ? null : attrs);
    if (closing) { preamble = false; continue; }
    let bodyEnd = tagEnd;
    if (rawElements.has(name)) {
      if (html[tagEnd - 2] === '/') throw invalid();
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, 'ig');
      close.lastIndex = i;
      const match = close.exec(html);
      if (match) {
        bodyEnd = match.index;
        i = close.lastIndex;
        attributes(null);
      } else throw invalid();
      if (name === 'script' && html.slice(tagEnd, bodyEnd).includes('<!--')) throw invalid();
    }
    tags.push({ name, start, preamble, end: i, tagEnd, bodyStart: tagEnd, bodyEnd, rawAttrs: html.slice(attrStart, tagEnd - 1), attrs });
    if (!['html', 'head', 'title'].includes(name) && !(name === 'meta' && attrs.has('name') && !attrs.has('http-equiv') && !attrs.has('charset'))) preamble = false;
  }
  return tags;
}

const isJsType = type => !type || type === 'module' || JS_MIME.test(type.split(';', 1)[0].trim());

function auditStyleUri(uri, file) {
  const { mime, text } = decodeDataBody(uri, file);
  if (mime !== 'text/css') throw new CliError('contract.offline', '离线样式表必须使用 text/css');
  auditCssOffline(text, file);
}

function* cssReferences(css, file) {
  const invalid = () => new CliError('contract.offline', `CSS 含未离线化的资源或无法解析的地址（${file}）`);
  // 在标识符和字符串各自的边界内解码。转义产生的引号、括号属于值本身。
  const escape = /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|\r\n|[\n\r\f]|([\s\S]))/iy;
  let i = 0;
  function escaped() {
    escape.lastIndex = i;
    const match = escape.exec(css);
    if (!match) throw invalid();
    i = escape.lastIndex;
    if (!match[1]) return match[2] ?? '';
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
    else auditResource(value);
  }
}

// 浏览器会去掉 URL 中的换行与制表符。按实际解析的 MIME 核对被动资源。
function auditResource(uri) {
  const mime = /^data:([^;,]*)(?:;[^,]*)?,/i.exec(uri.replace(/[\t\n\r]/g, ''))?.[1].trim().toLowerCase();
  if (!isData(uri) || !/^(?:|text\/(?:plain|vtt)|image\/(?:png|jpeg|gif|webp|avif|x-icon)|font\/(?:woff2?|ttf|otf)|audio\/(?:ogg|wav|mpeg|mp4|webm))$/.test(mime)) {
    throw new CliError('contract.offline', '资源必须使用离线支持的 data: MIME');
  }
}

function auditSrcset(value) {
  let i = 0;
  while (i < value.length) {
    if (htmlSpace(value[i]) || value[i] === ',') { i++; continue; }
    const start = i;
    while (i < value.length && !htmlSpace(value[i])) i++;
    const url = value.slice(start, i);
    auditResource(url);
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

async function auditHtmlOffline(html, file, tags) {
  if (/data:video\/mp4/i.test(html)) throw new CliError('contract.offline', '离线包包含 MP4 视频');
  for (const { name, attrs, bodyStart, bodyEnd } of tags) {
    if (attrs.has('style')) auditCssOffline(attrs.get('style'), file);
    if (attrs.has('srcset')) auditSrcset(attrs.get('srcset'));
    for (const key of ['src', 'href', 'data', 'poster']) {
      if (!attrs.has(key)) continue;
      const uri = attrs.get(key);
      if (name === 'a' && key === 'href' && uri.startsWith('#')) continue;
      if (name === 'script' && key === 'src' && isJsType(attrs.get('type')?.trim().toLowerCase())) continue;
      if (name === 'link' && key === 'href' && /(?:^|\s)stylesheet(?:\s|$)/i.test(attrs.get('rel'))) auditStyleUri(uri, file);
      else auditResource(uri);
    }
    if (name === 'style') auditCssOffline(html.slice(bodyStart, bodyEnd), file);
    if (name !== 'script') continue;
    const body = html.slice(bodyStart, bodyEnd);
    const type = attrs.get('type')?.trim().toLowerCase();
    const js = isJsType(type);
    if (!js && !['text/plain', 'application/json', 'application/ld+json'].includes(type)) {
      throw new CliError('contract.offline', `离线 HTML 不支持脚本类型 ${type}`);
    }
    const sourceType = type === 'module' ? 'module' : 'script';
    if (attrs.has('src')) {
      const src = attrs.get('src');
      if (!isData(src)) throw new CliError('contract.offline', `离线包仍依赖外部脚本文件：${src}`);
      if (js) await auditDataModule(src, file, { sourceType });
      continue;
    }
    if (!body.trim() || !js) continue;
    for (const spec of analyzeScript(body, file, sourceType, false).imports) {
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
    if (!isLocalAsset(href)) throw new CliError('contract.offline', `样式表必须是允许目录内的相对文件：${href}`);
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
      if (type !== 'module' || !isLocalAsset(src)) {
        throw new CliError('contract.offline', `离线包仍依赖外部脚本文件：${src}`);
      }
      // 文件型入口同样走 moduleUri：与被 import 的同一路径共用 canonicalEntryPath 生成的 #m= 片段，
      // 否则 src 入口无 key、与依赖的 data: URI 不同，同一个模块会被浏览器初始化两次。
      uri = await moduleUri(path.resolve(root, src), context);
    } else {
      if (!body.trim()) return tag;
      const { isModule, staticModule, imports } = analyzeScript(body, indexFile, type === 'module' ? 'module' : 'script');
      if (type !== 'module' && !isModule) return tag;
      code = await rewriteImports(body, imports, indexFile, context, []);
      // 经典脚本（无 type="module"）只含动态 import() 时保持经典语义：只把说明符换成 data: URI，不改 type。
      if (type !== 'module' && !staticModule) {
        return `${takeAssets()}<script${text}>${code}</script>`;
      }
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

const offlinePolicy = "default-src 'none'; script-src data: 'unsafe-inline'; style-src data: 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src data:; worker-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";
const policyMeta = `<meta http-equiv="Content-Security-Policy" content="${offlinePolicy}">`;

const isRefreshMeta = tag => tag.name === 'meta' && tag.attrs.get('http-equiv')?.trim().toLowerCase() === 'refresh';

/**
 * 删除中间标签会把两侧字节拼成新标签（例如 `<<meta …>script src="https://…">` 变成一个外链 <script>），
 * 所以改写后的文档必须重新完整核对；这里只做「残余 refresh 归零」这一项，让它先于 charset 判定，
 * 拼接出来的 refresh 无论 url 是外链还是 data: 一律按离线契约拒收，而不是误报成编码错误。
 */
function assertNoResidualRefresh(tags) {
  if (tags.some(isRefreshMeta)) throw new CliError('contract.offline', '离线包禁止 meta refresh 跳转（含拼接产生的新标签）');
}

function secureDocument(html, tags) {
  function charsetEnd(document, tokens) {
    const charset = tokens.find(t => t.name === 'meta' && t.attrs.get('charset')?.toLowerCase() === 'utf-8');
    if (!charset?.preamble || Buffer.byteLength(document.slice(0, charset.tagEnd)) > 1024) {
      throw new CliError('contract.encoding', '离线 HTML 开头的 head 中须有完整的 UTF-8 声明（前 1024 字节）');
    }
    return charset.tagEnd;
  }
  let removedRefresh = false;
  for (const tag of tags.toReversed()) {
    if (!isRefreshMeta(tag)) continue;
    if (tag.attrs.has('charset')) throw new CliError('contract.offline', '禁止将 meta charset 与 http-equiv=refresh 合并');
    const value = tag.attrs.get('content')?.trim() ?? '';
    if (/^\d*(?:\.\d+)?$/.test(value)) continue;
    // 兼容旧页面的纯文本 data: 占位符，删除整个跳转指令，终包不导航。
    const target = /^\d+\s*;\s*url\s*=\s*(data:[\s\S]*)$/i.exec(value)?.[1];
    if (!target || decodeDataBody(target, 'meta refresh').mime !== 'text/plain') throw new CliError('contract.offline', '离线包禁止 meta refresh 跳转');
    html = html.slice(0, tag.start) + html.slice(tag.end);
    removedRefresh = true;
  }
  const end = charsetEnd(html, removedRefresh ? assertNoResidualRefreshThen(html) : tags);
  const finalHtml = html.startsWith(policyMeta, end) ? html : html.slice(0, end) + policyMeta + html.slice(end);
  const finalTags = scanHtmlTags(finalHtml);
  const finalEnd = charsetEnd(finalHtml, finalTags);
  if (!finalTags.some(tag => tag.start === finalEnd && tag.name === 'meta' &&
      tag.attrs.get('http-equiv') === 'Content-Security-Policy' && tag.attrs.get('content') === offlinePolicy)) {
    throw new CliError('contract.offline', '离线 HTML 缺少紧随 UTF-8 声明的内容安全策略');
  }
  return finalHtml;
}

/** 改写后的文档先重新扫一遍标签，残余 refresh 归零后才允许继续做编码与策略判定。 */
function assertNoResidualRefreshThen(html) {
  const rewritten = scanHtmlTags(html);
  assertNoResidualRefresh(rewritten);
  return rewritten;
}

/**
 * 终极不可变审计：finalHtml 落盘前唯一的一次完整核对，通过后不再改动任何字节。
 * 覆盖拼接产生的新 <script>/<link>/<img>/<style>/<a>、data:video/mp4 禁令与残余 refresh。
 */
async function auditFinalDocument(html, tags, file) {
  assertNoResidualRefresh(tags);
  const charset = tags.find(t => t.name === 'meta' && t.attrs.get('charset')?.toLowerCase() === 'utf-8' &&
    Buffer.byteLength(html.slice(0, t.tagEnd)) <= 1024);
  if (!charset?.preamble) {
    throw new CliError('contract.encoding', '离线 HTML 开头的 head 中须有完整的 UTF-8 声明（前 1024 字节）');
  }
  if (!tags.some(t => t.name === 'meta' && t.attrs.get('http-equiv')?.trim().toLowerCase() === 'content-security-policy' &&
      t.attrs.get('content') === offlinePolicy)) {
    throw new CliError('contract.offline', '离线 HTML 缺少内容安全策略');
  }
  await auditHtmlOffline(html, file, tags);
}

const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;

// three 三方精确一致校验（fail-closed）：installRoot 下根 package.json 的精确 pin、package-lock.json 的锁条目、
// 与 node_modules/three/package.json 的实际安装版本三者必须一致；任一缺失、带范围符（^/~）或不一致都抛 contract.assets。
// 通过后从同一安装根读 LICENSE，并按实际版本动态命名许可文件。
export async function resolveThreeLicense(installRoot, json) {
  const readJson = async (file, what) => {
    try { return await json(file); }
    catch (error) { throw new CliError('contract.assets', `读不到 ${what}（${file}）：${String(error?.message ?? error)}`); }
  };
  const installed = await readJson(path.join(installRoot, 'node_modules/three/package.json'), '实际安装的 three');
  const rootPkg = await readJson(path.join(installRoot, 'package.json'), '根 package.json');
  const rootLock = await readJson(path.join(installRoot, 'package-lock.json'), 'package-lock.json');
  const pin = rootPkg?.dependencies?.three;
  const locked = rootLock?.packages?.['node_modules/three']?.version;
  const version = installed?.version;
  if (typeof pin !== 'string' || !EXACT_SEMVER.test(pin)) {
    throw new CliError('contract.assets', `根 package.json 的 dependencies.three 必须是精确 SemVer（禁止 ^/~），当前 ${JSON.stringify(pin ?? '缺失')}`);
  }
  if (pin !== locked) {
    throw new CliError('contract.assets', `three 版本 pin 与 package-lock.json 不一致：package.json=${pin}，package-lock.json=${JSON.stringify(locked ?? '缺失')}`);
  }
  if (locked !== version) {
    throw new CliError('contract.assets', `three 安装版本与 package-lock.json 不一致：node_modules=${JSON.stringify(version ?? '缺失')}，package-lock.json=${locked}`);
  }
  let text;
  try { text = await fs.readFile(path.join(installRoot, 'node_modules/three/LICENSE'), 'utf8'); }
  catch (error) { throw new CliError('contract.assets', `读不到 three 许可文件（${path.join(installRoot, 'node_modules/three/LICENSE')}）：${String(error?.message ?? error)}`); }
  return { name: `three-${version}-LICENSE`, text };
}

async function pack(root) {
  // 字幕改了、旧子集缺字时打包会成功、演示却在启动时报缺字：先用字体子集同一套核对拦下
  const stale=checkExisting(path.join(root,'fonts'),plan(loadLock(),readFilm(root).fam));
  if (stale.length) throw new CliError('contract.font',`字体子集过期：${stale.join('；')}`,`先跑 beiming fonts subset ${path.relative(process.cwd(),root)||'.'}`);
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
    embedded.licenses.push(await resolveThreeLicense(ROOT, json));
    for(const lic of cfg.extraLicenses??[]) {
      const spec=typeof lic==='string'?{path:lic}:lic;
      const abs=spec.path.startsWith('repo:')?path.resolve(spec.path.slice(5)):path.join(root,spec.path);
      const data=await fs.readFile(abs);
      const name=spec.name||path.basename(abs);
      verifyAssetIntegrity(data,spec.sha256?{sha256:spec.sha256}:null,name);
      embedded.licenses.push({name,text:data.toString('utf8')});
    }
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
    const candidate = path.join(outDir, 'index.html');
    const output = await fs.readFile(candidate, 'utf8');
    const tags = scanHtmlTags(output);
    await auditHtmlOffline(output, path.join(root, 'index.html'), tags);
    // 全部改写在此结束：finalHtml 之后不再有任何字节改动，落盘内容与终极审计的字节逐字节一致。
    const html = secureDocument(output, tags);
    const finalTags = scanHtmlTags(html);
    await auditFinalDocument(html, finalTags, path.join(root, 'index.html'));
    await fs.writeFile(candidate, html);
    checkEmbedded(html, embedded);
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
