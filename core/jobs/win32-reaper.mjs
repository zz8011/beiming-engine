// 北冥引擎 · Windows 作业收尾收割器（仅处理快照中能从作业根追溯、创建时间可核验的后代）。
// 每个宿主在独占临时目录里编译并预热收割器，编译不可用时由调用方走系统后备路径。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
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
  const int ERROR_ACCESS_DENIED = 5;
  const int ERROR_INVALID_PARAMETER = 87;
  const uint STILL_ACTIVE = 259;
  const int SystemProcessInformation = 5;
  const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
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
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")] static extern uint GetCurrentProcessId();
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int size, out int needed);

  static Dictionary<uint, uint> SnapshotOnce() {
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == InvalidHandle || snap == IntPtr.Zero) return null;
    Dictionary<uint, uint> parents = new Dictionary<uint, uint>();
    try {
      PROCESSENTRY32W entry = new PROCESSENTRY32W();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (!Process32FirstW(snap, ref entry)) return null;
      do { parents[entry.th32ProcessID] = entry.th32ParentProcessID; } while (Process32NextW(snap, ref entry));
    } finally {
      CloseHandle(snap);
    }
    if (parents.Count == 0 || !parents.ContainsKey(GetCurrentProcessId())) return null;
    return parents;
  }

  static Dictionary<uint, uint> Snapshot() {
    for (int attempt = 0; attempt < 3; attempt++) {
      Dictionary<uint, uint> parents = SnapshotOnce();
      if (parents != null) return parents;
    }
    return null;
  }

  static Dictionary<uint, long> SnapshotSysCreationTimes() {
    long selfCreation, selfExit, selfKernel, selfUser;
    if (!GetProcessTimes(GetCurrentProcess(), out selfCreation, out selfExit, out selfKernel, out selfUser)) return null;
    int size = 256 * 1024;
    IntPtr buf = IntPtr.Zero;
    try {
      for (int attempt = 0; attempt < 8; attempt++) {
        buf = Marshal.AllocHGlobal(size);
        int needed;
        int status = NtQuerySystemInformation(SystemProcessInformation, buf, size, out needed);
        if (status == 0) {
          Dictionary<uint, long> times = new Dictionary<uint, long>();
          int pidOffset = IntPtr.Size == 8 ? 80 : 68;
          int offset = 0;
          while (offset >= 0 && offset + pidOffset + IntPtr.Size <= size) {
            int next = Marshal.ReadInt32(buf, offset);
            long pidVal = Marshal.ReadIntPtr(buf, offset + pidOffset).ToInt64();
            if (pidVal >= 0 && pidVal <= uint.MaxValue) {
              times[(uint)pidVal] = Marshal.ReadInt64(buf, offset + 32);
            }
            if (next <= 0 || next > size - offset) break;
            offset += next;
          }
          long verifiedSelf;
          if (!times.TryGetValue(GetCurrentProcessId(), out verifiedSelf) || verifiedSelf != selfCreation) return null;
          return times;
        }
        Marshal.FreeHGlobal(buf);
        buf = IntPtr.Zero;
        if (status != STATUS_INFO_LENGTH_MISMATCH) return null;
        int nextSize = needed > size ? needed + 65536 : size * 2;
        if (nextSize <= size || nextSize > 64 * 1024 * 1024) return null;
        size = nextSize;
      }
      return null;
    } finally {
      if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
    }
  }

  static bool IsOutOfWindow(uint ppid, long creation, long cutoff, Dictionary<uint, long> deadline, Dictionary<uint, long> created) {
    long parentDeadline, parentCreation;
    return (cutoff >= 0 && creation < cutoff)
      || (deadline.TryGetValue(ppid, out parentDeadline) && creation > parentDeadline)
      || (created.TryGetValue(ppid, out parentCreation) && creation < parentCreation);
  }

  static long ToFileTime(long unixMs) {
    return unixMs <= 0 ? -1 : (unixMs + UnixEpochFileTimeMs) * 10000L;
  }

  // 用法：reaper <rootPid> <protectPid> <cutoffUnixMs> [rootExitUnixMs]
  // 退出码：0 收割完成；2 参数错；3 拍不到有效进程表；4 存在未确认终止的目标后代。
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
    if (rootExit >= 0) deadline[root] = rootExit + 9999L;
    Dictionary<uint, IntPtr> held = new Dictionary<uint, IntPtr>();
    bool failed = false;
    try {
      for (int pass = 0; pass < 4; pass++) {
        Dictionary<uint, uint> parents = Snapshot();
        if (parents == null) return 3;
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
        Dictionary<uint, long> sysTimes = null;
        bool sysQueried = false;
        bool grew = true;
        while (grew) {
          grew = false;
          foreach (KeyValuePair<uint, uint> item in parents) {
            uint pid = item.Key, ppid = item.Value;
            if (!seen.ContainsKey(ppid) || seen.ContainsKey(pid) || protect.ContainsKey(pid)) continue;
            // 先按只读最小权限核验创建时间归属，避免对进程号复用命中的系统/高权限无关进程提前请求 PROCESS_TERMINATE 触发 ERROR_ACCESS_DENIED。
            IntPtr queryHandle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (queryHandle == IntPtr.Zero) {
              int err = Marshal.GetLastWin32Error();
              if (err == ERROR_INVALID_PARAMETER) continue;
              if (err == ERROR_ACCESS_DENIED) {
                if (!sysQueried) {
                  sysTimes = SnapshotSysCreationTimes();
                  sysQueried = true;
                }
                long sysCreation;
                if (sysTimes != null && sysTimes.TryGetValue(pid, out sysCreation) && sysCreation > 0
                    && IsOutOfWindow(ppid, sysCreation, cutoff, deadline, created)) {
                  continue;
                }
              }
              failed = true;
              continue;
            }
            long creation, exit, kernel, user;
            if (!GetProcessTimes(queryHandle, out creation, out exit, out kernel, out user)) {
              uint exitCode;
              if (!GetExitCodeProcess(queryHandle, out exitCode) || exitCode == STILL_ACTIVE) failed = true;
              CloseHandle(queryHandle);
              continue;
            }
            if (IsOutOfWindow(ppid, creation, cutoff, deadline, created)) {
              CloseHandle(queryHandle);
              continue;
            }
            uint qExitCode;
            if (GetExitCodeProcess(queryHandle, out qExitCode) && qExitCode != STILL_ACTIVE) {
              seen[pid] = true;
              created[pid] = creation;
              if (exit > 0) deadline[pid] = exit;
              grew = true;
              CloseHandle(queryHandle);
              continue;
            }
            IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
            if (handle == IntPtr.Zero) {
              int err = Marshal.GetLastWin32Error();
              uint exitCode;
              if (err != ERROR_INVALID_PARAMETER && (!GetExitCodeProcess(queryHandle, out exitCode) || exitCode == STILL_ACTIVE)) {
                failed = true;
              } else {
                long dummyC, exitNow, dummyK, dummyU;
                seen[pid] = true;
                created[pid] = creation;
                if (GetProcessTimes(queryHandle, out dummyC, out exitNow, out dummyK, out dummyU) && exitNow > 0) deadline[pid] = exitNow;
                grew = true;
              }
              CloseHandle(queryHandle);
              continue;
            }
            CloseHandle(queryHandle);
            long creation2, exit2, kernel2, user2;
            if (!GetProcessTimes(handle, out creation2, out exit2, out kernel2, out user2)) {
              uint exitCode;
              if (!GetExitCodeProcess(handle, out exitCode) || exitCode == STILL_ACTIVE) failed = true;
              CloseHandle(handle);
              continue;
            }
            if (creation2 != creation) {
              CloseHandle(handle);
              continue;
            }
            held.Add(pid, handle);
            seen[pid] = true;
            created[pid] = creation;
            fresh.Add(pid);
            grew = true;
          }
        }
        if (fresh.Count == 0) break;
        foreach (uint pid in fresh) {
          if (!TerminateProcess(held[pid], 1)) {
            uint exitCode;
            if (!GetExitCodeProcess(held[pid], out exitCode) || exitCode == STILL_ACTIVE) failed = true;
          }
        }
        foreach (uint pid in fresh) {
          long creation, exit, kernel, user;
          if (WaitForSingleObject(held[pid], 1000) == 0) {
            if (GetProcessTimes(held[pid], out creation, out exit, out kernel, out user)) deadline[pid] = exit;
          } else {
            failed = true;
          }
        }
      }
    } finally {
      foreach (IntPtr handle in held.Values) CloseHandle(handle);
    }
    return failed ? 4 : 0;
  }
}
`;

const sourceHash = createHash('sha256').update(WIN32_REAPER_SOURCE).digest('hex').slice(0, 16);
const compileTimeoutMs = 30_000;
const runTimeoutMs = 5_000;
const coldWaitMs = 3_000;
const retryDelayMs = 5_000;

let cacheName = `beiming-win32-reaper-${randomUUID()}`;

/** 本宿主独占的缓存路径。 */
export function win32ReaperCachePath(tmpRoot = os.tmpdir()) {
  return path.join(tmpRoot, cacheName, `reaper-${sourceHash}.exe`);
}

/** Windows 自带 .NET Framework 4 编译器的候选路径（先 64 位后 32 位）。 */
export function win32CscCandidates(env = {}) {
  const safeEnv = env ?? {};
  const root = safeEnv.SystemRoot || safeEnv.windir || 'C:\\Windows';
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

function exeDigest(file) {
  try {
    if (!fs.lstatSync(path.dirname(file)).isDirectory()) return null;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size) return null;
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch { return null; }
}

function discardFile(file) {
  try { fs.unlinkSync(file); } catch { /* 临时文件可能尚被系统占用。 */ }
}

const compiled = new Set();
function discardBuild(target) {
  const dir = path.dirname(target);
  try {
    if (fs.lstatSync(dir).isDirectory()) {
      discardFile(`${target}.cs`);
      discardFile(target);
      fs.rmdirSync(dir);
    }
    compiled.delete(target);
  } catch (error) {
    if (error.code === 'ENOENT') compiled.delete(target);
  }
}

let cache = null, building = null, retryAt = 0;
async function buildWin32Reaper(env = {}) {
  const csc = win32CscCandidates(env).find((file) => fs.existsSync(file));
  if (!csc) return null;
  cacheName = `beiming-win32-reaper-${randomUUID()}`;
  const target = win32ReaperCachePath(), src = `${target}.cs`;
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  compiled.add(target);
  try {
    fs.writeFileSync(src, WIN32_REAPER_SOURCE, { flag: 'wx' });
    const code = await runProcess(csc, ['/nologo', '/noconfig', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${target}`, src], compileTimeoutMs);
    const digest = code === 0 && exeDigest(target);
    if (!digest || !await warmUp(target)) return null;
    cache = { target, digest };
    return target;
  } finally {
    if (cache?.target === target) discardFile(src);
    else discardBuild(target);
  }
}

