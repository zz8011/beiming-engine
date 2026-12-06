#!/usr/bin/env node
// 夜间加锁重建与串行流水线核验入口（tools/nightly/rebuild.mjs）：
// 1. 终渲探针：启动真实页面宿主（beiming/host/page/host.mjs），对仓库带锁基准探针样片执行两次独立完整渲染，
//    调用 beiming/verify/controllability.mjs 的 runRebuildTest 逐帧逐位核对哈希；
// 2. 已发布作品基线/全量重建：读取 beiming/sources/legacy-page/baselines/published-baselines.json（beiming-10s / chendu / du），
//    在 Mac 上执行逐字节哈希校验，在 Linux Vulkan / RTX 5090 上同时执行同机 2 遍逐字节哈希与标定跨后端容差门校验；
// 3. 2 小时预算、真截止时间与次日轮跑一半治理：向各阶段与渲染循环传递统一 deadlineMs（留出红灯报告落盘余量），
//    支持读取上次实测耗时（--prev-report 或输出目录历史报告）自动触发 alternate-half-nightly 奇偶日轮跑一半；
// 4. 串行流水线报告与看板可控栏接入：5 阶段阻断属性写死于定义、禁止外部覆盖与重复 ID，输出全量路径脱敏的 JSON + Markdown
//    报告、controllability.jsonl 与 board-controllability.json；--board-out 指向已有完整看板时仅无损合并或拒覆，绝不破坏原数据。
// 无头浏览器缺失或无法启动时直接 exit 3（保留已完成阶段真实状态）；锁/哈希/容差/预算/阻断阶段失败时 exit 1，绝不假绿。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commandEnvelope, isMain, scanArgv } from '../lib/cli.mjs';
import { CONTENT_RULES } from '../compliance/lib/patterns.mjs';
import { readFilmDocument } from '../lib/film-json.mjs';
import {
  DEFAULT_BASELINES_FILE,
  DEFAULT_NIGHTLY_MAX_WALL_SEC,
  isCalendarDate,
  loadPublishedBaselines,
  planNightlyWorkSchedule,
  resolveBackendProfile,
  runPublishedWorksRebuild,
} from './published.mjs';
import {
  DAY_TYPE_PLANS,
  buildGovernanceSnapshot,
  readGitCommitsSince,
  toBoardGovernanceInput,
} from './governance.mjs';
import {
  buildBoardControllabilityPayload,
  buildSerialPipelineReport,
  collectBlockingAlerts,
  governanceFields,
  hasDuplicateJsonKeys,
  normalizeExternalStageResults,
  redactGovernanceText,
  redactLocalPaths,
  redactObjectLocalPaths,
  renderNightlyMarkdownReport,
  sanitizePublicPath,
} from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
export const NIGHTLY_REBUILD_FORMAT = 'nightly-rebuild-report/0.1';
export const DEFAULT_FRAMES = 6;

const HELP = `北冥夜间加锁重建与串行流水线核验入口

用法：node tools/nightly/rebuild.mjs [选项]

选项：
  --out <目录>                  输出结构化重建报告的目录（默认 out/nightly-rebuild）
  --frames <N>                  探针样片抽检或完整渲染的总帧数（正整数，默认 6；最大为样片总帧数 107）
  --date <YYYY-MM-DD>           夜间作业日历日期（用于奇偶日轮跑一半调度与看板日期，默认 UTC 当天）
  --split-half                  强制启用 alternate-half-nightly 奇偶日轮跑一半策略
  --no-split-half               强制禁用轮跑一半（即使预估耗时超 2 小时）
  --max-wall-sec <秒>           覆盖夜间预算上限（正数，默认读取基线 nightlyBudget.maxWallSec=7200）
  --prev-report <文件>          指定上一次夜间报告或 controllability.jsonl，读取实测耗时驱动次日轮跑调度
  --published                   显式开启已发布作品基线/容差重建（无参旧入口默认仅跑探针 legacy-probe）
  --published-mode <模式>       已发布作品渲染范围：keyframes（默认，关键帧）| full（全量帧）
  --published-2x                已发布作品强制执行同机 2 遍独立渲染逐字节一致校验
  --backend <口径>              后端口径：auto（默认）| mac-metal | linux-vulkan-5090
  --works <列表>                限定已发布作品（逗号分隔，如 beiming-10s,du）
  --baselines <文件>            指定 published-baselines.json 路径
  --reference-dir <目录>        跨后端实算参考帧 PNG 目录（<作品>/<帧号>.png，先核验 Mac RGB8 SHA-256）
  --probe-only                  仅跑加锁探针样片重建，跳过已发布作品核验
  --stage-results <文件>        注入上游串行阶段结果 JSON（进入完整流水线模式，阻断属性固定且拒缺项/重复）
  --run-pipeline                进入完整流水线模式，按串行顺序执行 5 阶段（集成测试→小卷→终渲→作品重建→实验室汇总）
  --governance                  自动采集当日（--date UTC 全日）治理遥测（git 非合并提交与看板历史）并写入报告与看板
  --governance-input <文件>     注入治理输入 JSON（契约变更明细、日预算实耗、打回率样本等，可与 --governance 组合补齐未填项）
  --board-out <目录>            写入独立夜跑看板，或对同日已有完整看板执行无损可控栏合并（跨日完整看板拒覆）
  --takeover-record <文件>      同日合并含硬表面接管面板的看板时提供可信接管记录（takeover-record/0.1）
  --takeover-expected-digest <摘要>  接管记录的发布方可信 sha256 摘要（生产必填）
  --takeover-expected-commit <提交>  接管记录对应的发布提交号（生产必填）
  --takeover-allow-untrusted-offline  显式允许无双钉值的离线接管演练记录
  --json                        标准输出打印 JSON 报告
  --help, -h                    打印本帮助信息

退出码：0 全部通过；1 锁不合规、哈希/容差失配、预算超限或任一阻断阶段红灯；2 命令行参数错误；3 无头浏览器缺失或无法启动`;

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round = (v, digits = 4) => Math.round(v * 10 ** digits) / 10 ** digits;

let contractsPromise = null;
function getContractValidator() {
  if (!contractsPromise) {
    contractsPromise = import(pathToFileURL(path.join(REPO, 'beiming/kernel/contracts/validate.mjs')).href)
      .then((m) => m.loadContracts());
  }
  return contractsPromise;
}

const N = '[^\\s，]+';
const NOT_PINNED_NON_RENDERING = Object.fromEntries(Object.entries({
  LK1: [`片子描述里有 ${N}，cards 里没有它绑的 ${N}`],
  LK8: [`predicates\\.base 引用了 ${N}，templates 里没有 ${N}`],
  LK9: [`style\\.view\\.scene 是 ${N}，view 里没有这个键`],
  LK10: ['片子描述有叠加层，cards 里没有 two-d\\.overlay'],
  D3: [`镜头 ${N} 的 ${N} 在锁文件 cards 里没有`, `资产 ${N} 在锁文件 assets 里没有`],
}).map(([id, list]) => [id, new RegExp(`^(?:${list.join('|')})$`)]));
const LK4_TOP_LEVEL_MISSING = /^镜头 ([^\s，]+) 的帧源 ([^\s，]+) 不在 sources 里$/;

function assetClashes(film, lock) {
  const stem = (ref) => ref.slice(0, ref.lastIndexOf('@') + 1);
  const pinned = Object.keys(lock.assets ?? {});
  return [...new Set([...(film.shots ?? []).flatMap((s) => Object.values(s.assets ?? {})), ...Object.values(film.assets ?? {})])]
    .filter((ref) => !pinned.includes(ref))
    .flatMap((ref) => pinned.filter((key) => stem(key) === stem(ref)).map((key) => `D3 资产 ${ref} 在锁里钉的是另一个版本 ${key}`));
}

function isAllowedPartialLockFinding(id, msg, film, allowPartialLock) {
  if (!allowPartialLock) return false;
  if (id === 'LK4') {
    const m = LK4_TOP_LEVEL_MISSING.exec(msg);
    if (!m) return false;
    const shot = (film.shots ?? []).find((s) => s.id === m[1]);
    return Boolean(shot?.renderer && shot.source === m[2] && shot.renderer.source !== m[2]);
  }
  return Boolean(NOT_PINNED_NON_RENDERING[id]?.test(msg));
}

function loadRawProbeFixtures({ film: baseFilm, lock: baseLock } = {}) {
  const fixturesDir = path.join(REPO, 'beiming', 'kernel', 'conformance', 'fixtures');
  let rawFilm;
  let rawLock;
  try {
    rawFilm = baseFilm ?? readFilmDocument(path.join(fixturesDir, 'film.json')).value;
    rawLock = baseLock ?? JSON.parse(fs.readFileSync(path.join(fixturesDir, 'lock.json'), 'utf8'));
  } catch (e) {
    throw Object.assign(new Error(`无法读取或解析探针样片与锁文件：${e.code ?? e.name}`), {
      code: 'rebuild.fixture-load-error',
      exitCode: 1,
    });
  }
  return { rawFilm, rawLock, fixturesDir };
}

