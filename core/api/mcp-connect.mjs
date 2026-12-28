// 北冥引擎 · 零配置 MCP 连接器（beiming mcp connect）：
// 文件锁单例守护进程（127.0.0.1 随机空闲端口）、$BEIMING_HOME 0o700 目录与 0o600 令牌、stdio EOF 引用计数回收。
// 安全边界（Fail-Closed）：home / 令牌 / 锁 / 状态文件一律不认符号链接，令牌只发给回环地址上的守护进程且 0o600 原子写；
// 守护进程常驻 error 监听，断开即关闭全部连接，异常路径不泄漏监听句柄、不留未处理拒绝。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/cli/src/mcp-connector.ts
// 做法参考 pascalorg/editor@470a4857:packages/cli/src/mcp-service.ts
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile, atomicWriteJson } from '../foundation/index.mjs';
import { resolveBeimingHome } from '../foundation/config.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { RUN_ACTIONS } from './contract.mjs';
import { attachEnvelope, permissionDenied } from './errors-helper.mjs';
import { createV4McpServer, runStdioMcp } from './mcp.mjs';
import { tokenMatches } from './server-helpers.mjs';
import { createV4ControlPlane, createV4HttpHandler } from './server.mjs';

// 数据目录的取法放在 core/foundation/config.mjs：插件登记命令（beiming plugin）也用它，不必牵出接口层。
export { resolveBeimingHome };

const POSIX = process.platform !== 'win32';
const REAL_PATH_EXPECTED = 'BEIMING_HOME 目录及 token / daemon.lock / daemon.json 均为真实路径，不得为符号链接';

const missing = (err) => { if (err?.code === 'ENOENT') return null; throw err; };
const gone = (err) => { if (err?.code !== 'ENOENT') throw err; };

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** lstat 只认普通文件：符号链接（含 Windows junction）与其它类型一律拒绝，杜绝顺着链接把读写挪出安全目录；不存在返回 null。 */
async function lstatRealFile(file, at) {
  const stat = await fs.lstat(file).catch(missing);
  if (stat && !stat.isFile()) throw permissionDenied(REAL_PATH_EXPECTED, at, path.basename(file));
  return stat;
}

const EMPTY_LOCK_GRACE_MS = 250;
// Windows NTFS 在并发 unlink + open/link 时会把 delete-pending 或共享冲突映射成 EPERM/EACCES/EBUSY。
const WINDOWS_TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const WIN_LOCK_RETRY_DELAYS_MS = Object.freeze([0, 0, 2, 5, 10, 20, 40]);

async function waitLockRetry(delayMs, sleepImpl) {
  if (delayMs === 0 && sleepImpl === sleep) {
    // 首批用 setImmediate 避开 Windows 15.6ms 定时器量化，让刚读完的句柄及时 close。
    await new Promise((resolve) => setImmediate(resolve));
    return;
  }
  await sleepImpl(delayMs);
}

async function lstatOrState(lockPath, fsImpl) {
  try {
    return { kind: 'stat', stat: await fsImpl.lstat(lockPath) };
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'error', err };
  }
}

/** 被占用的锁文件分类：missing / foreign / 普通文件（附 stat 与持有者 pid）。句柄已打开的分支 stat 一律取句柄 fdStat（FD-Bound Stat Consistency），
 * 不取 open 前的 lstat：二者之间可能换锁或就地写入，回报 lstat 会让宽限期时间戳与 inode 比对错位；只有没能打开句柄的分支才用 lstat 的 stat。 */
