// 作业成本账本：每个作业的每一轮终态往 ledger.jsonl 追加一行（墙钟、显卡秒、按模型档位分的 token、渲帧数、交付帧数、磁盘字节），
// 外加渲染前按草稿实测耗时的报价。数值原样落盘、不做四舍五入，汇总时逐行相加就不会累积舍入漂移。
// 写入与读回过同一套校验：坏入参不落盘，坏行带物理行号报错，账本不静默丢行、也不静默改数。
// job-ledger/0.2 在 0.1 之上多一项可选的多池用量 poolUsage（推理、媒体编码等不走显卡秒的用量）；没有 poolUsage 的行仍写成 0.1，两版读写无损。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { checkJobId, instancePattern, locateOwned, processIsAlive, retrySharing } from './workspace.mjs';

const FORMAT = 'job-ledger/0.1';
const FORMAT_V2 = 'job-ledger/0.2';
// 多池用量的池与单位：单位与推理内容锁的 usage.unit 是同一张表（beiming/infer/protocol.mjs 的 INFER_USAGE_UNITS），两边不许各自加。
const POOLS = ['graphics', 'infer', 'media'];
export const POOL_USAGE_UNITS = ['gpu-sec', 'npu-sec', 'vpu-sec', 'encode-sec', 'image', 'audio-sec', 'video-sec', 'token'];
const POOL_USAGE_KEYS = ['accelClass', 'cacheHit', 'pool', 'quantity', 'unit', 'wallMs'];
export const PROCESS_AUDIT_FORMAT = 'process-audit/0.1';
const TIERS = ['fable', 'opus', 'sonnet', 'haiku', 'other'];
const STATUSES = ['succeeded', 'failed', 'stopped', 'canceled'];
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const zeroTiers = () => Object.fromEntries(TIERS.map(tier => [tier, 0]));

function count(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} 必须是非负安全整数。`);
  return value;
}

function positiveCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} 必须是正安全整数。`);
  return value;
}

function amount(value, name) {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} 必须是非负有限数。`);
  return value;
}

function positive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} 必须是正数。`);
  return value;
}

