// 作业控制面的三个可替换接口与本地零运维默认实现。只用 Node 内置模块和本组件的磁盘工具，不导入协议层（beiming/api）：
//   JobStore       createFsJobStore(dataDir)              片子修订与作业记录：films/<id>.json、jobs/<jobId>.json；乐观并发控制，修订号或轮次对不上就拒且不动盘
//   ArtifactStore  createLocalFsCas(casDir, options)      内容寻址产物库：cas://sha256/<64 位小写 hex>；流式摘要与短写循环、原子落盘、硬链接零拷贝、按最近访问回收
//   QueueDriver    createLocalPullQueue(queueDir, options) 无状态拉取租约队列：幂等入队、租约心跳、超时自动回队、迟到提交拒收
// 错误一律是 JobInterfaceError，code 只取 errors.json 登记过的码；方法全是 async，便于换成远端实现而调用方不改。
// 盘上文件自己坏了或写不完整（JSON 解析失败、元数据损坏、落盘长度对不上）没有对应的登记码，按本文件的约定抛一般 Error。
import { createHash, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL } from 'node:url';
import { canonicalJson } from './cache.mjs';
import { isPlainObject, withFileLock } from './ledger.mjs';
import { atomicWrite, retrySharing } from './workspace.mjs';
import { leaseFenceMatches } from './remote.mjs';

const { structuredClone } = globalThis;

const REGISTRY = JSON.parse(fs.readFileSync(new URL('../kernel/contracts/errors/errors.json', import.meta.url), 'utf8'));
const REGISTERED = new Set(REGISTRY.codes.map((entry) => entry.code));
REGISTERED.add('CONFLICT_LEASE_STALE');
REGISTERED.add('busy.lease-fenced');
const HTTP_BY_PREFIX = { 'usage.': 400, 'auth.': 403, 'contract.': 422, 'busy.': 409, 'env.': 503, 'timeout.': 504, 'failure.': 500 };

export const isRegisteredCode = (code) => typeof code === 'string' && REGISTERED.has(code);
const prefixOf = (code) => (typeof code === 'string' ? REGISTRY.prefixes.find((entry) => (code === 'CONFLICT_LEASE_STALE' ? 'busy.lease-fenced' : code).startsWith(entry.prefix)) : undefined);
/** 错误码对到的退出码：照 errors.json 的前缀表；不是字符串或前缀没登记的码按运行失败计（1），不抛裸 TypeError */
export const exitCodeOf = (code) => prefixOf(code)?.exitCode ?? 1;
/** 错误码对到的 HTTP 状态：照信封层（beiming/api/envelope.mjs）的前缀表；认不出的码按 500 */
export const httpStatusOf = (code) => HTTP_BY_PREFIX[prefixOf(code)?.prefix] ?? 500;

/** 控制面接口的错误：code 是登记过的码，其余字段（latestRev、status 这类）原样挂在错误上 */
export class JobInterfaceError extends Error {
  constructor(code, message, details = {}) {
    if (!isRegisteredCode(code)) throw new TypeError(`错误码 ${code} 没有登记。`);
    super(message, { cause: details.cause });
    this.name = 'JobInterfaceError';
    this.code = code;
    const { cause, ...rest } = details;
    Object.assign(this, rest);
  }
}
const bad = (message, details) => new JobInterfaceError('usage.bad-argument', message, details);
const badPath = (message, cause) => new JobInterfaceError('contract.bad-path', message, cause === undefined ? {} : { cause });
const need = (ok, message) => { if (!ok) throw bad(message); };
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
const stringList = (value) => Array.isArray(value) && value.every(nonEmpty);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const pathArgument = (value, name) => need(typeof value === 'string' && value.trim() !== '' && !value.includes('\0'), `${name} 必须是非空字符串路径。`);
const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;
const lockTimeoutMs = (value) => { need(Number.isFinite(value) && value > 0, 'lockTimeoutMs 必须是正数。'); return value; };
// 等文件锁有上限：等不到是「资源忙」，包成登记过的码交出去，底层带 ETIMEDOUT 的错误留在 cause 上。
function underLock(file, timeoutMs, label, critical) {
  try {
    return withFileLock(file, critical, timeoutMs, label);
  } catch (error) {
    if (error?.code !== 'ETIMEDOUT') throw error;
    throw new JobInterfaceError('busy.rev-conflict', `等待${label}锁超时：另一个进程正持有它，或锁所在目录不可写。`, { cause: error });
  }
}

// 数据必须是纯 JSON 值：函数、undefined、非有限数和循环引用在这里拒；回来的是排好键序的副本，之后的逐字段比较不受键序影响。
function canonical(value, what) {
  try {
    return JSON.parse(canonicalJson(value));
  } catch (error) {
    throw bad(`${what}必须是纯 JSON 值：${error.message}`, { cause: error });
  }
}

