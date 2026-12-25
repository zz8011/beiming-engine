// 北冥引擎 · Angelo 进程外隔离适配器：只以子进程 CLI + JSON 与 GPL-3.0 的 Angelo 2.4.0 交互，绝不进程内装载。
// 资产产出一律当不可信输入：路径钉在资产根内（含符号链接逃逸）、大小、SHA-256、GLB 结构逐项核对后才放行。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { createChildReaper, processGroupAlive, signalProcessGroup } from '../worker-reap.mjs';
import { ANGELO_BACKEND_ID, MAX_ASSET_BYTES, inspectGlb, validateAngeloJobRequest, validateAngeloJobResponse, validateAngeloProbe } from './contract.mjs';

/** Angelo 2.4.0 自身钉在 Blender 5.3.1；清单里只能以 subprocess 隔离登记，in-process 被 plugin-manifest 拒。 */
export const ANGELO_ISOLATION = Object.freeze({ id: ANGELO_BACKEND_ID, license: 'GPL-3.0-only', isolation: 'subprocess' });
const PROBE_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const JOB_DIR = '.angelo-jobs';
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
 * 跑一次子进程到退出；超时或输出超量即整棵进程树回收。
 * Angelo 可能再派生继承 stdout/stderr 的孙进程：只杀直接子进程时管道被孙进程占着，close 永远不来，
 * 所以超时后不等 close，回收交给 worker-reap（POSIX 进程组信号、Windows taskkill /T /F），这里立刻关流并落定。
 * spawnFn 可注入，测试不必装真 Angelo。
 */