if (process.platform === 'win32') process.once('exit', () => { for (const target of compiled) discardBuild(target); });

/** 并发作业共享一次编译，成功的产物按本进程记录的摘要复用。 */
export function ensureWin32Reaper({ env } = {}) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (building) return building;
  if (Date.now() < retryAt) return Promise.resolve(null);
  if (cache && exeDigest(cache.target) === cache.digest) return Promise.resolve(cache.target);
  for (const target of compiled) discardBuild(target);
  cache = null;
  if (compiled.size) {
    retryAt = Date.now() + retryDelayMs;
    return Promise.resolve(null);
  }
  building = buildWin32Reaper(env).catch(() => null).then(exe => {
    if (!exe) retryAt = Date.now() + retryDelayMs;
    return exe;
  }).finally(() => { building = null; });
  return building;
}

/** 冷编译可在后台完成，作业收尾只短暂等待预热。 */
export async function runWin32Reaper(options) {
  if (!Number.isInteger(options?.rootPid) || options.rootPid <= 4) return true;
  let timer;
  try {
    const exe = await Promise.race([ensureWin32Reaper({ env: options?.env }), new Promise(resolve => { timer = setTimeout(resolve, coldWaitMs, null); })]);
    if (!exe) return false;
    const ok = (await runProcess(exe, win32ReaperArgs(options), runTimeoutMs)) === 0;
    if (!ok && cache?.target === exe) {
      retryAt = Date.now() + retryDelayMs;
      if (exeDigest(exe) !== cache.digest) {
        discardBuild(exe);
        cache = null;
      }
    }
    return ok;
  } finally { clearTimeout(timer); }
}

