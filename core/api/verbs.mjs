// 北冥引擎 · 同构 5 动词门面。所有传输层共用这里的内存实现。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import { processEnv } from '../foundation/config.mjs';
import { compileFilmIR, computeIrLockHash, MINIMAL_FILM_IR_EXAMPLE } from '../kernel/film-ir.mjs';
import { frameToSampleIndex } from '../kernel/time.mjs';
import { CoreError, createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE, plainRecord } from '../kernel/errors.mjs';
import { isFaststartFile, topLevelBoxesFile } from '../comp/faststart.mjs';
import { isFastCodecMode } from '../comp/hw-codec.mjs';
import { master, frameToSample, parseRational } from '../../packages/audio/index.mjs';
import { attachEnvelope, assertPlainObject, envMissing, invalid, isAbortError, notFound, wrapCoreError } from './errors-helper.mjs';
import { applyJsonPatchFix, repairError } from './repair.mjs';
import { writeFailureRepro } from './repro-helper.mjs';
import { audioDelta, audioInfo, beatsFor, compareFrameMetrics, exposure, paramChanges, videoInfo, wavInfo } from './media-inspect.mjs';
import { assertValidPlan, createOutputSink, isPlan } from './stream-sink.mjs';
import { audioChannels, captureRun, loadDeclaredTracks, registryFor, resolveRunId } from './run-pipeline.mjs';
import { renderBlindAudioSlate, renderShotPreview } from './shot-preview.mjs';

const clock = () => performance.now();
const elapsed = (start) => Math.max(0, performance.now() - start);

function resolvePlan(input, opts = {}) {
  assertPlainObject(input, '');
  if (Object.hasOwn(input, 'lockHash')) return assertValidPlan(input);
  return compile(input, opts).plan;
}

function validateDeliveryOverride(baseDelivery, override) {
  assertPlainObject(override, '/delivery');
  const merged = { ...(baseDelivery ?? {}), ...override };
  try {
    return compileFilmIR({ ...MINIMAL_FILM_IR_EXAMPLE, delivery: merged }).delivery;
  } catch (error) {
    throw attachEnvelope(error);
  }
}

export function compile(spec, opts = {}) {
  const start = clock();
  const id = resolveRunId(opts);
  const registry = registryFor(opts);
  try {
    const plan = compileFilmIR(spec, { backends: registry });
    return { ok: true, runId: id, plan, lockHash: computeIrLockHash(plan), compileMs: elapsed(start) };
  } catch (error) {
    if (!(error instanceof CoreError)) throw wrapCoreError(error, '/compile', '成功编译 FilmIR');
    const repaired = repairError(error, spec, registry);
    // 最小示例里的后端也换成这里登记了的：照抄示例要能过
    const first = registry.list()[0]?.id;
    const example = error.minimalExample;
    const minimalExample = first && Array.isArray(example?.shots)
      ? { ...example, shots: example.shots.map((shot) => (registry.has(shot.backend) ? shot : { ...shot, backend: first })) }
      : example;
    const enriched = new CoreError({
      ...error.toJSON(),
      minimalExample,
      didYouMean: repaired.didYouMean ?? error.didYouMean,
      fix: repaired.fix?.length ? repaired.fix : error.fix,
    });
    throw attachEnvelope(enriched);
  }
}

