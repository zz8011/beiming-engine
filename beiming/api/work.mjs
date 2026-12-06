// 重动词：渲染、核验、交付三类作业的执行器，加上观测（空间查询、联系表与切点条带、成片量测）和审片。
// 作业经 jobs 的队列和调度器跑：执行器从这个修订的快照读 film.json、film.lock 和镜头文件，产物写进工作区 deliver/<作业号>/。
// 作业的结论写成 deliver/<作业号>/outcome.json（队列自己只留一句失败原因，错误码留不住），服务端照它拼信封。
// 渲出来的帧按档位并进一份索引 deliver/frames-<档位>.json（只留当前修订的），观测和核验都读它。
// 镜头帧缓存在 deliver/.shot-cache（不进修订快照，跨修订、跨作业复用）：没改的镜头再渲、再交付时不调帧源（交付的 L2 纯函数门也照缓存里的记录用）。
// 帧源池数着每个镜头的 render 被调了几次，记在结论和账本行的 sourceRenders。
// 计时只用单调时钟量耗时（记成本用），不进任何产物的内容。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { atomicWriteFileSync } from '../../core/foundation/atomic-fs.mjs';
import { join } from 'node:path';
import process from 'node:process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { promisify } from 'node:util';
import { loadQueue, openShotCache } from '../jobs/index.mjs';
import { DEFAULT_STOP_TIMEOUT_MS } from '../host/page/host.mjs';
import { renderingOf } from '../kernel/eval/index.mjs';
import { NOT_YET, WALL_MAX, admitBudget } from '../sources/core/source.mjs';
import { audioLoudness, blackFreezeDup, buildContactSheet, buildCutStrips, cutScene, cutYdif, deliverSpec, pngSize, query, videoAliasEdge, videoNoiseResidual } from '../observe/index.mjs';
import { artifactUrl } from './client.mjs';
import { ROUTES } from './contract.mjs';
import { DELEGATE_HARD_TOKEN_CAP } from './delegate.mjs';
import { ApiError, diagnostic, isRegistered, registeredCode } from './envelope.mjs';
import {
  deliverBundle, entitiesOf, frameSummary, layerL1, layerL2, layerL3, layerL5, measureMaster, readIndex, renderPlan, reviewKeyframeNumbers, reviewMaterials,
  sourcePool, writeIndex, writeVerification,
} from './pipeline.mjs';
import { blenderImage, blenderInfo, ensureLut, ensureViewChain, monotonicMs, threeImage } from './runtime.mjs';

const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'stopped']);
// 交付六件套进产物库时的 MIME：film.lock 与两份 json 同属 application/json
const DELIVERY_MIME = { 'master.mp4': 'video/mp4', 'web.mp4': 'video/mp4', 'contact.png': 'image/png', 'report.json': 'application/json', 'run.json': 'application/json', 'film.lock': 'application/json' };
const METRICS = {
  deliverSpec, audioLoudness, blackFreezeDup, cutYdif, cutScene,
  noiseResidual: videoNoiseResidual, aliasEdge: videoAliasEdge,
};
// 切点条带要的邻帧：切点前 3 帧到切点后 2 帧（observe 的 STRIP_OFFSETS）
const CUT_BEFORE = 3, CUT_AFTER = 2;
// 一张联系表的格宽（像素）
const SHEET_CELL = 160;

const jsonText = (v) => `${JSON.stringify(v, null, 2)}\n`;
const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const span = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);

function resolveBrief(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return '';
}

function hasFullSizePng(record, targetSize) {
  if (!record || typeof record.png !== 'string' || !existsSync(record.png)) return false;
  if (!Array.isArray(targetSize) || targetSize.length !== 2) return false;
  const [tw, th] = targetSize;
  if (Array.isArray(record.meta?.size) && (record.meta.size[0] !== tw || record.meta.size[1] !== th)) return false;
  try {
    const [w, h] = pngSize(readFileSync(record.png));
    return w === tw && h === th;
  } catch {
    return false;
  }
}

/** 审片原尺寸关键帧补渲专用镜头拷贝：仅在镜头显式把 tiers.final.scale（含 renderer.tiers.final.scale）缩小时归一为 1，其余镜头保持原样以复用 shotCache 缓存键 */
function reviewShotForFullSize(shot) {
  const topFinal = shot?.tiers?.final;
  const rendererFinal = shot?.renderer?.tiers?.final;
  const fixTop = Boolean(topFinal && topFinal.scale !== undefined && topFinal.scale !== 1);
  const fixRenderer = Boolean(rendererFinal && rendererFinal.scale !== undefined && rendererFinal.scale !== 1);
  if (!fixTop && !fixRenderer) return shot;
  return {
    ...shot,
    ...(fixTop ? { tiers: { ...shot.tiers, final: { ...topFinal, scale: 1 } } } : {}),
    ...(fixRenderer ? { renderer: { ...shot.renderer, tiers: { ...shot.renderer.tiers, final: { ...rendererFinal, scale: 1 } } } } : {}),
  };
}

const execFileAsync = promisify(execFile);

const isMissingAudioError = (err) => typeof err?.message === 'string'
  && (/Stream map '[^']*' matches no streams\./i.test(err.message) || /does not contain any stream/i.test(err.message));

/** 探测成片是否含音轨：确认为视频可完整解码且无音频流的合法媒体时返回 false，含音频流返回 true，探测或视频解码失败返回 null。 */
async function probeHasAudio(filePath) {
  try {
    const { stdout, stderr } = await execFileAsync('ffprobe', [
      '-v', 'error', '-err_detect', '+explode', '-count_frames',
      '-show_entries', 'stream=codec_type,nb_frames,nb_read_frames', '-of', 'json', filePath,
    ]);
    if (stderr.trim()) return null;
    const streams = JSON.parse(stdout)?.streams;
    if (!Array.isArray(streams) || streams.length === 0) return null;
    if (streams.some((s) => s?.codec_type === 'audio')) return true;
    const videos = streams.filter((s) => s?.codec_type === 'video');
    if (videos.length === 0) return null;
    for (const v of videos) {
      const read = Number(v?.nb_read_frames);
      if (!Number.isInteger(read) || read <= 0) return null;
      const expected = Number(v?.nb_frames);
      if (Number.isInteger(expected) && expected > 0 && read < expected) return null;
    }
    const { stderr: decodeErr } = await execFileAsync('ffmpeg', [
      '-nostdin', '-hide_banner', '-v', 'error', '-err_detect', '+explode', '-xerror',
      '-i', filePath, '-map', '0:v', '-f', 'null', '-',
    ]);
    if (decodeErr.trim()) return null;
    return false;
  } catch {
    return null;
  }
}

const bad = (message, extra) => new ApiError('usage.bad-argument', message, extra);
const isPlainRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v ?? null);

