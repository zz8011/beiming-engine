// 夜间重建串行流水线编排、结构化 Markdown/JSON 报告与看板可控栏数据映射（tools/nightly/report.mjs）。
// 严禁在公开报告字段、阶段摘要、错误信息或看板输入中泄露本机绝对路径、用户名或裸 SHA-256 哈希；
// 3 个串行阶段的阻断属性由代码内固定定义，严禁外部 JSON 覆写或重复阶段 ID 覆盖失败态。
import path from 'node:path';
import { isDeepStrictEqual, types } from 'node:util';

export const SERIAL_PIPELINE_STAGES = Object.freeze([
  Object.freeze({ id: 'integration-tests', label: '全量集成测试', order: 1, blocking: true, defaultCommand: 'node tools/run-tests.mjs --json' }),
  Object.freeze({ id: 'final-render', label: '终渲', order: 2, blocking: true, defaultCommand: 'node tools/nightly/rebuild.mjs' }),
  Object.freeze({ id: 'lab-status', label: '实验室状态汇总', order: 3, blocking: true, defaultCommand: 'built-in:lab-status' }),
]);

const STAGE_DEF_BY_ID = new Map(SERIAL_PIPELINE_STAGES.map((s) => [s.id, s]));
const ALLOWED_STATUSES = new Set(['pass', 'fail', 'error', 'skipped', 'not-run']);
const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (v, digits = 6) => Math.round(v * 10 ** digits) / 10 ** digits;

const LOCAL_PATH_RE = /(?:file:\/\/[^\s"'`<>()[\]{}，。；：、]+|(?<![a-z0-9])[a-z]:[\\/][^\s"'`<>()[\]{}，。；：、]*|\\\\[^\\/\s]+[\\/][^\s"'`<>()[\]{}，。；：、]+|~[\\/][^\s"'`<>()[\]{}，。；：、]*|(?<![\p{L}\p{N}_.:/-])\/(?:Users|home|srv|tmp|var|private|etc|opt|data|Volumes|mnt|root|usr|proc|dev|bin|sbin|lib|Library|System|Applications)(?:\/[^\s"'`<>()[\]{}，。；：、]*)?|(?<![\p{L}\p{N}_.:/-])\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>()[\]{}，。；：、]+)+)/giu;

/** 轻量词法扫描：拦截同一 JSON 对象内的重复键（供 --stage-results 在 JSON.parse 前调用）。 */
export function hasDuplicateJsonKeys(raw) {
  if (typeof raw !== 'string') return false;
  const open = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (ch === 123 || ch === 91) open.push(ch === 123 ? new Set() : null);
    else if (ch === 125 || ch === 93) open.pop();
    else if (ch === 34) {
      const start = i;
      for (i += 1; i < raw.length && raw.charCodeAt(i) !== 34; i += 1) {
        if (raw.charCodeAt(i) === 92) i += 1;
      }
      let next = i + 1;
      while (next < raw.length && raw.charCodeAt(next) <= 32) next += 1;
      if (raw.charCodeAt(next) === 58 && open.at(-1)) {
        const key = JSON.parse(raw.slice(start, i + 1));
        if (open.at(-1).has(key)) return true;
        open.at(-1).add(key);
        i = next;
      }
    }
  }
  return false;
}

/** 统一脱敏文本中的任意 POSIX 绝对路径（系统根目录、数据挂载目录与家目录等）、Windows 盘符、UNC、file://、~/（保留 https:// 与仓库相对路径）。 */
export function redactLocalPaths(value) {
  if (typeof value !== 'string' || !value) return '';
  return value.replace(LOCAL_PATH_RE, '<路径已隐去>');
}

// report.md 的一行就是一条告警或一个表格单元格：多行诊断折成空格，竖线转义（与 tools/run-tests.mjs 的 mdCell 同口径）。
export const mdText = value => redactLocalPaths(String(value ?? '')).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// 治理说明里的空格、标点和换行都可能属于路径，命中后整段隐去（同时识别反斜杠与正斜杠 UNC，保留 https:// 与斜杠分数）。
const GOVERNANCE_PATH_RE = /^\s*[\\/]|file:\/\/|~[\\/]|\\\\|(?<![a-z\d+.-]:)\/\/(?=[^\s/])|(?<![a-z\d])[a-z]:[\\/]|(?<![a-z\d_./-])\/(?=[^\s/])/iu;
// eslint-disable-next-line no-control-regex
const GOVERNANCE_NON_WS_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
// eslint-disable-next-line no-control-regex
const GOVERNANCE_ANY_CTRL_RE = /[\u0000-\u001F\u007F]+/g;
const stripFractions = (s) => s.replace(/(\d)[ \t]+\/(?=\d+(?:\s|[.,;!?，。；、）)]|$))/gu, '$1 ');
export function redactGovernanceText(value) {
  const wsNorm = value.replace(/\p{Cf}/gu, '').replace(/[\t\r\n]+/g, ' ');
  const stripped = wsNorm.replace(GOVERNANCE_NON_WS_CTRL_RE, '');
  const ctrlAsSpace = value.replace(/\p{Cf}/gu, '').replace(GOVERNANCE_ANY_CTRL_RE, ' ');
  if (GOVERNANCE_PATH_RE.test(stripFractions(ctrlAsSpace.normalize('NFKC')))
    || GOVERNANCE_PATH_RE.test(stripFractions(stripped.normalize('NFKC')))) {
    return '<路径已隐去>';
  }
  return stripped;
}

/** 在 JSON 输出边界递归脱敏报告对象中的全部字符串（避免浏览器错误、作品明细或阶段摘要带出任意本机绝对路径）。 */
export function redactObjectLocalPaths(value, memo, redact = redactLocalPaths) {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  const root = !memo;
  if (root) {
    if (Object.hasOwn(value, 'governance') || Object.hasOwn(value, 'boardControllability')) resolveReportGovernance(value);
    memo = new WeakMap();
  }
  if (memo.has(value)) return memo.get(value);
  if (Array.isArray(value)) {
    const arr = [];
    memo.set(value, arr);
    for (const item of value) arr.push(redactObjectLocalPaths(item, memo, redact));
    return arr;
  }
  const out = {};
  memo.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = root && k === 'governance' ? redactObjectLocalPaths(v, new WeakMap(), redactGovernanceText) : redactObjectLocalPaths(v, memo, redact);
  }
  return out;
}

