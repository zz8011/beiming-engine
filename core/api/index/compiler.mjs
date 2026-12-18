// 北冥引擎 · 三层编译索引聚合器（OSS 技术卡 + capabilities/1.0 + 配方 + 资产/先验 + 外部 PackProvider）。
// 仅通过 node:fs 读取卡元数据 JSON，零向 beiming/* 的静态代码依赖，并严格剔除 grade === 'L0' 条目。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { buildCapabilities, canonicalBackendId } from '../capabilities.mjs';
import { VALID_COST_BANDS, VALID_NAMESPACES } from './bm25.mjs';
import { truncateToTokens } from './tokenizer.mjs';

const VALID_NS_SET = new Set(VALID_NAMESPACES);
const VALID_COST_SET = new Set(VALID_COST_BANDS);
const ALLOWED_GRADES = new Set(['L1', 'L2']);
const HIDDEN_CARD_KINDS = new Set(['mechanism']);
const HIGH_STATUS_LEVELS = new Set(['reproduced', 'measured', 'shipped']);

const ALL_CANONICAL_BACKENDS = Object.freeze([
  'beiming-webgpu', 'beiming-page', 'beiming-r3d', 'beiming-pt', 'beiming-vork', 'beiming-core-pt', 'ext.blender',
]);

const LIVES_IN_BACKEND_MAP = new Map([
  [`source${':'}three`, ['beiming-webgpu', 'beiming-page']],
  [`source${':'}blender`, ['ext.blender']],
  ['comp', ['beiming-webgpu', 'beiming-page', 'beiming-r3d', 'ext.blender']],
  ['bake', ['ext.blender', 'beiming-webgpu']],
  ['data', [...ALL_CANONICAL_BACKENDS]],
]);

const builtEntry = (id, ns, title, summary, backends, costBand, notWhen, tags, appliesWhen, sections) => Object.freeze({
  id, ns, title, summary, backends, grade: 'L2', costBand, notWhen, tags, appliesWhen, sections,
});

