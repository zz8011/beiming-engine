// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// 创意上限层契约（纯函数、中立、可配置）：Direction Gate 签核闸、Style Anchor 帧数、Look Bible 锁定与硬栏 / 软栏物理分栏评审报告。
// 键名、类型与色值格式的唯一权威是 director-spec.schema.json；这里只裁决 Schema 表达不了的语义。
import { CoreError, copyJson, plainRecord, pointer, unsafeKey } from './errors.mjs';

const STYLE_ANCHOR_MAX_FRAMES = 12;
const DEFAULT_MIN_FRAMES = 8;
const GATE0_FIELDS = ['audience', 'passCriteria', 'hardEvidence', 'forbiddenZones', 'nameSwapTest', 'memoryAnchor'];
const SIGNED_FIELDS = ['approvedDirectionId', 'approvedBy'];
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
// 空形容词词干：条目剥掉程度副词、连接字与「感 / 式 / 的」后缀后只剩这些词，就没有任何可核验的内容。
const FLAVOR_STEMS = ['高级', '电影', '大气', '质感', '好看', '洋气', '酷', '美', '时尚', '国际', '调性', '档次', '震撼', '吸睛', '冲击力', '高端', '精致', '舒适',
  'premium', 'cinematic', 'highend', 'nice', 'good', 'cool', 'elegant', 'classy', 'aesthetic', 'beautiful', 'stunning', 'impactful', 'sleek', 'polished', 'trendy', 'modern', 'stylish'];

const fail = (code, path, received, expected) => { throw new CoreError({ code, path, received, expected }); };

function concrete(value, path, code) {
  if (typeof value !== 'string' || !value.trim()) fail(code, path, value, '非空白字符串');
  let rest = value.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').replace(/^(?:很|非常|超|太|比较|更加|特别|极其|最|有)+/, '').replace(/[感式的]+$/, '').replace(/^(?:(?:looks?|feels?|seems?))+/, '');
  while (rest) {
    rest = rest.replace(/^[感式的和与及]+/, '');
    if (!rest) break;
    const stem = FLAVOR_STEMS.find(word => rest.startsWith(word));
    if (!stem) return;
    rest = rest.slice(stem.length);
  }
  fail('DIRECTORSPEC_EMPTY_ADJECTIVE', path, value, '可核验的具体判据（空形容词不算）');
}

function paletteOf(bible, path) {
  if (bible.lightingTone !== undefined) concrete(bible.lightingTone, `${path}/lightingTone`, 'DIRECTORSPEC_SCHEMA_INVALID');
  const allowed = new Set([...bible.primary, ...(bible.accent ?? [])].map(hex => hex.toUpperCase()));
  const declared = new Set([...allowed, ...(bible.tone?.paletteHex ?? []).map(hex => hex.toUpperCase())]);
  bible.negativeZones.forEach((zone, i) => {
    const at = `${path}/negativeZones/${i}`;
    concrete(zone.rule, `${at}/rule`, 'DIRECTORSPEC_SCHEMA_INVALID');
    if (zone.forbiddenPalette?.some(hex => declared.has(hex.toUpperCase()))) {
      fail('DIRECTORSPEC_LOOK_BIBLE_CONFLICT', `${at}/forbiddenPalette`, zone.forbiddenPalette, '不含主 / 辅 / 基调色板内颜色的禁区色板');
    }
  });
  return allowed;
}

function minFrames(options) {
  const min = options.styleAnchorMinFrames ?? DEFAULT_MIN_FRAMES;
  if (!Number.isSafeInteger(min) || min < 1 || min > STYLE_ANCHOR_MAX_FRAMES) {
    fail('DIRECTORSPEC_INVALID_OPTIONS', '/options/styleAnchorMinFrames', min, `1–${STYLE_ANCHOR_MAX_FRAMES} 的整数`);
  }
  return min;
}

const frameCountOk = (anchor, min) => anchor.frames.length >= min && anchor.frames.length <= STYLE_ANCHOR_MAX_FRAMES;
const frameExpect = min => `${min}–${STYLE_ANCHOR_MAX_FRAMES} 张静帧`;