/** 将文件路径归一化为公开安全的仓库相对 POSIX 路径，杜绝本机绝对路径进入报告或看板。 */
export function sanitizePublicPath(filePath, repoRoot) {
  if (typeof filePath !== 'string' || !filePath.trim()) return 'out/nightly-rebuild/report.json';
  const normalized = filePath.replace(/\\/g, '/');
  if (repoRoot) {
    const rel = path.relative(repoRoot, filePath).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !rel.startsWith('/') && !path.isAbsolute(rel) && !/^[a-zA-Z]:\//.test(rel)) {
      return rel;
    }
  }
  if (
    !path.isAbsolute(filePath)
    && !normalized.startsWith('/')
    && !normalized.startsWith('~')
    && !/^[a-zA-Z0-9+.-]+:/i.test(normalized)
    && !normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    return normalized;
  }
  const base = path.posix.basename(normalized);
  return base && base !== '.' && base !== '..' ? base : 'report.json';
}

/** 解析上游传入的串行阶段结果（拒绝重复阶段 ID、拒绝覆写固定 blocking 属性、脱敏摘要与错误路径）。 */
export function normalizeExternalStageResults(raw) {
  if (raw === undefined || raw === null) return new Map();
  const map = new Map();
  let entries;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isPlainObj(raw) && Array.isArray(raw.stages)) {
    entries = raw.stages;
  } else if (isPlainObj(raw)) {
    entries = Object.entries(raw).map(([id, val]) => {
      if (typeof val === 'boolean') return { id, ok: val };
      if (isPlainObj(val)) return { id, ...val };
      throw Object.assign(
        new TypeError(`阶段 ${id} 的取值必须是布尔值或结果对象，收到 ${typeof val}（禁止将字符串强转为布尔值）`),
        { code: 'usage.invalid-stage-results', exitCode: 2 },
      );
    });
  } else {
    throw Object.assign(new TypeError('stageResults 必须是数组、含 stages 的对象或按阶段 id 索引的对象'), {
      code: 'usage.invalid-stage-results',
      exitCode: 2,
    });
  }

  for (const item of entries) {
    if (!isPlainObj(item) || typeof item.id !== 'string' || !STAGE_DEF_BY_ID.has(item.id)) {
      throw Object.assign(new RangeError(`未知流水线阶段 id：${String(item?.id)}`), {
        code: 'usage.invalid-stage-results',
        exitCode: 2,
      });
    }
    if (map.has(item.id)) {
      throw Object.assign(new RangeError(`流水线阶段 ${item.id} 重复出现（禁止后项覆盖前项状态）`), {
        code: 'usage.duplicate-stage-id',
        exitCode: 2,
      });
    }
    const def = STAGE_DEF_BY_ID.get(item.id);
    if (item.blocking !== undefined && item.blocking !== def.blocking) {
      throw Object.assign(
        new RangeError(`阶段 ${item.id} 的阻断属性由代码固定为 ${def.blocking}，禁止外部输入覆写为 ${String(item.blocking)}`),
        { code: 'usage.stage-blocking-override', exitCode: 2 },
      );
    }
    if (typeof item.status !== 'string' && typeof item.ok !== 'boolean') {
      throw Object.assign(
        new TypeError(`阶段 ${item.id} 必须提供布尔值 ok 或合法 status 字段`),
        { code: 'usage.invalid-stage-results', exitCode: 2 },
      );
    }
    const status = typeof item.status === 'string'
      ? item.status
      : item.ok === true
        ? 'pass'
        : 'fail';
    if (!ALLOWED_STATUSES.has(status)) {
      throw Object.assign(new RangeError(`阶段 ${item.id} 的状态非法：${status}`), {
        code: 'usage.invalid-stage-results',
        exitCode: 2,
      });
    }
    const ok = status === 'pass' ? true : (status === 'fail' || status === 'error') ? false : null;
    if (typeof item.ok === 'boolean' && ok !== null && item.ok !== ok) {
      throw Object.assign(new RangeError(`阶段 ${item.id} 的 ok(${item.ok}) 与 status(${status}) 矛盾`), {
        code: 'usage.invalid-stage-results',
        exitCode: 2,
      });
    }
    const wallMs = typeof item.wallMs === 'number' && Number.isFinite(item.wallMs) && item.wallMs >= 0 ? Math.round(item.wallMs) : 0;
    const safeSummary = redactLocalPaths(typeof item.summary === 'string' ? item.summary : '');
    const safeCommand = typeof item.command === 'string' ? redactLocalPaths(item.command) : undefined;
    map.set(item.id, {
      id: item.id,
      status,
      ok,
      wallMs,
      blocking: def.blocking,
      summary: safeSummary,
      command: safeCommand,
      error: isPlainObj(item.error)
        ? { code: String(item.error.code ?? `stage.${item.id}.failed`), message: redactLocalPaths(String(item.error.message ?? '阶段失败')) }
        : ok === false
          ? { code: `stage.${item.id}.failed`, message: safeSummary || `阶段 ${item.id} 未通过` }
          : null,
    });
  }
  return map;
}

