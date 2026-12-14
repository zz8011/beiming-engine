#!/usr/bin/env node
/**
 * 夜间流水线工作流辅助入口（供 conformance-5090.yml 与本机复现共用）：
 * 1. resolve-window：在 GitHub Actions 中查询工作流原始创建时间（run.created_at），
 *    锁定最近一个已结束的 UTC 日历日，避免 18:00 UTC 漏算、跨午夜排队或两种重跑方式漂移。
 * 2. read-date：严格校验已落盘的采集日期文件并输出 YYYY-MM-DD。
 * 3. preflight-git：重活前静默核验 HEAD、非浅克隆与 --since-as-filter 能力，绝不透传 Git stderr。
 * 4. check-prev-cache / update-budget-cache：共用同一份有效预算样本判定，
 *    允许真实超预算/超时红灯及实际完成帧渲染的样本跨夜留存，排除零帧失败与早退短耗时样本，并按采集日防逆序覆盖。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';
import { isMain } from '../../core/foundation/cli.mjs';
import { NIGHTLY_REBUILD_FORMAT, isCalendarDate, readPreviousNightlyTiming } from './rebuild.mjs';

const ISO_TS_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RUN_ID_RE = /^\d+$/;
const FULL_REF_RE = /^refs\/(?:heads|tags)\/\S+$/;
export const BUDGET_CACHE_PREFIX_BASE = 'nightly-rebuild-state-v2';

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !types.isProxy(v);

/** 解析严格 ISO-8601 时间戳并返回对应的 Date 对象。 */
export function parseIsoTimestamp(raw, label = '时间戳') {
  if (typeof raw !== 'string') throw new TypeError(`${label}必须是 ISO-8601 字符串`);
  const s = raw.trim();
  const m = ISO_TS_RE.exec(s);
  if (!m || !isCalendarDate(m[1])) throw new RangeError(`${label}不是合法的 ISO-8601 日期时间`);
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  const ss = Number(m[4]);
  if (hh > 23 || mm > 59 || ss > 59) throw new RangeError(`${label}时分秒越界`);
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw new RangeError(`${label}无法解析`);
  return new Date(ms);
}

/** 给定基准时刻，返回最近一个已完整结束的 UTC 日历日（YYYY-MM-DD）。 */
export function previousUtcCalendarDay(timestamp) {
  const dt = timestamp instanceof Date ? timestamp : parseIsoTimestamp(timestamp, '基准时间');
  if (!Number.isFinite(dt.getTime())) throw new RangeError('基准时间无效');
  const prev = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate() - 1));
  return prev.toISOString().slice(0, 10);
}

