#!/usr/bin/env node
// 独立合成编码工作进程：校验 comp-job/0.1、母版编码围栏、执行后端能力与亲和预算，零拷贝解析 ArtifactRef，隔离进程执行交付。
import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';
import { eventsTable } from '../kernel/eval/index.mjs';
import { checkContract } from './audio.mjs';
import { deliver, publishDirectory } from './deliver.mjs';
import { encode } from './encode.mjs';
import { assertSafeSegment, checkLocalityGuard, errorExitCode, resolveEncoderProfile, resolveExecutionEncoder } from './profiles.mjs';
import { framePath, stitchGraph } from './stitch.mjs';
import { CompError, bad } from './tool.mjs';

export const WORKER_PATH = fileURLToPath(import.meta.url);
export const MAX_SERVE_LINE_BYTES = 16 * 1024 * 1024;
const CAS_RE = /^cas:\/\/sha256\/([0-9a-f]{64})$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const serializeError = (err) => ({ code: typeof err?.code === 'string' ? err.code : 'failure.comp-worker', message: String(err?.message ?? err), hint: typeof err?.hint === 'string' ? err.hint : '' });
const deserializeError = (obj) => new CompError(obj?.code || 'failure.comp-worker', obj?.message || 'comp-worker 执行失败', obj?.hint || '');
const sleepAsync = (ms) => new Promise((r) => { setTimeout(r, ms); });
const sleepSync = (ms) => Atomics.wait(SYNC_SLEEP_BUF, 0, 0, ms);
const monoMs = () => Number(process.hrtime.bigint()) / 1e6;

function safeChildPath(baseDir, seg, label, { mustNotExist = true } = {}) {
  const safe = assertSafeSegment(seg, label);
  const base = resolve(baseDir);
  const dst = resolve(base, safe);
  if (dirname(dst) !== base || dst === base) throw bad(`${label} 越界：${JSON.stringify(seg)}`);
  if (mustNotExist && existsSync(dst)) throw bad(`${label} 目标已存在，禁止覆写：${safe}`);
  return dst;
}

function linkZeroCopy(src, dst) {
  try { linkSync(src, dst); }
  catch {
    try { symlinkSync(src, dst, process.platform === 'win32' ? 'file' : undefined); }
    catch { copyFileSync(src, dst); }
  }
}

function bestEffort(action) {
  try { return action(); } catch { return undefined; }
}

