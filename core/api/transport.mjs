// 北冥引擎 · HTTP / MCP 传输层入参白名单隔离、路径沙箱与安全线缆编码。
// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertPlainObject, invalid, notFound, permissionDenied } from './errors-helper.mjs';

const FORBIDDEN_TRANSPORT_KEYS = Object.freeze(new Set([
  'runDir', 'runId', 'argv', 'backendRegistry', 'backends', 'jobStore',
  'onPacket', 'muxFn', 'logger', 'logSink', 'envSnapshot', 'signal',
  'sandboxRoot', 'allowedDir', 'ffmpeg', 'ffprobe', 'exec', 'probeExec', 'keepFrames',
]));

const FILM_IR_KEYS = new Set(['irVersion', 'id', 'seed', 'output', 'shots', 'events', 'audio', 'delivery', 'extensions', 'lockHash', 'audioPlan']);
const PREVIEW_CLIP_KEYS = [
  'mode', 'blindAudio', 'out', 'startSec', 'durationSec', 'endSec', 'shotId',
  'trimToleranceSec', 'stemName', 'audio', 'audioPath', 'sourceVideoPath',
  'sfxProvenance', 'sfxAssets', 'sfxThresholds', 'advisoryScore', 'overrideWithAdvisory', 'reportRunId',
];
const VERB_ALLOWED_KEYS = Object.freeze({
  compile: new Set(['spec', 'plan']),
  preview: new Set(['spec', 'plan', 'preview', 'frames', 'scale', 'includePixels', 'options', ...PREVIEW_CLIP_KEYS]),
  render: new Set(['spec', 'plan', 'render', 'delivery', 'audio', 'out', 'includePixels', 'options']),
  inspect: new Set(['target', 'spec', 'plan', 'checks', 'options']),
  diff: new Set(['runA', 'runB', 'a', 'b']),
});
const VERB_OPTION_KEYS = Object.freeze({
  compile: new Set([]),
  preview: new Set(['frames', 'scale', 'includePixels', ...PREVIEW_CLIP_KEYS]),
  render: new Set(['delivery', 'audio', 'out', 'includePixels']),
  inspect: new Set(['spec', 'checks']),
  diff: new Set([]),
});

function isInsideRoot(root, candidate) {
  const left = process.platform === 'win32' ? root.toLowerCase() : root;
  const right = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(left, right);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function deepestExistingAncestor(targetPath) {
  let cursor = targetPath;
  while (true) {
    try {
      await fs.lstat(cursor);
      return cursor;
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(cursor);
      if (parent === cursor) return cursor;
      cursor = parent;
    }
  }
}

/**
 * 校验并解析沙箱内文件路径（防 .. 穿越、绝对路径逃逸、symlink 逃逸）。
 * 未配置 sandboxRoot 时直接拒绝（403 PERMISSION_DENIED）；读模式下沙箱内不存在文件返 404 NOT_FOUND。
 */
export async function resolveSandboxPath(sandboxRoot, userPath, { mode = 'read', at = '/path' } = {}) {
  if (typeof userPath !== 'string' || !userPath.trim() || userPath.includes('\0')) {
    throw invalid('文件路径必须是非空且不含 NUL 的字符串', at, userPath);
  }
  if (!sandboxRoot || typeof sandboxRoot !== 'string') {
    throw permissionDenied('服务端未配置 sandboxRoot，禁止经网络或 MCP 访问宿主机文件路径', at, userPath);
  }
  const resolvedRoot = path.resolve(sandboxRoot);
  let rootReal;
  try {
    rootReal = await fs.realpath(resolvedRoot);
  } catch {
    throw permissionDenied('服务端配置的 sandboxRoot 不可访问', at, userPath);
  }

  let candidate;
  if (path.isAbsolute(userPath)) {
    const abs = path.resolve(userPath);
    if (isInsideRoot(rootReal, abs)) {
      candidate = abs;
    } else if (isInsideRoot(resolvedRoot, abs)) {
      candidate = path.resolve(rootReal, path.relative(resolvedRoot, abs));
    } else {
      throw permissionDenied('禁止绝对路径逃逸出 sandboxRoot', at, userPath);
    }
  } else {
    candidate = path.resolve(rootReal, userPath);
    if (!isInsideRoot(rootReal, candidate)) {
      throw permissionDenied('禁止路径穿越逃逸出 sandboxRoot', at, userPath);
    }
  }

  if (mode === 'read') {
    try {
      const targetReal = await fs.realpath(candidate);
      if (!isInsideRoot(rootReal, targetReal)) {
        throw permissionDenied('禁止符号链接逃逸出 sandboxRoot', at, userPath);
      }
      return targetReal;
    } catch (err) {
      if (err?.code === 'PERMISSION_DENIED') throw err;
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const linkStat = await fs.lstat(candidate).catch(() => null);
        if (linkStat?.isSymbolicLink()) {
          throw permissionDenied('禁止符号链接逃逸出 sandboxRoot', at, userPath);
        }
        const ancestor = await deepestExistingAncestor(path.dirname(candidate));
        const ancestorReal = await fs.realpath(ancestor).catch(() => null);
        if (!ancestorReal || !isInsideRoot(rootReal, ancestorReal)) {
          throw permissionDenied('禁止父目录符号链接逃逸出 sandboxRoot', at, userPath);
        }
        throw notFound(`沙箱内文件不存在: ${userPath}`, at, userPath);
      }
      throw err;
    }
  }

  // mode === 'write': 校验已有目标（防 symlink 覆写）及最深已有父目录的 realpath containment。
  const existing = await fs.lstat(candidate).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw permissionDenied('禁止通过符号链接写入文件', at, userPath);
  }
  const ancestor = await deepestExistingAncestor(path.dirname(candidate));
  const ancestorReal = await fs.realpath(ancestor).catch(() => null);
  if (!ancestorReal || !isInsideRoot(rootReal, ancestorReal)) {
    throw permissionDenied('禁止父目录符号链接逃逸出 sandboxRoot', at, userPath);
  }
  const finalTarget = path.resolve(ancestorReal, path.relative(ancestor, candidate));
  if (!isInsideRoot(rootReal, finalTarget)) {
    throw permissionDenied('目标写入路径逃逸出 sandboxRoot', at, userPath);
  }
  return finalTarget;
}

