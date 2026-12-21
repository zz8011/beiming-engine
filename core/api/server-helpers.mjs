// 北冥引擎 · core/api 服务器纯工具：路径/principal 规整、不相交变基、jailed-path 沙箱、鉴权与安全解码，供 server.mjs 复用。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { atomicWriteJson } from '../foundation/index.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { attachEnvelope, invalid, notFound, trimRefusalKeep } from './errors-helper.mjs';

export const MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav',
  '.exr': 'application/octet-stream',
});

/** 八动词的影片文档 → FilmIR：空的 cards 去掉；带内容的卡片目前没有后端执行，明确拒绝，不出一张和文档对不上的图。 */
export function toFilmIr(doc) {
  if (!plainRecord(doc) || !Array.isArray(doc.shots)) return doc;
  return {
    ...doc,
    shots: doc.shots.map((shot, i) => {
      if (!plainRecord(shot) || !Object.hasOwn(shot, 'cards')) return shot;
      const { cards, ...rest } = shot;
      if (Array.isArray(cards) && cards.length === 0) return rest;
      const message = `镜头 ${shot.id ?? i} 带了卡片，目前的后端只按 module 出帧、不执行卡片：把画面写进作品模块，并清空这个镜头的 cards`;
      throw attachEnvelope(new CoreError({ code: 'CAPABILITY_UNSUPPORTED', path: `/shots/${i}/cards`, received: Array.isArray(cards) ? cards.map((c) => c?.use ?? null) : cards, expected: message, message }));
    }),
  };
}

export const normPath = (p) => String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
export const pathsOverlap = (a, b) => {
  const x = normPath(a), y = normPath(b);
  return !x || !y || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};
// 数值路径段 = 数组位置下标（patch 引擎恒按下标解析）：其指称随集合成员增删而漂移，如删 shots/s01 后 shots/0 从 s01 变成 s02。
const POSITIONAL_SEG_RE = /(^|\/)\d+(\/|$)/;
// 数组下标 -> 实体 ID 映射（patch 同时接受 /shots/0/module 与 /shots/s01/module，重叠判定前先规整）。
export const shotIndexMap = (doc) => {
  const m = new Map();
  for (const [i, s] of (Array.isArray(doc?.shots) ? doc.shots : []).entries()) if (plainRecord(s) && s.id != null) m.set(String(i), String(s.id));
  return m;
};
export const normalizeShotPath = (p, idx) => {
  const seg = normPath(p).split('/');
  if (seg[0] !== 'shots' || seg.length < 2) return normPath(p);
  const id = idx?.get(seg[1]);
  return id && id !== seg[1] ? `shots/${id}${seg.length > 2 ? `/${seg.slice(2).join('/')}` : ''}` : normPath(p);
};
// op 触及的全部路径：move 等带 from 的 op 纳入源路径、rename 纳入同父新键目标（均与 op.path 同做数字下标->实体 ID 规整），供不相交变基双向冲突检测。
export const opPaths = (o, idx) => {
  const p = normalizeShotPath(o?.path, idx);
  if (typeof o?.from === 'string' && o.from) return [p, normalizeShotPath(o.from, idx)];
  if (o?.op === 'rename' && typeof o.to === 'string' && o.to && !o.to.includes('/')) {
    const cut = p.lastIndexOf('/');
    return [p, normalizeShotPath(cut > 0 ? `${p.slice(0, cut)}/${o.to}` : o.to, idx)];
  }
  return [p];
};
// 位置 op：path / move from / rename to 任一含数值段，入站与历史 op 同一判定。
export const opHasPositionalSegment = (o) => [o?.path, o?.from, o?.to].some((p) => POSITIONAL_SEG_RE.test(normPath(p)));

