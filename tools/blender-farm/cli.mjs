#!/usr/bin/env node
// 北冥仓库 · 路径 D 跨机异构 Blender 5.2.3 Cycles 联渲编排器（工单 #405）：按节点权重切帧派发、校验无闪跳硬契约、统一 GPU OIDN 回收后核验跨端接缝。
//   node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet <fleet.json> [--check-guards] [--overlap 0] [--scene-script <路径> --out-dir <目录>] [--json]
//   node tools/blender-farm/cli.mjs validate-contract --config <contract.json> [--json]
//   node tools/blender-farm/cli.mjs check-seams --frames-dir <目录> --manifest <清单.json> [--blender <路径>] [--json]
// 参数解析、--help、--json 信封与退出码都用命令约定库 core/foundation/cli.mjs（docs/CLI.md）：
//   退出码：0 成功 · 1 运行失败（Blender 降噪失败）· 2 用法错误 · 3 缺环境（起不了 Blender、缺 PNG 预览）· 4 契约不通过（硬契约违约、跨端接缝闪跳、缺帧）
//          · 5 全部节点都在忙（busy.fleet-empty）· 124 Blender 超时 · 130 / 143 中断
//   --json：stdout 只输出一个对象 { schemaVersion, ok, exitCode, command, error, outputs[], runJson, warnings[], data }，日志走 stderr；
//          路径只写仓库相对路径，仓库外的文件只写文件名（主机名、账号、盘符只存在仓库外的节点清单里，输出里只带节点 id）。
// 这里只做规划、校验与核验，不自己连远端：派发用 tools/remote（把 plan 给出的命令交给对应节点），回收后把 EXR 集结到一个目录再跑 check-seams。
// 说明：tools/blender-farm/README.md。
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, defineCommand, isMain, repoRel, runCli, sha256, suggest } from '../../core/foundation/cli.mjs';
import { decodePng } from '../../core/foundation/png.mjs';
import { killAll, run, which } from '../env/lib/proc.mjs';
import {
  backendOf, buildRemoteBlenderCommand, estimatePlan, evaluateSeamReport, fleetFile, judgeSeam, missingFrames,
  neighborBaseline, nodeIdOf, noPythonDrivers, normalizeFleet, planWeightedShards, runNodeGuard, seamBoundaries, seamMetrics, sortFrames, validateCyclesContract,
} from './plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DENOISE_SCRIPT = path.join(ROOT, 'tools', 'blender-farm', 'oidn_denoise.py');
const MAC_BLENDER = '/Applications/Blender.app/Contents/MacOS/Blender';

const EXIT_CODES = {
  0: '成功', 1: '运行失败（Blender 降噪失败）', 2: '用法错误（帧区间、节点清单、参数）', 3: '缺环境（起不了 Blender、缺 PNG 预览）',
  4: '契约不通过（Cycles 硬契约违约、跨端接缝闪跳、缺帧）', 5: '全部节点都在忙（busy.fleet-empty）', 124: 'Blender 超时',
  130: '收到 SIGINT，已清理', 143: '收到 SIGTERM，已清理',
};

const TOP_DESCRIPTION = [
  '路径 D 跨机异构联渲（OptiX + AMD HIP-RT → 统一 NVIDIA GPU OIDN）：工作节点只出 16-bit ZIP 多层 EXR（不做降噪），',
  '回收到一台 NVIDIA GPU 机器上用 Blender 5.2.3 合成器 Denoise（HDR、Accurate）统一降噪，再核验跨端接缝有没有闪跳。',
  '  plan --from <起> --to <止> --fleet <fleet.json>          按权重切连续分片（无漏帧无错序），预估各节点负载与墙钟；--check-guards 跑门禁、忙节点跳过后重排',
  '  validate-contract --config <contract.json>              Cycles 异构无闪跳硬契约校验（违约退出 4，不开渲）',
  '  check-seams --frames-dir <目录> --manifest <清单.json>   跨端接缝核验：纯 Node 读 PNG 预览；--blender <路径> 时跑 oidn_denoise.py 统一降噪并核验',
  '',
  '节点清单放仓库外（$XDG_CONFIG_HOME/beiming/blender-farm.json，或 --fleet 指定）；主机名、账号、盘符、密码一律不进仓库，本命令的输出里也不带。',
  '每个子命令都有 --help；--json 时 stdout 只有一个 JSON 对象。说明：tools/blender-farm/README.md；命令约定：docs/CLI.md。',
];

// ───────────────────────── 共用 ─────────────────────────

/** 输出里的路径：仓库内写相对仓库根的路径（/ 分隔），仓库外只写文件名（节点清单默认在 ~/.config 下，不把本机路径写进输出）。 */
const shown = p => {
  const r = repoRel(ROOT, p);
  return r === '.' ? r : (r.startsWith('/') || /^[A-Za-z]:/.test(r) ? path.basename(r) : r);
};

function readJson(file, code, label, hint) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    throw new CliError(`usage.${code}`, `读不了${label} ${shown(file)}：${e.code ?? e.message}`, { hint: hint ?? `检查路径；${label}放仓库外时用完整路径` });
  }
  try { return JSON.parse(text); } catch (e) {
    throw new CliError(`usage.${code}`, `${label} ${shown(file)} 不是合法 JSON：${e.message}`, { hint: 'JSON 不允许注释与尾逗号；格式见 tools/blender-farm/README.md' });
  }
}

