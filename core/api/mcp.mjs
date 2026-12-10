// 北冥引擎 · 零依赖 stdio JSON-RPC 2.0 MCP。
// 保留既有 5 动词兼容入口 createMcpServer，并新增单源 8 正交动词 v4 控制面入口 createV4McpServer。
// SPDX-License-Identifier: MIT
import { StringDecoder } from 'node:string_decoder';
import { compile, preview, render, inspect, diff } from './verbs.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { attachEnvelope, fitEnvelope, formatToolErrorEnvelope, invalid, newRunId, trimRefusalKeep, wrapCoreError } from './errors-helper.mjs';
import { CONTRACT_VERB_NAMES, buildToolDefinitions, resolveRetiredRoute } from './contract.mjs';
import { createV4ControlPlane } from './server.mjs';
import { isAutomatedActor, normalizePrincipal } from './server-helpers.mjs';
import { resolveSandboxPath, sanitizeTransportCall, wireValue } from './transport.mjs';

const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const json = { description: 'JSON 对象或受控沙箱内路径' };
const spec = { type: 'object', description: 'FilmIR v1 或已编译 plan' };
// EXP-PR47-R2-P2-2：transport 放行、verbs 消费（audioPlan.mode=script 必须传入）的 PCM 覆盖字段，必须在 tools/list 同步声明。
const audio = { type: 'object', description: '可选 PCM 音频覆盖：等长 left/right 采样数组与 sampleRate，对应 render 的 audio 选项' };
const TOOLS = Object.freeze([
  { name: 'compile', description: '校验 FilmIR，展开确定性计划并返回内容哈希锁', inputSchema: schema({ spec, plan: spec }) },
  { name: 'preview', description: '通过本地作业执行器抽帧，返回帧摘要、空间框与曝光元数据', inputSchema: schema({ spec, plan: spec, frames: { type: 'integer', minimum: 1 }, scale: { type: 'number', exclusiveMinimum: 0, maximum: 1 }, includePixels: { type: 'boolean' } }) },
  { name: 'render', description: '零中间帧落盘渲染，并自动返回 inspect 报告', inputSchema: schema({ spec, plan: spec, delivery: { type: 'object' }, audio, out: { type: 'string' }, includePixels: { type: 'boolean' } }) },
  { name: 'inspect', description: '检查内存运行结果或沙箱内 MP4/WAV 文件的规格、响度、黑帧与哈希', inputSchema: schema({ target: json, spec, plan: spec, checks: { type: 'array', items: { type: 'string', enum: ['specs', 'audio', 'video', 'beats'] } } }) },
  { name: 'diff', description: '比较两次运行的参数、逐帧 PSNR/SSIM 与音频波形', inputSchema: schema({ runA: json, runB: json, a: json, b: json }) },
]);

const VERBS = { compile, preview, render, inspect, diff };
const V4_TOOL_SET = new Set(CONTRACT_VERB_NAMES);
const FILM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REMOTE_TIMEOUT_MS = 30_000;
// EXP-PR117-P2-4：run 长轮询的服务端等待上限（同源 contract.mjs run.wait 的 maximum: 120 秒）。
const REMOTE_LONG_POLL_MAX_WAIT_S = 120;

/** 远程单请求超时：基线 30s；携带 wait 的 run 长轮询按声明等待时限等量放宽，绝不放宽其余请求。 */
function remoteTimeoutMsFor(name, args, baseTimeoutMs) {
  const waitSec = name === 'run' ? Math.min(REMOTE_LONG_POLL_MAX_WAIT_S, Math.max(0, Number(args?.wait) || 0)) : 0;
  return baseTimeoutMs + waitSec * 1000;
}

function resolveRemoteTimeoutMs(opts) {
  return Number.isFinite(opts.remoteTimeoutMs) && opts.remoteTimeoutMs > 0 ? opts.remoteTimeoutMs : REMOTE_TIMEOUT_MS;
}
// MCP stdio 没有 HTTP 鉴权层：直连控制面时恒以自动化主体透传（policyHook 与事件审计可见，recordApproval 必拒）。
// 显式传入的 principal 不是自动化身份即 Fail-Closed，工具调用绝不能冒充人类或换取 _server 特权位。
export const DEFAULT_MCP_PRINCIPAL = Object.freeze({ id: 'mcp-agent', actor: 'agent' });

