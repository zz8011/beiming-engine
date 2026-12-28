// SPDX-License-Identifier: MIT
import { createHash } from 'node:crypto';
import { CoreError, copyJson, plainRecord, pointer, suggestField } from './errors.mjs';
import { isValidShotId } from './otio-spine.mjs';
import { createRenderBackendRegistry } from './spi.mjs';
import { frameToSampleIndex, parseRationalFps } from './time.mjs';

export const MINIMAL_FILM_IR_EXAMPLE = copyJson({
  irVersion: '1.0', seed: 0, output: { size: [1920, 1080], fps: '24/1', frames: 24 },
  shots: [{ id: 'intro', in: 0, out: 24, backend: 'page', module: 'intro.mjs', colorRef: 'srgb' }],
});
const defaultBackends = createRenderBackendRegistry();
const CANONICAL_BACKEND_ALIASES = Object.freeze({
  webgpu: 'beiming-webgpu',
  three: 'beiming-webgpu',
  'raster-tsl': 'beiming-webgpu',
  page: 'beiming-page',
  'legacy-page': 'beiming-page',
  r3d: 'beiming-r3d',
  'ext.r3d': 'beiming-r3d',
  pathtrace: 'beiming-pt',
  'ext.pt': 'beiming-pt',
  core: 'beiming-core-pt',
  'ext.vork': 'beiming-vork',
  blender: 'ext.blender',
  'beiming-webgpu': 'beiming-webgpu',
  'beiming-page': 'beiming-page',
  'beiming-r3d': 'beiming-r3d',
  'beiming-pt': 'beiming-pt',
  'beiming-vork': 'beiming-vork',
  'beiming-core-pt': 'beiming-core-pt',
  'ext.blender': 'ext.blender',
});
const sampleRate = 48000;
const text = value => typeof value === 'string' && value.trim().length > 0;
const uint = value => Number.isSafeInteger(value) && value >= 0;
const seed32 = value => uint(value) && value <= 4294967295;
const positive = value => uint(value) && value > 0;
const finite = Number.isFinite;
const boolean = value => typeof value === 'boolean';
const choice = (...choices) => value => choices.includes(value);

export function isSafeRelativeModulePath(rawModule) {
  if (typeof rawModule !== 'string' || !rawModule || rawModule.includes('\0') || /\s/.test(rawModule)) return false;
  if (rawModule.startsWith('/') || rawModule.includes('\\') || rawModule.includes(':')) return false;
  const segments = rawModule.split('/');
  return !segments.some(seg => seg === '' || seg === '..') && !segments.every(seg => seg === '.');
}

function fail(path, received, expected, code = 'INVALID_VALUE', repair) {
  const fix = repair === undefined ? [] : [{ op: received === undefined ? 'add' : 'replace', path, value: repair }];
  throw new CoreError({ code, path, received, expected, fix, minimalExample: MINIMAL_FILM_IR_EXAMPLE });
}

function fields(record, path, names) {
  if (!plainRecord(record)) fail(path, record, '对象');
  const allowed = names.split(' ');
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const at = pointer(path, key), suggestion = suggestField(key, allowed);
    const fix = [{ op: 'remove', path: at }];
    if (suggestion && !Object.hasOwn(record, suggestion)) {
      const target = pointer(path, suggestion);
      if (suggestion === 'fps' && positive(record[key])) fix.push({ op: 'add', path: target, value: `${record[key]}/1` });
      else fix.splice(0, 1, { op: 'move', from: at, path: target });
    }
    throw new CoreError({ code: 'UNKNOWN_FIELD', path: at, received: record[key], expected: `仅允许字段 ${allowed.join(', ')}`,
      didYouMean: suggestion, fix, minimalExample: MINIMAL_FILM_IR_EXAMPLE });
  }
}

function field(record, path, key, valid, expected, optional = false) {
  if (optional && !Object.hasOwn(record, key)) return;
  if (!valid(record[key])) fail(pointer(path, key), record[key], expected);
}

