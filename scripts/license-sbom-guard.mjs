#!/usr/bin/env node
// 北冥公仓统一许可证 SBOM 红灯门禁扫描器（MIT，零外部依赖）。
// 覆盖生态：
//   - Rust:   动态发现全部 Cargo workspace / 独立 Cargo.toml / 孤儿或未覆盖 Cargo.lock / 未审计 [dependencies] 清单，
//             并 fail-closed 调用真实 `cargo-deny check bans licenses`（或校验显式传入的 --cargo-deny-verified 列表）。
//   - Python: requirements*.txt / *.in / requirements*.lock / pyproject.toml / importlib.metadata（或 --python-site-packages）。
//             强制 PEP 508/440 精确锁版：拒绝非精确/裸依赖、拒绝未验证 VCS/URL/editable 源、删除 # license: 注释信任、
//             *.in 仅允许在同目录 requirements*.lock 存在精确版本且满足全部 PEP 440 specifier 时继承；未知行 fail-closed。
//             pyproject.toml 使用状态机 TOML 解析器，覆盖 [project].dependencies、[project.optional-dependencies]、[dependency-groups]。
//   - Node:   package.json / package-lock.json
// 100% 阻断：GPL-*、未豁免或静态 LGPL-*、AGPL-*、非商用黑名单包名/关键词/URL、清单解析错误、以及 0 样本空扫描。
// 退出码：0 通过；4 命中红灯违规或 0 样本；2 用法错误；1 内部错误。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXIT_OK = 0;
const EXIT_FAIL = 4;
const EXIT_USAGE = 2;

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_POLICY_PATH = path.join(THIS_DIR, 'license-sbom-policy.json');

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.venv',
  'target',
  'out',
  '_site',
  '_previews',
  '__pycache__',
  'cases', // read-only historical archive & vendor snapshots
  'fixtures',
  '__fixtures__',
]);

const REQ_FILE_RE = /^(?:requirements(?:[-_.][A-Za-z0-9._-]+)?\.(?:txt|in|lock))$/i;
const REQ_LOCK_FILE_RE = /^requirements(?:[-_.][A-Za-z0-9._-]+)?\.lock$/i;
const IN_FILE_RE = /\.in$/i;
const DEP_TABLE_NAMES = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
const CARGO_DENY_TIMEOUT_MS = 180000;

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return JSON.parse(fs.readFileSync(policyPath, 'utf8'));
}

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

function normalizePkgName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function hasIgnoredSegment(rel) {
  return toPosix(rel).split('/').some(seg => IGNORED_DIRS.has(seg));
}

function walkRepoFiles(root, rel = '', acc = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'EACCES') return acc;
    throw err;
  }
  for (const ent of entries) {
    const childRel = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      walkRepoFiles(root, childRel, acc);
    } else if (ent.isFile()) {
      acc.push(childRel);
    }
  }
  return acc;
}

// ───────────────────────── Minimal Zero-Dependency TOML Parser ─────────────────────────

function parseTomlDocument(sourceText) {
  const text = String(sourceText || '').replace(/^\uFEFF/, '');
  const len = text.length;
  let i = 0;

  const root = Object.create(null);
  let current = root;
  const declaredTables = []; // { segments: string[], isArray: boolean }

  function isWs(ch) {
    return ch === ' ' || ch === '\t';
  }

  function isNewline(ch) {
    return ch === '\n' || ch === '\r';
  }

  function skipInlineWs() {
    while (i < len && isWs(text[i])) i++;
  }

  function skipComment() {
    if (text[i] === '#') {
      while (i < len && !isNewline(text[i])) i++;
    }
  }

  function skipWsAndComments() {
    while (i < len) {
      if (isWs(text[i]) || isNewline(text[i])) {
        i++;
      } else if (text[i] === '#') {
        skipComment();
      } else {
        break;
      }
    }
  }

  function consumeNewlineOrEof() {
    skipInlineWs();
    skipComment();
    if (i >= len) return;
    if (text[i] === '\r') {
      i++;
      if (text[i] === '\n') i++;
      return;
    }
    if (text[i] === '\n') {
      i++;
      return;
    }
    throw new Error(`unexpected character "${text[i]}" at offset ${i}`);
  }

  function parseBasicEscape() {
    if (i >= len) throw new Error('unterminated escape sequence in TOML basic string');
    const esc = text[i++];
    if (esc === 'b') return '\b';
    if (esc === 't') return '\t';
    if (esc === 'n') return '\n';
    if (esc === 'f') return '\f';
    if (esc === 'r') return '\r';
    if (esc === '"') return '"';
    if (esc === '\\') return '\\';
    if (esc === 'u' || esc === 'U') {
      const hexLen = esc === 'u' ? 4 : 8;
      const hex = text.slice(i, i + hexLen);
      if (hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) {
        throw new Error(`invalid unicode escape "\\${esc}${hex}" at offset ${i}`);
      }
      i += hexLen;
      return String.fromCodePoint(parseInt(hex, 16));
    }
    throw new Error(`invalid escape "\\${esc}" at offset ${i}`);
  }

  function parseBasicString() {
    i++; // opening "
    let out = '';
    while (i < len) {
      const ch = text[i++];
      if (ch === '"') return out;
      if (ch === '\\') {
        out += parseBasicEscape();
      } else if (isNewline(ch)) {
        throw new Error(`unterminated basic string at offset ${i}`);
      } else {
        out += ch;
      }
    }
    throw new Error('unterminated basic string at EOF');
  }

  function parseMultilineBasicString() {
    i += 3; // opening """
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    let out = '';
    while (i < len) {
      if (text.startsWith('"""', i)) {
        i += 3;
        // Allow up to 2 extra quotes right at the end (per TOML spec)
        let extra = 0;
        while (text[i] === '"' && extra < 2) {
          out += '"';
          i++;
          extra++;
        }
        return out;
      }
      const ch = text[i++];
      if (ch === '\\') {
        // Line-ending backslash trims subsequent whitespace/newlines
        const save = i;
        while (i < len && isWs(text[i])) i++;
        if (i < len && isNewline(text[i])) {
          while (i < len && (isWs(text[i]) || isNewline(text[i]))) i++;
          continue;
        }
        i = save;
        out += parseBasicEscape();
      } else {
        out += ch;
      }
    }
    throw new Error('unterminated multiline basic string at EOF');
  }

  function parseLiteralString() {
    i++; // opening '
    const start = i;
    while (i < len) {
      const ch = text[i];
      if (ch === '\'') {
        const out = text.slice(start, i);
        i++;
        return out;
      }
      if (isNewline(ch)) {
        throw new Error(`unterminated literal string at offset ${i}`);
      }
      i++;
    }
    throw new Error('unterminated literal string at EOF');
  }

  function parseMultilineLiteralString() {
    i += 3; // opening '''
    if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else if (text[i] === '\n') i += 1;
    let out = '';
    while (i < len) {
      if (text.startsWith('\'\'\'', i)) {
        i += 3;
        let extra = 0;
        while (text[i] === '\'' && extra < 2) {
          out += '\'';
          i++;
          extra++;
        }
        return out;
      }
      out += text[i++];
    }
    throw new Error('unterminated multiline literal string at EOF');
  }

  function parseString() {
    if (text.startsWith('"""', i)) return parseMultilineBasicString();
    if (text[i] === '"') return parseBasicString();
    if (text.startsWith('\'\'\'', i)) return parseMultilineLiteralString();
    if (text[i] === '\'') return parseLiteralString();
    throw new Error(`expected string at offset ${i}`);
  }

  function parseKeySegment() {
    skipInlineWs();
    if (text[i] === '"' || text[i] === '\'') {
      if (text.startsWith('"""', i) || text.startsWith('\'\'\'', i)) {
        throw new Error(`multiline strings are not valid TOML keys at offset ${i}`);
      }
      return parseString();
    }
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(text[i])) i++;
    if (i === start) {
      throw new Error(`expected TOML key at offset ${i}`);
    }
    return text.slice(start, i);
  }

  function parseDottedKey() {
    const segs = [parseKeySegment()];
    while (i < len) {
      skipInlineWs();
      if (text[i] === '.') {
        i++;
        segs.push(parseKeySegment());
      } else {
        break;
      }
    }
    return segs;
  }

  function ensureTable(base, segs, { isArray = false } = {}) {
    let node = base;
    for (let idx = 0; idx < segs.length; idx++) {
      const seg = segs[idx];
      const isLast = idx === segs.length - 1;
      if (isLast && isArray) {
        if (!Array.isArray(node[seg])) {
          node[seg] = [];
        }
        const entry = Object.create(null);
        node[seg].push(entry);
        return entry;
      }
      if (node[seg] === undefined) {
        node[seg] = Object.create(null);
      } else if (Array.isArray(node[seg])) {
        node = node[seg][node[seg].length - 1];
        continue;
      } else if (typeof node[seg] !== 'object' || node[seg] === null) {
        throw new Error(`TOML key conflict at "${segs.join('.')}"`);
      }
      node = node[seg];
    }
    return node;
  }

  function assignKeyValue(target, segs, value) {
    let node = target;
    for (let idx = 0; idx < segs.length - 1; idx++) {
      const seg = segs[idx];
      if (node[seg] === undefined) {
        node[seg] = Object.create(null);
      } else if (typeof node[seg] !== 'object' || node[seg] === null || Array.isArray(node[seg])) {
        throw new Error(`TOML key conflict assigning "${segs.join('.')}"`);
      }
      node = node[seg];
    }
    node[segs[segs.length - 1]] = value;
  }

  function parseArray() {
    i++; // opening [
    const arr = [];
    while (true) {
      skipWsAndComments();
      if (i >= len) throw new Error('unterminated TOML array');
      if (text[i] === ']') {
        i++;
        return arr;
      }
      arr.push(parseValue());
      skipWsAndComments();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === ']') {
        i++;
        return arr;
      }
      throw new Error(`expected "," or "]" in TOML array at offset ${i}`);
    }
  }

  function parseInlineTable() {
    i++; // opening {
    const obj = Object.create(null);
    while (true) {
      skipWsAndComments();
      if (i >= len) throw new Error('unterminated TOML inline table');
      if (text[i] === '}') {
        i++;
        return obj;
      }
      const keySegs = parseDottedKey();
      skipInlineWs();
      if (text[i] !== '=') {
        throw new Error(`expected "=" in TOML inline table at offset ${i}`);
      }
      i++;
      skipInlineWs();
      const val = parseValue();
      assignKeyValue(obj, keySegs, val);
      skipWsAndComments();
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text[i] === '}') {
        i++;
        return obj;
      }
      throw new Error(`expected "," or "}" in TOML inline table at offset ${i}`);
    }
  }

  function parseScalarToken() {
    const start = i;
    while (i < len && !isWs(text[i]) && !isNewline(text[i]) && text[i] !== ',' && text[i] !== ']' && text[i] !== '}' && text[i] !== '#') {
      i++;
    }
    const tok = text.slice(start, i);
    if (!tok) throw new Error(`expected TOML value at offset ${i}`);
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    return tok;
  }

  function parseValue() {
    skipInlineWs();
    if (i >= len) throw new Error('unexpected EOF expecting TOML value');
    const ch = text[i];
    if (ch === '"' || ch === '\'') return parseString();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();
    return parseScalarToken();
  }

  while (i < len) {
    skipWsAndComments();
    if (i >= len) break;
    if (text[i] === '[') {
      const isArray = text[i + 1] === '[';
      i += isArray ? 2 : 1;
      const segs = parseDottedKey();
      skipInlineWs();
      if (isArray) {
        if (!text.startsWith(']]', i)) {
          throw new Error(`expected "]]" closing array table header at offset ${i}`);
        }
        i += 2;
      } else {
        if (text[i] !== ']') {
          throw new Error(`expected "]" closing table header at offset ${i}`);
        }
        i += 1;
      }
      consumeNewlineOrEof();
      declaredTables.push({ segments: segs, isArray });
      current = ensureTable(root, segs, { isArray });
      continue;
    }
    const keySegs = parseDottedKey();
    skipInlineWs();
    if (text[i] !== '=') {
      throw new Error(`expected "=" after TOML key "${keySegs.join('.')}" at offset ${i}`);
    }
    i++;
    skipInlineWs();
    const val = parseValue();
    consumeNewlineOrEof();
    assignKeyValue(current, keySegs, val);
  }

  return { data: root, declaredTables };
}

