#!/usr/bin/env node
// 北冥引擎 · 原生层 · 外置网格整备工具 cond 的适配器。仓库只调用外部命令，不分发工具源码或二进制。
// 工具的取得方式与版本记录见 engine/native/cond-cli.lock.json。BNE_COND_BIN 指向可执行文件。
//   node engine/native/cond-cli.mjs status [--json]
//   node engine/native/cond-cli.mjs run <输入文件> --out <输出.glb> --pipe <管线代码> [--no-strict] [--allow-quantized] [--timeout <秒>] [--json]
//
//   LOCK_PATH / loadLock() → 锁文件路径 / 解析后的版本、来源与平台记录
//   resolveCond({ env, cwd, lock }) → { exe, version, platform, binarySha256, lock, entry, verified, versionText }
//     verified 为 true（哈希一致）、'unlocked'（平台哈希未锁定）或 'allowed'（用 BNE_ALLOW_VERSION 放行的版本）。
//   condArgs({ input, out, pipe, strict, allowQuantized }) → eval 的参数数组，pipe 以 | 开头，默认严格、无量化。
//   parseReport(stdout) → 最后一行可解析的 JSON 对象，没有则返回 null。
//   runCond({ input, out, pipe, strict, allowQuantized, validate, timeoutMs, env, cond, spawn })
//     → { out, report, glb, cond: { version, verified, binarySha256 } }。validate 是 GLB 结构期望，默认超时十分钟。
//     可以传入已核对的 cond 与替身 spawn。输入与输出路径交给文件系统解析成真实路径再用（不按字面折叠 ..）；
//     输出与输入是同一个文件时拒绝（不原地覆盖源文件）。
//     工具写进输出目录下本次运行独占的临时目录，GLB 通过检查后才换名到 out，结束时只清理这个临时目录；
//     严格断言回滚时错误的 candidate 保留候选指标。
//   command → 供 runCli 使用的 status / run 命令声明。
// 退出码：0 成功 · 1 工具运行失败 · 2 用法错误 · 3 工具缺失或核对失败 · 4 回滚或结构检查失败 · 124 超时。
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineCommand, isMain, runCli } from '../../core/foundation/cli.mjs';
import { validateGLB } from './bridge/validate.mjs';
import { EXIT, bind, exitWith, fail, log, offCleanup, onCleanup, runQuick, sha256File, spawnStream, warn } from './cli.mjs';
import { platformKey } from './runtime.mjs';

export const LOCK_PATH = fileURLToPath(new URL('./cond-cli.lock.json', import.meta.url));
export const loadLock = async () => JSON.parse(await readFile(LOCK_PATH, 'utf8'));

const BIN_HINT = '工具不随仓库分发，按 engine/native/cond-cli.lock.json 的说明自行取得后把 BNE_COND_BIN 设为可执行文件的完整路径';

