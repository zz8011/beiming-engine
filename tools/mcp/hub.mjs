// 北冥仓库 · 统一 MCP 命令中枢（标准输入输出逐行 JSON-RPC 2.0）。
// 聚合：beiming_capabilities（只读能力自查）、film_*（5 个制片/绘制/任务工具，严格排除 paint-approve）、
// forma_*（4 个 Rust/WASM 3D 建模工具）及可选 beiming_api_*（23 个契约制片动词，通过子进程桥接，零静态依赖 beiming/）。
// 用法：node tools/mcp/hub.mjs [--include-api] [--only <分组>]（不设 npm 脚本，避免 npm 横幅污染 stdio JSON-RPC）。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ROOT } from '../film/lib/repo.mjs';
import { CliError, defineCommand, isMain, runCli } from '../lib/cli.mjs';
import { handleMessage as handleFilmMessage, listTools as listFilmTools } from './server.mjs';
import { createStdioMcpProxy } from './lib/stdio-proxy.mjs';

export const ALL_GROUPS = Object.freeze(['capabilities', 'film', 'forma', 'api']);
export const DEFAULT_GROUPS = Object.freeze(['capabilities', 'film', 'forma']);

const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_API_URL = 'http://127.0.0.1:8080';
const FORBIDDEN_APPROVE_TOOLS = new Set(['film_paint_approve', 'paint_approve', 'paint-approve']);

const CAPABILITIES_TOOL = Object.freeze({
  name: 'beiming_capabilities',
  description: '只读探测北冥仓库与当前机器的能力边界、可用路线、前置条件与 MCP 入口（默认即时离线，不发网络请求）',
  inputSchema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    properties: {
      probeLoopback: {
        type: 'boolean',
        description: '可选：探测本机回环 ComfyUI 与 beiming-api 连通性（默认 false）',
      },
    },
    additionalProperties: false,
  },
});

const failure = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const textResult = (payload, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
  isError,
});

