// 北冥工具 · 本机逐视角绘制模型贴图：规划视角 → 逐视角出图并落盘 → 投射到图集 → 放行判定 → 整合接缝
// → 写 atlas.png、provenance.json 与投射质检记录 projection.json（beiming qa projection --projection <文件> 读它）。
// 中途断了用同一条命令重跑，画好的视角不重画；已完整做完的再跑什么都不做、不起浏览器、不联系出图服务。
// 浏览器只做两件事（读模型、画画面几何），只放行发给本进程静态服务的请求；出图请求、读写文件、规划、投射、整合都在 Node 里。
// 放行判定默认保护主视角（protectHero: true）且 maxRounds=0 时只降权不重画（单趟，100% 兼容旧调用）；
// 开启 maxRounds（1–3，推荐 2）时进入受控精化闭环：按确定性种子有界重画，每轮以确定性硬门禁指标
// 更新带外 bestVerifiedArtifact 水位线，Δ<=0 立即早停、退步自动回滚，advisory 永不推翻失败的硬门禁，
// 轮次轨迹带 ir_or_param_error / render_drift 故障归因路由，持久化进度支持断续跑，结论写进记录交给机器 QA 和人。
//
//   runPaint({ mesh, renderScreen, provider, session, workflow, produceId, signal, onEvent, memoryLimit, maxCalls, maxRetries, advisory })
//     → { session, views, painted, reused, calls, retries, coverage, outputs, aigc, projection, refinement }：不碰浏览器的那部分流程
//     calls 是这次向出图后端发出的请求数（失败的也算）；到了 maxCalls 还有视角没画 → contract.paint-max-calls
//   estimatePaintMemory({ views, atlasSize, viewPixels }) → 投射与整合阶段的内存估计（字节）
//   command：defineCommand 的结果（node tools/paint/cli.mjs --help 看选项）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { makeMesh, meshBounds } from '../../engine/form/bvh.js';
import { critiqueProjection, projectionRecord } from '../../engine/look/proj-critic.js';
import { gateProjection } from '../../engine/look/proj-gate.js';
import { crossViewAgreement } from '../../engine/look/proj-validate.js';
import { parseGlb } from '../../engine/native/bridge/quantize.mjs';
import { buildAtlasGuide, projectView, viewCamera } from '../../engine/paint/atlas-project.js';
import { consolidateAtlasViews, consolidationWriteback } from '../../engine/paint/consolidate.js';
import { refineAtlas } from '../../engine/paint/uv-refine.js';
import { planObjectViews } from '../../engine/stage/view-plan.js';
import { CliError, defineCommand, isMain, repoRel, runCli, sha256 } from '../../core/foundation/cli.mjs';
import { encodePng } from '../../core/foundation/png.mjs';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { atomicWrite } from '../../engine/production/io.js';
import { buildProvenance, checkProvenance } from './lib/provenance.mjs';
import { BACKENDS, createProvider, DEFAULT_LOCAL_URL, resolveLocalUrl } from './lib/provider.mjs';
import {
  countCall, finishSession, intactViews, openSession, pendingViews, readView, recordView, RUN_FILE, sessionDone, sessionKey, setPlan, viewOrder,
  writeOutput,
} from './lib/session.mjs';
import {
  resolveAdvisory, routeFault, REPAIR_ROUTE, validateMaxRounds, Waterline,
} from './lib/refinement.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const KINDS = { 'atlas.png': 'texture', 'provenance.json': 'provenance', 'projection.json': 'qa' };
const READY_POLLS = 2400, READY_POLL_MS = 25;   // 页面就绪最多等约 60 秒（数轮询次数，不读时钟）
const MEMORY_SHARE = 0.7;                        // 投射阶段最多用到本机内存的这个比例，估计超过就不开画

// 投射与整合阶段要同时留在内存里的量：每个视角一份图集大小的观测、一份画面大小的复核帧，再加整合用的图集大小工作数组。
// 系数是照实测峰值定的上界（字节；实测表和「盖得住、又不超过两倍」的核对在 tests/paint/pipeline.test.mjs），不是精确值。
const MEMORY = Object.freeze({ base: 300e6, atlasPixel: 400, viewAtlasPixel: 45, screenPixel: 100 });

export function estimatePaintMemory({ views, atlasSize, viewPixels }) {
  const a = atlasSize * atlasSize;
  return MEMORY.base + MEMORY.atlasPixel * a + MEMORY.viewAtlasPixel * views * a + MEMORY.screenPixel * viewPixels;
}

const gib = bytes => (bytes / 2 ** 30).toFixed(1);

// —— refinement-best 快照的 path confinement 与结构校验：与 lib/session.mjs 同一口径 ——
// 相对路径逐段 lstat 拒 symlink（读写都不会被引到 session.dir 外），realpath 前缀包含兜底防跨平台路径前缀绕过。
const bestRelative = rel => typeof rel === 'string' && rel.length > 0 && !path.win32.parse(rel).root && !rel.includes('\\') &&
  ![...rel].some(ch => ch.charCodeAt(0) < 32) && rel.split('/').every(part => part && part !== '.' && part !== '..');
const FORBIDDEN_VIEW_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isSafeViewKey = key => typeof key === 'string' && key.length > 0 && !FORBIDDEN_VIEW_KEYS.has(key) &&
  !key.includes('/') && !key.includes('\\') && ![...key].some(ch => ch.charCodeAt(0) < 32) &&
  /^(0|[1-9]\d*)$/.test(key);

function bestInside(root, rel) {
  if (!bestRelative(rel)) {
    throw new CliError('contract.paint-session', `refinement-best 快照路径不合法：${JSON.stringify(rel)}`, { hint: '快照内只允许 session.dir 内的相对路径' });
  }
  const seen = [];
  for (const part of rel.split('/')) {
    seen.push(part);
    let stat;
    try { stat = fs.lstatSync(path.join(root, ...seen)); } catch { break; }
    if (stat.isSymbolicLink()) {
      throw new CliError('contract.paint-session', `refinement-best 快照路径 ${seen.join('/')} 是符号链接，不能跟着它读写目录外的文件`, {
        hint: '把它换成普通目录或文件',
      });
    }
  }
  const full = path.join(root, rel);
  // 已存在段都不是 symlink 后再用 realpath 前缀包含兜一道：防挂载/大小写等绕前缀。
  for (const probe of [full, path.dirname(full)]) {
    let real;
    try { real = fs.realpathSync(probe); } catch { continue; }
    const relToRoot = path.relative(fs.realpathSync(root), real);
    if (relToRoot !== '' && (relToRoot.startsWith('..') || path.isAbsolute(relToRoot))) {
      throw new CliError('contract.paint-session', `refinement-best 快照路径 ${rel} 解析到 session.dir 之外`, { hint: '把它换成 session.dir 内的普通路径' });
    }
    break;
  }
  return full;
}

