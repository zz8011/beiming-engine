// 北冥仓库 · 脱离调用方运行单个任务，每次尝试独占作品锁并接续同一份事件流和检查点。
// 心跳和任务函数在同一个进程里：任务函数连续同步占用超过 15 秒，会被查询方当成失联。长计算要分段让出，或放到子进程里做。
// 任务结束（成功、失败、取消都算）时，它起的子进程会被一并结束，之后才放锁：下一次尝试不会和上一次留下的进程同写一个文件。
// 没能结束的进程号记在状态里（orphans），它们还在时不让续跑。任务要起进程，用 proc.exec，或者不带 detached 的 spawn：
// 自己另立进程组、领头进程又先退出的子进程，这里找不到。
// 工作期间当前目录是任务目录（任务文件只按相对名字读写，路径上的目录被换成链接也写不到作品之外）：任务里的相对路径、它起的子进程的默认目录都落在这里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, alive } from '../../../engine/render/lib/lock.mjs';
import { defineCommand, isMain, runCli } from '../../../core/foundation/cli.mjs';
import { entry, openInside, pinJobDir, processStart, readInside, resolveTaskModule, writeInside } from './jobs.mjs';
import { killAll } from './proc.mjs';

// 任务留下的进程：当前进程的子孙，加上它们的进程组、和自己领头的进程组里的其他成员（父进程已经退出、被系统收养的那些）。
// 查不了返回 null。
function strays() {
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 5000 });
  if (ps.status !== 0) return null;
  const rows = ps.stdout.split('\n').map(l => l.trim().split(/\s+/).map(Number)).filter(r => r.length === 3 && r.every(Number.isInteger));
  const me = process.pid, mine = rows.find(r => r[0] === me)?.[2];
  // 自己不是组长时（被人直接调用），所在的组里有无关进程：自己这一组不按组收。
  const groups = new Set(mine === me ? [me] : []);
  const found = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid, pgid] of rows) {
      if (pid === me || pid === ps.pid || found.has(pid)) continue;
      if (ppid === me || found.has(ppid) || groups.has(pgid)) {
        found.add(pid);
        if (pgid > 1 && pgid !== mine) groups.add(pgid);
        grew = true;
      }
    }
  }
  return [...found];
}

// 结束任务留下的进程，返回没能结束的进程号（查不了返回 null）。
async function sweepChildren() {
  // shortcut: Windows 上只清 proc.exec 起的子进程；有任务绕开 proc.exec 自己起进程时，改成按父进程号列出子进程
  if (process.platform === 'win32') return (await killAll()).results.filter(r => !r.exited).map(r => r.pid);
  for (const [signal, waitMs] of [['SIGTERM', 2500], ['SIGKILL', 2000]]) {
    const list = strays();
    if (!list?.length) return list;
    for (const pid of list) { try { process.kill(pid, signal); } catch { /* 已经退出 */ } }
    for (let waited = 0; waited < waitMs && list.some(alive); waited += 50) await sleep(50);
  }
  return strays();
}

