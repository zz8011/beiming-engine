// 北冥仓库 · 出片编排 · 四条路线共用的交付步骤：网页版、海报、联系表、播放页、机器 QA。
//   web      master 之外另编一份网页版（从最高质量的画面源编一次，色彩一次性转 BT.709 tv；声音复制母版 AAC）→ web.mp4
//            步骤 meta（同步写入 run.json 的 steps[].meta）记下来源画面源与母版指纹：from、fromSha256、master、
//            masterSha256（label 写隐式 AIGC 标识前的母版容器哈希）、masterVideoStreamSha256（母版视频码流哈希，跨无损写标识不变）
//   label    film.json 的 aigc.contains = true 时，给 master.mp4 与 web.mp4 写隐式 AIGC 标识（mp4 comment，决定 D11）：
//            字符串由 core/foundation/aigc.mjs 的 ffmpegMetadataArgs 生成（ProduceID = <作品 id>@<run-id>），只改容器元数据，
//            码流逐位不变；写完读回核对，run.json 的 aigc 记下写入的 comment
//   poster   本次运行的海报帧（film.json 的 poster / posterFrame，缺省片长 60% 处）→ poster.jpg
//   contact  联系表：概览（约每 1–2 秒一格，含片尾帧）+ 每个切点前 3 后 3 帧的逐帧条；标帧号、时间码、镜头号与切点 → contact.jpg
//            只取本次运行的帧（从本次的视频里按帧号解码），不会混进旧静帧（加固计划 TOOLS-08）
//   player   单文件播放页：标题、画幅、时长、镜头分段与切点来自 film.json 与 ffprobe；逐帧步进、跳切点 → player.html
//            走看片流程的作品旁边多一栏送审的内容（lib/review-page.mjs），看完片、记了着落以后重做
//   qa       node tools/qa/cli.mjs report（机器 QA 门）→ qa/report.json、report.md、contact.jpg；硬门不过退出码 4。
//            本次规格与 film.json 不同时作品描述给 film.effective.json；--no-qa 与 --size 的工作版（不是交付件）不跑
// 这些步骤都很轻，不进缓存（--from 时照常重跑）。
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './repo.mjs';
import { resolveRenderer } from './spec.mjs';
import { runQa } from './qa.mjs';
import { mixOf } from './native-steps.mjs';
import { animaticPicture, animaticSound, pageTexts, sceneTexts, hiddenTextProblems, forecastText } from './early-checks.mjs';
import { PLAYER, reviewPanel } from './review-page.mjs';
import { ffmpegMetadataArgs, parseImplicitLabel, EXPLICIT } from '../../../core/foundation/aigc.mjs';

const CONTACT = path.join(ROOT, 'tools/contact_sheet.py');

// 画面源：A / C 用逐帧中间件（work/video.mp4，比母版少一代有损）；B 用原生母版
const pictureSource = ctx => ctx.art.video || ctx.art.master || ctx.art.animatic;

export const web = {
  id: 'web', title: '网页版（H.264 High@4.1，BT.709 tv）',
  key: ctx => ctx.hashJson({ step: 'web@2', src: ctx.fileHash(pictureSource(ctx)), master: ctx.art.master ? ctx.fileHash(ctx.art.master) : null, fps: ctx.fps, ffmpeg: ctx.tools.ffmpeg, ...(ctx.opts.encoder && ctx.opts.encoder !== 'x264' ? { encoder: ctx.opts.encoder } : {}) }),
  outputs: () => ({ web: 'web.mp4' }),
  restored(ctx, meta) {
    const src = pictureSource(ctx);
    const master = ctx.art.master || null;
    if (src) meta.from = ctx.rel(src);
    if (master) meta.master = ctx.rel(master);
  },
  async run(ctx) {
    const src = pictureSource(ctx);
    const master = ctx.art.master || null;
    const info = await ctx.media.probe(ctx.exec, src, { count: false });
    await ctx.media.encodeWeb(ctx.exec, { src, srcInfo: info, audioFrom: master, out: path.join(ctx.run.dir, 'web.mp4'), fps: ctx.fps, encoder: ctx.opts.encoder, logFile: ctx.logFile('web'), timeoutSec: ctx.opts.timeout || 1800 });
    const masterVideoStreamSha256 = master ? await ctx.media.videoStreamSha256(ctx.exec, master) : null;
    return {
      from: ctx.rel(src),
      fromSha256: ctx.fileHash(src),
      master: master ? ctx.rel(master) : null,
      // 写入隐式 AIGC 标识（后续 label 步骤）前的母版容器文件 sha256；含 AIGC 标识的成片会重写容器元数据，
      // 跨无损写标识的母版血缘校验以 masterVideoStreamSha256 为准，终态母版文件哈希见 run.json 的 outputs。
      masterSha256: master ? ctx.fileHash(master) : null,
      masterVideoStreamSha256,
      colorIn: info.color,
    };
  },
};

