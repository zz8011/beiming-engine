// Fail-closed deny.toml global FSL and copyleft boundary enforcement.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject } from './common.mjs';
import { parseTomlDocument } from './toml-parser.mjs';

const FORBIDDEN_ALLOW_RE = /(?:^|[^A-Z0-9])(FSL|A?GPL|LGPL)(?:[-_\s.]?\d|\b)/i;
const COPYLEFT_RE = /(?:^|[^A-Z0-9])(A?GPL|LGPL)(?:[-_\s.]?\d|\b)/i;
const FSL_RE = /(?:^|[^A-Z0-9])FSL(?:[-_\s.]|$)/i;
const CONCRETE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

function parsePinnedCrateSpec(entry) {
  if (typeof entry.crate === 'string' && entry.crate.trim()) {
    const raw = entry.crate.trim();
    const at = raw.lastIndexOf('@');
    if (at <= 0 || at === raw.length - 1) {
      return { name: raw, version: null };
    }
    return {
      name: raw.slice(0, at).trim(),
      version: raw.slice(at + 1).trim(),
    };
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : null;
  const rawVer = typeof entry.version === 'string' ? entry.version.trim() : null;
  const version = rawVer ? rawVer.replace(/^=/, '').trim() : null;
  return { name, version: version || null };
}

function isAllowedFslCrate(name, version, policy) {
  if (!name || !version || !CONCRETE_VERSION_RE.test(version)) {
    return false;
  }
  if (name.startsWith('beiming-r3d-')) {
    return true;
  }
  const pinnedList = Array.isArray(policy?.fslBoundaryExceptions) ? policy.fslBoundaryExceptions : [];
  return pinnedList.some(item => item && item.name === name && String(item.version) === version);
}

export function auditDenyToml(absRoot, policy = {}) {
  const denyPath = path.join(absRoot, 'deny.toml');
  let st;
  try {
    st = fs.lstatSync(denyPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { present: false, violations: [] };
    }
    return {
      present: true,
      violations: [{
        rule: 'DENY_TOML_POLICY_VIOLATION',
        ecosystem: 'cargo',
        package: 'deny.toml',
        version: '',
        license: '',
        source: 'deny.toml',
        message: `failed to stat deny.toml: ${err.message}`,
      }],
    };
  }

  if (st.isSymbolicLink()) {
    return {
      present: true,
      violations: [{
        rule: 'SYMLINK_MANIFEST_DENIED',
        ecosystem: 'cargo',
        package: 'deny.toml',
        version: '',
        license: '',
        source: 'deny.toml',
        message: 'deny.toml must not be a symbolic link',
      }],
    };
  }

  let doc;
  try {
    doc = parseTomlDocument(fs.readFileSync(denyPath, 'utf8'));
  } catch (err) {
    return {
      present: true,
      violations: [{
        rule: 'DENY_TOML_POLICY_VIOLATION',
        ecosystem: 'cargo',
        package: 'deny.toml',
        version: '',
        license: '',
        source: 'deny.toml',
        message: `failed to parse deny.toml: ${err.message}`,
      }],
    };
  }

  const violations = [];
  const pushViolation = (pkg, license, message) => {
    violations.push({
      rule: 'DENY_TOML_POLICY_VIOLATION',
      ecosystem: 'cargo',
      package: pkg,
      version: '',
      license,
      source: 'deny.toml',
      message,
    });
  };

  const licenses = isPlainObject(doc.data.licenses) ? doc.data.licenses : null;
  if (Array.isArray(licenses?.allow)) {
    for (const item of licenses.allow) {
      if (typeof item !== 'string') continue;
      if (FORBIDDEN_ALLOW_RE.test(item)) {
        pushViolation(
          'deny.toml:[licenses].allow',
          item,
          `global [licenses].allow must not contain FSL/GPL/LGPL/AGPL identifier "${item}"`,
        );
      }
    }
  }

  if (Array.isArray(licenses?.exceptions)) {
    for (const entry of licenses.exceptions) {
      if (!isPlainObject(entry)) continue;
      const allowList = Array.isArray(entry.allow) ? entry.allow.filter(x => typeof x === 'string') : [];
      const { name, version } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';

      for (const lic of allowList) {
        if (COPYLEFT_RE.test(lic)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] must never allow copyleft license "${lic}" (crate=${crateLabel})`,
          );
          continue;
        }
        if (FSL_RE.test(lic) && !isAllowedFslCrate(name, version, policy)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] FSL entry must pin a concrete beiming-r3d-*@<version> or exact policy-pinned packages/r3d crate (got "${crateLabel}")`,
          );
        }
      }
    }
  }

  if (Array.isArray(licenses?.clarify)) {
    for (const entry of licenses.clarify) {
      if (!isPlainObject(entry)) continue;
      const expr = typeof entry.expression === 'string' ? entry.expression.trim() : '';
      if (!expr) continue;
      const { name, version } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';
      if (COPYLEFT_RE.test(expr)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] must not declare copyleft expression "${expr}" (crate=${crateLabel})`,
        );
      } else if (FSL_RE.test(expr) && !isAllowedFslCrate(name, version, policy)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] FSL expression must pin a concrete beiming-r3d-*@<version> or exact policy-pinned packages/r3d crate (got "${crateLabel}")`,
        );
      }
    }
  }

  return { present: true, violations };
}
