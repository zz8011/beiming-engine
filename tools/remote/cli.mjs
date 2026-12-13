#!/usr/bin/env node
// 北冥仓库 · 控制机 ↔ 工作站协作：让另一台机器按指定提交运行仓库命令（自检、建环境、出片），实时转发日志，取回产物并逐个核对 sha256。
//   node tools/remote/cli.mjs machines                                   列出机器档案
//   node tools/remote/cli.mjs check  <机器>                              连得上吗、远端 node / git / 显卡
//   node tools/remote/cli.mjs setup  <机器> [--commit <rev>]             在远端按该提交的锁文件建环境
//   node tools/remote/cli.mjs doctor <机器> [--commit <rev>] [--route a|b|c] [--gpu required]
//   node tools/remote/cli.mjs render <机器> films/<名> [--commit <rev>] [--profile <档位>]   用 tools/film/cli.mjs build 出片并取回
//   node tools/remote/cli.mjs run    <机器> [--commit <rev>] [--fetch <路径或模式>]… -- <命令…>
//   node tools/remote/cli.mjs compare <左运行记录.json> <右运行记录.json>
//   node tools/remote/cli.mjs cleanup <机器> [--run <run-id>] [--all]
//   node tools/remote/cli.mjs fetch   <机器> --run <run-id>                本机缺运行记录、记录标着不完整或产物没取全时，从工作站取回记录与产物（逐个核对）
// 机器档案在仓库外（BEIMING_MACHINES 或 ~/.config/beiming/machines.json），也可以用 --ssh / --shell / --root 临时给出；格式见 tools/remote/README.md。
// 做法：git bundle 只发远端缺的提交 → 远端缓存仓库里按 sha 建独立工作树 → 整机槽位锁 → （setup）→ 运行命令 → 产物与运行记录回传 → 本地核对 sha256 → 删除远端工作树。
// 退出码：远端命令的退出码原样返回；0 成功；2 用法错误；3 连不上或远端缺工具；5 远端槽位被占；1 传输或核对失败；130/143 中断（远端随即停止并清理）。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, CliError, runCli, isMain, log, usageError, onCleanup, choice } from '../env/lib/cli.mjs';
import { resolveMachine, loadMachines, machinesFile } from './lib/profiles.mjs';
import { makeTransport, killTransports, retrySharing, STOP_REPORT_MS } from './lib/transport.mjs';
import { encodeToken } from './lib/shell.mjs';
import { compareRuns } from './lib/compare.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const AGENT = path.join(ROOT, 'tools', 'remote', 'agent.mjs');
// 清理按登记的倒序执行：先停传输进程，再删本次下载自己建的临时文件
onCleanup(() => { if (partInFlight) fs.rmSync(partInFlight, { force: true }); });
onCleanup(() => killTransports());

const HELP = `北冥仓库 · 控制机 ↔ 工作站

用法：
  node tools/remote/cli.mjs machines [--json]
  node tools/remote/cli.mjs check   <机器> [--json]
  node tools/remote/cli.mjs setup   <机器> [--commit <rev>] [--json]
  node tools/remote/cli.mjs doctor  <机器> [--commit <rev>] [--route a|b|c] [--gpu required] [--json]
  node tools/remote/cli.mjs render  <机器> films/<名> [--commit <rev>] [--profile <档位>] [--json]
  node tools/remote/cli.mjs run     <机器> [--commit <rev>] [--fetch <路径或模式>]… [--dest <本地目录>] -- <命令…>
  node tools/remote/cli.mjs compare <左运行记录.json> <右运行记录.json> [--mode strict|inventory|tolerance] [--min-psnr <dB>] [--max-lufs-diff <LUFS>] [--max-peak-diff <dB>] [--max-duration-diff <sec>] [--left-root <目录>] [--right-root <目录>] [--json]
  node tools/remote/cli.mjs cleanup <机器> [--run <run-id>] [--all] [--json]
  node tools/remote/cli.mjs fetch   <机器> --run <run-id> [--json]      本机缺记录、记录不完整或产物没取全时从工作站取回并核对

通用选项：
  --commit <rev>      在远端运行的提交（默认 HEAD）；工作区有未提交改动时拒绝，除非加 --allow-dirty（远端仍只拿到已提交的内容）
  --no-setup          不在远端跑 beiming setup（该提交没有环境工具时用，环境靠机器档案的 env）
  --wait <秒>         远端槽位被占时排队等待（默认不等，直接 exit 5）
  --keep              保留远端工作树（排查问题用；之后 remote cleanup）
  --dest <目录>       产物放到本地哪里（render 默认按原路径放回仓库，例如 films/<名>/out/<run-id>/；run 默认 out/remote/<机器>/<run-id>/）
  --machines <文件>   机器档案（默认 ${machinesFile().replace(os.homedir(), '~')}，可用 BEIMING_MACHINES 改）
  --ssh <目标> --shell posix|powershell --root <远端目录> --transport ssh|local   不用档案，临时给出一台机器（机器名写 adhoc）
  --json              stdout 只输出一个 JSON 对象（C2 信封）

远端只需要：OpenSSH 服务（密钥登录）、git、Node 22+；其余（npm 依赖、浏览器、Python 3.12 环境）由 setup 按该提交的锁文件建好，
Python 环境按锁文件哈希在远端共享。产物逐个核对 sha256 后才算取回；运行记录（机器指纹、提交、命令、耗时、哈希）写到 out/remote/<机器>/<run-id>.json。
退出码：远端命令的退出码原样返回；2 用法错误；3 连不上或远端缺工具；5 远端槽位被占；1 传输或核对失败；130/143 中断（远端随即停止并清理）。`;

