// 北冥引擎 · 5 阶有序 PatchGuard 预写入守卫管线与压缩豁免拒答协议（data.refusalKeep <= 160 tok）。
// 任一守卫拒答即原子拦截，调用方 rev 严格保持 0 增长。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/mcp/src/tools/patch-guards.ts
// 做法参考 pascalorg/editor@470a4857:packages/mcp/src/tools/honest-patch-guard.ts
// 做法参考 pascalorg/editor@470a4857:packages/core/src/agent-tools/refusal.ts
import { CoreError, plainRecord, pointer, suggestField } from '../kernel/errors.mjs';
import { parseRationalFps } from '../kernel/time.mjs';
import { discoverReferences, validateParentCycles } from '../kernel/ref-manifest.mjs';
import { COMPILER_DERIVED_FIELDS } from '../kernel/patch-apply.mjs';
import {
  REFUSAL_KEEP_MAX_TOKENS,
  attachEnvelope,
  fitEnvelope,
  formatToolErrorEnvelope,
  newRunId,
  trimRefusalKeep,
} from './errors-helper.mjs';
import { canonicalBackendId } from './capabilities.mjs';

const COMPILER_DERIVED_SET = new Set(COMPILER_DERIVED_FIELDS);
const ASSET_REF_RE = /^asset:[a-z0-9][a-z0-9._-]*(?:@[1-9]\d*)?$/i;
// livesIn 执行域标签 -> canonical backend IDs，与 core/api/index/compiler.mjs 的 LIVES_IN_BACKEND_MAP 同源。
const LIVES_IN_BACKEND_MAP = new Map([
  ['data', ['beiming-webgpu', 'beiming-page', 'beiming-raea', 'beiming-pt', 'beiming-vork', 'beiming-core-pt', 'ext.blender']],
  ['comp', ['beiming-webgpu', 'beiming-page', 'beiming-raea', 'ext.blender']],
  ['bake', ['ext.blender', 'beiming-webgpu']],
  ['source:three', ['beiming-webgpu', 'beiming-page']],
  ['source:blender', ['ext.blender']],
]);

function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

function refuse(code, guard, offendingPath, message, { capabilityId = null, expected = '满足契约与能力边界的合法补丁', received, readings = {}, alternatives = [], didYouMean = null, fix = [] } = {}) {
  const err = attachEnvelope(new CoreError({
    code,
    path: offendingPath.startsWith('/') || !offendingPath ? offendingPath : `/${offendingPath}`,
    message,
    expected,
    received,
    didYouMean,
    fix,
  }));
  // refusalKeep 复用 CoreError 的深度凭据脱敏（与 errors[] / received 同一策略）后再裁剪，杜绝 token= / Bearer 明文外泄。
  const keep = {
    guard,
    ...(capabilityId ? { capabilityId } : {}),
    offendingPath: offendingPath.replace(/^\/+/, ''),
    readings,
    alternatives,
    ...(didYouMean ? { didYouMean } : {}),
  };
  err.refusalKeep = trimRefusalKeep(new CoreError({ code, received: keep }).received, REFUSAL_KEEP_MAX_TOKENS);
  return err;
}

function resolveCardDef(cardsCtx, ref) {
  if (!cardsCtx || typeof ref !== 'string') return null;
  if (typeof cardsCtx.get === 'function') return cardsCtx.get(ref) ?? cardsCtx.get(ref.replace(/@\d+$/, '')) ?? null;
  return plainRecord(cardsCtx) ? (cardsCtx[ref] ?? cardsCtx[ref.replace(/@\d+$/, '')] ?? null) : null;
}

const shotBackendId = (shot) => {
  // 已编译镜头带不可变派生字段 canonicalBackend：补丁改写的 shot.backend 才是权威意图，须优先读取，否则会忽略改写导致能力边界绕过与合法切回死锁。
  const raw = plainRecord(shot) ? (shot.backend ?? shot.source ?? shot.canonicalBackend) : null;
  // 先归一化 SPI 短名别名（blender -> ext.blender、webgpu -> beiming-webgpu），与 buildCapabilities 的 canonical 索引对齐。
  return typeof raw === 'string' ? canonicalBackendId(raw) : null;
};

