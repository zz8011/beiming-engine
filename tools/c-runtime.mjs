#!/usr/bin/env node
// C 路线 · 历史复刻运行时：按 cases/vendor/lock.json 固定的提交准备上游风格库的隔离运行环境，重跑 casebook 还原出的历史作品，
// 并给 SY 风格生成能交给 engine/render 的适配页。
// 不联网拉代码（只在 --venv 时用 pip 装 Python 包）、不改 cases/vendor 与 cases/source、不读写家目录（~/lemo-opuscar 不碰），
// 不运行上游自带的 setup.sh（它会把上游 main 拉下来 reset --hard，偏离固定快照）。
//
//   node tools/c-runtime.mjs setup [--python <解释器>] [--venv] [--music] [--force] [--dry-run] [--out <运行时目录>]
//       在 out/runtime/lemo-<提交前 8 位>/ 建 Lemo 运行时：
//         1 核对快照    cases/vendor/lemo-opuscar 逐文件对 lock.json 的 sha256 与大小，不符就停（退出码 4）
//         2 复制        只复制锁文件列出的文件；目录已在且清单一致时跳过（--force 重建）。先写临时目录，成功后改名
//         3 Node 依赖   上游 package-lock 锁的 playwright-core / three 与仓库根 node_modules 里的版本一致时，链接过去
//                       （Windows 用目录联接，不需要管理员）；不一致时按 isolated 模式在运行时目录内建独立 node_modules
//                       （lockSha256 + 精确版本 + 路径 containment 校验，篡改或符号链接逃逸一律拒绝）
//         4 Python      必需 numpy、scipy、soundfile；建议 soxr、PIL、fontTools，--music 时 numba 也必需。
//                       解释器：--python 指定的优先；否则按仓库统一的顺序（tools/env/py.mjs：BEIMING_PYTHON → BEIMING_PY → PYTHON
//                       → 仓库 .venv → python3 → python → py -3.12 → py -3）。--venv 时在运行时目录建 .venv，
//                       按上游 requirements.txt（--music 再加 requirements-music.txt）pip 安装（要联网）
//         5 写 .venv/bin/python 小脚本（转到选定的解释器，历史 build.sh 写死了这个路径）与 runtime.json
//   node tools/c-runtime.mjs status [--out <运行时目录>] [--verify]
//       只读：运行时在不在、提交与快照是否一致、Node 链接与 Python 依赖；--verify 逐文件重算 sha256
//   node tools/c-runtime.mjs assets <包…> [--out <运行时目录>]
//       下载上游大素材包到运行时（采样乐器 instruments-vcsl / vsco2ce / freepats / karoryfer / salamander、voice、hdri）：
//       用运行时里那份快照自带的 tools/fetch.sh（包名、大小、sha256 都锁在快照的 tools/assets.json 里，校验不过就不解包；可断点续传）。
//       build 之前会按作品的声音脚本查它要哪几个采样库，缺了直接告诉你装哪个
//   node tools/c-runtime.mjs build <还原目录> [--timeout 秒] [--dry-run] [--out <运行时目录>]
//       重跑还原出的历史作品（python3 tools/casebook.py restore <案例> --download --lemo out/runtime/lemo-bebbbe1a）：
//       把 build.sh 的 LIB= 指到运行时、"$LIB/.venv/bin/python" 换成选定的解释器，写成同目录的 build.c-runtime.sh，用 sh 运行；
//       跑完按 cases/catalog.json 记录的成片规格核对帧数、宽高、帧率（不符退出码 4），运行记录写 <还原目录>/out/c-runtime-run.json。
//       需要 sh（macOS / Linux 自带；Windows 装 Git for Windows 后 PowerShell 里也有）与 ffmpeg。--timeout 默认 3600，0 不限
//   node tools/c-runtime.mjs sy <编号|目录名> [--still 0.5,2] [--video] [--out <目录>]
//       SY 风格（__seek 契约）：在 out/runtime/sy-<提交前 8 位>/<目录>/ 生成适配页——<base> 指回只读快照，强制 ?render=1，
//       把 __duration / __fps / __seek 挂成 window.DUR / FPS / render，就绪后置 READY——再用 engine/render 渲静帧或整片
//   通用：命令约定见 docs/CLI.md（core/foundation/cli.mjs）——--json 时 stdout 只有一个信封对象，结果在 data 里；--help 打印用法、不碰任何文件；
//         不认识的选项、写给别的子命令的选项都退出 2
// 退出码（附录 C1）：0 成功；1 运行失败（历史脚本或渲染出错）；2 用法错误；3 环境或依赖缺失；4 核对不通过；5 运行时目录正被占用；
//         124 超时；130 / 143 收到 SIGINT / SIGTERM（子进程整组已结束）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CliError, defineCommand, isMain, parseArgs, runCli } from '../core/foundation/cli.mjs';
import {
  readVendorLock, resolveVendorPackage, verifyVendorPackage, copyLockedFiles,
  manifestOfFiles, realPathWithAncestor, pathsOverlap, insideDir, sameFsStat,
  sameFsTarget, readVerifiedVendorFile, VENDOR_ENV,
} from './lib/vendor.mjs';
import { resolvePython } from './env/py.mjs';
import { findSh, shFix } from './env/lib/sh.mjs';
import { ffmpegBins } from './env/lib/ffmpeg.mjs';
import { npmInvocation } from './env/lib/proc.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = { lemo: 'cases/vendor/lemo-opuscar', sy: 'cases/vendor/sy-style-100' };
const REQUIRED = ['numpy', 'scipy', 'soundfile'], RECOMMENDED = ['soxr', 'PIL', 'fontTools'], MUSIC = ['numba'];
// 重建运行时时保留的下载物（assets 装的包；不在快照文件清单里）
const KEEP_ON_REBUILD = ['core/audio/instruments', 'core/assets/polyhaven', 'core/tts/kokoro-v1.0.onnx', 'core/tts/voices-v1.0.bin'];
const IS_WIN = process.platform === 'win32';

/** 预期错误：退出码 → 命令约定库的错误码前缀（usage.* → 2、env.* → 3、contract.* → 4 ……），一定带「下一步」。 */
const PREFIX = { 1: 'failure', 2: 'usage', 3: 'env', 4: 'contract', 5: 'busy', 124: 'timeout', 130: 'signal.sigint', 143: 'signal.sigterm' };
export class Fail extends CliError {
  constructor(exitCode, message, hint = null, name = 'c-runtime') {
    const p = PREFIX[exitCode] ?? 'failure';
    super(p.includes('.') ? p : `${p}.${name}`, message, { hint: hint || null, exitCode });
  }
}

const posix = p => p.split(path.sep).join('/');
const rel = p => posix(path.relative(ROOT, p)) || '.';
let log = (...a) => console.error(...a);   // run(ctx) 里换成 ctx.log.info（--quiet 时不打印进度）
const sha256File = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const sha256Text = t => crypto.createHash('sha256').update(t).digest('hex');

// ———————————————————————————— 快照与锁 ————————————————————————————
export function readLock({ vendorRoot = null, env = process.env } = {}) {
  return readVendorLock({ vendorRoot, env, root: ROOT });
}
const manifestOf = files => manifestOfFiles(files);

// 逐文件核对快照：返回 [{ path, problem }]
function verifyVendor(lemo, { hash = true, dir = path.join(ROOT, VENDOR.lemo) } = {}) {
  return verifyVendorPackage(dir, lemo, { hash });
}

// ———————————————————————————— 运行时目录 ————————————————————————————
export function runtimeDir(lemo, out, vendor = null, pkg = null) {
  const d = path.resolve(out || path.join(ROOT, 'out', 'runtime', `lemo-${lemo.commit.slice(0, 8)}`));
  const home = os.homedir(), casesDir = path.join(ROOT, 'cases');
  if (pathsOverlap(d, casesDir)) throw new Fail(2, `运行时目录不能与 cases/ 重叠（${rel(d)}）`, 'cases/ 是只读归档；用默认的 out/runtime/ 或别的空目录');
  const vendorRoots = [];
  if (typeof vendor === 'string' && vendor) vendorRoots.push(vendor);
  else if (vendor && typeof vendor === 'object') vendorRoots.push(vendor.dir, vendor.realDir);
  if (pkg && typeof pkg === 'object') vendorRoots.push(pkg.dir, pkg.realDir);
  for (const vr of vendorRoots.filter(Boolean)) {
    if (pathsOverlap(d, vr)) throw new Fail(2, `运行时目录不能与源码包挂载目录重叠（${d}）`, '挂载目录只读；用默认的 out/runtime/ 或别的空目录');
  }
  const dReal = realPathWithAncestor(d);
  const homeReal = realPathWithAncestor(home);
  if (dReal === homeReal || pathsOverlap(d, path.join(home, 'lemo-opuscar'))) throw new Fail(2, `运行时目录不能是家目录或 ~/lemo-opuscar（${d}）`, '隔离运行时不碰家目录；用默认的 out/runtime/');
  return d;
}

function readRuntime(dir) {
  const f = path.join(dir, 'runtime.json');
  let st;
  try { st = fs.lstatSync(f); } catch { return null; }
  if (st.isSymbolicLink() || !st.isFile()) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

// package-lock.json 里顶层（node_modules/<name>）锁定包名 → 版本
function topLevelLockedPackages(lockText) {
  const want = {};
  let pk;
  try { pk = JSON.parse(lockText).packages || {}; } catch (e) { throw new Fail(4, `package-lock.json 不是合法 JSON：${e.message}`, '按 lock.json 恢复只读快照后重试'); }
  for (const [k, v] of Object.entries(pk)) if (k.startsWith('node_modules/') && !k.slice(13).includes('node_modules/')) want[k.slice(13)] = v.version;
  return want;
}

// 每个链接必须能严格解析到依赖树内；只记录链接本身，按排序后的相对路径、类型和内容计算清单摘要。
function nodeModulesIntegrity(root) {
  const digest = crypto.createHash('sha256');
  let files = 0;
  try {
    const realRoot = fs.realpathSync.native(root);
    const walk = dir => {
      for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name);
        const relative = posix(path.relative(root, file));
        const stat = fs.lstatSync(file);
        let entry;
        if (stat.isSymbolicLink()) {
          let target;
          try { target = fs.realpathSync.native(file); }
          catch (error) { throw new Error(`符号链接无法解析：${relative}（${error.code}）`, { cause: error }); }
          if (!insideDir(target, realRoot)) throw new Error(`符号链接越界：${relative}`);
          entry = ['link', relative, fs.readlinkSync(file)];
        } else if (stat.isDirectory()) {
          entry = ['dir', relative];
        } else if (stat.isFile()) {
          entry = ['file', relative, sha256File(file)];
          files++;
        } else throw new Error(`非常规文件：${relative}`);
        digest.update(JSON.stringify(entry) + '\n');
        if (stat.isDirectory()) walk(file);
      }
    };
    walk(root);
  } catch (error) {
    throw new Fail(4, `isolated node_modules 清单校验失败：${error.message}`, '运行 node tools/c-runtime.mjs setup 重建');
  }
  return { files, sha256: digest.digest('hex') };
}

