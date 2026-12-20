// 北冥引擎 · 能力边界清册（capabilities/1.0）与 L0 路由摘要（< 1,500 tok）。
// 零 process.env 直读、零宿主路径泄漏、零 BIM 实体词、零非 OSS 商业依赖。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import { inspectContentPack } from './index/content-provider.mjs';
import { estimateTokens } from './index/tokenizer.mjs';

export const CAPABILITIES_FORMAT = 'capabilities/1.0';
export const ROUTER_TOKEN_LIMIT = 1500;

const FOR3D_REQUIRED_ASSETS = Object.freeze([
  new URL('../../packages/for3d/wasm/beiming-for3d.wasm', import.meta.url),
  new URL('../../packages/for3d/bin/beiming-for3d.mjs', import.meta.url),
  new URL('../../packages/for3d/bin/beiming-for3d-mcp.mjs', import.meta.url),
]);
const FOR3D_TOOLS = Object.freeze(['eval', 'inspect', 'tx', 'export']);
const FOR3D_FORMATS = Object.freeze(['glb', 'step', '3mf', 'stl', 'obj', 'svg', 'png']);

export const RENDER_MODES = Object.freeze([
  'stylized-raster',
  'realtime-native',
  'pathtrace',
  'external',
]);

export const CANONICAL_BACKEND_IDS = Object.freeze([
  'beiming-webgpu',
  'beiming-page',
  'beiming-r3d',
  'beiming-pt',
  'beiming-vork',
  'beiming-core-pt',
  'ext.blender',
  'ext.<id>',
]);

const BACKEND_BLUEPRINTS = Object.freeze([
  {
    id: 'beiming-webgpu',
    renderMode: 'stylized-raster',
    title: 'WebGPU/TSL 离屏风格化光栅渲染器',
    qualityTier: 'production',
    latencyBand: 'ms-per-frame',
    costBand: 'low',
    hardware: 'gpu-or-software',
    builtin: true,
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d', 'anchor', 'belowGround'],
    envSignals: ['WGPU_BACKEND', 'BEIMING_GPU'],
  },
  {
    id: 'beiming-page',
    renderMode: 'stylized-raster',
    title: '离屏页面与 CPU 兼容回退宿主',
    qualityTier: 'preview-and-compat',
    latencyBand: 'tens-of-ms',
    costBand: 'low',
    hardware: 'cpu',
    builtin: false, // 内核里只有占位，宿主要由运行时注入；没注入时如实报 adapter-required
    aov: [],
    sceneQuery: [],
    envSignals: ['BEIMING_CHROME'],
  },
  {
    id: 'beiming-r3d',
    renderMode: 'realtime-native',
    title: '自研实时原生光栅引擎（外部 SPI 适配器）',
    qualityTier: 'production',
    latencyBand: 'ms-per-frame',
    costBand: 'mid',
    hardware: 'vulkan-gpu',
    builtin: false,
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d', 'anchor'],
    envSignals: ['BEIMING_R3D_GOAL_RENDER'],
  },
  {
    id: 'beiming-pt',
    renderMode: 'pathtrace',
    title: '自研 GPU 路径追踪与降噪引擎（外部 SPI 适配器）',
    qualityTier: 'film-offline',
    latencyBand: 'sec-per-frame',
    costBand: 'high',
    hardware: 'gpu-high-vram',
    builtin: false,
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d'],
    envSignals: ['BEIMING_PT_BIN', 'BEIMING_OIDN_LIB'],
  },
  {
    id: 'beiming-vork',
    renderMode: 'realtime-native',
    title: '自研体积与粒子特效引擎（外部 SPI 适配器）',
    qualityTier: 'production',
    latencyBand: 'tens-of-ms',
    costBand: 'mid',
    hardware: 'gpu',
    builtin: false,
    aov: ['depth'],
    sceneQuery: ['bbox3d'],
    envSignals: ['VORK_CACHE_DIR'],
  },
  {
    id: 'beiming-core-pt',
    renderMode: 'pathtrace',
    title: '核心路径追踪参考后端（SPI 注入）',
    qualityTier: 'reference-offline',
    latencyBand: 'sec-per-frame',
    costBand: 'high',
    hardware: 'gpu-or-cpu',
    builtin: false,
    aov: ['depth', 'normal'],
    sceneQuery: ['bbox3d'],
    envSignals: ['BEIMING_CORE_RENDER'],
  },
  {
    id: 'ext.blender',
    renderMode: 'external',
    title: 'Blender Cycles/EEVEE 外部 DCC 子进程适配器',
    qualityTier: 'film-offline',
    latencyBand: 'sec-per-frame',
    costBand: 'high',
    hardware: 'gpu-or-cpu',
    builtin: false,
    aov: ['depth', 'normal', 'objectId'],
    sceneQuery: ['bbox3d', 'anchor'],
    envSignals: ['BEIMING_BLENDER', 'BLENDER_BIN', 'BEIMING_DCC_BLENDER_BIN'],
  },
  {
    id: 'ext.<id>',
    renderMode: 'external',
    title: '开放外部 RenderBackend SPI 扩展槽（ext.*）',
    qualityTier: 'adapter-defined',
    latencyBand: 'adapter-defined',
    costBand: 'mid',
    hardware: 'adapter-defined',
    builtin: false,
    aov: [],
    sceneQuery: [],
    envSignals: [],
  },
]);

