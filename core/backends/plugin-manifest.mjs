// 北冥引擎 · 插件清单规范校验器（plugin-manifest/1.0）：覆盖 4 类插件并守卫开源净室与摘要锁。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { CoreError, plainRecord, unsafeKey } from '../kernel/errors.mjs';
import { validateRenderBackend } from '../kernel/spi.mjs';
import { isCanonicalBackendId, validateCapsDescriptor } from './caps.mjs';

export const PLUGIN_MANIFEST_FORMAT = 'plugin-manifest/1.0';
export const PLUGIN_KINDS = Object.freeze(['render-backend', 'card-pack', 'audio-provider', 'qa-probe']);
export const VALID_ISOLATION = Object.freeze(['in-process', 'subprocess']);

const PLUGIN_ID_RE = /^[a-z][a-z0-9._-]{1,63}$/;
// 标准 SemVer 2.0.0：拒绝非法 prerelease（如 1.2.3- / 1.2.3-01），支持可选 +build.metadata。
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/;
/**
 * 强 copyleft 许可族：license 命中任一族名即视为 copyleft，禁止 in-process 装载、强制 subprocess 隔离。
 * 按族名整词匹配以覆盖其全部版本与后缀：GPL/AGPL/LGPL 之外补齐 EPL（EPL-2.0）、OSL（OSL-3.0）、EUPL（EUPL-1.2）、SSPL。
 */
const COPYLEFT_RE = /\b(?:GPL|AGPL|LGPL|EPL|OSL|EUPL|SSPL)\b/i;

const fail = (path, expected, received) => {
  throw new CoreError({ code: 'INVALID_VALUE', path, expected, received });
};

function assertSafeEntryPath(entry) {
  if (typeof entry !== 'string') fail('/manifest/entry', '非空相对入口路径', entry);
  // normalize-before-validate：先 trim，再对规范化结果做全部守卫并返回它。
  const e = entry.trim();
  if (!e) fail('/manifest/entry', '非空相对入口路径', entry);
  if (e.startsWith('/') || e.startsWith('\\') || /^[A-Za-z]:/.test(e) || e.includes('\0')) {
    fail('/manifest/entry', '禁止绝对路径与空字节', entry);
  }
  const parts = e.replaceAll('\\', '/').split('/');
  if (parts.some((p) => p === '..' || unsafeKey(p))) {
    fail('/manifest/entry', '禁止目录穿越与危险路径段', entry);
  }
  return e;
}

function freezeNonEmptyStringArray(value, path) {
  if (!Array.isArray(value) || value.length === 0) fail(path, '非空字符串数组', value);
  const out = [];
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') fail(`${path}/${i}`, '非空安全字符串', value[i]);
    // 先 trim，再对去空白后的值做 unsafeKey 校验，并返回去空白后的值。
    const trimmed = value[i].trim();
    if (!trimmed || unsafeKey(trimmed)) fail(`${path}/${i}`, '非空安全字符串', value[i]);
    out.push(trimmed);
  }
  return Object.freeze(out);
}

const KIND_VALIDATORS = Object.freeze({
  'render-backend': (raw) => {
    const rawBackendId = typeof raw.backendId === 'string' ? raw.backendId.trim() : undefined;
    const capsBackendId = typeof raw.caps?.backendId === 'string' ? raw.caps.backendId.trim() : undefined;
    if (rawBackendId !== undefined && capsBackendId !== undefined && rawBackendId !== capsBackendId) {
      fail('/manifest/caps/backendId', `与 /manifest/backendId 一致（${rawBackendId}）`, capsBackendId);
    }
    const backendId = rawBackendId ?? capsBackendId;
    // 与 caps/1.0、resolveBackendAlias 同一个单源谓词：清单里的 backendId 必须能直接喂给后端工厂。
    if (!isCanonicalBackendId(backendId)) {
      fail('/manifest/backendId', 'beiming-* 或 ext.* 规范后端标识', backendId);
    }
    const caps = raw.caps !== undefined ? validateCapsDescriptor({ backendId, ...raw.caps }) : undefined;
    return { backendId, ...(caps ? { caps } : {}) };
  },
  'card-pack': (raw) => ({
    cards: freezeNonEmptyStringArray(raw.cards, '/manifest/cards'),
    namespaces: raw.namespaces ? freezeNonEmptyStringArray(raw.namespaces, '/manifest/namespaces') : Object.freeze(['card']),
  }),
  'audio-provider': (raw) => {
    if (raw.commercialLicense !== true) {
      fail('/manifest/commercialLicense', 'true（禁止加载 #286 非商用音频权重）', raw.commercialLicense);
    }
    return {
      commercialLicense: true,
      tiers: freezeNonEmptyStringArray(raw.tiers, '/manifest/tiers'),
    };
  },
  'qa-probe': (raw) => ({
    metrics: freezeNonEmptyStringArray(raw.metrics, '/manifest/metrics'),
  }),
});

