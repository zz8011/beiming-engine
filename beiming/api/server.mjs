import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { SchemaRegistry } from '../../core/kernel/schema.mjs';
import { createCardRegistry } from '../cards/index.mjs';
import { explainParam } from '../kernel/explain.mjs';
import { applyFilmWrite, parseRequestText } from '../kernel/patch-apply.mjs';
import { loadContracts } from '../kernel/contracts/validate.mjs';
import { scanShot } from '../verify/index.mjs';
import { appendExternalLedger, reviewerFromEnv, selectDelegateTemplate } from './agents.mjs';
import { runDelegateOrchestrator } from './delegate.mjs';
import { searchAssets, uploadRef } from './assets.mjs';
import { identify, authorize, issueWorkspaceToken } from './auth.mjs';
import { artifactUrl } from './client.mjs';
import { matchRoute, ROUTES } from './contract.mjs';
import { ApiError, createErrorReporter, estimateTokens, fail, fitEnvelope, httpStatusOf, isRegistered, ok, persistSpillFile, sendFallbackError } from './envelope.mjs';
import { candidate, fixesIntoOps, hasStoredPath, scaffold, unknownKeyFixes, wholeFilmPatch } from './films.mjs';
import { guideData } from './guide.mjs';
import { DEFAULT_STOP_TIMEOUT_MS } from '../host/page/host.mjs';
import { layerL1 } from './pipeline.mjs';
import { ensureLut, ensureViewChain, loadCardLibrary, monotonicMs } from './runtime.mjs';
import { createStore } from './store.mjs';
import { assertValidPlanArgs, createWork, formatErrorForLog, hasSceneShots, planOf } from './work.mjs';

const bad = message => new ApiError('usage.bad-argument', message);
const missing = message => new ApiError('usage.bad-argument', message, { status: 404 });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const counted = (items, expectedCount = items.length) => ({ items, expectedCount, actualCount: items.length });
const registry = new SchemaRegistry();
const validators = new Map(ROUTES.filter(r => r.request).map(r => [r.id, registry.compile(r.request)]));
const scriptPath = /^shots\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.(?:py|mjs|js)$/;

/* ---------------- 可选依赖注入与策略钩子 ---------------- */

const HOOK_NAMES = ['beforeEnqueue', 'resolvePoolTarget', 'afterSettle'];
const DEP_NAMES = ['store', 'artifacts', 'queue', 'registry', 'sourceRegistry', 'infer', 'hooks'];
const POOL_TARGET_KEYS = new Set(['pool', 'lane', 'localityGroup', 'tags']);
// 外部队列驱动错误出站白名单：仅允许保留安全的已登记 code 与固定脱敏 message/hint，绝不透传驱动原文 message/hint/data/diagnostics
const QUEUE_MIRROR_ERRORS = Object.freeze({
  'busy.rev-conflict': Object.freeze({ message: '作业队列拒绝入队：幂等键或状态冲突', hint: '请稍后重试，或查看服务端日志' }),
  'busy.lease-expired': Object.freeze({ message: '作业队列租约已过期', hint: '请稍后重试，或查看服务端日志' }),
  'auth.policy-denied': Object.freeze({ message: '作业队列拒绝本次入队', hint: '请核对服务端队列授权配置' }),
  'contract.over-budget': Object.freeze({ message: '作业超出队列预算或配额限制', hint: '请调整预算后重试' }),
  'contract.bad-value': Object.freeze({ message: '作业队列拒绝了入队规格', hint: '请查看服务端日志' }),
  'timeout.budget': Object.freeze({ message: '作业队列入队超时', hint: '请稍后重试，或查看服务端日志' }),
});
// 没声明墙钟预算的作业镜像进拉取租约队列时用这个数：和核心预算里 maxWallMs 的上限一样大，等于不限时
const NO_WALL_LIMIT_MS = 2 ** 31 - 1;
const isPlainObject = (v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

const isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');

/** 钩子交回的值只能是纯 JSON：循环引用、BigInt、undefined、函数、Symbol、非有限数一律 contract.bad-value。交回冻结的深拷贝，钩子事后异步改它交出的对象，影响不到已经入队的内容 */
function jsonSnapshot(value, where, ancestors = new Set()) {
  const reject = () => new ApiError('contract.bad-value', `${where} 必须是纯 JSON 值：不能带循环引用、undefined、函数、Symbol、BigInt 或非有限数`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw reject();
    return value;
  }
  if (typeof value !== 'object' || ancestors.has(value)) throw reject();
  if (Array.isArray(value)) {
    ancestors.add(value);
    const out = value.map((item) => jsonSnapshot(item, where, ancestors));
    ancestors.delete(value);
    return Object.freeze(out);
  }
  if (!isPlainObject(value)) throw reject();
  ancestors.add(value);
  const out = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonSnapshot(item, where, ancestors)]));
  ancestors.delete(value);
  return Object.freeze(out);
}

/** 启动期核对注入的依赖：不是对象、缺方法一律 usage.bad-argument，不带病启动。class 实例、Proxy 都算对象 */
function requireMethods(name, dep, methods) {
  if (!isObject(dep)) throw bad(`${name} 必须是对象`);
  const missing = methods.filter((m) => typeof dep[m] !== 'function');
  if (missing.length) throw bad(`${name} 缺少方法：${missing.join('、')}`);
  return dep;
}

/** hooks 只认三个键、值必须是函数；未知键或非函数在启动期就拒 */
function checkHooks(hooks) {
  if (hooks === undefined || hooks === null) return null;
  if (!isPlainObject(hooks)) throw bad('hooks 必须是普通对象');
  const unknown = Object.keys(hooks).filter((k) => !HOOK_NAMES.includes(k));
  if (unknown.length) throw bad(`hooks 只接受 ${HOOK_NAMES.join('、')}，不认识：${unknown.join('、')}`);
  const notFunction = Object.keys(hooks).filter((k) => typeof hooks[k] !== 'function');
  if (notFunction.length) throw bad(`hooks 的值必须是函数：${notFunction.join('、')}`);
  return Object.freeze({ ...hooks });
}

