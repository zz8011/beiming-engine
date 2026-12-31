// 北冥引擎 · 增量编译依赖分析与保守失效（Fail-Closed）契约
// 规则：未显式声明纯局部时钟（dependencies.clock === 'local'）或存在全局时间 / 前序状态 / 共享资产 / 随机流 / 音频 / 全局参数耦合的镜头，
// 一律保守失效（宁可重算，绝不静默复用脏缓存）。
// 页面经 timeline.js 直接 import 本模块：这里不能出现任何 Node 内置依赖（node:crypto 会让浏览器端整张模块图解析失败），
// 摘要用 engine/core/hash.js 的纯 JS SHA-256，与 node:crypto 逐位相同。
import { sha256Hex } from '../core/hash.js';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isTextList = v => Array.isArray(v) && v.every(x => typeof x === 'string');

export const CLOCK_DOMAINS = ['local', 'global'];
export const DEPENDENCY_FIELDS = ['clock', 'priorState', 'sharedAssets', 'randomStream', 'audio', 'globalParams', 'overlayIsolated'];

/** 键排序后的确定性 JSON 序列化（与 timeline.js 的 stableStringify 同一规范）。 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isObj(value)) {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const GLOBAL_TIME_PARAM_RE = /^[$_]?(?:t|tg|time|globalTime|globalT)$/i;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

function paramIsRead(body, name) {
  const esc = escapeRe(name);
  const exprRe = new RegExp(`(?:^|[=(,+\\-*\\/%?:\\[\\{!~&|^]|\\breturn\\s+|=>\\s*)\\s*(?<![\\w$])${esc}(?![\\w$])(?!\\s*[:=](?!=))`);
  if (exprRe.test(body)) return true;
  const tmplRe = new RegExp(`\\$\\{[^}]*(?<![\\w$])${esc}(?![\\w$])`);
  return tmplRe.test(body);
}

/**
 * 轻量静态审计：检测镜头源码是否在 update(...) 中读取全局时间 t。
 * 覆盖 function update(...)、方法简写 update(...) {、箭头函数 update: (...) => / update = (...) => 与模板插值 ${t}。
 * 命中或无法识别 update 签名时一律 Fail-Closed 返回 usesGlobalTime: true，防止 film.json 误标 local 导致静默脏缓存命中。
 */
export function auditShotSourceClock(sourceCode) {
  if (typeof sourceCode !== 'string' || !sourceCode.trim()) {
    return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  }
  const stripped = sourceCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');
  const reasons = [];

  // 收集所有已知形式的 update 定义（函数声明、函数表达式、箭头函数、对象/类方法简写），避免误匹配调用点 foo.update(...)
  const sigPatterns = [
    /(?:async\s+)?function\s+update\s*\(([^)]*)\)\s*\{/g,
    /(?<![\w$.])update\s*[:=]\s*(?:async\s*)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\(([^)]*)\)\s*\{/g,
    /(?<![\w$.])update\s*[:=]\s*(?:async\s*)?\(([^)]*)\)\s*=>/g,
    /(?<![\w$.])update\s*[:=]\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g,
    /(?<![\w$.])(?:async\s+)?update\s*\(([^)]*)\)\s*\{/g,
  ];
  const seenOffsets = new Set();
  let matchedUpdate = false;
  let unparsedParam = false;

  for (const re of sigPatterns) {
    for (const m of stripped.matchAll(re)) {
      if (seenOffsets.has(m.index)) continue;
      seenOffsets.add(m.index);
      matchedUpdate = true;
      const rawParams = (m[1] ?? '').trim();
      const body = stripped.slice(m.index + m[0].length);
      if (!rawParams) continue;
      const params = rawParams.split(',').map(p => p.split('=')[0].trim());
      if (params.some(p => !IDENT_RE.test(p))) {
        unparsedParam = true;
        continue;
      }
      const globalCandidates = [];
      if (params.length === 1) {
        if (GLOBAL_TIME_PARAM_RE.test(params[0])) globalCandidates.push(params[0]);
      } else {
        globalCandidates.push(params[1]);
        if (GLOBAL_TIME_PARAM_RE.test(params[0])) globalCandidates.push(params[0]);
      }
      for (const tName of new Set(globalCandidates)) {
        if (paramIsRead(body, tName)) {
          reasons.push(`update() reads global time parameter '${tName}'`);
        }
      }
    }
  }

  if (/\buTime\.value\s*=\s*[$_]?t(?![\w$])/.test(stripped)) reasons.push('shader uniform uTime bound to global t');
  if (/\bparams\s*=\s*\{[^}]*[,{\s][$_]?t\s*[,}]/.test(stripped)) reasons.push('render params pass global t');

  if ((!matchedUpdate || unparsedParam) && reasons.length === 0) {
    return { usesGlobalTime: true, reason: 'unparsed-update', reasons: ['unparsed-update'] };
  }
  return { usesGlobalTime: reasons.length > 0, ...(reasons.length > 0 ? { reason: reasons[0] } : {}), reasons };
}

