// 北冥 QA · 命令行底座：退出码（附录 C1）、严格参数解析、--json 信封（附录 C2）、子进程与清理登记、信号处理。
// P02 的 core/foundation/cli.mjs 合入后，本文件只保留 QA 专用的部分，其余改为从那里导入（见 docs/quality/QA-GATE.md「接口」）。
//
//   EXIT                         退出码枚举：0 成功 / 1 运行失败 / 2 用法 / 3 环境 / 4 验收不通过 / 5 资源忙 / 124 超时 / 130、143 信号
//   QaError(code, message, { hint, exitCode })   带机器码与下一步提示的错误；cli.mjs 把它变成信封里的 error
//   parseArgs(argv, spec)        严格解析：未知参数、缺值、多余位置参数都抛用法错误（exit 2）
//   envelope(fields)             组装 { schemaVersion: 1, ok, exitCode, command, error, outputs, runJson, warnings, result }
//   用法错误的码与 core/foundation/cli.mjs 同名（docs/CLI.md 第 4 节）：usage.unknown-option（「不认识的选项 --xxx」）、
//   usage.missing-value、usage.bad-value、usage.missing-argument、usage.extra-argument
//   onCleanup(fn) / trackChild(cp) / runCleanups()   登记清理动作与子进程；退出、出错、收到信号时统一清理
//   installSignalHandlers(opts)  SIGINT → 清理后 exit 130；SIGTERM → 清理后 exit 143（--json 时写出终止信封）
//   log(...)                     供人阅读的日志，一律写 stderr
import { SAME_PRESS_MS, commandEnvelope, scanArgv } from '../../../core/foundation/cli.mjs';
import { QaError, EXIT } from '../../../engine/render/lib/qa-error.mjs';
import { killChildren } from '../../../engine/render/lib/qa-process.mjs';
export { QaError, EXIT };
export { trackChild } from '../../../engine/render/lib/qa-process.mjs';

export const usageError = (message, hint = '用 --help 查看用法', code = 'usage.bad-value') => new QaError(code, message, { hint, exitCode: EXIT.USAGE });