function cardDeclaredBackends(cardDef) {
  const out = [];
  if (!plainRecord(cardDef)) return out;
  for (const list of [cardDef.backends, cardDef.supportedBackends, cardDef.renderModes]) {
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string' && item.trim()) out.push(item.trim());
  }
  if (Array.isArray(cardDef.livesIn)) {
    for (const token of cardDef.livesIn) {
      if (typeof token !== 'string' || !token.trim()) continue;
      const idx = token.indexOf(':');
      const scope = idx > 0 ? token.slice(0, idx) : '';
      const val = idx > 0 ? token.slice(idx + 1) : token;
      // 执行域标签（data / comp / bake / source:*）翻译为 canonical backend IDs，不当作字面后端名比较。
      const domain = LIVES_IN_BACKEND_MAP.get(token.trim());
      if (domain) out.push(...domain);
      else if (!scope || scope === 'backend' || scope === 'renderMode') out.push(val.trim());
    }
  }
  return out;
}

function hasValidHumanSpendApproval(approval) {
  if (!plainRecord(approval) || approval.signedBy === 'agent' || approval.actor === 'agent') return false;
  if (approval.decision === 'reject' || approval.status === 'rejected') return false;
  return typeof approval.quote === 'string' && approval.quote.trim().length > 0 && typeof approval.reviewer === 'string' && approval.reviewer.trim().length > 0;
}

// 只读主标识 / 考题基线谓词 / 编译派生字段：补丁目标 path 与 move 源 from 同权检查。
function refuseProtectedWrite(raw, received, server) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/^\/+/, '');
  const seg0 = clean.split('/')[0];
  if (seg0 === 'id' || seg0 === 'exam') {
    return refuse('INVALID_ARGUMENT', 'immutable-and-exam', clean, `只读契约字段 "${seg0}" 不可被补丁改写`, { received, readings: { immutableKey: seg0 }, alternatives: ['移除对只读键的修改操作'] });
  }
  if (!server && (clean === 'predicates' || clean === 'predicates/base' || clean.startsWith('predicates/base/'))) {
    return refuse('AUTH_SCOPE_DENIED', 'immutable-and-exam', clean, 'predicates.base 为考题基线谓词，仅服务端特权上下文可修改', { readings: { protectedPath: clean }, alternatives: ['保留 predicates.base 不变'] });
  }
  const lastSeg = clean.split('/').at(-1);
  if (COMPILER_DERIVED_SET.has(lastSeg)) {
    return refuse('INVALID_ARGUMENT', 'immutable-and-exam', clean, `编译派生字段 "${lastSeg}" 禁止通过外部补丁改写`, { readings: { derivedField: lastSeg }, alternatives: ['移除对派生字段的写入'] });
  }
  return null;
}

// Order 10: 考题、基线谓词、只读主标识、锁定规格与编译派生字段保护
function guardImmutableAndExam(prevDoc, candidateDoc, ops, ctx) {
  for (const op of Array.isArray(ops) ? ops : []) {
    if (!plainRecord(op) || typeof op.path !== 'string') continue;
    // move 会移走 op.from 的值：源路径必须与目标 op.path 同权检查，阻断把 predicates.base 搬到无保护位置的绕过。
    const hit = refuseProtectedWrite(op.path, op.value, ctx.server) ?? (op.op === 'move' ? refuseProtectedWrite(op.from, undefined, ctx.server) : null);
    if (hit) return hit;
  }
  // 非 server 调用方：候选文档的考题基线谓词必须与原文档逐位一致（ops 缺省或不透明时同样兜底）。
  if (!ctx.server && plainRecord(prevDoc) && plainRecord(candidateDoc) && !deepEqual(prevDoc.predicates?.base, candidateDoc.predicates?.base)) {
    return refuse('AUTH_SCOPE_DENIED', 'immutable-and-exam', 'predicates/base', 'predicates.base 为考题基线谓词，非服务端补丁必须与原文档基线保持一致', { readings: { protectedPath: 'predicates/base' }, alternatives: ['保留 predicates.base 不变'] });
  }
  if (plainRecord(prevDoc) && plainRecord(candidateDoc)) {
    if (prevDoc.id !== undefined && candidateDoc.id !== prevDoc.id) {
      return refuse('INVALID_ARGUMENT', 'immutable-and-exam', 'id', '作品主标识 id 不可修改', { received: candidateDoc.id, readings: { expectedId: prevDoc.id }, alternatives: ['保持 id 与既有工作区一致'] });
    }
    if (prevDoc.exam !== undefined && !deepEqual(prevDoc.exam, candidateDoc.exam)) {
      return refuse('INVALID_ARGUMENT', 'immutable-and-exam', 'exam', '考题配置 exam 为只读字段', { readings: { examLocked: true }, alternatives: ['恢复 exam 原值'] });
    }
    if ((ctx.lockHero || prevDoc.exam?.lockHero) && prevDoc.hero !== undefined && !deepEqual(prevDoc.hero, candidateDoc.hero)) {
      return refuse('INVALID_ARGUMENT', 'immutable-and-exam', 'hero', '受考题锁定的 hero 定义不可替换', { readings: { lockHero: true }, alternatives: ['保持 hero 引用不变'] });
    }
    if ((ctx.lockOutput || prevDoc.exam?.lockOutput) && prevDoc.output !== undefined && !deepEqual(prevDoc.output, candidateDoc.output)) {
      return refuse('INVALID_ARGUMENT', 'immutable-and-exam', 'output', '受考题锁定的 output 输出规格不可修改', { readings: { lockedOutput: prevDoc.output }, alternatives: ['恢复 output 为锁定规格'] });
    }
  }
  return null;
}

