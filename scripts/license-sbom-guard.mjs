#!/usr/bin/env node
// 北冥公仓统一许可证 SBOM 红灯门禁扫描器（MIT，零外部依赖）。
// 覆盖生态：
//   - Rust:   Cargo.lock / Cargo.toml（及 deny.toml 配置检查）
//   - Python: requirements*.txt / requirements.in / requirements.lock / pyproject.toml / importlib.metadata（或 --python-site-packages）
//   - Node:   package.json / package-lock.json
// 100% 阻断：GPL-*、未豁免或静态 LGPL-*、AGPL-*、非商用黑名单包名/关键词、以及 0 样本空扫描。
// 退出码：0 通过；4 命中红灯违规或 0 样本；2 用法错误；1 内部错误。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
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

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return JSON.parse(fs.readFileSync(policyPath, 'utf8'));
}

function normalizePkgName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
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
    if (ex.namePrefix && !String(pkg.source || '').replace(/\\/g, '/').startsWith(ex.namePrefix)) continue;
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

function matchBannedKeyword(name, policy) {
  const normalized = normalizePkgName(name);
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

  // Parenthesized top-level OR expressions: allowed if ANY non-copyleft branch is wholly allowed
  // For conservative safety, split top-level " OR " only when no nested parens remain ambiguous.
  const hasOr = /\s+OR\s+/i.test(raw);
  const hasAnd = /\s+AND\s+/i.test(raw);

  if (hasOr && !hasAnd) {
    const branches = raw.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map(s => s.trim()).filter(Boolean);
    const allowedBranch = branches.find(b => isAllowedTerm(b, policy, context) && !isDeniedCopyleftTerm(b, policy));
    if (allowedBranch) {
      return { status: 'allowed', reason: `dual-license branch selected: ${allowedBranch}` };
    }
  }

  // Evaluate every term for copyleft deny (mandatory for AND or unresolvable OR)
  const terms = parseSpdxTerms(raw);
  const copyleftHits = terms.filter(t => isDeniedCopyleftTerm(t, policy));
  if (copyleftHits.length > 0) {
    return { status: 'denied-copyleft', reason: `copyleft license term(s) blocked: ${copyleftHits.join(', ')}` };
  }

  // Check if all AND terms are individually allowed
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
    // Also inspect declared dependency names so blacklisted packages without a lockfile are still caught!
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
  const pkgs = [];
  const nameM = /^name\s*=\s*"([^"]+)"/m.exec(text);
  const verM = /^version\s*=\s*"([^"]+)"/m.exec(text);
  const licM = /^license\s*=\s*"([^"]+)"/m.exec(text);
  const dirBase = path.posix.basename(path.posix.dirname(rel));
  if (licM || nameM) {
    pkgs.push({
      ecosystem: 'cargo',
      name: nameM ? nameM[1] : (dirBase === '.' ? 'cargo-workspace' : dirBase),
      version: verM ? verM[1] : 'workspace',
      license: licM ? licM[1] : '',
      source: rel,
      hasLicenseField: Boolean(licM),
      isManifestRoot: true,
    });
  }
  // Scan dependency keys in [dependencies], [dev-dependencies], [build-dependencies]
  let section = '';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secM = /^\[([^\]]+)\]$/.exec(line);
    if (secM) { section = secM[1]; continue; }
    if (!/(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)$/.test(section)) continue;
    const depM = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (!depM) continue;
    const licInline = /license\s*=\s*"([^"]+)"/i.exec(line);
    pkgs.push({
      ecosystem: 'cargo',
      name: depM[1],
      version: 'declared',
      license: licInline ? licInline[1] : '',
      source: rel,
      isDev: section.includes('dev-dependencies'),
      hasLicenseField: Boolean(licInline),
      isDeclaredOnly: !licInline,
    });
  }
  return pkgs;
}

