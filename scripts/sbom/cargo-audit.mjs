// Cargo workspace discovery, Cargo.toml/Cargo.lock parsing, and cargo-deny runner.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  CARGO_DENY_TIMEOUT_MS,
  DEFAULT_POLICY_PATH,
  DEP_TABLE_NAMES,
  getNestedTable,
  hasIgnoredSegment,
  isPlainObject,
  loadPolicy,
  sha256LfNormalized,
  toPosix,
} from './common.mjs';
import { parseTomlDocument } from './toml-parser.mjs';

function isSingleDepSubtableSegments(segs) {
  if (segs.length === 2 && DEP_TABLE_NAMES.has(segs[0])) return true;
  if (segs.length === 3 && segs[0] === 'workspace' && segs[1] === 'dependencies') return true;
  if (segs.length >= 3 && segs[0] === 'target' && DEP_TABLE_NAMES.has(segs[segs.length - 2])) return true;
  return false;
}

function isPatchTableSegments(segs) {
  return segs.length >= 2 && segs[0] === 'patch';
}

export function parseCargoTomlMeta(text, rel) {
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
      patchEntries: [],
      patchPaths: [],
      localDepPaths: [],
      hasDependencies: false,
      parseError: err.message,
      packageName: null,
      packageVersion: null,
      packageLicense: null,
      packageLicenseFile: null,
      packagePublish: undefined,
      hasPackageTable: false,
      hasWorkspaceLicense: false,
      hasWorkspaceLicenseFile: false,
      workspacePackageLicense: null,
      workspacePackageLicenseFile: null,
      workspacePackageVersion: null,
      declaredDeps: [],
    };
  }

  const { data, declaredTables } = doc;
  const hasWorkspaceTable = declaredTables.some(t => !t.isArray && t.segments.length === 1 && t.segments[0] === 'workspace')
    || /^\s*\[workspace\]\s*(?:#.*)?$/m.test(text);

  const wsObj = isPlainObject(data.workspace) ? data.workspace : null;
  const members = Array.isArray(wsObj?.members) ? wsObj.members.filter(x => typeof x === 'string') : [];
  const exclude = Array.isArray(wsObj?.exclude) ? wsObj.exclude.filter(x => typeof x === 'string') : [];

  const patchEntries = [];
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
        const isOptional = depVal.optional === true;
        if (includeLocalPaths && !isOptional && typeof depVal.path === 'string' && depVal.path.trim()) {
          localDepPaths.push(depVal.path.trim());
        }
        if (typeof depVal.license === 'string') {
          depLicense = depVal.license;
        }
      }
      declaredDeps.push({ name: depName, license: depLicense, isDev });
    }
  };

  for (const depSec of DEP_TABLE_NAMES) {
    if (isPlainObject(data[depSec])) {
      collectDepTable(data[depSec], [depSec]);
    }
  }
  if (isPlainObject(wsObj?.dependencies)) {
    collectDepTable(wsObj.dependencies, ['workspace', 'dependencies'], { includeLocalPaths: false });
  }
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

  for (const { segments, isArray } of declaredTables) {
    if (isArray) continue;
    if (isSingleDepSubtableSegments(segments)) {
      const tbl = getNestedTable(data, segments);
      if (isPlainObject(tbl)) {
        hasDependencies = true;
        const isWorkspaceDepSubtable = segments[0] === 'workspace' && segments[1] === 'dependencies';
        const isOptional = tbl.optional === true;
        if (!isWorkspaceDepSubtable && !isOptional && typeof tbl.path === 'string' && tbl.path.trim()) {
          localDepPaths.push(tbl.path.trim());
        }
      }
    }
    if (isPatchTableSegments(segments)) {
      const tbl = getNestedTable(data, segments);
      if (isPlainObject(tbl)) {
        if (typeof tbl.path === 'string' && tbl.path.trim()) {
          const crateName = segments.length >= 3
            ? (typeof tbl.package === 'string' && tbl.package.trim() ? tbl.package.trim() : segments[segments.length - 1])
            : null;
          patchEntries.push({ crateName, path: tbl.path.trim() });
        }
        for (const [key, val] of Object.entries(tbl)) {
          if (isPlainObject(val) && typeof val.path === 'string' && val.path.trim()) {
            const crateName = typeof val.package === 'string' && val.package.trim() ? val.package.trim() : key;
            patchEntries.push({ crateName, path: val.path.trim() });
          }
        }
      }
    }
  }

  const pkgObj = isPlainObject(data.package) ? data.package : null;
  const wsPkgObj = isPlainObject(wsObj?.package) ? wsObj.package : null;
  const packageName = typeof pkgObj?.name === 'string' ? pkgObj.name : null;
  const hasWorkspaceVersion = isPlainObject(pkgObj?.version) && pkgObj.version.workspace === true;
  const packageVersion = typeof pkgObj?.version === 'string'
    ? pkgObj.version
    : ((hasWorkspaceVersion || !pkgObj) && typeof wsPkgObj?.version === 'string' ? wsPkgObj.version : null);
  const hasWorkspaceLicense = isPlainObject(pkgObj?.license) && pkgObj.license.workspace === true;
  const packageLicense = typeof pkgObj?.license === 'string'
    ? pkgObj.license
    : ((hasWorkspaceLicense || !pkgObj) && typeof wsPkgObj?.license === 'string' ? wsPkgObj.license : null);
  const hasWorkspaceLicenseFile = isPlainObject(pkgObj?.['license-file']) && pkgObj['license-file'].workspace === true;
  const packageLicenseFile = typeof pkgObj?.['license-file'] === 'string'
    ? pkgObj['license-file']
    : ((hasWorkspaceLicenseFile || !pkgObj) && typeof wsPkgObj?.['license-file'] === 'string' ? wsPkgObj['license-file'] : null);
  const packagePublish = pkgObj ? pkgObj.publish : undefined;
  const hasPackageTable = Boolean(pkgObj);
  const workspacePackageLicense = typeof wsPkgObj?.license === 'string' ? wsPkgObj.license : null;
  const workspacePackageLicenseFile = typeof wsPkgObj?.['license-file'] === 'string' ? wsPkgObj['license-file'] : null;
  const workspacePackageVersion = typeof wsPkgObj?.version === 'string' ? wsPkgObj.version : null;

  const dedupe = (arr) => [...new Set(arr)];
  const seenPatch = new Set();
  const uniquePatchEntries = [];
  for (const entry of patchEntries) {
    const k = `${entry.crateName || ''}\0${entry.path}`;
    if (seenPatch.has(k)) continue;
    seenPatch.add(k);
    uniquePatchEntries.push(entry);
  }

  return {
    rel: posixRel,
    dir,
    hasWorkspaceTable,
    members: dedupe(members),
    exclude: dedupe(exclude),
    patchEntries: uniquePatchEntries,
    patchPaths: dedupe(uniquePatchEntries.map(e => e.path)),
    localDepPaths: dedupe(localDepPaths),
    hasDependencies,
    parseError: null,
    packageName,
    packageVersion,
    packageLicense,
    packageLicenseFile,
    packagePublish,
    hasPackageTable,
    hasWorkspaceLicense,
    hasWorkspaceLicenseFile,
    workspacePackageLicense,
    workspacePackageLicenseFile,
    workspacePackageVersion,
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

// Extract only local path [[package]] entries (no `source = ...`) keyed by crate name.
// Registry (`source = "registry+..."`) and git (`source = "git+..."`) entries are excluded so
// unused local [patch.*] or localDepPaths can never collide with crates.io packages by bare name.
function parseCargoLockLocalPackages(text) {
  const byName = new Map();
  const blocks = String(text || '').split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const nameM = /^name\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameM) continue;
    if (/^source\s*=/m.test(block)) continue;
    const verM = /^version\s*=\s*"([^"]+)"/m.exec(block);
    const name = nameM[1];
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({
      name,
      version: verM ? verM[1] : null,
    });
  }
  return byName;
}