/** 组装 3 阶段串行夜间流水线报告（阻断属性写死于阶段定义；strictCompleteness=true 时缺项与 skipped 也判阻断红灯）。 */
export function buildSerialPipelineReport({
  externalStages = new Map(),
  executedStages = new Map(),
  strictCompleteness = false,
} = {}) {
  const stages = SERIAL_PIPELINE_STAGES.map((def) => {
    const entry = executedStages.get(def.id) ?? externalStages.get(def.id) ?? null;
    if (!entry) {
      const missingErr = strictCompleteness && def.blocking
        ? { code: `stage.${def.id}.missing`, message: `完整流水线模式缺少阻断阶段「${def.label}」的真实执行结果` }
        : null;
      return {
        id: def.id,
        label: def.label,
        order: def.order,
        blocking: def.blocking,
        status: 'not-run',
        ok: strictCompleteness && def.blocking ? false : null,
        wallMs: 0,
        command: def.defaultCommand,
        summary: strictCompleteness && def.blocking
          ? '完整流水线模式缺少该阻断阶段结果（禁止缺项放行）'
          : '本轮未直接执行（可由上游作业结果注入或启用 --run-pipeline 串行执行）',
        error: missingErr,
      };
    }
    const status = entry.status ?? (entry.ok === true ? 'pass' : entry.ok === false ? 'fail' : 'not-run');
    const isIncompleteInStrict = strictCompleteness && def.blocking && (status === 'not-run' || status === 'skipped');
    const ok = status === 'pass'
      ? true
      : (status === 'fail' || status === 'error' || isIncompleteInStrict)
        ? false
        : null;
    const safeSummary = redactLocalPaths(entry.summary ?? '');
    const safeError = entry.error
      ? { code: String(entry.error.code ?? `stage.${def.id}.failed`), message: redactLocalPaths(String(entry.error.message ?? `${def.label}未通过`)) }
      : isIncompleteInStrict
        ? { code: `stage.${def.id}.${status}`, message: `完整流水线模式禁止阻断阶段「${def.label}」处于 ${status} 状态` }
        : ok === false
          ? { code: `stage.${def.id}.failed`, message: safeSummary || `${def.label}未通过` }
          : null;
    return {
      id: def.id,
      label: def.label,
      order: def.order,
      blocking: def.blocking,
      status,
      ok,
      wallMs: typeof entry.wallMs === 'number' && Number.isFinite(entry.wallMs) && entry.wallMs >= 0 ? Math.round(entry.wallMs) : 0,
      command: redactLocalPaths(entry.command ?? def.defaultCommand),
      summary: safeSummary,
      error: safeError,
    };
  });

  const blockingFailedStages = stages.filter((s) => s.blocking && (
    s.ok === false
    || s.status === 'fail'
    || s.status === 'error'
    || (strictCompleteness && s.status !== 'pass')
  ));
  const totalWallMs = stages.reduce((sum, s) => sum + s.wallMs, 0);

  return {
    mode: 'serial',
    strictCompleteness: Boolean(strictCompleteness),
    ok: blockingFailedStages.length === 0,
    totalWallMs,
    executedCount: stages.filter((s) => s.status !== 'not-run').length,
    passedCount: stages.filter((s) => s.status === 'pass').length,
    failedCount: blockingFailedStages.length,
    blockingFailedIds: blockingFailedStages.map((s) => s.id),
    stages,
  };
}