const sha256File = p => createHash('sha256').update(retrySharing(() => fs.readFileSync(p))).digest('hex');
// 输出里的路径：仓库内写相对仓库根的路径（/ 分隔），仓库外写绝对路径，不写成 ../../ 这种难读的形式
const shown = p => { const r = path.relative(ROOT, p); return (r.startsWith('..') || path.isAbsolute(r) ? path.resolve(p) : r).split(path.sep).join('/'); };
function git(args, opts = {}) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20, ...opts });
  if (r.error) throw new CliError(EXIT.ENV, 'git-missing', '控制机上没有 git', '安装 git');
  return r;
}

function resolveCommit(rev = 'HEAD', allowDirty = false) {
  const r = git(['rev-parse', '--verify', `${rev}^{commit}`]);
  if (r.status !== 0) throw usageError(`找不到提交 ${rev}`, '用 git log 查一个存在的提交');
  const sha = r.stdout.trim();
  if (rev === 'HEAD' && !allowDirty) {
    const st = git(['status', '--porcelain', '--untracked-files=no']).stdout.trim();
    if (st) throw usageError('工作区有未提交的改动：远端只能拿到已提交的内容', '先提交（或 git stash），再运行；确实只想用已提交的版本时加 --allow-dirty');
  }
  return sha;
}

async function agent(t, m, op, req, opts = {}) {
  const agentRemote = t.remotePath(m.root, 'bin', `agent-${sha256File(AGENT).slice(0, 12)}.mjs`);
  const r = await t.exec([m.node, agentRemote, op, encodeToken({ root: m.root, git: m.git, ...req })], opts);
  if (r.error) throw new CliError(EXIT.ENV, 'transport', `无法连接 ${t.describe()}：${r.error.code || r.error.message}`, t.kind === 'ssh' ? '确认控制机有 ssh 客户端，且 ssh <目标> 能免密登录' : '检查 root 目录');
  if (r.code === 255 && t.kind === 'ssh') throw new CliError(EXIT.ENV, 'ssh-failed', `ssh 连接失败：${r.stderr.trim().split('\n').pop()}`, '先手动试 ssh <目标> 能否免密登录（只支持密钥），再检查机器档案的 ssh 与 sshOptions');
  const line = r.stdout.trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
  let j = null;
  try { j = line && JSON.parse(line); } catch { /* 下面报错 */ }
  if (!j) {
    const tail = r.stderr.trim().split('\n').slice(-3).join(' / ');
    if (/not recognized|not found|找不到|无法将/.test(r.stderr)) throw new CliError(EXIT.ENV, 'node-missing', `远端找不到 node：${tail}`, '在机器档案里把 node 写成完整路径（非交互 ssh 会话的 PATH 常常更短）');
    throw new CliError(EXIT.FAIL, 'agent-output', `远端 agent 没有返回结果（退出码 ${r.code}）：${tail}`, '加 --keep 重跑，登录工作站看 <root>/runs 下的日志');
  }
  return j;
}

async function upload(t, m) {
  const binDir = t.remotePath(m.root, 'bin');
  // 代码里不用双引号和空格：Windows PowerShell 5.1 把参数传给原生程序时会吞掉双引号
  const mk = await t.exec([m.node, '-e', "require('fs').mkdirSync(process.argv[1],{recursive:true})", binDir], { onStderr: null });
  if (mk.error || mk.code !== 0) {
    if (mk.code === 255 && t.kind === 'ssh') throw new CliError(EXIT.ENV, 'ssh-failed', `ssh 连接失败：${mk.stderr.trim().split('\n').pop()}`, '先手动试 ssh <目标> 能否免密登录（只支持密钥）');
    throw new CliError(EXIT.ENV, 'node-missing', `远端运行 node 失败：${(mk.stderr || mk.error?.message || '').trim().split('\n').pop()}`, '确认远端装了 Node 22+；在机器档案里把 node 写成完整路径');
  }
  await t.put(AGENT, t.remotePath(binDir, `agent-${sha256File(AGENT).slice(0, 12)}.mjs`));
}

// 只发远端缺的对象：在临时目录建一个借用本仓库对象库的裸仓库，在那里建引用再打包，不改动本仓库的任何引用
function makeBundle(sha, remoteTips, dir) {
  const common = path.resolve(ROOT, git(['rev-parse', '--git-common-dir']).stdout.trim());
  const tmp = path.join(dir, 'bundle.git');
  if (git(['init', '--bare', '--quiet', tmp]).status !== 0) throw new CliError(EXIT.FAIL, 'bundle-failed', '建临时仓库失败');
  fs.writeFileSync(path.join(tmp, 'objects', 'info', 'alternates'), path.join(common, 'objects') + '\n');
  git(['-C', tmp, 'update-ref', 'refs/beiming/run', sha]);
  const not = remoteTips.filter(s => git(['-C', tmp, 'cat-file', '-e', `${s}^{commit}`]).status === 0 && git(['-C', tmp, 'merge-base', '--is-ancestor', s, sha]).status === 0);
  const out = path.join(dir, 'run.bundle');
  const r = git(['-C', tmp, 'bundle', 'create', '--quiet', out, 'refs/beiming/run', ...not.map(s => `^${s}`)]);
  if (r.status !== 0) throw new CliError(EXIT.FAIL, 'bundle-failed', `git bundle 失败：${r.stderr.trim()}`);
  return { file: out, size: fs.statSync(out).size, incremental: not.length > 0 };
}

