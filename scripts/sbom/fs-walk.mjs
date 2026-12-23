// Repository file walker with fail-closed symlink detection for manifests and directories.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { IGNORED_DIRS, isManifestFileName, isPathWithinRoot, toPosix } from './common.mjs';

function buildAllowedSymlinkMap(policy) {
  const map = new Map();
  for (const entry of policy?.allowedRepoSymlinks || []) {
    if (entry && typeof entry.path === 'string' && typeof entry.target === 'string') {
      map.set(toPosix(entry.path), entry.target);
    }
  }
  return map;
}

export const DEFAULT_SOURCE_SCAN_EXT_RE = /\.(?:py|pyi|mjs|cjs|js|ts|tsx|sh|bash|zsh|go|rs|yaml|yml|toml|json)$/i;

export function walkRepoFiles(root, { policy = null, sourceExtRe = DEFAULT_SOURCE_SCAN_EXT_RE } = {}) {
  const effectiveSourceExtRe = sourceExtRe == null ? DEFAULT_SOURCE_SCAN_EXT_RE : sourceExtRe;
  if (!(effectiveSourceExtRe instanceof RegExp)) {
    return {
      files: [],
      violations: [{
        rule: 'MANIFEST_PARSE_ERROR',
        ecosystem: 'all',
        package: '(walk)',
        version: '',
        license: '',
        source: '.',
        message: 'walkRepoFiles sourceExtRe must be a RegExp',
      }],
    };
  }
  const absRoot = path.resolve(root);
  let realRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch (err) {
    return {
      files: [],
      violations: [{
        rule: 'MANIFEST_PARSE_ERROR',
        ecosystem: 'all',
        package: '(root)',
        version: '',
        license: '',
        source: '.',
        message: `failed to resolve repository root: ${err.message}`,
      }],
    };
  }

  const allowedSymlinks = buildAllowedSymlinkMap(policy);
  const files = [];
  const violations = [];

  const pushSymlinkViolation = (childRel, reason) => {
    violations.push({
      rule: 'SYMLINK_MANIFEST_DENIED',
      ecosystem: 'all',
      package: childRel,
      version: '',
      license: '',
      source: childRel,
      message: `symlink denied at "${childRel}": ${reason}`,
    });
  };

  const walk = (rel) => {
    let entries;
    try {
      entries = fs.readdirSync(path.join(absRoot, rel), { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'EACCES') return;
      throw err;
    }
    for (const ent of entries) {
      const childRel = toPosix(rel ? `${rel}/${ent.name}` : ent.name);
      const childAbs = path.join(absRoot, childRel);

      if (ent.isSymbolicLink()) {
        // Manifest-named symlinks are unconditionally rejected, even if listed in allowedRepoSymlinks.
        if (isManifestFileName(ent.name)) {
          pushSymlinkViolation(childRel, 'manifest/lockfile must not be a symbolic link');
          continue;
        }
        // Source-scanned symlinks are unconditionally fail-closed (prevents bypassing blacklist via ignored dir/unscanned target).
        if (effectiveSourceExtRe.test(ent.name)) {
          pushSymlinkViolation(childRel, 'source-scanned file must not be a symbolic link (source_symlink_not_allowed)');
          continue;
        }
        if (IGNORED_DIRS.has(ent.name)) continue;

        let linkTarget;
        try {
          linkTarget = fs.readlinkSync(childAbs);
        } catch (err) {
          pushSymlinkViolation(childRel, `unreadable symbolic link (${err?.code || err?.message})`);
          continue;
        }

        const pinnedTarget = allowedSymlinks.get(childRel);
        if (pinnedTarget !== undefined) {
          if (toPosix(linkTarget) !== toPosix(pinnedTarget)) {
            pushSymlinkViolation(childRel, 'pinned symlink target changed');
          }
          // Do not traverse pinned symlinks.
          continue;
        }

        let targetStat = null;
        let statErr = null;
        try {
          targetStat = fs.statSync(childAbs);
        } catch (err) {
          statErr = err;
        }

        if (statErr || !targetStat) {
          pushSymlinkViolation(childRel, `dangling or unreadable symbolic link (${statErr?.code || 'unknown'})`);
          continue;
        }
        if (targetStat.isDirectory()) {
          pushSymlinkViolation(childRel, 'unignored directory symbolic link is denied');
          continue;
        }
        try {
          const resolved = fs.realpathSync(childAbs);
          if (!isPathWithinRoot(resolved, realRoot)) {
            pushSymlinkViolation(childRel, 'symbolic link target escapes repository root');
          }
        } catch (err) {
          pushSymlinkViolation(childRel, `failed to resolve symbolic link target (${err?.code || err?.message})`);
        }
        continue;
      }

      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        walk(childRel);
      } else if (ent.isFile()) {
        files.push(childRel);
      }
    }
  };

  walk('');
  return { files, violations };
}
