// 北冥引擎 · 零外部依赖双语分词、轻量同义词扩展与统一 Token 估算（UTF-8 字节 ÷ 3.5 向上取整）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

export const BYTES_PER_TOKEN = 3.5;

/**
 * 统一 Token 估算口径：字符串按原文、其他值按 JSON 序列化后，取 UTF-8 字节数 ÷ 3.5 向上取整。
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  if (text.length === 0) return 0;
  return Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN);
}

/**
 * 按 Unicode 码点安全截断文本，确保不劈裂代理对且结果满足 estimateTokens(out) <= maxTokens。
 */
export function truncateToTokens(value, maxTokens, suffix = '…') {
  const text = String(value ?? '');
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return '';
  if (estimateTokens(text) <= maxTokens) return text;
  const chars = Array.from(text);
  const suf = estimateTokens(suffix) < maxTokens ? suffix : '';
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${chars.slice(0, mid).join('')}${suf}`;
    if (estimateTokens(candidate) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${chars.slice(0, lo).join('')}${suf}` : '';
}

/**
 * 面向代码动画 / 3D 建模 / 渲染 / 音频 / 质检的轻量中英双语等价同义词组。
 */
export const BILINGUAL_SYNONYM_GROUPS = Object.freeze([
  ['雾', '高度雾', '雾气', '大气', 'fog', 'mist', 'haze', 'atmosphere', 'atmo'],
  ['墨线', '勾线', '描边', '轮廓', '水墨', '卡通', 'ink', 'outline', 'contour', 'edge', 'cel', 'stylized'],
  ['泛光', '辉光', '光晕', 'bloom', 'glow', 'flare'],
  ['体积光', '光柱', '光束', '薄霭', 'volumetric', 'godray', 'shaft'],
  ['运镜', '相机', '镜头', '机位', '取景', 'camera', 'cam', 'framing', 'shot'],
  ['环绕', '转台', '旋转', 'orbit', 'turntable', 'spin'],
  ['样条', '曲线', '缓推', '推轨', 'spline', 'dolly', 'drift', 'track'],
  ['震动', '抖动', '冲量', 'shake', 'impulse', 'jolt'],
  ['拟音', '音效', '音频', '配乐', '声音', 'foley', 'sfx', 'erb', 'audio', 'sound', 'music'],
  ['响度', '母带', '混音', '峰值', 'loudness', 'lufs', 'master', 'mix', 'bs1770', 'truepeak'],
  ['节拍', '拍点', '卡点', '节奏', '起音', '鼓点', '鼓组', 'beat', 'onset', 'rhythm', 'drum', 'drums', 'cut', 'bpm'],
  ['几何', '建模', '水密', '实体', '参数化', 'forma', 'manifold', 'cad', 'mesh', 'geometry', 'glb', 'stl', 'solid'],
  ['倒角', '硬表面', '原语', '放样', 'bevel', 'chamfer', 'hardsurface', 'primitive', 'superloft'],
  ['重拓扑', '拓扑', '修复', '碰撞体', 'retopo', 'quad', 'repair', 'uv', 'atlas', 'physics', 'hullyeah'],
  ['贴图', '绘制', '材质', '着色', '质感', 'paint', 'texture', 'pbr', 'material', 'shading', 'ktx2', 'potemkin', 'albedo'],
  ['光栅', '实时', '渲染', 'raster', 'webgpu', 'tsl', 'realtime', 'render'],
  ['路径追踪', '光追', '离屏', 'pathtrace', 'pathtracing', 'raytrace', 'pt', 'cycles', 'blender'],
  ['原生', '体素', 'raea', 'vork', 'native'],
  ['片名', '标题', '字幕', '排版', '标注', '分屏', '光标', 'title', 'kinetic', 'subtitle', 'caption', 'overlay', 'panel', 'layout', 'cursor'],
  ['拼装', '装配', '爆炸', '排程', 'assembly', 'explode', 'schedule'],
  ['粒子', '特效', '拖影', '折射', '冲击波', 'particle', 'vfx', 'trail', 'lens', 'shockwave', 'fx'],
  ['布光', '灯光', '光源', '摄影棚', '发光', 'light', 'lighting', 'studio', 'emit'],
  ['调色', '色彩', '显色', '显示变换', '颗粒', '暗角', 'aces', 'grade', 'color', 'display', 'hdr', 'finish'],
  ['时间线', '烘焙', '种子', '包络', '旁白', '事件', 'timeline', 'bake', 'seed', 'envelope', 'narration', 'event'],
  ['审片', '质检', '验收', '门禁', '核验', '投影', 'qa', 'verify', 'critic', 'gate', 'projection', 'inspect', 'diff'],
  ['编码', '交付', '成片', '视频', 'encode', 'deliver', 'mp4', 'video', 'faststart'],
  ['配方', '蓝图', '模板', '短片', '混剪', '预告', 'recipe', 'blueprint', 'template', 'shortfilm', 'montage', 'teaser'],
  ['边界', '拒绝', '审批', '能力', '预算', '护栏', 'boundary', 'refusal', 'capability', 'capabilities', 'spend', 'cannot', 'guard'],
  ['细线', '像素', '抗锯齿', '摩尔纹', 'lod', 'thinline', 'coverage', 'pixel'],
]);