export async function preview(planOrSpec, opts = {}) {
  const start = clock();
  const id = resolveRunId(opts);
  try {
    const plan = resolvePlan(planOrSpec, { ...opts, runId: id });
    const mode = opts.mode ?? 'stills';
    if (mode !== 'stills' && mode !== 'clip' && mode !== 'blind-audio') {
      throw invalid("preview mode 仅支持 'stills' | 'clip' | 'blind-audio'", '/mode', opts.mode);
    }
    if (mode === 'clip' || mode === 'blind-audio') {
      const clipResult = mode === 'blind-audio' || opts.blindAudio === true
        ? await renderBlindAudioSlate(plan, { ...opts, runId: id })
        : await renderShotPreview(plan, { ...opts, runId: id });
      return {
        ...clipResult,
        lockHash: plan.lockHash,
        baseLockHash: plan.lockHash,
        plan,
        previewMs: elapsed(start),
      };
    }
    const total = plan.output.frames;
    const count = opts.frames === undefined ? Math.min(4, total) : opts.frames;
    if (!Number.isSafeInteger(count) || count < 1 || count > total) {
      throw invalid('frames 必须是片长内的正整数', '/frames', count);
    }
    // opts.at：点名要哪几帧（试渲单帧用）；不给就按 count 在全片均匀取。
    if (opts.at !== undefined && !(Array.isArray(opts.at) && opts.at.length > 0 && opts.at.every((f) => Number.isSafeInteger(f) && f >= 0 && f < total))) {
      throw invalid(`at 必须是片长 [0, ${total}) 内的整数帧号组成的非空数组`, '/at', opts.at);
    }
    const frames = opts.at ? [...new Set(opts.at)].sort((x, y) => x - y)
      : Array.from({ length: count }, (_, i) => (count === 1 ? 0 : Math.round((i * (total - 1)) / (count - 1))));
    const scale = opts.scale ?? 0.25;
    if (!Number.isFinite(scale) || scale <= 0 || scale > 1) {
      throw invalid('scale 必须在 (0,1] 内', '/scale', scale);
    }
    if (opts.inspect !== undefined && typeof opts.inspect !== 'boolean') {
      throw invalid('inspect 必须是布尔值', '/inspect', opts.inspect);
    }
    if (opts.aov !== undefined && !(Array.isArray(opts.aov) && opts.aov.every((x) => typeof x === 'string'))) {
      throw invalid('aov 必须是字符串数组', '/aov', opts.aov);
    }
    const scaledSize = plan.output.size.map((n) => Math.max(2, 2 * Math.round((n * scale) / 2)));
    const scaledBase = { ...plan, output: { ...plan.output, size: scaledSize } };
    const previewLockHash = computeIrLockHash({ ...scaledBase, previewFrames: frames, previewScale: scale });
    const scaled = Object.freeze({ ...scaledBase, lockHash: previewLockHash });
    const result = await captureRun(scaled, { ...opts, runId: id }, { selected: frames, keepPixels: true, inspect: opts.inspect === true, aov: opts.aov });
    return {
      ok: true,
      runId: result.id,
      lockHash: previewLockHash,
      previewLockHash,
      baseLockHash: plan.lockHash,
      plan: scaled,
      job: result.job,
      frames: result.frames,
      previewMs: elapsed(start),
    };
  } catch (error) {
    const core = wrapCoreError(error, '/preview', '成功完成预览', opts.signal);
    core.reproDir = null;
    if (opts.runDir && core.code === 'INTERNAL_BUG' && !isAbortError(error, opts.signal)) {
      try {
        core.reproDir = await writeFailureRepro({
          verb: 'preview',
          error: core,
          input: planOrSpec ?? {},
          lock: {},
          env: opts.envSnapshot ?? {},
          runDir: opts.runDir,
          runId: id,
        });
      } catch (reproError) {
        core.reproError = reproError;
      }
    }
    throw core;
  }
}

