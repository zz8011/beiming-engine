// npm package.json and package-lock.json dependency collector.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { sha256LfNormalized, toPosix } from './common.mjs';

const UNVERIFIED_NPM_PROTOCOL_RE = /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|gist:|https?:\/\/|ssh:\/\/|file:|link:|portal:|tar\+|\.{1,2}\/|\/|~\/)/i;
const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#[^\s]+)?$/;
const NPM_ALIAS_RE = /^npm:(@[^/@\s]+\/[^/@\s]+|[^/@\s]+)(?:@(.+))?$/i;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function isOfficialNpmRegistryUrl(raw, expectedPkgName = null, expectedVersion = null) {
  const s = String(raw || '').trim();
  if (!s) return false;
  let u;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (
    u.protocol !== 'https:'
    || u.hostname.toLowerCase() !== 'registry.npmjs.org'
    || u.port
    || u.username
    || u.password
  ) {
    return false;
  }
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(u.pathname);
  } catch {
    return false;
  }
  if (expectedPkgName) {
    if (!decodedPath.startsWith(`/${expectedPkgName}/-/`)) {
      return false;
    }
    if (expectedVersion) {
      const baseName = expectedPkgName.includes('/') ? expectedPkgName.split('/').pop() : expectedPkgName;
      if (decodedPath !== `/${expectedPkgName}/-/${baseName}-${expectedVersion}.tgz`) {
        return false;
      }
    }
  } else if (expectedVersion && !decodedPath.endsWith(`-${expectedVersion}.tgz`)) {
    return false;
  }
  return true;
}

function classifyDeclaredNpmSpec(specStr) {
  const isNpmAlias = /^npm:/i.test(specStr);
  const aliasM = isNpmAlias ? NPM_ALIAS_RE.exec(specStr) : null;
  const aliasedTargetName = aliasM ? aliasM[1] : null;
  const isGithubShorthand = GITHUB_SHORTHAND_RE.test(specStr);
  const isProtocolSpec = UNVERIFIED_NPM_PROTOCOL_RE.test(specStr);
  const isUnverifiedSource = isNpmAlias || isGithubShorthand || isProtocolSpec;
  return {
    isNpmAlias,
    aliasedTargetName,
    isGithubShorthand,
    isUnverifiedSource,
    isExactSemver: EXACT_SEMVER_RE.test(specStr),
  };
}

