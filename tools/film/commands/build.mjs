// 北冥仓库 · film build / film animatic：按 film.json 的路线分派出片链，产物与运行记录只写进 <作品>/out/<run-id>/；
//   终渲出了成片另在 <作品>/review/runs/<run-id>.json 留一份摘要（lib/finals.mjs，随作品提交，换一份检出也读得到）。
//   A / C 页面型：probe → mix → cuecheck → video → mux → web → poster → contact → player → qa   （步骤见 engine/render/build.mjs）
//   B 原生：      prepare → preflight → native → web → poster → contact → player → qa          （见 tools/film/lib/native-steps.mjs）
//   D 光追：      preflight → bundle → mix → cuecheck → pathtrace → mux → web → poster → contact → player → qa（见 tools/film/lib/pathtrace-steps.mjs）
//   预演（animatic）：A / C probe → mix → video（半分辨率、previs=1）→ preview → contact → player；B prepare → preflight → native（draft，原画幅）→ contact → player；
//     D preflight → bundle → mix → pathtrace（半分辨率、preview 档）→ preview → contact → player
// 顺序：用法与契约检查（planSession：作品描述、页面、档位、--size / --final、步骤名）→ 新片的流程走到哪、上一版终渲有没有结论（命令里带的 --waive 一起算）→ 本片字体子集
//   → 写审片记录（--waive）→ look 与 animatic 闸门（--final --delivery-mode review）→ 开运行目录；前面任何一项不过都直接退出，不做后面的。
// 新片（film.json 写了 "flow": 1）：需求和镜头说明没写清楚，动态预演和工作版都不出；--final 要走完看片流程（lib/gates.mjs 的 assertFlow）。
// 老作品（没有这个标记）：--final 直接出。加 --delivery-mode review 时不分新老都另查闸门（D08）：look 与 animatic 必须是用户通过或带用户原话的豁免，否则退出码 4，一帧不渲。
// --final 重出：同一档位的上一版终渲机器 QA 通过却没有任何审片结论时退出码 4（lib/gates.mjs 的 assertPreviousFinalReviewed；老作品认 agent 的 review note，新片不认）。
// --profile 换了画幅或帧率时，QA 读运行目录里的 film.effective.json（tools/film/lib/effective.mjs）；--size 的工作版不跑交付 QA。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT, FilmError, usage } from '../lib/exit.mjs';
import { rel, sha256File } from '../lib/repo.mjs';
import { loadFilm, resolveRenderer } from '../lib/spec.mjs';
import { rebuildCommand } from '../lib/profiles.mjs';
import { planSession, assertFonts, openSession, closeSession, addOutput, parseGpu, usageData } from '../lib/session.mjs';
import { runSteps, checkStepName } from '../lib/pipeline.mjs';
import { deliverSteps } from '../lib/deliver.mjs';
import { nativeSteps } from '../lib/native-steps.mjs';
import { pathtraceSteps } from '../lib/pathtrace-steps.mjs';
import { pageSteps } from '../../../engine/render/build.mjs';
import { resolveGpuPolicy } from '../../../engine/render/lib/gpu.mjs';
import { gateStatus, assertFinalAllowed, assertFlow, assertPreviousFinalReviewed, flowOf, isoLocal, previousFinal as previousFinalOf, recordWaivers, GATES } from '../lib/gates.mjs';
import { writeFinalSummary } from '../lib/finals.mjs';
import { envelope } from '../lib/output.mjs';
import { pruneHint } from './prune.mjs';

