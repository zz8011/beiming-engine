// 北冥仓库 · 路线注册表 CLI 适配层：基于 engine/production/route-registry.mjs 提供带 CliError 诊断的 Registry / loadRegistry
// 以及命令行模版展开（filmVars / expandSteps / formatStep），供 new-film、work-plan、capabilities、repo-check 等工具使用。
// 字段含义见 docs/CLI.md「路线注册表」。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  REGISTRY_PATH, STAGES, STEP_VARS, UPSTREAM_NAME_RE,
  buildRouteAliases, isRepoPath, normalizeRouteEntry, normalizeRouteRenderers,
  readRegistry, resolveRouteToken, validateRegistry, validateSteps,
} from '../../engine/production/route-registry.mjs';
import { CliError } from '../../core/foundation/cli.mjs';

export {
  REGISTRY_PATH, STAGES, STEP_VARS, UPSTREAM_NAME_RE,
  buildRouteAliases, isRepoPath, normalizeRouteEntry, normalizeRouteRenderers,
  readRegistry, resolveRouteToken, validateRegistry, validateSteps,
};

export class Registry {
  constructor(raw) {
    this.raw = raw;
    this.routes = raw.routes.map(r => normalizeRouteEntry(r));
    this.renderers = raw.renderers;
    this.defaultProfile = raw.defaultProfile;
    this.ids = this.routes.map(r => r.id);
    this.aliases = buildRouteAliases(this.routes);
  }
  get(id) { return this.routes.find(r => r.id === id) ?? null; }
  /** 按 id 或别名（大小写不敏感）找路线。 */
  resolve(token) {
    if (token === null || token === undefined) return null;
    const hit = resolveRouteToken(String(token), this.routes, this.aliases);
    return hit ? { route: hit.route, via: hit.via } : null;
  }
  /** 「a（北冥风格路线 · WebGL 三渲二）、b（…）」这样的一句，给报错与帮助用。 */
  describeIds() { return this.routes.map(r => `${r.id}（${r.brand}）`).join('、'); }
  allTokens() { return this.routes.flatMap(r => [r.id, ...(r.aliases ?? [])]); }
}

/** 引擎自带的注册表或模版坏了时给的办法：做片目录里的引擎文件由 setup 恢复，仓库里归 git 管。 */
export const RESTORE = '做片目录里运行 beiming setup 恢复；引擎仓库里跑 npm run check:repo 看哪里不对';

/** 读并校验注册表；不合格时抛 CliError(contract.registry)。 */
export function loadRegistry(root) {
  const { raw, error } = readRegistry(root);
  if (error) throw new CliError('contract.registry', `路线注册表读不出来：${error}`, { hint: RESTORE });
  const dPresent = !root || existsSync(join(root, 'routes/d-pathtrace'));
  const diags = validateRegistry(raw, { root }).filter(d => dPresent || !/routes\/d-pathtrace/.test(d.message));
  if (diags.length) {
    const head = diags.slice(0, 5).map(d => `${d.path}：${d.message}`).join('；');
    throw new CliError('contract.registry', `路线注册表 ${REGISTRY_PATH} 不合格（${diags.length} 处）：${head}${diags.length > 5 ? '……' : ''}`, { hint: RESTORE });
  }
  return new Registry(raw);
}

const round = (x, n) => String(Number(x.toFixed(n)));

/** 命令模版里能用的变量。dir 是仓库相对路径（正斜杠），命令都在仓库根目录执行。 */
export function filmVars({ dir, name, dur, fps, width, height }) {
  const frames = Math.round(dur * fps);
  return {
    dir, name, dur: String(dur), fps: String(fps), width: String(width), height: String(height), size: `${width}x${height}`,
    mid: round(dur / 2, 3), last: round(Math.max(0, dur - 1 / fps), 3),
    midFrame: String(Math.floor(frames / 2)), lastFrame: String(Math.max(0, frames - 1)),
  };
}

/** 把步骤里的 {变量} 换成实际值；不认识的变量原样保留（校验阶段已经拦下）。 */
export function expandSteps(steps, vars) {
  const sub = s => String(s).replace(/\{([A-Za-z]+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  return (steps || []).map(s => ({
    stage: s.stage,
    title: sub(s.title),
    argv: s.run.map(sub),
    env: Object.entries(s.env || {}).map(([name, v]) => ({ name, describe: v.describe, default: v.default ?? null, required: !!v.required })),
    requires: s.requires || [],
    output: s.output ? sub(s.output) : null,
  }));
}

function quote(arg, platform) {
  if (/^[A-Za-z0-9_./:=,@%+-]+$/.test(arg)) return arg;
  return platform === 'win32' ? `'${arg.replace(/'/g, "''")}'` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** 给人看的一行命令，以及要先设的环境变量说明。 */
export function formatStep(step, { platform = process.platform } = {}) {
  const command = step.argv.map(a => quote(a, platform)).join(' ');
  const notes = [];
  for (const e of step.env) {
    const set = platform === 'win32' ? `$env:${e.name} = '<值>'` : `export ${e.name}=<值>`;
    const tag = e.required ? '必填' : `可选${e.default ? `，不设时用 ${e.default}` : ''}`;
    notes.push(`环境变量 ${e.name}（${tag}）：${e.describe}。写法：${set}`);
  }
  if (platform === 'win32' && step.argv[0] === 'sh') notes.push('这一步要 POSIX sh：Windows 上在 Git Bash 里执行（出片可改用不依赖 sh 的 beiming film build）');
  return { command, notes };
}