export async function inspectLock(lockPath, fsImpl = fs, {
  platform = process.platform,
  sleepImpl = sleep,
  mono = null,
  deadline = Infinity,
} = {}) {
  const isWindows = platform === 'win32';
  const stat = await fsImpl.lstat(lockPath).catch(missing);
  if (!stat) return { kind: 'missing' };
  if (!stat.isFile()) return { kind: 'foreign', stat };
  let fh = null;
  try {
    const flags = fsConstants.O_RDONLY
      | (fsConstants.O_NOFOLLOW || 0)
      | (fsConstants.O_NONBLOCK || 0);
    for (let attempt = 0; ; attempt += 1) {
      try {
        fh = await fsImpl.open(lockPath, flags);
        break;
      } catch (err) {
        if (!isWindows || !WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code)) throw err;
        // delete-pending 窗口内先核实路径是否已消失或已非普通文件；持久权限错重试耗尽后仍原样上抛。
        const probe = await lstatOrState(lockPath, fsImpl);
        if (probe.kind === 'missing') return { kind: 'missing' };
        if (probe.kind === 'stat' && !probe.stat.isFile()) return { kind: 'foreign', stat: probe.stat };
        if (attempt >= WIN_LOCK_RETRY_DELAYS_MS.length || (mono && mono() >= deadline)) throw err;
        const baseDelay = WIN_LOCK_RETRY_DELAYS_MS[attempt];
        const waitMs = mono ? Math.min(baseDelay, Math.max(0, deadline - mono())) : baseDelay;
        await waitLockRetry(waitMs, sleepImpl);
      }
    }
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) return { kind: 'foreign', stat: fdStat };
    const text = await fh.readFile({ encoding: 'utf8' });
    if (!text.trim()) return { kind: 'file', stat: fdStat, owner: null, empty: true };
    let parsed;
    // 只有 JSON.parse 的 SyntaxError 才算「损坏锁」（沿用空锁的可回收判定）。
    try { parsed = JSON.parse(text); } catch { return { kind: 'file', stat: fdStat, owner: null, empty: true }; }
    return {
      kind: 'file',
      stat: fdStat,
      owner: Number.isSafeInteger(parsed?.pid) ? parsed.pid : null,
      nonce: parsed?.nonce ?? null,
      empty: false,
    };
  } catch (err) {
    // Fail-Closed Lock Inspection：仅 ENOENT（无锁）与 ELOOP（符号链接）可归类；EACCES / EPERM / EMFILE / EIO 等
    // OS I/O 故障一律上抛，绝不降级成「空锁」而让调用方按陈旧锁回收、误删读不到的活锁。
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (err?.code === 'ELOOP') return { kind: 'foreign', stat };
    throw err;
  } finally {
    if (fh !== null) await fh.close().catch(() => {});
  }
}

const sameInode = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);

/** 原子落锁：先写满临时文件再 link(2) 绑定，避免空锁窗口；不支持硬链时回退 wx 打开。 */
async function createLockAtomically(lockPath, payloadText, {
  fsImpl = fs,
  platform = process.platform,
  sleepImpl = sleep,
  mono = () => performance.now(),
  deadline = Infinity,
} = {}) {
  const isWindows = platform === 'win32';
  const tmpPath = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsImpl.writeFile(tmpPath, payloadText, { mode: 0o600, flag: 'wx' });
    const tmpStat = await fsImpl.lstat(tmpPath);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsImpl.link(tmpPath, lockPath);
        return tmpStat;
      } catch (err) {
        if (err?.code === 'EEXIST') return null;
        if (['EXDEV', 'ENOTSUP', 'ENOSYS'].includes(err?.code)) break;
        const winTransient = isWindows && WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code);
        if (!winTransient) {
          if (err?.code === 'EPERM') break;
          throw err;
        }
        const probe = await lstatOrState(lockPath, fsImpl);
        if (probe.kind === 'stat' && probe.stat.isDirectory()) throw err;
        if (attempt >= WIN_LOCK_RETRY_DELAYS_MS.length || mono() >= deadline) {
          if (err?.code === 'EPERM') break;
          throw err;
        }
        await waitLockRetry(Math.min(WIN_LOCK_RETRY_DELAYS_MS[attempt], Math.max(0, deadline - mono())), sleepImpl);
      }
    }
  } finally { await fsImpl.unlink(tmpPath).catch(gone); }
  let handle;
  for (let attempt = 0; ; attempt += 1) {
    try {
      handle = await fsImpl.open(lockPath, 'wx', 0o600);
      break;
    } catch (err) {
      if (err?.code === 'EEXIST') return null;
      if (!isWindows || !WINDOWS_TRANSIENT_LOCK_CODES.has(err?.code)) throw err;
      const probe = await lstatOrState(lockPath, fsImpl);
      if (probe.kind === 'stat' && probe.stat.isDirectory()) throw err;
      if (attempt >= WIN_LOCK_RETRY_DELAYS_MS.length || mono() >= deadline) throw err;
      await waitLockRetry(Math.min(WIN_LOCK_RETRY_DELAYS_MS[attempt], Math.max(0, deadline - mono())), sleepImpl);
    }
  }
  try { await handle.writeFile(payloadText, 'utf8'); return await handle.stat(); } finally { await handle.close(); }
}