function assertRawFilmTimeline(rawFilm) {
  if (!isPlainObj(rawFilm) || rawFilm.format !== 'film/3.0') {
    throw Object.assign(new Error('原始片子描述不是合法的 film/3.0 对象'), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }
  const total = rawFilm.output?.frames;
  if (!Number.isInteger(total) || total < 1) {
    throw Object.assign(new Error(`原始片子描述的 output.frames 非法：${String(total)}`), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }
  const shots = rawFilm.shots;
  if (!Array.isArray(shots) || shots.length === 0) {
    throw Object.assign(new Error('原始片子描述缺少镜头列表'), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }
  const errors = [];
  if (shots[0]?.in !== 0) {
    errors.push(`第一个镜头 ${shots[0]?.id ?? '#0'} 的 in 是 ${shots[0]?.in}，不是 0`);
  }
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    if (!Number.isInteger(s?.in) || !Number.isInteger(s?.out) || !(s.in < s.out)) {
      errors.push(`镜头 ${s?.id ?? `#${i}`} 的 in ${s?.in} 不小于 out ${s?.out}`);
    }
    if (i > 0 && s?.in !== shots[i - 1]?.out) {
      errors.push(`镜头 ${s?.id ?? `#${i}`} 的 in 是 ${s?.in}，前一个镜头的 out 是 ${shots[i - 1]?.out}`);
    }
  }
  const last = shots.at(-1);
  if (last?.out !== total) {
    errors.push(`最后一个镜头 ${last?.id ?? ''} 的 out 是 ${last?.out}，output.frames 是 ${total}`);
  }
  if (errors.length > 0) {
    throw Object.assign(new Error(`原始片子描述时间轴不合 film/3.0 契约：${errors.join('；')}`), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }
}

/**
 * 读取并按指定帧数裁剪仓库锁定的探针样片与锁文件（beiming/kernel/conformance/fixtures/{film,lock}.json）。
 * 裁剪前先校验原始全量时间轴（起点、连续性、无缺口/重叠、总帧数边界），避免抽样改写掩盖原始缺口。
 */
export function prepareLockedProbeFilm({
  film: baseFilm,
  lock: baseLock,
  frames = DEFAULT_FRAMES,
  size = null,
} = {}) {
  const { rawFilm, rawLock, fixturesDir } = loadRawProbeFixtures({ film: baseFilm, lock: baseLock });
  const maxFrames = Number.isInteger(rawFilm?.output?.frames) && rawFilm.output.frames > 0
    ? rawFilm.output.frames
    : 107;

  if (!Number.isInteger(frames) || frames < 1 || frames > maxFrames) {
    throw Object.assign(
      new RangeError(`frames 必须是 1 到 ${maxFrames} 之间的整数，收到 ${String(frames)}`),
      { code: 'usage.invalid-frames', exitCode: 2 },
    );
  }

  assertRawFilmTimeline(rawFilm);

  const film = structuredClone(rawFilm);
  const lock = structuredClone(rawLock);

  if (frames === maxFrames && !size) {
    return { film, lock, fixturesDir };
  }

  film.output = {
    ...film.output,
    size: size ?? (frames < maxFrames ? [160, 90] : film.output.size),
    frames,
  };

  if (frames < film.shots.length) {
    const keptShots = film.shots.slice(0, frames);
    const keptIds = new Set(keptShots.map((s) => s.id));
    keptShots.forEach((shot, idx) => {
      shot.in = idx;
      shot.out = idx + 1;
    });
    film.shots = keptShots;
    film.events = (film.events ?? [])
      .filter((e) => keptIds.has(e.shot))
      .map((e) => {
        const shot = keptShots.find((s) => s.id === e.shot);
        return { ...e, frame: shot.in };
      });
    for (const key of Object.keys(lock.seeds ?? {})) {
      if (key !== 'film' && !keptIds.has(key)) delete lock.seeds[key];
    }
    for (const key of Object.keys(lock.shots ?? {})) {
      if (!keptIds.has(key)) delete lock.shots[key];
    }
  } else {
    const count = film.shots.length;
    film.shots.forEach((shot, idx) => {
      shot.in = Math.floor((idx * frames) / count);
      shot.out = Math.floor(((idx + 1) * frames) / count);
    });
    film.events = (film.events ?? []).map((e) => {
      const shot = film.shots.find((s) => s.id === e.shot);
      if (!shot) return e;
      const mid = shot.in + Math.floor((shot.out - shot.in) / 2);
      return { ...e, frame: Math.min(shot.out - 1, Math.max(shot.in, mid)) };
    });
  }

  return { film, lock, fixturesDir };
}

async function validateSourceFilmAndLock(rawFilm, rawLock, { allowPartialLock, renderingOf }) {
  const { validate } = await getContractValidator();
  const { checks: filmChecks } = await import(pathToFileURL(path.join(REPO, 'beiming/kernel/contracts/film/check.mjs')).href);

  if (!isPlainObj(rawFilm) || rawFilm.format !== 'film/3.0') {
    throw Object.assign(new Error('原始片子描述不是合法的 film/3.0 对象'), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }
  const filmVerdict = validate(rawFilm);
  const filmErrors = [...filmVerdict.schemaErrors, ...Object.values(filmVerdict.violations).flat()];
  if (filmErrors.length > 0) {
    throw Object.assign(new Error(`原始片子描述不合 film/3.0 契约：${filmErrors.join('；')}`), {
      code: 'rebuild.invalid-source-film',
      exitCode: 1,
    });
  }

  if (!isPlainObj(rawLock) || rawLock.format !== 'lock/1.0') {
    throw Object.assign(new Error('锁文件不是合法的 lock/1.0 对象'), {
      code: 'rebuild.invalid-lock',
      exitCode: 1,
    });
  }
  const lockVerdict = validate(rawLock);
  const lockErrors = [...lockVerdict.schemaErrors, ...Object.values(lockVerdict.violations).flat()];
  if (lockErrors.length > 0) {
    throw Object.assign(new Error(`锁文件不合 lock/1.0 契约：${lockErrors.join('；')}`), {
      code: 'rebuild.invalid-lock',
      exitCode: 1,
    });
  }

  const rendererLockErrors = [];
  for (const shot of rawFilm.shots) {
    const effective = renderingOf(shot);
    const srcName = effective?.source;
    const expectedHost = effective?.host;
    const pinned = isPlainObj(rawLock.sources) && Object.hasOwn(rawLock.sources, srcName) ? rawLock.sources[srcName] : null;
    if (!pinned) {
      rendererLockErrors.push(`LK4 镜头 ${shot.id} 的实际渲染源 ${srcName} 不在 lock.sources 中`);
    } else if (pinned.host !== expectedHost) {
      rendererLockErrors.push(`LK4 镜头 ${shot.id} 的实际渲染源 ${srcName} 宿主是 ${expectedHost}，lock.sources.${srcName} 锁的是 ${pinned.host}`);
    }
  }
  if (rendererLockErrors.length > 0) {
    throw Object.assign(new Error(`锁文件缺少实际渲染源版本锁：${rendererLockErrors.join('；')}`), {
      code: 'rebuild.missing-renderer-source-lock',
      exitCode: 1,
    });
  }

  const cross = validate({ format: 'lock-check/0.1', lock: rawLock, film: rawFilm });
  const found = Object.entries({
    ...cross.violations,
    D3: filmChecks.D3({ format: 'film-check/0.1', film: rawFilm, lock: rawLock }),
  }).flatMap(([id, list]) => list.map((m) => [id, m]));
  const fatal = [
    ...cross.schemaErrors,
    ...found.filter(([id, m]) => !isAllowedPartialLockFinding(id, m, rawFilm, allowPartialLock)).map(([id, m]) => `${id} ${m}`),
    ...assetClashes(rawFilm, rawLock),
  ];
  if (fatal.length > 0) {
    throw Object.assign(new Error(`原始锁和片子描述对不上：${fatal.join('；')}`), {
      code: 'rebuild.lock-mismatch',
      exitCode: 1,
    });
  }
}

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

function raceWithDeadline(promise, { deadlineMs, signal, where, onAbort } = {}) {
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

async function renderFilmOnPageHost({ source, film, lock, filmDir, shotInput, deadlineMs, signal }) {
  if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError('探针样片开渲前');
  if (source?.caps?.id) {
    const pinned = isPlainObj(lock?.sources) && Object.hasOwn(lock.sources, source.caps.id) ? lock.sources[source.caps.id] : null;
    if (!pinned) {
      throw Object.assign(new Error(`页面宿主帧源 ${source.caps.id} 未在 lock.sources 中锁定`), {
        code: 'rebuild.missing-renderer-source-lock',
      });
    }
    if (pinned.host !== source.caps.host || pinned.version !== source.caps.version) {
      throw Object.assign(
        new Error(`页面宿主帧源 ${source.caps.id}@${source.caps.version}/${source.caps.host} 与锁 ${pinned.version}/${pinned.host} 不一致`),
        { code: 'rebuild.renderer-source-mismatch' },
      );
    }
  }
  const workspace = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'beiming-nightly-rebuild-'));
  try {
    const frames = [];
    const deliverables = {};
    for (const shot of film.shots) {
      if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`探针样片镜头 ${shot.id}`);
      const shotWorkspace = path.join(workspace, shot.id);
      const openPromise = Promise.resolve().then(() => source.open(shotInput(film, shot.id), {
        lock,
        tier: 'final',
        workspace: shotWorkspace,
        filmDir,
        ...(signal ? { signal } : {}),
      }));
      const session = await raceWithDeadline(openPromise, {
        deadlineMs,
        signal,
        where: `探针样片打开镜头 ${shot.id}`,
        onAbort: () => {
          openPromise.then((s) => s?.close?.()).catch(() => {});
          Promise.resolve(source.stop?.()).catch(() => {});
        },
      });
      try {
        for (let f = shot.in; f < shot.out; f++) {
          if (isPastDeadline(deadlineMs, signal)) throw makeDeadlineError(`探针样片镜头 ${shot.id} 第 ${f} 帧`);
          const renderPromise = Promise.resolve().then(() => session.render(f - shot.in, {}, ['color']));
          const rendered = await raceWithDeadline(renderPromise, {
            deadlineMs,
            signal,
            where: `探针样片渲染镜头 ${shot.id} 第 ${f} 帧`,
            onAbort: () => {
              Promise.resolve(session.close?.()).catch(() => {});
              Promise.resolve(source.stop?.()).catch(() => {});
            },
          });
          const { color } = rendered.layers;
          const bytes = await fs.promises.readFile(path.join(shotWorkspace, color.file));
          const floatColor = new Float32Array(
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length),
          );
          frames.push({
            frame: f,
            shot: shot.id,
            width: color.shape[1],
            height: color.shape[0],
            channels: color.shape[2],
            color: floatColor,
          });
          deliverables[`${shot.id}/f${String(f).padStart(4, '0')}.color.f32`] = color.hash;
        }
      } finally {
        await session.close();
      }
    }
    return { frames, deliverables };
  } finally {
    await fs.promises.rm(workspace, { recursive: true, force: true });
  }
}

function cloneFrame(frame) {
  const Ctor = frame?.color?.constructor;
  const colorCopy = ArrayBuffer.isView(frame?.color)
    ? new Ctor(frame.color.buffer.slice(frame.color.byteOffset, frame.color.byteOffset + frame.color.byteLength))
    : Array.isArray(frame?.color)
      ? [...frame.color]
      : frame?.color;
  return { ...frame, color: colorCopy };
}

/** 读取上次夜间实测耗时（支持显式 --prev-report 或从输出目录既有 report.json / board-controllability.json / controllability.jsonl 读取）。 */
export function readPreviousNightlyTiming({ prevReportFile = null, prevReport = null, outDir = null, repoRoot = REPO } = {}) {
  const parseTimingObj = (obj, sourceLabel) => {
    if (!isPlainObj(obj)) return null;
    if (obj.format === NIGHTLY_REBUILD_FORMAT) {
      const actualSec = typeof obj.budget?.actualWallSec === 'number' && Number.isFinite(obj.budget.actualWallSec)
        ? obj.budget.actualWallSec
        : (typeof obj.wallMs === 'number' && Number.isFinite(obj.wallMs) ? round(obj.wallMs / 1000, 3) : null);
      const within = typeof obj.budget?.withinBudget === 'boolean'
        ? obj.budget.withinBudget
        : (obj.budget?.deadlineExceeded === true ? false : null);
      if (actualSec !== null || within !== null) {
        return { actualWallSec: actualSec, withinBudget: within, source: sourceLabel };
      }
    }
    if (isPlainObj(obj.nightlyRebuild)) {
      const nr = obj.nightlyRebuild;
      const actualSec = typeof nr.wallMs === 'number' && Number.isFinite(nr.wallMs) ? round(nr.wallMs / 1000, 3) : null;
      const within = typeof nr.withinBudget === 'boolean' ? nr.withinBudget : null;
      if (actualSec !== null || within !== null) {
        return { actualWallSec: actualSec, withinBudget: within, source: sourceLabel };
      }
    }
    if (typeof obj.wallMs === 'number' && Number.isFinite(obj.wallMs)) {
      return {
        actualWallSec: round(obj.wallMs / 1000, 3),
        withinBudget: typeof obj.withinBudget === 'boolean' ? obj.withinBudget : null,
        source: sourceLabel,
      };
    }
    return null;
  };

  if (prevReport) {
    return parseTimingObj(prevReport, 'injected-prev-report');
  }
  const readFileTiming = (filePath, strict) => {
    let raw;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      if (strict) {
        throw Object.assign(new Error(`无法读取 --prev-report 文件（${e.code ?? e.name}）`), {
          code: 'usage.invalid-prev-report',
          exitCode: 2,
        });
      }
      return null;
    }
    const label = sanitizePublicPath(filePath, repoRoot);
    if (filePath.endsWith('.jsonl')) {
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]);
          const t = parseTimingObj(parsed, label);
          if (t) return t;
        } catch {
          if (strict) {
            throw Object.assign(new Error('--prev-report JSONL 文件格式无效'), {
              code: 'usage.invalid-prev-report',
              exitCode: 2,
            });
          }
        }
      }
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (strict) {
        throw Object.assign(new Error('--prev-report 不是合法 JSON 文件'), {
          code: 'usage.invalid-prev-report',
          exitCode: 2,
        });
      }
      return null;
    }
    return parseTimingObj(parsed, label);
  };

  if (prevReportFile) {
    const result = readFileTiming(prevReportFile, true);
    if (!result) {
      throw Object.assign(new Error('--prev-report 缺少有效的实测耗时或预算字段'), {
        code: 'usage.invalid-prev-report',
        exitCode: 2,
      });
    }
    return result;
  }
  if (outDir) {
    for (const name of ['report.json', 'board-controllability.json', 'controllability.jsonl']) {
      const candidate = path.join(outDir, name);
      if (fs.existsSync(candidate)) {
        const found = readFileTiming(candidate, false);
        if (found) return found;
      }
    }
  }
  return null;
}

/** 解析 --stage-results 原文（先拦同一 JSON 对象内重复键，防后项静默覆盖前项失败）。 */
export function parseStageResultsJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Object.assign(new Error('--stage-results 文件为空'), { code: 'usage.invalid-stage-results', exitCode: 2 });
  }
  if (hasDuplicateJsonKeys(raw)) {
    throw Object.assign(new Error('--stage-results JSON 含有重复键（禁止后项覆盖前项阶段状态）'), {
      code: 'usage.duplicate-stage-key',
      exitCode: 2,
    });
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`--stage-results 不是合法 JSON（${e.name}）`), {
      code: 'usage.invalid-stage-results',
      exitCode: 2,
    });
  }
}

const GOVERNANCE_INPUT_JSON_KEYS = Object.freeze([
  'entries',
  'commits',
  'dailyUsage',
  'historyRows',
  'samples',
  'breakingThreshold',
  'alignmentThreshold',
  'windowDays',
]);
const GOVERNANCE_INPUT_API_KEYS = Object.freeze([...GOVERNANCE_INPUT_JSON_KEYS, 'matcher']);

