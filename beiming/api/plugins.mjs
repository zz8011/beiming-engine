// 使用者装的插件：$BEIMING_HOME/plugins.json 的读写、每个插件的状态、启动时按清单装载渲染后端。
// 这一版只装 render-backend 一类、in-process 一种隔离（见 docs/PLUGINS.md）。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson } from '../../core/foundation/atomic-fs.mjs';
import { pathToFileURL } from 'node:url';
import { CANONICAL_BACKEND_IDS } from '../../core/backends/caps.mjs';
import { resolveBackendAlias } from '../../core/backends/index.mjs';
import { assertLoadablePlugin, checkManifestBackend, validatePluginManifest } from '../../core/backends/plugin-manifest.mjs';
import { CoreError, plainRecord } from '../../core/kernel/errors.mjs';
import { importPluginEntry, readPluginEntry } from './plugin-load.mjs';

export const PLUGINS_FORMAT = 'beiming-plugins/1.0';
/** 插件状态 → 给人看的说法。 */
export const PLUGIN_STATUS = Object.freeze({
  available: '可用',
  'digest-changed': '摘要变了',
  missing: '目录不见了',
  unsupported: '种类暂不支持',
  invalid: '清单不合规',
  'load-failed': '装不上',
});

const error = (code, message, at, received, expected) => new CoreError({ code, path: at, received, expected: expected ?? message, message });
const missing = (err) => err?.code === 'ENOENT' || err?.code === 'ENOTDIR';

export const pluginsFile = (home) => path.join(home, 'plugins.json');

/** 读 plugins.json；还没有这个文件时是空表。 */
export async function readPluginsFile(home) {
  let text;
  try { text = await fs.readFile(pluginsFile(home), 'utf8'); } catch (err) {
    if (missing(err)) return { format: PLUGINS_FORMAT, plugins: [] };
    throw err;
  }
  let doc;
  try { doc = JSON.parse(text); } catch (err) {
    throw error('INVALID_VALUE', `$BEIMING_HOME/plugins.json 不是合法的 JSON（${err.message}）；修好它或删掉后重新 beiming plugin add`, '/plugins.json', null);
  }
  const ok = plainRecord(doc) && doc.format === PLUGINS_FORMAT && Array.isArray(doc.plugins)
    && doc.plugins.every((p) => plainRecord(p) && typeof p.id === 'string' && typeof p.dir === 'string' && typeof p.entryDigest === 'string');
  if (!ok) throw error('INVALID_VALUE', `$BEIMING_HOME/plugins.json 的结构不是 { format: "${PLUGINS_FORMAT}", plugins: [{ id, dir, entryDigest }] }；修好它或删掉后重新 beiming plugin add`, '/plugins.json', null);
  return doc;
}

// 数据目录可能是这条命令第一次建：建成只有本人能进的 0700（常驻进程也是这个权限），免得随后体检报目录权限不对
async function writePluginsFile(home, plugins) {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await atomicWriteJson(pluginsFile(home), { format: PLUGINS_FORMAT, plugins });
}

/** 北冥自带后端的名字（不管这台机器上接没接通）插件都不能用：否则能冒充自带后端，把能力清单里那一行点亮。 */
function reservedBackendId(backendId) {
  // 先按后端工厂的别名表归一：ext.raea、ext.pt、ext.vork 这类是自带后端的别名，登记时会落到自带后端那一行
  let canonical = backendId;
  try { canonical = resolveBackendAlias(backendId); } catch { /* 名字本身不合规由清单校验报 */ }
  if (!CANONICAL_BACKEND_IDS.includes(canonical)) return null;
  const whose = canonical === backendId ? '是北冥自带后端的名字' : `是北冥自带后端 ${canonical} 的别名`;
  return `后端标识 ${backendId} ${whose}，插件不能用；把清单的 backendId 改成别的 ext.<名字>（摘要锁不用变）`;
}

async function readManifest(dir) {
  let text;
  try { text = await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'); } catch (err) {
    if (missing(err)) throw error('INVALID_ARGUMENT', `${dir} 里没有 plugin.json（插件清单）`, '/plugin.json', dir);
    throw err;
  }
  try { return JSON.parse(text); } catch (err) {
    throw error('INVALID_VALUE', `${path.join(dir, 'plugin.json')} 不是合法的 JSON（${err.message}）`, '/plugin.json', null);
  }
}

/** beiming plugin add 的全部核对：目录在、清单合规、这一版能装、入口文件摘要等于清单的摘要锁。 */
export async function inspectPluginDir(dir) {
  let real;
  try { real = await fs.realpath(dir); } catch (err) {
    if (missing(err)) throw error('INVALID_ARGUMENT', `插件目录 ${dir} 不存在`, '/dir', dir);
    throw err;
  }
  const raw = await readManifest(real);
  assertLoadablePlugin(raw);
  const manifest = validatePluginManifest(raw);
  const reserved = reservedBackendId(manifest.backendId);
  if (reserved) throw error('INVALID_VALUE', reserved, '/backendId', manifest.backendId);
  const { digest } = await readPluginEntry(real, manifest.entry);
  if (digest !== manifest.executorDigest) {
    throw error('VERIFY_DIGEST_MISMATCH', `清单的摘要锁 executorDigest 写的是 ${manifest.executorDigest}，入口文件 ${manifest.entry} 现在是 ${digest}；确认入口文件是你要发的版本后，把 executorDigest 改成后者`, '/manifest/executorDigest', manifest.executorDigest, digest);
  }
  return { dir: real, manifest, digest };
}