// 硬栏结论只由逐项状态推导；软栏只报穿帮 / 畸变 / 跑偏，没有任何裁决字段。两栏之外不存在总分，所以参考分无处理论上都无法混进来。
function gateReportVerdict(report, path) {
  const columns = (value, at, allowed) => {
    if (!plainRecord(value)) fail('DIRECTORSPEC_GATE_REPORT_INVALID', at, value, '对象');
    const names = allowed.split(' ');
    for (const key of Object.keys(value)) {
      if (!names.includes(key)) fail('DIRECTORSPEC_GATE_REPORT_MIXED', pointer(at, key), value[key], `仅允许 ${allowed}；双栏之外没有总分，软栏不进硬栏`);
    }
  };
  const checks = (list, at, states) => {
    if (!Array.isArray(list) || list.length === 0) fail('DIRECTORSPEC_GATE_ZERO_SAMPLES', at, list, '至少 1 条核查项（零样本不得判绿）');
    list.forEach((check, i) => {
      columns(check, `${at}/${i}`, 'id status metric threshold note');
      if (typeof check.id !== 'string' || !check.id.trim()) fail('DIRECTORSPEC_GATE_REPORT_INVALID', `${at}/${i}/id`, check.id, '非空核查项标识');
      if (!states.includes(check.status)) fail('DIRECTORSPEC_GATE_REPORT_INVALID', `${at}/${i}/status`, check.status, states.join(' / '));
    });
  };
  columns(report, path, 'hardGate vlmAdvisory');
  const hard = report.hardGate, soft = report.vlmAdvisory;
  columns(hard, `${path}/hardGate`, 'verdict checks evidence');
  columns(soft, `${path}/vlmAdvisory`, 'status checks model reason');
  checks(hard.checks, `${path}/hardGate/checks`, ['pass', 'fail', 'unavailable']);
  // 任一项 fail 或 unavailable（环境缺失）都不通过；声明的 verdict 与推导不符即判伪造。
  const verdict = hard.checks.every(check => check.status === 'pass') ? 'pass' : 'fail';
  if (hard.verdict !== verdict) fail('DIRECTORSPEC_GATE_VERDICT_FORGED', `${path}/hardGate/verdict`, hard.verdict, `由硬栏核查项推导的 ${verdict}`);
  if (soft.status === 'unavailable') {
    if (soft.checks !== undefined) fail('DIRECTORSPEC_GATE_REPORT_MIXED', `${path}/vlmAdvisory/checks`, soft.checks, '软栏 unavailable 时不得携带 checks');
    if (typeof soft.reason !== 'string' || !soft.reason.trim()) fail('DIRECTORSPEC_GATE_ADVISORY_UNAVAILABLE', `${path}/vlmAdvisory/reason`, soft.reason, '软栏缺环境时必须写明缺什么');
  } else {
    if (!['pass', 'flag'].includes(soft.status)) fail('DIRECTORSPEC_GATE_REPORT_INVALID', `${path}/vlmAdvisory/status`, soft.status, 'pass / flag / unavailable');
    checks(soft.checks, `${path}/vlmAdvisory/checks`, ['pass', 'flag']);
  }
  return { hardVerdict: verdict, advisoryStatus: soft.status };
}