// 调用方主体（principal）：authHook 决策中透传的归一化身份，仅接受普通对象 + 非空安全字符串 id，杜绝伪造与原型污染。
export const PRINCIPAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export function normalizePrincipal(value) {
  if (!plainRecord(value)) return null;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  if (!PRINCIPAL_ID_RE.test(id)) return null;
  const actor = typeof value.actor === 'string' && value.actor.trim() ? value.actor.trim() : 'principal';
  const role = typeof value.role === 'string' && value.role.trim() ? value.role.trim() : null;
  const principal = { id, actor };
  if (role) principal.role = role;
  return Object.freeze(principal);
}

function principalError(code, httpStatus, legacyCode, expected) {
  const err = new CoreError({ code: 'AUTH_SCOPE_DENIED', path: '/principal', expected });
  err.code = code;
  err.httpStatus = httpStatus;
  err.exitCode = 4;
  err.legacyCode = legacyCode;
  return attachEnvelope(err);
}

// 自动化身份 token 两侧为行首/行尾、- _ : . / 或空白即命中；尾随数字（worker1）同样视为自动化，大小写与首尾空白先归一。
export const AUTOMATED_ACTOR_RE = /(^|[-_:./\s])(agent|bot|automation|machine|worker|ci|service)\d*([-_:./\s]|$)/;
export const isAutomatedActor = (actor) => AUTOMATED_ACTOR_RE.test(String(actor ?? '').trim().toLowerCase());

export function revConflict(baseRev, latestRev, changed, shotDeleted = false) {
  const err = attachEnvelope(new CoreError({ code: 'CONFLICT_REV', path: '/rev', received: baseRev, expected: `与当前 rev=${latestRev} 一致或路径前缀不相交`, message: `修订冲突（baseRev=${baseRev}, latestRev=${latestRev}），重叠路径：${changed.join(', ')}` }));
  err.refusalKeep = trimRefusalKeep({ guard: 'disjoint-rebase', offendingPath: changed[0] ?? 'rev', readings: { baseRev, latestRev, changed, shotDeleted }, alternatives: ['拉取最新 film 状态后重试变更'] });
  return err;
}

// 确定性不相交路径前缀变基（零 Proxy DependencyRecorder）：move 含 from 双向冲突；水合起点外或历史缺版一律 409 Fail-Closed。
export function rebaseDisjointOps({ baseRev = 0, latestRev = baseRev, shotId = null, ops = [], history = [], doc = null, historyBaseRev = 0 } = {}) {
  const incoming = Array.isArray(ops) ? ops : [];
  if (latestRev <= baseRev) return { ok: true, rebased: false, baseRev, targetRev: baseRev, ops: incoming };
  const idx = shotIndexMap(doc);
  const inc = incoming.flatMap((o) => opPaths(o, idx));
  // stale positional index：服务端不留 baseRev 历史快照，无从证明数值段在 (baseRev, latestRev] 期间未漂移到别的实体，
  // 拿当前文档规整只会把改写静默转嫁给后来占据该下标的实体（如 s02）——path / move from / rename to 含数值段一律 409 Fail-Closed。
  const staleIndex = incoming.filter(opHasPositionalSegment).map((o) => normPath(o.path));
  const shotScope = shotId ? `shots/${normPath(shotId)}` : null;
  const changed = new Set();
  const seen = new Set(history.filter((e) => typeof e?.rev === 'number' && e.rev > baseRev && e.rev <= latestRev).map((e) => e.rev));
  let shotDeleted = false;
  for (const revEntry of history) {
    if (!revEntry || (typeof revEntry.rev === 'number' && (revEntry.rev <= baseRev || revEntry.rev > latestRev))) continue;
    for (const hOp of Array.isArray(revEntry.ops) ? revEntry.ops : []) {
      // 历史侧同理（Codex P1 #4864984938）：history 记的是提交当时的原始路径，删 s01 后 shots/1/module 拿最新 shotIndexMap 映射不到而原样保留，
      // 与实体 ID 入站路径 shots/s02/module 判不出重叠 -> 误判不相交并覆盖已接受的写入；窗口内历史 op 含数值段一律 409，不拿最新下标规整。
      if (opHasPositionalSegment(hOp)) { changed.add(normPath(hOp.path)); continue; }
      for (const sp of opPaths(hOp, idx)) {
        if (shotScope && (!sp || sp === 'shots' || (sp === shotScope && (hOp?.op === 'remove' || hOp?.value == null)))) {
          shotDeleted = true; changed.add(sp || 'shots');
        } else if ((shotScope && pathsOverlap(shotScope, sp)) || inc.some((p) => pathsOverlap(p, sp))) {
          changed.add(sp || '/');
        }
      }
    }
  }
  if (baseRev < historyBaseRev || seen.size < latestRev - baseRev || shotDeleted || changed.size > 0 || staleIndex.length > 0) {
    return { ok: false, status: 409, code: 'CONFLICT_REV', legacyCode: 'busy.rev-conflict', baseRev, latestRev, shotDeleted, changed: [...changed, ...staleIndex].sort() };
  }
  return { ok: true, rebased: true, baseRev, targetRev: latestRev, ops: incoming };
}