/** 零拷贝解析单个 ArtifactRef：始终校验 uri 格式与 UNC 禁令、单段安全 name、存在性、字节数与可选 sha256。 */
export function resolveArtifactRef(ref, { casRoot, verifySha256 = true } = {}) {
  if (!ref || typeof ref !== 'object' || typeof ref.uri !== 'string') throw bad('ArtifactRef 缺少有效的 uri');
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 0) throw bad(`ArtifactRef bytes 必须是非负安全整数：${ref.uri}`);
  if (ref.name !== undefined) assertSafeSegment(ref.name, 'ArtifactRef.name');
  const casMatch = CAS_RE.exec(ref.uri);
  let uriFilePath = null;
  if (!casMatch) {
    if (!ref.uri.startsWith('file://')) throw bad(`ArtifactRef uri 仅支持 cas://sha256/<64hex> 或 file://：${ref.uri}`);
    let parsed;
    try { parsed = new URL(ref.uri); } catch (e) { throw bad(`无法解析 file:// URI：${ref.uri}（${e.message}）`); }
    if (parsed.protocol !== 'file:') throw bad(`ArtifactRef uri 协议非法：${ref.uri}`);
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      throw bad(`ArtifactRef 禁止远端 UNC 主机 file:// URI：${ref.uri}`);
    }
    try { uriFilePath = fileURLToPath(parsed); } catch (e) { throw bad(`无法解析 file:// URI：${ref.uri}（${e.message}）`); }
  }
  if (ref.sha256 !== undefined && !SHA_RE.test(ref.sha256)) throw bad(`ArtifactRef sha256 格式非法：${ref.sha256}`);
  if (casMatch && ref.sha256 !== undefined && ref.sha256 !== casMatch[1]) throw bad(`ArtifactRef uri 摘要 ${casMatch[1]} 与 sha256 字段 ${ref.sha256} 不一致`);
  let filePath = null;
  if (typeof ref.localPath === 'string' && ref.localPath.trim()) {
    filePath = resolve(ref.localPath);
    if (uriFilePath) {
      const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      if (norm(filePath) !== norm(resolve(uriFilePath))) {
        throw bad(`ArtifactRef localPath（${filePath}）与 file:// URI（${uriFilePath}）不一致`);
      }
    }
  } else if (uriFilePath) {
    filePath = uriFilePath;
  } else if (casMatch) {
    if (!casRoot) throw new CompError('contract.delivery-mismatch', `无法解析 CAS 引用 ${ref.uri}：未提供 localPath 或 casRoot`);
    const hex = casMatch[1];
    filePath = [join(casRoot, 'sha256', hex.slice(0, 2), hex), join(casRoot, 'sha256', hex), join(casRoot, hex.slice(0, 2), hex), join(casRoot, hex)]
      .find((p) => statSync(p, { throwIfNoEntry: false })?.isFile()) ?? null;
    if (!filePath) throw new CompError('contract.delivery-mismatch', `本地 CAS 找不到产物：${ref.uri}`);
  }
  const st = statSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new CompError('contract.delivery-mismatch', `输入产物不存在或不是普通文件：${filePath}`);
  if (st.size !== ref.bytes) throw new CompError('contract.delivery-mismatch', `输入产物字节数不符（${ref.uri}）：声明 ${ref.bytes}，实际 ${st.size}`);
  const expectedHash = casMatch?.[1] ?? ref.sha256 ?? null;
  if (expectedHash && verifySha256 !== false) {
    const actualHash = sha256File(filePath);
    if (actualHash !== expectedHash) throw new CompError('contract.delivery-mismatch', `输入产物 sha256 不符（${ref.uri}）：期望 ${expectedHash}，实际 ${actualHash}`);
  }
  return { path: filePath, bytes: st.size, sha256: expectedHash };
}

