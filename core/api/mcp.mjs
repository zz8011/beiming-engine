// 北冥引擎 · 零依赖 stdio JSON-RPC 2.0 MCP，严格 5 个工具。
// SPDX-License-Identifier: MIT
import { randomBytes } from 'node:crypto';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, formatErrorEnvelope } from '../kernel/errors.mjs';

const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: true });
const json = { description: 'JSON 值' };
const spec = { type: 'object', description: 'FilmIR v1 或已编译 plan' };
const TOOLS = Object.freeze([
  { name: 'compile', description: '校验 FilmIR，展开确定性计划并返回内容哈希锁', inputSchema: schema({ spec }) },
  { name: 'preview', description: '通过本地作业执行器抽帧，返回 RGBA 像素、空间框与曝光元数据', inputSchema: schema({ spec, frames: { type: 'integer', minimum: 1 }, scale: { type: 'number', exclusiveMinimum: 0, maximum: 1 } }) },
  { name: 'render', description: '零中间帧落盘渲染，并自动返回 inspect 报告', inputSchema: schema({ spec, out: { type: 'string' } }) },
  { name: 'inspect', description: '检查内存运行结果或 MP4/WAV 文件的规格、响度、黑帧与哈希', inputSchema: schema({ target: json, spec }) },
  { name: 'diff', description: '比较两次运行的参数、逐帧 PSNR/SSIM 与音频波形', inputSchema: schema({ runA: json, runB: json }, ['runA', 'runB']) },
]);
const newRunId = () => `run_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
function wire(value) {
  if (typeof value === 'bigint' || typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (ArrayBuffer.isView(value)) return Array.from(value, wire);
  if (Array.isArray(value)) return value.map(wire);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item)]));
  return value;
}
async function call(name, args = {}) {
  if (name === 'diff') return diff(args.runA, args.runB);
  if (name === 'inspect') return inspect(args.target ?? args.spec ?? {}, { spec: args.spec });
  const input = args.spec ?? args.plan ?? args;
  return { compile, preview, render }[name](input, args);
}
function response(id, result) { return { jsonrpc: '2.0', id, result }; }
function failure(id, code, message, data) { return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }; }
export function createMcpServer(opts = {}) {
  async function handleMessage(message) {
    const id = message && Object.hasOwn(message, 'id') ? message.id : null;
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return failure(id, -32600, 'Invalid Request');
    if (message.method === 'notifications/initialized') return null;
    if (message.method === 'initialize') return response(id, { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'beiming', version: '1.0.0' } });
    if (message.method === 'ping') return response(id, {});
    if (message.method === 'tools/list') return response(id, { tools: TOOLS });
    if (message.method !== 'tools/call') return failure(id, -32601, `Method not found: ${message.method}`);
    const name = message.params?.name;
    if (!TOOLS.some(tool => tool.name === name)) return failure(id, -32602, `Unknown tool: ${String(name)}`);
    try {
      const result = await call(name, message.params?.arguments ?? {});
      return response(id, { content: [{ type: 'text', text: JSON.stringify(wire(result)) }] });
    } catch (error) {
      const core = error instanceof CoreError ? error : new CoreError({ code: error.code ?? 'INTERNAL_BUG', path: `/tools/${name}`, received: error.message, expected: '工具调用成功', message: error.message });
      const envelope = formatErrorEnvelope(opts.runId ?? newRunId(), [core]);
      return response(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], isError: true });
    }
  }
  return Object.freeze({ handleMessage, tools: TOOLS, call });
}
export async function runStdioMcp(opts = {}) {
  const input = opts.input ?? process.stdin, output = opts.output ?? process.stdout, server = opts.server ?? createMcpServer(opts);
  let buffer = '', chain = Promise.resolve();
  const send = message => { if (message) output.write(`${JSON.stringify(message)}\n`); };
  function line(text) {
    chain = chain.then(async () => {
      if (!text.trim()) return;
      let message;
      try { message = JSON.parse(text); } catch (error) { send(failure(null, -32700, 'Parse error', error.message)); return; }
      send(await server.handleMessage(message));
    });
    return chain;
  }
  for await (const chunk of input) {
    buffer += Buffer.from(chunk).toString('utf8');
    const lines = buffer.split('\n'); buffer = lines.pop();
    for (const text of lines) await line(text.replace(/\r$/, ''));
  }
  if (buffer) await line(buffer.replace(/\r$/, ''));
  await chain;
}
