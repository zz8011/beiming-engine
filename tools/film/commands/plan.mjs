// 北冥仓库 · film plan：开渲前估算整片耗时与磁盘（只读：不写作品目录、不建运行目录）。
//   A / C 页面渲染（默认非 webgpu 后端或显式 --renderer page）：转调渲染器 v2 的 node engine/render/video.mjs <页面> --plan --json（P04：按正式路数各试渲几帧、按正式参数试编码，
//         推算总时长、成片体积与渲染时要的磁盘；可用空间不够 1.5 倍余量时退出码 3）。画幅、帧率、路数与出片（build）同一口径。
//   A / C 离屏 WebGPU（backend = webgpu 默认或显式 --renderer offscreen，与 build 共用 resolveRenderer）：转调 engine/offscreen/cli.mjs render 试渲少量样本帧，
//         推算整片耗时、成片体积、所需磁盘与 GPU 适配器，与实际出片路径保持一致。
//   B 原生运行时没有估算接口：直接说明（用法错误），建议先出 --quality draft 的预演看耗时。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, FilmError } from '../lib/exit.mjs';
import { ROOT, rel } from '../lib/repo.mjs';
import { loadFilm, resolveRenderer } from '../lib/spec.mjs';
import { fontsCheck } from '../lib/fonts.mjs';
import { resolveProfile, framesAt } from '../lib/profiles.mjs';
import { exec } from '../lib/proc.mjs';
import { onInterrupt } from '../lib/session.mjs';
import { planPathtrace } from '../lib/pathtrace-steps.mjs';
import { envelope } from '../lib/output.mjs';

export const planSpec = {
  positionals: [{ name: '作品目录', describe: '作品目录，例如 films/my-film（相对当前目录）', required: true }],
  options: {
    '--profile': { type: 'string', arg: '<档位>', help: '按这个档位估算（默认 film.json 的 output.profile）' },
    '--workers': { type: 'int', arg: '<N>', min: 1, max: 32, help: '并行路数（默认 4，与 build 相同）' },
    '--renderer': { type: 'enum', values: ['page', 'offscreen'], arg: '<page|offscreen>', help: 'A、C 路线估算用谁渲：page 无头 Chrome；offscreen Node + Dawn（与 build 同一选择，backend = webgpu 默认 offscreen，其余默认 page）' },
    '--page': { type: 'string', arg: '<目录>', help: '页面目录（默认作品目录）' },
  },
};

