#!/usr/bin/env node
// 北冥仓库 · 测试总入口（npm test）：发现并运行仓库自己的测试，汇总成一份结果。只读源码，不改仓库里的任何文件。
//   node tools/run-tests.mjs                       跑全部（按需运行的域除外：eval 评测要写明 --only eval）
//   node tools/run-tests.mjs --only ci,production  只跑这几个域        --skip render   不跑某个域
//   node tools/run-tests.mjs --list                只列出会跑什么，不执行
//   node tools/run-tests.mjs --skip-grep <名字片段>  不跑名字含这段文字的测试（CI 用来隔离已登记的已知问题）
//   node tools/run-tests.mjs --parallel            Python 组与 Node 组两条流水线同时跑（各自仍按域顺序；CI 用它压墙钟时间）
//   node tools/run-tests.mjs --json                stdout 只输出一个 JSON 对象（附录 C2 信封 + summary、suites）
//   node tools/run-tests.mjs --help                完整参数
//
// 发现规则（显式枚举，不用 node --test 的默认匹配：默认匹配会跑进 cases/ 下历史作品自带的 test.js）：
//   文件：*.test.{mjs,js,cjs} 是 Node 测试，test_*.py 是 Python unittest。
//   范围：git 跟踪的文件加上未跟踪、未被忽略的文件（不是 git 检出时遍历目录）。
//   不发现：cases/、films/、packages/for3d/、packages/r3d/ 目录（packages/for3d 与 packages/r3d 是独立包，测试用包自己的命令跑；packages/audio 归 packages 域）；任何一级名为 fixtures、__fixtures__、node_modules、out、__pycache__ 或以点开头的目录。
//   域：tests/<域>/… → <域>；engine/audio/… → audio（与 audio/、tests/audio/ 同属声音链路）；beiming/bench/… → beiming-bench；其余按第一级目录
//       （engine、lab、audio、tools…），根目录下的文件 → root。同名的 tests/<域>/ 与同名目录里的测试合成一个域。
// 每个域的 Node 测试由一个 `node --test` 进程运行，Python 测试默认由一个解释器进程运行（加 `--parallel` 或 `--py-workers <n>` 时，
// 多文件 Python 域按文件分片并发执行，受 `suite.json` 的 `concurrency` 约束）；域之间顺序执行。
// 串行名单（对墙钟耗时做上界断言的文件，见 isSerialTest）不进以上任何并发：所有域的并发部分结束之后，按域依次单独跑，结果计入所在的域。
// 与旧的 npm 脚本对应：test:routes → --only ci,production,tools；test:engine → --only engine,lab；test:audio → --only audio；
//   test:cases → --only tools。旧 `npm test` 里的 routes:check、cases:check 是检查不是测试，在 tools/check-all.mjs 里。
//
// 域的运行要求（可选文件 tests/<域>/suite.json）：
//   { "requires": ["browser", "ffmpeg", "python", "python:numpy", "sh", "gpu", "network"],
//     "timeoutSec": 600, "testTimeoutSec": 120, "concurrency": 1, "description": "这一域测什么" }
//   缺少某项能力时整域跳过并写明原因；--require <能力,…> 把能力变成前置条件（缺了 exit 3），CI 的渲染 job 用它。
//   gpu、network 不自动探测：设 BEIMING_TEST_GPU=1、BEIMING_TEST_NETWORK=1 才算具备。
//
// Python 解释器：--python 优先，其余复用 core/foundation/python.mjs 的查找顺序（BEIMING_PYTHON → BEIMING_PY → PYTHON →
//   仓库 .venv → python3 → python → py -3.12 → py -3）；显式指定或 .venv 不可用时直接报错，不静默回退。
//   子进程统一设 PYTHONUTF8=1、PYTHONIOENCODING=utf-8、PYTHONPATH 前置仓库根。
//
// 退出码（附录 C1）：0 全部通过（跳过不算失败）；1 有测试失败；2 用法错误；3 环境缺失（Node < 22、要跑 Python 却找不到解释器、
//   --require 的能力缺失、测试因缺第三方依赖而导入失败——npm 包没装或 Python 解释器缺 requirements 里的模块）；
//   4 一个测试也没发现；124 某一域超时（发信号之前先打印这一组还活着的进程，再结束整棵进程树）；130 / 143 收到 SIGINT / SIGTERM（已清理）。
//   同时有几类问题时取最重的：3 > 124 > 1（与 tools/check-all.mjs 一致：环境不全时其余结果不可信）。
// 在 GitHub Actions 里（GITHUB_ACTIONS=true）另写失败注解和 $GITHUB_STEP_SUMMARY 汇总表。
//
// 本文件同时导出一组命令约定的小工具（参数解析、退出码、--json 信封、带超时与进程树清理的子进程），供 tools/check-all.mjs
// 与 tests/ci/ 下的脚本复用。P02 的 core/foundation/cli.mjs 合入后，这些工具改为从那里导入，行为保持附录 C1/C2 不变。
import { CliError as BaseCliError, EXIT as BASE_EXIT, commandEnvelope, isMain, scanArgv } from '../core/foundation/cli.mjs';

export { isMain };
import { candidates as envPythonCandidates, pythonEnv as envPythonEnv } from '../core/foundation/python.mjs';
import { headlessShell } from './env/lib/browser.mjs';
import { ffmpegBins, parseVersion as parseFfmpegVersion } from './env/lib/ffmpeg.mjs';
import { which as envWhich } from './env/lib/proc.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ───────────────────────── 命令约定（附录 C1 / C2） ─────────────────────────

const { FAILURE, ENVIRONMENT, ...COMMON_EXIT } = BASE_EXIT;
export const EXIT = Object.freeze({ ...COMMON_EXIT, FAIL: FAILURE, ENV: ENVIRONMENT });

export class CliError extends BaseCliError {
  constructor(exitCode, code, message, hint = '') {
    super(code, message, { exitCode, hint });
    this.name = 'Error';
  }
}

// 严格解析参数。spec = { 名字: { type: 'bool' | 'string' | 'list' | 'multi' | 'int', short?: 'h' } }；
// list 可重复、可逗号分隔；multi 可重复、不按逗号拆（值本身可能带逗号，例如测试名）。
// 未知参数、缺值、类型不对一律抛 CliError(2)。positional 为允许的位置参数个数上限（默认 0）。
// 用法错误的码与 core/foundation/cli.mjs 同名（docs/CLI.md 第 4 节）：usage.unknown-option（「不认识的选项 --xxx」）、
// usage.missing-value、usage.bad-value、usage.extra-argument；各命令自己的用法错误用 usageError(message, hint, code)。
export function parseArgs(argv, spec, { positional = 0 } = {}) {
  const out = { _: [] };
  for (const [k, s] of Object.entries(spec)) out[k] = s.type === 'list' || s.type === 'multi' ? [] : s.type === 'bool' ? false : null;
  const shorts = Object.fromEntries(Object.entries(spec).filter(([, s]) => s.short).map(([k, s]) => [s.short, k]));
  out._ = scanArgv(argv, {
    isOption: arg => arg.startsWith('--') || /^-[a-zA-Z]$/.test(arg),
    apply({ arg, flag, inline, value }) {
      const name = flag.startsWith('--') ? flag.slice(2) : shorts[flag[1]];
      const s = spec[name];
      if (!name && !flag.startsWith('--')) throw usageError(`不认识的选项 ${arg}`, '加 --help 查看用法', 'usage.unknown-option');
      if (!s) throw usageError(`不认识的选项 --${name}`, '加 --help 查看用法', 'usage.unknown-option');
      if (s.type === 'bool') {
        if (inline !== undefined) throw usageError(`--${name} 是开关，不带值`, `直接写 --${name}`);
        out[name] = true;
        return;
      }
      const raw = value(() => usageError(`--${name} 后面要跟一个值`, '加 --help 查看用法', 'usage.missing-value'));
      if (s.type === 'int') {
        if (!/^\d+$/.test(raw) || +raw <= 0) throw usageError(`--${name} 要写正整数，现在是「${raw}」`);
        out[name] = +raw;
      } else if (s.type === 'list') {
        const items = raw.split(',').map(x => x.trim()).filter(Boolean);
        if (!items.length) throw usageError(`--${name} 的值不能为空`);
        out[name].push(...items);
      } else if (s.type === 'multi') {
        if (!raw.trim()) throw usageError(`--${name} 的值不能为空`);
        out[name].push(raw);
      } else out[name] = raw;
    },
  });
  if (out._.length > positional) throw usageError(`多余的参数：${out._.slice(positional).join(' ')}`, '加 --help 查看用法', 'usage.extra-argument');
  return out;
}
export const usageError = (message, hint = '加 --help 查看用法', code = 'usage.bad-value') => new CliError(EXIT.USAGE, code, message, hint);

// 附录 C2 信封：{schemaVersion, ok, exitCode, command, error, outputs, runJson, warnings} + 各命令自己的字段（放在后面）
export function envelope({ exitCode, command, error = null, outputs = [], runJson = null, warnings = [], ...extra }) {
  return commandEnvelope({
    exitCode, command,
    error: error ? { code: error.code || 'ERROR', message: error.message, hint: error.hint || '' } : null,
    outputs, runJson, warnings, ...extra,
  });
}

// 写 --report 文件（目录不存在就建）；失败只告警，不改变退出码
export function writeReport(file, obj) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(path.resolve(file), JSON.stringify(obj, null, 2) + '\n');
  } catch (e) { process.stderr.write(`[提示] 写报告 ${file} 失败：${e.message}\n`); }
}

// 终端显示宽度（中日韩全角字符按 2 格），用于对齐汇总表
export function dw(s) {
  let n = 0;
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    n += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff)
      || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) ? 2 : 1;
  }
  return n;
}
export const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - dw(s)));
export const fmtSec = ms => `${(ms / 1000).toFixed(1)}s`;
export const escapeRegExp = t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ───────────────────────── GitHub Actions 注解与汇总 ─────────────────────────

export const inActions = () => process.env.GITHUB_ACTIONS === 'true';
// --json 契约：stdout 只能有 finish() 写出的那一个 JSON 信封。注解改走 stderr——GitHub Actions 同样识别 stderr 里的 ::error::，
// 所以注解与步骤汇总一个都不少，但 tools/nightly/rebuild.mjs 之类按 JSON.parse(stdout) 取结果的调用方不会再被注解文本打断。
let jsonStdoutOnly = false;
export function setJsonStdoutOnly(on) { jsonStdoutOnly = on === true; }
const escData = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = s => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
export function annotate(level, message, { title, file, line, col } = {}) {
  if (!inActions()) return;
  const props = [file && `file=${escProp(file)}`, line && `line=${line}`, col && `col=${col}`, title && `title=${escProp(title)}`].filter(Boolean).join(',');
  (jsonStdoutOnly ? process.stderr : process.stdout).write(`::${level}${props ? ' ' + props : ''}::${escData(message)}\n`);
}
export function stepSummary(markdown) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (!inActions() || !f) return;
  try { fs.appendFileSync(f, markdown.endsWith('\n') ? markdown : markdown + '\n'); } catch { /* 汇总写不进去不影响结果 */ }
}
export const mdCell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

// ───────────────────────── 子进程：超时、进程树清理、信号 ─────────────────────────

const live = new Set();
const realSetTimeout = globalThis.setTimeout;
let exitCleanupRegistered = false;
const isZombieOrDead = state => typeof state === 'string' && /^[ZXx]/.test(state);
function groupAlive(pid, kill = (p, s) => process.kill(p, s)) {
  if (!pid) return false;
  try { kill(-pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}
function inspectGroup(pgid, { platform = process.platform, procRoot = '/proc', exec = spawnSync } = {}) {
  if (platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return [];
  if (platform === 'linux') {
    const proc = procGroup(pgid, procRoot);
    if (proc !== null) return proc;
  }
  return psGroupRaw(pgid, exec);
}
// 确定性清零独立进程组：显式区分真实存活（非 Z/X 僵尸）组员、未回收僵尸与不可枚举成员；
// 只要仍有真实存活或不可枚举成员，持续对 -pgid 与各存活 PID 发 SIGKILL；仅剩 Z/X 僵尸时在有界窗口内等待内核/subreaper 回收至 groupAlive=false；
// 超时仍存未退出或未回收进程时绝不静默宣称零残留，返回 { drained: false, hadLive, zombieOnly, remaining } 供调用方显式区分告警与判失败。
export async function drainGroup(pid, opts = {}) {
  const {
    maxMs = 2000,
    intervalMs = 20,
    platform = process.platform,
    procRoot = '/proc',
    exec = spawnSync,
    kill = (p, s) => process.kill(p, s),
  } = typeof opts === 'number' ? { maxMs: opts } : opts;
  if (platform === 'win32' || !Number.isInteger(pid) || pid <= 0) return { drained: true, hadLive: false, zombieOnly: false, remaining: [] };
  const probe = () => {
    if (!groupAlive(pid, kill)) return { alive: false, live: [], zombies: [], unknown: false };
    const members = inspectGroup(pid, { platform, procRoot, exec });
    if (members === null) return { alive: true, live: [], zombies: [], unknown: true };
    if (!members.length) {
      // 二次复核 groupAlive：hidepid / /proc 不可读 / 超限 / ps 空输出时严禁 fail-open 当成已排空
      return groupAlive(pid, kill)
        ? { alive: true, live: [], zombies: [], unknown: true }
        : { alive: false, live: [], zombies: [], unknown: false };
    }
    const liveMembers = members.filter(p => !isZombieOrDead(p.state));
    const zombies = members.filter(p => isZombieOrDead(p.state));
    return { alive: true, live: liveMembers, zombies, unknown: false };
  };
  let state = probe();
  if (!state.alive) return { drained: true, hadLive: false, zombieOnly: false, remaining: [] };
  let hadLive = state.live.length > 0 || state.unknown;
  const deadline = Date.now() + maxMs;
  while (state.alive) {
    if (state.live.length > 0 || state.unknown) {
      hadLive = true;
      try { kill(-pid, 'SIGKILL'); } catch { /* 组已空 */ }
      for (const p of state.live) {
        try { kill(p.pid, 'SIGKILL'); } catch { /* 进程已退出 */ }
      }
    }
    if (Date.now() >= deadline) {
      state = probe();
      break;
    }
    await new Promise(resolve => realSetTimeout(resolve, intervalMs));
    state = probe();
  }
  const zombieOnly = Boolean(state.alive && !state.live.length && !state.unknown && state.zombies.length);
  const remaining = !state.alive
    ? []
    : state.live.length
      ? state.live
      : zombieOnly
        ? state.zombies
        : [{ pid, ppid: 0, state: '?', cmd: '(进程组仍存活且成员不可枚举)' }];
  return { drained: !state.alive, hadLive, zombieOnly, remaining };
}
function ensureExitCleanup() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.on('exit', () => { for (const c of live) killTree(c, 'SIGKILL'); });
}
// 结束整棵进程树：POSIX 下子进程是进程组长（detached），向整组发信号（即使首领已退出也清理残余组员）；Windows 用 taskkill /T
export function killTree(child, signal = 'SIGTERM') {
  if (!child) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const res = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    if (res.error || (res.status !== 0 && child.exitCode === null && child.signalCode === null)) {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    return;
  }
  if (child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* 组已空或非独立进程组 */ }
  }
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal); } catch { /* 已退出 */ }
  }
}

