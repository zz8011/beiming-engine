// 北冥引擎 · Python 解释器解析与统一子进程环境（Foundation 层，仅 Node 标准库，0 外部依赖）。
//
// 查找顺序（第一个能运行的就用；显式指定的变量或本地 .venv 指向坏解释器时直接报错，不悄悄换下一个）：
//   1. BEIMING_PYTHON   正式名
//   2. BEIMING_PY       别名（C 路线 build.mjs 沿用）
//   3. PYTHON           旧写法（sh 入口、B 路线 prepare 沿用；node-gyp 也读它，所以排在仓库专用名之后）
//   4. <仓库>/.venv     beiming setup 建的虚拟环境（POSIX: .venv/bin/python；Windows: .venv\Scripts\python.exe）；
//                       若在 git 关联工作树（worktree）且本目录无 .venv，继承主工作树的 .venv
//   5. python3 → python → py -3.12 → py -3（系统解释器，多半缺依赖，doctor 会指出）
//
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildChildEnv } from './config.mjs';
import { SubprocessError, runSubprocess } from './proc.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function venvPython(venvDir, platform = process.platform) {
  return platform === 'win32' ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python');
}

function samePath(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); }
}

/** 若 root 是 git 关联工作树（worktree），返回主工作树根目录；否则返回 null（子模块与裸仓不误继承）。 */
export function mainWorktreeRoot(root = ROOT) {
  const dotGit = path.join(root, '.git');
  let st;
  try { st = fs.lstatSync(dotGit); } catch { return null; }
  if (!st.isFile()) return null;
  let content;
  try { content = fs.readFileSync(dotGit, 'utf8'); } catch { return null; }
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!m) return null;
  const gitdir = path.resolve(root, m[1]);
  let commonRel;
  try { commonRel = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim(); } catch { return null; }
  if (!commonRel) return null;
  const commonGit = path.resolve(gitdir, commonRel);
  if (path.basename(commonGit) !== '.git') return null;
  const mainRoot = path.dirname(commonGit);
  return samePath(mainRoot, root) ? null : mainRoot;
}

/** 返回仓库虚拟环境目录 `{ dir, inherited }`（本地 .venv 优先，否则主工作树 .venv）或 null。 */
export function repoVenvDir(root = ROOT) {
  const direct = path.join(root, '.venv');
  // 用 lstatSync 区分「本地 .venv 缺失」与「断开的符号链接」：断开软链按本地坏环境 fail-closed，不静默回退主工作树
  if (fs.lstatSync(direct, { throwIfNoEntry: false })) return { dir: direct, inherited: false };
  const mainRoot = mainWorktreeRoot(root);
  if (mainRoot) {
    const shared = path.join(mainRoot, '.venv');
    if (fs.existsSync(shared)) return { dir: shared, inherited: true };
  }
  return null;
}

/** 在 PATH 中查找可执行文件（Windows 按 PATHEXT 补扩展名），找不到返回 null。 */
export function whichExecutable(name, { env = buildChildEnv(), platform = process.platform } = {}) {
  if (!name) return null;
  const isWin = platform === 'win32';
  const exts = isWin
    ? ['', ...(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase())]
    : [''];
  const hasDir = name.includes('/') || (isWin && name.includes('\\'));
  const pathVal = env.PATH || env.Path || '';
  const dirs = hasDir ? [name] : pathVal.split(isWin ? ';' : ':').filter(Boolean).map(d => path.join(d, name));
  for (const base of dirs) {
    for (const ext of (isWin && !path.extname(base) ? exts : [''])) {
      const p = base + ext;
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch { /* 下一个 */ }
    }
  }
  return null;
}

/** 按顺序列出 Python 候选 `[{ source, cmd, args, explicit }]`。 */
export function candidates({ env = buildChildEnv(), root = ROOT, platform = process.platform } = {}) {
  const list = [];
  for (const name of ['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON']) {
    const v = (env[name] || '').trim();
    if (v) list.push({ source: name, cmd: v, args: [], explicit: true });
  }
  const venv = repoVenvDir(root);
  if (venv) list.push({ source: '.venv', cmd: venvPython(venv.dir, platform), args: [], explicit: !venv.inherited });
  list.push({ source: 'python3', cmd: 'python3', args: [], explicit: false });
  list.push({ source: 'python', cmd: 'python', args: [], explicit: false });
  if (platform === 'win32') {
    list.push({ source: 'py -3.12', cmd: 'py', args: ['-3.12'], explicit: false });
    list.push({ source: 'py -3', cmd: 'py', args: ['-3'], explicit: false });
  }
  return list;
}

