// Windows 进程树收割器：主进程正常退出后，按父进程号链与创建时间收掉残留后代（含已退出中间父进程留下的孤儿）。
// 旧做法每次收尾都冷启 powershell.exe 并跑 Get-CimInstance Win32_Process，GitHub Actions 上单次 3.5–5 秒。
// 这里改为：首次用到时用系统自带的 .NET Framework csc.exe 把下方 C# 源码编译成小程序，缓存在当前用户临时目录
// （文件名带源码哈希，源码一改自动重编），之后每次收尾只起这个小程序：CreateToolhelp32Snapshot 拍进程表、
// GetProcessTimes 核创建时间、TerminateProcess 收割，几十毫秒完成。仓库里不放任何预编译二进制文件。
// 编译不可用（没有 csc.exe、编译失败或超时）时返回 null，由调用方退回旧的 PowerShell 路径，语义不变。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { clearTimeout, setTimeout } from 'node:timers';

/** 收割器 C# 源码（C# 5 语法，兼容 Windows 自带的 .NET Framework 4 csc.exe）。 */
export const WIN32_REAPER_SOURCE = String.raw`using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

static class BeimingWin32Reaper {
  const uint TH32CS_SNAPPROCESS = 0x2;
  const uint PROCESS_TERMINATE = 0x1;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint SYNCHRONIZE = 0x100000;
  const long UnixEpochFileTimeMs = 11644473600000L;
  static readonly IntPtr InvalidHandle = new IntPtr(-1);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32W {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W entry);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll")] static extern void GetSystemTimeAsFileTime(out long now);

  static Dictionary<uint, uint> Snapshot() {
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == InvalidHandle || snap == IntPtr.Zero) return null;
    Dictionary<uint, uint> parents = new Dictionary<uint, uint>();
    try {
      PROCESSENTRY32W entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32FirstW(snap, ref entry)) {
        do { parents[entry.th32ProcessID] = entry.th32ParentProcessID; } while (Process32NextW(snap, ref entry));
      }
    } finally {
      CloseHandle(snap);
    }
    return parents;
  }

  // 返回创建时间（FILETIME 刻度）；打不开或查不到返回 -1。
  static long CreationOf(uint pid) {
    IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (handle == IntPtr.Zero) return -1;
    try {
      long creation, exit, kernel, user;
      return GetProcessTimes(handle, out creation, out exit, out kernel, out user) ? creation : -1;
    } finally {
      CloseHandle(handle);
    }
  }

  static long ToFileTime(long unixMs) {
    return unixMs <= 0 ? -1 : (unixMs + UnixEpochFileTimeMs) * 10000L;
  }

  // 用法：reaper <rootPid> <protectPid> <cutoffUnixMs> [rootExitUnixMs]
  // 退出码：0 收割完成；2 参数错；3 拍不到进程表。
  static int Main(string[] args) {
    uint root, keep;
    long cutoffMs, rootExitMs = 0;
    if (args.Length < 3 || args.Length > 4) return 2;
    if (!uint.TryParse(args[0], out root) || !uint.TryParse(args[1], out keep) || !long.TryParse(args[2], out cutoffMs)) return 2;
    if (args.Length == 4 && !long.TryParse(args[3], out rootExitMs)) return 2;
    if (root <= 4) return 2;
    long cutoff = ToFileTime(cutoffMs);
    long rootExit = ToFileTime(rootExitMs);
    Dictionary<uint, bool> seen = new Dictionary<uint, bool>();
    seen[root] = true;
    // created：已认定后代的创建时间；deadline：已认定进程的退出时刻上界（根进程退出时刻、本程序确认收割完成的时刻）。
    // 进程号退出后可被复用：晚于上界创建的“子进程”、或创建时间与登记不符的同号进程，都不再当作本作业的进程。
    Dictionary<uint, long> created = new Dictionary<uint, long>();
    Dictionary<uint, long> deadline = new Dictionary<uint, long>();
    if (rootExit >= 0) deadline[root] = rootExit;
    for (int pass = 0; pass < 4; pass++) {
      Dictionary<uint, uint> parents = Snapshot();
      if (parents == null) return 3;
      Dictionary<uint, bool> stale = new Dictionary<uint, bool>();
      foreach (KeyValuePair<uint, long> item in created) {
        if (item.Value < 0 || !parents.ContainsKey(item.Key)) continue;
        long now = CreationOf(item.Key);
        if (now >= 0 && now != item.Value) stale[item.Key] = true;
      }
      // 保护本程序、宿主进程及其祖先链，任何情况下都不收。
      Dictionary<uint, bool> protect = new Dictionary<uint, bool>();
      protect[0] = true;
      protect[4] = true;
      protect[GetCurrentProcessId()] = true;
      uint cur = keep;
      for (int i = 0; i < 64 && cur > 4 && !protect.ContainsKey(cur); i++) {
        protect[cur] = true;
        uint up;
        if (!parents.TryGetValue(cur, out up)) break;
        cur = up;
      }
      List<uint> fresh = new List<uint>();
      bool grew = true;
      while (grew) {
        grew = false;
        foreach (KeyValuePair<uint, uint> item in parents) {
          uint pid = item.Key, ppid = item.Value;
          if (!seen.ContainsKey(ppid) || stale.ContainsKey(ppid) || seen.ContainsKey(pid) || protect.ContainsKey(pid)) continue;
          long creation = CreationOf(pid);
          if (creation >= 0) {
            // 早于作业启动的进程不是本作业后代（父进程号被复用）。
            if (cutoff >= 0 && creation < cutoff) continue;
            // 父进程已退出：晚于其退出时刻创建的“子进程”只能属于复用了该进程号的无关进程。
            long parentDeadline;
            if (deadline.TryGetValue(ppid, out parentDeadline) && creation > parentDeadline) continue;
            // 子进程不可能早于父进程创建。
            long parentCreation;
            if (created.TryGetValue(ppid, out parentCreation) && parentCreation >= 0 && creation < parentCreation) continue;
          }
          seen[pid] = true;
          created[pid] = creation;
          fresh.Add(pid);
          grew = true;
        }
      }
      if (fresh.Count == 0) break;
      List<IntPtr> handles = new List<IntPtr>();
      List<uint> handlePids = new List<uint>();
      foreach (uint pid in fresh) {
        IntPtr handle = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
        if (handle == IntPtr.Zero) continue;
        TerminateProcess(handle, 1);
        handles.Add(handle);
        handlePids.Add(pid);
      }
      // 等这一批真正退出再拍下一轮，接住它们在被收割前刚派生的后代；确认已退出的记下退出时刻上界。
      for (int i = 0; i < handles.Count; i++) {
        uint waited = WaitForSingleObject(handles[i], 1000);
        if (waited == 0) {
          long now;
          GetSystemTimeAsFileTime(out now);
          deadline[handlePids[i]] = now;
        }
        CloseHandle(handles[i]);
      }
    }
    return 0;
  }
}
`;

