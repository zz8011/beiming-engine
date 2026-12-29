#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-dependency static site builder + fail-closed compliance gate for GitHub Pages.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { fsRetryRename, fsRetryRm } from '../core/foundation/atomic-fs.mjs';
import { isMain } from '../core/foundation/cli.mjs';
import { collectDocs, toPosix } from './lib/pages-docs.mjs';

export const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RELEASE_ASSET_PREFIX = 'https://github.com/zz8011/beiming-engine/releases/download/pages-showcase-assets/';
export const DEFAULT_RELEASE_MANIFEST_URL = `${RELEASE_ASSET_PREFIX}showcase-manifest.json`;
export const BUILD_MARKER_FILE = '.beiming-pages-build.json';
export const LEGACY_BUILD_MARKER_FILE = '.site-build.json';
export const BUILD_MARKER_ID = 'beiming-pages';

export const STRICT_BANNED_PATTERNS = Object.freeze([
  { label: 'legacy-repo', re: /cuiyucheng0104-afk/i },
  { label: 'deleted-release', re: /casebook-2026\.11|wonder-films-2026\.11|gt3rs-v6-2026\.12|styles-33-2026\.12/i },
]);
export const UPSTREAM_CODENAME_PATTERNS = Object.freeze([{ label: 'upstream-codename', re: /\bRAEA\b|opuscar|sy-style|sy-100/i }]);

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function loadExtraBannedPatterns(filePath) {
  if (!filePath) return [];
  const abs = path.resolve(filePath);
  let raw;
  try { raw = fs.readFileSync(abs, 'utf8'); }
  catch (err) { throw new Error(`Failed to read extra banned file (${abs}): ${err.message}`, { cause: err }); }
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`Extra banned file is empty: ${abs}`);
  let terms;
  if (trimmed.startsWith('[')) {
    try { terms = JSON.parse(trimmed); }
    catch (err) { throw new Error(`Corrupted JSON in extra banned file (${abs}): ${err.message}`, { cause: err }); }
    if (!Array.isArray(terms) || !terms.every((t) => typeof t === 'string' && t.trim())) {
      throw new Error(`Extra banned JSON must be a non-empty array of strings: ${abs}`);
    }
  } else {
    terms = trimmed.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  }
  if (terms.length === 0) throw new Error(`Extra banned file contains no patterns: ${abs}`);
  return terms.map((term, i) => ({ label: `extra-banned-${i + 1}`, re: new RegExp(escapeRegex(term.trim()), 'i') }));
}

const PROTECTED_TOP_DIRS = new Set(['site', 'docs', 'engine', 'tools', 'tests', 'core', 'beiming', 'packages', 'routes', 'scripts', 'cases', 'films', 'skills', '.git']);
const SKIP_SITE_TOP = new Set(['dev', 'node_modules', 'data', 'package.json', 'package-lock.json']);
const TEXT_EXT_RE = /\.(html|json|css|js|mjs|svg)$/i;
const REQUIRED_SHOWCASE_STR = ['id', 'route', 'title_en', 'title_zh', 'summary_en', 'summary_zh', 'command', 'resolution', 'video_url', 'poster_url'];