/** 汇总所有阻断级红灯告警（统一脱敏本机路径，用于报告置顶展示与非零退出判定）。 */
export function collectBlockingAlerts({ pipeline, probe, budget, topError } = {}) {
  const alerts = [];
  const seen = new Set();
  const push = (source, code, message) => {
    const cleanMsg = redactLocalPaths(String(message ?? ''));
    const key = `${source}|${code}|${cleanMsg}`;
    if (seen.has(key)) return;
    seen.add(key);
    alerts.push({ severity: 'blocking', source, code, message: cleanMsg });
  };

  if (topError) {
    push('nightly-rebuild', topError.code ?? 'nightly.error', topError.message ?? '夜间重建失败');
  }

  for (const stage of pipeline?.stages ?? []) {
    if (stage.blocking && (stage.ok === false || stage.status === 'fail' || stage.status === 'error')) {
      push(`stage:${stage.id}`, stage.error?.code ?? `stage.${stage.id}.failed`, `${stage.label}红灯：${stage.error?.message ?? (stage.summary || '未通过')}`);
    }
  }

  if (probe && probe.ok === false) {
    push(
      'final-render',
      probe.error?.code ?? 'rebuild.failed',
      probe.error?.message ?? `加锁探针重建未通过（${probe.filmId ?? 'probe'}）`,
    );
  }

  if (budget && (budget.withinBudget === false || budget.deadlineExceeded === true)) {
    push(
      'budget',
      budget.deadlineExceeded ? 'nightly.budget-deadline-exceeded' : 'nightly.budget-exceeded',
      budget.deadlineExceeded
        ? `夜间重建触达预算截止时间并提前中止落盘（耗时 ${budget.actualWallSec} 秒 / 上限 ${budget.maxWallSec} 秒）`
        : `夜间总耗时 ${budget.actualWallSec} 秒超出上限 ${budget.maxWallSec} 秒（占比 ${(budget.actualUtilizationRatio * 100).toFixed(2)}%）`,
    );
  }

  return alerts;
}

// 只投影公开的标量。契约说明、交接步骤与原始提交不会进入可控栏。
const panelFields = {
  breakingChanges: ['count', 'threshold', 'limitExceeded'],
  alignmentCommits: ['alignmentCount', 'totalCount', 'ratio', 'threshold', 'fanoutPaused'],
  usageBudget: ['dayType', 'totalPlanned', 'totalActual', 'knownSpent', 'remainingRatio', 'autoMetered', 'reserveWarning', 'overBudget'],
  capability: ['windowDays', 'observedDays', 'deltaPassed', 'newPassingCount', 'status', 'stalledWeek', 'stopNonCapabilityItems'],
  boardRejectionCorrelation: ['sampleCount', 'pearsonR', 'status'],
};

function ownField(raw, key, optional = false) {
  if (types.isProxy(raw)) throw new TypeError('治理摘要需要普通对象');
  if (optional && raw != null && !Object.hasOwn(raw, key)) return undefined;
  if (!raw || typeof raw !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(raw))) {
    throw new TypeError('治理摘要需要普通对象');
  }
  const slot = Object.getOwnPropertyDescriptor(raw, key);
  if (!slot?.enumerable || !Object.hasOwn(slot, 'value')) throw new TypeError(`治理摘要缺少数据字段 ${key}`);
  return slot.value;
}

export function requireValue(ok, message) {
  if (!ok) throw new TypeError(message);
}

// 仅读取自有数据属性。数组必须稠密，拒绝代理、访问器与可改写原型的键。
export function governanceFields(raw, allowed, array = false) {
  requireValue(raw !== null && typeof raw === 'object' && !types.isProxy(raw), '需要普通数据');
  const proto = Object.getPrototypeOf(raw);
  requireValue(Array.isArray(raw) === array && (array ? proto === Array.prototype : proto === null || proto === Object.prototype), '数据原型无效');
  const copy = array ? [] : Object.create(null);
  for (const key of Reflect.ownKeys(raw)) {
    if (array && key === 'length') continue;
    requireValue(typeof key === 'string' && !['__proto__', 'constructor', 'prototype'].includes(key), '数据键无效');
    requireValue(array ? String(copy.length) === key : !allowed || allowed.includes(key), '未定义的字段或数组空洞');
    const slot = Object.getOwnPropertyDescriptor(raw, key);
    requireValue(slot.enumerable && Object.hasOwn(slot, 'value'), '只接受可枚举的数据属性');
    Object.defineProperty(copy, key, { __proto__: null, value: slot.value, enumerable: true });
  }
  if (array) requireValue(copy.length === raw.length, '数组有空洞');
  return copy;
}