/** 登记一个插件（同 id 的旧登记被替换）。 */
export async function addPlugin(home, dir) {
  const found = await inspectPluginDir(dir);
  const { plugins } = await readPluginsFile(home);
  const next = [...plugins.filter((p) => p.id !== found.manifest.id), { id: found.manifest.id, dir: found.dir, entryDigest: found.digest }];
  await writePluginsFile(home, next);
  return found;
}

/** 去掉一个插件的登记（不动插件目录里的文件）；没有这个 id 时抛 INVALID_NOT_FOUND。 */
export async function removePlugin(home, id) {
  const { plugins } = await readPluginsFile(home);
  if (!plugins.some((p) => p.id === id)) throw error('INVALID_NOT_FOUND', `没有登记过插件 ${id}${plugins.length ? `；已登记的：${plugins.map((p) => p.id).join('、')}` : '；现在一个也没有'}`, '/id', id);
  await writePluginsFile(home, plugins.filter((p) => p.id !== id));
}

// reason 会进能力清单（给 agent 看，不回传本机路径）：原因里出现的插件目录换成「<插件目录>」，目录本身只在 dir 字段里
const row = (rec, manifest, status, reason = null) => ({
  id: rec.id, version: manifest?.version ?? null, kind: manifest?.kind ?? null, license: manifest?.license ?? null,
  backendId: manifest?.backendId ?? null, dir: rec.dir, status, statusText: PLUGIN_STATUS[status],
  reason: typeof reason === 'string' && rec.dir ? reason.split(pathToFileURL(rec.dir).href).join('<插件目录>').split(rec.dir).join('<插件目录>') : reason,
});

/** 一个已登记插件现在的状态（不加载入口）；available 时带上冻结的清单。 */
async function checkPlugin(rec) {
  let raw;
  try { raw = await readManifest(rec.dir); } catch (err) {
    if (err?.code === 'INVALID_ARGUMENT') return { row: row(rec, null, 'missing', '插件目录或其中的 plugin.json 不见了') };
    return { row: row(rec, null, 'invalid', err.message) };
  }
  const named = plainRecord(raw) ? raw : null;
  try { assertLoadablePlugin(named); } catch (err) { return { row: row(rec, named, 'unsupported', err.message) }; }
  let manifest;
  try { manifest = validatePluginManifest(raw); } catch (err) { return { row: row(rec, named, 'invalid', err.message) }; }
  if (manifest.id !== rec.id) return { row: row(rec, manifest, 'invalid', `清单 id 变成了 ${manifest.id}，和登记时的 ${rec.id} 不一样；重新 beiming plugin add`) };
  let digest;
  try { ({ digest } = await readPluginEntry(rec.dir, manifest.entry)); } catch (err) {
    return { row: row(rec, manifest, 'missing', err.code === 'INVALID_ARGUMENT' ? err.message : `读不到入口文件 ${manifest.entry}（${err.code ?? err.message}）`) };
  }
  if (digest !== rec.entryDigest || digest !== manifest.executorDigest) {
    return { row: row(rec, manifest, 'digest-changed', `入口文件 ${manifest.entry} 的摘要是 ${digest}，登记时是 ${rec.entryDigest}，清单写的是 ${manifest.executorDigest}；确认改动可信后改清单的摘要锁并重新 beiming plugin add`) };
  }
  const reserved = reservedBackendId(manifest.backendId);
  if (reserved) return { row: row(rec, manifest, 'load-failed', reserved) };
  return { row: row(rec, manifest, 'available'), manifest };
}

/** beiming plugin list：每个已登记插件的状态。 */
export async function listPlugins(home) {
  const { plugins } = await readPluginsFile(home);
  const rows = await Promise.all(plugins.map(async (rec) => (await checkPlugin(rec)).row));
  // 两个插件写了同一个后端标识：启动时只装得上先登记的那个，列表里照实说
  const seen = new Set();
  return rows.map((r) => {
    if (r.status !== 'available') return r;
    if (seen.has(r.backendId)) return { ...r, status: 'load-failed', reason: `后端标识 ${r.backendId} 已经被另一个插件占用` };
    seen.add(r.backendId);
    return r;
  });
}

/**
 * 启动时装载：对每个插件重新校验清单 → 核对入口摘要 → 加载入口 → 后端过 SPI 校验。
 * 一个装不上不影响别的；返回每个插件的状态行，装上的另带 manifest 和 backend。takenIds 是已被内置后端占用的标识。
 */
export async function loadPlugins(home, { takenIds = [] } = {}) {
  const taken = new Set(takenIds);
  let records;
  try { ({ plugins: records } = await readPluginsFile(home)); } catch (err) {
    return [{ ...row({ id: 'plugins.json', dir: pluginsFile(home) }, null, 'invalid', err.message) }];
  }
  const out = [];
  for (const rec of records) {
    const checked = await checkPlugin(rec);
    if (!checked.manifest) { out.push(checked.row); continue; }
    const { manifest } = checked;
    try {
      if (taken.has(manifest.backendId)) throw new Error(`后端标识 ${manifest.backendId} 已经被另一个插件占用`);
      const mod = await importPluginEntry(rec.dir, manifest.entry, rec.entryDigest);
      if (typeof mod.createRenderBackend !== 'function') throw new Error(`入口文件 ${manifest.entry} 没有导出 createRenderBackend 函数`);
      const backend = await mod.createRenderBackend({ manifest });
      checkManifestBackend(manifest, backend);
      taken.add(manifest.backendId);
      out.push({ ...checked.row, manifest, backend });
    } catch (err) {
      out.push(row(rec, manifest, 'load-failed', err.message));
    }
  }
  return out;
}