export const PLAN_DOC = {
  summary: '开渲前估算整片耗时与磁盘（A / C 页面：video.mjs --plan；A / C 离屏 WebGPU：offscreen 试渲；D：threert-render 试渲；只读）',
  usage: ['beiming film plan <作品目录> [--profile <档位>] [--workers N] [--renderer <page|offscreen>] [--json]'],
  description: [
    '按出片同一口径（与 build 共用后端选择、档位的画幅与帧率、--workers 路数、离屏试渲或光追采样数）试渲少量样本帧，推算总耗时、成片体积与渲染时要的磁盘。',
    'A / C 路线中 backend = webgpu 默认经 engine/offscreen/cli.mjs render 试渲估算（不启动浏览器），其余默认走 video.mjs --plan；双实现作品可用 --renderer 显式切换。',
    '可用磁盘不够估算的 1.5 倍时退出码 3。不写作品目录、不建运行目录；试编码的临时文件放系统临时目录，结束即删。',
    'B 路线（原生运行时）没有估算接口：先出预演 beiming film animatic <作品目录> 看耗时。',
  ],
  examples: ['beiming film plan films/my-film', 'beiming film plan films/my-film --profile uhd-2160p24 --workers 8 --json'],
  exitCodes: { 0: '估算完成', 2: '用法错误（含 B 路线）', 3: '缺环境或磁盘不够', 4: '页面、离屏入口或光追场景契约不满足', 124: '超时', 130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理' },
};

const SOFTWARE_ADAPTER_RE = /swiftshader|llvmpipe|lavapipe|microsoft basic render|\bwarp\b/i;

function parseLastJson(stdout) {
  const s = String(stdout || '').trim();
  try { return JSON.parse(s); } catch { /* 退回取最后一行 */ }
  const line = s.split('\n').filter(Boolean).at(-1);
  try { return JSON.parse(line); } catch { return null; }
}

async function planOffscreen({ film, profile, frames, opts, warnings }) {
  const offEntry = path.join(film.dir, 'offscreen.mjs');
  if (!fs.existsSync(offEntry)) {
    throw new FilmError(
      EXIT.USAGE,
      'no-offscreen-entry',
      `离屏估算需要作品目录里有 offscreen.mjs：${rel(offEntry)} 不存在`,
      fs.existsSync(path.join(film.pageDir, 'index.html'))
        ? '补写 offscreen.mjs，或加 --renderer page 按页面渲染器估算'
        : '补写 offscreen.mjs，或用 beiming new a <名字> --backend webgpu 生成',
    );
  }
  const fonts = fontsCheck(film);
  if (fonts && !fonts.ok) throw new FilmError(fonts.exitCode, fonts.code, fonts.message, fonts.hint);
  const sampleFrames = Math.max(1, Math.min(8, frames));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'film-plan-offscreen-'));
  const undo = onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const planMp4 = path.join(tmp, 'plan.mp4');
  let res, sampleBytes = 0;
  try {
    const offArgs = [
      path.join(ROOT, 'engine/offscreen/cli.mjs'),
      'render', offEntry,
      '--out', planMp4,
      '--frames', `0:${sampleFrames}`,
      '--size', `${profile.width}x${profile.height}`,
      '--fps', String(profile.fps),
      '--mode', 'pro',
      '--frame-hashes', 'off',
      '--json',
    ];
    res = await exec(process.execPath, offArgs, {
      cwd: ROOT, quiet: true, timeoutSec: 600, stallSec: 300,
      okCodes: [0, 1, 2, 3, 4, 5, 124],
      label: '估算（offscreen render 试渲）',
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    });
    if (fs.existsSync(planMp4)) sampleBytes = fs.statSync(planMp4).size;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    undo();
  }
  const j = parseLastJson(res.stdout);
  if (!j) throw new FilmError(EXIT.RUN, 'plan-no-result', `离屏估算没有给出结果（退出码 ${res.code}）`, (res.stderr.trim().split('\n').at(-1) || '').slice(0, 300) || null);
  if (!j.ok) throw new FilmError(j.exitCode || res.code || EXIT.RUN, j.error?.code || 'plan-failed', `离屏估算失败：${j.error?.message || `退出码 ${j.exitCode || res.code}`}`, j.error?.hint || null);
  const d = j.data || {};
  const measuredFrames = Number(d.frames) > 0 ? Number(d.frames) : sampleFrames;
  const renderFps = Number(d.renderFps) > 0 ? Number(d.renderFps) : measuredFrames / Math.max(Number(d.seconds) || 1, 1e-6);
  const perLaneFrameMs = Math.max(1, Math.round(1000 / renderFps));
  const setupSeconds = Math.max(0, (Number(d.seconds) || 0) - measuredFrames / renderFps);
  const estSeconds = +(setupSeconds + (frames * perLaneFrameMs) / 1000).toFixed(1);
  const bytesPerFrame = sampleBytes / measuredFrames;
  const estOutputBytes = Math.round(bytesPerFrame * frames);
  const needBytes = Math.round(estOutputBytes * 2);
  let freeBytes = null;
  try { const st = fs.statfsSync(film.dir); freeBytes = Number(st.bavail) * Number(st.bsize); } catch { /* 平台不支持时略过 */ }
  if (freeBytes !== null && freeBytes < needBytes * 1.5) {
    throw new FilmError(EXIT.ENV, 'disk-low', `可用磁盘 ${(freeBytes / 2 ** 30).toFixed(1)} GB 小于估算所需的 1.5 倍（${((needBytes * 1.5) / 2 ** 30).toFixed(1)} GB）`, '清理旧运行目录或缓存后再出片');
  }
  const ad = d.adapter || {};
  const gpu = [ad.vendor, ad.architecture].filter(Boolean).join(' ') || ad.description || null;
  const software = SOFTWARE_ADAPTER_RE.test(`${ad.vendor || ''} ${ad.description || ''}`);
  const p = {
    frames, lanes: 1, sampleFrames: measuredFrames, perLaneFrameMs, bytesPerFrame: Math.round(bytesPerFrame),
    estSeconds, estOutputBytes, needBytes, freeBytes,
    gpu, software, renderer: 'offscreen', encoder: d.encoder || null, mode: d.mode || 'pro',
  };
  const MB = b => (b == null ? '?' : `${(b / 2 ** 20).toFixed(0)} MB`);
  const human = [
    `估算 ${film.relDir}（离屏 WebGPU · 档位 ${profile.id} ${profile.width}×${profile.height}@${profile.fps}，${p.frames} 帧，试渲 ${measuredFrames} 帧，${p.mode} / ${p.encoder || 'x264'}）`,
    `  每帧约 ${p.perLaneFrameMs} ms（含读回与编码）→ 整片约 ${p.estSeconds} 秒`,
    `  成片约 ${MB(p.estOutputBytes)}，渲染时要 ${MB(p.needBytes)} 磁盘${p.freeBytes != null ? `（可用 ${(p.freeBytes / 2 ** 30).toFixed(1)} GB）` : ''}`,
    `  GPU：${p.gpu || '未知'}${p.software ? '（软件适配器：正式出片 --gpu required 时退出码 3）' : ''}`,
    `  出片：beiming film build ${film.relDir}${opts.profile ? ` --profile ${profile.id}` : ''}${opts.renderer ? ` --renderer ${opts.renderer}` : ''}`,
  ].join('\n');
  return {
    env: envelope({
      command: 'film plan',
      warnings: [...warnings, ...(j.warnings || [])],
      data: { film: film.relDir, route: film.route, profile: profile.id, frames, workers: 1, renderer: 'offscreen', plan: p, entry: rel(offEntry) },
    }),
    human,
  };
}