/** Blender 5.2.3 可执行文件：--blender（路径或 PATH 里的名字）> BEIMING_BLENDER > macOS 默认 App > PATH 里的 blender（D15 的解析顺序）。 */
export function resolveBlender(explicit, env = process.env) {
  if (explicit) return path.isAbsolute(explicit) || explicit.includes(path.sep) ? path.resolve(explicit) : (which(explicit, { env }) ?? explicit);
  const fromEnv = String(env.BEIMING_BLENDER ?? '').trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'darwin' && existsSync(MAC_BLENDER)) return MAC_BLENDER;
  return which('blender', { env });
}

const fmtSec = s => (s === null ? '预估 未知（缺实测 spf / fps）' : `预估 ${s.toFixed(2)} s`);

// ───────────────────────── plan ─────────────────────────

function readText(file, code) {
  try { return readFileSync(file, 'utf8'); } catch (e) {
    throw new CliError(`usage.${code}`, `读不了场景脚本源码 ${shown(file)}：${e.code ?? e.message}`, { hint: '--scene-source 给控制机上能读到的 .py 路径' });
  }
}

const planCommand = defineCommand({
  name: 'blender-farm plan',
  summary: '按节点权重把 [from, to) 切成连续分片（无漏帧无错序）；门禁拦截的忙节点跳过后用剩余节点重排，给出各节点负载与墙钟预估',
  usage: ['node tools/blender-farm/cli.mjs plan --from <起> --to <止> --fleet <fleet.json> [选项]'],
  description: [
    '分片按清单里的节点次序首尾相接：权重 = weight（相对倍率）> fps（实测帧/秒）> 1 / spf（实测秒/帧）> 均分，最大余数法取整。',
    '--check-guards：先在控制机本地跑每个节点的 guard 命令（清单里按节点配置，例如查 GPU 占用），退出码非零、超时或起不来的节点判忙，',
    '不派发，并用剩余节点重新切分；全部节点都忙时退出 5（busy.fleet-empty）。enabled: false 的节点不参与。',
    '--scene-script + --out-dir：给每片附上在该节点上执行的 Blender 命令（Windows 走 PowerShell -EncodedCommand，Linux / macOS 加 nice / ionice）。',
  ],
  options: {
    from: { type: 'integer', arg: '<帧>', describe: '起始帧（含）', min: 0 },
    to: { type: 'integer', arg: '<帧>', describe: '结束帧（不含）', min: 1 },
    fleet: { type: 'string', arg: '<fleet.json>', describe: '节点清单（放仓库外）；不给时用 $XDG_CONFIG_HOME/beiming/blender-farm.json' },
    overlap: { type: 'integer', arg: '<帧数>', describe: '每个交界多渲染的校准帧数（前一片向后延伸）', min: 0, default: 0 },
    'check-guards': { type: 'boolean', describe: '先跑各节点的门禁命令，忙节点跳过并重排' },
    'guard-timeout': { type: 'integer', arg: '<毫秒>', describe: '门禁超时，超时判忙', min: 0, default: 30_000 },
    'scene-script': { type: 'string', arg: '<路径>', describe: '节点上的场景脚本（.py）或 .blend 文件；给了就给每片附上执行命令' },
    'scene-source': { type: 'string', arg: '<本地 .py>', describe: '场景脚本的本地副本：给了就先查 Python Driver 注入（no_python_drivers_ok），有则不开渲' },
    'out-dir': { type: 'string', arg: '<目录>', describe: '节点上的输出目录（也可写在清单的 defaults.outDir 或 node.outDir）' },
    'extra-arg': { type: 'list', arg: '<参数>', describe: '追加到 Blender 命令 `--` 之后的参数，可重复；以 - 开头的写成 --extra-arg=--samples' },
    profile: { type: 'string', arg: '<模式>', choices: ['heterogeneous', 'streaming'], default: 'heterogeneous',
      describe: '模式：heterogeneous（默认）或 streaming' },
  },
  examples: [
    'node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --json',
    'node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --check-guards --overlap 2',
    'node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --scene-script /srv/scene.py --out-dir /srv/out --extra-arg=--samples --extra-arg=256',
  ],
  exitCodes: EXIT_CODES,
  async run(ctx) {
    const o = ctx.opts;
    const missing = [!Number.isInteger(o.from) && '--from <帧>', !Number.isInteger(o.to) && '--to <帧>'].filter(Boolean).join(' 与 ');
    if (missing) throw new CliError('usage.missing-value', `缺少 ${missing}`, { hint: '例：node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json' });
    const file = o.fleet ? path.resolve(o.fleet) : fleetFile(ctx.env);
    const fleet = normalizeFleet(readJson(file, 'bad-fleet', '节点清单'), { file: shown(file) });
    const enabled = fleet.nodes.filter(n => n.enabled !== false);
    const disabled = fleet.nodes.filter(n => n.enabled === false).map(nodeIdOf);
    if (!enabled.length) planWeightedShards({ from: o.from, to: o.to, nodes: enabled, overlap: o.overlap });   // 只为抛出统一的 usage.no-nodes

    let guards = [], active = enabled;
    if (o['check-guards']) {
      guards = await Promise.all(enabled.map(n => runNodeGuard(n, { timeoutMs: o['guard-timeout'], env: ctx.env })));
      const why = { 'guard-exit': g => `门禁退出码 ${g.exitCode}`, 'guard-timeout': () => '门禁超时', 'guard-error': g => `门禁起不来（${g.error}）` };
      for (const g of guards) {
        if (g.status === 'idle') continue;
        const code = g.reason === 'guard-error' ? 'env.guard' : 'busy.node';
        ctx.warn(code, `节点 ${g.nodeId} 判忙（${why[g.reason](g)}），不派发，用剩余节点重排`, g.reason === 'guard-error' ? '修清单里该节点的 guard，或临时 enabled: false' : '等它空下来再规划，或先 --overlap 做跨端校准');
      }
      active = enabled.filter(n => guards.find(g => g.nodeId === nodeIdOf(n))?.status === 'idle');
      if (!active.length) {
        throw new CliError('busy.fleet-empty', `全部 ${enabled.length} 个启用节点都在忙（门禁未通过），没有可派发的节点`, {
          hint: '等节点空下来再规划；门禁命令本身起不来（env.guard）时先修清单里的 guard',
          data: { fleetFile: shown(file), from: o.from, to: o.to, guards: guards.map(({ nodeId, status, reason, exitCode, ms }) => ({ nodeId, status, reason, exitCode, ms })) },
        });
      }
    }

    const effectiveOverlap = o.profile === 'streaming'
      ? (await import('./stream-profile.mjs')).resolveStreamOverlap(active, o.overlap)
      : o.overlap;
    const shards = planWeightedShards({ from: o.from, to: o.to, nodes: active, overlap: effectiveOverlap });
    const estimate = estimatePlan(shards, active);
    const byId = new Map(fleet.nodes.map(n => [nodeIdOf(n), n]));
    let noPythonDriversOk = null;
    if (o['scene-source']) {
      // 派发前在控制机查脚本源码：--disable-autoexec 管不到 --python 脚本自己挂的驱动
      const srcFile = path.resolve(o['scene-source']);
      const r = noPythonDrivers(readText(srcFile, 'bad-scene-source'), { file: shown(srcFile) });
      noPythonDriversOk = r.ok;
      ctx.out(`no_python_drivers_ok：${shown(srcFile)} 没有 Python Driver 注入`);
    }
    if (o['scene-script']) {
      for (const s of shards) {
        const node = byId.get(s.nodeId);
        const outDir = o['out-dir'] ?? node.outDir;
        if (!outDir) throw new CliError('usage.bad-out-dir', `节点 ${s.nodeId} 没有输出目录`, { hint: '加 --out-dir <目录>，或在清单的 defaults.outDir / node.outDir 里写节点上的路径' });
        const cmd = buildRemoteBlenderCommand({ node, sceneScript: o['scene-script'], startFrame: s.from, endFrame: s.to, outDir, extraArgs: o['extra-arg'] });
        s.os = cmd.os; s.command = cmd.command; s.priority = cmd.priority ?? null;
      }
    }
    const skipped = guards.filter(g => g.status !== 'idle').map(g => ({ nodeId: g.nodeId, status: g.status, reason: g.reason, exitCode: g.exitCode }));

    const skippedIds = new Set(skipped.map(s => s.nodeId));
    ctx.out(`节点清单 ${shown(file)}：${fleet.nodes.length} 个节点，启用 ${enabled.length}${disabled.length ? `，停用 ${disabled.length}` : ''}${skipped.length ? `，忙 ${skipped.length}（${[...skippedIds].join('、')}）` : ''}`);
    ctx.out(`分片 [${o.from}, ${o.to})，overlap ${effectiveOverlap}：`);
    for (const s of shards) ctx.out(`  ${s.nodeId.padEnd(16)} ${s.backend.padEnd(8)} [${String(s.from).padStart(5)}, ${String(s.to).padEnd(5)})  ${String(s.frames).padStart(4)} 帧${s.overlap ? `（含校准 ${s.overlap}）` : ''}   ${fmtSec(estimate.perNode.find(p => p.nodeId === s.nodeId).seconds)}`);
    if (o['scene-script']) { ctx.out('执行命令：'); for (const s of shards) ctx.out(`  ${s.nodeId}（${s.os}）：${s.command}`); }
    ctx.out(estimate.wallClockSeconds === null
      ? '墙钟预估：未知（有节点没写实测 spf / fps，各节点并行渲，墙钟取最慢的节点）'
      : `墙钟预估 ${estimate.wallClockSeconds.toFixed(2)} s（瓶颈 ${estimate.bottleneckNodeId}；各节点并行，不含传输与回收集结）`);
    if (estimate.idle.length) ctx.out(`空闲：${estimate.idle.map(n => n.nodeId).join('、')}（帧数不够，没分到）`);
    return {
      data: {
        fleetFile: shown(file), from: o.from, to: o.to, overlap: effectiveOverlap, checkGuards: o['check-guards'], noPythonDriversOk,
        nodes: { enabled: enabled.map(nodeIdOf), disabled, skipped },
        shards, estimate,
        guards: guards.map(({ nodeId, status, reason, exitCode, ms }) => ({ nodeId, status, reason, exitCode, ms })),
      },
    };
  },
});

