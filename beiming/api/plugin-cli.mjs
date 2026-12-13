#!/usr/bin/env node
// beiming plugin add / list / remove：登记使用者自己装的插件（$BEIMING_HOME/plugins.json）。
// 只改登记表，不起服务；装上的渲染后端在下次启动带渲染的入口（beiming capabilities、beiming mcp connect）时装载。
// 写法见 docs/PLUGINS.md。
// SPDX-License-Identifier: MIT
import path from 'node:path';
import process from 'node:process';
import { resolveBeimingHome } from '../../core/foundation/config.mjs';
import { CoreError } from '../../core/kernel/errors.mjs';
import { CliError, EXIT_MEANING, defineCommand, isMain, runCli } from '../kernel/cli.mjs';
import { PLUGIN_STATUS, addPlugin, listPlugins, removePlugin } from './plugins.mjs';

export const ACTIONS = Object.freeze(['add', 'list', 'remove']);

// 内核错误码 → 命令错误码（前缀决定退出码：usage 2、contract 4）。
const CLI_CODES = Object.freeze({
  INVALID_ARGUMENT: 'usage.bad-path',
  INVALID_NOT_FOUND: 'usage.not-found',
  INVALID_VALUE: 'contract.bad-manifest',
  CAPABILITY_UNSUPPORTED: 'contract.unsupported',
  VERIFY_DIGEST_MISMATCH: 'contract.digest-mismatch',
});
const HINTS = Object.freeze({
  'usage.bad-path': '给出插件目录（里面有 plugin.json 和入口文件）；相对路径按你敲命令时所在的目录算',
  'usage.not-found': '用 beiming plugin list 看已登记的插件 id',
  'contract.bad-manifest': '清单每个字段的写法见 docs/PLUGINS.md',
  'contract.unsupported': '这一版只装 kind 为 render-backend、isolation 为 in-process 的插件，见 docs/PLUGINS.md「这一版不支持」',
  'contract.digest-mismatch': '摘要锁的算法见 docs/PLUGINS.md「摘要锁」',
});

function toCliError(err) {
  if (!(err instanceof CoreError) || !Object.hasOwn(CLI_CODES, err.code)) throw err;
  const code = CLI_CODES[err.code];
  return new CliError(code, err.message, { hint: HINTS[code], data: { code: err.code, path: err.path } });
}

export const command = defineCommand({
  name: 'plugin',
  summary: '登记、列出、去掉外部插件（这一版只装渲染后端）',
  usage: ['beiming plugin add <目录>', 'beiming plugin list [--json]', 'beiming plugin remove <插件 id>'],
  description: [
    `登记表在数据目录（--data-dir，否则 BEIMING_HOME，否则家目录下的 .beiming）的 plugins.json。`,
    'add：读目录里的 plugin.json，核对清单、种类与隔离方式、入口文件摘要，通过后登记；同 id 的旧登记被替换。',
    `list：已登记插件和状态（${Object.values(PLUGIN_STATUS).join('、')}）。`,
    'remove：去掉登记，不删插件目录里的文件。',
    '装上的插件在下次启动 beiming capabilities / beiming mcp connect 时装载；常驻进程已经在跑的，要等它退出后再连。',
  ],
  positionals: [
    { name: 'action', label: '<动作>', describe: ACTIONS.join(' / '), required: true },
    { name: 'target', label: '[目录或 id]', describe: 'add 给插件目录，remove 给插件 id', required: false },
  ],
  options: {
    'data-dir': { type: 'string', arg: '<目录>', describe: '数据目录（默认 BEIMING_HOME，否则家目录下的 .beiming）' },
  },
  exitCodes: { ...EXIT_MEANING, 4: '清单不合规、这一版不支持、或入口文件摘要和清单对不上' },
  examples: ['beiming plugin add examples/plugins/solid-color', 'beiming plugin list --json', 'beiming plugin remove solid-color'],
  async run(ctx) {
    const { action, target } = ctx.args;
    if (!ACTIONS.includes(action)) throw new CliError('usage.bad-value', `不认识的动作「${action}」`, { hint: `可选：${ACTIONS.join(' / ')}` });
    // 统一入口在仓库根起子进程，BEIMING_CWD 是使用者敲命令时所在的目录：相对的 --data-dir 和插件目录都按它算
    const cwd = ctx.env.BEIMING_CWD ?? process.cwd();
    const home = resolveBeimingHome({ dataDir: ctx.opts['data-dir'] && path.resolve(cwd, ctx.opts['data-dir']), env: ctx.env });
    try {
      if (action === 'list') {
        const plugins = await listPlugins(home);
        ctx.out(plugins.length ? plugins.map((p) => `${p.statusText}  ${p.id}${p.version ? `@${p.version}` : ''}  ${p.kind ?? ''}  ${p.license ?? ''}  ${p.dir}${p.reason ? `\n    ${p.reason}` : ''}`).join('\n') : '还没有登记任何插件。装一个：beiming plugin add <目录>');
        return { data: { plugins } };
      }
      if (!target) throw new CliError('usage.missing-argument', `beiming plugin ${action} 要给${action === 'add' ? '插件目录' : '插件 id'}`, { hint: `例：${action === 'add' ? 'beiming plugin add examples/plugins/solid-color' : 'beiming plugin remove solid-color'}` });
      if (action === 'add') {
        const { dir, manifest, digest } = await addPlugin(home, path.resolve(cwd, target));
        ctx.out(`已装上 ${manifest.id}@${manifest.version}：${manifest.kind}，后端 ${manifest.backendId}，许可 ${manifest.license}\n  目录 ${dir}\n下次启动 beiming capabilities / beiming mcp connect 时装载。`);
        return { data: { id: manifest.id, version: manifest.version, kind: manifest.kind, license: manifest.license, backendId: manifest.backendId, dir, entryDigest: digest } };
      }
      await removePlugin(home, target);
      ctx.out(`已去掉插件 ${target} 的登记（插件目录里的文件没动）。`);
      return { data: { id: target, removed: true } };
    } catch (err) {
      throw err instanceof CliError ? err : toCliError(err);
    }
  },
});

if (isMain(import.meta.url)) runCli(command);
