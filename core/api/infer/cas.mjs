// 北冥引擎 · AI 推理内容寻址缓存（CAS）与内容锁（infer.lock.json）。
// 仅依赖 Node 标准库与 core/foundation 原子写，防止并发重复推理与缓存篡改。
// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteJson } from '../../foundation/index.mjs';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { attachEnvelope } from '../errors-helper.mjs';

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function computeRequestDigest(request) {
  return createHash('sha256').update(canonicalJson(request)).digest('hex');
}

export function computePayloadDigest(payload) {
  return `sha256:${createHash('sha256').update(canonicalJson(payload)).digest('hex')}`;
}

const HEX64_RE = /^[0-9a-f]{64}$/;

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function acquireLock(lockPath, { timeoutMs = 5000, signal = null } = {}) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) {
      const err = new Error('CAS 锁等待已取消');
      err.name = 'AbortError';
      throw err;
    }
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      await handle.close();
      return async () => {
        try { await fs.unlink(lockPath); } catch { /* 锁已被清理 */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const raw = JSON.parse(await fs.readFile(lockPath, 'utf8'));
        if (raw?.pid && !isPidAlive(raw.pid)) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // 读取锁元数据失败时按时间退避重试
      }
      if (Date.now() >= deadline) {
        throw attachEnvelope(new CoreError({
          code: 'TIMEOUT_LEASE_EXPIRED',
          path: '/infer/cas/lock',
          expected: '推理缓存文件锁在超时前释放',
          received: lockPath,
        }));
      }
      await sleep(15);
    }
  }
}

export function createInferCas({ cacheDir = null } = {}) {
  const memoryEntries = new Map();
  const memoryLock = new Map();
  const inFlight = new Map();
  const lockManifestPath = cacheDir ? path.join(cacheDir, 'infer.lock.json') : null;

  async function readLockManifest() {
    if (!lockManifestPath) return Object.fromEntries(memoryLock.entries());
    try {
      const parsed = JSON.parse(await fs.readFile(lockManifestPath, 'utf8'));
      return plainRecord(parsed) ? parsed : {};
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      throw err;
    }
  }

  async function writeLockManifest(manifest) {
    if (!lockManifestPath) {
      memoryLock.clear();
      for (const [k, v] of Object.entries(manifest)) memoryLock.set(k, v);
      return;
    }
    await atomicWriteJson(lockManifestPath, manifest, { mkdir: true });
  }

  function entryFilePath(digest) {
    return path.join(cacheDir, 'blobs', `${digest}.json`);
  }

  // PR70-P2-2：get/put 是对外暴露的边界；digest 只认 64 位小写 hex（sha256），含 ../ 等字符一律拒收，
  // 绝不拼进 cacheDir/blobs 路径，杜绝路径穿越读写缓存目录之外。
  function assertDigest(digest) {
    if (typeof digest !== 'string' || !HEX64_RE.test(digest)) {
      throw attachEnvelope(new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/infer/cas/digest',
        expected: '/^[0-9a-f]{64}$/（sha256 hex）',
        received: digest,
      }));
    }
    return digest;
  }

  async function get(digest) {
    assertDigest(digest);
    const manifest = await readLockManifest();
    const lockEntry = manifest[digest];
    let payload;
    if (!cacheDir) {
      if (!memoryEntries.has(digest)) return null;
      payload = structuredClone(memoryEntries.get(digest));
    } else {
      try {
        payload = JSON.parse(await fs.readFile(entryFilePath(digest), 'utf8'));
      } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
    }
    if (lockEntry?.payloadSha256) {
      const actual = computePayloadDigest(payload);
      if (actual !== lockEntry.payloadSha256) {
        throw attachEnvelope(new CoreError({
          code: 'VERIFY_DIGEST_MISMATCH',
          path: `/infer/cas/${digest}`,
          expected: lockEntry.payloadSha256,
          received: actual,
          message: `CAS 缓存条目 ${digest.slice(0, 12)} 摘要失配，拒绝读取被篡改的推理结果`,
        }));
      }
    }
    return { digest, payload, lock: lockEntry ?? null };
  }

  async function put(digest, payload, meta = {}) {
    assertDigest(digest);
    const payloadSha256 = computePayloadDigest(payload);
    const lockEntry = {
      payloadSha256,
      kind: meta.kind ?? 'unknown',
      provider: meta.provider ?? 'unknown',
      updatedAt: new Date().toISOString(),
    };
    if (!cacheDir) {
      memoryEntries.set(digest, structuredClone(payload));
      memoryLock.set(digest, lockEntry);
      return { digest, payloadSha256, lock: lockEntry };
    }
    const release = await acquireLock(path.join(cacheDir, 'locks', 'manifest.lock'));
    try {
      await atomicWriteJson(entryFilePath(digest), payload, { mkdir: true });
      const manifest = await readLockManifest();
      manifest[digest] = lockEntry;
      await writeLockManifest(manifest);
      return { digest, payloadSha256, lock: lockEntry };
    } finally {
      await release();
    }
  }

  async function getOrCompute(requestKeyObj, computeFn, { kind = 'infer', provider = 'local', signal = null } = {}) {
    const digest = computeRequestDigest(requestKeyObj);
    const hit = await get(digest);
    if (hit) return { cached: true, digest, payload: hit.payload, payloadSha256: hit.lock?.payloadSha256 ?? computePayloadDigest(hit.payload) };

    if (inFlight.has(digest)) {
      const shared = await inFlight.get(digest);
      return { ...shared, cached: true };
    }

    const work = (async () => {
      // PR70-P2-3：acquireLock 必须在 try 内——锁等待超时 / AbortSignal / fs 错误抛出时 finally 才会清掉 inFlight，
      // 否则 rejected promise 永久残留，该 digest 在进程重启前永远复现同一错误、无法重试。
      let release = null;
      try {
        release = cacheDir ? await acquireLock(path.join(cacheDir, 'locks', `${digest}.lock`), { signal }) : null;
        const recheck = await get(digest);
        if (recheck) {
          return { cached: true, digest, payload: recheck.payload, payloadSha256: recheck.lock?.payloadSha256 ?? computePayloadDigest(recheck.payload) };
        }
        const payload = await computeFn({ digest, signal });
        const stored = await put(digest, payload, { kind, provider });
        return { cached: false, digest, payload, payloadSha256: stored.payloadSha256 };
      } finally {
        if (release) await release();
        inFlight.delete(digest);
      }
    })();

    inFlight.set(digest, work);
    return work;
  }

  return Object.freeze({ get, put, getOrCompute, readLockManifest, computeRequestDigest, computePayloadDigest });
}