export const BUILTIN_RECIPES = Object.freeze([
  builtEntry(
    'recipe:kinetic-title-10s', 'recipe',
    '动态排版片头短片 10s / Kinetic Title Opener 10s',
    '10 秒 24fps 纯代码动态排版片头，结合片名卡、事件节拍包络、四级泛光与响度母带，零外部资产即可出片。',
    ['beiming-webgpu', 'beiming-page'], 'low',
    ['需要写实光线追踪玻璃折射或复杂角色骨骼表演'],
    ['recipe', 'kinetic', 'title', 'opener', 'shortfilm', '片头', '动态排版', '标题', '10s'],
    ['快速验证短片管线、片头字幕或品牌标版 10-15s 成片'],
    {
      params: { durationSec: 10, fps: 24, size: [1280, 720], targetLufs: -14, cards: ['overlay.title', 'time.cut-grid', 'post.bloom', 'audio.master'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1280, 720], fps: '24/1', frames: 240 }, shots: [{ id: 's1', in: 0, out: 240, backend: 'webgpu', module: 'overlay.title.mjs', colorRef: 'srgb' }], audio: { mode: 'auto', loudness: -14, truePeak: -1 } },
      pitfalls: ['片名像素框须校验边界留白 >= 6%', '音频母带真峰值不可超过 -1 dBTP'],
      examples: ['compile -> preview(frames=4) -> render(out="title-10s.mp4") -> inspect'],
    },
  ),
  builtEntry(
    'recipe:hero-prop-turntable-12s', 'recipe',
    '硬表面道具环绕转台 12s / Hero Prop beiming-for3D+HullYeah Turntable 12s',
    '12 秒工业硬表面道具展示短片：beiming-for3D 水密实体 -> HullYeah 拓扑 UV -> 摄影棚布光 + 环绕转台运镜 + 分屏标注。',
    ['beiming-webgpu', 'ext.blender'], 'mid',
    ['需要柔体布料解算或有机人物面部微表情'],
    ['recipe', 'prop', 'turntable', 'for3d', 'hullyeah', 'orbit', 'studio', '道具', '转台', '环绕', '硬表面'],
    ['展示参数化 CAD 机械件、装备道具或工业设计多视角转台'],
    {
      params: { durationSec: 12, fps: 24, orbitTurns: 1, keyLightIntensity: 1.4, cards: ['asset.for3d', 'asset.glb-bridge', 'camera.orbit', 'light.studio', 'overlay.anchored'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 288 }, shots: [{ id: 'turntable', in: 0, out: 288, backend: 'webgpu', module: 'asset.for3d.mjs', colorRef: 'srgb' }] },
      pitfalls: ['循环转台切勿重复首尾同一角度帧', '缺失零件需先通过 asset.bbox-proxy 核验包围盒让位'],
      examples: ['for3d.build -> hullyeah.prep -> compile -> preview -> render'],
    },
  ),
  builtEntry(
    'recipe:stylized-ink-voyage-15s', 'recipe',
    '水墨风格化镜头短片 15s / Stylized Ink & Height-Fog Voyage 15s',
    '15 秒三镜连贯风格化短片：解析指数高度雾 + AO 缝隙墨线勾边 + 细线像素守恒 + 样条运镜 + ACES 终混调色。',
    ['beiming-webgpu', 'beiming-r3d'], 'mid',
    ['追求照片级物理全局光照路径追踪'],
    ['recipe', 'stylized', 'ink', 'fog', 'spline', 'voyage', '水墨', '风格化', '高度雾', '墨线', '样条运镜'],
    ['制作国风/赛璐珞/概念短片、需要清晰墨线轮廓与层次雾气'],
    {
      params: { durationSec: 15, fps: 24, fogDensity: 0.035, minLinePx: 1.25, cards: ['atmo.height-fog', 'mat.ao-ink', 'shade.thin-line', 'camera.spline', 'post.grade-cl'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 360 }, shots: [{ id: 'establish', in: 0, out: 120, backend: 'webgpu', module: 'atmo.height-fog.mjs', colorRef: 'srgb' }, { id: 'glide', in: 120, out: 264, backend: 'webgpu', module: 'shade.thin-line.mjs', colorRef: 'srgb' }, { id: 'resolve', in: 264, out: 360, backend: 'webgpu', module: 'overlay.title.mjs', colorRef: 'srgb' }] },
      pitfalls: ['远景细线必须启用 shade.thin-line 防止亚像素闪烁', '高度雾在水平视线角必须使用解析积分而非固定步长'],
      examples: ['index.search("墨线 高度雾") -> compile -> preview -> patch -> render'],
    },
  ),
  builtEntry(
    'recipe:pathtrace-product-reveal-12s', 'recipe',
    '路径追踪产品揭示短片 12s / Pathtrace Studio Reveal 12s',
    '12 秒离线物理路径追踪短片：beiming-pt / ext.blender 渲染高反光金属与倒角高光，配合低成本 WebGPU 快速预演。',
    ['beiming-pt', 'beiming-core-pt', 'ext.blender'], 'high',
    ['无独立 GPU 或需要 10 秒内极速出终片'],
    ['recipe', 'pathtrace', 'raytrace', 'reveal', 'cycles', 'blender', 'studio', '路径追踪', '光追', '产品揭示'],
    ['需要物理反射、软阴影、着色倒角与高质量金属电镀质感'],
    {
      params: { durationSec: 12, fps: 24, samples: 64, denoise: 'oidn', cards: ['light.studio', 'mat.bevel-node', 'camera.drift', 'post.grade-cl'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 288 }, shots: [{ id: 'reveal', in: 0, out: 288, backend: 'pathtrace', module: 'light.studio.mjs', colorRef: 'srgb' }] },
      pitfalls: ['先以 beiming-webgpu 跑 4 帧 preview 锁构图，确认后再切 pathtrace 终渲', '检查 BEIMING_PT_BIN 或 ext.blender 就绪状态'],
      examples: ['preview(backend="beiming-webgpu") -> patch(backend="beiming-pt") -> render'],
    },
  ),
  builtEntry(
    'recipe:beat-synced-montage-15s', 'recipe',
    '节拍卡点与拟音混剪 15s / Beat-Synced Montage & ERB Foley 15s',
    '15 秒强节奏卡点混剪：resolve_sfx + audio-lock + 程序化鼓组生成拍点网格，切镜与镜头震动精确锁定整数帧。',
    ['beiming-webgpu', 'beiming-page'], 'low',
    ['长对白叙事片或无节拍自由慢镜'],
    ['recipe', 'beat', 'montage', 'foley', 'sfx', 'drums', 'cut', '节拍', '卡点', '混剪', '拟音', '鼓点'],
    ['需要硬切精准踩拍、事件音效零漂移同步的 10-15s 快节奏短片'],
    {
      params: { durationSec: 15, fps: 24, bpm: 120, cards: ['audio.drums', 'audio.event-mix', 'audio.master', 'time.cut-grid', 'camera.shake'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1280, 720], fps: '24/1', frames: 360 }, shots: [{ id: 'beat-a', in: 0, out: 120, backend: 'webgpu', module: 'audio.drums.mjs', colorRef: 'srgb' }, { id: 'beat-b', in: 120, out: 240, backend: 'webgpu', module: 'audio.event-mix.mjs', colorRef: 'srgb' }, { id: 'beat-c', in: 240, out: 360, backend: 'webgpu', module: 'time.cut-grid.mjs', colorRef: 'srgb' }], audio: { mode: 'auto', loudness: -14 } },
      pitfalls: ['音频切点使用 frameToSample 有理数精确换算，禁止浮点累加漂移', '混音后必须过 BS.1770 响度与真峰值门禁'],
      examples: ['audio-lock -> resolve_sfx -> compile -> render -> inspect(audio)'],
    },
  ),
  builtEntry(
    'recipe:multi-pass-vfx-teaser-12s', 'recipe',
    '多通道体积光与冲击波预告 12s / Multi-Pass Volumetric & Lens-FX Teaser 12s',
    '12 秒高动态特效预告片：阴影体积光束 + 冲击波环形折射拖影 + 发光体点光池 + 后期事件时间轴状态机。',
    ['beiming-webgpu', 'beiming-vork'], 'mid',
    ['纯 2D 扁平信息图或低算力纯 CPU 环境'],
    ['recipe', 'vfx', 'volumetric', 'lens', 'shockwave', 'teaser', '体积光', '冲击波', '特效', '预告'],
    ['制作高冲击力镜头、能量爆发、体素/体积光束与多通道合成预告'],
    {
      params: { durationSec: 12, fps: 24, bloomStrength: 0.45, shockwavePeakFrame: 144, cards: ['post.volumetric', 'post.lens-fx', 'light.emit-pool', 'fx.post-state', 'post.bloom'] },
      blueprint: { irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 288 }, shots: [{ id: 'impact', in: 0, out: 288, backend: 'webgpu', module: 'post.volumetric.mjs', colorRef: 'srgb' }] },
      pitfalls: ['fx.post-state 须保持无状态纯函数，保证乱序抽帧逐位一致', '所有强度归零时 lens-fx 须满足严格恒等直通'],
      examples: ['compile -> preview(frames=6) -> inspect(exposure) -> render'],
    },
  ),
]);

