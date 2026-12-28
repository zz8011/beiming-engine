#!/usr/bin/env node
// 带渲染的八动词入口：命令行用法与 core/api/cli.mjs 相同（mcp connect / 五动词），
// 区别只是把 render-runtime.mjs 的渲染实现递了进去。另有 capabilities：打印和 MCP capabilities 工具同一份的能力清单。
// SPDX-License-Identifier: MIT
import path from 'node:path';
import { runCli } from '../../core/api/cli.mjs';
import { resolveBeimingHome } from '../../core/foundation/config.mjs';
import { createV4ControlPlane } from '../../core/api/server.mjs';
import { createV4Runtime, filmBackends, loadV4Runtime } from './render-runtime.mjs';

const CAPS_HELP = '用法：node beiming/api/render-cli.mjs capabilities [--view router|full] [--json] [--data-dir <目录>]\n'
  + '  和 beiming mcp connect 连上后 capabilities 工具返回的是同一份；--view 同工具的同名参数（默认 full），--json 只输出那一个 JSON 对象；\n'
  + '  --data-dir 指定数据目录（已登记的插件从那里读；不给就用 BEIMING_HOME，再不然是家目录下的 .beiming）';

/** 能力清单的人读版：后端可用状态、能做与不能做、动词。router 视图本来就是摘要，原样排版。 */
export function formatCapabilities(caps) {
  if (caps.view === 'router') return JSON.stringify(caps, null, 2);
  const lines = [`北冥能力清单（${caps.format}）`, '', '[渲染后端]'];
  for (const b of caps.backends) lines.push(`  ${b.available ? '可用    ' : b.reason ? '没装上  ' : '要接适配'}  ${b.id.padEnd(18)} ${b.renderMode.padEnd(16)} ${b.title}`);
  if (caps.plugins?.length) {
    lines.push('', '[插件]（beiming plugin list 看详情）');
    for (const p of caps.plugins) lines.push(`  ${p.statusText}  ${p.id}${p.version ? `@${p.version}` : ''}${p.reason ? `：${p.reason}` : ''}`);
  }
  if (caps.contentPack) {
    const cp = caps.contentPack;
    if (cp.installed) {
      const c = cp.counts ?? {};
      lines.push('', `[内容包] ${cp.package}@${cp.version ?? '未知'}（${cp.status}；风格 ${c.style ?? 0}、卡 ${c.card ?? 0}、手册 ${c.manual ?? 0}、路线模版 ${c.template ?? 0}；检索用 index 的 ${cp.namespace} 命名空间，取用用 ${cp.fetchHint ?? 'beiming content get <编号> --to <空目录>'}）`);
    } else {
      lines.push('', `[内容包] ${cp.package}（${cp.status}${cp.reason ? `：${cp.reason}` : ''}；安装：${cp.installHint ?? 'npm install -g beiming-engine-server'}）`);
    }
  }
  if (caps.for3d) {
    lines.push('', `[三维建模] beiming-for3D（${caps.for3d.status}；${caps.for3d.runtime}；CLI：${caps.for3d.cli}；MCP：${caps.for3d.mcp}）`);
  }
  lines.push('', '[能做]');
  for (const c of caps.canDo) lines.push(`  - ${c.id}：${c.summary}`);
  lines.push('', '[不能做]');
  for (const c of caps.cannotDo) lines.push(`  - ${c.id}：${c.summary}`);
  lines.push('', `[花钱审批] ${caps.spendApprovalRequired.policy}：只许人在本机命令行批准（${caps.spendApprovalRequired.gatedActions.join('、')}）`);
  lines.push(`[动词] ${caps.verbs.join(' ')}`);
  return lines.join('\n');
}

