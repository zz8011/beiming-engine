// 北冥引擎 · NDJSON 结构化日志器（零依赖）。
// 每行一个 JSON 对象，固定键：{ ts, level, runId, filmId, stage, shotId, frame, seed, durationMs, code }，缺的填 null。
// 打点只留两类：状态边界（boundary）与慢帧（frame，durationMs > slowMs 才写）；error 永远写。
// 内外分离脱敏：
//   · 服务端日志（sink）完整保留 stack、相对路径、哈希、子进程 argv、exitCode / signal、末 4KB stderr，不截断；
//     只有「键名像凭据」的字段值（token / secret / password / apiKey / authorization …）在落盘前替换成 [已脱敏]。
//   · 对外响应用 redactForExternal()：另外去掉 stack，并对字符串里的 Bearer、令牌、URL 内嵌口令做模式脱敏。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
export const LOG_FIELDS = ['ts', 'level', 'runId', 'filmId', 'stage', 'shotId', 'frame', 'seed', 'durationMs', 'code'];
export const SLOW_FRAME_MS = 200;
export const STDERR_TAIL_BYTES = 4096;
const LEVELS = ['debug', 'info', 'warn', 'error'];
const SECRET_KEY = /(token|secret|passw(or)?d|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;
const SECRET_TEXT = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已脱敏]'],
  [/\b(?:sk|pk|rk|key|tok|token)[-_][A-Za-z0-9._-]{8,}/gi, '[令牌]'],
  [/\bbm[aw]_[0-9a-f]{16,}\b/gi, '[令牌]'],
  [/((?:token|secret|password|api[-_]?key|authorization)\s*[=:]\s*)(["']?)[^\s"',;&]+/gi, '$1$2[已脱敏]'],
  [/(https?|wss?):\/\/[^\s/@:]+:[^\s/@]+@/gi, '$1://[已脱敏]@'],
];

function redactText(text) {
  let out = text;
  for (const [re, rep] of SECRET_TEXT) out = out.replace(re, rep);
  return out;
}

/** 按值脱敏（不改动入参）：凭据键名的值换成 [已脱敏]，字符串按模式脱敏，其余原样保留。 */
export function redactSecrets(value, depth = 0) {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) throw new RangeError('redactSecrets: 嵌套超过 12 层，拒绝继续');
  if (Array.isArray(value)) return Object.freeze(value.map((item) => redactSecrets(item, depth + 1)));
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? '[已脱敏]' : redactSecrets(item, depth + 1);
  }
  return Object.freeze(out);
}

/** 对外响应用：脱敏凭据，并去掉只有服务端该看的 stack（保留 code、message、路径与哈希）。 */
export function redactForExternal(value) {
  const full = redactSecrets(value);
  if (full === null || typeof full !== 'object' || Array.isArray(full)) return full;
  return Object.freeze(Object.fromEntries(Object.entries(full).filter(([key]) => key !== 'stack')));
}

/** 取文本末尾最多 `max` 字节（不切坏多字节字符）。 */
export function tailBytes(text, max = STDERR_TAIL_BYTES) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= max) return buf.toString('utf8');
  let out = buf.subarray(buf.length - max).toString('utf8');
  while (out.charCodeAt(0) === 0xfffd) out = out.slice(1);
  return out;
}

const isLevel = (level) => LEVELS.includes(level);
const clean = (fields) => Object.fromEntries(Object.entries(fields ?? {}).filter(([, v]) => v !== undefined));

/**
 * 建日志器。`opts`：{ sink = process.stderr, runId, filmId, stage, minLevel = 'info', slowMs = 200 }。
 * 方法：log(level, message, fields) · boundary(name, fields) · frame(fields)（只写慢帧）· error(err, fields) ·
 *       subprocess({ argv, exitCode, signal, stderr, durationMs, code }) · child(fields) · close()
 */
function makeLogger(opts, base) {
  if (opts.minLevel !== undefined && !isLevel(opts.minLevel)) throw new TypeError(`createLogger: minLevel 只能是 ${LEVELS.join(' / ')}，收到 ${opts.minLevel}`);
  if (opts.sink !== undefined && typeof opts.sink.write !== 'function') throw new TypeError('createLogger: sink 必须有 write()');
  const min = LEVELS.indexOf(opts.minLevel ?? 'info');
  const slowMs = opts.slowMs ?? SLOW_FRAME_MS;
  const sink = opts.sink ?? process.stderr;

  function write(level, message, fields) {
    if (LEVELS.indexOf(level) < min) return false;
    const safe = clean(redactSecrets({ ...base, ...clean(fields) }));
    const record = { message: String(message) };
    for (const key of LOG_FIELDS) record[key] = key === 'ts' ? new Date().toISOString() : key === 'level' ? level : safe[key] ?? null;
    Object.assign(record, safe, { message: String(message) });
    sink.write(`${JSON.stringify(record)}\n`);
    return true;
  }


  return Object.freeze({
    write,
    child: (fields = {}) => makeLogger({ ...opts, sink }, { ...base, ...clean(fields) }),
    /** 状态边界：进入或离开某个阶段、镜头、作业时各写一行，`code` 填边界名（如 shot.start）。 */
    boundary: (name, fields = {}) => write('info', name, { code: name, ...clean(fields) }),
    /** 帧打点：只有 durationMs > slowMs 的慢帧才写，code = SLOW_FRAME。返回是否写了。 */
    frame: (fields = {}) => (fields.durationMs > slowMs ? write('warn', 'slow frame', { code: 'SLOW_FRAME', ...clean(fields) }) : false),
    /** 错误：服务端日志带完整 stack 与 cause 链，code 取 fields.code ?? err.code ?? INTERNAL_BUG。 */
    error: (err, fields = {}) => {
      const e = err ?? {};
      const { code, ...rest } = clean(fields);
      return write('error', e.message ?? String(err), { code: code ?? e.code ?? 'INTERNAL_BUG', ...rest,
        stack: e.stack ?? null, cause: e.cause ? { message: e.cause.message, stack: e.cause.stack ?? null, code: e.cause.code ?? null } : null });
    },
    /** 子进程结局：完整 argv、exitCode / signal、末 4KB stderr 原样进服务端日志；非零退出记 warn。 */
    subprocess: (fields = {}) => {
      const f = clean(fields);
      const failed = f.exitCode !== 0 || Boolean(f.signal);
      return write(failed ? 'warn' : 'debug', `subprocess exit ${f.exitCode ?? f.signal}`, { ...f, code: f.code ?? (failed ? 'PROC_EXIT_NONZERO' : 'PROC_EXIT_OK'), stderr: tailBytes(f.stderr) });
    },
    close: () => (sink !== process.stderr && sink !== process.stdout && typeof sink.end === 'function' ? sink.end() : undefined),
  });
}

/** 建日志器；`child(fields)` 派生一个带上这些固定字段的子日志器（与父日志器共用同一个 sink）。 */
export function createLogger(opts = {}) {
  return makeLogger(opts, { runId: opts.runId ?? null, filmId: opts.filmId ?? null, stage: opts.stage ?? null });
}