function getNestedTable(root, segs) {
  let node = root;
  for (const seg of segs) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = node[seg];
  }
  return node;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

// ───────────────────────── Cargo Workspace Discovery & Parsing ─────────────────────────

function isSingleDepSubtableSegments(segs) {
  if (segs.length === 2 && DEP_TABLE_NAMES.has(segs[0])) return true;
  if (segs.length === 3 && segs[0] === 'workspace' && segs[1] === 'dependencies') return true;
  if (segs.length >= 3 && segs[0] === 'target' && DEP_TABLE_NAMES.has(segs[segs.length - 2])) return true;
  return false;
}

function isPatchTableSegments(segs) {
  return segs.length >= 2 && segs[0] === 'patch';
}

function parseCargoTomlMeta(text, rel) {
  const posixRel = toPosix(rel);
  const dir = path.posix.dirname(posixRel);
  let doc;
  try {
    doc = parseTomlDocument(text);
  } catch (err) {
    return {
      rel: posixRel,
      dir,
      hasWorkspaceTable: false,
      members: [],
      exclude: [],
      patchPaths: [],
      localDepPaths: [],
      hasDependencies: false,
      parseError: err.message,
      packageName: null,
      packageVersion: null,
      packageLicense: null,
      declaredDeps: [],
    };
  }

  const { data, declaredTables } = doc;
  const hasWorkspaceTable = declaredTables.some(t => !t.isArray && t.segments.length === 1 && t.segments[0] === 'workspace')
    || /^\s*\[workspace\]\s*(?:#.*)?$/m.test(text);

  const wsObj = isPlainObject(data.workspace) ? data.workspace : null;
  const members = Array.isArray(wsObj?.members) ? wsObj.members.filter(x => typeof x === 'string') : [];
  const exclude = Array.isArray(wsObj?.exclude) ? wsObj.exclude.filter(x => typeof x === 'string') : [];

  const patchPaths = [];
  const localDepPaths = [];
  const declaredDeps = [];
  let hasDependencies = false;

  const collectDepTable = (tbl, segs, { includeLocalPaths = true } = {}) => {
    if (!isPlainObject(tbl)) return;
    const isDev = segs.includes('dev-dependencies');
    for (const [depName, depVal] of Object.entries(tbl)) {
      hasDependencies = true;
      let depLicense = '';
      if (isPlainObject(depVal)) {
        if (includeLocalPaths && typeof depVal.path === 'string' && depVal.path.trim()) {
          localDepPaths.push(depVal.path.trim());
        }
        if (typeof depVal.license === 'string') {
          depLicense = depVal.license;
        }
      }
      declaredDeps.push({ name: depName, license: depLicense, isDev });
    }
  };

  // Inspect top-level [dependencies], [dev-dependencies], [build-dependencies]
  for (const depSec of DEP_TABLE_NAMES) {
    if (isPlainObject(data[depSec])) {
      collectDepTable(data[depSec], [depSec]);
    }
  }
  // Inspect [workspace.dependencies] (do NOT treat unused workspace.dependencies paths as covered!)
  if (isPlainObject(wsObj?.dependencies)) {
    collectDepTable(wsObj.dependencies, ['workspace', 'dependencies'], { includeLocalPaths: false });
  }
  // Inspect [target.<cfg>.dependencies|dev-dependencies|build-dependencies]
  if (isPlainObject(data.target)) {
    for (const [targetCfg, targetTbl] of Object.entries(data.target)) {
      if (!isPlainObject(targetTbl)) continue;
      for (const depSec of DEP_TABLE_NAMES) {
        if (isPlainObject(targetTbl[depSec])) {
          collectDepTable(targetTbl[depSec], ['target', targetCfg, depSec]);
        }
      }
    }
  }
  // Inspect explicit single-dep subtables like [dependencies.foo]
  for (const { segments, isArray } of declaredTables) {
    if (isArray) continue;
    if (isSingleDepSubtableSegments(segments)) {
      const tbl = getNestedTable(data, segments);
      if (isPlainObject(tbl)) {
        hasDependencies = true;
        const isWorkspaceDepSubtable = segments[0] === 'workspace' && segments[1] === 'dependencies';
        if (!isWorkspaceDepSubtable && typeof tbl.path === 'string' && tbl.path.trim()) {
          localDepPaths.push(tbl.path.trim());
        }
      }
    }
    if (isPatchTableSegments(segments)) {
      const tbl = getNestedTable(data, segments);
      if (isPlainObject(tbl)) {
        if (typeof tbl.path === 'string' && tbl.path.trim()) {
          patchPaths.push(tbl.path.trim());
        }
        for (const val of Object.values(tbl)) {
          if (isPlainObject(val) && typeof val.path === 'string' && val.path.trim()) {
            patchPaths.push(val.path.trim());
          }
        }
      }
    }
  }

  // Extract package / workspace.package metadata cleanly
  const pkgObj = isPlainObject(data.package) ? data.package : null;
  const wsPkgObj = isPlainObject(wsObj?.package) ? wsObj.package : null;
  const packageName = typeof pkgObj?.name === 'string' ? pkgObj.name : null;
  const packageVersion = typeof pkgObj?.version === 'string'
    ? pkgObj.version
    : (typeof wsPkgObj?.version === 'string' ? wsPkgObj.version : null);
  const packageLicense = typeof pkgObj?.license === 'string'
    ? pkgObj.license
    : (typeof wsPkgObj?.license === 'string' ? wsPkgObj.license : null);

  // Deduplicate paths while keeping deterministic order
  const dedupe = (arr) => [...new Set(arr)];
  return {
    rel: posixRel,
    dir,
    hasWorkspaceTable,
    members: dedupe(members),
    exclude: dedupe(exclude),
    patchPaths: dedupe(patchPaths),
    localDepPaths: dedupe(localDepPaths),
    hasDependencies,
    parseError: null,
    packageName,
    packageVersion,
    packageLicense,
    declaredDeps,
  };
}

function resolveRelDir(baseDir, rawPath) {
  const cleaned = toPosix(rawPath).trim().replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return baseDir || '.';
  const joined = (!baseDir || baseDir === '.') ? cleaned : path.posix.join(baseDir, cleaned);
  const norm = path.posix.normalize(joined).replace(/\/+$/, '');
  return norm || '.';
}

function globToRegExp(globPattern) {
  let rx = '^';
  for (let i = 0; i < globPattern.length; i++) {
    const ch = globPattern[i];
    if (ch === '*') {
      if (globPattern[i + 1] === '*') {
        rx += '.*';
        i++;
      } else {
        rx += '[^/]*';
      }
    } else if (ch === '?') {
      rx += '[^/]';
    } else {
      rx += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  rx += '$';
  return new RegExp(rx);
}

function expandWorkspacePatterns(wsDir, patterns, allTomlDirs) {
  const matched = new Set();
  for (const rawPat of patterns) {
    const normPat = resolveRelDir(wsDir, rawPat);
    if (normPat.includes('*') || normPat.includes('?')) {
      const re = globToRegExp(normPat);
      for (const dir of allTomlDirs) {
        if (re.test(dir)) matched.add(dir);
      }
    } else {
      matched.add(normPat);
    }
  }
  return matched;
}

function findNearestAncestorWorkspace(dir, wsDirsSet) {
  if (!dir || dir === '.') return null;
  let cur = path.posix.dirname(dir);
  while (true) {
    if (wsDirsSet.has(cur)) return cur;
    if (cur === '.' || cur === '/' || cur === '') break;
    const next = path.posix.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return null;
}

function sha256LfNormalized(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function discoverCargoWorkspaces(absRoot, files, policy = undefined) {
  const effectivePolicy = policy === undefined ? loadPolicy(DEFAULT_POLICY_PATH) : (policy || {});
  const unlinkedExceptions = Array.isArray(effectivePolicy.unlinkedCargoManifestExceptions)
    ? effectivePolicy.unlinkedCargoManifestExceptions
    : [];

  const cleanFiles = files
    .map(toPosix)
    .filter(f => !hasIgnoredSegment(f));

  const lockFiles = cleanFiles.filter(f => path.posix.basename(f) === 'Cargo.lock').sort();
  const tomlFiles = cleanFiles.filter(f => path.posix.basename(f) === 'Cargo.toml').sort();

  const tomlByRel = new Map();
  const tomlByDir = new Map();
  const errors = [];

  for (const rel of tomlFiles) {
    let text;
    try {
      text = fs.readFileSync(path.join(absRoot, rel), 'utf8');
    } catch (err) {
      errors.push({
        rule: 'MANIFEST_PARSE_ERROR',
        source: rel,
        message: `failed to read Cargo.toml "${rel}": ${err.message}`,
      });
      continue;
    }
    const info = parseCargoTomlMeta(text, rel);
    info.sha256 = sha256LfNormalized(text);
    tomlByRel.set(rel, info);
    tomlByDir.set(info.dir, info);
    if (info.parseError) {
      errors.push({
        rule: 'MANIFEST_PARSE_ERROR',
        source: rel,
        message: `failed to parse Cargo.toml "${rel}": ${info.parseError}`,
      });
    }
  }

  const allTomlDirs = [...tomlByDir.keys()];
  const explicitWsDirs = new Set();
  const wsExcludeSets = new Map();

  for (const info of tomlByDir.values()) {
    if (info.hasWorkspaceTable) {
      explicitWsDirs.add(info.dir);
      wsExcludeSets.set(info.dir, expandWorkspacePatterns(info.dir, info.exclude, allTomlDirs));
    }
  }

  const requiredSet = new Set();
  const deferredLocks = [];

  for (const lockRel of lockFiles) {
    const lockDir = path.posix.dirname(lockRel);
    const sibTomlRel = lockDir === '.' ? 'Cargo.toml' : `${lockDir}/Cargo.toml`;
    const sibInfo = tomlByRel.get(sibTomlRel);
    if (!sibInfo) {
      errors.push({
        rule: 'ORPHAN_CARGO_LOCK',
        source: lockRel,
        message: `Cargo.lock "${lockRel}" has no sibling Cargo.toml — fail-closed`,
      });
      continue;
    }
    const ancDir = findNearestAncestorWorkspace(lockDir, explicitWsDirs);
    const excludedByAnc = ancDir ? wsExcludeSets.get(ancDir)?.has(lockDir) : false;
    if (sibInfo.hasWorkspaceTable || !ancDir || excludedByAnc) {
      requiredSet.add(sibTomlRel);
    } else {
      deferredLocks.push({ lockRel, lockDir, ancDir });
    }
  }

  // Compute transitive coverage for every required workspace:
  //   members (minus exclude) + patchPaths + transitive localDepPaths
  const coveredDirsByWs = new Map();
  const allCoveredDirs = new Set();

  for (const wsRel of requiredSet) {
    const wsInfo = tomlByRel.get(wsRel);
    if (!wsInfo) continue;
    const covered = new Set();
    const queue = [wsInfo.dir];
    covered.add(wsInfo.dir);

    const excluded = wsInfo.hasWorkspaceTable
      ? (wsExcludeSets.get(wsInfo.dir) || new Set())
      : new Set();

    const enqueueDir = (d) => {
      if (!covered.has(d)) {
        covered.add(d);
        queue.push(d);
      }
    };

    // Seed with workspace members (minus exclude)
    if (wsInfo.members.length > 0) {
      const memberDirs = expandWorkspacePatterns(wsInfo.dir, wsInfo.members, allTomlDirs);
      for (const md of memberDirs) {
        if (!excluded.has(md)) enqueueDir(md);
      }
    }

    while (queue.length > 0) {
      const curDir = queue.shift();
      allCoveredDirs.add(curDir);
      const curInfo = tomlByDir.get(curDir);
      if (!curInfo) continue;
      for (const p of curInfo.patchPaths) {
        enqueueDir(resolveRelDir(curDir, p));
      }
      for (const p of curInfo.localDepPaths) {
        enqueueDir(resolveRelDir(curDir, p));
      }
    }

    coveredDirsByWs.set(wsRel, covered);
  }

  const coveredLockfiles = [];
  for (const { lockRel, lockDir, ancDir } of deferredLocks) {
    const ancRel = ancDir === '.' ? 'Cargo.toml' : `${ancDir}/Cargo.toml`;
    const ancCovered = coveredDirsByWs.get(ancRel);
    if (requiredSet.has(ancRel) && ancCovered && ancCovered.has(lockDir)) {
      coveredLockfiles.push(lockRel);
    } else {
      errors.push({
        rule: 'UNCOVERED_CARGO_LOCK',
        source: lockRel,
        message: `Cargo.lock "${lockRel}" is not covered by ancestor workspace "${ancRel}" members, patchPaths, or transitive localDepPaths`,
      });
    }
  }

  // Every Cargo.toml with actual dependencies must be in requiredWorkspaces, covered by one,
  // or match an exact path + LF-normalized sha256 entry in policy.unlinkedCargoManifestExceptions.
  for (const info of tomlByRel.values()) {
    if (!info.hasDependencies) continue;
    if (requiredSet.has(info.rel)) continue;
    if (allCoveredDirs.has(info.dir)) continue;
    const pinnedEx = unlinkedExceptions.find(ex =>
      ex && toPosix(ex.path) === info.rel
      && typeof ex.sha256 === 'string'
      && ex.sha256.trim().toLowerCase() === info.sha256,
    );
    if (pinnedEx) continue;
    const pathMatch = unlinkedExceptions.find(ex => ex && toPosix(ex.path) === info.rel);
    const detail = pathMatch
      ? ` (pinned sha256 mismatch: expected ${pathMatch.sha256}, got ${info.sha256})`
      : '';
    errors.push({
      rule: 'UNAUDITED_CARGO_MANIFEST',
      source: info.rel,
      message: `Cargo.toml "${info.rel}" declares dependencies but is not covered by any audited Cargo workspace with a Cargo.lock${detail}`,
    });
  }

  return {
    requiredWorkspaces: [...requiredSet].sort(),
    coveredLockfiles: coveredLockfiles.sort(),
    errors,
  };
}

function parseCargoLock(text, rel) {
  const pkgs = [];
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const nameM = /^name\s*=\s*"([^"]+)"/m.exec(block);
    const verM = /^version\s*=\s*"([^"]+)"/m.exec(block);
    const licM = /^license\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameM) continue;
    pkgs.push({
      ecosystem: 'cargo',
      name: nameM[1],
      version: verM ? verM[1] : 'unknown',
      license: licM ? licM[1] : '',
      source: rel,
      hasLicenseField: Boolean(licM),
      isLockEntry: true,
    });
  }
  return pkgs;
}

