#!/usr/bin/env node
// 北冥 QA 门 · 命令入口：beiming qa <子命令>（注册前直接 node tools/qa/cli.mjs <子命令>）
//
//   delivery <成片>   交付规格：容器、完整解码、帧数、帧率 / CFR、尺寸、SAR、编码、像素格式、BT.709 tv、音轨、音画首尾、响度、真峰值、AIGC 标识
//   visual   <成片>   画面异常：黑场、静帧、闪帧、切点对照镜头表、跳帧、大面积闪烁、边缘露底、截断竖边
//   texts             文字：打开作品页面逐帧读 window.TEXTS，查越界、安全区、停留时长、对比度、缺字（cmap）
//   plates   [图片…]  底板：透明底板的直线淡出 / 硬切边是否露在画内、画内贴图密度（页面逐帧投影；B 路线与单独图片只做静态找边）
//   sync     <成片>   声画同步：作品描述的事件帧 vs 最终音轨的起音
//   layer-a           几何：悬空大件、自相交、立着稳不稳、表面起伏（读运行目录 work/geometry.json 或 --geometry）
//   sweep             几何：运动过程中道具凸包有没有互相穿入（同上）
//   projection        贴图绘制：多视角投射的溢色、接缝、覆盖、多视角复核（读运行目录 work/projection.json 或 --projection）
//   report   <成片>   以上全部 → qa/report.json + report.md + contact.jpg
//   profiles          列出交付档位及来源
//   validate <报告>   校验一份 qa/report.json 的结构
//
// 退出码（附录 C1）：0 通过 / 1 运行失败 / 2 用法错误 / 3 环境缺失 / 4 硬门不通过 / 124 超时 / 130、143 收到信号。
// --json：stdout 只输出一个信封对象 { ok, exitCode, command, error, outputs, runJson, warnings, result }，日志走 stderr。
// --help：只打印用法，不读文件、不起进程。阈值与豁免的写法见 docs/quality/QA-GATE.md。
import fs from 'node:fs';
import path from 'node:path';
import { hasFlagBeforeDelimiter } from '../../core/foundation/cli.mjs';
import { EXIT, QaError, usageError, parseArgs, envelope, log, installSignalHandlers, runCleanups } from './lib/cli-kit.mjs';
import { loadProfiles, resolveProfile, REPO_ROOT } from './lib/profiles.mjs';
import { findFilm, loadFilm, loadEvents, runDirOf, repoRootOf } from './lib/film.mjs';
import { collectWaivers, applyWaivers } from './lib/waivers.mjs';
import { buildReport, validateReport, toMarkdown, technicalAcceptanceFrom } from './lib/report.mjs';
import { requireFfmpeg } from './lib/proc.mjs';
import { recordVideoVerifier, sha256File } from './lib/probe.mjs';
import { readPageRecord } from './lib/page.mjs';
import { readGeometry } from './lib/geometry.mjs';
import { validateModelName } from './lib/vmaf.mjs';

