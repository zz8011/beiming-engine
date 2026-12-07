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

const dataModule = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
const dataStyle = code => `data:text/css;base64,${Buffer.from(code).toString('base64')}`;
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

/** 只扫描 JS 代码与模板插值，保留源码偏移供导入改写。 */
function jsTokens(code) {
  const tokens = [];
  const interpolations = [];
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
        interpolations.push(0);
        templateText = false;
        regexAllowed = true;
      } else k++;
      continue;
    }
    if (/\s/.test(c)) { k++; continue; }
    if (c === '/' && code[k + 1] === '/') { k += 2; while (k < code.length && !/[\r\n\u2028\u2029]/.test(code[k])) k++; continue; }
    if (c === '/' && code[k + 1] === '*') { k += 2; while (k < code.length && !(code[k] === '*' && code[k + 1] === '/')) k++; k = Math.min(code.length, k + 2); continue; }
    if (c === '"' || c === "'") {
      const start = k++;
      while (k < code.length) { if (code[k] === '\\') k += 2; else if (code[k++] === c) break; }
      push('string', code.slice(start + 1, k - 1), start, k);
      regexAllowed = false;
      continue;
    }
    if (c === '`') {
      push('template', '`', k, ++k);
      templateText = true;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) {
      const start = k++;
      while (k < code.length && /[A-Za-z0-9_$]/.test(code[k])) k++;
      const value = code.slice(start, k);
      push(/[A-Za-z_$]/.test(c) ? 'word' : 'number', value, start, k);
      regexAllowed = /^(?:return|throw|case|delete|void|typeof|new|in|of|yield|await)$/.test(value);
      continue;
    }
    if (c === '/' && regexAllowed) {
      const start = k++;
      let cls = false;
      while (k < code.length) {
        if (code[k] === '\\') { k += 2; continue; }
        if (code[k] === '[') cls = true;
        if (code[k] === ']') cls = false;
        if (code[k++] === '/' && !cls) break;
      }
      while (k < code.length && /[a-z]/i.test(code[k])) k++;
      push('regex', code.slice(start, k), start, k);
      regexAllowed = false;
      continue;
    }
    if (interpolations.length) {
      if (c === '{') interpolations[interpolations.length - 1]++;
      if (c === '}' && --interpolations[interpolations.length - 1] < 0) {
        interpolations.pop();
        templateText = true;
      }
    }
    push('punct', c, k, ++k);
    regexAllowed = !/^[)\]}]$/.test(c);
  }
  return tokens;
}

