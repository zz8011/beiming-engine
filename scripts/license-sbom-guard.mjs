#!/usr/bin/env node
// 北冥公仓统一许可证 SBOM 红灯门禁扫描器（MIT，零外部依赖）。
// 入口门面：实际审计职责拆分至 scripts/sbom/*.mjs。
// 退出码：0 通过；4 命中红灯违规或 0 样本；2 用法错误；1 内部错误。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_POLICY_PATH,
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  IN_FILE_RE,
  REQ_LOCK_FILE_RE,
  SCRIPTS_DIR,
  loadPolicy,
  normalizePkgName,
  toPosix,
  hasSymlinkComponent,
  isPathWithinRoot,
  sha256LfNormalized,
} from './sbom/common.mjs';
import {
  collectCargoPackages,
  discoverCargoWorkspaces,
  findCargoDenyBin,
  runCargoDenyForWorkspace,
} from './sbom/cargo-audit.mjs';
import { auditDenyToml } from './sbom/deny-toml-audit.mjs';
import { DEFAULT_SOURCE_SCAN_EXT_RE, walkRepoFiles } from './sbom/fs-walk.mjs';
import { collectNpmPackages } from './sbom/js-audit.mjs';
import { parseNpmSemver, satisfiesNpmSemverRange } from './sbom/semver.mjs';
import {
  evaluateLicenseExpression,
  findExceptionVersionDrift,
  matchBannedKeyword,
  matchesReviewedException,
} from './sbom/policy-eval.mjs';
import {
  collectPythonPackages,
  comparePep440,
  parsePythonRequirementSpec,
  satisfiesAllSpecifiers,
  satisfiesSpecifier,
} from './sbom/python-audit.mjs';

export {
  comparePep440,
  discoverCargoWorkspaces,
  findCargoDenyBin,
  loadPolicy,
  parsePythonRequirementSpec,
  satisfiesAllSpecifiers,
  satisfiesSpecifier,
};

// 永久禁商用/GPL/闭源 8 颗黑名单（不可被政策例外豁免；BlendLuxCore 严禁误杀 Apache-2.0 核心 LuxCore / pyluxcore）。
const bl = (id, rule, re, pkgNames, note) => Object.freeze({ id, rule, re, pkgNames: Object.freeze(pkgNames), note });
export const PERMANENT_COMMERCIAL_BLACKLIST = Object.freeze([
  bl('ubisoft-chord', 'BANNED_NONCOMMERCIAL_PACKAGE', /ubisoft(?:\/|[-_.\s]+)ubisoft[-_.\s]+laforge[-_.\s]+chord|ubisoft[-_.\s]+laforge[-_.\s]+chord|ubisoft[-_.\s]+chord/i, ['ubisoft-laforge-chord', 'ubisoft-chord'], 'Ubisoft CHORD: Research-Only Copyleft'),
  bl('nvlabs-nvdiffrast', 'BANNED_NONCOMMERCIAL_PACKAGE', /nvlabs\/nvdiffrast|(?<![a-z0-9])nvdiffrast(?![a-z0-9])/i, ['nvdiffrast'], 'NVlabs Nvdiffrast: Nvidia Source Code License §3.3'),
  bl('ic-light', 'BANNED_NONCOMMERCIAL_PACKAGE', /lllyasviel\/ic[-_.\s]*light|(?<![a-z0-9])ic[-_.\s]*light(?![a-z0-9])|bria[-_.\s]*rmbg[-_.\s]*1[._-]?4/i, ['ic-light', 'iclight', 'bria-rmbg-1-4', 'bria-rmbg-1.4'], 'IC-Light: missing weights license + non-commercial BRIA RMBG 1.4'),
  bl('supermat', 'BANNED_NONCOMMERCIAL_PACKAGE', /(?:hyj542682306|oyiya)\/supermat|(?<![a-z0-9])super[-_.]?mat(?![a-z0-9])/i, ['supermat', 'super-mat'], 'SuperMat: derived from SD 2.1 (Open RAIL++-M)'),
  bl('materialanything', 'BANNED_NONCOMMERCIAL_PACKAGE', /3dtopia\/materialanything|xanderhuang\/material_estimator|(?<![a-z0-9])material[-_.]?anything(?![a-z0-9])|(?<![a-z0-9])material_estimator(?![a-z0-9])/i, ['materialanything', 'material-anything', 'material-estimator'], 'MaterialAnything: derived from SD 2.1 (Open RAIL++-M)'),
  bl('blendluxcore', 'COPYLEFT_LICENSE_DENIED', /luxcorerender\/blendluxcore|(?<![a-z0-9])blend[-_.]?lux[-_.]?core(?![a-z0-9])/i, ['blendluxcore', 'blend-luxcore', 'blend-lux-core'], 'BlendLuxCore: GPL-3.0 addon (Apache-2.0 LuxCore/pyluxcore allowed)'),
  bl('gatling', 'COPYLEFT_LICENSE_DENIED', /pablode\/gatling|(?<![a-z0-9])hd[-_.]?gatling(?![a-z0-9_])|\b(?:from|require|import|extern\s+crate)\s*(?:\(\s*)?['"`]?gatling(?![a-z0-9_])|\buse\s+(?:::)?(?:[a-z0-9_]+::)*gatling(?![a-z0-9_])/i, ['gatling', 'hdgatling', 'hd-gatling'], 'Gatling / hdGatling: GPL-3.0'),
  bl('amd-radeonprorendersdk', 'BANNED_NONCOMMERCIAL_PACKAGE', /gpuopen-librariesandsdks\/radeonprorendersdk|(?<![a-z0-9])radeon[-_.\s]*pro[-_.\s]*render[-_.\s]*sdk(?![a-z0-9])/i, ['radeonprorendersdk', 'radeon-pro-render-sdk', 'amd-radeonprorendersdk'], 'AMD RadeonProRenderSDK: precompiled proprietary Tahoe/Northstar kernels'),
]);

const GATLING_UNAMBIGUOUS_RE = /pablode\/gatling|(?<![a-z0-9])hd[-_.]?gatling(?![a-z0-9_])/i;
const POLICY_DEFINITION_ALLOWLIST_PATHS = new Set([
  'scripts/license-sbom-guard.mjs',
  'scripts/license-sbom-policy.json',
]);
// Construct allowlisted test paths via path.posix.join so TIA string-literal scan does not bind SBOM guard to unrelated test shards.
const LICENSE_GATE_TEST_ALLOWLIST_PATHS = new Set([
  path.posix.join('tests', 'comp', 'license-sbom-guard.test.mjs'),
  path.posix.join('tools', 'lookdev-spectral', 'test', 'cli.test.mjs'),
  path.posix.join('tools', 'lookdev-spectral', 'test', 'license-gate.test.mjs'),
]);
const DENY_LIST_POLICY_FILES = new Set(['deny.toml', 'tools/lookdev-spectral/license-audit.mjs']);
export const SOURCE_SCAN_EXT_RE = DEFAULT_SOURCE_SCAN_EXT_RE;
const JS_COMMENTS_RE = /\/\*[\s\S]*?\*\/|(?<![:\\])\/\/[^\n]*/g;
const MULTILINE_IMPORT_RE = /\b(?:require\s*\(|import(?:\s*\(|\s+(?:[^;]+?\s+from)?)|from)\s*(?:\(\s*)?['"`]?([^'"`\s;,)]+)/gi;
const PY_EXT_RE = /\.pyi?$/i;
const RUST_EXT_RE = /\.rs$/i;
const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUST_IMPORT_RE = /(?<=^|[\n;{}[\]])[ \t\n]*(?:pub(?:\s*\([^)]*\))?\s+)?(?:use\s+(?:::)?([A-Za-z0-9_:{},\s*]+)|extern\s+crate\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?)\s*;/g;
const RUST_USE_SKIP = new Set(['as', 'self', 'super', 'crate', '*']);
const RUST_CHAR_LIT_RE = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/;

function stripPyComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '\\') i++; else if (ch === q) q = null; }
    else if (ch === '\'' || ch === '"') q = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function countPyParenDelta(line) {
  let delta = 0, q = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '\\') i++; else if (ch === q) q = null; }
    else if (ch === '\'' || ch === '"') q = ch;
    else if (ch === '(') delta++;
    else if (ch === ')') delta--;
  }
  return delta;
}

function collectPythonImportTargets(rawText) {
  const hits = [], rawLines = rawText.split(/\r\n|\r|\n|\u2028|\u2029/);
  const pushTarget = (mod, lineNo) => { if (PY_IDENT_RE.test(mod)) hits.push({ target: mod, lineNo }); };
  const parseLine = (line, lineNo) => {
    for (const stmt of line.split(';')) {
      const mFrom = /^\s*from\s+(?:(\.+)(?:([A-Za-z_][A-Za-z0-9_.]*))?|([A-Za-z_][A-Za-z0-9_.]*))\s+import\s+(.+)$/i.exec(stmt);
      if (mFrom) {
        const modPath = mFrom[2] || mFrom[3] || '';
        for (const seg of modPath.split('.')) pushTarget(seg.trim(), lineNo);
        for (const part of mFrom[4].replace(/[()]/g, '').split(',')) {
          const item = part.trim().split(/\s+as\s+/i)[0].trim();
          if (item && item !== '*') pushTarget(item, lineNo);
        }
        continue;
      }
      const mImp = /^\s*import\s+(.+)$/i.exec(stmt);
      if (mImp) {
        for (const part of mImp[1].split(',')) {
          const modPath = part.trim().split(/\s+as\s+/i)[0].trim();
          for (const seg of modPath.split('.')) pushTarget(seg.trim(), lineNo);
        }
      }
    }
  };
  let buf = '', startLine = 1, parenDepth = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const s = stripPyComment(rawLines[i]);
    if (!buf) startLine = i + 1;
    const continued = /\\\s*$/.test(s);
    const piece = continued ? `${s.replace(/\\\s*$/, '')} ` : `${s} `;
    const candidate = `${buf}${piece}`;
    if (buf.length > 0 || /(?:^|;)\s*(?:from|import)\b/i.test(s)) {
      parenDepth = Math.max(0, parenDepth + countPyParenDelta(s));
      if (continued || parenDepth > 0) { buf = candidate; continue; }
    } else {
      parenDepth = 0;
      if (continued) { buf = candidate; continue; }
    }
    const line = candidate.trim();
    buf = '';
    parenDepth = 0;
    if (line) parseLine(line, startLine);
  }
  if (buf.trim()) parseLine(buf.trim(), startLine);
  return hits;
}