function parseCargoToml(text, rel) {
  const meta = parseCargoTomlMeta(text, rel);
  if (meta.parseError) {
    return [{
      ecosystem: 'cargo',
      name: rel,
      version: '0',
      license: '',
      source: rel,
      parseError: meta.parseError,
    }];
  }
  const pkgs = [];
  const dirBase = path.posix.basename(path.posix.dirname(meta.rel));
  if (meta.packageLicense || meta.packageName) {
    pkgs.push({
      ecosystem: 'cargo',
      name: meta.packageName || (dirBase === '.' ? 'cargo-workspace' : dirBase),
      version: meta.packageVersion || 'workspace',
      license: meta.packageLicense || '',
      source: rel,
      hasLicenseField: Boolean(meta.packageLicense),
      isManifestRoot: true,
    });
  }
  for (const dep of meta.declaredDeps) {
    pkgs.push({
      ecosystem: 'cargo',
      name: dep.name,
      version: 'declared',
      license: dep.license || '',
      source: rel,
      isDev: dep.isDev,
      hasLicenseField: Boolean(dep.license),
      isDeclaredOnly: !dep.license,
    });
  }
  return pkgs;
}

function collectCargoPackages(root, files) {
  const pkgs = [];
  for (const rel of files) {
    const base = path.basename(rel);
    if (base === 'Cargo.lock') {
      pkgs.push(...parseCargoLock(fs.readFileSync(path.join(root, rel), 'utf8'), toPosix(rel)));
    } else if (base === 'Cargo.toml') {
      pkgs.push(...parseCargoToml(fs.readFileSync(path.join(root, rel), 'utf8'), toPosix(rel)));
    }
  }
  return pkgs;
}

// ───────────────────────── PEP 508 / 440 Parsing & Evaluation ─────────────────────────

function stripEnvMarker(spec) {
  let quote = null;
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === ';') {
      return spec.slice(0, i).trim();
    }
  }
  return spec.trim();
}

export function parsePythonRequirementSpec(specStr) {
  const raw = String(specStr || '').trim();
  if (!raw) return { error: 'empty Python requirement specifier' };

  const withoutMarker = stripEnvMarker(raw);
  if (!withoutMarker) return { error: `empty requirement before environment marker in "${raw}"` };

  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*(.*)$/.exec(withoutMarker);
  if (!m) {
    return { error: `unparseable Python requirement "${raw}"` };
  }

  const name = m[1];
  let rest = m[2].trim();

  // PEP 508 direct URL reference: `pkg @ https://...` or `pkg [extra] @ git+...`
  if (rest.startsWith('@')) {
    const rawUrl = rest.slice(1).trim();
    if (!rawUrl) {
      return { error: `missing URL after "@" in "${raw}"` };
    }
    return {
      name,
      version: rawUrl,
      specifiers: [],
      isExactVersion: false,
      isUnverifiedSource: true,
      rawUrl,
    };
  }

  if (!rest) {
    return {
      name,
      version: 'declared',
      specifiers: [],
      isExactVersion: false,
      isUnverifiedSource: false,
      rawUrl: null,
    };
  }

  // Allow optional surrounding parentheses around version specifiers (PEP 508)
  if (rest.startsWith('(') && rest.endsWith(')')) {
    rest = rest.slice(1, -1).trim();
  }

  const parts = rest.split(',').map(s => s.trim());
  if (parts.some(p => !p)) {
    return { error: `empty or trailing comma in PEP 440 specifier "${raw}"` };
  }

  const specifiers = [];
  for (const part of parts) {
    const sm = /^(===|==|~=|!=|<=|>=|<|>)\s*([A-Za-z0-9.*+!_-]+)$/.exec(part);
    if (!sm) {
      return { error: `invalid PEP 440 specifier clause "${part}" in "${raw}"` };
    }
    specifiers.push({ op: sm[1], version: sm[2] });
  }

  const isExactVersion = specifiers.length === 1
    && (specifiers[0].op === '==' || specifiers[0].op === '===')
    && !specifiers[0].version.includes('*');

  return {
    name,
    version: isExactVersion ? specifiers[0].version : specifiers.map(s => `${s.op}${s.version}`).join(','),
    specifiers,
    isExactVersion,
    isUnverifiedSource: false,
    rawUrl: null,
  };
}

const PEP440_RE = /^\s*v?(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d+)?)?(?:(?:[-_.]?(post|rev|r)[-_.]?(\d+)?)|-(\d+))?(?:[-_.]?(dev)[-_.]?(\d+)?)?(?:\+([A-Za-z0-9][A-Za-z0-9._-]*))?\s*$/i;