function moduleImports(code, file, dataBase = true) {
  const tokens = jsTokens(code), found = [];
  let isModule = false;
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
  for (let n = 0; n < tokens.length; n++) {
    const token = tokens[n];
    if (token.type !== 'word' || (token.value !== 'import' && token.value !== 'export')) continue;
    if (punct(n - 1, '.') || punct(n - 1, '#')) continue;
    const importing = token.value === 'import';
    if (importing && punct(n + 1, '.') && word(n + 2, 'meta')) {
      isModule = true;
      if (dataBase && ((punct(n + 3, '.') && (word(n + 4, 'url') || word(n + 4, 'resolve'))) ||
          (punct(n + 3, '[') && tokens[n + 4]?.type === 'string' && ['url', 'resolve'].includes(tokens[n + 4].value) && punct(n + 5, ']')))) {
        throw viteError(`模块使用了 import.meta.${tokens[n + 4].value}，纯 Node data-URI 离线打包无法提供相对路径基准，需要 vite 打包（${file}）`);
      }
      continue;
    }
    if (importing && punct(n + 1, '(')) {
      const arg = tokens[n + 2];
      if (arg?.type !== 'string' || (!punct(n + 3, ')') && !punct(n + 3, ','))) {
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
      found.push(arg);
      isModule = true;
      continue;
    }
    const prev = tokens[n - 1];
    if (prev && !punct(n - 1, ';') && !punct(n - 1, '{') && !punct(n - 1, '}') &&
        !/[\n\r\u2028\u2029]/.test(code.slice(prev.end, token.start))) continue;
    let index = n + 1;
    if (importing && tokens[index]?.type === 'string') {
      found.push(tokens[index]);
      isModule = true;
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
      if (/^(?:async|function|const|let|var|class|default)$/.test(tokens[index]?.value)) isModule = true;
      continue;
    }
    if (!importing) isModule = true;
    if (!word(index, 'from')) continue;
    const spec = tokens[index + 1];
    if (spec?.type !== 'string') throw importError('(缺失模块说明符)', file);
    found.push(spec);
    isModule = true;
  }
  return { imports: found, isModule };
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

async function rewriteImports(code, imports, file, context, stack) {
  for (let n = imports.length - 1; n >= 0; n--) {
    const match = imports[n], spec = match.value;
    if (spec.startsWith('data:')) continue;
    if (!isRelative(spec)) throw importError(spec, file);
    const dependency = path.resolve(path.dirname(file), spec);
    const inlined = dataModule(await inlineModule(dependency, context, stack));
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
  let css = await fs.readFile(file, 'utf8');
  const imports = [...css.matchAll(/(@import\s+(?:url\(\s*)?)(['"]?)([^'")\s]+)\2\s*\)?\s*;?/gi)];
  for (let n = imports.length - 1; n >= 0; n--) {
    const match = imports[n], spec = match[3];
    if (spec.startsWith('data:')) continue;
    if (!isRelative(spec)) throw new CliError('contract.offline', `CSS @import 必须是允许目录内的相对文件：${spec}`);
    const dependency = path.resolve(path.dirname(file), spec);
    const inlined = dataStyle(await inlineStyle(dependency, context, [...stack, key]));
    const start = match.index + match[1].length;
    css = css.slice(0, start) + JSON.stringify(inlined) + css.slice(start + match[2].length + spec.length + match[2].length);
  }
  const urls = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)];
  for (let n = urls.length - 1; n >= 0; n--) {
    const match = urls[n], spec = match[2].trim();
    if (spec.startsWith('data:')) continue;
    if (!isRelative(spec)) throw new CliError('contract.offline', `CSS url() 禁止外链、绝对路径或越界资源：${spec}`);
    const asset = localFile(path.resolve(path.dirname(file), spec), context);
    const mime = MIME[path.extname(asset).toLowerCase()];
    if (!mime) throw new CliError('contract.offline', `CSS url() 资源类型不支持：${spec}`);
    const uri = `data:${mime};base64,${await fs.readFile(asset, 'base64')}`;
    css = css.slice(0, match.index) + `url("${uri}")` + css.slice(match.index + match[0].length);
  }
  context.styles.set(key, css);
  return css;
}

async function replaceAsync(text, regexp, replacer) {
  let out = '', last = 0;
  for (const match of text.matchAll(regexp)) {
    out += text.slice(last, match.index) + await replacer(match);
    last = match.index + match[0].length;
  }
  return out + text.slice(last);
}

const SCRIPT = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;

function scriptAttributes(text) {
  const attrs = new Map();
  for (const match of text.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}

const isJsType = type => !type || type === 'module' || /^(?:text|application)\/(?:java|ecma)script(?:\s*;|$)/i.test(type);

function checkInlineScripts(html, file) {
  for (const [, text, body] of html.matchAll(SCRIPT)) {
    const attrs = scriptAttributes(text);
    if (attrs.has('src') || !body.trim() || !isJsType(attrs.get('type')?.trim().toLowerCase())) continue;
    for (const spec of moduleImports(body, file, false).imports) {
      if (!spec.value.startsWith('data:')) throw new CliError('contract.offline', `内联脚本仍依赖未打包的模块：${spec.value}`);
    }
  }
}

async function inlineWithoutVite(root, outDir, embedded) {
  const allowedRoots = [root, path.join(ROOT, 'engine'), path.join(ROOT, 'src')].map(dir => {
    try { return fsSync.realpathSync.native(dir); } catch { return null; }
  }).filter(Boolean);
  const context = { modules: new Map(), styles: new Map(), allowedRoots };
  const indexFile = path.join(root, 'index.html');
  let html = await fs.readFile(localFile(indexFile, context), 'utf8');
  html = await replaceAsync(html, /<link\b([^>]*)>/gi, async match => {
    const attrs = match[1];
    if (!/\brel\s*=\s*(["'])stylesheet\1/i.test(attrs)) return match[0];
    const href = /\bhref\s*=\s*(["'])([^"']+)\1/i.exec(attrs);
    if (!href) return match[0];
    if (!isRelative(href[2])) throw new CliError('contract.offline', `样式表必须是允许目录内的相对文件：${href[2]}`);
    const css = await inlineStyle(path.resolve(root, href[2]), context);
    return `<style>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
  });
  let needsAssets = true;
  html = await replaceAsync(html, SCRIPT, async ([tag, text, body]) => {
    const attrs = scriptAttributes(text);
    const type = attrs.get('type')?.trim().toLowerCase();
    if (type === 'importmap') return '';
    if (!isJsType(type)) return tag;
    let code;
    if (attrs.has('src')) {
      const src = attrs.get('src');
      if (type !== 'module') {
        if (src.startsWith('data:')) return tag;
        throw new CliError('contract.offline', `离线包仍依赖外部脚本文件：${src}`);
      }
      if (!isRelative(src)) throw importError(src, indexFile);
      code = await inlineModule(path.resolve(root, src), context);
    } else {
      if (!body.trim()) return tag;
      const { isModule, imports } = moduleImports(body, indexFile);
      if (type !== 'module' && !isModule) return tag;
      code = await rewriteImports(body, imports, indexFile, context, []);
      if (type && type !== 'module') return `<script${text}>${code}</script>`;
    }
    const assets = needsAssets ? `<script>window.__WX_ASSETS=${JSON.stringify(embedded).replaceAll('<', '\\u003c')};</script>` : '';
    needsAssets = false;
    return `${assets}<script type="module" src="${dataModule(code)}"></script>`;
  });
  for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    if (/@import\b(?!\s*(?:url\(\s*)?["']?data:)/i.test(style[1]) || /url\((?!\s*["']?data:)/i.test(style[1])) {
      throw new CliError('contract.offline', '<style> 内仍残留未离线化的 @import 或 url()');
    }
  }
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, 'index.html'), html);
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
        name:'offline-assets',transformIndexHtml:{order:'pre',handler:html=>html.replace(/<script type="importmap">[\s\S]*?<\/script>/,'')},
        transform(code,id){if(isFilmEntry(id,path.join(root,'main.js'))) return `window.__WX_ASSETS=${JSON.stringify(embedded).replaceAll('<','\\u003c')};\n${code}`;},
      },viteSingleFile()],build:{target:'es2022',outDir,emptyOutDir:false,modulePreload:false,assetsInlineLimit:Infinity,license:false}});
    } else {
      await inlineWithoutVite(root, outDir, embedded);
    }
    const html=await fs.readFile(path.join(outDir,'index.html'),'utf8');
    checkInlineScripts(html, path.join(root, 'index.html'));
    checkEmbedded(html, embedded);
    if (!/<meta charset="utf-8">/i.test(html.slice(0, 1024))) throw new CliError('contract.encoding', '离线 HTML 的前 1024 字节缺 UTF-8 声明');
    if(/<(?:script|link|img|video|iframe)\b[^>]*\s(?:src|href)=["'](?!data:)/i.test(html)||/<video\b|data:video\/mp4/i.test(html)) throw new CliError('contract.offline','单文件依赖检查失败');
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