const COMMON = {
  '--profile': { type: 'string', arg: '<档位>', help: '交付档位（默认 film.json 的 output.profile）' },
  '--workers': { type: 'int', min: 1, max: 32, arg: '<n>', help: '页面渲染并行路数（默认 4）' },
  '--renderer': { type: 'enum', values: ['page', 'offscreen'], arg: '<page|offscreen>', help: 'A、C 路线画面用谁渲：page 无头 Chrome（默认）；offscreen Node + Dawn，渲作品目录的 offscreen.mjs（作品要是双实现，见 docs/offscreen/README.md 7.11）' },
  '--mode': { type: 'enum', values: ['pro', 'fast'], arg: '<pro|fast>', help: '离屏母版编码档（默认 pro）：pro 为 x264 High + rgba 读回，终渲交付、跨机器确定；fast 为 NVENC 预览档（High、合规 bufsize、cq 7），无 NVENC 时退回 pro。A、C 选 fast 需配 --renderer offscreen（backend=webgpu 时默认已是离屏）' },
  '--encoder': { type: 'enum', values: ['x264', 'nvenc'], arg: '<x264|nvenc>', help: '显式覆盖视频编码器（不写则离屏跟随 --mode）。nvenc 同时让光追封装与网页版编码走 NVIDIA 硬件编码；A、C 逐帧渲染选 nvenc 需配 --renderer offscreen。显式 nvenc 缺卡时不回退' },
  '--size': { type: 'string', arg: '<宽x高>', help: '改画幅出工作版：不是交付件，不跑交付 QA（只核对规格）；不能与 --final 同用' },
  '--query': { type: 'string', arg: '<k=v>', help: '原样传给页面的查询串' },
  '--audio': { type: 'string', arg: '<none|x.wav|x.py>', help: '覆盖 film.json 的声音：none、现成混音或声音脚本' },
  '--page': { type: 'string', arg: '<目录>', help: '页面目录（默认作品目录；《北冥》样片是仓库根 .）' },
  '--out-root': { type: 'string', arg: '<目录>', help: '运行目录的上层（默认 <作品>/out）' },
  '--gpu': { type: 'enum', values: ['required', 'any', 'software-ok'], arg: '<required|any|software-ok>', help: '落到软件渲染时：required 退出码 3（默认，读 BEIMING_GPU），any / software-ok 放行并记警告' },
  '--timeout': { type: 'int', min: 10, arg: '<秒>', help: '单步超时（默认按帧数估算）' },
  '--stall': { type: 'int', min: 30, arg: '<秒>', help: '单步无输出看门狗（默认 300–600 秒）' },
  '--embed': { type: 'enum', values: ['auto', 'always', 'never'], arg: '<auto|always|never>', help: '播放页是否内嵌视频（auto：40 MB 以内内嵌）' },
};

export const buildSpec = {
  positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }],
  options: {
    '--delivery-mode': { type: 'string', arg: '<automatic|review>', help: '交付模式：automatic（默认：新片要走完看片流程才放行，老作品直接出）或 review（更严：look、animatic 都要用户认可或带原话的豁免）' },
    '--final': { type: 'bool', help: '正式出片：新片要先走完看片流程（还差什么看 beiming film status），机器 QA 必须可用且通过；要用户逐步认可的加 --delivery-mode review' },
    '--waive': { type: 'list', values: ['look', 'animatic'], arg: '<闸,闸>', help: '出片前先记豁免（要配 --reason；终渲只认带 --quote/--source 的用户豁免）' },
    '--reason': { type: 'string', arg: '<理由>', help: '豁免理由' },
    '--quote': { type: 'string', arg: '<用户原话>', help: '豁免依据的用户原话（逐字）' },
    '--source': { type: 'string', arg: '<出处>', help: '原话出处（会话、日期、消息位置）' },
    '--source-kind': { type: 'enum', values: ['session', 'chat', 'im', 'email', 'meeting', 'document', 'other'], arg: '<种类>', help: '出处种类（默认 session）' },
    '--said-at': { type: 'string', arg: '<ISO 时间>', help: '用户说这句话的时间（默认记录时刻）' },
    '--reviewer': { type: 'string', arg: '<审阅人>', help: '豁免由谁说的（默认「用户」）' },
    '--from': { type: 'string', arg: '<步骤>', help: '从这一步起强制重跑（前面的步骤复用缓存）' },
    '--to': { type: 'string', arg: '<步骤>', help: '跑到这一步为止（不更新 latest 指针）' },
    '--no-cache': { type: 'bool', help: '不复用任何步骤缓存' },
    '--no-qa': { type: 'bool', help: '不跑机器 QA（不能与 --final 同用）' },
    '--audio-first': { type: 'bool', help: 'Audio-First 自动帧长回填：按实测 WAV 时长调用 otio-spine 回填镜头帧长并产出 timeline.otio（默认关闭，保持静态时长校验）' },
    ...COMMON,
  },
};

export const animaticSpec = { positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }], options: { '--no-cache': buildSpec.options['--no-cache'], ...COMMON } };

