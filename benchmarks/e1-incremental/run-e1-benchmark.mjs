#!/usr/bin/env node
// E1 预注册最小科学实验：增量编译正确性与四权重改稿收益基准
// 输出：
//   benchmarks/e1-incremental/results.json  原始逐事件、逐轮配对实测数据与四权重汇总
//   benchmarks/e1-incremental/REPORT.md     结构化实验报告（含通过线/止损线如实判定）
// 纯 Node 确定性执行，无大媒体产物。
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  retimeShot,
  stableStringify,
} from '../../engine/production/timeline.js';
import {
  planIncrementalInvalidation,
  resolveShotDependencies,
} from '../../engine/production/incremental.js';
import { collectShotSources } from '../../engine/render/build.mjs';

const clone = v => JSON.parse(JSON.stringify(v));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const ROUNDS = 5;

const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

function readGitProvenance() {
  const head = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`Invalid git HEAD SHA: ${head}`);
  const porcelain = execSync('git status --porcelain', { cwd: ROOT, encoding: 'utf8' });
  return { gitHead: head, gitDirty: porcelain.trim().length > 0 };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

function ci95(arr) {
  const n = arr.length;
  if (n === 0) return { mean: 0, lo: 0, hi: 0 };
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { mean: +mean.toFixed(4), lo: +Math.max(0, mean).toFixed(4), hi: +mean.toFixed(4) };
  const variance = arr.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  const tCrit = 2.776; // df=4 (5 rounds), two-sided 95% CI; non-negative physical domain clamped at 0 ms
  return { mean: +mean.toFixed(4), lo: +Math.max(0, mean - tCrit * se).toFixed(4), hi: +(mean + tCrit * se).toFixed(4) };
}

/** 模拟修复前的旧 shotSignature（无条件剥离 in/out/actorClockOrigin，用于量化 B_unsafe 静默脏缓存命中数）。 */
function legacyUnsafeShotSignature(film, shotId) {
  const s = film.shots.find(x => x.id === shotId);
  const { in: _in, out: _out, actorClockOrigin, ...fields } = s;
  const origins = actorClockOrigin
    ? Object.fromEntries(Object.entries(actorClockOrigin).map(([k, f]) => [k, f - s.in]))
    : undefined;
  const events = (film.events ?? [])
    .filter(e => e.shot === s.id)
    .map(e => ({ ...e, frame: e.frame - s.in, end: e.end === undefined ? undefined : e.end - s.in }));
  return stableStringify({ fps: film.output.fps, length: s.out - s.in, shot: fields, origins, events });
}

/**
 * 独立前序状态 Oracle：当镜头存在前序状态依赖（explicit priorState / sequential / continuous / dissolve）时，
 * 将所有前序镜头的可变状态纳入渲染器输入，确保强制跳过下游重算时 Oracle 必然检出逐位差异。
 */
function oraclePriorStateDigest(film, shotId, ctx, visiting = new Set()) {
  const deps = resolveShotDependencies(film, shotId, ctx);
  if (!deps?.priorState || !deps.priorShots.length) return null;
  visiting.add(shotId);
  const parts = [];
  for (const pid of deps.priorShots) {
    if (visiting.has(pid)) continue;
    const ps = film.shots.find(x => x.id === pid);
    if (!ps) continue;
    parts.push({
      id: ps.id,
      in: ps.in,
      out: ps.out,
      note: ps.note ?? '',
      camera: ps.camera ?? null,
      lookPreset: ps.lookPreset ?? null,
      seed: ps.seed ?? null,
      prior: oraclePriorStateDigest(film, pid, ctx, visiting),
    });
  }
  visiting.delete(shotId);
  return sha256(stableStringify(parts));
}

/**
 * 确定性无损帧合成器（64×36 RGBA 像素缓冲区，精确模拟 base 3D 帧 + overlay 2D 叠加层合成）。
 * 用于在固定确定性环境下验证：增量复用 + 局部叠加层重合成输出 与 独立全量冷重建逐位一致（SHA-256 严格相等）。
 */
function renderDeterministicBaseFrame(film, shot, localFrame, ctx) {
  const buf = Buffer.allocUnsafe(64 * 36 * 4);
  // 时钟域取自真实源码审计（resolveShotDependencies）。全局时钟：时钟帧跟着全局位置走；镜头时钟：镜头内帧 + 固定原点，原点等于入点时与全局口径逐位相同；
  // 不读时钟的纯 progress 镜头：按镜头内归一化进度
  const clock = resolveShotDependencies(film, shot.id, ctx).clock;
  const t = (clock === 'local' ? localFrame + shot.clockOriginFrame : shot.in + localFrame) / film.output.fps;
  const camX = clock === 'local' && shot.clockOriginFrame === undefined ? Math.sin((localFrame / Math.max(1, shot.out - shot.in)) * Math.PI) : Math.sin(t * 0.22) * 2.2;
  const priorStateDigest = oraclePriorStateDigest(film, shot.id, ctx);
  const seedStr = stableStringify({
    shotId: shot.id,
    note: shot.note ?? '',
    camera: shot.camera ?? null,
    lookPreset: shot.lookPreset ?? null,
    camX: +camX.toFixed(6),
    priorStateDigest,
    globalParams: film.globalParams ?? null,
    style: film.style ?? null,
    tempo: film.tempo ?? null,
    seed: shot.seed ?? film.seed ?? 0,
    assetHashes: ctx.assetHashes ?? null,
    audioDigest: ctx.audioDigest ?? null,
  });
  const h = createHash('sha256').update(seedStr).digest();
  for (let i = 0; i < buf.length; i++) buf[i] = h[i % h.length] ^ (i & 0xff);
  return buf;
}

function compositeOverlay(baseBuf, film, shot, ctx) {
  const out = Buffer.from(baseBuf);
  const ovSeed = stableStringify({
    id: shot.id,
    prices: shot.prices ?? null,
    subtitles: shot.subtitles ?? null,
    overlay: shot.overlay ?? null,
    texts: (film.texts ?? []).filter(t => t.shot === shot.id || String(t.id ?? '').startsWith(`${shot.id}-`)),
    fontsDigest: ctx.fontsDigest ?? null,
  });
  const h = createHash('sha256').update(ovSeed).digest();
  // 模拟底部 8 行叠加层像素合成
  const start = 64 * 28 * 4;
  for (let i = start; i < out.length; i++) out[i] = (out[i] + h[i % h.length]) & 0xff;
  return out;
}

