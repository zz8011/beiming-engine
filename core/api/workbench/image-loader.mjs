// 北冥引擎 · 工作台取图：受保护的画面地址带着令牌去取，换成用完能收回的本页地址。
// SPDX-License-Identifier: MIT

export const DEFAULT_MAX_IMAGE_CACHE_ENTRIES = 64;

/**
 * Fetch protected same-origin `/v1/*` images with Bearer auth into revocable Object URLs.
 * Foreign origins never receive the Bearer token.
 */
export function createAuthImageLoader({
  token = '', baseUrl = '', fetchImpl = globalThis.fetch,
  URLImpl = globalThis.URL, AbortControllerImpl = globalThis.AbortController,
  maxCacheEntries = DEFAULT_MAX_IMAGE_CACHE_ENTRIES,
} = {}) {
  const cleanToken = String(token ?? '').trim();
  const normalizedBaseUrl = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  const cacheLimit = Number.isInteger(maxCacheEntries) && maxCacheEntries > 0
    ? maxCacheEntries
    : DEFAULT_MAX_IMAGE_CACHE_ENTRIES;
  const cache = new Map(), inFlight = new Map(), controllers = new Set(), pinned = new Set();
  let disposed = false;

  function resolveProtectedUrl(rawUrl) {
    if (!cleanToken || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
    const baseCandidate = normalizedBaseUrl
      || (globalThis.location?.origin && globalThis.location.origin !== 'null' ? globalThis.location.origin : '');
    // 无 baseUrl 时只放行同源 /v1/ 相对路径；有 baseUrl 但不可解析或 origin 不透明（data:/file:/协议相对等）
    // 一律 Fail-Closed，绝不回落成字符串拼接——否则形如 //evil 的 baseUrl 会把 Bearer 带到外站。
    if (!baseCandidate) return trimmed.startsWith('/v1/') ? trimmed : null;
    if (typeof URLImpl !== 'function') return null;
    let parsedBase;
    try { parsedBase = new URLImpl(baseCandidate); }
    catch { return null; }
    const apiOrigin = parsedBase.origin;
    if (!apiOrigin || apiOrigin === 'null') return null;
    try {
      const parsed = new URLImpl(trimmed, `${baseCandidate.replace(/\/+$/, '')}/`);
      return parsed.origin === apiOrigin && parsed.pathname.startsWith('/v1/') ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function revokeUrl(objUrl) {
    if (objUrl && typeof URLImpl?.revokeObjectURL === 'function') URLImpl.revokeObjectURL(objUrl);
  }

  // rev 版本化缓存键：film rev 递增后同一 URL 的图要重新取，不复用旧 rev 的对象 URL。
  function cacheKeyFor(targetUrl, rev) {
    return rev === undefined || rev === null ? targetUrl : `${targetUrl}\u0000rev=${String(rev)}`;
  }

  // 绑定结算后补一轮淘汰：并发期全部 pin 时 setCacheEntry 只能跳过，结算后必须收口，否则缓存永久超限。
  const schedule = typeof queueMicrotask === 'function' ? queueMicrotask : (fn) => { Promise.resolve().then(fn); };

  function evictOverLimit() {
    while (cache.size > cacheLimit) {
      let victim = null;
      for (const [k, url] of cache) { if (!pinned.has(url)) { victim = k; break; } }
      // 全是「已 createObjectURL 但尚未绑定到 img」的 URL：等它们绑定后由补淘汰收口。
      if (victim === null) break;
      const evictedUrl = cache.get(victim);
      cache.delete(victim);
      revokeUrl(evictedUrl);
    }
  }

  function setCacheEntry(key, objUrl) {
    if (cache.has(key)) {
      const prev = cache.get(key);
      cache.delete(key);
      if (prev && prev !== objUrl) revokeUrl(prev);
    }
    cache.set(key, objUrl);
    evictOverLimit();
  }

  function bindImage(img, rawUrl, rev) {
    if (!img || !rawUrl) return Promise.resolve(null);
    const targetUrl = resolveProtectedUrl(rawUrl);
    if (!targetUrl || typeof fetchImpl !== 'function' || typeof URLImpl?.createObjectURL !== 'function') {
      img.src = rawUrl;
      return Promise.resolve(rawUrl);
    }
    const key = cacheKeyFor(targetUrl, rev);
    const cached = cache.get(key);
    if (cached) {
      cache.delete(key);
      cache.set(key, cached);
      img.src = cached;
      return Promise.resolve(cached);
    }
    let pending = inFlight.get(key);
    if (!pending) {
      const ac = typeof AbortControllerImpl === 'function' ? new AbortControllerImpl() : null;
      if (ac) controllers.add(ac);
      pending = Promise.resolve()
        .then(() => fetchImpl(targetUrl, { headers: { authorization: `Bearer ${cleanToken}` }, ...(ac ? { signal: ac.signal } : {}) }))
        .then(async (res) => {
          const blob = res?.ok && !disposed && typeof res.blob === 'function' ? await res.blob() : null;
          if (!blob || disposed) return null;
          const objUrl = URLImpl.createObjectURL(blob);
          pinned.add(objUrl);
          setCacheEntry(key, objUrl);
          return objUrl;
        })
        .catch(() => null)
        .finally(() => { inFlight.delete(key); if (ac) controllers.delete(ac); });
      inFlight.set(key, pending);
    }
    if (img.dataset) img.dataset.authSrc = targetUrl;
    return pending.then((objUrl) => {
      if (objUrl && !disposed) img.src = objUrl;
      if (objUrl) {
        pinned.delete(objUrl);
        // 绑定结算后异步补淘汰：不在绑定同 tick revoke 刚绑上的 URL（此时 img 可能尚未读 blob）。
        if (cache.size > cacheLimit) schedule(evictOverLimit);
      }
      return objUrl;
    });
  }

  function dispose() {
    disposed = true;
    for (const ac of controllers) ac.abort();
    controllers.clear();
    inFlight.clear();
    for (const objUrl of cache.values()) revokeUrl(objUrl);
    cache.clear();
    pinned.clear();
  }

  return { bindImage, dispose, cache };
}
