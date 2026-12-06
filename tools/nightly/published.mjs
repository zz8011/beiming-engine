// 夜间重建已发布作品基线核验、跨后端容差校验与 2 小时轮跑预算调度（tools/nightly/published.mjs）。
// 读取 beiming/sources/legacy-page/baselines/published-baselines.json：
// - 完整作品登记守卫：校验基线清单覆盖全部已发布作品（beiming-10s / chendu / du），绝不因删作品而把剩余当全量；
// - 帧表 1:1 对应与阈值硬门：Mac 与 5090 帧表的 id/帧号严格 1:1 对应且非空，两种容差模式共用必填且范围受限的阈值校验；
// - 跨后端参考图防自比：实算容差门比对前先按登记 Mac RGB8 SHA-256 逐字节核验参考图，杜绝错放 5090 图自比满分；
// - 真截止时间与次日联动调度：贯穿传递 deadlineMs/AbortSignal 提前留出落盘余量，并支持读取上次实测耗时自动切入轮跑一半。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareImages } from '../baseline/lib/metrics.mjs';
import { readFilmDocument } from '../lib/film-json.mjs';
import { PUBLISHED_WORKS, loadLegacyLock } from '../../beiming/sources/legacy-page/locks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');

let legacyModulesPromise = null;
function loadLegacyModules() {
  legacyModulesPromise ??= Promise.all([
    import('../../beiming/kernel/eval/input.mjs'),
    import('../../beiming/kernel/film-upgrade.mjs'),
    import('../../beiming/sources/legacy-page/baseline-png.mjs'),
    import('../../beiming/sources/legacy-page/caps.mjs'),
    import('../../beiming/sources/legacy-page/host.mjs'),
  ]).then(([inputMod, upgradeMod, pngMod, capsMod, hostMod]) => ({
    eventsTable: inputMod.eventsTable,
    shotInput: inputMod.shotInput,
    upgradeFilmV2ToV3: upgradeMod.upgradeFilmV2ToV3,
    decodePNG: pngMod.decodePNG,
    THREE_VERSION: capsMod.THREE_VERSION,
    LEGACY_PAGE_VERSION: capsMod.VERSION,
    openLegacyPage: hostMod.open,
    loadLegacyLock,
    PUBLISHED_WORKS,
  }));
  return legacyModulesPromise;
}

export const DEFAULT_BASELINES_FILE = path.join(
  REPO,
  'beiming',
  'sources',
  'legacy-page',
  'baselines',
  'published-baselines.json',
);
export const REGISTERED_PUBLISHED_WORKS = PUBLISHED_WORKS;
export const DEFAULT_NIGHTLY_MAX_WALL_SEC = 7200;
export const DEFAULT_SPLIT_HALF_MODE = 'alternate-half-nightly';
const ALLOWED_POLICY_MODES = new Set(['alternate-half-nightly', 'full-nightly']);

/** 标定跨后端容差阈值的独立安全上下界（防空阈值或极端放宽阈值导致假绿）。 */
export const TOLERANCE_THRESHOLD_BOUNDS = Object.freeze({
  psnrMin: Object.freeze({ min: 30, max: 100 }),
  ssimMin: Object.freeze({ min: 0.95, max: 1.0 }),
  maxFracAbove2: Object.freeze({ min: 0, max: 0.25 }),
  maxFracAbove5: Object.freeze({ min: 0, max: 0.1 }),
});

const HASH_RE = /^sha256:[0-9a-f]{64}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (v, digits = 6) => Math.round(v * 10 ** digits) / 10 ** digits;

function isPastDeadline(deadlineMs, signal) {
  if (signal?.aborted) return true;
  return typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) && Date.now() >= deadlineMs;
}

function makeDeadlineError(where) {
  return Object.assign(new Error(`夜间重建触达预算截止时间，已在 ${where} 主动中断以便落盘红灯报告`), {
    code: 'nightly.budget-deadline-exceeded',
    isDeadlineError: true,
  });
}

