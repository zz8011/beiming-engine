// Fail-closed deny.toml global FSL, copyleft, graph, sources, and allowlist enforcement.
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import fs from 'node:fs';
import path from 'node:path';
import { isPlainObject, toPosix } from './common.mjs';
import { parseTomlDocument } from './toml-parser.mjs';

const FORBIDDEN_ALLOW_RE = /(?:^|[^A-Z0-9])(FSL|A?GPL|LGPL|BUSL|SSPL)(?:[-_\s.]?\d|\b)/i;
const COPYLEFT_RE = /(?:^|[^A-Z0-9])(A?GPL|LGPL|BUSL|SSPL)(?:[-_\s.]?\d|\b)/i;
const FSL_RE = /(?:^|[^A-Z0-9])FSL(?:[-_\s.]|$)/i;
const CONCRETE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?$/;
const OFFICIAL_CARGO_REGISTRY_URL = 'https://github.com/rust-lang/crates.io-index';
const MIN_CONFIDENCE_THRESHOLD = 0.8;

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

function normalizeClarifyHash(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 0xffffffff) {
    return `0x${raw.toString(16).padStart(8, '0')}`;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/_/g, '');
  let num;
  if (/^0x[0-9a-f]+$/i.test(cleaned)) {
    num = BigInt(cleaned);
  } else if (/^\d+$/.test(cleaned)) {
    num = BigInt(cleaned);
  } else {
    return null;
  }
  if (num < 0n || num > 0xffffffffn) return null;
  return `0x${num.toString(16).padStart(8, '0')}`;
}

function normalizeStringSet(arr) {
  return [...new Set(arr.map(s => String(s).trim()))].sort();
}