export function inspectIsolatedInstall(dir, lockSha256) {
  const modules = path.join(dir, 'node_modules');
  const hint = '运行 node tools/c-runtime.mjs setup 重建';
  try {
    if (!fs.lstatSync(modules).isDirectory()) throw new Error();
  } catch { throw new Fail(4, `isolated 运行时的 node_modules 必须是实体目录（${rel(modules)}）`, hint); }
  const lockPath = path.join(dir, 'package-lock.json');
  let lockStat;
  try { lockStat = fs.lstatSync(lockPath); }
  catch { throw new Fail(4, 'isolated 运行时缺 package-lock.json', hint); }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) throw new Fail(4, `isolated 运行时的 package-lock.json 必须是实体文件（${rel(lockPath)}）`, hint);
  const lockText = fs.readFileSync(lockPath, 'utf8');
  if (sha256Text(lockText) !== lockSha256) throw new Fail(4, 'isolated 运行时 lockSha256 与 package-lock.json 不一致', hint);
  const integrity = nodeModulesIntegrity(modules);
  for (const [name, version] of Object.entries(topLevelLockedPackages(lockText))) {
    const pkgDir = path.join(modules, name);
    let pkg, realPkg;
    try {
      realPkg = fs.realpathSync.native(pkgDir);
      if (!fs.lstatSync(pkgDir).isDirectory() || !insideDir(realPkg, fs.realpathSync.native(modules))) throw new Error();
      pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    } catch { throw new Fail(4, `isolated 运行时缺包或包不是有效实体目录：${name}`, hint); }
    if (pkg?.version !== version) throw new Fail(4, `isolated 运行时包版本不符：${name} 装的是 ${pkg?.version ?? '未知'}，上游锁定 ${version}`, hint);
    const entry = pkg.exports?.['.'];
    const targets = [pkg.main || 'index.js', pkg.module, typeof entry === 'string' ? entry : entry?.import, entry?.require, entry?.default];
    for (const target of new Set(targets.filter(Boolean))) {
      try {
        const file = fs.realpathSync.native(path.resolve(pkgDir, target));
        if (!insideDir(file, realPkg) || !fs.statSync(file).isFile()) throw new Error();
      } catch { throw new Fail(4, `isolated 运行时包入口无效：${name}/${target}`, hint); }
    }
  }
  return integrity;
}

export function verifyRuntimeNodeModules(rtDir, repoRoot = ROOT, node = null) {
  const rtAbs = path.resolve(rtDir);
  const repoNm = path.join(path.resolve(repoRoot), 'node_modules');
  const topNm = path.join(rtAbs, 'node_modules');
  if (node?.mode === 'isolated') {
    const integrity = inspectIsolatedInstall(rtAbs, node.lockSha256);
    if (integrity.files !== node.integrity?.files || integrity.sha256 !== node.integrity?.sha256) {
      throw new Fail(4, 'isolated node_modules 完整性记录缺失或与文件清单不一致', '运行 node tools/c-runtime.mjs setup 重建');
    }
  } else {
    const topLst = fs.lstatSync(topNm, { throwIfNoEntry: false });
    if (topLst && !topLst.isSymbolicLink()) {
      throw new Fail(4, `隔离运行时不允许自带实体 node_modules（${rel(topNm)}）`, '删除运行时目录并用 node tools/c-runtime.mjs setup --force 重建');
    }
    if (topLst && (!fs.existsSync(repoNm) || !sameFsTarget(topNm, repoNm))) {
      throw new Fail(4, `隔离运行时的 node_modules 符号链接指向本仓库 node_modules 之外（${rel(topNm)}）`, '仅允许指向本仓库 node_modules；用 node tools/c-runtime.mjs setup --force 重建');
    }
  }
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (d === rtAbs && e.name === 'node_modules') continue;   // 顶层已在上方校验
      if (e.name === 'node_modules') {
        throw new Fail(4, `隔离运行时内部禁止夹带 node_modules（${rel(p)}）`, '删除运行时目录并用 node tools/c-runtime.mjs setup --force 重建');
      }
      if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
    }
  };
  walk(rtAbs);
  if (node?.mode !== 'isolated') {
    const { problems } = nodeModulesPlan({}, rtAbs, { rootNm: repoNm });
    if (problems.length) throw new Fail(4, `运行时 node_modules 与快照锁不一致：${problems.join('；')}`, '运行 node tools/c-runtime.mjs setup 重建独立依赖');
  }
}

/** 执行前全量复核 Lemo 隔离运行时：runtime.json、提交与清单摘要、全部锁文件 SHA256 与 node_modules 边界。 */
export function verifyLemoRuntimeDir(rtDir, lemo, { repoRoot = ROOT } = {}) {
  const rtJson = path.join(rtDir, 'runtime.json');
  let rtLst = null;
  try { rtLst = fs.lstatSync(rtJson); } catch { /* 不存在 */ }
  if (!rtLst) throw new Fail(3, `隔离运行时不存在：${rel(rtDir)}`, '先运行 node tools/c-runtime.mjs setup');
  if (rtLst.isSymbolicLink() || !rtLst.isFile()) {
    throw new Fail(4, `隔离运行时的 runtime.json 非法（不得为符号链接或非文件）：${rel(rtJson)}`, '运行 node tools/c-runtime.mjs setup --force 重建');
  }
  let rt;
  try { rt = JSON.parse(fs.readFileSync(rtJson, 'utf8')); } catch (e) {
    throw new Fail(4, `隔离运行时的 runtime.json 不是合法 JSON：${e.message}`, '运行 node tools/c-runtime.mjs setup --force 重建');
  }
  const wantManifest = manifestOf(lemo.files);
  if (rt.commit !== lemo.commit || rt.manifest !== wantManifest) {
    throw new Fail(4, `隔离运行时的提交或文件清单与仓内可信锁 lock.json 不一致（${rel(rtDir)}）`, '运行 node tools/c-runtime.mjs setup --force 按当前快照重建');
  }
  const bad = verifyVendor(lemo, { dir: rtDir, hash: true });
  if (bad.length) {
    throw new Fail(
      4,
      `隔离运行时文件与可信锁 lock.json 不一致（${bad.length} 处）：${bad.slice(0, 8).map(b => `${b.path}（${b.problem}）`).join('；')}${bad.length > 8 ? '……' : ''}`,
      '运行 node tools/c-runtime.mjs setup --force 按当前快照重建',
    );
  }
  verifyRuntimeNodeModules(rtDir, repoRoot, rt.node);
  if (rt.python?.executable && rt.python?.venv !== true && pathsOverlap(rt.python.executable, rtDir)) {
    throw new Fail(4, `非 --venv 运行时的 Python 解释器不得指向运行时目录内部（${rt.python.executable}）`, '运行 node tools/c-runtime.mjs setup --force 重新绑定可信解释器');
  }
  return rt;
}

function lockDir(dir) {
  const lock = `${dir}.lock`;
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); }
  catch {
    const pid = +fs.readFileSync(lock, 'utf8') || 0;
    let alive; try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive && pid !== process.pid) throw new Fail(5, `运行时目录正被进程 ${pid} 准备（${rel(lock)}）`, '等它结束再试；确认那个进程已经不在了就删掉这个 .lock 文件');
    fs.writeFileSync(lock, String(process.pid));
  }
  return () => { try { fs.rmSync(lock, { force: true }); } catch { /* 已删 */ } };
}

// Node 依赖：上游锁定版本与仓库根已装版本对照。全部一致 → mode 'root'（照旧链接仓库根 node_modules）；
// 有差异 → mode 'isolated'（在运行时目录内按已哈希核验的 package-lock.json 建独立 node_modules），不再报错卡死。
export function nodeModulesPlan(lemo, lemoDir = path.join(ROOT, VENDOR.lemo), { rootNm = path.join(ROOT, 'node_modules') } = {}) {
  const upLock = path.join(lemoDir, 'package-lock.json');
  const lockText = fs.readFileSync(upLock, 'utf8');
  const want = topLevelLockedPackages(lockText);
  const have = {}, problems = [];
  for (const [name, version] of Object.entries(want)) {
    const pj = path.join(rootNm, name, 'package.json');
    have[name] = fs.existsSync(pj) ? JSON.parse(fs.readFileSync(pj, 'utf8')).version : null;
    if (have[name] !== version) problems.push(`${name}：上游锁定 ${version}，仓库根${have[name] ? `装的是 ${have[name]}` : '没装'}`);
  }
  const packageSha256 = lemo.files?.find(file => file.path === 'package.json')?.sha256;
  return { rootNm, want, have, problems, commit: lemo.commit, lockSha256: sha256Text(lockText), packageSha256, mode: problems.length ? 'isolated' : 'root' };
}