// 收尾时会结束当前进程的全部子进程：只在专门的工作进程里调用。
export async function runWorker(jobDir) {
  jobDir = path.resolve(jobDir);
  const jobs = path.dirname(jobDir);
  const filmDir = path.dirname(path.dirname(jobs));
  // 任务文件一律按相对当前目录的名字读写（见 pinJobDir）；交给任务的 jobDir / filmDir 仍是绝对路径
  const unpin = pinJobDir(jobDir);
  const read = name => JSON.parse(readInside('.', name));
  const write = (name, obj) => writeInside('.', name, JSON.stringify(obj));
  let job, state;
  try { job = read('job.json'); state = read('state.json'); } catch (e) { unpin(); throw e; }
  const cancel = 'cancel.json';
  const controller = new AbortController();
  let release, beat, grace, interrupt, heartbeat, events, closed = false;
  const interrupted = new Promise(resolve => { interrupt = resolve; });
  const stop = () => { interrupt(); controller.abort(); };
  function cancelled() {
    if (!controller.signal.aborted && fs.existsSync(cancel)) {
      grace = setTimeout(stop, 10000);
      controller.abort();
    }
    return controller.signal.aborted;
  }

  try {
    entry(jobs, 'active.lock'); // 同 launch.lock：管道会让加锁卡住
    release = acquireLock(path.join(jobs, 'active'), { argv: [jobDir] });
    // 收尾清子进程期间也要接得住信号：处理函数留到最后才摘。
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
    // 心跳和事件各开一个句柄，之后只经句柄写：目录里的名字中途被换成链接，也写不到作品之外。
    const own = fs.constants.O_RDWR | fs.constants.O_CREAT;
    heartbeat = openInside('.', 'heartbeat', own);
    events = openInside('.', 'events.ndjson', own);
    for (const name of ['cancel.json', 'checkpoint.json']) entry('.', name);
    // 上一次尝试被强杀时可能留下半行事件：截到最后一个完整换行，新事件才不会接在残行后面。
    const kept = fs.readFileSync(events);
    let size = kept.lastIndexOf(10) + 1, seq = 0;
    fs.ftruncateSync(events, size);
    for (let i = 0; i < size; i++) if (kept[i] === 10) seq++;
    const touch = () => { const now = new Date(); fs.futimesSync(heartbeat, now, now); };
    touch();
    Object.assign(state, { status: 'running', pid: process.pid, pidStart: processStart(process.pid), host: os.hostname(), orphans: [], startedAt: new Date().toISOString() });
    write('state.json', state);
    beat = setInterval(() => {
      touch();
      cancelled();
    }, 500);

    const ctx = {
      args: job.args, jobDir, filmDir, attempt: state.attempt, signal: controller.signal, cancelled,
      emit(type, data = null) {
        if (closed || seq > 10000) return;
        const event = { seq: seq + 1, at: new Date().toISOString(), type, data };
        if (seq === 10000) Object.assign(event, { type: 'truncated', data: null });
        const line = Buffer.from(JSON.stringify(event) + '\n');
        fs.writeSync(events, line, 0, line.length, size);
        size += line.length;
        seq++;
      },
      checkpoint: {
        get: () => fs.existsSync(entry('.', 'checkpoint.json')) ? read('checkpoint.json') : null,
        set(obj) { if (!closed) write('checkpoint.json', obj); },
      },
    };
    const run = async () => {
      const mod = await import(pathToFileURL(resolveTaskModule(job.module)).href);
      if (!cancelled()) return mod[job.export](ctx);
    };
    const result = await Promise.race([run(), interrupted]);
    if (!cancelled()) {
      if (JSON.stringify(result) === undefined) throw new Error('任务结果必须可序列化为 JSON');
      state.result = result;
    }
    state.status = controller.signal.aborted ? 'cancelled' : 'done';
  } catch (e) {
    state.status = release && cancelled() ? 'cancelled' : 'failed';
    if (state.status === 'failed') state.error = {
      code: e?.code === 'busy.output-locked' ? 'busy.job-active' : e?.code || 'failure.job',
      message: String(e?.message ?? e),
    };
  } finally {
    closed = true;
    clearInterval(beat);
    clearTimeout(grace);
    if (release) {
      const left = await sweepChildren();
      if (left === null || left.length) {
        state.orphans = (left ?? []).filter(alive).map(pid => ({ pid, start: processStart(pid) }));
        if (state.status !== 'failed') Object.assign(state, { status: 'failed', error: { code: 'failure.job-orphans', message: '任务起的子进程没能全部结束' } });
      }
    }
    for (const fd of [heartbeat, events]) if (fd !== undefined) fs.closeSync(fd);
    state.endedAt = new Date().toISOString();
    // 对外看到终态时，下一次启动就能拿锁。
    release?.();
    write('state.json', state);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    unpin();
  }
  return state;
}

if (isMain(import.meta.url)) {
  const command = defineCommand({
    name: 'film-worker', summary: '执行一个后台任务', usage: ['node tools/film/lib/worker.mjs <任务目录>'],
    positionals: [{ name: 'dir', label: '<任务目录>' }],
    async run({ args }) {
      const state = await runWorker(args.dir);
      return { exitCode: { done: 0, cancelled: 130, failed: 1 }[state.status] };
    },
  });
  // 被取消的任务可能仍有自己的句柄，状态落盘后结束整个工作进程。
  process.exit(await runCli(command, process.argv.slice(2), { signals: false }));
}
