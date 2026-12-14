// 北冥引擎 · npm 内容包（beiming-engine）索引提供者与状态探针。
// 只读一次 beiming-engine/catalog.json 与 package.json，不监听文件；仅收包内可取的四类（style / card / manual / template），
// case 与 film 仅在主仓库内，不进索引。缺包或解析失败时返回空条目并保留不含本机路径的诊断原因。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import { createRequire } from 'node:module';

export const CONTENT_PACKAGE = 'beiming-engine';
export const CONTENT_NAMESPACE = 'content';
export const PACK_KINDS = Object.freeze(['style', 'card', 'manual', 'template']);
export const CONTENT_INSTALL_HINT = 'npm install -g beiming-engine-server（仓库检出里运行 npm ci）';

const PACK_KIND_SET = new Set(PACK_KINDS);
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{2,64}$/;
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{1,40}$/;

let cachedDefaultSnapshot = null;

/** Fail-Closed 诊断脱敏：只输出规范错误码或异常类型名，绝不回显原始 err.message，从根上杜绝任何本机路径外泄。 */
function sanitizeErrorReason(err, fallback) {
  const code = typeof err?.code === 'string' && SAFE_ERROR_CODE_RE.test(err.code) ? err.code : null;
  if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND' || code === 'ENOENT') {
    return `未找到依赖内容包 ${CONTENT_PACKAGE}（${code}）`;
  }
  if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
    return `内容包 ${CONTENT_PACKAGE} 未导出总目录（${code}）`;
  }
  if (code === 'ERR_INVALID_PACKAGE_CONFIG') {
    return `内容包 ${CONTENT_PACKAGE} 清单解析失败（${code}）`;
  }
  if (code) {
    return `${fallback}（${code}）`;
  }
  if (err instanceof SyntaxError) {
    return `内容包 ${CONTENT_PACKAGE} 总目录 JSON 解析失败（SyntaxError）`;
  }
  const name = typeof err?.name === 'string' && SAFE_ERROR_NAME_RE.test(err.name) ? err.name : null;
  return name && name !== 'Error' ? `${fallback}（${name}）` : fallback;
}

function emptyCounts() {
  return Object.freeze({ style: 0, card: 0, manual: 0, template: 0 });
}

function makeMissingSnapshot(reason, version = null) {
  const info = Object.freeze({
    package: CONTENT_PACKAGE,
    installed: false,
    status: '未装',
    version,
    namespace: CONTENT_NAMESPACE,
    counts: emptyCounts(),
    totalItems: 0,
    reason,
    installHint: CONTENT_INSTALL_HINT,
  });
  return Object.freeze({
    installed: false,
    error: reason,
    info,
    entries: Object.freeze([]),
  });
}

function toIndexEntry(item) {
  const id = item.id.trim();
  const kind = item.kind;
  const sub = typeof item.sub === 'string' && item.sub.trim() ? item.sub.trim() : null;
  const title = String(item.title ?? id).trim() || id;
  const summary = String(item.summary ?? title).trim() || title;
  const rawTags = Array.isArray(item.tags) ? item.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  const fetchCmd = `beiming content get ${id} --to <空目录>`;

  const tags = [...new Set([kind, ...(sub ? [sub] : []), ...rawTags])];
  const body = [title, summary, ...rawTags].filter(Boolean).join(' ');

  const blueprint = {
    kind,
    ...(sub ? { sub } : {}),
    ...(item.path ? { path: item.path } : {}),
    ...(item.entry ? { entry: item.entry } : {}),
    ...(item.doc ? { doc: item.doc } : {}),
    ...(item.mount ? { mount: item.mount } : {}),
  };

  const params = {
    kind,
    ...(sub ? { sub } : {}),
    summary,
    tags: Object.freeze([...rawTags]),
    ...(item.status ? { status: item.status } : {}),
    ...(item.mount ? { mount: item.mount } : {}),
  };

  return Object.freeze({
    id,
    ns: CONTENT_NAMESPACE,
    title,
    summary,
    tags: Object.freeze(tags),
    backends: Object.freeze([]),
    grade: 'L2',
    costBand: 'low',
    notWhen: Object.freeze([]),
    appliesWhen: Object.freeze([]),
    body,
    sections: Object.freeze({
      params: Object.freeze(params),
      blueprint: Object.freeze(blueprint),
      pitfalls: Object.freeze({
        note: '内容包条目来自 npm 依赖 beiming-engine，仅收 style / card / manual / template 四类；取用目标目录须为空。',
      }),
      examples: Object.freeze({
        fetch: fetchCmd,
        hint: `取到本地空目录：${fetchCmd}`,
      }),
    }),
  });
}