// 超时强杀前的进程树快照（#863）：node --test 的并发阶段挂住时，日志里只看得到「若干文件没出结果」，分不清卡在哪个测试文件、
// 哪个外部命令上。run() 在发第一个信号之前调用它，把这一组里还活着的进程列一遍（进程号、父进程号、状态、命令行）。
//   Linux 直接读 /proc（不依赖 ps，精简镜像里也读得到）；别的 POSIX 用 ps 列全表再按进程组号筛；Windows 没有进程组，交回空串。
//   同步采集但严格有界：每个进程只读 /proc/<pid>/stat 与 cmdline 两个小文件，ps 带 2 秒硬超时，条数与输出行数、字符数都有上限；
//   读不到、读失败一律交回空串，不影响超时结算，不留句柄。进程组号无效或组里已经没有进程时也交回空串
export const SNAPSHOT_MAX_LINES = 40;
const SNAPSHOT_MAX_CHARS = 8 * 1024, SNAPSHOT_MAX_PROCS = 20000, SNAPSHOT_CMD_WIDTH = 160;
const oneLine = (s, width) => String(s).replace(/\s+/g, ' ').trim().slice(0, width);
const SECRET_KIND = '(?:token|key|password|passwd|secret|bearer)';
const SECRET_NAME = `(?:[\\w-]+[-_])?${SECRET_KIND}`;
const SECRET_OPTION = `--?${SECRET_NAME}`;
const SECRET_ARG = `(?:--?)?${SECRET_NAME}=`;
// ps 抹掉了 argv 边界，遇到敏感开关或赋值后，余下整行都可能属于密值。
const SECRET_OPTION_NAME = new RegExp(`^${SECRET_OPTION}$`, 'i');
const PS_SECRET = `(?<![\\w-])(?:${SECRET_ARG}|${SECRET_OPTION}\\s+)`;
const AUTH_SCHEME = '\\b(?:Authorization:\\s*(?:Basic|Bearer)|Basic|Bearer)\\s+';
// 认证值可带前导短横线；双横线长选项与已知单横线选项保留给敏感开关处理。
const AUTH_SWITCH = new RegExp(`^(?:--${SECRET_NAME}|-(?:(?:api|oauth2)[-_])?${SECRET_KIND})(?==|$)`, 'i');
function redactAuth(text) {
  const fields = new RegExp(`(${PS_SECRET})|${AUTH_SCHEME}`, 'gi');
  const credential = /\S+/y;
  let out = '', from = 0, field;
  while ((field = fields.exec(text))) {
    if (field[1]) return out + text.slice(from, fields.lastIndex) + '[REDACTED]';
    const scheme = field[0].trimEnd();
    if (scheme.toLowerCase() === 'basic' && scheme !== 'Basic') continue;
    credential.lastIndex = fields.lastIndex;
    const value = credential.exec(text)?.[0];
    if (!value || AUTH_SWITCH.test(value)) continue;
    out += text.slice(from, fields.lastIndex) + '[REDACTED]';
    fields.lastIndex = from = credential.lastIndex;
  }
  return out + text.slice(from);
}
// /proc 的 NUL 边界保留后续 argv；敏感开关与认证前缀可跨元素，元素内的复合文本与 ps 共用脱敏规则。
function redactArgv(raw) {
  const args = raw.split('\0').filter(Boolean);
  const out = [];
  let secretNext = false, authNext = false, afterAuthorization = false;
  for (const arg of args) {
    const flag = SECRET_OPTION_NAME.test(arg);
    const header = afterAuthorization ? 'Authorization: ' : '';
    const field = header + arg;
    const consumed = (secretNext && !flag) || (authNext && !AUTH_SWITCH.test(arg));
    if (consumed) out.push('[REDACTED]');
    else out.push(redactAuth(field).slice(header.length));
    secretNext = !consumed && flag;
    authNext = !flag && (/\bBearer$/i.test(field.trim()) || /^Authorization:\s*Basic$/i.test(field.trim()) || arg.trim() === 'Basic');
    afterAuthorization = /^Authorization:$/i.test(arg.trim());
  }
  return out.join(' ');
}
function snapshotCommand(raw) {
  const command = raw.replace(/(?<![a-z\d+.-])([a-z][a-z\d+.-]*:\/\/)[^\s/?#\0]+@/gi, '$1<redacted>@');
  if (command.includes('\0')) return oneLine(redactArgv(command), SNAPSHOT_CMD_WIDTH);
  return oneLine(redactAuth(command), SNAPSHOT_CMD_WIDTH);
}

// Linux：/proc 里属于进程组 pgid 的进程。/proc 读不到（没挂载）交回 null，让调用方改走 ps
function procGroup(pgid, procRoot) {
  let dir;
  try { dir = fs.opendirSync(procRoot); } catch { return null; }
  const out = [];
  const buffer = Buffer.alloc(4096);
  try {
    let scanned = 0, entry;
    while (scanned < SNAPSHOT_MAX_PROCS && (entry = dir.readSync())) {
      const { name } = entry;
      if (name === '.' || name === '..') continue;
      scanned++;
      if (!/^\d+$/.test(name)) continue;
      let stat;
      try { stat = fs.readFileSync(`${procRoot}/${name}/stat`, 'utf8'); } catch { continue; }   // 已退出或无权读
      // comm 包在一对括号里，里面可以有空白和括号：从最后一个右括号之后按空白切，依次是 state、ppid、pgrp …
      const open = stat.indexOf('('), close = stat.lastIndexOf(')');
      const [state, ppid, pgrp] = close < 0 ? [] : stat.slice(close + 2).split(' ');
      if (Number(pgrp) !== pgid) continue;
      let cmd = '', fd;
      try {
        fd = fs.openSync(`${procRoot}/${name}/cmdline`, 'r');
        const size = fs.readSync(fd, buffer, 0, buffer.length, null);
        cmd = snapshotCommand(buffer.toString('utf8', 0, size));
      } catch { /* 没有命令行可读 */ } finally { if (fd !== undefined) fs.closeSync(fd); }
      out.push({ pid: Number(name), ppid: Number(ppid), state, cmd: cmd || `[${oneLine(stat.slice(open + 1, close), SNAPSHOT_CMD_WIDTH - 2)}]` });
    }
  } finally { dir.closeSync(); }
  return out;
}

// macOS 等没有 /proc 的 POSIX：ps 列全表（进程号、父进程号、进程组号、状态、命令行），按进程组号筛。ps 不在、超时或读不出交回 null
function psGroupRaw(pgid, exec) {
  const r = exec('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,args='], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null;
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m && Number(m[3]) === pgid) out.push({ pid: Number(m[1]), ppid: Number(m[2]), state: m[4], cmd: snapshotCommand(m[5]) });
  }
  return out;
}
function psGroup(pgid, exec) { return psGroupRaw(pgid, exec) ?? []; }

// → 一段以换行结尾、行数与字符数有上限的文本；没有可报的（Windows、进程组号无效、组已空、读不到）交回空串。
// 测试可以注入 platform、procRoot（假的 /proc 目录）与 exec（ps 的替身）
export function processGroupSnapshot(pgid, { platform = process.platform, procRoot = '/proc', exec = spawnSync } = {}) {
  if (platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0) return '';
  try {
    const list = (platform === 'linux' ? procGroup(pgid, procRoot) : null) ?? psGroup(pgid, exec);
    if (!list.length) return '';
    list.sort((a, b) => a.pid - b.pid);
    const lines = list.slice(0, SNAPSHOT_MAX_LINES).map(p => `  ${String(p.pid).padStart(7)} ${String(p.ppid).padStart(7)} ${String(p.state).padEnd(5)}${p.pid === pgid ? ' 首领' : '     '} ${p.cmd}`);
    while (lines.length > 1 && lines.join('\n').length > SNAPSHOT_MAX_CHARS) lines.pop();
    const rest = list.length - lines.length;
    return `\n⚠ 超时：发信号之前进程组 ${pgid} 里还活着 ${list.length} 个进程（进程号 父进程号 状态 命令；首领的子进程对应各个测试文件，再往外是它们启动的外部命令）\n${lines.join('\n')}\n${rest > 0 ? `  ……另有 ${rest} 个没列出\n` : ''}`;
  } catch { return ''; }
}

// 启动子进程并等它结束。opts：cwd、env、timeoutMs、stdout / stderr（'pipe' 捕获并转发到本进程 stderr，'capture' 只捕获，
// 'inherit' 直通，'ignore'）、input。返回 { code, signal, timedOut, stdout, stderr, durationMs, error }
export function run(cmd, args, opts = {}) {
  const { cwd = ROOT, env = process.env, timeoutMs = 0, stdout = 'capture', stderr = 'pipe', input = null } = opts;
  const t0 = Date.now();
  return new Promise(resolve => {
    let child;
    const mode = m => (m === 'inherit' ? 'inherit' : m === 'ignore' ? 'ignore' : 'pipe');
    try {
      child = spawn(cmd, args, {
        cwd, env, windowsHide: true, detached: process.platform !== 'win32',
        stdio: [input == null ? 'ignore' : 'pipe', mode(stdout), mode(stderr)],
      });
    } catch (error) { resolve({ code: null, signal: null, timedOut: false, leaked: false, drainFailed: false, remainingPids: [], stdout: '', stderr: '', durationMs: 0, error }); return; }
    live.add(child);
    ensureExitCleanup();
    const out = [], err = [];
    if (child.stdout) child.stdout.on('data', d => { out.push(d); if (stdout === 'pipe') process.stderr.write(d); });
    if (child.stderr) child.stderr.on('data', d => { err.push(d); if (stderr === 'pipe') process.stderr.write(d); });
    if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    let timedOut = false, timer = null, hard = null;
    // 超时按进程组清：组号就是这里亲手起的子进程号（detached 时它是组长），首领先退出了也照样清组里剩下的（不按名字找）。
    // 不清的话，还握着输出管道的孙进程会让 'close' 一直等到它自己退出
    const killGroup = signal => {
      if (process.platform === 'win32') { killTree(child, signal); return; }
      try { process.kill(-child.pid, signal); } catch { /* 组已空 */ }
    };
    let settled = false, graceOver = false;
    const settle = async (code, signal, forced) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(hard); live.delete(child);
      // 进程组里还有真实存活的孙进程（例如测试启动后没关的浏览器、服务器）：记为残留、强杀整组并核验非僵尸存活成员归零；超时仍有存活进程时显式打印 PID 并标 drainFailed
      let leaked = forced, drainFailed = false, remainingPids = [];
      if (process.platform !== 'win32' && child.pid) {
        const drain = await drainGroup(child.pid);
        if (!timedOut && (drain.hadLive || !drain.drained)) leaked = true;
        if (!drain.drained) {
          leaked = true;
          drainFailed = true;
          remainingPids = drain.remaining.map(p => p.pid);
          const detail = drain.remaining.map(p => `${p.pid}(${p.state}${p.cmd ? ' ' + p.cmd : ''})`).join(', ');
          const kind = drain.zombieOnly ? '仍有未回收僵尸进程' : '仍有存活进程未退出';
          const note = `\n⚠ 进程组 ${child.pid} 清理未完成：${kind} [${detail}]\n`;
          if (stderr === 'capture' || stderr === 'pipe') err.push(Buffer.from(note));
          if (stderr === 'inherit' || stderr === 'pipe') process.stderr.write(note);
        }
      }
      resolve({
        code, signal, timedOut, leaked, drainFailed, remainingPids, error: spawnError, durationMs: Date.now() - t0,
        stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
      });
    };
    // 宽限结束且首领已退出，管道却还没关：握着管道的是组外的进程（另建了进程组），不按名字去找它，
    // 由总控关掉自己这一头的管道，按超时结算
    const forceClose = () => {
      if (settled || child.exitCode === null && child.signalCode === null) return;
      for (const s of [child.stdout, child.stderr]) if (s && !s.destroyed) s.destroy();
      settle(child.exitCode, child.signalCode, true);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        // 超时快照跟随这一组的 stderr 模式，在发信号之前采集。
        if (stderr !== 'ignore') {
          const snapshot = processGroupSnapshot(child.pid);
          if (snapshot) {
            if (stderr === 'capture' || stderr === 'pipe') err.push(Buffer.from(snapshot));
            if (stderr === 'inherit' || stderr === 'pipe') process.stderr.write(snapshot);
          }
        }
        killGroup('SIGTERM');
        hard = setTimeout(() => { graceOver = true; killGroup('SIGKILL'); forceClose(); }, 3000);
      }, timeoutMs);
    }
    let spawnError = null;
    child.on('error', e => { spawnError = e; });
    // 超时后首领已经退出：组里剩下的不再给宽限，直接强杀，管道随之关闭；宽限已过的直接结算
    child.on('exit', () => { if (timedOut) { killGroup('SIGKILL'); if (graceOver) forceClose(); } });
    child.on('close', (code, signal) => settle(code, signal, false));
  });
}

// 等 stdout 里已经写出的内容交给系统（管道在 macOS / Windows 上是异步写），再退出不会截断 JSON
export const flushStdout = () => new Promise(r => process.stdout.write('', () => r()));

// 收到 SIGINT / SIGTERM：先结束全部子进程树，再调用 onSignal(退出码) 让调用方输出结果后退出
export function onSignals(onSignal) {
  let fired = false;
  const handler = sig => {
    if (fired) return;
    fired = true;
    for (const c of live) killTree(c, 'SIGKILL');
    const code = sig === 'SIGINT' ? EXIT.SIGINT : EXIT.SIGTERM;
    Promise.resolve().then(() => onSignal(code, sig)).catch(() => {}).then(flushStdout).finally(() => process.exit(code));
  };
  process.on('SIGINT', handler); process.on('SIGTERM', handler);
}