function extensions(record, path) {
  if (record.extensions === undefined) return;
  const at = pointer(path, 'extensions');
  if (!plainRecord(record.extensions)) fail(at, record.extensions, '命名空间对象');
  for (const [key, value] of Object.entries(record.extensions)) {
    if (!text(key) || !plainRecord(value)) fail(pointer(at, key), value, '非空命名空间与对象值');
  }
}

function validateShotExtensions(shot, path) {
  extensions(shot, path);
  if (shot.extensions === undefined) return;
  const extAt = pointer(path, 'extensions');
  if (Object.hasOwn(shot.extensions, 'beiming.cut')) {
    const cut = shot.extensions['beiming.cut'], cutAt = pointer(extAt, 'beiming.cut');
    fields(cut, cutAt, 'sourceStart sourceTotal grainStart sharedClockId cutMode note');
    field(cut, cutAt, 'sourceStart', uint, '非负整数 sourceStart');
    field(cut, cutAt, 'sourceTotal', positive, '正整数 sourceTotal');
    if (cut.sourceStart >= cut.sourceTotal) {
      fail(pointer(cutAt, 'sourceStart'), cut.sourceStart, `小于 sourceTotal (${cut.sourceTotal}) 的非负整数`);
    }
    if (uint(shot.in) && positive(shot.out) && shot.out > shot.in) {
      const duration = shot.out - shot.in;
      if (!Number.isSafeInteger(cut.sourceStart + duration) || cut.sourceStart + duration > cut.sourceTotal) {
        fail(pointer(cutAt, 'sourceStart'), cut.sourceStart, `使 sourceStart + duration (${duration}) <= sourceTotal (${cut.sourceTotal}) 的安全整数`);
      }
    }
    field(cut, cutAt, 'grainStart', uint, '非负整数 grainStart');
    field(cut, cutAt, 'sharedClockId', isValidShotId, '字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64 的非保留时钟标识');
    field(cut, cutAt, 'cutMode', choice('hard', 'portal-occlusion'), 'hard 或 portal-occlusion');
    field(cut, cutAt, 'note', v => text(v) && Array.from(v).length <= 400, '长度 <= 400 字符的非空备注', true);
  }
  if (Object.hasOwn(shot.extensions, 'beiming.look')) {
    const look = shot.extensions['beiming.look'], lookAt = pointer(extAt, 'beiming.look');
    fields(look, lookAt, 'layers grade raw');
    if (!Array.isArray(look.layers) || look.layers.length < 1 || look.layers.length > 32) {
      fail(pointer(lookAt, 'layers'), look.layers, '1–32 个图层对象数组');
    }
    look.layers.forEach((layer, j) => {
      const lAt = `${lookAt}/layers/${j}`;
      fields(layer, lAt, 'module params opacity blendMode');
      field(layer, lAt, 'module', isSafeRelativeModulePath, '不含 ..、空段、盘符与空白的相对模块路径');
      field(layer, lAt, 'params', plainRecord, '参数对象', true);
      field(layer, lAt, 'opacity', v => finite(v) && v >= 0 && v <= 1, '[0, 1] 透明度', true);
      field(layer, lAt, 'blendMode', choice('normal', 'add', 'multiply', 'screen', 'overlay'), 'normal、add、multiply、screen 或 overlay', true);
    });
    field(look, lookAt, 'grade', plainRecord, '调色对象', true);
    if (look.grade !== undefined) {
      for (const stage of ['pre', 'look', 'post']) {
        if (plainRecord(look.grade[stage]) && Object.hasOwn(look.grade[stage], 'lut')) {
          field(look.grade[stage], `${lookAt}/grade/${stage}`, 'lut', isSafeRelativeModulePath, '不含 ..、空段、盘符与空白的相对 LUT 路径');
        }
      }
    }
    field(look, lookAt, 'raw', boolean, '布尔值', true);
  }
}

function checkedFps(value, path) {
  try { return parseRationalFps(value); }
  catch { fail(path, value, '正整数有理数 num/den', 'INVALID_FPS', '24/1'); }
}

