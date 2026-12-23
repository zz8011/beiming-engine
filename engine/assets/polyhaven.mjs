// 北冥引擎 · Poly Haven 外置 CC0 资产锁定清单（beiming.polyhaven/1）：HDRI 照明、PBR 材质、模型只登记上游地址、字节数与 MD5，
// 二进制一律下载到仓外缓存（D10 大文件不进 git）。本模块只读、零依赖；下载与刷新锁文件在 tools/assets/polyhaven.mjs。
//
// 库接口：
//   loadPolyhavenLock({ file, validate })        读锁文件；默认校验，不合规抛 PolyhavenError（Fail-Closed）
//   validatePolyhavenLock(lock)                  → { ok, errors, counts }
//   selectRouteAssetProfile(route)               → A/C 实时路线 ≤2k、D 光追路线 ≤8k 的档位约束
//   resolvePolyhavenAsset(lock, id, opts)        → 按路线档位选出要用的文件与缓存路径
//   listLookdevLightingPresets(lock)             → LookDev 基准光棚预设组
//   resolveCacheDir({ cacheDir, env, root })     → 仓外缓存目录（拒绝落在仓库工作区里）
//   verifyCachedAsset(file, { cacheDir })        → 缓存文件的字节数 / MD5 / SHA-256 溯源凭证核对
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../..');
export const LOCK_FILE = path.join(HERE, 'polyhaven.lock.json');
export const SCHEMA = 'beiming.polyhaven/1';
export const LICENSE = 'CC0-1.0';
export const TYPES = Object.freeze(['hdri', 'texture', 'model']);
export const TYPE_DIR = Object.freeze({ hdri: 'hdris', texture: 'textures', model: 'models' });
export const RESOLUTIONS = Object.freeze(['1k', '2k', '4k', '8k']);
export const BUNDLE_FORMATS = Object.freeze(['gltf', 'blend', 'usd', 'mtlx']);
export const FILE_FORMATS = Object.freeze(['exr', 'hdr', 'jpg', 'png', 'gltf', 'blend', 'usd', 'fbx', 'mtlx']);
export const SIDECAR_SUFFIX = '.sha256.json';
const RES_RANK = Object.freeze({ '1k': 1, '2k': 2, '4k': 4, '8k': 8 });
const ID_RE = /^[a-z0-9][a-z0-9_]*$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MD5_RE = /^[0-9a-f]{32}$/;
const URL_PREFIX = 'https://dl.polyhaven.org/';

// 路线档位：A/C 是浏览器实时路线，显存吃紧，最高 2k，只走 hdr|exr 与 ARM 打包贴图 + OpenGL 法线；D 光追可吃 8k EXR 与 DCC 包。
export const ROUTE_PROFILES = Object.freeze({
  a: Object.freeze({ route: 'a', realtime: true, maxRes: '2k', defaultRes: '2k', hdriFormats: ['hdr', 'exr'], textureMaps: ['arm', 'nor_gl', 'diff'], textureFormats: ['jpg'], bundles: ['gltf'], modelFormats: ['gltf'] }),
  c: Object.freeze({ route: 'c', realtime: true, maxRes: '2k', defaultRes: '2k', hdriFormats: ['hdr', 'exr'], textureMaps: ['arm', 'nor_gl', 'diff'], textureFormats: ['jpg'], bundles: ['gltf'], modelFormats: ['gltf'] }),
  d: Object.freeze({ route: 'd', realtime: false, maxRes: '8k', defaultRes: '4k', hdriFormats: ['exr', 'hdr'], textureMaps: ['arm', 'nor_gl', 'diff'], textureFormats: ['exr', 'jpg'], bundles: ['blend', 'gltf', 'usd', 'mtlx'], modelFormats: ['gltf', 'blend', 'usd'] }),
});

export class PolyhavenError extends Error {
  constructor(code, message, { hint = null, data } = {}) {
    super(message);
    this.name = 'PolyhavenError';
    this.code = code;
    this.hint = hint;
    if (data !== undefined) this.data = data;
  }
}

const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const rank = res => RES_RANK[res] ?? Infinity;

