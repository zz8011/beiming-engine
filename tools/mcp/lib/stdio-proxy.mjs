// 北冥仓库 · 通用行分隔 JSON-RPC 2.0 stdio MCP 子进程代理。
// 负责懒启动、单调自增请求 id 并发复用（兼容上游乱序回包）、超时控制、异常退出清理与进程树关闭。
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { killTree } from '../../film/lib/proc.mjs';

const STDERR_CAP = 4096;

function tailAppend(prev, chunk) {
  const next = prev + chunk;
  return next.length > STDERR_CAP ? next.slice(-STDERR_CAP) : next;
}

/**
 * 创建一个复用型 stdio MCP 子进程代理。
 * - 不直接读写 FORMA_MCP_LOG 等外部私有变量；子进程按调用方传入的 env 原样继承环境。
 * - 所有在途请求按单调递增整数 id 跟踪，支持上游并发与乱序响应。
 * - 异常退出或主动 close() 时拒绝未决请求并清理进程树；单个调用超时仅拒绝该请求。
 */
export function createStdioMcpProxy({
  name,
  command = process.execPath,
  args = [],
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = 120000,
  protocolVersion = '2024-11-05',
  clientInfo = { name: 'beiming-mcp-hub', version: '1.0.0' },
} = {}) {
  if (!name || typeof name !== 'string') throw new TypeError('createStdioMcpProxy 需要非空 name');

  let child = null;
  let rl = null;
  let startPromise = null;
  let closePromise = null;
  let closed = false;
  let nextId = 1;
  let stderrTail = '';
  const pending = new Map();
  const cleanups = new Set();

  function reap(proc) {
    const task = killTree(proc.pid, { graceMs: 500, forceWaitMs: 1000 });
    cleanups.add(task);
    task.then(() => cleanups.delete(task), () => cleanups.delete(task));
    return task;
  }

  function rejectAll(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function cleanupStreams(proc) {
    if (!proc) return;
    try { proc.stdin?.destroy(); } catch { /* 关闭流时忽略重复销毁 */ }
    try { proc.stdout?.destroy(); } catch { /* 关闭流时忽略重复销毁 */ }
    try { proc.stderr?.destroy(); } catch { /* 关闭流时忽略重复销毁 */ }
    proc.unref?.();
  }

  function resetState(reason, { destroyProc = null } = {}) {
    const activeRl = rl;
    rl = null;
    child = null;
    startPromise = null;
    try { activeRl?.close(); } catch { /* 关闭 readline 时忽略重复关闭 */ }
    if (destroyProc) cleanupStreams(destroyProc);
    if (reason) rejectAll(reason);
  }

  function sendRaw(method, params, reqTimeoutMs = timeoutMs) {
    if (!child || child.exitCode !== null || child.signalCode !== null || !child.stdin?.writable) {
      return Promise.reject(new Error(`MCP 子进程 ${name} 未运行或标准输入已关闭`));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 子进程 ${name} 调用 ${method} 超时（${reqTimeoutMs} ms）`));
      }, reqTimeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (!msg || typeof msg !== 'object' || !Object.hasOwn(msg, 'id')) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const err = new Error(msg.error.message || `MCP 子进程 ${name} 返回错误`);
      err.rpcCode = typeof msg.error.code === 'number' ? msg.error.code : -32603;
      err.rpcData = msg.error.data;
      entry.reject(err);
      return;
    }
    entry.resolve(msg.result);
  }

  async function ensureStarted() {
    if (closed) throw new Error(`MCP 代理 ${name} 已关闭`);
    if (startPromise) return startPromise;

    startPromise = (async () => {
      stderrTail = '';
      const proc = spawn(command, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child = proc;

      // 防止子进程管道提前关闭或 taskkill 强杀时 stdio 异步发出未捕获的 EPIPE/ECONNRESET；退出清理由 exit 接管。
      proc.stdin?.on('error', () => {});
      proc.stdout?.on('error', () => {});
      proc.stderr?.on('error', () => {});
      proc.stderr?.setEncoding('utf8');
      proc.stderr?.on('data', chunk => { stderrTail = tailAppend(stderrTail, chunk); });

      const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl = reader;
      reader.on('line', handleLine);

      proc.once('error', err => {
        if (child !== proc) return;
        resetState(new Error(`MCP 子进程 ${name} 启动失败：${err.message}`), { destroyProc: proc });
      });

      proc.once('exit', (code, signal) => {
        if (child !== proc) return;
        reap(proc);
        const tail = stderrTail.trim();
        const suffix = tail ? `（stderr：${tail.slice(-300)}）` : '';
        resetState(new Error(`MCP 子进程 ${name} 意外退出（code=${code}, signal=${signal}）${suffix}`), { destroyProc: proc });
      });

      try {
        await sendRaw('initialize', { protocolVersion, capabilities: {}, clientInfo }, Math.min(timeoutMs, 30000));
        if (closed || child !== proc) {
          throw new Error(`MCP 代理 ${name} 已关闭`);
        }
        if (proc.stdin?.writable) {
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        }
      } catch (err) {
        if (child === proc) {
          resetState(err, { destroyProc: proc });
          await reap(proc);
        }
        throw err;
      }
    })();

    return startPromise;
  }

  async function request(method, params = {}, opts = {}) {
    await ensureStarted();
    return sendRaw(method, params, opts.timeoutMs ?? timeoutMs);
  }

  async function listTools(opts = {}) {
    const res = await request('tools/list', {}, opts);
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async function callTool(toolName, toolArgs = {}, opts = {}) {
    return request('tools/call', { name: toolName, arguments: toolArgs }, opts);
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    const proc = child;
    resetState(new Error(`MCP 代理 ${name} 已关闭`));
    closePromise = (async () => {
      if (!proc) { await Promise.all(cleanups); return; }
      // rl.close() 会暂停 stdout；先恢复排空再关 stdin，避免 Windows 子进程写缓冲或管道阻塞退出。
      try { proc.stdout?.resume(); } catch { /* 清理阶段忽略已关闭流 */ }
      try { proc.stdin?.end(); } catch { /* 清理阶段忽略已关闭流 */ }
      if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
        await new Promise(resolve => {
          let timer;
          const done = () => { clearTimeout(timer); resolve(true); };
          proc.once('exit', done);
          timer = setTimeout(() => { proc.off('exit', done); resolve(false); }, 500);
        });
      }
      // 即使主进程已正常退出，POSIX 组内仍可能有继承管道的后代。
      reap(proc);
      cleanupStreams(proc);
      await Promise.all(cleanups);
    })();
    return closePromise;
  }

  return {
    name,
    isRunning: () => Boolean(child && child.exitCode === null && child.signalCode === null),
    pid: () => child?.pid ?? null,
    request,
    listTools,
    callTool,
    close,
  };
}