function raceDeadline(promise, { deadlineMs, signal, where, onAbort } = {}) {
  if (isPastDeadline(deadlineMs, signal)) {
    try { onAbort?.(); } catch { /* ignore */ }
    promise.catch(() => {});
    return Promise.reject(makeDeadlineError(where));
  }
  const hasDeadline = typeof deadlineMs === 'number' && Number.isFinite(deadlineMs);
  if (!hasDeadline && !signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener('abort', onTrigger);
    };
    const onTrigger = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try { onAbort?.(); } catch { /* ignore */ }
      reject(makeDeadlineError(where));
    };
    if (signal) signal.addEventListener('abort', onTrigger, { once: true });
    if (hasDeadline) {
      timer = setTimeout(onTrigger, Math.max(1, deadlineMs - Date.now()));
    }
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/** 校验 YYYY-MM-DD 日历日期合法性（不依赖 Date 解析与时区偏移）。 */
export function isCalendarDate(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/** 将 YYYY-MM-DD 日历日期转为确定性连续日序号（纯公历整数运算，无时区漂移）。 */
export function calendarDayNumber(date) {
  if (!isCalendarDate(date)) {
    throw Object.assign(new RangeError(`日期必须是合法的 YYYY-MM-DD 格式，收到 ${String(date)}`), {
      code: 'usage.invalid-date',
      exitCode: 2,
    });
  }
  const [year, month, day] = date.split('-').map(Number);
  const y = month <= 2 ? year - 1 : year;
  const yearOfEra = y - Math.floor(y / 400) * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  return Math.floor(y / 400) * 146097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
}

/** 校验两种容差模式共用的必填、有限且在安全上下界内的阈值对象（防止空阈值或篡改门限假绿）。 */
export function validateToleranceThresholds(thresholds) {
  const reasons = [];
  if (!isPlainObj(thresholds)) {
    return { ok: false, reasons: ['缺少 calibratedCrossBackend.thresholds 阈值对象'] };
  }
  for (const [key, bounds] of Object.entries(TOLERANCE_THRESHOLD_BOUNDS)) {
    const val = thresholds[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      reasons.push(`阈值 ${key} 缺失或不是有限数`);
    } else if (val < bounds.min || val > bounds.max) {
      reasons.push(`阈值 ${key}=${val} 超出允许范围 [${bounds.min}, ${bounds.max}]`);
    }
  }
  if (
    typeof thresholds.maxFracAbove5 === 'number'
    && typeof thresholds.maxFracAbove2 === 'number'
    && thresholds.maxFracAbove5 > thresholds.maxFracAbove2
  ) {
    reasons.push(`阈值 maxFracAbove5(${thresholds.maxFracAbove5}) 不得大于 maxFracAbove2(${thresholds.maxFracAbove2})`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** 严格校验 Mac 基线帧表与 5090 帧表的 id 与帧号逐项 1:1 对应且非空（杜绝少录帧或 0 帧假绿）。 */
export function validateFrameCorrespondence(macFrames, rtxFrames) {
  const reasons = [];
  if (!Array.isArray(macFrames) || macFrames.length === 0) {
    return { ok: false, reasons: ['Mac 基线帧表为空'] };
  }
  if (!Array.isArray(rtxFrames) || rtxFrames.length === 0) {
    return { ok: false, reasons: ['5090 帧表为空（禁止 0 帧通过）'] };
  }
  const macById = new Map();
  for (const f of macFrames) {
    if (!Number.isSafeInteger(f?.frame) || f.frame < 0 || f.id !== `f${String(f.frame).padStart(6, '0')}` || !HASH_RE.test(String(f?.hash ?? ''))) {
      reasons.push(`Mac 基线帧 ${String(f?.id)} 格式非法`);
      continue;
    }
    if (macById.has(f.id)) reasons.push(`Mac 基线存在重复帧 ${f.id}`);
    macById.set(f.id, f);
  }
  const rtxById = new Map();
  for (const f of rtxFrames) {
    if (!Number.isSafeInteger(f?.frame) || f.frame < 0 || f.id !== `f${String(f.frame).padStart(6, '0')}` || !HASH_RE.test(String(f?.hash ?? ''))) {
      reasons.push(`5090 帧 ${String(f?.id)} 格式非法或缺少 sha256 哈希`);
      continue;
    }
    if (rtxById.has(f.id)) reasons.push(`5090 帧表存在重复帧 ${f.id}`);
    rtxById.set(f.id, f);
  }
  for (const [id, macF] of macById.entries()) {
    const rtxF = rtxById.get(id);
    if (!rtxF) {
      reasons.push(`5090 帧表缺失已登记 Mac 帧 ${id}`);
    } else if (rtxF.frame !== macF.frame) {
      reasons.push(`帧 ${id} 帧号不一致（Mac=${macF.frame}，5090=${rtxF.frame}）`);
    }
  }
  for (const id of rtxById.keys()) {
    if (!macById.has(id)) {
      reasons.push(`5090 帧表存在未在 Mac 基线登记的多余帧 ${id}`);
    }
  }
  return { ok: reasons.length === 0, reasons, macById, rtxById };
}

/** 校验基线文档必须包含全部已登记的已发布作品（防止删掉作品后把剩余当全量）。 */
export function assertPublishedWorksComplete(doc, requiredWorks = REGISTERED_PUBLISHED_WORKS) {
  if (!isPlainObj(doc?.works)) {
    throw Object.assign(new Error('已发布作品基线清单缺少 works 对象'), {
      code: 'nightly.baseline-invalid',
      exitCode: 1,
    });
  }
  const missingWorks = requiredWorks.filter((id) => !Object.hasOwn(doc.works, id));
  if (missingWorks.length > 0) {
    throw Object.assign(
      new Error(`已发布作品基线清单缺失已登记作品：${missingWorks.join('、')}（必须包含 ${requiredWorks.join('、')}）`),
      { code: 'nightly.baseline-incomplete', exitCode: 1 },
    );
  }
}

/** 读取并校验 published-baselines.json（schema、全部已发布作品完整性、帧格式）。 */
export function loadPublishedBaselines(baselinesFile = DEFAULT_BASELINES_FILE, { requiredWorks = REGISTERED_PUBLISHED_WORKS } = {}) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(baselinesFile, 'utf8'));
  } catch (e) {
    throw Object.assign(new Error(`无法读取或解析已发布作品基线清单：${e.code ?? e.name}`), {
      code: 'nightly.baseline-load-error',
      exitCode: 1,
    });
  }
  if (!isPlainObj(doc) || doc.schema !== 'legacy-page-baselines/1') {
    throw Object.assign(new Error(`已发布作品基线清单 schema 非法：${String(doc?.schema)}`), {
      code: 'nightly.baseline-invalid',
      exitCode: 1,
    });
  }
  assertPublishedWorksComplete(doc, requiredWorks);
  for (const [workId, entry] of Object.entries(doc.works)) {
    if (!isPlainObj(entry) || !Array.isArray(entry.frames) || entry.frames.length === 0) {
      throw Object.assign(new Error(`已发布作品 ${workId} 缺少有效基线帧表`), {
        code: 'nightly.baseline-invalid',
        exitCode: 1,
      });
    }
    const seen = new Set();
    for (const f of entry.frames) {
      if (!Number.isSafeInteger(f?.frame) || f.frame < 0 || f.id !== `f${String(f.frame).padStart(6, '0')}` || !HASH_RE.test(String(f?.hash ?? '')) || seen.has(f.id)) {
        throw Object.assign(new Error(`已发布作品 ${workId} 基线帧 ${String(f?.id)} 重复或缺少合法帧号与 sha256 哈希`), {
          code: 'nightly.baseline-invalid',
          exitCode: 1,
        });
      }
      seen.add(f.id);
    }
  }
  return doc;
}

/**
 * 确定性夜间预算与轮跑一半调度器：
 * - 校验基线包含全部已登记已发布作品；
 * - 依据 nightlyBudget.maxWallSec（默认 7200s）、splitHalfPolicy（alternate-half-nightly）及上次实测耗时决定是否轮跑一半；
 * - 触发条件：显式传 splitHalf=true，或 splitHalf='auto' 且（全量预估耗时 > triggerAboveSec 或上次实测超时/超预算）；
 * - 奇偶日分组确定性互斥覆盖全部作品，连续两天合集等于全量作品集。
 */
export function planNightlyWorkSchedule({
  baselines,
  date = new Date().toISOString().slice(0, 10),
  splitHalf = 'auto',
  worksFilter = null,
  estimatedWallSec = null,
  maxWallSec = null,
  previousActualWallSec = null,
  previousWithinBudget = null,
  previousReportSource = null,
  requiredWorks = REGISTERED_PUBLISHED_WORKS,
} = {}) {
  const dayOrdinal = calendarDayNumber(date);
  const dayParity = ((dayOrdinal % 2) + 2) % 2 === 0 ? 'even' : 'odd';

  assertPublishedWorksComplete(baselines, requiredWorks);

  const budgetCfg = isPlainObj(baselines?.nightlyBudget) ? baselines.nightlyBudget : {};
  const policyCfg = isPlainObj(budgetCfg.splitHalfPolicy) ? budgetCfg.splitHalfPolicy : {};
  const resolvedMaxWallSec = maxWallSec ?? budgetCfg.maxWallSec ?? DEFAULT_NIGHTLY_MAX_WALL_SEC;
  if (typeof resolvedMaxWallSec !== 'number' || !Number.isFinite(resolvedMaxWallSec) || resolvedMaxWallSec <= 0) {
    throw Object.assign(new RangeError(`maxWallSec 必须是正有限数，收到 ${String(resolvedMaxWallSec)}`), {
      code: 'usage.invalid-max-wall-sec',
      exitCode: 2,
    });
  }
  const triggerAboveSec = maxWallSec ?? policyCfg.triggerAboveSec ?? resolvedMaxWallSec;
  const rawPolicyMode = typeof policyCfg.mode === 'string' && policyCfg.mode ? policyCfg.mode : DEFAULT_SPLIT_HALF_MODE;
  const policyMode = ALLOWED_POLICY_MODES.has(rawPolicyMode) ? rawPolicyMode : DEFAULT_SPLIT_HALF_MODE;

  const registeredWorks = Object.keys(baselines.works);
  let candidateWorks = registeredWorks;
  let isSubsetFilter = false;
  if (Array.isArray(worksFilter) && worksFilter.length > 0) {
    const unknown = worksFilter.filter((w) => !registeredWorks.includes(w));
    if (unknown.length > 0) {
      throw Object.assign(
        new RangeError(`未知已发布作品：${unknown.join('、')}（已登记：${registeredWorks.join('、')}）`),
        { code: 'usage.invalid-works', exitCode: 2 },
      );
    }
    candidateWorks = [...new Set(worksFilter)];
    isSubsetFilter = candidateWorks.length < registeredWorks.length;
  }

  const perWorkBudget = isPlainObj(budgetCfg.works) ? budgetCfg.works : {};
  const estimateFor = (workId) => {
    const rec = perWorkBudget[workId];
    return typeof rec?.fullRebuildSec === 'number' && Number.isFinite(rec.fullRebuildSec) ? rec.fullRebuildSec : 0;
  };
  const sumCandidateSec = candidateWorks.reduce((sum, id) => sum + estimateFor(id), 0);
  const staticEstimatedWallSec = estimatedWallSec !== null && estimatedWallSec !== undefined
    ? estimatedWallSec
    : (candidateWorks.length === registeredWorks.length && typeof budgetCfg.fullRebuildTotalSec === 'number'
        ? budgetCfg.fullRebuildTotalSec
        : round(sumCandidateSec, 2));
  if (typeof staticEstimatedWallSec !== 'number' || !Number.isFinite(staticEstimatedWallSec) || staticEstimatedWallSec < 0) {
    throw Object.assign(new RangeError(`estimatedWallSec 必须是非负有限数，收到 ${String(staticEstimatedWallSec)}`), {
      code: 'usage.invalid-estimated-wall',
      exitCode: 2,
    });
  }

  const prevOverBudget = previousWithinBudget === false
    || (typeof previousActualWallSec === 'number' && Number.isFinite(previousActualWallSec) && previousActualWallSec > triggerAboveSec);
  const resolvedEstimatedFullWallSec = typeof previousActualWallSec === 'number' && Number.isFinite(previousActualWallSec) && previousActualWallSec > staticEstimatedWallSec
    ? round(previousActualWallSec, 2)
    : staticEstimatedWallSec;

  let splitHalfActive = false;
  let splitHalfReason = 'within-budget-full';
  if (splitHalf === true) {
    splitHalfActive = true;
    splitHalfReason = 'explicit-flag';
  } else if (splitHalf === false) {
    splitHalfActive = false;
    splitHalfReason = 'explicit-disabled';
  } else if (prevOverBudget) {
    splitHalfActive = true;
    splitHalfReason = 'previous-run-over-budget';
  } else if (resolvedEstimatedFullWallSec > triggerAboveSec) {
    splitHalfActive = true;
    splitHalfReason = 'over-budget-estimate';
  }

  let selectedWorks = [...candidateWorks];
  let nextDayWorks = [];
  if (splitHalfActive && candidateWorks.length > 1) {
    const evenBucket = [];
    const oddBucket = [];
    candidateWorks.forEach((workId, idx) => {
      if (idx % 2 === 0) evenBucket.push(workId);
      else oddBucket.push(workId);
    });
    if (dayParity === 'even') {
      selectedWorks = evenBucket;
      nextDayWorks = oddBucket;
    } else {
      selectedWorks = oddBucket;
      nextDayWorks = evenBucket;
    }
  }

  const estimatedSelectedWallSec = splitHalfActive && candidateWorks.length > 1
    ? round(selectedWorks.reduce((sum, id) => sum + estimateFor(id), 0), 2)
    : resolvedEstimatedFullWallSec;

  const coverageMode = isSubsetFilter
    ? 'subset'
    : (splitHalfActive && candidateWorks.length > 1 ? 'split-half' : 'full');

  return {
    date,
    dayParity,
    policyMode,
    coverageMode,
    maxWallSec: resolvedMaxWallSec,
    triggerAboveSec,
    estimatedFullWallSec: resolvedEstimatedFullWallSec,
    estimatedSelectedWallSec,
    estimatedUtilizationRatio: round(resolvedEstimatedFullWallSec / resolvedMaxWallSec, 4),
    previousActualWallSec: typeof previousActualWallSec === 'number' && Number.isFinite(previousActualWallSec) ? round(previousActualWallSec, 3) : null,
    previousReportSource: previousReportSource ?? null,
    splitHalfActive: coverageMode === 'split-half',
    splitHalfReason,
    registeredWorks,
    allWorks: registeredWorks,
    selectedWorks,
    nextDayWorks,
    coverageRatio: registeredWorks.length > 0 ? round(selectedWorks.length / registeredWorks.length, 4) : 0,
  };
}

/** 按运行平台与显式覆盖参数解析当前后端口径。 */
export function resolveBackendProfile(backend = 'auto', env = { platform: process.platform, arch: process.arch }) {
  if (backend === 'mac-metal' || backend === 'linux-vulkan-5090') return backend;
  if (backend !== 'auto') {
    throw Object.assign(new RangeError(`backend 只能是 auto、mac-metal 或 linux-vulkan-5090，收到 ${String(backend)}`), {
      code: 'usage.invalid-backend',
      exitCode: 2,
    });
  }
  if (env.platform === 'darwin') return 'mac-metal';
  if (env.platform === 'linux') return 'linux-vulkan-5090';
  return 'mac-metal';
}

/** 将 legacy-page 交付的线性 f32 RGBA 层编码回 IEC 61966-2-1 8 位 sRGB RGB8 缓冲。 */
export function linearF32ToRgb8(bytes, width, height) {
  const expectedBytes = width * height * 16;
  if (bytes.length !== expectedBytes) {
    throw new Error(`颜色层字节数不符：收到 ${bytes.length}，期望 ${expectedBytes}`);
  }
  const linear = new Float32Array(bytes.buffer, bytes.byteOffset, width * height * 4);
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, j = 0; i < linear.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = linear[i + c];
      if (!(v >= 0 && v <= 1)) {
        throw new Error(`颜色层存在越界线性值：${v}`);
      }
      rgb[j++] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
    }
  }
  return { width, height, rgb };
}

