// B 路线原生运行时随安装目录分发的静态资源。
import { copyFile, mkdir, readdir, readlink, symlink } from 'node:fs/promises';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

// 随安装目录分发、运行时按 BEIMING_RAEA_HOME 读取的主题样式表（相对 share/beiming_raea/）；
// build 把它的 sha256 写进构建清单的 themeSha256，resolveRuntime 按清单核对，缺文件、缺字段或内容不符一律拒收。
export const THEME_ASSET = 'engine/cli/template/theme.css';

export function hashSdkTree(sdkDir) {
  const st = lstatSync(sdkDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`SDK 目录非法：${sdkDir}`);
  }
  const h = createHash('sha256');
  const walk = (dir, rel) => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'bench') continue;
      const full = join(dir, e.name);
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        h.update(`L\0${p}\0${readlinkSync(full)}\0`);
      } else if (e.isDirectory()) {
        h.update(`D\0${p}\0`);
        walk(full, p);
      } else if (e.isFile()) {
        const buf = readFileSync(full);
        h.update(`F\0${p}\0${buf.length}\0`);
        h.update(buf);
      }
    }
  };
  walk(sdkDir, '');
  return h.digest('hex');
}

// 复制 packages/raea/sdk/ 到暂存目录 share/beiming_raea/sdk/：跳过 node_modules 与 bench/（后者含示例符号链接，运行时不读取），
// 遇到其它符号链接时不跟随解引用，避免失效链接触发 ENOENT，也不在仓库内执行 bun install。
async function copySdkTree(srcDir, dstDir) {
  await mkdir(dstDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === 'bench') continue;
    const src = join(srcDir, e.name);
    const dst = join(dstDir, e.name);
    if (e.isSymbolicLink()) {
      const target = await readlink(src);
      const resolvedTarget = resolve(dirname(src), target);
      if (!existsSync(resolvedTarget)) continue;
      if (process.platform === 'win32') continue;
      await symlink(target, dst);
    } else if (e.isDirectory()) {
      await copySdkTree(src, dst);
    } else if (e.isFile()) {
      await copyFile(src, dst);
    }
  }
}

export async function stageRuntimeAssets(sourceRoot, stageShareDir) {
  const installedTheme = join(stageShareDir, THEME_ASSET);
  await mkdir(dirname(installedTheme), { recursive: true });
  await copyFile(join(sourceRoot, THEME_ASSET), installedTheme);
  await copySdkTree(join(sourceRoot, 'sdk'), join(stageShareDir, 'sdk'));
}