// Order 20: 诚实卡参数守卫（未知参数 didYouMean、越界绝不静默钳制、拦截 INVALID_SHADOWED_PARAM 422/4）
function guardHonestCardParams(_prevDoc, candidateDoc, _ops, ctx) {
  const shots = Array.isArray(candidateDoc?.shots) ? candidateDoc.shots : [];
  for (let si = 0; si < shots.length; si++) {
    const shot = shots[si];
    if (!plainRecord(shot)) continue;
    const shotKey = typeof shot.id === 'string' && shot.id ? shot.id : String(si);
    const cards = Array.isArray(shot.cards) ? shot.cards : [];
    const writtenTargets = new Map();

    for (let ci = 0; ci < cards.length; ci++) {
      const card = cards[ci];
      if (!plainRecord(card)) continue;
      const cardKey = typeof card.as === 'string' && card.as ? card.as : String(ci);
      const cardRef = card.use ?? card.ref;
      const def = resolveCardDef(ctx.cards, cardRef);
      const params = plainRecord(card.params) ? card.params : {};
      const paramSpecs = plainRecord(def?.params) ? def.params : null;

      if (paramSpecs) {
        const allowed = Object.keys(paramSpecs);
        for (const [k, v] of Object.entries(params)) {
          const at = `shots/${shotKey}/cards/${cardKey}/params/${k}`;
          if (!Object.hasOwn(paramSpecs, k)) {
            const didYouMean = suggestField(k, allowed);
            const fix = didYouMean ? [{ op: 'move', from: `/${at}`, path: `/shots/${shotKey}/cards/${cardKey}/params/${didYouMean}` }] : [{ op: 'remove', path: `/${at}` }];
            return refuse('UNKNOWN_FIELD', 'honest-card-params', at, `卡 ${cardRef} 不存在参数 "${k}"${didYouMean ? `，是否指 "${didYouMean}"` : ''}`, {
              received: v, expected: `允许参数：${allowed.join(', ')}`, readings: { cardRef, unknownParam: k }, alternatives: [didYouMean ? `将参数改名为 ${didYouMean}` : `移除未知参数 ${k}`], didYouMean, fix,
            });
          }
          const spec = paramSpecs[k];
          if (!plainRecord(spec)) continue;
          // 与 beiming/cards/runtime.mjs:75 同源的类型校验：number/integer/boolean/文本类，以及无 type 但声明了数值范围时同样要求有限数值。
          const typeOk = spec.type === 'number' ? Number.isFinite(v)
            : spec.type === 'integer' ? Number.isInteger(v)
              : spec.type === 'boolean' ? typeof v === 'boolean'
                : (spec.type === 'string' || spec.type === 'text' || spec.type === 'color' || spec.type === 'asset') ? typeof v === 'string'
                  : !spec.type && (spec.min !== undefined || spec.max !== undefined || spec.range !== undefined) ? Number.isFinite(v)
                    : true;
          if (!typeOk) {
            return refuse('INVALID_VALUE', 'honest-card-params', at, `参数 ${k}=${JSON.stringify(v)} 不符合类型约束 ${spec.type ?? 'number'}`, {
              received: v, expected: `类型 ${spec.type ?? 'number'} 的合法取值`, readings: { param: k, received: v, type: spec.type ?? null }, alternatives: [`按 ${spec.type ?? '数值'} 类型修正参数值`],
            });
          }
          // 兼容 min/max，并读取仓库 card.json 的 range: [min, max] 数组声明。
          const bounds = Array.isArray(spec.range) && spec.range.length === 2 ? spec.range : [spec.min, spec.max];
          const [min, max] = bounds.map((n) => (Number.isFinite(n) ? n : null));
          if (typeof v === 'number' && (!Number.isFinite(v) || (min !== null && v < min) || (max !== null && v > max))) {
            const suggested = Number.isFinite(v) ? Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)) : (spec.default ?? min ?? max ?? 0);
            return refuse('INVALID_VALUE', 'honest-card-params', at, `参数 ${k}=${v} 越出区间 [${min ?? '-∞'}, ${max ?? '+∞'}]，拒绝静默钳制`, {
              received: v, expected: `[${min ?? '-∞'}, ${max ?? '+∞'}]`, readings: { param: k, received: v, min, max }, alternatives: [`显式调整为合法值 ${suggested}`], fix: [{ op: 'replace', path: `/${at}`, value: suggested }],
            });
          }
          if (Array.isArray(spec.enum) && !spec.enum.includes(v)) {
            return refuse('INVALID_VALUE', 'honest-card-params', at, `参数 ${k} 取值 ${JSON.stringify(v)} 不在枚举集合中`, {
              received: v, expected: spec.enum.join(' | '), readings: { param: k, allowed: spec.enum }, alternatives: [`改用枚举值 ${spec.enum[0]}`], fix: [{ op: 'replace', path: `/${at}`, value: spec.enum[0] }],
            });
          }
        }
      }

      const targets = [...(Array.isArray(def?.writes) ? def.writes : (Array.isArray(card.writes) ? card.writes : [])), ...(Array.isArray(def?.shadows) ? def.shadows : [])];
      for (const target of targets) {
        if (typeof target !== 'string' || !target) continue;
        const prior = writtenTargets.get(target);
        if (prior && prior.cardKey !== cardKey) {
          const at = `shots/${shotKey}/cards/${cardKey}`;
          return refuse('INVALID_SHADOWED_PARAM', 'honest-card-params', at, `镜头 ${shotKey} 中卡 "${cardKey}" 写入目标 "${target}" 遮蔽了前序卡 "${prior.cardKey}"`, {
            received: target, readings: { target, shadowedCard: prior.cardKey, overridingCard: cardKey }, alternatives: [`移除重复写入 "${target}" 的卡`], fix: [{ op: 'remove', path: `/${at}` }],
          });
        }
        writtenTargets.set(target, { cardKey, cardRef });
      }
      // 遮蔽以 shot 契约 S9 为准：卡调用处的 runtime 键与该卡声明参数同名才是真遮蔽；镜头顶层 params 与卡参数是独立命名空间。
      if (paramSpecs && plainRecord(card.runtime)) {
        for (const key of Object.keys(card.runtime)) {
          if (Object.hasOwn(paramSpecs, key)) {
            const at = `shots/${shotKey}/cards/${cardKey}/runtime/${key}`;
            return refuse('INVALID_SHADOWED_PARAM', 'honest-card-params', at, `卡 ${cardRef} 的 runtime 键 "${key}" 与该卡声明的参数同名`, {
              received: card.runtime[key], readings: { param: key, shadowedBy: at }, alternatives: [`删除 runtime 中的同名键 ${key}`], fix: [{ op: 'remove', path: `/${at}` }],
            });
          }
        }
      }
    }
  }
  return null;
}