// 隐式标识的参数：kinds 取 film.json 的 aigc.kinds（visual / voice / music），没写按 visual；tools 取 aigc.tools（生成工具名，写进人读说明）
export function aigcLabel(ctx) {
  const a = ctx.film.raw?.aigc;
  if (!a || a.contains !== true) return null;
  const kinds = Array.isArray(a.kinds) && a.kinds.length && a.kinds.every(k => Object.hasOwn(EXPLICIT, k)) ? a.kinds : ['visual'];
  const tools = Array.isArray(a.tools) ? a.tools.filter(t => typeof t === 'string' && t.trim()) : [];
  const opts = { producer: '北冥引擎 Beiming Engine', produceId: `${ctx.film.id}@${ctx.run.id}`, kinds, tools };
  const args = ffmpegMetadataArgs(opts);
  return { ...opts, args, comment: args[1].replace(/^comment=/, '') };
}

export const label = {
  id: 'label', title: '隐式 AIGC 标识（mp4 comment，D11）',
  when: ctx => (aigcLabel(ctx) ? true : 'film.json 没有声明 aigc.contains = true'),
  async run(ctx) {
    const L = aigcLabel(ctx);
    const files = [ctx.art.master, ctx.art.web, ctx.art.animatic].filter(f => f && fs.existsSync(f));
    for (const f of files) {
      // 重写容器元数据会改变文件 sha256（早于本步的 web.meta.masterSha256 为写标识前容器哈希），视频码流与 masterVideoStreamSha256 不变
      await ctx.media.setMetadata(ctx.exec, f, L.args, { logFile: ctx.logFile('label') });
      const got = await ctx.media.readComment(ctx.exec, f);
      const parsed = parseImplicitLabel(got);
      if (got !== L.comment || !parsed.ok) ctx.fail(1, 'aigc-label', `${path.basename(f)} 的隐式 AIGC 标识没写进去或读回不一致：${parsed.problems.join('；') || '内容不同'}`, '检查 FFmpeg 版本（≥ 7）；看 logs/label.log');
    }
    ctx.aigc = { contains: true, comment: L.comment, kinds: L.kinds, tools: L.tools, files: files.map(f => ctx.rel(f)), by: 'core/foundation/aigc.mjs ffmpegMetadataArgs' };
    return { files: files.map(f => path.basename(f)), comment: L.comment };
  },
};

