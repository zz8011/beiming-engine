// 北冥仓库 · 出片编排 · 一次运行的上下文：作品、档位、运行目录、作品锁、隔离的 TMPDIR、旧位置工作区、信号处理与 run.json。
//   const plan = planSession({ kind, filmArg, opts })   开运行目录之前的全部用法与契约检查（不写文件、不起进程），出错就在这里抛
//   const ctx = await openSession({ command, kind, filmArg, opts, plan })   kind = build | animatic | stills | render（不给 plan 时内部先 plan）
//   … 跑步骤 …
//   await closeSession(ctx, { error, complete })   无论成败都调用：结束子进程、还原旧位置、删临时目录、写 run.json、更新 latest、放锁
// 本次规格（画幅、帧率、帧数）与 film.json 不同、又要交给机器 QA 时（--profile 换了档位），运行目录里另写一份换算好的
// film.effective.json（tools/film/lib/effective.mjs），QA 的 --film 指向它；run.json 的 filmEffective 记来源与改动。
// latest 指针：整条链跑完且没有失败就更新（含 --no-qa 与 --size 的工作版，它们的 run.json 分别记 blocked、rendered）；
// --to 提前停、失败、被中断都不更新。作品描述包（engine/production/state.js）按它找「最近一次运行」，再看那次的 kind 与 status。
// run.json 字段（附录 C8，兼容 engine/production/project.js 的 validateRenderResult）：
//   schemaVersion 1、kind、final、status、outcome、projectId、shotId（整片 film）、route、backend、sourceCommit、dirty、argv、rerun、
//   tools{node,playwright,browser,ffmpeg,python?,r3d?}、actualDevice、actualGraphicsBackend、actualEncoder、softwareFallback、
//   profile、expected、output{path,sha256,width,height,fps,frames,pixFmt,color,audio}、outputs[{path,sha256,kind}]、
//   frameHashes（解码后的逐帧 md5）、audioHash（声音解码后的 md5，没有音轨是 null）、timing{步骤: 秒}、steps[]、technicalAcceptance{status, evidence[], by}、
//   creativeAcceptance{status, reviews[]}、gates、warnings[]、notes[]、error、legacyRestored[]、repoTouched[]
// status 用 RenderResult 的取值，含义与校验器一致（validateRenderResult）：
//   passed   技术验收通过：build 由机器 QA 门（P07）判定；stills / render / animatic 不是交付件，由编排器核对规格（帧数、画幅、帧率、音轨）
//   rendered 非交付件跑完（作品描述包合入后的取值）：stills / render / animatic，以及按 --size 改画幅的 build 工作版；不跑交付 QA，规格核对在 specCheck
//   failed   运行出错，或 QA 硬门不过
//   blocked  没能完成技术验收：缺环境、作品被占用、用法错误；或画面已出但 QA 没跑（P07 未提供、--no-qa、--to 提前停；
//            作品描述包合入前，--size 的工作版也记 blocked）
//   accepted 只由 final 闸的用户认可写入（film review approve final），不由出片命令写
// outcome 记编排本身的结果：complete（整条链跑完）· partial（--to 提前停）· failed · interrupted
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { EXIT, FilmError, asFilmError } from './exit.mjs';
import { ROOT, rel, gitInfo, toolVersions, findPython, hashTree, hashJson, fileHash, sha256File } from './repo.mjs';
import { preflight as envPreflight } from '../../env/preflight.mjs';
import { USAGE_RECEIPT_ENV, writeUsageReceipt } from '../../../engine/render/lib/usage.mjs';
import { OUTPUTS_MANIFEST_ENV, SAME_PRESS_MS } from '../../../core/foundation/cli.mjs';
import { fontsCheck } from './fonts.mjs';
import { soundPrecheck } from './early-checks.mjs';
import { pythonEnv } from '../../../core/foundation/python.mjs';
import { findSh, shFix } from '../../env/lib/sh.mjs';
import { loadFilm, cutsOf, resolveRenderer } from './spec.mjs';
import { resolveProfile, framesAt } from './profiles.mjs';
import { differs, mapTimelineFrame, retimeShots, writeEffectiveFilm } from './effective.mjs';
import { resolveAudioFirstPlan, writeAudioFirstOtio } from './audio-first.mjs';
import { parseSize } from './args.mjs';
import { createRunDir, acquireLock, setLatest, writeAtomic } from './rundir.mjs';
import { exec as rawExec, killAll, isolatedEnv } from './proc.mjs';
import { Legacy } from './legacy.mjs';
import { supports } from './caps.mjs';
import * as media from './media.mjs';
import { envelope, emit } from './output.mjs';

let current = null;
let signalled = false, signalledAt = 0;
// 不走 openSession 的命令（check、qa）登记自己的收尾（删临时目录、放锁），收到中断时一并执行
const cleanups = new Set();
export function onInterrupt(fn) { cleanups.add(fn); return () => cleanups.delete(fn); }

