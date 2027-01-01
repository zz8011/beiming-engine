// 北冥仓库 · 出片编排 · B 北冥原生 · BNE 的出片步骤（调用 engine/native/prepare.mjs 与 engine/render/native.mjs，不改它们）。
//   prepare    node engine/native/prepare.mjs <作品>        素材进作品自己的 media/（B 的设计：原生运行时只认 media/）；输入没变就跳过
//   preflight  node engine/render/native.mjs <作品> --check-only   运行时版本、工具与素材齐全；不启动 GPU
//   native     node engine/render/native.mjs <作品> --run-dir <运行目录>/native --json --skip-qa --no-web   原生母版（画面逐位复制原生编码，
//              声音按 BS.1770 线性增益编 AAC）；网页版、AIGC 标识、联系表、机器 QA 由编排器的交付步骤统一做。
//              预演的画幅和压法都和母版一样，成片叫 animatic.mp4。实测设备、图形后端、编码器取 native/run.json。
// B 的画幅与帧率来自 film.json（native.mjs 与 film.tsx 都读它），档位不一致时拒绝（退出码 4），不偷偷改画面尺寸。
// 渲染程序先认 R3D_BIN，没设就找 beiming install r3d（装包和 beiming setup 时也会自动跑）装在默认缓存里的那份；都没有或已过期时一行中文指引 + 退出码 3。
import fs from 'node:fs';
import path from 'node:path';
import { EXIT } from './exit.mjs';
import { ROOT } from './repo.mjs';
import { addUsageRecord } from './session.mjs';
import { BUILD_HINT, REINSTALL_HINT, discoverCachedRuntime } from '../../../engine/native/runtime.mjs';
import { hashAsset } from '../../../engine/native/film.mjs';

const NATIVE = path.join(ROOT, 'engine/render/native.mjs');
const PREPARE = path.join(ROOT, 'engine/native/prepare.mjs');
const LOCK_FILE = path.join(ROOT, 'engine/native/runtime.lock.json');
const FILM_EXCLUDE = ['out', 'review', 'events.json', 'timeline.json'];

/** film check 用：原生预检（native.mjs --check-only）的结果怎么算。素材没准备、或者准备以后又改过，是作品要处理的，不算缺环境。 */
export function preflightVerdict({ code, stdout = '', stderr = '' }, version) {
  if (code === 0) return { status: 'pass', message: `原生预检通过（R3D ${version}）` };
  const lines = (stdout + stderr).trim().split('\n').filter(Boolean), hint = lines.findLast(l => l.startsWith('提示：'))?.slice(3);
  const status = code === EXIT.CONTRACT || /media\/ 缺少/.test(stderr) ? 'fail' : 'env';
  return {
    status, message: `原生预检不通过：${lines.findLast(l => !l.startsWith('提示：'))?.replace(/^错误\[[^\]]*\]：/, '') || ''}`,
    ...(status === 'fail' && { reason: true }),
    ...(hint && { hint: /beiming b prepare/.test(hint) ? `${hint}（film build 会自动做）` : hint }),
  };
}

/** film check 用：每个镜头试渲一帧没成，是作品的错（渲染程序说 REFUSED，或自己查出 error，例如互相插进去），还是这台机器没试成（没有显卡、正忙、起不来）。 */
export function probeVerdict(why, filmDir, fix = null) {
  const noFont = /这台机器上没有(?:字体能画|这款字体).*/.exec(why)?.[0];   // 怎么补字体，渲染入口的提示里写着，原样带出来
  const wrong = noFont ?? /(?:REFUSED|beiming_r3d(?: render)?: error)\s+(.*?)(?:\s+EXPOSURE\s|$)/s.exec(why)?.[1].trim();
  return wrong && !/adapter|\bGPU\b/i.test(wrong)
    ? { status: 'fail', message: `试渲不通过：${wrong}`, reason: true, hint: (noFont && fix) || `改 ${filmDir} 里的画面代码后重跑 film check` }
    : { status: 'info', message: `没有试渲：${why}` };
}

