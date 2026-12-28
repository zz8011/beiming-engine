// 北冥引擎 · 渲静帧（渲染器 v2，规格见 engine/render/README.md）
//   node engine/render/still.mjs <影片目录> <t> [<t> ...] [--range a:b:step]            按秒取时（样张、联系表；默认 JPEG q92）
//   node engine/render/still.mjs <影片目录> --frame 0,72,239 | --frames a:b[:step] [--fps 24]   按整数帧取（QA、金标准；默认无损 PNG）
//   其余：[--size WxH | --profile 档位] [--query k=v] [--out out/stills] [--prefix s_] [--format png|jpeg] [--texts] [--json] …   完整选项：--help
// 按秒：--range 按整数下标生成 a、a+step、…（≤ b），不累加浮点误差，按算出的时刻原值渲；文件名里的时刻能用两位小数精确表示时写
//   两位（s_0.50.jpg），否则写到能精确表示的位数（s_0.0416667.jpg）；直接写的时刻，文件名照写法保留（9.95 → s_9.95.jpg）。
// 按帧：t = 帧号 / fps，文件名 <前缀>f000072.png（帧号补 6 位）；fps 默认按档位 / film.json / 页面的 window.FPS，再默认 24，
//   与页面声明的帧率不一致退出码 4（--any-fps 放行）。这样取的帧与 video.mjs 第 N 帧是同一时刻。
// 步长为 0 / 负数 / 漏写、时刻不是数字、不认识的选项都直接报错退出（码 2），不会死循环或乱出图。
// 每张先写 <名>.partial 再改名；页面报错、着色器错误、上下文丢失时这一张不保留，以约定的非零码退出。输出目录旁写运行记录。
// --texts：每张截完图再读一次 window.TEXTS(t)（页面约定 v1 推荐的文字报告），连同形状核对写进运行记录；
//   默认不读——TEXTS 若有副作用，会改变后面几张的画面。
// 显卡秒（口径见 README「显卡秒的口径」）：每张从定位到这一时刻起、到像素读回止，记进运行记录的 usage（收到停止先写快照，
//   浏览器关掉后写定稿 final: true）；成功时信封的 data.cost 是同一个数。--daemon 时量不到，定稿标 unmetered、信封不带 cost。
import fs from 'node:fs';
import path from 'node:path';
import { isMain, runCli } from '../../core/foundation/cli.mjs';
import { openFilm, locateFilm, renderFrame, closeServer, readyTimeoutMs as defaultReadyTimeoutMs, frameTimeoutMs as defaultFrameTimeoutMs, ROOT } from './page.mjs';
import { parseTime, rangeTimes } from './args.mjs';
import { RenderError } from './lib/errors.mjs';
import { renderCommand, pickOptions, parseFrames, positiveNumber, resolveMotionBlur } from './lib/command.mjs';
import { resolveAngle, resolveGpuPolicy } from './lib/gpu.mjs';
import { acquireLock } from './lib/lock.mjs';
import { environment, baseRecord, writeRecord, sha256, repoPath, selfCheck } from './lib/record.mjs';
import { readFilm } from './lib/film.mjs';
import { checkTexts } from './lib/contract.mjs';
import { resolveOutputSpec, decideFps } from './video.mjs';
import { captureGpuFrame, createAdaptiveShutterStats, shotLock } from './lib/yuv.mjs';
import { defaultStateFile, ensureDaemon, requestDaemon } from './daemon.mjs';
import { createGpuMeter, writeUsageReceipt } from './lib/usage.mjs';
import { meterPatchChecks } from './lib/patch-check.mjs';