const COMMON = {
  '--json': { type: 'boolean', desc: 'stdout 只输出一个 JSON 信封' },
  '--help': { type: 'boolean', alias: '-h', desc: '打印用法' },
  '--profile': { type: 'string', desc: '交付档位 id（缺省取 film.json 的 output.profile，再缺省 web-1080p24）' },
  '--profiles-file': { type: 'string', desc: '改用这份档位表（试验用；正式判定读 engine/production/profiles.json）' },
  '--film': { type: 'string', desc: '作品目录或 film.json；成片在 films/<名>/out/ 下时自动找' },
  '--waivers': { type: 'list', desc: '额外的豁免文件（JSON，可重复）' },
  '--out': { type: 'string', desc: '把结果写进这个目录' },
  '--timeout': { type: 'number', min: 1, desc: '单个外部进程的超时秒数（默认 600）' },
  '--telemetry': { type: 'string', desc: '渲染期画面遥测；母版默认读取同级 work/telemetry.json' },
  '--plates': { type: 'string', desc: '渲染期底板投影表；母版默认读取同级 work/plates.json' },
  '--run-dir': { type: 'string', desc: '读取此运行目录 work/ 下的渲染期记录' },
  '--geometry': { type: 'string', desc: '几何记录；缺省读取运行目录的 work/geometry.json' },
  '--projection': { type: 'string', desc: '投射质检记录；缺省读取运行目录的 work/projection.json' },
};
const pick = (...keys) => Object.fromEntries(keys.map(k => [k, COMMON[k]]));
const PAGE = {
  '--page': { type: 'string', desc: '页面目录（含 index.html 或 offscreen.mjs）；缺省用作品目录' },
  '--offscreen': { type: 'boolean', desc: '用离屏宿主（offscreen.mjs）做文字与底板检查，不启动无头浏览器；纯 webgpu 作品自动启用' },
  '--texts': { type: 'string', desc: '离线文字采样表；母版默认读取同级 work/texts.json' },
  '--step': { type: 'number', min: 1, desc: '每隔几帧采一次（默认 1，即逐帧）' },
  '--ready-timeout': { type: 'number', min: 1, desc: '等 window.READY 的秒数（默认 120）' },
  '--no-contrast': { type: 'boolean', desc: '跳过对比度（不截图，快）' },
  '--size': { type: 'string', desc: '按这个分辨率打开页面（如 3840x2080，查 4K 的贴图密度与文字）；缺省取作品描述或档位' },
};
const SUBS = {
  delivery: { args: '<成片>', pos: 1, options: pick('--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout') },
  visual: { args: '<成片>', pos: 1, options: pick('--telemetry', '--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout') },
  texts: { args: '', pos: 0, options: { ...pick('--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout'), ...PAGE } },
  plates: { args: '[图片…]', pos: 0, max: Infinity, options: { ...pick('--plates', '--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout'), '--page': PAGE['--page'], '--offscreen': PAGE['--offscreen'], '--step': PAGE['--step'], '--ready-timeout': PAGE['--ready-timeout'], '--size': PAGE['--size'] } },
  sync: { args: '<成片>', pos: 1, options: { ...pick('--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout'), '--events': { type: 'string', desc: '事件表（film.json 或 events.json）；缺省用作品描述的 events' } } },
  'layer-a': { args: '', pos: 0, options: pick('--geometry', '--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout') },
  sweep: { args: '', pos: 0, options: pick('--geometry', '--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout') },
  projection: { args: '', pos: 0, options: pick('--projection', '--run-dir', '--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout') },
  report: {
    args: '<成片>', pos: 1,
    options: {
      ...pick('--json', '--help', '--profile', '--profiles-file', '--film', '--waivers', '--out', '--timeout'), ...PAGE, ...pick('--telemetry', '--plates', '--geometry', '--projection', '--run-dir'),
      '--events': { type: 'string', desc: '事件表（缺省用作品描述的 events）' },
      '--skip': { type: 'list', desc: '跳过的检查组：delivery,visual,texts,plates,projection,sync,layer-a,sweep' },
      '--no-sheet': { type: 'boolean', desc: '不出联系表' },
    },
  },
  profiles: { args: '', pos: 0, options: pick('--json', '--help', '--profiles-file') },
  validate: { args: '<qa/report.json>', pos: 1, options: pick('--json', '--help') },
  vmaf: {
    args: '<待测成片>', pos: 1,
    options: {
      ...pick('--json', '--help', '--out', '--timeout'),
      '--ref': { type: 'string', desc: '参考视频路径（必填）' },
      '--n-subsample': { type: 'number', min: 1, desc: '隔帧采样间隔（默认 2）' },
      '--n-threads': { type: 'number', min: 1, desc: 'CPU 线程数（默认自动）' },
      '--model': { type: 'string', desc: '内置 VMAF 模型名（默认 vmaf_v0.6.1neg）' },
    },
  },
};
const DESC = {
  delivery: '交付规格（容器、解码、帧数、帧率、色彩、音轨、响度、AIGC 标识）',
  visual: '画面异常（黑场、静帧、闪帧、切点、跳帧、闪烁、露边）',
  texts: '文字（越界、安全区、停留时长、对比度、缺字）；优先使用渲染期记录',
  plates: '底板（直线淡出 / 硬切边露在画内、贴图密度）；优先使用渲染期记录',
  sync: '声画同步（事件帧 vs 起音，按 craft/animation.md §5.7 的不对称容差）',
  'layer-a': '几何：悬空大件、自相交、立着稳不稳、表面起伏（读几何记录，不看画面）',
  sweep: '几何：运动过程中道具凸包有没有互相穿入（读几何记录，不看画面）',
  projection: '多视角投射绘制（溢色、接缝、覆盖、多视角复核）；读绘制时写的 projection.json，不看画面',
  report: '全部检查 → qa/report.json + report.md + contact.jpg',
  profiles: '列出交付档位、来源与关键数值',
  validate: '校验 qa/report.json 的结构（附录 C8）',
  vmaf: 'CPU libvmaf 画质对比（VMAF-NEG / CAMBI / CIEDE2000，缺环境报 skipped）',
};

function usage(sub) {
  if (!sub) {
    return ['用法：node tools/qa/cli.mjs <子命令> [参数]（注册后：beiming qa <子命令>）', '',
      ...Object.entries(SUBS).map(([k, s]) => `  ${(k + ' ' + s.args).padEnd(28)} ${DESC[k]}`), '',
      '每个子命令都有 --help。退出码：0 通过、2 用法错误、3 环境缺失、4 硬门不通过、1 运行失败、124 超时。',
      '例：node tools/qa/cli.mjs report films/chendu/out/latest-run/master.mp4 --profile web-1080p24 --json',
      '说明：docs/quality/QA-GATE.md（每项检查的含义、阈值出处、怎么豁免）'].join('\n');
  }
  const s = SUBS[sub];
  const opts = Object.entries(s.options).map(([k, o]) => `  ${(k + (o.alias ? `, ${o.alias}` : '') + (o.type === 'boolean' ? '' : ' <值>')).padEnd(26)} ${o.desc}`);
  return [`用法：node tools/qa/cli.mjs ${sub} ${s.args}`.trim(), '', DESC[sub], '', '参数：', ...opts].join('\n');
}

// 被检查的仓库：成片 / 页面 / 作品描述所在的仓库（往上找 package.json + engine/），找不到就用本工具所在的仓库。
// 报告里的路径、已知问题台账、豁免目录、权威档位表都相对它。
let ROOT = REPO_ROOT;
const rel = p => {
  const r = path.relative(ROOT, path.resolve(p));
  return (r.startsWith('..') || path.isAbsolute(r) ? path.resolve(p) : r).split(path.sep).join('/');
};

function context(opts, input) {
  const store = loadProfiles({ root: ROOT, file: opts.profilesFile || null });
  const filmFile = findFilm({ film: opts.film, input });
  const film = filmFile ? loadFilm(filmFile) : null;
  if (film) film.relFile = rel(filmFile);
  const profile = resolveProfile(store, opts.profile, film);
  const { waivers, warnings: ww } = collectWaivers({ film, files: opts.waivers || [], root: ROOT });
  const warnings = [...store.warnings, ...profile.warnings, ...(film?.warnings || []).map(w => `作品描述：${w}`), ...ww];
  const timeoutMs = (opts.timeout || 600) * 1000;
  return { store, film, filmFile, profile, waivers, warnings, timeoutMs };
}

function pageSize(opts) {
  if (!opts.size) return null;
  const m = /^(\d+)x(\d+)$/i.exec(opts.size);
  if (!m || +m[1] < 16 || +m[2] < 16 || +m[1] % 2 || +m[2] % 2) throw usageError(`--size 要写成 宽x高 的偶数像素（如 3840x2080），收到「${opts.size}」`);
  return [+m[1], +m[2]];
}