/** 剥除错误消息里的文件系统路径（含带空格目录）、URL 与令牌，保留可诊断的业务失败原因。 */
export function sanitizeErrorText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.split(/\r?\n\s+at\s+/)[0].replace(/\s+/g, ' ').trim();
  if (!text) return '';
  for (const envKey of ['FFMPEG', 'FFPROBE', 'BEIMING_BLENDER', 'BEIMING_CHROME']) {
    const val = process.env[envKey];
    if (val && val.length > 2) text = text.split(val).join('[路径]');
  }
  text = text
    .replace(/(?:https?|file|wss?|ftp):\/\/[^\s"'`，。；）)<>]+/gi, '[地址]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [已脱敏]')
    .replace(/\bbm[aw]_[0-9a-f]{16,}\b/gi, '[令牌]')
    .replace(/\b(?:sk|pk|rk|key|tok|token)[-_][A-Za-z0-9._-]{8,}\b/gi, '[令牌]')
    .replace(/\b[0-9a-f]{24,}\b/gi, '[摘要]')
    .replace(/[A-Za-z]:\\(?:[^\s"'`，。；）):\\]+(?: [\w.-]+)*\\)*[^\s"'`，。；）):\\]*/g, '[路径]')
    .replace(/(?<=^|[\s：:(（'"`])\/(?!v1\/)(?:[^/\s"'`，。；）):]+(?: [\w.-]+)*\/)+[^/\s"'`，。；）):]*(?: [\w.-]+)*/g, '[路径]')
    .replace(/(?<=^|[\s：:(（'"`])(?:\.\.?\/|beiming\/)[^\s"'`，。；）):]+/g, '[路径]');
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

/** 只进服务端日志的错误文本：任何拒绝值都不会再抛（Symbol、无原型的对象、带抛错 getter 的对象转字符串会抛 TypeError），实在转不了给一句占位 */
export function formatErrorForLog(e) {
  try {
    const own = sanitizeErrorText(e?.message);
    if (own) return own;
    return String(e);
  } catch {
    return '（无法转成文本的异常）';
  }
}

/** 草稿档默认抽哪些帧：每个镜头的首、中、尾帧，加上落在镜头里的切点邻帧（够出切点条带） */
export function samplePlan(film, shots) {
  const cuts = (film.transitions ?? []).map((t) => t.at);
  return shots.map((shot) => {
    const set = new Set([shot.in, Math.floor((shot.in + shot.out - 1) / 2), shot.out - 1]);
    for (const c of cuts) for (let f = c - CUT_BEFORE; f <= c + CUT_AFTER; f++) if (f >= shot.in && f < shot.out) set.add(f);
    return { shot: shot.id, frames: [...set].sort((a, b) => a - b) };
  });
}

/** 严格校验 shots / frames 的类型与非负整数约束：拒绝非数组、稀疏数组、负数、浮点数、NaN、非字符串镜头号等，fail-closed 抛 contract.bad-value（422） */
export function assertValidPlanArgs({ shots, frames } = {}) {
  if (shots !== undefined) {
    if (!Array.isArray(shots)) throw new ApiError('contract.bad-value', 'shots 必须是非空字符串数组');
    for (let i = 0; i < shots.length; i++) {
      if (!Object.hasOwn(shots, i) || typeof shots[i] !== 'string' || !shots[i]) {
        throw new ApiError('contract.bad-value', 'shots 的每一项必须是非空字符串');
      }
    }
  }
  if (frames !== undefined) {
    if (!Array.isArray(frames)) throw new ApiError('contract.bad-value', 'frames 必须是非负整数数组');
    for (let i = 0; i < frames.length; i++) {
      if (!Object.hasOwn(frames, i) || !Number.isSafeInteger(frames[i]) || frames[i] < 0) {
        throw new ApiError('contract.bad-value', 'frames 的每一项必须是非负整数');
      }
    }
  }
}

/** 一次渲染要出哪些帧：[{ shot: 镜头 id, frames: [全片帧号] }]。点了帧就按帧分到镜头；没点时草稿档抽样、终渲档全出 */
export function planOf(film, { shots, frames, tier } = {}) {
  assertValidPlanArgs({ shots, frames });
  const wanted = shots?.length
    ? [...new Set(shots)].map((id) => film.shots.find((s) => s.id === id) ?? (() => { throw bad(`镜头 ${id} 不在片子里`, { hint: `片子里的镜头：${film.shots.map((s) => s.id).join('、')}` }); })())
    : film.shots;
  if (frames?.length) {
    const want = [...new Set(frames)].sort((a, b) => a - b);
    const plan = wanted.map((shot) => ({ shot: shot.id, frames: want.filter((f) => f >= shot.in && f < shot.out) })).filter((p) => p.frames.length);
    const covered = new Set(plan.flatMap((p) => p.frames));
    const lost = want.filter((f) => !covered.has(f));
    if (lost.length) throw bad(`帧 ${lost.join('、')} 不在要渲的镜头里`, { hint: `frames 是全片帧号，0 到 ${film.output.frames - 1}` });
    return plan;
  }
  return tier === 'final' ? wanted.map((shot) => ({ shot: shot.id, frames: span(shot.in, shot.out) })) : samplePlan(film, wanted);
}

/** 片子里有没有场景参考镜头（没写 colorRef 的按场景参考算）：只有它们要显示变换 */
export const hasSceneShots = (shots) => shots.some((shot) => (shot.colorRef ?? 'scene') === 'scene');

/**
 * 这份锁的场景参考镜头用哪种显示变换：锁里 agx-mhc 带 viewChain 的照算子链（本机派生的链必须和锁里的逐项相同），
 * 不带的照旧用 lut() 那一张表、拿它的哈希和 lock.view 比。chain、lut 是 ensureViewChain、ensureLut 绑好数据目录的函数。
 * 返回 { lutPath, viewChain }，viewChain 是 { dir, chain } 或 undefined。
 */
export async function pickView(lock, shots, { chain, lut: lutOf }) {
  const scene = hasSceneShots(shots);
  const locked = lock.viewChain?.['agx-mhc'];
  if (locked) {
    // 没有场景参考镜头就用不到显示变换，不碰本机的算子链：本机 Blender 的色彩配置对不上清单也照常出片
    if (!scene) return {};
    const have = await chain();
    if (!have) throw new ApiError('env.lock-required', '修订锁要 Blender 自带的 agx-mhc 算子链，这台机器没有 Blender，也没有派生好的算子文件');
    if (JSON.stringify(have.chain) !== JSON.stringify(locked)) throw new ApiError('env.lock-required', '当前算子链与修订锁不一致，请重新提交片子签发正式锁');
    return { viewChain: { dir: have.dir, chain: locked } };
  }
  const lut = await lutOf();
  if (lut?.fallback && scene) throw new ApiError('env.lock-required', '场景参考镜头需要 Blender 烘焙的正式 agx-mhc 查找表');
  if (lut && lock.view?.['agx-mhc'] && lock.view['agx-mhc'] !== lut.sha256 && scene) {
    throw new ApiError('env.lock-required', '当前查找表与修订锁不一致，请重新提交片子签发正式锁');
  }
  return { lutPath: lut?.path };
}

/** 把目录下的这几个文件逐个存进产物库：交回 { stored: { 文件名: { uri, bytes } }, unstored: [{ name, code }] }。
 *  输入流自己管：产物库同步抛错、异步拒收或者收下后没读完，都在 finally 里关掉，不留文件描述符；存不进去的只记登记过的码（EN4） */
export async function putDeliveryArtifacts(artifacts, dir, names) {
  const stored = {};
  const unstored = [];
  for (const n of names) {
    let stream;
    try {
      stream = createReadStream(join(dir, n));
      // 销毁或读盘出错时流会发 error：先挂一个空监听，免得它变成没人接的 error 事件
      stream.on('error', () => {});
      const { uri, bytes } = await artifacts.put(stream, { mime: DELIVERY_MIME[n] });
      stored[n] = { uri, bytes };
    } catch (e) {
      unstored.push({ name: n, code: registeredCode(e?.code) });
    } finally {
      stream?.destroy();
    }
  }
  return { stored, unstored };
}

/**
 * 建这台服务器的重动词。store 是数据目录，library 是卡库，reviewer 是审片适配器（可以是 null），scheduler 不给就用 jobs 的默认调度器。
 * registry 是可选的 ExecutorRegistry（不给时帧源池用内建的 three、blender、core），infer 是可选的推理客户端（挂在执行器的 cx 上），
 * artifacts 是可选的 ArtifactStore（给了时交付六件套再存一份进产物库，逐件的 uri 记在结论的 data.artifactStore 里）。
 * 交回 { submit, preadmit, submitDelegate, view, wait, cancel, cancelAll, usageSummary, observeQuery, observeSheet, observeMetrics, review }。
 */
const writeJsonAtomic = (file, target) => atomicWriteFileSync(file, jsonText(target), { mkdir: true });

export function createWork({
  store, library, reviewer, scheduler, stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS, onUsageCheckpoint,
  createSourcePool = sourcePool, runDeliverBundle = deliverBundle, openQueue = loadQueue, writeDelegateJob = writeJsonAtomic,
  registry = null, infer = null, artifacts = null,
} = {}) {
  const queues = new Map();
  const running = new Map();
  const progress = new Map();
  const waiters = new Set();
  const activeReviews = new Set();
  const sessionUsage = [];
  const admissions = new Map(); // 作业号 → 准入方给的 { poolTarget, onSettle }；执行器跑完后换成待发的收尾通知 { onSettle, pending }
  const stopLimit = Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0 ? stopTimeoutMs : DEFAULT_STOP_TIMEOUT_MS;
  let closing = false;
  let shutdownDeadline = null;
  let shutdownIncomplete = false;
  let shutdownGap = null;
  const assertNotClosing = () => {
    if (closing) throw new ApiError('busy.rev-conflict', '服务端正在关停，不再接受新作业', { status: 503 });
  };
  /** 发一次收尾通知 onSettle(jobOutcome, ledgerRow)：每个作业只有一条路径调到这里，所以恰好一次。它抛错只进日志，不动已落盘的东西，也不留未处理的 rejection */
  const settle = (jobId, onSettle, outcome, ledgerRow = null) => {
    admissions.delete(jobId);
    if (typeof onSettle !== 'function') return;
    try {
      Promise.resolve(onSettle(outcome, ledgerRow)).catch((e) => globalThis.console.error(`[onSettle] 作业 ${jobId} 的收尾通知抛出异常：${formatErrorForLog(e)}`));
    } catch (e) {
      globalThis.console.error(`[onSettle] 作业 ${jobId} 的收尾通知抛出异常：${formatErrorForLog(e)}`);
    }
  };
  const emitCheckpoint = () => {
    if (typeof onUsageCheckpoint === 'function') {
      try { onUsageCheckpoint(usageSummary()); } catch { globalThis.console.warn('用量检查点写入失败'); }
    }
  };
  const recordLedgerWriteGap = (id, { step = 'review', reviewId = null, frames = 0, gpuSeconds = 0 } = {}) => {
    const roundedGpu = r3(gpuSeconds) ?? 0;
    const verifiedFrames = Number.isSafeInteger(frames) && frames >= 0 ? frames : 0;
    // 优先按审片请求标识定位原记录（同时覆盖 final 与已存在的 gap 记录），保留帧源与落盘错误且共用一份已核实用量，绝不重复计入 partialCost
    const prev = reviewId
      ? [...sessionUsage].reverse().find((r) => r.reviewId === reviewId)
      : [...sessionUsage].reverse().find((r) => r.film === id && r.step === step && (
        (r.status === 'final' && r.renderedFrames === verifiedFrames && r.gpuSeconds === roundedGpu)
        || (r.status === 'gap' && r.verified?.renderedFrames === verifiedFrames && r.verified?.gpuSeconds === roundedGpu)
      ));
    if (prev) {
      const priorGaps = Array.isArray(prev.gaps)
        ? [...prev.gaps]
        : (prev.gap ? [prev.gap] : []);
      if (!priorGaps.includes('ledger-write-failed')) priorGaps.push('ledger-write-failed');
      prev.status = 'gap';
      delete prev.gpuSeconds;
      delete prev.renderedFrames;
      prev.gaps = priorGaps;
      prev.gap = priorGaps.join('+');
      prev.verified = prev.verified ?? { gpuSeconds: roundedGpu, renderedFrames: verifiedFrames };
    } else {
      sessionUsage.push({
        ...(reviewId ? { reviewId } : {}),
        film: id,
        step,
        status: 'gap',
        gap: 'ledger-write-failed',
        gaps: ['ledger-write-failed'],
        verified: { gpuSeconds: roundedGpu, renderedFrames: verifiedFrames },
      });
    }
    emitCheckpoint();
  };
  const effectiveStopMs = () => (shutdownDeadline !== null
    ? Math.max(1, Math.min(stopLimit, shutdownDeadline - monotonicMs()))
    : stopLimit);
  const writeOutcomeAtomic = (dir, outcome) => {
    const target = join(dir, 'outcome.json');
    writeJsonAtomic(target, outcome);
  };
  // 产物引用每次从合同里 artifacts 那一行的路径模板推出：改合同路径，签发的引用跟着变。
  const url = (id, rel) => artifactUrl(ROUTES, id, rel);
  const deliverDir = (id) => join(store.filmDir(id), 'deliver');
  const jobDir = (id, jobId) => join(deliverDir(id), jobId);
  const output = (id, kind, rel) => ({ kind, url: url(id, rel), sha256: sha256File(join(deliverDir(id), rel)) });
  const shotCache = (id) => openShotCache(join(deliverDir(id), '.shot-cache'));

  const filmLeases = new Map();
  let reservationSeq = 0;

  function filmTokenCap(id) {
    const meta = store.readMeta(id);
    const rawCap = meta?.budget?.tokens;
    return Number.isSafeInteger(rawCap) && rawCap > 0
      ? Math.min(rawCap, DELEGATE_HARD_TOKEN_CAP)
      : DELEGATE_HARD_TOKEN_CAP;
  }

  function usedFilmTokens(id) {
    const ledgerTokens = store.readLedger(id).reduce((n, row) => n + (row.modelTokens ?? 0), 0);
    let liveTokens = 0;
    for (const [jid, p] of progress.entries()) {
      if (store.filmOfJob(jid) === id) liveTokens += p.tokens ?? 0;
    }
    let leaseTokens = 0;
    const leases = filmLeases.get(id);
    if (leases) {
      for (const lease of leases) {
        leaseTokens += lease.settled;
        for (const amount of lease.active.values()) leaseTokens += amount;
      }
    }
    return ledgerTokens + liveTokens + leaseTokens;
  }

  /**
   * 为单片打开进程内原子 token 预留租约（供 deliver 内 L5 与独立 POST /review 共享）：
   * - 发票前同步汇总已入账 modelTokens、在跑作业实时 token 与同片所有租约的已结算/在途预留，原子扣减可执行上界；
   * - 每票响应或异常在 finally 调用 settle(actualTokens) 用实耗替换并释放多余预留；
   * - 租约关闭前始终保留已结算实耗，直到调用方同步转交至 progress 或 store.ledger，消除同片并发超支窗口。
   */
  function openBudgetLease(id) {
    const lease = { active: new Map(), settled: 0, closed: false };
    if (!filmLeases.has(id)) filmLeases.set(id, new Set());
    filmLeases.get(id).add(lease);

    const check = ({
      estimatedInputTokens = 0,
      maxOutputTokens = 0,
      maxObservedTokens = 0,
      estimatedNextTokens = 0,
    } = {}) => {
      if (lease.closed) return { ok: false, reason: 'budget.tokens', remaining: 0 };
      const cap = filmTokenCap(id);
      const used = usedFilmTokens(id);
      const remaining = cap - used;
      if (remaining <= 0) {
        return { ok: false, reason: 'budget.tokens', remaining: 0, cap, used };
      }

      const inputBound = Number.isFinite(estimatedInputTokens) && estimatedInputTokens > 0
        ? Math.ceil(estimatedInputTokens)
        : 0;
      const requestedOutput = Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
        ? Math.ceil(maxOutputTokens)
        : 0;
      const observedBound = Number.isFinite(maxObservedTokens) && maxObservedTokens > 0
        ? Math.ceil(maxObservedTokens)
        : 0;
      const fallbackNext = Number.isFinite(estimatedNextTokens) && estimatedNextTokens > 0
        ? Math.ceil(estimatedNextTokens)
        : 0;

      let grantedOutput = requestedOutput;
      let reserveAmount;
      if (inputBound > 0 || requestedOutput > 0) {
        const minRequired = Math.max(inputBound + (requestedOutput > 0 ? 1 : 0), observedBound);
        if (remaining < minRequired) {
          return { ok: false, reason: 'budget.tokens', remaining, cap, used };
        }
        grantedOutput = requestedOutput > 0
          ? Math.min(requestedOutput, Math.max(0, remaining - inputBound))
          : 0;
        if (requestedOutput > 0 && grantedOutput < 1) {
          return { ok: false, reason: 'budget.tokens', remaining, cap, used };
        }
        reserveAmount = Math.min(remaining, Math.max(inputBound + grantedOutput, observedBound));
      } else {
        const needed = Math.max(fallbackNext, observedBound);
        if (needed > 0 && remaining < needed) {
          return { ok: false, reason: 'budget.tokens', remaining, cap, used };
        }
        reserveAmount = Math.min(remaining, needed);
      }

      const resId = ++reservationSeq;
      lease.active.set(resId, reserveAmount);
      let settled = false;
      const settle = (actualTokens = 0) => {
        if (settled) return;
        settled = true;
        lease.active.delete(resId);
        const actual = Number.isFinite(actualTokens) && actualTokens > 0 ? Math.round(actualTokens) : 0;
        lease.settled += actual;
      };
      return {
        ok: true,
        remaining: Math.max(0, remaining - reserveAmount),
        cap,
        used: used + reserveAmount,
        reserved: reserveAmount,
        ...(requestedOutput > 0 ? { maxOutputTokens: grantedOutput } : {}),
        settle,
      };
    };

    const close = () => {
      if (lease.closed) return;
      lease.closed = true;
      lease.active.clear();
      const set = filmLeases.get(id);
      if (set) {
        set.delete(lease);
        if (set.size === 0) filmLeases.delete(id);
      }
    };

    return {
      check,
      close,
      get settled() { return lease.settled; },
    };
  }

  /* ---------------- 帧的索引 ---------------- */

  const indexFile = (id, tier) => join(deliverDir(id), `frames-${tier}.json`);

  /** 读一档的帧：{ rev, tier, records }；没渲过是 null */
  function framesOf(id, tier) {
    const file = indexFile(id, tier);
    return existsSync(file) ? readIndex(file, store.filmDir(id)) : null;
  }

  /** 新渲的帧并进索引：同一个修订的旧帧留着（同帧号的换成新的），换了修订就整份换掉 */
  function mergeFrames(id, tier, rev, records) {
    const prior = framesOf(id, tier);
    const keep = prior?.rev === rev ? prior.records.filter((r) => !records.some((n) => n.frame === r.frame)) : [];
    writeIndex(indexFile(id, tier), store.filmDir(id), [...keep, ...records].sort((a, b) => a.frame - b.frame), { rev, tier });
  }

  /** 观测读哪一档：点了就那一档；没点取修订号新的那一档，一样新取终渲 */
  function pickFrames(id, tier) {
    const found = (tier ? [tier] : ['final', 'draft']).map((t) => framesOf(id, t)).filter(Boolean).sort((a, b) => b.rev - a.rev);
    if (!found.length) throw bad(tier ? `${tier} 档还没有渲过帧` : '还没有渲过帧', { hint: '先 POST render（draft 档默认抽每个镜头的首中尾帧和切点邻帧）', next: [{ verb: `POST /v1/films/${id}/render`, why: '先渲帧' }] });
    return found[0];
  }

  /** 这部片交付过的成片：{ job, rev, dir, master }；没交付过是 null */
  function delivered(id) {
    const last = store.readMeta(id).lastDeliver;
    if (!last) return null;
    const dir = join(store.filmDir(id), last.dir);
    return existsSync(join(dir, 'master.mp4')) ? { ...last, dir, master: join(dir, 'master.mp4') } : null;
  }

  /* ---------------- 作业 ---------------- */

  function queue(id) {
    if (!queues.has(id)) queues.set(id, openQueue(store.filmDir(id), { handlers, ...(scheduler ? { scheduler } : {}) }));
    return queues.get(id);
  }

  /**
   * 执行器的共同外壳：读快照里的片子和锁，起帧源池，跑完写 outcome.json 和账本。
   * run 交回结论 { ok, data, outputs, diagnostics, next, code?, message?, hint? }；ok 是 false 表示作业跑完了但闸门没过。
   * run 抛异常是作业失败：只记公开错误码和阶段。取消也保存累计成本和账本。
   */
  const viewFor = (lock, shots) => pickView(lock, shots, { chain: () => ensureViewChain(store.dataDir), lut: () => ensureLut(store.dataDir) });

  const handler = (name, run) => async (cx) => {
    const { job, signal, snapshot } = cx;
    const admission = admissions.get(job.id) ?? {};
    const { film: id, rev } = job.payload;
    const dir = jobDir(id, job.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    // frames 只数真调了帧源的帧，cachedFrames 数缓存命中的帧
    const acc = { gpuSeconds: 0, frames: 0, cachedFrames: 0, tokens: 0, start: monotonicMs(), costGap: null };
    progress.set(job.id, acc);
    const makePool = () => createSourcePool({
      library: typeof library === 'function' ? library() : library,
      workspace: snapshot.dir,
      blenderBin: blenderInfo()?.bin,
      budget: job.payload.budget,
      signal,
      stopTimeoutMs: stopLimit,
      ...(registry ? { registry } : {}),
    });
    const pool = makePool();
    let outcome, crash, cleanup;
    try {
      const film = JSON.parse(readFileSync(join(snapshot.dir, 'film.json'), 'utf8'));
      const lockFile = join(snapshot.dir, 'film.lock');
      if (!existsSync(lockFile)) throw new ApiError('env.lock-required', `修订 ${rev} 没有 film.lock`);
      const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
      const { lutPath, viewChain } = await viewFor(lock, film.shots);
      // Blender 的脚本加载器可能写 __pycache__。让它读取本次作业的副本，保留修订快照的字节清单。
      let inputSnapshot = cx.snapshot;
      if (film.shots.some((shot) => renderingOf(shot).source === 'blender')) {
        const input = join(cx.intermediateDir, 'input');
        cpSync(inputSnapshot.dir, input, { recursive: true });
        inputSnapshot = { ...inputSnapshot, dir: input };
      }
      const meta = store.readMeta(id);
      const examFile = join(snapshot.dir, 'exam.json');
      if (film.exam && existsSync(examFile)) {
        if (lock.assets[`asset:exam-${film.exam}@1`] !== `sha256:${sha256File(examFile)}`) throw new ApiError('env.lock-required', '考题材料与修订锁不一致');
        meta.question = JSON.parse(readFileSync(examFile, 'utf8'));
      }
      outcome = await run({ ...cx, snapshot: inputSnapshot, id, rev, dir, pool, makePool, acc, film, lock, lockFile, lutPath, viewChain, meta, ...(infer ? { infer } : {}) });
    } catch (e) {
      crash = true;
      const known = isRegistered(e?.code);
      const code = known ? e.code : 'contract.bad-value';
      const toolMissing = code === 'env.ffmpeg-missing'
        ? '环境缺少可执行的 FFmpeg 或 ffprobe'
        : code === 'env.missing-tool'
          ? '环境缺少所需的外部渲染或烘焙工具'
          : '';
      const detail = toolMissing || sanitizeErrorText(e?.message);
      const message = e instanceof ApiError
        ? detail || e.message
        : detail
          ? `${name} 组件执行失败（${code}）：${detail}`
          : `${name} 组件执行失败（${known ? e.code : '组件异常'}）`;
      const hint = sanitizeErrorText(e?.hint)
        || (code === 'env.ffmpeg-missing' ? '请在服务端安装 FFmpeg 与 ffprobe 并配置可执行路径后重试' : '')
        || (code === 'env.missing-tool' ? '请在服务端安装对应的外部渲染工具（Blender 或无头浏览器）后重试' : '')
        || (code === 'contract.delivery-mismatch' && /母带不达标|响度|真峰值|LUFS|dBTP/.test(detail)
          ? '声轨响度/真峰值未达标：调整片长、音频事件，或设 audio/mode 为 none 后重试'
          : undefined);
      // 核心作业用完墙钟预算被杀：不是片子写错了，提示拆小或加预算重新提交，不叫人改片子
      const next = Array.isArray(e?.next) ? e.next
        : e?.code === 'timeout.budget' ? [{ verb: `POST /v1/films/${id}/${name}`, why: '墙钟预算用完被杀：少渲几个镜头或几帧再提交；渲染作业也可以在草稿档上限内加大 budget.maxWallMs' }]
          : code.startsWith('contract.') ? [{ verb: `PUT /v1/films/${id}/film`, why: '按失败原因调整片子或规格后重试' }] : [];
      outcome = {
        ok: false, crashed: true, code, message,
        ...(hint ? { hint } : {}),
        data: {},
        diagnostics: detail ? [diagnostic({ code, layer: name === 'deliver' ? 'L3' : 'L1', message: detail, ...(hint ? { hint } : {}) })] : [],
        next,
      };
    } finally {
      cleanup = await pool.stop({ timeoutMs: effectiveStopMs() });
      if (!cleanup.complete) {
        acc.costGap ??= cleanup.timedOut ? 'cleanup-timeout' : 'cleanup-failed';
      }
    }
    const wallMs = Math.round(monotonicMs() - acc.start);
    const gpuSeconds = r3(acc.gpuSeconds);
    const usageComplete = Boolean(cleanup.complete && !acc.costGap);
    const costGap = acc.costGap;
    const status = signal.aborted ? (signal.reason === 'preempted' ? 'stopped' : 'canceled') : crash ? 'failed' : 'succeeded';
    if (signal.aborted) {
      outcome = { ok: true, data: { canceled: true, ...(!usageComplete ? { usageComplete: false, costGap } : {}) } };
    } else if (!usageComplete) {
      outcome.data = { ...(outcome.data ?? {}), usageComplete: false, costGap };
    }
    outcome.cost = { tokens: acc.tokens, gpuSeconds, wallMs };
    if (!usageComplete) {
      outcome.usageComplete = false;
      outcome.costGap = costGap;
    }
    outcome.frames = acc.frames;
    outcome.cachedFrames = acc.cachedFrames;
    outcome.sourceRenders = pool.renders;
    // 先登记本作业的计量证据再落盘，避免 outcome.json 或账本写入失败时丢账或误产完整回执
    const settledEvidence = { gpuSeconds, renderedFrames: acc.frames };
    const usageRecord = {
      film: id,
      job: job.id,
      step: `job.${name}`,
      status: usageComplete ? 'final' : 'gap',
      ...(usageComplete
        ? { gpuSeconds, renderedFrames: acc.frames }
        : { gap: costGap, verified: settledEvidence }),
    };
    sessionUsage.push(usageRecord);
    progress.delete(job.id);
    // 结论与账本各自记下有没有真的落盘：收尾通知只交落了盘的那一份（见 submit 的 then）
    let persistError = null;
    let outcomePersisted = false;
    try {
      writeOutcomeAtomic(dir, outcome);
      outcomePersisted = true;
    } catch (e) {
      persistError = { kind: 'outcome-write-failed', error: e };
    }
    const ledgerRow = {
      step: `job.${name}`, job: job.id, rev, status, ok: !signal.aborted && outcome.ok, wallMs, gpuSeconds,
      tokens: 0, modelTokens: acc.tokens, frames: acc.frames, renderedFrames: acc.frames, cachedFrames: acc.cachedFrames, sourceRenders: pool.renders,
      ...(!usageComplete ? { usageComplete: false, costGap } : {}),
    };
    let ledgerPersisted = false;
    try {
      store.ledger(id, ledgerRow);
      ledgerPersisted = true;
    } catch (e) {
      persistError ??= { kind: 'ledger-write-failed', error: e };
    }
    // 收尾通知等队列把作业记录落成终态再发（见 submit 的 then）：这里先把结论与账本行记下，后面计量落盘失败抛出去也不丢。
    // 落盘失败时执行器会抛出去，作业记录最终是 failed 而不是这里预判的状态：终态由 submit 的 then 按作业记录核对后再通知。
    // 等的人已经先收到过通知（执行器被中止后拖过了收尾宽限期），这里不再登记，免得留下没人发的条目
    if (typeof admission.onSettle === 'function' && admissions.has(job.id)) {
      admissions.set(job.id, {
        onSettle: admission.onSettle,
        pending: {
          jobOutcome: { job: job.id, film: id, kind: name, rev, status, ok: !signal.aborted && outcome.ok, wallMs, outcome: outcomePersisted ? outcome : null, poolTarget: admission.poolTarget ?? null },
          ledgerRow: ledgerPersisted ? ledgerRow : null,
        },
      });
    }
    if (persistError) {
      const persistGap = costGap ?? persistError.kind;
      usageRecord.status = 'gap';
      delete usageRecord.gpuSeconds;
      delete usageRecord.renderedFrames;
      usageRecord.gap = persistGap;
      usageRecord.verified = settledEvidence;
      emitCheckpoint();
      const costPending = {
        recover: { reason: persistGap, job: job.id, step: `job.${name}` },
        received: settledEvidence,
      };
      throw Object.assign(
        new Error(`作业计量落盘失败（${persistGap}）：${sanitizeErrorText(persistError.error?.message) || '写入失败'}`),
        { costPending, cleanup: 'incomplete' },
      );
    }
    emitCheckpoint();
    if (!usageComplete) {
      const costPending = {
        recover: { reason: costGap, job: job.id, step: `job.${name}` },
        received: settledEvidence,
      };
      if (crash || signal.aborted) {
        throw Object.assign(
          new Error(crash && !signal.aborted ? outcome.message : `清理未完成（${costGap}）`),
          { costPending, cleanup: 'incomplete' },
        );
      }
      return { ok: outcome.ok, costPending };
    }
    if (crash && !signal.aborted) throw Object.assign(new Error(outcome.message), { cost: settledEvidence });
    return { ok: outcome.ok, cost: settledEvidence };
  };

  const shotsOf = (film, plan) => plan.map((p) => ({ shot: film.shots.find((s) => s.id === p.shot), frames: p.frames }));

  /** 渲一批帧并进索引，记显卡秒和帧数。交回 { records, cache, versions }：cache 是这一批的缓存账 { renderedFrames, cachedFrames, shots }，versions 给 layerL2 */
  async function renderInto(cx, tier, plan, sub) {
    const { film, lock, snapshot, dir, pool, signal, lutPath, viewChain, acc, id, rev } = cx;
    const { records, gpuSeconds, versions, ...cache } = await renderPlan({ film, lock, filmDir: snapshot.dir, tier, plan: shotsOf(film, plan), outDir: join(dir, sub), pool, signal, lutPath, viewChain,
      cache: shotCache(id),
      onFrame(seconds) { acc.gpuSeconds += seconds; acc.frames++; emitCheckpoint(); },
      onInFlightGpu(seconds, info) {
        if (Number.isFinite(seconds) && seconds > 0) acc.gpuSeconds += seconds;
        if (info?.unmetered) acc.costGap ??= info.unmetered;
        emitCheckpoint();
      },
    });
    acc.cachedFrames += cache.cachedFrames;
    mergeFrames(id, tier, rev, records);
    return { records, cache, versions };
  }

  const gatesOf = (l1, l2, l3) => ({
    L1: { ok: l1.ok, errors: l1.diagnostics.filter((d) => d.severity === 'error').length },
    ...(l2 ? { L2: { ok: l2.ok, gates: l2.gates, bbox: l2.bbox } } : {}),
    ...(l3 ? { L3: { ok: l3.ok, basePass: l3.basePass, summary: l3.summary } } : {}),
  });
  // 判不过的排前面，带修法的再靠前
  const ordered = (diags) => [...diags].sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error') || Number(Boolean(b.fix)) - Number(Boolean(a.fix)));
  const briefVerdict = (v) => ({ id: v.id, status: v.status, base: v.base, ...(v.status === 'fail' && v.atFrames ? { atFrames: v.atFrames } : {}),
    ...(v.status === 'fail' && v.expected ? { expected: v.expected } : {}), ...(v.status === 'skipped' && v.reason ? { reason: v.reason } : {}) });

  const handlers = {
    render: handler('render', async (cx) => {
      const { job, step, film, id, rev } = cx;
      const { tier, plan } = job.payload;
      const { records, cache } = await step('render', () => renderInto(cx, tier, plan, 'frames'));
      const expected = plan.reduce((n, p) => n + p.frames.length, 0);
      const items = records.map((r) => frameSummary(r, film.shots.find((s) => s.id === r.shot)));
      return {
        ok: true,
        data: { rev, tier, expectedCount: expected, actualCount: items.length, ...cache, items, png: `${job.id}/frames/<镜头>/png/f<四位帧号>.png` },
        outputs: [{ kind: 'frames-index', url: url(id, `frames-${tier}.json`) }],
        next: [{ verb: `POST /v1/films/${id}/observe/query`, why: '问主角在画面里的位置和留白' }, { verb: `POST /v1/films/${id}/verify`, why: '跑 L1–L3' }],
      };
    }),

    verify: handler('verify', async (cx) => {
      const { job, step, film, lock, snapshot, pool, signal, id, rev, meta, intermediateDir, acc } = cx;
      const { tier, shots } = job.payload;
      const l1 = await step('l1', () => layerL1(film, snapshot.dir, rev, meta.question));
      if (!l1.ok) {
        return { ok: false, code: 'contract.bad-value', message: 'L1 没过：片子描述有错，L2、L3 没有跑', data: { rev, tier, layers: gatesOf(l1) }, diagnostics: ordered(l1.diagnostics),
          next: [{ verb: `PUT /v1/films/${id}/film`, why: '照诊断改片子' }] };
      }
      // L3 的空间谓词要每个镜头都有抽样帧：当前修订没渲过的镜头在这里补渲
      const have = framesOf(id, tier);
      const sampled = new Set(have?.rev === rev ? have.records.map((r) => r.shot) : []);
      const missing = film.shots.filter((s) => !sampled.has(s.id));
      if (missing.length) await step('sample', () => renderInto(cx, tier, samplePlan(film, missing), 'frames'));
      const records = framesOf(id, tier).records;
      const gateShots = film.shots.filter((s) => !shots?.length || shots.includes(s.id));
      const l2 = await step('l2', async () => {
        // 只给 cache：每个镜头都真跑、不读也不记过门记录；没过的镜头（纯函数门或包围盒）把缓存里终渲档和这一档这一版的帧和记录作废
        const res = await layerL2({
          film, lock, filmDir: snapshot.dir, shots: gateShots, records, pool, scratch: join(intermediateDir, 'l2'), signal,
          onGpu(seconds) { acc.gpuSeconds += seconds; emitCheckpoint(); },
          onInFlightGpu(seconds, info) {
            if (Number.isFinite(seconds) && seconds > 0) acc.gpuSeconds += seconds;
            if (info?.unmetered) acc.costGap ??= info.unmetered;
            emitCheckpoint();
          },
          cache: shotCache(id), tier,
        });
        return res;
      });
      const done = delivered(id);
      const master = done?.rev === rev ? done.master : null;
      const l3 = await step('l3', async () => layerL3({
        film, question: meta.question, entities: entitiesOf(records),
        measured: { frames: records.map((r) => ({ frame: r.frame, meta: r.meta })), ...(master ? await measureMaster(master) : {}) },
      }));
      const pass = l2.ok && l3.ok;
      const failed = l3.verdicts.filter((v) => v.status === 'fail').map((v) => v.id);
      const data = {
        rev, tier, layers: gatesOf(l1, l2, l3), failed, sampledFrames: records.length, master: Boolean(master),
        ...(master ? {} : { note: '成片量测类的谓词（delivery、loudness、cut_at）要交付之后才判：deliver 会自动再跑一遍' }),
        verdicts: l3.verdicts.map(briefVerdict),
      };
      const diagnostics = ordered([...l1.diagnostics, ...l2.diagnostics, ...l3.diagnostics]);
      if (!pass) {
        return { ok: false, code: 'contract.bad-value', message: `核验没过：${[!l2.ok && 'L2', !l3.ok && 'L3'].filter(Boolean).join('、')}`, data, diagnostics,
          next: [{ verb: `PUT /v1/films/${id}/film`, why: '照诊断和修法改，再渲再验' }] };
      }
      return { ok: true, data, diagnostics, next: [{ verb: `POST /v1/films/${id}/observe/sheet`, why: '看联系表和切点条带' }, { verb: `POST /v1/films/${id}/deliver`, why: '终渲出六件套' }] };
    }),

    deliver: handler('deliver', async (cx) => {
      const { job, step, film, lock, lockFile, snapshot, pool, makePool, signal, id, rev, dir, lutPath, viewChain, meta, intermediateDir, acc } = cx;
      for (const source of new Set((film.shots ?? []).map((s) => renderingOf(s).source))) {
        const lockedSource = lock.sources?.[source];
        if (source === 'three') {
          if (lockedSource?.image !== threeImage({ effective: true })) {
            throw new ApiError('env.lock-required', '当前帧源运行代码或字体版本与修订锁不一致，请重新提交片子签发正式锁后再交付');
          }
        } else if (source === 'blender') {
          const ver = blenderInfo()?.version ?? lockedSource?.version;
          if (!ver || lockedSource?.image !== blenderImage(ver, { effective: true })) {
            throw new ApiError('env.lock-required', '当前帧源运行代码或字体版本与修订锁不一致，请重新提交片子签发正式锁后再交付');
          }
        }
      }
      const plan = film.shots.map((s) => ({ shot: s.id, frames: span(s.in, s.out) }));
      const { records, cache, versions } = await step('render', () => renderInto(cx, 'final', plan, 'frames'));
      // 进入独立 comp-worker 前先停止渲染期帧源，确保编码启动时活跃 GPU/浏览器/Blender 帧源数为 0
      const renderCleanup = await pool.stop({ timeoutMs: effectiveStopMs() });
      if (!renderCleanup.complete) {
        acc.costGap ??= renderCleanup.timedOut ? 'cleanup-timeout' : 'cleanup-failed';
      }
      signal?.throwIfAborted();
      const bundle = await step('comp', () => runDeliverBundle({ film, lock: lockFile, records, lutPath, viewChain, outDir: join(dir, 'bundle'), signal }));
      const master = join(bundle.dir, 'master.mp4');
      const l1 = layerL1(film, snapshot.dir, rev, meta.question);
      // 这一轮全部命中、这一版又过过门的镜头照缓存里的记录用，不起帧源；未命中镜头由独立临时帧源池按需探针并立即释放
      const l2Pool = makePool();
      let l2;
      try {
        l2 = await step('l2', async () => {
          const res = await layerL2({
            film, lock, filmDir: snapshot.dir, shots: film.shots, records, pool: l2Pool, scratch: join(intermediateDir, 'l2'), signal,
            onGpu(seconds) { acc.gpuSeconds += seconds; emitCheckpoint(); },
            onInFlightGpu(seconds, info) {
              if (Number.isFinite(seconds) && seconds > 0) acc.gpuSeconds += seconds;
              if (info?.unmetered) acc.costGap ??= info.unmetered;
              emitCheckpoint();
            },
            cache: shotCache(id), versions,
          });
          return res;
        });
      } finally {
        const l2Cleanup = await l2Pool.stop({ timeoutMs: effectiveStopMs() });
        if (!l2Cleanup.complete) {
          acc.costGap ??= l2Cleanup.timedOut ? 'cleanup-timeout' : 'cleanup-failed';
        }
        for (const [shotId, count] of Object.entries(l2Pool.renders)) {
          pool.renders[shotId] = (pool.renders[shotId] ?? 0) + count;
        }
      }
      const l3 = await step('l3', async () => layerL3({
        film, question: meta.question, entities: entitiesOf(records),
        measured: { frames: records.map((r) => ({ frame: r.frame, meta: r.meta })), ...(await measureMaster(master)) },
      }));
      const l4 = await step('l4', () => ({ status: 'not-run', reason: '未提供可量测的 ref-pack', compChecks: { pointer: '#/checks', count: bundle.report.checks.length, ok: bundle.report.ok } }));
      const l5 = await step('l5', async () => {
        const images = reviewer ? reviewMaterials({ master, fps: film.output.fps, film, outDir: join(dir, 'review') }) : [];
        signal?.throwIfAborted();
        const lease = openBudgetLease(id);
        let res;
        try {
          res = await layerL5({
            reviewer,
            brief: resolveBrief(meta.brief, meta.question?.brief, film.title),
            images,
            loudness: bundle.report.loudness ?? null,
            film,
            filmId: id,
            question: meta.question ?? null,
            budgetCheck: lease.check,
            signal,
          });
        } finally {
          acc.tokens += res?.usage?.totalTokens ?? lease.settled;
          lease.close();
        }
        return res;
      });
      const pass = l1.ok && l2.ok && l3.ok;
      const diagnostics = ordered([...l1.diagnostics, ...l2.diagnostics, ...l3.diagnostics]);
      const verified = await step('report', () => writeVerification(bundle.dir, {
        format: 'api-verification/0.1', rev, tier: 'final', ok: pass, layers: { ...gatesOf(l1, l2, l3), L4: l4, L5: l5 }, verdicts: l3.verdicts, L5: l5, diagnostics,
      }));
      const names = Object.keys(verified.files);
      const kinds = { 'master.mp4': 'master', 'web.mp4': 'web', 'contact.png': 'contact', 'report.json': 'report', 'run.json': 'run', 'film.lock': 'lock' };
      if (names.length !== 6 || Object.keys(kinds).some(n => !Object.hasOwn(verified.files, n))) {
        throw new ApiError('contract.delivery-mismatch', '交付产物没有齐备六件');
      }
      // 注入了 ArtifactStore 时把六件套再存一份进产物库（内容寻址，磁盘布局不变）。存不进去不算交付失败，但在结论里如实列出，不藏
      const { stored, unstored } = artifacts ? await step('artifacts', () => putDeliveryArtifacts(artifacts, bundle.dir, names)) : { stored: {}, unstored: [] };
      store.updateMeta(id, (m) => { m.lastDeliver = { job: job.id, rev, dir: `deliver/${job.id}/bundle`, ok: pass }; });
      // 保留策略：终稿每个镜头只留最近用过的一版，放了七天的条目清掉；清不动不影响已经出齐的六件套
      try { shotCache(id).prune(); } catch { /* 下一次交付再清 */ }
      // 收获钩子：基础谓词全过才触发；M1a 的收获不出候选，只在账本和记录里留一笔
      let harvest = { triggered: false, reason: '基础谓词没有全过' };
      if (pass && l3.basePass) {
        harvest = { triggered: true, candidates: 0 };
        store.updateMeta(id, (m) => { m.harvest = { job: job.id, rev, candidates: [] }; });
        store.ledger(id, { step: 'harvest-hook', job: job.id, rev, ok: true, wallMs: 0, gpuSeconds: 0, tokens: 0, modelTokens: 0, frames: 0 });
      }
      const unresolvedReviewOpinions = Array.isArray(l5?.opinions) ? l5.opinions.length : 0;
      const data = {
        rev, expectedCount: 6, actualCount: names.length, items: names, deliveredFrames: records.length, ...cache, layers: gatesOf(l1, l2, l3),
        failed: l3.verdicts.filter((v) => v.status === 'fail').map((v) => v.id),
        review: { status: l5.status, ...(l5.reason ? { reason: l5.reason } : {}), ...(l5.stoppedReason ? { stoppedReason: l5.stoppedReason } : {}) },
        unresolvedReviewOpinions,
        harvest,
        // 逐件的 uri 放进 data 而不是 outputs：envelope/0.1 的 outputs 只带 kind、url、sha256
        ...(artifacts ? { artifactStore: { stored: Object.keys(stored).length, uris: Object.fromEntries(names.map((n) => [n, stored[n]?.uri ?? null])), ...(unstored.length ? { failed: unstored } : {}) } } : {}),
      };
      const outputs = names.map((n) => ({ kind: kinds[n] ?? 'file', url: url(id, `${job.id}/bundle/${n}`), sha256: verified.files[n].sha256 }));
      if (!pass) {
        return { ok: false, code: 'contract.bad-value', message: `六件套出了，但硬门没过：${[!l2.ok && 'L2', !l3.ok && 'L3'].filter(Boolean).join('、')}（详见 report.json 的 verification）`, data, outputs, diagnostics,
          next: [{ verb: `PUT /v1/films/${id}/film`, why: '照诊断改，再交付' }] };
      }
      return { ok: true, data, outputs, diagnostics, next: [{ verb: `POST /v1/films/${id}/review`, why: 'L5 审片意见（只是意见）' }, { verb: `GET /v1/films/${id}/ledger`, why: '看这部片花了多少' }] };
    }),
  };

  /** 作业的本地准入检查与预算归一化，不建作业、不入队：停机状态、委托作业的 brief 与预算、含核心镜头的 final 档 verify（contract.unsupported-mode）、
   *  核心 render 的 admitBudget（帧源接口契约 5.15 的码）；草稿档的核心核验作业不要求声明预算，墙钟取这一档的上限，由服务端填进作业记录，执行器照它收 core-render。
   *  交回 { payload: 归一化后的, lane }。preadmit 与 submit 共用这一份：服务端在镜像进队列之前先跑一遍，镜像与本地作业消费同一份有效预算。
   *  opts.preadmitted：调用方刚对同一份 payload、同一个修订跑过 preadmit，停机与道的推导照做，只是核心预算 admitBudget 不再跑第二遍
   *  （它同步起 core-render pack-info，一次请求只挡事件循环一次） */
  function checkAdmission(id, kind, payload, { preadmitted = false } = {}) {
    assertNotClosing();
    const tier = payload.tier;
    if (kind === 'delegate') {
      // 与编排器入口同一口径：预算三项都是可选的正整数；wallSeconds 要能折成整数毫秒进队列
      const { brief, budget = {} } = payload;
      if (typeof brief !== 'string' || !brief.trim()) throw bad('委托模式要 brief（需求原文）');
      if (!isPlainRecord(budget) || !['tokens', 'gpuSeconds', 'wallSeconds'].every((k) => budget[k] === undefined || (Number.isSafeInteger(budget[k]) && budget[k] > 0))) {
        throw bad('委托预算 tokens、gpuSeconds、wallSeconds 必须是正整数');
      }
      return { payload, lane: 'delegate' };
    }
    const film = store.readFilm(id);
    // 写了 renderer 时出帧的是它那一套（片子描述契约 3.3）：和签锁、出片链同一口径
    const isCore = (shot) => Boolean(shot) && renderingOf(shot).source === 'core';
    // 终渲档的核验作业要补渲、核对核心镜头，核心帧源在终渲档不出帧：入队之前就拒，不占 core 道（那一道不被抢占，终渲档又没有墙钟上限）
    if (kind === 'verify' && tier === 'final') {
      const shot = film.shots.find(isCore);
      if (shot) {
        const message = `${NOT_YET}：片子里有核心镜头 ${shot.id}，终渲档的核验作业不收`;
        const at = shot.renderer ? `shots/${shot.id}/renderer/source` : `shots/${shot.id}/source`;
        throw new ApiError('contract.unsupported-mode', message, { diagnostics: [diagnostic({ code: 'contract.unsupported-mode', message, at })] });
      }
    }
    // 核验作业给没渲过的镜头补渲，再对核心镜头起 core-render 跑 L2：片子里有核心镜头就算核心作业
    const core = kind === 'render' ? tier !== 'final' && (payload.plan ?? []).some((p) => isCore(film.shots.find((s) => s.id === p.shot)))
      : kind === 'verify' && film.shots.some(isCore);
    const lane = core ? 'core' : kind === 'verify' ? 'verify' : tier === 'final' ? 'final' : 'draft';
    if (core && kind === 'verify' && WALL_MAX[tier] !== undefined) payload = { ...payload, budget: { maxWallMs: WALL_MAX[tier] } };
    // 核心作业入队之前过准入：没声明预算、声明的采样超档位上限、场景包的三角形数超声明，都不进队列（服务端镜像之前刚跑过的，这里不再跑第二遍）
    if (lane === 'core' && kind === 'render' && !preadmitted) {
      const shots = payload.plan.flatMap((p) => {
        const shot = film.shots.find((s) => s.id === p.shot);
        return isCore(shot) ? [{ shot, frames: p.frames.map((f) => f - shot.in) }] : [];
      });
      try {
        admitBudget({ budget: payload.budget, tier, filmDir: store.filmDir(id), shots });
      } catch (e) {
        if (typeof e?.code !== 'string') throw e;
        throw new ApiError(e.code, e.message, { diagnostics: [diagnostic({ code: e.code, message: e.message })] });
      }
    }
    return { payload, lane };
  }

  /** 预准入：只跑 checkAdmission，交回归一化后的 payload。给服务端在把作业镜像进外部队列之前用，镜像与之后的 submit（带 preadmitted）看到的是同一份准入结果与预算，
   *  核心预算只在这一次跑 */
  function preadmit(id, kind, payload) {
    return checkAdmission(id, kind, payload).payload;
  }

  /** 提交作业并开跑：kind 是 render | verify | deliver，payload 进作业记录。交回作业号。
   *  admission 是准入方给的 { poolTarget, onSettle }：池目标随作业记录落盘，作业记录落成终态后通知一次 onSettle(jobOutcome, ledgerRow)。
   *  草稿档的渲染作业里有核心帧源的镜头、片子里有核心镜头的草稿档核验作业，走 core 道：同一个调度器（一块卡）上同时只跑一个，第二个排队。
   *  本地准入在这里再跑一遍（服务端镜像之前的预准入挡不住绕过它的调用方）。opts.preadmitted 只给服务端镜像之前刚跑过 preadmit 的那一条路：
   *  停机与道的推导照做，核心预算（admitBudget）不跑第二遍；不传的调用方照旧跑完整准入 */
  function submit(id, kind, payload, admission = {}, { preadmitted = false } = {}) {
    let lane;
    ({ payload, lane } = checkAdmission(id, kind, payload, { preadmitted }));
    const jobId = store.nextJobId(id);
    const q = queue(id);
    // 准入方给的池目标随作业记录落盘（纯 JSON）；收尾通知留在进程里，按作业号取
    admissions.set(jobId, admission);
    // 入队或启动失败就不留这条准入记录（否则没人会替它发收尾通知）
    let jobRun;
    try {
      q.enqueue({ id: jobId, kind: lane, handler: kind, payload: { film: id, ...payload, ...(admission?.poolTarget ? { poolTarget: admission.poolTarget } : {}) }, rev: payload.rev });
      jobRun = q.runJob(jobId);
    } catch (e) {
      admissions.delete(jobId);
      throw e;
    }
    const done = Promise.resolve(jobRun).then(() => {
      const entry = admissions.get(jobId) ?? {};
      // 执行器跑完了：作业记录刚落成终态，这时才通知，钩子回头查作业看到的就是终态
      if (entry.pending) {
        // 终态以落盘的作业记录为准：结论或账本写不了盘时执行器会抛出去，记录是 failed，不是执行器预判的状态；ok 严格跟着终态走
        const state = q.getJob(jobId).status;
        const jobOutcome = { ...entry.pending.jobOutcome, status: state, ok: state === 'succeeded' && entry.pending.jobOutcome.ok };
        settle(jobId, entry.onSettle, jobOutcome, entry.pending.ledgerRow);
        return;
      }
      // 排队时取消不会进入执行器，仍然留下这次作业的终态账目。
      const state = q.getJob(jobId).status;
      const saved = join(jobDir(id, jobId), 'outcome.json');
      if (state === 'canceled' && !existsSync(saved)) {
        const ledgerRow = { step: `job.${kind}`, job: jobId, rev: payload.rev, status: 'canceled', ok: false, wallMs: 0, gpuSeconds: 0, tokens: 0, modelTokens: 0, frames: 0 };
        let ledgerPersisted = false;
        try {
          store.ledger(id, ledgerRow);
          ledgerPersisted = true;
        } catch { /* 账本写不了盘：通知照发，账本行交 null */ }
        settle(jobId, entry.onSettle, { job: jobId, film: id, kind, rev: payload.rev, status: 'canceled', ok: false, wallMs: 0, outcome: null, poolTarget: entry.poolTarget ?? null }, ledgerPersisted ? ledgerRow : null);
      } else if (TERMINAL.has(state)) {
        // 执行器没走到记账那一步就到了终态（记账前抛了，或者被中止后拖过了收尾宽限期、作业先被判 canceled）：没有可交的结论与账本行，照样通知一次
        settle(jobId, entry.onSettle, { job: jobId, film: id, kind, rev: payload.rev, status: state, ok: false, wallMs: 0, outcome: null, poolTarget: entry.poolTarget ?? null }, null);
      }
    }).finally(() => {
      // 无论通知发没发成或 runJob 是否 reject，这条准入记录到此为止，不在进程里留着
      admissions.delete(jobId);
    });
    running.set(jobId, done);
    done.then(() => running.delete(jobId), () => running.delete(jobId));
    return jobId;
  }

  // 委托作业：编排进程只发 HTTP、不占显存，所以不进 GPU 调度器（否则它等自己触发的 render/deliver 子作业会自死锁）。
  // 队列跑作业必经调度器，它的 stopped 也只留给抢占，所以委托作业照 job/0.1 的字段自己写 jobs/<作业号>/job.json（路径取自队列的 jobFile），
  // 读、等、取消已停下的作业都走队列的 getJob，和普通作业一条路；重启后碰到磁盘仍在 running 的委托作业会自动收敛成 stopped（interrupted）。
  const delegates = new Map();

  /** 进程重启后遗留在磁盘的 running 委托作业已无编排闭包，立即收敛成 stopped（interrupted）并补齐结论。 */
  function recoverDelegate(id, jobId) {
    const q = queue(id);
    const job = q.getJob(jobId);
    if (job.handler !== 'delegate' || TERMINAL.has(job.status) || running.has(jobId)) return job;
    const file = q.jobFile(jobId);
    const open = job.steps.filter((s) => s.attempt === job.attempt && !s.endEvent).at(-1);
    const append = (type, details) => {
      const seq = (job.events.at(-1)?.seq ?? 0) + 1;
      job.events.push({ seq, attempt: job.attempt, type, ...details });
      return seq;
    };
    if (open) {
      open.status = 'stopped';
      open.endEvent = append('step-end', { name: open.name, status: 'stopped' });
    }
    job.status = 'stopped';
    append('stopped', { reason: 'interrupted' });
    const dir = jobDir(id, jobId);
    const outFile = join(dir, 'outcome.json');
    if (!existsSync(outFile)) {
      mkdirSync(dir, { recursive: true });
      writeJsonAtomic(outFile, {
        ok: true,
        data: { stoppedReason: 'interrupted', bestRev: job.payload?.rev ?? store.rev(id) },
        outputs: [],
        next: [{ verb: `GET /v1/films/${id}/ledger`, why: '看这部片花了多少' }],
        cost: { tokens: 0, gpuSeconds: 0, wallMs: 0 },
        frames: 0,
      });
    }
    if (!store.readLedger(id).some((r) => r.step === 'job.delegate' && r.job === jobId)) {
      store.ledger(id, { step: 'job.delegate', job: jobId, rev: job.payload?.rev ?? store.rev(id), status: 'stopped', ok: true, wallMs: 0, gpuSeconds: 0, tokens: 0, modelTokens: 0, frames: 0 });
    }
    writeJsonAtomic(file, job);
    return job;
  }

  /** 提交委托作业：run({ signal, onTokens }) 交回编排结论 { status, stoppedReason?, stoppedAt?, failedAt?, bestRev, cost, outputs }。交回作业号。
   *  admission 同 submit：{ poolTarget, onSettle } */
  function submitDelegate(id, run, admission = {}) {
    assertNotClosing();
    const jobId = store.nextJobId(id);
    let file, job, runningJob;
    const event = (target, type, details) => target.events.push({ seq: target.events.length + 1, attempt: 1, type, ...details });
    const save = (target = job) => writeDelegateJob(file, target);
    // 终态始终基于 running 基线构造并先写盘、写成了才换掉内存里的记录：写不了盘时内存与磁盘保持一致，兜底重写也不会产生重复终态事件
    const finish = (status, reason, errorMessage) => {
      const draft = globalThis.structuredClone(runningJob);
      if (errorMessage !== undefined) draft.error = errorMessage;
      const step = draft.steps[0];
      step.status = status === 'succeeded' || status === 'failed' ? status : 'stopped';
      step.endEvent = event(draft, 'step-end', { name: step.name, status: step.status });
      draft.status = status;
      event(draft, status, reason && { reason });
      save(draft);
      job = draft;
    };
    admissions.set(jobId, admission);
    try {
      const poolTarget = admission?.poolTarget;
      file = queue(id).jobFile(jobId);
      job = {
        format: 'job/0.1', id: jobId, request: { kind: 'delegate', vramMB: 0 }, handler: 'delegate',
        payload: { film: id, rev: store.rev(id), ...(poolTarget ? { poolTarget } : {}) }, keep: 'none',
        status: 'running', attempt: 1, events: [], steps: [],
      };
      event(job, 'queued');
      event(job, 'running');
      job.steps.push({ name: 'orchestrate', attempt: 1, startEvent: event(job, 'step-start', { name: 'orchestrate' }) });
      runningJob = globalThis.structuredClone(job);
      save();
    } catch (e) {
      // 第一笔记录落盘前任何步骤抛错：这个作业没有开始过，不留准入记录
      admissions.delete(jobId);
      throw e;
    }
    const controller = new globalThis.AbortController();
    const acc = { gpuSeconds: 0, frames: 0, tokens: 0, start: monotonicMs() };
    delegates.set(jobId, controller);
    progress.set(jobId, acc);
    const done = (async () => {
      let res;
      try {
        res = await run({ signal: controller.signal, onTokens: (n) => { if (Number.isFinite(n) && n > 0) acc.tokens += Math.round(n); } });
      } catch (e) { res = { status: 'failed', message: sanitizeErrorText(e?.message) || '委托编排失败' }; }
      let wallMs = 0, ledgerRev = job.payload.rev, delegateTokens = 0;
      let ledgerPersisted = false;
      try {
        if (controller.signal.aborted) res = { ...res, status: 'canceled' };
        else if (!TERMINAL.has(res?.status)) res = { status: 'failed', message: '委托编排没有交回结论' };
        const { status, cost = {}, delegateTokens: tokens = cost.tokens ?? 0, outputs = [], message, ...data } = res;
        delegateTokens = tokens;
        ledgerRev = data.bestRev ?? job.payload.rev;
        wallMs = Math.round(monotonicMs() - acc.start);
        const outcome = status === 'failed'
          ? { ok: false, code: 'contract.bad-value', message: message ?? `委托出片没有完成（${data.failedAt ?? '未知步骤'}）`, data, outputs, next: [{ verb: `GET /v1/films/${id}/ledger`, why: '看花了多少、停在哪' }] }
          : { ok: true, data, outputs, next: [{ verb: `GET /v1/films/${id}/ledger`, why: '看这部片花了多少' }] };
        outcome.cost = { tokens: cost.tokens ?? 0, gpuSeconds: r3(cost.gpuSeconds ?? 0), wallMs };
        outcome.frames = 0;
        mkdirSync(jobDir(id, jobId), { recursive: true });
        writeOutcomeAtomic(jobDir(id, jobId), outcome);
        // 先确认 job.json 终态落盘再追加只增不减的 ledger.jsonl：避免首次 finish() 瞬时失败而兜底 finish('failed') 成功时
        // 留下 ledger.jsonl=succeeded 与 job.json=failed 的状态分裂
        finish(status, status === 'canceled' ? 'canceled' : data.stoppedReason, status === 'failed' ? outcome.message : undefined);
        const ledgerRow = { step: 'job.delegate', job: jobId, rev: ledgerRev, status, ok: outcome.ok, wallMs, gpuSeconds: 0, tokens: 0, modelTokens: delegateTokens, frames: 0 };
        store.ledger(id, ledgerRow);
        ledgerPersisted = true;
        // 记录落成终态、结论与账本都在盘上，这时才通知；ok 只在终态是 succeeded 时为真（stopped、canceled 的结论 ok 是 true，但作业没成）
        settle(jobId, admission?.onSettle, { job: jobId, film: id, kind: 'delegate', rev: ledgerRow.rev, status, ok: status === 'succeeded', wallMs, outcome, poolTarget: admission?.poolTarget ?? null }, ledgerRow);
      } catch (e) {
        // 结论、记录或账本写不了盘：记录尽量收在 failed，等的人才不会一直轮询。这个 promise 没人接，不能 reject。
        const settleWallMs = wallMs || Math.round(monotonicMs() - acc.start);
        let failedPersisted = false, persistError = null;
        try {
          // 结论可能已经写下、记录或账本没写上：先落 failed 终态再清掉过期结论，免得 failed 记录配一份说成功的结论
          const errMsg = sanitizeErrorText(e?.message) || '委托结论落盘失败';
          finish('failed', undefined, errMsg);
          failedPersisted = true;
          try { rmSync(join(jobDir(id, jobId), 'outcome.json'), { force: true }); } catch { globalThis.console.warn('作业结论清理失败'); }
        } catch (persist) {
          // 盘还是写不了：内存与磁盘上的记录保持原样
          persistError = persist;
        }
        // 终态以落盘的记录为准（persisted terminal state guard）：failed 落了盘才补记一致的 failed 账本并通知。
        // 连 failed 都写不上盘时 job.json 仍是 running，不提前追加账本也不向策略钩子谎报结案：只记服务端日志，
        // 磁盘上遗留的 running 记录归重启后的恢复（recoverDelegate）收敛
        if (failedPersisted) {
          let failedLedgerRow = null;
          if (!ledgerPersisted) {
            const row = { step: 'job.delegate', job: jobId, rev: ledgerRev, status: 'failed', ok: false, wallMs: settleWallMs, gpuSeconds: 0, tokens: 0, modelTokens: delegateTokens, frames: 0 };
            try {
              store.ledger(id, row);
              failedLedgerRow = row;
            } catch { /* 账本写不了盘：通知照发，账本行交 null */ }
          }
          settle(jobId, admission?.onSettle, { job: jobId, film: id, kind: 'delegate', rev: ledgerRev, status: 'failed', ok: false, wallMs: settleWallMs, outcome: null, poolTarget: admission?.poolTarget ?? null }, failedLedgerRow);
        } else {
          globalThis.console.error(`[delegate] 作业 ${jobId} 的结论落盘失败（${formatErrorForLog(e)}），failed 终态也写不了盘（${formatErrorForLog(persistError)}）：作业记录仍是 ${job.status}，不发收尾通知`);
        }
      } finally {
        delegates.delete(jobId);
        progress.delete(jobId);
        admissions.delete(jobId);
      }
    })();
    running.set(jobId, done);
    done.then(() => running.delete(jobId), () => running.delete(jobId));
    return jobId;
  }

  const statusOf = (id, jobId) => recoverDelegate(id, jobId).status;

  /** 等：until 是 'done'（到终态）或 'change'（状态变了）；最多等 seconds 秒 */
  function wait(id, jobId, seconds, until = 'done') {
    const first = statusOf(id, jobId);
    if (TERMINAL.has(first) || !(seconds > 0)) return Promise.resolve();
    return new Promise((resolve) => {
      const stop = () => { clearTimeout(deadline); clearInterval(poll); waiters.delete(stop); resolve(); };
      const deadline = setTimeout(stop, seconds * 1000);
      // 每 40 毫秒看一次作业记录
      const poll = setInterval(() => {
        const now = statusOf(id, jobId);
        if (TERMINAL.has(now) || (until === 'change' && now !== first)) stop();
      }, 40);
      waiters.add(stop);
    });
  }

  /** 作业现在的样子：{ job, terminal, base（状态、阶段、最近 5 条事件、累计成本）, outcome（结论，没有是 null） } */
  function view(id, jobId) {
    const job = recoverDelegate(id, jobId);
    const terminal = TERMINAL.has(job.status);
    const open = job.steps.filter((s) => s.attempt === job.attempt && !s.endEvent).at(-1);
    const file = join(jobDir(id, jobId), 'outcome.json');
    const outcome = terminal && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    const live = progress.get(jobId);
    const cost = outcome
      ? { gpuSeconds: outcome.cost.gpuSeconds, wallMs: outcome.cost.wallMs, tokens: outcome.cost.tokens, frames: outcome.frames }
      : { gpuSeconds: r3(live?.gpuSeconds ?? 0), wallMs: live ? Math.round(monotonicMs() - live.start) : 0, tokens: live?.tokens ?? 0, frames: live?.frames ?? 0 };
    const events = job.events.slice(-5).map((e) => ({ seq: e.seq, type: e.type, ...(e.name ? { name: e.name } : {}), ...(e.status ? { status: e.status } : {}), ...(e.reason ? { reason: e.reason } : {}) }));
    return {
      job, terminal, outcome,
      base: { job: jobId, verb: job.handler, status: job.status, stage: terminal ? null : open?.name ?? null, rev: job.payload.rev, events, cost,
        eventCounts: { expectedCount: job.events.length, actualCount: events.length },
        ...(!outcome?.data?.items ? { expectedCount: job.events.length, actualCount: events.length } : {}) },
    };
  }

  /** 取消：没到终态的发取消信号并等它停下；已经到终态的原样交回 */
  async function cancel(id, jobId) {
    const q = queue(id);
    const job = recoverDelegate(id, jobId);
    const del = delegates.get(jobId);
    const cancelChildren = () => Promise.all([...running.keys()]
      .filter((otherId) => otherId !== jobId && store.filmOfJob(otherId) === id && !delegates.has(otherId))
      .map((otherId) => cancel(id, otherId)));
    if (del) {
      del.abort();
      await Promise.all([running.get(jobId), cancelChildren()]);
      // 再扫一遍：覆盖在 del.abort() 发出瞬间刚落进队列的子作业。
      await cancelChildren();
    } else {
      if (!TERMINAL.has(job.status)) await Promise.resolve().then(() => q.cancelJob(jobId)).catch(() => undefined);
      await running.get(jobId);
    }
    return q.getJob(jobId).status;
  }

  /** 同步关闭新作业与审片准入（关停开始时在停止监听前立即调用，杜绝已接收请求在等待期间偷渡入队） */
  function beginClosing() {
    closing = true;
  }

  /** 关服务时：先关准入，放掉所有在等的长轮询，按单调时钟上限取消还在跑的作业与审片补渲，并关闭队列轮询器 */
  async function cancelAll({ timeoutMs = stopLimit } = {}) {
    closing = true;
    for (const stop of [...waiters]) stop();
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : stopLimit;
    const deadline = monotonicMs() + limit;
    shutdownDeadline = shutdownDeadline === null ? deadline : Math.min(shutdownDeadline, deadline);
    for (const r of activeReviews) {
      try { r.controller.abort('canceled'); } catch { globalThis.console.warn('审片取消失败'); }
    }
    const tasks = [
      ...[...running.keys()].map((jobId) => cancel(store.filmOfJob(jobId), jobId).catch(() => undefined)),
      ...[...activeReviews].map((r) => Promise.resolve(r.promise).catch(() => undefined)),
    ];
    let timedOut = false;
    if (tasks.length > 0) {
      let timer;
      const doneAll = Promise.allSettled(tasks).then(() => false);
      const expired = new Promise((resolve) => {
        const arm = () => {
          const left = deadline - monotonicMs();
          if (left <= 0) return resolve(true);
          timer = setTimeout(arm, Math.max(1, Math.ceil(left)));
        };
        arm();
      });
      try {
        timedOut = await Promise.race([doneAll, expired]);
      } finally {
        clearTimeout(timer);
      }
    }
    for (const q of queues.values()) {
      try { q.close(); } catch { globalThis.console.warn('队列关闭失败'); }
    }
    const stillActive = running.size > 0 || activeReviews.size > 0;
    const complete = !timedOut && !stillActive;
    const costGap = timedOut ? 'shutdown-timeout' : stillActive ? 'jobs-still-running' : null;
    if (!complete) {
      shutdownIncomplete = true;
      shutdownGap ??= costGap;
    }
    return { ok: complete, complete, timedOut, costGap };
  }

  /** 本进程自启动以来已核实/待补账的显卡秒汇总：任一作业或审片清理未确认、仍在途或数值溢出时一律省略 cost 并报 costGap */
  function usageSummary({ complete: callerComplete = true, costGap: callerGap = null } = {}) {
    let totalMs = 0;
    let totalFrames = 0;
    let verifiedCount = 0;
    let firstGap = null;
    const records = [];
    const addVerified = (gpuSeconds, renderedFrames) => {
      if (!(typeof gpuSeconds === 'number' && Number.isFinite(gpuSeconds) && gpuSeconds >= 0 && Number.isSafeInteger(renderedFrames) && renderedFrames >= 0)) {
        return false;
      }
      const addMs = Math.round(gpuSeconds * 1000);
      const nextMs = totalMs + addMs;
      const nextFrames = totalFrames + renderedFrames;
      if (!Number.isSafeInteger(addMs) || !Number.isSafeInteger(nextMs) || !Number.isSafeInteger(nextFrames)) {
        firstGap ??= 'usage-overflow';
        return false;
      }
      totalMs = nextMs;
      totalFrames = nextFrames;
      verifiedCount += 1;
      return true;
    };
    for (const row of sessionUsage) {
      records.push(row);
      if (row.status === 'final') {
        addVerified(row.gpuSeconds, row.renderedFrames);
      } else {
        firstGap ??= row.gap || 'cleanup-failed';
        if (row.verified) addVerified(row.verified.gpuSeconds, row.verified.renderedFrames);
      }
    }
    for (const jobId of running.keys()) {
      if (delegates.has(jobId)) continue;
      firstGap ??= 'jobs-still-running';
      const live = progress.get(jobId);
      const verified = live ? { gpuSeconds: r3(live.gpuSeconds), renderedFrames: live.frames } : null;
      if (verified && (verified.gpuSeconds > 0 || verified.renderedFrames > 0)) addVerified(verified.gpuSeconds, verified.renderedFrames);
      records.push({
        film: store.filmOfJob(jobId) ?? null,
        job: jobId,
        step: 'job.running',
        status: 'gap',
        gap: 'jobs-still-running',
        ...(verified && { verified }),
      });
    }
    if (activeReviews.size > 0) {
      firstGap ??= 'jobs-still-running';
      for (const r of activeReviews) {
        const verified = typeof r.getLiveCost === 'function' ? r.getLiveCost() : null;
        if (verified && (verified.gpuSeconds > 0 || verified.renderedFrames > 0)) addVerified(verified.gpuSeconds, verified.renderedFrames);
        records.push({
          film: r.film,
          step: 'review',
          status: 'gap',
          gap: 'jobs-still-running',
          ...(verified && (verified.gpuSeconds > 0 || verified.renderedFrames > 0) ? { verified } : {}),
        });
      }
    }
    if (shutdownIncomplete) firstGap ??= shutdownGap ?? 'shutdown-timeout';
    if (!callerComplete) firstGap ??= callerGap ?? 'cleanup-failed';
    if (callerGap) firstGap ??= callerGap;
    const gpuSeconds = +(totalMs / 1000).toFixed(3);
    if (!Number.isFinite(gpuSeconds) || gpuSeconds < 0 || !Number.isSafeInteger(totalFrames)) {
      return { complete: false, cost: null, costGap: 'usage-overflow', partialCost: null, usageRecords: records };
    }
    if (!firstGap) {
      return { complete: true, cost: { gpuSeconds, renderedFrames: totalFrames }, costGap: null, partialCost: null, usageRecords: records };
    }
    return {
      complete: false,
      cost: null,
      costGap: firstGap,
      partialCost: verifiedCount > 0 ? { gpuSeconds, renderedFrames: totalFrames } : null,
      usageRecords: records,
    };
  }

  /* ---------------- 观测 ---------------- */

  /** 空间查询：对渲出来的帧的元数据问 entities | framing | texts | stats */
  function observeQuery(id, { type, target, frame, tier }) {
    const idx = pickFrames(id, tier);
    const rev = store.rev(id);
    const res = query(idx.records.map((r) => r.meta), { type, target, ...(frame !== undefined ? { frame } : {}) });
    if (!res.ok) {
      throw bad(res.error.message, { hint: res.error.hint ?? `渲过的帧：${idx.records.map((r) => r.frame).join('、')}`, data: { renderedRev: idx.rev, tier: idx.tier } });
    }
    const { ok: _ok, ...answer } = res;
    for (const [key, total] of [['entities', 'totalEntities'], ['texts', 'totalTexts'], ['frames', 'totalFrames']]) {
      if (!(key in answer)) continue;
      answer.expectedCount = answer[total] ?? 0;
      answer.actualCount = answer[key]?.length ?? 0;
    }
    return { data: { ...answer, tier: idx.tier, renderedRev: idx.rev, ...(idx.rev !== rev ? { stale: true, rev } : {}) }, frames: idx.records.length };
  }

  /**
   * 内部联系表与切点条带生成：默认落到 deliver/sheets/<tag>/（供 POST /observe/sheet 使用）；
   * 指定 relDir 时写到独立目录（供 frames 模式审片隔离目录，避免与并发 POST /observe/sheet 或并发审片互相覆盖）。
   */
  function buildSheetFiles(id, { cuts = false, count = 12, tier, relDir: customRelDir, film: givenFilm, rev: givenRev, idx: givenIdx } = {}) {
    const film = givenFilm ?? store.readFilm(id), rev = givenRev ?? store.rev(id);
    const done = givenIdx ? null : delivered(id);
    const fromMaster = !givenIdx && done?.rev === rev && !tier;
    const idx = givenIdx ?? (fromMaster ? null : pickFrames(id, tier));
    const tag = fromMaster ? `rev${rev}-master` : `rev${idx.rev}-${idx.tier}`;
    const relDir = customRelDir ?? `sheets/${tag}`;
    const outDir = join(deliverDir(id), relDir);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    let source, have;
    if (fromMaster) {
      source = { video: done.master, fps: film.output.fps };
      have = new Set(span(0, film.output.frames));
    } else {
      const byFrame = new Map(idx.records.map((r) => [r.frame, r.png]));
      const last = Math.max(...byFrame.keys());
      // observe 按「帧号 → 第几个文件」取帧：没渲的帧号用一张渲过的垫位，下面只点渲过的帧号，垫位的不会被读到
      source = { frames: span(0, last + 1).map((f) => byFrame.get(f) ?? idx.records[0].png), start: 0 };
      have = new Set(byFrame.keys());
    }
    const all = [...have].sort((a, b) => a - b);
    const n = Math.min(count, all.length);
    const pick = n === 1 ? [all[0]] : Array.from({ length: n }, (_, i) => all[Math.round((i * (all.length - 1)) / (n - 1))]);
    const sheet = buildContactSheet({ ...source, pick: [...new Set(pick)], out: join(outDir, 'contact.png'), cellWidth: SHEET_CELL });
    if (!sheet.ok) throw new ApiError(sheet.error.code, sheet.error.message, { hint: sheet.error.hint });
    const files = [`${relDir}/contact.png`];
    const data = {
      source: fromMaster ? 'master' : 'frames', tier: fromMaster ? 'final' : idx.tier, renderedRev: fromMaster ? rev : idx.rev, ...(!fromMaster && idx.rev !== rev ? { stale: true, rev } : {}),
      contact: { file: 'contact.png', grid: sheet.summary.grid, cell: sheet.summary.cell, frames: sheet.cells.map((c) => c.frame) },
    };
    if (cuts) {
      const at = (film.transitions ?? []).map((t) => t.at);
      const ready = at.filter((c) => span(c - CUT_BEFORE, c + CUT_AFTER + 1).every((f) => have.has(f)));
      data.expectedCount = at.length;
      data.actualCount = 0;
      data.items = [];
      if (ready.length) {
        const strips = buildCutStrips({ ...source, cuts: ready, outDir: join(outDir, 'cuts'), cellWidth: SHEET_CELL });
        if (!strips.ok) throw new ApiError(strips.error.code, strips.error.message, { hint: strips.error.hint });
        data.items = strips.summary.cuts.map((c) => ({ cut: c.cut, cutDiff: c.cutDiff, postDiff: c.postDiff, flags: c.flags }));
        data.actualCount = data.items.length;
        for (const c of ready) files.push(`${relDir}/cuts/cut-${c}.png`);
      }
      const lost = at.filter((c) => !ready.includes(c));
      if (lost.length) data.missingCuts = lost.map((c) => ({ cut: c, need: [c - CUT_BEFORE, c + CUT_AFTER] }));
    }
    const outputs = customRelDir ? [] : files.map((rel, i) => output(id, i ? 'cut-strip' : 'contact', rel));
    return { data, outputs, frames: sheet.cells.length, images: files.map((rel, i) => ({ name: i ? 'cut' : 'contact', path: join(deliverDir(id), rel) })) };
  }

  /**
   * 联系表与切点条带。当前修订交付过就从成片取（每一帧都有）；否则用渲出来的预览帧：
   * 帧号照全片帧号标，没渲的帧不进表；切点条带只出六个邻帧都渲过的切点，别的切点记进 missingCuts。
   */
  function observeSheet(id, { cuts = false, count = 12, tier }) {
    return buildSheetFiles(id, { cuts, count, tier });
  }

  /** 成片量测：交付规格、响度、黑帧与冻结、切点。要先交付过 */
  async function observeMetrics(id, { metrics }) {
    const done = delivered(id);
    if (!done) throw bad('还没有成片：成片量测要先交付', { hint: '先 POST deliver', next: [{ verb: `POST /v1/films/${id}/deliver`, why: '终渲出成片' }] });
    const names = metrics?.length ? [...new Set(metrics)] : Object.keys(METRICS);
    const items = [];
    for (const name of names) {
      let m;
      try {
        m = await METRICS[name](done.master);
      } catch (err) {
        if (name === 'audioLoudness' && isMissingAudioError(err) && await probeHasAudio(done.master) === false) {
          m = { unit: 'LUFS', value: null, details: { status: 'no-audio', truePeakDbtp: null } };
        } else {
          throw new ApiError('failure.ffmpeg', `成片量测 ${name} 失败`);
        }
      }
      if (m.value === null && m.details?.code === 'tool-missing') throw new ApiError('env.ffmpeg-missing', `找不到 ${m.details.tool ?? 'ffmpeg'}：量测 ${name} 跑不了`, { hint: '在服务器上装 FFmpeg（带 ffprobe）' });
      items.push({ metric: name, unit: m.unit, value: m.value, ...(m.details ? { details: m.details } : {}) });
    }
    const rev = store.rev(id);
    return {
      data: { expectedCount: names.length, actualCount: items.length, items, masterRev: done.rev, ...(done.rev !== rev ? { stale: true, rev } : {}) },
      outputs: [{ kind: 'master', url: url(id, `${done.job}/bundle/master.mp4`) }],
    };
  }

  /* ---------------- 审片 ---------------- */

  const pendingReviewKeyframes = new Map();

  /**
   * frames 模式审片的原尺寸关键帧（严格按 reviewKeyframeNumbers 顺序，每张 PNG 宽高严格等于 film.output.size）：
   * - 优先复用当前修订 frames-final.json 中已存在的原尺寸目标中点帧（全部命中时零额外渲染）；
   * - 缺失或仅渲染了半尺寸帧时，基于审片专用 reviewFilm 浅拷贝（剥离 delivery.layers、将缩小的 tiers.final.scale 归一为 1）
   *   仅对缺失的目标中点帧以 final 档补渲到 review/rev-<rev>/keyframes，不改写 frames-final.json，帧结果照常入 shotCache；
   * - 补渲后若仍有目标中点帧缺失或尺寸不合，显式报错，绝不静默以空关键帧进入 L5；
   * - 同片同修订并发审片共享同一次在途补渲，仅由发起方如实回报 { frames, gpuSeconds }，搭便车调用方记 { frames: 0, gpuSeconds: 0 }。
   */
  async function resolveFrameReviewKeyframes(id, { film, rev, outDir, onCost }) {
    const key = `${id}:${rev}`;
    const inflight = pendingReviewKeyframes.get(key);
    if (inflight) {
      try {
        const shared = await inflight;
        return { reviewId: null, images: shared.images, frames: 0, gpuSeconds: 0, usageComplete: true, costGap: null };
      } catch (e) {
        // 搭便车方返回私有错误副本，绝不与发起方共享错误实例或 err.ledgerCost（防止并发审片重复计费）
        throw e instanceof ApiError
          ? new ApiError(e.code, e.message, { status: e.status, hint: e.hint, data: e.data, diagnostics: e.diagnostics })
          : Object.assign(new Error(e?.message ?? '审片原尺寸关键帧补渲失败'), {
            ...(e?.code ? { code: e.code } : {}),
            ...(e?.status !== undefined ? { status: e.status } : {}),
          });
      }
    }
    assertNotClosing();
    const reviewId = randomUUID();
    let renderedFrames = 0;
    let gpuSeconds = 0;
    let costGap = null;
    const controller = new globalThis.AbortController();
    const reviewEntry = {
      film: id,
      controller,
      promise: null,
      getLiveCost: () => ({ gpuSeconds: r3(gpuSeconds), renderedFrames }),
    };
    const task = (async () => {
      const targetFrames = reviewKeyframeNumbers(film);
      if (!targetFrames.length) return { reviewId: null, images: [], frames: 0, gpuSeconds: 0, usageComplete: true, costGap: null };
      const targetSize = film?.output?.size;
      const keyframeByFrame = new Map();
      const finalIdx = framesOf(id, 'final');
      if (finalIdx?.rev === rev) {
        for (const r of finalIdx.records ?? []) {
          if (targetFrames.includes(r.frame) && hasFullSizePng(r, targetSize)) {
            keyframeByFrame.set(r.frame, r.png);
          }
        }
      }
      const missingFrames = targetFrames.filter((f) => !keyframeByFrame.has(f));
      if (missingFrames.length) {
        const ws = store.workspace(id);
        const snapshot = ws.openSnapshot(ws.snapshot({ rev }));
        const snapFilm = JSON.parse(readFileSync(join(snapshot.dir, 'film.json'), 'utf8'));
        const lockFile = join(snapshot.dir, 'film.lock');
        if (!existsSync(lockFile)) throw new ApiError('env.lock-required', `修订 ${rev} 没有 film.lock`);
        const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
        const reviewShots = (snapFilm.shots ?? []).map(reviewShotForFullSize);
        const reviewDelivery = snapFilm.delivery
          ? Object.fromEntries(Object.entries(snapFilm.delivery).filter(([k]) => k !== 'layers'))
          : undefined;
        const reviewFilm = {
          ...snapFilm,
          ...(reviewDelivery ? { delivery: reviewDelivery } : {}),
          shots: reviewShots,
        };
        const assigned = new Set();
        const plan = [];
        for (const shot of reviewFilm.shots) {
          const frames = missingFrames.filter((f) => !assigned.has(f) && f >= shot.in && f < shot.out);
          if (!frames.length) continue;
          for (const f of frames) assigned.add(f);
          plan.push({ shot, frames });
        }
        if (plan.length) {
          const planShots = plan.map((p) => p.shot);
          const { lutPath, viewChain } = await viewFor(lock, planShots);
          const kfDir = join(outDir, 'keyframes');
          mkdirSync(kfDir, { recursive: true });
          let inputDir = snapshot.dir;
          let snapCopyDir = null;
          let pool = null;
          try {
            if (planShots.some((shot) => renderingOf(shot).source === 'blender')) {
              snapCopyDir = join(kfDir, '.input');
              rmSync(snapCopyDir, { recursive: true, force: true });
              cpSync(snapshot.dir, snapCopyDir, { recursive: true });
              inputDir = snapCopyDir;
            }
            pool = sourcePool({
              library: typeof library === 'function' ? library() : library,
              workspace: inputDir,
              blenderBin: blenderInfo()?.bin,
              signal: controller.signal,
              stopTimeoutMs: stopLimit,
              ...(registry ? { registry } : {}),
            });
            const { records } = await renderPlan({
              film: reviewFilm,
              lock,
              filmDir: inputDir,
              tier: 'final',
              plan,
              outDir: kfDir,
              pool,
              signal: controller.signal,
              lutPath,
              viewChain,
              cache: shotCache(id),
              onFrame(seconds) {
                renderedFrames++;
                gpuSeconds += seconds;
                emitCheckpoint();
              },
              onInFlightGpu(seconds, info) {
                if (Number.isFinite(seconds) && seconds > 0) gpuSeconds += seconds;
                if (info?.unmetered) costGap ??= info.unmetered;
                emitCheckpoint();
              },
            });
            for (const r of records) {
              if (hasFullSizePng(r, targetSize)) keyframeByFrame.set(r.frame, r.png);
            }
          } finally {
            const cleanup = pool ? await pool.stop({ timeoutMs: effectiveStopMs() }) : { complete: true };
            if (!cleanup.complete) {
              costGap ??= cleanup.timedOut ? 'cleanup-timeout' : 'cleanup-failed';
            }
            if (snapCopyDir) rmSync(snapCopyDir, { recursive: true, force: true });
          }
        }
      }
      const stillMissing = targetFrames.filter((f) => !keyframeByFrame.has(f));
      if (stillMissing.length) {
        throw new ApiError('contract.delivery-mismatch', '审片原尺寸关键帧补渲缺失', { data: { missingFrames: stillMissing } });
      }
      const images = targetFrames.map((f) => ({ name: `keyframe-f${f}`, path: keyframeByFrame.get(f) }));
      return { reviewId, images, frames: renderedFrames, gpuSeconds: r3(gpuSeconds), usageComplete: !costGap, costGap };
    })();
    reviewEntry.promise = task;
    activeReviews.add(reviewEntry);
    pendingReviewKeyframes.set(key, task);
    try {
      return await task;
    } finally {
      activeReviews.delete(reviewEntry);
      const roundedGpu = r3(gpuSeconds);
      const usageComplete = !costGap;
      if (renderedFrames > 0 || roundedGpu > 0 || !usageComplete) {
        sessionUsage.push({
          reviewId,
          film: id,
          step: 'review',
          status: usageComplete ? 'final' : 'gap',
          ...(usageComplete
            ? { gpuSeconds: roundedGpu, renderedFrames }
            : { gap: costGap, gaps: [costGap], verified: { gpuSeconds: roundedGpu, renderedFrames } }),
        });
        emitCheckpoint();
      }
      onCost?.({ reviewId, frames: renderedFrames, gpuSeconds: roundedGpu, usageComplete, costGap });
      if (pendingReviewKeyframes.get(key) === task) pendingReviewKeyframes.delete(key);
    }
  }

  /**
   * L5 审片。没配置审片模型：status 是 not-run，写明原因，不取材料。配置了：当前修订交付过就从成片取联系表、切点条带、原尺寸关键帧和响度表，
   * 否则用渲出来的预览帧出联系表并保证补齐按镜头中点挑选的原尺寸关键帧（没有声音量测）。结果写到 deliver/review/rev-<修订号>.json。L5 只是意见，不改硬门的判定。
   */
  async function review(id, { brief }, { deferRelease = false } = {}) {
    assertNotClosing();
    const film = store.readFilm(id), rev = store.rev(id), meta = store.readMeta(id);
    const relDir = `review/rev-${rev}`;
    const outDir = join(deliverDir(id), relDir);
    mkdirSync(outDir, { recursive: true });
    let images = [], loudness = null, material = 'none';
    let kfReviewId = null, kfFrames = 0, kfGpuSeconds = 0, kfUsageComplete = true, kfCostGap = null;
    const settleReviewFailure = (err, tokens = 0) => {
      if (!(tokens > 0 || kfFrames > 0 || kfGpuSeconds > 0 || !kfUsageComplete)) return err;
      // 使用请求私有的错误对象携带 ledgerCost，绝不向可能共享的异常对象挂账，同时覆盖关停跳过 L5 模型调用的路径
      const ownErr = err instanceof ApiError
        ? new ApiError(err.code, err.message, { status: err.status, hint: err.hint, data: err.data, diagnostics: err.diagnostics })
        : Object.assign(new Error(err?.message ?? '审片关键帧补渲失败'), {
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.status !== undefined ? { status: err.status } : {}),
          cause: err,
        });
      if (deferRelease) {
        ownErr.ledgerCost = {
          ...(kfReviewId ? { reviewId: kfReviewId } : {}),
          frames: kfFrames,
          gpuSeconds: kfGpuSeconds,
          tokens,
          ...(!kfUsageComplete ? { usageComplete: false, costGap: kfCostGap } : {}),
        };
        return ownErr;
      }
      try {
        store.ledger(id, {
          step: 'review', ok: false, wallMs: 0, gpuSeconds: kfGpuSeconds, tokens: 0, modelTokens: tokens, frames: kfFrames,
          ...(!kfUsageComplete ? { usageComplete: false, costGap: kfCostGap } : {}),
        });
      } catch {
        recordLedgerWriteGap(id, { step: 'review', reviewId: kfReviewId, frames: kfFrames, gpuSeconds: kfGpuSeconds });
      }
      return err;
    };
    if (reviewer) {
      const done = delivered(id);
      if (done?.rev === rev) {
        const matDir = join(outDir, `materials-${randomUUID().slice(0, 8)}`);
        images = reviewMaterials({ master: done.master, fps: film.output.fps, film, outDir: matDir });
        loudness = JSON.parse(readFileSync(join(done.dir, 'report.json'), 'utf8')).loudness ?? null;
        material = 'master';
      } else {
        const picked = pickFrames(id);
        const renderedRev = picked.rev;
        if (renderedRev !== rev) throw bad('审片材料已过期，请先重渲当前修订', { data: { renderedRev, rev }, hint: '先 POST render，再 POST review' });
        const sheetRelDir = `${relDir}/materials-${randomUUID().slice(0, 8)}`;
        const sheetImages = buildSheetFiles(id, { cuts: true, count: 12, relDir: sheetRelDir, film, rev, idx: picked }).images;
        try {
          const kf = await resolveFrameReviewKeyframes(id, {
            film,
            rev,
            outDir,
            onCost(cost) {
              if (cost.reviewId) kfReviewId = cost.reviewId;
              kfFrames = cost.frames;
              kfGpuSeconds = cost.gpuSeconds;
              if (cost.usageComplete === false) {
                kfUsageComplete = false;
                kfCostGap = cost.costGap ?? 'cleanup-failed';
              }
            },
          });
          if (kf.reviewId) kfReviewId = kf.reviewId;
          kfFrames = kf.frames;
          kfGpuSeconds = kf.gpuSeconds;
          if (kf.usageComplete === false) {
            kfUsageComplete = false;
            kfCostGap = kf.costGap ?? 'cleanup-failed';
          }
          images = [...sheetImages, ...kf.images];
        } catch (err) {
          throw settleReviewFailure(err, 0);
        }
        material = 'frames';
      }
    }
    try {
      assertNotClosing();
    } catch (err) {
      // 关停发生在补渲已完成、进入 L5 之前：跳过模型调用的同时独立结算已完成补渲的帧数与显卡秒
      throw settleReviewFailure(err, 0);
    }
    const lease = openBudgetLease(id);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      lease.close();
    };
    let l5, reviewOutput;
    try {
      l5 = await layerL5({
        reviewer,
        brief: resolveBrief(brief, meta.brief, meta.question?.brief, film.title),
        images,
        loudness,
        film,
        filmId: id,
        question: meta.question ?? null,
        budgetCheck: lease.check,
      });
      const record = { format: 'api-review/0.1', film: id, rev, material, images: images.map((i) => i.name), ...l5 };
      writeJsonAtomic(join(outDir, 'review.json'), record);
      reviewOutput = output(id, 'review', `${relDir}/review.json`);
    } catch (err) {
      const settledTokens = lease.settled;
      release();
      throw settleReviewFailure(err, settledTokens);
    }
    if (!deferRelease) release();
    const opinions = l5.opinions ?? [];
    return {
      data: {
        status: l5.status, ...(l5.reason ? { reason: l5.reason } : {}), ...(l5.stoppedReason ? { stoppedReason: l5.stoppedReason } : {}), ...(l5.model ? { model: l5.model } : {}), ...(l5.grade ? { grade: l5.grade } : {}), rev, material, overridesHardGates: false,
        expectedCount: opinions.length, actualCount: opinions.length, items: opinions, suggestedPredicates: l5.suggestedPredicates ?? [],
        ...(l5.invalidBallots?.length ? { invalidBallots: l5.invalidBallots } : {}),
        ...(!kfUsageComplete ? { usageComplete: false, costGap: kfCostGap } : {}),
      },
      outputs: [reviewOutput],
      tokens: l5.usage?.totalTokens ?? 0,
      frames: kfFrames,
      gpuSeconds: kfGpuSeconds,
      ...(kfReviewId ? { reviewId: kfReviewId } : {}),
      ...(!kfUsageComplete ? { usageComplete: false, costGap: kfCostGap } : {}),
      ...(kfGpuSeconds > 0 ? { cost: { gpuSeconds: kfGpuSeconds } } : {}),
      diagnostics: l5.status === 'failed' ? [diagnostic({ code: 'env.missing-tool', layer: 'L5', severity: 'warning', message: `审片模型没调通：${l5.reason}` }, { layer: 'L5', severity: 'warning' })] : [],
      ...(deferRelease ? { releaseBudgetLease: release } : {}),
    };
  }

  return {
    submit, preadmit, submitDelegate, view, wait, cancel, beginClosing, isClosing: () => closing, cancelAll, usageSummary, recordLedgerWriteGap,
    pendingAdmissions: () => admissions.size,
    observeQuery, observeSheet, observeMetrics, review,
  };
}
