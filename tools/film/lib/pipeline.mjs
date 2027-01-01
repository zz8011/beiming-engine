// 北冥仓库 · 出片编排 · 步骤执行器：按顺序跑具名步骤，支持 --from / --to、输入哈希命中缓存时跳过、相邻分支并发与早停、逐步计时与日志。
// 步骤定义（页面型在 engine/render/build.mjs，B 原生在 tools/film/lib/native-steps.mjs，D 光追在 tools/film/lib/pathtrace-steps.mjs，交付在 deliver.mjs）：
//   { id, title, parallelGroup?, parallelBranch?, when?(ctx) → bool | 不跑原因, key?(ctx) → 输入哈希, outputs?(ctx) → { 产物名: 相对路径 },
//     run(ctx) → meta?, restored?(ctx, meta), cacheHit?(ctx, key) → { runId } | null, cacheStore?(ctx, key) }
//   parallelGroup + parallelBranch：相邻且同组的多分支均落在 [iFrom, iTo] 且未开启 BEIMING_PIPELINE_SERIAL=1 / parallel:false 时并发执行，
//     共享 AbortController 任一支路失败即刻早停对侧，按原始步骤顺序写回 ctx.steps 并在 ctx.timing.parallelSavedSeconds 记录并发省时。
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { EXIT, FilmError } from './exit.mjs';
import * as cache from './cache.mjs';
import { rebuildCommand } from './profiles.mjs';

export function stepIds(steps) { return steps.map(s => s.id); }

export function checkStepName(steps, name, flag) {
  if (name && !steps.some(s => s.id === name)) {
    throw new FilmError(EXIT.USAGE, 'step-unknown', `${flag} ${name}：这条出片链没有这一步`, `可用步骤（按顺序）：${stepIds(steps).join(' → ')}`);
  }
}

const isSerialEnv = env => ['1', 'true', 'yes'].includes(String(env?.BEIMING_PIPELINE_SERIAL ?? '').trim().toLowerCase());

function abortReason(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new FilmError(EXIT.RUN, 'step-aborted', typeof signal?.reason === 'string' && signal.reason ? signal.reason : '并行支路已中止');
  err.name = 'AbortError';
  return err;
}

function makeBranchCtx(ctx, signal) {
  const state = { currentStep: null };
  const wrappedExec = typeof ctx.exec === 'function'
    ? (cmd, args, o = {}) => {
      if (signal.aborted) return Promise.reject(abortReason(signal));
      const logFile = o.logFile !== undefined
        ? o.logFile
        : (state.currentStep && typeof ctx.logFile === 'function' ? ctx.logFile(state.currentStep) : undefined);
      return ctx.exec(cmd, args, { ...o, ...(logFile !== undefined ? { logFile } : {}), ...(o.signal === undefined ? { signal } : {}) });
    }
    : undefined;
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'currentStep') return state.currentStep;
      if (prop === 'signal') return signal;
      if (prop === 'exec' && wrappedExec) return wrappedExec;
      return Reflect.get(target, prop, target);
    },
    set(target, prop, value) {
      if (prop === 'currentStep') { state.currentStep = value; return true; }
      if (prop === 'signal') return true;
      return Reflect.set(target, prop, value, target);
    },
    has(target, prop) { return prop === 'currentStep' || prop === 'signal' || Reflect.has(target, prop); },
  });
}

function findParallelRun(steps, start, iFrom, iTo, allowParallel, ctx) {
  if (!allowParallel || start < iFrom) return null;
  const group = steps[start]?.parallelGroup;
  if (!group || !steps[start]?.parallelBranch) return null;
  let end = start;
  while (end + 1 <= iTo && steps[end + 1]?.parallelGroup === group && steps[end + 1]?.parallelBranch) end++;
  const branches = new Map();
  for (let idx = start; idx <= end; idx++) {
    if (typeof steps[idx].parallelWhen === 'function' && !steps[idx].parallelWhen(ctx)) return null;
    const b = steps[idx].parallelBranch;
    if (!branches.has(b)) branches.set(b, []);
    branches.get(b).push({ idx, step: steps[idx] });
  }
  return branches.size >= 2 ? { group, start, end, branches: [...branches.entries()] } : null;
}