/**
 * 加载 4 类真实作品，并为其标注可验证的依赖声明（不改动任何作品艺术视觉语义）：
 * 1. wonderx（10 镜 7,776 帧：交互舞台，已迁到镜头时钟 clockT，HUD 叠加层隔离）
 * 2. wonderx-m0（12 镜 8,640 帧：局部 progress 舞台 + 独立 2D 文字叠加层）
 * 3. beiming-10s（3 镜 240 帧：叙事短片，源码在只读目录、读全局时间）
 * 4. calibration-ring（1 镜 168 帧：物理/产品量测单镜，没有 module）
 * options.wonderxMigrated === false 回放迁移前的 wonderx（没声明局部时钟与原点，页面把全局 t 交给场景）；
 */
function loadRealFilms(options = {}) {
  const wonderx = readJson('films/wonderx/film.json');
  const wonderxM0 = readJson('films/wonderx-m0/film.json');
  const beiming10s = readJson('films/beiming-10s/film.json');
  const calibRing = readJson('films/calibration-ring/film.json');

  // 真实源码：与渲染链同一份 collectShotSources（镜头 module + 一层 import），时钟域交给源码审计判定
  const realSources = (rel, raw) => { const dir = path.join(ROOT, rel); return collectShotSources({ film: { dir, pageDir: dir, raw } }); };
  // 为 C 组补上依赖声明（随机流 / 音频 / 全局参数 / 叠加层隔离 / 共享资产）；wonderx 的 clock、randomStream、clockOriginFrame 只认 film.json 里写的
  const prepareForC = (raw, mode) => {
    const f = clone(raw);
    f.globalParams = { exposure: 1.0, palette: f.style?.id ?? 'default' };
    f.seed = 2026;
    for (const s of f.shots) {
      if (mode === 'wonderx') {
        // WonderX 已迁到镜头时钟（film.json 声明 clock: local + clockOriginFrame，源码过 proveShotLocalClock）；2D HUD 叠加层隔离
        if (options.wonderxMigrated === false) {
          // 迁移前回放：当时 wonderx 没有声明局部时钟、固定原点与局部随机流
          s.dependencies = {};
          delete s.clockOriginFrame;
        }
        s.dependencies = { ...s.dependencies, audio: true, globalParams: true, overlayIsolated: true, sharedAssets: ['model:compute-core@v1', 'font:wx-display@v1'] };
      } else if (mode === 'wonderx-m0') {
        // WonderX M0 world.update 仅用局部 progress，2D overlay 独立绘制
        s.dependencies = { ...s.dependencies, randomStream: 'local', audio: true, globalParams: true, overlayIsolated: true, sharedAssets: ['plate:paper', 'font:wx-text@v1'] };
      } else if (mode === 'beiming-10s') {
        s.dependencies = { ...s.dependencies, randomStream: 'local', audio: true, globalParams: true, overlayIsolated: true, sharedAssets: f.assets ?? ['model:kun@v1'] };
      } else {
        s.dependencies = { ...s.dependencies, randomStream: 'local', audio: true, globalParams: true, overlayIsolated: true, sharedAssets: ['mesh:calibration-ring@v1'] };
      }
    }
    return f;
  };

  return {
    wonderx: {
      id: 'wonderx',
      category: 'interactive-keynote',
      film: prepareForC(wonderx, 'wonderx'),
      baseCtx: {
        shotSources: realSources('films/wonderx', wonderx),
        assetHashes: { 'model:compute-core@v1': 'h-core-v1', 'font:wx-display@v1': 'h-font-v1' },
        audioDigest: 'audio-wx-v1',
        fontsDigest: 'fonts-wx-v1',
      },
      // 校准单帧渲染耗时（秒/帧，WebGL/WebGPU 1080p 中等复杂度单卡口径）
      gpuSecPerFrame: 0.045,
      overlaySecPerFrame: 0.0004,
      costUsdPerGpuSec: 0.0006,
    },
    'wonderx-m0': {
      id: 'wonderx-m0',
      category: 'product-stage',
      film: prepareForC(wonderxM0, 'wonderx-m0'),
      baseCtx: {
        shotSources: realSources('films/wonderx-m0', wonderxM0),
        assetHashes: { 'plate:paper': 'h-paper-v1', 'font:wx-text@v1': 'h-m0-font-v1' },
        audioDigest: 'audio-m0-v1',
        fontsDigest: 'fonts-m0-v1',
      },
      gpuSecPerFrame: 0.040,
      overlaySecPerFrame: 0.0004,
      costUsdPerGpuSec: 0.0006,
    },
    'beiming-10s': {
      id: 'beiming-10s',
      category: 'short-film',
      film: prepareForC(beiming10s, 'beiming-10s'),
      baseCtx: {
        shotSources: realSources('films/beiming-10s', beiming10s),
        assetHashes: { 'model:kun@v1': 'h-kun-v1', 'character:girl@v1': 'h-girl-v1' },
        audioDigest: 'audio-bm-v1',
        fontsDigest: 'fonts-bm-v1',
      },
      gpuSecPerFrame: 0.065,
      overlaySecPerFrame: 0.0005,
      costUsdPerGpuSec: 0.0006,
    },
    'calibration-ring': {
      id: 'calibration-ring',
      category: 'physical-product',
      film: prepareForC(calibRing, 'calibration-ring'),
      baseCtx: {
        shotSources: realSources('films/calibration-ring', calibRing),
        assetHashes: { 'mesh:calibration-ring@v1': 'h-ring-v1' },
        audioDigest: 'audio-cr-v1',
        fontsDigest: 'fonts-cr-v1',
      },
      gpuSecPerFrame: 0.030,
      overlaySecPerFrame: 0.0003,
      costUsdPerGpuSec: 0.0006,
    },
  };
}