/** 与 published-baselines.json 同口径的像素哈希：sha256("RGB8 <宽>x<高>\n" + RGB)。 */
export function hashRgb8({ width, height, rgb }) {
  return `sha256:${createHash('sha256').update(`RGB8 ${width}x${height}\n`).update(rgb).digest('hex')}`;
}

/** 对两幅 RGB8 图像实算跨后端容差指标（PSNR / SSIM / fracAbove2 / fracAbove5 / maxDiff）并按标定门判定。 */
export function evaluateCrossBackendFrame(refImg, curImg, thresholds = {}) {
  const thCheck = validateToleranceThresholds(thresholds);
  if (!thCheck.ok) {
    return { ok: false, reasons: thCheck.reasons, metrics: null };
  }
  const base = compareImages(refImg, curImg);
  if (base.sizeMismatch) {
    return {
      ok: false,
      sizeMismatch: true,
      reasons: [`尺寸不匹配：${base.sizeA.join('x')} vs ${base.sizeB.join('x')}`],
      metrics: base,
    };
  }
  let above5 = 0;
  const n = refImg.width * refImg.height;
  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const m = Math.max(
      Math.abs(refImg.rgb[p] - curImg.rgb[p]),
      Math.abs(refImg.rgb[p + 1] - curImg.rgb[p + 1]),
      Math.abs(refImg.rgb[p + 2] - curImg.rgb[p + 2]),
    );
    if (m > 5) above5++;
  }
  const fracAbove5 = round(above5 / n, 8);
  const fracAbove2 = round(base.fracAbove2, 8);
  const psnr = base.identical ? Infinity : base.psnr;
  const ssim = base.ssim;
  const maxDiff = base.maxDiff;
  const reasons = [];
  if (psnr < thresholds.psnrMin) {
    reasons.push(`PSNR ${psnr} dB 低于门限 ${thresholds.psnrMin} dB`);
  }
  if (ssim < thresholds.ssimMin) {
    reasons.push(`SSIM ${ssim} 低于门限 ${thresholds.ssimMin}`);
  }
  if (fracAbove2 > thresholds.maxFracAbove2) {
    reasons.push(`差 >2 级占比 ${fracAbove2} 超过门限 ${thresholds.maxFracAbove2}`);
  }
  if (fracAbove5 > thresholds.maxFracAbove5) {
    reasons.push(`差 >5 级占比 ${fracAbove5} 超过门限 ${thresholds.maxFracAbove5}`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    metrics: {
      identical: base.identical,
      psnr: Number.isFinite(psnr) ? psnr : null,
      ssim,
      fracAbove2,
      fracAbove5,
      maxDiff,
    },
  };
}