function readRepoVersion(repoRoot) {
  try {
    return JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function normalizePrefixedName(prefix, rawName) {
  const clean = String(rawName).replaceAll('-', '_');
  return clean.startsWith(prefix) ? clean : `${prefix}${clean}`;
}

export function parseGroups({ only = null, includeApi = false, env = process.env } = {}) {
  if (only !== null && only !== undefined && String(only).trim() !== '') {
    const items = String(only).split(',').map(s => s.trim()).filter(Boolean);
    if (!items.length) throw new CliError('usage.bad-argument', '--only 不能为空', { hint: `可选分组：${ALL_GROUPS.join(',')}` });
    const bad = items.filter(g => !ALL_GROUPS.includes(g));
    if (bad.length) throw new CliError('usage.bad-argument', `未知的工具组：${bad.join('、')}`, { hint: `可选分组：${ALL_GROUPS.join(',')}` });
    return [...new Set(items)];
  }
  const hasApiToken = typeof env?.BEIMING_API_TOKEN === 'string' && env.BEIMING_API_TOKEN.trim().length > 0;
  return includeApi || hasApiToken ? [...ALL_GROUPS] : [...DEFAULT_GROUPS];
}

function sanitizeUrlForDisplay(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return DEFAULT_API_URL;
  }
}

function apiNotConfiguredResult(apiUrl) {
  const safeUrl = sanitizeUrlForDisplay(apiUrl);
  return textResult({
    ok: false,
    error: {
      code: 'env.api-not-configured',
      message: 'beiming-api 尚未配置账户令牌（BEIMING_API_TOKEN），无法调用契约制片接口',
      hint: `先运行 node beiming/api/cli.mjs issue-token --data-dir out/.beiming-api 与 node beiming/api/cli.mjs serve --data-dir out/.beiming-api，再设置 BEIMING_API_TOKEN（默认地址 ${safeUrl}，可用 BEIMING_API_URL 覆盖）`,
    },
  }, true);
}

function paintApproveForbiddenResult() {
  return textResult({
    ok: false,
    error: {
      code: 'auth.human-approval-required',
      message: 'paint-approve 不允许通过 MCP 调用：批准花钱只能来自人类原话',
      hint: '请由人类在终端执行 npm run film -- paint-approve <作品目录> <计划号> --quote "<原话>" --source "<出处>" --reviewer "<审阅人>"',
    },
  }, true);
}

// 能力自查模块 tools/capabilities.mjs 随独立切片合入；文件未到位时 fail-closed：tools/list 不列出调用必败的工具。
const CAPABILITIES_MODULE = new URL('../capabilities.mjs', import.meta.url);
const hasCapabilitiesModule = () => existsSync(CAPABILITIES_MODULE);

async function defaultCollectCapabilities(opts) {
  if (!hasCapabilitiesModule()) throw new Error('未找到能力自查模块 tools/capabilities.mjs（随独立切片合入），beiming_capabilities 暂不可用');
  const mod = await import(CAPABILITIES_MODULE);
  return mod.collectCapabilities(opts);
}

/**
 * 创建一个统一 MCP 会话。
 * 可注入 collectCapabilities、proxyFactory、env、repoRoot、root，便于离线单元测试与集成测试。
 */
export function createHubSession({
  root = process.cwd(),
  repoRoot = ROOT,
  env = process.env,
  groups = null,
  includeApi = false,
  only = null,
  collectCapabilities = defaultCollectCapabilities,
  proxyFactory = createStdioMcpProxy,
} = {}) {
  const enabledGroups = groups ? [...groups] : parseGroups({ only, includeApi, env });
  const version = readRepoVersion(repoRoot);
  const apiUrl = (typeof env?.BEIMING_API_URL === 'string' && env.BEIMING_API_URL.trim()) || DEFAULT_API_URL;
  const apiToken = (typeof env?.BEIMING_API_TOKEN === 'string' && env.BEIMING_API_TOKEN.trim()) || '';

  const formaScript = path.join(repoRoot, 'packages', 'forma', 'bin', 'beiming-forma-mcp.mjs');
  const apiCliScript = path.join(repoRoot, 'beiming', 'api', 'cli.mjs');

  let formaProxy = null;
  let apiProxy = null;
  let cachedFormaTools = null;
  let cachedApiTools = null;
  let formaToolsPromise = null;
  let apiToolsPromise = null;
  let formaNameMap = new Map();
  let apiNameMap = new Map();
  let inFlightClose = null;

  function getFormaProxy() {
    if (!formaProxy) {
      if (!existsSync(formaScript)) throw new Error(`未找到 Forma MCP 入口：${formaScript}`);
      formaProxy = proxyFactory({
        name: 'forma-mcp',
        command: process.execPath,
        args: [formaScript],
        cwd: root,
        env,
      });
    }
    return formaProxy;
  }

  function getApiProxy() {
    if (!apiProxy) {
      if (!existsSync(apiCliScript)) throw new Error(`未找到 beiming-api CLI 入口：${apiCliScript}`);
      // 不通过 --token / --url 命令行参数传凭据（避免 ps / /proc/<pid>/cmdline 暴露）；子进程从继承的 env 读取 BEIMING_API_URL / BEIMING_API_TOKEN。
      apiProxy = proxyFactory({
        name: 'beiming-api',
        command: process.execPath,
        args: [apiCliScript, 'mcp'],
        cwd: root,
        env,
      });
    }
    return apiProxy;
  }

  async function loadFormaTools() {
    if (cachedFormaTools) return cachedFormaTools;
    if (!formaToolsPromise) {
      formaToolsPromise = (async () => {
        const raw = await getFormaProxy().listTools();
        const nextMap = new Map();
        const mapped = raw.map(tool => {
          const exposed = normalizePrefixedName('forma_', tool.name);
          nextMap.set(exposed, tool.name);
          return { ...tool, name: exposed };
        });
        formaNameMap = nextMap;
        cachedFormaTools = mapped;
        return mapped;
      })().catch(err => {
        formaToolsPromise = null;
        throw err;
      });
    }
    return formaToolsPromise;
  }

  async function loadApiTools() {
    if (cachedApiTools) return cachedApiTools;
    if (!apiToolsPromise) {
      apiToolsPromise = (async () => {
        const raw = await getApiProxy().listTools();
        const nextMap = new Map();
        const mapped = raw.map(tool => {
          const exposed = normalizePrefixedName('beiming_api_', tool.name);
          nextMap.set(exposed, tool.name);
          return { ...tool, name: exposed };
        });
        apiNameMap = nextMap;
        cachedApiTools = mapped;
        return mapped;
      })().catch(err => {
        apiToolsPromise = null;
        throw err;
      });
    }
    return apiToolsPromise;
  }

  async function listTools() {
    const out = [];
    const seen = new Set();
    const pushUnique = tool => {
      if (FORBIDDEN_APPROVE_TOOLS.has(tool.name)) return;
      if (seen.has(tool.name)) throw new Error(`MCP 工具名冲突：${tool.name}`);
      seen.add(tool.name);
      out.push(tool);
    };

    // 注入了 collectCapabilities 时视为可用；默认收集器要求能力自查模块文件已到位。
    if (enabledGroups.includes('capabilities') && (collectCapabilities !== defaultCollectCapabilities || hasCapabilitiesModule())) pushUnique(CAPABILITIES_TOOL);
    if (enabledGroups.includes('film')) {
      for (const tool of listFilmTools()) pushUnique(tool);
    }
    if (enabledGroups.includes('forma')) {
      for (const tool of await loadFormaTools()) pushUnique(tool);
    }
    if (enabledGroups.includes('api')) {
      for (const tool of await loadApiTools()) pushUnique(tool);
    }
    return out;
  }

  async function callCapabilitiesTool(args) {
    if (!isObject(args)) throw Object.assign(new Error('arguments 必须是对象'), { rpcCode: -32602 });
    for (const key of Object.keys(args)) {
      if (key !== 'probeLoopback') throw Object.assign(new Error(`未知参数：${key}`), { rpcCode: -32602 });
    }
    if (args.probeLoopback !== undefined && typeof args.probeLoopback !== 'boolean') {
      throw Object.assign(new Error('probeLoopback 必须是布尔值'), { rpcCode: -32602 });
    }
    const report = await collectCapabilities({
      root: repoRoot,
      probeLoopback: Boolean(args.probeLoopback),
      env,
    });
    return textResult(report, false);
  }

  async function callTool(name, rawArgs) {
    const args = rawArgs === undefined ? {} : rawArgs;
    if (!isObject(args)) return { rpcError: { code: -32602, message: 'arguments 必须是对象' } };
    if (FORBIDDEN_APPROVE_TOOLS.has(name)) return { result: paintApproveForbiddenResult() };

    if (name === CAPABILITIES_TOOL.name && enabledGroups.includes('capabilities')) {
      try { return { result: await callCapabilitiesTool(args) }; }
      catch (err) {
        if (err.rpcCode) return { rpcError: { code: err.rpcCode, message: err.message } };
        return { result: textResult({ ok: false, error: { code: 'failure.capabilities', message: err.message } }, true) };
      }
    }

    if (enabledGroups.includes('film') && listFilmTools().some(t => t.name === name)) {
      const res = await handleFilmMessage({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      }, { root });
      if (res?.error) return { rpcError: res.error };
      return { result: res.result };
    }

    if (name.startsWith('forma_') && enabledGroups.includes('forma')) {
      await loadFormaTools();
      const upstream = formaNameMap.get(name);
      if (!upstream) return { rpcError: { code: -32602, message: `未知工具名称：${name}` } };
      try { return { result: await getFormaProxy().callTool(upstream, args) }; }
      catch (err) {
        if (err.rpcCode) return { rpcError: { code: err.rpcCode, message: err.message } };
        return { result: textResult({ ok: false, error: { code: 'failure.forma-mcp', message: err.message } }, true) };
      }
    }

    if (name.startsWith('beiming_api_')) {
      if (!enabledGroups.includes('api')) {
        if (!apiToken) return { result: apiNotConfiguredResult(apiUrl) };
        return { rpcError: { code: -32602, message: `工具组 api 未启用：${name}` } };
      }
      if (!apiToken) return { result: apiNotConfiguredResult(apiUrl) };
      await loadApiTools();
      const upstream = apiNameMap.get(name);
      if (!upstream) return { rpcError: { code: -32602, message: `未知工具名称：${name}` } };
      try { return { result: await getApiProxy().callTool(upstream, args) }; }
      catch (err) {
        if (err.rpcCode) return { rpcError: { code: err.rpcCode, message: err.message } };
        return { result: textResult({ ok: false, error: { code: 'failure.beiming-api', message: err.message } }, true) };
      }
    }

    return { rpcError: { code: -32602, message: `未知工具名称：${name}` } };
  }

  async function handleMessage(msg) {
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
        (msg.id != null && !['string', 'number'].includes(typeof msg.id))) {
      return failure(null, -32600, '无效的 JSON-RPC 请求');
    }
    if (!Object.hasOwn(msg, 'id') || msg.method === 'notifications/initialized') return null;
    const { id, method, params = {} } = msg;
    if (!isObject(params)) return failure(id, -32602, '参数必须是对象');

    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'beiming', version },
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list': {
        try {
          return { jsonrpc: '2.0', id, result: { tools: await listTools() } };
        } catch (err) {
          return failure(id, -32603, err.message);
        }
      }
      case 'tools/call': {
        if (typeof params.name !== 'string' || !params.name) {
          return failure(id, -32602, '缺少有效的工具名称');
        }
        const { result, rpcError } = await callTool(params.name, params.arguments);
        if (rpcError) return failure(id, rpcError.code, rpcError.message);
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return failure(id, -32601, `未知方法：${method}`);
    }
  }

  async function close() {
    const tasks = [];
    if (inFlightClose) tasks.push(inFlightClose);
    if (formaProxy) tasks.push(formaProxy.close());
    if (apiProxy) tasks.push(apiProxy.close());
    formaProxy = null;
    apiProxy = null;
    cachedFormaTools = null;
    cachedApiTools = null;
    formaToolsPromise = null;
    apiToolsPromise = null;
    formaNameMap = new Map();
    apiNameMap = new Map();
    const run = Promise.allSettled(tasks).then(() => {
      if (inFlightClose === run) inFlightClose = null;
    });
    inFlightClose = run;
    await run;
  }

  return { enabledGroups, listTools, handleMessage, close };
}

