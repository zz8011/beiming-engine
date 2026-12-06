import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createLogger } from '../../core/foundation/logger.mjs';
import { atomicWrite, checkJobId, checkKeep, instancePattern, locateOwned, openWorkspace, processRecordAlive, processStartMark, readText, removeInside, retrySharing, safePath } from './workspace.mjs';
import { appendSettlement, isPlainObject, measureDiskBytes, mergeUsage, prepareSettlement, PROCESS_AUDIT_FORMAT, quoteFromDraft, readJobLedger, readProcessAudit, resolveHostAuditPath, summarizeJobLedger, tryAppendProcessAudit, withFileLock } from './ledger.mjs';
import { defaultScheduler } from './scheduler.mjs';
const terminal = new Set(['succeeded', 'failed', 'canceled', 'stopped']);
const transitions = {
  queued: new Set(['running', 'canceled']),
  running: terminal,
};
const active = new Map();
// 发出停止信号（取消、抢占）之后等执行器回报用量的上限。比远程派发的 REPORT_GRACE_MS（30 秒）长，
// 多出来的是强杀进程组与排空管道的余量，正常情况下由执行器自己的回报定案；等满了这一轮按待补账收尾。
export const SETTLE_GRACE_MS = 45_000;
// 本进程收到的晚到回报写不进 job.json 时（等锁超时、文件暂时读不了），按这个间隔起、翻倍重试，封顶 60 秒，直到写进为止。
const LATE_RETRY_MS = 1_000;
const LATE_RETRY_MAX_MS = 60_000;
// 登记过的执行进程还在跑时，每隔这么久再看一次，确认它们都停了才释放租约。
const PROCESS_POLL_MS = 1_000;

let ownStartMark;
const selfStartMark = () => (ownStartMark === undefined ? (ownStartMark = processStartMark(process.pid)) : ownStartMark);

// 判活的唯一入口：进程号与起始标记都对上才算还活着；号在、标记对不上说明号已被无关进程复用，原进程已经不在。
// 领取记录、执行这一轮的队列进程、执行器登记的进程（组）都经它判断。
function isAlive(record) {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid < 1) throw new Error('作业执行进程记录损坏。');
  return processRecordAlive(record);
}

const runningEvent = (job, attempt) => job.events.findLast(event => event.type === 'running' && event.attempt === attempt);
const terminalEvent = (job, attempt) => job.events.find(event => event.attempt === attempt && terminal.has(event.type));
// 待补账与结算的键：带作业实例，同名作业的两代互不认错；没有实例的旧作业沿用旧口径。
const settleKey = (job, attempt) => `${job.instance ?? 'legacy'}:${attempt}`;
const rowKey = row => `${row.instance ?? ''}\n${row.jobId}\n${row.attempt}`;

function jsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value !== 'object' || ancestors.has(value)) throw new TypeError('作业数据必须是纯 JSON 值。');
  const array = Array.isArray(value);
  if (!array && !isPlainObject(value)) throw new TypeError('作业数据必须是纯 JSON 值。');
  ancestors.add(value);
  const copy = array ? Array.from(value, item => jsonValue(item, ancestors)) :
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonValue(item, ancestors)]));
  ancestors.delete(value);
  return copy;
}

function addEvent(job, type, details) {
  const seq = job.events.length + 1;
  job.events.push({ seq, attempt: job.attempt, type, ...details });
  return seq;
}

function transition(job, status, details) {
  if (!transitions[job.status]?.has(status)) throw new Error(`作业状态不能从 ${job.status} 转到 ${status}。`);
  job.status = status;
  addEvent(job, status, details);
}

function nextAttempt(job) {
  if (!terminal.has(job.status)) throw new Error('只有终态作业可以新建运行轮次。');
  job.attempt += 1;
  job.status = 'queued';
  delete job.result;
  delete job.error;
  addEvent(job, 'queued');
}