// ───────────────────────── Python 解释器 ─────────────────────────

export const pythonEnv = (extra = {}, { root = ROOT } = {}) => ({
  ...envPythonEnv(process.env, { root }),
  PYTHONDONTWRITEBYTECODE: '1',
  ...extra,
});

// 返回 { cmd, pre: [...前置参数], label, version } 或 null；resolvePython.tried / lastError / lastHint 记录查找过程与失败原因。
// 复用 core/foundation/python.mjs 的候选与失败口径：
//   --python → BEIMING_PYTHON → BEIMING_PY → PYTHON → 仓库 .venv → python3 → python → Windows 上的 py -3.12、py -3。
// 显式指定（--python / 环境变量）或仓库 .venv 不可用时直接停止并报错，不静默回退到下一个候选。
export function resolvePython(root = ROOT, override = null, { env = process.env, platform = process.platform } = {}) {
  const probe = (cmd, pre) => {
    const resolved = (cmd.includes('/') || cmd.includes('\\')) ? cmd : envWhich(cmd, { env, platform });
    if (!resolved) return { ok: false, error: `PATH 里没有 ${cmd}` };
    if (!fs.existsSync(resolved)) return { ok: false, error: `文件不存在：${resolved}` };
    const r = spawnSync(resolved, [...pre, '-c', 'import sys; print(sys.version.split()[0])'], {
      encoding: 'utf8',
      env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      timeout: 20000,
      windowsHide: true,
    });
    if (r.error) return { ok: false, error: `无法启动 ${resolved}：${r.error.code || r.error.message}` };
    if (r.status !== 0) {
      const detail = (r.stderr || '').trim().split(/\r?\n/).pop();
      return { ok: false, error: `${resolved} 退出码 ${r.status}${detail ? `：${detail}` : ''}` };
    }
    const v = r.stdout.trim().split(/\r?\n/).pop();
    return v ? { ok: true, cmd: resolved, version: v } : { ok: false, error: `${resolved} 未输出版本号` };
  };
  const list = override
    ? [{ source: '--python', cmd: String(override).trim() || String(override), args: [], explicit: true }]
    : envPythonCandidates({ env, root, platform });
  resolvePython.tried = [];
  resolvePython.lastError = null;
  resolvePython.lastHint = null;
  for (const c of list) {
    resolvePython.tried.push(c.source);
    const p = probe(c.cmd, c.args);
    if (p.ok) return { cmd: p.cmd, pre: c.args, label: c.source, version: p.version };
    if (c.explicit) {
      resolvePython.lastError = `${c.source}=${c.cmd} 无法使用：${p.error}`;
      resolvePython.lastHint = c.source === '.venv'
        ? '仓库里的 .venv 坏了（常见原因：建它的 Python 被删或升级）。删掉 .venv 后重跑 beiming setup'
        : `${c.source} 指向的解释器不可用：改成能运行的 Python 3.12 的完整路径，或取消这个变量（让工具用 .venv）`;
      break;
    }
  }
  return null;
}

// ───────────────────────── 能力探测（suite.json 的 requires、--require） ─────────────────────────

export const CAPABILITIES = ['python', 'browser', 'ffmpeg', 'sh', 'gpu', 'network'];   // 另有 python:<模块>

function browserProbe(root, { env = process.env, platform = process.platform } = {}) {
  const chrome = (env.BEIMING_CHROME || '').trim();
  if (chrome) {
    let isFile = false;
    try { isFile = fs.statSync(chrome).isFile(); } catch { /* 不存在 */ }
    return isFile
      ? { ok: true, detail: `BEIMING_CHROME=${chrome}` }
      : { ok: false, detail: `BEIMING_CHROME=${chrome} 不可用（文件不存在）` };
  }
  let browser;
  try {
    const bj = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/playwright-core/browsers.json'), 'utf8'));
    browser = bj.browsers?.find(b => b.name === 'chromium-headless-shell');
  } catch {
    return { ok: false, detail: '没装 playwright-core（npm ci）' };
  }
  if (!browser?.revision) return { ok: false, detail: 'playwright-core/browsers.json 缺少 chromium-headless-shell 版本信息' };
  const hs = headlessShell({
    root,
    spec: { playwright: { revision: browser.revision, browserVersion: browser.browserVersion || null } },
    env,
    platform,
  });
  return hs.installed
    ? { ok: true, detail: `chromium-headless-shell r${hs.revision}` }
    : { ok: false, detail: `没装 playwright-core 的 chromium-headless-shell（${hs.reason}；运行 beiming setup 或 npx playwright-core install chromium-headless-shell）` };
}

function probeFfmpegBinSync(bin, { env = process.env, platform = process.platform } = {}) {
  const resolved = (bin.includes('/') || bin.includes('\\')) ? bin : envWhich(bin, { env, platform });
  if (!resolved) return { ok: false, error: `PATH 里没有 ${bin}` };
  const r = spawnSync(resolved, ['-hide_banner', '-version'], { encoding: 'utf8', env, timeout: 15000, windowsHide: true });
  if (r.error || r.status !== 0) {
    return { ok: false, path: resolved, error: r.error ? `无法启动（${r.error.code || r.error.message}）` : `-version 退出码 ${r.status}` };
  }
  return { ok: true, path: resolved, ...parseFfmpegVersion(r.stdout) };
}

function ffmpegProbe({ env = process.env, platform = process.platform } = {}) {
  const bins = ffmpegBins(env);
  const ff = probeFfmpegBinSync(bins.ffmpeg, { env, platform });
  if (!ff.ok) return { ok: false, detail: `${(env.FFMPEG || '').trim() ? `FFMPEG=${bins.ffmpeg}：` : ''}${ff.error}` };
  const fp = probeFfmpegBinSync(bins.ffprobe, { env, platform });
  if (!fp.ok) return { ok: false, detail: `${(env.FFPROBE || '').trim() ? `FFPROBE=${bins.ffprobe}：` : ''}${fp.error}` };
  return { ok: true, detail: ff.version ? `ffmpeg ${ff.version}、ffprobe 可用` : 'ffmpeg、ffprobe 可用' };
}

const cmdOk = (cmd, args, env = process.env) => spawnSync(cmd, args, { env, stdio: 'ignore', timeout: 15000, windowsHide: true }).status === 0;

// 探测一项能力 → { ok, detail }；未知名字 → { ok:false, unknown:true }
export function probeCapability(name, ctx) {
  const memo = ctx.memo || (ctx.memo = new Map());
  if (memo.has(name)) return memo.get(name);
  const env = ctx.env || process.env;
  const platform = ctx.platform || process.platform;
  let r;
  if (name === 'python') {
    const py = ctx.python();
    r = py ? { ok: true, detail: `${py.label}（Python ${py.version}）` }
      : { ok: false, detail: resolvePython.lastError || '找不到 Python 解释器' };
  } else if (name.startsWith('python:')) {
    const mods = name.slice(7).split('+').filter(Boolean);
    const py = ctx.python();
    if (!py || !mods.length) r = { ok: false, detail: py ? '没写模块名' : (resolvePython.lastError || '找不到 Python 解释器') };
    else {
      const p = spawnSync(py.cmd, [...py.pre, '-c', `import ${mods.join(', ')}`], { env: pythonEnv({}, { root: ctx.root || ROOT }), stdio: 'ignore', timeout: 60000, windowsHide: true });
      r = p.status === 0 ? { ok: true, detail: `可导入 ${mods.join('、')}` } : { ok: false, detail: `${py.label} 导入 ${mods.join('、')} 失败` };
    }
  } else if (name === 'browser') r = browserProbe(ctx.root, { env, platform });
  else if (name === 'ffmpeg') r = ffmpegProbe({ env, platform });
  else if (name === 'sh') r = cmdOk('sh', ['-c', 'exit 0'], env) ? { ok: true, detail: 'POSIX sh 可用' } : { ok: false, detail: '没有 POSIX sh（Windows 上不依赖 Git Bash 的检查会跳过）' };
  else if (name === 'gpu') r = env.BEIMING_TEST_GPU === '1' ? { ok: true, detail: 'BEIMING_TEST_GPU=1' } : { ok: false, detail: '需要 GPU 的测试默认不跑：在有独显的机器上设 BEIMING_TEST_GPU=1' };
  else if (name === 'network') r = env.BEIMING_TEST_NETWORK === '1' ? { ok: true, detail: 'BEIMING_TEST_NETWORK=1' } : { ok: false, detail: '需要外网的测试默认不跑：设 BEIMING_TEST_NETWORK=1' };
  else r = { ok: false, unknown: true, detail: `未知能力「${name}」（可用：${CAPABILITIES.join('、')}、python:<模块>）` };
  memo.set(name, r);
  return r;
}

// ───────────────────────── 发现 ─────────────────────────

const SKIP_DIRS = new Set(['fixtures', '__fixtures__', 'node_modules', 'out', '__pycache__']);
const SKIP_TOP = new Set(['cases', 'films']);   // 历史归档与第三方快照、用户作品：不是仓库自己的测试
const SKIP_PREFIXES = ['packages/for3d/', 'packages/r3d/']; // 并入的独立包（自带测试框架与跑法）：不归本测试器跑（packages/audio 归 packages 域）
const NODE_TEST = /\.test\.(mjs|js|cjs)$/, PY_TEST = /^test_.*\.py$/;
const isTestName = name => NODE_TEST.test(name) || PY_TEST.test(name);
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// 按需运行的域：默认不跑（评测不是仓库的默认测试），--only 点名才跑
export const OPT_IN_DOMAINS = new Set(['eval']);

// 相对路径（/ 分隔）是否在发现范围内
export function inScope(rel) {
  const parts = rel.split('/');
  if (SKIP_TOP.has(parts[0]) || SKIP_PREFIXES.some(p => rel.startsWith(p))) return false;
  return parts.slice(0, -1).every(p => !p.startsWith('.') && !SKIP_DIRS.has(p)) && isTestName(parts[parts.length - 1]);
}

// 测试文件 → 域名
export function domainOf(rel) {
  const parts = rel.split('/');
  if (parts.length === 1) return 'root';
  if (parts[0] === 'tests') return parts.length > 2 ? parts[1] : 'root';
  if (parts[0] === 'engine' && parts[1] === 'audio') return 'audio';
  if (parts[0] === 'beiming' && parts[1] === 'bench') return 'beiming-bench';
  return parts[0];
}

// 候选文件：git 跟踪的 + 未跟踪未忽略的（按 .gitignore）；不是 git 检出（或 git 不可用）时遍历目录
function candidates(root) {
  const g = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout: 60000 });
  if (g.status === 0 && !g.error) {
    // 已从工作区删掉但还在索引里的文件不算
    return [...new Set(g.stdout.split('\0').filter(Boolean))].filter(f => inScope(f) && fs.existsSync(path.join(root, ...f.split('/'))));
  }
  const out = [];
  const walk = rel => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => byName(a.name, b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name) || (!rel && SKIP_TOP.has(e.name)) || SKIP_PREFIXES.some(p => `${r}/`.startsWith(p))) continue;
        walk(r);
      } else if (e.isFile() && inScope(r)) out.push(r);
    }
  };
  walk('');
  return out;
}

// → [{ id, domain, kind: 'node'|'python', files: [相对路径], config, configError }]，按域名、类型排序
export function discover(root = ROOT) {
  const groups = new Map();
  for (const rel of candidates(root).sort(byName)) {
    const domain = domainOf(rel), kind = NODE_TEST.test(rel) ? 'node' : 'python';
    const id = `${domain}:${kind}`;
    if (!groups.has(id)) groups.set(id, { id, domain, kind, files: [] });
    groups.get(id).files.push(rel);
  }
  const testsDir = path.join(root, 'tests');
  const suites = [...groups.values()].sort((a, b) => (a.domain === b.domain ? byName(a.kind, b.kind) : byName(a.domain, b.domain)));
  for (const s of suites) {
    s.config = {}; s.configError = null;
    const cf = path.join(testsDir, s.domain, 'suite.json');
    if (fs.existsSync(cf)) {
      try {
        const c = JSON.parse(fs.readFileSync(cf, 'utf8'));
        if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('顶层必须是对象');
        if (c.requires !== undefined && !(Array.isArray(c.requires) && c.requires.every(x => typeof x === 'string'))) throw new Error('requires 必须是字符串数组');
        for (const k of ['timeoutSec', 'testTimeoutSec', 'concurrency']) if (c[k] !== undefined && !(Number.isInteger(c[k]) && c[k] > 0)) throw new Error(`${k} 必须是正整数`);
        s.config = c;
      } catch (e) { s.configError = `tests/${s.domain}/suite.json 不合法：${e.message}`; }
    }
  }
  return suites;
}

// ───────────────────────── 运行一组 ─────────────────────────

