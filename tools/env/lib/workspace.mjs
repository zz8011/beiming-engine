// 北冥 · 把安装包里的引擎文件放进做片目录、随版本更新、连上依赖（做片目录是什么见 core/foundation/workspace.mjs）。
//   engineFiles(source)              安装包里要放进做片目录的文件 → Map<相对路径, 源文件>
//   planSync(root, source)           算一遍要写、要删、要备份、有冲突的文件，不动盘
//   syncWorkspace(root, source)      照计划做；有重名冲突时一个文件都不写
//   linkDependencies(root, source)   node_modules → 安装包的依赖目录（Windows 用目录联接，不要管理员权限）
//   ensureCurrent(root, source)      每条做片命令之前：版本一致、文件齐全就过，装了新版就换文件，缺了的补回（别的不动），装的更旧就拒绝
// films/、下载的共享贴图、.venv 和使用者自己加的文件都不在清单里，从不改动。复制按「写临时文件再改名」，中断后重跑接着做。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { atomicTempPath, atomicWriteJson, renameWithRetry } from '../../../core/foundation/atomic-fs.mjs';
import {
  BACKUP_DIR,
  BACKUP_VERSION_RE,
  MARKER,
  PACKAGE,
  fileSha256,
  isProtectedTopLevel,
  isSafeWorkspacePath,
  isValidSemver,
  readWorkspace,
} from '../../../core/foundation/workspace.mjs';
import { CliError, EXIT } from './cli.mjs';
import { resolvePackageJson } from './pkg.mjs';

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const posix = (p) => p.split(path.sep).join('/');
/** 安装包根目录下只有这几个文件要放进去；其余（README、插件清单等）做片用不上，还容易和使用者自己的重名。 */
const ROOT_FILES = ['package.json', 'requirements.lock', 'requirements.txt', 'THIRD-PARTY.md'];
/** 只在没有时放一份，之后归使用者（可以往里加自己的规矩）。底稿不叫 AGENTS.md / CLAUDE.md：在引擎目录里会被 agent 工具当成指令自动读进去。 */
const SEEDS = { 'AGENTS.md': 'agents.txt', 'CLAUDE.md': 'claude.txt', '.gitignore': 'gitignore.txt' };
const SEED_DIR = 'tools/env/workspace';

function resolveWorkspaceRoot(root) {
  return fs.realpathSync.native(path.resolve(root));
}

function isStrictlyInside(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function hasSymlinkSegment(base, rel) {
  let cur = base;
  for (const seg of rel.split('/')) {
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function assertSafePath(rootReal, rel, { label = rel, base = rootReal } = {}) {
  if (!isSafeWorkspacePath(rel)) {
    throw new CliError(EXIT.CONTRACT, 'contract.workspace-path', `拒绝不安全的做片目录路径：${label}`, '检查 .beiming-workspace.json 或重新运行 beiming setup');
  }
  if (base !== rootReal) {
    if (!isStrictlyInside(rootReal, base)) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-path', `拒绝越界路径：${label}`, '检查做片目录结构后重试');
    }
    const baseRel = posix(path.relative(rootReal, base));
    if (hasSymlinkSegment(rootReal, baseRel)) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-symlink', `拒绝跟随符号链接：${baseRel}`, '移除做片目录里的符号链接后重试');
    }
  }
  const parts = rel.split('/');
  let cur = base;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    if (!isStrictlyInside(base, cur)) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-path', `拒绝越界路径：${label}`, '检查做片目录结构后重试');
    }
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-symlink', `拒绝跟随符号链接：${posix(path.relative(rootReal, cur))}`, '移除做片目录里的符号链接后重试');
    }
    if (i < parts.length - 1 && !st.isDirectory()) break;
  }
  return path.join(base, ...parts);
}

export function engineFiles(source) {
  const out = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.set(posix(path.relative(source, abs)), abs);
    }
  };
  for (const e of fs.readdirSync(source, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(path.join(source, e.name));
    else if (ROOT_FILES.includes(e.name)) out.set(e.name, path.join(source, e.name));
  }
  return out;
}

