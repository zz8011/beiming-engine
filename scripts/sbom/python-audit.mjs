// Python manifest, PEP 508/440 version matching, and installed metadata auditing.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import {
  REQ_FILE_RE,
  hasSymlinkComponent,
  isPathWithinRoot,
  isPlainObject,
  sha256LfNormalized,
  toPosix,
} from './common.mjs';
import { parseTomlDocument } from './toml-parser.mjs';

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

const SAFE_PIP_DIRECTIVE_RE = /^(?:(?:--only-binary|--no-binary|--use-feature|--config-settings)(?:\s+|=)\S+|--no-index|--prefer-binary|--require-hashes|--pre|--no-deps)$/i;
const INDEX_URL_RE = /^(?:(?:--index-url|--extra-index-url)(?:\s+|=)|-i(?:\s+|=|(?=https?:|file:)))(.+)$/i;
const TRUSTED_HOST_RE = /^--trusted-host(?:\s+|=)(.+)$/i;
const REQ_INCLUDE_RE = /^(?:-r|--requirement|-c|--constraint)(?:\s+|=)(.+)$/i;
const FIND_LINKS_RE = /^(?:--find-links(?:\s+|=)|-f(?:\s+|=|(?=[./~]|https?:|file:)))(.+)$/i;
const REMOTE_URL_RE = /^(?:(?:git|hg|svn|bzr)\+|(?:https?|file):\/\/)/i;
const EDITABLE_RE = /^(?:-e|--editable)(?:\s+|=)(.+)$/i;
const DIRECT_URL_RE = /^(?:(?:git|hg|svn|bzr)\+|(?:https?|file):\/\/|\.{1,2}\/|\/)/i;
const ARCHIVE_TARGET_RE = /\.(?:whl|tar\.gz|tar\.bz2|tgz|zip)(?:[#?].*)?$/i;

const OFFICIAL_PYPI_SIMPLE_URLS = new Set([
  'https://pypi.org/simple',
  'https://pypi.org/simple/',
  'https://pypi.python.org/simple',
  'https://pypi.python.org/simple/',
]);

function isOfficialPyPiIndexUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash) {
      return false;
    }
    const canonical = `https://${u.hostname.toLowerCase()}${u.pathname}`;
    return OFFICIAL_PYPI_SIMPLE_URLS.has(canonical);
  } catch {
    return false;
  }
}

