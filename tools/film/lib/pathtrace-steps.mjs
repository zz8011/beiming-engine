// 北冥仓库 · 出片编排 · D 路线（北冥光追 · 物理路径追踪，决定 D13）步骤定义。
// 与页面型（engine/render/build.mjs）和 B 原生（tools/film/lib/native-steps.mjs）平级，共用运行目录、缓存、联系表、播放页、机器 QA 与 run.json：
//   preflight  经 engine/pathtrace/runtime.mjs 的 resolvePathtrace 解析并核对 threert-render 可执行文件与预设目录；
//              跑 threert-render info 记录 GPU / 后端并拦截软件渲染（--gpu required 时退出码 3）
//   bundle     经 engine/pathtrace/bundle.mjs 的 bundlePathtraceFilm 打包 scene.ts → work/scene.bundle.js（film.json 写了 fonts 时连片名字形一起），
//              并在 QuickJS / Node 侧逐帧探测写出 events.json、timeline.json 与 work/texts.json
//   mix        复用 engine/render/build.mjs 的 mix（mix.py / wav → audio/mix.wav）
//   cuecheck   复用 engine/render/build.mjs 的 cuecheck（film.json 写了 cuecheck 时跑）
//   pathtrace  启动常驻进程 threert-render serve --presets <presetsDir>，通过 stdin 喂入 JSONL 逐帧任务；
//              帧级缓存存于 <outRoot>/cache/pt-frames/<sceneKey>/f_NNNNNN.png（只改某镜采样数时，其余帧 0 秒硬链接复用）；
//              PNG 序列经 FFmpeg 一次性换算为 BT.709 tv yuv420p（libx264 CRF 14/20 或 --encoder nvenc h264_nvenc，精确 CFR）→ work/video.mp4
//   mux / preview  复用 engine/render/build.mjs 的 mux（→ master.mp4）与 preview（→ animatic.mp4）
// 另导出 renderPathtraceFrames（供 film stills / film render 调帧级缓存）与 planPathtrace（供 film plan 试渲估算）。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT, FilmError } from './exit.mjs';
import { atomicWriteFileSync } from '../../../core/foundation/atomic-fs.mjs';
import { tryReadFilmDocument } from '../../../core/foundation/film-json.mjs';
import { ROOT } from './repo.mjs';
import { linkOrCopy } from './cache.mjs';
import { titleFont } from './fonts.mjs';
import { addUsageRecord } from './session.mjs';
import { mix, cuecheck, mux, preview } from '../../../engine/render/build.mjs';
import { COLOR, TAGS } from '../../../engine/render/lib/ffmpeg.mjs';
import { writeUsageFile } from '../../../engine/render/lib/usage.mjs';

const SOFTWARE_RE = /swiftshader|llvmpipe|lavapipe|softpipe|software|basic render|\bwarp\b/i;
const pad6 = n => String(n).padStart(6, '0');
const ptFrameName = n => `f_${pad6(n)}.png`;

const listRel = (runDir, sub) => {
  const d = path.join(runDir, sub);
  return fs.existsSync(d) ? fs.readdirSync(d).filter(n => fs.statSync(path.join(d, n)).isFile()).sort().map(n => `${sub}/${n}`) : [];
};

async function loadRuntimeMod(override = null) {
  if (override) return override;
  const file = path.join(ROOT, 'engine/pathtrace/runtime.mjs');
  if (!fs.existsSync(file)) {
    throw new FilmError(EXIT.ENV, 'pathtrace-module-missing', '找不到光追运行时模块 engine/pathtrace/runtime.mjs',
      '确认仓库包含 engine/pathtrace/，并安装光追运行时缓存或设 BEIMING_PT_BIN');
  }
  return import(pathToFileURL(file).href);
}

async function loadBundleMod(override = null) {
  if (override) return override;
  const file = path.join(ROOT, 'engine/pathtrace/bundle.mjs');
  if (!fs.existsSync(file)) {
    throw new FilmError(EXIT.ENV, 'pathtrace-bundle-missing', '找不到光追打包模块 engine/pathtrace/bundle.mjs',
      '确认仓库包含 engine/pathtrace/');
  }
  return import(pathToFileURL(file).href);
}

export async function ensurePathtraceRuntime(ctx, opts = {}) {
  if (ctx.ptRuntime && ctx.nativeDevice) return ctx.ptRuntime;
  const mod = await loadRuntimeMod(opts.runtime);
  let rt;
  try {
    rt = await mod.resolvePathtrace({ env: ctx.env || process.env, cwd: ROOT });
  } catch (e) {
    throw new FilmError(EXIT.ENV, e?.code || 'pathtrace-missing', e?.message || '找不到光追运行时 threert-render',
      e?.hint || '把光追运行时装进默认缓存 ~/.cache/beiming/pathtrace/<version>/，或设 BEIMING_PT_BIN 指向 threert-render 可执行文件');
  }
  let info = opts.gpuInfo || null;
  if (!info) {
    const r = await ctx.exec(rt.exe, ['info'], { label: '光追运行时设备探测（threert-render info）', quiet: true, timeoutSec: 30, sweep: false });
    try { info = JSON.parse(String(r.stdout || '').trim()); } catch { info = { adapter: String(r.stdout || '').trim() || 'Unknown GPU', backend: 'wgpu', hwrt: false }; }
  }
  const adapter = info.adapter || 'Unknown GPU';
  const software = info.device_type === 'Cpu' || SOFTWARE_RE.test(adapter);
  if (software) {
    const msg = `光追运行时落到了软件渲染（${adapter}）：正式出片与关键帧要求硬件 GPU`;
    if ((ctx.opts?.gpu ?? 'required') === 'required') {
      ctx.fail(EXIT.ENV, 'software-render', msg, '检查 NVIDIA Vulkan / Apple Metal 驱动是否可用；仅在 CI 冒烟时加 --gpu software-ok');
    }
    ctx.warn('software-render', msg);
    ctx.gpu = adapter;
  }
  const backendLabel = `wgpu / ${info.backend || 'GPU'} (ThreeRT${info.hwrt ? ', HWRT' : ''})`;
  ctx.ptRuntime = rt;
  ctx.nativeDevice = { device: adapter, backend: backendLabel, hwrt: !!info.hwrt, oidn: !!rt.oidn, software };
  return rt;
}

function effectiveFilmJson(ctx) {
  if (ctx.filmEffective?.path && fs.existsSync(ctx.filmEffective.path)) {
    const eff = tryReadFilmDocument(ctx.filmEffective.path);
    if (eff) return eff.value;
  }
  return ctx.film.raw;
}

export function resolvePathtraceConfig(film, shots, kind) {
  const pt = film.pathtrace || film.raw?.pathtrace || {};
  const seed = Number.isInteger(pt.seed) ? pt.seed : 42;
  const denoise = pt.denoise || 'auto';
  const isAnimatic = kind === 'animatic';
  const preset = isAnimatic ? 'preview' : (pt.preset || 'cinematic');
  const baseSpp = isAnimatic ? (pt.animaticSpp || 4) : (pt.spp || 32);
  const shotSpp = isAnimatic ? {} : (pt.shotSpp && typeof pt.shotSpp === 'object' ? pt.shotSpp : {});
  const sppForFrame = f => {
    if (!isAnimatic) {
      const s = shots.find(x => !x.implicit && f >= x.in && f < x.out);
      if (s && Number.isInteger(shotSpp[s.id]) && shotSpp[s.id] > 0) return shotSpp[s.id];
    }
    return baseSpp;
  };
  return { preset, baseSpp, shotSpp, denoise, seed, overlay: pt.overlay || 'none', sppForFrame };
}

