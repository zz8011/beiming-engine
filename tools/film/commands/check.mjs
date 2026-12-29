// 北冥仓库 · film check：出片前的只读检查（不出片、不写作品目录、不建运行目录；D 路线有硬件显卡时会试渲几张小图，用完即删）。
//   1. 作品描述：转调 node engine/production/film.js check <作品> --json（P05，附录 C6 的 validateFilm）；它还不存在时退出码 3 并说明
//   2. A / C：页面契约探测（engine/render/events.mjs --probe --no-events：render 是函数、DUR 有限正数、round(DUR×fps) = 帧数、GPU 不是软件渲染）；
//      film.json 写了 fonts 的先核对字体：A 模版核对本片字体子集（tools/fonts/subset.mjs --check 同口径），D 模版核对片名字体；不合格就不开页面、不探测场景
//      B：原生预检（engine/render/native.mjs --check-only：运行时版本、工具与 media/ 素材），过了再把每个镜头第一帧试渲一张
//      D：打包并逐帧探测场景，列出渲染程序没照写的画的设置；有硬件显卡时每个镜头第一帧试渲一张 160×90 的小图
//      网页画字的打开页面抽帧查文字那一组；D 场景里的字查藏字、停留、安全区（都调 lib/early-checks.mjs，标准同成片质检）
//   3. 编排视图：路线、档位、帧数、镜头表能否标切点、闸门要求
// 退出码取最严重的一项：契约不过 4 > 缺环境 3 > 0。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXIT, FilmError } from '../lib/exit.mjs';
import { ROOT, rel, findPython } from '../lib/repo.mjs';
import { filmJsonProblems } from '../../lib/filmspec.mjs';
import { listFiles, scanFiles } from '../../../engine/production/determinism-scan.mjs';
import { readRegistry } from '../../lib/routes.mjs';
import { loadFilm, shotsAt } from '../lib/spec.mjs';
import { fontsCheck, titleFont } from '../lib/fonts.mjs';
import { imagesUsedBy, missingImages } from '../../plates/fetch.mjs';
import { OLD_PLATE } from '../../../engine/pathtrace/title.mjs';
import { resolveProfile, framesAt } from '../lib/profiles.mjs';
import { exec } from '../lib/proc.mjs';
import { FRAME_TIME, tryRenderPathtrace } from '../lib/pathtrace-steps.mjs';
import { preflightVerdict, probeVerdict, r3dInfo } from '../lib/native-steps.mjs';
import { qaInputs } from '../lib/deliver.mjs';
import { pageTexts, sceneTexts, hiddenTextProblems } from '../lib/early-checks.mjs';
import { BUILD_HINT, REINSTALL_HINT } from '../../../engine/native/runtime.mjs';
import { resolveGpuPolicy } from '../../../engine/render/lib/gpu.mjs';
import { envelope } from '../lib/output.mjs';
import { onInterrupt } from '../lib/session.mjs';
import { usesFlow } from '../../../engine/production/flow.js';
import { writtenProblems } from '../../../engine/production/brief.js';

export const checkSpec = {
  positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }],
  options: {
    '--profile': { type: 'string', arg: '<档位>', help: '按这个档位核对（默认 film.json 的 output.profile）' },
    '--page': { type: 'string', arg: '<目录>', help: '页面目录（默认作品目录）' },
  },
};