export const command = renderCommand({
  name: 'engine/render/still.mjs',
  summary: '渲几张静帧：按秒（位置参数、--range）用于样张与联系表，按整数帧（--frame / --frames）用于 QA 与金标准',
  usage: ['node engine/render/still.mjs <影片目录> [<t> ...] [--range a:b:step] [--frame 0,72 | --frames a:b[:step]] [选项]'],
  positionals: [
    { name: 'dir', label: '<影片目录>', describe: '仓库内的影片目录（《北冥》样片是 .）' },
    { name: 'times', label: '[<t> ...]', describe: '时刻（秒），可写多个', variadic: true, required: false },
  ],
  options: {
    range: { type: 'string', arg: 'a:b:step', describe: '按秒：a、a+step、…（≤ b）' },
    frame: { type: 'list', split: ',', arg: 'N[,N…]', describe: '按整数帧：逗号分隔的帧号（可重复）' },
    frames: { type: 'string', arg: 'a:b[:step]', describe: '按整数帧：第 a 到 b−1 帧，可隔 step 帧取一张' },
    ...pickOptions(['fps', 'any-fps', 'profile', 'size', 'query']),
    out: { type: 'string', default: 'out/stills', arg: '<目录>', describe: '输出目录（默认 out/stills）' },
    prefix: { type: 'string', arg: '<前缀>', describe: '文件名前缀（按秒默认 s_，按帧默认空）' },
    format: { type: 'string', choices: ['png', 'jpeg'], arg: 'png|jpeg', describe: '图片格式（按秒默认 jpeg，按帧默认 png）' },
    quality: { type: 'integer', min: 1, max: 100, default: 92, arg: '<1–100>', describe: 'JPEG 质量（默认 92）' },
    ...pickOptions(['samples', 'shutter']),
    texts: { type: 'boolean', describe: '每张截完图再读 window.TEXTS(t)，连同形状核对写进运行记录' },
    daemon: { type: 'boolean', describe: '复用常驻热浏览器守护进程（未启动则自动后台拉起；源文件变动时自动热重载）' },
    'daemon-state': { type: 'string', arg: '<文件>', describe: '常驻守护进程状态文件路径（配合 --daemon，默认系统临时目录）' },
    ...pickOptions(['gpu', 'angle', 'allow-network', 'lenient-assets', 'allow-gl-errors', 'ready-timeout', 'frame-timeout', 'settle', 'progress']),
    'run-json': { type: 'string', arg: '<文件>', describe: '运行记录（默认 <输出目录>/<前缀>still.run.json）' },
  },
  examples: [
    'node engine/render/still.mjs . --range 0:9.5:0.5 9.95 --out out/stills      《北冥》样张（s_0.00.jpg …）',
    'node engine/render/still.mjs . --frame 0,72,239 --out out/golden            按帧取无损 PNG（f000000.png …）',
    'node engine/render/still.mjs . --query test=kun 0 1.6 3.2 --out out/lab/kun   lab 自测页',
  ],
}, main);