// 终渲母带的入口守卫，两条都 Fail-Closed，是 render() 里排在最前的一步，任何渲染工作开始前就拒绝。
// · codecMode='fast'（硬件编码，不跨机器确定）只属于预览路径：经由 options 传进 render() 的一律拒绝。
// · BEIMING_AUDIO_STEMS 是统一出片传给声音脚本的分轨输出目录，母带渲染不能带着它跑。值是本机路径，报错里不回显；
//   未设置与空字符串都算没开。经 processEnv() 读真实进程环境而不是收 opts 注入，调用方没法拿一份干净的环境绕过。
function assertMasterRenderAllowed(opts) {
  if (isFastCodecMode(opts?.codecMode)) {
    throw invalid("终渲 render() 不接受 codecMode 'fast'（硬件编码只给显式 fast 的预览路径，母带固定走确定性软件编码）", '/codecMode', 'fast');
  }
  if (processEnv().BEIMING_AUDIO_STEMS) {
    throw envMissing('ENV_AUDIO_STEMS_SET', '终渲 render() 要求 BEIMING_AUDIO_STEMS 未设置或为空（分轨输出目录不得带进母带渲染）', '/env/BEIMING_AUDIO_STEMS', '已设置且非空');
  }
}

export async function render(planOrSpec, opts = {}) {
  const start = clock();
  const id = resolveRunId(opts);
  let plan;
  let sink = null;
  try {
    assertMasterRenderAllowed(opts);
    plan = resolvePlan(planOrSpec, { ...opts, runId: id });
    if (opts.delivery !== undefined) {
      const validated = validateDeliveryOverride(plan.delivery, opts.delivery);
      const merged = { ...plan, delivery: validated };
      plan = Object.freeze({ ...merged, lockHash: computeIrLockHash(merged) });
    }
    opts.signal?.throwIfAborted();
    let audio = audioChannels(opts.audio);
    if (audio) {
      // 显式 PCM 保持自身采样率；短音轨补静音至末帧，避免封装器提前结束视频。
      let samples;
      try { samples = frameToSampleIndex(plan.output.frames, plan.output.fps, Math.max(1, Math.round(audio.sampleRate))); }
      catch (error) { throw invalid('可表示的 PCM 音轨长度', '/audio', error.message); }
      if (samples > 0xffffffff) throw invalid('音轨长度超出 PCM 数组范围', '/audio', samples);
      if (audio.left.length < samples) {
        const pad = (channel) => {
          const padded = new Float32Array(samples);
          padded.set(channel);
          return padded;
        };
        audio = { ...audio, left: pad(audio.left), right: pad(audio.right) };
      }
    } else audio = await loadDeclaredTracks(plan, opts);
    // audioPlan.mode=script 声明了脚本配音：调用方必须先合成 PCM 再经 opts.audio 或 audioPlan.tracks 传入。
    // 两者都没有时 Fail-Closed，绝不静默返回 ok:true, audio:null, channels:0。
    if (!audio && plan.audioPlan?.mode === 'script') {
      const declaredTracks = Array.isArray(plan.audioPlan.tracks) ? plan.audioPlan.tracks.length : 0;
      throw envMissing(
        'ENV_AUDIO_UNRENDERED',
        'audioPlan.mode=script 需先合成 PCM，并通过 opts.audio（left/right PCM）或 audioPlan.tracks 传入 render()',
        '/audio',
        { mode: plan.audioPlan.mode, tracks: declaredTracks, optsAudio: opts.audio === undefined ? 'absent' : 'invalid' },
      );
    }
    if (audio) {
      audio = {
        ...master(audio, { ...plan.audioPlan, sampleRate: audio.sampleRate }),
        sampleRate: audio.sampleRate,
        channels: 2,
      };
    }
    sink = createOutputSink(plan, { ...opts, masteredAudio: audio });
    const keepPixels = Boolean(opts.keepFrames);
    const result = await captureRun(plan, { ...opts, runId: id }, {
      keepPixels,
      onOrderedPacket: (packet, context) => sink.writePacket(packet, context),
      onAbort: (reason) => sink?.abort(reason),
    });
    const writtenPath = await sink.finish();
    const deliveryReport = sink.deliveryReport;
    sink = null;
    const output = {
      ok: true,
      runId: id,
      lockHash: plan.lockHash,
      plan,
      job: result.job,
      frames: result.frames,
      audio,
      ...(writtenPath ? { out: writtenPath } : {}),
      ...(deliveryReport ? { delivery: deliveryReport } : {}),
    };
    output.inspection = await inspect(output, { spec: plan });
    if (writtenPath && /\.(?:mp4|mov|m4v)$/i.test(writtenPath)) {
      output.inspection.specs.faststart = isFaststartFile(writtenPath);
      output.inspection.specs.boxes = topLevelBoxesFile(writtenPath);
    }
    output.renderMs = elapsed(start);
    return output;
  } catch (error) {
    if (sink) await sink.abort(error);
    const core = wrapCoreError(error, '/render', '成功完成渲染', opts.signal);
    core.reproDir = null;
    // 仅真实 P0 / INTERNAL_BUG 且显式提供 runDir 时单点写出 repro/；400 参数错与 AbortSignal 绝不写 repro/。
    if (opts.runDir && core.code === 'INTERNAL_BUG' && !isAbortError(error, opts.signal)) {
      try {
        core.reproDir = await writeFailureRepro({
          verb: 'render',
          error: core,
          input: planOrSpec ?? plan ?? {},
          lock: { lockHash: plan?.lockHash ?? null },
          env: opts.envSnapshot ?? {},
          runDir: opts.runDir,
          runId: id,
        });
      } catch (reproError) {
        core.reproError = reproError;
      }
    }
    throw core;
  }
}

