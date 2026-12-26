// 北冥仓库 · 环境工具共用的命令行外壳：严格参数、统一退出码（附录 C1）、--json 信封（附录 C2）、信号清理。
//
// 接口：
//   EXIT                              退出码表：OK 0、FAIL 1、USAGE 2、ENV 3、CONTRACT 4、BUSY 5、TIMEOUT 124、SIGINT 130、SIGTERM 143
//   CliError(exitCode, code, message, hint)   带退出码的错误；hint 写「下一步怎么做」
//   usageError(message, hint, code)   用法错误（exit 2）；code 是 docs/CLI.md 第 4 节的点分码，缺省 usage.bad-value
//   envelope({command, exitCode, error, outputs, runJson, warnings, ...extra})   C2 信封（schemaVersion 1）；extra 是各命令自己的数据字段
//   onCleanup(fn)                     注册清理函数（收到 SIGINT/SIGTERM、出错或正常结束时都执行，后注册先执行）
//   isMain(import.meta.url)          本文件是否被直接运行（按真实路径比较，兼容符号链接与目录联接）
//   runCli({command, help, options, maxPositionals, run, onInterrupt})
//       --help / -h：把 help 打到 stdout，exit 0，不执行 run（无副作用）
//       未知参数：exit 2；--json 时 stdout 只有一个信封对象，人读的日志走 stderr
//       参数解析的错误与 core/foundation/cli.mjs 同名：usage.unknown-option（「不认识的选项 --xxx」）、usage.missing-value、
//       usage.bad-value、usage.extra-argument（tests/cli/contract.test.mjs 按这套口径逐个验证 package.json 里的脚本）
//       run(values, positionals, ctx) 返回 {exitCode?, error?, warnings?, outputs?, ...extra}；抛 CliError 按其退出码结束
//       onInterrupt(sig)：收到 SIGINT/SIGTERM 后、清理之前调用，返回 {message?, ...extra}，extra 并进中断信封（例如 runJson），
//       message 换掉中断的错误说明；它自己负责限时。之后 run 再返回的结果不再输出
//
// 还没对齐的：各命令自己的错误码（如 env-check-failed）仍是扁平写法，C2 要求点分前缀，改造时一并换。
import { CliError as BaseCliError, EXIT as BASE_EXIT, commandEnvelope, describeNodeParseArgsError, isMain, parseNodeArgs, wantsLiteralHelp, SAME_PRESS_MS } from '../../../core/foundation/cli.mjs';

export { isMain };

const { FAILURE, ENVIRONMENT, ...COMMON_EXIT } = BASE_EXIT;
export const EXIT = Object.freeze({ ...COMMON_EXIT, FAIL: FAILURE, ENV: ENVIRONMENT });

export class CliError extends Error {
  constructor(exitCode, code, message, hint = null) {
    super(message);
    this.exitCode = exitCode;
    this.code = code;
    this.hint = hint;
  }
}

export const usageError = (message, hint = '加 --help 查看用法', code = 'usage.bad-value') => new CliError(EXIT.USAGE, code, message, hint);

export function envelope({ command, exitCode, error = null, outputs = [], runJson = null, warnings = [], ...extra }) {
  return commandEnvelope({ command, exitCode, error, outputs, runJson, warnings, ...extra });
}

function parseError(e) {
  const issue = describeNodeParseArgsError(e);
  if (!issue) return usageError(e.message);

  const { code, message, flag } = issue;
  const hints = {
    'usage.unknown-option': '全部选项见 --help',
    'usage.bad-value': `直接写 ${flag}`,
    'usage.missing-value': `见 --help；值本身以 - 开头时写成 ${flag}=<值>`,
    'usage.extra-argument': '见 --help',
  };
  return usageError(message, hints[code], code);
}

const cleanups = [];
export function onCleanup(fn) {
  cleanups.push(fn);
  return () => { const i = cleanups.indexOf(fn); if (i >= 0) cleanups.splice(i, 1); };
}
// 两处同时收尾时，后来的等先来的做完再往下走（否则正文出错在收尾、中断又到，会没收完就退出）
let cleaning = Promise.resolve();
export function runCleanups() {
  return (cleaning = cleaning.then(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { await fn(); } catch { /* 清理尽力而为，不覆盖原始错误 */ }
    }
  }));
}