// isolated 模式：在运行时目录内建（或校验已存在的）独立 node_modules，绝不污染仓库根、绝不放行未校验内容。
// npm 启动器统一走 tools/env/lib/proc.mjs 的 npmInvocation()（优先 npm-cli.js，Windows 上退到 .cmd 时带 shell，不硬编码裸 npm.cmd）；
// cache / logs / update-notifier 都收到运行时目录内的临时 scratch 目录，装完（无论成败）都清掉，空 HOME 也不往家目录写任何东西。
export function ensureIsolatedNodeModules(dir, nm, { env = process.env } = {}) {
  const npm = npmInvocation(env);
  if (!npm) throw new Fail(3, '找不到 npm（npm-cli.js / npm）', '装好 Node.js ≥ 20 后重跑');
  const scratch = fs.mkdtempSync(path.join(dir, '.npm-scratch-'));
  try {
    const install = path.join(scratch, 'install');
    fs.mkdirSync(install);
    for (const [name, hash] of [['package.json', nm.packageSha256], ['package-lock.json', nm.lockSha256]]) {
      const bytes = fs.readFileSync(path.join(dir, name));
      if (sha256Text(bytes) !== hash) throw new Fail(4, `npm 安装输入与快照锁不一致：${name}`, '按 lock.json 恢复快照后重试');
      fs.writeFileSync(path.join(install, name), bytes);
    }
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/^npm_config_(cache|logs[-_]dir|update[-_]notifier|fund|audit|userconfig|globalconfig|bin[-_]links)$/i.test(key)));
    const cache = path.join(scratch, 'cache'), logs = path.join(scratch, 'logs');
    Object.assign(childEnv, {
      npm_config_cache: cache, npm_config_logs_dir: logs, npm_config_update_notifier: 'false',
      npm_config_fund: 'false', npm_config_audit: 'false',
      npm_config_userconfig: path.join(scratch, 'user.npmrc'), npm_config_globalconfig: path.join(scratch, 'global.npmrc'),
    });
    fs.writeFileSync(childEnv.npm_config_userconfig, '');
    fs.writeFileSync(childEnv.npm_config_globalconfig, '');
    const args = ['ci', '--prefix', '.', '--ignore-scripts', '--no-audit', '--no-fund',
      '--cache', npm.shell ? '../cache' : cache, '--logs-dir', npm.shell ? '../logs' : logs];
    const r = spawnSync(npm.cmd, [...npm.args, ...args], {
      cwd: install, env: childEnv, stdio: ['ignore', 2, 2], timeout: 600000, windowsHide: true, shell: npm.shell,
    });
    if (r.status !== 0) throw new Fail(3, `npm ci 安装独立 node_modules 失败（退出码 ${r.status}）`, '检查网络或代理后重跑');
    const integrity = inspectIsolatedInstall(install, nm.lockSha256);
    fs.renameSync(path.join(install, 'node_modules'), path.join(dir, 'node_modules'));
    return integrity;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function publishRuntime(stage, dir, existed, { chownSync = fs.chownSync } = {}) {
  const backup = `${stage}.previous`;
  // chmod 返回成功不等于权限位实际生效（某些文件系统/挂载会静默不生效）；目录替换前必须读回核验，不符或读不到即中止
  const confirmChmod = (want, what) => {
    let got;
    try { got = fs.lstatSync(stage).mode & 0o7777; } catch (error) {
      throw new Fail(3, `${what}后无法读回 stage 权限，无法确认安全权限，已中止发布（旧目录未动）：${error.message}`, '检查运行时目录属组与文件系统权限后重跑 node tools/c-runtime.mjs setup');
    }
    if (got !== (want & 0o7777)) {
      throw new Fail(3, `${what}后读回权限 ${got.toString(8)} 与预期 ${(want & 0o7777).toString(8)} 不符（chmod 未实际生效），无法确认安全权限，已中止发布（旧目录未动）`, '检查运行时目录属组与文件系统权限后重跑 node tools/c-runtime.mjs setup');
    }
  };
  if (existed) {
    // 权限继承仅限 POSIX：stage 由 mkdtemp 建出属组为主组，旧目录属别的共享组时绝不能把旧组权限位套给新主组
    if (!IS_WIN) {
      let oldStat = null;
      try { oldStat = fs.lstatSync(dir); } catch { /* 读不到旧目录就不继承 */ }
      if (oldStat) {
        let stageStat = fs.lstatSync(stage);
        if (oldStat.gid !== stageStat.gid) {
          try { chownSync(stage, -1, oldStat.gid); stageStat = fs.lstatSync(stage); } catch { /* 无权限改属组，按保不住属组处理 */ }
        }
        if (stageStat.gid === oldStat.gid) {
          // 继承 0o3777：保留 sticky/setgid 与 rwx，剔除 setuid；chmod 后没保住 sticky 就回退 0700，绝不放开组/他写位
          // 回退/确认失败必须在任何目录替换前中止：stage 权限无法确认安全时绝不顶替旧目录发布，旧目录与内容原样不动（上层 finally 清理 stage）
          const sticky = (oldStat.mode & 0o1000) !== 0;
          const want = oldStat.mode & 0o3777;
          let inherited = true;
          try { fs.chmodSync(stage, want); } catch { inherited = false; /* chmod 失败则维持 0700 */ }
          if (sticky && ((fs.lstatSync(stage).mode & 0o1000) === 0)) {
            // 继承后没保住 sticky：stage 实际位不可确认，必须能回退到已知安全的 0700；
            // 继承 chmod 本身已失败说明 chmod 通道坏了，回退同样不可能成功，无法确认安全 → 中止（旧目录未动）
            if (inherited) {
              try { fs.chmodSync(stage, 0o700); } catch (error) {
                throw new Fail(3, `旧运行时目录带 sticky 位但 chmod 未保住，回退 0700 也失败，无法确认安全权限，已中止发布（旧目录未动）：${error.message}`, '检查运行时目录属组与文件系统权限后重跑 node tools/c-runtime.mjs setup');
              }
              confirmChmod(0o700, 'sticky 回退 chmod(0700)');   // 回退返回成功也要读回核验实际生效
            } else {
              throw new Fail(3, '旧运行时目录带 sticky 位，但继承 chmod 失败且 stage 仍是 0700，无法确认安全权限，已中止发布（旧目录未动）', '检查运行时目录属组与文件系统权限后重跑 node tools/c-runtime.mjs setup');
            }
          } else if (inherited) {
            confirmChmod(want, '继承 chmod');   // chmod 未抛错也须确认权限位实际生效（如 setuid 被文件系统剔除时按不符中止）
          }
        } else {
          try { fs.chmodSync(stage, 0o700); } catch (error) {
            throw new Fail(3, `运行时 stage 属组与旧目录不同且回退 0700 失败，无法确认安全权限，已中止发布（旧目录未动）：${error.message}`, '检查运行时目录属组与文件系统权限后重跑 node tools/c-runtime.mjs setup');
          }
          confirmChmod(0o700, '属组回退 chmod(0700)');   // 回退返回成功也要读回核验实际生效
        }
      }
    }
    fs.renameSync(dir, backup);
  }
  try { fs.renameSync(stage, dir); }
  catch (error) {
    if (existed) fs.renameSync(backup, dir);
    throw error;
  }
  if (existed) { try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* 清理旧备份失败不掩盖已发布成功态 */ } }
}

export function relocateVenvLaunchers(stage, dir) {
  const venv = path.join(stage, '.venv');
  const bin = path.join(venv, IS_WIN ? 'Scripts' : 'bin');
  const suffix = stage.slice(dir.length);
  for (const file of [path.join(venv, 'pyvenv.cfg'), ...fs.readdirSync(bin).map(name => path.join(bin, name))]) {
    if (!fs.lstatSync(file).isFile()) continue;
    if (path.extname(file).toLowerCase() === '.exe') continue;   // Windows venv 的 .exe launcher 是二进制，绝不字节替换
    const bytes = fs.readFileSync(file);
    if (bytes.includes(suffix)) fs.writeFileSync(file, bytes.toString('latin1').replaceAll(suffix, ''), 'latin1');
  }
}

