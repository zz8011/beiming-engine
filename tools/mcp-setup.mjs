#!/usr/bin/env node
// 北冥引擎 · 把 MCP 连接（beiming mcp connect）登记到四家 agent 工具
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine Contributors
//
// 统一入口里是 `mcp setup`。改的是使用者自己的工具配置，所以默认只打印要跑的命令或要写的内容，加 --yes 才真的做：
//   claude / codex / gemini：调用它们自己的登记命令（claude mcp add、codex mcp add、gemini mcp add），不碰它们的配置文件；
//     本机没装那家工具时报错（退出码 3）并给出手动写法。
//   cursor：Cursor 没有登记命令，写当前目录的 .cursor/mcp.json；文件已在就合并，只动 beiming 这一条，别的条目原样保留。
// 这里只登记连接，不起任何服务；连接本身由 beiming mcp connect 提供。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CliError, EXIT_MEANING, defineCommand, isMain, runCli } from '../core/foundation/cli.mjs';

export const SERVER = 'beiming';
export const CONNECT = Object.freeze({ command: 'beiming', args: ['mcp', 'connect'] });
const CONNECT_LINE = [CONNECT.command, ...CONNECT.args];
export const TOOLS = ['claude', 'codex', 'cursor', 'gemini'];

/** 三家有官方登记命令：作用范围选「本用户」，在哪个目录下打开工具都连得上（codex 没有范围选项，本来就是本用户）。 */
export const COMMANDS = Object.freeze({
  claude: ['claude', 'mcp', 'add', '--scope', 'user', SERVER, '--', ...CONNECT_LINE],
  codex: ['codex', 'mcp', 'add', SERVER, '--', ...CONNECT_LINE],
  gemini: ['gemini', 'mcp', 'add', '--scope', 'user', SERVER, ...CONNECT_LINE],
});

const jsonBlock = () => JSON.stringify({ mcpServers: { [SERVER]: CONNECT } }, null, 2);

/** 没装那家工具时的手动写法。 */
export function manualHint(tool) {
  if (tool === 'codex') return `装好 Codex 后再跑一次；或手动在 ~/.codex/config.toml 里加：\n[mcp_servers.${SERVER}]\ncommand = "${CONNECT.command}"\nargs = ${JSON.stringify(CONNECT.args)}`;
  const file = tool === 'claude' ? '~/.claude.json（或项目根的 .mcp.json）' : '~/.gemini/settings.json';
  return `装好 ${tool === 'claude' ? 'Claude Code' : 'Gemini 命令行'} 后再跑一次；或手动在 ${file} 里合并这段：\n${jsonBlock()}`;
}

/** 在 PATH 里找可执行文件；找不到返回 null。Windows 先按 PATHEXT 补扩展名：npm 装的命令同目录有一份不带扩展名的 sh 脚本，cmd 跑不了它。 */
export function findOnPath(name, env = process.env, platform = process.platform) {
  const exts = platform === 'win32' ? [...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean), ''] : [''];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* 没有就找下一个 */ }
    }
  }
  return null;
}

/** Cursor：读 <dir>/.cursor/mcp.json，合并 beiming 这一条，返回 { file, before, after, changed }；文件不是合法 JSON 时报错，不动它。 */
export function mergeCursorConfig(dir) {
  const file = path.join(dir, '.cursor', 'mcp.json');
  let doc = {};
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (before !== null && before.trim()) {
    try { doc = JSON.parse(before); } catch (e) {
      throw new CliError('contract.bad-config', `${file} 不是合法的 JSON（${e.message}），没有改它`, { hint: '先修好这个文件，或手动在 mcpServers 里加 beiming 一条' });
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || (doc.mcpServers !== undefined && (typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)))) {
      throw new CliError('contract.bad-config', `${file} 的结构不是 { "mcpServers": { … } }，没有改它`, { hint: '先修好这个文件，或手动在 mcpServers 里加 beiming 一条' });
    }
  }
  const after = `${JSON.stringify({ ...doc, mcpServers: { ...(doc.mcpServers ?? {}), [SERVER]: { ...CONNECT, args: [...CONNECT.args] } } }, null, 2)}\n`;
  return { file, before, after, changed: before === null || JSON.stringify(doc) !== JSON.stringify(JSON.parse(after)) };
}

const quote = a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

