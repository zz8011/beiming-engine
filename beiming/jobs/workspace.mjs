import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { checkJobId, codedError, safePath } from '../../core/jobs/sandbox-collect.mjs';

export { checkJobId, safePath };

const inputExcluded = new Set(['rev', 'snapshots', 'intermediate', 'deliver', 'jobs', 'cache']);
const keepPolicies = new Set(['none', 'failed-only', 'all']);
const filmIdPattern = /^[a-z][a-z0-9_-]*$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
// 作业实例：<序号>-<8 位十六进制>，由 queue.mjs 在建作业时生成。
export const instancePattern = /^(\d+)-[0-9a-f]{8}$/;
const regularRead = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

export function checkKeep(keep) {
  if (!keepPolicies.has(keep)) throw new RangeError('中间产物保留策略无效。');
}

function checkRev(rev) {
  if (!Number.isSafeInteger(rev) || rev < 0) throw new RangeError('修订号必须是非负安全整数。');
}

// macOS 等系统上读进程表一律用绝对路径，不受调用方 PATH 影响。
const PS = '/bin/ps';
const sleeper = new Int32Array(new SharedArrayBuffer(4));
// 进程组判「已停」的第二次确认前等多久：一次进程表扫描（Linux 扫 /proc、macOS 调一次 ps）在几千个进程的机器上是几毫秒到几十毫秒；
// 组员 fork 出后继再退出时，后继在 fork 返回前就已在进程表里，漏看只会发生在同一次扫描之内。隔 100 毫秒再扫一遍，比一次扫描
// 长一个数量级，第一次漏掉的后继这时一定看得见。只在第一次判为「没有活成员」时才等，平常不花这个时间。
export const GROUP_RECHECK_MS = 100;
const sleepSync = ms => Atomics.wait(sleeper, 0, 0, ms);

// Linux：线程组里还有没有活线程。主线程退出后 /proc/<pid>/stat 也显示 Z，别的线程可能还在跑。
// 交回 true（全部线程都退出了或进程已不在）、false（还有活线程）、null（读不了，拿不准）。
function linuxThreadsFinished(pid) {
  let tasks;
  try {
    tasks = fs.readdirSync(`/proc/${pid}/task`);
  } catch (error) {
    return error.code === 'ENOENT' || error.code === 'ESRCH' ? true : null;
  }
  for (const tid of tasks) {
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; // 这个线程刚退出
      return null;
    }
    const state = stat.slice(stat.lastIndexOf(')') + 2)[0];
    if (state !== 'Z' && state !== 'X') return false;
  }
  return true;
}

