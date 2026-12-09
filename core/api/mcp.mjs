// 北冥引擎 · 零依赖 stdio JSON-RPC 2.0 MCP。
// 保留既有 5 动词兼容入口 createMcpServer，并新增单源 8 正交动词 v4 控制面入口 createV4McpServer。
// SPDX-License-Identifier: MIT
import { StringDecoder } from 'node:string_decoder';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { attachEnvelope, fitEnvelope, formatToolErrorEnvelope, invalid, newRunId, trimRefusalKeep, wrapCoreError } from './errors-helper.mjs';
import { CONTRACT_VERB_NAMES, buildToolDefinitions, resolveRetiredRoute } from './contract.mjs';
import { createV4ControlPlane } from './server.mjs';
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
const V4_TOOL_SET = new Set(CONTRACT_VERB_NAMES);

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
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) return failure(id, -32600, 'Invalid Request');
    if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') return failure(id, -32600, 'Invalid Request');
    if (!hasId) return null;

    if (message.method === 'initialize') {
      return response(id, { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'beiming', version: '1.0.0' } });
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
      if (Number.isFinite(opts.envelopeTokenLimit)) envelope = fitEnvelope(envelope, opts.envelopeTokenLimit);
      return response(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], isError: true });
    }
  }

  return Object.freeze({ handleMessage, tools: TOOLS, call: async (name, args) => (await call(name, args)).result });
}