/** 构造 30 个覆盖 4 部真实作品 × 8 类真实改稿场景的确定性改稿事件表。 */
function build30Edits() {
  return [
    // 1. 局部文字/字幕/价格/字体修改（10 个，高频商业改稿）
    { id: 'E01', filmId: 'wonderx', type: 'overlay_text', desc: 'WonderX A01 标题文案微调', apply: (f, c) => { f.shots[0].overlay = { title: '这页 PPT，配不上你的新产品。' }; return [f, c]; } },
    { id: 'E02', filmId: 'wonderx', type: 'overlay_text', desc: 'WonderX A03 爆炸图价格标注更新', apply: (f, c) => { f.shots[2].prices = { sku: '¥19,999' }; return [f, c]; } },
    { id: 'E03', filmId: 'wonderx', type: 'overlay_text', desc: 'WonderX A05 算力指标字幕更新', apply: (f, c) => { f.shots[4].subtitles = ['30,000 节点同帧共振 · 4.8 PFLOPS']; return [f, c]; } },
    { id: 'E04', filmId: 'wonderx', type: 'overlay_text', desc: 'WonderX A09 对比页数据文案微调', apply: (f, c) => { f.shots[8].overlay = { metric: '3.6× 吞吐提升' }; return [f, c]; } },
    { id: 'E05', filmId: 'wonderx-m0', type: 'overlay_text', desc: 'WonderX M0 A01 开场字幕修改', apply: (f, c) => { f.shots[0].subtitles = ['告别 1987 年的静态盒子']; return [f, c]; } },
    { id: 'E06', filmId: 'wonderx-m0', type: 'overlay_text', desc: 'WonderX M0 A04 价格标牌修改', apply: (f, c) => { f.shots[3].prices = { plan: '¥4,999/月' }; return [f, c]; } },
    { id: 'E07', filmId: 'wonderx-m0', type: 'overlay_text', desc: 'WonderX M0 A08 卖点文案修改', apply: (f, c) => { f.shots[7].overlay = { cta: '预约实机演示' }; return [f, c]; } },
    { id: 'E08', filmId: 'wonderx-m0', type: 'overlay_text', desc: 'WonderX M0 A10 终章指标更新', apply: (f, c) => { f.shots[9].overlay = { kpi: '交付质量 98%' }; return [f, c]; } },
    { id: 'E09', filmId: 'beiming-10s', type: 'overlay_text', desc: '北冥 10s 镜头 C 片名副标题修改', apply: (f, c) => { f.shots[2].subtitles = ['北冥 · 2026 概念样片']; return [f, c]; } },
    { id: 'E10', filmId: 'calibration-ring', type: 'overlay_text', desc: '校准环 S1 字体/量测标尺文字更新', apply: (f, c) => { f.shots[0].overlay = { tolerance: '±0.002 mm' }; return [f, { ...c, fontsDigest: 'fonts-cr-v2' }]; } },

    // 2. 单镜头相机调整（4 个）
    { id: 'E11', filmId: 'wonderx', type: 'shot_camera', desc: 'WonderX A02 仰视摇臂机位微调', apply: (f, c) => { f.shots[1].camera = { fov: 38, tilt: 12 }; return [f, c]; } },
    { id: 'E12', filmId: 'wonderx-m0', type: 'shot_camera', desc: 'WonderX M0 A06 推进焦段调整', apply: (f, c) => { f.shots[5].camera = { fov: 35, dolly: 1.2 }; return [f, c]; } },
    { id: 'E13', filmId: 'beiming-10s', type: 'shot_camera', desc: '北冥 10s 镜头 B 特写机位微调', apply: (f, c) => { f.shots[1].camera = { fov: 50 }; return [f, c]; } },
    { id: 'E14', filmId: 'calibration-ring', type: 'shot_camera', desc: '校准环 S1 俯角调整', apply: (f, c) => { f.shots[0].camera = { pitch: -18 }; return [f, c]; } },

    // 3. 单产品材质/外观调整（4 个）
    { id: 'E15', filmId: 'wonderx', type: 'shot_material', desc: 'WonderX A03 阳极氧化钛金属粗糙度调整', apply: (f, c) => { f.shots[2].lookPreset = 'beiming-original@v1/hero'; return [f, c]; } },
    { id: 'E16', filmId: 'wonderx', type: 'shot_material', desc: 'WonderX A04 水晶棱镜折射外观调整', apply: (f, c) => { f.shots[3].note += ' [ior=1.54]'; return [f, c]; } },
    { id: 'E17', filmId: 'wonderx-m0', type: 'shot_material', desc: 'WonderX M0 A03 表面材质高光调整', apply: (f, c) => { f.shots[2].lookPreset = 'beiming-original@v1/hero'; return [f, c]; } },
    { id: 'E18', filmId: 'calibration-ring', type: 'shot_material', desc: '校准环 S1 暖金阳极材质调整', apply: (f, c) => { f.shots[0].note = 'anodized-gold-v2'; return [f, c]; } },

    // 4. 全局曝光/配色调整（3 个）
    { id: 'E19', filmId: 'wonderx', type: 'global_exposure', desc: 'WonderX 全局曝光 +0.25 EV', apply: (f, c) => { f.globalParams.exposure = 1.25; return [f, c]; } },
    { id: 'E20', filmId: 'wonderx-m0', type: 'global_exposure', desc: 'WonderX M0 全局暗场配色调整', apply: (f, c) => { f.globalParams.palette = 'obsidian-warm'; return [f, c]; } },
    { id: 'E21', filmId: 'beiming-10s', type: 'global_exposure', desc: '北冥 10s 全局曝光微调', apply: (f, c) => { f.globalParams.exposure = 0.92; return [f, c]; } },

    // 5. 首镜延长 12 帧 ripple retime（3 个，含 WonderX A05 真雷用例）
    { id: 'E22', filmId: 'wonderx', type: 'ripple_12f', desc: 'WonderX 首镜 A01 ripple +12f（10 镜已迁镜头时钟，下游 9 镜复用）', apply: (f, c) => [retimeShot(f, 'A01', { out: f.shots[0].out + 12 }, { mode: 'ripple' }).film, c] },
    { id: 'E23', filmId: 'wonderx-m0', type: 'ripple_12f', desc: 'WonderX M0 首镜 A01 ripple +12f（update 第 2 位是局部 progress，审计器按 Fail-Closed 当全局时间，全片重渲）', apply: (f, c) => [retimeShot(f, 'A01', { out: f.shots[0].out + 12 }, { mode: 'ripple' }).film, c] },
    { id: 'E24', filmId: 'beiming-10s', type: 'ripple_12f', desc: '北冥 10s 首镜 A ripple +12f（源码只读且读全局时间，全片重渲）', apply: (f, c) => [retimeShot(f, 'A', { out: f.shots[0].out + 12 }, { mode: 'ripple' }).film, c] },

    // 6. 粒子初态 / 前序状态变更（2 个；依赖声明置于 beforeFilm 与 afterFilm 两侧，验证上游改动强制级联失效）
    {
      id: 'E25', filmId: 'wonderx', type: 'prior_state', desc: 'WonderX A04→A05 连续状态传递与粒子初态变更',
      prepareBefore: (f, c) => {
        f.shots[4].dependencies = { ...f.shots[4].dependencies, priorState: ['A04'] };
        return [f, c];
      },
      apply: (f, c) => {
        f.shots[3].note += ' [particle-init-v2]';
        return [f, c];
      },
    },
    {
      id: 'E26', filmId: 'beiming-10s', type: 'prior_state', desc: '北冥 10s 镜头 B→C 连续状态变更（sequential）',
      prepareBefore: (f, c) => {
        f.shots[2].evaluation = 'sequential';
        return [f, c];
      },
      apply: (f, c) => {
        f.shots[1].note = 'girl-wind-state-v2';
        return [f, c];
      },
    },

    // 7. 共享模型 / 共享资产变更（2 个）
    { id: 'E27', filmId: 'wonderx', type: 'shared_asset', desc: 'WonderX 共享核心模型 model:compute-core@v1 更新', apply: (f, c) => [f, { ...c, assetHashes: { ...c.assetHashes, 'model:compute-core@v1': 'h-core-v2' } }] },
    { id: 'E28', filmId: 'beiming-10s', type: 'shared_asset', desc: '北冥 10s 共享鲲模型 model:kun@v1 更新', apply: (f, c) => [f, { ...c, assetHashes: { ...c.assetHashes, 'model:kun@v1': 'h-kun-v2' } }] },

    // 8. 音频节拍 / 包络变更（2 个）
    { id: 'E29', filmId: 'wonderx-m0', type: 'audio_beat', desc: 'WonderX M0 音频包络与节拍轨更新', apply: (f, c) => [f, { ...c, audioDigest: 'audio-m0-v2' }] },
    { id: 'E30', filmId: 'calibration-ring', type: 'audio_beat', desc: '校准环音频节拍 cue 包络更新', apply: (f, c) => [f, { ...c, audioDigest: 'audio-cr-v2' }] },
  ];
}

