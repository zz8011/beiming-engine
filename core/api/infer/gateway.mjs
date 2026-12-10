// 北冥引擎 · 统一 AI 推理网关（paint / audio / review 单口收口）。
// 强制 $0 本地回环优先路由、CAS 内容锁、D08 人类花费审批闸与 D11 AIGC 溯源元数据。
// SPDX-License-Identifier: MIT
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { abortedError, attachEnvelope, isAbortError, trimRefusalKeep } from '../errors-helper.mjs';
import { createInferCas } from './cas.mjs';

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

// PR70-P2-1：D08 花费审批闸白名单式——签署身份必须恰为 'human'（与 POST /v1/films/:id/approvals/:aid 落盘的 signedBy 同源），
// actor 若自报则同样只能是 'human'。黑名单式（仅拒 'agent'）会让 bot / ci 等自报身份绕过人类导演签署。
const HUMAN_SIGNER = 'human';

function validateHumanSpendApproval(approval, estCostUsd) {
  if (!plainRecord(approval)) return { ok: false, reason: '缺少 approvals/spend-*.json 审批对象' };
  if (approval.signedBy !== HUMAN_SIGNER || (approval.actor !== undefined && approval.actor !== HUMAN_SIGNER)) {
    return { ok: false, reason: '禁止由自动化代理自签花费审批，必须由人类导演签署' };
  }
  if (typeof approval.quote !== 'string' || !approval.quote.trim() || typeof approval.reviewer !== 'string' || !approval.reviewer.trim()) {
    return { ok: false, reason: '花费审批必须包含人类原话 quote 与审阅人 reviewer' };
  }
  if (Number.isFinite(approval.maxCostUsd) && approval.maxCostUsd < estCostUsd) {
    return { ok: false, reason: `预计花费 $${estCostUsd} 超出已批准上限 $${approval.maxCostUsd}` };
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

export function createInferGateway({ cacheDir = null, cas = null, providers = [] } = {}) {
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
      const check = validateHumanSpendApproval(opts.spendApproval ?? request.spendApproval, estCostUsd);
      if (!check.ok) throw spendRefusal(provider.id, estCostUsd, check.reason);
    }

    const cacheKey = {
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
          return provider.invoke(request, { signal: innerSignal });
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
