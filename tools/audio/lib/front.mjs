// 北冥仓库 · 声音命令的 Node 入口（npm run audio:* 都经这里）：参数按命令约定库 core/foundation/cli.mjs 严格解析，--help 不起 Python、
// 不读任何文件；真正的活交给 Python（engine/audio 的模块或 audio/ 下的脚本），解释器由 tools/env/py.mjs 选（三个平台同一个）。
//
//   pythonCommand({ name, summary, usage, description, examples, exitCodes, positionals, options, module | script, cwd, stdin })
//     → defineCommand 的声明。run 时把解析好的参数还原成 Python 的命令行（位置参数在前，选项按声明顺序），
//       普通模式下子进程的 stdout / stderr 直接接到终端；--json 时收下子进程 stdout 里的那一个信封，转成本命令的信封
//       （stdout 仍然只有一个 JSON 对象）。Ctrl+C / SIGTERM 时先结束子进程再退出（130 / 143）：POSIX 上给 Python 发 SIGTERM，
//       由它结束自己起的进程（engine/audio/_env.py 的 run）；Windows 没有可捕获的 SIGTERM，用 taskkill /T 连子进程一起结束。
//   toPythonArgv(decl, opts, args) → 字符串数组（导出给测试：Node 声明与 Python 的 argparse 要一一对应）
//
// 选项名两边一样（kebab-case）。list 类型按 split 拼回一个值（Python 一侧收逗号分隔的字符串）。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, defineCommand } from '../../../core/foundation/cli.mjs';
import { pythonEnv, resolvePython } from '../../env/py.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GLOBAL = new Set(['json', 'quiet', 'help', 'version']);
// core/foundation/cli.mjs 给每个 onCleanup 的总上限是 5000ms：
// 整个清理共享单一截止时间（4800ms），先留 3200ms 给子进程优雅收尾，超时后校验进程身份再先杀子孙、仍不退再 SIGKILL 全树并等待退出。
const CLEANUP_BUDGET_MS = 4800;
const CLEANUP_TERM_GRACE_MS = 3200;
const CLEANUP_DESC_GRACE_MS = 600;
const CLEANUP_KILL_WAIT_MS = 700;

function readLinuxStat(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = st.slice(st.lastIndexOf(')') + 2).split(' ');
    const state = fields[0] || '';
    const ppid = Number(fields[1]);
    const start = fields[19] || '';
    if (!Number.isSafeInteger(ppid) || !start) return null;
    return { state, ppid, mark: `linux:${start}` };
  } catch {
    return null;
  }
}

function readProcessMark(pid, timeoutMs) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux' && fs.existsSync('/proc/self/task')) {
    const info = readLinuxStat(pid);
    return info && info.state !== 'Z' && info.state !== 'X' ? info.mark : null;
  }
  const budget = Math.min(500, Math.max(50, timeoutMs));
  const r = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: budget });
  if (r.error || r.status !== 0) return null;
  const line = (r.stdout || '').trim();
  if (!line) return null;
  const match = /^(\S+)\s+(.+)$/.exec(line);
  if (!match || match[1][0] === 'Z' || match[1][0] === 'X') return null;
  return `posix:${match[2].trim()}`;
}

function descendantsOf(rootPid, timeoutMs) {
  const found = new Map();
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1 || timeoutMs <= 0) return found;
  const rows = [];
  if (process.platform === 'linux' && fs.existsSync('/proc/self/task')) {
    try {
      for (const name of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        const info = readLinuxStat(pid);
        if (info && info.state !== 'Z' && info.state !== 'X') rows.push([pid, info.ppid, info.mark]);
      }
    } catch { /* 退回空列表 */ }
  } else {
    const budget = Math.min(1000, Math.max(50, timeoutMs));
    const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: budget });
    if (!r.error && r.status === 0) {
      for (const line of (r.stdout || '').split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
        if (match) rows.push([Number(match[1]), Number(match[2]), `posix:${match[3].trim()}`]);
      }
    }
  }
  const kids = new Map();
  for (const [pid, ppid, mark] of rows) {
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push([pid, mark]);
  }
  const seen = new Set([process.pid, rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    for (const [c, mark] of kids.get(queue.shift()) ?? []) {
      if (!seen.has(c)) { seen.add(c); found.set(c, mark); queue.push(c); }
    }
  }
  return found;
}

function killVerified(pid, expectedMark, sig, timeoutMs) {
  const cur = readProcessMark(pid, timeoutMs);
  if (!cur || (expectedMark && cur !== expectedMark)) return false;
  try { process.kill(pid, sig); return true; } catch { return false; }
}

