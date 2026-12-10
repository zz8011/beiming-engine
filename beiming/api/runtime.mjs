// 服务端的运行环境：卡库、外部工具（Blender、FFmpeg、无头浏览器）在不在、agx-mhc 查找表、签锁要的资源目录。
// 这里只认识环境，不认识请求。找不到的工具交回 null，由调用方报 env.missing-tool / env.ffmpeg-missing。
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { atomicWriteFile } from '../../core/foundation/atomic-fs.mjs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  analyticAgxCube,
  BEIMING,
  CONTRACTS_VERSION,
  KERNEL_EVAL_VERSION,
  loadCardLibrary,
  THREE_VERSION,
} from '../cards/library-snapshot.mjs';
import { tools as compTools, bakeAgxLut, ensureViewChain as ensureChainDir, SHAPER } from '../comp/index.mjs';
import { findBlender } from '../sources/blender/host.mjs';
import { sourceKey as coreKey } from '../sources/core/chassis/build.mjs';
import { packDir } from '../sources/core/source.mjs';

export { analyticAgxCube, BEIMING, CONTRACTS_VERSION, KERNEL_EVAL_VERSION, loadCardLibrary, THREE_VERSION };

const REPO = join(BEIMING, '..');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** comp 分流拼接的对数整形参数（stitch 的写法），取自查找表烘焙的常数 */
export const VIEW_SHAPER = Object.freeze({ minEv: SHAPER.minStops, maxEv: SHAPER.maxStops, mid: SHAPER.midGray });

let blenderCache;
let blenderEnvKey;
/** Blender：{ bin, version }；找不到是 null（按当前 BEIMING_BLENDER 环境变量缓存） */
export function blenderInfo() {
  const envKey = process.env.BEIMING_BLENDER ?? '';
  if (blenderCache !== undefined && blenderEnvKey === envKey) return blenderCache;
  blenderEnvKey = envKey;
  const bin = findBlender();
  if (!bin) return (blenderCache = null);
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 60000 });
  const m = /Blender\s+(\d+\.\d+\.\d+)/.exec(r.stdout ?? '');
  blenderCache = m ? { bin, version: m[1] } : null;
  return blenderCache;
}

let ffmpegCache;
/** FFmpeg 和 ffprobe 都跑得起来才算有 */
export function hasFfmpeg() {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const { ffmpeg, ffprobe } = compTools();
  ffmpegCache = [ffmpeg, ffprobe].every((bin) => spawnSync(bin, ['-version'], { stdio: 'ignore', timeout: 20000 }).status === 0);
  return ffmpegCache;
}

export const engineCodeExclusions = Object.freeze({
  dirs: Object.freeze(['out', '__pycache__', '.git', 'node_modules']),
  paths: Object.freeze(['packages/audio/bench.mjs', 'core/backends/bench.mjs']),
  names: Object.freeze([/\.test\./i, /\.md$/i, /^bench.*\.mjs$/i]),
});
const SKIP_DIRS = new Set(engineCodeExclusions.dirs);
const isSkippedRuntimeFile = (name) => engineCodeExclusions.names.some(pattern => pattern.test(name));
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function collectRuntimeFiles(dir, root, out = []) {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return out;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
  for (const e of entries) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) collectRuntimeFiles(abs, root, out);
    } else if (e.isFile() || (e.isSymbolicLink() && statSync(abs, { throwIfNoEntry: false })?.isFile())) {
      const rel = relative(root, abs).split(sep).join('/');
      if (!isSkippedRuntimeFile(e.name) && !engineCodeExclusions.paths.includes(rel)) {
        out.push({ rel, abs });
      }
    }
  }
  return out;
}

const SCENE_PROBE_PLAN = 'beiming/sources/scene-probe-plan.mjs';
const HOST_SCENE_PROBE_PLAN = 'beiming/host/page/scene-probe-plan.mjs';
const SCENE_PROBE_MEASURE = 'beiming/sources/scene-probe-measure.mjs';
// 二维讲解舞台的实现迁出 sources/three 后 two-d.js 只是薄 re-export；页面按请求从磁盘现读它，不属于 Node 启动期静态加载，
// 所以按文件登记进 three 的摘要清单而不进 NODE_ONLY_ESM_EXACT（热改后常驻进程的有效摘要立即跟随磁盘）。
const TWO_D_STAGE = 'beiming/cards/two-d/stage.js';
const BLENDER_PROBE_DEPS = new Set([
  HOST_SCENE_PROBE_PLAN,
  SCENE_PROBE_MEASURE,
  'beiming/host/page/measure.js',
  'beiming/sources/three/hosts.mjs',
]);