/** 从 GitHub REST API 读取本次工作流运行的不可变原始创建时间（created_at，不受重跑或排队影响）。 */
export async function fetchWorkflowRunCreatedAt({
  apiUrl = 'https://api.github.com',
  repository,
  runId,
  token = '',
  fetchImpl = globalThis.fetch,
  maxAttempts = 3,
  timeoutMs = 15_000,
  allowInsecureTestUrl = false,
} = {}) {
  if (typeof repository !== 'string' || !REPO_SLUG_RE.test(repository)) {
    throw new RangeError('GITHUB_REPOSITORY 格式无效');
  }
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    throw new RangeError('GITHUB_RUN_ID 格式无效');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('当前运行环境缺少 fetch 实现');
  }
  let baseUrl;
  try {
    baseUrl = new URL(apiUrl || 'https://api.github.com');
  } catch {
    throw new RangeError('GITHUB_API_URL 不是合法链接');
  }
  if (baseUrl.protocol !== 'https:' && !(allowInsecureTestUrl && baseUrl.protocol === 'http:')) {
    throw new RangeError('GITHUB_API_URL 必须使用 https 协议');
  }
  const base = baseUrl.toString().replace(/\/+$/, '');
  const endpoint = `${base}/repos/${repository}/actions/runs/${runId}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'beiming-nightly-ci',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  let lastReason = '请求失败';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await fetchImpl(endpoint, { method: 'GET', headers, signal: controller.signal });
      if (resp.ok) {
        let data;
        try {
          data = await resp.json();
        } catch {
          throw Object.assign(new Error('工作流运行接口返回非 JSON 内容'), { safePublic: true });
        }
        const createdAt = data?.created_at;
        parseIsoTimestamp(createdAt, 'run.created_at');
        return createdAt.trim();
      }
      lastReason = `HTTP ${resp.status}`;
      if (resp.status < 500 && resp.status !== 429) break;
    } catch (err) {
      if (err instanceof RangeError || err?.safePublic === true) throw err;
      lastReason = err?.name === 'AbortError' ? '请求超时' : '网络错误';
    } finally {
      clearTimeout(timer);
    }
  }
  throw Object.assign(new Error(`无法查询工作流原始创建时间（${lastReason}）`), { safePublic: true });
}

/** 解析本次夜间重建的采集日期窗口（GitHub Actions 必从原始 run.created_at 推导，本机支持 --date / --now）。 */
export async function resolveNightlyWindow({
  env = process.env,
  explicitDate = null,
  now = null,
  fetchImpl = globalThis.fetch,
  allowInsecureTestUrl = false,
} = {}) {
  if (explicitDate !== null && explicitDate !== undefined) {
    if (!isCalendarDate(explicitDate)) throw new RangeError(`--date 必须是合法的 YYYY-MM-DD 日历日期`);
    return { date: explicitDate, createdAt: null, source: 'explicit-date' };
  }
  if (env?.GITHUB_ACTIONS === 'true') {
    const createdAt = await fetchWorkflowRunCreatedAt({
      apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
      repository: env.GITHUB_REPOSITORY,
      runId: env.GITHUB_RUN_ID,
      token: env.GH_TOKEN || env.GITHUB_TOKEN || '',
      fetchImpl,
      allowInsecureTestUrl,
    });
    return { date: previousUtcCalendarDay(createdAt), createdAt, source: 'github-run-created-at' };
  }
  const anchor = now ?? new Date().toISOString();
  const parsed = parseIsoTimestamp(anchor, '--now');
  return { date: previousUtcCalendarDay(parsed), createdAt: parsed.toISOString(), source: 'local-clock' };
}

function safeGitFailureDetail(error) {
  if (typeof error?.status === 'number') return `退出码 ${error.status}`;
  if (typeof error?.signal === 'string' && /^[A-Z0-9_]+$/.test(error.signal)) return `信号 ${error.signal}`;
  if (typeof error?.code === 'string' && /^[A-Z0-9_.-]+$/i.test(error.code)) return `错误码 ${error.code}`;
  return '执行失败';
}

/** 重活前核验 Git 完整历史与 --since-as-filter 能力，捕获并丢弃全部 Git stderr，仅返回固定说明与退出状态。 */
export function preflightGit({ cwd = process.cwd(), execFileImpl = execFileSync } = {}) {
  const runStep = (label, args) => {
    try {
      return String(execFileImpl('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (error) {
      throw Object.assign(new Error(`自托管运行器 Git 预检失败（${label}：${safeGitFailureDetail(error)}）`), {
        code: 'nightly.git-preflight-failed',
        exitCode: 3,
      });
    }
  };
  runStep('校验 HEAD', ['rev-parse', '--verify', 'HEAD']);
  const shallow = runStep('校验浅克隆状态', ['rev-parse', '--is-shallow-repository']).trim();
  if (shallow !== 'false') {
    throw Object.assign(new Error('自托管运行器处于浅克隆状态，无法完整采集治理提交'), {
      code: 'nightly.git-shallow-clone',
      exitCode: 3,
    });
  }
  runStep('校验 --since-as-filter 支持', ['log', '--since-as-filter=1970-01-01T00:00:00Z', '--max-count=0', '--']);
  return { ok: true };
}

/**
 * 恢复与保存共用的有效预算样本判定：
 * - 必须是合法 nightly-rebuild-report/0.1，非参数错误（exit 2）/ 浏览器缺失（exit 3）/ Git 早退；
 * - 顶层 ok/pass/exitCode、budget.date/actualWallSec/withinBudget/deadlineExceeded 与 wallMs 必须交叉自洽；
 * - 必须具备真实工作量证据：真实超预算（ok=false, exitCode=1, withinBudget=false, actualWallSec > maxWallSec）、
 *   真实触发预算截止（ok=false, exitCode=1, withinBudget=false, deadlineExceeded=true, actualWallSec > 0 且含超时告警或接近上限），
 *   或已发布作品实际完成至少 1 帧渲染（totalFramesRendered > 0）。
 *   全零帧渲染失败、首帧前早退与自相矛盾/负耗时缓存均被拒绝。
 */
export function isValidBudgetSample(report) {
  if (!isPlainObj(report)) return false;
  if (report.format !== NIGHTLY_REBUILD_FORMAT) return false;
  if (typeof report.ok !== 'boolean' || report.pass !== report.ok) return false;
  if (report.exitCode !== 0 && report.exitCode !== 1) return false;
  if ((report.exitCode === 0) !== report.ok) return false;
  if (report.error?.code === 'nightly.governance-git-failed') return false;
  if (!isCalendarDate(report.date)) return false;
  if (typeof report.wallMs !== 'number' || !Number.isFinite(report.wallMs) || report.wallMs < 0) return false;

  const b = report.budget;
  if (!isPlainObj(b)) return false;
  if (b.date !== report.date) return false;
  if (typeof b.actualWallSec !== 'number' || !Number.isFinite(b.actualWallSec) || b.actualWallSec < 0) return false;
  const expectedActualWallSec = Math.round((report.wallMs / 1000) * 1000) / 1000;
  if (b.actualWallSec !== expectedActualWallSec) return false;
  if (typeof b.maxWallSec !== 'number' || !Number.isFinite(b.maxWallSec) || b.maxWallSec <= 0) return false;
  if (typeof b.withinBudget !== 'boolean' || typeof b.deadlineExceeded !== 'boolean') return false;
  const budgetLimitMs = b.maxWallSec * 1000;
  const expectedWithinBudget = !b.deadlineExceeded && report.wallMs <= budgetLimitMs;
  if (b.withinBudget !== expectedWithinBudget) return false;
  if (b.withinBudget && b.actualWallSec > b.maxWallSec) return false;
  if ((!b.withinBudget || b.deadlineExceeded) && (report.ok !== false || report.exitCode !== 1)) return false;

  const hasExplicitDeadlineAlert = report.error?.code === 'nightly.budget-deadline-exceeded'
    || (Array.isArray(report.alerts) && report.alerts.some((a) => isPlainObj(a) && a.code === 'nightly.budget-deadline-exceeded'));
  const hasAnyDeadlineSignal = hasExplicitDeadlineAlert || report.published?.deadlineExceeded === true;
  const hasOverBudgetAlert = report.error?.code === 'nightly.budget-exceeded'
    || (Array.isArray(report.alerts) && report.alerts.some((a) => isPlainObj(a) && a.code === 'nightly.budget-exceeded'));

  // 在检查帧数之前先彻底拦截所有同层与跨层矛盾的预算/超时/作品状态
  if (isPlainObj(report.published)) {
    if (report.published.deadlineExceeded === true && report.published.ok !== false) return false;
    if (report.published.deadlineExceeded === true && b.deadlineExceeded !== true) return false;
    if (report.published.ok === false && report.ok === true) return false;
    if (report.published.ok === true && Array.isArray(report.published.works)
      && report.published.works.some((w) => isPlainObj(w) && w.ok === false)) return false;
  }
  if (b.withinBudget && (hasAnyDeadlineSignal || hasOverBudgetAlert)) return false;
  if (!b.deadlineExceeded && hasAnyDeadlineSignal) return false;
  if (b.deadlineExceeded && hasOverBudgetAlert) return false;
  if (b.deadlineExceeded) {
    // 严格按 rebuild.mjs 生产截止时间公式（maxWallSec*1000 - min(30s, 5%)）校验 wallMs，且必须具备显式截止告警或错误码
    const flushReserveMs = Math.min(30_000, Math.floor(budgetLimitMs * 0.05));
    const minDeadlineMs = Math.max(1, budgetLimitMs - flushReserveMs);
    const meetsDeadlineFloor = report.wallMs >= minDeadlineMs;
    const validDeadlineEvidence = b.withinBudget === false
      && report.ok === false
      && report.exitCode === 1
      && meetsDeadlineFloor
      && hasExplicitDeadlineAlert;
    if (!validDeadlineEvidence) return false;
  }
  if (!b.withinBudget && !b.deadlineExceeded) {
    if (!(report.wallMs > budgetLimitMs) || report.ok !== false || report.exitCode !== 1 || !hasOverBudgetAlert) return false;
  }

  const realBudgetRed = b.deadlineExceeded === true || b.withinBudget === false;
  const works = Array.isArray(report.published?.works) ? report.published.works : [];
  const renderedAnyPublishedFrame = works.some(
    (w) => isPlainObj(w) && Number.isInteger(w.totalFramesRendered) && w.totalFramesRendered > 0,
  );
  return realBudgetRed || renderedAnyPublishedFrame;
}

/** 从带采集日的 v2 预算缓存键中提取 YYYY-MM-DD（nightly-rebuild-state-v2-<ref>-<YYYY-MM-DD>-<runId>-<attempt>）。 */
export function extractBudgetCacheDateFromKey(key, refName) {
  if (typeof key !== 'string' || typeof refName !== 'string' || !refName.trim()) return null;
  const prefix = `${BUDGET_CACHE_PREFIX_BASE}-${refName}-`;
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const m = /^(\d{4}-\d{2}-\d{2})-\d+-\d+$/.exec(rest);
  if (!m || !isCalendarDate(m[1])) return null;
  return m[1];
}

/**
 * 完整枚举指定完整 ref（如 refs/heads/main）下的全部 v2 预算缓存条目。
 * 强制校验 fullRef 匹配，并在达到分页上限仍满页时报错（fail-closed，绝不返回截断子集）。
 */
export async function listRemoteBudgetCaches({
  apiUrl = 'https://api.github.com',
  repository,
  fullRef,
  refName,
  token = '',
  fetchImpl = globalThis.fetch,
  maxPages = 5,
  maxAttempts = 3,
  timeoutMs = 15_000,
  allowInsecureTestUrl = false,
} = {}) {
  if (typeof repository !== 'string' || !REPO_SLUG_RE.test(repository)) {
    throw new RangeError('GITHUB_REPOSITORY 格式无效');
  }
  if (typeof fullRef !== 'string' || !FULL_REF_RE.test(fullRef)) {
    throw new RangeError('GITHUB_REF 必须是完整引用（如 refs/heads/main）');
  }
  if (typeof refName !== 'string' || !refName.trim()) {
    throw new RangeError('GITHUB_REF_NAME 缺失或为空');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('当前运行环境缺少 fetch 实现');
  }
  let baseUrl;
  try {
    baseUrl = new URL(apiUrl || 'https://api.github.com');
  } catch {
    throw new RangeError('GITHUB_API_URL 不是合法链接');
  }
  if (baseUrl.protocol !== 'https:' && !(allowInsecureTestUrl && baseUrl.protocol === 'http:')) {
    throw new RangeError('GITHUB_API_URL 必须使用 https 协议');
  }
  const base = baseUrl.toString().replace(/\/+$/, '');
  const prefix = `${BUDGET_CACHE_PREFIX_BASE}-${refName}-`;
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'beiming-nightly-ci',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const matched = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const endpoint = `${base}/repos/${repository}/actions/caches?ref=${encodeURIComponent(fullRef)}&key=${encodeURIComponent(prefix)}&sort=created_at&direction=desc&per_page=100&page=${page}`;
    let pageData = null;
    let lastReason = '请求失败';
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const resp = await fetchImpl(endpoint, { method: 'GET', headers, signal: controller.signal });
        if (resp.ok) {
          pageData = await resp.json();
          break;
        }
        lastReason = `HTTP ${resp.status}`;
        if (resp.status < 500 && resp.status !== 429) break;
      } catch (err) {
        lastReason = err?.name === 'AbortError' ? '请求超时' : '网络错误';
      } finally {
        clearTimeout(timer);
      }
    }
    if (!pageData || !Array.isArray(pageData.actions_caches)) {
      throw Object.assign(new Error(`无法查询远端预算缓存列表（${lastReason}）`), { safePublic: true });
    }
    const items = pageData.actions_caches;
    for (const item of items) {
      if (item?.ref !== fullRef) continue;
      const date = extractBudgetCacheDateFromKey(item?.key, refName);
      if (date) {
        matched.push({
          key: item.key,
          date,
          createdAt: typeof item.created_at === 'string' ? item.created_at : '',
        });
      }
    }
    const totalCount = typeof pageData.total_count === 'number' && Number.isInteger(pageData.total_count)
      ? pageData.total_count
      : null;
    if (items.length < 100) return matched;
    if (totalCount !== null && page * 100 >= totalCount) return matched;
    if (page === maxPages) {
      throw Object.assign(new Error('远端预算缓存分页超过查询上限，无法确认完整集合'), { safePublic: true });
    }
  }
  return matched;
}

/** 查询共享远端 GitHub Actions Cache 中同完整 ref 已落盘的最新采集日。 */
export async function fetchLatestRemoteBudgetCacheDate(options = {}) {
  const caches = await listRemoteBudgetCaches(options);
  let latestDate = null;
  for (const item of caches) {
    if (!latestDate || item.date > latestDate) latestDate = item.date;
  }
  return latestDate;
}

/** 从同完整 ref 的 v2 远端缓存中，按采集日选出不晚于 currentDate 的最新精确缓存键供恢复。 */
export async function selectPreviousRemoteBudgetCacheKey({ currentDate, ...listOpts } = {}) {
  if (!isCalendarDate(currentDate)) throw new RangeError('--current-date 必须是合法 YYYY-MM-DD 日历日期');
  const caches = await listRemoteBudgetCaches(listOpts);
  let best = null;
  for (const item of caches) {
    if (item.date > currentDate) continue;
    if (!best || item.date > best.date || (item.date === best.date && item.createdAt > best.createdAt)) {
      best = item;
    }
  }
  return best;
}

function readJsonStrict(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return { raw, data: JSON.parse(raw) };
}

/** 核验恢复的历史预算缓存：与保存端共用 isValidBudgetSample，且禁止用晚于当前采集日的缓存污染旧重跑。 */
export function checkPreviousBudgetCache({ file, currentDate = null } = {}) {
  if (!file || !fs.existsSync(file)) return { usable: false, reason: 'missing' };
  let data;
  try {
    ({ data } = readJsonStrict(file));
  } catch {
    return { usable: false, reason: 'invalid-json' };
  }
  if (!isValidBudgetSample(data)) return { usable: false, reason: 'invalid-sample' };
  if (currentDate !== null && currentDate !== undefined) {
    if (!isCalendarDate(currentDate)) throw new RangeError('--current-date 必须是合法 YYYY-MM-DD 日历日期');
    if (data.date > currentDate) {
      return { usable: false, reason: 'newer-than-current-date', cachedDate: data.date, currentDate };
    }
  }
  const timing = readPreviousNightlyTiming({ prevReport: data });
  if (!timing || typeof timing.actualWallSec !== 'number' || !Number.isFinite(timing.actualWallSec) || timing.actualWallSec < 0) {
    return { usable: false, reason: 'timing-unreadable' };
  }
  return {
    usable: true,
    date: data.date,
    actualWallSec: timing.actualWallSec,
    withinBudget: timing.withinBudget,
  };
}

function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* 清理尽力而为 */ }
    throw err;
  }
}

/**
 * 决定是否将本次报告写回跨夜预算缓存：
 * - 新报告必须通过 isValidBudgetSample；
 * - 若本地已有有效缓存且采集日期晚于本次报告（旧运行晚完成），拒绝倒退覆盖；
 * - 在 GitHub Actions 环境中再查询远端共享缓存键中的最新采集日，防止跨作业并发/错序导致旧日盖过新日。
 */
export async function updateBudgetCache({
  reportFile,
  stateFile,
  env = process.env,
  fetchImpl = globalThis.fetch,
  allowInsecureTestUrl = false,
} = {}) {
  if (!reportFile || !fs.existsSync(reportFile)) return { saved: false, reason: 'missing-report' };
  let nextRaw;
  let nextData;
  try {
    ({ raw: nextRaw, data: nextData } = readJsonStrict(reportFile));
  } catch {
    return { saved: false, reason: 'invalid-report-json' };
  }
  if (!isValidBudgetSample(nextData)) return { saved: false, reason: 'invalid-sample' };

  if (stateFile && fs.existsSync(stateFile)) {
    try {
      const { data: prevData } = readJsonStrict(stateFile);
      if (isValidBudgetSample(prevData) && prevData.date > nextData.date) {
        return {
          saved: false,
          reason: 'older-than-existing',
          existingDate: prevData.date,
          candidateDate: nextData.date,
        };
      }
    } catch {
      // 既有损坏缓存可被新有效样本安全替换
    }
  }

  if (env?.GITHUB_ACTIONS === 'true') {
    let remoteLatestDate;
    try {
      remoteLatestDate = await fetchLatestRemoteBudgetCacheDate({
        apiUrl: env.GITHUB_API_URL || 'https://api.github.com',
        repository: env.GITHUB_REPOSITORY,
        fullRef: env.GITHUB_REF,
        refName: env.GITHUB_REF_NAME,
        token: env.GH_TOKEN || env.GITHUB_TOKEN || '',
        fetchImpl,
        allowInsecureTestUrl,
      });
    } catch {
      return { saved: false, reason: 'remote-cache-check-failed' };
    }
    if (remoteLatestDate && remoteLatestDate > nextData.date) {
      return {
        saved: false,
        reason: 'older-than-remote-cache',
        existingDate: remoteLatestDate,
        candidateDate: nextData.date,
      };
    }
  }

  writeFileAtomic(stateFile, nextRaw);
  return { saved: true, date: nextData.date };
}

function parseFlags(args, allowed) {
  const opts = Object.create(null);
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) throw new RangeError('不支持的位置参数');
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!allowed.includes(key)) throw new RangeError(`未知参数 --${key}`);
    const val = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (val === undefined || !val.trim()) throw new RangeError(`参数 --${key} 缺少取值`);
    opts[key] = val;
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'resolve-window') {
      const opts = parseFlags(rest, ['out', 'date', 'now']);
      const res = await resolveNightlyWindow({
        env: process.env,
        explicitDate: opts.date ?? null,
        now: opts.now ?? null,
      });
      if (opts.out) writeFileAtomic(opts.out, `${res.date}\n`);
      process.stdout.write(`${res.date}\n`);
      return 0;
    }
    if (cmd === 'read-date') {
      const opts = parseFlags(rest, ['file']);
      if (!opts.file) throw new RangeError('缺少 --file');
      const raw = fs.readFileSync(opts.file, 'utf8').trim();
      if (!isCalendarDate(raw)) throw new RangeError('采集日期文件内容不是合法 YYYY-MM-DD');
      process.stdout.write(`${raw}\n`);
      return 0;
    }
    if (cmd === 'preflight-git') {
      const opts = parseFlags(rest, ['cwd']);
      preflightGit({ cwd: opts.cwd ?? process.cwd() });
      return 0;
    }
    if (cmd === 'select-prev-cache-key') {
      const opts = parseFlags(rest, ['current-date']);
      if (!opts['current-date']) throw new RangeError('缺少 --current-date');
      if (process.env.GITHUB_ACTIONS !== 'true') return 0;
      const selected = await selectPreviousRemoteBudgetCacheKey({
        currentDate: opts['current-date'],
        apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
        repository: process.env.GITHUB_REPOSITORY,
        fullRef: process.env.GITHUB_REF,
        refName: process.env.GITHUB_REF_NAME,
        token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
      });
      if (selected?.key) process.stdout.write(`${selected.key}\n`);
      return 0;
    }
    if (cmd === 'check-prev-cache') {
      const opts = parseFlags(rest, ['file', 'current-date']);
      if (!opts.file) throw new RangeError('缺少 --file');
      const res = checkPreviousBudgetCache({ file: opts.file, currentDate: opts['current-date'] ?? null });
      if (!res.usable) {
        process.stderr.write(`::warning::忽略不可用或越期的历史预算缓存（原因：${res.reason}）\n`);
        return 1;
      }
      return 0;
    }
    if (cmd === 'update-budget-cache') {
      const opts = parseFlags(rest, ['report', 'state']);
      if (!opts.report || !opts.state) throw new RangeError('缺少 --report 或 --state');
      const res = await updateBudgetCache({ reportFile: opts.report, stateFile: opts.state, env: process.env });
      return res.saved ? 0 : 1;
    }
    process.stderr.write('::error::未知子命令，支持 resolve-window / read-date / preflight-git / select-prev-cache-key / check-prev-cache / update-budget-cache\n');
    return 2;
  } catch (err) {
    const code = Number.isInteger(err?.exitCode) ? err.exitCode : 2;
    const isControlled = err instanceof RangeError
      || err instanceof TypeError
      || (typeof err?.code === 'string' && err.code.startsWith('nightly.'))
      || err?.safePublic === true;
    const errCodeTag = typeof err?.code === 'string' && /^[A-Z0-9_.-]+$/i.test(err.code) ? `（${err.code}）` : '';
    const msg = isControlled && typeof err?.message === 'string'
      ? err.message
      : `夜间工作流辅助步骤执行失败${errCodeTag}`;
    process.stderr.write(`::error::${msg}\n`);
    return code;
  }
}

if (isMain(import.meta.url)) {
  const exitCode = await main();
  process.exit(exitCode);
}