// 读侧 fail-closed：任何 symlink/越界/读取失败一律返回 null（绝不读写外部路径）。
function readConfinedBest(root, rel) {
  let full;
  try { full = bestInside(root, rel); } catch { return null; }
  try {
    if (fs.lstatSync(full).isSymbolicLink()) return null;
    return fs.readFileSync(full);
  } catch { return null; }
}

// 旧快照显式失效清理：只动 session.dir 内的真实文件/目录，symlink 一律跳过（绝不穿透删除外部目标）。
async function clearBestSnapshot(root, bestDir, signal) {
  for (const rel of [bestDir + '.json', bestDir]) {
    let full;
    try { full = bestInside(root, rel); } catch { continue; }
    let stat;
    try { stat = fs.lstatSync(full); } catch { continue; }
    if (stat.isSymbolicLink()) continue;
    try {
      await fsRetryRm(full, { recursive: true, force: true, maxRetries: 5, baseDelayMs: 50, maxDelayMs: 200, signal });
    } catch (err) {
      if (signal?.aborted && err === signal.reason) throw err;
      /* 清理失败不阻断绘制，调用方仍通过 invalidateBest 显式阻断加载旧快照 */
    }
  }
}

export async function runPaint({
  mesh, renderScreen, provider, session, workflow = null, produceId, signal, onEvent = () => {}, memoryLimit = Infinity, maxCalls = Infinity,
  maxRetries = 0, maxRounds = undefined, advisory = null,
}) {
  // maxRetries 与 maxRounds 是同一上限的两个名字：默认 0 单趟；fail-closed 拒绝负数/非整数/NaN/超硬封顶。
  if (maxRounds !== undefined && maxRetries !== 0 && maxRounds !== maxRetries) {
    throw new CliError('usage.paint-range', `maxRetries（${maxRetries}）与 maxRounds（${maxRounds}）是同一个上限，不能给不同的值`, { hint: null });
  }
  const rounds = validateMaxRounds(maxRounds ?? maxRetries);
  const inp = session.data.inputs, id = session.data.id;
  // 旧快照显式失效（stale snapshot invalidation）：view-drop 续跑、--max-rounds 0 续跑都不再信任盘上旧水位线，
  // 即使磁盘清理因权限或文件锁失败也由 invalidateBest 强制跳过加载，防残留旧快照污染交付状态。
  const BEST_DIR = 'refinement-best';
  const invalidateBest = rounds === 0 || (session.warnings ?? []).some(w => w.code === 'paint.view-dropped');
  if (invalidateBest) {
    await clearBestSnapshot(session.dir, BEST_DIR, signal);
  }
  // 贴图坐标先查：缺了或不能用时不必花时间规划视角。
  if (!mesh.uvs) throw new CliError('contract.paint-uv', '模型没有贴图坐标', { hint: '先给模型展好一套落在单位方格里、互不重叠的贴图坐标' });
  let guide;
  try { guide = buildAtlasGuide(mesh, { pages: 1, size: inp.atlasSize }).pages[0]; } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new CliError('contract.paint-uv', `模型的贴图坐标不能直接用：${error.message}`, { hint: '先给模型展好一套落在单位方格里、互不重叠的贴图坐标' });
  }
  const w = inp.viewSize, height = view => Math.max(1, Math.round(w / view.aspect));
  const fresh = session.data.plan ? null : planObjectViews(mesh, { imageSize: inp.viewSize, atlasSide: inp.atlasSize, viewCap: inp.views });
  // 内存先估：不够就在出第一张图之前停下。出完图才在投射阶段撑爆的话，同一组参数续跑还会再爆，图白出了。
  const planned = (fresh ?? session.data.plan).views;
  const need = estimatePaintMemory({
    views: planned.length, atlasSize: inp.atlasSize, viewPixels: planned.reduce((sum, view) => sum + w * height(view), 0),
  });
  if (need > memoryLimit) {
    throw new CliError('usage.paint-memory',
      `这组参数投射时估计要 ${gib(need)} GiB 内存（${planned.length} 个视角、贴图边长 ${inp.atlasSize}、画面宽 ${w}），超过本机可用的 ${gib(memoryLimit)} GiB`,
      { hint: '调小 --atlas-size、--views 或 --view-size' });
  }
  const plan = setPlan(session, fresh);
  const cell = Math.max(1e-4, meshBounds(mesh).diag / 128);
  const total = plan.views.length;

  let painted = 0, calls = 0;
  for (const vid of pendingViews(session)) {
    signal?.throwIfAborted();
    if (calls >= maxCalls) {
      throw new CliError('contract.paint-max-calls', `还有视角没画，但这次最多只许出 ${maxCalls} 张图`, {
        hint: '已画的都留着；要接着画，调大或去掉 --max-calls 重跑同一条命令',
      });
    }
    const view = plan.views[vid], h = height(view);
    const screen = await renderScreen(view, w, h);
    const p = plan.parent[vid];
    let ref = null;
    if (p >= 0 && Object.hasOwn(session.data.views, p)) {
      const img = readView(session, p);
      ref = { width: img.width, height: img.height, rgba: img.data };
    }
    calls++;
    countCall(session);
    const r = await provider.paint({
      tag: 'bp-' + id + '-v' + vid, viewId: vid, screen, ref, prompt: inp.prompt, negative: inp.negative, seed: inp.seed, cell,
    }, signal);
    recordView(session, vid, encodePng({ width: w, height: h, data: r.rgba, channels: 4 }), { requestId: r.requestId, backend: provider.backend });
    painted++;
    onEvent({ type: 'view', id: vid, done: Object.keys(session.data.views).length, total });
  }

  // 画面几何不存盘：重画比存盘便宜，也不会留下和模型不一致的旧几何。
  const order = viewOrder(session);
  const screens = [], observations = [], eyes = [], cams = [], frames = [], images = [];
  function projectStoredView(vid, screen) {
    const view = plan.views[vid], h = height(view);
    const img = readView(session, vid);
    const rgba = new Float32Array(img.data.length);
    for (let i = 0; i < rgba.length; i++) rgba[i] = img.data[i] / 255;
    const o = projectView(guide, screen, { width: w, height: h, rgba }, view);
    const { eye, dir, tanHalf, viewProj } = viewCamera(view);
    return {
      observation: { rgba: o.rgba, trust: o.trust, interior: o.interior },
      eye,
      cam: { position: eye, dir, tanHalf, height: h },
      frame: { width: w, height: h, color: rgba, pos: screen.pos, dist: screen.dist, nrm: screen.nrm, label: screen.label, viewProj, eye },
      image: { width: img.width, height: img.height, data: img.data },
    };
  }
  for (const vid of order) {
    signal?.throwIfAborted();
    const view = plan.views[vid], h = height(view);
    const screen = await renderScreen(view, w, h);
    screens.push(screen);
    const p = projectStoredView(vid, screen);
    observations.push(p.observation);
    eyes.push(p.eye);
    cams.push(p.cam);
    frames.push(p.frame);
    images.push(p.image);
  }
  // 受控精化闭环：maxRounds=0 时只评一轮（与旧单趟行为一致）；>0 时按确定性种子有界重画打回视角，
  // 每轮用确定性硬门禁指标（质检评分/放行判定）更新带外 bestVerifiedArtifact 水位线，
  // Δ<=0 立即早停、退步自动回滚，advisory 强推也不能把失败的硬门禁翻成通过。
  const initialPainted = painted;
  const orderIndex = new Map(order.map((vid, idx) => [vid, idx]));
  async function paintRetryViews(round, targetVids, alreadyDone = []) {
    const doneSet = new Set(alreadyDone.filter(v => Object.hasOwn(session.data.views, v)));
    const remaining = targetVids.filter(vid => !doneSet.has(vid));
    if (!remaining.length) return;
    onEvent({ type: 'retry', attempt: round, views: remaining });
    const retrySeed = (inp.seed + round * 1009) % 2147483647;
    for (const vid of remaining) {
      signal?.throwIfAborted();
      const idx = orderIndex.get(vid);
      if (idx === undefined) {
        throw new CliError('contract.paint-session', `会话记录里的重试视角 ${vid} 不在当前计划中`, { hint: '删掉这个输出目录重跑' });
      }
      if (calls >= maxCalls) {
        throw new CliError('contract.paint-max-calls', `重试阶段还有离群视角待重画，但已达最大调用次数 ${maxCalls}`, {
          hint: '已画的都留着；要允许重试，调大或去掉 --max-calls 重跑同一条命令',
        });
      }
      const view = plan.views[vid], h = height(view), screen = screens[idx];
      const p = plan.parent[vid];
      let ref = null;
      if (p >= 0 && Object.hasOwn(session.data.views, p)) {
        const img = readView(session, p);
        ref = { width: img.width, height: img.height, rgba: img.data };
      }
      calls++;
      countCall(session);
      const r = await provider.paint({
        tag: `bp-${id}-v${vid}-r${round}`, viewId: vid, screen, ref, prompt: inp.prompt, negative: inp.negative, seed: retrySeed, cell,
      }, signal);
      doneSet.add(vid);
      recordView(session, vid, encodePng({ width: w, height: h, data: r.rgba, channels: 4 }), {
        requestId: r.requestId, backend: provider.backend,
        retry: { attempt: round, targets: targetVids, done: targetVids.filter(v => doneSet.has(v)) },
      });
      painted++;
      const updated = projectStoredView(vid, screen);
      observations[idx] = updated.observation;
      frames[idx] = updated.frame;
      images[idx] = updated.image;
    }
  }
  const savedRetry = session.data.retry;
  let attempt = 0;
  if (savedRetry && savedRetry.attempt > 0) {
    attempt = savedRetry.attempt;
    if (attempt <= rounds) {
      await paintRetryViews(attempt, savedRetry.targets, savedRetry.done);
    }
  }

  // 评一轮：整合 + 细化 + 投射质检，产出该轮的硬门禁指标与候选产物字节。
  function evaluateRound(gate) {
    const result = consolidateAtlasViews(gate.weighted, guide, { protectHero: true });
    const refined = refineAtlas(result.rgba, guide);
    const { color } = consolidationWriteback({ ...result, rgba: refined.rgba }, guide);
    // 引导第 0 行是贴图 v 最小的行，glTF 的 v = 0 是图片最上面一行：PNG 第 j 行直接取引导第 j 行，不翻转。
    const n = guide.label.length, bytes = new Uint8Array(4 * n);
    let surface = 0, seen = 0;
    for (let p = 0; p < n; p++) {
      if (guide.label[p] > 0) { surface++; if (result.chosen[p] >= 0) seen++; }
      if (!(color[4 * p + 3] > 0)) continue;
      for (let c = 0; c < 3; c++) bytes[4 * p + c] = Math.round(Math.min(1, Math.max(0, color[4 * p + c])) * 255);
      bytes[4 * p + 3] = 255;
    }
    // 评的是细化后的颜色；没有任何视角看到、靠补洞填上的纹素算没画（不然已绘制比例恒为 1）。
    const judged = Float32Array.from(refined.rgba);
    for (let p = 0; p < n; p++) if (result.chosen[p] < 0) judged[4 * p + 3] = 0;
    const critic = critiqueProjection({ views: gate.weighted, cams, guide, atlas: judged, seams: result.seams.final, gate, frames: images });
    const validation = frames.length >= 2 ? crossViewAgreement(frames) : null;
    return { gate, bytes, surface, seen, critic, quality: Buffer.from(JSON.stringify(projectionRecord({ gate, critic, validation }), null, 1) + '\n') };
  }

  // 带外水位线快照：整轮视角图连同会话元数据一起留底，回滚恢复的是历史最佳而非退步轮。
  // 严格覆盖当前 order 全部视角；任一视角缺失、读取失败或摘要不符时返回 null，绝不拼半套快照。
  function snapshotViews() {
    const out = {};
    for (const vid of order) {
      const key = String(vid);
      if (!isSafeViewKey(key) || !Object.prototype.hasOwnProperty.call(session.data.views, key)) return null;
      const meta = session.data.views[key];
      if (!isPlainObject(meta) || typeof meta.file !== 'string' || typeof meta.sha256 !== 'string') return null;
      const png = readConfinedBest(session.dir, meta.file);
      if (!png || sha256(png) !== meta.sha256) return null;
      out[key] = { meta: { ...meta }, png };
    }
    return out;
  }

  // 最佳快照持久化（带外于视角 PNG 与产物）：重试写盘覆盖视角 PNG 之前就落盘，
  // 中途被 maxCalls/取消打断、续跑时才能把退化轮和持久化的历史最佳区分开。
  // 写入 fail-closed：refinement-best 目录/json/任一快照文件是 symlink 或越界路径时拒绝落盘；
  // 视角快照未完整覆盖当前 order 时整体放弃写入，绝不落盘残缺的 doc.views。
  function persistBestSnapshot(best) {
    const dir = bestInside(session.dir, BEST_DIR);
    const metaPath = bestInside(session.dir, BEST_DIR + '.json');
    if (!isPlainObject(best?.views)) return null;
    const expectedKeys = order.map(String);
    if (Object.keys(best.views).length !== expectedKeys.length) return null;
    for (const vid of expectedKeys) {
      if (!isSafeViewKey(vid) || !Object.prototype.hasOwnProperty.call(best.views, vid)) return null;
      const snap = best.views[vid];
      if (!isPlainObject(snap) || !isPlainObject(snap.meta) || !snap.png) return null;
    }
    fs.mkdirSync(path.join(dir, 'views'), { recursive: true });
    atomicWrite(path.join(dir, 'atlas.png'), best.atlasPng);
    atomicWrite(path.join(dir, 'projection.json'), best.quality);
    const views = {};
    for (const vid of expectedKeys) {
      const snap = best.views[vid];
      const rel = `${BEST_DIR}/views/${vid}.png`;
      atomicWrite(bestInside(session.dir, rel), snap.png);
      views[vid] = { meta: snap.meta, file: rel };
    }
    // 同步持久化 atlas.png / projection.json 的 sha256：读侧强校验，哈希失配/篡改一律 fail-closed 丢弃。
    atomicWrite(metaPath, Buffer.from(JSON.stringify({
      id, round: best.round, score: best.score, verdict: best.verdict, decision: best.decision,
      pass: best.pass, coverage: best.coverage,
      integrity: { atlas: sha256(best.atlasPng), projection: sha256(best.quality) },
      views,
    }, null, 1) + '\n'));
    return true;
  }

  // 续跑恢复：读回持久化的最佳快照；记录或快照文件损坏/摘要不符/symlink/越界/哈希失配/非法 JSON/元数据或视角集失配时
  // 一律 fail-closed 丢弃（不拿退化轮或篡改产物当最佳，绝不读写 session.dir 外的路径）。
  function loadBestSnapshot() {
    const raw = readConfinedBest(session.dir, BEST_DIR + '.json');
    if (!raw) return null;
    let doc;
    try { doc = JSON.parse(raw.toString('utf8')); } catch { return null; }
    if (!isPlainObject(doc)) return null;
    // 输入指纹不一致（session reset / 新输入）或核心字段非法：旧快照失效。
    if (doc.id !== id || !Number.isFinite(doc.score) || !Number.isInteger(doc.round) || doc.round < 0 ||
      typeof doc.verdict !== 'string' || typeof doc.decision !== 'string' || typeof doc.pass !== 'boolean') {
      return null;
    }
    const integrity = doc.integrity;
    if (!isPlainObject(integrity) || typeof integrity.atlas !== 'string' || typeof integrity.projection !== 'string' ||
      !/^[0-9a-f]{64}$/.test(integrity.atlas) || !/^[0-9a-f]{64}$/.test(integrity.projection)) {
      return null;
    }
    // atlas.png：存在、非 symlink、confinement 内、sha256 严格匹配、PNG 魔数合法。
    const atlasPng = readConfinedBest(session.dir, `${BEST_DIR}/atlas.png`);
    if (!atlasPng || sha256(atlasPng) !== integrity.atlas || atlasPng.length < 8 || atlasPng.readUInt32BE(0) !== 0x89504e47) return null;
    // projection.json：存在、非 symlink、confinement 内、sha256 严格匹配，且预解析校验结构合法、核心指标与 doc.pass 交叉一致。
    const quality = readConfinedBest(session.dir, `${BEST_DIR}/projection.json`);
    if (!quality || sha256(quality) !== integrity.projection) return null;
    let record;
    try { record = JSON.parse(quality.toString('utf8')); } catch { return null; }
    if (!isPlainObject(record) || Object.keys(record).length === 0) return null;
    if (!isPlainObject(record.critic) || !isPlainObject(record.gate)) return null;
    if (!Number.isFinite(record.critic.score) || typeof record.critic.verdict !== 'string' || typeof record.gate.decision !== 'string') return null;
    const expectedPass = record.critic.verdict === 'pass' && record.gate.decision === 'accept';
    if (record.critic.score !== doc.score || record.critic.verdict !== doc.verdict ||
      record.gate.decision !== doc.decision || doc.pass !== expectedPass) {
      return null;
    }
    // doc.views：严格普通对象且键集合与当前 order 完全一致（拒缺漏、多余、原型污染或非法路径键名）。
    if (!isPlainObject(doc.views)) return null;
    const expectedKeys = order.map(String);
    const expectedSet = new Set(expectedKeys);
    const viewKeys = Object.keys(doc.views);
    if (viewKeys.length !== expectedSet.size) return null;
    for (const vid of viewKeys) {
      if (!isSafeViewKey(vid) || !expectedSet.has(vid)) return null;
    }
    const views = {};
    for (const vid of expectedSet) {
      if (!Object.prototype.hasOwnProperty.call(doc.views, vid)) return null;
      const entry = doc.views[vid];
      if (!isPlainObject(entry) || !isPlainObject(entry.meta)) return null;
      if (typeof entry.file !== 'string' || typeof entry.meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.meta.sha256)) return null;
      const png = readConfinedBest(session.dir, entry.file);
      if (!png || sha256(png) !== entry.meta.sha256 || png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return null;
      views[vid] = { meta: entry.meta, png };
    }
    return {
      round: doc.round, score: doc.score, verdict: doc.verdict, decision: doc.decision,
      pass: expectedPass, coverage: Number.isFinite(doc.coverage) ? doc.coverage : 0,
      atlasPng, quality, views,
    };
  }

  // 评一轮并封快照：确定性硬门禁指标 + 候选产物字节（atlas 直接封 PNG，落盘/恢复都用它）。
  function takeSnapshot(round, evaluated) {
    return {
      round, score: evaluated.critic.score,
      verdict: evaluated.critic.verdict, decision: evaluated.gate.decision,
      pass: evaluated.critic.verdict === 'pass' && evaluated.gate.decision === 'accept',
      coverage: evaluated.surface ? evaluated.seen / evaluated.surface : 0,
      atlasPng: encodePng({ width: guide.width, height: guide.height, data: evaluated.bytes, channels: 4 }),
      quality: evaluated.quality,
      views: snapshotViews(),
    };
  }

  const trajectory = [];
  const waterline = new Waterline(invalidateBest ? null : loadBestSnapshot());
  // 轮次轨迹：确定性指标 + Δ + 故障归因路由（ir_or_param_error 走参数/IR 热更，render_drift 走局部重渲）。
  function trace(round, evaluated, delta, stopReason) {
    const faults = evaluated.gate.views
      .filter(report => report.decision !== 'accept')
      .map(report => {
        const faultAttribution = routeFault(report);
        return { view: order[report.view], faultAttribution, repairRoute: REPAIR_ROUTE[faultAttribution] };
      });
    trajectory.push({
      round, decision: evaluated.gate.decision, score: evaluated.critic.score, verdict: evaluated.critic.verdict,
      delta, stopReason: stopReason ?? null,
      faultAttribution: Object.fromEntries(faults.map(f => [f.view, f.faultAttribution])),
      repairRoute: Object.fromEntries(faults.map(f => [f.view, f.repairRoute])),
    });
  }

  // 用一轮评估更新水位线：接受新最佳就立即持久化（重画覆盖视角 PNG 之前快照已在盘上）。
  function acceptSnapshot(snapshot) {
    if (waterline.update(snapshot)) {
      persistBestSnapshot(waterline.best);
      return true;
    }
    return false;
  }

  let gate = gateProjection(observations, eyes, guide, { attempt, maxRetries: rounds, protectHero: true });
  let evaluated = evaluateRound(gate);
  let snapshot = takeSnapshot(attempt, evaluated);
  const first = waterline.classify(snapshot);
  if (first.action === 'advance') acceptSnapshot(snapshot);
  // converged 只在保留快照确实硬门禁通过时报；退步立即回滚。
  // 基线重评持平（续跑时同一批图再评一次）不算早停：换种子的 retry 轮仍可能真改善，交给循环去验证。
  let stopReason = snapshot.pass && waterline.best.pass ? 'converged'
    : first.action === 'rollback' ? 'regression_rolled_back'
      : attempt >= rounds ? 'max_rounds_reached' : null;
  trace(attempt, evaluated, first.delta, stopReason);

  while (stopReason === null) {
    const retryVids = [];
    for (let idx = 0; idx < gate.views.length; idx++) {
      if (gate.views[idx].decision === 'retry') retryVids.push(order[idx]);
    }
    if (!retryVids.length) { stopReason = 'no_retry_targets'; trajectory.at(-1).stopReason = stopReason; break; }
    // 重试写盘会覆盖视角 PNG：先把当前最佳快照落盘，断了也认这个水位线。
    if (waterline.best) persistBestSnapshot(waterline.best);
    attempt++;
    await paintRetryViews(attempt, retryVids);
    gate = gateProjection(observations, eyes, guide, { attempt, maxRetries: rounds, protectHero: true });
    evaluated = evaluateRound(gate);
    snapshot = takeSnapshot(attempt, evaluated);
    const { action, delta } = waterline.classify(snapshot);
    if (action === 'advance') acceptSnapshot(snapshot);
    if (snapshot.pass && waterline.best.pass) stopReason = 'converged';
    else if (action === 'rollback') stopReason = 'regression_rolled_back';
    else if (action === 'early-stop') stopReason = 'non_positive_delta';
    // 打到硬上限立即止损：即使本轮有改善，也不许再投资下一轮。
    if (stopReason === null && attempt >= rounds) stopReason = 'max_rounds_reached';
    trace(attempt, evaluated, delta, stopReason);
  }

  const best = waterline.best;
  // 退步回滚：把视角图恢复到 bestVerifiedArtifact 快照，绝不让退化产物覆盖历史最佳。
  if (best.round !== attempt && isPlainObject(best.views)) {
    for (const [vid, snap] of Object.entries(best.views)) {
      if (!snap?.png || session.data.views[vid]?.sha256 === snap.meta?.sha256) continue;
      recordView(session, vid, snap.png, { requestId: snap.meta.requestId, backend: snap.meta.backend });
    }
  }
  const atlas = writeOutput(session, 'atlas.png', best.atlasPng);
  const prov = buildProvenance({ session, outputs: [atlas], workflow, produceId: produceId ?? 'paint@' + id });
  const [problem] = checkProvenance(prov);
  if (problem !== undefined) throw new CliError('contract.paint-provenance', `溯源记录不合格：${problem}`, { hint: null });
  const record = writeOutput(session, 'provenance.json', Buffer.from(JSON.stringify(prov, null, 1) + '\n'));
  const hardPass = best.pass === true;
  const { rejected } = resolveAdvisory({ advisory, hardPass });
  const rolledBack = best.round !== attempt;
  // 轮次轨迹与故障归因路由写进投射质检记录：机器 QA 的 projection 一组随记录一起读到。
  const refinement = {
    rounds: trajectory.length, bestRound: best.round, stopReason, rolledBack,
    advisoryRejected: rejected, hardPass, trajectory,
  };
  // loadBestSnapshot 已预解析并校验 quality；这里再解析一次也必须 fail-closed——绝不抛未捕获 SyntaxError。
  let bestRecord;
  try { bestRecord = JSON.parse(best.quality.toString('utf8')); } catch {
    throw new CliError('contract.paint-snapshot', '最佳快照的 projection.json 不是合法 JSON，拒绝交付', { hint: '删掉 refinement-best 后重跑' });
  }
  const quality = writeOutput(session, 'projection.json',
    Buffer.from(JSON.stringify({ ...bestRecord, refinement }, null, 1) + '\n'));
  const outputs = [atlas, record, quality];
  finishSession(session, outputs);
  return {
    session: id, views: total, painted, reused: total - initialPainted, calls, retries: attempt, coverage: best.coverage, outputs, aigc: prov.aigc.contains,
    // 回滚时公开摘要与 projection.json 完全同源于最佳快照：交付的是什么，报告的就是什么。
    projection: { decision: best.decision, score: best.score, verdict: best.verdict },
    refinement,
  };
}

