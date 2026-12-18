// P0 防自嗨双轨计分器（轨道 A 机器缺陷清零率 + 过程指标）与真实人类 review reject 驳回理由聚合。
// 明确标定：轨道 A 仅托住技术地板（闸门），不可当作审美优化目标；审美与导演意图以轨道 B 独立盲选为准。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { redactLocalPaths, toPosix } from './paths.mjs';
import { normalizeDecision } from './review.mjs';

export const CANONICAL_DEFECTS = Object.freeze([
  'flatFrame',
  'crushedBlack',
  'blownHighlight',
  'outsideFrame',
  'lowVisible',
  'smallArea',
  'lowFgBgContrast',
  'belowGround',
  'nearClip',
  'textOutside',
]);

export const TRACK_A_CALIBRATION = Object.freeze({
  role: 'floor-gate',
  weight: 0.5,
  note: '机器指标仅作为技术底线闸门（托住地板），不可作为审美优化目标；审美与导演意图以轨道 B 盲选为准。',
});

export const REJECT_THRESHOLD = 30;

const round = (v, digits = 4) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(digits)) : null);

function isBox(b) {
  return Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] <= b[2] && b[1] <= b[3];
}

function boxesOverlap(a, b) {
  if (!isBox(a) || !isBox(b)) return false;
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function normalizeWarningCode(item) {
  if (typeof item === 'string') return item.trim();
  if (item && typeof item === 'object' && typeof item.code === 'string') return item.code.trim();
  return null;
}

function readStats(meta) {
  const s = meta?.stats;
  if (!s || typeof s !== 'object') return null;
  const luma = s.luma && typeof s.luma === 'object' ? s.luma : s;
  return {
    p1: typeof luma.p1 === 'number' ? luma.p1 : null,
    p50: typeof luma.p50 === 'number' ? luma.p50 : null,
    p99: typeof luma.p99 === 'number' ? luma.p99 : null,
    clipLow: typeof s.clipLow === 'number' ? s.clipLow : null,
    clipHigh: typeof s.clipHigh === 'number' ? s.clipHigh : null,
    dynamicRangeStops: typeof s.dynamicRangeStops === 'number' ? s.dynamicRangeStops : null,
  };
}

function heroEntitiesOf(meta) {
  const list = Array.isArray(meta?.entities) ? meta.entities : [];
  const heroes = list.filter((e) => e?.role === 'hero');
  return heroes.length ? heroes : list;
}

function entityMargins(entity, size) {
  if (Array.isArray(entity?.margins) && entity.margins.length === 4 && entity.margins.every(Number.isFinite)) {
    return entity.margins;
  }
  if (isBox(entity?.bbox2d) && Array.isArray(size) && size.length === 2 && size[0] > 0 && size[1] > 0) {
    const [x0, y0, x1, y1] = entity.bbox2d;
    const [w, h] = size;
    return [x0 / w, y0 / h, (w - x1) / w, (h - y1) / h];
  }
  return null;
}

function entityMinMargin(entity, size) {
  const m = entityMargins(entity, size);
  if (m) return Math.min(...m);
  if (typeof entity?.minMargin === 'number' && Number.isFinite(entity.minMargin)) return entity.minMargin;
  return null;
}

/** 从单帧 probe 返回中提取规范机器缺陷集合与阈值违例列表。 */
export function extractFrameDefects(probeResp, task = {}) {
  const defects = new Set();
  const thresholdViolations = [];
  const meta = probeResp?.meta ?? {};
  const preview = probeResp?.preview ?? {};
  const size = Array.isArray(meta.size) && meta.size.length === 2
    ? meta.size
    : (Number.isFinite(preview.width) && Number.isFinite(preview.height) ? [preview.width, preview.height] : null);

  if (preview.flat === true || meta.flat === true) defects.add('flatFrame');

  if (Array.isArray(meta.warnings)) {
    for (const w of meta.warnings) {
      const code = normalizeWarningCode(w);
      if (code) defects.add(code);
    }
  }

  const entities = Array.isArray(meta.entities) ? meta.entities : [];
  for (const e of entities) {
    if (e?.outsideFrame === true || (typeof e?.minMargin === 'number' && e.minMargin < 0)) defects.add('outsideFrame');
    if (typeof e?.visible === 'number' && e.visible < 0.5) defects.add('lowVisible');
    if (typeof e?.pxArea === 'number' && e.pxArea < 0.001) defects.add('smallArea');
    if (e?.fgBgLumaContrast?.lowContrast === true) defects.add('lowFgBgContrast');
    if (e?.belowGround === true || (typeof e?.belowGround === 'number' && e.belowGround > 0)) defects.add('belowGround');
    if (e?.nearClip === true) defects.add('nearClip');
    if (Array.isArray(e?.flags)) {
      for (const f of e.flags) {
        if (f === 'small') defects.add('smallArea');
        else if (typeof f === 'string') defects.add(f);
      }
    }
  }

  const texts = Array.isArray(meta.texts) ? meta.texts : [];
  const heroes = heroEntitiesOf(meta);
  for (const t of texts) {
    if (t?.outside === true) defects.add('textOutside');
    if (Array.isArray(t?.overlaps) && t.overlaps.length > 0) defects.add('textOverlapHero');
    if (isBox(t?.bbox2d) && size) {
      const [x0, y0, x1, y1] = t.bbox2d;
      if (x0 < 0 || y0 < 0 || x1 > size[0] || y1 > size[1]) defects.add('textOutside');
      for (const h of heroes) {
        if (isBox(h?.bbox2d) && boxesOverlap(t.bbox2d, h.bbox2d)) {
          defects.add('textOverlapHero');
        }
      }
    }
  }

  // 兼容 meta.probes（对象或数组）与 meta.ext['scene.probes'] 几何探针格式
  const rawProbes = meta.probes ?? meta.ext?.['scene.probes'];
  if (Array.isArray(rawProbes)) {
    for (const p of rawProbes) {
      if (p?.kind === 'probe.ground' && Array.isArray(p.items) && p.items.length > 0) defects.add('belowGround');
      if (p?.kind === 'probe.near-clip' && Array.isArray(p.items) && p.items.length > 0) defects.add('nearClip');
    }
  } else if (rawProbes && typeof rawProbes === 'object') {
    if ((Array.isArray(rawProbes.belowGround) && rawProbes.belowGround.length > 0) || rawProbes.belowGround === true) defects.add('belowGround');
    if ((Array.isArray(rawProbes.nearClip) && rawProbes.nearClip.length > 0) || rawProbes.nearClip === true) defects.add('nearClip');
  }

  // 题目级附加阈值与反作弊护栏（防删除 inspect / entities / texts 逃避体检）
  const th = task.thresholds ?? {};
  if (th.requireSpatial === true && meta.tier !== 'spatial') {
    thresholdViolations.push({ rule: 'requireSpatial', actual: meta.tier ?? 'pixel', limit: 'spatial' });
  }
  const totalEntities = Number.isInteger(meta.entityCount)
    ? meta.entityCount
    : (Number.isInteger(meta.totalEntities) ? meta.totalEntities : entities.length);
  if (typeof th.minEntityCount === 'number' && totalEntities < th.minEntityCount) {
    thresholdViolations.push({ rule: 'minEntityCount', actual: totalEntities, limit: th.minEntityCount });
  }
  const totalTexts = Number.isInteger(meta.textCount)
    ? meta.textCount
    : (Number.isInteger(meta.totalTexts) ? meta.totalTexts : texts.length);
  if (typeof th.minTextCount === 'number' && totalTexts < th.minTextCount) {
    thresholdViolations.push({ rule: 'minTextCount', actual: totalTexts, limit: th.minTextCount });
  }
  const stats = readStats(meta);
  if (stats) {
    if (typeof th.maxClipLow === 'number' && typeof stats.clipLow === 'number' && stats.clipLow > th.maxClipLow) {
      defects.add('crushedBlack');
      thresholdViolations.push({ rule: 'maxClipLow', actual: round(stats.clipLow), limit: th.maxClipLow });
    }
    if (typeof th.maxClipHigh === 'number' && typeof stats.clipHigh === 'number' && stats.clipHigh > th.maxClipHigh) {
      defects.add('blownHighlight');
      thresholdViolations.push({ rule: 'maxClipHigh', actual: round(stats.clipHigh), limit: th.maxClipHigh });
    }
  }
  for (const h of heroes) {
    const minM = entityMinMargin(h, size);
    if (typeof th.minHeroMargin === 'number' && minM !== null && minM < th.minHeroMargin) {
      thresholdViolations.push({ rule: 'minHeroMargin', entity: h.name, actual: round(minM), limit: th.minHeroMargin });
    }
    if (typeof th.minHeroPxArea === 'number' && typeof h.pxArea === 'number' && h.pxArea < th.minHeroPxArea) {
      thresholdViolations.push({ rule: 'minHeroPxArea', entity: h.name, actual: round(h.pxArea), limit: th.minHeroPxArea });
    }
    if (typeof th.maxHeroPxArea === 'number' && typeof h.pxArea === 'number' && h.pxArea > th.maxHeroPxArea) {
      thresholdViolations.push({ rule: 'maxHeroPxArea', entity: h.name, actual: round(h.pxArea), limit: th.maxHeroPxArea });
    }
    if (typeof th.minHeroVisible === 'number' && typeof h.visible === 'number' && h.visible < th.minHeroVisible) {
      thresholdViolations.push({ rule: 'minHeroVisible', entity: h.name, actual: round(h.visible), limit: th.minHeroVisible });
    }
    if (typeof th.minHeroContrastRatio === 'number' && typeof h?.fgBgLumaContrast?.contrastRatio === 'number'
      && h.fgBgLumaContrast.contrastRatio < th.minHeroContrastRatio) {
      defects.add('lowFgBgContrast');
      thresholdViolations.push({ rule: 'minHeroContrastRatio', entity: h.name, actual: round(h.fgBgLumaContrast.contrastRatio), limit: th.minHeroContrastRatio });
    }
  }
  if (typeof th.minTextMargin === 'number' && size) {
    for (const t of texts) {
      if (!isBox(t?.bbox2d)) continue;
      const [x0, y0, x1, y1] = t.bbox2d;
      const minM = Math.min(x0 / size[0], y0 / size[1], (size[0] - x1) / size[0], (size[1] - y1) / size[1]);
      if (minM < th.minTextMargin) {
        thresholdViolations.push({ rule: 'minTextMargin', textId: t.id ?? null, actual: round(minM), limit: th.minTextMargin });
      }
    }
  }

  return {
    frame: probeResp?.frame ?? meta.frame ?? 0,
    tier: meta.tier ?? 'pixel',
    defects: [...defects].sort(),
    thresholdViolations,
    stats,
  };
}

/** 汇总一道题全部检查帧的轨道 A 机器缺陷判定结果。 */
export function evaluateTaskDefects(probeResponses, task = {}) {
  const rawList = (Array.isArray(probeResponses) ? probeResponses : [probeResponses]).filter(Boolean);
  const frames = rawList.map((resp) => extractFrameDefects(resp, task));

  const forbidden = new Set(
    Array.isArray(task.forbiddenDefects) && task.forbiddenDefects.length
      ? task.forbiddenDefects
      : CANONICAL_DEFECTS,
  );
  const allDetected = new Set();
  const allViolations = [];
  for (const fr of frames) {
    for (const d of fr.defects) allDetected.add(d);
    for (const v of fr.thresholdViolations) allViolations.push({ frame: fr.frame, ...v });
  }
  if (task.thresholds?.requireMotion === true && rawList.length >= 2) {
    const hashes = rawList.map((r) => r?.preview?.sha256).filter(Boolean);
    if (hashes.length >= 2 && new Set(hashes).size < 2) {
      allViolations.push({ frame: null, rule: 'requireMotion', actual: 1, limit: 2 });
    }
  }

  const remainingDefects = [...allDetected].filter((d) => forbidden.has(d)).sort();
  const defectsCleared = Object.fromEntries(
    CANONICAL_DEFECTS.map((code) => [code, !allDetected.has(code)]),
  );
  const totalGates = forbidden.size;
  const failedGates = remainingDefects.length;
  const defectClearRate = totalGates > 0 ? round((totalGates - failedGates) / totalGates, 4) : 1;
  const allCleared = frames.length > 0 && failedGates === 0 && allViolations.length === 0;
  // 任意缺陷或阈值未清零时上限封顶 60，杜绝“留着硬伤拿高分”
  const rawScore = allCleared
    ? 100
    : Math.max(0, Math.round(defectClearRate * 60) - Math.min(20, allViolations.length * 5));

  return {
    taskId: task.id ?? null,
    framesChecked: frames.length,
    defectsCleared,
    detectedDefects: [...allDetected].sort(),
    remainingDefects,
    defectCount: remainingDefects.length,
    thresholdViolations: allViolations,
    defectClearRate,
    allCleared,
    trackAScore: rawScore,
    frames,
  };
}

function mean(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!nums.length) return null;
  return round(nums.reduce((a, b) => a + b, 0) / nums.length, 3);
}

