// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// SSOT documentation aggregator for GitHub Pages (zero third-party dependencies).
import fs from 'node:fs';
import path from 'node:path';

export const REPO_WEB_BASE = 'https://github.com/zz8011/beiming-engine/blob/main';
export const FORBIDDEN_DOC_PREFIXES = Object.freeze(['docs/cases/', 'docs/style-baselines/', 'cases/']);
export const FORBIDDEN_DOC_FILES = Object.freeze(['docs/rights/register.md']);
export const REQUIRED_DOC_PATHS = Object.freeze([
  'README.md', 'README.zh-CN.md', 'docs/CLI.md', 'docs/creative-review/README.md', 'docs/PLUGINS.md', 'docs/SETUP.md',
]);

export const DOC_GROUPS = Object.freeze([
  {
    id: 'overview', en: 'Overview & Quickstart', zh: '概览与快速开始',
    files: ['README.md', 'README.zh-CN.md', 'docs/SETUP.md', 'docs/ENVIRONMENT.md', 'docs/FAQ.md', 'docs/GLOSSARY.md'],
  },
  {
    id: 'routes', en: 'Four Render Routes', zh: '四条渲染路线',
    files: [
      'routes/README.md', 'routes/a-webgl/README.md', 'routes/a-webgl/LOOKDEV.md',
      'routes/b-native/README.md', 'routes/b-native/LOOKDEV.md', 'routes/c-style/README.md',
      'routes/d-pathtrace/README.md', 'routes/d-pathtrace/LOOKDEV.md', 'docs/TRACKS.md', 'docs/offscreen/README.md',
    ],
  },
  { id: 'architecture', en: 'CLI, Architecture & Plugins', zh: '命令行、架构与插件', files: ['docs/CLI.md', 'docs/PLUGINS.md'], globs: ['docs/architecture'] },
  {
    id: 'quality', en: 'Creative Review & Quality', zh: '看片流程与质量门禁',
    files: ['docs/creative-review/README.md', 'docs/creative-review/SOP.md', 'docs/creative-review/SCORING-GUIDE.md', 'docs/quality/README.md', 'docs/quality/QA-GATE.md', 'docs/quality/RUBRIC.md'],
  },
  { id: 'rights', en: 'Licensing & Open Core', zh: '许可与开源边界', files: ['docs/rights/aigc.md', 'docs/rights/fsl-boundary.md', 'docs/rights/licensing.md'] },
]);

const DEAD_LINK_RE = /cuiyucheng0104-afk|casebook-2026\.11|wonder-films-2026\.11|gt3rs-v6-2026\.12|styles-33-2026\.12/i;
export const toPosix = (p) => p.replace(/\\/g, '/');
const slugify = (s) => toPosix(s).replace(/\.md$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const stripFenced = (md) => md.replace(/^```[\s\S]*?^```/gm, '').replace(/^~~~[\s\S]*?^~~~/gm, '');

export function assertSafeRepoRelativePath(repoRoot, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) throw new Error(`Invalid doc path: ${String(relPath)}`);
  const norm = toPosix(relPath).replace(/^\.\//, '');
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm) || norm.split('/').includes('..')) throw new Error(`Path escape rejected: ${relPath}`);
  if (FORBIDDEN_DOC_FILES.includes(norm) || FORBIDDEN_DOC_PREFIXES.some((p) => norm.startsWith(p))) {
    throw new Error(`Forbidden doc path rejected: ${norm}`);
  }
  const rootReal = fs.realpathSync(repoRoot);
  let cur = rootReal;
  for (const part of norm.split('/')) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) throw new Error(`Missing whitelisted doc: ${norm}`);
    if (fs.lstatSync(cur).isSymbolicLink()) throw new Error(`Symlink rejected in doc path: ${norm}`);
  }
  const absReal = fs.realpathSync(cur);
  const relFromRoot = toPosix(path.relative(rootReal, absReal));
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) throw new Error(`Symlink/realpath escape rejected: ${norm}`);
  return { norm, absPath: absReal };
}

