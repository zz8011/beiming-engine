#!/usr/bin/env node
// 北冥引擎 · 统一命令行入口
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine Contributors
//
// `beiming <子命令> [参数…]`：把散落在 tools/ 与 beiming/api/ 的命令行工具收进一个入口。
// 每个子命令都是「直接可跑」的脚本（自带 isMain 守卫），这里只负责转发：
// 以 stdio 直通的方式 spawn `node <目标脚本> [固定参数…] [用户参数…]`，
// 转发 SIGINT/SIGTERM，并把子进程的退出码原样带回来。
// 这样各子命令自己的 --json / --help / 退出码约定全部保持不变。

import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, EXIT_MEANING, defineCommand, formatHelp, isMain, runCli } from './lib/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 子命令 → { file: 相对仓库根的入口脚本, args: 前置固定参数, doc: 一句话说明 }
const COMMANDS = {
  doctor:        { file: 'tools/env/doctor.mjs',             doc: '体检本机环境（Blender / ffmpeg / Python / GPU），缺啥报啥' },
  capabilities:  { file: 'tools/capabilities.mjs',           doc: '列出 / 探测本机能力档位' },
  new:           { file: 'tools/new-film.mjs',               doc: '新建一部影片工程' },
  film:          { file: 'tools/film/cli.mjs',               doc: '影片流水线：plan / check / build / render / qa / review…' },
  check:         { file: 'tools/check-all.mjs',              doc: '全仓闸门自检' },
  serve:         { file: 'beiming/api/cli.mjs', args: ['serve'],       doc: '起本地 API 服务（带监督进程）' },
  'issue-token': { file: 'beiming/api/cli.mjs', args: ['issue-token'], doc: '签发本地 API 令牌' },
  mcp:           { file: 'tools/mcp/hub.mjs',                doc: 'MCP hub：compile / preview / render / inspect / diff' },
  mh:            { file: 'tools/mh.mjs',                      doc: 'MotionHarness 工作台（Studio）：不带参数打开首页，参数直通 mh' },
  smoke:         { file: 'tools/smoke-packed-packages.mjs',  doc: '发行包干跑 + 空白目录冒烟门禁' },
};

const TOP_DESCRIPTION = [
  '一个入口跑完北冥的工程命令。子命令各自保留自己的 --help、--json 与退出码约定：',
  '',
  ...Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(14)}${c.doc}`),
  '',
  '选项写在子命令之后（如 `beiming film build films/我的片 --json`）；`beiming <子命令> --help` 看子命令说明。',
  '退出码与 docs/CLI.md 一致；--json 时子命令 stdout 只有一个 JSON 对象。',
];

export const topCommand = defineCommand({
  name: 'beiming',
  summary: '北冥引擎统一命令行：环境体检、能力探测、出片、API 服务、MCP 与 MotionHarness 工作台',
  usage: ['beiming <子命令> [参数]', 'npx beiming-engine <子命令> [参数]'],
  description: TOP_DESCRIPTION,
  positionals: [
    { name: 'subcommand', label: '<子命令>', describe: Object.keys(COMMANDS).join(' / '), required: false },
    { name: 'rest', label: '[参数…]', describe: '子命令自己的参数（见 beiming <子命令> --help）', variadic: true, required: false },
  ],
  examples: [
    'beiming doctor',
    'beiming capabilities',
    'beiming new c 我的片 --title 晨渡',
    'beiming film build films/我的片',
    'beiming serve --port 9090',
    'beiming mcp',
    'beiming mh',
  ],
  exitCodes: EXIT_MEANING,
  run(ctx) {
    const sub = ctx.args.subcommand;
    if (sub === null || sub === undefined || sub === '') {
      ctx.out(formatHelp(topCommand));
      return { exitCode: EXIT.OK };
    }
    if (COMMANDS[sub]) {
      throw new CliError('usage.options-before-subcommand', `选项要写在子命令之后：beiming ${sub} …`, { hint: `例：beiming ${sub} --help` });
    }
    const near = Object.keys(COMMANDS).find(k => k.startsWith(String(sub).slice(0, 3)));
    throw new CliError('usage.unknown-subcommand', `不认识的子命令「${sub}」`, {
      hint: `${near ? `是不是想写 ${near}？` : ''}可用：${Object.keys(COMMANDS).join(' ')}；beiming --help 看说明`,
    });
  },
});

/** spawn `node <目标脚本> [固定参数…] [用户参数…]`，stdio 直通，转发信号，带回退出码。 */
function spawnTarget(entry, rest, io) {
  const target = path.join(ROOT, entry.file);
  const argv = [...(entry.args ?? []), ...rest];
  const child = spawn(process.execPath, [target, ...argv], {
    stdio: 'inherit',
    cwd: ROOT,
    env: io?.env ?? process.env,
  });
  const forward = (signal) => { try { child.kill(signal); } catch { /* 已退出 */ } };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  const codeOf = (signal) => (signal === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM);
  const done = (stream, text) => { try { stream.write(text); } catch { /* EPIPE 忽略 */ } };
  return new Promise((resolve) => {
    child.on('error', (err) => {
      process.removeListener('SIGINT', forward);
      process.removeListener('SIGTERM', forward);
      done(io?.stderr ?? process.stderr, `beiming: 启动 ${entry.file} 失败：${err.message}\n`);
      process.exitCode = EXIT.ENVIRONMENT;
      resolve(EXIT.ENVIRONMENT);
    });
    child.on('close', (code, signal) => {
      process.removeListener('SIGINT', forward);
      process.removeListener('SIGTERM', forward);
      const out = signal ? codeOf(signal) : (code ?? EXIT.OK);
      process.exitCode = out;
      resolve(out);
    });
  });
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const [first, ...rest] = argv;
  // 没有子命令，或首参是全局选项（--help / -h / --version / --json）：交给 topCommand 出帮助 / 版本 / 用法
  if (first === undefined || first.startsWith('-')) {
    return runCli(topCommand, argv, { signals: false, ...io });
  }
  const entry = COMMANDS[first];
  if (!entry) return runCli(topCommand, argv, { signals: false, ...io });
  return spawnTarget(entry, rest, io);
}

if (isMain(import.meta.url)) {
  const code = await main();
  // 正常情况下事件循环随子进程结束自然收尾；万一有句柄没关，2 秒后按同一退出码结束，不让调用方挂住
  setTimeout(() => process.exit(code), 2000).unref();
}