// ───────────────────────── validate-contract ─────────────────────────

const validateCommand = defineCommand({
  name: 'blender-farm validate-contract',
  summary: 'Cycles 异构无闪跳硬契约校验：关自适应采样、不做本地降噪、16-bit ZIP 多层 EXR、存降噪辅助层；违约退出 4，不要开渲',
  usage: ['node tools/blender-farm/cli.mjs validate-contract --config <contract.json>'],
  description: [
    'config 是契约对象，或带 contract 段的对象：',
    '  { "adaptiveSampling": false, "localDenoise": false, "exrFormat": "OPEN_EXR_MULTILAYER", … }  ← 完整示例见 README「硬契约」',
    '六项硬契约缺一不可；seed（≥ 0 的整数）与 useAnimatedSeed（true）写了才核对，建议写全。任何一项违约抛 contract.cycles-heterogeneous（退出码 4），data.violations 列出全部违约项。',
  ],
  options: {
    config: { type: 'string', arg: '<contract.json>', describe: '契约 JSON 文件' },
    profile: { type: 'string', arg: '<模式>', choices: ['heterogeneous', 'streaming'], default: 'heterogeneous',
      describe: '模式：heterogeneous（默认）或 streaming' },
  },
  examples: ['node tools/blender-farm/cli.mjs validate-contract --config films/<名字>/farm/contract.json --json'],
  exitCodes: EXIT_CODES,
  async run(ctx) {
    if (!ctx.opts.config) throw new CliError('usage.missing-value', '缺少 --config <contract.json>', { hint: '例：node tools/blender-farm/cli.mjs validate-contract --config films/<名字>/farm/contract.json' });
    const file = path.resolve(ctx.opts.config);
    const json = readJson(file, 'bad-contract', '契约文件', '照 tools/blender-farm/README.md「硬契约」写一份 JSON');
    const raw = json && typeof json === 'object' && json.contract && typeof json.contract === 'object' && !Array.isArray(json.contract) ? json.contract : json;
    if (ctx.opts.profile === 'streaming') {
      const { validateStreamingProfile } = await import('./stream-profile.mjs');
      const { profile } = validateStreamingProfile(raw);
      ctx.out(`流式配置通过：${profile.exrCodec} / ${profile.denoiser} / float32=${profile.ocioFloat32}`);
      return { data: { config: shown(file), ok: true, profile: 'streaming', contract: profile } };
    }
    const c = validateCyclesContract(raw).contract;
    const extra = [];
    if ('seed' in c) extra.push(`seed=${c.seed}`);
    if ('useAnimatedSeed' in c) extra.push(`useAnimatedSeed=${c.useAnimatedSeed}`);
    ctx.out(`Cycles 异构联渲硬契约通过：adaptiveSampling=${c.adaptiveSampling} localDenoise=${c.localDenoise} exrFormat=${c.exrFormat} colorDepth=${c.colorDepth} exrCodec=${c.exrCodec} denoisingPasses=${c.denoisingPasses}${extra.length ? `（${extra.join('，')}）` : ''}`);
    return { data: { config: shown(file), ok: true, contract: c } };
  },
});