const plan = (impl, verify, integrate, buffer) => Object.freeze({ impl, verify, integrate, buffer });
export const DAY_TYPE_PLANS = Object.freeze({
  'contract-day': plan(360, 480, 300, 60),
  'sprint-day': plan(720, 300, 120, 60),
  'regular-a': plan(600, 420, 120, 60),
  'exam-day': plan(300, 720, 120, 60),
  'regular-b': plan(564, 480, 96, 60),
  'regular-c': plan(540, 504, 96, 60),
  'closeout-day': plan(240, 720, 180, 60),
  'core-sprint': Object.freeze({ coreTrack: 1500 }),
});

export function budgetTokens(value) {
  if (typeof value !== 'number' || value < 0) throw new TypeError('实耗必须为非负数');
  const tokens = Number(value.toFixed(4).replace('.', ''));
  if (!Number.isSafeInteger(tokens) || tokens / 10_000 !== value) throw new TypeError('预算金额必须能精确表示为整数 token');
  return tokens;
}

export function budgetTotals(totalPlanned, spentTokens, complete) {
  const knownSpent = spentTokens / 10_000;
  if (budgetTokens(knownSpent) !== spentTokens) throw new TypeError('实耗合计超出精确范围');
  const plannedTokens = budgetTokens(totalPlanned);
  const remaining = plannedTokens - spentTokens;
  return { knownSpent, totalActual: complete ? knownSpent : null, remainingRatio: complete ? remaining / plannedTokens : null,
    reserveWarning: remaining < 0 || remaining * 100 < plannedTokens * 15, overBudget: spentTokens > plannedTokens };
}

function projectGovernance(raw, snapshot = false) {
  const panel = Object.fromEntries(Object.entries(panelFields).map(([section, keys]) => {
    const source = ownField(raw, section);
    if (section === 'usageBudget' && source === null) return [section, null];
    const data = Object.create(null);
    for (const key of keys) {
      const optional = key === 'knownSpent' || key === 'newPassingCount' || (section === 'capability' && key === 'status');
      const value = ownField(source, key, optional);
      if (optional && !Object.hasOwn(source, key)) continue;
      let valid;
      if (key === 'dayType') valid = typeof value === 'string' && Object.hasOwn(DAY_TYPE_PLANS, value);
      else if (key === 'status') valid = section === 'capability' ? value === 'inconclusive' : ['computed', 'insufficient-data'].includes(value);
      else if (['limitExceeded', 'fanoutPaused', 'autoMetered', 'reserveWarning', 'overBudget', 'stalledWeek', 'stopNonCapabilityItems'].includes(key)) valid = typeof value === 'boolean';
      else valid = Number.isFinite(value) || (value === null && ['totalActual', 'remainingRatio', 'pearsonR'].includes(key));
      if (!valid) throw new TypeError(`治理摘要字段 ${key} 无效`);
      data[key] = value;
    }
    if (!snapshot && Reflect.ownKeys(source).some(key => !keys.includes(key))) throw new TypeError('看板治理摘要含有未知字段');
    return [section, { ...data }];
  }));
  if (!snapshot && Reflect.ownKeys(raw).some(key => !Object.hasOwn(panelFields, key))) throw new TypeError('看板治理摘要含有未知分区');
  const { breakingChanges: b, alignmentCommits: a, usageBudget: u, capability: c, boardRejectionCorrelation: r } = panel;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!count(b.count) || !count(b.threshold) || b.limitExceeded !== (b.count > b.threshold)) throw new TypeError('治理摘要的变更次数或超限状态不一致');
  const changes = ownField(raw, 'breakingChanges');
  if (snapshot) {
    const entries = governanceFields(ownField(changes, 'entries'), null, true);
    const ids = new Set();
    const breaking = entries.filter(entry => {
      const { id, kind } = governanceFields(entry);
      requireValue(typeof id === 'string' && id.trim().length > 0 && !ids.has(id), '契约变更 id 缺失或重复');
      ids.add(id);
      requireValue(kind === 'breaking' || kind === 'optional', '契约变更 kind 无效');
      return kind === 'breaking';
    }).length;
    requireValue(b.count === breaking, '治理摘要的变更次数与明细不一致');
  }
  if (!count(a.alignmentCount) || !count(a.totalCount) || a.alignmentCount > a.totalCount || a.threshold < 0 || a.threshold > 1
    || a.ratio !== (a.totalCount ? a.alignmentCount / a.totalCount : 0) || a.fanoutPaused !== (a.ratio > a.threshold)) {
    throw new TypeError('治理摘要的对齐提交占比或暂停状态不一致');
  }
  if (u) {
    const plan = DAY_TYPE_PLANS[u.dayType];
    if (u.totalPlanned !== Object.values(plan).reduce((sum, n) => sum + n, 0)) throw new TypeError('治理摘要的计划预算不一致');
    let complete = u.totalActual !== null;
    let spent = budgetTokens(u.knownSpent ?? u.totalActual ?? 0);
    const budget = ownField(raw, 'usageBudget');
    if (snapshot) {
      const columns = governanceFields(ownField(budget, 'columns'), Object.keys(plan));
      complete = true;
      spent = 0;
      for (const [key, planned] of Object.entries(plan)) {
        const column = governanceFields(columns[key], ['planned', 'actual', 'delta']);
        const tokens = column.actual === null ? null : budgetTokens(column.actual);
        requireValue(column.planned === planned && column.delta === (tokens === null ? null : (tokens - planned * 10_000) / 10_000),
          '治理摘要的分栏计划或差额与实耗不一致');
        if (tokens === null) complete = false;
        else spent += tokens;
      }
    }
    const expected = budgetTotals(u.totalPlanned, spent, complete);
    u.knownSpent ??= expected.knownSpent;
    if ((!complete && u.autoMetered) || Object.entries(expected).some(([key, value]) => u[key] !== value)) {
      throw new TypeError('治理摘要的日预算余量或告警不一致');
    }
  }
  const newPassingCount = c.newPassingCount ?? 0;
  const inconclusive = c.status === 'inconclusive';
  const stalled = !inconclusive && c.observedDays === c.windowDays && c.deltaPassed === 0 && newPassingCount === 0;
  if (!count(c.windowDays) || !c.windowDays || !count(c.observedDays) || c.observedDays > c.windowDays
    || !count(c.deltaPassed) || !count(newPassingCount) || (c.observedDays < 2 && (c.deltaPassed || newPassingCount))
    || (inconclusive && (c.observedDays < 2 || c.deltaPassed || newPassingCount))
    || c.stalledWeek !== stalled || c.stopNonCapabilityItems !== stalled) throw new TypeError('治理摘要的能力窗口或停滞状态不一致');
  if (!count(r.sampleCount) || (r.pearsonR === null ? r.status !== 'insufficient-data'
    : r.status !== 'computed' || r.sampleCount < 3 || Math.abs(r.pearsonR) > 1 || Number(r.pearsonR.toFixed(6)) !== r.pearsonR)) {
    throw new TypeError('治理摘要的相关系数或样本状态不一致');
  }
  return panel;
}