// Python：找解释器、查模块
const PROBE = `import json, sys, importlib
mods = {}
for m in sys.argv[1:]:
    try:
        x = importlib.import_module(m); mods[m] = str(getattr(x, '__version__', 'ok'))
    except Exception:
        mods[m] = None
print(json.dumps({'executable': sys.executable, 'version': sys.version.split()[0], 'modules': mods}))`;
function probePython(exe, args = []) {
  const r = spawnSync(exe, [...args, '-I', '-c', PROBE, ...REQUIRED, ...RECOMMENDED, ...MUSIC], { encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (r.status !== 0 || !r.stdout) return null;
  try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return null; }
}
// 解释器：--python 指定的优先；否则用仓库统一的查找顺序（tools/env/py.mjs，与 beiming setup、doctor 一致）
async function findPython(explicit, env = process.env) {
  if (explicit) {
    const p = probePython(explicit);
    if (!p) throw new Fail(3, `--python ${explicit} 运行不了（不存在或不是 Python）`, '写 Python 解释器的完整路径，例如 .venv/bin/python（Windows：.venv\\Scripts\\python.exe）');
    return { exe: p.executable, info: p, source: '--python' };
  }
  const r = await resolvePython({ env });
  if (!r.ok) throw new Fail(3, r.error, r.hint || '在仓库根运行 beiming setup 建 .venv，或用 --python 指定解释器');
  const p = probePython(r.cmd, r.args);
  if (!p) throw new Fail(3, `${r.source} 选中的 ${[r.cmd, ...r.args].join(' ')} 运行不了`, '用 node tools/env/py.mjs --which 看选中了哪个；或用 --python 指定解释器');
  return { exe: p.executable, info: p, source: r.source };
}
const missingModules = (info, music) => ({
  required: [...REQUIRED, ...(music ? MUSIC : [])].filter(m => !info.modules[m]),
  recommended: [...RECOMMENDED, ...(music ? [] : MUSIC)].filter(m => !info.modules[m]),
});

function writeShim(dir, exe) {
  const bin = path.join(dir, '.venv', 'bin'), shim = path.join(bin, 'python');
  if (fs.existsSync(shim) && !fs.readFileSync(shim, 'utf8').startsWith('#!/bin/sh\n# c-runtime')) return;   // 真 venv 自带的，不动
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(shim, `#!/bin/sh\n# c-runtime：历史 build.sh 写死了 $LIB/.venv/bin/python，这里转到选定的解释器\nexec '${posix(exe).replace(/'/g, "'\\''")}' "$@"\n`);
  fs.chmodSync(shim, 0o755);
}

function reusableRuntime(dir, lemo, mode, py, cur) {
  if (!py || !cur || (cur.node?.mode ?? 'root') !== mode || cur.python?.executable !== posix(py.exe)
      || cur.python.venv || cur.python.version !== py.info.version
      || JSON.stringify(cur.python.modules) !== JSON.stringify(py.info.modules)
      || !fs.existsSync(path.join(dir, '.venv', 'bin', 'python')) || !fs.existsSync(path.join(dir, 'node_modules'))) return false;
  try { verifyLemoRuntimeDir(dir, lemo); }
  catch (error) {
    if (error instanceof Fail && error.exitCode === 4) return false;
    throw error;
  }
  return true;
}

function copyMissingAssets(from, to) {
  const source = fs.lstatSync(from, { throwIfNoEntry: false });
  if (!source) return;
  if (source.isSymbolicLink() || (!source.isDirectory() && !source.isFile())) {
    throw new Fail(4, `保留素材中不允许符号链接或非常规条目：${rel(from)}`);
  }
  const target = fs.lstatSync(to, { throwIfNoEntry: false });
  if (source.isDirectory()) {
    if (target && !target.isDirectory()) throw new Fail(4, `保留素材的目标必须是实体目录：${rel(to)}`);
    if (!target) fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(from)) copyMissingAssets(path.join(from, name), path.join(to, name));
  } else if (!target) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

// 把 node_modules 换成指向 target 的链接：既有符号链接只删链接本身（绝不跟随、绝不碰链接指向的外部目标）；
// 受控 rtDir 内的既有实体目录（isolated 装出来的 node_modules，真实路径也必须在 rtDir 内）才允许递归删除后重建链接。
export function linkDir(target, at, { rtDir = null } = {}) {
  let lst = null;
  try { lst = fs.lstatSync(at); } catch { /* 不在 */ }
  if (lst) {
    if (lst.isSymbolicLink()) {
      fs.rmSync(at, { force: true });   // 只删链接本身，绝不删除链接指向的外部内容
    } else if (lst.isDirectory() && rtDir && insideDir(realPathWithAncestor(at), realPathWithAncestor(rtDir))) {
      fs.rmSync(at, { recursive: true, force: true });   // 受控 isolated 实体目录：安全替换回 root 链接
    } else {
      throw new Fail(1, `${at} 已存在且不是链接，没有覆盖`, '删掉运行时目录后用 --force 重建');
    }
  }
  fs.symlinkSync(target, at, IS_WIN ? 'junction' : 'dir');
}

// ———————————————————————————— setup / status ————————————————————————————
// 每个子命令：(o 解析后的选项, env { warnings, outputs, data, runJson, onCleanup }) → 退出码；结果写进 env，run(ctx) 统一交给信封
async function setup(o, env) {
  const { lemo, vendor } = readLock({ vendorRoot: o.vendorRoot, env: env.processEnv });
  const lemoPkg = resolveVendorPackage(vendor, lemo, { root: ROOT });
  const dir = runtimeDir(lemo, o.out, vendor, lemoPkg);
  const manifest = manifestOf(lemo.files);
  const srcLabel = lemoPkg.relToRepo || posix(lemoPkg.dir);
  log(`▶ 1/5 核对快照 ${srcLabel}（${lemo.files.length} 个文件，lemo-opuscar@${lemo.commit.slice(0, 7)}，来源 ${vendor.source}）`);
  const bad = verifyVendor(lemo, { dir: lemoPkg.dir });
  if (bad.length) throw new Fail(4, `快照与 lock.json 不一致（${bad.length} 处）：${bad.slice(0, 8).map(b => `${b.path}（${b.problem}）`).join('；')}${bad.length > 8 ? '……' : ''}`,
    vendor.isExternal ? `检查外部挂载快照（${VENDOR_ENV} / --vendor-root）是否与 cases/vendor/lock.json 一致，或取消外部挂载回落到仓内 cases/vendor`
      : 'cases/vendor 是只读快照：用 git checkout -- cases/vendor 恢复，再跑 python3 tools/casebook.py check');
  const nm = nodeModulesPlan(lemo, lemoPkg.dir);
  const py = o.venv ? null : await findPython(o.python, env.processEnv);
  if (py) {
    const miss = missingModules(py.info, o.music);
    if (miss.required.length) throw new Fail(3, `${py.exe}（Python ${py.info.version}，来自 ${py.source}）缺少 ${miss.required.join('、')}`,
      `在仓库根运行 beiming setup（按锁文件装好仓库 .venv），或换一个装好这些包的解释器（--python），或加 --venv 在运行时目录里建虚拟环境并按上游 requirements 安装（要联网）`);
    if (miss.recommended.length) env.warnings.push({ code: 'env.python-recommended', message: `Python 缺少建议的包 ${miss.recommended.join('、')}：用到它们的历史脚本会失败（${miss.recommended.includes('numba') ? '拨弦乐器 pluck.py 要 numba；' : ''}字体子集化要 fontTools）`, hint: '需要时 setup --music 一并检查，或换解释器' });
  }
  const plan = {
    runtime: rel(dir), commit: lemo.commit, files: lemo.files.length, manifest,
    vendor: { source: vendor.source, external: vendor.isExternal, path: srcLabel },
    node: nm.want,
    nodeRuntime: nm.mode === 'isolated'
      ? { mode: 'isolated', versions: nm.want, problems: nm.problems, lockSha256: nm.lockSha256, required: nm.want, isolatedDir: rel(path.join(dir, 'node_modules')) }
      : { mode: 'root', versions: nm.have, modules: posix(nm.rootNm) },
    python: py ? { executable: py.info.executable, version: py.info.version, source: py.source } : { venv: true },
  };
  env.data = plan;
  if (o.dryRun) {
    if (nm.mode === 'isolated') log(`（--dry-run：仓库根 Node 依赖与上游锁定版本不一致，将按 isolated 模式在运行时目录内建独立 node_modules：${nm.problems.join('；')}）`);
    else log('（--dry-run：只核对，不写文件）');
    return 0;
  }

  const ready = () => {
    const record = path.join(dir, 'runtime.json');
    env.outputs.push({ path: rel(record), sha256: sha256File(record), kind: 'runtime-record' });
    env.say(`运行时就绪：${rel(dir)}\n下一步：node tools/env/py.mjs tools/casebook.py restore <案例> --download --lemo ${rel(dir)}\n        node tools/c-runtime.mjs build <还原目录>`);
    return 0;
  };
  const unlock = lockDir(dir);
  let stage;
  try {
    const existed = fs.lstatSync(dir, { throwIfNoEntry: false });
    const cur = readRuntime(dir);
    if (existed && (!existed.isDirectory() || (!cur && fs.readdirSync(dir).length))) {
      throw new Fail(2, `${dir} 已存在且不是 c-runtime 建的运行时，不覆盖`, '换一个空目录（--out），或确认没用后自己删掉再跑');
    }
    if (!o.force && reusableRuntime(dir, lemo, nm.mode, py, cur)) {
      log(`▶ 2/5 ${rel(dir)} 已是这个提交的完整副本，跳过复制`);
      return ready();
    }
    stage = fs.mkdtempSync(`${dir}.stage-`);
    log(`▶ 2/5 准备 ${rel(dir)} 的临时副本`);
    copyLockedFiles(lemoPkg.dir, stage, lemo.files);
    if (cur) {
      for (const keep of KEEP_ON_REBUILD) {
        let parent = dir;
        for (const part of keep.split('/').slice(0, -1)) {
          parent = path.join(parent, part);
          if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Fail(4, `保留素材的父目录不能是符号链接：${rel(parent)}`);
          }
        }
        copyMissingAssets(path.join(dir, keep), path.join(stage, keep));
      }
    }
    let integrity;
    if (nm.mode === 'isolated') {
      log(`▶ 3/5 仓库根 Node 依赖与上游锁定版本不一致（${nm.problems.join('；')}），在运行时目录内建独立 node_modules（isolated）`);
      integrity = ensureIsolatedNodeModules(stage, nm, { env: env.processEnv });
    } else {
      log(`▶ 3/5 node_modules → ${rel(nm.rootNm)}（${Object.entries(nm.have).map(([k, v]) => `${k}@${v}`).join('、')}）`);
      linkDir(nm.rootNm, path.join(stage, 'node_modules'), { rtDir: stage });
    }
    let pyInfo = py?.info, pyExe = py?.info.executable;
    if (o.venv) {
      log('▶ 4/5 建虚拟环境并安装上游 requirements（要联网）');
      const base = await findPython(o.python, env.processEnv);
      const venv = path.join(stage, '.venv');
      const installHome = fs.mkdtempSync(path.join(stage, '.pip-home-'));
      const installEnv = { ...env.processEnv, HOME: installHome, USERPROFILE: installHome, XDG_CACHE_HOME: installHome };
      if (IS_WIN) Object.assign(installEnv, { APPDATA: installHome, LOCALAPPDATA: installHome });
      const installOptions = { env: installEnv, stdio: ['ignore', 2, 2] };
      const mk = spawnSync(base.exe, ['-m', 'venv', venv], installOptions);
      if (mk.status !== 0) throw new Fail(3, `${base.exe} -m venv 失败`, '换一个 Python 3.11+（--python），或不用 --venv、直接指定装好依赖的解释器');
      const vpy = IS_WIN ? path.join(venv, 'Scripts', 'python.exe') : path.join(venv, 'bin', 'python');
      const reqs = ['requirements.txt', ...(o.music ? ['requirements-music.txt'] : [])].flatMap(r => ['-r', path.join(stage, r)]);
      const pip = spawnSync(vpy, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-cache-dir', ...reqs], installOptions);
      if (pip.status !== 0) throw new Fail(3, 'pip 安装上游 requirements 失败', '检查网络或代理后重跑；离线时不用 --venv，改用 --python 指向已装好 numpy、scipy、soundfile 的解释器');
      fs.rmSync(installHome, { recursive: true, force: true });
      pyInfo = probePython(vpy);
      if (!pyInfo || missingModules(pyInfo, o.music).required.length) throw new Fail(3, `新建的虚拟环境 ${rel(vpy)} 缺少必需依赖或运行不了`, '检查 Python 依赖后重试');
      relocateVenvLaunchers(stage, dir);
      pyExe = path.join(dir, path.relative(stage, vpy));
    } else log(`▶ 4/5 Python：${pyExe}（${pyInfo.version}）`);
    if (!o.venv && pathsOverlap(pyExe, dir)) throw new Fail(4, '非 --venv 运行时的 Python 解释器不得指向运行时目录内部');
    writeShim(stage, pyExe);
    const record = {
      schemaVersion: 1, kind: 'lemo-opuscar', createdBy: 'tools/c-runtime.mjs',
      repository: lemo.repository, commit: lemo.commit, source: srcLabel, vendorSource: vendor.source, files: lemo.files.length, manifest,
      node: nm.mode === 'isolated'
        ? { mode: 'isolated', modules: posix(path.join(dir, 'node_modules')), versions: nm.want, lockSha256: nm.lockSha256, problems: nm.problems, integrity }
        : { mode: 'root', modules: posix(nm.rootNm), versions: nm.have },
      python: { executable: posix(pyExe), version: pyInfo.version, modules: pyInfo.modules, venv: Boolean(o.venv) },
      env: { LEMO_OPUSCAR_HOME: posix(dir) },
    };
    fs.writeFileSync(path.join(stage, 'runtime.json'), JSON.stringify(record, null, 1) + '\n');
    verifyLemoRuntimeDir(stage, lemo);
    publishRuntime(stage, dir, existed);
    log(`▶ 5/5 写好 ${rel(path.join(dir, 'runtime.json'))}`);
    return ready();
  } finally {
    try { if (stage) fs.rmSync(stage, { recursive: true, force: true }); }
    finally { unlock(); }
  }
}

function status(o, env) {
  const { lemo, vendor } = readLock({ vendorRoot: o.vendorRoot, env: env.processEnv });
  const dir = runtimeDir(lemo, o.out, vendor), rt = readRuntime(dir);
  const res = { runtime: rel(dir), exists: Boolean(rt), commit: rt?.commit || null, problems: [] };
  env.data = res;
  if (!rt) throw new Fail(3, `运行时不存在：${rel(dir)}`, '先运行 node tools/c-runtime.mjs setup');
  if (rt.commit !== lemo.commit) res.problems.push(`运行时的提交 ${rt.commit} 与 lock.json 的 ${lemo.commit} 不同`);
  if (rt.manifest !== manifestOf(lemo.files)) res.problems.push('运行时的文件清单与 lock.json 不同');
  const missing = lemo.files.filter(f => { try { return fs.statSync(path.join(dir, f.path)).size !== f.size; } catch { return true; } });
  if (missing.length) res.problems.push(`${missing.length} 个文件缺失或大小不对（如 ${missing[0].path}）`);
  if (o.verify) {
    const bad = verifyVendor(lemo, { dir, hash: true });
    if (bad.length) res.problems.push(`${bad.length} 个文件的 sha256 或边界与锁不符（如 ${bad[0].path}：${bad[0].problem}）`);
  }
  try { verifyRuntimeNodeModules(dir, ROOT, rt.node); } catch (e) { res.problems.push(e.message); }
  if (!fs.existsSync(path.join(dir, 'node_modules', 'playwright-core', 'package.json'))) res.problems.push('node_modules 链接失效');
  const py = probePython(rt.python.executable);
  res.python = py ? { executable: py.executable, version: py.version, missing: missingModules(py, false) } : null;
  if (!py) res.problems.push(`记录的 Python ${rt.python.executable} 运行不了`);
  else if (res.python.missing.required.length) res.problems.push(`Python 缺少 ${res.python.missing.required.join('、')}`);
  if (res.problems.length) throw new Fail(4, `运行时不可用：${res.problems.join('；')}`, '运行 node tools/c-runtime.mjs setup --force 重建');
  env.say(`运行时可用：${rel(dir)}（lemo-opuscar@${rt.commit.slice(0, 7)}，${rt.files} 个文件；Python ${py.version} ${py.executable}）`);
  return 0;
}

// ———————————————————————————— 子进程：超时、信号、整组结束 ————————————————————————————
// 子进程单独成组（POSIX detached），超时或收到 Ctrl+C / SIGTERM 时整组结束（Windows 用 taskkill /T），不留浏览器与 ffmpeg。
// 信号由命令约定库（runCli）接住：它依次执行 onCleanup 登记的清理——这里登记"结束整组并等它退出"，再以 130 / 143 退出。
function runChild(cmd, args, { cwd, env, timeout, onCleanup = null }) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: !IS_WIN, windowsHide: true });
    child.stdout.on('data', d => process.stderr.write(d));
    child.stderr.on('data', d => process.stderr.write(d));
    let reason = null, timer = null, closed = false;
    const kill = sig => {
      if (closed || child.exitCode !== null || child.signalCode !== null) return;
      if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else { try { process.kill(-child.pid, sig); } catch { /* 已退出 */ } }
    };
    const stop = why => new Promise(done => {
      reason = reason || why;
      if (closed) return done();
      child.once('close', () => done());
      kill('SIGTERM');
      setTimeout(() => { kill('SIGKILL'); done(); }, 4000).unref();
    });
    const unregister = onCleanup ? onCleanup(() => stop('signal')) : () => {};
    if (timeout > 0) timer = setTimeout(() => { stop('timeout'); }, timeout * 1000);
    child.on('error', e => { closed = true; clearTimeout(timer); unregister(); reason = reason || 'spawn'; resolve({ code: 1, reason, error: e }); });
    child.on('close', code => { closed = true; clearTimeout(timer); unregister(); resolve({ code: code ?? 1, reason }); });
  });
}
const exitFor = r => (r.reason === 'timeout' ? 124 : r.code === 0 && !r.reason ? 0 : 1);

