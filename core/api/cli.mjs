// 北冥引擎 · 5 动词 CLI 与八动词 MCP 连接（mcp connect）；stdout 只承载结果或 JSON 错误信封。
// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope } from '../kernel/errors.mjs';
import { assertPlainObject, exitCodeFor, invalid, newRunId, notFound, wrapCoreError } from './errors-helper.mjs';
import { wireValue } from './transport.mjs';
import { toFilmIr } from './server-helpers.mjs';

const FLAGS = '--data-dir <dir>  --input <file|->  --json  --frames <n>  --scale <n>  --out <file>  --help';
const HELP = `node core/api/cli.mjs <compile|preview|render|inspect|diff|mcp>\n  mcp connect  ${FLAGS}`;
// 直接跑这个文件时不起 MCP：这里没有渲染实现，起了会占住本机常驻进程，之后带渲染的入口连上的就是不能出片的那个。
const HELP_DIRECT = `node core/api/cli.mjs <compile|preview|render|inspect|diff>\n  ${FLAGS}\n  MCP 不从这里起：用 beiming mcp connect（带渲染实现）`;
const verbs = { compile, preview, render, inspect, diff };
const BOOL_FLAGS = new Set(['json', 'help']);
const VALUE_FLAGS = new Set(['input', 'frames', 'scale', 'out', 'data-dir']);
const MEDIA_EXTS = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.wav']);
const CLI_MAX_INLINE_PIXEL_BYTES = 16384;

function real(file) {
  let resolved;
  try { resolved = fs.realpathSync(file); } catch { resolved = path.resolve(file); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isMain(entry = process.argv[1]) {
  return Boolean(entry) && real(entry) === real(fileURLToPath(import.meta.url));
}

async function readInput(file, input) {
  if (file && file !== '-') {
    try { return await fsp.readFile(file, 'utf8'); } catch (err) {
      if (err?.code === 'ENOENT') throw notFound(`输入文件不存在: ${file}`, '/input', file);
      throw err;
    }
  }
  const chunks = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonBody(text) {
  if (!text.trim()) throw new CoreError({ code: 'INVALID_JSON', path: '/input', received: '', expected: 'JSON 请求体' });
  let body;
  try { body = JSON.parse(text); } catch (error) {
    throw new CoreError({ code: 'INVALID_JSON', path: '/input', received: error.message, expected: '合法 JSON' });
  }
  return assertPlainObject(body, '/input');
}

function options(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-' || !arg.startsWith('-')) { out._.push(arg); continue; }
    if (!arg.startsWith('--')) throw invalid('不支持的短选项，请使用 --flag 形式', `/argv/${arg}`, arg);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) throw invalid(`布尔选项 --${key} 不接受赋值`, `/argv/--${key}`, arg);
      out[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      if (eq !== -1) {
        out[key] = arg.slice(eq + 1);
      } else {
        if (i + 1 >= args.length) throw invalid('选项缺少参数值', `/argv/--${key}`, arg);
        out[key] = args[++i];
      }
    } else {
      throw invalid(`未知选项 --${key}（允许 --input/--json/--frames/--scale/--out/--data-dir/--help）`, `/argv/--${key}`, arg);
    }
  }
  return out;
}

function inspectJsonBody(body, ioOpts) {
  const rawSpec = body.spec ?? body.plan ?? body.options?.spec;
  const spec = rawSpec !== undefined && !(rawSpec && typeof rawSpec === 'object' && Object.hasOwn(rawSpec, 'lockHash')) ? toFilmIr(rawSpec) : rawSpec;
  const checks = body.checks ?? body.options?.checks;
  return inspect(body.target ?? body, {
    ...(spec !== undefined ? { spec } : {}),
    ...(checks !== undefined ? { checks } : {}),
    ...ioOpts,
  });
}

async function inspectFileOrJson(filePath, ioOpts) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    const body = parseJsonBody(await readInput(filePath, null));
    return inspectJsonBody(body, ioOpts);
  }
  if (MEDIA_EXTS.has(ext)) return inspect(filePath, ioOpts);
  let bytes;
  try { bytes = await fsp.readFile(filePath); } catch (err) {
    if (err?.code === 'ENOENT') throw notFound(`输入文件不存在: ${filePath}`, '/input', filePath);
    throw err;
  }
  const head = bytes.subarray(0, 64).toString('utf8').trimStart();
  if (head.startsWith('{')) {
    const body = parseJsonBody(bytes.toString('utf8'));
    return inspectJsonBody(body, ioOpts);
  }
  return inspect(filePath, ioOpts);
}

