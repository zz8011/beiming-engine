// 渲染、核验、交付三类作业真正干活的地方。全部经各组件的公共入口：
//   帧源经执行器注册表 sources/index.mjs 取（createBuiltinRegistry：sources/blender 的原生 cards-data 资产镜头、host/page 上的 three、
//   只出草稿档的 sources/core；登记进注册表的外部帧源插件 ext.<名字> 同样经这里），不在作业里静态导入哪一个帧源；
//   kernel/eval 的事件表与镜头输入；verify 的 L1、L2（纯函数门、包围盒核对门）、L3（谓词求值、防削弱）；
//   comp 的分流拼接、混音、编码、六件套；observe 的成片量测、联系表与切点条带。
// 帧落盘的布局（每个作业一个目录，在工作区 deliver/ 下，不进修订快照）：
//   <镜头>/layers/r###-f####/{color.f32, objectId.u32}   帧源写的层文件；终渲档另有 delivery.layers 点名的层（depth.f32、normal.f32、lightgroup-<名>.f32 …，规范名）
//   <镜头>/f<全片帧号>.meta.json                          每帧元数据 meta/0.1
//   <镜头>/exr/l<镜头局部帧号>.exr                         场景线性颜色 R、G、B、A（comp 的输入）；终渲档另带 delivery.layers 点名的通道（depth.Z、normal.X…）
//   <镜头>/png/f<全片帧号>.png                             过显示变换的预览（联系表的输入）
// 给了镜头帧缓存（jobs/cache.mjs，A16）时每帧先按六项键查缓存：命中的帧把层文件还原到 <镜头>/layers/cache-f####/，不调帧源；
// 一个镜头全部命中就不为它起帧源会话；交付的 L2 纯函数门对这样的镜头照缓存里这一版过门的记录用。
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, release } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createLogger } from '../../core/foundation/logger.mjs';
import { chromeArgs, chromeExecutable, chromiumExecutablePath, killProcessTreePid, registerManagedPid, unregisterManagedPid } from '../host/page/gpu.mjs';
import { aggregateL5Votes, filterL5SuggestedPredicates, reviewFailure, validateReview } from './agents.mjs';
import { assetPaths } from './assets.mjs';
import {
  DEFAULT_LOCALITY_GROUP, DEFAULT_MAX_WAN_BYTES, branchFilter, parseFps, runCompWorkerJob, runCompWorkerJobSync, runTool, tools as compTools, verifyDeliveryBundle,
} from '../comp/index.mjs';
import { CompError, spillFilter } from '../comp/tool.mjs';
import { parseCardRef, OVERLAY_CARD } from '../cards/runtime.mjs';
import { DEFAULT_STOP_TIMEOUT_MS } from '../host/page/host.mjs';
import { canonicalJson, checkCacheSeams, computeFrameCacheKey, seamSignature } from '../jobs/cache.mjs';
import { outputKeyOf } from '../kernel/contracts/source/check.mjs';
import { eventsTable, renderingOf, shotInput, shotShutterAt, shutterSubs } from '../kernel/eval/index.mjs';
import { audioLoudness, blackFreezeDup, buildContactSheet, buildCutStrips, cutYdif, deliverSpec, videoAliasEdge, videoNoiseResidual } from '../observe/index.mjs';
import { createBuiltinRegistry, executorDigestOf } from '../sources/index.mjs';
import { deinterleaveSoA } from '../../core/comp/aux-channels.mjs';
import { readExr, writeExr } from '../../core/comp/exr.mjs';
import { createExrWriter, writeExrFile } from '../../core/comp/exr-worker.mjs';
import {
  checkL1, DEFAULT_MAX_ALIAS_EDGE, DEFAULT_MAX_NOISE_RESIDUAL, evaluateAssertion, evaluateFloor, guardPredicates, IOU_MIN, parseAssertion, runPureFunctionGate, scopeRange, toVerdict, verifySampledBboxes,
} from '../verify/index.mjs';
import { diagnostic } from './envelope.mjs';
import { BEIMING, engineCodeDigest, liveCardsDigest, monotonicMs, sourceCardDirs, sourceRuntimeProfile, VIEW_SHAPER } from './runtime.mjs';
const logger = createLogger({ stage: 'pipeline' }), pad = (n, w = 4) => String(n).padStart(w, '0');
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
const jsonBytes = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
// cards-data 镜头不读入口文件；页面宿主只放行 beiming/ 里的目录，给它本组件的目录
const PAGE_FILM_DIR = join(BEIMING, 'api');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const coded = (code, message) => Object.assign(new Error(message), { code });
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** 层引用至少要带文件位置和形状 */
const isLayerRef = (l) => isRecord(l) && typeof l.file === 'string' && l.file !== '' && Array.isArray(l.shape) && l.shape.length === 3;
/**
 * 驱动 stop() 的返回值归一成 { ok, complete, timedOut, errors }：内建驱动不交结构化结果（交回 undefined）按清尽算；
 * 交回的结构里有 ok: false、complete: false、timedOut: true 或者 errors 里任何一项，就如实算没清尽。
 */
const stopReport = (value) => {
  if (value === undefined || value === null) return { ok: true, complete: true, timedOut: false, errors: [] };
  if (!isRecord(value)) return { ok: false, complete: false, timedOut: false, errors: [`source-stop-failed: ${String(value)}`] };
  const errors = Array.isArray(value.errors) ? value.errors.filter((e) => typeof e === 'string' && e) : [];
  const timedOut = value.timedOut === true;
  const ok = value.ok !== false && value.complete !== false && !timedOut && errors.length === 0;
  return { ok, complete: ok, timedOut, errors: ok ? errors : (errors.length ? errors : ['source-stop-incomplete']) };
};

// 只读的调用方（规划、查能力声明）没给注册表时用内建的（three、blender、core），一个进程只建一次；
// 池不走它：池会往注册表里登记进程外帧源、停了再注销，一个池登记的不该让别的池看见
let builtin = null;
const defaultRegistry = () => (builtin ??= createBuiltinRegistry());
const fnSourceOf = (fn) => {
  if (typeof fn !== 'function') return null;
  try { return Function.prototype.toString.call(fn); } catch { return null; }
};
/** 判定驱动是否为内建 three / blender 驱动（按内建驱动对象身份与实现成员核对，而非仅看帧源名字符串；DI 注入的同名替身驱动一律返回 false） */
function isBuiltinLegacyDriver(source, driver, caps) {
  if (!sourceRuntimeProfile(source)?.builtinLegacy) return false;
  const ref = defaultRegistry().get(source);
  if (driver === ref) return caps?.executorDigest === undefined;
  return Boolean(driver)
    && driver.name === ref.name
    && driver.pool === ref.pool
    && driver.planRender === ref.planRender
    && driver.executorDigest === ref.executorDigest
    && caps?.executorDigest === undefined
    && fnSourceOf(driver.caps) === fnSourceOf(ref.caps)
    && fnSourceOf(driver.start) === fnSourceOf(ref.start);
}

async function raceMonotonic(promise, deadlineMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    const arm = () => {
      const left = deadlineMs - monotonicMs();
      if (left <= 0) return resolve({ timedOut: true });
      timer = setTimeout(arm, Math.max(1, Math.ceil(left)));
    };
    arm();
  });
  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        (value) => ({ timedOut: false, ok: true, value }),
        (error) => ({ timedOut: false, ok: false, error }),
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 一个作业里用到的帧源：按需起，作业结束 stop。帧源都经执行器注册表取（registry，省略时是内建的 three、blender、core）：
 * 没登记的帧源名在 get 时报 contract.unknown-source；登记了的外部帧源插件（ext.<名字>）按名字起停，和内建的走同一条路。
 * Blender 按 device 分槽（一台设备一个进程），其余帧源一个名字一个会话。
 * renders 是 { 镜头: 次数 }：这个池开出的会话的 render 每调一次记一次（终渲、补渲、L2 的探针都算），一次没调的镜头不出现。
 * budget 是核心作业声明的预算（api/work.mjs 准入过的）：核心帧源照它的 maxWallMs 收 core-render 的进程，不给不限时。
 * stop 受单调时钟上限约束，返回 { ok, complete, timedOut, errors }，便于上层如实标注不完整清理。
 * 池停了之后才起完的帧源照样停掉；没清尽的（不管是一开始就在池里的，还是迟到才起完的）留在池里，下一次 stop() 再停一遍，清尽之前每次 stop() 的结果都只是那一轮的。
 */
export function sourcePool({ library, blenderBin, workspace, budget, signal, stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS, registry = createBuiltinRegistry() } = {}) {
  const slots = new Map(); // 槽（blender:<device> 或帧源名）→ 起好的帧源；没清尽的也留在这里，等下一次 stop()
  const starting = new Map(); // 槽 → 起进程中的 promise（并发的 get 共用一次启动）
  const renders = {};
  const inFlight = new Set();
  const stopLimit = Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0 ? stopTimeoutMs : DEFAULT_STOP_TIMEOUT_MS;
  let stopped = false;
  let stopTask = null; // 进行中的那一轮 stop()：同一轮并发的调用共享它
  let stopResult = null; // 算出来、可以直接交回的结果：池里没有没清尽的帧源时才留作下一次 stop() 的答案
  let launchCleanupIncomplete = false;
  let launchCleanupTimedOut = false;
  const launchErrors = [];
  const stopOne = (src, timeoutMs) => Promise.resolve().then(() => src.stop({ timeoutMs }));
  /**
   * 停一个帧源，结果归一成 { ok, complete, timedOut, errors }：到 deadline 还没落定按超时，抛错按失败，
   * 交回结构化结果的照原样透传（stopReport，没交的按清尽算）
   */
  const stopOnce = async (src, timeoutMs, deadline = monotonicMs() + timeoutMs) => {
    const p = stopOne(src, timeoutMs);
    const res = await raceMonotonic(p, deadline);
    if (res.timedOut) {
      p.catch(() => {});
      return { ok: false, complete: false, timedOut: true, errors: ['source-stop-timeout'] };
    }
    if (!res.ok) {
      const timedOut = Boolean(res.error?.timedOut || String(res.error?.code ?? '').startsWith('timeout.'));
      return { ok: false, complete: false, timedOut, errors: [String(res.error?.message ?? res.error ?? 'source-stop-failed')] };
    }
    return stopReport(res.value);
  };
  const counted = (src) => ({
    async open(input, env, ...rest) {
      const session = await src.open(input, env, ...rest);
      const render = session.render;
      session.render = function (...args) {
        renders[input.shot.id] = (renders[input.shot.id] ?? 0) + 1;
        return render.apply(this, args);
      };
      return session;
    },
  });
  const trackLaunch = (promise, slot) => {
    const wrapped = promise.then(
      async (src) => {
        if (!stopped && !signal?.aborted) return src;
        // 池停了之后才起完：没有进行中的 stop() 轮次时自己停一次；没清尽的句柄留在槽里，下一次 stop() 再停一遍
        if (!stopTask) {
          const report = await stopOnce(src, stopLimit);
          if (report.ok) throw signal?.reason ?? coded('signal.sigterm', '帧源池已停止');
        }
        slots.set(slot, src);
        stopResult = null;
        throw signal?.reason ?? coded('signal.sigterm', '帧源池已停止');
      },
      (err) => {
        if (err?.cleanupIncomplete) {
          launchCleanupIncomplete = true;
          if (err?.timedOut || err?.cleanupError === 'source-stop-timeout' || String(err?.code ?? '').startsWith('timeout.')) launchCleanupTimedOut = true;
          launchErrors.push(String(err.cleanupError ?? err?.message ?? err ?? 'launch-cleanup-incomplete'));
        }
        throw err;
      },
    );
    const settled = wrapped.then(() => {}, () => {});
    inFlight.add(settled);
    settled.finally(() => inFlight.delete(settled));
    return wrapped;
  };
  // 照帧源能力声明给驱动的 start 传它要的：内建驱动按 launchMode 表分发，外部帧源插件的驱动自己管怎么起
  const libOf = () => (typeof library === 'function' ? library() : library);
  const launchModes = {
    blender: (s, d, device) => {
      if (!blenderBin) throw coded('env.missing-tool', '这台服务器上没有 Blender：blender 镜头渲不了');
      return d.start({ blenderBin, assets: assetPaths(workspace), cards: sourceCardDirs(libOf(), s), device });
    },
    page: (s, d) => Promise.resolve().then(() => d.start({ cards: sourceCardDirs(libOf(), s), handleSignals: false, signal, stopTimeoutMs: stopLimit, onCleanupStatus })),
    // 核心帧源只用编好的渲染程序，没有报 env.missing-tool，不在作业里现编；终渲档在 open 时由帧源拒
    core: (_s, d) => d.start({ maxWallMs: budget?.maxWallMs }),
  };
  const launch = (source, driver, device) => launchModes[sourceRuntimeProfile(source)?.launchMode]?.(source, driver, device) ?? driver.start();
  const onCleanupStatus = (info) => {
    if (!info?.incomplete) return;
    launchCleanupIncomplete = true;
    if (info.timedOut) launchCleanupTimedOut = true;
    launchErrors.push(String(info.error ?? 'launch-cleanup-incomplete'));
  };
  async function start(source, device) {
    if (stopped || signal?.aborted) throw signal?.reason ?? coded('signal.sigterm', '帧源池已停止');
    const { driver } = registry.resolveForShot({ source }); // 没登记的帧源名：contract.unknown-source；不服务 batch-spot 通道：contract.unsupported-mode
    const profile = sourceRuntimeProfile(source);
    const slot = profile?.slotByDevice ? `${source}:${device}` : source;
    if (slots.has(slot)) return slots.get(slot);
    if (!starting.has(slot)) {
      const p = trackLaunch(Promise.resolve().then(() => launch(source, driver, device)), slot)
        .then(
          (src) => { slots.set(slot, src); return src; },
          (e) => {
            if (stopped || signal?.aborted) throw signal?.reason ?? e;
            if (profile?.browserLaunchError) throw coded('env.missing-tool', `起不了无头浏览器：${String(e.message).split('\n')[0]}`);
            throw e;
          },
        )
        .finally(() => { starting.delete(slot); });
      starting.set(slot, p);
    }
    return await starting.get(slot);
  }
  return {
    registry,
    renders,
    activeCount: () => slots.size,
    get: async (source, device = 'auto') => counted(await start(source, device)),
    stop({ timeoutMs = stopLimit } = {}) {
      if (stopResult) return stopResult;
      if (stopTask) return stopTask;
      stopped = true;
      const round = (async () => {
        const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : stopLimit;
        const deadline = monotonicMs() + limit;
        const errors = [];
        let timedOut = false;

        if (inFlight.size > 0) {
          const waited = await raceMonotonic(Promise.allSettled([...inFlight]), deadline);
          if (waited.timedOut) {
            timedOut = true;
            errors.push('source-start-timeout');
          }
        }

        // 这一轮要停的是此刻槽里的全部（没清尽的、迟到才起完的都在里面）；之后才落定的句柄留给下一轮
        const targets = [...slots.entries()];
        for (const [slot] of targets) slots.delete(slot);

        const results = await Promise.all(targets.map(async ([slot, src]) => {
          const left = Math.max(1, deadline - monotonicMs());
          const grace = left > 120 ? Math.max(50, Math.floor(left * 0.6)) : left;
          return { slot, src, report: await stopOnce(src, grace, deadline) };
        }));

        for (const r of results) {
          if (r.report.timedOut) timedOut = true;
          errors.push(...r.report.errors);
          if (!r.report.ok) slots.set(r.slot, r.src);
        }
        // 这一轮开始之后才落定、没轮到停的迟到句柄：如实报没清尽
        if (slots.size > results.filter((r) => !r.report.ok).length) errors.push('source-stop-incomplete');
        if (launchCleanupIncomplete) {
          if (launchCleanupTimedOut) timedOut = true;
          errors.push(...launchErrors);
        }
        const ok = errors.length === 0 && !timedOut && !launchCleanupIncomplete;
        return { ok, complete: ok, timedOut, errors };
      })();
      // 还有没清尽的帧源或还在起的帧源：这一轮的结果不是最终结果，下次 stop() 会再停一遍
      stopTask = round.then(
        (result) => { stopTask = null; if (slots.size === 0 && inFlight.size === 0) stopResult = result; return result; },
        (err) => { stopTask = null; throw err; },
      );
      return stopTask;
    },
  };
}