// sh 与 FFmpeg 按仓库统一的口径找（tools/env/lib：BEIMING_SH、FFMPEG / FFPROBE；Windows 自动找 Git for Windows 的 bin\sh.exe）
function locateSh(env = process.env) {
  const r = findSh({ env });
  if (r.path) return r.path;
  throw new Fail(3, `找不到 sh：历史作品的 build.sh 是 POSIX shell 脚本（${(r.tried || []).join('；')}）`, `${shFix()}；新片不需要 sh`);
}
function need(tool, env = process.env) {
  const bin = ffmpegBins(env)[tool];
  const r = spawnSync(bin, ['-version'], { stdio: 'ignore', windowsHide: true });
  if (r.status !== 0) throw new Fail(3, `找不到 ${tool}（${bin}）`, `装好 FFmpeg ≥ 7（带 libx264、aac）并放进 PATH，或设 ${tool.toUpperCase()} 为完整路径；见 docs/ENVIRONMENT.md`);
  return bin;
}

// ———————————————————————————— assets：上游大素材包 ————————————————————————————
function assetPacks(rtDir) {
  const f = path.join(rtDir, 'tools', 'assets.json');
  if (!fs.existsSync(f)) throw new Fail(3, `运行时里没有 tools/assets.json（${rel(rtDir)}）`, '运行时不完整：node tools/c-runtime.mjs setup --force');
  return JSON.parse(fs.readFileSync(f, 'utf8')).packs || {};
}
const instrumentsDir = rtDir => path.join(rtDir, 'core', 'audio', 'instruments');
const packInstalled = (rtDir, name) => (name.startsWith('instruments-') ? fs.existsSync(path.join(instrumentsDir(rtDir), name.slice(12)))
  : name === 'voice' ? fs.existsSync(path.join(rtDir, 'core', 'tts', 'kokoro-v1.0.onnx')) : name === 'hdri' ? fs.existsSync(path.join(rtDir, 'core', 'assets', 'polyhaven')) : false);

// 作品的声音脚本用到哪些采样乐器 → 要哪些采样库（按运行时 core/audio/sampler.py 的乐器表）
export function samplerNeeds(caseDir, rtDir) {
  const reg = path.join(rtDir, 'core', 'audio', 'sampler.py');
  if (!fs.existsSync(reg)) return { libs: [], instruments: [] };
  const src = fs.readFileSync(reg, 'utf8');
  // 库前缀：V, C, F, K, SAL = 'vsco2ce/', 'vcsl/', …；VI, VM = C + '…', C + '…'（派生前缀跟着它的库）
  const pre = {};
  for (const m of src.matchAll(/^\s*([A-Z][A-Z_]*(?:\s*,\s*[A-Z][A-Z_]*)*)\s*=\s*(.+)$/gm)) {
    const names = m[1].split(',').map(x => x.trim()), parts = m[2].split(/,(?![^(]*\))/).map(x => x.trim());
    names.forEach((n, i) => {
      const v = parts[i] || '', lit = /^'([a-z0-9]+)\/'$/.exec(v), der = /^([A-Z][A-Z_]*)\s*\+/.exec(v);
      if (lit) pre[n] = lit[1]; else if (der && pre[der[1]]) pre[n] = pre[der[1]];
    });
  }
  const table = {};
  for (const m of src.matchAll(/^\s*'([a-z0-9_]+)'\s*:\s*dict\(src=\(?\s*([A-Z][A-Z_]*)\s*\+/gm)) if (pre[m[2]]) table[m[1]] = pre[m[2]];
  const texts = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === 'out' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (e.name.endsWith('.py')) texts.push(fs.readFileSync(p, 'utf8'));
  } };
  walk(caseDir);
  const all = texts.join('\n');
  const instruments = Object.keys(table).filter(n => new RegExp(`['"]${n}['"]`).test(all)).sort();
  return { instruments, libs: [...new Set(instruments.map(n => table[n]))].sort() };
}

async function assets(o, env) {
  const { lemo, vendor } = readLock({ vendorRoot: o.vendorRoot, env: env.processEnv });
  const rtDir = runtimeDir(lemo, o.out, vendor);
  verifyLemoRuntimeDir(rtDir, lemo);
  const packs = assetPacks(rtDir);
  if (!o.packs.length) throw new Fail(2, `assets 要给包名（可选：${Object.keys(packs).join('、')}）`);
  const bad = o.packs.filter(p => !packs[p]);
  if (bad.length) throw new Fail(2, `快照的 tools/assets.json 里没有 ${bad.join('、')}（可选：${Object.keys(packs).join('、')}）`);
  const sh = locateSh(env.processEnv);
  env.data = { runtime: rel(rtDir), packs: [] };
  for (const name of o.packs) {
    const p = packs[name];
    if (packInstalled(rtDir, name)) { log(`✓ ${name} 已在运行时里`); env.data.packs.push({ name, status: 'present' }); continue; }
    log(`▶ ${name}（${(p.size / 1e6).toFixed(0)} MB，sha256 ${p.sha256.slice(0, 12)}…）`);
    const args = name.startsWith('instruments-') ? ['instruments', name.slice(12)] : [name];
    const r = await runChild(sh, ['tools/fetch.sh', ...args], { cwd: rtDir, env: { ...env.processEnv, LEMO_OPUSCAR_HOME: rtDir }, timeout: o.timeout, onCleanup: env.onCleanup });
    const code = exitFor(r);
    if (code) throw new Fail(code === 1 ? 3 : code, code === 124 ? `${name} 超过 ${o.timeout} 秒没下完，已停下` : `${name} 没有装好（退出码 ${r.code}）`, '多半是网络中断：重跑同一条命令会接着下载；校验不过说明上游换了包，这个快照的素材就取不到了。不要按提示去跑上游 setup.sh');
    env.data.packs.push({ name, status: 'installed', sha256: p.sha256 });
  }
  env.say(`采样与素材包：${env.data.packs.map(x => `${x.name}（${x.status === 'present' ? '已在' : '已装'}）`).join('、')}`);
  return 0;
}