export function isSameOrDescendant(parentDir, childDir, pathImpl = path) {
  const norm = (p) => {
    const resolved = pathImpl.resolve(p);
    return pathImpl === path.win32 ? resolved.toLowerCase() : resolved;
  };
  const rel = pathImpl.relative(norm(parentDir), norm(childDir));
  return rel === '' || (!pathImpl.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`));
}

export function assertSafeOutPath(outDir, { repoRoot = DEFAULT_REPO_ROOT, siteDir = path.join(repoRoot, 'site'), homeDir = os.homedir(), pathImpl = path } = {}) {
  const absOut = pathImpl.resolve(outDir);
  const absRoot = pathImpl.resolve(repoRoot);
  const absSite = pathImpl.resolve(siteDir);
  const fsRoot = pathImpl.parse(absOut).root;
  const eq = (a, b) => (pathImpl === path.win32 ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (eq(absOut, fsRoot) || (homeDir && eq(absOut, pathImpl.resolve(homeDir))) || isSameOrDescendant(absOut, absRoot, pathImpl) || isSameOrDescendant(absOut, absSite, pathImpl)) {
    throw new Error(`Refusing protected output directory: ${absOut}`);
  }
  if (isSameOrDescendant(absRoot, absOut, pathImpl)) {
    const relToRoot = toPosix(pathImpl.relative(absRoot, absOut));
    if (relToRoot && PROTECTED_TOP_DIRS.has(relToRoot.split('/')[0])) {
      throw new Error(`Refusing protected source directory as output: ${relToRoot}`);
    }
  }
  return absOut;
}

export function prepareOutDir(outDir, { repoRoot = DEFAULT_REPO_ROOT, siteDir = path.join(repoRoot, 'site') } = {}) {
  const absOut = assertSafeOutPath(outDir, { repoRoot, siteDir });
  if (!fs.existsSync(absOut)) return absOut;
  const st = fs.lstatSync(absOut);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing non-directory or symlink output path: ${absOut}`);
  if (fs.readdirSync(absOut).length === 0) return absOut;
  const hasValidNewMarker = () => {
    const p = path.join(absOut, BUILD_MARKER_FILE);
    if (!fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink()) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return parsed?.marker === BUILD_MARKER_ID && parsed?.schemaVersion === 1;
    } catch { return false; }
  };
  const hasValidLegacyMarker = () => {
    const p = path.join(absOut, LEGACY_BUILD_MARKER_FILE);
    if (!fs.existsSync(p) || fs.lstatSync(p).isSymbolicLink()) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      const legacyOk = Boolean(parsed && typeof parsed === 'object' && parsed.counts && typeof parsed.counts === 'object' && parsed.status !== 'building');
      const v2Ok = parsed?.builder === 'tools/build-pages.mjs' && typeof parsed?.docs === 'number';
      return legacyOk || v2Ok;
    } catch { return false; }
  };
  if (!hasValidNewMarker() && !hasValidLegacyMarker()) {
    throw new Error(`Refusing to overwrite non-empty directory without valid ${BUILD_MARKER_FILE}: ${absOut}`);
  }
  return absOut;
}

export function validateShowcaseManifest(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items) || raw.items.length === 0) {
    throw new Error('Invalid showcase manifest: items must be a non-empty array');
  }
  const ids = new Set();
  for (const item of raw.items) {
    if (!item || typeof item !== 'object') throw new Error('Invalid showcase item');
    for (const k of REQUIRED_SHOWCASE_STR) {
      if (typeof item[k] !== 'string' || !item[k].trim()) throw new Error(`Showcase item "${item.id || '<unknown>'}" missing required string field: ${k}`);
    }
    if (ids.has(item.id)) throw new Error(`Duplicate showcase id: ${item.id}`);
    ids.add(item.id);
    if (typeof item.fps !== 'number' || item.fps <= 0) throw new Error(`Showcase "${item.id}" invalid fps`);
    if (typeof item.duration_sec !== 'number' || item.duration_sec <= 0) throw new Error(`Showcase "${item.id}" invalid duration_sec`);
    if (typeof item.aigc !== 'boolean') throw new Error(`Showcase "${item.id}" invalid aigc (must be boolean)`);
    if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha256)) throw new Error(`Showcase "${item.id}" invalid sha256`);
    if (!item.video_url.startsWith(RELEASE_ASSET_PREFIX) || !item.video_url.endsWith('.mp4')) {
      throw new Error(`Showcase "${item.id}" video_url must target pages-showcase-assets/*.mp4`);
    }
    if (!item.poster_url.startsWith(RELEASE_ASSET_PREFIX) || !/\.(webp|png)$/i.test(item.poster_url)) {
      throw new Error(`Showcase "${item.id}" poster_url must target pages-showcase-assets/*.webp|png`);
    }
  }
  return { schemaVersion: raw.schemaVersion ?? 1, releaseTag: raw.releaseTag || 'pages-showcase-assets', generatedAt: raw.generatedAt || null, count: raw.items.length, items: raw.items };
}

