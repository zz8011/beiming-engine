// 北冥引擎 · 统一 AI 推理网关（paint / audio / review 单口收口）。
// 强制 $0 本地回环优先路由、CAS 内容锁、D08 人类花费审批闸与 D11 AIGC 溯源元数据。
// SPDX-License-Identifier: MIT
import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { abortedError, attachEnvelope, isAbortError, MAX_APPROVAL_FILE_BYTES, trimRefusalKeep } from '../errors-helper.mjs';
import { createInferCas } from './cas.mjs';

export { MAX_APPROVAL_FILE_BYTES };

export const INFER_KINDS = Object.freeze(['paint', 'audio', 'review']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return true;
  try {
    const parsed = new URL(rawUrl);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

// D08 花费审批闸：仅放行人类导演签署、结论为 approve 且声明有限非负 maxCostUsd 的审批记录。
const HUMAN_SIGNER = 'human';
const SAFE_APPROVAL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;

async function readBoundedUtf8(fh, maxBytes) {
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  while (total <= maxBytes) {
    const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  if (total > maxBytes) return null;
  return buf.subarray(0, total).toString('utf8');
}

export function signSpendApproval(approval, secret) {
  if (!plainRecord(approval) || typeof secret !== 'string' || !secret) {
    throw attachEnvelope(new CoreError({ code: 'INVALID_ARGUMENT', path: '/infer/spendApproval', expected: '审批对象与非空服务端密钥' }));
  }
  const canonical = JSON.stringify({
    approvalId: approval.approvalId ?? '', filmId: approval.filmId ?? '', kind: approval.kind ?? '',
    decision: approval.decision ?? '', status: approval.status ?? 'approved',
    quote: approval.quote ?? '', reviewer: approval.reviewer ?? '',
    maxCostUsd: approval.maxCostUsd ?? null, signedBy: approval.signedBy ?? '',
  });
  return createHmac('sha256', secret).update(canonical).digest('hex');
}

function signatureMatches(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') return false;
  if (!HEX64_RE.test(actual) || !HEX64_RE.test(expected)) return false;
  const a = Buffer.from(actual, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function verifyApprovalFile(approvalsDir, approval, expectedFilmId, fsImpl = fs) {
  const aid = typeof approval.approvalId === 'string' ? approval.approvalId.trim() : '';
  if (!SAFE_APPROVAL_ID_RE.test(aid)) return { ok: false, reason: '缺少合法 approvalId，无法核验服务端审批文件归属' };
  const resolvedDir = path.resolve(approvalsDir);
  const dirStat = await fsImpl.lstat(resolvedDir).catch(() => null);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, reason: '服务端审批目录无效或为符号链接' };
  }
  const filePath = path.join(resolvedDir, `spend-${aid}.json`);
  const stat = await fsImpl.lstat(filePath).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return { ok: false, reason: `未找到合法服务端审批文件 spend-${aid}.json` };
  let raw;
  let fh = null;
  try {
    const flags = fsConstants.O_RDONLY
      | (fsConstants.O_NONBLOCK || 0)
      | (fsConstants.O_NOFOLLOW || 0);
    fh = await fsImpl.open(filePath, flags);
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) return { ok: false, reason: `未找到合法服务端审批文件 spend-${aid}.json` };
    if (fdStat.size > MAX_APPROVAL_FILE_BYTES) {
      return { ok: false, reason: `服务端审批文件 spend-${aid}.json 超过大小上限` };
    }
    raw = await readBoundedUtf8(fh, MAX_APPROVAL_FILE_BYTES);
    if (raw === null) {
      return { ok: false, reason: `服务端审批文件 spend-${aid}.json 超过大小上限` };
    }
  } catch {
    return { ok: false, reason: `无法安全读取服务端审批文件 spend-${aid}.json` };
  } finally {
    if (fh !== null) {
      await fh.close().catch(() => {});
    }
  }
  let disk;
  try { disk = JSON.parse(raw); } catch { return { ok: false, reason: '服务端审批文件 JSON 解析失败' }; }
  if (
    !plainRecord(disk)
    || disk.approvalId !== aid
    || disk.kind !== 'spend'
    || disk.signedBy !== HUMAN_SIGNER
    || disk.decision !== 'approve'
    || disk.status !== 'approved'
  ) {
    return { ok: false, reason: '服务端审批文件状态无效或非人类花费批准' };
  }
  if (expectedFilmId && disk.filmId !== expectedFilmId) return { ok: false, reason: `服务端审批文件归属影片不匹配（期望 ${expectedFilmId}）` };
  if (disk.reviewer !== approval.reviewer || disk.quote !== approval.quote || !Number.isFinite(disk.maxCostUsd) || disk.maxCostUsd !== approval.maxCostUsd) {
    return { ok: false, reason: '审批内容与服务端落盘记录不一致' };
  }
  return { ok: true };
}

async function validateHumanSpendApproval(approval, estCostUsd, { expectedFilmId = null, approvalSecret = null, approvalsDir = null, verifyApproval = null, approvalFs = fs } = {}) {
  if (!plainRecord(approval)) return { ok: false, reason: '缺少 approvals/spend-*.json 审批对象' };
  if (approval.signedBy !== HUMAN_SIGNER || (approval.actor !== undefined && approval.actor !== HUMAN_SIGNER)) {
    return { ok: false, reason: '禁止由自动化代理自签花费审批，必须由人类导演签署' };
  }
  if (approval.kind !== 'spend') return { ok: false, reason: '花费审批必须显式声明 kind="spend"' };
  if (approval.decision !== 'approve') return { ok: false, reason: '花费审批必须显式声明 decision="approve"' };
  if (approval.status !== undefined && approval.status !== 'approved') return { ok: false, reason: '花费审批状态必须为 approved' };
  if (typeof approval.quote !== 'string' || !approval.quote.trim() || typeof approval.reviewer !== 'string' || !approval.reviewer.trim()) {
    return { ok: false, reason: '花费审批必须包含人类原话 quote 与审阅人 reviewer' };
  }
  if (!Number.isFinite(approval.maxCostUsd) || approval.maxCostUsd < 0) return { ok: false, reason: '花费审批必须提供有限非负的 maxCostUsd 上限' };
  if (approval.maxCostUsd < estCostUsd) return { ok: false, reason: `预计花费 $${estCostUsd} 超出已批准上限 $${approval.maxCostUsd}` };
  if (expectedFilmId && approval.filmId !== expectedFilmId) return { ok: false, reason: `审批归属影片不匹配（期望 ${expectedFilmId}）` };
  if (typeof approvalSecret === 'string' && approvalSecret && !signatureMatches(approval.signature, signSpendApproval(approval, approvalSecret))) {
    return { ok: false, reason: '服务端审批签名校验失败' };
  }
  if (typeof approvalsDir === 'string' && approvalsDir.trim()) {
    const fileRes = await verifyApprovalFile(approvalsDir, approval, expectedFilmId, approvalFs);
    if (!fileRes.ok) return fileRes;
  }
  if (typeof verifyApproval === 'function') {
    let verified;
    try { verified = await verifyApproval(approval, { estCostUsd, filmId: expectedFilmId }); } catch { verified = false; }
    if (verified !== true && !(plainRecord(verified) && verified.ok === true)) {
      return { ok: false, reason: (plainRecord(verified) && typeof verified.reason === 'string' && verified.reason) || '服务端审批校验未通过' };
    }
  }
  return { ok: true };
}

function spendRefusal(providerId, estCostUsd, reason) {
  const err = attachEnvelope(new CoreError({
    code: 'AUTH_SPEND_APPROVAL_REQUIRED',
    path: '/infer/spendApproval',
    expected: '人类原话签署的 approvals/spend-*.json',
    received: { provider: providerId, estCostUsd },
    message: `推理提供方 "${providerId}" 需要付费（$${estCostUsd}）：${reason}`,
  }));
  err.refusalKeep = trimRefusalKeep({
    guard: 'infer-spend-gate',
    capabilityId: 'unapproved-paid-cloud-aigc',
    offendingPath: 'infer/spendApproval',
    readings: { provider: providerId, estCostUsd, reason },
    alternatives: ['优先使用 $0 本地回环或程序化提供方', '由人类通过 POST /v1/films/:id/approvals/:aid 签署花费审批'],
  });
  return err;
}

function normalizeProvider(p) {
  if (!plainRecord(p) || typeof p.id !== 'string' || !p.id.trim() || typeof p.invoke !== 'function') {
    throw attachEnvelope(new CoreError({ code: 'INVALID_ARGUMENT', path: '/providers', expected: '{ id, kinds, tier, costUsd, invoke }', received: p }));
  }
  const tier = p.tier ?? (p.costUsd > 0 ? 'cloud' : 'local');
  const costUsd = Number.isFinite(p.costUsd) ? p.costUsd : (tier === 'cloud' ? 0.05 : 0);
  if (tier === 'local' && p.endpoint && !isLoopbackEndpoint(p.endpoint)) {
    throw attachEnvelope(new CoreError({
      code: 'INVALID_VALUE',
      path: `/providers/${p.id}/endpoint`,
      received: p.endpoint,
      expected: '本地提供方仅允许回环地址（127.0.0.1 / localhost / ::1）',
    }));
  }
  return Object.freeze({
    id: p.id.trim(),
    kinds: Object.freeze(Array.isArray(p.kinds) && p.kinds.length ? [...p.kinds] : [...INFER_KINDS]),
    tier,
    model: typeof p.model === 'string' && p.model.trim() ? p.model.trim() : p.id.trim(),
    costUsd,
    endpoint: p.endpoint ?? null,
    available: typeof p.available === 'function' ? p.available : () => p.available !== false,
    invoke: p.invoke,
  });
}

function normalizeOptionalFilmId(value, fieldPath) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw attachEnvelope(new CoreError({
      code: 'INVALID_ARGUMENT',
      path: fieldPath,
      received: value,
      expected: '非空字符串 filmId',
    }));
  }
  return value.trim() || null;
}