export const command = defineCommand({
  name: 'mcp-setup',
  summary: '把 MCP 连接 beiming mcp connect 登记到 Claude Code、Codex、Cursor 或 Gemini 命令行',
  usage: ['node tools/mcp-setup.mjs <claude|codex|cursor|gemini> [--yes | --print] [--dir <目录>]'],
  description: [
    '默认只打印将要执行的命令（claude、codex、gemini）或将要写进 .cursor/mcp.json 的内容（cursor），不改任何配置；加 --yes 才真的执行。',
    'claude、gemini 登记到本用户（--scope user），codex 本来就登记在本用户；三家都是调用它们自己的登记命令。本机没装那家工具时退出码 3，并给出手动写法。',
    'cursor 没有登记命令：写 <目录>/.cursor/mcp.json（默认当前目录），文件已在就合并，只动 beiming 一条，别的条目原样保留。',
  ],
  positionals: [{ name: 'tool', label: '<工具>', describe: TOOLS.join(' / '), required: true }],
  options: {
    yes: { type: 'boolean', describe: '真的执行登记（改你本机这家工具的配置）' },
    print: { type: 'boolean', describe: '只打印，不执行（和不带参数时一样，不提示 --yes）' },
    dir: { type: 'string', arg: '<目录>', describe: 'cursor 写哪个项目的 .cursor/mcp.json（默认当前目录）' },
  },
  exitCodes: { ...EXIT_MEANING, 3: '本机没装这家工具（已给出手动写法）', 4: '.cursor/mcp.json 不是合法 JSON，没有改它' },
  examples: [
    'node tools/mcp-setup.mjs claude',
    'node tools/mcp-setup.mjs claude --yes',
    'node tools/mcp-setup.mjs cursor --dir ~/my-project --yes',
  ],
  run(ctx) {
    const tool = String(ctx.args.tool).toLowerCase();
    if (!TOOLS.includes(tool)) throw new CliError('usage.bad-value', `不认识的工具「${ctx.args.tool}」`, { hint: `可选：${TOOLS.join(' / ')}` });
    if (ctx.opts.yes && ctx.opts.print) throw new CliError('usage.conflict', '--yes 与 --print 只能选一个', { hint: '只看用 --print，真的登记用 --yes' });
    const apply = !!ctx.opts.yes;
    const tail = apply || ctx.opts.print ? '' : '\n确认无误后加 --yes 执行。';
    if (ctx.opts.dir != null && tool !== 'cursor') throw new CliError('usage.conflict', `--dir 只用于 cursor（${tool} 登记在本用户，和目录无关）`, { hint: `去掉 --dir：beiming mcp setup ${tool}` });

    if (tool === 'cursor') {
      // 统一入口在仓库根起子进程，BEIMING_CWD 是使用者敲命令时所在的目录
      const dir = path.resolve(ctx.env.BEIMING_CWD ?? process.cwd(), ctx.opts.dir ?? '.');
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new CliError('usage.bad-value', `${dir} 不是一个已有的目录，没有写任何东西`, { hint: '--dir 指到 Cursor 打开的那个项目目录' });
      const plan = mergeCursorConfig(dir);
      const data = { tool, file: plan.file, content: plan.after, changed: plan.changed, applied: false };
      if (!apply) {
        ctx.out(`将写入 ${plan.file}${plan.before === null ? '（新建）' : '（合并，其他条目保留）'}：\n${plan.after}${tail}`);
        return { data };
      }
      if (plan.changed) {
        fs.mkdirSync(path.dirname(plan.file), { recursive: true });
        // 先写临时文件再改名：中途被打断不会留下半个配置。配置是符号链接时写它指向的那个文件，不把链接换成普通文件
        const target = fs.existsSync(plan.file) ? fs.realpathSync(plan.file) : plan.file;
        const tmp = `${target}.${process.pid}-${Date.now().toString(36)}.tmp`;
        try { fs.writeFileSync(tmp, plan.after, { flag: 'wx' }); fs.renameSync(tmp, target); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* 清不掉也报原来的错 */ } throw e; }
      }
      ctx.out(plan.changed ? `已写入 ${plan.file}。重开 Cursor 或在设置的 MCP 页刷新后生效。` : `${plan.file} 里已经是 beiming mcp connect，没有改动。`);
      return { data: { ...data, applied: plan.changed }, outputs: plan.changed ? [{ path: plan.file, kind: 'config' }] : [] };
    }

    const argv = COMMANDS[tool];
    const line = argv.map(quote).join(' ');
    const data = { tool, command: argv, applied: false };
    if (!apply) {
      ctx.out(`将执行：\n  ${line}${tail}`);
      return { data };
    }
    const exe = findOnPath(argv[0], ctx.env);
    if (!exe) throw new CliError('env.tool-missing', `本机找不到 ${argv[0]} 命令，没有登记`, { hint: manualHint(tool) });
    ctx.log.info(`执行：${line}`);
    // Windows 经 cmd 起 .cmd：路径带空格要加引号，否则会被拆成两段
    const r = spawnSync(process.platform === 'win32' ? `"${exe}"` : exe, argv.slice(1), { stdio: ['inherit', ctx.json ? 'pipe' : 'inherit', 'inherit'], env: ctx.env, cwd: ctx.env.BEIMING_CWD ?? process.cwd(), shell: process.platform === 'win32' });
    if (r.error) throw new CliError('env.tool-failed', `${argv[0]} 没能启动：${r.error.message}`, { hint: manualHint(tool) });
    if (r.status !== 0) throw new CliError('tool.failed', `${line} 退出码 ${r.status}，没有登记成功`, { hint: `看上面 ${argv[0]} 自己的输出；已经登记过同名的 beiming 时，先用 ${argv[0]} mcp remove beiming 删掉再跑` });
    ctx.out(`已登记到 ${argv[0]}。重开 ${argv[0]} 后，用它的 MCP 列表能看到 beiming。`);
    return { data: { ...data, applied: true } };
  },
});

if (isMain(import.meta.url)) runCli(command);
