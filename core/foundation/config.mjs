// 北冥引擎 · 环境变量统一入口（仅 Node 标准库）。
// 全仓的 `process.env.*` 键名在这里登记成一张表（ENV_SCHEMA），业务代码通过 `loadConfig()` 一次性读取，
// 不再各自直接读 `process.env`。启动期一次解析、校验，结果深度冻结，之后只读。
// 规则：
//   · 键名以 `BEIMING_` 或 `BM_` 开头却没登记的环境变量会让启动失败（ENV_UNKNOWN_KEY，附最相近的键名），拼写错误当场暴露。
//   · 其他键名（PATH、HOME、CI、GITHUB_* 这类操作系统或第三方工具的变量）不属于本仓，原样留在 `env` 里，不解析也不校验。
//   · 表里登记的第三方工具变量（FFMPEG、PYTHON、RENDER_SLOTS …）只登记、可选校验，默认值仍由使用方按平台决定。
//   · 可选配置（读不到就按平台默认值的工具路径）经 `readRegisteredEnv()` 只取表内键的原始字符串：不校验、不抛错，未登记键与坏值仍由启动期的 `loadConfig()` 去报。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './logger.mjs';

/**
 * 北冥的数据目录：opts.dataDir（命令行 --data-dir）> opts.homeDir > BEIMING_HOME > 家目录下的 .beiming。
 * 常驻进程的令牌与锁、八动词的影片、插件登记表 plugins.json 都在这里。
 */
export function resolveBeimingHome(opts = {}) {
  // 未显式注入 env 时继承进程环境（BEIMING_HOME、BEIMING_CWD 已在 ENV_SCHEMA 登记）。
  const env = opts.env ?? { ...process.env };
  // 相对路径按使用者敲命令时所在的目录算：beiming 统一入口在仓库根（装包后是包的安装目录）起子进程，敲命令的目录放在 BEIMING_CWD；
  // 不这样算，相对的 BEIMING_HOME 会落进仓库或包的安装目录。
  const base = typeof env?.BEIMING_CWD === 'string' && env.BEIMING_CWD.trim() ? env.BEIMING_CWD : process.cwd();
  if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) return path.resolve(base, opts.dataDir);
  if (typeof opts.homeDir === 'string' && opts.homeDir.trim()) return path.resolve(base, opts.homeDir);
  if (typeof env?.BEIMING_HOME === 'string' && env.BEIMING_HOME.trim()) return path.resolve(base, env.BEIMING_HOME);
  return path.join(os.homedir(), '.beiming');
}

/**
 * FFmpeg 可执行文件路径（可由 FFMPEG 环境变量覆盖，否则在 PATH 中找 ffmpeg）。
 * 供 packages/audio 等只需一个可执行文件路径的调用方直接取用；键已在 ENV_SCHEMA 登记。
 */
export const ffmpegPath = (process.env.FFMPEG || '').trim() || 'ffmpeg';

/**
 * 解析 FFmpeg 与 ffprobe 可执行文件：尊重 FFMPEG / FFPROBE 环境变量，否则使用 PATH 中的名字。
 * 全仓对这两个变量的解析口径统一收口在此，供 engine / tools / core 共用。
 */
export function ffmpegBins(env = process.env) {
  const pick = (name, fallback) => ((env[name] || '').trim() || fallback);
  return { ffmpeg: pick('FFMPEG', 'ffmpeg'), ffprobe: pick('FFPROBE', 'ffprobe') };
}

/** 读取操作系统搜索路径环境变量（兼容 POSIX PATH 与 Windows 大小写无关的 Path / path）。 */
export function readSystemPathEnv(env = process.env) {
  const out = {};
  if (!env || typeof env !== 'object') return out;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') out[key] = value;
  }
  return out;
}

/**
 * 只读取表内已登记键里「已设置且非空」的原始字符串，不校验、不抛错：未登记的 BEIMING_ / BM_ 键和其它键的坏值
 * 都不影响表内键（仍由启动期的 `loadConfig()` 一次报全），未设置的键不出现，操作系统变量（PATH / Path）不会被覆写。
 * 供「读不到就按平台默认值」的可选配置调用方使用（如装配烘焙挑 Python / Blender 可执行文件）：
 * 宿主机多一个未登记变量，不该让显式配置的 BEIMING_PYTHON / BLENDER_BIN 被连带清空。
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {Readonly<Record<string, string>>}
 */