export function r3dInfo({ env = process.env, lockFile = LOCK_FILE, cwd = ROOT } = {}) {
  const rawBin = env.R3D_BIN || discoverCachedRuntime({ env, lock: readJson(lockFile) })?.exe;
  if (!rawBin) return { ok: false, reason: 'unset' };
  const bin = path.resolve(cwd, rawBin);
  if (!fs.existsSync(bin)) return { ok: false, reason: 'missing', bin };
  let real = bin;
  try { real = fs.realpathSync(bin); } catch { /* 用 bin */ }
  const prefix = path.resolve(path.dirname(real), '..');
  let version = null;
  try { version = fs.readFileSync(path.join(prefix, 'share/beiming_r3d/VERSION'), 'utf8').trim(); } catch { /* 下面报 */ }
  if (!version) return { ok: false, reason: 'no-version', bin };
  const meta = readJson(path.join(prefix, '.beiming-runtime.json'));
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return { ok: false, reason: 'no-manifest', bin, version };
  const lock = readJson(lockFile);
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)
    || typeof lock.version !== 'string' || !lock.version.trim()
    || typeof lock.sourceTree !== 'string' || !/^[0-9a-f]{40}$/.test(lock.sourceTree)) {
    return { ok: false, reason: 'bad-lock', bin, version };
  }
  if (version !== lock.version) return { ok: false, reason: 'version-mismatch', bin, version, expectedVersion: lock.version };
  if (meta.sourceTree !== lock.sourceTree) return { ok: false, reason: 'stale', bin, version, sourceTree: meta.sourceTree || null, expectedSourceTree: lock.sourceTree };
  const binarySha256 = typeof meta.binarySha256 === 'string' && /^[0-9a-f]{64}$/.test(meta.binarySha256) ? meta.binarySha256 : null;
  return { ok: true, reason: null, bin, version, sourceTree: meta.sourceTree, binarySha256 };
}

export function requireRaea(ctx) {
  const r = r3dInfo({ env: ctx.env || process.env });
  if (r.ok) return r;
  const why = r.reason === 'unset'
    ? '没有设 R3D_BIN，也没找到用 beiming install r3d 装好的'
    : r.reason === 'missing'
      ? `R3D_BIN 指向的文件不存在：${r.bin}`
      : r.reason === 'no-version'
        ? `R3D_BIN 构建目录缺少 share/beiming_r3d/VERSION：${r.bin}`
        : r.reason === 'no-manifest'
          ? `R3D_BIN 构建目录缺少 .beiming-runtime.json：${r.bin}`
          : r.reason === 'bad-lock'
            ? 'engine/native/runtime.lock.json 缺失或格式非法'
            : r.reason === 'version-mismatch'
              ? `R3D_BIN 版本是 ${r.version}，runtime.lock.json 锁定为 ${r.expectedVersion}`
              : `R3D_BIN 源码树 ${r.sourceTree || '缺失'} 与 runtime.lock.json（${r.expectedSourceTree}）不一致（已过期）`;
  ctx.fail(3, 'r3d-missing', `B 路线原生运行时不可用（${why}）`,
    r.reason === 'unset' ? BUILD_HINT : REINSTALL_HINT);
}

// 从运行时日志里认出实际设备、图形后端与编码器（日志没写的不猜，写 null）
export function nativeDevice(ctx, stdout, stderrText) {
  const ad = /AdapterInfo \{ name: "([^"]+)"[^}]*backend: (\w+)/.exec(stderrText);
  const sys = /SystemInfo \{[^}]*cpu: "([^"]+)"/.exec(stderrText);
  let encoder = null;
  for (const line of stdout.split('\n')) { try { const j = JSON.parse(line); if (j.video) { encoder = j.video; break; } } catch { /* 不是 JSON 行 */ } }
  const metal = /on metal/i.test(stderrText);
  return {
    device: ad ? ad[1] : process.platform === 'darwin' && sys ? `${sys[1]}（集成 GPU，按 SystemInfo 推断）` : null,
    backend: ad ? ad[2] : process.env.WGPU_BACKEND || (metal ? 'Metal（运行时默认）' : null),
    encoder,
  };
}

export const mixOf = ctx => (ctx.film.native?.audio ? path.join(ctx.film.dir, 'media', ctx.film.native.audio.out || 'mix.wav') : null);