/** 在次级回收锁内按 inode 二次校验后摘除陈旧锁，防止并发竞争误删活锁与活 .reclaim。 */
async function reclaimStaleLock(lockPath, expectedStat, emptyGraceMs, now = Date.now, opts = {}) {
  const { fsImpl = fs, platform = process.platform, sleepImpl = sleep, mono = () => performance.now(), deadline = Infinity } = opts;
  const lockOpts = { fsImpl, platform, sleepImpl, mono, deadline };
  const inspectOpts = { platform, sleepImpl, mono, deadline };
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimPayload = JSON.stringify({ pid: process.pid, at: now(), nonce: randomBytes(8).toString('hex') });
  const myReclaimStat = await createLockAtomically(reclaimPath, reclaimPayload, lockOpts);
  if (!myReclaimStat) {
    const rHeld = await inspectLock(reclaimPath, fsImpl, inspectOpts);
    const reclaimStale = rHeld.kind === 'foreign'
      || (rHeld.kind === 'file' && Number.isSafeInteger(rHeld.owner) && !isPidAlive(rHeld.owner))
      || (rHeld.kind === 'file' && rHeld.owner === null && now() - rHeld.stat.mtimeMs >= emptyGraceMs);
    if (reclaimStale) {
      const curReclaim = await fsImpl.lstat(reclaimPath).catch(missing);
      if (sameInode(curReclaim, rHeld.stat)) await fsImpl.unlink(reclaimPath).catch(gone);
    }
    return false;
  }
  try {
    const fresh = await inspectLock(lockPath, fsImpl, inspectOpts);
    if (fresh.kind === 'missing') return true;
    if (!sameInode(fresh.stat, expectedStat)) return false;
    const canDrop = fresh.kind === 'foreign'
      || (Number.isSafeInteger(fresh.owner) && !isPidAlive(fresh.owner))
      || (fresh.owner === null && now() - fresh.stat.mtimeMs >= emptyGraceMs);
    if (canDrop) {
      const curReclaim = await fsImpl.lstat(reclaimPath).catch(missing);
      const curLock = await fsImpl.lstat(lockPath).catch(missing);
      if (sameInode(curReclaim, myReclaimStat) && sameInode(curLock, expectedStat)) {
        await fsImpl.unlink(lockPath).catch(gone);
        return true;
      }
    }
    return false;
  } finally {
    const curReclaim = await fsImpl.lstat(reclaimPath).catch(missing);
    if (sameInode(curReclaim, myReclaimStat)) await fsImpl.unlink(reclaimPath).catch(gone);
  }
}