// 读一个进程的状态与起始标记：交回 { state, mark }，进程不在或读不到交回 null。state 是单个字母（Z 僵尸、X 已死），读不到是 null。
// Linux 读 /proc/<pid>/stat；macOS 等用 ps -o stat=,lstart=（与取起始标记同一条途径）；Windows 只有创建时刻，没有僵尸的概念。
function readProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return { state: fields[0] || null, mark: fields[19] ? `linux:${fields[19]}` : null };
    }
    if (process.platform === 'win32') {
      const probe = childProcess.spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToFileTimeUtc()`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
      const mark = probe.status === 0 ? probe.stdout.trim() : '';
      return mark ? { state: null, mark: `win32:${mark}` } : null;
    }
    const probe = childProcess.spawnSync(PS, ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 10_000 });
    const line = probe.status === 0 ? probe.stdout.trim() : '';
    if (!line) return null;
    const [stat, ...rest] = line.split(/\s+/);
    const lstart = line.slice(line.indexOf(stat) + stat.length).trim();
    return { state: stat ? stat[0] : null, mark: lstart && rest.length ? `${process.platform}:${lstart}` : null };
  } catch {
    return null;
  }
}

// 僵尸（已退出、还没被父进程回收）与已死的进程不会再做任何事，判活时按已停处理：不在乎部署环境有没有替孤儿收尸的 init。
// Linux 上状态是 Z 还要确认线程组里没有别的活线程。交回 true（已停）、false（还活着）、null（拿不准）。
function processFinished(pid, state) {
  if (state !== 'Z' && state !== 'X') return false;
  return process.platform === 'linux' ? linuxThreadsFinished(pid) : true;
}

// 进程组里有没有活成员：'live'、'none'、'unknown'（任何一步读不了都算拿不准）。
function groupLiveness(pgid) {
  try {
    if (process.platform === 'linux') {
      let unknown = false;
      for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        let stat;
        try {
          stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
        } catch (error) {
          if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; // 读的途中退出了
          unknown = true;
          continue;
        }
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(fields[2]) !== pgid) continue;
        const done = processFinished(Number(name), fields[0]);
        if (done === false) return 'live';
        if (done === null) unknown = true;
      }
      return unknown ? 'unknown' : 'none';
    }
    const probe = childProcess.spawnSync(PS, ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8', timeout: 10_000 });
    if (probe.status !== 0 || probe.error) return 'unknown';
    const states = probe.stdout.split('\n').map(line => line.trim().split(/\s+/)).filter(([group]) => Number(group) === pgid).map(([, stat]) => stat?.[0] ?? null);
    return states.some(state => state !== 'Z' && state !== 'X') ? 'live' : 'none';
  } catch {
    return 'unknown';
  }
}

// 进程的起始标记：进程号被复用时它会变，用来认出「同号的已经不是原来那个进程」。拿不到交回 null。只做比较，不和当前时刻比。
export function processStartMark(pid) {
  return readProcess(pid)?.mark ?? null;
}

// 登记过的执行进程（或进程组）还在不在：不在、只剩僵尸或已死、或同号的进程起始标记对不上（号已被复用），才算「已停」。
// 进程组：组里还有成员时系统不会把这个号分给新进程，所以组还在、首领已经不在也算还在；组里只剩僵尸成员算已停。
// 拿不到起始标记或状态时按「还在」处理。
// 进程组判已停要连续两次（间隔 GROUP_RECHECK_MS）都没有活成员；任何一步读不了、拿不准，都按还活着处理。
// wait 是两次确认之间的等待，测试注入它，不真睡。
export function processRecordAlive({ pid, group = false, startMark = null } = {}, { wait = sleepSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  const exists = target => {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      return true; // EPERM 等：在，只是不归我们管
    }
  };
  if (group && process.platform !== 'win32') {
    // 组号探不到：组里一个成员都没有，后继进程也加入不了一个不存在的组
    const check = () => (exists(-pid) ? groupLiveness(pid) : 'gone');
    let seen = check();
    if (seen === 'gone') return false;
    if (seen === 'none') {
      wait(GROUP_RECHECK_MS);
      seen = check();
      if (seen === 'gone' || seen === 'none') return false;
    }
    if (seen === 'unknown') return true;
    const leader = readProcess(pid);
    return !(leader?.mark && startMark && leader.mark !== startMark);
  }
  if (!exists(pid)) return false;
  const info = readProcess(pid);
  if (info === null) return exists(pid); // 探到在与读状态之间刚退出：再探一次，不在就是已停
  const done = processFinished(pid, info.state);
  if (done === true) return false;
  if (done === null) return true;
  return !(info.mark && startMark && info.mark !== startMark);
}

// ---- 误杀误删的硬性防护：所有发信号、所有删除都只经下面两个入口，结构测试守着没有绕过它们的调用 ----

// 本进程亲手起、登记过的进程（POSIX 上是独立进程组，组号即首领进程号）。只有登记过的才发得了信号。
// 每次登记发一个本进程内唯一的令牌（计数器），撤销时令牌对不上就不动：旧的收尾回调撤不掉同号的新一次启动。
const ownedProcesses = new Map();
let ownedToken = 0;
export function registerOwnedProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw codedError('jobs.signal-refused', `拒绝登记进程号 ${pid}。`);
  ownedToken += 1;
  ownedProcesses.set(pid, ownedToken);
  return ownedToken;
}
export function forgetOwnedProcess(pid, token) {
  if (ownedProcesses.get(pid) === token) ownedProcesses.delete(pid);
}

let ownGroup = null;
// 本进程所在的进程组号：Linux 读 /proc/self/stat，macOS 等用 /bin/ps；Windows 没有进程组。拿不到交回 null。
// 只缓存查到的值：查询失败不缓存，下次再查（否则一次失败之后，取消和超时都再也发不了组信号、杀不掉自己起的进程）。
function ownProcessGroup() {
  if (ownGroup !== null) return ownGroup;
  let found = null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      found = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
    } else if (process.platform !== 'win32') {
      const probe = childProcess.spawnSync(PS, ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8', timeout: 10_000 });
      if (probe.status === 0) found = Number(probe.stdout.trim());
    }
  } catch { /* 探测失败不缓存，下次再试 */ }
  if (Number.isSafeInteger(found) && found >= 1) ownGroup = found;
  return ownGroup;
}

// 发信号的唯一入口。target 是登记过的进程号；group 时对整组发（POSIX）。拒绝：0、1、负数与非整数，没登记过的，
// 本进程自己、本进程所在的组（拿不到本进程的组号时也拒绝）。Windows 上整棵树用 taskkill /T，同样只对登记过的进程号。
export function signalOwnedProcess(target, signal, { group = false } = {}) {
  const refuse = reason => { throw codedError('jobs.signal-refused', `拒绝向 ${target} 发信号：${reason}。`); };
  if (!Number.isSafeInteger(target) || target <= 1) refuse('进程号无效');
  if (target === process.pid) refuse('是本进程自己');
  if (!ownedProcesses.has(target)) refuse('不是本进程亲手起并登记过的进程');
  if (process.platform === 'win32') {
    if (group) {
      const killed = childProcess.spawnSync('taskkill', ['/PID', String(target), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
      return !killed.error && killed.status === 0;
    }
    process.kill(target, signal);
    return true;
  }
  if (group) {
    const own = ownProcessGroup();
    if (own === null) refuse('拿不到本进程所在的进程组号，无法确认目标不是自己的组');
    if (own === target) refuse('是本进程所在的进程组');
    process.kill(-target, signal);
    return true;
  }
  process.kill(target, signal);
  return true;
}

// 删除的唯一入口：target 解析真实路径后必须严格在 boundary（解析真实路径）之内，否则拒绝并报错。
// kind：'tree' 递归删目录或文件，'empty-dir' 只删空目录，'file' 删单个文件。目标的上一级已不在时什么也不做。
export function removeInside(boundary, target, kind) {
  if (!['tree', 'empty-dir', 'file'].includes(kind)) throw new TypeError('删除方式无效。');
  let root;
  try {
    root = fs.realpathSync(boundary);
  } catch (error) {
    if (error.code === 'ENOENT') return; // 边界目录都不在，里面没有东西可删
    throw error;
  }
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(target));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const real = path.join(parent, path.basename(target));
  const relative = path.relative(root, real);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw codedError('contract.bad-path', `拒绝删除 ${real}：不在 ${root} 之内。`);
  }
  if (kind === 'tree') fs.rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  else if (kind === 'empty-dir') fs.rmdirSync(real);
  else fs.unlinkSync(real);
}

// 领取文件与账本锁都靠它判断留下记录的进程还在不在。
export function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('作业执行进程记录损坏。');
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function makeDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

function openRegular(file) {
  const fd = fs.openSync(file, regularRead);
  if (fs.fstatSync(fd).isFile()) return fd;
  fs.closeSync(fd);
  throw codedError('contract.bad-path', '工作区输入必须是普通文件。');
}

export function readText(file) {
  const fd = openRegular(file);
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}


// Windows 上另一个进程正在读、改时间或替换同一路径时，rename / open / unlink 会短暂报共享冲突（EPERM、EACCES、EBUSY），退避重试即可。
// 父目录不可写是永久错误，不空等；重试用完仍失败就把原错误抛给调用方。
// 只读操作传 mode = R_OK：只要求文件本身可读，只读目录里的帧照样退避；文件在退避期间被删就让下一次尝试自己报 ENOENT。
export function retrySharing(file, run, retries = 16, mode = fs.constants.W_OK) {
  const reading = mode === fs.constants.R_OK;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return run();
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= retries) throw error;
      try {
        fs.accessSync(reading ? file : path.dirname(file), mode);
      } catch (denied) {
        // 探测自己撞上 EBUSY 也是瞬态冲突，不算「永久不可写」，接着退避
        if (denied.code !== 'EBUSY' && !(reading && denied.code === 'ENOENT')) throw error;
      }
      Atomics.wait(sleeper, 0, 0, Math.min(25, 2 + attempt * 2));
    }
  }
}

// 找回自己建的节点。isMine 按创建时就定下的唯一凭据认（带 UUID 的目录名、锁文件里的 UUID），不靠节点号，也没有「建完再取样」的空档。
// 持有期间父目录可能被改名轮换、原路径重建：原路径上不是自己的就不碰，到上一级的兄弟目录里找回自己的那个；找不到返回 undefined。
// shortcut: 兄弟目录逐个探一遍，只在轮换后才走到；上一级有上万个目录时会慢，那时改成由调用方传入轮换后的去向。
// mustList：找的是锁。上一级还在却一直列不出来时报错，不能当成「没有」悄悄留下一把活锁；暂存目录找不回就留给 prune。
export function locateOwned(file, isMine = candidate => Boolean(fs.lstatSync(candidate, { throwIfNoEntry: false })), mustList = false) {
  let siblingError;
  const owned = (candidate, sibling) => {
    try {
      return retrySharing(candidate, () => isMine(candidate), 12, fs.constants.R_OK);
    } catch (error) {
      // 不存在、不是目录：确定不是自己的。无关兄弟目录读不了时先跳过接着找；若遍历全部兄弟也没找到自己的锁，再把该错误抛给调用方。
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error?.code)) return false;
      if (sibling && typeof error?.code === 'string' && !error.code.startsWith('ERR_')) {
        siblingError ??= error;
        return false;
      }
      throw error;
    }
  };
  if (owned(file)) return file;
  const outer = path.dirname(path.dirname(file));
  let siblings;
  try {
    siblings = retrySharing(outer, () => fs.readdirSync(outer), 12, fs.constants.R_OK);
  } catch (error) {
    if (mustList && !['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
    return undefined; // 上一级不在了，或暂存目录列不出来：找不回，留给 prune
  }
  const found = siblings.map(name => path.join(outer, name, path.basename(file))).find(candidate => owned(candidate, true));
  if (!found && mustList && siblingError) throw siblingError;
  return found;
}

// aroundPublish 只包住最后的发布一步：写盘和刷盘在它外面做完，调用方要加锁时临界区才短。
export function atomicWrite(file, text, { stagingParent = path.dirname(file), create = false, aroundPublish = publish => publish() } = {}) {
  const staging = path.join(stagingParent, `.write-${randomUUID()}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    const pending = path.join(staging, 'pending');
    fs.writeFileSync(pending, text, { flag: 'wx', flush: true });
    aroundPublish(() => {
      if (create) fs.linkSync(pending, file);
      else retrySharing(file, () => fs.renameSync(pending, file));
    });
  } finally {
    const mine = locateOwned(staging);
    if (mine) removeInside(path.dirname(path.dirname(mine)), mine, 'tree'); // 暂存目录在 stagingParent 或它轮换后的兄弟目录里
  }
}