/** 校验 published-baselines.json 中登记的 RTX 5090 标定跨后端容差读数、1:1 帧对应与阈值自洽。 */
export function validateCalibratedBaselineReadings(rtxTol, macFrames = null) {
  if (!isPlainObj(rtxTol)) {
    return { ok: false, reasons: ['缺少 rtx5090Tolerance 标定块'], failedFrames: [] };
  }
  const cal = rtxTol.calibratedCrossBackend;
  const thresholds = cal?.thresholds;
  const thCheck = validateToleranceThresholds(thresholds);
  const reasons = [...thCheck.reasons];
  const failedFrames = [];

  if (!isPlainObj(cal)) {
    reasons.push('缺少 calibratedCrossBackend 块');
  } else if (cal.pass !== true) {
    reasons.push('calibratedCrossBackend.pass 不为 true');
  }
  if (rtxTol.sameMachineExact2x !== true) {
    reasons.push('sameMachineExact2x 不为 true');
  }
  if (macFrames !== null) {
    const corr = validateFrameCorrespondence(macFrames, rtxTol.frames);
    if (!corr.ok) reasons.push(...corr.reasons);
  } else if (!Array.isArray(rtxTol.frames) || rtxTol.frames.length === 0) {
    reasons.push('rtx5090Tolerance.frames 为空');
  }
  if (isPlainObj(rtxTol.summary) && Array.isArray(rtxTol.frames) && rtxTol.summary.totalFrames !== rtxTol.frames.length) {
    reasons.push(`rtx5090Tolerance.summary.totalFrames(${rtxTol.summary.totalFrames}) 与帧表长度(${rtxTol.frames.length})不一致`);
  }

  if (Array.isArray(rtxTol.frames) && thCheck.ok) {
    for (const fr of rtxTol.frames) {
      const frameReasons = [];
      if (!HASH_RE.test(String(fr?.hash ?? ''))) frameReasons.push('缺少合法 sha256 哈希');
      if (!(typeof fr.psnr === 'number' && Number.isFinite(fr.psnr) && fr.psnr >= thresholds.psnrMin)) {
        frameReasons.push(`PSNR ${fr.psnr} < ${thresholds.psnrMin}`);
      }
      if (!(typeof fr.ssim === 'number' && Number.isFinite(fr.ssim) && fr.ssim >= thresholds.ssimMin)) {
        frameReasons.push(`SSIM ${fr.ssim} < ${thresholds.ssimMin}`);
      }
      if (!(typeof fr.fracAbove2 === 'number' && Number.isFinite(fr.fracAbove2) && fr.fracAbove2 <= thresholds.maxFracAbove2)) {
        frameReasons.push(`fracAbove2 ${fr.fracAbove2} > ${thresholds.maxFracAbove2}`);
      }
      if (!(typeof fr.fracAbove5 === 'number' && Number.isFinite(fr.fracAbove5) && fr.fracAbove5 <= thresholds.maxFracAbove5)) {
        frameReasons.push(`fracAbove5 ${fr.fracAbove5} > ${thresholds.maxFracAbove5}`);
      }
      if (fr.calibratedPass !== true) frameReasons.push('calibratedPass 不为 true');
      if (frameReasons.length > 0) {
        failedFrames.push({ id: fr.id, frame: fr.frame, reasons: frameReasons });
        reasons.push(`${fr.id}：${frameReasons.join('；')}`);
      }
    }
  }
  return {
    ok: reasons.length === 0,
    reasons,
    failedFrames,
    thresholds: isPlainObj(thresholds) ? thresholds : null,
    basis: cal?.basis ?? null,
    summary: rtxTol.summary ?? null,
    strict50dBPass: Boolean(rtxTol.strict50dB?.pass),
  };
}

