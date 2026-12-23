// 页面宿主（node 一侧）：three 帧源对上层的接口就在这里。起本机静态服务和无头、静音的浏览器；
// open 开一个新页面装载镜头，render 让页面出一帧、把读回的各层写成层文件、交回元数据和层引用。页面一侧在 runtime.js。
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RenderError } from './errors.mjs';
import { launchPageHost, validatePageHost } from './page-host.mjs';
import { closeBrowserBounded, launchBrowser, raceAbort, raceDeadline, resolveAngle } from './gpu.mjs';
import { hashCardContents, validateCard } from '../../cards/index.mjs';
import { caps } from '../../sources/three/caps.mjs';
import { planFrame, planOpen, planQuery, planRender, SourceError } from '../../sources/three/plan.mjs';
import { coverage2x, HALF_FLOATS } from '../../sources/three/source.js';
import { writeExr } from '../../../core/comp/exr.mjs';
import { planProbe, planProbes, withProbeCaps } from './scene-probe-plan.mjs';
import { createBinaryFrameChannel } from '../../../core/backends/page/binary-channel.mjs';
import { startFrameHttpServer } from '../../../core/backends/page/http-server.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
// 页面只拿得到这两处：本系统的代码，和 0.187.0 的 three；另外只读放行仓库锁定的字体子集（fonts/ 下的 woff2，以及 routes/c-style/fonts/ 下的 woff2 与 fonts.json，许可和脚本拿不到）
const SERVED = ['beiming/', 'node_modules/three/build/'];
// core/kernel/ 共享数学核挂载点：只放行 .js/.mjs，符号链接与扩展名照旧过 realpathSync.native 校验
const KERNEL = 'core/kernel/';
const FRAME_WIRE = 'core/backends/page/frame-wire.mjs';
const FRAME_LAYERS = {
  color: ['f32', ['R', 'G', 'B', 'A']], depth: ['f32', ['Z']],
  normal: ['f32', ['X', 'Y', 'Z']], objectId: ['u32', ['id']],
};
const FONTS = 'fonts/', TITLE_FONTS = 'routes/c-style/fonts/';
const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.woff2': 'font/woff2' };
// 带错误码的错在页面里换成普通对象再过来：错误码过不了页面和 node 之间的序列化
const PAGE = `<!doctype html><meta charset="utf-8">
<script type="importmap">{ "imports": { "three": "/node_modules/three/build/three.module.js" } }</script>
<script type="module">
import { openSession } from '/beiming/host/page/runtime.js';
window.__open = async (cfg) => {
  try {
    window.__session = await openSession(cfg);
    return { ok: true, manifest: window.__session.manifest() };
  } catch (e) {
    if (!e.code) throw e;
    return { ok: false, code: e.code, message: e.message, load: e.load };
  }
};
</script>`;
const ENV_KEYS = ['lock', 'tier', 'workspace', 'filmDir'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pad = (n, width) => String(n).padStart(width, '0');
const rel = (abs) => relative(REPO, abs).split(sep).join('/');
// 字节拷成对齐的数组：Buffer 可能落在共用池里，起点不一定对齐到 4 字节
const typed = (T, bytes) => new T(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
/** 交错的数组里每 k 个数取第 at 个，排成一个通道；给了 lut 就拿取到的数查表（半浮点的位型换成数） */
function plane(data, k, at, lut) {
  const out = new (lut ? Float32Array : data.constructor)(data.length / k);
  for (let i = 0; i < out.length; i++) out[i] = lut ? lut[data[i * k + at]] : data[i * k + at];
  return out;
}

/**
 * 地址里的路径换成仓库里的文件，交回它的真实路径；不在放行目录里的、想跳出去的、文件不存在的返回 null。
 * 符号链接照它指到的真实文件再判一遍：真实路径必须还在那个放行目录（也取真实路径）下面、扩展名不变，链接跳出目录的拿不到。
 * repo 是仓库根，只有测试会换。
 */
export function resolveServed(urlPath, repo = REPO) {
  let path;
  try { path = decodeURIComponent(urlPath.split('?')[0]).replace(/^\/+/, ''); } catch { return null; }
  const abs = resolve(repo, path);
  const at = relative(repo, abs).split(sep).join('/'), ext = extname(abs);
  const dir = (MIME[ext] && SERVED.find((d) => at.startsWith(d)))
    || (at === FRAME_WIRE && 'core/backends/page/')
    || ((ext === '.js' || ext === '.mjs') && at.startsWith(KERNEL) && KERNEL)
    || (ext === '.woff2' && at.startsWith(FONTS) && FONTS)
    || ((ext === '.woff2' || at === `${TITLE_FONTS}fonts.json`) && at.startsWith(TITLE_FONTS) && TITLE_FONTS);
  if (!dir) return null;
  try {
    const real = realpathSync.native(abs);
    const root = realpathSync.native(resolve(repo, dir));
    if (at.startsWith('core/') && root !== resolve(realpathSync.native(repo), dir)) return null;
    if (at === FRAME_WIRE && real !== join(root, 'frame-wire.mjs')) return null;
    if (!real.startsWith(root + sep) || extname(real) !== ext) return null;
    if (dir === TITLE_FONTS && ext === '.json' && !real.endsWith(`${sep}fonts.json`)) return null;
    return real;
  } catch { return null; }
}

/** 起本机静态服务（只绑 127.0.0.1）。repo 是仓库根，只有测试会换 */
export async function startServer(repo = REPO) {
  const frameChannel = createBinaryFrameChannel();
  const server = await startFrameHttpServer(frameChannel, async (url) => {
    if (url === '/') return { headers: { 'content-type': 'text/html' }, body: PAGE };
    const file = resolveServed(url, repo);
    const body = file && await readFile(file).catch(() => null);
    return body && { headers: { 'content-type': MIME[extname(file)], 'cache-control': 'no-store' }, body };
  });
  let closing = null;
  channel('beiming.frame-http.listening').publish({ origin: server.origin, transport: server.transport });
  return {
    origin: server.origin,
    wsUrl: server.wsUrl,
    frameChannel,
    close: () => (closing ??= (async () => {
      frameChannel.clear();
      await server.close();
    })()),
  };
}

/**
 * 读进提供给帧源的卡。dirs 是卡目录，相对 beiming/（例如 cards/two-d/overlay-title）。每张卡的卡文件先过校验（泄露门禁、结构、CF 各条），
 * 再照锁文件的算法算内容哈希：卡目录全部文件按路径排序，各自的 SHA-256 连同路径再算一次。返回 { 卡名: { card, sha256 } }。
 */
export async function loadCards(dirs) {
  const library = {};
  for (const dir of dirs) {
    const abs = resolve(REPO, 'beiming', dir);
    if (!rel(abs).startsWith('beiming/')) throw new SourceError('usage.bad-argument', `卡目录 ${dir} 不在 beiming/ 里`);
    const names = (await readdir(abs, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => relative(abs, join(e.parentPath, e.name)).split(sep).join('/'));
    const hashes = {};
    for (const name of names) hashes[name] = sha256(await readFile(join(abs, name)));
    const card = JSON.parse(await readFile(join(abs, 'card.json'), 'utf8')), verdict = validateCard(card);
    if (!verdict.ok) throw new Error(`卡目录 ${dir} 的卡文件没过校验：${JSON.stringify({ schemaErrors: verdict.schemaErrors, violations: verdict.violations, leaks: verdict.leaks })}`);
    if (library[card.id]) throw new Error(`卡 ${card.id} 提供了两份`);
    library[card.id] = { card, sha256: hashCardContents(hashes) };
  }
  return library;
}

export const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const monoMs = () => Number(process.hrtime.bigint()) / 1e6;
const positiveMs = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback);
const combineSignals = (...signals) => { const a = signals.filter(Boolean); return a.length < 2 ? (a[0] ?? null) : AbortSignal.any(a); };
const closePageBounded = (page, timeoutMs = 5_000) => (
  page ? raceDeadline(Promise.resolve().then(() => page.close()).catch(() => {}), monoMs() + positiveMs(timeoutMs, 5_000), () => {}) : Promise.resolve()
);

/**
 * 起一个 three 帧源：一个浏览器进程。交回 { caps, open, stop }：caps 和 open 是帧源接口，stop 关掉这个进程（起、停进程不属于帧源接口）。
 * cards 是提供给这个帧源的卡目录（见 loadCards）；默认关闭 Playwright 信号接管（handleSignals=false），支持 signal 中止与单调时钟收尾上限。
 */
export async function startSource({ cards = [], handleSignals = false, signal, stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS, onCleanupStatus, pageHost } = {}) {
  // 注入宿主先过契约校验：非法 pageHost 在起服务、起浏览器等任何副作用之前 fail-closed
  const externalHost = pageHost === undefined ? null : validatePageHost(pageHost);
  const { angle } = resolveAngle();
  const stopLimit = positiveMs(stopTimeoutMs, DEFAULT_STOP_TIMEOUT_MS);
  signal?.throwIfAborted();
  const library = await loadCards(cards);
  signal?.throwIfAborted();
  const CAPS = caps(library);
  const server = await startServer();
  if (signal?.aborted) { await server.close(); throw signal.reason; }
  // 统一经 gpu.mjs 启动浏览器（launchServer + connect 持有受管进程句柄，默认关闭信号接管）
  let browser;
  try {
    // 注入了 pageHost 就走外部宿主（透传 signal/超时），否则维持仓内 launchBrowser 原行为
    browser = externalHost
      ? await launchPageHost(externalHost, { angle, handleSignals, signal, stopTimeoutMs: stopLimit, onCleanupStatus })
      : await launchBrowser({ angle, handleSignals, extraArgs: ['--mute-audio'], signal, stopTimeoutMs: stopLimit, onCleanupStatus });
  } catch (e) {
    await server.close().catch(() => {
      onCleanupStatus?.({ incomplete: true, timedOut: false, error: 'static-server-close-failed' });
      if (e && typeof e === 'object' && Object.isExtensible(e)) e.cleanupIncomplete = true;
    });
    throw e;
  }
  if (signal?.aborted) { await closeBrowserBounded(browser, stopLimit).catch(() => {}); await server.close().catch(() => {}); throw signal.reason; }

  const sourceController = new AbortController();

  async function open(liveInput, liveEnv, { signal: openSignal } = {}) {
    const effOpenSignal = combineSignals(sourceController.signal, signal, openSignal);
    effOpenSignal?.throwIfAborted();
    // lock 必须写出来，哪怕是 null：忘了传当场报错
    const missing = ENV_KEYS.filter((k) => liveEnv?.[k] === undefined);
    if (missing.length) throw new SourceError('usage.bad-argument', `env 缺 ${missing.join('、')}`);
    // 会话只认打开时拍下的这一份：调用方之后再改原对象，这边的预检、页面里的会话、层文件目录都不跟着变
    const input = structuredClone(liveInput), env = structuredClone(Object.fromEntries(ENV_KEYS.map((k) => [k, liveEnv[k]])));
    const locked = planOpen(CAPS, input, env, library);
    // shortcut: 入口文件经本机静态服务进页面，片子描述所在的目录必须在放行的目录里；要装别处的片子时给静态服务加一个挂载点
    const filmDir = rel(resolve(env.filmDir));
    if (!SERVED.some((dir) => `${filmDir}/`.startsWith(dir))) throw new SourceError('usage.bad-argument', 'env.filmDir 不在页面宿主放行的目录里');

    const pagePromise = browser.newPage();
    let page;
    try {
      page = await raceAbort(pagePromise, effOpenSignal);
    } catch (e) {
      if (effOpenSignal?.aborted) pagePromise.then((p) => closePageBounded(p, Math.min(stopLimit, 5_000)), () => {});
      throw e;
    }
    let manifest, names, probes;
    try {
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await raceAbort(page.goto(`${server.origin}/`), effOpenSignal);
      await raceAbort(
        page.waitForFunction(() => window.__open, null, { timeout: 30000 }).catch(() => { throw new Error(`页面运行时没装起来：${errors.join('；') || '超时'}`); }),
        effOpenSignal,
      );
      const opened = await raceAbort(
        page.evaluate((cfg) => window.__open(cfg), { input, env: { lock: env.lock, tier: env.tier }, filmBase: `${server.origin}/${filmDir}/`, cards: library }),
        effOpenSignal,
      );
      // 固定装载脚本半路失败时，它到那时为止记的账跟着错一起交回（load）
      if (!opened.ok) throw Object.assign(new SourceError(opened.code, opened.message), opened.load ? { load: opened.load } : {});
      manifest = opened.manifest;
      names = manifest.entities.map((e) => e.name);
      probes = planProbes('three', input.shot.params?.sceneProbes, manifest.frames, names);
    } catch (e) {
      await closePageBounded(page, Math.min(stopLimit, 5_000));
      throw e;
    }

    let renders = 0, closed = false;
    return {
      manifest: () => structuredClone(manifest),

      /** 渲一帧：各层写到 env.workspace 下面的 r<这个会话第几次成功的 render>-f<帧号>/<通道名>.<类型>，交回元数据和层引用 */
      async render(f, opts, want, { signal: renderSignal } = {}) {
        const effRenderSignal = combineSignals(sourceController.signal, signal, openSignal, renderSignal);
        effRenderSignal?.throwIfAborted();
        // 进页面之前先在这边判一遍：Date、Map 这类实例过序列化会变成 {}，显式 null 也不能被吞成没写。
        // 进页面的是判过的那份纯数据快照，不是调用方的原对象：原型上的值、不可枚举的键过序列化会丢，两边要读到同一份
        const { renderOpts, layers: expectedLayers, size } = planRender(CAPS, input.shot, input.output.size, env.tier, opts, want, locked);
        const transferId = server.frameChannel.newId();
        const received = new Map();
        try {
          const res = await raceAbort(
            page.evaluate((args) => window.__session.render(...args), [f, renderOpts, want, { probes, transferId, wsUrl: server.wsUrl }]),
            effRenderSignal,
          );
          effRenderSignal?.throwIfAborted();
          if (!res.ok) throw new SourceError(res.code, res.message);
          const dir = `r${pad(renders++, 3)}-f${pad(f, 4)}`, layers = {}, channels = {};
          const save = async (file, bytes) => { await writeFile(join(env.workspace, file), bytes); return { file, hash: `sha256:${sha256(bytes)}` }; };
          const receive = (name, length) => {
            const bytes = server.frameChannel.take(transferId, name);
            received.set(name, bytes);
            if (bytes.length !== length) throw new Error(`帧层 ${name} 字节数应为 ${length}，实收 ${bytes.length}`);
          };
          if (Object.keys(res.layers).length !== expectedLayers.length) throw new Error('帧层数量与请求不符');
          const pixels = size[0] * size[1];
          for (const name of expectedLayers) {
            const layer = res.layers[name], [type, components] = FRAME_LAYERS[name];
            if (layer?.transfer !== name || layer.type !== type || JSON.stringify(layer.components) !== JSON.stringify(components)
              || JSON.stringify(layer.size) !== JSON.stringify(size)) throw new Error(`帧层 ${name} 描述与请求不符`);
            receive(name, pixels * components.length * 4);
          }
          const extras = [];
          if (input.shot.colorRef === 'scene' && expectedLayers.includes('color')) {
            extras.push(['rgba16f', pixels * 8]);
            if (expectedLayers.includes('objectId')) extras.push(['objectId2x', pixels * 16]);
          }
          if (Object.keys(res.extra ?? {}).length !== extras.length) throw new Error('附加帧层数量与请求不符');
          for (const [name, length] of extras) {
            if (res.extra[name]?.transfer !== name) throw new Error(`附加帧层 ${name} 描述与请求不符`);
            receive(name, length);
          }
          if (received.size) await mkdir(join(env.workspace, dir), { recursive: true });
          for (const [name, l] of Object.entries(res.layers)) {
            const bytes = received.get(name);
            const { file, hash } = await save(`${dir}/${name}.${l.type}`, bytes);
            layers[name] = { file, shape: [l.size[1], l.size[0], l.components.length], components: l.components, hash };
            if (res.extra && name !== 'color') {
              const data = typed(l.type === 'u32' ? Uint32Array : Float32Array, bytes);
              l.components.forEach((c, at) => { channels[`${name}.${c}`] = plane(data, l.components.length, at); });
            }
          }
          if (!res.extra) return { meta: res.meta, layers };

          // 场景参考通路：页面送出来的半浮点成片解成数，连同这一帧的辅助层落成一个线性的 EXR（32 位浮点通道，不压缩）
          const [w, h] = res.layers.color.size;
          const half = typed(Uint16Array, received.get('rgba16f'));
          ['R', 'G', 'B', 'A'].forEach((c, at) => { channels[`color.${c}`] = plane(half, 4, at, HALF_FLOATS); });
          let objectId2x;
          if (res.extra.objectId2x) {
            const bytes = received.get('objectId2x');
            objectId2x = { ...await save(`${dir}/objectId2x.u32`, bytes), shape: [2 * h, 2 * w, 1], components: ['id'] };
            channels['objectId2x.coverage'] = coverage2x(channels['objectId.id'], typed(Uint32Array, bytes), [w, h]);
          }
          const exr = { ...await save(`${dir}/frame.exr`, writeExr({ width: w, height: h, channels })), channels: Object.keys(channels).sort() };
          return { meta: res.meta, layers, exr, ...(objectId2x && { objectId2x }) };
        } finally {
          for (const bytes of received.values()) server.frameChannel.release(bytes);
          server.frameChannel.drop(transferId);
        }
      },

      /**
       * 场景查询，在 (f, sub = 0) 上答（帧源接口契约 3.7）：bbox3d、anchor、belowGround，算式见 measure.js 的 answerQuery。
       * 先判帧号，再判查询：没声明的种类报 contract.unsupported-query，错上的 next 是替代办法。进页面的是判过的纯数据快照
       */
      async query(f, q) {
        planFrame(manifest.frames, f);
        const res = await page.evaluate(([frame, snap]) => window.__session.query(frame, snap), [f, planQuery(CAPS, q, manifest.entities.map((e) => e.name)).q]);
        if (!res.ok) throw new SourceError(res.code, res.message, res.next);
        return res.result;
      },

      async probe(f, q) {
        planFrame(manifest.frames, f);
        const plan = planProbe('three', q, manifest.frames, names);
        return page.evaluate(([frame, p]) => globalThis.__session.probe(frame, p), [f, plan]);
      },

      async close() {
        if (closed) return;
        closed = true;
        await closePageBounded(page, Math.min(stopLimit, 5_000));
      },
    };
  }

  let stopPromise = null;
  return {
    caps: () => withProbeCaps(caps(library)),
    open,
    stop: ({ timeoutMs = stopLimit } = {}) => (stopPromise ??= (async () => {
      if (!sourceController.signal.aborted) sourceController.abort(new RenderError('signal.sigterm', '页面宿主正在停止'));
      let firstErr;
      try { await closeBrowserBounded(browser, timeoutMs); } catch (e) { firstErr = e; }
      finally { try { await server.close(); } catch (e) { firstErr ??= e; } }
      if (firstErr !== undefined) throw firstErr;
    })()),
  };
}
