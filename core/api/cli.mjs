// 北冥引擎 · 统一 CLI（保留 5 动词直调 + 新增 mcp connect / mcp v4 / doctor / capabilities）；stdout 只承载结果或 JSON 错误信封。
// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope } from '../kernel/errors.mjs';
import { assertPlainObject, exitCodeFor, invalid, newRunId, notFound, wrapCoreError } from './errors-helper.mjs';
import { buildCapabilities, buildCapabilitiesRouter } from './capabilities.mjs';
import { formatDoctorReport, runDoctor } from './doctor.mjs';
import { createV4McpServer, runStdioMcp } from './mcp.mjs';
import { runMcpConnect } from './mcp-connect.mjs';
import { wireValue } from './transport.mjs';

const HELP = 'beiming <compile|preview|render|inspect|diff|mcp|doctor|capabilities>\n  mcp [connect|v4]  --data-dir <dir>  --input <file|->  --json  --router  --frames <n>  --scale <n>  --out <file>  --help';
const verbs = { compile, preview, render, inspect, diff };
const BOOL_FLAGS = new Set(['json', 'help', 'router']);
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
      throw invalid(`未知选项 --${key}（允许 --input/--json/--router/--data-dir/--frames/--scale/--out/--help）`, `/argv/--${key}`, arg);
    }
  }
  return out;
}

function inspectJsonBody(body, ioOpts) {
  const spec = body.spec ?? body.plan ?? body.options?.spec;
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
  if (verb === 'inspect' && args.input && args.input !== '-') return inspectFileOrJson(args.input, ioOpts);
  const body = parseJsonBody(await readInput(args.input, input));
  const opts = {
    ...ioOpts,
    ...(args.frames !== undefined ? { frames: Number(args.frames) } : {}),
    ...(args.scale !== undefined ? { scale: Number(args.scale) } : {}),
    ...(args.out !== undefined ? { out: args.out } : {}),
  };
  if (verb === 'diff') return diff(body.runA ?? body.a, body.runB ?? body.b);
  if (verb === 'inspect') return inspectJsonBody(body, ioOpts);
  return verbs[verb](body.spec ?? body.plan ?? body, opts);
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
      output.write(args.json ? `${JSON.stringify({ ok: true, help: HELP, verbs: [...Object.keys(verbs), 'mcp', 'doctor', 'capabilities'] })}\n` : `${HELP}\n`);
      return 0;
    }
    if (!verb) {
      if (args.json) throw invalid('缺少子命令（compile|preview|render|inspect|diff|mcp|doctor|capabilities）', '/verb', null);
      output.write(`${HELP}\n`);
      return 2;
    }
    if (verb === 'doctor') {
      const report = await runDoctor({
        dataDir: args['data-dir'] ?? io.dataDir,
        repoRoot: io.repoRoot ?? fileURLToPath(new URL('../..', import.meta.url)),
        ...(io.doctor ?? {}),
      });
      output.write(formatDoctorReport(report, { json: Boolean(args.json) }));
      return report.ok ? 0 : 1;
    }
    if (verb === 'capabilities') {
      const caps = buildCapabilities({ root: io.repoRoot ?? null, backends: io.backendRegistry ?? null });
      const out = args.router ? buildCapabilitiesRouter(caps) : caps;
      output.write(`${JSON.stringify(out)}\n`);
      return 0;
    }
    if (verb === 'mcp') {
      const sub = args._[1];
      if (sub === 'connect') {
        await runMcpConnect({ input, output, dataDir: args['data-dir'] ?? io.dataDir, ...(io.mcpConnect ?? {}) });
        return 0;
      }
      if (sub === 'v4') {
        const server = createV4McpServer({ dataDir: args['data-dir'] ?? io.dataDir, ...(io.mcp ?? {}) });
        await runStdioMcp({ input, output, server });
        return 0;
      }
      await runStdioMcp({ input, output, ...(io.backendRegistry ? { backendRegistry: io.backendRegistry } : {}), ...io.mcp });
      return 0;
    }
    if (!Object.hasOwn(verbs, verb)) throw invalid([...Object.keys(verbs), 'mcp', 'doctor', 'capabilities'].join(', '), '/verb', verb);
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

if (isMain()) process.exitCode = await runCli(process.argv.slice(2));