function finite(value, name) {
  if (!Number.isFinite(value)) throw new RangeError(`${name} 超出可表示的范围。`);
  return value;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function plain(value, name) {
  if (!isPlainObject(value)) throw new TypeError(`${name} 必须是普通对象。`);
  return value;
}

function text(value, name) {
  if (typeof value !== 'string' || !value) throw new TypeError(`${name} 必须是非空字符串。`);
  return value;
}

function area(size, name) {
  if (!Array.isArray(size) || size.length !== 2) throw new TypeError(`${name} 必须是 [宽, 高]。`);
  return positiveCount(size[0], `${name}[0]`) * positiveCount(size[1], `${name}[1]`);
}

// 汇总要用到的六维成本：新行、旧 API 行映射出来的行、直接传给汇总的行，都过这一关。
function checkCosts(row) {
  plain(row, '账本记录');
  if (!STATUSES.includes(row.status)) throw new RangeError(`账本只记终态作业（${STATUSES.join('、')}）。`);
  amount(row.wallMs, 'wallMs');
  amount(row.gpuSeconds, 'gpuSeconds');
  const tokens = plain(row.tokensByTier, 'tokensByTier');
  for (const tier of Object.keys(tokens)) {
    if (!TIERS.includes(tier)) throw new RangeError(`未知的模型档位 ${tier}（可用：${TIERS.join('、')}）。`);
  }
  const total = TIERS.reduce((sum, tier) => sum + count(tokens[tier], `tokensByTier.${tier}`), 0);
  if (!Number.isSafeInteger(total)) throw new RangeError('各档 token 合计超出安全整数范围。');
  if (row.totalTokens !== total) throw new RangeError('totalTokens 必须等于各档 token 之和。');
  count(row.renderedFrames, 'renderedFrames');
  count(row.deliveredFrames, 'deliveredFrames');
  count(row.diskBytes, 'diskBytes');
  if (row.poolUsage !== undefined) {
    if (row.format !== FORMAT_V2) throw new RangeError('poolUsage 只属于 job-ledger/0.2 行。');
    checkPoolUsage(row.poolUsage);
  } else if (row.format === FORMAT_V2) {
    throw new RangeError('job-ledger/0.2 行必须带 poolUsage。');
  }
  return row;
}

/**
 * 多池用量条目（job-ledger/0.2 的 poolUsage）：每项六个键齐全、不多不少，池与单位只认登记过的值，数量与墙钟是非负有限数，cacheHit 是布尔值。
 * 返回逐项抄过的普通对象；写入前与读回后都过这一关，坏入参不落盘。
 */
export function checkPoolUsage(list, name = 'poolUsage') {
  if (!Array.isArray(list)) throw new TypeError(`${name} 必须是数组。`);
  return list.map((item, index) => {
    const at = `${name}[${index}]`;
    if (!isPlainObject(item)) throw new TypeError(`${at} 必须是普通对象。`);
    for (const key of Object.keys(item)) {
      if (!POOL_USAGE_KEYS.includes(key)) throw new RangeError(`${at} 不得出现未定义的键 ${key}。`);
    }
    if (!POOLS.includes(item.pool)) throw new RangeError(`${at}.pool 必须是 ${POOLS.join('、')} 之一。`);
    if (typeof item.accelClass !== 'string' || item.accelClass === '') throw new TypeError(`${at}.accelClass 必须是非空字符串。`);
    if (!POOL_USAGE_UNITS.includes(item.unit)) throw new RangeError(`${at}.unit 必须是 ${POOL_USAGE_UNITS.join('、')} 之一。`);
    amount(item.quantity, `${at}.quantity`);
    amount(item.wallMs, `${at}.wallMs`);
    if (typeof item.cacheHit !== 'boolean') throw new TypeError(`${at}.cacheHit 必须是布尔值。`);
    return { pool: item.pool, accelClass: item.accelClass, unit: item.unit, quantity: item.quantity, wallMs: item.wallMs, cacheHit: item.cacheHit };
  });
}

const poolUsageKey = (item) => `${item.pool}\u0000${item.accelClass}\u0000${item.unit}`;

function checkSettlement(row) {
  checkCosts(row);
  checkJobId(row.jobId);
  if (row.instance !== undefined && (typeof row.instance !== 'string' || !instancePattern.test(row.instance))) {
    throw new TypeError('instance 必须是作业实例标识。');
  }
  positiveCount(row.attempt, 'attempt');
  text(row.kind, 'kind');
  if (row.handler !== undefined) text(row.handler, 'handler');
  if (row.rev !== undefined) count(row.rev, 'rev');
  if (typeof row.gpuKnown !== 'boolean') throw new TypeError('gpuKnown 必须是布尔值。');
  return row;
}

/**
 * 两份用量按字段合并：update 里有的字段为准，缺的保留 base 的值；分档 token 逐档合并，update 只覆盖它实际回报的档位。
 * 多池用量按 池|加速器类别|单位 合并：update 覆盖同键的条目，base 独有的条目排在前面。
 * 已收到的部分用量与后到的运行记录合并、待补账累积已收到的值，都用它。
 */
export function mergeUsage(base, update) {
  const a = isPlainObject(base) ? base : {};
  const b = isPlainObject(update) ? update : {};
  const merged = { ...a, ...b };
  if (isPlainObject(a.tokensByTier) && isPlainObject(b.tokensByTier)) merged.tokensByTier = { ...a.tokensByTier, ...b.tokensByTier };
  if (Array.isArray(a.poolUsage) && Array.isArray(b.poolUsage)) {
    const groups = new Map();
    for (const item of a.poolUsage) {
      if (!isPlainObject(item)) {
        groups.set(Symbol(), [item]);
        continue;
      }
      const key = poolUsageKey(item);
      const list = groups.get(key);
      if (list) list.push(item);
      else groups.set(key, [item]);
    }
    const overridden = new Set();
    for (const item of b.poolUsage) {
      if (!isPlainObject(item)) {
        groups.set(Symbol(), [item]);
        continue;
      }
      const key = poolUsageKey(item);
      if (!overridden.has(key)) {
        overridden.add(key);
        groups.set(key, [item]);
      } else {
        groups.get(key).push(item);
      }
    }
    merged.poolUsage = [...groups.values()].flat();
  }
  return merged;
}

/** 工作区常规文件的字节数；顶层 cache/ 是跨作业缓存，不入账。符号链接不跟，目录不存在算 0。 */
export function measureDiskBytes(dir) {
  return directoryBytes(dir, true);
}

function isCacheDirectory(dir, name) {
  if (name === 'cache') return true;
  if (name.toLowerCase() !== 'cache') return false;
  // 大小写敏感卷的 Cache/ 可以是另一份输入；不跟符号链接，只看目录身份。
  const options = { bigint: true, throwIfNoEntry: false };
  const cache = fs.lstatSync(path.join(dir, 'cache'), options);
  if (!cache?.isDirectory()) return false;
  const candidate = fs.lstatSync(path.join(dir, name), options);
  return candidate?.dev === cache.dev && candidate.ino === cache.ino;
}

function directoryBytes(dir, topLevel) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let bytes = 0;
  for (const entry of entries) {
    if (topLevel && entry.isDirectory() && isCacheDirectory(dir, entry.name)) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) bytes += directoryBytes(file, false);
    // 别的作业正在原子写入时，暂存文件会在统计途中消失，消失的算 0。
    else if (entry.isFile()) bytes += fs.lstatSync(file, { throwIfNoEntry: false })?.size ?? 0;
  }
  return bytes;
}

/**
 * 把一行解析后的 JSON 认成账本记录：job-ledger/0.1 与 job-ledger/0.2 行逐字段校验后原样交回。
 * allowLegacyApiRows 时兼容已删除的旧 HTTP 接口写下的账本（<数据目录>/meta/<片子>.ledger.jsonl）：作业终态行映射成同样的六维并标 legacyApiRow，
 * 请求流水行与钩子行交回 null（不是作业成本）。旧行只有不分档的 tokens 与 modelTokens，两者都归进 other 档。
 */
export function normalizeLedgerEntry(raw, { allowLegacyApiRows = false } = {}) {
  plain(raw, '账本记录');
  if (raw.format === FORMAT || raw.format === FORMAT_V2) {
    positiveCount(raw.seq, 'seq');
    return checkSettlement(raw);
  }
  if (!allowLegacyApiRows) throw new TypeError(`不是 ${FORMAT} 或 ${FORMAT_V2} 行（旧 API 账本用 allowLegacyApiRows 读）。`);
  const step = typeof raw.step === 'string' && raw.step.startsWith('job.') ? raw.step.slice('job.'.length) : undefined;
  if (step === undefined && raw.kind !== 'job') {
    if (typeof raw.step === 'string' || raw.kind === 'request') return null;
    throw new TypeError('认不出的账本行。');
  }
  const tokens = count(raw.tokens ?? 0, 'tokens') + count(raw.modelTokens ?? 0, 'modelTokens');
  return checkCosts({
    legacyApiRow: true,
    ...(raw.seq !== undefined && { seq: positiveCount(raw.seq, 'seq') }),
    jobId: text(raw.jobId ?? raw.job, 'jobId'),
    attempt: 1,
    kind: step || 'job',
    ...(raw.rev !== undefined && { rev: count(raw.rev, 'rev') }),
    status: raw.status,
    wallMs: raw.wallMs,
    gpuSeconds: raw.gpuSeconds ?? 0,
    gpuKnown: typeof raw.gpuSeconds === 'number',
    tokensByTier: { ...zeroTiers(), other: tokens },
    totalTokens: tokens,
    renderedFrames: raw.frames ?? 0,
    deliveredFrames: 0,
    diskBytes: raw.diskBytes ?? 0,
  });
}

