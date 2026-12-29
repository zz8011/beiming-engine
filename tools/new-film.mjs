#!/usr/bin/env node
// 北冥仓库 · 新建作品：把路线模版复制成 films/<名字>/，替换 {{NAME}} / {{TITLE}}，生成 film.json v2，校验通过后才落盘，打印下一步命令。
//   node tools/new-film.mjs <路线> <名字> [--title 片名] [--profile 档位] [--backend 后端] [--dry-run] [--check-timeout 秒] [--json]
//   beiming new <路线> <名字> [选项]
// 路线、模版位置、下一步命令都从路线注册表 routes/routes.json 读（tools/lib/routes.mjs）；命令约定见 docs/CLI.md。
//
// 做什么（全部先在内存里算好、自检通过，再写进 films/.new-* 暂存目录，校验通过后整体改名；中途失败或被中断不留半个目录）：
//   1. 复制模版的全部文件；模版的 gitignore.txt 写成作品的 .gitignore（npm 打包会剔掉 .gitignore，所以模版里换个名字）；
//      跳过 out/、node_modules/、__pycache__/、.DS_Store 与 gitignore.txt 里列出的生成物目录；不跟符号链接。
//   2. 文本文件里的 {{NAME}} 换成名字、{{TITLE}} 换成片名；替换后还残留 {{大写标识符}} 就退出 4、什么都不写。
//      占位符只认「两层花括号 + 大写标识符」，JSX 的 style={{ color: P.ink }} 不受影响。
//   3. 按 v2 模版生成 film.json（附录 C6）：id = 名字；
//      output 按交付档位（--profile > 模版声明 > 注册表默认 web-1080p24，D07）；没有镜头表时整片一个镜头 S1；
//      gates 三道闸（D08）；backend、audio、style、aigc、credits 取模版声明，缺省值由注册表的 templateDefaults 补齐；
//      写上 flow = 1（走看片流程），配一份空白需求文件 brief.md，每个镜头的 purpose 放一句占位话；这两样写好之前不出整片；
//      模版里有 dur / fps / size（v1 写法）时保留为兼容镜像，数值按 output 重写。
//      档位帧率与模版不同时，镜头、事件、停顿、海报帧按帧率比例换算（按节拍写的事件无法换算，拒绝并说明）。
//   4. 模版带字体文件而同目录没有许可文本时：字体与仓库 fonts/ 里的同一份 → 附上 fonts/LICENSE.md；否则退出 4。
//   5. 有作品描述校验器 engine/production/film.js 时，在暂存目录上跑 `film.js check --json`：不过退出 4、不留目录；
//      校验器自身出错退出 1、超时（--check-timeout，默认 60 秒）退出 124（不放过没校验的作品）；--dry-run 不写任何文件，也就不调用校验器。
//   6. 下一步那一句和 film status 说的是同一句（engine/production/brief.js）；出画面前要先跑的准备命令取模版 film.json 的 next，
//      没有就取注册表这条路线的 next（生成的 film.json 里不保留 next）；做片目录里去掉仓库规范检查那一步。
//   7. 模版用到、本机还没有的共享底板与参考图先取回来（安装包不带图，tools/plates/fetch.mjs）；取不到退出 3，什么都不写。
// 不改模版、不渲染、不覆盖已有目录；--dry-run 不写仓库里的任何文件。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, isMain, runCli, sha256, suggest } from '../core/foundation/cli.mjs';
import { RESTORE, expandSteps, filmVars, formatStep, loadRegistry, readRegistry, validateRegistry } from './lib/routes.mjs';
import { DEFAULT_PROFILE, loadProfiles } from '../engine/production/profiles.mjs';
import { BRIEF_FILE, PURPOSE_PLACEHOLDER, briefTemplate, writeNext, writtenProblems } from '../engine/production/brief.js';
import { filmJsonProblems, findPlaceholders, formatFilmJson, nameProblem, titleProblem } from './lib/filmspec.mjs';
import { parseFilmDocument } from '../core/foundation/film-json.mjs';
import { applyWebgpuScaffold } from './lib/webgpu-scaffold.mjs';
import { isPackaged } from './env/lib/pkg.mjs';
import { fetchImages, imagesUsedBy, missingImages } from './plates/fetch.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_NAMES = new Set(['out', 'node_modules', '.git', '__pycache__', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
const SKIP_EXT = new Set(['.pyc']);
const TEMPLATE_GITIGNORE = 'gitignore.txt';
const FONT_EXT = new Set(['.woff', '.woff2', '.ttf', '.otf']);
const LICENSE_RE = /^(licen[cs]e|ofl|copying)/i;
const VALIDATOR = 'engine/production/film.js';
const VALIDATOR_TIMEOUT_S = 60;
/** 不是使用者的问题，新建时不提：暂存目录名带来的「id 与目录名不同」，模版自带的兼容字段。 */
const STAGING_NOISE = new Set(['id-dir-mismatch', 'legacy-mirror']);
const toPosix = p => p.split(path.sep).join('/');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => structuredClone(v);