// 写完再退出：管道上 stdout 可能是异步的，直接 process.exit 会截断 JSON。after 在 stdout 写完、退出之前执行（例如把错误摘要写到 stderr）
export function writeAndExit(text, code, after = null) {
  const done = () => { if (after) after(); process.exit(code); };
  if (text) process.stdout.write(text.endsWith('\n') ? text : text + '\n', done);
  else done();
}

export const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// core/ 里的模块抛的是 core/foundation/cli.mjs 的 CliError，字段一样，同样按它自己的退出码与提示报
const known = (e) => e instanceof CliError || e instanceof BaseCliError;

function errorObject(e) {
  if (known(e)) return { code: e.code, message: e.message, hint: e.hint };
  return { code: 'internal', message: e?.message ?? String(e), hint: '这是工具自身的错误：带上完整输出与平台信息报告给维护者' };
}

export async function runCli({ command, argv = process.argv.slice(2), help, options = {}, maxPositionals = 0, run, onInterrupt }) {
  const json = argv.includes('--json');
  if (wantsLiteralHelp(argv)) return writeAndExit(help.trimEnd(), EXIT.OK);

  let finished = false, interrupting = false, interruptedAt = 0, late = null;   // late：正文已经结束、正在收尾时来的中断
  const finish = async (exitCode, { error = null, warnings = [], outputs = [], extra = {}, human = '' } = {}) => {
    if (finished) return;
    finished = true;
    await runCleanups();
    if (late) ({ exitCode, error } = late);
    if (json) return writeAndExit(JSON.stringify(envelope({ command, exitCode, error, outputs, warnings, ...extra })), exitCode);
    // 先出报告（stdout），最后一行是错误与下一步（stderr）：终端里读到的最后一句就是该做什么
    return writeAndExit(human, exitCode, error ? () => log(`${command}：${error.message}${error.hint ? `\n下一步：${error.hint}` : ''}`) : null);
  };
  for (const [sig, code] of [['SIGINT', EXIT.SIGINT], ['SIGTERM', EXIT.SIGTERM]]) {
    process.on(sig, async () => {
      if (interrupting && performance.now() - interruptedAt < SAME_PRESS_MS) return;
      if (interrupting) process.exit(code);          // 清理途中再按一次：立即退出
      interrupting = true; interruptedAt = performance.now();
      let message = `收到 ${sig}，已停止并清理`, extra = {};
      const hint = '重新运行同一条命令即可，已完成的步骤会跳过';
      if (finished) { late = { exitCode: code, error: { code: 'interrupted', message, hint } }; return; }
      if (onInterrupt) {
        try { ({ message = message, ...extra } = (await onInterrupt(sig)) || {}); } catch { /* 拿不到就只报中断 */ }
      }
      finish(code, { error: { code: 'interrupted', message, hint }, extra });
    });
  }

  let parsed;
  try {
    parsed = parseNodeArgs(argv, { options: { json: { type: 'boolean' }, ...options }, allowPositionals: true, strict: true });
    if (parsed.positionals.length > maxPositionals) {
      throw usageError(maxPositionals ? `多余的参数：${parsed.positionals.slice(maxPositionals).join(' ')}` : `不接受位置参数：${parsed.positionals.join(' ')}`, '见 --help', 'usage.extra-argument');
    }
  } catch (e) {
    const err = e instanceof CliError ? e : parseError(e);
    return finish(err.exitCode, { error: errorObject(err) });
  }

  try {
    const r = (await run(parsed.values, parsed.positionals, { json })) || {};
    if (interrupting) return;                    // 中断信封由信号处理输出
    const { exitCode = EXIT.OK, error = null, warnings = [], outputs = [], human = '', ...extra } = r;
    return finish(exitCode, { error, warnings, outputs, extra, human });
  } catch (e) {
    if (interrupting) return;
    // e.extra：失败时仍要带回的数据（例如 setup 已完成的步骤）
    return finish(known(e) ? e.exitCode : EXIT.FAIL, { error: errorObject(e), extra: e?.extra || {} });
  }
}

// 枚举值校验：返回规范化后的值，不合法时抛用法错误并列出合法取值
export function choice(name, value, allowed) {
  if (value === undefined) return undefined;
  const v = String(value).toLowerCase();
  if (!allowed.includes(v)) throw usageError(`${name} 只能是 ${allowed.join(' / ')}，收到 ${value}`);
  return v;
}