export const poster = {
  id: 'poster', title: '海报帧',
  outputs: () => ({ poster: 'poster.jpg' }),
  async run(ctx) {
    const f = Math.min(ctx.frames - 1, Math.round(ctx.film.posterFrame * ctx.fps / ctx.film.fps));
    const dir = path.join(ctx.run.work, 'poster');
    const got = await ctx.media.extractFrames(ctx.exec, pictureSource(ctx), [f], dir, { logFile: ctx.logFile('poster') });
    await ctx.exec(ctx.media.FFMPEG(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', got.get(f), '-q:v', '2', path.join(ctx.run.dir, 'poster.jpg')], { label: '海报 JPEG', quiet: true, sweep: false });
    fs.rmSync(dir, { recursive: true, force: true });
    return { frame: f };
  },
};

// 联系表取哪些帧：概览约 20 格（短片逐几帧、长片按半秒 / 整秒的倍数放宽，间隔落在整齐的帧数上）+ 片尾帧；
// 每个切点 c 取 c−3 … c+2（前 3 后 3）。例：24 fps × 240 帧 → 每 12 帧（0.5 秒）一格，共 21 格；72 帧 → 每 4 帧一格。
export function contactPlan({ frames, fps, cuts, maxStrips = 16, target = 20 }) {
  const raw = frames / target;
  const q = raw >= fps / 2 ? fps / 2 : raw >= fps / 4 ? fps / 4 : 1;
  const step = Math.max(1, Math.ceil(raw / q) * q);
  const overview = [];
  for (let f = 0; f < frames; f += step) overview.push(Math.round(f));
  if (overview.at(-1) !== frames - 1) overview.push(frames - 1);
  const strips = cuts.slice(0, maxStrips).map(c => ({ cut: c, frames: [c - 3, c - 2, c - 1, c, c + 1, c + 2].filter(f => f >= 0 && f < frames) }));
  return { overview, strips, truncated: Math.max(0, cuts.length - maxStrips) };
}

function shotOf(shots, f) { return (shots.find(s => f >= s.in && f < s.out) || shots.at(-1)).id; }

export async function writeContactSheet(ctx, { tiles, strips = [], out, header = {} }) {
  const manifest = {
    title: ctx.film.title, film: ctx.film.id, run: ctx.run.id, profile: ctx.profile.id, width: ctx.width, height: ctx.height, fps: ctx.fps, frames: ctx.frames,
    kind: ctx.kind, final: !!ctx.final, shots: ctx.shots.filter(s => !s.implicit).map(s => ({ id: s.id, in: s.in, out: s.out })), cuts: ctx.cuts,
    tiles, strips, ...header,
  };
  const mf = path.join(ctx.run.work, 'contact.json');
  fs.writeFileSync(mf, JSON.stringify(manifest, null, 1));
  await ctx.exec(...ctx.py([CONTACT, out, '--manifest', mf]), { label: '联系表（tools/contact_sheet.py）', timeoutSec: 600, logFile: ctx.logFile('contact'), quiet: true, sweep: false });
  return out;
}

export const contact = {
  id: 'contact', title: '联系表（本次运行的帧）',
  outputs: () => ({ contact: 'contact.jpg' }),
  async run(ctx) {
    const plan = contactPlan({ frames: ctx.frames, fps: ctx.fps, cuts: ctx.cuts });
    const want = [...new Set([...plan.overview, ...plan.strips.flatMap(s => s.frames)])];
    const dir = path.join(ctx.run.work, 'contact-frames');
    const got = await ctx.media.extractFrames(ctx.exec, pictureSource(ctx), want, dir, { logFile: ctx.logFile('contact') });
    const tile = f => ({ file: got.get(f), frame: f, shot: shotOf(ctx.shots, f), cut: ctx.cuts.includes(f) });
    await writeContactSheet(ctx, {
      tiles: plan.overview.map(tile), strips: plan.strips.map(s => ({ cut: s.cut, tiles: s.frames.map(tile) })),
      out: path.join(ctx.run.dir, 'contact.jpg'), header: { truncatedStrips: plan.truncated },
    });
    fs.rmSync(dir, { recursive: true, force: true });
    return { tiles: plan.overview.length, strips: plan.strips.length, truncatedStrips: plan.truncated };
  },
};

export const player = {
  id: 'player', title: '播放页（tools/make_html.py）',
  outputs: () => ({ player: 'player.html' }),
  async run(ctx) {
    const video = ctx.art.web || ctx.art.animatic || ctx.art.master;
    const meta = {
      title: ctx.film.title, film: ctx.film.id, run: ctx.run.id, kind: ctx.kind, final: !!ctx.final, profile: ctx.profile.id, fps: ctx.fps, frames: ctx.frames,
      width: ctx.width, height: ctx.height, duration: ctx.frames / ctx.fps,
      shots: ctx.shots.filter(s => !s.implicit).map(s => ({ id: s.id, in: s.in, out: s.out })), cuts: ctx.cuts,
      aigc: ctx.film.raw?.aigc?.contains === true ? (ctx.film.raw.aigc.note || '含 AI 生成画面') : null,
      embed: ctx.opts.embed || 'auto',
      review: reviewPanel(ctx.film, { dir: ctx.run.dir, run: { job: ctx.kind, final: !!ctx.final, expected: { fps: ctx.fps, frames: ctx.frames, shots: ctx.shots } } }, ctx.outRoot),
    };
    const mf = path.join(ctx.run.work, 'player.json');
    fs.writeFileSync(mf, JSON.stringify(meta, null, 1));
    await ctx.exec(...ctx.py([PLAYER, video, path.join(ctx.run.dir, 'player.html'), '--meta', mf, '--embed', meta.embed]), { label: '播放页', timeoutSec: 600, logFile: ctx.logFile('player'), quiet: true, sweep: false });
    return { video: path.basename(video) };
  },
};

// QA 的输入（build 与 film qa 共用）：作品描述（本次规格与 film.json 不同时用运行目录的 film.effective.json）、页面目录与视口、
// 页面导出的事件表（film.json 没写 events 时）。口径说明见 tools/film/lib/qa.mjs 文件头
export function qaInputs({ film, runDir, width, height, filmEffective = null, renderer = null }) {
  const dNoOverlay = film.route === 'd' && film.pathtrace?.overlay !== 'page';
  const hasPage = film.route !== 'b' && !dNoOverlay && fs.existsSync(path.join(film.pageDir, 'index.html'));
  const hasOff = film.route !== 'b' && film.route !== 'd' && fs.existsSync(path.join(film.dir, 'offscreen.mjs'));
  const useOff = hasOff && (!hasPage || resolveRenderer(film, renderer) === 'offscreen');
  const active = hasPage || useOff;
  const ev = path.join(runDir, 'events.json');
  const texts = !active && film.route === 'd' ? path.join(runDir, 'work', 'texts.json') : null;
  const hasTexts = Boolean(texts && fs.existsSync(texts));
  const out = {
    filmFile: filmEffective || null,
    pageDir: useOff ? film.dir : (hasPage ? film.pageDir : null),
    size: active || hasTexts ? [width, height] : null,
    events: (active || film.route === 'd') && !film.events.length && fs.existsSync(ev) ? ev : null,
  };
  if (useOff) out.offscreen = true;
  if (hasTexts) out.texts = texts;
  return out;
}

export const qa = {
  id: 'qa', title: '机器 QA 门（tools/qa/cli.mjs，P07）',
  when: ctx => (ctx.opts.noQa ? '加了 --no-qa' : ctx.sizeWork ? '按 --size 改了画幅的工作版不是交付件：不跑交付 QA（规格核对见 checks/output.json）' : true),
  outputs: () => ({ qaReport: 'qa/report.json', qaMarkdown: 'qa/report.md', qaContact: 'qa/contact.jpg' }),
  async run(ctx) {
    // 页面型作品把页面目录与视口交给 QA（纯 webgpu 或 --renderer offscreen 时交给离屏宿主，免启动浏览器）；B 没有页面，QA 自己跳过这两组。
    // 本次规格与 film.json 不同（--profile 换了画幅或帧率）时，作品描述给运行目录里换算好的 film.effective.json
    const inputs = qaInputs({ film: ctx.film, runDir: ctx.run.dir, width: ctx.width, height: ctx.height, filmEffective: ctx.filmEffective?.path, renderer: ctx.opts.renderer });
    // QA 要整片解码好几遍、文字组还要逐帧开页面：总时限按帧数给（每帧约 1.5 秒上限，最少 15 分钟）
    const r = await runQa({ master: ctx.art.master, film: ctx.film, profile: ctx.profile, runDir: ctx.run.dir, exec: ctx.exec, ...inputs, timeoutSec: ctx.opts.timeout ? Math.max(ctx.opts.timeout, 900) : Math.max(900, Math.round(ctx.frames * 1.5)) });
    for (const o of r.outputs || []) if (o?.path && /^qa-/.test(String(o.kind || ''))) ctx.qaOutputs = [...(ctx.qaOutputs || []), o];
    ctx.qa = r;
    if (r.status === 'not-run') {
      if (ctx.final) ctx.fail(3, r.reason || 'qa-missing', `终渲必须过机器 QA：${r.message}`, '先合入 / 安装 tools/qa/cli.mjs（P07），或去掉 --final 出工作版');
      ctx.warn(r.reason || 'qa-missing', `${r.message}；run.json 的技术验收记为 not-run`);
    } else if (r.status === 'failed') {
      ctx.log(`  ${r.message}`);
    } else ctx.log(`  ${r.message}`);
    for (const m of r.look || []) ctx.warn('qa-look', m);
    return { status: r.status, failed: r.failed || [], warned: r.warned || [] };
  },
};

// 小样出完顺手说一声：照这样出整片，质检会拦哪几条。只告诉：不改退出码、不记技术验收、不进闸门
export const forecast = {
  id: 'forecast', title: '照这样出整片会不会被拦（只告诉，不拦）',
  async run(ctx) {
    // 没有混音时小样放的是提示音；有对白表时小样用的是合成替身配音：这两种的声画和成片不是一回事，不查
    const mix = fs.existsSync(path.join(ctx.film.dir, 'dialogue.json')) ? null : ctx.film.route === 'b' ? mixOf(ctx) : ctx.art.mix;
    const size = [ctx.profile.width, ctx.profile.height];
    const inputs = qaInputs({ film: ctx.film, runDir: ctx.run.dir, width: size[0], height: size[1], filmEffective: ctx.filmEffective?.path, renderer: ctx.opts.renderer });
    const filmFile = inputs.filmFile || path.join(ctx.film.dir, 'film.json');
    // 小样是半分辨率：网页文字按作品画幅另开页面查
    const missed = new Map(), miss = what => why => missed.set(what, why);   // 文字可能查两遍，同一项只说一次
    const texts = () => (inputs.pageDir
      ? pageTexts(ctx.exec, { filmFile, pageDir: inputs.pageDir, size, profile: ctx.profile, offscreen: inputs.offscreen, fps: ctx.fps }, { onMiss: miss('文字') })
      : inputs.texts ? Promise.all([sceneTexts(ctx.exec, { filmFile, textsFile: inputs.texts, profile: ctx.profile }, { onMiss: miss('文字') }),
        ctx.art.bundle ? hiddenTextProblems(ctx.film, ctx.art.bundle, inputs.texts) : []])
        .then(([a, b]) => (a ? [...a, ...b] : b.length ? b : null)) : null);
    const [picture, sound, words] = await Promise.all([animaticPicture(ctx, miss('画面异常')), animaticSound(ctx, mix, miss('声画')), texts()]);
    const found = [...(picture || []), ...(sound || []), ...(words || [])];
    const wordsAs = words?.some(f => f.level === 'info' && f.check === 'texts.contrast') || !inputs.pageDir ? '文字（除了对比度）' : '文字';
    const said = [forecastText(found, [...(picture ? ['画面异常'] : []), ...(sound ? ['声画'] : []), ...(words ? [wordsAs] : [])]), ...[...missed].map(([what, why]) => `${what}没查成，要到成片质检再看：${why}`)].join('\n');
    if (found.some(f => f.level === 'fail')) ctx.warn('forecast', said);
    else ctx.log(said);
    const of = level => found.filter(f => f.level === level).map(f => f.message);
    return { wouldBlock: of('fail'), notes: of('warn') };
  },
};

export function deliverSteps({ kind = 'build' } = {}) {
  if (kind === 'animatic') return [label, contact, player, forecast];
  return [web, label, poster, contact, player, qa];
}