function inferSequenceKind(seq, artifacts, defaultKind) {
  if (seq.kind === 'exr' || seq.kind === 'png') return seq.kind;
  const probeExt = (s) => (typeof s === 'string' ? (/\.png(?:$|[?#])/i.test(s) ? 'png' : /\.exr(?:$|[?#])/i.test(s) ? 'exr' : null) : null);
  const fromPattern = probeExt(seq.pattern);
  if (fromPattern) return fromPattern;
  const first = artifacts?.[0];
  if (typeof first?.mime === 'string') {
    if (/png/i.test(first.mime)) return 'png';
    if (/exr/i.test(first.mime)) return 'exr';
  }
  return probeExt(first?.localPath) ?? probeExt(first?.name) ?? probeExt(first?.uri) ?? defaultKind ?? 'exr';
}

function resolveSequence(seq, { casRoot, verifySha256, ensureStageDir, ns, shotId, defaultKind }) {
  const { artifacts, overlay, ...rest } = seq;
  const start = seq.start ?? 0;
  let pattern = seq.pattern;
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    const resolved = artifacts.map((r) => resolveArtifactRef(r, { casRoot, verifySha256 }));
    const ext = inferSequenceKind(seq, artifacts, defaultKind);
    if (!(Boolean(pattern) && resolved.every((r, i) => resolve(framePath(pattern, start + i)) === r.path))) {
      const nsDir = safeChildPath(ensureStageDir(), ns, '暂存命名空间', { mustNotExist: false });
      mkdirSync(nsDir, { recursive: true });
      const dir = safeChildPath(nsDir, shotId, '帧暂存目录');
      mkdirSync(dir);
      for (let i = 0; i < resolved.length; i++) {
        const dst = safeChildPath(dir, `f${String(i).padStart(4, '0')}.${ext}`, '帧暂存文件');
        linkZeroCopy(resolved[i].path, dst);
      }
      pattern = join(dir, `f%04d.${ext}`);
      rest.start = 0;
      rest.kind ??= ext;
    }
  }
  const out = { ...rest, pattern };
  if (overlay) out.overlay = resolveSequence(overlay, { casRoot, verifySha256, ensureStageDir, ns: 'overlays', shotId, defaultKind: 'png' });
  return out;
}

function runPreviewEncode({ film, lock, frames, view, tracks, audioScript, outDir, execEnc, timeoutMs, ensureStageDir }) {
  if (typeof outDir !== 'string' || !outDir.trim() || outDir.includes('\0')) throw bad('outDir 必须是不含空字节的非空路径');
  const destination = resolve(outDir);
  const st = lstatSync(destination, { throwIfNoEntry: false });
  if (st) {
    if (!st.isDirectory()) throw bad('输出路径已存在且不是目录');
    if (readdirSync(destination).length) throw bad('输出目录必须为空');
  }
  const audioMode = film.audio ? (film.audio.mode ?? 'script') : 'none';
  if (audioMode !== 'none' || tracks.length > 0 || audioScript !== undefined) {
    throw new CompError('contract.unsupported-option', 'preview 独立快速预览编码暂不支持音轨/混音，请使用完整交付模式或将 audio 置为 none');
  }
  const lockObj = typeof lock === 'string' ? JSON.parse(readFileSync(lock, 'utf8')) : lock;
  checkContract({ format: 'lock-check/0.1', film, lock: lockObj }, 'lock-check/0.1');
  const hasScene = film.shots.some((s) => s.colorRef === 'scene');
  let chain;
  const lockedChain = lockObj.viewChain?.[film.style.view.scene];
  if (hasScene && lockedChain) {
    if (typeof view.chainDir !== 'string' || !view.chainDir.trim()) {
      throw bad(`锁里 ${film.style.view.scene} 是算子链（viewChain），要给算子文件所在的目录 view.chainDir`);
    }
    chain = { dir: resolve(view.chainDir), chain: lockedChain };
  } else if (hasScene) {
    if (!view.lutPath) throw bad(`有场景参考镜头，要显式给 style.view.scene（${film.style.view.scene}）对应的 .cube 查找表 view.lutPath`);
    let lutSha;
    try { lutSha = `sha256:${sha256File(view.lutPath)}`; }
    catch (err) { throw bad(`无法读取查找表 ${view.lutPath}：${err.message}`); }
    const locked = lockObj.view?.[film.style.view.scene];
    if (locked !== lutSha) throw new CompError('contract.delivery-mismatch', `查找表 ${film.style.view.scene} 的哈希 ${lutSha} 和锁文件里的 ${locked} 不同`);
  }
  const shots = film.shots.map((s) => ({ ...frames[s.id], id: s.id, in: s.in, out: s.out, colorRef: s.colorRef }));
  const workDir = safeChildPath(ensureStageDir(), 'stitch-lut', 'sRGB LUT 生成目录');
  mkdirSync(workDir);
  const graph = stitchGraph({
    shots, size: film.output.size, fps: film.output.fps, view: { ...view, chain }, workDir,
    finish: film.style?.finish, transitions: film.transitions ?? [], shotSeeds: lockObj.seeds,
  });
  const stageOut = safeChildPath(ensureStageDir(), 'preview-out', 'preview 暂存目录');
  mkdirSync(stageOut);
  const stagedPreview = join(stageOut, 'preview.mp4');
  encode({ graph, outputs: [{ preset: 'preview', path: stagedPreview }], tier: execEnc.compTier, hwEncoder: execEnc.hwEncoder, timeoutMs });
  const buf = readFileSync(stagedPreview);
  mkdirSync(dirname(destination), { recursive: true });
  try {
    publishDirectory(stageOut, destination);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    mkdirSync(destination, { recursive: true });
    copyFileSync(stagedPreview, join(destination, 'preview.mp4'));
  }
  return { dir: destination, files: { 'preview.mp4': { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') } } };
}

/** 在当前进程内校验并执行一条 comp-job/0.1 合成作业。 */
export function executeCompJob(job, { localityGroup, verifySha256 = true, stageDir: providedStageDir } = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job) || job.format !== 'comp-job/0.1') throw bad('输入须为 comp-job/0.1 对象');
  const profile = resolveEncoderProfile({ deliveryTier: job.deliveryTier, encoder: job.encoder });
  const locality = checkLocalityGuard(job, { workerLocalityGroup: localityGroup });
  const execEnc = resolveExecutionEncoder(profile);
  checkContract(job, 'comp-job/0.1');

  const { inputs, output } = job;
  const casRoot = output.casRoot;
  let ownedStageDir = null;
  let usedProvidedStage = false;
  const ensureStageDir = () => {
    if (providedStageDir) { usedProvidedStage = true; mkdirSync(providedStageDir, { recursive: true }); return providedStageDir; }
    return (ownedStageDir ??= mkdtempSync(join(tmpdir(), 'beiming-comp-stage-')));
  };
  try {
    const declaredShots = new Set(inputs.film.shots.map((s) => s.id));
    for (const key of Object.keys(inputs.frames)) {
      assertSafeSegment(key, 'inputs.frames 镜头键');
      if (!declaredShots.has(key)) throw bad(`inputs.frames 包含未在 film.shots 中声明的镜头：${key}`);
    }
    const lock = typeof inputs.lock?.uri === 'string' ? resolveArtifactRef(inputs.lock, { casRoot, verifySha256 }).path : inputs.lock;
    const frames = {};
    for (const shot of inputs.film.shots) {
      const shotId = assertSafeSegment(shot.id, 'shot.id');
      frames[shotId] = resolveSequence(inputs.frames[shotId], { casRoot, verifySha256, ensureStageDir, ns: 'frames', shotId });
    }
    const view = {};
    if (inputs.view?.shaper) view.shaper = inputs.view.shaper;
    if (inputs.view?.lut) {
      const r = resolveArtifactRef(inputs.view.lut, { casRoot, verifySha256 });
      if (inputs.view.lut.name !== undefined) assertSafeSegment(inputs.view.lut.name, 'inputs.view.lut.name');
      if (r.path.toLowerCase().endsWith('.cube')) {
        view.lutPath = r.path;
      } else {
        const rawName = inputs.view.lut.name ?? 'view.cube';
        const lutName = rawName.toLowerCase().endsWith('.cube') ? rawName : `${rawName}.cube`;
        const dst = safeChildPath(ensureStageDir(), lutName, 'inputs.view.lut.name');
        linkZeroCopy(r.path, dst);
        view.lutPath = dst;
      }
    }
    if (inputs.view?.chainDir) {
      for (const ref of inputs.view.chainArtifacts ?? []) resolveArtifactRef(ref, { casRoot, verifySha256 });
      view.chainDir = resolve(inputs.view.chainDir);
    } else if (Array.isArray(inputs.view?.chainArtifacts) && inputs.view.chainArtifacts.length > 0) {
      const chainDir = safeChildPath(ensureStageDir(), 'view-chain', 'view-chain 暂存目录');
      mkdirSync(chainDir);
      for (const ref of inputs.view.chainArtifacts) {
        const r = resolveArtifactRef(ref, { casRoot, verifySha256 });
        const seg = ref.name ?? basename(r.path);
        const dst = safeChildPath(chainDir, seg, 'inputs.view.chainArtifacts[].name');
        linkZeroCopy(r.path, dst);
      }
      view.chainDir = chainDir;
    }
    const tracks = (inputs.tracks ?? []).map((t) => ({
      path: resolveArtifactRef(t.artifact, { casRoot, verifySha256 }).path, at: t.at ?? 0, ...(t.gainDb !== undefined ? { gainDb: t.gainDb } : {}),
    }));
    const events = inputs.events ?? eventsTable(inputs.film);
    const result = execEnc.mode === 'preview'
      ? runPreviewEncode({ film: inputs.film, lock, frames, view, tracks, audioScript: inputs.audioScript, outDir: output.outDir, execEnc, timeoutMs: job.timeoutMs, ensureStageDir })
      : deliver({
        film: inputs.film, events, lock, frames, view, outDir: output.outDir, tier: execEnc.compTier, tracks,
        ...(inputs.bed !== undefined ? { bed: inputs.bed } : {}),
        ...(inputs.audioScript !== undefined ? { audioScript: inputs.audioScript } : {}),
        ...(job.timeoutMs !== undefined ? { timeoutMs: job.timeoutMs } : {}),
      });
    return { ...result, workerPid: process.pid, profile, effectiveEncoder: execEnc.effectiveEncoder, locality };
  } finally {
    if (ownedStageDir) rmSync(ownedStageDir, { recursive: true, force: true });
    if (usedProvidedStage && providedStageDir) rmSync(providedStageDir, { recursive: true, force: true });
  }
}

function isGroupAlive(pid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(-pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

function killWorkerTree(pid, force = false) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') {
    bestEffort(() => spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 3000 }));
    return;
  }
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  try { process.kill(-pid, sig); } catch { bestEffort(() => process.kill(pid, sig)); }
}

async function reapWorkerTree(pid, graceMs = 250) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') { killWorkerTree(pid, true); return; }
  killWorkerTree(pid, false);
  const softUntil = monoMs() + graceMs;
  while (monoMs() < softUntil) {
    if (!isGroupAlive(pid)) return;
    await sleepAsync(20);
  }
  if (!isGroupAlive(pid)) return;
  killWorkerTree(pid, true);
  const hardUntil = monoMs() + 500;
  while (monoMs() < hardUntil && isGroupAlive(pid)) await sleepAsync(20);
}

function reapWorkerTreeSync(pid, graceMs = 200) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') { killWorkerTree(pid, true); return; }
  killWorkerTree(pid, false);
  const softUntil = monoMs() + graceMs;
  while (monoMs() < softUntil) {
    if (!isGroupAlive(pid)) return;
    sleepSync(20);
  }
  if (!isGroupAlive(pid)) return;
  killWorkerTree(pid, true);
  const hardUntil = monoMs() + 400;
  while (monoMs() < hardUntil && isGroupAlive(pid)) sleepSync(20);
}