function outputPlan(output) {
  fields(output, '/output', 'size fps frames colorSpace');
  if (!Array.isArray(output.size) || output.size.length !== 2) fail('/output/size', output.size, '宽、高二元数组', 'INVALID_SIZE', [1920, 1080]);
  output.size.forEach((n, i) => {
    if (!positive(n) || n % 2) {
      const repair = Number.isFinite(n) ? Math.max(2, Math.min(Number.MAX_SAFE_INTEGER - 1, 2 * Math.ceil(n / 2))) : 2;
      fail(`/output/size/${i}`, n, '正偶数像素', 'INVALID_SIZE', repair);
    }
  });
  if (typeof output.fps !== 'string' || !/^[1-9]\d*\/[1-9]\d*$/.test(output.fps)) fail('/output/fps', output.fps, '正整数有理数 num/den', 'INVALID_FPS', '24/1');
  field(output, '/output', 'frames', positive, '正整数总帧数');
  field(output, '/output', 'colorSpace', choice('bt709'), 'bt709', true);
  return Object.freeze({ colorSpace: 'bt709', ...output });
}

function validatePack(pack, path) {
  fields(pack, path, 'ref as digest params extensions');
  field(pack, path, 'ref', v => text(v) && /^\S(?:.*\S)?@[1-9]\d*$/.test(v), '带正整数版本的积木引用');
  field(pack, path, 'as', text, '非空积木别名');
  field(pack, path, 'digest', v => text(v) && /^sha256:[0-9a-f]{64}$/.test(v), 'SHA-256 摘要', true);
  field(pack, path, 'params', plainRecord, '参数对象', true);
  extensions(pack, path);
}

function registryAccess(read) {
  try { return read(); }
  catch { fail('/opts/backends', null, '可读取的渲染后端注册表'); }
}

function compileBackends(opts) {
  if (!plainRecord(opts)) fail('/opts', opts, '编译选项对象');
  const supplied = registryAccess(() => opts.backends);
  if (supplied === undefined) return defaultBackends;
  if (!registryAccess(() => supplied !== null && typeof supplied === 'object' && !Array.isArray(supplied)
    && typeof supplied.has === 'function' && typeof supplied.list === 'function')) {
    fail('/opts/backends', typeof supplied, '提供 has 和 list 方法的渲染后端注册表');
  }
  return supplied;
}

function validateShot(shot, path, backends) {
  fields(shot, path, 'id in out backend module packs colorRef shutter params overlay seed extensions');
  field(shot, path, 'id', isValidShotId, '字母开头、仅含 [A-Za-z0-9_-] 且长度 <= 64 的非保留镜头标识');
  field(shot, path, 'module', text, '镜头模块入口');
  field(shot, path, 'backend', text, '已注册的渲染后端');
  if (!registryAccess(() => backends.has(shot.backend))) {
    const at = pointer(path, 'backend');
    const suggestion = registryAccess(() => suggestField(shot.backend, backends.list().map(entry => entry.id)));
    throw new CoreError({ code: 'INVALID_VALUE', path: at, received: shot.backend, expected: '已注册的渲染后端',
      didYouMean: suggestion, fix: suggestion ? [{ op: 'replace', path: at, value: suggestion }] : [], minimalExample: MINIMAL_FILM_IR_EXAMPLE });
  }
  field(shot, path, 'colorRef', choice('linear', 'srgb'), 'linear 或 srgb');
  field(shot, path, 'seed', seed32, 'uint32 种子', true);
  field(shot, path, 'params', plainRecord, '参数对象', true);
  field(shot, path, 'packs', Array.isArray, '积木数组', true);
  shot.packs?.forEach((pack, i) => validatePack(pack, `${path}/packs/${i}`));
  if (shot.shutter !== undefined) {
    const at = `${path}/shutter`, s = shot.shutter;
    fields(s, at, 'angleDeg samples position');
    field(s, at, 'angleDeg', v => finite(v) && v >= 0 && v <= 360, '[0, 360] 度的快门角');
    field(s, at, 'samples', v => positive(v) && (s.angleDeg !== 0 || v === 1), '正整数采样数，零快门角取 1');
    field(s, at, 'position', choice('start', 'center', 'end'), 'start、center 或 end', true);
  }
  if (shot.overlay !== undefined) {
    const at = `${path}/overlay`, overlay = shot.overlay;
    fields(overlay, at, 'module params opacity');
    field(overlay, at, 'module', text, '叠加模块入口');
    field(overlay, at, 'params', plainRecord, '参数对象', true);
    field(overlay, at, 'opacity', v => finite(v) && v >= 0 && v <= 1, '[0, 1] 透明度', true);
  }
  validateShotExtensions(shot, path);
}