const sourceHash = createHash('sha256').update(WIN32_REAPER_SOURCE).digest('hex').slice(0, 16);
const compileTimeoutMs = 30_000;
const runTimeoutMs = 5_000;

/** 缓存的收割器程序路径：放当前用户临时目录，文件名带源码哈希。 */
export function win32ReaperCachePath(tmpRoot = os.tmpdir()) {
  return path.join(tmpRoot, 'beiming-win32-reaper', `reaper-${sourceHash}.exe`);
}

/** Windows 自带 .NET Framework 4 编译器的候选路径（先 64 位后 32 位）。 */
export function win32CscCandidates(env = process.env) {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  return ['Framework64', 'Framework'].map((dir) => path.win32.join(root, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'));
}

/** 收割器命令行参数：根进程号、受保护的宿主进程号、作业启动前 5 秒的截止时刻、可选的根进程退出时刻。 */
export function win32ReaperArgs({ rootPid, protectPid = process.pid, spawnedAtMs, rootExitedAtMs = null }) {
  const cutoffMs = Math.max(0, Math.trunc(spawnedAtMs) - 5000);
  const args = [String(rootPid), String(protectPid), String(cutoffMs)];
  if (Number.isFinite(rootExitedAtMs) && rootExitedAtMs > 0) args.push(String(Math.trunc(rootExitedAtMs)));
  return args;
}

// 跑一个短命进程，得到退出码；起不来、出错或超时得到 null。
function runProcess(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve(code);
    };
    const guard = setTimeout(() => {
      try { child?.kill('SIGKILL'); } catch { /* 已退出 */ }
      done(null);
    }, timeoutMs);
    try {
      child = spawn(file, args, { stdio: 'ignore', windowsHide: true });
    } catch {
      done(null);
      return;
    }
    child.once('error', () => done(null));
    child.once('close', (code) => done(Number.isInteger(code) ? code : null));
  });
}

// 空参试跑一次（约定退出码 2）：既确认程序可用，也把新文件首次启动时安全软件扫描的耗时挪进预热，
// 与作业并行，而不是落在收尾路径上。
async function warmUp(file) {
  return (await runProcess(file, [], compileTimeoutMs)) === 2 ? file : null;
}

function usableExe(file) {
  try {
    return fs.statSync(file).size > 0;
  } catch {
    return false;
  }
}