// 收到中断：结束子进程树、还原旧位置、写 run.json、放锁，再按附录 C2 输出信封（--json 时 stdout 仍只有一个对象），以 130 / 143 退出。
// 收到信号之后，正在跑的子命令再怎么结束（子进程被杀而抛错）都不再输出结果：唯一的信封由这里写（tools/film/cli.mjs 用 wasSignalled 判断）。
// 信封里带到停止那一刻为止已花的显卡秒（data.cost），量不准时改带 data.costGap（缺口的原因；只有登记了计量的命令带二者之一，见 METERED_COMMANDS）。
// 收尾期间挡下别处的退出（例如浏览器启动器默认的信号处理会自己以 130 退出），等信封写完再退。
// 收尾有时限 STOP_DEADLINE_MS：发信封前按单调时钟复查，过了截止就不发信封直接退出；另有一个独立线程的看门狗，
// 主线程卡在同步操作上（定时器排不上）时到点照样结束本进程，那种情况同样没有信封、不带用量。
// 再按一次立即退出（不再等清理）；离第一次不到 SAME_PRESS_MS 的是同一次按键的重复，不算。不能发信号的场合（Windows）用 IPC 消息 { type: 'stop' } 通知，按 SIGTERM 处理。
export const STOP_DEADLINE_MS = 30000;
export const wasSignalled = () => signalled;
const realExit = process.exit.bind(process);
function startWatchdog(deadlineNs) {
  try {
    // 独立线程里的定时器不受主线程阻塞影响，与主线程共用同一个单调截止点（process.hrtime.bigint 跨线程同源；不用 require/import，CJS 与 ESM 通用）
    const w = new Worker(`const deadline = ${deadlineNs}n;
function check() {
  const left = Number(deadline - process.hrtime.bigint()) / 1e6;
  if (left <= 0) { process.kill(${process.pid}, 'SIGKILL'); return; }
  setTimeout(check, Math.ceil(left));
}
check();`, { eval: true });
    w.unref();
  } catch { /* 起不来就只剩主线程的定时器 */ }
}
function onSignal(sig) {
  const code = sig === 'SIGINT' ? EXIT.SIGINT : sig === 'SIGTERM' ? EXIT.SIGTERM : 129;
  if (signalled) { if (performance.now() - signalledAt >= SAME_PRESS_MS) realExit(code); return; }
  signalled = true; signalledAt = performance.now();
  const deadlineNs = process.hrtime.bigint() + BigInt(STOP_DEADLINE_MS) * 1_000_000n;
  process.exit = () => {};   // 停止期间别处的退出一律挡下；只有下面的 realExit 真正退出
  process.stderr.write(`\n收到 ${sig}：结束子进程、还原旧位置、写 run.json 后退出……\n`);
  setTimeout(() => realExit(code), STOP_DEADLINE_MS);   // 不 unref：收尾卡在没有句柄的等待上时，也由它按退出码结束
  startWatchdog(deadlineNs);
  const ctx = current;
  const err = new FilmError(code === 129 ? EXIT.SIGTERM : code, 'interrupted', `收到 ${sig}，已中断并清理`, '原因排除后重跑；输入没变的步骤会复用缓存');
  const argv = process.argv.slice(2);
  (ctx ? closeSession(ctx, { error: err, complete: false }) : killAll())
    .catch(() => {})
    .finally(() => {
      for (const fn of cleanups) { try { fn(); } catch { /* 尽力而为 */ } }
      // 收尾里的同步操作可能把定时器拖过截止：过了就不发信封（不带过时的用量），直接退出
      if (process.hrtime.bigint() >= deadlineNs) return realExit(code);
      const outputs = ctx ? [...ctx.outputs] : [];
      const runJson = ctx ? rel(path.join(ctx.run.dir, 'run.json')) : null;
      if (runJson && fs.existsSync(path.join(ROOT, runJson))) outputs.push({ path: runJson, sha256: sha256File(path.join(ROOT, runJson)), kind: 'run-json' });
      const env = envelope({ command: argv[0] && !argv[0].startsWith('-') ? `film ${argv[0]}` : 'film', exitCode: code, error: err, outputs, runJson, warnings: ctx?.warnings || [], data: ctx ? usageData(ctx) : null });
      if (process.hrtime.bigint() >= deadlineNs) return realExit(code);
      emit(env, { json: argv.includes('--json') });
      // 管道上的 stdout 在 macOS 是异步写：等信封写完再退出（最多 1 秒）
      const bye = () => realExit(code);
      setTimeout(bye, 1000);
      try { process.stdout.write('', bye); } catch { bye(); }
    });
}

export function installSignals() {
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, onSignal);
  if (process.send) {
    process.on('message', m => { if (m?.type === 'stop') onSignal('SIGTERM'); });
    process.channel?.unref();   // IPC 通道不让进程在正常结束后挂着
  }
}

// ANGLE 的渲染器字符串（或离屏出片记的「Dawn WebGPU（离屏）：适配器」）→ { device, backend }
export function parseGpu(s) {
  if (!s) return { device: null, backend: null };
  const off = /^Dawn WebGPU（离屏）(?:：(.+))?$/.exec(s.trim());   // --renderer offscreen（engine/render/build.mjs 的 offscreenVideo）
  if (off) return { device: off[1] || 'Dawn 适配器', backend: 'WebGPU / Dawn（离屏）' };
  const m = /^ANGLE \((.*)\)$/.exec(s.trim());
  const body = m ? m[1] : s;
  const backend = /Metal/i.test(body) ? 'Metal' : /Vulkan/i.test(body) ? 'Vulkan' : /Direct3D11|D3D11/i.test(body) ? 'D3D11' : /OpenGL/i.test(body) ? 'OpenGL' : null;
  let device = null;
  const r = /Renderer:\s*([^,]+)/.exec(body);
  if (r) device = r[1].trim();
  else {
    const v = /Vulkan [\d.]+ \((.+?) \(0x[0-9A-Fa-f]+\)\)/.exec(body);
    if (v) device = v[1].trim();
    else { const d = /,\s*([^,]+?)\s*(?:\(0x[0-9A-Fa-f]+\))?\s*(?:Direct3D|D3D)/.exec(body); if (d) device = d[1].trim(); }
  }
  return { device: device || s, backend: backend ? `WebGL2 / ANGLE ${backend}` : 'WebGL2 / ANGLE' };
}