async function invoke(verb, args, input, io = {}) {
  const ioOpts = {
    ...(io.backendRegistry ? { backendRegistry: io.backendRegistry } : {}),
    ...(io.jobStore ? { jobStore: io.jobStore } : {}),
    ...(io.runDir ? { runDir: io.runDir } : {}),
    ...(io.muxFn ? { muxFn: io.muxFn } : {}),
  };
  if (verb === 'inspect' && args.input && args.input !== '-') {
    return inspectFileOrJson(args.input, ioOpts);
  }
  const body = parseJsonBody(await readInput(args.input, input));
  const opts = {
    ...ioOpts,
    ...(args.frames !== undefined ? { frames: Number(args.frames) } : {}),
    ...(args.scale !== undefined ? { scale: Number(args.scale) } : {}),
    ...(args.out !== undefined ? { out: args.out } : {}),
  };
  if (verb === 'diff') return diff(body.runA ?? body.a, body.runB ?? body.b);
  if (verb === 'inspect') return inspectJsonBody(body, ioOpts);
  return verbs[verb](toFilmIr(body.spec ?? body.plan ?? body), opts); // 和八动词收同一份文档：空的 cards 放行，带内容的同样拒绝
}

export async function runCli(argv, io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  const errorOutput = io.error ?? process.stderr;
  const id = newRunId();
  let args;
  try {
    args = options(argv);
    const verb = args._[0];
    if (args.help) {
      const help = io.direct ? HELP_DIRECT : HELP;
      output.write(args.json ? `${JSON.stringify({ ok: true, help, verbs: [...Object.keys(verbs), ...(io.direct ? [] : ['mcp'])] })}\n` : `${help}\n`);
      return 0;
    }
    if (!verb) {
      if (args.json) throw invalid(`缺少子命令（compile|preview|render|inspect|diff${io.direct ? '' : '|mcp'}）`, '/verb', null);
      output.write(`${io.direct ? HELP_DIRECT : HELP}\n`);
      return 2;
    }
    if (verb === 'mcp') {
      if (io.direct) throw invalid('beiming mcp connect（直接跑内核命令行没有渲染实现，不起 MCP）', '/verb/mcp', 'mcp');
      // MCP 只有一种连法：mcp connect（按需加载，5 动词的启动导入图不变）。
      if (args._[1] !== 'connect') throw invalid('mcp connect', '/verb/mcp', args._[1] ?? null);
      const { runMcpConnect } = await import('./mcp-connect.mjs');
      await runMcpConnect({ input, output, dataDir: args['data-dir'] ?? io.dataDir, ...io.mcpConnect });
      return 0;
    }
    if (!Object.hasOwn(verbs, verb)) {
      throw invalid(Object.keys(verbs).join(', '), '/verb', verb);
    }
    const result = await invoke(verb, args, input, io);
    const payload = wireValue(result, { maxInlinePixelBytes: CLI_MAX_INLINE_PIXEL_BYTES });
    output.write(`${JSON.stringify(payload)}\n`);
    return 0;
  } catch (error) {
    const core = wrapCoreError(error, '/cli', '命令成功执行');
    const envelope = formatErrorEnvelope(id, [core]);
    const useJsonStdout = Boolean(args?.json || argv.includes('--json'));
    (useJsonStdout ? output : errorOutput).write(`${JSON.stringify(envelope)}\n`);
    return exitCodeFor(core);
  }
}

if (isMain()) process.exitCode = await runCli(process.argv.slice(2), { direct: true });