// ───────────────────────── check-seams ─────────────────────────

const checkSeamsCommand = defineCommand({
  name: 'blender-farm check-seams',
  summary: '跨端接缝核验：相邻帧分属不同节点 / 后端的交界算 meanAbs、p999、ge15、邻域中位基准与跳变比，闪跳（或缺帧）退出 4',
  usage: ['node tools/blender-farm/cli.mjs check-seams --frames-dir <目录> --manifest <清单.json> [选项]'],
  description: [
    '清单 { frames: [{ frame, nodeId, backend, file, preview }], overlap?: [{ frame, renders: [...] }] }；相对路径以清单所在目录为基（建议把清单放进 --frames-dir）。',
    '默认纯 Node：读每帧的 preview PNG（8 位预览）算指标，不需要 Blender；--blender（或 BEIMING_BLENDER）时改跑 tools/blender-farm/oidn_denoise.py：',
    '在 Blender 5.2.3 里用合成器 Denoise（HDR、Accurate、GPU）统一降噪，写 denoised/<帧>.exr + PNG 预览，再核验接缝。',
    '判定：接缝 meanAbs / 邻域中位 > --max-seam-ratio（2.5）且 ge15 比邻域基准多出 > --max-ge15-delta（0.5）个百分点才算闪跳；旁边没有同节点相邻帧时记 inconclusive，不算通过。',
    '报告写到 --report（默认 <frames-dir>/seam-report.json）；--evaluate 只评判已有报告。',
  ],
  options: {
    'frames-dir': { type: 'string', arg: '<目录>', describe: '回收目录：报告默认写到这里，用 Blender 时也是 --out-dir' },
    manifest: { type: 'string', arg: '<清单.json>', describe: '帧清单（schema 见 README）；相对路径以它所在目录为基' },
    report: { type: 'string', arg: '<json>', describe: '接缝报告写到哪（默认 <frames-dir>/seam-report.json）' },
    evaluate: { type: 'boolean', describe: '不重新计算，只评判 --report 指向的已有报告' },
    blender: { type: 'string', arg: '<路径>', describe: 'Blender 5.2.3 可执行文件（或 PATH 里的名字）：给了就用它跑 oidn_denoise.py；不给走纯 Node' },
    'view-transform': { type: 'string', arg: '<名>', describe: 'PNG 预览的视图变换（Blender 路径）', default: 'AgX' },
    look: { type: 'string', arg: '<名>', describe: 'PNG 预览的 look', default: 'None' },
    exposure: { type: 'number', arg: '<档>', describe: 'PNG 预览的曝光', default: 0 },
    'max-seam-ratio': { type: 'number', arg: '<倍>', describe: '接缝跳变比上限（默认 2.5；--evaluate 不传时沿用报告内阈值）', min: 0 },
    'max-ge15-delta': { type: 'number', arg: '<百分点>', describe: '接缝 ge15 比邻域基准多出的百分点上限（默认 0.5；--evaluate 不传时沿用报告内阈值）' },
    timeout: { type: 'integer', arg: '<毫秒>', describe: 'Blender 的超时，0 为不限', min: 0, default: 0 },
  },
  examples: [
    'node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json --json',
    'node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json --blender /opt/blender/blender',
    'node tools/blender-farm/cli.mjs check-seams --frames-dir out --report out/seam-report.json --evaluate',
  ],
  exitCodes: EXIT_CODES,
  async run(ctx) {
    const o = ctx.opts;
    if (!o.evaluate && (!o['frames-dir'] || !o.manifest)) {
      const missing = [!o['frames-dir'] && '--frames-dir <目录>', !o.manifest && '--manifest <清单.json>'].filter(Boolean).join(' 与 ');
      throw new CliError('usage.missing-value', `缺少 ${missing}`, { hint: o.evaluate ? null : `例：node tools/blender-farm/cli.mjs check-seams --frames-dir films/<名字>/out/farm --manifest films/<名字>/out/farm/manifest.json` });
    }
    const framesDir = o['frames-dir'] ? path.resolve(o['frames-dir']) : null;
    const manifestPath = o.manifest ? path.resolve(o.manifest) : null;
    const reportPath = o.report ? path.resolve(o.report) : framesDir && path.join(framesDir, 'seam-report.json');
    if (!reportPath) throw new CliError('usage.missing-value', '--evaluate 要知道报告在哪：给 --report <json> 或 --frames-dir <目录>', { hint: '例：… check-seams --frames-dir out/farm --evaluate' });
    if (o.evaluate) {
      const report = readJson(reportPath, 'bad-seam-report', '接缝报告', '先跑一次 check-seams（或 oidn_denoise.py --seam-report）生成报告');
      const overrides = {};
      if (o['max-seam-ratio'] !== undefined) overrides.maxSeamRatio = o['max-seam-ratio'];
      if (o['max-ge15-delta'] !== undefined) overrides.maxGe15Delta = o['max-ge15-delta'];
      return finishSeams(ctx, report, { thresholds: overrides, source: 'evaluated', reportPath, write: false });
    }
    const thresholds = { maxSeamRatio: o['max-seam-ratio'] ?? 2.5, maxGe15Delta: o['max-ge15-delta'] ?? 0.5 };

    let report;
    if (o.blender || String(ctx.env.BEIMING_BLENDER ?? '').trim()) {
      report = await runBlender(ctx, { blender: o.blender, manifestPath, framesDir, reportPath, thresholds, o });
    } else {
      report = nodeSeamReport(ctx, { manifestPath, thresholds });
    }
    return finishSeams(ctx, report, { thresholds, source: report.source, reportPath, write: true });
  },
});