export function readRegisteredEnv(env = process.env) {
  const raw = {};
  for (const r of ENV_SCHEMA) {
    const source = env?.[r.key];
    if (typeof source === 'string' && source) raw[r.key] = source;
  }
  return Object.freeze(raw);
}

/**
 * 合并 base 与 overrides 构造子进程环境变量：
 * POSIX 默认按精确键名合并，Windows 默认按小写折叠去重（含 base 与 overrides 自身）。overrides 中显式 undefined 会删除匹配键。
 * @param {Record<string, string|undefined>} [overrides={}]
 * @param {Record<string, string|undefined>} [base=process.env]
 * @param {{ caseInsensitive?: boolean }} [options]
 * @returns {Record<string, string>}
 */
// 进程环境本身（不是快照）。命令约定库把它当成交给命令的 ctx.env：Windows 上变量名不分大小写（Path / PATH）的读取只有它做得到，
// buildChildEnv 拷出来的普通对象做不到。要给子进程备环境仍用 buildChildEnv。
export const processEnv = () => process.env;

export function buildChildEnv(overrides = {}, base = process.env, { caseInsensitive = process.platform === 'win32' } = {}) {
  const out = {};
  const keyByLower = caseInsensitive ? new Map() : null;
  const put = (key, value) => {
    const lower = caseInsensitive ? key.toLowerCase() : key;
    const prev = keyByLower?.get(lower) ?? key;
    if (value === undefined || prev !== key) delete out[prev];
    if (value === undefined) {
      keyByLower?.delete(lower);
      return;
    }
    keyByLower?.set(lower, key);
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  };
  if (base && typeof base === 'object') {
    for (const [key, value] of Object.entries(base)) {
      if (typeof value === 'string') put(key, value);
    }
  }
  if (overrides && typeof overrides === 'object') {
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === 'string' || value === undefined) put(key, value);
    }
  }
  return out;
}

/** 环境变量不合法。`errors` 是全部问题的列表（一次报全，不逐个挤牙膏），每项带 code / key / received / expected / didYouMean / fix。 */
export class ConfigError extends Error {
  constructor(errors) {
    super(`环境变量不合法（${errors.length} 项）：${errors.map((e) => `${e.code} ${e.key}${e.expected ? `：${e.expected}` : ''}${e.didYouMean ? `（是不是想写 ${e.didYouMean}？）` : ''}`).join('；')}`);
    this.name = 'ConfigError';
    this.code = 'ENV_INVALID';
    this.errors = errors;
  }
}

const OURS = /^(BEIMING_|BM_)/;
const row = (key, type, group, extra = {}) => deepFreeze({ key, type, group, default: null, ...extra });
const str = (key, group, extra) => row(key, 'string', group, extra);
const int = (key, group, extra = {}) => row(key, 'int', group, { min: 1, ...extra });
const bool = (key, group, extra = {}) => row(key, 'bool', group, { default: false, ...extra });
const list = (key, group) => row(key, 'list', group, { default: [] });
const secret = (key, group) => str(key, group, { secret: true });
const test = (key, type = 'string') => row(key, type, 'test', { scope: 'test' });

/**
 * 环境变量表。列：键名、类型（string | number | int | bool | list）、分组、默认值；可选 min / max / enum / secret / scope。
 * list 按平台路径分隔符拆分；bool 接受 1 / true / 0 / false（不分大小写），空字符串算 false。
 */