export function tokenMatches(actual, expected) {
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const LOOPBACK_ADDRS = Object.freeze(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export async function authorizeRequest(req, route, opts) {
  if (typeof opts.authHook === 'function') {
    const decision = await opts.authHook(req, route);
    if (decision === false) throw attachEnvelope(new CoreError({ code: 'AUTH_SCOPE_DENIED', path: '/headers/authorization', expected: 'authHook 授权通过' }));
    const record = plainRecord(decision) ? decision : { ok: true };
    if (record.ok === false || record.allowed === false) throw attachEnvelope(new CoreError({ code: 'AUTH_SCOPE_DENIED', path: '/headers/authorization', expected: 'authHook 授权通过' }));
    const principal = normalizePrincipal(record.principal);
    if (!principal) {
      throw Object.hasOwn(record, 'principal')
        ? principalError('AUTH_PRINCIPAL_INVALID', 403, 'auth.principal-invalid', 'authHook 返回合法 principal（{id: 非空安全字符串, actor?}）')
        : principalError('AUTH_PRINCIPAL_MISSING', 401, 'auth.principal-missing', 'authHook 返回包含 principal 的授权决策');
    }
    return { ...record, principal };
  }
  if (route.auth === 'loopback') {
    if (LOOPBACK_ADDRS.includes(req.socket?.remoteAddress)) {
      return { ok: true, actor: 'loopback', principal: Object.freeze({ id: 'loopback', actor: 'loopback' }) };
    }
    if (!opts.authToken) throw attachEnvelope(new CoreError({ code: 'AUTH_MISSING', path: '/headers/authorization', expected: '回环地址或 Authorization: Bearer <token>' }));
  } else if (!opts.authToken) {
    return { ok: true, actor: 'public', principal: Object.freeze({ id: 'public', actor: 'public' }) };
  }
  const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
  if (!match) throw attachEnvelope(new CoreError({ code: 'AUTH_MISSING', path: '/headers/authorization', expected: 'Authorization: Bearer <token>' }));
  if (!tokenMatches(match[1], opts.authToken)) throw attachEnvelope(new CoreError({ code: 'AUTH_INVALID_TOKEN', path: '/headers/authorization', expected: '有效 Bearer token' }));
  return { ok: true, actor: 'token', principal: Object.freeze({ id: 'token', actor: 'token' }) };
}

export function safeDecodeURIComponent(seg) {
  try { return decodeURIComponent(seg); } catch {
    throw invalid('合法百分号编码路径段', '/path', seg);
  }
}

export async function resolveJailedPath(rootDir, relSegments) {
  const rootAbs = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
  for (const seg of relSegments) {
    // 解码后的单段不得再含分隔符：否则 "..%2F..%2Fetc" 这类编码穿越会绕过逐段检查。
    if (!seg || seg === '.' || seg === '..' || seg.includes('\0') || seg.includes('\\') || seg.includes('/')) {
      throw attachEnvelope(new CoreError({ code: 'INVALID_VALUE', path: '/path', received: seg, expected: '安全相对路径段（禁止目录穿越）' }));
    }
  }
  const candidate = path.resolve(rootAbs, ...relSegments);
  if (candidate !== rootAbs && !candidate.startsWith(`${rootAbs}${path.sep}`)) throw attachEnvelope(new CoreError({ code: 'INVALID_VALUE', path: '/path', expected: '位于受控目录内的安全路径' }));
  const realCandidate = await fs.realpath(candidate).catch((err) => {
    if (err?.code === 'ENOENT') throw notFound('目标静态资源或产物不存在', '/path', relSegments.join('/'));
    throw err;
  });
  if (realCandidate !== rootAbs && !realCandidate.startsWith(`${rootAbs}${path.sep}`)) throw attachEnvelope(new CoreError({ code: 'INVALID_VALUE', path: '/path', expected: '禁止符号链接越界读取' }));
  return realCandidate;
}

export async function serveJailedFile(res, rootDir, relSegments) {
  const filePath = await resolveJailedPath(rootDir, relSegments);
  const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch((err) => {
    if (err.code === 'ELOOP') throw invalid('目标文件不得为符号链接', '/path', relSegments.join('/'));
    throw err;
  });
  let body;
  try {
    if (!(await handle.stat()).isFile()) throw notFound('目标不是可读文件', '/path', relSegments.join('/'));
    body = await handle.readFile();
  } finally { await handle.close(); }
  res.writeHead(200, {
    'content-type': MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'content-length': body.byteLength,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-cache',
  });
  res.end(body);
}

const JOB_FILE = /^j_[0-9a-f]{8}$/; // 作业号直接进路径，先卡死格式
const jobsDir = (dataDir) => path.join(dataDir, 'jobs');
const ifMissing = (fallback) => (err) => { if (err?.code === 'ENOENT') return fallback; throw err; };

const saveQueues = new Map(); // 文件路径 → 这份作业排在最后的那次落盘

/**
 * 作业记录落盘（一份作业一个 JSON），守护进程重启后还查得到。没给数据目录时只留在内存里。
 * 同一份作业的落盘按发起顺序一个个写，内容在发起时定格：先发的“在跑”晚到，也盖不掉后发的“已取消”。
 */
export function saveJob(dataDir, job) {
  if (!dataDir || !job) return Promise.resolve();
  const file = path.join(jobsDir(dataDir), `${job.id}.json`);
  const snapshot = structuredClone(job);
  const write = (saveQueues.get(file) ?? Promise.resolve()).catch(() => {}).then(() => atomicWriteJson(file, snapshot, { mkdir: true }));
  saveQueues.set(file, write);
  return write.finally(() => { if (saveQueues.get(file) === write) saveQueues.delete(file); });
}

/**
 * 等待指定 dataDir（缺省全部）下已排队的作业落盘全部结算；返回本轮是否确实等待了写入。
 * 写入失败由各自 saveJob 调用方承接，这里仅等待结算，避免目录清理时与后台写盘竞态（Windows ENOTEMPTY）。
 */
export async function flushSaveQueues(dataDir = null) {
  const targetDir = dataDir ? path.resolve(jobsDir(dataDir)) : null;
  const sameDir = (file) => {
    const dir = path.dirname(path.resolve(file));
    return process.platform === 'win32' ? dir.toLowerCase() === targetDir.toLowerCase() : dir === targetDir;
  };
  let waited = false;
  const seen = new Set();
  for (;;) {
    const pending = [];
    for (const [file, write] of saveQueues) {
      if (seen.has(write)) continue;
      if (!targetDir || sameDir(file)) { seen.add(write); pending.push(write); }
    }
    if (!pending.length) break;
    waited = true;
    await Promise.allSettled(pending);
  }
  return waited;
}

/**
 * 控制面在途异步写入追踪与排空器：统一登记后台 run、事务、事件落盘 Promise；
 * 异常仍由原调用方或 logger 承接，flush 仅等待结算且不触发未捕获拒绝，并排空 hydrating 与 saveQueues。
 */
export function createLifecycleDrain(dataDir, hydrating) {
  const inFlight = new Set();
  const track = (p) => {
    const done = () => inFlight.delete(settled);
    const settled = p.then(done, done);
    inFlight.add(settled);
    return p;
  };
  async function flush() {
    for (;;) {
      const pending = [...inFlight, ...hydrating.values()];
      if (pending.length) { await Promise.allSettled(pending); continue; }
      if (!dataDir || !(await flushSaveQueues(dataDir))) break;
    }
  }
  return { track, flush };
}

/**
 * 包装 http.Server#close：先停收新请求并等已有 HTTP 连接收口，再等控制面后台作业与落盘队列排空后回调。
 * 同一次停机期间的重复调用复用 in-flight Promise；停机结束后再次 close()（含未重新 listen）都重新排空控制面。
 */
export function attachGracefulClose(server, controlPlane) {
  const rawClose = server.close.bind(server);
  const rawEmit = server.emit;
  // 本次关停的闸门：HTTP 监听真正关闭才 resolve；排空完成即置空，之后的 close() 会重新排空。
  let drain = null;
  let everListened = Boolean(server.listening);
  let everClosed = false; // 仅在服务确实完成过 listen() 或首轮正常进入关闭流程后才置 true；从未监听过的重复 close 始终报 ERR_SERVER_NOT_RUNNING
  server.emit = (event, ...args) => {
    if (event === 'listening') everListened = true;
    if (event !== 'close' || !drain) return rawEmit.call(server, event, ...args);
    // rawClose 的回调也挂在 'close' 上，只推迟回调拦不住外部 once(server,'close')，所以整个事件扣到排空后再放行。
    const gate = drain;
    if (!gate.notRunning || everListened) everClosed = true;
    const notRunningError = gate.notRunning && !everClosed
      ? Object.assign(new Error('Server is not running.'), { code: 'ERR_SERVER_NOT_RUNNING' })
      : null;
    gate.resolve(notRunningError);
    return true;
  };
  server.close = (cb) => {
    if (!drain || server.listening) {
      const gate = Object.assign(Promise.withResolvers(), { notRunning: !server.listening, done: null });
      // 同一次关停的所有调用方共用这一条链：排空只跑一次，放行事件后闸门置空。
      let closeError = null;
      gate.done = gate.promise
        .then((err) => { closeError = err; })
        .then(() => controlPlane?.flush?.())
        .then(() => { if (closeError) throw closeError; })
        .finally(() => {
          if (drain === gate) { drain = null; rawEmit.call(server, 'close'); }
        });
      gate.done.catch(() => {});
      drain = gate;
      rawClose(); // 每次停机只关一次：复用闸门的并发 close() 再调会多排一个 emitCloseNT，重复发 'close' 甚至窜进重新 listen() 后的新生命周期
    }
    if (typeof cb === 'function') drain.done.then(() => cb(), (err) => cb(err));
    return server;
  };
  return server;
}

/** 读回一份落盘的作业。落盘时还在跑的，读回来时已经没有进程在跑它，如实标成失败。 */
export async function loadJob(dataDir, jobId) {
  if (!dataDir || !JOB_FILE.test(String(jobId))) return null;
  const text = await fs.readFile(path.join(jobsDir(dataDir), `${jobId}.json`), 'utf8').catch(ifMissing(null));
  if (text === null) return null;
  let job;
  try { job = JSON.parse(text); } catch { return null; } // 一份坏文件只当它不存在，不拖垮别的作业和影片指标
  if (job?.id !== jobId) return null;
  return job.status === 'running' ? { ...job, status: 'failed', error: '守护进程重启时这个作业还没跑完，已中断，请重新发起' } : job;
}

/**
 * 这部片最近一次成功的某类作业；没有就是 null。
 * shortcut: 每次把 jobs/ 下的文件全读一遍，作业上千时改成按影片建索引。
 */
export async function latestSucceededJob(dataDir, memoryJobs, filmId, action) {
  const names = dataDir ? await fs.readdir(jobsDir(dataDir)).catch(ifMissing([])) : [];
  const onDisk = (await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => loadJob(dataDir, n.slice(0, -5))))).filter(Boolean);
  // 同一份作业内存里的更新：刚成功、落盘还没写完时以内存为准。
  const all = [...new Map([...onDisk, ...memoryJobs.values()].map((job) => [job.id, job])).values()];
  return all.filter((j) => j.filmId === filmId && j.action === action && j.status === 'succeeded')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1) ?? null;
}

