#!/usr/bin/env node
// 北冥引擎 · npm 发版根级 README 隔离门禁（Fail-Closed）：
//   check-pack <pack.json>   断言 npm pack --json 产物根目录仅含 README.md（严禁 README.zh-CN.md 等混入）
//   check-root [--root dir]  断言工作区根目录仅含普通文件 README.md 且含指向 README.zh-CN.md 的绝对链接
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { isMain } from '../../core/foundation/cli.mjs';

export const ZH_MIRROR_URL = 'https://github.com/zz8011/beiming-engine/blob/main/README.zh-CN.md';
export const ROOT_README_NAME_RE = /^readme(?:\..+)?$/i;

/** 在 npm pack --json 输出中递归定位含 filename 与 files 的包元数据对象（兼容 npm 10/11）。 */
export function findPackMeta(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return null;
  if (typeof node.filename === 'string' && Array.isArray(node.files)) return node;
  for (const value of Object.values(node)) {
    const found = findPackMeta(value, depth + 1);
    if (found) return found;
  }
  return null;
}

/** Fail-Closed 校验 npm pack --json 根目录 README：有且仅有 README.md。 */
export function validatePackManifest(packPayload) {
  const meta = findPackMeta(typeof packPayload === 'string' ? JSON.parse(packPayload) : packPayload);
  if (!meta || meta.files.length === 0) throw new Error('npm pack --json 缺少有效的 filename / files 清单');
  const rootReadmes = meta.files
    .map(item => String(item?.path ?? '').replaceAll('\\', '/').replace(/^\.\//, ''))
    .filter(rel => rel && !rel.includes('/') && (ROOT_README_NAME_RE.test(rel) || /^readme/i.test(rel)));
  if (rootReadmes.length !== 1 || rootReadmes[0] !== 'README.md') {
    throw new Error(`npm pack 产物根目录必须且只能包含 README.md，实际命中：${rootReadmes.join(', ') || '(无)'}`);
  }
  return { filename: meta.filename, entryCount: meta.files.length, rootReadmes };
}

/** Fail-Closed 校验工作区根目录仅保留英文默认普通文件 README.md，且包含中文版 GitHub 绝对链接。 */
export function validatePublishWorkspaceRoot(rootDir = process.cwd()) {
  const absRoot = path.resolve(rootDir);
  const rootReadmeFiles = [];
  for (const entry of fs.readdirSync(absRoot, { withFileTypes: true })) {
    if (!ROOT_README_NAME_RE.test(entry.name) && !/^readme/i.test(entry.name)) continue;
    const st = fs.lstatSync(path.join(absRoot, entry.name));
    if (st.isSymbolicLink()) throw new Error(`工作区根目录不允许符号链接 README：${entry.name}`);
    if (st.isFile()) rootReadmeFiles.push(entry.name);
  }
  if (rootReadmeFiles.length !== 1 || rootReadmeFiles[0] !== 'README.md') {
    throw new Error(`发版工作区根目录必须且只能包含 README.md，实际命中：${rootReadmeFiles.join(', ') || '(无)'}`);
  }
  const content = fs.readFileSync(path.join(absRoot, 'README.md'), 'utf8');
  if (!content.includes(ZH_MIRROR_URL)) throw new Error(`README.md 缺少指向中文版的 GitHub 绝对链接：${ZH_MIRROR_URL}`);
  if (/^## 这是什么$/m.test(content)) throw new Error('README.md 命中中文默认标题（## 这是什么），拒绝按英文默认发布');
  return { rootReadmeFiles, readmeBytes: Buffer.byteLength(content, 'utf8') };
}

function runCli([cmd, ...rest]) {
  if (cmd === 'check-pack' && rest.length === 1 && rest[0]) {
    const res = validatePackManifest(fs.readFileSync(path.resolve(rest[0]), 'utf8'));
    return console.log(`OK check-pack: ${res.filename} (${res.entryCount} files, root=${res.rootReadmes.join(',')})`);
  }
  if (cmd === 'check-root' && (rest.length === 0 || (rest.length === 2 && rest[0] === '--root' && rest[1]))) {
    const res = validatePublishWorkspaceRoot(rest[1] ?? process.cwd());
    return console.log(`OK check-root: ${res.rootReadmeFiles.join(',')} (${res.readmeBytes} bytes)`);
  }
  throw new Error('用法：node tools/ci/release-readme-gate.mjs <check-pack <pack.json>|check-root [--root <目录>]>');
}

if (isMain(import.meta.url)) {
  try { runCli(process.argv.slice(2)); } catch (err) {
    console.error(`::error title=README 发版门禁拦截::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
