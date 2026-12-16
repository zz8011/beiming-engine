#!/usr/bin/env node
// 北冥仓库 · Poly Haven 外置 CC0 资产（npm run assets:polyhaven）：列清单、搜上游、按路线档位拉到仓外缓存、校验、刷新锁文件。
//   node tools/assets/polyhaven.mjs list [--type hdri|texture|model] [--preset <名>] [--route a|c|d] [--json]
//   node tools/assets/polyhaven.mjs search --type <hdri|texture|model> --query <关键词> [--limit N] [--json]
//   node tools/assets/polyhaven.mjs fetch (--id <id> | --preset <名>) [--route a|c|d] [--res 1k|2k|4k|8k] [--fmt <格式>] [--cache-dir <目录>] [--dry-run] [--json]
//   node tools/assets/polyhaven.mjs verify [--cache-dir <目录>] [--strict] [--json]
//   node tools/assets/polyhaven.mjs sync-lock [--write] [--json]
// 下载先写本次调用独占的 <文件>.part.<pid>.<uuid>，边下边算 MD5 + SHA-256；字节数或 MD5 与锁文件（上游真实值）不符就删掉并退出 4，对上了才原子改名并写 <文件>.sha256.json 溯源凭证。
// 退出码（docs/CLI.md）：0 成功；1 运行失败；2 用法错误；3 网络不可用；4 锁文件不合规、非 CC0、超出路线档位、校验不符。
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import {
  BUNDLE_FORMATS, LICENSE, LOCK_FILE, PolyhavenError, REPO_ROOT, RESOLUTIONS, ROUTE_PROFILES, SCHEMA, SIDECAR_SUFFIX, TYPES,
  hashFile, listLookdevLightingPresets, loadPolyhavenLock, locateCached, lockFilesOf, resolveCacheDir, resolveCacheFilePath,
  resolvePolyhavenAsset, validatePolyhavenLock, verifyCachedAsset,
} from '../../engine/assets/polyhaven.mjs';
import { CliError, defineCommand, isMain, repoRel, runCli, suggest } from '../../core/foundation/cli.mjs';

export const API_BASE = 'https://api.polyhaven.com';
export const DEFAULT_JSON_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const API_TYPE = { hdri: 'hdris', texture: 'textures', model: 'models' };
const API_TYPE_CODE = { 0: 'hdri', 1: 'texture', 2: 'model' };
const SYNC_RES = { hdri: RESOLUTIONS, texture: ['1k', '2k', '4k'], model: ['1k', '2k', '4k'] };
// 上游材质的底色通道键名不统一：多数叫 Diffuse，多配色材质叫 col_1 / coll1 / col1 等（取第 1 套配色）。按顺序、不分大小写取第一个存在的。
export const COLOR_KEYS = Object.freeze(['Diffuse', 'diff', 'albedo', 'BaseColor', 'base_color', 'col_1', 'col_01', 'coll1', 'col1', 'col']);

/** 选出上游 /files 里作为底色贴图的键；名单都不中时，取 glTF 包 include 实际引用的那张色彩贴图（上游自己选定的底色）。 */
export function pickColorKey(files) {
  const byLower = new Map(Object.keys(files ?? {}).map(k => [k.toLowerCase(), k]));
  for (const k of COLOR_KEYS) if (byLower.has(k.toLowerCase())) return byLower.get(k.toLowerCase());
  const included = Object.values(files?.gltf ?? {}).flatMap(r => Object.values(r ?? {})).flatMap(f => Object.keys(f?.include ?? {})).map(p => p.toLowerCase());
  return Object.keys(files ?? {}).find(k => /^(col|diff|albedo|base)/i.test(k) && included.some(p => p.includes(`_${k.toLowerCase()}_`))) ?? null;
}

// sync-lock 从上游 /files 里收哪些变体：HDRI 收 hdr+exr；材质收底色(diff)/nor_gl/arm 的 jpg+exr 与三种 DCC 包；模型只收 DCC 包（贴图在 include 里）。
// key 为函数时按上游实际键名动态选取。
const SYNC_MAPS = {
  hdri: [{ key: 'hdri', map: 'hdri', fmts: ['hdr', 'exr'] }],
  texture: [
    { key: pickColorKey, map: 'diff', fmts: ['jpg', 'exr'] }, { key: 'nor_gl', map: 'nor_gl', fmts: ['jpg', 'exr'] }, { key: 'arm', map: 'arm', fmts: ['jpg', 'exr'] },
    { key: 'gltf', map: 'gltf', fmts: ['gltf'] }, { key: 'blend', map: 'blend', fmts: ['blend'] }, { key: 'mtlx', map: 'mtlx', fmts: ['mtlx'] },
  ],
  model: [{ key: 'gltf', map: 'gltf', fmts: ['gltf'] }, { key: 'blend', map: 'blend', fmts: ['blend'] }, { key: 'usd', map: 'usd', fmts: ['usd'] }],
};