// 行号按物理行算：空行跳过但占号，报错的行号能直接在编辑器里找到。
function load(ledgerPath, options) {
  let content = '';
  try {
    content = fs.readFileSync(ledgerPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const rows = [];
  content.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const row = normalizeLedgerEntry(JSON.parse(line), options);
      if (row) rows.push(row);
    } catch (error) {
      throw new Error(`作业账本第 ${index + 1} 行损坏：${error.message}`, { cause: error });
    }
  });
  return { content, rows };
}

/** 读回账本的全部行；文件不存在是空账本，坏行直接报错。默认只认 job-ledger/0.1 与 0.2，旧 API 账本传 { allowLegacyApiRows: true }。 */
export function readJobLedger(ledgerPath, options) {
  return load(ledgerPath, options).rows;
}

const lockRaceCodes = new Set(['ENOENT', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const lockGraceMs = 15;
const lockMaxBackoffMs = 20;
const staleRecheckMs = 250;
const rapidReacquireWindowMs = 40;
const rapidReacquireStreakLimit = 1;
const rapidReacquireYieldMs = 10;
const contendedReacquireYieldMs = 20;
// 本进程已经退出临界区、却没能删掉的锁的 UUID 凭据。进程还活着，按进程号的陈旧锁清理不会碰它，靠这份登记认出来回收。
const abandonedLocks = new Set();
// 记录本进程最近一次释放各把锁的时间与连续获取次数，防止单进程紧循环反复抢锁饿死其他等待进程。
const recentReleases = new Map();

function isLockRace(error, lock, removingStaging = false) {
  if (!lockRaceCodes.has(error.code) && !(removingStaging && error.code === 'ENOTEMPTY')) return false;
  return fs.statSync(path.dirname(lock), { throwIfNoEntry: false })?.isDirectory();
}

function lockIdentity(lock) {
  try {
    const stat = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    return stat.ino > 0n
      ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`
      : `stat:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
  } catch (error) {
    if (isLockRace(error, lock)) return null;
    throw error;
  }
}

// Windows 上另一个进程刚读过锁时，删除也可能暂时失败。不要递归删除锁路径。
// locate 每次尝试前都重新认一遍要删的是哪个：退避期间目录可能被轮换，认不到自己的就什么都不删。
function removeWithRetry(locate, options) {
  for (let retry = 0; ; retry++) {
    const file = locate();
    if (!file) return;
    try {
      fs.rmSync(file, options);
      return;
    } catch (error) {
      if (!isLockRace(error, file, options?.recursive)) throw error;
      if (error.code === 'ENOENT') {
        // 认到之后、删除之前被轮换走了：换了位置就接着删新位置上的，还在原地或找不到才算已经没了
        const moved = locate();
        if (!moved || moved === file) return;
      }
      if (retry === 5) throw error;
      Atomics.wait(sleeper, 0, 0, lockGraceMs * (retry + 1));
    }
  }
}

// 锁文件第一段是持锁进程号（后面跟本次持锁的 UUID 凭据，旧格式只有进程号）。只有拿到 .break 的进程才能删陈旧锁，而且删之前重读一遍进程号，所以活着的锁不会被误删。
// shortcut: 进程号被系统复用，或进程恰好死在持有 .break 的瞬间，陈旧锁就清不掉、追加会超时报错（不会写坏账），那时手工删掉 .lock 与 .lock.break；要无人值守恢复再换成带租期的锁。
function clearStaleLock(lock) {
  const breaker = `${lock}.break`;
  try {
    fs.writeFileSync(breaker, '', { flag: 'wx' });
  } catch (error) {
    if (isLockRace(error, lock)) return 'contended';
    throw error;
  }
  let status = 'contended';
  let bodyError;
  try {
    const [pid, token] = fs.readFileSync(lock, 'utf8').trim().split(/\s+/);
    if (abandonedLocks.has(token) || !processIsAlive(Number(pid))) {
      fs.rmSync(lock);
      abandonedLocks.delete(token);
      status = 'cleared';
    } else {
      status = 'alive';
    }
  } catch (error) {
    if (!isLockRace(error, lock)) {
      bodyError = error;
      throw error;
    }
  } finally {
    if (bodyError) {
      try {
        removeWithRetry(() => breaker);
      } catch {
        // 主错误优先
      }
    } else {
      removeWithRetry(() => breaker);
    }
  }
  return status;
}

// 硬链接一旦成功就已持锁，暂存目录交回给持锁者清理，不能把清理失败当作未取得锁。
function publishLock(lock, payload) {
  const staging = path.join(path.dirname(lock), `.write-${randomUUID()}`);
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    const pending = path.join(staging, 'pending');
    // 锁文件只在存活进程间互斥，内核页缓存对本机全部进程立即可见，不需要每次建锁都刷盘。
    fs.writeFileSync(pending, payload, { flag: 'wx' });
    const snap = fs.lstatSync(pending, { bigint: true }); // 硬链接出来的锁与它是同一个节点：链接之前就拿到节点号
    fs.linkSync(pending, lock);
    return { staging, snap };
  } catch (error) {
    try {
      removeWithRetry(() => locateOwned(staging), { recursive: true });
    } catch (cleanupError) {
      if (!isLockRace(cleanupError, staging, true)) throw cleanupError;
    }
    throw error;
  }
}

export function withFileLock(file, run, timeoutMs = 10_000, label = '账本') {
  const lock = `${file}.lock`;
  const deadline = performance.now() + amount(timeoutMs, 'lockTimeoutMs');
  // 凭据在建锁之前就定好：进程号给陈旧锁清理看，UUID 认这一次持锁。
  const token = randomUUID();
  const payload = `${process.pid} ${token}\n`;
  let held;
  // 节点号对得上就是自己的，不用开文件，句柄耗尽时照样能放锁；拿不到节点号（为 0）或对不上再读内容按凭据认。
  const mine = candidate => {
    const now = fs.lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    if (!now) return false;
    return (held.snap.ino > 0n && now.ino === held.snap.ino && now.dev === held.snap.dev) || fs.readFileSync(candidate, 'utf8') === payload;
  };
  // 锁所在目录从建锁那一刻起随时可能被轮换、原路径重建，原路径上的 .lock 就是新目录的锁：只认自己建的那个，兄弟目录列不出来就报错。
  const locate = () => locateOwned(lock, mine, true);
  // 删不掉不能报成功：登记凭据再把错误抛出去，故障过后本进程下一次取这把锁时回收它。
  const release = () => {
    try {
      removeWithRetry(locate);
    } catch (error) {
      abandonedLocks.add(token);
      throw error;
    }
  };

  let consecutive = 0;
  const previous = recentReleases.get(lock);
  const enterNow = performance.now();
  if (previous && enterNow >= previous.at && enterNow - previous.at < rapidReacquireWindowMs) {
    consecutive = previous.streak + 1;
    // 无竞争保持 10ms；观察到并发竞争时按连续次数拉长至 20–32ms（高于 Windows 15.6ms 滴答），避免单进程连抢饿死等待者。
    const yieldMs = previous.contended ? Math.min(32, contendedReacquireYieldMs + consecutive * 4) : rapidReacquireYieldMs;
    if (consecutive >= rapidReacquireStreakLimit && !fs.existsSync(lock) && deadline - enterNow > yieldMs * 4) {
      Atomics.wait(sleeper, 0, 0, yieldMs);
    }
  }

  const staleGraceMs = Math.min(120, Math.max(lockGraceMs, Math.floor(timeoutMs / 4)));
  let observedKey = null;
  let observedAt = enterNow;
  let nextStaleCheckAt = enterNow + staleGraceMs;
  let firstWait = true;
  let waited = false;
  let waitStart = enterNow;
  for (;;) {
    if (!fs.existsSync(lock)) {
      try {
        held = publishLock(lock, payload);
      } catch (error) {
        if (!isLockRace(error, lock)) throw error;
      }
      if (held) {
        // 硬链接刚成功目录就可能被轮换：自己的锁落进旧目录，原路径上是空的新目录或别人的锁。
        // 原路径上确实是自己的锁才进临界区；不是就回收掉，按剩余时间在原路径上重新取。
        let entered = false;
        try {
          removeWithRetry(() => locateOwned(held.staging), { recursive: true });
          entered = retrySharing(lock, () => mine(lock), 12, fs.constants.R_OK);
        } finally {
          if (!entered) release();
        }
        if (entered) break;
        held = undefined;
      }
    }
    const now = performance.now();
    if (firstWait) {
      waitStart = now;
      waited = true;
    }
    const remaining = deadline - now;
    if (remaining <= 0) throw Object.assign(new Error(`等待${label}锁 ${lock} 超时：另一个进程正持有它，或锁所在目录不可写。`), { code: 'ETIMEDOUT' });
    const key = lockIdentity(lock);
    if (key !== observedKey) {
      observedKey = key;
      observedAt = now;
      nextStaleCheckAt = now + staleGraceMs;
    }
    // 等锁时间越久轮询越密（老等锁者优先抢回），短等锁者保持较长退避把窗口让给更早到达的进程。
    const waitedMs = now - waitStart;
    const capMs = waitedMs >= 250 ? 4 : waitedMs >= 100 ? 8 : lockMaxBackoffMs;
    const stepMs = firstWait
      ? Math.min(lockGraceMs, remaining)
      : Math.min(Math.max(2, Math.round(capMs * (0.5 + Math.random() * 0.5))), remaining);
    Atomics.wait(sleeper, 0, 0, stepMs);
    firstWait = false;
    const afterWait = performance.now();
    // 慢刷盘临界区先留足时间给持锁者释放，不急着读 PID 或抢 .break；同一把已确认存活的锁按 staleRecheckMs 节流复核，减少 Windows 句柄争用。
    if (afterWait >= nextStaleCheckAt && deadline - afterWait >= 0 && fs.existsSync(lock)) {
      const afterKey = lockIdentity(lock);
      if (afterKey && afterKey === observedKey) {
        const probe = clearStaleLock(lock);
        const probeNow = performance.now();
        if (probe === 'alive') {
          nextStaleCheckAt = Math.max(probeNow + lockGraceMs, (probeNow < observedAt + staleRecheckMs ? observedAt : probeNow) + staleRecheckMs);
        } else if (probe === 'cleared') {
          observedKey = null;
          observedAt = probeNow;
          nextStaleCheckAt = probeNow + staleGraceMs;
        }
      } else {
        observedKey = afterKey;
        observedAt = afterWait;
        nextStaleCheckAt = afterWait + staleGraceMs;
      }
    }
  }
  // 临界区里目录还可能再被轮换：回调用它取「锁所在那一代」的目标路径，读写才落在自己锁住的目录里。
  const locked = () => {
    const at = locate();
    if (!at) throw Object.assign(new Error(`${label}锁在临界区内丢失。`), { code: 'ENOENT' });
    return at.slice(0, -'.lock'.length);
  };
  const ownsLock = candidate => retrySharing(candidate, () => mine(candidate), 12, fs.constants.R_OK);
  let result;
  try {
    result = run(locked, ownsLock);
  } catch (error) {
    try {
      release();
    } catch {
      // 回调的错误优先；删不掉的锁已登记凭据
    }
    throw error;
  }
  release();
  if (recentReleases.size > 64) recentReleases.clear();
  recentReleases.set(lock, { at: performance.now(), streak: waited ? 0 : Math.min(consecutive, 4), contended: waited });
  return result;
}

/**
 * 清理前采样并校验结算载荷。只有实际追加账本时才分配 seq。
 * 显卡秒：给了 gpuSeconds 就用它（调用方的实测优先，不与帧元数据相加，免得重复计）；没给就把 frameMetas 每帧的 timing.renderMs 加起来；
 * 两样都没给记 0 并标 gpuKnown: false。磁盘字节：给了 diskBytes 就用它；没给就实测 workspaceDir。
 * 给了 poolUsage 才写 job-ledger/0.2 行；没有的仍写 0.1，读账不认旧版的调用方照旧读得懂。
 */
export function prepareSettlement(entry) {
  const { frameMetas, tokensByTier = {}, workspaceDir, poolUsage } = plain(entry, '账本记录');
  if (frameMetas !== undefined && !Array.isArray(frameMetas)) throw new TypeError('frameMetas 必须是数组。');
  const tokens = { ...zeroTiers(), ...plain(tokensByTier, 'tokensByTier') };
  return checkSettlement({
    format: poolUsage === undefined ? FORMAT : FORMAT_V2,
    ...(entry.instance !== undefined && { instance: entry.instance }),
    jobId: entry.jobId,
    attempt: entry.attempt === undefined ? 1 : entry.attempt,
    kind: entry.kind,
    ...(entry.handler !== undefined && { handler: entry.handler }),
    ...(entry.rev !== undefined && { rev: entry.rev }),
    status: entry.status,
    wallMs: entry.wallMs,
    // 先把毫秒加完再除一次，整数毫秒的帧就得到精确的秒数。
    gpuSeconds: entry.gpuSeconds !== undefined ? entry.gpuSeconds :
      (frameMetas ?? []).reduce((ms, meta) => ms + amount(meta?.timing?.renderMs, 'meta.timing.renderMs'), 0) / 1000,
    gpuKnown: entry.gpuSeconds !== undefined || frameMetas !== undefined,
    tokensByTier: tokens,
    totalTokens: TIERS.reduce((sum, tier) => sum + tokens[tier], 0),
    renderedFrames: entry.renderedFrames,
    deliveredFrames: entry.deliveredFrames,
    diskBytes: entry.diskBytes !== undefined || workspaceDir === undefined ? entry.diskBytes : measureDiskBytes(workspaceDir),
    ...(poolUsage !== undefined && { poolUsage: checkPoolUsage(poolUsage) }),
  });
}

export function appendSettlement(ledgerPath, settlement, { lockTimeoutMs } = {}) {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  // shortcut: 每次追加都在锁里重读整本账来查重、取序号，单次 O(行数)；账本到十万行级再换成尾部索引。
  return withFileLock(ledgerPath, locked => {
    let target;
    let loaded;
    do {
      target = locked();
      loaded = load(target);
    } while (locked() !== target); // 读账途中目录被轮换，读到的可能是原路径上新目录的账：认回持锁的那一代重读
    const { content, rows } = loaded;
    // 去重键带作业实例：同名作业归档重建后的两代各记各的；升级前没有实例的行与没有实例的作业照旧互认
    const settled = rows.find(existing => existing.instance === settlement.instance &&
      existing.jobId === settlement.jobId && existing.attempt === settlement.attempt);
    if (settled) return settled;
    const seq = rows.reduce((max, existing) => Math.max(max, existing.seq), 0) + 1;
    if (!Number.isSafeInteger(seq) || seq < 1) throw new RangeError('作业账本序号已达安全整数上限。');
    const row = normalizeLedgerEntry({ ...settlement, seq });
    // 上一次写入断在半行或被人手改掉了结尾换行时，先补换行，新行不会接在旧行后面。
    fs.appendFileSync(target, `${content && !content.endsWith('\n') ? '\n' : ''}${JSON.stringify(row)}\n`, { flush: true });
    return row;
  }, lockTimeoutMs);
}

/** 同一 (instance, jobId, attempt) 的重复结算交回首次写入的账本行。 */
export function appendJobLedger(ledgerPath, entry, options) {
  return appendSettlement(ledgerPath, prepareSettlement(entry), options);
}

/**
 * 汇总账本：传行数组，或账本路径（options 同 readJobLedger）。磁盘是存量不是流量，所以取峰值 maxDiskBytes，其余各维相加。
 * gpuUnknownRows 是没有显卡秒实测的行数：它不为 0 时，gpuSeconds 合计只是下限。
 * poolUsageSummary 汇总 0.2 行的多池用量：整体、按池（byPool）、按单位（byUnit）各记条目数、缓存命中数、数量与墙钟合计；池与单位栏位齐全，没有的记 0。
 */
export function summarizeJobLedger(rowsOrPath, options) {
  const rows = typeof rowsOrPath === 'string' ? readJobLedger(rowsOrPath, options) : rowsOrPath;
  if (!Array.isArray(rows)) throw new TypeError('汇总需要账本路径或行数组。');
  const bucket = () => ({ calls: 0, cacheHits: 0, totalQuantity: 0, totalWallMs: 0 });
  const poolUsageSummary = { ...bucket(), byPool: Object.fromEntries(POOLS.map(pool => [pool, bucket()])), byUnit: Object.fromEntries(POOL_USAGE_UNITS.map(unit => [unit, bucket()])) };
  const sum = {
    count: rows.length,
    ...Object.fromEntries(STATUSES.map(status => [status, 0])),
    wallMs: 0,
    gpuSeconds: 0,
    gpuUnknownRows: 0,
    legacyRows: 0,
    tokensByTier: zeroTiers(),
    totalTokens: 0,
    renderedFrames: 0,
    deliveredFrames: 0,
    maxDiskBytes: 0,
  };
  rows.forEach((row, index) => {
    try {
      checkCosts(row);
    } catch (error) {
      error.message = `第 ${index + 1} 条账本记录无效：${error.message}`;
      throw error;
    }
    sum[row.status] += 1;
    sum.wallMs += row.wallMs;
    sum.gpuSeconds += row.gpuSeconds;
    if (row.gpuKnown === false) sum.gpuUnknownRows += 1;
    if (row.legacyApiRow === true) sum.legacyRows += 1;
    for (const tier of TIERS) sum.tokensByTier[tier] += row.tokensByTier[tier];
    sum.totalTokens += row.totalTokens;
    sum.renderedFrames += row.renderedFrames;
    sum.deliveredFrames += row.deliveredFrames;
    sum.maxDiskBytes = Math.max(sum.maxDiskBytes, row.diskBytes);
    for (const item of row.poolUsage ?? []) {
      for (const into of [poolUsageSummary, poolUsageSummary.byPool[item.pool], poolUsageSummary.byUnit[item.unit]]) {
        into.calls += 1;
        if (item.cacheHit) into.cacheHits += 1;
        into.totalQuantity += item.quantity;
        into.totalWallMs += item.wallMs;
      }
    }
  });
  // 各档都不超过合计，所以查这三项就够了。
  for (const name of ['totalTokens', 'renderedFrames', 'deliveredFrames']) {
    if (!Number.isSafeInteger(sum[name])) throw new RangeError(`${name} 累计超出安全整数范围。`);
  }
  finite(sum.wallMs, 'wallMs 累计');
  finite(sum.gpuSeconds, 'gpuSeconds 累计');
  for (const into of [poolUsageSummary, ...Object.values(poolUsageSummary.byPool), ...Object.values(poolUsageSummary.byUnit)]) {
    finite(into.totalQuantity, 'poolUsage quantity 累计');
    finite(into.totalWallMs, 'poolUsage wallMs 累计');
  }
  sum.poolUsageSummary = poolUsageSummary;
  return sum;
}

/**
 * 渲染前报价：用草稿的实测耗时推终渲。
 * 一阶模型：单帧耗时与像素数、采样数成正比；墙钟按同一比例放大，保留草稿实测的墙钟与显卡秒之比。
 * 帧数、画幅与采样数只收正安全整数；报价不取整，溢出时报错而不是交回 Infinity。
 */
export function quoteFromDraft({ draftFrames, draftGpuSeconds, draftWallMs, draftSize, draftSamples, targetFrames, targetSize, targetSamples }) {
  const areaScale = area(targetSize, 'targetSize') / area(draftSize, 'draftSize');
  const sampleScale = positiveCount(targetSamples, 'targetSamples') / positiveCount(draftSamples, 'draftSamples');
  const scale = areaScale * sampleScale * positiveCount(targetFrames, 'targetFrames') / positiveCount(draftFrames, 'draftFrames');
  return {
    areaScale,
    sampleScale,
    perFrameGpuSeconds: positive(draftGpuSeconds, 'draftGpuSeconds') / draftFrames,
    estimatedGpuSeconds: finite(draftGpuSeconds * scale, 'estimatedGpuSeconds'),
    estimatedWallMs: finite(positive(draftWallMs, 'draftWallMs') * scale, 'estimatedWallMs'),
  };
}

/* ---------------- 宿主独占进程审计账本（独立于成本账本，防符号链接穿透） ---------------- */

const AUDIT_WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0);
const AUDIT_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const AUDIT_STATUSES = new Set(['succeeded', 'failed', 'timed-out', 'spawn-failed', 'running']);
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const auditError = (code, message, Base = Error) => Object.assign(new Base(message), { code });
const normCase = (p) => (CASE_INSENSITIVE_FS ? p.toLowerCase() : p);
const insidePath = (parent, child) => {
  const rel = path.relative(normCase(parent), normCase(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};
const tryRealNative = (target) => { try { return fs.realpathSync.native(target); } catch { return target; } };
function canonicalizePath(target) {
  let cur = path.resolve(target);
  const tail = [];
  while (!fs.lstatSync(cur, { throwIfNoEntry: false })) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  const base = tryRealNative(cur);
  return tail.length ? path.join(base, ...tail.reverse()) : base;
}

function assertNoSymlinkSegments(absDir, createDir) {
  let startDir = path.parse(absDir).root;
  if (process.platform === 'darwin') {
    const tmpRaw = path.resolve(os.tmpdir());
    const hit = [...new Set([tmpRaw, tryRealNative(tmpRaw), '/tmp', '/private/tmp'])].sort((a, b) => b.length - a.length)
      .find((prefix) => absDir !== prefix && insidePath(prefix, absDir));
    if (hit) startDir = hit;
  }
  const rel = path.relative(startDir, absDir);
  let cur = startDir;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, segment);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) throw auditError('contract.bad-path', '进程审计目录路径不得经过符号链接。');
      if (!st.isDirectory()) throw auditError('contract.bad-path', '进程审计目录路径包含非目录节点。');
    } else if (createDir) {
      fs.mkdirSync(cur, { mode: 0o700 });
      const created = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (!created || created.isSymbolicLink() || !created.isDirectory()) throw auditError('contract.bad-path', '进程审计目录创建后校验失败。');
    }
  }
  return canonicalizePath(absDir);
}

