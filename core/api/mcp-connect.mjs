// 北冥引擎 · 零配置 MCP 连接器（beiming mcp connect）：
// 文件锁单例守护进程（127.0.0.1 随机空闲端口）、$BEIMING_HOME 0o700 目录与 0o600 令牌、stdio EOF 引用计数回收。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/cli/src/mcp-connector.ts
// 做法参考 pascalorg/editor@470a4857:packages/cli/src/mcp-service.ts
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile, atomicWriteJson } from '../foundation/index.mjs';
import { CoreError, plainRecord } from '../kernel/errors.mjs';
import { attachEnvelope } from './errors-helper.mjs';
import { createV4McpServer, runStdioMcp } from './mcp.mjs';
import { createV4HttpServer } from './server.mjs';

export function resolveBeimingHome(opts = {}) {
  if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) return path.resolve(opts.dataDir);
  if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) return path.resolve(opts.homeDir);
  if (typeof opts.env?.BEIMING_HOME === 'string' && opts.env.BEIMING_HOME.trim()) return path.resolve(opts.env.BEIMING_HOME);
  return path.join(os.homedir(), '.beiming');
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function acquireFileLock(lockPath, { timeoutMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      await handle.close();
      return async () => {
        try { await fs.unlink(lockPath); } catch { /* 锁已释放 */ }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const meta = JSON.parse(await fs.readFile(lockPath, 'utf8'));
        if (meta?.pid && !isPidAlive(meta.pid)) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // 锁文件正在初始化，稍后重试
      }
      if (Date.now() >= deadline) {
        throw attachEnvelope(new CoreError({
          code: 'TIMEOUT_LEASE_EXPIRED',
          path: '/mcp/connect/lock',
          expected: '单例守护进程锁在超时前释放',
          received: lockPath,
        }));
      }
      await sleep(20);
    }
  }
}

export async function ensureSecureHome(homeDir) {
  await fs.mkdir(homeDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(homeDir, 0o700);
  const tokenPath = path.join(homeDir, 'token');
  let token = '';
  try {
    token = (await fs.readFile(tokenPath, 'utf8')).trim();
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!token) {
    token = `bm_${randomBytes(24).toString('hex')}`;
    await atomicWriteFile(tokenPath, `${token}\n`, { mkdir: true });
  }
  if (process.platform !== 'win32') await fs.chmod(tokenPath, 0o600);
  return { homeDir, tokenPath, token };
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

async function readDaemonState(statePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath, 'utf8'));
    return plainRecord(parsed) ? parsed : null;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    return null;
  }
}

export async function connectSingletonDaemon(opts = {}) {
  const homeDir = resolveBeimingHome(opts);
  const { token, tokenPath } = await ensureSecureHome(homeDir);
  const lockPath = path.join(homeDir, 'daemon.lock');
  const statePath = path.join(homeDir, 'daemon.json');

  let server = null;
  let state;
  let startedBySelf = false;
  const release = await acquireFileLock(lockPath);
  try {
    const existing = await readDaemonState(statePath);
    if (existing?.url && existing?.pid && isPidAlive(existing.pid) && await probeDaemonHealth(existing.url)) {
      state = { ...existing, refCount: Math.max(1, Number(existing.refCount) || 0) + 1 };
      await atomicWriteJson(statePath, state, { mkdir: true });
      if (process.platform !== 'win32') await fs.chmod(statePath, 0o600);
    } else {
      server = createV4HttpServer({ dataDir: homeDir, authToken: token, ...(opts.serverOpts ?? {}) });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const url = `http://127.0.0.1:${port}`;
      state = { pid: process.pid, host: '127.0.0.1', port, url, refCount: 1, startedAt: new Date().toISOString() };
      startedBySelf = true;
      await atomicWriteJson(statePath, state, { mkdir: true });
      if (process.platform !== 'win32') await fs.chmod(statePath, 0o600);
    }
  } finally {
    await release();
  }

  let disconnected = false;
  async function disconnect() {
    if (disconnected) return { refCount: 0, closed: false };
    disconnected = true;
    const rel = await acquireFileLock(lockPath);
    let nextRef;
    let closed = false;
    try {
      const current = await readDaemonState(statePath);
      nextRef = Math.max(0, (Number(current?.refCount) || 1) - 1);
      if (nextRef <= 0) {
        await fs.unlink(statePath).catch(() => {});
        if (server) {
          await new Promise((resolve) => server.close(() => resolve()));
          closed = true;
        }
      } else if (current) {
        await atomicWriteJson(statePath, { ...current, refCount: nextRef }, { mkdir: true });
        if (process.platform !== 'win32') await fs.chmod(statePath, 0o600);
      }
    } finally {
      await rel();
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
    server,
    disconnect,
  });
}

export async function runMcpConnect(opts = {}) {
  const conn = await connectSingletonDaemon(opts);
  const mcpServer = createV4McpServer({
    apiUrl: conn.url,
    apiToken: conn.token,
    ...(opts.mcpOpts ?? {}),
  });
  try {
    await runStdioMcp({
      input: opts.input ?? process.stdin,
      output: opts.output ?? process.stdout,
      server: mcpServer,
    });
  } finally {
    await conn.disconnect();
  }
  return conn;
}