export const hubCommand = defineCommand({
  name: 'beiming-mcp-hub',
  summary: '北冥统一 MCP 命令中枢：经标准输入输出聚合能力自查、制片任务/绘制、3D 建模与可选契约制片接口',
  usage: ['node tools/mcp/hub.mjs [--include-api] [--only <分组>]'],
  options: {
    'include-api': { type: 'boolean', describe: '即使未设 BEIMING_API_TOKEN 也在 tools/list 暴露 beiming_api_* 工具（未配置时调用返回启动指引）' },
    only: { type: 'string', arg: '<分组>', describe: '仅启用逗号分隔的工具组：capabilities,film,forma,api' },
  },
  exitCodes: {
    0: '输入流结束并完成全部子进程清理',
    2: '选项或工具组名不合法',
    130: '收到 SIGINT，已清理子进程并退出',
    143: '收到 SIGTERM，已清理子进程并退出',
  },
  examples: [
    'node tools/mcp/hub.mjs                              # 默认聚合 capabilities + film + forma（配置 BEIMING_API_TOKEN 时自动含 api）',
    'node tools/mcp/hub.mjs --only capabilities,film     # 仅启用轻量能力自查与制片工具组',
    'node tools/mcp/hub.mjs --include-api                # 显式列出全部 33 个工具（含 beiming_api_*）',
  ],
  async run(ctx) {
    const groups = parseGroups({ only: ctx.opts.only, includeApi: Boolean(ctx.opts['include-api']), env: ctx.env });
    const hub = createHubSession({ root: process.cwd(), repoRoot: ROOT, env: ctx.env, groups });
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    ctx.onCleanup(async () => {
      rl.close();
      await hub.close();
    });

    const pending = new Set();
    const send = response => {
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    };

    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          send(failure(null, -32700, err.message));
          continue;
        }
        const task = hub.handleMessage(parsed)
          .then(send, err => send(failure(parsed?.id ?? null, -32603, err.message)))
          .finally(() => pending.delete(task));
        pending.add(task);
      }
      await Promise.allSettled(pending);
    } finally {
      rl.close();
      await hub.close();
    }
  },
});

if (isMain(import.meta.url)) await runCli(hubCommand);
