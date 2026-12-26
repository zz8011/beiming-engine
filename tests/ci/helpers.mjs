// tests/ci 的测试工具：在临时目录里搭一个小仓库（夹具在测试运行时生成，不入库，免得故意写坏的文件被 lint、语法检查扫到），
// 以及用子进程跑仓库里的命令并解析 --json 信封。不是测试文件（文件名不以 .test.mjs 结尾），run-tests 不会把它当测试跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePython } from '../../tools/run-tests.mjs';
import { fsRetryRm, fsRetryRmSync } from '../../core/foundation/atomic-fs.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const RUN_TESTS = path.join(REPO, 'tools/run-tests.mjs');
export const CHECK_ALL = path.join(REPO, 'tools/check-all.mjs');
export const WIN = process.platform === 'win32';

const WIN32_TRANSIENT_RM_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY']);
// Windows NTFS delete-pending / 防病毒扫描 / 刚退出子进程句柄释放的短瞬态退避（5 次重试，总等待 460ms <= 500ms）。
export const WIN32_RM_RETRY_DELAYS_MS = Object.freeze([20, 40, 80, 120, 200]);
// core 的同步原语不内置阻塞等待（INV-05），sleeper 由测试侧显式注入：这里只在测试清理路径上阻塞，
// 不进 core 生产事件循环，Atomics.wait 仅作时钟用。
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const defaultSleepSync = ms => { if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms); };

function clearReadonlyTree(target) {
  let st;
  try { st = fs.lstatSync(target); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try { fs.chmodSync(target, 0o777); } catch { /* 清理前尽力解除只读位，真正失败由 rmSync 决定 */ }
    let entries;
    try { entries = fs.readdirSync(target); } catch { return; }
    for (const name of entries) clearReadonlyTree(path.join(target, name));
    return;
  }
  try { fs.chmodSync(target, 0o666); } catch { /* 清理前尽力解除只读位，真正失败由 rmSync 决定 */ }
}

/** 清理临时目录：统一委托 core/foundation/atomic-fs.mjs 的 fsRetryRmSync（POSIX 严格零重试 fail-closed；win32 仅对 EPERM/EBUSY/ENOTEMPTY 有界退避并按需清只读位）。 */
export function removeTempDir(dir, {
  platform = process.platform,
  rmSync = fs.rmSync,
  sleepSync = defaultSleepSync,
  clearReadonly = clearReadonlyTree,
  retryDelaysMs = WIN32_RM_RETRY_DELAYS_MS,
} = {}) {
  fsRetryRmSync(dir, {
    recursive: true,
    force: true,
    platform,
    rmFn: rmSync,
    sleepSync,
    retryCodes: WIN32_TRANSIENT_RM_CODES,
    delaysMs: retryDelaysMs,
    beforeRetry: target => clearReadonly(target),
  });
}

/** 异步清理临时目录：统一委托 core/foundation/atomic-fs.mjs 的 fsRetryRm。 */
export function removeTempDirAsync(dir, {
  platform = process.platform,
  rmFn,
  sleepFn,
  clearReadonly = clearReadonlyTree,
  retryDelaysMs = WIN32_RM_RETRY_DELAYS_MS,
} = {}) {
  return fsRetryRm(dir, {
    recursive: true,
    force: true,
    platform,
    ...(rmFn ? { rmFn } : {}),
    ...(sleepFn ? { sleepFn } : {}),
    retryCodes: WIN32_TRANSIENT_RM_CODES,
    delaysMs: retryDelaysMs,
    beforeRetry: target => clearReadonly(target),
  });
}

// files: { '相对路径': 内容 }（内容为 null 表示不建这个文件，方便在公共夹具上删掉一项）；返回临时仓库根（真实路径）与清理函数
export function makeRepo(files, { git = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-ci-')));
  for (const [rel, body] of Object.entries(files)) {
    if (body == null) continue;
    const p = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  if (git) {
    const g = (...a) => spawnSync('git', ['-C', root, ...a], { stdio: 'ignore' });
    g('init', '-q'); g('add', '-A');
  }
  return { root, cleanup: () => removeTempDir(root) };
}

// 跑一个 Node 脚本，返回 { code, signal, stdout, stderr, json, ms }
export function runNode(script, args = [], { cwd = REPO, env = {}, timeoutMs = 120000 } = {}) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [script, ...args], { cwd, env: { ...process.env, GITHUB_ACTIONS: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* 不是 JSON 模式 */ }
      resolve({ code, signal, stdout, stderr, json, ms: Date.now() - t0 });
    });
  });
}

let py;
export const python = () => (py === undefined ? (py = resolvePython(REPO)) : py);

export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function waitFor(fn, ms = 20000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
  return null;
}
