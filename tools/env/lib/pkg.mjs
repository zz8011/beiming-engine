// 北冥仓库 · 包路径解析工具：判断引擎是从 npm 装的还是仓库检出、沿 Node 模块解析链定位依赖包的 package.json。
//
// 接口：
//   isInstalledPackage(root)         根目录落在 node_modules 之内即为从 npm 装出来的包（而非仓库检出）
//   isPackaged(root)                 引擎来自安装包：装包状态，或安装包放好的做片目录（都没有锁文件、案例库和运行时源码）
//   resolvePackageJson(root, name)   从 root（含符号链接目标 realpath 去重候选）起向上定位依赖包的 package.json
//                                    （支持 hoisting、pnpm 与隐藏 ./package.json 的 exports），找不到返回 null
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { MARKER } from '../../../core/foundation/workspace.mjs';

/** 根目录落在 node_modules 之内即为从 npm 装出来的包（而非仓库检出）。 */
export const isInstalledPackage = root => Boolean(root)
  && (String(root).split(/[\\/]/).includes('node_modules') || path.resolve(root).split(path.sep).includes('node_modules'));

/** 引擎来自安装包：装包状态，或 beiming setup 建的做片目录。 */
export const isPackaged = root => isInstalledPackage(root) || (Boolean(root) && fs.existsSync(path.join(root, MARKER)));

/** 从 root 起沿 Node 模块解析链向上定位依赖包的 package.json（支持符号链接 root、hoisting、pnpm 与隐藏 ./package.json 的 exports）。 */
export function resolvePackageJson(root, name) {
  if (!root || !name) return null;
  const absRoot = path.resolve(root);
  const starts = [absRoot];
  try {
    const realRoot = fs.realpathSync(absRoot);
    if (realRoot !== absRoot) starts.push(realRoot);
  } catch { /* 目录尚不存在或不可解时只按字面路径尝试 */ }

  const parts = name.split('/');
  for (const start of starts) {
    const req = createRequire(path.join(start, 'package.json'));
    try {
      return req.resolve(`${name}/package.json`);
    } catch (e) {
      if (e?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') continue;
    }
    try {
      let dir = path.dirname(req.resolve(name));
      for (;;) {
        const pj = path.join(dir, 'package.json');
        if (fs.existsSync(pj)) {
          try { if (JSON.parse(fs.readFileSync(pj, 'utf8')).name === name) return pj; } catch { /* 继续向上 */ }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch { /* ESM-only 包无 require 入口时走当前 start 的祖先 node_modules 回退 */ }
    let dir = start;
    for (;;) {
      const pj = path.join(dir, 'node_modules', ...parts, 'package.json');
      if (fs.existsSync(pj)) return pj;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}
