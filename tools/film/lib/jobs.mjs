// 北冥仓库 · 作品后台任务的启动、续跑、查询、事件与取消。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { STALE_MS, acquireLock, alive, lockPath } from '../../../engine/render/lib/lock.mjs';
import { validateArgs } from '../../lib/schema.mjs';
import { ROOT, rel } from './repo.mjs';
import { EXIT, FilmError, usage } from './exit.mjs';
import { killTree } from './proc.mjs';
import { retrySharing } from '../../remote/lib/transport.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const queued = attempt => ({ status: 'queued', pid: null, attempt, startedAt: null, endedAt: null, error: null, result: null });
const busy = () => new FilmError(EXIT.BUSY, 'job-active', '作品已有活动任务', '用 film job-status 查看，用 film job-cancel 请求停止');
const noJob = () => new FilmError(EXIT.USAGE, 'no-such-job', '任务号无效或任务不存在');
const active = status => status === 'running' || status === 'queued';
const escape = () => new FilmError(EXIT.USAGE, 'path-escape', '任务存储路径不能经过链接');

// 作品内的任务文件也必须留在作品内，尤其是可以由外部工具查询的事件和取消标记。
// 符号链接和多出来的硬链接都能把读写引到作品之外，管道之类会让读取卡住：只认目录，和「只有这一个名字」的普通文件。
export function entry(parent, name) {
  const file = path.join(parent, name);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isDirectory() && !(st.isFile() && st.nlink <= 1)) throw escape();
  return file;
}

// 检查和读写用同一个已打开的文件：之后目录里的这个名字被换成别的，也读写不到别处。
export function openInside(parent, name, flags = fs.constants.O_RDONLY) {
  let fd;
  try { fd = fs.openSync(entry(parent, name), flags | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0), 0o644); } catch (e) {
    throw e.code === 'ELOOP' ? escape() : e;
  }
  const st = fs.fstatSync(fd);
  // 链接数为 0 是正常的：写入方刚用改名换掉了这个文件。
  if (st.isFile() && st.nlink <= 1) return fd;
  fs.closeSync(fd);
  throw escape();
}

export function readInside(parent, name) {
  const fd = openInside(parent, name);
  try { return fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
}
const readJson = (parent, name) => JSON.parse(readInside(parent, name));

// 先写进一个独占新建、名字猜不到的临时文件，再改名过去：事先摆在目录里的链接接不到这次写入。
export function writeInside(parent, name, text) {
  const tmp = path.join(parent, `${name}.${randomUUID()}.tmp`);
  fs.writeFileSync(tmp, text, { flag: 'wx' });
  // Windows 上别的进程正开着目标文件（查询方在读状态）时改名会被拒绝；对方读完就关，等一下再换。
  retrySharing(() => fs.renameSync(tmp, path.join(parent, name)));
}

// 工作进程把自己钉在任务目录里：进去之后按系统报的真实位置核对它正好在作品目录下三级（out/jobs/任务号），之后只用相对名字读写。
// 路径上哪一级事后被换成链接，相对当前目录的读写也跟不过去。返回还原当前目录的函数。
export function pinJobDir(dir) {
  const back = process.cwd(), real = fs.realpathSync.native, up3 = p => path.dirname(path.dirname(path.dirname(p)));
  const restore = () => { try { process.chdir(back); } catch { /* 原来的目录已经不在 */ } };
  process.chdir(dir);
  let inside = false;
  try { inside = up3(real('.')) === real(up3(dir)); } catch { /* 查不了就当不在作品里 */ }
  if (inside) return restore;
  restore();
  throw escape();
}

// 系统记的进程启动时刻（毫秒）。进程号会被再分给别的进程，「进程号 + 启动时刻」才认得出是不是同一个。查不到返回 null。
export function processStart(pid) {
  // shortcut: Windows 上不查进程启动时间，失联但还活着的工作进程要人工确认后结束；要自动接管时改用 Get-Process 的 StartTime
  if (process.platform === 'win32') return null;
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    const at = Date.parse(out.trim() + ' UTC');
    return Number.isFinite(at) ? at : null;
  } catch { return null; }
}
// 系统时钟被校过时，同一个进程两次查到的启动时刻会差一点；差在两秒内算同一个。
const sameStart = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 2000;

export const jobsRoot = filmDir => entry(entry(path.resolve(filmDir), 'out'), 'jobs');

function jobDir(filmDir, id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw noJob();
  const dir = entry(jobsRoot(filmDir), id);
  if (!fs.existsSync(entry(dir, 'state.json'))) throw noJob();
  return dir;
}

