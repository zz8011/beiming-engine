// 北冥引擎 · 页面型作品（A 北冥风格路线 · WebGL 三渲二、C 北冥代码动画风格 · 86 式）的出片步骤库。
// 由 tools/film（beiming film build|animatic）按 film.json 编排调用；本文件只定义「每一步做什么」，
// 运行目录、缓存、闸门、QA、run.json、联系表与网页版都由 tools/film 负责。所有渲染仍交给现有工具，不重写它们：
//   probe     engine/render/events.mjs   打开页面等 READY：页面契约（render 是函数、DUR 有限正数、round(DUR×fps) = 帧数）、
//                                        GPU 是否落到软件渲染；window.EV → events.json、window.TIMELINE → timeline.json（写进运行目录）
//   mix       film.json 的 audio         script（.py / .sh / .mjs）或 wav；产物 audio/mix.wav（+ stems/、score_onsets.json）
//   cuecheck  engine.audio.cuecheck      film.json 写了 cuecheck 才跑；超差即停（退出码 4）
//   video     engine/render/video.mjs    逐帧 → work/video.mp4；核对帧数、画幅、帧率
//             --renderer offscreen：改由 engine/offscreen/cli.mjs 渲作品目录的 offscreen.mjs（同画幅、帧率、查询串），产物与核对不变
//   mux       engine/render/lib/mux.mjs（渲染器 v2 的 Node 封装，在就用它）或 engine/render/mux.sh → master.mp4；
//             响度线性归一到目标，完整标记的画面逐位复制；无声片补一条静音 AAC
//   preview   （预演）                    画面逐位复制 + 混音或拍点提示音 → animatic.mp4，不做响度归一
// 现有脚本写死的位置（mix.py 读作品目录的 events.json / timeline.json、写 out/mix.wav；cuecheck 读作品目录与 out/）
// 由 ctx.legacy 临时放置、事后还原：运行结束后作品目录与 out/ 下不留这些文件，产物只在 out/<run-id>/。
// 声音脚本另可读环境变量：BEIMING_FILM、BEIMING_RUN、BEIMING_AUDIO_OUT（直接写到这里最好）、BEIMING_EVENTS、BEIMING_TIMELINE、
// BEIMING_DUR、BEIMING_FPS、BEIMING_FRAMES、BEIMING_WIDTH、BEIMING_HEIGHT、BEIMING_PROFILE。
//
//   pageSteps({ kind: 'build' | 'animatic' }) → 步骤数组（tools/film/lib/pipeline.mjs 的格式）
//   node engine/render/build.mjs <影片目录> [--workers 4] [--skip-video] [--json]   旧入口，转调 node tools/film/cli.mjs build
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { filmForPicture } from '../../core/foundation/film-json.mjs';
import { classifyImportSpec, classifyLocalImport, decodeImportPath, filmIncrementalDigest, listStaticImportSpecifiers } from '../production/incremental.js';
import { resolveDaemonTarget } from '../offscreen/daemon.mjs';
import { MASTER_CQ, startEncodeProbe } from '../offscreen/encode.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const R = p => path.join(HERE, p);

// 页面依赖的源码：作品目录（不含产物）+ 页面常用的共享目录；页面目录不是作品目录时（《北冥》样片在仓库根）再加页面源码。
// engine/ 里只算页面会 import 的层：render（渲染器本身另按文件哈希）、audio（Python 声音库）、native（B 路线）、production（Node 侧校验）不进画面
const SHARED_TREES = ['engine', 'fonts', 'assets', 'src'];
const ENGINE_NOT_PAGE = ['render', 'audio', 'native', 'pathtrace', 'production'];
const FILM_EXCLUDE = ['out', 'media', 'review', 'events.json', 'timeline.json', 'kinematics.json'];
const PAGE_EXCLUDE = ['node_modules', 'cases', 'out', 'films', 'docs', 'media', 'site', 'tests', 'tools', 'examples', 'routes', 'audio', 'lab', '.github', '.claude', 'engine', 'fonts', 'assets', 'src'];

function readShotSourceText(baseDirs, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  for (const base of baseDirs) {
    if (!base) continue;
    const res = resolveContainedPath(base, relPath);
    if (res.ok && res.exists && hasFile(res.path)) {
      try { return { path: res.path, base, code: fs.readFileSync(res.path, 'utf8') }; } catch { return null; }
    }
  }
  return null;
}

/**
 * 收集镜头源码 { [镜头 id]: { entry, entryPath, imports } | null } 供时钟域审计（仅 Node 侧，不进浏览器模块图）。
 * 从入口沿静态相对 import 闭包采集全部本地模块：entry 是 module 入口，imports 是 [{ path, source }]（path 为相对作品目录的规范路径），
 * 审计器按 path 逐条核对每条本地导入都有源码覆盖，入口伪造不了边界，也不再按文件名像不像镜头 id 挑子集。
 * 外部包（bare 导入）与确实落在仓库 engine/ 里的引擎模块不收；相对导入越出作品目录、缺文件、符号链接逃逸或解析失败一律返回 null，
 * 交审计器 fail-closed（宁可判 global 重渲，不静默复用脏缓存）。
 */
export function collectShotSources(ctx) {
  const shots = ctx?.film?.raw?.shots;
  if (!Array.isArray(shots)) return {};
  const baseDirs = [...new Set([ctx?.film?.dir, ctx?.film?.pageDir].filter(Boolean))];
  const engineRoot = path.join(ROOT, 'engine');
  const engineDir = hasDir(engineRoot) ? fs.realpathSync(engineRoot) : null;
  const sources = {};
  for (const s of shots) {
    if (!s?.id) continue;
    const relSpec = typeof s.module === 'string' && s.module.trim()
      ? s.module.trim()
      : (typeof s.file === 'string' && s.file.trim() ? s.file.trim() : null);
    const loaded = relSpec ? readShotSourceText(baseDirs, relSpec) : null;
    sources[s.id] = loaded ? collectShotImportClosure(loaded, relSpec, engineDir) : null;
  }
  return sources;
}

function collectShotImportClosure(loaded, relSpec, engineDir) {
  const baseAbs = path.resolve(loaded.base);
  const baseReal = fs.existsSync(baseAbs) ? fs.realpathSync(baseAbs) : baseAbs;
  const toKey = abs => path.relative(baseAbs, abs).split(path.sep).join('/');
  const entryLex = path.resolve(baseAbs, relSpec);
  const imports = new Map();
  const queue = [{ lex: entryLex, specs: listStaticImportSpecifiers(loaded.code) }];
  const queued = new Set([entryLex]);
  while (queue.length) {
    const { lex, specs } = queue.shift();
    for (const raw of specs ?? []) {
      // 要不要源码、路径怎么解码，与证明器同一口径（classifyLocalImport）：服务器能当 JS 执行的导入都收，解码不了的直接拒
      if (classifyLocalImport(raw) !== 'module') continue;
      const spec = decodeImportPath(raw);
      if (spec === null) return null;
      const cand = path.resolve(path.dirname(lex), spec);
      if (!isWithinDir(cand, baseAbs)) {
        if (engineDir && spec === raw && classifyImportSpec(raw) === 'engine' && hasFile(cand) && isWithinDir(fs.realpathSync(cand), engineDir)) continue;
        return null;
      }
      if (!hasFile(cand)) return null;
      let real;
      try { real = fs.realpathSync(cand); } catch { return null; }
      if (!isWithinDir(real, baseReal)) return null;
      if (queued.has(cand)) continue;
      queued.add(cand);
      let code;
      try { code = fs.readFileSync(cand, 'utf8'); } catch { return null; }
      imports.set(toKey(cand), code);
      queue.push({ lex: cand, specs: listStaticImportSpecifiers(code) });
    }
  }
  return { entry: loaded.code, entryPath: toKey(entryLex), imports: [...imports].map(([p, source]) => ({ path: p, source })) };
}