const SOURCE_RUNTIME_PROFILES = Object.freeze({
  three: Object.freeze({
    dirs: Object.freeze(['beiming/sources/three', 'beiming/host/page']),
    files: Object.freeze([SCENE_PROBE_PLAN, SCENE_PROBE_MEASURE, TWO_D_STAGE]),
    dualLoaded: true,
    probeDepsNodeOnly: false,
    hasScenePacks: false,
    extraCardIds: Object.freeze(['camera.spline']),
    builtinLegacy: true,
    launchMode: 'page',
    slotByDevice: false,
    browserLaunchError: true,
    usePageFilmDir: true,
    hasBrowserBuild: true,
    nativeSceneExr: true,
    supportsAbortSignal: true,
    metersInFlightGpu: true,
    compositesDisplayPaper: true,
    isolateInputSnapshot: false,
    usesCoreLane: false,
    imageCheck: 'three',
  }),
  blender: Object.freeze({
    dirs: Object.freeze(['beiming/sources/blender']),
    files: Object.freeze([SCENE_PROBE_PLAN, ...BLENDER_PROBE_DEPS]),
    dualLoaded: false,
    probeDepsNodeOnly: true,
    hasScenePacks: false,
    extraCardIds: Object.freeze(['camera.spline']),
    builtinLegacy: true,
    launchMode: 'blender',
    slotByDevice: true,
    browserLaunchError: false,
    usePageFilmDir: false,
    hasBrowserBuild: false,
    nativeSceneExr: false,
    supportsAbortSignal: false,
    metersInFlightGpu: false,
    compositesDisplayPaper: false,
    isolateInputSnapshot: true,
    usesCoreLane: false,
    imageCheck: 'blender',
  }),
  core: Object.freeze({
    dirs: Object.freeze(['beiming/sources/core']),
    files: Object.freeze([]),
    dualLoaded: false,
    probeDepsNodeOnly: false,
    hasScenePacks: true,
    extraCardIds: Object.freeze([]),
    builtinLegacy: false,
    launchMode: 'core',
    slotByDevice: false,
    browserLaunchError: false,
    usePageFilmDir: false,
    hasBrowserBuild: false,
    nativeSceneExr: false,
    supportsAbortSignal: false,
    metersInFlightGpu: false,
    compositesDisplayPaper: false,
    isolateInputSnapshot: false,
    usesCoreLane: true,
    imageCheck: null,
  }),
});
const runtimeProfileOf = (id) => (typeof id === 'string' && Object.hasOwn(SOURCE_RUNTIME_PROFILES, id) ? SOURCE_RUNTIME_PROFILES[id] : null);
export const sourceRuntimeProfile = runtimeProfileOf;
export const cardTargetsSource = (card, sourceId) => Array.isArray(card?.livesIn) && new Set(card.livesIn).has(`source:${sourceId}`);

export function engineCodeDirs(source) {
  // packages/audio 是所有帧源共用的内存母带 / 响度计代码，Node 进程静态导入，必须进引擎代码摘要。
  // core 覆盖 core/kernel 与 core/comp（PR #7 的合成实现）。
  const dirs = ['core', 'beiming/kernel/eval', 'routes/c-style/fonts', 'packages/audio'];
  const profile = runtimeProfileOf(source);
  if (profile) {
    dirs.push(...profile.dirs);
  } else if (typeof source === 'string' && /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(source)) {
    dirs.push(`beiming/sources/${source}`);
  }
  return dirs;
}

export function engineCodeFiles(source) {
  const files = ['beiming/comp/audio.mjs'];
  const profile = runtimeProfileOf(source);
  if (profile) files.push(...profile.files);
  return files;
}