/** 纯 Node 路径解码预览的 LRU 缓存上限（足以覆盖单条接缝与两侧邻域窗口，防止长片全量驻留 OOM）。 */
export const PREVIEW_CACHE_LIMIT = 16;

/** 纯 Node 路径：读清单里的 preview PNG 算接缝与重叠校准指标；没有预览的帧报 env.preview-missing。 */
function nodeSeamReport(ctx, { manifestPath, thresholds }) {
  const manifest = readManifest(manifestPath);
  const base = path.dirname(manifestPath);
  const frames = sortFrames(manifest.frames).map(f => ({ ...f, nodeId: nodeIdOf(f) || '(未登记)', backend: backendOf(f) }));
  const resolvePreview = (f, what = ' PNG 预览') => {
    if (typeof f.preview !== 'string' || !f.preview) {
      throw new CliError('env.preview-missing', `第 ${f.frame} 帧（${f.nodeId}）没有${what}（preview）`, {
        hint: '装了 Blender 5.2.3 就加 --blender <路径>（或设 BEIMING_BLENDER），由 oidn_denoise.py 统一降噪并生成预览；否则在清单里给每帧写 preview',
        data: { frame: f.frame },
      });
    }
    return path.resolve(base, f.preview);
  };
  const decodePreview = (f, abs) => {
    try { return decodePng(readFileSync(abs)); } catch (e) {
      throw new CliError('env.preview-unreadable', `读不了第 ${f.frame} 帧的预览 ${shown(abs)}：${e.message}`, { hint: '预览要是 8 位非隔行 PNG（oidn_denoise.py 写的就是）' });
    }
  };
  // 全量校验阶段不把解码后的 RGBA 像素驻留缓存，校验完即释放，避免长片 OOM
  const validated = new Set();
  const validate = (f, what = ' PNG 预览') => {
    const abs = resolvePreview(f, what);
    if (validated.has(abs)) return;
    decodePreview(f, abs);
    validated.add(abs);
  };
  const overlapEntries = (Array.isArray(manifest.overlap) ? manifest.overlap : []).map(entry => ({
    frame: entry.frame,
    renders: (Array.isArray(entry?.renders) ? entry.renders : []).map(r => ({ ...r, frame: entry.frame, nodeId: nodeIdOf(r) || '(未登记)', backend: backendOf(r) })),
  }));
  for (const f of frames) validate(f);
  for (const entry of overlapEntries) {
    for (const r of entry.renders) validate(r, '重叠校准帧的 PNG 预览');
  }

  // 比对阶段使用有界 LRU 缓存（最多保留 PREVIEW_CACHE_LIMIT 张解码图）
  const cache = new Map();
  const load = (f, what = ' PNG 预览') => {
    const abs = resolvePreview(f, what);
    if (cache.has(abs)) {
      const hit = cache.get(abs);
      cache.delete(abs);
      cache.set(abs, hit);
      return hit;
    }
    const img = decodePreview(f, abs);
    cache.set(abs, img);
    if (cache.size > PREVIEW_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    return img;
  };
  const metricsOf = (a, b) => seamMetrics(load(a), load(b));
  const byFrame = new Map(frames.map(f => [f.frame, f]));

  const seams = seamBoundaries(frames).map(seam => {
    const a = byFrame.get(seam.frame), b = byFrame.get(seam.next);
    const metrics = seamMetrics(load(a), load(b));
    const baseline = neighborBaseline(frames, seam, metricsOf);
    return { ...seam, ...metrics, ...baseline, ...judgeSeam({ ...metrics, ...baseline }, thresholds) };
  });
  const overlap = overlapEntries.map(entry => {
    const { renders } = entry;
    const pairs = [];
    for (let i = 1; i < renders.length; i++) {
      const m = seamMetrics(load(renders[i - 1], '重叠校准帧的 PNG 预览'), load(renders[i], '重叠校准帧的 PNG 预览'));
      pairs.push({ left: { nodeId: renders[i - 1].nodeId, backend: renders[i - 1].backend }, right: { nodeId: renders[i].nodeId, backend: renders[i].backend }, ...m });
    }
    return { frame: entry.frame, pairs };
  });
  return { schemaVersion: 1, ok: true, source: 'node', thresholds, frames: frames.length, seams, overlap, missingFrames: missingFrames(frames), errors: [] };
}

function readManifest(manifestPath) {
  const manifest = readJson(manifestPath, 'bad-manifest', '帧清单', '清单格式：{ "schemaVersion": 1, "frames": [{ "frame": 0, "nodeId": "node-a", "backend": "OPTIX", "file": "raw/f0000.exr", "preview": "denoised/f0000.png" }] }');
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.frames)) throw new CliError('usage.bad-manifest', '帧清单要是有 frames 数组的对象', { hint: '格式见 tools/blender-farm/README.md「帧清单」' });
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1) throw new CliError('usage.bad-manifest', `清单 schemaVersion 不认识：${manifest.schemaVersion}`, { hint: '这里只认 1' });
  return manifest;
}