export function collectNpmPackages(root, files) {
  const pkgs = [];
  const lockFiles = files.filter(f => path.basename(f) === 'package-lock.json');
  const pkgFiles = files.filter(f => path.basename(f) === 'package.json');
  const topLevelLockByDir = new Map();
  const rootLockDeclaredByDir = new Map();

  for (const rel of lockFiles) {
    const posixRel = toPosix(rel);
    const lockDir = path.posix.dirname(posixRel);
    const abs = path.join(root, rel);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      pkgs.push({ ecosystem: 'npm', name: posixRel, version: '0', license: '', source: posixRel, parseError: err.message });
      continue;
    }
    if (!topLevelLockByDir.has(lockDir)) {
      topLevelLockByDir.set(lockDir, new Map());
    }
    const topLevelMap = topLevelLockByDir.get(lockDir);

    if (data && typeof data.packages === 'object') {
      const rootEntry = data.packages[''];
      if (rootEntry && typeof rootEntry === 'object') {
        rootLockDeclaredByDir.set(lockDir, {
          dependencies: rootEntry.dependencies && typeof rootEntry.dependencies === 'object' ? rootEntry.dependencies : null,
          devDependencies: rootEntry.devDependencies && typeof rootEntry.devDependencies === 'object' ? rootEntry.devDependencies : null,
          optionalDependencies: rootEntry.optionalDependencies && typeof rootEntry.optionalDependencies === 'object' ? rootEntry.optionalDependencies : null,
        });
      }

      for (const [key, entry] of Object.entries(data.packages)) {
        if (!key || !entry || typeof entry !== 'object') continue;
        const isNodeModulesEntry = /(?:^|\/)node_modules\//.test(key);
        const installName = key.replace(/^.*node_modules\//, '');
        const entryName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null;
        const name = entryName || installName;
        const isAliasInLock = Boolean(entryName && isNodeModulesEntry && entryName !== installName);
        const isLink = entry.link === true;
        const resolved = typeof entry.resolved === 'string' ? entry.resolved.trim() : '';
        const rawVersion = typeof entry.version === 'string' ? entry.version.trim() : '';

        let isUnverifiedSource = false;
        let rawUrl = null;
        if (isLink) {
          isUnverifiedSource = true;
          rawUrl = resolved ? `link:${resolved}` : `link:${key}`;
        } else if (isAliasInLock) {
          isUnverifiedSource = true;
          rawUrl = resolved || `npm:${entryName}@${rawVersion || 'missing'}`;
        } else if (!resolved || !isOfficialNpmRegistryUrl(resolved, name, rawVersion || null)) {
          isUnverifiedSource = true;
          rawUrl = resolved || '(missing-resolved)';
        }

        const topM = /^node_modules\/(@[^/]+\/[^/]+|[^/]+)$/.exec(key);
        if (topM) {
          topLevelMap.set(topM[1], {
            installName: topM[1],
            entryName,
            name,
            version: rawVersion,
            resolved: resolved || null,
            link: isLink,
            dev: Boolean(entry.dev),
            isAliasInLock,
            isUnverifiedSource,
            rawUrl,
            source: posixRel,
          });
        }

        const license = typeof entry.license === 'string'
          ? entry.license.trim()
          : (typeof entry.license?.type === 'string' ? entry.license.type.trim() : '');
        pkgs.push({
          ecosystem: 'npm',
          name,
          installName,
          aliasedTargetName: isAliasInLock ? entryName : null,
          version: rawVersion,
          license,
          source: posixRel,
          isDev: Boolean(entry.dev),
          hasLicenseField: license.length > 0,
          isLockEntry: true,
          lockResolved: resolved || null,
          isLockLink: isLink,
          isAliasInLock,
          isUnverifiedSource,
          rawUrl,
        });
      }
    } else if (data && typeof data.dependencies === 'object') {
      const walkDeps = (deps, isTopLevel) => {
        for (const [name, entry] of Object.entries(deps || {})) {
          const ver = typeof entry?.version === 'string' ? entry.version.trim() : '';
          const resolved = typeof entry?.resolved === 'string' ? entry.resolved.trim() : '';
          const verSpecInfo = classifyDeclaredNpmSpec(ver);
          let isUnverifiedSource = false;
          let rawUrl = null;
          if (verSpecInfo.isUnverifiedSource) {
            isUnverifiedSource = true;
            rawUrl = ver;
          } else if (!resolved || !isOfficialNpmRegistryUrl(resolved, name, ver || null)) {
            isUnverifiedSource = true;
            rawUrl = resolved || '(missing-resolved)';
          }
          if (isTopLevel) {
            topLevelMap.set(name, {
              installName: name,
              entryName: null,
              name,
              version: ver,
              resolved: resolved || null,
              link: false,
              dev: Boolean(entry?.dev),
              isAliasInLock: verSpecInfo.isNpmAlias,
              isUnverifiedSource,
              rawUrl,
              source: posixRel,
            });
          }
          const license = typeof entry?.license === 'string'
            ? entry.license.trim()
            : (typeof entry?.license?.type === 'string' ? entry.license.type.trim() : '');
          pkgs.push({
            ecosystem: 'npm',
            name,
            installName: name,
            aliasedTargetName: verSpecInfo.aliasedTargetName,
            version: ver,
            license,
            source: posixRel,
            isDev: Boolean(entry?.dev),
            hasLicenseField: license.length > 0,
            isLockEntry: true,
            lockResolved: resolved || null,
            isLockLink: false,
            isAliasInLock: verSpecInfo.isNpmAlias,
            isUnverifiedSource,
            rawUrl,
          });
          if (entry?.dependencies) walkDeps(entry.dependencies, false);
        }
      };
      walkDeps(data.dependencies, true);
    }
  }

  for (const rel of pkgFiles) {
    const posixRel = toPosix(rel);
    const pkgDir = path.posix.dirname(posixRel);
    const abs = path.join(root, rel);
    let raw;
    let data;
    try {
      raw = fs.readFileSync(abs, 'utf8');
      data = JSON.parse(raw);
    } catch (err) {
      pkgs.push({ ecosystem: 'npm', name: posixRel, version: '0', license: '', source: posixRel, parseError: err.message });
      continue;
    }
    const manifestSha256 = sha256LfNormalized(raw);
    const topLevelMap = topLevelLockByDir.get(pkgDir) || null;
    const rootLockDeclared = rootLockDeclaredByDir.get(pkgDir) || null;

    if (data && data.name) {
      pkgs.push({
        ecosystem: 'npm',
        name: data.name,
        version: data.version || '0.0.0',
        license: typeof data.license === 'string' ? data.license : (data.license?.type || ''),
        source: posixRel,
        isDev: false,
        hasLicenseField: data.license !== undefined,
        isManifestRoot: true,
        manifestSha256,
      });
    }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const map = data?.[field];
      if (!map || typeof map !== 'object') continue;
      for (const [depName, depSpec] of Object.entries(map)) {
        const specStr = String(depSpec || 'declared').trim();
        const specInfo = classifyDeclaredNpmSpec(specStr);
        const topLockEntry = topLevelMap ? (topLevelMap.get(depName) || null) : null;
        if (field === 'peerDependencies' && !topLockEntry) continue;
        const rawRootLockSpec = rootLockDeclared?.[field]?.[depName];
        const rootLockSpec = rawRootLockSpec !== undefined && rawRootLockSpec !== null
          ? String(rawRootLockSpec).trim()
          : null;
        pkgs.push({
          ecosystem: 'npm',
          name: depName,
          aliasedTargetName: specInfo.aliasedTargetName,
          version: specStr,
          license: '',
          source: posixRel,
          depField: field,
          isDev: field === 'devDependencies',
          hasLicenseField: false,
          isDeclaredOnly: true,
          isNpmAlias: specInfo.isNpmAlias,
          isGithubShorthand: specInfo.isGithubShorthand,
          isExactSemver: specInfo.isExactSemver,
          isUnverifiedSource: specInfo.isUnverifiedSource,
          rawUrl: specInfo.isUnverifiedSource ? specStr : null,
          manifestSha256,
          hasSiblingLock: topLevelMap !== null,
          hasLockEntry: Boolean(topLockEntry),
          topLockEntry,
          rootLockSpec,
        });
      }
    }
  }

  return pkgs;
}