// Order 30: 能力边界守卫（capabilities/1.0、livesIn、notWhen 与 D08/D11 人类花费审批）
function guardCapabilityBoundary(_prevDoc, candidateDoc, _ops, ctx) {
  const caps = plainRecord(ctx.capabilities) ? ctx.capabilities : null;
  const backendMap = new Map();
  // 优先读取权威 caps.backends 行（含真实 available 与 renderMode），仅在缺失时用 caps.canDo 补齐，防止覆盖。
  for (const row of Array.isArray(caps?.backends) ? caps.backends : []) {
    if (plainRecord(row) && typeof row.id === 'string') backendMap.set(row.id, row);
  }
  for (const item of Array.isArray(caps?.canDo) ? caps.canDo : []) {
    if (!plainRecord(item) || !Array.isArray(item.backends)) continue;
    for (const b of item.backends) {
      if (!backendMap.has(b)) backendMap.set(b, item);
      else {
        const cur = backendMap.get(b);
        if (cur.renderMode === undefined && item.renderMode !== undefined) backendMap.set(b, { ...cur, renderMode: item.renderMode });
      }
    }
  }
  const availableBackends = Array.from(backendMap.entries()).filter(([, e]) => e.available !== false).map(([id]) => id);
  const cannotDo = Array.isArray(caps?.cannotDo) ? caps.cannotDo : [];
  const rejected = Array.isArray(caps?.rejectedDirections) ? caps.rejectedDirections : [];

  for (const req of [...(Array.isArray(candidateDoc?.requestedBoundaries) ? candidateDoc.requestedBoundaries : []), ...(Array.isArray(candidateDoc?.features) ? candidateDoc.features : [])]) {
    const blocked = cannotDo.find((c) => c.boundary === req || c.id === req);
    if (blocked) {
      const raw = blocked.refusalCode ?? blocked.code;
      const code = (raw === 'auth.spend-approval-required' || raw === 'AUTH_SPEND_APPROVAL_REQUIRED') ? 'AUTH_SPEND_APPROVAL_REQUIRED' : 'CAPABILITY_UNSUPPORTED';
      return refuse(code, 'capability-boundary', 'features', blocked.summary ?? blocked.reason ?? `触及禁止能力边界：${req}`, { capabilityId: blocked.boundary ?? blocked.id, received: req, readings: { boundary: req }, alternatives: ['改用 capabilities/1.0 中 canDo 列表的本地确定性能力'] });
    }
    const rej = rejected.find((r) => r.id === req || r.topic === req || r.issue === req);
    if (rej) {
      return refuse('CAPABILITY_UNSUPPORTED', 'capability-boundary', 'features', `触及已否决方向（${rej.id ?? rej.issue ?? req}）：${rej.reason ?? '不允许复辟'}`, { capabilityId: rej.id ?? rej.issue ?? req, received: req, readings: { rejected: rej.id ?? rej.topic ?? req }, alternatives: ['选择已验证的本地默认管线'] });
    }
  }

  const shots = Array.isArray(candidateDoc?.shots) ? candidateDoc.shots : [];
  const needsSpend = Boolean(
    candidateDoc?.paidCloud === true || candidateDoc?.paint?.mode === 'cloud' || candidateDoc?.review?.mode === 'cloud'
    || shots.some((s) => plainRecord(s) && (s.paidCloud === true || (Array.isArray(s.cards) && s.cards.some((c) => resolveCardDef(ctx.cards, c?.use ?? c?.ref)?.costBand === 'paid-approval')))),
  );
  if (needsSpend && !hasValidHumanSpendApproval(ctx.spendApproval)) {
    return refuse('AUTH_SPEND_APPROVAL_REQUIRED', 'capability-boundary', candidateDoc?.paint?.mode === 'cloud' ? 'paint/mode' : 'shots', '触发付费云绘制/审片但缺少人类导演签署的 approvals/spend-*.json，禁止自动放行', {
      capabilityId: 'unapproved-paid-cloud-aigc', readings: { spendApprovalPresent: false }, alternatives: ['改用 $0 本地 procedural / loopback 路径', '由人类通过 POST /v1/films/:id/approvals/:aid 签署花费审批'],
    });
  }

  for (let si = 0; si < shots.length; si++) {
    const shot = shots[si];
    if (!plainRecord(shot)) continue;
    const shotKey = typeof shot.id === 'string' && shot.id ? shot.id : String(si);
    const backend = shotBackendId(shot);
    const capEntry = backend ? backendMap.get(backend) : null;
    if (backend && capEntry && capEntry.available === false) {
      return refuse('ENV_BACKEND_UNAVAILABLE', 'capability-boundary', `shots/${shotKey}/backend`, `后端 "${backend}" 当前不可用：${capEntry.reason ?? capEntry.missingReason ?? '未挂载或环境缺失'}`, {
        capabilityId: capEntry.id, received: backend, readings: { backend }, alternatives: availableBackends.length ? availableBackends.map((b) => `改用在线后端 ${b}`) : ['运行 beiming doctor 检查环境'],
      });
    }
    const renderMode = capEntry?.renderMode ?? null;
    const cards = Array.isArray(shot.cards) ? shot.cards : [];
    const cardRefs = new Set(cards.map((c) => c?.use ?? c?.ref).filter(Boolean));
    for (let ci = 0; ci < cards.length; ci++) {
      const card = cards[ci];
      if (!plainRecord(card)) continue;
      const cardKey = typeof card.as === 'string' && card.as ? card.as : String(ci);
      const cardRef = card.use ?? card.ref;
      const def = resolveCardDef(ctx.cards, cardRef);
      if (!def) continue;
      const allowedTargets = cardDeclaredBackends(def);
      if (backend && allowedTargets.length && !allowedTargets.includes(backend) && !(renderMode && allowedTargets.includes(renderMode))) {
        const at = `shots/${shotKey}/cards/${cardKey}`;
        return refuse('CAPABILITY_UNSUPPORTED', 'capability-boundary', at, `卡 ${cardRef} 仅支持 [${allowedTargets.join(', ')}]，不可装入后端 "${backend}" 的镜头 ${shotKey}`, {
          capabilityId: capEntry?.id ?? backend, received: cardRef, readings: { shotBackend: backend, renderMode, cardSupported: allowedTargets }, alternatives: [`移除 ${at}`, `或切换为 ${allowedTargets[0]}`], fix: [{ op: 'remove', path: `/${at}` }],
        });
      }
      const notWhenList = Array.isArray(def.notWhen) ? def.notWhen : (Array.isArray(def.conditions?.notWhen) ? def.conditions.notWhen : []);
      for (const rule of notWhenList) {
        if (typeof rule !== 'string') continue;
        if ((backend && (rule === backend || rule === `backend:${backend}` || (renderMode && rule === `renderMode:${renderMode}`))) || (rule.startsWith('with:') && cardRefs.has(rule.slice(5)))) {
          const at = `shots/${shotKey}/cards/${cardKey}`;
          return refuse('CAPABILITY_UNSUPPORTED', 'capability-boundary', at, `卡 ${cardRef} 命中禁忌条件 notWhen="${rule}"`, {
            capabilityId: cardRef, received: rule, readings: { cardRef, notWhen: rule, shotBackend: backend }, alternatives: [`移除冲突卡 ${at}`], fix: [{ op: 'remove', path: `/${at}` }],
          });
        }
      }
    }
  }
  return null;
}

