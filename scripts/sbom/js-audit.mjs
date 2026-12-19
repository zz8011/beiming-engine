// npm package.json and package-lock.json dependency collector.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { sha256LfNormalized, toPosix } from './common.mjs';

const UNVERIFIED_NPM_SPEC_RE = /^(?:git\+|git:\/\/|github:|gitlab:|bitbucket:|gist:|https?:\/\/|ssh:\/\/|file:|link:|portal:|tar\+)/i;

export function collectNpmPackages(root, files) {
  const pkgs = [];
  const lockFiles = files.filter(f => path.basename(f) === 'package-lock.json');
  const pkgFiles = files.filter(f => path.basename(f) === 'package.json');
  const lockNamesByDir = new Map();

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
    if (!lockNamesByDir.has(lockDir)) {
      lockNamesByDir.set(lockDir, new Set());
    }
    const lockedNames = lockNamesByDir.get(lockDir);
    if (data && typeof data.packages === 'object') {
      for (const [key, entry] of Object.entries(data.packages)) {
        if (!key || !entry || typeof entry !== 'object') continue;
        const name = entry.name || key.replace(/^.*node_modules\//, '');
        lockedNames.add(name);
        pkgs.push({
          ecosystem: 'npm',
          name,
          version: entry.version || 'unknown',
          license: typeof entry.license === 'string' ? entry.license : (entry.license?.type || ''),
          source: posixRel,
          isDev: Boolean(entry.dev),
          hasLicenseField: entry.license !== undefined,
        });
      }
    } else if (data && typeof data.dependencies === 'object') {
      const walkDeps = (deps) => {
        for (const [name, entry] of Object.entries(deps || {})) {
          lockedNames.add(name);
          pkgs.push({
            ecosystem: 'npm',
            name,
            version: entry?.version || 'unknown',
            license: typeof entry?.license === 'string' ? entry.license : '',
            source: posixRel,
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
    const lockedNames = lockNamesByDir.get(pkgDir) || null;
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
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const map = data?.[field];
      if (!map || typeof map !== 'object') continue;
      for (const [depName, depSpec] of Object.entries(map)) {
        const specStr = String(depSpec || 'declared').trim();
        const isUnverifiedSource = UNVERIFIED_NPM_SPEC_RE.test(specStr);
        pkgs.push({
          ecosystem: 'npm',
          name: depName,
          version: specStr,
          license: '',
          source: posixRel,
          isDev: field === 'devDependencies',
          hasLicenseField: false,
          isDeclaredOnly: true,
          isUnverifiedSource,
          rawUrl: isUnverifiedSource ? specStr : null,
          manifestSha256,
          hasSiblingLock: lockedNames !== null,
          hasLockEntry: Boolean(lockedNames && lockedNames.has(depName)),
        });
      }
    }
  }

  return pkgs;
}