/** 库里的 PolyhavenError → 命令约定的 CliError（前缀决定退出码）。 */
const toCli = e => (e instanceof PolyhavenError ? new CliError(e.code, e.message, { hint: e.hint, data: e.data }) : e);
const guard = fn => async ctx => { try { return await fn(ctx); } catch (e) { throw toCli(e); } };
const loadLock = () => globalThis.__BEIMING_POLYHAVEN_LOCK__ ?? loadPolyhavenLock({ file: LOCK_FILE });
const fetchImpl = () => globalThis.__BEIMING_POLYHAVEN_FETCH__ ?? globalThis.fetch;

async function getJson(url, fetchFn = fetchImpl(), { timeoutMs = DEFAULT_JSON_TIMEOUT_MS } = {}) {
  const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  let r;
  try {
    r = await fetchFn(url, { headers: { 'user-agent': 'beiming-engine/polyhaven-cli' }, signal });
  } catch (e) {
    const host = (() => { try { return new URL(url).host; } catch { return String(url); } })();
    throw new CliError('env.network', `连不上 ${host}：${e.message}`, { hint: '检查网络或代理；离线时 list / verify 照常可用' });
  }
  if (!r.ok) throw new CliError(r.status === 404 ? 'contract.polyhaven-upstream-missing' : 'env.network', `${url} 返回 HTTP ${r.status}`, { hint: r.status === 404 ? '上游没有这个资产 id，检查锁文件拼写' : '稍后重试' });
  try {
    return await r.json();
  } catch (e) {
    throw new CliError('env.network', `读取 ${url} 响应失败：${e.message}`, { hint: '稍后重试' });
  }
}

function expandTargets(lock, { id, preset }) {
  if (!!id === !!preset) throw new CliError('usage.polyhaven-target', '--id 与 --preset 必须且只能给一个', { hint: '例：fetch --id studio_small_09 或 fetch --preset lookdev-core' });
  if (id) return [id];
  const p = lock.presets[preset];
  if (!p) { const s = suggest(preset, Object.keys(lock.presets)); throw new CliError('usage.polyhaven-preset', `没有预设 ${preset}`, { hint: `${s ? `是不是想写 ${s}？` : ''}可用：${Object.keys(lock.presets).join(' / ')}` }); }
  return [...(p.hdris ?? []), ...(p.textures ?? []), ...(p.models ?? [])];
}

// 每次调用独占的临时名（pid + 随机 UUID）：并发拉同一资产时各写各的，谁先改名都是同一份校验过的字节，也不会删掉别人的半成品。
const uniqueTemp = target => `${target}.part.${process.pid}.${randomUUID()}`;

// Windows 上目标正被并发的另一份改名或读取时，rename 会报 EPERM / EACCES / EBUSY；那份已经落好且内容相同，就认它。
const RENAME_RACE = new Set(['EPERM', 'EACCES', 'EBUSY']);
export async function commitRename(src, dst, sameAs, renameFn = rename) {
  try { await renameFn(src, dst); } catch (e) {
    if (!RENAME_RACE.has(e?.code) || !(await sameAs(dst).catch(() => false))) throw e;
  }
}

async function writeAtomic(target, text, sameAs, renameFn = rename) {
  const tmp = uniqueTemp(target);
  try { await writeFile(tmp, text); await commitRename(tmp, target, sameAs, renameFn); } finally { await rm(tmp, { force: true }); }
}

