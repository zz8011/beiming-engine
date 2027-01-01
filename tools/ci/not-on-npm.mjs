// 已经上架的版本不重来：整套重跑会重编渲染程序、覆盖发布页附件，和 npm 包里登记的校验值对不上（2.5.0 相隔 9 秒被启动过两次）。
// npm 收下一版后要四到八分钟才查得到，排着队的第二次在开头多半查不到，所以 release.yml 查两次：开头一次，打标签、传附件之前再一次。
// 用法：node tools/ci/not-on-npm.mjs <版本>；退出码：0 还没上架，2 没给版本号，3 查不到官方源，4 已经上架
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 30_000;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function removeDirTree(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const target = path.join(dir, ent.name);
    if (ent.isDirectory()) removeDirTree(target);
    else { try { fs.unlinkSync(target); } catch { /* 清理尽力而为 */ } }
  }
  try { fs.rmdirSync(dir); } catch { /* 清理尽力而为 */ }
}

export function resolveNpmInvocation({
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  existsSync = fs.existsSync,
} = {}) {
  if (platform !== 'win32') return { cmd: 'npm', args: [], shell: false };
  // Windows 下优先走 node + npm-cli.js（无 shell 注入面且避开 CVE-2024-27980 EINVAL）；找不到时走 npm.cmd + shell: true（version 已做严格字符集校验）
  const execpath = env?.npm_execpath && !path.isAbsolute(env.npm_execpath)
    ? path.resolve(env.npm_execpath)
    : env?.npm_execpath;
  const candidates = [
    execpath,
    path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].filter(p => p && /npm-cli\.js$/i.test(p));
  for (const p of candidates) {
    if (existsSync(p)) return { cmd: execPath, args: [p], shell: false };
  }
  return { cmd: 'npm.cmd', args: [], shell: true };
}

export function checkNotOnNpm(version = '', {
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
  env = process.env,
  execPath = process.execPath,
  runner = spawnSync,
} = {}) {
  if (!SEMVER_RE.test(version)) {
    return { code: 2, title: '没给版本号', what: '用法：node tools/ci/not-on-npm.mjs <版本>' };
  }
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'not-on-npm-cache-'));
  try {
    const inv = resolveNpmInvocation({ platform, env, execPath });
    const npmArgs = [
      'view',
      `beiming-engine-server@${version}`,
      'version',
      '--registry',
      'https://registry.npmjs.org/',
      '--prefer-online',
      '--cache',
      cacheDir,
    ];
    const r = runner(inv.cmd, [...inv.args, ...npmArgs], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      ...(inv.shell ? { shell: true } : {}),
    });
    if (r?.error || r?.signal) {
      const detail = r.error?.message || `signal=${r.signal}`;
      return { code: 3, title: '查不到官方源', what: `没能确认 v${version} 有没有上架（${detail}），先不发；过一会儿重跑 mode=publish` };
    }
    const stdout = r?.stdout ?? '';
    const stderr = r?.stderr ?? '';
    if (r?.status === 0 && stdout.trim()) {
      return { code: 4, title: '这一版已经上架', what: `npm 上已经有 v${version}，不重复发布；要发下一版先跑 mode=prepare-pr` };
    }
    if (r?.status !== 0 && !/E404/.test(`${stdout}${stderr}`)) {
      return { code: 3, title: '查不到官方源', what: `没能确认 v${version} 有没有上架，先不发；过一会儿重跑 mode=publish` };
    }
    return { code: 0, title: null, what: null };
  } finally {
    removeDirTree(cacheDir);
  }
}

const isMainModule = (() => {
  try { return fs.realpathSync(process.argv[1] ?? '') === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isMainModule) {
  const res = checkNotOnNpm(process.argv[2] ?? '');
  if (res.code !== 0) {
    console.log(`::error title=${res.title}::${res.what}`);
    process.exit(res.code);
  }
}