/** 文档级裁决：Direction Gate 签核、Style Anchor 帧数、Look Bible 禁区与评审报告分栏。返回 { enforced, minFrames, lookBible, allowedPalette }。 */
export function checkCreativeContracts(spec, options = {}) {
  if (options.requireDirectionGate !== undefined && typeof options.requireDirectionGate !== 'boolean') {
    fail('DIRECTORSPEC_INVALID_OPTIONS', '/options/requireDirectionGate', options.requireDirectionGate, '布尔值');
  }
  const min = minFrames(options);
  const gate = spec.direction_gate;
  // 调用方的 requireDirectionGate 优先于规格自述：规格里写 required: false 关不掉调用方开启的闸。
  const enforced = options.requireDirectionGate === true || gate?.required === true;
  if (gate?.directionCards !== undefined) {
    const cardIds = new Set();
    gate.directionCards.forEach((card, i) => {
      const key = card.id.toLowerCase();
      if (unsafeKey(key) || cardIds.has(key)) fail('DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', `/direction_gate/directionCards/${i}/id`, card.id, '唯一方向卡标识');
      cardIds.add(key);
      for (const field of ['angleTitle', 'coreSellingPoint', 'redLine']) concrete(card[field], `/direction_gate/directionCards/${i}/${field}`, 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED');
      if (!card.tone.trim()) fail('DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', `/direction_gate/directionCards/${i}/tone`, card.tone, '非空字符串');
    });
  }
  if (enforced) {
    const unapproved = (at, received, expected) => fail('DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED', at, received, expected);
    if (!plainRecord(gate)) unapproved('/direction_gate', gate, 'requireDirectionGate 开启时提供已签核的 direction_gate');
    if (!plainRecord(gate.gate0)) unapproved('/direction_gate/gate0', gate.gate0, '0 号门六项判据');
    GATE0_FIELDS.forEach(key => concrete(gate.gate0[key], `/direction_gate/gate0/${key}`, 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED'));
    SIGNED_FIELDS.forEach(key => concrete(gate[key], `/direction_gate/${key}`, 'DIRECTORSPEC_DIRECTION_GATE_UNAPPROVED'));
    if (gate.directionCards !== undefined && !gate.directionCards.some(c => c.id === gate.approvedDirectionId)) {
      unapproved('/direction_gate/approvedDirectionId', gate.approvedDirectionId, '匹配 directionCards 中的有效卡片 ID');
    }
    if (typeof gate.approvedAt !== 'string' || !RFC3339.test(gate.approvedAt) || Number.isNaN(Date.parse(gate.approvedAt))) {
      unapproved('/direction_gate/approvedAt', gate.approvedAt, 'RFC 3339 时间戳');
    }
  }
  if (spec.style_anchor !== undefined && !frameCountOk(spec.style_anchor, min)) {
    fail('DIRECTORSPEC_STYLE_ANCHOR_FRAME_COUNT', '/style_anchor/frames', spec.style_anchor.frames.length, frameExpect(min));
  }
  let report;
  if (spec.gate_report !== undefined) report = gateReportVerdict(spec.gate_report, '/gate_report');
  if (enforced && report?.hardVerdict !== 'pass') {
    fail('DIRECTORSPEC_HARD_GATE_FAILED', '/gate_report', report ?? null, 'Direction Gate 开启时提供硬栏逐项 pass 的 gate_report（软栏参考分不能放行）');
  }
  return { enforced, minFrames: min, lookBible: spec.look_bible, allowedPalette: spec.look_bible === undefined ? undefined : paletteOf(spec.look_bible, '/look_bible') };
}

/** 镜头级裁决：校验镜头自带的 Style Anchor / Look Bible 与色板越界，并把有效 Look Bible 与 Style Anchor 固化为与输入脱钩的深冻结快照。 */
export function checkShotLookLock(shot, doc, at) {
  const anchor = shot.style_anchor;
  if (anchor !== undefined && !frameCountOk(anchor, doc.minFrames)) {
    fail('DIRECTORSPEC_STYLE_ANCHOR_FRAME_COUNT', `${at}/style_anchor/frames`, anchor.frames.length, frameExpect(doc.minFrames));
  }
  // 镜头级 Look Bible 整体替换文档级，不做逐键合并：默认主题、前序镜头与卡片样式没有任何局部改写锁定色板与禁区的入口。
  const bible = shot.look_bible ?? doc.lookBible;
  const allowed = bible === undefined ? undefined : paletteOf(bible, `${at}/look_bible`);
  const drift = allowed && (shot.lighting_mood?.palette_hex ?? []).filter(hex => !allowed.has(hex.toUpperCase()));
  if (drift?.length) fail('DIRECTORSPEC_LOOK_BIBLE_PALETTE_DRIFT', `${at}/lighting_mood/palette_hex`, drift, 'Look Bible 主 / 辅色板内的颜色');
  return {
    ...(bible === undefined ? {} : { lookBible: copyJson(bible) }),
    ...(anchor === undefined ? {} : { styleAnchor: copyJson(anchor) }),
  };
}