export const BUILD_DOC = {
  summary: '整条出片链：按 film.json 的路线分派，产物与运行记录只写进 <作品>/out/<run-id>/（终渲另留一份随作品提交的摘要）',
  usage: ['beiming film build <作品目录> [选项]', 'node tools/film/cli.mjs build <作品目录> [选项]'],
  description: [
    '出片链（--from / --to 用这些步骤名）：',
    '  A / C 页面型  probe → mix → cuecheck → video → mux → web → label → poster → contact → player → qa',
    '  B 原生        prepare → preflight → native → web → label → poster → contact → player → qa',
    '  D 光追        preflight → bundle → mix → cuecheck → pathtrace → mux → web → label → poster → contact → player → qa',
    '产物：master.mp4 web.mp4 player.html contact.jpg poster.jpg run.json qa/report.json。',
    'out/latest：整条链跑完且没有失败时指向这次（--no-qa、--size 的工作版也更新，它们的 run.json 分别记 blocked、rendered）；',
    '  --to 提前停、失败、被中断都不更新。',
    '输入没变的步骤直接复用缓存（out/cache/）；film.json 的 aigc.contains = true 时 master.mp4 与 web.mp4 写入隐式 AIGC 标识（D11）。',
    '机器 QA 门（node tools/qa/cli.mjs report）硬门不通过时退出码 4，结论写进 run.json 的 technicalAcceptance。',
    '--profile 换成画幅或帧率与 film.json 不同的档位时，镜头表按帧率换算，交给 QA 的作品描述是运行目录里换算好的',
    '  film.effective.json（film.json 不改；run.json 的 filmEffective 记来源与改动）。',
    '--size 改画幅的是工作版、不是交付件：不跑交付 QA，只核对帧数、画幅、帧率与音轨（不符退出码 4），符合时退出码 0。',
    '新片（beiming new 新建的，film.json 里有 "flow": 1）：brief.md 和每镜的 purpose 没写好，工作版也不出；--final 要走完看片流程才放行，',
    '  没走完时退出码 4、一帧不渲，并说缺什么、下一步做什么（docs/creative-review/README.md「新片的看片流程」）。老作品的 --final 直接出。',
    '--delivery-mode review 更严：look、animatic 没有用户认可或带用户原话的豁免时，也是退出码 4、一帧不渲。',
    '终渲档位要在 film.json 的 deliveries 里。用法与契约检查全部在写审片记录（--waive）和开运行目录之前做完。',
    '终渲摘要：--final 出了成片（机器 QA 没过的也算）就写 <作品>/review/runs/<run-id>.json——成片指纹、机器 QA 结论与没过的项、用时、出片设备；',
    '  随作品提交（成片与 out/ 不提交）。同一档位重出终渲前，上一版若机器 QA 通过，要先有看过它的 final 审片记录，否则退出码 4：',
    '  新片认看片的答卷（review watch → answer）和用户的认可 / 打回（review approve|reject final …）；',
    '  老作品另认 agent 的 beiming film review note final <作品> --run <run-id> --note "…"。',
  ],
  examples: [
    'beiming film build films/my-film                         工作版，也能当小样拿去看片',
    'beiming film build films/my-film --final                 正式出片',
    'beiming film build films/my-film --from mux              只重跑封装及之后（前面复用缓存）',
    'beiming film build films/my-film --profile vertical-1080x1920-30',
    'beiming film build films/my-film --waive look,animatic --reason "<理由>" --quote "<用户原话>" --source "<出处>" --final',
  ],
};

export const ANIMATIC_DOC = {
  summary: '动态预演：时长与切点同正片，画质从简；新片拿它当小样，找人看过才能正式出片',
  usage: ['beiming film animatic <作品目录> [选项]'],
  description: [
    '时长、切点全部取自正片时间轴；临时声用作品混音，没有声音就按 film.json 的事件与切点生成提示音。',
    'A / C 半分辨率，页面加 previs=1（作品自己决定关掉哪些后期）；D 半分辨率、低采样；B 的画幅和压法都和正片一样。',
    '产物：<作品>/out/<run-id>/animatic.mp4 contact.jpg player.html run.json；更新 out/latest-animatic。',
    '新片出完，另找一个没参与制作的 agent 看：beiming film review watch <作品目录>。',
    '用户自己看过的，按原话记：beiming film review approve animatic <作品目录> --quote "…" --source "…" --reviewer "…"',
  ],
  examples: ['beiming film animatic films/my-film'],
};

export const mixSpec = { positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }], options: { '--no-cache': buildSpec.options['--no-cache'], ...COMMON } };
export const assembleSpec = { positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }], options: { '--no-qa': buildSpec.options['--no-qa'], ...COMMON } };

export const MIX_DOC = {
  summary: '只做声音：A / C / D 跑到声画拍点核对，B 跑原生素材准备（含声音）',
  usage: ['beiming film mix <作品目录> [选项]'],
  description: [
    'A / C：probe → mix → cuecheck（页面事件表 → 声音脚本 → 声画拍点核对）；D：preflight → bundle → mix → cuecheck（要先装好光追渲染程序）；',
    'B：原生素材准备（含声音）。film.json 没写 cuecheck 时跳过拍点核对。',
    '改了声音脚本或事件时用它，比整片重出快；输入没变就复用缓存。等价 build --to cuecheck（B：--to prepare）。',
    '产物：A / C / D 在 <作品>/out/<run-id>/audio/（mix.wav、stems/、cuecheck.txt）；B 在作品的 media/。',
  ],
  examples: ['beiming film mix films/my-film'],
};