/** 上游文件名与 include 相对路径只允许普通路径段：拒绝绝对路径、反斜杠、`..` 与空段（防路径穿越）。 */
export function safeRelPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split('/');
  return parts.every(s => SEGMENT_RE.test(s) && s !== '..' && s !== '.') ? parts.join('/') : null;
}

function urlBasename(url) {
  try {
    return safeRelPath(decodeURIComponent(String(url).split('/').pop() || ''));
  } catch {
    return null;
  }
}

/** 文件在缓存目录里的相对路径（唯一权威定义）：单文件 <类>/<id>/<上游文件名>；DCC 包 <类>/<id>/<格式>-<分辨率>/<文件名>，include 相对它放。 */
export function cachePathOf(asset, file, include = null) {
  const typeDir = TYPE_DIR[asset?.type];
  const base = urlBasename(file?.url);
  if (!typeDir || !ID_RE.test(asset?.id ?? '') || !base) return null;
  if (typeof file?.map !== 'string' || !ID_RE.test(file.map)) return null;
  if (!RESOLUTIONS.includes(file?.res) || !FILE_FORMATS.includes(file?.fmt)) return null;
  const dir = BUNDLE_FORMATS.includes(file.map) ? `${typeDir}/${asset.id}/${file.fmt}-${file.res}` : `${typeDir}/${asset.id}`;
  if (!include) return safeRelPath(`${dir}/${base}`);
  const rel = safeRelPath(include.path);
  return rel ? safeRelPath(`${dir}/${rel}`) : null;
}

function checkFile(errs, where, f) {
  if (!isObj(f)) { errs.push(`${where} 须为对象`); return; }
  if (typeof f.url !== 'string' || !f.url.startsWith(URL_PREFIX)) errs.push(`${where}.url 须以 ${URL_PREFIX} 开头`);
  if (!Number.isInteger(f.size) || f.size <= 0) errs.push(`${where}.size 须为正整数`);
  if (typeof f.md5 !== 'string' || !MD5_RE.test(f.md5)) errs.push(`${where}.md5 须为 32 位小写十六进制（上游真实 MD5）`);
}

