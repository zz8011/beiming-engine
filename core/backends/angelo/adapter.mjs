// 北冥引擎 · Angelo 进程外隔离适配器：只以子进程 CLI + JSON 与 GPL-3.0 的 Angelo 交互，绝不进程内装载。
// 资产产出一律当不可信输入：路径钉在资产根内（含符号链接逃逸）、大小、GLB 结构逐项核对，摘要由本方计算后才放行。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { createChildReaper, processGroupAlive, signalProcessGroup } from '../worker-reap.mjs';
import { ANGELO_BACKEND_ID, ANGELO_JOB_FORMAT, MAX_ASSET_BYTES, inspectGlb, parseVersion, validateAngeloJobRequest, validateAngeloJobResponse, validateAngeloProbe } from './contract.mjs';

/** Angelo 是 GPL-3.0：清单里只能以 subprocess 隔离登记，in-process 被 plugin-manifest 拒。 */
export const ANGELO_ISOLATION = Object.freeze({ id: ANGELO_BACKEND_ID, license: 'GPL-3.0-only', isolation: 'subprocess' });
const PROBE_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
/** 会话里一步的回执可以很长（能力清单数十 KiB），仍远小于资产上限。 */
const MAX_SESSION_STDOUT_BYTES = 4 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const JOB_DIR = '.angelo-jobs';
const MANIFEST = 'angelo-release-manifest.json';
const REAP_POLL_MS = 5;
const REAP_POLL_MAX = 400;
const REAP_POLL_ESCALATE = 100;

const inside = (parent, child) => {
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const tail = text => text.slice(-STDERR_TAIL_CHARS);
const toolError = (code, message, extra = {}) => Object.assign(new CoreError({ code, path: '/angelo', message, expected: 'Angelo 子进程正常退出并交回合法 JSON' }), extra);

/**
 * 作业命令缺省时的启动方式：Angelo 的无头入口是一个 Python 脚本，要用安装目录里自带的解释器以隔离模式跑。
 * readdir 是注入的目录读取（读不到交回 null），适配器传 fs.readdir，测试传内存清单；返回 null 表示安装目录里没有。
 */
export async function resolveBundleLauncher(dir, blenderVersion, readdir) {
  const version = parseVersion(blenderVersion);
  if (!version) return null;
  const base = path.join(dir, `${version[0]}.${version[1]}`);
  const list = async (parts) => (await readdir(path.join(base, ...parts))) ?? null;
  const pythons = (await list(['python', 'bin']))?.filter((name) => /^python3(\.\d+)?$/.test(name)).sort().reverse();
  if (!pythons?.length || !(await list(['scripts', 'angelo']))?.includes('angelo_headless_app.py')) return null;
  return { python: path.join(base, 'python', 'bin', pythons[0]), script: path.join(base, 'scripts', 'angelo', 'angelo_headless_app.py') };
}

/**
 * 跑一次子进程到退出；超时或输出超量即整棵进程树回收。
 * Angelo 可能再派生继承 stdout/stderr 的孙进程：只杀直接子进程时管道被孙进程占着，close 永远不来，
 * 所以超时后不等 close，回收交给 worker-reap（POSIX 进程组信号、Windows taskkill /T /F），这里立刻关流并落定。
 * stdin 给了就写完即关（无头会话从标准输入读步骤）。spawnFn 可注入，测试不必装真 Angelo。
 */
function runProcess({ reaper, spawnFn, timers = globalThis, command, args, env, cwd, timeoutMs, stdin, maxStdoutBytes = MAX_STDOUT_BYTES }) {
  return new Promise((resolve, reject) => {
    let child;
    // POSIX 上 detached 让子进程自成进程组，回收时整组发信号；Windows 上不能 detached，taskkill /T 要沿父子链找孙进程
    const detached = process.platform !== 'win32';
    try { child = spawnFn(command, args, { cwd, env, stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, detached }); }
    catch (error) { reject(toolError('ENV_BACKEND_UNAVAILABLE', `起不来 ${command}`, { cause: error })); return; }
    reaper.track(child);
    const out = [];
    let outBytes = 0, stderrText = '', done = false;
    const timer = timers.setTimeout(() => abort('timeout'), timeoutMs);
    const settle = (fn) => {
      if (done) return;
      done = true;
      timers.clearTimeout(timer);
      fn();
    };
    const abort = async (reason) => {
      // 先落定再回收：之后的 close/error 一律作废，stderr 尾巴在等待前定格
      done = true;
      timers.clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin?.destroy();
      const stderrTail = tail(stderrText);
      // 必须等整棵进程树回收完再报错：忽略 SIGTERM 的孙进程要到补发 SIGKILL 之后才死，
      // 调用方拿到超时错误时不能还留着占着 GPU 的进程
      await reaper.killAndReap(child);
      // 回收链落定只说明 SIGKILL 已发出，进程消失还有一小段窗口：等到进程组确实空了再报错。
      // 组还在就再补一次 SIGKILL（幂等）；次数用尽仍不空也照常报错，不让一个杀不掉的进程把调用方挂死。
      if (process.platform !== 'win32') {
        for (let i = 0; i < REAP_POLL_MAX && processGroupAlive(child.pid); i++) {
          if (i % REAP_POLL_ESCALATE === 0) signalProcessGroup(child.pid, 'SIGKILL');
          await new Promise((resolve) => setTimeout(resolve, REAP_POLL_MS));
        }
      }
      reject(reason === 'timeout'
        ? toolError('TIMEOUT_ANGELO_JOB', `Angelo 超过 ${timeoutMs}ms 未结束，已终止`, { stderrTail })
        : toolError('INVALID_ANGELO_OUTPUT', 'Angelo 标准输出超过 1 MiB，已终止', { stderrTail }));
    };
    // 子进程提前退出时管道已断，写入报 EPIPE 不能变成未捕获异常
    child.stdin?.on('error', () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      out.push(chunk);
      if (outBytes > maxStdoutBytes && !done) abort('stdout-limit');
    });
    child.stderr.on('data', (chunk) => { stderrText = (stderrText + chunk).slice(-STDERR_TAIL_CHARS); });
    child.on('error', (error) => settle(() => reject(toolError('ENV_BACKEND_UNAVAILABLE', `起不来 ${command}`, { cause: error }))));
    child.on('close', (code, signal) => {
      reaper.untrack(child);
      settle(() => {
        if (code !== 0) { reject(toolError('ENV_ANGELO_FAILED', `Angelo 退出码 ${code}`, { stderrTail: tail(stderrText), exitCode: code, signal })); return; }
        resolve(Buffer.concat(out).toString('utf8'));
      });
    });
  });
}

