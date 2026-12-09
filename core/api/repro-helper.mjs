// 北冥引擎 · P0 内部故障一键复现包受控生成器（固定白名单命令、零绝对路径、防注入）。
// SPDX-License-Identifier: MIT
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeReproBundle } from '../foundation/index.mjs';
import { invalid, safeJsonValue, validateRunId } from './errors-helper.mjs';

export const ALLOWED_REPRO_VERBS = Object.freeze(['compile', 'preview', 'render', 'inspect', 'diff']);
const ALLOWED_VERB_SET = new Set(ALLOWED_REPRO_VERBS);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
/** 仓内相对入口；repro.sh 以它为 $0，先拼 ${BEIMING_ROOT:-.} 再交给 node。 */
export const REPRO_CLI_REL = 'core/api/cli.mjs';
/** 只解析仓根入口与原样转发位置参数，不含调用方数据（动词与路径都走 "$@"）。 */
export const REPRO_CLI_RESOLVER = 'CLI="${BEIMING_ROOT:-.}/$0"; exec node "$CLI" "$@"';

function computeRelativeLayout(runTargetDir, runId) {
  const relFromRepo = path.relative(REPO_ROOT, runTargetDir);
  const inRepo = !path.isAbsolute(relFromRepo) && relFromRepo !== '..' && !relFromRepo.startsWith(`..${path.sep}`);
  if (inRepo) {
    const posixRel = relFromRepo.split(path.sep).filter(Boolean).join('/');
    const rootUp = path.posix.relative(`/${posixRel}`, '/') || '.';
    const irRel = path.posix.join(posixRel, 'repro', 'ir.json');
    return { rootUp, irRel };
  }
  // 仓外产物根为 <runDir>（从 <runDir>/runs/<runId> 上退 2 级到 <runDir>）。
  return { rootUp: '../..', irRel: path.posix.join('runs', runId, 'repro', 'ir.json') };
}

/**
 * 仅在真实 P0 / INTERNAL_BUG 且显式指定 runDir 时单点写出 repro/。
 * 绝不接受外部任意 argv；重放命令严格从白名单动词生成并真实加载同目录 ir.json。
 */
export async function writeFailureRepro({ verb, error, input, lock, env, runDir, runId, trace }) {
  if (!runDir) return null;
  validateRunId(runId, '/runId');
  if (!ALLOWED_VERB_SET.has(verb)) {
    throw invalid(`repro 动词必须在白名单内：${ALLOWED_REPRO_VERBS.join(', ')}`, '/verb', verb);
  }
  const target = path.join(path.resolve(String(runDir)), 'runs', runId);
  const { rootUp, irRel } = computeRelativeLayout(target, runId);
  // 仓外产物根下不存在 core/api/cli.mjs：repro.sh 用 sh -c 先按 ${BEIMING_ROOT:-.} 解析仓根入口，
  // 再把动词与参数作为位置参数原样传给 node（绝不拼进脚本正文，零注入、零宿主机绝对路径）。
  // $0 是 CLI 的仓内相对路径，"$@" 是动词与 --input/irRel/--json。
  const argv = ['sh', '-c', REPRO_CLI_RESOLVER, REPRO_CLI_REL, verb, '--input', irRel, '--json'];
  const ir = safeJsonValue(input) ?? {};
  const safeLock = safeJsonValue(lock) ?? {};
  const safeEnv = safeJsonValue(env) ?? {};
  const stack = error?.cause?.stack ?? error?.stack ?? String(error);
  const entries = Array.isArray(trace) && trace.length
    ? trace.map((item) => safeJsonValue(item)).filter(Boolean)
    : [{ level: 'error', runId, verb, code: error?.code ?? 'INTERNAL_BUG', stack }];
  const bundle = await writeReproBundle(target, {
    runId,
    ir,
    lock: safeLock,
    env: safeEnv,
    argv,
    rootUp,
    cwd: '.',
    trace: entries,
    stderr: stack,
  });
  return bundle.dir;
}