export const ENV_SCHEMA = Object.freeze([
  // 外部可执行文件与运行时
  str('FFMPEG', 'bin'), str('FFPROBE', 'bin'), str('BEIMING_BLENDER', 'bin'), str('BLENDER_BIN', 'bin'),
  str('BEIMING_DCC_BLENDER_BIN', 'bin'),
  str('BEIMING_CHROME', 'bin'), str('BEIMING_PYTHON', 'bin'), str('BEIMING_PY', 'bin'), str('PYTHON', 'bin'),
  str('BEIMING_CORE_RENDER', 'bin'), str('BEIMING_PT_BIN', 'bin'), str('BEIMING_OIDN_LIB', 'bin'), str('CXX', 'bin'),
  str('BEIMING_EVAL_CLAUDE', 'bin'),
  // 目录与工作区
  str('BEIMING_HOME', 'path'), str('BEIMING_CWD', 'path'), str('BEIMING_WORKSPACE', 'path'), str('BEIMING_SLOT_DIR', 'path'), str('BEIMING_CORE_LADDER_ROOT', 'path'),
  str('BEIMING_SYNTAX_ROOT', 'path'), str('BEIMING_FLOORGATE_BASE', 'path'), str('BEIMING_FONT_CACHE', 'path'), str('BEIMING_PLATES_MIRROR', 'path'),
  str('BEIMING_USAGE_RECEIPT', 'path'), str('BEIMING_OUTPUTS_MANIFEST', 'path'), str('BEIMING_AUDIO_LOCK', 'path'),
  str('BEIMING_VITE_DIR', 'path'), str('BEIMING_PAINT_WORKFLOW', 'path'),
  str('BEIMING_POLYHAVEN_CACHE_DIR', 'path'), str('BEIMING_CC0_CACHE_DIR', 'path'),
  list('BEIMING_DENY_READ_DIRS', 'path'),
  // 渲染
  str('BEIMING_ANGLE', 'render', { enum: ['swiftshader', 'metal', 'vulkan', 'd3d11', 'd3d9', 'gl', 'gles', 'default', 'd3d12', 'opengl', 'auto', ''] }),
  str('BEIMING_GPU', 'render', { enum: ['required', 'any', 'software-ok'] }),
  int('BEIMING_FRAME_TIMEOUT', 'render'), int('BEIMING_READY_TIMEOUT', 'render'), int('RENDER_SLOTS', 'render'),
  str('BEIMING_SAMPLES', 'render'), str('BEIMING_SFX_POLICY', 'render'), bool('BEIMING_SLOT_HELD', 'render'),
  str('WGPU_BACKEND', 'render'), str('THREERT_SEED', 'render'), str('THREERT_HWRT', 'render'), bool('BEIMING_DEBUG', 'render'),
  row('BEIMING_GPU_BUSY_UTIL', 'number', 'render', { min: 0, max: 100 }), row('BEIMING_GPU_MIN_FREE_MB', 'number', 'render', { min: 0 }),
  str('BEIMING_PIPELINE_SERIAL', 'render'), str('BEIMING_OFFSCREEN_WORK_ROOT', 'render'), str('BEIMING_FILMS_ROOT', 'render'),
  str('BEIMING_OFFSCREEN_DAEMON', 'render'), str('BEIMING_OFFSCREEN_SOCKET', 'render'),
  str('BEIMING_SHADER_CACHE', 'render'), str('BEIMING_SHADER_CACHE_DIR', 'render'), int('BEIMING_CORE_BATCH', 'render', { max: 64 }),
  str('BEIMING_VAAPI_DEVICE', 'render'),
  str('BEIMING_CORE_FILM_DUMP', 'render'), str('BEIMING_WORLD_ENV_SIZE', 'render'),
  int('BEIMING_DCC_TIMEOUT_MS', 'render', { min: 10000, max: 3600000 }),
  str('BEIMING_PAINT_BACKEND', 'render', { enum: ['comfyui', 'procedural'] }),
  str('BEIMING_PAINT_LOCAL_URL', 'render'),
  int('BEIMING_PAINT_TIMEOUT_MS', 'render', { min: 1000, max: 3600000 }),
  bool('BEIMING_R3D_AUDIO_MUTE', 'render', { default: true }), bool('BEIMING_R3D_GOAL_RENDER', 'render'),
  str('BEIMING_R3D_MEDIA', 'render'), bool('BEIMING_R3D_NV', 'render'),
  str('BEIMING_R3D_MIRROR', 'bin'), bool('BEIMING_SKIP_R3D_INSTALL', 'bin'),
  str('BEIMING_R3D_EXPORT_CACHE', 'render'), int('BEIMING_R3D_BAKE_WORKERS', 'render'),
  str('BEIMING_CJK_FONT', 'audio'), str('BEIMING_MIX_READY_FILE', 'audio'), str('BEIMING_AUDIO_OUT', 'audio'), str('BEIMING_AUDIO_STEMS', 'audio'),
  str('BEIMING_DIALOGUE_DIR', 'audio'), str('BEIMING_KINEMATICS', 'audio'), str('BEIMING_ACESTEP_URL', 'audio'),
  str('BEIMING_SUNO_MCP_URL', 'audio'), str('BEIMING_NVCC', 'audio'), str('BEIMING_ERB_CACHE', 'audio'),
  str('BEIMING_AUDIO_L2_PYTHON', 'audio'), str('BEIMING_AUDIO_L2_MODEL_DIR', 'audio'), str('BEIMING_AUDIO_L2_PKG', 'audio'),
  str('BEIMING_AUDIO_L2_CACHE', 'audio'), str('BEIMING_AUDIO_L2_WORKER', 'audio'), str('BEIMING_FPS', 'audio'),
  int('BEIMING_FRAMES', 'audio'), secret('BEIMING_MINIMAX_KEY', 'audio'), str('BEIMING_SFX_CONFIG', 'audio'), str('BEIMING_SFX_INDEX', 'audio'),
  list('BEIMING_SFX_ROOT', 'audio'), str('BEIMING_SFX_CACHE', 'audio'), str('BEIMING_SFX_OFFLINE', 'audio'),
  str('BEIMING_SH', 'bin'), str('BEIMING_VENDOR_ROOT', 'path'), str('BEIMING_MACHINES', 'path'),
  str('BEIMING_PRECOMMIT_ALLOW', 'job'), int('BEIMING_PRECOMMIT_GIT_TIMEOUT_MS', 'job'),
  // 仓库规范检查（tools/repo-check）：nanolize.tripwire 金丝雀哨兵的显式随机种子
  str('BEIMING_NANOLIZE_SEED', 'job'),
  test('BEIMING_TEST_NETWORK'), test('BEIMING_TEST_FILES'),
  test('BEIMING_TEST_ROOT'), test('BEIMING_TEST_GREP'), test('BEIMING_TEST_SKIP'),
  // 对外服务与作业
  secret('B8_HOST_SECRET', 'job'), secret('BM_A13_HOST_TOKEN', 'job'),
  str('BEIMING_DSTACK_HOST', 'job'), str('BEIMING_DSTACK_FILM', 'job'), str('BEIMING_DSTACK_GPU', 'job'), str('BEIMING_JOB_INSTANCE', 'job'),
  str('BEIMING_SANDBOX_OCI_RUNTIME', 'job'), str('BEIMING_SANDBOX_OCI_IMAGE', 'job'), str('BEIMING_APP', 'job'),
  bool('BEIMING_CHROMIUM_NO_SANDBOX', 'render'),
  bool('BEIMING_RASTER_GATE_STRICT', 'job'),
  // Agent 调用
  secret('ANTHROPIC_API_KEY', 'agent'), str('CLAUDE_CONFIG_DIR', 'agent'), str('BEIMING_SKIP_CLAUDE_DOCTOR', 'agent'),
  // 评测与实验
  str('BEIMING_EVAL_ROOT', 'eval'), str('BEIMING_EVAL_HOME', 'eval'), str('BEIMING_REQUIRE', 'eval'),
  str('BEIMING_STUDY_CONTROL', 'eval', { enum: ['0', '1', 'true', 'false', 'on', 'off', 'treatment', 'control', 'baseline', 'no-ranking', 'no-extract', ''] }),
  bool('BEIMING_CHASSIS_E2E', 'eval'), bool('BEIMING_DUAL_HOST', 'eval'), list('BEIMING_CORE_TEST_PACKS', 'eval'), bool('X5_FULL_MATRIX', 'eval'),
  // 第三方工具
  bool('CARGO_NET_OFFLINE', 'vendor'), str('COMFY_URL', 'vendor'),
  // 只在测试与夹具里用
  test('BM_LOG_DIR'), test('BM_PIDFILE'), test('BM_SEEN_ENV'), test('BM_TEST_FAIL_APPEND'), test('BM_TEST_FAIL_RENAME'),
  test('BM_TEST_FAIL_RENAME_TARGET'), test('BM_TEST_LOCK_JSON'), test('BM_TEST_LOCK_TARGET'), test('BM_TEST_PARTIAL_ENOSPC'),
  row('BM_TEST_NODE_EXTRA', 'list', 'test', { scope: 'test', default: [] }),
  test('BEIMING_IPC_TEST_BLOCKED'), test('BEIMING_IPC_TEST_PASSTHROUGH'), test('BEIMING_FNCHECK_E2E'), test('BEIMING_UNREGISTERED_JS_VAR'),
  test('BEIMING_UNREGISTERED_SNAPSHOT_X'), test('BEIMING_STUB_MODE'), test('BEIMING_TEST_GPU'), test('BEIMING_X8_REQUIRE_RENDER'),
  test('BEIMING_OWN_DIR'), test('BEIMING_FS_SPY_LOG'), test('BEIMING_B20_TRACE'), test('BEIMING_C13_SOURCE'), test('BEIMING_CORE_PACK_ONLY_BIN'),
  test('BEIMING_L15_TRUTH_DIR'), test('BEIMING_L16_TRUTH_DIR'), test('BEIMING_L17_TRUTH_DIR'),
  test('C_STYLE_E2E'), test('EVAL_STUB_CLAUDE'), test('EVAL_STUB_FILM'), test('EVAL_STUB_NO_ISOLATION'), test('EVAL_STUB_QA'),
  test('FAIL_NPM'), test('FAKE_DENOISE_SHORT'), test('FAKE_RT_LOG'), test('FILM_E2E'), test('FILM_E2E_REAL_QA'), test('FILM_TEST_KEEP'),
  test('FILM_TEST_ROOT'), test('MOCK_FONT_CHECK_FAIL'), test('MOCK_PT_IGNORE_TERM'), test('MOCK_Y4M_MODE'), test('NOT_A_PY_READ'),
  test('QA_CLEANUP_MARKER'), test('QA_HOST_LOG'), test('QA_STUB_EXIT'), test('QA_STUB_FAIL'), test('STUB_CAPTURE'), test('STUB_EXIT'),
  test('STUB_GPU'), test('STUB_SCENARIO'), test('STUB_SLEEP_MS', 'int'), test('STUB_TRACE'), test('UNREGISTERED_PREPUSH_DEMO'),
  test('V11_CALLS'), test('PROBE_COUNT'), test('DSTACK_CAPTURE_DIR'), test('LP_FILM'), test('LP_INDEX'), test('LP_WS'), test('KS_CACHE'),
  test('MECH_A_STL_DIR'), test('VORK_CACHE_DIR'), test('BEIMING_03B_EVENTS'), test('BEIMING_03B_SOUND_SCRIPT'),
]);

