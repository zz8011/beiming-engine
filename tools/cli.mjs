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
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, EXIT_MEANING, defineCommand, formatHelp, isMain, runCli, wantsLiteralHelp } from '../core/foundation/cli.mjs';
import { MARKER, findHome, isSafeWorkspacePath, isValidSemver, readWorkspace } from '../core/foundation/workspace.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 子命令 → { where, file: 相对仓库根的入口脚本, args: 前置固定参数, doc: 一句话说明 }；
// 带 group 的是「组」：组名加动作（beiming audio sfx …），动作表的写法同上。
// where 说这条命令在哪里能用；前两类都随安装包发出去（tools/pack-files.mjs 按这个标记算安装包带哪些文件）：
//   'anywhere'  任何目录；local: true 的在做片目录里改用那里的一份（体检查的是那个目录）
//   'films'     做片用：做片目录（beiming setup 建的，见 core/foundation/workspace.mjs）或仓库检出里
//   'checkout'  维护引擎用：只在仓库检出里，不进安装包；instead 写使用者该用什么
export const COMMANDS = {
  doctor:        { where: 'anywhere', local: true, readOnly: true, file: 'tools/env/doctor.mjs', doc: '体检本机环境（Blender / ffmpeg / Python / GPU），缺啥报啥' },
  setup:         { where: 'films', file: 'tools/env/setup.mjs',                 doc: '把当前文件夹变成做片目录，并装好无头浏览器与 Python 环境（在仓库里是装依赖、浏览器、Python 与 git 钩子）' },
  capabilities:  { where: 'anywhere', file: 'beiming/api/render-cli.mjs', args: ['capabilities'], doc: '能力清单，和 MCP capabilities 工具同一份（--json 机器读，--view router|full）',
    help: '用法：beiming capabilities [--view router|full] [--json] [--data-dir <目录>]\n\n和 beiming mcp connect 连上后 capabilities 工具返回的是同一份；--view 同工具的同名参数（默认 full），--json 只输出那一个 JSON 对象。\n--data-dir 指定数据目录（已登记的插件从那里读；不给就用 BEIMING_HOME，再不然是家目录下的 .beiming）。' },
  new:           { where: 'films', file: 'tools/new-film.mjs',               doc: '新建一部影片工程' },
  film:          { where: 'films', file: 'tools/film/cli.mjs',               doc: '影片流水线：plan / check / build / render / qa / review…' },
  qa:            { where: 'films', file: 'tools/qa/cli.mjs',                 doc: '机器 QA：对成片、静帧、贴图投射单独跑某一项检查' },
  paint:         { where: 'films', file: 'tools/paint/cli.mjs',              doc: '给带贴图坐标的模型多视角出图并投到贴图上' },
  offscreen:     { where: 'films', file: 'engine/offscreen/cli.mjs',         doc: '离屏出片：render / stills / probe / profile / batch' },
  audio: { doc: '声音：构建、QA、配音、配乐、音效库', group: {
    build: { where: 'checkout', file: 'tools/audio/build.mjs',                    doc: '重建《北冥》自己的声音', instead: '作品的声音随 beiming film build 一起做' },
    qa:    { where: 'films', file: 'tools/audio/qa.mjs',                       doc: '声音 QA 门（响度、峰值、声画同步）' },
    voice: { where: 'films', file: 'tools/audio/voice.mjs',                    doc: '配音、字幕与口型' },
    music: { where: 'films', file: 'tools/audio/music.mjs',                    doc: '配乐：guide / build / probe' },
    sfx:   { where: 'films', file: 'tools/env/py.mjs', args: ['tools/sfx_library.py'], doc: '自带音效库：配置、建索引、检索、取用' },
  } },
  fonts: { doc: 'A、D 路线字体：取锁定的开源字体；A 作品再做子集', group: {
    fetch:  { where: 'films', file: 'tools/fonts/fetch.mjs',                   doc: '取锁定版本的开源字体到 .cache/fonts' },
    subset: { where: 'films', file: 'tools/fonts/subset.mjs',                  doc: '按作品用到的字做字体子集（A 作品出片前必跑）' },
  } },
  plates: { doc: 'A、B 路线的共享底板与贴图规划', group: {
    fetch:     { where: 'films', file: 'tools/plates/fetch.mjs',                  doc: '取回共享底板与画风参考图（安装包里不带图）' },
    check:     { where: 'films', file: 'tools/plates/check.mjs',               doc: '检查底板' },
    bleed:     { where: 'films', file: 'tools/plates/bleed.mjs',               doc: '给底板补出血边' },
    'uv-plan': { where: 'films', file: 'tools/plates/uv-plan.mjs',             doc: '贴图坐标体检、重展与排页（实验）' },
  } },
  dcc: { doc: '把绘制好的模型和贴图整理成 Blender / Unreal 导入包（实验）', group: {
    sync: { where: 'films', file: 'tools/dcc/sync.mjs',                        doc: '写出 DCC 导入脚本包' },
  } },
  b: { doc: 'B 路线原生运行时：预检、出片、素材准备、构建运行时', group: {
    preflight:       { where: 'films', file: 'engine/render/native.mjs', args: ['--check-only'], doc: '只做预检，不出片' },
    render:          { where: 'films', file: 'engine/render/native.mjs',       doc: '原生运行时出片' },
    prepare:         { where: 'films', file: 'engine/native/prepare.mjs',      doc: '准备原生素材清单' },
    runtime:         { where: 'films', file: 'engine/native/runtime.mjs',      doc: '查看或检查原生运行时' },
    'build-runtime': { where: 'checkout', file: 'engine/native/runtime.mjs', args: ['build'], doc: '从仓内源码构建运行时到仓外缓存', instead: '先看有没有现成的：beiming install r3d；还没有就克隆引擎仓库，在里面构建' },
  } },
  c: { doc: 'C 路线代码动画：风格清单与运行时', group: {
    styles:  { where: 'checkout', file: 'tools/c-styles.mjs',                     doc: '列出与查找 C 路线风格', instead: '找风格用 beiming content find <关键词> --kind style' },
    setup:   { where: 'checkout', file: 'tools/c-runtime.mjs', args: ['setup'],   doc: '装 C 路线运行时', instead: '重跑案例库里的历史作品才用得到它，beiming new c 建的作品不用' },
    runtime: { where: 'checkout', file: 'tools/c-runtime.mjs',                    doc: '查看 C 路线运行时', instead: '重跑案例库里的历史作品才用得到它，beiming new c 建的作品不用' },
  } },
  check:         { where: 'checkout', file: 'tools/check-all.mjs',              doc: '全仓闸门自检' },
  mcp: { doc: 'MCP：连本机常驻进程（八个工具，试渲与出片可用），或把这条连接登记到 agent 工具', group: {
    connect: { where: 'anywhere', file: 'beiming/api/render-cli.mjs', args: ['mcp', 'connect'], doc: '连本机常驻进程，八个工具：capabilities index compile probe run inspect diff job',
      help: '用法：beiming mcp connect [--data-dir <目录>]\n\n由 agent 工具起这条命令，经标准输入输出说 MCP；本机常驻进程没起会自动起，多个 agent 共用一个。\n八个工具：capabilities index compile probe run inspect diff job。\n--data-dir 换数据目录（默认是家目录下的 .beiming）。登记到 agent 工具：beiming mcp setup <工具>\n' },
    setup:   { where: 'anywhere', file: 'tools/mcp-setup.mjs',                  doc: '把 beiming mcp connect 登记到 claude / codex / cursor / gemini（默认只打印，--yes 才执行）' },
  } },
  plugin: { doc: '外部插件：登记、列出、去掉（这一版只装渲染后端，写法见 docs/PLUGINS.md）', group: {
    add:    { where: 'anywhere', file: 'beiming/api/plugin-cli.mjs', args: ['add'],    doc: '读目录里的 plugin.json，核对清单与入口文件摘要后登记' },
    list:   { where: 'anywhere', file: 'beiming/api/plugin-cli.mjs', args: ['list'],   doc: '已登记的插件和状态（--json 给机器）' },
    remove: { where: 'anywhere', file: 'beiming/api/plugin-cli.mjs', args: ['remove'], doc: '去掉登记（不删插件目录里的文件）' },
  } },
  smoke:         { where: 'checkout', file: 'tools/smoke-packed-packages.mjs',  doc: '发行包干跑 + 空白目录冒烟门禁' },
  content:       { where: 'anywhere', file: 'tools/content-index.mjs',          doc: '到主仓的 npm 内容包 beiming-engine 里找和取风格、卡、手册、路线模版（find <关键词…> / get <编号> --to <空目录>）；随包离线文档（docs / spec）',
    help: '用法：beiming content find <关键词…> [--kind style|card|manual|template|case|film] [--top 8]\n      beiming content get <编号> --to <空目录>\n      beiming content docs [find [关键词…] | cat <文档ID>] [--json]\n      beiming content spec <符号名> [--json]\n\n到主仓的 npm 内容包 beiming-engine 里找和取风格、卡、手册、路线模版；参数原样转给内容包。\n内容包随引擎包一起装上。案例与影片只在主仓里，搜得到、取不到。\ndocs / spec 读随引擎包自带的离线文档索引，不依赖内容包与常驻进程；--json 只输出一个 JSON 对象。\n' },
  for3d:         { where: 'anywhere', cwd: 'caller', file: 'packages/for3d/bin/beiming-for3d.mjs', doc: '内置 beiming-for3D WASM 三维建模（eval / render / draw / spec / mcp）' },
  install: { doc: '拉取并校验预编译运行时（不依赖仓库检出）', group: {
    r3d: { where: 'anywhere', cwd: 'caller', file: 'engine/native/install.mjs', doc: '下载并按 SHA-256 核验 B 路线预编译原生运行时（beiming-r3d）' },
  } },
};