function measure(films, edits, planner) {
  const editResults = [];

  let totalHardConstraintDiffs = 0;
  let totalBitExactChecks = 0;
  let totalBitExactMatches = 0;
  let groupCSilentDirtyHits = 0;
  let legacyUnsafeSilentDirtyHits = 0;
  const localTextReviewMsAll = [];

  for (const ed of edits) {
    const entry = films[ed.filmId];
    let beforeFilm = clone(entry.film);
    let beforeCtx = clone(entry.baseCtx);
    if (typeof ed.prepareBefore === 'function') {
      [beforeFilm, beforeCtx] = ed.prepareBefore(beforeFilm, beforeCtx);
    }
    const [afterFilm, afterCtx] = ed.apply(clone(beforeFilm), clone(beforeCtx));

    const totalFrames = afterFilm.shots.reduce((a, s) => a + (s.out - s.in), 0);

    // 预计算基线缓存（用于逐位一致对比）
    const cachedBaseFrames = new Map();
    for (const s of beforeFilm.shots) {
      const midLocal = Math.floor((s.out - s.in) / 2);
      cachedBaseFrames.set(s.id, renderDeterministicBaseFrame(beforeFilm, s, midLocal, beforeCtx));
    }

    // 5 轮配对测量：测量真实依赖分析开销 + 叠加层重合成真实墙钟延迟
    const analysisMsRounds = [];
    const overlayFirstReviewMsRounds = [];
    let finalPlan = null;

    for (let r = 0; r < ROUNDS; r++) {
      const t0 = performance.now();
      const plan = planner(beforeFilm, afterFilm, beforeCtx, afterCtx, ed);
      const t1 = performance.now();
      analysisMsRounds.push(t1 - t0);
      finalPlan = plan;

      if (ed.type === 'overlay_text') {
        // 真实测量局部文字改稿的首次可审延迟（依赖分析 + 64×36 合成缓冲叠加层像素重合成首帧并校验）
        const targetId = plan.overlayOnlyShots[0] ?? afterFilm.shots[0].id;
        const targetShot = afterFilm.shots.find(s => s.id === targetId);
        const tRev0 = performance.now();
        const baseBuf = cachedBaseFrames.get(targetId);
        const comp = compositeOverlay(baseBuf, afterFilm, targetShot, afterCtx);
        sha256(comp);
        const tRev1 = performance.now();
        const totalRevMs = (t1 - t0) + (tRev1 - tRev0);
        overlayFirstReviewMsRounds.push(totalRevMs);
        localTextReviewMsAll.push(totalRevMs);
      }
    }

    // 逐位一致验证（Group C vs Group A 独立全量冷重建）+ 统计 B_unsafe 静默脏缓存命中
    let editDirtyHitsC = 0;
    let editDirtyHitsLegacyUnsafe = 0;
    for (const d of finalPlan.details) {
      const sAfter = afterFilm.shots.find(x => x.id === d.id);
      const midLocal = Math.floor((sAfter.out - sAfter.in) / 2);
      const fullBase = renderDeterministicBaseFrame(afterFilm, sAfter, midLocal, afterCtx);
      const fullFinalHash = sha256(compositeOverlay(fullBase, afterFilm, sAfter, afterCtx));

      let cFinalHash;
      if (d.action === 'reuse') {
        cFinalHash = sha256(compositeOverlay(cachedBaseFrames.get(d.id), beforeFilm, beforeFilm.shots.find(x => x.id === d.id), beforeCtx));
      } else if (d.action === 'overlay-only') {
        cFinalHash = sha256(compositeOverlay(cachedBaseFrames.get(d.id), afterFilm, sAfter, afterCtx));
      } else {
        cFinalHash = fullFinalHash;
      }

      totalBitExactChecks++;
      if (cFinalHash === fullFinalHash) {
        totalBitExactMatches++;
      } else {
        editDirtyHitsC++;
        groupCSilentDirtyHits++;
        totalHardConstraintDiffs++;
      }

      // 对比修复前旧 shotSignature（B_unsafe）是否产生静默脏缓存命中
      const sBefore = beforeFilm.shots.find(x => x.id === d.id);
      if (sBefore && legacyUnsafeShotSignature(beforeFilm, d.id) === legacyUnsafeShotSignature(afterFilm, d.id)) {
        const legacyReusedHash = sha256(compositeOverlay(cachedBaseFrames.get(d.id), beforeFilm, sBefore, beforeCtx));
        if (legacyReusedHash !== fullFinalHash) {
          editDirtyHitsLegacyUnsafe++;
          legacyUnsafeSilentDirtyHits++;
        }
      }
    }

    // 计算 A / B / C 三组计算量（GPU 秒与交付成本，校准口径透明公开）
    const coldStartupGpuSec = 2.0; // 冷启动（进程/场景/Shader 初始化）
    const warmOverheadGpuSec = 0.25;
    const analysisMedMs = median(analysisMsRounds);
    const cacheMaintSec = analysisMedMs / 1000;

    // A 组：完整冷重建（全片帧重渲 + 叠加 + 冷启动）
    const gpuSecA = coldStartupGpuSec + totalFrames * (entry.gpuSecPerFrame + entry.overlaySecPerFrame);
    // B 组：既有整片粗粒度缓存（pageTrees 含 film.json 整目录树哈希，任意改稿命中率为 0%，仅省去冷镜像初始化，仍全片重渲）
    const gpuSecB = warmOverheadGpuSec + totalFrames * (entry.gpuSecPerFrame + entry.overlaySecPerFrame);
    // C 组：显式依赖 + 局部时钟 + 分层缓存（保守失效）
    const fullFramesC = finalPlan.details.filter(d => d.action === 'full-rebuild').reduce((a, d) => a + d.frames, 0);
    const overlayFramesC = finalPlan.details.filter(d => d.action === 'overlay-only').reduce((a, d) => a + d.frames, 0);
    const reusedFramesC = finalPlan.details.filter(d => d.action === 'reuse').reduce((a, d) => a + d.frames, 0);
    const gpuSecC = warmOverheadGpuSec + cacheMaintSec
      + fullFramesC * (entry.gpuSecPerFrame + entry.overlaySecPerFrame)
      + overlayFramesC * entry.overlaySecPerFrame;

    const costA = gpuSecA * entry.costUsdPerGpuSec;
    const costB = gpuSecB * entry.costUsdPerGpuSec;
    const costC = gpuSecC * entry.costUsdPerGpuSec;

    editResults.push({
      id: ed.id,
      filmId: ed.filmId,
      filmCategory: entry.category,
      type: ed.type,
      desc: ed.desc,
      totalFrames,
      frames: { full: fullFramesC, overlayOnly: overlayFramesC, reused: reusedFramesC },
      shots: {
        total: finalPlan.details.length,
        fullRebuild: finalPlan.fullRebuildShots.length,
        overlayOnly: finalPlan.overlayOnlyShots.length,
        reused: finalPlan.reusedShots.length,
      },
      correctness: {
        groupCSilentDirtyHits: editDirtyHitsC,
        legacyUnsafeSilentDirtyHits: editDirtyHitsLegacyUnsafe,
        bitExact: editDirtyHitsC === 0,
      },
      timing: {
        analysisMs: { median: +analysisMedMs.toFixed(4), p95: +percentile(analysisMsRounds, 95).toFixed(4), ci95: ci95(analysisMsRounds) },
        overlayFirstReviewMs: overlayFirstReviewMsRounds.length
          ? { median: +median(overlayFirstReviewMsRounds).toFixed(4), p95: +percentile(overlayFirstReviewMsRounds, 95).toFixed(4), ci95: ci95(overlayFirstReviewMsRounds) }
          : null,
      },
      gpuSec: { A: +gpuSecA.toFixed(4), B: +gpuSecB.toFixed(4), C: +gpuSecC.toFixed(4) },
      costUsd: { A: +costA.toFixed(6), B: +costB.toFixed(6), C: +costC.toFixed(6) },
      speedup: {
        C_vs_A: +(gpuSecA / gpuSecC).toFixed(3),
        C_vs_B: +(gpuSecB / gpuSecC).toFixed(3),
      },
    });
  }
  return { editResults, counts: { totalHardConstraintDiffs, totalBitExactChecks, totalBitExactMatches, groupCSilentDirtyHits, legacyUnsafeSilentDirtyHits, localTextReviewMsAll } };
}