export const ASSEMBLE_DOC = {
  summary: '画面与声音复用缓存，只重做封装及之后',
  usage: ['beiming film assemble <作品目录> [选项]'],
  description: [
    'A / C / D 从 mux 起（封装 → 网页版 → 标识 → 海报 → 联系表 → 播放页 → QA），B 从 web 起（原生的画面与封装在同一步）。',
    '等价 build --from mux（B：--from web）；前面的步骤缺缓存时退出码 2 并说明是哪一步。',
    '产物：<作品>/out/<run-id>/（master.mp4、网页版、海报、联系表、播放页、QA 报告）。',
  ],
  examples: ['beiming film assemble films/my-film'],
};

// mix / assemble：按路线换成 build 的 --to / --from
export async function mixCommand(opts, positionals) {
  const film = loadFilm(positionals[0], { page: opts.page ? path.resolve(opts.page) : null });
  return buildCommand({ ...opts, to: film.route === 'b' ? 'prepare' : 'cuecheck' }, positionals, 'build', 'mix');
}
export async function assembleCommand(opts, positionals) {
  const film = loadFilm(positionals[0], { page: opts.page ? path.resolve(opts.page) : null });
  return buildCommand({ ...opts, from: film.route === 'b' ? 'web' : 'mux' }, positionals, 'build', 'assemble');
}


function stepsFor(ctx) {
  const route = ctx.film.route === 'b'
    ? nativeSteps({ kind: ctx.kind })
    : ctx.film.route === 'd'
      ? pathtraceSteps({ kind: ctx.kind })
      : pageSteps({ kind: ctx.kind });
  return [...route, ...deliverSteps({ kind: ctx.kind })];
}