const DOMAINS = Object.freeze([
  {
    id: 'render',
    title: '多后端离屏渲染与成片封装',
    summary: '覆盖 4 种 renderMode 与 8 个规范 backendId，线性光 HDR、ACES 显示变换、AOV 辅助通道与 faststart MP4 流式封装。',
    keyCapabilities: ['stylized-raster', 'realtime-native', 'pathtrace', 'external-spi', 'aov-passes', 'faststart-mp4'],
  },
  {
    id: 'geometry3d',
    title: '参数化 3D 几何制作与网格整备',
    summary: 'for3D-Pipe 水密实体 CAD（#505）、HullYeah 网格修复/四边重拓扑/UV 展开/物理碰撞体（#514）与 GLB/STL 零件桥。',
    keyCapabilities: ['for3d-manifold-cad', 'hullyeah-repair-retopo-uv', 'glb-stl-bridge', 'bbox-proxy'],
  },
  {
    id: 'paint-dcc',
    title: '多视图材质贴图与外部 DCC 协同',
    summary: 'Potemkin3D 多视图原生 PBR 绘制/KTX2 贴图集/投影审片（#515）、工业程序化材质库与 Blender 预检回填（#384/#385）。',
    keyCapabilities: ['potemkin3d-pbr-ktx2', 'projection-critic', 'procedural-materials', 'blender-preflight-backfill'],
  },
  {
    id: 'audio',
    title: '五层确定性音频与响度母带',
    summary: 'resolve_sfx 资产解析与 audio-lock 锁定（#470）、core-bne 节拍提取、程序化鼓组、ERB/CUDA 拟音（#284）与 BS.1770 母带。',
    keyCapabilities: ['resolve-sfx-5tier', 'audio-lock', 'beat-onset-sync', 'erb-cuda-foley', 'bs1770-lufs-master'],
  },
  {
    id: 'control-qa',
    title: '确定性编排、护栏门禁与导演工作台',
    summary: 'FilmIR lockHash 编译、5 阶 PatchGuard 诚实拒答、Layer-A/L1-L4 质量核验（#167）与三面无头导演工作台（#508）。',
    keyCapabilities: ['film-ir-compile', 'patch-guard-5stage', 'layer-a-l1-l4-qa', 'director-workbench-3surface'],
  },
]);