export const BUILTIN_ASSETS = Object.freeze([
  builtEntry(
    'asset:for3d-manifold-prop', 'asset',
    'beiming-for3D 参数化水密实体道具管道 (#505)',
    '通过 for3D-Pipe 声明式代码构建水密 3D CAD 实体，一键导出 GLB/STEP/STL/3MF 与四视图工程蓝图。',
    ['beiming-webgpu', 'ext.blender'], 'low', ['需要雕刻级有机生物角色模型'],
    ['asset', 'for3d', 'manifold', 'cad', 'glb', 'step', 'stl', '水密', '建模', '实体', '参数化'],
    ['以代码精确生成工业道具、机械装配或几何结构件'],
    {
      params: { format: 'glb', units: 'meters', watertight: true, previewViews: 4 },
      blueprint: { tool: 'for3d', output: ['prop.glb', 'prop.step', 'four-view.png'] },
      pitfalls: ['必须验证右手 Y 向上米制坐标系', '导出后通过 glb-bridge 校验节点命名'],
      examples: ['asset.for3d@1 -> asset.glb-bridge@1'],
    },
  ),
  builtEntry(
    'asset:hullyeah-retopo-uv', 'asset',
    'HullYeah 网格修复、四边重拓扑与 UV/物理管线 (#514)',
    '自动修复非流形孔洞与法线翻转，生成四边重拓扑、自动 UV 贴图集与刚体凸包碰撞体，为材质绘制与仿真就绪。',
    ['beiming-webgpu', 'ext.blender'], 'mid', ['已是干净低面数参数化网格且无需 UV 展开'],
    ['asset', 'hullyeah', 'repair', 'retopo', 'quad', 'uv', 'physics', '重拓扑', '修复', '碰撞体'],
    ['导入外部扫描/AI 生成网格需清洗拓扑、重展 UV 或生成碰撞体'],
    {
      params: { targetQuadCount: 8000, uvPaddingPx: 4, convexHull: true },
      blueprint: { stage: ['repair', 'quad-retopo', 'uv-pack', 'physics-hull'] },
      pitfalls: ['UV 岛间距过小会在 Mipmap 级别引发渗色', '重拓扑后需重跑包围盒契约核验'],
      examples: ['hullyeah.repair -> hullyeah.retopo -> potemkin.paint'],
    },
  ),
  builtEntry(
    'asset:potemkin-pbr-atlas', 'asset',
    'Potemkin3D 多视图绘制、本征 PBR 与 KTX2 贴图集 (#515)',
    '从多视图图像反投影合成反照率/粗糙度/金属度本征 PBR 贴图，打包 KTX2 贴图集并经投影 Critic 核验接缝与渗色。',
    ['beiming-webgpu', 'ext.blender'], 'mid', ['纯程序化无 UV 材质库已满足需求'],
    ['asset', 'potemkin', 'paint', 'pbr', 'ktx2', 'atlas', 'texture', 'critic', '贴图', '绘制', '材质'],
    ['为英雄道具生成多视图一致 PBR 材质并做投影质量守卫'],
    {
      params: { resolution: 2048, protectHero: true, format: 'ktx2', criticPass: true },
      blueprint: { stage: ['multiview-paint', 'intrinsic-pbr', 'consolidate', 'ktx2-pack', 'projection-critic'] },
      pitfalls: ['主视角 idx=0 默认开启 hero 保护防止剪影渗色误削', '付费云端绘制须人工 CLI 审批（D08/#518）'],
      examples: ['paint.cli -> consolidate(protectHero=true) -> projection-critic'],
    },
  ),
  builtEntry(
    'asset:resolve-sfx-lock', 'asset',
    '五层音频解析与 Audio-Lock 锁定管线 (#470/#284)',
    '按 audio-lock 哈希锁定音频素材与节拍网格，整合 resolve_sfx、core-bne、程序化鼓组与 ERB/CUDA 拟音，拒绝非商用权重。',
    ['beiming-webgpu', 'beiming-page', 'ext.blender'], 'low', ['完全静音的视觉单元测试'],
    ['asset', 'audio', 'sfx', 'foley', 'erb', 'cuda', 'lock', 'bne', '拟音', '音效', '配乐'],
    ['需要确定性可复现配乐、拟音与节拍锁定音轨'],
    {
      params: { sampleRate: 48000, channels: 2, targetLufs: -14, truePeakDbtp: -1, offlineOnly: true },
      blueprint: { packages: ['packages/audio/audio-lock.mjs', 'packages/audio/resolve-sfx.mjs', 'packages/audio/core-bne.mjs'] },
      pitfalls: ['严禁引入 #286 否决的 4 个非商用权重（TangoFlux/HunyuanVideo-Foley/ThinkSound/MMAudio）'],
      examples: ['resolve_sfx -> audio-lock -> master(-14 LUFS)'],
    },
  ),
]);