/** 读模版目录：[{ rel, abs, mode, buf }]，rel 用正斜杠。 */
function readTemplate(tplAbs, warn) {
  const skip = new Set(SKIP_NAMES);
  const gi = path.join(tplAbs, TEMPLATE_GITIGNORE);
  if (fs.existsSync(gi)) {
    for (const line of fs.readFileSync(gi, 'utf8').split(/\r?\n/)) {
      const m = /^\/?([A-Za-z0-9_.-]+)\/?$/.exec(line.trim());
      if (m && !line.trim().startsWith('#')) skip.add(m[1]);
    }
  }
  const out = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, e.name);
      const rel = toPosix(path.relative(tplAbs, abs));
      if (skip.has(e.name) || SKIP_EXT.has(path.extname(e.name).toLowerCase())) continue;
      if (e.isSymbolicLink()) { warn('template.symlink', `模版里的符号链接 ${rel} 没有复制`, '模版里放实体文件'); continue; }
      if (e.isDirectory()) { walk(abs); continue; }
      if (!e.isFile()) continue;
      out.push({ rel: rel === TEMPLATE_GITIGNORE ? '.gitignore' : rel, abs, mode: fs.statSync(abs).mode & 0o777, buf: fs.readFileSync(abs) });
    }
  };
  walk(tplAbs);
  return out;
}

function decodeText(buf) {
  if (buf.includes(0)) return null;
  try { return utf8.decode(buf); } catch { return null; }
}

/** 模版的时间与画幅取自 output。 */
function templateTiming(tpl, where) {
  const { fps, frameCount, width, height, profile } = tpl.output ?? {};
  if (!(Number.isInteger(fps) && fps > 0 && Number.isInteger(frameCount) && frameCount > 0)) {
    throw new CliError('contract.template', `${where} 读不出片长与帧率`, '写 output.frameCount 与 output.fps');
  }
  return { fps, frameCount, seconds: frameCount / fps, size: [width, height], declaredProfile: profile ?? tpl.deliveries?.[0] };
}

