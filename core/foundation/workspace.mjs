// 北冥 · 做片目录：从 npm 装好引擎的人放片子的文件夹，和仓库同一套目录结构，作品照样用 ../../engine/… 引用引擎。
// 引擎文件由安装包放进来（tools/env/lib/workspace.mjs 的 syncWorkspace），版本与每个文件的 sha256 记在 MARKER 里；films/ 归使用者。这里只读。
//   findHome(from)          从 from 往上找最近的做片目录或仓库检出 → { kind: 'workspace' | 'checkout', root } | null
//   readWorkspace(root)     → { version, files: { 相对路径: sha256 } }；不是做片目录返回 null
//   changedFiles(root, ws)  放进来之后被改过或删掉的引擎文件（相对路径）
//   packagedEngine(root)    做片目录里引擎的来源 { commit, short, dirty }，运行记录用它代替 git 提交；不是做片目录返回 null
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CliError } from './cli.mjs';

export const MARKER = '.beiming-workspace.json';
export const PACKAGE = 'beiming-engine-server';
export const BACKUP_DIR = 'engine-backup';
export const BACKUP_VERSION_RE = /^[A-Za-z0-9._-]+$/;

const PROTECTED_TOP_LEVEL = new Set(['films', BACKUP_DIR, '.git', 'node_modules', MARKER.toLowerCase()]);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export const isValidSemver = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 && SEMVER_RE.test(v);
export const isValidSha256 = (v) => typeof v === 'string' && SHA256_RE.test(v);
export const isProtectedTopLevel = (name) => typeof name === 'string' && PROTECTED_TOP_LEVEL.has(name.toLowerCase());

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export function isSafeWorkspacePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.includes('\0') || rel.includes('\\') || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.endsWith('/')) return false;
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false;
  const parts = rel.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') return false;
  }
  return !isProtectedTopLevel(parts[0]);
}

export const fileSha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// 锁文件只在仓库检出里有：标记丢了的做片目录不会被当成检出
function isCheckout(dir) {
  if (!fs.existsSync(path.join(dir, 'package-lock.json')) || !fs.existsSync(path.join(dir, 'tools', 'cli.mjs'))) return false;
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === PACKAGE; } catch { return false; }
}

export function findHome(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, MARKER))) return { kind: 'workspace', root: dir };
    if (isCheckout(dir)) return { kind: 'checkout', root: dir };
    if (path.dirname(dir) === dir) return null;
  }
}

function markerError(file, detail) {
  return new CliError(
    'contract.workspace-marker',
    `${file} ${detail}`,
    '再运行一次 beiming setup：引擎文件重新放一遍，和安装包不一样的先另存到 engine-backup/，films/ 不会动',
  );
}

export function readWorkspace(root) {
  const file = path.join(root, MARKER);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw new CliError('contract.workspace-symlink', `${file} 是符号链接，拒绝读取`, '移除该符号链接后，再运行一次 beiming setup');
  }
  if (!st.isFile()) throw markerError(file, '不是普通文件，认不出这个做片目录是哪一版');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* 下面统一报 */ }
  if (!isPlainObject(doc) || !isValidSemver(doc.version) || !isPlainObject(doc.files)) {
    throw markerError(file, '读不出来，认不出这个做片目录是哪一版');
  }
  for (const rel of Object.keys(doc.files)) {
    if (!isSafeWorkspacePath(rel)) throw markerError(file, `包含不安全的路径项（${rel}）`);
    if (!isValidSha256(doc.files[rel])) throw markerError(file, `包含非法的文件摘要（${rel}）`);
  }
  return doc;
}

export function changedFiles(root, ws) {
  let rootReal;
  try { rootReal = fs.realpathSync.native(path.resolve(root)); } catch { return Object.keys(ws.files); }
  return Object.keys(ws.files).filter((rel) => {
    if (!isSafeWorkspacePath(rel)) return true;
    const parts = rel.split('/');
    let cur = rootReal;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      const st = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return true;
      if (i < parts.length - 1 && !st.isDirectory()) return true;
    }
    try { return fileSha256(cur) !== ws.files[rel]; } catch { return true; }
  });
}

export function packagedEngine(root) {
  const ws = readWorkspace(root);
  if (!ws) return null;
  return {
    commit: `${PACKAGE}@${ws.version}`,
    // 运行号的尾巴只认十六进制（engine/production/state.js、tools/film/lib/rundir.mjs）：用引擎文件清单的指纹，同一版处处相同
    short: createHash('sha256').update(JSON.stringify(ws.files)).digest('hex').slice(0, 8),
    dirty: changedFiles(root, ws).length > 0,
  };
}