const CAN_DO = Object.freeze([
  { id: 'short-film-10-15s', domain: 'render', summary: '按 FilmIR 确定性编译并无头渲染 10-15s 代码动画短片（乱序帧逐位一致）', qualityTier: 'L2', latencyBand: 'sec-to-min', costBand: 'low', backends: ['beiming-webgpu', 'beiming-page', 'beiming-r3d', 'beiming-pt', 'ext.blender'] },
  { id: 'stylized-ink-fog-post', domain: 'render', summary: '解析高度雾、AO 墨线勾边、四级线性泛光、体积光柱与 ACES 终混调色链', qualityTier: 'L2', latencyBand: 'ms-per-frame', costBand: 'low', backends: ['beiming-webgpu', 'beiming-r3d'] },
  { id: 'for3d-cad-solid', domain: 'geometry3d', summary: 'for3D-Pipe 生成水密参数化 3D 实体，导出 GLB/STEP/STL/3MF 与四视图蓝图', qualityTier: 'L2', latencyBand: 'sub-sec', costBand: 'low', backends: ['beiming-webgpu', 'ext.blender'] },
  { id: 'hullyeah-mesh-prep', domain: 'geometry3d', summary: 'HullYeah 网格水密修复、四边重拓扑、自动 UV 打包与凸包物理碰撞体生成', qualityTier: 'L2', latencyBand: 'sec', costBand: 'mid', backends: ['beiming-webgpu', 'ext.blender'] },
  { id: 'potemkin-paint-qa', domain: 'paint-dcc', summary: 'Potemkin3D 多视图绘制、本征 PBR 分解、KTX2 贴图集与投影一致性 Critic 核验', qualityTier: 'L2', latencyBand: 'tens-of-sec', costBand: 'mid', backends: ['beiming-webgpu', 'ext.blender'] },
  { id: 'audio-5tier-master', domain: 'audio', summary: '5 层音频管线（resolve_sfx、audio-lock、鼓组、ERB/CUDA 拟音）+ 帧级采样对齐与 -14 LUFS 母带', qualityTier: 'L2', latencyBand: 'sub-sec', costBand: 'low', backends: ['beiming-webgpu', 'beiming-page', 'ext.blender'] },
  { id: 'director-workbench-probe', domain: 'control-qa', summary: '渐进审片胶片带 + 实时 SSE 遥测流 + 单镜头临时 Probe 试镜并单次 patch/0.1 落盘', qualityTier: 'L2', latencyBand: 'sub-sec', costBand: 'low', backends: ['beiming-webgpu', 'beiming-page'] },
  { id: 'layer-a-l4-qa', domain: 'control-qa', summary: 'Layer-A 静态与 L1-L4 像素/曝光/音频响度/帧间差分自动质检与最小复现包', qualityTier: 'L2', latencyBand: 'sec', costBand: 'low', backends: ['beiming-webgpu', 'beiming-page', 'ext.blender'] },
]);

const CANNOT_DO = Object.freeze([
  {
    id: 'no-bim-aec',
    category: 'domain-firewall',
    summary: '不做建筑 BIM/AEC 平面图、施工规范 CAD 或室内户型交互编排（F1/F2 领域防火墙）。',
    refusalCode: 'CAPABILITY_UNSUPPORTED',
    alternative: '仅面向代码动画、程序化 3D 道具与短片镜头编排。',
  },
  {
    id: 'no-realtime-3d-gui-editor',
    category: 'architecture',
    summary: '不提供 60fps 浏览器 3D 场景树拖拽编辑器，不在前端复制一套渲染场景图（H-03）。',
    refusalCode: 'CAPABILITY_UNSUPPORTED',
    alternative: '使用三面无头导演工作台：渐进胶片带 + 单镜临时 Probe + 原子 patch/0.1 提交。',
  },
  {
    id: 'no-blackbox-video-stitching',
    category: 'determinism',
    summary: '不做无帧级来源证明的黑盒文生视频拼接，也不承诺不可复现的随机视频流。',
    refusalCode: 'CAPABILITY_UNSUPPORTED',
    alternative: '以 FilmIR + 确定性卡与可复现资产（beiming-for3D/GLB/音频锁）驱动逐帧渲染。',
  },
  {
    id: 'no-unapproved-paid-aigc',
    category: 'spend-governance',
    summary: 'Agent 不可通过 MCP 或未授权路径触发付费云端 AIGC/贴图/音频扣费调用（D08/#518）。',
    refusalCode: 'AUTH_SPEND_APPROVAL_REQUIRED',
    alternative: '仅允许人类操作员通过本地 CLI 人工审批后执行，或切换零费用本地/程序化管线。',
  },
  {
    id: 'no-managed-cloud-saas',
    category: 'deployment',
    summary: '不包含多租户云端托管、计费平台或在线素材商店后端，仅提供本地与自托管无头执行。',
    refusalCode: 'CAPABILITY_UNSUPPORTED',
    alternative: '通过 ClusterExecutor / PackProvider SPI 对接自有算力节点或外部资产库。',
  },
  {
    id: 'no-agent-self-approve',
    category: 'human-approval',
    summary: 'Agent 不能替人通过创作闸门或批准花钱的计划（D08 三道创作闸门、film paint-approve），审批要记录人的原话，MCP 入口不提供审批。',
    refusalCode: 'AUTH_SCOPE_DENIED',
    alternative: '把待批内容交给人，由人在本机命令行审批后再继续。',
  },
  {
    id: 'no-internal-archive-reuse',
    category: 'rights',
    summary: 'cases/ 里 rights.clearance=internal 的归档与客户素材不能复用到新作品或对外物料。',
    refusalCode: 'AUTH_SCOPE_DENIED',
    alternative: '只用授权清楚的素材，或用程序化生成替代。',
  },
]);

