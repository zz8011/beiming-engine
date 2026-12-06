// 服务端的数据目录：
//   <dataDir>/auth.json                令牌表（auth.mjs）
//   <dataDir>/state.json               片子与作业的计数器、作业 → 片子的对照
//   <dataDir>/films/<片子>/            工作区（jobs/workspace.mjs）：film.json、film.lock、shots/、assets/、rev、snapshots/、deliver/、jobs/
//   <dataDir>/meta/<片子>.json         服务器对这部片的记录：模板、资产、考题、作者模式、上一轮的修法、最近一次渲染与交付
//   <dataDir>/meta/<片子>.ledger.jsonl 账本：每次调用、每个作业一行
//   <dataDir>/view/agx-mhc.cube        agx-mhc 查找表（runtime.mjs）
// 写盘都是同步的：同一个进程里一次读改写不会被别的请求插进来。
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../core/foundation/atomic-fs.mjs';
import { openSqliteWalSync } from '../../core/foundation/sqlite-runtime.mjs';
import { openWorkspace } from '../jobs/index.mjs';
import { generateLock, serializeLock } from '../kernel/lock-gen.mjs';
import { createHash } from 'node:crypto';
import { assetPaths } from './assets.mjs';
import { ApiError } from './envelope.mjs';
import { lockContext } from './runtime.mjs';

const jsonText = (v) => `${JSON.stringify(v, null, 2)}\n`;
const heldLocks = new Set();

function writeAtomic(file, text) {
  atomicWriteFileSync(file, text, { mkdir: true });
}

export function createStore(dataDir) {
  mkdirSync(join(dataDir, 'films'), { recursive: true });
  mkdirSync(join(dataDir, 'meta'), { recursive: true });
  const stateFile = join(dataDir, 'state.json');
  const lockFile = join(realpathSync(dataDir), 'state.sqlite');
  function exclusive(fn) {
    if (heldLocks.has(lockFile)) return fn();
    const { db, close } = openSqliteWalSync(lockFile);
    try {
      db.exec('BEGIN IMMEDIATE');
      heldLocks.add(lockFile);
      const value = fn();
      db.exec('COMMIT');
      return value;
    } finally { heldLocks.delete(lockFile); close(); }
  }
  const readState = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { format: 'api-state/0.1', films: 0, jobs: 0, jobFilm: {} });
  const updateState = (fn) => exclusive(() => { const s = readState(); const out = fn(s); writeAtomic(stateFile, jsonText(s)); return out; });

  const filmDir = (id) => join(dataDir, 'films', id);
  const metaFile = (id) => join(dataDir, 'meta', `${id}.json`);
  const ledgerFile = (id) => join(dataDir, 'meta', `${id}.ledger.jsonl`);
  const workspaces = new Map();
  const locks = new Map();

  const store = {
    dataDir,
    filmDir,
    exists: (id) => typeof id === 'string' && /^[a-z][a-z0-9_-]*$/.test(id) && existsSync(metaFile(id)),
    workspace(id) {
      if (!workspaces.has(id)) workspaces.set(id, openWorkspace(filmDir(id)));
      return workspaces.get(id);
    },
    nextFilmId: () => updateState((s) => `f_${String(++s.films).padStart(3, '0')}`),
    nextJobId: (filmId) => updateState((s) => { const id = `j-${++s.jobs}`; s.jobFilm[id] = filmId; return id; }),
    filmOfJob: (jobId) => readState().jobFilm[jobId],
    readMeta: (id) => JSON.parse(readFileSync(metaFile(id), 'utf8')),
    writeMeta: (id, meta) => exclusive(() => writeAtomic(metaFile(id), jsonText(meta))),
    updateMeta: (id, fn) => exclusive(() => { const m = store.readMeta(id); fn(m); store.writeMeta(id, m); return m; }),
    readFilm: (id) => JSON.parse(readFileSync(join(filmDir(id), 'film.json'), 'utf8')),
    rev: (id) => store.workspace(id).readRevision() ?? 0,
    ledger: (id, entry) => exclusive(() => {
      const n = existsSync(ledgerFile(id)) ? readFileSync(ledgerFile(id), 'utf8').split('\n').filter(Boolean).length : 0;
      appendFileSync(ledgerFile(id), `${JSON.stringify({ ...entry, seq: n + 1 })}\n`);
    }),
    readLedger: (id) => (existsSync(ledgerFile(id)) ? readFileSync(ledgerFile(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    /** 每部片的写入排成一队（建片、改片、交文件、传资产） */
    serial(id, fn) {
      const prev = locks.get(id) ?? Promise.resolve();
      const run = prev.then(fn, fn);
      locks.set(id, run.catch(() => {}));
      return run;
    },
  };

  /** 所有输入与正式锁一起提交；签锁或快照失败就恢复先前字节。 */
  store.commit = (id, film, rev, { files = {}, library, lut, chain, expectedRev }) => exclusive(() => {
    const latestRev = store.rev(id);
    if (expectedRev !== undefined && latestRev !== expectedRev) throw new ApiError('busy.rev-conflict', '修订号已过期', { data: { latestRev } });
    const root = filmDir(id);
    const touched = ['film.json', 'film.lock', ...Object.keys(files)];
    const backup = Object.fromEntries(touched.map((p) => [p, existsSync(join(root, p)) ? readFileSync(join(root, p)) : null]));
    const diagnostics = [];
    try {
      for (const [p, text] of Object.entries(files)) writeAtomic(join(root, p), text);
      writeAtomic(join(root, 'film.json'), jsonText(film));
      const assets = Object.fromEntries(Object.entries(assetPaths(root)).map(([ref, path]) => [ref, readFileSync(path)]));
      for (const owner of [film, ...film.shots]) for (const ref of Object.values(owner.assets ?? {})) {
        if (!Object.hasOwn(assets, ref)) throw new ApiError('contract.bad-value', `资产 ${ref} 未登记，请使用资产库或上传返回的引用`);
      }
      if (!lut && !chain) throw new ApiError('env.lock-required', '签锁缺少 agx-mhc 查找表，请安装 Blender 后重试');
      let lock;
      try { lock = generateLock(film, lockContext({ rev, library, lut, chain, assets, film, filmDir: root })); }
      catch (e) { throw new ApiError('env.lock-required', `正式锁生成失败：${e.message.split('\n')[0]}`); }
      // 冻结锁以资产摘要锚定题目原文（包含全部必验断言），同修订快照保存对应字节。
      if (film.exam && existsSync(join(root, 'exam.json'))) {
        lock.assets[`asset:exam-${film.exam}@1`] = `sha256:${createHash('sha256').update(readFileSync(join(root, 'exam.json'))).digest('hex')}`;
      }
      const lockText = `${serializeLock(lock)}\n`;
      writeAtomic(join(root, 'film.lock'), lockText);
      store.workspace(id).commitRevision(rev);
      return { lock: lockText, diagnostics };
    } catch (e) {
      const failures = [];
      for (const [p, bytes] of Object.entries(backup)) {
        try {
          if (bytes === null) rmSync(join(root, p), { force: true });
          else writeAtomic(join(root, p), bytes);
        } catch (err) { failures.push(err); }
      }
      if (failures.length) throw new AggregateError(failures, '修订回滚未能恢复全部文件', { cause: e });
      throw e;
    }
  });

  return store;
}