const headline = ({ editResults, counts }) => {
  const sum = xs => xs.reduce((a, x) => a + x.gpuSec.A, 0) / (xs.reduce((a, x) => a + x.gpuSec.C, 0) || 1);
  const perFilm = [...new Set(editResults.map(e => e.filmId))].map(fid => sum(editResults.filter(e => e.filmId === fid)));
  return { equalFilm_C_vs_A: +(perFilm.reduce((a, b) => a + b, 0) / (perFilm.length || 1)).toFixed(3), gpuWeighted_C_vs_A: +sum(editResults).toFixed(3), dirtyCacheHits: counts.groupCSilentDirtyHits, bitExact: `${counts.totalBitExactMatches}/${counts.totalBitExactChecks}` };
};
const shotCounts = x => `整镜重渲 ${x.fullRebuild} / 仅叠加 ${x.overlayOnly} / 复用 ${x.reused}`;
const ROW_LABEL = { pr424InjectedDeclarations: '① PR #424 历史注入口径', preMigrationRealAudit: '② 真实审计口径 · 迁移前', postMigrationRealAudit: '③ 真实审计口径 · 本 PR 迁移后' };
const PR424_INJECTED = { gitHead: 'e6258a48b44fed5438dc699a8199e99b01c6cabe', equalFilm_C_vs_A: 2.702, gpuWeighted_C_vs_A: 3.394, dirtyCacheHits: 0, bitExact: '240/240' };

export function evaluateBenchmarkVerdict({ gates, stopLossReasons, migrationBitExact, migrationFrames }) {
  const corePassAll = gates.hardConstraintDiffsZero && gates.bitExactLossless && gates.zeroSilentDirtyHitsC && migrationBitExact === migrationFrames
    && gates.localTextP95_le_2s && gates.speedupVsA_ge_10x_eventMean && gates.speedupVsA_ge_10x_gpuWeighted && gates.speedupVsB_ge_3x_eventMean && gates.speedupVsB_ge_3x_gpuWeighted;
  const stopLossTriggered = stopLossReasons.length > 0;
  let overallVerdict = 'PASS';
  if (stopLossTriggered) {
    overallVerdict = 'STOP_LOSS_TRIGGERED';
  } else if (!corePassAll) {
    overallVerdict = 'PARTIAL_PASS_NEEDS_LOCAL_CLOCK_MIGRATION';
  }
  const ok = !stopLossTriggered;
  const exitCode = ok ? 0 : 4;
  return { corePassAll, stopLossTriggered, overallVerdict, ok, exitCode };
}

