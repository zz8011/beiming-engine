// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  SYNC_TX_TIMEOUT_MS, atomicWriteFileSync, openSqliteWalSync, withSqliteBusyRetrySync, withSqliteTxSync,
} from '../../core/foundation/index.mjs';

const digest = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
const TOKEN_RE = /^bm(a|w)_[0-9a-f]{48}$/;
export const authFile = (dataDir) => join(dataDir, 'auth.json');
const empty = () => ({ format: 'api-auth/0.1', accounts: [], workspaces: {} });

function parse(text) {
  const data = JSON.parse(text);
  if (data?.format !== 'api-auth/0.1' || !Array.isArray(data.accounts) || !data.workspaces
    || typeof data.workspaces !== 'object' || Array.isArray(data.workspaces)) throw new Error('令牌表损坏');
  return data;
}

function withTokens(dir, edit) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = authFile(dir);
  const dbFile = join(dir, 'auth.sqlite');
  const existingDb = statSync(dbFile, { throwIfNoEntry: false });
  if (!existingDb) {
    try { closeSync(openSync(dbFile, 'wx', 0o600)); }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (process.platform !== 'win32' && (statSync(dbFile).mode & 0o777) !== 0o600) chmodSync(dbFile, 0o600);
    }
  } else if (process.platform !== 'win32' && (existingDb.mode & 0o777) !== 0o600) {
    chmodSync(dbFile, 0o600);
  }
  const { db, close } = openSqliteWalSync(dbFile, { busyTimeoutMs: SYNC_TX_TIMEOUT_MS });
  let mirror = null;
  let replaced = false;
  try {
    return withSqliteTxSync(db, () => {
      mirror = null;
      replaced = false;
      db.exec('CREATE TABLE IF NOT EXISTS auth (id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT NOT NULL, mirrorHash TEXT)');
      const stat = statSync(file, { throwIfNoEntry: false });
      if (process.platform !== 'win32' && stat && (stat.mode & 0o777) !== 0o600) chmodSync(file, 0o600);
      mirror = stat ? readFileSync(file, 'utf8') : null;
      const previous = mirror ?? db.prepare('SELECT snapshot FROM auth WHERE id=1').get()?.snapshot;
      const data = previous === undefined ? empty() : parse(previous);
      const result = edit(data);
      const snapshot = `${JSON.stringify(data, null, 2)}\n`;
      db.prepare('INSERT OR REPLACE INTO auth VALUES (1, ?, ?)').run(snapshot, digest(snapshot));
      if (mirror !== snapshot) {
        atomicWriteFileSync(file, snapshot, { mode: 0o600 });
        replaced = true;
      }
      return result;
    }, {
      timeoutMs: SYNC_TX_TIMEOUT_MS,
      onRollback: (err) => {
        if (replaced || err?.stage === 'fsyncDir') {
          if (mirror === null) {
            try { unlinkSync(file); } catch (unlinkErr) { if (unlinkErr.code !== 'ENOENT') throw unlinkErr; }
          } else {
            atomicWriteFileSync(file, mirror, { mode: 0o600 });
          }
          replaced = false;
        }
      },
    });
  } finally { close(); }
}

function readTokens(dir) {
  try { return parse(readFileSync(authFile(dir), 'utf8')); }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  const dbFile = join(dir, 'auth.sqlite');
  if (!statSync(dbFile, { throwIfNoEntry: false })) return empty();
  const { db, close } = openSqliteWalSync(dbFile, { busyTimeoutMs: SYNC_TX_TIMEOUT_MS, readOnly: true });
  try {
    return withSqliteBusyRetrySync(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='auth'").get()) return empty();
      const row = db.prepare('SELECT snapshot FROM auth WHERE id=1').get();
      return row ? parse(row.snapshot) : empty();
    }, { timeoutMs: SYNC_TX_TIMEOUT_MS });
  } finally { close(); }
}

export function issueAccountToken(dataDir, { name = 'account' } = {}) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new TypeError('账户名只收 1 到 64 个 ASCII 字母、数字、_ . -');
  const token = `bma_${randomBytes(24).toString('hex')}`;
  withTokens(dataDir, data => data.accounts.push({ name, sha256: digest(token) }));
  return token;
}

export function issueWorkspaceToken(dataDir, filmId, { account } = {}) {
  const token = `bmw_${randomBytes(24).toString('hex')}`;
  withTokens(dataDir, data => Object.defineProperty(data.workspaces, filmId, {
    value: { sha256: digest(token), ...(account ? { account } : {}) }, enumerable: true, configurable: true,
  }));
  return token;
}

const same = (a, b) => /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export function verifyToken(dataDir, token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const data = readTokens(dataDir);
  const hash = digest(token);
  if (token.startsWith('bma_')) {
    const hit = data.accounts.find(a => same(a.sha256, hash));
    return hit ? { kind: 'account', name: hit.name } : null;
  }
  for (const [filmId, entry] of Object.entries(data.workspaces)) if (same(entry.sha256, hash)) return { kind: 'workspace', filmId };
  return null;
}

export function identify(dataDir, header) {
  const match = /^Bearer\s+(\S+)$/.exec(typeof header === 'string' ? header.trim() : '');
  return verifyToken(dataDir, match?.[1]);
}

export function revokeToken(dataDir, token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
  return withTokens(dataDir, data => {
    const hash = digest(token);
    const index = data.accounts.findIndex(item => same(item.sha256, hash));
    if (index >= 0) { data.accounts.splice(index, 1); return true; }
    const film = Object.keys(data.workspaces).find(id => same(data.workspaces[id].sha256, hash));
    if (film === undefined) return false;
    return delete data.workspaces[film];
  });
}

export function listTokens(dataDir) {
  const data = readTokens(dataDir);
  return [...data.accounts.map(({ name }) => ({ kind: 'account', name })),
    ...Object.keys(data.workspaces).map(filmId => ({ kind: 'workspace', filmId }))];
}

export function authorize(who, route, filmId) {
  if (!who) return '没有带有效的令牌（Authorization: Bearer <令牌>）';
  if (route.auth === 'account') return who.kind === 'account' ? null : '这个动词要账户令牌，工作区令牌不能用';
  if (who.kind !== 'workspace') return '这个动词要这部片的工作区令牌（POST /v1/films 交回的 token）';
  if (filmId === undefined || who.filmId !== filmId) return '工作区令牌只能访问它自己那部片';
  return null;
}