/** 校验锁文件：任何一处不合规都记错误；counts 给出真实样本分母（0 个也照实报，由调用方判定）。 */
export function validatePolyhavenLock(lock) {
  const errors = [];
  const counts = { hdris: 0, textures: 0, models: 0, lookdevPresets: 0, files: 0 };
  if (!isObj(lock)) return { ok: false, errors: ['锁文件须为 JSON 对象'], counts };
  if (lock.schema !== SCHEMA) errors.push(`schema 须为 ${SCHEMA}（收到 ${JSON.stringify(lock.schema)}）`);
  if (lock.license !== LICENSE) errors.push(`license 须为 ${LICENSE}`);
  if (!['lock-md5+local-sha256', 'remote-api-md5'].includes(lock.checksumMode)) errors.push('checksumMode 须为 lock-md5+local-sha256 或 remote-api-md5');
  const assets = isObj(lock.assets) ? lock.assets : (errors.push('assets 须为对象'), {});
  for (const [id, a] of Object.entries(assets)) {
    const at = `assets.${id}`;
    if (!ID_RE.test(id)) { errors.push(`${at}：id 只能是小写字母、数字、下划线`); continue; }
    if (!isObj(a)) { errors.push(`${at} 须为对象`); continue; }
    if (a.license !== LICENSE) errors.push(`${at}.license 须为 ${LICENSE}（收到 ${JSON.stringify(a.license)}），非 CC0 资产不收`);
    if (!TYPES.includes(a.type)) { errors.push(`${at}.type 须为 ${TYPES.join(' / ')}`); continue; }
    if (typeof a.category !== 'string' || !a.category) errors.push(`${at}.category 须为非空字符串`);
    if (a.type === 'hdri' && lock.checksumMode === 'lock-md5+local-sha256') {
      if (!Number.isFinite(a.whitebalance) && a.whitebalance !== null) errors.push(`${at}.whitebalance 须为数字或 null`);
      if (!Number.isFinite(a.evs_cap) && a.evs_cap !== null) errors.push(`${at}.evs_cap 须为数字或 null`);
    }
    if (!Array.isArray(a.files) || !a.files.length) { errors.push(`${at}.files 须为非空数组`); continue; }
    const keys = new Set();
    a.files.forEach((f, i) => {
      const w = `${at}.files[${i}]`;
      checkFile(errors, w, f);
      if (typeof f?.map !== 'string' || !ID_RE.test(f.map)) errors.push(`${w}.map 须为安全贴图或包键名`);
      if (!RESOLUTIONS.includes(f?.res)) errors.push(`${w}.res 须为 ${RESOLUTIONS.join(' / ')}`);
      if (!FILE_FORMATS.includes(f?.fmt)) errors.push(`${w}.fmt 须为 ${FILE_FORMATS.join(' / ')}`);
      const key = `${f?.map}/${f?.res}/${f?.fmt}`;
      if (keys.has(key)) errors.push(`${w}：${key} 重复`);
      keys.add(key);
      const rel = cachePathOf({ id, type: a.type }, f ?? {});
      if (!rel || !safeRelPath(rel)) errors.push(`${w}：上游文件名不安全（路径穿越或非法字符）`);
      if (f?.include !== undefined) {
        if (!Array.isArray(f.include)) errors.push(`${w}.include 须为数组`);
        else f.include.forEach((inc, j) => {
          checkFile(errors, `${w}.include[${j}]`, inc);
          if (!safeRelPath(inc?.path)) errors.push(`${w}.include[${j}].path 不安全（路径穿越或非法字符）：${JSON.stringify(inc?.path)}`);
        });
      }
      counts.files += 1 + (Array.isArray(f?.include) ? f.include.length : 0);
    });
    counts[TYPE_DIR[a.type]] += 1;
  }
  const presets = isObj(lock.presets) ? lock.presets : (errors.push('presets 须为对象'), {});
  for (const [name, p] of Object.entries(presets)) {
    if (!isObj(p)) { errors.push(`presets.${name} 须为对象`); continue; }
    for (const [field, type] of [['hdris', 'hdri'], ['textures', 'texture'], ['models', 'model']]) {
      for (const ref of p[field] ?? []) if (assets[ref]?.type !== type) errors.push(`presets.${name}.${field} 引用了锁里没有的${type}：${ref}`);
    }
    if (!(p.hdris ?? []).length) errors.push(`presets.${name}.hdris 至少一张 HDRI`);
    if (p.kind === 'lookdev') counts.lookdevPresets++;
  }
  return { ok: errors.length === 0, errors, counts };
}

export function loadPolyhavenLock({ file = LOCK_FILE, validate = true } = {}) {
  if (!existsSync(file)) throw new PolyhavenError('contract.polyhaven-lock-missing', `找不到 Poly Haven 锁文件 ${path.basename(file)}`, { hint: 'engine/assets/polyhaven.lock.json 应随仓库检出' });
  let lock;
  try { lock = JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    throw new PolyhavenError('contract.polyhaven-lock-json', `锁文件不是合法 JSON：${e.message}`, { hint: '在引擎仓库里用 node tools/assets/polyhaven.mjs sync-lock --write 重新生成' });
  }
  if (validate) {
    const v = validatePolyhavenLock(lock);
    if (!v.ok) throw new PolyhavenError('contract.polyhaven-lock', `锁文件不合规（${v.errors.length} 处）：${v.errors.slice(0, 5).join('；')}`, { hint: '按报错修正 engine/assets/polyhaven.lock.json', data: v });
  }
  return lock;
}

export function selectRouteAssetProfile(route) {
  const p = ROUTE_PROFILES[String(route ?? '').toLowerCase()];
  if (!p) throw new PolyhavenError('usage.polyhaven-route', `路线 ${JSON.stringify(route)} 没有 Poly Haven 资产档位`, { hint: '可用：a / c（实时，≤2k）、d（光追，≤8k）；B 路线自带运行时资产' });
  return p;
}

/**
 * 按路线档位选文件：分辨率超过档位上限、格式不在档位白名单都直接拒绝（不静默降级，免得实时路线悄悄吃进 8k 爆显存）。
 * 不给 res 时取档位默认值与资产实际最高分辨率里较小的一档。
 */