const usage = (code, message, hint = null) => new CliError('usage.' + code, message, { hint });

// 选项 > 环境变量 > 默认值；返回值和来源名（报错时写明是哪个选项或环境变量）。
function pick(opt, flag, env, names, fallback) {
  if (opt !== null && opt !== undefined) return { value: opt, source: flag };
  for (const name of names) if (env[name] !== undefined && env[name] !== '') return { value: env[name], source: name };
  return { value: fallback, source: flag };
}

function inRange(value, source, min, max) {
  const n = typeof value === 'number' ? value : /^[+-]?\d+$/.test(String(value).trim()) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw usage('paint-range', `${source} 要是 ${min}–${max} 的整数（收到 ${value}）`);
  }
  return n;
}

function readRecord(out) {
  try { return JSON.parse(fs.readFileSync(path.join(out, RUN_FILE), 'utf8')); } catch { return null; }
}

function createdAtNow(env) {
  const raw = env.SOURCE_DATE_EPOCH;
  if (raw !== undefined && raw !== '' && !/^\d+$/.test(raw)) {
    throw usage('paint-range', `SOURCE_DATE_EPOCH 要是十进制秒数（收到 ${raw}）`);
  }
  // 只在新建会话时读一次时钟：溯源的日期要真实；设了 SOURCE_DATE_EPOCH（可复现构建的通行约定）就用它，同样输入出同样的记录。
  return raw ? new Date(Number(raw) * 1000).toISOString() : new Date().toISOString();
}