function fileDigest(source, buffer, destination) {
  const sourceFd = openRegular(source);
  const hash = createHash('sha256');
  let targetFd;
  try {
    const before = fs.fstatSync(sourceFd, { bigint: true });
    if (destination) targetFd = fs.openSync(destination, 'wx');
    for (let length = fs.readSync(sourceFd, buffer); length > 0; length = fs.readSync(sourceFd, buffer)) {
      hash.update(buffer.subarray(0, length));
      if (targetFd !== undefined) {
        let offset = 0;
        while (offset < length) offset += fs.writeSync(targetFd, buffer, offset, length - offset);
      }
    }
    const after = fs.fstatSync(sourceFd, { bigint: true });
    const current = fs.lstatSync(source, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        after.dev !== current.dev || after.ino !== current.ino) {
      throw new Error('捕获快照期间输入文件发生变化。');
    }
    if (targetFd !== undefined) fs.fsyncSync(targetFd);
    return hash.digest('hex');
  } finally {
    fs.closeSync(sourceFd);
    if (targetFd !== undefined) fs.closeSync(targetFd);
  }
}

function scanFiles(root, destination, excluded = new Set()) {
  const files = [];
  const buffer = Buffer.alloc(64 * 1024); // 字节
  function visit(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!prefix && excluded.has(entry.name.toLowerCase())) continue;
      const relative = `${prefix}${entry.name}`;
      const source = safePath(root, relative);
      const target = destination && safePath(destination, relative);
      if (entry.isDirectory()) {
        if (target) fs.mkdirSync(target);
        visit(source, `${relative}/`);
      } else {
        files.push({ path: relative, sha256: fileDigest(source, buffer, target) });
      }
    }
  }
  visit(root, '');
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function snapshotName({ rev, uncommitted, sha256 } = {}) {
  if (typeof sha256 !== 'string' || sha256.length !== 64 || !sha256Pattern.test(sha256)) {
    throw new RangeError('快照 SHA-256 格式无效。');
  }
  if (uncommitted === true && rev === undefined) return `work-${sha256}`;
  if (uncommitted !== false) throw new TypeError('快照必须明确标识是否为未提交版本。');
  checkRev(rev);
  return `rev-${rev}`;
}