function validateShots(shots, frames, backends) {
  if (!Array.isArray(shots) || shots.length === 0) fail('/shots', shots, '非空镜头数组');
  const ids = new Set();
  let next = 0;
  shots.forEach((shot, i) => {
    const path = `/shots/${i}`;
    if (backends) validateShot(shot, path, backends);
    else if (!plainRecord(shot)) fail(path, shot, '镜头区间对象');
    if (shot.id !== undefined) {
      if (ids.has(shot.id)) fail(`${path}/id`, shot.id, '唯一镜头标识');
      ids.add(shot.id);
    }
    if (shot.in !== next) fail(`${path}/in`, shot.in, `连续起点 ${next}`, 'INVALID_SHOT_RANGE', next);
    if (!positive(shot.out) || shot.out <= shot.in || shot.out > frames) fail(`${path}/out`, shot.out, '片长内且大于起点的整数开区间终点');
    next = shot.out;
  });
  if (frames !== undefined && next !== frames) fail(`/shots/${shots.length - 1}/out`, next, '覆盖全片', 'INVALID_SHOT_RANGE', frames);
}

// 整帧沿用时间内核；对超长时间轴与子帧，在全局有理数上仅做一次最近整数舍入。
function sampleAt(frame, sub, fps) {
  const samplesPerFrameNum = BigInt(sampleRate) * fps.den;
  if (sub === 0 && BigInt(frame) * samplesPerFrameNum <= BigInt(Number.MAX_SAFE_INTEGER) * fps.num) {
    return BigInt(frameToSampleIndex(frame, fps, sampleRate));
  }
  const bits = sub === 0 ? '' : sub.toString(2).slice(2);
  const scale = 1n << BigInt(bits.length);
  const ticks = BigInt(frame) * scale + (bits ? BigInt(`0b${bits}`) : 0n);
  const den = fps.num * scale;
  return (2n * ticks * samplesPerFrameNum + den) / (2n * den);
}

function eventNode(event, index, shots) {
  const path = `/events/${index}`;
  fields(event, path, 'id at sub audio data');
  field(event, path, 'id', text, '非空事件标识');
  field(event, path, 'sub', v => finite(v) && v >= 0 && v < 1, '[0, 1) 子帧相位', true);
  field(event, path, 'data', plainRecord, '事件数据对象', true);
  if (event.audio !== undefined) {
    const at = `${path}/audio`;
    fields(event.audio, at, 'sfx file sync gainDb');
    for (const key of ['sfx', 'file']) field(event.audio, at, key, text, '非空字符串', true);
    field(event.audio, at, 'sync', choice('onset', 'pcenter'), 'onset 或 pcenter', true);
    field(event.audio, at, 'gainDb', finite, '有限增益', true);
  }
  const node = { event, path: `${path}/at`, base: 0, dependency: null, offset: 0 };
  if (uint(event.at)) return { ...node, base: event.at };
  const match = typeof event.at === 'string' && /^(?:cut\((\d+)\)|event\(([^()]+)\))(?:\s*([+-])\s*(\d+))?$/.exec(event.at);
  if (!match) fail(node.path, event.at, '整数帧、cut(N) ± K 或 event(id) ± K');
  node.offset = Number(match[4] ?? 0) * (match[3] === '-' ? -1 : 1);
  if (!Number.isSafeInteger(node.offset)) fail(node.path, event.at, '安全整数偏移');
  if (match[1] !== undefined) {
    // cut(0) 是片头，cut(i) 是第 i 个镜头起点，最后一个切点是全片开区间终点。
    const cut = Number(match[1]);
    if (cut > shots.length) fail(node.path, event.at, '已登记的切点编号');
    node.base = cut === shots.length ? shots.at(-1).out : shots[cut].in;
  } else node.dependency = match[2];
  return node;
}