const filmDirOf = (shot, filmDir) => (sourceRuntimeProfile(renderingOf(shot).source)?.usePageFilmDir ? PAGE_FILM_DIR : filmDir);

const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function parseHexLinear(hex) {
  if (typeof hex !== 'string' || !/^#[0-9A-F]{6}$/i.test(hex)) return null;
  return [0, 2, 4].map((i) => srgbToLinear(parseInt(hex.slice(i + 1, i + 3), 16) / 255));
}

/** 颜色层（RGBA f32 交错、预乘）→ EXR 平面 { R, G, B, A }：4 字节对齐时零拷贝视图（否则拷一份），core/comp 的 WASM SIMD128 单遍 4 路解交错；给了 paperLinear 时就地叠到纸底上（不另分配，算术同 f + inv * p）；导出只给单测 */
export function colorChannels(buf, w, h, paperLinear = null) {
  const n = w * h;
  if (buf.byteLength !== n * 16) throw coded('contract.bad-value', `颜色层大小不对：${w}×${h} 要 ${n * 16} 字节，给了 ${buf.byteLength} 字节`);
  const rgba = buf.byteOffset % 4 === 0 ? new Float32Array(buf.buffer, buf.byteOffset, n * 4) : new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + n * 16));
  const ch = deinterleaveSoA(rgba, 4, ['R', 'G', 'B', 'A']), { R, G, B, A } = ch, [pr, pg, pb] = paperLinear ?? [];
  if (paperLinear) for (let i = 0; i < n; i++) { const inv = 1 - A[i]; R[i] += inv * pr; G[i] += inv * pg; B[i] += inv * pb; A[i] = 1; }
  return ch;
}

// 能随帧落盘的辅助层：层文件的类型和分量，照输出通道契约 3.1 的登记表。编号层不带覆盖率（层引用只带 id 一个分量，覆盖率另放一个文件）
const RGB = ['R', 'G', 'B'], XYZ = ['X', 'Y', 'Z'];
/** 3.1 登记表里的八个光路通道（可选） */
const LIGHT_PATHS = ['diffuseDirect', 'diffuseIndirect', 'glossyDirect', 'glossyIndirect', 'transmissionDirect', 'transmissionIndirect', 'emission', 'environment'];
const AUX = {
  objectId: ['u32', ['id']], depth: ['f32', ['Z']], normal: ['f32', XYZ], motion: ['f32', ['X', 'Y']],
  denoiseAlbedo: ['f32', RGB], denoiseNormal: ['f32', XYZ],
  ...Object.fromEntries(LIGHT_PATHS.map((n) => [n, ['f32', RGB]])),
  'lightgroup:*': ['f32', RGB],
};
/** 一个输出通道的层布局 [类型, 分量]：具体的分灯组 lightgroup:<名> 看 lightgroup:* 那一行（和能力声明、规划出帧用的是同一个判法）；不在 3.1 登记表里的名字交 null */
const auxOf = (name) => { const key = outputKeyOf(name); return Object.hasOwn(AUX, key) ? AUX[key] : null; };
/**
 * 一个输出通道在 files 里登记的规范名：通道名加类型的扩展名（编号层 u32，3.1 登记的其余像素层都是 f32）。
 * 分灯组 lightgroup:<名> 里的冒号换成连字符（照 core-render write_passes 的写法）：这个名字还原缓存时就是文件名，Windows 的文件名不收冒号。
 * 外部帧源插件可以交任意工作区相对路径的层文件（source/CONTRACT.md §3.3），所以按通道名索引而不是照搬插件的文件名。
 */
const layerFile = (name) => `${name.replaceAll(':', '-')}.${auxOf(name)?.[0] ?? 'f32'}`;

/**
 * 一帧里点名的辅助层 → EXR 的通道 { 'depth.Z': 平面, 'lightgroup:key.R': 平面, … }，数就是层文件里的；通道名照契约的原样写，层文件按规范名取。
 * 点名的通道不在 3.1 登记表里、这一帧没有这一层、层的大小和分量数对不上：帧源规划出帧时就该报 contract.unsupported-output，真到了这里报登记过的错误码
 */
export function auxChannels(rec, names, n) {
  if (!names.length) return {};
  const out = {};
  for (const name of names) {
    const layout = auxOf(name), file = layerFile(name);
    if (!layout || typeof rec.files?.[file] !== 'string') throw coded('contract.bad-value', `帧 ${rec.frame} 没有 ${name} 层`);
    const [type, components] = layout, b = readFileSync(rec.files[file]), Ctor = type === 'u32' ? Uint32Array : Float32Array;
    if (b.length !== n * components.length * 4) throw coded('contract.bad-value', `帧 ${rec.frame} 的 ${name} 层大小不对`);
    const data = b.byteOffset % 4 === 0 ? new Ctor(b.buffer, b.byteOffset, b.length / 4) : new Ctor(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    Object.assign(out, components.length === 1 ? { [`${name}.${components[0]}`]: data } : deinterleaveSoA(data, components.length, components.map((c) => `${name}.${c}`))); // 单分量零拷贝直赋
  }
  return out;
}

/**
 * 一帧的场景线性 EXR（32 位，默认 RAW、compression: 2 时 ZIPS），core/comp/exr.mjs 写、读得回来（FFmpeg 的 EXR 编码器不写 pixelAspectRatio，那边读不了）。
 * 通道是 R、G、B、A，加上 embed（delivery.layers 点名的辅助层）的 <层>.<分量>，comp 和预览只读颜色；
 * 通道名照契约的原样写（分灯组是 lightgroup:<名>.R），层文件按规范名（lightgroup-<名>.f32）从 rec.files 里取。frameExrSpec 交 writeExr 的参数（给 worker 写线程）。 */
function frameExrSpec(rec, { width, height, paperLinear = null, embed = [], compression = 0 }) {
  return { width, height, compression, channels: { ...colorChannels(readFileSync(rec.color), width, height, paperLinear), ...auxChannels(rec, embed, width * height) } };
}
export function frameExr(rec, { width, height, paperLinear = null, embed = [], compression = 0 }) { return writeExr(frameExrSpec(rec, { width, height, paperLinear, embed, compression })); }

function runFfmpegAsync(bin, args, { what = bin, timeoutMs = 600000, signal } = {}) {
  signal?.throwIfAborted();
  const spilled = spillFilter(args);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, spilled.args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      spilled.cleanup();
      return reject(CompError.toolUnavailable(String(bin), e, what));
    }
    if (child.pid) registerManagedPid(child.pid, { detached: false });
    const errChunks = [];
    let errBytes = 0;
    child.stderr?.on('data', (chunk) => {
      if (errBytes < 65536) { errChunks.push(chunk); errBytes += chunk.length; }
    });
    let settled = false, timedOut = false, aborted = false;
    const deadline = monotonicMs() + Math.max(1, timeoutMs);
    let timer;
    const killChild = () => {
      if (child.pid) killProcessTreePid(child.pid);
      try { child.kill('SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') logger.error(error, { code: 'pipeline.ffmpeg-kill' }); }
    };
    const arm = () => {
      const left = deadline - monotonicMs();
      if (left <= 0) { timedOut = true; killChild(); return; }
      timer = setTimeout(arm, Math.max(1, Math.ceil(left)));
    };
    arm();
    const onAbort = () => { aborted = true; killChild(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (child.pid) unregisterManagedPid(child.pid);
      spilled.cleanup();
      fn();
    };
    child.once('error', (e) => done(() => reject(CompError.toolUnavailable(bin, e, what))));
    child.once('close', (code, sig) => done(() => {
      if (aborted || signal?.aborted) return reject(signal?.reason ?? coded('signal.sigterm', `${what} 已中止`));
      if (timedOut) return reject(CompError.toolTimeout(what, timeoutMs));
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf8');
        return reject(new CompError('failure.ffmpeg', `${what}：${bin} 退出码 ${code ?? sig}：${stderr.trim().split('\n').slice(-3).join(' | ')}`));
      }
      resolve();
    }));
  });
}

/**
 * 一个镜头渲好的帧：颜色转 EXR（场景线性，comp 的输入）和 PNG（过 comp 同一条显示变换，给联系表）。
 * EXR 默认 RAW，可选 ZIPS：单帧直接原子写，多帧走 core/comp 的 worker_threads 块写器（≤ 4 线程、在飞 ≤ 4 帧，出错或中止即停派新帧）；
 * 异步执行 FFmpeg 出 PNG 并响应 signal 中止；临时目录 seq/ 不论成败都在 finally 里清掉。
 */