/** 默认通过 legacy-page 真实帧源渲染单部已发布作品（支持 keyframes/full 与截止时间中断）。 */
async function defaultRenderPublishedWork({
  workId,
  workBaseline,
  mode,
  tier,
  repoRoot,
  driver,
  keepRgb,
  deadlineMs,
  signal,
}) {
  if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`作品 ${workId} 开渲前`);
  const {
    eventsTable,
    shotInput,
    upgradeFilmV2ToV3,
    THREE_VERSION,
    LEGACY_PAGE_VERSION,
    openLegacyPage,
    loadLegacyLock,
  } = await loadLegacyModules();
  const lock = loadLegacyLock(workId);
  if (lock.sources?.['legacy-page']?.version !== LEGACY_PAGE_VERSION) {
    throw Object.assign(
      new Error(`锁的 legacy-page 版本是 ${lock.sources?.['legacy-page']?.version}，当前帧源是 ${LEGACY_PAGE_VERSION}`),
      { code: 'nightly.published-lock-mismatch' },
    );
  }
  if (lock.sources?.three?.version !== THREE_VERSION) {
    throw Object.assign(
      new Error(`锁的 three 版本是 ${lock.sources?.three?.version}，需要 ${THREE_VERSION}`),
      { code: 'nightly.published-lock-mismatch' },
    );
  }

  const filmDir = path.join(repoRoot, 'films', workId);
  const film = upgradeFilmV2ToV3(readFilmDocument(path.join(filmDir, 'film.json')).value);
  const events = eventsTable(film);
  const keyframeByFrame = new Map(workBaseline.frames.map((f) => [f.frame, f]));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `beiming-nightly-${workId}-`));
  const hashes = {};
  const rgbImages = {};
  let totalFramesRendered = 0;
  let gpu = null;

  try {
    for (const shot of film.shots) {
      if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`作品 ${workId} 镜头 ${shot.id}`);
      let targetFrames;
      if (mode === 'full') {
        targetFrames = Array.from({ length: shot.out - shot.in }, (_, i) => shot.in + i);
      } else {
        targetFrames = workBaseline.frames
          .filter((f) => f.frame >= shot.in && f.frame < shot.out)
          .map((f) => f.frame);
      }
      if (targetFrames.length === 0) continue;

      const openOpts = { ...(driver ? { driver } : {}), ...(signal ? { signal } : {}) };
      const session = await openLegacyPage(
        shotInput(film, shot.id, events),
        { lock, tier, workspace: ws, filmDir },
        openOpts,
      );
      try {
        for (const absFrame of targetFrames) {
          if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`作品 ${workId} 镜头 ${shot.id} 第 ${absFrame} 帧`);
          const { meta, layers } = await session.render(absFrame - shot.in, {}, ['color', 'meta']);
          totalFramesRendered += 1;
          gpu = meta.source?.gpu ?? gpu;
          const kf = keyframeByFrame.get(absFrame);
          if (kf) {
            const [height, width] = layers.color.shape;
            const bytes = fs.readFileSync(path.join(ws, layers.color.file));
            const img = linearF32ToRgb8(bytes, width, height);
            hashes[kf.id] = hashRgb8(img);
            if (keepRgb) rgbImages[kf.id] = img;
          }
        }
      } finally {
        await session.close();
      }
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  return {
    hashes,
    rgbImages,
    totalFramesRendered,
    env: {
      platform: os.platform(),
      arch: os.arch(),
      three: lock.sources.three.version,
      renderer: gpu ?? '',
    },
  };
}