/**
 * 解析镜头的有效依赖契约（Fail-Closed 默认值）。
 * 未声明时默认 clock='global'、randomStream='global'、audio=true（若片含音频/节拍）、globalParams=true、overlayIsolated=false。
 */
export function resolveShotDependencies(film, shotId, context = {}) {
  const shots = Array.isArray(film?.shots) ? film.shots : [];
  const idx = shots.findIndex(s => s?.id === shotId);
  if (idx < 0) return null;
  const s = shots[idx];
  const raw = isObj(s.dependencies) ? s.dependencies : {};
  const transition = s.transition ?? 'cut';
  const sequential = s.evaluation === 'sequential' || transition === 'continuous' || transition === 'dissolve';

  // 前序状态：sequential / continuous / dissolve 强制依赖前序镜头；否则按显式声明。
  // 声明写错（类型不对、镜头 id 不存在）或漏写都按「依赖全部前序镜头」算：少算一个依赖就会静默复用脏缓存，多算只是多重渲。
  let priorState = false;
  let priorShots = [];
  const allPrior = () => shots.slice(0, idx).map(x => x.id);
  const declared = isTextList(raw.priorState) ? [...new Set(raw.priorState)] : null;
  if (sequential || raw.priorState === true || (raw.priorState !== undefined && raw.priorState !== false && !declared)) {
    priorState = true;
    priorShots = allPrior();
  } else if (declared?.length > 0) {
    priorState = true;
    priorShots = declared.every(pid => shots.some(x => x?.id === pid)) ? declared : allPrior();
  }

  // 时钟域：默认 Fail-Closed = 'global'；仅当显式声明 'local' 且无前序状态耦合且通过源码审计时允许 'local'
  // 若调用方传入了 shotSources，但对应镜头源码缺失/不可读，一律 fail-closed 视为 usesGlobalTime=true
  const hasShotSources = isObj(context.shotSources);
  const declaredLocal = raw.clock === 'local';
  let sourceAudit = { usesGlobalTime: false, reasons: [] };
  if (hasShotSources) {
    const src = context.shotSources[shotId];
    if (typeof src === 'string' && src.trim()) {
      sourceAudit = auditShotSourceClock(src);
    } else if (declaredLocal) {
      sourceAudit = { usesGlobalTime: true, reason: 'missing-shot-source', reasons: ['missing-shot-source'] };
    }
  }
  const clock = (declaredLocal && !priorState && !sourceAudit.usesGlobalTime) ? 'local' : 'global';

  // 共享资产：显式声明或继承作品级 assets
  const sharedAssets = Array.isArray(raw.sharedAssets)
    ? [...new Set(raw.sharedAssets.map(String))].sort()
    : (Array.isArray(film?.assets) ? [...new Set(film.assets.map(String))].sort() : []);

  // 随机流：未声明时默认 'global'（受全局位置或片级 seed 约束）
  let randomStream = 'global';
  if (raw.randomStream === 'local') randomStream = 'local';
  else if (isObj(raw.randomStream) && raw.randomStream.seed !== undefined) randomStream = { seed: raw.randomStream.seed };

  // 音频包络 / 节拍依赖：未显式置 false 且作品有音频/节拍/事件音频时默认 true
  const hasAudioMeta = Boolean(film?.audio || film?.tempo || film?.timeline || (film?.events ?? []).some(e => e?.audio || e?.beat));
  const audio = raw.audio === false ? false : (Array.isArray(raw.audio) ? [...raw.audio].map(String).sort() : (raw.audio === true || hasAudioMeta));

  // 全局参数（曝光 / 配色 / 画风锁定）：未显式置 false 时默认 true
  const globalParams = raw.globalParams === false
    ? false
    : (Array.isArray(raw.globalParams) ? [...raw.globalParams].map(String).sort() : true);

  // 叠加层隔离（字幕/价格/文案独立合成快速路径）：必须显式声明 true
  const overlayIsolated = raw.overlayIsolated === true;

  return {
    clock,
    declaredClock: raw.clock ?? 'undeclared',
    sourceAudit,
    priorState,
    priorShots,
    sharedAssets,
    randomStream,
    audio,
    globalParams,
    overlayIsolated,
  };
}