function parsePep440Version(v) {
  const m = PEP440_RE.exec(String(v || ''));
  if (!m) return null;
  const epoch = m[1] ? BigInt(m[1]) : 0n;
  const release = m[2].split('.').map(seg => BigInt(seg));

  let pre = null;
  if (m[3]) {
    const tag = m[3].toLowerCase();
    const rank = (tag === 'a' || tag === 'alpha') ? 0 : ((tag === 'b' || tag === 'beta') ? 1 : 2);
    pre = [rank, m[4] ? BigInt(m[4]) : 0n];
  }

  let post = null;
  if (m[5]) {
    post = m[6] ? BigInt(m[6]) : 0n;
  } else if (m[7]) {
    post = BigInt(m[7]);
  }

  const dev = m[8] ? (m[9] ? BigInt(m[9]) : 0n) : null;
  const local = m[10]
    ? m[10].toLowerCase().split(/[-_.]+/).map(seg => (/^\d+$/.test(seg) ? { isNum: true, val: BigInt(seg) } : { isNum: false, val: seg }))
    : null;

  return { epoch, release, pre, post, dev, local };
}

function cmpBigInt(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function compareLocal(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const sa = a[i];
    const sb = b[i];
    if (sa.isNum && sb.isNum) {
      const c = cmpBigInt(sa.val, sb.val);
      if (c !== 0) return c;
    } else if (sa.isNum !== sb.isNum) {
      // Numeric segments sort greater than non-numeric per PEP 440
      return sa.isNum ? 1 : -1;
    } else if (sa.val !== sb.val) {
      return sa.val < sb.val ? -1 : 1;
    }
  }
  return 0;
}

export function comparePep440(v1, v2, { ignoreLocal = false } = {}) {
  const a = typeof v1 === 'string' ? parsePep440Version(v1) : v1;
  const b = typeof v2 === 'string' ? parsePep440Version(v2) : v2;
  if (!a || !b) return NaN;

  const ep = cmpBigInt(a.epoch, b.epoch);
  if (ep !== 0) return ep;

  const maxRel = Math.max(a.release.length, b.release.length);
  for (let i = 0; i < maxRel; i++) {
    const ra = i < a.release.length ? a.release[i] : 0n;
    const rb = i < b.release.length ? b.release[i] : 0n;
    const c = cmpBigInt(ra, rb);
    if (c !== 0) return c;
  }

  // Phase ordering per PEP 440:
  //   0: pure dev (no pre, no post, has dev)
  //   1: pre-release (ordered by preRank, preNum, dev-before-nondev, devNum)
  //   2: final release
  //   3: post-release (ordered by postNum, dev-before-nondev, devNum)
  const phaseOf = (p) => {
    if (p.pre !== null) return 1;
    if (p.post !== null) return 3;
    if (p.dev !== null) return 0;
    return 2;
  };
  const pa = phaseOf(a);
  const pb = phaseOf(b);
  if (pa !== pb) return pa < pb ? -1 : 1;

  if (pa === 0) {
    const c = cmpBigInt(a.dev, b.dev);
    if (c !== 0) return c;
  } else if (pa === 1) {
    const r = a.pre[0] - b.pre[0];
    if (r !== 0) return r;
    const n = cmpBigInt(a.pre[1], b.pre[1]);
    if (n !== 0) return n;
    // Within the same pre-release: dev < plain < post.dev < post (per PEP 440)
    const subPhaseOf = (p) => {
      if (p.post !== null) return p.dev !== null ? 2 : 3;
      return p.dev !== null ? 0 : 1;
    };
    const sa = subPhaseOf(a);
    const sb = subPhaseOf(b);
    if (sa !== sb) return sa - sb;
    if (a.post !== null && b.post !== null) {
      const pc = cmpBigInt(a.post, b.post);
      if (pc !== 0) return pc;
    }
    if (a.dev !== null && b.dev !== null) {
      const dc = cmpBigInt(a.dev, b.dev);
      if (dc !== 0) return dc;
    }
  } else if (pa === 3) {
    const n = cmpBigInt(a.post, b.post);
    if (n !== 0) return n;
    const da = a.dev !== null ? 0 : 1;
    const db = b.dev !== null ? 0 : 1;
    if (da !== db) return da - db;
    if (a.dev !== null && b.dev !== null) {
      const dc = cmpBigInt(a.dev, b.dev);
      if (dc !== 0) return dc;
    }
  }

  return ignoreLocal ? 0 : compareLocal(a.local, b.local);
}

function matchesReleasePrefix(candidateParsed, prefixVersionStr) {
  const pref = parsePep440Version(prefixVersionStr);
  if (!candidateParsed || !pref) return false;
  if (candidateParsed.epoch !== pref.epoch) return false;
  for (let i = 0; i < pref.release.length; i++) {
    const candSeg = i < candidateParsed.release.length ? candidateParsed.release[i] : 0n;
    if (candSeg !== pref.release[i]) return false;
  }
  return true;
}

export function satisfiesSpecifier(version, spec) {
  if (!spec || typeof spec.op !== 'string' || typeof spec.version !== 'string') return false;
  const op = spec.op;
  const target = spec.version.trim();

  if (op === '===') {
    return String(version || '').trim().toLowerCase() === target.toLowerCase();
  }

  const cand = parsePep440Version(version);
  if (!cand) return false;

  if ((op === '==' || op === '!=') && target.endsWith('.*')) {
    const prefix = target.slice(0, -2);
    const matched = matchesReleasePrefix(cand, prefix);
    return op === '==' ? matched : !matched;
  }

  if (op === '~=') {
    const tgt = parsePep440Version(target);
    if (!tgt || tgt.release.length < 2) return false;
    const cmp = comparePep440(cand, tgt, { ignoreLocal: true });
    if (Number.isNaN(cmp) || cmp < 0) return false;
    const prefixParts = tgt.release.slice(0, -1).map(x => x.toString());
    const prefixStr = `${tgt.epoch > 0n ? `${tgt.epoch}!` : ''}${prefixParts.join('.')}`;
    return matchesReleasePrefix(cand, prefixStr);
  }

  const tgt = parsePep440Version(target);
  if (!tgt) return false;

  if (op === '==' || op === '!=') {
    const ignoreLocal = tgt.local === null;
    const cmp = comparePep440(cand, tgt, { ignoreLocal });
    if (Number.isNaN(cmp)) return false;
    return op === '==' ? cmp === 0 : cmp !== 0;
  }

  const cmp = comparePep440(cand, tgt, { ignoreLocal: true });
  if (Number.isNaN(cmp)) return false;
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  return false;
}

export function satisfiesAllSpecifiers(version, specs) {
  if (!Array.isArray(specs) || specs.length === 0) return true;
  return specs.every(spec => satisfiesSpecifier(version, spec));
}

// ───────────────────────── Package Collectors ─────────────────────────

function parseSpdxTerms(expr) {
  return String(expr || '')
    .replace(/[()]/g, ' ')
    .split(/\s+(?:AND|OR)\s+/i)
    .map(s => s.trim())
    .filter(Boolean);
}

function isDeniedCopyleftTerm(term, policy) {
  const upper = term.trim().toUpperCase();
  for (const exact of policy.copyleftDenyExact || []) {
    if (upper === exact.toUpperCase()) return true;
  }
  for (const prefix of policy.copyleftDenyPrefixes || []) {
    if (upper.startsWith(prefix.toUpperCase())) return true;
  }
  // Catch expressions like "STATIC-LGPL-3.0" or "GNU GPL v3"
  if (/(?:^|[^A-Z0-9])(A?GPL|LGPL)(?:[-_\s.]?\d|\b)/i.test(term)) {
    return true;
  }
  return false;
}

function isAllowedTerm(term, policy, { isDevOrVendored = false } = {}) {
  const t = term.trim();
  const allowed = new Set((policy.allowedSpdx || []).map(x => x.toLowerCase()));
  if (allowed.has(t.toLowerCase())) return true;
  if (isDevOrVendored) {
    const weak = new Set((policy.allowedWeakCopyleftInDevOrVendored || []).map(x => x.toLowerCase()));
    if (weak.has(t.toLowerCase())) return true;
  }
  return false;
}

function matchesReviewedException(pkg, policy) {
  const normName = normalizePkgName(pkg.name);
  const normLic = String(pkg.license || '').trim().toLowerCase();
  for (const ex of policy.reviewedExceptions || []) {
    if (ex.ecosystem && ex.ecosystem !== pkg.ecosystem) continue;
    if (ex.license && ex.license.trim().toLowerCase() !== normLic) continue;
    if (ex.version && String(pkg.version || '') !== String(ex.version)) continue;
    if (ex.name && normalizePkgName(ex.name) !== normName) continue;
    if (ex.namePrefix && !toPosix(pkg.source).startsWith(ex.namePrefix)) continue;
    if (ex.name || ex.namePrefix) return ex;
  }
  return null;
}

function isConcreteVersion(version) {
  const v = String(version || '').trim();
  return Boolean(v) && !['unknown', 'declared', 'workspace'].includes(v) && !/^[<>^~*=!]/.test(v);
}

function findExceptionVersionDrift(pkg, policy) {
  if (pkg.isExactVersion === false || !isConcreteVersion(pkg.version)) return null;
  const normName = normalizePkgName(pkg.name);
  for (const ex of policy.reviewedExceptions || []) {
    if (ex.ecosystem && ex.ecosystem !== pkg.ecosystem) continue;
    if (!ex.name || !ex.version) continue;
    if (normalizePkgName(ex.name) !== normName) continue;
    if (String(pkg.version) !== String(ex.version)) {
      return ex;
    }
  }
  return null;
}

function matchBannedKeyword(value, policy) {
  const normalized = normalizePkgName(value);
  if (!normalized) return null;
  for (const kw of policy.bannedPackageKeywords || []) {
    const k = normalizePkgName(kw);
    // Exact or boundary-separated PEP 503 normalized match (catches inria_3dgs / inria.3dgs / inria-3dgs)
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
    if (re.test(normalized)) return kw;
  }
  return null;
}

