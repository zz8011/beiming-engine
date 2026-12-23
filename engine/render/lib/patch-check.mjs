// 北冥引擎 · 片段补丁没命中算构建失败（FX22）：engine/shade/patch.js 的补丁（inject / patchVertex / quantizeShadow）与 engine/look/compose.js 的
// 纸纹变体是按 three / 引擎着色器里的一段原文找位置的，原文变了就抛 ShaderPatchError。判失败只认一样东西：
//   patch.js 模块闭包里的记录。抛错的地方在构造错误时就记一条 { fn, anchor, message }，页面代码没有写它的入口（不在 globalThis 上，
//   也没有导出写入函数），页面把异常接住、把 console.error 静音、照常画回退帧都抹不掉；页面自己往哪个全局键上塞东西都不算。
//   读法：在页面里按模块地址 import 同一个模块实例，读它的 inject.patchErrors()（patchCheck，有记录就抛）。哪些地址算 patch.js 由渲染器这边定，
//   页面说了不算：
//   ① 页面实际请求过、路径以 /shade/patch.js 结尾的地址（isPatchModule；作品站把 engine/ 拷到别处、作品自带另一版 engine 副本也认得）；
//   ② 页面实际加载过、响应内容与引擎的 engine/shade/patch.js 原文逐字相同的脚本（路径认不出的写法：//patch.js、大小写不同、patch%2Ejs、
//     改了名的副本）。内容在渲染器这边比（watchPatchModules 听 response），页面的 CSP、改写 fetch 都碰不到。
//   ③ 登记口，只用来补 #片段。同一个地址带上不同的 #片段 导入，浏览器各起一个模块实例、各记各的，而请求地址里没有 #片段。所以开页面时先于
//     页面任何脚本放一个登记口 globalThis.__bmShadePatchSink（patchSink），patch.js 每个实例求值时把自己的模块地址（import.meta.url）登记进去：
//     登记过的删不掉、换不掉，取出来要这一页的随机口令（只有渲染器有）。谁都能调登记口，所以登记的东西不直接信：只收地址（塞函数的不收：
//     页面自造一个读出口，回空消息挡不住真记录、回合成消息也冒充不了），而且去掉 #片段 之后要是 ① ② 认下来的地址才读；页面登记一个自己没加载过的
//     地址，渲染器不去 import。patch.js 的地址换个 #片段 再登记一次，读到的只是一个没出过错的新实例。
//   ④ 登记的 blob: / data: 地址只按正文核验。创建 Blob 地址时在内存中读取并缓存比对结果，data: 直接解码。
//     即使页面设置 connect-src 'none' 或随即注销 Blob 地址，也只读取正文与引擎源码相同的模块。
//   没有登记口的页面（不是 watchPatchModules 开的）只有按资源加载记录找的 ① 。
//   出帧都是经 page.evaluate 驱动 render(t) 的（page.mjs 的 renderFrame 与收尾、lib/yuv.mjs 的 GPU 直出 / 超采样、工具自己调的），
//   所以读法只装在一处：watchPatchModules 给这一页的 page.evaluate 加一道守卫，每次把结果交回调用方之前先读一遍，各出帧路径不用
//   各自记得调，以后新加的也漏不掉；page.mjs 另在置 READY 之后读一次（那之前没有 evaluate），capture 截完图再读一次（截图走 CDP、不经
//   evaluate：render(t) 返回之后才冒出来的错在这里拦）。没加载过 patch.js 的页面也读登记口
//   （每次 evaluate 多一个来回，登记口是空的），不 import、不多发请求。
// 机器前缀 PATCH_TAG 只用来给已经致命的错归类（未捕获的异常、render(t) 抛的错：failure.shader-error 而不是 page-error / render-throw）；
// console.error 里带前缀的只是线索，page.mjs 当场去读上面的记录，记录里没有就不判（页面自己打一行带前缀的字不算）。
// 都判 failure.shader-error（退出码 1），这一帧不留图。--allow-gl-errors 不放行：它是调试时带着 GLSL 编译错误先出图用的；
// 补丁没命中出的是「没打补丁的着色器」，画面错了却没有任何编译错误。
// shortcut: 主文档可核验同源 iframe 创建的 Blob 地址；跨源 frame 或 Worker 创建的地址未登记。若出片依赖这些地址或在子上下文中执行模块，需接入对应上下文。
// shortcut: 不防页面改写运行环境：内建原型（Array.prototype.push 之类，patch.js 自己记录也靠它）、静态方法与全局（Promise.allSettled、URL…）；要防得把记录与读法挪出页面的执行环境。
// shortcut: 不防页面用 import map 把某个 patch.js 地址改指到别的模块：同样的手法能把引擎的 patch.js 整个换成不抛错的，页面里怎么读都拦不住。
// shortcut: 作品自己在一个路径以 /shade/patch.js 结尾的地址上放一个模块并加载它，等于自称是引擎的 patch.js：它报的带机器前缀的记录照认（① 的口径，
//   为的是别的版本的 engine 副本记的错不漏）。
//   改过的 patch.js 副本放在别的路径上（或装进 blob:）时都不认，它记的错读不到；真有作品这样用时把那一版的原文也拿来比。
//
//   PATCH_TAG                         与 engine/shade/patch.js 里的字面量一致（那是页面端模块，不从这里导入）
//   isPatchModule(url)                这个请求是不是 engine/shade/patch.js（按路径结尾认，作品站把 engine/ 拷到别处也认得）
//   patchSink({ secret, source })     在页面里执行（addInitScript）：放登记口 { register(模块地址), read(口令) → Promise<[{ url, genuine }]> }；source 是 patch.js 的原文，
//                                     genuine：blob: / data: 地址核下来的结果（④），别的地址是 null（由 ③ 按渲染器认下来的地址核）
//   watchPatchModules(page) → Promise 开页面时调（openFilm，要在 goto 之前等它）：放登记口、记下这一页加载过的 patch.js 地址（① ②），并给 page.evaluate 加守卫（见上）；
//                                     evaluate 自己失败时也先读，有记录抛 failure.shader-error（render(t) 抛的补丁错不归 render-throw），没有再抛原错
//   patchCheck(page, where?)          读记录，有一条就抛 failure.shader-error。没被 watchPatchModules 看着的页面（调用方自己开的）
//                                     改在页面里按资源加载记录找 patch.js 的地址，不跳过
//   meterPatchChecks(page, { pause, resume } | null)   计量边界：守卫读记录的那段前后调 pause / resume，显卡秒扣掉检查耗时
//   evaluateReturning(page, onReturn, fn, arg) → Promise   经守卫 evaluate；结果交回主机那一刻（读记录之前）调 onReturn（出帧路径记读回完成）
//   readPatchErrors({ urls, re, secret }) → Promise<[{ fn, anchor, message }]>   在页面里执行（page.evaluate）：urls 是渲染器认下来的 patch.js 地址（不带 #片段），
//                                     null = 按 re 在 performance 的资源记录里找；secret 是这一页登记口的口令（没有登记口的不用给）
//   patchMiss(src, where?) → RenderError | null   src 是记录数组，或页面的报错文字（可带堆栈）；都只认带 PATCH_TAG 的（数组里不看排第几，有几条算几处）；where 写在信息前面
import { readFile } from 'node:fs/promises';
import { RenderError } from './errors.mjs';