const NODE_ONLY_ESM_EXACT = new Set([
  'core/backends/page/binary-channel.mjs',
  'core/backends/page/http-server.mjs',
  'core/backends/page/ws-upgrade.mjs',
  'core/backends/page/mask.mjs',
  'core/backends/frame-packet.mjs',
  'core/backends/webgpu/aov.mjs',
  'core/backends/webgpu/backend.mjs',
  'beiming/comp/audio.mjs',
  'beiming/host/page/host.mjs',
  HOST_SCENE_PROBE_PLAN,
  'beiming/sources/blender/caps.mjs',
  'beiming/sources/blender/host.mjs',
  SCENE_PROBE_PLAN,
]);
const DUAL_LOADED_THREE_EXACT = new Set([
  'core/backends/page/frame-wire.mjs',
  'beiming/sources/three/caps.mjs',
  'beiming/sources/three/hosts.mjs',
  'beiming/sources/three/plan.mjs',
  'beiming/sources/three/source.js',
]);
const isKernelEvalMjs = (rel) => rel.startsWith('beiming/kernel/eval/') && rel.endsWith('.mjs');
// packages/audio 只被 Node 进程静态导入，浏览器与子进程都不会按请求从磁盘现读
const isPackagesAudioMjs = (rel) => rel.startsWith('packages/audio/') && rel.endsWith('.mjs');
const isCoreKernelMjs = (rel) => rel.startsWith('core/kernel/') && rel.endsWith('.mjs');
const isCoreCompMjs = (rel) => rel.startsWith('core/comp/') && rel.endsWith('.mjs');
const isFoundationMjs = (rel) => rel.startsWith('core/foundation/') && rel.endsWith('.mjs');
const isTrackedInProcessRel = (rel) => isKernelEvalMjs(rel) || isPackagesAudioMjs(rel) || isCoreKernelMjs(rel) || isCoreCompMjs(rel) || isFoundationMjs(rel)
  || NODE_ONLY_ESM_EXACT.has(rel) || DUAL_LOADED_THREE_EXACT.has(rel) || BLENDER_PROBE_DEPS.has(rel);
// 仅在 Node 进程静态加载、不被浏览器/子进程按请求从磁盘现读的 ESM 文件
const isNodeOnlyEsmRel = (source, rel) => {
  const profile = runtimeProfileOf(source);
  return NODE_ONLY_ESM_EXACT.has(rel) || isPackagesAudioMjs(rel) || isCoreCompMjs(rel) || isFoundationMjs(rel)
    || (!profile?.dualLoaded && (rel === 'core/backends/page/frame-wire.mjs' || isKernelEvalMjs(rel) || isCoreKernelMjs(rel)))
    || (Boolean(profile?.probeDepsNodeOnly) && BLENDER_PROBE_DEPS.has(rel));
};
// 同时被 Node 启动静态导入且被页面宿主按请求从磁盘读给浏览器的双端加载文件（three 帧源）
const isDualLoadedRel = (source, rel) => (
  Boolean(runtimeProfileOf(source)?.dualLoaded) && (DUAL_LOADED_THREE_EXACT.has(rel) || isKernelEvalMjs(rel) || isCoreKernelMjs(rel))
);

function runtimeFileDigest(abs) {
  const bytes = readFileSync(abs);
  return { length: bytes.length, sha256: sha256(bytes) };
}

// 启动期只读快照：本 Node 进程静态导入并缓存在 ESM 模块表中的运行时文件摘要（仅在 effective=true 且 root===REPO 时用于标识本进程实际产出的像素版本）
const LOADED_IN_PROCESS_DIGESTS = (() => {
  const map = new Map();
  for (const dir of ['beiming/kernel/eval', 'core/kernel', 'core/comp', 'core/backends', 'core/foundation', 'beiming/host/page', 'beiming/sources/three', 'beiming/sources/blender', 'packages/audio']) {
    for (const item of collectRuntimeFiles(join(REPO, dir), REPO)) {
      if (isTrackedInProcessRel(item.rel)) {
        map.set(item.rel, Object.freeze(runtimeFileDigest(item.abs)));
      }
    }
  }
  for (const rel of engineCodeFiles('three')) {
    const abs = join(REPO, rel);
    if (statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      map.set(rel, Object.freeze(runtimeFileDigest(abs)));
    }
  }
  return map;
})();

