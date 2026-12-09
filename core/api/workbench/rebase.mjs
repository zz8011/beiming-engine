// 北冥引擎 · Surface 3 作用域路径前缀不相交变基（纯函数，零 Proxy DependencyRecorder）。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/core/src/document/transient.ts

/**
 * Normalize a JSON-pointer-like film patch path (no leading/trailing slashes).
 * @param {unknown} rawPath
 * @returns {string}
 */
export function normalizePath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

/**
 * Two paths overlap when one is identical to or an ancestor/descendant prefix of the other.
 * Empty root path ('') overlaps everything.
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
export function pathsOverlap(pathA, pathB) {
  const a = normalizePath(pathA);
  const b = normalizePath(pathB);
  if (!a || !b) return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Deduplicate overlay ops with last-write-wins semantics per normalized path.
 * @param {Array<{ op?: string, path: string, value?: unknown }>} ops
 * @returns {Array<{ op: string, path: string, value?: unknown }>}
 */
export function dedupeOverlayOps(ops = []) {
  const byPath = new Map();
  for (const entry of ops) {
    if (!entry || typeof entry !== 'object') continue;
    const p = normalizePath(entry.path);
    if (!p) continue;
    const op = entry.op || 'set';
    byPath.delete(p);
    byPath.set(p, op === 'remove' ? { op, path: p } : { op, path: p, value: entry.value });
  }
  return [...byPath.values()];
}

function isHostShotDeleted(shotId, op) {
  if (!shotId || !op) return false;
  const p = normalizePath(op.path);
  const shotPrefix = `shots/${normalizePath(shotId)}`;
  if (!p || p === 'shots') return true;
  if (p === shotPrefix && (op.op === 'remove' || op.value == null)) return true;
  return false;
}

/**
 * Deterministic ~25-line core disjoint path-prefix rebase for `shots/<shotId>/*`.
 * Auto-rebases when concurrent `baseRev..latestRev` ops neither delete the host shot
 * nor overlap `shots/<shotId>/*` or any overlay op path; returns 409 CONFLICT_REV on overlap.
 *
 * @param {{
 *   baseRev: number,
 *   latestRev: number,
 *   shotId?: string | null,
 *   overlayOps?: Array<{ op?: string, path: string, value?: unknown }>,
 *   historyRevs?: Array<{ rev?: number, ops?: Array<{ op?: string, path: string, value?: unknown }> }>,
 * }} params
 */
export function rebaseOverlay({
  baseRev = 0,
  latestRev = baseRev,
  shotId = null,
  overlayOps = [],
  historyRevs = [],
} = {}) {
  const ops = dedupeOverlayOps(overlayOps);
  if (latestRev <= baseRev) {
    return { ok: true, rebased: false, baseRev, targetRev: baseRev, ops };
  }
  const shotScope = shotId ? `shots/${normalizePath(shotId)}` : null;
  const changed = new Set();
  const coveredRevs = new Set();
  let shotDeleted = false;

  for (const revEntry of historyRevs) {
    if (!revEntry || typeof revEntry !== 'object') continue;
    if (!Number.isInteger(revEntry.rev)) {
      return {
        ok: false,
        status: 409,
        code: 'CONFLICT_REV',
        historyIncomplete: true,
        baseRev,
        latestRev,
        shotDeleted: false,
        changed: [],
      };
    }
    if (revEntry.rev <= baseRev || revEntry.rev > latestRev) continue;
    coveredRevs.add(revEntry.rev);
    const revOps = Array.isArray(revEntry.ops) ? revEntry.ops : [];
    for (const serverOp of revOps) {
      if (!serverOp || typeof serverOp !== 'object') continue;
      const sp = normalizePath(serverOp.path);
      if (isHostShotDeleted(shotId, serverOp)) {
        shotDeleted = true;
        changed.add(sp || 'shots');
        continue;
      }
      if ((shotScope && pathsOverlap(shotScope, sp)) || ops.some((o) => pathsOverlap(o.path, sp))) {
        changed.add(sp || '/');
      }
    }
  }

  for (let rev = baseRev + 1; rev <= latestRev; rev += 1) {
    if (!coveredRevs.has(rev)) {
      return {
        ok: false,
        status: 409,
        code: 'CONFLICT_REV',
        historyIncomplete: true,
        baseRev,
        latestRev,
        shotDeleted: false,
        changed: [],
      };
    }
  }

  if (shotDeleted || changed.size > 0) {
    return {
      ok: false,
      status: 409,
      code: 'CONFLICT_REV',
      legacyCode: 'busy.rev-conflict',
      baseRev,
      latestRev,
      shotDeleted,
      changed: [...changed].sort(),
    };
  }
  return { ok: true, rebased: true, baseRev, targetRev: latestRev, ops };
}