/** 每条能执行的命令：[写法, 表项]；组展开成「组 动作」。 */
export const commandEntries = (table = COMMANDS) => Object.entries(table)
  .flatMap(([name, c]) => (c.group ? Object.entries(c.group).map(([a, t]) => [`${name} ${a}`, t]) : [[name, c]]));

/** 随安装包发出去的命令写法，从表里现算。 */
export const packagedCommands = (table = COMMANDS) => commandEntries(table).filter(([, c]) => c.where !== 'checkout').map(([n]) => n);

/** 入口装在某个 node_modules 之内就是装包状态；仓库检出和 npm link（解析到检出的真实路径）都不是。 */
export const isInstalledPackage = (root = ROOT) => root.split(path.sep).includes('node_modules');

const REPO_ONLY = '只在引擎仓库里用';
/** 帮助里一个子命令占的行：组多一行列出它的动作；不随安装包发的标明只在引擎仓库里用。 */
const helpLines = (name, c) => {
  if (!c.group) return [`  ${name.padEnd(14)}${c.doc}${c.where === 'checkout' ? `（${REPO_ONLY}）` : ''}`];
  const names = (only) => Object.entries(c.group).filter(([, t]) => (t.where === 'checkout') === only).map(([a]) => a).join(' / ');
  const [use, repo] = [names(false), names(true)];
  return [`  ${`${name} <动作>`.padEnd(12)}${c.doc}`  /* 「动作」两个字各占两格 */,
    `  ${''.padEnd(14)}${[use && `动作：${use}`, repo && `${REPO_ONLY}：${repo}`].filter(Boolean).join('；')}`];
};