function collectQaRangesForShot(film, s, localMode) {
  const qa = film?.qa;
  if (!isObj(qa)) return [];
  const out = [];
  for (const list of ['intentional', 'holds', 'blackouts', 'flashes']) {
    if (!Array.isArray(qa[list])) continue;
    for (const it of qa[list]) {
      if (!isObj(it)) continue;
      const a = Number.isInteger(it.from) ? it.from : it.in;
      const b = Number.isInteger(it.to) ? it.to : it.out;
      if (!Number.isInteger(a) || !Number.isInteger(b)) continue;
      if (a < s.out && b > s.in) {
        const lo = Math.max(a, s.in), hi = Math.min(b, s.out);
        out.push(localMode ? [list, lo - s.in, hi - s.in] : [list, lo, hi]);
      }
    }
  }
  if (Array.isArray(qa.waivers)) {
    for (const w of qa.waivers) {
      if (!isObj(w) || !Array.isArray(w.frames) || w.frames.length !== 2) continue;
      const [a, b] = w.frames;
      if (Number.isInteger(a) && Number.isInteger(b) && a < s.out && b > s.in) {
        const lo = Math.max(a, s.in), hi = Math.min(b, s.out);
        out.push(localMode ? ['qa.waivers', lo - s.in, hi - s.in] : ['qa.waivers', lo, hi]);
      }
    }
  }
  return out.sort((x, y) => x[1] - y[1] || x[2] - y[2] || x[0].localeCompare(y[0]));
}

function extractOverlayPayload(film, s, localMode) {
  const shotPrefix = `${s.id}-`;
  const filmTexts = Array.isArray(film?.texts)
    ? film.texts.filter(t => t?.shot === s.id || String(t?.id ?? '').startsWith(shotPrefix) || !t?.shot)
    : [];
  const overlayEvents = (film?.events ?? [])
    .filter(e => e?.shot === s.id && (e?.domain === 'overlay' || e?.domain === 'text' || e?.layer === 'overlay'))
    .map(e => localMode
      ? { ...e, frame: e.frame - s.in, end: e.end === undefined ? undefined : e.end - s.in }
      : { ...e })
    .sort((a, b) => a.frame - b.frame || String(a.id).localeCompare(String(b.id)));
  return {
    shotOverlay: s.overlay ?? null,
    subtitles: s.subtitles ?? null,
    prices: s.prices ?? null,
    texts: filmTexts,
    overlayEvents,
  };
}

/**
 * 一次顶层调用内的镜头签名器：每个镜头只算一次，前序镜头只带定长 SHA-256 摘要（摘要里已含它的前序），
 * 顺序镜头链的耗时与体积都是 O(N)。前序若嵌完整签名原文会逐镜翻倍（12 个顺序镜头约 10 MB），不能那么写。
 * 记忆只活在一次调用里：跨调用留着会读到改过的片。
 */