/** 核对全部可选依赖；registry 与 sourceRegistry 是同一个东西的两个名字，都给且不一样时拒；不认识的选项名也拒，免得拼错了被悄悄忽略 */
function checkDeps(deps) {
  const { store, artifacts, queue, registry, sourceRegistry, infer, hooks } = deps;
  const unknown = Object.keys(deps).filter((k) => !DEP_NAMES.includes(k));
  if (unknown.length) throw bad(`startServer 不认识这些选项：${unknown.join('、')}`);
  if (store !== undefined && store !== null) {
    if (!isObject(store) || typeof store.dataDir !== 'string' || !store.dataDir) throw bad('store 必须是带 dataDir 的对象');
    requireMethods('store', store, ['filmDir', 'exists', 'workspace', 'nextFilmId', 'nextJobId', 'filmOfJob', 'readMeta', 'writeMeta', 'updateMeta', 'readFilm', 'rev', 'ledger', 'readLedger', 'serial', 'commit']);
  }
  if (artifacts !== undefined && artifacts !== null) requireMethods('artifacts', artifacts, ['put', 'has', 'getStream', 'materializeLocal', 'stat']);
  if (queue !== undefined && queue !== null) requireMethods('queue', queue, ['enqueue', 'claim', 'heartbeat', 'complete', 'fail', 'getJob']);
  const exec = registry ?? sourceRegistry;
  if (exec !== undefined && exec !== null) requireMethods('registry', exec, ['register', 'unregister', 'has', 'get', 'list', 'resolveForShot']);
  // null 等同省略：只有两个都真给了且不是同一个对象才算冲突
  if (registry != null && sourceRegistry != null && registry !== sourceRegistry) throw bad('registry 与 sourceRegistry 是同一个依赖，不能给两个不同的对象');
  if (infer !== undefined && infer !== null) requireMethods('infer', infer, ['run']);
  return { store, artifacts: artifacts ?? null, queue: queue ?? null, registry: exec ?? null, infer: infer ?? null, hooks: checkHooks(hooks) };
}

/** resolvePoolTarget 的返回值规范化：只认 pool、lane、localityGroup（非空字符串）与 tags（字符串数组或普通对象），别的 fail-closed */
function normalizePoolTarget(target) {
  if (target === undefined || target === null) return null;
  if (!isPlainObject(target)) throw new ApiError('contract.bad-value', 'resolvePoolTarget 只能返回目标对象或不返回');
  const out = {};
  for (const [key, value] of Object.entries(target)) {
    if (!POOL_TARGET_KEYS.has(key)) throw new ApiError('contract.bad-value', `poolTarget 不认识字段 ${key}`);
    if (key === 'tags') {
      if (Array.isArray(value)) {
        if (!value.every((tag) => typeof tag === 'string')) throw new ApiError('contract.bad-value', 'poolTarget.tags 的每一项必须是字符串');
        out.tags = [...value];
      } else if (isPlainObject(value)) out.tags = jsonSnapshot(value, 'poolTarget.tags');
      else throw new ApiError('contract.bad-value', 'poolTarget.tags 必须是字符串数组或普通对象');
    } else {
      if (typeof value !== 'string' || !value) throw new ApiError('contract.bad-value', `poolTarget.${key} 必须是非空字符串`);
      out[key] = value;
    }
  }
  return Object.keys(out).length ? Object.freeze(out) : null;
}

/**
 * 跑一个策略钩子。钩子抛的 ApiError（如 auth.policy-denied）原样交回，按 envelope/0.1 出对应状态码；
 * 抛别的异常包成 HTTP 500（信封错误码与服务端其他未预期异常一样记 usage.bad-argument，信封里只出现登记过的码）：原文只进服务端日志，不进响应。
 */
async function runHook(hook, name, reqCtx, envelope) {
  try {
    return await hook(reqCtx, envelope);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    globalThis.console.error(`[policy-hook] ${name} 抛出未预期的异常：${formatErrorForLog(e)}`);
    throw new ApiError('usage.bad-argument', '服务端处理失败', { status: 500, hint: '策略钩子执行出错，请看服务端日志' });
  }
}

/**
 * 作业准入：先跑 beforeEnqueue（返回的普通对象浅合并进作业信封，下游只用合并后的 payload），再跑 resolvePoolTarget
 * （规范化后随作业记录落盘；wantPoolTarget 为 false 时不跑，给不建作业的路由用）。
 * 身份与路由字段由路由与存储决定，补丁不能碰：顶层的 route、filmId、kind、tier、rev 不能换；payload 里不能带 film、poolTarget、plan，
 * payload 的 tier、rev 得与信封顶层一致（render 的 plan 由路由按合并后的 shots、frames 和 tier、rev 重算，不收钩子直接给的）。
 * 两步都在创建作业之前，任何一步拒绝都不建作业、不入队。交回 { envelope, poolTarget }。
 */
async function admitJob(hooks, reqCtx, envelope, { wantPoolTarget = true } = {}) {
  // 给钩子的是深拷贝：原地改动不生效，要改只能返回补丁
  let next = envelope;
  if (hooks?.beforeEnqueue) {
    const patch = await runHook(hooks.beforeEnqueue, 'beforeEnqueue', reqCtx, globalThis.structuredClone(envelope));
    if (patch !== undefined && patch !== null) {
      if (!isPlainObject(patch)) throw new ApiError('contract.bad-value', 'beforeEnqueue 只能返回普通对象补丁或不返回');
      // 用深拷贝冻结后的快照入队：钩子留着原对象的引用、事后异步再改，改不到已经合并的信封
      const frozen = jsonSnapshot(patch, 'beforeEnqueue 的补丁');
      for (const key of ['route', 'filmId', 'kind', 'tier', 'rev']) {
        if (Object.hasOwn(frozen, key) && frozen[key] !== envelope[key]) throw new ApiError('contract.bad-value', `beforeEnqueue 不能改作业的 ${key}`);
      }
      if (isPlainObject(frozen.payload) && Object.hasOwn(frozen.payload, 'plan')) throw new ApiError('contract.bad-value', 'beforeEnqueue 不能直接改作业的 plan：渲染计划由服务端按合并后的 shots、frames、tier 重算，要改范围请改 shots 或 frames');
      next = { ...envelope, ...frozen };
    }
  }
  if (!isPlainObject(next.payload)) throw new ApiError('contract.bad-value', '作业信封的 payload 必须是普通对象');
  if (['film', 'poolTarget', 'plan'].some((key) => Object.hasOwn(next.payload, key)) || next.payload.tier !== envelope.payload.tier || next.payload.rev !== envelope.payload.rev) {
    throw new ApiError('contract.bad-value', 'beforeEnqueue 不能改作业的 film、poolTarget、plan、tier、rev（payload 里也不行）');
  }
  if (next.kind === 'render' || next.kind === 'verify') assertValidPlanArgs(next.payload);
  const poolTarget = wantPoolTarget && hooks?.resolvePoolTarget ? normalizePoolTarget(await runHook(hooks.resolvePoolTarget, 'resolvePoolTarget', reqCtx, globalThis.structuredClone(next))) : null;
  return { envelope: next, poolTarget };
}

/** 注入了 QueueDriver 时把这次准入镜像进拉取租约队列：一次请求一条（幂等键带 requestId），本地照旧执行。镜像不进去就不入队；
 *  调用方先过 work.preadmit，payload 是归一化后的：镜像与本地作业消费同一份预算与准入结果。
 *  外部队列驱动抛出的错误一律过白名单收敛：仅保留安全的已登记 code 与固定脱敏 message/hint（绝不透传外部驱动原样 message/hint/data），
 *  不在白名单内的异常统一包成 500（信封错误码同服务端其他未预期异常），脱敏摘要只进服务端日志 */
