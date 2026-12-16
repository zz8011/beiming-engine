#!/usr/bin/env node
// beiming content：到 npm 内容包 beiming-engine（主仓发的风格、卡、手册、路线模版）里找和取。
// 内容包是引擎包的依赖，直接跑它的命令。参数原样转给内容包（find <关键词…> / get <编号> --to <空目录>）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { isMain } from '../core/foundation/cli.mjs';

export const CONTENT_PACKAGE = 'beiming-engine';

// 返回已装内容包的命令入口；没装或 package.json 损坏返回 null。from：从哪个文件的位置往上找 node_modules。
export function resolveContentBin(from = import.meta.url) {
  try {
    const pkgFile = createRequire(from).resolve(`${CONTENT_PACKAGE}/package.json`);
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const rel = typeof pkg?.bin === 'string' ? pkg.bin : pkg?.bin?.[CONTENT_PACKAGE];
    return typeof rel === 'string' && rel ? path.join(path.dirname(pkgFile), rel) : null;
  } catch {
    return null;
  }
}

// 跑内容包的命令，返回 spawnSync 的结果。from / env / stdio 给测试换。
export function runContent(argv, { from = import.meta.url, env = process.env, stdio = 'inherit' } = {}) {
  const args = argv;
  const bin = resolveContentBin(from);
  // beiming 把子命令放在引擎包根下跑；回到使用者敲命令的目录，--to 写相对路径才落在他那边。
  const cwd = env.BEIMING_CWD || process.cwd();
  if (!bin) return { error: new Error(`没找到依赖里的内容包 ${CONTENT_PACKAGE}`) };
  return spawnSync(process.execPath, [bin, ...args], { stdio, cwd });
}

const HELP = `用法：node tools/content-index.mjs find <关键词…> [--kind style|card|manual|template|case|film] [--top 8]
      node tools/content-index.mjs get <编号> --to <空目录>

到主仓的 npm 内容包 ${CONTENT_PACKAGE} 里找和取风格、卡、手册、路线模版；参数原样转给内容包。
内容包随引擎包一起装上。案例与影片只在主仓里，搜得到、取不到。
`;

export function main(
  argv,
  { from = import.meta.url, env = process.env, stdio = 'inherit', stdout = process.stdout, stderr = process.stderr, run = runContent } = {},
) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') { stdout.write(HELP); return 0; }
  const res = run(argv, { from, env, stdio });
  if (res.error) {
    stderr.write(`错误[env.missing-content]：跑不起内容包（${res.error.message}）\n提示：重装引擎包（npm install -g beiming-engine-server），仓库检出里跑 npm ci\n`);
    return 3;
  }
  return res.status ?? 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