/** 汇总多题/多种子的轨道 A 机器清零率与过程指标。 */
export function summarizeTrackA(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const total = list.length;
  const passed = list.filter((r) => r?.evaluation?.allCleared === true).length;
  const firstPass = list.filter((r) => r?.evaluation?.allCleared === true && (r?.metrics?.turns ?? 1) <= 1).length;
  const defectClearedCounts = Object.fromEntries(CANONICAL_DEFECTS.map((d) => [d, 0]));
  for (const r of list) {
    for (const d of CANONICAL_DEFECTS) {
      if (r?.evaluation?.defectsCleared?.[d] === true) defectClearedCounts[d]++;
    }
  }
  const perDefectClearRate = Object.fromEntries(
    CANONICAL_DEFECTS.map((d) => [d, total > 0 ? round(defectClearedCounts[d] / total, 4) : null]),
  );

  let tokenRuns = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalTokens = 0;
  let costRuns = 0;
  let totalCostUsd = 0;
  for (const r of list) {
    if (typeof r?.metrics?.costUsd === 'number' && Number.isFinite(r.metrics.costUsd)) {
      costRuns++;
      totalCostUsd += r.metrics.costUsd;
    }
    const tk = r?.metrics?.tokens;
    if (!tk || typeof tk !== 'object') continue;
    const inp = Number(tk.input ?? tk.inputTokens ?? 0);
    const out = Number(tk.output ?? tk.outputTokens ?? 0);
    const tot = Number.isFinite(Number(tk.total ?? tk.totalTokens)) ? Number(tk.total ?? tk.totalTokens) : inp + out;
    if (Number.isFinite(tot) && tot > 0) {
      tokenRuns++;
      totalInput += Number.isFinite(inp) ? inp : 0;
      totalOutput += Number.isFinite(out) ? out : 0;
      totalTokens += tot;
    }
  }

  return {
    calibration: TRACK_A_CALIBRATION,
    runs: total,
    passed,
    clearRate: total > 0 ? round(passed / total, 4) : null,
    score: mean(list.map((r) => r?.evaluation?.trackAScore)),
    perDefectClearRate,
    process: {
      firstPassCount: firstPass,
      firstPassRate: total > 0 ? round(firstPass / total, 4) : null,
      meanTurns: mean(list.map((r) => r?.metrics?.turns)),
      meanProbeCalls: mean(list.map((r) => r?.metrics?.probeCalls)),
      totalProbeCalls: list.reduce((s, r) => s + (Number(r?.metrics?.probeCalls) || 0), 0),
      meanWallMs: mean(list.map((r) => r?.metrics?.wallMs)),
      totalWallMs: Math.round(list.reduce((s, r) => s + (Number(r?.metrics?.wallMs) || 0), 0)),
      tokens: tokenRuns > 0
        ? { reportedRuns: tokenRuns, totalInput, totalOutput, totalTokens, meanTokens: round(totalTokens / tokenRuns, 1) }
        : { reportedRuns: 0, totalInput: null, totalOutput: null, totalTokens: null, meanTokens: null },
      costUsd: costRuns > 0
        ? { reportedRuns: costRuns, totalCostUsd: round(totalCostUsd, 6), meanCostUsd: round(totalCostUsd / costRuns, 6) }
        : { reportedRuns: 0, totalCostUsd: null, meanCostUsd: null },
    },
  };
}