/** 校验并解析宿主独占进程审计目录及作业审计文件路径：逐级防符号链接、大小写规范化防工作区重叠。 */
export function resolveHostAuditPath(auditDir, jobId, { workspaceDir = null, createDir = false } = {}) {
  if (typeof auditDir !== 'string' || !auditDir.trim() || auditDir.includes('\0')) throw auditError('usage.bad-argument', '进程审计目录必须是非空字符串路径。', TypeError);
  if (auditDir.split(/[\\/]/).includes('..')) throw auditError('contract.bad-path', '进程审计目录路径不得包含 .. 段。');
  const absDir = path.resolve(auditDir);
  if (path.parse(absDir).root === absDir) throw auditError('contract.bad-path', '进程审计目录不得是文件系统根目录。');
  const safeId = jobId === null ? null : checkJobId(jobId);
  let realDir = assertNoSymlinkSegments(absDir, false);
  for (const ws of (Array.isArray(workspaceDir) ? workspaceDir : [workspaceDir]).filter((w) => typeof w === 'string' && w.trim())) {
    const wsAbs = path.resolve(ws), wsReal = canonicalizePath(wsAbs);
    if (insidePath(wsAbs, absDir) || insidePath(absDir, wsAbs) || insidePath(wsReal, realDir) || insidePath(realDir, wsReal)) {
      throw auditError('contract.bad-path', '进程审计目录必须位于沙箱工作区之外的宿主独占目录。');
    }
  }
  if (createDir) realDir = assertNoSymlinkSegments(absDir, true);
  if (safeId === null) return { dir: realDir, file: null };
  const file = path.join(realDir, `${safeId}.process-audit.jsonl`);
  const fst = fs.lstatSync(file, { throwIfNoEntry: false });
  if (fst && (fst.isSymbolicLink() || !fst.isFile())) throw auditError('contract.bad-path', '进程审计文件必须是普通文件，不得是符号链接。');
  return { dir: realDir, file };
}