export function resolveTaskModule(module) {
  validateArgs({ positionals: [{ name: 'module', path: true, required: true }] }, { module }, { root: ROOT });
  const file = path.resolve(ROOT, module);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw usage('任务模块必须是仓库内的文件');
  return fs.realpathSync(file);
}

function activeOwner(root) {
  try { return readJson(root, path.basename(lockPath('active'))); } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return null;
    throw e;
  }
}

// 短锁只保护“检查、准备、确认启动”，工作期间的 active.lock 始终由工作进程持有。
async function withLaunchLock(root, launch) {
  fs.mkdirSync(root, { recursive: true });
  let release;
  entry(root, 'launch.lock'); // 锁文件被换成管道会让加锁卡在读上：先认一遍
  try { release = acquireLock(path.join(root, 'launch')); } catch (e) {
    if (e.code === 'busy.output-locked') throw busy();
    throw e;
  }
  try { return await launch(); } finally { release(); }
}

async function launchWorker(dir, attempt) {
  const state = queued(attempt);
  writeInside(dir, 'state.json', JSON.stringify(state));
  let child;
  try {
    child = spawn(process.execPath, [path.join(ROOT, 'tools', 'film', 'lib', 'worker.mjs'), dir], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    let spawnError;
    child.once('error', e => { spawnError = e; });
    child.unref();
    const deadline = AbortSignal.timeout(10000);
    for (;;) {
      const current = readJson(dir, 'state.json');
      if (current.status !== 'queued') {
        if (current.error?.code === 'busy.job-active') throw busy();
        return { jobId: path.basename(dir), dir, pid: child.pid, status: current.status };
      }
      if (spawnError || child.exitCode !== null || child.signalCode !== null || deadline.aborted) {
        throw new FilmError(EXIT.RUN, 'job-start', spawnError?.message || '工作进程未能在启动期限内就绪');
      }
      await sleep(25); // 短轮询只等启动确认，不等待任务完成。
    }
  } catch (e) {
    if (e.exitCode === EXIT.BUSY) throw e;
    if (child?.pid && alive(child.pid)) await killTree(child.pid);
    if (readJson(dir, 'state.json').status === 'queued') {
      writeInside(dir, 'state.json', JSON.stringify({ ...state, status: 'failed', endedAt: new Date().toISOString(), error: { code: e.code || 'failure.job-start', message: e.message } }));
    }
    throw e;
  }
}

export async function startJob(filmDir, { kind, module, export: exportName, args = {} }) {
  const file = resolveTaskModule(module);
  if (!kind || typeof kind !== 'string' || !exportName || typeof exportName !== 'string') throw usage('任务需要类型与导出函数名');
  const root = jobsRoot(filmDir);
  return withLaunchLock(root, () => {
    if (alive(activeOwner(root)?.pid)) throw busy();
    const jobId = randomUUID();
    const dir = path.join(root, jobId);
    const body = { jobId, kind, module: rel(file), export: exportName, args };
    fs.mkdirSync(dir);
    try {
      const job = { ...body, createdAt: new Date().toISOString() };
      fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job), { flag: 'wx' });
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return launchWorker(dir, 1);
  });
}

export async function resumeJob(filmDir, jobId) {
  const dir = jobDir(filmDir, jobId);
  const root = path.dirname(dir);
  return withLaunchLock(root, async () => {
    const current = readJob(filmDir, jobId);
    if (!['failed', 'cancelled', 'stale'].includes(current.status)) throw usage('只能续跑失败、已取消或失联的任务');
    const here = current.host === os.hostname();
    // 记下的进程号还活着、启动时刻又没对不上，就当它还是上一次留下的那个。
    const left = !here ? [] : (current.orphans ?? []).filter(o => {
      const now = alive(o.pid) ? processStart(o.pid) : NaN;
      return alive(o.pid) && !(Number.isFinite(o.start) && Number.isFinite(now) && !sameStart(now, o.start));
    }).map(o => o.pid);
    if (left.length) {
      throw new FilmError(EXIT.BUSY, 'job-active', `上一次尝试留下的进程可能还在跑：${left.join('、')}`,
        '先确认这些进程号还是这个任务留下的（进程号可能已经被别的程序占用）；是就结束它们，再续跑');
    }
    const owner = activeOwner(root);
    // 别的机器建的锁，这里的进程号对不上号：不碰进程。锁还新鲜就是那边还在跑——不改状态、不删取消标记；过期了才交给工作进程接管。
    if (owner && owner.host !== os.hostname() && Date.now() - (fs.lstatSync(lockPath(path.join(root, 'active')), { throwIfNoEntry: false })?.mtimeMs ?? 0) < STALE_MS) throw busy();
    if (owner?.host === os.hostname() && alive(owner.pid)) {
      // 心跳失联的进程可能仍活着。确认它持有本任务的锁，退出后才能交接检查点。
      if (!current.stale || owner.pid === process.pid || owner.pid !== current.pid || owner.argv?.[0] !== dir) throw busy();
      // 只有「进程号和启动时刻都对得上工作进程自己记下的」才结束它。对不上或查不到，都可能是这个号换了主人：不动它，也不接管。
      if (!here || !sameStart(processStart(owner.pid), current.pidStart)) {
        throw new FilmError(EXIT.BUSY, 'job-active', `确认不了进程 ${owner.pid} 还是不是这个任务的工作进程`,
          `是就先结束它；不是就删掉 ${lockPath(path.join(root, 'active'))}，再续跑`);
      }
      if (!(await killTree(owner.pid)).exited) throw busy();
      if (readJob(filmDir, jobId).status === 'done') throw usage('任务已经完成');
    }
    fs.rmSync(entry(dir, 'cancel.json'), { force: true });
    return launchWorker(dir, current.attempt + 1);
  });
}