// 开运行目录之前的全部检查与换算：作品描述、页面目录、--size / --final、交付档位、B 路线的档位一致性、--audio、本次规格
// （画幅、帧率、帧数、镜头表）。不写任何文件、不起进程：用法或契约有问题都在这里抛（退出码 2 / 4），
// build 的 --waive 在它之后才写审片记录，所以用法错误不会留下记录。
export function planSession({ kind, filmArg, opts }) {
  const warnings = [], notes = [];
  const film = loadFilm(filmArg, { page: opts.page ? path.resolve(opts.page) : null });
  warnings.push(...film.warnings);
  const useOffscreen = resolveRenderer(film, opts.renderer) === 'offscreen';
  const usesPage = film.route !== 'b' && !useOffscreen && (film.route !== 'd' || film.pathtrace?.overlay === 'page');
  if (usesPage && !fs.existsSync(path.join(film.pageDir, 'index.html'))) {
    throw new FilmError(EXIT.USAGE, 'page-missing', `页面目录 ${rel(film.pageDir)} 下没有 index.html`, film.pageDir === film.dir ? '页面型作品（A / C）要有 index.html；用 film new 生成的作品自带' : '检查 --page 或 film.json 的 page');
  }
  const rp = path.relative(ROOT, film.pageDir);
  if ((usesPage || useOffscreen) && (rp.startsWith('..') || path.isAbsolute(rp))) {
    throw new FilmError(EXIT.USAGE, 'page-outside', `页面目录 ${film.pageDir} 不在仓库里：页面由仓库根的本地服务器提供`, '把作品放在仓库的 films/ 下（beiming new 生成的就是）');
  }
  if (film.route === 'd') {
    const entryFile = path.resolve(film.pathBase, film.entry || 'scene.ts');
    if (!fs.existsSync(entryFile)) {
      throw new FilmError(EXIT.USAGE, 'entry-missing', `${rel(film.dir)} 下找不到光追场景入口 ${film.entry || 'scene.ts'}`, 'D 路线作品默认以 scene.ts 为入口；用 beiming new d <名字> 生成');
    }
  }
  // B：原生运行时按真实路径打包 film.tsx，作品目录若是指向仓库外的链接，../../engine/native 就找不到
  if (film.route === 'b') {
    let real = film.dir;
    try { real = fs.realpathSync(film.dir); } catch { /* 上面已确认存在 */ }
    const rr = path.relative(fs.realpathSync(ROOT), real);
    if (rr.startsWith('..') || path.isAbsolute(rr)) throw new FilmError(EXIT.USAGE, 'native-outside', `B 路线作品目录的真实位置不在仓库里（${real}）：原生运行时按真实路径打包 film.tsx，../../engine/native 会找不到`, '把作品目录本身放进仓库的 films/ 下（不要用指向仓库外的链接）');
  }
  if (opts.size && opts.final) throw new FilmError(EXIT.USAGE, 'size-final', '--final 只按交付档位出片，不能再用 --size 改画幅', '要别的画幅就换档位：--profile <档位>');
  const size = opts.size ? parseSize(opts.size) : null;
  if (size && film.route === 'b') throw new FilmError(EXIT.USAGE, 'size-native', 'B 路线的画幅来自 film.json（native.mjs 与 film.tsx 都读它），不能用 --size 覆盖', '改 film.json 的 size');
  const profile = resolveProfile(film, { override: opts.profile || null, size }, warnings);
  let width = profile.width, height = profile.height;
  if (kind === 'animatic' && film.route !== 'b' && !size) {
    const even = v => Math.max(16, Math.round(v / 4) * 2);
    width = even(width); height = even(height);
    notes.push({ code: 'animatic-half', message: film.route === 'd' ? `预演按半分辨率 ${width}×${height} 渲染（preview 档，${film.pathtrace?.animaticSpp || 4} SPP）` : `预演按半分辨率 ${width}×${height} 渲染，后期开关由页面读 previs=1 决定` });
  }
  if (opts.final && profile.custom) throw new FilmError(EXIT.CONTRACT, 'profile-required', '终渲要按明确的交付档位出片，但 film.json 没有 output.profile', `在 film.json 写 output.profile，或加 --profile <档位>（新作品默认 web-1080p24，决定 D07）`);
  // 终渲只按作品交付清单（film.json 的 deliveries）里的档位出片：作品描述包的状态机只认这些档位的 QA 报告
  const deliveries = Array.isArray(film.raw?.deliveries) ? film.raw.deliveries.filter(x => typeof x === 'string') : [];
  if (opts.final && deliveries.length && !deliveries.includes(profile.id) && profile.id !== film.profileId) {
    throw new FilmError(EXIT.CONTRACT, 'profile-not-delivery', `终渲档位 ${profile.id} 不在作品的交付清单里（film.json 的 deliveries：${deliveries.join('、')}）`,
      `把 ${profile.id} 加进 film.json 的 deliveries 后再终渲；只想看看效果就去掉 --final 出工作版`);
  }
  const fps = profile.fps;
  let frames = framesAt(film, fps, warnings);
  if (film.route === 'b' && (profile.width !== film.width || profile.height !== film.height || fps !== film.fps)) {
    throw new FilmError(EXIT.CONTRACT, 'profile-native-mismatch', `档位 ${profile.id} 要 ${profile.width}×${profile.height}@${fps}，但 B 作品的 film.json 是 ${film.width}×${film.height}@${film.fps}（原生渲染按 film.json 出片）`,
      `改 film.json 的 size / fps 与档位一致，或换档位（--profile）`);
  }
  // 镜头表按本次帧率换算（与生效描述 film.effective.json 同一个函数）；有镜头换算后一帧不剩时在这里拒绝
  const k = fps / film.fps;
  let shots = k === 1 ? film.shots : retimeShots(film.shots, k, frames, { oldFrames: film.frameCount });
  let query = opts.query || '';
  if (kind === 'animatic') query = query ? `${query}&previs=1` : 'previs=1';
  const audio = opts.audio ? audioOverride(film, opts.audio) : film.audio;
  let audioFirst = null;
  if (opts.audioFirst) {
    if (film.route === 'b') {
      throw new FilmError(
        EXIT.CONTRACT,
        'audio-first-native-unsupported',
        'B 路线（原生）按 film.json 与 native.audio 静态出片，暂不支持 --audio-first 动态回填帧长',
        '先在 film.json 更新镜头与帧数，或使用 A / C / D 路线执行 --audio-first',
      );
    }
    audioFirst = resolveAudioFirstPlan({ film, audio, fps, shots, width, height });
    shots = audioFirst.shots;
    frames = audioFirst.frames;
  }
  const cuts = cutsOf(shots);
  const newShotsById = new Map(shots.map(s => [s.id, s]));
  const events = film.events.map(e => ({
    id: e.id,
    frame: mapTimelineFrame(e.frame, {
      origShots: audioFirst ? film.shots : [],
      newShotsById: audioFirst ? newShotsById : new Map(),
      k,
      frames,
      isEnd: false,
    }),
  })).filter(e => e.frame >= 0 && e.frame < frames);
  const markFrames = [...new Set(events.map(e => e.frame))];
  const outRoot = opts.outRoot ? path.resolve(opts.outRoot) : film.outRoot;
  // --size 改了画幅的 build 是工作版、不是交付件：交付 QA 按档位查画幅必然不过，所以不跑，只核对规格（见 commands/build.mjs）
  const sizeWork = kind === 'build' && !!size;
  if (sizeWork) warnings.push({ code: 'size-not-deliverable', message: `按 --size ${size[0]}x${size[1]} 改了画幅：这是工作版，不是交付件——不跑机器 QA（档位 ${profile.id} 要 ${profile.baseWidth}×${profile.baseHeight}），只核对帧数、画幅、帧率与音轨；要交付请换档位：--profile <档位>` });
  // 本次规格与 film.json 不同、又要交给机器 QA 的（页面型路线的 build），或启用 --audio-first 改写了镜头/总帧数：开运行目录后写生效描述
  const effective = kind === 'build' && film.route !== 'b' && (Boolean(audioFirst) || (!sizeWork && differs(film, { width, height, fps, frames })));
  return { film, profile, width, height, fps, frames, shots, cuts, events, markFrames, query, audio, audioFirst, outRoot, size, sizeWork, effective, warnings, notes };
}

/** 本片字体子集没生成或过期就退出。和 planSession 分开：新片要先判流程，需求都没写就不必先报缺字体。 */
export function assertFonts(film) {
  const fonts = fontsCheck(film);
  if (fonts && !fonts.ok) throw new FilmError(fonts.exitCode, fonts.code, fonts.message, fonts.hint);
}