function manifestFor(revision, files) {
  const body = { ...revision, files };
  const sha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return { ...body, sha256 };
}

function snapshotRef({ rev, uncommitted, sha256 }) {
  return uncommitted ? { uncommitted, sha256 } : { rev, uncommitted, sha256 };
}

// 工作区写入者先更新片子与输入文件，再在同一个写入临界区内发布修订。
export function openWorkspace(dir) {
  const root = makeDirectory(dir);
  const resolve = relative => safePath(root, relative);
  for (const name of ['shots', 'assets', 'snapshots', 'intermediate', 'deliver', 'jobs']) {
    fs.mkdirSync(resolve(name), { recursive: true });
  }

  function readRevision() {
    const file = resolve('rev');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
    const text = readText(file).trim();
    if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new Error('工作区修订元数据损坏。');
    const rev = Number(text);
    checkRev(rev);
    return rev;
  }

  function readSnapshot(name, expected) {
    const relative = `snapshots/${name}`;
    const stored = JSON.parse(readText(resolve(`${relative}/manifest.json`)));
    const dir = resolve(`${relative}/files`);
    const revision = stored.uncommitted === true ? { uncommitted: true } : { rev: stored.rev, uncommitted: false };
    const manifest = manifestFor(revision, scanFiles(dir));
    if (JSON.stringify(manifest) !== JSON.stringify(stored) || snapshotName(manifest) !== name ||
        (expected && expected.sha256 !== manifest.sha256)) {
      throw new Error('快照清单与保存的输入字节不一致。');
    }
    return { dir, manifest };
  }

  function capture(revision) {
    const staging = fs.mkdtempSync(path.join(resolve('snapshots'), '.capture-'));
    try {
      const dir = path.join(staging, 'files');
      fs.mkdirSync(dir);
      const files = scanFiles(root, dir, inputExcluded);
      const film = JSON.parse(readText(safePath(dir, 'film.json')));
      if (film?.format !== 'film/3.0' || typeof film.id !== 'string' || !filmIdPattern.test(film.id) ||
          !Array.isArray(film.shots) || film.shots.length < 1 ||
          film.shots.some(shot => !shot || typeof shot !== 'object' || Array.isArray(shot))) {
        throw codedError('contract.bad-value', '工作区缺少有效的片子描述。');
      }
      for (const shot of film.shots) {
        if (shot.entry !== undefined) safePath(dir, shot.entry);
        if (shot.renderer?.entry !== undefined) safePath(dir, shot.renderer.entry);
      }
      if (!revision.uncommitted && files.some(file => file.path === 'film.lock')) {
        const lock = JSON.parse(readText(safePath(dir, 'film.lock')));
        if (lock?.format !== 'lock/1.0' || lock.issuer !== 'server' || lock.rev !== revision.rev || lock.film !== film.id) {
          throw codedError('contract.bad-value', '正式锁与片子或修订号不匹配。');
        }
      }
      const manifest = manifestFor(revision, files);
      fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flush: true });
      const name = snapshotName(manifest);
      try {
        fs.renameSync(staging, resolve(`snapshots/${name}`));
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        const existing = readSnapshot(name);
        if (existing.manifest.sha256 !== manifest.sha256) {
          throw codedError('contract.bad-value', '同一修订号已经绑定了不同的输入。');
        }
      }
      return snapshotRef(manifest);
    } finally {
      removeInside(path.dirname(staging), staging, 'tree');
    }
  }

  function commitRevision(rev) {
    checkRev(rev);
    const current = readRevision();
    if (current !== undefined && rev < current) {
      throw codedError('busy.rev-conflict', '工作区已有更新的修订。', { latestRev: current });
    }
    const snapshot = capture({ rev, uncommitted: false });
    if (rev !== current) atomicWrite(resolve('rev'), `${rev}\n`, { stagingParent: resolve('snapshots') });
    return snapshot;
  }

  function snapshot({ rev, uncommitted = false } = {}) {
    if (uncommitted === true && rev === undefined) return capture({ uncommitted: true });
    if (uncommitted !== false) throw new TypeError('临时快照不能绑定修订号。');
    checkRev(rev);
    return snapshotRef(readSnapshot(`rev-${rev}`).manifest);
  }

  // 带实例的作业按 intermediate/<作业号>/<实例>/attempt-<轮次> 隔离：同名作业的两代各用各的目录、各清各的。
  // 没有实例的旧作业沿用 intermediate/<作业号>/attempt-<轮次>。
  function intermediateDir(id, attempt, instance) {
    let relative = `intermediate/${checkJobId(id)}`;
    if (instance !== undefined) {
      if (typeof instance !== 'string' || !instancePattern.test(instance)) throw new TypeError('作业实例标识无效。');
      relative += `/${instance}`;
    }
    if (attempt === undefined) return resolve(relative);
    if (!Number.isSafeInteger(attempt) || attempt < 1) throw new RangeError('运行轮次无效。');
    return resolve(`${relative}/attempt-${attempt}`);
  }

  function cleanupIntermediate(id, { keep, status, attempt, instance }) {
    checkKeep(keep);
    const dir = intermediateDir(id, attempt, instance);
    if (keep === 'all' || (keep === 'failed-only' && status === 'failed')) return;
    // 递归删除只在本作业实例自己的目录之内（没有实例的旧作业是 intermediate/<作业号>）
    const own = attempt === undefined ? resolve('intermediate') : intermediateDir(id, undefined, instance);
    removeInside(own, dir, 'tree');
    if (attempt === undefined) return;
    // 只收掉已经空了的上级目录，别的实例或轮次还在用的不碰
    for (const parent of instance === undefined ? [intermediateDir(id)] : [intermediateDir(id, undefined, instance), intermediateDir(id)]) {
      try {
        removeInside(resolve('intermediate'), parent, 'empty-dir');
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
    }
  }

  return Object.freeze({
    root, resolve, readRevision, commitRevision, snapshot, intermediateDir, cleanupIntermediate,
    openSnapshot: ref => readSnapshot(snapshotName(ref), ref),
  });
}
