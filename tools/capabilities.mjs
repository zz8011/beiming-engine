#!/usr/bin/env node
// 北冥仓库 · 能力与边界自查（只读、零外部依赖、默认离线秒出结果）：
// 给人类与 agent 一张诚实的「能做什么 / 不能做什么 / 本机当前可用什么 / 入口命令」清单。
// 不 import beiming/（严格遵守 beiming/kernel/guard.mjs 的 no-reverse-import 边界），
// 也不在模块顶层同步读取 beiming/ 或 packages/（兼容 tests/cli/contract.test.mjs 的沙盒目录结构）。
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as C from './env/lib/checks.mjs';
import { defineCommand, isMain, runCli, usageError } from './lib/cli.mjs';
import { readRegistry } from './lib/routes.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DOMAINS = Object.freeze(['render', 'geometry3d', 'paint-dcc', 'audio', 'control-qa']);

const DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
const DEFAULT_API_URL = 'http://127.0.0.1:8080';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOOPBACK_TIMEOUT_MS = 800;

const CANNOT_DO = Object.freeze([
  {
    id: 'no-cloud-hosting',
    boundary: '仅在本地工作站或自建 CI 离线运行，不提供云端托管渲染、云端队列或云端存储服务',
  },
  {
    id: 'no-interactive-60fps-gui',
    boundary: '不是 60fps 桌面拖拽剪辑器或交互式 3D 雕塑软件（npm run serve 仅作本机调片预览）',
  },
  {
    id: 'no-agent-self-approve',
    boundary: 'D08 三道创作闸门与 film paint-approve 花钱审批必须记录人类原话，所有 MCP 入口均刻意排除',
  },
  {
    id: 'no-internal-archive-reuse',
    boundary: 'cases/ 中 rights.clearance=internal 的归档与客户素材严禁复用到新作品或对外物料',
  },
  {
    id: 'dual-system-isolation',
    boundary: 'engine/+tools/ 与 beiming/ 并行维护并由 beiming/kernel/guard.mjs 禁止跨边界 JS import；beiming/sources/core 当前面向草稿与基准包',
  },
]);

function tryReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function countFiles(dirPath, predicate) {
  if (!dirExists(dirPath)) return 0;
  let total = 0;
  const stack = [dirPath];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== '__pycache__') {
          stack.push(full);
        }
      } else if (entry.isFile() && predicate(entry.name, full)) {
        total += 1;
      }
    }
  }
  return total;
}

function extractVersion(text) {
  const m = /\b(\d+\.\d+(?:\.\d+)?)\b/.exec(String(text || ''));
  return m ? m[1] : null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 校验并规范化本机回环地址：仅放行 http:// 下的 127.0.0.1 / localhost / [::1]，
 * 拒绝任何外网或局域网地址，且不保留 URL 中的用户名或密码。
 */
export function parseLoopbackUrl(raw, fallbackUrl) {
  const candidate = isNonEmptyString(raw) ? raw.trim() : fallbackUrl;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'invalid-url', endpoint: null };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, reason: 'unsupported-protocol', endpoint: null };
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { ok: false, reason: 'non-loopback', endpoint: null };
  }
  const bareHost = host.replace(/^\[|\]$/g, '');
  const safeHost = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  const port = parsed.port ? `:${parsed.port}` : '';
  const origin = `http://${safeHost}${port}`;
  return {
    ok: true,
    reason: null,
    origin,
    hostname: bareHost,
    port: parsed.port ? Number(parsed.port) : 80,
    basePath: parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, ''),
  };
}