function expandEvents(events, shots, fps) {
  if (!Array.isArray(events)) fail('/events', events, '事件数组');
  const nodes = new Map(), resolved = new Map();
  events.forEach((event, index) => {
    const node = eventNode(event, index, shots);
    if (nodes.has(event.id)) fail(`/events/${index}/id`, event.id, '唯一事件标识');
    nodes.set(event.id, node);
  });
  for (const start of nodes.values()) {
    // 单依赖 DFS 使用显式栈，长链无需增加 JS 调用栈深度。
    const chain = [], active = new Set();
    let node = start;
    while (node && !resolved.has(node.event.id)) {
      if (active.has(node.event.id)) {
        const cycle = chain.slice(chain.indexOf(node)).map(item => item.event.id).concat(node.event.id);
        fail(node.path, cycle, `解除事件环 ${cycle.join(' → ')}`, 'INVALID_EVENT_CYCLE', 0);
      }
      active.add(node.event.id);
      chain.push(node);
      if (node.dependency !== null && !nodes.has(node.dependency)) fail(node.path, node.event.at, '已声明的事件标识');
      node = nodes.get(node.dependency);
    }
    while (chain.length) {
      const item = chain.pop(), ancestor = resolved.get(item.dependency);
      const frame = (ancestor?.frame ?? item.base) + item.offset;
      if (!uint(frame) || frame >= shots.at(-1).out) fail(item.path, frame, '片长范围内的整数帧');
      const sub = item.event.sub ?? ancestor?.sub ?? 0;
      resolved.set(item.event.id, Object.freeze({ ...item.event, frame, sub, sampleIndex: sampleAt(frame, sub, fps) }));
    }
  }
  return Object.freeze(events.map(event => resolved.get(event.id)));
}

export function resolveEvents(events, shots, fps) {
  const timeline = copyJson(shots, '/shots');
  validateShots(timeline);
  return expandEvents(copyJson(events, '/events'), timeline, checkedFps(fps, '/fps'));
}

function audioPlan(audio, frames, fps) {
  fields(audio, '/audio', 'mode loudness truePeak script tracks lockFile');
  field(audio, '/audio', 'mode', choice('none', 'auto', 'script', 'track'), 'none、auto、script 或 track');
  for (const key of ['loudness', 'truePeak']) field(audio, '/audio', key, finite, '有限数', true);
  for (const key of ['script', 'lockFile']) field(audio, '/audio', key, text, '非空字符串', true);
  field(audio, '/audio', 'tracks', Array.isArray, '音轨数组', true);
  const tracks = (audio.tracks ?? []).map((track, i) => {
    const at = `/audio/tracks/${i}`;
    fields(track, at, 'path atFrame gainDb bus');
    field(track, at, 'path', text, '音频文件路径');
    field(track, at, 'atFrame', v => uint(v) && v < frames, '全片范围内的整数帧', true);
    field(track, at, 'gainDb', finite, '有限增益', true);
    field(track, at, 'bus', text, '非空总线名', true);
    return Object.freeze({ atFrame: 0, ...track, sampleIndex: sampleAt(track.atFrame ?? 0, 0, fps) });
  });
  return Object.freeze({ loudness: -14, truePeak: -1, ...audio, sampleRate, totalSamples: sampleAt(frames, 0, fps), tracks: Object.freeze(tracks) });
}

function deliveryPlan(delivery) {
  fields(delivery, '/delivery', 'master web contact aov exr');
  for (const key of ['master', 'web', 'contact', 'exr']) field(delivery, '/delivery', key, boolean, '布尔值', true);
  field(delivery, '/delivery', 'aov', Array.isArray, 'AOV 数组', true);
  delivery.aov?.forEach((v, i) => {
    if (!['depth', 'normal', 'objectId', 'motion'].includes(v)) fail(`/delivery/aov/${i}`, v, 'depth、normal、objectId 或 motion');
  });
  return Object.freeze({ master: true, web: false, contact: false, aov: Object.freeze([]), exr: false, ...delivery });
}