const SYNONYM_MAP = (() => {
  const map = new Map();
  for (const group of BILINGUAL_SYNONYM_GROUPS) {
    for (const raw of group) {
      const key = raw.toLowerCase();
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      for (const peer of group) {
        const normalized = peer.toLowerCase();
        if (normalized !== key) set.add(normalized);
      }
    }
  }
  return map;
})();

const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g;

/** 轻量确定性英文词干归一，零外部依赖。 */
export function stemAscii(token) {
  const w = String(token ?? '').toLowerCase();
  if (w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('ed') && w.length > 4 && !w.endsWith('eed')) return w.slice(0, -2);
  if (/(?:ses|xes|ches|shes)$/.test(w) && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

function addWeight(map, term, weight) {
  if (!term) return;
  const prev = map.get(term) ?? 0;
  if (weight > prev) map.set(term, weight);
}

/**
 * 双语分词并附带权重：直接命中词权重 1.0，同义词扩展权重 0.55。
 * - ASCII：按 camelCase 与非字母数字拆词，输出小写原词与轻词干；
 * - CJK：输出单字 unigram、双字 bigram 与短词组（<= 4 字）。
 */
export function tokenizeWithWeights(input, { expandSynonyms = true, includeBigrams = true, synonymWeight = 0.55 } = {}) {
  const raw = String(input ?? '');
  const weights = new Map();
  if (!raw.trim()) return weights;

  const primary = new Set();
  const camelExpanded = raw.replace(CAMEL_SPLIT_RE, '$1 $2');
  const asciiMatches = camelExpanded.match(ASCII_TOKEN_RE) ?? [];
  for (const part of asciiMatches) {
    const low = part.toLowerCase();
    primary.add(low);
    addWeight(weights, low, 1.0);
    const stemmed = stemAscii(low);
    if (stemmed !== low && stemmed.length >= 2) {
      primary.add(stemmed);
      addWeight(weights, stemmed, 0.92);
    }
  }

  const cjkRuns = raw.match(CJK_RUN_RE) ?? [];
  for (const run of cjkRuns) {
    const chars = Array.from(run);
    if (chars.length <= 4) {
      primary.add(run);
      addWeight(weights, run, 1.0);
    }
    for (let i = 0; i < chars.length; i += 1) {
      const uni = chars[i];
      primary.add(uni);
      addWeight(weights, uni, 0.85);
      if (includeBigrams && i + 1 < chars.length) {
        const bi = chars[i] + chars[i + 1];
        primary.add(bi);
        addWeight(weights, bi, 1.0);
      }
      if (includeBigrams && i + 2 < chars.length) {
        const tri = chars[i] + chars[i + 1] + chars[i + 2];
        if (SYNONYM_MAP.has(tri)) {
          primary.add(tri);
          addWeight(weights, tri, 1.0);
        }
      }
      if (includeBigrams && i + 3 < chars.length) {
        const quad = chars[i] + chars[i + 1] + chars[i + 2] + chars[i + 3];
        if (SYNONYM_MAP.has(quad)) {
          primary.add(quad);
          addWeight(weights, quad, 1.0);
        }
      }
    }
  }

  if (expandSynonyms) {
    for (const term of primary) {
      const peers = SYNONYM_MAP.get(term);
      if (!peers) continue;
      for (const peer of peers) {
        addWeight(weights, peer, synonymWeight);
        const peerStem = stemAscii(peer);
        if (peerStem !== peer) addWeight(weights, peerStem, synonymWeight * 0.9);
      }
    }
  }

  return weights;
}

/** 返回去重且顺序稳定的分词数组。 */
export function tokenize(input, options = {}) {
  return [...tokenizeWithWeights(input, options).keys()];
}