export const BUILTIN_PRIORS = Object.freeze([
  builtEntry(
    'prior:ink-edge-clarity', 'prior',
    '墨线轮廓清晰度与细线能量守恒先验',
    '风格化镜头中保持主轮廓线宽 1.2-2.0px，远距细丝必须启用像素覆盖率守恒淡出以杜绝摩尔纹与闪断。',
    ['beiming-webgpu', 'beiming-r3d'], 'low', ['纯写实无描边照片风格'],
    ['prior', 'ink', 'outline', 'thinline', 'lod', '墨线', '细线', '抗锯齿', '摩尔纹'],
    ['配置墨线渲染、线框工程图或细长几何镜头'],
    {
      params: { minLinePx: 1.2, maxEdgeDensity: 0.18, aoInkBlend: [0.35, 0.75] },
      blueprint: { pairCards: ['mat.ao-ink@1', 'shade.thin-line@1', 'shade.px-lod@1'] },
      pitfalls: ['不要在低分辨率预览时把线宽硬编码为世界单位'],
      examples: ['检查 inspect 边缘密度后微调 aoInkBlend'],
    },
  ),
  builtEntry(
    'prior:audio-lufs-truepeak', 'prior',
    '成片响度 -14 LUFS 与帧采样零漂移先验',
    '短片混音统一以 48kHz 立体声交付，综合响度锚定 -14 LUFS、真峰值 <= -1 dBTP，用有理数 frameToSample 对齐拍点。',
    ['beiming-webgpu', 'beiming-page', 'ext.blender'], 'low', ['院线影院 -24 LUFS 专用母版'],
    ['prior', 'audio', 'lufs', 'bs1770', 'truepeak', 'master', 'sync', '响度', '母带', '峰值'],
    ['所有含配乐/音效的 10-15s 短片交付前混音检查'],
    {
      params: { sampleRate: 48000, targetLufs: -14, maxTruePeakDbtp: -1.0, maxOnsetDriftMs: 12 },
      blueprint: { check: 'packages/audio/master + inspect(audio)' },
      pitfalls: ['script 模式未合成 PCM 时 render 会 Fail-Closed 报 ENV_AUDIO_UNRENDERED'],
      examples: ['master(audio, { targetLufs: -14 }) -> inspect'],
    },
  ),
  builtEntry(
    'prior:projection-critic-qa', 'prior',
    'Layer-A / L1-L4 与多视图投影 Critic 验收先验',
    '先过 Layer-A 静态契约与 4 帧低成本 preview 曝光/构图核验，再推进全量终渲与 L1-L4 像素/音频/投影一致性验收。',
    ['beiming-webgpu', 'beiming-page', 'ext.blender'], 'low', ['单函数纯数学微基准'],
    ['prior', 'qa', 'verify', 'critic', 'projection', 'layer-a', 'exposure', '审片', '质检', '验收'],
    ['Agent 自主导演闭环或 3D 贴图回投质检'],
    {
      params: { previewFrames: 4, previewScale: 0.25, maxClippedWhiteRatio: 0.08, maxDeadBlackRatio: 0.85 },
      blueprint: { sequence: ['compile', 'preview(scale=0.25)', 'inspect', 'patch', 'render', 'diff'] },
      pitfalls: ['切勿跳过 preview 直接全分辨率离线光追渲染'],
      examples: ['preview(frames=4, scale=0.25) -> inspect -> render'],
    },
  ),
  builtEntry(
    'prior:frame-determinism-seed', 'prior',
    '无状态乱序抽帧逐位一致与显式种子先验',
    '所有粒子、随机扰动与后期状态必须由镜头 seed 与整数帧号纯函数推导，保证任意乱序/分片并发渲染结果逐位一致。',
    [...ALL_CANONICAL_BACKENDS], 'low', ['一次性探索性草稿'],
    ['prior', 'determinism', 'seed', 'bake', 'shard', '确定性', '种子', '烘焙', '时间线'],
    ['多 Worker 分片渲染或跨后端回归比对'],
    {
      params: { statelessFrameEval: true, requireExplicitSeed: true, bakeHistorySystems: true },
      blueprint: { pairCards: ['time.seeded@1', 'time.bake@1', 'fx.post-state@1'] },
      pitfalls: ['有历史积分状态的系统必须先用 time.bake 烘焙为只读表再进渲染器'],
      examples: ['time.seeded -> time.bake -> multi-shard render'],
    },
  ),
]);

