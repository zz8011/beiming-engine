// 北冥引擎 · ext.gen-video/1.0 & ext.gen-image/1.0 子进程 IPC 适配封装（ipc-jsonl）。
// 请求先过 Fail-Closed 校验再启动子进程；默认以 workspaceRoot 为 cwd；响应严检未知键、shot_hash 与磁盘产物真验；finally 强制回收。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { DEFAULT_IPC_TIMEOUT_MS, createIpcJsonlClient } from '../ipc-jsonl.mjs';
import { validatePluginManifest } from '../plugin-manifest.mjs';
import {
  GEN_IMAGE_BACKEND_ID, GEN_MEDIA_CONTRACTS, GEN_VIDEO_BACKEND_ID, SHA256_HEX_RE,
  assertAllowedKeys, assertSafeRelativePath, assertSafeWorkspacePath, computeGenShotHash,
  validateGenImageRequest, validateGenVideoRequest,
} from './contract.mjs';

const RESPONSE_KEYS = new Set(['format', 'ok', 'shot_id', 'shot_hash', 'artifact', 'meta']);
const ARTIFACT_KEYS = new Set(['path', 'sha256', 'bytes', 'mime']);
const fail = (code, at, received, expected) => { throw new CoreError({ code, path: at, received, expected }); };

/** 校验 ext.gen-video / ext.gen-image 的 plugin-manifest/1.0 清单（强制 subprocess 隔离）。 */
export function validateGenMediaPluginManifest(raw) {
  const manifest = validatePluginManifest(raw);
  if (manifest.kind !== 'render-backend') fail('INVALID_VALUE', '/manifest/kind', manifest.kind, 'render-backend');
  if (!Object.hasOwn(GEN_MEDIA_CONTRACTS, manifest.backendId)) {
    fail('INVALID_VALUE', '/manifest/backendId', manifest.backendId, `${GEN_VIDEO_BACKEND_ID} | ${GEN_IMAGE_BACKEND_ID}`);
  }
  if (manifest.isolation !== 'subprocess') fail('INVALID_VALUE', '/manifest/isolation', manifest.isolation, 'subprocess（生成式媒体插件必须子进程隔离）');
  return manifest;
}

/** 校验子进程返回的生成式媒体响应（Fail-Closed、未知键拦截、shot_hash 与工作区磁盘产物真验）。 */
export function validateGenMediaResponse(raw, { expectedFormat, expectedShotId, expectedShotHash, workspaceRoot = null } = {}) {
  if (!plainRecord(raw)) fail('INVALID_VALUE', '/response', raw, `${expectedFormat} 响应对象`);
  assertAllowedKeys(raw, RESPONSE_KEYS, '/response');
  if (raw.format !== expectedFormat || raw.ok !== true) fail('INVALID_VALUE', '/response/ok', [raw.format, raw.ok], `${expectedFormat} 且 ok=true`);
  if (raw.shot_id !== expectedShotId) fail('INVALID_VALUE', '/response/shot_id', raw.shot_id, expectedShotId);
  if (typeof raw.shot_hash !== 'string' || !SHA256_HEX_RE.test(raw.shot_hash) || (expectedShotHash && raw.shot_hash !== expectedShotHash)) {
    fail('VERIFY_DIGEST_MISMATCH', '/response/shot_hash', raw.shot_hash, expectedShotHash ?? '64 位小写十六进制 shot_hash');
  }
  if (!plainRecord(raw.artifact)) fail('INVALID_VALUE', '/response/artifact', raw.artifact, '{ path, sha256, bytes, mime }');
  assertAllowedKeys(raw.artifact, ARTIFACT_KEYS, '/response/artifact');
  const safePath = workspaceRoot
    ? assertSafeWorkspacePath(workspaceRoot, raw.artifact.path, '/response/artifact/path')
    : assertSafeRelativePath(raw.artifact.path, '/response/artifact/path');
  if (typeof raw.artifact.sha256 !== 'string' || !SHA256_HEX_RE.test(raw.artifact.sha256)) {
    fail('INVALID_VALUE', '/response/artifact/sha256', raw.artifact.sha256, '64 位小写十六进制 sha256');
  }
  if (!Number.isSafeInteger(raw.artifact.bytes) || raw.artifact.bytes < 1) fail('INVALID_VALUE', '/response/artifact/bytes', raw.artifact.bytes, '正整数文件字节数');
  if (typeof raw.artifact.mime !== 'string' || !raw.artifact.mime.trim()) fail('INVALID_VALUE', '/response/artifact/mime', raw.artifact.mime, '非空 MIME 类型');
  if (raw.meta !== undefined && !plainRecord(raw.meta)) fail('INVALID_VALUE', '/response/meta', raw.meta, '可选普通对象');
  if (workspaceRoot) {
    const abs = path.join(fs.realpathSync(workspaceRoot), safePath);
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) fail('VERIFY_ASSET_MISSING', '/response/artifact/path', safePath, '工作区内真实存在的普通产出文件');
    if (st.size !== raw.artifact.bytes) fail('VERIFY_DIGEST_MISMATCH', '/response/artifact/bytes', st.size, raw.artifact.bytes);
    const actualSha = createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    if (actualSha !== raw.artifact.sha256) fail('VERIFY_ASSET_DIGEST_MISMATCH', '/response/artifact/sha256', raw.artifact.sha256, actualSha);
  }
  return Object.freeze({
    format: expectedFormat, ok: true, shot_id: raw.shot_id, shot_hash: raw.shot_hash,
    artifact: Object.freeze({ path: safePath, sha256: raw.artifact.sha256, bytes: raw.artifact.bytes, mime: raw.artifact.mime.trim() }),
    ...(raw.meta !== undefined ? { meta: Object.freeze({ ...raw.meta }) } : {}),
  });
}