/** 交付档位：--profile > 模版 v2 声明 > 注册表默认 > profiles.json 的 default。 */
function pickProfile({ opt, declared, registry, profiles }) {
  const id = opt ?? declared ?? registry.defaultProfile ?? profiles.defaultId ?? DEFAULT_PROFILE;
  const p = profiles.profiles.get(id);
  if (p) return { profile: p, from: opt ? '--profile' : declared ? '模版' : '注册表默认' };
  const ids = [...profiles.profiles.keys()];
  const s = suggest(id, ids);
  const msg = `交付档位「${id}」不存在；可用：${ids.join('、')}`;
  if (opt) throw new CliError('usage.bad-profile', msg, s ? `是不是想写 --profile ${s}？` : '档位定义见 engine/production/profiles.json（D07）');
  throw new CliError('contract.template', `模版声明的${msg}`, '改模版 film.json 的 output.profile，或用 --profile 指定');
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const QA_RANGE_PAIRS = [['from', 'to'], ['in', 'out'], ['start', 'end'], ['inFrame', 'outFrame']];

function rescaleQaRange(r, f, shots, frameCount) {
  if (!isObj(r)) return r;
  const shot = typeof r.shot === 'string' && Array.isArray(shots)
    ? shots.find(s => isObj(s) && s.id === r.shot && Number.isInteger(s.in) && Number.isInteger(s.out))
    : null;
  const lo = shot ? shot.in : 0;
  const hi = shot ? shot.out : frameCount;
  const o = { ...r };
  let paired = false;
  for (const [k1, k2] of QA_RANGE_PAIRS) {
    if (Number.isInteger(o[k1]) && Number.isInteger(o[k2])) {
      const a = clamp(f(o[k1]), lo, hi - 1);
      const b = clamp(Math.max(f(o[k2]), a + 1), a + 1, hi);
      o[k1] = a;
      o[k2] = b;
      paired = true;
    }
  }
  if (!paired) {
    for (const [k1, k2] of QA_RANGE_PAIRS) {
      if (Number.isInteger(o[k1])) o[k1] = clamp(f(o[k1]), lo, hi);
      if (Number.isInteger(o[k2])) o[k2] = clamp(f(o[k2]), lo, hi);
    }
  }
  return o;
}

/**
 * 帧率变了：镜头、事件、停顿、qa 帧段与海报帧按比例换算到新帧率（四舍五入后首尾相接，最后一镜止于 frameCount）。
 * 按节拍（beat）写的事件要靠节拍表重算，这里不猜，直接拒绝。返回换算说明（给警告用）。
 */
function rescaleFrames(film, ratio, frameCount, where) {
  const f = x => Math.round(x * ratio);
  const notes = [];
  if (Array.isArray(film.events) && film.events.some(e => isObj(e) && e.beat !== undefined)) {
    throw new CliError('contract.template', `${where} 的事件按节拍（beat）写，换帧率后帧号要按节拍表重算，new-film 不自动换算`, '用与模版同帧率的档位新建；或建好后用 node engine/production/film.js retime 重排');
  }
  if (Array.isArray(film.shots)) {
    film.shots = film.shots.map(s => (isObj(s) ? { ...s, in: f(s.in), out: f(s.out) } : s));
    film.shots.forEach((s, i) => {
      s.in = i ? film.shots[i - 1].out : 0;
      if (i === film.shots.length - 1) s.out = frameCount;
      if (s.actorClockOrigin && isObj(s.actorClockOrigin)) for (const k of Object.keys(s.actorClockOrigin)) s.actorClockOrigin[k] = Math.min(f(s.actorClockOrigin[k]), s.in);
    });
    const empty = film.shots.find(s => !(s.out > s.in));
    if (empty) throw new CliError('contract.template', `换帧率后镜头 ${empty.id} 变成了空镜头`, '这个镜头太短：用与模版同帧率的档位新建');
    notes.push(`镜头表按 ×${ratio.toFixed(4)} 换算`);
  }
  if (Array.isArray(film.events)) {
    film.events = film.events.map(e => {
      if (!isObj(e) || !Number.isInteger(e.frame)) return e;
      const shot = film.shots?.find(s => s.id === e.shot);
      const lo = shot ? shot.in : 0, hi = shot ? shot.out - 1 : frameCount - 1;
      const frame = Math.min(Math.max(f(e.frame), lo), hi);
      const out = { ...e, frame };
      if (Number.isInteger(e.end)) out.end = Math.min(Math.max(f(e.end), frame + 1), frameCount);
      return out;
    });
    if (film.events.length) notes.push(`${film.events.length} 个事件的帧号按比例换算（落在所属镜头内）`);
  }
  if (Array.isArray(film.holds)) film.holds = film.holds.map(h => (isObj(h) ? { ...h, in: Math.min(f(h.in), frameCount - 1), out: Math.min(Math.max(f(h.out), f(h.in) + 1), frameCount) } : h));
  if (isObj(film.qa)) {
    let qaScaled = false;
    for (const key of ['intentional', 'holds', 'blackouts', 'flashes']) {
      if (Array.isArray(film.qa[key])) {
        film.qa[key] = film.qa[key].map(r => rescaleQaRange(r, f, film.shots, frameCount));
        if (film.qa[key].length) qaScaled = true;
      }
    }
    if (Array.isArray(film.qa.waivers)) {
      film.qa.waivers = film.qa.waivers.map(w => {
        if (!isObj(w) || !Array.isArray(w.frames) || w.frames.length !== 2 || !w.frames.every(Number.isInteger)) return w;
        const a = clamp(f(w.frames[0]), 0, frameCount - 1);
        const b = clamp(Math.max(f(w.frames[1]), a + 1), a + 1, frameCount);
        qaScaled = true;
        return { ...w, frames: [a, b] };
      });
    }
    if (qaScaled) notes.push('qa 里按帧号写的区间与豁免帧段按比例换算');
  }
  if (Number.isInteger(film.posterFrame)) film.posterFrame = Math.min(f(film.posterFrame), frameCount - 1);
  if (film.shots?.some(s => Array.isArray(s?.tracks) && s.tracks.some(t => Number.isInteger(t?.step) && t.step > 1))) notes.push('镜头里有一拍 n 的轨道：新帧率下画格节奏会变，切点要重新落在画格上');
  return notes;
}

/** 声音：模版声明的优先；缺省时按注册表补齐，并核对脚本文件在不在。 */
function pickAudio(tpl, route, files, warn) {
  if (tpl.audio !== undefined) return tpl.audio;
  const d = route.templateDefaults?.audio;
  if (!d) return undefined;
  if (d.mode === 'native') return { mode: tpl.native?.audio ? 'native' : 'none' };
  if (d.mode === 'script' && d.script && !files.has(d.script)) {
    warn('template.audio-missing', `注册表说声音脚本是 ${d.script}，但模版里没有这个文件：按无声片写 audio.mode = none`, '模版有声音就把脚本放进模版，或在模版 film.json 写 audio');
    return { mode: 'none' };
  }
  return clone(d);
}

/** 组装 film.json v2（键的顺序即文件里的顺序，与附录 C6 一致）。 */
function buildFilm({ tpl, timing, route, name, title, profile, profileFromOpt, backendOpt, frameCount, files, warn }) {
  const d = route.templateDefaults ?? {};
  const where = `${route.template}/film.json`;
  const backend = backendOpt ?? tpl.backend ?? route.backend;
  if (Array.isArray(route.backends) && !route.backends.includes(backend)) {
    throw new CliError('contract.template', `${where} 的 backend ${JSON.stringify(backend)} 不在路线 ${route.id} 允许的 ${route.backends.join(' / ')} 里`, '改模版 film.json 的 backend（取值见 routes/routes.json 的 backends）');
  }
  const aigc = tpl.aigc ?? d.aigc;
  if (!aigc) throw new CliError('contract.template', `${where} 没有声明 aigc，注册表也没有补齐值`, '在模版 film.json 写 "aigc": { "contains": true|false, "note": "…" }（D11）');
  // 由下面逐项处理的键；未登记的字段交给作品描述校验器确认
  const consumed = new Set(['schemaVersion', '$comment', 'id', 'title', 'route', 'backend', 'output', 'deliveries', 'shots', 'events', 'holds',
    'drive', 'timeline', 'audio', 'style', 'assets', 'credits', 'aigc', 'gates', 'docs', 'methodRefs', 'native', 'cuecheck', 'posterFrame',
    'entry', 'notes', 'mirror', 'next', 'dur', 'fps', 'size']);
  const mirrors = ['dur', 'fps', 'size'].filter(k => k in tpl);
  const film = { schemaVersion: 2 };
  if (tpl.$comment !== undefined) film.$comment = tpl.$comment;
  else if (mirrors.length) film.$comment = `${mirrors.join(' / ')} 是 v1 兼容镜像：现有出片脚本还在读，数值与 output 一致；改时长或画幅时两处一起改（beiming film check 会核对）`;
  Object.assign(film, { flow: 1, id: name, title, route: route.id, backend });
  film.output = { profile: profile.id, width: profile.width, height: profile.height, fps: profile.fps, frameCount };
  film.shots = (Array.isArray(tpl.shots) && tpl.shots.length ? clone(tpl.shots) : [{ id: 'S1', in: 0, out: frameCount }]).map(s => ({ ...s, purpose: s.purpose ?? PURPOSE_PLACEHOLDER }));
  film.events = Array.isArray(tpl.events) ? clone(tpl.events) : [];
  for (const k of ['holds', 'drive', 'timeline']) if (tpl[k] !== undefined) film[k] = clone(tpl[k]);
  const audio = pickAudio(tpl, route, files, warn);
  if (audio !== undefined) film.audio = audio;
  film.deliveries = !profileFromOpt && Array.isArray(tpl.deliveries) && tpl.deliveries.length ? clone(tpl.deliveries) : [profile.id];
  const style = tpl.style ?? d.style;
  if (style !== undefined) film.style = clone(style);
  if (tpl.assets !== undefined) film.assets = clone(tpl.assets);
  film.credits = clone(tpl.credits ?? d.credits ?? []);
  film.aigc = clone(aigc);
  film.gates = tpl.gates ? clone(tpl.gates) : { look: 'required', animatic: 'required', final: 'required' };
  film.docs = { ...clone(tpl.docs ?? {}), brief: BRIEF_FILE };
  for (const k of ['methodRefs', 'native', 'cuecheck', 'entry', 'notes']) if (tpl[k] !== undefined) film[k] = clone(tpl[k]);
  if (tpl.posterFrame !== undefined) film.posterFrame = tpl.posterFrame;
  // 模版自己的扩展字段原样带上（作品描述校验器会对不认识的字段给提示）
  for (const [k, v] of Object.entries(tpl)) if (!consumed.has(k)) film[k] = clone(v);

  const notes = [];
  if (profile.fps !== timing.fps) notes.push(...rescaleFrames(film, profile.fps / timing.fps, frameCount, where));
  // v1 兼容镜像：模版里有才写，数值跟 output 走
  if ('dur' in tpl) film.dur = Number((frameCount / profile.fps).toFixed(6));
  if ('fps' in tpl) film.fps = profile.fps;
  if ('size' in tpl) film.size = [profile.width, profile.height];
  return { film, notes };
}

/** 解析作品描述校验器的 --json 输出（附录 C2 信封；结果在 result 或 data 里）。 */
function parseValidator(r, fromRel, toRel) {
  const fix = s => (typeof s === 'string' ? s.split(fromRel).join(toRel) : s);
  let env;
  try { env = JSON.parse(r.stdout); } catch { env = null; }
  const body = env?.result ?? env?.data ?? null;
  const diagnostics = (Array.isArray(body?.diagnostics) ? body.diagnostics : [])
    .filter(x => x && !STAGING_NOISE.has(x.code))
    .map(x => ({ level: x.level === 'error' ? 'error' : 'warning', code: String(x.code ?? 'film-check'), path: fix(x.path ?? null), message: fix(String(x.message ?? '')), hint: fix(x.hint ?? null) || null }));
  return { env, diagnostics };
}

/**
 * 调作品描述校验器（异步子进程：收到 Ctrl+C / SIGTERM 时由登记的清理先杀掉它，再删暂存目录）。
 * target 是仓库相对的暂存目录（films/.new-*）；诊断里的暂存路径换回最终的 films/<名字>。
 * 返回 Promise<{ status: passed|failed|error|skipped, … }>，只读，不改任何文件。
 */
function runValidator({ target, fromRel, toRel, scope, onCleanup, timeoutS = VALIDATOR_TIMEOUT_S }) {
  const command = ['node', VALIDATOR, 'check', toRel, '--json'];
  if (!fs.existsSync(path.join(ROOT, VALIDATOR))) return Promise.resolve({ status: 'skipped', scope, reason: `${VALIDATOR} 还没有（作品描述包落地后自动启用）`, command, diagnostics: [] });
  return new Promise(settle => {
    const child = spawn(process.execPath, [path.join(ROOT, VALIDATOR), 'check', target, '--json'], {
      cwd: ROOT, env: { ...process.env, NO_COLOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '', timedOut = false, done = false;
    const cap = (acc, d) => (acc.length > 16 << 20 ? acc : acc + d);
    child.stdout.setEncoding('utf8').on('data', d => { stdout = cap(stdout, d); });
    child.stderr.setEncoding('utf8').on('data', d => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutS * 1000);
    const unregister = onCleanup(() => { if (!done) child.kill('SIGKILL'); });
    const finish = (status, error = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unregister();
      const { env, diagnostics } = parseValidator({ stdout }, fromRel, toRel);
      const base = { scope, command, exitCode: status, diagnostics };
      if (error || timedOut) return settle({ ...base, status: 'error', timedOut, reason: timedOut ? `超过 ${timeoutS} 秒没有返回，已结束它（--check-timeout 可调）` : `没跑起来（${error.code ?? error.message}）` });
      if (status === 0) return settle({ ...base, status: 'passed' });
      if (status === 4) return settle({ ...base, status: 'failed', message: env?.error?.message ?? null });
      const tail = `${stdout}${stderr}`.trim().split('\n').slice(-8).join('\n');
      return settle({ ...base, status: 'error', reason: `退出码 ${status}${env?.error?.message ? `：${env.error.message}` : tail ? `：${tail}` : ''}` });
    };
    child.on('error', e => finish(null, e));
    child.on('close', code => finish(code));
  });
}

const fmtDiag = x => `[${x.code}] ${x.path ? `${x.path}：` : ''}${x.message}${x.hint ? `（${x.hint}）` : ''}`;

/** 校验结果 → 异常（不通过；信封的 data 带上生成结果与全部诊断）或警告（通过但有提示）。 */
function settleValidation(v, ctx, data) {
  const dirRel = data.film.dir;
  if (v.status === 'failed') {
    const errs = v.diagnostics.filter(x => x.level === 'error');
    const head = errs.length ? errs.slice(0, 6).map(fmtDiag).join('；') + (errs.length > 6 ? '……' : '') : (v.message ?? '校验器没有给出诊断');
    throw new CliError('contract.film-check', `生成的 ${dirRel}/film.json 没通过 ${VALIDATOR} check（${errs.length} 个错误）：${head}`,
      { hint: `这是模版或注册表的问题：按诊断改 ${data.route.template}/ 或 routes/routes.json 的 templateDefaults 后重跑（这次什么都没写）；--dry-run --json 可看生成的 film.json`, data });
  }
  if (v.status === 'error') {
    throw new CliError(v.timedOut ? 'timeout.film-check' : 'failure.film-check', `作品描述校验器 ${VALIDATOR} 自身出错，无法确认作品合格：${v.reason}`,
      { hint: `单独跑 ${v.command.join(' ')} 看完整输出；修好校验器再重跑（这次什么都没写）`, data });
  }
  if (v.status === 'skipped') ctx.log.info(`作品描述校验：跳过（${v.reason}）`);
  for (const x of v.diagnostics.filter(d => d.level === 'warning')) ctx.warn(`film-check.${x.code}`, `${x.path ? `${x.path}：` : ''}${x.message}`, x.hint);
}

async function run(ctx) {
  const { opts, args } = ctx;
  const registry = loadRegistry(ROOT);
  const hit = registry.resolve(args.route);
  if (!hit) {
    const s = suggest(String(args.route).toLowerCase(), registry.allTokens());
    throw new CliError('usage.unknown-route', `未知路线「${args.route}」：只能是 ${registry.describeIds()}`,
      `${s ? `是不是想写 ${s}？` : ''}路线怎么选见 routes/README.md`);
  }
  const route = hit.route;
  if (hit.via === 'alias') ctx.warn('route.alias', `「${args.route}」是旧路线名或目录名，已按路线 ${route.id} 处理`, `以后直接写 ${route.id}`);
  const requestedBackend = opts.backend ?? undefined;
  if (requestedBackend !== undefined) {
    const allowed = Array.isArray(route.backends) ? route.backends : [route.backend];
    if (!allowed.includes(requestedBackend)) {
      const s = suggest(String(requestedBackend).toLowerCase(), allowed);
      throw new CliError('usage.bad-backend', `路线 ${route.id} 不支持后端「${requestedBackend}」；可用：${allowed.join('、')}`,
        `${s ? `是不是想写 --backend ${s}？` : ''}后端约定见 docs/offscreen/README.md（D12）`);
    }
  }
  const np = nameProblem(args.name);
  if (np) throw new CliError('usage.bad-name', `作品名「${args.name}」不合法：${np}`, '例：dawn-test、kun-2；片名用 --title 另给');
  const title = opts.title ?? args.name;
  const tp = titleProblem(title);
  if (tp) throw new CliError('usage.bad-title', `片名「${title}」不合法：${tp}`, '例：--title 破晓');

  const dirRel = `films/${args.name}`;
  const dst = path.join(ROOT, 'films', args.name);
  if (fs.existsSync(dst)) throw new CliError('usage.exists', `${dirRel} 已存在：不覆盖已有作品`, '换个名字，或先确认那个目录不再需要再自己处理');
  const tplAbs = path.join(ROOT, route.template);

  // 1–2 读模版（--backend webgpu 时切换为同源离屏脚手架）、替换占位符、查残留
  let files = readTemplate(tplAbs, ctx.warn);
  if (requestedBackend === 'webgpu') files = applyWebgpuScaffold(ROOT, route, files);
  // A、C 的片名用马善政毛笔字体写，它没有间隔号「·」：画面上换成同形的「•」，film.json 的 title 仍是使用者写的那个
  const drawn = ['a', 'c'].includes(route.id) ? title.replaceAll('·', '•') : title;
  const residual = [];
  const planned = files.map(f => {
    const text = decodeText(f.buf);
    if (text === null) return { ...f, out: f.buf, text: false };
    const replaced = text.split('{{NAME}}').join(args.name).split('{{TITLE}}').join(drawn);
    for (const ph of findPlaceholders(replaced)) residual.push(`${f.rel}:${ph.line} {{${ph.name}}}`);
    return { ...f, out: replaced === text ? f.buf : Buffer.from(replaced, 'utf8'), text: true, replacedText: replaced };
  });
  if (residual.length) {
    throw new CliError('contract.placeholder', `模版 ${route.template} 替换后仍有未知占位符：${residual.slice(0, 8).join('、')}${residual.length > 8 ? '……' : ''}`,
      '模版只允许 {{NAME}} 与 {{TITLE}}；修好模版后重跑（这次什么都没写）');
  }

  // 3 film.json v2
  const where = `${route.template}/film.json`;
  const fjEntry = planned.find(f => f.rel === 'film.json');
  if (!fjEntry) throw new CliError('contract.template', `${where} 不存在`, RESTORE);
  let tpl;
  try { tpl = parseFilmDocument(fjEntry.replacedText).value; } catch (e) {
    throw new CliError('contract.template', `${where} 不是合法 JSON（${e.message}）`, RESTORE);
  }
  if (!isObj(tpl)) throw new CliError('contract.template', `${where} 顶层不是对象`, '修好模版后重跑');
  if (tpl.route !== route.id) throw new CliError('contract.template', `${where} 的 route 是 ${JSON.stringify(tpl.route)}，注册表里这条路线的 id 是 "${route.id}"`, '模版 film.json 的 route 要写注册表 id');
  if (tpl.schemaVersion !== 2) throw new CliError('contract.template', `${where} 的 schemaVersion 是 ${JSON.stringify(tpl.schemaVersion)}：只接受 2`, '模版 film.json 按附录 C6 写');
  const timing = templateTiming(tpl, where);
  const profiles = loadProfiles(ROOT);
  for (const w of profiles.warnings) ctx.warn('profile.source', w);
  const { profile, from } = pickProfile({ opt: opts.profile, declared: timing.declaredProfile, registry, profiles });
  if (profile.reserved) ctx.warn('profile.reserved', `档位 ${profile.id}：${profile.reserved}`, `新作品用 ${registry.defaultProfile ?? DEFAULT_PROFILE}`);
  const exact = timing.seconds * profile.fps;
  const frameCount = Math.round(exact);
  if (Math.abs(exact - frameCount) > 1e-6) ctx.warn('film.frames-rounded', `片长 ${timing.seconds} 秒 × ${profile.fps} fps 不是整数帧，按 ${frameCount} 帧`, '把片长改成帧数的整数倍');
  const dur = Number((frameCount / profile.fps).toFixed(6));
  if (timing.size[0] !== undefined && (timing.size[0] !== profile.width || timing.size[1] !== profile.height)) {
    ctx.warn('template.size-changed', `模版画幅 ${timing.size.join('×')} 与档位 ${profile.id} 的 ${profile.width}×${profile.height} 不同，已按档位写 film.json`, '构图按新画幅摆：先跑下一步的关键帧命令看一眼');
  }
  const rels = new Set(planned.map(f => f.rel));
  const { film, notes } = buildFilm({ tpl, timing, route, name: args.name, title, profile, profileFromOpt: !!opts.profile, backendOpt: requestedBackend, frameCount, files: rels, warn: ctx.warn });
  if (timing.fps !== profile.fps) {
    ctx.warn('template.fps-changed', `模版帧率 ${timing.fps} 与档位 ${profile.id} 的 ${profile.fps} fps 不同：${notes.filter(n => !n.startsWith('海报')).join('；') || '片长按秒数换算'}`,
      '页面或声音脚本里按旧帧率写死的节拍、一拍 n、切点要一起改；作品描述校验器会核对页面里的 FPS / DUR 常量');
  }
  const problems = filmJsonProblems(film, { mode: 'film', routeIds: registry.ids, dirName: args.name });
  if (problems.length) throw new CliError('contract.film-json', `生成的 film.json 不合格：${problems.join('；')}`, '这是模版或 new-film 的问题：附上命令报告给维护者');
  const filmText = formatFilmJson(film);
  fjEntry.out = Buffer.from(filmText, 'utf8');

  // 4 字体许可
  const repoFonts = new Map();
  const fontsDir = path.join(ROOT, 'fonts');
  if (fs.existsSync(fontsDir)) for (const f of fs.readdirSync(fontsDir)) if (FONT_EXT.has(path.extname(f).toLowerCase())) repoFonts.set(sha256(fs.readFileSync(path.join(fontsDir, f))), f);
  const brief = briefTemplate({ title, route: route.label });
  const extra = [{ rel: BRIEF_FILE, mode: 0o644, out: Buffer.from(brief, 'utf8') }];
  for (const f of planned.filter(x => FONT_EXT.has(path.extname(x.rel).toLowerCase()))) {
    const dir = path.posix.dirname(f.rel);
    if (planned.some(x => path.posix.dirname(x.rel) === dir && LICENSE_RE.test(path.posix.basename(x.rel))) || extra.some(x => path.posix.dirname(x.rel) === dir)) continue;
    if (repoFonts.has(sha256(f.buf)) && fs.existsSync(path.join(fontsDir, 'LICENSE.md'))) {
      extra.push({ rel: `${dir === '.' ? '' : `${dir}/`}LICENSE.md`, mode: 0o644, out: fs.readFileSync(path.join(fontsDir, 'LICENSE.md')) });
      ctx.warn('font.license-added', `模版字体 ${f.rel} 与 fonts/${repoFonts.get(sha256(f.buf))} 是同一份，已在同目录附上 fonts/LICENSE.md（OFL）`, null);
    } else {
      throw new CliError('contract.font-license', `模版字体 ${route.template}/${f.rel} 旁边没有许可文本`, '在模版同目录放许可（如 OFL.txt），或改用仓库 fonts/ 里的字体');
    }
  }
  const all = [...planned, ...extra].map(f => ({ rel: f.rel, mode: f.mode, out: f.out }));
  const fileList = all.map(f => ({ path: `${dirRel}/${f.rel}`, sha256: sha256(f.out), size: f.out.length }));

  // 6 下一步命令
  const vars = filmVars({ dir: dirRel, name: args.name, dur, fps: profile.fps, width: profile.width, height: profile.height });
  const packaged = isPackaged(ROOT);
  const steps = expandSteps(Array.isArray(tpl.next) && tpl.next.length ? tpl.next : route.next, vars)
    .filter(s => !(packaged && s.argv[0] === 'npm'))   // npm run check:repo 查的是引擎仓库本身
    .map(s => ({ ...s, ...formatStep(s) }));
  const images = missingImages(imagesUsedBy(film, planned.filter(f => f.text).map(f => f.replacedText).join('\n')));

  const data = {
    dryRun: !!opts['dry-run'],
    film: { dir: dirRel, id: film.id, title, route: route.id, backend: film.backend, profile: profile.id, profileFrom: from, width: profile.width, height: profile.height, fps: profile.fps, frameCount, durationSeconds: dur },
    route: { id: route.id, slug: route.slug, brand: route.brand, manual: route.manual, template: route.template, via: hit.via },
    profileSource: profiles.source,
    files: fileList.map(f => ({ ...f, action: opts['dry-run'] ? 'create' : 'created' })),
    filmJson: film,
    notes,
    flow: { next: writeNext(dirRel, writtenProblems(dst, film, brief)) },
    next: steps.map(s => ({ stage: s.stage, title: s.title, argv: s.argv, env: s.env, requires: s.requires, output: s.output, display: s.command, notes: s.notes })),
    validation: null,
  };

  const summary = () => {
    const lines = [];
    lines.push(`${opts['dry-run'] ? '（演练，没有写盘）将新建' : '已新建'} ${dirRel}/（${route.label}，模版 ${route.template}）`);
    lines.push(`  片名 ${title} · ${dur} 秒 · ${frameCount} 帧 · ${profile.fps} fps · ${profile.width}×${profile.height} · 档位 ${profile.id}（${from}）· film.json v2`);
    const v = data.validation;
    lines.push(`  作品描述校验：${v.status === 'passed' ? `通过（${VALIDATOR} check）` : `跳过（${v.reason}）`}`);
    if (opts['dry-run'] && images.length) lines.push(`  先取回 ${images.length} 张共享图：${images.join('、')}`);
    if (opts['dry-run']) for (const f of fileList) lines.push(`  + ${f.path}（${f.size} 字节）`);
    else lines.push(`  写入 ${fileList.length} 个文件`);
    lines.push(`下一步：${data.flow.next}`);
    if (steps.length) lines.push(`出画面前先跑这几步（在${packaged ? '做片目录' : '仓库根目录'}里执行）：`);
    steps.forEach((s, i) => {
      lines.push(`  ${i + 1}. ${s.title}`, `     ${s.command}`);
      for (const n of s.notes) lines.push(`     ${n}`);
    });
    lines.push(`之后每一步做完都会说下一步做什么，随时能看：beiming film status ${dirRel}`);
    lines.push(`路线手册：${route.manual}；产物只写到 ${dirRel}/out/（不提交）。`);
    return lines.join('\n');
  };

  if (opts['dry-run']) {
    // 演练不写任何文件（连暂存目录也不建）：校验器要在仓库里的作品目录上跑（../../ 引用的共享素材按仓库解析），正式生成时才调用
    data.validation = { status: 'skipped', scope: 'none', reason: '演练不写盘，没有调用校验器；正式生成时先在暂存目录里校验，不过就不落盘', command: ['node', VALIDATOR, 'check', dirRel, '--json'], diagnostics: [] };
    ctx.out(summary());
    return { data };
  }

  if (images.length) await fetchImages(images, ctx);

  // 写盘：暂存目录 → 校验 → 整体改名
  const filmsDir = path.join(ROOT, 'films');
  const createdFilmsDir = !fs.existsSync(filmsDir);
  const stagingName = `.new-${args.name}-${process.pid}-${randomBytes(3).toString('hex')}`;
  const tmp = path.join(filmsDir, stagingName);
  const cleanup = () => {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (createdFilmsDir) { try { fs.rmdirSync(filmsDir); } catch { /* 不空就留着 */ } }
  };
  const unregister = ctx.onCleanup(cleanup);
  try {
    try {
      fs.mkdirSync(tmp, { recursive: true });
      for (const f of all) {
        const target = path.join(tmp, ...f.rel.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, f.out);
        try { fs.chmodSync(target, f.mode); } catch { /* Windows 上权限位无意义 */ }
      }
    } catch (e) {
      throw new CliError('failure.io', `写 ${dirRel} 失败：${e.message}`, '检查磁盘空间与目录权限后重跑（这次没有留下半个目录）');
    }
    // 5 作品描述校验器（在暂存目录上，文件、路径、页面时间常量一起查）
    data.validation = await runValidator({ target: `films/${stagingName}`, fromRel: `films/${stagingName}`, toRel: dirRel, scope: 'full', onCleanup: ctx.onCleanup, timeoutS: opts['check-timeout'] ?? VALIDATOR_TIMEOUT_S });
    settleValidation(data.validation, ctx, data);
    try { fs.renameSync(tmp, dst); } catch (e) {
      if (['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(e.code) && fs.existsSync(dst)) throw new CliError('usage.exists', `${dirRel} 刚被别的进程建好了：不覆盖`, '换个名字重跑');
      throw new CliError('failure.io', `把暂存目录改名为 ${dirRel} 失败：${e.message}`, '检查目录权限后重跑（这次没有留下半个目录）');
    }
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    unregister();
  }

  const outputs = fileList.map(f => ({ path: f.path, sha256: f.sha256, kind: f.path.endsWith('/film.json') ? 'film-json' : 'file' }));
  ctx.out(summary());
  return { data, outputs };
}

export const command = defineCommand({
  name: 'new-film',
  summary: '从路线模版新建一部作品：复制 routes/<路线>/template 到 films/<名字>/，生成并校验 film.json v2，配一份空白需求文件 brief.md，打印下一步',
  usage: ['node tools/new-film.mjs <路线> <名字> [--title 片名] [--profile 档位] [--backend 后端] [--dry-run] [--json]', 'beiming new <路线> <名字> [选项]'],
  description: () => {
    const { raw } = readRegistry(ROOT);
    const ok = raw && !validateRegistry(raw).length;
    const routes = ok ? raw.routes.map(r => `  ${r.id}  ${r.label}（旧名 ${r.aliases.join('、')}）→ 模版 ${r.template}`) : [`  （路线注册表 routes/routes.json 读不出来：${RESTORE}）`];
    return ['路线（来自 routes/routes.json，怎么选见 routes/README.md）：', ...routes, '',
      `有作品描述校验器 ${VALIDATOR} 时，生成的作品先在暂存目录里校验，通过才落到 films/<名字>/。`,
      '不改模版、不渲染、不覆盖已有目录；--dry-run 不写仓库里的任何文件。产物只写到 films/<名字>/out/（不提交）。'];
  },
  positionals: [
    { name: 'route', label: '<路线>', describe: 'a / b / c / d（也接受旧名与目录名，会提示改写）' },
    { name: 'name', label: '<名字>', describe: '作品名：小写字母、数字、连字符；同时是目录名与 film.json 的 id' },
  ],
  options: {
    title: { type: 'string', arg: '<片名>', describe: '片名，默认等于名字；不能含 " \' ` \\ < >', example: '破晓' },
    profile: { type: 'string', arg: '<档位>', describe: '交付档位，默认取模版声明的，否则 web-1080p24（D07）', example: 'vertical-1080x1920-30' },
    backend: { type: 'string', arg: '<后端>', describe: '渲染后端（默认取模版声明的；A、C 可选 webgpu 生成同源离屏作品，D12）', example: 'webgpu' },
    'dry-run': { type: 'boolean', describe: '只列出将要写的文件、film.json 与下一步，不写任何文件（也不调用校验器）' },
    'check-timeout': { type: 'number', arg: '<秒>', describe: `作品描述校验器的超时，默认 ${VALIDATOR_TIMEOUT_S} 秒；超时退出 124`, min: 0.1, example: '120' },
  },
  examples: [
    'node tools/new-film.mjs a dawn-test --title 破晓',
    'node tools/new-film.mjs c ink-note --title 墨记 --dry-run --json',
    'beiming new b buoy --profile web-1080p24',
  ],
  exitCodes: { 0: '成功', 1: '写盘失败或作品描述校验器自身出错', 2: '用法错误（路线、名字、片名、档位不合法，或目标目录已存在）', 3: '模版用的共享图取不到（网络、代理）', 4: '模版、注册表或生成的 film.json 不合格（含校验器 check 不通过）', 124: '校验器超时（--check-timeout，默认 60 秒）', 130: '被 Ctrl+C 中断，已清理', 143: '被终止，已清理' },
  run,
});

if (isMain(import.meta.url)) await runCli(command);
