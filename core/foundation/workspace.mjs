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

export function readWorkspace(root) {
  const file = path.join(root, MARKER);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* 下面统一报 */ }
  if (typeof doc?.version !== 'string' || typeof doc.files !== 'object' || doc.files === null) {
    throw new CliError('contract.workspace-marker', `${file} 读不出来，认不出这个做片目录是哪一版`, '再运行一次 beiming setup：引擎文件重新放一遍，和安装包不一样的先另存到 engine-backup/，films/ 不会动');
  }
  return doc;
}

export function changedFiles(root, ws) {
  return Object.keys(ws.files).filter((rel) => {
    try { return fileSha256(path.join(root, rel)) !== ws.files[rel]; } catch { return true; }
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
