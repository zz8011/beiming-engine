// 按路径加载作品模块（八动词出片用）。本文件登记在架构守卫的动态 import 白名单里，所以只放这一件事。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CoreError } from '../../core/kernel/errors.mjs';

// 只依赖内核的错误类型：守卫的白名单点名了本文件，引用图会顺着它走，这里不能再牵出接口层。
const invalid = (expected, received) => new CoreError({ code: 'INVALID_ARGUMENT', path: '/module', received, expected });

/** 作品模块只能在影片目录之内；返回带内容版本号的地址，改了文件再渲不会吃到旧模块。 */
export async function resolveFilmModule(filmDir, modulePath) {
  if (!filmDir) throw invalid('启动时给出数据目录（--data-dir 或 BEIMING_HOME）：作品模块从数据目录下的 films/<影片>/ 加载', modulePath);
  const root = await fs.realpath(filmDir);
  let real;
  try { real = await fs.realpath(path.resolve(root, String(modulePath))); } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    throw invalid(`作品模块 ${modulePath} 放在数据目录下的 films/${path.basename(root)}/ 里（命令行直接出片时是影片文档所在的目录；现在没有这个文件；它要导出 build(ctx)，返回带 render(f) 的对象）`, modulePath);
  }
  const rel = path.relative(root, real);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw invalid('影片目录之内的相对路径（不能用 .. 或符号链接指到外面）', modulePath);
  // shortcut: 只按入口文件内容算版本，它再 import 的文件改了要重启守护进程才生效；要支持就改成按依赖图算。
  return `${pathToFileURL(real).href}?v=${createHash('sha256').update(await fs.readFile(real)).digest('hex').slice(0, 16)}`;
}

export const loadFilmModule = async (filmDir, modulePath) => import(await resolveFilmModule(filmDir, modulePath));