/** 目标位置现在是什么：文件的 sha256；没有是 null；被目录占着或上级是个文件是 'blocked'；遇符号链接拒绝。 */
function present(rootReal, rel) {
  const abs = assertSafePath(rootReal, rel);
  try { return fileSha256(abs); } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e.code === 'EISDIR' || e.code === 'ENOTDIR') return 'blocked';
    throw e;
  }
}

export function planSync(root, source, { missingOnly = false } = {}) {
  const rootReal = resolveWorkspaceRoot(root);
  const { version } = readJson(path.join(source, 'package.json'));
  if (!isValidSemver(version)) {
    throw new CliError(EXIT.CONTRACT, 'contract.workspace-version', `安装包版本号不合法：${version}`, `重新安装 ${PACKAGE}`);
  }
  let previous;
  // 标记坏了：分不清哪些被改过，和安装包不一样的都当成改过的，先另存再换；符号链接绝不吞掉
  try { previous = readWorkspace(rootReal); } catch (e) { if (e.code !== 'contract.workspace-marker') throw e; previous = { version: null, files: {} }; }
  const sources = engineFiles(source);
  const files = {}, write = [], backup = [], conflicts = [];
  for (const [rel, abs] of [...sources].sort(([a], [b]) => (a < b ? -1 : 1))) {
    files[rel] = fileSha256(abs);
    const now = present(rootReal, rel);
    if (now === files[rel]) continue;
    if (now === 'blocked' || (now && !previous)) { conflicts.push(rel); continue; }
    if (now && missingOnly) continue;
    if (now && (!Object.hasOwn(previous.files, rel) || previous.files[rel] !== now)) backup.push(rel);
    write.push(rel);
  }
  const remove = [];
  for (const rel of Object.keys(previous?.files ?? {})) {
    if (!isSafeWorkspacePath(rel)) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-path', `拒绝不安全的做片目录路径：${rel}`, '检查 .beiming-workspace.json 或重新运行 beiming setup');
    }
    if (sources.has(rel)) continue;
    const now = present(rootReal, rel);
    if (!now || now === 'blocked') continue;
    if (previous.files[rel] !== now) backup.push(rel);
    remove.push(rel);
  }
  const bytes = write.reduce((n, rel) => n + fs.statSync(sources.get(rel)).size, 0);
  return { version, previous: previous?.version ?? null, sources, files, write, remove, backup, conflicts, bytes };
}

export async function syncWorkspace(root, source, opts) {
  try { return await sync(root, source, opts); } catch (e) {
    if (!e.syscall || e instanceof CliError) throw e;
    throw new CliError(EXIT.ENV, 'env.workspace-write', `引擎文件没放完：${e.message}`, '确认磁盘没满、这个文件夹能写，再运行一次，会接着放完；films/ 没有动');
  }
}

