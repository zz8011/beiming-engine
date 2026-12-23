// 按需单风格只读索引器（Clean-Room，MIT）：find/show/code/extract 四阶段渐进披露。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
export const STYLE_INDEX_EXIT_CODES = {
  E_EXCLUDED_THIRD_PARTY_ASSET: 'E_EXCLUDED_THIRD_PARTY_ASSET', E_EXTERNAL_VIDEO_PACK_FORBIDDEN: 'E_EXTERNAL_VIDEO_PACK_FORBIDDEN', E_NOT_FOUND: 'E_NOT_FOUND',
  E_TARGET_EXISTS: 'E_TARGET_EXISTS', E_SYMLINK_FORBIDDEN: 'E_SYMLINK_FORBIDDEN', E_PATH_ESCAPE: 'E_PATH_ESCAPE',
  E_SHA256_MISMATCH: 'E_SHA256_MISMATCH', E_UNLISTED_FILE_FORBIDDEN: 'E_UNLISTED_FILE_FORBIDDEN', E_INVALID_CATALOG: 'E_INVALID_CATALOG',
};
const EXCLUDED_RE = /openai|sora|apple[-_ ]?keynote/i;
const WHITELIST = new Set(['.py', '.mjs', '.js', '.glsl', '.wgsl', '.cpp', '.hpp', '.h', '.sh', '.json', '.md', '.webp']);
const SKIP_DIRS = new Set(['scratch', 'clips', '__pycache__']);
const die = (code, message) => { const e = new Error(`${code}: ${message}`); e.code = code; throw e; };
function loadCatalog(catalog) {
  const cat = typeof catalog === 'string' ? JSON.parse(catalog === '-' ? readFileSync(0, 'utf8') : readFileSync(catalog, 'utf8')) : catalog;
  if (!cat || !Array.isArray(cat.styles)) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'catalog must be { styles: [...] }');
  return cat;
}
// Clean-Room 守卫：命中被排除第三方素材或声明外部视频包即 Fail-Closed。
function guardStyle(s, srcLabel) {
  if (!s || typeof s !== 'object') die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'style entry invalid');
  const blob = `${s.id ?? ''} ${s.name ?? ''} ${s.source_dir ?? ''} ${srcLabel ?? ''}`;
  if (s.excluded_third_party === true || EXCLUDED_RE.test(blob)) die(STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET, `excluded third-party asset: ${s.id}`);
  if (Number.isFinite(s.external_video_pack_bytes) && s.external_video_pack_bytes > 0) die(STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN, `external video pack declared: ${s.id}`);
  for (const k of ['download_url', 'video_pack_url', 'external_pack_url']) if (typeof s[k] === 'string' && /^https?:\/\//.test(s[k])) die(STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN, `remote download url declared: ${s.id}`);
  for (const key of Object.keys(s)) if (key === '__proto__' || key === 'constructor' || key === 'prototype') die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `prototype pollution key: ${key}`);
  return s;
}
const tokenize = (q) => String(q ?? '').toLowerCase().split(/[\s\p{P}]+/u).filter(Boolean);
// ---- find：Top-3 硬上限 + 相对阈值 ----
export function findStyles(catalog, opts = {}) {
  const cat = loadCatalog(catalog);
  const { query = '', facets = null, simple = false, limit = 3 } = opts;
  const lim = Math.min(3, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 3));
  const toks = tokenize(query);
  const scored = [];
  for (const raw of cat.styles) {
    const s = guardStyle(raw, typeof catalog === 'string' ? catalog : '');
    if (simple === true && s.facets?.simple !== true) continue;
    if (facets) {
      let ok = true;
      for (const [k, v] of Object.entries(facets)) if (s.facets?.[k] !== v) { ok = false; break; }
      if (!ok) continue;
    }
    let score;
    if (toks.length) {
      const hay = [s.name, s.summary, ...(s.clues ?? []), ...(s.tags ?? [])].filter(Boolean).join(' ').toLowerCase();
      const hits = toks.filter(t => hay.includes(t)).length;
      if (hits === 0) continue;
      score = hits / toks.length;
    } else score = 1;
    scored.push({ style: s, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, lim);
  if (top.length === 0) return [];
  return top.filter((t, i) => i === 0 || t.score >= 0.38 * top[0].score).map(t => ({ id: t.style.id, name: t.style.name, score: Number(t.score.toFixed(4)), facets: t.style.facets ?? null }));
}
// ---- show：严格单条风格卡片 ----
export function showStyle(catalog, id) {
  const cat = loadCatalog(catalog);
  const s = cat.styles.find(x => x?.id === id);
  if (!s) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `style not found: ${id}`);
  guardStyle(s);
  return { ...s };
}
// ---- code：4 字段最小编辑面 ----
export function codeMapStyle(catalog, id) {
  const s = showStyle(catalog, id);
  return { id: s.id, entry_point: s.entry_point ?? null, shared: s.shared ?? null, keep: s.keep ?? null, change: s.change ?? null };
}
// ---- extract：只读源 + SHA-256 + 白名单 + 原子落盘 + 失败回滚 ----
const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) die(STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN, `symlink forbidden: ${p}`);
    if (st.isDirectory()) yield* walk(p);
    else if (st.isFile()) yield p;
  }
}
export function extractStyle(catalog, id, targetDir, opts = {}) {
  const s = showStyle(catalog, id);
  const srcRaw = s.source_dir;
  if (!srcRaw) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `style ${id} missing source_dir`);
  const src = resolve(srcRaw);
  if (srcRaw.split(/[\\/]+/).includes('..')) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `source_dir escapes: ${srcRaw}`);
  // 遍历前用 lstatSync（不跟随链接）检查 source_dir 自身，symlink 一律拒收
  if (lstatSync(src, { throwIfNoEntry: false })?.isSymbolicLink()) die(STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN, `symlink forbidden: ${src}`);
  // 若给定 allowedBaseDir：realpath containment 防逃逸 + 逐级祖先 lstat 检查（止于 base 的 realpath）
  if (opts.allowedBaseDir) {
    const baseReal = realpathSync(resolve(opts.allowedBaseDir));
    const srcReal = realpathSync(src, { throwIfNoEntry: false });
    if (!srcReal || !srcReal.startsWith(baseReal + sep)) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `source_dir escapes allowedBaseDir: ${srcRaw}`);
    for (let d = src; ; d = dirname(d)) {
      if (lstatSync(d).isSymbolicLink()) die(STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN, `symlink forbidden: ${d}`);
      if (realpathSync(d) === baseReal || dirname(d) === d) break;
    }
  }
  const tgt = resolve(targetDir);
  if (lstatSync(tgt, { throwIfNoEntry: false })) die(STYLE_INDEX_EXIT_CODES.E_TARGET_EXISTS, `target already exists: ${targetDir}`);
  if (!statSync(src, { throwIfNoEntry: false })?.isDirectory()) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `source_dir missing: ${srcRaw}`);
  const manifest = s.file_sha256 ?? null;
  const tmp = join(dirname(tgt), `.extract-${basename(tgt)}-${randomUUID()}`);
  const copied = [];
  try {
    mkdirSync(tmp, { recursive: true });
    for (const p of walk(src)) {
      if (!WHITELIST.has(basename(p).slice(basename(p).lastIndexOf('.')))) continue;
      const rel = p.slice(src.length).replace(/^[/\\]+/, '').split(/[\\/]+/).join('/'); // POSIX 键，Windows/POSIX 一致
      if (rel.split('/').includes('..')) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `relative escape: ${rel}`);
      const dst = join(tmp, rel);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(p, dst);
      copied.push({ rel, dst, src: p });
    }
    if (copied.length === 0) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `no whitelisted files under ${srcRaw}`);
    if (manifest) {
      for (const c of copied) if (!Object.hasOwn(manifest, c.rel)) die(STYLE_INDEX_EXIT_CODES.E_UNLISTED_FILE_FORBIDDEN, `file not in file_sha256 manifest: ${c.rel}`);
      for (const [rel, want] of Object.entries(manifest)) {
        const entry = copied.find(c => c.rel === rel);
        if (!entry || sha256(entry.dst) !== want) die(STYLE_INDEX_EXIT_CODES.E_SHA256_MISMATCH, `sha256 mismatch or missing in copy: ${rel}`);
      }
    }
    if (typeof opts.beforeRename === 'function') opts.beforeRename(); // 测试注入：模拟半途出错
    renameSync(tmp, tgt);
    return { id: s.id, target_dir: tgt, files: copied.length };
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // 失败回滚：临时目录零残留
  }
}
// ---- 独立 CLI：先解析 flags 与参数值，剩余位置参数才作为 query ----
const FLAG_VALUE = new Set(['--catalog', '--query', '--limit', '--facets']);
export function runCli(argv) {
  const [cmd, ...raw] = argv;
  const opts = {}; const pos = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (FLAG_VALUE.has(a)) opts[a] = raw[++i];
    else if (a === '--simple') opts['--simple'] = true;
    else pos.push(a);
  }
  try {
    if (cmd === 'find') {
      console.log(JSON.stringify(findStyles(opts['--catalog'] ?? pos[0], {
        query: opts['--query'] ?? (opts['--catalog'] !== undefined ? (pos[0] ?? '') : (pos[1] ?? '')),
        facets: opts['--facets'] ? JSON.parse(opts['--facets']) : null,
        simple: opts['--simple'] === true,
        limit: opts['--limit'] ? Number(opts['--limit']) : 3,
      }), null, 2));
      return 0;
    }
    if (cmd === 'show') { console.log(JSON.stringify(showStyle(opts['--catalog'] ?? pos[1], pos[0]), null, 2)); return 0; }
    if (cmd === 'code') { console.log(JSON.stringify(codeMapStyle(opts['--catalog'] ?? pos[1], pos[0]), null, 2)); return 0; }
    if (cmd === 'extract') { console.log(JSON.stringify(extractStyle(opts['--catalog'] ?? pos[2], pos[0], pos[1]), null, 2)); return 0; }
    console.error('usage: style-index-cli.mjs <find|show|code|extract> [args...] [--catalog path]');
    return 2;
  } catch (e) {
    console.error(JSON.stringify({ status: 'FAIL', error_code: e.code ?? 'E_INVALID_INPUT', message: String(e.message ?? e) }));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(runCli(process.argv.slice(2)));