function parseJson(text, what) {
  try { return JSON.parse(text); }
  catch (error) { throw toolError('INVALID_ANGELO_OUTPUT', `${what}不是合法 JSON`, { cause: error }); }
}

const refuseDir = (label, dir) => (why) => { throw toolError('INVALID_ANGELO_JOB_DIR', `${label}拒收：${why}`, { received: dir }); };

/**
 * 作业目录只当不可信路径：mkdir recursive 对指向别处的符号链接（含 Windows junction）静默成功，
 * 所以建完必须 lstat（拒符号链接与非目录）再比 realpath 与资产根的真实路径。
 */
async function guardDir(dir, rootReal, refuse) {
  const [stat, dirReal] = await Promise.all([fs.lstat(dir), fs.realpath(dir)]);
  if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('目录是符号链接或不是目录');
  if (!inside(rootReal, dirReal)) refuse('目录落到资产根外');
}

/**
 * 把请求写进 <assetRoot>/.angelo-jobs/<内容哈希>.job.json。规格目录只当不可信路径：
 * 目录是符号链接（含 Windows junction）或经 realpath 落到资产根外即拒，一个字节都不往外写；
 * 内容先独占创建写进同目录的临时文件，再 rename 顶替规格文件：rename 只换目录项，不跟随已有的符号链接。
 */