// 旧路径：冷启 PowerShell 用 Get-CimInstance 按父进程链与创建时间收残留后代。只在收割器不可用时兜底。
function reapWin32OrphansPowerShell(rootPid, spawnedAtMs, rootExitedAtMs) {
  const cutoffMs = Math.max(0, Math.trunc(spawnedAtMs));
  const rootExit = Number.isFinite(rootExitedAtMs) && rootExitedAtMs > 0
    ? `[DateTimeOffset]::FromUnixTimeMilliseconds(${Math.trunc(rootExitedAtMs)}).UtcDateTime.AddTicks(9999)` : '$null';
  const script = [
    `$root = ${rootPid};`,
    `$self = ${process.pid};`,
    `$cutoff = [DateTimeOffset]::FromUnixTimeMilliseconds(${cutoffMs}).UtcDateTime;`,
    `$rootExit = ${rootExit};`,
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
    '$createdByPid = @{};',
    '$targets = [System.Collections.Generic.List[int]]::new();',
    '$grew = $true;',
    'while ($grew) {',
    '  $grew = $false;',
    '  foreach ($p in $all) {',
    '    $cid = [int]$p.ProcessId; $ppid = [int]$p.ParentProcessId;',
    '    if ($seen.Contains($ppid) -and -not $seen.Contains($cid) -and -not $protect.Contains($cid)) {',
    '      if ($null -eq $p.CreationDate) { continue }',
    '      $created = $p.CreationDate.ToUniversalTime();',
    '      if ($ppid -eq $root -and $null -ne $rootExit -and $created -gt $rootExit) { continue }',
    '      if ($createdByPid.ContainsKey($ppid) -and $created -lt $createdByPid[$ppid]) { continue }',
    '      if ($created -ge $cutoff) {',
    '        $createdByPid[$cid] = $created;',
    '        [void]$seen.Add($cid); $targets.Add($cid); $grew = $true;',
    '      }',
    '    }',
    '  }',
    '}',
    'foreach ($t in $targets) { try {',
    '  $proc = Get-Process -Id $t -ErrorAction Stop;',
    '  try { [void]$proc.Handle; $delta = $proc.StartTime.ToUniversalTime().Ticks - $byPid[$t].CreationDate.ToUniversalTime().Ticks;',
    '    if ($delta -ge 0 -and $delta -lt 10) { $proc.Kill(); [void]$proc.WaitForExit(1000) }',
    '  } finally { $proc.Dispose() }',
    '} catch {} }',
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
export async function reapWin32Orphans(rootPid, spawnedAtMs, rootExitedAtMs = null, options = {}) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return;
  if (await runWin32Reaper({ rootPid, spawnedAtMs, rootExitedAtMs, env: options?.env })) return;
  await reapWin32OrphansPowerShell(rootPid, spawnedAtMs, rootExitedAtMs);
}