async function runSingleStep(stepCtx, s, { forced, needCache, from, signal = null, onRecord }) {
  const rec = { id: s.id, title: s.title, status: 'pending', seconds: 0 };
  onRecord(rec);
  const why = s.when ? s.when(stepCtx) : true;
  if (why !== true) { rec.status = 'skipped'; rec.reason = typeof why === 'string' ? why : '不适用'; stepCtx.log(`· ${s.title}：跳过（${rec.reason}）`); return rec; }
  const t0 = Date.now();
  stepCtx.currentStep = s.id;
  const checkAborted = () => { if (signal?.aborted) { rec.status = 'failed'; rec._abortedBySibling = true; throw abortReason(signal); } };
  checkAborted();
  const key = s.key ? await s.key(stepCtx) : null;
  checkAborted();
  const failed = e => {
    rec.status = 'failed';
    if (signal?.aborted) rec._abortedBySibling = true;
    rec.error = e?.message ? String(e.message).split('\n')[0].slice(0, 500) : String(e);
    throw e;
  };
  if (key && !forced) {
    const hit = s.cacheHit ? await s.cacheHit(stepCtx, key) : cache.lookup(stepCtx.outRoot, s.id, key);
    if (hit) {
      const meta = s.cacheHit ? { ...(hit.meta || {}) } : cache.restore(hit, stepCtx.run.dir);
      fillArt(stepCtx, s);
      stepCtx.meta[s.id] = meta;
      try { await s.restored?.(stepCtx, meta); } catch (e) { failed(e); }
      rec.status = 'cached'; rec.key = key; rec.from = hit.runId || null; rec.seconds = +((Date.now() - t0) / 1000).toFixed(2);
      if (meta && Object.keys(meta).length) rec.meta = meta;
      stepCtx.log(`· ${s.title}：输入没变，复用 ${hit.runId || '上次'} 的结果`);
      return rec;
    }
  }
  if (needCache && key) {
    throw new FilmError(EXIT.USAGE, 'from-needs-cache', `--from ${from} 要求前面的「${s.title}」（${s.id}）能复用缓存，但它的输入变了或缓存已清`, `去掉 --from 整条重跑：${rebuildCommand(stepCtx.film, stepCtx)}`);
  }
  stepCtx.log(`▶ ${s.title}`);
  rec.status = 'running';
  rec._started = true;
  try {
    const meta = await s.run(stepCtx);
    checkAborted();
    stepCtx.meta[s.id] = meta || {};
    fillArt(stepCtx, s);
    rec.status = 'done';
    if (meta && Object.keys(meta).length) rec.meta = meta;
    if (key && s.cacheStore) { s.cacheStore(stepCtx, key); rec.key = key; }
    else if (key && s.outputs) {
      const files = Object.values(s.outputs(stepCtx)).flat().filter(r => fs.existsSync(path.join(stepCtx.run.dir, r)));
      cache.store(stepCtx.outRoot, s.id, key, stepCtx.run.dir, files, meta || {}, stepCtx.run.id);
      rec.key = key;
    }
    return rec;
  } catch (e) {
    failed(e);
  } finally {
    rec.seconds = +((Date.now() - t0) / 1000).toFixed(2);
    if (!rec._abortedBySibling) stepCtx.timing[s.id] = rec.seconds;
  }
}

async function runParallelGroup(ctx, run, { iFrom, from, noCache }) {
  const wallStart = performance.now();
  const branchDurationsMs = [];
  const recsByIdx = new Map();
  const ac = new AbortController();
  let firstFailure = null;

  await Promise.allSettled(run.branches.map(async ([branchName, items]) => {
    const branchCtx = makeBranchCtx(ctx, ac.signal);
    const bStart = performance.now();
    try {
      for (const { idx, step } of items) {
        if (ac.signal.aborted) break;
        const forced = noCache || (idx >= iFrom && !!from);
        try {
          await runSingleStep(branchCtx, step, { forced, needCache: idx < iFrom, from, signal: ac.signal, onRecord: rec => recsByIdx.set(idx, rec) });
        } catch (err) {
          if (!firstFailure) {
            firstFailure = { err, stepId: step.id, branchName };
            ac.abort(err);
          } else {
            const rec = recsByIdx.get(idx);
            if (rec) rec._abortedBySibling = true;
          }
          throw err;
        }
      }
    } finally {
      branchDurationsMs.push(performance.now() - bStart);
    }
  }));

  for (let idx = run.start; idx <= run.end; idx++) {
    const rec = recsByIdx.get(idx);
    if (!rec) continue;
    if (rec._abortedBySibling) {
      if (rec._started) {
        ctx.timing[rec.id] = rec.seconds;
        const logHint = typeof ctx.relLog === 'function' ? `，日志见 ${ctx.relLog(rec.id)}` : '';
        ctx.note?.('parallel-sibling-aborted', `并行兄弟步骤「${rec.title}」（${rec.id}）因 ${firstFailure?.stepId || '对侧分支'} 失败被中止（已运行 ${rec.seconds}s${logHint}）`);
      }
      continue;
    }
    delete rec._abortedBySibling;
    delete rec._started;
    ctx.steps.push(rec);
  }
  if (firstFailure) { ctx.currentStep = firstFailure.stepId; throw firstFailure.err; }

  const wallMs = performance.now() - wallStart;
  const savedSec = Math.max(0, (branchDurationsMs.reduce((a, b) => a + b, 0) - wallMs) / 1000);
  ctx.timing.parallelSavedSeconds = +((ctx.timing.parallelSavedSeconds || 0) + savedSec).toFixed(3);
}

export async function runSteps(ctx, steps, { from = null, to = null, noCache = false, parallel = true } = {}) {
  checkStepName(steps, from, '--from');
  checkStepName(steps, to, '--to');
  const ids = stepIds(steps);
  const iFrom = from ? ids.indexOf(from) : 0, iTo = to ? ids.indexOf(to) : ids.length - 1;
  if (iTo < iFrom) throw new FilmError(EXIT.USAGE, 'step-order', `--to ${to} 在 --from ${from} 之前`, `步骤顺序：${ids.join(' → ')}`);
  const allowParallel = parallel !== false && !isSerialEnv(process.env) && !isSerialEnv(ctx?.env);
  for (let i = 0; i <= iTo; i++) {
    const run = findParallelRun(steps, i, iFrom, iTo, allowParallel, ctx);
    if (run) { await runParallelGroup(ctx, run, { iFrom, from, noCache }); i = run.end; continue; }
    const forced = noCache || (i >= iFrom && !!from);
    await runSingleStep(ctx, steps[i], { forced, needCache: i < iFrom, from, onRecord: rec => ctx.steps.push(rec) });
  }
  ctx.currentStep = null;
  return { complete: iTo === ids.length - 1 };
}

function fillArt(ctx, s) {
  if (!s.outputs) return;
  for (const [k, r] of Object.entries(s.outputs(ctx))) {
    const list = Array.isArray(r) ? r : [r];
    const absList = list.map(x => path.join(ctx.run.dir, x)).filter(p => fs.existsSync(p));
    if (absList.length) ctx.art[k] = Array.isArray(r) ? absList : absList[0];
  }
}