function hasLocalLockMatch(localLockByName, targetInfo, expectedName = null) {
  if (!targetInfo) return false;
  const crateName = expectedName || targetInfo.packageName;
  if (!crateName || targetInfo.packageName !== crateName) return false;
  const entries = localLockByName.get(crateName) || [];
  if (entries.length === 0) return false;
  const ver = targetInfo.packageVersion;
  if (!ver || ver === 'workspace') return true;
  return entries.some(entry => entry.version === ver);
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
  const lockPkgsByDir = new Map();
  const errors = [];

  for (const lockRel of lockFiles) {
    const lockDir = path.posix.dirname(lockRel);
    try {
      const lockText = fs.readFileSync(path.join(absRoot, lockRel), 'utf8');
      lockPkgsByDir.set(lockDir, parseCargoLockLocalPackages(lockText));
    } catch (err) {
      errors.push({
        rule: 'MANIFEST_PARSE_ERROR',
        source: lockRel,
        message: `failed to read Cargo.lock "${lockRel}": ${err.message}`,
      });
    }
  }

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
  //   members (minus exclude) + lockfile-verified [patch.*] + transitive localDepPaths.
  const coveredDirsByWs = new Map();
  const allCoveredDirs = new Set();

  for (const wsRel of requiredSet) {
    const wsInfo = tomlByRel.get(wsRel);
    if (!wsInfo) continue;
    const wsLockPkgsByName = lockPkgsByDir.get(wsInfo.dir) || new Map();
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
      // Only mark local [patch.*] and localDepPaths targets as covered when Cargo.lock contains a local
      // (no `source =`) entry matching the target crate's name (and concrete version).
      for (const patch of curInfo.patchEntries) {
        if (!patch.crateName) continue;
        const targetDir = resolveRelDir(curDir, patch.path);
        const targetInfo = tomlByDir.get(targetDir);
        if (hasLocalLockMatch(wsLockPkgsByName, targetInfo, patch.crateName)) {
          enqueueDir(targetDir);
        }
      }
      for (const p of curInfo.localDepPaths) {
        const targetDir = resolveRelDir(curDir, p);
        const targetInfo = tomlByDir.get(targetDir);
        if (hasLocalLockMatch(wsLockPkgsByName, targetInfo)) {
          enqueueDir(targetDir);
        }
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
        message: `Cargo.lock "${lockRel}" is not covered by ancestor workspace "${ancRel}" members, lockfile-verified patchPaths, or transitive localDepPaths`,
      });
    }
  }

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