/** 校验单部已发布作品：Mac 走逐字节哈希；Linux Vulkan / RTX 5090 同时校验同机 2 遍逐字节哈希（含两遍 renderer 一致）与标定跨后端容差门。 */
export async function verifyPublishedWork(workId, {
  baselines,
  baselinesFile = DEFAULT_BASELINES_FILE,
  repoRoot = REPO,
  backend = 'auto',
  mode = 'keyframes',
  tier = 'final',
  verify2x = null,
  verifyEnv = true,
  referenceDir = null,
  referenceFrames = null,
  driver = null,
  renderWork = null,
  deadlineMs = null,
  signal = null,
  runtimeEnv = { platform: process.platform, arch: process.arch },
} = {}) {
  const startedAt = Date.now();
  const doc = baselines ?? loadPublishedBaselines(baselinesFile);
  const workBaseline = doc.works?.[workId];
  const backendProfile = resolveBackendProfile(backend, runtimeEnv);
  if (!workBaseline || !Array.isArray(workBaseline.frames) || workBaseline.frames.length === 0) {
    return {
      workId,
      ok: false,
      mode,
      backendProfile,
      hashMode: 'unknown',
      totalFramesRendered: 0,
      keyframeCount: 0,
      matchedKeyframes: 0,
      mismatchedFrames: [],
      missingFrames: [],
      nonDeterministicFrames: [],
      sameMachine2xOk: null,
      envCheck: { ok: false, reason: `未在基线清单中完整登记作品 ${workId}` },
      toleranceGate: { applicable: false, ok: false, mode: 'missing-baseline', reasons: [`缺少作品 ${workId} 有效基线`] },
      frames: [],
      wallMs: Date.now() - startedAt,
      error: { code: 'nightly.missing-work-baseline', message: `未在基线清单中完整登记作品 ${workId}` },
    };
  }

  const is5090 = backendProfile === 'linux-vulkan-5090';
  const rtxTol = workBaseline.rtx5090Tolerance;
  const do2x = verify2x ?? is5090;
  const hashMode = is5090 ? (rtxTol?.sameMachineGuard ?? 'rtx5090-rgb8-sha256') : 'mac-metal-rgb8-sha256';

  // 5090 前置硬门：禁止缺块、空帧表、Mac/5090 帧不 1:1 对应或缺失/非法容差阈值
  if (is5090) {
    const preErrors = [];
    if (!isPlainObj(rtxTol)) {
      preErrors.push('缺少 rtx5090Tolerance 标定块');
    } else {
      const corr = validateFrameCorrespondence(workBaseline.frames, rtxTol.frames);
      if (!corr.ok) preErrors.push(...corr.reasons);
      const thCheck = validateToleranceThresholds(rtxTol.calibratedCrossBackend?.thresholds);
      if (!thCheck.ok) preErrors.push(...thCheck.reasons);
    }
    if (preErrors.length > 0) {
      return {
        workId,
        ok: false,
        mode,
        backendProfile,
        hashMode,
        totalFramesRendered: 0,
        keyframeCount: workBaseline.frames.length,
        matchedKeyframes: 0,
        mismatchedFrames: [],
        missingFrames: workBaseline.frames.map((f) => f.id),
        nonDeterministicFrames: [],
        sameMachine2xOk: null,
        envCheck: { ok: false, reason: preErrors.join('；') },
        toleranceGate: { applicable: true, ok: false, mode: 'invalid-baseline', reasons: preErrors, failedFrames: [] },
        frames: [],
        wallMs: Date.now() - startedAt,
        error: { code: 'nightly.invalid-5090-baseline', message: `作品 ${workId} 5090 基线或阈值不合规：${preErrors.join('；')}` },
      };
    }
  }

  const expectedFrames = is5090 ? rtxTol.frames : workBaseline.frames;
  const expectedEnv = is5090 ? rtxTol.env : workBaseline.env;
  const macFrameHashMap = new Map(workBaseline.frames.map((f) => [f.id, f.hash]));
  const needLiveReference = is5090 && (Boolean(referenceDir) || isPlainObj(referenceFrames));

  const runPass = async (pass) => {
    if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`作品 ${workId} 第 ${pass} 遍渲染前`);
    const workPromise = typeof renderWork === 'function'
      ? Promise.resolve().then(() => renderWork({
          workId,
          workBaseline,
          backendProfile,
          mode,
          tier,
          pass,
          expectedFrames,
          deadlineMs,
          signal,
        }))
      : defaultRenderPublishedWork({
          workId,
          workBaseline,
          mode,
          tier,
          repoRoot,
          driver,
          keepRgb: needLiveReference && pass === 1,
          deadlineMs,
          signal,
        });
    return raceDeadline(workPromise, { deadlineMs, signal, where: `作品 ${workId} 第 ${pass} 遍` });
  };

  let pass1;
  let pass2 = null;
  try {
    pass1 = await runPass(1);
    if (do2x) {
      pass2 = await runPass(2);
    }
  } catch (e) {
    const isDeadlineErr = Boolean(e?.isDeadlineError || e?.code === 'nightly.budget-deadline-exceeded' || signal?.aborted);
    const isBrowserErr = !isDeadlineErr && /browserType\.launch|Executable doesn't exist|无头浏览器|chromium/i.test(String(e?.message ?? ''));
    return {
      workId,
      ok: false,
      mode,
      backendProfile,
      hashMode,
      totalFramesRendered: 0,
      keyframeCount: expectedFrames.length,
      matchedKeyframes: 0,
      mismatchedFrames: [],
      missingFrames: expectedFrames.map((f) => f.id),
      nonDeterministicFrames: [],
      sameMachine2xOk: null,
      envCheck: { ok: false, reason: e.message },
      toleranceGate: { applicable: is5090, ok: false, mode: isDeadlineErr ? 'deadline-exceeded' : 'render-error', reasons: [e.message], failedFrames: [] },
      frames: [],
      wallMs: Date.now() - startedAt,
      error: {
        code: isDeadlineErr
          ? 'nightly.budget-deadline-exceeded'
          : isBrowserErr
            ? 'env.browser-launch-failed'
            : (e.code ?? 'nightly.published-render-error'),
        message: isDeadlineErr ? e.message : `作品 ${workId} 渲染失败：${e.message}`,
      },
      isBrowserError: isBrowserErr,
      isDeadlineError: isDeadlineErr,
    };
  }

  // 1. 环境核对（含 2 遍渲染实际 renderer 一致性确认）
  const envDiffs = [];
  const checkEnvAgainstExpected = (actualEnv, label) => {
    if (!verifyEnv || !isPlainObj(expectedEnv)) return;
    for (const key of ['platform', 'arch', 'three', 'renderer']) {
      if (expectedEnv[key] && actualEnv?.[key] !== expectedEnv[key]) {
        envDiffs.push(`${label}${key} 基线=${expectedEnv[key]}，实际=${actualEnv?.[key] ?? '未知'}`);
      }
    }
  };
  checkEnvAgainstExpected(pass1.env ?? {}, do2x ? '第 1 遍 ' : '');
  if (do2x && pass2) {
    checkEnvAgainstExpected(pass2.env ?? {}, '第 2 遍 ');
    for (const key of ['platform', 'arch', 'three', 'renderer']) {
      const v1 = pass1.env?.[key] ?? '';
      const v2 = pass2.env?.[key] ?? '';
      if (v1 !== v2) {
        envDiffs.push(`同机 2 遍 ${key} 不一致（第 1 遍=${v1 || '未知'}，第 2 遍=${v2 || '未知'}）`);
      }
    }
  }
  const envCheck = {
    ok: envDiffs.length === 0,
    expected: expectedEnv ?? null,
    actual: pass1.env ?? null,
    ...(do2x ? { actualPass2: pass2?.env ?? null } : {}),
    reason: envDiffs.length ? `env-mismatch: ${envDiffs.join('；')}` : null,
  };

  // 2. 逐字节基线哈希核对
  const got1 = pass1.hashes ?? {};
  const missingFrames = [];
  const mismatchedFrames = [];
  const frameResults = [];
  for (const fr of expectedFrames) {
    const actualHash = Object.hasOwn(got1, fr.id) ? got1[fr.id] : null;
    if (!actualHash) {
      missingFrames.push(fr.id);
      frameResults.push({ id: fr.id, frame: fr.frame, expectedHash: fr.hash, actualHash: null, hashMatch: false });
      continue;
    }
    const hashMatch = actualHash === fr.hash;
    if (!hashMatch) mismatchedFrames.push(fr.id);
    frameResults.push({ id: fr.id, frame: fr.frame, expectedHash: fr.hash, actualHash, hashMatch });
  }
  const matchedKeyframes = expectedFrames.length - missingFrames.length - mismatchedFrames.length;
  const hashOk = expectedFrames.length > 0 && missingFrames.length === 0 && mismatchedFrames.length === 0;

  // 3. 同机 2 遍独立渲染一致性核对（帧哈希 + 实际 renderer 一致）
  let sameMachine2xOk = null;
  const nonDeterministicFrames = [];
  if (do2x && pass2) {
    const got2 = pass2.hashes ?? {};
    for (const fr of expectedFrames) {
      const h1 = Object.hasOwn(got1, fr.id) ? got1[fr.id] : null;
      const h2 = Object.hasOwn(got2, fr.id) ? got2[fr.id] : null;
      if (!h1 || !h2 || h1 !== h2) nonDeterministicFrames.push(fr.id);
    }
    const rendererConsistent = (pass1.env?.renderer ?? '') === (pass2.env?.renderer ?? '');
    sameMachine2xOk = nonDeterministicFrames.length === 0 && rendererConsistent;
  }

  // 4. Linux Vulkan / RTX 5090 标定跨后端容差门校验
  let toleranceGate;
  if (!is5090) {
    toleranceGate = {
      applicable: false,
      ok: true,
      mode: 'not-applicable-same-backend',
      basis: 'Mac Metal 同机逐字节哈希基线',
      thresholds: null,
      strict50dBPass: null,
      summary: null,
      failedFrames: [],
      reasons: [],
    };
  } else if (needLiveReference) {
    const thresholds = rtxTol.calibratedCrossBackend.thresholds;
    const liveFailed = [];
    const liveReasons = [];
    let minPsnr = Infinity;
    let minSsim = Infinity;
    let maxFracAbove2 = 0;
    let maxFracAbove5 = 0;
    let maxDiff = 0;
    for (const fr of expectedFrames) {
      const curImg = pass1.rgbImages?.[fr.id];
      let refImg = referenceFrames?.[workId]?.[fr.id] ?? referenceFrames?.[fr.id] ?? null;
      let refLoadError = null;
      if (!refImg && referenceDir) {
        const pngPath = path.join(referenceDir, workId, `${fr.id}.png`);
        if (!fs.existsSync(pngPath)) {
          refLoadError = `缺少参考 PNG（${workId}/${fr.id}.png）`;
        } else {
          try {
            const { decodePNG } = await loadLegacyModules();
            refImg = decodePNG(fs.readFileSync(pngPath));
          } catch (decodeErr) {
            refLoadError = `参考 PNG 解码失败（${workId}/${fr.id}.png：${decodeErr.message}）`;
          }
        }
      }
      if (refLoadError || !curImg || !refImg) {
        const reason = refLoadError ?? (!curImg ? '缺少当前渲染像素' : '缺少参考帧图像');
        liveFailed.push({ id: fr.id, frame: fr.frame, reasons: [reason] });
        liveReasons.push(`${fr.id}：${reason}`);
        continue;
      }
      // 阻断 #2：比对前先按登记 Mac RGB8 SHA-256 核验参考图，绝不拿 5090 图或篡改图自比
      const expectedMacHash = macFrameHashMap.get(fr.id);
      const actualRefHash = hashRgb8(refImg);
      if (!expectedMacHash || actualRefHash !== expectedMacHash) {
        const reason = `参考图哈希 ${actualRefHash} 与登记 Mac 基线 ${expectedMacHash ?? '缺失'} 不符（禁止非 Mac 基线图自比）`;
        liveFailed.push({ id: fr.id, frame: fr.frame, reasons: [reason] });
        liveReasons.push(`${fr.id}：${reason}`);
        continue;
      }
      const ev = evaluateCrossBackendFrame(refImg, curImg, thresholds);
      if (ev.metrics?.psnr != null) minPsnr = Math.min(minPsnr, ev.metrics.psnr);
      if (typeof ev.metrics?.ssim === 'number') minSsim = Math.min(minSsim, ev.metrics.ssim);
      if (typeof ev.metrics?.fracAbove2 === 'number') maxFracAbove2 = Math.max(maxFracAbove2, ev.metrics.fracAbove2);
      if (typeof ev.metrics?.fracAbove5 === 'number') maxFracAbove5 = Math.max(maxFracAbove5, ev.metrics.fracAbove5);
      if (typeof ev.metrics?.maxDiff === 'number') maxDiff = Math.max(maxDiff, ev.metrics.maxDiff);
      if (!ev.ok) {
        liveFailed.push({ id: fr.id, frame: fr.frame, reasons: ev.reasons, metrics: ev.metrics });
        liveReasons.push(`${fr.id}：${ev.reasons.join('；')}`);
      }
    }
    toleranceGate = {
      applicable: true,
      ok: expectedFrames.length > 0 && liveFailed.length === 0,
      mode: 'live-reference',
      basis: rtxTol.calibratedCrossBackend?.basis ?? null,
      thresholds,
      strict50dBPass: liveFailed.length === 0 && minPsnr >= 50 && maxFracAbove5 <= 0.001,
      summary: {
        totalFrames: expectedFrames.length,
        minPsnr: Number.isFinite(minPsnr) ? minPsnr : null,
        minSsim: Number.isFinite(minSsim) ? minSsim : null,
        maxFracAbove2,
        maxFracAbove5,
        maxDiff,
      },
      failedFrames: liveFailed,
      reasons: liveReasons,
    };
  } else {
    const calCheck = validateCalibratedBaselineReadings(rtxTol, workBaseline.frames);
    toleranceGate = {
      applicable: true,
      ok: Boolean(calCheck.ok && hashOk),
      mode: 'calibrated-baseline',
      basis: calCheck.basis,
      thresholds: calCheck.thresholds ?? null,
      strict50dBPass: calCheck.strict50dBPass ?? null,
      summary: calCheck.summary ?? null,
      failedFrames: calCheck.failedFrames,
      reasons: hashOk ? calCheck.reasons : [...calCheck.reasons, '同机逐字节哈希失配，无法沿用标定跨后端读数'],
    };
  }

  const failures = [];
  if (!envCheck.ok) failures.push(envCheck.reason);
  if (!hashOk) failures.push(`基线哈希未通过（缺 ${missingFrames.length} 帧，失配 ${mismatchedFrames.length} 帧）`);
  if (sameMachine2xOk === false) {
    failures.push(
      nonDeterministicFrames.length > 0
        ? `同机 2 遍渲染非确定性漂移（帧：${nonDeterministicFrames.join(', ')}）`
        : '同机 2 遍实际渲染器不一致',
    );
  }
  if (toleranceGate.applicable && !toleranceGate.ok) {
    failures.push(`标定跨后端容差门未通过（${toleranceGate.reasons.join('；')}）`);
  }

  const ok = failures.length === 0;
  return {
    workId,
    ok,
    mode,
    backendProfile,
    hashMode,
    totalFramesRendered: (pass1.totalFramesRendered ?? expectedFrames.length) + (pass2 ? (pass2.totalFramesRendered ?? expectedFrames.length) : 0),
    keyframeCount: expectedFrames.length,
    matchedKeyframes,
    mismatchedFrames,
    missingFrames,
    nonDeterministicFrames,
    sameMachine2xOk,
    envCheck,
    toleranceGate,
    frames: frameResults,
    wallMs: Date.now() - startedAt,
    error: ok ? null : { code: 'nightly.published-work-failed', message: `作品 ${workId}：${failures.join('；')}` },
  };
}

