// 北冥仓库 · 逐行 JSON-RPC 的制片工具入口。
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { SUBCOMMANDS } from '../film/cli.mjs';
import { killTree } from '../film/lib/proc.mjs';
import { ROOT } from '../film/lib/repo.mjs';
import { defineCommand, isMain, runCli } from '../lib/cli.mjs';
import { commandSchema, SchemaError, toArgv, validateArgs } from '../lib/schema.mjs';

// paint-approve 不进来：批准花钱只能来自人的原话，agent 直接调的入口不能自己批
export const EXPOSED = ['job-status', 'job-cancel', 'paint-plan', 'paint-act', 'paint-status'];
const filmCli = new URL('../film/cli.mjs', import.meta.url);
const tools = await Promise.all(EXPOSED.map(async command => {
  const registration = SUBCOMMANDS[command];
  const mod = await import(new URL(registration.mod, filmCli));
  const spec = mod[registration.spec];
  const options = { ...spec.options };
  if (command === 'job-status') {
    delete options['--wait'];
    delete options['--timeout'];
  }
  return { name: 'film_' + command.replaceAll('-', '_'), command, spec: { ...spec, options }, description: mod[registration.doc].summary };
}));

export const listTools = () => tools.map(({ name, description, spec }) => ({ name, description, inputSchema: commandSchema(spec) }));

// 通用 exec 只留输出末尾，任务结果与事件页需要完整的 UTF-8 信封。
async function callFilm(tool, input, root) {
  validateArgs(tool.spec, input, { root });
  const argv = toArgv(tool.spec, input);
  const separator = argv.indexOf('--');
  argv.splice(separator < 0 ? argv.length : separator, 0, '--json');
  const child = spawn(process.execPath, [path.join(ROOT, 'tools', 'film', 'cli.mjs'), tool.command, ...argv], {
    cwd: root, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  const chunks = [];
  child.stdout.on('data', chunk => chunks.push(chunk));
  let timer, stopping;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stopping = killTree(child.pid);
      stopping.then(() => reject(new Error('制片命令超时')), reject);
    }, 120000);
  });
  try {
    const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    await Promise.race([closed, deadline]);
    if (stopping) { await stopping; throw new Error('制片命令超时'); }
    const text = Buffer.concat(chunks).toString('utf8');
    return { content: [{ type: 'text', text }], isError: !JSON.parse(text).ok };
  } finally {
    clearTimeout(timer);
    if (stopping) { child.stdout.destroy(); child.unref(); }
  }
}

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export async function handleMessage(msg, { root = process.cwd() } = {}) {
  if (!object(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
      (msg.id != null && !['string', 'number'].includes(typeof msg.id))) {
    return failure(null, -32600, '无效的 JSON-RPC 请求');
  }
  if (!Object.hasOwn(msg, 'id') || msg.method === 'notifications/initialized') return null;
  const { id, method, params = {} } = msg;
  if (!object(params)) return failure(id, -32602, '参数必须是对象');
  let result;
  switch (method) {
    case 'initialize': {
      const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'beiming-film', version } };
      break;
    }
    case 'ping': result = {}; break;
    case 'tools/list': result = { tools: listTools() }; break;
    case 'tools/call': {
      const tool = tools.find(t => t.name === params.name);
      if (!tool) return failure(id, -32602, '未知工具名称');
      try { result = await callFilm(tool, params.arguments === undefined ? {} : params.arguments, root); }
      catch (e) { return failure(id, e instanceof SchemaError ? -32602 : -32603, e.message); }
      break;
    }
    default: return failure(id, -32601, '未知方法');
  }
  return { jsonrpc: '2.0', id, result };
}

const server = defineCommand({
  name: 'film-mcp', summary: '通过标准输入输出提供制片任务工具',
  usage: ['node tools/mcp/server.mjs'],
  async run() {
    const root = process.cwd();
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      let response;
      try { response = await handleMessage(JSON.parse(line), { root }); }
      catch (e) { response = failure(null, e instanceof SyntaxError ? -32700 : -32603, e.message); }
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    }
  },
});

if (isMain(import.meta.url)) await runCli(server);