async function sync(root, source, opts) {
  const rootReal = resolveWorkspaceRoot(root);
  const plan = planSync(rootReal, source, opts);
  if (plan.conflicts.length) {
    const some = plan.conflicts.slice(0, 6).join('、') + (plan.conflicts.length > 6 ? ` 等 ${plan.conflicts.length} 个` : '');
    throw new CliError(EXIT.CONTRACT, 'contract.workspace-conflict', `这个文件夹里已经有和引擎文件重名的东西：${some}。没有写入任何文件`,
      '换一个空文件夹再运行 beiming setup；要接着做原来的片子，把原来的 films/ 整个拷过去');
  }
  let backupDir = null;
  if (plan.backup.length) {
    const backupVersion = isValidSemver(plan.previous) && BACKUP_VERSION_RE.test(plan.previous) ? plan.previous : 'unknown';
    backupDir = `${BACKUP_DIR}/${backupVersion}-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}`;
    const backupRoot = path.join(rootReal, BACKUP_DIR);
    const backupBase = path.join(rootReal, backupDir);
    if (!isStrictlyInside(rootReal, backupRoot) || !isStrictlyInside(backupRoot, backupBase)) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-path', `拒绝越界的备份目录：${backupDir}`, '检查 .beiming-workspace.json 或重新运行 beiming setup');
    }
    for (const rel of plan.backup) {
      const from = assertSafePath(rootReal, rel);
      const to = assertSafePath(rootReal, rel, { label: `${backupDir}/${rel}`, base: backupBase });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      // 不盖已有的：两个终端同时碰上升级时，先存下的那份才是使用者改过的
      try { fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
  }
  const writeMarker = () => {
    const markerPath = path.join(rootReal, MARKER);
    if (fs.lstatSync(markerPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new CliError(EXIT.CONTRACT, 'contract.workspace-symlink', `拒绝写入符号链接标记：${MARKER}`, '移除该符号链接后重试');
    }
    return atomicWriteJson(markerPath, {
      $comment: '北冥做片目录的标记，beiming 自己维护：引擎版本和放进来的文件。films/ 是你的作品，不在这里面，升级从不改动。',
      schemaVersion: 1, version: plan.version, files: plan.files,
    });
  };
  // 头一次放：先写清单，放到一半断了、换个版本再来，也认得出哪些是自己放的。升级：最后写，没换完的还要靠旧清单认
  if (!plan.previous) await writeMarker();
  for (const rel of plan.write) {
    const from = plan.sources.get(rel), to = assertSafePath(rootReal, rel), tmp = atomicTempPath(to);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, tmp);
    try { await renameWithRetry(tmp, to); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  }
  for (const rel of plan.remove) {
    const target = assertSafePath(rootReal, rel);
    fs.rmSync(target, { force: true });
    for (let dir = path.dirname(target); isStrictlyInside(rootReal, dir); dir = path.dirname(dir)) {
      const dirRel = posix(path.relative(rootReal, dir));
      if (isProtectedTopLevel(dirRel.split('/')[0]) && path.dirname(dir) === rootReal) break;
      if (hasSymlinkSegment(rootReal, dirRel)) break;
      try { fs.rmdirSync(dir); } catch { break; }   // 里面还有使用者自己的文件就留着
    }
  }
  fs.mkdirSync(path.join(rootReal, 'films'), { recursive: true });
  for (const [to, from] of Object.entries(SEEDS)) {
    const target = assertSafePath(rootReal, to);
    try { fs.copyFileSync(path.join(source, SEED_DIR, from), target, fs.constants.COPYFILE_EXCL); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (plan.previous) await writeMarker();
  return { ...plan, backupDir };
}

/** 安装包的依赖装在哪个 node_modules 里：npm 全局装在包自己下面；装进项目、npx、pnpm 和包平级（pnpm 那里是一排链接）。 */
function dependencyDir(source) {
  const { dependencies = {}, optionalDependencies = {} } = readJson(path.join(source, 'package.json'));
  const found = (name) => resolvePackageJson(source, name);
  const missing = Object.keys(dependencies).filter((name) => !found(name));
  const names = [...Object.keys(dependencies), ...Object.keys(optionalDependencies).filter(found)];
  const dir = [path.join(source, 'node_modules'), path.dirname(source)].find((d) => names.every((name) => fs.existsSync(path.join(d, name, 'package.json'))));
  if (missing.length || !dir) {
    throw new CliError(EXIT.ENV, 'env.workspace-dependencies', missing.length ? `安装包缺依赖：${missing.join('、')}` : '安装包的依赖和别的项目混装在几个目录里，连不成一个',
      `单独全局装一份：npm install -g ${PACKAGE}`);
  }
  return dir;
}

export function linkDependencies(root, source) {
  const target = dependencyDir(source), link = path.join(root, 'node_modules');
  const stat = fs.lstatSync(link, { throwIfNoEntry: false });
  // 使用者在这里自己跑过 npm install：node_modules 是真目录，里面就有依赖，不去动它
  if (stat && !stat.isSymbolicLink()) return { target: link, changed: false };
  if (stat) {
    let now = null;
    try { now = fs.realpathSync(link); } catch { /* 指向的安装位置已经不在了 */ }
    if (now === fs.realpathSync(target)) return { target, changed: false };
    fs.unlinkSync(link);
  }
  try { fs.symlinkSync(target, link, 'junction'); } catch (e) {
    throw new CliError(EXIT.ENV, 'env.workspace-link', `这个位置建不了目录链接（${e.code ?? e.message}），多半是网络共享盘或 U 盘`, '换到本机硬盘上的文件夹再运行 beiming setup');
  }
  return { target, changed: true };
}

/** beiming setup 要把哪个文件夹变成做片目录：不许是家目录或盘的根（刚打开终端就停在那里，会撒进去上千个文件）。 */
export function assertUsableFolder(root) {
  const dir = fs.realpathSync(root);
  if (dir === fs.realpathSync(os.homedir()) || path.dirname(dir) === dir) {
    throw new CliError(EXIT.USAGE, 'usage.workspace-folder', `${root} 不适合直接当做片目录`, '先建一个放片子的文件夹并进到里面：mkdir 我的片子，再 cd 我的片子，然后运行 beiming setup');
  }
}

/** 版本先后（负数：a 更旧）；预发布版排在同号正式版前面。 */
export function compareVersions(a, b) {
  const parse = (v) => { const [core, pre = ''] = v.split('+')[0].split(/-(.*)/s); return { core: core.split('.').map(Number), pre }; };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if ((x.core[i] ?? 0) !== (y.core[i] ?? 0)) return (x.core[i] ?? 0) - (y.core[i] ?? 0);
  if (x.pre === y.pre) return 0;
  if (!x.pre || !y.pre) return x.pre ? -1 : 1;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true });
}

export async function ensureCurrent(root, source) {
  const rootReal = resolveWorkspaceRoot(root);
  const ws = readWorkspace(rootReal);
  if (!ws) {
    throw new CliError(EXIT.CONTRACT, 'contract.workspace-marker', `${path.join(rootReal, MARKER)} 不存在，认不出这个做片目录是哪一版`, '再运行一次 beiming setup：引擎文件重新放一遍，和安装包不一样的先另存到 engine-backup/，films/ 不会动');
  }
  const { version: have, files } = ws;
  const installed = readJson(path.join(source, 'package.json')).version;
  if (!isValidSemver(installed)) {
    throw new CliError(EXIT.CONTRACT, 'contract.workspace-version', `安装包版本号不合法：${installed}`, `重新安装 ${PACKAGE}`);
  }
  const order = compareVersions(installed, have);
  if (order < 0) {
    throw new CliError(EXIT.ENV, 'env.workspace-newer', `这个做片目录用的是 ${have}，本机装的 beiming 是 ${installed}，比它旧`,
      `升级本机：npm install -g ${PACKAGE}@${have}；确实要退回 ${installed}，就在这个目录里运行 beiming setup`);
  }
  let note = null;
  const lost = Object.keys(files).filter((rel) => {
    const abs = assertSafePath(rootReal, rel);
    try { return !fs.lstatSync(abs, { throwIfNoEntry: false }); } catch (e) { if (e.code === 'ENOTDIR') return true; throw e; }
  }).length;
  if (order > 0 || lost) {
    const r = await syncWorkspace(rootReal, source, { missingOnly: order === 0 });
    note = `${order > 0 ? `引擎文件已从 ${have} 换成 ${installed}` : `引擎文件缺了 ${lost} 个，已从安装包补回`}，films/ 没有动${r.backupDir ? `；你改过的 ${r.backup.length} 个引擎文件另存在 ${r.backupDir}/` : ''}`;
  }
  linkDependencies(rootReal, source);
  return note;
}