function preparePresetsDir(rt, denoise, workDir, ctx) {
  if (denoise === 'oidn' && !rt.oidn && ctx?.warn) {
    ctx.warn('denoise-oidn-unavailable', '当前光追运行时未编译 OIDN，已按 auto 回退到内置小波降噪');
  }
  if (denoise !== 'none') return { dir: rt.presetsDir, effectiveDenoise: denoise === 'oidn' && !rt.oidn ? 'wavelet' : denoise };
  const custom = path.join(workDir, 'presets-nodenoise');
  fs.mkdirSync(custom, { recursive: true });
  for (const name of fs.existsSync(rt.presetsDir) ? fs.readdirSync(rt.presetsDir) : []) {
    if (!name.endsWith('.json')) continue;
    const raw = JSON.parse(fs.readFileSync(path.join(rt.presetsDir, name), 'utf8'));
    if (raw.native && typeof raw.native === 'object') raw.native.denoise = false;
    fs.writeFileSync(path.join(custom, name), JSON.stringify(raw, null, 2) + '\n');
  }
  return { dir: custom, effectiveDenoise: 'none' };
}

export function ptFrameCacheDir(outRoot, sceneKey, { keep = 4 } = {}) {
  const base = path.join(outRoot, 'cache', 'pt-frames');
  const dir = path.join(base, sceneKey);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const now = new Date();
    fs.utimesSync(dir, now, now);
    const others = fs.readdirSync(base).filter(n => n !== sceneKey)
      .map(n => ({ p: path.join(base, n), t: fs.statSync(path.join(base, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const o of others.slice(Math.max(0, keep - 1))) fs.rmSync(o.p, { recursive: true, force: true });
  } catch { /* 清理失败不影响本次运行 */ }
  return dir;
}

function readSppManifest(cacheDir) {
  try { return JSON.parse(fs.readFileSync(path.join(cacheDir, 'spp.json'), 'utf8')) || {}; } catch { return {}; }
}

function writeSppManifest(cacheDir, map) {
  atomicWriteFileSync(path.join(cacheDir, 'spp.json'), JSON.stringify(map) + '\n');
}

// 图真正写到盘上才能记进清单，否则断电后清单说有、图却是坏的
function flushToDisk(file) {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// 把新渲的帧换进缓存。同一帧会换采样数：先从清单里划掉再换图，中途停掉时顶多多渲几帧，不会把新图当成原来采样数的
function storeFrames(cacheDir, sppMap, jobs) {
  const slots = jobs.map(j => (j._contrastFrame === undefined
    ? { key: String(j._frame), name: ptFrameName(j._frame), job: j }
    : { key: `off:${j._contrastFrame}`, name: `off_${pad6(j._contrastFrame)}.png`, job: j }));
  for (const { key } of slots) delete sppMap[key];
  writeSppManifest(cacheDir, sppMap);
  for (const { key, name, job } of slots) {
    const cached = path.join(cacheDir, name);
    linkOrCopy(job.out, cached);
    flushToDisk(cached);
    sppMap[key] = job.spp;
  }
  writeSppManifest(cacheDir, sppMap);
}

// 与 tools/qa/checks/texts.mjs 的 pickFrame 同口径：挑每条文字峰值不透明度的代表帧，用来渲一张关掉文字的对照帧量 WCAG 对比度
function pickContrastFrames(textsPath) {
  if (!textsPath || !fs.existsSync(textsPath)) return [];
  let doc;
  try { doc = JSON.parse(fs.readFileSync(textsPath, 'utf8')); } catch { return []; }
  const tracks = new Map();
  for (const fr of Array.isArray(doc?.frames) ? doc.frames : []) {
    if (!Number.isInteger(fr?.frame)) continue;
    for (const it of Array.isArray(fr.items) ? fr.items : []) {
      if (!it || typeof it !== 'object' || !it.text) continue;
      const alpha = Number.isFinite(it.alpha) ? it.alpha : 1;
      if (alpha <= 0.02) continue;
      const key = `${it.id ?? it.text}\u0000${it.text}`;
      let list = tracks.get(key);
      if (!list) { list = []; tracks.set(key, list); }
      list.push({ frame: fr.frame, alpha });
    }
  }
  const picked = new Set();
  for (const list of tracks.values()) {
    const top = Math.max(...list.map(x => x.alpha));
    const best = list.filter(x => x.alpha >= top - 1e-6).map(x => x.frame).sort((a, b) => a - b);
    if (best.length) picked.add(best[Math.floor(best.length / 2)]);
  }
  return [...picked].sort((a, b) => a - b);
}

// 自写的着色代码有语法错时，渲染程序把它们全部去掉、照样画、照样应答成功，只在错误输出里说这一句
const DROPPED = /functions do not compile, so it is drawn without them: (?:.*?\berror: )?(?:chars [\d.]+: )?(.+?)(?:, expected .*)?$/;
const STDERR_SETTLE_MS = 30;
const DROPPED_DRAIN_MS = 60;

/** 一帧里算太久怎么办：渲染时的报错和 film check 的提醒说同一句 */
export const FRAME_TIME = '每帧只给 50 毫秒，它跑场景代码又常比 film check 量到的慢几倍。逐点算的大网格先在外面算好，存成带骨骼动画的 GLB，渲染时只播放；不随时间变的放到开头算一次';

// 原话是英文的几种常见错，后面补一句是什么、怎么改
const MEANS = [
  [/parameters exceed \d+ vec4/, '这种材质的参数超过 8 格了：两到四个数的一组占一格，单个数每四个占一格，减掉几个'],
  [/redefinition of `/, '这个名字已经有人用了（别的自写材质、自带材质里的小函数）：改个名，比如前面加上材质名'],
  [/is invalid.*m\.mp\[\d+\](?!\.)/, '写成数组的参数取出来是四个数：当颜色、坐标用要写成 $名字.xyz'],
  [/\binterrupted\b/, `这一帧的场景代码跑得太久，被渲染程序掐断了：${FRAME_TIME}`],
  [/invalid type: .+, expected /, '有一项设置写成了别的类型：expected 后面是它要的，f32 是一个数字，struct 是 { … } 这样一组'],
];
export function pathtraceReason(text) {
  const reason = rawReason(text), means = MEANS.find(([re]) => re.test(reason ?? ''))?.[1];
  return means ? `${reason}。${means}` : reason;
}

// 渲染程序的报错里取真正的那一行：着色代码编译错误取 parsing / validation error 那几行，脚本错误去掉调用栈。
// 崩掉时最后一行永远是「run with RUST_BACKTRACE=1」，原因在前面
function rawReason(text) {
  const lines = String(text || '').split(/\r\n?|\n/).map(l => l.trim()).filter(Boolean);
  const syntax = lines.map(l => DROPPED.exec(l)?.[1]).find(Boolean);
  const shader = syntax ? `自写的着色代码有语法错：${syntax}` : lines.find(l => /(parsing|validation) error:/i.test(l) && !/^wgpu error/i.test(l));
  if (shader) {
    // 源码片段里带行号的是代码，出错的是下面画了 ^ 的那一行；类型错误的原因写在最后的「= …」里
    let last = null, source = null;
    for (const l of lines) {
      const code = /^\d+\s*[│|][│╭╰─\s]*(.+)/.exec(l)?.[1];
      if (code) last = code;
      else if (last && !source && l.includes('^') && !l.includes('╰')) source = last;
    }
    source ??= last;
    const why = lines.map(l => /^= (?!note:)(.+)/.exec(l)?.[1]).find(Boolean)?.replace(/^The type of .* doesn't match the type stored in .*/, '等号两边的类型不一样，颜色、法线要写成 vec3<f32>(…)，粗糙度、金属度是一个小数');
    return `${shader}${why ? `：${why}` : ''}${source ? `（出错的那一行：${source}${syntax ? '；也可能是它上一行少了分号或括号' : ''}）` : ''}`;
  }
  const panic = lines.findIndex(l => l.includes('panicked at '));
  if (panic >= 0) return lines.slice(panic + 1).filter(l => !/^(note:|at )/.test(l)).slice(0, 4).join(' ') || null;
  return lines.find(l => !/^at /.test(l)) || null;
}

// 从 threert-render serve 单帧应答提取显卡时间（毫秒，口径见 engine/render/README.md「显卡秒的口径」）：
// 只计 GPU 追踪（trace_ms）+ 像素读回（readback_ms，如有）+ 辅助层（aux_ms，如有），
// 排除 gpu_init_ms、script_ms、load_ms、bvh_ms、denoise_ms、post_ms、encode_ms。缺 trace_ms 或字段异常一律返回 null（不凑数）。
export function pathtraceFrameMs(msg) {
  const t = msg?.stats?.timings_ms;
  if (!t || typeof t !== 'object') return null;
  const trace = t.trace_ms;
  if (!(typeof trace === 'number' && Number.isFinite(trace) && trace >= 0)) return null;
  const readback = t.readback_ms;
  if (readback !== undefined && !(typeof readback === 'number' && Number.isFinite(readback) && readback >= 0)) return null;
  const aux = t.aux_ms;
  if (aux !== undefined && !(typeof aux === 'number' && Number.isFinite(aux) && aux >= 0)) return null;
  const sum = trace + (readback ?? 0) + (aux ?? 0);
  if (!Number.isFinite(sum) || sum < 0) return null;
  return sum;
}

async function runServeJobs(ctx, rt, presetsDir, jobs, label, { usageFile = null, meteredIds = null, onFrame = null, onDropped = null, onStopped = null } = {}) {
  if (!jobs.length) return { adapter: ctx.nativeDevice?.device || null, traceMs: 0, jobs: 0 };
  // 作业标记：每次 serve 换一个随机串，只写进这一次 stdin 的载荷，不进 bundle、不进缓存钥匙。场景入口的 set 钩子（engine/pathtrace/index.js）
  // 把它原样写到错误输出，和后面的着色编译错同一条管、同一个线程按写入顺序到；只认本次随机串、本次作业号的行，场景代码见不到这个串，伪造不了
  const jobNonce = randomBytes(16).toString('hex');
  const jobIndex = new Map(jobs.map((j, i) => [j.id, i]));
  const jobMarker = new RegExp(String.raw`^\[game\] \[beiming-job:${jobNonce}:(\d{1,10})\]$`);
  const input = jobs.map(j => JSON.stringify({ ...j, state: { ...j.state, __beimingServeJob: `${jobNonce}:${j.id}` } })).join('\n') + '\n';
  const timeoutSec = ctx.opts?.timeout || Math.max(300, jobs.length * 45);
  // 仅成片帧计入账本；机器 QA 对照帧（state.hideTexts = true）通过 meteredIds 排除，遵守 engine/render/README.md 排除机器 QA 口径
  const meterIds = meteredIds ? new Set(meteredIds) : new Set(jobs.map(j => j.id));
  const seenMeterIds = new Set();
  const results = new Map();
  const pendingReplies = new Map();
  let adapter = null, traceMs = 0, completedGpuMs = 0, completedFrames = 0;
  let readySeen = false, timingInvalid = false, overflowed = false, frozen = false, finalized = false, firstJobError = null, dropped = null;
  let droppedTimer = null, droppedStopFn = null, droppedCaretSeen = false, stderrIndex = -1;   // stderrIndex：错误输出上最近一个有效标记的作业下标
  const clearDroppedTimer = () => { if (droppedTimer !== null) { clearTimeout(droppedTimer); droppedTimer = null; } };
  const clearPendingReplies = () => {
    for (const e of pendingReplies.values()) { if (e.timer !== null) clearTimeout(e.timer); if (e.imm !== null) clearImmediate(e.imm); }
    pendingReplies.clear();
  };
  const meterReply = msg => {
    if (!meterIds.has(msg.id) || seenMeterIds.has(msg.id)) return;
    seenMeterIds.add(msg.id);
    const ms = pathtraceFrameMs(msg);
    if (ms === null) timingInvalid = true;
    else {
      const nextMs = completedGpuMs + ms, nextFrames = completedFrames + 1;
      if (!Number.isFinite(nextMs) || !Number.isSafeInteger(nextFrames)) overflowed = true;
      else { completedGpuMs = nextMs; completedFrames = nextFrames; traceMs += Number(msg.stats?.timings_ms?.trace_ms || 0); }
    }
  };
  const commitReply = msg => {
    if (dropped) return;
    results.set(msg.id, msg);
    if (msg.ok) onFrame?.(msg.id);
    readySeen = true;
    meterReply(msg);
  };
  // 认出了出错的作业以后重数：已核验的只有排在它前面、成功应答了的帧；它自己和后面的哪怕应答早到、过了 settle 窗口入了账，也撤回
  const recountBefore = index => {
    seenMeterIds.clear();
    completedGpuMs = 0; completedFrames = 0; traceMs = 0; timingInvalid = false; overflowed = false;
    for (const j of jobs.slice(0, index)) { const msg = results.get(j.id); if (msg?.ok === true) meterReply(msg); }
  };
  const flushPendingReplies = () => {
    const entries = [...pendingReplies.values()];
    clearPendingReplies();
    for (const e of entries) commitReply(e.msg);
  };
  const settleReplies = () => {
    clearDroppedTimer();
    if (!dropped) flushPendingReplies();
    else clearPendingReplies();
  };
  const writeUsage = usage => {
    if (!usageFile) return;
    try { writeUsageFile(usageFile, { schemaVersion: 1, command: 'pathtrace serve', usage }); } catch { /* 写不了按不完整处理 */ }
  };
  const verifiedSubtotal = () => {
    if (overflowed) return null;
    const sec = +(completedGpuMs / 1000).toFixed(3);
    if (!Number.isFinite(sec) || sec < 0 || !Number.isSafeInteger(completedFrames) || completedFrames < 0) return null;
    return { gpuSeconds: sec, renderedFrames: completedFrames };
  };
  // 绝不把无分段计时的墙钟直接入账：在途帧或某帧缺 timings_ms 时只保全其余已核验帧小计并将本轮标缺口进待补账
  const buildUsage = final => {
    if (overflowed) return { gpuSeconds: null, renderedFrames: null, final, unmetered: 'usage-overflow' };
    const sub = verifiedSubtotal();
    if (!sub) return { gpuSeconds: null, renderedFrames: null, final, unmetered: 'usage-overflow' };
    if (timingInvalid) {
      return { gpuSeconds: null, renderedFrames: null, final, unmetered: 'pathtrace-timings-missing', ...(sub.renderedFrames > 0 && { verified: sub }) };
    }
    if (completedFrames === meterIds.size) return { gpuSeconds: sub.gpuSeconds, renderedFrames: sub.renderedFrames, final };
    if (!readySeen && completedFrames === 0) return { gpuSeconds: 0, renderedFrames: 0, final };
    return { gpuSeconds: null, renderedFrames: null, final, unmetered: 'pathtrace-inflight-unmetered', verified: sub };
  };
  const freeze = () => {
    if (frozen) return;
    frozen = true;
    writeUsage(buildUsage(false));
  };
  const finalize = exited => {
    if (finalized) return;
    freeze();
    if (!exited) { writeUsage(buildUsage(false)); return; }   // 子进程未确认退出：留 final:false 快照，由 session 标 exit-unconfirmed
    finalized = true;
    writeUsage(buildUsage(true));
  };
  if (usageFile) {
    writeUsage({ gpuSeconds: 0, renderedFrames: 0, final: false });
    addUsageRecord(ctx, usageFile);
  }
  // 去掉自写着色代码照样画出来的图是错的：当场停，一张也不收。
  // 出错的是哪一帧看错误输出上的作业标记。没有标记可认的旧路径才按 30ms settle 窗口猜，猜不准是它的边界
  const onStderrLine = (line, stopNow) => {
    const marked = jobMarker.exec(line);
    if (marked) {
      if (!dropped) stderrIndex = jobIndex.get(Number(marked[1])) ?? stderrIndex;
      return;
    }
    if (!dropped) {
      if (!DROPPED.test(line)) return;
      let failedJob;
      if (stderrIndex >= 0) {
        // 排在出错作业前面的帧一定早画完了，攒着的应答照常入账
        for (const e of pendingReplies.values()) if ((jobIndex.get(e.msg.id) ?? jobs.length) < stderrIndex) commitReply(e.msg);
        clearPendingReplies();
        recountBefore(stderrIndex);
        failedJob = jobs[stderrIndex];
      } else {
        // settle 窗口里攒着的应答不能一刀切丢：后面已有更晚的帧应答过，那些是早先画完的帧，照常入账，出错的是再往后那一帧；
        // 只剩一条时应答与本帧那句话孰先孰后分不清（IOCP 乱序），仍不入账，归因到它
        const window = [...pendingReplies.values()];
        const suspect = window.length === 1 ? window[0] : null;
        clearPendingReplies();
        for (const e of window) if (e !== suspect) commitReply(e.msg);
        failedJob = jobs.find(j => !results.has(j.id)) ?? jobs.at(-1);
      }
      dropped = { job: failedJob, lines: [] };
      onDropped?.();
      droppedStopFn = stopNow ?? null;
      droppedTimer = setTimeout(() => { droppedTimer = null; droppedStopFn?.(); }, DROPPED_DRAIN_MS);
      droppedTimer.unref?.();
    }
    dropped.lines.push(line);
    freeze();
    if (/^\s*\d+\s*[│|]/.test(line)) droppedCaretSeen = true;
    if (droppedCaretSeen && line.includes('^') && !line.includes('╰')) { clearDroppedTimer(); stopNow?.(); }   // 等 ^ 指示行收齐再停，源码片段才不被截断
  };
  const onStdoutLine = (raw, stopNow) => {
    const line = String(raw || '').trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.ready && msg.adapter) adapter = msg.adapter;
    if (msg.ready && !frozen && !readySeen) readySeen = true;
    if (msg.id === undefined) return;
    // 报错已由 stderr 作业标记锁定在 stderrIndex，排在它前面的作业必然早已渲染完成；
    // 若双管乱序或流排空让它的 stdout 应答在 dropped/frozen 之后才读到，仍须补记进 results 与已核验用量，但不调 onFrame 写缓存
    if (dropped) {
      const idx = jobIndex.get(msg.id);
      if (stderrIndex >= 0 && idx !== undefined && idx < stderrIndex && msg.ok === true && !results.has(msg.id)) {
        results.set(msg.id, msg);
        recountBefore(stderrIndex);
        writeUsage(buildUsage(finalized));
      }
      return;
    }
    if (frozen) return;   // 停止/失败后清理期间晚到的应答一律不记，那几帧也不进缓存：下次重渲，用量才对得上
    if (msg.ok === false) {
      flushPendingReplies();
      results.set(msg.id, msg);
      firstJobError ??= { msg, line };
      freeze();
      stopNow?.();
      return;
    }
    // Windows IOCP 下 stdout 与 stderr 分属两条独立管道，同一帧的错误输出可能晚几个 tick 才读到：
    // 先在 settle 窗口内暂存应答再入账，没有作业标记的旧路径靠这个窗口归因，不至于把出错帧提前标为已完成而错归因到下一帧
    if (pendingReplies.has(msg.id)) {
      const prev = pendingReplies.get(msg.id);
      if (prev.timer !== null) clearTimeout(prev.timer);
      if (prev.imm !== null) clearImmediate(prev.imm);
    }
    const entry = { msg, timer: null, imm: null };
    pendingReplies.set(msg.id, entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (dropped) { pendingReplies.delete(msg.id); return; }
      entry.imm = setImmediate(() => { entry.imm = null; pendingReplies.delete(msg.id); commitReply(msg); });
    }, STDERR_SETTLE_MS);
    entry.timer.unref?.();
  };

  // 任务号对到帧号；崩掉时没有应答，出事的是第一个还没应答的任务
  const failJob = (job, reason) => ctx.fail(EXIT.RUN, 'pathtrace-job-failed', `光追第 ${job?.seq ?? '?'} 帧渲不出来：${reason}`,
    ctx.currentStep ? `完整输出见 ${ctx.relLog(ctx.currentStep)}` : null);
  const failDropped = () => failJob(dropped.job, pathtraceReason(dropped.lines.join('\n')));
  const failReply = () => failJob(jobs.find(j => j.id === firstJobError.msg.id), pathtraceReason(firstJobError.msg.error) || firstJobError.line.slice(0, 200));

  if (ctx.signal?.aborted) {
    finalize(true);
    throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('路径追踪已中止');
  }
  let r;
  try {
    r = await ctx.exec(rt.exe, ['serve', '--presets', presetsDir], {
      label, input, quiet: true, timeoutSec, stallSec: ctx.opts?.stall || 600,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      onStdoutLine, onStderrLine,
      onStop: () => freeze(),
      onStopped: res => { settleReplies(); finalize(Boolean(res?.exited)); onStopped?.(); },
    });
    settleReplies();
  } catch (e) {
    settleReplies();
    finalize(e?.details?.exited !== false);
    if (dropped) failDropped();
    if (firstJobError) failReply();
    const crash = e?.short === 'step-failed' && e.details?.stderr?.includes('panicked at ') ? pathtraceReason(e.details.stderr) : null;
    if (crash) failJob(jobs.find(j => !results.has(j.id)), crash);
    throw e;
  } finally {
    clearDroppedTimer();
    clearPendingReplies();
  }
  if (ctx.signal?.aborted) {
    finalize(r?.exited !== false);
    throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('路径追踪已中止');
  }
  // 兜底：测试若注入不转发 onStdoutLine 的自定义 ctx.exec，按 r.stdout 逐行补解析
  if (!readySeen && seenMeterIds.size === 0 && r?.stdout) {
    for (const line of String(r.stdout).split(/\r?\n/)) onStdoutLine(line);
    settleReplies();
  }
  if (dropped || firstJobError) {
    finalize(r?.exited !== false);
    if (dropped) failDropped();
    failReply();
  }
  if (completedFrames !== meterIds.size) timingInvalid = true;
  finalize(r?.exited !== false);
  for (const j of jobs) {
    if (!fs.existsSync(j.out)) {
      ctx.fail(EXIT.RUN, 'pathtrace-frame-missing', `threert-render 没有写出帧图 ${path.basename(j.out)}`,
        ctx.currentStep ? `完整输出见 ${ctx.relLog(ctx.currentStep)}` : null);
    }
  }
  return { adapter, traceMs, jobs: jobs.length, results };
}

// 要从头跑的片子（bundle.mjs 的 inspectScene）：渲染程序只对收到任务的帧执行场景代码，跳过的帧里发生的出生、推力、速度就丢了。
// 这里在要出的帧之间按顺序补上被跳过的帧，64×36、1 采样，写进 scratch 里的一张临时图：不进缓存、不计用量、不算渲了几帧
function warmupJobs(jobs, scratchDir, fps) {
  if (!jobs.length) return [];
  const have = new Set(jobs.map(j => j.seq));
  const { _frame, _contrastFrame, ...base } = jobs[0];   // 除了帧号、采样、画幅、输出，别的都和要出的帧一样
  const last = Math.max(...have);
  const out = path.join(scratchDir, 'warm.png');
  return Array.from({ length: last + 1 }, (_, f) => f).filter(f => !have.has(f)).map(f => ({
    ...base, id: 1e7 + f, state: { frame: f }, seq: f, time: f / fps, spp: 1, width: 64, height: 36, out,
  }));
}

// 渲帧并写进缓存。每隔几秒存一批，停下或出错时把渲好的也存上：下次只渲剩下的，断电、强杀顶多丢最后几秒
async function renderIntoCache(ctx, rt, presetsDir, cacheDir, sppMap, jobs, label, { warmupDir = null, ...opts }) {
  const byId = new Map(jobs.map(j => [j.id, j]));
  let done = [], savedAt = -Infinity;
  const save = () => {
    savedAt = performance.now();
    if (done.length) storeFrames(cacheDir, sppMap, done);
    done = [];
  };
  const trySave = () => { try { save(); } catch { /* 正常渲完时最后还会再存一次，还不行就在那里报 */ } };
  // 去掉自写着色代码画出来的图不能留。那句话和应答走两条管子，图可能已经先存进去了。
  // 这份场景存过的都删：代码不改就渲不成，改了钥匙就变，留着也用不上。先删清单：半路被强杀，剩下的图也没人认
  const onDropped = () => {
    done = [];
    for (const name of ['spp.json', ...fs.readdirSync(cacheDir)]) {
      try { fs.unlinkSync(path.join(cacheDir, name)); } catch { /* 清单和图有一样不在，就不会再用 */ }
    }
  };
  const onFrame = id => {
    if (byId.has(id)) done.push(byId.get(id));
    byId.delete(id);
    if (performance.now() - savedAt >= 5000) trySave();
  };
  let wire = jobs.map(({ _frame, _contrastFrame, ...clean }) => clean);
  // warmupDir 有值 = 要从头跑：同一帧只执行一次、帧号从小到大
  if (warmupDir) {
    const warm = warmupJobs(jobs, warmupDir, ctx.fps);
    if (warm.length) ctx.log(`  这部片的画面依赖前面的帧：先从第 0 帧起补跑 ${warm.length} 帧（模型多的场景大约每 100 帧 50 秒）`);
    wire = [...wire, ...warm].sort((a, b) => a.seq - b.seq);
  }
  let stats;
  try {
    stats = await runServeJobs(ctx, rt, presetsDir, wire, label, { ...opts, onFrame, onDropped, onStopped: trySave });   // 按 Ctrl+C 时子进程一停命令就退出，等不到下面的 catch
  } catch (e) {
    trySave();
    throw e;
  }
  done.push(...byId.values());   // 图都在（runServeJobs 查过），只是没等到应答的
  save();
  return stats;
}

export function createPreflightStep(opts = {}) {
  return {
    id: 'preflight', title: '光追运行时与设备预检（engine/pathtrace/runtime.mjs）',
    async run(ctx) {
      const rt = await ensurePathtraceRuntime(ctx, opts);
      return {
        version: rt.version, exe: rt.exe, verified: rt.verified, oidn: rt.oidn,
        device: ctx.nativeDevice.device, backend: ctx.nativeDevice.backend, hwrt: ctx.nativeDevice.hwrt,
      };
    },
  };
}

// stills / animatic / build 合成一条；逐条的在 film check 里
function warnNoEffect(ctx, noEffect) {
  if (!noEffect?.length) return;
  ctx.warn('pathtrace-no-effect', `有 ${noEffect.length} 样设置，渲染程序没照写的画：${noEffect.slice(0, 3).map(n => n.what).join('、')}${noEffect.length > 3 ? ' 等' : ''}（全部见 beiming film check）`);
}

export function createBundleStep(opts = {}) {
  return {
    id: 'bundle', title: '场景打包与帧探针（engine/pathtrace/bundle.mjs）',
    restored: (ctx, meta) => warnNoEffect(ctx, meta?.noEffect),
    key: async ctx => {
      const rt = await ensurePathtraceRuntime(ctx, opts);
      return ctx.hashJson({
        step: 'pt-bundle@1',
        film: ctx.hashTree(ctx.film.dir, { exclude: ['out', 'media', 'review', 'events.json', 'timeline.json'], film: true }),
        enginePt: fs.existsSync(path.join(ROOT, 'engine/pathtrace')) ? ctx.hashTree(path.join(ROOT, 'engine/pathtrace')) : null,
        runtimeVersion: rt.version,
        titleFont: titleFont(ctx.film)?.sha256,
        width: ctx.width, height: ctx.height, fps: ctx.fps, frames: ctx.frames,
      });
    },
    outputs: () => ({ bundle: 'work/scene.bundle.js', events: 'events.json', timeline: 'timeline.json', texts: 'work/texts.json' }),
    async run(ctx) {
      const rt = await ensurePathtraceRuntime(ctx, opts);
      const { bundlePathtraceFilm } = await loadBundleMod(opts.bundler);
      const outBundle = path.join(ctx.run.work, 'scene.bundle.js');
      let res;
      try {
        res = await bundlePathtraceFilm({
          filmDir: ctx.film.dir,
          entry: ctx.film.entry || 'scene.ts',
          outBundle,
          probeOut: ctx.run.dir,
          film: effectiveFilmJson(ctx),
          width: ctx.width,
          height: ctx.height,
          fps: ctx.fps,
          sdkDir: rt.sdkDir,
          presetsDir: rt.presetsDir,
          titleFont: titleFont(ctx.film),
          env: ctx.env,
        });
      } catch (e) {
        const code = e?.exitCode === EXIT.ENV ? EXIT.ENV : e?.exitCode === EXIT.USAGE ? EXIT.USAGE : (e?.exitCode || EXIT.CONTRACT);
        throw new FilmError(code, e?.code || 'pathtrace-bundle-failed', `光追场景打包或探测失败：${e?.message || e}`, e?.hint || null);
      }
      if (res.frameCount !== ctx.frames) {
        ctx.fail(EXIT.CONTRACT, 'pathtrace-frames-mismatch', `光追打包探测帧数 ${res.frameCount} 与本次规格 ${ctx.frames} 不一致`, '检查 film.json 的 output.frameCount');
      }
      warnNoEffect(ctx, res.noEffect);
      return {
        bundleSha256: res.bundleSha256, frameCount: res.frameCount, fps: res.fps,
        width: res.width, height: res.height,
        ...(res.noEffect?.length && { noEffect: res.noEffect }),
      };
    },
  };
}

// 渲染程序执行、帧缓存认的都是 work/scene.render.js：打包出来的场景包去掉渲这些帧时没读过的采样数
async function writeRenderBundle(ctx, frames) {
  const { dropUnreadSampling } = await loadBundleMod();
  const file = path.join(ctx.run.work, 'scene.render.js');
  const { code, fromStart } = await dropUnreadSampling(ctx.art.bundle || path.join(ctx.run.work, 'scene.bundle.js'), frames);
  fs.writeFileSync(file, code);
  return { file, fromStart };
}

// fromStart 的标记只给要从头跑的片子加：以前没补帧存下的错图不再拿来用，别的片子钥匙不变
function computeSceneKey(ctx, rt, bundlePath, cfg, effectiveDenoise, fromStart) {
  const assetsDir = path.join(ctx.film.dir, 'assets');
  return ctx.hashJson({
    step: 'pt-frames@1',
    bundle: ctx.fileHash(bundlePath),
    assets: fs.existsSync(assetsDir) ? ctx.hashTree(assetsDir) : null,
    declaredAssets: ctx.film.raw?.assets || null,
    binarySha256: rt.binarySha256,
    presets: rt.presetsDir && fs.existsSync(rt.presetsDir) ? ctx.hashTree(rt.presetsDir) : null,
    width: ctx.width, height: ctx.height, fps: ctx.fps,
    seed: cfg.seed, preset: cfg.preset, denoise: effectiveDenoise,
    ...(fromStart && { fromStart: 1 }),
  });
}

export function createPathtraceStep(opts = {}) {
  return {
    id: 'pathtrace', title: '逐帧物理路径追踪与编码（threert-render serve + FFmpeg）',
    parallelGroup: 'audio-video',
    parallelBranch: 'video',
    key: async ctx => {
      const rt = await ensurePathtraceRuntime(ctx, opts);
      const cfg = resolvePathtraceConfig(ctx.film, ctx.shots, ctx.kind);
      const effDenoise = cfg.denoise === 'oidn' && !rt.oidn ? 'wavelet' : cfg.denoise;
      const perFrameSpp = Array.from({ length: ctx.frames }, (_, f) => cfg.sppForFrame(f));
      const { inspectScene } = await loadBundleMod();
      const { fromStart } = await inspectScene(ctx.art.bundle);
      return ctx.hashJson({
        step: 'pt-video@1',
        scene: computeSceneKey(ctx, rt, ctx.art.bundle, cfg, effDenoise, fromStart),
        spp: perFrameSpp,
        kind: ctx.kind,
        ffmpeg: ctx.tools.ffmpeg,
        ...(ctx.opts?.encoder && ctx.opts.encoder !== 'x264' ? { encoder: ctx.opts.encoder } : {}),
      });
    },
    outputs: ctx => ({ video: 'work/video.mp4', contrast: listRel(ctx.run.dir, 'work/contrast') }),
    restored: (ctx, meta) => {
      if (meta?.device) ctx.nativeDevice = meta.device;
    },
    async run(ctx) {
      if (ctx.signal?.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('路径追踪已中止');
      const rt = await ensurePathtraceRuntime(ctx, opts);
      const { file: bundlePath, fromStart } = await writeRenderBundle(ctx, Array(ctx.frames).keys());
      const cfg = resolvePathtraceConfig(ctx.film, ctx.shots, ctx.kind);
      const { dir: presetsDir, effectiveDenoise } = preparePresetsDir(rt, cfg.denoise, ctx.run.work, ctx);
      const sceneKey = computeSceneKey(ctx, rt, bundlePath, cfg, effectiveDenoise, fromStart);
      const cacheDir = ptFrameCacheDir(ctx.outRoot, sceneKey);
      const sppMap = ctx.opts?.noCache ? {} : readSppManifest(cacheDir);
      const framesDir = path.join(ctx.run.work, 'frames');
      fs.mkdirSync(framesDir, { recursive: true });
      const jobs = [];
      let reused = 0;
      const contrastFrames = ctx.kind === 'build' ? pickContrastFrames(ctx.art.texts || path.join(ctx.run.work, 'texts.json')) : [];
      const contrastDir = path.join(ctx.run.work, 'contrast');
      const contrastJobs = [];
      let serveStats = { adapter: null, traceMs: 0 };
      const outVideo = path.join(ctx.run.work, 'video.mp4');
      const useNvenc = ctx.opts?.encoder === 'nvenc';
      const crf = ctx.kind === 'animatic' ? 20 : 14;
      const cq = ctx.kind === 'animatic' ? 22 : 18;
      const vCodec = useNvenc
        ? ['-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', '-cq', String(cq), '-b:v', '0', '-profile:v', 'high', '-level:v', '4.1']
        : ['-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-profile:v', 'high', '-level:v', '4.1', '-x264-params', 'ref=4'];
      try {
        for (let f = 0; f < ctx.frames; f++) {
          const name = ptFrameName(f);
          const frameSpp = cfg.sppForFrame(f);
          const cached = path.join(cacheDir, name);
          const dest = path.join(framesDir, name);
          if (!ctx.opts?.noCache && sppMap[String(f)] === frameSpp && fs.existsSync(cached)) {
            linkOrCopy(cached, dest);
            reused++;
          } else {
            jobs.push({
              id: f + 1,
              game: bundlePath,
              assets: ctx.film.dir,
              room: ctx.film.id,
              seed: cfg.seed,
              state: { frame: f },
              seq: f,
              time: f / ctx.fps,
              spp: frameSpp,
              preset: cfg.preset,
              width: ctx.width,
              height: ctx.height,
              out: dest,
              _frame: f,
            });
          }
        }

        // 成片有画面文字时，顺带在同一常驻进程里渲几张关掉文字的对照帧（state.hideTexts = true），供机器 QA 量三维文字对比度
        if (contrastFrames.length) {
          fs.mkdirSync(contrastDir, { recursive: true });
          for (const f of contrastFrames) {
            const offName = `off_${pad6(f)}.png`;
            const cachedOff = path.join(cacheDir, offName);
            const destOff = path.join(contrastDir, offName);
            const frameSpp = cfg.sppForFrame(f);
            if (!ctx.opts?.noCache && sppMap[`off:${f}`] === frameSpp && fs.existsSync(cachedOff)) {
              linkOrCopy(cachedOff, destOff);
            } else {
              contrastJobs.push({
                id: ctx.frames + f + 1,
                game: bundlePath,
                assets: ctx.film.dir,
                room: ctx.film.id,
                seed: cfg.seed,
                state: { frame: f, hideTexts: true },
                seq: f,
                time: f / ctx.fps,
                spp: frameSpp,
                preset: cfg.preset,
                width: ctx.width,
                height: ctx.height,
                out: destOff,
                _contrastFrame: f,
              });
            }
          }
        }

        const allJobs = [...jobs, ...contrastJobs];
        if (allJobs.length) {
          ctx.log(`  路径追踪：新渲 ${jobs.length} 帧${contrastJobs.length ? `（另含文字对照 ${contrastJobs.length} 帧）` : ''}，复用 ${reused} 帧 · preset=${cfg.preset}`);
          const metered = { usageFile: path.join(ctx.run.work, 'pathtrace.usage.json'), meteredIds: new Set(jobs.map(j => j.id)) };
          const render = (list, opts) => renderIntoCache(ctx, rt, presetsDir, cacheDir, sppMap, list, `路径追踪渲染（threert-render serve，${list.length} 张）`, opts);
          if (!fromStart) {
            // 对照帧排在最后、时间倒着走：这类片子场景代码只看当前帧，倒着跑结果一样（inspectScene 就是倒着跑一遍认的）
            serveStats = await render(allJobs, metered);
          } else {
            // 要从头跑的片子倒不回去：对照帧另起一个渲染进程，从第 0 帧重新跑过来
            if (jobs.length) serveStats = await render(jobs, { ...metered, warmupDir: framesDir });
            if (contrastJobs.length) await render(contrastJobs, { meteredIds: new Set(), warmupDir: framesDir });
          }
          if (ctx.signal?.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('路径追踪已中止');
          if (serveStats.adapter && ctx.nativeDevice) ctx.nativeDevice.device = serveStats.adapter;
        } else {
          ctx.log(`  路径追踪：${ctx.frames} 帧全部命中帧缓存（${sceneKey}）`);
        }

        if (ctx.signal?.aborted) throw ctx.signal.reason instanceof Error ? ctx.signal.reason : new Error('路径追踪已中止');
        for (const f of contrastFrames) {
          const srcOn = path.join(framesDir, ptFrameName(f));
          const destOn = path.join(contrastDir, `on_${pad6(f)}.png`);
          if (fs.existsSync(srcOn)) linkOrCopy(srcOn, destOn);
        }

        await ctx.exec(ctx.media.FFMPEG(), [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-framerate', String(ctx.fps),
          '-i', path.join(framesDir, 'f_%06d.png'),
          '-frames:v', String(ctx.frames),
          '-vf', COLOR.png,
          ...vCodec,
          '-r', String(ctx.fps),
          ...TAGS,
          '-movflags', '+faststart',
          outVideo,
        ], { label: '光追 PNG 序列编码（work/video.mp4）', timeoutSec: ctx.opts?.timeout || 1800, quiet: true, ...(ctx.signal ? { signal: ctx.signal } : {}) });
      } finally {
        fs.rmSync(framesDir, { recursive: true, force: true });
      }

      const info = await ctx.media.probe(ctx.exec, outVideo);
      const bad = [];
      if (info.frames !== ctx.frames) bad.push(`帧数 ${info.frames}（应为 ${ctx.frames}）`);
      if (info.width !== ctx.width || info.height !== ctx.height) bad.push(`画幅 ${info.width}×${info.height}（应为 ${ctx.width}×${ctx.height}）`);
      if (Math.abs(info.fps - ctx.fps) > 1e-6) bad.push(`帧率 ${info.fpsRaw}（应为 ${ctx.fps}）`);
      if (bad.length) ctx.fail(EXIT.CONTRACT, 'pathtrace-video-contract', `光追中间件视频与作品描述不符：${bad.join('、')}`, `看 ${ctx.relLog('pathtrace')}`);

      const encoder = ctx.media.encoderInfo(outVideo)
        || (useNvenc ? `h264_nvenc · preset p5 · cq ${cq} High@4.1` : `libx264 CRF ${crf} High@4.1`);
      return {
        sceneKey, preset: cfg.preset, baseSpp: cfg.baseSpp, shotSpp: cfg.shotSpp, denoise: effectiveDenoise, seed: cfg.seed,
        rendered: jobs.length, reused, contrastFrames: contrastFrames.length,
        traceMs: Math.round(serveStats.traceMs),
        frames: info.frames, color: info.color, pixFmt: info.pixFmt,
        encoder, device: ctx.nativeDevice,
      };
    },
  };
}

export function pathtraceSteps({ kind = 'build', runtime = null, bundler = null, gpuInfo = null } = {}) {
  const opts = { runtime, bundler, gpuInfo };
  const preflight = createPreflightStep(opts);
  const bundle = createBundleStep(opts);
  const pathtrace = createPathtraceStep(opts);
  return kind === 'animatic'
    ? [preflight, bundle, mix, pathtrace, preview]
    : [preflight, bundle, mix, cuecheck, pathtrace, mux];
}

export const PATHTRACE_STEP_IDS = {
  build: ['preflight', 'bundle', 'mix', 'cuecheck', 'pathtrace', 'mux'],
  animatic: ['preflight', 'bundle', 'mix', 'pathtrace', 'preview'],
};

/**
 * 供 film stills / film render 渲染选定帧并落进 <outRoot>/cache/pt-frames/<sceneKey>/f_NNNNNN.png，
 * 再硬链接到 destDir/fNNNNNN.png（与 frames.mjs 的清单及 --clip 命名一致）。
 */
export async function renderPathtraceFrames(ctx, frames, destDir, opts = {}) {
  const preflight = createPreflightStep(opts);
  const bundle = createBundleStep(opts);
  const { runSteps } = await import('./pipeline.mjs');
  await runSteps(ctx, [preflight, bundle], { noCache: !!ctx.opts?.noCache });

  const rt = ctx.ptRuntime;
  const { file: bundlePath, fromStart } = await writeRenderBundle(ctx, frames);
  const cfg = resolvePathtraceConfig(ctx.film, ctx.shots, 'build');
  const { dir: presetsDir, effectiveDenoise } = preparePresetsDir(rt, cfg.denoise, ctx.run.work, ctx);
  const sceneKey = computeSceneKey(ctx, rt, bundlePath, cfg, effectiveDenoise, fromStart);
  const cacheDir = ptFrameCacheDir(ctx.outRoot, sceneKey);
  const sppMap = ctx.opts?.noCache ? {} : readSppManifest(cacheDir);
  const scratchDir = path.join(ctx.run.work, 'pt-stills');
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.mkdirSync(destDir, { recursive: true });

  const jobs = [];
  for (const f of frames) {
    const frameSpp = cfg.sppForFrame(f);
    const cached = path.join(cacheDir, ptFrameName(f));
    if (!ctx.opts?.noCache && sppMap[String(f)] === frameSpp && fs.existsSync(cached)) continue;
    jobs.push({
      id: f + 1,
      game: bundlePath,
      assets: ctx.film.dir,
      room: ctx.film.id,
      seed: cfg.seed,
      state: { frame: f },
      seq: f,
      time: f / ctx.fps,
      spp: frameSpp,
      preset: cfg.preset,
      width: ctx.width,
      height: ctx.height,
      out: path.join(scratchDir, ptFrameName(f)),
      _frame: f,
    });
  }

  ctx.currentStep = 'pathtrace-stills';
  const t0 = Date.now();
  try {
    if (jobs.length) {
      const stats = await renderIntoCache(ctx, rt, presetsDir, cacheDir, sppMap, jobs, `光追静帧（threert-render serve，${jobs.length} 张）`,
        { usageFile: path.join(ctx.run.work, 'pathtrace-stills.usage.json'), meteredIds: new Set(jobs.map(j => j.id)), ...(fromStart && { warmupDir: scratchDir }) });
      if (stats.adapter && ctx.nativeDevice) ctx.nativeDevice.device = stats.adapter;
    }
    for (const f of frames) {
      linkOrCopy(path.join(cacheDir, ptFrameName(f)), path.join(destDir, `f${pad6(f)}.png`));
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
  const seconds = +((Date.now() - t0) / 1000).toFixed(2);
  ctx.timing.stills = seconds;
  ctx.steps.push({ id: 'stills', title: '光追静帧（threert-render serve）', status: jobs.length ? 'done' : 'cached', rendered: jobs.length, reused: frames.length - jobs.length, seconds });
  ctx.currentStep = null;
  return { rendered: jobs.length, reused: frames.length - jobs.length, cacheKey: sceneKey, ext: 'png' };
}

/**
 * 供 film check 试渲：给定的帧各渲一张 160×90、1 采样的小图，写进 dir（调用方用完删）。着色代码和渲染程序自己的检查要真出图才跑到。
 * 渲不出来抛 pathtrace-job-failed，消息里是第几帧和原因。
 */
export async function tryRenderPathtrace({ film, rt, bundlePath, fps, frames, dir, exec }) {
  const { dropUnreadSampling } = await loadBundleMod();
  const { code, fromStart } = await dropUnreadSampling(bundlePath, frames);
  const game = path.join(dir, 'scene.render.js');
  fs.writeFileSync(game, code);
  const ctx = {
    env: process.env, opts: {}, fps,
    fail: (exitCode, code_, message, hint) => { throw new FilmError(exitCode, code_, message, hint); },
    exec: (cmd, args, o = {}) => exec(cmd, args, { cwd: ROOT, ...o }),
  };
  const cfg = resolvePathtraceConfig(film, film.shots, 'build');
  const { dir: presetsDir } = preparePresetsDir(rt, cfg.denoise, dir, ctx);
  const jobs = frames.map(f => ({
    id: f + 1, game, assets: film.dir, room: film.id, seed: cfg.seed, state: { frame: f }, seq: f, time: f / fps,
    spp: 1, preset: cfg.preset, width: 160, height: 90, out: path.join(dir, ptFrameName(f)),
  }));
  const wire = fromStart ? [...jobs, ...warmupJobs(jobs, dir, fps)].sort((a, b) => a.seq - b.seq) : jobs;
  await runServeJobs(ctx, rt, presetsDir, wire, 'film check 试渲');
}

/**
 * 供 film plan 试渲 2 帧估算整片路径追踪耗时与磁盘占用（只读：临时目录结束即删）。
 */
export async function planPathtrace({ film, profile, frames, exec, onInterrupt, opts = {} }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'film-pt-plan-'));
  const undo = onInterrupt ? onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true })) : () => {};
  try {
    const warnings = [];
    const fakeCtx = {
      film, width: profile.width, height: profile.height, fps: profile.fps, frames,
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
      opts: { gpu: 'any', ...opts },
      warn: (code, message) => warnings.push({ code, message }),
      fail: (exitCode, code, message, hint) => { throw new FilmError(exitCode, code, message, hint); },
      exec: (cmd, args, o = {}) => exec(cmd, args, { cwd: ROOT, env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp }, quiet: true, ...o }),
    };
    const rt = await ensurePathtraceRuntime(fakeCtx, opts);
    const { bundlePathtraceFilm } = await loadBundleMod(opts.bundler);
    const bundlePath = path.join(tmp, 'scene.bundle.js');
    await bundlePathtraceFilm({
      filmDir: film.dir, entry: film.entry || 'scene.ts', outBundle: bundlePath, probeOut: tmp,
      film: film.raw, width: profile.width, height: profile.height, fps: profile.fps,
      sdkDir: rt.sdkDir, presetsDir: rt.presetsDir, titleFont: titleFont(film), env: fakeCtx.env,
    });
    const shots = film.shots;
    const cfg = resolvePathtraceConfig(film, shots, 'build');
    const { dir: presetsDir } = preparePresetsDir(rt, cfg.denoise, tmp, fakeCtx);
    const sampleFrames = [...new Set([0, Math.floor(frames / 2)].filter(f => f >= 0 && f < frames))];
    const jobs = sampleFrames.map((f, i) => ({
      id: i + 1, game: bundlePath, assets: film.dir, room: film.id, seed: cfg.seed,
      state: { frame: f }, seq: f, time: f / profile.fps, spp: cfg.sppForFrame(f),
      preset: cfg.preset, width: profile.width, height: profile.height, out: path.join(tmp, ptFrameName(f)),
    }));
    const t0 = Date.now();
    await runServeJobs(fakeCtx, rt, presetsDir, jobs, '光追估算试渲');
    const elapsedMs = Math.max(1, Date.now() - t0);
    const sampleBytes = jobs.reduce((s, j) => s + (fs.existsSync(j.out) ? fs.statSync(j.out).size : 0), 0);
    const avgPngBytes = Math.round(sampleBytes / Math.max(1, jobs.length));
    const sampleSppAvg = jobs.reduce((s, j) => s + j.spp, 0) / Math.max(1, jobs.length);
    const totalSpp = Array.from({ length: frames }, (_, f) => cfg.sppForFrame(f)).reduce((a, b) => a + b, 0);
    const perFrameMs = Math.round((elapsedMs / Math.max(1, jobs.length)) * ((totalSpp / Math.max(1, frames)) / Math.max(1, sampleSppAvg)));
    const estSeconds = Math.max(1, Math.round((perFrameMs * frames) / 1000));
    const estOutputBytes = Math.round(frames * avgPngBytes * 0.25);
    const needBytes = Math.round(frames * avgPngBytes * 2.2);
    let freeBytes = null;
    try { const st = fs.statfsSync(film.dir); freeBytes = Number(st.bavail) * Number(st.bsize); } catch { /* 平台不支持时略过 */ }
    if (freeBytes !== null && freeBytes < needBytes * 1.5) {
      throw new FilmError(EXIT.ENV, 'disk-low', `可用磁盘 ${(freeBytes / 2 ** 30).toFixed(1)} GB 小于估算所需的 1.5 倍（${((needBytes * 1.5) / 2 ** 30).toFixed(1)} GB）`,
        '清理旧运行目录或缓存（out/cache/pt-frames/）后再出片');
    }
    return {
      warnings,
      plan: {
        frames, lanes: 1, perLaneFrameMs: perFrameMs, estSeconds, estOutputBytes, needBytes, freeBytes,
        gpu: fakeCtx.nativeDevice?.device || null, software: !!fakeCtx.nativeDevice?.software,
        preset: cfg.preset, baseSpp: cfg.baseSpp,
      },
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    undo();
  }
}