export const CHECK_DOC = {
  summary: '出片前的只读检查（不出片、不写作品目录、不建运行目录）',
  usage: ['beiming film check <作品目录> [--profile <档位>] [--page <目录>] [--json]'],
  description: [
    '  1. 校验 film.json v2 的镜头、事件与文件引用；v1 先运行 node engine/production/film.js upgrade <作品目录> --write，按提示补齐字段',
    '  2. 页面契约  A / C 打开页面等 READY，查 render / DUR / 帧数 / 软件渲染（写了 fonts 的先核对本片字体子集）；B 跑 native.mjs --check-only，再把每个镜头第一帧试渲一张（显存不够才跳过；镜头中途才出现的错、画面上的字，要到出小样才查）；D 打包并逐帧探测光追场景（写了 fonts 的先核对片名字体），列出渲染程序没照写的画的设置，有硬件显卡时每个镜头第一帧试渲一张 160×90 的小图',
    '     文字（会被成片质检拦的记不过）：网页画字的打开页面抽帧查字体、停留、安全区、对比、缺字；D 场景里的字查藏字、停留、安全区',
    '  3. 编排视图  路线、档位、帧数、切点、闸门要求',
  ],
  examples: ['beiming film check films/my-film'],
  exitCodes: { 0: '全部通过', 2: '用法错误', 3: '缺环境（校验器、浏览器、R3D_BIN…）', 4: '契约不满足', 124: '超时', 130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理' },
};

const P05 = path.join(ROOT, 'engine/production/film.js');

function parseLast(stdout) {
  const s = String(stdout || '').trim();
  try { return JSON.parse(s); } catch { /* 取最后一行 */ }
  const line = s.split('\n').filter(Boolean).at(-1);
  try { return JSON.parse(line); } catch { return null; }
}

// 临时目录：用完 drop()，中途收到中断也删
function tempDir(prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const undo = onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return { tmp, drop() { fs.rmSync(tmp, { recursive: true, force: true }); undo(); } };
}

export async function checkCommand(opts, positionals) {
  const film = loadFilm(positionals[0], { page: opts.page ? path.resolve(opts.page) : null });
  const warnings = [...film.warnings];
  const checks = [];
  const add = (id, status, message, extra = {}) => checks.push({ id, status, message, ...extra });
  // 没有显卡的机器（CI、虚拟机）自己设 BEIMING_GPU 放行软件渲染：页面与离屏两条路同一个判断
  const softOk = resolveGpuPolicy() !== 'required';

  // 质检会拦的记不过、要留意的记提醒，一条一行
  const early = found => { for (const f of found || []) add(f.check === 'page' ? 'page' : 'texts', f.level, f.message, f.level === 'fail' ? { reason: true } : {}); };
  // 文字查完说一声结果：没查成的说原因，查过没事的也说，不然看不出查没查
  const words = async (look, rest = '') => {
    let why = '';
    const found = await look({ onMiss: m => { why = m; } });
    early(found);
    if (!found) add('texts', 'warn', `没有查成文字：${why || '这台机器上没有质检工具'}`);
    else if (!found.some(f => f.level === 'fail' || (f.level === 'warn' && f.check !== 'page'))) add('texts', 'pass', `画面上的字查过了，没有会被拦的${rest && `（${rest}）`}`);
    else if (rest) add('texts', 'info', `画面上的字：${rest}`);
  };

  // 1 作品描述（P05）
  if (fs.existsSync(P05)) {
    try {
      const r = await exec(process.execPath, [P05, 'check', film.dir, '--json'], { cwd: ROOT, quiet: true, timeoutSec: 120, okCodes: [0, 1, 2, 3, 4], label: 'engine/production/film.js check', sweep: false });
      const j = parseLast(r.stdout);
      const ok = r.code === 0 && (j ? j.ok !== false : true);
      add('spec', ok ? 'pass' : r.code === 3 ? 'env' : 'fail', ok ? '作品描述通过 P05 校验' : `作品描述校验不通过（退出码 ${r.code}）${j?.error?.message ? `：${j.error.message}` : ''}`, { exitCode: r.code, diagnostics: j?.data?.diagnostics || j?.diagnostics || j?.warnings || null });
      const notes = ok ? (j?.data?.diagnostics || []).filter(d => d.code === 'unknown-field').map(d => d.path) : [];
      if (notes.length) add('spec', 'warn', `film.json 里这几项没人认识，写了不起作用：${notes.join('、')}`, { hint: '名字写错了就改正' });
    } catch (e) { add('spec', 'env', `作品描述校验器运行失败：${e.message}`); }
  } else {
    // 作品描述包的校验器还没合入：先用治理骨架的轻量结构自检（tools/lib/filmspec.mjs，与 new-film、规范检查同一套规则）
    let routeIds = ['a', 'b', 'c', 'd'];
    try { const { raw } = readRegistry(ROOT); if (Array.isArray(raw?.routes)) routeIds = raw.routes.map(r => r.id); } catch { /* 用内置四条 */ }
    const problems = filmJsonProblems(film.raw, { mode: 'film', routeIds, dirName: film.raw?.mirror ? undefined : film.id });
    add('spec', problems.length ? 'fail' : 'pass', problems.length ? `作品描述结构不合格：${problems.join('；')}` : '作品描述结构自检通过（tools/lib/filmspec.mjs；字段级完整校验等作品描述包的 engine/production/film.js 合入）', { by: 'tools/lib/filmspec.mjs' });
    warnings.push({ code: 'spec-validator-missing', message: '作品描述校验器 engine/production/film.js 还不存在：只做了结构自检（路线、片名、帧数、画幅、兼容字段一致）' });
  }

  // 共享底板和参考图不随作品提交：换台电脑接着做时会缺，一次说全；登记在 film.json 里的、直接写在代码里的都算
  let lost = [];
  const written = [JSON.stringify(film.raw), ...listFiles(film.dir, ['.']).map(f => fs.readFileSync(path.join(film.dir, f), 'utf8'))].join('\n');
  try { lost = missingImages(imagesUsedBy(film.raw, written)).map(rel => path.parse(rel).name); } catch { /* 资产名写错了，上面的作品描述校验会说 */ }
  if (lost.length) add('images', 'env', `这部作品用的共享图还没取到这台电脑，取回来就行：beiming plates fetch ${lost.join(' ')}`);

  // 2 随机数和时钟：同一帧每次渲都不一样，断点续出、多进程分段都接不上（B 的渲染程序按帧给随机数，不查）
  if (film.route !== 'b') {
    const found = [...new Set(scanFiles(film.dir, listFiles(film.dir, ['.'])).errors.map(f => `${f.file}:${f.line} ${f.api}`))];
    if (found.length) add('random', 'warn', `作品里用了随机数或时钟，同一帧每次渲出来可能不一样（只拿来计时的不用管）：${found.slice(0, 5).join('、')}${found.length > 5 ? ` 等 ${found.length} 处` : ''}`,
      { hint: '随机改用 engine/core/math.js 的 mulberry(种子)，时间只用传进来的 t；确实不影响画面的，在那一行写注释 determinism-ok: 理由' });
  }

  // 3 编排视图
  let profile = null, frames = film.frameCount;
  try { profile = resolveProfile(film, { override: opts.profile || null }, warnings); frames = framesAt(film, profile.fps, warnings); add('profile', 'pass', `档位 ${profile.id}：${profile.width}×${profile.height}@${profile.fps}，${frames} 帧`); }
  catch (e) { add('profile', e.exitCode === EXIT.USAGE ? 'fail' : 'fail', e.message); }
  const shots = shotsAt(film, profile?.fps || film.fps);
  add('shots', shots.length > 1 || !shots[0].implicit ? 'pass' : 'info', shots[0].implicit ? '没有镜头表：联系表不标切点（v2 作品写 shots）' : `${shots.length} 个镜头，切点 ${shots.slice(1).map(s => s.in).join('、') || '无'}`);
  if (film.route === 'b' && profile && (profile.width !== film.width || profile.height !== film.height || profile.fps !== film.fps)) add('profile-native', 'fail', `档位 ${profile.id} 与 B 作品的 film.json 画幅帧率不一致（原生按 film.json 出片）`);

  // 2 页面契约 / 原生预检 / 场景探测；本片字体（A 模版的子集、D 模版的片名字体）不合格时页面或场景一打开就报错，不再开
  const fonts = fontsCheck(film);
  if (fonts) add('fonts', fonts.ok ? 'pass' : fonts.exitCode === EXIT.CONTRACT ? 'fail' : 'env', fonts.message, fonts.ok ? {} : { hint: fonts.hint });
  else if (film.route === 'd') add('fonts', 'warn', `film.json 没写片名用的字体（fonts）。${OLD_PLATE}，不然正式版质检会不通过；本来就不放片名的不用管`);
  if (film.route === 'b') {
    const r = r3dInfo();
    if (!r.ok) add('native', 'env', r.reason === 'unset' ? 'B 路线出片要用的原生渲染程序还没装' : `原生渲染程序不可用（${r.reason}：${r.bin}）`, { hint: r.reason === 'unset' ? BUILD_HINT : REINSTALL_HINT });
    else {
      try {
        const res = await exec(process.execPath, [path.join(ROOT, 'engine/render/native.mjs'), film.dir, '--check-only'], { cwd: ROOT, quiet: true, timeoutSec: 120, okCodes: [0, 1, 2, 3, 4], label: 'native.mjs --check-only', sweep: false });
        const { status, message, ...more } = preflightVerdict(res, r.version);
        add('native', status, message, more);
      } catch (e) { add('native', 'env', e.message); }
    }
    // 每个镜头第一帧按成片画幅试渲一张：写错的动画名、颜色、导入，都是这时候才报
    if (checks.some(c => c.id === 'native' && c.status === 'pass')) {
      const firsts = [...new Set(shotsAt(film, film.fps).map(s => s.in))].filter(f => f >= 0 && f < film.frameCount);
      const { tmp, drop } = tempDir('film-native-check-');
      try {
        const res = await exec(process.execPath, [path.join(ROOT, 'engine/render/native.mjs'), film.dir, '--run-dir', path.join(tmp, 'run'), '--at', firsts.join(','), '--json'],
          { cwd: ROOT, quiet: true, timeoutSec: 300, okCodes: [0, 1, 2, 3, 4], label: '原生试渲', env: { BEIMING_GPU_BUSY_UTIL: '100', ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });   // 只渲一两张，显卡有人在用也试；显存不够照样不试
        const error = parseLast(res.stdout)?.error, why = error?.message || res.stderr.trim().split('\n').at(-1) || `退出码 ${res.code}`;
        const { status, message, ...more } = res.code === 0 ? { status: 'pass', message: `试渲通过（第 ${firsts.join('、')} 帧）` } : probeVerdict(why, film.relDir, error?.hint);
        add('render', status, message, more);
      } catch (e) { add('render', 'info', `没有试渲：${e.message}`); }
      finally { drop(); }
    }
    add('texts', 'info', '画面上的字这里不查：离四边够不够远、看不看得清、停得够不够，出小样时会说');
  } else if (film.route === 'd') {
    const entryFile = path.resolve(film.pathBase, film.entry || 'scene.ts');
    if (!fs.existsSync(entryFile)) {
      add('scene', 'fail', `${rel(film.dir)} 下没有光追场景入口 ${film.entry || 'scene.ts'}`);
    } else {
      const { spp, shotSpp = {} } = film.pathtrace ?? {}, low = Object.entries(shotSpp).filter(([, v]) => v < spp);
      if (low.length) add('samples', 'info', `${low.map(([id, v]) => `镜头 ${id} 单独用 ${v} 采样`).join('、')}，比全片的 ${spp} 低，全片再加采样也轮不到它；想一样清楚，把 pathtrace.shotSpp 里这一项删掉或加上去`);
      const rtModFile = path.join(ROOT, 'engine/pathtrace/runtime.mjs');
      const bundleModFile = path.join(ROOT, 'engine/pathtrace/bundle.mjs');
      if (!fs.existsSync(rtModFile) || !fs.existsSync(bundleModFile)) {
        add('pathtrace', 'env', '光追模块 engine/pathtrace/ 尚未就绪', { hint: '合入 engine/pathtrace/ 并安装光追运行时缓存或设 BEIMING_PT_BIN' });
      } else {
        let rt = null, software = true;
        try {
          const { resolvePathtrace } = await import(pathToFileURL(rtModFile).href);
          rt = await resolvePathtrace({ env: process.env, cwd: ROOT });
          const infoRes = await exec(rt.exe, ['info'], { cwd: ROOT, quiet: true, timeoutSec: 30, label: 'threert-render info', sweep: false });
          let info = {};
          try { info = JSON.parse(String(infoRes.stdout || '').trim()); } catch { /* 容错 */ }
          const sw = info.device_type === 'Cpu' || /swiftshader|llvmpipe|lavapipe|software|\bwarp\b/i.test(String(info.adapter || ''));
          add('pathtrace', 'pass', `光追运行时就绪（${rt.version}${rt.verified ? '，sha256 已校验' : ''}）`);
          software = sw;
          add('gpu', sw ? 'env' : 'pass', sw ? `光追落到了软件渲染（${info.adapter || 'CPU'}）` : `GPU：${info.adapter || '未知'}（${info.backend || 'wgpu'}${info.hwrt ? '，硬件光追' : ''}）`);
        } catch (e) {
          add('pathtrace', 'env', e?.message || '找不到光追运行时 threert-render', { hint: e?.hint || '安装光追运行时缓存，或设 BEIMING_PT_BIN 指向 threert-render 可执行文件' });
        }
        if (rt && fonts && !fonts.ok) add('scene', 'info', '场景还没检查：先按上面 fonts 一项把片名字体准备好，再运行一次');
        else if (rt) {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'film-pt-check-'));
          const undo = onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true }));
          try {
            const { bundlePathtraceFilm } = await import(pathToFileURL(bundleModFile).href);
            const b = await bundlePathtraceFilm({
              filmDir: film.dir, entry: film.entry || 'scene.ts', outBundle: path.join(tmp, 'scene.bundle.js'),
              probeOut: tmp, film: film.raw, width: profile?.width || film.width, height: profile?.height || film.height,
              fps: profile?.fps || film.fps, sdkDir: rt.sdkDir, presetsDir: rt.presetsDir, titleFont: titleFont(film), env: process.env,
            });
            add('scene', 'pass', `光追场景打包与 ${b.frameCount} 帧文字探测通过`);
            if (b.fromStart) add('from-start', 'info', '这部片的画面依赖前面的帧（逐帧出生的粒子、物理推动、逐帧累加等）：抽帧和补渲时会先从第 0 帧快速跑过来，画面和整片连着渲一致；模型多的场景大约每 100 帧多等 50 秒');
            if (b.slow) add('frame-time', 'warn', `第 ${b.slow.frame} 帧的场景代码要算 ${b.slow.ms} 毫秒，这样的帧有 ${b.slow.count} 个，渲到那里可能被渲染程序掐断：${FRAME_TIME}`);
            for (const n of b.noEffect || []) add('no-effect', 'warn', `没照写的画：${n.what}。换成：${n.instead}`);
            // 场景里的字：藏字、停留、安全区不用看像素，现在就查
            if (film.pathtrace?.overlay !== 'page') {
              await words(async o => {
                const hidden = await hiddenTextProblems(film, b.bundlePath, b.textsPath);
                const scene = await sceneTexts(exec, { filmFile: path.join(film.dir, 'film.json'), textsFile: b.textsPath, profile }, o);
                return scene ? [...hidden, ...scene] : hidden.length ? hidden : null;
              }, '和背景的对比度、画的是不是这行字，要到成片质检才知道');
            }
            if (software) add('render', 'info', '没有试渲：没有硬件显卡。着色代码和渲染程序自己的检查要到出图时才知道');
            else {
              const fps = profile?.fps || film.fps;
              const firsts = [...new Set(shotsAt(film, fps).map(s => s.in))].filter(f => f >= 0 && f < b.frameCount);
              try {
                await tryRenderPathtrace({ film, rt, bundlePath: b.bundlePath, fps, frames: firsts, dir: tmp, exec });
                add('render', 'pass', `试渲通过（第 ${firsts.join('、')} 帧，160×90）`);
              } catch (e) { add('render', 'fail', e?.message || String(e), { reason: true, ...(e?.hint && { hint: e.hint }) }); }
            }
          } catch (e) {
            add('scene', e?.exitCode === EXIT.ENV ? 'env' : 'fail', `光追场景探测不通过：${e?.message || e}`, e?.hint ? { hint: e.hint } : {});
          } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
            undo();
          }
        }
      }
    }
  } else if (!fs.existsSync(path.join(film.pageDir, 'index.html'))) {
    if (film.backend === 'webgpu') add('page', 'info', '纯离屏作品（backend = webgpu，无 index.html）：跳过浏览器页面探测');
    else add('page', 'fail', `页面目录 ${rel(film.pageDir)} 下没有 index.html`);
  } else if (fonts && !fonts.ok) {
    add('page', 'info', '没有探测页面：先按上面 fonts 一项生成本片字体子集');
  } else {
    const { tmp, drop } = tempDir('film-check-');
    try {
      const pf = path.join(tmp, 'probe.json');
      const size = profile ? `${profile.width}x${profile.height}` : `${film.width}x${film.height}`;
      const r = await exec(process.execPath, [path.join(ROOT, 'engine/render/events.mjs'), film.pageDir, '--size', size, '--probe', pf, '--no-events', '--json'],
        { cwd: ROOT, quiet: true, timeoutSec: 300, stallSec: 240, okCodes: [0, 1, 2, 3, 4, 5], label: '页面探测', env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
      // 页面没打开成：缺浏览器、显卡在忙才是环境的事，其余是作品自己的错，把原因说出来
      if (!fs.existsSync(pf)) {
        const e = parseLast(r.stdout)?.error;
        throw new FilmError([3, 5].includes(r.code) ? EXIT.ENV : EXIT.CONTRACT, 'page', e?.message || `退出码 ${r.code}`, e?.hint);
      }
      const p = JSON.parse(fs.readFileSync(pf, 'utf8'));
      if (p.problems?.length) add('page', 'fail', `页面约定不满足：${p.problems.join('；')}`);
      else {
        const fps = profile?.fps || film.fps, got = Math.round(p.dur * fps);
        add('page', got === frames ? 'pass' : 'fail', got === frames ? `页面约定满足：DUR ${p.dur} 秒 = ${got} 帧，TEXTS ${p.hasTexts ? '有' : '无'}` : `页面 DUR ${p.dur} 秒 = ${got} 帧，作品描述要求 ${frames} 帧`, { dur: p.dur, hasTexts: p.hasTexts, evCount: p.evCount });
        add('gpu', p.software ? (softOk ? 'info' : 'env') : 'pass', p.software ? `WebGL 落到了软件渲染（${String(p.gpu).slice(0, 80)}）` : `GPU：${p.gpu || '未知'}`, p.software && !softOk ? { hint: 'macOS 设 BEIMING_ANGLE=metal，RTX 机器设 BEIMING_ANGLE=vulkan' } : {});
        if (p.fps && p.fps !== fps) add('page-fps', 'warn', `页面自报 ${p.fps} fps，档位是 ${fps} fps`);
        if (!p.hasTexts) add('texts', 'warn', '页面没有 window.TEXTS(t)：安全区和缺字改按画字记录和网页文字来查，停留时长只作提醒');
      }
    } catch (e) {
      const own = e.exitCode === EXIT.TIMEOUT || e.exitCode === EXIT.CONTRACT;
      add('page', own ? 'fail' : 'env', `页面打不开：${e.message}`, { ...(own && { reason: true }), ...(e.hint && { hint: e.hint }) });
    }
    finally { drop(); }
  }

  // 离屏入口探测：backend = webgpu 或目录里带 offscreen.mjs 的双实现作品
  if (film.route !== 'b' && film.route !== 'd' && (film.backend === 'webgpu' || fs.existsSync(path.join(film.dir, 'offscreen.mjs')))) {
    const offEntry = path.join(film.dir, 'offscreen.mjs');
    if (!fs.existsSync(offEntry)) {
      add('offscreen', 'fail', `backend = webgpu 需要作品目录里有 offscreen.mjs：${rel(offEntry)} 不存在`, { hint: '补写 offscreen.mjs，或把 backend 改回页面后端' });
    } else if (fonts && !fonts.ok) {
      add('offscreen', 'info', '没有探测离屏入口：先按上面 fonts 一项生成本片字体子集');
    } else {
      const size = profile ? `${profile.width}x${profile.height}` : `${film.width}x${film.height}`;
      const fps = profile?.fps || film.fps;
      try {
        const res = await exec(process.execPath, [path.join(ROOT, 'engine/offscreen/cli.mjs'), 'probe', offEntry, '--size', size, '--fps', String(fps), '--json'],
          { cwd: ROOT, quiet: true, timeoutSec: 180, okCodes: [0, 1, 2, 3, 4], label: '离屏契约探测', sweep: false });
        const j = parseLast(res.stdout);
        if (res.code === 0 && j?.ok) {
          const ad = j.data?.adapter;
          const gpuName = [ad?.vendor, ad?.architecture].filter(Boolean).join(' ') || ad?.description || '未知';
          add('offscreen', 'pass', `离屏契约满足：build(ctx) → render(f)，TEXTS ${j.data.hasTexts ? '有' : '无'}（Dawn：${gpuName}）`, { hasTexts: !!j.data.hasTexts });
          if (j.data?.software) add('offscreen-gpu', softOk ? 'info' : 'env', `Dawn 落到了软件适配器（${gpuName}）`, softOk ? {} : { hint: '检查 NVIDIA 驱动与 Vulkan ICD（CI 可设 BEIMING_GPU=software-ok）' });
        } else if (res.code === 3) {
          add('offscreen', 'env', `离屏环境未就绪：${j?.error?.message || res.stderr.trim()}`);
        } else {
          add('offscreen', 'fail', `离屏契约不满足：${j?.error?.message || res.stderr.trim()}`);
        }
      } catch (e) { add('offscreen', e.exitCode === EXIT.TIMEOUT ? 'fail' : 'env', `离屏探测失败：${e.message}`); }
    }
  }

  // 网页画字的作品：打开页面隔几帧抽一次，查文字那一组（D 带网页叠层的也在这里）
  if (film.route !== 'b' && profile && !(fonts && !fonts.ok) && !checks.some(c => ['page', 'gpu', 'offscreen', 'offscreen-gpu'].includes(c.id) && c.status !== 'pass' && c.status !== 'info')) {
    const inputs = qaInputs({ film, runDir: film.dir, width: profile.width, height: profile.height, renderer: opts.renderer });
    if (inputs.pageDir) await words(o => pageTexts(exec, { filmFile: path.join(film.dir, 'film.json'), pageDir: inputs.pageDir, size: [profile.width, profile.height], profile, offscreen: inputs.offscreen, fps: profile.fps }, o));
  }

  // 闸门要求；新片先看需求和镜头说明写清楚没有
  if (usesFlow(film.raw)) {
    const missing = writtenProblems(film.dir, film.raw);
    add('written', missing.length ? 'warn' : 'pass', missing.length ? `需求和镜头说明还没写清楚，动态预演和工作版都出不了：${missing.map(m => `${m.where}：${m.why}`).join('；')}` : '需求和镜头说明都写了');
    add('gates', 'info', '这部片走看片流程：样张先给负责人看，小样和正式版各找人看一遍，提出的毛病都要有着落');
  } else add('gates', 'info', `人工交付模式（--delivery-mode review）的闸门；默认 automatic 不拦终渲：look ${film.gates.look === 'required' ? '必审' : '可选'}，animatic ${film.gates.animatic === 'required' ? '必审' : '可选'}，final 必审`);
  const worst = checks.some(c => c.status === 'fail') ? EXIT.CONTRACT : checks.some(c => c.status === 'env') ? EXIT.ENV : EXIT.OK;
  // 试渲没过的，原因直接写进第一行
  const why = checks.find(c => c.status === 'fail' && c.reason)?.message;
  const err = worst === EXIT.OK ? null : new FilmError(worst, worst === EXIT.CONTRACT ? 'check-failed' : 'check-env', worst === EXIT.CONTRACT ? `检查不通过：${why || checks.filter(c => c.status === 'fail').map(c => c.id).join('、')}` : `检查没做全（缺环境）：${checks.filter(c => c.status === 'env').map(c => c.id).join('、')}`, checks.find(c => c.hint && c.status === (worst === EXIT.CONTRACT ? 'fail' : 'env'))?.hint || null);
  const mark = { pass: '✓', fail: '✗', env: '…', warn: '!', info: '·' };
  const human = [`检查 ${film.relDir}（${film.routeInfo.brand}）`, ...checks.map(c => `  ${mark[c.status]} ${c.id.padEnd(14)} ${c.message}`)].join('\n');
  return { env: envelope({ command: 'film check', exitCode: worst, error: err, warnings, data: { film: film.relDir, route: film.route, checks, python: (await findPython()).versionString } }), human, exitCode: worst };
}