// spec = { options: { '--name': { type: 'boolean'|'string'|'number'|'list', alias?: '-x', desc } }, positionals: { min, max, names } }
// list 类型可重复出现，也接受逗号分隔；返回 { opts: { name: value }, positionals: [] }，opts 的键去掉前导 --、连字符转驼峰
export function parseArgs(argv, spec) {
  const options = spec.options || {};
  const byName = new Map();
  for (const [name, o] of Object.entries(options)) {
    byName.set(name, { name, ...o });
    if (o.alias) byName.set(o.alias, { name, ...o });
  }
  const key = n => n.replace(/^-+/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const opts = {};
  for (const [name, o] of Object.entries(options)) {
    if (o.type === 'boolean') opts[key(name)] = false;
    else if (o.type === 'list') opts[key(name)] = [];
    else if (o.default !== undefined) opts[key(name)] = o.default;
  }
  const positionals = scanArgv(argv, {
    isOption: arg => arg.startsWith('-') && arg !== '-',
    delimiterAsValue: false,
    apply({ flag, inline, value }) {
      const o = byName.get(flag);
      if (!o) {
        const known = Object.keys(options).join(' ');
        throw usageError(`不认识的选项 ${flag}`, `可用参数：${known}`, 'usage.unknown-option');
      }
      const k = key(o.name);
      if (o.type === 'boolean') {
        if (inline !== undefined) throw usageError(`${flag} 是开关，不带值`);
        opts[k] = true;
        return;
      }
      const raw = value(() => usageError(`${flag} 后面要跟一个值`, '用 --help 查看用法', 'usage.missing-value'));
      if (o.type === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw usageError(`${flag} 要一个数字，收到「${raw}」`);
        if (o.min !== undefined && n < o.min) throw usageError(`${flag} 不能小于 ${o.min}`);
        opts[k] = n;
      } else if (o.type === 'list') {
        opts[k].push(...raw.split(',').map(s => s.trim()).filter(Boolean));
      } else {
        if (o.choices && !o.choices.includes(raw)) throw usageError(`${flag} 只能取 ${o.choices.join(' / ')}，收到「${raw}」`);
        opts[k] = raw;
      }
    },
  });
  const pos = spec.positionals || { min: 0, max: 0 };
  if (positionals.length < (pos.min ?? 0)) throw usageError(`缺少参数：${(pos.names || []).slice(positionals.length).join(' ') || '位置参数'}`, '用 --help 查看用法', 'usage.missing-argument');
  if (pos.max !== undefined && positionals.length > pos.max) throw usageError(`多余的参数：${positionals.slice(pos.max).join(' ')}`, '用 --help 查看用法', 'usage.extra-argument');
  return { opts, positionals };
}

export function envelope({ ok, exitCode, command, error = null, outputs = [], runJson = null, warnings = [], result = null }) {
  return commandEnvelope({
    ok: !!ok,
    exitCode,
    command,
    error: error ? { code: error.code || 'runtime', message: error.message || String(error), hint: error.hint ?? null } : null,
    outputs,
    runJson,
    warnings,
    result,
  });
}

let quiet = false;
export const setQuiet = v => { quiet = !!v; };
export const log = (...a) => { if (!quiet) process.stderr.write(a.join(' ') + '\n'); };

// ── 清理与子进程 ──
const cleanups = [];
export function onCleanup(fn) {
  cleanups.push(fn);
  return () => { const i = cleanups.indexOf(fn); if (i >= 0) cleanups.splice(i, 1); };
}
// 给一个 Promise 设上限：到时间 onTimeout() 的返回值（或抛出的错）作为结果；结束后清掉计时器，不让它拖住进程退出
export function withTimeout(promise, ms, onTimeout) {
  let timer;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => { try { resolve(onTimeout()); } catch (e) { reject(e); } }, ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// 两处同时收尾时，后来的等先来的做完再往下走（否则正文出错在收尾、中断又到，会没收完就退出）
let cleaning = Promise.resolve();
export function runCleanups() {
  killChildren();
  return (cleaning = cleaning.then(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await withTimeout(Promise.resolve().then(fn), 5000, () => undefined); } catch { /* 清理失败不再抛 */ }
    }
  }));
}
let installed = false;
export function installSignalHandlers({ json = false, command = 'qa', onSignal = null, stdout = process.stdout, exit = code => process.exit(code) } = {}) {
  if (installed) return () => {};
  installed = true;
  let signalled = false, signalledAt = 0;
  const handlers = [];
  for (const [sig, code] of [['SIGINT', EXIT.SIGINT], ['SIGTERM', EXIT.SIGTERM]]) {
    const handler = () => {
      if (signalled) { if (performance.now() - signalledAt >= SAME_PRESS_MS) exit(code); return; }
      signalled = true; signalledAt = performance.now();
      log(`收到 ${sig}，正在清理子进程与临时文件…`);
      onSignal?.(sig, code);
      runCleanups().finally(() => {
        const useJson = typeof json === 'function' ? json() : json;
        if (useJson) {
          const cmd = typeof command === 'function' ? command() : command;
          const err = new QaError(`signal.${sig.toLowerCase()}`, `收到 ${sig}，已停止并清理`, { hint: null, exitCode: code });
          try {
            stdout.write(JSON.stringify(envelope({ ok: false, exitCode: code, command: cmd, error: err })) + '\n');
          } catch { /* stdout 可能已关闭 */ }
        }
        let exited = false;
        const bye = () => {
          if (exited) return;
          exited = true;
          clearTimeout(timer);
          exit(code);
        };
        const timer = setTimeout(bye, 1000);
        timer.unref?.();
        try { stdout.write('', bye); } catch { bye(); }
      });
    };
    process.on(sig, handler);
    handlers.push([sig, handler]);
  }
  return () => {
    for (const [sig, handler] of handlers) process.removeListener(sig, handler);
    installed = false;
  };
}