export async function resolveCond({ env = process.env, cwd = process.cwd(), lock } = {}) {
  lock ??= await loadLock();
  if (!env.BNE_COND_BIN) throw fail(EXIT.ENV, 'no-cond', '没有设置 BNE_COND_BIN', BIN_HINT);
  const exe = resolve(cwd, env.BNE_COND_BIN);
  let probe;
  try { probe = runQuick(exe, ['--version'], { env, timeoutMs: 30000, label: '网格整备 --version' }); }
  catch (e) {
    if (e.exitCode !== EXIT.ENV) throw e;
    throw fail(EXIT.ENV, 'bad-cond', e.message, BIN_HINT);
  }
  const versionText = probe.stdout.trim();
  const version = /(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/.exec(versionText)?.[1];
  if (probe.status !== 0 || !version) throw fail(EXIT.ENV, 'bad-cond', `网格整备 --version 未给出有效版本（退出码 ${probe.status}，输出「${versionText}」）`, BIN_HINT);
  if (version !== lock.version && version !== env.BNE_ALLOW_VERSION) {
    throw fail(EXIT.ENV, 'cond-version', `BNE_COND_BIN 版本是 ${version}，锁定版本是 ${lock.version}`, BIN_HINT);
  }
  let binarySha256;
  try { binarySha256 = await sha256File(exe); }
  catch (e) { throw fail(EXIT.ENV, 'bad-cond', `无法读取 BNE_COND_BIN 的哈希：${e.message}`, BIN_HINT); }
  const platform = platformKey(), entry = lock.platforms?.[platform] ?? null;
  let verified;
  if (version !== lock.version) {
    verified = 'allowed';
    warn(`cond ${version} 经 BNE_ALLOW_VERSION 放行，哈希未经核对`);
  } else if (entry?.binarySha256 == null) {
    verified = 'unlocked';
    warn(`cond-cli.lock.json 中 ${platform} 的哈希尚未锁定，实测 sha256 为 ${binarySha256}`);
  } else if (binarySha256 !== entry.binarySha256) {
    throw fail(EXIT.ENV, 'cond-hash', `BNE_COND_BIN 的 sha256 ${binarySha256} 与锁定值 ${entry.binarySha256} 不符`, BIN_HINT);
  } else verified = true;
  return { exe, version, platform, binarySha256, lock, entry, verified, versionText };
}

export function condArgs({ input, out, pipe, strict = true, allowQuantized = false }) {
  if (typeof pipe !== 'string' || !pipe.startsWith('|')) throw fail(EXIT.USAGE, 'cond-pipe', 'pipe 必须是以 | 开头的管线代码');
  const output = allowQuantized === true ? ['--glb', out, '--quantize'] : ['--out', out];
  return ['eval', '--in', input, '-e', pipe, strict === false ? '--no-strict' : '--strict', '--json', ...output];
}

export function parseReport(stdout) {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith('{')) continue;
    try { return JSON.parse(line); } catch { /* 继续向前找完整的对象行 */ }
  }
  return null;
}

// 同一个文件按设备号与节点号认，经目录链接绕过去的路径也算。
const fileId = p => stat(p, { bigint: true }).then(s => `${s.dev}:${s.ino}`, () => null);

export async function runCond({ input, out, pipe, strict = true, allowQuantized = false, validate = {}, timeoutMs = 600000,
  env = process.env, cond, spawn: runTool = spawnStream }) {
  // 参数全部验完才碰磁盘。
  if (typeof out !== 'string' || !/\.glb$/i.test(out)) throw fail(EXIT.USAGE, 'cond-out', 'out 必须是 .glb 文件');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw fail(EXIT.USAGE, 'cond-timeout', '超时必须是正数');
  // 路径一律交给文件系统解析，不按字面折叠：目录链接后面跟着 .. 时，字面折叠出来的可能是另一个文件。
  // 检查是不是同一个文件、交给工具读的、最后落位的，用的是同一套解析结果。
  const missing = fail(EXIT.USAGE, 'cond-input', `找不到输入文件：${input}`);
  if (typeof input !== 'string' || !input) throw missing;
  input = await realpath(input).catch(() => { throw missing; });
  condArgs({ input, out, pipe, strict, allowQuantized });
  if (await fileId(out) === await fileId(input)) {
    throw fail(EXIT.USAGE, 'cond-same-file', `输出与输入是同一个文件：${input}`, '整备不原地覆盖源文件，把输出（--out，或 film.json 里的 to）换成另一个文件');
  }
  cond ??= await resolveCond({ env });
  // 已有的目录不再 mkdir：Windows 上对盘符根目录 mkdir 会报权限错误。
  if (!existsSync(dirname(out))) await mkdir(dirname(out), { recursive: true });
  const outDir = await realpath(dirname(out)), final = join(outDir, basename(out));
  const tmp = await mkdtemp(join(outDir, '.cond-')), part = join(tmp, basename(out));
  const sweep = () => rm(tmp, { recursive: true, force: true });
  const cleanup = onCleanup(sweep);
  try {
    const args = condArgs({ input, out: part, pipe, strict, allowQuantized });
    const { code, stdout, stderr } = await runTool(cond.exe, args, { cwd: dirname(input), env, timeoutMs, label: '网格整备' });
    if (code === 2) throw fail(EXIT.FAIL, 'cond-usage', '工具不接受适配器传入的参数，工具版本的命令行可能已变更');
    if (code !== 0 && code !== 3) {
      const last = stderr.trim().split(/\r?\n/).at(-1);
      throw fail(EXIT.FAIL, 'cond-run', `网格整备退出码 ${code}${last ? `：${last}` : ''}`);
    }
    const report = parseReport(stdout);
    if (code === 3) {
      const error = fail(EXIT.CONTRACT, 'cond-rollback', `网格整备断言没过，已回滚${report?.errors?.length ? `：${report.errors[0]}` : ''}`);
      error.candidate = report;
      error.data = { candidate: report };
      throw error;
    }
    if (!existsSync(part)) throw fail(EXIT.CONTRACT, 'cond-no-output', '网格整备成功退出，但没有写出 GLB');
    let glb;
    // 必需扩展的名单由这里定死，不沿用调用方的 allowExtensions。
    try { glb = await validateGLB(part, { ...validate, allowExtensions: allowQuantized === true ? ['KHR_mesh_quantization'] : [] }); }
    catch (e) { throw fail(EXIT.CONTRACT, 'cond-glb', `整备后的 GLB 结构检查不通过：${e.message}`); }
    await rename(part, final);
    const { version, verified, binarySha256 } = cond;
    return { out, report, glb, cond: { version, verified, binarySha256 } };
  } finally {
    await sweep();
    offCleanup(cleanup);
  }
}