export const PATCH_TAG = '[BEIMING_SHADER_PATCH_ERROR]';

const PATCH_MODULE = /^[^?#]*\/shade\/patch\.js([?#]|$)/, WATCHED = new WeakMap();   // page → { urls: 这一页加载过、认下来的 patch.js 地址, pending: 还在比正文的响应, evaluate: 没加守卫的 page.evaluate, secret: 登记口的口令, boundary: 计量边界 }
export const isPatchModule = url => PATCH_MODULE.test(String(url));

// 同一个地址再 import 一次拿到的是页面模块表里的同一个实例；加载失败的（404）页面自己也没加载成，不会有记录
// shortcut: urls 为 null 时靠 performance 的资源记录找模块，页面资源超过缓冲（默认 250 条）或自己清过记录就找不全；出片入口都走 watchPatchModules，自己开页面出片的调用方多起来时也改成先 watch。
export const readPatchErrors = async ({ urls, re, secret }) => {
  const requested = urls ?? performance.getEntriesByType('resource').map(e => e.name).filter(n => new RegExp(re).test(n));
  const found = requested.filter(url => !/^(?:blob|data):/i.test(url)), known = new Set(found);
  const more = (await globalThis.__bmShadePatchSink?.read(secret) ?? []).filter(r => r.genuine ?? known.has(r.url.split('#')[0])).map(r => r.url);   // 登记口只补 #片段，外加核过的 blob: / data:
  const mods = await Promise.allSettled([...new Set([...found, ...more])].map(u => import(u)));
  return [...new Set(mods.map(m => m.value?.inject?.patchErrors))].flatMap(read => read?.() ?? [])   // Set：两个地址落到同一个实例的只读一次
    .map(r => ({ fn: String(r.fn), anchor: String(r.anchor), message: String(r.message) }));
};

export function patchSink({ secret, source }) {
  const seen = new Map(), blobs = new Map();
  const { apply } = Reflect, create = URL.createObjectURL, text = Blob.prototype.text;
  const size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size').get;
  const sourceSize = source === null ? -1 : new TextEncoder().encode(source).length;
  let topSink;
  try { topSink = globalThis.top?.__bmShadePatchSink; } catch { /* 跨源顶层窗口不可访问。 */ }
  URL.createObjectURL = function (obj) {
    const url = apply(create, this, arguments);
    try {
      // 只读与源码等长的 Blob，只保留核验结果。立即注销地址也不影响已开始的内存读取。
      if (apply(size, obj, []) === sourceSize) {
        const matches = apply(text, obj, []).then(body => body === source, () => false);
        blobs.set(url, matches);
        topSink?.recordBlob(secret, url, matches);
      }
    } catch { /* MediaSource 等非 Blob 对象也可创建地址。 */ }
    return url;
  };
  function genuine(url) {
    if (!/^(?:blob|data):/i.test(url)) return null;
    try {
      const addr = new URL(url);
      addr.hash = '';
      if (addr.protocol === 'blob:') return blobs.get(addr.href) ?? false;
      const comma = addr.href.indexOf(',');
      if (comma < 0 || source === null) return false;
      const body = decodeURIComponent(addr.href.slice(comma + 1).replace(/%(?![\da-f]{2})/gi, '%25'));
      if (!/;\s*base64\s*$/i.test(addr.href.slice(5, comma))) return body === source;
      const bytes = Uint8Array.from(atob(body), c => c.charCodeAt(0));
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) === source;
    } catch { return false; }
  }
  Object.defineProperty(globalThis, '__bmShadePatchSink', { value: Object.freeze({   // defineProperty 默认不可写、不可重配、不可枚举
    recordBlob(key, url, matches) { if (key === secret) blobs.set(url, matches); },
    register(url) { if (typeof url === 'string' && !seen.has(url)) seen.set(url, genuine(url)); },
    read: async key => key === secret ? Promise.all([...seen].map(async ([url, genuine]) => ({ url, genuine: await genuine }))) : [],
  }) });
}