async function writeSpec(jobDir, job) {
  const refuse = refuseDir('规格目录', jobDir);
  try { await fs.mkdir(jobDir, { recursive: true }); }
  catch (error) { refuse(`建不出目录（${error.code ?? error.message}）`); }
  await guardDir(jobDir, await fs.realpath(path.dirname(jobDir)), refuse);
  const spec = path.join(jobDir, `${createHash('sha256').update(JSON.stringify(job)).digest('hex')}.job.json`);
  const partial = path.join(jobDir, `.${randomBytes(8).toString('hex')}.partial`);
  try {
    const handle = await fs.open(partial, 'wx');
    // 先关句柄再在 catch 里删临时文件：避免 POSIX fd 泄漏与 Windows EBUSY
    try { await handle.writeFile(JSON.stringify(job), 'utf8'); }
    finally { await handle.close(); }
    await fs.rename(partial, spec);
  } catch (error) {
    await fs.rm(partial, { force: true });
    refuse(`写不进规格文件（${error.code ?? error.message}）`);
  }
  return spec;
}

/** 识别文件的「这一份」：同一路径上换了文件（重导出）读数必变，原样没动就没变。 */
const stamp = stat => `${stat.ino}:${stat.size}:${stat.mtimeMs}`;

export function createAngeloAdapter({
  command,
  args = [],
  env = undefined,
  assetRoot,
  angeloBin,
  maxTimeoutMs = 3_600_000,
  spawnFn = spawn,
  timers = globalThis,
} = {}) {
  if (command !== undefined && (typeof command !== 'string' || !command.trim())) throw new CoreError({ code: 'INVALID_VALUE', path: '/command', received: command, expected: 'Angelo 无头入口的启动命令；缺省时用安装目录自带的解释器' });
  if (typeof assetRoot !== 'string' || !path.isAbsolute(assetRoot)) throw new CoreError({ code: 'INVALID_VALUE', path: '/assetRoot', received: assetRoot, expected: '资产根的绝对路径' });
  if (typeof angeloBin !== 'string' || !angeloBin.trim()) throw new CoreError({ code: 'INVALID_VALUE', path: '/angeloBin', received: angeloBin, expected: 'Angelo 启动器的路径' });
  if ((env !== undefined && !plainRecord(env)) || !Array.isArray(args) || typeof timers?.setTimeout !== 'function' || typeof timers?.clearTimeout !== 'function') throw new CoreError({ code: 'INVALID_VALUE', path: '/adapter', expected: 'env 为对象、args 为数组、timers 含 setTimeout/clearTimeout' });
  const extraArgs = args.map(String);
  const launcher = angeloBin.trim();
  // 对齐 ipc-jsonl.mjs：省略 env 时透传 undefined 继承宿主完整 process.env（含 PATH/SystemRoot/HOME）；显式传入对象时才隔离覆盖
  const spawnEnv = env === undefined ? undefined : { ...env };
  const reaper = createChildReaper();
  const jobDir = path.join(assetRoot, JOB_DIR);

  const runCli = (cli, timeoutMs, options = {}) => runProcess({ reaper, spawnFn, timers, env: spawnEnv, cwd: assetRoot, timeoutMs, ...cli, ...options });

  let lastProbe = null;
  let lastLauncher = null;

  /** 启动器的真实路径：会话与导出的 --binary 都只传它，解析不了就当后端不可用，不起任何子进程。 */
  async function resolveLauncher() {
    if (lastLauncher) return lastLauncher;
    try { lastLauncher = await fs.realpath(launcher); }
    catch { throw toolError('ENV_BACKEND_UNAVAILABLE', `找不到 Angelo 启动器 ${launcher}`, { received: launcher }); }
    return lastLauncher;
  }

  /** 版本探针：启动器只打印其自带 Blender 的版本文本，Angelo 自己的版本号在它旁边的发布清单里；两项都要落在支持范围内。 */
  async function probe() {
    await fs.mkdir(assetRoot, { recursive: true });
    const real = await resolveLauncher();
    const text = await runCli({ command: real, args: ['--version'] }, Math.min(PROBE_TIMEOUT_MS, maxTimeoutMs));
    const blenderVersion = text.match(/^Blender (\d+\.\d+\.\d+)\b/m)?.[1];
    if (!blenderVersion) throw toolError('INVALID_ANGELO_OUTPUT', '版本探针里没有 Blender 版本行', { path: '/probe/blenderVersion', received: tail(text) });
    let manifest;
    try { manifest = parseJson(await fs.readFile(path.join(path.dirname(real), MANIFEST), 'utf8'), '发布清单'); }
    catch { throw toolError('ENV_BACKEND_UNAVAILABLE', `读不到 ${path.join(path.dirname(real), MANIFEST)}`, { received: real }); }
    lastProbe = validateAngeloProbe({ angeloVersion: manifest?.version, blenderVersion });
    return { ...lastProbe, launcher: real };
  }

  /** 作业命令：给了就用；没给就按探针版本在安装目录里找自带的解释器与无头入口脚本。 */
  async function resolveJobCommand() {
    if (command !== undefined) return { command, args: extraArgs };
    const blenderVersion = lastProbe?.blenderVersion ?? (await probe()).blenderVersion;
    const real = lastLauncher;
    const readdir = async (dir) => { try { return await fs.readdir(dir); } catch { return null; } };
    const found = await resolveBundleLauncher(path.dirname(real), blenderVersion, readdir);
    if (!found) throw toolError('ENV_BACKEND_UNAVAILABLE', `安装目录里找不到自带的解释器或无头入口：${path.dirname(real)}`, { received: blenderVersion });
    // -I：隔离模式，PYTHONPATH 与用户 site-packages 改不了入口脚本加载什么
    return { command: found.python, args: ['-I', found.script, ...extraArgs] };
  }

  async function verifyAsset(name, declaredBytes, meta) {
    const file = `${name}.glb`;
    const target = path.resolve(assetRoot, file);
    if (!inside(assetRoot, target)) throw toolError('INVALID_ANGELO_ASSET', `资产路径逃出资产根：${file}`, { received: file });
    const [rootReal, fileReal] = await Promise.all([fs.realpath(assetRoot), fs.realpath(target).catch(() => null)]);
    if (!fileReal || !inside(rootReal, fileReal)) throw toolError('INVALID_ANGELO_ASSET', `资产不存在或经符号链接逃出资产根：${file}`, { received: file });
    const stat = await fs.stat(fileReal);
    if (!stat.isFile()) throw toolError('INVALID_ANGELO_OUTPUT', `资产路径不是普通文件：${file}`, { received: file });
    if (stat.size !== declaredBytes || declaredBytes > MAX_ASSET_BYTES) throw toolError('INVALID_ANGELO_ASSET', `资产大小与声明不符：${file}`, { received: declaredBytes });
    const data = new Uint8Array(await fs.readFile(fileReal));
    const sha256 = createHash('sha256').update(data).digest('hex');
    const glb = inspectGlb(data);
    const response = validateAngeloJobResponse({
      format: ANGELO_JOB_FORMAT, ok: true,
      result: { asset: { file, sha256, bytes: data.length }, meta: { ...meta, bbox: glb.bbox, skeleton: { rigged: glb.bones > 0, bones: glb.bones }, materials: glb.materials } },
    });
    return { response, asset: { file: fileReal, bytes: data.length, sha256, glb } };
  }

  /**
   * 跑一个 angelo-job/0.2：先探版本，再起一个无头会话按步骤建场景并存 .blend，然后另起一个进程导出 .glb 并核对。
   * 规格文件按请求内容的哈希命名，同一请求重跑只覆盖同一份文件，可安全重试。
   */
  async function runJob(request, { probeFirst = true } = {}) {
    const job = validateAngeloJobRequest(request);
    // 资产根可能还不存在：子进程以它为 cwd，缺目录会被当成「起不来」
    await fs.mkdir(assetRoot, { recursive: true });
    // 跳过探针时 lastLauncher 还是空：先解析启动器，免得 --binary 以字面量 "null" 传给子进程
    await resolveLauncher();
    if (probeFirst) await probe();
    const cli = await resolveJobCommand();
    const bin = lastLauncher;
    const timeoutMs = Math.min(job.budget.timeoutMs, maxTimeoutMs);
    const hash = createHash('sha256').update(JSON.stringify(job)).digest('hex');
    // 规格文件留作这次作业的记录：同内容重跑覆盖同一份
    await writeSpec(jobDir, job);

    const workspace = path.join(jobDir, `${hash}.work`);
    const refuse = refuseDir('工作目录', workspace);
    try { await fs.mkdir(workspace, { recursive: true }); }
    catch (error) { refuse(`建不出目录（${error.code ?? error.message}）`); }
    await guardDir(workspace, await fs.realpath(assetRoot), refuse);
    const blend = path.join(workspace, 'scene.blend');
    // 会话会往 scene.blend 里存：它若已被换成指向别处的链接或特殊文件，存盘就顺着写出去了
    const blendStat = await fs.lstat(blend).catch(() => null);
    if (blendStat && !blendStat.isFile()) throw toolError('INVALID_ANGELO_ASSET', `scene.blend 不是普通文件：${job.output.name}`, { received: blend });
    // 导出目标若已被换成指向别处的符号链接，导出会顺着链接写出去：起子进程之前就拒
    const target = path.join(assetRoot, `${job.output.name}.glb`);
    const before = await fs.lstat(target).catch(() => null);
    if (before?.isSymbolicLink()) throw toolError('INVALID_ANGELO_ASSET', `导出目标是符号链接：${job.output.name}.glb`, { received: target });
    const started = Date.now();
    const session = await runCli({ command: cli.command, args: [...cli.args, '--no-agent', '--binary', bin, '--workspace', workspace, '--interactive', '--output', blend], stdin: job.steps.map((step) => JSON.stringify(step)).join('\n') + '\n' },
      timeoutMs, { maxStdoutBytes: MAX_SESSION_STDOUT_BYTES });
    const lines = session.split('\n').filter(Boolean);
    if (parseJson(lines[0], '会话就绪行')?.ready !== true) throw toolError('INVALID_ANGELO_OUTPUT', '无头会话没有就绪', { received: tail(session) });
    job.steps.forEach((step, i) => {
      const reply = lines[i + 1] === undefined ? undefined : parseJson(lines[i + 1], `第 ${i + 1} 步回执`);
      if (reply?.ok !== true) throw toolError('ENV_ANGELO_FAILED', `Angelo 第 ${i + 1} 步（${step.tool}）失败`, { path: `/angelo/steps/${i}`, received: tail(String(reply?.error ?? '没有回执')) });
    });
    const exportMs = timeoutMs - (Date.now() - started);
    if (exportMs <= 0) throw toolError('TIMEOUT_ANGELO_JOB', `Angelo 超过 ${timeoutMs}ms 未结束，已终止`);
    const versions = lastProbe ?? await probe();
    try {
      const exported = parseJson(await runCli({ command: cli.command, args: [...cli.args, '--no-agent', '--binary', bin, '--workspace', workspace, '--file', blend, '--export-format', 'GLB', '--export-path', target] }, exportMs), '导出回执');
      const result = plainRecord(exported) ? exported.export_result : null;
      if (!plainRecord(result) || result.ok !== true || !plainRecord(result.result) || result.result.written !== true) {
        throw toolError('ENV_ANGELO_FAILED', 'Angelo 没有交出导出的 .glb', { received: tail(JSON.stringify(exported)) });
      }
      // 导出声称成功却没动磁盘上的旧文件：旧资产不能冒充这次的结果（文件不存在时留给 verifyAsset 报）
      if (before && stamp(await fs.lstat(target).catch(() => null) ?? {}) === stamp(before)) throw toolError('INVALID_ANGELO_ASSET', '导出没有覆盖已有文件', { received: target });
      const asset = await verifyAsset(job.output.name, result.result.bytes, { angeloVersion: versions.angeloVersion, blenderVersion: versions.blenderVersion, unit: 'm', up: 'Y' });
      return { request: job, asset: asset.asset, response: asset.response };
    } catch (error) {
      // 这次导出落盘却没过核对：删掉它，不让一份被拒的资产留在资产根里被当成品取用（没动过的旧文件除外）
      const after = await fs.lstat(target).catch(() => null);
      if (after && stamp(after) !== stamp(before ?? {})) await fs.unlink(target).catch(() => {});
      throw error;
    }
  }

  return Object.freeze({ id: ANGELO_BACKEND_ID, command, assetRoot, probe, runJob });
}
