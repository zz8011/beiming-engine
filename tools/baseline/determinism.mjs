#!/usr/bin/env node
// 北冥仓库 · 确定性检查：同一部作品用「新页面单帧」「乱序」「从头顺序」三种方式渲同一批帧，像素哈希必须完全一致。
// 只有通过它，video.mjs 的多 worker 分段出片才等同单进程顺序出片（分段边界、切点处不会跳相位）。另做静态扫描。
//   node tools/baseline/determinism.mjs <作品目录> [选项]        例：node tools/baseline/determinism.mjs . --seams --workers 4
//   node tools/baseline/determinism.mjs --template a|c [选项]    检查路线模版（按 new-film 的规则临时实例化，结束即删）
//   node tools/baseline/determinism.mjs --scan-only [--path <目录>]…   只做静态扫描
// 命令约定（参数、--help、--json 信封、退出码、信号收尾）用 core/foundation/cli.mjs（docs/CLI.md）。
import { readFilmDocument } from '../../core/foundation/film-json.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCommand, runCli, isMain } from '../../core/foundation/cli.mjs';
import { CliError, EXIT, codeFor, usage, log, setQuiet, bindCleanups, echoWarnings, parseSize, sha256File, displayPath } from './lib/cli.mjs';
import { runWorker, materializeTemplate, noBrowserHint } from './lib/capture.mjs';
import { decodePNG, encodePNG } from './lib/png.mjs';
import { compareImages, diffHeatmap } from '../../core/verify/pixel.mjs';
import { scanFiles, listFiles, defaultTargets, loadAllow } from '../../engine/production/determinism-scan.mjs';
import { runId, headCommit, dirtyPixelPaths } from './lib/git.mjs';
import { osKey, platformKey, deviceSlug } from './lib/platform.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ALLOW = path.join(ROOT, 'tools/baseline/determinism-allow.json');
const TEMPLATES = { a: 'routes/a-webgl/template', c: 'routes/c-style/template' };

const rel = p => displayPath(ROOT, p);
const ints = (list, name) => list.map(v => {
  if (!/^\d+$/.test(v)) throw usage(`${name} 只能写非负整数帧号，现在有 ${JSON.stringify(v)}`);
  return Number(v);
});
function mulberry(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function readFilm(dir) { try { return readFilmDocument(path.join(dir, 'film.json')).value; } catch { return null; } }
// 切点（帧号）：film.json v2 的 shots[].in；v1 的 cuts；仓库根目录（《北冥》样片，没有 film.json）读 tools/baseline/sets.json 的镜头表标注
function filmCuts(film, dir, fps) {
  if (Array.isArray(film?.shots)) return film.shots.map(s => s.in).filter(v => Number.isInteger(v) && v > 0);
  if (Array.isArray(film?.cuts)) return film.cuts.filter(Number.isInteger);
  if (path.resolve(dir) === ROOT) {
    try {
      const shots = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/baseline/sets.json'), 'utf8')).annotations?.film?.shots || [];
      return shots.map(([, from]) => Math.round(from * fps)).filter(f => f > 0);
    } catch { return []; }
  }
  return [];
}

function scanTargets(dir, template = null) {
  if (template) return [TEMPLATES[template], 'engine'];
  const r = rel(dir);
  if (r) return [r, 'engine'];
  const targets = [];
  if (fs.existsSync(path.join(ROOT, 'films/beiming-10s/src'))) targets.push('films/beiming-10s/src');
  targets.push('src', 'engine');
  return targets;
}

const slug = (s, fallback) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || fallback;

function rgbaSha256(px, width, height) {
  return createHash('sha256').update(`RGBA8 ${width}x${height}\n`).update(px).digest('hex');
}

function rgbaToRgb(px, width, height) {
  const rgb = Buffer.allocUnsafe(width * height * 3);
  for (let i = 0, p = 0, q = 0, n = width * height; i < n; i++, p += 4, q += 3) {
    rgb[q] = px[p]; rgb[q + 1] = px[p + 1]; rgb[q + 2] = px[p + 2];
  }
  return { width, height, rgb };
}

function compareRgbaImages(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    return { identical: false, sizeMismatch: true, sizeA: [a.width, a.height], sizeB: [b.width, b.height] };
  }
  const rgbStats = compareImages(rgbaToRgb(a.rgba, a.width, a.height), rgbaToRgb(b.rgba, b.width, b.height));
  const A = a.rgba, B = b.rgba, n = a.width * a.height;
  let differing = 0, above1 = 0, above2 = 0, maxDiff = 0, sse = 0;
  let alphaDiffering = 0, alphaMaxDiff = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const dr = A[p] - B[p], dg = A[p + 1] - B[p + 1], db = A[p + 2] - B[p + 2], da = A[p + 3] - B[p + 3];
    if (dr === 0 && dg === 0 && db === 0 && da === 0) continue;
    const ad = Math.abs(da);
    if (ad > 0) {
      alphaDiffering++;
      if (ad > alphaMaxDiff) alphaMaxDiff = ad;
    }
    const m = Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db), ad);
    differing++;
    if (m > 1) above1++;
    if (m > 2) above2++;
    if (m > maxDiff) maxDiff = m;
    sse += dr * dr + dg * dg + db * db + da * da;
  }
  if (!alphaDiffering) return { ...rgbStats, alphaDiffering: 0, alphaMaxDiff: 0 };
  const mse = sse / (n * 4);
  return {
    identical: false, pixels: n, differing,
    fracDiffer: differing / n, fracAbove1: above1 / n, fracAbove2: above2 / n, maxDiff,
    alphaDiffering, alphaMaxDiff,
    psnr: Math.round(10 * Math.log10((255 * 255) / mse) * 1000) / 1000,
    ssim: rgbStats.ssim, ssimRGB: rgbStats.ssimRGB,
  };
}