function mapProcessFailure(status, stderrText, outPath) {
  if (existsSync(outPath)) {
    const payload = bestEffort(() => JSON.parse(readFileSync(outPath, 'utf8')));
    if (payload?.ok === true) return { ok: true, result: payload.result };
    if (payload?.error) return { ok: false, error: deserializeError(payload.error) };
  }
  const code = status === 2 ? 'usage.bad-argument' : status === 3 ? 'env.ffmpeg-missing'
    : status === 4 ? 'contract.bad-value' : status === 124 ? 'timeout.ffmpeg' : 'failure.comp-worker';
  const tail = String(stderrText ?? '').trim().slice(-400);
  return { ok: false, error: new CompError(code, `comp-worker 异常退出（code=${status}）${tail ? `：${tail}` : ''}`) };
}

/** 宿主可编程异步入口：以独立 Node 子进程执行 comp-worker，支持 signal 取消、超时与完整进程组清理。 */
export function runCompWorkerJob(job, { localityGroup, signal, timeoutMs, onSpawn, onExit } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new CompError('failure.comp-worker', '合成作业已取消'));
  const effectiveTimeout = timeoutMs ?? job?.timeoutMs;
  const work = mkdtempSync(join(tmpdir(), 'beiming-comp-worker-'));
  const jobPath = join(work, 'job.json'), outPath = join(work, 'result.json'), stagePath = join(work, 'stage');
  try {
    writeFileSync(jobPath, JSON.stringify(job));
  } catch (err) {
    rmSync(work, { recursive: true, force: true });
    return Promise.reject(err);
  }
  const args = [WORKER_PATH, '--job', jobPath, '--out', outPath, '--stage-dir', stagePath, ...(localityGroup ? ['--locality', localityGroup] : [])];

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false, aborted = false, timedOut = false, timeoutHandle = null, reapPromise = null, stderr = '';
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    const pid = child.pid;
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-8192); });
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (pid) bestEffort(() => onExit?.(pid));
      rmSync(work, { recursive: true, force: true });
      if (err) rejectPromise(err); else resolvePromise(value);
    };
    const terminate = () => { reapPromise ??= reapWorkerTree(pid, 250); };
    const onAbort = () => { aborted = true; terminate(); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (Number.isFinite(effectiveTimeout) && effectiveTimeout > 0) {
      timeoutHandle = setTimeout(() => { timedOut = true; terminate(); }, effectiveTimeout);
      timeoutHandle.unref?.();
    }
    child.on('error', (err) => finish(new CompError('failure.comp-worker', `无法启动 comp-worker：${err.message}`)));
    child.on('close', (code) => {
      const waitGroup = reapPromise ?? (isGroupAlive(pid) ? reapWorkerTree(pid, 250) : Promise.resolve());
      waitGroup.finally(() => {
        if (aborted) return finish(signal?.reason ?? new CompError('failure.comp-worker', '合成作业已取消'));
        if (timedOut) return finish(CompError.toolTimeout('comp-worker', effectiveTimeout));
        const mapped = mapProcessFailure(code, stderr, outPath);
        return mapped.ok ? finish(null, mapped.result) : finish(mapped.error);
      });
    });
    if (pid) bestEffort(() => onSpawn?.(pid));
    if (signal?.aborted && !aborted) onAbort();
  });
}