// Order 40: 资产引用存在性与智造/容器就绪度检查（INVALID_UNKNOWN_ASSET_REF 422/4）
function guardAssetAndFabReady(_prevDoc, candidateDoc, _ops, ctx) {
  const refs = [];
  const collect = (node, path, depth = 0) => {
    if (depth > 16 || node == null) return;
    if (typeof node === 'string') { if (ASSET_REF_RE.test(node)) refs.push({ ref: node, path }); return; }
    if (Array.isArray(node)) { node.forEach((v, i) => collect(v, pointer(path, i), depth + 1)); return; }
    if (plainRecord(node)) for (const [k, v] of Object.entries(node)) if (!(path === '' && k === 'assets')) collect(v, pointer(path, k), depth + 1);
  };
  collect(candidateDoc, '');
  // 联动 REF_MANIFEST 声明的资产引用字段（如 shots[*].assetRef 的裸 ID "tex-hero"），与 asset:* 引用同等校验。
  for (const link of discoverReferences(candidateDoc)) {
    if (link.targetNamespace === 'asset' && !refs.some((r) => r.path === link.path)) refs.push({ ref: link.value.trim(), path: link.path });
  }
  if (!refs.length) return null;

  const known = new Set(Array.isArray(ctx.availableAssets) || ctx.availableAssets instanceof Set ? ctx.availableAssets : []);
  for (const a of Array.isArray(candidateDoc?.assets) ? candidateDoc.assets : []) {
    if (plainRecord(a) && typeof a.id === 'string') { known.add(a.id); if (!a.id.startsWith('asset:')) known.add(`asset:${a.id}`); }
  }
  const enforceUnknown = ctx.availableAssets !== undefined || ctx.requireKnownAssets === true;
  const knownList = Array.from(known);

  for (const { ref, path } of refs) {
    // 双向查表：统一剥离 asset: 前缀后，对 ref / 裸 ID / asset: 前缀键三向命中 availableAssets 与 assetMeta。
    const bare = ref.replace(/^asset:/, '');
    if (enforceUnknown && !known.has(ref) && !known.has(bare) && !known.has(`asset:${bare}`)) {
      const didYouMean = suggestField(ref, knownList);
      return refuse('INVALID_UNKNOWN_ASSET_REF', 'asset-and-fab-ready', path.replace(/^\/+/, ''), `引用了未就绪或不存在的资产 "${ref}"${didYouMean ? `，是否指 "${didYouMean}"` : ''}`, {
        received: ref, expected: '已登记或已完成智造的 asset:* 引用', readings: { assetRef: ref, knownCount: knownList.length }, alternatives: [didYouMean ? `改用已就绪资产 ${didYouMean}` : '先通过 run(action:"fabricate") 生成资产'], didYouMean, fix: didYouMean ? [{ op: 'replace', path, value: didYouMean }] : [],
      });
    }
    const meta = plainRecord(ctx.assetMeta) ? (ctx.assetMeta[ref] ?? ctx.assetMeta[bare] ?? ctx.assetMeta[`asset:${bare}`]) : null;
    if (plainRecord(meta)) {
      if (meta.digestMismatch === true) return refuse('VERIFY_ASSET_DIGEST_MISMATCH', 'asset-and-fab-ready', path.replace(/^\/+/, ''), `资产 "${ref}" 内容摘要与锁清单不一致`, { received: ref, readings: { assetRef: ref, digestMismatch: true }, alternatives: ['重新执行 fabricate 更新摘要'] });
      if (meta.manifoldOk === false || meta.uvOk === false || meta.ktx2Valid === false || meta.exrValid === false) {
        return refuse('INVALID_UNKNOWN_ASSET_REF', 'asset-and-fab-ready', path.replace(/^\/+/, ''), `资产 "${ref}" 未通过智造/容器就绪预检`, { received: ref, readings: { manifoldOk: meta.manifoldOk ?? true, uvOk: meta.uvOk ?? true, ktx2Valid: meta.ktx2Valid ?? true, exrValid: meta.exrValid ?? true }, alternatives: ['修复流形/UV/KTX2/EXR 容器后重新入库'] });
      }
    }
  }
  return null;
}