/** 合并轨道 A（50%，机器地板）与轨道 B（50%，独立盲选）；缺盲选时绝不给总分。 */
export function combineDualTrack(trackA, trackB, { targetArm = 'armB' } = {}) {
  const aScore = typeof trackA?.score === 'number' ? trackA.score : null;
  const bScore = typeof trackB?.arms?.[targetArm]?.blindScore === 'number'
    ? trackB.arms[targetArm].blindScore
    : null;
  if (bScore === null) {
    return {
      status: 'pending-blind-review',
      weights: { trackA: 0.5, trackB: 0.5 },
      trackAScore: aScore,
      trackBScore: null,
      total: null,
      goodhart_warning: false,
      note: '尚未完成轨道 B 独立成对盲选；仅凭轨道 A 机器清零率不能宣布胜出或满分。',
    };
  }
  const total = aScore !== null ? round(aScore * 0.5 + bScore * 0.5, 2) : null;
  const goodhart = Boolean(trackB?.correlationCheck?.goodhart_warning);
  return {
    status: goodhart ? 'goodhart-flagged' : 'final',
    weights: { trackA: 0.5, trackB: 0.5 },
    trackAScore: aScore,
    trackBScore: bScore,
    total,
    goodhart_warning: goodhart,
    correlationCheck: trackB?.correlationCheck ?? null,
  };
}