/** capabilities 子命令：数据取自和 mcp connect 常驻进程同一套装配（createV4Runtime），后端状态因此一致。 */
export async function runCapabilities(argv, { runtime = createV4Runtime(), out = process.stdout, err = process.stderr } = {}) {
  let json = false;
  let view = 'full';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.write(`${CAPS_HELP}\n`); return 0; }
    if (a === '--json') json = true;
    else if (a === '--view' || a.startsWith('--view=')) view = a === '--view' ? argv[++i] : a.slice('--view='.length);
    else if (a === '--data-dir' || a.startsWith('--data-dir=')) { // 启动时装载插件已经用过它，这里只核对给了值
      const value = a === '--data-dir' ? argv[++i] : a.slice('--data-dir='.length);
      if (!value || value.startsWith('--')) { err.write(`--data-dir 后面要跟一个目录\n${CAPS_HELP}\n`); return 2; }
    }
    else { err.write(`不认识的参数「${a}」\n${CAPS_HELP}\n`); return 2; }
  }
  if (view !== 'router' && view !== 'full') { err.write(`--view 只能是 router 或 full，收到「${view}」\n`); return 2; }
  const caps = await createV4ControlPlane(runtime).capabilities({ view });
  out.write(`${json ? JSON.stringify(caps) : formatCapabilities(caps)}\n`);
  return 0;
}

/** mcp connect 与 capabilities 的 --data-dir 相对路径按使用者敲命令时所在的目录解析：beiming 在仓库根起这个进程，敲命令的目录放在 BEIMING_CWD。 */
const dirGiven = (value) => typeof value === 'string' && value !== '' && !value.startsWith('--');
function resolveDataDirArg(argv, cwd) {
  if (argv[0] !== 'mcp' && argv[0] !== 'capabilities') return argv;
  return argv.map((arg, i) => {
    if (argv[i - 1] === '--data-dir') return dirGiven(arg) ? path.resolve(cwd, arg) : arg;
    if (!arg.startsWith('--data-dir=')) return arg;
    const value = arg.slice('--data-dir='.length);
    return dirGiven(value) ? `--data-dir=${path.resolve(cwd, value)}` : arg;
  });
}

const argv = resolveDataDirArg(process.argv.slice(2), process.env.BEIMING_CWD || process.cwd());
// 插件登记在数据目录（--data-dir，否则 BEIMING_HOME，否则家目录下的 .beiming）的 plugins.json；启动时装载一次。
const dataDirAt = argv.indexOf('--data-dir');
const dataDir = dataDirAt !== -1 ? argv[dataDirAt + 1] : argv.find((arg) => arg.startsWith('--data-dir='))?.slice('--data-dir='.length);
// 只看帮助、或有一处 --data-dir 没给值（写在末尾、后面跟着别的参数、等号后面是空的；子命令会报用法错误）时不装载，不碰数据目录。
const dataDirMissing = argv.some((arg, i) => (arg === '--data-dir' ? !dirGiven(argv[i + 1]) : arg.startsWith('--data-dir=') && !dirGiven(arg.slice('--data-dir='.length))));
const runtime = dataDirMissing || argv.some((a) => a === '--help' || a === '-h') ? createV4Runtime() : await loadV4Runtime({ home: resolveBeimingHome({ dataDir, env: process.env }) });
if (argv[0] === 'capabilities') {
  process.exitCode = await runCapabilities(argv.slice(1), { runtime });
} else {
  // 五动词直接出片时，作品模块相对影片文档所在目录找（从标准输入读文档时相对当前目录）。
  const at = argv.indexOf('--input');
  const input = at !== -1 ? argv[at + 1] : argv.find((arg) => arg.startsWith('--input='))?.slice('--input='.length);
  process.exitCode = await runCli(argv, {
    // 离线工具（edits / preview）的沙箱根：使用者敲命令时所在的目录（与 --data-dir 相对路径同口径）。
    mcpConnect: { serverOpts: runtime, offlineRoot: process.env.BEIMING_CWD || process.cwd() },
    backendRegistry: filmBackends(input && input !== '-' ? path.dirname(path.resolve(input)) : process.cwd(), runtime.loadedPlugins),
  });
}