function rejectForbiddenKeys(record, at) {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_TRANSPORT_KEYS.has(key)) {
      throw permissionDenied(`禁止在传输层传入内部受控字段 ${key}`, `${at}/${key}`, key);
    }
  }
}

function assertAllowedKeys(record, allowed, at) {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_TRANSPORT_KEYS.has(key)) {
      throw permissionDenied(`禁止在传输层传入内部受控字段 ${key}`, `${at}/${key}`, key);
    }
    if (!allowed.has(key)) {
      throw invalid(`传输层仅允许公开业务字段: ${[...allowed].join(', ')}`, `${at}/${key}`, key);
    }
  }
}

function isRawSpecPayload(payload, verb) {
  if (!['compile', 'preview', 'render'].includes(verb)) return false;
  if (Object.hasOwn(payload, 'spec') || Object.hasOwn(payload, 'plan') || Object.hasOwn(payload, verb)) return false;
  return Object.keys(payload).some((key) => FILM_IR_KEYS.has(key));
}

/**
 * 清洗 HTTP / MCP 入参：严格按动词白名单提取公开业务字段，绝不透传内部执行选项。
 */
export async function sanitizeTransportCall(verb, rawPayload, serverOpts = {}) {
  const payload = assertPlainObject(rawPayload, '');
  rejectForbiddenKeys(payload, '');
  const sandboxRoot = serverOpts.sandboxRoot ?? serverOpts.allowedDir ?? null;

  if (verb === 'diff') {
    assertAllowedKeys(payload, VERB_ALLOWED_KEYS.diff, '');
    const runA = payload.runA ?? payload.a;
    const runB = payload.runB ?? payload.b;
    assertPlainObject(runA, '/runA');
    assertPlainObject(runB, '/runB');
    return { verb, args: [runA, runB], includePixels: false };
  }

  if (verb === 'inspect') {
    const rawRunDirect = !Object.hasOwn(payload, 'target') && (Object.hasOwn(payload, 'frames') || Object.hasOwn(payload, 'audio'));
    if (!rawRunDirect) assertAllowedKeys(payload, VERB_ALLOWED_KEYS.inspect, '');
    let optsObj = {};
    if (payload.options !== undefined) {
      optsObj = assertPlainObject(payload.options, '/options');
      assertAllowedKeys(optsObj, VERB_OPTION_KEYS.inspect, '/options');
    }
    const target = rawRunDirect ? payload : payload.target;
    const spec = payload.spec ?? payload.plan ?? optsObj.spec;
    const checks = payload.checks ?? optsObj.checks;
    const inspectOpts = {
      ...(spec !== undefined ? { spec } : {}),
      ...(checks !== undefined ? { checks } : {}),
      ...(serverOpts.backendRegistry ? { backendRegistry: serverOpts.backendRegistry } : {}),
    };
    if (typeof target === 'string') {
      const safePath = await resolveSandboxPath(sandboxRoot, target, { mode: 'read', at: '/target' });
      return { verb, args: [safePath, inspectOpts], includePixels: false };
    }
    assertPlainObject(target, '/target');
    return { verb, args: [target, inspectOpts], includePixels: false };
  }

  const rawSpec = isRawSpecPayload(payload, verb);
  let optsObj = {};
  if (!rawSpec) {
    assertAllowedKeys(payload, VERB_ALLOWED_KEYS[verb], '');
    if (payload.options !== undefined) {
      optsObj = assertPlainObject(payload.options, '/options');
      assertAllowedKeys(optsObj, VERB_OPTION_KEYS[verb], '/options');
    }
    if ((payload.spec !== undefined || payload.plan !== undefined) && payload[verb] !== undefined) {
      const nested = assertPlainObject(payload[verb], `/${verb}`);
      assertAllowedKeys(nested, VERB_OPTION_KEYS[verb], `/${verb}`);
      optsObj = { ...optsObj, ...nested };
    }
  }
  const input = rawSpec ? payload : (payload.spec ?? payload.plan ?? payload[verb]);
  assertPlainObject(input, '/spec');

  const serverClean = {
    ...(serverOpts.backendRegistry ? { backendRegistry: serverOpts.backendRegistry } : {}),
    ...(serverOpts.jobStore ? { jobStore: serverOpts.jobStore } : {}),
    ...(serverOpts.logger ? { logger: serverOpts.logger } : {}),
    ...(serverOpts.logSink ? { logSink: serverOpts.logSink } : {}),
    ...(serverOpts.muxFn ? { muxFn: serverOpts.muxFn } : {}),
    ...(serverOpts.runDir ? { runDir: serverOpts.runDir } : {}),
    ...(serverOpts.runId ? { runId: serverOpts.runId } : {}),
    ...(sandboxRoot ? { sandboxRoot } : {}),
    transportSandboxed: true,
  };

  if (verb === 'compile') {
    return { verb, args: [input, serverClean], includePixels: false };
  }
  if (verb === 'preview') {
    const pick = (k) => (rawSpec ? undefined : (payload[k] ?? optsObj[k]));
    const includePixels = rawSpec ? false : Boolean(payload.includePixels ?? optsObj.includePixels ?? false);
    const callOpts = { ...serverClean };
    for (const k of ['frames', 'scale', 'mode', 'blindAudio', 'startSec', 'durationSec', 'endSec', 'shotId', 'trimToleranceSec', 'stemName', 'audio', 'sfxProvenance', 'sfxAssets', 'sfxThresholds', 'advisoryScore', 'overrideWithAdvisory', 'reportRunId']) {
      const v = pick(k);
      if (v !== undefined) callOpts[k] = v;
    }
    const outRaw = pick('out');
    if (outRaw !== undefined) callOpts.out = await resolveSandboxPath(sandboxRoot, outRaw, { mode: 'write', at: '/out' });
    const audioPathRaw = pick('audioPath');
    if (audioPathRaw !== undefined) callOpts.audioPath = await resolveSandboxPath(sandboxRoot, audioPathRaw, { mode: 'read', at: '/audioPath' });
    const srcVideoRaw = pick('sourceVideoPath');
    if (srcVideoRaw !== undefined) callOpts.sourceVideoPath = await resolveSandboxPath(sandboxRoot, srcVideoRaw, { mode: 'read', at: '/sourceVideoPath' });
    return { verb, args: [input, callOpts], includePixels };
  }
  // verb === 'render'：裸 FilmIR 负载的 payload.audio / payload.delivery 属 FilmIR 自身字段，绝不误作 PCM 覆盖选项提取。
  const delivery = rawSpec ? undefined : (payload.delivery ?? optsObj.delivery);
  const audio = rawSpec ? undefined : (payload.audio ?? optsObj.audio);
  const outRaw = rawSpec ? undefined : (payload.out ?? optsObj.out);
  const includePixels = rawSpec ? false : Boolean(payload.includePixels ?? optsObj.includePixels ?? false);
  let safeOut;
  if (outRaw !== undefined) {
    safeOut = await resolveSandboxPath(sandboxRoot, outRaw, { mode: 'write', at: '/out' });
  }
  const callOpts = {
    ...serverClean,
    ...(delivery !== undefined ? { delivery } : {}),
    ...(audio !== undefined ? { audio } : {}),
    ...(safeOut !== undefined ? { out: safeOut } : {}),
    ...(includePixels ? { keepFrames: true } : {}),
  };
  return { verb, args: [input, callOpts], includePixels };
}

/** 线缆安全序列化：保留 plan/job，按配置压缩或剥离大像素数组避免爆包。 */
export function wireValue(value, { stripPixels = false, compactBase64 = false, maxInlinePixelBytes = Infinity } = {}) {
  if (typeof value === 'bigint') return String(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (ArrayBuffer.isView(value)) return Array.from(value, (v) => wireValue(v));
  if (Array.isArray(value)) {
    return value.map((item) => wireValue(item, { stripPixels, compactBase64, maxInlinePixelBytes }));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'pixels' && ArrayBuffer.isView(item)) {
        if (stripPixels || item.byteLength > maxInlinePixelBytes) {
          out.pixelBytes = item.byteLength;
          out.pixelsOmitted = true;
          continue;
        }
        if (compactBase64) {
          out.pixelsBase64 = Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString('base64');
          out.pixelBytes = item.byteLength;
          continue;
        }
      }
      out[key] = wireValue(item, { stripPixels, compactBase64, maxInlinePixelBytes });
    }
    return out;
  }
  return value;
}