// ———————————————————————————— build ————————————————————————————
function probeVideo(file, ffprobe = 'ffprobe') {
  const r = spawnSync(ffprobe, ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,r_frame_rate,nb_read_packets', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const s = JSON.parse(r.stdout).streams?.[0]; if (!s) return null;
  const [a, b = 1] = String(s.r_frame_rate).split('/').map(Number);
  return { width: s.width, height: s.height, fps: +(a / b).toFixed(3), frames: +s.nb_read_packets };
}

export function rewriteBuild(text, runtime) {
  const lines = text.replace(/\r\n/g, '\n').split('\n'), notes = [];
  // 第一行"纯赋值"的 LIB=…（不是 LIB="$LIB" cmd 这种给单条命令设环境变量的写法，也不是 LIB=${LIB_OVERRIDE:-$LIB}; …）
  const i = lines.findIndex(l => /^\s*LIB=("[^"]*"|'[^']*'|[^\s;#'"]+)\s*(#.*)?$/.test(l) && !/^\s*LIB=["']?\$\{?LIB\b/.test(l));
  if (i < 0) throw new Fail(4, 'build.sh 里没有 LIB= 这一行，不是 Lemo 运行时上的历史作品', '这个目录不是用 casebook restore 还原的风格实验；按它自己的说明运行');
  const old = lines[i].replace(/^\s*LIB=/, '').replace(/\s*#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
  lines[i] = `LIB='${posix(runtime).replace(/'/g, "'\\''")}'   # c-runtime：原为 ${old}`;
  if (posix(old) !== posix(runtime)) notes.push(`LIB 原指 ${old}，改指隔离运行时`);
  let out = lines.join('\n'), n = 0;
  out = out.replace(/"?\$\{?LIB\}?\/\.venv\/bin\/python"?/g, () => { n++; return '"$C_RUNTIME_PY"'; });
  if (n) notes.push(`${n} 处 $LIB/.venv/bin/python 换成 $C_RUNTIME_PY`);
  const left = [...new Set(out.match(/@@[A-Za-z0-9_]+@@/g) || [])];
  if (left.length) throw new Fail(4, `build.sh 还有没替换的还原标记 ${left.join('、')}`, '按 casebook restore 的提示重新还原（例如 @@ROG_HOST@@ 要 --rog-host）；这类作品依赖仓库外的机器，不能在这里复刻');
  return { text: out, notes };
}

// 核对还原出的案例 JS/MJS 静态或动态 import：若指向外部 Lemo 路径但不在当前已校验的隔离运行时内，拒绝执行。
export function checkRestoredImports(caseDir, rtDir) {
  const rtReal = realPathWithAncestor(rtDir);
  const caseReal = realPathWithAncestor(caseDir);
  const bad = [];
  const IMPORT_RE = /(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"\n]+)['"]/g;
  const walk = d => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'out' || e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(mjs|js|cjs)$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(IMPORT_RE)) {
          const spec = m[1];
          if (!spec.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(spec) && !spec.startsWith('file://')) continue;
          const target = spec.startsWith('file://') ? fileURLToPath(spec) : spec;
          const real = realPathWithAncestor(target);
          if (insideDir(real, rtReal) || insideDir(real, caseReal)) continue;
          bad.push({ file: posix(path.relative(caseDir, p)), spec });
        }
      }
    }
  };
  walk(caseDir);
  return bad;
}

async function build(o, env) {
  if (!o.target) throw new Fail(2, 'build 要给还原目录', '先 node tools/env/py.mjs tools/casebook.py restore <案例> --download --lemo out/runtime/lemo-bebbbe1a，再把打印出的目录传给 build');
  const dir = path.resolve(o.target);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Fail(2, `还原目录不存在：${o.target}`);
  const reportF = path.join(dir, 'ARCHIVE-RESTORED.json'), buildF = path.join(dir, 'build.sh');
  if (!fs.existsSync(reportF) || !fs.existsSync(buildF)) throw new Fail(4, `${o.target} 不是 casebook 还原出的作品目录（缺 ARCHIVE-RESTORED.json 或 build.sh）`, '用 node tools/env/py.mjs tools/casebook.py restore <案例> --download 还原');
  const report = JSON.parse(fs.readFileSync(reportF, 'utf8'));
  if (report.sourceOnly) throw new Fail(4, `${report.case} 是 --source-only 还原的：缺图片、字体等二进制素材，不能出片`, `换个目录用 --download 重新还原：node tools/env/py.mjs tools/casebook.py restore ${report.case} --download --lemo out/runtime/lemo-bebbbe1a --out <新目录>`);
  if (report.unreplacedTokens?.length) throw new Fail(4, `还原时有标记没替换：${report.unreplacedTokens.map(u => `${u.file}（${u.tokens.join('、')}）`).join('；')}`, '这类作品依赖仓库外的机器或服务，按 ARCHIVE-RESTORED.json 的说明准备');
  const { lemo, vendor } = readLock({ vendorRoot: o.vendorRoot, env: env.processEnv });
  const rtDir = runtimeDir(lemo, o.out, vendor);
  const rt = verifyLemoRuntimeDir(rtDir, lemo);
  const badImports = checkRestoredImports(dir, rtDir);
  if (badImports.length) {
    throw new Fail(
      4,
      `还原目录的脚本静态引用了隔离运行时之外的路径：${badImports.slice(0, 4).map(b => `${b.file} → ${b.spec}`).join('；')}`,
      `重新用已校验隔离运行时还原：node tools/env/py.mjs tools/casebook.py restore ${report.case} --download --lemo ${rel(rtDir)} --out <新目录>`,
    );
  }
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'cases/catalog.json'), 'utf8'));
  const c = catalog.cases.find(x => x.id === report.case);
  const master = c?.artifacts?.find(a => a.role === 'master' && a.video);
  const { text, notes } = rewriteBuild(fs.readFileSync(buildF, 'utf8'), rtDir);
  const sh = locateSh(env.processEnv); need('ffmpeg', env.processEnv); const ffprobe = need('ffprobe', env.processEnv);
  const sampler = samplerNeeds(dir, rtDir);
  const lack = sampler.libs.filter(l => !fs.existsSync(path.join(instrumentsDir(rtDir), l)));
  if (lack.length) throw new Fail(3, `${report.case} 的配乐用到采样乐器 ${sampler.instruments.join('、')}，运行时里还没有采样库 ${lack.join('、')}`,
    `先装：node tools/c-runtime.mjs assets ${lack.map(l => `instruments-${l}`).join(' ')}（每个几百 MB，sha256 锁在快照里）`);
  const py = rt.python.executable;
  const res = { case: report.case, dir: rel(dir), runtime: rel(rtDir), notes, expected: master ? { file: master.filename, ...master.video } : null };
  env.data = res;
  for (const n of notes) log(`注意：${n}`);
  if (o.dryRun) { res.script = text; log('（--dry-run：只核对与改写预览，不运行）'); return 0; }
  const script = path.join(dir, 'build.c-runtime.sh');
  fs.writeFileSync(script, text.endsWith('\n') ? text : text + '\n');
  log(`▶ 运行 ${rel(script)}（LIB=${rel(rtDir)}，Python ${py}）`);
  const t0 = Date.now();
  const childEnv = { ...env.processEnv, LEMO_OPUSCAR_HOME: rtDir, C_RUNTIME_PY: py, PYTHONDONTWRITEBYTECODE: '1',
    RENDER_SLOT_DIR: env.processEnv.RENDER_SLOT_DIR || path.join(rtDir, '.render-slots') };
  delete childEnv.LIB_OVERRIDE;   // 个别历史脚本用它改 LIB；复刻一律用隔离运行时
  const r = await runChild(sh, [posix(path.basename(script))], { cwd: dir, env: childEnv, timeout: o.timeout, onCleanup: env.onCleanup });
  const code = exitFor(r);
  res.seconds = +((Date.now() - t0) / 1000).toFixed(1);
  if (code) {
    throw new Fail(code, code === 124 ? `历史脚本超过 ${o.timeout} 秒没结束，已停下（整组子进程已结束）` : `历史脚本以 ${r.code} 退出（${r.error ? r.error.message : '见上方日志'}）`,
      code === 124 ? '加大 --timeout 重跑（0 = 不限）' : '看日志里第一处报错：缺 Python 包就用 setup --python 换解释器；缺素材就确认还原时带了 --download；网络或外部服务相关的步骤按 ARCHIVE-RESTORED.json 的说明准备');
  }
  // 核对成片：案例目录记录的规格
  const film = master ? path.join(dir, master.filename) : null;
  if (!film || !fs.existsSync(film)) throw new Fail(4, `脚本跑完但没找到成片 ${master ? master.filename : '（案例目录没记录成片文件名）'}`, '看 build.sh 最后几步写到了哪里');
  const got = probeVideo(film, ffprobe), want = master.video;
  const wantFps = (() => { const [a, b = 1] = String(want.fps).split('/').map(Number); return +(a / b).toFixed(3); })();
  res.output = { path: rel(film), sha256: sha256File(film), ...got };
  env.outputs.push({ path: rel(film), sha256: res.output.sha256, kind: 'video' });
  const diffs = [];
  if (!got) diffs.push('ffprobe 读不出画面');
  else {
    if (got.width !== want.width || got.height !== want.height) diffs.push(`尺寸 ${got.width}×${got.height}，应为 ${want.width}×${want.height}`);
    if (Math.abs(got.fps - wantFps) > 1e-3) diffs.push(`帧率 ${got.fps}，应为 ${wantFps}`);
    if (got.frames !== +want.frames) diffs.push(`帧数 ${got.frames}，应为 ${want.frames}`);
  }
  const record = { schemaVersion: 1, status: diffs.length ? 'failed' : 'passed', case: report.case, runtime: { dir: rel(rtDir), commit: rt.commit }, argv: process.argv.slice(1).map(a => (path.isAbsolute(a) ? rel(a) : a)),
    tools: { node: process.version, python: rt.python.version }, output: res.output, expected: { width: want.width, height: want.height, fps: wantFps, frames: +want.frames }, seconds: res.seconds, notes };
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  const runJson = path.join(dir, 'out', 'c-runtime-run.json');
  fs.writeFileSync(runJson, JSON.stringify(record, null, 1) + '\n');
  env.runJson = rel(runJson);
  if (diffs.length) throw new Fail(4, `成片与案例目录记录的规格不符：${diffs.join('；')}`, '对照 ARCHIVE-RESTORED.json 与 build.sh，看是不是换了帧率或尺寸');
  env.say(`复刻完成：${rel(film)}  ${got.width}×${got.height}  ${got.fps} fps  ${got.frames} 帧（与案例目录一致），用时 ${res.seconds} 秒`);
  return 0;
}

