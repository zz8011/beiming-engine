// 北冥引擎 · CAS 乐观锁共用的「文档摘要」：键序无关的规范化 JSON 取 SHA-256。
// 服务端（node:crypto）与修改单导入导出（纯 JS FNV-1a）共用同一份规范化文本，只是哈希算法不同。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { attachEnvelope } from './errors-helper.mjs';
import { CoreError } from '../kernel/errors.mjs';

export const FILM_DIGEST_PREFIX = 'sha256:';

// 对象键递归升序、数组保序、undefined 一律剔除：保证「同内容不同键序」得到同一份规范化文本。
export function canonicalJsonStringify(value) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).filter(([, val]) => val !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, val]) => [k, walk(val)]));
    }
    return v;
  };
  return JSON.stringify(walk(value));
}

// 影片文档摘要 = 'sha256:' + canonical JSON 的 SHA-256 hex；GET 下发、PUT 用 expectedDigest 比对。
export function computeFilmDocDigest(doc) {
  return `${FILM_DIGEST_PREFIX}${createHash('sha256').update(canonicalJsonStringify(doc)).digest('hex')}`;
}

// 客户端既可直接回传 GET 下发的带前缀摘要，也可只带 64 位 hex；两种写法等价。
export const isDigestHex64 = (v) => typeof v === 'string' && new RegExp(`^(${FILM_DIGEST_PREFIX})?[0-9a-f]{64}$`, 'i').test(v);
// 前缀剥离必须与 isDigestHex64 的 /i 口径一致：'SHA256:'/'Sha256:' 同样放行，并统一规范成小写 hex。
export const digestHex64 = (v) => (typeof v === 'string' ? v.replace(/^sha256:/i, '').toLowerCase() : v);

// CAS 失败必须带齐 expected/received 两侧值，客户端才能区分「过期基线」与「文档漂移」。
export const casConflict = (field, expected, actual) => attachEnvelope(new CoreError({
  code: 'CONFLICT_REV', path: `/${field}`, expected, received: actual,
  message: `CAS 校验失败：${field} 期望 ${String(expected)}，当前实际为 ${String(actual)}；未写入任何磁盘或内存状态，请重新读取后重试。`,
}));