/** Approval Decision-Status Reconciliation：钩子只改 decision / status 其一时同步另一方；矛盾时以钩子改动的一方为准（originalDecision 是本步对账前的基准 decision）；任一脱离词表即 Fail-Closed。 */
export function reconcileApprovalDecisionStatus(record, originalDecision) {
  const statusOf = { approve: 'approved', reject: 'rejected' };
  const status = Object.hasOwn(statusOf, record.decision) ? statusOf[record.decision] : null;
  const decision = record.status === 'approved' ? 'approve' : (record.status === 'rejected' ? 'reject' : null);
  if (!status || !decision) throw new TypeError('审批 decision/status 必须取 approve|reject 与 approved|rejected');
  if (status !== record.status) {
    if (record.decision === originalDecision) record.decision = decision;
    else record.status = status;
  }
}

// 重启水合的旁路回填：approvals/spend-*.json 与 events.ndjson 只收普通文件（symlink 一律跳过），
// 审批结构须等价于人类有效签署，否则不授予任何权限（Fail-Closed）。
export async function hydrateSidecars(filmDir, filmId) {
  const approvals = new Map();
  const events = [];
  const missing = (err) => { if (err?.code === 'ENOENT') return null; throw err; };
  const parseJson = (text) => { try { return JSON.parse(text); } catch { return null; } };
  const dir = path.join(filmDir, 'approvals');
  const dirStat = await fs.lstat(dir).catch(missing);
  if (dirStat?.isDirectory()) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^spend-.+\.json$/.test(entry.name)) continue;
      const rec = await fs.readFile(path.join(dir, entry.name), 'utf8').then(parseJson, () => null);
      if (!plainRecord(rec) || rec.filmId !== filmId || typeof rec.approvalId !== 'string' || !rec.approvalId || typeof rec.kind !== 'string' || !rec.kind || rec.decision !== 'approve' || rec.status !== 'approved' || rec.signedBy !== 'human' || rec.actor === 'agent' || typeof rec.quote !== 'string' || !rec.quote.trim() || typeof rec.reviewer !== 'string' || !rec.reviewer.trim()) continue;
      const prev = approvals.get(rec.kind);
      if (!prev || String(rec.signedAt) >= String(prev.signedAt)) approvals.set(rec.kind, rec);
    }
  }
  const logPath = path.join(filmDir, 'events.ndjson');
  const logStat = await fs.lstat(logPath).catch(missing);
  if (logStat?.isFile()) {
    for (const line of (await fs.readFile(logPath, 'utf8')).split('\n')) {
      const evt = parseJson(line);
      if (plainRecord(evt) && evt.format === 'workbench/events/1.0' && evt.filmId === filmId && Number.isSafeInteger(evt.seq) && evt.seq > (events.at(-1)?.seq ?? 0)) events.push(evt);
    }
  }
  return { approvals, events };
}
