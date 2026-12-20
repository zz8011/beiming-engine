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

function collectProdDepNames(manifestObj) {
  const names = new Set();
  if (!manifestObj || typeof manifestObj !== 'object') return names;
  const peerMeta = manifestObj.peerDependenciesMeta && typeof manifestObj.peerDependenciesMeta === 'object'
    ? manifestObj.peerDependenciesMeta
    : null;
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = manifestObj[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const depName of Object.keys(deps)) {
      if (field === 'peerDependencies' && peerMeta?.[depName]?.optional === true) continue;
      names.add(depName);
    }
  }
  return names;
}

function collectOptionalPeerDepNames(manifestObj) {
  const names = new Set();
  if (!manifestObj || typeof manifestObj !== 'object') return names;
  const peerMeta = manifestObj.peerDependenciesMeta && typeof manifestObj.peerDependenciesMeta === 'object'
    ? manifestObj.peerDependenciesMeta
    : null;
  const peers = manifestObj.peerDependencies;
  if (!peerMeta || !peers || typeof peers !== 'object') return names;
  for (const depName of Object.keys(peers)) {
    if (peerMeta[depName]?.optional === true) {
      names.add(depName);
    }
  }
  return names;
}

function indexV1Deps(deps, keyPrefix, nodes) {
  if (!deps || typeof deps !== 'object') return;
  for (const [name, entry] of Object.entries(deps)) {
    if (!entry || typeof entry !== 'object') continue;
    const lockKey = keyPrefix ? `${keyPrefix}/node_modules/${name}` : `node_modules/${name}`;
    nodes[lockKey] = entry;
    if (entry.dependencies && typeof entry.dependencies === 'object') {
      indexV1Deps(entry.dependencies, lockKey, nodes);
    }
  }
}

function computeV1ProdReachableLockKeys(rootDeps, pkgJsonData) {
  const nodes = Object.create(null);
  indexV1Deps(rootDeps, '', nodes);

  const reachable = new Set();
  const queue = [];
  const enqueue = (key) => {
    if (key && !reachable.has(key)) {
      reachable.add(key);
      queue.push(key);
    }
  };

  if (pkgJsonData) {
    for (const depName of collectProdDepNames(pkgJsonData)) {
      enqueue(resolveLockDepKey(nodes, '', depName));
    }
    for (const depName of collectOptionalPeerDepNames(pkgJsonData)) {
      const resolvedKey = resolveLockDepKey(nodes, '', depName);
      if (resolvedKey && !nodes[resolvedKey]?.dev) {
        enqueue(resolvedKey);
      }
    }
  } else if (rootDeps && typeof rootDeps === 'object') {
    for (const [name, entry] of Object.entries(rootDeps)) {
      if (!entry || typeof entry !== 'object') continue;
      if (!entry.dev) {
        enqueue(`node_modules/${name}`);
      }
    }
  }

  // BFS along nested dependencies and hoisted requires edges with cycle protection.
  for (let head = 0; head < queue.length; head++) {
    const curKey = queue[head];
    const curEntry = nodes[curKey];
    if (!curEntry || typeof curEntry !== 'object') continue;
    if (curEntry.dependencies && typeof curEntry.dependencies === 'object') {
      for (const depName of Object.keys(curEntry.dependencies)) {
        const childKey = `${curKey}/node_modules/${depName}`;
        if (Object.prototype.hasOwnProperty.call(nodes, childKey)) {
          enqueue(childKey);
        }
      }
    }
    if (curEntry.requires && typeof curEntry.requires === 'object') {
      for (const depName of Object.keys(curEntry.requires)) {
        enqueue(resolveLockDepKey(nodes, curKey, depName));
      }
    }
  }

  return reachable;
}

function resolveLockDepKey(packages, fromKey, depName) {
  let cur = fromKey;
  while (true) {
    const candidate = cur ? `${cur}/node_modules/${depName}` : `node_modules/${depName}`;
    if (Object.prototype.hasOwnProperty.call(packages, candidate)) {
      return candidate;
    }
    if (!cur) return null;
    const idx = cur.lastIndexOf('/node_modules/');
    if (idx >= 0) {
      cur = cur.slice(0, idx);
    } else if (cur.startsWith('node_modules/')) {
      cur = '';
    } else {
      return null;
    }
  }
}

