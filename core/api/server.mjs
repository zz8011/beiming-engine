// 北冥引擎 · v4 统一控制面 HTTP 服务器（单源 contract.mjs：8 正交动词 + 4 HTTP-Only 端点 + 5 扩展钩子）。
// 严守不变式：/probe 零落盘零 rev 增长；PUT /film 过 5 阶 PatchGuard 与 shots/<shotId>/* 不相交变基；/approvals 仅限人类。
// SPDX-License-Identifier: MIT
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWriteFile, atomicWriteJson, createLogger } from '../foundation/index.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { applyPatchTransaction } from '../kernel/patch-apply.mjs';
import { buildCapabilities, buildCapabilitiesRouter, canonicalBackendId } from './capabilities.mjs';
import { CONTRACT_VERB_NAMES, HTTP_ONLY_NAMES, RUN_ACTIONS, resolveRetiredRoute } from './contract.mjs';
import { attachEnvelope, fitEnvelope, formatToolErrorEnvelope, httpStatusFor, invalid, MAX_APPROVAL_FILE_BYTES, newRunId, notFound, trimRefusalKeep, wrapCoreError } from './errors-helper.mjs';
import { createCompiledIndex, createContentPackProvider, estimateTokens } from './index/index.mjs';
import { runPatchGuards } from './patch-guard.mjs';
import { casConflict, computeFilmDocDigest, digestHex64, FILM_DIGEST_PREFIX, isDigestHex64 } from './doc-digest.mjs';
import { compile as compileVerb, diff as diffVerb, inspect as inspectVerb } from './verbs.mjs';
import { wireValue } from './transport.mjs';
import { attachGracefulClose, authorizeRequest, createLifecycleDrain, hydrateSidecars, isAutomatedActor, latestSucceededJob, loadJob, rebaseDisjointOps, reconcileApprovalDecisionStatus, revConflict, safeDecodeURIComponent, saveJob, serveJailedFile, toFilmIr } from './server-helpers.mjs';

// 兼容再导出：既有调用方从 server.mjs 取用纯函数变基。
export { rebaseDisjointOps } from './server-helpers.mjs';

const DEFAULT_BODY_LIMIT = 4 * 1024 * 1024;
const DEFAULT_WORKBENCH_DIR = fileURLToPath(new URL('./workbench', import.meta.url));

// 没有装入实现的试渲与 run 动作必须明确失败：占位成功会让调用方以为已经出了画面或成片。
const unwired = (what, optName, at) => attachEnvelope(new CoreError({
  code: 'ENV_BACKEND_MISSING', path: at, received: null, expected: `启动控制面时传入 ${optName}`,
  message: `${what}没有可用的实现：启动这个控制面时没有传入 ${optName}，不会产出任何画面或文件。带渲染的入口是 beiming mcp connect；按目录出片的入口是 beiming film build films/<名字>。`,
}));

async function readJsonBody(req, res, limit) {
  const tooLarge = (size) => {
    req.pause();
    res.setHeader('connection', 'close');
    return invalid(`请求体不超过 ${limit} 字节`, '/body', size);
  };
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge(declared);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge(size);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) {
    throw attachEnvelope(new CoreError({ code: 'INVALID_JSON', path: '/body', received: error.message, expected: '合法 JSON 请求体' }));
  }
  if (!plainRecord(parsed)) throw invalid('JSON 请求体必须为普通对象', '/body', parsed);
  return parsed;
}