// 解析 node --test 的 TAP 输出：汇总计数 + 失败的测试（名字、位置、失败类型）
export function parseTap(text) {
  const counts = {};
  const failures = [];
  const lines = text.split(/\r?\n/);
  // 顶层的诊断注释（测试文件自己打到 stdout / stderr 的内容、导入阶段的报错）：node --test 把它们写成「# …」行，
  // 放在这个文件的结果之前。文件整个加载失败时 error 只有一句 'test failed'，真正的原因在这里
  let diag = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([\d.]+)$/.exec(lines[i]);
    if (m) { counts[m[1]] = +m[2]; continue; }
    if (/^# /.test(lines[i]) && !/^# Subtest: /.test(lines[i])) { diag.push(lines[i].slice(2)); continue; }
    const f = /^(\s*)not ok \d+ - (.*?)(\s+# (TODO|SKIP)\b.*)?$/.exec(lines[i]);
    if (/^(not )?ok \d+ /.test(lines[i]) && !f) diag = [];
    if (!f || f[4] === 'TODO') { if (f) diag = []; continue; }
    const ind = f[1];
    const info = { name: f[2], location: null, failureType: null, message: null };
    for (let j = i + 1; j < lines.length && lines[j] !== `${ind}  ...`; j++) {
      const l = lines[j].slice(ind.length);
      let k;
      if ((k = /^ {2}location: '(.*)'$/.exec(l))) info.location = k[1];
      else if ((k = /^ {2}failureType: '(.*)'$/.exec(l))) info.failureType = k[1];
      else if ((k = /^ {2}error: (.*)$/.exec(l))) {
        let msg = k[1];
        if (/^[|>]-?$/.test(msg)) msg = (lines[j + 1] || '').trim();
        info.message = msg.replace(/^'(.*)'$/, '$1');
      }
    }
    if (!ind && (!info.message || info.message === 'test failed') && diag.length) {
      const why = diag.find(d => /Cannot find (package|module) '|^\w*Error\b|^Error \[/.test(d.trim()));
      if (why) { info.message = why.trim(); info.diagnostic = diag.slice(-40).join('\n'); }
    }
    if (!ind) diag = [];
    if (info.failureType !== 'subtestsFailed') failures.push(info);
  }
  return { counts, failures };
}

// Python 侧的驱动：逐个加载测试文件，跑完在 stdout 写一行标记 + JSON。模块名的取法与仓库里各测试写明的用法一致：
//   所在目录是包（有 __init__.py）：按相对仓库根的点分名导入（engine/audio/test_audio.py → engine.audio.test_audio，
//     等同 `python -m unittest discover -s engine/audio -t .`，包内的绝对导入照常工作）；路径里有不能作模块名的目录时，
//     改为从第一个不是包的上级目录起算。
//   不是包：把文件所在目录放进 sys.path，用文件名导入（tools/test_casebook.py → test_casebook，等同 discover -s tools）。
//   重名（两个目录里都有 test_x.py）时第二个改用带路径哈希的名字按文件加载。
const PY_DRIVER = String.raw`
import hashlib, importlib, importlib.util, json, os, sys, traceback, unittest
files = json.loads(os.environ['BEIMING_TEST_FILES'])
root = os.path.abspath(os.environ['BEIMING_TEST_ROOT'])
grep = os.environ.get('BEIMING_TEST_GREP', '')
skips = json.loads(os.environ.get('BEIMING_TEST_SKIP') or '[]')
loader = unittest.TestLoader()
suite = unittest.TestSuite()
def wanted(t):
    i = t.id()
    return (not grep or grep in i) and not any(k in i for k in skips)
def prune(s):
    out = unittest.TestSuite()
    for t in s:
        if isinstance(t, unittest.TestSuite):
            sub = prune(t)
            if sub.countTestCases():
                out.addTest(sub)
        elif wanted(t):
            out.addTest(t)
    return out
broken = []
used = set()
if root not in sys.path and '' not in sys.path:
    sys.path.insert(0, root)
def missing_module(exc):
    while exc is not None:
        if isinstance(exc, ModuleNotFoundError) and exc.name:
            return exc.name
        exc = exc.__cause__ or exc.__context__
    return None
def module_name(f):
    d, stem = os.path.dirname(os.path.abspath(f)), os.path.splitext(os.path.basename(f))[0]
    if not os.path.isfile(os.path.join(d, '__init__.py')):
        return stem, d
    parts = os.path.relpath(os.path.abspath(f), root)[:-3].replace(os.sep, '/').split('/')
    if not parts[0].startswith('..') and all(p.isidentifier() for p in parts):
        return '.'.join(parts), root
    dotted = [stem]
    while os.path.isfile(os.path.join(d, '__init__.py')) and os.path.dirname(d) != d:
        dotted.insert(0, os.path.basename(d))
        d = os.path.dirname(d)
    return '.'.join(dotted), d
for f in files:
    name, base = module_name(f)
    if base not in sys.path and not (base == root and '' in sys.path):
        sys.path.insert(0, base)
    stem = name.rsplit('.', 1)[-1]
    try:
        if name in used or (name in sys.modules and '.' not in name):
            name = 'bmtest_' + hashlib.sha1(f.encode('utf-8')).hexdigest()[:10] + '_' + stem
            spec = importlib.util.spec_from_file_location(name, f)
            mod = importlib.util.module_from_spec(spec)
            sys.modules[name] = mod
            spec.loader.exec_module(mod)
        else:
            mod = importlib.import_module(name)
        used.add(name)
        suite.addTests(prune(loader.loadTestsFromModule(mod)) if (grep or skips) else loader.loadTestsFromModule(mod))
    except Exception as e:
        tb = traceback.format_exc()
        broken.append({'name': f, 'location': f, 'message': tb.strip().splitlines()[-1], 'missingModule': missing_module(e)})
        sys.stderr.write('无法加载 %s：\n%s\n' % (f, tb))
r = unittest.TextTestRunner(stream=sys.stderr, verbosity=2).run(suite)
def entry(pair):
    test, tb = pair
    lines = [x for x in tb.strip().splitlines() if x.strip()]
    last = lines[-1] if lines else ''
    miss = None
    if last.startswith('ModuleNotFoundError:') and "'" in last:
        miss = last.split("'")[1]
    return {'name': test.id(), 'location': None, 'message': last, 'missingModule': miss}
failed = [entry(p) for p in r.failures] + [entry(p) for p in r.errors] + \
    [{'name': t.id(), 'location': None, 'message': 'unexpected success', 'missingModule': None} for t in r.unexpectedSuccesses]
res = {'tests': r.testsRun, 'failed': len(failed), 'skipped': len(r.skipped), 'broken': len(broken),
       'failures': failed + broken}
sys.stdout.write('\n@@BEIMING-UNITTEST@@' + json.dumps(res, ensure_ascii=False) + '\n')
sys.stdout.flush()
ok = r.wasSuccessful() and not broken
sys.exit(0 if ok and r.testsRun else (5 if ok else 1))
`;

// --parallel 时各组的 stderr 先捕获，跑完一次性打出（带组名），免得两条流水线的输出交错；单线跑时 stderr 直通，行为不变
function flushBuffered(s, r, ctx) {
  if (ctx.stderrMode === 'capture' && r.stderr) process.stderr.write(`\n──── ${s.id} 的输出 ────\n${r.stderr}${r.stderr.endsWith('\n') ? '' : '\n'}`);
}

// 根治 Node.js v22/v24 进程退出期 V8 后台并发编译与主线程 DrainTasks/Shutdown 的 ABBA 死锁（nodejs/node#54918、#64274、#67596）：
// 同步高频计算单测（如 tests/native/intrinsic-pbr-toksvig.test.mjs）在全部用例通过后立刻退出，主线程进入
// NodePlatform::DrainTasks 等待后台平台线程完成，而后台 TurboFan/Sparkplug 编译线程在本地堆分配触发
// CollectionBarrier::AwaitCollectionBackground 时死等主线程 GC，导致子进程挂满 300s --test-timeout。
// 禁用后台并发编译让编译在主线程同步完成，从根源消除互锁；不放宽超时、不加 --test-force-exit、不掩盖句柄泄漏。
export const NODE_TEST_V8_FLAGS = Object.freeze(['--no-concurrent-recompilation', '--no-concurrent-sparkplug']);

async function runNodeSuite(s, ctx, { serial = false } = {}) {
  const c = s.config;
  const args = ['--test', ...NODE_TEST_V8_FLAGS, '--test-reporter=spec', '--test-reporter-destination=stderr', '--test-reporter=tap', '--test-reporter-destination=stdout'];
  // --grep / --skip-grep 是「名字含这段文字」，node 的参数是正则：转义后再传
  if (ctx.grep) args.push(`--test-name-pattern=${escapeRegExp(ctx.grep)}`);
  for (const k of ctx.skipGrep) args.push(`--test-skip-pattern=${escapeRegExp(k)}`);
  if (serial) args.push('--test-concurrency=1');   // 串行阶段：一个文件跑完再跑下一个
  else if (c.concurrency) args.push(`--test-concurrency=${c.concurrency}`);
  if (c.testTimeoutSec) args.push(`--test-timeout=${c.testTimeoutSec * 1000}`);
  args.push(...s.files.map(f => f.split('/').join(path.sep)));
  // 本入口自己也可能是在某个 node --test 里被调起的（tests/ci 就是）：去掉测试运行器给子进程设的 NODE_TEST_CONTEXT，
  // 否则这里的 node --test 会当自己是子进程，改用内部协议输出，TAP 解析不到任何结果
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = await run(process.execPath, args, { cwd: ctx.root, env, timeoutMs: ctx.timeoutMs(s), stdout: 'capture', stderr: ctx.stderrMode });
  flushBuffered(s, r, ctx);
  const { counts, failures } = parseTap(r.stdout);
  return {
    code: r.code, timedOut: r.timedOut, leaked: r.leaked, drainFailed: r.drainFailed, remainingPids: r.remainingPids, durationMs: r.durationMs, failures, spawnError: r.error,
    counts: { tests: counts.tests ?? 0, pass: counts.pass ?? 0, fail: (counts.fail ?? 0) + (counts.cancelled ?? 0), skipped: counts.skipped ?? 0, todo: counts.todo ?? 0 },
  };
}

const DEFAULT_MAX_PY_WORKERS = 4;
const BLAS_ENV_KEYS = ['OMP_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'NUMEXPR_NUM_THREADS'];

export function pyWorkersFor(s, { parallel = false, pyWorkers = null } = {}) {
  if (!s?.files || s.files.length <= 1) return 1;
  const cpus = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 2;
  const explicit = Number.isInteger(pyWorkers) && pyWorkers > 0 ? pyWorkers : null;
  let want = explicit != null ? explicit : parallel ? Math.max(1, Math.min(DEFAULT_MAX_PY_WORKERS, cpus)) : 1;
  if (Number.isInteger(s.config?.concurrency) && s.config.concurrency > 0) want = Math.min(want, s.config.concurrency);
  return Math.max(1, Math.min(s.files.length, want));
}

function shardedPyEnv(extra, root = ROOT) {
  const base = {};
  for (const k of BLAS_ENV_KEYS) {
    if (!process.env[k]) base[k] = '1';
  }
  return pythonEnv({ ...base, ...extra }, { root });
}

async function runPythonBatch(files, ctx, { timeoutMs, stderrMode, sharded, label }) {
  const py = ctx.python();
  const payload = {
    BEIMING_TEST_FILES: JSON.stringify(files.map(f => path.join(ctx.root, f))),
    BEIMING_TEST_ROOT: ctx.root,
    BEIMING_TEST_GREP: ctx.grep || '',
    BEIMING_TEST_SKIP: JSON.stringify(ctx.skipGrep),
  };
  const env = sharded ? shardedPyEnv(payload, ctx.root) : pythonEnv(payload, { root: ctx.root });
  const r = await run(py.cmd, [...py.pre, '-c', PY_DRIVER], { cwd: ctx.root, env, timeoutMs, stdout: 'capture', stderr: stderrMode });
  const MARK = '@@BEIMING-UNITTEST@@';
  const mark = r.stdout.lastIndexOf(MARK);
  let res = null;
  if (mark >= 0) { try { res = JSON.parse(r.stdout.slice(mark + MARK.length).split('\n')[0]); } catch { /* 输出被截断 */ } }
  const pre = mark >= 0 ? r.stdout.slice(0, mark) : r.stdout;
  const tests = res?.tests ?? 0, failed = res?.failed ?? 0, skipped = res?.skipped ?? 0, broken = res?.broken ?? 0;
  const failures = [...(res?.failures || [])];
  let failCount = failed + broken;
  const noTests = r.code === 5 && res !== null && tests === 0 && failCount === 0;
  let code = r.code;
  if (!r.timedOut && !r.error && !noTests && (res === null || (code !== 0 && failCount === 0))) {
    const target = files.length === 1 ? files[0] : label;
    const msg = r.signal
      ? `Python 测试进程被信号 ${r.signal} 终止`
      : res === null && code === 0
        ? 'Python 测试进程未输出测试结果即退出（退出码 0）'
        : `Python 测试进程异常退出（退出码 ${code}）`;
    failures.push({ name: target, location: files.length === 1 ? files[0] : null, message: msg, missingModule: null });
    failCount = Math.max(1, failCount);
    if (code === 0 || code === null) code = 1;
  }
  return {
    code, signal: r.signal, timedOut: r.timedOut, leaked: r.leaked, drainFailed: r.drainFailed, remainingPids: r.remainingPids, durationMs: r.durationMs,
    failures, spawnError: r.error, noTests, stderr: r.stderr, pre,
    counts: { tests, pass: Math.max(0, tests - failed - skipped), fail: failCount, skipped, todo: 0 },
  };
}

// 串行名单：对墙钟耗时做上界断言的测试文件带一个标记——Python 在模块顶层写一行 `BEIMING_TEST_SERIAL = '<原因>'`，
// Node 在文件顶层写一行 `export const BEIMING_TEST_SERIAL = '<原因>';`。这些文件不和别的测试同时跑：所有域的并发部分
// （Python 分片、Node 的 node --test 并发、--parallel 的两条流水线）全部结束之后，按域依次单独跑（Python 一个进程、
// Node 用 --test-concurrency=1），结果照常计入所在的域。
// 守卫：tests/ci/run-tests.test.mjs 的「串行名单守卫」用 unmarkedTimingTests() 查出有计时上界断言却没加标记的文件。
const SERIAL_MARK = { python: /^BEIMING_TEST_SERIAL\s*=/m, node: /^export const BEIMING_TEST_SERIAL\s*=/m };
export const isSerialPyTest = text => SERIAL_MARK.python.test(text);
export const isSerialNodeTest = text => SERIAL_MARK.node.test(text);
export const isSerialTest = (text, kind) => SERIAL_MARK[kind].test(text);

// 读时钟的调用；由它算出来的变量（含层层派生）也算计时量
const CLOCK_CALL = {
  python: /\btime\.(?:monotonic|perf_counter|time)(?:_ns)?\(\)|(?<![.\w])(?:monotonic|perf_counter)(?:_ns)?\(\)/,
  node: /\bDate\.now\(\)|\bperformance\.now\(\)|\bprocess\.hrtime\b|\bhrtime\.bigint\(\)/,
};

// 从 src[open]（左括号）取到配对的右括号之间的文本；跳过字符串字面量。配不上交回 null
function inParens(src, open) {
  let depth = 0, quote = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth === 0) return src.slice(open + 1, i);
  }
  return null;
}
// 按顶层（不在括号、字符串里）的分隔符切开；sep 是正则，从当前位置往后匹配
function splitTop(s, sep) {
  const parts = [];
  let depth = 0, quote = null, last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c) && --depth < 0) { parts.push(s.slice(last, i)); return parts; }   // 出了所在的括号：表达式到此为止
    else if (depth === 0) {
      const m = sep.exec(s.slice(i));
      if (m && m.index === 0) { parts.push(s.slice(last, i), m[0]); i += m[0].length - 1; last = i + 1; }
    }
  }
  parts.push(s.slice(last));
  return parts;
}
// 去掉行尾注释，并把字符串字面量的内容清空（只留一对引号）：注释与字符串里写的 Date.now()、变量名都不算
function stripComment(line, kind) {
  let quote = null, out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) { quote = null; out += c; } continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; }
    else if (kind === 'python' ? c === '#' : c === '/' && line[i + 1] === '/') return out;
    else out += c;
  }
  return out;
}