function createSigner(film, context) {
  const shots = Array.isArray(film?.shots) ? film.shots : [];
  const memo = new Map();
  const sign = (shotId, visiting) => {
    if (memo.has(shotId)) return memo.get(shotId);
    const s = shots.find(x => x?.id === shotId);
    if (!s) return null;
    const o = film?.output ?? {};
    const deps = resolveShotDependencies(film, shotId, context);
    const localMode = deps.clock === 'local';

    // 若 overlayIsolated=true，base 层剥离纯叠加层字段，交由 overlay 层独立签名
    const { in: _in, out: _out, actorClockOrigin, overlay: _ov, subtitles: _sub, prices: _pr, ...baseFields } = s;
    const shotFields = deps.overlayIsolated ? baseFields : { ...baseFields, overlay: _ov, subtitles: _sub, prices: _pr };

    const origins = isObj(actorClockOrigin)
      ? Object.fromEntries(Object.entries(actorClockOrigin).map(([k, f]) => [k, localMode ? f - s.in : f]))
      : undefined;

    const events = (film?.events ?? [])
      .filter(e => e?.shot === s.id && !(deps.overlayIsolated && (e?.domain === 'overlay' || e?.domain === 'text' || e?.layer === 'overlay')))
      .map(e => localMode
        ? { ...e, frame: e.frame - s.in, end: e.end === undefined ? undefined : e.end - s.in }
        : { ...e })
      .sort((a, b) => a.frame - b.frame || String(a.id).localeCompare(String(b.id)));

    const ranges = collectQaRangesForShot(film, s, localMode);

    // 前序镜头的定长摘要；声明成环（A 的前序写了 B、B 又写 A）时停在这里，并将 truncated 向上传播禁止祖先记忆化
    const priorDigests = [];
    let truncated = false;
    if (deps.priorState && deps.priorShots.length > 0) {
      visiting.add(shotId);
      for (const pid of deps.priorShots) {
        const prev = visiting.has(pid) ? null : sign(pid, visiting);
        if (prev) {
          priorDigests.push([pid, prev.digest]);
          if (prev.truncated) truncated = true;
        } else {
          truncated = true;
        }
      }
      visiting.delete(shotId);
    }

    // 共享资产哈希绑定
    const assetHashes = isObj(context.assetHashes) ? context.assetHashes : null;
    const sharedAssetBindings = deps.sharedAssets.length > 0
      ? deps.sharedAssets.map(a => [a, assetHashes ? (assetHashes[a] ?? null) : null])
      : (assetHashes ? Object.entries(assetHashes).sort(([a], [b]) => a.localeCompare(b)) : undefined);

    // 随机流绑定
    const randomBinding = deps.randomStream === 'local'
      ? { mode: 'local', seed: s.seed ?? null }
      : (isObj(deps.randomStream)
        ? { mode: 'seed', seed: deps.randomStream.seed }
        : { mode: 'global', in: s.in, out: s.out, filmSeed: context.seed ?? film?.seed ?? null });

    // 音频包络/节拍绑定
    const audioBinding = deps.audio === false ? undefined : {
      scope: deps.audio,
      audio: film?.audio ?? null,
      tempo: film?.tempo ?? null,
      timeline: film?.timeline ?? null,
      digest: context.audioDigest ?? null,
    };

    // 全局参数（曝光/配色/画风）绑定
    const globalParamsBinding = deps.globalParams === false ? undefined : {
      scope: deps.globalParams,
      style: film?.style ?? null,
      globalParams: film?.globalParams ?? null,
      runtime: context.globalParams ?? null,
    };

    // 叠加层载荷前移至 sign() 内计算，并纳入顶层 film.fonts；未隔离时并入 base 单一真源（同步进 digest / priorDigests / shotSignature）
    const overlayPayload = {
      ...extractOverlayPayload(film, s, localMode),
      fonts: film?.fonts ?? null,
      fontsDigest: context.fontsDigest ?? null,
      overlayAssetDigest: context.overlayAssetDigest ?? null,
    };
    const overlayRaw = stableJson(overlayPayload);

    const raw = stableJson({
      sigVersion: 2,
      clock: deps.clock,
      fps: o.fps,
      width: o.width,
      height: o.height,
      length: s.out - s.in,
      ...(localMode ? {} : { globalIn: s.in, globalOut: s.out }),
      shot: shotFields,
      ...(localMode ? { originsLocal: origins } : { originsGlobal: origins }),
      events,
      ranges,
      priorDigests,
      sharedAssets: sharedAssetBindings,
      randomStream: randomBinding,
      audio: audioBinding,
      globalParams: globalParamsBinding,
      ...(deps.overlayIsolated ? {} : { overlay: overlayPayload }),
    });
    const entry = { shot: s, raw, overlayRaw, digest: sha256Hex(raw), deps, truncated };
    // 被环截断（含上游子调用截断）的结果取决于从哪个镜头进来，不能留给别的入口复用
    if (!truncated) memo.set(shotId, entry);
    return entry;
  };
  return { film, context, sign };
}