function stripRustCommentsAndStrings(rawText) {
  const src = rawText.replace(/\r\n|\r|\u2028|\u2029/g, '\n');
  let out = '';
  const isIdent = (c) => Boolean(c && /[A-Za-z0-9_]/.test(c));
  for (let i = 0; i < src.length; ) {
    const ch = src[i], next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      out += ' ';
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth++; i += 2; }
        else if (src[i] === '*' && src[i + 1] === '/') { depth--; i += 2; }
        else { if (src[i] === '\n') out += '\n'; i++; }
      }
      continue;
    }
    const prevIdent = i > 0 && isIdent(src[i - 1]);
    if (!prevIdent && ((ch === 'r') || ((ch === 'b' || ch === 'c') && next === 'r'))) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < src.length && src[j] === '#') { hashes++; j++; }
      if (src[j] === '"') {
        out += '""';
        i = j + 1;
        while (i < src.length) {
          if (src[i] === '"' && src.slice(i + 1, i + 1 + hashes) === '#'.repeat(hashes)) {
            i += 1 + hashes;
            break;
          }
          if (src[i] === '\n') out += '\n';
          i++;
        }
        continue;
      }
    }
    if (ch === '"' || (!prevIdent && (ch === 'b' || ch === 'c') && next === '"')) {
      out += '""';
      i += ch === '"' ? 1 : 2;
      while (i < src.length) {
        if (src[i] === '\\') { if (src[i + 1] === '\n') out += '\n'; i += 2; continue; }
        if (src[i] === '"') { i++; break; }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      continue;
    }
    if (ch === '\'' || (!prevIdent && ch === 'b' && next === '\'')) {
      const start = ch === '\'' ? i : i + 1;
      const mChar = RUST_CHAR_LIT_RE.exec(src.slice(start));
      if (mChar) { out += '\'\''; i = start + mChar[0].length; continue; }
    }
    out += ch;
    i++;
  }
  return out;
}

function matchPermanentBlacklist(candidates, pkgNames = []) {
  const normPkgs = pkgNames.filter(Boolean).map(normalizePkgName);
  const textList = candidates.filter(c => typeof c === 'string' && c.length > 0);
  for (const item of PERMANENT_COMMERCIAL_BLACKLIST) {
    if (normPkgs.some(n => item.pkgNames.includes(n)) || textList.some(c => item.re.test(c))) {
      return item;
    }
  }
  return null;
}

function isPolicyDenyLine(rel, trimmed) {
  if (!DENY_LIST_POLICY_FILES.has(rel)) return false;
  if (rel === 'deny.toml') {
    return trimmed === '# - 显式拒绝任何 GPL / LGPL / AGPL 及非商用雷区 crate（nvdiffrast / nvdiffrec / smplx / smpl / gvhmr / meshanything / partpacker / inria-3dgs）。'
      || /^\{\s*crate\s*=\s*"nvdiffrast"\s*,\s*reason\s*=\s*"[^"]*"\s*\},?$/.test(trimmed);
  }
  return trimmed === '// 记录里的写法千差万别（Non-Commercial / noncommercial），统一成连字符分词后按整词匹配，避免 "specific light" 误撞 ic-light'
    || /^'ubisoft-chord',\s*'nvdiffrast',\s*'ic-light',\s*'supermat',\s*'materialanything',\s*'blendluxcore',\s*'gatling',?$/.test(trimmed);
}

/**
 * 原始源码与跨行 require/import 黑名单直扫（仅对明确登记的门禁单测路径豁免、符号链接/不可读 fail-closed）。
 * 覆盖 .py/.pyi/.mjs/.cjs/.js/.ts/.tsx/.sh/.bash/.zsh/.go/.rs/.yaml/.yml/.toml/.json，并拦截跨行/反引号/注释/多导入绕过。
 */