function copySiteTree(siteDir, destDir) {
  const siteReal = fs.realpathSync(siteDir);
  const walk = (srcDir, relBase) => {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (!relBase && (SKIP_SITE_TOP.has(entry.name) || entry.name.endsWith('.md'))) continue;
      if (entry.name === 'node_modules' || entry.name === 'package.json' || entry.name === 'package-lock.json') continue;
      const srcPath = path.join(srcDir, entry.name);
      if (fs.lstatSync(srcPath).isSymbolicLink()) throw new Error(`Symlink rejected in site source: ${rel}`);
      if (toPosix(path.relative(siteReal, fs.realpathSync(srcPath))).startsWith('..')) throw new Error(`Path escape rejected in site source: ${rel}`);
      const dstPath = path.join(destDir, ...rel.split('/'));
      if (entry.isDirectory()) { fs.mkdirSync(dstPath, { recursive: true }); walk(srcPath, rel); }
      else if (entry.isFile()) { fs.mkdirSync(path.dirname(dstPath), { recursive: true }); fs.copyFileSync(srcPath, dstPath); }
    }
  };
  walk(siteReal, '');
}

function walkFiles(rootDir) {
  const out = [];
  const rec = (dir, relBase) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) rec(full, rel);
      else if (entry.isFile()) out.push({ rel, full });
    }
  };
  rec(rootDir, '');
  return out;
}

export function scanSiteOutput(outDir, extraPatterns = []) {
  const violations = [];
  const strictList = [...STRICT_BANNED_PATTERNS, ...extraPatterns];
  for (const { rel, full } of walkFiles(outDir)) {
    if (!TEXT_EXT_RE.test(rel)) continue;
    const text = fs.readFileSync(full, 'utf8');
    for (const { label, re } of strictList) {
      const m = text.match(re);
      if (m) violations.push(`[${label}] ${rel}: matched "${m[0]}"`);
    }
    const targetTexts = rel === 'data/docs.json'
      ? (JSON.parse(text).docs || []).map((d) => ({ ctx: `${rel}(${d.path})`, body: `${d.id} ${d.path} ${d.title} ${d.summary} ${d.group_en} ${d.group_zh}` }))
      : [{ ctx: rel, body: text }];
    for (const { ctx, body } of targetTexts) {
      for (const { label, re } of UPSTREAM_CODENAME_PATTERNS) {
        const m = body.match(re);
        if (m) violations.push(`[${label}] ${ctx}: matched "${m[0]}"`);
      }
    }
  }
  if (violations.length) throw new Error(`Compliance scan failed (${violations.length}):\n${violations.join('\n')}`);
}

