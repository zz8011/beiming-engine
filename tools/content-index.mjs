#!/usr/bin/env node
// beiming content：到 npm 内容包 beiming-engine（主仓发的风格、卡、手册、路线模版）里找和取。
// 装了内容包就直接跑它的命令；没装就经 npx 临时取一份。参数原样转给内容包（find <关键词…> / get <编号> --to <空目录>）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { isMain } from '../core/foundation/cli.mjs';

export const CONTENT_PACKAGE = 'beiming-engine';

// 返回已装内容包的命令入口；没装返回 null。from：从哪个文件的位置往上找 node_modules。
export function resolveContentBin(from = import.meta.url) {
  let pkgFile;
  try { pkgFile = createRequire(from).resolve(`${CONTENT_PACKAGE}/package.json`); } catch { return null; }
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[CONTENT_PACKAGE];
  return rel ? path.join(path.dirname(pkgFile), rel) : null;
}

// 跑内容包的命令，返回 spawnSync 的结果。from / env / stdio 给测试换。
export function runContent(argv, { from = import.meta.url, env = process.env, stdio = 'inherit' } = {}) {
  const args = argv;
  const bin = resolveContentBin(from);
  // beiming 把子命令放在引擎包根下跑；回到使用者敲命令的目录，--to 写相对路径才落在他那边。
  const cwd = env.BEIMING_CWD || process.cwd();
  const run = bin
    ? spawnSync(process.execPath, [bin, ...args], { stdio, cwd })
    // shortcut: Windows 上经 shell 调 npx.cmd，带空格的参数会被拆开；内容包装进依赖后去掉这条路。
    : (process.stderr.write(`没在本机找到内容包 ${CONTENT_PACKAGE}，经 npx 临时取（想常用就 npm install -g ${CONTENT_PACKAGE}）\n`),
      spawnSync('npx', ['--yes', CONTENT_PACKAGE, ...args], { stdio, cwd, shell: process.platform === 'win32' }));
  return run;
}

const HELP = `用法：node tools/content-index.mjs find <关键词…> [--kind style|card|manual|template|case|film] [--top 8]
      node tools/content-index.mjs get <编号> --to <空目录>

到主仓的 npm 内容包 ${CONTENT_PACKAGE} 里找和取风格、卡、手册、路线模版；参数原样转给内容包。
本机装了内容包就直接用，没装经 npx 临时取（常用就 npm install -g ${CONTENT_PACKAGE}）。案例与影片只在主仓里，搜得到、取不到。
`;

function main(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') { process.stdout.write(HELP); return 0; }
  const run = runContent(argv);
  if (run.error) {
    process.stderr.write(`错误[env.missing-content]：跑不起内容包（${run.error.message}）\n提示：先装上：npm install -g ${CONTENT_PACKAGE}\n`);
    return 3;
  }
  return run.status ?? 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