function diffRgbaHeatmap(a, b, { gain = 8 } = {}) {
  const w = Math.min(a.width, b.width), h = Math.min(a.height, b.height);
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const pa = (y * a.width + x) * 4, pb = (y * b.width + x) * 4, o = (y * w + x) * 3;
      const rgbDiff = Math.max(Math.abs(a.rgba[pa] - b.rgba[pb]), Math.abs(a.rgba[pa + 1] - b.rgba[pb + 1]), Math.abs(a.rgba[pa + 2] - b.rgba[pb + 2]));
      const alphaDiff = Math.abs(a.rgba[pa + 3] - b.rgba[pb + 3]);
      const m = Math.max(rgbDiff, alphaDiff);
      if (m === 0) {
        const l = (b.rgba[pb] * 0.2126 + b.rgba[pb + 1] * 0.7152 + b.rgba[pb + 2] * 0.0722) * 0.28;
        out[o] = out[o + 1] = out[o + 2] = l;
      } else if (rgbDiff > 0) {
        const v = Math.min(1, (m * gain) / 255);
        out[o] = 255; out[o + 1] = Math.round(235 * (1 - v)); out[o + 2] = Math.round(60 * (1 - v));
      } else {
        // 仅 alpha 差异时用青蓝系高亮，避免透明黑与不透明黑在 RGB 热图中隐身
        const v = Math.min(1, (alphaDiff * gain) / 255);
        out[o] = Math.round(60 * (1 - v)); out[o + 1] = Math.round(235 * (1 - v * 0.5)); out[o + 2] = 255;
      }
    }
  }
  return { width: w, height: h, rgb: out };
}

function selectSamples({ film, dir, fps, N, W, seed, opts }) {
  const selectors = opts.seams || opts.cuts.length || opts.random != null || opts.frames.length;
  const pick = new Map();   // 帧 → 理由
  const add = (f, why) => { if (f >= 0 && f < N) pick.set(f, pick.has(f) ? `${pick.get(f)}、${why}` : why); };
  const per = Math.ceil(N / W);
  if (!selectors || opts.seams) for (let k = 1; k < W; k++) { const a = k * per; if (a < N) [a - 1, a, a + 1].forEach(f => add(f, `第 ${k} 段边界（${a}）`)); }
  let cuts = ints(opts.cuts, '--cuts');
  if (!selectors || (opts.seams && !opts.cuts.length)) cuts = filmCuts(film, dir, fps);
  for (const c of cuts) [c - 1, c, c + 1].forEach(f => add(f, `切点 ${c}`));
  const nRandom = opts.random ?? (selectors ? 0 : 5);
  const R = mulberry(seed);
  for (let i = 0, guard = 0; i < nRandom && guard < 1000; guard++) { const f = Math.floor(R() * N); if (!pick.has(f)) { add(f, '随机'); i++; } }
  for (const f of ints(opts.frames, '--frames')) { if (f >= N) throw usage(`--frames 里的 ${f} 超出作品帧数 ${N}`); add(f, '指定'); }
  if (!selectors) { add(0, '首帧'); add(N - 1, '尾帧'); }
  const warnings = [];
  if ((!selectors || opts.seams) && !cuts.length && !opts.cuts.length) warnings.push('没找到切点信息（作品 film.json 没有 shots[].in 或 cuts），没有查切点；可用 --cuts 指定');
  const frames = [...pick.keys()].sort((a, b) => a - b);
  if (!frames.length) throw usage('没有取到任何帧（检查 --frames / --cuts 是否超出作品帧数）');
  log(`取样 ${frames.length} 帧（共 ${N} 帧）：${frames.join(' ')}`);
  return { pick, per, frames, warnings };
}