const REJECTED_DIRECTIONS = Object.freeze([
  { id: 'audio-weight:TangoFlux', issue: '#286', category: 'non-commercial-audio-weight', reason: '非商用许可证（CC-BY-NC-SA），严禁纳入 OSS 或商用发版链路。' },
  { id: 'audio-weight:HunyuanVideo-Foley', issue: '#286', category: 'non-commercial-audio-weight', reason: '附带商用与地域限制条款，拒绝引入核心音频管线。' },
  { id: 'audio-weight:ThinkSound', issue: '#286', category: 'non-commercial-audio-weight', reason: '仅限学术非商用权重协议，拒绝进入生产与开源分发。' },
  { id: 'audio-weight:MMAudio', issue: '#286', category: 'non-commercial-audio-weight', reason: '非商用研究权重受限，改用 MIT 程序化音频 + 授权素材库 + ERB/CUDA。' },
  { id: 'opt-rejected:kuwahara-compute-smem', issue: '#283', category: 'negative-optimization', reason: 'Kuwahara Compute+SMEM 改写实测相对片元通道退化，已否决。' },
  { id: 'opt-rejected:wp0.4-retain', issue: '#283', category: 'negative-optimization', reason: 'WP0.4 资源常驻策略增加显存抖动且无净帧率收益，已否决。' },
  { id: 'opt-rejected:wp1.1-merge', issue: '#283', category: 'negative-optimization', reason: 'WP1.1 着色通道合并推高寄存器压力并拉长帧耗，已否决。' },
  { id: 'opt-rejected:wp5-speculative', issue: '#283', category: 'negative-optimization', reason: 'WP5 投机执行调度开销高于收益并引入复杂度，已否决。' },
]);

const SPEND_APPROVAL_REQUIRED = Object.freeze({
  policy: 'D08/#518',
  humanOnly: true,
  mcpExposed: false,
  refusalCode: 'AUTH_SPEND_APPROVAL_REQUIRED',
  gatedActions: Object.freeze(['paid-cloud-aigc', 'paid-paint-api', 'paid-sfx-generation']),
  approvalChannel: 'human-local-cli-only',
});

const CANONICAL_VERBS = Object.freeze([
  'capabilities', 'index', 'compile', 'probe', 'run', 'inspect', 'diff', 'job',
]);

const STANDARD_RECIPES = Object.freeze([
  'recipe:kinetic-title-10s',
  'recipe:hero-prop-turntable-12s',
  'recipe:stylized-ink-voyage-15s',
  'recipe:pathtrace-product-reveal-12s',
  'recipe:beat-synced-montage-15s',
  'recipe:multi-pass-vfx-teaser-12s',
]);