function collectCargoPackages(root, files) {
  const pkgs = [];
  for (const rel of files) {
    const base = path.basename(rel);
    if (base === 'Cargo.lock') {
      pkgs.push(...parseCargoLock(fs.readFileSync(path.join(root, rel), 'utf8'), rel));
    } else if (base === 'Cargo.toml') {
      pkgs.push(...parseCargoToml(fs.readFileSync(path.join(root, rel), 'utf8'), rel));
    }
  }
  return pkgs;
}

function parseRequirementsFile(text, rel) {
  const pkgs = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-r ') || trimmed.startsWith('--')) continue;
    const [specPart, ...commentParts] = trimmed.split('#');
    const comment = commentParts.join('#');
    const cleaned = specPart.replace(/\\$/, '').trim();
    if (!cleaned || cleaned.startsWith('--hash=')) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:(===|==|~=|!=|<=|>=|<|>)\s*([^;,\s]+))?/.exec(cleaned);
    if (!m) continue;
    const licM = /(?:SPDX-License-Identifier|license)\s*:\s*([^,;]+)/i.exec(comment);
    pkgs.push({
      ecosystem: 'python',
      name: m[1],
      version: m[3] || 'declared',
      isExactVersion: m[2] === '==' || m[2] === '===',
      license: licM ? licM[1].trim() : '',
      source: rel,
      hasLicenseField: Boolean(licM),
      isDeclaredOnly: !licM,
    });
  }
  return pkgs;
}