function checkInput(p) {
  if (!p) throw usageError('缺少成片路径', '用 --help 查看用法', 'usage.missing-argument');
  if (!fs.existsSync(p)) throw new QaError('usage.no-file', `找不到文件：${p}`, { hint: '给出成片的路径（例如 films/<名>/out/<run-id>/master.mp4）', exitCode: EXIT.USAGE });
  if (!fs.statSync(p).isFile()) throw new QaError('usage.no-file', `${p} 不是文件`, { exitCode: EXIT.USAGE });
}

async function envInfo() {
  const ff = await requireFfmpeg(['ebur128', 'extractplanes', 'scale', 'select', 'ametadata']);
  return { ffmpeg: ff.version, node: process.versions.node, platform: `${process.platform}-${process.arch}`, warnings: ff.warnings };
}

async function writeOut(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const outputs = [];
  for (const f of files) {
    const p = path.join(dir, f.name);
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, f.data);
    fs.renameSync(tmp, p);
    outputs.push({ path: rel(p), sha256: await sha256File(p), kind: f.kind });
  }
  return outputs;
}

async function runGroups(sub, opts, input) {
  // 同目录的 web.mp4 可能已转码；不要拿母版遥测替另一份码流作证。
  const run = opts.runDir ? path.resolve(opts.runDir) : input && ['master.mp4', 'animatic.mp4'].includes(path.basename(input)) ? path.dirname(path.resolve(input)) : null;
  const recordVideo = input || (run && ['master.mp4', 'animatic.mp4'].map(name => path.join(run, name)).find(file => fs.existsSync(file)));
  const ctx = context(opts, recordVideo || (run && path.join(run, 'master.mp4')));
  // 读进来的每一份文件都记下来：写输出前要核对输出文件不是其中任何一份（撞名会把它覆盖掉）
  const reads = [];
  const RECORDS = { geometry: '几何记录', projection: '投射质检记录', texts: '文字采样表', plates: '底板投影表', telemetry: '画面遥测' };
  function recordFile(name) {
    let file;
    if (opts[name]) {
      file = path.resolve(opts[name]);
      checkInput(file);
    } else {
      file = run && path.join(run, 'work', name + '.json');
      // 几何、投射记录是断开的链接时也算有记录：留给读取去报记录不合规，硬门不能因此悄悄跳过
      if (!file || !(['geometry', 'projection'].includes(name) ? fs.lstatSync(file, { throwIfNoEntry: false }) : fs.existsSync(file))) return null;
    }
    if (!reads.some(([f]) => f === file)) reads.push([file, RECORDS[name] ?? name + ' 记录']);
    return file;
  }
  const ALL = ['delivery', 'visual', 'texts', 'plates', 'projection', 'sync', 'layer-a', 'sweep'];
  const GEOMETRY = ['layer-a', 'sweep'];
  const groups = sub === 'report' ? ALL.filter(g => !(opts.skip || []).includes(g)) : [sub];
  const bad = (opts.skip || []).filter(g => !ALL.includes(g));
  if (bad.length) throw usageError(`--skip 只认 ${ALL.join(',')}，收到 ${bad.join(',')}`);
  // 几何记录在任何一组开跑前读完：记录有错是作品交上来的东西有错，要在缺环境、容器坏之前就报出来
  let geometry = null;
  if (groups.some(g => GEOMETRY.includes(g))) {
    const file = recordFile('geometry');
    if (file) geometry = readGeometry(file, { filmFrameCount: ctx.film?.frameCount ?? null });
  }
  const offlinePlates = sub === 'plates' && !opts.images.length && recordFile('plates');
  // 几何与投射记录都不读视频，只跑这几组时不探测 FFmpeg
  const noFfmpeg = sub === 'texts' || offlinePlates || groups.every(g => [...GEOMETRY, 'projection'].includes(g));
  const env = noFfmpeg ? { node: process.versions.node, platform: `${process.platform}-${process.arch}`, warnings: [] } : await envInfo();
  const warnings = [...ctx.warnings, ...env.warnings];
  const checks = [], skipped = [], extra = {}, errors = [];
  let probe = null, facts = null, foi = [], verifier;
  function recordVerifier() {
    if (!recordVideo) return null;
    return verifier ??= recordVideoVerifier(recordVideo, { probe, decodedFrames: facts?.frames, timeoutMs: ctx.timeoutMs });
  }
  function recordPageGroup(group, r) {
    checks.push(...r.checks); warnings.push(...r.warnings); extra[group] = r.summary;
    for (const c of r.checks) for (const f of c.findings || []) if ((f.status === 'fail' || f.status === 'warn') && f.frames) foi.push(f.frames[0]);
    foi = [...new Set(foi)].sort((a, b) => a - b);
  }
  for (const g of groups) {
    try {
      if (g === 'delivery') {
        const { runDelivery } = await import('./checks/delivery.mjs');
        log(`▶ delivery：${rel(input)}`);
        const r = await runDelivery({ input, profile: ctx.profile, film: ctx.film, timeoutMs: ctx.timeoutMs });
        checks.push(...r.checks); probe = r.probe; facts = r.facts;
        if (!probe) { log('  容器无法解析，其余检查跳过'); break; }
      } else if (g === 'visual') {
        const { runVisual } = await import('./checks/visual.mjs');
        const telemetryFile = recordFile('telemetry');
        log(telemetryFile ? `▶ visual：读取渲染期遥测 ${rel(telemetryFile)}` : '▶ visual：解码分析画面');
        const r = await runVisual({ input, profile: ctx.profile, film: ctx.film, probe, timeoutMs: ctx.timeoutMs, telemetryFile, telemetryExplicit: Boolean(opts.telemetry), verifyVideo: recordVerifier() });
        warnings.push(...r.warnings);
        checks.push(...r.checks); foi = [...new Set([...foi, ...r.framesOfInterest])]; extra.visualSeries = r.series;
      } else if (g === 'texts') {
        const pageDir = opts.page ? path.resolve(opts.page) : ctx.film?.dir;
        const hasPage = !!(pageDir && fs.existsSync(path.join(pageDir, 'index.html')));
        const hasOff = !!(pageDir && fs.existsSync(path.join(pageDir, 'offscreen.mjs')));
        const useOffscreen = Boolean(opts.offscreen || (!hasPage && hasOff) || (ctx.film?.backend === 'webgpu' && hasOff && !opts.page));
        const textsFile = recordFile('texts');
        const doc = textsFile ? readPageRecord(textsFile) : null;
        // D 路线的场景表只采三维文字，页面叠字要由页面或 page-render 记录检查。
        const allowScene = opts.texts || (!opts.page && !hasPage && !useOffscreen);
        if (textsFile && (doc?.source === 'page-render' || allowScene)) {
          const { runTextsFromJson } = await import('./checks/texts.mjs');
          log(`▶ texts：读取离线文字采样表 ${rel(textsFile)}`);
          const r = await runTextsFromJson({
            textsFile, doc, contrastDir: path.join(path.dirname(textsFile), 'contrast'), root: ROOT, verifyVideo: recordVerifier(),
            size: pageSize(opts), profile: ctx.profile, film: ctx.film, step: opts.step || 1, contrast: !opts.noContrast,
          });
          recordPageGroup(g, r);
          continue;
        }
        if (opts.offscreen && !hasOff) throw new QaError('usage.bad-value', `${opts.page || pageDir || '(未指定)'} 里没有 offscreen.mjs`, { exitCode: EXIT.USAGE });
        if (!pageDir || (!hasPage && !useOffscreen)) {
          const why = opts.page ? `${opts.page} 里没有 index.html（也没有 offscreen.mjs）` : '没有可打开的作品页面、offscreen.mjs 或 work/texts.json（B 路线原生片没有页面；页面型或离屏作品用 --page 或 --film 指定）';
          if (sub === 'texts') throw new QaError('usage.bad-value', why, { exitCode: EXIT.USAGE });
          skipped.push({ group: 'texts', reason: why });
          continue;
        }
        const { runTexts } = await import('./checks/texts.mjs');
        log(`▶ texts：${useOffscreen ? `离屏加载 ${rel(pageDir)}/offscreen.mjs` : `打开 ${rel(pageDir)}/index.html`} 逐帧读文字`);
        const r = await runTexts({ pageDir, offscreen: useOffscreen, size: pageSize(opts), root: repoRootOf(pageDir) || ROOT, profile: ctx.profile, film: ctx.film, step: opts.step || 1, readyTimeoutMs: (opts.readyTimeout || 120) * 1000, contrast: !opts.noContrast, timeoutMs: ctx.timeoutMs });
        recordPageGroup(g, r);
      } else if (g === 'plates') {
        const images = sub === 'plates' ? (opts.images || []) : [];
        if (images.length && opts.plates) throw usageError('图片路径与 --plates 投影表不能同时使用');
        const platesFile = sub === 'plates' ? offlinePlates : recordFile('plates');
        if (platesFile) {
          const { runPlatesFromJson } = await import('./checks/plates.mjs');
          log(`▶ plates：读取渲染期投影表 ${rel(platesFile)}`);
          const r = await runPlatesFromJson({ platesFile, verifyVideo: recordVerifier(), root: ROOT, size: pageSize(opts), profile: ctx.profile, film: ctx.film, step: opts.step || 1, timeoutMs: ctx.timeoutMs });
          recordPageGroup(g, r);
          continue;
        }
        const pageDir = opts.page ? path.resolve(opts.page) : ctx.film?.dir;
        const hasPage = !!(pageDir && fs.existsSync(path.join(pageDir, 'index.html')));
        const hasOff = !!(pageDir && fs.existsSync(path.join(pageDir, 'offscreen.mjs')));
        const useOffscreen = !images.length && Boolean(opts.offscreen || (!hasPage && hasOff) || (ctx.film?.backend === 'webgpu' && hasOff && !opts.page));
        if (opts.offscreen && !hasOff) throw new QaError('usage.bad-value', `${opts.page || pageDir || '(未指定)'} 里没有 offscreen.mjs`, { exitCode: EXIT.USAGE });
        if (opts.page && !hasPage && !useOffscreen) throw new QaError('usage.bad-value', `${opts.page} 里没有 index.html`, { exitCode: EXIT.USAGE });
        if (!hasPage && !useOffscreen && !images.length && !(ctx.film?.native?.images || []).length) {
          const why = '没有可投影的页面或 offscreen.mjs、film.json 也没有 native.images（给图片路径可只做静态找边）';
          if (sub === 'plates') throw new QaError('usage.bad-value', why, { hint: 'node tools/qa/cli.mjs plates --film films/<名>，或 plates <图片…>', exitCode: EXIT.USAGE });
          skipped.push({ group: 'plates', reason: why });
          continue;
        }
        const { runPlates } = await import('./checks/plates.mjs');
        log(`▶ plates：${useOffscreen ? `离屏加载 ${rel(pageDir)}/offscreen.mjs 逐帧记面片` : hasPage ? `打开 ${rel(pageDir)}/index.html 逐帧记面片` : '静态找边'}`);
        const projDir = (hasPage || useOffscreen) ? pageDir : null;
        const r = await runPlates({ pageDir: projDir, offscreen: useOffscreen, size: pageSize(opts), root: (projDir && repoRootOf(projDir)) || ROOT, profile: ctx.profile, film: ctx.film, step: opts.step || 1, images, readyTimeoutMs: (opts.readyTimeout || 120) * 1000, timeoutMs: ctx.timeoutMs });
        recordPageGroup(g, r);
      } else if (g === 'projection') {
        const file = recordFile('projection');
        if (!file) {
          const why = '没有投射质检记录（work/projection.json，也可用 --projection 指定）';
          if (sub === 'projection') throw new QaError('usage.bad-value', why, { hint: '用 --projection 指定记录（绘制命令 beiming paint 写在它的输出目录里），或用 --run-dir 指向带 work/projection.json 的运行目录', exitCode: EXIT.USAGE });
          skipped.push({ group: 'projection', reason: why });
          continue;
        }
        log(`▶ projection：读取 ${rel(file)}`);
        const { runProjectionFromJson } = await import('./checks/projection.mjs');
        const r = runProjectionFromJson({ projectionFile: file, profile: ctx.profile, root: ROOT });
        checks.push(...r.checks); warnings.push(...r.warnings); extra.projection = r.summary;
      } else if (g === 'sync') {
        // 事件表：--events 优先；作品描述没写 events 时，先找运行目录的 events.json，再找作品目录的 events.json
        let evFile = opts.events ? path.resolve(opts.events) : null;
        if (!evFile && !(ctx.film?.events || []).length && input && runDirOf(input) && fs.existsSync(path.join(runDirOf(input), 'events.json'))) {
          evFile = path.join(runDirOf(input), 'events.json');
          warnings.push(`作品描述没有 events，声画同步改用 ${rel(evFile)}`);
        }
        if (!evFile && !(ctx.film?.events || []).length && ctx.film?.dir && fs.existsSync(path.join(ctx.film.dir, 'events.json'))) {
          evFile = path.join(ctx.film.dir, 'events.json');
          warnings.push(`作品描述没有 events，声画同步改用 ${rel(evFile)}`);
        }
        if (evFile) reads.push([evFile, '事件表']);
        const events = evFile ? loadEvents(evFile, ctx.film?.fps || null) : (ctx.film?.events || []);
        const silent = ctx.film?.audioMode === 'none';   // 成片里只有一条静音音轨，事件里留着的声音名不算数
        if (silent || !events.some(e => e.needsSound)) {
          const why = silent ? '作品声明无声（audio.mode 是 none）' : opts.events ? `${opts.events} 里没有要求有声的事件` : '作品描述没有要求有声的事件（events[].audio / sfx / cue）';
          if (sub === 'sync') throw new QaError('usage.nothing-to-check', why, { hint: silent ? '无声片没有声音可对' : '用 --events 指定事件表，或在 film.json 的 events 里给事件写 audio', exitCode: EXIT.USAGE });
          skipped.push({ group: 'sync', reason: why });
          continue;
        }
        const { runSync } = await import('./checks/sync.mjs');
        log(`▶ sync：${events.filter(e => e.needsSound).length} 个要求有声的事件`);
        const r = await runSync({ input, profile: ctx.profile, film: ctx.film, events, probe, timeoutMs: ctx.timeoutMs });
        checks.push(...r.checks);
      } else if (GEOMETRY.includes(g)) {
        const geo = geometry;
        let why = geo ? null : '作品没有几何记录 work/geometry.json';
        if (geo && g === 'sweep' && geo.props.length < 2) why = '几何记录里不到两个道具，没有可以互相比的';
        if (why) {
          if (sub === g) throw new QaError('usage.bad-value', why, { hint: '用 --geometry 指定几何记录，或用 --run-dir 指向带 work/geometry.json 的运行目录', exitCode: EXIT.USAGE });
          skipped.push({ group: g, reason: why });
          continue;
        }
        log(`▶ ${g}：读取几何记录 ${rel(geo.file)}，${geo.props.length} 个道具`);
        const r = g === 'layer-a' ? (await import('./checks/layer-a.mjs')).runLayerA({ geometry: geo }) : (await import('./checks/sweep.mjs')).runSweep({ geometry: geo });
        recordPageGroup(g, r);
      }
    } catch (e) {
      if (e instanceof QaError && (e.exitCode === EXIT.USAGE || sub !== 'report')) throw e;
      errors.push({ group: g, error: e });
      log(`  ${g} 没能完成：${e.message}`);
      const { CHECKS, makeCheck, notRun } = await import('./lib/checks.mjs');
      for (const id of Object.keys(CHECKS).filter(k => CHECKS[k].group === g)) checks.push(notRun(makeCheck(id), e.message, e.hint));
    }
  }
  if (sub === 'report') {
    const ki = await knownIssues(ctx.film);
    if (ki) checks.push(ki);
  }
  for (const c of checks) applyWaivers(c, ctx.waivers);
  const report = buildReport({
    film: ctx.film, input: input ? { path: rel(input), sha256: facts?.sha256 || await sha256File(input), bytes: facts?.size ?? fs.statSync(input).size } : null,
    profile: ctx.profile, checks, groups: groups.filter(g => !skipped.some(s => s.group === g)), skipped, warnings,
    env: { ffmpeg: env.ffmpeg ?? null, node: env.node, platform: env.platform }, extra: { ...extra, facts: facts || null, framesOfInterest: foi },
  });
  return { report, errors, ctx, probe, foi, reads };
}