function waitWithin(promise, ms) {
  if (ms <= 0) return Promise.resolve(false);
  let timer;
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

async function stopChildTree(child, closed) {
  const deadline = Date.now() + CLEANUP_BUDGET_MS;
  const left = () => Math.max(0, deadline - Date.now());
  if (child.exitCode !== null || child.signalCode !== null) {
    await waitWithin(closed, Math.min(500, left()));
    return;
  }
  if (process.platform === 'win32') {
    if (child.pid && left() > 0) {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true, timeout: Math.min(3000, left()) });
    }
    if (left() > 0) await waitWithin(closed, left());
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* 已经退出 */ }
  if (await waitWithin(closed, Math.min(CLEANUP_TERM_GRACE_MS, left()))) return;
  const desc = left() > 100 ? descendantsOf(child.pid, Math.min(800, left())) : new Map();
  let exited = false;
  if (desc.size > 0 && left() > 0) {
    for (const [pid, mark] of desc) {
      if (left() <= 0) break;
      if (!killVerified(pid, mark, 'SIGKILL', left())) desc.delete(pid);
    }
    exited = await waitWithin(closed, Math.min(CLEANUP_DESC_GRACE_MS, left()));
  }
  if (!exited) {
    if (left() > 150) {
      for (const [pid, mark] of descendantsOf(child.pid, Math.min(400, left()))) {
        if (!desc.has(pid)) desc.set(pid, mark);
      }
    }
    for (const [pid, mark] of desc) {
      if (left() <= 0) break;
      if (!killVerified(pid, mark, 'SIGKILL', left())) desc.delete(pid);
    }
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    if (left() > 0) await waitWithin(closed, Math.min(CLEANUP_KILL_WAIT_MS, left()));
  }
  while (desc.size > 0 && left() > 25) {
    for (const [pid, mark] of [...desc]) {
      if (left() <= 25) break;
      if (!killVerified(pid, mark, 'SIGKILL', left())) desc.delete(pid);
    }
    if (desc.size === 0 || left() <= 25) break;
    await new Promise(r => setTimeout(r, Math.min(25, left())));
  }
}

export const PY_EXIT_CODES = Object.freeze({
  0: '通过', 1: '运行失败', 2: '用法错误', 3: '环境或依赖缺失（Python 包、ffmpeg、输入文件）', 4: '验收不通过（硬项不达标）',
  130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理',
});

export function toPythonArgv(decl, opts, args) {
  const out = [];
  for (const p of decl.positionals) {
    const v = args[p.name];
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) out.push(...v.map(String)); else out.push(String(v));
  }
  for (const o of Object.values(decl.options)) {
    if (GLOBAL.has(o.name)) continue;
    const v = opts[o.name];
    if (o.type === 'boolean') { if (v) out.push(`--${o.name}`); continue; }
    if (o.type === 'list') { if (v?.length) out.push(`--${o.name}`, v.join(o.split ?? ',')); continue; }
    if (v === null || v === undefined) continue;
    out.push(`--${o.name}`, String(v));
  }
  return out;
}

function parseEnvelope(text) {
  const s = (text || '').trim();
  if (!s) return null;
  try {
    const e = JSON.parse(s);
    return e && typeof e === 'object' && !Array.isArray(e) && Number.isInteger(e.exitCode) ? e : null;
  } catch { return null; }
}

export function pythonCommand({ module, script, cwd = ROOT, stdin = 'ignore', ...spec }) {
  if (!module === !script) throw new Error('pythonCommand 要且只要 module 或 script 之一');
  let decl = null;
  decl = defineCommand({
    exitCodes: PY_EXIT_CODES,
    ...spec,
    async run(ctx) {
      const py = await resolvePython({ env: ctx.env });
      if (!py.ok) throw new CliError('env.python', py.error, { hint: py.hint });
      const target = module ? ['-m', module] : [path.join(ROOT, ...script.split('/'))];
      const argv = [...py.args, ...target, ...toPythonArgv(decl, ctx.opts, ctx.args)];
      if (ctx.json) argv.push('--json');
      if (ctx.quiet) argv.push('--quiet');
      const child = spawn(py.cmd, argv, { cwd, env: pythonEnv(ctx.env), stdio: [stdin, ctx.json ? 'pipe' : 'inherit', 'inherit'], windowsHide: true });
      const closed = new Promise((resolve, reject) => {
        child.on('error', e => reject(new CliError('env.python', `起不来 Python（${py.cmd}）：${e.message}`, { hint: 'node tools/env/py.mjs --which 看选中的解释器' })));
        child.on('close', (c, sig) => resolve(c ?? (sig === 'SIGINT' ? EXIT.SIGINT : sig === 'SIGTERM' ? EXIT.SIGTERM : EXIT.FAILURE)));
      });
      const undo = ctx.onCleanup(() => stopChildTree(child, closed));
      let stdout = '';
      if (ctx.json) { child.stdout.setEncoding('utf8'); child.stdout.on('data', d => { stdout += d; }); }
      let code;
      try { code = await closed; } finally { undo(); }
      if (!ctx.json) return { exitCode: code };
      const env = parseEnvelope(stdout);
      if (!env) {
        return { exitCode: code || EXIT.FAILURE, error: { code: 'failure.python-output', message: `Python 一侧没有输出可解析的 --json 信封（退出码 ${code}）`, hint: '去掉 --json 重跑，看原始输出' } };
      }
      return { exitCode: env.exitCode, error: env.error, data: env.data ?? null, outputs: env.outputs ?? [], warnings: env.warnings ?? [], runJson: env.runJson ?? null };
    },
  });
  return decl;
}
