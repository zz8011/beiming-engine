#!/usr/bin/env node
// beiming content：到 npm 内容包 beiming-engine（主仓发的风格、卡、手册、路线模版）里找和取。
// 内容包是引擎包的依赖，直接跑它的命令。参数原样转给内容包（find <关键词…> / get <编号> --to <空目录>）。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMain } from '../core/foundation/cli.mjs';

export const CONTENT_PACKAGE = 'beiming-engine';
// 随引擎包自带的离线文档子命令：tools/ 按 D23 不能静态引 core/api，起子进程交给 core/api/offline-cli.mjs。
export const OFFLINE_ACTIONS = Object.freeze(['docs', 'spec']);
const OFFLINE_CLI = fileURLToPath(new URL('../core/api/offline-cli.mjs', import.meta.url));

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

// 跑离线文档命令：参数原样交给 core/api/offline-cli.mjs，与内容包一样回到使用者所在目录跑。
export function runOffline(argv, { env = process.env, stdio = 'inherit' } = {}) {
  const cwd = env.BEIMING_CWD || process.cwd();
  return spawnSync(process.execPath, [OFFLINE_CLI, ...argv], { stdio, cwd, env });
}

const HELP = `用法：node tools/content-index.mjs find <关键词…> [--kind style|card|manual|template|case|film] [--top 8]
      node tools/content-index.mjs get <编号> --to <空目录>
      beiming content docs [find [关键词…] | cat <文档ID>] [--json]
      beiming content spec <符号名> [--json]

到主仓的 npm 内容包 ${CONTENT_PACKAGE} 里找和取风格、卡、手册、路线模版；参数原样转给内容包。
内容包随引擎包一起装上。案例与影片只在主仓里，搜得到、取不到。
docs / spec 读随引擎包自带的离线文档索引，不依赖内容包与常驻进程；--json 只输出一个 JSON 对象。
`;

export function main(
  argv,
  { from = import.meta.url, env = process.env, stdio = 'inherit', stdout = process.stdout, stderr = process.stderr, run = runContent, runDocs = runOffline } = {},
) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') { stdout.write(HELP); return 0; }
  const offline = OFFLINE_ACTIONS.includes(argv[0]);
  const res = offline ? runDocs(argv, { env, stdio }) : run(argv, { from, env, stdio });
  if (res.error) {
    stderr.write(offline
      ? `错误[env.offline-docs]：跑不起离线文档命令（${res.error.message}）\n`
      : `错误[env.missing-content]：跑不起内容包（${res.error.message}）\n提示：重装引擎包（npm install -g beiming-engine-server），仓库检出里跑 npm ci\n`);
    return 3;
  }
  return res.status ?? 1;
}

if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
