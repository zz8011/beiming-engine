// 北冥仓库 · doctor 的 env.config 检查：直接静态引用 core/foundation/config.mjs 的 loadConfig 按 ENV_SCHEMA 校验环境变量取值
// （BEIMING_ / BM_ 开头却没登记、取值不合类型或枚举），与 core 启动时判法同源。
// 说明：engine/render/lib/ffmpeg.mjs 已改用 core/foundation/（不再引 checks.mjs），决定 D23（docs/DECISIONS.md#D23）已放行旧目录静态引用 core/foundation/，
// 且 core/foundation/ 在 tests/ci/shards.mjs 中已纳入金标准与冒烟分流，因此不再需要路径分段拼接或起子进程绕行。
import { loadConfig } from '../../../core/foundation/config.mjs';
import { mk } from './checks.mjs';

export async function checkEnvConfig(_root, env = process.env) {
  const title = '环境变量取值';
  let errors = [];
  try {
    loadConfig(env);
  } catch (e) {
    errors = Array.isArray(e?.errors)
      ? e.errors
      : [{ code: e?.code ?? 'ERROR', key: '', expected: e?.message ?? String(e) }];
  }
  if (!errors.length) return mk('env.config', title, { status: 'pass', found: '取值都合规（按 core/foundation/config.mjs 的登记表）' });
  return mk('env.config', title, {
    status: 'fail',
    found: errors.map(e => `${e.key}：${e.code === 'ENV_UNKNOWN_KEY' ? '没有登记' : '取值不对'}`).join('；'),
    expected: errors.map(e => `${e.key}：${e.expected}`).join('；'),
    fix: errors.map(e => (e.didYouMean ? `把 ${e.key} 改名为 ${e.didYouMean}` : e.code === 'ENV_UNKNOWN_KEY' ? `取消 ${e.key}` : `把 ${e.key} 改成合法值`)).join('；'),
    detail: 'core 的程序启动时按同一张表校验，不改会直接报错退出',
    data: { errors: errors.map(e => ({ code: e.code, key: e.key })) },
  });
}