export function checkHtmlLinks(outDir) {
  const broken = [];
  for (const { rel, full } of walkFiles(outDir)) {
    if (!rel.endsWith('.html')) continue;
    const html = fs.readFileSync(full, 'utf8');
    if (/<!--\s*@works\s*-->/.test(html)) broken.push(`${rel}: unresolved <!-- @works --> placeholder`);
    const dir = path.posix.dirname(rel);
    for (const m of html.matchAll(/\b(?:href|src|srcset)\s*=\s*"([^"]*)"/gi)) {
      const urls = m[0].toLowerCase().startsWith('srcset') ? m[1].split(',').map((s) => s.trim().split(/\s+/)[0]) : [m[1].trim()];
      for (const raw of urls) {
        if (!raw || /^(https?:|mailto:|data:|javascript:|#)/i.test(raw)) continue;
        const clean = raw.split('#')[0].split('?')[0];
        if (!clean) continue;
        const resolved = path.posix.normalize(dir === '.' ? clean : `${dir}/${clean}`);
        if (resolved.startsWith('..') || resolved.startsWith('/')) { broken.push(`${rel}: path escape "${raw}"`); continue; }
        if (!fs.existsSync(path.join(outDir, ...resolved.split('/')))) broken.push(`${rel}: missing "${raw}" -> ${resolved}`);
      }
    }
  }
  if (broken.length) throw new Error(`Broken local HTML links (${broken.length}):\n${broken.join('\n')}`);
}

export async function buildPages(opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const siteDir = path.resolve(opts.siteDir || path.join(repoRoot, 'site'));
  const outDir = prepareOutDir(opts.outDir || path.join(repoRoot, 'out', 'site'), { repoRoot, siteDir });
  if (!fs.existsSync(siteDir)) throw new Error(`Site directory not found: ${siteDir}`);

  let rawManifest;
  if (opts.fetchRelease) {
    const res = await fetch(DEFAULT_RELEASE_MANIFEST_URL);
    if (!res.ok) throw new Error(`Failed to fetch release manifest (${res.status}): ${DEFAULT_RELEASE_MANIFEST_URL}`);
    rawManifest = await res.json();
  } else {
    const manifestPath = path.resolve(opts.manifestPath || path.join(siteDir, 'data', 'showcase-manifest.json'));
    if (!fs.existsSync(manifestPath)) throw new Error(`Showcase manifest not found: ${manifestPath}`);
    try { rawManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
    catch (err) { throw new Error(`Corrupted showcase manifest JSON (${manifestPath}): ${err.message}`, { cause: err }); }
  }

  const extraPatterns = loadExtraBannedPatterns(opts.extraBannedFile);
  const showcase = validateShowcaseManifest(rawManifest);
  const docsPayload = collectDocs(repoRoot, { groups: opts.docGroups, checkLinks: opts.checkDocLinks ?? true });

  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(path.dirname(outDir), '.site-stage-'));
  try {
    copySiteTree(siteDir, stageDir);
    fs.mkdirSync(path.join(stageDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(stageDir, 'data', 'showcase.json'), `${JSON.stringify(showcase, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(stageDir, 'data', 'docs.json'), `${JSON.stringify(docsPayload, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(stageDir, BUILD_MARKER_FILE), `${JSON.stringify({
      schemaVersion: 1, marker: BUILD_MARKER_ID, builder: 'tools/build-pages.mjs',
      counts: { showcase: showcase.count, docs: docsPayload.count }, releaseTag: showcase.releaseTag,
    }, null, 2)}\n`, 'utf8');
    scanSiteOutput(stageDir, extraPatterns);
    checkHtmlLinks(stageDir);
    if (fs.existsSync(outDir)) await fsRetryRm(outDir, { recursive: true, force: true });
    await fsRetryRename(stageDir, outDir);
  } catch (err) {
    await fsRetryRm(stageDir, { recursive: true, force: true });
    throw err;
  }
  return { outDir, docsCount: docsPayload.count, showcaseCount: showcase.count };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (a === '--out') opts.outDir = argv[++i];
    else if (a === '--manifest') opts.manifestPath = argv[++i];
    else if (a === '--site-dir') opts.siteDir = argv[++i];
    else if (a === '--repo-root') opts.repoRoot = argv[++i];
    else if (a === '--extra-banned-file') opts.extraBannedFile = argv[++i];
    else if (a === '--fetch-release') opts.fetchRelease = true;
    else throw Object.assign(new Error(`Unknown option: ${a}`), { exitCode: 2 });
  }
  return opts;
}

if (isMain(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node tools/build-pages.mjs [--out <dir>] [--manifest <file>] [--site-dir <dir>] [--repo-root <dir>] [--extra-banned-file <file>] [--fetch-release]');
      process.exit(0);
    }
    const res = await buildPages(opts);
    console.log(`[build-pages] OK out=${toPosix(res.outDir)} docs=${res.docsCount} showcase=${res.showcaseCount}`);
  } catch (err) {
    console.error(`[build-pages] FAIL: ${err.message}`);
    process.exit(err.exitCode || 1);
  }
}