const OFFICIAL_CARGO_REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';

export function parseCargoLock(text, rel) {
  const pkgs = [];
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1);
  for (const block of blocks) {
    const nameM = /^name\s*=\s*"([^"]+)"/m.exec(block);
    const verM = /^version\s*=\s*"([^"]+)"/m.exec(block);
    const licM = /^license\s*=\s*"([^"]+)"/m.exec(block);
    const srcM = /^source\s*=\s*"([^"]+)"/m.exec(block);
    if (!nameM) continue;
    const lockSource = srcM ? srcM[1].trim() : null;
    const isUnverifiedSource = Boolean(lockSource && lockSource !== OFFICIAL_CARGO_REGISTRY);
    pkgs.push({
      ecosystem: 'cargo',
      name: nameM[1],
      version: verM ? verM[1] : 'unknown',
      license: licM ? licM[1] : '',
      source: rel,
      hasLicenseField: Boolean(licM),
      isLockEntry: true,
      lockSource,
      isGitSource: Boolean(lockSource && lockSource.startsWith('git+')),
      isUnverifiedSource,
      rawUrl: isUnverifiedSource ? lockSource : null,
    });
  }
  return pkgs;
}

export function parseCargoToml(text, rel) {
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
  const manifestSha256 = sha256LfNormalized(text);
  const dirBase = path.posix.basename(path.posix.dirname(meta.rel));
  if (meta.hasPackageTable || meta.packageLicense || meta.packageName) {
    pkgs.push({
      ecosystem: 'cargo',
      name: meta.packageName || (dirBase === '.' ? 'cargo-workspace' : dirBase),
      version: meta.packageVersion || 'workspace',
      license: meta.packageLicense || '',
      source: rel,
      hasLicenseField: Boolean(meta.packageLicense),
      isManifestRoot: true,
      hasPackageTable: meta.hasPackageTable,
      hasWorkspaceTable: meta.hasWorkspaceTable,
      hasWorkspaceLicense: meta.hasWorkspaceLicense,
      hasWorkspaceLicenseFile: meta.hasWorkspaceLicenseFile,
      workspacePackageLicense: meta.workspacePackageLicense,
      workspacePackageLicenseFile: meta.workspacePackageLicenseFile,
      workspacePackageVersion: meta.workspacePackageVersion,
      packagePublish: meta.packagePublish,
      packageLicenseFile: meta.packageLicenseFile,
      manifestSha256,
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

export function collectCargoPackages(root, files) {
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

const OFFLINE_CARGO_DENY_RE = /you are in the offline mode|you're using offline mode \(--offline\)|offline mode \(via `--offline`\)|attempting to make an HTTP request, but --offline was specified/i;

export function isOfflineCargoDenyError(output) {
  return OFFLINE_CARGO_DENY_RE.test(String(output || ''));
}

export function runCargoDenyForWorkspace(cargoDenyBin, absManifest, denyToml, { offlineOnly = false } = {}) {
  const lockPath = path.join(path.dirname(absManifest), 'Cargo.lock');
  const hadLock = fs.existsSync(lockPath);
  const originalLockBuf = hadLock ? fs.readFileSync(lockPath) : null;
  try {
    const baseArgs = ['--manifest-path', absManifest, '--config', denyToml, 'check', 'bans', 'licenses', 'sources'];
    const spawnOpts = {
      encoding: 'utf8',
      timeout: CARGO_DENY_TIMEOUT_MS,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    };
    let r = spawnSync(cargoDenyBin, ['--offline', ...baseArgs], spawnOpts);
    let combined = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (
      !offlineOnly
      && r.status !== 0
      && isOfflineCargoDenyError(combined)
    ) {
      r = spawnSync(cargoDenyBin, baseArgs, spawnOpts);
      combined = `${r.stdout || ''}\n${r.stderr || ''}`;
    }
    return {
      ok: !r.error && r.status === 0,
      error: r.error ? String(r.error.message) : null,
      status: r.status,
      output: combined.trim(),
    };
  } finally {
    // Keep scanner strictly read-only: restore pre-existing Cargo.lock bytes (or remove newly created lockfile).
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