// Order 50: Layer-A <100ms 静态/空间/预算快速预检（VERIFY_LAYER_A_LINT_FAILED 422/4）
function guardLayerAFastLint(_prevDoc, candidateDoc, _ops, ctx) {
  const maxFrames = Number.isSafeInteger(ctx.maxFrames) ? ctx.maxFrames : 14400;
  const maxShots = Number.isSafeInteger(ctx.maxShots) ? ctx.maxShots : 256;
  const out = candidateDoc?.output;
  if (plainRecord(out)) {
    if (Array.isArray(out.size)) {
      const [w, h] = out.size;
      if (out.size.length !== 2 || !Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 || w % 2 || h % 2) {
        return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', 'output/size', `Layer-A 预检失败：画幅 ${JSON.stringify(out.size)} 必须为正偶数宽高对`, { received: out.size, readings: { size: out.size }, alternatives: ['使用正偶数分辨率如 [1920, 1080]'], fix: [{ op: 'replace', path: '/output/size', value: [Math.max(2, 2 * Math.ceil((Number(w) || 2) / 2)), Math.max(2, 2 * Math.ceil((Number(h) || 2) / 2))] }] });
      }
    }
    if (out.fps !== undefined) {
      try { parseRationalFps(out.fps); } catch {
        return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', 'output/fps', `Layer-A 预检失败：非法有理帧率 "${out.fps}"`, { received: out.fps, readings: { fps: out.fps }, alternatives: ['使用正整数有理帧率如 "24/1"'], fix: [{ op: 'replace', path: '/output/fps', value: '24/1' }] });
      }
    }
    const totalFrames = out.frames ?? out.frameCount;
    if (totalFrames !== undefined && (!Number.isSafeInteger(totalFrames) || totalFrames <= 0 || totalFrames > maxFrames)) {
      return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', out.frames !== undefined ? 'output/frames' : 'output/frameCount', `Layer-A 预检失败：总帧数 ${totalFrames} 超出预算上限 (1..${maxFrames})`, { received: totalFrames, readings: { totalFrames, maxFrames }, alternatives: [`将总帧数缩减至 <= ${maxFrames}`] });
    }
  }
  const shots = Array.isArray(candidateDoc?.shots) ? candidateDoc.shots : [];
  if (shots.length > maxShots) return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', 'shots', `Layer-A 预检失败：镜头数量 ${shots.length} 超出预算上限 ${maxShots}`, { received: shots.length, readings: { shotCount: shots.length, maxShots }, alternatives: [`合并镜头数至 <= ${maxShots}`] });
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i];
    if (!plainRecord(s)) continue;
    const shotKey = typeof s.id === 'string' && s.id ? s.id : String(i);
    if (s.camera?.fovDeg !== undefined && (!Number.isFinite(s.camera.fovDeg) || s.camera.fovDeg <= 0 || s.camera.fovDeg >= 180)) {
      return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', `shots/${shotKey}/camera/fovDeg`, `Layer-A 空间预检失败：镜头 ${shotKey} 视场角 fovDeg=${s.camera.fovDeg} 超出 (0, 180)`, { received: s.camera.fovDeg, readings: { fovDeg: s.camera.fovDeg }, alternatives: ['将 fovDeg 设在 24..75 度区间'], fix: [{ op: 'replace', path: `/shots/${shotKey}/camera/fovDeg`, value: 45 }] });
    }
    if (s.framing?.minMargin !== undefined && (!Number.isFinite(s.framing.minMargin) || s.framing.minMargin < 0 || s.framing.minMargin >= 0.5)) {
      return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', `shots/${shotKey}/framing/minMargin`, `Layer-A 构图预检失败：镜头 ${shotKey} minMargin=${s.framing.minMargin} 不在 [0, 0.5)`, { received: s.framing.minMargin, readings: { minMargin: s.framing.minMargin }, alternatives: ['将 minMargin 设为 0.08..0.15'] });
    }
  }
  try { validateParentCycles(candidateDoc); } catch (cycleErr) {
    return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', cycleErr.path ?? 'shots', `Layer-A 静态图预检失败：${cycleErr.message}`, { received: cycleErr.received, readings: { cycle: cycleErr.received }, alternatives: ['断开循环父引用或事件环'] });
  }
  if (typeof ctx.layerALint === 'function') {
    const custom = ctx.layerALint(candidateDoc);
    if (custom && custom.ok === false) return refuse('VERIFY_LAYER_A_LINT_FAILED', 'layer-a-fast-lint', custom.path ?? 'shots', custom.message ?? 'Layer-A 自定义静态预检失败', { received: custom.received, readings: custom.readings ?? {}, alternatives: custom.alternatives ?? ['按诊断修复后重试'], fix: Array.isArray(custom.fix) ? custom.fix : [] });
  }
  return null;
}