/** 和 want 最像的名字（编辑距离不超过 2，或前缀相同）；没有返回 null。 */
/** 只认表里自己的键：toString、constructor 这类名字不当成子命令或动作。 */
const own = (table, key) => (table && Object.hasOwn(table, key) ? table[key] : undefined);

export function nearest(want, names) {
  const w = String(want).toLowerCase();
  const dist = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
  };
  const best = names.map(n => [n, dist(w, n)]).sort((x, y) => x[1] - y[1])[0];
  if (best && best[1] <= 2) return best[0];
  return names.find(n => w.length >= 2 && (n.startsWith(w) || w.startsWith(n))) ?? null;
}

const TOP_DESCRIPTION = [
  '一个入口跑完北冥的工程命令。子命令各自保留自己的 --help、--json 与退出码约定：',
  '',
  ...Object.entries(COMMANDS).flatMap(([name, c]) => helpLines(name, c)),
  '',
  '选项写在子命令之后（如 `beiming film build films/my-film --json`）；`beiming <子命令> --help` 看子命令说明。',
  '退出码与 docs/CLI.md 一致；--json 时子命令 stdout 只有一个 JSON 对象。',
];

export const topCommand = defineCommand({
  name: 'beiming',
  summary: '北冥引擎统一命令行：环境体检、能力清单、出片与 MCP',
  usage: ['beiming <子命令> [参数]', 'npx beiming-engine-server <子命令> [参数]'],
  description: TOP_DESCRIPTION,
  positionals: [
    { name: 'subcommand', label: '<子命令>', describe: Object.keys(COMMANDS).join(' / '), required: false },
    { name: 'rest', label: '[参数…]', describe: '子命令自己的参数（见 beiming <子命令> --help）', variadic: true, required: false },
  ],
  examples: [
    'beiming doctor',
    'beiming setup',
    'beiming new c my-film --title 晨渡',
    'beiming film build films/my-film',
    'beiming mcp connect',
  ],
  exitCodes: EXIT_MEANING,
  run(ctx) {
    const sub = ctx.args.subcommand;
    if (sub === null || sub === undefined || sub === '') {
      ctx.out(formatHelp(topCommand));
      return { exitCode: EXIT.OK };
    }
    if (own(COMMANDS, sub)) {
      throw new CliError('usage.options-before-subcommand', `选项要写在子命令之后：beiming ${sub} …`, { hint: `例：beiming ${sub} --help` });
    }
    // 以前的 npm 脚本名（audio:sfx、env:doctor）直接给出新写法
    const [g, a] = String(sub).split(':');
    const near = own(own(COMMANDS, g)?.group, a) ? `${g} ${a}` : sub === 'env:doctor' ? 'doctor' : nearest(sub, Object.keys(COMMANDS));
    throw new CliError('usage.unknown-subcommand', `不认识的子命令「${sub}」`, {
      hint: `${near ? `是不是想写 ${near}？` : ''}可用：${Object.keys(COMMANDS).join(' ')}；beiming --help 看说明`,
    });
  },
});