// ───────────────────────── 真实人类 review reject 驳回理由聚合 ─────────────────────────

const REJECT_CATEGORY_RULES = [
  ['framing', /切边|出画|构图|留白|裁切|居中|偏心|露边|crop|margin|frame|framing/i],
  ['occlusion', /遮挡|挡住|被遮|看不见|看不清|visibility|occlud|block/i],
  ['exposure_contrast', /曝光|过曝|死黑|太暗|太亮|对比|反差|发灰|雾太浓|太雾|亮度|exposure|contrast|dark|bright|blown|crush/i],
  ['motion_physics', /穿地|穿模|穿帮|穿墙|近裁|抖动|运动|轨迹|滑步|ground|near.?clip|jitter|motion|clip/i],
  ['text_layout', /文字|标题|字幕|压住|越界|排版|可读|字体|text|title|subtitle|overlap|font/i],
  ['color_style', /画风|风格|色彩|偏色|质感|材质|颜色|style|color|texture|material/i],
  ['pacing_audio', /节奏|剪辑|切点|声画|音画|音频|时长|pacing|cut|audio|sync/i],
];

export function classifyRejectReason(text) {
  const s = String(text ?? '').trim();
  for (const [category, pattern] of REJECT_CATEGORY_RULES) {
    if (pattern.test(s)) return category;
  }
  return 'other';
}

