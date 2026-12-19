// npm package.json and package-lock.json dependency collector.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';

export function collectNpmPackages(root, files) {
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
