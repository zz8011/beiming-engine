// 按路径加载外部插件的入口文件（beiming plugin 装的渲染后端）。本文件登记在架构守卫的动态 import 白名单里，所以只放这一件事。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CoreError } from '../../core/kernel/errors.mjs';

// 只依赖内核的错误类型：守卫的白名单点名了本文件，引用图会顺着它走，这里不能再牵出接口层。
const invalid = (expected, received) => new CoreError({ code: 'INVALID_ARGUMENT', path: '/manifest/entry', received, expected, message: expected });

/** 入口文件的真实路径（必须在插件目录之内，符号链接指到外面也不行）和它当前内容的摘要 sha256:<hex>。 */
export async function readPluginEntry(pluginDir, entry) {
  const root = await fs.realpath(pluginDir);
  let real;
  try { real = await fs.realpath(path.resolve(root, String(entry))); } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    throw invalid(`插件目录里没有入口文件 ${entry}（清单 entry 写的是相对插件目录的路径）`, entry);
  }
  const rel = path.relative(root, real);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw invalid('入口文件在插件目录之内（不能用 .. 或符号链接指到外面）', entry);
  const bytes = await fs.readFile(real);
  return { real, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
}

/**
 * 核对入口文件摘要等于 expectedDigest 后再加载；地址带摘要，入口改过再装不会吃到旧模块。
 * shortcut: 只按入口文件内容算摘要，它再 import 的文件不在锁里；要锁整个插件就改成按目录算。
 */
export async function importPluginEntry(pluginDir, entry, expectedDigest) {
  const { real, digest } = await readPluginEntry(pluginDir, entry);
  if (digest !== expectedDigest) {
    throw new CoreError({ code: 'VERIFY_DIGEST_MISMATCH', path: '/manifest/executorDigest', expected: expectedDigest, received: digest, message: `入口文件 ${entry} 的摘要变了：登记的是 ${expectedDigest}，现在是 ${digest}` });
  }
  return import(`${pathToFileURL(real).href}?v=${digest.slice(7, 23)}`);
}