/** Blender 路径：起 oidn_denoise.py（统一 GPU OIDN 降噪 + 接缝核验），读它写出的报告。 */
async function runBlender(ctx, { blender, manifestPath, framesDir, reportPath, thresholds, o }) {
  const bin = resolveBlender(blender, ctx.env);
  if (!bin || !existsSync(bin)) {
    throw new CliError('env.blender-missing', `找不到 Blender 5.2.3${blender ? `（--blender ${blender}）` : ctx.env.BEIMING_BLENDER ? '（BEIMING_BLENDER 指向的路径不存在）' : ''}`, {
      hint: '装 Blender 5.2.3 LTS（版本锁见 tools/env/spec.json），或 --blender 指向可执行文件；不装就去掉 --blender 走纯 Node（读 preview PNG）',
    });
  }
  ctx.onCleanup(() => killAll());
  ctx.log.info(`用 Blender 降噪并核验：${path.basename(bin)} → ${shown(reportPath)}`);
  // 先写到临时文件、成功后再换名：Blender 中途挂掉时不会把上一次的旧报告当成这次的结果
  const tmpReport = `${reportPath}.${process.pid}.tmp`;
  rmSync(tmpReport, { force: true });
  const r = await run(bin, ['-b', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1', '--python', DENOISE_SCRIPT, '--',
    '--manifest', manifestPath, '--out-dir', framesDir, '--seam-report', tmpReport,
    '--view-transform', o['view-transform'], '--look', o.look, '--exposure', String(o.exposure),
    '--max-seam-ratio', String(thresholds.maxSeamRatio), '--max-ge15-delta', String(thresholds.maxGe15Delta)],
  { env: ctx.env, timeout: o.timeout || 0, group: true, tee: !ctx.quiet });
  if (r.error) throw new CliError('env.blender-missing', `起不了 Blender（${r.error.code ?? r.error.message}）`, { hint: '--blender 指向 Blender 主可执行文件；Windows 上给 blender.exe 的完整路径' });
  if (r.timedOut) { rmSync(tmpReport, { force: true }); throw new CliError('timeout.denoise', `Blender 降噪超过 ${o.timeout} ms，已结束`, { hint: '加 --timeout <毫秒>，或把清单拆小分批跑' }); }
  if (!existsSync(tmpReport)) {
    throw new CliError(r.code === 3 ? 'env.blender-input' : 'failure.denoise', `Blender 退出码 ${r.code}，没有写出接缝报告`, {
      hint: r.code === 3 ? '脚本判定缺输入（清单、EXR 路径）或不在 Blender 里运行：看上面的输出' : '--python-exit-code 1 表示脚本异常：看上面的 Blender 输出（插口名、EXR 缺层）',
      data: { exitCode: r.code, tail: r.tail.slice(-8) },
    });
  }
  let report;
  try { report = readJson(tmpReport, 'bad-seam-report', '接缝报告'); } catch (e) { rmSync(tmpReport, { force: true }); throw e; }
  mkdirSync(path.dirname(reportPath), { recursive: true });
  renameSync(tmpReport, reportPath);
  return { ...report, source: 'blender', blenderExitCode: r.code };
}