function normalizeAuditProcess(proc, { jobId, attempt, instance }) {
  plain(proc, '进程审计条目');
  if (proc.jobId !== undefined && proc.jobId !== jobId) throw auditError('contract.bad-value', `进程审计条目的 jobId（${String(proc.jobId)}）与目标作业（${jobId}）不符。`);
  if (proc.attempt !== undefined && proc.attempt !== attempt) throw auditError('contract.bad-value', `进程审计条目的 attempt（${String(proc.attempt)}）与目标轮次（${attempt}）不符。`);
  if (proc.instance !== undefined && instance !== undefined && proc.instance !== instance) throw auditError('contract.bad-value', `进程审计条目的 instance（${String(proc.instance)}）与目标实例（${instance}）不符。`);
  const command = Array.isArray(proc.command) && proc.command.length > 0 && proc.command.every((a) => typeof a === 'string')
    ? [...proc.command]
    : (typeof proc.file === 'string' && proc.file.trim() ? [proc.file, ...(Array.isArray(proc.args) ? proc.args.map(String) : [])] : null);
  if (!command) throw auditError('usage.bad-argument', '进程审计条目必须提供真实可执行命令（command 或 file）。', TypeError);
  const status = proc.status ?? 'succeeded';
  if (!AUDIT_STATUSES.has(status)) throw auditError('usage.bad-argument', `进程审计状态无效：${String(status)}`, RangeError);
  return {
    jobId, attempt, ...(instance !== undefined && { instance }),
    pid: Number.isSafeInteger(proc.pid) && proc.pid >= 1 ? proc.pid : null,
    file: command[0], args: command.slice(1), command, status,
    ...(typeof proc.outerFile === 'string' && proc.outerFile ? { outerFile: proc.outerFile } : {}),
    ...(typeof proc.backend === 'string' && proc.backend ? { backend: proc.backend } : {}),
    ...(typeof proc.renderer === 'string' && proc.renderer ? { renderer: proc.renderer } : {}),
    ...(typeof proc.step === 'string' && proc.step.trim() ? { step: proc.step.trim() } : {}),
    ...(Number.isSafeInteger(proc.frame) && proc.frame >= 0 ? { frame: proc.frame } : {}),
    ...(Array.isArray(proc.frames) ? { frames: proc.frames.filter((f) => Number.isSafeInteger(f) && f >= 0) } : {}),
    ...(Number.isSafeInteger(proc.in) && proc.in >= 0 && Number.isSafeInteger(proc.out) && proc.out > proc.in ? { in: proc.in, out: proc.out } : {}),
    ...(typeof proc.shot === 'string' && proc.shot ? { shot: proc.shot } : {}),
    ...(proc.code !== undefined ? { code: proc.code } : {}),
    ...(proc.signal !== undefined ? { signal: proc.signal } : {}),
    ...(typeof proc.timedOut === 'boolean' ? { timedOut: proc.timedOut } : {}),
    ...(typeof proc.spawnError === 'string' && proc.spawnError ? { spawnError: proc.spawnError } : {}),
    recordedAt: typeof proc.recordedAt === 'string' && proc.recordedAt ? proc.recordedAt : new Date().toISOString(),
  };
}