export const ENV_KEYS = Object.freeze(ENV_SCHEMA.map((r) => r.key));

function levenshtein(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

export function nearestEnvKey(key) {
  let best = null;
  for (const candidate of ENV_KEYS) {
    const dist = levenshtein(key.toUpperCase(), candidate);
    if (!best || dist < best.dist) best = { key: candidate, dist };
  }
  return best && best.dist <= Math.max(2, Math.floor(key.length / 4)) ? best.key : null;
}

const describe = (r) => (r.type === 'bool' ? '1 / true / 0 / false' : r.type === 'number' ? `数字，${r.min}..${r.max ?? '∞'}` : r.type === 'int' ? `整数，${r.min ?? '-∞'}..${r.max ?? '∞'}` : r.enum ? `只能是 ${r.enum.filter(Boolean).join(' | ')}` : '字符串');

function parseValue(r, raw) {
  if (raw === undefined) return r.default;
  if (typeof raw !== 'string') return { invalid: true, received: '[非字符串]' };
  if (r.type === 'bool') {
    if (raw === '') return false;
    if (/^(1|true)$/i.test(raw)) return true;
    if (/^(0|false)$/i.test(raw)) return false;
  } else if (r.type === 'int') {
    const value = Number(raw);
    if (/^[+-]?\d+$/.test(raw.trim()) && Number.isSafeInteger(value) && value >= (r.min ?? -Infinity) && value <= (r.max ?? Infinity)) return value;
  } else if (r.type === 'list') {
    return raw.split(process.platform === 'win32' ? ';' : ':').filter((item) => item.trim().length > 0);
  } else if (r.type === 'number') {
    if (!raw.trim()) return r.default;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= r.min && value <= (r.max ?? Infinity)) return value;
  } else {
    const value = r.key === 'BEIMING_ANGLE' ? raw.trim().toLowerCase() : r.key === 'BEIMING_STUDY_CONTROL' ? raw.toLowerCase() : raw;
    if (!r.enum || r.enum.includes(value)) return value;
  }
  return { invalid: true, received: r.secret ? '[已脱敏]' : raw };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

function unregisteredKey(key) {
  return new ConfigError([{ code: 'ENV_UNKNOWN_KEY', key: String(key), expected: '键必须先登记到 config.mjs 的 ENV_SCHEMA', didYouMean: null }]);
}

/**
 * 一次性解析并校验环境变量。
 * @param {Record<string, string|undefined>} [env=process.env]
 * @returns {{ raw: Readonly<Record<string, string|null>>, get(key), describe(key), snapshot(): Readonly<Record<string, string|number|boolean|Array<string>|null>> }}
 *   `raw` 是表内键的原始字符串（未设置或为空时为 null）；`get(key)` 给解析后的值；`snapshot()` 给可写进日志与复现包的视图，凭据键是 [已脱敏]。
 * @throws {ConfigError} 键名没登记、值不合法，或 `key` 不在表里
 */
export function loadConfig(env = process.env) {
  const raw = {};
  const values = {};
  const errors = [];
  for (const key of Object.keys(env).sort()) {
    if (!OURS.test(key) || ENV_KEYS.includes(key)) continue;
    const didYouMean = nearestEnvKey(key);
    errors.push({ code: 'ENV_UNKNOWN_KEY', key, received: '[已脱敏]', expected: `以 BEIMING_ / BM_ 开头的变量必须先登记到 config.mjs 的 ENV_SCHEMA${didYouMean ? `；已登记的最相近键：${didYouMean}` : ''}`,
      didYouMean, fix: [{ op: 'rename', from: key, to: didYouMean ?? '(在 ENV_SCHEMA 登记)' }] });
  }
  for (const r of ENV_SCHEMA) {
    const source = env[r.key];
    raw[r.key] = typeof source === 'string' && source ? source : null;
    const parsed = parseValue(r, source);
    if (parsed && parsed.invalid) {
      errors.push({ code: 'ENV_BAD_VALUE', key: r.key, received: parsed.received, expected: describe(r), didYouMean: null,
        fix: [{ op: 'set', key: r.key, value: r.type === 'bool' ? '1' : r.type === 'int' ? String(r.min ?? 1) : r.enum?.[0] ?? '' }] });
    } else {
      values[r.key] = parsed;
    }
  }
  errors.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  if (errors.length) throw new ConfigError(errors);
  deepFreeze(values);
  return Object.freeze({
    raw: Object.freeze(raw),
    get: (key) => {
      if (!ENV_KEYS.includes(key)) throw unregisteredKey(key);
      return values[key];
    },
    describe: (key) => {
      const r = ENV_SCHEMA.find((item) => item.key === key);
      if (!r) throw unregisteredKey(key);
      return r;
    },
    snapshot: () => Object.freeze(Object.fromEntries(ENV_SCHEMA.map(({ key, secret }) =>
      [key, secret && values[key] !== null ? '[已脱敏]' : redactSecrets(values[key])]))),
  });
}