export function scanSourceForBlacklist(filePath, root) {
  const rel = toPosix(path.relative(root, filePath));
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      return {
        scanned: 1,
        violations: [{
          rule: 'SYMLINK_MANIFEST_DENIED',
          ecosystem: 'source',
          package: rel,
          version: '',
          license: 'SYMLINK',
          source: rel,
          message: `source-scanned file "${rel}" must not be a symbolic link (source_symlink_not_allowed)`,
        }],
      };
    }
  } catch (err) {
    return {
      scanned: 1,
      violations: [{
        rule: 'UNREADABLE_SOURCE_FILE',
        ecosystem: 'source',
        package: rel,
        version: '',
        license: 'UNREADABLE',
        source: rel,
        message: `failed to lstat source file "${rel}": ${err?.code || err?.message || 'IO_ERROR'}`,
      }],
    };
  }
  if (POLICY_DEFINITION_ALLOWLIST_PATHS.has(rel) || LICENSE_GATE_TEST_ALLOWLIST_PATHS.has(rel)) {
    return { scanned: 0, violations: [] };
  }
  let txt;
  try {
    txt = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return {
      scanned: 1,
      violations: [{
        rule: 'UNREADABLE_SOURCE_FILE',
        ecosystem: 'source',
        package: rel,
        version: '',
        license: 'UNREADABLE',
        source: rel,
        message: `failed to read source file "${rel}": ${err?.code || err?.message || 'IO_ERROR'}`,
      }],
    };
  }
  const violations = [];
  const seen = new Set();
  const pushHit = (item, lineNo, detail = '') => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    violations.push({
      rule: item.rule,
      ecosystem: 'source',
      package: item.id,
      blacklistId: item.id,
      version: '',
      license: 'BLACKLISTED',
      source: rel,
      message: `${item.note} (${detail ? `${detail}, ` : ''}line ${lineNo})`,
    });
  };
  const isRust = RUST_EXT_RE.test(rel);
  const itemReForFile = (item) => (isRust && item.id === 'gatling' ? GATLING_UNAMBIGUOUS_RE : item.re);
  const lines = txt.split(/\r\n|\r|\n|\u2028|\u2029/);
  const keptLines = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || isPolicyDenyLine(rel, trimmed)) continue;
    keptLines.push({ lineNo: i + 1, text: trimmed });
    for (const item of PERMANENT_COMMERCIAL_BLACKLIST) {
      if (itemReForFile(item).test(trimmed)) pushHit(item, i + 1);
    }
  }
  if (seen.size < PERMANENT_COMMERCIAL_BLACKLIST.length && keptLines.length > 0) {
    const joined = keptLines.map(entry => entry.text).join('\n');
    const collapsed = joined.replace(/\s+/g, ' ');
    const decommented = joined.replace(JS_COMMENTS_RE, ' ').replace(/\s+/g, ' ');
    for (const item of PERMANENT_COMMERCIAL_BLACKLIST) {
      const re = itemReForFile(item);
      if (!seen.has(item.id) && (re.test(collapsed) || re.test(decommented))) {
        pushHit(item, 1, 'multiline');
      }
    }
    const lineAt = (src, idx) => src.slice(0, idx).split('\n').length - 1;
    const scanTargets = (targets, lineNo, detail) => {
      for (const rawTarget of targets) {
        const target = rawTarget.trim();
        if (!target) continue;
        const hit = matchPermanentBlacklist([target], [target]);
        if (hit && !seen.has(hit.id)) pushHit(hit, lineNo, detail);
      }
    };
    if (!isRust) {
      for (const src of [joined, decommented]) {
        MULTILINE_IMPORT_RE.lastIndex = 0;
        let m;
        while ((m = MULTILINE_IMPORT_RE.exec(src)) !== null) {
          scanTargets([m[1]], keptLines[lineAt(src, m.index)]?.lineNo ?? 1, 'multiline-import');
        }
      }
    }
    if (PY_EXT_RE.test(rel)) {
      for (const { target, lineNo } of collectPythonImportTargets(txt)) scanTargets([target], lineNo, 'python-multi-import');
    }
    if (isRust) {
      const rustCode = stripRustCommentsAndStrings(txt);
      RUST_IMPORT_RE.lastIndex = 0;
      let rm;
      while ((rm = RUST_IMPORT_RE.exec(rustCode)) !== null) {
        const segs = (rm[1] ?? rm[2] ?? '').split(/[,{}]+/).map(p => p.trim().replace(/\s+as\s+[A-Za-z_][A-Za-z0-9_]*$/i, ''))
          .flatMap(p => p.split(/\s+/)).flatMap(t => t.split('::')).map(s => s.trim()).filter(s => s && !RUST_USE_SKIP.has(s.toLowerCase()));
        const offset = rm.index + Math.max(0, rm[0].search(/\S/));
        const matchLine = rustCode.slice(0, offset).split('\n').length;
        scanTargets(segs, matchLine, 'rust-import');
      }
    }
  }
  return { scanned: 1, violations };
}

const GLOB_META_RE = /[*?[]/;

function tokenizeGlobSegment(segment) {
  const tokens = [];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '*') {
      if (tokens.length === 0 || tokens[tokens.length - 1].type !== 'star') {
        tokens.push({ type: 'star' });
      }
      continue;
    }
    if (ch === '?') {
      tokens.push({ type: 'qmark' });
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      let negated = false;
      if (j < segment.length && (segment[j] === '!' || segment[j] === '^')) {
        negated = true;
        j++;
      }
      const ranges = [];
      let closed = false;
      const startContent = j;
      while (j < segment.length) {
        if (segment[j] === ']' && j > startContent) {
          closed = true;
          break;
        }
        const lo = segment[j];
        if (j + 2 < segment.length && segment[j + 1] === '-' && segment[j + 2] !== ']') {
          const hi = segment[j + 2];
          if (lo > hi) {
            return { error: `invalid character range "${lo}-${hi}" in glob segment "${segment}"` };
          }
          ranges.push([lo, hi]);
          j += 3;
        } else {
          ranges.push([lo, lo]);
          j++;
        }
      }
      if (!closed || ranges.length === 0) {
        return { error: `unclosed or empty character class in glob segment "${segment}"` };
      }
      tokens.push({ type: 'class', negated, ranges });
      i = j;
      continue;
    }
    tokens.push({ type: 'lit', ch });
  }
  return { tokens };
}

function matchGlobAtom(atom, ch) {
  if (atom.type === 'lit') return ch === atom.ch;
  if (atom.type === 'qmark') return true;
  if (atom.type === 'class') {
    let hit = false;
    for (const [lo, hi] of atom.ranges) {
      if (ch >= lo && ch <= hi) {
        hit = true;
        break;
      }
    }
    return atom.negated ? !hit : hit;
  }
  return false;
}

// Iterative two-pointer glob matcher: O(tokens * len) worst-case, zero regex / ReDoS risk.
function matchGlobSegment(tokens, name) {
  let ti = 0;
  let ni = 0;
  let starTi = -1;
  let starNi = -1;
  while (ni < name.length) {
    if (ti < tokens.length && tokens[ti].type === 'star') {
      starTi = ti++;
      starNi = ni;
    } else if (ti < tokens.length && matchGlobAtom(tokens[ti], name[ni])) {
      ti++;
      ni++;
    } else if (starTi >= 0) {
      ti = starTi + 1;
      ni = ++starNi;
    } else {
      return false;
    }
  }
  while (ti < tokens.length && tokens[ti].type === 'star') ti++;
  return ti === tokens.length;
}