/** 下载一个文件到缓存：独占临时文件 → 校验字节数 + MD5 → 原子改名 → 原子写 .sha256.json。已在且校验通过就跳过。 */
export async function downloadFile(file, {
  cacheDir,
  fetchFn = fetchImpl(),
  now = () => new Date().toISOString(),
  timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  renameFn = rename,
}) {
  let abs;
  let existing;
  try {
    abs = resolveCacheFilePath(cacheDir, file?.path);
    existing = locateCached(cacheDir, file);
    if (existing && !existing.legacy) {
      const v = await verifyCachedAsset(file, { cacheDir, strict: true });
      if (v.ok) return { path: file.path, status: 'cached', sha256: v.sha256 };
    }
  } catch (e) {
    throw toCli(e);
  }
  if (!Number.isInteger(file?.size) || file.size <= 0) {
    throw new CliError('contract.polyhaven-checksum', `${file?.path ?? '(unknown)'} 锁文件字节数非法：${JSON.stringify(file?.size)}`, { hint: '用 sync-lock 核对锁文件' });
  }
  await mkdir(path.dirname(abs), { recursive: true });
  try {
    abs = resolveCacheFilePath(cacheDir, file.path);
  } catch (e) {
    throw toCli(e);
  }
  const part = uniqueTemp(abs);
  const md5 = createHash('md5'), sha = createHash('sha256');
  let size = 0;
  const signal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  try {
    let r;
    try { r = await fetchFn(file.url, { signal }); } catch (e) { throw new CliError('env.network', `下载 ${file.path} 失败：${e.message}`, { hint: '检查网络后重跑，已完成的文件会跳过' }); }
    if (!r.ok || !r.body) throw new CliError('env.network', `下载 ${file.path} 返回 HTTP ${r.status}`, { hint: '稍后重试' });
    const tap = new Transform({
      transform(chunk, _enc, cb) {
        size += chunk.length;
        if (size > file.size) {
          cb(new CliError(
            'contract.polyhaven-checksum',
            `${file.path} 响应流超出锁文件大小（已读 ${size} > 锁定 ${file.size} 字节），已中止写入`,
            { hint: '上游换过文件时先 sync-lock 核对；否则可能是传输被篡改，已删除半成品' },
          ));
          return;
        }
        md5.update(chunk);
        sha.update(chunk);
        cb(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(r.body), tap, createWriteStream(part), { signal });
    } catch (e) {
      if (e instanceof CliError) throw e;
      if (signal?.aborted || e?.name === 'AbortError' || e?.name === 'TimeoutError' || e?.code === 'ABORT_ERR') {
        throw new CliError('env.network', `下载 ${file.path} 超时或中断：${e.message}`, { hint: '检查网络后重跑，已完成的文件会跳过' });
      }
      throw e;
    }
    const got = { size, md5: md5.digest('hex'), sha256: sha.digest('hex') };
    if (got.size !== file.size || got.md5 !== file.md5) {
      throw new CliError('contract.polyhaven-checksum', `${file.path} 与锁文件不符（字节 ${got.size}/${file.size}，MD5 ${got.md5}/${file.md5}）`, { hint: '上游换过文件时先 sync-lock 核对；否则可能是传输被篡改，已删除半成品' });
    }
    await commitRename(part, abs, async p => {
      const h = await hashFile(p);
      return h.size === file.size && h.md5 === file.md5 && h.sha256 === got.sha256;
    }, renameFn);
    const proof = { schema: `${SCHEMA}#proof`, id: file.id, path: file.path, url: file.url, license: LICENSE, size: got.size, md5: got.md5, sha256: got.sha256, fetchedAt: now() };
    await writeAtomic(`${abs}${SIDECAR_SUFFIX}`, JSON.stringify(proof, null, 2) + '\n', async p => {
      const existingProof = JSON.parse(await readFile(p, 'utf8'));
      return existingProof?.sha256 === got.sha256 && existingProof?.md5 === got.md5;
    }, renameFn);
    return { path: file.path, status: 'downloaded', sha256: got.sha256 };
  } finally {
    await rm(part, { force: true });
  }
}

/** 从上游 /info 与 /files 重建一个资产的锁条目（保留人工登记的 type / category）。 */
export async function syncAsset(id, prev, { fetchFn = fetchImpl(), base = API_BASE, timeoutMs = DEFAULT_JSON_TIMEOUT_MS } = {}) {
  const [info, files] = await Promise.all([
    getJson(`${base}/info/${id}`, fetchFn, { timeoutMs }),
    getJson(`${base}/files/${id}`, fetchFn, { timeoutMs }),
  ]);
  if (info?.license !== undefined && info.license !== LICENSE) {
    throw new CliError('contract.polyhaven-license', `${id} 上游许可是 ${JSON.stringify(info.license)}，只收 ${LICENSE}`, { hint: `移出锁文件或只保留 ${LICENSE} 资产` });
  }
  const upstreamType = API_TYPE_CODE[info.type];
  if (upstreamType !== prev.type) throw new CliError('contract.polyhaven-type', `${id} 在锁里登记为 ${prev.type}，上游是 ${upstreamType}`, { hint: '改正锁文件里的 type' });
  const out = [];
  for (const rule of SYNC_MAPS[prev.type]) {
    const key = typeof rule.key === 'function' ? rule.key(files) : rule.key;
    if (!key) continue;
    for (const res of SYNC_RES[prev.type]) for (const fmt of rule.fmts) {
      const f = files[key]?.[res]?.[fmt];
      if (!f) continue;
      const entry = { map: rule.map, res, fmt, url: f.url, size: f.size, md5: f.md5 };
      if (BUNDLE_FORMATS.includes(rule.map) && f.include) entry.include = Object.entries(f.include).sort(([a], [b]) => a.localeCompare(b)).map(([p, x]) => ({ path: p, url: x.url, size: x.size, md5: x.md5 }));
      out.push(entry);
    }
  }
  const next = { type: prev.type, category: prev.category, name: info.name ?? id, license: LICENSE, authors: Object.keys(info.authors ?? {}).sort(), filesHash: info.files_hash ?? null };
  if (prev.type === 'hdri') Object.assign(next, { whitebalance: info.whitebalance ?? null, evs_cap: info.evs_cap ?? null });
  next.files = out;
  return next;
}

/** 锁文件排版：外层两格缩进，每个文件一行（评审 diff 时一行就是一个上游文件）。 */
export function formatLock(lock) {
  const tokens = [];
  const swap = f => { tokens.push(JSON.stringify(f)); return `\u0000${tokens.length - 1}\u0000`; };
  const shallow = { ...lock, assets: Object.fromEntries(Object.entries(lock.assets).map(([id, a]) => [id, { ...a, files: a.files.map(swap) }])) };
  return JSON.stringify(shallow, null, 2).replace(/"\\u0000(\d+)\\u0000"/g, (_, i) => tokens[Number(i)]) + '\n';
}

const ROUTE_OPT = { type: 'string', arg: '<a|c|d>', choices: Object.keys(ROUTE_PROFILES), describe: '按路线档位筛选（A/C 实时 ≤2k，D 光追 ≤8k）' };
const TYPE_OPT = { type: 'string', arg: '<类型>', choices: TYPES, describe: '资产类型' };
const CACHE_OPT = { type: 'string', arg: '<目录>', describe: '仓外缓存目录（默认 BEIMING_POLYHAVEN_CACHE_DIR、BEIMING_CC0_CACHE_DIR/polyhaven 或 ~/.cache/beiming/polyhaven）' };

const listCmd = defineCommand({
  name: 'polyhaven list',
  summary: '列出锁清单里的 CC0 资产与 LookDev 预设',
  usage: ['node tools/assets/polyhaven.mjs list [--type hdri|texture|model] [--preset <名>] [--route a|c|d] [--json]'],
  options: { type: TYPE_OPT, preset: { type: 'string', arg: '<名>', describe: '只列这个预设里的资产' }, route: ROUTE_OPT },
  exitCodes: { 0: '成功', 2: '用法错误', 4: '锁文件不合规', 1: '运行失败' },
  run: guard(ctx => {
    const lock = loadLock();
    const { counts } = validatePolyhavenLock(lock);
    const only = ctx.opts.preset ? new Set(expandTargets(lock, { preset: ctx.opts.preset })) : null;
    const rows = Object.entries(lock.assets).filter(([id, a]) => (!ctx.opts.type || a.type === ctx.opts.type) && (!only || only.has(id))).map(([id, a]) => {
      const row = { id, type: a.type, category: a.category, name: a.name, license: a.license, resolutions: [...new Set(a.files.map(f => f.res))], formats: [...new Set(a.files.map(f => f.fmt))] };
      if (ctx.opts.route) { const r = resolvePolyhavenAsset(lock, id, { route: ctx.opts.route }); row.routeSelection = { route: r.route, res: r.res, fmt: r.fmt, files: r.files.map(f => f.path), bytes: r.files.reduce((s, f) => s + f.size + f.include.reduce((t, i) => t + i.size, 0), 0) }; }
      return row;
    });
    const presets = listLookdevLightingPresets(lock);
    ctx.out([...rows.map(r => `${r.type.padEnd(8)} ${r.category.padEnd(12)} ${r.id.padEnd(40)} ${r.license}  ${r.resolutions.join(',')}${r.routeSelection ? `  → ${r.routeSelection.res} ${r.routeSelection.fmt}` : ''}`),
      `共 ${rows.length} 个（锁里 HDRI ${counts.hdris}、材质 ${counts.textures}、模型 ${counts.models}；LookDev 预设 ${presets.map(p => p.name).join('、')}）`].join('\n'));
    return { data: { schema: lock.schema, license: lock.license, checksumMode: lock.checksumMode, counts, assets: rows, presets } };
  }),
});

const searchCmd = defineCommand({
  name: 'polyhaven search',
  summary: '在 api.polyhaven.com 上按关键词搜资产（只返回 CC0-1.0）',
  usage: ['node tools/assets/polyhaven.mjs search --type <hdri|texture|model> --query <关键词> [--limit N] [--json]'],
  options: { type: { ...TYPE_OPT, describe: '资产类型（必填）' }, query: { type: 'string', arg: '<关键词>', describe: '匹配 id、名称、标签、分类（必填）' }, limit: { type: 'integer', arg: '<N>', default: 20, describe: '最多返回几条（默认 20）' } },
  exitCodes: { 0: '成功', 2: '用法错误', 3: '网络不可用', 1: '运行失败' },
  run: guard(async ctx => {
    const { type, query, limit } = ctx.opts;
    if (!type || !query) throw new CliError('usage.missing-option', 'search 需要 --type 与 --query', { hint: '例：search --type hdri --query studio' });
    if (limit < 1) throw new CliError('usage.bad-value', '--limit 须 ≥ 1', { hint: '例：--limit 10' });
    const lock = loadLock();
    const all = await getJson(`${API_BASE}/assets?type=${API_TYPE[type]}`);
    const q = query.toLowerCase();
    const hits = Object.entries(all)
      .filter(([, a]) => a.license === undefined || a.license === LICENSE) // Poly Haven 全站 CC0；万一上游开始标别的许可，Fail-Closed 丢掉
      .filter(([id, a]) => [id, a.name, ...(a.tags ?? []), ...(Array.isArray(a.categories) ? a.categories : []), a.category].some(s => typeof s === 'string' && s.toLowerCase().includes(q)))
      .sort(([, a], [, b]) => (b.download_count ?? 0) - (a.download_count ?? 0))
      .slice(0, limit)
      .map(([id, a]) => ({ id, type, name: a.name ?? id, license: LICENSE, inLock: !!lock.assets[id], downloads: a.download_count ?? null }));
    ctx.out(hits.map(h => `${h.inLock ? '*' : ' '} ${h.id.padEnd(40)} ${h.license}  ${h.name}`).join('\n') || '没有匹配的资产');
    return { data: { type, query, results: hits } };
  }),
});

const fetchCmd = defineCommand({
  name: 'polyhaven fetch',
  summary: '按路线档位把资产下载到仓外缓存，校验上游 MD5 并写 SHA-256 溯源凭证',
  usage: ['node tools/assets/polyhaven.mjs fetch (--id <id> | --preset <名>) [--route a|c|d] [--res 1k|2k|4k|8k] [--fmt <格式>] [--cache-dir <目录>] [--dry-run] [--json]'],
  options: {
    id: { type: 'string', arg: '<id>', describe: '锁清单里的资产 id' },
    preset: { type: 'string', arg: '<名>', describe: '拉一整组预设（如 lookdev-core）' },
    route: { ...ROUTE_OPT, default: 'd', describe: '路线档位（默认 d）' },
    res: { type: 'string', arg: '<分辨率>', choices: RESOLUTIONS, describe: '分辨率；超出路线上限直接拒绝' },
    fmt: { type: 'string', arg: '<格式>', choices: ['exr', 'hdr', 'jpg', ...BUNDLE_FORMATS], describe: '格式；不在路线白名单直接拒绝' },
    'cache-dir': CACHE_OPT,
    'dry-run': { type: 'boolean', describe: '只列出将要下载的文件与字节数，不联网不写盘' },
  },
  exitCodes: { 0: '成功', 2: '用法错误', 3: '网络不可用', 4: '超出路线档位 / 非 CC0 / 校验不符', 1: '运行失败' },
  run: guard(async ctx => {
    const lock = loadLock();
    const cacheDir = resolveCacheDir({ cacheDir: ctx.opts['cache-dir'], env: ctx.env });
    const targets = expandTargets(lock, ctx.opts);
    const plans = targets.map(id => resolvePolyhavenAsset(lock, id, { route: ctx.opts.route, res: ctx.opts.res, fmt: lock.assets[id]?.type === 'hdri' || !ctx.opts.preset ? ctx.opts.fmt : null }));
    const files = plans.flatMap(p => p.files.flatMap(f => [f, ...f.include]));
    const bytes = files.reduce((s, f) => s + f.size, 0);
    if (ctx.opts['dry-run']) {
      ctx.out([...files.map(f => `${String(f.size).padStart(12)}  ${f.path}`), `共 ${files.length} 个文件，${(bytes / 1048576).toFixed(1)} MiB（演练，未下载）`].join('\n'));
      return { data: { dryRun: true, route: ctx.opts.route, assets: plans.map(p => ({ id: p.id, res: p.res, fmt: p.fmt })), files: files.map(f => ({ path: f.path, size: f.size, md5: f.md5 })), bytes } };
    }
    const results = [];
    for (const f of files) {
      ctx.log.info(`取 ${f.path}（${(f.size / 1048576).toFixed(1)} MiB）`);
      results.push(await downloadFile(f, { cacheDir }));
    }
    const outputs = results
      .filter(r => r.status === 'downloaded')
      .map(r => ({ path: repoRel(REPO_ROOT, path.join(cacheDir, ...r.path.split('/'))), sha256: r.sha256, kind: 'polyhaven-asset' }));
    ctx.out(`完成：下载 ${outputs.length} 个，已在缓存 ${results.length - outputs.length} 个`);
    return { outputs, data: { dryRun: false, route: ctx.opts.route, files: results, bytes } };
  }),
});

const verifyCmd = defineCommand({
  name: 'polyhaven verify',
  summary: '校验锁文件，并核对缓存里已下载文件的字节数 / MD5 / SHA-256 溯源凭证',
  usage: ['node tools/assets/polyhaven.mjs verify [--cache-dir <目录>] [--strict] [--json]'],
  options: { 'cache-dir': CACHE_OPT, strict: { type: 'boolean', describe: '已下载但缺 .sha256.json 溯源凭证也算失败' } },
  exitCodes: { 0: '通过', 2: '用法错误', 4: '锁文件不合规或缓存文件被篡改', 1: '运行失败' },
  run: guard(async ctx => {
    const lock = loadLock();
    const { counts } = validatePolyhavenLock(lock);
    const cacheDir = resolveCacheDir({ cacheDir: ctx.opts['cache-dir'], env: ctx.env });
    const checked = [];
    for (const id of Object.keys(lock.assets)) for (const f of lockFilesOf(lock, id)) {
      const v = await verifyCachedAsset(f, { cacheDir, strict: ctx.opts.strict });
      if (v.status !== 'missing') checked.push({ id, ...v });
    }
    const bad = checked.filter(v => !v.ok);
    for (const v of checked.filter(x => x.ok && x.status === 'no-sidecar')) ctx.warn('polyhaven-no-sidecar', `${v.path} 没有溯源凭证`, '用 fetch 重新拉一次会补上 .sha256.json');
    ctx.out([...bad.map(v => `✗ ${v.status.padEnd(16)} ${v.path}`), `锁文件合规：HDRI ${counts.hdris}、材质 ${counts.textures}、模型 ${counts.models}、LookDev 预设 ${counts.lookdevPresets}、上游文件 ${counts.files}；缓存里已下载 ${checked.length} 个，问题 ${bad.length} 个`].join('\n'));
    const data = { counts, cached: checked.length, problems: bad, strict: ctx.opts.strict };
    if (bad.length) return { error: new CliError('contract.polyhaven-cache', `缓存里有 ${bad.length} 个文件与锁文件或溯源凭证不符`, { hint: '删掉这些文件后重新 fetch' }), data };
    return { data };
  }),
});

const syncCmd = defineCommand({
  name: 'polyhaven sync-lock',
  summary: '从 api.polyhaven.com 刷新锁文件里的上游地址、字节数、MD5、白平衡与 EV 上限',
  usage: ['node tools/assets/polyhaven.mjs sync-lock [--write] [--json]'],
  options: { write: { type: 'boolean', describe: '写回 engine/assets/polyhaven.lock.json（不加只报告差异）' } },
  exitCodes: { 0: '成功', 2: '用法错误', 3: '网络不可用', 4: '上游结果不合规（非 CC0、类型不符、路径不安全）', 1: '运行失败' },
  run: guard(async ctx => {
    const raw = JSON.parse(await readFile(LOCK_FILE, 'utf8'));
    const ids = Object.keys(raw.assets);
    const next = { ...raw, checksumMode: 'lock-md5+local-sha256', syncedAt: new Date().toISOString().slice(0, 10), assets: {} };
    const changed = [];
    for (let i = 0; i < ids.length; i += 6) {
      const batch = await Promise.all(ids.slice(i, i + 6).map(id => syncAsset(id, raw.assets[id])));
      batch.forEach((a, k) => { const id = ids[i + k]; next.assets[id] = a; if (JSON.stringify(a) !== JSON.stringify(raw.assets[id])) changed.push(id); });
      ctx.log.info(`已刷新 ${Math.min(i + 6, ids.length)}/${ids.length}`);
    }
    const v = validatePolyhavenLock(next);
    if (!v.ok) throw new CliError('contract.polyhaven-lock', `刷新后的锁文件不合规：${v.errors.slice(0, 5).join('；')}`, { hint: '检查上游返回或锁文件里的 type / category', data: v });
    const outputs = [];
    if (ctx.opts.write && changed.length) {
      const text = formatLock(next);
      await writeFile(LOCK_FILE, text);
      outputs.push({ path: 'engine/assets/polyhaven.lock.json', sha256: createHash('sha256').update(text).digest('hex'), kind: 'lock' });
    }
    ctx.out(`${ids.length} 个资产，上游有变化 ${changed.length} 个${ctx.opts.write ? (changed.length ? '，已写回锁文件' : '') : '（未写回；加 --write）'}`);
    return { outputs, data: { counts: v.counts, changed, written: outputs.length > 0 } };
  }),
});

const SUBCOMMANDS = { list: listCmd, search: searchCmd, fetch: fetchCmd, verify: verifyCmd, 'sync-lock': syncCmd };
const top = defineCommand({
  name: 'polyhaven',
  summary: 'Poly Haven 外置 CC0 资产：锁清单、按需拉取、校验',
  usage: ['node tools/assets/polyhaven.mjs <list|search|fetch|verify|sync-lock> [参数] [--json]', 'node tools/assets/polyhaven.mjs <子命令> --help'],
  description: ['二进制只下载到仓外缓存，绝不写进 git 工作区；锁文件 engine/assets/polyhaven.lock.json 只存上游地址、字节数与 MD5。'],
  exitCodes: { 0: '成功', 2: '用法错误', 3: '网络不可用', 4: '锁文件或校验不通过', 1: '运行失败' },
  run: ctx => {
    const name = ctx.args?.sub ?? null;
    if (!name) throw new CliError('usage.missing-subcommand', '缺少子命令', { hint: `可用：${Object.keys(SUBCOMMANDS).join(' / ')}；看 --help` });
    const s = suggest(name, Object.keys(SUBCOMMANDS));
    throw new CliError('usage.unknown-subcommand', `没有子命令 ${name}`, { hint: `${s ? `是不是想写 ${s}？` : ''}可用：${Object.keys(SUBCOMMANDS).join(' / ')}` });
  },
  positionals: [{ name: 'sub', label: '<子命令>', required: false, describe: Object.keys(SUBCOMMANDS).join(' / ') }],
});

export async function main(argv, io) {
  const i = argv.findIndex(a => a === '--' || !a.startsWith('-'));
  const name = i >= 0 && argv[i] !== '--' ? argv[i] : null;
  if (name === 'help') return runCli(top, ['--help'], io);
  if (name && Object.hasOwn(SUBCOMMANDS, name)) return runCli(SUBCOMMANDS[name], [...argv.slice(0, i), ...argv.slice(i + 1)], io);
  return runCli(top, argv, io);
}

if (isMain(import.meta.url)) await main(process.argv.slice(2));
