// 北冥引擎 · 零依赖 stdio JSON-RPC 2.0 MCP，严格 5 个工具。
// SPDX-License-Identifier: MIT
import { StringDecoder } from 'node:string_decoder';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { plainRecord } from '../kernel/errors.mjs';
import { fitEnvelope, formatToolErrorEnvelope, invalid, newRunId, wrapCoreError } from './errors-helper.mjs';
import { sanitizeTransportCall, wireValue } from './transport.mjs';

const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const json = { description: 'JSON 对象或受控沙箱内路径' };
const spec = { type: 'object', description: 'FilmIR v1 或已编译 plan' };
const TOOLS = Object.freeze([
  { name: 'compile', description: '校验 FilmIR，展开确定性计划并返回内容哈希锁', inputSchema: schema({ spec, plan: spec }) },
  { name: 'preview', description: '通过本地作业执行器抽帧，返回帧摘要、空间框与曝光元数据', inputSchema: schema({ spec, plan: spec, frames: { type: 'integer', minimum: 1 }, scale: { type: 'number', exclusiveMinimum: 0, maximum: 1 }, includePixels: { type: 'boolean' } }) },
  { name: 'render', description: '零中间帧落盘渲染，并自动返回 inspect 报告', inputSchema: schema({ spec, plan: spec, delivery: { type: 'object' }, out: { type: 'string' }, includePixels: { type: 'boolean' } }) },
  { name: 'inspect', description: '检查内存运行结果或沙箱内 MP4/WAV 文件的规格、响度、黑帧与哈希', inputSchema: schema({ target: json, spec, plan: spec, checks: { type: 'array', items: { type: 'string', enum: ['specs', 'audio', 'video', 'beats'] } } }) },
  { name: 'diff', description: '比较两次运行的参数、逐帧 PSNR/SSIM 与音频波形', inputSchema: schema({ runA: json, runB: json, a: json, b: json }) },
]);

const VERBS = { compile, preview, render, inspect, diff };

function response(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function failure(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

export function createMcpServer(opts = {}) {
  async function call(name, rawArgs = {}) {
    const clean = await sanitizeTransportCall(name, rawArgs, opts);
    const result = await VERBS[clean.verb](...clean.args);
    return { result, includePixels: clean.includePixels };
  }

  async function handleMessage(message) {
    if (!plainRecord(message)) return failure(null, -32600, 'Invalid Request');
    const hasId = Object.hasOwn(message, 'id');
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return failure(id, -32600, 'Invalid Request');
    }
    if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return failure(null, -32600, 'Invalid Request');
    }
    // JSON-RPC 2.0 §4.1：所有合法且不含 id 的 notification 一律静默消费，绝不回包或报 -32601。
    if (!hasId) return null;

    if (message.method === 'initialize') {
      return response(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'beiming', version: '1.0.0' },
      });
    }
    if (message.method === 'ping') return response(id, {});
    if (message.method === 'tools/list') return response(id, { tools: TOOLS });
    if (message.method !== 'tools/call') return failure(id, -32601, `Method not found: ${message.method}`);

    if (!plainRecord(message.params)) {
      const env = formatToolErrorEnvelope(opts.runId ?? newRunId(), invalid('tools/call params 必须是普通对象', '/params', message.params));
      return failure(id, -32602, 'Invalid params', env);
    }
    const name = message.params.name;
    if (!TOOLS.some((tool) => tool.name === name)) {
      const env = formatToolErrorEnvelope(opts.runId ?? newRunId(), invalid(`已知工具（${TOOLS.map((t) => t.name).join(', ')}）`, '/params/name', name));
      return failure(id, -32602, `Unknown tool: ${String(name)}`, env);
    }
    const rawArgs = message.params.arguments === undefined ? {} : message.params.arguments;
    try {
      const { result, includePixels } = await call(name, rawArgs);
      const encoded = wireValue(result, { stripPixels: !includePixels, compactBase64: includePixels });
      return response(id, { content: [{ type: 'text', text: JSON.stringify(encoded) }] });
    } catch (error) {
      const core = wrapCoreError(error, `/tools/${name}`, '工具调用成功');
      let envelope = formatToolErrorEnvelope(opts.runId ?? newRunId(), core);
      if (Number.isFinite(opts.envelopeTokenLimit)) {
        envelope = fitEnvelope(envelope, opts.envelopeTokenLimit);
      }
      return response(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], isError: true });
    }
  }

  return Object.freeze({ handleMessage, tools: TOOLS, call: async (name, args) => (await call(name, args)).result });
}

export async function runStdioMcp(opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const server = opts.server ?? createMcpServer(opts);
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let chain = Promise.resolve();
  const send = (message) => { if (message) output.write(`${JSON.stringify(message)}\n`); };

  function line(text) {
    chain = chain.then(async () => {
      if (!text.trim()) return;
      let message;
      try { message = JSON.parse(text); } catch (error) {
        send(failure(null, -32700, 'Parse error', error.message));
        return;
      }
      send(await server.handleMessage(message));
    });
    return chain;
  }

  for await (const chunk of input) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const text of lines) await line(text.replace(/\r$/, ''));
  }
  buffer += decoder.end();
  if (buffer) {
    for (const text of buffer.split('\n')) await line(text.replace(/\r$/, ''));
  }
  await chain;
}