// 一个比较表达式（可带 and / or / && / || 与连比）里有没有对计时量的上界：较小的一侧引用了计时量、较大的一侧没有。
// 两侧都是计时量（同一次运行里的对照比值）不算；下界（耗时至少多少）不算
function upperBound(expr, refs, kind) {
  for (const clause of splitTop(expr, kind === 'python' ? /^\s(?:and|or)\s/ : /^(?:&&|\|\|)/).filter((_, i) => i % 2 === 0)) {
    // 整个子句外面套着括号（assert.ok((elapsed < 100))）：剥掉再看
    const c = clause.trim();
    if (c.startsWith('(') && inParens(c, 0) === c.slice(1, -1)) { if (upperBound(c.slice(1, -1), refs, kind)) return true; continue; }
    const parts = splitTop(clause, /^(?:<=|>=|<(?![<-])|>(?![>=]))/);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const [left, op, right] = [parts[i - 1], parts[i], parts[i + 1]];
      if (/[=\-<>]$/.test(left)) continue;   // =>、->、<<、>> 不是比较
      const [small, big] = op.startsWith('<') ? [left, right] : [right, left];
      if (refs(small) && !refs(big)) return true;
    }
  }
  return false;
}

// 一段测试源码里对墙钟耗时做上界断言的行号（1 起）。kind 为 'python' 或 'node'。
//   Python：assertLess / LessEqual / Greater / GreaterEqual（按参数顺序认方向）与带比较号的 assert 语句；变量按函数作用域记。
//   Node：assert(…)、assert.ok(…)、assert.equal(…) 的第一个参数里的比较；变量与对象属性按整个文件记（同名的别处变量会被算上）。
//   断言可以跨行；注释里的不算。子进程 timeout=、测试的 { timeout } 这类只防卡死的上限不认。
export function timingBoundLines(text, kind = 'python') {
  const lines = text.split(/\r?\n/).map(l => stripComment(l, kind));
  const clock = CLOCK_CALL[kind];
  // Python：作用域栈，每层 { indent, names: Map(名字 → 是否计时量) }；Node：只有一层
  const scopes = [{ indent: -1, names: new Map() }];
  const isClockName = n => { for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k].names.has(n)) return scopes[k].names.get(n); return false; };
  const refs = expr => clock.test(expr) || [...(expr.match(kind === 'python' ? /(?<![.\w])[A-Za-z_]\w*/g : /[A-Za-z_$][\w$]*/g) || [])].some(isClockName);
  const hits = [];
  if (kind === 'node') {
    // 整个文件先收一遍：赋值与对象属性里由时钟算出的名字，层层派生直到不再增加
    const names = scopes[0].names;
    for (let grew = true; grew;) {
      grew = false;
      for (const l of lines) {
        for (const m of l.matchAll(/([A-Za-z_$][\w$]*)(?:\[[^\]]*\])*\s*(?:=(?![=>])|:(?!:))(?=\s*([^;]+))/g)) {   // 前瞻取值：对象字面量里的属性也逐个匹配到
          // 对象字面量里的属性各记各的（{ ms: Date.now() - t0, n: 3 } 里只有 ms 是），所以取值时把花括号里的内容去掉：
          // 对象本身、以及把含时间戳的选项对象传进去的调用结果都不算计时量
          const value = splitTop(m[2], /^,/)[0].replace(/\{[^{}]*\}/g, '{}');
          if (!names.get(m[1]) && refs(value)) { names.set(m[1], true); grew = true; }
        }
      }
    }
  }
  lines.forEach((l, i) => {
    if (!l.trim()) return;
    const rest = () => lines.slice(i, i + 20).join('\n');
    if (kind === 'python') {
      const indent = l.length - l.trimStart().length;
      while (scopes.length > 1 && indent <= scopes[scopes.length - 1].indent) scopes.pop();
      const a = /^\s*([A-Za-z_]\w*)\s*=(?!=)(.*)$/.exec(l);
      if (a) scopes[scopes.length - 1].names.set(a[1], refs(a[2]));
      if (/^\s*(?:async\s+)?(?:def|class)\s/.test(l)) scopes.push({ indent, names: new Map() });
      const call = /\bassert(Less|LessEqual|Greater|GreaterEqual)\s*\(/.exec(l);
      if (call) {
        const src = rest(), args = splitTop(inParens(src, src.indexOf('(', call.index)) ?? '', /^,/).filter((_, k) => k % 2 === 0);
        const [small, big] = call[1].startsWith('Less') ? [args[0], args[1]] : [args[1], args[0]];
        if (small !== undefined && big !== undefined && refs(small) && !refs(big)) hits.push(i + 1);
      }
      const st = /^\s*assert\s+(.*)$/.exec(l);
      if (st && upperBound(splitTop(st[1], /^,/)[0], refs, kind)) hits.push(i + 1);
      return;
    }
    // 声明按行序覆盖：后面重新声明成别的东西的同名变量（const start = text.indexOf(...)）从这一行起不再算计时量
    for (const d of l.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;]+)/g)) {
      scopes[0].names.set(d[1], refs(splitTop(d[2], /^,/)[0].replace(/\{[^{}]*\}/g, '{}')));
    }
    // 往对象或数组里按键存时间（at[name] = Date.now()）：这个对象算计时量
    for (const e of l.matchAll(/([A-Za-z_$][\w$]*)\[[^\]]*\]\s*=(?![=>])\s*([^;]+)/g)) if (refs(e[2])) scopes[0].names.set(e[1], true);
    for (const call of l.matchAll(/\bassert(?:\.ok|\.equal|\.strictEqual)?\s*\(/g)) {
      const src = rest(), body = inParens(src, src.indexOf('(', call.index));
      if (body !== null && upperBound(splitTop(body, /^,/)[0], refs, kind)) { hits.push(i + 1); break; }
    }
  });
  return [...new Set(hits)];
}

// 仓库里每个测试文件里 pick 认出的行不为空的 → [{ file, kind, lines }]
function testsWithLines(root, pick) {
  const out = [];
  for (const s of discover(root)) {
    for (const f of s.files) {
      const lines = pick(fs.readFileSync(path.join(root, f), 'utf8'), s.kind);
      if (lines.length) out.push({ file: f, kind: s.kind, lines });
    }
  }
  return out;
}

// 仓库里有计时上界断言却没进串行名单的测试 → [{ file, kind, lines }]
export function unmarkedTimingTests(root = ROOT) {
  return testsWithLines(root, (text, kind) => (isSerialTest(text, kind) ? [] : timingBoundLines(text, kind)));
}