/**
 * 计算指定帧源依赖的引擎运行时代码与锁定字体摘要：
 * - effective = false（默认，供签锁镜像与外部 root 单测使用）：全部文件实时读盘；
 * - effective = true 且 root === REPO（供本进程缓存键与交付核对使用）：
 *   1. 仅按作业现读磁盘的脚本/字体/扩展源实时读盘；
 *   2. 仅 Node 静态加载的 ESM 文件（host.mjs、blender/{caps,host}.mjs、core/comp/*.mjs 及非 three 的 kernel/eval 与 core/kernel/*.mjs）取启动期快照 LOADED_IN_PROCESS_DIGESTS；
 *   3. 双端加载文件（three 的 sources/three/{caps,plan,source}.*、kernel/eval/*.mjs 与 core/kernel/*.mjs，浏览器按请求读盘而 Node 用启动期模块缓存）：
 *      未改动时与磁盘摘要严格一致；热改磁盘后同时计入磁盘现读与 `#in-process` 启动快照，既使旧缓存与旧交付锁立即失效，又隔离重启后的干净新版缓存键。
 */
export function engineCodeDigest(source, { root = REPO, effective = false } = {}) {
  const src = typeof source === 'string' ? source : '';
  const dirs = engineCodeDirs(src);
  const useInProcess = Boolean(effective) && resolve(root) === resolve(REPO);
  const entriesByRel = new Map();
  const h = createHash('sha256');
  h.update(`engine-code-digest/1\0source:${src}\0`);
  for (const dir of dirs) {
    const absDir = join(root, dir);
    const hasInProcess = useInProcess && [...LOADED_IN_PROCESS_DIGESTS.keys()].some((rel) => rel.startsWith(`${dir}/`));
    const existsOnDisk = Boolean(statSync(absDir, { throwIfNoEntry: false })?.isDirectory());
    const exists = existsOnDisk || hasInProcess;
    h.update(`dir:${dir}\0${exists ? 'present' : 'missing'}\0`);
    if (existsOnDisk) {
      for (const item of collectRuntimeFiles(absDir, root)) {
        if (useInProcess && isNodeOnlyEsmRel(src, item.rel)) continue;
        entriesByRel.set(item.rel, runtimeFileDigest(item.abs));
      }
    }
    if (useInProcess) {
      for (const [rel, snap] of LOADED_IN_PROCESS_DIGESTS) {
        if (!rel.startsWith(`${dir}/`)) continue;
        if (isNodeOnlyEsmRel(src, rel)) {
          entriesByRel.set(rel, snap);
        } else if (isDualLoadedRel(src, rel)) {
          const live = entriesByRel.get(rel);
          if (!live || live.sha256 !== snap.sha256 || live.length !== snap.length) {
            entriesByRel.set(`${rel}#in-process`, snap);
          }
        }
      }
    }
  }
  // 场景探针的共享依赖按源登记，避免扫描 sources 整棵树或改变核心帧源的缓存键。
  for (const rel of engineCodeFiles(src)) {
    if (useInProcess && isNodeOnlyEsmRel(src, rel)) {
      const snap = LOADED_IN_PROCESS_DIGESTS.get(rel);
      if (snap) entriesByRel.set(rel, snap);
    } else {
      const abs = join(root, rel);
      if (statSync(abs, { throwIfNoEntry: false })?.isFile()) {
        entriesByRel.set(rel, runtimeFileDigest(abs));
      }
    }
  }
  for (const rel of [...entriesByRel.keys()].sort(byCodePoint)) {
    const entry = entriesByRel.get(rel);
    h.update(`file:${rel}\0${entry.length}\0${entry.sha256}\0`);
  }
  return `sha256:${h.digest('hex')}`;
}