export async function acquireFileLock(lockPath, {
  timeoutMs = 5000,
  emptyGraceMs = EMPTY_LOCK_GRACE_MS,
  now = Date.now,
  monotonicNow = null,
  sleepImpl = sleep,
  fsImpl = fs,
  platform = process.platform,
} = {}) {
  const mono = monotonicNow ?? (now === Date.now ? () => performance.now() : now);
  const deadline = mono() + timeoutMs;
  const nonce = randomBytes(8).toString('hex');
  const lockOpts = { fsImpl, platform, sleepImpl, mono, deadline };
  const inspectOpts = { platform, sleepImpl, mono, deadline };
  const leaseTimeoutError = () => attachEnvelope(new CoreError({
    code: 'TIMEOUT_LEASE_EXPIRED',
    path: '/mcp/connect/lock',
    expected: '单例守护进程锁在超时前释放',
    received: lockPath,
  }));
  for (;;) {
    const payload = JSON.stringify({ pid: process.pid, at: now(), nonce });
    const ownedStat = await createLockAtomically(lockPath, payload, lockOpts);
    if (ownedStat) {
      return async () => {
        const cur = await fsImpl.lstat(lockPath).catch(missing);
        if (cur && sameInode(cur, ownedStat)) await fsImpl.unlink(lockPath).catch(gone);
      };
    }
    const held = await inspectLock(lockPath, fsImpl, inspectOpts);
    if (held.kind === 'missing') {
      if (mono() < deadline) continue;
    } else {
      const staleEmpty = held.kind === 'file' && held.owner === null && now() - held.stat.mtimeMs >= emptyGraceMs;
      const deadOwner = held.kind === 'file' && Number.isSafeInteger(held.owner) && !isPidAlive(held.owner);
      if (held.kind === 'foreign' || deadOwner || staleEmpty) {
        const reclaimed = await reclaimStaleLock(lockPath, held.stat, emptyGraceMs, now, lockOpts);
        if (reclaimed && mono() < deadline) continue;
      }
    }
    if (mono() >= deadline) throw leaseTimeoutError();
    await sleepImpl(Math.min(20, Math.max(0, deadline - mono())));
    if (mono() >= deadline) throw leaseTimeoutError();
  }
}

export async function ensureSecureHome(homeDir) {
  // 目录已存在时只认真实目录：符号链接（mkdir recursive 会顺着落到别处，chmod 改到链接目标）与普通文件一律拒绝。
  const before = await fs.lstat(homeDir).catch(missing);
  if (before && !before.isDirectory()) throw permissionDenied(REAL_PATH_EXPECTED, '/mcp/connect/home', path.basename(homeDir));
  await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  if (POSIX) await fs.chmod(homeDir, 0o700);
  return { homeDir };
}

/** 令牌读取/首次生成/0o600 原子落盘：必须在 acquireFileLock 临界区内调用，否则并发冷启会各生成一份令牌。 */
export async function readOrCreateToken(homeDir) {
  const tokenPath = path.join(homeDir, 'token');
  let token = (await lstatRealFile(tokenPath, '/mcp/connect/token')) ? (await fs.readFile(tokenPath, 'utf8')).trim() : '';
  if (!token) {
    token = `bm_${randomBytes(24).toString('hex')}`;
    // 以 0o600 直接落临时文件再换名：令牌不存在「已换名但仍是 umask 默认权限」的可读窗口。
    await atomicWriteFile(tokenPath, `${token}\n`, { mkdir: true, mode: 0o600 });
  }
  if (POSIX) await fs.chmod(tokenPath, 0o600);
  return { tokenPath, token };
}

async function probeDaemonHealth(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    timer.unref?.();
    try {
      const res = await fetch(`${url}/v1/health`, { signal: controller.signal });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

// 守护进程只监听 127.0.0.1：状态文件里的 url 不是回环 http 地址就当失效，令牌绝不会被发往别处。
function isLoopbackDaemonUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.username === '' && parsed.password === '';
  } catch {
    return false;
  }
}

async function readDaemonState(statePath) {
  // 非普通文件（符号链接 / 目录）一律视为状态损坏，绝不顺着链接读入被调包的 url。
  if (!(await lstatRealFile(statePath, '/mcp/connect/state'))) return null;
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8'));
    return plainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function listenLoopback(server) {
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  // 监听建立后仍常驻 error 监听：运行期 socket 错误不得变成无人监听的 'error' 事件击穿进程。
  server.on('error', () => {});
}

async function closeServer(server) {
  if (!server?.listening) return false;
  // closeAllConnections：SSE 长连接与 keep-alive 空闲连接一并收掉，stdio EOF 后进程绝不因残留句柄挂起。
  await new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  return true;
}

// 回环 HTTP 服务器包装层：在 v4 handler 之前拦截 Bearer 令牌校验的内部停机端点，
// 最后一位非所有者客户端在锁内把 refCount 减到 0 时经此路径关闭所有者监听，跨进程同样生效。
function createLoopbackDaemonServer(opts = {}) {
  const controlPlane = opts.controlPlane ?? createV4ControlPlane(opts);
  const handler = createV4HttpHandler({ ...opts, controlPlane });
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/__beiming_internal/shutdown') {
      const auth = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
      if (!auth || !tokenMatches(auth[1], opts.authToken)) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{"ok":false}');
        return;
      }
      for await (const _chunk of req) { /* 排空请求体，避免残留 body 污染连接 */ }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end('{"ok":true}');
      await closeServer(server);
      return;
    }
    await handler(req, res);
  });
  server.controlPlane = controlPlane;
  return server;
}