async function dispatchRemoteHttp(apiUrl, apiToken, name, args) {
  const base = apiUrl.replace(/\/+$/, '');
  const headers = { 'content-type': 'application/json', ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}) };
  const req = async (method, urlPath, body) => {
    const res = await fetch(`${base}${urlPath}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const data = await res.json();
    if (!res.ok) {
      const errObj = data?.errors?.[0] ?? data?.error ?? {};
      const err = attachEnvelope(new CoreError({ code: errObj.code ?? 'INTERNAL_BUG', path: errObj.path ?? urlPath, message: errObj.message ?? `HTTP ${res.status}` }));
      if (data?.data?.refusalKeep) err.refusalKeep = data.data.refusalKeep;
      throw err;
    }
    return data;
  };
  if (name === 'capabilities') return req('GET', `/v1/capabilities?view=${encodeURIComponent(args.view ?? 'router')}`);
  if (name === 'index') {
    if (args.op === 'get' || (args.id && !args.q && !args.query)) {
      const qs = Array.isArray(args.sections) ? `?sections=${encodeURIComponent(args.sections.join(','))}` : '';
      return req('GET', `/v1/index/item/${encodeURIComponent(args.id ?? '')}${qs}`);
    }
    if (args.op === 'router') return req('GET', '/v1/capabilities?view=router');
    return req('POST', '/v1/index/search', args);
  }
  if (name === 'compile') {
    if (args.op === 'dryRun' && args.filmId) return req('PUT', `/v1/films/${encodeURIComponent(args.filmId)}/film?dryRun=true`, args);
    if ((args.op === 'read' || args.op === 'explain' || args.view) && args.filmId) return req('GET', `/v1/films/${encodeURIComponent(args.filmId)}?view=${encodeURIComponent(args.view ?? (args.op === 'explain' ? 'explain' : 'film'))}`);
    return req('POST', '/v1/films', args);
  }
  if (name === 'probe') return req('POST', `/v1/films/${encodeURIComponent(args.filmId ?? '')}/probe`, args);
  if (name === 'run') return req('POST', `/v1/films/${encodeURIComponent(args.filmId ?? '')}/run`, args);
  if (name === 'inspect') {
    if (args.kind === 'ledger') return req('GET', `/v1/films/${encodeURIComponent(args.filmId ?? '')}/ledger`);
    return req('POST', `/v1/films/${encodeURIComponent(args.filmId ?? '')}/observe`, args);
  }
  if (name === 'diff') {
    if (args.op === 'compare' || (args.runA && args.runB)) return req('POST', `/v1/films/${encodeURIComponent(args.filmId ?? 'compare')}/diff`, args);
    return req('PUT', `/v1/films/${encodeURIComponent(args.filmId ?? '')}/film`, args);
  }
  if (name === 'job') return req(args.op === 'cancel' ? 'DELETE' : 'GET', `/v1/jobs/${encodeURIComponent(args.jobId ?? '')}`);
  throw invalid('已知 v4 动词', '/name', name);
}

async function dispatchInProcess(plane, name, args) {
  if (name === 'capabilities') return plane.capabilities({ view: args.view ?? 'router' });
  if (name === 'index') {
    if (args.op === 'router') return plane.capabilities({ view: 'router' });
    if (args.op === 'get' || (args.id && !args.q && !args.query)) return plane.indexGet(args.id, { sections: args.sections });
    return plane.indexSearch(args);
  }
  if (name === 'compile') {
    if (args.op === 'dryRun' && args.filmId) return plane.compileDryRun(args.filmId, args);
    if ((args.op === 'read' || args.op === 'explain' || args.view) && args.filmId) return plane.compileRead(args.filmId, { view: args.view ?? (args.op === 'explain' ? 'explain' : 'film') });
    return plane.compileOpen(args);
  }
  if (name === 'probe') return plane.probe(args.filmId, args);
  if (name === 'run') return plane.runAction(args.filmId, args);
  if (name === 'inspect') return plane.inspectFilm(args.filmId, args);
  if (name === 'diff') {
    if (args.op === 'compare' || (args.runA && args.runB)) return plane.diffFilms(args.filmId, args);
    return plane.commitFilm(args.filmId, args);
  }
  if (name === 'job') return args.op === 'cancel' ? plane.cancelJob(args.jobId) : plane.getJob(args.jobId);
  throw invalid('已知 v4 动词', '/name', name);
}

/**
 * v4 8 正交动词 MCP 服务器：
 * - tools/list 严格只暴露 8 动词（永不暴露 paint-approve / film-approval / RETIRED_ROUTES / HTTP-Only 端点）
 * - tools/call 拦截 RETIRED_ROUTES 返回 1 行迁移提示，拦截审批旧名返回 AUTH_SPEND_APPROVAL_REQUIRED (403/4)
 * - 全部参数与运行错误均输出结构化 envelope/0.1 + { isError: true }
 */
export function createV4McpServer(opts = {}) {
  const tools = buildToolDefinitions();
  const plane = opts.apiUrl ? null : (opts.controlPlane ?? createV4ControlPlane(opts));

  function errorResult(id, error) {
    const core = wrapCoreError(error, '/tools', '工具调用成功');
    let envelope = formatToolErrorEnvelope(opts.runId ?? newRunId(), core);
    if (Number.isFinite(opts.envelopeTokenLimit)) envelope = fitEnvelope(envelope, opts.envelopeTokenLimit);
    return response(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], isError: true });
  }

  async function handleMessage(message) {
    if (!plainRecord(message)) return failure(null, -32600, 'Invalid Request');
    const hasId = Object.hasOwn(message, 'id');
    const id = hasId ? message.id : null;
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) return failure(id, -32600, 'Invalid Request');
    if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') return failure(id, -32600, 'Invalid Request');
    if (!hasId) return null;

    if (message.method === 'initialize') {
      return response(id, { protocolVersion: '2024-11-05', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'beiming-v4', version: '4.0.0' } });
    }
    if (message.method === 'ping') return response(id, {});
    if (message.method === 'tools/list') return response(id, { tools });
    if (message.method !== 'tools/call') return failure(id, -32601, `Method not found: ${message.method}`);

    if (!plainRecord(message.params)) return errorResult(id, invalid('tools/call params 必须是普通对象', '/params', message.params));
    const name = message.params.name;
    const rawArgs = message.params.arguments === undefined ? {} : message.params.arguments;
    if (!plainRecord(rawArgs)) return errorResult(id, invalid('tools/call arguments 必须是普通对象', '/params/arguments', rawArgs));

    const retired = resolveRetiredRoute(name);
    if (retired?.forbiddenApproval) {
      const err = attachEnvelope(new CoreError({ code: 'AUTH_SPEND_APPROVAL_REQUIRED', path: `/tools/${name}`, message: retired.migrationHint, expected: '由人类通过 POST /v1/films/:id/approvals/:aid 签署审批' }));
      err.refusalKeep = trimRefusalKeep({ guard: 'human-only-approval-gate', capabilityId: 'unapproved-paid-cloud-aigc', offendingPath: `tools/${name}`, readings: { forbiddenTool: name }, alternatives: ['由人类通过工作台或 POST /v1/films/:id/approvals/:aid 签署'] });
      return errorResult(id, err);
    }
    if (retired?.retired) {
      const err = attachEnvelope(new CoreError({ code: 'INVALID_ARGUMENT', path: `/tools/${name}`, message: retired.migrationHint, expected: `改用 ${retired.targetVerb}`, received: name }));
      err.refusalKeep = trimRefusalKeep({ guard: 'retired-route-redirect', offendingPath: `tools/${name}`, readings: { legacyName: name, targetVerb: retired.targetVerb }, alternatives: [retired.migrationHint] });
      return errorResult(id, err);
    }
    if (!V4_TOOL_SET.has(name)) {
      return errorResult(id, invalid(`已知 v4 动词（${CONTRACT_VERB_NAMES.join(', ')}）`, '/params/name', name));
    }

    try {
      const result = opts.apiUrl
        ? await dispatchRemoteHttp(opts.apiUrl, opts.apiToken, name, rawArgs)
        : await dispatchInProcess(plane, name, rawArgs);
      return response(id, { content: [{ type: 'text', text: JSON.stringify(wireValue(result)) }] });
    } catch (error) {
      return errorResult(id, error);
    }
  }

  return Object.freeze({ handleMessage, tools, controlPlane: plane });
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
      try { message = JSON.parse(text); } catch (error) { send(failure(null, -32700, 'Parse error', error.message)); return; }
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
  if (buffer) for (const text of buffer.split('\n')) await line(text.replace(/\r$/, ''));
  await chain;
}