function buildRows({ frames, fps, pick, outDir, hashesFor, pairImages }) {
  const rows = [];
  fs.mkdirSync(path.join(outDir, 'diff'), { recursive: true });
  for (const f of frames) {
    const hashes = hashesFor(f);
    const same = Boolean(hashes.fresh) && Object.values(hashes).every(h => h === hashes.fresh);
    const row = { f, t: f / fps, why: pick.get(f), status: same ? 'same' : 'differs', hashes };
    if (!same) {
      const pair = pairImages(f);
      if (pair) {
        const [A, C] = pair;
        const isRgba = Boolean(A?.rgba && C?.rgba);
        row.stats = isRgba ? compareRgbaImages(A, C) : compareImages(A, C);
        if (!row.stats.identical && !row.stats.sizeMismatch) {
          const name = `f${String(f).padStart(5, '0')}-fresh-vs-sequential.png`;
          fs.writeFileSync(path.join(outDir, 'diff', name), encodePNG(isRgba ? diffRgbaHeatmap(A, C) : diffHeatmap(A, C)));
          row.diff = `diff/${name}`;
        }
      }
      row.differs = Object.entries(hashes).filter(([, h]) => h !== hashes.sequential).map(([k]) => k);
    }
    rows.push(row);
  }
  return rows;
}

function finishReport({ outDir, label, reportDir, query, size, fps, DUR, N, W, per, seed, envInfo, modes, rows, scan, warnings, cleanupDirs = [], msg }) {
  const bad = rows.filter(r => r.status !== 'same');
  const report = {
    schemaVersion: 1, kind: 'determinism', film: label, dir: reportDir, query,
    size, fps, DUR, frames: N, workers: W, segmentLength: per, seed,
    ...envInfo,
    source: { commit: headCommit(ROOT).sha, dirty: dirtyPixelPaths(ROOT).length > 0 },
    modes, samples: rows.length, ok: !bad.length && !(scan?.errors.length),
    rows, scan: scan && { files: scan.files, findings: scan.findings.length, allowed: scan.allowedCount, errors: scan.errors },
    warnings,
  };
  const rp = path.join(outDir, 'report.json');
  fs.writeFileSync(rp, JSON.stringify(report, null, 1) + '\n');
  if (!bad.length) for (const d of cleanupDirs) fs.rmSync(path.join(outDir, d), { recursive: true, force: true });
  if (bad.length) {
    log(msg.badHeader(bad.length, rows.length));
    for (const r of bad.slice(0, 12)) {
      log(`  ✗ 第 ${r.f} 帧（${r.why}）：${r.differs?.join('、') || '?'} 与顺序渲染不同${r.stats ? `，差 >1 级像素 ${(r.stats.fracAbove1 * 100).toFixed(3)}%，最大差 ${r.stats.maxDiff}` : ''}${r.diff ? ` · 热图 ${rel(path.join(outDir, r.diff))}` : ''}`);
    }
  } else log(msg.okLine(rows.length));
  const outputs = [{ path: rel(rp), sha256: sha256File(rp), kind: 'determinism-report' }];
  if (bad.length) {
    return {
      exitCode: EXIT.CONTRACT, outputs, warnings, runJson: rel(rp), data: { ok: false, bad: bad.map(r => r.f) },
      error: { code: 'contract.nondeterministic', message: msg.badErr(bad), hint: msg.badHint },
    };
  }
  if (scan?.errors.length) {
    return {
      exitCode: EXIT.CONTRACT, outputs, warnings, runJson: rel(rp), data: { ok: false, scanErrors: scan.errors.length },
      error: { code: 'contract.nondeterministic-api', message: `渲染逐像素一致，但静态扫描有 ${scan.errors.length} 处不确定的 API`, hint: msg.scanHint },
    };
  }
  return { outputs, warnings, runJson: rel(rp), data: { ok: true, frames: rows.length } };
}