const parseJson = (text, file) => {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} 不是合法 JSON：${error.message}`, { cause: error });
  }
};

// 路径上有符号链接环（ELOOP）或把普通文件当成目录往下走（ENOTDIR；递归建目录时同一情况报 EEXIST）：都是路径不合要求，不把系统错误裸着交出去。
const BAD_PATH_ERRNOS = new Set(['ELOOP', 'ENOTDIR', 'EEXIST']);
function badPathOn(run, what) {
  try {
    return run();
  } catch (error) {
    if (!BAD_PATH_ERRNOS.has(error.code)) throw error;
    throw badPath(`${what}：路径上有符号链接环，或把普通文件当成了目录。`, error);
  }
}
// 读普通文件用的打开标志：O_NOFOLLOW 不跟最后一级的链接，O_NONBLOCK 碰到先进先出不被卡住；打开后再核一次类型（lstat 与 open 之间可能被换成链接）。
const REGULAR_READ = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
function readRegular(file) {
  const fd = badPathOn(() => fs.openSync(file, REGULAR_READ), file);
  try {
    if (!fs.fstatSync(fd).isFile()) throw badPath(`${file} 不是普通文件。`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// 从 root 到 file 已存在的每一级合不合要求：中间必须是真实目录，末级按 mustBe（file、dir、any）；碰到符号链接或类型不对交回 false。
function chainOk(root, file, mustBe) {
  const relative = path.relative(root, path.resolve(file));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const segments = relative.split(path.sep);
  let current = root;
  return segments.every((segment, index) => {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return true;
    if (stat.isSymbolicLink()) return false;
    if (index < segments.length - 1) return stat.isDirectory();
    return mustBe === 'any' || (mustBe === 'dir' ? stat.isDirectory() : stat.isFile());
  });
}
const regular = (file) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
const clockNow = (clock) => {
  const now = Number(clock());
  need(Number.isSafeInteger(now), 'clock() 必须返回安全整数毫秒。');
  return now;
};

// 标识符只收 1 到 64 位字母、数字、下划线与连字符，首位是字母或数字：没有路径分隔符和点，杜绝路径穿越；
// 再挡掉 Windows 的保留设备名（带扩展名也保留），三个平台口径一致。
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
export function checkId(id, what = '标识符') {
  need(typeof id === 'string' && ID_PATTERN.test(id) && !RESERVED.test(id), `${what}不合规则：只能是 1 到 64 位字母、数字、下划线或连字符，首位是字母或数字（收到 ${JSON.stringify(id)}）。`);
  return id;
}

// 执行失败的原因统一成 { code, message }：Error 取它的 code 与 message，字符串当 message；认不出形状的拒收。
export function describeError(error) {
  if (error instanceof Error) return { code: typeof error.code === 'string' ? error.code : null, message: error.message || error.name };
  if (typeof error === 'string') return { code: null, message: error };
  need(isPlainObject(error) && typeof error.message === 'string' && (error.code === undefined || error.code === null || typeof error.code === 'string'), '失败原因必须是 Error、字符串或 { code, message } 对象。');
  return { code: error.code ?? null, message: error.message };
}

const JOB_STATES = new Set(['queued', 'running', 'succeeded', 'failed', 'canceled', 'stopped']);
const checkRev = (rev, name) => need(Number.isSafeInteger(rev) && rev >= (name === 'expectedRev' ? 1 : 0), `${name} 必须是${name === 'expectedRev' ? '正' : '非负'}安全整数。`);

/**
 * JobStore 的本地默认实现：每条记录一个 JSON 文件，同目录暂存后 rename 发布。
 *   createFilm({ id, film, meta }) → { id, rev: 1, film, meta }        已存在报 busy.rev-conflict
 *   getFilm(id) → 记录 | null
 *   putFilmRev(id, expectedRev, patchOrFn) → 新记录                      不存在报 usage.bad-argument；修订号对不上报 busy.rev-conflict 且不动盘
 *   createJob({ id, filmId, kind, payload, meta }) → { …, state: 'queued', attempt: 0 }
 *   getJob(jobId) → 记录 | null
 *   updateJobState(jobId, expectedAttempt, { state, nextAttempt?, outcome?, error?, meta? }) → 新记录
 * patchOrFn 是对象时按顶层键合并，是同步函数时拿到一份 film 副本、交回新 film（原地改了不交回也认）。
 * updateJobState 转入 running 时轮次默认加一，其余状态保持 expectedAttempt；nextAttempt 显式给了以它为准。
 * 临界区在跨进程文件锁里做，读、比、写不会被别的进程或本进程的另一次调用插进来；等锁超过 lockTimeoutMs（毫秒，默认 10 秒）报 busy.rev-conflict。
 */
export function createFsJobStore(dataDir, { lockTimeoutMs: timeoutMs = 10_000 } = {}) {
  pathArgument(dataDir, 'dataDir');
  lockTimeoutMs(timeoutMs);
  fs.mkdirSync(dataDir, { recursive: true });
  const root = fs.realpathSync(dataDir);
  const dir = (name) => {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true });
    if (!chainOk(root, target, 'dir')) throw badPath(`${target} 必须是 ${root} 下的真实目录，不能是符号链接。`);
    return target;
  };
  const filmFile = (id) => path.join(dir('films'), `${checkId(id, '片子 id')}.json`);
  const jobFile = (id) => path.join(dir('jobs'), `${checkId(id, '作业 jobId')}.json`);
  function load(file) {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    if (!chainOk(root, file, 'file')) throw badPath(`${file} 必须是普通文件，不能是符号链接。`);
    const record = parseJson(readRegular(file), file);
    if (!isPlainObject(record)) throw new Error(`${file} 的内容不是对象。`);
    return record;
  }
  // 独占创建：临时文件硬链接到正式名，正式名已在（或是别人放的链接）就报冲突，不会盖掉别人刚写的记录。
  function create(file, record, what) {
    try {
      atomicWrite(file, jsonText(record), { create: true });
    } catch (error) {
      if (error.code === 'EEXIST') throw new JobInterfaceError('busy.rev-conflict', `${what}已存在。`, { cause: error, id: record.id });
      throw error;
    }
    return structuredClone(record);
  }
  const conflict = (what, current, expected, name) => new JobInterfaceError('busy.rev-conflict', `${what}是 ${current}，不是 ${expected}。`, { [name]: current });

  return Object.freeze({
    root,
    async createFilm({ id, film, meta = {} } = {}) {
      checkId(id, '片子 id');
      need(isPlainObject(film) && isPlainObject(meta), 'film 与 meta 必须是普通对象。');
      return create(filmFile(id), { id, rev: 1, film: canonical(film, 'film'), meta: canonical(meta, 'meta') }, `片子 ${id} `);
    },
    async getFilm(id) {
      return load(filmFile(id));
    },
    async putFilmRev(id, expectedRev, patchOrFn) {
      checkRev(expectedRev, 'expectedRev');
      need(typeof patchOrFn === 'function' || isPlainObject(patchOrFn), 'patchOrFn 必须是补丁对象或同步函数。');
      return underLock(filmFile(id), timeoutMs, '片子记录', (held) => {
        const current = load(held());
        if (!current) throw bad(`片子 ${id} 不存在。`);
        if (current.rev !== expectedRev) throw conflict(`片子 ${id} 的修订号`, current.rev, expectedRev, 'latestRev');
        const draft = structuredClone(current.film);
        const returned = typeof patchOrFn === 'function' ? patchOrFn(draft, { id: current.id, rev: current.rev, meta: structuredClone(current.meta) }) : undefined;
        const film = returned === undefined ? (typeof patchOrFn === 'function' ? draft : { ...draft, ...patchOrFn }) : returned;
        need(isPlainObject(film), '补丁作用后的 film 必须是普通对象。');
        atomicWrite(held(), jsonText({ ...current, rev: expectedRev + 1, film: canonical(film, 'film') }));
        return load(held());
      });
    },
    async createJob({ id, filmId, kind, payload = {}, meta = {} } = {}) {
      checkId(id, '作业 jobId');
      checkId(filmId, '作业所属片子 id');
      need(nonEmpty(kind), '作业 kind 必须是非空字符串。');
      need(isPlainObject(meta), '作业 meta 必须是普通对象。');
      return create(jobFile(id), { id, filmId, kind, state: 'queued', attempt: 0, payload: canonical(payload, '作业 payload'), meta: canonical(meta, '作业 meta') }, `作业 ${id} `);
    },
    async getJob(jobId) {
      return load(jobFile(jobId));
    },
    async updateJobState(jobId, expectedAttempt, transition) {
      checkRev(expectedAttempt, 'expectedAttempt');
      need(isPlainObject(transition) && JOB_STATES.has(transition.state), `transition.state 必须是 ${[...JOB_STATES].join('、')} 之一。`);
      const { state, nextAttempt, outcome, error, meta } = transition;
      if (nextAttempt !== undefined) checkRev(nextAttempt, 'nextAttempt');
      if (error !== undefined) describeError(error);
      if (meta !== undefined) need(isPlainObject(meta), '作业 meta 必须是普通对象。');
      return underLock(jobFile(jobId), timeoutMs, '作业记录', (held) => {
        const current = load(held());
        if (!current) throw bad(`作业 ${jobId} 不存在。`);
        if (current.attempt !== expectedAttempt) throw conflict(`作业 ${jobId} 的轮次`, current.attempt, expectedAttempt, 'latestAttempt');
        const next = { ...current, state, attempt: nextAttempt ?? (state === 'running' ? expectedAttempt + 1 : expectedAttempt) };
        if (outcome !== undefined) next.outcome = canonical(outcome, 'outcome');
        if (error !== undefined) next.error = describeError(error);
        if (meta !== undefined) next.meta = { ...current.meta, ...canonical(meta, 'meta') };
        atomicWrite(held(), jsonText(next));
        return load(held());
      });
    },
  });
}

const CAS_URI = /^cas:\/\/sha256\/([0-9a-f]{64})$/;
const HEX64 = /^[0-9a-f]{64}$/;
// 硬链接跨不了文件系统（EXDEV）、链接数到顶（EMLINK）或文件系统不支持（EPERM、ENOTSUP）时退回拷贝。
const LINK_FALLBACK = new Set(['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP', 'EOPNOTSUPP']);
const READ_ONLY = 0o444;
const WRITABLE = 0o600;

// put 的输入统一成 Buffer 的异步序列：Buffer、Uint8Array 整块，字符串按 UTF-8，其余只收异步可迭代（Node 的 Readable 流）。
function chunkSource(source) {
  const bytes = (chunk) => (Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) return (async function* () { yield bytes(source); })();
  if (typeof source === 'string') return (async function* () { yield Buffer.from(source, 'utf8'); })();
  need(source !== null && typeof source === 'object' && typeof source[Symbol.asyncIterator] === 'function', 'put 的输入必须是 Buffer、Uint8Array、字符串或异步可迭代（Readable 流）。');
  return (async function* () {
    for await (const chunk of source) {
      need(typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array, '流的每一段必须是 Buffer、Uint8Array 或字符串。');
      yield typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : bytes(chunk);
    }
  })();
}

/**
 * ArtifactStore 的本地默认实现：<casDir>/blobs/<hex[0..2]>/<hex> 存字节，<casDir>/meta/<hex>.json 存 { mime, localityGroup, bytes, lastAccessMs }。
 *   put(source, { mime, localityGroup }) → { uri, sha256, bytes, mime, localityGroup }
 *   has(uri) → boolean（链上有符号链接或不是普通文件一律 false）
 *   getStream(uri) → Readable（刷新 lastAccessMs；不存在报 usage.bad-argument）
 *   materializeLocal(uri, destPath, { writable }) → { uri, path, bytes, linked }（目标是符号链接、目录或落在产物库里就拒）
 *   stat(uri) → { uri, sha256, bytes, mime, localityGroup, lastAccessMs } | null
 * 同摘要重复 put 幂等：字节不覆盖，元数据留第一次写入的，只刷新 lastAccessMs。给了有限的 maxBytes 时写完按 lastAccessMs 升序回收，刚写入的绝不回收；
 * 单个对象自己就超过 maxBytes 报 contract.over-budget，不落盘。
 * 跨平台不可变 CAS：POSIX 上 blob 以只读（0o444）发布，物化默认建硬链接零拷贝（linked 为 true），工作区经链接写不坏共享产物；
 * 退回拷贝（EXDEV 等）时 linked 为 false、副本同样只读；要可写副本传 writable: true。Windows 上只读属性会让删除与覆盖报 EPERM，
 * blob 与副本都不设只读，物化一律隔离拷贝（linked 为 false）。
 * 流式写暂存文件在锁外；发布那一步（复验路径、落 blob、写元数据、回收）在跨进程文件锁里做，等锁超过 lockTimeoutMs 报 busy.rev-conflict。
 */
export function createLocalFsCas(casDir, { maxBytes = Infinity, clock = () => Date.now(), lockTimeoutMs: timeoutMs = 10_000 } = {}) {
  pathArgument(casDir, 'casDir');
  need(maxBytes === Infinity || positive(maxBytes), 'maxBytes 必须是正安全整数或不限。');
  lockTimeoutMs(timeoutMs);
  fs.mkdirSync(casDir, { recursive: true });
  const root = fs.realpathSync(casDir);
  const must = (file, mustBe) => {
    if (!chainOk(root, file, mustBe)) throw badPath(`${file} 必须落在 ${root} 之内、不经过符号链接，且类型是${mustBe === 'dir' ? '目录' : mustBe === 'file' ? '普通文件' : '目录或普通文件'}。`);
    return file;
  };
  // blobs、meta、tmp 开工前就得是 root 下的真实目录：是链接或别的类型直接拒，不替调用方挪走或盖掉。
  for (const name of ['blobs', 'meta', 'tmp']) {
    const dir = must(path.join(root, name), 'dir');
    fs.mkdirSync(dir, { recursive: true });
    must(dir, 'dir');
  }
  const onWindows = () => process.platform === 'win32';
  const blobPath = (hex) => path.join(root, 'blobs', hex.slice(0, 2), hex);
  const metaPath = (hex) => path.join(root, 'meta', `${hex}.json`);
  const lock = path.join(root, '.cas');
  const hexOf = (uri) => {
    const hex = typeof uri === 'string' ? CAS_URI.exec(uri)?.[1] : null;
    need(hex, `不是 cas://sha256/<64 位小写 hex> 引用：${String(uri)}`);
    return hex;
  };
  const touch = (hex, meta) => atomicWrite(must(metaPath(hex), 'any'), jsonText(meta));
  function readMeta(hex) {
    const file = metaPath(hex);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    must(file, 'file');
    const meta = parseJson(readRegular(file), file);
    if (!isPlainObject(meta) || !Number.isSafeInteger(meta.bytes) || meta.bytes < 0 || typeof meta.mime !== 'string' || typeof meta.localityGroup !== 'string') throw new Error(`产物元数据损坏：${file}`);
    return meta;
  }
  // Windows 上别的进程正开着文件时删除会短暂报共享冲突，短退避后重试；其他平台的错误原样抛。
  const remove = (file) => retrySharing(file, () => fs.rmSync(file, { force: true }));
  // 按 lastAccessMs 升序回收直到总量不超过 maxBytes，keep（刚写入的）除外。只认 blobs/<两位 hex>/<64 位 hex>，分片目录是链接的不进。
  function evict(keep) {
    if (maxBytes === Infinity) return;
    const blobs = path.join(root, 'blobs');
    const items = [];
    for (const shard of fs.readdirSync(blobs)) {
      const dir = path.join(blobs, shard);
      if (!/^[0-9a-f]{2}$/.test(shard) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const hex of fs.readdirSync(dir)) {
        const stat = fs.lstatSync(path.join(dir, hex), { throwIfNoEntry: false });
        if (!HEX64.test(hex) || !stat?.isFile()) continue;
        let lastAccessMs;
        try {
          lastAccessMs = readMeta(hex)?.lastAccessMs;
        } catch (error) {
          // 元数据是符号链接或别的类型（contract.bad-path）说明有人在动库：原样上抛。内容损坏或读不了的当作最久没访问，先回收。
          if (error.code === 'contract.bad-path') throw error;
          lastAccessMs = undefined;
        }
        items.push({ hex, bytes: stat.size, at: Number.isSafeInteger(lastAccessMs) ? lastAccessMs : Number.MIN_SAFE_INTEGER });
      }
    }
    let total = items.reduce((sum, item) => sum + item.bytes, 0);
    // 同一时刻访问过的按 hex 的码点序排，不随所在地区的排序规则变。
    for (const item of items.sort((a, b) => a.at - b.at || (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0))) {
      if (total <= maxBytes) break;
      if (item.hex === keep) continue;
      remove(blobPath(item.hex));
      remove(metaPath(item.hex));
      total -= item.bytes;
    }
  }
  // 物化目标不得落在产物库里（库里的文件只由库自己管）：取绝对路径，现存最近的一级祖先换成真实路径，解开指向库里的符号链接。
  function outsideRoot(destPath) {
    const fold = (value) => (process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value);
    let existing = path.resolve(destPath);
    const tail = [];
    const missing = () => fs.lstatSync(existing, { throwIfNoEntry: false });
    while (!badPathOn(missing, existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      tail.push(path.basename(existing));
      existing = parent;
    }
    // 现存的这一级 lstat 得到、真实路径却解析不出来（ENOENT）：它是悬空的符号链接，目标位不可信。
    const real = badPathOn(() => {
      try {
        return path.join(fs.realpathSync.native(existing), ...tail.reverse());
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw badPath(`${existing} 是悬空的符号链接，物化目标 ${path.resolve(destPath)} 不可信。`, error);
      }
    }, existing);
    const rel = path.relative(fold(fs.realpathSync.native(root)), fold(real));
    const escaped = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (rel === '' || !escaped) throw badPath(`物化目标 ${path.resolve(destPath)} 在产物库 ${root} 里面，不往那里写。`);
    return path.resolve(destPath);
  }
  // 原子落到目标位（目标已在就替换），共享冲突交给退避重试。
  function replaceFile(pending, target) {
    // Windows 上目标带只读属性时 rename 覆盖会报 EPERM：先清掉只读，和 POSIX 上 rename 不看目标权限一个语义。
    const current = fs.lstatSync(target, { throwIfNoEntry: false });
    if (onWindows() && current && !(current.mode & 0o200)) fs.chmodSync(target, 0o666);
    retrySharing(target, () => fs.renameSync(pending, target));
  }

  return Object.freeze({
    root,
    async put(source, { mime = 'application/octet-stream', localityGroup = 'local' } = {}) {
      need(nonEmpty(mime) && nonEmpty(localityGroup), 'mime 与 localityGroup 必须是非空字符串。');
      const chunks = chunkSource(source);
      const staging = path.join(must(path.join(root, 'tmp'), 'dir'), `.put-${randomUUID()}`);
      const hash = createHash('sha256');
      let bytes = 0;
      let handle;
      try {
        handle = await fs.promises.open(staging, 'wx', WRITABLE);
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > maxBytes) throw new JobInterfaceError('contract.over-budget', `产物已有 ${bytes} 字节，超过上限 ${maxBytes} 字节。`, { bytes, maxBytes });
          hash.update(chunk);
          // 文件系统一次可能只写下一部分：按实际写入的字节数接着写剩下的，一个字节都没推进就立即报错，不空转。
          for (let offset = 0; offset < chunk.length;) {
            const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
            if (!(bytesWritten > 0)) throw new Error(`${staging} 写入没有前进：请求 ${chunk.length - offset} 字节，文件系统报写入 ${bytesWritten} 字节。`);
            offset += bytesWritten;
          }
        }
        // 摘要盖的是全部输入，落盘的也必须是全部：刷盘前核一遍长度，对不上就不发布。
        const written = (await handle.stat()).size;
        if (written !== bytes) throw new Error(`${staging} 落盘 ${written} 字节，应为 ${bytes} 字节，不发布。`);
        await handle.datasync();
        await handle.close();
        handle = null;
        const hex = hash.digest('hex');
        return underLock(lock, timeoutMs, '产物库', (held) => {
          held();
          // 流式写在锁外，等到锁时目录可能已被动过：blob 与元数据的路径链再验一遍，然后才发布。
          const blob = must(blobPath(hex), 'file');
          must(metaPath(hex), 'any');
          fs.mkdirSync(path.dirname(blob), { recursive: true });
          if (regular(blob)) remove(staging);
          else {
            // 发布前设成只读：硬链接物化出去的文件与 blob 是同一个节点，普通写入从此写不坏共享产物。
            // Windows 的只读属性会让之后的删除与覆盖报 EPERM，那边靠物化时隔离拷贝保护，不设只读。
            if (!onWindows()) fs.chmodSync(staging, READ_ONLY);
            try {
              retrySharing(blob, () => fs.renameSync(staging, blob));
            } catch (error) {
              if (!regular(blob)) throw error;
              remove(staging);
            }
          }
          const previous = readMeta(hex);
          const size = fs.lstatSync(blob).size;
          const record = { mime: previous?.mime ?? mime, localityGroup: previous?.localityGroup ?? localityGroup, bytes: size, lastAccessMs: clockNow(clock) };
          touch(hex, record);
          evict(hex);
          return { uri: `cas://sha256/${hex}`, sha256: hex, bytes: size, mime: record.mime, localityGroup: record.localityGroup };
        });
      } finally {
        if (handle) await handle.close().catch(() => {});
        try {
          remove(staging);
        } catch {
          // 清不掉的暂存文件留给以后回收：不让清理失败盖掉真正的原因
        }
      }
    },
    async has(uri) {
      const blob = blobPath(hexOf(uri));
      return chainOk(root, blob, 'file') && regular(blob);
    },
    async getStream(uri) {
      const hex = hexOf(uri);
      const blob = must(blobPath(hex), 'file');
      need(regular(blob), `产物不存在：${uri}`);
      // 先打开并核验是普通文件，再去刷访问时间：打不开、类型不对、元数据坏了都不留句柄，也不留下「访问过」的记录。
      const fd = badPathOn(() => fs.openSync(blob, REGULAR_READ), blob);
      try {
        if (!fs.fstatSync(fd).isFile()) throw badPath(`${blob} 不是普通文件。`);
        const meta = readMeta(hex);
        if (meta) touch(hex, { ...meta, lastAccessMs: clockNow(clock) });
        // 建流成功后句柄归流所有、由流负责关闭；之前任何一步失败都在这里关掉，不留泄漏
        return fs.createReadStream(blob, { fd });
      } catch (error) {
        try {
          fs.closeSync(fd);
        } catch {
          // 清理失败不盖掉真正的原因
        }
        throw error;
      }
    },
    async materializeLocal(uri, destPath, { writable = false } = {}) {
      const hex = hexOf(uri);
      pathArgument(destPath, 'destPath');
      const blob = must(blobPath(hex), 'file');
      need(regular(blob), `产物不存在：${uri}`);
      const target = outsideRoot(destPath);
      const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (targetStat?.isSymbolicLink() || targetStat?.isDirectory()) throw badPath(`目标 ${target} 是符号链接或目录，不往那里落文件。`);
      badPathOn(() => fs.mkdirSync(path.dirname(target), { recursive: true }), path.dirname(target));
      const pending = path.join(path.dirname(target), `.materialize-${randomUUID()}.tmp`);
      let linked = false;
      try {
        // 默认走硬链接零拷贝（blob 只读，链接出去的文件也写不坏）；要可写的副本、或在不适合只读属性的 Windows 上，一律隔离拷贝。
        if (!writable && !onWindows()) {
          try {
            fs.linkSync(blob, pending);
            linked = true;
          } catch (error) {
            if (!LINK_FALLBACK.has(error.code)) throw error;
          }
        }
        if (!linked) {
          fs.copyFileSync(blob, pending, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(pending, writable || onWindows() ? WRITABLE : READ_ONLY);
        }
        // 落到目标位之前再核一次：pending 必须还是刚建的普通文件，不是被人换上的链接。
        if (!fs.lstatSync(pending).isFile()) throw badPath(`${pending} 不是普通文件，不往 ${target} 落。`);
        replaceFile(pending, target);
      } finally {
        // 成功也要清：目标位已是同一个节点时（重复物化到自己的硬链接），POSIX 的 rename 是成功返回的无操作，pending 原样留在盘上，
        // 每物化一次就多一个占着磁盘的链接。rename 真的走掉了这里就是 ENOENT；只删 pending，target 从不碰。
        try {
          remove(pending);
        } catch {
          // 清不掉的暂存文件留给以后回收：不让清理失败盖掉真正的原因
        }
      }
      const meta = readMeta(hex);
      if (meta) touch(hex, { ...meta, lastAccessMs: clockNow(clock) });
      return { uri, path: target, bytes: fs.lstatSync(target).size, linked };
    },
    async stat(uri) {
      const hex = hexOf(uri);
      const blob = blobPath(hex);
      const meta = chainOk(root, blob, 'file') && regular(blob) ? readMeta(hex) : null;
      return meta ? { uri, sha256: hex, bytes: meta.bytes, mime: meta.mime, localityGroup: meta.localityGroup, lastAccessMs: meta.lastAccessMs } : null;
    },
  });
}