export const PATCH_GUARDS = Object.freeze([
  Object.freeze({ order: 10, id: 'immutable-and-exam', run: guardImmutableAndExam }),
  Object.freeze({ order: 20, id: 'honest-card-params', run: guardHonestCardParams }),
  Object.freeze({ order: 30, id: 'capability-boundary', run: guardCapabilityBoundary }),
  Object.freeze({ order: 40, id: 'asset-and-fab-ready', run: guardAssetAndFabReady }),
  Object.freeze({ order: 50, id: 'layer-a-fast-lint', run: guardLayerAFastLint }),
]);

export function buildRefusalEnvelope(runId, error, { tokenLimit = null } = {}) {
  const env = formatToolErrorEnvelope(runId ?? newRunId(), error);
  return Number.isFinite(tokenLimit) ? fitEnvelope(env, tokenLimit) : env;
}

export function runPatchGuards(prevDoc, candidateDoc, ops = [], ctx = {}) {
  const start = performance.now();
  const ordered = [...PATCH_GUARDS].sort((a, b) => a.order - b.order);
  const runId = ctx.runId ?? newRunId();
  for (const guard of ordered) {
    const refusal = guard.run(prevDoc, candidateDoc, ops, ctx);
    if (refusal) {
      if (ctx.throwOnRefusal) throw refusal;
      return { ok: false, guard: guard.id, order: guard.order, error: refusal, envelope: buildRefusalEnvelope(runId, refusal, { tokenLimit: ctx.tokenLimit }), wallMs: performance.now() - start };
    }
  }
  return { ok: true, guardsRun: ordered.length, wallMs: performance.now() - start };
}