function canonical(value) {
  if (typeof value === 'bigint') return `${value}n`;
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function stripDerivedShot(shot) {
  if (!shot || typeof shot !== 'object' || Array.isArray(shot)) return shot;
  if (!Object.hasOwn(shot, 'deviceClass') && !Object.hasOwn(shot, 'canonicalBackend')) return shot;
  const { deviceClass: _deviceClass, canonicalBackend: _canonicalBackend, ...rest } = shot;
  return rest;
}

function lookupBackend(backends, backendId) {
  return registryAccess(() => {
    if (typeof backends.get === 'function') return backends.get(backendId);
    return backends.list().find(entry => entry?.id === backendId);
  });
}

function materializeShot(shot, backends) {
  const entry = lookupBackend(backends, shot.backend);
  const canonicalBackend = (typeof entry?.canonicalId === 'string' && entry.canonicalId.trim())
    ? entry.canonicalId
    : (Object.hasOwn(CANONICAL_BACKEND_ALIASES, shot.backend) ? CANONICAL_BACKEND_ALIASES[shot.backend] : shot.backend);
  const deviceClass = entry?.deviceClass === 'cpu' || entry?.deviceClass === 'gpu'
    ? entry.deviceClass
    : (canonicalBackend === 'beiming-page' ? 'cpu' : 'gpu');
  return Object.freeze({ ...shot, deviceClass, canonicalBackend });
}

export function computeIrLockHash(compiledPlan) {
  const content = { ...compiledPlan };
  if (content.output?.fps !== undefined) {
    const { num, den } = checkedFps(content.output.fps, '/output/fps');
    content.output = { ...content.output, fps: `${num}/${den}` };
  }
  if (Array.isArray(content.shots)) {
    content.shots = content.shots.map(stripDerivedShot);
  }
  delete content.compileMs;
  delete content.lockHash;
  delete content.jobId;
  return `sha256:${createHash('sha256').update(canonical(content)).digest('hex')}`;
}

export function compileFilmIR(spec, opts = {}) {
  const backends = compileBackends(opts);
  let ir;
  try {
    ir = copyJson(spec);
  } catch (error) {
    if (!(error instanceof CoreError)) throw error;
    if (error.path === '/output/fps') fail(error.path, error.received, '正整数有理数 num/den', 'INVALID_FPS', '24/1');
    if (/^\/output\/size\/[01]$/.test(error.path)) fail(error.path, error.received, '正偶数像素', 'INVALID_SIZE', 2);
    throw new CoreError({ ...error.toJSON(), minimalExample: MINIMAL_FILM_IR_EXAMPLE });
  }
  fields(ir, '', 'irVersion id seed output shots events audio delivery extensions');
  field(ir, '', 'irVersion', choice('1.0'), 'FilmIR 版本 1.0');
  field(ir, '', 'id', text, '非空作品标识', true);
  field(ir, '', 'seed', seed32, 'uint32 种子');
  extensions(ir, '');
  const output = outputPlan(ir.output), fps = checkedFps(output.fps, '/output/fps');
  validateShots(ir.shots, output.frames, backends);
  const compiledShots = Object.freeze(ir.shots.map(shot => materializeShot(shot, backends)));
  const plan = {
    irVersion: ir.irVersion, id: ir.id ?? null, seed: ir.seed, output, shots: compiledShots,
    events: expandEvents(ir.events === undefined ? [] : ir.events, compiledShots, fps),
    audioPlan: audioPlan(ir.audio === undefined ? { mode: 'none' } : ir.audio, output.frames, fps),
    delivery: deliveryPlan(ir.delivery === undefined ? {} : ir.delivery), extensions: ir.extensions ?? Object.freeze({}),
  };
  const lockHash = computeIrLockHash(plan);
  return Object.freeze({ ...plan, lockHash });
}