async function mirrorToQueue(queue, reqCtx, envelope, poolTarget) {
  if (!queue) return null;
  // tier、rev 取信封顶层的：作业路由里它们与 payload 里的受保护一致，委托作业的修订号只在顶层
  const { filmId, kind, tier, rev, payload } = envelope;
  // 墙钟上限：核心预算给的是 maxWallMs，委托预算给的是 wallSeconds（正整数秒，折成毫秒；小数在预准入就拒了）；没有就按不限时
  const budget = payload.budget ?? {};
  const asked = budget.maxWallMs ?? (Number.isSafeInteger(budget.wallSeconds) && budget.wallSeconds > 0 ? budget.wallSeconds * 1000 : undefined);
  const maxWallMs = Number.isSafeInteger(asked) && asked > 0 ? asked : NO_WALL_LIMIT_MS;
  const entry = {
    idempotencyKey: `${filmId}:${kind}:${reqCtx.requestId}`,
    pool: poolTarget?.pool ?? 'local',
    lane: poolTarget?.lane ?? kind,
    capsRequired: [],
    localityGroup: poolTarget?.localityGroup ?? 'default',
    maxWallMs,
    payload: { film: filmId, kind, tier: tier ?? null, rev: rev ?? null, ...(poolTarget?.tags !== undefined ? { tags: poolTarget.tags } : {}) },
  };
  try {
    return await queue.enqueue(entry);
  } catch (e) {
    const code = typeof e?.code === 'string' && Object.hasOwn(QUEUE_MIRROR_ERRORS, e.code) && isRegistered(e.code) ? e.code : null;
    globalThis.console.error(`[queue] 作业镜像进队列失败${code ? `（${code}）` : ''}：${formatErrorForLog(e)}`);
    if (code) {
      const mapped = QUEUE_MIRROR_ERRORS[code];
      throw new ApiError(code, mapped.message, { status: httpStatusOf(code), hint: mapped.hint });
    }
    throw new ApiError('usage.bad-argument', '服务端处理失败', { status: 500, hint: '作业队列不可用，请看服务端日志' });
  }
}

async function readBody(req, route) {
  if (!route.request) return {};
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw bad('请求体超过 16 MiB');
    chunks.push(chunk);
  }
  if (!size && route.bodyRequired) throw bad('请求体不能为空');
  const bytes = Buffer.concat(chunks);
  let body = {};
  if (route.request.type === 'string') body = bytes.toString('utf8');
  else if (size) {
    const parsed = parseRequestText(bytes);
    if (!parsed.ok) throw bad(parsed.message);
    body = parsed.body;
  }
  if (route.id === 'films-create' && body && typeof body === 'object' && !Array.isArray(body) && body.mode === 'delegate' && !body.exam && !body.question) {
    delete body.template;
  }
  if (route.id !== 'film-put') validateBody(route.id, body);
  return body;
}

function validateBody(id, body) {
  const validate = validators.get(id);
  if (!validate(body)) throw bad(registry.errorsText(validate.errors));
}

function schemaData(contracts, name) {
  const contract = contracts.get(name);
  if (!contract) throw missing('找不到这个契约');
  const files = readdirSync(join(contract.dir, 'schema'));
  const primary = files.includes(`${name}.schema.json`) ? `${name}.schema.json` : files.find(f => f.endsWith('.schema.json'));
  if (!primary) throw missing('这个契约没有结构定义');
  const schema = readJson(join(contract.dir, 'schema', primary));
  const fields = Object.entries(schema.properties ?? {}).map(([key, v]) => ({ key, type: v.type ?? v.$ref ?? v.const ?? 'value', required: schema.required?.includes(key) ?? false }));
  const examples = readdirSync(join(contract.dir, 'examples')).filter(f => f.endsWith('.json') && f !== 'index.json');
  const example = readJson(join(contract.dir, 'examples', examples.includes('minimal.json') ? 'minimal.json' : examples[0]));
  return { name, fields, example: Object.fromEntries(Object.entries(example).map(([key, value]) => [key, Array.isArray(value) ? { count: value.length } : typeof value === 'object' && value ? Object.keys(value) : value])), expectedCount: fields.length, actualCount: fields.length };
}

function jobResult(work, id, job) {
  const { base, outcome } = work.view(id, job);
  return { ...outcome, data: { ...outcome?.data, ...base } };
}

/**
 * 启动一个使用独立数据目录的 HTTP 服务。port 为 0 时由系统分配。
 * 可选依赖全部省略时与从前完全一样：store（兼容 createStore(dataDir) 的对象）、artifacts（ArtifactStore）、queue（QueueDriver，如 createLocalPullQueue）、
 * registry / sourceRegistry（ExecutorRegistry，帧源池按它取执行器）、infer（推理客户端）、hooks（PolicyHook：beforeEnqueue / resolvePoolTarget / afterSettle）。
 */