const QUEUE_FORMAT = 'pull-queue/0.1';
const QUEUE_STATES = new Set(['queued', 'leased', 'succeeded', 'failed']);
const MAX_TEXT = 1024;

// 入队规格归一化：能力表去重排序、payload 取纯 JSON 副本；幂等键相同时比较的就是这份规格。
function normalizeEnvelope(envelope, defaultMaxAttempts) {
  need(isPlainObject(envelope), '作业信封必须是普通对象。');
  const { idempotencyKey, pool, lane, capsRequired, localityGroup, maxWallMs, payload = null, maxAttempts = defaultMaxAttempts } = envelope;
  need(nonEmpty(idempotencyKey) && idempotencyKey.length <= MAX_TEXT, `idempotencyKey 必须是不超过 ${MAX_TEXT} 字符的非空字符串。`);
  need(nonEmpty(pool) && nonEmpty(lane) && nonEmpty(localityGroup), 'pool、lane、localityGroup 必须是非空字符串。');
  need(stringList(capsRequired), 'capsRequired 必须是字符串数组。');
  need(positive(maxWallMs) && positive(maxAttempts), 'maxWallMs 与 maxAttempts 必须是正安全整数。');
  return { idempotencyKey, pool, lane, capsRequired: [...new Set(capsRequired)].sort(), localityGroup, maxWallMs, payload: canonical(payload, '作业 payload'), maxAttempts };
}
// 中间产物按 uri 去重合并：已有的保留，新的追加；每一项是已冲刷进 ArtifactStore 的 ArtifactRef（带非空 uri 的普通对象）。
function mergeArtifacts(existing, incoming) {
  need(Array.isArray(incoming), 'partialArtifacts 必须是数组。');
  const merged = existing.map((item) => ({ ...item }));
  const seen = new Set(merged.map((item) => item.uri));
  for (const item of incoming) {
    need(isPlainObject(item) && nonEmpty(item.uri), 'partialArtifacts 的每一项必须是带非空 uri 的 ArtifactRef。');
    if (!seen.has(item.uri)) {
      seen.add(item.uri);
      merged.push(canonical(item, 'ArtifactRef'));
    }
  }
  return merged;
}

