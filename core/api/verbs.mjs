// 北冥引擎 · 同构 5 动词门面。所有传输层共用这里的内存实现。
// SPDX-License-Identifier: MIT
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFilmIR, computeIrLockHash, MINIMAL_FILM_IR_EXAMPLE } from '../kernel/film-ir.mjs';
import { CoreError, createCoreError, copyJson, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE } from '../kernel/errors.mjs';
import { createRenderBackendRegistry, validateFramePacket, validateRenderBackend } from '../kernel/spi.mjs';
import { createSqliteJobStore, createLocalExecutor } from '../jobs/index.mjs';
import { alphaOverToSrgb8 } from '../comp/alpha-over.mjs';
import { isFaststartFile, topLevelBoxesFile } from '../comp/faststart.mjs';
import { measureLoudness, truePeakDb, master, frameToSample, parseRational } from '../../packages/audio/index.mjs';
import { createLogger, writeReproBundle, atomicWriteFile } from '../foundation/index.mjs';

const runId = () => `run_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;
const clock = () => performance.now();
const elapsed = start => Math.max(0, performance.now() - start);
const invalid = (message, path = '', received) => new CoreError({ code: 'INVALID_ARGUMENT', path, received, expected: message });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const isPlan = value => value && typeof value === 'object' && typeof value.lockHash === 'string' && Array.isArray(value.shots);

function softwareBackend() {
  return validateRenderBackend({ id: 'page', deviceClass: 'cpu', capabilities: { sceneQuery: ['bbox2d', 'textBoxes'] },
    async open(shot) {
      return {
        async renderFrame(frame) {
          const width = shot.output.size[0], height = shot.output.size[1], count = width * height;
          const base = new Float32Array(count * 4), layer = new Float32Array(count * 4);
          for (let i = 0; i < count; i++) { base[i * 4 + 2] = 0.035; base[i * 4 + 3] = 1; }
          const w = Math.max(1, Math.floor(width / 3)), h = Math.max(1, Math.floor(height / 3));
          const x = (frame * 3 + (shot.seed ?? 0)) % Math.max(1, width - w), y = Math.floor((height - h) / 2);
          for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
            const i = (row * width + col) * 4;
            layer[i] = 0.75; layer[i + 1] = 0.28 + (frame % 5) * 0.02; layer[i + 2] = 0.08; layer[i + 3] = 1;
          }
          const pixels = alphaOverToSrgb8(base, layer, new Uint8Array(count * 4), { simd: false });
          return { frame, width, height, colorSpace: 'srgb', format: 'rgba8', pixels,
            telemetry: { entities: [{ bbox2d: [x, y, x + w, y + h] }], texts: [{ text: 'Beiming', bbox2d: [1, 1, Math.min(width, 32), Math.min(height, 12)] }] } };
        }, async close() {},
      };
    } });
}

function defaultRegistry() { return createRenderBackendRegistry({ backends: [softwareBackend()] }); }
function registryFor(opts = {}) { return opts.backendRegistry ?? opts.backends ?? defaultRegistry(); }

const alias = { framerate: 'fps', resoluton: 'size', frameCount: 'frames', renderBackend: 'backend' };
function valueAt(root, pointer) {
  return pointer.split('/').slice(1).reduce((value, key) => value?.[key.replaceAll('~1', '/').replaceAll('~0', '~')], root);
}
function repairDefault(error, spec) {
  const at = error.path, last = at.split('/').at(-1);
  if (error.code === 'UNKNOWN_FIELD' && alias[last]) {
    const parent = at.split('/').slice(0, -1).join('/'), target = `${parent}/${alias[last]}`;
    if (valueAt(spec, target) === undefined) {
      let value = error.received;
      if (alias[last] === 'fps' && Number.isFinite(value)) value = `${value}/1`;
      return [{ op: 'remove', path: at }, { op: 'add', path: target, value }];
    }
  }
  if (error.fix?.length) return error.fix;
  const defaults = { irVersion: '1.0', seed: 0, size: [1920, 1080], fps: '24/1', colorSpace: 'bt709',
    backend: 'page', module: 'scene.mjs', colorRef: 'srgb', mode: 'none', loudness: -14, truePeak: -1,
    master: true, web: false, contact: false, exr: false, aov: [], sub: 0, at: 0, tracks: [] };
  let value;
  if (Object.hasOwn(defaults, last)) value = defaults[last];
  else if (last === 'frames') value = Array.isArray(spec?.shots) ? spec.shots.at(-1)?.out ?? 24 : 24;
  else if (last === 'id') value = at.startsWith('/events/') ? `event${at.split('/')[2]}` : at.startsWith('/shots/') ? `shot${at.split('/')[2]}` : 'film';
  else if (last === 'in') { const i = Number(at.split('/')[2]); value = i > 0 ? spec.shots[i - 1]?.out ?? 0 : 0; }
  else if (last === 'out') { const i = Number(at.split('/')[2]); value = i === spec.shots.length - 1 ? spec.output?.frames ?? 24 : (spec.shots[i]?.in ?? 0) + 1; }
  else if (last === 'output') value = copyJson(MINIMAL_FILM_IR_EXAMPLE.output);
  else if (last === 'shots') value = copyJson(MINIMAL_FILM_IR_EXAMPLE.shots);
  else return [];
  return [{ op: valueAt(spec, at) === undefined ? 'add' : 'replace', path: at, value }];
}

export function compile(spec, opts = {}) {
  const start = clock(), id = opts.runId ?? runId();
  try {
    const plan = compileFilmIR(spec, { backends: registryFor(opts) });
    return { ok: true, runId: id, plan, lockHash: computeIrLockHash(plan), compileMs: elapsed(start) };
  } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    if (!error.fix.length || (error.code === 'UNKNOWN_FIELD' && alias[error.path.split('/').at(-1)])) {
      const enriched = new CoreError({ ...error.toJSON(), fix: repairDefault(error, spec) });
      enriched.toEnvelope = id => formatErrorEnvelope(id, [enriched]);
      throw enriched;
    }
    error.toEnvelope = id => formatErrorEnvelope(id, [error]);
    throw error;
  }
}

function decodePointer(pointer) {
  if (pointer === '') return [];
  if (typeof pointer !== 'string' || !pointer.startsWith('/')) throw invalid('RFC 6902 path 必须是 JSON Pointer', '/path', pointer);
  return pointer.split('/').slice(1).map(part => {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid('禁止原型污染', '/path', pointer);
    return key;
  });
}
function locate(root, keys) {
  let parent = root;
  for (const key of keys.slice(0, -1)) {
    if (parent === null || typeof parent !== 'object') throw invalid('补丁路径的父节点不存在', '/path', keys.join('/'));
    parent = parent[key];
  }
  return { parent, key: keys.at(-1) };
}
function addAt(root, keys, value, replace) {
  if (!keys.length) return value;
  const { parent, key } = locate(root, keys);
  if (Array.isArray(parent)) {
    const index = key === '-' ? parent.length : Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index > parent.length || (replace && index >= parent.length)) throw invalid('数组补丁下标越界', '/path', key);
    if (replace) parent[index] = value; else parent.splice(index, 0, value);
  } else {
    if (parent === null || typeof parent !== 'object' || (replace && !Object.hasOwn(parent, key))) throw invalid('补丁目标不存在', '/path', key);
    parent[key] = value;
  }
  return root;
}
function removeAt(root, keys) {
  if (!keys.length) return { root: null, value: root };
  const { parent, key } = locate(root, keys);
  if (parent === null || typeof parent !== 'object' || !Object.hasOwn(parent, key)) throw invalid('补丁目标不存在', '/path', key);
  const value = parent[key];
  if (Array.isArray(parent)) {
    if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= parent.length) throw invalid('数组补丁下标越界', '/path', key);
    parent.splice(Number(key), 1);
  } else Reflect.deleteProperty(parent, key);
  return { root, value };
}
const mutable = value => JSON.parse(JSON.stringify(value));
export function applyJsonPatchFix(target, ops) {
  if (!Array.isArray(ops)) throw invalid('fix 必须是 RFC 6902 操作数组', '/fix', ops);
  let root = mutable(target);
  for (const op of ops) {
    if (!op || typeof op !== 'object' || !['add', 'remove', 'replace', 'move'].includes(op.op)) throw invalid('仅支持 add/remove/replace/move', '/fix/op', op?.op);
    const keys = decodePointer(op.path);
    if (op.op === 'add' || op.op === 'replace') root = addAt(root, keys, mutable(op.value), op.op === 'replace');
    else if (op.op === 'remove') root = removeAt(root, keys).root;
    else {
      const source = removeAt(root, decodePointer(op.from));
      root = addAt(source.root, keys, source.value, false);
    }
  }
  return root;
}

function exposure(packet) {
  let sum = 0, high = 0, low = 0;
  const p = packet.pixels, count = packet.width * packet.height;
  for (let i = 0; i < count; i++) {
    const luma = packet.format === 'rgba8' ? (0.2126 * p[i * 4] + 0.7152 * p[i * 4 + 1] + 0.0722 * p[i * 4 + 2]) / 255 : 0;
    sum += luma; high += luma >= 0.98; low += luma <= 0.02;
  }
  const meanLuma = count ? sum / count : 0;
  return { meanLuma, clippedHighRatio: count ? high / count : 0, clippedLowRatio: count ? low / count : 1, isBlack: meanLuma < 0.005 };
}
function spatialMeta(packet) {
  const telemetry = packet.telemetry ?? {};
  return { bbox2d: telemetry.entities?.[0]?.bbox2d ?? [0, 0, packet.width, packet.height],
    textBoxes: (telemetry.texts ?? []).map(text => text.bbox2d ?? text), exposure: exposure(packet) };
}
async function captureRun(plan, opts, selected = null) {
  const registry = registryFor(opts), captured = new Map(), ownStore = !opts.jobStore;
  const store = opts.jobStore ?? await createSqliteJobStore(':memory:');
  const sessions = new Map();
  const backends = { get(id) {
    if (!sessions.has(id)) {
      const backend = registry.get(id);
      if (!backend) throw invalid(`未注册后端 ${id}`, '/shots/backend', id);
      sessions.set(id, { ...backend, async open(shot, signal) {
        const session = await backend.open(shot, signal);
        return { ...session, async renderFrame(frame, frameOpts) {
          const packet = validateFramePacket(await session.renderFrame(frame, frameOpts));
          captured.set(frame, { ...packet, pixels: packet.pixels.slice(), meta: spatialMeta(packet) });
          if (opts.onPacket) await opts.onPacket(packet, { plan, frame });
          return packet;
        }, async close() { await session.close(); } };
      } });
    }
    return sessions.get(id);
  } };
  let shots = plan.shots;
  if (selected) shots = selected.map((frame, i) => {
    const source = plan.shots.find(shot => frame >= shot.in && frame < shot.out);
    return { ...source, id: `preview_${i}`, in: frame, out: frame + 1 };
  });
  const id = opts.runId ?? runId();
  try {
    const executor = createLocalExecutor({ backends, jobStore: store, concurrency: 1,
      argv: opts.argv ?? ['node', 'core/api/cli.mjs', 'render', '--input', '-'], envSnapshot: opts.envSnapshot ?? {},
      logger: opts.logger ?? createLogger({ runId: id, filmId: plan.id, stage: 'api', sink: opts.logSink }) });
    const job = await executor.execute({ ...plan, shots }, { outDir: opts.runDir ?? '.', jobId: id, signal: opts.signal });
    return { id, job, frames: [...captured.values()].sort((a, b) => a.frame - b.frame) };
  } finally { if (ownStore) await store.close(); }
}
function publicFrame(packet) {
  return { frame: packet.frame, width: packet.width, height: packet.height, format: packet.format,
    pixels: packet.pixels, sha256: hash(Buffer.from(packet.pixels.buffer, packet.pixels.byteOffset, packet.pixels.byteLength)), meta: packet.meta };
}
function resolvePlan(input, opts) { return isPlan(input) ? input : compile(input, opts).plan; }

export async function preview(planOrSpec, opts = {}) {
  const start = clock(), plan = resolvePlan(planOrSpec, opts), total = plan.output.frames;
  const count = opts.frames === undefined ? Math.min(4, total) : opts.frames;
  if (!Number.isSafeInteger(count) || count < 1 || count > total) throw invalid('frames 必须是片长内的正整数', '/frames', count);
  const frames = Array.from({ length: count }, (_, i) => count === 1 ? 0 : Math.round(i * (total - 1) / (count - 1)));
  const scale = opts.scale ?? 0.25;
  if (!Number.isFinite(scale) || scale <= 0 || scale > 1) throw invalid('scale 必须在 (0,1] 内', '/scale', scale);
  const scaled = { ...plan, output: { ...plan.output, size: plan.output.size.map(n => Math.max(2, 2 * Math.round(n * scale / 2))) } };
  const result = await captureRun(scaled, { ...opts, runId: opts.runId ?? runId() }, frames);
  return { ok: true, runId: result.id, lockHash: plan.lockHash, plan: scaled, job: result.job,
    frames: result.frames.map(publicFrame), previewMs: elapsed(start) };
}

function audioChannels(audio) {
  if (!audio) return null;
  if (audio.left && audio.right) return { left: audio.left, right: audio.right, sampleRate: audio.sampleRate ?? 48000, channels: 2 };
  throw invalid('audio 必须提供等长 left/right PCM', '/audio');
}
async function failureRepro(error, plan, opts, id) {
  if (!opts.runDir) return null;
  const target = path.join(opts.runDir, 'runs', id);
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const relative = path.relative(repoRoot, target);
  const inRepo = !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  const rootUp = inRepo ? path.posix.relative('/' + relative.split(path.sep).join('/'), '/') || '.' : '../..';
  const command = opts.argv ?? ['node', 'core/jobs/local-executor.mjs', '--run-id', id];
  if (!Array.isArray(command)) throw new TypeError('复现命令必须是参数数组');
  const argv = command.map((arg, index) => index === 0 && arg === process.execPath ? 'node' : arg);
  if (argv.some(arg => typeof arg !== 'string' || arg.includes('\\') || /(?:^|=)(?:\/|[A-Za-z]:)/.test(arg))) {
    throw new TypeError('复现命令必须使用可移植参数和相对路径');
  }
  const bundle = await writeReproBundle(target, { runId: id, ir: JSON.parse(JSON.stringify(plan, (_, value) => typeof value === 'bigint' ? String(value) : value)), lock: { lockHash: plan.lockHash }, env: opts.envSnapshot ?? {},
    argv, rootUp, cwd: '.',
    trace: [{ level: 'error', runId: id, code: error.code ?? 'INTERNAL_BUG', stack: error.stack ?? String(error) }], stderr: error.stack ?? String(error) });
  return bundle.dir;
}
export async function render(planOrSpec, opts = {}) {
  const start = clock(), id = opts.runId ?? runId();
  let plan;
  try {
    plan = resolvePlan(planOrSpec, opts);
    if (opts.delivery) plan = { ...plan, delivery: { ...plan.delivery, ...opts.delivery } };
    const chunks = [];
    const result = await captureRun(plan, { ...opts, runId: id, onPacket: async (packet, context) => {
      const data = opts.muxFn ? await opts.muxFn(packet, context) : packet.pixels;
      if (data !== undefined && data !== null) chunks.push(Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length));
      await opts.onPacket?.(packet, context);
    } });
    let audio = audioChannels(opts.audio);
    if (audio) audio = { ...master(audio, plan.audioPlan), sampleRate: audio.sampleRate, channels: 2 };
    const output = { ok: true, runId: id, lockHash: plan.lockHash, plan, job: result.job, frames: result.frames.map(publicFrame), audio };
    if (opts.out) {
      if (!chunks.length) throw invalid('落盘需要 muxFn 产生媒体字节', '/out', opts.out);
      output.out = await atomicWriteFile(opts.out, Buffer.concat(chunks), { mkdir: true });
    }
    output.inspection = await inspect(output, { spec: plan });
    output.renderMs = elapsed(start);
    return output;
  } catch (error) {
    const core = error instanceof CoreError ? error : new CoreError({ code: error.code ?? 'INTERNAL_BUG', path: '/render', received: error.message, expected: '成功完成渲染', message: error.message });
    core.reproDir = null;
    try { core.reproDir = await failureRepro(core, plan ?? planOrSpec ?? {}, opts, id); }
    catch (reproError) { core.reproError = reproError; }
    throw core;
  }
}

function beatsFor(target, plan) {
  const errors = (target.beats?.errorsMs ?? plan?.events?.filter(event => event.audio).map(event => Number(event.data?.errorMs ?? 0)) ?? []);
  return { maxErrorMs: errors.length ? Math.max(...errors.map(Math.abs)) : 0, errorsMs: errors };
}
function videoInfo(frames, plan) {
  const hashes = frames.map(frame => frame.sha256 ?? hash(frame.pixels));
  const blackFrames = frames.filter(frame => frame.meta?.exposure?.isBlack).map(frame => frame.frame);
  const freezeFrames = frames.filter((frame, i) => i > 0 && hashes[i] === hashes[i - 1]).map(frame => frame.frame);
  return { blackFrames, freezeFrames, cuts: plan?.shots?.slice(1).map(shot => shot.in) ?? [], frameHashes: hashes,
    contentHash: hash(hashes.join(':')) };
}
function audioInfo(audio) {
  if (!audio) return { lufs: null, truePeakDbtp: null, sampleRate: null, channels: 0 };
  const measured = measureLoudness(audio.left, audio.right, { sampleRate: audio.sampleRate });
  return { lufs: measured.integrated, truePeakDbtp: Number.isFinite(measured.truePeak) ? measured.truePeak : truePeakDb(audio.left, audio.right), sampleRate: audio.sampleRate, channels: 2 };
}
function wavInfo(bytes) {
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') throw invalid('不是 RIFF/WAVE 文件', '/target');
  let at = 12, format, pcm;
  while (at + 8 <= bytes.length) {
    const size = bytes.readUInt32LE(at + 4), type = bytes.toString('ascii', at, at + 4);
    if (type === 'fmt ') format = { codec: bytes.readUInt16LE(at + 8), channels: bytes.readUInt16LE(at + 10), sampleRate: bytes.readUInt32LE(at + 12), bits: bytes.readUInt16LE(at + 22) };
    if (type === 'data') pcm = bytes.subarray(at + 8, at + 8 + size);
    at += 8 + size + (size & 1);
  }
  if (!format || !pcm || format.channels !== 2 || ![16, 32].includes(format.bits)) throw invalid('WAV 需含 fmt/data 且为双声道 PCM16/32', '/target');
  const left = new Float32Array(pcm.length / (format.bits / 8) / 2), right = new Float32Array(left.length);
  for (let i = 0; i < left.length; i++) for (let c = 0; c < 2; c++) {
    const offset = (i * 2 + c) * (format.bits / 8), value = format.bits === 16 ? pcm.readInt16LE(offset) / 32768 : format.codec === 3 ? pcm.readFloatLE(offset) : pcm.readInt32LE(offset) / 2147483648;
    (c ? right : left)[i] = value;
  }
  return { left, right, sampleRate: format.sampleRate, channels: 2 };
}
export async function inspect(target, opts = {}) {
  const start = clock(), plan = opts.spec ? resolvePlan(opts.spec, opts) : target?.plan;
  let frames = target?.frames ?? [], audio = target?.audio ?? null, faststart = null, boxes;
  if (typeof target === 'string') {
    if (target.toLowerCase().endsWith('.wav')) audio = wavInfo(await fs.readFile(target));
    else { faststart = isFaststartFile(target); boxes = topLevelBoxesFile(target); }
  }
  return { ok: true, specs: { width: plan?.output.size[0] ?? frames[0]?.width ?? null, height: plan?.output.size[1] ?? frames[0]?.height ?? null,
    fps: plan?.output.fps ?? null, frames: plan?.output.frames ?? frames.length, faststart, ...(boxes ? { boxes } : {}) },
    audio: audioInfo(audio), video: videoInfo(frames, plan), beats: beatsFor(target, plan), inspectMs: elapsed(start) };
}

function paramChanges(a, b, at = '', out = []) {
  if (Object.is(a, b)) return out;
  if (a && b && typeof a === 'object' && typeof b === 'object' && !ArrayBuffer.isView(a) && !ArrayBuffer.isView(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) paramChanges(a[key], b[key], `${at}/${key}`, out);
  } else out.push({ path: at, before: a ?? null, after: b ?? null });
  return out;
}
function windowSsim(a, b, width, height) {
  const c1 = (0.01 * 255) ** 2, c2 = (0.03 * 255) ** 2;
  let sum = 0, windows = 0;
  for (let top = 0; top < height; top += 8) for (let left = 0; left < width; left += 8) {
    const right = Math.min(width, left + 8), bottom = Math.min(height, top + 8), n = (right - left) * (bottom - top);
    let ma = 0, mb = 0, va = 0, vb = 0, covariance = 0;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) { ma += a[y * width + x]; mb += b[y * width + x]; }
    ma /= n; mb /= n;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const da = a[y * width + x] - ma, db = b[y * width + x] - mb;
      va += da * da; vb += db * db; covariance += da * db;
    }
    const den = Math.max(1, n - 1); va /= den; vb /= den; covariance /= den;
    sum += ((2 * ma * mb + c1) * (2 * covariance + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2)); windows++;
  }
  return windows ? Math.max(0, Math.min(1, sum / windows)) : 0;
}
function metrics(a, b) {
  if (a.width !== b.width || a.height !== b.height) return { psnr: 0, ssim: 0, identical: false };
  let mse = 0;
  const la = new Float64Array(a.width * a.height), lb = new Float64Array(la.length);
  for (let i = 0; i < la.length; i++) {
    for (let c = 0; c < 3; c++) { const d = a.pixels[i * 4 + c] - b.pixels[i * 4 + c]; mse += d * d; }
    la[i] = 0.2126 * a.pixels[i * 4] + 0.7152 * a.pixels[i * 4 + 1] + 0.0722 * a.pixels[i * 4 + 2];
    lb[i] = 0.2126 * b.pixels[i * 4] + 0.7152 * b.pixels[i * 4 + 1] + 0.0722 * b.pixels[i * 4 + 2];
  }
  mse /= la.length * 3;
  if (mse === 0) return { psnr: Infinity, ssim: 1, identical: true };
  return { psnr: 10 * Math.log10(255 ** 2 / mse), ssim: windowSsim(la, lb, a.width, a.height), identical: false };
}
function audioDelta(a, b) {
  if (!a || !b) return a || b ? Infinity : 0;
  let max = 0;
  for (const channel of ['left', 'right']) for (let i = 0; i < Math.max(a[channel].length, b[channel].length); i++) max = Math.max(max, Math.abs((a[channel][i] ?? 0) - (b[channel][i] ?? 0)));
  return max;
}
export function diff(runA, runB) {
  const start = clock(), a = runA?.frames ?? [], b = runB?.frames ?? [], count = Math.max(a.length, b.length), frames = [], changed = [];
  for (let i = 0; i < count; i++) {
    const value = a[i] && b[i] ? { frame: a[i].frame, ...metrics(a[i], b[i]) } : { frame: a[i]?.frame ?? b[i]?.frame, psnr: 0, ssim: 0, identical: false };
    frames.push(value); if (!value.identical) changed.push(i);
  }
  const changedRanges = [];
  for (const index of changed) {
    const frame = frames[index].frame, last = changedRanges.at(-1);
    if (last && frame === last.end + 1) last.end = frame; else changedRanges.push({ start: frame, end: frame });
  }
  return { ok: true, paramDiff: paramChanges(runA?.plan ?? {}, runB?.plan ?? {}), changedRanges, frames,
    maxAudioDelta: audioDelta(runA?.audio, runB?.audio), diffMs: elapsed(start) };
}

export { createCoreError, formatErrorEnvelope, mapCanonicalErrorCode, mapLegacyErrorCode, CANONICAL_ERROR_TABLE, frameToSample, parseRational };