function defaultHttpProbe(parsed, pathname, timeoutMs) {
  return new Promise(resolve => {
    // 探测专用连接池（一次一个，用完即销毁）。回环探测绝不许被转发给代理，三道保险：不用全局 agent（Node 22.21+ / 24+
    // 在 NODE_USE_ENV_PROXY=1 时只给全局 agent 配 HTTP_PROXY）、proxyEnv 给空环境、createConnection 钉死直连 parseLoopbackUrl 的目标
    const agent = new http.Agent({ keepAlive: false, proxyEnv: {} });
    agent.createConnection = () => net.connect({ host: parsed.hostname, port: parsed.port });
    let req = null;
    let timer = null;
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
      // 只取状态码：拿到响应头或协议切换就立刻拆连接，流式 / SSE 响应体不许占住 socket 与事件循环
      req?.destroy();
      agent.destroy();
    };
    req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.basePath}${pathname}`,
        method: 'GET',
        agent,
        headers: { accept: 'application/json' },
      },
      res => finish({ reachable: true, statusCode: res.statusCode ?? null, error: null }),
    );
    // 总时限：DNS、连接、响应头到响应体全阶段共用一份（socket 空闲超时挡不住每隔一阵来一块数据的流）
    timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })), timeoutMs);
    // 101 Switching Protocols 不走 response 回调：不接 upgrade 的话 Promise 永远 settle 不了
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      finish({ reachable: true, statusCode: res.statusCode ?? null, error: null });
    });
    req.on('error', err => {
      finish({ reachable: false, statusCode: null, error: err?.code || err?.message || 'connect-failed' });
    });
    // 兜底：连接没了却既没有响应头，也没有 upgrade / error，同样不能悬空
    req.on('close', () => finish({ reachable: false, statusCode: null, error: 'closed' }));
    req.end();
  });
}

export async function probeLoopbackEndpoint(rawUrl, { defaultUrl, pathname = '/', timeoutMs = LOOPBACK_TIMEOUT_MS, probeHttp = null } = {}) {
  const parsed = parseLoopbackUrl(rawUrl, defaultUrl);
  if (!parsed.ok) {
    return {
      probed: false,
      reachable: false,
      skipped: parsed.reason,
      endpoint: null,
      statusCode: null,
    };
  }
  const probe = probeHttp ?? defaultHttpProbe;
  const result = await probe(parsed, pathname, timeoutMs);
  return {
    probed: true,
    reachable: Boolean(result?.reachable),
    skipped: null,
    endpoint: parsed.origin,
    statusCode: result?.statusCode ?? null,
  };
}

async function runLightweightChecks(root, env) {
  const spec = tryReadJson(path.join(root, 'tools', 'env', 'spec.json'));
  if (!spec) {
    return {
      specLoaded: false,
      node: { status: 'pass', found: process.versions.node },
      npm: { status: 'fail', found: 'spec-missing' },
      playwright: { status: 'fail', found: 'spec-missing' },
      headlessShell: { status: 'fail', found: 'spec-missing' },
      offscreenDeps: { status: 'info', found: 'spec-missing' },
      ffmpeg: { status: 'fail', found: 'spec-missing' },
      ffprobe: { status: 'fail', found: 'spec-missing' },
      ffmpegComponents: { status: 'fail', found: 'spec-missing' },
      python: { status: 'fail', found: 'spec-missing' },
      raea: { status: 'info', found: 'spec-missing' },
      pathtrace: { status: 'info', found: 'spec-missing' },
      blender: { status: 'info', found: 'spec-missing' },
    };
  }
  const [nodeC, npmC, pwC, hsC, offC, ffRes, pyRes, raeaC, ptC, blC] = await Promise.all([
    C.checkNode(spec),
    C.checkNpm(root),
    C.checkPlaywright(root, spec),
    C.checkHeadlessShell(root, spec, env),
    C.checkOffscreenDeps(root),
    C.checkFfmpeg(spec, env, { full: false }),
    C.checkPython(root, spec, { env, imports: false }),
    C.checkRaea(root, spec, { env, required: false }),
    C.checkPathtrace(root, spec, { env, required: false }),
    C.checkBlender(root, spec, { env, required: false }),
  ]);
  const ffChecks = ffRes?.checks ?? [];
  const pyChecks = pyRes?.checks ?? [];
  const ffmpegVersion = ffChecks.find(c => c.id === 'ffmpeg.version') ?? { status: 'fail', found: null };
  return {
    specLoaded: true,
    node: nodeC,
    npm: npmC,
    playwright: pwC,
    headlessShell: hsC,
    offscreenDeps: offC,
    ffmpeg: ffmpegVersion,
    ffprobe: ffChecks.find(c => c.id === 'ffprobe.version') ?? { status: 'fail', found: null },
    // 快速模式（full: false）只在构建参数缺 --enable-libx264 时才产出 ffmpeg.components：版本项没挂而没有组件项，即 libx264 在
    ffmpegComponents: ffChecks.find(c => c.id === 'ffmpeg.components')
      ?? (ffmpegVersion.status === 'pass' ? { status: 'pass', found: 'libx264' } : { status: 'fail', found: null }),
    python: pyChecks.find(c => c.id === 'python.interpreter') ?? { status: 'fail', found: null },
    raea: raeaC,
    pathtrace: ptC,
    blender: blC,
  };
}

function routeDocMap(root) {
  const { raw: reg } = readRegistry(root);
  const map = new Map();
  if (Array.isArray(reg?.routes)) {
    for (const r of reg.routes) {
      if (typeof r?.id === 'string') map.set(r.id, r);
    }
  }
  return map;
}

function classifyStatus(requiredReady, optionalOrPartialReady) {
  if (requiredReady) return 'ready';
  if (optionalOrPartialReady) return 'partial';
  return 'unavailable';
}

// 与 tools/dcc/sync.mjs 的 blenderBin() 同一条校验：--live 只认 BEIMING_DCC_BLENDER_BIN 指向的、存在的绝对路径 Blender 程序本身
// （PATH 或 BEIMING_BLENDER 上的 Blender 不算；相对路径、不存在的路径、basename 不是 blender* 的一律不就绪）
function isDccBlenderBin(bin) {
  if (!isNonEmptyString(bin) || !path.isAbsolute(bin) || !fileExists(bin)) return false;
  return path.basename(bin).replace(/\.exe$/i, '').toLowerCase().startsWith('blender');
}

function normalizeOnlyDomains(only) {
  if (!only || (Array.isArray(only) && only.length === 0)) return null;
  const raw = Array.isArray(only) ? only : String(only).split(',');
  const list = [...new Set(raw.flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean))];
  if (!list.length) return null;
  const bad = list.filter(d => !DOMAINS.includes(d));
  if (bad.length) {
    throw usageError(
      'bad-domain',
      `不认识的能力域：${bad.join('、')}`,
      `可用能力域：${DOMAINS.join(', ')}`,
    );
  }
  return new Set(list);
}

/**
 * 采集仓库能力与本机可用状态（纯数据函数，供 CLI 与统一 MCP 中枢复用）。
 * 所有路径输出均为仓库相对路径，绝不泄露本机绝对路径或任何令牌值。
 */
export async function collectCapabilities({
  root = ROOT,
  probeLoopback = false,
  env = process.env,
  only = null,
  checks = null,
  probeHttp = null,
} = {}) {
  const domainFilter = normalizeOnlyDomains(only);
  const envChecks = checks ?? await runLightweightChecks(root, env);
  const routes = routeDocMap(root);

  const ok = item => item?.status === 'pass';
  const nodeOk = ok(envChecks.node);
  const npmOk = ok(envChecks.npm);
  const pwOk = ok(envChecks.playwright);
  const browserOk = ok(envChecks.headlessShell);
  const offscreenDepsOk = ok(envChecks.offscreenDeps);
  // FFmpeg 三项都要过：ffmpeg.version、ffprobe.version、ffmpeg.components（快速模式下即 libx264）
  const ffmpegOk = ok(envChecks.ffmpeg) && ok(envChecks.ffprobe) && ok(envChecks.ffmpegComponents);
  const pythonOk = ok(envChecks.python);
  const raeaOk = ok(envChecks.raea);
  const pathtraceOk = ok(envChecks.pathtrace);
  const blenderOk = ok(envChecks.blender);

  // 静态只读文件与元数据探测（全部惰性执行，容忍缺失目录如 contract 沙盒）
  const formaPkg = tryReadJson(path.join(root, 'packages', 'forma', 'package.json'));
  const formaWasmPresent = fileExists(path.join(root, 'packages', 'forma', 'wasm', 'beiming-forma.wasm'));
  const formaLibPresent = fileExists(path.join(root, 'packages', 'forma', 'lib', 'index.mjs'));
  const formaMcpPresent = fileExists(path.join(root, 'packages', 'forma', 'bin', 'beiming-forma-mcp.mjs'));
  const formaNativeBinPresent = fileExists(path.join(root, 'packages', 'forma', 'target', 'release', process.platform === 'win32' ? 'beiming-forma.exe' : 'beiming-forma'));

  const formModuleCount = countFiles(path.join(root, 'engine', 'form'), name => /\.(?:m?js)$/.test(name));
  const uvPlanPresent = fileExists(path.join(root, 'tools', 'plates', 'uv-plan.mjs'));
  const paintCliPresent = fileExists(path.join(root, 'tools', 'paint', 'cli.mjs'));
  const dccSyncPresent = fileExists(path.join(root, 'tools', 'dcc', 'sync.mjs'));
  const qaCliPresent = fileExists(path.join(root, 'tools', 'qa', 'cli.mjs'));
  const filmMcpPresent = fileExists(path.join(root, 'tools', 'mcp', 'server.mjs'));
  const hubMcpPresent = fileExists(path.join(root, 'tools', 'mcp', 'hub.mjs'));
  const raeaSourcePresent = dirExists(path.join(root, 'packages', 'raea')) || fileExists(path.join(root, 'engine', 'native', 'runtime.lock.json'));
  const pathtraceLock = tryReadJson(path.join(root, 'engine', 'pathtrace', 'runtime.lock.json'));

  const coreApiCliPresent = fileExists(path.join(root, 'core', 'api', 'cli.mjs'));
  const beimingApiCliPresent = fileExists(path.join(root, 'beiming', 'api', 'cli.mjs'));
  const beimingInferPresent = fileExists(path.join(root, 'beiming', 'infer', 'README.md'));
  const beimingCardsCount = countFiles(path.join(root, 'beiming', 'cards'), name => name === 'card.json');
  const takeoverSummary = tryReadJson(path.join(root, 'beiming', 'bench', 'takeover', 'hard-surface', 'summary.json'));

  // 环境变量配置状态（仅使用 tools/env/spec.json 已登记变量，且只导出布尔状态，绝不回显令牌或本机路径）
  const paintBackend = isNonEmptyString(env.BEIMING_PAINT_BACKEND) ? env.BEIMING_PAINT_BACKEND.trim() : 'comfyui';
  const paintLocalUrlRaw = isNonEmptyString(env.BEIMING_PAINT_LOCAL_URL)
    ? env.BEIMING_PAINT_LOCAL_URL
    : (isNonEmptyString(env.COMFY_URL) ? env.COMFY_URL : DEFAULT_COMFY_URL);
  const paintWorkflowConfigured = isNonEmptyString(env.BEIMING_PAINT_WORKFLOW);
  const dccBlenderConfigured = isNonEmptyString(env.BEIMING_DCC_BLENDER_BIN);
  const apiUrlRaw = isNonEmptyString(env.BEIMING_API_URL) ? env.BEIMING_API_URL : DEFAULT_API_URL;
  const apiTokenConfigured = isNonEmptyString(env.BEIMING_API_TOKEN);
  const byoSfxConfigured = isNonEmptyString(env.BEIMING_SFX_CONFIG) || isNonEmptyString(env.BEIMING_SFX_ROOT);
  const sfxPolicy = isNonEmptyString(env.BEIMING_SFX_POLICY) ? env.BEIMING_SFX_POLICY.trim() : 'real_first';
  const sfxOffline = env.BEIMING_SFX_OFFLINE === '1' || env.BEIMING_SFX_OFFLINE === 'true';

  let comfyProbe = null;
  let apiProbe = null;
  if (probeLoopback) {
    [comfyProbe, apiProbe] = await Promise.all([
      probeLoopbackEndpoint(paintLocalUrlRaw, { defaultUrl: DEFAULT_COMFY_URL, pathname: '/system_stats', probeHttp }),
      probeLoopbackEndpoint(apiUrlRaw, { defaultUrl: DEFAULT_API_URL, pathname: '/', probeHttp }),
    ]);
  }

  const pageMissing = [];
  const pageFixes = [];
  if (!nodeOk) { pageMissing.push('node'); pageFixes.push('安装 Node.js >= 22'); }
  if (!npmOk) { pageMissing.push('npm.lock'); pageFixes.push('npm ci'); }
  if (!pwOk) { pageMissing.push('playwright.core'); pageFixes.push('npm ci'); }
  if (!browserOk) { pageMissing.push('browser.headless-shell'); pageFixes.push('npm run setup'); }
  if (!ffmpegOk) { pageMissing.push('ffmpeg'); pageFixes.push('安装 FFmpeg 7+ 与 ffprobe'); }
  const uniq = arr => [...new Set(arr)];

  const routeA = routes.get('a');
  const routeB = routes.get('b');
  const routeC = routes.get('c');
  const routeD = routes.get('d');

  const routeAMissing = [...pageMissing];
  const routeAStatus = classifyStatus(routeAMissing.length === 0, nodeOk && npmOk);

  const routeBMissing = [];
  const routeBFixes = [];
  if (!raeaOk) {
    routeBMissing.push('raea.runtime');
    routeBFixes.push('npm run b:build-runtime 并设置 RAEA_BIN');
  }
  if (!ffmpegOk) {
    routeBMissing.push('ffmpeg');
    routeBFixes.push('安装 FFmpeg 7+ 与 ffprobe');
  }
  const routeBStatus = classifyStatus(raeaOk && ffmpegOk, raeaSourcePresent && nodeOk);

  const routeCMissing = [...pageMissing];
  const routeCStatus = classifyStatus(routeCMissing.length === 0, nodeOk && npmOk);

  const routeDMissing = [];
  const routeDFixes = [];
  if (!pathtraceOk) {
    routeDMissing.push('pathtrace.runtime');
    routeDFixes.push('按 routes/d-pathtrace/README.md 安装路径追踪运行时并设置 BEIMING_PT_BIN');
  }
  if (!ffmpegOk) {
    routeDMissing.push('ffmpeg');
    routeDFixes.push('安装 FFmpeg 7+ 与 ffprobe');
  }
  const routeDStatus = classifyStatus(pathtraceOk && ffmpegOk, pathtraceOk);

  const offMissing = [];
  const offFixes = [];
  if (!offscreenDepsOk) {
    offMissing.push('offscreen.deps');
    offFixes.push('安装 webgpu / three-webgpu / @napi-rs/canvas 离屏依赖');
  }
  if (!ffmpegOk) {
    offMissing.push('ffmpeg');
    offFixes.push('安装 FFmpeg 7+ 与 ffprobe');
  }
  const offStatus = classifyStatus(offscreenDepsOk && ffmpegOk, offscreenDepsOk || (nodeOk && ffmpegOk));

  const formaReady = formaWasmPresent && formaLibPresent;
  const formaMissing = formaReady ? [] : ['packages/forma/wasm/beiming-forma.wasm'];
  const formaFixes = formaReady ? [] : ['npm run forma:build:wasm'];

  const meshReady = formModuleCount > 0;
  const meshMissing = meshReady ? [] : ['engine/form'];

  const paintProceduralReady = paintCliPresent && pwOk && browserOk;
  const paintMissing = [];
  const paintFixes = [];
  if (!paintCliPresent) paintMissing.push('tools/paint/cli.mjs');
  if (!pwOk) { paintMissing.push('playwright.core'); paintFixes.push('npm ci'); }
  if (!browserOk) { paintMissing.push('browser.headless-shell'); paintFixes.push('npm run setup'); }
  const paintStatus = classifyStatus(paintProceduralReady, paintCliPresent);

  const dccLiveReady = dccSyncPresent && isDccBlenderBin(env.BEIMING_DCC_BLENDER_BIN);
  const dccStatus = classifyStatus(dccSyncPresent, false);

  const audioMissing = [];
  const audioFixes = [];
  if (!pythonOk) { audioMissing.push('python.interpreter'); audioFixes.push('npm run setup'); }
  if (!ffmpegOk) { audioMissing.push('ffmpeg'); audioFixes.push('安装 FFmpeg 7+ 与 ffprobe'); }
  const audioStatus = classifyStatus(pythonOk && ffmpegOk, pythonOk || ffmpegOk);

  const controlReady = beimingApiCliPresent && qaCliPresent;
  const controlMissing = [];
  if (!beimingApiCliPresent) controlMissing.push('beiming/api/cli.mjs');
  if (!qaCliPresent) controlMissing.push('tools/qa/cli.mjs');
  const controlStatus = classifyStatus(controlReady, qaCliPresent || beimingApiCliPresent);

  const parsedApiUrl = parseLoopbackUrl(apiUrlRaw, DEFAULT_API_URL);
  const parsedComfyUrl = parseLoopbackUrl(paintLocalUrlRaw, DEFAULT_COMFY_URL);

  const allCanDo = [
    {
      id: 'route.a-webgl',
      domain: 'render',
      title: `${routeA?.brand ?? '北冥风格路线 · WebGL 三渲二'}（支持可选离屏 WebGPU）`,
      status: routeAStatus,
      available: routeAStatus === 'ready',
      missing: routeAMissing,
      entrypoints: ['npm run new -- a my-film', 'npm run film -- build films/my-film'],
      doc: routeA?.manual ?? null,
      fix: uniq(pageFixes),
    },
    {
      id: 'route.b-native',
      domain: 'render',
      title: `${routeB?.brand ?? '北冥原生 · BNE'}（仓内 packages/raea 源码构建）`,
      status: routeBStatus,
      available: routeBStatus === 'ready',
      missing: routeBMissing,
      details: {
        sourceTreePresent: raeaSourcePresent,
        runtimeReady: raeaOk,
      },
      entrypoints: ['npm run b:build-runtime', 'npm run b:preflight', 'npm run film -- build films/my-film'],
      doc: routeB?.manual ?? null,
      fix: uniq(routeBFixes),
    },
    {
      id: 'route.c-style',
      domain: 'render',
      title: `${routeC?.brand ?? '北冥代码动画风格 · 86 式'}（页面代码动画与风格索引）`,
      status: routeCStatus,
      available: routeCStatus === 'ready',
      missing: routeCMissing,
      entrypoints: ['npm run c:styles -- find <关键词>', 'npm run new -- c my-film', 'npm run film -- build films/my-film'],
      doc: routeC?.manual ?? null,
      fix: uniq(pageFixes),
    },
    {
      id: 'route.d-pathtrace',
      domain: 'render',
      title: `${routeD?.brand ?? '北冥光追 · 物理路径追踪'}（硬件光追与 Compute BVH 回退）`,
      status: routeDStatus,
      available: routeDStatus === 'ready',
      missing: routeDMissing,
      details: {
        lockedVersion: pathtraceLock?.version ?? null,
        runtimeReady: pathtraceOk,
      },
      entrypoints: ['npm run new -- d my-film', 'npm run film -- build films/my-film'],
      doc: routeD?.manual ?? null,
      fix: uniq(routeDFixes),
    },
    {
      id: 'render.offscreen-webgpu',
      domain: 'render',
      title: 'Node + Dawn WebGPU 离屏出片与 TSL 管线（D12）',
      status: offStatus,
      available: offStatus === 'ready',
      missing: offMissing,
      details: {
        offscreenDepsReady: offscreenDepsOk,
        ffmpegReady: ffmpegOk,
      },
      entrypoints: ['npm run offscreen -- --help', 'npm run tsl:index:check'],
      doc: 'docs/offscreen/README.md',
      fix: uniq(offFixes),
    },
    {
      id: 'geometry.forma-3d',
      domain: 'geometry3d',
      title: '纯 Rust/WASM 无头 3D 多面体建模（packages/forma）',
      status: formaReady ? 'ready' : 'unavailable',
      available: formaReady,
      missing: formaMissing,
      details: {
        version: formaPkg?.version ?? null,
        wasmPresent: formaWasmPresent,
        nativeBinPresent: formaNativeBinPresent,
        mcpServerPresent: formaMcpPresent,
      },
      entrypoints: ['node packages/forma/bin/beiming-forma.mjs spec', 'npm run forma:smoke'],
      doc: 'packages/forma/README.md',
      fix: formaFixes,
    },
    {
      id: 'geometry.mesh-conditioning',
      domain: 'geometry3d',
      title: '程序化网格修复、碰撞凸包蒸馏与 UV 规划（engine/form + tools/plates）',
      status: meshReady ? 'ready' : 'unavailable',
      available: meshReady,
      missing: meshMissing,
      details: {
        moduleCount: formModuleCount,
        uvPlanAvailable: uvPlanPresent,
      },
      entrypoints: ['npm run plates:uv-plan -- --help', 'npm run policy:distill -- --help'],
      doc: 'docs/CLI.md',
      fix: [],
    },
    {
      id: 'paint.multiview',
      domain: 'paint-dcc',
      title: '多视角贴图绘制与投射质检（procedural 离线就绪，可选本机回环 ComfyUI）',
      status: paintStatus,
      available: paintStatus === 'ready',
      missing: paintMissing,
      details: {
        proceduralReady: paintProceduralReady,
        configuredBackend: paintBackend,
        comfyUrlLoopback: parsedComfyUrl.ok,
        comfyWorkflowConfigured: paintWorkflowConfigured,
        loopbackProbe: comfyProbe,
      },
      entrypoints: ['npm run paint -- --help', 'npm run film -- paint-plan --help', 'npm run qa -- projection --help'],
      doc: 'docs/CLI.md',
      fix: uniq(paintFixes),
    },
    {
      id: 'dcc.sync',
      domain: 'paint-dcc',
      title: 'Blender / Unreal 离线导入包同步（可选 --live blender 无头烘焙）',
      status: dccStatus,
      available: dccStatus === 'ready',
      missing: dccSyncPresent ? [] : ['tools/dcc/sync.mjs'],
      details: {
        offlineBundleReady: dccSyncPresent,
        blenderLiveReady: dccLiveReady,
        blenderVersion: blenderOk ? extractVersion(envChecks.blender?.found) : null,
        dccBlenderEnvConfigured: dccBlenderConfigured,
      },
      entrypoints: ['npm run dcc:sync -- --help'],
      doc: 'tools/dcc/README.md',
      fix: dccLiveReady ? [] : ['设置 BEIMING_DCC_BLENDER_BIN 为 Blender 程序本身的完整路径（仅 --live blender 需要）'],
    },
    {
      id: 'audio.deterministic-stack',
      domain: 'audio',
      title: '确定性声音管线（BYO FTS5 实录优先、audio.lock、拟音、配音与 audio:qa 硬门）',
      status: audioStatus,
      available: audioStatus === 'ready',
      missing: audioMissing,
      details: {
        pythonVersion: pythonOk ? extractVersion(envChecks.python?.found) : null,
        ffmpegVersion: ok(envChecks.ffmpeg) ? extractVersion(envChecks.ffmpeg?.found) : null,
        sfxPolicy,
        sfxOffline,
        byoSfxConfigured,
      },
      entrypoints: ['npm run audio:sfx -- --help', 'npm run audio:qa -- --help', 'npm run audio:build -- --help'],
      doc: 'docs/audio/SOUND-THEORY.md',
      fix: uniq(audioFixes),
    },
    {
      id: 'control.beiming-api',
      domain: 'control-qa',
      title: '契约制片系统与机器 QA（beiming/api 23 动词、技术卡、beiming/infer、tools/qa）',
      status: controlStatus,
      available: controlStatus === 'ready',
      missing: controlMissing,
      details: {
        coreApiCliPresent,
        apiCliPresent: beimingApiCliPresent,
        inferPresent: beimingInferPresent,
        qaCliPresent,
        cardsCount: beimingCardsCount,
        hardSurfaceTakeoverApproved: takeoverSummary ? Boolean(takeoverSummary.approved) : null,
        hardSurfaceDefaultSource: takeoverSummary?.routing?.defaultSource ?? null,
        apiUrlLoopback: parsedApiUrl.ok,
        apiTokenConfigured,
        loopbackProbe: apiProbe,
      },
      entrypoints: ['node beiming/api/cli.mjs --list-verbs', 'npm run qa -- --help', 'npm run check:repo'],
      doc: 'beiming/README.md',
      fix: [],
    },
  ];

  const canDo = domainFilter ? allCanDo.filter(item => domainFilter.has(item.domain)) : allCanDo;
  const summary = {
    ready: canDo.filter(item => item.status === 'ready').length,
    partial: canDo.filter(item => item.status === 'partial').length,
    unavailable: canDo.filter(item => item.status === 'unavailable').length,
    total: canDo.length,
  };

  const mcp = {
    recommended: 'node tools/mcp/hub.mjs',
    servers: [
      {
        name: 'beiming',
        command: 'node tools/mcp/hub.mjs',
        role: '统一命令中枢（默认 10 工具：beiming_capabilities + 5 film_* + 4 forma_*；配置 API 令牌后自动桥接 23 个 beiming_api_*，共 33 工具）',
        available: hubMcpPresent && filmMcpPresent,
      },
      {
        name: 'beiming-film',
        command: 'node tools/mcp/server.mjs',
        role: '5 个制片/绘制/后台任务工具（严格排除 paint-approve）',
        available: filmMcpPresent,
      },
      {
        name: 'forma-mcp',
        command: 'node packages/forma/bin/beiming-forma-mcp.mjs',
        role: '4 个纯 Rust/WASM 3D 建模工具（eval / inspect / tx / export）',
        available: formaMcpPresent && formaWasmPresent,
      },
      {
        name: 'beiming-api',
        command: 'node beiming/api/cli.mjs mcp',
        role: '23 个契约制片动词（需本地启动 serve 并配置 BEIMING_API_TOKEN，可选 BEIMING_API_URL）',
        available: beimingApiCliPresent && apiTokenConfigured && (!probeLoopback || Boolean(apiProbe?.reachable)),
        configured: apiTokenConfigured,
        ...(probeLoopback ? { loopbackProbe: apiProbe } : {}),
      },
    ],
  };

  return {
    schemaVersion: 1,
    capabilitiesVersion: '1.0',
    root: '.',
    host: {
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
    },
    probedLoopback: Boolean(probeLoopback),
    summary,
    canDo,
    cannotDo: CANNOT_DO.map(item => ({ ...item })),
    mcp,
  };
}

export function formatCapabilitiesHuman(data) {
  const badge = { ready: 'READY  ', partial: 'PARTIAL', unavailable: 'UNAVAIL' };
  const mode = data.probedLoopback ? '含回环服务探测' : '离线快查';
  const lines = [
    `北冥仓库 · 能力与边界自查  ${data.host.platform} ${data.host.arch} · Node ${data.host.node} · ${mode}`,
    `总览：就绪 ${data.summary.ready} / 部分可用 ${data.summary.partial} / 未就绪 ${data.summary.unavailable}（共 ${data.summary.total} 项）`,
    '',
    '[能力与本机可用状态]',
  ];
  for (const item of data.canDo) {
    lines.push(`  ${badge[item.status] ?? item.status}  ${item.id.padEnd(26)} ${item.title}`);
    lines.push(`           入口: ${item.entrypoints.join(' | ')}  文档: ${item.doc}`);
    if (item.missing?.length) {
      lines.push(`           缺项: ${item.missing.join(', ')}${item.fix?.length ? `  修复: ${item.fix.join(' ; ')}` : ''}`);
    }
  }
  lines.push('', '[明确边界 / 不能做]');
  for (const item of data.cannotDo) {
    lines.push(`  - [${item.id}] ${item.boundary}`);
  }
  lines.push('', '[MCP 入口（客户端直接用 node 启动，不经 npm run）]');
  lines.push(`  推荐统一中枢: ${data.mcp.recommended}`);
  for (const s of data.mcp.servers) {
    const tag = s.available ? 'OK  ' : 'INFO';
    lines.push(`  ${tag}  ${s.name.padEnd(14)} ${s.command}`);
    lines.push(`        ${s.role}`);
  }
  return lines.join('\n');
}

const command = defineCommand({
  name: 'capabilities',
  summary: '只读速查北冥仓库的能力边界、本机运行时可用状态与统一入口（默认离线秒出）',
  usage: [
    'node tools/capabilities.mjs',
    'node tools/capabilities.mjs --json',
    'node tools/capabilities.mjs --only render,geometry3d --json',
    'node tools/capabilities.mjs --probe-loopback --json',
  ],
  options: {
    only: {
      type: 'list',
      split: ',',
      arg: '<域,…>',
      describe: `只看指定能力域（可选：${DOMAINS.join(', ')}）`,
    },
    'probe-loopback': {
      type: 'boolean',
      describe: '显式探测本机回环 ComfyUI 与 beiming/api 端口（仅限 127.0.0.1/localhost/[::1]，800ms 超时）',
    },
  },
  examples: [
    'node tools/capabilities.mjs',
    'node tools/capabilities.mjs --json',
    'node tools/capabilities.mjs --only render,audio --json',
    'node tools/capabilities.mjs --probe-loopback',
  ],
  async run(ctx) {
    const data = await collectCapabilities({
      root: ROOT,
      probeLoopback: Boolean(ctx.opts['probe-loopback']),
      env: ctx.env,
      only: ctx.opts.only?.length ? ctx.opts.only : null,
    });
    ctx.out(formatCapabilitiesHuman(data));
    return { exitCode: 0, data, outputs: [] };
  },
});

if (isMain(import.meta.url)) {
  await runCli(command);
}