export function runBenchmark(options = {}) {
  const outDir = options.outDir ? path.resolve(options.outDir) : HERE;
  const silent = options.silent === true;
  const planner = typeof options.planner === 'function' ? options.planner : planIncrementalInvalidation;
  const edits = Array.isArray(options.edits) ? options.edits : build30Edits();
  const provenance = readGitProvenance();
  const post = measure(loadRealFilms(), edits, planner);
  const pre = measure(loadRealFilms({ wonderxMigrated: false }), edits, planner);
  const { editResults, counts: { totalHardConstraintDiffs, totalBitExactChecks, totalBitExactMatches, groupCSilentDirtyHits, legacyUnsafeSilentDirtyHits, localTextReviewMsAll } } = post;
  const wxPost = loadRealFilms().wonderx, wxPre = loadRealFilms({ wonderxMigrated: false }).wonderx;
  // 迁移零视觉：wonderx 每镜中间帧在镜头时钟下与迁移前的全局时钟逐位相同，不同就触发止损
  const migrationFrames = wxPost.film.shots.length, migrationBitExact = wxPost.film.shots.filter(s => { const mid = Math.floor((s.out - s.in) / 2); return sha256(renderDeterministicBaseFrame(wxPost.film, s, mid, wxPost.baseCtx)) === sha256(renderDeterministicBaseFrame(wxPre.film, wxPre.film.shots.find(x => x.id === s.id), mid, wxPre.baseCtx)); }).length;
  // 迁移前后两种口径都不许出现静默脏缓存命中
  const allDirtyHits = groupCSilentDirtyHits + pre.counts.groupCSilentDirtyHits;

  // 四权重汇总（强制报告样本分母；空样本 fail-closed）
  const activeFilmIds = [...new Set(editResults.map(e => e.filmId))];
  const emptySample = edits.length === 0 || activeFilmIds.length === 0 || totalBitExactChecks === 0;

  const perFilmRatiosA = activeFilmIds.map(fid => {
    const items = editResults.filter(e => e.filmId === fid);
    const sumC = items.reduce((a, x) => a + x.gpuSec.C, 0);
    return {
      filmId: fid,
      nEdits: items.length,
      ratioA: sumC > 0 ? items.reduce((a, x) => a + x.gpuSec.A, 0) / sumC : 0,
      ratioB: sumC > 0 ? items.reduce((a, x) => a + x.gpuSec.B, 0) / sumC : 0,
    };
  });

  const w1_vs_A = activeFilmIds.length ? perFilmRatiosA.reduce((a, x) => a + x.ratioA, 0) / activeFilmIds.length : 0;
  const w1_vs_B = activeFilmIds.length ? perFilmRatiosA.reduce((a, x) => a + x.ratioB, 0) / activeFilmIds.length : 0;

  const w2_mean_vs_A = editResults.length ? editResults.reduce((a, x) => a + x.speedup.C_vs_A, 0) / editResults.length : 0;
  const w2_mean_vs_B = editResults.length ? editResults.reduce((a, x) => a + x.speedup.C_vs_B, 0) / editResults.length : 0;
  const w2_median_vs_A = median(editResults.map(x => x.speedup.C_vs_A));
  const w2_median_vs_B = median(editResults.map(x => x.speedup.C_vs_B));

  const sumGpuA = editResults.reduce((a, x) => a + x.gpuSec.A, 0);
  const sumGpuB = editResults.reduce((a, x) => a + x.gpuSec.B, 0);
  const sumGpuC = editResults.reduce((a, x) => a + x.gpuSec.C, 0);
  const w3_vs_A = sumGpuC > 0 ? sumGpuA / sumGpuC : 0;
  const w3_vs_B = sumGpuC > 0 ? sumGpuB / sumGpuC : 0;

  const sumCostA = editResults.reduce((a, x) => a + x.costUsd.A, 0);
  const sumCostB = editResults.reduce((a, x) => a + x.costUsd.B, 0);
  const sumCostC = editResults.reduce((a, x) => a + x.costUsd.C, 0);
  const w4_vs_A = sumCostC > 0 ? sumCostA / sumCostC : 0;
  const w4_vs_B = sumCostC > 0 ? sumCostB / sumCostC : 0;

  const totalCacheMaintSec = editResults.reduce((a, x) => a + x.timing.analysisMs.median / 1000, 0);
  const savedGpuSecVsA = Math.max(0.0001, sumGpuA - sumGpuC);
  const maintOverheadRatio = emptySample ? 1 : totalCacheMaintSec / savedGpuSecVsA;
  const localTextP95Ms = percentile(localTextReviewMsAll, 95);

  const gates = {
    nonEmptySample: !emptySample,
    hardConstraintDiffsZero: !emptySample && totalHardConstraintDiffs === 0,
    bitExactLossless: !emptySample && totalBitExactMatches === totalBitExactChecks,
    zeroSilentDirtyHitsC: !emptySample && allDirtyHits === 0,
    speedupVsA_ge_10x_eventMean: !emptySample && w2_mean_vs_A >= 10,
    speedupVsA_ge_10x_gpuWeighted: !emptySample && w3_vs_A >= 10,
    speedupVsB_ge_3x_eventMean: !emptySample && w2_mean_vs_B >= 3,
    speedupVsB_ge_3x_gpuWeighted: !emptySample && w3_vs_B >= 3,
    localTextP95_le_2s: !emptySample && localTextP95Ms <= 2000,
    stopLoss_emptySample: emptySample,
    stopLoss_anyDirtyHit: allDirtyHits > 0,
    stopLoss_vsB_lt_1_5x_gpuWeighted: !emptySample && w3_vs_B < 1.5,
    stopLoss_maintOverhead_gt_30pct: !emptySample && maintOverheadRatio > 0.30,
  };

  const stopLossReasons = [];
  if (gates.stopLoss_emptySample) stopLossReasons.push(`样本为空（edits=${edits.length}, checks=${totalBitExactChecks}）`);
  if (gates.stopLoss_anyDirtyHit) stopLossReasons.push(`存在静默脏缓存错误复用（迁移前后两种口径合计 ${allDirtyHits} 次）`);
  if (migrationBitExact !== migrationFrames) stopLossReasons.push(`wonderx 镜头时钟迁移改了画面（逐位一致 ${migrationBitExact}/${migrationFrames}）`);
  if (gates.stopLoss_vsB_lt_1_5x_gpuWeighted) stopLossReasons.push(`GPU 秒加权相对 B = ${w3_vs_B.toFixed(3)}× < 1.5×`);
  if (gates.stopLoss_maintOverhead_gt_30pct) stopLossReasons.push(`缓存维护开销占节省计算 ${(maintOverheadRatio * 100).toFixed(2)}% > 30%`);

  const { corePassAll, stopLossTriggered, overallVerdict, ok, exitCode } = evaluateBenchmarkVerdict({
    gates,
    stopLossReasons,
    migrationBitExact,
    migrationFrames,
  });

  const summary = {
    ok,
    experiment: 'E1-incremental-compilation-and-four-weight-benchmark',
    generatedAt: new Date().toISOString(),
    gitHead: provenance.gitHead,
    gitDirty: provenance.gitDirty,
    host: { platform: process.platform, arch: process.arch, node: process.version, cpu: os.cpus()[0]?.model ?? 'unknown', cpuCores: os.cpus().length },
    methodology: {
      roundsPerEdit: ROUNDS,
      filmsCount: activeFilmIds.length,
      editsCount: edits.length,
      localTextBufferSpec: '64x36 RGBA 合成帧缓冲基准（CPU 叠加层像素重合成 + SHA-256 校验，不含 1080p 真实浏览器光栅与编码）',
      ci95Note: '两尾 95% 置信区间（t=2.776, df=4），时间下界按非负物理域截断于 0 ms。',
      measurementNote: '依赖分析、保守失效计划、局部文字叠加层首次可审延迟（64×36 RGBA 合成帧缓冲基准）与无损帧 SHA-256 逐位一致为本机 CPU 真实实测；GPU 秒与交付成本基于各片真实帧数与显式校准单帧算力系数计算（明示口径，不冒充 5090 真机渲染计时）。',
    },
    correctness: {
      totalBitExactChecks,
      totalBitExactMatches,
      totalHardConstraintDiffs,
      groupCSilentDirtyHits,
      legacyUnsafeSilentDirtyHits,
      localTextOverlayP95Ms: +localTextP95Ms.toFixed(4),
      localTextSamples: localTextReviewMsAll.length,
      cacheMaintenanceOverheadPctOfSavedCompute: +(maintOverheadRatio * 100).toFixed(6),
    },
    fourWeights: {
      perFilmEqual: { denominator: `${activeFilmIds.length} films`, C_vs_A: +w1_vs_A.toFixed(3), C_vs_B: +w1_vs_B.toFixed(3), breakdown: perFilmRatiosA.map(x => ({ ...x, ratioA: +x.ratioA.toFixed(3), ratioB: +x.ratioB.toFixed(3) })) },
      perEditEvent: { denominator: `${edits.length} edits`, mean_C_vs_A: +w2_mean_vs_A.toFixed(3), mean_C_vs_B: +w2_mean_vs_B.toFixed(3), median_C_vs_A: +w2_median_vs_A.toFixed(3), median_C_vs_B: +w2_median_vs_B.toFixed(3) },
      perGpuSecond: { denominator: `${sumGpuA.toFixed(2)}s baseline GPU-sec`, sumGpuA: +sumGpuA.toFixed(2), sumGpuB: +sumGpuB.toFixed(2), sumGpuC: +sumGpuC.toFixed(2), C_vs_A: +w3_vs_A.toFixed(3), C_vs_B: +w3_vs_B.toFixed(3) },
      perDeliveryCost: { denominator: `$${sumCostA.toFixed(4)} baseline USD`, sumCostA: +sumCostA.toFixed(4), sumCostB: +sumCostB.toFixed(4), sumCostC: +sumCostC.toFixed(4), C_vs_A: +w4_vs_A.toFixed(3), C_vs_B: +w4_vs_B.toFixed(3) },
    },
    clockAudit: {
      wonderxClockMigrationBitExact: `${migrationBitExact}/${migrationFrames}`,
      baselines: { pr424InjectedDeclarations: PR424_INJECTED, preMigrationRealAudit: headline(pre), postMigrationRealAudit: headline(post) },
      migrationEffects: edits.map((ed, i) => ({ id: ed.id, filmId: ed.filmId, type: ed.type, desc: ed.desc, pre: pre.editResults[i].shots, post: post.editResults[i].shots }))
        .filter(x => x.pre.fullRebuild !== x.post.fullRebuild),
    },
    gates,
    stopLossTriggered,
    stopLossReasons,
    overallVerdict,
    edits: editResults,
  };

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

  const stopLossLine = stopLossTriggered
    ? `- **止损线核查**：**已触发止损线（FAILED, exitCode=${exitCode}）** — ${stopLossReasons.join('；')}。`
    : `- **止损线核查**：未触发任何止损线（0 次错误复用；GPU 秒加权相对 B = ${w3_vs_B.toFixed(3)}× ≥ 1.5×；缓存维护开销 = ${summary.correctness.cacheMaintenanceOverheadPctOfSavedCompute}% ≪ 30%）。`;
  const passSummaryLine = corePassAll
    ? `  - 硬约束差异 = ${totalHardConstraintDiffs}、无损帧逐位一致 = ${totalBitExactMatches}/${totalBitExactChecks}、局部文字 P95（64×36 合成缓冲基准）= ${localTextP95Ms.toFixed(3)} ms ≤ 2s、事件均值加速 C vs A = ${w2_mean_vs_A.toFixed(2)}× (≥10×) & C vs B = ${w2_mean_vs_B.toFixed(2)}× (≥3×)：**全部达标**。`
    : `  - 核心通过线存在未达标项：硬约束差异 = ${totalHardConstraintDiffs}、无损帧逐位一致 = ${totalBitExactMatches}/${totalBitExactChecks}、局部文字 P95（64×36 合成缓冲基准）= ${localTextP95Ms.toFixed(3)} ms、事件均值 C vs A = ${w2_mean_vs_A.toFixed(2)}×、C vs B = ${w2_mean_vs_B.toFixed(2)}×。`;
  const ceilingLine = stopLossTriggered
    ? `  - **结论**：因触发止损线（\`${overallVerdict}\`），本次基准不放行（\`ok=false\`，\`exitCode=${exitCode}\`）。`
    : `  - **诚实暴露天花板**：按 GPU 秒 / 交付成本加权（口径 ③④），C vs B = **${w3_vs_B.toFixed(3)}×**（${gates.speedupVsB_ge_3x_gpuWeighted ? '已达 ≥3× 通过线' : '低于 3× 通过线'}），C vs A = **${w3_vs_A.toFixed(3)}×**（${gates.speedupVsA_ge_10x_gpuWeighted ? '已达 ≥10× 通过线' : '尚未达到 10×，位于通过线与止损线之间'}）。还没迁到镜头时钟的镜头，ripple 后仍全片重渲：wonderx-m0 的 update 第 2 位是局部 progress，审计器按 Fail-Closed 当作全局时间；beiming-10s 的源码在只读目录 films/beiming-10s/src/ 且确实读全局时间；calibration-ring 没有镜头 module。全局曝光（E19–E21）、共享资产（E27–E28）、音频包络（E29–E30）是真实的全局依赖，如实按全量重渲计。`;

  const md = [
    '# E1 预注册最小科学实验报告：增量编译正确性与四权重改稿收益基准',
    '',
    `- **执行时间**：${summary.generatedAt}`,
    `- **源码基准 SHA**：\`${summary.gitHead}\`（\`gitDirty=${summary.gitDirty}\`）`,
    `- **执行环境**：${summary.host.platform}/${summary.host.arch} · Node ${summary.host.node} · ${summary.host.cpu} (${summary.host.cpuCores} cores)`,
    `- **样本规模**：${activeFilmIds.length} 类真实作品 × ${edits.length} 个真实改稿事件 × ${ROUNDS} 轮配对测量`,
    `- **口径说明**：${summary.methodology.measurementNote}`,
    `- **局部文字测量口径**：${summary.methodology.localTextBufferSpec}；${summary.methodology.ci95Note}`,
    '',
    '## 一、正确性与防静默脏缓存核心结论',
    '',
    '| 指标 | B_unsafe（修前旧 shotSignature） | C 组（本 PR Fail-Closed 增量编译） | 门禁要求 | 判定 |',
    '|---|---:|---:|---|---|',
    `| 静默脏缓存错误复用次数 | **${legacyUnsafeSilentDirtyHits}** | **${groupCSilentDirtyHits}** | 0 次 | ${gates.zeroSilentDirtyHitsC ? 'PASS' : 'FAIL'} |`,
    `| 硬约束差异数 | - | **${totalHardConstraintDiffs}** | 0 | ${gates.hardConstraintDiffsZero ? 'PASS' : 'FAIL'} |`,
    `| 无损帧 SHA-256 逐位一致 | - | **${totalBitExactMatches}/${totalBitExactChecks}** | 100% | ${gates.bitExactLossless ? 'PASS' : 'FAIL'} |`,
    `| 局部文字修改 P95 首次可审时间（64×36 合成缓冲，n=${localTextReviewMsAll.length}） | - | **${localTextP95Ms.toFixed(3)} ms** | ≤ 2000 ms | ${gates.localTextP95_le_2s ? 'PASS' : 'FAIL'} |`,
    `| 缓存维护开销占节省计算比例 | - | **${summary.correctness.cacheMaintenanceOverheadPctOfSavedCompute}%** | ≤ 30% | ${!gates.stopLoss_maintOverhead_gt_30pct && !emptySample ? 'PASS' : 'STOP_LOSS'} |`,
    '',
    '## 二、四权重改稿收益汇总表（含样本分母）',
    '',
    '| 权重口径 | 样本分母 | C vs A（完整冷重建） | C vs B（既有粗粒度缓存） | 备注 |',
    '|---|---|---:|---:|---|',
    `| ① 按作品等权 | ${summary.fourWeights.perFilmEqual.denominator} | **${summary.fourWeights.perFilmEqual.C_vs_A}×** | **${summary.fourWeights.perFilmEqual.C_vs_B}×** | 各作品等权平均 |`,
    `| ② 按真实改稿事件加权（均值 / 中位数） | ${summary.fourWeights.perEditEvent.denominator} | **${summary.fourWeights.perEditEvent.mean_C_vs_A}×** / ${summary.fourWeights.perEditEvent.median_C_vs_A}× | **${summary.fourWeights.perEditEvent.mean_C_vs_B}×** / ${summary.fourWeights.perEditEvent.median_C_vs_B}× | 真实改稿事件等权 |`,
    `| ③ 按 GPU 秒加权（总基线/总增量） | ${summary.fourWeights.perGpuSecond.denominator} | **${summary.fourWeights.perGpuSecond.C_vs_A}×** | **${summary.fourWeights.perGpuSecond.C_vs_B}×** | 含全局曝光/共享资产/未迁移作品（wonderx-m0、beiming-10s、calibration-ring）保守重渲 |`,
    `| ④ 按交付成本加权 | ${summary.fourWeights.perDeliveryCost.denominator} | **${summary.fourWeights.perDeliveryCost.C_vs_A}×** | **${summary.fourWeights.perDeliveryCost.C_vs_B}×** | 与 GPU 秒口径一致 |`,
    '',
    '### 分作品明细',
    '',
    '| 作品 | 改稿数 | C vs A | C vs B |',
    '|---|---:|---:|---:|',
    ...summary.fourWeights.perFilmEqual.breakdown.map(b => `| \`${b.filmId}\` | ${b.nEdits} | ${b.ratioA}× | ${b.ratioB}× |`),
    '',
    '## 三、通过线与止损线如实判定',
    '',
    `- **综合判定**：\`${overallVerdict}\`（\`ok=${ok}\`）`,
    stopLossLine,
    '- **通过线核查**：',
    passSummaryLine,
    ceilingLine,
    '',
    '## 四、时钟口径修正与迁移效果（三口径并列）',
    '',
    '- 时钟域取自真实源码审计（collectShotSources 读镜头 module 与一层 import → resolveShotDependencies），基准不再自行写入 clock 声明。① 是 PR #424 落盘的历史数字：clock 声明由基准注入、不审计源码，合成器像素由同一个开关决定；②③ 是本次同机实跑，只差 wonderx 的时钟与随机流声明。',
    '',
    '| 口径 | 作品等权 C vs A | GPU 秒加权 C vs A | 脏缓存命中 | 逐位一致 |',
    '|---|---:|---:|---:|---:|',
    ...Object.entries(summary.clockAudit.baselines).map(([k, v]) => `| ${ROW_LABEL[k]} | ${v.equalFilm_C_vs_A}× | ${v.gpuWeighted_C_vs_A}× | ${v.dirtyCacheHits} | ${v.bitExact} |`),
    '',
    `- wonderx 迁移零视觉：${migrationFrames} 镜中间帧在镜头时钟下与迁移前的全局时钟逐位一致 ${summary.clockAudit.wonderxClockMigrationBitExact}；动作发生变化的改稿 ${summary.clockAudit.migrationEffects.length} 条。`,
    ...(summary.clockAudit.migrationEffects.length
      ? ['| 改稿 | 类型 | 迁移前 | 迁移后 |', '|---|---|---|---|', ...summary.clockAudit.migrationEffects.map(x => `| ${x.id} ${x.desc} | ${x.type} | ${shotCounts(x.pre)} | ${shotCounts(x.post)} |`)]
      : []),
    '',
  ].join('\n');

  fs.writeFileSync(path.join(outDir, 'REPORT.md'), md, 'utf8');
  if (!silent) {
    console.log(JSON.stringify({
      ok,
      exitCode,
      gitHead: summary.gitHead,
      gitDirty: summary.gitDirty,
      overallVerdict,
      stopLossTriggered,
      stopLossReasons,
      correctness: summary.correctness,
      clockAudit: summary.clockAudit,
      fourWeights: summary.fourWeights,
      gates,
    }, null, 2));
  }
  return { ok, exitCode, summary, reportMd: md };
}

export { build30Edits, loadRealFilms, renderDeterministicBaseFrame };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDirIdx = process.argv.indexOf('--out-dir');
  const outDir = outDirIdx >= 0 && process.argv[outDirIdx + 1] ? process.argv[outDirIdx + 1] : HERE;
  const res = runBenchmark({ outDir });
  if (!res.ok) process.exitCode = res.exitCode;
}