function evaluateLicenseExpression(licenseExpr, policy, context) {
  const raw = String(licenseExpr || '').trim();
  if (!raw || raw.toUpperCase() === 'UNKNOWN' || raw.toUpperCase() === 'MISSING') {
    return { status: 'missing', reason: 'no license metadata declared' };
  }

  // Exact match against allowedSpdx first (handles strings like "BSD 3-Clause License")
  if (isAllowedTerm(raw, policy, context)) {
    return { status: 'allowed', reason: null };
  }

  const hasOr = /\s+OR\s+/i.test(raw);
  const hasAnd = /\s+AND\s+/i.test(raw);

  if (hasOr && !hasAnd) {
    const branches = raw.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map(s => s.trim()).filter(Boolean);
    const allowedBranch = branches.find(b => isAllowedTerm(b, policy, context) && !isDeniedCopyleftTerm(b, policy));
    if (allowedBranch) {
      return { status: 'allowed', reason: `dual-license branch selected: ${allowedBranch}` };
    }
  }

  const terms = parseSpdxTerms(raw);
  const copyleftHits = terms.filter(t => isDeniedCopyleftTerm(t, policy));
  if (copyleftHits.length > 0) {
    return { status: 'denied-copyleft', reason: `copyleft license term(s) blocked: ${copyleftHits.join(', ')}` };
  }

  if (terms.length > 0 && terms.every(t => isAllowedTerm(t, policy, context))) {
    return { status: 'allowed', reason: null };
  }

  return { status: 'unapproved', reason: `license "${raw}" is not in the permissive SPDX allowlist` };
}

function collectNpmPackages(root, files) {
  const pkgs = [];
  const lockFiles = files.filter(f => path.basename(f) === 'package-lock.json');
  const pkgFiles = files.filter(f => path.basename(f) === 'package.json');

  for (const rel of lockFiles) {
    const abs = path.join(root, rel);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      pkgs.push({ ecosystem: 'npm', name: rel, version: '0', license: '', source: rel, parseError: err.message });
      continue;
    }
    if (data && typeof data.packages === 'object') {
      for (const [key, entry] of Object.entries(data.packages)) {
        if (!key || !entry || typeof entry !== 'object') continue;
        const name = entry.name || key.replace(/^.*node_modules\//, '');
        pkgs.push({
          ecosystem: 'npm',
          name,
          version: entry.version || 'unknown',
          license: typeof entry.license === 'string' ? entry.license : (entry.license?.type || ''),
          source: rel,
          isDev: Boolean(entry.dev),
          hasLicenseField: entry.license !== undefined,
        });
      }
    } else if (data && typeof data.dependencies === 'object') {
      const walkDeps = (deps) => {
        for (const [name, entry] of Object.entries(deps || {})) {
          pkgs.push({
            ecosystem: 'npm',
            name,
            version: entry?.version || 'unknown',
            license: typeof entry?.license === 'string' ? entry.license : '',
            source: rel,
            isDev: Boolean(entry?.dev),
            hasLicenseField: entry?.license !== undefined,
          });
          if (entry?.dependencies) walkDeps(entry.dependencies);
        }
      };
      walkDeps(data.dependencies);
    }
  }

  for (const rel of pkgFiles) {
    const abs = path.join(root, rel);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      pkgs.push({ ecosystem: 'npm', name: rel, version: '0', license: '', source: rel, parseError: err.message });
      continue;
    }
    if (data && data.name) {
      pkgs.push({
        ecosystem: 'npm',
        name: data.name,
        version: data.version || '0.0.0',
        license: typeof data.license === 'string' ? data.license : (data.license?.type || ''),
        source: rel,
        isDev: false,
        hasLicenseField: data.license !== undefined,
        isManifestRoot: true,
      });
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const map = data?.[field];
      if (!map || typeof map !== 'object') continue;
      for (const [depName, depSpec] of Object.entries(map)) {
        pkgs.push({
          ecosystem: 'npm',
          name: depName,
          version: String(depSpec || 'declared'),
          license: '',
          source: rel,
          isDev: field === 'devDependencies',
          hasLicenseField: false,
          isDeclaredOnly: true,
        });
      }
    }
  }

  return pkgs;
}