const TYPES = { Float64Array, Float32Array, Uint32Array, Uint16Array, Uint8Array, Int32Array, Int16Array, Int8Array };

// 页面把类型化数组写成 { type, base64 }；按类型名还原（复制到对齐的新缓冲）。
function unpack(obj) {
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value && typeof value === 'object' && typeof value.type === 'string' && typeof value.base64 === 'string') {
      const Type = TYPES[value.type];
      if (!Type) throw new CliError('failure.paint-page', `绘制页面回了不认识的数组类型 ${value.type}`);
      const bytes = Buffer.from(value.base64, 'base64');
      out[key] = new Type(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    } else out[key] = value;
  }
  return out;
}

async function run(ctx) {
  const { opts, env } = ctx;
  // ── 1. 选项、环境变量与范围（不碰外部环境）
  for (const [flag, min, max] of [['seed', 0, 2147483647], ['views', 1, 64], ['view-size', 64, 2048], ['atlas-size', 64, 4096], ['max-calls', 0, 64], ['max-retries', 0, 3], ['max-rounds', 0, 3]]) {
    if (opts[flag] !== null) inRange(opts[flag], '--' + flag, min, max);
  }
  if (opts['max-retries'] !== null && opts['max-rounds'] !== null && opts['max-retries'] !== opts['max-rounds']) {
    throw usage('paint-range', `--max-retries（${opts['max-retries']}）与 --max-rounds（${opts['max-rounds']}）是同一个上限，不能给不同的值`);
  }
  const seed = opts.seed ?? 0, views = opts.views ?? 12, viewSize = opts['view-size'] ?? 1024, atlasSize = opts['atlas-size'] ?? 1024;
  const backendPick = pick(opts.backend, '--backend', env, ['BEIMING_PAINT_BACKEND'], 'comfyui');
  const backend = backendPick.value;
  if (!BACKENDS.includes(backend)) {
    throw usage('paint-backend', `${backendPick.source} 不认识出图后端 ${backend}（可用：${BACKENDS.join('、')}）`);
  }
  const timeoutPick = pick(opts['timeout-ms'], '--timeout-ms', env, ['BEIMING_PAINT_TIMEOUT_MS'], 600000);
  const timeoutMs = inRange(timeoutPick.value, timeoutPick.source, 1000, 3600000);
  const { resolveAngle, resolveGpuPolicy } = await import('../../engine/render/lib/gpu.mjs');
  const { angle } = resolveAngle(undefined, { env });
  const gpuPolicy = resolveGpuPolicy(opts.gpu, { env });

  const meshFile = path.resolve(ctx.args.mesh);
  let meshBytes;
  try { meshBytes = fs.readFileSync(meshFile); } catch {
    throw usage('paint-mesh', `模型文件不存在或读不了：${ctx.args.mesh}`, '给一个 glTF 二进制（.glb）文件');
  }
  const badMesh = message => new CliError('contract.paint-mesh', `模型不能用：${message}`, { hint: '给一个带网格的 glTF 2 二进制（.glb）文件' });
  let meshCount;
  try { meshCount = parseGlb(meshBytes).json?.meshes?.length; } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw badMesh(error.message);
  }
  if (!(meshCount > 0)) throw badMesh('文件里没有网格');
  let localUrl = null, workflow = null, workflowText = null;
  if (backend === 'comfyui') {
    const urlPick = pick(opts['local-url'], '--local-url', env, ['BEIMING_PAINT_LOCAL_URL', 'COMFY_URL'], DEFAULT_LOCAL_URL);
    try { localUrl = resolveLocalUrl(urlPick.value); } catch (error) {
      if (!(error instanceof CliError)) throw error;
      throw new CliError(error.code, `${urlPick.source}：${error.message}`, { hint: error.hint });
    }
    const flowPick = pick(opts.workflow, '--workflow', env, ['BEIMING_PAINT_WORKFLOW'], null);
    if (flowPick.value !== null) {
      try { workflowText = fs.readFileSync(path.resolve(flowPick.value), 'utf8'); } catch {
        throw usage('paint-workflow', `${flowPick.source} 指的工作流文件不存在或读不了：${flowPick.value}`, '在 ComfyUI 里用「导出（API）」存一份 JSON');
      }
      try { workflow = JSON.parse(workflowText); } catch (error) {
        throw new CliError('contract.paint-workflow', `工作流文件不是 JSON：${error.message}`, { hint: '在 ComfyUI 里用「导出（API）」存一份 JSON' });
      }
    }
  }

  // ── 2. 会话标识与输出目录（标识不含地址和时限：换端口、调时限仍接着同一次绘制）
  const inputs = {
    mesh: sha256(meshBytes), backend, workflow: workflowText === null ? null : sha256(workflowText),
    prompt: opts.prompt ?? '', negative: opts.negative ?? '', seed, views, viewSize, atlasSize,
  };
  const id = sessionKey(inputs);
  const out = path.resolve(opts.out ?? path.join(ROOT, 'out', 'paint', id));

  // ── 3. 出图后端（工作流、地址、时限的毛病在这里报出来）
  const provider = createProvider({ backend, localUrl: localUrl ?? undefined, workflow, timeoutMs });

  // ── 4. 只检查
  const prior = readRecord(out);
  const same = prior?.id === id && prior.views && typeof prior.views === 'object';
  if (opts['dry-run']) {
    // 已画的只数图还在、摘要对得上的：其余的开会话时会被丢掉重画，照样要出图
    const recorded = same ? intactViews(out, prior) : 0;
    return { data: {
      session: id, out, backend, url: provider.url, aigc: provider.aigc, unitUsd: provider.unitUsd, views, timeoutMs,
      recorded, done: Boolean(same && prior.partial === false && recorded === Object.keys(prior.views).length),
    } };
  }

  // ── 5. 本机出图服务探活（在开会话之前：连不上不留任何文件）。记录写着已做完的先不探：做完的再跑不该要求服务开着
  const looksDone = Boolean(same && prior.partial === false);
  if (backend === 'comfyui' && !looksDone) await provider.probe(ctx.signal);

  const held = [];
  const hold = fn => {
    let done = false;
    const once = async () => { if (!done) { done = true; await fn(); } };
    const off = ctx.onCleanup(once);
    held.push(async () => { off(); await once(); });
  };
  try {
    // ── 6. 会话（同目录有人在跑 → 退出码 5）
    const createdAt = typeof prior?.createdAt === 'string' ? prior.createdAt : createdAtNow(env);
    const session = openSession(out, { inputs, mesh: { file: path.basename(meshFile), bytes: meshBytes.length }, createdAt });
    hold(() => session.release());
    for (const warning of session.warnings) ctx.warn(warning);
    const runJson = repoRel(ROOT, path.join(session.dir, RUN_FILE));
    const listOutputs = outputs => outputs.map(o => ({ path: repoRel(ROOT, path.join(session.dir, o.path)), sha256: o.sha256, kind: KINDS[o.path] ?? 'file' }));

    // ── 7. 已完整做完：直接交回已有产物，不起浏览器
    if (sessionDone(session)) {
      const total = session.data.plan?.views.length ?? 0;
      const outputs = session.data.outputs;
      return {
        data: { session: id, views: total, painted: 0, reused: total, calls: 0, coverage: null, outputs, aigc: provider.aigc },
        outputs: listOutputs(outputs), runJson,
      };
    }
    // 记录写着做完、产物却对不上：要接着画，把刚才跳过的探活补上
    if (backend === 'comfyui' && looksDone) await provider.probe(ctx.signal);

    // ── 8. 资源守卫，都不等待：忙就退出码 5，由调用方决定何时重试
    const { acquireSlot, guardGpu } = await import('../../engine/render/lib/slots.mjs');
    const releaseSlot = await acquireSlot({ wait: false, signal: ctx.signal, label: 'paint' });
    hold(releaseSlot);
    // 共享显卡只问本机：没走本机出图服务时，环境里的 COMFY_URL 也得是回环地址才用，不是就改问默认的本机地址
    let queueUrl = provider.url;
    if (queueUrl === null && env.COMFY_URL) {
      try { queueUrl = resolveLocalUrl(env.COMFY_URL); } catch (error) {
        if (!(error instanceof CliError)) throw error;
        ctx.warn({ code: 'paint.comfy-url-ignored', message: 'COMFY_URL 不是本机回环地址，查共享显卡时改问默认的本机地址', hint: null });
      }
    }
    await guardGpu({ wait: false, signal: ctx.signal, env: { ...env, COMFY_URL: queueUrl ?? DEFAULT_LOCAL_URL } });

    // ── 9. 浏览器：只读仓库里的静态文件
    const { createServer } = await import('../../engine/render/lib/server.mjs');
    const { enforceGpu, launchBrowser, probeGpu } = await import('../../engine/render/lib/gpu.mjs');
    const server = createServer({ root: ROOT });
    const { url } = await server.listen(0);
    hold(() => server.close());
    const browser = await launchBrowser({ angle });
    hold(() => browser.close().catch(() => {}));
    const page = await browser.newPage();
    hold(() => page.close().catch(() => {}));
    const errors = [];
    page.on('pageerror', error => errors.push(String(error?.message ?? error)));
    const pageFailure = message => new CliError('failure.paint-page', `绘制页面出错：${message}`, { hint: '设 BEIMING_DEBUG=1 重跑，或换 BEIMING_ANGLE 再试' });
    const call = async (fn, arg) => {
      if (errors.length) throw pageFailure(errors[0]);
      let value;
      try { value = await page.evaluate(fn, arg); } catch (error) {
        throw pageFailure(errors[0] ?? String(error?.message ?? error).split('\n')[0]);
      }
      if (errors.length) throw pageFailure(errors[0]);
      return value;
    };
    // 页面只许向本进程的静态服务发请求：模型里写的外链贴图、外链缓冲一律拦掉（内嵌的 data: 不经过这里）
    const { origin } = new URL(url);
    const sameOrigin = raw => URL.canParse(raw) && new URL(raw).origin === origin;
    await page.route('**/*', route => (sameOrigin(route.request().url()) ? route.continue() : route.abort()));
    await page.goto(url + 'tools/paint/page.html', { waitUntil: 'commit' });
    for (let i = 0; !(await call(() => globalThis.READY === true)); i++) {
      if (i >= READY_POLLS) throw pageFailure('页面一直没有就绪');
      await delay(READY_POLL_MS, undefined, { signal: ctx.signal });
    }
    const gpu = enforceGpu(await probeGpu(page), gpuPolicy, { angle });
    for (const message of gpu.warnings) ctx.warn({ code: 'paint.software-gl', message, hint: null });

    // ── 10. 读模型
    const answer = await call(b64 => globalThis.paintLoad(b64), meshBytes.toString('base64'));
    if (typeof answer?.error === 'string') throw badMesh(answer.error);
    const mesh = makeMesh(unpack(answer));

    // ── 11、12. 逐视角出图、投射、整合
    const renderScreen = async (view, w, h) => unpack(await call(a => globalThis.paintScreen(a.view, a.w, a.h), { view, w, h }));
    const r = await runPaint({
      mesh, renderScreen, provider, session, workflow, signal: ctx.signal, memoryLimit: Math.floor(os.totalmem() * MEMORY_SHARE),
      maxCalls: opts['max-calls'] ?? Infinity,
      maxRetries: opts['max-rounds'] ?? opts['max-retries'] ?? 0,
      onEvent: e => {
        if (e.type === 'retry') ctx.log.info(`第 ${e.attempt} 轮重试离群视角：${e.views.join(', ')}`);
        else ctx.log.info(`视角 ${e.id} 画好（${e.done}/${e.total}）`);
      },
    });
    if (r.projection.verdict !== 'pass') {
      ctx.warn({
        code: 'paint.projection', message: `投射质检没通过（放行判定 ${r.projection.decision}，评分 ${r.projection.score.toFixed(1)}），贴图照常写出`,
        hint: 'beiming qa projection --projection ' + repoRel(ROOT, path.join(session.dir, 'projection.json')),
      });
    }
    // ── 13.
    return { data: r, outputs: listOutputs(r.outputs), runJson };
  } finally {
    // 逐个收尾：一个出错不耽误后面的（不然浏览器、静态服务、目录锁会留下）
    while (held.length) {
      try { await held.pop()(); } catch (error) {
        ctx.warn({ code: 'paint.cleanup', message: `收尾时出错：${String(error?.message ?? error).split('\n')[0]}`, hint: null });
      }
    }
  }
}