function computeProdReachableLockKeys(packages, pkgJsonData) {
  const reachable = new Set();
  const queue = [];
  const enqueue = (key) => {
    if (key && !reachable.has(key)) {
      reachable.add(key);
      queue.push(key);
    }
  };
  const rootEntry = Object.prototype.hasOwnProperty.call(packages, '') && packages[''] && typeof packages[''] === 'object'
    ? packages['']
    : null;
  const devOnlyInPkgJson = pkgJsonData?.devDependencies && typeof pkgJsonData.devDependencies === 'object'
    ? pkgJsonData.devDependencies
    : null;
  const peerMetaInPkgJson = pkgJsonData?.peerDependenciesMeta && typeof pkgJsonData.peerDependenciesMeta === 'object'
    ? pkgJsonData.peerDependenciesMeta
    : null;

  const seedNames = new Set();
  for (const name of collectProdDepNames(pkgJsonData)) {
    seedNames.add(name);
  }
  const optionalPeerSeedNames = new Set([
    ...collectOptionalPeerDepNames(pkgJsonData),
    ...collectOptionalPeerDepNames(rootEntry),
  ]);
  for (const name of collectProdDepNames(rootEntry)) {
    // Do not let a stale lock root entry override explicit devDependencies or optional peerDependenciesMeta in package.json.
    if (devOnlyInPkgJson && Object.prototype.hasOwnProperty.call(devOnlyInPkgJson, name) && !seedNames.has(name)) {
      continue;
    }
    if (peerMetaInPkgJson?.[name]?.optional === true && !seedNames.has(name)) {
      optionalPeerSeedNames.add(name);
      continue;
    }
    seedNames.add(name);
  }

  for (const depName of seedNames) {
    enqueue(resolveLockDepKey(packages, '', depName));
  }
  // Seed installed non-dev optional peerDependencies so their transitive deps cannot hide behind dev:true.
  for (const depName of optionalPeerSeedNames) {
    const resolvedKey = resolveLockDepKey(packages, '', depName);
    if (resolvedKey && packages[resolvedKey] && typeof packages[resolvedKey] === 'object' && !packages[resolvedKey].dev) {
      enqueue(resolvedKey);
    }
  }

  // BFS along production dependency edges (including installed non-dev optional peers) with cycle protection.
  for (let head = 0; head < queue.length; head++) {
    const curKey = queue[head];
    const curEntry = packages[curKey];
    if (!curEntry || typeof curEntry !== 'object') continue;
    for (const depName of collectProdDepNames(curEntry)) {
      enqueue(resolveLockDepKey(packages, curKey, depName));
    }
    for (const depName of collectOptionalPeerDepNames(curEntry)) {
      const nextKey = resolveLockDepKey(packages, curKey, depName);
      if (nextKey && packages[nextKey] && typeof packages[nextKey] === 'object' && !packages[nextKey].dev) {
        enqueue(nextKey);
      }
    }
  }

  return reachable;
}

export function collectNpmPackages(root, files) {
  const pkgs = [];
  const lockFiles = files.filter(f => path.basename(f) === 'package-lock.json');
  const pkgFiles = files.filter(f => path.basename(f) === 'package.json');
  const parsedPkgFiles = [];
  const pkgJsonByDir = new Map();
  const topLevelLockByDir = new Map();
  const rootLockDeclaredByDir = new Map();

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
    parsedPkgFiles.push({ posixRel, pkgDir, raw, data });
    if (data && typeof data === 'object') {
      pkgJsonByDir.set(pkgDir, data);
    }
  }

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
    const pkgJsonData = pkgJsonByDir.get(lockDir) || null;

    if (data && typeof data.packages === 'object') {
      const rootEntry = data.packages[''];
      if (rootEntry && typeof rootEntry === 'object') {
        rootLockDeclaredByDir.set(lockDir, {
          dependencies: rootEntry.dependencies && typeof rootEntry.dependencies === 'object' ? rootEntry.dependencies : null,
          devDependencies: rootEntry.devDependencies && typeof rootEntry.devDependencies === 'object' ? rootEntry.devDependencies : null,
          optionalDependencies: rootEntry.optionalDependencies && typeof rootEntry.optionalDependencies === 'object' ? rootEntry.optionalDependencies : null,
          peerDependencies: rootEntry.peerDependencies && typeof rootEntry.peerDependencies === 'object' ? rootEntry.peerDependencies : null,
        });
      }
      const prodReachableKeys = computeProdReachableLockKeys(data.packages, pkgJsonData);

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
        const rawLockDev = Boolean(entry.dev);
        const isProdReachable = prodReachableKeys.has(key);
        const lockDevMismatch = isProdReachable && rawLockDev;
        const effectiveIsDev = isProdReachable ? false : rawLockDev;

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
            dev: rawLockDev,
            prodReachable: isProdReachable,
            lockDevMismatch,
            lockKey: key,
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
          lockKey: key,
          isDev: effectiveIsDev,
          rawLockDev,
          prodReachable: isProdReachable,
          lockDevMismatch,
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
      const prodReachableKeys = computeV1ProdReachableLockKeys(data.dependencies, pkgJsonData);
      const walkDeps = (deps, isTopLevel, keyPrefix) => {
        for (const [name, entry] of Object.entries(deps || {})) {
          const lockKey = keyPrefix ? `${keyPrefix}/node_modules/${name}` : `node_modules/${name}`;
          const ver = typeof entry?.version === 'string' ? entry.version.trim() : '';
          const resolved = typeof entry?.resolved === 'string' ? entry.resolved.trim() : '';
          const verSpecInfo = classifyDeclaredNpmSpec(ver);
          const rawLockDev = Boolean(entry?.dev);
          const isProdReachable = prodReachableKeys.has(lockKey);
          const lockDevMismatch = isProdReachable && rawLockDev;
          const effectiveIsDev = isProdReachable ? false : rawLockDev;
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
              dev: rawLockDev,
              prodReachable: isProdReachable,
              lockDevMismatch,
              lockKey,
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
            lockKey,
            isDev: effectiveIsDev,
            rawLockDev,
            prodReachable: isProdReachable,
            lockDevMismatch,
            hasLicenseField: license.length > 0,
            isLockEntry: true,
            lockResolved: resolved || null,
            isLockLink: false,
            isAliasInLock: verSpecInfo.isNpmAlias,
            isUnverifiedSource,
            rawUrl,
          });
          if (entry?.dependencies) walkDeps(entry.dependencies, false, lockKey);
        }
      };
      walkDeps(data.dependencies, true, '');
    }
  }

  for (const { posixRel, pkgDir, raw, data } of parsedPkgFiles) {
    const manifestSha256 = sha256LfNormalized(raw);
    const topLevelMap = topLevelLockByDir.get(pkgDir) || null;
    const rootLockDeclared = rootLockDeclaredByDir.get(pkgDir) || null;
    const peerMeta = data?.peerDependenciesMeta && typeof data.peerDependenciesMeta === 'object'
      ? data.peerDependenciesMeta
      : null;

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
        const isOptionalPeer = field === 'peerDependencies' && peerMeta?.[depName]?.optional === true;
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
          isOptionalPeer,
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