export function resolvePolyhavenAsset(lock, id, { route = 'd', res = null, fmt = null, cacheDir = null } = {}) {
  const asset = lock?.assets?.[id];
  if (!ID_RE.test(String(id)) || !asset) throw new PolyhavenError('contract.polyhaven-unknown', `锁清单里没有资产 ${JSON.stringify(id)}`, { hint: '在引擎仓库里用 node tools/assets/polyhaven.mjs list 查看可用 id；新资产先登记进锁文件再 sync-lock' });
  if (asset.license !== LICENSE) throw new PolyhavenError('contract.polyhaven-license', `${id} 的许可是 ${JSON.stringify(asset.license)}，只收 ${LICENSE}`);
  const profile = selectRouteAssetProfile(route);
  if (res !== null && !RESOLUTIONS.includes(res)) throw new PolyhavenError('usage.polyhaven-res', `分辨率 ${res} 不认识`, { hint: `可用：${RESOLUTIONS.join(' / ')}` });
  if (res !== null && rank(res) > rank(profile.maxRes)) {
    throw new PolyhavenError('contract.polyhaven-route-res', `${route.toUpperCase()} 路线是实时路线，分辨率上限 ${profile.maxRes}，拒绝 ${res}（防爆显存）`, { hint: `去掉 --res 或改 --res ${profile.maxRes}；要 4k/8k 请走 D 路线` });
  }
  const pickFmt = () => {
    if (asset.type === 'hdri') return fmt ?? profile.hdriFormats[0];
    if (asset.type === 'model') return fmt ?? profile.modelFormats[0];
    return fmt ?? null;
  };
  const want = pickFmt();
  const allowed = asset.type === 'hdri' ? profile.hdriFormats : asset.type === 'model' ? profile.modelFormats : [...profile.textureFormats, ...profile.bundles];
  if (want !== null && !allowed.includes(want)) {
    throw new PolyhavenError('contract.polyhaven-route-format', `${route.toUpperCase()} 路线不收 ${asset.type} 的 ${want} 格式`, { hint: `可用：${allowed.join(' / ')}` });
  }
  const isBundle = want !== null && BUNDLE_FORMATS.includes(want);
  const maps = asset.type === 'hdri' ? ['hdri'] : isBundle ? [want] : profile.textureMaps;
  const fmts = isBundle || asset.type === 'hdri' ? [want] : want ? [want] : profile.textureFormats;
  const candidates = asset.files.filter(f => maps.includes(f.map) && fmts.includes(f.fmt) && rank(f.res) <= rank(profile.maxRes));
  const available = [...new Set(candidates.map(f => f.res))].sort((x, y) => rank(x) - rank(y));
  if (!available.length) throw new PolyhavenError('contract.polyhaven-no-variant', `${id} 在 ${route.toUpperCase()} 路线档位下没有可用文件（格式 ${fmts.join('/')}）`, { hint: '换 --fmt，或先 sync-lock 刷新锁文件' });
  const chosen = res ?? available.filter(r => rank(r) <= rank(profile.defaultRes)).at(-1) ?? available[0];
  if (!available.includes(chosen)) throw new PolyhavenError('contract.polyhaven-no-variant', `${id} 没有 ${chosen} 的 ${fmts.join('/')} 文件`, { hint: `可用分辨率：${available.join(' / ')}` });
  const at = candidates.filter(c => c.res === chosen);
  // 每张贴图（或 HDRI / DCC 包）只取档位格式顺序里最靠前、实际存在的那一种
  const picked = maps.map(m => fmts.map(x => at.find(f => f.map === m && f.fmt === x)).find(Boolean)).filter(Boolean);
  const files = picked.map(f => ({
    ...describeFile({ id, ...asset }, f, null, cacheDir),
    include: (f.include ?? []).map(inc => describeFile({ id, ...asset }, f, inc, cacheDir)),
  }));
  return { id, type: asset.type, category: asset.category, license: asset.license, route: profile.route, res: chosen, fmt: want ?? files[0]?.fmt ?? null, files };
}