export function toBoardGovernanceInput(snapshot) {
  if (ownField(snapshot, 'format') !== 'nightly-governance/0.1') throw new TypeError('治理快照版本无效');
  return projectGovernance(snapshot, true);
}

function resolveReportGovernance(report) {
  const raw = ownField(report, 'governance', true);
  const board = ownField(report, 'boardControllability', true);
  const attached = board == null ? undefined : ownField(board, 'governance', true);
  const summary = raw === undefined ? undefined : toBoardGovernanceInput(raw);
  if (attached === undefined) return summary;
  const panel = projectGovernance(attached);
  if (summary && !isDeepStrictEqual(summary, panel)) throw new TypeError('夜间报告与看板的治理摘要不一致');
  return panel;
}

/**
 * 组装看板可控栏数据（随报告一并落盘为 board-controllability.json，供外部看板消费方读取）。
 * 100% 公开安全（无本机绝对路径、无裸哈希），并严格保持与 buildBoard 的 rebuild / nightlyRebuild 口径一致。
 */
export function buildBoardControllabilityPayload(options = {}) {
  const panel = resolveReportGovernance(options);
  const { ok, date, recordedAt, reportPath, probe = null, budget = null, wallMs = 0 } = options;
  const safeWallMs = typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs >= 0 ? Math.round(wallMs) : 0;
  const maxWallSec = budget?.maxWallSec ?? 7200;
  const utilizationRatio = round(safeWallMs / (maxWallSec * 1000), 6);
  const deadlineTriggered = Boolean(budget?.deadlineExceeded);
  const withinBudget = !deadlineTriggered && safeWallMs <= maxWallSec * 1000;

  // 夜间只跑加锁探针终渲：作品级覆盖恒为 probe-only，容差门与作品级统计不再产生。
  const coverageMode = 'probe-only';
  const totalWorks = 0;
  const coveredWorks = [];
  const nextDayWorks = [];
  const passedWorks = 0;
  const splitHalfActive = false;
  const policyMode = 'alternate-half-nightly';

  const probeOk = probe ? Boolean(probe.ok) : null;
  let hashStatus = 'not-run';
  if (probeOk === false) hashStatus = 'fail';
  else if (probeOk === true) hashStatus = 'pass';

  const toleranceStatus = 'not-run';

  const exactItems = [];
  if (probeOk !== null) exactItems.push({ pass: probeOk });

  const rebuild = {};
  if (exactItems.length > 0) {
    rebuild.exact = { passed: exactItems.filter((x) => x.pass).length, total: exactItems.length };
  }

  return {
    ...(panel === undefined ? {} : { governance: panel }),
    ...(Object.keys(rebuild).length > 0 ? { rebuild } : {}),
    nightlyRebuild: {
      ok: Boolean(ok),
      date,
      recordedAt,
      reportPath: sanitizePublicPath(reportPath),
      coverage: {
        mode: coverageMode,
        totalWorks,
        coveredWorks,
        nextDayWorks,
        passedWorks,
        splitHalfActive,
        policyMode,
      },
      hashStatus,
      toleranceStatus,
      wallMs: safeWallMs,
      budgetMaxWallSec: maxWallSec,
      budgetUtilizationRatio: utilizationRatio,
      withinBudget,
      deadlineTriggered,
    },
  };
}