const SAFE_PIP_DIRECTIVE_RE = /^(?:(?:-i|--index-url|--extra-index-url|--trusted-host|--only-binary|--no-binary|--use-feature|--config-settings)(?:\s+|=)\S+|--no-index|--prefer-binary|--require-hashes|--pre|--no-deps)$/i;
const REQ_INCLUDE_RE = /^(?:-r|--requirement|-c|--constraint)(?:\s+|=)(.+)$/i;
const FIND_LINKS_RE = /^(?:-f|--find-links)(?:\s+|=)(.+)$/i;
const REMOTE_URL_RE = /^(?:(?:git|hg|svn|bzr)\+|(?:https?|file):\/\/)/i;
const EDITABLE_RE = /^(?:-e|--editable)(?:\s+|=)(.+)$/i;
const DIRECT_URL_RE = /^(?:(?:git|hg|svn|bzr)\+|(?:https?|file):\/\/|\.{1,2}\/|\/)/i;
const ARCHIVE_TARGET_RE = /\.(?:whl|tar\.gz|tar\.bz2|tgz|zip)(?:[#?].*)?$/i;

function stripPipComment(line) {
  // Per pip rules: '#' starts a comment ONLY at line start or when preceded by whitespace.
  // This preserves '#egg=...' fragments inside VCS/HTTP URLs.
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractNameFromUrlOrPath(rawTarget) {
  const target = String(rawTarget || '').trim();
  const eggM = /[#&]egg=([A-Za-z0-9._-]+)(?:\[[^\]]*\])?/i.exec(target);
  if (eggM) return eggM[1];
  const atM = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[[^\]]*\])?\s*@/.exec(target);
  if (atM) return atM[1];
  const noFrag = target.split('#')[0].split('?')[0].replace(/\/+$/, '');
  const base = noFrag.split('/').pop() || target;
  return base
    .replace(/\.git$/i, '')
    .replace(/\.(?:whl|tar\.gz|tar\.bz2|tgz|zip)$/i, '')
    || target.slice(0, 60);
}

function parseRequirementsFile(text, rel, context = null) {
  const posixRel = toPosix(rel);
  const pkgs = [];
  const absRoot = context?.absRoot ? path.resolve(context.absRoot) : null;
  const visited = context?.visited || null;
  const activeStack = context?.activeStack || null;

  // Join backslash-continued logical lines (pip behavior)
  const rawLines = text.split(/\r?\n/);
  const logicalLines = [];
  let buf = '';
  for (const rawLine of rawLines) {
    if (rawLine.endsWith('\\')) {
      buf += rawLine.slice(0, -1);
    } else {
      buf += rawLine;
      logicalLines.push(buf);
      buf = '';
    }
  }
  if (buf) logicalLines.push(buf);

  for (const logicalLine of logicalLines) {
    // Strip pip comments without trusting '# license:' annotations and without breaking '#egg='
    const withoutComment = stripPipComment(logicalLine).trim();
    if (!withoutComment) continue;

    // Strip --hash=... / --hash ... tokens
    const cleaned = withoutComment.replace(/(?:^|\s)--hash(?:=|\s+)\S+/g, ' ').trim();
    if (!cleaned) continue;

    if (SAFE_PIP_DIRECTIVE_RE.test(cleaned)) continue;

    const findLinksM = FIND_LINKS_RE.exec(cleaned);
    if (findLinksM) {
      const target = findLinksM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      if (REMOTE_URL_RE.test(target)) {
        pkgs.push({
          ecosystem: 'python',
          name: extractNameFromUrlOrPath(target),
          version: target,
          specifiers: [],
          isExactVersion: false,
          isUnverifiedSource: true,
          rawUrl: target,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
        });
      }
      continue;
    }

    const incM = REQ_INCLUDE_RE.exec(cleaned);
    if (incM) {
      const target = incM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      if (REMOTE_URL_RE.test(target)) {
        pkgs.push({
          ecosystem: 'python',
          name: extractNameFromUrlOrPath(target),
          version: target,
          specifiers: [],
          isExactVersion: false,
          isUnverifiedSource: true,
          rawUrl: target,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
        });
        continue;
      }
      if (!absRoot) {
        pkgs.push({
          ecosystem: 'python',
          name: target.slice(0, 60),
          version: 'unknown',
          specifiers: [],
          isExactVersion: false,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
          parseError: `cannot resolve included requirements file "${target}" without repository root`,
        });
        continue;
      }
      const absCurrent = path.resolve(absRoot, posixRel);
      const absTarget = path.resolve(path.dirname(absCurrent), target);
      const relFromRoot = path.relative(absRoot, absTarget);
      if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        pkgs.push({
          ecosystem: 'python',
          name: target.slice(0, 60),
          version: 'unknown',
          specifiers: [],
          isExactVersion: false,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
          parseError: `included requirements file "${target}" escapes repository root`,
        });
        continue;
      }
      if (activeStack && activeStack.has(absTarget)) {
        pkgs.push({
          ecosystem: 'python',
          name: target.slice(0, 60),
          version: 'unknown',
          specifiers: [],
          isExactVersion: false,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
          parseError: `cyclic requirements include detected for "${target}"`,
        });
        continue;
      }
      let targetStat;
      try {
        targetStat = fs.statSync(absTarget);
      } catch {
        targetStat = null;
      }
      if (!targetStat || !targetStat.isFile()) {
        pkgs.push({
          ecosystem: 'python',
          name: target.slice(0, 60),
          version: 'unknown',
          specifiers: [],
          isExactVersion: false,
          license: '',
          source: posixRel,
          hasLicenseField: false,
          isDeclaredOnly: true,
          parseError: `included requirements file "${target}" does not exist`,
        });
        continue;
      }
      if (visited && visited.has(absTarget)) continue;
      if (visited) visited.add(absTarget);
      if (activeStack) activeStack.add(absTarget);
      try {
        const incText = fs.readFileSync(absTarget, 'utf8');
        pkgs.push(...parseRequirementsFile(incText, toPosix(relFromRoot), { absRoot, visited, activeStack }));
      } finally {
        if (activeStack) activeStack.delete(absTarget);
      }
      continue;
    }

    const editM = EDITABLE_RE.exec(cleaned);
    if (editM) {
      const target = editM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      pkgs.push({
        ecosystem: 'python',
        name: extractNameFromUrlOrPath(target),
        version: target,
        specifiers: [],
        isExactVersion: false,
        isUnverifiedSource: true,
        rawUrl: target,
        license: '',
        source: posixRel,
        hasLicenseField: false,
        isDeclaredOnly: true,
      });
      continue;
    }

    if (DIRECT_URL_RE.test(cleaned) || ARCHIVE_TARGET_RE.test(cleaned)) {
      const target = cleaned.replace(/^(['"])(.*)\1$/, '$2');
      pkgs.push({
        ecosystem: 'python',
        name: extractNameFromUrlOrPath(target),
        version: target,
        specifiers: [],
        isExactVersion: false,
        isUnverifiedSource: true,
        rawUrl: target,
        license: '',
        source: posixRel,
        hasLicenseField: false,
        isDeclaredOnly: true,
      });
      continue;
    }

    const parsed = parsePythonRequirementSpec(cleaned);
    if (parsed.error) {
      pkgs.push({
        ecosystem: 'python',
        name: cleaned.slice(0, 60),
        version: 'unknown',
        specifiers: [],
        isExactVersion: false,
        license: '',
        source: posixRel,
        hasLicenseField: false,
        isDeclaredOnly: true,
        parseError: parsed.error,
      });
      continue;
    }

    pkgs.push({
      ecosystem: 'python',
      name: parsed.name,
      version: parsed.version,
      specifiers: parsed.specifiers,
      isExactVersion: parsed.isExactVersion,
      isUnverifiedSource: parsed.isUnverifiedSource,
      rawUrl: parsed.rawUrl,
      // Untrusted `# license:` comments are deliberately ignored (fail-closed)
      license: '',
      source: posixRel,
      hasLicenseField: false,
      isDeclaredOnly: true,
    });
  }
  return pkgs;
}

function parsePyprojectToml(text, rel) {
  const posixRel = toPosix(rel);
  const pkgs = [];
  let doc;
  try {
    doc = parseTomlDocument(text);
  } catch (err) {
    pkgs.push({
      ecosystem: 'python',
      name: posixRel,
      version: '0',
      license: '',
      source: posixRel,
      parseError: err.message,
    });
    return pkgs;
  }

  const { data } = doc;
  const project = isPlainObject(data.project) ? data.project : null;
  const projName = typeof project?.name === 'string'
    ? project.name
    : (path.posix.basename(path.posix.dirname(posixRel)) || 'pyproject');
  const projVer = typeof project?.version === 'string' ? project.version : 'declared';
  let projLic = '';
  if (typeof project?.license === 'string') {
    projLic = project.license;
  } else if (isPlainObject(project?.license) && typeof project.license.text === 'string') {
    projLic = project.license.text;
  }

  const pushDepString = (specStr) => {
    const parsed = parsePythonRequirementSpec(specStr);
    if (parsed.error) {
      pkgs.push({
        ecosystem: 'python',
        name: String(specStr).slice(0, 60),
        version: 'unknown',
        specifiers: [],
        isExactVersion: false,
        license: '',
        source: posixRel,
        hasLicenseField: false,
        isDeclaredOnly: true,
        parseError: parsed.error,
      });
      return;
    }
    pkgs.push({
      ecosystem: 'python',
      name: parsed.name,
      version: parsed.version,
      specifiers: parsed.specifiers,
      isExactVersion: parsed.isExactVersion,
      isUnverifiedSource: parsed.isUnverifiedSource,
      rawUrl: parsed.rawUrl,
      license: '',
      source: posixRel,
      hasLicenseField: false,
      isDeclaredOnly: true,
    });
  };

  // 1) [project].dependencies
  if (Array.isArray(project?.dependencies)) {
    for (const item of project.dependencies) {
      if (typeof item === 'string') pushDepString(item);
    }
  }

  // 2) [project.optional-dependencies].*
  const optDeps = isPlainObject(project?.['optional-dependencies']) ? project['optional-dependencies'] : null;
  if (optDeps) {
    for (const groupArr of Object.values(optDeps)) {
      if (!Array.isArray(groupArr)) continue;
      for (const item of groupArr) {
        if (typeof item === 'string') pushDepString(item);
      }
    }
  }

  // 3) [dependency-groups].* (PEP 735: string entries or { include-group = "..." } inline tables)
  const depGroups = isPlainObject(data['dependency-groups']) ? data['dependency-groups'] : null;
  if (depGroups) {
    for (const groupArr of Object.values(depGroups)) {
      if (!Array.isArray(groupArr)) continue;
      for (const item of groupArr) {
        if (typeof item === 'string') {
          pushDepString(item);
        }
        // inline tables like { include-group = "base" } are safely skipped
      }
    }
  }

  // 4) [build-system].requires (PEP 518)
  const buildSystem = isPlainObject(data['build-system']) ? data['build-system'] : null;
  if (Array.isArray(buildSystem?.requires)) {
    for (const item of buildSystem.requires) {
      if (typeof item === 'string') pushDepString(item);
    }
  }

  if (projLic || project) {
    pkgs.push({
      ecosystem: 'python',
      name: projName,
      version: projVer,
      license: projLic,
      source: posixRel,
      hasLicenseField: Boolean(projLic),
      isManifestRoot: true,
    });
  }
  return pkgs;
}

function parseDistMetadataText(text, source) {
  let name = '';
  let version = 'unknown';
  let licenseExpr = '';
  let license = '';
  const classifiers = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) break; // RFC-822 header ends at blank line
    if (rawLine.startsWith('Name:')) name = rawLine.slice(5).trim();
    else if (rawLine.startsWith('Version:')) version = rawLine.slice(8).trim();
    else if (rawLine.startsWith('License-Expression:')) licenseExpr = rawLine.slice(19).trim();
    else if (rawLine.startsWith('License:') && !license) license = rawLine.slice(8).trim();
    else if (rawLine.startsWith('Classifier:') && rawLine.includes('License')) {
      classifiers.push(rawLine.slice(11).trim());
    }
  }
  if (!name) return null;
  let resolvedLicense = licenseExpr || license;
  if (!resolvedLicense || resolvedLicense.length > 80 || /^copyright\b/i.test(resolvedLicense)) {
    const cls = classifiers.find(c => /License ::/i.test(c));
    if (cls) resolvedLicense = cls.split('::').pop().trim();
  }
  if (/^BSD License$/i.test(resolvedLicense)) resolvedLicense = 'BSD';
  if (/^MIT License$/i.test(resolvedLicense)) resolvedLicense = 'MIT';
  if (/^Apache Software License$/i.test(resolvedLicense)) resolvedLicense = 'Apache-2.0';
  return {
    ecosystem: 'python',
    name,
    version,
    license: resolvedLicense,
    source,
    hasLicenseField: Boolean(resolvedLicense),
    isInstalledMetadata: true,
  };
}

function collectPythonSitePackages(dir) {
  const pkgs = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return { pkgs, scanned: false, error: err.message };
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || (!ent.name.endsWith('.dist-info') && !ent.name.endsWith('.egg-info'))) continue;
    const metaPath = path.join(dir, ent.name, 'METADATA');
    const pkgInfoPath = path.join(dir, ent.name, 'PKG-INFO');
    const target = fs.existsSync(metaPath) ? metaPath : (fs.existsSync(pkgInfoPath) ? pkgInfoPath : null);
    if (!target) continue;
    const parsed = parseDistMetadataText(fs.readFileSync(target, 'utf8'), path.posix.join(ent.name, path.basename(target)));
    if (parsed) pkgs.push(parsed);
  }
  return { pkgs, scanned: true, error: null };
}

function probeInstalledPythonMetadata(root) {
  const venvPy = process.platform === 'win32'
    ? path.join(root, '.venv', 'Scripts', 'python.exe')
    : path.join(root, '.venv', 'bin', 'python');
  const pythonBin = fs.existsSync(venvPy) ? venvPy : null;
  if (!pythonBin) {
    return { pkgs: [], scanned: false, bin: null, reason: 'no repo .venv python found; scanned static manifests only' };
  }
  const pyCode = [
    'import importlib.metadata as m, json',
    'out = []',
    'for d in sorted(m.distributions(), key=lambda x: (x.metadata.get("Name") or "").lower()):',
    '    name = d.metadata.get("Name") or ""',
    '    le = (d.metadata.get("License-Expression") or "").strip()',
    '    lic = ((d.metadata.get("License") or "").splitlines() or [""])[0].strip()',
    '    cls = [c.split("::")[-1].strip() for c in (d.metadata.get_all("Classifier") or []) if "License ::" in c]',
    '    resolved = le or (lic if 0 < len(lic) <= 80 and not lic.lower().startswith("copyright") else (cls[0] if cls else ""))',
    '    if resolved.lower() == "bsd license": resolved = "BSD"',
    '    elif resolved.lower() == "mit license": resolved = "MIT"',
    '    elif resolved.lower() == "apache software license": resolved = "Apache-2.0"',
    '    out.append({"name": name, "version": d.version, "license": resolved})',
    'print(json.dumps(out))',
  ].join('\n');
  const r = spawnSync(pythonBin, ['-c', pyCode], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.error || r.status !== 0) {
    return { pkgs: [], scanned: false, bin: pythonBin, reason: r.error ? String(r.error.message) : (r.stderr || '').trim().slice(0, 200) };
  }
  const arr = JSON.parse(r.stdout || '[]');
  const pkgs = arr.filter(x => x.name).map(x => ({
    ecosystem: 'python',
    name: x.name,
    version: x.version,
    license: x.license,
    source: '.venv/importlib.metadata',
    hasLicenseField: Boolean(x.license),
    isInstalledMetadata: true,
  }));
  return { pkgs, scanned: true, bin: path.relative(root, pythonBin) || pythonBin, reason: null };
}

function collectPythonPackages(root, files, { pythonSitePackages = null, skipInstalledPython = false } = {}) {
  const pkgs = [];
  const absRoot = path.resolve(root);
  const visitedReqFiles = new Set();
  for (const rel of files) {
    const base = path.basename(rel);
    if (REQ_FILE_RE.test(base)) {
      const absFile = path.resolve(absRoot, rel);
      if (visitedReqFiles.has(absFile)) continue;
      visitedReqFiles.add(absFile);
      const activeStack = new Set([absFile]);
      pkgs.push(...parseRequirementsFile(fs.readFileSync(absFile, 'utf8'), rel, {
        absRoot,
        visited: visitedReqFiles,
        activeStack,
      }));
    } else if (base === 'pyproject.toml') {
      pkgs.push(...parsePyprojectToml(fs.readFileSync(path.join(absRoot, rel), 'utf8'), rel));
    }
  }
  let metaInfo = { scanned: false, bin: null, reason: 'skipped' };
  if (pythonSitePackages) {
    const siteRes = collectPythonSitePackages(pythonSitePackages);
    pkgs.push(...siteRes.pkgs);
    metaInfo = { scanned: siteRes.scanned, bin: pythonSitePackages, reason: siteRes.error };
  } else if (!skipInstalledPython) {
    const probe = probeInstalledPythonMetadata(root);
    pkgs.push(...probe.pkgs);
    metaInfo = { scanned: probe.scanned, bin: probe.bin, reason: probe.reason };
  }
  return { pkgs, metaInfo };
}