function describeFile(asset, f, inc, cacheDir) {
  const src = inc ?? f;
  const rel = cachePathOf(asset, f, inc);
  if (!rel) throw new PolyhavenError('contract.polyhaven-path', `${asset.id} 的文件路径不安全，拒绝解析`, { hint: '锁文件被改过？重新 sync-lock' });
  const out = { id: asset.id, type: asset.type, map: f.map, res: f.res, fmt: f.fmt, path: rel, url: src.url, size: src.size, md5: src.md5 };
  if (inc) out.includePath = inc.path;
  if (cacheDir) out.abs = path.join(cacheDir, ...rel.split('/'));
  return out;
}

/** 一个资产在锁里登记的全部文件（含 include），展开成平铺列表，供 verify 扫缓存。 */
export function lockFilesOf(lock, id) {
  const a = lock.assets[id];
  return a.files.flatMap(f => [describeFile({ id, ...a }, f, null, null), ...(f.include ?? []).map(inc => describeFile({ id, ...a }, f, inc, null))]);
}

export function listLookdevLightingPresets(lock) {
  return Object.entries(lock?.presets ?? {}).filter(([, p]) => p?.kind === 'lookdev').map(([name, p]) => ({
    name,
    description: p.description ?? '',
    hdris: (p.hdris ?? []).map(id => ({ id, category: lock.assets[id]?.category ?? null, whitebalance: lock.assets[id]?.whitebalance ?? null, evs_cap: lock.assets[id]?.evs_cap ?? null })),
    textures: [...(p.textures ?? [])],
    models: [...(p.models ?? [])],
  }));
}

/**
 * 规范化路径：最近一个已存在的祖先目录取 realpath（解开符号链接 / junction / 8.3 短名），再拼回尚不存在的路径段。
 * 已存在却解不开的条目（悬空链接、无权限）直接抛错：解不开就无法证明它不指向仓库，Fail-Closed。
 */
function canonicalPath(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    let present = true;
    try { lstatSync(cur); } catch { present = false; }
    if (present) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  let real;
  try { real = realpathSync.native(cur); } catch (e) {
    throw new PolyhavenError('usage.polyhaven-cache-unresolvable', `缓存目录无法规范化（${e.code ?? e.message}），拒绝`, { hint: '检查 --cache-dir 路径上是否有悬空符号链接或无权限的目录' });
  }
  return path.join(real, ...rest);
}

/** 按路径分量判断 child 是否在 parent 之内（含相等）；`..cache` 这种以两个点开头的普通目录名不算越界。 */
export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** 解析并校验缓存内文件路径：相对路径须过 safeRelPath，且字面路径与规范路径都必须落在 cacheDir 内（防穿越与符号链接逃逸）。 */
export function resolveCacheFilePath(cacheDir, rel) {
  if (typeof cacheDir !== 'string' || !cacheDir) {
    throw new PolyhavenError('usage.polyhaven-cache-unresolvable', '缓存目录不能为空');
  }
  const safe = safeRelPath(rel);
  if (!safe) {
    throw new PolyhavenError('contract.polyhaven-path', `缓存文件路径不安全（路径穿越或非法字符）：${JSON.stringify(rel)}`);
  }
  const rootAbs = path.resolve(cacheDir);
  const abs = path.join(rootAbs, ...safe.split('/'));
  if (!isInside(rootAbs, abs) || !isInside(canonicalPath(rootAbs), canonicalPath(abs))) {
    throw new PolyhavenError('contract.polyhaven-path', `缓存文件路径越出 cacheDir，拒绝访问：${JSON.stringify(rel)}`);
  }
  return abs;
}