// 原型链危险属性名：即便通过首字符校验，也绝不作为 backendId 放行，防止经普通对象原型链查表
// 命中 Object.prototype 上的 constructor/toString 等函数或对象，污染后端清册或后续 startsWith 抛错。
const PROTOTYPE_DANGER_IDS = new Set([
  'constructor', '__proto__', 'prototype', 'tostring', 'tolocalestring', 'valueof',
  'hasownproperty', 'isprototypeof', 'propertyisenumerable',
]);

function safeId(value) {
  const s = String(value ?? '').trim();
  if (!s || s.includes('/') || s.includes('\\')) return null;
  if (PROTOTYPE_DANGER_IDS.has(s.toLowerCase())) return null;
  return /^[a-z0-9][a-z0-9._<>-]{0,63}$/i.test(s) ? s : null;
}

// SPI 短名别名 → 规范 backendId 归一化表（与 core/api/index/bm25.mjs 的 BACKEND_ALIAS_NORM 同源，对齐 CNV-BEIMING-EXP-59）。
// null-prototype + Object.hasOwn 查表，杜绝 'constructor'/'toString' 经原型链命中。
const BACKEND_ALIAS_NORM = Object.freeze(Object.assign(Object.create(null), {
  webgpu: 'beiming-webgpu', three: 'beiming-webgpu', 'raster-tsl': 'beiming-webgpu',
  page: 'beiming-page', 'legacy-page': 'beiming-page', r3d: 'beiming-r3d', 'ext.r3d': 'beiming-r3d',
  pathtrace: 'beiming-pt', 'ext.pt': 'beiming-pt', core: 'beiming-core-pt', vork: 'beiming-vork', 'ext.vork': 'beiming-vork',
  blender: 'ext.blender',
}));

/** 将 SPI 短名别名归一化为规范 backendId（如 blender → ext.blender、pathtrace → beiming-pt）。 */
export function canonicalBackendId(value) {
  const clean = safeId(value);
  if (!clean) return null;
  const key = clean.toLowerCase();
  return Object.hasOwn(BACKEND_ALIAS_NORM, key) ? BACKEND_ALIAS_NORM[key] : clean;
}

function collectRegisteredIds(collection) {
  const ids = new Set();
  if (!collection) return ids;
  const list = typeof collection.list === 'function'
    ? collection.list()
    : (Array.isArray(collection) ? collection : Object.values(collection));
  for (const item of list) {
    const raw = typeof item === 'string' ? item : (item?.canonicalId ?? item?.id);
    const clean = safeId(raw);
    if (clean) ids.add(clean);
  }
  return ids;
}

function hasEnvSignal(env, keys) {
  if (!env || typeof env !== 'object') return false;
  return keys.some((k) => Boolean(env[k] && String(env[k]).trim()));
}

/** 复制并递归冻结共享元数据，防止对外清册与模块级常量共享可变容器。 */
function frozenCopy(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = frozenCopy(inner);
    return Object.freeze(out);
  }
  return value;
}

/** 检测随主包内置的 beiming-for3D WASM 建模运行时（wasm + CLI + MCP 入口）是否齐全，绝不返回宿主机路径。 */
export function inspectFor3d({ statSync = fs.statSync } = {}) {
  let ready = true;
  for (const target of FOR3D_REQUIRED_ASSETS) {
    try {
      const st = statSync(target, { throwIfNoEntry: false });
      if (!st?.isFile() || !(st.size > 0)) {
        ready = false;
        break;
      }
    } catch {
      ready = false;
      break;
    }
  }
  return Object.freeze({
    bundled: ready,
    available: ready,
    status: ready ? '就绪' : '未内置',
    runtime: 'wasm',
    cli: 'beiming for3d',
    mcp: 'beiming for3d mcp',
    tools: FOR3D_TOOLS,
    formats: FOR3D_FORMATS,
  });
}

/**
 * 构建 capabilities/1.0 完整能力边界清册。
 * 绝不直读 process.env，绝不回传宿主绝对路径或凭据值。
 */