function findCardDirs(cardsRoot, wanted) {
  const found = new Map();
  if (!wanted.size || !statSync(cardsRoot, { throwIfNoEntry: false })?.isDirectory()) return found;
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodePoint(a.name, b.name));
    const hasCardJson = entries.some((e) => e.name === 'card.json'
      && (e.isFile() || (e.isSymbolicLink() && statSync(join(dir, e.name), { throwIfNoEntry: false })?.isFile())));
    if (hasCardJson) {
      try {
        const card = JSON.parse(readFileSync(join(dir, 'card.json'), 'utf8'));
        if (typeof card?.id === 'string' && wanted.has(card.id)) {
          const list = found.get(card.id) ?? [];
          list.push(dir);
          found.set(card.id, list);
        }
      } catch { /* 忽略无关目录中无法解析的 card.json */ }
      return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name)) walk(join(dir, e.name));
    }
  }
  walk(cardsRoot);
  return found;
}

/**
 * 按次实时哈希给定 cardIds 在 beiming/cards/ 对应目录的非测试运行时文件（不缓存、不扫描无关卡）。
 * 找不到的合成测试卡名确定性标记为 missing。
 */
export function liveCardsDigest(cardIds, { root = REPO } = {}) {
  const ids = [...new Set([...(cardIds ?? [])].filter((id) => typeof id === 'string' && id.length > 0))].sort(byCodePoint);
  const h = createHash('sha256');
  h.update('live-cards-digest/1\0');
  if (!ids.length) {
    h.update('empty\0');
    return `sha256:${h.digest('hex')}`;
  }
  const found = findCardDirs(join(root, 'beiming', 'cards'), new Set(ids));
  for (const id of ids) {
    const dirs = found.get(id);
    if (!dirs?.length) {
      h.update(`card:${id}\0missing\0`);
      continue;
    }
    h.update(`card:${id}\0present\0`);
    const filesByRel = new Map();
    for (const dir of dirs) {
      for (const item of collectRuntimeFiles(dir, root)) filesByRel.set(item.rel, item.abs);
    }
    for (const rel of [...filesByRel.keys()].sort(byCodePoint)) {
      const bytes = readFileSync(filesByRel.get(rel));
      h.update(`file:${rel}\0${bytes.length}\0`);
      h.update(bytes);
      h.update('\0');
    }
  }
  return `sha256:${h.digest('hex')}`;
}

/** 页面宿主用的 three 构建产物与引擎/字体代码摘要（锁里 sources.three.image） */
export function threeImage(opts = {}) {
  const root = opts?.root ?? REPO;
  const effective = Boolean(opts?.effective);
  const file = join(root, 'node_modules/three-webgpu/build/three.module.js');
  const upstream = existsSync(file) ? sha256(readFileSync(file)) : sha256(Buffer.from(`three ${THREE_VERSION}`));
  const code = engineCodeDigest('three', { root, effective });
  return `sha256:${sha256(Buffer.from(`three\0${THREE_VERSION}\0${upstream}\0${code}\0`))}`;
}

/** Blender 的运行环境与引擎/字体代码摘要（锁里 sources.blender.image） */
export function blenderImage(version, opts = {}) {
  const root = opts?.root ?? REPO;
  const effective = Boolean(opts?.effective);
  const base = sha256(Buffer.from(`blender ${version} cycles`));
  const code = engineCodeDigest('blender', { root, effective });
  return `sha256:${sha256(Buffer.from(`blender\0${version}\0${base}\0${code}\0`))}`;
}

/** 核心帧源的内核源码摘要与引擎代码摘要（锁里 sources.core.image） */
export function coreImage(version, opts = {}) {
  const code = engineCodeDigest('core', { root: opts?.root ?? REPO, effective: Boolean(opts?.effective) });
  return `sha256:${sha256(Buffer.from(`core\0${version}\0${code}\0`))}`;
}

const LIVE_IMAGE_RESOLVERS = Object.freeze({
  three: () => threeImage({ effective: true }),
  blender: (lockedSource) => {
    const ver = blenderInfo()?.version ?? lockedSource?.version;
    return ver ? blenderImage(ver, { effective: true }) : null;
  },
});

/** 交付核锁用：返回需核对有效镜像的帧源当前有效摘要；无需镜像核对的帧源返回 undefined */
export function liveSourceImage(source, lockedSource) {
  const key = runtimeProfileOf(source)?.imageCheck;
  return key ? LIVE_IMAGE_RESOLVERS[key](lockedSource) : undefined;
}