// 明确的非路径文本选项：无论 `--opt val` 还是 `--opt=val`，都原样透传，防止原话/笔记/片名被改写成含本机绝对路径的字符串
const TEXT_OPTIONS = new Set([
  '--quote', '--note', '--reason', '--title', '--reviewer', '--approver',
  '--must-change', '--issues', '--events', '--source-kind', '--said-at',
  '--prompt', '--negative', '--query', '--by', '--name', '--id', '--summary', '--text',
]);
const OUTPUT_OPTIONS = /^--(?:out|out-dir|out-root|run-dir|report)$/;

function canonicalPath(p) {
  let resolved = path.resolve(p);
  try { resolved = fs.realpathSync(resolved); } catch { /* 目标可能尚不存在，退回 resolve 结果 */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 使用者写的相对路径按敲命令的目录算。子进程在根目录跑，所以把看得出是路径的先换成绝对路径：「.」「../b」「./out.mp4」，
 * 以及这里有、根目录没有的「my-film/」。从根目录写起的 films/<名字> 照旧；没有斜杠的片名、作品名、以及文本选项的值原样不动。
 * 输出位置（--out 这类，prev 是前一个参数）多半还没建出来，看第一段：这里有或根目录没有，或写的是 out/...，就按这里算。
 */
export function callerPath(arg, cwd, root, prev = '') {
  if (canonicalPath(cwd) === canonicalPath(root)) return arg;
  const [, flag = '', value] = /^(--[\w-]+=)?([\s\S]*)$/.exec(arg);
  if ((flag && TEXT_OPTIONS.has(flag.slice(0, -1))) || (TEXT_OPTIONS.has(prev) && !(prev === '--events' && flag))) return arg;
  const here = path.resolve(cwd, value);
  const dotted = /^\.\.?(?:[\\/]|$)/.test(value);
  const onlyHere = () => /[\\/]/.test(value) && !path.isAbsolute(value) && !fs.existsSync(path.resolve(root, value)) && fs.existsSync(here);
  const first = value.split(/[\\/]/)[0];
  const output = () => {
    const opt = flag ? flag.slice(0, -1) : prev;
    if (!OUTPUT_OPTIONS.test(opt) || /^(?:-|$)/.test(value) || path.isAbsolute(value)) return false;
    if (fs.existsSync(path.resolve(cwd, first)) || !fs.existsSync(path.resolve(root, first))) return true;
    // 子目录尚无 out/ 但仓根已有 out/ 时，相对输出路径仍按敲命令的位置落盘；--run-dir 若仓根已有该完整目标则沿用仓根
    return first === 'out' && (opt !== '--run-dir' || !fs.existsSync(path.resolve(root, value)));
  };
  return dotted || onlyHere() || output() ? flag + here : arg;
}

/** spawn `node <目标脚本> [固定参数…] [用户参数…]`，stdio 直通，转发信号，带回退出码。root 是用哪一份引擎（默认自己这份）。 */
export function spawnTarget(entry, rest, io, root = ROOT) {
  const target = path.resolve(root, entry.file);
  const cwd = io?.cwd ?? process.cwd(), inCaller = entry.cwd === 'caller';
  let passthrough = false;
  const mapped = inCaller ? rest : rest.map((a, i) => {
    if (passthrough) return a;
    const prev = rest[i - 1] ?? '';
    if (a === '--' && !TEXT_OPTIONS.has(prev)) { passthrough = true; return a; }
    return callerPath(a, cwd, root, prev);
  });
  const argv = [...(entry.args ?? []), ...mapped];
  const child = spawn(process.execPath, [target, ...argv], {
    stdio: 'inherit',
    cwd: inCaller ? cwd : root,
    // 默认子进程在仓库根（或做片目录根）跑；标了 cwd: 'caller' 的命令（如 for3d、install r3d）直接在使用者当前目录跑；
    // BEIMING_CWD 始终留下使用者敲命令时所在的目录（beiming mcp setup cursor 写那里的 .cursor/mcp.json）。
    // 放在后面：环境里带着的旧值不算数，否则会写到别的项目里去
    // 用的是安装目录里的那份时，让 Python 不写字节码缓存（__pycache__）：安装目录归 npm 管，命令不往里写东西
    env: { ...(io?.env ?? process.env), BEIMING_CWD: cwd, ...(isInstalledPackage(root) && { PYTHONDONTWRITEBYTECODE: '1' }) },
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
  const entry = own(COMMANDS, first);
  if (!entry) return runCli(topCommand, argv, { signals: false, ...io });
  if (entry.group) return runGroup(first, entry, rest, io);
  return runEntry(first, entry, rest, io);
}

/** 组：第一个参数是动作，转给动作的入口；没写动作或 --help 打印这一组的说明。 */
function runGroup(name, entry, [action, ...rest], io) {
  const actions = Object.keys(entry.group);
  const help = [
    `beiming ${name}：${entry.doc}`, '',
    `用法：beiming ${name} <动作> [参数…]`, '', '动作：',
    ...actions.map(a => `  ${a.padEnd(16)}${entry.group[a].doc}${entry.group[a].where === 'checkout' ? `（${REPO_ONLY}）` : ''}`), '',
    `每个动作的参数：beiming ${name} <动作> --help`, '',
  ].join('\n');
  if (action === undefined || action === '--help' || action === '-h') {
    (io.stdout ?? process.stdout).write(help);
    process.exitCode = EXIT.OK;
    return EXIT.OK;
  }
  const target = own(entry.group, action);
  if (!target) {
    const near = nearest(action, actions);
    (io.stderr ?? process.stderr).write(`beiming ${name}：不认识的动作「${action}」。${near ? `是不是想写 beiming ${name} ${near}？` : ''}可用：${actions.join(' ')}\n`);
    process.exitCode = EXIT.USAGE;
    return EXIT.USAGE;
  }
  return runEntry(`${name} ${action}`, target, rest, io);
}

function isSafeLocalScript(root, rel) {
  if (!isSafeWorkspacePath(rel)) return false;
  const parts = rel.split('/');
  let cur = path.resolve(root);
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return false;
    if (i < parts.length - 1 && !st.isDirectory()) return false;
  }
  return fs.statSync(cur).isFile();
}

/**
 * 决定用哪一份引擎跑：自己就在仓库检出里（含 npm link），一律用自己；装在 node_modules 里时看人在哪里——
 * 仓库检出里用仓库那份，做片目录里用做片目录那份（版本先对齐），两处都不是就说明先建做片目录。io.installed 供测试注入。
 */
async function runEntry(label, entry, rest, io) {
  // 入口脚本自己的 --help 讲的是别的写法时，由这里给出使用者该看的那一份
  if (entry.help && wantsLiteralHelp(rest, { stopAtDelimiter: true })) {
    (io.stdout ?? process.stdout).write(entry.help.endsWith('\n') ? entry.help : `${entry.help}\n`);
    process.exitCode = EXIT.OK;
    return EXIT.OK;
  }
  const refuse = (code, message, hint) => {
    (io.stderr ?? process.stderr).write(`beiming ${label}：${message}\n${hint ? `${hint}\n` : ''}`);
    process.exitCode = code;
    return code;
  };
  const installed = io.installed ?? isInstalledPackage();
  const packaged = installed || fs.existsSync(path.join(ROOT, MARKER));
  if (!packaged) return spawnTarget(entry, rest, io);
  const local = entry.where !== 'anywhere' || entry.local;
  const home = !installed ? { kind: 'workspace', root: ROOT } : local ? findHome(io.cwd ?? process.cwd()) : null;
  if (home?.kind === 'checkout') return spawnTarget({ file: 'tools/cli.mjs', args: label.split(' '), cwd: 'caller' }, rest, io, home.root);
  if (entry.where === 'checkout') {
    return refuse(EXIT.ENVIRONMENT, '这条命令只在北冥引擎仓库里能用', `${entry.instead ? `${entry.instead}。` : ''}做片用得到的命令见 beiming --help`);
  }
  // --help / -h 在任何版本或损坏的做片目录里都直接用安装包那一份展示帮助，不触发 ensureCurrent 写盘
  if (wantsLiteralHelp(rest, { stopAtDelimiter: true })) return spawnTarget(entry, rest, io, ROOT);
  // setup 自己决定放在哪里
  if (label === 'setup' || !home) {
    if (home || entry.where === 'anywhere' || label === 'setup') return spawnTarget(entry, rest, io);
    return refuse(EXIT.ENVIRONMENT, '这里还不是做片目录', '进到想放片子的文件夹，先运行一次 beiming setup，再运行这条命令。作品放在那里的 films/，升级或重装 beiming 都不会动它们。');
  }
  if (entry.readOnly) {
    // 只读命令（如 doctor）绝不触发 ensureCurrent 写盘，也不因版本漂移/损坏破坏 --json 信封契约
    if (installed) {
      let note = null;
      try {
        const ws = readWorkspace(home.root);
        const installedVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
        if (ws && isValidSemver(installedVer) && ws.version !== installedVer) {
          const { compareVersions } = await import('./env/lib/workspace.mjs');
          note = compareVersions(installedVer, ws.version) > 0
            ? `做片目录还是 ${ws.version} 版，装的包已经是 ${installedVer}；体检只看不改，下面按旧目录查，原生渲染程序那一项可能报新旧不一致。先运行 beiming setup 同步，再体检`
            : `做片目录用的是 ${ws.version}，本机装的包是 ${installedVer}，比它旧；体检只看不改，原生渲染程序那一项可能报新旧不一致。先升级本机（npm install -g beiming-engine-server@${ws.version}），再体检`;
        }
      } catch (e) {
        note = `做片目录标记不可用（${e.message}），本次按只读检查，未修改目录文件；如需修复请运行 beiming setup`;
      }
      if (note) (io.stderr ?? process.stderr).write(`beiming：${note}\n`);
    }
    return spawnTarget(entry, rest, io, isSafeLocalScript(home.root, entry.file) ? home.root : ROOT);
  }
  if (installed) {
    const { ensureCurrent } = await import('./env/lib/workspace.mjs');
    try {
      const note = await ensureCurrent(home.root, ROOT);
      if (note) (io.stderr ?? process.stderr).write(`beiming：${note}\n`);
    } catch (e) {
      if (!e.hint) throw e;
      return refuse(e.exitCode, e.message, e.hint);
    }
  }
  return spawnTarget(entry, rest, io, home.root);
}

if (isMain(import.meta.url)) {
  const code = await main();
  // 正常情况下事件循环随子进程结束自然收尾；万一有句柄没关，2 秒后按同一退出码结束，不让调用方挂住
  setTimeout(() => process.exit(code), 2000).unref();
}