export const command = defineCommand({
  name: 'paint',
  summary: '本机逐视角绘制模型贴图（可续跑、带 AI 生成溯源）',
  usage: [
    'node tools/paint/cli.mjs <模型.glb> --backend procedural [--atlas-size 1024] [--out <目录>]',
    'node tools/paint/cli.mjs <模型.glb> --workflow <工作流.json> --prompt <提示词> [--local-url http://127.0.0.1:8188]',
  ],
  description: [
    '给一个带贴图坐标的模型，逐视角出图、投到贴图图集上并整合接缝，写出 atlas.png、provenance.json 和投射质检记录 projection.json。',
    '中途断了用同一条命令重跑会接着画；已完成的再跑直接返回，不要求出图服务开着。',
    '画坏的视角默认降权处理，开启 --max-retries / --max-rounds（1–3，推荐 2）进入受控精化闭环：按确定性种子有界重画并在断续跑间保留进度；每轮按确定性硬门禁更新带外最佳产物水位线，Δ<=0 立即早停、退步自动回滚，advisory 强推也不翻门禁；结论与故障归因路由写进 projection.json，用 beiming qa projection --projection <文件> 看逐项结论。',
    '投射阶段要用的内存按视角数、贴图边长和画面宽估算，超过本机内存的七成就不开画（退出码 2），调小这三个参数再跑。',
    '模型里写的外链贴图不会被请求：页面只读本进程提供的仓库文件。',
  ],
  positionals: [{ name: 'mesh', label: '<模型.glb>', describe: 'glTF 二进制模型（要带一套展好的贴图坐标）' }],
  options: {
    out: { type: 'string', arg: '<目录>', describe: '输出目录（默认 out/paint/<会话 id>）' },
    backend: { type: 'string', arg: '<名>', describe: '出图后端 procedural | comfyui（默认 comfyui；环境变量 BEIMING_PAINT_BACKEND）' },
    'local-url': { type: 'string', arg: '<地址>', describe: '本机出图服务地址，只收 127.0.0.1 / [::1]（BEIMING_PAINT_LOCAL_URL，再退到 COMFY_URL）' },
    workflow: { type: 'string', arg: '<文件>', describe: 'ComfyUI「导出（API）」的 JSON；comfyui 必填（BEIMING_PAINT_WORKFLOW）' },
    'timeout-ms': { type: 'integer', arg: '<毫秒>', describe: '每个视角出图的总时限 1000–3600000（默认 600000；BEIMING_PAINT_TIMEOUT_MS）' },
    prompt: { type: 'string', arg: '<文字>', describe: '提示词' },
    negative: { type: 'string', arg: '<文字>', describe: '反向提示词' },
    seed: { type: 'integer', arg: '<整数>', describe: '所有视角共用的种子 0–2147483647（默认 0）' },
    views: { type: 'integer', arg: '<个数>', describe: '视角上限 1–64（默认 12）' },
    'view-size': { type: 'integer', arg: '<像素>', describe: '每视角画面宽度 64–2048（默认 1024）' },
    'atlas-size': { type: 'integer', arg: '<像素>', describe: '贴图边长 64–4096（默认 1024）' },
    'max-calls': { type: 'integer', arg: '<张数>', describe: '这次最多向出图后端要几张图 0–64（默认不限）；到了上限还有视角没画就停（退出码 4），已画的留着' },
    'max-retries': { type: 'integer', arg: '<轮数>', describe: '离群视角自动换种子重画上限 0–3（默认 0，只降权不重画；与 --max-rounds 同一上限，受 --max-calls 预算约束）' },
    'max-rounds': { type: 'integer', arg: '<轮数>', describe: '--max-retries 的别名：受控精化闭环轮数上限 0–3（默认 0；负数/非整数/超 3 一律拒绝）' },
    gpu: { type: 'string', arg: '<策略>', describe: 'required | any | software-ok（同渲染器，默认读 BEIMING_GPU）' },
    'dry-run': { type: 'boolean', describe: '只解析和检查：不联系出图服务、不起浏览器、不写盘' },
  },
  exitCodes: {
    0: '成功', 1: '运行失败', 2: '用法错误', 3: '缺外部环境（本机出图服务没开、没有浏览器、缺工作流）',
    4: '模型或工作流不合格；到了 --max-calls 的上限还有视角没画', 5: '资源忙（同目录有人在画、渲染槽位满、共享显卡忙）', 124: '超时', 130: '收到 SIGINT', 143: '收到 SIGTERM',
  },
  run,
});

if (isMain(import.meta.url)) runCli(command);