function doScan(paths) {
  const files = listFiles(ROOT, paths);
  const r = scanFiles(ROOT, files, loadAllow(ALLOW));
  log(`静态扫描：${r.files} 个文件，${r.findings.length} 处命中，其中 ${r.allowedCount} 处已登记或行内豁免，${r.errors.length} 处违规`);
  for (const e of r.errors.slice(0, 20)) log(`  ✗ ${e.file}:${e.line}:${e.col} ${e.api} · ${e.text}`);
  return { paths, ...r };
}

async function main(opts, positionals) {
  if (opts.scanOnly) {
    if (positionals.length || opts.template) throw usage('--scan-only 不接受作品目录或 --template；用 --path 指定范围');
    const scan = doScan(opts.path.length ? opts.path : defaultTargets(ROOT));
    return scan.errors.length
      ? { exitCode: EXIT.CONTRACT, data: { scan }, error: { code: 'contract.nondeterministic-api', message: `${scan.errors.length} 处用了不确定的 API`, hint: '改成由 t 与固定种子算出；只用于计时的写法在同一行加 // determinism-ok: <理由>' } }
      : { data: { scan } };
  }
  if (opts.path.length) throw usage('--path 只配合 --scan-only 使用');
  if (!!positionals[0] === !!opts.template) throw usage('要么给作品目录，要么给 --template a|c（二选一）');
  if (opts.template && !TEMPLATES[opts.template]) throw usage(`--template 只能是 ${Object.keys(TEMPLATES).join(' | ')}`);
  const gpu = opts.gpu || 'required';   // 取值由命令约定库按 choices 校验
  const W = opts.workers ?? 4;
  if (!(W >= 1 && W <= 64)) throw usage('--workers 要在 1–64 之间');
  if (opts.random != null && !(opts.random >= 0 && opts.random <= 50)) throw usage('--random 要在 0–50 之间');
  const jobs = opts.jobs ?? 2, frameTimeoutMs = Math.round((opts.frameTimeout ?? 60) * 1000), seed = opts.seed ?? 1;

  // 页面目录
  let dir, label, tpl = null;
  if (opts.template) {
    tpl = materializeTemplate(ROOT, TEMPLATES[opts.template], { NAME: `det-${opts.template}`, TITLE: opts.template === 'a' ? 'AI 2026' : '概念样片' }, `det-${opts.template}`);
    dir = tpl.dir; label = `模版 ${TEMPLATES[opts.template]}`;
  } else {
    dir = path.resolve(positionals[0]);
    const r = path.relative(ROOT, dir);
    const hasIndex = fs.existsSync(path.join(dir, 'index.html'));
    const hasOffscreen = fs.existsSync(path.join(dir, 'offscreen.mjs'));
    if (r.startsWith('..') || path.isAbsolute(r) || (!hasIndex && !hasOffscreen)) {
      throw usage(`找不到作品入口：${positionals[0]}/index.html（或 offscreen.mjs；作品目录要在仓库内）`);
    }
    if (opts.renderer === 'page' && !hasIndex) throw usage(`--renderer page 要求存在 ${positionals[0]}/index.html`);
    if (opts.renderer === 'offscreen' && !hasOffscreen) throw usage(`--renderer offscreen 要求存在 ${positionals[0]}/offscreen.mjs`);
    label = r ? `作品 ${r.split(path.sep).join('/')}` : '《北冥》样片（仓库根目录）';
  }
  try {
    const film = readFilm(dir);
    const hasIndex = fs.existsSync(path.join(dir, 'index.html'));
    const hasOffscreen = fs.existsSync(path.join(dir, 'offscreen.mjs'));
    const useOffscreen = !opts.template && (opts.renderer === 'offscreen' || (!opts.renderer && hasOffscreen && (!hasIndex || film?.backend === 'webgpu')));
    const size = opts.size ? parseSize(opts.size) : Array.isArray(film?.size) ? film.size : film?.output ? [film.output.width, film.output.height] : [1920, 1040];
    const fps = opts.fps ?? film?.fps ?? film?.output?.fps ?? 24;
    const id = runId(ROOT);
    const outDir = opts.out ? path.resolve(opts.out) : path.join(ROOT, 'out/determinism', id);
    fs.mkdirSync(outDir, { recursive: true });

    if (useOffscreen) {
      return await runOffscreenDeterminism({ dir, label, film, size, fps, W, seed, gpu, opts, outDir });
    }
    const base = { tree: ROOT, dir, pageId: 'film', query: opts.query || '', w: size[0], h: size[1], clip: null, fps, gpu, frameTimeoutMs };

    // 先开一次页面拿 DUR（同时验证页面能打开、渲染器不是软件光栅）
    log(`${label}：${size.join('x')} @ ${fps} fps，${W} 段`);
    const probe = await runWorker({ ...base, groupId: 'probe', times: { frames: [0] }, outDir: path.join(outDir, 'probe'), resultFile: path.join(outDir, '.work', 'probe.json'), order: 'asc' }, { log, prefix: '  [探测] ', timeoutMs: 240000 });
    if (probe.exitCode) failWorker(probe, '打开页面');
    const DUR = probe.result.DUR, N = Math.round(DUR * fps), renderer = probe.result.renderer;
    if (N < 2) throw new CliError('contract.too-short', `作品只有 ${N} 帧，没法做确定性检查`, { exitCode: EXIT.CONTRACT });

    // 取样
    const { pick, per, frames, warnings } = selectSamples({ film, dir, fps, N, W, seed, opts });

    // 三种方式
    const work = path.join(outDir, '.work');
    const run = (mode, extra) => runWorker({ ...base, groupId: mode, outDir: path.join(outDir, mode), resultFile: path.join(work, `${mode}.json`), ...extra }, { log, prefix: `  [${mode}] `, timeoutMs: 200000 + (frames.at(-1) + frames.length + 4) * frameTimeoutMs });
    log('① 新页面单帧（每帧一个全新浏览器）');
    const fresh = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(jobs, frames.length) }, async () => {
      while (next < frames.length) {
        const f = frames[next++];
        const r = await runWorker({ ...base, groupId: `fresh-${f}`, times: { frames: [f] }, outDir: path.join(outDir, 'fresh'), resultFile: path.join(work, `fresh-${f}.json`), order: 'asc' }, { log, prefix: `  [fresh ${f}] `, timeoutMs: 240000 });
        if (r.exitCode) failWorker(r, `新页面渲第 ${f} 帧`);
        fresh.set(f, r.result.frames[0]);
      }
    }));
    log('② 同一页面乱序');
    const sh = await run('shuffled', { times: { frames }, order: `shuffle:${seed}` });
    if (sh.exitCode) failWorker(sh, '乱序渲染');
    log(`③ 同一页面从第 0 帧顺序渲到第 ${frames.at(-1)} 帧`);
    const sq = await run('sequential', { times: { frames }, order: 'asc', sequential: { from: 0 } });
    if (sq.exitCode) failWorker(sq, '顺序渲染');
    fs.rmSync(work, { recursive: true, force: true });

    const byF = r => new Map(r.result.frames.map(x => [x.f, x]));
    const S = byF(sh), Q = byF(sq);
    const rows = buildRows({
      frames, fps, pick, outDir,
      hashesFor: f => ({ fresh: fresh.get(f)?.pixelSha256 ?? null, shuffled: S.get(f)?.pixelSha256 ?? null, sequential: Q.get(f)?.pixelSha256 ?? null }),
      pairImages: f => {
        const a = fresh.get(f), c = Q.get(f);
        return a && c ? [decodePNG(fs.readFileSync(a.file)), decodePNG(fs.readFileSync(c.file))] : null;
      },
    });
    const scan = opts.noScan ? null : doScan(scanTargets(dir, tpl ? opts.template : null));
    return finishReport({
      outDir, label, reportDir: tpl ? TEMPLATES[opts.template] : rel(dir) || '.', query: base.query,
      size, fps, DUR, N, W, per, seed,
      envInfo: { platformKey: platformKey(renderer), device: deviceSlug(renderer), renderer, browser: probe.result.browserVersion },
      modes: ['fresh', 'shuffled', 'sequential'], rows, scan, warnings,
      cleanupDirs: ['fresh', 'shuffled', 'sequential', 'probe'],
      msg: {
        badHeader: (n, total) => `不确定：${n}/${total} 帧三种方式结果不同`,
        okLine: total => `通过：${total} 帧在新页面、乱序、顺序三种方式下逐像素一致`,
        badErr: bad => `${bad.length} 帧三种渲染方式结果不同（第 ${bad.map(r => r.f).join('、')} 帧）`,
        badHint: 'render(t) 里有累计状态、未设种子的随机或依赖上一帧的东西：改成只由 t 算出；修好之前出片用 --workers 1',
        scanHint: '改成由 t 与固定种子算出；只用于计时的写法在同一行加 // determinism-ok: <理由>',
      },
    });
  } finally {
    tpl?.remove();
  }
}