// ———————————————————————————— sy：适配页 ————————————————————————————
export function syAdapter(html, dir, baseHrefPrefix = `/${VENDOR.sy}`) {
  const prefix = String(baseHrefPrefix || `/${VENDOR.sy}`).replace(/\/+$/, '');
  const base = `<base href="${prefix}/styles/${dir}/">`;
  const force = `<script>/* 北冥适配：SY 的 Reel.scene 只在 ?render=1 时进入逐帧模式（否则按墙钟循环播放），这里在它加载前补上 */`
    + `if(!/[?&]render=/.test(location.search))history.replaceState(null,'',location.origin+location.pathname+'?render=1&rs=1');</script>`;
  const shim = `<script>/* 北冥适配：__duration / __fps / __seek → window.DUR / FPS / render，第 0 秒画好后置 READY（engine/render/page.mjs 的页面约定） */`
    + `(function(){var w=function(){if(typeof window.__seek!=='function')return setTimeout(w,5);`
    + `window.DUR=window.__duration;window.FPS=window.__fps;window.render=function(t){return window.__seek(t)};`
    + `Promise.resolve(window.__seek(0)).then(function(){window.READY=true},function(e){setTimeout(function(){throw e})})};w()})();</script>`;
  const head = /<head[^>]*>/i.exec(html);
  let out = head ? html.slice(0, head.index + head[0].length) + base + force + html.slice(head.index + head[0].length) : base + force + html;
  const body = out.toLowerCase().lastIndexOf('</body>');
  out = body >= 0 ? out.slice(0, body) + shim + out.slice(body) : out + shim;
  return out;
}

// 从可信锁清单枚举允许的 SY 风格目录名（绝不直接 readdir 挂载源，杜绝未锁 HTML 入口被执行）。
export function lockedSyDirs(syLock) {
  return [...new Set(
    (syLock.files || [])
      .map(f => /^styles\/([^/]+)\/index\.html$/.exec(f.path)?.[1])
      .filter(Boolean),
  )].sort();
}

// 沿路径向上逐段检查（止于仓库根）：拒绝仓库根下方出现符号链接或非目录路径段。
function assertNoSymlinkUnderRoot(targetPath) {
  const rootStat = fs.statSync(ROOT, { bigint: true });
  let cur = path.resolve(targetPath);
  while (true) {
    let st = null;
    try { st = fs.statSync(cur, { bigint: true }); } catch { /* 尚不存在 */ }
    if (st && sameFsStat(st, rootStat)) return;
    let lst = null;
    try { lst = fs.lstatSync(cur); } catch { /* 尚不存在 */ }
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Fail(2, `输出路径包含不允许的符号链接：${rel(cur)}`, '不要把 --out 或其子目录指向符号链接；用仓库内独立真实目录');
      }
      if (!lst.isDirectory()) {
        throw new Fail(2, `输出路径段不是目录：${rel(cur)}`, '换一个干净的 --out 目录');
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return;
    cur = parent;
  }
}

// 拒绝覆写已有符号链接文件，并以同目录独占临时文件（wx）+ renameSync 原子替换终产物。
function atomicWriteNoSymlink(filePath, content) {
  let lst = null;
  try { lst = fs.lstatSync(filePath); } catch { /* 尚不存在 */ }
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new Fail(2, `拒绝覆写符号链接目标文件：${rel(filePath)}`, '删除该符号链接或换一个干净的 --out 目录后重试');
    }
    if (!lst.isFile()) {
      throw new Fail(2, `目标路径不是普通文件：${rel(filePath)}`, '换一个干净的 --out 目录');
    }
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx' });
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
    throw e;
  }
}