export async function runBuild(kind, opts, positionals, command = kind) {
  if (opts.deliveryMode && !['automatic', 'review'].includes(opts.deliveryMode)) throw usage('--delivery-mode 只能是 automatic 或 review');
  if (opts.final && kind !== 'build') throw usage('--final 只用于 build');
  if (opts.final && opts.noQa) throw usage('--final 不能跳过 QA（--no-qa）');
  if (opts.noCache && opts.from) throw usage('--no-cache 与 --from 不能同时用：--from 要复用前面步骤的缓存');
  if (opts.waive && !opts.reason) throw usage('--waive 要配 --reason <理由>', '豁免必须写理由；用户的原话用 --quote，出处用 --source');
  if ((opts.quote && !opts.source) || (!opts.quote && opts.source)) throw usage('--quote 与 --source 要一起给：原话和它的出处缺一不可');
  if ((opts.quote || opts.reason || opts.sourceKind || opts.saidAt || opts.reviewer) && !opts.waive) throw usage('--reason / --quote / --source / --source-kind / --said-at / --reviewer 只在 --waive 时使用', '审阅认可用：beiming film review approve <闸> <作品目录> …');
  // 终渲只认带用户原话的豁免：没有原话的 --waive 只能记成内部说明，放行不了 --final，记下来也只是一条用不上的记录
  if (opts.final && opts.deliveryMode === 'review' && opts.waive && !opts.quote) throw usage('--final 只认带用户原话的豁免：--waive 要配 --quote <用户原话> --source <出处>', '没有用户原话时先出工作版（去掉 --final）；用户认可后用 beiming film review approve <闸> <作品目录> 记录');

  // 先把用法与契约全部查完（作品描述、页面目录、档位、--size / --final、步骤名），再写审片记录、判闸门、开运行目录：
  // 任何一项不过都在这里退出（2 / 4），review/ 里不会多出记录，也不建运行目录
  const o = { workers: 4, ...opts, gpu: resolveGpuPolicy(opts.gpu) };
  const plan = planSession({ kind, filmArg: positionals[0], opts: o });
  const renderer = resolveRenderer(plan.film, o.renderer);
  if (o.renderer === undefined && renderer === 'offscreen') o.renderer = 'offscreen';
  const steps = stepsFor({ film: plan.film, kind });
  checkStepName(steps, opts.from, '--from');
  checkStepName(steps, opts.to, '--to');
  const ids = steps.map(s => s.id);
  if (opts.from && opts.to && ids.indexOf(opts.to) < ids.indexOf(opts.from)) throw new FilmError(EXIT.USAGE, 'step-order', `--to ${opts.to} 在 --from ${opts.from} 之前`, `步骤顺序：${ids.join(' → ')}`);
  if (o.mode === 'fast' && !o.encoder && plan.film.route === 'd') o.encoder = 'nvenc';
  if ((o.encoder === 'nvenc' || o.mode === 'fast') && renderer === 'page' && ids.includes('video') && (!opts.from || ids.indexOf(opts.from) <= ids.indexOf('video'))) {
    throw usage(`${o.mode === 'fast' && o.encoder !== 'nvenc' ? '--mode fast' : '--encoder nvenc'} 在渲染画面时要配 --renderer offscreen（页面渲染器 video.mjs 只用 x264）`, '加 --renderer offscreen，或只重编网页版用 assemble --encoder nvenc');
  }
  if (renderer === 'offscreen' && ids.includes('video') && (!opts.to || ids.indexOf(opts.to) >= ids.indexOf('video'))) {
    const entry = path.join(plan.film.dir, 'offscreen.mjs');
    if (!fs.existsSync(entry)) throw new FilmError(EXIT.USAGE, 'usage.no-offscreen-entry', `离屏渲染需要作品目录里有 offscreen.mjs：${rel(entry)} 不存在`, '作品要写成双实现（见 docs/offscreen/README.md 7.11）；只用页面渲染可加 --renderer page');
  }

  // 闸门在开运行目录之前判：拒绝终渲时不留任何产物
  // 重出终渲先看同一档位的上一版有没有结论：在写豁免记录之前判，被拒时 review/ 里也不多出记录
  // 新片：命令里带着用户原话的豁免一起算，放行了才写进记录；只做声音（--to 停在画面之前）不拦
  const soundOnly = opts.to && ids.indexOf(opts.to) < ids.findIndex(id => ['video', 'native', 'pathtrace'].includes(id));
  const pending = opts.waive && opts.quote ? opts.waive.map(gate => ({ gate, decision: 'waive', quote: opts.quote, source: { ref: opts.source }, at: isoLocal() })) : [];
  const flow = soundOnly ? null : assertFlow(plan.film, opts.final ? 'final' : 'draft', { outRoot: plan.outRoot, profile: plan.profile.id, pending });
  const previousFinal = !opts.final ? null : !flow ? await assertPreviousFinalReviewed(plan.film, plan.profile.id)
    : flow.previous && { runId: flow.previous.runId, qa: flow.previous.qa, reviews: flow.previous.reviews };
  assertFonts(plan.film);
  let gateBasis = null, waived = null;
  if (opts.waive) {
    const r = await recordWaivers(plan.film, opts.waive, { reason: opts.reason, quote: opts.quote, source: opts.source, sourceKind: opts.sourceKind, saidAt: opts.saidAt, reviewer: opts.reviewer });
    process.stderr.write(`已记${r.kind === 'user' ? '用户豁免' : '内部豁免说明（没有用户原话，不放行 --final）'} ${opts.waive.join('、')} → ${r.files.join('、')}\n`);
    waived = r;
  }
  if (opts.final) {
    const status = await gateStatus(plan.film, opts);
    gateBasis = { checked: Boolean(flow) || opts.deliveryMode === 'review', mode: opts.deliveryMode || 'automatic', by: status.by, basis: assertFinalAllowed(plan.film, status, { ...opts, flow }), ...(previousFinal ? { previousFinal } : {}) };
  }

  const ctx = await openSession({ command, kind, filmArg: positionals[0], opts: o, plan });
  ctx.gateBasis = gateBasis;
  if (waived) {
    ctx.waived = { gates: opts.waive, kind: waived.kind, records: waived.files };
    if (waived.kind === 'internal') ctx.warn('waiver-internal', `--waive ${opts.waive.join(',')} 没有 --quote / --source：只记了内部豁免说明，不放行终渲（--final）`);
  }
  if (opts.final && o.mode === 'fast') {
    ctx.warn('encode-mode-fast-final', '--mode fast 是 NVENC 预览档，终渲交付请用默认 --mode pro（Fast 母版 High@5.1，web-1080p24 的 delivery.codec 会软告警；web.mp4 仍重编为 High@4.1）');
  }
  let error = null, complete = false, output = null, frameHashes = null, audioHash = null;
  try {
    ({ complete } = await runSteps(ctx, steps, { from: opts.from || null, to: opts.to || null, noCache: !!opts.noCache }));
    // 汇总产物
    const main = kind === 'animatic' ? ctx.art.animatic : ctx.art.master;
    const kinds = { master: 'master', animatic: 'animatic', web: 'web', player: 'player', contact: 'contact', poster: 'poster', qaReport: 'qa-report', qaMarkdown: 'qa-markdown', qaContact: 'qa-contact-sheet', mix: 'audio', events: 'events', timeline: 'timeline', technical: 'technical', manifest: 'native-manifest', cuecheckLog: 'cuecheck' };
    for (const [k, kd] of Object.entries(kinds)) addOutput(ctx, ctx.art[k], kd);
    if (ctx.film.route === 'b' && !ctx.nativeDevice && ctx.meta.native?.device) ctx.nativeDevice = ctx.meta.native.device;
    if (ctx.film.route === 'd' && !ctx.nativeDevice && ctx.meta.pathtrace?.device) ctx.nativeDevice = ctx.meta.pathtrace.device;
    if (!ctx.nativeDevice && !ctx.gpu && ctx.meta.video?.gpu) ctx.gpu = ctx.meta.video.gpu;
    if (main && complete) {
      ({ output, frameHashes, audioHash } = await checkOutput(ctx, main));
      if (kind === 'animatic' || ctx.sizeWork) {
        // 预演、改画幅（--size）的工作版不是交付件：不跑交付 QA，编排器核对规格（帧数、画幅、帧率、音轨），证据是 checks/output.json；
        // 规格不符时 checkOutput 已按退出码 4 失败
        ctx.nonDeliverable = true;
        const what = kind === 'animatic' ? '预演' : `改画幅的工作版（--size ${ctx.width}x${ctx.height}）`;
        ctx.specCheck = { status: 'passed', evidence: [rel(path.join(ctx.run.dir, 'checks', 'output.json'))], by: `tools/film ${kind === 'animatic' ? '预演' : '工作版'}规格核对（帧数、画幅、帧率、音轨；不是交付 QA）`, summary: `${what} ${output.frames} 帧 ${output.width}×${output.height}` };
      } else if (ctx.qa?.status === 'failed') {
        error = new FilmError(EXIT.CONTRACT, 'qa-failed', ctx.qa.message, `${ctx.qa.fix ? `${ctx.qa.fix}。` : ''}逐项见 ${rel(ctx.qa.reportPath || path.join(ctx.run.dir, 'qa'))}；改完重跑 ${rebuildCommand(ctx.film, ctx)}（输入没变的步骤会复用）`);
      }
    }
  } catch (e) { error = e; }
  const body = await closeSession(ctx, { error, complete, output, frameHashes, extra: { audioHash } });
  // 终渲出了成片（机器 QA 没过的也算）：摘要写进 <作品>/review/runs/，随作品提交
  ctx.finalSummary = writeFinalSummary(ctx.film.dir, body)?.path || null;
  if (error) {
    error.runJson = rel(path.join(ctx.run.dir, 'run.json')); error.outputs = withRunJson(ctx); error.warnings = ctx.warnings;
    // 没过机器 QA 的终渲也留了摘要：说出来，免得它没跟着作品提交
    if (ctx.finalSummary) error.hint = `${error.hint ? `${error.hint}；` : ''}这次终渲的摘要已写到 ${rel(ctx.finalSummary)}（随作品提交）`;
    const u = usageData(ctx);
    if (u) error.data = { ...(error.data || {}), ...u };
    throw error;
  }
  return { ctx, body };
}