/** 按夜间预算、真实截止时间与轮跑一半策略执行已发布作品重建与校验，产出完整结构化汇总。 */
export async function runPublishedWorksRebuild({
  baselinesFile = DEFAULT_BASELINES_FILE,
  baselines = null,
  repoRoot = REPO,
  date = new Date().toISOString().slice(0, 10),
  splitHalf = 'auto',
  worksFilter = null,
  estimatedWallSec = null,
  maxWallSec = null,
  previousActualWallSec = null,
  previousWithinBudget = null,
  previousReportSource = null,
  deadlineMs = null,
  signal = null,
  backend = 'auto',
  mode = 'keyframes',
  tier = 'final',
  verify2x = null,
  verifyEnv = true,
  referenceDir = null,
  referenceFrames = null,
  driver = null,
  renderWork = null,
  runtimeEnv = { platform: process.platform, arch: process.arch },
} = {}) {
  const startedAt = Date.now();
  const doc = baselines ?? loadPublishedBaselines(baselinesFile);
  const schedule = planNightlyWorkSchedule({
    baselines: doc,
    date,
    splitHalf,
    worksFilter,
    estimatedWallSec,
    maxWallSec,
    previousActualWallSec,
    previousWithinBudget,
    previousReportSource,
  });
  const backendProfile = resolveBackendProfile(backend, runtimeEnv);

  const workResults = [];
  let browserError = null;
  let deadlineExceeded = false;
  let abortedWorkId = null;

  for (const workId of schedule.selectedWorks) {
    if (isPastDeadline(deadlineMs, signal)) {
      deadlineExceeded = true;
      abortedWorkId = workId;
      break;
    }
    const res = await verifyPublishedWork(workId, {
      baselines: doc,
      baselinesFile,
      repoRoot,
      backend: backendProfile,
      mode,
      tier,
      verify2x,
      verifyEnv,
      referenceDir,
      referenceFrames,
      driver,
      renderWork,
      deadlineMs,
      signal,
      runtimeEnv,
    });
    workResults.push(res);
    if (res.isDeadlineError) {
      deadlineExceeded = true;
      abortedWorkId = workId;
      break;
    }
    if (res.isBrowserError) {
      browserError = res.error;
      break;
    }
  }

  const wallMs = Date.now() - startedAt;
  const actualWallSec = round(wallMs / 1000, 3);
  const utilizationRatio = round(actualWallSec / schedule.maxWallSec, 4);
  const withinBudget = !deadlineExceeded && actualWallSec <= schedule.maxWallSec;
  const passedWorks = workResults.filter((w) => w.ok).map((w) => w.workId);
  const failedWorks = workResults.filter((w) => !w.ok).map((w) => w.workId);

  const hashPass = !deadlineExceeded && workResults.length === schedule.selectedWorks.length && workResults.length > 0 && workResults.every(
    (w) => w.missingFrames.length === 0 && w.mismatchedFrames.length === 0 && w.sameMachine2xOk !== false && w.envCheck.ok,
  );
  const hashStatus = workResults.length === 0 ? 'not-run' : hashPass ? 'pass' : 'fail';

  const applicableTolerance = workResults.filter((w) => w.toleranceGate?.applicable);
  const toleranceStatus = applicableTolerance.length === 0
    ? (backendProfile === 'linux-vulkan-5090' ? 'fail' : 'not-applicable')
    : (!deadlineExceeded && workResults.length === schedule.selectedWorks.length && applicableTolerance.every((w) => w.toleranceGate.ok))
      ? 'pass'
      : 'fail';

  const ok = !browserError && !deadlineExceeded && workResults.length === schedule.selectedWorks.length && failedWorks.length === 0 && withinBudget;

  return {
    ok,
    backendProfile,
    mode,
    baselinesSchema: doc.schema,
    registeredWorks: Object.keys(doc.works ?? {}),
    deadlineExceeded,
    abortedWorkId,
    schedule: {
      ...schedule,
      actualWallSec,
      actualUtilizationRatio: utilizationRatio,
      withinBudget,
      deadlineExceeded,
      recommendSplitHalfNextNight: !withinBudget || schedule.estimatedFullWallSec > schedule.triggerAboveSec,
    },
    counts: {
      registeredTotal: schedule.registeredWorks.length,
      selectedTotal: schedule.selectedWorks.length,
      executedTotal: workResults.length,
      passedTotal: passedWorks.length,
      failedTotal: failedWorks.length,
      deferredTotal: schedule.nextDayWorks.length,
    },
    passedWorks,
    failedWorks,
    hashStatus,
    toleranceStatus,
    works: workResults,
    wallMs,
    browserError,
    error: ok
      ? null
      : browserError
        ? browserError
        : deadlineExceeded || !withinBudget
          ? {
              code: deadlineExceeded ? 'nightly.budget-deadline-exceeded' : 'nightly.budget-exceeded',
              message: deadlineExceeded
                ? `已发布作品夜间重建触达预算截止时间（中止于 ${abortedWorkId ?? '渲染中'}，已耗时 ${actualWallSec} 秒 / 上限 ${schedule.maxWallSec} 秒），次日将自动切入 alternate-half-nightly 轮跑一半`
                : `已发布作品夜间重建实测耗时 ${actualWallSec} 秒超过预算上限 ${schedule.maxWallSec} 秒（建议启用 alternate-half-nightly 轮跑一半）`,
            }
          : {
              code: 'nightly.published-works-failed',
              message: `已发布作品重建未通过（${failedWorks.length}/${schedule.selectedWorks.length} 失败：${failedWorks.join('、')}）`,
            },
  };
}