/** 宿主同步调用入口：在脱离进程组的独立 Node 子进程执行 comp-worker，超时/异常时清理进程树（Windows 同步超时无法遍历已退出父进程的孤儿后代，长作业或可取消场景请使用异步 runCompWorkerJob）。 */
export function runCompWorkerJobSync(job, { localityGroup, timeoutMs } = {}) {
  const effectiveTimeout = timeoutMs ?? job?.timeoutMs;
  const work = mkdtempSync(join(tmpdir(), 'beiming-comp-worker-'));
  const jobPath = join(work, 'job.json'), outPath = join(work, 'result.json'), stagePath = join(work, 'stage');
  try {
    writeFileSync(jobPath, JSON.stringify(job));
    const args = [WORKER_PATH, '--job', jobPath, '--out', outPath, '--stage-dir', stagePath, ...(localityGroup ? ['--locality', localityGroup] : [])];
    const run = spawnSync(process.execPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: effectiveTimeout,
      detached: process.platform !== 'win32', windowsHide: true,
    });
    if (run.pid && (run.error || run.signal || isGroupAlive(run.pid))) reapWorkerTreeSync(run.pid, 200);
    if (run.error?.code === 'ETIMEDOUT') throw CompError.toolTimeout('comp-worker', effectiveTimeout);
    if (run.error) throw new CompError('failure.comp-worker', `无法启动 comp-worker：${run.error.message}`);
    const mapped = mapProcessFailure(run.status, run.stderr, outPath);
    if (mapped.ok) return mapped.result;
    throw mapped.error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const opts = { serve: false, job: null, out: null, locality: null, stageDir: null, maxLineBytes: MAX_SERVE_LINE_BYTES };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--serve') opts.serve = true;
    else if (a === '--job' && argv[i + 1]) opts.job = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--locality' && argv[i + 1]) opts.locality = argv[++i];
    else if (a === '--stage-dir' && argv[i + 1]) opts.stageDir = argv[++i];
    else if (a === '--max-line-bytes' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 64) throw bad(`--max-line-bytes 必须是 >= 64 的整数，给的是 ${n}`);
      opts.maxLineBytes = n;
    } else throw bad(`未知参数或缺少取值：${a}`);
  }
  return opts;
}