export async function convertShot(records, shot, { dir, fps, lutPath, viewChain, paperLinear, embed = [], exrCompression = 0, signal, createWriter = createExrWriter, runFfmpeg = runFfmpegAsync, ffmpegBin } = {}) {
  if (!records.length) return;
  signal?.throwIfAborted();
  const ffmpeg = ffmpegBin ?? compTools().ffmpeg, [h, w] = records[0].shape, seq = join(dir, 'seq'), spec = (r) => frameExrSpec(r, { width: w, height: h, paperLinear, embed, compression: exrCompression });
  rmSync(seq, { recursive: true, force: true });
  try {
    for (const d of [seq, join(dir, 'exr'), join(dir, 'png')]) mkdirSync(d, { recursive: true });
    if (records.length === 1) { signal?.throwIfAborted(); writeExrFile(join(seq, `${pad(0)}.exr`), spec(records[0])); } else {
      const workerCount = Math.min(records.length, Math.max(1, Math.min(4, availableParallelism()))), writer = createWriter({ workers: workerCount });
      let nextIndex = 0, failed = false, closeErr;
      const slot = async () => { try { while (!failed && nextIndex < records.length) { signal?.throwIfAborted(); const i = nextIndex++; await writer.write(join(seq, `${pad(i)}.exr`), spec(records[i])); } } catch (e) { failed = true; throw e; } }; // 每槽一次只读、只交一帧；出错同步置 failed，其余槽不再读帧
      try {
        const bad = (await Promise.allSettled(Array.from({ length: workerCount }, () => slot()))).find((s) => s.status === 'rejected');
        if (bad) throw bad.reason;
      } finally { try { await writer.close(); } catch (e) { closeErr = [e]; } } // close 出错不盖住主异常
      if (closeErr) throw closeErr[0];
    }
    signal?.throwIfAborted();
    const filter = branchFilter({ id: shot.id, colorRef: shot.colorRef, count: records.length, transfer: 'linear' }, { size: [w, h], fps: parseFps(fps), view: { lutPath, shaper: VIEW_SHAPER, ...(viewChain ? { chain: viewChain } : {}) } });
    await runFfmpeg(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-f', 'image2', '-framerate', fps, '-start_number', '0', '-i', join(seq, '%04d.exr'),
      '-filter_complex', `[0:v]${filter},format=rgb24[o]`, '-map', '[o]', '-start_number', '0', join(seq, '%04d.png')], { what: '预览 PNG', timeoutMs: ffmpegTimeoutMs(records.length, [w, h]), signal });
    signal?.throwIfAborted();
    records.forEach((r, i) => {
      r.exr = join(dir, 'exr', `l${pad(r.frame - shot.in)}.exr`);
      r.png = join(dir, 'png', `f${pad(r.frame)}.png`);
      renameSync(join(seq, `${pad(i)}.exr`), r.exr);
      renameSync(join(seq, `${pad(i)}.png`), r.png);
    });
  } finally {
    rmSync(seq, { recursive: true, force: true });
  }
}

/* ---------------- 镜头帧缓存的键（A16，设计文档「缓存键」的六项） ---------------- */

const hexOf = (digest) => String(digest).replace(/^sha256:/, '');

/**
 * 帧源照这次请求该出的画幅 [宽, 高]：注册表里这个帧源的出帧计划（纯函数，不起帧源）算的，和它真出帧时用的是同一个函数。
 * 不是 film.output.size：草稿档默认按能力声明缩小，镜头条目的 tiers.<档位>.scale 也能改。算不出来（镜头条目有帧源才判得出的错）交 null；
 * 帧源没登记进注册表是 contract.unknown-source，照常抛。
 */
function renderSize({ film, lock, shot, tier, want, registry = defaultRegistry() }) {
  const driver = registry.get(renderingOf(shot).source); // 没登记的帧源名：contract.unknown-source
  try {
    return driver.planRender(driver.caps(), shot, film.output.size, tier, {}, [...want, 'meta'], { shutterSamples: lock.shots?.[shot.id]?.shutterSamples }).size;
  } catch {
    return null;
  }
}

/** 浏览器构建的指纹：可执行文件的路径（Playwright 的路径带构建号）、大小和修改时间。只进哈希，不落盘 */
function browserBuild() {
  const bin = chromeExecutable() ?? chromiumExecutablePath();
  const st = statSync(bin, { throwIfNoEntry: false });
  return `${bin}|${st?.size ?? 0}|${st?.mtimeMs ?? 0}`;
}

// 帧源真出过帧之后才知道的那部分环境（显卡后端、显卡型号）记在缓存根目录的 devices.json：{ 帧源: { backend, gpu } }。
// 全部命中的镜头照这份记录算键，不必为了问环境去起浏览器或 Blender；真渲的帧报的不一样就改记录、照新环境重算键。
const deviceFile = (cache) => join(cache.root, 'devices.json');
function readDevices(cache) {
  try { return JSON.parse(readFileSync(deviceFile(cache), 'utf8')); } catch { return {}; }
}
function saveDevice(cache, source, device) {
  const tmp = `${deviceFile(cache)}.${randomUUID()}.tmp`;
  writeFileSync(tmp, jsonBytes({ ...readDevices(cache), [source]: device }));
  renameSync(tmp, deviceFile(cache));
}
const deviceOf = (source = {}) => ({ backend: String(source.backend ?? 'none'), gpu: String(source.gpu ?? 'none') });

/**
 * 一个镜头的缓存键输入：computeFrameCacheKey 的前五项，加上 determinism 和摊平的 tier、samples、size、subs、layers
 * （帧号由调用方逐帧填；比 jobs/cache.mjs 的 renderShotsWithCache 的镜头输入多一个 layers）。
 * events 是全片事件表；device 是帧源上次出帧时报的 { backend, gpu }，没出过帧不传；
 * engineDigest / cardsDigest 为当前作业开始时快照的实时引擎代码（含字体）与本镜头所用卡的磁盘摘要，未传时现算；engineRoot 供测试隔离引擎根目录。
 *   ① 镜头条目和它的起始帧，加上全片事件表（events.events：shotInput 把全片事件交给镜头与卡，任何事件变更都必须失效缓存）
 *      和用到的片级参数（帧率、风格 tokens、资产表、贴在这个镜头的叠加层、锁里的镜头种子）。
 *      起始帧必须进键：镜头代码和卡拿得到 ctx.shot.in（镜头契约 S10），time 类型的卡参数写整数是全片帧号，
 *      前面的镜头改长、这个镜头整体后移之后画面可以不一样，所以平移过的镜头重渲；
 *   ② 入口文件和它可能引用的工作区源码（shots/ 下不是别的镜头入口的文件），加上用到的资产在锁里的摘要；cards-data 镜头没有入口；
 *   ③ 镜头的 tracks 声明的摘要，没有写 'none'；④ 镜头的卡、叠加层卡和数据层的卡在锁里的版本与实现哈希；
 *   ⑤ 帧源与宿主、锁里的运行时版本与镜像加上按作业实时计算的引擎代码/字体/卡摘要、浏览器构建、显卡后端、系统、锁里声明的出片机器（lock.machine：机器类别、显卡驱动版本）与显卡，
 *      外加执行器摘要 executorDigest（能力声明里带它的帧源才有：核心帧源、full 档的外部帧源插件）；
 *   ⑥ 档位、采样数、画幅、快门子帧相位、这一档要帧源交的层（layersOf）。colorRef 在镜头条目里，已经在 ① 里。
 * 推理锁（inferLocks）和负摘要（payloadDigest）折进 ①：显式给、或镜头条目 / renderer 里带，不带的调用方和以前一样算。
 * 帧源经执行器注册表取（registry，省略时是内建的 three、blender、core），没登记的帧源名报 contract.unknown-source。
 * shortcut: 镜头代码引用别的镜头的入口文件，这里看不出来；出现这种写法时把 shots/ 全部进键。
 */
/** 一档要帧源交、要随帧落盘的层：颜色和编号层总要；终渲档加上 delivery.layers 点名的通道（片子契约：终渲要落盘的通道） */
export const layersOf = (film, tier) => [...new Set(['color', 'objectId', ...(tier === 'final' ? film.delivery?.layers ?? [] : [])])].sort();

const OVERLAY_CARD_ID = parseCardRef(OVERLAY_CARD).name;

