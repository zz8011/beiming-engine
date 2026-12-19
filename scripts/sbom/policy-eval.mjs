// SPDX expression parsing, copyleft blocking, blacklist matching, and exception evaluation.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { normalizePkgName, toPosix } from './common.mjs';

export function parseSpdxTerms(expr) {
  return String(expr || '')
    .replace(/[()]/g, ' ')
    .split(/\s+(?:AND|OR)\s+/i)
    .map(s => s.trim())
    .filter(Boolean);
}

export function isDeniedCopyleftTerm(term, policy) {
  const upper = term.trim().toUpperCase();
  for (const exact of policy.copyleftDenyExact || []) {
    if (upper === exact.toUpperCase()) return true;
  }
  for (const prefix of policy.copyleftDenyPrefixes || []) {
    if (upper.startsWith(prefix.toUpperCase())) return true;
  }
  if (/(?:^|[^A-Z0-9])(A?GPL|LGPL)(?:[-_\s.]?\d|\b)/i.test(term)) {
    return true;
  }
  return false;
}

export function isAllowedTerm(term, policy, { isDevOrVendored = false } = {}) {
  const t = term.trim();
  const allowed = new Set((policy.allowedSpdx || []).map(x => x.toLowerCase()));
  if (allowed.has(t.toLowerCase())) return true;
  if (isDevOrVendored) {
    const weak = new Set((policy.allowedWeakCopyleftInDevOrVendored || []).map(x => x.toLowerCase()));
    if (weak.has(t.toLowerCase())) return true;
  }
  return false;
}

export function matchesReviewedException(pkg, policy) {
  const normName = normalizePkgName(pkg.name);
  const normLic = String(pkg.license || '').trim().toLowerCase();
  const srcPosix = toPosix(pkg.source);
  for (const ex of policy.reviewedExceptions || []) {
    if (ex.ecosystem && ex.ecosystem !== pkg.ecosystem) continue;
    if (ex.license && ex.license.trim().toLowerCase() !== normLic) continue;
    if (ex.version && String(pkg.version || '') !== String(ex.version)) continue;
    if (ex.path && toPosix(ex.path) !== srcPosix) continue;
    if (ex.sha256) {
      if (!pkg.manifestSha256 || String(pkg.manifestSha256).toLowerCase() !== String(ex.sha256).trim().toLowerCase()) {
        continue;
      }
    }
    if (ex.name && normalizePkgName(ex.name) !== normName) continue;
    if (ex.name || (ex.path && ex.sha256)) return ex;
  }
  return null;
}

function isConcreteVersion(version) {
  const v = String(version || '').trim();
  return Boolean(v) && !['unknown', 'declared', 'workspace'].includes(v) && !/^[<>^~*=!]/.test(v);
}

export function findExceptionVersionDrift(pkg, policy) {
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

export function matchBannedKeyword(value, policy) {
  const normalized = normalizePkgName(value);
  if (!normalized) return null;
  for (const kw of policy.bannedPackageKeywords || []) {
    const k = normalizePkgName(kw);
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
    if (re.test(normalized)) return kw;
  }
  return null;
}

export function evaluateLicenseExpression(licenseExpr, policy, context) {
  const raw = String(licenseExpr || '').trim();
  if (!raw || raw.toUpperCase() === 'UNKNOWN' || raw.toUpperCase() === 'MISSING') {
    return { status: 'missing', reason: 'no license metadata declared' };
  }

  if (isAllowedTerm(raw, policy, context)) {
    return { status: 'allowed', reason: null };
  }

  const hasOr = /\s+OR\s+/i.test(raw);
  const hasAnd = /\s+AND\s+/i.test(raw);

  if (hasOr && !hasAnd) {
    const branches = raw.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map(s => s.trim()).filter(Boolean);
    const allowedBranch = branches.find(b => isAllowedTerm(b, policy, context) && !isDeniedCopyleftTerm(b, policy));
    if (allowedBranch) {
      return { status: 'allowed', reason: `dual-license branch selected: ${allowedBranch}` };
    }
  }

  const terms = parseSpdxTerms(raw);
  const copyleftHits = terms.filter(t => isDeniedCopyleftTerm(t, policy));
  if (copyleftHits.length > 0) {
    return { status: 'denied-copyleft', reason: `copyleft license term(s) blocked: ${copyleftHits.join(', ')}` };
  }

  if (terms.length > 0 && terms.every(t => isAllowedTerm(t, policy, context))) {
    return { status: 'allowed', reason: null };
  }

  return { status: 'unapproved', reason: `license "${raw}" is not in the permissive SPDX allowlist` };
}
