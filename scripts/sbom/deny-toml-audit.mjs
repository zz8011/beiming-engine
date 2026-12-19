// Fail-closed deny.toml global FSL and copyleft boundary enforcement.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject } from './common.mjs';
import { parseTomlDocument } from './toml-parser.mjs';

const FORBIDDEN_ALLOW_RE = /(?:^|[^A-Z0-9])(FSL|A?GPL|LGPL|BUSL|SSPL)(?:[-_\s.]?\d|\b)/i;
const COPYLEFT_RE = /(?:^|[^A-Z0-9])(A?GPL|LGPL|BUSL|SSPL)(?:[-_\s.]?\d|\b)/i;
const FSL_RE = /(?:^|[^A-Z0-9])FSL(?:[-_\s.]|$)/i;
const CONCRETE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;

function parsePinnedCrateSpec(entry) {
  if (typeof entry.crate === 'string' && entry.crate.trim()) {
    const raw = entry.crate.trim();
    const at = raw.lastIndexOf('@');
    if (at <= 0 || at === raw.length - 1) {
      return { name: raw, version: null, exact: false };
    }
    const name = raw.slice(0, at).trim();
    const rawVer = raw.slice(at + 1).trim();
    // In cargo-deny, `@<concrete>` is an exact pin; comparators (`@=`, `@^`, `@>=`, etc.) are rejected.
    const exact = CONCRETE_VERSION_RE.test(rawVer);
    return { name, version: rawVer, exact };
  }
  const name = typeof entry.name === 'string' ? entry.name.trim() : null;
  const rawVer = typeof entry.version === 'string' ? entry.version.trim() : null;
  if (!name || !rawVer) {
    return { name, version: rawVer || null, exact: false };
  }
  // In TOML table form (`name = "...", version = "..."`), Cargo treats bare "0.1.0" as caret "^0.1.0".
  // Require explicit leading "=" followed by a concrete semver version.
  if (!rawVer.startsWith('=')) {
    return { name, version: rawVer, exact: false };
  }
  const version = rawVer.slice(1).trim();
  const exact = CONCRETE_VERSION_RE.test(version);
  return { name, version: exact ? version : rawVer, exact };
}

function isAllowedFslCrate(name, version, exact, policy) {
  if (!name || !version || !exact || !CONCRETE_VERSION_RE.test(version)) {
    return false;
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
  const policyAllowSet = new Set([
    ...(Array.isArray(policy?.allowedSpdx) ? policy.allowedSpdx : []),
    ...(Array.isArray(policy?.allowedWeakCopyleftInDevOrVendored) ? policy.allowedWeakCopyleftInDevOrVendored : []),
  ].map(x => String(x).trim()));

  if (licenses) {
    for (const key of ['copyleft', 'default', 'unlicensed']) {
      if (licenses[key] !== undefined && licenses[key] !== 'deny') {
        pushViolation(
          `deny.toml:[licenses].${key}`,
          String(licenses[key]),
          `[licenses].${key} must remain "deny" (got ${JSON.stringify(licenses[key])})`,
        );
      }
    }
    if (licenses['allow-osi-fsf-free'] !== undefined && licenses['allow-osi-fsf-free'] !== 'neither') {
      pushViolation(
        'deny.toml:[licenses].allow-osi-fsf-free',
        String(licenses['allow-osi-fsf-free']),
        `[licenses].allow-osi-fsf-free must remain "neither" (got ${JSON.stringify(licenses['allow-osi-fsf-free'])})`,
      );
    }
  }

  if (Array.isArray(licenses?.allow)) {
    for (const item of licenses.allow) {
      if (typeof item !== 'string') {
        pushViolation(
          'deny.toml:[licenses].allow',
          String(item),
          `global [licenses].allow entries must be strings (got ${typeof item})`,
        );
        continue;
      }
      const trimmed = item.trim();
      if (FORBIDDEN_ALLOW_RE.test(trimmed)) {
        pushViolation(
          'deny.toml:[licenses].allow',
          trimmed,
          `global [licenses].allow must not contain FSL/GPL/LGPL/AGPL/BUSL/SSPL identifier "${trimmed}"`,
        );
      } else if (!policyAllowSet.has(trimmed)) {
        pushViolation(
          'deny.toml:[licenses].allow',
          trimmed,
          `global [licenses].allow identifier "${trimmed}" is not in policy allowlist`,
        );
      }
    }
  }

  if (Array.isArray(licenses?.exceptions)) {
    for (const entry of licenses.exceptions) {
      if (!isPlainObject(entry)) continue;
      const allowList = Array.isArray(entry.allow) ? entry.allow.filter(x => typeof x === 'string') : [];
      const { name, version, exact } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';

      for (const lic of allowList) {
        if (COPYLEFT_RE.test(lic)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] must never allow copyleft or source-available license "${lic}" (crate=${crateLabel})`,
          );
          continue;
        }
        if (FSL_RE.test(lic) && !isAllowedFslCrate(name, version, exact, policy)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] FSL entry must match an exact policy.fslBoundaryExceptions pin with concrete version (got "${crateLabel}", exact=${exact})`,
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
      const { name, version, exact } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';
      if (COPYLEFT_RE.test(expr)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] must not declare copyleft or source-available expression "${expr}" (crate=${crateLabel})`,
        );
      } else if (FSL_RE.test(expr) && !isAllowedFslCrate(name, version, exact, policy)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] FSL expression must match an exact policy.fslBoundaryExceptions pin with concrete version (got "${crateLabel}", exact=${exact})`,
        );
      }
    }
  }

  return { present: true, violations };
}