function failWorker(r, what) {
  const e = r.result?.error || {};
  const exitCode = [EXIT.ENV, EXIT.CONTRACT, EXIT.TIMEOUT].includes(r.exitCode) ? r.exitCode : EXIT.FAIL;
  const defaultHint = e.code === 'software-fallback' ? '检查 BEIMING_ANGLE；有意用软件渲染时加 --gpu software-ok'
    : e.code === 'no-browser' ? noBrowserHint
      : '先用 node engine/render/still.mjs <目录> <t> 单独渲一帧看页面报错';
  throw new CliError(codeFor(exitCode, e.code || 'render-failed'), `${what}失败：${e.message || r.stderrTail.trim().split('\n').slice(-2).join(' / ')}`, {
    hint: exitCode === EXIT.ENV ? (e.hint || defaultHint) : defaultHint, exitCode,
  });
}

async function runOffscreenDeterminism({ dir, label, film, size, fps, W, seed, gpu, opts, outDir }) {
  const { loadGpu, toOffscreenCliError = (e) => e } = await import('../../engine/offscreen/load.mjs');
  const { createHost } = await import('../../core/backends/webgpu/host.mjs');
  const { renderFrames } = await import('../../engine/offscreen/frames.mjs');
  const entry = path.join(dir, 'offscreen.mjs');
  const query = opts.query || '';
  let loadedGpu, ownerHost;
  try {
    loadedGpu = await loadGpu();
    ownerHost = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, query });
  } catch (rawErr) {
    const e = toOffscreenCliError(rawErr);
    const isEnv = String(e?.code || '').startsWith('env.') || e?.exitCode === EXIT.ENV;
    throw new CliError(isEnv ? codeFor(EXIT.ENV, 'offscreen-env') : codeFor(EXIT.FAIL, 'offscreen-init'), `离屏宿主启动失败：${e.message}`, { hint: e.hint || null, exitCode: isEnv ? EXIT.ENV : EXIT.FAIL });
  }
  try {
    const info = ownerHost.device.adapterInfo ?? {};
    const rendererStr = `Dawn WebGPU (${[info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || 'unknown'})`;
    const isSoft = /swiftshader|llvmpipe|lavapipe/i.test(rendererStr);
    if (isSoft && gpu === 'required') {
      throw new CliError(codeFor(EXIT.ENV, 'software-fallback'), `Dawn 落到了软件适配器：${rendererStr}`, { hint: '检查 Vulkan / Metal 驱动；CI 冒烟时加 --gpu any 或 software-ok', exitCode: EXIT.ENV });
    }
    const probeWork = await ownerHost.load(entry);
    const N = film?.output?.frameCount ?? (typeof probeWork.dur === 'number' ? Math.round(probeWork.dur * fps) : (typeof probeWork.__module?.DUR === 'number' ? Math.round(probeWork.__module.DUR * fps) : 0));
    if (N < 2) throw new CliError('contract.too-short', `作品只有 ${N} 帧，没法做确定性检查`, { exitCode: EXIT.CONTRACT });
    const DUR = N / fps;
    log(`${label}（离屏 Dawn）：${size.join('x')} @ ${fps} fps，${W} 段`);

    const { pick, per, frames, warnings } = selectSamples({ film, dir, fps, N, W, seed, opts });

    const rgbaOf = px => ({ width: size[0], height: size[1], rgba: Uint8Array.from(px) });
    const hashOf = px => rgbaSha256(px, size[0], size[1]);
    const wantSet = new Set(frames);

    log('① 新宿主单帧（每帧新建独立 Host）');
    const freshImg = new Map(), freshHash = new Map();
    for (const f of frames) {
      const h = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, device: ownerHost.device, query });
      try {
        const w = await h.load(entry);
        const img = rgbaOf(await h.renderFrame(w, f));
        freshImg.set(f, img);
        freshHash.set(f, hashOf(img.rgba));
      } finally { h.dispose(); }
    }

    log('② 同一宿主乱序');
    const shufOrder = [...frames];
    const Rsh = mulberry(seed ^ 0x9e3779b9);
    for (let i = shufOrder.length - 1; i > 0; i--) { const j = Math.floor(Rsh() * (i + 1)); [shufOrder[i], shufOrder[j]] = [shufOrder[j], shufOrder[i]]; }
    const shufHash = new Map();
    {
      const h = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, device: ownerHost.device, query });
      try {
        const w = await h.load(entry);
        for (const f of shufOrder) shufHash.set(f, hashOf(await h.renderFrame(w, f)));
      } finally { h.dispose(); }
    }

    log(`③ 同一宿主从第 0 帧流水线（inflight=3）顺序渲到第 ${frames.at(-1)} 帧`);
    const seqImg = new Map(), seqHash = new Map();
    {
      const h = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, device: ownerHost.device, query });
      try {
        const w = await h.load(entry);
        await renderFrames({
          host: h, work: w, from: 0, to: frames.at(-1) + 1, inflight: 3,
          onFrame: (f, px) => {
            if (wantSet.has(f)) {
              const img = rgbaOf(px);
              seqImg.set(f, img);
              seqHash.set(f, hashOf(img.rgba));
            }
          },
        });
      } finally { h.dispose(); }
    }

    log('④ 同卡双宿主并发');
    const concHash = new Map();
    {
      const hA = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, device: ownerHost.device, query });
      const hB = await createHost({ gpu: loadedGpu, width: size[0], height: size[1], fps, device: ownerHost.device, query });
      try {
        const [wA, wB] = await Promise.all([hA.load(entry), hB.load(entry)]);
        const runOne = async (h, w) => {
          const map = new Map();
          for (const f of frames) map.set(f, hashOf(await h.renderFrame(w, f)));
          return map;
        };
        const [mA, mB] = await Promise.all([runOne(hA, wA), runOne(hB, wB)]);
        for (const f of frames) concHash.set(f, mA.get(f) === mB.get(f) ? mA.get(f) : `mismatch:${mA.get(f)}!=${mB.get(f)}`);
      } finally { hB.dispose(); hA.dispose(); }
    }

    const rows = buildRows({
      frames, fps, pick, outDir,
      hashesFor: f => ({ fresh: freshHash.get(f) ?? null, shuffled: shufHash.get(f) ?? null, sequential: seqHash.get(f) ?? null, concurrent: concHash.get(f) ?? null }),
      pairImages: f => (freshImg.has(f) && seqImg.has(f) ? [freshImg.get(f), seqImg.get(f)] : null),
    });
    const scan = opts.noScan ? null : doScan(scanTargets(dir));
    return finishReport({
      outDir, label, reportDir: rel(dir) || '.', query,
      size, fps, DUR, N, W, per, seed,
      envInfo: {
        platformKey: `offscreen-${osKey()}-${slug(info.vendor, 'gpu')}`,
        device: slug([info.vendor, info.architecture].filter(Boolean).join(' '), 'dawn'),
        renderer: rendererStr,
        browser: null,
      },
      modes: ['fresh', 'shuffled', 'sequential', 'concurrent'], rows, scan, warnings,
      msg: {
        badHeader: (n, total) => `不确定：${n}/${total} 帧四路离屏方式结果不同`,
        okLine: total => `通过：${total} 帧在新宿主、乱序、顺序流水线、同卡并发四路下逐像素一致`,
        badErr: bad => `${bad.length} 帧离屏渲染方式结果不同（第 ${bad.map(r => r.f).join('、')} 帧）`,
        badHint: 'render(f) 里有累计状态、未设种子的随机或依赖上一帧的东西：改成只由整数帧号 f 算出',
        scanHint: '改成由 f 与固定种子算出；只用于计时的写法在同一行加 // determinism-ok: <理由>',
      },
    });
  } catch (e) {
    throw toOffscreenCliError(e);
  } finally {
    ownerHost?.dispose();
  }
}