/** 解析 --governance-input 原文（拦截重复键、非法转义、原型污染、非对象及未知字段）。 */
export function parseGovernanceInputJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw Object.assign(new Error('--governance-input 文件为空'), { code: 'usage.invalid-governance-input', exitCode: 2 });
  }
  let duplicateKeys;
  let parsed;
  try {
    duplicateKeys = hasDuplicateJsonKeys(raw);
    if (!duplicateKeys) parsed = JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`--governance-input 不是合法 JSON（${e.name}）`), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
  if (duplicateKeys) {
    throw Object.assign(new Error('--governance-input JSON 含有重复键'), {
      code: 'usage.duplicate-governance-key',
      exitCode: 2,
    });
  }
  try {
    return governanceFields(parsed, GOVERNANCE_INPUT_JSON_KEYS);
  } catch (e) {
    throw Object.assign(new Error(`--governance-input 字段无效：${redactGovernanceText(e.message)}`), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
}

const SNAPSHOT_KEYS = Object.freeze([
  'format',
  'breakingChanges',
  'alignmentCommits',
  'usageBudget',
  'capability',
  'boardRejectionCorrelation',
]);
const BREAKING_KEYS = Object.freeze(['count', 'threshold', 'limitExceeded', 'entries']);
const ENTRY_KEYS = Object.freeze(['id', 'date', 'contract', 'kind', 'fromVersion', 'toVersion', 'summary']);
const ALIGNMENT_KEYS = Object.freeze(['alignmentCount', 'totalCount', 'ratio', 'threshold', 'fanoutPaused']);
const BUDGET_KEYS = Object.freeze([
  'dayType',
  'columns',
  'totalPlanned',
  'knownSpent',
  'totalActual',
  'remainingRatio',
  'reserveWarning',
  'overBudget',
  'autoMetered',
  'cutoverSteps',
]);
const BUDGET_COL_KEYS = Object.freeze(['planned', 'actual', 'delta']);
const CAPABILITY_KEYS = Object.freeze([
  'windowDays',
  'observedDays',
  'deltaPassed',
  'newPassingCount',
  'status',
  'stalledWeek',
  'stopNonCapabilityItems',
]);
const CORR_KEYS = Object.freeze(['sampleCount', 'pearsonR', 'status']);

/** 按严格字段白名单递归拷贝预制治理快照，只读自有可枚举数据属性，绝不触发未声明访问器。 */
function normalizeGovernanceSnapshot(raw) {
  const root = governanceFields(raw, SNAPSHOT_KEYS);
  const bcRaw = governanceFields(root.breakingChanges, BREAKING_KEYS);
  const entries = governanceFields(bcRaw.entries, null, true).map((item) => {
    const row = governanceFields(item, ENTRY_KEYS);
    for (const key of ['id', 'date', 'contract', 'kind']) {
      if (typeof row[key] !== 'string') throw new TypeError(`契约变更字段 ${key} 必须是字符串`);
    }
    for (const key of ['fromVersion', 'toVersion', 'summary']) {
      if (Object.hasOwn(row, key) && typeof row[key] !== 'string') {
        throw new TypeError(`契约变更字段 ${key} 必须是字符串`);
      }
    }
    return { ...row };
  });
  const acRaw = governanceFields(root.alignmentCommits, ALIGNMENT_KEYS);
  let usageBudget = null;
  if (root.usageBudget !== null) {
    const ubRaw = governanceFields(root.usageBudget, BUDGET_KEYS);
    if (typeof ubRaw.dayType !== 'string' || !Object.hasOwn(DAY_TYPE_PLANS, ubRaw.dayType)) {
      throw new TypeError('未知的日预算类型');
    }
    const planKeys = Object.keys(DAY_TYPE_PLANS[ubRaw.dayType]);
    const colsRaw = governanceFields(ubRaw.columns, planKeys);
    const columns = {};
    for (const key of planKeys) {
      if (!Object.hasOwn(colsRaw, key)) throw new TypeError(`缺少日预算分栏 ${key}`);
      columns[key] = { ...governanceFields(colsRaw[key], BUDGET_COL_KEYS) };
    }
    const cutoverSteps = Object.hasOwn(ubRaw, 'cutoverSteps')
      ? governanceFields(ubRaw.cutoverSteps, null, true).map((step) => {
          if (typeof step !== 'string') throw new TypeError('cutoverSteps 项必须是字符串');
          return step;
        })
      : [];
    usageBudget = { ...ubRaw, columns, cutoverSteps };
  }
  const capRaw = governanceFields(root.capability, CAPABILITY_KEYS);
  const corrRaw = governanceFields(root.boardRejectionCorrelation, CORR_KEYS);
  return {
    format: root.format,
    breakingChanges: { ...bcRaw, entries },
    alignmentCommits: { ...acRaw },
    usageBudget,
    capability: { ...capRaw },
    boardRejectionCorrelation: { ...corrRaw },
  };
}

const GOVERNANCE_COMPLIANCE_RULES = CONTENT_RULES.filter((r) => r.id !== 'comp.fsl-boundary');
const GOVERNANCE_PRE_REDACT_RULES = GOVERNANCE_COMPLIANCE_RULES.filter((r) => r.id !== 'comp.local-paths');
// eslint-disable-next-line no-control-regex
const GOVERNANCE_CTRL_RE = /[\u0000-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex
const GOVERNANCE_CTRL_GLOBAL_RE = /[\u0000-\u001F\u007F]+/g;
const LOOPBACK_URL_RE = /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?![a-z0-9.-])/i;

function scanGovernanceTextViews(val, rules) {
  const base = val.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const views = [
    base.replace(GOVERNANCE_CTRL_GLOBAL_RE, ' '),
    base.replace(GOVERNANCE_CTRL_GLOBAL_RE, ''),
  ];
  for (const plain of views) {
    if (LOOPBACK_URL_RE.test(plain)) {
      throw Object.assign(new Error('治理快照含有本机回环地址，已拒绝写入报告'), {
        code: 'usage.invalid-governance-input',
        exitCode: 2,
      });
    }
    for (const rule of rules) {
      if (rule.scan(plain, 'nightly-governance.json').length > 0) {
        throw Object.assign(new Error(`治理快照命中仓库公开合规规则（${rule.id}），已拒绝写入报告`), {
          code: 'usage.invalid-governance-input',
          exitCode: 2,
        });
      }
    }
  }
}

function assertPublicGovernanceSnapshot(snapshot, { date, boardMod, hasLocalPath, inspectRawJsonLeaks, rawSnapshot = null }) {
  if (rawSnapshot !== null) {
    const walkRaw = (val) => {
      if (typeof val === 'string') {
        if (!val.isWellFormed()) {
          throw Object.assign(new Error('治理快照含有非法代理码元，已拒绝写入报告'), {
            code: 'usage.invalid-governance-input',
            exitCode: 2,
          });
        }
        scanGovernanceTextViews(val, GOVERNANCE_PRE_REDACT_RULES);
        return;
      }
      if (val === null || typeof val !== 'object') return;
      if (Array.isArray(val)) {
        for (const item of val) walkRaw(item);
        return;
      }
      for (const [k, v] of Object.entries(val)) {
        walkRaw(k);
        walkRaw(v);
      }
    };
    walkRaw(rawSnapshot);
  }
  const walk = (val) => {
    if (typeof val === 'string') {
      if (!val.isWellFormed() || GOVERNANCE_CTRL_RE.test(val) || hasLocalPath(val)) {
        throw Object.assign(new Error('治理快照含有非公开本机路径或非法控制字符，已拒绝写入报告'), {
          code: 'usage.invalid-governance-input',
          exitCode: 2,
        });
      }
      scanGovernanceTextViews(val, GOVERNANCE_COMPLIANCE_RULES);
      return;
    }
    if (val === null || typeof val !== 'object') return;
    if (Array.isArray(val)) {
      for (const item of val) walk(item);
      return;
    }
    for (const [k, v] of Object.entries(val)) {
      walk(k);
      walk(v);
    }
  };
  walk(snapshot);
  const { overflow, leaks } = inspectRawJsonLeaks(JSON.stringify(snapshot));
  if (overflow) {
    throw Object.assign(new Error('治理快照含有超长词元，无法完成公开内容扫描'), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
  if (leaks.length > 0) {
    throw Object.assign(
      new Error(`治理快照含有非公开内容（${leaks.slice(0, 4).map((l) => l.code).join('、')}），已拒绝写入报告`),
      { code: 'usage.invalid-governance-input', exitCode: 2 },
    );
  }
  try {
    boardMod.buildBoard({ asOf: date, governance: toBoardGovernanceInput(snapshot) });
  } catch (e) {
    throw Object.assign(new Error(`治理快照未通过看板公开校验：${redactGovernanceText(e?.message ?? '格式无效')}`), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
}

function readBoardHistoryForGovernance(boardOutDir, date, boardMod, { filterFuture = true } = {}) {
  const historyFile = path.join(path.resolve(boardOutDir), 'history.json');
  let st;
  try {
    st = fs.lstatSync(historyFile);
  } catch (e) {
    if (e?.code === 'ENOENT') return { rows: [], status: 'missing-file' };
    throw Object.assign(new Error(`无法检查看板历史文件（${e?.code ?? e?.name ?? 'error'}）`), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
  if (!st.isFile()) {
    throw Object.assign(new Error('看板历史文件 history.json 必须是普通文件'), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
  let raw;
  try {
    raw = fs.readFileSync(historyFile, 'utf8');
  } catch (e) {
    throw Object.assign(new Error(`无法读取看板历史文件（${e?.code ?? e?.name ?? 'error'}）`), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
  let duplicateKeys;
  let parsed;
  try {
    duplicateKeys = hasDuplicateJsonKeys(raw);
    if (!duplicateKeys) parsed = JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`看板历史文件 history.json 不是合法 JSON（${e.name}）`), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
  if (duplicateKeys) {
    throw Object.assign(new Error('看板历史文件 history.json 含有重复键'), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
  try {
    // 与看板发布路径共用完整 history 校验（含 passRateByLevel、计数、校准记录与泄露检查）
    boardMod.buildBoard({ asOf: date, history: parsed });
    const rows = governanceFields(parsed, null, true).map((row) => governanceFields(row));
    let prevAsOf = '';
    for (const row of rows) {
      if (typeof row.asOf !== 'string' || !isCalendarDate(row.asOf)) {
        throw new TypeError('看板历史条目缺少合法的 YYYY-MM-DD asOf 日期');
      }
      if (prevAsOf && row.asOf <= prevAsOf) {
        throw new TypeError('看板历史日期必须严格升序且不重复');
      }
      prevAsOf = row.asOf;
    }
    if (rows.length === 0) return { rows: [], status: 'empty-file' };
    const filtered = filterFuture ? rows.filter((row) => row.asOf <= date) : rows;
    if (filtered.length === 0) return { rows: [], status: 'none-as-of-date' };
    return { rows: filtered, status: 'loaded' };
  } catch (e) {
    throw Object.assign(new Error(`看板历史文件 history.json 无效：${redactGovernanceText(e.message)}`), {
      code: 'usage.invalid-governance-history',
      exitCode: 2,
    });
  }
}

function resolveNightlyGovernance({
  governance,
  governanceInput,
  collectGovernance,
  date,
  boardOutDir,
  boardHistory,
  repoRoot,
  readGitCommits,
  boardMod,
  hasLocalPath,
  inspectRawJsonLeaks,
}) {
  if (collectGovernance !== undefined && typeof collectGovernance !== 'boolean') {
    throw Object.assign(new TypeError('collectGovernance 必须是布尔值'), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
  const wantCollect = Boolean(collectGovernance);
  if (governance !== undefined && (governanceInput !== undefined || wantCollect)) {
    throw Object.assign(new Error('governance 快照与 governanceInput / --governance 不能同时提供'), {
      code: 'usage.conflicting-governance',
      exitCode: 2,
    });
  }
  if (governance === undefined && governanceInput === undefined && !wantCollect) {
    return undefined;
  }

  const publicCheckCtx = { date, boardMod, hasLocalPath, inspectRawJsonLeaks };

  if (governance !== undefined) {
    let clean;
    let safe;
    try {
      clean = normalizeGovernanceSnapshot(governance);
      toBoardGovernanceInput(clean);
      safe = redactObjectLocalPaths({ governance: clean }).governance;
      toBoardGovernanceInput(safe);
    } catch (e) {
      throw Object.assign(new Error(`governance 快照无效：${redactGovernanceText(e.message)}`), {
        code: 'usage.invalid-governance-input',
        exitCode: 2,
      });
    }
    assertPublicGovernanceSnapshot(safe, { ...publicCheckCtx, rawSnapshot: clean });
    return safe;
  }

  let baseInput = Object.create(null);
  if (governanceInput !== undefined) {
    try {
      baseInput = governanceFields(governanceInput, GOVERNANCE_INPUT_API_KEYS);
      for (const key of Object.keys(baseInput)) {
        if (baseInput[key] === undefined) {
          throw new TypeError(`governanceInput.${key} 不能为 undefined`);
        }
      }
      buildGovernanceSnapshot(baseInput);
    } catch (e) {
      throw Object.assign(new Error(`governanceInput 无效：${redactGovernanceText(e.message)}`), {
        code: 'usage.invalid-governance-input',
        exitCode: 2,
      });
    }
  }

  const merged = Object.create(null);
  for (const key of Object.keys(baseInput)) merged[key] = baseInput[key];

  // 与文件来源保持一致：显式注入的 historyRows 也按采集日 date 截断，不把晚于采集日的未来记录计入观测
  if (Object.hasOwn(merged, 'historyRows') && Array.isArray(merged.historyRows)) {
    merged.historyRows = merged.historyRows.filter((row) => typeof row?.asOf === 'string' && row.asOf <= date);
  }

  if (wantCollect && !Object.hasOwn(baseInput, 'historyRows') && boardOutDir) {
    merged.historyRows = boardHistory ?? [];
    try {
      buildGovernanceSnapshot({
        historyRows: merged.historyRows,
        ...(Object.hasOwn(baseInput, 'windowDays') ? { windowDays: baseInput.windowDays } : {}),
      });
    } catch (e) {
      throw Object.assign(new Error(`看板历史文件 history.json 无效：${redactGovernanceText(e.message)}`), {
        code: 'usage.invalid-governance-history',
        exitCode: 2,
      });
    }
  }

  if (wantCollect && !Object.hasOwn(baseInput, 'commits')) {
    if (readGitCommits !== undefined && typeof readGitCommits !== 'function') {
      throw Object.assign(new TypeError('readGitCommits 必须是函数'), {
        code: 'usage.invalid-governance-input',
        exitCode: 2,
      });
    }
    const gitReader = readGitCommits ?? readGitCommitsSince;
    let commits;
    try {
      commits = gitReader({
        cwd: repoRoot,
        since: `${date}T00:00:00Z`,
        until: `${date}T23:59:59Z`,
        noMerges: true,
      });
    } catch (e) {
      const safeDetail = e?.code === 'nightly.governance-git-failed'
        && typeof e?.message === 'string'
        && /^git 提交记录读取失败（(?:退出码 \d+|信号 [A-Z0-9_]+|错误码 [A-Z0-9_]+|执行失败)）$/.test(e.message)
        ? e.message
        : (typeof e?.status === 'number'
          ? `退出码 ${e.status}`
          : typeof e?.signal === 'string' && /^[A-Z0-9_]+$/.test(e.signal)
            ? `信号 ${e.signal}`
            : typeof e?.code === 'string' && /^[A-Z0-9_.-]+$/i.test(e.code)
              ? `错误码 ${e.code}`
              : 'git 执行失败');
      throw Object.assign(new Error(`无法读取治理所需的 git 提交记录：${safeDetail}`), {
        code: 'nightly.governance-git-failed',
        exitCode: 1,
      });
    }
    if (!Array.isArray(commits)) {
      throw Object.assign(new Error('自动采集的治理提交数据必须是数组'), {
        code: 'nightly.governance-git-failed',
        exitCode: 1,
      });
    }
    merged.commits = commits;
    let snapshot;
    try {
      snapshot = buildGovernanceSnapshot(merged);
      toBoardGovernanceInput(snapshot);
    } catch (e) {
      throw Object.assign(new Error(`自动采集的治理提交数据无效：${redactGovernanceText(e.message)}`), {
        code: 'nightly.governance-git-failed',
        exitCode: 1,
      });
    }
    const rawPublicFields = Object.hasOwn(merged, 'entries') ? { entries: merged.entries } : null;
    assertPublicGovernanceSnapshot(snapshot, { ...publicCheckCtx, rawSnapshot: rawPublicFields });
    return snapshot;
  }

  let snapshot;
  try {
    snapshot = buildGovernanceSnapshot(merged);
    toBoardGovernanceInput(snapshot);
  } catch (e) {
    throw Object.assign(new Error(`治理输入无效：${redactGovernanceText(e.message)}`), {
      code: 'usage.invalid-governance-input',
      exitCode: 2,
    });
  }
  const rawPublicFields = Object.hasOwn(merged, 'entries') ? { entries: merged.entries } : null;
  assertPublicGovernanceSnapshot(snapshot, { ...publicCheckCtx, rawSnapshot: rawPublicFields });
  return snapshot;
}

/** 诊断片段上限：报告与看板要能直接看出根因，但不能让一段失控的输出把 report.json 撑爆。 */
const INTEGRATION_DIAG_LIMIT = 1200;
const clipDiag = (text, limit = INTEGRATION_DIAG_LIMIT) => {
  const s = String(text ?? '');
  return s.length > limit ? `${s.slice(0, limit)}…（共 ${s.length} 字符，已截断）` : s;
};
const tailLines = (text, n) => String(text ?? '').split(/\r?\n/).filter((l) => l.trim() !== '').slice(-n).join('\n');
const suiteDiag = (s) => {
  const parts = [`${String(s?.id ?? s?.domain ?? 'unknown')}[${s?.status ?? 'unknown'}]`];
  if (s?.skipReason) parts.push(`原因：${redactLocalPaths(String(s.skipReason))}`);
  if (Array.isArray(s?.missingDeps) && s.missingDeps.length) parts.push(`缺依赖：${s.missingDeps.map(String).join('、')}`);
  for (const f of (Array.isArray(s?.failures) ? s.failures : []).slice(0, 3)) {
    const name = redactLocalPaths(String(f?.name ?? ''));
    const msg = f?.message ? clipDiag(redactLocalPaths(String(f.message)), 200) : '';
    parts.push(`失败项：${name}${msg ? ` — ${msg}` : ''}`);
  }
  return parts.join('；');
};

/** 核验 tools/run-tests.mjs --json 输出：除退出码外，同时核对必跑测试域无 fail / timeout / env / 意外 skip。
 *  判红时把经脱敏的真实诊断（信封 error、失败域原因、缺依赖、stdout/stderr 末尾）一并带进 message，
 *  避免再出现「invalid-json / 非零退出」这种看不出根因的黑盒红灯。 */
export function evaluateIntegrationTestJson(rawStdout, exitCode, { allowedSkippedDomains = [], rawStderr = '' } = {}) {
  const allowed = new Set(allowedSkippedDomains);
  const stderrTail = clipDiag(redactLocalPaths(tailLines(rawStderr, 12)), 600);
  const withDiag = (verdict, extra = '') => {
    const pieces = [extra, stderrTail ? `stderr 末尾：${stderrTail}` : ''].filter(Boolean);
    if (!pieces.length) return verdict;
    return { ...verdict, message: `${verdict.message}｜诊断：${clipDiag(pieces.join('｜'))}` };
  };
  const envelopeDiag = (doc) => {
    const parts = [];
    if (doc?.error?.code) parts.push(`信封 error=${String(doc.error.code)}`);
    if (doc?.error?.message) parts.push(redactLocalPaths(String(doc.error.message)));
    if (doc?.error?.hint) parts.push(`提示：${redactLocalPaths(String(doc.error.hint))}`);
    for (const w of (Array.isArray(doc?.warnings) ? doc.warnings : []).slice(0, 5)) parts.push(`告警：${redactLocalPaths(String(w))}`);
    return parts.join('；');
  };
  let doc;
  try {
    doc = JSON.parse(String(rawStdout ?? ''));
  } catch {
    const head = clipDiag(redactLocalPaths(tailLines(rawStdout, 12)), 600);
    return withDiag({
      ok: false,
      code: 'stage.integration-tests.invalid-json',
      message: `tools/run-tests.mjs --json 输出不是合法 JSON（exit ${exitCode ?? 'error'}）`,
    }, head ? `stdout 末尾（无法解析）：${head}` : '');
  }
  const suites = Array.isArray(doc?.suites) ? doc.suites : null;
  if (!suites || suites.length === 0) {
    return withDiag({
      ok: false,
      code: 'stage.integration-tests.empty-suites',
      message: '全量集成测试报告缺少有效 suites 列表或 0 组测试',
    }, envelopeDiag(doc));
  }
  const badSuites = [];
  const badDetails = [];
  const unexpectedSkipped = [];
  for (const s of suites) {
    const id = String(s?.id ?? s?.domain ?? 'unknown');
    const domain = String(s?.domain ?? id);
    if (s?.status === 'skip') {
      if (!allowed.has(domain) && !allowed.has(id)) {
        unexpectedSkipped.push(`${id}${s.skipReason ? `(${redactLocalPaths(String(s.skipReason))})` : ''}`);
      }
      continue;
    }
    if (s?.status !== 'pass' || (s?.counts?.fail ?? 0) > 0) {
      badSuites.push(`${id}[${s?.status ?? 'unknown'}]`);
      badDetails.push(suiteDiag(s));
    }
  }
  const ranCount = doc?.summary?.ran ?? suites.filter((s) => s?.status === 'pass').length;
  if (exitCode !== 0 || badSuites.length > 0) {
    return withDiag({
      ok: false,
      code: 'stage.integration-tests.failed',
      message: `全量集成测试存在失败域（exit ${exitCode}）：${badSuites.join('、') || '非零退出'}`,
    }, [envelopeDiag(doc), badDetails.slice(0, 5).join('；')].filter(Boolean).join('｜'));
  }
  if (unexpectedSkipped.length > 0) {
    return withDiag({
      ok: false,
      code: 'stage.integration-tests.skipped-suites',
      message: `全量集成测试存在未允许跳过的测试域（禁止跳过当绿灯）：${unexpectedSkipped.join('、')}`,
    }, envelopeDiag(doc));
  }
  if (!(ranCount > 0)) {
    return withDiag({
      ok: false,
      code: 'stage.integration-tests.zero-ran',
      message: '全量集成测试实际运行测试组数为 0',
    }, envelopeDiag(doc));
  }
  return {
    ok: true,
    code: null,
    message: `全量集成测试通过（${ranCount}/${suites.length} 组，${doc?.summary?.pass ?? 0} 项通过，0 意外跳过）`,
  };
}

async function runSerialCommandStage(stageId, { stageRunners, repoRoot, deadlineMs, signal }) {
  const t0 = Date.now();
  if (isPastDeadline(deadlineMs, signal)) {
    const err = makeDeadlineError(`串行阶段 ${stageId}`);
    return {
      id: stageId,
      status: 'fail',
      ok: false,
      wallMs: 0,
      summary: err.message,
      error: { code: err.code, message: err.message },
      isDeadlineError: true,
    };
  }
  if (typeof stageRunners?.[stageId] === 'function') {
    try {
      const res = await raceWithDeadline(
        Promise.resolve().then(() => stageRunners[stageId]({ deadlineMs, signal })),
        { deadlineMs, signal, where: `串行阶段 ${stageId}` },
      );
      const ok = Boolean(res?.ok);
      const status = res?.status ?? (ok ? 'pass' : 'fail');
      return {
        id: stageId,
        status,
        ok: status === 'pass' ? true : (status === 'fail' || status === 'error') ? false : null,
        wallMs: typeof res?.wallMs === 'number' ? Math.round(res.wallMs) : Date.now() - t0,
        summary: redactLocalPaths(res?.summary ?? (ok ? '通过' : '未通过')),
        command: res?.command,
        error: ok ? null : (res?.error
          ? { code: String(res.error.code ?? `stage.${stageId}.failed`), message: redactLocalPaths(String(res.error.message ?? '阶段未通过')) }
          : { code: `stage.${stageId}.failed`, message: redactLocalPaths(res?.summary ?? `阶段 ${stageId} 未通过`) }),
      };
    } catch (e) {
      const isDeadline = Boolean(e?.isDeadlineError || signal?.aborted);
      return {
        id: stageId,
        status: isDeadline ? 'fail' : 'error',
        ok: false,
        wallMs: Date.now() - t0,
        summary: redactLocalPaths(e.message),
        error: { code: isDeadline ? 'nightly.budget-deadline-exceeded' : (e.code ?? `stage.${stageId}.error`), message: redactLocalPaths(e.message) },
        isDeadlineError: isDeadline,
      };
    }
  }

  const commandArgs = stageId === 'integration-tests'
    ? [path.join(repoRoot, 'tools/run-tests.mjs'), '--json']
    : [path.join(repoRoot, 'beiming/bench/exam.mjs'), '--json'];
  const displayCmd = stageId === 'integration-tests'
    ? 'node tools/run-tests.mjs --json'
    : 'node beiming/bench/exam.mjs --json';
  const remainingMs = typeof deadlineMs === 'number' && Number.isFinite(deadlineMs)
    ? Math.max(1000, deadlineMs - Date.now())
    : 30 * 60 * 1000;
  const r = spawnSync(process.execPath, commandArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: Math.min(30 * 60 * 1000, remainingMs),
    maxBuffer: 32 * 1024 * 1024,
  });
  const timedOut = r.error?.code === 'ETIMEDOUT' || isPastDeadline(deadlineMs, signal);
  const wallMs = Date.now() - t0;
  if (timedOut) {
    return {
      id: stageId,
      status: 'fail',
      ok: false,
      wallMs,
      command: displayCmd,
      summary: `串行阶段 ${stageId} 触达夜间预算截止时间已终止`,
      error: { code: 'nightly.budget-deadline-exceeded', message: `命令 ${displayCmd} 触达预算截止时间` },
      isDeadlineError: true,
    };
  }
  if (r.error) {
    return {
      id: stageId,
      status: 'error',
      ok: false,
      wallMs,
      command: displayCmd,
      summary: `串行执行出错（${redactLocalPaths(r.error.message)}）`,
      error: { code: `stage.${stageId}.error`, message: redactLocalPaths(r.error.message) },
      isDeadlineError: false,
    };
  }
  if (stageId === 'integration-tests') {
    const verdict = evaluateIntegrationTestJson(r.stdout, r.status, { rawStderr: r.stderr });
    return {
      id: stageId,
      status: verdict.ok ? 'pass' : 'fail',
      ok: verdict.ok,
      wallMs,
      command: displayCmd,
      summary: verdict.message,
      error: verdict.ok ? null : { code: verdict.code, message: verdict.message },
      isDeadlineError: false,
    };
  }
  const ok = r.status === 0;
  return {
    id: stageId,
    status: ok ? 'pass' : 'fail',
    ok,
    wallMs,
    command: displayCmd,
    summary: ok
      ? `串行执行通过（${(wallMs / 1000).toFixed(2)}s）`
      : `串行执行失败（exit ${r.status ?? 'error'}）`,
    error: ok
      ? null
      : { code: `stage.${stageId}.failed`, message: `命令 ${displayCmd} 返回非零退出码 ${r.status}` },
    isDeadlineError: false,
  };
}

/**
 * 将夜间重建结果发布到看板目录（阻断 #4：仅凭显式 standaloneNightlyBoard: true 判定独立夜跑看板）：
 * - 若目标目录无 board.json 或已有 board.json 显式标注 standaloneNightlyBoard: true，则构建并更新独立夜跑看板；
 * - 其余任意合法看板（含仅有 packParity 等任意业务数据的看板）：同日仅无损原地合并 fourIndicators.controllability（绝不改动 history.json 或其它业务数据），跨日直接拒覆。
 */
function assertNoTakeoverRecordCollision(dir, names, takeoverRecordMeta) {
  if (!dir || !takeoverRecordMeta) return;
  const resolvedDir = (() => { try { return (fs.realpathSync.native ?? fs.realpathSync)(dir); } catch { return path.resolve(dir); } })();
  const metaNorm = normPath(takeoverRecordMeta.realPath);
  for (const name of names) {
    const cand = path.join(resolvedDir, name);
    let lst = null;
    try { lst = fs.lstatSync(cand); } catch { /* 尚未落盘 */ }
    if (lst?.isSymbolicLink() && name.endsWith('.lock')) {
      throw Object.assign(new Error('锁文件不能为符号链接，拒绝写入或清理'), {
        code: 'usage.invalid-takeover-record',
        exitCode: 2,
      });
    }
    let st = lst;
    if (lst?.isSymbolicLink()) {
      try { st = fs.statSync(cand); } catch { st = null; }
    }
    const samePath = normPath(cand) === metaNorm;
    const sameInode = st !== null && st.dev === takeoverRecordMeta.dev && st.ino === takeoverRecordMeta.ino && takeoverRecordMeta.ino !== 0;
    if (samePath || sameInode) {
      throw Object.assign(new Error('输入接管记录与输出或锁目标指向同一文件，拒绝覆盖或删除原始证据'), {
        code: 'usage.invalid-takeover-record',
        exitCode: 2,
      });
    }
  }
}

const NIGHTLY_OUT_PROTECTED_NAMES = [
  'report.json',
  'report.md',
  'board-controllability.json',
  'probe-report.json',
  'probe-report.md',
  'probe-board-controllability.json',
  'controllability.jsonl',
  'controllability.jsonl.lock',
];
const BOARD_OUT_PROTECTED_NAMES = ['board.json', 'index.html', 'history.json', 'history.json.lock'];

async function publishNightlyToBoardDir(boardOutDir, { date, boardControllability, takeoverVerify = null, takeoverRecordMeta = null, outDir = null }) {
  const boardMod = await import(pathToFileURL(path.join(REPO, 'beiming/bench/board.mjs')).href);
  const { withFileLock } = await import(pathToFileURL(path.join(REPO, 'beiming/jobs/ledger.mjs')).href);
  const { listRegularTargets, publishFilesAtomic } = await import(pathToFileURL(path.join(REPO, 'beiming/bench/publish.mjs')).href);
  assertNoTakeoverRecordCollision(outDir, NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
  assertNoTakeoverRecordCollision(boardOutDir, BOARD_OUT_PROTECTED_NAMES, takeoverRecordMeta);
  let dirSt = null;
  try { dirSt = fs.lstatSync(boardOutDir); } catch (e) {
    if (e?.code !== 'ENOENT') {
      throw Object.assign(new Error(`无法检查看板输出目录（${e?.code ?? e?.name ?? 'error'}）`), {
        code: 'usage.invalid-board-out',
        exitCode: 2,
      });
    }
  }
  if (dirSt && !dirSt.isDirectory()) {
    throw Object.assign(new Error('--board-out 必须是普通目录（禁止符号链接或非目录目标）'), {
      code: 'usage.invalid-board-out',
      exitCode: 2,
    });
  }
  try {
    fs.mkdirSync(boardOutDir, { recursive: true });
    fs.accessSync(boardOutDir, fs.constants.W_OK | fs.constants.X_OK);
  } catch (e) {
    throw Object.assign(new Error(`无法创建或写入看板输出目录（${e?.code ?? e?.name ?? 'error'}）`), {
      code: 'usage.invalid-board-out',
      exitCode: 2,
    });
  }
  return withFileLock(path.join(boardOutDir, 'history.json'), (locked) => {
    const historyFile = locked();
    const dir = path.dirname(historyFile);
    const allNames = ['board.json', 'index.html', 'history.json'];
    assertNoTakeoverRecordCollision(outDir, NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
    assertNoTakeoverRecordCollision(dir, BOARD_OUT_PROTECTED_NAMES, takeoverRecordMeta);
    const existing = listRegularTargets(dir, allNames, () => {
      throw Object.assign(new Error('看板输出目标必须是普通文件（禁止符号链接或目录）'), {
        code: 'usage.invalid-board-out',
        exitCode: 2,
      });
    });
    const validatedHistory = existing.includes('history.json')
      ? readBoardHistoryForGovernance(dir, date, boardMod, { filterFuture: false }).rows
      : undefined;

    let existingBoard = null;
    if (existing.includes('board.json')) {
      try {
        existingBoard = JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
      } catch {
        throw Object.assign(new Error('目标目录已有无法解析的 board.json，拒绝覆盖'), {
          code: 'nightly.board-overwrite-refused',
        });
      }
      if (!isPlainObj(existingBoard) || existingBoard.format !== boardMod.BOARD_FORMAT) {
        throw Object.assign(new Error('目标目录已有非标准看板 board.json，拒绝覆盖'), {
          code: 'nightly.board-overwrite-refused',
        });
      }
      if (existingBoard.standaloneNightlyBoard !== true) {
        if (existingBoard.asOf !== date) {
          throw Object.assign(
            new Error(`目标看板目录已存在 ${existingBoard.asOf} 的非独立夜跑看板，拒绝直接以 ${date} 夜跑数据覆盖；请改用独立夜跑目录或通过 node beiming/bench/board.mjs build --nightly-report 合并发布`),
            { code: 'nightly.board-overwrite-refused' },
          );
        }
        // 同日已有看板：无损原地合并 fourIndicators.controllability，完整保留 packParity / 考题 / 卡 / history.json；
        // 若同日已有已发布作品完整夜跑结果，仅探针运行绝不得覆盖原有总态或同机哈希统计
        const validated = boardMod.buildBoard({
          asOf: date,
          ...(boardControllability.rebuild ? { rebuild: boardControllability.rebuild } : {}),
          nightlyRebuild: boardControllability.nightlyRebuild,
          ...(boardControllability.governance !== undefined ? { governance: boardControllability.governance } : {}),
        });
        const mergedBoard = structuredClone(existingBoard);
        const curControl = mergedBoard.fourIndicators?.controllability ?? {};
        const curRebuild = curControl.rebuild ?? {};
        const curNightly = curControl.nightlyRebuild;
        const incomingIsProbeOnly = boardControllability.nightlyRebuild?.coverage?.mode === 'probe-only';
        const preservePublishedNightly = incomingIsProbeOnly
          && isPlainObj(curNightly)
          && curNightly.coverage?.mode !== 'probe-only';
        if (preservePublishedNightly && boardControllability.nightlyRebuild?.ok === false && curNightly.ok === true) {
          throw Object.assign(
            new Error('同日看板已存在通过的完整夜跑结果，仅探针红灯不能覆盖或忽略'),
            { code: 'nightly.board-overwrite-refused' },
          );
        }
        const nextRebuild = validated.fourIndicators.controllability.rebuild;
        mergedBoard.fourIndicators = {
          ...mergedBoard.fourIndicators,
          controllability: {
            ...curControl,
            rebuild: preservePublishedNightly
              ? curRebuild
              : {
                  exact: nextRebuild.exact.status === 'not-run' ? (curRebuild.exact ?? nextRebuild.exact) : nextRebuild.exact,
                  tolerance: nextRebuild.tolerance.status === 'not-run' ? (curRebuild.tolerance ?? nextRebuild.tolerance) : nextRebuild.tolerance,
                  nightlyLegacy: nextRebuild.nightlyLegacy.status === 'not-run' ? (curRebuild.nightlyLegacy ?? nextRebuild.nightlyLegacy) : nextRebuild.nightlyLegacy,
                },
            nightlyRebuild: preservePublishedNightly ? curNightly : validated.fourIndicators.controllability.nightlyRebuild,
            ...(validated.fourIndicators.controllability.governance !== undefined
              ? { governance: validated.fourIndicators.controllability.governance }
              : {}),
          },
        };
        const mergedHtml = boardMod.renderBoardHtml(mergedBoard, takeoverVerify ?? undefined);
        const mergeNames = ['board.json', 'index.html'];
        publishFilesAtomic(dir, mergeNames, {
          'board.json': `${JSON.stringify(mergedBoard, null, 2)}\n`,
          'index.html': mergedHtml,
        }, { prefix: '.board-', existing: existing.filter((n) => mergeNames.includes(n)) });
        return {
          ok: true,
          mode: 'in-place-merge',
          ...(preservePublishedNightly ? { preservedPublishedNightly: true } : {}),
          boardFiles: mergeNames.map((n) => sanitizePublicPath(path.join(dir, n), REPO)),
        };
      }
    }

    const curStandaloneControl = existingBoard?.asOf === date ? existingBoard.fourIndicators?.controllability : null;
    const curStandaloneNightly = curStandaloneControl?.nightlyRebuild;
    const incomingIsProbeOnly = boardControllability.nightlyRebuild?.coverage?.mode === 'probe-only';
    const preserveStandalonePublished = incomingIsProbeOnly
      && isPlainObj(curStandaloneNightly)
      && curStandaloneNightly.coverage?.mode !== 'probe-only';
    if (preserveStandalonePublished && boardControllability.nightlyRebuild?.ok === false && curStandaloneNightly.ok === true) {
      throw Object.assign(
        new Error('同日独立夜跑看板已存在通过的完整夜跑结果，仅探针红灯不能覆盖或忽略'),
        { code: 'nightly.board-overwrite-refused' },
      );
    }
    const tallyToInput = (t) => (isPlainObj(t) && t.status !== 'not-run' && Number.isSafeInteger(t.passed) && Number.isSafeInteger(t.total)
      ? { passed: t.passed, total: t.total }
      : undefined);
    const preservedRebuild = preserveStandalonePublished && isPlainObj(curStandaloneControl?.rebuild)
      ? Object.fromEntries(
          ['exact', 'tolerance', 'nightlyLegacy']
            .map((k) => [k, tallyToInput(curStandaloneControl.rebuild[k])])
            .filter(([, v]) => v !== undefined),
        )
      : null;
    const effectiveRebuild = preserveStandalonePublished
      ? (preservedRebuild && Object.keys(preservedRebuild).length > 0 ? preservedRebuild : undefined)
      : boardControllability.rebuild;
    const effectiveNightly = preserveStandalonePublished ? curStandaloneNightly : boardControllability.nightlyRebuild;
    const effectiveGovernance = boardControllability.governance !== undefined
      ? boardControllability.governance
      : (preserveStandalonePublished && curStandaloneControl?.governance !== undefined ? curStandaloneControl.governance : undefined);

    const board = boardMod.buildBoard({
      asOf: date,
      ...(validatedHistory ? { history: validatedHistory } : {}),
      ...(effectiveRebuild ? { rebuild: effectiveRebuild } : {}),
      nightlyRebuild: effectiveNightly,
      ...(effectiveGovernance !== undefined ? { governance: effectiveGovernance } : {}),
    });
    const standaloneBoard = { ...board, standaloneNightlyBoard: true };
    publishFilesAtomic(dir, allNames, {
      'board.json': `${JSON.stringify(standaloneBoard, null, 2)}\n`,
      'index.html': boardMod.renderBoardHtml(standaloneBoard),
      'history.json': `${JSON.stringify(board.history, null, 2)}\n`,
    }, { prefix: '.board-', existing });
    return {
      ok: true,
      mode: 'standalone',
      ...(preserveStandalonePublished ? { preservedPublishedNightly: true } : {}),
      boardFiles: allNames.map((n) => sanitizePublicPath(path.join(dir, n), REPO)),
    };
  });
}

/**
 * 执行夜间加锁重建核验与串行流水线报告生成。
 */
export async function runNightlyRebuild(options = {}) {
  const startedAt = Date.now();
  const outDir = options.outDir === null ? null : path.resolve(options.outDir ?? path.join(REPO, 'out/nightly-rebuild'));
  const tier = options.tier ?? 'hash-same-machine';
  const allowPartialLock = options.allowPartialLock ?? true;
  const date = options.date ?? new Date().toISOString().slice(0, 10);

  const hasPublishedInjection = Boolean(options.renderPublishedWork || options.publishedDriver || options.baselines);
  const strictPipeline = Boolean(options.runPipeline || options.stageResults);
  const includePublished = options.includePublished !== undefined
    ? Boolean(options.includePublished)
    : Boolean(
        strictPipeline
        || hasPublishedInjection
        || options.works
        || options.splitHalf !== undefined
        || options.referenceDir
        || options.referenceFrames
        || options.prevReportFile
        || options.prevReport
        || options.boardOutDir,
      );
  const governanceRequested = options.governance !== undefined
    || options.governanceInput !== undefined
    || Boolean(options.collectGovernance);
  const runMode = strictPipeline ? 'full-pipeline' : includePublished ? 'published-rebuild' : 'legacy-probe';
  const writeMarkdown = options.writeMarkdown ?? (includePublished || governanceRequested);
  const writeBoardExtra = options.writeBoardExtra ?? (includePublished || governanceRequested);
  const hasSameDayPublishedReport = (dirPath, targetDate, boardDir) => {
    if (dirPath) {
      try {
        const repFile = path.join(dirPath, 'report.json');
        const st = fs.lstatSync(repFile);
        if (st.isFile()) {
          const prev = JSON.parse(fs.readFileSync(repFile, 'utf8'));
          if (isPlainObj(prev)
            && prev.format === NIGHTLY_REBUILD_FORMAT
            && prev.date === targetDate
            && (isPlainObj(prev.published) || prev.mode === 'published-rebuild' || prev.mode === 'full-pipeline')) {
            return true;
          }
        }
      } catch { /* 读取失败不阻断，由正常路径校验 */ }
    }
    if (boardDir) {
      try {
        const boardFile = path.join(path.resolve(boardDir), 'board.json');
        const st = fs.lstatSync(boardFile);
        if (st.isFile()) {
          const prevBoard = JSON.parse(fs.readFileSync(boardFile, 'utf8'));
          const prevNightly = prevBoard?.fourIndicators?.controllability?.nightlyRebuild;
          if (isPlainObj(prevBoard) && prevBoard.asOf === targetDate && isPlainObj(prevNightly) && prevNightly.coverage?.mode !== 'probe-only') {
            return true;
          }
        }
      } catch { /* 读取失败不阻断，由看板发布校验 */ }
    }
    return false;
  };
  let useProbeOutPrefix = !includePublished && hasSameDayPublishedReport(outDir, date, options.boardOutDir);
  const reportFileName = (prefix) => `${prefix}report.json`;
  const reportMdName = (prefix) => `${prefix}report.md`;
  const reportBcName = (prefix) => `${prefix}board-controllability.json`;
  const publicReportPathFor = (prefix) => (outDir
    ? sanitizePublicPath(path.join(outDir, reportFileName(prefix)), REPO)
    : `out/nightly-rebuild/${reportFileName(prefix)}`);
  const publicReportPath = publicReportPathFor(useProbeOutPrefix ? 'probe-' : '');

  const {
    hasLocalPath,
    inspectRawJsonLeaks,
    listRegularTargets,
    publishFilesAtomic,
  } = await import(pathToFileURL(path.join(REPO, 'beiming/bench/publish.mjs')).href);
  const outPrefix0 = useProbeOutPrefix ? 'probe-' : '';
  const outReportNames = [
    reportFileName(outPrefix0),
    ...(writeMarkdown || useProbeOutPrefix ? [reportMdName(outPrefix0)] : []),
    ...(writeBoardExtra || useProbeOutPrefix ? [reportBcName(outPrefix0)] : []),
  ];
  const assertSafeOutTargets = (names, targetDir = outDir) => {
    if (!targetDir) return [];
    let dirStat;
    try {
      dirStat = fs.lstatSync(targetDir);
    } catch (e) {
      if (e?.code === 'ENOENT') return [];
      throw Object.assign(new Error(`无法检查输出目录（${e?.code ?? e?.name ?? 'error'}）`), {
        code: 'usage.invalid-out',
        exitCode: 2,
      });
    }
    if (!dirStat.isDirectory()) {
      throw Object.assign(new Error('--out 必须是普通目录（禁止符号链接或非目录目标）'), {
        code: 'usage.invalid-out',
        exitCode: 2,
      });
    }
    return listRegularTargets(targetDir, names, () => {
      throw Object.assign(new Error('输出目录中的目标报告文件必须是普通文件（禁止符号链接）'), {
        code: 'usage.invalid-out',
        exitCode: 2,
      });
    });
  };
  const assertSafeBoardOutTargets = (boardDir, { includeHistory = true } = {}) => {
    if (!boardDir) return;
    const resolved = path.resolve(boardDir);
    let dirStat;
    try {
      dirStat = fs.lstatSync(resolved);
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        throw Object.assign(new Error(`无法检查看板输出目录（${e?.code ?? e?.name ?? 'error'}）`), {
          code: 'usage.invalid-board-out',
          exitCode: 2,
        });
      }
      // 目录尚未存在：向上找最近已存在的祖先目录，检查其可写性与类型（拦截 EACCES 等无权创建情况）
      let anc = path.dirname(resolved);
      while (true) {
        let ancStat = null;
        try { ancStat = fs.lstatSync(anc); } catch (ae) {
          if (ae?.code !== 'ENOENT') {
            throw Object.assign(new Error(`无法创建看板输出目录（${ae?.code ?? ae?.name ?? 'error'}）`), {
              code: 'usage.invalid-board-out',
              exitCode: 2,
            });
          }
        }
        if (ancStat) {
          if (!ancStat.isDirectory()) {
            throw Object.assign(new Error('--board-out 祖先路径不是目录'), {
              code: 'usage.invalid-board-out',
              exitCode: 2,
            });
          }
          try { fs.accessSync(anc, fs.constants.W_OK); } catch (we) {
            throw Object.assign(new Error(`无权创建看板输出目录（${we?.code ?? we?.name ?? 'EACCES'}）`), {
              code: 'usage.invalid-board-out',
              exitCode: 2,
            });
          }
          return;
        }
        const parent = path.dirname(anc);
        if (parent === anc) return;
        anc = parent;
      }
    }
    if (!dirStat.isDirectory()) {
      throw Object.assign(new Error('--board-out 必须是普通目录（禁止符号链接或非目录目标）'), {
        code: 'usage.invalid-board-out',
        exitCode: 2,
      });
    }
    try {
      fs.accessSync(resolved, fs.constants.W_OK | fs.constants.X_OK);
    } catch (we) {
      throw Object.assign(new Error(`看板输出目录不可写（${we?.code ?? we?.name ?? 'EACCES'}）`), {
        code: 'usage.invalid-board-out',
        exitCode: 2,
      });
    }
    const targets = includeHistory ? ['board.json', 'index.html', 'history.json'] : ['board.json', 'index.html'];
    listRegularTargets(resolved, targets, () => {
      throw Object.assign(new Error('看板输出目标必须是普通文件（禁止符号链接或目录）'), {
        code: 'usage.invalid-board-out',
        exitCode: 2,
      });
    });
  };

  const takeoverRecordMeta = options.takeoverRecordMeta ?? null;
  const resolveFixedOutDir = ({ strict = false } = {}) => {
    if (!outDir) return null;
    try {
      return (fs.realpathSync.native ?? fs.realpathSync)(outDir);
    } catch (e) {
      if (strict && takeoverRecordMeta) {
        throw Object.assign(new Error(`无法固定解析输出目录真实路径（${e?.code ?? e?.name ?? 'ENOENT'}），已中止写盘以保护原接管记录`), {
          code: 'usage.invalid-takeover-record',
          exitCode: 2,
        });
      }
      return path.resolve(outDir);
    }
  };
  let lastFixedOutDir = null;
  const prepareFixedOutDir = () => {
    if (!outDir) return null;
    if (lastFixedOutDir !== null) {
      assertNoTakeoverRecordCollision(lastFixedOutDir, NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
      return lastFixedOutDir;
    }
    assertNoTakeoverRecordCollision(resolveFixedOutDir(), NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
    try {
      fs.mkdirSync(outDir, { recursive: true });
    } catch (e) {
      if (takeoverRecordMeta) {
        throw Object.assign(new Error(`无法准备输出目录（${e?.code ?? e?.name ?? 'error'}），已中止写盘以保护原接管记录`), {
          code: 'usage.invalid-takeover-record',
          exitCode: 2,
        });
      }
      throw e;
    }
    const fixedOutDir = resolveFixedOutDir({ strict: true });
    assertNoTakeoverRecordCollision(fixedOutDir, NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
    lastFixedOutDir = fixedOutDir;
    return fixedOutDir;
  };
  const writeOut = (report) => {
    if (!outDir) return [];
    const fixedOutDir = prepareFixedOutDir();
    if (!includePublished && !useProbeOutPrefix
      && (report?.boardPublish?.preservedPublishedNightly === true || hasSameDayPublishedReport(fixedOutDir, date, options.boardOutDir))) {
      useProbeOutPrefix = true;
    }
    const prefix = useProbeOutPrefix ? 'probe-' : '';
    const safeReport = redactObjectLocalPaths(report);
    if (useProbeOutPrefix && safeReport.boardControllability?.nightlyRebuild) {
      safeReport.boardControllability.nightlyRebuild.reportPath = publicReportPathFor('probe-');
    }
    const writeMdNow = writeMarkdown || useProbeOutPrefix;
    const writeBcNow = (writeBoardExtra || useProbeOutPrefix) && Boolean(safeReport.boardControllability);
    const repName = reportFileName(prefix);
    const mdName = reportMdName(prefix);
    const bcName = reportBcName(prefix);
    const names = [
      repName,
      ...(writeMdNow ? [mdName] : []),
      ...(writeBcNow ? [bcName] : []),
    ];
    const existing = assertSafeOutTargets(names, fixedOutDir);
    const contents = {
      [repName]: `${JSON.stringify(safeReport, null, 2)}\n`,
      ...(writeMdNow ? { [mdName]: renderNightlyMarkdownReport(safeReport) } : {}),
      ...(writeBcNow
        ? { [bcName]: `${JSON.stringify(safeReport.boardControllability, null, 2)}\n` }
        : {}),
    };
    publishFilesAtomic(fixedOutDir, names, contents, { prefix: '.nightly-', existing });
    return names.map((name) => path.join(fixedOutDir, name));
  };

  let governanceSnapshot;
  let governanceSources;

  const failReport = (exitCode, code, message, extra = {}) => {
    const recordedAt = new Date().toISOString();
    const wallMs = typeof extra.wallMs === 'number' && Number.isFinite(extra.wallMs) && extra.wallMs >= 0
      ? extra.wallMs
      : Date.now() - startedAt;
    const cleanMessage = redactLocalPaths(String(message ?? '夜间重建失败'));
    const errorObj = { code, message: cleanMessage, ...(extra.hint ? { hint: redactLocalPaths(extra.hint) } : {}) };
    const basePipeline = extra.pipeline ?? buildSerialPipelineReport({ strictCompleteness: strictPipeline });
    const maxWallSecVal = extra.budget?.maxWallSec ?? options.maxWallSec ?? DEFAULT_NIGHTLY_MAX_WALL_SEC;
    const budgetObj = extra.budget ?? {
      date: isCalendarDate(date) ? date : recordedAt.slice(0, 10),
      maxWallSec: maxWallSecVal,
      actualWallSec: round(wallMs / 1000, 3),
      actualUtilizationRatio: round(wallMs / (maxWallSecVal * 1000), 6),
      withinBudget: wallMs <= maxWallSecVal * 1000,
      deadlineExceeded: false,
    };
    const boardControllability = extra.boardControllability ?? buildBoardControllabilityPayload({
      ok: false,
      date: isCalendarDate(date) ? date : recordedAt.slice(0, 10),
      recordedAt,
      reportPath: publicReportPath,
      probe: { ok: extra.probeOk ?? false },
      published: extra.published ?? null,
      budget: budgetObj,
      wallMs,
      ...(governanceSnapshot !== undefined ? { governance: governanceSnapshot } : {}),
    });
    const alerts = extra.alerts ?? collectBlockingAlerts({
      pipeline: basePipeline,
      probe: extra.probeOk === true ? { ok: true } : { ok: false, error: errorObj, filmId: extra.filmId ?? null },
      published: extra.published ?? null,
      budget: budgetObj,
      topError: errorObj,
    });
    const report = {
      format: NIGHTLY_REBUILD_FORMAT,
      mode: runMode,
      ok: false,
      pass: false,
      exitCode,
      command: 'tools/nightly/rebuild.mjs',
      date: isCalendarDate(date) ? date : recordedAt.slice(0, 10),
      wallMs,
      frames: [],
      outputs: [],
      pipeline: basePipeline,
      budget: budgetObj,
      alerts,
      ...(governanceSnapshot !== undefined ? { governance: governanceSnapshot } : {}),
      ...(governanceSources !== undefined ? { governanceSources } : {}),
      boardControllability,
      ...extra,
      error: errorObj,
      createdAt: recordedAt,
    };
    delete report.hint;
    delete report.probeOk;
    const redacted = redactObjectLocalPaths(report);
    if (exitCode !== 2) {
      try {
        redacted.outputs = writeOut(redacted);
      } catch (e) {
        if (e?.exitCode === 2) {
          return failReport(2, e.code ?? 'usage.invalid-takeover-record', e.message);
        }
        throw e;
      }
    }
    return redacted;
  };

  let takeoverVerify = null;
  if (options.takeoverRecord !== undefined) {
    takeoverVerify = {
      takeoverRecord: options.takeoverRecord,
      ...(options.takeoverExpectedDigest !== undefined ? { takeoverExpectedDigest: options.takeoverExpectedDigest } : {}),
      ...(options.takeoverExpectedCommit !== undefined ? { takeoverExpectedCommit: options.takeoverExpectedCommit } : {}),
      ...(options.takeoverAllowUntrustedOffline !== undefined ? { takeoverAllowUntrustedOffline: options.takeoverAllowUntrustedOffline } : {}),
    };
  } else if (options.takeoverExpectedDigest !== undefined || options.takeoverExpectedCommit !== undefined || options.takeoverAllowUntrustedOffline) {
    return failReport(2, 'usage.invalid-takeover-record', '--takeover-expected-digest / --takeover-expected-commit / --takeover-allow-untrusted-offline 必须配合 --takeover-record 使用');
  }
  if (takeoverRecordMeta) {
    try {
      assertNoTakeoverRecordCollision(outDir, NIGHTLY_OUT_PROTECTED_NAMES, takeoverRecordMeta);
      assertNoTakeoverRecordCollision(options.boardOutDir, BOARD_OUT_PROTECTED_NAMES, takeoverRecordMeta);
    } catch (e) {
      return failReport(2, e.code ?? 'usage.invalid-takeover-record', e.message);
    }
  }

  // 先校验日期、后端口径、外部阶段结果、预算与治理输入，用法错误直接 exit 2 且绝不覆写已有报告
  let externalStages;
  let backendProfile;
  let prevTiming;
  try {
    if (!isCalendarDate(date)) {
      throw Object.assign(new RangeError(`--date 必须是合法的 YYYY-MM-DD 日历日期，收到 ${String(date)}`), {
        code: 'usage.invalid-date',
        exitCode: 2,
      });
    }
    backendProfile = resolveBackendProfile(options.backend ?? 'auto', options.runtimeEnv ?? { platform: process.platform, arch: process.arch });
    externalStages = normalizeExternalStageResults(options.stageResults);
    if (options.publishedMode !== undefined && !['keyframes', 'full'].includes(options.publishedMode)) {
      throw Object.assign(new RangeError(`--published-mode 只能是 keyframes 或 full，收到 ${String(options.publishedMode)}`), {
        code: 'usage.invalid-published-mode',
        exitCode: 2,
      });
    }
    if (options.maxWallSec !== undefined && options.maxWallSec !== null) {
      if (typeof options.maxWallSec !== 'number' || !Number.isFinite(options.maxWallSec) || options.maxWallSec <= 0) {
        throw Object.assign(new RangeError(`--max-wall-sec 必须是正数，收到 ${String(options.maxWallSec)}`), {
          code: 'usage.invalid-max-wall-sec',
          exitCode: 2,
        });
      }
    }
    assertSafeOutTargets([...outReportNames, 'controllability.jsonl']);
    assertSafeBoardOutTargets(options.boardOutDir, { includeHistory: false });
    const boardMod = options.boardOutDir || governanceRequested
      ? await import(pathToFileURL(path.join(REPO, 'beiming/bench/board.mjs')).href)
      : null;
    const boardHistoryInfo = options.boardOutDir
      ? readBoardHistoryForGovernance(options.boardOutDir, date, boardMod)
      : { rows: [], status: 'unconnected' };
    const boardHistory = boardHistoryInfo.rows;
    assertSafeBoardOutTargets(options.boardOutDir, { includeHistory: true });
    prevTiming = readPreviousNightlyTiming({
      prevReportFile: options.prevReportFile ?? null,
      prevReport: options.prevReport ?? null,
      outDir: options.readPrevFromOutDir === false ? null : outDir,
      repoRoot: REPO,
    });
    governanceSnapshot = resolveNightlyGovernance({
      governance: options.governance,
      governanceInput: options.governanceInput,
      collectGovernance: options.collectGovernance,
      date,
      boardOutDir: options.boardOutDir ?? null,
      boardHistory,
      repoRoot: options.repoRoot ?? REPO,
      readGitCommits: options.readGitCommits,
      boardMod,
      hasLocalPath,
      inspectRawJsonLeaks,
    });
    if (governanceSnapshot !== undefined) {
      const govIn = isPlainObj(options.governanceInput) ? options.governanceInput : null;
      const fromDirectSnapshot = options.governance !== undefined;
      const boardDirHistorySource = boardHistoryInfo.status === 'loaded'
        ? 'board-dir'
        : boardHistoryInfo.status === 'missing-file'
          ? 'board-dir-missing'
          : boardHistoryInfo.status === 'none-as-of-date'
            ? 'board-dir-none-as-of-date'
            : 'board-dir-empty';
      const inputHistorySource = govIn && Object.hasOwn(govIn, 'historyRows')
        ? (!Array.isArray(govIn.historyRows) || govIn.historyRows.length === 0
          ? 'input-empty'
          : (govIn.historyRows.some((row) => typeof row?.asOf === 'string' && row.asOf <= date)
            ? 'input'
            : 'input-none-as-of-date'))
        : null;
      governanceSources = {
        breakingEntries: fromDirectSnapshot
          ? 'snapshot'
          : (govIn && Object.hasOwn(govIn, 'entries') ? 'input' : 'unprovided'),
        boardHistory: fromDirectSnapshot
          ? 'snapshot'
          : (inputHistorySource !== null
            ? inputHistorySource
            : (options.collectGovernance === true && options.boardOutDir
              ? boardDirHistorySource
              : 'unconnected')),
        gitCommits: fromDirectSnapshot
          ? 'snapshot'
          : (govIn && Object.hasOwn(govIn, 'commits')
            ? 'input'
            : (options.collectGovernance === true ? 'git' : 'unprovided')),
      };
    }
  } catch (e) {
    return failReport(e.exitCode ?? 2, e.code ?? 'usage.bad-argument', e.message);
  }

  const {
    runRebuildTest,
    compareFramePair,
    buildControllabilityRow,
    appendControllabilityRow,
  } = await import(pathToFileURL(path.join(REPO, 'beiming/verify/controllability.mjs')).href);
  const { renderingOf, shotInput } = await import(pathToFileURL(path.join(REPO, 'beiming/kernel/eval/input.mjs')).href);

  let prepared;
  try {
    const { rawFilm, rawLock } = loadRawProbeFixtures({ film: options.film, lock: options.lock });
    const requestedFrames = options.frames ?? DEFAULT_FRAMES;
    const maxFrames = Number.isInteger(rawFilm?.output?.frames) && rawFilm.output.frames > 0
      ? rawFilm.output.frames
      : 107;
    if (!Number.isInteger(requestedFrames) || requestedFrames < 1 || requestedFrames > maxFrames) {
      throw Object.assign(
        new RangeError(`frames 必须是 1 到 ${maxFrames} 之间的整数，收到 ${String(requestedFrames)}`),
        { code: 'usage.invalid-frames', exitCode: 2 },
      );
    }
    await validateSourceFilmAndLock(rawFilm, rawLock, { allowPartialLock, renderingOf });
    prepared = prepareLockedProbeFilm({
      film: rawFilm,
      lock: rawLock,
      frames: requestedFrames,
      size: options.size ?? null,
    });
  } catch (e) {
    return failReport(e.exitCode ?? 1, e.code ?? 'usage.bad-argument', e.message);
  }

  let baselinesDoc = null;
  let preSchedule = null;
  if (includePublished) {
    try {
      baselinesDoc = options.baselines ?? loadPublishedBaselines(options.baselinesFile ?? DEFAULT_BASELINES_FILE);
      preSchedule = planNightlyWorkSchedule({
        baselines: baselinesDoc,
        date,
        splitHalf: options.splitHalf ?? 'auto',
        worksFilter: options.works ?? null,
        estimatedWallSec: options.estimatedWallSec ?? null,
        maxWallSec: options.maxWallSec ?? null,
        previousActualWallSec: options.previousActualWallSec ?? prevTiming?.actualWallSec ?? null,
        previousWithinBudget: options.previousWithinBudget ?? prevTiming?.withinBudget ?? null,
        previousReportSource: prevTiming?.source ?? null,
      });
    } catch (e) {
      return failReport(e.exitCode ?? 1, e.code ?? 'nightly.baseline-error', e.message);
    }
  }

  const { film, lock, fixturesDir } = prepared;
  const filmDir = options.filmDir ?? fixturesDir;

  // 统一截止时间与落盘余量（阻断 #4：运行中触达 deadlineMs 立即中止并留足红灯报告写盘时间）
  const maxWallSec = preSchedule?.maxWallSec ?? options.maxWallSec ?? DEFAULT_NIGHTLY_MAX_WALL_SEC;
  const budgetLimitMs = maxWallSec * 1000;
  const flushReserveMs = Math.min(30_000, Math.floor(budgetLimitMs * 0.05));
  const deadlineMs = startedAt + Math.max(1, budgetLimitMs - flushReserveMs);
  const deadlineController = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadlineController.abort(makeDeadlineError('预算定时器'));
  }, Math.max(1, deadlineMs - Date.now()));
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

  const executedStages = new Map();

  try {
    // 浏览器可用性预检（缺无头浏览器必须 exit 3，绝不跳过当绿灯）
    let hasBrowser = options.browserOk;
    if (!options.renderLocked) {
      if (hasBrowser === undefined && !options.startSource && !process.env.BEIMING_CHROME) {
        const browserMod = await import(pathToFileURL(path.join(REPO, 'tests/ci/browser.mjs')).href);
        hasBrowser = Boolean(browserMod.browserOk);
      }
      if (hasBrowser === false) {
        executedStages.set('final-render', {
          id: 'final-render',
          status: 'error',
          ok: false,
          wallMs: 0,
          summary: '无头浏览器不可用，无法执行终渲阶段',
          error: { code: 'env.browser-missing', message: '无头浏览器不可用（playwright chromium-headless-shell 未安装）' },
        });
        return failReport(
          3,
          'env.browser-missing',
          '无头浏览器不可用（playwright chromium-headless-shell 未安装），夜间重建不能跳过当绿灯',
          {
            filmId: film.id ?? null,
            tier,
            pipeline: buildSerialPipelineReport({ externalStages, executedStages, strictCompleteness: strictPipeline }),
            hint: '运行 ./node_modules/.bin/playwright-core install chromium-headless-shell 安装无头浏览器',
          },
        );
      }
    }

    // 串行阶段 1 & 2（启用 --run-pipeline 时，未由上游 stageResults 提供的阶段由本进程串行真实执行）
    let deadlineHitInEarlyStage = false;
    if (options.runPipeline) {
      if (!externalStages.has('integration-tests')) {
        const intStage = await runSerialCommandStage('integration-tests', {
          stageRunners: options.stageRunners,
          repoRoot: REPO,
          deadlineMs,
          signal: deadlineController.signal,
        });
        executedStages.set('integration-tests', intStage);
        if (intStage.isDeadlineError) deadlineHitInEarlyStage = true;
      }

      if (!deadlineHitInEarlyStage && !externalStages.has('mini-exam')) {
        const examStage = await runSerialCommandStage('mini-exam', {
          stageRunners: options.stageRunners,
          repoRoot: REPO,
          deadlineMs,
          signal: deadlineController.signal,
        });
        executedStages.set('mini-exam', examStage);
        if (examStage.isDeadlineError) deadlineHitInEarlyStage = true;
      }
    }

    // 串行阶段 3：加锁探针终渲（两次独立渲染逐帧逐位哈希校验，贯通 AbortSignal/deadlineMs）
    const probeStartedAt = Date.now();
    let startSourceFn = options.startSource;
    if (!startSourceFn) {
      const hostMod = await import(pathToFileURL(path.join(REPO, 'beiming/host/page/host.mjs')).href);
      startSourceFn = hostMod.startSource;
    }

    const capturedRuns = new Map();
    let browserLaunchError = null;
    let probeDeadlineError = null;

    const defaultRenderLocked = async (filmCopy, lockCopy, info) => {
      if (isPastDeadline(deadlineMs, deadlineController.signal)) {
        probeDeadlineError = makeDeadlineError('探针样片启动前');
        throw probeDeadlineError;
      }
      let source;
      try {
        const startPromise = Promise.resolve().then(() => startSourceFn({ signal: deadlineController.signal, deadlineMs }));
        source = await raceWithDeadline(startPromise, {
          deadlineMs,
          signal: deadlineController.signal,
          where: `启动页面宿主（第 ${info.run} 遍）`,
          onAbort: () => {
            startPromise.then((s) => s?.stop?.()).catch(() => {});
          },
        });
      } catch (e) {
        if (e?.isDeadlineError || deadlineController.signal.aborted) {
          probeDeadlineError = e;
        } else {
          browserLaunchError = e;
        }
        throw e;
      }
      try {
        if (typeof options.perturb === 'function') {
          options.perturb(filmCopy, info);
        }
        return await renderFilmOnPageHost({
          source,
          film: filmCopy,
          lock: lockCopy,
          filmDir,
          shotInput,
          deadlineMs,
          signal: deadlineController.signal,
        });
      } catch (e) {
        if (e?.isDeadlineError || deadlineController.signal.aborted) probeDeadlineError = e;
        throw e;
      } finally {
        await Promise.resolve(source.stop?.()).catch(() => {});
      }
    };

    const baseRenderLocked = options.renderLocked ?? defaultRenderLocked;
    const wrappedRenderLocked = async (filmCopy, lockCopy, info) => {
      if (isPastDeadline(deadlineMs, deadlineController.signal)) {
        probeDeadlineError = makeDeadlineError(`探针样片第 ${info.run} 遍`);
        throw probeDeadlineError;
      }
      const p = Promise.resolve().then(() => baseRenderLocked(filmCopy, lockCopy, info));
      const out = await (options.renderLocked
        ? raceWithDeadline(p, { deadlineMs, signal: deadlineController.signal, where: `探针样片第 ${info.run} 遍渲染` })
        : p
      ).catch((e) => {
        if (e?.isDeadlineError || deadlineController.signal.aborted) probeDeadlineError = e;
        throw e;
      });
      const list = Array.isArray(out) ? out : Array.isArray(out?.frames) ? out.frames : null;
      if (list) {
        capturedRuns.set(info.run, list.map(cloneFrame));
      }
      return out;
    };

    let rebuildReport = null;
    if (!deadlineHitInEarlyStage) {
      try {
        rebuildReport = await runRebuildTest({
          film,
          lock,
          tier,
          allowPartialLock,
          renderLocked: wrappedRenderLocked,
        });
      } catch (e) {
        const isDeadlineErr = Boolean(probeDeadlineError || e?.isDeadlineError || deadlineController.signal.aborted);
        const isBrowserErr = !isDeadlineErr && browserLaunchError !== null;
        const exitCode = isBrowserErr ? 3 : 1;
        const errCode = isDeadlineErr
          ? 'nightly.budget-deadline-exceeded'
          : isBrowserErr
            ? 'env.browser-launch-failed'
            : (e.code ?? 'rebuild.execution-error');
        const errMsg = isDeadlineErr
          ? (probeDeadlineError?.message ?? e.message)
          : isBrowserErr
            ? `无头浏览器或 three 页面宿主启动失败：${e.message}`
            : e.message;
        // 建议 #2：保留已完成阶段的真实状态，仅将实际出错阶段标红
        executedStages.set('final-render', {
          id: 'final-render',
          status: isBrowserErr ? 'error' : 'fail',
          ok: false,
          wallMs: Date.now() - probeStartedAt,
          summary: redactLocalPaths(errMsg),
          error: { code: errCode, message: redactLocalPaths(errMsg) },
        });
        const wallMs = Date.now() - startedAt;
        const failBudget = {
          ...(preSchedule ?? {
            date,
            dayParity: null,
            policyMode: 'alternate-half-nightly',
            maxWallSec,
            triggerAboveSec: maxWallSec,
            estimatedFullWallSec: 0,
            estimatedSelectedWallSec: 0,
            estimatedUtilizationRatio: 0,
            splitHalfActive: false,
            splitHalfReason: 'probe-only',
            allWorks: [],
            selectedWorks: [],
            nextDayWorks: [],
            coverageRatio: 0,
          }),
          actualWallSec: round(wallMs / 1000, 3),
          actualUtilizationRatio: round(wallMs / (maxWallSec * 1000), 6),
          withinBudget: !isDeadlineErr && wallMs <= maxWallSec * 1000,
          deadlineExceeded: isDeadlineErr,
        };
        return failReport(exitCode, errCode, errMsg, {
          filmId: film?.id ?? null,
          tier,
          wallMs,
          budget: failBudget,
          pipeline: buildSerialPipelineReport({ externalStages, executedStages, strictCompleteness: strictPipeline }),
        });
      }
    } else {
      const wallMs = Date.now() - startedAt;
      const failBudget = {
        ...(preSchedule ?? { date, maxWallSec }),
        actualWallSec: round(wallMs / 1000, 3),
        actualUtilizationRatio: round(wallMs / (maxWallSec * 1000), 6),
        withinBudget: false,
        deadlineExceeded: true,
      };
      return failReport(1, 'nightly.budget-deadline-exceeded', '夜间串行阶段触达预算截止时间，已中止后续渲染并落盘红灯报告', {
        filmId: film?.id ?? null,
        tier,
        wallMs,
        budget: failBudget,
        pipeline: buildSerialPipelineReport({ externalStages, executedStages, strictCompleteness: strictPipeline }),
      });
    }
    const probeWallMs = Date.now() - probeStartedAt;

    const run1Frames = capturedRuns.get(1) ?? [];
    const run2Frames = capturedRuns.get(2) ?? [];
    const frameSummaries = [];
    for (let f = 0; f < rebuildReport.totalFrames; f++) {
      const a = run1Frames[f];
      const b = run2Frames[f];
      if (a && b) {
        const cmp = compareFramePair(a, b);
        frameSummaries.push({
          frame: f,
          shot: a.shot ?? b.shot ?? null,
          width: a.width,
          height: a.height,
          identical: cmp.identical,
          sha256Run1: `sha256:${cmp.sha256A}`,
          sha256Run2: `sha256:${cmp.sha256B}`,
          psnrDb: Number.isFinite(cmp.psnrDb) ? cmp.psnrDb : null,
          maxAbsDiff: cmp.maxAbsDiff,
          gt5Pixels: cmp.gt5Pixels,
          fracGt5: cmp.fracGt5,
        });
      }
    }

    executedStages.set('final-render', {
      id: 'final-render',
      status: rebuildReport.pass ? 'pass' : 'fail',
      ok: Boolean(rebuildReport.pass),
      wallMs: probeWallMs,
      summary: rebuildReport.pass
        ? `探针样片 ${rebuildReport.filmId} 两次独立终渲 ${rebuildReport.identicalFrames}/${rebuildReport.totalFrames} 帧逐位一致`
        : `探针样片 ${rebuildReport.filmId} 终渲失配（reason=${rebuildReport.reason}）`,
      error: rebuildReport.pass
        ? null
        : {
            code: `rebuild.${rebuildReport.reason}`,
            message: `加锁重建未通过（reason=${rebuildReport.reason}，一致帧 ${rebuildReport.identicalFrames}/${rebuildReport.totalFrames}）`,
          },
    });

    // 串行阶段 4：已发布作品基线/容差重建与 2 小时轮跑预算治理（贯通真实 deadlineMs）
    let publishedResult = null;
    if (includePublished) {
      publishedResult = await runPublishedWorksRebuild({
        baselines: baselinesDoc,
        baselinesFile: options.baselinesFile ?? DEFAULT_BASELINES_FILE,
        repoRoot: REPO,
        date,
        splitHalf: options.splitHalf ?? 'auto',
        worksFilter: options.works ?? null,
        estimatedWallSec: options.estimatedWallSec ?? null,
        maxWallSec: options.maxWallSec ?? null,
        previousActualWallSec: options.previousActualWallSec ?? prevTiming?.actualWallSec ?? null,
        previousWithinBudget: options.previousWithinBudget ?? prevTiming?.withinBudget ?? null,
        previousReportSource: prevTiming?.source ?? null,
        deadlineMs,
        signal: deadlineController.signal,
        backend: backendProfile,
        mode: options.publishedMode ?? 'keyframes',
        tier: 'final',
        verify2x: options.published2x ?? null,
        verifyEnv: options.verifyPublishedEnv ?? true,
        referenceDir: options.referenceDir ?? null,
        referenceFrames: options.referenceFrames ?? null,
        driver: options.publishedDriver ?? null,
        renderWork: options.renderPublishedWork ?? null,
        runtimeEnv: options.runtimeEnv ?? { platform: process.platform, arch: process.arch },
      });

      if (publishedResult.browserError) {
        // 建议 #2：保留已完成阶段（如 final-render=pass），仅将 published-rebuild 标红
        executedStages.set('published-rebuild', {
          id: 'published-rebuild',
          status: 'error',
          ok: false,
          wallMs: publishedResult.wallMs,
          summary: redactLocalPaths(publishedResult.browserError.message),
          error: {
            code: publishedResult.browserError.code ?? 'env.browser-launch-failed',
            message: redactLocalPaths(publishedResult.browserError.message),
          },
        });
        return failReport(
          3,
          publishedResult.browserError.code ?? 'env.browser-launch-failed',
          publishedResult.browserError.message,
          {
            filmId: film.id ?? null,
            tier,
            probeOk: rebuildReport.pass,
            published: publishedResult,
            pipeline: buildSerialPipelineReport({ externalStages, executedStages, strictCompleteness: strictPipeline }),
          },
        );
      }

      executedStages.set('published-rebuild', {
        id: 'published-rebuild',
        status: publishedResult.ok ? 'pass' : 'fail',
        ok: publishedResult.ok,
        wallMs: publishedResult.wallMs,
        summary: publishedResult.ok
          ? `${publishedResult.counts.passedTotal}/${publishedResult.counts.selectedTotal} 部已发布作品通过（全量 ${publishedResult.counts.registeredTotal} 部，${publishedResult.schedule.splitHalfActive ? `轮跑一半，次日待跑：${publishedResult.schedule.nextDayWorks.join('、') || '无'}` : '全量覆盖'}，哈希 ${publishedResult.hashStatus} / 容差 ${publishedResult.toleranceStatus}）`
          : redactLocalPaths(publishedResult.error?.message ?? '已发布作品重建未通过'),
        error: publishedResult.error
          ? { code: publishedResult.error.code, message: redactLocalPaths(publishedResult.error.message) }
          : null,
      });
    }

    const totalWallMs = Date.now() - startedAt;
    const deadlineExceeded = Boolean(publishedResult?.deadlineExceeded || deadlineController.signal.aborted);
    const totalActualWallSec = round(totalWallMs / 1000, 3);
    const totalUtilizationRatio = round(totalWallMs / (maxWallSec * 1000), 6);
    const withinBudget = !deadlineExceeded && totalWallMs <= maxWallSec * 1000;
    const budget = publishedResult
      ? {
          ...publishedResult.schedule,
          actualWallSec: totalActualWallSec,
          actualUtilizationRatio: totalUtilizationRatio,
          withinBudget,
          deadlineExceeded,
        }
      : {
          date,
          dayParity: null,
          policyMode: 'alternate-half-nightly',
          maxWallSec,
          triggerAboveSec: maxWallSec,
          estimatedFullWallSec: 0,
          estimatedSelectedWallSec: 0,
          estimatedUtilizationRatio: 0,
          previousActualWallSec: prevTiming?.actualWallSec ?? null,
          previousReportSource: prevTiming?.source ?? null,
          actualWallSec: totalActualWallSec,
          actualUtilizationRatio: totalUtilizationRatio,
          withinBudget,
          deadlineExceeded,
          splitHalfActive: false,
          splitHalfReason: 'probe-only',
          allWorks: [],
          selectedWorks: [],
          nextDayWorks: [],
          coverageRatio: 0,
          recommendSplitHalfNextNight: !withinBudget,
        };

    const recordedAt = new Date().toISOString();
    const controllabilityRow = buildControllabilityRow({
      filmId: film.id,
      recordedAt,
      film,
      rebuild: rebuildReport,
      legacyNightlyPass: publishedResult ? publishedResult.ok : null,
    });

    // 串行阶段 5：实验室状态汇总
    const labStartedAt = Date.now();
    const labIssues = [];
    if (deadlineExceeded) {
      labIssues.push(`运行触达夜间预算截止时间并提前中止（已耗时 ${totalActualWallSec}s / 上限 ${maxWallSec}s）`);
    } else if (!withinBudget) {
      labIssues.push(`总墙钟耗时 ${totalActualWallSec}s 超出夜间预算上限 ${maxWallSec}s`);
    }
    const labStatus = {
      ok: labIssues.length === 0,
      platform: (options.runtimeEnv ?? process).platform,
      arch: (options.runtimeEnv ?? process).arch,
      nodeVersion: process.version,
      backendProfile,
      browserReady: hasBrowser !== false,
      withinBudget,
      deadlineExceeded,
      wallSec: totalActualWallSec,
      budgetMaxWallSec: maxWallSec,
      budgetUtilizationRatio: totalUtilizationRatio,
      issues: labIssues,
    };
    executedStages.set('lab-status', {
      id: 'lab-status',
      status: labStatus.ok ? 'pass' : 'fail',
      ok: labStatus.ok,
      wallMs: Date.now() - labStartedAt,
      summary: labStatus.ok
        ? `${labStatus.platform}/${labStatus.arch} ${backendProfile}，预算占比 ${(totalUtilizationRatio * 100).toFixed(2)}%（预算内）`
        : labIssues.join('；'),
      error: labStatus.ok ? null : { code: 'nightly.lab-status-unhealthy', message: labIssues.join('；') },
    });

    const pipeline = buildSerialPipelineReport({
      externalStages,
      executedStages,
      strictCompleteness: strictPipeline,
    });
    const pass = Boolean(
      rebuildReport.pass
      && controllabilityRow.overallPass
      && (publishedResult ? publishedResult.ok : true)
      && pipeline.ok
      && withinBudget,
    );
    const exitCode = pass ? 0 : 1;

    const boardControllability = buildBoardControllabilityPayload({
      ok: pass,
      date,
      recordedAt,
      reportPath: publicReportPath,
      probe: { ok: rebuildReport.pass },
      published: publishedResult,
      budget,
      wallMs: totalWallMs,
      ...(governanceSnapshot !== undefined ? { governance: governanceSnapshot } : {}),
    });

    let preparedOutDir = null;
    if (outDir && takeoverRecordMeta) {
      try {
        preparedOutDir = prepareFixedOutDir();
      } catch (e) {
        if (e?.exitCode === 2) {
          return failReport(2, e.code ?? 'usage.invalid-takeover-record', e.message);
        }
        throw e;
      }
    }

    let boardPublish = null;
    let finalPass = pass;
    let boardPublishError = null;
    if (options.boardOutDir) {
      try {
        boardPublish = await publishNightlyToBoardDir(path.resolve(options.boardOutDir), {
          date,
          boardControllability,
          takeoverVerify,
          takeoverRecordMeta,
          outDir: preparedOutDir ?? outDir,
        });
      } catch (e) {
        if (e?.exitCode === 2) {
          return failReport(2, e.code ?? 'usage.invalid-board-out', redactLocalPaths(`写入看板目录失败：${e.message}`));
        }
        finalPass = false;
        boardPublishError = {
          code: e.code ?? 'nightly.board-publish-failed',
          message: redactLocalPaths(`写入看板目录失败：${e.message}`),
        };
      }
    }

    // 阻断 #5：等含看板发布在内的全部阶段落定后，由同一份最终顶层结论生成嵌入与独立双份摘要，绝不出现顶层红而摘要绿
    const finalBoardControllability = finalPass === pass
      ? boardControllability
      : buildBoardControllabilityPayload({
          ok: false,
          date,
          recordedAt,
          reportPath: publicReportPath,
          probe: { ok: rebuildReport.pass },
          published: publishedResult,
          budget,
          wallMs: totalWallMs,
          ...(governanceSnapshot !== undefined ? { governance: governanceSnapshot } : {}),
        });
    if (boardPublishError) {
      return failReport(
        1,
        boardPublishError.code,
        boardPublishError.message,
        {
          filmId: film.id ?? null,
          tier,
          wallMs: totalWallMs,
          probeOk: rebuildReport.pass,
          published: publishedResult,
          pipeline,
          budget,
          boardControllability: finalBoardControllability,
        },
      );
    }

    const probeFailureMsg = !rebuildReport.pass
      ? `加锁重建未通过（reason=${rebuildReport.reason}，一致帧 ${rebuildReport.identicalFrames}/${rebuildReport.totalFrames}，失配帧 [${rebuildReport.failedFrames.join(', ')}]，失配交付件 [${rebuildReport.mismatchedDeliverables.join(', ')}]）`
      : null;
    const primaryError = pass
      ? null
      : !rebuildReport.pass
        ? { code: `rebuild.${rebuildReport.reason}`, message: probeFailureMsg }
        : publishedResult && !publishedResult.ok
          ? { code: publishedResult.error.code, message: redactLocalPaths(publishedResult.error.message) }
          : !pipeline.ok
            ? {
                code: 'pipeline.blocking-failed',
                message: `串行流水线阻断阶段红灯：${pipeline.blockingFailedIds.join('、')}`,
              }
            : !withinBudget
              ? {
                  code: deadlineExceeded ? 'nightly.budget-deadline-exceeded' : 'nightly.budget-exceeded',
                  message: `夜间总耗时 ${totalActualWallSec} 秒超过上限 ${maxWallSec} 秒`,
                }
              : { code: 'nightly.failed', message: '夜间重建未通过' };

    const alerts = collectBlockingAlerts({
      pipeline,
      probe: rebuildReport.pass ? { ok: true } : { ok: false, filmId: rebuildReport.filmId, error: primaryError },
      published: publishedResult,
      budget,
    });

    const report = {
      format: NIGHTLY_REBUILD_FORMAT,
      mode: runMode,
      ok: pass,
      pass,
      exitCode,
      command: 'tools/nightly/rebuild.mjs',
      date,
      filmId: rebuildReport.filmId,
      tier: rebuildReport.tier,
      lockCheck: rebuildReport.lockCheck,
      totalFrames: rebuildReport.totalFrames,
      identicalFrames: rebuildReport.identicalFrames,
      failedFrames: [...rebuildReport.failedFrames],
      mismatchedDeliverables: [...rebuildReport.mismatchedDeliverables],
      wallMs: totalWallMs,
      frames: frameSummaries,
      rebuild: rebuildReport,
      published: publishedResult,
      budget,
      pipeline,
      labStatus,
      alerts,
      ...(governanceSnapshot !== undefined ? { governance: governanceSnapshot } : {}),
      ...(governanceSources !== undefined ? { governanceSources } : {}),
      controllabilityRow,
      boardControllability: finalBoardControllability,
      ...(boardPublish ? { boardPublish } : {}),
      outputs: [],
      error: primaryError,
      createdAt: recordedAt,
    };

    const redactedReport = redactObjectLocalPaths(report);
    let outputs;
    try {
      outputs = writeOut(redactedReport);
      if (outDir) {
        const fixedOutDir = prepareFixedOutDir();
        assertSafeOutTargets(['controllability.jsonl'], fixedOutDir);
        assertNoTakeoverRecordCollision(fixedOutDir, ['controllability.jsonl', 'controllability.jsonl.lock'], takeoverRecordMeta);
        const jsonlFile = path.join(fixedOutDir, 'controllability.jsonl');
        await appendControllabilityRow(jsonlFile, controllabilityRow);
        outputs.push(jsonlFile);
      }
    } catch (e) {
      if (e?.exitCode === 2) {
        return failReport(2, e.code ?? 'usage.invalid-takeover-record', e.message);
      }
      throw e;
    }
    redactedReport.outputs = outputs;
    return redactedReport;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function normPath(p) {
  let r;
  try { r = (fs.realpathSync.native ?? fs.realpathSync)(p); } catch { r = path.resolve(p); }
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function parseRebuildArgs(argv) {
  const opts = {
    outDir: path.join(REPO, 'out/nightly-rebuild'),
    frames: DEFAULT_FRAMES,
    date: null,
    splitHalf: 'auto',
    maxWallSec: null,
    prevReportFile: null,
    published: false,
    publishedMode: 'keyframes',
    publishedModeExplicit: false,
    published2x: null,
    backend: 'auto',
    works: null,
    baselinesFile: DEFAULT_BASELINES_FILE,
    referenceDir: null,
    probeOnly: false,
    stageResultsFile: null,
    runPipeline: false,
    collectGovernance: false,
    governanceInputFile: null,
    boardOutDir: null,
    takeoverRecordFile: null,
    takeoverExpectedDigest: null,
    takeoverExpectedCommit: null,
    takeoverAllowUntrustedOffline: false,
    json: false,
    help: false,
  };
  let splitFlagSeen = false;
  let governanceInputSeen = false;
  const positionals = scanArgv(argv, {
    isOption: (arg) => arg.startsWith('-'),
    delimiterAsValue: false,
    apply({ arg, flag, inline, value }) {
      const noInline = () => {
        if (inline !== undefined) throw Object.assign(new Error(`未知参数：${arg}`), { exitCode: 2, code: 'usage.unknown-option' });
      };
      // 建议 #1：保留原始路径字符串（含首尾空格），仅用 trim() 判空
      const requireRawPath = (code, msg) => {
        const val = value(() => Object.assign(new Error(msg), { exitCode: 2, code }));
        if (!val || !val.trim() || val.startsWith('-')) {
          throw Object.assign(new Error(msg), { exitCode: 2, code });
        }
        return val;
      };
      const requireStr = (code, msg) => {
        const val = value(() => Object.assign(new Error(msg), { exitCode: 2, code }));
        if (!val || !val.trim() || val.startsWith('-')) {
          throw Object.assign(new Error(msg), { exitCode: 2, code });
        }
        return val.trim();
      };
      if (flag === '--help' || flag === '-h') { noInline(); opts.help = true; return; }
      if (flag === '--json') { noInline(); opts.json = true; return; }
      if (flag === '--probe-only') { noInline(); opts.probeOnly = true; return; }
      if (flag === '--published') { noInline(); opts.published = true; return; }
      if (flag === '--published-2x') { noInline(); opts.published2x = true; return; }
      if (flag === '--run-pipeline') { noInline(); opts.runPipeline = true; return; }
      if (flag === '--governance') { noInline(); opts.collectGovernance = true; return; }
      if (flag === '--split-half') {
        noInline();
        if (splitFlagSeen && opts.splitHalf === false) {
          throw Object.assign(new Error('--split-half 与 --no-split-half 不能同时指定'), { exitCode: 2, code: 'usage.conflicting-split-half' });
        }
        splitFlagSeen = true;
        opts.splitHalf = true;
        return;
      }
      if (flag === '--no-split-half') {
        noInline();
        if (splitFlagSeen && opts.splitHalf === true) {
          throw Object.assign(new Error('--split-half 与 --no-split-half 不能同时指定'), { exitCode: 2, code: 'usage.conflicting-split-half' });
        }
        splitFlagSeen = true;
        opts.splitHalf = false;
        return;
      }
      if (flag === '--out') {
        const val = requireRawPath('usage.missing-out', '--out 需要指定目录路径');
        const resolvedOut = path.resolve(val);
        if (normPath(resolvedOut) === normPath(REPO)) {
          throw Object.assign(new Error('--out 不能指向仓库根目录'), { exitCode: 2, code: 'usage.invalid-out' });
        }
        opts.outDir = resolvedOut;
        return;
      }
      if (flag === '--board-out') {
        const val = requireRawPath('usage.missing-board-out', '--board-out 需要指定目录路径');
        const resolvedBoard = path.resolve(val);
        if (normPath(resolvedBoard) === normPath(REPO)) {
          throw Object.assign(new Error('--board-out 不能指向仓库根目录'), { exitCode: 2, code: 'usage.invalid-board-out' });
        }
        opts.boardOutDir = resolvedBoard;
        return;
      }
      if (flag === '--frames') {
        const val = value(() => Object.assign(new Error('--frames 需要指定正整数'), { exitCode: 2, code: 'usage.invalid-frames' }));
        const parsedFrames = val && /^\d+$/.test(val) ? Number.parseInt(val, 10) : NaN;
        if (!Number.isSafeInteger(parsedFrames) || parsedFrames < 1) {
          throw Object.assign(new Error('--frames 需要指定正整数'), { exitCode: 2, code: 'usage.invalid-frames' });
        }
        opts.frames = parsedFrames;
        return;
      }
      if (flag === '--date') {
        const val = requireStr('usage.invalid-date', '--date 需要指定 YYYY-MM-DD 格式日期');
        if (!isCalendarDate(val)) {
          throw Object.assign(new Error(`--date 必须是合法的 YYYY-MM-DD 日历日期，收到 ${val}`), { exitCode: 2, code: 'usage.invalid-date' });
        }
        opts.date = val;
        return;
      }
      if (flag === '--max-wall-sec') {
        const val = requireStr('usage.invalid-max-wall-sec', '--max-wall-sec 需要指定正数秒');
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) {
          throw Object.assign(new Error(`--max-wall-sec 必须是正数，收到 ${val}`), { exitCode: 2, code: 'usage.invalid-max-wall-sec' });
        }
        opts.maxWallSec = num;
        return;
      }
      if (flag === '--prev-report') {
        opts.prevReportFile = path.resolve(requireRawPath('usage.missing-prev-report', '--prev-report 需要指定历史报告路径'));
        return;
      }
      if (flag === '--published-mode') {
        const val = requireStr('usage.invalid-published-mode', '--published-mode 只能是 keyframes 或 full');
        if (!['keyframes', 'full'].includes(val)) {
          throw Object.assign(new Error(`--published-mode 只能是 keyframes 或 full，收到 ${val}`), { exitCode: 2, code: 'usage.invalid-published-mode' });
        }
        opts.publishedMode = val;
        opts.publishedModeExplicit = true;
        return;
      }
      if (flag === '--backend') {
        const val = requireStr('usage.invalid-backend', '--backend 只能是 auto、mac-metal 或 linux-vulkan-5090');
        if (!['auto', 'mac-metal', 'linux-vulkan-5090'].includes(val)) {
          throw Object.assign(new Error(`--backend 只能是 auto、mac-metal 或 linux-vulkan-5090，收到 ${val}`), { exitCode: 2, code: 'usage.invalid-backend' });
        }
        opts.backend = val;
        return;
      }
      if (flag === '--works') {
        const val = requireStr('usage.invalid-works', '--works 需要指定逗号分隔的作品名');
        const items = val.split(',').map((s) => s.trim()).filter(Boolean);
        if (items.length === 0) {
          throw Object.assign(new Error('--works 不能为空'), { exitCode: 2, code: 'usage.invalid-works' });
        }
        opts.works = items;
        return;
      }
      if (flag === '--baselines') {
        opts.baselinesFile = path.resolve(requireRawPath('usage.missing-baselines', '--baselines 需要指定文件路径'));
        return;
      }
      if (flag === '--reference-dir') {
        opts.referenceDir = path.resolve(requireRawPath('usage.missing-reference-dir', '--reference-dir 需要指定目录路径'));
        return;
      }
      if (flag === '--stage-results') {
        opts.stageResultsFile = path.resolve(requireRawPath('usage.missing-stage-results', '--stage-results 需要指定 JSON 文件路径'));
        return;
      }
      if (flag === '--takeover-record') {
        if (opts.takeoverRecordFile !== null) {
          throw Object.assign(new Error('--takeover-record 不能重复指定'), { exitCode: 2, code: 'usage.duplicate-takeover-record' });
        }
        opts.takeoverRecordFile = path.resolve(requireRawPath('usage.missing-takeover-record', '--takeover-record 需要指定接管记录 JSON 路径'));
        return;
      }
      if (flag === '--takeover-expected-digest') {
        if (opts.takeoverExpectedDigest !== null) {
          throw Object.assign(new Error('--takeover-expected-digest 不能重复指定'), { exitCode: 2, code: 'usage.duplicate-takeover-digest' });
        }
        opts.takeoverExpectedDigest = requireStr('usage.missing-takeover-digest', '--takeover-expected-digest 需要指定 sha256 摘要');
        return;
      }
      if (flag === '--takeover-expected-commit') {
        if (opts.takeoverExpectedCommit !== null) {
          throw Object.assign(new Error('--takeover-expected-commit 不能重复指定'), { exitCode: 2, code: 'usage.duplicate-takeover-commit' });
        }
        opts.takeoverExpectedCommit = requireStr('usage.missing-takeover-commit', '--takeover-expected-commit 需要指定提交号');
        return;
      }
      if (flag === '--takeover-allow-untrusted-offline') {
        noInline();
        opts.takeoverAllowUntrustedOffline = true;
        return;
      }
      if (flag === '--governance-input') {
        if (governanceInputSeen) {
          throw Object.assign(new Error('--governance-input 不能重复指定'), {
            exitCode: 2,
            code: 'usage.duplicate-governance-input',
          });
        }
        governanceInputSeen = true;
        opts.governanceInputFile = path.resolve(requireRawPath('usage.missing-governance-input', '--governance-input 需要指定 JSON 文件路径'));
        return;
      }
      throw Object.assign(new Error(`未知参数：${arg}`), { exitCode: 2, code: 'usage.unknown-option' });
    },
  });
  if (argv.includes('--')) {
    throw Object.assign(new Error('未知参数：--'), { exitCode: 2, code: 'usage.unknown-option' });
  }
  if (positionals.length) {
    throw Object.assign(new Error(`未知参数：${positionals[0]}`), { exitCode: 2, code: 'usage.unknown-option' });
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const wantJson = argv.includes('--json');
  let opts;
  try {
    opts = parseRebuildArgs(argv);
  } catch (e) {
    const code = e.exitCode ?? 2;
    if (wantJson) {
      const errObj = commandEnvelope({
        command: 'tools/nightly/rebuild.mjs',
        exitCode: code,
        error: { code: e.code ?? 'usage.bad-args', message: redactLocalPaths(e.message), hint: '运行 node tools/nightly/rebuild.mjs --help 查看用法' },
        format: NIGHTLY_REBUILD_FORMAT,
        pass: false,
      });
      process.stdout.write(`${JSON.stringify(errObj, null, 2)}\n`);
    }
    process.stderr.write(`${redactLocalPaths(e.message)}\n`);
    return code;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  let stageResults = null;
  if (opts.stageResultsFile) {
    try {
      const raw = fs.readFileSync(opts.stageResultsFile, 'utf8');
      stageResults = parseStageResultsJson(raw);
    } catch (e) {
      const msg = e.code?.startsWith('usage.')
        ? e.message
        : `无法读取或解析 --stage-results 文件（${e.code ?? e.name}）`;
      if (wantJson) {
        const errObj = commandEnvelope({
          command: 'tools/nightly/rebuild.mjs',
          exitCode: 2,
          error: { code: e.code ?? 'usage.invalid-stage-results', message: redactLocalPaths(msg), hint: '检查 --stage-results 指向的 JSON 文件' },
          format: NIGHTLY_REBUILD_FORMAT,
          pass: false,
        });
        process.stdout.write(`${JSON.stringify(errObj, null, 2)}\n`);
      }
      process.stderr.write(`${redactLocalPaths(msg)}\n`);
      return 2;
    }
  }

  let governanceInput;
  if (opts.governanceInputFile) {
    try {
      const st = fs.lstatSync(opts.governanceInputFile);
      if (!st.isFile()) {
        throw Object.assign(new Error('--governance-input 必须指向普通 JSON 文件（禁止符号链接）'), {
          code: 'usage.invalid-governance-input',
          exitCode: 2,
        });
      }
      const raw = fs.readFileSync(opts.governanceInputFile, 'utf8');
      governanceInput = parseGovernanceInputJson(raw);
    } catch (e) {
      const msg = e.code?.startsWith('usage.')
        ? e.message
        : `无法读取或解析 --governance-input 文件（${e.code ?? e.name}）`;
      if (wantJson) {
        const errObj = commandEnvelope({
          command: 'tools/nightly/rebuild.mjs',
          exitCode: 2,
          error: { code: e.code ?? 'usage.invalid-governance-input', message: redactLocalPaths(msg), hint: '检查 --governance-input 指向的 JSON 文件' },
          format: NIGHTLY_REBUILD_FORMAT,
          pass: false,
        });
        process.stdout.write(`${JSON.stringify(errObj, null, 2)}\n`);
      }
      process.stderr.write(`${redactLocalPaths(msg)}\n`);
      return 2;
    }
  }

  let takeoverRecord;
  let takeoverRecordMeta = null;
  if (opts.takeoverRecordFile !== null) {
    try {
      const boardMod = await import(pathToFileURL(path.join(REPO, 'beiming/bench/board.mjs')).href);
      const { inspectRawJsonLeaks } = await import(pathToFileURL(path.join(REPO, 'beiming/bench/publish.mjs')).href);
      const loaded = boardMod.readTakeoverRecordFile(opts.takeoverRecordFile);
      const { overflow, leaks } = inspectRawJsonLeaks(loaded.raw);
      if (overflow) throw Object.assign(new Error('接管记录含有超长词元，无法完成泄露扫描'), { code: 'usage.invalid-takeover-record', exitCode: 2 });
      const nonHashLeaks = leaks.filter((l) => l.code !== 'bare-sha256');
      if (nonHashLeaks.length) {
        throw Object.assign(new Error(`接管记录含有私有内容（${nonHashLeaks.slice(0, 4).map((l) => l.code).join('、')}）`), {
          code: 'usage.invalid-takeover-record',
          exitCode: 2,
        });
      }
      takeoverRecord = loaded.data;
      takeoverRecordMeta = { realPath: loaded.realPath, dev: loaded.dev, ino: loaded.ino };
    } catch (e) {
      const msg = e?.message ? redactLocalPaths(e.message) : '无法读取或校验 --takeover-record 文件';
      if (wantJson) {
        const errObj = commandEnvelope({
          command: 'tools/nightly/rebuild.mjs',
          exitCode: 2,
          error: { code: e?.code ?? 'usage.invalid-takeover-record', message: msg, hint: '检查 --takeover-record 与双钉值参数' },
          format: NIGHTLY_REBUILD_FORMAT,
          pass: false,
        });
        process.stdout.write(`${JSON.stringify(errObj, null, 2)}\n`);
      }
      process.stderr.write(`${msg}\n`);
      return 2;
    }
  } else if (opts.takeoverExpectedDigest !== null || opts.takeoverExpectedCommit !== null || opts.takeoverAllowUntrustedOffline) {
    const msg = '--takeover-expected-digest / --takeover-expected-commit / --takeover-allow-untrusted-offline 必须配合 --takeover-record 使用';
    if (wantJson) {
      const errObj = commandEnvelope({
        command: 'tools/nightly/rebuild.mjs',
        exitCode: 2,
        error: { code: 'usage.invalid-takeover-record', message: msg, hint: '补充 --takeover-record <文件>' },
        format: NIGHTLY_REBUILD_FORMAT,
        pass: false,
      });
      process.stdout.write(`${JSON.stringify(errObj, null, 2)}\n`);
    }
    process.stderr.write(`${msg}\n`);
    return 2;
  }

  // 阻断 #1：无参旧入口默认保持纯探针 legacy-probe 语义；已发布作品与完整 5 阶段夜跑由显式参数驱动
  const wantPublished = !opts.probeOnly && Boolean(
    opts.published
    || opts.runPipeline
    || opts.stageResultsFile
    || opts.works
    || opts.splitHalf !== 'auto'
    || opts.publishedModeExplicit
    || opts.published2x
    || opts.referenceDir
    || opts.prevReportFile
    || opts.boardOutDir,
  );
  const wantGovernance = Boolean(opts.collectGovernance || opts.governanceInputFile);

  const report = await runNightlyRebuild({
    outDir: opts.outDir,
    frames: opts.frames,
    date: opts.date ?? undefined,
    splitHalf: opts.splitHalf,
    maxWallSec: opts.maxWallSec,
    prevReportFile: opts.prevReportFile,
    publishedMode: opts.publishedMode,
    published2x: opts.published2x,
    backend: opts.backend,
    works: opts.works,
    baselinesFile: opts.baselinesFile,
    referenceDir: opts.referenceDir,
    includePublished: wantPublished,
    runPipeline: opts.runPipeline,
    stageResults,
    collectGovernance: opts.collectGovernance,
    ...(governanceInput !== undefined ? { governanceInput } : {}),
    boardOutDir: opts.boardOutDir,
    ...(takeoverRecord !== undefined ? { takeoverRecord } : {}),
    ...(takeoverRecordMeta !== null ? { takeoverRecordMeta } : {}),
    ...(opts.takeoverExpectedDigest !== null ? { takeoverExpectedDigest: opts.takeoverExpectedDigest } : {}),
    ...(opts.takeoverExpectedCommit !== null ? { takeoverExpectedCommit: opts.takeoverExpectedCommit } : {}),
    ...(opts.takeoverAllowUntrustedOffline ? { takeoverAllowUntrustedOffline: true } : {}),
    writeMarkdown: wantPublished || wantGovernance || Boolean(opts.boardOutDir),
    writeBoardExtra: wantPublished || wantGovernance || Boolean(opts.boardOutDir),
  });

  const pubSuffix = report.published
    ? `；已发布作品 ${report.published.counts.passedTotal}/${report.published.counts.selectedTotal}（全量 ${report.published.counts.registeredTotal} 部${report.budget?.splitHalfActive ? `，轮跑一半，次日待跑 ${report.budget.nextDayWorks.join('、') || '无'}` : ''}）`
    : '';
  const summary = report.ok
    ? `夜间重建通过（${report.filmId}）：${report.identicalFrames}/${report.totalFrames} 帧逐位一致${pubSuffix}，耗时 ${report.wallMs} ms\n`
    : `夜间重建未通过（exit ${report.exitCode}）：${redactLocalPaths(report.error?.message ?? '原因不明')}\n`;
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(summary);
  } else if (report.ok) {
    process.stdout.write(summary);
  } else {
    process.stderr.write(summary);
  }
  return report.exitCode;
}

if (isMain(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