/** 场景包契约 5.7 要算哈希的那段文本：包目录里每个文件一行「sha256、两个空格、相对路径」，按路径的 UTF-8 字节序排。
 *  包里有符号链接就拒、不跟随：5.7 和 SP6 要包哈希只由包里各文件的路径和内容定，跟随链接会把包外的东西算进来，跳过又会漏掉读入方读得到的文件。
 *  包目录本身是符号链接也一样拒：readdirSync 会跟着它读到别处 */
export function packHashText(dir) {
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`场景包目录 ${basename(dir)} 本身是符号链接：包哈希只由包里的文件算（场景包契约 5.7），不跟随链接`);
  const entries = readdirSync(dir, { withFileTypes: true, recursive: true });
  const rel = (e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/');
  const link = entries.find((e) => e.isSymbolicLink());
  if (link) throw new Error(`场景包里有符号链接 ${rel(link)}：包哈希只由包里的文件算（场景包契约 5.7），不跟随链接`);
  const files = entries.filter((e) => e.isFile()).map(rel)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return Buffer.from(files.map((f) => `${sha256(readFileSync(join(dir, f)))}  ${f}\n`).join(''));
}

/**
 * agx-mhc 查找表：有 Blender（或已有正式表）时读写 dataDir/view/agx-mhc.cube（65³ OCIO 烘焙）；
 * 无 Blender 且尚无正式表时将纯 JS 兜底表单独写到 agx-mhc.fallback.cube，绝不污染正式表路径，恢复 Blender 后自动烘正式 65³ 表。
 */
const lutPromises = new Map();
export function ensureLut(dataDir) {
  const b = blenderInfo();
  const realPath = join(dataDir, 'view', 'agx-mhc.cube');
  if (b || existsSync(realPath)) {
    if (!lutPromises.has(realPath)) {
      lutPromises.set(realPath, (async () => {
        if (!existsSync(realPath)) {
          mkdirSync(dirname(realPath), { recursive: true });
          await bakeAgxLut({ blenderBin: b.bin, gridSize: 65, outPath: realPath });
        }
        return { path: realPath, sha256: `sha256:${sha256(readFileSync(realPath))}`, fallback: false };
      })().catch((e) => { lutPromises.delete(realPath); throw e; }));
    }
    return lutPromises.get(realPath);
  }
  const fbPath = join(dataDir, 'view', 'agx-mhc.fallback.cube');
  if (!lutPromises.has(fbPath)) {
    lutPromises.set(fbPath, (async () => {
      if (!existsSync(fbPath)) {
        await atomicWriteFile(fbPath, analyticAgxCube(), { mkdir: true });
      }
      return { path: fbPath, sha256: `sha256:${sha256(readFileSync(fbPath))}`, fallback: true };
    })().catch((e) => { lutPromises.delete(fbPath); throw e; }));
  }
  return lutPromises.get(fbPath);
}

/**
 * agx-mhc 的算子链（comp/lut/view-chain.mjs）：有 Blender（或已有派生好的目录）时派生到 dataDir/view/agx-mhc.chain 并逐个对清单核，
 * 返回 { dir, chain }；没有 Blender、也没有派生过的目录时返回 null，签锁与出片照旧用 ensureLut 那一张表。
 * 清单对不上报 env.lib-mismatch，不退回单张表。
 */
const chainPromises = new Map();
export function ensureViewChain(dataDir) {
  const b = blenderInfo(), dir = join(dataDir, 'view', 'agx-mhc.chain');
  if (!b && !existsSync(dir)) return Promise.resolve(null);
  if (!chainPromises.has(dir)) {
    chainPromises.set(dir, ensureChainDir({ blenderBin: b?.bin, dir }).then((chain) => ({ dir, chain }))
      .catch((e) => { chainPromises.delete(dir); throw e; }));
  }
  return chainPromises.get(dir);
}

/**
 * 签锁要的资源目录（kernel/lock-gen.mjs 的 context）。缺 Blender 时 blender 帧源不进目录，片子用到它签锁会失败。
 * lut 是 ensureLut 的结果，chain 是 ensureViewChain 的结果；给了 chain 就签带 viewChain 的锁（两样都没有签不了锁）。
 * film、filmDir 给了、片子里又有核心镜头时，core 帧源进目录：版本是内核源码摘要（和核心帧源能力声明的 version 同一个），
 * scenePacks 是每个核心镜头的场景包（相对 filmDir）照场景包契约 5.7 拼的那段文本，锁生成器对它算 sha256 就是包哈希。
 */