/** 缓存目录：显式参数 > BEIMING_POLYHAVEN_CACHE_DIR > BEIMING_CC0_CACHE_DIR/polyhaven（兼容 cc0-assets 目录） > ~/.cache/beiming/polyhaven。规范化后落在仓库工作区里直接拒绝。 */
export function resolveCacheDir({ cacheDir = null, env = process.env, root = REPO_ROOT, home = os.homedir() } = {}) {
  const raw = cacheDir || env.BEIMING_POLYHAVEN_CACHE_DIR || (env.BEIMING_CC0_CACHE_DIR ? path.join(env.BEIMING_CC0_CACHE_DIR, 'polyhaven') : path.join(home, '.cache', 'beiming', 'polyhaven'));
  const abs = path.resolve(raw);
  // 字面路径与规范路径都要在仓库外：前者挡住尚未创建的仓内路径，后者挡住经符号链接绕回仓库的路径
  if (isInside(path.resolve(root), abs) || isInside(canonicalPath(root), canonicalPath(abs))) {
    throw new PolyhavenError('usage.polyhaven-cache-in-repo', '缓存目录落在仓库工作区里，拒绝（大二进制不进 git，D10）', { hint: '把 --cache-dir / BEIMING_POLYHAVEN_CACHE_DIR 指到仓库外，例如 ~/.cache/beiming/polyhaven' });
  }
  return abs;
}

/** 缓存里实际存在的位置：先按标准布局找，再兼容 cc0-assets/polyhaven 旧布局（<id>/<文件名>、<id>/<include 路径>、根目录平铺）。 */
export function locateCached(cacheDir, file) {
  const filePath = safeRelPath(file?.path);
  if (!filePath) {
    throw new PolyhavenError('contract.polyhaven-path', `缓存文件路径不安全（路径穿越或非法字符）：${JSON.stringify(file?.path)}`);
  }
  if (file.includePath !== undefined && !safeRelPath(file.includePath)) {
    throw new PolyhavenError('contract.polyhaven-path', `缓存 include 路径不安全（路径穿越或非法字符）：${JSON.stringify(file.includePath)}`);
  }
  const parts = filePath.split('/');
  const base = parts.at(-1);
  const cands = [filePath, ...(file.id !== undefined ? [`${file.id}/${file.includePath ?? base}`] : []), base];
  const resolved = cands.map(rel => ({ rel, abs: resolveCacheFilePath(cacheDir, rel) }));
  for (const { rel, abs } of resolved) {
    if (existsSync(abs) && statSync(abs).isFile()) return { abs, rel, legacy: rel !== filePath };
  }
  return null;
}

export async function hashFile(abs) {
  const md5 = createHash('md5'), sha = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(abs)) { md5.update(chunk); sha.update(chunk); size += chunk.length; }
  return { size, md5: md5.digest('hex'), sha256: sha.digest('hex') };
}

/**
 * 核对一个缓存文件：字节数与 MD5 对锁文件（上游），SHA-256 对下载时写下的 .sha256.json 溯源凭证。
 * status：ok | missing | size-mismatch | md5-mismatch | sha256-mismatch | no-sidecar（strict 时才算失败）
 */
export async function verifyCachedAsset(file, { cacheDir, strict = false } = {}) {
  const hit = locateCached(cacheDir, file);
  // 按需拉取：没下载过不算错（strict 也只要求已下载的文件带溯源凭证）
  if (!hit) return { path: file.path, status: 'missing', ok: true };
  const h = await hashFile(hit.abs);
  const res = { path: hit.rel, legacy: hit.legacy, size: h.size, md5: h.md5, sha256: h.sha256 };
  if (h.size !== file.size) return { ...res, status: 'size-mismatch', ok: false, expected: { size: file.size } };
  if (h.md5 !== file.md5) return { ...res, status: 'md5-mismatch', ok: false, expected: { md5: file.md5 } };
  const sidecar = `${hit.abs}${SIDECAR_SUFFIX}`;
  if (!existsSync(sidecar)) return { ...res, status: 'no-sidecar', ok: !strict };
  let proof;
  try { proof = JSON.parse(readFileSync(sidecar, 'utf8')); } catch { return { ...res, status: 'sha256-mismatch', ok: false, expected: { sha256: '溯源凭证不是合法 JSON' } }; }
  if (proof.sha256 !== h.sha256 || proof.md5 !== file.md5) return { ...res, status: 'sha256-mismatch', ok: false, expected: { sha256: proof.sha256 ?? null } };
  return { ...res, status: 'ok', ok: true };
}