function sameStringSet(a, b) {
  const sa = normalizeStringSet(a);
  const sb = normalizeStringSet(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

function normalizeLicenseFiles(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return null;
  const out = [];
  for (const item of rawList) {
    if (!isPlainObject(item)) return null;
    const p = typeof item.path === 'string' ? toPosix(item.path).trim() : '';
    const h = normalizeClarifyHash(item.hash);
    if (!p || !h) return null;
    out.push(`${p}\0${h}`);
  }
  return out.sort();
}

function matchesPolicyException(name, version, allowList, policy) {
  const list = Array.isArray(policy?.denyTomlExceptions) ? policy.denyTomlExceptions : [];
  return list.some(item =>
    item
    && item.name === name
    && String(item.version) === version
    && Array.isArray(item.allow)
    && sameStringSet(allowList, item.allow),
  );
}

function matchesPolicyClarify(name, version, expr, normLicFiles, policy) {
  const list = Array.isArray(policy?.denyTomlClarify) ? policy.denyTomlClarify : [];
  return list.some(item => {
    if (!item || item.name !== name || String(item.version) !== version) return false;
    if (String(item.expression || '').trim() !== expr) return false;
    const expectedFiles = normalizeLicenseFiles(item.licenseFiles || item['license-files']);
    if (!expectedFiles || expectedFiles.length !== normLicFiles.length) return false;
    for (let i = 0; i < expectedFiles.length; i++) {
      if (expectedFiles[i] !== normLicFiles[i]) return false;
    }
    return true;
  });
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
  const enforceKeyAllowlist = (table, allowedSet, scopeLabel) => {
    for (const key of Object.keys(table)) {
      if (!allowedSet.has(key)) {
        const raw = typeof table[key] === 'string' ? table[key] : JSON.stringify(table[key]);
        pushViolation(
          `deny.toml:${scopeLabel}.${key}`,
          raw,
          `${scopeLabel}.${key} is not allowed; permitted keys are: ${[...allowedSet].join(', ')}`,
        );
      }
    }
  };

  // Top-level strict key allowlist (rejects legacy targets/all-features/feature-depth/ignore-sources etc.)
  const ALLOWED_TOP_KEYS = new Set(['graph', 'advisories', 'bans', 'licenses', 'sources']);
  enforceKeyAllowlist(doc.data, ALLOWED_TOP_KEYS, 'root');

  // [graph]: strict key allowlist (only all-features = true and no-default-features = false)
  const ALLOWED_GRAPH_KEYS = new Set(['all-features', 'no-default-features']);
  const graph = isPlainObject(doc.data.graph) ? doc.data.graph : null;
  if (!graph) {
    pushViolation(
      'deny.toml:[graph]',
      '',
      '[graph] section is required with all-features = true and no-default-features = false',
    );
  } else {
    if (graph['all-features'] !== true) {
      pushViolation(
        'deny.toml:[graph].all-features',
        String(graph['all-features']),
        `[graph].all-features must be true (got ${JSON.stringify(graph['all-features'])})`,
      );
    }
    if (graph['no-default-features'] !== false) {
      pushViolation(
        'deny.toml:[graph].no-default-features',
        String(graph['no-default-features']),
        `[graph].no-default-features must be false (got ${JSON.stringify(graph['no-default-features'])})`,
      );
    }
    enforceKeyAllowlist(graph, ALLOWED_GRAPH_KEYS, '[graph]');
  }

  // [sources]: strict key allowlist + fail-closed unknown-registry/unknown-git = "deny" + exact allow-git pin
  const ALLOWED_SOURCES_KEYS = new Set(['unknown-registry', 'unknown-git', 'allow-registry', 'allow-git']);
  const sources = isPlainObject(doc.data.sources) ? doc.data.sources : null;
  const allowedGitSet = new Set(
    (Array.isArray(policy?.denyTomlAllowedGitSources) ? policy.denyTomlAllowedGitSources : [])
      .map(s => String(s).trim())
      .filter(Boolean),
  );
  if (!sources) {
    pushViolation(
      'deny.toml:[sources]',
      '',
      '[sources] section is required with unknown-registry = "deny" and unknown-git = "deny"',
    );
  } else {
    enforceKeyAllowlist(sources, ALLOWED_SOURCES_KEYS, '[sources]');
    if (sources['unknown-registry'] !== 'deny') {
      pushViolation(
        'deny.toml:[sources].unknown-registry',
        String(sources['unknown-registry']),
        `[sources].unknown-registry must be "deny" (got ${JSON.stringify(sources['unknown-registry'])})`,
      );
    }
    if (sources['unknown-git'] !== 'deny') {
      pushViolation(
        'deny.toml:[sources].unknown-git',
        String(sources['unknown-git']),
        `[sources].unknown-git must be "deny" (got ${JSON.stringify(sources['unknown-git'])})`,
      );
    }
    if (sources['allow-registry'] !== undefined) {
      if (!Array.isArray(sources['allow-registry'])) {
        pushViolation(
          'deny.toml:[sources].allow-registry',
          String(sources['allow-registry']),
          '[sources].allow-registry must be an array',
        );
      } else {
        for (const reg of sources['allow-registry']) {
          if (typeof reg !== 'string' || reg.trim() !== OFFICIAL_CARGO_REGISTRY_URL) {
            pushViolation(
              'deny.toml:[sources].allow-registry',
              String(reg),
              `[sources].allow-registry must only contain "${OFFICIAL_CARGO_REGISTRY_URL}" (got ${JSON.stringify(reg)})`,
            );
          }
        }
      }
    }
    if (sources['allow-git'] !== undefined) {
      if (!Array.isArray(sources['allow-git'])) {
        pushViolation(
          'deny.toml:[sources].allow-git',
          String(sources['allow-git']),
          '[sources].allow-git must be an array',
        );
      } else {
        for (const gitUrl of sources['allow-git']) {
          const trimmed = typeof gitUrl === 'string' ? gitUrl.trim() : '';
          if (!trimmed || !allowedGitSet.has(trimmed)) {
            pushViolation(
              'deny.toml:[sources].allow-git',
              String(gitUrl),
              `[sources].allow-git entry ${JSON.stringify(gitUrl)} is not pinned in policy.denyTomlAllowedGitSources`,
            );
          }
        }
      }
    }
    if (sources['allow-org'] !== undefined) {
      const allowOrg = sources['allow-org'];
      const hasOrgEntries = isPlainObject(allowOrg)
        ? Object.values(allowOrg).some(v => Array.isArray(v) && v.length > 0)
        : Boolean(allowOrg);
      if (hasOrgEntries) {
        pushViolation(
          'deny.toml:[sources].allow-org',
          '',
          '[sources.allow-org] wildcard git organization allowlisting is forbidden; pin exact repos in allow-git',
        );
      }
    }
  }

  const licenses = isPlainObject(doc.data.licenses) ? doc.data.licenses : null;
  const policyAllowSet = new Set([
    ...(Array.isArray(policy?.allowedSpdx) ? policy.allowedSpdx : []),
    ...(Array.isArray(policy?.allowedWeakCopyleftInDevOrVendored) ? policy.allowedWeakCopyleftInDevOrVendored : []),
  ].map(x => String(x).trim()));

  const ALLOWED_LICENSES_KEYS = new Set(['confidence-threshold', 'allow', 'exceptions', 'clarify', 'private']);
  const ALLOWED_LICENSES_PRIVATE_KEYS = new Set(['ignore']);
  if (licenses) {
    enforceKeyAllowlist(licenses, ALLOWED_LICENSES_KEYS, '[licenses]');
    if (licenses['confidence-threshold'] !== undefined) {
      const rawThresh = licenses['confidence-threshold'];
      const numThresh = typeof rawThresh === 'boolean' ? NaN : Number(rawThresh);
      if (!Number.isFinite(numThresh) || numThresh < MIN_CONFIDENCE_THRESHOLD || numThresh > 1.0) {
        pushViolation(
          'deny.toml:[licenses].confidence-threshold',
          String(rawThresh),
          `[licenses].confidence-threshold must be >= ${MIN_CONFIDENCE_THRESHOLD} and <= 1.0 (got ${JSON.stringify(rawThresh)})`,
        );
      }
    }
    if (licenses.private !== undefined) {
      if (!isPlainObject(licenses.private)) {
        pushViolation(
          'deny.toml:[licenses.private]',
          String(licenses.private),
          '[licenses.private] must be a table with ignore = false',
        );
      } else {
        enforceKeyAllowlist(licenses.private, ALLOWED_LICENSES_PRIVATE_KEYS, '[licenses.private]');
        if (licenses.private.ignore !== false) {
          pushViolation(
            'deny.toml:[licenses.private].ignore',
            String(licenses.private.ignore),
            `[licenses.private].ignore must be false so publish=false crates are audited by cargo-deny (got ${JSON.stringify(licenses.private.ignore)})`,
          );
        }
      }
    }
  }

  if (licenses?.allow !== undefined && !Array.isArray(licenses.allow)) {
    pushViolation('deny.toml:[licenses].allow', String(licenses.allow), '[licenses].allow must be an array');
  } else if (Array.isArray(licenses?.allow)) {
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

  if (licenses?.exceptions !== undefined && !Array.isArray(licenses.exceptions)) {
    pushViolation('deny.toml:[licenses].exceptions', String(licenses.exceptions), '[licenses].exceptions must be an array');
  } else if (Array.isArray(licenses?.exceptions)) {
    for (const entry of licenses.exceptions) {
      if (!isPlainObject(entry)) {
        pushViolation('deny.toml:[licenses].exceptions', '', '[licenses.exceptions] entry must be a table');
        continue;
      }
      const rawAllow = Array.isArray(entry.allow) ? entry.allow : null;
      const allowList = rawAllow ? rawAllow.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : [];
      const { name, version, exact } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';

      if (!rawAllow || allowList.length === 0 || allowList.length !== rawAllow.length) {
        pushViolation(
          crateLabel,
          '',
          `[licenses.exceptions] entry for "${crateLabel}" must declare a non-empty string allow list`,
        );
        continue;
      }

      let hasHardLicenseError = false;
      for (const lic of allowList) {
        if (COPYLEFT_RE.test(lic)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] must never allow copyleft or source-available license "${lic}" (crate=${crateLabel})`,
          );
          hasHardLicenseError = true;
          continue;
        }
        if (FSL_RE.test(lic) && !isAllowedFslCrate(name, version, exact, policy)) {
          pushViolation(
            crateLabel,
            lic,
            `[licenses.exceptions] FSL entry must match an exact policy.fslBoundaryExceptions pin with concrete version (got "${crateLabel}", exact=${exact})`,
          );
          hasHardLicenseError = true;
        }
      }
      if (hasHardLicenseError) continue;

      if (!exact || !name || !version) {
        pushViolation(
          crateLabel,
          allowList.join(', '),
          `[licenses.exceptions] entry "${crateLabel}" must pin an exact concrete version (e.g. crate@x.y.z or version = "=x.y.z")`,
        );
        continue;
      }

      if (!matchesPolicyException(name, version, allowList, policy)) {
        pushViolation(
          crateLabel,
          allowList.join(', '),
          `[licenses.exceptions] entry "${crateLabel}" (allow=[${allowList.join(', ')}]) is not pinned in policy.denyTomlExceptions`,
        );
      }
    }
  }

  if (licenses?.clarify !== undefined && !Array.isArray(licenses.clarify)) {
    pushViolation('deny.toml:[[licenses.clarify]]', String(licenses.clarify), '[[licenses.clarify]] must be an array');
  } else if (Array.isArray(licenses?.clarify)) {
    for (const entry of licenses.clarify) {
      if (!isPlainObject(entry)) {
        pushViolation('deny.toml:[[licenses.clarify]]', '', '[[licenses.clarify]] entry must be a table');
        continue;
      }
      const expr = typeof entry.expression === 'string' ? entry.expression.trim() : '';
      const { name, version, exact } = parsePinnedCrateSpec(entry);
      const crateLabel = name ? (version ? `${name}@${version}` : name) : '(unspecified)';

      if (!expr) {
        pushViolation(
          crateLabel,
          '',
          `[[licenses.clarify]] entry for "${crateLabel}" must declare a non-empty expression`,
        );
        continue;
      }

      if (COPYLEFT_RE.test(expr)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] must not declare copyleft or source-available expression "${expr}" (crate=${crateLabel})`,
        );
        continue;
      }
      if (FSL_RE.test(expr) && !isAllowedFslCrate(name, version, exact, policy)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] FSL expression must match an exact policy.fslBoundaryExceptions pin with concrete version (got "${crateLabel}", exact=${exact})`,
        );
        continue;
      }

      if (!exact || !name || !version) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] entry "${crateLabel}" must pin an exact concrete version (e.g. version = "=x.y.z")`,
        );
        continue;
      }

      const normLicFiles = normalizeLicenseFiles(entry['license-files']);
      if (!normLicFiles) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] entry "${crateLabel}" must declare valid non-empty license-files with path and hash`,
        );
        continue;
      }

      if (!matchesPolicyClarify(name, version, expr, normLicFiles, policy)) {
        pushViolation(
          crateLabel,
          expr,
          `[[licenses.clarify]] entry "${crateLabel}" (expression="${expr}") does not exact-match policy.denyTomlClarify`,
        );
      }
    }
  }

  return { present: true, violations };
}