export function lockContext({ rev, library, lut, chain, assets, machine = { class: 'local', driver: process.platform }, root, film, filmDir }) {
  // 现网进程签锁与 deliver 核锁同口径（effective: true），确保锁精确锚定本进程实际执行的代码/字体组合；传入外部 root 时仍全盘实时读盘
  const opts = root ? { root } : { effective: true };
  const sources = { three: { version: THREE_VERSION, host: 'page', image: threeImage(opts) } };
  const b = blenderInfo();
  if (b) sources.blender = { version: b.version, host: 'cycles', image: blenderImage(b.version, opts) };
  const coreShots = (film?.shots ?? []).flatMap((shot) => {
    // 写了 renderer 时出帧的是它那一套（片子描述契约 3.3），场景包取它的 entry；它不是 core、镜头顶层是 core 时，锁生成器照样要顶层这一份
    const p = [shot.renderer, shot].find((x) => runtimeProfileOf(x?.source)?.hasScenePacks);
    // 没写 entry 的核心镜头不进 scenePacks：锁生成器照缺了这个镜头的场景包报错
    return typeof p?.entry === 'string' ? [[shot.id, p.entry]] : [];
  });
  if (coreShots.length && filmDir) {
    sources.core = {
      version: coreKey(), host: 'offscreen', image: coreImage(coreKey(), opts),
      scenePacks: Object.fromEntries(coreShots.map(([id, entry]) => [id, packHashText(packDir(filmDir, entry))])),
    };
  }
  const compVer = library['comp.display']?.card?.status?.find((s) => s.host === 'node')?.source ?? process.versions.node;
  const sameMinor = (a, c) => typeof a === 'string' && typeof c === 'string' && a.split('.').slice(0, 2).join('.') === c.split('.').slice(0, 2).join('.');
  return {
    issuer: 'server', contracts: CONTRACTS_VERSION, rev, machine, sources,
    cards: Object.fromEntries(Object.entries(library).map(([id, { card, files }]) => {
      const status = b && cardTargetsSource(card, 'blender') && !card.status.some((s) => s.host === 'cycles' && s.source === b.version)
        && card.status.some((s) => s.host === 'cycles' && sameMinor(s.source, b.version))
        ? [...card.status, { ...card.status.find((s) => s.host === 'cycles'), source: b.version }]
        : card.status;
      return [id, { version: card.version, impl: [...card.livesIn], files, status }];
    })),
    tools: { data: { host: 'kernel-eval', version: KERNEL_EVAL_VERSION }, comp: { host: 'node', version: compVer } },
    assets, view: lut ? { 'agx-mhc': readFileSync(lut.path) } : {}, templates: { floor: '1.0.0' },
    ...(chain ? { viewChain: { 'agx-mhc': signedChain(chain) } } : {}),
  };
}

// 签进锁的字节要和清单一致：chain 是进程第一次照 view-chain-lock.json 核过的，目录里的文件之后被换掉时，在签锁这一步就报 env.lib-mismatch，不签出执行器会拒收的锁
function signedChain({ dir, chain }) {
  return chain.map(({ file, sha256 }) => {
    const bytes = readFileSync(join(dir, file));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Object.assign(new Error(`算子文件 ${file} 在核对后被改动`), { code: 'env.lib-mismatch' });
    return { file, bytes };
  });
}

/** 交给指定帧源的卡目录：落点在该帧源的卡，加上其额外声明的跨源数据卡（如相机样条） */
export function sourceCardDirs(library, sourceId) {
  const extras = new Set(runtimeProfileOf(sourceId)?.extraCardIds ?? []);
  return Object.values(library)
    .filter(({ card }) => cardTargetsSource(card, sourceId) || extras.has(card.id))
    .map((c) => c.dir)
    .sort();
}

/** 交给 three 帧源的卡目录：落点在 three 的卡，加相机样条（数据卡里唯一在 three 有地方写的） */
export const threeCardDirs = (library) => sourceCardDirs(library, 'three');

export const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;