function parseIssueItems(record) {
  const rawTexts = [record.mustChange, record.notes, record.issues]
    .flatMap((v) => (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []))
    .filter(Boolean);
  const items = [];
  for (const chunk of rawTexts) {
    for (const seg of String(chunk).split(/[;；\n]/).map((x) => x.trim()).filter(Boolean)) {
      const fm = /^[Ff]?(\d+)\s*[:：]\s*(.*)$/.exec(seg);
      if (fm) {
        items.push({ frame: Number(fm[1]), text: fm[2].trim() || seg });
      } else {
        items.push({ frame: null, text: seg });
      }
    }
  }
  if (!items.length && typeof record.quote === 'string' && record.quote.trim()) {
    const frames = Array.isArray(record.evidenceFrames)
      ? record.evidenceFrames.filter((n) => Number.isInteger(n) && n >= 0)
      : [];
    items.push({ frame: frames[0] ?? null, text: record.quote.trim() });
  }
  return items;
}

function collectReviewJsonFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(rootDir, e.name);
    if (e.isFile() && e.name.endsWith('.json')) {
      out.push(full);
    } else if (e.isDirectory()) {
      const reviewSub = e.name === 'review' ? full : path.join(full, 'review');
      if (fs.existsSync(reviewSub) && fs.statSync(reviewSub).isDirectory()) {
        for (const f of fs.readdirSync(reviewSub, { withFileTypes: true })) {
          if (f.isFile() && f.name.endsWith('.json')) out.push(path.join(reviewSub, f.name));
        }
      }
    }
  }
  return [...new Set(out)].sort();
}