function stripPipComment(line) {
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

function makeIncludeError(posixRel, target, message, violationRule = 'MANIFEST_PARSE_ERROR') {
  return {
    ecosystem: 'python',
    name: String(target || posixRel).slice(0, 60),
    version: 'unknown',
    specifiers: [],
    isExactVersion: false,
    license: '',
    source: posixRel,
    hasLicenseField: false,
    isDeclaredOnly: true,
    violationRule,
    parseError: message,
  };
}

export function parseRequirementsFile(text, rel, context = null) {
  const posixRel = toPosix(rel);
  const pkgs = [];
  const absRoot = context?.absRoot ? path.resolve(context.absRoot) : null;
  const realRoot = context?.realRoot || (absRoot ? fs.realpathSync(absRoot) : null);
  const visited = context?.visited || null;
  const activeStack = context?.activeStack || null;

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
    const withoutComment = stripPipComment(logicalLine).trim();
    if (!withoutComment) continue;

    const cleaned = withoutComment.replace(/(?:^|\s)--hash(?:=|\s+)\S+/g, ' ').trim();
    if (!cleaned) continue;

    if (SAFE_PIP_DIRECTIVE_RE.test(cleaned)) continue;

    const indexUrlM = INDEX_URL_RE.exec(cleaned);
    if (indexUrlM) {
      const target = indexUrlM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      if (!isOfficialPyPiIndexUrl(target)) {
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

    const trustedHostM = TRUSTED_HOST_RE.exec(cleaned);
    if (trustedHostM) {
      const target = trustedHostM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      pkgs.push({
        ecosystem: 'python',
        name: target || '--trusted-host',
        version: target || '--trusted-host',
        specifiers: [],
        isExactVersion: false,
        isUnverifiedSource: true,
        rawUrl: target || cleaned,
        license: '',
        source: posixRel,
        hasLicenseField: false,
        isDeclaredOnly: true,
      });
      continue;
    }

    const findLinksM = FIND_LINKS_RE.exec(cleaned);
    if (findLinksM) {
      const target = findLinksM[1].trim().replace(/^(['"])(.*)\1$/, '$2');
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
      if (!absRoot || !realRoot) {
        pkgs.push(makeIncludeError(posixRel, target, `cannot resolve included requirements file "${target}" without repository root`));
        continue;
      }
      if (!target || target.includes('\0')) {
        pkgs.push(makeIncludeError(posixRel, posixRel, 'invalid empty or NUL-bearing requirements include path'));
        continue;
      }

      const absCurrent = path.resolve(absRoot, posixRel);
      const absTarget = path.resolve(path.dirname(absCurrent), target);
      const lexRelFromRoot = path.relative(absRoot, absTarget);
      if (lexRelFromRoot.startsWith('..') || path.isAbsolute(lexRelFromRoot)) {
        pkgs.push(makeIncludeError(posixRel, target, `included requirements file "${target}" escapes repository root`));
        continue;
      }

      // Check every path component with lstatSync BEFORE reading so symlinks are never followed or read.
      const linkCheck = hasSymlinkComponent(absRoot, absTarget);
      if (!linkCheck.ok) {
        if (linkCheck.isSymlink) {
          pkgs.push(makeIncludeError(posixRel, target, `included requirements file "${target}" rejected: ${linkCheck.reason}`, 'SYMLINK_MANIFEST_DENIED'));
        } else {
          pkgs.push(makeIncludeError(posixRel, target, `included requirements file "${target}" ${linkCheck.reason}`));
        }
        continue;
      }
      if (!linkCheck.stat.isFile()) {
        pkgs.push(makeIncludeError(posixRel, target, `included requirements file "${target}" is not a regular file`));
        continue;
      }

      let realTargetDir;
      let realTarget;
      try {
        realTargetDir = fs.realpathSync(path.dirname(absTarget));
        realTarget = fs.realpathSync(absTarget);
      } catch (err) {
        pkgs.push(makeIncludeError(posixRel, target, `failed to resolve included requirements file "${target}" (${err?.code || 'error'})`));
        continue;
      }
      if (!isPathWithinRoot(realTargetDir, realRoot) || !isPathWithinRoot(realTarget, realRoot)) {
        pkgs.push(makeIncludeError(posixRel, target, `included requirements file "${target}" resolves outside repository root`, 'SYMLINK_MANIFEST_DENIED'));
        continue;
      }

      if (activeStack && activeStack.has(realTarget)) {
        pkgs.push(makeIncludeError(posixRel, target, `cyclic requirements include detected for "${target}"`));
        continue;
      }
      if (visited && visited.has(realTarget)) continue;
      if (visited) visited.add(realTarget);
      if (activeStack) activeStack.add(realTarget);
      try {
        const incText = fs.readFileSync(realTarget, 'utf8');
        const realRel = toPosix(path.relative(realRoot, realTarget));
        pkgs.push(...parseRequirementsFile(incText, realRel, { absRoot, realRoot, visited, activeStack }));
      } finally {
        if (activeStack) activeStack.delete(realTarget);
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
      license: '',
      source: posixRel,
      hasLicenseField: false,
      isDeclaredOnly: true,
    });
  }
  return pkgs;
}

export function parsePyprojectToml(text, rel) {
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
  let projLicenseFile = null;
  let invalidLicenseFile = false;
  let licenseConflict = false;
  if (typeof project?.license === 'string') {
    projLic = project.license;
  } else if (isPlainObject(project?.license)) {
    const hasTextKey = Object.prototype.hasOwnProperty.call(project.license, 'text') && project.license.text !== undefined;
    const hasFileKey = Object.prototype.hasOwnProperty.call(project.license, 'file') && project.license.file !== undefined;
    if (hasTextKey && hasFileKey) {
      // PEP 621: project.license.text and project.license.file are mutually exclusive.
      invalidLicenseFile = true;
      licenseConflict = true;
    }
    if (hasTextKey && typeof project.license.text === 'string') {
      projLic = project.license.text;
    }
    if (hasFileKey) {
      if (typeof project.license.file === 'string' && project.license.file.trim()) {
        projLicenseFile = project.license.file.trim();
      } else {
        invalidLicenseFile = true;
      }
    }
  }
  const projLicenseFiles = [];
  if (project?.['license-files'] !== undefined) {
    if (Array.isArray(project['license-files'])) {
      for (const item of project['license-files']) {
        if (typeof item === 'string' && item.trim()) {
          projLicenseFiles.push(item.trim());
        } else {
          invalidLicenseFile = true;
        }
      }
    } else {
      invalidLicenseFile = true;
    }
  }
  const manifestSha256 = sha256LfNormalized(text);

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

  if (Array.isArray(project?.dependencies)) {
    for (const item of project.dependencies) {
      if (typeof item === 'string') pushDepString(item);
    }
  }

  const optDeps = isPlainObject(project?.['optional-dependencies']) ? project['optional-dependencies'] : null;
  if (optDeps) {
    for (const groupArr of Object.values(optDeps)) {
      if (!Array.isArray(groupArr)) continue;
      for (const item of groupArr) {
        if (typeof item === 'string') pushDepString(item);
      }
    }
  }

  const depGroups = isPlainObject(data['dependency-groups']) ? data['dependency-groups'] : null;
  if (depGroups) {
    for (const groupArr of Object.values(depGroups)) {
      if (!Array.isArray(groupArr)) continue;
      for (const item of groupArr) {
        if (typeof item === 'string') pushDepString(item);
      }
    }
  }

  const buildSystem = isPlainObject(data['build-system']) ? data['build-system'] : null;
  if (Array.isArray(buildSystem?.requires)) {
    for (const item of buildSystem.requires) {
      if (typeof item === 'string') pushDepString(item);
    }
  }

  if (projLic || projLicenseFile || projLicenseFiles.length > 0 || invalidLicenseFile || project) {
    pkgs.push({
      ecosystem: 'python',
      name: projName,
      version: projVer,
      license: projLic,
      licenseFile: projLicenseFile,
      licenseFiles: projLicenseFiles,
      invalidLicenseFile,
      licenseConflict,
      manifestSha256,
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
    if (!rawLine) break;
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

export function collectPythonPackages(root, files, { pythonSitePackages = null, skipInstalledPython = false } = {}) {
  const pkgs = [];
  const absRoot = path.resolve(root);
  const realRoot = fs.realpathSync(absRoot);
  const visitedReqFiles = new Set();
  for (const rel of files) {
    const base = path.basename(rel);
    if (REQ_FILE_RE.test(base)) {
      const absFile = path.resolve(absRoot, rel);
      let realFile;
      try {
        realFile = fs.realpathSync(absFile);
      } catch (err) {
        pkgs.push(makeIncludeError(toPosix(rel), rel, `failed to resolve requirements file (${err?.code || 'error'})`, 'SYMLINK_MANIFEST_DENIED'));
        continue;
      }
      if (!isPathWithinRoot(realFile, realRoot)) {
        pkgs.push(makeIncludeError(toPosix(rel), rel, 'requirements file resolves outside repository root', 'SYMLINK_MANIFEST_DENIED'));
        continue;
      }
      if (visitedReqFiles.has(realFile)) continue;
      visitedReqFiles.add(realFile);
      const activeStack = new Set([realFile]);
      pkgs.push(...parseRequirementsFile(fs.readFileSync(realFile, 'utf8'), rel, {
        absRoot,
        realRoot,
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
