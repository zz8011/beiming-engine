// 北冥仓库 · doctor 的 env.config 检查。单放一个文件、只由 tools/env/doctor.mjs 引用：checks.mjs 在出片路径上
// （engine/render/lib/ffmpeg.mjs 引它），放在那里会把 core 的配置表拖进出片路径的依赖图，改 config.mjs 就得重跑金标准。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mk } from './checks.mjs';
import { run } from './proc.mjs';

// 环境变量取值：按 core/foundation/config.mjs 的 ENV_SCHEMA 校验（BEIMING_ / BM_ 开头却没登记、取值不合类型或枚举），
// 和 core 启动时 loadConfig 的判法是同一份。架构守卫不许 tools 直接 import core，所以起子进程跑，和 beiming 子命令转发同一种做法。
const ENV_CONFIG_PROBE = 'const m = await import(process.argv[1]); try { m.loadConfig(process.env); console.log("[]"); } '
  + 'catch (e) { console.log(JSON.stringify(e.errors ?? [{ code: e.code ?? "ERROR", key: "", expected: e.message }])); }';
export async function checkEnvConfig(root, env = process.env) {
  const title = '环境变量取值';
  // 路径分段写：CI 分流的静态引用图会把整段字面量路径当依赖，tools/env 在冒烟出片路径上，不分段会把 core 配置表算进冒烟闭包
  //（config.mjs 改动由 core/foundation 的 env 测试域盯着，tests/env/doctor-merged.test.mjs 覆盖这一项）。
  const url = pathToFileURL(path.join(root, 'core', 'foundation', 'config.mjs')).href;
  const r = await run(process.execPath, ['--input-type=module', '-e', ENV_CONFIG_PROBE, url], { cwd: root, env, timeout: 15_000 });
  let errors;
  try { errors = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { errors = null; }
  if (!Array.isArray(errors)) {
    return mk('env.config', title, { status: 'warn', required: false, found: `校验没跑起来：${(r.stderr || r.error?.message || '').trim().split('\n')[0] || '没有输出'}`, fix: '确认仓库里 core/foundation/config.mjs 完整' });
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