function expandPep639LicenseFiles(absRoot, realRoot, resolvedPkg, srcPosix, patterns, violations) {
  const projectDir = path.resolve(absRoot, path.dirname(srcPosix));
  const matchedSet = new Set();

  const fail = (rule, pattern, message) => {
    violations.push({
      rule,
      ecosystem: resolvedPkg.ecosystem,
      package: resolvedPkg.name,
      version: resolvedPkg.version,
      license: `license-file:${pattern}`,
      source: srcPosix,
      message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-files pattern "${pattern}" ${message}`,
    });
    return { ok: false, files: [] };
  };

  for (const rawPattern of patterns) {
    const pattern = String(rawPattern || '');
    if (!pattern || pattern.includes('\0')) {
      return fail('UNAPPROVED_LICENSE', pattern, 'is empty or contains a NUL byte');
    }
    if (pattern.includes('\\')) {
      return fail('UNAPPROVED_LICENSE', pattern, 'contains disallowed backslash separator');
    }
    if (pattern.startsWith('/') || /^[A-Za-z]:/.test(pattern)) {
      return fail('SYMLINK_MANIFEST_DENIED', pattern, 'must be a relative path inside the project directory');
    }
    if (pattern.endsWith('/')) {
      return fail('UNAPPROVED_LICENSE', pattern, 'must match files, not end with "/"');
    }
    const rawSegs = pattern.split('/');
    if (rawSegs.some(s => s === '..')) {
      return fail('SYMLINK_MANIFEST_DENIED', pattern, 'contains disallowed ".." path traversal segment');
    }
    if (rawSegs.some(s => s === '')) {
      return fail('UNAPPROVED_LICENSE', pattern, 'contains empty path segment');
    }
    const cleanSegs = rawSegs.filter(s => s !== '.');
    if (cleanSegs.length === 0) {
      return fail('UNAPPROVED_LICENSE', pattern, 'resolves to an empty path');
    }

    // Literal path (no glob metacharacters): pass straight to validateDeclaredLicenseFiles.
    if (!GLOB_META_RE.test(cleanSegs.join('/'))) {
      matchedSet.add(cleanSegs.join('/'));
      continue;
    }

    const parsedSegs = [];
    for (const seg of cleanSegs) {
      if (seg === '**') {
        if (parsedSegs.length === 0 || parsedSegs[parsedSegs.length - 1].kind !== 'globstar') {
          parsedSegs.push({ kind: 'globstar' });
        }
      } else if (GLOB_META_RE.test(seg)) {
        const tok = tokenizeGlobSegment(seg);
        if (tok.error) {
          return fail('UNAPPROVED_LICENSE', pattern, `is invalid: ${tok.error}`);
        }
        parsedSegs.push({ kind: 'glob', tokens: tok.tokens });
      } else {
        parsedSegs.push({ kind: 'lit', value: seg });
      }
    }

    const patternMatches = [];
    const visitedStates = new Set();
    let walkError = null;

    const verifyDirSafe = (curAbs) => {
      const check = hasSymlinkComponent(absRoot, curAbs);
      if (!check.ok) {
        if (check.isSymlink || /escapes/.test(check.reason)) {
          walkError = { rule: 'SYMLINK_MANIFEST_DENIED', message: `rejected during expansion: ${check.reason}` };
          return { ok: false, missing: false };
        }
        if (check.missing) return { ok: false, missing: true };
        walkError = { rule: 'MISSING_LICENSE', message: `failed directory check: ${check.reason}` };
        return { ok: false, missing: false };
      }
      if (!check.stat.isDirectory()) return { ok: false, missing: true };
      let realCur;
      try {
        realCur = fs.realpathSync(curAbs);
      } catch (err) {
        walkError = { rule: 'MISSING_LICENSE', message: `failed realpath check (${err?.code || 'error'})` };
        return { ok: false, missing: false };
      }
      if (!isPathWithinRoot(realCur, realRoot)) {
        walkError = { rule: 'SYMLINK_MANIFEST_DENIED', message: 'resolves outside repository root' };
        return { ok: false, missing: false };
      }
      return { ok: true, missing: false };
    };

    const walk = (relDir, segIdx) => {
      if (walkError || segIdx >= parsedSegs.length) return;
      const stateKey = `${segIdx}:${relDir}`;
      if (visitedStates.has(stateKey)) return;
      visitedStates.add(stateKey);

      const seg = parsedSegs[segIdx];
      const isLast = segIdx === parsedSegs.length - 1;
      const curAbs = relDir ? path.join(projectDir, relDir) : projectDir;
      const dirSafe = verifyDirSafe(curAbs);
      if (!dirSafe.ok) return;

      if (seg.kind === 'lit') {
        const childRel = relDir ? `${relDir}/${seg.value}` : seg.value;
        const childAbs = path.join(curAbs, seg.value);
        const childCheck = hasSymlinkComponent(absRoot, childAbs);
        if (!childCheck.ok) {
          if (childCheck.isSymlink || /escapes/.test(childCheck.reason)) {
            walkError = { rule: 'SYMLINK_MANIFEST_DENIED', message: `matched symlink or escaping path "${childRel}"` };
          }
          return;
        }
        if (isLast) {
          if (childCheck.stat.isFile()) patternMatches.push(childRel);
        } else if (childCheck.stat.isDirectory()) {
          walk(childRel, segIdx + 1);
        }
        return;
      }

      if (seg.kind === 'globstar') {
        if (!isLast) {
          walk(relDir, segIdx + 1);
          if (walkError) return;
        }
        let entries;
        try {
          entries = fs.readdirSync(curAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
        } catch (err) {
          walkError = { rule: 'MISSING_LICENSE', message: `failed to read directory (${err?.code || 'error'})` };
          return;
        }
        for (const ent of entries) {
          const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
          if (ent.isSymbolicLink()) {
            walkError = { rule: 'SYMLINK_MANIFEST_DENIED', message: `encountered symlink "${childRel}" during recursive expansion` };
            return;
          }
          if (ent.isDirectory()) {
            walk(childRel, segIdx);
            if (walkError) return;
          } else if (isLast && ent.isFile()) {
            patternMatches.push(childRel);
          }
        }
        return;
      }

      let entries;
      try {
        entries = fs.readdirSync(curAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
      } catch (err) {
        walkError = { rule: 'MISSING_LICENSE', message: `failed to read directory (${err?.code || 'error'})` };
        return;
      }
      for (const ent of entries) {
        if (!matchGlobSegment(seg.tokens, ent.name)) continue;
        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.isSymbolicLink()) {
          walkError = { rule: 'SYMLINK_MANIFEST_DENIED', message: `matched symlink "${childRel}"` };
          return;
        }
        if (isLast) {
          if (ent.isFile()) patternMatches.push(childRel);
        } else if (ent.isDirectory()) {
          walk(childRel, segIdx + 1);
          if (walkError) return;
        }
      }
    };

    walk('', 0);
    if (walkError) {
      return fail(walkError.rule, pattern, walkError.message);
    }
    if (patternMatches.length === 0) {
      return fail('MISSING_LICENSE', pattern, 'matched 0 files');
    }
    for (const m of patternMatches) matchedSet.add(m);
  }

  return { ok: true, files: [...matchedSet].sort() };
}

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
  const realRoot = fs.realpathSync(absRoot);
  const policy = loadPolicy(policyPath);
  const walkResult = walkRepoFiles(absRoot, { policy, sourceExtRe: SOURCE_SCAN_EXT_RE });
  const files = walkResult.files;

  const violations = [...walkResult.violations];
  const reviewedExceptions = [];
  const licenseDistribution = {};
  const byEcosystem = { npm: 0, cargo: 0, python: 0 };
  let evaluatedLicenseCount = 0;

  // Enforce global FSL/GPL/LGPL/AGPL boundary on repository deny.toml when present.
  const denyAudit = auditDenyToml(absRoot, policy);
  violations.push(...denyAudit.violations);

  const npmPkgs = collectNpmPackages(absRoot, files);
  const cargoPkgs = collectCargoPackages(absRoot, files);
  const pyResult = collectPythonPackages(absRoot, files, { pythonSitePackages, skipInstalledPython });
  const allPkgs = [...npmPkgs, ...cargoPkgs, ...pyResult.pkgs];

  // Build per-directory map of exact-pinned packages from requirements*.lock files.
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

  const cargoLockEntryCounts = new Map();
  for (const p of cargoPkgs) {
    if (!p.isLockEntry) continue;
    const lockRel = toPosix(p.source);
    cargoLockEntryCounts.set(lockRel, (cargoLockEntryCounts.get(lockRel) || 0) + 1);
  }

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
        const denyToml = fs.existsSync(repoDenyToml) ? repoDenyToml : path.resolve(SCRIPTS_DIR, '..', 'deny.toml');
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
  const unlinkedNpmExceptions = Array.isArray(policy.unlinkedNpmManifestExceptions)
    ? policy.unlinkedNpmManifestExceptions
    : [];
  const reviewedNpmNonRegistrySources = Array.isArray(policy.reviewedNpmNonRegistrySources)
    ? policy.reviewedNpmNonRegistrySources
    : [];
  const allowedNpmLockLinks = Array.isArray(policy.allowedNpmLockLinks)
    ? policy.allowedNpmLockLinks
    : [];
  const reviewedCargoGitSources = Array.isArray(policy.reviewedCargoGitSources)
    ? policy.reviewedCargoGitSources
    : [];
  const reviewedUnlicensedCargo = Array.isArray(policy.reviewedUnlicensedCargoCrates)
    ? policy.reviewedUnlicensedCargoCrates
    : [];
  const reviewedUnlicensedPython = Array.isArray(policy.reviewedUnlicensedPythonPackages)
    ? policy.reviewedUnlicensedPythonPackages
    : [];
  const recordedUnlinkedNpm = new Set();
  const emittedLockDevKeys = new Set();

  const findPinnedNpmLockSource = (srcPosix, name, version, resolved) =>
    reviewedNpmNonRegistrySources.find(ex =>
      ex
      && toPosix(ex.path) === srcPosix
      && ex.name === name
      && String(ex.version || '') === String(version || '')
      && typeof ex.resolved === 'string'
      && ex.resolved.trim().length > 0
      && typeof resolved === 'string'
      && ex.resolved.trim() === resolved.trim(),
    );
  const findPinnedNpmDeclaredSource = (srcPosix, name, spec) =>
    reviewedNpmNonRegistrySources.find(ex =>
      ex
      && toPosix(ex.path) === srcPosix
      && ex.name === name
      && typeof ex.spec === 'string'
      && ex.spec === spec
      && typeof ex.resolved === 'string'
      && ex.resolved.trim().length > 0,
    );
  const findAllowedNpmLockLink = (srcPosix, name, resolved) =>
    allowedNpmLockLinks.find(ex =>
      ex
      && toPosix(ex.path) === srcPosix
      && ex.name === name
      && typeof ex.resolved === 'string'
      && ex.resolved.trim().length > 0
      && typeof resolved === 'string'
      && ex.resolved.trim() === resolved.trim(),
    );
  const findPinnedCargoGitSource = (name, version, sourceUrl) =>
    reviewedCargoGitSources.find(ex =>
      ex
      && ex.name === name
      && String(ex.version || '') === String(version || '')
      && typeof ex.source === 'string'
      && ex.source === sourceUrl,
    );

  // Build workspace.package metadata lookup so members with `license.workspace = true` inherit correctly.
  const cargoWorkspaceMetaByDir = new Map();
  for (const p of cargoPkgs) {
    if (!p.isManifestRoot || !p.hasWorkspaceTable) continue;
    const dir = path.posix.dirname(toPosix(p.source));
    cargoWorkspaceMetaByDir.set(dir, {
      license: p.workspacePackageLicense || null,
      licenseFile: p.workspacePackageLicenseFile || null,
      version: p.workspacePackageVersion || null,
    });
  }
  const findAncestorWorkspaceMeta = (rel) => {
    let cur = path.posix.dirname(toPosix(rel));
    while (true) {
      if (cargoWorkspaceMetaByDir.has(cur)) return cargoWorkspaceMetaByDir.get(cur);
      if (cur === '.' || cur === '/' || cur === '') break;
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return null;
  };
  const COPYLEFT_TEXT_RE = /GNU\s+(?:AFFERO\s+|LESSER\s+|LIBRARY\s+)?GENERAL\s+PUBLIC\s+LICENSE/i;
  const validateDeclaredLicenseFiles = (resolvedPkg, srcPosix, licFiles) => {
    const fileShas = new Map();
    for (const licFile of licFiles) {
      const licTarget = path.resolve(absRoot, path.dirname(srcPosix), licFile);
      const check = hasSymlinkComponent(absRoot, licTarget);
      if (!check.ok) {
        violations.push({
          rule: check.isSymlink || /escapes/.test(check.reason) ? 'SYMLINK_MANIFEST_DENIED' : 'MISSING_LICENSE',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: `license-file:${licFile}`,
          source: srcPosix,
          message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-file "${licFile}" failed check: ${check.reason}`,
        });
        return { ok: false, fileShas };
      }
      if (!check.stat.isFile()) {
        violations.push({
          rule: 'MISSING_LICENSE',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: `license-file:${licFile}`,
          source: srcPosix,
          message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-file "${licFile}" is not a regular file`,
        });
        return { ok: false, fileShas };
      }
      let realLicTarget;
      try {
        realLicTarget = fs.realpathSync(licTarget);
      } catch (err) {
        violations.push({
          rule: 'MISSING_LICENSE',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: `license-file:${licFile}`,
          source: srcPosix,
          message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-file "${licFile}" failed realpath check (${err?.code || 'error'})`,
        });
        return { ok: false, fileShas };
      }
      if (!isPathWithinRoot(realLicTarget, realRoot)) {
        violations.push({
          rule: 'SYMLINK_MANIFEST_DENIED',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: `license-file:${licFile}`,
          source: srcPosix,
          message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-file "${licFile}" resolves outside repository root`,
        });
        return { ok: false, fileShas };
      }
      const licText = fs.readFileSync(realLicTarget, 'utf8');
      fileShas.set(licFile, sha256LfNormalized(licText));
      if (COPYLEFT_TEXT_RE.test(licText)) {
        violations.push({
          rule: 'COPYLEFT_LICENSE_DENIED',
          ecosystem: resolvedPkg.ecosystem,
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: `license-file:${licFile}`,
          source: srcPosix,
          message: `${resolvedPkg.ecosystem}:${resolvedPkg.name}@${resolvedPkg.version} license-file "${licFile}" contains copyleft GPL/LGPL/AGPL license text`,
        });
        return { ok: false, fileShas };
      }
    }
    return { ok: true, fileShas };
  };

  for (const pkg of allPkgs) {
    byEcosystem[pkg.ecosystem] = (byEcosystem[pkg.ecosystem] || 0) + 1;

    if (pkg.parseError) {
      violations.push({
        rule: pkg.violationRule || 'MANIFEST_PARSE_ERROR',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: '',
        source: pkg.source,
        message: pkg.violationRule ? pkg.parseError : `failed to parse manifest: ${pkg.parseError}`,
      });
      continue;
    }

    const bannedKw = matchBannedKeyword(pkg.name, policy)
      || (pkg.aliasedTargetName ? matchBannedKeyword(pkg.aliasedTargetName, policy) : null)
      || (pkg.rawUrl ? matchBannedKeyword(pkg.rawUrl, policy) : null);
    if (bannedKw) {
      const permHit = matchPermanentBlacklist([pkg.name, pkg.aliasedTargetName, pkg.rawUrl], [pkg.name, pkg.aliasedTargetName]);
      violations.push({
        rule: 'BANNED_NONCOMMERCIAL_PACKAGE',
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        version: pkg.version,
        license: pkg.license || '',
        source: pkg.source,
        keyword: bannedKw,
        ...(permHit ? { blacklistId: permHit.id } : {}),
        message: `package "${pkg.name}" matches banned non-commercial keyword "${bannedKw}"`,
      });
      continue;
    }
    const permHit = matchPermanentBlacklist([pkg.name, pkg.aliasedTargetName, pkg.rawUrl], [pkg.name, pkg.aliasedTargetName]);
    if (permHit) {
      violations.push({
        rule: permHit.rule,
        ecosystem: pkg.ecosystem,
        package: pkg.name,
        blacklistId: permHit.id,
        version: pkg.version,
        license: pkg.license || '',
        source: pkg.source,
        message: `package "${pkg.name}" matches permanent commercial blacklist "${permHit.id}" (${permHit.note})`,
      });
      continue;
    }

    // Fail-closed check for npm declared dependencies in package.json (no silent isDeclaredOnly skip).
    // Always evaluate unverified VCS/URL/shorthand/alias specs and spec/lock consistency BEFORE accepting lock coverage.
    if (pkg.ecosystem === 'npm' && pkg.isDeclaredOnly) {
      const srcPosix = toPosix(pkg.source);
      if (!pkg.hasSiblingLock) {
        const pinnedNpmEx = unlinkedNpmExceptions.find(ex =>
          ex && toPosix(ex.path) === srcPosix
          && typeof ex.sha256 === 'string'
          && ex.sha256.trim().toLowerCase() === String(pkg.manifestSha256 || '').toLowerCase(),
        );
        if (pinnedNpmEx) {
          if (!recordedUnlinkedNpm.has(srcPosix)) {
            recordedUnlinkedNpm.add(srcPosix);
            reviewedExceptions.push({
              ecosystem: 'npm',
              package: srcPosix,
              version: 'unlinked-manifest',
              license: 'sha256-pinned',
              source: srcPosix,
              reason: pinnedNpmEx.reason,
            });
          }
          continue;
        }
      }

      if (pkg.isUnverifiedSource) {
        const pinnedDeclared = findPinnedNpmDeclaredSource(srcPosix, pkg.name, pkg.version);
        if (!pinnedDeclared) {
          violations.push({
            rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} uses an unverified VCS/URL/shorthand/alias/file source ("${pkg.rawUrl || pkg.version}") in "${srcPosix}"`,
          });
          continue;
        }
        if (!pkg.hasLockEntry || !pkg.topLockEntry) {
          violations.push({
            rule: 'UNAUDITED_NPM_MANIFEST',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name}@${pkg.version} pinned non-registry spec in "${srcPosix}" has no top-level entry in sibling package-lock.json`,
          });
          continue;
        }
        if (
          pkg.topLockEntry.link
          || pkg.topLockEntry.isAliasInLock
          || typeof pinnedDeclared.resolved !== 'string'
          || !pinnedDeclared.resolved.trim()
          || pkg.topLockEntry.resolved !== pinnedDeclared.resolved.trim()
        ) {
          violations.push({
            rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} declared spec "${pkg.version}" in "${srcPosix}" mismatches sibling package-lock.json source ("${pkg.topLockEntry.resolved || 'missing'}")`,
          });
          continue;
        }
      }

      if (pkg.hasLockEntry && pkg.topLockEntry) {
        if (pkg.topLockEntry.link && !findAllowedNpmLockLink(pkg.topLockEntry.source, pkg.name, pkg.topLockEntry.resolved)) {
          violations.push({
            rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} in "${srcPosix}" resolves to an unverified package-lock.json link entry ("${pkg.topLockEntry.resolved || pkg.name}")`,
          });
          continue;
        }
        if (pkg.topLockEntry.isAliasInLock) {
          violations.push({
            rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} in "${srcPosix}" is aliased to "${pkg.topLockEntry.entryName}" in sibling package-lock.json`,
          });
          continue;
        }
        if (!pkg.isDev && !pkg.isOptionalPeer && pkg.topLockEntry.dev === true) {
          if (pkg.topLockEntry.lockKey) {
            emittedLockDevKeys.add(`${pkg.topLockEntry.source}::${pkg.topLockEntry.lockKey}`);
          }
          violations.push({
            rule: 'LOCK_DEV_MISMATCH',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} is declared as production dependency (${pkg.depField}) in "${srcPosix}" but marked dev: true in "${pkg.topLockEntry.source}"`,
          });
          continue;
        }
        if (pkg.rootLockSpec !== null && pkg.rootLockSpec !== pkg.version) {
          violations.push({
            rule: 'NPM_LOCK_SPEC_MISMATCH',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} spec "${pkg.version}" in "${srcPosix}" disagrees with sibling package-lock.json root spec "${pkg.rootLockSpec}"`,
          });
          continue;
        }
        if (!parseNpmSemver(pkg.topLockEntry.version)) {
          violations.push({
            rule: 'NPM_LOCK_SPEC_MISMATCH',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} locked version "${pkg.topLockEntry.version || 'missing'}" in "${pkg.topLockEntry.source}" is not a valid concrete semver`,
          });
          continue;
        }
        if (pkg.isExactSemver && pkg.topLockEntry.version !== pkg.version) {
          violations.push({
            rule: 'NPM_LOCK_SPEC_MISMATCH',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} exact spec "${pkg.version}" in "${srcPosix}" disagrees with sibling package-lock.json locked version "${pkg.topLockEntry.version}"`,
          });
          continue;
        }
        if (!pkg.isUnverifiedSource && !pkg.isExactSemver && !satisfiesNpmSemverRange(pkg.topLockEntry.version, pkg.version)) {
          violations.push({
            rule: 'NPM_LOCK_SPEC_MISMATCH',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} locked version "${pkg.topLockEntry.version}" in "${pkg.topLockEntry.source}" does not satisfy declared range "${pkg.version}" in "${srcPosix}"`,
          });
          continue;
        }
        if (
          !pkg.isUnverifiedSource
          && pkg.topLockEntry.isUnverifiedSource
          && !findPinnedNpmLockSource(
            pkg.topLockEntry.source,
            pkg.topLockEntry.name,
            pkg.topLockEntry.version,
            pkg.topLockEntry.resolved,
          )
        ) {
          violations.push({
            rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
            ecosystem: 'npm',
            package: pkg.name,
            version: pkg.version,
            license: '',
            source: srcPosix,
            message: `npm:${pkg.name} declared in "${srcPosix}" resolves to an unverified non-official registry source ("${pkg.topLockEntry.rawUrl || pkg.topLockEntry.resolved}")`,
          });
          continue;
        }
        continue;
      }

      const pathMatch = unlinkedNpmExceptions.find(ex => ex && toPosix(ex.path) === srcPosix);
      if (pkg.hasSiblingLock && pkg.isOptionalPeer) {
        continue;
      }
      const detail = pathMatch
        ? ` (pinned sha256 mismatch: expected ${pathMatch.sha256}, got ${pkg.manifestSha256})`
        : (pkg.hasSiblingLock
          ? ' (declared dependency missing from sibling package-lock.json top-level entries)'
          : ' (no sibling package-lock.json)');
      violations.push({
        rule: 'UNAUDITED_NPM_MANIFEST',
        ecosystem: 'npm',
        package: pkg.name,
        version: pkg.version,
        license: '',
        source: srcPosix,
        message: `npm:${pkg.name}@${pkg.version} declared in "${srcPosix}" is not covered by a sibling package-lock.json entry${detail}`,
      });
      continue;
    }

    // Catch transitive or nested production-reachable lock entries marked dev: true.
    // Do NOT continue: fall through so license evaluation runs strictly as production (isDev=false).
    if (pkg.ecosystem === 'npm' && pkg.isLockEntry && pkg.lockDevMismatch) {
      const lockDevId = `${toPosix(pkg.source)}::${pkg.lockKey || pkg.name}`;
      if (!emittedLockDevKeys.has(lockDevId)) {
        emittedLockDevKeys.add(lockDevId);
        violations.push({
          rule: 'LOCK_DEV_MISMATCH',
          ecosystem: 'npm',
          package: pkg.name,
          version: pkg.version,
          license: pkg.license || '',
          source: pkg.source,
          message: `npm:${pkg.name}@${pkg.version} (${pkg.lockKey || pkg.name}) is reachable from production dependencies but marked dev: true in "${pkg.source}"`,
        });
      }
    }

    if (pkg.isUnverifiedSource) {
      let sourcePinned = false;
      if (pkg.ecosystem === 'npm' && pkg.isLockEntry) {
        const srcPosix = toPosix(pkg.source);
        if (pkg.isLockLink) {
          sourcePinned = Boolean(findAllowedNpmLockLink(srcPosix, pkg.name, pkg.lockResolved));
        } else if (!pkg.isAliasInLock) {
          sourcePinned = Boolean(findPinnedNpmLockSource(srcPosix, pkg.name, pkg.version, pkg.lockResolved));
        }
      } else if (pkg.ecosystem === 'cargo' && pkg.isLockEntry && pkg.isGitSource) {
        sourcePinned = Boolean(findPinnedCargoGitSource(pkg.name, pkg.version, pkg.rawUrl));
      }
      if (!sourcePinned) {
        violations.push({
          rule: 'UNVERIFIED_DEPENDENCY_SOURCE',
          ecosystem: pkg.ecosystem,
          package: pkg.name,
          version: pkg.version,
          license: pkg.license || '',
          source: pkg.source,
          message: `${pkg.ecosystem}:${pkg.name} uses an unverified VCS/URL/link/non-registry source ("${pkg.rawUrl || pkg.version}")`,
        });
        continue;
      }
    }

    if (pkg.ecosystem === 'npm' && pkg.isLockEntry && !pkg.isLockLink && !parseNpmSemver(pkg.version)) {
      violations.push({
        rule: 'NPM_LOCK_SPEC_MISMATCH',
        ecosystem: 'npm',
        package: pkg.name,
        version: pkg.version,
        license: pkg.license || '',
        source: pkg.source,
        message: `npm:${pkg.name} locked version "${pkg.version || 'missing'}" in "${pkg.source}" is not a valid concrete semver`,
      });
      continue;
    }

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

    // Resolve `license.workspace = true` and enforce Cargo [package] manifests missing SPDX license or using license-file.
    if (resolvedPkg.ecosystem === 'cargo' && resolvedPkg.isManifestRoot) {
      if ((resolvedPkg.hasWorkspaceLicense && !resolvedPkg.hasLicenseField)
        || (resolvedPkg.hasWorkspaceLicenseFile && !resolvedPkg.packageLicenseFile)) {
        const wsMeta = findAncestorWorkspaceMeta(resolvedPkg.source);
        if (wsMeta) {
          resolvedPkg = {
            ...resolvedPkg,
            license: resolvedPkg.hasLicenseField ? resolvedPkg.license : (wsMeta.license || ''),
            hasLicenseField: resolvedPkg.hasLicenseField || Boolean(wsMeta.license),
            packageLicenseFile: resolvedPkg.packageLicenseFile || wsMeta.licenseFile || null,
            version: (!resolvedPkg.version || resolvedPkg.version === 'workspace') && wsMeta.version
              ? wsMeta.version
              : resolvedPkg.version,
          };
        }
      }

      if (resolvedPkg.hasPackageTable && (!resolvedPkg.hasLicenseField || resolvedPkg.packageLicenseFile)) {
        const srcPosix = toPosix(resolvedPkg.source);
        let actualLicFileSha = null;
        if (resolvedPkg.packageLicenseFile) {
          const licCheck = validateDeclaredLicenseFiles(resolvedPkg, srcPosix, [resolvedPkg.packageLicenseFile]);
          if (!licCheck.ok) continue;
          actualLicFileSha = licCheck.fileShas.get(resolvedPkg.packageLicenseFile) || null;
        }
        const pinnedCargoEx = reviewedUnlicensedCargo.find(ex =>
          ex && toPosix(ex.path) === srcPosix
          && typeof ex.sha256 === 'string'
          && ex.sha256.trim().toLowerCase() === String(resolvedPkg.manifestSha256 || '').toLowerCase()
          && (!ex.licenseFileSha256 || (actualLicFileSha && ex.licenseFileSha256.trim().toLowerCase() === actualLicFileSha)),
        );
        if (pinnedCargoEx) {
          evaluatedLicenseCount++;
          reviewedExceptions.push({
            ecosystem: 'cargo',
            package: resolvedPkg.name,
            version: resolvedPkg.version,
            license: resolvedPkg.packageLicenseFile ? `license-file:${resolvedPkg.packageLicenseFile}` : '(missing-license-pinned)',
            source: srcPosix,
            reason: pinnedCargoEx.reason,
          });
          continue;
        }
        const pathMatch = reviewedUnlicensedCargo.find(ex => ex && toPosix(ex.path) === srcPosix);
        const detail = pathMatch
          ? ` (pinned sha256 mismatch: expected ${pathMatch.sha256}, got ${resolvedPkg.manifestSha256})`
          : '';
        violations.push({
          rule: resolvedPkg.packageLicenseFile ? 'UNAPPROVED_LICENSE' : 'MISSING_LICENSE',
          ecosystem: 'cargo',
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: resolvedPkg.packageLicenseFile ? `license-file:${resolvedPkg.packageLicenseFile}` : '',
          source: srcPosix,
          message: `cargo:${resolvedPkg.name}@${resolvedPkg.version} (publish=${resolvedPkg.packagePublish === false ? 'false' : 'default'}) ${resolvedPkg.packageLicenseFile ? `uses unpinned license-file "${resolvedPkg.packageLicenseFile}"` : 'is missing SPDX license metadata'}${detail}`,
        });
        continue;
      }
    }

    // Enforce PEP 621 project.license.file and project.license-files boundary, symlink, copyleft, and sha256 pinning.
    if (resolvedPkg.ecosystem === 'python' && resolvedPkg.isManifestRoot) {
      const srcPosix = toPosix(resolvedPkg.source);
      if (resolvedPkg.invalidLicenseFile) {
        violations.push({
          rule: 'UNAPPROVED_LICENSE',
          ecosystem: 'python',
          package: resolvedPkg.name,
          version: resolvedPkg.version,
          license: resolvedPkg.licenseFile ? `license-file:${resolvedPkg.licenseFile}` : 'license-file:(invalid)',
          source: srcPosix,
          message: resolvedPkg.licenseConflict
            ? `python:${resolvedPkg.name}@${resolvedPkg.version} declares mutually exclusive project.license.text and project.license.file (invalid per PEP 621)`
            : `python:${resolvedPkg.name}@${resolvedPkg.version} declares an invalid non-string or empty project.license.file / project.license-files entry`,
        });
      }
      const declaredLicFiles = [];
      let primaryLicFile = null;
      if (resolvedPkg.licenseFile) {
        primaryLicFile = resolvedPkg.licenseFile;
        declaredLicFiles.push(resolvedPkg.licenseFile);
      }
      if (Array.isArray(resolvedPkg.licenseFiles) && resolvedPkg.licenseFiles.length > 0) {
        const expanded = expandPep639LicenseFiles(absRoot, realRoot, resolvedPkg, srcPosix, resolvedPkg.licenseFiles, violations);
        if (!expanded.ok) continue;
        for (const f of expanded.files) {
          if (!declaredLicFiles.includes(f)) declaredLicFiles.push(f);
        }
      }
      if (declaredLicFiles.length > 0) {
        const licCheck = validateDeclaredLicenseFiles(resolvedPkg, srcPosix, declaredLicFiles);
        if (!licCheck.ok) continue;
        if (resolvedPkg.invalidLicenseFile) continue;

        if (!resolvedPkg.hasLicenseField) {
          const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
          const normalizeSha256Hex = (val) => {
            if (typeof val !== 'string') return null;
            const normalized = val.trim().toLowerCase();
            return SHA256_HEX_RE.test(normalized) ? normalized : null;
          };
          const primaryFileSha = primaryLicFile ? (licCheck.fileShas.get(primaryLicFile) || null) : null;
          const matchesLicFilePin = (ex) => {
            if (!ex || typeof ex !== 'object' || declaredLicFiles.length === 0) return false;
            const hasSinglePinProp = Object.prototype.hasOwnProperty.call(ex, 'licenseFileSha256') && ex.licenseFileSha256 !== undefined;
            const hasMapPinProp = Object.prototype.hasOwnProperty.call(ex, 'licenseFilesSha256') && ex.licenseFilesSha256 !== undefined;
            if (!hasSinglePinProp && !hasMapPinProp) return false;

            const pinnedFiles = new Set();

            if (hasSinglePinProp) {
              const singlePin = normalizeSha256Hex(ex.licenseFileSha256);
              if (!singlePin) return false;
              if (!primaryFileSha && declaredLicFiles.length !== 1) return false;
              const singleTarget = primaryLicFile || declaredLicFiles[0];
              const checkSha = licCheck.fileShas.get(singleTarget);
              if (!checkSha || singlePin !== checkSha) return false;
              pinnedFiles.add(singleTarget);
            }

            if (hasMapPinProp) {
              if (!ex.licenseFilesSha256 || typeof ex.licenseFilesSha256 !== 'object' || Array.isArray(ex.licenseFilesSha256)) {
                return false;
              }
              const entries = Object.entries(ex.licenseFilesSha256);
              if (entries.length === 0) return false;
              const normalizedMap = new Map();
              for (const [k, v] of entries) {
                const hex = normalizeSha256Hex(v);
                if (!hex) return false;
                normalizedMap.set(toPosix(k), hex);
              }
              for (const f of declaredLicFiles) {
                const key = toPosix(f);
                if (!normalizedMap.has(key)) return false;
                const actualSha = licCheck.fileShas.get(f);
                if (!actualSha || normalizedMap.get(key) !== actualSha) return false;
                pinnedFiles.add(f);
              }
            }

            // Fail-closed: every matched license file must have an exact verified sha256 pin.
            return declaredLicFiles.every(f => pinnedFiles.has(f));
          };
          const pinPool = [
            ...reviewedUnlicensedPython,
            ...(policy.reviewedExceptions || []).filter(ex => ex && ex.ecosystem === 'python' && ex.path && ex.sha256),
          ];
          const pinnedPyEx = pinPool.find(ex =>
            ex && toPosix(ex.path) === srcPosix
            && typeof ex.sha256 === 'string'
            && ex.sha256.trim().toLowerCase() === String(resolvedPkg.manifestSha256 || '').toLowerCase()
            && matchesLicFilePin(ex),
          );
          if (pinnedPyEx) {
            evaluatedLicenseCount++;
            reviewedExceptions.push({
              ecosystem: 'python',
              package: resolvedPkg.name,
              version: resolvedPkg.version,
              license: `license-file:${declaredLicFiles.join(',')}`,
              source: srcPosix,
              reason: pinnedPyEx.reason,
            });
            continue;
          }
          const pathMatch = pinPool.find(ex => ex && toPosix(ex.path) === srcPosix);
          const detail = pathMatch
            ? ` (pinned sha256 mismatch: expected ${pathMatch.sha256}, got ${resolvedPkg.manifestSha256})`
            : '';
          violations.push({
            rule: 'UNAPPROVED_LICENSE',
            ecosystem: 'python',
            package: resolvedPkg.name,
            version: resolvedPkg.version,
            license: `license-file:${declaredLicFiles.join(',')}`,
            source: srcPosix,
            message: `python:${resolvedPkg.name}@${resolvedPkg.version} uses unpinned license-file "${declaredLicFiles.join(', ')}"${detail}`,
          });
          continue;
        }
      }
      if (resolvedPkg.invalidLicenseFile) continue;
    }

    const licKey = resolvedPkg.license ? resolvedPkg.license : '(undeclared)';
    if (!resolvedPkg.isDeclaredOnly) {
      licenseDistribution[licKey] = (licenseDistribution[licKey] || 0) + 1;
    }

    const isNpmNonLinkLockEntry = resolvedPkg.ecosystem === 'npm' && resolvedPkg.isLockEntry && !resolvedPkg.isLockLink;
    const shouldRequireLicense = !resolvedPkg.isDeclaredOnly && !resolvedPkg.isManifestRoot
      && (!resolvedPkg.isLockEntry || isNpmNonLinkLockEntry);
    if (!resolvedPkg.hasLicenseField && !shouldRequireLicense) {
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

    const isDevOrVendored = resolvedPkg.lockDevMismatch
      ? false
      : (Boolean(resolvedPkg.isDev) || toPosix(resolvedPkg.source).includes('/vendor/'));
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

  let sourceFilesScanned = 0;
  for (const rel of files) {
    if (!SOURCE_SCAN_EXT_RE.test(path.posix.basename(toPosix(rel)))) continue;
    const srcRes = scanSourceForBlacklist(path.join(absRoot, rel), absRoot);
    sourceFilesScanned += srcRes.scanned;
    if (srcRes.violations.length > 0) violations.push(...srcRes.violations);
  }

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
    sourceFilesScanned,
    permanentBlacklistCount: PERMANENT_COMMERCIAL_BLACKLIST.length,
    byEcosystem,
    sources: {
      denyTomlPresent: denyAudit.present,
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
    const walkResult = walkRepoFiles(absRoot, { policy, sourceExtRe: SOURCE_SCAN_EXT_RE });
    if (walkResult.violations.length > 0) {
      for (const v of walkResult.violations) {
        process.stderr.write(`Error [${v.rule}] ${v.source}: ${v.message}\n`);
      }
      return EXIT_FAIL;
    }
    const discovery = discoverCargoWorkspaces(absRoot, walkResult.files, policy);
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