function inferCardBackends(livesIn) {
  const out = new Set();
  for (const tag of Array.isArray(livesIn) ? livesIn : []) {
    const mapped = LIVES_IN_BACKEND_MAP.get(tag);
    if (mapped) for (const b of mapped) out.add(b);
  }
  return out.size > 0 ? [...out] : ['beiming-webgpu', 'beiming-page'];
}

function inferCardCostBand(card, backends) {
  const costs = Array.isArray(card.cost) ? card.cost.map((c) => c?.msPerFrame).filter(Number.isFinite) : [];
  if (costs.length > 0) {
    const minMs = Math.min(...costs);
    return minMs <= 4 ? 'low' : (minMs <= 16 ? 'mid' : 'high');
  }
  if (backends.length === 1 && backends[0] === 'ext.blender') return 'high';
  return backends.includes('beiming-page') ? 'low' : 'mid';
}

function inferCardGrade(card) {
  const levels = Array.isArray(card.status) ? card.status.map((s) => s?.level) : [];
  return levels.some((lvl) => HIGH_STATUS_LEVELS.has(lvl)) ? 'L2' : 'L1';
}

function compactCardParams(params) {
  if (!params || typeof params !== 'object') return {};
  const out = {};
  for (const [key, def] of Object.entries(params)) {
    out[key] = def && typeof def === 'object'
      ? { type: def.type ?? typeof def.default, default: def.default, ...(def.range ? { range: def.range } : {}), ...(def.unit ? { unit: def.unit } : {}) }
      : { default: def };
  }
  return out;
}