/**
 * QueueDriver 的租约持有者以 leaseId、单调增长的 epoch 提交心跳与结果。
 * queueDir 下的 queue.json 在跨进程锁内读取、校验、原子替换。旧客户端只带 leaseId 时沿用 busy.lease-expired。
 */
export function createLocalPullQueue(queueDir = null, { clock = () => Date.now(), defaultLeaseMs = 30_000, maxAttempts = 3, lockTimeoutMs: timeoutMs = 10_000 } = {}) {
  need(positive(defaultLeaseMs) && positive(maxAttempts), 'defaultLeaseMs 与 maxAttempts 必须是正安全整数。');
  lockTimeoutMs(timeoutMs);
  let file = null;
  let lock = null;
  if (queueDir !== null && queueDir !== undefined) {
    pathArgument(queueDir, 'queueDir');
    fs.mkdirSync(queueDir, { recursive: true });
    const root = fs.realpathSync(queueDir);
    file = path.join(root, 'queue.json');
    lock = path.join(root, '.queue');
  }
  const now = () => clockNow(clock);
  // 读盘上最新的一份队列；文件不在就是空队列。Windows 并发替换瞬间可能短暂报共享冲突，套 retrySharing(R_OK) 退避重试。
  function loadTable() {
    return retrySharing(file, () => {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return new Map();
      if (!chainOk(path.dirname(file), file, 'file')) throw badPath(`${file} 必须是普通文件，不能是符号链接。`);
      const saved = parseJson(readRegular(file), file);
      if (saved?.format !== QUEUE_FORMAT || !Array.isArray(saved.jobs) || saved.jobs.some((job) => !isPlainObject(job) || typeof job.jobId !== 'string' || !QUEUE_STATES.has(job.state) || !isPlainObject(job.spec) || !Number.isSafeInteger(job.attempt))) throw new Error(`队列文件损坏：${file}`);
      return new Map(saved.jobs.map((job) => [job.jobId, job]));
    }, 16, fs.constants.R_OK);
  }
  let jobs = file ? loadTable() : new Map();
  // 一次状态迁移。run 拿到最新的一份表，交回 { table: 迁移后的表, value: 对外交回的值 }；表没变就不落盘。持久化时整段在文件锁里。
  function mutate(run) {
    const critical = () => {
      const table = file ? loadTable() : jobs;
      const { table: next, value } = run(table);
      if (file && next !== table) atomicWrite(file, jsonText({ format: QUEUE_FORMAT, jobs: [...next.values()] }));
      jobs = next;
      return value;
    };
    return file ? underLock(lock, timeoutMs, '拉取租约队列', critical) : critical();
  }
  const read = () => (file ? loadTable() : jobs);
  const envelopeOf = (job) => ({ pool: job.spec.pool, lane: job.spec.lane, capsRequired: [...job.spec.capsRequired], localityGroup: job.spec.localityGroup, maxWallMs: job.spec.maxWallMs, payload: structuredClone(job.spec.payload), maxAttempts: job.maxAttempts });
  const leaseView = (job) => ({ leaseId: job.lease.leaseId, jobId: job.jobId, epoch: job.attempt, fencingToken: job.attempt, attempt: job.lease.attempt, workerId: job.lease.workerId, expiresAt: job.lease.expiresAt, envelope: envelopeOf(job), partialArtifacts: structuredClone(job.partialArtifacts) });
  // 对外的作业快照不带租约号：拿着租约号的人才能交心跳和结果。
  const snapshot = (job) => ({ jobId: job.jobId, state: job.state, attempt: job.attempt, maxAttempts: job.maxAttempts, envelope: envelopeOf(job), partialArtifacts: structuredClone(job.partialArtifacts), lease: job.lease ? { workerId: job.lease.workerId, attempt: job.lease.attempt, expiresAt: job.lease.expiresAt, progress: structuredClone(job.lease.progress) } : null, outcome: structuredClone(job.outcome), lastError: structuredClone(job.lastError), enqueuedAt: job.enqueuedAt, updatedAt: job.updatedAt });
  const expired = (leaseId) => new JobInterfaceError('busy.lease-expired', '租约已过期或已被收回，拒绝迟到的心跳或提交。', { leaseId });
  // 活跃且未过期的租约才认；认不出就抛，调用方不得再动状态。
  function activeLease(table, leaseId, ...fences) {
    need(nonEmpty(leaseId), 'leaseId 必须是非空字符串。');
    const job = [...table.values()].find((candidate) => candidate.lease?.leaseId === leaseId);
    const active = job && now() <= job.lease.expiresAt;
    if (!fences.every(fence => leaseFenceMatches(fence, active ? job.attempt : null))) throw new JobInterfaceError('CONFLICT_LEASE_STALE', '租约轮次已失效', { status: 409, legacyCode: 'busy.lease-fenced' });
    if (!active) throw expired(leaseId);
    return job;
  }
  // 回到队尾：删掉再插，后面的作业先被领。
  const requeue = (table, job) => {
    table.delete(job.jobId);
    table.set(job.jobId, job);
  };
  // 收回 at 时刻已过 expiresAt 的租约：还有轮次的回队尾，没轮次的判 failed（lastError.code 记 busy.lease-expired）。
  // 交回 { table: 收回后的新表（没有过期的不变）, reaped }。
  function reapTable(table, at) {
    const swept = new Map(table);
    const reaped = [];
    for (const job of table.values()) {
      if (!job.lease || at <= job.lease.expiresAt) continue;
      const again = job.attempt < job.maxAttempts;
      const next = { ...job, state: again ? 'queued' : 'failed', lease: null, lastError: { code: 'busy.lease-expired', message: `第 ${job.attempt} 轮的租约过期，已被收回。`, retryable: again, attempt: job.attempt, at }, updatedAt: at };
      if (again) requeue(swept, next);
      else swept.set(next.jobId, next);
      reaped.push({ jobId: job.jobId, leaseId: job.lease.leaseId, attempt: job.attempt, nextState: next.state });
    }
    return { table: reaped.length ? swept : table, reaped };
  }
  async function reap() {
    return mutate((table) => {
      const { table: next, reaped } = reapTable(table, now());
      return { table: next, value: { reaped } };
    });
  }

  return Object.freeze({
    async enqueue(envelope) {
      const spec = normalizeEnvelope(envelope, maxAttempts);
      return mutate((table) => {
        const existing = [...table.values()].find((job) => job.spec.idempotencyKey === spec.idempotencyKey);
        if (existing) {
          if (canonicalJson(existing.spec) !== canonicalJson(spec)) throw new JobInterfaceError('busy.rev-conflict', `幂等键 ${spec.idempotencyKey} 已被规格不同的作业占用。`, { jobId: existing.jobId });
          return { table, value: { jobId: existing.jobId, deduplicated: true, state: existing.state, attempt: existing.attempt } };
        }
        const at = now();
        const job = { jobId: `j-${randomUUID()}`, spec, state: 'queued', attempt: 0, maxAttempts: spec.maxAttempts, partialArtifacts: [], lease: null, outcome: null, lastError: null, enqueuedAt: at, updatedAt: at };
        return { table: new Map(table).set(job.jobId, job), value: { jobId: job.jobId, deduplicated: false, state: 'queued', attempt: 0 } };
      });
    },
    async claim({ workerId, pools, lanes, caps = [], localityGroup, leaseMs = defaultLeaseMs } = {}) {
      need(nonEmpty(workerId) && nonEmpty(localityGroup), 'workerId 与 localityGroup 必须是非空字符串。');
      need(stringList(pools) && stringList(lanes) && stringList(caps), 'pools、lanes、caps 必须是字符串数组。');
      need(positive(leaseMs), 'leaseMs 必须是正安全整数。');
      return mutate((table) => {
        const at = now();
        // 先收回过期租约，再按入队顺序取第一个匹配的作业；两步在同一次迁移里，收回与认领之间插不进别的实例。
        const swept = reapTable(table, at).table;
        const match = [...swept.values()].find((job) => job.state === 'queued' && job.attempt < job.maxAttempts && pools.includes(job.spec.pool) && lanes.includes(job.spec.lane) && job.spec.capsRequired.every((cap) => caps.includes(cap)) && job.spec.localityGroup === localityGroup);
        if (!match) return { table: swept, value: null };
        const lease = { leaseId: randomUUID(), workerId, attempt: match.attempt + 1, expiresAt: at + leaseMs, leaseMs, progress: null };
        const next = new Map(swept).set(match.jobId, { ...match, state: 'leased', attempt: lease.attempt, lease, updatedAt: at });
        return { table: next, value: leaseView(next.get(match.jobId)) };
      });
    },
    async heartbeat(leaseId, { progress, partialArtifacts = [], extendMs, ...fence } = {}) {
      if (extendMs !== undefined) need(positive(extendMs), 'extendMs 必须是正安全整数。');
      need(nonEmpty(leaseId), 'leaseId 必须是非空字符串。');
      return mutate((table) => {
        const job = activeLease(table, leaseId, fence);
        const at = now();
        const nextProgress = progress === undefined ? job.lease.progress : canonical(progress, 'progress');
        const lease = { ...job.lease, expiresAt: at + (extendMs ?? job.lease.leaseMs), progress: nextProgress };
        const next = new Map(table).set(job.jobId, { ...job, partialArtifacts: mergeArtifacts(job.partialArtifacts, partialArtifacts), lease, updatedAt: at });
        return { table: next, value: leaseView(next.get(job.jobId)) };
      });
    },
    async complete(leaseId, outcome = {}, fence) {
      need(nonEmpty(leaseId), 'leaseId 必须是非空字符串。');
      return mutate((table) => {
        const job = activeLease(table, leaseId, fence, outcome);
        const next = new Map(table).set(job.jobId, { ...job, state: 'succeeded', lease: null, outcome: canonical(outcome, 'outcome'), updatedAt: now() });
        return { table: next, value: snapshot(next.get(job.jobId)) };
      });
    },
    async fail(leaseId, error, { retryable = false, ...fence } = {}) {
      need(nonEmpty(leaseId), 'leaseId 必须是非空字符串。');
      return mutate((table) => {
        const job = activeLease(table, leaseId, fence);
        const again = retryable === true && job.attempt < job.maxAttempts;
        const at = now();
        const next = { ...job, state: again ? 'queued' : 'failed', lease: null, lastError: { ...describeError(error), retryable: again, attempt: job.attempt, at }, updatedAt: at };
        const swept = new Map(table);
        if (again) requeue(swept, next);
        else swept.set(next.jobId, next);
        return { table: swept, value: snapshot(next) };
      });
    },
    reapExpiredLeases: reap,
    async getJob(jobId) {
      const job = read().get(checkId(jobId, '作业 jobId'));
      return job ? snapshot(job) : null;
    },
    async listJobs({ state } = {}) {
      need(state === undefined || QUEUE_STATES.has(state), `state 必须是 ${[...QUEUE_STATES].join('、')} 之一或不给。`);
      return [...read().values()].filter((job) => state === undefined || job.state === state).map(snapshot);
    },
  });
}