const VALID_INSPECT_CHECKS = new Set(['specs', 'audio', 'video', 'beats']);

function normalizeInspectChecks(checks) {
  if (checks === undefined) return null;
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every((c) => typeof c === 'string' && VALID_INSPECT_CHECKS.has(c))) {
    throw invalid('checks 必须是由 specs/audio/video/beats 组成的非空数组', '/checks', checks);
  }
  return new Set(checks);
}

function selectInspectSections(selected, builders, start) {
  const out = { ok: true };
  if (selected) out.checks = [...selected];
  for (const key of ['specs', 'audio', 'video', 'beats']) {
    if (!selected || selected.has(key)) out[key] = builders[key]();
  }
  out.inspectMs = elapsed(start);
  return out;
}

export async function inspect(target, opts = {}) {
  const start = clock();
  try {
    const selectedChecks = normalizeInspectChecks(opts.checks);
    let plan = null;
    if (opts.spec !== undefined) {
      plan = resolvePlan(opts.spec, opts);
    } else if (plainRecord(target?.plan)) {
      plan = Object.hasOwn(target.plan, 'lockHash') ? assertValidPlan(target.plan) : target.plan;
    }

    if (typeof target === 'string') {
      if (!target.trim()) throw invalid('target 文件路径不能为空', '/target', target);
      let stat;
      try {
        stat = await fs.stat(target);
      } catch (err) {
        if (err?.code === 'ENOENT') throw notFound(`媒体文件不存在: ${target}`, '/target', target);
        throw err;
      }
      if (!stat.isFile()) throw invalid('inspect 文件路径必须是普通文件', '/target', target);

      if (target.toLowerCase().endsWith('.wav')) {
        const audio = wavInfo(await fs.readFile(target));
        return selectInspectSections(selectedChecks, {
          specs: () => ({
            source: 'file', fileBytes: stat.size,
            width: null, height: null, fps: null, frames: null, faststart: null,
            probedFields: ['fileBytes', 'audio'],
          }),
          audio: () => audioInfo(audio),
          video: () => videoInfo([], null),
          beats: () => beatsFor({}, plan, audio),
        }, start);
      }
      // MP4 / 容器路径：仅诚实回报实际探测到的字段（boxes / faststart / fileBytes），绝不伪造回显预期宽高帧率。
      const faststart = isFaststartFile(target);
      const boxes = topLevelBoxesFile(target);
      return selectInspectSections(selectedChecks, {
        specs: () => ({
          source: 'file', fileBytes: stat.size,
          width: null, height: null, fps: null, frames: null,
          faststart, boxes,
          probedFields: ['boxes', 'faststart', 'fileBytes'],
        }),
        audio: () => audioInfo(null),
        video: () => videoInfo([], null),
        beats: () => beatsFor({}, null, null),
      }, start);
    }

    assertPlainObject(target, '/target');
    const frames = Array.isArray(target.frames) ? target.frames : [];
    const audio = target.audio ? audioChannels(target.audio) : null;
    return selectInspectSections(selectedChecks, {
      specs: () => ({
        source: 'memory',
        width: plan?.output?.size?.[0] ?? frames[0]?.width ?? null,
        height: plan?.output?.size?.[1] ?? frames[0]?.height ?? null,
        fps: plan?.output?.fps ?? null,
        frames: plan?.output?.frames ?? frames.length,
        faststart: null,
        probedFields: ['width', 'height', 'fps', 'frames', 'video', ...(audio ? ['audio'] : [])],
      }),
      audio: () => audioInfo(audio),
      video: () => videoInfo(frames, plan),
      beats: () => beatsFor(target, plan, audio),
    }, start);
  } catch (error) {
    throw wrapCoreError(error, '/inspect', '成功完成检查');
  }
}