export function buildCapabilities({ root = null, env = {}, backends = null, packs = null, plugins = null, contentPack = undefined, for3d = undefined } = {}) {
  // 使用者装的插件（beiming plugin add）：装上的后端已在 backends 里，这里补上名字与状态；装不上的也列出原因。
  const pluginRows = Array.isArray(plugins) ? plugins.filter((p) => safeId(p?.backendId)) : [];
  // 两个插件报了同一个后端标识时只有先装上的那个可用：可用的排后面，由它决定这一行的名字
  const pluginOf = new Map([...pluginRows.filter((p) => p.status !== 'available'), ...pluginRows.filter((p) => p.status === 'available')].map((p) => [p.backendId, p]));
  const registeredBackends = new Set([...collectRegisteredIds(backends)].map(canonicalBackendId).filter(Boolean));
  const registeredPacks = [...collectRegisteredIds(packs)].sort();
  const safeEnv = env && typeof env === 'object' ? env : {};

  const backendRows = BACKEND_BLUEPRINTS.map((bp) => {
    const registered = registeredBackends.has(bp.id);
    const configured = hasEnvSignal(safeEnv, bp.envSignals);
    const available = bp.builtin || registered || configured;
    return Object.freeze({
      id: bp.id,
      renderMode: bp.renderMode,
      title: bp.title,
      qualityTier: bp.qualityTier,
      latencyBand: bp.latencyBand,
      costBand: bp.costBand,
      hardware: bp.hardware,
      builtin: bp.builtin,
      available,
      status: available ? 'available' : 'adapter-required',
      aov: frozenCopy(bp.aov),
      sceneQuery: frozenCopy(bp.sceneQuery),
    });
  });

  const knownSet = new Set(CANONICAL_BACKEND_IDS);
  for (const extraId of [...new Set([...registeredBackends, ...pluginOf.keys()])].sort()) {
    if (knownSet.has(extraId)) continue;
    const plugin = pluginOf.get(extraId);
    const available = registeredBackends.has(extraId);
    backendRows.push(Object.freeze({
      id: extraId,
      renderMode: extraId.startsWith('ext.') ? 'external' : 'realtime-native',
      title: plugin ? `插件 ${plugin.id}@${plugin.version}（${plugin.license}）` : `运行时注入后端（${extraId}）`,
      qualityTier: 'adapter-defined',
      latencyBand: 'adapter-defined',
      costBand: 'mid',
      hardware: 'adapter-defined',
      builtin: false,
      available,
      status: available ? 'available' : (plugin?.status ?? 'adapter-required'),
      ...(plugin && !available ? { reason: plugin.reason } : {}),
      aov: [],
      sceneQuery: [],
    }));
  }

  const resolvedContentPack = contentPack !== undefined ? contentPack : inspectContentPack();
  const resolvedFor3d = for3d !== undefined ? for3d : inspectFor3d();

  return Object.freeze({
    format: CAPABILITIES_FORMAT,
    product: 'beiming-engine',
    positioning: 'Headless-first Agent-Driven Code-Animation & Procedural 3D Short-Film Engine',
    workspaceMode: root ? 'local' : 'virtual',
    renderModes: RENDER_MODES,
    backends: Object.freeze(backendRows),
    domains: frozenCopy(DOMAINS),
    canDo: frozenCopy(CAN_DO),
    cannotDo: frozenCopy(CANNOT_DO),
    rejectedDirections: frozenCopy(REJECTED_DIRECTIONS),
    spendApprovalRequired: frozenCopy(SPEND_APPROVAL_REQUIRED),
    verbs: frozenCopy(CANONICAL_VERBS),
    packProviders: Object.freeze(registeredPacks),
    ...(resolvedContentPack ? { contentPack: frozenCopy(resolvedContentPack) } : {}),
    ...(resolvedFor3d ? { for3d: frozenCopy(resolvedFor3d) } : {}),
    ...(Array.isArray(plugins) ? { plugins: frozenCopy(plugins) } : {}),
    runtimeHints: Object.freeze({
      ffmpegConfigured: hasEnvSignal(safeEnv, ['FFMPEG']),
      cudaErbConfigured: hasEnvSignal(safeEnv, ['BEIMING_NVCC']),
      localPaintConfigured: hasEnvSignal(safeEnv, ['BEIMING_PAINT_LOCAL_URL', 'COMFY_URL']),
    }),
  });
}