function readContentPackSnapshot(options = {}) {
  const from = options.from ?? import.meta.url;
  const resolve = typeof options.resolve === 'function'
    ? options.resolve
    : (spec) => createRequire(from).resolve(spec);
  const readFile = typeof options.readFile === 'function' ? options.readFile : fs.readFileSync;

  let catalogPath;
  try {
    catalogPath = resolve(`${CONTENT_PACKAGE}/catalog.json`);
  } catch (err) {
    return makeMissingSnapshot(sanitizeErrorReason(err, `无法解析 ${CONTENT_PACKAGE}/catalog.json`));
  }

  let version = null;
  try {
    const pkgPath = resolve(`${CONTENT_PACKAGE}/package.json`);
    const pkg = JSON.parse(readFile(pkgPath, 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) version = pkg.version.trim();
  } catch {
    // package.json 版本读不到时仍继续读总目录，不阻断检索
  }

  let catalog;
  try {
    catalog = JSON.parse(readFile(catalogPath, 'utf8'));
  } catch (err) {
    return makeMissingSnapshot(sanitizeErrorReason(err, `读取或解析 ${CONTENT_PACKAGE}/catalog.json 失败`), version);
  }

  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.items)) {
    return makeMissingSnapshot(`内容包 ${CONTENT_PACKAGE}/catalog.json 格式异常：缺少 items 数组`, version);
  }

  const counts = { style: 0, card: 0, manual: 0, template: 0 };
  const entries = [];
  for (const item of catalog.items) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) continue;
    if (!PACK_KIND_SET.has(item.kind)) continue;
    counts[item.kind] += 1;
    entries.push(toIndexEntry(item));
  }

  const info = Object.freeze({
    package: CONTENT_PACKAGE,
    installed: true,
    status: '已装',
    version,
    namespace: CONTENT_NAMESPACE,
    counts: Object.freeze(counts),
    totalItems: entries.length,
    fetchHint: 'beiming content get <编号> --to <空目录>',
  });

  return Object.freeze({
    installed: true,
    error: null,
    info,
    entries: Object.freeze(entries),
  });
}

function getSnapshot(options) {
  if (options && (options.from || options.resolve || options.readFile)) {
    return readContentPackSnapshot(options);
  }
  if (!cachedDefaultSnapshot) cachedDefaultSnapshot = readContentPackSnapshot();
  return cachedDefaultSnapshot;
}

/** 读取内容包安装状态与四类条目计数（默认按进程缓存一次，绝不回传宿主绝对路径）。 */
export function inspectContentPack(options = null) {
  return getSnapshot(options).info;
}

/**
 * 构建内容包 PackProvider（供 createCompiledIndex / createV4ControlPlane 使用）。
 * 同一实例与默认进程快照只读盘一次；缺包或解析失败时返回空列表并附带诊断 error。
 */
export function createContentPackProvider(options = null) {
  const hasCustom = Boolean(options && (options.from || options.resolve || options.readFile));
  let instanceSnapshot = null;
  const load = () => {
    if (!hasCustom) return getSnapshot(null);
    if (!instanceSnapshot) instanceSnapshot = readContentPackSnapshot(options);
    return instanceSnapshot;
  };

  return Object.freeze({
    id: CONTENT_PACKAGE,
    get info() {
      return load().info;
    },
    get error() {
      return load().error;
    },
    exportIndexEntries() {
      const snap = load();
      return snap.error ? { items: [], error: snap.error } : { items: snap.entries };
    },
  });
}