export function prepareProcessAuditRecord(record) {
  plain(record, '进程审计记录');
  const jobId = checkJobId(record.jobId);
  if (!Number.isSafeInteger(record.attempt) || record.attempt < 1) throw auditError('usage.bad-argument', '进程审计必须显式绑定正整数 attempt。', RangeError);
  const { attempt, instance } = record;
  if (instance !== undefined && (typeof instance !== 'string' || !instancePattern.test(instance))) throw auditError('usage.bad-argument', '进程审计的 instance 必须是有效作业实例标识。', TypeError);
  if (!Array.isArray(record.processes) || record.processes.length === 0) throw auditError('usage.bad-argument', '进程审计记录必须包含至少一条进程条目。', RangeError);
  return {
    format: PROCESS_AUDIT_FORMAT, ...(instance !== undefined && { instance }), jobId, attempt,
    processes: record.processes.map((proc) => normalizeAuditProcess(proc, { jobId, attempt, instance })),
    recordedAt: typeof record.recordedAt === 'string' && record.recordedAt ? record.recordedAt : new Date().toISOString(),
  };
}

/** 追加一条进程审计记录到宿主独占目录（绝不写入作业成本账本，使用 O_NOFOLLOW 拒绝符号链接）。 */
export function appendProcessAudit(auditDir, record, { workspaceDir = null, lockTimeoutMs } = {}) {
  const row = prepareProcessAuditRecord(record);
  const { file } = resolveHostAuditPath(auditDir, row.jobId, { workspaceDir, createDir: true });
  return withFileLock(file, (locked) => {
    const target = locked();
    const fst = fs.lstatSync(target, { throwIfNoEntry: false });
    if (fst && (fst.isSymbolicLink() || !fst.isFile())) throw auditError('contract.bad-path', '进程审计文件必须是普通文件，不得是符号链接。');
    let fd;
    try {
      fd = fs.openSync(target, AUDIT_WRITE_FLAGS, 0o600);
      if (!fs.fstatSync(fd).isFile()) throw auditError('contract.bad-path', '进程审计目标必须是普通文件。');
      fs.writeSync(fd, `${JSON.stringify(row)}\n`, null, 'utf8');
      fs.fsyncSync(fd);
    } catch (error) {
      if (error?.code === 'ELOOP') throw auditError('contract.bad-path', '进程审计拒绝跟随符号链接写入。');
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return { path: target, record: row };
  }, lockTimeoutMs, '进程审计');
}

/** 安全写盘封装：安全/入参违规仍抛出，路径预检与写入期的 ENOSPC/EIO 等 I/O 故障统一返回可重试状态。 */
export function tryAppendProcessAudit(auditDir, record, options = {}) {
  const row = prepareProcessAuditRecord(record);
  try {
    return { ok: true, retryable: false, path: appendProcessAudit(auditDir, row, options).path, record: row };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (code.startsWith('contract.') || code.startsWith('usage.') || error instanceof TypeError || error instanceof RangeError) throw error;
    return { ok: false, retryable: true, code: code || 'EIO', error: error?.message || String(error), pendingRecord: row };
  }
}

/** 按 (jobId, attempt) 严格读取宿主独占进程审计记录；省略或非法 attempt 一律拒收，合并同轮全部步骤不丢记录。 */
export function readProcessAudit(auditDir, { jobId, attempt, instance, workspaceDir = null } = {}) {
  const safeId = checkJobId(jobId);
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw auditError('usage.bad-argument', '读取进程审计必须显式指定正整数 attempt，禁止省略轮次。', RangeError);
  const { file } = resolveHostAuditPath(auditDir, safeId, { workspaceDir, createDir: false });
  let fd, content;
  try {
    fd = fs.openSync(file, AUDIT_READ_FLAGS);
    if (!fs.fstatSync(fd).isFile()) throw auditError('contract.bad-path', '进程审计文件必须是普通文件。');
    content = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    if (error?.code === 'ELOOP') throw auditError('contract.bad-path', '进程审计拒绝跟随符号链接读取。');
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  const matched = [];
  content.split('\n').forEach((line, index) => {
    if (!line.trim()) return;
    let parsed;
    try { parsed = JSON.parse(line); } catch (error) { throw new Error(`进程审计第 ${index + 1} 行损坏：${error.message}`, { cause: error }); }
    if (!isPlainObject(parsed) || parsed.format !== PROCESS_AUDIT_FORMAT || !Array.isArray(parsed.processes)) throw new Error(`进程审计第 ${index + 1} 行格式无效。`);
    if (parsed.jobId !== safeId || parsed.attempt !== attempt || (instance !== undefined && parsed.instance !== instance)) return;
    for (const proc of parsed.processes) {
      matched.push({ ...proc, format: PROCESS_AUDIT_FORMAT, jobId: parsed.jobId, attempt: parsed.attempt, ...(parsed.instance !== undefined ? { instance: parsed.instance } : {}) });
    }
  });
  return matched;
}