export async function openSession({ command, kind, filmArg, opts, plan = null, preflightFn = preflight }) {
  const p = plan || planSession({ kind, filmArg, opts });
  const { film, profile, width, height, fps, frames, shots, cuts, events, markFrames, query, audio, outRoot, warnings, notes } = p;
  assertFonts(film);

  const repoBefore = repoSnapshot();
  const lock = acquireLock(outRoot, { command, kind }, warnings);
  let run;
  try { run = createRunDir(outRoot); } catch (e) { lock.release(); throw e; }
  const py = await findPython(process.env);
  const tools = toolVersions({ python: py });
  const git = gitInfo();
  // 子进程环境：TMPDIR 指到运行目录（结束整体删掉）；Python 子进程统一 UTF-8 输出、PYTHONPATH 前置仓库根（tools/env/py.mjs 同口径）；
  // PYTHON 指向选中的解释器，给 .sh 声音脚本与 engine/native/prepare.mjs 这类按旧约定读 PYTHON 的入口；
  // 独立计量回执与产物清单环境变量由本编排进程独享并统一写出，不透传给子渲染器（防止多路静帧互相覆盖）
  const usageReceiptFile = process.env[USAGE_RECEIPT_ENV] || null;
  const env = pythonEnv(isolatedEnv(process.env, run.tmp), { root: ROOT });
  delete env[USAGE_RECEIPT_ENV];
  delete env[OUTPUTS_MANIFEST_ENV];
  if (py.ok) env.PYTHON = py.executable;
  const sh = findSh({ env: process.env });

  const ctx = {
    command, kind, final: !!opts.final, opts, film, profile, width, height, fps, frames, shots, cuts, events, markFrames, query, audio,
    outRoot, run, lock, pyInfo: py, python: py.cmd, pythonArgs: py.args, pythonExe: py.executable, sh: sh.path, tools, git, env, usageReceiptFile, warnings, notes, startedAt: new Date().toISOString(), repoBefore,
    art: {}, meta: {}, steps: [], timing: {}, qa: null, technical: null, gpu: null, nativeDevice: null, r3d: null, ptRuntime: null, outputs: [],
    sizeWork: !!p.sizeWork, filmEffective: null,
    // 混音一出来就查声画（engine/render/build.mjs 的 mix、B 的 prepare 调）
    afterMix: soundPrecheck,
    legacy: new Legacy(path.join(run.work, 'legacy-backup')), media, rel, hashTree, hashJson, fileHash, supports,
    log: m => process.stderr.write(`${m}\n`),
    warn: (code, message) => { warnings.push({ code, message }); process.stderr.write(`[警告] ${message}\n`); },
    note: (code, message) => { notes.push({ code, message }); },
    fail: (exitCode, code, message, hint) => { throw new FilmError(exitCode, code, message, hint); },
    logFile: step => path.join(run.logs, `${step}.log`),
    relLog: step => rel(path.join(run.logs, `${step}.log`)),
  };
  // Python 命令行：[解释器, [解释器自带参数（Windows 的 py -3.12）, ...args]]，用法 ctx.exec(...ctx.py([脚本, 参数]), 选项)
  ctx.py = args => [ctx.python || 'python3', [...(ctx.pythonArgs || []), ...args]];
  // 子进程默认在仓库根运行、用隔离的 TMPDIR，输出记进当前步骤的日志。
  // 收尾开始（closeSession）之后不再起新的子进程：还在跑的步骤（并行的几路静帧）不会在清点子进程之后又起一个没人核验、没人计量的渲染
  ctx.exec = (cmd, args, o = {}) => {
    if (ctx.closing) return Promise.reject(new FilmError(EXIT.RUN, 'session-closing', `这次运行已在收尾，不再启动 ${o.label || path.basename(cmd)}`, null));
    const logFile = o.logFile !== undefined ? o.logFile : (ctx.currentStep ? ctx.logFile(ctx.currentStep) : null);
    return rawExec(cmd, args, { cwd: ROOT, env: ctx.env, ...o, logFile }).then(
      r => { if (r?.exited === false) ctx.exitUnconfirmed = true; return r; },
      e => { if (e?.details?.exited === false) ctx.exitUnconfirmed = true; throw e; },
    );
  };
  ctx.statusVocab = await knownStatuses();
  current = ctx;
  try {
    if (p.effective) {
      const eff = writeEffectiveFilm(run.dir, film, {
        profileId: profile.custom ? null : profile.id,
        width, height, fps, frames,
        ...(p.audioFirst ? { shots: p.shots, extraChanges: p.audioFirst.changes } : {}),
      });
      ctx.filmEffective = eff;
      addOutput(ctx, eff.path, 'film-effective');
      ctx.note('film-effective', `本次规格 ${width}×${height}@${fps} fps × ${frames} 帧与 film.json（${film.width}×${film.height}@${film.fps} × ${film.frameCount}）不同：机器 QA 用运行目录里的 film.effective.json（${eff.changes.join('；')}）`);
    }
    if (p.audioFirst) {
      const otioOut = writeAudioFirstOtio(run.dir, p.audioFirst.otio);
      ctx.art.otio = otioOut.path;
      ctx.audioFirst = { otio: otioOut.path, measured: p.audioFirst.measured, audio_backfill_otio_patch: p.audioFirst.audio_backfill_otio_patch };
      addOutput(ctx, otioOut.path, 'otio');
    }
    await preflightFn(ctx);
  } catch (e) { await closeSession(ctx, { error: e }); throw e; }
  writeRunJson(ctx, { status: 'running' });
  if (meteredCommand(ctx) && usageReceiptFile) writeUsageReceipt({ command: `film ${command}`, final: false }, { file: usageReceiptFile });
  ctx.log(`作品 ${film.relDir}（${film.routeInfo.brand}）· ${kind}${ctx.final ? '（终渲）' : ''} · 档位 ${profile.id} ${width}×${height}@${fps} · ${frames} 帧 · 运行目录 ${rel(run.dir)}`);
  return ctx;
}

// --audio 覆盖：none | x.wav（直接用这条混音）| x.py / x.sh / x.mjs（跑这个声音脚本）；路径相对当前目录
function audioOverride(film, raw) {
  if (film.route === 'b') throw new FilmError(EXIT.USAGE, 'audio-native', 'B 路线的声音由 film.json 的 native.audio 在准备阶段生成，不能用 --audio 覆盖', '改 film.json 的 native.audio');
  if (raw === 'none') return { mode: 'none', override: true };
  const p = path.resolve(raw);
  if (!fs.existsSync(p)) throw new FilmError(EXIT.USAGE, 'audio-missing', `--audio 指的文件不存在：${raw}`);
  const ext = path.extname(p).toLowerCase();
  if (ext === '.wav') return { mode: 'wav', path: p, override: true };
  if (['.py', '.sh', '.mjs', '.js'].includes(ext)) return { mode: 'script', path: p, override: true };
  throw new FilmError(EXIT.USAGE, 'audio-type', `--audio 只接受 none、.wav 混音或 .py / .sh / .mjs 声音脚本：${raw}`);
}

// 开工前查齐外部依赖（渲染第一帧之前）：tools/env/preflight.mjs（P10）只查文件、版本与可执行程序，约 1 秒；
// 缺什么一次说清，退出码 3（不先渲十分钟再在混音一步失败）。查哪些项按路线与这次要做的步骤定：
//   全部  ffmpeg（≥ 7）、python（联系表与播放页要 Pillow，另查 PIL）
//   A / C  browser（无头 Chrome）；出片且有声音、又没有 Node 封装（engine/render/lib/mux.mjs）时 sh（engine/render/mux.sh）
//   出片 / 预演要跑声音脚本、拍点核对或 B 的原生素材准备时  python:audio（Python 3.12 + numpy / scipy / numba / soundfile / soxr / Pillow）
//   B      browser（素材准备导出 GLB）、r3d（R3D_BIN 指向的原生运行时）
export function preflightNeeds(ctx) {
  const r = ctx.film.route;
  const page = r !== 'b' && r !== 'd';
  const isOffscreen = resolveRenderer(ctx.film, ctx.opts?.renderer) === 'offscreen';
  const dOverlay = r === 'd' && ctx.film.pathtrace?.overlay === 'page';
  const a = ctx.audio;
  const script = a.mode === 'script' ? path.extname(a.path).toLowerCase() : null;
  const delivers = ['build', 'animatic'].includes(ctx.kind);
  const needs = new Set(['ffmpeg', 'python']);
  if ((page && !isOffscreen) || r === 'b' || dOverlay) needs.add('browser');
  // 封装要 sh 只在渲染器 v2 的 Node 封装（engine/render/lib/mux.mjs）还没有时
  const muxNeedsSh = !fs.existsSync(path.join(ROOT, 'engine/render/lib/mux.mjs'));
  if ((page || r === 'd') && ctx.kind === 'build' && a.mode !== 'none' && muxNeedsSh) needs.add('sh');
  if (script === '.sh') needs.add('sh');
  const audioPython = (page || r === 'd') ? delivers && (script === '.py' || script === '.sh' || (ctx.film.cuecheck && a.mode !== 'none')) : true;
  if (audioPython) needs.add('python:audio');
  if (r === 'b') needs.add('r3d');
  return [...needs];
}