/** 评判一份报告（纯 Node / Blender / --evaluate 三条路共用）：写报告、打印、决定退出码。 */
function finishSeams(ctx, report, { thresholds, source, reportPath, write }) {
  const verdict = evaluateSeamReport(report, thresholds);
  const gaps = Array.isArray(report.missingFrames) ? report.missingFrames : [];
  const errors = Array.isArray(report.errors) ? report.errors : [];
  report.seams = verdict.seams;
  report.thresholds = verdict.thresholds;
  report.ok = verdict.ok && !gaps.length && !errors.length;
  report.summary = { ...(report.summary ?? {}), frames: report.frames ?? report.summary?.frames ?? null, seams: verdict.checked, seamsFailed: verdict.failures.length,
    seamsInconclusive: verdict.inconclusive.length, missingFrames: gaps.reduce((n, g) => n + (g[1] - g[0] + 1), 0), errors: errors.length };
  report.source = source;
  if (write) {
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  }
  for (const e of errors) ctx.warn('failure.denoise', `第 ${e.frame} 帧（${e.nodeId ?? '?'}）降噪失败：${e.message}`, '看上面的 Blender 输出；修好后重跑');
  const src = { node: '纯 Node，读 PNG 预览', blender: 'Blender 5.2.3 统一 GPU OIDN 降噪后核验', evaluated: '评判已有报告' }[source] ?? source;
  ctx.out(`跨端接缝核验（${src}）：${report.summary.frames ?? '?'} 帧，接缝 ${verdict.checked} 处，闪跳 ${verdict.failures.length} 处，无法判定 ${verdict.inconclusive.length} 处，缺帧 ${report.summary.missingFrames} 个`);
  for (const s of report.seams) {
    ctx.out(`  f${s.frame}→f${s.next}  ${s.left.nodeId}(${s.left.backend}) → ${s.right.nodeId}(${s.right.backend})   meanAbs ${s.meanAbs}  邻域中位 ${s.neighborMedian ?? '—'}  跳变比 ${s.seamRatio ?? '—'}  ge15 ${s.ge15Pct}%（Δ ${s.ge15Delta ?? '—'} pp）  ${{ pass: '通过', fail: '闪跳', inconclusive: '无法判定' }[s.status ?? 'inconclusive']}${s.ratioOnly ? '（跳变比超阈值但 ge15 未超：整幅亮度偏移一类，建议人看）' : ''}`);
  }
  for (const o of report.overlap ?? []) for (const p of o.pairs ?? []) ctx.out(`  重叠校准 f${o.frame}  ${p.left.nodeId}(${p.left.backend}) ↔ ${p.right.nodeId}(${p.right.backend})   PSNR ${p.psnrDb ?? '∞'} dB  meanAbs ${p.meanAbs}  ge15 ${p.ge15Pct}%  le2 ${p.le2Pct}%`);
  const th = verdict.thresholds;
  ctx.out(`阈值：跳变比 ≤ ${th.maxSeamRatio} 且 ge15 增量 ≤ ${th.maxGe15Delta} 个百分点；报告 ${shown(reportPath)}`);
  const outputs = [{ path: shown(reportPath), sha256: sha256(readFileSync(reportPath)), kind: 'seam-report' }];
  if (report.ok) { ctx.out('结果：通过'); return { data: { report: shown(reportPath), ...report }, outputs }; }
  const parts = [];
  if (verdict.failures.length) parts.push(`跨端接缝闪跳 ${verdict.failures.length} 处：${verdict.failures.map(s => `f${s.frame}→f${s.next}（${s.left.nodeId}/${s.left.backend} → ${s.right.nodeId}/${s.right.backend}，跳变比 ${s.seamRatio}）`).join('；')}`);
  if (gaps.length) parts.push(`缺帧 ${gaps.map(g => (g[0] === g[1] ? `f${g[0]}` : `f${g[0]}–f${g[1]}`)).join('、')}`);
  if (errors.length) parts.push(`${errors.length} 帧降噪失败`);
  if (!parts.length) parts.push(`有 ${verdict.inconclusive.length} 处接缝旁没有同节点相邻帧，算不出基准（inconclusive 不算通过）`);
  const code = errors.length ? 'failure.denoise' : verdict.failures.length ? 'contract.seam-flicker' : gaps.length ? 'contract.frames-missing' : 'contract.seam-inconclusive';
  const hints = {
    'failure.denoise': '看上面的 Blender 输出（插口名、EXR 缺层）；修好后重跑',
    'contract.seam-flicker': '先用 validate-contract 核对各节点的 Cycles 设置（自适应采样、本地降噪、种子），再对比两端同一帧的 overlap 校准 PSNR',
    'contract.frames-missing': '按清单补渲缺的帧并回收，再核验',
    'contract.seam-inconclusive': '接缝旁边要有同节点的相邻帧才算得出基准：每片至少 3 帧，或规划时留 --overlap 校准帧',
  };
  ctx.out(`结果：不通过（${parts.join('；')}）`);
  return { exitCode: errors.length ? EXIT.FAILURE : EXIT.CONTRACT, error: new CliError(code, parts.join('；'), { hint: hints[code], data: { report: shown(reportPath) } }), data: { report: shown(reportPath), ...report }, outputs };
}