function shotCardIds(film, lock, shot) {
  const r = renderingOf(shot);
  const overlays = (film.overlays ?? []).filter((o) => o.shot === shot.id);
  const used = new Set([...(r.cards ?? shot.cards ?? []).map((c) => parseCardRef(c.use).name), ...(overlays.length ? [OVERLAY_CARD_ID] : [])]);
  const lockedData = Object.entries(lock.cards ?? {}).filter(([, c]) => c.impl?.includes('data')).map(([id]) => id);
  return [...new Set([...used, ...lockedData])];
}

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function collectDirFiles(absDir, baseDir, skipPrefixes = []) {
  const out = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
    for (const e of entries) {
      if (e.name === '__pycache__') continue;
      const abs = join(dir, e.name);
      const rel = relative(baseDir, abs).split(sep).join('/');
      if (e.isDirectory()) {
        if (skipPrefixes.some((prefix) => `${rel}/` === prefix)) continue;
        walk(abs);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(absDir);
  return out.sort(byCodePoint);
}

const isExpectedKeyError = (e) => (
  e?.code === 'contract.unsupported-mode'
  || e?.code === 'usage.bad-argument'
  || e?.code === 'ENOENT'
  || e instanceof RangeError
);

/** 注册表里登记了的帧源驱动；没登记的交 null（这个帧源真要出帧时才报 contract.unknown-source，别在算别的镜头的缓存键时连带报） */
const registeredDriver = (registry, source) => {
  try {
    return registry.get(source); // 没登记的帧源名：contract.unknown-source
  } catch (e) {
    if (e?.code === 'contract.unknown-source') return null;
    throw e;
  }
};
// 镜头入口的绝对路径：驱动带 packDir 的帧源（核心帧源的场景包目录）由它解析，其余按片子目录拼
const entryAbsOf = (rendering, base, registry) => {
  const pack = registeredDriver(registry, rendering.source)?.packDir;
  return pack ? pack(base, rendering.entry) : join(base, rendering.entry);
};

/**
 * 缓存键里的镜头视图：推理锁和负载摘要不按条目里的原始写法进键。生效的那一份（显式参数，没给就取镜头条目、再没有取 renderer 的）
 * 已经排过次序另外进键，条目里原样写的 inferLocks、payloadDigest 就不进键：写 [] 和不写、写在条目里又被显式参数盖掉，都该是同一个键。
 */
const keyShotOf = ({ inferLocks: shotLocks, payloadDigest: shotPayload, ...rest }) => {
  const view = rest;
  if (isRecord(view.renderer)) {
    const { inferLocks: rendererLocks, payloadDigest: rendererPayload, ...renderer } = view.renderer;
    view.renderer = renderer;
  }
  return view;
};

export function buildShotCacheInputs({ film, lock, shot, filmDir, tier, events = eventsTable(film), device, engineDigest, cardsDigest, engineRoot, registry = defaultRegistry(), inferLocks, payloadDigest }) {
  const r = renderingOf(shot), source = r.source;
  const driver = registry.get(source); // 没登记的帧源名：contract.unknown-source
  const caps = driver.caps();
  const base = filmDirOf(shot, filmDir);
  const overlays = (film.overlays ?? []).filter((o) => o.shot === shot.id);
  const locks = inferLocks ?? r.inferLocks ?? shot.inferLocks;
  const payload = payloadDigest ?? r.payloadDigest ?? shot.payloadDigest;

  const loadedFiles = [];
  if (typeof r.entry === 'string' && r.entry) {
    const entryAbs = entryAbsOf(r, base, registry);
    const entryStat = statSync(entryAbs, { throwIfNoEntry: false });
    if (entryStat) {
      const ownFiles = entryStat.isDirectory()
        ? collectDirFiles(entryAbs, base)
        : entryStat.isFile()
          ? [relative(base, entryAbs).split(sep).join('/')]
          : [];
      const otherFiles = new Set();
      const otherDirPrefixes = [];
      for (const x of film.shots) {
        if (x.id === shot.id) continue;
        const other = renderingOf(x);
        if (typeof other.entry !== 'string' || !other.entry) continue;
        const otherAbs = entryAbsOf(other, base, registry);
        const otherRel = relative(base, otherAbs).split(sep).join('/');
        otherFiles.add(otherRel);
        if (otherRel && !otherRel.startsWith('..') && statSync(otherAbs, { throwIfNoEntry: false })?.isDirectory()) {
          otherDirPrefixes.push(`${otherRel}/`);
        }
      }
      const shotsDir = join(base, 'shots');
      const shared = statSync(shotsDir, { throwIfNoEntry: false })?.isDirectory()
        ? collectDirFiles(shotsDir, base, otherDirPrefixes).filter((p) => !otherFiles.has(p) && !otherDirPrefixes.some((prefix) => p.startsWith(prefix)))
        : [];
      for (const path of [...new Set([...ownFiles, ...shared])].sort(byCodePoint)) {
        const bytes = readFileSync(join(base, path));
        loadedFiles.push({ path, sha256: sha256(bytes) });
      }
    }
  }
  for (const ref of new Set([film.assets, shot.assets, r.assets].flatMap((a) => Object.values(a ?? {})))) {
    if (lock.assets?.[ref]) loadedFiles.push({ path: ref, sha256: hexOf(lock.assets[ref]) });
  }

  const used = new Set([...(r.cards ?? shot.cards ?? []).map((c) => parseCardRef(c.use).name), ...(overlays.length ? [OVERLAY_CARD_ID] : [])]);
  const cards = Object.entries(lock.cards ?? {}).filter(([id, c]) => used.has(id) || c.impl?.includes('data'))
    .map(([id, c]) => ({ id, version: c.version, sha256: c.sha256 }));

  const engineOpts = engineRoot ? { root: engineRoot, effective: true } : { effective: true };
  const cardOpts = engineRoot ? { root: engineRoot } : undefined;
  const codeDigest = engineDigest ?? engineCodeDigest(source, engineOpts);
  const liveCards = cardsDigest ?? liveCardsDigest([...used, ...cards.map((c) => c.id)], cardOpts);

  const locked = lock.sources?.[source] ?? {};
  const tracks = r.tracks ?? shot.tracks;
  const samples = r.tiers?.[tier]?.samples ?? shot.tiers?.[tier]?.samples;
  const shutter = r.shutter ?? shot.shutter ?? {};
  const angleDeg = shutter.angleDeg ?? shutter.angle ?? 0, shutterSamples = lock.shots?.[shot.id]?.shutterSamples ?? shutter.samples ?? 1, position = shutter.position ?? 'start';
  const first = shotShutterAt(angleDeg, position, 0);
  // 执行器摘要：能力声明里带的优先，其次是驱动自己写的静态元数据；仅当驱动确为内建 three、blender 对象身份时省略其静态元数据摘要
  // （runtimeEnv 保持原来的五项），DI 注入的同名替身驱动必须纳入 executorDigest 以隔离 .shot-cache 键
  const executorDigest = isBuiltinLegacyDriver(source, driver, caps) ? undefined : executorDigestOf(driver, caps);
  return {
    shot: keyShotOf(shot),
    events: events.events,
    film: { at: shot.in, fps: film.output.fps, tokens: film.style?.tokens ?? null, assets: film.assets ?? null, overlays, seed: lock.seeds?.[shot.id] ?? null },
    loadedFiles,
    tracksHash: tracks === undefined ? 'none' : `sha256:${sha256(canonicalJson(tracks))}`,
    cards,
    runtimeEnv: {
      source: `${source}:${locked.host ?? 'none'}`,
      runtimeVersion: `${locked.version ?? 'none'} ${locked.image ?? 'none'} engine:${codeDigest} cards:${liveCards}`,
      browserBuild: sourceRuntimeProfile(source)?.hasBrowserBuild ? browserBuild() : 'none',
      gpuBackend: `${sourceRuntimeProfile(source)?.hasBrowserBuild ? chromeArgs().join(' ') : 'auto'} ${device?.backend ?? 'unprobed'}`,
      driver: `${process.platform} ${process.arch} ${release()} ${canonicalJson(lock.machine ?? null)} ${device?.gpu ?? 'unprobed'}`,
      // 执行器摘要：能力声明里带它的帧源（核心帧源、full 档的外部帧源插件）或者驱动自己写了静态摘要的才进键，换了执行器的帧不得命中旧缓存
      ...(executorDigest !== undefined && { executorDigest }),
    },
    ...(locks !== undefined && { inferLocks: locks }),
    ...(payload !== undefined && { payloadDigest: payload }),
    determinism: caps.determinism,
    tier,
    samples: Number.isSafeInteger(samples) && samples > 0 ? samples : caps[tier].samples,
    size: film.output.size,
    subs: shutterSubs(angleDeg, shutterSamples, position),
    // 快门位置是 center、end 的镜头，第一帧的窗口截到镜头之内（shotShutterAt），这一帧的子帧相位另记
    ...(first ? { firstSubs: shutterSubs(first.angleDeg, first.samples ?? shutterSamples, first.position) } : {}),
    layers: layersOf(film, tier),
  };
}

/** buildShotCacheInputs 的结果加镜头局部帧号 → 这一帧的缓存条目 */
const entryFrom = ({ determinism, tier, samples, size, subs, firstSubs, layers, ...five }, frame) => computeFrameCacheKey({ ...five, renderSpec: { tier, samples, size, frame, subs: frame === 0 && firstSubs ? firstSubs : subs, layers } });
/** 出片链渲镜头第 f 帧（局部帧号）时给帧源的 RenderOpts：镜头第一帧的快门窗口截到镜头之内（shotShutterAt），别的帧照镜头的快门 */
function frameOpts(shot, f) {
  const shutter = renderingOf(shot).shutter ?? shot.shutter ?? {};
  const cut = shotShutterAt(shutter.angleDeg ?? shutter.angle ?? 0, shutter.position ?? 'start', f);
  return cut ? { shutter: cut } : {};
}
// 页面帧源的场景参考镜头每帧另交的文件（sources/three/source.js：出了颜色就有 frame.exr，要了编号层就有宽高各两倍的 objectId2x）→ 每像素字节数，null 是不定长
const NATIVE = { 'frame.exr': null, 'objectId2x.u32': 16 };
/**
 * 原生 frame.exr 整个解得开、是这一帧的画幅，页面宿主该写的通道（host/page/host.mjs：color.R/G/B/A，要了的辅助层每个分量，要了编号层另有 objectId2x.coverage）
 * 一个不缺、类型和样本数都对。外层校验和只保证存进去的字节没变，不保证存的是个好文件；独立的层文件齐全也不说明这个文件里的通道齐全。
 * 辅助通道的数还要和层文件（layers，大小已经核过）里的一样：页面宿主写这个文件时辅助通道就是层文件里的数，对不上就是别的帧的文件
 */
function validNativeExr(bytes, w, h, aux, layers) {
  try {
    const exr = readExr(bytes);
    const has = (name, type = Float32Array) => exr.channels[name] instanceof type && exr.channels[name].length === w * h;
    const same = (name) => {
      const layout = auxOf(name), bytes = layout && layers[layerFile(name)];
      if (!layout || !bytes) return false;
      const [type, components] = layout;
      const ArrayType = type === 'u32' ? Uint32Array : Float32Array;
      // 文件在缓存载荷中的偏移可能未对齐。
      const data = new ArrayType(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
      return components.every((component, at) => {
        const channel = `${name}.${component}`;
        if (!has(channel, ArrayType)) return false;
        return exr.channels[channel].every((value, i) => {
          const stored = data[i * components.length + at];
          return value === stored || (Number.isNaN(value) && Number.isNaN(stored));
        });
      });
    };
    return exr.width === w && exr.height === h && ['R', 'G', 'B', 'A'].every((c) => has(`color.${c}`))
      && aux.every(same) && (!aux.includes('objectId') || has('objectId2x.coverage'));
  } catch {
    return false;
  }
}

const ZERO_TIMING = Object.freeze({ stateMs: 0, renderMs: 0, readbackMs: 0 });
const digestsOf = (layers) => Object.fromEntries(Object.entries(layers).map(([name, bytes]) => [name, sha256(bytes)]));
const floatsOf = (buf) => new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));

/**
 * 渲一批帧。plan：[{ shot, frames: [全片帧号] }]。交回 { records, gpuSeconds, renderedFrames, cachedFrames, shots, versions }。
 * records 每项 { frame, shot, meta, metaPath, color, objectId, files, shape, exr, png }（路径是绝对路径），从缓存来的多一个 cached: true；
 * files 是这一帧颜色层之外的文件 { 规范文件名: 路径 }：辅助层按通道名登记成规范名（objectId.u32、depth.f32 …，插件自己交的文件名只当路径用），加上场景参考通路帧源另交的 frame.exr、objectId2x.u32。
 * 帧源要交的层见 layersOf：终渲档带上 delivery.layers 点名的通道，帧源交不出的通道由帧源报 contract.unsupported-output。
 * gpuSeconds 是帧源 render 调用的耗时之和（单调时钟），帧源在显卡上出帧（全仓库同一口径，见 engine/render/README.md「显卡秒的口径」）；renderedFrames 只数真调了帧源的帧，cachedFrames 数缓存命中的帧，
 * shots 是每个镜头的 { shot, renderedFrames, cachedFrames, seam? }；
 * versions 是 { 镜头: { entry, hit } }（走了缓存的镜头才有）：entry 是这一版镜头的一个帧条目，hit 是这一轮是不是全部命中，给 layerL2 用。
 * cache 是 jobs/cache.mjs 的 openShotCache 句柄，不给就每帧都渲（和接缓存之前一样）。给了：
 *   命中的帧核过颜色层和每个辅助层的 SHA-256、要的层一层不缺、条目是这一帧的（见 restore）才用，坏了缺了、不是这一帧的当没命中重渲；元数据的 timing 记 0，别的原样；
 *   容差档帧源（determinism 是 tolerance）出的一段连续帧里混了几轮的帧时查接缝尖峰，有尖峰就让这个镜头这一版的缓存失效、把旧帧在这一轮重渲。
 * 帧源经 pool（sourcePool）的注册表取，也可以单独给 registry（省略时是 pool.registry，再省略是内建的）；没登记的帧源名报 contract.unknown-source。
 * plan 的每一项可以带 inferLocks、payloadDigest（推理锁与负摘要，进这一镜头的缓存键），不带给作业级的，再不带就不进键。
 * convert 转换 EXR 和预览 PNG，exrCompression 可选 0（RAW）或 2（ZIPS）。
 * shortcut: 抽样帧（不连续）不查接缝，相邻帧差在抽样间隔上没有可比性；要查时改渲连续区间。
 */
export async function renderPlan({ film, lock, filmDir, tier, plan, outDir, pool, signal, lutPath, viewChain, onFrame, onInFlightGpu, cache, engineRoot, registry = pool?.registry ?? defaultRegistry(), inferLocks, payloadDigest, exrCompression = 0, convert = convertShot }) {
  const events = eventsTable(film);
  const records = [], shots = [], versions = {};
  const want = layersOf(film, tier), aux = want.filter((name) => name !== 'color');
  const embed = tier === 'final' ? (film.delivery?.layers ?? []).filter((name) => name !== 'color') : [];
  const runId = randomUUID();
  const engineOpts = engineRoot ? { root: engineRoot, effective: true } : { effective: true };
  const cardOpts = engineRoot ? { root: engineRoot } : undefined;
  // 按作业计算一次本作业实际执行的帧源有效摘要与卡实时摘要：同一作业所有帧共享同一快照，下一作业立即重算，杜绝混帧与启动期陈旧快照
  const engineDigests = cache
    ? new Map([...new Set(plan.map(({ shot }) => renderingOf(shot).source))].map((source) => [source, engineCodeDigest(source, engineOpts)]))
    : null;
  const cardDigests = cache ? new Map() : null;
  if (cache) {
    for (const { shot } of plan) {
      try {
        cardDigests.set(shot.id, liveCardsDigest(shotCardIds(film, lock, shot), cardOpts));
      } catch (e) {
        if (e?.code !== 'usage.bad-argument') throw e;
        /* 非法卡引用交由 rekey / 帧源照常报错 */
      }
    }
  }
  let gpuMs = 0;
  for (const { shot, frames, ...context } of plan) {
    signal?.throwIfAborted();
    const source = renderingOf(shot).source;
    const sourceProfile = sourceRuntimeProfile(source);
    const keyedContext = { inferLocks: context.inferLocks ?? inferLocks, payloadDigest: context.payloadDigest ?? payloadDigest };
    const dir = join(outDir, shot.id);
    mkdirSync(dir, { recursive: true });
    const live = new Map(); // 这一轮真渲的帧：全片帧号 → 记录
    const native = Boolean(sourceProfile?.nativeSceneExr) && shot.colorRef === 'scene';
    const size = cache ? renderSize({ film, lock, shot, tier, want, registry }) : null;
    const seams = new Map(); // 全片帧号 → { runId, colorFloats }，查接缝用
    let mine, session, keyed = null, device = cache ? readDevices(cache)[source] : undefined, seam;

    const rekey = () => {
      // 键算不出来（镜头条目里有帧源才判得出的错）就不走缓存，让帧源照常报它自己的错；未知异常（如权限错误）照常抛出
      if (!cache) { keyed = null; return; }
      let next;
      try {
        next = buildShotCacheInputs({
          film, lock, shot, filmDir, tier, events, device,
          engineDigest: engineDigests.get(source),
          cardsDigest: cardDigests.get(shot.id),
          engineRoot,
          registry,
          ...keyedContext,
        });
      } catch (e) {
        if (isExpectedKeyError(e)) { keyed = null; return; }
        throw e;
      }
      try {
        if (frames.length) entryFrom(next, frames[0] - shot.in);
      } catch (e) {
        if (e instanceof TypeError) { keyed = null; return; }
        throw e;
      }
      keyed = next;
    };
    const entryOf = (frame) => entryFrom(keyed, frame - shot.in);
    const cacheEntryOf = (entry) => ({ tier: entry.tier, shotId: entry.shotId, shotKey: entry.shotKey });
    const store = (frame, rec) => {
      const colorBytes = readFileSync(rec.color), colorFloats = seamSignature(floatsOf(colorBytes));
      const layers = Object.fromEntries(Object.entries(rec.files).map(([name, file]) => [name, readFileSync(file)]));
      // 存进去的元数据多记一项 cache：这一帧是照哪个键渲的、存的每一层的摘要（还原时核，交出去的元数据不带）
      const entry = entryOf(frame);
      cache.put(entry, { colorBytes, layers, meta: { ...rec.meta, cache: { key: entry.key, layers: digestsOf(layers) } }, seam: colorFloats, runId });
      rec.cacheEntry = cacheEntryOf(entry);
      seams.set(frame, { runId, colorFloats });
    };
    const render = async (frame) => {
      signal?.throwIfAborted();
      const abortOpts = sourceProfile?.supportsAbortSignal && signal ? [{ signal }] : [];
      session ??= await (await pool.get(source)).open(shotInput(film, shot.id, events), { lock, tier, workspace: join(dir, 'layers'), filmDir: filmDirOf(shot, filmDir) }, ...abortOpts);
      signal?.throwIfAborted();
      const t0 = monotonicMs();
      let r;
      try {
        r = await session.render(frame - shot.in, frameOpts(shot, frame - shot.in), [...want, 'meta'], ...abortOpts);
      } catch (e) {
        const elapsed = Math.max(0, monotonicMs() - t0);
        if (signal?.aborted) {
          if (sourceProfile?.metersInFlightGpu) {
            gpuMs += elapsed;
            onInFlightGpu?.(elapsed / 1000, { source });
          } else {
            onInFlightGpu?.(0, { source, unmetered: 'inflight-unmetered' });
          }
        } else {
          // 帧源中途抛错：非参数预检拒绝的错误一律保留已耗显卡秒并传递缺口，防止漏计失败帧或误报完整
          const preflightReject = e?.code === 'usage.bad-argument' || e?.code === 'contract.unsupported-output' || e?.code === 'contract.unsupported-option' || e?.code === 'contract.shutter-conflict';
          if (!preflightReject) {
            if (sourceProfile?.metersInFlightGpu) {
              gpuMs += elapsed;
              onInFlightGpu?.(elapsed / 1000, { source, unmetered: 'source-error-inflight' });
            } else {
              onInFlightGpu?.(0, { source, unmetered: 'source-error-inflight' });
            }
          }
        }
        throw e;
      }
      const elapsed = Math.max(0, monotonicMs() - t0);
      gpuMs += elapsed;
      onFrame?.(elapsed / 1000);
      // 回包在写盘、入缓存之前先核成形：meta 要是对象（jsonBytes 吃得下），颜色层、编号层的层引用要带 file 和 shape；
      // 编号层只收 id 一个分量：出片链路和核验都按每像素一个 u32 读它，带覆盖率的装法契约待定（source/CONTRACT.md 3.3）
      const ids = r?.layers?.objectId;
      if (!isRecord(r?.meta) || !isLayerRef(r?.layers?.color) || !isLayerRef(ids) || ids.shape[2] !== 1) {
        throw coded('contract.bad-value', `帧源 ${source} 第 ${frame} 帧的回包不成形：meta 要是对象，color、objectId 层引用要带 file 和 shape，编号层只带 id 一个分量`);
      }
      const metaPath = join(dir, `f${pad(frame)}.meta.json`);
      writeFileSync(metaPath, jsonBytes(r.meta));
      const { color, ...others } = r.layers;
      // 层文件按通道名登记成规范名（objectId.u32、depth.f32 …）：插件交的文件名是它自己的事（可以是子目录里的任意名字），
      // 转换（auxChannels）、写缓存与还原缓存只认规范名
      const files = Object.fromEntries([
        ...Object.entries(others).map(([channel, l]) => [layerFile(channel), join(dir, 'layers', l.file)]),
        ...(r.exr ? [['frame.exr', join(dir, 'layers', r.exr.file)]] : []),
        ...(r.objectId2x ? [['objectId2x.u32', join(dir, 'layers', r.objectId2x.file)]] : []),
      ]);
      const rec = { frame, shot: shot.id, meta: r.meta, metaPath, color: join(dir, 'layers', color.file), objectId: join(dir, 'layers', r.layers.objectId.file), files, shape: color.shape };
      live.set(frame, rec);
      return rec;
    };
    /**
     * 查这一帧的缓存，命中就还原成层文件和元数据。键对、校验和对、条目自己和自己对得上，都不说明存进去的是这一帧，下面任一条不成立就当没命中：
     * 条目记的 cache 是这一帧的键和这几层的摘要（store 存的；别的版本、别的画幅、别的帧的载荷记的是它自己的键，偷换过的层摘要对不上。
     * 颜色层由元数据的 hash.color 管）；
     * 元数据的画幅是帧源照这次请求该出的（size，不照条目自己说的）、镜头、帧号、帧源、档位是这一帧的；颜色层的大小和摘要对得上；
     * 要的层一层不缺、大小对；页面帧源场景参考镜头带着原生文件（NATIVE），原生 EXR 过得了 validNativeExr
     */
    const restore = (frame) => {
      const entry = entryOf(frame), hit = cache.get(entry);
      if (!hit) return null;
      const { cache: made, ...m } = hit.meta;
      if (!size || m.format !== 'meta/0.1' || !isDeepStrictEqual(m.size, size)) return null;
      if (m.shot !== shot.id || m.frame !== frame || m.shotFrame !== frame - shot.in) return null;
      if ((m.source?.renderer ?? m.source?.id) !== source || (m.source?.id !== source && m.source?.id !== shot.source) || m.source?.tier !== tier || made?.key !== entry.key) return null;
      const [w, h] = size;
      if (hit.colorBytes.length !== w * h * 16 || m.hash?.color !== `sha256:${hit.colorSha256}`) return null;
      // 要的辅助层一层不缺、大小对（布局照 3.1；不在登记表里的通道名帧源交不出，这一帧不会有它，当作缺层）
      if (aux.some((name) => { const layout = auxOf(name); return !layout || hit.layers?.[layerFile(name)]?.length !== w * h * 4 * layout[1].length; })) return null;
      if (native && Object.entries(NATIVE).some(([name, perPixel]) => !hit.layers?.[name]?.length || (perPixel && hit.layers[name].length !== w * h * perPixel))) return null;
      if (!isDeepStrictEqual(made.layers, digestsOf(hit.layers))) return null;
      if (native && !validNativeExr(hit.layers['frame.exr'], w, h, aux, hit.layers)) return null;
      const sub = join(dir, 'layers', `cache-f${pad(frame - shot.in)}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'color.f32'), hit.colorBytes);
      const files = Object.fromEntries(Object.entries(hit.layers).map(([name, bytes]) => [name, join(sub, basename(name))]));
      for (const [name, file] of Object.entries(files)) writeFileSync(file, hit.layers[name]);
      const meta = { ...m, film: film.id, timing: { ...ZERO_TIMING } };
      const metaPath = join(dir, `f${pad(frame)}.meta.json`);
      writeFileSync(metaPath, jsonBytes(meta));
      seams.set(frame, { runId: hit.runId, colorFloats: hit.seam });
      return { frame, shot: shot.id, meta, metaPath, color: join(sub, 'color.f32'), objectId: files['objectId.u32'], files, shape: [h, w, 4], cached: true, cacheEntry: cacheEntryOf(entry) };
    };

    try {
      rekey();
      let moved = false;
      pass: for (;;) {
        mine = [];
        for (const frame of frames) {
          signal?.throwIfAborted();
          const hit = live.get(frame) ?? (keyed && restore(frame));
          if (hit) { mine.push(hit); continue; }
          const rec = await render(frame);
          mine.push(rec);
          if (!keyed) continue;
          // 真渲的这一帧报的显卡后端与记录不一样：改记录，前面照旧环境查到的命中作废，照新环境从头再查（一个镜头只重查一次）
          const seen = deviceOf(rec.meta.source);
          const changed = !moved && !isDeepStrictEqual(seen, device);
          if (changed) { device = seen; saveDevice(cache, source, seen); rekey(); moved = true; }
          store(frame, rec);
          if (changed) continue pass;
        }
        break;
      }
      const mixed = mine.some((rec) => rec.cached);
      if (keyed?.determinism === 'tolerance' && mixed && frames.every((f, i) => !i || f === frames[i - 1] + 1)) {
        const check = checkCacheSeams(frames.map((f) => seams.get(f)), { determinism: 'tolerance' });
        if (!check.ok) {
          cache.invalidateShot(entryOf(frames[0]));
          mine = [];
          for (const frame of frames) {
            const rec = live.get(frame) ?? await render(frame);
            store(frame, rec);
            mine.push(rec);
          }
          seam = 'rerendered';
        } else if (check.checked) seam = 'ok';
      }
    } finally {
      try {
        await session?.close();
      } catch { /* 页面关闭失败不掩盖主异常或取消，交由 pool.stop() 统一清理浏览器 */ }
    }
    signal?.throwIfAborted();
    const paperLinear = sourceProfile?.compositesDisplayPaper && shot.colorRef === 'display' ? parseHexLinear(film.style?.tokens?.paper) : null;
    await convert(mine, shot, { dir, fps: film.output.fps, lutPath, viewChain, paperLinear, embed, exrCompression, signal });
    records.push(...mine);
    if (keyed && frames.length) versions[shot.id] = { entry: entryOf(frames[0]), hit: live.size === 0 };
    shots.push({ shot: shot.id, renderedFrames: live.size, cachedFrames: mine.length - live.size, ...(seam ? { seam } : {}) });
  }
  const sum = (key) => shots.reduce((n, x) => n + x[key], 0);
  return { records, gpuSeconds: gpuMs / 1000, renderedFrames: sum('renderedFrames'), cachedFrames: sum('cachedFrames'), shots, versions };
}

/** 一帧的摘要：主角的屏占、可见比例、四边留白（画幅比例）和在不在 5% 安全框里；亮度分位 */
export function frameSummary(rec, shot) {
  const m = rec.meta;
  const heroName = shot?.roles?.hero;
  const e = (m.entities ?? []).find((x) => x.name === heroName) ?? (m.entities ?? []).find((x) => x.role === 'hero');
  let hero = null;
  if (e) {
    const [w, h] = m.size;
    const margin = Math.min(e.bbox2d[0] / w, e.bbox2d[1] / h, (w - e.bbox2d[2]) / w, (h - e.bbox2d[3]) / h);
    hero = { name: e.name, pxArea: r3(e.pxArea), visible: r3(e.visible), margin: r3(margin), inside: margin >= 0.05 };
  }
  const luma = m.stats?.luma ? { p1: r3(m.stats.luma.p1), p99: r3(m.stats.luma.p99) } : null;
  return { frame: rec.frame, shot: rec.shot, hero, luma };
}

/** 渲出来的帧要给验收和观测读：存成索引（路径相对工作区，带走缓存时的轻量版本键 cacheEntry） */
export function writeIndex(file, root, records, extra = {}) {
  const rel = (p) => relative(root, p).split(sep).join('/');
  const frames = records.map((r) => ({
    frame: r.frame, shot: r.shot, meta: rel(r.metaPath), color: rel(r.color), objectId: rel(r.objectId), shape: r.shape, exr: rel(r.exr), png: rel(r.png),
    ...(r.cacheEntry ? { cacheEntry: r.cacheEntry } : {}),
  }));
  writeFileSync(file, jsonBytes({ format: 'api-render-index/0.1', ...extra, frames }));
}

/** 读回索引：records（绝对路径，带 meta） */
export function readIndex(file, root) {
  const idx = JSON.parse(readFileSync(file, 'utf8'));
  return { ...idx, records: idx.frames.map((f) => ({ ...f, metaPath: join(root, f.meta), meta: JSON.parse(readFileSync(join(root, f.meta), 'utf8')), color: join(root, f.color), objectId: join(root, f.objectId), exr: join(root, f.exr), png: join(root, f.png) })) };
}

/* ---------------- 验收 ---------------- */

/** 镜头文件：build-script / native-code 镜头的入口（相对片子目录）。没登记的帧源不读它的入口：这个镜头真要出帧时才报 contract.unknown-source，L1 只报它自己查得出的条文 */
export function shotSources(film, filmDir, { registry = defaultRegistry() } = {}) {
  const out = {};
  for (const s of film.shots ?? []) {
    const r = renderingOf(s);
    if (!registeredDriver(registry, r.source)) continue;
    // 核心镜头的 entry 可以是场景包目录：目录不是镜头代码，不读（读了是 EISDIR，核验作业在 L1 就崩）
    if (typeof r.entry === 'string' && statSync(join(filmDir, r.entry), { throwIfNoEntry: false })?.isFile()) out[s.id] = { [r.entry]: readFileSync(join(filmDir, r.entry), 'utf8') };
  }
  return out;
}

/** 考题给定的基础断言已过 question 契约，按基础项在 L3 求值。L1 的 extra 检查只针对作者追加的断言。 */
export function layerL1(film, filmDir, rev, question) {
  const required = new Set(question?.basePredicates);
  const extras = film.predicates?.extra;
  const separate = required.size && Array.isArray(extras);
  const input = separate ? { ...film, predicates: { ...film.predicates, extra: extras.filter(x => !required.has(x)) } } : film;
  const res = checkL1(input, { shotSources: filmDir ? shotSources(film, filmDir) : {}, rev });
  const diagnostics = res.diagnostics.map(d => {
    if (separate && d.fix?.op === 'set' && d.fix.path === 'predicates/extra') {
      let i = 0;
      d = { ...d, fix: { ...d.fix, value: extras.map(x => required.has(x) ? x : d.fix.value[i++]) } };
    }
    return diagnostic(d, { layer: 'L1' });
  });
  return { ok: res.ok, diagnostics, fixes: diagnostics.flatMap(d => d.fix ? [d.fix] : []), cost: res.cost };
}

/**
 * L2：每个镜头跑纯函数门（两帧，三种出帧次序）；全部记录跑编号层包围盒核对（IoU ≥ 0.95）。包围盒只读 records 的文件，先核，纯函数门后跑。
 * 一个镜头过了 L2 = 纯函数门过了，并且它的帧没有一张包围盒没过（没带帧号、对不上镜头的失败项算在每个镜头头上）。
 * cache 和 versions（renderPlan 交回的）在交付时给：这一轮全部命中、缓存里又有这一版镜头过了门的记录、记录认的帧（framesColorDigest：
 * 这个镜头全部帧的颜色摘要按帧序连起来的摘要）就是这一轮交出的帧，纯函数门照记录用（门的结论带 cached: true），不起帧源。
 * 要真跑的镜头开跑前先把旧记录盖成未过（门跑到一半断了也不留能复用的旧记录），过了 L2 才记下结论和帧的摘要。
 * 没过 L2 的镜头：这一版的帧和记录当场一起作废（cache.invalidateShot），下一次交付整镜重渲、重新过门；门照记录用的镜头有帧包围盒没过也一样。
 * 单独的核验作业只给 cache、不给 versions：每个镜头都真跑，不读记录、过了也不记；没过同样作废终渲档这一版，再加 records 所在的那一档（tier，核验作业给）。
 * 纯函数门没过时记录自带的 cacheEntry 也照它作废：带推理锁、负摘要的键只有 renderPlan 的调用方知道，这里重建不出来，不照记录作废就会漏掉那一版。
 * records 里有、shots 没点名的镜头不跑纯函数门，但它的帧包围盒没过时同样作废。两个都不给就只跑门。
 * registry 是这一层重建缓存键（作废失败版本）用的注册表：省略时用 pool.registry，再省略是内建的；外部帧源插件只有登记在里才查得到。
 */
export async function layerL2({ film, lock, filmDir, shots, records, pool, scratch, signal, onGpu, onInFlightGpu, cache, versions, tier, engineRoot, registry = pool?.registry ?? defaultRegistry() }) {
  const diagnostics = [];
  const gates = [];
  const events = eventsTable(film);
  const framesData = records.map((r) => {
    const b = readFileSync(r.objectId);
    const [h, w] = r.shape;
    return { frame: r.frame, meta: r.meta, objectId: { width: w, height: h, data: new Uint32Array(b.buffer.slice(b.byteOffset, b.byteOffset + w * h * 4)) } };
  });
  const bb = framesData.length ? verifySampledBboxes(framesData) : { ok: false, minIou: null, failures: [{ kind: 'no-samples' }] };
  const shotOfFrame = new Map(records.map((r) => [r.frame, r.shot]));
  const boxFailed = new Set(bb.failures.map((f) => shotOfFrame.get(f.frame))); // 归不到镜头的失败项记成 undefined
  const boxed = (shot) => !boxFailed.has(undefined) && !boxFailed.has(shot.id);
  const failedFrameSet = new Set(bb.failures.map((f) => f.frame).filter(Number.isInteger));
  const hasUnattributedBboxFailure = boxFailed.has(undefined);
  const toInvalidationEntry = (ce) => (
    ce && typeof ce === 'object' && typeof ce.tier === 'string' && typeof ce.shotId === 'string' && typeof ce.shotKey === 'string'
      ? { tier: ce.tier, shotId: ce.shotId, shotKey: ce.shotKey, key: typeof ce.key === 'string' ? ce.key : ce.shotKey }
      : null
  );
  const currentEntry = (shot, t) => {
    let next;
    try {
      next = buildShotCacheInputs({ film, lock, shot, filmDir, tier: t, events, device: readDevices(cache)[renderingOf(shot).source], engineRoot, registry });
    } catch (e) {
      if (isExpectedKeyError(e)) return undefined;
      throw e;
    }
    try {
      return entryFrom(next, 0);
    } catch (e) {
      if (e instanceof TypeError) return undefined;
      throw e;
    }
  };
  const fallbackEntries = (shot, version) => (
    version
      ? [version.entry]
      : [...new Set(['final', tier ?? 'final'])].map((t) => currentEntry(shot, t)).filter(Boolean)
  );
  // 没过 L2 的镜头要作废的条目：
  // - 包围盒失败（!boxed）：精准定位失败帧携带的 cacheEntry 作废，不误伤同镜头其他版本好帧；无 cacheEntry 时回退当前键；
  // - 纯函数门失败（!gateOk）：作废当前版本键以及记录中对应版本的 cacheEntry。
  const retire = (shot, { gateOk = true } = {}) => {
    if (!cache) return;
    const version = versions?.[shot.id];
    const entries = new Map();
    const addEntry = (e) => {
      const inv = toInvalidationEntry(e);
      if (inv) entries.set(`${inv.tier}\0${inv.shotId}\0${inv.shotKey}`, inv);
    };
    const shotRecords = records.filter((r) => r.shot === shot.id);
    if (!gateOk) {
      for (const e of fallbackEntries(shot, version)) addEntry(e);
      const curKeys = new Set([...entries.values()].map((e) => e.shotKey));
      // 单独核验没有版本信息：记录自带的 cacheEntry 就是那一版交出帧用的键。带推理锁、负摘要的键是 renderPlan 的调用方给的，这里重建得出来的是不带的那一个，
      // 只认对得上当前键的会漏掉它，没过门的那一版留在缓存里、下一次带同一组锁照常命中；所以这时终渲档和这一档的记录一律照它作废
      const scope = version ? null : new Set(['final', tier ?? 'final']);
      for (const r of shotRecords) {
        const inv = toInvalidationEntry(r.cacheEntry);
        if (inv && (curKeys.has(inv.shotKey) || scope?.has(inv.tier))) addEntry(inv);
      }
    }
    if (!boxed(shot)) {
      if (version) addEntry(version.entry);
      if (hasUnattributedBboxFailure) {
        for (const e of fallbackEntries(shot, version)) addEntry(e);
        for (const r of shotRecords) addEntry(r.cacheEntry);
      } else {
        const badRecs = shotRecords.filter((r) => failedFrameSet.has(r.frame));
        let missingCacheEntry = badRecs.length === 0;
        const curDraft = !version && badRecs.some((r) => r.cacheEntry?.tier === 'draft') ? currentEntry(shot, 'draft') : undefined;
        for (const r of badRecs) {
          const inv = toInvalidationEntry(r.cacheEntry);
          if (inv) {
            addEntry(inv);
            if (curDraft && inv.tier === 'draft' && inv.shotKey === curDraft.shotKey) {
              addEntry(currentEntry(shot, 'final'));
            }
          } else {
            missingCacheEntry = true;
          }
        }
        if (missingCacheEntry) {
          for (const e of fallbackEntries(shot, version)) addEntry(e);
        }
      }
    }
    for (const inv of entries.values()) cache.invalidateShot(inv);
  };
  let gpuMs = 0;
  for (const shot of shots) {
    signal?.throwIfAborted();
    const frames = [shot.in, shot.out - 1];
    if (frames[0] === frames[1]) {
      gates.push({ shot: shot.id, status: 'skipped', reason: '纯函数门至少需要两帧' });
      if (!boxed(shot)) retire(shot, { gateOk: true });
      continue;
    }
    const version = cache ? versions?.[shot.id] : undefined;
    const framesColorDigest = version && sha256(records.filter((r) => r.shot === shot.id).map((r) => r.meta.hash?.color).join());
    const known = version?.hit ? cache.getShotVerification(version.entry) : undefined;
    if (known?.l2?.ok === true && known.l2.shot === shot.id && known.framesColorDigest === framesColorDigest) {
      gates.push({ ...known.l2, cached: true });
      if (!boxed(shot)) retire(shot, { gateOk: true });
      continue;
    }
    if (version) cache.putShotVerification(version.entry, { l2: { shot: shot.id, ok: false, status: 'running' } });
    const shotSource = renderingOf(shot).source;
    const src = await pool.get(shotSource, 'cpu');
    const threeSig = shotSource === 'three' && signal ? [{ signal }] : [];
    let n = 0;
    const adapter = {
      open: async () => {
        const ws = join(scratch, `${shot.id}-gate-${n++}`);
        const s = await src.open(shotInput(film, shot.id, events), { lock, tier: 'draft', workspace: ws, filmDir: filmDirOf(shot, filmDir) }, ...threeSig);
        return {
          render: async (frame) => {
            signal?.throwIfAborted();
            const t0 = monotonicMs();
            let r;
            try {
              r = await s.render(frame - shot.in, frameOpts(shot, frame - shot.in), ['color'], ...threeSig);
            } catch (e) {
              const elapsed = Math.max(0, monotonicMs() - t0);
              if (signal?.aborted) {
                if (shotSource === 'three') {
                  gpuMs += elapsed;
                  onGpu?.(elapsed / 1000);
                } else {
                  onInFlightGpu?.(0, { source: shotSource, unmetered: 'inflight-unmetered' });
                }
              } else {
                const preflightReject = e?.code === 'usage.bad-argument' || e?.code === 'contract.unsupported-output' || e?.code === 'contract.unsupported-option' || e?.code === 'contract.shutter-conflict';
                if (!preflightReject) {
                  if (shotSource === 'three') {
                    gpuMs += elapsed;
                    onInFlightGpu?.(elapsed / 1000, { source: shotSource, unmetered: 'source-error-inflight' });
                  } else {
                    onInFlightGpu?.(0, { source: shotSource, unmetered: 'source-error-inflight' });
                  }
                }
              }
              throw e;
            }
            const elapsed = Math.max(0, monotonicMs() - t0);
            gpuMs += elapsed;
            onGpu?.(elapsed / 1000);
            const b = readFileSync(join(ws, r.layers.color.file));
            return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
          },
          close: () => Promise.resolve().then(() => s.close()).catch(() => {}),
        };
      },
    };
    const g = await runPureFunctionGate(adapter, frames, { compare: 'hash', seed: 1 });
    signal?.throwIfAborted(); // 门把出帧时的错都收成「没过」：作业被取消不是门的结论，不记、也不作废帧
    gates.push({ shot: shot.id, status: g.ok ? 'pass' : 'fail', ok: g.ok, bitExact: g.bitExact, frames: g.frames, mismatches: g.mismatches.length });
    if (!g.ok || !boxed(shot)) retire(shot, { gateOk: g.ok });
    else if (version) cache.putShotVerification(version.entry, { l2: gates.at(-1), framesColorDigest });
    if (!g.ok) {
      diagnostics.push(diagnostic({ code: 'contract.bad-value', layer: 'L2', at: `shots/${shot.id}`, message: `纯函数门没过：同一帧顺序渲、乱序渲、单独渲的颜色层不逐位相同（${g.mismatches.length} 处）`,
        atFrames: g.mismatches.map((m) => m.frame).filter(Number.isInteger), evidence: JSON.stringify(g.mismatches[0]).slice(0, 200), hint: '镜头里有跨帧状态或没带种子的随机：每帧只由时刻决定' }, { layer: 'L2' }));
    }
  }
  for (const shot of film.shots) if (!shots.includes(shot) && boxFailed.has(shot.id)) retire(shot, { gateOk: true });
  for (const f of bb.failures.slice(0, 5)) {
    diagnostics.push(diagnostic({ code: 'contract.bad-value', layer: 'L2', message: `包围盒核对没过：${f.kind}${f.name ? `（${f.name}）` : ''}${Number.isFinite(f.iou) ? `，IoU ${r3(f.iou)} < ${IOU_MIN}` : ''}`,
      ...(Number.isInteger(f.frame) ? { atFrames: [f.frame] } : {}), expected: `元数据 bbox2d 和编号层反算的包围盒 IoU ≥ ${IOU_MIN}` }, { layer: 'L2' }));
  }
  return { ok: gates.length > 0 && gates.every(g => g.ok || g.status === 'skipped') && bb.ok, gates, bbox: { ok: bb.ok, minIou: r3(bb.minIou), frames: framesData.length, failures: bb.failures.length }, diagnostics, gpuSeconds: gpuMs / 1000 };
}

const finiteAudio = (v, floor = -120) => (typeof v === 'number' ? (Number.isFinite(v) ? v : v === -Infinity ? floor : undefined) : undefined);

const energyReading = (m) => {
  if (!m || typeof m !== 'object' || m.details?.code === 'tool-missing') return undefined;
  return { value: m.value, unit: m.unit, ...(m.details ?? {}) };
};

/** 成片量测：交付规格、响度、黑帧与冻结、切点（YDIF）、静止区噪声残差与边缘锯齿 */
export async function measureMaster(master) {
  const [spec, loud, bfd, cuts, noise, alias] = await Promise.all([
    deliverSpec(master),
    audioLoudness(master).catch(() => null),
    blackFreezeDup(master),
    cutYdif(master),
    videoNoiseResidual(master).catch(() => null),
    videoAliasEdge(master).catch(() => null),
  ]);
  const loudnessLufs = finiteAudio(loud?.value);
  const truePeakDbtp = finiteAudio(loud?.details?.truePeakDbtp);
  const audio = {
    ...(loudnessLufs !== undefined ? { loudnessLufs } : {}),
    ...(truePeakDbtp !== undefined ? { truePeakDbtp } : {}),
  };
  const noiseResidual = energyReading(noise);
  const aliasEdge = energyReading(alias);
  return {
    output: spec.value ? { size: [spec.value.width, spec.value.height], fps: spec.details.frameRate, frames: spec.value.frames, colorTag: spec.value.color_space } : undefined,
    blackFrames: bfd.details?.black, freezes: bfd.details?.freezes?.map(([a, b]) => ({ in: a, out: b + 1 })),
    ...(Object.keys(audio).length ? { audio } : {}),
    cuts: cuts.value,
    ...(noiseResidual !== undefined ? { noiseResidual } : {}),
    ...(aliasEdge !== undefined ? { aliasEdge } : {}),
  };
}

const fixOfResult = (r) => (r.fixes ?? []).find((f) => f && typeof f.path === 'string');

/** 判断考题基础断言列表是否已显式覆盖全片成片默认画质门（支持 @ all 及等价覆盖 [0, frames) 的区间/单镜；仅 question.basePredicates 可替代默认 base 门，film.predicates.extra 不得隐藏 basePass 违例） */
function coversBaseEnergyGate(texts, name, film) {
  const totalFrames = Number.isInteger(film?.output?.frames) ? film.output.frames : null;
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    const parsed = parseAssertion(text);
    if (!parsed.ok || parsed.assertion.name !== name) continue;
    const { args, scope } = parsed.assertion;
    if (args.length !== 1) continue;
    if (args[0].name !== null && args[0].name !== 'target') continue;
    const target = args[0].value;
    if (!target || target.kind !== 'ident' || target.name !== 'film') continue;
    if (scope?.kind === 'all') return true;
    if (totalFrames !== null && scope) {
      const range = scopeRange(scope, film);
      if (range && range[0] === 0 && range[1] === totalFrames) return true;
    }
  }
  return false;
}

/**
 * L3：floor@1（加题目自带的基础谓词与默认成片画质门）逐条求值、predicates.extra 逐条求值、防削弱守卫。
 * measured 是 { frames: [{ frame, meta }], ...成片量测 }。question 是考题（可以是 null）。entities 是 { 镜头: [实体名] }。
 */
export function layerL3({ film, measured, question, entities }) {
  const diagnostics = [];
  const verdicts = [];
  const add = (result, base) => {
    const v = toVerdict(result, { base });
    if (v.value === null || (typeof v.value === 'number' && !Number.isFinite(v.value))) delete v.value;
    verdicts.push(v);
    if (result.status === 'fail') {
      const fix = fixOfResult(result);
      diagnostics.push(diagnostic({ code: 'contract.bad-value', layer: 'L3', message: `${result.predicate} 判不过`, ...(v.atFrames ? { atFrames: v.atFrames } : {}),
        ...(v.value !== undefined ? { value: v.value } : {}), ...(result.expected ? { expected: String(result.expected) } : {}), ...(result.hint ? { hint: result.hint } : {}), ...(fix ? { fix, at: fix.path } : {}) }, { layer: 'L3' }));
    }
    return v;
  };
  const conditionalSkips = new Set();
  for (const item of evaluateFloor(film, measured)) {
    if (item.status === 'skipped' && !item.results.length) {
      const v = { id: `pred.${item.expr.split('(')[0]}`, layer: 'L3', status: 'skipped', base: true, reason: item.reason };
      conditionalSkips.add(v);
      verdicts.push(v);
    }
    for (const r of item.results) add(r, true);
  }
  const questionBase = question?.basePredicates ?? [];
  const filmExtra = film.predicates?.extra ?? [];
  const required = new Set(questionBase);
  let requiredPass = true;
  for (const text of required) {
    const result = evaluateAssertion(text, film, measured);
    add(result, true);
    if (result.status !== 'pass') requiredPass = false;
    if (result.status === 'skipped') diagnostics.push(diagnostic({ layer: 'L3', message: `考题必验断言 ${text} 缺少证据`, hint: result.reason }));
  }
  for (const text of filmExtra) if (!required.has(text)) add(evaluateAssertion(text, film, measured), false);
  // 成片量测在场时自动执行默认 L3 画质门；仅 question.basePredicates 显式覆盖全片同名断言时跳过，film.predicates.extra 始终独立于 base 运行，不隐藏 basePass 违例
  for (const [key, predName, defaultMax] of [
    ['noiseResidual', 'noise_residual', DEFAULT_MAX_NOISE_RESIDUAL],
    ['aliasEdge', 'alias_edge', DEFAULT_MAX_ALIAS_EDGE],
  ]) {
    if (!measured || !Object.hasOwn(measured, key) || measured[key] === undefined) continue;
    if (coversBaseEnergyGate(questionBase, predName, film)) continue;
    const v = add(evaluateAssertion(`${predName}(film) <= ${defaultMax}`, film, measured), true);
    if (v.status === 'skipped') conditionalSkips.add(v);
  }
  const guard = guardPredicates(film, question ? { base: question.basePredicates } : null, { entities });
  for (const v of guard.violations) {
    const fix = v.fixes?.[0];
    diagnostics.push(diagnostic({ code: v.path === 'predicates/base' ? 'auth.base-readonly' : 'contract.bad-value', layer: 'L3', at: v.path, message: `防削弱：${v.code}：${v.message}`, ...(v.hint ? { hint: v.hint } : {}), ...(fix ? { fix } : {}) }, { layer: 'L3' }));
  }
  for (const u of guard.unverified) diagnostics.push(diagnostic({ code: 'contract.bad-value', layer: 'L3', severity: 'warning', at: u.path, message: u.message }, { layer: 'L3', severity: 'warning' }));
  const base = verdicts.filter((v) => v.base);
  const count = (list, s) => list.filter((v) => v.status === s).length;
  return {
    ok: requiredPass && !verdicts.some((v) => v.status === 'fail') && guard.ok,
    basePass: requiredPass && count(base, 'fail') === 0 && guard.ok && !base.some(v => v.status === 'skipped' && !conditionalSkips.has(v)),
    summary: { base: `${count(base, 'pass')}/${base.length}`, baseFail: count(base, 'fail'), skipped: count(verdicts, 'skipped'), extra: `${count(verdicts.filter((v) => !v.base), 'pass')}/${verdicts.filter((v) => !v.base).length}`, guard: guard.ok ? 'pass' : 'fail' },
    verdicts, diagnostics,
  };
}

/** 帧元数据里每个镜头交出的实体名（给防削弱守卫核 hero） */
export const entitiesOf = (records) => {
  const out = {};
  for (const r of records) {
    out[r.shot] ??= new Set();
    for (const e of r.meta.entities ?? []) out[r.shot].add(e.name);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].filter(Boolean)]));
};

/* ---------------- 审片（L5） ---------------- */

/**
 * 审片的输入：需求原文、联系表、切点条带、声音量测表。reviewer 没配置时 status 是 not-run，写明原因；
 * 配置了就交给它，意见原样带回；L5 只是意见，不改硬门的判定。
 */
export async function layerL5({
  reviewer,
  brief,
  images,
  loudness,
  film,
  filmId = null,
  candidates = [],
  question = null,
  budgetCheck = null,
  maxTokens = null,
  signal = null,
}) {
  if (!reviewer) return { status: 'not-run', reason: '服务器没有配置异族视觉审片模型（BEIMING_REVIEW_ENDPOINT、BEIMING_REVIEW_API_KEY、BEIMING_REVIEW_MODEL）', opinions: [], suggestedPredicates: [], overridesHardGates: false };
  const resolvedFilmId = filmId ?? film?.id ?? null;
  let res = null;
  try {
    res = await reviewer.review({
      brief,
      images,
      loudness,
      film: { id: resolvedFilmId ?? film?.id, output: film.output, shots: (film.shots ?? []).map((s) => ({ id: s.id, in: s.in, out: s.out })) },
      filmId: resolvedFilmId,
      candidates,
      ...(typeof budgetCheck === 'function' ? { budgetCheck } : {}),
      ...(maxTokens !== null && maxTokens !== undefined ? { maxTokens } : {}),
      ...(signal ? { signal } : {}),
    });
    if (Array.isArray(res?.ballots)) {
      const invalidBallots = Array.isArray(res.invalidBallots) ? res.invalidBallots : [];
      if (res.ballots.length === 0) {
        if (invalidBallots.length === 0 && res.stoppedReason && res.stoppedReason !== 'budget.check-error') {
          return {
            status: 'not-run',
            reason: `审片因预算或中止条件未发票（${res.stoppedReason}）`,
            stoppedReason: res.stoppedReason,
            ...(res.model ? { model: res.model } : {}),
            totalBallots: 0,
            ...(Number.isSafeInteger(res.plannedBallots) ? { plannedBallots: res.plannedBallots } : {}),
            opinions: [],
            suggestedPredicates: [],
            usage: res.usage ?? null,
            overridesHardGates: false,
          };
        }
        return {
          status: 'failed',
          reason: invalidBallots[0]?.reason || (res.stoppedReason ? `审片已停止（${res.stoppedReason}），未获得有效选票` : '所有审片选票均无效'),
          ...(res.stoppedReason ? { stoppedReason: res.stoppedReason } : {}),
          ...(res.model ? { model: res.model } : {}),
          totalBallots: 0,
          ...(Number.isSafeInteger(res.plannedBallots) ? { plannedBallots: res.plannedBallots } : {}),
          ...(invalidBallots.length ? { invalidBallots } : {}),
          opinions: [],
          suggestedPredicates: [],
          usage: res.usage ?? null,
          overridesHardGates: false,
        };
      }
      const aggregated = aggregateL5Votes(res.ballots, {
        totalFrames: film?.output?.frames,
        film,
        question,
        candidates,
      });
      return {
        status: 'ok',
        model: res.model,
        ...aggregated,
        ...(Number.isSafeInteger(res.plannedBallots) ? { plannedBallots: res.plannedBallots } : {}),
        ...(invalidBallots.length ? { invalidBallots } : {}),
        ...(res.stoppedReason ? { stoppedReason: res.stoppedReason } : {}),
        usage: res.usage ?? null,
        overridesHardGates: false,
      };
    }
    const validated = validateReview(res, film?.output?.frames);
    const filtered = filterL5SuggestedPredicates(validated.suggestedPredicates, {
      film,
      question,
      ...(Number.isSafeInteger(film?.output?.frames) ? { totalFrames: film.output.frames } : {}),
    });
    return {
      status: 'ok',
      model: res.model,
      ...validated,
      suggestedPredicates: filtered.suggestedPredicates,
      validatedExtraPredicates: filtered.validatedExtraPredicates,
      rejectedPredicates: filtered.rejectedPredicates,
      usage: res.usage ?? null,
      overridesHardGates: false,
    };
  } catch (e) {
    const rawUsage = res?.usage ?? e?.usage ?? null;
    const usage = rawUsage && typeof rawUsage === 'object'
      ? {
        inputTokens: rawUsage.inputTokens ?? 0,
        outputTokens: rawUsage.outputTokens ?? 0,
        totalTokens: rawUsage.totalTokens ?? ((rawUsage.inputTokens ?? 0) + (rawUsage.outputTokens ?? 0)),
      }
      : null;
    const invalidBallots = Array.isArray(res?.invalidBallots) && res.invalidBallots.length ? res.invalidBallots : null;
    return {
      status: 'failed',
      reason: reviewFailure(e),
      ...(res?.stoppedReason ? { stoppedReason: res.stoppedReason } : {}),
      ...(invalidBallots ? { invalidBallots } : {}),
      opinions: [],
      suggestedPredicates: [],
      ...(usage ? { usage } : {}),
      overridesHardGates: false,
    };
  }
}

const MAX_REVIEW_KEYFRAMES = 4;

/** 按镜头中点挑选审片原尺寸关键帧帧号（多镜头时均匀上限 4 帧，去重升序） */
export function reviewKeyframeNumbers(film, maxCount = MAX_REVIEW_KEYFRAMES) {
  const totalFrames = Number.isSafeInteger(film?.output?.frames) && film.output.frames > 0 ? film.output.frames : null;
  const clamp = (f) => (totalFrames !== null ? Math.min(totalFrames - 1, Math.max(0, f)) : Math.max(0, f));
  const mids = [];
  for (const shot of film?.shots ?? []) {
    if (Number.isSafeInteger(shot?.in) && Number.isSafeInteger(shot?.out) && shot.out > shot.in) {
      mids.push(clamp(Math.floor((shot.in + shot.out - 1) / 2)));
    }
  }
  let unique = [...new Set(mids)].sort((a, b) => a - b);
  if (!unique.length && totalFrames !== null) {
    unique = [Math.floor((totalFrames - 1) / 2)];
  }
  const limit = Number.isSafeInteger(maxCount) && maxCount > 0 ? maxCount : MAX_REVIEW_KEYFRAMES;
  if (unique.length <= limit) return unique;
  if (limit === 1) return [unique[Math.floor((unique.length - 1) / 2)]];
  const picked = Array.from({ length: limit }, (_, i) => unique[Math.round((i * (unique.length - 1)) / (limit - 1))]);
  return [...new Set(picked)];
}

/** 审片材料：联系表 + 切点条带 + 未缩放原尺寸关键帧（从成片按镜头中点取，最多 4 帧） */
export function reviewMaterials({ master, fps, film, outDir }) {
  mkdirSync(outDir, { recursive: true });
  const images = [];
  const sheet = buildContactSheet({ video: master, fps, out: join(outDir, 'contact.png'), count: 12, cellWidth: 160 });
  if (sheet.ok) images.push({ name: 'contact', path: sheet.outputs[0] });
  if ((film.transitions ?? []).length) {
    const strips = buildCutStrips({ video: master, fps, transitions: film.transitions, outDir: join(outDir, 'cuts') });
    if (strips.ok) for (const p of strips.outputs ?? []) images.push({ name: 'cut', path: p });
  }
  const keyFrames = reviewKeyframeNumbers(film);
  if (keyFrames.length) {
    const kfDir = join(outDir, 'keyframes');
    rmSync(kfDir, { recursive: true, force: true });
    mkdirSync(kfDir, { recursive: true });
    try {
      const { ffmpeg } = compTools();
      const rawFps = fps ?? film?.output?.fps;
      const rate = typeof rawFps === 'number' && Number.isFinite(rawFps) && rawFps > 0
        ? String(rawFps)
        : (() => { const p = parseFps(rawFps); return `${p.num}/${p.den}`; })();
      const select = keyFrames.map((n) => `eq(n\\,${n})`).join('+');
      runTool(ffmpeg, [
        '-hide_banner', '-nostdin', '-v', 'error', '-y',
        '-i', master,
        '-map', '0:v:0',
        '-vf', `fps=fps=${rate},select=${select}`,
        '-fps_mode', 'passthrough',
        '-frames:v', String(keyFrames.length),
        '-c:v', 'png',
        '-start_number', '0',
        join(kfDir, 'tmp-%04d.png'),
      ], { what: '原尺寸审片关键帧' });
      for (let i = 0; i < keyFrames.length; i++) {
        const src = join(kfDir, `tmp-${pad(i)}.png`);
        if (!existsSync(src)) continue;
        const name = `keyframe-f${keyFrames[i]}`;
        const dest = join(kfDir, `${name}.png`);
        renameSync(src, dest);
        images.push({ name, path: dest });
      }
    } catch {
      // 抽帧失败时清理临时目录，不阻断已产出的联系表与切点条带
      rmSync(kfDir, { recursive: true, force: true });
    }
  }
  return images;
}

/* ---------------- 交付 ---------------- */

// ffmpeg 的时限跟着帧数和画幅放宽：每个 1080p 当量帧给 2 秒（算子链在 5090 上 1080p 约 0.14 秒一帧，满载的苹果机上到 1 秒），最少 10 分钟
export const ffmpegTimeoutMs = (frames, [w, h]) => Math.max(600000, Math.ceil(frames * Math.ceil((w * h) / (1920 * 1080)) * 2000));

function artifactRefOf(filePath, mime, localityGroup) {
  const abs = resolve(filePath);
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st?.isFile()) throw coded('contract.delivery-mismatch', `输入产物不存在：${abs}`);
  return {
    uri: pathToFileURL(abs).href,
    bytes: st.size,
    ...(mime ? { mime } : {}),
    ...(localityGroup ? { localityGroup } : {}),
    localPath: abs,
  };
}

/** 构造 comp-job/0.1 清单，将 EXR 帧、锁文件、LUT 与算子链打包为 ArtifactRef 交给独立 comp-worker。 */
export function buildCompJob({
  film, lock, records, lutPath, viewChain, outDir,
  deliveryTier = 'master', encoder = { family: 'ffmpeg-cpu' }, locality, localityGroup, timeoutMs,
}) {
  const locGroup = locality?.group ?? localityGroup ?? DEFAULT_LOCALITY_GROUP;
  const frames = {};
  for (const shot of film.shots) {
    const mine = records.filter((r) => r.shot === shot.id).sort((a, b) => a.frame - b.frame);
    if (mine.length !== shot.out - shot.in) throw coded('contract.delivery-mismatch', `镜头 ${shot.id} 终渲帧数 ${mine.length}，应为 ${shot.out - shot.in}`);
    frames[shot.id] = {
      pattern: join(mine[0].exr, '..', 'l%04d.exr'),
      start: 0,
      kind: 'exr',
      transfer: 'linear',
      artifacts: mine.map((r) => artifactRefOf(r.exr, 'image/x-exr', locGroup)),
    };
  }
  const view = { shaper: VIEW_SHAPER };
  if (viewChain?.dir) {
    view.chainDir = resolve(viewChain.dir);
    if (Array.isArray(viewChain.chain) && viewChain.chain.length > 0) {
      view.chainArtifacts = viewChain.chain.map(({ file, sha256 }) => ({
        ...artifactRefOf(join(viewChain.dir, file), undefined, locGroup),
        name: file,
        ...(sha256 ? { sha256 } : {}),
      }));
    }
  }
  if (lutPath && existsSync(lutPath)) view.lut = artifactRefOf(lutPath, 'text/plain', locGroup);
  return {
    format: 'comp-job/0.1',
    deliveryTier,
    encoder,
    locality: { group: locGroup, hardAffinity: true, maxWanBytes: DEFAULT_MAX_WAN_BYTES, ...(locality ?? {}) },
    inputs: {
      film,
      events: eventsTable(film),
      lock: typeof lock === 'string' ? artifactRefOf(lock, 'application/json', locGroup) : lock,
      frames,
      view,
    },
    output: { outDir },
    timeoutMs: timeoutMs ?? ffmpegTimeoutMs(film.output.frames, film.output.size),
  };
}

/** 六件套：final 档全部帧的 EXR 序列经独立 comp-worker 子进程执行交付；传 signal 或 async=true 时异步执行并支持取消清理。 */
export function deliverBundle({
  film, lock, records, lutPath, viewChain, outDir,
  signal, localityGroup, locality, deliveryTier = 'master', encoder = { family: 'ffmpeg-cpu' }, timeoutMs, async: useAsync = false,
}) {
  const job = buildCompJob({ film, lock, records, lutPath, viewChain, outDir, deliveryTier, encoder, locality, localityGroup, timeoutMs });
  const workerLoc = localityGroup ?? job.locality.group;
  if (signal !== undefined || useAsync) {
    return runCompWorkerJob(job, {
      localityGroup: workerLoc,
      signal,
      timeoutMs: job.timeoutMs,
      onSpawn: (pid) => registerManagedPid(pid, { detached: process.platform !== 'win32' }),
      onExit: (pid) => unregisterManagedPid(pid),
    });
  }
  return runCompWorkerJobSync(job, { localityGroup: workerLoc, timeoutMs: job.timeoutMs });
}

/**
 * 把 L2–L5 的复核写进 report.json 的 verification 键，同时对齐顶层 ok 与 verification.ok 并紧邻写出
 * unresolvedReviewOpinions（成立 L5 审片意见条数），再照 comp 的完整性规则重新锚定：
 * run.json 的 reportBodySha256 换成新报告正文（不含 run.json 那一项）的摘要，报告里 run.json 的字节数与摘要跟着更新。
 * 写完用 comp 的 verifyDeliveryBundle 自查一遍。
 */
export function writeVerification(dir, verification) {
  const rawReport = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  const l5Opinions = Array.isArray(verification?.L5?.opinions)
    ? verification.L5.opinions
    : (Array.isArray(verification?.layers?.L5?.opinions) ? verification.layers.L5.opinions : []);
  const unresolvedReviewOpinions = l5Opinions.length;
  const {
    format,
    film,
    delivery,
    ok: prevOk,
    unresolvedReviewOpinions: _prevUnresolved,
    checks,
    probes,
    loudness,
    files,
    verification: _prevVerification,
    ...rest
  } = rawReport;
  const filesWithoutRun = { ...files };
  delete filesWithoutRun['run.json'];
  const report = {
    ...(format !== undefined ? { format } : {}),
    ...(film !== undefined ? { film } : {}),
    ...(delivery !== undefined ? { delivery } : {}),
    ok: Boolean(prevOk && verification?.ok !== false),
    unresolvedReviewOpinions,
    ...(checks !== undefined ? { checks } : {}),
    ...(probes !== undefined ? { probes } : {}),
    ...(loudness !== undefined ? { loudness } : {}),
    files: filesWithoutRun,
    ...rest,
    verification,
  };
  run.reportBodySha256 = sha256(jsonBytes(report));
  const runBytes = jsonBytes(run);
  writeFileSync(join(dir, 'run.json'), runBytes);
  report.files = { ...filesWithoutRun, 'run.json': { bytes: runBytes.length, sha256: sha256(runBytes) } };
  writeFileSync(join(dir, 'report.json'), jsonBytes(report));
  return verifyDeliveryBundle(dir);
}

export const listDir = (dir) => (existsSync(dir) ? readdirSync(dir) : []);