// ───────────────────────── 小阈值活进程超时守卫 ─────────────────────────
// #843（PR #149）：给真子进程配 timeoutMs: 120 这样的小阈值，握手与被测请求共用同一个静态超时，慢机上子进程冷启动就先于被测请求
// 超时，并发分片下抖红；上面的串行名单守卫只认 assert 里的上界，看不到这种写法。smallLiveTimeoutLines 查「所在语句起了真进程、
// 又配了 1..999 毫秒字面量小阈值」却没交代用途的行，交代方式二选一：
//   ① 这一行（或所在语句、紧邻其上且不隔空行的注释）带 `// wall-clock: expect-timeout`：只用于超时是这个用例唯一可能的结局、子进程冷启动
//      再慢也不会判成别的结果的写法（更好的做法见 PR #149：经 spawnFn 注入进程内假子进程，或就绪握手之后再计时）；
//   ② 文件进了串行名单（独占跑，不和别的测试抢处理器）。
// 只扫 Node 测试：Python 的子进程超时按秒计，实测仓里没有毫秒小阈值的写法。认不出来的写法靠评审：选项对象单独定义再传给
// 起进程的调用、数值经变量转手、封装在别的文件里的起进程函数、运算符在行尾的跨行链式调用。
// 标注两头不能接标识符字符或连字符：firewall-clock、expect-timeout-disabled 这类前后缀写法不是标注
const EXPECT_TIMEOUT_MARK = /(?<![$\p{ID_Continue}\u200c-\u200d-])wall-clock:\s*expect-timeout(?![$\p{ID_Continue}\u200c-\u200d-])/u;
// 真进程启动的痕迹：所在语句里出现才算；纯内存 mock 不算（spawnFn / spawnImpl / fakeSpawn 是参数名，不匹配）。
// 传给接收 spawnFn 的入口的选项对象，直接属性 spawnFn 是就地写的假桩（箭头函数 / function 表达式，里面不调用任何东西）时，小阈值交给
// 桩去用、不与冷启动赛跑。写在嵌套子对象里的、经别的名字转手的（tracker.spawnFn 这类属性访问、指向真 spawn 的变量、工厂调用）、传给
// 不接收 spawnFn 的调用的，是不是真进程看不出来，一律不算；这条语句连里面的回调一起亲手起了进程的也不算
const LIVE_PROCESS = /\bprocess\.execPath\b|\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/;
const OWNED_PROCESS = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/;
// 仓里接收 spawnFn 选项的入口
const SPAWN_FN_CALLERS = new Set(['createIpcJsonlBackend', 'createIpcJsonlClient', 'buildRuntime']);
// 就地写的函数的开头：function 表达式（可带名字）或箭头函数（参数表里没有嵌套括号）
const INLINE_FN = /^(?:(?:async\s+)?function\b\s*[\w$]*\s*\([^()]*\)|(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>)/;
const CALL_IN = /([$_\p{ID_Start}][$\p{ID_Continue}\u200c-\u200d]*|[)\]])\s*(\?\.\s*)?\(/gu;
const NON_CALL = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'with', 'function']);
function hasCall(body) {
  for (const match of body.matchAll(CALL_IN)) {
    const before = body.slice(0, match.index).trimEnd();
    if (match[2] || before.endsWith('.')) return true;
    if (NON_CALL.has(match[1])) continue;
    if (/[{,]\s*(?:(?:async|get|set)\s+)?$/.test(before) && ![')', ']'].includes(match[1])) {
      const open = match.index + match[0].length - 1, params = inParens(body, open);
      if (params !== null) {
        const after = body.slice(open + params.length + 2);
        if (/^[ \t]*\{/.test(after)) continue;
        if (/^\s*\{/.test(after)) {
          const group = bracesAround(body, match.index);
          if (group && /(?:[([,:=?!&|]\s*|\b(?:return|yield)[ \t]*)$/.test(body.slice(0, group.from))) continue;
        }
      }
    }
    return true;
  }
  return false;
}
// 下标所在的最内层花括号组（选项对象）在 code 里的起点与全文；下标不在任何花括号里是 null
function bracesAround(code, at) {
  let depth = 0, from = -1;
  for (let p = at - 1; p >= 0; p--) {
    if (code[p] === '}') depth++;
    else if (code[p] === '{') { if (!depth) { from = p; break; } depth--; }
  }
  if (from < 0) return null;
  for (let p = at; p < code.length; p++) {
    if (code[p] === '}') { if (!depth) return { from, text: code.slice(from, p + 1) }; depth--; }
    else if (code[p] === '{') depth++;
  }
  return null;
}
// maskLines 已解码保留的静态键并将注释替换为空白；方括号内须恰好是单个引号键或无插值模板键。
function calleeOf(before) {
  const target = before.replace(/\?\.$/, '').trimEnd();
  const member = /\[\s*(['"`])([A-Za-z_$][\w$]*)\1\s*\]$/.exec(target);
  if (member) return { name: member[2], member: true };
  const m = /([A-Za-z_$][\w$]*)$/.exec(target);
  if (m) {
    return { name: m[1], member: target.slice(0, m.index).trimEnd().endsWith('.') };
  }
  return null;
}
// 选项对象所在的调用及从 0 起算的参数位置，嵌套在数组或另一个对象里的不算。
function argumentOf(code, from) {
  let index = 0;
  for (let p = from - 1, depth = 0; p >= 0; p--) {
    const c = code[p];
    if (c === ')' || c === ']' || c === '}') depth++;
    else if (c === '(' && !depth) {
      const before = code.slice(0, p).trimEnd();
      const callee = calleeOf(before);
      if (callee) return { ...callee, index };
      if (/[)\]'"]$/.test(before)) break;
    } else if (c === '(' || c === '[' || c === '{') { if (!depth) break; depth--; }
    else if (c === ',' && !depth) index++;
  }
  return null;
}
// 对象字面量里从 from 起这个属性的值到哪结束：括号配平之后遇到的第一个逗号或对象的右花括号
function valueEnd(text, from) {
  for (let p = from, depth = 0; p < text.length; p++) {
    const c = text[p];
    if (!depth && (c === ',' || c === '}')) return p;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
  }
  return text.length;
}
// 下标处的超时属性所在的选项对象是直接传给接收 spawnFn 的入口的，spawnFn 是它自己的直接属性，值是就地写的假桩且里面不调用任何东西
function fakeChild(code, at) {
  const obj = bracesAround(code, at);
  if (!obj || !SPAWN_FN_CALLERS.has(argumentOf(code, obj.from)?.name)) return false;
  let stub = false;
  for (let from = 1; from < obj.text.length - 1;) {
    const end = valueEnd(obj.text, from);
    const prop = obj.text.slice(from, end).trim().replace(/^(?:(?:get|set|async)\b\s*)?\*?\s*/, '')
      .replace(/^\[\s*(['"`])(\w*)\1\s*\]\s*/, '"$2"');
    const key = /^(?:spawnFn|'spawnFn'|"spawnFn")\s*:\s*/.exec(prop);
    if (key) {
      const value = prop.slice(key[0].length), head = INLINE_FN.exec(value);
      stub = !!head && !hasCall(value.slice(head[0].length));
    } else if (/^(?:\.\.\.|\[|spawnFn\b|'spawnFn'|"spawnFn")/.test(prop)) stub = false;
    from = end + 1;
  }
  return stub;
}
// 与冷启动赛跑的小阈值字段：1..999 毫秒的整数字面量。0 是禁用、立即返回或出值域被拒，不和冷启动赛跑，不算；
// 数值后面还跟着标识符、小数点，或者隔个空白就接运算符的（1000、12_000、1.5、2**31、60 * 1000、100 + 20）是别的数或表达式的
// 一部分，不是单独一个三位以内的整数。对象字面量里的属性名可以不带引号，也可以带单引号或双引号；属性名、冒号、数值在整个语句上
// 匹配，三者之间都可以换行（注释已挪走，中间只剩空白），只看单个物理行会漏掉 `timeoutMs:` 换行再写数值、引号键这类写法
const TIMEOUT_KEYS = 'timeout|timeoutMs|maxWallMs|leaseMs|heartbeatMs|probeTimeoutMs|lockTimeoutMs|stopDeadlineMs';
const SMALL_TIMEOUT_PROP = new RegExp(`([{,]\\s*)(['"]?)(${TIMEOUT_KEYS})\\2\\s*:\\s*[1-9]\\d{0,2}(?=\\s*(?:[,}]|$))`, 'g');
function processOptions(code, at, aliases) {
  const obj = bracesAround(code, at);
  const call = obj && argumentOf(code, obj.from);
  if (!call || call.index < 1) return false;
  const name = call.member ? call.name : (aliases?.get(call.name) ?? call.name);
  if (/^exec(?:Sync)?$/.test(name)) return call.index === 1;
  return /^(?:spawn(?:Sync)?|execFile(?:Sync)?|fork)$/.test(name) && call.index <= 2;
}
// 引号里恰好写着一个超时字段名的字符串：可能是对象字面量的引号键，掩码时留在代码里，是不是键再看它前面的符号
const TIMEOUT_KEY = new RegExp(`^(?:${TIMEOUT_KEYS})$`);
const PROCESS_FNS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']);
function maskedLiteral(raw, template = false) {
  const name = raw.replace(/\\(?:u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([\s\S]))/g,
    (escape, braces, unicode, hex, char) => {
      if (char !== undefined) return /[bfnrtv0-9ux]/.test(char) ? '\0' : char;
      const point = Number.parseInt(braces ?? unicode ?? hex, 16);
      return point <= 0x10ffff ? String.fromCodePoint(point) : escape;
    });
  if (PROCESS_FNS.has(name) || name === 'spawnFn') return name;
  return !template && (TIMEOUT_KEY.test(name) || /^(?:node:)?child_process$/.test(name)) ? name : '';
}

// 注释按行移入 notes；字符串与模板仅保留 maskedLiteral 认可的静态键或模块名，模板插值里的表达式仍按代码扫描。
// 正则字面量清空，块注释、模板与反斜杠续行字符串的状态带到下一行。
function maskLines(text) {
  const KEYWORD_BEFORE_REGEX = new Set(['return', 'case', 'typeof', 'instanceof', 'new', 'delete', 'void', 'do', 'else', 'yield', 'await']);
  const COND_HEAD = new Set(['if', 'while', 'for', 'with']), CLOSER = { ')': '(', ']': '[', '}': '{' };
  const out = [], tpl = [], brackets = [];   // tpl：模板字面量的栈，'text' 在模板文本里，数字是 ${} 表达式里没闭合的花括号层数；brackets：没闭合的括号，圆括号记着前面是不是条件关键字
  let code = '', block = false, quote = null, last = '', word = '', prevWord = '', str = '', bound = '', cond = false, continued = false, notes = [], note = null, tplInfo = [];
  // last 是上一个非空白代码字符，word 是正在拼的标识符，prevWord 是它前面那个完整的词（关键字后可以紧跟正则；c.in 的 in 不算），
  // bound 是 word 前面紧挨着的非标识符字符；cond 是刚收完 if / while / for / with 的条件圆括号（后面同样可以紧跟正则）；
  // notes 是这一行里各段注释（跨行块注释每行算一段）在代码里的起始下标与文本，下标等于注释前面已经落下的代码长度
  const push = c => {
    code += c;
    if (/\s/.test(c)) { if (word) { prevWord = word; word = ''; } return; }
    if (/[\w$]/.test(c)) { if (!word) bound = last; word += c; } else { prevWord = c; word = ''; }
    last = c; cond = false;
  };
  for (const line of text.split(/\r?\n/)) {
    if (block) { note = { at: 0, text: '' }; notes.push(note); }   // 这一行开头还在上一行开的块注释里
    for (let i = 0; i < line.length; i++) {
      const c = line[i], d = line[i + 1];
      if (block) { note.text += c; if (c === '*' && d === '/') { block = false; note.text += d; i++; } continue; }
      if (quote) {
        if (c === '\\') {
          continued = i + 1 >= line.length;
          if (!continued) { str += c + d; i++; }
        }
        else if (c === quote) { quote = null; code += maskedLiteral(str); str = ''; push(c); }
        else str += c;
        continue;
      }
      if (tpl.at(-1) === 'text') {   // 仅无插值模板可贡献静态成员键；插值边界留空格以区分 `${spawn}` 与 `spawn`。
        if (c === '\\') { continued = i + 1 >= line.length; if (!continued) tplInfo.at(-1).text += c + line[++i]; }
        else if (c === '`') {
          const info = tplInfo.pop();
          tpl.pop();
          if (!info.interp) code += maskedLiteral(info.text, true);
          push(c);
        }
        else if (c === '$' && d === '{') { tplInfo.at(-1).interp = true; tpl.push(0); i++; push(' '); last = '('; word = ''; }
        else tplInfo.at(-1).text += c;
        continue;
      }
      if (c === '/' && d === '/') { notes.push({ at: code.length, text: line.slice(i + 2) }); break; }
      if (c === '/' && d === '*') { block = true; note = { at: code.length, text: '/*' }; notes.push(note); push(' '); i++; continue; }
      if (c === "'" || c === '"') { quote = c; str = ''; push(c); continue; }
      if (c === '`') { tpl.push('text'); tplInfo.push({ text: '', interp: false }); push(c); continue; }
      if (tpl.length && c === '}') {   // ${} 表达式里配到自己的右花括号：回到模板文本
        if (tpl.at(-1) === 0) { tpl.pop(); last = ')'; word = ''; continue; }
        tpl[tpl.length - 1]--;
      } else if (tpl.length && c === '{') tpl[tpl.length - 1]++;
      if (c === '/' && (!last || '(,=:[!&|?;+-*%~^<>'.includes(last) || (cond && last === ')') || (KEYWORD_BEFORE_REGEX.has(word || prevWord) && bound !== '.'))) {
        // 正则字面量：跳到没转义的结束斜杠（字符类里的斜杠不算）和后面的旗标
        let cls = false;
        for (i++; i < line.length && !(line[i] === '/' && !cls); i++) {
          if (line[i] === '\\') i++; else if (line[i] === '[') cls = true; else if (line[i] === ']') cls = false;
        }
        while (/[\w$]/.test(line[i + 1] || '')) i++;
        push('/'); last = ')'; word = '';
        continue;
      }
      if (c === '(') brackets.push({ ch: c, cond: COND_HEAD.has(word || prevWord) && bound !== '.' });
      else if (c === '[' || c === '{') brackets.push({ ch: c, cond: false });
      push(c);
      if (c in CLOSER && brackets.at(-1)?.ch === CLOSER[c]) cond = brackets.pop().cond;
    }
    push(' ');
    if (tpl.at(-1) === 'text' && !continued) tplInfo.at(-1).text += '\n';
    out.push({ code, notes });
    code = ''; notes = [];
    // 单行字符串到行尾还没闭合就到此为止，只有行尾反斜杠续行的接着走
    if (!continued) quote = null;
    continued = false;
  }
  return out;
}

function timeoutStatements(lines) {
  const BLOCK_HEAD = new Set(['else', 'try', 'catch', 'finally', 'do']), CLOSER = { ')': '(', ']': '[', '}': '{' };
  const statements = new Set(), marked = new Set(), open = [];
  let statement = [], offset = 0, pendingMark = false;
  let prev = '', last = '', word = '', prevWord = '', klass = false;
  // word 是正在拼的标识符，prevWord 是它前面那个完整的词；klass 是先见到了 class、其后只跟类名、extends 与点
  lines.forEach(({ code, notes }, line) => {
    const row = [];
    let from = 0;
    const finishPart = end => {
      if (/[^\s;]/.test(code.slice(from, end))) {
        statement.push({ start: offset + from, end: offset + end, line });
        statements.add(statement);
        row.push({ from, end, statement });
      }
      from = end;
    };
    for (let p = 0; p < code.length; p++) {
      const c = code[p];
      if (/\s/.test(c)) { if (word) { klass = klass || word === 'class'; prevWord = word; word = ''; } continue; }
      if (c === '{') {
        const block = !prev || ';{}'.includes(last) || last === ')' || (last === '>' && prev === '=') || BLOCK_HEAD.has(word || prevWord) || klass || word === 'class';
        open.push({ ch: c, parent: block ? statement : null });
        if (block) { finishPart(p + 1); statement = []; }
      } else if (c === '(' || c === '[') open.push({ ch: c, parent: null });
      else if (c in CLOSER && open.at(-1)?.ch === CLOSER[c]) {
        const { parent } = open.pop();
        if (parent) { finishPart(p); statement = parent; }
      }
      if (c === ';' && (!open.length || open.at(-1).parent)) { finishPart(p + 1); statement = []; }
      if (/[\w$]/.test(c)) word += c; else { klass = klass && c === '.'; word = ''; prevWord = ''; }
      prev = last; last = c;
    }
    finishPart(code.length);
    if (!open.length || open.at(-1).parent) statement = [];
    offset += code.length + 1;
    if (!row.length) {
      const hasMark = notes.some(note => EXPECT_TIMEOUT_MARK.test(note.text));
      if (statement.length && hasMark) marked.add(statement);
      else pendingMark = notes.length > 0 && (pendingMark || hasMark);
      return;
    }
    if (pendingMark) marked.add(row[0].statement);
    pendingMark = false;
    for (const note of notes) {
      if (!EXPECT_TIMEOUT_MARK.test(note.text)) continue;
      const next = row.find(part => part.end > note.at && /\S/.test(code.slice(Math.max(part.from, note.at), part.end)));
      marked.add((next ?? row.at(-1)).statement);
    }
  });
  return [...statements].filter(parts => !marked.has(parts));
}

// 从掩码后的 import / require 及模块对象解构还原裸调用别名；成员调用按静态成员名判定。
function childProcessBindings(source) {
  const aliases = new Map(), namespaces = new Set();
  const addSpecs = list => {
    for (const spec of list.split(',')) {
      const binding = /^([A-Za-z_$][\w$]*)(?:\s+as\s+|\s*:\s*)([A-Za-z_$][\w$]*)$/.exec(spec.trim());
      if (binding && PROCESS_FNS.has(binding[1])) aliases.set(binding[2], binding[1]);
    }
  };
  const imports = /\bimport\b\s*(?:([A-Za-z_$][\w$]*)\s*(?:,\s*)?)?(?:\*\s*as\s+([A-Za-z_$][\w$]*)|\{([^{}]*)\})?\s*from\s*['"](?:node:)?child_process['"]/g;
  for (const [, defaultName, namespace, named] of source.matchAll(imports)) {
    if (defaultName === 'type') continue;
    if (defaultName) namespaces.add(defaultName);
    if (namespace) namespaces.add(namespace);
    if (named) addSpecs(named);
  }
  const requires = /\b(?:const|let|var)\b\s*(?:([A-Za-z_$][\w$]*)|\{([^{}]*)\})\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g;
  for (const [, namespace, named] of source.matchAll(requires)) {
    if (namespace) namespaces.add(namespace);
    else addSpecs(named);
  }
  for (const [, named, namespace] of source.matchAll(/\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*([A-Za-z_$][\w$]*)\s*(?:;|$)/gm)) {
    if (namespaces.has(namespace)) addSpecs(named);
  }
  return aliases;
}
// 一段 Node 测试源码里「所在语句起了真进程、又配了 1..999 毫秒字面量小阈值超时」却没交代用途的行号（1 起，报属性名所在的行）；
// 已进串行名单的文件交回空
export function smallLiveTimeoutLines(text, kind = 'node') {
  if (kind !== 'node' || isSerialTest(text, kind)) return [];
  const lines = maskLines(text), source = lines.map(row => row.code).join('\n');
  const aliases = childProcessBindings(source);
  const hits = new Set();
  for (const parts of timeoutStatements(lines)) {
    const first = parts[0], span = source.slice(first.start, parts.at(-1).end);
    if (!span.includes(':')) continue;
    let end = first.start;
    const code = parts.map(part => {
      const gap = source.slice(end, part.start).replace(/[^\n]/g, ' ');
      end = part.end;
      return gap + source.slice(part.start, end);
    }).join('');
    for (const m of code.matchAll(SMALL_TIMEOUT_PROP)) {
      const at = m.index + m[1].length;
      if (m[3] === 'timeout') {
        if (!processOptions(span, at, aliases)) continue;
      } else if (fakeChild(span, at) ? !OWNED_PROCESS.test(span) : !LIVE_PROCESS.test(code)) continue;
      hits.add(first.line + code.slice(0, at).split('\n').length);
    }
  }
  return [...hits].sort((a, b) => a - b);
}

// 仓库里给真子进程配了小阈值超时却没交代用途的 Node 测试 → [{ file, kind, lines }]
export function smallLiveTimeoutTests(root = ROOT) {
  return testsWithLines(root, smallLiveTimeoutLines);
}

async function runPythonSuite(s, ctx) {
  const workers = pyWorkersFor(s, { parallel: ctx.parallel, pyWorkers: ctx.pyWorkers });
  if (workers <= 1) {
    const r = await runPythonBatch(s.files, ctx, { timeoutMs: ctx.timeoutMs(s), stderrMode: ctx.stderrMode, sharded: false, label: s.id });
    flushBuffered(s, r, ctx);
    if (r.pre.trim()) process.stderr.write(r.pre);   // 测试自己打到 stdout 的内容，转给人看
    return r;
  }
  const t0 = Date.now();
  const deadline = t0 + ctx.timeoutMs(s);
  // 按文件字节数降序调度，重文件先启动、小文件填尾；结果仍按 s.files 原始索引有序归并
  const queue = s.files.map((f, idx) => {
    let size = 0;
    try { size = fs.statSync(path.join(ctx.root, f)).size; } catch { /* 忽略 */ }
    return { f, idx, size };
  }).sort((a, b) => (b.size - a.size) || (a.idx - b.idx));
  const results = new Array(s.files.length);
  let cursor = 0;
  let timedOut = false;

  const worker = async () => {
    while (cursor < queue.length) {
      if (ctx.isInterrupted?.() || timedOut) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) { timedOut = true; return; }
      const item = queue[cursor++];
      const res = await runPythonBatch([item.f], ctx, { timeoutMs: remaining, stderrMode: 'capture', sharded: true, label: item.f });
      results[item.idx] = res;
      if (res.timedOut) { timedOut = true; return; }
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (ctx.isInterrupted?.()) {
    return { code: null, timedOut: false, leaked: false, drainFailed: false, remainingPids: [], durationMs: Date.now() - t0, failures: [], spawnError: null, noTests: false, counts: { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 } };
  }

  const completed = results.filter(Boolean);
  const coveredFiles = completed.length;
  const allTimedOut = timedOut || completed.some(r => r.timedOut);
  const stderrAll = completed.map(r => r.stderr).filter(Boolean).join('');
  if (stderrAll) {
    if (ctx.stderrMode === 'capture') flushBuffered(s, { stderr: stderrAll }, ctx);
    else process.stderr.write(stderrAll);
  }
  for (const r of completed) if (r.pre && r.pre.trim()) process.stderr.write(r.pre);

  const counts = { tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0 };
  const failures = [];
  for (const r of completed) {
    for (const k of ['tests', 'pass', 'fail', 'skipped', 'todo']) counts[k] += r.counts[k] || 0;
    failures.push(...r.failures);
  }
  const leaked = completed.some(r => r.leaked);
  const drainFailed = completed.some(r => r.drainFailed);
  const remainingPids = [...new Set(completed.flatMap(r => r.remainingPids ?? []))];
  const spawnError = completed.find(r => r.spawnError)?.spawnError || null;
  const noTests = !allTimedOut && !spawnError && coveredFiles === s.files.length && counts.tests === 0 && completed.every(r => r.noTests);
  const badShard = completed.find(r => r.code !== 0 && !r.noTests);
  const code = allTimedOut || spawnError ? null : badShard ? (badShard.code ?? 1) : noTests ? 5 : 0;
  return {
    code, timedOut: allTimedOut, leaked, drainFailed, remainingPids, durationMs: Date.now() - t0, failures, spawnError, noTests, counts,
  };
}

// ───────────────────────── 缺依赖：区分「环境没装好」与「代码坏了」 ─────────────────────────

// 仓库声明的第三方依赖：npm 包名（package.json）与 Python 导入名（requirements*.txt / .in / .lock）
const PY_IMPORT_ALIAS = { pillow: 'PIL', 'opencv-python': 'cv2', 'opencv-python-headless': 'cv2', 'scikit-image': 'skimage', 'scikit-learn': 'sklearn', pyyaml: 'yaml', 'python-dateutil': 'dateutil' };
export function declaredDeps(root) {
  const npm = new Set(), py = new Set();
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies']) for (const n of Object.keys(pj[k] || {})) npm.add(n);
  } catch { /* 没有 package.json */ }
  for (const f of ['requirements.txt', 'requirements.in', 'requirements.lock']) {
    let txt;
    try { txt = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    for (const line of txt.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line);
      if (!m || line.trim().startsWith('-')) continue;
      const n = m[1].toLowerCase().replace(/_/g, '-');
      py.add(PY_IMPORT_ALIAS[n] || n.replace(/[-.]/g, '_'));
    }
  }
  return { npm, py };
}
const npmRoot = spec => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
// 一条失败是不是「仓库声明了、但当前环境没装」的依赖导致的 → 依赖名或 null
export function missingDependency(failure, kind, deps) {
  if (kind === 'python') {
    const top = failure.missingModule ? failure.missingModule.split('.')[0] : null;
    return top && deps.py.has(top) ? top : null;
  }
  const m = /Cannot find (?:package|module) '([^']+)'/.exec(failure.message || '');
  if (!m || /^(\.|\/|[A-Za-z]:[\\/]|file:|node:)/.test(m[1])) return null;
  const pkg = npmRoot(m[1]);
  return deps.npm.has(pkg) ? pkg : null;
}

// ───────────────────────── 主流程 ─────────────────────────

const SPEC = {
  only: { type: 'list' }, skip: { type: 'list' }, kind: { type: 'string' }, require: { type: 'list' }, 'if-present': { type: 'bool' },
  list: { type: 'bool' }, parallel: { type: 'bool' }, 'py-workers': { type: 'int' }, json: { type: 'bool' }, report: { type: 'string' }, timeout: { type: 'int' }, bail: { type: 'bool' },
  grep: { type: 'string' }, 'skip-grep': { type: 'multi' }, python: { type: 'string' }, root: { type: 'string' }, help: { type: 'bool', short: 'h' },
};

export const HELP = `北冥仓库 · 测试总入口（npm test）

用法：node tools/run-tests.mjs [参数]
      npm test -- [参数]

  --only <域,…>        只跑这些域（可重复）。域见下文「发现」；--list 列出现有的域
                       eval（评测）是按需运行的域：默认不跑，写 --only eval 才跑
  --skip <域,…>        不跑这些域
  --kind <node|python> 只跑指定类型的测试组（node 或 python）；其余非法值直接报用法错误退出 2
  --if-present         --only / --skip 里不存在的域只提示、不报错（CI 里给尚未合入的域用）
  --require <能力,…>   这些能力必须具备，缺了直接 exit 3：python、python:<模块>、browser、ffmpeg、sh、gpu、network
  --list               只列出发现的测试组和是否会跑，不执行
  --grep <文字>        只跑名字含这段文字的测试（Node 按测试名，Python 按 模块.类.方法）
  --skip-grep <文字>   不跑名字含这段文字的测试（可重复；CI 用它隔离已登记的已知问题，见 tests/ci/README.md）
  --timeout <秒>       每一组的总时限（默认 600；tests/<域>/suite.json 的 timeoutSec 优先于默认值，本参数优先于两者）
  --bail               有一组失败就停，剩下的标为未运行
  --parallel           Python 组与 Node 组分成两条流水线同时跑，且多文件 Python 组自动按文件分片并发执行（上限 4 进程，
                       受 suite.json 的 concurrency 约束，默认限制子进程 BLAS 线程为 1）；每组输出等跑完一次性打印，不交错
                       （不论加不加 --parallel：顶层写了 BEIMING_TEST_SERIAL 的 Python / Node 测试文件不和别的测试同时跑，
                       等全部并发部分跑完，再按域依次单独跑，Node 用 --test-concurrency=1，各有一份完整的整组时限）
  --py-workers <n>     显式指定多文件 Python 组的并发进程数（正整数；受 suite.json 的 concurrency 上限约束；传 1 可关闭分片）
  --python <解释器>    指定 Python（默认依次找 BEIMING_PYTHON、BEIMING_PY、PYTHON、.venv、python3、python、py -3.12、py -3；显式指定或 .venv 不可用时不静默回退）
  --root <目录>        在另一个检出里发现并运行（给 tests/ci 的夹具用）
  --json               stdout 只输出一个 JSON 对象（附录 C2 信封 + summary、suites）；进度在 stderr
  --report <文件>      另把同一个 JSON 写进文件（CI 上传为工件）
  -h, --help           显示本说明（不做任何其他事）

发现：仓库里（git 跟踪的与未忽略的新文件）全部 *.test.{mjs,js,cjs} 与 test_*.py；不进 cases/、films/、packages/for3d/，
      跳过 fixtures/、__fixtures__/、node_modules/、out/、__pycache__/ 与点开头的目录。
域：  tests/<域>/… → <域>；engine/audio/…、audio/… → audio；其余按第一级目录（engine、lab、tools…）。
域的要求：tests/<域>/suite.json → {"requires": [...], "timeoutSec": 600, "testTimeoutSec": 120, "concurrency": 1}

退出码：0 通过；1 有失败；2 用法错误；3 环境缺失（含测试缺声明过的依赖）；4 没发现测试；124 超时；
        130/143 被中断（已清理子进程）`;

// 同一组的并发部分与串行阶段的结果合成一份：计数、失败相加；任一超时算超时；退出码取第一个真正失败的那份
function mergeResults(a, b) {
  const counts = {};
  for (const k of ['tests', 'pass', 'fail', 'skipped', 'todo']) counts[k] = (a.counts[k] || 0) + (b.counts[k] || 0);
  const bad = [a, b].find(r => r.code !== 0 && !r.noTests);
  return {
    code: a.timedOut || b.timedOut ? null : bad ? bad.code : a.noTests && b.noTests ? 5 : 0,
    timedOut: a.timedOut || b.timedOut, leaked: a.leaked || b.leaked, drainFailed: Boolean(a.drainFailed || b.drainFailed),
    remainingPids: [...new Set([...(a.remainingPids ?? []), ...(b.remainingPids ?? [])])], durationMs: a.durationMs + b.durationMs,
    failures: [...a.failures, ...b.failures], spawnError: a.spawnError || b.spawnError, noTests: Boolean(a.noTests && b.noTests), counts,
  };
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  const started = Date.now();
  const warnings = [];
  const finish = (exitCode, extra = {}, error = null) => {
    const env = envelope({ exitCode, command: 'test', error, warnings, ...extra });
    if (opts?.json) process.stdout.write(JSON.stringify(env, null, 2) + '\n');
    writeReport(opts?.report, env);
    return exitCode;
  };
  try { opts = parseArgs(argv, SPEC); } catch (e) {
    opts = { json: argv.includes('--json') };
    setJsonStdoutOnly(opts.json);
    process.stderr.write(`${e.message}\n${e.hint}\n`);
    return finish(e.exitCode, {}, e);
  }
  setJsonStdoutOnly(opts.json);
  if (opts.help) {
    if (opts.json) { process.stderr.write(HELP + '\n'); return finish(EXIT.OK, {}); }
    process.stdout.write(HELP + '\n');
    return EXIT.OK;
  }
  if (opts.kind !== null && opts.kind !== 'node' && opts.kind !== 'python') {
    const e = usageError(`--kind 只能是 node 或 python，现在是「${opts.kind}」`);
    process.stderr.write(`${e.message}\n${e.hint}\n`);
    return finish(e.exitCode, {}, e);
  }

  const major = +process.versions.node.split('.')[0];
  if (major < 22) {
    const e = new CliError(EXIT.ENV, 'NODE_TOO_OLD', `需要 Node ≥ 22（D09），当前是 v${process.versions.node}`, '装 Node 24（仓库 .nvmrc）后重跑，例如 nvm install 24 && nvm use 24');
    process.stderr.write(`${e.message}\n${e.hint}\n`);
    return finish(e.exitCode, {}, e);
  }

  const [, minor] = process.versions.node.split('.').map(Number);
  if (opts['skip-grep'].length && major === 22 && minor < 1) {
    const e = new CliError(EXIT.ENV, 'NODE_TOO_OLD', `--skip-grep 要用 node --test-skip-pattern，需要 Node ≥ 22.1，当前是 v${process.versions.node}`, '升级到 Node 24（仓库 .nvmrc）或最新的 22.x');
    process.stderr.write(`${e.message}\n${e.hint}\n`);
    return finish(e.exitCode, {}, e);
  }
  for (const k of opts['skip-grep']) warnings.push(`--skip-grep：名字含「${k}」的测试本次不跑`);
  if (opts.root && !fs.existsSync(path.resolve(opts.root))) { const e = usageError(`--root 指向的目录不存在：${opts.root}`); process.stderr.write(e.message + '\n'); return finish(e.exitCode, {}, e); }
  const root = opts.root ? fs.realpathSync(path.resolve(opts.root)) : ROOT;
  let pyMemo;
  let interrupted = false;
  const ctx = {
    root, grep: opts.grep, skipGrep: opts['skip-grep'],
    python: () => (pyMemo === undefined ? (pyMemo = resolvePython(root, opts.python)) : pyMemo),
    timeoutMs: s => 1000 * (opts.timeout || s.config.timeoutSec || 600),
    deps: declaredDeps(root),
    stderrMode: opts.parallel ? 'capture' : 'inherit',
    parallel: opts.parallel,
    pyWorkers: opts['py-workers'],
    isInterrupted: () => interrupted,
  };

  // 发现与筛选
  let suites = discover(root);
  const domains = [...new Set(suites.map(s => s.domain))];
  for (const [flag, names] of [['only', opts.only], ['skip', opts.skip]]) {
    const unknown = names.filter(n => !domains.includes(n));
    if (!unknown.length) continue;
    const msg = `--${flag} 里的域不存在：${unknown.join('、')}（现有：${domains.join('、') || '无'}）`;
    if (opts['if-present']) warnings.push(msg);
    else { const e = usageError(msg, '检查拼写；CI 里给尚未合入的域加 --if-present'); process.stderr.write(e.message + '\n'); return finish(e.exitCode, { domains }, e); }
  }
  if (opts.only.length) suites = suites.filter(s => opts.only.includes(s.domain));
  if (opts.skip.length) suites = suites.filter(s => !opts.skip.includes(s.domain));
  if (opts.kind) suites = suites.filter(s => s.kind === opts.kind);
  const optedOut = [...new Set(suites.map(s => s.domain))].filter(d => OPT_IN_DOMAINS.has(d) && !opts.only.includes(d));
  if (optedOut.length) {
    suites = suites.filter(s => !optedOut.includes(s.domain));
    process.stderr.write(`默认不跑的域：${optedOut.join('、')}（按需运行，加 --only ${optedOut.join(',')}）\n`);
  }

  // --require：前置能力检查
  for (const cap of opts.require) {
    const r = probeCapability(cap, ctx);
    if (r.unknown) { const e = usageError(r.detail); process.stderr.write(e.message + '\n'); return finish(e.exitCode, {}, e); }
    if (!r.ok) {
      const e = new CliError(EXIT.ENV, 'ENV_MISSING', `要求的能力「${cap}」不具备：${r.detail}`, '按提示装好后重跑；本地只想跑单元测试时去掉 --require');
      process.stderr.write(e.message + '\n');
      return finish(e.exitCode, {}, e);
    }
  }

  // 每组的要求：缺了就整组跳过
  for (const s of suites) {
    s.status = 'pending'; s.skipReason = null;
    if (s.configError) { s.status = 'fail'; s.skipReason = s.configError; continue; }
    const needs = [...(s.config.requires || [])];
    if (s.kind === 'python' && !needs.includes('python')) needs.unshift('python');
    const missing = [];
    for (const cap of needs) {
      const r = probeCapability(cap, ctx);
      if (r.unknown) warnings.push(`tests/${s.domain}/suite.json：${r.detail}`);
      if (!r.ok) missing.push(`${cap}（${r.detail}）`);
    }
    if (missing.length) { s.status = 'skip'; s.skipReason = `缺少 ${missing.join('；')}`; }
  }
  // 选中的 Python 组因为没有解释器而跳过：这是环境缺失，不是可以忽略的跳过
  const pyMissing = suites.filter(s => s.kind === 'python' && s.status === 'skip' && !ctx.python());
  const view = s => ({
    id: s.id, domain: s.domain, kind: s.kind, files: s.files, requires: s.config.requires || [], status: s.status,
    skipReason: s.skipReason, exitCode: s.exitCode ?? null, durationMs: s.durationMs ?? 0, counts: s.counts || null, failures: s.failures || [],
    missingDeps: s.missingDeps || [],
  });

  if (opts.list) {
    const rows = suites.map(s => [s.domain, s.kind === 'node' ? 'Node' : 'Python', String(s.files.length), s.status === 'skip' ? `跳过：${s.skipReason}` : s.status === 'fail' ? `错误：${s.skipReason}` : '会运行']);
    const o = opts.json ? process.stderr : process.stdout;
    o.write(table(['域', '类型', '文件', '状态'], rows) + '\n');
    for (const s of suites) for (const f of s.files) o.write(`  ${s.id}  ${f}\n`);
    o.write(`共 ${suites.length} 组测试（只列出，未运行）\n`);
    return finish(EXIT.OK, { suites: suites.map(view) });
  }

  if (!suites.length) {
    if ((opts.only.length || opts.skip.length || opts.kind) && opts['if-present']) {
      warnings.push('没有匹配的测试组，什么也没跑');
      process.stderr.write('没有匹配的测试组（--if-present），什么也没跑\n');
      return finish(EXIT.OK, { summary: summarize([], started), suites: [] });
    }
    const e = new CliError(EXIT.CONTRACT, 'NO_TESTS', `在 ${path.relative(process.cwd(), root) || '.'} 下没有发现任何测试`, '测试放 tests/<域>/*.test.mjs 或 tests/<域>/test_*.py；fixtures/ 目录不会被发现');
    process.stderr.write(e.message + '\n');
    return finish(e.exitCode, { suites: [] }, e);
  }
  if (pyMissing.length) {
    const detail = resolvePython.lastError ? `：${resolvePython.lastError}` : `（试过：${(resolvePython.tried || []).join('、')}）`;
    const e = new CliError(EXIT.ENV, 'PYTHON_MISSING', `有 ${pyMissing.length} 组 Python 测试，但找不到可用的 Python 解释器${detail}`,
      resolvePython.lastHint || '装 Python 3.12，或用 --python / BEIMING_PYTHON / BEIMING_PY 指向解释器；只跑 Node 测试时加 --skip 对应的域');
    process.stderr.write(e.message + '\n' + e.hint + '\n');
    return finish(e.exitCode, { suites: suites.map(view) }, e);
  }

  // 运行
  onSignals(code => {
    interrupted = true;
    for (const s of suites) if (s.status === 'pending' || s.status === 'running') s.status = 'not-run';
    const e = new CliError(code, 'INTERRUPTED', `收到 ${code === EXIT.SIGINT ? 'SIGINT' : 'SIGTERM'}，已结束全部测试进程`, '');
    process.stderr.write(`\n${e.message}\n`);
    finish(code, { summary: summarize(suites, started), suites: suites.map(view) }, e);
  });
  let stop = false;
  // 一组的结果 → 状态。并发部分跑完先定一次；有串行阶段的，串行阶段跑完按两部分合起来的结果再定一次
  const settle = (s, r) => {
    Object.assign(s, { exitCode: r.code, durationMs: r.durationMs, counts: r.counts, failures: r.failures });
    s.skipReason = null;
    if (r.timedOut) { s.status = 'timeout'; s.skipReason = `超过 ${ctx.timeoutMs(s) / 1000} 秒没有结束，已结束整棵进程树（可能有没关闭的服务器、子进程或定时器）`; }
    else if (r.drainFailed) { s.status = 'fail'; s.skipReason = `进程组清理未完成，仍有存活进程未退出（PID: ${(r.remainingPids ?? []).join(', ') || 'unknown'}）`; }
    else if (r.spawnError) { s.status = 'fail'; s.skipReason = `启动失败：${r.spawnError.message}`; }
    else if (r.noTests && (ctx.grep || ctx.skipGrep.length)) s.status = 'pass';   // 按名字筛选后这一组没有要跑的，不算失败
    else if (r.noTests) { s.status = 'fail'; s.skipReason = '有测试文件，但一个测试也没加载到（类要继承 unittest.TestCase，方法名以 test 开头）'; }
    else s.status = r.code === 0 ? 'pass' : 'fail';
    // 失败全是「声明了却没装」的依赖导致的：这是环境问题（exit 3），不是代码坏了
    s.missingDeps = s.status === 'fail' ? [...new Set(s.failures.map(f => missingDependency(f, s.kind, ctx.deps)).filter(Boolean))] : [];
    if (s.missingDeps.length && s.failures.every(f => missingDependency(f, s.kind, ctx.deps))) {
      s.status = 'env';
      s.skipReason = s.kind === 'node'
        ? `缺 npm 依赖 ${s.missingDeps.join('、')}：在仓库根目录运行 npm ci（按 package-lock.json 安装）`
        : `Python 解释器 ${ctx.python()?.label}（${ctx.python()?.version}）缺 ${s.missingDeps.join('、')}：运行 beiming setup，或 <python> -m pip install -r requirements.txt；也可以用 BEIMING_PYTHON / BEIMING_PY / PYTHON 指向已经装好 requirements 的解释器`;
    }
    if (r.drainFailed) warnings.push(`${s.id} 结束后进程组清理未完成，仍有存活进程未退出（PID: ${(r.remainingPids ?? []).join(', ') || 'unknown'}）`);
    else if (r.leaked) warnings.push(`${s.id} 结束后进程组里还有残留进程（已强制结束）：检查测试里启动的浏览器、服务器、子进程有没有关闭`);
    if (s.status !== 'pass' && opts.bail) stop = true;
  };
  const runOne = async s => {
    if (s.status !== 'pending') return;
    if (stop) { s.status = 'not-run'; return; }
    s.status = 'running';
    // 串行名单里的文件留到全部并发部分结束之后再跑（见 isSerialTest）
    const serialText = f => { try { return isSerialTest(fs.readFileSync(path.join(ctx.root, f), 'utf8'), s.kind); } catch { return false; } };
    s.serialFiles = s.files.filter(serialText);
    const files = s.files.filter(f => !s.serialFiles.includes(f));
    if (!files.length) return;
    const part = { ...s, files };
    const pyWorkers = s.kind === 'python' ? pyWorkersFor(part, { parallel: ctx.parallel, pyWorkers: ctx.pyWorkers }) : 1;
    process.stderr.write(`\n▶ ${s.domain}（${s.kind === 'node' ? 'Node' : 'Python'}，${files.length} 个文件${pyWorkers > 1 ? `，${pyWorkers} 进程并发` : ''}${s.serialFiles.length ? `；另有 ${s.serialFiles.length} 个留到最后的串行阶段` : ''}）\n`);
    const r = s.kind === 'node' ? await runNodeSuite(part, ctx) : await runPythonSuite(part, ctx);
    if (interrupted) return;
    s.partial = r;
    settle(s, r);
  };
  const lanes = opts.parallel ? [suites.filter(s => s.kind === 'python'), suites.filter(s => s.kind !== 'python')] : [suites];
  await Promise.all(lanes.map(async lane => { for (const s of lane) await runOne(s); }));
  // 串行阶段：两条流水线的并发部分全部结束之后，按域依次单独跑串行名单里的文件，此时没有别的测试在抢处理器
  for (const s of suites) {
    if (interrupted) break;
    if (!s.serialFiles?.length) continue;
    if (stop) {
      if (s.partial) warnings.push(`${s.id} 的串行阶段（${s.serialFiles.length} 个文件）因 --bail 未运行`);
      else s.status = 'not-run';
      continue;
    }
    process.stderr.write(`\n▶ ${s.domain} 串行阶段（${s.kind === 'node' ? 'Node' : 'Python'}，${s.serialFiles.length} 个文件，不与其他测试同时跑）\n`);
    const part = { ...s, files: s.serialFiles };
    const r = s.kind === 'node' ? await runNodeSuite(part, ctx, { serial: true }) : await runPythonSuite(part, { ...ctx, parallel: false, pyWorkers: 1 });
    if (interrupted) break;
    settle(s, s.partial ? { ...mergeResults(s.partial, r), leaked: r.leaked } : r);   // 并发部分的残留进程已经告警过
  }
  if (interrupted) return EXIT.SIGINT;


  // 汇总与退出码
  const summary = summarize(suites, started);
  const timedOut = suites.filter(s => s.status === 'timeout'), failed = suites.filter(s => s.status === 'fail');
  const envBad = suites.filter(s => s.status === 'env');
  const skipped = suites.filter(s => s.status === 'skip');
  for (const s of skipped) warnings.push(`${s.id} 已跳过：${s.skipReason}`);
  const exitCode = envBad.length ? EXIT.ENV : timedOut.length ? EXIT.TIMEOUT : failed.length ? EXIT.FAIL : EXIT.OK;
  const error = exitCode === EXIT.OK ? null
    : new CliError(exitCode, envBad.length ? 'DEPS_MISSING' : timedOut.length ? 'TIMEOUT' : 'TESTS_FAILED',
      [...envBad.map(s => `${s.id} 缺依赖 ${s.missingDeps.join('、')}`), ...timedOut.map(s => `${s.id} 超时`),
        ...failed.map(s => `${s.id} 有 ${s.counts?.fail || 0} 项失败${s.skipReason ? `（${s.skipReason}）` : ''}`)].join('；'),
      envBad.length ? envBad[0].skipReason
        : '看上面 stderr 里 ✖ 开头的测试；单独重跑：node tools/run-tests.mjs --only <域> --grep <测试名>');

  printHuman(suites, summary, opts);
  reportActions(suites, summary, root);
  return finish(exitCode, { summary, suites: suites.map(view) }, error);
}

function summarize(suites, started) {
  const sum = { suites: suites.length, ran: 0, skippedSuites: 0, tests: 0, pass: 0, fail: 0, skipped: 0, todo: 0, durationMs: Date.now() - started };
  for (const s of suites) {
    if (s.status === 'skip') sum.skippedSuites++;
    if (s.counts) { sum.ran++; for (const k of ['tests', 'pass', 'fail', 'skipped', 'todo']) sum[k] += s.counts[k] || 0; }
  }
  return sum;
}

export function table(head, rows) {
  const w = head.map((h, i) => Math.max(dw(h), ...rows.map(r => dw(r[i] ?? ''))));
  return [head, ...rows].map(r => '  ' + r.map((c, i) => (i === r.length - 1 ? c : pad(c ?? '', w[i]))).join('  ')).join('\n');
}

const STATUS = { pass: '通过', fail: '失败', env: '缺依赖', skip: '跳过', timeout: '超时', 'not-run': '未运行', pending: '未运行' };
function printHuman(suites, sum, opts) {
  const rows = suites.map(s => [s.domain, s.kind === 'node' ? 'Node' : 'Python', STATUS[s.status] || s.status,
    String(s.counts?.tests ?? '-'), String(s.counts?.pass ?? '-'), String(s.counts?.fail ?? '-'), String(s.counts?.skipped ?? '-'),
    s.durationMs ? fmtSec(s.durationMs) : '-']);
  const out = [`\n测试汇总（tools/run-tests.mjs）`, table(['域', '类型', '结果', '测试', '通过', '失败', '跳过', '用时'], rows)];
  for (const s of suites) {
    if (s.skipReason && s.status !== 'pass') out.push(`  · ${s.id}：${s.skipReason}`);
    for (const f of (s.failures || []).slice(0, 10)) out.push(`  ✗ ${s.id}  ${f.name}${f.location ? `  (${f.location})` : ''}${f.message ? `\n      ${f.message}` : ''}`);
  }
  const bad = suites.filter(s => ['fail', 'timeout', 'env'].includes(s.status)).length;
  out.push(bad ? `✗ ${bad} 组未通过（${sum.tests} 项测试，失败 ${sum.fail}），用时 ${fmtSec(sum.durationMs)}`
    : `✓ ${sum.ran} 组全部通过（${sum.tests} 项测试${sum.skipped ? `，其中 ${sum.skipped} 项跳过` : ''}${sum.skippedSuites ? `；${sum.skippedSuites} 组因环境跳过` : ''}），用时 ${fmtSec(sum.durationMs)}`);
  (opts.json ? process.stderr : process.stdout).write(out.join('\n') + '\n');
}

function reportActions(suites, sum, root) {
  if (!inActions()) return;
  for (const s of suites) {
    if (s.status === 'timeout') annotate('error', s.skipReason, { title: `测试超时：${s.id}` });
    if (s.status === 'skip') annotate('notice', s.skipReason, { title: `测试组跳过：${s.id}` });
    if (s.status === 'env') { annotate('error', s.skipReason, { title: `环境缺依赖：${s.id}` }); continue; }
    for (const f of s.failures || []) {
      const m = f.location && /^(.*):(\d+):(\d+)$/.exec(f.location);
      const file = m ? path.relative(root, m[1]).split(path.sep).join('/') : undefined;
      annotate('error', f.message || f.name, { title: `测试失败：${f.name}`, file, line: m?.[2], col: m?.[3] });
    }
  }
  const rows = suites.map(s => `| ${mdCell(s.domain)} | ${s.kind} | ${STATUS[s.status] || s.status} | ${s.counts?.tests ?? '-'} | ${s.counts?.fail ?? '-'} | ${s.counts?.skipped ?? '-'} | ${s.durationMs ? fmtSec(s.durationMs) : '-'} | ${mdCell(s.skipReason || '')} |`);
  stepSummary([`### 测试（run-tests）：${sum.fail || suites.some(s => ['timeout', 'env', 'fail'].includes(s.status)) ? '未通过' : '通过'}`, '',
    '| 域 | 类型 | 结果 | 测试 | 失败 | 跳过 | 用时 | 说明 |', '|---|---|---|---|---|---|---|---|', ...rows, ''].join('\n'));
}

if (isMain(import.meta.url)) process.exitCode = await main();