async function preflight(ctx) {
  const needs = preflightNeeds(ctx);
  let r;
  try { r = await envPreflight(needs, { env: process.env }); } catch (e) {
    throw new FilmError(EXIT.RUN, 'preflight-error', `开工前预检没能跑完：${e.message}`, '先单独跑 node tools/env/preflight.mjs --need ' + needs.join(','));
  }
  const failed = [...r.failed];
  // 联系表与播放页用 Pillow：python:audio 已含；只查 python 时另查一次（find_spec，不导入）
  if (!needs.includes('python:audio') && ctx.pyInfo.ok) {
    try { await rawExec(ctx.python, [...ctx.pythonArgs, '-c', 'import importlib.util,sys; sys.exit(0 if importlib.util.find_spec("PIL") else 1)'], { cwd: ROOT, env: ctx.env, quiet: true, timeoutSec: 30, label: 'Pillow 预检', sweep: false }); }
    catch { failed.push({ id: 'python.packages', found: `${ctx.pyInfo.source} 缺 Pillow（PIL）`, fix: 'beiming setup' }); }
  }
  if (needs.includes('sh') && !ctx.sh && !failed.some(c => c.id === 'shell.sh')) failed.push({ id: 'shell.sh', found: '没有 POSIX sh', fix: shFix() });
  ctx.preflight = { needs, ms: r.ms, ok: !failed.length, checks: r.checks.map(c => ({ id: c.id, status: c.status, found: c.found ?? null })) };
  if (failed.length) {
    throw new FilmError(EXIT.ENV, 'preflight-failed', `出片前预检不通过（${needs.join('、')}）：${failed.map(c => `${c.id}（${c.found}）`).join('；')}`,
      [...new Set(failed.map(c => c.fix).filter(Boolean))].join('；') || 'beiming doctor 看完整体检');
  }
}

const STATUS_FOR_EXIT = code => (code === EXIT.ENV || code === EXIT.BUSY || code === EXIT.USAGE ? 'blocked' : 'failed');
const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render|\bwarp\b/i;

// 技术验收：build 取机器 QA 门的结论（tools/qa report 的 technicalAcceptance，证据是相对运行目录的 qa/report.json）；
// 其余类别（stills、render、animatic）不是交付件，不跑 QA：编排器只核对规格（帧数、画幅、帧率、音轨），记在 checks 里
function technicalOf(ctx) {
  // 改画幅的工作版（--size）：交付 QA 必然不过所以没跑，技术验收如实写 not-run（规格核对另记 specCheck），不拿规格核对冒充技术验收
  if (ctx.sizeWork) return { status: 'not-run', evidence: [], by: null, summary: `改画幅的工作版（--size ${ctx.width}x${ctx.height}）不是交付件，不跑机器 QA；编排器的规格核对见 specCheck` };
  if (ctx.nonDeliverable && ctx.specCheck) {
    // 作品描述包的校验器认得 rendered：非交付件的技术验收如实写 not-run（规格核对另记 specCheck）；旧校验器只能把规格核对当作技术验收
    return (ctx.statusVocab || []).includes('rendered')
      ? { status: 'not-run', evidence: [], by: null, summary: '非交付件不跑机器 QA；编排器的规格核对见 specCheck' }
      : ctx.specCheck;
  }
  if (ctx.technical) return ctx.technical;
  const qa = ctx.qa;
  if (qa?.technical) return qa.technical;
  if (qa && qa.status !== 'not-run') return { status: qa.status === 'passed' ? 'passed' : 'failed', evidence: qa.reportPath ? ['qa/report.json'] : [], by: 'node tools/qa/cli.mjs report（机器 QA 门）', summary: qa.message, failed: qa.failed || [] };
  return { status: 'not-run', evidence: [], by: null, summary: qa?.message || null };
}

// run.json 的 kind 用作品描述包的取值（final / preview / animatic / still，engine/production/state.js 的 RUN_KINDS）；
// 编排器自己的运行类别（build / animatic / stills / render）另记在 job
export const runKind = ctx => (ctx.kind === 'build' ? (ctx.final ? 'final' : 'preview') : ctx.kind === 'animatic' ? 'animatic' : 'still');
// 校验器认得的 status：作品描述包合入后有 rendered（出完、不走 QA 的非交付件）；之前的版本没有，非交付件按规格核对记 passed
let statusVocab = null;
async function knownStatuses() {
  if (statusVocab) return statusVocab;
  try { statusVocab = (await import(pathToFileURL(path.join(ROOT, 'engine/production/project.js')).href)).RESULT_STATUSES || []; } catch { statusVocab = []; }
  return statusVocab;
}

// 实际编码器：页面型取逐帧视频里 x264 自报的参数，封装时若重编码再接上封装的编码器；原生取运行时日志
function encoderOf(ctx) {
  if (ctx.film.route === 'b') {
    if (ctx.kind === 'stills' || ctx.kind === 'render') return ctx.art.frames ? 'PNG（原生运行时 render --at）' : null;
    if (ctx.nativeDevice?.encoder) return ctx.nativeDevice.encoder;
    const o = ctx.outputInfo;
    // canary.2 的日志不报编码器名：按码流如实记录（档次、级别），不猜是哪家编码器
    return o ? `${String(o.codec || 'h264').toUpperCase()} ${o.profileName || ''}${o.level ? ` @ L${o.level / 10}` : ''}（原生运行时内置编码器；运行时日志没有报编码器名，按码流记录）`.replace(/\s+（/, '（') : null;
  }
  if (ctx.film.route === 'd') {
    if (ctx.kind === 'stills' || ctx.kind === 'render') return ctx.art.frames ? 'PNG（threert-render 无损路径追踪静帧）' : null;
    const v = ctx.meta.pathtrace?.encoder;
    if (!v) return null;
    const mux = ctx.meta.mux;
    if (!mux || ctx.kind === 'animatic') return `${v}（tools/film/lib/pathtrace-steps.mjs）`;
    return mux.videoCopied ? `${v}（pathtrace-steps.mjs；封装时画面逐位复制）` : `${v}（pathtrace-steps.mjs）→ ${mux.encoder || 'libx264'}（封装时重编码）`;
  }
  if (ctx.kind === 'stills' || ctx.kind === 'render') return ctx.art.frames ? (ctx.opts?.renderer === 'offscreen' ? 'PNG（engine/offscreen/cli.mjs stills）' : 'JPEG q92（engine/render/still.mjs 截图）') : null;
  const v = ctx.meta.video?.encoder;
  if (!v) return null;
  const src = ctx.meta.video?.renderer === 'offscreen' ? 'engine/offscreen/cli.mjs' : 'engine/render/video.mjs';
  const mux = ctx.meta.mux;
  if (!mux || ctx.kind === 'animatic') return `${v}（${src}）`;
  return mux.videoCopied ? `${v}（${src}；封装时画面逐位复制）` : `${v}（${src}）→ ${mux.encoder || 'libx264'}（封装时重编码）`;
}

