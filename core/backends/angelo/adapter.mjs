// 北冥引擎 · Angelo 进程外隔离适配器：只以子进程 CLI + JSON 与 GPL-3.0 的 Angelo 2.4.0 交互，绝不进程内装载。
// 资产产出一律当不可信输入：路径钉在资产根内（含符号链接逃逸）、大小、SHA-256、GLB 结构逐项核对后才放行。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { spawn } from 'node:child_process';
import process from 'node:process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CoreError, plainRecord } from '../../kernel/errors.mjs';
import { createChildReaper } from '../worker-reap.mjs';
import { ANGELO_BACKEND_ID, MAX_ASSET_BYTES, inspectGlb, validateAngeloJobRequest, validateAngeloJobResponse, validateAngeloProbe } from './contract.mjs';

/** Angelo 2.4.0 自身钉在 Blender 5.3.1；清单里只能以 subprocess 隔离登记，in-process 被 plugin-manifest 拒。 */
export const ANGELO_ISOLATION = Object.freeze({ id: ANGELO_BACKEND_ID, license: 'GPL-3.0-only', isolation: 'subprocess' });
const PROBE_TIMEOUT_MS = 30_000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const STDERR_TAIL_CHARS = 2000;
const JOB_DIR = '.angelo-jobs';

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
    const abort = (reason) => {
      void reaper.killAndReap(child);
      child.stdout.destroy();
      child.stderr.destroy();
      settle(() => reject(reason === 'timeout'
        ? toolError('TIMEOUT_ANGELO_JOB', `Angelo 超过 ${timeoutMs}ms 未结束，已终止`, { stderrTail: tail(stderrText) })
        : toolError('INVALID_ANGELO_OUTPUT', 'Angelo 标准输出超过 1 MiB，已终止', { stderrTail: tail(stderrText) })));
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

export function createAngeloAdapter({
  command = 'angelo',
  args = [],
  env = {},
  assetRoot,
  maxTimeoutMs = 3_600_000,
  spawnFn = spawn,
} = {}) {
  if (typeof command !== 'string' || !command.trim()) throw new CoreError({ code: 'INVALID_VALUE', path: '/command', received: command, expected: 'Angelo 可执行文件' });
  if (typeof assetRoot !== 'string' || !path.isAbsolute(assetRoot)) throw new CoreError({ code: 'INVALID_VALUE', path: '/assetRoot', received: assetRoot, expected: '资产根的绝对路径' });
  if (!plainRecord(env) || !Array.isArray(args)) throw new CoreError({ code: 'INVALID_VALUE', path: '/adapter', expected: 'env 为对象、args 为数组' });
  const extraArgs = args.map(String);
  const reaper = createChildReaper();
  const jobDir = path.join(assetRoot, JOB_DIR);

  const runCli = (cliArgs, timeoutMs) => runProcess({ reaper, spawnFn, command, args: [...extraArgs, ...cliArgs], env, cwd: assetRoot, timeoutMs });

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
    if ((await fs.stat(fileReal)).size !== bytes || bytes > MAX_ASSET_BYTES) throw toolError('INVALID_ANGELO_ASSET', `资产大小与声明不符：${file}`, { received: bytes });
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
    await fs.mkdir(jobDir, { recursive: true });
    const spec = path.join(jobDir, `${createHash('sha256').update(JSON.stringify(job)).digest('hex')}.job.json`);
    await fs.writeFile(spec, JSON.stringify(job), 'utf8');
    const text = await runCli(['--file', spec, '--out', assetRoot], Math.min(job.budget.timeoutMs, maxTimeoutMs));
    const response = validateAngeloJobResponse(parseJson(text, '作业响应'));
    return { request: job, response, asset: await verifyAsset(response) };
  }

  return Object.freeze({ id: ANGELO_BACKEND_ID, command, assetRoot, probe, runJob });
}