function parsePyprojectToml(text, rel) {
  const pkgs = [];
  let section = '';
  let projName = path.posix.basename(path.posix.dirname(rel)) || 'pyproject';
  let projVer = 'declared';
  let projLic = '';
  let inDeps = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secM = /^\[([^\]]+)\]$/.exec(line);
    if (secM) { section = secM[1]; inDeps = false; continue; }
    if (section === 'project') {
      const nm = /^name\s*=\s*"([^"]+)"/.exec(line);
      if (nm) projName = nm[1];
      const vm = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (vm) projVer = vm[1];
      const lm = /^license\s*=\s*(?:"([^"]+)"|\{\s*text\s*=\s*"([^"]+)"\s*\})/.exec(line);
      if (lm) projLic = lm[1] || lm[2] || '';
      if (/^dependencies\s*=\s*\[/.test(line)) {
        inDeps = !line.includes(']');
        for (const strM of line.matchAll(/"([^"]+)"/g)) {
          const dm = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:[=<>!~\s]+([^;\s"]+))?/.exec(strM[1]);
          if (dm) {
            pkgs.push({
              ecosystem: 'python',
              name: dm[1],
              version: dm[2] || 'declared',
              license: '',
              source: rel,
              hasLicenseField: false,
              isDeclaredOnly: true,
            });
          }
        }
        continue;
      }
      if (inDeps) {
        if (line.includes(']')) inDeps = false;
        for (const strM of line.matchAll(/"([^"]+)"/g)) {
          const dm = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?(?:[=<>!~\s]+([^;\s"]+))?/.exec(strM[1]);
          if (dm) {
            pkgs.push({
              ecosystem: 'python',
              name: dm[1],
              version: dm[2] || 'declared',
              license: '',
              source: rel,
              hasLicenseField: false,
              isDeclaredOnly: true,
            });
          }
        }
      }
    }
  }
  if (projLic || section) {
    pkgs.push({
      ecosystem: 'python',
      name: projName,
      version: projVer,
      license: projLic,
      source: rel,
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
    const parsed = parseDistMetadataText(fs.readFileSync(target, 'utf8'), path.join(ent.name, path.basename(target)));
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
  for (const rel of files) {
    const base = path.basename(rel);
    if (REQ_FILE_RE.test(base)) {
      pkgs.push(...parseRequirementsFile(fs.readFileSync(path.join(root, rel), 'utf8'), rel));
    } else if (base === 'pyproject.toml') {
      pkgs.push(...parsePyprojectToml(fs.readFileSync(path.join(root, rel), 'utf8'), rel));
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

export function scanRepositoryLicenses(options = {}) {
  const {
    root = process.cwd(),
    policyPath = DEFAULT_POLICY_PATH,
    pythonSitePackages = null,
    skipInstalledPython = false,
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

    // 1. Always enforce non-commercial package keyword blacklist (PEP 503 normalized, even for declared-only entries)
    const bannedKw = matchBannedKeyword(pkg.name, policy);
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

    // 2. Always fail closed on version drift for pinned reviewedExceptions BEFORE any skip branch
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

    // 3. Static Python requirements/pyproject without inline license: resolve against installed metadata,
    //    exact pinned reviewedExceptions, or policy.verifiedPythonLicenses; fail closed on unknown packages.
    let resolvedPkg = pkg;
    if (pkg.ecosystem === 'python' && pkg.isDeclaredOnly && !pkg.hasLicenseField) {
      const normName = normalizePkgName(pkg.name);
      const installed = installedPyMap.get(normName);
      if (installed && (!pkg.isExactVersion || String(installed.version) === String(pkg.version))) {
        continue;
      }
      const exMatch = (policy.reviewedExceptions || []).find(ex =>
        ex.ecosystem === 'python' &&
        ex.name && normalizePkgName(ex.name) === normName &&
        (!ex.version || !pkg.isExactVersion || String(pkg.version) === String(ex.version)),
      );
      if (exMatch) {
        evaluatedLicenseCount++;
        reviewedExceptions.push({
          ecosystem: pkg.ecosystem,
          package: pkg.name,
          version: pkg.version,
          license: exMatch.license,
          source: pkg.source,
          reason: exMatch.reason,
        });
        continue;
      }
      const verified = verifiedPy[normName];
      if (verified && (!pkg.isExactVersion || String(verified.version) === String(pkg.version))) {
        resolvedPkg = { ...pkg, license: verified.license, hasLicenseField: true, isDeclaredOnly: false };
      } else {
        violations.push({
          rule: 'UNVERIFIED_DEPENDENCY_LICENSE',
          ecosystem: pkg.ecosystem,
          package: pkg.name,
          version: pkg.version,
          license: '',
          source: pkg.source,
          message: `python:${pkg.name}@${pkg.version} has no verified license metadata (not installed, not in verifiedPythonLicenses or reviewedExceptions)`,
        });
        continue;
      }
    }

    // 4. License distribution & evaluation for packages carrying license metadata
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

    const isDevOrVendored = Boolean(resolvedPkg.isDev) || String(resolvedPkg.source || '').includes('/vendor/');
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
      '  --root <dir>                  Repository root to scan (default: cwd)',
      '  --policy <file>               Policy JSON path (default: scripts/license-sbom-policy.json)',
      '  --python-site-packages <dir>  Scan .dist-info/.egg-info metadata in a specific dir',
      '  --skip-installed-python       Do not invoke .venv python importlib.metadata',
      '  --json                        Print machine-readable SBOM JSON to stdout',
      '  --out <file>                  Write SBOM JSON summary to file',
    ].join('\n') + '\n');
    return EXIT_OK;
  }

  const root = getArgValue(args, '--root') || process.cwd();
  const policyPath = getArgValue(args, '--policy') || DEFAULT_POLICY_PATH;
  const pythonSitePackages = getArgValue(args, '--python-site-packages');
  const outFile = getArgValue(args, '--out');
  const jsonOut = args.includes('--json');
  const skipInstalledPython = args.includes('--skip-installed-python');

  if (!fs.existsSync(root)) {
    process.stderr.write(`Error: root directory does not exist: ${root}\n`);
    return EXIT_USAGE;
  }

  const report = scanRepositoryLicenses({
    root,
    policyPath,
    pythonSitePackages,
    skipInstalledPython,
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