/** 从 OSS 仓库的 beiming/cards 目录以纯 JSON 方式读取可见技术卡。 */
export function loadCardsFromRoot(root) {
  if (!root || typeof root !== 'string') return [];
  const cardsDir = path.join(root, 'beiming', 'cards');
  if (!fs.existsSync(cardsDir)) return [];
  const files = fs.readdirSync(cardsDir, { recursive: true })
    .filter((rel) => typeof rel === 'string' && rel.endsWith('card.json'))
    .sort();
  const cards = [];
  for (const rel of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(cardsDir, rel), 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') cards.push(parsed);
    } catch (err) {
      void err;
    }
  }
  return cards;
}

export function normalizeCardEntry(card) {
  if (!card || typeof card !== 'object' || typeof card.id !== 'string') return null;
  const visible = card.visibleToAgent ?? card.visible_to_agent ?? !HIDDEN_CARD_KINDS.has(card.kind);
  if (!visible || card.ext?.['registry.candidate'] === true || card.ext?.['registry.deprecated'] === true) return null;

  const backends = inferCardBackends(card.livesIn);
  const major = String(card.version ?? '1.0.0').split('.')[0];
  const notWhen = Array.isArray(card.conditions?.notWhen) ? card.conditions.notWhen.map(String).slice(0, 4) : [];
  const appliesWhen = Array.isArray(card.conditions?.appliesWhen) ? card.conditions.appliesWhen.map(String).slice(0, 4) : [];

  return {
    id: card.id,
    ns: 'card',
    title: String(card.title ?? card.id),
    summary: truncateToTokens(card.intent || card.title || card.id, 85),
    backends,
    grade: inferCardGrade(card),
    costBand: inferCardCostBand(card, backends),
    notWhen,
    appliesWhen,
    tags: [String(card.kind ?? ''), ...card.id.split(/[.-]/), ...(Array.isArray(card.livesIn) ? card.livesIn : [])].filter(Boolean),
    body: [...Object.keys(card.params ?? {}), card.verify?.selftest ?? ''].join(' '),
    sections: {
      params: compactCardParams(card.params),
      blueprint: { cardRef: `${card.id}@${major}`, kind: card.kind, livesIn: card.livesIn ?? [], ports: card.ports ?? {} },
      pitfalls: { notWhen, appliesWhen, verify: card.verify?.selftest ?? '', ...(Array.isArray(card.pitfalls) ? { list: card.pitfalls } : {}) },
      examples: {
        cardRef: `${card.id}@${major}`,
        sampleParams: Object.fromEntries(Object.entries(card.params ?? {}).slice(0, 6).map(([k, v]) => [k, v?.default ?? null])),
      },
    },
  };
}