async function runServe(localityGroup, maxLineBytes = MAX_SERVE_LINE_BYTES) {
  let stdoutBroken = false;
  const exitClean = () => process.exit(0);
  process.on('SIGTERM', exitClean);
  process.on('SIGINT', exitClean);
  process.stdout.on('error', (err) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') { stdoutBroken = true; process.exit(0); }
  });
  const reply = (obj) => {
    if (stdoutBroken || process.stdout.destroyed) return;
    bestEffort(() => process.stdout.write(`${JSON.stringify(obj)}\n`));
  };
  const handleLine = (buf) => {
    const line = buf.toString('utf8').trim();
    if (!line) return;
    let req;
    try {
      req = JSON.parse(line);
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw bad('请求必须是 JSON 对象');
    } catch (err) {
      reply({ id: null, ok: false, error: serializeError(bad(`无效 JSON 请求：${err.message}`)) });
      return;
    }
    const id = req.id ?? null;
    try {
      const result = executeCompJob(req.job, { localityGroup: req.localityGroup ?? localityGroup });
      reply({ id, ok: true, result });
    } catch (err) {
      reply({ id, ok: false, error: serializeError(err) });
    }
  };
  let parts = [], bytes = 0, discarding = false;
  for await (const raw of process.stdin) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(0x0a, offset);
      const end = nl >= 0 ? nl : chunk.length;
      const slice = chunk.subarray(offset, end);
      if (!discarding) {
        if (bytes + slice.length > maxLineBytes) { parts = []; bytes = 0; discarding = true; }
        else if (slice.length > 0) { parts.push(slice); bytes += slice.length; }
      }
      if (nl >= 0) {
        if (discarding) {
          discarding = false;
          reply({ id: null, ok: false, error: serializeError(bad(`请求单行超过最大字节限制 ${maxLineBytes}`)) });
        } else {
          const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
          parts = []; bytes = 0;
          handleLine(buf);
        }
        offset = nl + 1;
      } else {
        offset = chunk.length;
      }
    }
  }
  if (discarding) reply({ id: null, ok: false, error: serializeError(bad(`请求单行超过最大字节限制 ${maxLineBytes}`)) });
  else if (bytes > 0) handleLine(parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes));
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.serve) { await runServe(opts.locality, opts.maxLineBytes); return; }
  if (!opts.job) throw bad('用法：node beiming/comp/worker.mjs --job <manifest.json> --out <result.json> [--locality <group>] | --serve [--locality <group>]');
  try {
    let job;
    try { job = JSON.parse(readFileSync(opts.job, 'utf8')); }
    catch (err) { throw bad(`无法读取或解析作业清单 ${opts.job}：${err.message}`); }
    const result = executeCompJob(job, { localityGroup: opts.locality, stageDir: opts.stageDir });
    const text = `${JSON.stringify({ ok: true, result }, null, 2)}\n`;
    if (opts.out) { mkdirSync(dirname(resolve(opts.out)), { recursive: true }); writeFileSync(opts.out, text); }
    else process.stdout.write(text);
  } catch (err) {
    const payload = { ok: false, error: serializeError(err) };
    if (opts.out) bestEffort(() => {
      mkdirSync(dirname(resolve(opts.out)), { recursive: true });
      writeFileSync(opts.out, `${JSON.stringify(payload, null, 2)}\n`);
    });
    process.stderr.write(`${payload.error.code}: ${payload.error.message}\n`);
    process.exit(errorExitCode(payload.error.code));
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const real = realpathSync.native ?? realpathSync;
  try { return norm(real(process.argv[1])) === norm(real(WORKER_PATH)); }
  catch { return norm(resolve(process.argv[1])) === norm(resolve(WORKER_PATH)); }
}

if (isMainEntry()) {
  runCli().catch((err) => {
    const e = serializeError(err);
    process.stderr.write(`${e.code}: ${e.message}\n`);
    process.exit(errorExitCode(e.code));
  });
}
