// 北冥引擎 · 5 动词 CLI；stdout 只承载结果或 JSON 错误信封。
// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope, mapCanonicalErrorCode } from '../kernel/errors.mjs';

const HELP = `beiming <compile|preview|render|inspect|diff|mcp>\n  --input <file|->  --json  --frames <n>  --scale <n>  --out <file>  --help`;
const verbs = { compile, preview, render, inspect, diff };
const newRunId = () => `run_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
function real(file) {
  let resolved;
  try { resolved = fs.realpathSync(file); } catch { resolved = path.resolve(file); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export function isMain(entry = process.argv[1]) {
  return Boolean(entry) && real(entry) === real(fileURLToPath(import.meta.url));
}
async function readInput(file, input) {
  if (file && file !== '-') return fsp.readFile(file, 'utf8');
  const chunks = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
function options(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('--')) { out._.push(arg); continue; }
    const key = arg.slice(2);
    if (['json', 'help'].includes(key)) out[key] = true;
    else {
      if (i + 1 >= args.length) throw new CoreError({ code: 'INVALID_ARGUMENT', path: `/argv/${key}`, expected: '选项值' });
      out[key] = args[++i];
    }
  }
  return out;
}
function wire(value) {
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (ArrayBuffer.isView(value)) return Array.from(value, wire);
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !['job', 'plan'].includes(key)).map(([key, item]) => [key, wire(item)]));
  return value;
}
async function invoke(verb, args, input) {
  if (verb === 'inspect' && args.input && args.input !== '-') return inspect(args.input);
  const text = await readInput(args.input, input);
  if (!text.trim()) throw new CoreError({ code: 'INVALID_JSON', path: '/input', received: '', expected: 'JSON 请求体' });
  let body;
  try { body = JSON.parse(text); } catch (error) { throw new CoreError({ code: 'INVALID_JSON', path: '/input', received: error.message, expected: '合法 JSON' }); }
  const opts = { frames: args.frames === undefined ? undefined : Number(args.frames), scale: args.scale === undefined ? undefined : Number(args.scale), out: args.out };
  if (verb === 'diff') return diff(body.runA, body.runB);
  if (verb === 'inspect') return inspect(body.target ?? body, { spec: body.spec });
  return verbs[verb](body.spec ?? body.plan ?? body, opts);
}
export async function runCli(argv, io = {}) {
  const input = io.input ?? process.stdin, output = io.output ?? process.stdout, errorOutput = io.error ?? process.stderr;
  let args, id = newRunId();
  try {
    args = options(argv);
    const verb = args._[0];
    if (args.help || !verb) { output.write(`${HELP}\n`); return verb || args.help ? 0 : 2; }
    if (verb === 'mcp') {
      const { runStdioMcp } = await import('./mcp.mjs');
      await runStdioMcp({ input, output, ...io.mcp });
      return 0;
    }
    if (!Object.hasOwn(verbs, verb)) throw new CoreError({ code: 'INVALID_ARGUMENT', path: '/verb', received: verb, expected: Object.keys(verbs).join(', ') });
    const result = await invoke(verb, args, input);
    output.write(`${JSON.stringify(wire(result))}\n`);
    return 0;
  } catch (error) {
    const core = error instanceof CoreError ? error : new CoreError({ code: error.code ?? 'INTERNAL_BUG', path: '/cli', received: error.message, expected: '命令成功执行', message: error.message });
    const envelope = formatErrorEnvelope(id, [core]);
    (args?.json ? output : errorOutput).write(`${JSON.stringify(envelope)}\n`);
    return mapCanonicalErrorCode(core.code).exitCode;
  }
}
if (isMain()) process.exitCode = await runCli(process.argv.slice(2));