export async function planCommand(opts, positionals) {
  const film = loadFilm(positionals[0], { page: opts.page ? path.resolve(opts.page) : null });
  const renderer = resolveRenderer(film, opts.renderer);
  if (renderer === 'native') throw new FilmError(EXIT.USAGE, 'plan-native', 'B 路线的原生运行时没有估算接口', `先出预演看耗时：beiming film animatic ${film.relDir}`);
  const warnings = [...film.warnings];
  const profile = resolveProfile(film, { override: opts.profile || null }, warnings);
  const frames = framesAt(film, profile.fps, warnings);
  if (renderer === 'pathtrace') {
    const r = await planPathtrace({ film, profile, frames, exec, onInterrupt });
    warnings.push(...r.warnings);
    const p = r.plan;
    const MB = b => (b == null ? '?' : `${(b / 2 ** 20).toFixed(0)} MB`);
    const human = [
      `估算 ${film.relDir}（D 光追 · 档位 ${profile.id} ${profile.width}×${profile.height}@${profile.fps}，${p.frames} 帧，preset=${p.preset}，基准 ${p.baseSpp} SPP）`,
      `  每帧约 ${p.perLaneFrameMs} ms → 整片约 ${p.estSeconds} 秒`,
      `  成片约 ${MB(p.estOutputBytes)}，渲染时要 ${MB(p.needBytes)} 磁盘${p.freeBytes != null ? `（可用 ${(p.freeBytes / 2 ** 30).toFixed(1)} GB）` : ''}`,
      `  GPU：${p.gpu || '未知'}${p.software ? '（软件渲染：正式出片 --gpu required 时退出码 3）' : ''}`,
      `  出片：beiming film build ${film.relDir}${opts.profile ? ` --profile ${profile.id}` : ''}`,
    ].join('\n');
    return { env: envelope({ command: 'film plan', warnings, data: { film: film.relDir, route: film.route, profile: profile.id, frames, workers: 1, renderer, plan: p } }), human };
  }
  if (renderer === 'offscreen') {
    return planOffscreen({ film, profile, frames, opts, warnings });
  }
  if (!fs.existsSync(path.join(film.pageDir, 'index.html'))) {
    throw new FilmError(
      EXIT.USAGE,
      'page-missing',
      `页面目录 ${rel(film.pageDir)} 下没有 index.html`,
      film.pageDir === film.dir ? '页面型作品（A / C）要有 index.html；若按离屏渲染估算可加 --renderer offscreen' : '检查 --page 或 film.json 的 page',
    );
  }
  const workers = opts.workers || 4;
  const args = [path.join(ROOT, 'engine/render/video.mjs'), film.pageDir, '--plan', '--json', '--size', `${profile.width}x${profile.height}`, '--fps', String(profile.fps), '--workers', String(workers)];
  // 档位换了帧率时 video.mjs 拿作品目录 film.json 的帧数核对必然不符（与 build 同一处理，见 engine/render/build.mjs 的 videoArgs）
  if (profile.fps !== film.fps) args.push('--any-fps');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'film-plan-'));
  const undo = onInterrupt(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let res;
  try {
    // --plan 的试编码临时文件放在 --out 所在目录：指到这次的临时目录，作品目录里不留东西
    res = await exec(process.execPath, [...args, '--out', path.join(tmp, 'plan.mp4')], {
      cwd: ROOT, quiet: true, timeoutSec: 600, stallSec: 300, okCodes: [0, 1, 2, 3, 4, 5, 124], label: '估算（video.mjs --plan）',
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); undo(); }
  let j = null;
  try { j = JSON.parse(res.stdout); } catch { /* 下面按失败处理 */ }
  if (!j) throw new FilmError(EXIT.RUN, 'plan-no-result', `video.mjs --plan 没有给出结果（退出码 ${res.code}）`, (res.stderr.trim().split('\n').at(-1) || '').slice(0, 300) || null);
  if (!j.ok) throw new FilmError(j.exitCode || EXIT.RUN, j.error?.code || 'plan-failed', `估算失败：${j.error?.message || `退出码 ${j.exitCode}`}`, j.error?.hint || null);
  const p = j.data?.plan || {};
  if (p.frames !== frames) warnings.push({ code: 'plan-frames', message: `估算按页面算出 ${p.frames} 帧，作品描述按档位是 ${frames} 帧：先跑 beiming film check ${film.relDir}` });
  const MB = b => (b == null ? '?' : `${(b / 2 ** 20).toFixed(0)} MB`);
  const human = [
    `估算 ${film.relDir}（档位 ${profile.id} ${profile.width}×${profile.height}@${profile.fps}，${p.frames} 帧，${p.lanes} 路）`,
    `  每路每帧约 ${p.perLaneFrameMs} ms（含几路争用、截图与编码）→ 整片约 ${p.estSeconds} 秒`,
    `  成片约 ${MB(p.estOutputBytes)}，渲染时要 ${MB(p.needBytes)} 磁盘${p.freeBytes != null ? `（可用 ${(p.freeBytes / 2 ** 30).toFixed(1)} GB）` : ''}`,
    `  GPU：${p.gpu || '未知'}${p.software ? '（软件渲染：正式出片会慢 5–15 倍，--gpu required 时退出码 3）' : ''}`,
    `  出片：beiming film build ${film.relDir}${opts.profile ? ` --profile ${profile.id}` : ''}${opts.renderer ? ` --renderer ${opts.renderer}` : ''}${opts.workers ? ` --workers ${workers}` : ''}`,
  ].join('\n');
  return { env: envelope({ command: 'film plan', warnings: [...warnings, ...(j.warnings || [])], data: { film: film.relDir, route: film.route, profile: profile.id, frames, workers, renderer, plan: p, page: rel(film.pageDir) } }), human };
}