const PROBE = [
  'import json, sys, platform',
  'print(json.dumps({"v": list(sys.version_info[:3]), "exe": sys.executable, "prefix": sys.prefix, "base": sys.base_prefix,',
  ' "platform": sys.platform, "machine": platform.machine(), "system": platform.system(), "impl": sys.implementation.name,',
  ' "os_name": __import__("os").name, "python_full_version": platform.python_version()}))',
].join('\n');

/** 运行一次解释器取版本与路径信息；永不抛错，失败返回 `{ ok: false, error }`。 */
export async function probePython(cmd, args = [], { env = buildChildEnv(), timeout = 15_000 } = {}) {
  // 名字（如 python3）先在 PATH 里解析成完整路径：Windows 上 spawn 不会替我们补 .exe 以外的扩展名
  const resolved = (cmd.includes('/') || cmd.includes('\\')) ? cmd : whichExecutable(cmd, { env });
  if (!resolved) return { ok: false, error: `PATH 里没有 ${cmd}` };
  if (!fs.existsSync(resolved)) return { ok: false, error: `文件不存在：${resolved}` };
  let r;
  try {
    r = await runSubprocess(resolved, [...args, '-c', PROBE], {
      env: buildChildEnv({ PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, env),
      timeoutMs: timeout,
    });
  } catch (err) {
    if (err instanceof SubprocessError && err.code === 'PROC_TIMEOUT') {
      return { ok: false, error: `${resolved} 在 ${timeout / 1000} 秒内没有响应` };
    }
    return { ok: false, error: `无法启动 ${resolved}：${err?.cause?.code || err?.code || err?.message || String(err)}` };
  }
  if (r.exitCode !== 0) {
    return {
      ok: false,
      error: `${resolved} 退出码 ${r.exitCode}${r.stderr.trim() ? `：${r.stderr.trim().split('\n').pop()}` : '（Windows 上常见于应用商店的 python 占位程序）'}`,
    };
  }
  try {
    const j = JSON.parse(r.stdout.trim().split('\n').pop());
    return {
      ok: true, path: resolved, version: j.v, executable: j.exe, prefix: j.prefix, basePrefix: j.base,
      platform: j.platform, machine: j.machine, system: j.system, implementation: j.impl,
      osName: j.os_name, fullVersion: j.python_full_version,
    };
  } catch {
    return { ok: false, error: `${resolved} 的输出看不懂：${r.stdout.slice(0, 200)}` };
  }
}

const cache = new Map();

/** 按仓库统一顺序解析可用 Python；显式指定或本地 .venv 坏了直接报错不回退。 */
export async function resolvePython({ env = buildChildEnv(), root = ROOT, platform = process.platform, probe = probePython, want = null } = {}) {
  const key = JSON.stringify([root, platform, env.BEIMING_PYTHON, env.BEIMING_PY, env.PYTHON, env.PATH ?? env.Path, want]);
  if (probe === probePython && cache.has(key)) return cache.get(key);
  const tried = [];
  let result = null;
  for (const c of candidates({ env, root, platform })) {
    const p = await probe(c.cmd, c.args, { env });
    tried.push({ source: c.source, cmd: [c.cmd, ...c.args].join(' '), ok: p.ok, error: p.ok ? null : p.error });
    if (p.ok) {
      result = { ok: true, cmd: p.path || c.cmd, args: c.args, source: c.source, ...p, versionString: p.version.join('.'), tried };
      break;
    }
    if (c.explicit) {
      const venvHint = c.source === '.venv'
        ? '仓库里的 .venv 坏了（常见原因：建它的 Python 被删或升级）。删掉 .venv 后重跑 beiming setup'
        : `${c.source} 指向的解释器不可用：改成能运行的 Python ${want || '3.12'} 的完整路径，或取消这个变量（让工具用 .venv）`;
      result = { ok: false, source: c.source, tried, error: `${c.source}=${c.cmd} 无法使用：${p.error}`, hint: venvHint };
      break;
    }
  }
  if (!result) {
    result = {
      ok: false,
      tried,
      error: '没有找到可用的 Python 解释器',
      hint: '在仓库根目录运行 beiming setup（会用 uv 或 Python 3.12 建 .venv）；只想指定已有解释器时设 BEIMING_PYTHON=<完整路径>',
    };
  }
  if (probe === probePython) cache.set(key, result);
  return result;
}

/** 构造 Python 子进程环境：固定 UTF-8 输出，PYTHONPATH 前置仓库根且不重复。 */
export function pythonEnv(base = buildChildEnv(), { root = ROOT } = {}) {
  const sep = path.delimiter;
  const prev = base.PYTHONPATH ? base.PYTHONPATH.split(sep).filter(p => p && path.resolve(p) !== root) : [];
  return { ...base, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONPATH: [root, ...prev].join(sep) };
}