export const command = defineCommand({
  name: 'b:cond',
  summary: '核对外置网格整备工具，执行整备并检查输出 GLB',
  usage: ['node engine/native/cond-cli.mjs status [--json]',
    'node engine/native/cond-cli.mjs run <输入文件> --out <输出.glb> --pipe <管线代码> [--no-strict] [--allow-quantized] [--timeout <秒>] [--json]'],
  positionals: [{ name: 'sub', label: '<status|run>', describe: '子命令' }, { name: 'input', label: '[输入文件]', describe: '待整备的网格文件', required: false }],
  options: {
    out: { type: 'string', arg: '<输出.glb>', describe: '通过结构检查后写入的文件' },
    pipe: { type: 'string', arg: '<管线代码>', describe: '以 | 开头的整备管线' },
    'no-strict': { type: 'boolean', describe: '关闭严格模式' },
    'allow-quantized': { type: 'boolean', describe: '请求量化 GLB 并允许对应的必需扩展' },
    timeout: { type: 'number', arg: '<秒>', describe: '工具运行的超时秒数（默认 600）' },
  },
  exitCodes: { 0: '成功', 1: '工具运行失败', 2: '用法错误', 3: '工具缺失、版本或哈希不符', 4: '断言没过（已回滚）或产物没通过结构检查', 124: '超时' },
  async run(ctx) {
    bind(ctx);
    const { sub, input } = ctx.args;
    if (sub === 'status') {
      const { exe, version, platform, verified, binarySha256 } = await resolveCond({ env: ctx.env });
      log(`cond ${version}（${platform}）：${exe}\nsha256 ${binarySha256}（核对结果 ${verified}）`);
      return { data: { exe, version, platform, verified, binarySha256 } };
    }
    if (sub !== 'run') throw fail(EXIT.USAGE, 'bad-subcommand', `未知子命令 ${sub}`, '可用子命令为 status、run');
    const { out, pipe, timeout } = ctx.opts;
    if (!input || !out) throw fail(EXIT.USAGE, 'cond-args', 'run 需要 <输入文件>、--out <输出.glb> 与 --pipe <管线代码>');
    const data = await runCond({ input, out, pipe, strict: !ctx.opts['no-strict'], allowQuantized: ctx.opts['allow-quantized'],
      timeoutMs: (timeout ?? 600) * 1000, env: ctx.env });
    log(`已整备 ${out}，${data.glb.sceneTriangles} 三角面`);
    return { data };
  },
});

if (isMain(import.meta.url)) await exitWith(runCli(command));