/**
 * 构建 L0 路由视图（?view=router），硬约束 estimateTokens(JSON.stringify(router)) < 1,500。
 */
export function buildCapabilitiesRouter(capsInput = null) {
  const caps = capsInput?.format === CAPABILITIES_FORMAT ? capsInput : buildCapabilities(capsInput ?? {});

  const modeMap = {};
  for (const mode of RENDER_MODES) modeMap[mode] = [];
  for (const b of caps.backends) {
    if (!modeMap[b.renderMode]) modeMap[b.renderMode] = [];
    modeMap[b.renderMode].push(b.available ? b.id : `${b.id}(spi)`);
  }

  const router = {
    format: CAPABILITIES_FORMAT,
    view: 'router',
    positioning: caps.positioning,
    renderModes: modeMap,
    domains: Object.fromEntries(caps.domains.map((d) => [d.id, d.keyCapabilities])),
    cannotDo: caps.cannotDo.map((c) => `${c.id}: ${c.refusalCode}`),
    rejectedDirections: {
      nonCommercialAudioWeights286: ['TangoFlux', 'HunyuanVideo-Foley', 'ThinkSound', 'MMAudio'],
      negativeOpts283: ['Kuwahara Compute+SMEM', 'WP0.4 retain', 'WP1.1 merge', 'WP5'],
    },
    spendApprovalRequired: {
      policy: caps.spendApprovalRequired.policy,
      humanOnly: caps.spendApprovalRequired.humanOnly,
      mcpExposed: caps.spendApprovalRequired.mcpExposed,
      refusalCode: caps.spendApprovalRequired.refusalCode,
    },
    verbs: caps.verbs,
    recipes: STANDARD_RECIPES,
    packProviders: [...caps.packProviders],
    ...(caps.contentPack ? { contentPack: frozenCopy(caps.contentPack) } : {}),
    ...(caps.for3d ? {
      for3d: Object.freeze({
        available: Boolean(caps.for3d.available),
        runtime: caps.for3d.runtime,
        cli: caps.for3d.cli,
        mcp: caps.for3d.mcp,
      }),
    } : {}),
    nextStep: 'index.search(query, { ns, backends, costBand }) -> index.get(id, { sections }) -> compile -> probe -> run -> inspect',
  };

  const tokensOf = () => estimateTokens(JSON.stringify(router));
  if (tokensOf() >= ROUTER_TOKEN_LIMIT) {
    delete router.nextStep;
  }
  if (tokensOf() >= ROUTER_TOKEN_LIMIT && router.contentPack) {
    // 优先收敛 contentPack 非摘要字段，再按需裁剪注入后端与 packProviders，避免单字段膨胀误清路由枚举。
    const cp = router.contentPack;
    router.contentPack = Object.freeze({
      package: cp.package,
      installed: cp.installed,
      status: cp.status,
      version: cp.version,
      counts: cp.counts,
    });
  }
  if (tokensOf() >= ROUTER_TOKEN_LIMIT) {
    // 硬预算兜底：优先收起注入后端枚举（保留规范后端），再按需裁剪 packProviders，严守 < 1,500 tok。
    const isInjected = (entry) => !CANONICAL_BACKEND_IDS.includes(entry.replace(/\(spi\)$/, ''));
    let omitted = 0;
    for (const entries of Object.values(modeMap)) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (tokensOf() < ROUTER_TOKEN_LIMIT) break;
        if (!isInjected(entries[i])) continue;
        entries.splice(i, 1);
        router.renderModesOmitted = omitted += 1;
      }
    }
  }
  if (tokensOf() >= ROUTER_TOKEN_LIMIT && router.packProviders.length > 0) {
    let packOmitted = 0;
    while (router.packProviders.length > 0 && tokensOf() >= ROUTER_TOKEN_LIMIT) {
      router.packProviders.pop();
      router.packProvidersOmitted = packOmitted += 1;
    }
  }
  Object.freeze(router.packProviders);
  return Object.freeze(router);
}