async function main({ opts, args, ctx, log, life, signal, setRunJson }) {
  life.defer(closeServer);
  const { dir, times } = args;
  locateFilm(dir);
  for (const k of ['ready-timeout', 'frame-timeout']) positiveNumber(opts[k], `--${k}`);
  resolveGpuPolicy(opts.gpu ?? undefined); resolveAngle(opts.angle ?? undefined);
  const film = readFilm(dir);
  const { size: { w, h }, fps: fpsReq, profile } = resolveOutputSpec({ opts, film });
  const { samples, shutter } = resolveMotionBlur(opts);
  for (const m of profile?.warnings ?? []) log.warn(m, 'profiles', '档位表归作品描述包维护：engine/production/profiles.json');
  const byFrame = Boolean(opts.frame.length || opts.frames);
  const shots = times.map(s => ({ t: parseTime(s), label: s.trim(), frame: null }));
  if (opts.range) shots.push(...rangeTimes(opts.range).map(x => ({ ...x, frame: null })));
  const frames = [];
  for (const s of opts.frame) {
    if (!/^\d+$/.test(s)) throw new RenderError('usage.bad-value', `--frame 要写整数帧号（收到「${s}」）`, { hint: '例如 --frame 0,72,239' });
    frames.push(Number(s));
  }
  if (opts.frames) { const { a, b, step } = parseFrames(opts.frames, { allowStep: true }); for (let f = a; f < b; f += step) frames.push(f); }
  if (frames.length > 100000) throw new RenderError('usage.bad-value', `一次最多 100000 张（收到 ${frames.length}）`, { hint: '加大 --frames 的步长' });
  if (!shots.length && !frames.length) throw new RenderError('usage.missing-argument', '缺少时刻或帧号', { hint: '写时刻（秒）、--range、--frame 或 --frames' });
  const prefix = opts.prefix ?? (shots.length ? 's_' : '');
  const timeFormat = opts.format ?? 'jpeg', frameFormat = opts.format ?? 'png';
  const ext = f => (f === 'png' ? 'png' : 'jpg');
  const names = new Set();
  const plan = [
    ...shots.map(s => ({ ...s, format: timeFormat, name: `${prefix}${s.label}.${ext(timeFormat)}` })),
    ...frames.map(f => ({ t: null, frame: f, label: `f${String(f).padStart(6, '0')}`, format: frameFormat, name: `${prefix}f${String(f).padStart(6, '0')}.${ext(frameFormat)}` })),
  ];
  for (const p of plan) {
    if (names.has(p.name)) throw new RenderError('usage.duplicate', `${p.frame === null ? `时刻 ${p.label}` : `第 ${p.frame} 帧`} 重复了：文件 ${p.name} 会被覆盖`, { hint: '去掉重复的时刻或帧号' });
    names.add(p.name);
  }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  life.defer(acquireLock(path.join(outDir, `.${prefix}still`)));
  const runJsonPath = path.resolve(opts['run-json'] ?? path.join(outDir, `${prefix}still.run.json`));
  setRunJson(repoPath(ROOT, runJsonPath));
  const env = environment(ROOT);
  const isRoot = path.resolve(dir) === ROOT;
  const record = baseRecord({ command: 'still', argv: process.argv.slice(1).map(a => (path.isAbsolute(a) ? repoPath(ROOT, a) : a)), env,
    projectId: film?.id ?? (isRoot ? 'beiming' : path.basename(path.resolve(dir))), shotId: 'stills',
    route: film?.route ?? (isRoot ? 'a' : null), backend: film?.backend ?? (isRoot ? 'three' : null) });
  record.film = { dir: repoPath(ROOT, dir), query: opts.query || null };
  const t0 = Date.now();
  const outputs = [];
  let finished = false;
  // 这一轮实际花的显卡秒（口径见 lib/usage.mjs）：一张图一帧、只有一路；成功、失败、被中断都写进运行记录的 usage，
  // 写定稿记录时 usage.final 为 true（浏览器已关），读用量的一方只认定稿。--daemon 时画面在常驻守护进程里渲，
  // 本进程量不到也确认不了它停没停：定稿标 unmetered、不带显卡秒（出片编排据此报不完整）
  const gpuMeter = createGpuMeter();
  const usageNow = (o = {}) => (opts.daemon ? { gpuSeconds: null, renderedFrames: null, final: Boolean(o.final), unmetered: 'render-daemon' } : gpuMeter.usage(o));
  const usageFields = u => (opts.daemon ? { costGap: 'render-daemon' } : { cost: { gpuSeconds: u.gpuSeconds, renderedFrames: u.renderedFrames } });
  const finish = async (status, extra = {}) => {
    finished = true;
    gpuMeter.stop();
    Object.assign(record, extra, { status, finishedAt: new Date().toISOString(), warnings: log.warnings, usage: usageNow({ final: true }) });
    record.timing.totalSeconds = +((Date.now() - t0) / 1000).toFixed(2);
    record.outputs = outputs;
    record.selfCheck = await selfCheck(ROOT, record);
    writeRecord(runJsonPath, record);
    writeUsageReceipt({ command: 'engine/render/still.mjs', final: true, ...usageFields(record.usage) });
  };
  record.usage = usageNow();
  writeRecord(runJsonPath, record);                       // 先占位：旧的运行记录不会被误当成这次的结果
  writeUsageReceipt({ command: 'engine/render/still.mjs', final: false });
  // 一收到停止就把计量停在这一刻（正在渲的那一张算到此刻），并同步写一份快照（usage.final 为 false，只供事后核对）；收尾做完再写定稿
  signal.addEventListener('abort', () => {
    gpuMeter.stop();
    if (!finished) { try { writeRecord(runJsonPath, { ...record, status: 'failed', stage: 'stopping', usage: usageNow() }); } catch { /* 写不了就靠收尾的定稿 */ } }
  }, { once: true });
  // 收尾（逆序执行，在关浏览器之后）：写失败定稿，并在错误/信号信封里带出定稿用量（或 --daemon 的 costGap）
  life.defer(async () => {
    if (finished) return;
    const e = signal.reason;
    record.stage = 'failed';
    await finish('failed', { error: { code: e?.code ?? 'failure.internal', message: String(e?.message ?? e ?? '未知错误'), hint: e?.hint ?? null, exitCode: e?.exitCode ?? 1 } }).catch(() => {});
    if (record.usage?.final === true) {
      const extra = usageFields(record.usage);
      ctx?.setSignalData?.(extra);
      if (e && typeof e === 'object') e.data = { ...(e.data && typeof e.data === 'object' ? e.data : {}), ...extra };
    }
  });

  const openOptions = {
    w, h, query: opts.query, gpu: opts.gpu ?? undefined, angle: opts.angle ?? undefined, allowNetwork: opts['allow-network'],
    lenientAssets: opts['lenient-assets'], allowGlErrors: opts['allow-gl-errors'], handleSignals: false, log, life, signal,
    render: { fps: fpsReq, profile: profile?.id ?? null, frameCount: film?.output?.frameCount ?? null },
  };
  if (opts['ready-timeout']) openOptions.readyTimeoutMs = opts['ready-timeout'] * 1000;
  const frameTimeoutMs = opts['frame-timeout'] ? opts['frame-timeout'] * 1000 : undefined;

  if (opts.daemon) {
    const stateFile = path.resolve(opts['daemon-state'] ?? defaultStateFile());
    const d = await ensureDaemon({ stateFile, gpu: opts.gpu ?? undefined, angle: opts.angle ?? undefined, signal });
    const readyMs = openOptions.readyTimeoutMs ?? defaultReadyTimeoutMs();
    const frameMs = frameTimeoutMs ?? defaultFrameTimeoutMs();
    const baseSpec = {
      dir, w, h, query: opts.query, gpu: opts.gpu ?? undefined, angle: opts.angle ?? undefined,
      allowNetwork: opts['allow-network'], lenientAssets: opts['lenient-assets'], allowGlErrors: opts['allow-gl-errors'],
      readyTimeoutMs: readyMs, frameTimeoutMs: frameMs,
      render: openOptions.render,
    };
    // 守护进程按串行队列服务多个客户端：分开计算排队期限（沿用 180 秒上限）与本次请求的页面就绪、单帧渲染期限；
    // 守护进程内部仍按透传的 readyTimeoutMs / frameTimeoutMs 限时
    const daemonQueueTimeoutMs = 180000;
    const daemonOverheadMs = 30000;
    const probeTimeoutMs = daemonQueueTimeoutMs + readyMs + daemonOverheadMs;
    const renderTimeoutMs = daemonQueueTimeoutMs + readyMs + frameMs * Math.max(1, samples) + daemonOverheadMs;
    const forwardWarnings = list => {
      for (const w of list ?? []) {
        if (typeof w === 'string') log.warn(w, 'page-warning');
        else if (w && typeof w.message === 'string' && w.message) log.warn(w.message, w.code ?? 'page-warning', w.hint ?? null);
      }
    };
    const probeRes = await requestDaemon(d, '/render', { ...baseSpec, probeOnly: true }, { timeoutMs: probeTimeoutMs, signal });
    forwardWarnings(probeRes.warnings);
    const fps = byFrame ? decideFps({ requested: fpsReq, pageFps: probeRes.contract.pageFps, anyFps: opts['any-fps'], log }) : (fpsReq ?? probeRes.contract.pageFps ?? 24);
    const total = byFrame ? Math.round(probeRes.contract.dur * fps) : null;
    const settle = opts.settle === 'auto' ? (probeRes.info.angle === 'vulkan' ? 'raf2' : 'none') : opts.settle;
    Object.assign(record, {
      actualDevice: probeRes.info.renderer || null, actualGraphicsBackend: `ANGLE ${probeRes.info.angle}`,
      softwareFallback: probeRes.info.software, gpu: probeRes.info, page: probeRes.contract,
      actualEncoder: `${timeFormat === frameFormat ? timeFormat : `${timeFormat}+${frameFormat}`} 截图（常驻热守护${samples > 1 ? `，${samples}× 超采样` : ''}）`,
      render: { fps: byFrame ? fps : fpsReq, width: w, height: h, samples, shutter: samples > 1 ? shutter : null, settle, daemon: true },
    });
    record.tools.browser = probeRes.info.browserVersion;
    const texts = opts.texts ? [] : null;
    for (const [i, p] of plan.entries()) {
      if (p.frame !== null && p.frame >= total) throw new RenderError('usage.frames-out-of-range', `第 ${p.frame} 帧超出片长（${total} 帧，帧号 0–${total - 1}）`, { hint: '帧号从 0 开始；最后一帧是 round(DUR × fps) − 1' });
      const t = p.frame !== null ? p.frame / fps : p.t;
      const s0 = Date.now();
      const where = p.frame !== null ? `第 ${p.frame} 帧（t=${t.toFixed(4)}s）` : `t=${p.label}s`;
      const res = await requestDaemon(d, '/render', {
        ...baseSpec, t, lock: shotLock({ frame: p.frame, start: t, fps, pageFps: probeRes.contract.pageFps }), format: p.format, quality: opts.quality, samples, shutter, fps, settle, where, texts: Boolean(texts),
      }, { timeoutMs: renderTimeoutMs, signal });
      forwardWarnings(res.warnings);
      const img = Buffer.from(res.imgB64, 'base64');
      const file = path.join(outDir, p.name), tmp = `${file}.partial`;
      fs.writeFileSync(tmp, img);
      fs.renameSync(tmp, file);
      outputs.push({ path: repoPath(ROOT, file), sha256: sha256(img), kind: 'still', t, frame: p.frame });
      if (texts) {
        const c = checkTexts(res.textsRaw, { w, h });
        texts.push({ name: p.name, t, frame: p.frame, ...c });
        for (const m of c.problems) log.warn(`${p.name}：${m}`, 'texts-shape', '文字报告的条目写成 { text, box: [x, y, w, h], alpha, font }（页面约定 v1，README「页面约定」）');
      }
      log.progress({ stage: 'still', done: i + 1, total: plan.length, file: repoPath(ROOT, file) }, `${repoPath(ROOT, file)}  ${Date.now() - s0}ms`);
    }
    if (texts) record.texts = texts;
    record.stage = 'rendered';
    await finish('running');
    return { outputs: outputs.map(({ path: p, sha256: s, kind }) => ({ path: p, sha256: s, kind })), data: { count: outputs.length, dir: repoPath(ROOT, outDir), daemon: true, texts: texts ? texts.map(x => ({ name: x.name, entries: x.entries?.length ?? 0, problems: x.problems })) : null, costGap: 'render-daemon' } };
  }

  const f = await openFilm(dir, openOptions);
  life.closer(() => f.close());
  const fps = byFrame ? decideFps({ requested: fpsReq, pageFps: f.contract.pageFps, anyFps: opts['any-fps'], log }) : fpsReq;
  const motionFps = fps ?? f.contract.pageFps ?? 24;
  const total = byFrame ? Math.round(f.contract.dur * fps) : null;
  const settle = opts.settle === 'auto' ? (f.info.angle === 'vulkan' ? 'raf2' : 'none') : opts.settle;
  Object.assign(record, { actualDevice: f.info.renderer || null, actualGraphicsBackend: `ANGLE ${f.info.angle}`, softwareFallback: f.info.software, gpu: f.info, page: f.contract,
    actualEncoder: `${timeFormat === frameFormat ? frameFormat : `${timeFormat}+${frameFormat}`} 截图${samples > 1 ? `（${samples}× 超采样）` : ''}`,
    render: { fps, width: w, height: h, samples, shutter: samples > 1 ? shutter : null, settle } });
  record.tools.browser = f.info.browserVersion;
  const texts = opts.texts ? [] : null;
  const shutterStats = samples > 1 ? createAdaptiveShutterStats() : null;
  // 计量边界：页面上补丁守卫读记录的耗时从显卡秒里扣掉（守卫照常判补丁失败），与 video.mjs 的各路相同
  meterPatchChecks(f.page, { pause: () => gpuMeter.pause(0), resume: () => gpuMeter.resume(0) });
  const onReadback = () => gpuMeter.end(0);   // 像素读回主机内存那一刻停表（之后的页面检查、写盘、哈希、TEXTS 都不算）
  try {
    for (const [i, p] of plan.entries()) {
      if (p.frame !== null && p.frame >= total) throw new RenderError('usage.frames-out-of-range', `第 ${p.frame} 帧超出片长（${total} 帧，帧号 0–${total - 1}）`, { hint: '帧号从 0 开始；最后一帧是 round(DUR × fps) − 1' });
      const t = p.frame !== null ? p.frame / fps : p.t;
      const s0 = Date.now();
      const where = p.frame !== null ? `第 ${p.frame} 帧（t=${t.toFixed(4)}s）` : `t=${p.label}s`;
      let img;
      gpuMeter.begin(0);                            // 出帧计时从定位到这一时刻开始……
      if (samples > 1) {
        img = await captureGpuFrame(f, t, {
          w, h, format: p.format, quality: opts.quality, samples, shutter, fps: motionFps, dur: f.contract.dur,
          lock: shotLock({ frame: p.frame, start: t, fps: motionFps, pageFps: f.contract.pageFps }),
          timeoutMs: frameTimeoutMs, settle, where, signal, onReadback,
          onShutterStats: shutterStats ? s => shutterStats.record(s) : null,
        });
      } else {
        await renderFrame(f, t, { settle, signal, where, timeoutMs: frameTimeoutMs });
        img = await f.capture(p.format, opts.quality, onReadback);
        f.check();
      }
      const file = path.join(outDir, p.name), tmp = `${file}.partial`;
      fs.writeFileSync(tmp, img);
      fs.renameSync(tmp, file);
      outputs.push({ path: repoPath(ROOT, file), sha256: sha256(img), kind: 'still', t, frame: p.frame });
      if (texts) {
        const r = await f.page.evaluate(async x => {
          if (typeof window.TEXTS !== 'function') return { missing: true };
          try { let v = window.TEXTS(x); if (v && typeof v.then === 'function') v = await v; return { value: JSON.parse(JSON.stringify(v ?? null)) }; } catch (e) { return { error: String(e?.message ?? e) }; }
        }, t);
        const c = checkTexts(r, { w, h });
        texts.push({ name: p.name, t, frame: p.frame, ...c });
        for (const m of c.problems) log.warn(`${p.name}：${m}`, 'texts-shape', '文字报告的条目写成 { text, box: [x, y, w, h], alpha, font }（页面约定 v1，README「页面约定」）');
      }
      log.progress({ stage: 'still', done: i + 1, total: plan.length, file: repoPath(ROOT, file) }, `${repoPath(ROOT, file)}  ${Date.now() - s0}ms`);
    }
  } catch (e) {
    gpuMeter.stop();   // 单帧超时、渲染失败：先冻结计量（正在渲的那一张算到此刻），再去收尾
    throw e;
  } finally {
    meterPatchChecks(f.page, null);
  }
  if (texts) record.texts = texts;
  const shutterSummary = shutterStats?.summary();
  if (shutterSummary) record.render.adaptiveShutter = shutterSummary;
  record.stage = 'rendered';
  await f.close();   // 定稿在浏览器关掉之后写：收尾做完才是这一轮的最终用量
  await finish('running');
  const usage = record.usage;
  return { outputs: outputs.map(({ path: p, sha256: s, kind }) => ({ path: p, sha256: s, kind })), data: { count: outputs.length, dir: repoPath(ROOT, outDir), texts: texts ? texts.map(x => ({ name: x.name, entries: x.entries?.length ?? 0, problems: x.problems })) : null, ...(shutterSummary ? { adaptiveShutter: shutterSummary } : {}), cost: { gpuSeconds: usage.gpuSeconds, renderedFrames: usage.renderedFrames } } };
}

if (isMain(import.meta.url)) await runCli(command);