export function compileCapabilityEntries(caps) {
  const entries = [];
  for (const domain of caps.domains) {
    entries.push({
      id: `cap:domain:${domain.id}`, ns: 'capability', title: `${domain.title} (${domain.id})`,
      summary: truncateToTokens(domain.summary, 85), backends: [...ALL_CANONICAL_BACKENDS], grade: 'L2', costBand: 'low',
      notWhen: [], appliesWhen: domain.keyCapabilities, tags: ['capability', 'domain', domain.id, ...domain.keyCapabilities], body: domain.summary,
      sections: {
        params: { domain: domain.id, keyCapabilities: domain.keyCapabilities },
        blueprint: { capabilities: caps.canDo.filter((c) => c.domain === domain.id) },
        pitfalls: { cannotDo: caps.cannotDo.map((c) => `${c.id}: ${c.summary}`) },
        examples: { query: `index.search("${domain.id}", { ns: "capability" })` },
      },
    });
  }
  for (const backend of caps.backends) {
    entries.push({
      id: `cap:backend:${backend.id}`, ns: 'capability', title: `${backend.id} (${backend.renderMode}) · ${backend.title}`,
      summary: truncateToTokens(`${backend.title}；模式 ${backend.renderMode}，档位 ${backend.qualityTier}，硬件 ${backend.hardware}。`, 85),
      backends: [backend.id], grade: backend.builtin ? 'L2' : 'L1', costBand: VALID_COST_SET.has(backend.costBand) ? backend.costBand : 'mid',
      notWhen: backend.builtin ? [] : ['未安装或未注册对应 SPI 外部适配器'],
      appliesWhen: [backend.renderMode, backend.qualityTier, ...backend.aov],
      tags: ['capability', 'backend', backend.id, backend.renderMode, backend.hardware, ...backend.aov],
      body: `${backend.title} ${backend.status} ${backend.sceneQuery.join(' ')}`,
      sections: {
        params: { id: backend.id, renderMode: backend.renderMode, hardware: backend.hardware, aov: backend.aov, sceneQuery: backend.sceneQuery },
        blueprint: { shotBackend: backend.id, status: backend.status },
        pitfalls: { adapterRequired: !backend.builtin, costBand: backend.costBand },
        examples: { compile: `compile({ shots: [{ backend: "${backend.id}" }] })` },
      },
    });
  }
  entries.push({
    id: 'cap:boundaries', ns: 'capability', title: '北冥能力边界、诚实拒答、已否决路线与付费审批 (capabilities/1.0)',
    summary: truncateToTokens('声明 cannotDo 领域边界、#286 四项非商用音频权重与 #283 四项负优化否决清单，以及 D08/#518 人工付费审批门禁。', 85),
    backends: [...ALL_CANONICAL_BACKENDS], grade: 'L2', costBand: 'low',
    notWhen: caps.cannotDo.map((c) => c.id),
    appliesWhen: ['确认系统不能做什么、排查拒绝码或检查付费审批策略'],
    tags: ['capability', 'boundary', 'cannotdo', 'refusal', 'rejected', 'spend', 'd08', '518', '286', '283', 'tangoflux', 'mmaudio', 'kuwahara', '边界', '拒绝', '审批'],
    body: [...caps.cannotDo.map((c) => `${c.id} ${c.refusalCode} ${c.summary}`), ...caps.rejectedDirections.map((r) => `${r.id} ${r.issue} ${r.reason}`)].join(' '),
    sections: {
      params: { spendApprovalRequired: caps.spendApprovalRequired },
      blueprint: { cannotDo: caps.cannotDo },
      pitfalls: { rejectedDirections: caps.rejectedDirections },
      examples: { routerView: 'GET /capabilities?view=router' },
    },
  });
  return entries;
}

/** 归一化外部 PackProvider 条目；严格剔除 grade === 'L0'（或非法 grade）条目。 */
export function normalizeExternalEntry(raw, providerId = 'external') {
  if (!raw || typeof raw !== 'object') return { entry: null, excludedL0: false };
  const grade = String(raw.grade ?? 'L1').toUpperCase();
  if (grade === 'L0' || !ALLOWED_GRADES.has(grade)) return { entry: null, excludedL0: true };
  const rawId = raw.id ?? raw.ref;
  if (typeof rawId !== 'string' || !rawId.trim()) return { entry: null, excludedL0: false };

  const ns = VALID_NS_SET.has(raw.ns) ? raw.ns : 'asset';
  const costBand = VALID_COST_SET.has(raw.costBand) ? raw.costBand : 'mid';
  const backends = Array.isArray(raw.backends) ? raw.backends.map(String).filter(Boolean).map(canonicalBackendId).filter(Boolean) : ['beiming-webgpu'];
  const title = String(raw.title ?? rawId);
  const notWhen = Array.isArray(raw.notWhen) ? raw.notWhen.map(String).slice(0, 4) : [];
  const tags = [...new Set([providerId, ns, ...(Array.isArray(raw.tags) ? raw.tags.map(String) : []), ...(raw.domain ? [String(raw.domain)] : []), ...(raw.intent ? [String(raw.intent)] : [])].filter(Boolean))];

  return {
    excludedL0: false,
    entry: {
      id: rawId.trim(), ns, title,
      summary: truncateToTokens(raw.summary ?? raw.intent ?? raw.description ?? title, 85),
      backends, grade, costBand, notWhen,
      appliesWhen: Array.isArray(raw.appliesWhen) ? raw.appliesWhen.map(String) : [],
      tags, body: String(raw.body ?? raw.description ?? ''),
      sections: {
        params: raw.sections?.params ?? raw.params ?? {},
        blueprint: raw.sections?.blueprint ?? { ref: rawId.trim(), providerId, backends },
        pitfalls: raw.sections?.pitfalls ?? { notWhen },
        examples: raw.sections?.examples ?? { resolve: { ref: rawId.trim(), backend: backends[0] ?? 'beiming-webgpu' } },
      },
    },
  };
}