// 正在进行的远程运行：中断时据此等代理回报、写本机运行记录
let active = null;
const PIPE_GIVEUP_MS = 1000;
const CLEANUP_ON_STOP_MS = 8000;   // 中断时补做远端清理的上限（调用方的宽限期比它长）
let stopping = false;

// 先独占创建同目录的临时文件，写完再改名：被强杀或写到一半出错时，原来那份（含已核验的交付清单）不会被截断
function writeJsonAtomic(file, value) {
  let tmp = null, fd = null;
  for (let i = 0; i < 16; i++) {
    const cand = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try { fd = fs.openSync(cand, 'wx'); tmp = cand; break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!tmp) throw new Error(`无法在目录内独占创建临时文件：${path.dirname(file)}`);
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.closeSync(fd);
    fd = null;
    retrySharing(() => fs.renameSync(tmp, file));
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
    try { retrySharing(() => fs.rmSync(tmp, { force: true })); } catch { /* 尽力 */ }
    throw e;
  }
}
const recordFile = (m, runId) => path.join(ROOT, 'out', 'remote', m.name, `${runId}.json`);
function writeRecord(m, t, manifest, { fetched = [], bad = [], t0, destRoot = null }) {
  const file = recordFile(m, manifest.runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { ...manifest, machineProfile: m.name, transport: t.kind, fetched, fetchProblems: bad, ...(destRoot && { fetchedTo: shown(destRoot) }), controller: { host: os.hostname(), platform: process.platform }, wallSeconds: (Date.now() - t0) / 1000 });
  return file;
}