function parseDocMetadata(relPath, markdown) {
  const clean = stripFenced(markdown);
  let title = '';
  const headings = [];
  const summaryLines = [];
  for (const raw of clean.split(/\r?\n/)) {
    const line = raw.trim();
    const h1 = /^#\s+(.+)$/.exec(line);
    if (h1 && !title) { title = h1[1].replace(/[`*_]/g, '').trim(); continue; }
    const hSub = /^(#{2,3})\s+(.+)$/.exec(line);
    if (hSub) {
      const text = hSub[2].replace(/[`*_]/g, '').trim();
      headings.push({ level: hSub[1].length, text, anchor: text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-') });
      continue;
    }
    if (summaryLines.length < 3 && line && !/^[>|!<-]/.test(line)) {
      summaryLines.push(line.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*_]/g, ''));
    }
  }
  const lang = relPath.endsWith('.zh-CN.md') || (clean.match(/[\u4e00-\u9fff]/g) || []).length > 40 ? 'zh' : 'en';
  return { title: title || path.posix.basename(relPath, '.md'), lang, summary: summaryLines.join(' ').slice(0, 240).trim(), headings };
}

function extractAndCheckLinks(repoRoot, relPath, markdown, idByPath) {
  const links = [];
  const baseDir = path.posix.dirname(relPath);
  for (const m of stripFenced(markdown).matchAll(/(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawTarget = m[1].replace(/^<|>$/g, '');
    if (DEAD_LINK_RE.test(rawTarget)) throw new Error(`Banned/dead release link in ${relPath}: ${rawTarget}`);
    if (/^(https?:|mailto:|data:|#)/i.test(rawTarget)) continue;
    const targetPath = rawTarget.split('#')[0].split('?')[0];
    if (!targetPath) continue;
    const resolved = path.posix.normalize(baseDir === '.' ? targetPath : `${baseDir}/${targetPath}`);
    if (resolved.startsWith('..') || resolved.startsWith('/')) throw new Error(`Relative link escapes repo root in ${relPath}: ${rawTarget}`);
    if (!fs.existsSync(path.join(repoRoot, ...resolved.split('/')))) throw new Error(`Broken relative link in ${relPath}: ${rawTarget} -> ${resolved}`);
    links.push({ href: rawTarget, resolved, docId: idByPath.get(resolved) || null });
  }
  return links;
}

export function collectDocs(repoRoot, { groups = DOC_GROUPS, checkLinks = true } = {}) {
  const entries = [];
  const seen = new Set();
  for (const g of groups) {
    const files = [...(g.files || [])];
    for (const dirRel of g.globs || []) {
      const { norm: dirNorm, absPath: dirAbs } = assertSafeRepoRelativePath(repoRoot, dirRel);
      for (const name of fs.readdirSync(dirAbs).filter((f) => f.endsWith('.md')).sort()) files.push(`${dirNorm}/${name}`);
    }
    for (const rel of files) {
      const { norm, absPath } = assertSafeRepoRelativePath(repoRoot, rel);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const markdown = fs.readFileSync(absPath, 'utf8');
      if (!markdown.trim()) throw new Error(`Empty SSOT doc rejected: ${norm}`);
      entries.push({ group: g, path: norm, id: slugify(norm), markdown });
    }
  }
  const idByPath = new Map(entries.map((e) => [e.path, e.id]));
  const docs = entries.map((e) => ({
    id: e.id, group: e.group.id, group_en: e.group.en, group_zh: e.group.zh, path: e.path,
    ...parseDocMetadata(e.path, e.markdown),
    links: checkLinks ? extractAndCheckLinks(repoRoot, e.path, e.markdown, idByPath) : [],
    markdown: e.markdown, githubUrl: `${REPO_WEB_BASE}/${e.path}`,
  }));
  for (const req of REQUIRED_DOC_PATHS) if (!idByPath.has(req)) throw new Error(`Missing required SSOT doc: ${req}`);
  const lookdevCount = docs.filter((d) => /^routes\/[^/]+\/LOOKDEV\.md$/.test(d.path)).length;
  if (lookdevCount < 3) throw new Error(`Expected >=3 routes/*/LOOKDEV.md docs, found ${lookdevCount}`);
  if (!docs.some((d) => d.lang === 'en') || !docs.some((d) => d.lang === 'zh')) throw new Error('SSOT docs must contain both en and zh documents');
  return { schemaVersion: 1, count: docs.length, groups: groups.map((g) => ({ id: g.id, en: g.en, zh: g.zh })), docs };
}