const camel = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v]));

export const command = defineCommand({
  name: 'determinism',
  summary: '确定性检查：同一部作品用「新页面单帧」「乱序」「从头顺序」三种方式渲同一批帧，像素哈希必须完全一致；另做静态扫描',
  usage: [
    'node tools/baseline/determinism.mjs <作品目录> [选项]       作品目录在仓库内，含 index.html；《北冥》样片就是 .',
    'node tools/baseline/determinism.mjs --template a|c [选项]   检查 A / C 路线模版（临时复制到 out/ 下渲，结束即删）',
    'node tools/baseline/determinism.mjs --scan-only [--path <目录>]…   只做静态扫描（默认范围：engine 浏览器端代码、films/、路线模版）',
  ],
  description: [
    '只有通过它，video.mjs 的多 worker 分段出片才等同单进程顺序出片（分段边界、切点处不会跳相位）。',
    '做什么：',
    '  1. 取样帧：按 video.mjs 的分段规则（每段 ceil(N/W) 帧）取各分段边界 ±1 帧；切点 ±1 帧；另取若干随机帧；外加首尾帧',
    '  2. 每帧用三种方式各渲一次：新页面单帧（每帧一个全新浏览器，等于分段出片时每段的第一帧）、',
    '     同一页面乱序（确定性随机顺序）、同一页面从第 0 帧逐帧顺序渲到最后一个取样帧（等于单 worker 顺序出片）',
    '  3. 三种方式的像素哈希必须完全一致；不一致的帧给出差异热图（新页面对顺序）',
    '  4. 静态扫描 Math.random / Date.now / performance.now / new Date / crypto.getRandomValues（存量登记见 tools/baseline/determinism-allow.json）',
    '取样（都不写时 = 分段边界 + 切点 + 5 个随机帧 + 首尾帧；写了任何一个就只取写了的）：',
    '  --seams 取分段边界 ±1 帧，没写 --cuts 时连切点 ±1 帧一起查；切点读作品 film.json 的 shots[].in（v2）或 cuts，',
    '  仓库根目录（《北冥》样片，没有 film.json）读 tools/baseline/sets.json 的镜头表标注（72、120）',
  ],
  positionals: [{ name: 'dir', label: '<作品目录>', required: false, describe: '仓库内的作品目录（含 index.html）；和 --template 二选一' }],
  options: {
    template: { type: 'string', arg: '<a|c>', choices: Object.keys(TEMPLATES), describe: '检查路线模版（按 new-film 的规则临时实例化，结束即删）' },
    'scan-only': { type: 'boolean', describe: '只做静态扫描，不渲染' },
    path: { type: 'list', arg: '<目录>', describe: '--scan-only 的扫描范围（可重复）' },
    seams: { type: 'boolean', describe: '取分段边界 ±1 帧（配合 --workers，默认 4，与 video.mjs 默认一致）' },
    cuts: { type: 'list', split: ',', arg: '<帧,帧>', describe: '切点帧，查 ±1 帧', example: '72,120' },
    random: { type: 'integer', arg: '<n>', min: 0, max: 50, describe: '随机取 n 帧（种子 --seed）', example: '5' },
    frames: { type: 'list', split: ',', arg: '<帧,帧>', describe: '直接给要查的帧号', example: '0,239' },
    workers: { type: 'integer', arg: '<n>', min: 1, max: 64, describe: '分段数（默认 4）', example: '4' },
    seed: { type: 'integer', arg: '<n>', describe: '随机帧与乱序的种子（默认 1）', example: '1' },
    size: { type: 'string', arg: '<宽x高>', describe: '默认读 film.json 的 size，没有就 1920x1040', example: '960x520' },
    fps: { type: 'integer', arg: '<n>', min: 1, max: 240, describe: '默认读 film.json 的 fps，没有就 24', example: '24' },
    query: { type: 'string', arg: '<k=v&…>', describe: '页面或离屏作品查询串' },
    renderer: { type: 'string', arg: '<page|offscreen>', choices: ['page', 'offscreen'], describe: '渲染器（默认 page；纯 webgpu 作品自动选 offscreen）' },
    gpu: { type: 'string', arg: '<策略>', choices: ['required', 'any', 'software-ok'], describe: '落到软件渲染时：required 即 exit 3（默认）；any 接受任何后端；software-ok 明确要软件渲染（CI 的 SwiftShader）' },
    jobs: { type: 'integer', arg: '<n>', min: 1, max: 16, describe: '新页面模式同时开几个浏览器（默认 2）', example: '2' },
    'frame-timeout': { type: 'number', arg: '<秒>', min: 1, max: 3600, describe: '单帧上限（默认 60）', example: '60' },
    out: { type: 'string', arg: '<目录>', describe: '报告目录（默认 out/determinism/<运行编号>/）' },
    'no-scan': { type: 'boolean', describe: '不做静态扫描' },
  },
  examples: [
    'node tools/baseline/determinism.mjs . --seams --workers 4',
    'node tools/baseline/determinism.mjs --template a --seams --random 5',
    'node tools/baseline/determinism.mjs films/<名> --seams --workers 4 --json',
    'node tools/baseline/determinism.mjs --scan-only',
  ],
  exitCodes: {
    0: '通过', 1: '运行失败', 2: '用法错误', 3: '环境不满足（没浏览器、软件渲染被拒）',
    4: '不确定（三种方式不一致）或静态扫描有违规', 124: '超时', 130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理',
  },
  async run(ctx) {
    setQuiet(ctx.quiet);
    const done = bindCleanups(ctx);
    try {
      return echoWarnings(await main(camel(ctx.opts), ctx.args.dir ? [ctx.args.dir] : []));
    } finally { await done(); }
  },
});

if (isMain(import.meta.url)) await runCli(command);