export const prepare = {
  id: 'prepare', title: '原生素材准备（engine/native/prepare.mjs）',
  restored: ctx => ctx.afterMix?.(ctx, mixOf(ctx)),
  key: ctx => {
    const N = ctx.film.native || {};
    const srcs = [...(N.images || []), ...(N.models || [])].map(x => x.from || x.module).filter(Boolean)
      .map(f => path.resolve(ctx.film.dir, f)).filter(f => fs.existsSync(f) && fs.statSync(f).isFile()).sort();
    // 序列帧的来源是一个视频、一个图片目录或一个页面目录，常放在作品外面或它自己的 out/ 里，作品目录的哈希管不到
    const seqs = (N.sequences || []).map(s => s.page ?? s.video ?? s.frames).filter(Boolean).map(f => path.resolve(ctx.film.dir, f)).filter(f => fs.existsSync(f))
      .map(f => [ctx.rel(f), fs.statSync(f).isFile() ? ctx.fileHash(f) : ctx.hashTree(f, { exclude: ['out'] })]);
    // 模型经外置整备工具处理的作品：换了 BNE_COND_BIN 指向的可执行文件，旧的整备结果不再复用。没用整备的作品键值不变。
    const condBin = (N.models || []).some(m => m.condition) && (ctx.env || process.env).BNE_COND_BIN;
    const condFile = condBin && path.resolve(ROOT, condBin);
    const cond = condFile && fs.existsSync(condFile) && fs.statSync(condFile).isFile() ? { cond: ctx.fileHash(condFile) } : {};
    return ctx.hashJson({
      step: 'prepare@1', film: ctx.hashTree(ctx.film.dir, { exclude: [...FILM_EXCLUDE, 'media'], film: true }), srcs: srcs.map(f => [ctx.rel(f), ctx.fileHash(f)]),
      native: ctx.hashTree(path.join(ROOT, 'engine/native')), audio: ctx.hashTree(path.join(ROOT, 'engine/audio')), python: ctx.tools.python || null, ...cond, ...(seqs.length ? { seqs } : {}),
    });
  },
  // 产物在作品的 media/（不在运行目录）：缓存只记哈希，命中条件是 media/prepared.json 列的每个文件都还在且哈希不变
  async cacheHit(ctx, key) {
    const m = readJson(path.join(ctx.outRoot, 'cache', 'prepare', key, 'manifest.json'));
    const p = readJson(path.join(ctx.film.dir, 'media', 'prepared.json'));
    if (!m || !p?.assets || JSON.stringify(m.assets) !== JSON.stringify(p.assets)) return null;
    // 和 prepare 记哈希用同一个函数：序列帧在记录里是一个文件夹
    for (const [f, h] of Object.entries(p.assets)) { const fp = path.join(ctx.film.dir, 'media', f); if (!fs.existsSync(fp) || await hashAsset(fp) !== h) return null; }
    return { runId: m.runId };
  },
  cacheStore(ctx, key) {
    const p = readJson(path.join(ctx.film.dir, 'media', 'prepared.json'));
    const dir = path.join(ctx.outRoot, 'cache', 'prepare', key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ step: 'prepare', key, runId: ctx.run.id, createdAt: new Date().toISOString(), assets: p?.assets || {} }, null, 1));
  },
  async run(ctx) {
    await ctx.exec(process.execPath, [PREPARE, ctx.film.dir], { label: '原生素材准备', env: ctx.env, timeoutSec: ctx.opts.timeout || 1800, stallSec: ctx.opts.stall || 600 });
    const p = readJson(path.join(ctx.film.dir, 'media', 'prepared.json'));
    await ctx.afterMix?.(ctx, mixOf(ctx));
    return { assets: Object.keys(p?.assets || {}).length };
  },
};

const preflight = {
  id: 'preflight', title: '原生预检（native.mjs --check-only）',
  async run(ctx) {
    const r3d = requireRaea(ctx);
    const r = await ctx.exec(process.execPath, [NATIVE, ctx.film.dir, '--check-only'], { label: '原生预检', env: ctx.env, timeoutSec: 120, quiet: true });
    ctx.r3d = r3d;
    return { runtime: `R3D ${r3d.version}`, said: r.stdout.trim().split('\n').slice(-1)[0] || null };
  },
};

// 原生渲染器在自己的 run.json 里记的实测显卡、图形后端与编码器
const measuredDevice = rec => ({ device: rec.actualDevice || null, backend: rec.actualGraphicsBackend || null, encoder: rec.encoders?.master || null });

// 渲染程序的提醒记在原生渲染器自己的 run.json 里，出片的人看不到：转到这次出片的警告里
const passOn = (ctx, rec) => { for (const n of rec.notes ?? []) ctx.warn('native-note', n); };