// ───────────────────────── cargo-deny Runner ─────────────────────────

export function findCargoDenyBin() {
  const exe = process.platform === 'win32' ? 'cargo-deny.exe' : 'cargo-deny';
  const probe = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (probe.status === 0) return exe;
  const fallback = path.join(os.homedir(), '.local', 'bin', exe);
  if (fs.existsSync(fallback)) {
    const fbProbe = spawnSync(fallback, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (fbProbe.status === 0) return fallback;
  }
  return null;
}

function runCargoDenyForWorkspace(cargoDenyBin, absManifest, denyToml, { offlineOnly = false } = {}) {
  const lockPath = path.join(path.dirname(absManifest), 'Cargo.lock');
  const hadLock = fs.existsSync(lockPath);
  const originalLockBuf = hadLock ? fs.readFileSync(lockPath) : null;
  try {
    const baseArgs = ['--manifest-path', absManifest, '--config', denyToml, 'check', 'bans', 'licenses'];
    let r = spawnSync(cargoDenyBin, ['--offline', ...baseArgs], {
      encoding: 'utf8',
      timeout: CARGO_DENY_TIMEOUT_MS,
      windowsHide: true,
    });
    let combined = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (
      !offlineOnly
      && r.status !== 0
      && /you are in the offline mode|offline mode \(via `--offline`\)/i.test(combined)
    ) {
      r = spawnSync(cargoDenyBin, baseArgs, {
        encoding: 'utf8',
        timeout: CARGO_DENY_TIMEOUT_MS,
        windowsHide: true,
      });
      combined = `${r.stdout || ''}\n${r.stderr || ''}`;
    }
    return {
      ok: !r.error && r.status === 0,
      error: r.error ? String(r.error.message) : null,
      status: r.status,
      output: combined.trim(),
    };
  } finally {
    // Keep scanner strictly read-only: restore pre-existing Cargo.lock bytes (or remove newly created lockfile)
    if (hadLock && originalLockBuf !== null) {
      try {
        const currentBuf = fs.existsSync(lockPath) ? fs.readFileSync(lockPath) : null;
        if (!currentBuf || Buffer.compare(originalLockBuf, currentBuf) !== 0) {
          fs.writeFileSync(lockPath, originalLockBuf);
        }
      } catch {
        // best-effort restore
      }
    } else if (!hadLock && fs.existsSync(lockPath)) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // best-effort cleanup
      }
    }
  }
}

// ───────────────────────── Main Scan Entrypoint ─────────────────────────