function summarizeDaemonCapabilities(serverOpts = {}) {
  const probe = typeof serverOpts?.probeRenderer === 'function';
  const run = typeof serverOpts?.runHandler === 'function';
  const runActions = run
    ? (Array.isArray(serverOpts?.runActions) ? [...new Set(serverOpts.runActions.map(String))].sort() : [...RUN_ACTIONS].sort())
    : [];
  const backends = typeof serverOpts?.backends?.list === 'function'
    ? [...new Set(serverOpts.backends.list().map((b) => String(b.id)))].sort()
    : [];
  return { probe, run, runActions, backends };
}

function missingDaemonCapabilities(existingCaps, requiredCaps) {
  const have = plainRecord(existingCaps) ? existingCaps : {};
  const missingCaps = [];
  if (requiredCaps.probe && have.probe !== true) missingCaps.push('probe');
  if (requiredCaps.run && have.run !== true) missingCaps.push('run');
  const haveActions = Array.isArray(have.runActions) ? have.runActions : [];
  for (const action of requiredCaps.runActions) {
    if (!haveActions.includes(action)) missingCaps.push(`run:${action}`);
  }
  const haveBackends = Array.isArray(have.backends) ? have.backends : [];
  for (const backend of requiredCaps.backends) {
    if (!haveBackends.includes(backend)) missingCaps.push(`backend:${backend}`);
  }
  return missingCaps;
}