function eventLines(dir) {
  let body;
  try { body = readInside(dir, 'events.ndjson'); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const lines = body.split('\n');
  lines.pop(); // 写入方可能正在追加，游标只计有完整换行的记录。
  return lines;
}

export function readJob(filmDir, jobId) {
  const dir = jobDir(filmDir, jobId);
  const { kind, createdAt } = readJson(dir, 'job.json');
  let state = readJson(dir, 'state.json');
  // 工作进程写完终态才退出：读到「在跑」、进程却已经不在时再读一次，终态要是已经写下就以它为准。
  if (state.status === 'running' && state.host === os.hostname() && !alive(state.pid)) state = readJson(dir, 'state.json');
  const heartbeat = fs.statSync(entry(dir, 'heartbeat'), { throwIfNoEntry: false });
  const lastBeat = heartbeat?.mtimeMs ?? Date.parse(state.startedAt);
  // 进程号只在工作进程所在的那台机器上有意义；别的机器上跑的任务只看心跳。
  // 排队超过启动期限还没人接手，是启动方中途退出了：同样算失联，可以续跑。
  const stale = state.status === 'running' ? (state.host === os.hostname() && !alive(state.pid)) || Date.now() - lastBeat > 15000
    : state.status === 'queued' && Date.now() - fs.statSync(path.join(dir, 'state.json')).mtimeMs > 15000;
  return { jobId, kind, ...state, status: stale ? 'stale' : state.status, stale, createdAt,
    heartbeatAt: heartbeat?.mtime.toISOString() ?? null, events: eventLines(dir).length };
}

export function readEvents(filmDir, jobId, { cursor = 0, limit = 200 } = {}) {
  if (![cursor, limit].every(n => Number.isSafeInteger(n) && n >= 0)) throw usage('事件游标和条数必须是非负整数');
  const events = eventLines(jobDir(filmDir, jobId)).slice(cursor, cursor + limit).map(line => JSON.parse(line));
  return { events, nextCursor: cursor + events.length };
}

export function cancelJob(filmDir, jobId) {
  const dir = jobDir(filmDir, jobId);
  const { status } = readJob(filmDir, jobId);
  const requested = active(status);
  if (requested) {
    try { fs.writeFileSync(entry(dir, 'cancel.json'), '{}', { flag: 'wx' }); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  return { requested, status };
}

export async function waitJob(filmDir, jobId, { onEvent, pollMs = 250, timeoutMs = 0 } = {}) {
  const start = process.hrtime.bigint();
  let cursor = 0;
  for (;;) {
    const job = readJob(filmDir, jobId);
    if (onEvent && cursor < job.events) {
      const page = readEvents(filmDir, jobId, { cursor, limit: job.events - cursor });
      for (const event of page.events) await onEvent(event);
      cursor = page.nextCursor;
    }
    if (!active(job.status)) return job;
    const remaining = timeoutMs - Number(process.hrtime.bigint() - start) / 1e6;
    if (timeoutMs > 0 && remaining <= 0) throw new FilmError(EXIT.TIMEOUT, 'job-wait', '等待任务结束超时');
    await sleep(timeoutMs > 0 ? Math.min(remaining, pollMs) : pollMs);
  }
}

export function listJobs(filmDir) {
  const root = jobsRoot(filmDir);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && UUID.test(e.name) && fs.existsSync(entry(path.join(root, e.name), 'state.json')))
    .map(e => readJob(filmDir, e.name))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}