function isHumanRecord(rec) {
  const kind = String(rec?.reviewer?.kind ?? rec?.reviewerKind ?? '').toLowerCase();
  if (kind) return kind === 'human';
  return false;
}

/** 扫描指定目录（默认 films/）下的真实人类 review reject 记录，分类汇总并计算距 30 条门槛缺口。 */
export function scanRejects(rootDir, { threshold = REJECT_THRESHOLD } = {}) {
  const absRoot = path.resolve(rootDir);
  const files = collectReviewJsonFiles(absRoot);
  const rejectRecords = [];
  const allIssues = [];
  const parseErrors = [];
  let nonHumanOrNonReject = 0;

  for (const file of files) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      parseErrors.push({ file: toPosix(path.relative(absRoot, file)), message: err.message });
      continue;
    }
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.records) ? raw.records : [raw];
    for (const rec of list) {
      if (!rec || typeof rec !== 'object') continue;
      const decision = normalizeDecision(rec.decision ?? rec.status ?? rec.action ?? rec.verdict);
      if (decision !== 'reject' || !isHumanRecord(rec)) {
        nonHumanOrNonReject++;
        continue;
      }
      const relFile = toPosix(path.relative(absRoot, file));
      const parsed = parseIssueItems(rec).map((it) => ({
        ...it,
        category: classifyRejectReason(it.text),
        film: rec.film ?? path.basename(path.dirname(path.dirname(file))),
        gate: rec.gate ?? null,
        file: relFile,
      }));
      const explicitFrames = Array.isArray(rec.evidenceFrames)
        ? rec.evidenceFrames.filter((n) => Number.isInteger(n) && n >= 0)
        : [];
      const itemFrames = parsed.map((p) => p.frame).filter((n) => Number.isInteger(n));
      const frames = [...new Set([...explicitFrames, ...itemFrames])].sort((a, b) => a - b);
      rejectRecords.push({
        file: relFile,
        film: rec.film ?? path.basename(path.dirname(path.dirname(file))),
        gate: rec.gate ?? null,
        at: rec.at ?? rec.recordedAt ?? null,
        quote: rec.quote ?? null,
        frames,
        issues: parsed.map(({ frame, category, text }) => ({ frame, category, text })),
      });
      allIssues.push(...parsed);
    }
  }

  const bucket = new Map();
  for (const it of allIssues) {
    if (!bucket.has(it.category)) bucket.set(it.category, { category: it.category, count: 0, sampleFrames: [], samples: [] });
    const entry = bucket.get(it.category);
    entry.count++;
    if (it.frame !== null && entry.sampleFrames.length < 10) entry.sampleFrames.push(it.frame);
    if (entry.samples.length < 5) entry.samples.push(it.frame !== null ? `${it.frame}: ${it.text}` : it.text);
  }
  const totalIssues = allIssues.length;
  const byCategory = [...bucket.values()]
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
    .map((c) => ({ ...c, share: totalIssues > 0 ? round(c.count / totalIssues, 4) : 0 }));

  const totalRejectRecords = rejectRecords.length;
  const shortfall = Math.max(0, threshold - totalRejectRecords);
  const withFrameCount = allIssues.filter((it) => it.frame !== null).length;

  return redactLocalPaths({
    scannedFiles: files.length,
    nonHumanOrNonReject,
    parseErrors,
    totalRejectRecords,
    totalRejectIssues: totalIssues,
    withFrameCount,
    threshold,
    shortfall,
    thresholdMet: totalRejectRecords >= threshold,
    byCategory,
    records: rejectRecords,
  }).value;
}
