// 北冥 QA · shotcheck：镜头级确定性门禁（纯 Node，零外部依赖，无 YUV 转换）。
//   1) blockDiff16(ref, cand)：16 位 RGB（0..65535）的 16×16 块差五维门禁 largest_block / mean_block / mean_pixel / far_pixels / flicker，单位 0..100 百分比点；
//   2) mustSeeOk：ID Pass 里关键主体占比 >= 0.1%（MUST_SEE_MIN_COVERAGE），被遮挡 / 出画判 FAIL，darkWhitelist 按帧区分有意暗场。
// PNG 读口走 core/foundation/png.mjs：APNG（acTL/fcTL/fdAT）与 eXIf 在那里 Fail-Closed 拒收（PngError.code = 'png.forbidden-chunk'）。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { decodePng16 } from '../../core/foundation/png.mjs';
export const BLOCK_SIZE = 16;
export const FAR_CHANNEL_DELTA = 8;          // 8 位等效：任一通道差 > 8 的像素算 far pixel
export const MUST_SEE_MIN_COVERAGE = 0.001;  // 0.1% 画面占比
export const DEFAULT_THRESHOLDS = Object.freeze({ largest_block: 2.0, mean_block: 0.5, mean_pixel: 1.0, far_pixels: 0.5, flicker: 2.0 });
export const THRESHOLD_KEYS = Object.freeze(Object.keys(DEFAULT_THRESHOLDS));
const SCALE = 100 / 65535, bad = (code, message) => Object.assign(new Error(message), { code });
const round4 = v => Math.round(v * 1e4) / 1e4;
const isPngBytes = v => Buffer.isBuffer(v) || (v instanceof Uint8Array && v.length >= 8 && v[0] === 0x89 && v[1] === 0x50 && v[2] === 0x4e && v[3] === 0x47);
const isFrame = v => v && typeof v === 'object' && Number.isInteger(v.width) && Number.isInteger(v.height) && v.width > 0 && v.height > 0 && v.data;
/** PNG 字节或 { width, height, data }（Uint16Array 0..65535 或 Uint8Array 0..255 ×257；1/3/4 通道）→ RGB16 帧。 */
export function toFrame16(input, label = 'frame') {
  if (isPngBytes(input)) { const f = decodePng16(input); return { width: f.width, height: f.height, data: f.data }; }
  if (!isFrame(input)) throw bad('shotcheck.bad-frame', `${label} 要是 PNG 字节或 { width, height, data }（正整数宽高 + 像素数组）`);
  const n = input.width * input.height, raw = input.data, isU16 = raw instanceof Uint16Array;
  if (!isU16 && !(raw instanceof Uint8Array) && !(raw instanceof Uint32Array)) throw bad('shotcheck.bad-frame', `${label}.data 要是 Uint16Array / Uint8Array / Uint32Array`);
  const ch = raw.length / n;
  if (ch !== 1 && ch !== 3 && ch !== 4) throw bad('shotcheck.bad-frame', `${label}.data 长度 ${raw.length} 与画幅 ${input.width}×${input.height} 不符（应为 1 / 3 / 4 通道）`);
  const data = new Uint16Array(n * 3), at = i => (isU16 ? raw[i] : (raw[i] > 255 ? raw[i] : raw[i] * 257));
  for (let i = 0; i < n; i++) {
    if (ch === 1) { const v = at(i); data[i * 3] = data[i * 3 + 1] = data[i * 3 + 2] = v; }
    else { data[i * 3] = at(i * ch); data[i * 3 + 1] = at(i * ch + 1); data[i * 3 + 2] = at(i * ch + 2); }
  }
  return { width: input.width, height: input.height, data };
}
function sameSize(a, b, what) {
  if (a.width !== b.width || a.height !== b.height) throw bad('shotcheck.size-mismatch', `${what}画幅不同：${a.width}×${a.height} 与 ${b.width}×${b.height}（必须同分辨率才能逐像素比）`);
}
function thresholdsOf(opts) {
  const t = { ...DEFAULT_THRESHOLDS }, src = opts?.thresholds ?? {};
  for (const k of THRESHOLD_KEYS) if (src[k] !== undefined) {
    if (typeof src[k] !== 'number' || !Number.isFinite(src[k]) || src[k] < 0) throw bad('shotcheck.bad-threshold', `阈值 ${k} 要是 >= 0 的有限数，收到 ${src[k]}`);
    t[k] = src[k];
  }
  return t;
}
/** 两帧 16 位 RGB 的 16×16 块差五维门禁：阈值走 opts.thresholds；第 5 维 flicker 由 opts.flicker（flicker16 实测值）传入。 */
export function blockDiff16(refInput, candInput, opts = {}) {
  const ref = toFrame16(refInput, 'ref'), cand = toFrame16(candInput, 'cand');
  sameSize(ref, cand, 'ref/cand ');
  const { width: W, height: H } = ref, n = W * H, bs = opts.blockSize ?? BLOCK_SIZE;
  if (!Number.isInteger(bs) || bs <= 0) throw bad('shotcheck.bad-block-size', `blockSize 要是正整数，收到 ${bs}`);
  const farDelta = typeof opts.farDelta === 'number' && opts.farDelta >= 0 ? opts.farDelta : FAR_CHANNEL_DELTA, farLimit = farDelta * 257;
  const thresholds = thresholdsOf({ thresholds: opts.thresholds });
  const bx = Math.ceil(W / bs), blocks = bx * Math.ceil(H / bs);
  const blockSum = new Float64Array(blocks), blockCnt = new Uint32Array(blocks);
  let pixelSum = 0, farCount = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    const dr = Math.abs(ref.data[i] - cand.data[i]), dg = Math.abs(ref.data[i + 1] - cand.data[i + 1]), db = Math.abs(ref.data[i + 2] - cand.data[i + 2]);
    const d = (dr + dg + db) / 3 * SCALE, b = Math.floor(y / bs) * bx + Math.floor(x / bs);
    pixelSum += d; if (dr > farLimit || dg > farLimit || db > farLimit) farCount++;
    blockSum[b] += d; blockCnt[b]++;
  }
  let largest = 0, bTotal = 0;
  for (let b = 0; b < blocks; b++) { if (!blockCnt[b]) continue; const m = blockSum[b] / blockCnt[b]; if (m > largest) largest = m; bTotal += m; }
  // 判定一律用未舍入全精度浮点值与阈值比较（只有 mustSeeOk 的展示字段才 round4）：0 → 1 的单通道差不能因舍入成 0 漏判，2.0000x 不能舍成 2 绕过上限
  if (opts.flicker !== undefined && (typeof opts.flicker !== 'number' || !Number.isFinite(opts.flicker) || opts.flicker < 0)) throw bad('shotcheck.bad-threshold', `flicker 实测值要是 >= 0 的有限数，收到 ${opts.flicker}`);
  const metrics = { largest_block: largest, mean_block: bTotal / blocks, mean_pixel: pixelSum / n, far_pixels: farCount / n * 100, flicker: opts.flicker === undefined ? null : opts.flicker };
  const violations = THRESHOLD_KEYS.filter(k => metrics[k] !== null && metrics[k] > thresholds[k]).map(k => ({ metric: k, actual: metrics[k], threshold: thresholds[k] }));
  return { ok: violations.length === 0, code: violations.length ? 'shotcheck.block-diff-failed' : 'ok', width: W, height: H, blockSize: bs, farDelta, metrics, thresholds, violations, samples: { pixels: n, blocks } };
}
/** 三帧闪烁门禁：逐像素 / 通道 |2*mid − prev − next| / 2 的全画面均值（0..100 百分比点）；阈值走 opts.thresholds.flicker。 */
export function flicker16(prevInput, midInput, nextInput, opts = {}) {
  const prev = toFrame16(prevInput, 'prev'), mid = toFrame16(midInput, 'mid'), next = toFrame16(nextInput, 'next');
  sameSize(prev, mid, 'prev/mid '); sameSize(prev, next, 'prev/next ');
  const thresholds = thresholdsOf({ thresholds: opts.thresholds }), n = mid.width * mid.height;
  let sum = 0;
  for (let i = 0; i < n * 3; i++) sum += Math.abs(2 * mid.data[i] - prev.data[i] - next.data[i]) / 2;
  // 未舍入全精度比较（同 blockDiff16）：略超阈值的闪烁不能被 round4 抹平
  const flicker = sum / (n * 3) * SCALE, ok = flicker <= thresholds.flicker;
  return { ok, code: ok ? 'ok' : 'shotcheck.flicker-failed', flicker, threshold: thresholds.flicker, samples: { pixels: n, channels: n * 3 } };
}
function idSamples(input) {
  if (isPngBytes(input)) {
    // ID Pass 是分类标签不是强度：8-bit PNG 保留 0..255 原始整数（不 ×257），16-bit 保留 0..65535
    const f = decodePng16(input, { scale8: false }), n = f.width * f.height, out = new Uint16Array(n);
    for (let i = 0; i < n; i++) out[i] = f.data[i * 3];
    return { width: f.width, height: f.height, data: out };
  }
  if (!isFrame(input)) throw bad('shotcheck.bad-id-pass', 'idPass 要是 ID Pass PNG 字节或 { width, height, data }');
  const n = input.width * input.height, raw = input.data;
  if (!(raw instanceof Uint16Array) && !(raw instanceof Uint8Array) && !(raw instanceof Uint32Array)) throw bad('shotcheck.bad-id-pass', 'idPass.data 要是 Uint16Array / Uint8Array / Uint32Array');
  const stride = raw.length / n;
  if (stride !== 1 && stride !== 3 && stride !== 4) throw bad('shotcheck.bad-id-pass', `idPass.data 长度 ${raw.length} 与画幅 ${input.width}×${input.height} 不符`);
  if (stride === 1) return { width: input.width, height: input.height, data: raw };
  const out = new Uint16Array(n);
  for (let i = 0; i < n; i++) out[i] = raw[i * stride];
  return { width: input.width, height: input.height, data: out };
}
/** 暗场白名单是否覆盖当前帧：true 全覆盖；数组 / { frames } 按帧号；给了帧号清单但没给 frame 时不生效。 */
function whitelistApplies(darkWhitelist, frame) {
  if (!darkWhitelist) return { applies: false, reason: null };
  if (darkWhitelist === true) return { applies: true, reason: 'darkWhitelist=true' };
  const frames = Array.isArray(darkWhitelist) ? darkWhitelist : (Array.isArray(darkWhitelist.frames) ? darkWhitelist.frames : null);
  const reason = typeof darkWhitelist === 'object' && !Array.isArray(darkWhitelist) && typeof darkWhitelist.reason === 'string' ? darkWhitelist.reason : 'dark-whitelist';
  return { applies: !frames || (frame !== null && frame !== undefined && frames.includes(frame)), reason };
}
/** shotcheck · ID Pass must_see_ok：关键主体（targets 的 id，0 是背景不算）占比 >= minCoverage（默认 0.1%）；遮挡 / 出画判 FAIL。 */
export function mustSeeOk({ idPass, targets, minCoverage = MUST_SEE_MIN_COVERAGE, darkWhitelist = null, frame = null } = {}) {
  if (typeof minCoverage !== 'number' || !Number.isFinite(minCoverage) || minCoverage < 0 || minCoverage > 1) throw bad('shotcheck.bad-min-coverage', `minCoverage 要在 [0, 1]，收到 ${minCoverage}`);
  const rawTargets = Array.isArray(targets) ? targets : (targets === undefined || targets === null ? [] : [targets]);
  const list = rawTargets.map(t => (typeof t === 'object' && t !== null ? { id: Number(t.id), name: String(t.name ?? `object-${t.id}`) } : { id: Number(t), name: `object-${t}` }));
  if (!list.length) throw bad('shotcheck.bad-targets', 'must_see_ok 至少给一个主体对象 id（--target <id>）');
  for (const t of list) {
    if (!Number.isInteger(t.id) || t.id < 0) throw bad('shotcheck.bad-targets', `主体 id 要用非负整数，收到 ${t.id}`);
    if (t.id === 0) throw bad('shotcheck.bad-targets', 'id 0 是背景，不能当 must-see 主体');
  }
  const pass = idSamples(idPass), total = pass.width * pass.height;
  if (total <= 0) throw bad('shotcheck.must-see-empty', 'ID Pass 画幅为空，算不出主体占比');
  const wanted = new Set(list.map(t => t.id)), perTarget = Object.fromEntries(list.map(t => [t.id, 0]));
  let visible = 0;
  for (let i = 0; i < total; i++) { const v = pass.data[i]; if (wanted.has(v)) { visible++; perTarget[v]++; } }
  const coverage = visible / total, wl = whitelistApplies(darkWhitelist, frame);
  const base = {
    frame, targets: list.map(t => ({ ...t, pixels: perTarget[t.id], coverage: round4(perTarget[t.id] / total) })),
    visiblePixels: visible, totalPixels: total, coverage: round4(coverage), coveragePct: round4(coverage * 100),
    minCoverage, minCoveragePct: round4(minCoverage * 100), darkWhitelisted: wl.applies,
  };
  if (coverage >= minCoverage) return { ok: true, code: 'ok', reason: `主体可见占比 ${(coverage * 100).toFixed(3)}% >= ${(minCoverage * 100).toFixed(3)}%`, ...base };
  if (wl.applies) return { ok: true, code: 'dark-whitelisted', reason: `主体占比 ${(coverage * 100).toFixed(3)}% < ${(minCoverage * 100).toFixed(3)}%，按暗场白名单放行（${wl.reason}）`, whitelistReason: wl.reason, ...base };
  return { ok: false, code: 'must_see_below_threshold', reason: `关键主体 ${list.map(t => `${t.name}#${t.id}`).join('、')} 只占画面 ${(coverage * 100).toFixed(3)}%（${visible}/${total} 像素），低于 must_see_ok 下限 ${(minCoverage * 100).toFixed(3)}%：被遮挡或出画，判 FAIL`, ...base };
}
