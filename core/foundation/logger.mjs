// 北冥引擎 · NDJSON 结构化日志器（零依赖）。
// 每行一个 JSON 对象，固定键：{ ts, level, runId, filmId, stage, shotId, frame, seed, durationMs, code }，缺的填 null。
// 服务端保留 stack、相对路径、哈希、argv、退出状态与末 4KB stderr，但所有字符串和凭据键都脱敏；
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import { redactJsonText } from './redact-json.mjs';
export const LOG_FIELDS = ['ts', 'level', 'runId', 'filmId', 'stage', 'shotId', 'frame', 'seed', 'durationMs', 'code'];
export const SLOW_FRAME_MS = 200;
export const STDERR_TAIL_BYTES = 4096;
const LEVELS = ['debug', 'info', 'warn', 'error'];
const SECRET_KEY = /(token|secret|passw(?:or)?d|(?:api|minimax|openai|anthropic|gemini|access|private)[-_]?key|[_-]key$|authorization|cookie|credential)/i;
const SECRET_TEXT = [
  [/\bAuthorization:[ \t]*(?:Digest[ \t]+[^\r\n]*|(?:Bearer|Basic|Token|ApiKey)[ \t]+\S+)/gi, 'Authorization: [已脱敏]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已脱敏]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b/gi, '[令牌]'],
  [/\b(?:tok|token)_[A-Za-z0-9_-]{8,}\b/gi, '[令牌]'],
  [/\bbm[aw]_[0-9a-f]{16,}\b/gi, '[令牌]'],
  [/((?:token|secret|password|api[-_]?key|authorization)\s*[=:]\s*)(["']?)[^\s"',;&]+/gi, '$1$2[已脱敏]'],
  [/(https?|wss?):\/\/[^\s/@:]*:[^\s/@]+@/gi, '$1://[已脱敏]@'],
];

function redactText(text) {
  let out = redactJsonText(text, SECRET_KEY);
  for (const [re, rep] of SECRET_TEXT) out = out.replace(re, rep);
  return out;
}

/** 按值脱敏（不改动入参）；循环引用与超深嵌套转成标记，BigInt 转成十进制字符串。 */
export function redactSecrets(value) {
  const active = new WeakSet();
  function walk(item, depth) {
    if (typeof item === 'string') return redactText(item);
    if (typeof item === 'bigint') return String(item);
    if (item === null || typeof item !== 'object') return item;
    if (depth > 12) return '[已截断]';
    if (active.has(item)) return '[循环引用]';
    active.add(item);
    const out = Array.isArray(item) ? item.map((entry) => walk(entry, depth + 1)) : Object.fromEntries(
      Object.entries(item).map(([key, entry]) => [key, SECRET_KEY.test(key) ? '[已脱敏]' : walk(entry, depth + 1)]));
    active.delete(item);
    return Object.freeze(out);
  }
  return walk(value, 0);
}

/** 对外响应用：脱敏凭据，并递归去掉 stack（含数组、cause 与任意嵌套层）。 */
export function redactForExternal(value) {
  const strip = (item) => {
    if (item === null || typeof item !== 'object') return item;
    if (Array.isArray(item)) return Object.freeze(item.map(strip));
    return Object.freeze(Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'stack').map(([key, entry]) => [key, strip(entry)])));
  };
  return strip(redactSecrets(value));
}

/** 取文本末尾最多 `max` 字节（不切坏多字节字符）。 */
export function tailBytes(text, max = STDERR_TAIL_BYTES) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= max) return buf.toString('utf8');
  let start = buf.length - max;
  while ((buf[start] & 0xc0) === 0x80) start++;
  return buf.toString('utf8', start);
}
export function redactedStderrTail(value) {
  const text = redactSecrets(String(value ?? ''));
  const tail = tailBytes(text);
  const start = text.length - tail.length;
  const marker = text.lastIndexOf('[', start - 1);
  const match = marker >= 0 && marker < start && /^\[(已脱敏|令牌)\]/.exec(text.slice(marker, marker + 5));
  return match && marker + match[0].length > start ? text.slice(marker + match[0].length) : tail;
}
const isLevel = (level) => LEVELS.includes(level);
const clean = (fields) => Object.fromEntries(Object.entries(fields ?? {}).filter(([, v]) => v !== undefined));

/** createLogger 的实现；child() 共用 sink 并合并固定字段。 */
function makeLogger(opts, base) {
  if (opts.minLevel !== undefined && !isLevel(opts.minLevel)) throw new TypeError(`createLogger: minLevel 只能是 ${LEVELS.join(' / ')}，收到 ${opts.minLevel}`);
  if (opts.sink !== undefined && typeof opts.sink.write !== 'function') throw new TypeError('createLogger: sink 必须有 write()');
  const min = LEVELS.indexOf(opts.minLevel ?? 'info');
  const slowMs = opts.slowMs ?? SLOW_FRAME_MS;
  const sink = opts.sink ?? process.stderr;

  function write(level, message, fields) {
    if (LEVELS.indexOf(level) < min) return false;
    const safe = clean(redactSecrets({ ...base, ...clean(fields) }));
    const record = { message: redactText(String(message)) };
    for (const key of LOG_FIELDS) record[key] = key === 'ts' ? new Date().toISOString() : key === 'level' ? level : safe[key] ?? null;
    Object.assign(record, safe, { ts: record.ts, level, message: record.message }); // fields 不得覆写元数据与消息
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
    /** 子进程结局：完整 argv、exitCode / signal、末 4KB stderr 脱敏后进服务端日志；非零退出记 warn。 */
    subprocess: (fields = {}) => {
      const f = clean(fields);
      const failed = f.exitCode !== 0 || Boolean(f.signal);
      return write(failed ? 'warn' : 'debug', `subprocess exit ${f.exitCode ?? f.signal}`, { ...f, code: f.code ?? (failed ? 'PROC_EXIT_NONZERO' : 'PROC_EXIT_OK'), stderr: redactedStderrTail(f.stderr) });
    },
    close: () => (sink !== process.stderr && sink !== process.stdout && typeof sink.end === 'function' ? sink.end() : undefined),
  });
}

/** 建日志器；`child(fields)` 派生一个带上这些固定字段的子日志器（与父日志器共用同一个 sink）。 */
export function createLogger(opts = {}) {
  return makeLogger(opts, { runId: opts.runId ?? null, filmId: opts.filmId ?? null, stage: opts.stage ?? null });
}