// 撤回自己的领取标记。不「核对内容再按路径删」：两步之间作业目录可能被轮换，原路径上已是别人的同名标记。
// 先改名成同目录下的临时名再读：是自己的凭据才删；不是就用硬链接放回原名，再到轮换后的兄弟目录里找自己的。
function releaseClaim(file, token) {
  for (let tries = 0; tries < 8; tries += 1) {
    const mine = locateOwned(file, candidate => readText(candidate) === token);
    if (!mine) return;
    const tomb = path.join(path.dirname(mine), `.claim-tomb-${randomUUID()}`);
    try {
      retrySharing(mine, () => fs.renameSync(mine, tomb));
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    if (readText(tomb) === token) {
      retrySharing(tomb, () => removeInside(path.dirname(path.dirname(tomb)), tomb, 'file'));
      return;
    }
    try {
      fs.linkSync(tomb, mine);
    } catch (error) {
      // 放回时原名上又有了第三个人的标记：什么也不删，临时名留在目录里供人查
      throw new Error(`撤回领取标记时撞上别人的同名标记，原文件留在 ${path.basename(tomb)}。`, { cause: error });
    }
    retrySharing(tomb, () => removeInside(path.dirname(path.dirname(tomb)), tomb, 'file'));
  }
  throw new Error('撤回领取标记时作业目录反复被轮换。');
}

const logger = createLogger({ stage: 'queue' }), report = (error, code) => logger.error(error, { code });
function message(error) {
  return error instanceof Error ? error.message || error.name : String(error);
}
// dir 是工作区根目录，队列描述存放在 jobs/<id>/job.json。
// 一个执行进程管理设备租约，交接时由新进程读盘或显式重放。
export function loadQueue(dir, { handlers = {}, scheduler = defaultScheduler, clock = () => performance.now(), settleGraceMs = SETTLE_GRACE_MS, processAuditDir = null } = {}) {
  if (!Number.isSafeInteger(settleGraceMs) || settleGraceMs < 1 || settleGraceMs > 2147483647) {
    throw new RangeError('settleGraceMs 必须是正整数毫秒。');
  }
  const workspace = openWorkspace(dir);
  if (processAuditDir !== null) resolveHostAuditPath(processAuditDir, null, { workspaceDir: workspace.root, createDir: false });
  const jobFile = id => workspace.resolve(`jobs/${checkJobId(id)}/job.json`);
  const ledgerFile = () => workspace.resolve('jobs/ledger.jsonl');
  const ownerFileIn = (jobDir, attempt, generation) => path.join(jobDir, `attempt-${attempt}.owner-${generation}`);
  // 领取记录：第一行「进程号 UUID」，第二行是这个进程的起始标记（旧格式没有第二行）。
  const parseOwner = text => {
    const [first = '', mark = ''] = text.split('\n');
    return { pid: Number(first.trim().split(/\s+/)[0]), startMark: mark.trim() || null };
  };

  function readJob(id, file = jobFile(id)) {
    return checkJob(JSON.parse(readText(file)), id);
  }

  function checkJob(job, id = job?.id) {
    if (job?.format !== 'job/0.1' || job.id !== id || (job.instance !== undefined && !instancePattern.test(job.instance)) ||
        !(job.status === 'queued' || job.status === 'running' || terminal.has(job.status)) ||
        !Number.isSafeInteger(job.attempt) || job.attempt < 1 || !Array.isArray(job.events) || !Array.isArray(job.steps)) {
      throw new Error('作业运行记录损坏。');
    }
    return job;
  }

  function readLockedJob(id, locked) {
    for (;;) {
      const file = locked();
      let snap;
      try {
        snap = readJob(id, file);
      } catch (error) {
        if (error?.code === 'ENOENT' && locked() !== file) continue;
        throw error;
      }
      if (locked() === file) return snap;
    }
  }

  function save(job, create = false, file = jobFile(job.id)) {
    atomicWrite(file, `${JSON.stringify(job, null, 2)}\n`, { create });
  }

  // 手里的副本可能是旧的（正在跑下一轮、刚重放）：待补账事件每次更新都加 lateVersion，
  // 盘上同一个事件的版本更新就用盘上的，旧副本不会把刚写进去的找回标识、已收到的用量或补上的账改回去。
  function mergeLate(job, file) {
    if (!job.events.some(event => event.lateVersion !== undefined)) return;
    let disk;
    try {
      disk = readJob(job.id, file);
    } catch {
      return;
    }
    job.events.forEach((event, index) => {
      const saved = disk.events[index];
      if (saved && saved.seq === event.seq && saved.attempt === event.attempt && saved.type === event.type &&
          (saved.lateVersion ?? 0) > (event.lateVersion ?? 0)) {
        job.events[index] = saved;
      }
    });
  }

  function saveUnderLock(job, locked) {
    for (;;) {
      const baseFile = locked();
      mergeLate(job, baseFile);
      const text = `${JSON.stringify(job, null, 2)}\n`;
      let published = false;
      try {
        atomicWrite(baseFile, text, {
          stagingParent: path.dirname(baseFile),
          aroundPublish: publish => {
            if (locked() !== baseFile) return;
            publish();
            published = true;
          },
        });
      } catch (error) {
        if (['ENOENT', 'EXDEV'].includes(error?.code) && locked() !== baseFile) continue;
        throw error;
      }
      if (published) return;
    }
  }

  function withGenLock(gen, fn) {
    for (;;) {
      const target = gen.resolveFile();
      let matched = false;
      const out = withFileLock(target, locked => {
        if (locked() !== gen.resolveFile()) return undefined;
        matched = true;
        return fn(locked);
      });
      if (matched) return out;
    }
  }

  function saveGen(job, gen) {
    withGenLock(gen, locked => saveUnderLock(job, locked));
  }

  function findActiveForDir(jobDir) {
    for (const entry of active.values()) {
      try {
        if (entry.gen.currentDir() === jobDir) return entry;
      } catch (error) { report(error, 'queue.active-generation-read'); }
    }
    return undefined;
  }

  // 在已持有的文件锁下领取轮次：发布点核对 locked() 未换代，确保领取文件与当前锁严格共处同一代目录。
  function claimUnderLock(job, attempt, locked) {
    checkJobId(job.id);
    for (;;) {
      const baseFile = locked();
      let lastDir = path.dirname(baseFile);
      const token = `${process.pid} ${randomUUID()}\n${selfStartMark() ?? ''}\n`;
      let claimedFile;
      let abortedRotate = false;
      for (let generation = 1; ; generation += 1) {
        if (locked() !== baseFile) {
          abortedRotate = true;
          break;
        }
        claimedFile = ownerFileIn(lastDir, attempt, generation);
        let published = false;
        try {
          atomicWrite(claimedFile, token, {
            stagingParent: lastDir,
            create: true,
            aroundPublish: publish => {
              if (locked() !== baseFile) return;
              publish();
              published = true;
            },
          });
          if (!published) abortedRotate = true;
          break;
        } catch (error) {
          if (['ENOENT', 'EXDEV'].includes(error?.code) && locked() !== baseFile) {
            abortedRotate = true;
            break;
          }
          if (error.code !== 'EEXIST') throw error;
          if (locked() !== baseFile) {
            abortedRotate = true;
            break;
          }
          if (isAlive(parseOwner(readText(claimedFile))) || attempt === job.attempt) {
            throw new Error('该作业轮次已经由执行器领取。', { cause: error });
          }
        }
      }
      if (abortedRotate) continue;
      const ownerName = path.basename(claimedFile);
      const resolveFile = () => {
        const found = locateOwned(path.join(lastDir, ownerName), candidate => readText(candidate) === token, true);
        if (!found) throw new Error('作业所属目录在执行期间丢失。');
        lastDir = path.dirname(found);
        return path.join(lastDir, 'job.json');
      };
      const rollback = () => releaseClaim(path.join(lastDir, ownerName), token);
      try {
        if (readLockedJob(job.id, locked).events.length !== job.events.length) {
          throw new Error('作业状态已在磁盘上更新。');
        }
      } catch (error) {
        rollback();
        throw error;
      }
      return { token, resolveFile, currentDir: () => path.dirname(resolveFile()), rollback };
    }
  }

  function ownerLocked(job, locked) {
    checkJobId(job.id);
    for (;;) {
      const baseFile = locked();
      const jobDir = path.dirname(baseFile);
      let owner;
      let rotated = false;
      for (let generation = 1; ; generation += 1) {
        if (locked() !== baseFile) {
          rotated = true;
          break;
        }
        const candidate = ownerFileIn(jobDir, job.attempt, generation);
        if (!fs.lstatSync(candidate, { throwIfNoEntry: false })) break;
        try {
          owner = parseOwner(readText(candidate));
        } catch (error) {
          if (error?.code === 'ENOENT' && locked() !== baseFile) {
            rotated = true;
            break;
          }
          throw error;
        }
      }
      if (!rotated && locked() === baseFile) return owner;
    }
  }

  // 领取之后的步骤出错：在同一把作业锁里撤回自己的领取标记再抛，作业在本进程里照样能再运行、取消或重放。
  function afterClaim(gen, run) {
    try {
      return run();
    } catch (error) {
      try {
        gen.rollback();
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `${message(error)}；撤回领取标记也失败：${message(rollbackError)}`, { cause: rollbackError });
      }
      throw error;
    }
  }

  function enqueue({ id, kind, vramMB, priority, handler = kind, payload = null, rev, uncommitted = false, keep = 'none' } = {}) {
    const request = scheduler.request({ kind, vramMB, priority });
    checkKeep(keep);
    if (kind === 'final' && uncommitted === true) throw new Error('终渲需要已提交的修订。');
    if (typeof handler !== 'string' || !/^[a-z][a-z0-9-]*$/.test(handler) || /[^a-z0-9-]/.test(handler)) {
      throw new TypeError('作业执行器名称无效。');
    }
    if (id !== undefined) checkJobId(id);
    const input = jsonValue(payload);
    const snapshot = workspace.snapshot({ rev, uncommitted });
    for (let number = 1; ; number += 1) {
      const jobId = id ?? `job-${number}`;
      const file = jobFile(jobId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const job = { format: 'job/0.1', id: jobId, instance: allocateInstance(jobId), request, handler, payload: input, snapshot, keep,
        status: 'queued', attempt: 1, events: [], steps: [] };
      addEvent(job, 'queued');
      try {
        save(job, true);
        return job;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (id !== undefined) throw new Error('该作业标识已经存在。', { cause: error });
      }
    }
  }

  function listJobs() {
    const entries = fs.readdirSync(workspace.resolve('jobs'), { withFileTypes: true })
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const ids = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) workspace.resolve(`jobs/${entry.name}`);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(entry.name)) continue;
      if (fs.lstatSync(jobFile(entry.name), { throwIfNoEntry: false })) ids.push(entry.name);
    }
    return ids.map(id => readJob(id));
  }

  // 补账、读账、汇总要扫的全部作业记录：jobs/ 下所有带 job.json 的子目录（含改名归档的旧实例，目录叫什么都行），
  // 按记录内容认作业号与实例；认不出的记录跳过并计数（skipped），当前名下的作业照旧由 listJobs、getJob 严格报错。
  // 列完目录到读记录之间有目录消失（被改名归档）就记 changed，汇总据此重扫。
  function scanAll() {
    const root = workspace.resolve('jobs');
    const found = [];
    found.changed = false;
    found.skipped = 0;
    const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.join(root, entry.name, 'job.json');
      let text;
      try {
        text = readText(file);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
        if (!fs.lstatSync(path.join(root, entry.name), { throwIfNoEntry: false })) found.changed = true;
        continue;
      }
      let job;
      try {
        job = checkJob(JSON.parse(text));
        checkJobId(job.id);
      } catch {
        found.skipped += 1; // 认不出的记录不让读账一直报错；汇总据此标明不完整
        continue;
      }
      found.push({ job, file });
    }
    return found;
  }

  const jobDirNames = () => fs.readdirSync(workspace.resolve('jobs'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort().join('\n');

  // 作业实例：jobs/instance.seq 里的序号加一，在它的文件锁里取，跨进程不重号。序号文件丢了从已用过的最大序号接着数。
  function allocateInstance(jobId) {
    return withFileLock(workspace.resolve('jobs/instance.seq'), locked => {
      const file = locked();
      let last;
      try {
        last = Number(readText(file).trim());
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      if (!Number.isSafeInteger(last) || last < 0) last = highestInstanceSeq();
      const next = last + 1;
      atomicWrite(file, `${next}\n`);
      return `${next}-${createHash('sha256').update(`${jobId}\n${next}`).digest('hex').slice(0, 8)}`;
    }, undefined, '作业实例序号');
  }

  function highestInstanceSeq() {
    let max = 0;
    const take = instance => {
      const match = instancePattern.exec(instance ?? '');
      if (match) max = Math.max(max, Number(match[1]));
    };
    for (const { job } of scanAll()) take(job.instance);
    try {
      for (const row of readJobLedger(ledgerFile())) take(row.instance);
    } catch (error) { report(error, 'queue.ledger-instance-scan'); } // 账本坏了不挡建作业；序号只会更大不会更小，但故障必须留诊断。
    return max;
  }

  // 这一轮算不算「远程已开跑」：running 事件上登记过找回标识；或者是升级前的旧实例、执行器能事后找回（盘上没登记过）。
  function remoteStarted(job, attempt) {
    const running = runningEvent(job, attempt);
    if (!running) return false;
    if (running.recover !== undefined) return true;
    const handler = Object.hasOwn(handlers, job.handler) ? handlers[job.handler] : undefined;
    return job.instance === undefined && typeof handler?.recoverCost === 'function';
  }

  // 收尾那一刻队列自己的实测：墙钟（崩溃后重放时取已落盘步骤的耗时之和）与磁盘（清理中间产物之前采样）。
  function measureAttempt(job, startedAt) {
    const steps = job.steps.filter(step => step.attempt === job.attempt);
    const measured = { wallMs: startedAt === undefined ? steps.reduce((ms, step) => ms + (step.durationMs ?? 0), 0) : performance.now() - startedAt };
    try {
      measured.diskBytes = measureDiskBytes(workspace.root);
    } catch (error) {
      measured.diskError = message(error);
    }
    return measured;
  }

  // null 只是「执行器停下了」的通知，不带回报；{} 是执行器返回了但什么用量都没报。
  function normalizeReport(report) {
    if (report === null) return null;
    if (!isPlainObject(report)) return {};
    const { recover, received, costPending, ...rest } = report;
    if (recover === undefined && received === undefined) return report;
    return { ...rest, costPending: { ...(isPlainObject(costPending) ? costPending : {}), ...(recover !== undefined && { recover }), ...(received !== undefined && { received }) } };
  }

  // 唯一结算入口：这一轮报上来的东西都交给它定案（写结算、进待补账或记 ledgerError），见 DETAILS.md「唯一结算入口」的状态表。
  // 只改传进来的事件，交回 { changed, settlement }；写盘与追加账本由调用方在作业锁里做。
  function applyReport(job, event, rawReport, { measured, executorStopped = false } = {}) {
    const report = normalizeReport(rawReport);
    const attempt = event.attempt;
    let changed = false;
    if (executorStopped && event.executorRunning) {
      delete event.executorRunning;
      changed = true;
    }
    if (event.settlement || report === null) return { changed };
    if (report.ledgerError !== undefined) {
      event.ledgerError = report.ledgerError;
      return { changed: true };
    }
    const pick = value => {
      try {
        return value === undefined ? undefined : jsonValue(value);
      } catch {
        return undefined;
      }
    };
    let pending = event.pendingSettlement;
    // 远程已开跑而用量不完整：一律待补账，不许按零结算
    if (report.cost === undefined && (report.costPending !== undefined || remoteStarted(job, attempt))) {
      if (!pending) {
        const base = measured ?? {};
        pending = event.pendingSettlement = { key: settleKey(job, attempt), wallMs: base.wallMs ?? 0,
          ...(base.diskBytes !== undefined && { diskBytes: base.diskBytes }) };
        const registered = runningEvent(job, attempt)?.recover;
        if (registered !== undefined) pending.recover = registered;
        changed = true;
      }
      const recover = pick(report.costPending?.recover);
      if (isPlainObject(recover)) {
        // 新登记只补它知道的字段：已落盘的缺项与运行记录摘要不被一份不带它们的登记冲掉
        const merged = { ...(pending.recover ?? {}) };
        for (const [field, value] of Object.entries(recover)) if (value !== null && value !== undefined) merged[field] = value;
        pending.recover = { ...merged, instance: job.instance ?? null, attempt };
        changed = true;
      }
      const received = pick(report.costPending?.received);
      if (isPlainObject(received)) {
        pending.received = mergeUsage(pending.received, received);
        changed = true;
      }
      return { changed };
    }
    // 最终数（或没登记过的执行器什么都没报：按零记一行），与已收到的按字段合并：最终数里有的字段为准，缺的保留已收到的值
    let settlement;
    try {
      const cost = report.cost === undefined ? {} : report.cost;
      if (!isPlainObject(cost)) throw new TypeError('执行器回报的 cost 必须是普通对象。');
      const base = pending ? { wallMs: pending.wallMs, ...(pending.diskBytes !== undefined && { diskBytes: pending.diskBytes }) } : { ...measured };
      const merged = mergeUsage(pending?.received, cost);
      if (base.diskError !== undefined && merged.diskBytes === undefined) throw new Error(base.diskError);
      delete base.diskError;
      settlement = prepareSettlement({ renderedFrames: 0, deliveredFrames: 0, workspaceDir: workspace.root, ...base, ...merged,
        ...(job.instance !== undefined && { instance: job.instance }),
        jobId: job.id, attempt, kind: job.request.kind, handler: job.handler, rev: job.snapshot.rev, status: event.type });
    } catch (error) {
      event.ledgerError = message(error);
      return { changed: true };
    }
    if (pending) {
      delete event.pendingSettlement;
      event.lateSettled = true;
    }
    delete event.ledgerError;
    event.settlement = settlement;
    event.settledKey = settleKey(job, attempt);
    return { changed: true, settlement };
  }

  // 账本唯一的追加点：结算与读账时补缺行都走这里。
  function appendRow(settlement) {
    appendSettlement(ledgerFile(), settlement);
  }

  function flushEventProcessAudit(event) {
    if (processAuditDir === null || !event.processAudit) return true;
    const res = tryAppendProcessAudit(processAuditDir, event.processAudit, { workspaceDir: workspace.root });
    if (res.ok) {
      delete event.processAuditPending;
      delete event.processAuditError;
      event.processAuditFlushed = true;
      return true;
    }
    event.processAuditPending = true;
    event.processAuditError = res.error;
    return false;
  }

  function finishLocked(job, status, details, report, locked, { startedAt, auditProcesses } = {}) {
    const measured = measureAttempt(job, startedAt);
    workspace.cleanupIntermediate(job.id, { keep: job.keep, status, attempt: job.attempt, instance: job.instance });
    transition(job, status, details);
    const event = job.events.at(-1);
    const { settlement } = applyReport(job, event, report, { measured });
    if (Array.isArray(auditProcesses) && auditProcesses.length > 0) {
      event.processAudit = {
        format: PROCESS_AUDIT_FORMAT,
        ...(job.instance !== undefined && { instance: job.instance }),
        jobId: job.id,
        attempt: event.attempt,
        processes: auditProcesses,
      };
      flushEventProcessAudit(event);
    }
    if (event.pendingSettlement) event.lateVersion = 1;
    // 终态首次可见后仍可能回写追加失败的诊断。重放领取前须等这一轮写完。
    // 持锁期间作业目录被轮换的话，两次回写都落在锁所在的那一代目录里。
    saveUnderLock(job, locked);
    if (!settlement) return;
    try {
      appendRow(settlement);
    } catch (error) {
      event.ledgerError = message(error);
      saveUnderLock(job, locked);
    }
  }

  // target 是 { id, gen?, file? }：有 gen 就沿这一轮的领取凭据找回作业目录（目录被轮换也找得到原来那个），
  // 有 file 就锁那一份记录（扫描到的归档目录），否则按作业号打开当前路径。
  function withJobAt(target, run) {
    if (target.gen) return withGenLock(target.gen, run);
    return withFileLock(target.file ?? jobFile(target.id), run);
  }

  // 晚到的回报、读账时找回、确认执行器停下：在作业锁里重读 job.json，按 key 找到那一轮的终态事件，交给 applyReport。
  function settleLate(target, attempt, key, report, { executorStopped = false, note } = {}) {
    withJobAt(target, locked => {
      const job = readLockedJob(target.id, locked);
      const event = job.events.find(item => item.attempt === attempt && terminal.has(item.type) &&
        (item.pendingSettlement?.key === key || item.settledKey === key || (key === settleKey(job, attempt) && !item.pendingSettlement && !item.settledKey)));
      if (!event) return;
      let { changed, settlement } = applyReport(job, event, report, { executorStopped });
      if (note) {
        Object.assign(event, note);
        changed = true;
      }
      if (!changed) return;
      event.lateVersion = (event.lateVersion ?? 0) + 1;
      saveUnderLock(job, locked);
      if (!settlement) return;
      try {
        appendRow(settlement);
      } catch (error) {
        event.ledgerError = message(error); // 事件上已有 settlement，读账时按它补行
        event.lateVersion += 1;
        saveUnderLock(job, locked);
      }
    });
    const late = report?.lateCost ?? report?.late;
    if (late !== undefined) watchReport(target, attempt, key, late);
  }

  // 回报留到写进 job.json 为止：失败就按退避间隔重试（计时器不拖住进程退出）。
  function settleWithRetry(target, attempt, key, report, options, delay = LATE_RETRY_MS) {
    try {
      settleLate(target, attempt, key, report, options);
    } catch {
      setTimeout(() => settleWithRetry(target, attempt, key, report, options, Math.min(delay * 2, LATE_RETRY_MAX_MS)), delay).unref?.();
    }
  }

  function watchReport(target, attempt, key, late) {
    Promise.resolve(late).then(report => {
      if (report) settleWithRetry(target, attempt, key, report);
    }, () => {});
  }

  // 执行器的结局换成回报
  function lateReport(outcome, { withLate = true } = {}) {
    if (outcome.costPending) return { costPending: outcome.costPending, ...(withLate && outcome.lateCost !== undefined && { lateCost: outcome.lateCost }) };
    if (outcome.ledgerError !== undefined) return { ledgerError: outcome.ledgerError };
    return outcome.cost === undefined ? {} : { cost: outcome.cost };
  }

  // 旧执行器的后续：outcome.late 是宽限期后才返回的执行器本身，outcome.lateCost 是它交回的晚到回报（兑现即表示执行函数已结束）。
  function followLate(target, attempt, key, outcome) {
    const settle = (report, options) => settleWithRetry(target, attempt, key, report === undefined ? {} : report, options);
    const stoppedWith = late => Promise.resolve(late).then(
      report => settle(report, { executorStopped: true }),
      () => settle(null, { executorStopped: true }),
    );
    if (outcome.late) {
      outcome.late.then(result => {
        if (result.costPending && result.lateCost !== undefined) {
          settle(lateReport(result, { withLate: false }));
          stoppedWith(result.lateCost);
        } else {
          settle(lateReport(result), { executorStopped: true });
        }
      });
    } else if (outcome.lateCost !== undefined) {
      stoppedWith(outcome.lateCost);
    }
  }

  // 进程内的执行器什么时候算停下：宽限期后才返回的执行器返回、它交回的 lateCost 也兑现完。
  function inProcessStopped(outcome) {
    const done = outcome.late ? outcome.late.then(result => result.lateCost) : outcome.lateCost;
    return done === undefined ? undefined : Promise.resolve(done).then(() => {}, () => {});
  }

  // 这一轮登记过、现在还活着的执行进程（组）。
  const liveProcesses = running => (running?.processes ?? []).filter(record => isAlive(record));

  // 等登记过的执行进程都停下（轮询）。计时器保持事件循环：旧执行的进程还在跑时，本进程要活着等它停下再释放租约；
  // 宿主要退出时调 close() 停掉轮询，「旧执行未确认停止」的记录留在盘上，重启后的队列照样据此核验。
  const pollTimers = new Set();
  let closed = false;
  function processesGone(running) {
    if (liveProcesses(running).length === 0) return undefined;
    return new Promise(resolve => {
      const poll = () => {
        if (closed) return;
        if (liveProcesses(running).length === 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          pollTimers.delete(timer);
          poll();
        }, PROCESS_POLL_MS);
        pollTimers.add(timer);
      };
      poll();
    });
  }

  // 关闭：停掉等旧执行停下的轮询，让宿主进程可以自然退出。不改盘上的任何记录，也不释放还压着的租约。
  function close() {
    closed = true;
    for (const timer of pollTimers) clearTimeout(timer);
    pollTimers.clear();
  }

  // 停止确认：这一轮的执行是否已经停了，没停就交回原因。队列进程崩溃之后由别的进程也能判断：
  // running 事件上记着执行这一轮的队列进程与登记过的进程（组），都带起始标记，号被复用也认得出。
  function stillRunning(job, attempt, claimOwner) {
    const running = runningEvent(job, attempt);
    if (!running) return null;
    const end = terminalEvent(job, attempt);
    if (!end || end.executorRunning) {
      const owner = running.executor ?? claimOwner;
      if (owner && isAlive(owner)) {
        return `执行这一轮的队列进程 ${owner.pid} 仍在运行${end?.executorUnconfirmed ? '，执行器的进程树没能确认清理干净' : ''}`;
      }
    }
    const live = liveProcesses(running);
    if (live.length > 0) return `这一轮登记的${live[0].group ? '进程组' : '进程'} ${live[0].pid} 仍在运行`;
    return null;
  }

  function recoverPending() {
    for (const { job, file } of scanAll()) {
      const handler = Object.hasOwn(handlers, job.handler) ? handlers[job.handler] : undefined;
      if (typeof handler?.recoverCost !== 'function') continue;
      for (const event of job.events) {
        const recover = event.pendingSettlement?.recover;
        if (!terminal.has(event.type) || recover === undefined) continue;
        // 找回标识要是这个实例的：落盘时补上的 instance 与作业的对不上就不用（旧标识没有 instance，只配旧实例）
        if ((recover.instance ?? null) !== (job.instance ?? null) || (recover.attempt !== undefined && recover.attempt !== event.attempt)) continue;
        let cost;
        try {
          cost = handler.recoverCost(recover, event.pendingSettlement.received);
        } catch {
          continue; // 找回失败：保留待补账，下次读账再试
        }
        if (cost === undefined) continue;
        try {
          settleLate({ id: job.id, file }, event.attempt, event.pendingSettlement.key, { cost });
        } catch (error) { report(error, 'queue.late-settlement-write'); } // 写不进：保留待补账，下次读账再试；不静默丢弃落盘故障。
      }
    }
  }

  function finish(job, status, details, report, gen, options) {
    if (gen) {
      withGenLock(gen, locked => finishLocked(job, status, details, report, locked, options));
      return;
    }
    withFileLock(jobFile(job.id), locked => finishLocked(job, status, details, report, locked, options));
  }

  async function execute(job, handler, signal, gen) {
    let currentGen = gen;
    for (;;) {
      let lease;
      let hold;
      try {
        try {
          lease = await scheduler.acquire(job.request, { signal });
        } catch (error) {
          if (!signal.aborted) throw error;
        }
        if (signal.aborted) {
          finish(job, 'canceled', { reason: 'canceled' }, undefined, currentGen);
          return job;
        }
        transition(job, 'running', { executor: { pid: process.pid, startMark: selfStartMark() } });
        saveGen(job, currentGen);
        const startedAt = performance.now();
        const handle = executeAttempt(job, handler, lease.signal, currentGen);
        const outcome = await settleWithin(handle, lease.signal);
        const attempt = job.attempt;
        const running = runningEvent(job, attempt);
        // 执行权与补账分开：进程内的执行器没确认停下、或登记过的执行进程还活着，租约都不放、下一轮不开、重放不许。
        const inProcess = inProcessStopped(outcome);
        const unconfirmed = typeof outcome.cleanup === 'string' && outcome.cleanup !== 'complete';
        const marks = inProcess || unconfirmed ? { executorRunning: true, ...(unconfirmed && { executorUnconfirmed: true }) } : {};
        const target = { id: job.id, gen: currentGen };
        const stop = (status, details) => {
          finish(job, status, { ...details, ...marks }, lateReport(outcome), currentGen, { startedAt, auditProcesses: outcome.auditProcesses });
          const key = settleKey(job, attempt);
          // 进了待补账之后，执行器后来的登记直接并进待补账；收尾前就到了的登记现在补上
          handle.state.route = recover => settleWithRetry(target, attempt, key, { costPending: { recover } });
          if (handle.state.buffered !== undefined) handle.state.route(handle.state.buffered);
          followLate(target, attempt, key, outcome);
        };
        const gone = processesGone(running);
        hold = inProcess && gone ? Promise.all([inProcess, gone]) : inProcess ?? gone;
        if (signal.aborted) {
          stop('canceled', { reason: 'canceled' });
          return job;
        }
        if (lease.signal.reason !== 'preempted') {
          if (outcome.error !== undefined) job.error = outcome.error;
          if (outcome.result !== undefined) job.result = outcome.result;
          stop(outcome.status);
          return job;
        }
        stop('stopped', { reason: 'preempted' });
        if (inProcess) await inProcess; // 被抢占的作业等进程内的旧执行器停下，租约一直拿着
        // 自动续跑前确认旧执行已停：进程树没确认清理干净、或登记的执行进程还活着，就不开下一轮
        const blocked = unconfirmed ? '执行器的进程树没能确认清理干净' :
          liveProcesses(running).length > 0 ? `这一轮登记的进程 ${liveProcesses(running)[0].pid} 仍在运行` : null;
        if (blocked) {
          settleWithRetry(target, attempt, settleKey(job, attempt), null, { note: { restartBlocked: `${blocked}；确认停下之后再手动重放。` } });
          return job;
        }
        hold = gone ? hold : undefined;
        const nextGen = withGenLock(currentGen, locked => {
          const claimedNext = claimUnderLock(job, job.attempt + 1, locked);
          return afterClaim(claimedNext, () => {
            nextAttempt(job);
            saveUnderLock(job, locked);
            return claimedNext;
          });
        });
        const activeEntry = active.get(currentGen.token);
        if (activeEntry) {
          active.delete(currentGen.token);
          activeEntry.gen = nextGen;
          active.set(nextGen.token, activeEntry);
        }
        currentGen = nextGen;
      } finally {
        if (hold && lease) hold.then(() => lease.release());
        else lease?.release();
      }
    }
  }

  // 停止信号之后最多等 settleGraceMs；等满了交回待补账，执行器最终的结局留在 late 里，之后的步骤不再改作业记录。
  function settleWithin(handle, signal) {
    const { promise, state } = handle;
    return new Promise(resolve => {
      let timer;
      const onAbort = () => {
        timer = setTimeout(() => {
          state.detached = true;
          resolve({ status: 'failed', costPending: {}, late: promise });
        }, settleGraceMs);
      };
      promise.then(outcome => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(outcome);
      });
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  // state.route 在这一轮进了待补账之后由收尾设置；之前到的登记先放在 state.buffered。
  function executeAttempt(job, handler, signal, gen) {
    const state = { detached: false, route: undefined, buffered: undefined };
    return { promise: runAttempt(job, handler, signal, gen, state), state };
  }

  async function runAttempt(job, handler, signal, gen, state) {
    const pending = new Set();
    const auditProcesses = [];
    let acceptingSteps = true;
    async function measure(name, run) {
      if (!acceptingSteps || state.detached) throw new Error('作业执行器已经返回。');
      signal.throwIfAborted();
      if (typeof name !== 'string' || !name || typeof run !== 'function') throw new TypeError('步骤需要名称和执行函数。');
      const entry = { name, attempt: job.attempt, startEvent: addEvent(job, 'step-start', { name }) };
      job.steps.push(entry);
      saveGen(job, gen);
      let status = 'failed';
      let durationMs;
      try {
        const started = clock();
        if (!Number.isFinite(started)) throw new Error('步骤计时需要有限的毫秒读数。');
        let result;
        try {
          result = await run();
          if (signal.aborted) {
            // 中止之后才拿到的结果不往下交，但它带的用量要跟着错误交回去结算。
            if (!isPlainObject(result) || !['cost', 'costPending', 'lateCost'].some(key => Object.hasOwn(result, key))) signal.throwIfAborted();
            const { cost, costPending, lateCost } = result;
            throw Object.assign(new Error('作业已中止。', { cause: signal.reason }), { cost, costPending, lateCost });
          }
        } catch (error) {
          try {
            const ended = clock();
            if (Number.isFinite(ended) && ended >= started && Number.isFinite(ended - started)) {
              durationMs = ended - started;
            }
          } catch (clockError) { report(clockError, 'queue.step-clock-read'); }
          throw error;
        }
        const ended = clock();
        if (!Number.isFinite(ended) || ended < started || !Number.isFinite(ended - started)) {
          throw new Error('步骤计时需要有限且单调的毫秒读数。');
        }
        durationMs = ended - started;
        status = 'succeeded';
        return result;
      } finally {
        if (!state.detached) {
          entry.status = signal.aborted ? 'stopped' : status;
          if (durationMs !== undefined) entry.durationMs = durationMs;
          entry.endEvent = addEvent(job, 'step-end', { name, status: entry.status });
          saveGen(job, gen);
        }
      }
    }
    function step(name, run) {
      const measured = measure(name, run);
      pending.add(measured);
      const remove = () => pending.delete(measured);
      measured.then(remove, remove);
      return measured;
    }
    try {
      signal.throwIfAborted();
      const snapshot = workspace.openSnapshot(job.snapshot);
      const intermediateDir = workspace.intermediateDir(job.id, job.attempt, job.instance);
      fs.mkdirSync(intermediateDir, { recursive: true });
      // 找回标识开跑时就落盘（写在这一轮的 running 事件上），进程崩溃后重放也拿得到；写盘失败照实抛出，执行器不得继续派发。
      // 这一轮已进待补账之后到的登记并进待补账，执行器已返回、收尾还没写盘时到的先记下，收尾时补上。
      const attempt = job.attempt;
      const registerRecovery = recover => {
        const value = { ...jsonValue(recover), instance: job.instance ?? null, attempt };
        if (state.route) return state.route(value);
        if (state.detached || !acceptingSteps) {
          state.buffered = value;
          return undefined;
        }
        runningEvent(job, attempt).recover = value;
        saveGen(job, gen);
        return undefined;
      };
      // 执行器起的外部进程（组）：记下进程号与起始标记，队列进程崩溃后别的进程也能判断它还在不在。
      const registerProcess = ({ pid, group = false } = {}) => {
        if (!Number.isSafeInteger(pid) || pid < 2 || typeof group !== 'boolean') throw new TypeError('登记的执行进程无效。');
        const event = runningEvent(job, attempt);
        event.processes = [...(event.processes ?? []), { pid, group, startMark: processStartMark(pid) }];
        saveGen(job, gen);
      };
      const recordProcessAudit = entry => {
        if (!isPlainObject(entry)) throw new TypeError('进程审计条目必须是普通对象。');
        if ((entry.jobId !== undefined && entry.jobId !== job.id) || (entry.attempt !== undefined && entry.attempt !== attempt)
          || (entry.instance !== undefined && job.instance !== undefined && entry.instance !== job.instance)) {
          throw Object.assign(new Error('进程审计条目的 jobId/attempt/instance 与当前作业轮次不符。'), { code: 'contract.bad-value' });
        }
        auditProcesses.push(jsonValue({ ...entry, jobId: job.id, attempt, ...(job.instance !== undefined && { instance: job.instance }) }));
      };
      const withAudit = out => (auditProcesses.length ? { ...out, auditProcesses } : out);
      const result = await handler({ job: structuredClone(job), signal, step, snapshot, registerRecovery, registerProcess,
        recordProcessAudit, processAuditCollector: recordProcessAudit,
        inputPath: relative => {
          safePath(snapshot.dir, relative);
          return workspace.resolve(`${path.relative(workspace.root, snapshot.dir).split(path.sep).join('/')}/${relative}`);
        },
        intermediateDir });
      if (isPlainObject(result) && Object.hasOwn(result, 'costPending')) {
        const { cost, costPending, lateCost, ...rest } = result;
        return withAudit({ status: 'succeeded', result: jsonValue(rest), costPending: isPlainObject(costPending) ? costPending : {}, lateCost });
      }
      if (isPlainObject(result) && Object.hasOwn(result, 'cost')) {
        const { cost, ...rest } = result;
        const saved = jsonValue(rest);
        try {
          if (cost !== undefined) saved.cost = jsonValue(cost);
        } catch (error) {
          return withAudit({ status: 'succeeded', result: saved, ledgerError: `执行器回报的 cost 无效：${message(error)}` });
        }
        return withAudit({ status: 'succeeded', result: saved, cost: saved.cost });
      }
      return withAudit({ status: 'succeeded', ...(result !== undefined && { result: jsonValue(result) }) });
    } catch (error) {
      const cleanup = typeof error?.cleanup === 'string' ? { cleanup: error.cleanup } : {};
      const auditTail = auditProcesses.length ? { auditProcesses } : {};
      if (isPlainObject(error?.costPending)) {
        return { status: 'failed', error: message(error), costPending: error.costPending, lateCost: error.lateCost, ...cleanup, ...auditTail };
      }
      return { status: 'failed', error: message(error), cost: error?.cost, ...cleanup, ...auditTail };
    } finally {
      acceptingSteps = false;
      await Promise.allSettled(pending);
    }
  }

  function launch(job, handler, gen) {
    const controller = new AbortController();
    const record = { id: job.id, gen, controller, promise: null };
    const promise = Promise.resolve().then(() => execute(job, handler, controller.signal, record.gen)).finally(() => active.delete(record.gen.token));
    record.promise = promise;
    active.set(gen.token, record);
    return promise.then(result => structuredClone(result));
  }

  function getHandler(job) {
    const handler = Object.hasOwn(handlers, job.handler) && handlers[job.handler];
    if (typeof handler !== 'function') throw new TypeError(`缺少作业执行器 ${job.handler}。`);
    return handler;
  }

  function runJob(id) {
    const claimed = withFileLock(jobFile(id), locked => {
      const job = readLockedJob(id, locked);
      if (job.status !== 'queued') throw new Error('只能启动排队中的作业。');
      const handler = getHandler(job);
      scheduler.request(job.request);
      const gen = claimUnderLock(job, job.attempt, locked);
      return { job, handler, gen };
    });
    return launch(claimed.job, claimed.handler, claimed.gen);
  }

  function replay(id) {
    try {
      reconcileLedger();
    } catch {
      // 补旧账失败不挡执行；读账仍严格报错，新轮追加失败也会在终态记录原因。
    }
    const claimed = withFileLock(jobFile(id), locked => {
      const job = readLockedJob(id, locked);
      if (findActiveForDir(path.dirname(locked()))) throw new Error('作业仍由本进程执行。');
      const handler = getHandler(job);
      scheduler.request(job.request);
      const owner = ownerLocked(job, locked);
      if (job.status === 'queued' && owner === undefined) {
        const gen = claimUnderLock(job, job.attempt, locked);
        return { job, handler, gen };
      }
      if (!terminal.has(job.status) && (owner === undefined || isAlive(owner))) throw new Error('作业仍由执行进程领取。');
      // 手动重放与崩溃后重放都先确认上一轮的执行已经停了，确认不了就拒绝
      const busy = stillRunning(job, job.attempt, owner);
      if (busy) throw new Error(`作业上一轮的执行仍在运行，确认不了它已停下：${busy}。确认停下之后才能重放。`);
      const gen = claimUnderLock(job, job.attempt + 1, locked);
      return afterClaim(gen, () => {
        if (job.status === 'running') {
          for (const step of job.steps.filter(step => step.attempt === job.attempt && !step.endEvent)) {
            step.status = 'stopped';
            step.endEvent = addEvent(job, 'step-end', { name: step.name, status: 'stopped' });
          }
          // 远程已开跑的轮次（登记过找回标识，或旧实例的远程执行器）用量未知：经唯一入口按待补账收尾，不记零
          finishLocked(job, 'stopped', { reason: 'interrupted' }, {}, locked);
        } else if (job.status === 'queued') {
          finishLocked(job, 'canceled', { reason: 'interrupted' }, undefined, locked);
        }
        nextAttempt(job);
        saveUnderLock(job, locked);
        return { job, handler, gen };
      });
    });
    return launch(claimed.job, claimed.handler, claimed.gen);
  }

  function cancelJob(id) {
    const direct = findActiveForDir(path.dirname(jobFile(id)));
    if (direct) {
      direct.controller.abort('canceled');
      return direct.promise.then(job => structuredClone(job));
    }
    const canceled = withFileLock(jobFile(id), locked => {
      const job = readLockedJob(id, locked);
      const runningEntry = findActiveForDir(path.dirname(locked()));
      if (runningEntry) return { runningEntry };
      if (job.status === 'canceled') return { job };
      if (job.status !== 'queued') throw new Error('当前作业状态不能取消。');
      const gen = claimUnderLock(job, job.attempt, locked);
      afterClaim(gen, () => finishLocked(job, 'canceled', { reason: 'canceled' }, undefined, locked));
      return { job };
    });
    if (canceled.runningEntry) {
      canceled.runningEntry.controller.abort('canceled');
      return canceled.runningEntry.promise.then(job => structuredClone(job));
    }
    return Promise.resolve(canceled.job);
  }

  function waitForJob(id, { timeoutMs = 30000 } = {}) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647) {
      throw new RangeError('长轮询超时必须是有效的整数毫秒。');
    }
    const view = job => ({ id, status: job.status, events: job.events.slice(-5) });
    const initial = readJob(id);
    if (terminal.has(initial.status) || timeoutMs === 0) return Promise.resolve(view(initial));
    return new Promise((resolve, reject) => {
      function check(timedOut) {
        try {
          const job = readJob(id);
          if (!timedOut && !terminal.has(job.status)) return;
          resolve(view(job));
        } catch (error) {
          reject(error);
        }
        clearTimeout(deadline);
        clearInterval(poll);
      }
      const deadline = setTimeout(check, timeoutMs, true);
      const poll = setInterval(check, 25, false); // 毫秒
    });
  }

  function reconcileLedger(options) {
    const file = ledgerFile();
    recoverPending();
    const scanned = scanAll();
    const rows = readJobLedger(file, options);
    const keys = new Set(rows.filter(row => !row.legacyApiRow).map(rowKey));
    let repaired = false;
    for (const { job } of scanned) {
      for (const event of job.events) {
        if (!terminal.has(event.type) || !event.settlement) continue;
        const { settlement } = event;
        const key = rowKey(settlement);
        if (keys.has(key)) continue;
        if (settlement.jobId !== job.id || settlement.attempt !== event.attempt || settlement.status !== event.type ||
            settlement.instance !== job.instance) {
          throw new Error(`作业 ${job.id}/${event.attempt} 的结算载荷与终态事件不一致。`);
        }
        appendRow(settlement);
        keys.add(key);
        repaired = true;
      }
    }
    return repaired ? readJobLedger(file, options) : rows;
  }

  // 汇总：账本合计之外报出待补账的轮次数。账本行与待补账状态要出自同一次快照：扫到「作业里已结算、账本里还没有这一行」
  // 或扫完之后账本又变了，就重来；complete 只在待补账轮次数为 0 时为 true。
  function summarizeLedger(options) {
    for (let tries = 0; tries < 8; tries += 1) {
      const rows = reconcileLedger(options);
      const keys = new Set(rows.filter(row => !row.legacyApiRow).map(rowKey));
      let pendingSettlements = 0;
      let unsettledRow = false;
      const namesBefore = jobDirNames();
      const scanned = scanAll();
      // 扫描期间有目录被改名归档或新建：这一次看到的可能少了一个实例，重扫
      if (scanned.changed || jobDirNames() !== namesBefore) continue;
      for (const { job } of scanned) {
        for (const event of job.events) {
          if (!terminal.has(event.type)) continue;
          if (event.pendingSettlement) pendingSettlements += 1;
          else if (event.settlement && !keys.has(rowKey(event.settlement))) unsettledRow = true;
        }
      }
      if (unsettledRow || readJobLedger(ledgerFile(), options).length !== rows.length) continue;
      // 认不出的作业记录里可能有待补账，合计同样不完整
      return { ...summarizeJobLedger(rows), pendingSettlements, unreadableJobRecords: scanned.skipped,
        complete: pendingSettlements === 0 && scanned.skipped === 0 };
    }
    throw new Error('汇总期间账本与待补账一直在变，没能取到一致的快照，请稍后再汇总。');
  }

  // 终渲前报价：给 draftJobId 就从账本取那个草稿作业（当前名下那一代实例）最近一次成功轮次的实测（渲帧数、显卡秒、墙钟），其余参数同 quoteFromDraft。
  function quoteJobFromDraft({ draftJobId, ...draft } = {}) {
    if (draftJobId === undefined) return quoteFromDraft(draft);
    let instance;
    let known = false;
    try {
      instance = readJob(draftJobId).instance;
      known = true;
    } catch (error) { if (error?.code !== 'ENOENT') report(error, 'queue.draft-job-read'); } // 记录不在了按作业号取；其他故障留诊断。
    let row;
    for (const candidate of reconcileLedger()) {
      if (candidate.jobId !== draftJobId || (known && candidate.instance !== instance)) continue;
      if (candidate.status === 'succeeded' && candidate.gpuKnown && candidate.attempt > (row?.attempt ?? 0)) row = candidate;
    }
    if (!row) throw new Error(`账本里没有草稿作业 ${draftJobId} 的实测成本：它要成功跑完并回报显卡秒。`);
    return quoteFromDraft({ ...draft, draftFrames: row.renderedFrames, draftGpuSeconds: row.gpuSeconds, draftWallMs: row.wallMs });
  }

  function reconcileProcessAudit() {
    if (processAuditDir === null) return { flushed: 0, pending: 0 };
    let flushed = 0, pending = 0;
    for (const { job, file } of scanAll()) {
      if (!job.events.some(event => event.processAuditPending && event.processAudit)) continue;
      withFileLock(file, locked => {
        const current = readLockedJob(job.id, locked);
        let changed = false;
        for (const event of current.events) {
          if (!event.processAuditPending || !event.processAudit) continue;
          if (flushEventProcessAudit(event)) { flushed += 1; changed = true; }
          else pending += 1;
        }
        if (changed) saveUnderLock(current, locked);
      });
    }
    return { flushed, pending };
  }

  function readJobProcessAudit(id, attempt, instance) {
    if (processAuditDir === null) throw new Error('当前队列未配置宿主进程审计目录（processAuditDir）。');
    return readProcessAudit(processAuditDir, { jobId: id, attempt, instance, workspaceDir: workspace.root });
  }

  return Object.freeze({ close, enqueue, runJob, getJob: id => readJob(id), listJobs, jobFile, waitForJob, cancelJob, replay,
    ledgerFile, reconcileLedger, readLedger: reconcileLedger, summarizeLedger, quoteJobFromDraft, reconcileProcessAudit, readJobProcessAudit });
}

export function replayJob(jobFile, handlers, options) {
  const file = path.resolve(jobFile);
  const jobDir = path.dirname(file);
  const queueDir = path.dirname(jobDir);
  if (path.basename(file) !== 'job.json' || path.basename(queueDir) !== 'jobs') {
    throw new TypeError('作业文件需要位于工作区的 jobs/<id>/job.json。');
  }
  const id = checkJobId(path.basename(jobDir));
  return loadQueue(path.dirname(queueDir), { ...options, handlers }).replay(id);
}