export function diff(runA, runB) {
  const start = clock();
  try {
    assertPlainObject(runA, '/runA');
    assertPlainObject(runB, '/runB');
    const listA = Array.isArray(runA.frames) ? runA.frames : [];
    const listB = Array.isArray(runB.frames) ? runB.frames : [];
    const mapA = new Map();
    const mapB = new Map();
    for (const item of listA) {
      if (!plainRecord(item) || !Number.isSafeInteger(item.frame) || item.frame < 0) {
        throw invalid('runA.frames 每项必须是含非负整数 frame 的对象', '/runA/frames', item);
      }
      mapA.set(item.frame, item);
    }
    for (const item of listB) {
      if (!plainRecord(item) || !Number.isSafeInteger(item.frame) || item.frame < 0) {
        throw invalid('runB.frames 每项必须是含非负整数 frame 的对象', '/runB/frames', item);
      }
      mapB.set(item.frame, item);
    }

    const common = [...mapA.keys()].filter((f) => mapB.has(f)).sort((x, y) => x - y);
    const missingFrames = [...mapA.keys()].filter((f) => !mapB.has(f)).sort((x, y) => x - y);
    const extraFrames = [...mapB.keys()].filter((f) => !mapA.has(f)).sort((x, y) => x - y);

    const frames = [];
    const changed = [];
    for (const frameNum of common) {
      const value = { frame: frameNum, ...compareFrameMetrics(mapA.get(frameNum), mapB.get(frameNum)) };
      frames.push(value);
      if (!value.identical) changed.push(frameNum);
    }
    const changedRanges = [];
    for (const frameNum of changed) {
      const last = changedRanges.at(-1);
      if (last && frameNum === last.end + 1) last.end = frameNum;
      else changedRanges.push({ start: frameNum, end: frameNum });
    }
    const paramDiff = paramChanges(runA.plan ?? {}, runB.plan ?? {});
    const rateA = runA.audio ? (runA.audio.sampleRate ?? 48000) : null;
    const rateB = runB.audio ? (runB.audio.sampleRate ?? 48000) : null;
    const sampleRateMismatch = Boolean(runA.audio && runB.audio && rateA !== rateB);
    if (sampleRateMismatch) paramDiff.push({ path: '/audio/sampleRate', before: rateA, after: rateB });
    return {
      ok: true,
      paramDiff,
      changedRanges,
      missingFrames,
      extraFrames,
      frames,
      maxAudioDelta: audioDelta(runA.audio, runB.audio),
      sampleRateMismatch,
      diffMs: elapsed(start),
    };
  } catch (error) {
    throw wrapCoreError(error, '/diff', '成功完成对比');
  }
}

export {
  applyJsonPatchFix, isPlan, exposure,
  createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode,
  CANONICAL_ERROR_TABLE, frameToSample, parseRational,
};