export function pageTrees(ctx) {
  const t = { film: ctx.hashTree(ctx.film.dir, { exclude: FILM_EXCLUDE, film: true }) };
  for (const d of SHARED_TREES) t[d] = ctx.hashTree(path.join(ROOT, d), d === 'engine' ? { exclude: ENGINE_NOT_PAGE } : {});
  if (path.resolve(ctx.film.pageDir) !== path.resolve(ctx.film.dir)) t.page = ctx.hashTree(ctx.film.pageDir, { exclude: PAGE_EXCLUDE });
  try { t.three = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/three/package.json'), 'utf8')).version; } catch { t.three = null; }
  // 与上面 film 树同一份归一化：只给人看的字段（镜头说明、文档位置、流程标记）不进增量摘要，否则改一句镜头说明就全片失效
  if (ctx.film?.raw?.shots) t.incremental = filmIncrementalDigest(filmForPicture(ctx.film.raw), { shotSources: collectShotSources(ctx) });
  return t;
}
const sizeArg = ctx => `${ctx.width}x${ctx.height}`;
// 运行目录下某个子目录里的文件（相对运行目录），给缓存登记分轨这类数量不定的产物
const listRel = (runDir, sub) => {
  const d = path.join(runDir, sub);
  return fs.existsSync(d) ? fs.readdirSync(d).filter(n => fs.statSync(path.join(d, n)).isFile()).sort().map(n => `${sub}/${n}`) : [];
};
const queryArgs = ctx => (ctx.query ? ['--query', ctx.query] : []);

export const probe = {
  id: 'probe', title: '页面契约与事件表（engine/render/events.mjs）',
  outputs: () => ({ events: 'events.json', timeline: 'timeline.json', kinematics: 'kinematics.json', probe: 'work/probe.json' }),
  async run(ctx) {
    const pf = path.join(ctx.run.work, 'probe.json');
    const useOffscreenProbe = ctx.opts.renderer === 'offscreen' && fs.existsSync(path.join(ctx.film.dir, 'offscreen.mjs'));
    if (useOffscreenProbe) {
      const entry = path.join(ctx.film.dir, 'offscreen.mjs');
      const r = await ctx.exec(process.execPath, [path.resolve(R('.'), '../offscreen/cli.mjs'), 'probe', entry, '--size', sizeArg(ctx), '--fps', String(ctx.fps), '--events-out', ctx.run.dir, ...queryArgs(ctx), '--json'],
        { label: '离屏契约探测（offscreen probe）', timeoutSec: 180, stallSec: 120 });
      let p;
      try { p = JSON.parse(String(r.stdout || '').trim())?.data ?? null; } catch { p = null; }
      if (!p) ctx.fail(1, 'probe-missing', '离屏契约探测没有输出有效 JSON', `看 ${ctx.relLog('probe')}`);
      fs.writeFileSync(pf, JSON.stringify(p, null, 2) + '\n');
      if (!ctx.audioFirst && typeof p.dur === 'number' && Number.isFinite(p.dur)) {
        const got = Math.round(p.dur * ctx.fps);
        if (got !== ctx.frames) ctx.fail(4, 'offscreen-frames', `offscreen.mjs 的 dur = ${p.dur} 秒（${got} 帧），作品描述要求 ${ctx.frames} 帧`, '让 offscreen.mjs 的 dur 与 film.json 一致');
      }
      if (p.software) {
        const msg = `Dawn WebGPU 落到了软件适配器（${p.adapter?.vendor} ${p.adapter?.description}）：每帧很慢，像素也与硬件不同`;
        if (ctx.opts.gpu === 'required') ctx.fail(3, 'software-render', msg, '检查 NVIDIA 驱动与 Vulkan ICD；只在 CI 冒烟时加 --gpu software-ok');
        ctx.warn('software-render', msg);
      }
      if (!p.hasTexts) ctx.warn('no-texts', 'offscreen.mjs 没有提供 texts(f)：文字安全区、停留时长与缺字检查只能按画字探针推导');
      return { dur: p.dur ?? ctx.frames / ctx.fps, gpu: `Dawn WebGPU（离屏）：${[p.adapter?.vendor, p.adapter?.architecture].filter(Boolean).join(' ') || 'unknown'}`, software: !!p.software, evCount: p.evCount ?? 0, hasTimeline: !!p.hasTimeline, hasKinematics: !!p.hasKinematics, hasTexts: !!p.hasTexts, pageFps: ctx.fps };
    }
    const wantTelemetry = ctx.film.raw?.audio?.telemetry === true;
    const telemetryArgs = wantTelemetry
      ? ['--telemetry', ...(Number.isFinite(ctx.film.raw?.audio?.telemetryScale) ? ['--telemetry-scale', String(ctx.film.raw.audio.telemetryScale)] : [])]
      : [];
    const gpuArgs = ctx.opts?.gpu ? ['--gpu', ctx.opts.gpu] : [];
    const fpsArgs = Number.isFinite(ctx.fps) && ctx.fps > 0 ? ['--fps', String(ctx.fps)] : [];
    const effectiveFilmArgs = ctx.filmEffective?.path
      ? ['--effective-film', ctx.filmEffective.path, ...(path.resolve(ctx.film.dir) !== path.resolve(ctx.film.pageDir) ? ['--film-dir', ctx.film.dir] : [])]
      : [];
    const probeTimeout = wantTelemetry ? Math.max(300, ctx.opts.timeout || Math.round(180 + ctx.frames * 2)) : 300;
    const r = await ctx.exec(process.execPath, [R('events.mjs'), ctx.film.pageDir, '--size', sizeArg(ctx), ...fpsArgs, ...gpuArgs, ...queryArgs(ctx), ...telemetryArgs, ...effectiveFilmArgs, '--out', ctx.run.dir, '--probe', pf],
      { label: wantTelemetry ? '页面探测与画面遥测（events.mjs --telemetry）' : '页面探测（events.mjs）', timeoutSec: probeTimeout, stallSec: 240, okCodes: [0, 3, 4] });
    if (r?.code === 3) {
      const text = `${r.stderr || ''}\n${r.stdout || ''}`;
      const lines = text.trim().split('\n').map(s => s.trim()).filter(Boolean);
      const detail = lines.find(l => l.startsWith('错误')) || lines[0] || '页面探测环境不满足';
      ctx.fail(3, /software|软件/i.test(text) ? 'software-render' : 'probe-env', detail,
        'macOS 设 BEIMING_ANGLE=metal、Windows / Linux RTX 设 BEIMING_ANGLE=vulkan；只在 CI 冒烟时加 --gpu software-ok');
    }
    let p;
    try { p = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch { ctx.fail(1, 'probe-missing', '页面探测没有写出结果（events.mjs 中途退出）', `看 ${ctx.relLog('probe')}`); }
    if (p.problems?.length) ctx.fail(4, 'page-contract', `页面约定不满足：${p.problems.join('；')}`, '页面要设 window.DUR（有限正数）、window.render(t)（函数）并在资源就绪后置 window.READY = true（附录 C5）');
    const want = ctx.frames, got = Math.round(p.dur * ctx.fps);
    if (got !== want) ctx.fail(4, 'page-frames', `页面 DUR = ${p.dur} 秒，按 ${ctx.fps} fps 是 ${got} 帧，作品描述要求 ${want} 帧`, '改页面的时长或 film.json 的帧数，让两者一致（时间只有一个来源）');
    if (Math.abs(p.dur * ctx.fps - got) > 1e-6) ctx.warn('page-dur-fractional', `页面 DUR × fps = ${(p.dur * ctx.fps).toFixed(4)}，不是整数帧`);
    // 页面帧率：video.mjs 按 window.FPS 量化一拍二 / 一拍三（没声明按 24）。与档位帧率不同时节奏会抖：终渲拒绝，工作版告警后加 --any-fps
    const pageRate = p.renderFps ?? p.fpsDeclared ?? 24;
    ctx.anyFps = false;
    if (pageRate !== ctx.fps) {
      const whose = p.fpsDeclared ? `页面声明 window.FPS = ${p.fpsDeclared}` : '页面没有声明 window.FPS（按引擎默认 24 fps 量化）';
      const msg = `${whose}，档位 ${ctx.profile.id} 要 ${ctx.fps} fps：一拍二 / 一拍三与节拍网格会错位`;
      if (ctx.final) ctx.fail(4, 'page-fps', msg, `终渲前让页面按 ${ctx.fps} fps 编写并声明 window.FPS = ${ctx.fps}，或换与页面一致的档位（--profile）`);
      ctx.warn('page-fps', `${msg}（工作版照出，按 --any-fps 渲染）`);
      ctx.anyFps = true;
    }
    if (p.timelineFps && p.timelineFps !== ctx.fps) ctx.warn('timeline-fps', `页面时间轴 TIMELINE.fps = ${p.timelineFps}，渲染按 ${ctx.fps} fps：拍点网格按别的帧率算过，声画打点可能差半帧`);
    if (p.software) {
      const msg = `WebGL 落到了软件渲染（${String(p.gpu).slice(0, 80)}）：每帧慢 5–15 倍，像素也与硬件渲染不同`;
      if (ctx.opts.gpu === 'required') ctx.fail(3, 'software-render', msg, 'macOS 设 BEIMING_ANGLE=metal、Windows / Linux RTX 设 BEIMING_ANGLE=vulkan；只在 CI 冒烟时加 --gpu software-ok');
      ctx.warn('software-render', msg);
    }
    if (!p.hasTexts) ctx.warn('no-texts', '页面没有 window.TEXTS(t)：安全区和缺字改按画字记录和网页文字来查，停留时长只作提醒（附录 C5 推荐提供）');
    return { dur: p.dur, gpu: p.gpu, software: p.software, evCount: p.evCount, hasTimeline: p.hasTimeline, hasKinematics: !!p.hasKinematics, telemetry: wantTelemetry, hasTexts: p.hasTexts, pageFps: pageRate, fpsDeclared: p.fpsDeclared ?? null, timelineFps: p.timelineFps ?? null, anyFps: ctx.anyFps, title: p.title };
  },
};

// 现有声音脚本写死的输出位置（按约定）：页面目录、作品目录与路径基准目录（镜像作品 mirror.paths=repo 是仓库根）下的 out/
export const legacyOut = ctx => [...new Set([
  path.join(ctx.film.pageDir, 'out'),
  path.join(ctx.film.dir, 'out'),
  ...(ctx.film.pathBase ? [path.join(ctx.film.pathBase, 'out')] : []),
])];
const dialoguePathOf = ctx => path.join(ctx.film.dir, 'dialogue.json');
const audioLockPathOf = ctx => path.join(ctx.film.dir, 'audio.lock.json');
const hasDialogueSpec = ctx => ctx.audio.mode === 'script' && ctx.film.raw?.audio?.dialogue !== false && fs.existsSync(dialoguePathOf(ctx));
const shouldRunAudioQa = ctx => ctx.kind === 'build' && !ctx.opts.noQa && !ctx.sizeWork && ctx.film.raw?.audio?.qa !== false;
const hasFile = p => Boolean(p && fs.existsSync(p) && fs.statSync(p).isFile());
const hasDir = p => Boolean(p && fs.existsSync(p) && fs.statSync(p).isDirectory());
const isTruthyEnv = v => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
const isWithinDir = (target, dir) => {
  const r = path.relative(path.resolve(dir), path.resolve(target));
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};
function failContract(ctx, code, message, hint = null) {
  if (typeof ctx?.fail === 'function') ctx.fail(4, code, message, hint);
  throw Object.assign(new Error(message), { exitCode: 4, code: `contract.${code}`, short: code });
}
function resolveContainedPath(baseDir, raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return { ok: false, reason: '路径非法' };
  if (path.isAbsolute(raw) || path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) return { ok: false, reason: '不允许绝对路径' };
  const parts = raw.replaceAll('\\', '/').split('/').filter(Boolean);
  if (!parts.length) return { ok: false, reason: '路径非法' };
  const baseAbs = path.resolve(baseDir), baseReal = fs.existsSync(baseAbs) ? fs.realpathSync(baseAbs) : baseAbs;
  const cand = path.resolve(baseAbs, ...parts);
  if (!isWithinDir(cand, baseAbs) || cand === baseAbs) return { ok: false, reason: '路径逃逸允许目录' };
  try {
    const real = fs.realpathSync(cand);
    if (!isWithinDir(real, baseReal) || real === baseReal) return { ok: false, reason: '符号链接逃逸允许目录' };
    return { ok: true, path: real, exists: true, rel: path.relative(baseReal, real).split(path.sep).join('/') };
  } catch (e) {
    if (e?.code !== 'ENOENT') return { ok: false, reason: `路径无法解析（${e?.code || e?.message}）` };
    try {
      if (fs.lstatSync(cand).isSymbolicLink() && !isWithinDir(path.resolve(path.dirname(cand), fs.readlinkSync(cand)), baseReal)) {
        return { ok: false, reason: '符号链接逃逸允许目录' };
      }
    } catch { /* 目标确实不存在 */ }
    let cur = path.dirname(cand);
    while (!fs.existsSync(cur) && path.dirname(cur) !== cur) cur = path.dirname(cur);
    if (fs.existsSync(cur) && !isWithinDir(fs.realpathSync(cur), baseReal)) return { ok: false, reason: '符号链接逃逸允许目录' };
    return { ok: true, path: cand, exists: false, rel: path.relative(baseAbs, cand).split(path.sep).join('/') };
  }
}
function resolveFilmInput(ctx, raw, code, label) {
  if (typeof raw !== 'string' || !raw) return null;
  const res = resolveContainedPath(ctx.film.pathBase || ctx.film.dir, raw);
  if (!res.ok) failContract(ctx, code, `${label}路径不合法（${res.reason}）：${raw}`, '路径必须位于作品目录内，禁止绝对路径、.. 或符号链接逃逸');
  return res;
}
function dialogueRecordingHashes(ctx, dlgFile) {
  let doc;
  try { doc = JSON.parse(fs.readFileSync(dlgFile, 'utf8')); } catch { return null; }
  const items = Array.isArray(doc?.lines) ? doc.lines : (Array.isArray(doc?.entries) ? doc.entries : []);
  const baseDir = path.dirname(dlgFile), byRel = new Map();
  for (const ln of items) {
    if (ln?.audio == null || ln.audio === '') continue;
    if (typeof ln.audio !== 'string') failContract(ctx, 'dialogue-audio-path', `dialogue.json 录音路径必须是字符串：${String(ln.audio)}`);
    const res = resolveContainedPath(baseDir, ln.audio);
    if (!res.ok) failContract(ctx, 'dialogue-audio-outside', `dialogue.json 录音路径不合法（${res.reason}）：${ln.audio}`, '录音路径必须是相对 dialogue.json 所在目录的子路径，不允许绝对路径、.. 或符号链接逃逸');
    if (!byRel.has(res.rel)) byRel.set(res.rel, res.exists && hasFile(res.path) ? ctx.fileHash(res.path) : null);
  }
  return byRel.size ? Object.fromEntries([...byRel.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
}
function audioStemHashes(ctx, stemsRes, cuesRes) {
  const baseAbs = path.resolve(ctx.film.pathBase || ctx.film.dir);
  const baseReal = fs.existsSync(baseAbs) ? fs.realpathSync(baseAbs) : baseAbs;
  const runReal = ctx.run?.dir ? (fs.existsSync(ctx.run.dir) ? fs.realpathSync(ctx.run.dir) : path.resolve(ctx.run.dir)) : null;
  const cands = [];
  if (stemsRes?.exists) cands.push(stemsRes.path);
  if (ctx.audio.mode === 'wav' && ctx.audio.path && isWithinDir(ctx.audio.path, baseAbs)) {
    cands.push(path.join(path.dirname(ctx.audio.path), 'stems'));
  }
  if (cuesRes?.path) cands.push(path.join(path.dirname(cuesRes.path), 'stems'));
  const seen = new Set(), byRel = new Map();
  for (const d of cands) {
    if (!hasDir(d)) continue;
    let real;
    try { real = fs.realpathSync(d); } catch { continue; }
    if (!isWithinDir(real, baseReal) || real === baseReal || (runReal && isWithinDir(real, runReal)) || seen.has(real)) continue;
    seen.add(real);
    const key = ctx.rel(real);
    if (!byRel.has(key)) byRel.set(key, ctx.hashTree(real));
  }
  return byRel.size ? Object.fromEntries([...byRel.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
}
const PY_SOURCE_SKIP = new Set(['out', '.cache', '__pycache__', 'node_modules', '.git', 'media', 'review']);
function filmPySources(ctx) {
  if (!hasDir(ctx.film.dir)) return null;
  const entries = [];
  const walk = (dir, prefix) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!PY_SOURCE_SKIP.has(e.name)) walk(path.join(dir, e.name), rel); }
      else if (e.isFile() && e.name.endsWith('.py')) entries.push([rel, ctx.fileHash(path.join(dir, e.name))]);
    }
  };
  walk(ctx.film.dir, '');
  return entries.length ? ctx.hashJson(entries) : null;
}
const JS_AUDIO_EXTS = new Set(['.mjs', '.js', '.cjs']);
const JS_DEP_SUFFIXES = ['', '.mjs', '.js', '.cjs', '.json'];
const JS_DIR_INDEXES = ['index.mjs', 'index.js', 'index.cjs', 'index.json'];
const JS_REL_IMPORT_RE = /(?<![.$\w])(?:import|export)(?:\s+|\s*(?=[{*]))[^;='"`()]+?\bfrom\s*(['"])(\.\.?\/[^'"\r\n]*)\1|(?<![.$\w])import\s*(['"])(\.\.?\/[^'"\r\n]*)\3|(?<![.$\w])(?:import|require)\s*\(\s*(['"])(\.\.?\/[^'"\r\n]*)\5\s*[,)]/g;
const stripJsComments = s => s.replace(/`(?:\\[\s\S]|[^\\`])*`|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, m => (m[0] === '/' ? ' ' : m));
function resolveJsAudioDep(fromFile, spec, filmReal) {
  const clean = spec.split(/[?#]/, 1)[0];
  if (!clean) return null;
  const base = path.resolve(path.dirname(fromFile), clean);
  const cands = clean.endsWith('/')
    ? JS_DIR_INDEXES.map(idx => path.join(base, idx))
    : [...JS_DEP_SUFFIXES.map(ext => `${base}${ext}`), ...JS_DIR_INDEXES.map(idx => path.join(base, idx))];
  for (const cand of cands) {
    if (!hasFile(cand)) continue;
    let real;
    try { real = fs.realpathSync(cand); } catch { continue; }
    if (isWithinDir(real, filmReal)) return real;
  }
  return null;
}
function filmJsAudioDeps(ctx) {
  if (ctx.audio.mode !== 'script' || !hasFile(ctx.audio.path) || !hasDir(ctx.film.dir)) return null;
  if (!JS_AUDIO_EXTS.has(path.extname(ctx.audio.path).toLowerCase())) return null;
  let filmReal, entryReal;
  try { filmReal = fs.realpathSync(ctx.film.dir); entryReal = fs.realpathSync(ctx.audio.path); } catch { return null; }
  if (!isWithinDir(entryReal, filmReal)) return null;
  const visited = new Set([entryReal]), queue = [entryReal], byRel = new Map();
  while (queue.length) {
    const cur = queue.shift();
    let src;
    try { src = stripJsComments(fs.readFileSync(cur, 'utf8')); } catch { continue; }
    for (const m of src.matchAll(JS_REL_IMPORT_RE)) {
      const dep = resolveJsAudioDep(cur, m[2] || m[4] || m[6], filmReal);
      if (!dep || visited.has(dep)) continue;
      visited.add(dep);
      byRel.set(ctx.rel(dep), ctx.fileHash(dep));
      if (JS_AUDIO_EXTS.has(path.extname(dep).toLowerCase())) queue.push(dep);
    }
  }
  return byRel.size ? Object.fromEntries([...byRel.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : null;
}
function effectiveJsonFile(ctx, artPath, fallbackName) {
  if (hasFile(artPath)) return artPath;
  if (fallbackName === 'kinematics.json' && ctx.run?.dir && hasFile(path.join(ctx.run.dir, fallbackName))) return path.join(ctx.run.dir, fallbackName);
  const filmFile = path.join(ctx.film.dir, fallbackName);
  return hasFile(filmFile) ? filmFile : null;
}
function profileAudioConfig(ctx) {
  const pid = ctx.profile?.custom ? (ctx.profile?.base || 'web-1080p24') : (ctx.profile?.id || null);
  let pa = null;
  try {
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine/production/profiles.json'), 'utf8'));
    pa = doc?.profiles?.[pid || doc?.default || 'web-1080p24']?.audio || null;
  } catch { /* 兜底只取 ctx.profile 数值 */ }
  const lo = pa?.loudness || {};
  return { id: ctx.profile?.custom ? null : pid, integrated: ctx.profile?.lufs ?? lo.integrated ?? null, tolerance: ctx.profile?.lufsTol ?? lo.tolerance ?? null, truePeak: ctx.profile?.truePeak ?? lo.truePeak ?? null, sampleRate: pa?.sampleRate ?? null, channels: pa?.channels ?? null };
}
export function usesOffscreenDaemon(ctx) {
  if (ctx?.opts?.renderer !== 'offscreen') return false;
  const target = resolveDaemonTarget(ctx?.opts?.daemon, { env: ctx?.env || process.env });
  if (target.mode === 'off') return false;
  return target.mode === 'required' || process.platform === 'win32' || Boolean(target.socket && fs.existsSync(target.socket));
}
// 软件渲染（SwiftShader / llvmpipe / WARP）已把多路浏览器光栅与 x264 吃满 CPU；再并行拉起 Python 音频
// 会在低核机器（如 4 vCPU Windows CI）把 engine.audio.qa 饿死超过 180s 无输出看门狗。
export function isSoftwareVideoRender(ctx) {
  if (ctx?.meta?.probe?.software === true) return true;
  const angle = String(ctx?.env?.BEIMING_ANGLE ?? process.env.BEIMING_ANGLE ?? '').trim().toLowerCase();
  return angle === 'swiftshader';
}
const AUDIO_BLAS_ENV_KEYS = ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS'];
// 声音子进程默认限制单线程 BLAS/OpenMP（与 tools/run-tests.mjs 同口径），避免 scipy-openblas 线程池在多线程争用下自旋护航。
export function audioPyEnv(base = {}) {
  const env = { ...base };
  for (const k of AUDIO_BLAS_ENV_KEYS) {
    if (!env[k]) env[k] = '1';
  }
  return env;
}
const abortErrorOf = ctx => {
  const r = ctx?.signal?.reason;
  if (r instanceof Error) return r;
  const err = new Error(typeof r === 'string' && r ? r : '步骤已中止（AbortSignal）');
  err.name = 'AbortError';
  return err;
};
const assertNotAborted = ctx => { if (ctx?.signal?.aborted) throw abortErrorOf(ctx); };
const signalOpt = ctx => (ctx?.signal ? { signal: ctx.signal } : {});

function filmAudioSpec(ctx) {
  const raw = ctx.film?.raw;
  if (!raw || typeof raw !== 'object') return null;
  const shots = Array.isArray(raw.shots)
    ? raw.shots.map(s => ({
      id: s?.id ?? null,
      in: s?.in ?? null,
      out: s?.out ?? null,
      dur: s?.dur ?? null,
      frames: s?.frames ?? null,
      audio: s?.audio ?? null,
    }))
    : null;
  return {
    dur: raw.dur ?? null,
    fps: raw.output?.fps ?? raw.fps ?? null,
    frames: raw.output?.frameCount ?? raw.frames ?? null,
    audio: raw.audio ?? null,
    cuecheck: raw.cuecheck ?? null,
    events: raw.events ?? null,
    foregroundEvents: raw.foregroundEvents ?? null,
    timeline: raw.timeline ?? null,
    tempo: raw.tempo ?? null,
    cues: raw.cues ?? null,
    shots,
  };
}

function placeEventsForLegacy(ctx) {
  // C 路线 mix.py / cuecheck 只认作品目录里的 events.json、timeline.json（及可选 kinematics.json）：临时放一份，运行结束还原
  if (ctx.art.events) ctx.legacy.place(path.join(ctx.film.dir, 'events.json'), ctx.art.events);
  if (ctx.art.timeline) ctx.legacy.place(path.join(ctx.film.dir, 'timeline.json'), ctx.art.timeline);
  const kin = ctx.art.kinematics || path.join(ctx.run.dir, 'kinematics.json');
  if (fs.existsSync(kin)) ctx.legacy.place(path.join(ctx.film.dir, 'kinematics.json'), kin);
}

async function runDialogueBuild(ctx, audioDir) {
  const dialogueDir = path.join(audioDir, 'dialogue');
  const filmPath = ctx.filmEffective?.path || path.join(ctx.film.dir, 'film.json');
  const cacheDir = path.join(ctx.outRoot, 'cache', 'voice');
  const args = [
    '-m', 'engine.audio.voice', 'build', ctx.film.dir,
    '--film', filmPath,
    '--out', dialogueDir,
    '--cache', cacheDir,
    ...(ctx.kind === 'animatic' ? ['--provider', 'synthetic'] : []),
    ...(ctx.opts?.audioFirst ? ['--audio-first'] : []),
    '--json',
  ];
  const r = await ctx.exec(...ctx.py(args), {
    label: '对白与字幕生成（engine.audio.voice）',
    env: audioPyEnv(ctx.env),
    timeoutSec: ctx.opts.timeout || 900,
    stallSec: ctx.opts.stall || 300,
    quiet: true,
    okCodes: [0, 3, 4],
    ...signalOpt(ctx),
  });
  let env;
  try { env = JSON.parse(String(r.stdout || '').trim()); } catch { env = null; }
  if (r.code !== 0 || env?.ok === false) {
    const err = env?.error || {};
    ctx.fail(r.code || 1, r.code === 3 ? 'dialogue-env' : 'dialogue-failed', err.message || `对白生成失败（退出码 ${r.code}）`, err.hint || `看 ${ctx.relLog('mix')}`);
  }
  for (const w of env?.warnings || []) {
    if (w?.message) ctx.warn(w.code || 'dialogue-warn', w.message);
  }
  return { dir: dialogueDir, data: env?.data || null };
}

async function runAudioQa(ctx, wavFile, audioDir) {
  const filmPath = ctx.filmEffective?.path || path.join(ctx.film.dir, 'film.json');
  const reportPath = path.join(audioDir, 'qa.json');
  const args = [
    '-m', 'engine.audio.qa',
    '--film', filmPath,
    '--wav', wavFile,
    '--report', reportPath,
    ...(ctx.profile.custom ? [] : ['--profile', ctx.profile.id]),
    '--json',
  ];
  const r = await ctx.exec(...ctx.py(args), {
    label: '声音门禁（engine.audio.qa）',
    env: audioPyEnv(ctx.env),
    timeoutSec: 300,
    stallSec: 180,
    quiet: true,
    sweep: false,
    okCodes: [0, 4],
    ...signalOpt(ctx),
  });
  let env;
  try { env = JSON.parse(String(r.stdout || '').trim()); } catch { env = null; }
  let report = null;
  if (fs.existsSync(reportPath)) {
    try { report = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { /* 报告未写完时走信封兜底 */ }
  }
  const data = env?.data || env?.result || report || {};
  const checks = report?.checks || data.checks || [];
  if (r.code === 4 || data.ok === false || env?.ok === false) {
    const failedIds = data.summary?.hardFailures?.length
      ? data.summary.hardFailures
      : checks.filter(c => c.status === 'fail').map(c => c.id);
    const detail = failedIds.length ? failedIds.join('、') : (env?.error?.message || '存在不达标硬项');
    ctx.fail(4, 'audio-qa-failed', `声音机器 QA 不通过：${detail}`, `逐项原因与修复建议见 ${ctx.rel(reportPath)}`);
  }
  const warnChecks = checks.filter(c => c.status === 'warn');
  const qaWarnings = [];
  if (warnChecks.length) {
    const detail = warnChecks.map(c => `${c.id}（${c.message || c.value}）`).join('；');
    const msg = `声音 QA 软告警：${detail}（见 ${ctx.rel(reportPath)}）`;
    ctx.warn('audio-qa-warn', msg);
    qaWarnings.push(msg);
  }
  return { ok: true, report: ctx.rel(reportPath), summary: data.summary || null, qaWarnings };
}

export const mix = {
  id: 'mix', title: '声音',
  parallelGroup: 'audio-video',
  parallelBranch: 'audio',
  when: ctx => (ctx.audio.mode === 'none' ? '无声片（audio.mode = none）' : true),
  key: ctx => {
    const dlgFile = dialoguePathOf(ctx);
    const useDlg = hasDialogueSpec(ctx);
    const lockFile = audioLockPathOf(ctx);
    const hasLock = hasFile(lockFile);
    const env = ctx.env || process.env;
    const sfxConfig = String(env.BEIMING_SFX_CONFIG ?? '').trim() || null;
    const sfxRoot = String(env.BEIMING_SFX_ROOT ?? '').trim() || null;
    const sfxOffline = isTruthyEnv(env.BEIMING_SFX_OFFLINE);
    const audioSubDir = path.join(ctx.film.dir, 'audio');
    const cuesRes = resolveFilmInput(ctx, ctx.film.raw?.audio?.cues, 'audio-cues-outside', 'audio.cues ');
    const fgRes = resolveFilmInput(ctx, ctx.film.raw?.audio?.foregroundEvents, 'audio-foreground-events-outside', 'audio.foregroundEvents ');
    const stemsRes = resolveFilmInput(ctx, ctx.film.raw?.audio?.stems, 'audio-stems-outside', 'audio.stems ');
    const dialogueRecordings = useDlg ? dialogueRecordingHashes(ctx, dlgFile) : null;
    // 无 audio.lock.json 且启用 BYO 环境变量（非离线）时跳过 mix 缓存读/写，防止复用陈旧程序化或外部录制
    if (ctx.audio.mode === 'script' && !hasLock && (sfxConfig || sfxRoot) && !sfxOffline) return null;
    const eventsFile = effectiveJsonFile(ctx, ctx.art?.events, 'events.json');
    const timelineFile = effectiveJsonFile(ctx, ctx.art?.timeline, 'timeline.json');
    const kinematicsFile = effectiveJsonFile(ctx, ctx.art?.kinematics, 'kinematics.json');
    const dlgSize = useDlg
      ? (ctx.filmEffective?.path
        ? [ctx.width, ctx.height]
        : [ctx.film?.width ?? ctx.film?.raw?.output?.width ?? ctx.film?.raw?.size?.[0] ?? ctx.width,
          ctx.film?.height ?? ctx.film?.raw?.output?.height ?? ctx.film?.raw?.size?.[1] ?? ctx.height])
      : null;
    return ctx.hashJson({
      step: 'mix@3',
      mode: ctx.audio.mode,
      path: ctx.audio.path ? ctx.rel(ctx.audio.path) : null,
      audio: ctx.audio.path ? ctx.fileHash(ctx.audio.path) : null,
      audioLock: hasLock ? ctx.fileHash(lockFile) : null,
      sfxEnv: ctx.audio.mode === 'script' && !hasLock ? { config: sfxConfig, root: sfxRoot, offline: sfxOffline } : null,
      audioSubtree: hasDir(audioSubDir) ? ctx.hashTree(audioSubDir, { exclude: ['out', 'stems', 'samples'] }) : null,
      filmPySources: ctx.audio.mode === 'script' ? filmPySources(ctx) : null,
      filmJsAudioDeps: filmJsAudioDeps(ctx),
      audioCues: cuesRes?.exists && hasFile(cuesRes.path) ? ctx.fileHash(cuesRes.path) : null,
      audioForegroundEvents: fgRes?.exists && hasFile(fgRes.path) ? ctx.fileHash(fgRes.path) : null,
      audioStems: audioStemHashes(ctx, stemsRes, cuesRes),
      scriptDir: ctx.audio.mode === 'script' && ctx.audio.path && !isWithinDir(ctx.audio.path, ctx.film.dir)
        ? ctx.hashTree(path.dirname(ctx.audio.path), { exclude: ['out', 'check', 'stems', 'samples'] })
        : null,
      filmAudioSpec: filmAudioSpec(ctx),
      engineAudio: ctx.hashTree(path.join(ROOT, 'engine/audio')),
      events: eventsFile ? ctx.fileHash(eventsFile) : null,
      timeline: timelineFile ? ctx.fileHash(timelineFile) : null,
      kinematics: kinematicsFile ? ctx.fileHash(kinematicsFile) : null,
      dialogue: useDlg ? ctx.fileHash(dlgFile) : null,
      dialogueRecordings,
      dialogueProvider: useDlg && ctx.kind === 'animatic' ? 'synthetic' : null,
      dialogueSize: dlgSize,
      python: ctx.tools?.python || null,
      samples: process.env.BEIMING_SAMPLES || null,
      frames: ctx.frames,
      fps: ctx.fps,
      audioFirst: Boolean(ctx.opts?.audioFirst),
      profileAudio: profileAudioConfig(ctx),
    });
  },
  outputs: ctx => ({
    mix: 'audio/mix.wav',
    onsets: 'audio/score_onsets.json',
    foregroundEvents: 'audio/foreground_events.json',
    audioQa: 'audio/qa.json',
    stems: listRel(ctx.run.dir, 'audio/stems'),
    dialogue: listRel(ctx.run.dir, 'audio/dialogue'),
  }),
  async restored(ctx, meta) {
    // 混音复用缓存时也要过一遍 afterMix（出片编排在里面提前查声画）
    await ctx.afterMix?.(ctx, ctx.art.mix);
    if (!shouldRunAudioQa(ctx)) return;
    const audioDir = path.join(ctx.run.dir, 'audio');
    const reportPath = path.join(audioDir, 'qa.json');
    if (!fs.existsSync(reportPath) && fs.existsSync(path.join(audioDir, 'mix.wav'))) {
      const qa = await runAudioQa(ctx, path.join(audioDir, 'mix.wav'), audioDir);
      meta.audioQa = qa;
      ctx.art.audioQa = reportPath;
      return;
    }
    for (const msg of meta?.audioQa?.qaWarnings || []) ctx.warn('audio-qa-warn', msg);
  },
  async run(ctx) {
    assertNotAborted(ctx);
    const audioDir = path.join(ctx.run.dir, 'audio');
    const stemsDir = path.join(audioDir, 'stems');
    fs.mkdirSync(audioDir, { recursive: true });
    const out = path.join(audioDir, 'mix.wav');
    if (ctx.audio.mode === 'wav') {
      fs.copyFileSync(ctx.audio.path, out);
      const wavMeta = await checkWav(ctx, out, { source: ctx.rel(ctx.audio.path) });
      assertNotAborted(ctx);
      const audioQa = shouldRunAudioQa(ctx) ? await runAudioQa(ctx, out, audioDir) : null;
      await ctx.afterMix?.(ctx, out);
      return { ...wavMeta, ...(audioQa ? { audioQa } : {}) };
    }
    const script = ctx.audio.path, ext = path.extname(script).toLowerCase();
    const outs = legacyOut(ctx);
    for (const o of outs) for (const n of ['mix.wav', 'stems', 'score_onsets.json', 'foreground_events.json']) ctx.legacy.protect(path.join(o, n));
    placeEventsForLegacy(ctx);
    let dialogueDir = '';
    let dialogueMeta = null;
    if (hasDialogueSpec(ctx)) {
      const dlgRes = await runDialogueBuild(ctx, audioDir);
      dialogueDir = dlgRes.dir;
      dialogueMeta = dlgRes.data;
    }
    assertNotAborted(ctx);
    const kinFile = ctx.art.kinematics || path.join(ctx.run.dir, 'kinematics.json');
    const kinPath = fs.existsSync(kinFile) ? kinFile : '';
    const lockFile = audioLockPathOf(ctx);
    const env = audioPyEnv({
      ...ctx.env,
      BEIMING_FILM: ctx.film.dir, BEIMING_RUN: ctx.run.dir, BEIMING_AUDIO_OUT: out,
      BEIMING_AUDIO_STEMS: stemsDir, BEIMING_DIALOGUE_DIR: dialogueDir, BEIMING_KINEMATICS: kinPath,
      BEIMING_EVENTS: ctx.art.events || '', BEIMING_TIMELINE: ctx.art.timeline || '',
      BEIMING_DUR: String(ctx.frames / ctx.fps), BEIMING_FPS: String(ctx.fps), BEIMING_FRAMES: String(ctx.frames),
      BEIMING_WIDTH: String(ctx.width), BEIMING_HEIGHT: String(ctx.height), BEIMING_PROFILE: ctx.profile.id,
    });
    delete env.BEIMING_AUDIO_LOCK;
    if (hasFile(lockFile)) env.BEIMING_AUDIO_LOCK = path.resolve(lockFile);
    const t0 = Date.now() - 2000;
    const isMirrorRepoScript = ctx.film.mirror?.paths === 'repo'
      && !isWithinDir(script, ctx.film.dir);
    const scriptArgs = isMirrorRepoScript ? [] : [ctx.film.dir];
    const [cmd, args] = ext === '.py' ? ctx.py([script, ...scriptArgs])
      : ext === '.sh' ? [ctx.sh || 'sh', [script]]
        : ['.mjs', '.js'].includes(ext) ? [process.execPath, [script, ...scriptArgs]]
          : [null, null];
    if (!cmd) ctx.fail(4, 'audio-script-type', `声音脚本只支持 .py / .sh / .mjs：${ctx.rel(script)}`);
    await ctx.exec(cmd, args, { label: `声音脚本 ${ctx.rel(script)}`, env, timeoutSec: ctx.opts.timeout || 1800, stallSec: ctx.opts.stall || 600, ...signalOpt(ctx) });
    assertNotAborted(ctx);
    if (!fs.existsSync(out)) {
      const hit = outs.map(o => path.join(o, 'mix.wav')).find(f => fs.existsSync(f) && fs.statSync(f).mtimeMs >= t0);
      if (!hit) ctx.fail(1, 'mix-no-output', `声音脚本跑完了，但没有写出 mix.wav`, `脚本应写到 $BEIMING_AUDIO_OUT（${ctx.rel(out)}），或按旧约定写 <作品>/out/mix.wav`);
      fs.copyFileSync(hit, out);
      const dir = path.dirname(hit);
      if (!fs.existsSync(path.join(audioDir, 'score_onsets.json')) && fs.existsSync(path.join(dir, 'score_onsets.json'))) {
        fs.copyFileSync(path.join(dir, 'score_onsets.json'), path.join(audioDir, 'score_onsets.json'));
      }
      if (!fs.existsSync(path.join(audioDir, 'foreground_events.json')) && fs.existsSync(path.join(dir, 'foreground_events.json'))) {
        fs.copyFileSync(path.join(dir, 'foreground_events.json'), path.join(audioDir, 'foreground_events.json'));
      }
      if (!listRel(ctx.run.dir, 'audio/stems').length && fs.existsSync(path.join(dir, 'stems'))) {
        fs.cpSync(path.join(dir, 'stems'), stemsDir, { recursive: true });
      }
      ctx.note('legacy-audio-out', `声音脚本按旧约定写到 ${ctx.rel(hit)}，已收进运行目录并将在结束时还原原位置`);
    } else {
      if (!fs.existsSync(path.join(audioDir, 'score_onsets.json'))) {
        const onsetHit = outs.map(o => path.join(o, 'score_onsets.json')).find(f => fs.existsSync(f) && fs.statSync(f).mtimeMs >= t0);
        if (onsetHit) fs.copyFileSync(onsetHit, path.join(audioDir, 'score_onsets.json'));
      }
      if (!fs.existsSync(path.join(audioDir, 'foreground_events.json'))) {
        const fgHit = outs.map(o => path.join(o, 'foreground_events.json')).find(f => fs.existsSync(f) && fs.statSync(f).mtimeMs >= t0);
        if (fgHit) fs.copyFileSync(fgHit, path.join(audioDir, 'foreground_events.json'));
      }
      if (!listRel(ctx.run.dir, 'audio/stems').length) {
        const stemHit = outs.map(o => path.join(o, 'stems')).find(d => fs.existsSync(d) && fs.statSync(d).mtimeMs >= t0);
        if (stemHit) fs.cpSync(stemHit, stemsDir, { recursive: true });
      }
    }
    const wavMeta = await checkWav(ctx, out, { script: ctx.rel(script) });
    const audioQa = shouldRunAudioQa(ctx) ? await runAudioQa(ctx, out, audioDir) : null;
    await ctx.afterMix?.(ctx, out);
    return { ...wavMeta, ...(dialogueMeta ? { dialogue: dialogueMeta } : {}), ...(audioQa ? { audioQa } : {}) };
  },
};

async function checkWav(ctx, file, extra) {
  const r = await ctx.exec(ctx.media.FFPROBE(), ['-v', 'error', '-show_entries', 'stream=codec_type,sample_rate,channels:format=duration', '-of', 'json', file], { label: 'ffprobe mix.wav', timeoutSec: 60, quiet: true, sweep: false, ...signalOpt(ctx) });
  let j = {};
  try { j = JSON.parse(r.stdout); } catch { /* 下面判 */ }
  const a = (j.streams || []).find(s => s.codec_type === 'audio');
  if (!a) ctx.fail(4, 'mix-not-audio', `${ctx.rel(file)} 不是可读的音频文件`);
  const dur = Number(j.format?.duration), want = ctx.frames / ctx.fps;
  if (Number(a.sample_rate) !== 48000) ctx.warn('mix-rate', `混音是 ${a.sample_rate} Hz，交付要 48 kHz（封装时会重采样）`);
  if (a.channels !== 2) ctx.warn('mix-channels', `混音是 ${a.channels} 声道，交付要立体声`);
  if (Math.abs(dur - want) > 0.05) ctx.warn('mix-duration', `混音 ${dur.toFixed(3)} 秒，画面 ${want.toFixed(3)} 秒（封装时补静音或截断）`);
  return { ...extra, sampleRate: Number(a.sample_rate), channels: a.channels, duration: dur };
}

export const cuecheck = {
  id: 'cuecheck', title: '声画拍点核对（engine.audio.cuecheck）',
  parallelGroup: 'audio-video',
  parallelBranch: 'audio',
  when: ctx => (!ctx.film.cuecheck ? 'film.json 没有 cuecheck' : !ctx.art.mix ? '没有混音' : !ctx.art.timeline ? '页面没有导出 window.TIMELINE' : true),
  key: ctx => {
    const eventsFile = effectiveJsonFile(ctx, ctx.art?.events, 'events.json');
    const timelineFile = effectiveJsonFile(ctx, ctx.art?.timeline, 'timeline.json');
    const cuesRes = resolveFilmInput(ctx, ctx.film.raw?.audio?.cues, 'audio-cues-outside', 'audio.cues ');
    return ctx.hashJson({
      step: 'cuecheck@2', cfg: ctx.film.cuecheck, frames: ctx.frames, fps: ctx.fps,
      events: eventsFile ? ctx.fileHash(eventsFile) : null, timeline: timelineFile ? ctx.fileHash(timelineFile) : null,
      filmEvents: ctx.film.raw?.events ?? null, filmTimeline: ctx.film.raw?.timeline ?? null, qaSync: ctx.film.raw?.qa?.sync ?? null,
      audioCues: cuesRes?.exists && hasFile(cuesRes.path) ? ctx.fileHash(cuesRes.path) : null,
      mix: ctx.fileHash(ctx.art.mix), onsets: ctx.art.onsets ? ctx.fileHash(ctx.art.onsets) : null, code: ctx.hashTree(path.join(ROOT, 'engine/audio')),
    });
  },
  outputs: () => ({ cuecheckLog: 'audio/cuecheck.txt' }),
  async run(ctx) {
    assertNotAborted(ctx);
    placeEventsForLegacy(ctx);
    const fo = path.join(ctx.film.dir, 'out');
    ctx.legacy.place(path.join(fo, 'mix.wav'), ctx.art.mix);
    if (ctx.art.onsets) ctx.legacy.place(path.join(fo, 'score_onsets.json'), ctx.art.onsets);
    const c = ctx.film.cuecheck, a = ['-m', 'engine.audio.cuecheck', ctx.film.dir];
    if (c.silence?.length) a.push('--silence', c.silence.join(','));
    if (c.grid) a.push('--grid', String(c.grid));
    if (c.tolMs != null) a.push('--tol-ms', String(c.tolMs));
    if (c.quietDb != null) a.push('--quiet-db', String(c.quietDb));
    const r = await ctx.exec(...ctx.py(a), { label: '拍点核对', env: audioPyEnv(ctx.env), timeoutSec: 600, okCodes: [0, 1, 4], ...signalOpt(ctx) });
    assertNotAborted(ctx);
    fs.mkdirSync(path.join(ctx.run.dir, 'audio'), { recursive: true });
    fs.writeFileSync(path.join(ctx.run.dir, 'audio', 'cuecheck.txt'), r.stdout);
    if (r.code !== 0 || !/CUECHECK OK/.test(r.stdout)) ctx.fail(4, 'cuecheck-failed', '声画拍点核对不通过（CUECHECK FAIL）', `逐条偏差见 ${ctx.rel(path.join(ctx.run.dir, 'audio', 'cuecheck.txt'))}；改 timeline.js 的打点或 mix.py 的起音`);
    return { ok: true };
  },
};

const OFFSCREEN_CLI = path.resolve(R('.'), '../offscreen/cli.mjs');
const offscreenEntry = ctx => path.join(ctx.film.dir, 'offscreen.mjs');
const offscreenArgs = (ctx, picked) => ['render', offscreenEntry(ctx), '--frames', `0:${ctx.frames}`, '--size', sizeArg(ctx), '--fps', String(ctx.fps),
  '--mode', picked.mode, '--encoder', picked.encoder, '--pix-fmt', picked.pixFmt, '--frame-hashes', 'off', ...queryArgs(ctx)];
function offscreenEncode(ctx) {
  if (ctx.closing) ctx.fail(1, 'session-closing', '这次运行已在收尾，不再启动离屏编码器探测', null);
  ctx.offscreenProbe = startEncodeProbe({ mode: ctx.opts.mode, encoder: ctx.opts.encoder, width: ctx.width, height: ctx.height, signal: ctx.signal });
  return ctx.offscreenProbe.pending;
}
// 离屏出片（--renderer offscreen）：同画幅、同帧率、同查询串，产物同样是 work/video.mp4，后面的封装、网页版、QA 不变。
// 帧数、画幅、帧率照样核对；GPU 记 Dawn 报告的适配器。
async function offscreenVideo(ctx) {
  assertNotAborted(ctx);
  if (!fs.existsSync(offscreenEntry(ctx))) ctx.fail(2, 'no-offscreen-entry', `--renderer offscreen 要作品目录里有 offscreen.mjs：${path.relative(process.cwd(), offscreenEntry(ctx))} 不存在`, '作品要写成双实现（A 路线页面与离屏共用场景），做法见 docs/offscreen/README.md 7.11；不是双实现就去掉 --renderer');
  const picked = await (ctx.offscreenProbe?.pending ?? offscreenEncode(ctx));
  const args = offscreenArgs(ctx, picked);
  assertNotAborted(ctx);
  const out = path.join(ctx.run.work, 'video.mp4');
  // 显卡秒：离屏渲染器写 --usage 计量文件（口径见 lib/usage.mjs），出片编排在它确认退出后只认定稿（tools/film/lib/session.mjs 的 addUsageRecord 同一做法）
  const usage = path.join(ctx.run.work, 'video.usage.json');
  (ctx.usageRecords ??= []).push(usage);
  // --usage 不进 offscreenArgs：那是缓存键的一部分，计量文件的位置每次不同。ipcStop：停止时先发 IPC 停止通知、等它写完定稿
  const r = await ctx.exec(process.execPath, [OFFSCREEN_CLI, ...args, '--out', out, '--usage', usage, '--json'],
    { label: '离屏出片（engine/offscreen/cli.mjs）', timeoutSec: ctx.opts.timeout || Math.round(240 + ctx.frames * 2), stallSec: ctx.opts.stall || 300, ipcStop: true, ...signalOpt(ctx) });
  assertNotAborted(ctx);
  let offData = null;
  try { offData = JSON.parse(String(r?.stdout ?? '').trim()).data ?? null; } catch { /* --json 的 stdout 只有信封；读不到就只记离屏 */ }
  const adapter = offData?.adapter ?? null;
  const name = [adapter?.vendor, adapter?.architecture].filter(Boolean).join(' ') || adapter?.description;   // description 在 Linux 上是驱动版本，厂商与架构更好认
  const gpu = `Dawn WebGPU（离屏）${name ? `：${name}` : ''}`;
  const info = await ctx.media.probe(ctx.exec, out);
  const bad = [];
  if (info.frames !== ctx.frames) bad.push(`帧数 ${info.frames}（应为 ${ctx.frames}）`);
  if (info.width !== ctx.width || info.height !== ctx.height) bad.push(`画幅 ${info.width}×${info.height}（应为 ${ctx.width}×${ctx.height}）`);
  if (Math.abs(info.fps - ctx.fps) > 1e-6) bad.push(`帧率 ${info.fpsRaw}（应为 ${ctx.fps}）`);
  if (bad.length) ctx.fail(4, 'video-contract', `离屏视频与作品描述不符：${bad.join('、')}`, '看 logs/video.log');
  ctx.gpu = gpu;
  const actualEnc = offData?.encoder || picked.encoder;
  const encoder = ctx.media.encoderInfo(out) || (actualEnc === 'nvenc' ? `h264_nvenc · preset p5 · cq ${offData?.cq ?? MASTER_CQ} High` : null);
  return { gpu, renderer: 'offscreen', frames: info.frames, color: info.color, pixFmt: info.pixFmt, encoder, mode: offData?.mode || picked.mode, args };
}

// 页面视频和三份 QA 记录的代码输入。离线判定、报告与预览服务各自独立更新。
const PAGE_VIDEO_FILES = [
  'page.mjs', 'video.mjs',
  ...['chunks', 'command', 'errors', 'ffmpeg', 'film', 'gpu', 'inject', 'lock', 'mux', 'patch-check', 'profiles',
    'record', 'server', 'slots', 'yuv', 'analysis-size', 'page-probe', 'page-qa', 'plate-edges', 'png',
    'qa-error', 'qa-process', 'qa-profiles', 'text-samples', 'video-stream-hash', 'visual-telemetry'].map(name => `lib/${name}.mjs`),
  'lib/qa-profiles.builtin.json', '../production/profiles.json', '../production/timeline.js',
  '../../core/foundation/cli.mjs', '../production/profiles.mjs', '../../core/foundation/config.mjs',
  '../../tools/env/lib/proc.mjs', '../../tools/env/lib/cli.mjs', '../../core/foundation/aigc.mjs',
];

const video = {
  id: 'video', title: '逐帧渲染（engine/render/video.mjs，或 --renderer offscreen 时 engine/offscreen/cli.mjs）',
  parallelGroup: 'audio-video',
  parallelBranch: 'video',
  parallelWhen: ctx => !usesOffscreenDaemon(ctx) && !isSoftwareVideoRender(ctx),
  key: ctx => {
    if (ctx.opts.renderer !== 'offscreen') {
      return ctx.hashJson({
        step: 'video@4', trees: pageTrees(ctx), args: videoArgs(ctx), qaProfile: ctx.profile.id,
        effectiveFilm: ctx.filmEffective?.picture ?? null,
        renderer: PAGE_VIDEO_FILES.map(f => (fs.existsSync(R(f)) ? ctx.fileHash(R(f)) : null)),
        playwright: ctx.tools.playwright, browser: ctx.tools.browser, ffmpeg: ctx.tools.ffmpeg,
        angle: process.env.BEIMING_ANGLE || null, chrome: process.env.BEIMING_CHROME || null, platform: `${process.platform}-${process.arch}`,
        frameTimeout: process.env.BEIMING_FRAME_TIMEOUT || null,
      });
    }
    return offscreenEncode(ctx).then(picked => ctx.hashJson({
      step: 'video-offscreen@3', trees: pageTrees(ctx), offscreen: ctx.hashTree(path.resolve(R('.'), '../offscreen')), args: offscreenArgs(ctx, picked).slice(2),
      encode: { mode: picked.mode, encoder: picked.encoder, pixFmt: picked.pixFmt, profile: picked.profile },
      deps: ['webgpu', 'three', '@napi-rs/canvas'].map(d => { try { return JSON.parse(fs.readFileSync(path.resolve(R('.'), `../../node_modules/${d}/package.json`), 'utf8')).version; } catch { return null; } }),
      platform: `${process.platform}-${process.arch}`,
    }));
  },
  outputs: ctx => ({ video: 'work/video.mp4', ...(ctx.opts.renderer === 'offscreen' ? {} : {
    telemetry: 'work/telemetry.json', texts: 'work/texts.json', plates: 'work/plates.json',
  }) }),
  // 整步复用缓存：这一轮没渲，不登记用量记录（出片编排据此记 0）
  restored: (ctx, meta) => { ctx.gpu = meta.gpu || ctx.meta.probe?.gpu || ctx.gpu; },
  async run(ctx) {
    assertNotAborted(ctx);
    // 显卡秒（口径见 lib/usage.mjs）：逐帧渲染器把它写在自己运行记录的 usage 里（离屏渲染器写 --usage 计量文件），
    // 出片编排在渲染器确认退出后读定稿（tools/film/lib/session.mjs）；起渲染器之前先登记记录的位置
    if (ctx.opts.renderer === 'offscreen') return offscreenVideo(ctx);
    const out = path.join(ctx.run.work, 'video.mp4');
    (ctx.usageRecords ??= []).push(`${out}.run.json`);
    const per = Math.ceil(ctx.frames / ctx.opts.workers);
    const timeoutSec = ctx.opts.timeout || Math.round(240 + per * (ctx.opts.gpu === 'required' ? 6 : 12));
    try {
      const qaFilm = ctx.filmEffective?.path || path.join(ctx.film.dir, 'film.json');
      const effectiveFilmArgs = ctx.filmEffective?.path && ctx.supports('video.mjs', '--effective-film')
        ? ['--effective-film', ctx.filmEffective.path,
           ...(path.resolve(ctx.film.dir) !== path.resolve(ctx.film.pageDir) && ctx.supports('video.mjs', '--film-dir')
             ? ['--film-dir', ctx.film.dir] : [])]
        : [];
      await ctx.exec(process.execPath, [R('video.mjs'), ctx.film.pageDir, ...videoArgs(ctx), ...effectiveFilmArgs, '--out', out, '--qa-records', ctx.run.work, '--qa-film', qaFilm],
        // ipcStop：停止时先发 IPC 停止通知、等它自己收尾写完定稿（跨平台，Windows 上不能靠信号），等不到再结束进程树
        { label: '逐帧渲染（video.mjs）', timeoutSec, stallSec: ctx.opts.stall || 300, ipcStop: true, ...signalOpt(ctx) });
    } finally {
      // video.mjs 在部分失败路径上会留下 .segs-*（加固计划 TOOLS-08）：段目录只会出现在输出旁，这里统一扫掉
      for (const n of fs.existsSync(ctx.run.work) ? fs.readdirSync(ctx.run.work) : []) if (n.startsWith('.segs-')) fs.rmSync(path.join(ctx.run.work, n), { recursive: true, force: true });
    }
    assertNotAborted(ctx);
    const gpu = renderedGpu(out) || ctx.meta.probe?.gpu || null;
    const info = await ctx.media.probe(ctx.exec, out);
    const bad = [];
    if (info.frames !== ctx.frames) bad.push(`帧数 ${info.frames}（应为 ${ctx.frames}）`);
    if (info.width !== ctx.width || info.height !== ctx.height) bad.push(`画幅 ${info.width}×${info.height}（应为 ${ctx.width}×${ctx.height}）`);
    if (Math.abs(info.fps - ctx.fps) > 1e-6) bad.push(`帧率 ${info.fpsRaw}（应为 ${ctx.fps}）`);
    if (bad.length) ctx.fail(4, 'video-contract', `逐帧视频与作品描述不符：${bad.join('、')}`, '多半是页面 DUR 与 film.json 不一致，或渲染中途丢帧；看 logs/video.log');
    ctx.gpu = gpu;
    return { gpu, workers: ctx.opts.workers, frames: info.frames, color: info.color, pixFmt: info.pixFmt, encoder: ctx.media.encoderInfo(out), args: videoArgs(ctx) };
  },
};

// 实际用的 GPU：渲染器 v2 写在运行记录 <输出>.run.json 的 gpu.renderer（日志文字不作接口，见 engine/render/README.md 第 9 节）；
// 读不到时退回页面探测（probe）看到的同一个 GPU 字符串
function renderedGpu(out) {
  try { const rec = JSON.parse(fs.readFileSync(`${out}.run.json`, 'utf8')); return rec.gpu?.renderer || rec.actualDevice || null; } catch { return null; }
}

// 传给 video.mjs 的参数：画幅、帧率、路数、查询串；页面帧率与档位不同的工作版加 --any-fps。
// 渲染器 v2（P04）认 --gpu / --profile 时一并传（看 video.mjs 的用法文字，不写死版本）。--profile 只在画幅与帧率正好是档位的
// 时候传：v2 把「--size 与档位不一致」当用法错误，而预演（半分辨率）与 --size 改画幅的工作版本来就不按档位出。
// 档位换了帧率时 video.mjs 拿作品目录里 film.json 的帧数核对会必然不符（它不读运行目录的生效描述）：这时也加 --any-fps，
// 帧数已由 probe 步骤按本次规格核对过（round(DUR × fps) = ctx.frames）。
export function videoArgs(ctx) {
  const a = ['--size', sizeArg(ctx), '--fps', String(ctx.fps), '--workers', String(ctx.opts.workers), ...queryArgs(ctx)];
  if (ctx.anyFps || ctx.fps !== ctx.film.fps) a.push('--any-fps');
  if (ctx.supports('video.mjs', '--gpu')) a.push('--gpu', ctx.opts.gpu);
  // --size 的工作版：档位对象的画幅已被换成 --size（sizeOverride），不能再把档位交给 video.mjs
  const onProfile = !ctx.profile.custom && !ctx.profile.sizeOverride && ctx.width === ctx.profile.width && ctx.height === ctx.profile.height && ctx.fps === ctx.profile.fps;
  if (onProfile && ctx.supports('video.mjs', '--profile')) a.push('--profile', ctx.profile.id);
  return a;
}

// 音画封装用哪一个：渲染器 v2 的 Node 封装（engine/render/lib/mux.mjs，三个平台都不要 sh，响度目标按档位）在就用它；
// 否则用 engine/render/mux.sh（要 POSIX sh，响度目标固定 −14 LUFS / 真峰值 −1.2 dBTP）。两者对完整标记的输入都逐位复制画面。
export const MUX_NODE = R('lib/mux.mjs');
export const muxerOf = () => (fs.existsSync(MUX_NODE) ? 'node' : 'sh');

export const mux = {
  id: 'mux', title: '音画封装（engine/render/lib/mux.mjs 或 mux.sh）',
  key: ctx => ctx.hashJson({
    step: 'mux@3', video: ctx.fileHash(ctx.art.video), mix: ctx.art.mix ? ctx.fileHash(ctx.art.mix) : null, fps: ctx.fps, frames: ctx.frames,
    muxer: muxerOf() === 'node' ? ['node', ctx.hashTree(R('lib')), ctx.profile.custom ? null : ctx.profile.id] : ['sh', ctx.fileHash(R('mux.sh'))], ffmpeg: ctx.tools.ffmpeg,
  }),
  outputs: () => ({ master: 'master.mp4' }),
  async run(ctx) {
    const out = path.join(ctx.run.dir, 'master.mp4'), tmp = path.join(ctx.run.work, 'master.partial.mp4');
    const which = muxerOf();
    let loud = null, copied = true;
    // mux.sh 的响度目标固定为 −14 LUFS / 真峰值 −1.2 dBTP；档位要别的目标（broadcast −23）时它做不到（Node 封装按档位归一）
    if (which === 'sh' && ctx.art.mix && Number.isFinite(ctx.profile.lufs) && Math.abs(ctx.profile.lufs - MUX_SH_LUFS) > 0.05) {
      const msg = `档位 ${ctx.profile.id} 要 ${ctx.profile.lufs} LUFS，engine/render/mux.sh 只会归一到 ${MUX_SH_LUFS} LUFS`;
      if (ctx.final) ctx.fail(4, 'mux-loudness-target', msg, '换 −14 LUFS 的档位出片，或等渲染器 v2 的 Node 封装 engine/render/lib/mux.mjs 按档位归一');
      ctx.warn('mux-loudness-target', `${msg}：工作版照出，QA 的响度项会判不过`);
    }
    try {
      if (!ctx.art.mix) {
        ctx.warn('silent-film', '没有声音：母版里放一条静音 AAC（48 kHz 立体声），响度检查应按无声片处理');
        await ctx.media.muxSimple(ctx.exec, { video: ctx.art.video, audio: null, out: tmp, duration: ctx.frames / ctx.fps, logFile: ctx.logFile('mux') });
      } else if (which === 'node') {
        const args = [MUX_NODE, ctx.art.video, ctx.art.mix, tmp, String(ctx.fps), '0', '--frames', String(ctx.frames), ...(ctx.profile.custom ? [] : ['--profile', ctx.profile.id]), '--json'];
        const r = await ctx.exec(process.execPath, args, { label: '音画封装（lib/mux.mjs）', timeoutSec: ctx.opts.timeout || 1800, stallSec: 600 });
        let j = null;
        try { j = JSON.parse(r.stdout); } catch { /* 下面按缺结果处理 */ }
        const L = j?.data?.loudness || {};
        loud = { integratedLUFS: L.I != null ? Number(L.I) : null, truePeakDbTP: L.truePeak != null ? Number(L.truePeak) : null, target: L.target ?? null, by: 'engine/render/lib/mux.mjs（ebur128）' };
        copied = j?.data?.video?.copied !== false;
      } else {
        const r = await ctx.exec(ctx.sh || 'sh', [R('mux.sh'), ctx.art.video, ctx.art.mix, tmp, String(ctx.fps), '0'], { label: '音画封装（mux.sh）', timeoutSec: ctx.opts.timeout || 1800, stallSec: 600 });
        const I = /I:\s*(-?[\d.]+)\s*LUFS/.exec(r.stdout), P = /Peak:\s*(-?[\d.]+)\s*dBFS/.exec(r.stdout);
        loud = { integratedLUFS: I ? Number(I[1]) : null, truePeakDbTP: P ? Number(P[1]) : null, by: 'mux.sh 末尾的 ebur128 摘要' };
        copied = /直接拷贝/.test(r.stdout);
      }
      fs.renameSync(tmp, out);
    } finally { fs.rmSync(tmp, { force: true }); }
    return { loudness: loud, muxer: !ctx.art.mix ? 'ffmpeg 复制画面 + 静音 AAC' : which === 'node' ? 'engine/render/lib/mux.mjs' : 'engine/render/mux.sh', videoCopied: copied, encoder: ctx.media.encoderInfo(out) };
  },
};
const MUX_SH_LUFS = -14;

// 预演：不经 mux.sh（不重编码画面、不做响度归一）；声音用作品混音，没有就按事件与切点生成提示音
export const preview = {
  id: 'preview', title: '预演封装（复制画面 + 临时声）',
  outputs: () => ({ animatic: 'animatic.mp4' }),
  async run(ctx) {
    let audio = ctx.art.mix || null, temp = audio ? 'mix' : 'none';
    if (!audio && (ctx.cuts.length || ctx.markFrames.length)) {
      audio = path.join(ctx.run.work, 'clicks.wav');
      ctx.media.clickTrack({ file: audio, frames: ctx.frames, fps: ctx.fps, marks: [...ctx.markFrames.map(f => ({ frame: f, kind: 'event' })), ...ctx.cuts.map(f => ({ frame: f, kind: 'cut' }))] });
      temp = 'clicks';
    }
    await ctx.media.muxSimple(ctx.exec, { video: ctx.art.video, audio, out: path.join(ctx.run.dir, 'animatic.mp4'), duration: ctx.frames / ctx.fps, logFile: ctx.logFile('preview') });
    return { tempSound: temp };
  },
};

export function pageSteps({ kind = 'build' } = {}) {
  return kind === 'animatic' ? [probe, mix, video, preview] : [probe, mix, cuecheck, video, mux];
}

export const PAGE_STEP_IDS = { build: ['probe', 'mix', 'cuecheck', 'video', 'mux'], animatic: ['probe', 'mix', 'video', 'preview'] };

// 旧入口（保留一个版本）：转调统一出片命令；--skip-video 等价于 --to cuecheck。
// 参数、--help、--json 与退出码按命令约定库（core/foundation/cli.mjs）；退出码就是统一出片命令的退出码。
export const legacyCommand = defineCommand({
  name: 'c:build',
  summary: '旧入口：已并入统一出片命令 beiming film build（本命令转调它，保留一个版本）',
  usage: ['node engine/render/build.mjs <影片目录> [--workers N] [--skip-video] [--json]'],
  description: ['等价于 node tools/film/cli.mjs build <影片目录> [--workers N] [--to cuecheck]；产物在 <影片目录>/out/<run-id>/。新命令见 beiming film build --help。'],
  positionals: [{ name: 'film', label: '<影片目录>', describe: '作品目录，例如 films/my-film' }],
  options: {
    workers: { type: 'integer', min: 1, max: 32, arg: '<N>', describe: '页面渲染并行路数（默认 4）' },
    'skip-video': { type: 'boolean', describe: '只做声音与拍点核对（等价 --to cuecheck）' },
  },
  exitCodes: { 0: '成功', 1: '运行失败', 2: '用法错误', 3: '缺环境', 4: '契约 / QA / 闸门不通过', 5: '作品被占用', 124: '超时', 130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理' },
  async run(ctx) {
    const args = ['build', ctx.args.film, ...(ctx.opts.workers ? ['--workers', String(ctx.opts.workers)] : []), ...(ctx.opts['skip-video'] ? ['--to', 'cuecheck'] : []), '--json'];
    process.stderr.write(`[迁移提示] engine/render/build.mjs 已并入 beiming film build；本次转调 node tools/film/cli.mjs ${args.join(' ')}\n`);
    const p = spawnSync(process.execPath, [path.join(ROOT, 'tools/film/cli.mjs'), ...args], { cwd: process.cwd(), stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 64 << 20 });
    let env = null;
    try { env = JSON.parse(p.stdout); } catch { /* 下面按失败处理 */ }
    if (!env) return { exitCode: p.status ?? 1, error: { code: 'failure.film-cli', message: `统一出片命令没有给出结果（退出码 ${p.status ?? p.signal}）`, hint: '看上面 stderr 的输出' } };
    if (!ctx.json && env.ok) ctx.out(`出片完成：${env.data?.runDir || env.runJson}`);
    return { exitCode: env.exitCode, error: env.error, outputs: env.outputs, runJson: env.runJson, warnings: env.warnings, data: env.data };
  },
});

if (isMain(import.meta.url)) await runCli(legacyCommand);
