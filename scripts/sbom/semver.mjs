// Pure JavaScript npm semver parser and range matcher (zero external dependencies).
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

const CONCRETE_NPM_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const PARTIAL_NPM_SEMVER_RE = /^v?(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)?)?$/;
const NPM_COMPARATOR_RE = /^(>=|<=|>|<|=|\^|~)?(.+)$/;

function parseNpmSemverPre(rawPre) {
  if (!rawPre) return [];
  const parts = rawPre.split('.').map(id => (/^\d+$/.test(id) ? Number(id) : id));
  if (parts.some(id => typeof id === 'number' && !Number.isSafeInteger(id))) return null;
  return parts;
}

function parseNpmSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = CONCRETE_NPM_SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const pre = parseNpmSemverPre(m[4]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch) || !pre) return null;
  return { major, minor, patch, pre };
}

function compareNpmSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const ai = a.pre[i];
    const bi = b.pre[i];
    if (ai === bi) continue;
    const aNum = typeof ai === 'number';
    const bNum = typeof bi === 'number';
    if (aNum && bNum) return ai < bi ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return a.pre.length === b.pre.length ? 0 : (a.pre.length < b.pre.length ? -1 : 1);
}

function parsePartialNpmSemver(raw) {
  const m = PARTIAL_NPM_SEMVER_RE.exec(raw);
  if (!m) return null;
  const isWild = s => s === undefined || s === 'x' || s === 'X' || s === '*';
  const majW = isWild(m[1]);
  const minW = isWild(m[2]);
  const patW = isWild(m[3]);
  if ((majW && (!minW || !patW)) || (minW && !patW) || ((minW || patW) && m[4])) return null;
  const M = majW ? null : Number(m[1]);
  const min = minW ? null : Number(m[2]);
  const p = patW ? null : Number(m[3]);
  const pre = parseNpmSemverPre(m[4]);
  if ((M !== null && !Number.isSafeInteger(M)) || (min !== null && !Number.isSafeInteger(min)) || (p !== null && !Number.isSafeInteger(p)) || !pre) {
    return null;
  }
  return { M, m: min, p, pre };
}

function compileNpmComparatorToken(token) {
  const cm = NPM_COMPARATOR_RE.exec(token);
  if (!cm) return null;
  const op = cm[1] || '';
  const p = parsePartialNpmSemver(cm[2]);
  if (!p) return null;
  const lt = (major, minor, patch, pre = [0]) => ({ op: '<', v: { major, minor, patch, pre } });
  const ge = (major, minor, patch, pre = []) => ({ op: '>=', v: { major, minor, patch, pre } });
  if (op === '^') {
    if (p.M === null) return null;
    const min = p.m ?? 0;
    const pat = p.p ?? 0;
    const upper = (p.m === null || p.M > 0)
      ? lt(p.M + 1, 0, 0)
      : (p.p === null || min > 0 ? lt(0, min + 1, 0) : lt(0, 0, pat + 1));
    return [ge(p.M, min, pat, p.pre), upper];
  }
  if (op === '~') {
    if (p.M === null) return null;
    return [ge(p.M, p.m ?? 0, p.p ?? 0, p.pre), p.m === null ? lt(p.M + 1, 0, 0) : lt(p.M, p.m + 1, 0)];
  }
  if (op === '>') {
    if (p.M === null) return null;
    if (p.m === null) return [ge(p.M + 1, 0, 0)];
    if (p.p === null) return [ge(p.M, p.m + 1, 0)];
    return [{ op: '>', v: { major: p.M, minor: p.m, patch: p.p, pre: p.pre } }];
  }
  if (op === '>=') {
    if (p.M === null) return null;
    return [ge(p.M, p.m ?? 0, p.p ?? 0, p.pre)];
  }
  if (op === '<') {
    if (p.M === null) return null;
    return [lt(p.M, p.m ?? 0, p.p ?? 0, p.m !== null && p.p !== null ? p.pre : [0])];
  }
  if (op === '<=') {
    if (p.M === null) return null;
    if (p.m === null) return [lt(p.M + 1, 0, 0)];
    if (p.p === null) return [lt(p.M, p.m + 1, 0)];
    return [{ op: '<=', v: { major: p.M, minor: p.m, patch: p.p, pre: p.pre } }];
  }
  if (p.M === null) return [ge(0, 0, 0)];
  if (p.m === null) return [ge(p.M, 0, 0), lt(p.M + 1, 0, 0)];
  if (p.p === null) return [ge(p.M, p.m, 0), lt(p.M, p.m + 1, 0)];
  return [{ op: '=', v: { major: p.M, minor: p.m, patch: p.p, pre: p.pre } }];
}

function compileNpmRangeBranch(branch) {
  const trimmed = branch.trim();
  if (!trimmed) return null;
  if (/\s-\s/.test(trimmed)) {
    const parts = trimmed.split(/\s+-\s+/);
    if (parts.length !== 2) return null;
    const low = parsePartialNpmSemver(parts[0].trim());
    const high = parsePartialNpmSemver(parts[1].trim());
    if (!low || !high || low.M === null || high.M === null) return null;
    const comps = [{ op: '>=', v: { major: low.M, minor: low.m ?? 0, patch: low.p ?? 0, pre: low.pre } }];
    if (high.m === null) comps.push({ op: '<', v: { major: high.M + 1, minor: 0, patch: 0, pre: [0] } });
    else if (high.p === null) comps.push({ op: '<', v: { major: high.M, minor: high.m + 1, patch: 0, pre: [0] } });
    else comps.push({ op: '<=', v: { major: high.M, minor: high.m, patch: high.p, pre: high.pre } });
    return comps;
  }
  const normalized = trimmed.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const comps = [];
  for (const token of tokens) {
    const parsed = compileNpmComparatorToken(token);
    if (!parsed) return null;
    comps.push(...parsed);
  }
  return comps;
}

function satisfiesNpmSemverRange(versionStr, rangeStr) {
  const ver = parseNpmSemver(versionStr);
  if (!ver || typeof rangeStr !== 'string') return false;
  const branches = rangeStr.split('||');
  const compiledBranches = [];
  for (const branch of branches) {
    const comps = compileNpmRangeBranch(branch);
    if (!comps) return false;
    compiledBranches.push(comps);
  }
  if (compiledBranches.length === 0) return false;
  return compiledBranches.some(comps => {
    if (ver.pre.length > 0) {
      const allowPre = comps.some(c =>
        c.v.pre.length > 0
        && c.v.major === ver.major
        && c.v.minor === ver.minor
        && c.v.patch === ver.patch,
      );
      if (!allowPre) return false;
    }
    return comps.every(c => {
      const cmp = compareNpmSemver(ver, c.v);
      if (c.op === '=') return cmp === 0;
      if (c.op === '>=') return cmp >= 0;
      if (c.op === '<=') return cmp <= 0;
      if (c.op === '>') return cmp > 0;
      if (c.op === '<') return cmp < 0;
      return false;
    });
  });
}

export { parseNpmSemver, compareNpmSemver, satisfiesNpmSemverRange };
