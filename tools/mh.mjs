#!/usr/bin/env node
// 北冥引擎 · MotionHarness 工作台入口
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine Contributors
//
// `beiming mh [mh 参数…]`：把 MotionHarness（@motionharness/cli）的 Studio 工作台收进统一 CLI。
// MH 是外部工具（全局装 @motionharness/cli，需 Node ≥ 22.15），这里只做一层薄转发：
//   - 不带参数 = `mh studio home`，打开工作台首页；
//   - -h / --help / --version 走本仓命令约定（tools/lib/cli.mjs）；
//   - 其余参数原样直通：stdio 直通、转发 SIGINT/SIGTERM、退出码原样带回；
//   - 找不到 mh 时退出码 3 并给安装提示；BEIMING_MH_BIN 可指向可执行文件。
// 工作台语义、六个可复用点与「当工具用、不做代码集成」的决策见 docs/MH.md。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  CliError,
  EXIT,
  EXIT_MEANING,
  defineCommand,
  hasFlagBeforeDelimiter,
  isMain,
  runCli,
} from './lib/cli.mjs';

const IS_WIN = process.platform === 'win32';
// Windows 上 npm 全局 bin 是 .cmd/.exe 垫片；POSIX 上 mh 是带 shebang 的可执行脚本。
const MH_BIN_NAMES = IS_WIN ? ['mh.cmd', 'mh.exe', 'mh'] : ['mh'];

/** 找 mh 可执行文件：BEIMING_MH_BIN 优先，其次按 PATH 逐目录找；找不到抛 env.*（退出码 3）。 */
export function resolveMhBin(env = process.env) {
  const explicit = env.BEIMING_MH_BIN;
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new CliError('env.mh-not-found', `BEIMING_MH_BIN 指向的文件不存在：${explicit}`, {
        hint: '检查路径，或去掉 BEIMING_MH_BIN 改回按 PATH 查找',
      });
    }
    return explicit;
  }
  for (const dir of String(env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of MH_BIN_NAMES) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new CliError('env.mh-not-found', 'PATH 里找不到 mh（MotionHarness CLI）', {
    hint: 'npm i -g @motionharness/cli（需 Node ≥ 22.15）；或设 BEIMING_MH_BIN 指向 mh 可执行文件，见 docs/MH.md',
  });
}

/** spawn 外部 mh：stdio 直通、转发信号、退出码原样带回。 */
function spawnMh(bin, argv, io) {
  const child = spawn(bin, argv, {
    stdio: 'inherit',
    cwd: io?.cwd ?? process.cwd(),
    env: io?.env ?? process.env,
    // Windows 上 npm 的 .cmd 垫片要经 shell 才能执行；POSIX 直接执行。
    shell: IS_WIN,
  });
  const forward = (signal) => { try { child.kill(signal); } catch { /* 已退出 */ } };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  const done = (code) => {
    process.removeListener('SIGINT', forward);
    process.removeListener('SIGTERM', forward);
    process.exitCode = code;
    return code;
  };
  return new Promise((resolve) => {
    child.on('error', (err) => {
      try { (io?.stderr ?? process.stderr).write(`mh: 启动 ${bin} 失败：${err.message}\n提示：npm i -g @motionharness/cli；或设 BEIMING_MH_BIN 指向可执行文件\n`); } catch { /* EPIPE 忽略 */ }
      resolve(done(EXIT.ENVIRONMENT));
    });
    child.on('close', (code, signal) => {
      resolve(done(signal ? (signal === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM) : (code ?? EXIT.OK)));
    });
  });
}

export const mhCommand = defineCommand({
  name: 'mh',
  summary: 'MotionHarness 工作台（Studio）：不带参数打开首页，其余参数直通 mh',
  usage: ['beiming mh [mh 参数…]'],
  description: [
    'MotionHarness（@motionharness/cli）是浏览器场景动效工具：HTML/CSS/JS/Canvas/SVG 场景、',
    'prepareFrame(time) 吃工程绝对秒、Studio 网页工作台、后台抓帧渲染与云端评审标记。',
    '本入口是薄转发：不带参数 = mh studio home；-h/--help/--version 走本仓约定；',
    '其余参数原样直通 mh（stdio 直通、SIGINT/SIGTERM 转发、退出码原样带回）。',
    '工作台语义与排查见 docs/MH.md。',
  ],
  positionals: [
    { name: 'mhArgs', label: '[mh 参数…]', describe: '原样直通给 mh（全部子命令与选项见 mh --help）', variadic: true, required: false },
  ],
  examples: [
    'beiming mh                                               # 打开工作台首页（等价 mh studio home）',
    'beiming mh open films/我的片 --browser                   # 打开某个 MH 工程并等浏览器连上',
    "beiming mh preview --times '[0,1.5,3]' --contact-sheet  # 后台抓帧 + 拼图自检",
    'beiming mh --help                                        # 本帮助',
  ],
  exitCodes: EXIT_MEANING,
  run(ctx) {
    return spawnMh(resolveMhBin(ctx.env), ctx.args.mhArgs ?? [], ctx);
  },
});

export async function main(argv = process.argv.slice(2), io = {}) {
  // 不带参数 = 打开工作台首页（等价 mh studio home）。
  const args = argv.length ? argv : ['studio', 'home'];
  // -h/--help/--version（独立 `--` 之前）走本仓命令约定；其余原样直通 mh。
  if (hasFlagBeforeDelimiter(args, ['--help', '-h', '--version'])) {
    return runCli(mhCommand, args, { signals: false, ...io });
  }
  let bin;
  try {
    bin = resolveMhBin(io.env ?? process.env);
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    try { (io.stderr ?? process.stderr).write(`错误[${e.code}]：${e.message}\n提示：${e.hint}\n`); } catch { /* EPIPE 忽略 */ }
    process.exitCode = e.exitCode;
    return e.exitCode;
  }
  return spawnMh(bin, args, io);
}

if (isMain(import.meta.url)) {
  const code = await main();
  // 正常情况下事件循环随子进程结束自然收尾；万一有句柄没关，2 秒后按同一退出码结束，不让调用方挂住。
  setTimeout(() => process.exit(code), 2000).unref();
}