function nativeStep({ kind }) {
  const draft = kind === 'animatic';
  const outName = draft ? 'animatic.mp4' : 'master.mp4';
  return {
    id: 'native', title: draft ? '原生预演' : '原生渲染与母版（native.mjs）',
    key: ctx => ctx.hashJson({
      step: `native@2:${kind}`, film: ctx.hashTree(ctx.film.dir, { exclude: FILM_EXCLUDE, film: true }), native: ctx.hashTree(path.join(ROOT, 'engine/native')),
      entry: ctx.fileHash(NATIVE), r3d: (ctx.r3d || {}).version || null, sourceTree: (ctx.r3d || {}).sourceTree || null,
      binarySha256: (ctx.r3d || {}).binarySha256 || null,
      backend: process.env.WGPU_BACKEND || null, platform: `${process.platform}-${process.arch}`,
    }),
    outputs: () => ({ [draft ? 'animatic' : 'master']: outName, technical: 'native/run.json', manifest: 'native/render.json' }),
    restored: (ctx, meta) => { ctx.gpu = meta.gpu || null; ctx.nativeDevice = meta.device || null; },
    async run(ctx) {
      const nd = path.join(ctx.run.dir, 'native');
      // 显卡秒：原生渲染器把用量定稿（或 unmetered）写进 native/run.json，起进程前先登记
      addUsageRecord(ctx, path.join(nd, 'run.json'));
      // 原生入口自己的网页版与机器 QA 交给编排器的交付步骤（网页版、AIGC 标识、联系表、QA 门四条路线同一套）
      const args = [NATIVE, ctx.film.dir, '--run-dir', nd, '--json', '--skip-qa', '--no-web'];
      if (ctx.opts.timeout) args.push('--timeout', String(ctx.opts.timeout));
      await ctx.exec(process.execPath, args, { label: draft ? '原生预演' : '原生渲染', env: ctx.env, timeoutSec: ctx.opts.timeout || Math.round(300 + ctx.frames * 2), stallSec: ctx.opts.stall || 600, ipcStop: true });
      const src = path.join(nd, 'master.mp4');
      if (!fs.existsSync(src)) ctx.fail(1, 'native-output', '原生渲染跑完了，但运行目录里没有 master.mp4', `看 ${ctx.rel(path.join(nd, 'render.log'))}`);
      fs.renameSync(src, path.join(ctx.run.dir, outName));
      const rec = readJson(path.join(nd, 'run.json')) || {};
      passOn(ctx, rec);
      const dev = measuredDevice(rec);
      ctx.nativeDevice = dev;
      ctx.gpu = dev.device;
      return { gpu: dev.device, device: dev, renderSeconds: rec.timing?.render ?? null, checks: rec.checks ?? null, runtime: rec.tools?.r3d ?? null };
    },
  };
}

export function nativeSteps({ kind = 'build' } = {}) {
  return [prepare, preflight, nativeStep({ kind })];
}

// 和缓存的帧放在一起：下次全部复用时照样报得出这些帧是哪块显卡渲的
const DEVICE_FILE = 'device.json';
export const cachedStillsDevice = dir => readJson(path.join(dir, DEVICE_FILE));

// B 的静帧：native.mjs --at 写到 <run-dir>/stills/f<帧号>.png（帧号补到 6 位），一次最多 200 帧。
// 每批用独立的 work/native-stills-<idx> 运行目录，收尾只清 stills/、保留 run.json 供 closeSession 汇总显卡秒定稿
export async function nativeStills(ctx, frames, destDir) {
  requireRaea(ctx);
  const sorted = [...new Set(frames)].sort((a, b) => a - b);
  const done = new Map();
  for (let i = 0, batchIdx = 0; i < sorted.length; i += 200, batchIdx++) {
    const batch = sorted.slice(i, i + 200);
    const batchDir = path.join(ctx.run.work, `native-stills-${batchIdx}`);
    fs.rmSync(batchDir, { recursive: true, force: true });
    addUsageRecord(ctx, path.join(batchDir, 'run.json'));
    try {
      await ctx.exec(process.execPath, [NATIVE, ctx.film.dir, '--run-dir', batchDir, '--json', '--at', batch.join(',')], { label: `原生静帧 ${batch.length} 张`, env: ctx.env, timeoutSec: ctx.opts.timeout || 120 + batch.length * 10, stallSec: ctx.opts.stall || 600, ipcStop: true });
      fs.mkdirSync(destDir, { recursive: true });
      for (const f of batch) {
        const src = path.join(batchDir, 'stills', `f${String(f).padStart(6, '0')}.png`);
        if (!fs.existsSync(src)) ctx.fail(1, 'native-stills', `原生静帧缺第 ${f} 帧`, `看 ${ctx.rel(path.join(batchDir, 'render.log'))}`);
        const dst = path.join(destDir, `f${String(f).padStart(6, '0')}.png`);
        fs.renameSync(src, dst);
        done.set(f, dst);
      }
      const rec = readJson(path.join(batchDir, 'run.json')) || {};
      passOn(ctx, rec);
      ctx.nativeDevice = measuredDevice(rec);
      fs.writeFileSync(path.join(destDir, DEVICE_FILE), JSON.stringify(ctx.nativeDevice));
    } finally {
      fs.rmSync(path.join(batchDir, 'stills'), { recursive: true, force: true });
    }
  }
  return done;
}

export function nativeKey(ctx) {
  const rt = r3dInfo({ env: ctx.env || process.env });
  return ctx.hashJson({ step: 'native-stills@2', film: ctx.hashTree(ctx.film.dir, { exclude: FILM_EXCLUDE, film: true }), native: ctx.hashTree(path.join(ROOT, 'engine/native')), entry: ctx.fileHash(NATIVE), r3d: rt.version || null, sourceTree: rt.sourceTree || null, binarySha256: rt.binarySha256 || null, platform: `${process.platform}-${process.arch}` });
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