const unwrapProviderList = (p) => (!p ? [] : (typeof p.list === 'function' ? p.list() : (Array.isArray(p) ? p : [p])));
const extractEntryArray = (r) => (Array.isArray(r) ? r : (r && typeof r === 'object' && Array.isArray(r.items) ? r.items : []));
const isThenable = (v) => v !== null && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function';

/** 编译全量索引条目：同步收集 OSS 卡、capabilities/1.0、内置配方/资产/先验及同步 PackProvider。 */
export function compileIndexSources({
  root = null, capabilities = null, env = {}, backends = null,
  packProviders = null, cards = null, recipes = null, assets = null, priors = null,
} = {}) {
  const providerList = unwrapProviderList(packProviders);
  const caps = capabilities?.format === 'capabilities/1.0'
    ? capabilities
    : buildCapabilities({ root, env, backends, packs: providerList });

  const byId = new Map();
  let excludedL0Count = 0;

  const ingest = (entry) => {
    if (!entry || !entry.id) return;
    if (!ALLOWED_GRADES.has(entry.grade)) { excludedL0Count += 1; return; }
    byId.set(entry.id, entry);
  };

  for (const capEntry of compileCapabilityEntries(caps)) ingest(capEntry);
  for (const item of [...BUILTIN_RECIPES, ...BUILTIN_ASSETS, ...BUILTIN_PRIORS]) ingest(item);
  for (const card of Array.isArray(cards) ? cards : loadCardsFromRoot(root)) {
    const normalized = normalizeCardEntry(card);
    if (normalized) ingest(normalized);
  }
  for (const customList of [recipes, assets, priors]) {
    if (!Array.isArray(customList)) continue;
    for (const raw of customList) {
      const { entry, excludedL0 } = normalizeExternalEntry(raw, 'custom');
      if (excludedL0) excludedL0Count += 1;
      if (entry) ingest(entry);
    }
  }

  const pendingProviders = [];
  const providerErrors = [];
  for (const provider of providerList) {
    if (!provider || typeof provider !== 'object') continue;
    const providerId = String(provider.id ?? 'pack');
    let rawResult = null;
    try {
      if (typeof provider.exportIndexEntries === 'function') rawResult = provider.exportIndexEntries();
      else if (typeof provider.search === 'function') rawResult = provider.search({});
    } catch (err) {
      providerErrors.push({ providerId, error: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (isThenable(rawResult)) {
      // P1-1：在 Promise 创建处立即挂载 rejection handler，确保调用方延迟调用（甚至不调用）
      // ready() 时也不会触发 unhandledRejection 崩掉进程；原始 rejection 仍由 ready()
      // 的 Promise.allSettled 按既有故障隔离契约捕获并保留诊断信息。
      const promise = Promise.resolve(rawResult);
      promise.catch((err) => {
        providerErrors.push({ providerId, error: err instanceof Error ? err.message : String(err) });
      });
      pendingProviders.push({ providerId, promise });
      continue;
    }
    if (rawResult && typeof rawResult === 'object' && !Array.isArray(rawResult) && typeof rawResult.error === 'string' && rawResult.error) {
      providerErrors.push({ providerId, error: rawResult.error });
    }
    for (const raw of extractEntryArray(rawResult)) {
      const { entry, excludedL0 } = normalizeExternalEntry(raw, providerId);
      if (excludedL0) excludedL0Count += 1;
      if (entry) ingest(entry);
    }
  }

  return {
    capabilities: caps, byId, excludedL0Count, pendingProviders, providerErrors,
    providerIds: providerList.map((p) => String(p?.id ?? '')).filter(Boolean),
    ingestBatch(rawList, providerId) {
      let added = 0;
      let droppedL0 = 0;
      if (rawList && typeof rawList === 'object' && !Array.isArray(rawList) && typeof rawList.error === 'string' && rawList.error) {
        providerErrors.push({ providerId, error: rawList.error });
      }
      for (const raw of extractEntryArray(rawList)) {
        const { entry, excludedL0 } = normalizeExternalEntry(raw, providerId);
        if (excludedL0) droppedL0 += 1;
        if (entry) { byId.set(entry.id, entry); added += 1; }
      }
      return { added, droppedL0 };
    },
  };
}