export function scanRepositoryLicenses(options = {}) {
  const {
    root = process.cwd(),
    policyPath = DEFAULT_POLICY_PATH,
    pythonSitePackages = null,
    skipInstalledPython = false,
    cargoDenyVerified = null,
    cargoDenyOffline = false,
  } = options;

  const absRoot = path.resolve(root);
  const policy = loadPolicy(policyPath);
  const files = walkRepoFiles(absRoot);

  const npmPkgs = collectNpmPackages(absRoot, files);
  const cargoPkgs = collectCargoPackages(absRoot, files);
  const pyResult = collectPythonPackages(absRoot, files, { pythonSitePackages, skipInstalledPython });
  const allPkgs = [...npmPkgs, ...cargoPkgs, ...pyResult.pkgs];

  const violations = [];
  const reviewedExceptions = [];
  const licenseDistribution = {};
  const byEcosystem = { npm: 0, cargo: 0, python: 0 };
  let evaluatedLicenseCount = 0;

  // Build per-directory map of exact-pinned packages from requirements*.lock files
  const lockExactPinsByDir = new Map();
  for (const p of pyResult.pkgs) {
    if (!p.isDeclaredOnly || p.parseError || p.isUnverifiedSource || !p.isExactVersion) continue;
    const base = path.posix.basename(toPosix(p.source));
    if (!REQ_LOCK_FILE_RE.test(base)) continue;
    const dir = path.posix.dirname(toPosix(p.source));
    if (!lockExactPinsByDir.has(dir)) lockExactPinsByDir.set(dir, new Map());
    const dirMap = lockExactPinsByDir.get(dir);
    const norm = normalizePkgName(p.name);
    if (!dirMap.has(norm)) dirMap.set(norm, new Set());
    dirMap.get(norm).add(String(p.version));
  }

  // Count Cargo.lock entries per workspace manifest (used when cargo-deny verifies a workspace)
  const cargoLockEntryCounts = new Map();
  for (const p of cargoPkgs) {
    if (!p.isLockEntry) continue;
    const lockRel = toPosix(p.source);
    cargoLockEntryCounts.set(lockRel, (cargoLockEntryCounts.get(lockRel) || 0) + 1);
  }

  // P1-1: Dynamic Cargo workspace discovery + fail-closed cargo-deny verification
  const cargoDiscovery = discoverCargoWorkspaces(absRoot, files, policy);
  for (const err of cargoDiscovery.errors) {
    violations.push({
      rule: err.rule,
      ecosystem: 'cargo',
      package: err.source,
      version: 'unknown',
      license: '',
      source: err.source,
      message: err.message,
    });
  }

  const verifiedWorkspaces = [];
  let cargoAuditMode = 'none';
  if (cargoDiscovery.requiredWorkspaces.length > 0) {
    if (cargoDenyVerified !== null && cargoDenyVerified !== undefined) {
      cargoAuditMode = 'external-verified';
      const verifiedInput = Array.isArray(cargoDenyVerified)
        ? cargoDenyVerified
        : String(cargoDenyVerified).split(',');
      const verifiedSet = new Set(
        verifiedInput
          .map(s => toPosix(s).trim().replace(/^\.\//, ''))
          .filter(Boolean),
      );
      for (const wsRel of cargoDiscovery.requiredWorkspaces) {
        if (verifiedSet.has(wsRel)) {
          verifiedWorkspaces.push(wsRel);
          const wsDir = path.posix.dirname(wsRel);
          const lockRel = wsDir === '.' ? 'Cargo.lock' : `${wsDir}/Cargo.lock`;
          evaluatedLicenseCount += cargoLockEntryCounts.get(lockRel) || 0;
        } else {
          violations.push({
            rule: 'UNAUDITED_CARGO_WORKSPACE',
            ecosystem: 'cargo',
            package: wsRel,
            version: 'workspace',
            license: '',
            source: wsRel,
            message: `required Cargo workspace "${wsRel}" was not included in --cargo-deny-verified`,
          });
        }
      }
    } else {
      const cargoDenyBin = findCargoDenyBin();
      if (!cargoDenyBin) {
        cargoAuditMode = 'unavailable';
        violations.push({
          rule: 'CARGO_DENY_UNAVAILABLE',
          ecosystem: 'cargo',
          package: '(cargo-deny)',
          version: '',
          license: '',
          source: absRoot,
          message: `cargo-deny is required to audit ${cargoDiscovery.requiredWorkspaces.length} Cargo workspace(s) (${cargoDiscovery.requiredWorkspaces.join(', ')}) but was not found in PATH or ~/.local/bin`,
        });
      } else {
        cargoAuditMode = 'cargo-deny';
        const repoDenyToml = path.join(absRoot, 'deny.toml');
        const denyToml = fs.existsSync(repoDenyToml) ? repoDenyToml : path.resolve(THIS_DIR, '..', 'deny.toml');
        for (const wsRel of cargoDiscovery.requiredWorkspaces) {
          const absManifest = path.join(absRoot, wsRel);
          const res = runCargoDenyForWorkspace(cargoDenyBin, absManifest, denyToml, { offlineOnly: cargoDenyOffline });
          if (res.ok) {
            verifiedWorkspaces.push(wsRel);
            const wsDir = path.posix.dirname(wsRel);
            const lockRel = wsDir === '.' ? 'Cargo.lock' : `${wsDir}/Cargo.lock`;
            evaluatedLicenseCount += cargoLockEntryCounts.get(lockRel) || 0;
          } else {
            const detail = res.error ? res.error : res.output.slice(0, 600);
            violations.push({
              rule: 'CARGO_DENY_FAILED',
              ecosystem: 'cargo',
              package: wsRel,
              version: 'workspace',
              license: '',
              source: wsRel,
              message: `cargo-deny failed for "${wsRel}" (exit=${res.status}): ${detail}`,
            });
          }
        }
      }
    }
  }

  const installedPyMap = new Map();
  for (const p of pyResult.pkgs) {
    if (p.isInstalledMetadata) installedPyMap.set(normalizePkgName(p.name), p);
  }
  const verifiedPy = policy.verifiedPythonLicenses || {};

  for (const pkg of allPkgs) {
    byEcosystem[pkg.ecosystem] = (byEcosystem[pkg.ecosystem] || 0) + 1;

    if (pkg.parseError) {
      violations.push({
        rule: 'MANIFEST_PARSE_ERROR',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: '',
        source: pkg.source,
        message: `failed to parse manifest: ${pkg.parseError}`,
      });
      continue;
    }

    // 1. Always enforce non-commercial package keyword blacklist (name AND rawUrl, PEP 503 normalized)
    const bannedKw = matchBannedKeyword(pkg.name, policy)
      || (pkg.rawUrl ? matchBannedKeyword(pkg.rawUrl, policy) : null);
    if (bannedKw) {
      violations.push({
        rule: 'BANNED_NONCOMMERCIAL_PACKAGE',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: pkg.license || '',
        source: pkg.source,
        keyword: bannedKw,
        message: `package "${pkg.name}" matches banned non-commercial keyword "${bannedKw}"`,
      });
      continue;
    }

    // 2. Fail closed on unverified editable/VCS/URL dependency sources
    if (pkg.isUnverifiedSource) {
      violations.push({
        rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: pkg.license || '',
        source: pkg.source,
        message: `${pkg.ecosystem}:${pkg.name} uses an unverified VCS/URL/editable source ("${pkg.rawUrl || pkg.version}")`,
      });
      continue;
    }

    // 3. Always fail closed on version drift for pinned reviewedExceptions BEFORE any skip branch
    const driftedEx = findExceptionVersionDrift(pkg, policy);
    if (driftedEx) {
      violations.push({
        rule: 'UNREVIEWED_EXCEPTION_VERSION_DRIFT',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: pkg.license || driftedEx.license || '',
        source: pkg.source,
        message: `${pkg.ecosystem}:${pkg.name}@${pkg.version} drifts from reviewed pinned version ${driftedEx.version} (${driftedEx.license})`,
      });
      continue;
    }

    // 4. Static Python requirements/pyproject without inline license:
    //    - Non-exact or bare declarations ONLY inherit a locked exact version when coming from a *.in file
    //      with a same-directory requirements*.lock exact pin satisfying ALL PEP 440 specifiers.
    //    - Otherwise fail closed with UNREVIEWED_NON_EXACT_VERSION.
    //    - Exact declarations resolve against installed metadata, exact pinned reviewedExceptions, or verifiedPythonLicenses.
    let resolvedPkg = pkg;
    if (pkg.ecosystem === 'python' && pkg.isDeclaredOnly && !pkg.hasLicenseField) {
      const normName = normalizePkgName(pkg.name);

      if (!pkg.isExactVersion) {
        const srcPosix = toPosix(pkg.source);
        const srcBase = path.posix.basename(srcPosix);
        const srcDir = path.posix.dirname(srcPosix);
        const lockedVersions = IN_FILE_RE.test(srcBase)
          ? lockExactPinsByDir.get(srcDir)?.get(normName)
          : null;
        const matchingLockedVer = lockedVersions
          ? [...lockedVersions].find(lv => satisfiesAllSpecifiers(lv, pkg.specifiers))
          : null;

        if (!matchingLockedVer) {
          violations.push({
            rule: 'UNREVIEWED_NON_EXACT_VERSION',
            ecosystem: pkg.ecosystem,
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: pkg.source,
            message: `python:${pkg.name} uses non-exact or unpinned specifier "${pkg.version}" without a satisfying same-directory requirements*.lock exact pin`,
          });
          continue;
        }

        resolvedPkg = {
          ...pkg,
          version: matchingLockedVer,
          isExactVersion: true,
          inheritedFromLock: true,
        };

        const inheritedDrift = findExceptionVersionDrift(resolvedPkg, policy);
        if (inheritedDrift) {
          violations.push({
            rule: 'UNREVIEWED_EXCEPTION_VERSION_DRIFT',
            ecosystem: resolvedPkg.ecosystem,
            package: resolvedPkg.name,
            version: resolvedPkg.version,
            license: resolvedPkg.license || inheritedDrift.license || '',
            source: resolvedPkg.source,
            message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} drifts from reviewed pinned version ${inheritedDrift.version} (${inheritedDrift.license})`,
          });
          continue;
        }
      }

      const installed = installedPyMap.get(normName);
      if (installed && String(installed.version) === String(resolvedPkg.version)) {
        continue;
      }
      const exMatch = (policy.reviewedExceptions || []).find(ex =>
        ex.ecosystem === 'python'
        && ex.name && normalizePkgName(ex.name) === normName
        && (!ex.version || String(resolvedPkg.version) === String(ex.version)),
      );
      if (exMatch) {
        evaluatedLicenseCount++;
        reviewedExceptions.push({
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: exMatch.license,
          source: resolvedPkg.source,
          reason: exMatch.reason,
        });
        continue;
      }
      const verified = verifiedPy[normName];
      if (verified && String(verified.version) === String(resolvedPkg.version)) {
        resolvedPkg = { ...resolvedPkg, license: verified.license, hasLicenseField: true, isDeclaredOnly: false };
      } else {
        violations.push({
          rule: 'UNVERIFIED_DEPENDENCY_LICENSE',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: '',
          source: resolvedPkg.source,
          message: `python:${resolvedPkg.name}@${resolvedPkg.version} has no verified license metadata (not installed, not in verifiedPythonLicenses or reviewedExceptions)`,
        });
        continue;
      }
    }

    // 5. License distribution & evaluation for packages carrying license metadata
    const licKey = resolvedPkg.license ? resolvedPkg.license : '(undeclared)';
    if (!resolvedPkg.isDeclaredOnly) {
      licenseDistribution[licKey] = (licenseDistribution[licKey] || 0) + 1;
    }

    const shouldRequireLicense = !resolvedPkg.isDeclaredOnly && !resolvedPkg.isLockEntry && !resolvedPkg.isManifestRoot;
    if (!resolvedPkg.hasLicenseField && !shouldRequireLicense) {
      continue;
    }
    if (!resolvedPkg.hasLicenseField && resolvedPkg.isManifestRoot) {
      continue;
    }

    evaluatedLicenseCount++;

    const exception = matchesReviewedException(resolvedPkg, policy);
    if (exception) {
      reviewedExceptions.push({
        ecosystem: resolvedPkg.ecosystem,
        package: resolvedPkg.name,
        version: resolvedPkg.version,
        license: resolvedPkg.license,
        source: resolvedPkg.source,
        reason: exception.reason,
      });
      continue;
    }

    const isDevOrVendored = Boolean(resolvedPkg.isDev) || toPosix(resolvedPkg.source).includes('/vendor/');
    const verdict = evaluateLicenseExpression(resolvedPkg.license, policy, { isDevOrVendored });
    if (verdict.status === 'allowed') continue;

    violations.push({
      rule: verdict.status === 'denied-copyleft'
        ? 'COPYLEFT_LICENSE_DENIED'
        : (verdict.status === 'missing' ? 'MISSING_LICENSE' : 'UNAPPROVED_LICENSE'),
      ecosystem: resolvedPkg.ecosystem,
      package: resolvedPkg.name,
      version: resolvedPkg.version,
      license: resolvedPkg.license || '',
      source: resolvedPkg.source,
      message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} — ${verdict.reason}`,
    });
  }

  // Fail-closed when zero packages actually had their licenses evaluated
  if (evaluatedLicenseCount === 0) {
    violations.push({
      rule: 'ZERO_PACKAGES_SCANNED',
      ecosystem: 'all',
      package: '(none)',
      version: '',
      license: '',
      source: absRoot,
      message: `scan evaluated 0 package licenses (totalPackages=${allPkgs.length}) — fail-closed to prevent fake green`,
    });
  }

  const pass = violations.length === 0;
  return {
    schemaVersion: 1,
    gate: 'license-sbom-guard',
    scannedAt: new Date().toISOString(),
    root: absRoot,
    totalPackages: allPkgs.length,
    evaluatedLicenseCount,
    byEcosystem,
    sources: {
      denyTomlPresent: fs.existsSync(path.join(absRoot, 'deny.toml')),
      pythonMetadata: pyResult.metaInfo,
    },
    cargoAudit: {
      requiredWorkspaces: cargoDiscovery.requiredWorkspaces,
      coveredLockfiles: cargoDiscovery.coveredLockfiles,
      verifiedWorkspaces,
      mode: cargoAuditMode,
    },
    licenseDistribution,
    reviewedExceptions,
    violations,
    pass,
    exitCode: pass ? EXIT_OK : EXIT_FAIL,
  };
}

function getArgValue(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0) return null;
  return args[i + 1] ?? null;
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write([
      'Usage: node scripts/license-sbom-guard.mjs [options]',
      '  --root <dir>                    Repository root to scan (default: cwd)',
      '  --policy <file>                 Policy JSON path (default: scripts/license-sbom-policy.json)',
      '  --python-site-packages <dir>    Scan .dist-info/.egg-info metadata in a specific dir',
      '  --skip-installed-python         Do not invoke .venv python importlib.metadata',
      '  --list-cargo-workspaces         Print discovered standalone Cargo workspace manifests (one per line) and exit',
      '  --cargo-deny-verified <paths>   Comma-separated Cargo manifests already verified by cargo-deny',
      '  --cargo-deny-offline            Do not retry cargo-deny without --offline',
      '  --json                          Print machine-readable SBOM JSON to stdout',
      '  --out <file>                    Write SBOM JSON summary to file',
    ].join('\n') + '\n');
    return EXIT_OK;
  }

  const root = getArgValue(args, '--root') || process.cwd();
  const policyPath = getArgValue(args, '--policy') || DEFAULT_POLICY_PATH;
  const pythonSitePackages = getArgValue(args, '--python-site-packages');
  const outFile = getArgValue(args, '--out');
  const jsonOut = args.includes('--json');
  const skipInstalledPython = args.includes('--skip-installed-python');
  const listCargoWorkspaces = args.includes('--list-cargo-workspaces');
  const cargoDenyOffline = args.includes('--cargo-deny-offline');
  const cargoDenyVerified = args.includes('--cargo-deny-verified')
    ? (getArgValue(args, '--cargo-deny-verified') ?? '')
    : null;

  if (!fs.existsSync(root)) {
    process.stderr.write(`Error: root directory does not exist: ${root}\n`);
    return EXIT_USAGE;
  }

  if (listCargoWorkspaces) {
    const absRoot = path.resolve(root);
    const policy = loadPolicy(policyPath);
    const files = walkRepoFiles(absRoot);
    const discovery = discoverCargoWorkspaces(absRoot, files, policy);
    if (discovery.errors.length > 0 || discovery.requiredWorkspaces.length === 0) {
      if (discovery.errors.length === 0) {
        process.stderr.write(`Error: no Cargo workspaces discovered under ${absRoot}\n`);
      } else {
        for (const err of discovery.errors) {
          process.stderr.write(`Error [${err.rule}] ${err.source}: ${err.message}\n`);
        }
      }
      return EXIT_FAIL;
    }
    for (const ws of discovery.requiredWorkspaces) {
      process.stdout.write(`${ws}\n`);
    }
    return EXIT_OK;
  }

  const report = scanRepositoryLicenses({
    root,
    policyPath,
    pythonSitePackages,
    skipInstalledPython,
    cargoDenyVerified,
    cargoDenyOffline,
  });

  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  if (outFile) {
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(path.resolve(outFile), jsonText, 'utf8');
  }

  if (jsonOut) {
    process.stdout.write(jsonText);
  } else {
    process.stdout.write(
      `[license-sbom-guard] ${report.pass ? 'PASS' : 'FAIL'} ` +
      `total=${report.totalPackages} evaluated=${report.evaluatedLicenseCount} ` +
      `(npm=${report.byEcosystem.npm}, cargo=${report.byEcosystem.cargo}, python=${report.byEcosystem.python}) ` +
      `cargoWorkspaces=${report.cargoAudit.verifiedWorkspaces.length}/${report.cargoAudit.requiredWorkspaces.length} ` +
      `exceptions=${report.reviewedExceptions.length} violations=${report.violations.length}\n`,
    );
    for (const v of report.violations) {
      process.stdout.write(`  - [${v.rule}] ${v.ecosystem}:${v.package}@${v.version} (${v.source}): ${v.message}\n`);
    }
  }
  return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