// ───────────────────────── 入口 ─────────────────────────

const SUBCOMMANDS = { plan: planCommand, 'validate-contract': validateCommand, 'check-seams': checkSeamsCommand };

const topCommand = defineCommand({
  name: 'blender-farm',
  summary: '路径 D 跨机异构 Blender 5.2.3 Cycles 联渲编排器：按权重切帧派发、校验无闪跳硬契约、统一 GPU OIDN 回收后核验跨端接缝',
  usage: ['node tools/blender-farm/cli.mjs <子命令> [参数]', 'node tools/blender-farm/cli.mjs <子命令> --help'],
  description: TOP_DESCRIPTION,
  positionals: [
    { name: 'subcommand', label: '<子命令>', describe: `${Object.keys(SUBCOMMANDS).join(' / ')}`, required: true },
    { name: 'rest', label: '[参数…]', describe: '子命令自己的参数（见 <子命令> --help）', variadic: true, required: false },
  ],
  examples: [
    'node tools/blender-farm/cli.mjs plan --from 0 --to 240 --fleet blender-farm.json --check-guards',
    'node tools/blender-farm/cli.mjs validate-contract --config contract.json',
    'node tools/blender-farm/cli.mjs check-seams --frames-dir out/farm --manifest out/farm/manifest.json',
  ],
  exitCodes: EXIT_CODES,
  run(ctx) {
    const sub = String(ctx.args.subcommand);
    if (SUBCOMMANDS[sub]) {
      throw new CliError('usage.options-before-subcommand', `选项要写在子命令之后：node tools/blender-farm/cli.mjs ${sub} … ${[...ctx.args.rest].filter(a => a.startsWith('-')).join(' ')}`.trim(), { hint: `例：node tools/blender-farm/cli.mjs ${sub} … --json` });
    }
    const near = suggest(sub, Object.keys(SUBCOMMANDS));
    throw new CliError('usage.unknown-subcommand', `不认识的子命令「${sub}」`, { hint: `${near ? `是不是想写 ${near}？` : ''}可用：${Object.keys(SUBCOMMANDS).join(' / ')}；node tools/blender-farm/cli.mjs --help 看说明` });
  },
});

export async function main(argv = process.argv.slice(2), io = {}) {
  const sub = SUBCOMMANDS[argv[0]];
  if (sub) return runCli(sub, argv.slice(1), io);
  // 第一个词不是子命令也不是选项（拼错了）：只把它交给顶层命令，好给出「是不是想写 …」；带选项的照原样解析
  return runCli(topCommand, argv.length && !argv[0].startsWith('-') ? [argv[0]] : argv, io);
}

if (isMain(import.meta.url)) {
  let code;
  try { code = await main(); } catch (e) { process.stderr.write(`错误[${e.code ?? 'failure'}]：${e.message}\n${e.hint ? `提示：${e.hint}\n` : ''}`); code = e.exitCode ?? EXIT.FAILURE; }
  // 正常情况下事件循环自然结束；万一有句柄没关，2 秒后按同一退出码结束，不让调用方挂住
  setTimeout(() => process.exit(code), 2000).unref();
}

export { planCommand, validateCommand, checkSeamsCommand, topCommand, EXIT };