export async function watchPatchModules(page) {
  const urls = new Set(), pending = new Set(), evaluate = page.evaluate.bind(page), secret = crypto.randomUUID();
  WATCHED.set(page, { urls, pending, evaluate, secret });
  // 渲染器被单独拷走、旁边没有 engine/shade 时（测试里的最小仓库）读不到原文：只剩按路径认的那一路
  const source = await readFile(new URL('../../shade/patch.js', import.meta.url), 'utf8').catch(() => null), size = String(Buffer.byteLength(source ?? ''));
  await page.addInitScript(patchSink, { secret, source });
  page.on('request', r => { if (isPatchModule(r.url())) urls.add(r.url().split('#')[0]); });
  page.on('response', r => {
    const h = r.headers();
    // 只取脚本，长度对不上的不用取正文（压缩过的响应长度不算数，照取）
    if (source === null || r.request().resourceType() !== 'script' || (h['content-length'] && !h['content-encoding'] && h['content-length'] !== size)) return;
    const p = r.text().then(text => { if (text === source) urls.add(r.url().split('#')[0]); }, () => {}).finally(() => pending.delete(p));   // 页面已关之类取不到正文的：不认
    pending.add(p);
  });
  page.evaluate = (...args) => guarded(page, args, null);
}

// 守卫：evaluate 的结果交回调用方之前读一遍补丁记录（evaluate 自己失败时也先读）。onReturn 在页面把结果交回主机的那一刻调，
// 早于读记录；读记录那段按这一页登记的计量边界扣掉（meterPatchChecks）。补丁失败的判定与没有计量时完全一样
async function guarded(page, args, onReturn) {
  const { evaluate } = WATCHED.get(page);
  let out;
  try { out = await evaluate(...args); } catch (e) {
    await meteredCheck(page).catch(miss => { if (miss instanceof RenderError) throw miss; });   // 页面已关之类读不了的：抛原来的错
    throw e;
  }
  onReturn?.();
  await meteredCheck(page);
  return out;
}
async function meteredCheck(page) {
  const boundary = WATCHED.get(page)?.boundary;
  boundary?.pause();
  try { await patchCheck(page); } finally { boundary?.resume(); }
}