function sendJson(res, status, value, { wireOpts = {} } = {}) {
  const payload = `${JSON.stringify(wireValue(value, wireOpts))}\n`;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function makeApprovalRefusal(message, pathStr = '/approvals') {
  const err = attachEnvelope(new CoreError({ code: 'AUTH_SPEND_APPROVAL_REQUIRED', path: pathStr, expected: '由人类导演通过 POST /v1/films/:id/approvals/:aid 签署 approvals/spend-*.json', message }));
  err.refusalKeep = trimRefusalKeep({
    guard: 'human-only-approval-gate', capabilityId: 'unapproved-paid-cloud-aigc', offendingPath: pathStr.replace(/^\/+/, ''),
    readings: { humanOnly: true }, alternatives: ['由人类通过 POST /v1/films/:id/approvals/:aid 签署审批文件'],
  });
  return err;
}

export function createV4ControlPlane(opts = {}) {
  const films = new Map();
  const jobs = new Map();
  const runControllers = new Map();
  const openingIds = new Set();
  const hydrating = new Map();
  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir.trim() ? path.resolve(opts.dataDir) : null;
  const { track, flush } = createLifecycleDrain(dataDir, hydrating);
  const workbenchDir = opts.workbenchDir ? path.resolve(opts.workbenchDir) : DEFAULT_WORKBENCH_DIR;
  const defaultContentProvider = opts.contentProvider ?? createContentPackProvider();
  const effectivePackProviders = (() => {
    const base = opts.packProviders;
    const list = !base ? [] : (typeof base.list === 'function' ? base.list() : (Array.isArray(base) ? base : [base]));
    if (list.some((p) => p && p.id === defaultContentProvider.id)) return base;
    return [...list, defaultContentProvider];
  })();
  let cachedCaps = null;
  let cachedIndex = opts.compiledIndex ?? null;

  function getCapabilities() {
    if (typeof opts.capabilitiesProvider === 'function') return opts.capabilitiesProvider();
    if (!cachedCaps) {
      const contentPack = opts.contentPack !== undefined ? opts.contentPack : defaultContentProvider.info;
      cachedCaps = buildCapabilities({
        root: opts.root ?? null, env: opts.env ?? {}, backends: opts.backends ?? null,
        packs: opts.packs ?? null, plugins: opts.plugins ?? null, contentPack,
      });
    }
    return cachedCaps;
  }

  function getCompiledIndex() {
    if (!cachedIndex) {
      cachedIndex = createCompiledIndex({
        root: opts.root ?? null, capabilities: getCapabilities(), packProviders: effectivePackProviders,
        cards: opts.cards ? Object.entries(opts.cards).map(([id, def]) => ({ id, ...def })) : undefined,
      });
    }
    return cachedIndex;
  }

  function compileWorkspace(doc) {
    try { return { plan: compileVerb(toFilmIr(doc), { backendRegistry: opts.backends }) }; }
    catch (error) { return { plan: null, error: wrapCoreError(error, '/spec', '合法可编译的影片 spec').toJSON() }; }
  }

  const filmDirOf = (filmId) => (dataDir ? path.join(dataDir, 'films', filmId) : null); // 作品模块与成品都在这里
  const requireFilm = async (filmId) => {
    if (films.has(filmId)) return films.get(filmId);
    if (dataDir && typeof filmId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(filmId)) {
      // 冷启动并发水合去重：同一影片复用 in-flight Promise，并发 PUT 共享同一个 record 与同一条 _tx 串行队列，绝不各建一份。
      if (!hydrating.has(filmId)) {
        const pending = (async () => {
          const filmDir = path.join(dataDir, 'films', filmId);
          let payload = null;
          try { payload = JSON.parse(await fs.readFile(path.join(filmDir, 'film.json'), 'utf8')); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
          if (!plainRecord(payload) || !Number.isSafeInteger(payload.rev) || !plainRecord(payload.doc)) return null;
          const { approvals, events } = await hydrateSidecars(filmDir, filmId);
          const record = { id: filmId, rev: payload.rev, doc: payload.doc, plan: compileWorkspace(payload.doc).plan, history: [], historyBaseRev: payload.rev, approvals, events, sseClients: new Set(), probeInFlight: new Map(), ledger: { probes: 0, commits: 0, runs: 0 } };
          films.set(filmId, record);
          return record;
        })().finally(() => hydrating.delete(filmId));
        hydrating.set(filmId, pending);
      }
      const record = await hydrating.get(filmId);
      if (record) return record;
    }
    throw notFound(`影片工作区不存在: ${filmId}`, `/films/${filmId}`, filmId);
  };

  async function emitEvent(filmId, type, payload = {}) {
    const film = films.get(filmId);
    if (!film) return null;
    // 水合回填的事件序列可能有缺号：取 length 与末条 seq 的较大者续号，新 seq 绝不复用落盘旧 ID。
    const seq = Math.max(film.events.length, film.events.at(-1)?.seq ?? 0) + 1;
    const evt = { format: 'workbench/events/1.0', seq, type, filmId, timestamp: new Date().toISOString(), payload };
    film.events.push(evt);
    if (dataDir) {
      const logPath = path.join(dataDir, 'films', filmId, 'events.ndjson');
      await track(fs.mkdir(path.dirname(logPath), { recursive: true }).then(() => fs.appendFile(logPath, `${JSON.stringify(evt)}\n`, 'utf8')));
    }
    const frame = `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const client of film.sseClients) if (client.headersSent && !client.destroyed && !client.writableEnded) client.write(frame);
    return evt;
  }

  async function runPolicyHook(ctx, principal = null) {
    if (typeof opts.policyHook === 'function') {
      const res = await opts.policyHook(principal ? { ...ctx, principal } : ctx);
      if (res === false || (plainRecord(res) && (res.ok === false || res.allowed === false))) throw attachEnvelope(new CoreError({ code: 'AUTH_SCOPE_DENIED', path: `/policy/${ctx.verb}`, expected: 'policyHook 允许执行' }));
    }
  }

  async function capabilities({ view = 'full' } = {}) {
    const caps = getCapabilities();
    return view === 'router' ? buildCapabilitiesRouter(caps) : caps;
  }

  async function indexSearch(body = {}) {
    const idx = getCompiledIndex();
    if (typeof idx.ready === 'function') await idx.ready();
    const constraints = plainRecord(body.constraints) ? body.constraints : {};
    let backends = Array.isArray(constraints.backends) ? constraints.backends : undefined;
    if (constraints.renderMode !== undefined) {
      const requested = backends?.length ? new Set(backends.map(canonicalBackendId)) : null;
      backends = getCapabilities().backends.filter((b) => b.renderMode === constraints.renderMode && (!requested || requested.has(b.id))).map((b) => b.id);
      // 空数组在 BM25 中表示无筛选；交集为空时直接返回零命中。
      if (!backends.length) {
        const empty = { totalMatches: 0, items: [], relaxedHints: [], tokenEstimate: 0 };
        empty.tokenEstimate = estimateTokens(empty);
        return empty;
      }
    }
    return idx.search(body.q ?? body.query ?? '', {
      ...(Array.isArray(body.namespaces) ? { ns: body.namespaces } : {}),
      ...(body.ns !== undefined ? { ns: body.ns } : {}),
      ...(backends ? { backends } : {}),
      ...(constraints.costBand ? { costBand: constraints.costBand } : {}),
      ...(Number.isSafeInteger(body.limit) ? { limit: body.limit } : {}),
    });
  }

  async function indexGet(id, { sections } = {}) {
    const idx = getCompiledIndex();
    if (typeof idx.ready === 'function') await idx.ready();
    const item = idx.get(id, { sections });
    if (!item) throw notFound(`索引条目不存在: ${id}`, `/index/item/${id}`, id);
    return item;
  }

  async function compileOpen(body = {}, principal = null) {
    await runPolicyHook({ verb: 'compile', op: 'open', body }, principal);
    const id = typeof body.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.id) ? body.id : `f_${randomBytes(4).toString('hex')}`;
    let existsOnDisk = false;
    if (dataDir) {
      try { await fs.access(path.join(dataDir, 'films', id, 'film.json')); existsOnDisk = true; } catch (err) { if (err?.code !== 'ENOENT') throw err; }
    }
    if (films.has(id) || openingIds.has(id) || existsOnDisk) {
      const err = attachEnvelope(new CoreError({ code: 'CONFLICT_REV', path: `/films/${id}`, received: id, expected: '影片工作区尚不存在', message: `影片工作区已存在: ${id}` }));
      err.code = 'CONFLICT_FILM_EXISTS'; err.httpStatus = 409; err.exitCode = 5; err.legacyCode = 'busy.film-exists';
      throw err;
    }
    // 显式 spec/film 必须是普通对象：非对象值不得静默退回默认影片放行 201。
    const specKey = body.spec != null ? 'spec' : (body.film != null ? 'film' : null);
    if (specKey && !plainRecord(body[specKey])) throw invalid(`显式传入的 body.${specKey} 必须是普通对象`, `/${specKey}`, body[specKey]);
    const doc = specKey ? structuredClone(body[specKey]) : {
      irVersion: '1.0', id, seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 },
      shots: [{ id: 's01', in: 0, out: 24, backend: 'beiming-webgpu', module: 's01.mjs', colorRef: 'srgb', cards: [] }],
    };
    if (!doc.id) doc.id = id;
    // 5 阶 PatchGuard 是开工作区的硬校验门：初始 doc 同样过付费云审批门与 Layer-A，绝不靠后续 commit 补救。
    // server 特权位仅此一处由服务端自持：开工作区即初始化 predicates.base，prevDoc 为空无可比对。
    const guardRes = runPatchGuards({}, doc, [], { cards: opts.cards, capabilities: getCapabilities(), availableAssets: opts.availableAssets, assetMeta: opts.assetMeta, server: true, tokenLimit: opts.envelopeTokenLimit });
    if (!guardRes.ok) throw guardRes.error;
    // 编译就绪 ≠ 文档合法（在建影片、cards/predicates 等非 FilmIR 字段、canonical 后端未入编译注册表均可编译失败），
    // 故编译不作硬门；默认建片与磁盘水合共用同一套 compileWorkspace，保证 film.plan.lockHash 跨重启一致；
    // 显式 spec 编译失败绝不静默丢弃，结构化回传 compile.ok=false + error。
    const { plan, error: compileFault } = compileWorkspace(doc);
    const record = {
      id, rev: 1, doc, plan, history: [], historyBaseRev: 0, approvals: new Map(), events: [],
      sseClients: new Set(), probeInFlight: new Map(), ledger: { probes: 0, commits: 0, runs: 0 },
    };
    openingIds.add(id);
    try {
      if (dataDir) await atomicWriteJson(path.join(dataDir, 'films', id, 'film.json'), { rev: 1, doc }, { mkdir: true });
      films.set(id, record);
    } finally {
      openingIds.delete(id);
    }
    await emitEvent(id, 'film.rev.bumped', { prevRev: 0, rev: 1, ops: [], touchedShots: [], actor: 'compile.open' });
    return { ok: true, film: id, filmId: id, rev: 1, doc, ...(plan ? { lockHash: plan.lockHash } : {}), ...(specKey && compileFault ? { compile: { ok: false, error: compileFault } } : {}) };
  }

  async function compileRead(filmId, { view = 'film' } = {}) {
    const film = await requireFilm(filmId);
    if (view === 'lock') return { ok: true, filmId, rev: film.rev, lockHash: film.plan?.lockHash ?? null };
    if (view === 'explain') return { ok: true, filmId, rev: film.rev, shots: (film.doc.shots ?? []).map((s) => ({ id: s.id, backend: s.backend ?? s.source, cards: s.cards ?? [] })) };
    if (view === 'files') return { ok: true, filmId, rev: film.rev, files: ['film.json', 'events.ndjson'] };
    return { ok: true, filmId, rev: film.rev, doc: film.doc, docDigest: computeFilmDocDigest(film.doc) };
  }

  async function compileDryRun(filmId, body = {}) {
    const film = await requireFilm(filmId);
    const ops = Array.isArray(body.ops) ? body.ops : [];
    const applied = ops.length ? applyPatchTransaction(film.doc, ops) : { doc: structuredClone(body.film ?? film.doc), dirty: { shotIds: [], trackIds: [], global: false } };
    const guardRes = runPatchGuards(film.doc, applied.doc, ops, { cards: opts.cards, capabilities: getCapabilities(), availableAssets: opts.availableAssets, assetMeta: opts.assetMeta, spendApproval: film.approvals.get('spend'), tokenLimit: opts.envelopeTokenLimit });
    if (!guardRes.ok) throw guardRes.error;
    return { ok: true, dryRun: true, filmId, rev: film.rev, dirty: applied.dirty, doc: applied.doc };
  }

  // POST /v1/films/:id/probe — 单飞、零磁盘写入、rev 严格 0 增长
  async function probe(filmId, body = {}) {
    const film = await requireFilm(filmId);
    if (typeof opts.probeRenderer !== 'function') throw unwired('试渲（probe）', 'probeRenderer', '/probe');
    const shotId = typeof body.shotId === 'string' && body.shotId ? body.shotId : (film.doc.shots?.[0]?.id ?? 's01');
    film.probeInFlight.get(shotId)?.abort();
    const ac = new AbortController();
    film.probeInFlight.set(shotId, ac);
    const started = performance.now();
    try {
      const ops = Array.isArray(body.ops) ? body.ops : [], rev = film.rev;
      const previewDoc = ops.length ? applyPatchTransaction(film.doc, ops).doc : film.doc;
      const rendered = await opts.probeRenderer({ filmId, filmDir: filmDirOf(filmId), shotId, channel: body.channel ?? 'beauty', frame: body.frame ?? 0, tier: body.tier ?? 'proxy', maxWidth: body.maxWidth ?? 960, doc: previewDoc, signal: ac.signal });
      const { meta: probeMeta, ...previewRest } = plainRecord(rendered) && plainRecord(rendered.meta) ? rendered : { meta: null };
      film.ledger.probes += 1;
      return {
        format: 'probe/0.1', ok: true, overlayId: body.overlayId ?? `ovl_${randomBytes(3).toString('hex')}`,
        filmId, baseRev: body.baseRev ?? rev, rev, shotId, frame: body.frame ?? 0, tier: body.tier ?? 'proxy',
        meta: { ...(probeMeta ?? {}), format: 'meta/0.1', rev, transient: true, diskWrites: 0 },
        receipt: { format: 'shot-render-receipt/1.0', shotId, rev, timingMs: { wallTotalMs: Number((performance.now() - started).toFixed(2)) } },
        preview: probeMeta ? previewRest : rendered,
      };
    } finally {
      if (film.probeInFlight.get(shotId) === ac) film.probeInFlight.delete(shotId);
    }
  }

  // PUT /v1/films/:id/film — per-film 串行事务：CAS/rev 检查 + 5 阶 PatchGuard + 不相交变基 + 先落盘后发布
  async function commitFilm(filmId, body = {}, principal = null) {
    await runPolicyHook({ verb: 'diff', op: 'commit', filmId, body }, principal);
    const film = await requireFilm(filmId);
    const tx = async () => {
      const ops = Array.isArray(body.ops) ? body.ops : [];
      const fullReplace = ops.length === 0 && plainRecord(body.film);
      // CAS 校验全部先于变基/守卫/落盘：任何冲突都零 rev 增长、零事件、零磁盘写。
      const actualDigest = computeFilmDocDigest(film.doc).slice(FILM_DIGEST_PREFIX.length);
      if (Object.hasOwn(body, 'expectedRev') && !Number.isSafeInteger(body.expectedRev)) throw casConflict('expectedRev', '>=1 的安全整数', body.expectedRev);
      if (Object.hasOwn(body, 'baseRev') && !Number.isSafeInteger(body.baseRev)) throw casConflict('baseRev', '>=1 的安全整数', body.baseRev);
      if (Object.hasOwn(body, 'expectedDigest') && !isDigestHex64(body.expectedDigest)) throw casConflict('expectedDigest', '64 位十六进制摘要', body.expectedDigest);
      const baseRev = Number.isSafeInteger(body.baseRev) ? body.baseRev : (Number.isSafeInteger(body.rev) ? body.rev : film.rev);
      let rebased = false;
      // 显式基线指向未来版本（baseRev > film.rev）过去被静默接受：按非法基线拒绝。
      if (baseRev > film.rev) throw casConflict('baseRev', film.rev, baseRev);
      // expectedRev 严格模式：必须正好等于当前 rev，不做不相交变基；expectedDigest 可叠加。
      if (Object.hasOwn(body, 'expectedRev')) {
        if (body.expectedRev !== film.rev) throw casConflict('expectedRev', film.rev, body.expectedRev);
        if (Object.hasOwn(body, 'expectedDigest') && digestHex64(body.expectedDigest).toLowerCase() !== actualDigest) throw casConflict('expectedDigest', actualDigest, body.expectedDigest);
      } else if (Object.hasOwn(body, 'expectedDigest') && digestHex64(body.expectedDigest).toLowerCase() !== actualDigest) {
        // expectedDigest 单独使用时同样严格：摘要对不上说明客户端基线已漂移。
        throw casConflict('expectedDigest', actualDigest, body.expectedDigest);
      }
      if (baseRev < film.rev) {
        if (fullReplace) throw revConflict(baseRev, film.rev, ['/']);
        const rebase = rebaseDisjointOps({ baseRev, latestRev: film.rev, shotId: body.shotId ?? null, ops, history: film.history, doc: film.doc, historyBaseRev: film.historyBaseRev ?? 0 });
        if (!rebase.ok) throw revConflict(baseRev, film.rev, rebase.changed, rebase.shotDeleted);
        rebased = rebase.rebased;
      }
      const applied = ops.length ? applyPatchTransaction(film.doc, ops) : { doc: fullReplace ? structuredClone(body.film) : film.doc, dirty: { shotIds: [], trackIds: [], global: fullReplace } };
      const guardRes = runPatchGuards(film.doc, applied.doc, ops, { cards: opts.cards, capabilities: getCapabilities(), availableAssets: opts.availableAssets, assetMeta: opts.assetMeta, spendApproval: film.approvals.get('spend'), server: false, tokenLimit: opts.envelopeTokenLimit });
      if (!guardRes.ok) throw guardRes.error;
      const prevRev = film.rev;
      const nextRev = prevRev + 1;
      const historyOps = fullReplace ? [{ op: 'set', path: '' }] : ops;
      if (dataDir) await atomicWriteJson(path.join(dataDir, 'films', filmId, 'film.json'), { rev: nextRev, doc: applied.doc }, { mkdir: true });
      const compiled = compileWorkspace(applied.doc);
      film.plan = compiled.plan;
      film.rev = nextRev;
      film.doc = applied.doc;
      film.history.push({ rev: nextRev, ops: structuredClone(historyOps) });
      film.ledger.commits += 1;
      await emitEvent(filmId, 'film.rev.bumped', { prevRev, rev: nextRev, ops, touchedShots: applied.dirty.shotIds, rebased, actor: body.actor ?? 'client' });
      return { ok: true, filmId, prevRev, rev: nextRev, rebased, dirty: applied.dirty, doc: film.doc, docDigest: computeFilmDocDigest(film.doc), ...(compiled.error ? { compile: { ok: false, error: compiled.error } } : {}) };
    };
    film._tx = (film._tx ?? Promise.resolve()).then(tx, tx);
    return track(film._tx);
  }

  async function diffFilms(filmId, body = {}) {
    if (body.runA && body.runB) return diffVerb(body.runA, body.runB);
    const film = await requireFilm(filmId);
    return { ok: true, filmId, rev: film.rev, historyCount: film.history.length, fromRev: body.fromRev ?? Math.max(1, film.rev - 1), toRev: body.toRev ?? film.rev };
  }

  async function runAction(filmId, body = {}, principal = null) {
    const action = body.action;
    const retired = resolveRetiredRoute(action);
    if (retired?.forbiddenApproval) throw makeApprovalRefusal(retired.migrationHint, '/action');
    if (typeof action !== 'string' || !RUN_ACTIONS.includes(action)) throw invalid(`允许的动作：${RUN_ACTIONS.join(', ')}`, '/action', action);
    await runPolicyHook({ verb: 'run', action, filmId, body }, principal);
    const film = await requireFilm(filmId);
    if (typeof opts.runHandler !== 'function') throw unwired(`run 动作「${action}」`, 'runHandler', '/action');
    if (opts.runActions?.includes(action) === false) throw attachEnvelope(new CoreError({ code: 'ENV_BACKEND_MISSING', path: '/action', received: action, expected: `已接通的动作：${opts.runActions.join('、')}`, message: `run 动作「${action}」还没有接到实现，不会产出任何结果；目前接通的只有 ${opts.runActions.join('、')}。` }));
    const jobId = `j_${randomBytes(4).toString('hex')}`;
    const job = { id: jobId, filmId, action, rev: film.rev, tier: body.tier ?? 'draft', status: 'running', stage: action, createdAt: new Date().toISOString(), result: null, error: null };
    const controller = new AbortController();
    runControllers.set(jobId, controller);
    jobs.set(jobId, job);
    film.ledger.runs += 1;
    const response = () => ({ ok: true, jobId, status: job.status, action, ...(job.status === 'succeeded' ? { result: job.result } : {}) });
    const execute = async () => {
      try {
        await saveJob(dataDir, job);
        await emitEvent(filmId, 'job.state', { jobId, action, status: 'running' });
        if (controller.signal.aborted) return response();
        const output = await opts.runHandler({ filmId, film, filmDir: filmDirOf(filmId), jobId, action, body, signal: controller.signal });
        if (controller.signal.aborted) return response();
        job.status = 'succeeded';
        job.result = output;
        await saveJob(dataDir, job);
        await emitEvent(filmId, 'job.state', { jobId, action, status: 'succeeded' });
        if ((action === 'verify' || action === 'review') && typeof opts.criticHook === 'function') {
          const verdict = await opts.criticHook(output, { filmId, jobId, action, film });
          if (verdict) await emitEvent(filmId, 'qa.verdict', verdict);
        }
        return response();
      } catch (error) {
        if (controller.signal.aborted) return response();
        job.status = 'failed';
        job.error = error?.message ?? String(error);
        await saveJob(dataDir, job);
        await emitEvent(filmId, 'job.state', { jobId, action, status: 'failed', error: job.error });
        throw error;
      } finally { runControllers.delete(jobId); }
    };
    const completion = track(execute());
    if (body.wait !== 0) return completion;
    void completion.catch((error) => (opts.logger ?? createLogger({ stage: 'v4-run', sink: opts.logSink })).error(error, { jobId }));
    return response();
  }

  async function inspectFilm(filmId, body = {}) {
    const kind = body.kind ?? 'metrics';
    if (!filmId && body.target) return inspectVerb(body.target, body);
    const film = await requireFilm(filmId);
    const done = kind === 'metrics' ? await latestSucceededJob(dataDir, jobs, filmId, 'render') : null; // 最近一次出成的片
    const report = kind === 'ledger'
      ? { ok: true, kind, filmId, rev: film.rev, ledger: { ...film.ledger } }
      : (kind === 'layer-a'
        ? (() => { const g = runPatchGuards(film.doc, film.doc, [], { cards: opts.cards, capabilities: getCapabilities(), availableAssets: opts.availableAssets, assetMeta: opts.assetMeta, spendApproval: film.approvals.get('spend') }); return { ok: g.ok, kind, filmId, rev: film.rev, diagnostics: g.ok ? [] : [g.error.toJSON()] }; })()
        : { ok: true, kind, filmId, rev: film.rev, shotCount: film.doc.shots?.length ?? 0, frames: film.doc.output?.frames ?? film.doc.output?.frameCount ?? 0, render: done ? { jobId: done.id, startedAt: done.createdAt, current: done.rev === film.rev && (done.result?.lockHash == null || done.result.lockHash === film.plan?.lockHash), ...done.result } : null });
    if (typeof opts.criticHook === 'function') {
      const verdict = await opts.criticHook(report, { filmId, kind, film });
      if (verdict) { report.verdict = verdict; await emitEvent(filmId, 'qa.verdict', verdict); }
    }
    return report;
  }

  const findJob = async (jobId) => {
    const job = jobs.get(jobId) ?? await loadJob(dataDir, jobId);
    if (!job) throw notFound(`作业不存在: ${jobId}`, `/jobs/${jobId}`, jobId);
    return jobs.get(jobId) ?? jobs.set(jobId, job).get(jobId); // 读盘期间别人先放进了内存就用那一份
  };
  // 保留公开 SDK 同步签名：内存作业同步返回、缺失同步抛 NOT_FOUND；跨重启读盘查询走异步 getJobAsync。
  function getJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) throw notFound(`作业不存在: ${jobId}`, `/jobs/${jobId}`, jobId);
    return { ok: true, job };
  }
  const getJobAsync = async (jobId) => ({ ok: true, job: await findJob(jobId) });

  async function cancelJob(jobId) {
    const job = await findJob(jobId);
    // 终态（succeeded / failed / cancelled）不改写，避免抹掉成片或覆盖既有终态。
    if (job.status !== 'running') return { ok: true, jobId, status: job.status };
    job.status = 'cancelled';
    runControllers.get(jobId)?.abort();
    // 显式落盘与事件广播解耦：即使影片尚未水合（emitEvent 返回 null），取消状态也在回执前可靠写盘。
    await saveJob(dataDir, job);
    await emitEvent(job.filmId, 'job.state', { jobId, action: job.action, status: 'cancelled' });
    return { ok: true, jobId, status: 'cancelled' };
  }

  // POST /v1/films/:id/approvals/:aid — Human-Only D08 / #518 审批闸门
  async function recordApproval(filmId, aid, body = {}, { actorHeader = '', principal = null } = {}) {
    // 审批闸门最先校验已认证 principal（actor 与 role 任一命中自动化身份即拒），其次才是调用方自报的头/体字段；命中一律 403，绝不落盘或签发 signedBy:'human'。
    const refusal = () => makeApprovalRefusal('禁止自动化代理自签审批，请由人类导演签署', `/films/${filmId}/approvals/${aid}`);
    if (isAutomatedActor(principal?.actor) || isAutomatedActor(principal?.role)) throw refusal();
    const film = await requireFilm(filmId);
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(aid)) throw invalid('合法审批 ID', '/aid', aid);
    const signedByRaw = typeof body.signedBy === 'string' ? body.signedBy.trim() : '';
    const reviewerRaw = typeof body.reviewer === 'string' ? body.reviewer.trim() : '';
    if ([actorHeader, String(body.actor ?? ''), signedByRaw, reviewerRaw].some(isAutomatedActor)) throw refusal();
    const decision = body.decision === undefined ? 'approve' : body.decision;
    if (decision !== 'approve' && decision !== 'reject') throw invalid('decision 只能为 approve 或 reject', `/films/${filmId}/approvals/${aid}/decision`, decision);
    const kind = typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'spend';
    const reviewer = reviewerRaw || (signedByRaw && signedByRaw.toLowerCase() !== 'human' ? signedByRaw : '');
    const quoteRaw = typeof body.quote === 'string' && body.quote.trim() ? body.quote.trim() : (typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : '');
    const quote = quoteRaw || (body.humanConfirmed === true && reviewer ? `${decision} ${kind} by ${reviewer}` : '');
    if (!quote || !reviewer) throw invalid('人类审批必须包含 quote/reason 与 reviewer/signedBy 字段', `/films/${filmId}/approvals/${aid}`, body);
    const status = decision === 'reject' ? 'rejected' : 'approved';
    const maxCostUsd = Number.isFinite(body.maxCostUsd) ? body.maxCostUsd : (Number.isFinite(body.estCostUsd) ? body.estCostUsd : null);
    const record = { approvalId: aid, filmId, kind, decision, status, quote, reviewer, source: typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'workbench-human', maxCostUsd, signedBy: 'human', signedAt: new Date().toISOString(), ...(principal ? { principal } : {}) };
    // 64 KiB 上限按 UTF-8 字节计，钩子前 / toJSON 反解前 / 反解对账后各验一次：任一次超限都在落盘、写内存、发事件之前 Fail-Closed
    const withinLimit = (text) => { const bytes = Buffer.byteLength(text, 'utf8'); if (bytes > MAX_APPROVAL_FILE_BYTES) throw invalid(`审批记录序列化体积不超过 ${MAX_APPROVAL_FILE_BYTES} 字节`, `/films/${filmId}/approvals/${aid}`, bytes); return text; };
    withinLimit(`${JSON.stringify(record, null, 2)}\n`);
    const hookResult = typeof opts.approvalHook === 'function' ? await opts.approvalHook({ filmId, aid, record, film, principal }) : null;
    // 钩子改写后先对账 decision ↔ status，再校验体积、落盘与发事件：内存、磁盘、事件三处取同一份规范化值。
    reconcileApprovalDecisionStatus(record, decision);
    const finalJson = JSON.stringify(record, null, 2);
    if (typeof finalJson !== 'string') throw new TypeError('审批记录必须能序列化成 JSON 值');
    const finalSerialized = withinLimit(`${finalJson}\n`);
    // 钩子可给 record 挂 toJSON：序列化产物先验后写，undefined / 非对象一律落盘前 Fail-Closed，不覆盖同 aid 已有审批文件
    const approval = JSON.parse(finalSerialized);
    if (!plainRecord(approval)) throw new TypeError('审批记录必须序列化为 JSON 对象');
    // Post-Serialization Approval Reconciliation：反解出的 approval 没经过上面的对账（toJSON 可另给一份 decision / status），以序列化前的 record.decision
    // 为基准再对账一次：只改其一同步另一方、词表外 Fail-Closed；再用对账后的 approval 重新序列化并复检体积，磁盘、内存、事件与响应只取这一份
    reconcileApprovalDecisionStatus(approval, record.decision);
    const approvalSerialized = withinLimit(`${JSON.stringify(approval, null, 2)}\n`);
    if (dataDir) await atomicWriteFile(path.join(dataDir, 'films', filmId, 'approvals', `spend-${aid}.json`), approvalSerialized, { mkdir: true });
    if (approval.decision === 'reject') film.approvals.delete(approval.kind);
    else film.approvals.set(approval.kind, approval);
    await emitEvent(filmId, 'approval.resolved', {
      approvalId: approval.approvalId, kind: approval.kind, decision: approval.decision,
      status: approval.status, signedBy: approval.signedBy, reviewer: approval.reviewer,
    });
    return { ok: true, approval, ...(hookResult ? { hookResult } : {}) };
  }

  return Object.freeze({
    films, jobs, workbenchDir, dataDir, requireFilm, capabilities, indexSearch, indexGet,
    compileOpen, compileRead, compileDryRun, probe, commitFilm, diffFilms, runAction,
    inspectFilm, getJob, getJobAsync, cancelJob, recordApproval, emitEvent, flush,
  });
}

export function createV4HttpHandler(opts = {}) {
  const logger = opts.logger ?? createLogger({ stage: 'v4-http', sink: opts.logSink });
  const plane = opts.controlPlane ?? createV4ControlPlane(opts);
  const bodyLimit = opts.bodyLimit ?? DEFAULT_BODY_LIMIT;

  return async function v4Handler(req, res) {
    const runId = newRunId();
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = (req.method ?? 'GET').toUpperCase();
      // 每请求上下文：authorizeRequest 返回的 principal 归一化后挂入 ctx，随 runPolicyHook / recordApproval 完整透传，缺失/伪造即 Fail-Closed。
      const ctx = { principal: null };
      const auth = async (name, authLevel) => {
        const decision = await authorizeRequest(req, { name, auth: authLevel, method, pathname }, opts);
        ctx.principal = decision.principal;
        return decision.principal;
      };

      if (pathname.startsWith('/pull-lease/v0.1') && typeof opts.pullLeaseHandler === 'function') return await opts.pullLeaseHandler(req, res);
      if (method === 'GET' && pathname === '/v1/health') return sendJson(res, 200, { ok: true, version: '4.0.0', verbs: CONTRACT_VERB_NAMES, httpOnly: HTTP_ONLY_NAMES });
      if (method === 'GET' && pathname === '/workbench') { res.writeHead(308, { location: `/workbench/${url.search}`, 'cache-control': 'no-store' }); return res.end(); }
      if (method === 'GET' && pathname.startsWith('/workbench/')) {
        await auth('workbench-ui', 'loopback');
        const rel = pathname === '/workbench/' ? ['index.html'] : pathname.slice('/workbench/'.length).split('/').map(safeDecodeURIComponent);
        return await serveJailedFile(res, plane.workbenchDir, rel);
      }
      if (method === 'GET' && pathname === '/v1/capabilities') { await auth('capabilities', 'account'); return sendJson(res, 200, await plane.capabilities({ view: url.searchParams.get('view') ?? 'full' })); }
      if (method === 'POST' && pathname === '/v1/index/search') { await auth('index', 'account'); return sendJson(res, 200, await plane.indexSearch(await readJsonBody(req, res, bodyLimit))); }
      if (method === 'POST' && pathname === '/v1/films') { const principal = await auth('compile', 'workspace'); return sendJson(res, 201, await plane.compileOpen(await readJsonBody(req, res, bodyLimit), principal)); }

      let m;
      if (method === 'GET' && (m = /^\/v1\/index\/item\/([^/]+)$/.exec(pathname))) {
        await auth('index', 'account');
        const sections = url.searchParams.get('sections') ? url.searchParams.get('sections').split(',') : undefined;
        return sendJson(res, 200, await plane.indexGet(safeDecodeURIComponent(m[1]), { sections }));
      }
      if (method === 'GET' && (m = /^\/v1\/films\/([^/]+)$/.exec(pathname))) {
        await auth('compile', 'workspace');
        return sendJson(res, 200, await plane.compileRead(safeDecodeURIComponent(m[1]), { view: url.searchParams.get('view') ?? 'film' }));
      }
      if (method === 'PUT' && (m = /^\/v1\/films\/([^/]+)\/film$/.exec(pathname))) {
        const principal = await auth('diff', 'workspace');
        const filmId = safeDecodeURIComponent(m[1]), body = await readJsonBody(req, res, bodyLimit);
        return sendJson(res, 200, url.searchParams.get('dryRun') === 'true' ? await plane.compileDryRun(filmId, body) : await plane.commitFilm(filmId, body, principal));
      }
      if (method === 'POST' && (m = /^\/v1\/films\/([^/]+)\/(probe|run|observe|diff)$/.exec(pathname))) {
        const [, rawId, sub] = m;
        const filmId = safeDecodeURIComponent(rawId);
        const principal = await auth(sub === 'observe' ? 'inspect' : sub, 'workspace');
        const body = await readJsonBody(req, res, bodyLimit);
        const out = sub === 'probe' ? await plane.probe(filmId, body) : (sub === 'run' ? await plane.runAction(filmId, body, principal) : (sub === 'observe' ? await plane.inspectFilm(filmId, body) : await plane.diffFilms(filmId, body)));
        return sendJson(res, 200, out);
      }
      if (method === 'GET' && (m = /^\/v1\/films\/([^/]+)\/ledger$/.exec(pathname))) {
        await auth('inspect', 'workspace');
        return sendJson(res, 200, await plane.inspectFilm(safeDecodeURIComponent(m[1]), { kind: 'ledger' }));
      }
      if (method === 'POST' && (m = /^\/v1\/films\/([^/]+)\/approvals\/([^/]+)$/.exec(pathname))) {
        const principal = await auth('film-approval', 'workspace');
        return sendJson(res, 200, await plane.recordApproval(safeDecodeURIComponent(m[1]), safeDecodeURIComponent(m[2]), await readJsonBody(req, res, bodyLimit), { actorHeader: String(req.headers['x-beiming-actor'] ?? ''), principal }));
      }
      if (method === 'GET' && (m = /^\/v1\/films\/([^/]+)\/artifacts\/(.+)$/.exec(pathname))) {
        await auth('film-artifacts', 'workspace');
        const filmId = safeDecodeURIComponent(m[1]);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(filmId)) throw invalid('合法影片 ID（/^[A-Za-z0-9_-]{1,64}$/）', '/films/:id/artifacts/:name', filmId);
        await plane.requireFilm(filmId);
        // per-film artRoot：jail 只到本影片产物目录，film_a 内 symlink 指向 ../film_b 时 realpath 必然越出 artRoot -> 400。
        const artRoot = opts.artifactsDir ? path.resolve(opts.artifactsDir, filmId) : (plane.dataDir ? path.join(plane.dataDir, 'films', filmId, 'artifacts') : null);
        if (!artRoot) throw notFound('未配置产物存储目录', pathname, filmId);
        // 影片目录 / artifacts 目录自身不得是 symlink：否则 realpath 会把整个 jail 挪到别的目录（含兄弟工作区）。
        const artBase = opts.artifactsDir ? path.resolve(opts.artifactsDir) : path.join(plane.dataDir, 'films');
        const [baseReal, rootReal] = await Promise.all([artBase, artRoot].map((dir) => fs.realpath(dir).catch(() => null)));
        if (rootReal !== null && (baseReal === null || rootReal !== path.join(baseReal, filmId, ...(opts.artifactsDir ? [] : ['artifacts'])))) throw invalid('影片产物目录不得为符号链接', '/path', filmId);
        return await serveJailedFile(res, artRoot, m[2].split('/').map(safeDecodeURIComponent));
      }
      if (method === 'GET' && (m = /^\/v1\/films\/([^/]+)\/events$/.exec(pathname))) {
        await auth('film-events', 'workspace');
        const filmId = safeDecodeURIComponent(m[1]);
        const film = await plane.requireFilm(filmId);
        const since = Math.max(0, Number(req.headers['last-event-id'] ?? url.searchParams.get('since') ?? 0) || 0);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        for (const evt of film.events) if (evt.seq > since) res.write(`id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        if (url.searchParams.get('once') === 'true') return res.end();
        film.sseClients.add(res);
        req.on('close', () => film.sseClients.delete(res));
        return;
      }
      if ((method === 'GET' || method === 'DELETE') && (m = /^\/v1\/jobs\/([^/]+)$/.exec(pathname))) {
        await auth('job', 'job');
        const jobId = safeDecodeURIComponent(m[1]);
        const readJob = typeof plane.getJobAsync === 'function' ? plane.getJobAsync : plane.getJob;
        return sendJson(res, 200, method === 'DELETE' ? await plane.cancelJob(jobId) : await readJob(jobId));
      }
      throw notFound(`未知路由：${method} ${pathname}`, pathname, `${method} ${pathname}`);
    } catch (error) {
      const core = wrapCoreError(error, '/http', '请求成功完成');
      logger.error(core, { runId, code: core.code });
      if (res.headersSent) { res.end(); return; }
      let envelope = formatToolErrorEnvelope(runId, core);
      if (Number.isFinite(opts.envelopeTokenLimit)) envelope = fitEnvelope(envelope, opts.envelopeTokenLimit);
      return sendJson(res, httpStatusFor(core), envelope);
    }
  };
}

export function createV4HttpServer(opts = {}) {
  const controlPlane = opts.controlPlane ?? createV4ControlPlane(opts);
  const server = http.createServer(createV4HttpHandler({ ...opts, controlPlane }));
  server.controlPlane = controlPlane;
  return attachGracefulClose(server, controlPlane);
}