// 信封的 outputs：本次的产物（成片、网页版、播放页、联系表、QA 报告……）再加 run.json 本身与终渲摘要，路径相对仓库根、带 sha256；
// 远程出片（tools/remote）按它取回并核对哈希——摘要因此跟着回到发起出片的那份检出的作品目录里
export function withRunJson(ctx) {
  const f = path.join(ctx.run.dir, 'run.json');
  const list = ctx.outputs.filter(o => o.kind !== 'run-json');
  if (fs.existsSync(f)) list.push({ path: rel(f), sha256: sha256File(f), kind: 'run-json' });
  if (ctx.finalSummary) list.push({ path: rel(ctx.finalSummary), sha256: sha256File(ctx.finalSummary), kind: 'final-summary' });
  return list;
}

// 主产物与作品描述逐项核对（完整解码计帧），结果写进 checks/output.json。机器 QA 门跑过并给了结论时，帧数、画幅、帧率、音轨
// 以 QA 为准（它查得更全，避免两处各判一遍）：这里只记录、不另判失败；没跑 QA（预演、--no-qa、QA 未提供）时不符即退出码 4。
async function checkOutput(ctx, main) {
  const info = await ctx.media.probe(ctx.exec, main);
  const sha256 = ctx.outputs.find(o => o.path === rel(main))?.sha256 || null;
  const output = { path: rel(main), file: path.basename(main), sha256, width: info.width, height: info.height, fps: info.fps, frames: info.frames, duration: info.duration, pixFmt: info.pixFmt, color: info.color, audio: info.audio, codec: info.codec, profileName: info.profile, level: info.level };
  ctx.outputInfo = output;
  const problems = [];
  if (info.frames !== ctx.frames) problems.push(`帧数 ${info.frames}（应为 ${ctx.frames}）`);
  if (info.width !== ctx.width || info.height !== ctx.height) problems.push(`画幅 ${info.width}×${info.height}（应为 ${ctx.width}×${ctx.height}）`);
  if (Math.abs(info.fps - ctx.fps) > 1e-6) problems.push(`帧率 ${info.fpsRaw}（应为 ${ctx.fps}）`);
  if (!info.audio) problems.push('没有音轨');
  const dir = path.join(ctx.run.dir, 'checks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'output.json'), JSON.stringify({ schemaVersion: 1, by: 'tools/film（ffprobe -count_frames 完整解码）', checkedAt: new Date().toISOString(), expected: { frames: ctx.frames, width: ctx.width, height: ctx.height, fps: ctx.fps, audio: true }, measured: output, problems, ok: !problems.length }, null, 2) + '\n');
  const qaDecided = ctx.qa && ['passed', 'failed'].includes(ctx.qa.status);
  if (problems.length && qaDecided) ctx.warn('output-contract', `${path.basename(main)} 与作品描述不符：${problems.join('、')}（以机器 QA 的结论为准）`);
  else if (problems.length) ctx.fail(4, 'output-contract', `${path.basename(main)} 与作品描述不符：${problems.join('、')}`, `核对记录见 ${rel(path.join(dir, 'output.json'))}；看 logs/ 下对应步骤的输出`);
  const frameHashes = await ctx.media.framemd5(ctx.exec, main);
  if (frameHashes.length !== ctx.frames) ctx.fail(4, 'output-decode', `${path.basename(main)} 逐帧解码只得到 ${frameHashes.length} 帧（应为 ${ctx.frames}）`, '成片可能损坏；看 logs/ 后重跑');
  return { output, frameHashes, audioHash: info.audio ? `decoded-md5:${await ctx.media.audioMd5(ctx.exec, main)}` : null };
}

export function summarize(ctx, body) {
  const lines = [];
  const tech = body.technicalAcceptance;
  const kindLabel = { mix: '声音', assemble: '重新封装' }[ctx.command] || { build: ctx.final ? '终渲' : ctx.sizeWork ? '改画幅的工作版（不是交付件）' : '工作版出片', animatic: '动态预演' }[ctx.kind] || ctx.kind;
  lines.push(`${kindLabel}完成：${ctx.film.relDir} → ${rel(ctx.run.dir)}/${body.outcome === 'partial' ? `（按要求只跑到 ${ctx.steps.at(-1)?.id}）` : ''}`);
  for (const o of ctx.outputs.filter(o => ['master', 'animatic', 'web', 'player', 'contact', 'poster', 'qa-report', ...(body.outcome === 'partial' ? ['audio', 'cuecheck', 'events'] : [])].includes(o.kind))) lines.push(`  ${o.kind.padEnd(10)} ${o.path}`);
  lines.push(`  run.json   ${rel(path.join(ctx.run.dir, 'run.json'))}`);
  if (ctx.finalSummary) lines.push(`  终渲摘要   ${rel(ctx.finalSummary)}（随作品提交；成片不提交）`);
  if (body.output) lines.push(`  规格       ${body.output.width}×${body.output.height} · ${body.output.fps} fps · ${body.output.frames} 帧 · ${body.output.color.range}/${body.output.color.space}${body.output.audio ? ` · ${body.output.audio.codec} ${body.output.audio.rate} Hz ×${body.output.audio.channels}` : ''}`);
  const dev = body.actualDevice ? `${body.actualDevice}（${body.actualGraphicsBackend || '?'}）` : null;
  if (dev || body.outcome !== 'partial') lines.push(`  设备       ${dev || '未记录'}${body.softwareFallback ? ' ⚠ 软件渲染' : ''}`);
  const cached = ctx.steps.filter(s => s.status === 'cached').map(s => s.id);
  if (cached.length) lines.push(`  复用缓存   ${cached.join('、')}`);
  // 好几行的提醒前面已经整段打印过，这里只留头一句
  const brief = ({ message }) => { const [head, ...rest] = message.split('\n'); return rest.length ? `${head.replace(/：$/, '')}（逐条在上面）` : head; };
  const warned = `警告 ${ctx.warnings.length} 条（--json 看全部）：${ctx.warnings.slice(0, 3).map(brief).join('；')}${ctx.warnings.length > 3 ? ' …' : ''}`;
  if (body.outcome === 'partial') {
    lines.push(`状态：只跑了一段（${ctx.steps.filter(s => s.status !== 'skipped').map(s => s.id).join(' → ')}），不是成片；整片出片：${rebuildCommand(ctx.film, ctx)}`);
    if (ctx.warnings.length) lines.push(warned);
    return lines.join('\n');
  }
  const techText = tech.status === 'passed' ? (ctx.kind === 'animatic' ? '预演规格核对通过 ✓' : '机器 QA 通过 ✓') : tech.status === 'failed' ? '不通过 ✗' : ctx.sizeWork ? '未运行（不是交付件；规格核对通过 ✓）' : `未运行（${tech.summary || '没有机器 QA'}）`;
  lines.push(`状态：已输出 ✓ · 技术检查 ${techText} · 人工认可 未审${body.status === 'blocked' ? '（run.json 记为 blocked：技术验收没做，不能交付）' : ''}`);
  if (body.filmEffective) lines.push(`  生效描述   ${body.filmEffective.path}（${body.filmEffective.changes.join('；')}）`);
  if (ctx.flow) {
    if (ctx.sizeWork) lines.push('  这是改了画幅的工作版：不能交付，也不算小样');
    if (ctx.flow.next) lines.push(`下一步：${ctx.flow.next}`);
  } else if (ctx.kind === 'animatic') lines.push(`下一步：把 animatic.mp4 与 contact.jpg 给用户看；用户认可后 beiming film review approve animatic ${ctx.film.relDir} --quote "<原话>" --source "<出处>" --reviewer "<审阅人>"`);
  else if (ctx.sizeWork) lines.push(`下一步：这是改画幅的工作版，不能交付。要交付按档位出：beiming film build ${ctx.film.relDir} --final --profile <档位>`);
  else if (!ctx.final && ctx.unreviewedFinal) lines.push(`下一步：这是工作版。上一版终渲 ${ctx.unreviewedFinal} 还没有结论，重出终渲前先记：beiming film review note final ${ctx.film.relDir} --run ${ctx.unreviewedFinal} --note "<结论>"（用户看过的按原话记 beiming film review approve|reject final ${ctx.film.relDir} --run ${ctx.unreviewedFinal} …）`);
  else if (!ctx.final) lines.push(`下一步：这是工作版。终渲：${rebuildCommand(ctx.film, { final: true, profile: ctx.profile })}（默认直接终渲并跑机器质检；要逐步请人审片，加 --delivery-mode review）`);   // 只对老作品说；新片的下一步在上面
  else lines.push(`下一步：成片给用户看；用户认可后 beiming film review approve final ${ctx.film.relDir} --quote "<原话>" --source "<出处>" --reviewer "<审阅人>"，之后才能称「已交付」。要重出这一版，先记下它的结论（用户打回用 review reject，agent 自己的判断用 review note final ${ctx.film.relDir} --run ${ctx.run.id}）`);
  if (ctx.warnings.length) lines.push(warned);
  return lines.join('\n');
}

// 只在 film build、给人看的输出、out/ 就是 <作品>/out 时提示：提示里给的 prune 命令清的正是它（--out-root、镜像作品的 out/ 在别处）。
// mix / assemble / animatic 也走 buildCommand，靠 command 区分。--json 没有给人看的输出，不用统计
export function pruneNotice(opts, command, ctx, deps = {}) {
  if (command !== 'build' || opts.json || path.resolve(ctx.outRoot) !== path.join(ctx.film.dir, 'out')) return null;
  return pruneHint(ctx.outRoot, ctx.film.relDir, deps);
}

export async function buildCommand(opts, positionals, kind = 'build', command = kind) {
  const { ctx, body } = await runBuild(kind, opts, positionals, command);
  ctx.flow = flowOf(ctx.film, { outRoot: ctx.outRoot });
  // 工作版的「下一步」：同一档位的上一版终渲还没有结论时先记结论，不叫人接着终渲（照做会被拒）；措辞与 film status 一致
  if (kind === 'build' && !ctx.final && !ctx.sizeWork) {
    const prev = await previousFinalOf(ctx.film, ctx.profile.id);
    ctx.unreviewedFinal = prev?.blocked ? prev.runId : null;
  }
  return {
    env: envelope({ command: `film ${command}`, exitCode: 0, outputs: withRunJson(ctx), runJson: rel(path.join(ctx.run.dir, 'run.json')), warnings: ctx.warnings, data: { runId: ctx.run.id, runDir: rel(ctx.run.dir), ...(ctx.flow ? { next: ctx.flow.next } : {}), status: body.status, deliverable: body.deliverable, technicalAcceptance: body.technicalAcceptance.status, filmEffective: body.filmEffective?.path || null, steps: ctx.steps.map(s => ({ id: s.id, status: s.status, seconds: s.seconds })), ...(usageData(ctx) || {}) } }),
    human: [summarize(ctx, body), pruneNotice(opts, command, ctx)].filter(Boolean).join('\n'),
  };
}

export { GATES, parseGpu, fs };