const fmtSec = (ms) => `${(ms / 1000).toFixed(2)}s`;
const fmtPct = (ratio) => (typeof ratio === 'number' && Number.isFinite(ratio) ? `${(ratio * 100).toFixed(2)}%` : '—');
const statusBadge = (status) => ({
  pass: '通过 (pass)',
  fail: '红灯 (fail)',
  error: '出错 (error)',
  skipped: '跳过 (skipped)',
  'not-run': '未执行 (not-run)',
}[status] ?? String(status));

/** 渲染每日夜间重建 Markdown 摘要报告（全量本机路径脱敏 + 阻断告警置顶 + 串行阶段清单 + 预算状态 + 看板可控栏字段）。 */
export function renderNightlyMarkdownReport(report) {
  const governance = resolveReportGovernance(report);
  const lines = [];
  const overallLabel = report.ok ? '通过（GREEN）' : `红灯阻断（RED，exit ${report.exitCode}）`;

  lines.push(`# 北冥每日夜间重建报告（${report.date ?? report.createdAt?.slice(0, 10) ?? '未知日期'}）`);
  lines.push('');

  if (Array.isArray(report.alerts) && report.alerts.length > 0) {
    lines.push('> [!CAUTION]');
    lines.push(`> **阻断告警（共 ${report.alerts.length} 项）—— 本轮夜间流水线红灯（exit ${report.exitCode}）**`);
    lines.push('');
    for (const alert of report.alerts) {
      lines.push(`- **[${alert.source}]** \`${alert.code}\`：${mdText(alert.message)}`);
    }
    lines.push('');
  }

  lines.push('## 总览');
  lines.push('');
  lines.push('| 字段 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 总结论 | ${overallLabel} |`);
  lines.push(`| 运行模式 | \`${report.mode ?? 'legacy-probe'}\` |`);
  lines.push(`| 报告日期 / 时间戳 | ${report.date ?? '—'} / ${report.createdAt ?? '—'} |`);
  lines.push(`| 运行后端口径 | ${report.labStatus?.backendProfile ?? 'mac-metal'} |`);
  lines.push(`| 总墙钟耗时 | ${fmtSec(report.wallMs ?? 0)}（${report.wallMs ?? 0} ms） |`);
  if (report.budget) {
    lines.push(`| 预算上限与占比 | ${report.budget.maxWallSec}s（${(report.budget.maxWallSec / 3600).toFixed(1)}h），实测占比 ${fmtPct(report.budget.actualUtilizationRatio)}，预算内：${report.budget.withinBudget ? '是' : '否'} |`);
  }
  lines.push(`| 报告路径 | \`${report.boardControllability?.nightlyRebuild?.reportPath ?? 'out/nightly-rebuild/report.json'}\` |`);
  lines.push('');

  if (report.pipeline?.stages?.length) {
    lines.push('## 串行流水线阶段清单');
    lines.push('');
    lines.push('| 顺序 | 阶段 | 阻断项 | 状态 | 耗时 | 摘要 |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const st of report.pipeline.stages) {
      const summary = mdText(st.summary || st.error?.message || '—');
      lines.push(`| ${st.order} | ${st.label} (\`${st.id}\`) | ${st.blocking ? '是' : '否'} | ${statusBadge(st.status)} | ${fmtSec(st.wallMs)} | ${summary} |`);
    }
    lines.push('');
  }

  if (report.budget) {
    const b = report.budget;
    lines.push('## 夜间预算与 2 小时轮跑一半策略');
    lines.push('');
    lines.push('| 项 | 取值 |');
    lines.push('| --- | --- |');
    lines.push(`| 预算上限 | ${b.maxWallSec} 秒（触发阈值 ${b.triggerAboveSec} 秒） |`);
    lines.push(`| 轮跑策略 | \`${b.policyMode}\`（当前${b.splitHalfActive ? `已启用，原因：${b.splitHalfReason}` : `未触发，原因：${b.splitHalfReason}`}） |`);
    lines.push(`| 当日日期与奇偶 | ${b.date}（${b.dayParity === 'even' ? '偶数日' : b.dayParity === 'odd' ? '奇数日' : '—'}） |`);
    lines.push(`| 全量预估耗时 / 占比 | ${b.estimatedFullWallSec} 秒 / ${fmtPct(b.estimatedUtilizationRatio)} |`);
    if (b.previousActualWallSec != null) {
      lines.push(`| 上次实测耗时 | ${b.previousActualWallSec} 秒（来源：${b.previousReportSource ?? '历史记录'}） |`);
    }
    lines.push(`| 实测耗时 / 占比 | ${b.actualWallSec} 秒 / ${fmtPct(b.actualUtilizationRatio)} |`);
    const isProbeOnly = report.boardControllability?.nightlyRebuild?.coverage?.mode === 'probe-only';
    lines.push(`| 本晚覆盖集 | ${b.selectedWorks?.length ? b.selectedWorks.map((w) => `\`${w}\``).join('、') : (isProbeOnly ? '未跑已发布作品（仅探针）' : '无')} |`);
    lines.push(`| 次日待跑集 | ${b.nextDayWorks?.length ? b.nextDayWorks.map((w) => `\`${w}\``).join('、') : (isProbeOnly ? '未跑已发布作品（仅探针）' : '无（本晚已全量覆盖）')} |`);
    lines.push('');
  }

  lines.push('## 加锁探针终渲与看板可控栏接入');
  lines.push('');
  lines.push(`- 探针样片 \`${report.filmId ?? 'skeleton-calib'}\`：逐位一致帧 ${report.identicalFrames ?? 0}/${report.totalFrames ?? 0}，锁校验 \`${report.lockCheck ?? '—'}\`，失配交付件 ${report.mismatchedDeliverables?.length ?? 0}。`);
  if (report.controllabilityRow) {
    lines.push(`- 可控栏行（\`controllability-row/0.1\`）：\`overallPass=${report.controllabilityRow.overallPass}\`。`);
  }
  if (report.boardControllability?.nightlyRebuild) {
    const nr = report.boardControllability.nightlyRebuild;
    lines.push(`- 看板可控栏字段：\`ok=${nr.ok}\`，覆盖 ${nr.coverage.passedWorks}/${nr.coverage.coveredWorks.length}（全量 ${nr.coverage.totalWorks} 部），哈希 \`${nr.hashStatus}\`，容差 \`${nr.toleranceStatus}\`，总耗时 ${fmtSec(nr.wallMs)}（预算占比 ${fmtPct(nr.budgetUtilizationRatio)}）。`);
  }
  lines.push('');

  if (governance) {
    const { breakingChanges: b, alignmentCommits: a, usageBudget: u, capability: c, boardRejectionCorrelation: r } = governance;
    const sources = report && typeof report === 'object' && report.governanceSources && typeof report.governanceSources === 'object'
      ? report.governanceSources
      : null;
    const breakingNote = sources?.breakingEntries === 'unprovided' ? '（未接入变更明细）' : '';
    const historyNote = c.observedDays !== 0
      ? ''
      : sources?.boardHistory === 'unconnected'
        ? '（未接入看板历史）'
        : sources?.boardHistory === 'board-dir-missing'
          ? '（看板历史文件缺失）'
          : sources?.boardHistory === 'board-dir-none-as-of-date' || sources?.boardHistory === 'input-none-as-of-date'
            ? '（截至采集日无看板历史记录）'
            : sources?.boardHistory === 'board-dir-empty' || sources?.boardHistory === 'input-empty'
              ? '（看板历史为空）'
              : sources?.boardHistory === 'board-dir' || sources?.boardHistory === 'input'
                ? '（历史行缺少通过题数）'
                : '';
    lines.push('## 治理与风控摘要', '',
      `- 契约破坏性变更 ${b.count} 次，上限 ${b.threshold} 次${b.limitExceeded ? '，已超限' : ''}${breakingNote}。`,
      `- 对齐提交 ${a.alignmentCount}/${a.totalCount}（${fmtPct(a.ratio)}）${a.fanoutPaused ? '，暂停扇出' : ''}。`,
      `- 日预算（万 token）计划 ${u?.totalPlanned ?? '未测量'}，实耗 ${u?.totalActual ?? '未测量'}${u?.totalActual === null && u.knownSpent > 0 ? `（已知至少 ${u.knownSpent}）` : ''}，余量 ${fmtPct(u?.remainingRatio)}${u?.overBudget ? '，已超预算' : ''}${u?.reserveWarning ? '，停止派发新任务' : ''}。`,
      `- 连续观测 ${c.observedDays}/${c.windowDays} 天${historyNote}，通过题进展 ${Math.max(c.deltaPassed, c.newPassingCount ?? 0)} 题${c.newPassingCount ? `，窗首未通过的题中有 ${c.newPassingCount} 题通过` : ''}${c.status === 'inconclusive' ? '，题号记录不全，停滞未判定' : c.stalledWeek ? '，能力停滞，停止非能力事项' : ''}。`,
      `- 看板与打回率相关系数 ${r.pearsonR ?? '未测量'}（${r.sampleCount} 个样本）。`, '');
  }
  return `${lines.join('\n')}`;
}