/** 严格校验并冻结 plugin-manifest/1.0 对象（Fail-Closed）。 */
export function validatePluginManifest(raw) {
  if (!plainRecord(raw)) fail('/manifest', 'plugin-manifest/1.0 普通对象', raw);
  if (raw.format !== PLUGIN_MANIFEST_FORMAT) fail('/manifest/format', PLUGIN_MANIFEST_FORMAT, raw.format);
  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id) || unsafeKey(raw.id)) {
    fail('/manifest/id', '小写字母开头的合法插件标识', raw.id);
  }
  if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) {
    fail('/manifest/version', 'SemVer 版本号（如 1.0.0）', raw.version);
  }
  if (typeof raw.kind !== 'string' || !Object.hasOwn(KIND_VALIDATORS, raw.kind)) {
    fail('/manifest/kind', PLUGIN_KINDS.join(' | '), raw.kind);
  }
  if (typeof raw.license !== 'string' || !raw.license.trim()) {
    fail('/manifest/license', '非空 SPDX 许可标识', raw.license);
  }
  const isolation = raw.isolation ?? 'in-process';
  if (!VALID_ISOLATION.includes(isolation)) fail('/manifest/isolation', VALID_ISOLATION.join(' | '), isolation);
  if (isolation === 'in-process' && COPYLEFT_RE.test(raw.license)) {
    fail('/manifest/isolation', '强 copyleft（GPL/AGPL/LGPL/EPL/OSL/EUPL/SSPL）插件禁止 in-process 装载，必须使用 subprocess 隔离', isolation);
  }
  const entry = assertSafeEntryPath(raw.entry);
  if (typeof raw.executorDigest !== 'string' || !SHA256_RE.test(raw.executorDigest)) {
    fail('/manifest/executorDigest', 'sha256:<64位小写十六进制>（用于缓存失效锁）', raw.executorDigest);
  }
  const extra = KIND_VALIDATORS[raw.kind](raw);
  return Object.freeze({
    format: PLUGIN_MANIFEST_FORMAT,
    id: raw.id,
    version: raw.version,
    kind: raw.kind,
    license: raw.license.trim(),
    isolation,
    entry,
    executorDigest: raw.executorDigest,
    ...extra,
  });
}

/** 这一版能装载的插件：只有 render-backend 一类、in-process 一种隔离。 */
export const LOADABLE_PLUGIN_KIND = 'render-backend';
export const LOADABLE_ISOLATION = 'in-process';

/**
 * 清单写的种类或隔离方式这一版还不能装时抛 CAPABILITY_UNSUPPORTED（说清是哪一类、哪种隔离）。
 * 在完整校验之前调用：audio-provider 这类清单缺本类必填字段时，也先报「这一版不支持」而不是字段错。
 */
export function assertLoadablePlugin(raw) {
  const kind = raw?.kind;
  const isolation = raw?.isolation ?? LOADABLE_ISOLATION;
  if (PLUGIN_KINDS.includes(kind) && kind !== LOADABLE_PLUGIN_KIND) {
    const message = `这一版还不支持装载 ${kind} 类插件，只能装 ${LOADABLE_PLUGIN_KIND}`;
    throw new CoreError({ code: 'CAPABILITY_UNSUPPORTED', path: '/manifest/kind', expected: LOADABLE_PLUGIN_KIND, received: kind, message });
  }
  if (VALID_ISOLATION.includes(isolation) && isolation !== LOADABLE_ISOLATION) {
    const message = `这一版还不支持 ${isolation} 隔离的插件，只能装 ${LOADABLE_ISOLATION}（和引擎同一进程）`;
    throw new CoreError({ code: 'CAPABILITY_UNSUPPORTED', path: '/manifest/isolation', expected: LOADABLE_ISOLATION, received: isolation, message });
  }
}

/** 核对清单和它交出的后端对得上：清单合规、这一版能装、后端过 SPI 校验、后端标识等于清单的 backendId。返回冻结的清单。 */
export function checkManifestBackend(manifestRaw, backend) {
  assertLoadablePlugin(manifestRaw);
  const manifest = validatePluginManifest(manifestRaw);
  validateRenderBackend(backend);
  const backendId = backend.canonicalId ?? backend.id;
  if (backend.id !== manifest.backendId || backendId !== manifest.backendId) {
    fail('/backend/id', `与清单 backendId 一致（${manifest.backendId}）`, backend.id);
  }
  return manifest;
}

/** 按清单登记后端：内置后端和外部插件都走这一个函数进登记表。 */
export function registerManifestBackend(registry, manifestRaw, backend) {
  const manifest = checkManifestBackend(manifestRaw, backend);
  registry.register(backend);
  return manifest;
}