export async function connectSingletonDaemon(opts = {}) {
  const homeDir = resolveBeimingHome(opts);
  await ensureSecureHome(homeDir);
  const lockPath = path.join(homeDir, 'daemon.lock');
  const statePath = path.join(homeDir, 'daemon.json');
  const requiredCaps = summarizeDaemonCapabilities(opts.serverOpts);

  let server = null;
  let state;
  let startedBySelf = false;
  let token;
  let tokenPath;
  const release = await acquireFileLock(lockPath);
  try {
    // 令牌读取/生成在锁临界区内：并发冷启只会有一个进程生成令牌并落盘，其余进程读到同一份。
    ({ token, tokenPath } = await readOrCreateToken(homeDir));
    const existing = await readDaemonState(statePath);
    const existingAlive = isLoopbackDaemonUrl(existing?.url) && existing?.pid && isPidAlive(existing.pid) && await probeDaemonHealth(existing.url);
    if (existingAlive) {
      const missingCaps = missingDaemonCapabilities(existing?.capabilities, requiredCaps);
      if (missingCaps.length > 0) {
        // 严禁对同一 homeDir 启动第二个独立控制面（否则双实例内存版本各自演进会静默互相覆盖磁盘），直接 Fail-Closed。
        throw attachEnvelope(new CoreError({
          code: 'CAPABILITY_UNSUPPORTED',
          path: '/daemon/capabilities',
          received: plainRecord(existing?.capabilities) ? existing.capabilities : {},
          expected: requiredCaps,
          message: `数据目录（${homeDir}）已有运行中的守护进程（pid=${existing.pid}，${existing.url}），但缺少所需渲染能力 [${missingCaps.join(', ')}]；为避免双控制面并发改写同一目录数据，已拒绝启动第二个实例。请先停止旧守护进程（关闭连接它的客户端或结束 pid ${existing.pid}），或改用独立 --data-dir 后重试`,
        }));
      }
      state = { ...existing, refCount: Math.max(1, Number(existing.refCount) || 0) + 1 };
      await atomicWriteJson(statePath, state, { mkdir: true, mode: 0o600 });
    } else {
      server = createLoopbackDaemonServer({ dataDir: homeDir, authToken: token, ...(opts.serverOpts ?? {}) });
      await listenLoopback(server);
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}`;
      state = { pid: process.pid, host: '127.0.0.1', port, url, refCount: 1, capabilities: requiredCaps, startedAt: new Date().toISOString() };
      startedBySelf = true;
      await atomicWriteJson(statePath, state, { mkdir: true, mode: 0o600 });
    }
    if (POSIX) await fs.chmod(statePath, 0o600);
  } catch (error) {
    // 启动途中失败（如状态写盘被拒）：先收掉本进程刚拉起的监听，再把错误原样抛出，不留孤儿句柄。
    await closeServer(server);
    throw error;
  } finally {
    await release();
  }

  let disconnected = false;
  // 所有者：直接关本进程监听；非所有者：经带令牌的内部停机端点关掉所有者监听，0 句柄泄漏。
  async function stopOwnerDaemon() {
    if (server?.listening) return closeServer(server);
    if (state && isLoopbackDaemonUrl(state.url)) {
      try {
        await fetch(`${state.url}/__beiming_internal/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500) });
      } catch { /* 所有者可能已退出，静默继续清理 */ }
      const deadline = performance.now() + 1000;
      while (performance.now() < deadline && await probeDaemonHealth(state.url)) await sleep(20);
    }
    return true;
  }

  // 锁内状态缺失、损坏或已指向另一 pid/url 时，仅收掉本进程监听，绝不误删/误减外部守护进程状态。
  function supersededBy(current) {
    return !plainRecord(current) || !(current.pid === state.pid && current.url === state.url);
  }

  async function disconnect() {
    if (disconnected) return { refCount: 0, closed: false };
    disconnected = true;
    let nextRef;
    let closed = false;
    try {
      const rel = await acquireFileLock(lockPath);
      try {
        const current = await readDaemonState(statePath);
        if (supersededBy(current)) {
          closed = server?.listening ? await closeServer(server) : false;
          return { refCount: Number(current?.refCount) || 0, closed };
        }
        nextRef = Math.max(0, (Number(current?.refCount) || 1) - 1);
        if (nextRef <= 0) {
          closed = await stopOwnerDaemon();
          await fs.unlink(statePath).catch(gone);
        } else {
          await atomicWriteJson(statePath, { ...current, refCount: nextRef }, { mkdir: true, mode: 0o600 });
        }
      } finally {
        await rel();
      }
    } catch (error) {
      // 引用计数没能落盘（如锁超时）也必须收掉本进程拉起的守护进程，再原样抛出。
      await closeServer(server);
      throw error;
    }
    return { refCount: nextRef, closed };
  }

  return Object.freeze({
    homeDir,
    tokenPath,
    token,
    url: state.url,
    port: state.port,
    refCount: state.refCount,
    startedBySelf,
    capabilities: state.capabilities,
    server,
    disconnect,
  });
}

export async function runMcpConnect(opts = {}) {
  const conn = await connectSingletonDaemon(opts);
  try {
    // apiUrl / apiToken 恒取自本连接：mcpOpts 不得把令牌改发到别处。
    // 离线工具（edits / preview）的沙箱根：显式 opts.offlineRoot 优先（beiming 入口传 BEIMING_CWD），其次 mcpOpts.sandboxRoot，再不然本进程工作目录。
    const sandboxRoot = opts.offlineRoot ?? opts.mcpOpts?.sandboxRoot ?? process.cwd();
    const mcpServer = createV4McpServer({ ...(opts.mcpOpts ?? {}), sandboxRoot, apiUrl: conn.url, apiToken: conn.token });
    await runStdioMcp({ input: opts.input ?? process.stdin, output: opts.output ?? process.stdout, server: mcpServer });
  } catch (error) {
    await conn.disconnect().catch(() => {});
    throw error;
  }
  await conn.disconnect();
  return conn;
}
