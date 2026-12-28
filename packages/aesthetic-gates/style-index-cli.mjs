// 按需单风格只读索引器（Clean-Room，MIT）：find/show/code/extract 四阶段渐进披露。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { processEnv } from '../../core/foundation/config.mjs';
const BM25_IDF_CAP = 3.3;
const BM25_RANK_DECAY_BASE = 0.52;
const BM25_RANK_DECAY_START = 2;
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const ASCII_TOK_RE = /[A-Za-z0-9]+/g;
const CAMEL_RE = /([a-z0-9])([A-Z])/g;
function tokenizeTerms(input) {
  const raw = String(input ?? '');
  if (!raw.trim()) return [];
  const out = [];
  for (const part of raw.replace(CAMEL_RE, '$1 $2').match(ASCII_TOK_RE) ?? []) out.push(part.toLowerCase());
  for (const run of raw.match(CJK_RUN_RE) ?? []) {
    const chars = Array.from(run);
    if (chars.length <= 4) out.push(run);
    for (let i = 0; i < chars.length; i += 1) {
      out.push(chars[i]);
      if (i + 1 < chars.length) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}
function isEditDistOne(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) if (a.charCodeAt(i) !== b.charCodeAt(i) && ++diff > 1) return false;
    return diff === 1;
  }
  const [sh, lo] = a.length < b.length ? [a, b] : [b, a];
  let i = 0, j = 0, skip = false;
  while (i < sh.length && j < lo.length) {
    if (sh.charCodeAt(i) === lo.charCodeAt(j)) { i += 1; j += 1; }
    else if (skip) return false;
    else { skip = true; j += 1; }
  }
  return true;
}
function rankStylesBm25(styles, query, { idfCap, rankDecayBase, rankDecayStart, enableDidYouMean }) {
  const k1 = 1.5, b = 0.75;
  const rows = styles.map((s) => {
    const tf = new Map();
    const add = (text, w) => { for (const t of tokenizeTerms(text)) tf.set(t, (tf.get(t) ?? 0) + w); };
    add(s.id, 3.2); add((s.tags ?? []).concat(s.clues ?? []).join(' '), 2.6); add(s.name, 2.4); add(s.summary, 1.9); add(s.body, 1.0);
    let len = 0; for (const v of tf.values()) len += v;
    return { style: s, tf, len: Math.max(1, len) };
  });
  const N = rows.length;
  const df = new Map();
  let sumLen = 0;
  for (const r of rows) { sumLen += r.len; for (const t of r.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1); }
  const avgLen = N > 0 ? sumLen / N : 1;
  const qTerms = [...new Set(tokenizeTerms(query))];
  const hits = [];
  for (const r of rows) {
    const contribs = [];
    for (const term of qTerms) {
      const freq = r.tf.get(term);
      if (!freq) continue;
      const d = df.get(term) ?? 0;
      const rawIdf = Math.log(1 + (N - d + 0.5) / (d + 0.5));
      const termIdf = Number.isFinite(idfCap) && idfCap > 0 ? Math.min(rawIdf, idfCap) : rawIdf;
      contribs.push(termIdf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * r.len) / avgLen))));
    }
    if (contribs.length === 0) continue;
    contribs.sort((x, y) => y - x);
    let score = 0;
    for (let i = 0; i < contribs.length; i += 1) {
      const k = i + 1;
      score += contribs[i] * (rankDecayBase !== 1 && k > rankDecayStart ? rankDecayBase ** (k - rankDecayStart) : 1);
    }
    if (score > 0) hits.push({ style: r.style, score });
  }
  hits.sort((x, y) => (y.score - x.score) || (x.style.id < y.style.id ? -1 : Number(x.style.id > y.style.id)));
  const didYouMean = [];
  if (enableDidYouMean) {
    const seen = new Set();
    for (const tok of qTerms) {
      if (tok.length < 3 || df.has(tok)) continue;
      const cand = [...df.entries()].filter(([v]) => v.length >= 3 && isEditDistOne(tok, v))
        .sort((x, y) => (y[1] - x[1]) || (x[0] < y[0] ? -1 : Number(x[0] > y[0])));
      for (const [term, termDf] of cand.slice(0, 2)) {
        const key = `${tok}\0${term}`;
        if (!seen.has(key) && didYouMean.length < 5) { seen.add(key); didYouMean.push({ token: tok, suggestion: term, editDistance: 1, df: termDf }); }
      }
    }
  }
  return { hits, didYouMean };
}
export const STYLE_INDEX_EXIT_CODES = {
  E_EXCLUDED_THIRD_PARTY_ASSET: 'E_EXCLUDED_THIRD_PARTY_ASSET', E_EXTERNAL_VIDEO_PACK_FORBIDDEN: 'E_EXTERNAL_VIDEO_PACK_FORBIDDEN', E_NOT_FOUND: 'E_NOT_FOUND',
  E_TARGET_EXISTS: 'E_TARGET_EXISTS', E_SYMLINK_FORBIDDEN: 'E_SYMLINK_FORBIDDEN', E_PATH_ESCAPE: 'E_PATH_ESCAPE',
  E_SHA256_MISMATCH: 'E_SHA256_MISMATCH', E_UNLISTED_FILE_FORBIDDEN: 'E_UNLISTED_FILE_FORBIDDEN', E_INVALID_CATALOG: 'E_INVALID_CATALOG',
  E_UNKNOWN_FLAG: 'E_UNKNOWN_FLAG', E_INVALID_STUDY_CONTROL: 'E_INVALID_STUDY_CONTROL', E_INVALID_CODE_MAP: 'E_INVALID_CODE_MAP',
};
export const EXCLUDED_RE = /openai|sora|apple[-_ ]?keynote/i;
const WHITELIST = new Set(['.py', '.mjs', '.js', '.glsl', '.wgsl', '.cpp', '.hpp', '.h', '.sh', '.json', '.md', '.webp']);
const SKIP_DIRS = new Set(['scratch', 'clips', '__pycache__']);
const die = (code, message) => { const e = new Error(`${code}: ${message}`); e.code = code; throw e; };
const STUDY_CONTROL_MODES = Object.freeze({
  '0': { enabled: false, mode: 'treatment', disableRankingEnhancements: false, disableExtract: false },
  false: { enabled: false, mode: 'treatment', disableRankingEnhancements: false, disableExtract: false },
  off: { enabled: false, mode: 'treatment', disableRankingEnhancements: false, disableExtract: false },
  treatment: { enabled: false, mode: 'treatment', disableRankingEnhancements: false, disableExtract: false },
  '1': { enabled: true, mode: 'control', disableRankingEnhancements: true, disableExtract: true },
  true: { enabled: true, mode: 'control', disableRankingEnhancements: true, disableExtract: true },
  on: { enabled: true, mode: 'control', disableRankingEnhancements: true, disableExtract: true },
  control: { enabled: true, mode: 'control', disableRankingEnhancements: true, disableExtract: true },
  baseline: { enabled: true, mode: 'control', disableRankingEnhancements: true, disableExtract: true },
  'no-ranking': { enabled: true, mode: 'no-ranking', disableRankingEnhancements: true, disableExtract: false },
  'no-extract': { enabled: true, mode: 'no-extract', disableRankingEnhancements: false, disableExtract: true },
});
export function resolveStudyControl(override) {
  const raw = override !== undefined ? override : processEnv().BEIMING_STUDY_CONTROL;
  if (raw === undefined || raw === null || raw === '') {
    return Object.freeze({ enabled: false, mode: 'treatment', env: null, disableRankingEnhancements: false, disableExtract: false });
  }
  if (typeof raw !== 'string') die(STYLE_INDEX_EXIT_CODES.E_INVALID_STUDY_CONTROL, `BEIMING_STUDY_CONTROL must be a string: ${typeof raw}`);
  const key = raw.toLowerCase();
  if (!Object.hasOwn(STUDY_CONTROL_MODES, key)) {
    die(STYLE_INDEX_EXIT_CODES.E_INVALID_STUDY_CONTROL, `invalid BEIMING_STUDY_CONTROL value: ${JSON.stringify(raw)}`);
  }
  return Object.freeze({ ...STUDY_CONTROL_MODES[key], env: key });
}
function loadCatalog(catalog, fsApi = nodeFs) {
  const cat = typeof catalog === 'string' ? JSON.parse(catalog === '-' ? fsApi.readFileSync(0, 'utf8') : fsApi.readFileSync(catalog, 'utf8')) : catalog;
  if (!cat || !Array.isArray(cat.styles)) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'catalog must be { styles: [...] }');
  return cat;
}
// Clean-Room 守卫：命中被排除第三方素材或声明外部视频包即 Fail-Closed。
function guardStyle(s, srcLabel) {
  if (!s || typeof s !== 'object') die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'style entry invalid');
  const listStr = (v) => (Array.isArray(v) ? v.join(' ') : String(v ?? ''));
  const blob = [s.id, s.name, s.summary, listStr(s.body), s.source_dir, s.entry_point, listStr(s.clues), listStr(s.tags), listStr(s.shared), listStr(s.keep), listStr(s.change), srcLabel].filter(Boolean).join(' ');
  if (s.excluded_third_party === true || EXCLUDED_RE.test(blob)) die(STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET, `excluded third-party asset: ${s.id}`);
  if (Number.isFinite(s.external_video_pack_bytes) && s.external_video_pack_bytes > 0) die(STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN, `external video pack declared: ${s.id}`);
  for (const k of ['download_url', 'video_pack_url', 'external_pack_url']) if (typeof s[k] === 'string' && /^https?:\/\//.test(s[k])) die(STYLE_INDEX_EXIT_CODES.E_EXTERNAL_VIDEO_PACK_FORBIDDEN, `remote download url declared: ${s.id}`);
  for (const key of Object.keys(s)) if (key === '__proto__' || key === 'constructor' || key === 'prototype') die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `prototype pollution key: ${key}`);
  return s;
}
// ---- find：BM25（0.52^(k-2) 衰减 + IDF<=3.3 + 1-edit 仅建议）+ Top-3 硬上限 + 0.38 相对阈值 ----
export function findStyles(catalog, opts = {}) {
  const fsApi = opts.fs ?? nodeFs;
  const studyControl = resolveStudyControl(opts.studyControl);
  const cat = loadCatalog(catalog, fsApi);
  const { query = '', facets = null, simple = false, limit = 3, withMeta = false } = opts;
  if (EXCLUDED_RE.test(String(query ?? ''))) die(STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET, `excluded third-party query: ${query}`);
  const lim = Math.min(3, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 3));
  const filtered = [];
  for (const raw of cat.styles) {
    const s = guardStyle(raw, typeof catalog === 'string' ? catalog : '');
    if (simple === true && s.facets?.simple !== true) continue;
    if (facets) {
      let ok = true;
      for (const [k, v] of Object.entries(facets)) if (s.facets?.[k] !== v) { ok = false; break; }
      if (!ok) continue;
    }
    filtered.push(s);
  }
  const trimmed = String(query ?? '').trim();
  let results = [];
  let didYouMean = [];
  if (!trimmed) {
    results = filtered.slice(0, lim).map((s) => ({ id: s.id, name: s.name, score: 1, facets: s.facets ?? null }));
  } else {
    const bm25Opts = studyControl.disableRankingEnhancements
      ? { idfCap: Infinity, rankDecayBase: 1, rankDecayStart: BM25_RANK_DECAY_START, enableDidYouMean: false }
      : { idfCap: BM25_IDF_CAP, rankDecayBase: BM25_RANK_DECAY_BASE, rankDecayStart: BM25_RANK_DECAY_START, enableDidYouMean: true };
    const bm25Res = rankStylesBm25(filtered, trimmed, bm25Opts);
    didYouMean = bm25Res.didYouMean;
    const top = bm25Res.hits.slice(0, lim);
    if (top.length > 0) {
      results = top
        .filter((h, i) => i === 0 || h.score >= 0.38 * top[0].score)
        .map((h) => ({ id: h.style.id, name: h.style.name, score: Number(h.score.toFixed(4)), facets: h.style.facets ?? null }));
    }
  }
  if (withMeta === true) return { hits: results, didYouMean, studyControl };
  Object.defineProperty(results, 'meta', { value: Object.freeze({ didYouMean, studyControl }), enumerable: false });
  return results;
}
// ---- show：严格单条风格卡片 ----
export function showStyle(catalog, id, opts = {}) {
  const fsApi = opts.fs ?? nodeFs;
  const studyControl = resolveStudyControl(opts.studyControl);
  if (EXCLUDED_RE.test(String(id ?? ''))) die(STYLE_INDEX_EXIT_CODES.E_EXCLUDED_THIRD_PARTY_ASSET, `excluded third-party asset: ${id}`);
  const cat = loadCatalog(catalog, fsApi);
  const s = cat.styles.find(x => x?.id === id);
  if (!s) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `style not found: ${id}`);
  guardStyle(s, typeof catalog === 'string' ? catalog : '');
  return opts.withMeta === true ? { ...s, studyControl } : { ...s };
}
function isSafeCodeRef(v) {
  if (typeof v !== 'string' || v.length === 0 || v !== v.trim() || v.includes('\0')) return false;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(v) || v.includes(':')) return false;
  if (/^[/\\]/.test(v)) return false;
  return !v.split(/[\\/]+/).includes('..');
}
function assertCodeList(name, arr, { required }) {
  if (arr === undefined || arr === null) {
    if (required) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP, `codeMap missing required ${name}`);
    return null;
  }
  if (!Array.isArray(arr) || (required && arr.length === 0)) {
    die(STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP, `codeMap ${name} must be a non-empty string array`);
  }
  for (const item of arr) {
    if (!isSafeCodeRef(item)) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP, `codeMap ${name} contains invalid or escaping ref: ${JSON.stringify(item)}`);
  }
  return [...arr];
}
// ---- code：4 字段最小编辑面 + 契约校验（keep/change 缺失、越界或重叠均 Fail-Closed）----
export function codeMapStyle(catalog, id, opts = {}) {
  const s = showStyle(catalog, id, opts);
  const strict = opts.strict === true;
  const hasAny = s.entry_point != null || s.shared != null || s.keep != null || s.change != null;
  if (!strict && !hasAny) {
    return { id: s.id, entry_point: null, shared: null, keep: null, change: null };
  }
  const entryPoint = s.entry_point ?? null;
  if ((strict || entryPoint !== null) && !isSafeCodeRef(entryPoint)) {
    die(STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP, `codeMap entry_point invalid or escaping: ${JSON.stringify(entryPoint)}`);
  }
  const shared = assertCodeList('shared', s.shared, { required: false });
  const keep = assertCodeList('keep', s.keep, { required: true });
  const change = assertCodeList('change', s.change, { required: true });
  const keepSet = new Set(keep);
  for (const c of change) {
    if (keepSet.has(c)) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CODE_MAP, `codeMap keep/change overlap: ${c}`);
  }
  return { id: s.id, entry_point: entryPoint, shared, keep, change };
}
// ---- extract：只读源 + SHA-256 + 白名单 + 原子落盘 + 失败回滚 ----
const sha256 = (p, fsApi = nodeFs) => createHash('sha256').update(fsApi.readFileSync(p)).digest('hex');
function* walk(dir, fsApi = nodeFs) {
  for (const name of fsApi.readdirSync(dir)) {
    if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const st = fsApi.lstatSync(p);
    if (st.isSymbolicLink()) die(STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN, `symlink forbidden: ${p}`);
    if (st.isDirectory()) yield* walk(p, fsApi);
    else if (st.isFile()) yield p;
  }
}
function pathPrefixes(absPath) {
  const chain = [];
  let cur = absPath;
  while (true) {
    chain.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return chain.reverse();
}
// 仅豁免 OS 系统临时目录祖先软链（如 macOS /var -> /private/var、/tmp -> /private/tmp）；其下任何用户/测试软链一律拒收
function getOsSymlinkPrefixes(fsApi = nodeFs) {
  const allowed = new Set();
  const seeds = process.platform === 'darwin' ? [resolve(tmpdir()), '/tmp'] : [resolve(tmpdir())];
  for (const seed of seeds) {
    for (const cur of pathPrefixes(seed)) {
      try {
        if (fsApi.lstatSync(cur).isSymbolicLink()) allowed.add(cur);
      } catch {
        break;
      }
    }
  }
  return allowed;
}
function safeLstat(absPath, fsApi = nodeFs) {
  try {
    return fsApi.lstatSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
}
function safeRealpath(absPath, label, fsApi = nodeFs) {
  try {
    return fsApi.realpathSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `${label} missing: ${absPath}`);
    throw err;
  }
}
function assertNoAncestralSymlinks(absPath, allowedPrefixes, fsApi = nodeFs) {
  for (const cur of pathPrefixes(absPath)) {
    let st;
    try {
      st = fsApi.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (err?.code === 'ENOTDIR') die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `path component is not a directory: ${absPath}`);
      throw err;
    }
    if (st.isSymbolicLink() && !allowedPrefixes.has(cur)) {
      die(STYLE_INDEX_EXIT_CODES.E_SYMLINK_FORBIDDEN, `symlink forbidden: ${cur}`);
    }
  }
}
export function extractStyle(catalog, id, targetDir, opts = {}) {
  const fsApi = opts.fs ?? nodeFs;
  const studyControl = resolveStudyControl(opts.studyControl);
  const s = showStyle(catalog, id, { studyControl: opts.studyControl, fs: fsApi });
  if (studyControl.disableExtract) {
    return { id: s.id, target_dir: null, files: 0, skipped: true, reason: 'study_control_disabled', studyControl };
  }
  const srcRaw = s.source_dir;
  if (typeof srcRaw !== 'string' || srcRaw.length === 0) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `style ${id} missing source_dir`);
  if (typeof targetDir !== 'string' || targetDir.length === 0) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'targetDir required');
  const src = resolve(srcRaw);
  const tgt = resolve(targetDir);
  if (srcRaw.split(/[\\/]+/).includes('..')) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `source_dir escapes: ${srcRaw}`);
  const allowedSymlinkPrefixes = getOsSymlinkPrefixes(fsApi);
  // 无论是否提供 allowedBaseDir，均从根逐级 lstatSync 检查 source_dir 及 targetDir 的已存在祖先链，阻断祖先 symlink 逃逸
  assertNoAncestralSymlinks(src, allowedSymlinkPrefixes, fsApi);
  const srcReal = safeRealpath(src, 'source_dir', fsApi);
  if (Object.hasOwn(opts, 'allowedBaseDir') && opts.allowedBaseDir !== undefined) {
    if (typeof opts.allowedBaseDir !== 'string' || opts.allowedBaseDir.length === 0) {
      die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, 'allowedBaseDir must be a non-empty string');
    }
    const baseResolved = resolve(opts.allowedBaseDir);
    assertNoAncestralSymlinks(baseResolved, allowedSymlinkPrefixes, fsApi);
    const baseReal = safeRealpath(baseResolved, 'allowedBaseDir', fsApi);
    const basePrefix = baseReal.endsWith(sep) ? baseReal : baseReal + sep;
    if (!srcReal.startsWith(basePrefix)) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `source_dir escapes allowedBaseDir: ${srcRaw}`);
  }
  if (!safeLstat(srcReal, fsApi)?.isDirectory()) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `source_dir missing: ${srcRaw}`);
  assertNoAncestralSymlinks(tgt, allowedSymlinkPrefixes, fsApi);
  if (safeLstat(tgt, fsApi)) die(STYLE_INDEX_EXIT_CODES.E_TARGET_EXISTS, `target already exists: ${targetDir}`);
  const manifest = s.file_sha256 ?? null;
  const tmp = join(dirname(tgt), `.extract-${basename(tgt)}-${randomUUID()}`);
  const copied = [];
  try {
    fsApi.mkdirSync(tmp, { recursive: true });
    for (const p of walk(srcReal, fsApi)) {
      if (!WHITELIST.has(basename(p).slice(basename(p).lastIndexOf('.')))) continue;
      const rel = p.slice(srcReal.length).replace(/^[/\\]+/, '').split(/[\\/]+/).join('/'); // POSIX 键，Windows/POSIX 一致
      if (rel.split('/').includes('..')) die(STYLE_INDEX_EXIT_CODES.E_PATH_ESCAPE, `relative escape: ${rel}`);
      const dst = join(tmp, rel);
      fsApi.mkdirSync(dirname(dst), { recursive: true });
      fsApi.copyFileSync(p, dst);
      copied.push({ rel, dst, src: p });
    }
    if (copied.length === 0) die(STYLE_INDEX_EXIT_CODES.E_NOT_FOUND, `no whitelisted files under ${srcRaw}`);
    if (manifest) {
      for (const c of copied) if (!Object.hasOwn(manifest, c.rel)) die(STYLE_INDEX_EXIT_CODES.E_UNLISTED_FILE_FORBIDDEN, `file not in file_sha256 manifest: ${c.rel}`);
      for (const [rel, want] of Object.entries(manifest)) {
        const entry = copied.find(c => c.rel === rel);
        if (!entry || sha256(entry.dst, fsApi) !== want) die(STYLE_INDEX_EXIT_CODES.E_SHA256_MISMATCH, `sha256 mismatch or missing in copy: ${rel}`);
      }
    }
    if (typeof opts.beforeRename === 'function') opts.beforeRename(); // 测试注入：模拟半途出错
    renameSync(tmp, tgt);
    return { id: s.id, target_dir: tgt, files: copied.length, studyControl };
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // 失败回滚：临时目录零残留
  }
}
// ---- 独立 CLI：严格 flags 解析（支持 --flag val 与 --flag=val，未知/缺值 flag 一律 Fail-Closed）----
const CMD_FLAGS = {
  find: { value: new Set(['--catalog', '--query', '--limit', '--facets']), bool: new Set(['--simple', '--meta']) },
  show: { value: new Set(['--catalog']), bool: new Set(['--meta']) },
  code: { value: new Set(['--catalog']), bool: new Set(['--strict']) },
  extract: { value: new Set(['--catalog', '--allowed-base-dir']), bool: new Set() },
};
function parseStyleCliArgs(cmd, raw) {
  const spec = CMD_FLAGS[cmd];
  const opts = {}; const pos = [];
  if (!spec) return { opts, pos };
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (spec.bool.has(a)) {
      opts[a] = true;
    } else if (a.startsWith('-') && a !== '-') {
      const eq = a.indexOf('=');
      const flag = eq === -1 ? a : a.slice(0, eq);
      if (!spec.value.has(flag)) die(STYLE_INDEX_EXIT_CODES.E_UNKNOWN_FLAG, `unknown flag: ${flag}`);
      let val;
      if (eq !== -1) {
        val = a.slice(eq + 1);
      } else {
        const next = raw[i + 1];
        if (typeof next !== 'string' || (next.startsWith('-') && next !== '-')) {
          die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `flag ${flag} requires a value`);
        }
        val = next;
        i++;
      }
      if (flag !== '--query' && val.length === 0) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `flag ${flag} requires a non-empty value`);
      if (Object.hasOwn(opts, flag)) die(STYLE_INDEX_EXIT_CODES.E_INVALID_CATALOG, `duplicate flag: ${flag}`);
      opts[flag] = val;
    } else {
      pos.push(a);
    }
  }
  return { opts, pos };
}
export function runCli(argv) {
  const [cmd, ...raw] = argv;
  try {
    const { opts, pos } = parseStyleCliArgs(cmd, raw);
    if (cmd === 'find') {
      console.log(JSON.stringify(findStyles(opts['--catalog'] ?? pos[0], {
        query: opts['--query'] ?? (opts['--catalog'] !== undefined ? (pos[0] ?? '') : (pos[1] ?? '')),
        facets: opts['--facets'] ? JSON.parse(opts['--facets']) : null,
        simple: opts['--simple'] === true,
        limit: opts['--limit'] ? Number(opts['--limit']) : 3,
        withMeta: opts['--meta'] === true,
      }), null, 2));
      return 0;
    }
    if (cmd === 'show') { console.log(JSON.stringify(showStyle(opts['--catalog'] ?? pos[1], pos[0], { withMeta: opts['--meta'] === true }), null, 2)); return 0; }
    if (cmd === 'code') { console.log(JSON.stringify(codeMapStyle(opts['--catalog'] ?? pos[1], pos[0], { strict: opts['--strict'] === true }), null, 2)); return 0; }
    if (cmd === 'extract') {
      const extractOpts = opts['--allowed-base-dir'] ? { allowedBaseDir: opts['--allowed-base-dir'] } : {};
      console.log(JSON.stringify(extractStyle(opts['--catalog'] ?? pos[2], pos[0], pos[1], extractOpts), null, 2));
      return 0;
    }
    console.error('usage: style-index-cli.mjs <find|show|code|extract> [args...] [--catalog path] [--allowed-base-dir dir]');
    return 2;
  } catch (e) {
    console.error(JSON.stringify({ status: 'FAIL', error_code: e.code ?? 'E_INVALID_INPUT', message: String(e.message ?? e) }));
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(runCli(process.argv.slice(2)));