function runProcess({ reaper, spawnFn, command, args, env, cwd, timeoutMs, maxStdoutBytes = MAX_STDOUT_BYTES }) {
  return new Promise((resolve, reject) => {
    let child;
    // POSIX 上 detached 让子进程自成进程组，回收时整组发信号；Windows 上不能 detached，taskkill /T 要沿父子链找孙进程
    const detached = process.platform !== 'win32';
    try { child = spawnFn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached }); }
    catch (error) { reject(toolError('ENV_BACKEND_UNAVAILABLE', `起不来 ${command}`, { cause: error })); return; }
    reaper.track(child);
    const out = [];
    let outBytes = 0, stderrText = '', done = false;
    const timer = setTimeout(() => abort('timeout'), timeoutMs);
    const settle = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const abort = async (reason) => {
      // 先落定再回收：之后的 close/error 一律作废，stderr 尾巴在等待前定格
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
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

/**
 * 把请求写进 <assetRoot>/.angelo-jobs/<内容哈希>.job.json。规格目录只当不可信路径：
 * 目录是符号链接（含 Windows junction）或经 realpath 落到资产根外即拒，一个字节都不往外写；
 * 内容先独占创建写进同目录的临时文件，再 rename 顶替规格文件：rename 只换目录项，不跟随已有的符号链接。
 */
async function writeSpec(jobDir, job) {
  const refuse = (why) => { throw toolError('INVALID_ANGELO_JOB_DIR', `规格目录拒收：${why}`, { received: jobDir }); };
  try { await fs.mkdir(jobDir, { recursive: true }); }
  catch (error) { refuse(`建不出目录（${error.code ?? error.message}）`); }
  const [stat, rootReal, dirReal] = await Promise.all([fs.lstat(jobDir), fs.realpath(path.dirname(jobDir)), fs.realpath(jobDir)]);
  if (stat.isSymbolicLink()) refuse('目录是符号链接');
  if (!inside(rootReal, dirReal)) refuse('目录落到资产根外');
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

export function createAngeloAdapter({
  command = 'angelo',
  args = [],
  env = undefined,
  assetRoot,
  maxTimeoutMs = 3_600_000,
  spawnFn = spawn,
} = {}) {
  if (typeof command !== 'string' || !command.trim()) throw new CoreError({ code: 'INVALID_VALUE', path: '/command', received: command, expected: 'Angelo 可执行文件' });
  if (typeof assetRoot !== 'string' || !path.isAbsolute(assetRoot)) throw new CoreError({ code: 'INVALID_VALUE', path: '/assetRoot', received: assetRoot, expected: '资产根的绝对路径' });
  if ((env !== undefined && !plainRecord(env)) || !Array.isArray(args)) throw new CoreError({ code: 'INVALID_VALUE', path: '/adapter', expected: 'env 为对象、args 为数组' });
  const extraArgs = args.map(String);
  // 对齐 ipc-jsonl.mjs：省略 env 时透传 undefined 继承宿主完整 process.env（含 PATH/SystemRoot/HOME）；显式传入对象时才隔离覆盖
  const spawnEnv = env === undefined ? undefined : { ...env };
  const reaper = createChildReaper();
  const jobDir = path.join(assetRoot, JOB_DIR);

  const runCli = (cliArgs, timeoutMs) => runProcess({ reaper, spawnFn, command, args: [...extraArgs, ...cliArgs], env: spawnEnv, cwd: assetRoot, timeoutMs });

  /** 版本探针：Angelo 与其内嵌 Blender 都要正好对上，任何一项不符即 ENV_BACKEND_UNAVAILABLE。 */
  async function probe() {
    await fs.mkdir(assetRoot, { recursive: true });
    const text = await runCli(['--version'], Math.min(PROBE_TIMEOUT_MS, maxTimeoutMs));
    return validateAngeloProbe(parseJson(text, '版本探针'));
  }

  async function verifyAsset(response) {
    const { file, sha256, bytes } = response.result.asset;
    const target = path.resolve(assetRoot, file);
    if (!inside(assetRoot, target)) throw toolError('INVALID_ANGELO_ASSET', `资产路径逃出资产根：${file}`, { received: file });
    const [rootReal, fileReal] = await Promise.all([fs.realpath(assetRoot), fs.realpath(target).catch(() => null)]);
    if (!fileReal || !inside(rootReal, fileReal)) throw toolError('INVALID_ANGELO_ASSET', `资产不存在或经符号链接逃出资产根：${file}`, { received: file });
    const stat = await fs.stat(fileReal);
    if (!stat.isFile()) throw toolError('INVALID_ANGELO_OUTPUT', `资产路径不是普通文件：${file}`, { received: file });
    if (stat.size !== bytes || bytes > MAX_ASSET_BYTES) throw toolError('INVALID_ANGELO_ASSET', `资产大小与声明不符：${file}`, { received: bytes });
    const data = new Uint8Array(await fs.readFile(fileReal));
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== sha256) throw new CoreError({ code: 'VERIFY_ASSET_DIGEST_MISMATCH', path: '/result/asset/sha256', received: digest, expected: sha256 });
    return { file: fileReal, bytes, sha256, glb: inspectGlb(data) };
  }

  /**
   * 跑一个 angelo-job/0.1：先探版本，再以 `angelo --file <spec> --out <assetRoot>` 出资产并核对。
   * 规格文件按请求内容的哈希命名，同一请求重跑只覆盖同一份文件，可安全重试。
   */
  async function runJob(request, { probeFirst = true } = {}) {
    const job = validateAngeloJobRequest(request);
    // 资产根可能还不存在：子进程以它为 cwd，缺目录会被当成「起不来」
    await fs.mkdir(assetRoot, { recursive: true });
    if (probeFirst) await probe();
    const spec = await writeSpec(jobDir, job);
    const text = await runCli(['--file', spec, '--out', assetRoot], Math.min(job.budget.timeoutMs, maxTimeoutMs));
    const response = validateAngeloJobResponse(parseJson(text, '作业响应'));
    return { request: job, response, asset: await verifyAsset(response) };
  }

  return Object.freeze({ id: ANGELO_BACKEND_ID, command, assetRoot, probe, runJob });
}