/**
 * 单镜的依赖感知签名原文（JSON 文本，前序镜头以定长摘要出现）。默认 Fail-Closed：
 * 仅当镜头显式声明纯局部时钟（且无前序耦合与全局时间源码读取）时，才剥离全局 in/out 偏移。
 * 没有这个镜头返回 null。
 */
export function computeShotSignature(film, shotId, context = {}) {
  return createSigner(film, context).sign(shotId, new Set())?.raw ?? null;
}

/**
 * 分层缓存签名：区分 base（3D/相机/材质/灯光/时钟）与 overlay（字幕/价格/文案/字体），
 * 未显式声明 overlayIsolated 时默认把 overlay 并入 base（Fail-Closed，与 priorDigests 单一真源一致）。
 */
function layerSignatures(signer, shotId) {
  const entry = signer.sign(shotId, new Set());
  if (!entry) return null;
  const { film } = signer;
  const { raw: baseRaw, overlayRaw, digest: base, deps } = entry;
  const overlay = sha256Hex(overlayRaw);
  const composite = sha256Hex(`${base}|${overlay}|${film?.output?.width ?? 0}x${film?.output?.height ?? 0}@${film?.output?.fps ?? 0}`);
  return { base, overlay, composite, deps, baseRaw, overlayRaw };
}

export function shotLayerSignatures(film, shotId, context = {}) {
  return layerSignatures(createSigner(film, context), shotId);
}

/** 计算整片增量依赖摘要（供 build.mjs / frames.mjs 纳入缓存键）：整片共用一份签名记忆，镜头数再多也只各算一次。 */
export function filmIncrementalDigest(film, context = {}) {
  const signer = createSigner(film, context);
  return (Array.isArray(film?.shots) ? film.shots : []).map(s => {
    const sig = layerSignatures(signer, s.id);
    return { id: s.id, clock: sig.deps.clock, overlayIsolated: sig.deps.overlayIsolated, base: sig.base, overlay: sig.overlay, composite: sig.composite };
  });
}

/** 对比改稿前后两版 film，输出分层失效计划（整镜重渲 / 仅叠加层重合成 / 完全复用）。 */
export function planIncrementalInvalidation(beforeFilm, afterFilm, beforeCtx = {}, afterCtx = beforeCtx) {
  const beforeSigner = createSigner(beforeFilm, beforeCtx);
  const afterSigner = createSigner(afterFilm, afterCtx);
  const beforeMap = new Map((beforeFilm?.shots ?? []).map(s => [s.id, layerSignatures(beforeSigner, s.id)]));
  const reusedShots = [];
  const overlayOnlyShots = [];
  const fullRebuildShots = [];
  const details = [];

  for (const s of afterFilm?.shots ?? []) {
    const prev = beforeMap.get(s.id);
    const next = layerSignatures(afterSigner, s.id);
    let action = 'full-rebuild';
    let reason = 'new-shot';
    if (prev) {
      if (prev.composite === next.composite) {
        action = 'reuse';
        reason = 'unchanged';
      } else if (next.deps.overlayIsolated && prev.base === next.base && prev.overlay !== next.overlay) {
        action = 'overlay-only';
        reason = 'overlay-changed';
      } else {
        action = 'full-rebuild';
        reason = prev.deps.clock === 'global' || next.deps.clock === 'global' ? 'base-or-global-clock-changed' : 'base-changed';
      }
    }
    if (action === 'reuse') reusedShots.push(s.id);
    else if (action === 'overlay-only') overlayOnlyShots.push(s.id);
    else fullRebuildShots.push(s.id);
    details.push({ id: s.id, frames: s.out - s.in, action, reason, clock: next.deps.clock, overlayIsolated: next.deps.overlayIsolated });
  }

  return {
    reusedShots,
    overlayOnlyShots,
    fullRebuildShots,
    invalidatedShots: [...overlayOnlyShots, ...fullRebuildShots],
    details,
  };
}