// 计量边界（显卡秒，口径见 lib/usage.mjs）：出帧的一路给自己的页面登记 { pause(), resume() }，守卫每次读补丁记录前后各调一次，
// 检查耗时单独扣掉；传 null 撤掉。没被 watchPatchModules 看着的页面没有守卫，登记不起作用
export function meterPatchChecks(page, boundary) {
  const st = WATCHED.get(page);
  if (st) st.boundary = boundary;
}

// 经守卫驱动一次 evaluate，像素等结果从页面交回主机的那一刻（守卫读补丁记录之前）调 onReturn：出帧路径在这里记读回完成，
// 之后读记录时取消也不漏记这一帧。没被看着的页面照常 evaluate，返回后调 onReturn
export async function evaluateReturning(page, onReturn, ...args) {
  if (WATCHED.has(page)) return guarded(page, args, onReturn);
  const out = await page.evaluate(...args);
  onReturn?.();
  return out;
}

export async function patchCheck(page, where = '') {
  const { urls, pending, secret, evaluate = page.evaluate.bind(page) } = WATCHED.get(page) ?? {};   // 自己读用没加守卫的 evaluate
  if (pending) await Promise.all(pending);   // 还在比正文的响应先等完
  const miss = patchMiss(await evaluate(readPatchErrors, { urls: urls ? [...urls] : null, re: PATCH_MODULE.source, secret }), where);
  if (miss) throw miss;
}

export function patchMiss(src, where = '') {
  const hits = (Array.isArray(src) ? src.map(r => String(r?.message ?? r ?? '')) : String(src ?? '').split('\n')).filter(l => l.includes(PATCH_TAG)), line = hits[0];
  if (!line) return null;
  const more = Array.isArray(src) && hits.length > 1 ? `（共 ${hits.length} 处）` : '';
  return new RenderError('failure.shader-error', `${where}着色器补丁没命中（构建失败）：${line.replace(/^(Uncaught )?(\w*Error: )?/, '').replace(PATCH_TAG, '').trim().slice(0, 300)}${more}`, {
    hint: 'three 升级或改了着色器之后，补丁按原文找的那段片段没了：对照报错里的锚点改 engine/shade/patch.js（或报错点名的模块），再在引擎仓库里跑 node engine/look/r187-look-regression.mjs 复核两版；不能跳过，也不能用 --allow-gl-errors 放行',
  });
}