// 始终按仓内可信锁逐文件校验，并按清单摘要原子发布不可变暂存副本到 <out>/_vendor/sy-<manifest16>/；
// 复用前校验暂存目录本身不为符号链接且全部锁文件 SHA256 一致，发布时先写入独立临时目录再原子 rename，避免等长篡改复用与并发空窗。
function stageVerifiedSy(syPkg, lock, base) {
  const manifest = manifestOf(lock.files);
  const bad = verifyVendorPackage(syPkg.dir, lock, { hash: true });
  if (bad.length) {
    throw new Fail(4, `sy-style-100 与可信锁 lock.json 不一致（${bad.length} 处）：${bad.slice(0, 8).map(b => `${b.path}（${b.problem}）`).join('；')}${bad.length > 8 ? '……' : ''}`,
      `同步源码包到 lock.json 锁定的提交 ${lock.commit.slice(0, 7)}，或取消 ${VENDOR_ENV} 回落到仓内 cases/vendor`);
  }
  const vendorOut = path.join(base, '_vendor');
  let vendorOutLst = null;
  try { vendorOutLst = fs.lstatSync(vendorOut); } catch { /* 尚不存在 */ }
  if (vendorOutLst && (vendorOutLst.isSymbolicLink() || !vendorOutLst.isDirectory())) {
    throw new Fail(4, `暂存根路径非法（不得为符号链接或非目录）：${rel(vendorOut)}`, '删除异常的 _vendor 路径或换一个干净的 --out 目录');
  }
  const staged = path.join(vendorOut, `sy-${manifest.slice(0, 16)}`);
  let stagedLst = null;
  try { stagedLst = fs.lstatSync(staged); } catch { /* 尚不存在 */ }
  if (stagedLst) {
    if (stagedLst.isSymbolicLink() || !stagedLst.isDirectory()) {
      throw new Fail(4, `已有不可变暂存目录非法（不得为符号链接或非目录）：${rel(staged)}`, '删除异常的暂存路径后重试，或换一个干净的 --out 目录');
    }
    const stagedBad = verifyVendorPackage(staged, lock, { hash: true });
    if (stagedBad.length === 0) return staged;
    throw new Fail(4, `已有不可变暂存副本校验失败（${rel(staged)}，${stagedBad.length} 处）：${stagedBad.slice(0, 4).map(b => `${b.path}（${b.problem}）`).join('；')}`,
      '删除损坏的暂存目录后重试，或换一个干净的 --out 目录');
  }
  fs.mkdirSync(vendorOut, { recursive: true });
  const tmp = path.join(vendorOut, `tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    copyLockedFiles(syPkg.dir, tmp, lock.files);
    const checkTmp = verifyVendorPackage(tmp, lock, { hash: true });
    if (checkTmp.length) {
      throw new Fail(4, `暂存副本自检失败（${checkTmp.length} 处）：${checkTmp[0].path}（${checkTmp[0].problem}）`, '重试或检查磁盘状态');
    }
    try {
      fs.renameSync(tmp, staged);
    } catch (e) {
      let racedLst = null;
      try { racedLst = fs.lstatSync(staged); } catch { /* 忽略 */ }
      if (racedLst && !racedLst.isSymbolicLink() && racedLst.isDirectory() && verifyVendorPackage(staged, lock, { hash: true }).length === 0) {
        fs.rmSync(tmp, { recursive: true, force: true });
        return staged;
      }
      throw e;
    }
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return staged;
}

async function sy(o, env) {
  if (!o.target) throw new Fail(2, 'sy 要给风格编号或目录名，例如 18 或 18-ink');
  const { sy: lock, vendor } = readLock({ vendorRoot: o.vendorRoot, env: env.processEnv });
  const syPkg = resolveVendorPackage(vendor, lock, { root: ROOT });
  const dirs = lockedSyDirs(lock);
  const key = o.target.replace(/^sy[/-]/i, '');
  const dir = dirs.find(d => d === key) || dirs.find(d => d.split('-')[0] === key.padStart(2, '0'));
  if (!dir) throw new Fail(2, `可信锁里的 SY 风格没有 ${o.target}`, `可选：${dirs.join('、')}`);
  const base = path.resolve(o.out || path.join(ROOT, 'out', 'runtime', `sy-${lock.commit.slice(0, 8)}`));
  const page = path.join(base, dir);
  const vendorOut = path.join(base, '_vendor');
  const rootReal = realPathWithAncestor(ROOT);
  const baseReal = realPathWithAncestor(base);
  const pageReal = realPathWithAncestor(page);
  const vendorOutReal = realPathWithAncestor(vendorOut);
  const forbidden = [
    [path.join(ROOT, 'cases'), 'cases/ 只读归档'],
    [vendor.dir, '源码包挂载根目录'],
    [vendor.realDir, '源码包挂载根目录'],
    [syPkg.dir, 'sy-style-100 挂载源'],
    [syPkg.realDir, 'sy-style-100 挂载源'],
  ];
  for (const [fPath, label] of forbidden) {
    if (pathsOverlap(base, fPath) || pathsOverlap(page, fPath) || pathsOverlap(vendorOut, fPath)) {
      throw new Fail(2, `适配页或暂存目录不得与${label}重叠（收到 ${base}）`, '挂载源只读；用默认的 out/runtime/ 或仓库内独立空目录');
    }
  }
  if (!insideDir(baseReal, rootReal) || !insideDir(pageReal, rootReal) || !insideDir(vendorOutReal, rootReal)) {
    throw new Fail(2, `适配页输出目录必须位于仓库根内（收到 ${page}）`, 'engine/render 只服务仓库根；用默认的 out/runtime/');
  }
  assertNoSymlinkUnderRoot(base);
  assertNoSymlinkUnderRoot(page);
  assertNoSymlinkUnderRoot(vendorOut);
  const stagedDir = stageVerifiedSy(syPkg, lock, base);
  const baseHrefPrefix = `/${rel(stagedDir)}`;
  const entryRel = `styles/${dir}/index.html`;
  const entryLock = (lock.files || []).find(f => f.path === entryRel);
  const html = readVerifiedVendorFile(stagedDir, entryRel, entryLock?.sha256);
  fs.mkdirSync(page, { recursive: true });
  assertNoSymlinkUnderRoot(page);
  atomicWriteNoSymlink(path.join(page, 'index.html'), syAdapter(html, dir, baseHrefPrefix));
  const srcLabel = syPkg.relToRepo || posix(syPkg.dir);
  atomicWriteNoSymlink(path.join(page, 'ADAPTER.md'), `# SY ${dir} 的适配页（生成物）\n\n由 \`node tools/c-runtime.mjs sy ${dir}\` 生成：页面原样取自只读快照 \`${srcLabel}/styles/${dir}/\`（sy-style-100@${lock.commit.slice(0, 7)}，MIT，肖雄 XIAOXIONG），经可信锁校验并暂存至 \`${rel(stagedDir)}/\`，只加了 \`<base>\`、强制 \`?render=1\` 和把 \`__seek\` 挂成 \`render(t)\` 的两段脚本。不要提交；方法与署名见 routes/c-style/STYLES.md。\n`);
  env.outputs.push({ path: rel(path.join(page, 'index.html')), sha256: sha256File(path.join(page, 'index.html')), kind: 'adapter-page' });
  const res = {
    style: `sy/${dir}`, page: rel(page), source: `sy-style-100@${lock.commit.slice(0, 7)}`, license: 'MIT',
    vendor: { source: vendor.source, external: vendor.isExternal, staged: true, stagedDir: rel(stagedDir), baseHref: `${baseHrefPrefix}/styles/${dir}/` },
  };
  env.data = res;
  env.warnings.push({ code: 'contract.sy-fonts', message: 'SY 页面用本机字体名（Noto CJK、Inter 等），不随库分发：换机器字形会变；也未经北冥的确定性核对', hint: '只取方法，或在作品里换成带许可的网页字体' });
  log(`适配页：${rel(page)}/index.html`);
  const node = process.execPath, size = ['--size', '1920x1080'];
  if (o.still.length) {
    const r1 = await runChild(node, [path.join(ROOT, 'engine/render/still.mjs'), page, ...o.still.map(String), ...size, '--out', path.join(page, 'out', 'stills')], { cwd: ROOT, env: env.processEnv, timeout: o.timeout, onCleanup: env.onCleanup });
    if (exitFor(r1)) throw new Fail(exitFor(r1), `静帧渲染失败（退出码 ${r1.code}）`, '看上方日志；WebGL 风格在软件渲染下会很慢，检查 BEIMING_ANGLE');
    for (const t of o.still) { const f = fs.readdirSync(path.join(page, 'out', 'stills')).find(x => x === `s_${t}.jpg`); if (f) env.outputs.push({ path: rel(path.join(page, 'out', 'stills', f)), sha256: sha256File(path.join(page, 'out', 'stills', f)), kind: 'still' }); }
  }
  if (o.video) {
    const vid = path.join(page, 'out', 'video.mp4');
    const r2 = await runChild(node, [path.join(ROOT, 'engine/render/video.mjs'), page, ...size, '--out', vid], { cwd: ROOT, env: env.processEnv, timeout: o.timeout, onCleanup: env.onCleanup });
    if (exitFor(r2)) throw new Fail(exitFor(r2), `整片渲染失败（退出码 ${r2.code}）`, '看上方日志');
    res.output = { path: rel(vid), ...probeVideo(vid, ffmpegBins(env.processEnv).ffprobe) };
    env.outputs.push({ path: rel(vid), sha256: sha256File(vid), kind: 'video' });
  }
  if (!o.still.length && !o.video) log(`下一步：node engine/render/still.mjs ${rel(page)} 0.5 --size 1920x1080，或 node tools/c-runtime.mjs sy ${dir} --video`);
  return 0;
}

// ———————————————————————————— 命令行（docs/CLI.md，core/foundation/cli.mjs） ————————————————————————————
// 每个子命令认哪些选项；写给别的子命令的选项按用法错误（退出 2）处理，不悄悄忽略
const ALLOW = {
  setup: ['python', 'venv', 'music', 'force', 'dry-run', 'out', 'vendor-root'],
  status: ['out', 'verify', 'vendor-root'],
  assets: ['out', 'timeout', 'vendor-root'],
  build: ['timeout', 'dry-run', 'out', 'vendor-root'],
  sy: ['still', 'video', 'out', 'timeout', 'vendor-root'],
};
const SUBS = Object.keys(ALLOW);

export const command = defineCommand({
  name: 'c-runtime',
  summary: 'C 路线历史复刻：按固定快照建隔离运行时、装大素材包、重跑还原出的作品、给 SY 风格生成适配页',
  usage: [
    'node tools/c-runtime.mjs setup [--python <解释器>] [--venv] [--music] [--force] [--dry-run] [--out <运行时目录>] [--vendor-root <目录>]',
    'node tools/c-runtime.mjs status [--out <运行时目录>] [--verify] [--vendor-root <目录>]',
    'node tools/c-runtime.mjs assets <包…> [--out <运行时目录>] [--timeout 秒] [--vendor-root <目录>]',
    'node tools/c-runtime.mjs build <还原目录> [--timeout 秒] [--dry-run] [--out <运行时目录>] [--vendor-root <目录>]',
    'node tools/c-runtime.mjs sy <编号|目录名> [--still 0.5,2] [--video] [--out <目录>] [--timeout 秒] [--vendor-root <目录>]',
  ],
  description: [
    'setup   在 out/runtime/lemo-<提交前 8 位>/ 建 Lemo 运行时（核对快照 → 复制锁里的文件 → 链接根 node_modules 或 isolated 独立 node_modules → 选 Python → 写 runtime.json）',
    'status  只读核对运行时；--verify 逐文件重算 sha256',
    'assets  按快照里锁好的 sha256 下载采样乐器等大素材包（例：assets instruments-vcsl instruments-vsco2ce）',
    'build   重跑 casebook 还原出的作品（改写成 build.c-runtime.sh 再运行），按案例目录核对成片规格，运行记录写 out/c-runtime-run.json',
    'sy      SY 风格（__seek 契约）生成能交给 engine/render 的适配页，可顺带渲静帧或整片',
    '外部源码包挂载：支持 --vendor-root <目录> 或 BEIMING_VENDOR_ROOT 环境变量，默认优雅回落到仓内 cases/vendor；挂载目录仍按 cases/vendor/lock.json 逐文件校验。',
    '不联网拉代码、不改 cases/vendor 与 cases/source、不读写家目录；不要运行 vendor 自带的 setup.sh。完整步骤见 routes/c-style/REPLICATE.md',
  ],
  positionals: [
    { name: 'sub', label: '<子命令>', describe: `${SUBS.join(' / ')}`, required: true },
    { name: 'rest', label: '[目标…]', describe: 'build 的还原目录、sy 的风格编号、assets 的包名', required: false, variadic: true },
  ],
  options: {
    python: { type: 'string', arg: '<解释器>', describe: 'setup：指定 Python（默认按 tools/env/py.mjs 的顺序找）' },
    venv: { type: 'boolean', describe: 'setup：在运行时目录建 .venv，按上游 requirements 安装（要联网）' },
    music: { type: 'boolean', describe: 'setup：把 numba（拨弦乐器 pluck.py）也当必需' },
    force: { type: 'boolean', describe: 'setup：清单一致也重建（已下载的素材包保留）' },
    'dry-run': { type: 'boolean', describe: 'setup / build：只核对与预览，不写文件、不运行' },
    out: { type: 'string', arg: '<目录>', describe: '运行时目录（默认 out/runtime/lemo-<提交>/；sy 是适配页的上级目录）' },
    'vendor-root': { type: 'string', arg: '<目录>', describe: `外部源码包根目录（覆盖 ${VENDOR_ENV}；默认回落到仓内 cases/vendor）` },
    verify: { type: 'boolean', describe: 'status：逐文件重算 sha256' },
    timeout: { type: 'integer', arg: '<秒>', min: 0, example: 3600, describe: 'assets / build / sy：子进程上限（默认 3600，0 不限），超时整组结束、退出 124' },
    still: { type: 'string', arg: '<秒,秒…>', describe: 'sy：渲这几个时刻的静帧' },
    video: { type: 'boolean', describe: 'sy：渲整片' },
  },
  exitCodes: { 0: '成功', 1: '历史脚本或渲染出错', 2: '用法错误', 3: '环境或依赖缺失', 4: '核对不通过', 5: '运行时目录正被占用', 124: '超时', 130: '收到 SIGINT（已清理）', 143: '收到 SIGTERM（已清理）' },
  examples: [
    'node tools/c-runtime.mjs setup --dry-run',
    'node tools/c-runtime.mjs build out/casebook/style-test-66/76-circuit-board --dry-run',
    'node tools/c-runtime.mjs sy 18-ink --still 2,8.5 --json',
  ],
  run,
});

const given = (opts, name) => {
  const o = command.options[name];
  return o.type === 'boolean' ? opts[name] === true : opts[name] !== null && opts[name] !== undefined;
};

/** 解析结果 → 子命令用的选项对象；子命令、目标个数、选项与子命令不配都在这里报用法错误（退出 2）。 */
function toOptions({ opts, args }) {
  const sub = args.sub, rest = args.rest || [];
  if (!ALLOW[sub]) throw new CliError('usage.unknown-subcommand', `不认识的子命令 ${sub}（可用：${SUBS.join('、')}）`, '用法见 --help');
  const wrong = Object.keys(command.options).filter(n => !['json', 'quiet', 'help', 'version'].includes(n) && given(opts, n) && !ALLOW[sub].includes(n));
  if (wrong.length) throw new CliError('usage.option-not-for-subcommand', `${sub} 不认识选项 ${wrong.map(n => `--${n}`).join(' ')}（可用：${ALLOW[sub].map(n => `--${n}`).join(' ')}）`, '每个子命令的选项见 --help');
  if ((sub === 'setup' || sub === 'status') && rest.length) throw new CliError('usage.extra-argument', `多余的参数：${rest.join(' ')}`, `${sub} 不带位置参数`);
  if ((sub === 'build' || sub === 'sy') && rest.length > 1) throw new CliError('usage.extra-argument', `多余的参数：${rest.slice(1).join(' ')}`, `${sub} 只接一个目标`);
  let still = [];
  if (given(opts, 'still')) {
    still = String(opts.still).split(',').map(s => s.trim()).filter(Boolean);
    if (!still.length || still.some(s => !/^\d+(\.\d+)?$/.test(s))) throw new CliError('usage.bad-value', `--still 要写成逗号分隔的秒数，例如 0.5,2（收到 ${opts.still}）`, '例：--still 0.5,2');
  }
  return {
    cmd: sub, target: sub === 'build' || sub === 'sy' ? rest[0] ?? null : null, packs: sub === 'assets' ? rest : [],
    python: opts.python, venv: opts.venv, music: opts.music, force: opts.force, dryRun: opts['dry-run'], out: opts.out,
    vendorRoot: opts['vendor-root'] ?? null,
    verify: opts.verify, timeout: opts.timeout ?? 3600, still, video: opts.video, json: opts.json,
  };
}

/** 只解析不运行（给测试与别的工具用）：返回选项对象；用法错误抛 CliError（exitCode 2）。 */
export function parse(argv) {
  return toOptions(parseArgs(command, argv));
}

async function run(ctx) {
  const o = toOptions(ctx);
  log = msg => ctx.log.info(msg);
  const env = {
    processEnv: ctx.env, onCleanup: ctx.onCleanup, outputs: [], data: null, runJson: null,
    warnings: { push: w => ctx.warn(w.code ?? 'warning', w.message ?? String(w), w.hint ?? null) },
    say: text => ctx.out(text),
  };
  const fn = { setup, status, assets, build, sy }[o.cmd];
  const exitCode = await fn(o, env);
  return { exitCode, data: env.data, outputs: env.outputs, runJson: env.runJson };
}

if (isMain(import.meta.url)) runCli(command);