export function createInferGateway({ cacheDir = null, cas = null, providers = [], approvalSecret = null, approvalsDir = null, verifyApproval = null, approvalFs = fs } = {}) {
  const store = cas ?? createInferCas({ cacheDir });
  const registered = providers.map(normalizeProvider);

  function registerProvider(provider) {
    registered.push(normalizeProvider(provider));
  }

  function listProviders(kind = null) {
    return registered
      .filter((p) => !kind || p.kinds.includes(kind))
      .map(({ id, kinds, tier, model, costUsd, endpoint }) => ({ id, kinds, tier, model, costUsd, endpoint }));
  }

  async function selectProvider(kind, preferredId = null, allowCloud = false) {
    const candidates = [];
    for (const p of registered) {
      if (!p.kinds.includes(kind)) continue;
      if (preferredId && p.id !== preferredId) continue;
      const isAvailable = await Promise.resolve(p.available());
      if (!isAvailable) continue;
      if (p.tier === 'cloud' && !allowCloud && !preferredId) continue;
      candidates.push(p);
    }
    // 严格 $0 本地优先排序：先 local/costUsd=0，再按成本升序
    candidates.sort((a, b) => {
      const aLocal = a.tier === 'local' && a.costUsd === 0 ? 0 : 1;
      const bLocal = b.tier === 'local' && b.costUsd === 0 ? 0 : 1;
      if (aLocal !== bLocal) return aLocal - bLocal;
      return a.costUsd - b.costUsd;
    });
    return candidates[0] ?? null;
  }

  async function infer(request, opts = {}) {
    if (!plainRecord(request) || !INFER_KINDS.includes(request.kind)) {
      throw attachEnvelope(new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/infer/kind',
        received: request?.kind,
        expected: INFER_KINDS.join(' | '),
      }));
    }
    const signal = opts.signal ?? null;
    if (signal?.aborted) throw abortedError('推理请求在执行前已取消', '/infer/signal');

    const optFilmId = normalizeOptionalFilmId(opts.filmId, '/infer/opts/filmId');
    const reqFilmId = normalizeOptionalFilmId(request.filmId, '/infer/request/filmId');
    if (optFilmId && reqFilmId && optFilmId !== reqFilmId) {
      throw attachEnvelope(new CoreError({
        code: 'INVALID_ARGUMENT',
        path: '/infer/filmId',
        received: { optsFilmId: optFilmId, requestFilmId: reqFilmId },
        expected: 'opts.filmId 与 request.filmId 必须一致',
        message: `推理请求 filmId 不一致：opts.filmId="${optFilmId}" 与 request.filmId="${reqFilmId}"`,
      }));
    }
    const resolvedFilmId = optFilmId ?? reqFilmId;

    const allowCloud = Boolean(request.allowCloud || opts.spendApproval || request.provider);
    const provider = await selectProvider(request.kind, request.provider ?? null, allowCloud);
    if (!provider) {
      throw attachEnvelope(new CoreError({
        code: 'ENV_BACKEND_UNAVAILABLE',
        path: '/infer/provider',
        received: request.provider ?? request.kind,
        expected: `可用的 ${request.kind} 推理提供方`,
      }));
    }

    const estCostUsd = Number.isFinite(request.estCostUsd) ? request.estCostUsd : provider.costUsd;
    if (provider.tier === 'cloud' || estCostUsd > 0) {
      const check = await validateHumanSpendApproval(opts.spendApproval ?? request.spendApproval, estCostUsd, {
        expectedFilmId: resolvedFilmId,
        approvalSecret,
        approvalsDir,
        verifyApproval,
        approvalFs,
      });
      if (!check.ok) throw spendRefusal(provider.id, estCostUsd, check.reason);
    }

    const invokeRequest = resolvedFilmId !== null ? { ...request, filmId: resolvedFilmId } : request;
    const cacheKey = {
      filmId: resolvedFilmId,
      filmScoped: resolvedFilmId !== null,
      kind: request.kind,
      provider: provider.id,
      model: provider.model,
      prompt: request.prompt ?? '',
      params: plainRecord(request.params) ? request.params : {},
      inputsDigest: request.inputsDigest ?? null,
    };

    try {
      const entry = await store.getOrCompute(
        cacheKey,
        async ({ signal: innerSignal }) => {
          if (innerSignal?.aborted) throw abortedError('推理请求已取消', '/infer/signal');
          return provider.invoke(invokeRequest, { signal: innerSignal });
        },
        { kind: request.kind, provider: provider.id, signal },
      );

      // D11: 统一附加 AIGC 溯源归因元数据
      return {
        ok: true,
        kind: request.kind,
        provider: provider.id,
        model: provider.model,
        cached: entry.cached,
        contentHash: entry.payloadSha256,
        cacheKey: entry.digest,
        output: entry.payload,
        attribution: {
          aiGenerated: true,
          kind: request.kind,
          provider: provider.id,
          model: provider.model,
          tier: provider.tier,
          costUsd: entry.cached ? 0 : estCostUsd,
          cached: entry.cached,
          contentHash: entry.payloadSha256,
          timestamp: new Date().toISOString(),
        },
      };
    } catch (error) {
      if (isAbortError(error, signal)) throw abortedError(error?.message || '推理请求已取消', '/infer/signal');
      throw error;
    }
  }

  return Object.freeze({ infer, registerProvider, listProviders, cas: store });
}