async function buildWin32Reaper() {
  const target = win32ReaperCachePath();
  if (usableExe(target)) return warmUp(target);
  const csc = win32CscCandidates().find((file) => fs.existsSync(file));
  if (!csc) return null;
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  // 先编到唯一临时名再原子改名：多个宿主进程同时首编时互不覆盖，也不会读到半个文件。
  const stem = path.join(dir, `reaper-${sourceHash}-${randomUUID().replaceAll('-', '').slice(0, 12)}`);
  const src = `${stem}.cs`;
  const out = `${stem}.exe`;
  try {
    fs.writeFileSync(src, WIN32_REAPER_SOURCE);
    const code = await runProcess(csc, ['/nologo', '/noconfig', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${out}`, src], compileTimeoutMs);
    if (code !== 0 || !usableExe(out)) return null;
    try {
      fs.renameSync(out, target);
    } catch {
      // 别的宿主进程已抢先放好同一哈希的程序（正在运行时无法覆盖），直接用它。
      if (!usableExe(target)) return null;
    }
    return warmUp(target);
  } finally {
    fs.rmSync(src, { force: true });
    fs.rmSync(out, { force: true });
  }
}

let reaperPromise = null;

/**
 * 取得（必要时编译）Windows 收割器程序路径；非 Windows 或编译不可用时得到 null。
 * 同一宿主进程只编一次；可在作业启动时预先调用，让编译与作业并行，收尾时直接用。
 */
export function ensureWin32Reaper() {
  if (process.platform !== 'win32') return Promise.resolve(null);
  reaperPromise ??= buildWin32Reaper().catch(() => null);
  return reaperPromise;
}

/** 运行收割器；成功得到 true，程序不可用、出错或超时得到 false（调用方应退回旧路径）。 */
export async function runWin32Reaper(options) {
  if (!Number.isInteger(options?.rootPid) || options.rootPid <= 4) return true;
  const exe = await ensureWin32Reaper();
  if (!exe) return false;
  return (await runProcess(exe, win32ReaperArgs(options), runTimeoutMs)) === 0;
}

// 旧路径：冷启 PowerShell 用 Get-CimInstance 按父进程链与创建时间收残留后代。只在收割器不可用时兜底。
function reapWin32OrphansPowerShell(rootPid, spawnedAtMs) {
  const cutoffMs = Math.max(0, spawnedAtMs - 5000);
  const script = [
    `$root = ${rootPid};`,
    `$self = ${process.pid};`,
    `$cutoff = [DateTimeOffset]::FromUnixTimeMilliseconds(${cutoffMs}).UtcDateTime;`,
    '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate);',
    '$byPid = @{}; foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p };',
    '$protect = [System.Collections.Generic.HashSet[int]]::new();',
    '[void]$protect.Add($PID);',
    '$cur = $self;',
    'for ($i = 0; $i -lt 64 -and $cur -gt 0; $i++) {',
    '  if (-not $protect.Add($cur)) { break }',
    '  if ($byPid.ContainsKey($cur)) { $cur = [int]$byPid[$cur].ParentProcessId } else { break }',
    '}',
    '$seen = [System.Collections.Generic.HashSet[int]]::new(); [void]$seen.Add($root);',
    '$targets = [System.Collections.Generic.List[int]]::new();',
    '$grew = $true;',
    'while ($grew) {',
    '  $grew = $false;',
    '  foreach ($p in $all) {',
    '    $cid = [int]$p.ProcessId; $ppid = [int]$p.ParentProcessId;',
    '    if ($seen.Contains($ppid) -and -not $seen.Contains($cid) -and -not $protect.Contains($cid)) {',
    '      if ($null -eq $p.CreationDate -or $p.CreationDate.ToUniversalTime() -ge $cutoff) {',
    '        [void]$seen.Add($cid); $targets.Add($cid); $grew = $true;',
    '      }',
    '    }',
    '  }',
    '}',
    'foreach ($t in $targets) { try { $proc = Get-Process -Id $t -ErrorAction Stop; $proc.Kill(); [void]$proc.WaitForExit(1000) } catch {} }',
  ].join(' ');
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
    });
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve();
    };
    const guard = setTimeout(() => {
      try { ps.kill('SIGKILL'); } catch { /* 已退出 */ }
      done();
    }, 8000);
    ps.once('error', done);
    ps.once('close', done);
  });
}

/**
 * Windows 上主进程已先退出时 taskkill /PID 会因根进程不在而直接报错，按父进程链与创建时间补清残留后代。
 * 先用缓存编译的收割器（几十毫秒）；它不可用时才退回冷启 PowerShell 查 CIM 的旧路径。
 */
export async function reapWin32Orphans(rootPid, spawnedAtMs, rootExitedAtMs = null) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return;
  if (await runWin32Reaper({ rootPid, spawnedAtMs, rootExitedAtMs })) return;
  await reapWin32OrphansPowerShell(rootPid, spawnedAtMs);
}