// 取回一个产物：先在目标目录里独占建一个本次专用的临时文件（随机后缀，wx 打开：已有文件绝不占用、不删除），下到这里、核对 sha256 通过后
// 用同目录硬链接（linkSync）非覆盖原子发布；若目标在并发间已被另一进程落盘（EEXIST），现场重算目标磁盘哈希：内容一致则复用，内容不同返回冲突标记绝不覆盖。
// 不论成功、冲突或中途断了，本次临时文件都在 finally 里删掉，目录里原有的文件（哪怕叫 <名>.part）一概不碰。
const FETCH_CONFLICT = Symbol('fetch-conflict');
let partInFlight = null;
async function getVerified(t, remote, local, sha, { shouldStop = () => false } = {}) {
  let part = null;
  for (let i = 0; i < 16; i++) {
    const cand = path.join(path.dirname(local), `.${path.basename(local)}.${process.pid}.${randomBytes(8).toString('hex')}.part`);
    try { fs.closeSync(fs.openSync(cand, 'wx')); part = cand; break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!part) throw new Error(`无法在目标目录独占创建临时文件：${path.dirname(local)}`);
  const created = part;
  partInFlight = created;
  try {
    await t.get(remote, created);
    if (shouldStop()) return null;
    const got = sha256File(created);
    if (got !== sha) return got;
    try {
      retrySharing(() => fs.linkSync(created, local));
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      return sha256File(local) === sha ? sha : FETCH_CONFLICT;
    }
    return got;
  } finally {
    if (part) { try { retrySharing(() => fs.rmSync(part, { force: true })); } catch { /* 尽力 */ } }
    if (partInFlight === created) partInFlight = null;
  }
}
// 产物在本机的位置：目标根目录下按记录里的完整相对路径；路径不安全（绝对路径、带 ..、跑出根目录）时交回 null
function localOf(destRoot, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const segs = rel.split('/');
  if (segs.some(s => !s || s === '.' || s === '..')) return null;
  const root = path.resolve(destRoot);
  const p = path.join(root, ...segs);
  const back = path.relative(root, p);
  return back && !back.startsWith('..') && !path.isAbsolute(back) ? p : null;
}
const outputEntry = (local, f) => ({ path: shown(local), sha256: f.sha256, kind: 'remote-output', size: f.size });
// 按目标根目录下的完整相对路径逐项核对盘上的文件：内容对得上的进 fetched，同名但内容不同的进 bad（不覆盖），盘上没有的进 absent
function checkOnDisk(files, destRoot) {
  const fetched = [], bad = [], absent = [];
  for (const f of files) {
    const local = localOf(destRoot, f.path);
    if (!local) { bad.push(`${f.path}：路径不在取回目录之内，没有取回`); continue; }
    if (!fs.existsSync(local)) { absent.push(f); continue; }
    if (sha256File(local) === f.sha256) fetched.push(outputEntry(local, f));
    else bad.push(`${f.path}：本地已有同名但内容不同的文件，没有覆盖`);
  }
  return { fetched, bad, absent };
}
// 把记录里列的产物取回到 destRoot（已有且核对通过的跳过）；交回 { fetched, bad }。全部取回并核对通过（bad 为空）之前，远端的产物不许删。
// 某个文件传输失败（scp 出错、连接断了）记进 bad、接着取下一个，不让异常把已核验的结果和运行记录一起丢掉
async function fetchOutputs(t, runDir, files, destRoot, { fetched = [], bad = [], shouldStop = () => false } = {}) {
  for (const f of files) {
    if (shouldStop()) break;
    const local = localOf(destRoot, f.path);
    if (!local) { bad.push(`${f.path}：路径不在取回目录之内，没有取回`); continue; }
    if (fs.existsSync(local)) {
      if (sha256File(local) === f.sha256) { fetched.push(outputEntry(local, f)); continue; }
      bad.push(`${f.path}：本地已有同名但内容不同的文件，没有覆盖`);
      continue;
    }
    let got;
    try {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      got = await getVerified(t, t.remotePath(runDir, ...f.path.split('/')), local, f.sha256, { shouldStop });
    } catch (e) {
      if (shouldStop()) break;
      bad.push(`${f.path}：取回失败（${e.message}）`);
      continue;
    }
    if (shouldStop() && got === null) break;
    if (got === FETCH_CONFLICT) { bad.push(`${f.path}：本地已有同名但内容不同的文件，没有覆盖`); continue; }
    if (got !== f.sha256) { bad.push(`${f.path}：sha256 不一致（远端 ${f.sha256.slice(0, 12)}，取回 ${got.slice(0, 12)}）`); continue; }
    fetched.push(outputEntry(local, f));
  }
  return { fetched, bad };
}
// 是否全部取回：按目标根目录下的完整相对路径逐项核对，确保每项都在本次核验清单里且清理前磁盘当前 sha256 仍与预期一致（防止并发或外部改写后误删远端原件）；
// 若远端产物清单因 stdout 截断不可核验（outputsUnverifiable），一律判 false，绝不把空清单当成已取回并删掉远端工作树
const allFetched = (files, fetched, bad, destRoot, { outputsUnverifiable = false } = {}) => !outputsUnverifiable && bad.length === 0 && files.every(f => {
  const local = localOf(destRoot, f.path);
  if (local === null || !fetched.some(x => x.path === shown(local) && x.sha256 === f.sha256) || !fs.existsSync(local)) return false;
  try { return sha256File(local) === f.sha256; } catch { return false; }
});

// 「未启动」回执：远端命令确定没开跑（槽位被占、setup 失败、开跑前或传代码包时被中断）。回执绑定本轮的运行编号与调用方给的作业实例，
// 作业系统核对两者都对上本轮登记的才认，没有运行记录也按实测耗时结算。这是命令行一侧唯一写出「完整」的地方。
const notStartedReceipt = runId => ({ usage: 'complete', usageGaps: [], receipt: { status: 'not-started', runId, instance: process.env.BEIMING_JOB_INSTANCE || null } });
// 信封里的用量标记：有运行记录就照抄记录上的（由代理判定）；没有记录时，代理说命令没开跑就出回执，否则 incomplete / no-run-record
const usageOf = (record, res, runId) => (record?.usage ? { usage: record.usage, usageGaps: record.usageGaps || [] }
  : res?.notStarted === true && runId ? notStartedReceipt(runId) : { usage: 'incomplete', usageGaps: ['no-run-record'] });

// 中断：关掉到代理的连接（代理中断远端命令、写运行记录后退出），最多等 STOP_REPORT_MS，把代理交回的运行记录写到本机。
// 本机记录已经写好（产物取回、核对完，正在等远端清理）时复用它，只补中断标记，不动已核验的交付清单。
// 写成了信封才带 runJson；没拿到（代理没写成、取回超时、本机写失败）就只带 remote.runId 和用量不完整的标记。
async function onInterrupt() {
  stopping = true;
  if (!active) return {};
  const { m, t, runId, t0, run, fetched, bad } = active;
  if (!run) {
    // 运行编号已分配，代码包还在传或还没开始 run：远端命令确定没开跑
    await killTransports(STOP_REPORT_MS);
    return { message: '收到中断，远端命令还没开跑', remote: { runId, machine: null, timing: null, envelope: null, ...notStartedReceipt(runId) } };
  }
  await killTransports(STOP_REPORT_MS);   // 到点还没退出就强制结束本进程起的传输进程
  // 传输进程的后代还拿着输出管道时 run 交不回来：再等一小会儿就当没拿到
  const res = await Promise.race([run.catch(() => null), new Promise(r => setTimeout(r, PIPE_GIVEUP_MS).unref())]) ?? null;
  let file = null, record = null;
  try {
    if (active.recordFile) {
      record = { ...JSON.parse(fs.readFileSync(active.recordFile, 'utf8')), controllerInterrupted: true };
      writeJsonAtomic(active.recordFile, record);
      file = active.recordFile;
    } else if (res?.manifest?.runId === runId) {
      file = writeRecord(m, t, res.manifest, { fetched, bad, t0, destRoot: active.destRoot });
      record = res.manifest;
    }
  } catch (e) { file = null; record = null; log(`写本机运行记录失败：${e.message}`); }
  if (partInFlight) fs.rmSync(partInFlight, { force: true });   // 中断在下载中途：半个文件不留
  const runJson = file ? shown(file) : null;
  // 远端命令已经跑完（代理交回了它的工作树）、还没轮到清理就被中断：产物全部取回并核对通过了才限时清掉远端工作树；
  // 还有没取回的产物就整个留在工作站上（之后用 fetch 取回、再 cleanup），绝不先删
  const files = res?.manifest?.runId === runId ? res.manifest.files || [] : [];
  const outputsUnverifiable = Boolean(res?.manifest?.runId === runId && res.manifest.outputsUnverifiable);
  const kept = Boolean(res?.runDir && res.runId === runId && !active.keep && !allFetched(files, fetched, bad, active.destRoot, { outputsUnverifiable }));
  if (res?.runDir && res.runId === runId && !active.keep && !kept) {
    await Promise.race([agent(t, m, 'cleanup', { runId }).catch(() => {}), new Promise(r => setTimeout(r, CLEANUP_ON_STOP_MS).unref())]);
    await killTransports(1000);
  }
  if (kept) log(`远端产物还没全部取回：工作站上保留这次的运行目录；之后运行 remote fetch ${m.name} --run ${runId} 取回，再 remote cleanup ${m.name} --run ${runId}`);
  return {
    message: runJson ? '收到中断，远端命令已停止，运行记录已取回' : '收到中断，远端命令已停止，但没取回运行记录（这一轮用量未知）',
    runJson,
    outputs: runJson ? [...(record.fetched || fetched), { path: runJson, sha256: sha256File(file), kind: 'remote-run' }] : [],
    remote: { runId, machine: record?.machine || null, timing: record?.timing || null, envelope: record?.envelope || null, ...usageOf(record, res, runId), ...(kept && { kept: true }) },
  };
}

async function remoteRun(m, { sha, cmd, fetch = [], setup = true, wait = 0, keep = false, dest = null, label }) {
  const t = makeTransport(m);
  const t0 = Date.now();
  log(`远程：${t.describe()}，提交 ${sha.slice(0, 12)}`);
  await upload(t, m);
  const prep = await agent(t, m, 'prepare', { sha });
  const runId = prep.runId;
  // 一拿到运行编号就告知调用方：单独一行 JSON 写到 stderr（--json 时 stdout 只有信封）
  process.stderr.write(JSON.stringify({ event: 'remote.run-started', runJson: shown(recordFile(m, runId)), remote: { runId, machine: m.name } }) + '\n');
  const destRoot = dest ? path.resolve(dest) : label === 'render' ? ROOT : path.join(ROOT, 'out', 'remote', m.name, runId);
  active = { m, t, runId, t0, run: null, fetched: [], bad: [], recordFile: null, keep, destRoot };
  let bundle = false;
  if (!prep.have) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-remote-'));
    onCleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
    const b = makeBundle(sha, prep.tips || [], dir);
    log(`发送代码包 ${(b.size / 1048576).toFixed(1)} MiB（${b.incremental ? '增量' : '首次，完整历史'}）…`);
    await t.put(b.file, t.remotePath(m.root, 'runs', `${runId}.bundle`));
    fs.rmSync(dir, { recursive: true, force: true });
    bundle = true;
  }
  // 打代码包与本机传输都是同步的：开跑前让出一整轮事件循环（含一次 I/O 轮询，信号在那里送达），期间到的中断先处理
  for (let i = 0; i < 2; i++) await new Promise(resolve => setImmediate(resolve));
  if (stopping) throw new CliError(EXIT.SIGINT, 'interrupted', '远端命令开跑之前被中断');
  const run = agent(t, m, 'run', { sha, runId, bundle, cmd, fetch, setup, wait, slots: m.slots, env: m.env, watchStdin: true }, { keepStdin: true });
  active.run = run;
  const res = await run;
  if (stopping) return new Promise(() => {});   // 中断由 onInterrupt 收尾并输出信封
  // 只认本轮的运行记录：编号对不上就当没有
  const manifest = res.manifest?.runId === runId ? res.manifest : null;
  const files = manifest?.files || [];
  const outputsUnverifiable = Boolean(manifest?.outputsUnverifiable);
  const { fetched, bad } = active;
  if (outputsUnverifiable) bad.push('远端标准输出超过上限被截断且缺少完整产物清单，产物无法核验；工作站运行目录已保留');
  if (res.runDir && files.length) await fetchOutputs(t, res.runDir, files, destRoot, { fetched, bad, shouldStop: () => stopping });
  if (stopping) return new Promise(() => {});
  // 取回目录照样建好：没有产物的运行，调用方按这个目录核验时不会因为目录不存在判失败
  if (manifest) fs.mkdirSync(destRoot, { recursive: true });
  const manifestLocal = manifest ? writeRecord(m, t, manifest, { fetched, bad, t0, destRoot }) : null;
  active.recordFile = manifestLocal;
  // 产物没全部取回并核对通过（或清单不可核验）时不清远端：留着重新取回
  if (!keep && res.runId && allFetched(files, fetched, bad, destRoot, { outputsUnverifiable })) await agent(t, m, 'cleanup', { runId }).catch(e => log(`清理远端工作树失败（${e.message}），之后运行 remote cleanup ${m.name}`));
  else if (!keep && res.runId) log(`有产物没取回或没核对通过：工作站上保留这次的运行目录；之后运行 remote fetch ${m.name} --run ${runId} 重新取回`);
  return { res, runId, fetched, bad, manifestLocal, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
}

function finish(r, label) {
  const remoteCode = r.res.exitCode ?? EXIT.FAIL;
  const exitCode = remoteCode !== 0 ? remoteCode : r.bad.length ? EXIT.FAIL : EXIT.OK;
  const outputs = [...r.fetched, ...(r.manifestLocal ? [{ path: shown(r.manifestLocal), sha256: sha256File(r.manifestLocal), kind: 'remote-run' }] : [])];
  return {
    exitCode, outputs, runJson: r.manifestLocal ? shown(r.manifestLocal) : null,
    error: remoteCode !== 0 ? (r.res.error || { code: 'remote-failed', message: `远端退出码 ${remoteCode}`, hint: '看上面转发的日志' })
      : r.bad.length ? { code: 'fetch-mismatch', message: `取回校验失败：${r.bad.join('；')}`, hint: '重跑；已核对通过的文件保留在本地' } : null,
    remote: { runId: r.runId, machine: r.res.manifest?.machine || null, timing: r.res.manifest?.timing || null, envelope: r.res.manifest?.envelope || null, ...usageOf(r.manifestLocal ? r.res.manifest : null, r.res, r.runId) },
    human: `${label}：远端退出码 ${remoteCode}；取回 ${r.fetched.length} 个文件（sha256 全部核对${r.bad.length ? `，${r.bad.length} 个失败` : '通过'}）；运行记录 ${r.manifestLocal ? shown(r.manifestLocal) : '无'}；用时 ${r.seconds} 秒${r.fetched.length ? `\n${r.fetched.map(f => `  ${f.path}  ${f.sha256.slice(0, 16)}…`).join('\n')}` : ''}`,
  };
}

const SUBS = ['machines', 'check', 'setup', 'doctor', 'render', 'run', 'compare', 'cleanup', 'fetch'];

function parseNonNegFloat(flag, raw) {
  if (raw === undefined) return undefined;
  const text = String(raw).trim();
  if (!text) throw usageError(`${flag} 不能为空`);
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw usageError(`${flag} 必须是不小于 0 的有限数值`);
  return n;
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const dd = argv.indexOf('--');
  const passthrough = dd >= 0 ? argv.slice(dd + 1) : [];
  runCli({
    // 信封的 command 是命令名：只有认得的子命令才拼进去（拼错的选项或子命令不进命令名）
    command: SUBS.includes(argv[0]) ? `remote ${argv[0]}` : 'remote', help: HELP, argv: dd >= 0 ? argv.slice(0, dd) : argv, maxPositionals: 3, onInterrupt,
    options: {
      commit: { type: 'string' }, 'allow-dirty': { type: 'boolean' }, 'no-setup': { type: 'boolean' }, wait: { type: 'string' }, keep: { type: 'boolean' },
      dest: { type: 'string' }, fetch: { type: 'string', multiple: true }, route: { type: 'string', multiple: true }, gpu: { type: 'string' }, profile: { type: 'string' },
      run: { type: 'string' }, all: { type: 'boolean' }, machines: { type: 'string' }, ssh: { type: 'string' }, shell: { type: 'string' }, root: { type: 'string' }, transport: { type: 'string' },
      mode: { type: 'string' }, 'left-root': { type: 'string' }, 'right-root': { type: 'string' },
      'min-psnr': { type: 'string' }, 'max-lufs-diff': { type: 'string' }, 'max-peak-diff': { type: 'string' }, 'max-duration-diff': { type: 'string' },
    },
    run: async (o, pos) => {
      const [sub, name, target] = pos;
      if (!sub) throw usageError(`缺少子命令（${SUBS.join(' / ')}）`);
      if (!SUBS.includes(sub)) throw usageError(`不认识的子命令 ${sub}（可选：${SUBS.join('、')}）`);
      const compareOnlyFlags = ['mode', 'left-root', 'right-root', 'min-psnr', 'max-lufs-diff', 'max-peak-diff', 'max-duration-diff'];
      if (sub === 'compare') {
        if (!name || !target) throw usageError('compare 需要两个运行记录文件');
        const allowed = new Set([...compareOnlyFlags, 'json']);
        if (dd >= 0 || Object.keys(o).some(key => !allowed.has(key))) {
          throw usageError('compare 只接受 --mode、--min-psnr、--max-lufs-diff、--max-peak-diff、--max-duration-diff、--left-root、--right-root、--json');
        }
        const effectiveMode = o.mode ?? 'strict';
        const hasToleranceFlags = o['min-psnr'] !== undefined || o['max-lufs-diff'] !== undefined || o['max-peak-diff'] !== undefined || o['max-duration-diff'] !== undefined;
        if (hasToleranceFlags && effectiveMode !== 'tolerance') {
          throw usageError('容差阈值选项（--min-psnr 等）只能与 --mode tolerance 一起使用');
        }
        const comparison = compareRuns(name, target, {
          mode: effectiveMode,
          leftRoot: o['left-root'],
          rightRoot: o['right-root'],
          ...(o['min-psnr'] !== undefined && { minPsnrDb: parseNonNegFloat('--min-psnr', o['min-psnr']) }),
          ...(o['max-lufs-diff'] !== undefined && { maxLoudnessDiffLufs: parseNonNegFloat('--max-lufs-diff', o['max-lufs-diff']) }),
          ...(o['max-peak-diff'] !== undefined && { maxTruePeakDiffDb: parseNonNegFloat('--max-peak-diff', o['max-peak-diff']) }),
          ...(o['max-duration-diff'] !== undefined && { maxDurationDiffSec: parseNonNegFloat('--max-duration-diff', o['max-duration-diff']) }),
        });
        const human = `交付清单${comparison.inventoryMatches ? '一致' : '不同'}；产物字节${comparison.byteIdentical ? '一致' : '不同'}` +
          (comparison.mode === 'tolerance' ? `；容差验收${comparison.ok ? '通过' : '未通过'}` : '') +
          (comparison.contentDifferences.length ? `\n内容有差异：${comparison.contentDifferences.join('、')}` : '') +
          (comparison.toleranceFailures?.length ? `\n容差超限：${comparison.toleranceFailures.map(f => `${f.path}（${f.reasons.map(r => r.code).join('、')}）`).join('；')}` : '');
        return {
          comparison, human,
          exitCode: comparison.ok ? EXIT.OK : EXIT.CONTRACT,
          error: comparison.ok ? null : { code: 'remote.parity-mismatch', message: '双机交付物不符合所选比较规则', hint: '用 --json 查看清单差异与摘要' },
        };
      }
      if (compareOnlyFlags.some(flag => o[flag] !== undefined)) throw usageError('比较选项只能用于 remote compare');
      if (sub === 'machines') {
        const db = loadMachines({ file: o.machines });
        const list = Object.entries(db.machines).map(([n, mm]) => ({ name: n, transport: mm.transport || 'ssh', ssh: mm.ssh || null, shell: mm.shell || null, root: mm.root || null }));
        return { exitCode: db.error ? EXIT.USAGE : EXIT.OK, error: db.error ? { code: 'usage', message: db.error, hint: '改正 JSON' } : null, file: db.file, machines: list,
          human: db.missing ? `还没有机器档案：${db.file}（格式见 tools/remote/README.md）` : `${db.file}\n${list.map(x => `  ${x.name.padEnd(12)} ${x.transport} ${x.ssh || ''} ${x.shell || ''} ${x.root || ''}`).join('\n') || '  （空）'}` };
      }
      const overrides = { transport: o.transport && choice('--transport', o.transport, ['ssh', 'local']), ssh: o.ssh, shell: o.shell && choice('--shell', o.shell, ['posix', 'powershell']), root: o.root };
      let m;
      try { m = resolveMachine(name, { file: o.machines, overrides }); } catch (e) { throw usageError(e.message, e.hint); }
      const wait = o.wait === undefined ? 0 : Number(o.wait);
      if (!Number.isFinite(wait) || wait < 0) throw usageError('--wait 要是不小于 0 的秒数');
      if (sub === 'check') {
        const t = makeTransport(m);
        await upload(t, m);
        const r = await agent(t, m, 'hello', {});
        const mc = r.machine || {};
        return { machine: mc, human: `${t.describe()}：${mc.hostname} ${mc.platform} ${mc.arch}，Node ${mc.node}，${mc.git || '没有 git'}${mc.gpus?.length ? `，${mc.gpus.map(g => `${g.name}（占用 ${g.util}%）`).join('、')}` : ''}` };
      }
      if (sub === 'fetch') {
        if (!o.run || !/^[0-9A-Za-z][0-9A-Za-z._-]{5,80}$/.test(o.run)) throw usageError('fetch 要用 --run 写运行编号');
        const file = recordFile(m, o.run);
        let local = null;
        try { local = JSON.parse(retrySharing(() => fs.readFileSync(file, 'utf8'))); } catch { /* 本机没有 */ }
        if (local?.runId !== o.run) local = null;
        const defaultDest = path.join(ROOT, 'out', 'remote', m.name, o.run);
        const destOf = rec => path.resolve(ROOT, typeof rec?.fetchedTo === 'string' ? rec.fetchedTo : shown(defaultDest));
        const localDisk = local ? checkOnDisk(Array.isArray(local.files) ? local.files : [], destOf(local)) : null;
        let verified = localDisk ? localDisk.fetched : [];
        let problems = [];
        // 本机没有记录、记录还标着用量不完整（例如收尾时还有后代在跑）、产物清单不可核验，或产物没在盘上核验齐全：向工作站取它持久化的记录，先原子写盘再补取产物
        if (!local || local.usage !== 'complete' || local.outputsUnverifiable || localDisk.bad.length || localDisk.absent.length) {
          const t = makeTransport(m);
          await upload(t, m);
          const r = await agent(t, m, 'record', { runId: o.run });
          if (!r.ok || r.record?.runId !== o.run) throw new CliError(EXIT.FAIL, r.error?.code || 'record-missing', r.error?.message || `工作站上没有运行记录 ${o.run}`, '确认运行编号；工作站上的记录被清掉就只能保持待补账');
          // 保留本机元信息（取回位置、机器档案名等），但不沿用旧的 fetched / fetchProblems，改按本轮核验结果重写
          const kept = local ? Object.fromEntries(['fetchedTo', 'machineProfile', 'transport', 'controller', 'wallSeconds', 'controllerInterrupted'].filter(k => k in local).map(k => [k, local[k]])) : {};
          const destRoot = destOf(kept);
          const files = Array.isArray(r.record.files) ? r.record.files : [];
          const disk = checkOnDisk(files, destRoot);
          const missingMsg = r.runDir ? '尚未取回' : '本机缺失且工作站上的运行目录已清理，无法重新取回';
          const unverifProblems = r.record.outputsUnverifiable ? ['远端标准输出超过上限被截断且缺少完整产物清单，产物无法核验'] : [];
          const initialProblems = [...unverifProblems, ...disk.bad, ...disk.absent.map(f => `${f.path}：${missingMsg}`)];
          const record = {
            machineProfile: m.name, transport: t.kind, ...r.record, ...kept,
            fetched: disk.fetched, fetchProblems: initialProblems, fetchedTo: shown(destRoot), refetched: true,
          };
          // 拿到完整用量记录后先原子写盘：哪怕后续产物传输失败或超窗，本机已有可结算的用量记录
          fs.mkdirSync(path.dirname(file), { recursive: true });
          writeJsonAtomic(file, record);
          verified = disk.fetched;
          problems = initialProblems;
          if (r.runDir && disk.absent.length) {
            const got = await fetchOutputs(t, r.runDir, files, destRoot, { fetched: [], shouldStop: () => stopping });
            if (stopping) return new Promise(() => {});
            const allProblems = [...unverifProblems, ...got.bad];
            Object.assign(record, { fetched: got.fetched, fetchProblems: allProblems, fetchedTo: shown(destRoot) });
            writeJsonAtomic(file, record);
            verified = got.fetched;
            problems = allProblems;
          }
          local = record;
        } else if (JSON.stringify(local.fetched || []) !== JSON.stringify(verified) || (local.fetchProblems || []).length) {
          const updated = { ...local, fetched: verified, fetchProblems: [], fetchedTo: shown(destOf(local)) };
          writeJsonAtomic(file, updated);
          local = updated;
        }
        const outputs = [...verified, { path: shown(file), sha256: sha256File(file), kind: 'remote-run' }];
        if (problems.length) throw Object.assign(new CliError(EXIT.FAIL, 'fetch-mismatch', `取回校验失败：${problems.join('；')}`, '工作站上的产物缺失或与运行记录不符；已核对通过的文件与运行记录保留在本地'), { extra: { runJson: shown(file), outputs } });
        return { runJson: shown(file), outputs, human: `运行记录 ${shown(file)}；产物 ${verified.length} 个` };
      }
      if (sub === 'cleanup') {
        const t = makeTransport(m);
        await upload(t, m);
        const r = await agent(t, m, 'cleanup', { runId: o.run, stale: !o.run, all: !!o.all });
        return { removed: r.removed, human: `已清理 ${r.removed?.length || 0} 个远端运行目录${r.removed?.length ? `：${r.removed.join('、')}` : ''}` };
      }
      const sha = resolveCommit(o.commit || 'HEAD', !!o['allow-dirty']);
      const common = { sha, setup: !o['no-setup'], wait, keep: !!o.keep, dest: o.dest };
      if (sub === 'setup') return finish(await remoteRun(m, { ...common, setup: true, cmd: ['node', '-e', 'console.log(JSON.stringify({ok:true,exitCode:0,command:"remote setup",error:null,outputs:[],runJson:null,warnings:[]}))'], label: 'setup' }), 'setup');
      if (sub === 'doctor') {
        const routes = (o.route || []).flatMap(r => r.split(',')).map(r => choice('--route', r.trim(), ['a', 'b', 'c']));
        const gpu = o.gpu ? ['--gpu', choice('--gpu', o.gpu, ['required', 'software-ok'])] : [];
        const r = await remoteRun(m, { ...common, cmd: ['node', 'tools/env/doctor.mjs', '--json', ...routes.flatMap(x => ['--route', x]), ...gpu], label: 'doctor' });
        const out = finish(r, 'doctor');
        return { ...out, doctor: r.res.manifest?.envelope || null };
      }
      if (sub === 'render') {
        if (!target) throw usageError('render 要写作品目录，例如 films/my-film');
        const film = target.replace(/\\/g, '/').replace(/\/+$/, '');
        if (!/^films\/[a-z0-9][a-z0-9-]*$/.test(film)) throw usageError(`作品目录要写成 films/<名字>（名字只用小写字母、数字与连字符）：${target}`);
        if (git(['cat-file', '-e', `${sha}:${film}/film.json`]).status !== 0) throw usageError(`提交 ${sha.slice(0, 12)} 里没有 ${film}/film.json`, '先提交作品目录（只提交源码，不提交 out/）');
        if (git(['cat-file', '-e', `${sha}:tools/film/cli.mjs`]).status !== 0) throw new CliError(EXIT.ENV, 'film-cli-missing', `提交 ${sha.slice(0, 12)} 里还没有统一出片命令 tools/film/cli.mjs`, '换到包含 tools/film 的提交；或用 remote run … -- <出片命令> --fetch <产物路径>');
        const cmd = ['node', 'tools/film/cli.mjs', 'build', film, '--json', ...(o.profile ? ['--profile', o.profile] : [])];
        return finish(await remoteRun(m, { ...common, cmd, fetch: o.fetch || [], label: 'render' }), 'render');
      }
      if (!passthrough.length) throw usageError('run 要在 -- 后面写远端命令，例如：remote run <机器> -- node tools/env/doctor.mjs --json');
      return finish(await remoteRun(m, { ...common, cmd: passthrough, fetch: o.fetch || [], label: 'run' }), 'run');
    },
  });
}

export { resolveCommit, makeBundle, fetchOutputs, allFetched };