export async function startServer({ dataDir = '.beiming-api', host = '127.0.0.1', port = 0, localTrusted = false, reviewer, scheduler, delegate = {}, stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS, onUsageCheckpoint, logger, logStream, onLog, ...deps } = {}) {
  const injected = checkDeps(deps);
  const { hooks } = injected;
  const env = process.env;
  const model = {
    endpoint: delegate.endpoint ?? env.BEIMING_AGENT_ENDPOINT, apiKey: delegate.apiKey ?? env.BEIMING_AGENT_API_KEY,
    directorModel: delegate.directorModel ?? (env.BEIMING_DIRECTOR_MODEL || env.BEIMING_AGENT_MODEL), workerModel: delegate.workerModel ?? (env.BEIMING_WORKER_MODEL || env.BEIMING_AGENT_MODEL),
    ...(delegate.reserveTokens !== undefined && { reserveTokens: delegate.reserveTokens }),
  };
  dataDir = resolve(dataDir);
  // 注入了 store 时，令牌、LUT 这些跟着 store 的目录走
  if (typeof injected.store?.dataDir === 'string') dataDir = resolve(injected.store.dataDir);
  const store = injected.store ?? createStore(dataDir);
  const reportError = createErrorReporter(dataDir, { logger, logStream, onLog });
  const injectedDeps = { ...injected, store };
  const library = loadCardLibrary();
  const cards = Object.fromEntries(Object.entries(library).map(([id, item]) => [id, item.card]));
  const cardRegistry = createCardRegistry(Object.values(cards), { allowReproduced: true });
  const frozen = await loadContracts();
  let url;
  let shuttingDown = false;
  const JOB_ADMISSION_ROUTES = new Set(['render', 'verify', 'deliver', 'review']);
  const rejectIfShuttingDown = (routeId, body = null) => {
    if (!shuttingDown) return;
    if (JOB_ADMISSION_ROUTES.has(routeId) || (routeId === 'films-create' && body?.mode === 'delegate')) {
      throw new ApiError('busy.rev-conflict', '服务端正在关停，不再接受新作业', { status: 503 });
    }
  };
  const stopLimit = Number.isFinite(stopTimeoutMs) && stopTimeoutMs > 0 ? stopTimeoutMs : DEFAULT_STOP_TIMEOUT_MS;
  const work = createWork({
    store, library: loadCardLibrary, scheduler, stopTimeoutMs: stopLimit, onUsageCheckpoint, reviewer: reviewer === undefined ? reviewerFromEnv({ ledgerPath: join(dataDir, 'external-ledger.jsonl') }) : reviewer,
    ...(injected.registry ? { registry: injected.registry } : {}),
    ...(injected.infer ? { infer: injected.infer } : {}),
    ...(injected.artifacts ? { artifacts: injected.artifacts } : {}),
  });

  /** 只读的请求上下文：只放协议元数据，每次准入一个 requestId */
  const requestContext = (routeId, filmId, who) => Object.freeze({ route: routeId, filmId: filmId ?? null, account: who?.name ?? null, requestId: randomUUID() });

  /** 作业记录落成终态后通知 afterSettle(reqCtx, jobOutcome, ledgerRow)。钩子抛错由 work 发收尾通知的地方隔离开（只进日志），不动已落盘的结论与账本，也不留未处理的 rejection */
  const onSettle = (reqCtx, jobOutcome, ledgerRow) => hooks?.afterSettle?.(reqCtx, jobOutcome, ledgerRow);

  /**
   * 作业路由共用的准入。先过策略钩子，交回合并后的信封与第二步 mirror(片子号, 预准入归一化后的 payload)：把这次准入镜像进注入的队列，
   * 交回给 work 的 { poolTarget, onSettle }。片子号由调用方给、不取自信封：委托作业两步之间才建片。镜像不进去、钩子拒绝都发生在建作业之前。
   */
  const admit = async (routeId, filmId, who, envelope, options) => {
    const reqCtx = requestContext(routeId, filmId, who);
    const { envelope: next, poolTarget } = await admitJob(hooks, reqCtx, envelope, options);
    return {
      envelope: next,
      mirror: async (filmIdOfJob, payload) => {
        const queueJob = await mirrorToQueue(injected.queue, reqCtx, { ...next, filmId: filmIdOfJob, payload }, poolTarget);
        // 委托作业准入时还没有片子号：收尾通知改带真实的片子号，两个准入钩子看到的仍是 null
        const ctx = filmIdOfJob === reqCtx.filmId ? reqCtx : Object.freeze({ ...reqCtx, filmId: filmIdOfJob });
        return { poolTarget, onSettle: (jobOutcome, ledgerRow) => onSettle(ctx, { ...jobOutcome, queueJobId: queueJob?.jobId ?? null }, ledgerRow) };
      },
    };
  };

  async function commit(id, film, rev, files = {}) {
    return store.commit(id, film, rev, { expectedRev: rev - 1, files, library: loadCardLibrary(), lut: await ensureLut(dataDir), chain: hasSceneShots(film.shots) ? await ensureViewChain(dataDir) : null });
  }

  async function createFilm(body, who, bearer) {
    const delegated = body.mode === 'delegate';
    if (delegated && !body.brief?.trim()) throw bad('委托模式要 brief（需求原文）');
    if (delegated && !(model.endpoint && model.apiKey && model.directorModel && model.workerModel)) {
      throw new ApiError('env.missing-tool', '服务端没配委托模型', { hint: '设 BEIMING_AGENT_ENDPOINT、BEIMING_AGENT_API_KEY、BEIMING_AGENT_MODEL 后重启服务' });
    }
    // 委托作业的策略准入放在建片之前：钩子拒绝时不留下没人要的片子。合并后的 payload 就是交给编排器的 brief 与预算
    const admitted = delegated
      ? await admit('films-create', null, who, { route: 'films-create', filmId: null, kind: 'delegate', tier: null, rev: 1, payload: { brief: body.brief, ...(body.budget ? { budget: body.budget } : {}) } })
      : null;
    // 交给编排器、选模板、落进 meta 的 brief 与预算一律取准入合并后的：策略收紧过的预算才是这部片后面的 token 上限（filmTokenCap 读 meta.budget）。非委托照请求体
    const delegateBrief = delegated ? admitted.envelope.payload.brief : body.brief;
    const delegateBudget = delegated ? admitted.envelope.payload.budget : body.budget;
    // 委托作业的本地准入（brief、预算）放在建片之前：本地不收就不建片，也不往队列里镜像
    const delegatePayload = delegated ? work.preadmit(null, 'delegate', admitted.envelope.payload) : null;
    let question = body.question;
    if (body.exam && !question) {
      const dir = join(frozen.contracts.get('question-file').dir, 'examples');
      question = readdirSync(dir).filter(n => n.endsWith('.json')).map(n => readJson(join(dir, n))).find(q => q.id === body.exam);
      if (!question) throw bad('未登记的考题，请同时提交 question');
    }
    if (question) {
      const result = frozen.validate(question);
      if (result.contract !== 'question-file' || result.schemaErrors.length || Object.keys(result.violations).length || (body.exam && body.exam !== question.id)) throw bad('考题未通过冻结契约或题号不一致');
    }
    const id = store.nextFilmId();
    const selected = delegated && !question ? selectDelegateTemplate({ brief: delegateBrief, assets: body.assets }) : null;
    const chosenTemplate = selected ? selected.template : (body.template ?? 'title');
    const { film, files, assetRef } = scaffold({
      ...body,
      id,
      template: chosenTemplate,
      ...(selected?.asset && !body.asset ? { asset: selected.asset } : {}),
      question,
    });
    const check = frozen.validate(film);
    if (check.schemaErrors.length || Object.keys(check.violations).length) throw new ApiError('contract.bad-value', '脚手架未通过片子契约', { data: check });
    // 委托作业的队列镜像放在落盘之前：镜像不进去（队列拒收）就不留下没有作业的片子
    const admission = await admitted?.mirror(id, delegatePayload);
    store.workspace(id);
    const { diagnostics } = await commit(id, film, 1, files);
    store.writeMeta(id, {
      template: chosenTemplate,
      ...(selected ? { templateSelectedBy: selected.selectedBy } : {}),
      ...(typeof delegateBrief === 'string' && delegateBrief.trim() ? { brief: delegateBrief } : {}),
      ...(delegateBudget ? { budget: delegateBudget } : {}),
      question,
      assets: question?.assets ?? {},
      assetRef,
      managedFiles: Object.keys(files).filter(p => scriptPath.test(p)),
    });
    const token = issueWorkspaceToken(dataDir, id, { account: who.name });
    if (!delegated) return { data: { film: id, token, rev: 1, scaffold: 'film.json', base: film.predicates.base }, diagnostics };
    const job = work.submitDelegate(id, ({ signal, onTokens }) => runDelegateOrchestrator({
      ...model, baseUrl: url, accountToken: bearer, workspaceToken: token, filmId: id,
      brief: delegateBrief, assets: body.assets, budget: delegateBudget, signal,
      onUsage: entry => {
        onTokens?.((entry.inputTokens ?? 0) + (entry.outputTokens ?? 0));
        appendExternalLedger(join(dataDir, 'external-ledger.jsonl'), { film: id, ...entry });
      },
    }), admission);
    return { data: { film: id, token, rev: 1, scaffold: 'film.json', base: film.predicates.base, job }, diagnostics, next: [{ verb: `GET /v1/jobs/${job}?wait=30`, why: '委托编排在后台跑，长轮询看它停在哪' }] };
  }

  async function writeFilm(id, body, machine) {
    const rev = store.rev(id);
    if (!Number.isSafeInteger(body.rev) || body.rev < 0) throw bad('rev 必须是非负安全整数');
    if (body.rev !== rev) throw new ApiError('busy.rev-conflict', '修订号已过期', { data: { latestRev: rev } });
    // 内核按 errors §5.6 判补丁的只读键与结构，其他正文用路由合同。
    if (body.format !== 'patch/0.1') validateBody('film-put', body);
    const stored = store.readFilm(id);
    const meta = store.readMeta(id);
    let patch = body.format === 'film/3.0' ? wholeFilmPatch(stored, body, rev) : body;
    if (body.format === 'film/3.0' && !patch.ops.length) {
      // 旧版工作区可能没有正式锁；重新签发一个有锁的修订。
      const lock = statSync(join(store.filmDir(id), 'film.lock'), { throwIfNoEntry: false });
      if (lock?.isFile()) return { data: { rev, applied: 0, lock: 'film.lock' } };
      await commit(id, stored, rev + 1);
      return { data: { rev: rev + 1, applied: 0, lock: 'film.lock' } };
    }
    if (!body.format) {
      if (!machine || meta.pending?.rev !== rev) throw bad('当前修订没有待应用的机器修法');
      patch = meta.pending;
    }
    if (Array.isArray(patch.ops) && patch.ops.some(o => [o?.path, o?.to].some(p => typeof p === 'string' && p.split('/').some(k => ['__proto__', 'constructor', 'prototype'].includes(k))))) throw new ApiError('contract.bad-path', '补丁路径非法');
    if (Array.isArray(patch.ops) && (stored.exam || meta.question)) {
      const examAliases = Object.keys(meta.question?.assets ?? {});
      const badSyntax = (p) => !p || p.startsWith('/') || p.endsWith('/') || p.includes('//') || /[#\s]/.test(p);
      for (const o of patch.ops) {
        if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.path !== 'string' || badSyntax(o.path)) continue;
        const parent = o.path.includes('/') ? o.path.slice(0, o.path.lastIndexOf('/')) : '';
        const to = o.op === 'rename' && typeof o.to === 'string' && !o.to.includes('/') && !badSyntax(o.to) ? o.to : '';
        // 严格遵循 errors §5.6 第 2 步书写顺序：若当前 op 命中冻结只读键 id/exam 或 predicates/base，交由 applyFilmWrite 报对应码，绝不抢占后续 op。
        if (o.path === 'id' || o.path === 'exam' || (parent === '' && (to === 'id' || to === 'exam'))) break;
        if (o.path === 'predicates' || o.path === 'predicates/base' || (parent === 'predicates' && to === 'base') || (parent === '' && to === 'predicates')) break;
        const dest = to ? (parent ? `${parent}/${to}` : to) : '';
        const paths = [o.path, ...(dest ? [dest] : [])];
        if (meta.question?.deliverable && paths.some(p => p === 'output' || p.startsWith('output/'))) {
          throw new ApiError('auth.base-readonly', '考题交付规格只读');
        }
        if (meta.question?.deliverable?.audio === 'none' && paths.some(p => p === 'audio' || p.startsWith('audio/') || /^events\/[^/]+\/audio$/.test(p))) {
          throw new ApiError('auth.base-readonly', '考题无声交付规格只读');
        }
        for (const alias of examAliases) {
          if (paths.some(p => p === `assets/${alias}` || p.startsWith(`assets/${alias}/`) || (o.op === 'remove' && p === 'assets')
            || new RegExp(`^shots/[^/]+/(?:assets/${alias}(?:/|$)|roles/hero(?:/|$))`).test(p))) {
            throw new ApiError('auth.base-readonly', `考题主体资产 ${alias} 只读`);
          }
        }
      }
    }
    let result = applyFilmWrite(stored, patch, { rev });
    let applied = 0;
    if (result.ok || ['contract.unknown-key', 'contract.bad-value'].includes(result.code)) {
      const inspected = result.ok ? result.film : candidate(stored, patch.ops);
      const l1 = layerL1(inspected, null, rev, meta.question);
      const l1Fixes = l1.fixes.filter(f => f.applicability === 'machine');
      const kernelFixes = result.ok ? [] : unknownKeyFixes(patch.ops, result.diagnostics);
      const fixes = [...l1Fixes, ...kernelFixes.filter(k => !l1Fixes.some(f => f.op === k.op && f.path === k.path))];
      if (machine && fixes.length) {
        let nextOps = fixesIntoOps(patch.ops, fixes);
        result = applyFilmWrite(stored, { ...patch, ops: nextOps }, { rev });
        applied = fixes.length;
        // applyFilmWrite 在第 4 步遇到第一个未知键即停止；若一次补丁含多个未知键，继续改写直到全部清除。
        for (let i = 0; i < (patch.ops?.length ?? 0) && !result.ok && result.code === 'contract.unknown-key'; i++) {
          const more = unknownKeyFixes(nextOps, result.diagnostics);
          if (!more.length) break;
          nextOps = fixesIntoOps(nextOps, more);
          result = applyFilmWrite(stored, { ...patch, ops: nextOps }, { rev });
          applied += more.length;
        }
      } else if (!l1.ok || !result.ok) {
        if (fixes.length) store.updateMeta(id, m => { m.pending = patch; });
        const resultByKey = new Map((result.diagnostics ?? []).map(d => [`${d.code}:${d.at ?? ''}`, d]));
        const l1Keys = new Set(l1.diagnostics.map(d => `${d.code}:${d.at ?? ''}`));
        const merged = [
          ...l1.diagnostics,
          ...(result.ok ? [] : (result.diagnostics ?? []).filter(d => !l1Keys.has(`${d.code}:${d.at ?? ''}`))),
        ];
        const diagnostics = merged.map(d => {
          if (d.fix?.op === 'rename' && hasStoredPath(stored, d.fix.path)) return d;
          if (d.fix?.op === 'rename') {
            const { fix, ...rest } = d;
            return { ...rest, hint: `将 ${fix.path} 的键名改为 ${fix.to} 后重交，或使用 applyFixes=machine` };
          }
          if (!d.hint && !d.fix) {
            const kd = resultByKey.get(`${d.code}:${d.at ?? ''}`) ?? (result.diagnostics ?? []).find(r => r.code === d.code && r.at === d.at);
            if (kd?.hint) return { ...d, hint: kd.hint };
          }
          return d;
        });
        throw new ApiError(result.code ?? 'contract.bad-value', result.message ?? 'L1 写入检查失败', { diagnostics });
      }
    }
    if (!result.ok) throw new ApiError(result.code, result.message, { diagnostics: result.diagnostics });
    for (const shot of result.film.shots) {
      const renderer = shot.renderer ?? shot;
      if (!renderer.entry) continue;
      if (!scriptPath.test(renderer.entry)) throw new ApiError('contract.bad-path', '镜头入口必须位于 shots 目录');
      store.workspace(id).resolve(renderer.entry);
      if (!localTrusted && !meta.managedFiles?.includes(renderer.entry)) throw new ApiError('contract.unsupported-mode', '此工作区只接受 cards-data 或模板自带入口');
    }
    const checked = layerL1(result.film, store.filmDir(id), rev, meta.question);
    if (!checked.ok) throw new ApiError('contract.bad-value', 'L1 写入检查失败', { diagnostics: checked.diagnostics });
    if (meta.question?.basePredicates?.some(text => stored.predicates.extra?.includes(text) && !result.film.predicates.extra?.includes(text))) {
      throw new ApiError('auth.base-readonly', '考题必验断言只读');
    }
    if ((stored.exam || meta.question) && meta.question?.deliverable && !same(result.film.output, stored.output)) {
      throw new ApiError('auth.base-readonly', '考题交付规格只读');
    }
    if ((stored.exam || meta.question) && meta.question?.deliverable?.audio === 'none') {
      if ((result.film.audio && result.film.audio.mode !== 'none') || (result.film.events ?? []).some(e => e.audio !== undefined)) {
        throw new ApiError('auth.base-readonly', '考题无声交付规格只读');
      }
    }
    if ((stored.exam || meta.question) && meta.question?.deliverable?.audio && meta.question.deliverable.audio !== 'none') {
      if (!result.film.audio || result.film.audio.mode === 'none') {
        throw new ApiError('auth.base-readonly', '考题有声交付规格只读');
      }
    }
    for (const alias of Object.keys(meta.question?.assets ?? {})) {
      const boundRef = stored.assets?.[alias] ?? stored.shots.find(s => s.assets && Object.hasOwn(s.assets, alias))?.assets[alias];
      if (!boundRef) continue;
      if (stored.assets && Object.hasOwn(stored.assets, alias) && result.film.assets?.[alias] !== boundRef) {
        throw new ApiError('auth.base-readonly', `考题主体资产 ${alias} 只读`);
      }
      if (result.film.assets && Object.hasOwn(result.film.assets, alias) && result.film.assets[alias] !== boundRef) {
        throw new ApiError('auth.base-readonly', `考题主体资产 ${alias} 只读`);
      }
      for (const s of stored.shots) {
        if (!s.assets || !Object.hasOwn(s.assets, alias)) continue;
        const ns = result.film.shots.find(x => x.id === s.id);
        if (!ns || ns.assets?.[alias] !== s.assets[alias] || (s.roles?.hero === alias && ns.roles?.hero !== alias)) {
          throw new ApiError('auth.base-readonly', `考题镜头主体 ${alias} 只读`);
        }
      }
    }
    const saved = await commit(id, result.film, result.rev);
    store.updateMeta(id, m => { delete m.pending; });
    return { data: { rev: result.rev, applied, lock: 'film.lock' }, diagnostics: [...checked.diagnostics, ...saved.diagnostics] };
  }

  async function dispatch(route, params, query, body, who, id, bearer) {
    const job = params.id;
    switch (route.id) {
      case 'guide': return { data: guideData() };
      case 'cards-search': {
        const items = cardRegistry.searchCards({ ...body, q: body.q ?? body.need });
        return { data: counted(items.slice(0, body.limit ?? 5), items.length) };
      }
      case 'card-get': {
        const card = cardRegistry.getCard(params.id);
        if (!card) throw missing('卡不存在');
        return { data: { card } };
      }
      case 'schema-get': return { data: schemaData(frozen.contracts, params.name) };
      case 'assets-search': {
        const { items, expectedCount } = searchAssets(body);
        return { data: counted(items, expectedCount) };
      }
      case 'films-create': return createFilm(body, who, bearer);
      case 'film-get': return { data: { rev: store.rev(id), film: store.readFilm(id) } };
      case 'film-put': return store.serial(id, () => writeFilm(id, body, query.get('applyFixes') === 'machine'));
      case 'film-files':
      case 'film-assets': return store.serial(id, async () => {
        let path, bytes;
        if (route.id === 'film-files') {
          if (!localTrusted) throw new ApiError('contract.unsupported-mode', '此工作区只接受 cards-data，请提交卡参数');
          path = params.path;
          if (!scriptPath.test(path)) throw new ApiError('contract.bad-path', '源码必须放在 shots 目录');
          const scan = scanShot({ [path]: body });
          if (scan.wallClock.length || scan.unseededRandom.length) throw new ApiError('contract.bad-value', 'L1 源码扫描未通过', { data: scan });
          bytes = Buffer.from(body);
        } else {
          path = `assets/${body.name}`;
          bytes = Buffer.from(body.data, 'base64');
          if (!bytes.length || bytes.toString('base64') !== body.data) throw bad('资产内容必须是有效的 base64');
        }
        store.workspace(id).resolve(path);
        const rev = store.rev(id) + 1;
        const { diagnostics } = await commit(id, store.readFilm(id), rev, { [path]: bytes });
        return { data: { rev, bytes: bytes.length, sha256: sha256(bytes), ...(route.id === 'film-assets' ? { asset: path, ref: uploadRef(body.name), kind: body.name.split('.').at(-1) } : { path }) }, diagnostics };
      });
      case 'explain': {
        const film = store.readFilm(id), path = query.get('path');
        const cardDefault = {}, coupling = {};
        for (const shot of film.shots) for (const instance of shot.cards ?? []) {
          const def = cards[instance.use.split('@')[0]];
          for (const [key, param] of Object.entries(def?.params ?? {})) {
            const address = `shots/${shot.id}/cards/${instance.as}/params/${key}`;
            cardDefault[address] = { from: instance.use, value: param.default, unit: param.unit };
            if (param.coupling && param.coupling !== 'none') coupling[address] = [param.coupling];
          }
        }
        return { data: explainParam(film, path, { cards, cardDefault, coupling, rev: store.rev(id) }) };
      }
      case 'render': case 'verify': case 'deliver': {
        const tier = body.tier ?? (route.id === 'deliver' ? 'final' : 'draft');
        const film = store.readFilm(id);
        if (route.id === 'deliver' && (!film.delivery.web || !film.delivery.contact)) throw new ApiError('contract.delivery-mismatch', '六件套要求启用 delivery.web 和 delivery.contact');
        const waitSec = body.wait ?? (query.has('wait') ? Number(query.get('wait')) : 0);
        if (!Number.isInteger(waitSec) || waitSec < 0 || waitSec > 30) throw bad('wait 应为 0 到 30 秒');
        const rev = store.rev(id);
        // 钩子是异步的：准入期间片子被改了，钩子批的是旧修订的信封，不让作业带着旧修订号跑，按修订冲突拒
        const assertRev = () => {
          const latest = store.rev(id);
          if (latest !== rev) throw new ApiError('busy.rev-conflict', '修订号已过期：作业准入期间片子被修改了', { data: { latestRev: latest } });
        };
        const { envelope, mirror } = await admit(route.id, id, who, { route: route.id, filmId: id, kind: route.id, tier, rev, payload: { ...body, tier, rev } });
        assertRev();
        // 渲染计划与镜头校验按钩子合并后的 shots、frames 算：作业记录里的 plan 就是实际执行的那一份（钩子不能直接给 plan）
        let payload = envelope.payload;
        if (route.id === 'render') payload = { ...payload, plan: planOf(film, payload) };
        if (route.id === 'verify') planOf(film, { shots: payload.shots, tier: 'draft' });
        // 本地准入（停机、终渲核验、核心预算、预算归一化）放在镜像之前：本地不收的请求不往外部队列留可认领的孤立条目，镜像用的也是归一化后的预算。
        // 只在真要镜像（注入了 queue）时在这里跑（single-pass preadmit）：没注入时 mirror 是空操作，准入留给下面的 submit 跑一遍，与从前一样；
        // 跑过了就告诉 submit 核心预算不再跑第二遍（admitBudget 同步起 core-render pack-info，一次请求只挡事件循环一次）。
        // mirror 之后 assertRev 核对过修订号，片子没变，预准入的结果对 submit 仍然有效
        const preadmitted = Boolean(injected.queue);
        if (preadmitted) payload = work.preadmit(id, route.id, payload);
        const admission = await mirror(id, payload);
        assertRev();
        const jobId = work.submit(id, route.id, payload, admission, { preadmitted });
        await work.wait(id, jobId, waitSec);
        return jobResult(work, id, jobId);
      }
      case 'job-get': {
        const seconds = Number(query.get('wait') ?? 0);
        if (!Number.isInteger(seconds) || seconds < 0 || seconds > 30) throw bad('wait 应为 0 到 30 秒');
        await work.wait(id, job, seconds, 'change');
        return jobResult(work, id, job);
      }
      case 'job-delete': return { data: { job, status: await work.cancel(id, job) } };
      case 'observe-query': return work.observeQuery(id, body);
      case 'observe-sheet': return work.observeSheet(id, body);
      case 'observe-metrics': return work.observeMetrics(id, body);
      case 'review': {
        // 审片是同步请求、不建作业：只过 beforeEnqueue（补丁合并进请求体），没有池目标也没有 afterSettle
        const rev = store.rev(id);
        const { envelope } = await admitJob(hooks, requestContext('review', id, who), { route: 'review', filmId: id, kind: 'review', tier: null, rev, payload: body }, { wantPoolTarget: false });
        // 钩子是异步的：等钩子期间片子被改了，补丁合并出来的请求体是按旧修订批的，不让它去审新修订，按修订冲突拒
        const latest = store.rev(id);
        if (latest !== rev) throw new ApiError('busy.rev-conflict', '修订号已过期：审片准入期间片子被修改了', { data: { latestRev: latest } });
        return work.review(id, envelope.payload, { deferRelease: true });
      }
      case 'harvest': return { data: counted([]) };
      case 'ledger': return { data: counted(store.readLedger(id).reverse()) };
      default: throw missing('找不到这个动词');
    }
  }

  const server = createServer(async (req, res) => {
    const start = monotonicMs();
    let route, id, result, releaseBudgetLease, reviewId = null, status = 200;
    try {
      try {
        const target = new URL(req.url, 'http://localhost');
        const match = matchRoute(req.method, target.pathname);
        route = match.route;
        if (!route) {
          if (!match.allowed.length) throw missing('路由不存在');
          res.setHeader('Allow', match.allowed.join(', '));
          throw new ApiError('usage.bad-argument', '此路径不支持该方法', { status: 405 });
        }
        const who = identify(dataDir, req.headers.authorization);
        const owner = route.auth === 'job' ? store.filmOfJob(match.params.id) : match.params.id;
        const denied = authorize(who, route, owner);
        if (denied) throw new ApiError('auth.base-readonly', denied);
        if (route.auth !== 'account') id = owner;
        if (route.binary) {
          const file = store.workspace(id).resolve(`deliver/${match.params.name}`);
          const stat = statSync(file, { throwIfNoEntry: false });
          if (!stat?.isFile()) throw missing('产物文件不存在');
          const contentType = ({ '.json': 'application/json; charset=utf-8', '.lock': 'application/json; charset=utf-8',
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' })[extname(file).toLowerCase()] ?? 'application/octet-stream';
          res.writeHead(200, { 'content-type': contentType, 'content-length': stat.size, 'cache-control': 'private, no-store' });
          await pipeline(createReadStream(file), res);
          return;
        }
        rejectIfShuttingDown(route.id);
        const body = await readBody(req, route);
        rejectIfShuttingDown(route.id, body);
        result = await dispatch(route, match.params, target.searchParams, body, who, id, /^Bearer\s+(\S+)$/.exec(req.headers.authorization?.trim() ?? '')?.[1]);
        if (typeof result?.releaseBudgetLease === 'function') {
          releaseBudgetLease = result.releaseBudgetLease;
          const { releaseBudgetLease: _drop, ...clean } = result;
          result = clean;
        }
        if (typeof result?.reviewId === 'string') {
          reviewId = result.reviewId;
          const { reviewId: _dropId, ...clean } = result;
          result = clean;
        }
        if (route.id === 'films-create') id = result.data.film;
        if (result.ok === false) status = httpStatusOf(result.code);
      } catch (e) {
        if (typeof e?.ledgerCost?.reviewId === 'string') reviewId = e.ledgerCost.reviewId;
        const frames = Number.isFinite(e?.ledgerCost?.frames) ? e.ledgerCost.frames : 0;
        const gpuSeconds = Number.isFinite(e?.ledgerCost?.gpuSeconds) ? e.ledgerCost.gpuSeconds : 0;
        const tokens = Number.isFinite(e?.ledgerCost?.tokens) ? e.ledgerCost.tokens : 0;
        const usageIncomplete = e?.ledgerCost?.usageComplete === false;
        const costGap = typeof e?.ledgerCost?.costGap === 'string' ? e.ledgerCost.costGap : null;
        const registered = isRegistered(e?.code);
        const unexpected = !registered && !(e instanceof ApiError);
        const code = unexpected ? 'INTERNAL_BUG' : registered ? e.code : 'usage.bad-argument';
        const runId = code === 'INTERNAL_BUG' ? await reportError(e, route, id) : undefined;
        if (res.headersSent || res.destroyed) {
          if (id && (frames > 0 || gpuSeconds > 0 || tokens > 0 || usageIncomplete)) {
            const wallMs = Math.round(monotonicMs() - start);
            try {
              store.ledger(id, {
                step: route.id, ok: false, wallMs, gpuSeconds, tokens: 0, modelTokens: tokens, frames,
                ...(usageIncomplete ? { usageComplete: false, ...(costGap ? { costGap } : {}) } : {}),
              });
            } catch (error) {
              await reportError(error, route, id, 'LEDGER_WRITE_FAILED');
              if (route.id === 'review') work.recordLedgerWriteGap(id, { step: route.id, reviewId, frames, gpuSeconds });
            }
          }
          return;
        }
        status = runId ? 500 : e?.status ?? httpStatusOf(code);
        const exposeDetails = !runId && (status !== 500 || e instanceof ApiError);
        result = {
          ok: false, code, message: status === 500 ? '服务端处理失败' : e?.message,
          ...(exposeDetails ? { hint: e?.hint, data: e?.data, diagnostics: e?.diagnostics } : {}),
          ...(runId ? { data: { runId } } : {}),
          ...(frames > 0 ? { frames } : {}),
          ...(gpuSeconds > 0 ? { gpuSeconds, cost: { gpuSeconds } } : {}),
          ...(tokens > 0 ? { tokens } : {}),
          ...(usageIncomplete ? { usageComplete: false, ...(costGap ? { costGap } : {}) } : {}),
        };
      }
      const wallMs = Math.round(monotonicMs() - start);
      const opts = { ...result, cost: { ...result.cost, wallMs } };
      let env = result.ok === false ? fail(result.code, result.message, opts) : ok(opts);
      const limit = route?.tokens ?? 600;
      let pendingSpill = null;
      const spill = id ? full => {
        const bytes = JSON.stringify(full), digest = sha256(bytes), name = `response-${digest}.json`;
        pendingSpill = { file: store.workspace(id).resolve(`deliver/${name}`), bytes, digest };
        return { kind: 'response', url: artifactUrl(ROUTES, id, name) };
      } : undefined;
      env.cost.tokens = limit;
      env = fitEnvelope(env, limit, spill);
      if (estimateTokens(env) > limit) {
        const full = env.outputs.find(o => o.kind === 'response');
        const summary = {
          cost: env.cost, outputs: full ? [full] : [],
          data: env.data.job ? { job: env.data.job, status: env.data.status } : { truncated: true, ...(env.data.runId && { runId: env.data.runId }) },
        };
        env = env.ok ? ok(summary) : fail(env.error.code, env.error.code, summary);
        if (estimateTokens(env) > limit) env.outputs = [];
      }
      if (pendingSpill && env.outputs.some(o => o.kind === 'response')) await persistSpillFile(pendingSpill);
      env.cost.tokens = estimateTokens(env);
      env.cost.tokens = estimateTokens(env);
      if (id) {
        try {
          store.ledger(id, {
            step: route.id, ok: env.ok, wallMs, gpuSeconds: result.gpuSeconds ?? 0, tokens: env.cost.tokens, modelTokens: result.tokens ?? 0, frames: result.frames ?? 0,
            ...(result.usageComplete === false ? { usageComplete: false, ...(result.costGap ? { costGap: result.costGap } : {}) } : {}),
          });
        } catch (error) {
          await reportError(error, route, id, 'LEDGER_WRITE_FAILED');
          if (route.id === 'review' && ((result.frames ?? 0) > 0 || (result.gpuSeconds ?? 0) > 0 || result.usageComplete === false)) {
            work.recordLedgerWriteGap(id, { step: route.id, reviewId, frames: result.frames ?? 0, gpuSeconds: result.gpuSeconds ?? 0 });
          }
        }
      }
      if (shuttingDown && !res.headersSent) res.setHeader('connection', 'close');
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store' });
      res.end(JSON.stringify(env));
    } catch (err) {
      const runId = await reportError(err, route, id).catch(() => undefined);
      sendFallbackError(res, { runId, wallMs: Math.round(monotonicMs() - start), limit: route?.tokens ?? 600, shuttingDown, err });
    } finally {
      releaseBudgetLease?.();
    }
  });
  await new Promise((done, reject) => { server.once('error', reject); server.listen(port, host, done); });
  const address = server.address();
  url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  let closing = null;
  function close({ timeoutMs = stopLimit } = {}) {
    if (closing) return closing;
    // 在停止监听前同步关闭新作业准入，杜绝已接收请求体在等待期送达时偷渡入队
    shuttingDown = true;
    work.beginClosing();
    closing = (async () => {
      const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : stopLimit;
      const deadline = monotonicMs() + limit;
      const closed = new Promise((done) => {
        if (!server.listening) return done({ ok: true });
        server.close((err) => done(err ? { ok: false, error: err } : { ok: true }));
      });
      // 先停收新连接并释放空闲 keep-alive 连接，防止长连接拖死关停
      server.closeIdleConnections?.();
      const cancelRes = await work.cancelAll({ timeoutMs: Math.max(1, deadline - monotonicMs()) });
      // 在途作业与审片均已收尾或到点后断开全部残留连接
      server.closeAllConnections?.();
      let timer;
      const serverRes = await Promise.race([
        closed.then((r) => ({ ...r, timedOut: false })),
        new Promise((resolve) => {
          const arm = () => {
            const left = deadline - monotonicMs();
            if (left <= 0) return resolve({ ok: false, timedOut: true });
            timer = setTimeout(arm, Math.max(1, Math.ceil(left)));
          };
          arm();
        }),
      ]).finally(() => clearTimeout(timer));
      const complete = Boolean(cancelRes.complete && serverRes.ok && !serverRes.timedOut);
      const timedOut = Boolean(cancelRes.timedOut || serverRes.timedOut);
      const costGap = cancelRes.costGap ?? (serverRes.timedOut ? 'server-close-timeout' : !serverRes.ok ? 'server-close-failed' : null);
      return {
        ok: complete,
        complete,
        timedOut,
        costGap,
        usage: work.usageSummary({ complete, costGap }),
      };
    })();
    return closing;
  }
  return { server, url, port: address.port, close, usageSummary: (opts) => work.usageSummary(opts), deps: Object.freeze({ ...injectedDeps, dataDir }) };
}