// 复现命令：从仓库根照抄就能重跑（POSIX 单引号；PowerShell 下单引号同样是字面量）
const quote = a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`);
export const rerunCommand = (argv = process.argv.slice(2)) => ['node', 'tools/film/cli.mjs', ...argv].map(quote).join(' ');

export function runJsonBody(ctx, extra = {}) {
  const gpu = parseGpu(ctx.gpu && !ctx.nativeDevice ? ctx.gpu : null);
  const nd = ctx.nativeDevice;
  const device = nd ? nd.device : gpu.device;
  const backend = nd ? nd.backend : gpu.backend;
  return {
    schemaVersion: 1, kind: runKind(ctx), job: ctx.kind, final: ctx.final, status: 'running', outcome: 'running',
    projectId: ctx.film.id, shotId: ctx.kind === 'render' && ctx.renderScope ? ctx.renderScope : 'film', route: ctx.film.route, backend: ctx.film.backend,
    title: ctx.film.title, film: ctx.film.relDir, runId: ctx.run.id, runDir: rel(ctx.run.dir), command: `film ${ctx.command}`,
    startedAt: ctx.startedAt, finishedAt: null,
    sourceCommit: ctx.git.commit, dirty: ctx.git.dirty, argv: process.argv.slice(2), rerun: rerunCommand(),
    tools: { ...ctx.tools, ...(ctx.r3d ? { r3d: ctx.r3d.version } : {}), ...(ctx.ptRuntime ? { pathtrace: ctx.ptRuntime.version } : {}) },
    preflight: ctx.preflight || null,
    actualDevice: device || null, actualGraphicsBackend: backend || null,
    actualEncoder: encoderOf(ctx),
    softwareFallback: Boolean(nd?.software) || SOFTWARE.test(String(ctx.gpu || '')),
    profile: { id: ctx.profile.id, source: ctx.profile.source, width: ctx.width, height: ctx.height, fps: ctx.fps, lufs: ctx.profile.lufs, lufsTol: ctx.profile.lufsTol, truePeak: ctx.profile.truePeak, ...(ctx.profile.sizeOverride ? { sizeOverride: true } : {}), ...(ctx.profile.custom ? { custom: true, base: ctx.profile.base } : {}) },
    expected: { frames: ctx.frames, width: ctx.width, height: ctx.height, fps: ctx.fps, shots: ctx.shots.filter(s => !s.implicit).map(s => ({ id: s.id, in: s.in, out: s.out })), cuts: ctx.cuts, events: ctx.events },
    // 本次规格与 film.json 不同时交给机器 QA 的作品描述（运行目录里的 film.effective.json）；与 film.json 一致时为 null，QA 直接读 film.json
    filmEffective: ctx.filmEffective ? { path: rel(ctx.filmEffective.path), sha256: ctx.filmEffective.sha256, from: rel(ctx.filmEffective.from), fromSha256: ctx.filmEffective.fromSha256, profile: ctx.filmEffective.profile, changes: ctx.filmEffective.changes } : null,
    deliverable: ctx.kind === 'build' && !ctx.sizeWork,
    output: null, outputs: ctx.outputs, frameHashes: [], frameHashKind: null,
    timing: ctx.timing, steps: ctx.steps,
    technicalAcceptance: technicalOf(ctx),
    creativeAcceptance: { status: 'not-reviewed', events: [], styleComparison: [], issues: [], reviews: [] },
    gates: ctx.gateBasis || null,
    waivers: ctx.waived || null,
    specCheck: ctx.specCheck || null,
    aigc: ctx.aigc || (ctx.film.raw?.aigc ? { contains: ctx.film.raw.aigc.contains === true, comment: null, note: ctx.film.raw.aigc.note ?? null } : null),
    warnings: ctx.warnings, notes: ctx.notes, error: null,
    ...extra,
  };
}

export function writeRunJson(ctx, extra = {}) {
  const body = runJsonBody(ctx, extra);
  writeAtomic(path.join(ctx.run.dir, 'run.json'), JSON.stringify(body, null, 2) + '\n');
  return body;
}

export function addOutput(ctx, file, kind) {
  if (!file || !fs.existsSync(file)) return;
  const r = rel(file);
  if (ctx.outputs.some(o => o.path === r)) return;
  ctx.outputs.push({ path: r, sha256: sha256File(file), kind });
}

// 仓库卫生：运行前后各取一次 git status（含未跟踪文件），运行期间作品目录以外多出来的改动写进警告。
// 只报告、不还原：同一检出里可能有别人在改（还原会毁掉别人的工作）。不是 git 检出时返回 null。
function repoSnapshot() {
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: ROOT, encoding: 'utf8', timeout: 20000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\0').filter(Boolean));
  } catch { return null; }
}

// 出片自己会写进作品目录、又不在 out/ 里的：正式版摘要，和临时放给声音脚本读、跑完就还原的三份 JSON（含写到一半的临时名）
const WRITTEN_BY_BUILD = /^(.+)\/(?:review\/runs\/[^/]+\.json(?:\.\d+\.tmp)?|(?:events|timeline|kinematics)\.json|\.(?:events|timeline|kinematics)\.json\.place-[\d-]+)$/;

function repoTouched(ctx) {
  const after = ctx.repoBefore && repoSnapshot();
  if (!after) return [];
  return touchedSince(ctx.repoBefore, after, [ctx.film.dir, ctx.outRoot].map(d => rel(d)), d => fs.existsSync(path.join(ROOT, d, 'film.json')));
}

/** 两次 git status 之间，作品自己的目录（ownDirs）以外多出来的改动；同时在出的另一部片自己写的那几样不算。 */
export function touchedSince(before, after, ownDirs, isFilmDir) {
  const mine = ownDirs.map(d => d.replace(/\/?$/, '/'));
  const out = [];
  for (const line of after) {
    if (before.has(line)) continue;
    const file = line.slice(3);
    const other = WRITTEN_BY_BUILD.exec(file)?.[1];
    if (other && isFilmDir(other)) continue;
    if (!file || mine.some(m => (file + (file.endsWith('/') ? '' : '/')).startsWith(m) || file.startsWith(m))) continue;
    out.push({ path: file, state: line.slice(0, 2).trim() || '?' });
  }
  return out;
}

// RenderResult 的 status（见文件开头）：出错按退出码；跑完时看技术验收。
// 非交付件（stills、render、animatic）跑完：校验器认得 rendered 时记 rendered（技术验收 not-run，规格核对在 checks）；否则沿用 passed
function statusOf(ctx, fe, outcome, vocab) {
  if (fe) return STATUS_FOR_EXIT(fe.exitCode);
  const t = technicalOf(ctx).status;
  if (t === 'failed') return 'failed';
  if (ctx.nonDeliverable && outcome === 'complete') return vocab.includes('rendered') ? 'rendered' : (t === 'passed' ? 'passed' : 'blocked');
  return outcome === 'complete' && t === 'passed' ? 'passed' : 'blocked';
}

// 写 run.json 前用作品描述包的校验器自检（engine/production/project.js 的 validateRenderResult，strict：技术验收必须指向
// 运行目录里 ok = true 的 qa/report.json）：status = passed 却缺实测字段（设备、图形后端、编码器、产物哈希、帧数）或证据不合格时，
// 降为 blocked 并写明原因——宁可少报，不能让一份过不了校验的「通过」记录流出去（硬门 H5）。
async function selfValidate(ctx, body) {
  let validate;
  try { ({ validateRenderResult: validate } = await import(pathToFileURL(path.join(ROOT, 'engine/production/project.js')).href)); } catch { return; }
  const r = validate(body, { strict: true, runDir: ctx.run.dir, expectedFrameCount: ctx.kind === 'build' || ctx.kind === 'animatic' ? ctx.frames : undefined });
  body.validation = { by: 'engine/production/project.js validateRenderResult（strict）', ok: r.ok, diagnostics: r.diagnostics.map(d => ({ code: d.code, path: d.path, message: d.message })) };
  if (!r.ok && ['passed', 'rendered'].includes(body.status)) {
    const was = body.status;
    body.status = 'blocked';
    const msg = `${was === 'passed' ? '技术检查做完了' : '画面出完了'}，但运行记录不全，不能记为 ${was}：${r.diagnostics.map(d => d.message).join('；')}`;
    body.warnings.push({ code: 'run-record-incomplete', message: msg });
    process.stderr.write(`[警告] ${msg}\n`);
  }
}

// 接了逐帧显卡秒计量的命令，全仓库只在这里登记：登记了的命令在信封里报 data.cost（含确认一帧都没渲时的 0），
// 量不准时报 data.costGap（缺口的原因，远程派发据此把这一轮标为用量不完整、进待补账，见 tools/remote/agent.mjs）；
// 没登记的命令（check、qa、review……，不出帧；D 路线 check 试渲的小图也不计）二者都不带。
export const METERED_COMMANDS = Object.freeze({
  build: '出片（render --final 不给帧段时同此）',
  animatic: '预演',
  stills: '风格关键帧（逐帧静帧）',
  render: '帧段（--frames / --shot 逐帧静帧）',
});
// 各条出帧路线的显卡秒计量来源（口径统一见 engine/render/lib/usage.mjs）：
//   每条路线都在起渲染子进程前通过 addUsageRecord 登记计量记录，收尾时经子进程退出核验且全部记录写好定稿（final: true）才相加；
//   任一子模式或运行时拿不准真实显卡秒（如守护进程、原生运行时缺分段计时、光追缺 timings_ms）时在定稿写 unmetered，
//   这里一律省略 cost 并输出 costGap（宁可标不完整进待补账也不报假完整）。
export const ROUTE_USAGE = Object.freeze({
  page: { metered: true, by: 'engine/render/video.mjs（出片、预演）与 engine/render/still.mjs（静帧、帧段）：运行记录的 usage（--daemon 标 unmetered）' },
  offscreen: { metered: true, by: 'engine/offscreen/cli.mjs 的 --usage 计量文件（流水线在途帧不重复计；接入守护进程标 unmetered）' },
  b: { metered: true, by: 'engine/render/native.mjs 运行记录的 usage（认 times.ms_per_frame 的 wall - sink；无分段计时或渲染中途中断标 unmetered）' },
  d: { metered: true, by: 'tools/film/lib/pathtrace-steps.mjs 写出的计量文件（仅计成片帧 trace_ms + readback_ms，排除 QA 对照帧；在途无分段计时标 unmetered 并保留已核实小计）' },
});
export const usageRoute = ctx => (ctx.film?.route === 'b' ? 'b' : ctx.film?.route === 'd' ? 'd' : ctx.opts?.renderer === 'offscreen' ? 'offscreen' : 'page');
export const meteredCommand = ctx => Object.hasOwn(METERED_COMMANDS, ctx.command);

// 登记一份渲染器的用量记录（运行记录或 --usage 计量文件）：在起渲染子进程之前登记，收尾时只认它写好的定稿
export function addUsageRecord(ctx, file) { (ctx.usageRecords ??= []).push(file); }

const validUsageNumbers = u => u && typeof u === 'object' &&
  typeof u.gpuSeconds === 'number' && Number.isFinite(u.gpuSeconds) && u.gpuSeconds >= 0 &&
  Number.isSafeInteger(u.renderedFrames) && u.renderedFrames >= 0;

// 一份记录的定稿 → { usage: { gpuSeconds, renderedFrames } } 或 { gap, verified? }：渲染器标了 unmetered（如守护进程、在途无分段计时）按它的原因；
// 停止时的快照（final 为 false）、被强杀没写完的、读不出来的都不算定稿；若带已核实小计（verified），一并保留作待补账证据
function readUsageRecord(file) {
  let u;
  try { u = JSON.parse(fs.readFileSync(file, 'utf8')).usage; } catch { return { gap: 'usage-record-missing' }; }
  const verified = validUsageNumbers(u?.verified) ? { gpuSeconds: u.verified.gpuSeconds, renderedFrames: u.verified.renderedFrames } : null;
  if (u?.final !== true) return { gap: 'usage-not-final', ...(verified && { verified }) };
  if (typeof u.unmetered === 'string' && u.unmetered) return { gap: u.unmetered, ...(verified && { verified }) };
  if (!validUsageNumbers(u)) return { gap: 'usage-not-final' };
  return { usage: { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames } };
}

// 这一轮实际花的显卡秒（口径见 engine/render/lib/usage.mjs）→ { cost, gap, verified, records }：
//   · 没登记计量的命令全部为空（{ cost: null, gap: null, verified: null, records: [] }）；
//   · 全部子记录均已定稿且子进程均确认退出 → cost 为精确和，gap 为 null；
//   · 任一子记录缺定稿、未确认退出或求和溢出 → cost 必为 null 且给出 gap（不造假完整），同时逐批保全其余已核实批次的 records 与 verified 小计！
export function settleUsage(ctx, { allExited = true } = {}) {
  if (!meteredCommand(ctx)) return { cost: null, gap: null, verified: null, records: [] };
  const route = ROUTE_USAGE[usageRoute(ctx)];
  if (!route.metered) return { cost: null, gap: route.gap, verified: null, records: [] };
  let totalMs = 0, totalFrames = 0, verifiedCount = 0;
  let firstGap = allExited ? null : 'exit-unconfirmed';
  const records = [];
  for (const file of ctx.usageRecords || []) {
    const r = readUsageRecord(file);
    const source = path.isAbsolute(file) && file.startsWith(ROOT + path.sep) ? rel(file) : file;
    if (r.usage) {
      const addMs = Math.round(r.usage.gpuSeconds * 1000);
      const nextMs = totalMs + addMs;
      const nextFrames = totalFrames + r.usage.renderedFrames;
      if (!Number.isSafeInteger(addMs) || !Number.isSafeInteger(nextMs) || !Number.isSafeInteger(nextFrames)) {
        firstGap ??= 'usage-overflow';
        records.push({ source, status: 'gap', gap: 'usage-overflow' });
        continue;
      }
      totalMs = nextMs;
      totalFrames = nextFrames;
      verifiedCount += 1;
      records.push({ source, status: 'final', gpuSeconds: r.usage.gpuSeconds, renderedFrames: r.usage.renderedFrames });
    } else {
      firstGap ??= r.gap;
      if (r.verified) {
        const addMs = Math.round(r.verified.gpuSeconds * 1000);
        const nextMs = totalMs + addMs;
        const nextFrames = totalFrames + r.verified.renderedFrames;
        if (Number.isSafeInteger(addMs) && Number.isSafeInteger(nextMs) && Number.isSafeInteger(nextFrames)) {
          totalMs = nextMs;
          totalFrames = nextFrames;
          verifiedCount += 1;
        } else {
          firstGap = 'usage-overflow';
        }
      }
      records.push({ source, status: 'gap', gap: r.gap, ...(r.verified && { verified: r.verified }) });
    }
  }
  const gpuSeconds = totalMs / 1000;
  if (!Number.isFinite(gpuSeconds) || gpuSeconds < 0 || !Number.isSafeInteger(totalFrames)) {
    return { cost: null, gap: 'usage-overflow', verified: null, records };
  }
  if (!firstGap) {
    const cost = { gpuSeconds, renderedFrames: totalFrames };
    return { cost, gap: null, verified: cost, records };
  }
  const verified = verifiedCount > 0 ? { gpuSeconds, renderedFrames: totalFrames } : null;
  return { cost: null, gap: firstGap, verified, records };
}
export const renderUsage = (ctx, o) => settleUsage(ctx, o).cost;

// 信封 data 里的用量：完整时报 { cost }；不完整时报 { costGap, partialCost?, usageRecords? }（保留其余已核实批次证据）
export function usageData(ctx) {
  if (ctx.usage) return { cost: ctx.usage };
  if (ctx.costGap) {
    const ev = ctx.usageEvidence;
    return {
      costGap: ctx.costGap,
      ...(ev?.verified && { partialCost: ev.verified }),
      ...(Array.isArray(ev?.records) && ev.records.length > 0 && { usageRecords: ev.records }),
    };
  }
  return null;
}

// 结束一次运行：无论成败都走这里
export async function closeSession(ctx, { error = null, complete = false, output = null, frameHashes = null, extra = {} } = {}) {
  if (ctx.closed) return ctx.closed;
  ctx.closed = (async () => {
    const fe = error ? asFilmError(error) : null;
    ctx.closing = true;
    if (ctx.offscreenProbe) await ctx.offscreenProbe.close();
    const stopped = await killAll().catch(() => ({ count: 0, allExited: false, results: [] }));
    // 只有所有子进程都确认退出、且全部子记录写好有效定稿才附带 cost，否则省略并写明缺口且逐批保全已核实证据（宁可不完整也不报假完整）
    const settled = settleUsage(ctx, { allExited: Boolean(stopped?.allExited) && !ctx.exitUnconfirmed });
    ctx.usage = settled.cost;
    ctx.costGap = settled.gap;
    ctx.usageEvidence = meteredCommand(ctx)
      ? { complete: !settled.gap, cost: settled.cost, costGap: settled.gap, verified: settled.verified, records: settled.records }
      : null;
    if (ctx.usageEvidence && ctx.usageReceiptFile) {
      writeUsageReceipt({
        command: `film ${ctx.command}`,
        final: true,
        ...(ctx.usage && { cost: ctx.usage }),
        ...(ctx.costGap && { costGap: ctx.costGap }),
        ...(!ctx.usage && ctx.usageEvidence.verified && { partialCost: ctx.usageEvidence.verified }),
        ...(ctx.usageEvidence.records.length > 0 && { usageRecords: ctx.usageEvidence.records }),
      }, { file: ctx.usageReceiptFile });
    }
    const restored = ctx.legacy.restore();
    const restoredRel = restored.map(r => ({ path: rel(r.path), action: r.action }));
    for (const d of [ctx.run.tmp, path.join(ctx.run.work, 'legacy-backup')]) fs.rmSync(d, { recursive: true, force: true });
    const outcome = fe ? (fe.exitCode === EXIT.SIGINT || fe.exitCode === EXIT.SIGTERM ? 'interrupted' : 'failed') : complete ? 'complete' : 'partial';
    const st = statusOf(ctx, fe, outcome, await knownStatuses());
    const touched = repoTouched(ctx);
    if (touched.length) ctx.warn('repo-touched', `运行期间作品目录以外多了 ${touched.length} 处改动（${touched.slice(0, 4).map(t => `${t.state} ${t.path}`).join('、')}${touched.length > 4 ? ' …' : ''}）：不是本次出片该写的地方，确认是谁改的`);
    const body = runJsonBody(ctx, {
      status: st, outcome, finishedAt: new Date().toISOString(), output, frameHashes: frameHashes || [], frameHashKind: frameHashes?.length ? `decoded-md5:${output?.path || ''}` : null,
      error: fe ? { code: fe.code, message: fe.message, hint: fe.hint || null, exitCode: fe.exitCode, step: ctx.currentStep || null } : null,
      legacyRestored: restoredRel, repoTouched: touched, ...(ctx.usageEvidence && { usage: ctx.usageEvidence }), ...extra,
    });
    await selfValidate(ctx, body);
    try { writeAtomic(path.join(ctx.run.dir, 'run.json'), JSON.stringify(body, null, 2) + '\n'); } catch { /* 磁盘满等极端情况 */ }
    // latest 指针：整条链跑完且没有失败就指向这次（--no-qa、--size 的工作版也算，它们的 status 是 blocked / rendered）；
    // --to 提前停（partial）、失败、被中断都不动。build --help、tools/film/README.md 与 rundir.mjs 写的是同一个口径
    if (outcome === 'complete' && body.status !== 'failed') setLatest(ctx.outRoot, ctx.kind, ctx.run.id);
    ctx.lock.release();
    if (current === ctx) current = null;
    return body;
  })();
  return ctx.closed;
}