// 同一个文件按文件标识比：只差大小写的名字、硬链接、符号链接都认得出；输出还不存在时不可能覆盖谁
function sameFile(a, b) {
  try {
    const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
}

async function knownIssues(film) {
  const { makeCheck, finding, settle } = await import('./lib/checks.mjs');
  const file = path.join(ROOT, 'docs/quality/known-issues.json');
  if (!film || !fs.existsSync(file)) return null;
  const c = makeCheck('known-issues.open', { expected: '没有未放行的 P0 / P1' });
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { finding(c, { key: 'parse', status: 'warn', message: `docs/quality/known-issues.json 读不出来：${e.message}` }); return settle(c); }
  const mine = (doc.issues || []).filter(i => i.film === film.id);
  c.value = mine.length ? mine.map(i => `${i.id}（${i.severity}，${i.status}）`).join('、') : '台账里没有本作品的条目';
  for (const i of mine.filter(x => x.status === 'open')) {
    finding(c, { key: i.id, target: i.id, status: ['P0', 'P1'].includes(i.severity) ? 'fail' : 'warn', message: `${i.id} ${i.title}（${i.severity}，未关闭）`, hint: i.regression?.command ? `修好后跑：${i.regression.command}` : null });
  }
  return settle(c);
}

// 报告默认写到：运行目录下的 qa/；成片在某个 out/ 目录里时写到同目录的 qa/<文件名>/；否则写到仓库根的 out/qa/<文件名>/
function defaultOutDir(input) {
  const run = runDirOf(input);
  if (run) return path.join(run, 'qa');
  const abs = path.resolve(input);
  const base = path.basename(abs).replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_') || 'film';
  const root = repoRootOf(abs) || ROOT;
  const relDir = path.relative(root, path.dirname(abs));
  const inOut = !relDir.startsWith('..') && !path.isAbsolute(relDir) && relDir.split(path.sep).includes('out');
  return inOut ? path.join(path.dirname(abs), 'qa', base) : path.join(root, 'out', 'qa', base);
}

function printHuman(report) {
  const W = { pass: '通过', fail: '不通过', warn: '注意', waived: '豁免' };
  const lines = [`${report.ok ? '✔ 机器检查通过' : '✘ 机器检查不通过'}\u3000档位 ${report.profile.id}${report.input ? `\u3000${report.input.path}` : ''}`];
  for (const c of report.checks) {
    lines.push(`  ${W[c.status].padEnd(4)} ${c.id.padEnd(22)} ${String(c.value ?? '').slice(0, 70)}`);
    for (const f of (c.findings || []).filter(x => x.status === 'fail' || x.status === 'warn').slice(0, 4)) lines.push(`         · ${f.message}${f.status === 'fail' && f.hint ? `\n           改法：${f.hint}` : ''}`);
  }
  if (report.skipped.length) lines.push(`  未执行：${report.skipped.map(s => `${s.group}（${s.reason}）`).join('；')}`);
  for (const w of report.warnings) lines.push(`  提示：${w}`);
  process.stdout.write(lines.join('\n') + '\n');
}

async function main(argv) {
  const sub = argv[0];
  if (sub === undefined) { process.stderr.write(usage() + '\n'); return { code: EXIT.USAGE, command: 'qa', error: usageError('缺少子命令', '用 --help 查看用法', 'usage.missing-argument') }; }
  if (SUBS[sub] && hasFlagBeforeDelimiter(argv.slice(1), ['--help', '-h'])) {
    process.stdout.write(usage(sub) + '\n');
    return { code: EXIT.OK, command: `qa ${sub}`, silent: true };
  }
  if (sub === 'help' || hasFlagBeforeDelimiter(argv, ['--help', '-h'])) {
    process.stdout.write(usage() + '\n');
    return { code: EXIT.OK, command: 'qa', silent: true };
  }
  if (sub.startsWith('-')) {
    // 子命令写在最前面：开头就是选项时，除 --json 外的选项都不认识（--help / -h 已在上面处理）
    const bad = argv.find(a => a.startsWith('-') && a !== '--json');
    if (bad) throw usageError(`不认识的选项 ${bad.split('=')[0]}`, `子命令写在最前面：node tools/qa/cli.mjs <${Object.keys(SUBS).join('|')}> [参数]`, 'usage.unknown-option');
    throw usageError('缺少子命令', `可用：${Object.keys(SUBS).join('、')}`, 'usage.missing-argument');
  }
  if (!SUBS[sub]) throw usageError(`未知子命令 ${sub}`, `可用：${Object.keys(SUBS).join('、')}`, 'usage.unknown-command');
  const spec = SUBS[sub];
  const { opts, positionals } = parseArgs(argv.slice(1), { options: spec.options, positionals: { min: 0, max: spec.max ?? spec.pos, names: [spec.args] } });
  if (sub === 'plates') {
    opts.images = positionals;
    for (const f of positionals) if (!fs.existsSync(f)) throw new QaError('usage.no-file', `找不到图片：${f}`, { exitCode: EXIT.USAGE });
  }
  const command = `qa ${sub}`;
  if (opts.help) { process.stdout.write(usage(sub) + '\n'); return { code: EXIT.OK, command, silent: true }; }
  if (positionals.length < spec.pos) throw usageError(`缺少参数 ${spec.args}`, `node tools/qa/cli.mjs ${sub} --help`, 'usage.missing-argument');

  ROOT = repoRootOf((sub !== 'plates' && positionals[0]) || opts.page || opts.film || opts.runDir || opts.texts || opts.plates || opts.geometry || opts.projection || positionals[0] || process.cwd()) || REPO_ROOT;
  if (sub === 'profiles') {
    const store = loadProfiles({ root: ROOT, file: opts.profilesFile || null });
    const list = [...store.profiles.values()].map(p => ({ id: p.id, label: p.label, source: p.source, width: p.width, height: p.height, fps: p.fps, pixFmt: p.video.pixFmt, color: `${p.video.colorRange}/${p.video.colorSpace}`, loudness: `${p.audio.integratedLufs}±${p.audio.lufsTolerance} LUFS`, truePeak: `≤${p.audio.truePeakMaxDbtp} dBTP` }));
    if (!opts.json) process.stdout.write(list.map(p => `${p.id.padEnd(24)} ${p.width}×${p.height} ${p.fps}fps ${p.color} ${p.loudness} ${p.truePeak}  来源 ${p.source}`).join('\n') + '\n');
    return { code: EXIT.OK, command, ok: true, result: { source: store.source, profiles: list }, warnings: [...store.warnings, ...new Set([...store.profiles.values()].flatMap(p => p.warnings))], json: opts.json };
  }
  if (sub === 'validate') {
    const f = positionals[0];
    if (!fs.existsSync(f)) throw new QaError('usage.no-file', `找不到 ${f}`, { exitCode: EXIT.USAGE });
    let doc;
    try { doc = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return { code: EXIT.GATE, command, ok: false, error: new QaError('report.invalid', `${f} 不是合法 JSON：${e.message}`), json: opts.json }; }
    const v = validateReport(doc);
    if (!opts.json) process.stdout.write(v.ok ? `✔ ${f} 结构合格\n` : `✘ ${f} 结构不合格：\n${v.errors.map(x => '  · ' + x).join('\n')}\n`);
    return { code: v.ok ? EXIT.OK : EXIT.GATE, command, ok: v.ok, result: v, json: opts.json, error: v.ok ? null : new QaError('report.invalid', v.errors[0]) };
  }
  if (sub === 'vmaf') {
    if (!opts.ref) throw usageError('缺少 --ref <参考视频>', 'node tools/qa/cli.mjs vmaf --help', 'usage.missing-argument');
    // 附录 C1 契约：输入、--n-subsample/--n-threads 正整数、--model 白名单与 --out 目录/落盘路径冲突均在跑 libvmaf 前校验并报 EXIT.USAGE (2)，绝不覆写已有文件
    checkInput(positionals[0]);
    if (!fs.existsSync(opts.ref) || !fs.statSync(opts.ref).isFile()) throw new QaError('usage.no-file', `参考视频不存在或不是普通文件：${opts.ref}`, { exitCode: EXIT.USAGE });
    if (opts.nSubsample !== undefined && !(Number.isSafeInteger(opts.nSubsample) && opts.nSubsample >= 1)) {
      throw usageError(`--n-subsample 要正整数（隔帧采样间隔），收到「${opts.nSubsample}」`, 'node tools/qa/cli.mjs vmaf --help', 'usage.bad-value');
    }
    if (opts.nThreads !== undefined && !(Number.isSafeInteger(opts.nThreads) && opts.nThreads >= 1)) {
      throw usageError(`--n-threads 要正整数（CPU 线程数），收到「${opts.nThreads}」`, 'node tools/qa/cli.mjs vmaf --help', 'usage.bad-value');
    }
    let modelName;
    if (opts.model !== undefined) {
      const mc = validateModelName(opts.model);
      if (!mc.ok) throw usageError(mc.reason, 'node tools/qa/cli.mjs vmaf --help', 'usage.bad-value');
      modelName = mc.model;
    }
    if (opts.out) {
      const outAbs = path.resolve(opts.out);
      const outReport = path.join(outAbs, 'vmaf.json');
      for (const [f, what] of [[positionals[0], '待测成片'], [opts.ref, '参考视频']]) {
        const inputAbs = path.resolve(f);
        if (sameFile(outAbs, inputAbs) || sameFile(outReport, inputAbs)) {
          throw usageError(`--out 指向${what}或输出报告 ${rel(outReport)} 与${what}（${f}）冲突，写 vmaf.json 会覆盖输入文件`, '把 --out 换到别的目录', 'usage.bad-value');
        }
      }
      let outLstat;
      try { outLstat = fs.lstatSync(outAbs, { throwIfNoEntry: false }); } catch (e) {
        if (e?.code === 'ENOTDIR') throw usageError(`--out 路径上级包含非目录文件：${opts.out}`, '把 --out 换到合法目录路径', 'usage.bad-value');
        throw e;
      }
      if (outLstat) {
        let outStat;
        try { outStat = fs.statSync(outAbs); } catch {
          throw usageError(`--out 指向悬空符号链接或不可访问路径：${opts.out}`, '把 --out 换到有效目录路径', 'usage.bad-value');
        }
        if (!outStat.isDirectory()) {
          throw usageError(`--out 必须指向目录，当前已存在非目录文件：${opts.out}`, '把 --out 换到目录路径', 'usage.bad-value');
        }
      }
    }
    const { runVmafCheck } = await import('./checks/vmaf.mjs');
    const r = await runVmafCheck({
      distorted: positionals[0], reference: opts.ref,
      ...(opts.nSubsample !== undefined ? { nSubsample: opts.nSubsample } : {}),
      ...(opts.nThreads !== undefined ? { nThreads: opts.nThreads } : {}),
      ...(modelName ? { model: modelName } : {}),
      ...(opts.timeout ? { timeoutMs: opts.timeout * 1000 } : {}),
    });
    const outFiles = opts.out ? await writeOut(path.resolve(opts.out), [{ name: 'vmaf.json', data: JSON.stringify(r.evidence, null, 1) + '\n', kind: 'qa-vmaf' }]) : [];
    const code = r.evidence.status === 'skipped' ? EXIT.ENV : r.evidence.passed ? EXIT.OK : EXIT.GATE;
    if (!opts.json) process.stdout.write(`${r.evidence.status === 'skipped' ? '○' : r.evidence.passed ? '✔' : '✘'} vmaf ${r.check.value}${r.check.message ? `（${r.check.message}）` : ''}\n`);
    return { code, command, ok: code === EXIT.OK, outputs: outFiles, result: r.evidence, json: opts.json, error: code === EXIT.OK ? null : new QaError(code === EXIT.ENV ? 'env.libvmaf-missing' : 'qa.vmaf', r.check.message || r.check.value, { exitCode: code }) };
  }

  const input = spec.pos ? positionals[0] : null;
  if (input) checkInput(input);
  const { report, errors, ctx, probe, foi, reads } = await runGroups(sub, opts, input);
  if (sub === 'report' && !report.checks.length) {
    throw usageError(`没有执行任何检查，不写报告：${report.skipped.map(x => `${x.group}（${x.reason}）`).join('、') || '全部检查组都被 --skip 跳过'}`, '少跳过几组，或给出几何记录（--geometry / 运行目录的 work/geometry.json）');
  }
  const outputs = [];
  let outDir = opts.out ? path.resolve(opts.out) : null;
  if (sub === 'report') outDir = outDir || defaultOutDir(input);
  const outNames = sub === 'report' ? ['report.json', 'report.md', 'contact.jpg'] : outDir ? [`${sub}.json`] : [];
  // 点了名的记录即使所属的组被跳过、没真读，也不许被输出盖掉
  const inputs = [...reads, [ctx.filmFile, '作品描述'], [input, '成片'], [opts.profilesFile, '档位表'],
    ...['geometry', 'projection', 'texts', 'plates', 'telemetry', 'events'].map(k => [opts[k], `--${k} 给的文件`]),
    ...(opts.waivers || []).map(f => [f, '豁免文件']), ...(opts.images || []).map(f => [f, '输入图片'])];
  for (const [read, what] of inputs) {
    const hit = read && outNames.map(n => path.join(outDir, n)).find(f => sameFile(f, read));
    if (hit) throw usageError(`输出文件 ${rel(hit)} 就是读取的${what}，写报告会覆盖${what}`, `把 --out 换到别的目录，或把${what}换个文件名`);
  }
  if (sub === 'report') {
    const files = [];
    let sheet = null;
    if (!opts.noSheet && probe?.video) {
      try {
        const { contactSheet } = await import('./lib/sheet.mjs');
        sheet = await contactSheet({ input, probe, film: ctx.film, report, framesOfInterest: foi, timeoutMs: ctx.timeoutMs });
        files.push({ name: 'contact.jpg', data: sheet.jpeg, kind: 'qa-contact-sheet' });
        sheet.file = 'contact.jpg';
      } catch (e) { report.warnings.push(`联系表没出成：${e.message}`); sheet = null; }
    }
    report.contactSheet = sheet ? { file: 'contact.jpg', cells: sheet.cells } : null;
    const reportPath = rel(path.join(outDir, 'report.json'));
    report.technicalAcceptance = technicalAcceptanceFrom(report, reportPath);
    files.unshift({ name: 'report.json', data: JSON.stringify(report, null, 1) + '\n', kind: 'qa-report' }, { name: 'report.md', data: toMarkdown(report, { sheet }), kind: 'qa-markdown' });
    outputs.push(...await writeOut(outDir, files));
  } else if (outDir) {
    outputs.push(...await writeOut(outDir, [{ name: `${sub}.json`, data: JSON.stringify(report, null, 1) + '\n', kind: `qa-${sub}` }]));
  }
  if (!opts.json) printHuman(report);
  if (outputs.length && !opts.json) process.stdout.write(outputs.map(o => `  写出 ${o.path}`).join('\n') + '\n');
  const envErr = errors.find(e => e.error instanceof QaError && e.error.exitCode === EXIT.ENV);
  const tmo = errors.find(e => e.error instanceof QaError && e.error.exitCode === EXIT.TIMEOUT);
  const rt = errors.find(e => !(e.error instanceof QaError) || e.error.exitCode === EXIT.RUNTIME);
  const firstErr = envErr || tmo || rt;
  const code = envErr ? EXIT.ENV : tmo ? EXIT.TIMEOUT : rt ? EXIT.RUNTIME : report.ok ? EXIT.OK : EXIT.GATE;
  const runDir = input ? runDirOf(input) : null;
  const runJson = runDir && fs.existsSync(path.join(runDir, 'run.json')) ? rel(path.join(runDir, 'run.json')) : null;
  const gateErr = code === EXIT.GATE ? new QaError('qa.gate', `硬门不通过：${report.summary.hardFailures.join('、')}`, { hint: '先修「必须先修的问题」，再重跑同一条命令' }) : null;
  return { code, command, ok: code === EXIT.OK, result: report, outputs, runJson, warnings: report.warnings, error: firstErr ? Object.assign(firstErr.error, { message: `${firstErr.group}：${firstErr.error.message}` }) : gateErr, json: opts.json };
}

const argv = process.argv.slice(2);
const wantJson = hasFlagBeforeDelimiter(argv, ['--json']);
const commandName = SUBS[argv[0]] ? `qa ${argv[0]}` : 'qa';
let signalled = false;
const uninstallSignals = installSignalHandlers({
  json: () => wantJson,
  command: () => commandName,
  onSignal: () => { signalled = true; },
});
let res;
try {
  res = await main(argv);
} catch (e) {
  if (signalled) {
    res = null;
  } else {
    const qe = e instanceof QaError ? e : new QaError('internal', `内部错误：${e.message}`, { hint: '这是 QA 工具本身的问题，请带上下面的堆栈报告给维护者', exitCode: EXIT.RUNTIME });
    if (!(e instanceof QaError)) process.stderr.write(`${e.stack}\n`);
    if (!wantJson) process.stderr.write(`错误：${qe.message}${qe.hint ? `\n下一步：${qe.hint}` : ''}\n`);
    res = { code: qe.exitCode, command: commandName, ok: false, error: qe, json: wantJson };
  }
}
if (!signalled && res) {
  await runCleanups();
  if (!signalled) {
    uninstallSignals();
    if (res.json || (wantJson && !res.silent)) {
      process.stdout.write(JSON.stringify(envelope({ ok: res.ok, exitCode: res.code, command: res.command, error: res.error, outputs: res.outputs, runJson: res.runJson, warnings: res.warnings, result: res.result })) + '\n');
    } else if (res.error && res.code === EXIT.GATE && !res.silent) {
      process.stderr.write(`${res.error.message}${res.error.hint ? `\n下一步：${res.error.hint}` : ''}\n`);
    }
    process.exitCode = res.code;
  }
}
