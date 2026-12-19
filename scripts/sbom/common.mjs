// Shared constants and pure utilities for the license SBOM guard.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_FAIL = 4;
export const EXIT_USAGE = 2;

const SBOM_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPTS_DIR = path.resolve(SBOM_DIR, '..');
export const DEFAULT_POLICY_PATH = path.join(SCRIPTS_DIR, 'license-sbom-policy.json');

export const IGNORED_DIRS = new Set([
  '.git',
  '.cache',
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

export const REQ_FILE_RE = /^(?:requirements(?:[-_.][A-Za-z0-9._-]+)?\.(?:txt|in|lock))$/i;
export const REQ_LOCK_FILE_RE = /^requirements(?:[-_.][A-Za-z0-9._-]+)?\.lock$/i;
export const IN_FILE_RE = /\.in$/i;
export const DEP_TABLE_NAMES = new Set(['dependencies', 'dev-dependencies', 'build-dependencies']);
export const CARGO_DENY_TIMEOUT_MS = 180000;

export const MANIFEST_EXACT_NAMES = new Set([
  'pyproject.toml',
  'Cargo.toml',
  'Cargo.lock',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'deny.toml',
  'poetry.lock',
  'uv.lock',
  'Pipfile',
  'Pipfile.lock',
]);

export function loadPolicy(policyPath = DEFAULT_POLICY_PATH) {
  return JSON.parse(fs.readFileSync(policyPath, 'utf8'));
}

export function toPosix(p) {
  return String(p || '').replace(/\\/g, '/');
}

export function normalizePkgName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

export function hasIgnoredSegment(rel) {
  return toPosix(rel).split('/').some(seg => IGNORED_DIRS.has(seg));
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function getNestedTable(root, segs) {
  let node = root;
  for (const seg of segs) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    node = node[seg];
  }
  return node;
}

export function sha256LfNormalized(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function isManifestFileName(baseName) {
  const base = String(baseName || '');
  return MANIFEST_EXACT_NAMES.has(base) || REQ_FILE_RE.test(base);
}

export function isPathWithinRoot(candidatePath, realRoot) {
  const rel = path.relative(realRoot, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function hasSymlinkComponent(absRoot, absTarget) {
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'path escapes repository root', isSymlink: false, missing: false };
  }
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let current = absRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    let st;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: false, reason: 'does not exist', isSymlink: false, missing: true };
      }
      return { ok: false, reason: `lstat failed (${err?.code || err?.message})`, isSymlink: false, missing: false };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, reason: 'symlink component denied', isSymlink: true, missing: false };
    }
  }
  let finalStat;
  try {
    finalStat = fs.lstatSync(absTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, reason: 'does not exist', isSymlink: false, missing: true };
    }
    return { ok: false, reason: `lstat failed (${err?.code || err?.message})`, isSymlink: false, missing: false };
  }
  return { ok: true, stat: finalStat, isSymlink: false, missing: false };
}