/** 创建 ext.gen-video / ext.gen-image 子进程 IPC 适配器（先验后启，默认 cwd 对齐 workspaceRoot，异常必回收）。 */
export function createGenMediaAdapter({
  id = GEN_VIDEO_BACKEND_ID, command, args = [], cwd = undefined, env = {},
  workspaceRoot = null, verifyDigests = false, timeoutMs = DEFAULT_IPC_TIMEOUT_MS, spawnFn = spawn,
} = {}) {
  if (!Object.hasOwn(GEN_MEDIA_CONTRACTS, id)) fail('INVALID_VALUE', '/id', id, `${GEN_VIDEO_BACKEND_ID} | ${GEN_IMAGE_BACKEND_ID}`);
  const format = GEN_MEDIA_CONTRACTS[id];
  const isVideo = id === GEN_VIDEO_BACKEND_ID;
  const op = isVideo ? 'gen_video' : 'gen_image';
  const effectiveCwd = cwd ?? (workspaceRoot ?? undefined);

  async function generate(rawRequest, { signal = null, timeoutMs: reqTimeoutMs } = {}) {
    const reqOpts = { workspaceRoot, verifyDigests };
    const req = isVideo ? validateGenVideoRequest(rawRequest, reqOpts) : validateGenImageRequest(rawRequest, reqOpts);
    const shot_hash = computeGenShotHash(req, reqOpts);
    const effectiveTimeout = reqTimeoutMs ?? req.timeout_ms ?? timeoutMs;
    const client = createIpcJsonlClient({ backendId: id, command, args, cwd: effectiveCwd, env, timeoutMs: effectiveTimeout, spawnFn, sessionSignal: signal });
    try {
      const caps = await client.handshake(signal);
      const wire = await client.request(op, { request: req, shot_hash, ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}) }, { signal, timeoutMs: effectiveTimeout });
      const response = validateGenMediaResponse(wire, {
        expectedFormat: format, expectedShotId: req.shot_id, expectedShotHash: shot_hash,
        workspaceRoot: workspaceRoot ?? effectiveCwd ?? process.cwd(),
      });
      return Object.freeze({ caps, request: req, shot_hash, response });
    } finally {
      await client.close();
    }
  }

  return Object.freeze({ id, format, generate });
}