function response(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function failure(id, code, message, data) {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function toolErrorEnvelope(opts, error, at) {
  let envelope = formatToolErrorEnvelope(opts.runId ?? newRunId(), wrapCoreError(error, at, '工具调用成功'));
  if (Number.isFinite(opts.envelopeTokenLimit)) envelope = fitEnvelope(envelope, opts.envelopeTokenLimit);
  return envelope;
}

function toolErrorResult(id, envelope) {
  return response(id, { content: [{ type: 'text', text: JSON.stringify(envelope) }], isError: true });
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

    if (!plainRecord(message.params)) return failure(id, -32602, 'Invalid params', toolErrorEnvelope(opts, invalid('tools/call params 必须是普通对象', '/params', message.params), '/params'));
    const name = message.params.name;
    if (!TOOLS.some((tool) => tool.name === name)) return failure(id, -32602, `Unknown tool: ${String(name)}`, toolErrorEnvelope(opts, invalid(`已知工具（${TOOLS.map((t) => t.name).join(', ')}）`, '/params/name', name), '/params/name'));
    const rawArgs = message.params.arguments === undefined ? {} : message.params.arguments;
    try {
      const { result, includePixels } = await call(name, rawArgs);
      const encoded = wireValue(result, { stripPixels: !includePixels, compactBase64: includePixels });
      return response(id, { content: [{ type: 'text', text: JSON.stringify(encoded) }] });
    } catch (error) {
      return toolErrorResult(id, toolErrorEnvelope(opts, error, `/tools/${name}`));
    }
  }

  return Object.freeze({ handleMessage, tools: TOOLS, call: async (name, args) => (await call(name, args)).result });
}

function mcpPrincipal(opts) {
  const principal = Object.hasOwn(opts, 'principal') ? normalizePrincipal(opts.principal) : DEFAULT_MCP_PRINCIPAL;
  return principal && isAutomatedActor(principal.actor) ? principal : null;
}

function principalRefusal() {
  const err = attachEnvelope(new CoreError({ code: 'AUTH_SCOPE_DENIED', path: '/principal', expected: '自动化身份 principal（{ id: 非空安全字符串, actor: 自动化标识 }）' }));
  err.code = 'AUTH_PRINCIPAL_INVALID';
  err.httpStatus = 403;
  err.exitCode = 4;
  err.legacyCode = 'auth.principal-invalid';
  return err;
}

// 影片 ID 在进入 URL 或控制面前先收口：杜绝 `..` / 分隔符经路径拼接或 URL 归一化越出 /v1/films/:id。
function filmIdArg(args) {
  if (args.filmId === undefined) return undefined;
  if (typeof args.filmId !== 'string' || !FILM_ID_RE.test(args.filmId)) throw invalid('合法影片 ID（/^[A-Za-z0-9_-]{1,64}$/）', '/arguments/filmId', args.filmId);
  return args.filmId;
}

// 只读 compile（read / explain / dryRun / view 读取）必须有合法非空 filmId：缺失即 INVALID_ARGUMENT，
// 绝不穿透到 compileOpen / POST /v1/films 静默新建影片工作区。
function readFilmIdArg(name, args) {
  const filmId = filmIdArg(args);
  if (name === 'compile' && (args.op === 'read' || args.op === 'explain' || args.op === 'dryRun' || args.view !== undefined) && filmId === undefined) {
    throw invalid('合法影片 ID（/^[A-Za-z0-9_-]{1,64}$/）', '/arguments/filmId', args.filmId ?? null);
  }
  return filmId;
}

async function dispatchRemoteHttp(apiUrl, apiToken, baseTimeoutMs, name, args, principal) {
  const base = apiUrl.replace(/\/+$/, '');
  const timeoutMs = remoteTimeoutMsFor(name, args, baseTimeoutMs);
  // principal propagation：actor 经 x-beiming-actor 头透传，服务端 authHook 可据此定 principal，recordApproval 见自动化身份一律拒签。
  const headers = { 'content-type': 'application/json', 'x-beiming-actor': principal.actor, ...(apiToken ? { authorization: `Bearer ${apiToken}` } : {}) };
  const req = async (method, urlPath, body) => {
    const res = await fetch(`${base}${urlPath}`, { method, headers, signal: AbortSignal.timeout(timeoutMs), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const data = await res.json();
    if (!res.ok) {
      const errObj = data?.errors?.[0] ?? data?.error ?? {};
      const code = errObj.code ?? 'INTERNAL_BUG';
      const err = attachEnvelope(new CoreError({ code, path: errObj.path ?? urlPath, message: errObj.message ?? `HTTP ${res.status}` }));
      // 原样保留远程错误契约：code / legacyCode / exitCode / httpStatus / refusalKeep 与直连控制面路径严格一致，
      // 否则 NOT_FOUND、CONFLICT_FILM_EXISTS 等未登记 canonical 表的码会被抹平成 INTERNAL_BUG。
      err.code = code;
      err.legacyCode = errObj.legacyCode ?? err.legacyCode;
      err.httpStatus = res.status;
      if (Number.isInteger(data?.exitCode)) err.exitCode = data.exitCode;
      if (data?.data?.refusalKeep) err.refusalKeep = data.data.refusalKeep;
      throw err;
    }
    return data;
  };
  const filmId = readFilmIdArg(name, args);
  const enc = encodeURIComponent;
  if (name === 'capabilities') return req('GET', `/v1/capabilities?view=${enc(args.view ?? 'router')}`);
  if (name === 'index') {
    if (args.op === 'router') return req('GET', '/v1/capabilities?view=router');
    if (args.op === 'get' || (args.id && !args.q && !args.query)) {
      const qs = Array.isArray(args.sections) ? `?sections=${enc(args.sections.join(','))}` : '';
      return req('GET', `/v1/index/item/${enc(args.id ?? '')}${qs}`);
    }
    return req('POST', '/v1/index/search', args);
  }
  if (name === 'compile') {
    if (args.op === 'dryRun' && filmId) return req('PUT', `/v1/films/${enc(filmId)}/film?dryRun=true`, args);
    if ((args.op === 'read' || args.op === 'explain' || args.view) && filmId) return req('GET', `/v1/films/${enc(filmId)}?view=${enc(args.view ?? (args.op === 'explain' ? 'explain' : 'film'))}`);
    return req('POST', '/v1/films', args);
  }
  if (name === 'probe') return req('POST', `/v1/films/${enc(filmId ?? '')}/probe`, args);
  if (name === 'run') return req('POST', `/v1/films/${enc(filmId ?? '')}/run`, args);
  if (name === 'inspect') {
    // EXP-PR117-P2-1：远程只有影片级 /observe 与 /ledger 路由，尚无目标级路由；缺合法 filmId 时在客户端 Fail-Closed，
    // 绝不拼出 /v1/films//observe 这种空 ID 的畸形 URL 发往服务端。
    if (filmId === undefined) throw invalid('合法影片 ID（/^[A-Za-z0-9_-]{1,64}$/）；远程 inspect 必须提供 filmId', '/arguments/filmId', args.filmId ?? null);
    if (args.kind === 'ledger') return req('GET', `/v1/films/${enc(filmId)}/ledger`);
    return req('POST', `/v1/films/${enc(filmId)}/observe`, args);
  }
  if (name === 'diff') {
    if (args.op === 'compare' || (args.runA && args.runB)) return req('POST', `/v1/films/${enc(filmId ?? 'compare')}/diff`, args);
    return req('PUT', `/v1/films/${enc(filmId ?? '')}/film`, { ...args, actor: principal.actor });
  }
  if (name === 'job') return req(args.op === 'cancel' ? 'DELETE' : 'GET', `/v1/jobs/${enc(args.jobId ?? '')}`);
  throw invalid('已知 v4 动词', '/name', name);
}

async function dispatchInProcess(plane, name, args, principal, opts) {
  const filmId = readFilmIdArg(name, args);
  if (name === 'capabilities') return plane.capabilities({ view: args.view ?? 'router' });
  if (name === 'index') {
    if (args.op === 'router') return plane.capabilities({ view: 'router' });
    if (args.op === 'get' || (args.id && !args.q && !args.query)) return plane.indexGet(args.id, { sections: args.sections });
    return plane.indexSearch(args);
  }
  if (name === 'compile') {
    if (args.op === 'dryRun' && filmId) return plane.compileDryRun(filmId, args);
    if ((args.op === 'read' || args.op === 'explain' || args.view) && filmId) return plane.compileRead(filmId, { view: args.view ?? (args.op === 'explain' ? 'explain' : 'film') });
    return plane.compileOpen(args, principal);
  }
  if (name === 'probe') return plane.probe(filmId, args);
  if (name === 'run') return plane.runAction(filmId, args, principal);
  if (name === 'inspect' && !filmId && typeof args.target === 'string') {
    const safeTarget = await resolveSandboxPath(opts.sandboxRoot ?? opts.allowedDir ?? null, args.target, { mode: 'read', at: '/target' });
    return plane.inspectFilm(filmId, { ...args, target: safeTarget }, { principal });
  }
  if (name === 'inspect') return plane.inspectFilm(filmId, args);
  if (name === 'diff') {
    if (args.op === 'compare' || (args.runA && args.runB)) return plane.diffFilms(filmId, args);
    // 事件审计的 actor 取自已校验 principal，不信任工具参数自报，agent 无法把提交伪装成人类。
    return plane.commitFilm(filmId, { ...args, actor: principal.actor }, principal);
  }
  if (name === 'job') return args.op === 'cancel' ? plane.cancelJob(args.jobId) : plane.getJob(args.jobId);
  throw invalid('已知 v4 动词', '/name', name);
}

/**
 * v4 8 正交动词 MCP 服务器：
 * - tools/list 严格只暴露 8 动词（永不暴露 paint-approve / film-approval / RETIRED_ROUTES / HTTP-Only 端点）
 * - tools/call 拦截 RETIRED_ROUTES 返回 1 行迁移提示，拦截审批旧名返回 AUTH_SPEND_APPROVAL_REQUIRED (403/4)
 * - 审批签署（recordApproval）不在任何工具可达路径上；principal 恒为自动化身份，policyHook 全程可见
 * - 全部参数与运行错误均输出结构化 envelope/0.1 + { isError: true }
 */
export function createV4McpServer(opts = {}) {
  const tools = buildToolDefinitions();
  const principal = mcpPrincipal(opts);
  const remote = opts.apiUrl ? { apiUrl: opts.apiUrl, apiToken: opts.apiToken, timeoutMs: resolveRemoteTimeoutMs(opts) } : null;
  const plane = remote ? null : (opts.controlPlane ?? createV4ControlPlane(opts));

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

    if (!plainRecord(message.params)) return toolErrorResult(id, toolErrorEnvelope(opts, invalid('tools/call params 必须是普通对象', '/params', message.params), '/params'));
    const name = message.params.name;
    const rawArgs = message.params.arguments === undefined ? {} : message.params.arguments;
    if (!plainRecord(rawArgs)) return toolErrorResult(id, toolErrorEnvelope(opts, invalid('tools/call arguments 必须是普通对象', '/params/arguments', rawArgs), '/params/arguments'));

    const retired = resolveRetiredRoute(name);
    if (retired?.forbiddenApproval) {
      const err = attachEnvelope(new CoreError({ code: 'AUTH_SPEND_APPROVAL_REQUIRED', path: `/tools/${name}`, message: retired.migrationHint, expected: '由人类通过 POST /v1/films/:id/approvals/:aid 签署审批' }));
      err.refusalKeep = trimRefusalKeep({ guard: 'human-only-approval-gate', capabilityId: 'unapproved-paid-cloud-aigc', offendingPath: `tools/${name}`, readings: { forbiddenTool: name }, alternatives: ['由人类通过工作台或 POST /v1/films/:id/approvals/:aid 签署'] });
      return toolErrorResult(id, toolErrorEnvelope(opts, err, `/tools/${name}`));
    }
    if (retired?.retired) {
      const err = attachEnvelope(new CoreError({ code: 'INVALID_ARGUMENT', path: `/tools/${name}`, message: retired.migrationHint, expected: `改用 ${retired.targetVerb}`, received: name }));
      err.refusalKeep = trimRefusalKeep({ guard: 'retired-route-redirect', offendingPath: `tools/${name}`, readings: { legacyName: name, targetVerb: retired.targetVerb }, alternatives: [retired.migrationHint] });
      return toolErrorResult(id, toolErrorEnvelope(opts, err, `/tools/${name}`));
    }
    if (!V4_TOOL_SET.has(name)) {
      return toolErrorResult(id, toolErrorEnvelope(opts, invalid(`已知 v4 动词（${CONTRACT_VERB_NAMES.join(', ')}）`, '/params/name', name), '/params/name'));
    }

    try {
      if (!principal) throw principalRefusal();
      return response(id, { content: [{ type: 'text', text: JSON.stringify(wireValue(remote ? await dispatchRemoteHttp(remote.apiUrl, remote.apiToken, remote.timeoutMs, name, rawArgs, principal) : await dispatchInProcess(plane, name, rawArgs, principal, opts))) }] });
    } catch (error) {
      return toolErrorResult(id, toolErrorEnvelope(opts, error, `/tools/${name}`));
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
