// 北冥仓库 · 路径 D 跨机异构 Blender 5.2.3 Cycles 联渲编排器 · 规划与核验的纯函数库（不起子进程、不读文件，给 cli.mjs 与测试用）。
// 依据：工单 #405 的 E4 实测——关自适应采样 + 固定动画种子 + 16-bit ZIP 多层 EXR，回收到统一 NVIDIA GPU OIDN（Accurate + Albedo / Normal）后，
// OptiX 与 HIP-RT 跨端同帧 PSNR 62 dB、跨端接缝跳变比 0.992（零闪跳）。这里把那套配方固化成可校验的契约与可复算的分片计划。
//   planWeightedShards({ from, to, nodes, overlap })     按节点权重把 [from, to) 切成连续分片；摘掉忙节点后用剩余节点再调一次即重排
//   estimatePlan(shards, nodes)                          各节点负载与墙钟时间预估（节点给了实测 spf / fps 才有秒数）
//   validateCyclesContract(cfg)                          Cycles 异构无闪跳硬契约，违约抛 contract.cycles-heterogeneous（退出码 4）
//   buildRemoteBlenderCommand({ node, sceneScript, … })   工作节点上的 Blender 执行命令：Windows 用 PowerShell -EncodedCommand，POSIX 用 nice / ionice
//   runNodeGuard(node, { timeoutMs })                    每节点可选的门禁命令：非零、超时或起不来都判忙，不派发
//   seamBoundaries(frames) / seamMetrics / neighborBaseline / evaluateSeamReport   跨端接缝的位置、指标与判定（与 oidn_denoise.py 同一口径）
//   fleetFile(env) / normalizeFleet(json) / weightOf / spfOf                          节点清单文件位置与校验
// 主机名、账号、盘符只写在仓库外的节点清单里；这里的函数与输出都不带本机绝对路径。说明见 README.md。
import os from 'node:os';
import path from 'node:path';
import { run } from '../env/lib/proc.mjs';
import { CliError, usageError } from '../../core/foundation/cli.mjs';
import { encodePowerShell, psQuote, shQuote } from '../remote/lib/shell.mjs';

const OS_ALIASES = { win32: 'windows', windows: 'windows', linux: 'linux', posix: 'linux', macos: 'macos', darwin: 'macos' };
const DEFAULT_OVERLAP_WINDOW = 4;     // 接缝基准：两侧各取这么多对同节点相邻帧

const isPos = v => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** 节点清单文件（仓库外）：$XDG_CONFIG_HOME/beiming/blender-farm.json；未设 XDG_CONFIG_HOME 时 ~/.config/beiming/blender-farm.json。 */
export function fleetFile(env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'beiming', 'blender-farm.json');
}

/**
 * 相对速度权重：weight 优先；没有时用实测 fps（帧/秒）；再没有用实测 spf（秒/帧）取倒数；都没有算 1（均分）。
 * 写了却不合格（非正数、NaN）报 usage.bad-weight，并点名是哪个节点。
 */
export function weightOf(node) {
  const id = node.id ?? node.nodeId ?? '(未命名)';
  if (node.weight !== undefined && node.weight !== null) {
    if (!isPos(Number(node.weight))) throw usageError('bad-weight', `节点 ${id} 的 weight 要是正数，收到 ${node.weight}`, '填相对倍率（最快的节点记 1），或改用实测 fps / spf');
    return Number(node.weight);
  }
  if (node.fps !== undefined && node.fps !== null) {
    if (!isPos(Number(node.fps))) throw usageError('bad-weight', `节点 ${id} 的 fps 要是正数，收到 ${node.fps}`, '填实测的帧/秒，或改用 spf（秒/帧）');
    return Number(node.fps);
  }
  const spf = node.spf ?? node.secondsPerFrame;
  if (spf !== undefined && spf !== null) {
    if (!isPos(Number(spf))) throw usageError('bad-weight', `节点 ${id} 的 spf 要是正数，收到 ${spf}`, '填实测的秒/帧，例如 4.55');
    return 1 / Number(spf);
  }
  return 1;
}

/** 实测秒/帧：spf 优先，没有就由 fps 换算；都没写返回 null（没法估墙钟时间）。 */
export function spfOf(node) {
  const spf = node.spf ?? node.secondsPerFrame;
  if (spf !== undefined && spf !== null) return Number(spf);
  if (node.fps !== undefined && node.fps !== null) return 1 / Number(node.fps);
  return null;
}

export const backendOf = node => String(node.backend ?? 'UNKNOWN');
export const nodeIdOf = node => String(node.id ?? node.nodeId ?? '').trim();
export const osOf = node => OS_ALIASES[String(node.os ?? 'linux').toLowerCase()] ?? null;

/** 节点清单的结构校验：{ nodes: [...] }，节点 id 唯一、os 合法；defaults 段先铺到每个节点上（节点自己写的优先）。不过滤 enabled: false，那步留给 planWeightedShards。 */
export function normalizeFleet(json, { file = 'fleet' } = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw usageError('bad-fleet', `${file} 要是一个对象 { "nodes": [...] }`, '照 tools/blender-farm/README.md「节点清单」写');
  if (!Array.isArray(json.nodes) || !json.nodes.length) throw usageError('bad-fleet', `${file} 缺少非空的 nodes 数组`, '至少登记一个节点，例：{ "nodes": [{ "id": "node-a", "backend": "OPTIX", "spf": 4.55 }] }');
  const defaults = json.defaults && typeof json.defaults === 'object' && !Array.isArray(json.defaults) ? json.defaults : {};
  const seen = new Set();
  const nodes = json.nodes.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw usageError('bad-fleet', `${file} 的 nodes[${i}] 要是对象`, null);
    const node = { ...defaults, ...raw };
    const id = nodeIdOf(node);
    if (!id) throw usageError('bad-fleet', `${file} 的 nodes[${i}] 缺少 id`, '例："id": "node-a"（只用字母、数字、连字符，不写主机名）');
    if (seen.has(id)) throw usageError('bad-fleet', `${file} 里节点 id 重复：${id}`, '每个节点的 id 要唯一');
    seen.add(id);
    if (!osOf(node)) throw usageError('bad-fleet', `${file} 的节点 ${id} 的 os 不认识：${node.os}`, 'os 只能是 windows / linux / macos');
    node.id = id;
    node.os = osOf(node);
    return node;
  });
  return { nodes, defaults };
}

// ───────────────────────── 分片规划 ─────────────────────────

/**
 * 最大余数法：把 total 帧按权重切成整数份额，份额之和恰为 total；total ≥ 节点数时每个节点至少 1 帧（从份额最多的节点匀）。
 * 并列时权重大的先、次序靠前的先，结果只由 (total, weights) 决定。
 */
export function allocateFrames(total, weights) {
  const W = weights.reduce((a, b) => a + b, 0);
  const ideal = weights.map(w => (total * w) / W);
  const counts = ideal.map(Math.floor);
  let rest = total - counts.reduce((a, b) => a + b, 0);
  const order = ideal.map((x, i) => [x - counts[i], i])
    .sort((a, b) => (b[0] - a[0]) || (weights[b[1]] - weights[a[1]]) || (a[1] - b[1]));
  for (const [, i] of order) { if (rest <= 0) break; counts[i] += 1; rest -= 1; }
  if (total >= weights.length) {
    for (let i = 0; i < counts.length; i++) {
      if (counts[i] === 0) { const j = counts.indexOf(Math.max(...counts)); counts[j] -= 1; counts[i] += 1; }
    }
  }
  return counts;
}

/**
 * 按权重把 [from, to) 切成连续分片，返回 [{ nodeId, backend, from, to, frames, overlap }]，按清单里的节点次序排列。
 *   - enabled === false 的节点不参与；frames 不足时靠后的节点分不到帧，不出现在结果里（调用方用 estimatePlan 看 idle 节点）
 *   - overlap > 0 时每个交界多渲染 overlap 帧做跨端校准：前一片的 to 向后延伸，最多伸到下一片的核心末尾；各片「核心区间」仍然首尾相接
 *   - 覆盖保证：首片 from === from、末片 to === to、相邻片（去掉 overlap）无空洞无重叠；总帧数（不含 overlap）=== to - from
 * 用法错误（区间、权重、节点）抛 usage.*（退出码 2）；没有可用节点抛 usage.no-nodes。
 */
export function planWeightedShards({ from, to, nodes, overlap = 0 } = {}) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || to <= from) throw usageError('bad-frames', `帧区间要满足 from < to（整数帧，含头不含尾），收到 ${from}:${to}`, '例：--from 0 --to 240');
  if (!Number.isInteger(overlap) || overlap < 0) throw usageError('bad-overlap', `overlap 要是 ≥ 0 的整数，收到 ${overlap}`, null);
  if (!Array.isArray(nodes)) throw usageError('bad-nodes', 'nodes 要是数组', null);
  const active = [];
  const seen = new Set();
  for (const raw of nodes) {
    if (!raw || typeof raw !== 'object') throw usageError('bad-node', '节点要是对象', null);
    if (raw.enabled === false) continue;
    const id = nodeIdOf(raw);
    if (!id) throw usageError('bad-node', '节点缺少 id', '例："id": "node-a"');
    if (seen.has(id)) throw usageError('bad-node', `节点 id 重复：${id}`, '每个节点的 id 要唯一');
    seen.add(id);
    active.push({ id, backend: backendOf(raw), weight: weightOf(raw) });
  }
  if (!active.length) throw usageError('no-nodes', '没有可用节点：清单为空或全部 enabled: false', '至少启用一个节点，或等忙节点空下来再规划');

  const counts = allocateFrames(to - from, active.map(n => n.weight));
  let cursor = from;
  const cores = [];
  active.forEach((n, i) => {
    if (counts[i] > 0) { cores.push({ nodeId: n.id, backend: n.backend, from: cursor, to: cursor + counts[i] }); cursor += counts[i]; }
  });
  return cores.map((c, i) => {
    const ov = i < cores.length - 1 ? Math.min(overlap, cores[i + 1].to - cores[i + 1].from) : 0;
    return { nodeId: c.nodeId, backend: c.backend, from: c.from, to: c.to + ov, frames: c.to + ov - c.from, overlap: ov };
  });
}

/** 各节点负载与墙钟预估：节点写了实测 spf / fps 才有秒数；墙钟 = 最慢节点的秒数（各节点并行），缺任一节点的实测值时为 null。 */
export function estimatePlan(shards, nodes) {
  const byId = new Map((nodes ?? []).map(n => [nodeIdOf(n), n]));
  const perNode = shards.map(s => {
    const spf = byId.has(s.nodeId) ? spfOf(byId.get(s.nodeId)) : null;
    return { nodeId: s.nodeId, backend: s.backend, frames: s.frames, coreFrames: s.frames - s.overlap, overlapFrames: s.overlap,
      seconds: spf === null ? null : +(spf * s.frames).toFixed(3) };
  });
  const known = perNode.filter(n => n.seconds !== null);
  const slowest = known.length ? known.reduce((a, b) => (b.seconds > a.seconds ? b : a)) : null;
  const allKnown = known.length === perNode.length && perNode.length > 0;
  // 对比「整段交给清单里最快的节点单机渲」的加速比（分片用了几台就按几台算，不含传输与回收集结的开销）
  const idle = (nodes ?? []).filter(n => n.enabled !== false && !perNode.some(p => p.nodeId === nodeIdOf(n))).map(n => ({ nodeId: nodeIdOf(n), backend: backendOf(n), frames: 0 }));
  return { perNode, idle, wallClockSeconds: allKnown && slowest ? slowest.seconds : null, bottleneckNodeId: allKnown && slowest ? slowest.nodeId : null };
}

// ───────────────────────── Cycles 异构硬契约 ─────────────────────────

// 字段、判定、违约说明。前六项是 E4 实测锁定的硬契约；种子两项只在配置里声明了才核对（建议写全，见 README）。
const CONTRACT_RULES = [
  ['adaptiveSampling', v => v === false, 'false', '严禁开自适应采样：各机按噪声自适应停采样，同一帧采样数不同，接缝两侧噪声结构就对不上'],
  ['localDenoise', v => v === false, 'false', '工作节点不做本地降噪：OptiX / HIP-RT 各自的降噪器结果不同，必须把原始多层 EXR 送回统一 GPU OIDN'],
  ['exrFormat', v => v === 'OPEN_EXR_MULTILAYER', "'OPEN_EXR_MULTILAYER'", '单层 EXR 不带降噪辅助层，统一 OIDN 没有 Albedo / Normal 可用'],
  ['colorDepth', v => v === 16, '16', '16 位半浮点已够统一 OIDN 使用，32 位只拖慢跨机回传'],
  ['exrCodec', v => v === 'ZIP', "'ZIP'", 'ZIP 在三个平台解码一致、读写开销低；其他编码器各机 build 支持不一'],
  ['denoisingPasses', v => v === true, 'true', '要存 Denoising Albedo / Denoising Normal 两个辅助层（denoising_store_passes），统一 OIDN 靠它们做 Accurate 预过滤'],
];
const CONTRACT_OPTIONAL = [
  ['seed', v => Number.isInteger(v) && v >= 0, '≥ 0 的整数', '各节点要用同一张动画种子表'],
  ['useAnimatedSeed', v => v === true, 'true', '逐帧换种子（seed + 帧），跨端噪声去相关；固定种子只在单机渲时用'],
];
const fmt = v => (typeof v === 'string' ? `'${v}'` : v === undefined ? '（缺省）' : JSON.stringify(v));

/**
 * 校验 Cycles 异构联渲硬契约。cfg 是契约对象（cli 的 validate-contract 也接受外层带 contract 段的文件）。
 * 通过返回 { ok: true, contract: {…归一化后的契约…} }；任何一项违约抛 CliError('contract.cycles-heterogeneous')，退出码 4，data.violations 列出全部违约项。
 */
export function validateCyclesContract(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new CliError('contract.cycles-heterogeneous', 'Cycles 异构联渲契约要是一个对象，收到 ' + (cfg === undefined ? '空' : Array.isArray(cfg) ? '数组' : typeof cfg), { hint: '照 tools/blender-farm/README.md「硬契约」写一份 JSON' });
  }
  const violations = [];
  for (const [field, ok, expected, why] of [...CONTRACT_RULES, ...CONTRACT_OPTIONAL]) {
    if (!(field in cfg)) {
      if (CONTRACT_RULES.some(r => r[0] === field)) violations.push({ field, expected, received: undefined, why });
      continue;
    }
    if (!ok(cfg[field])) violations.push({ field, expected, received: cfg[field], why });
  }
  if (violations.length) {
    const detail = violations.map(v => `${v.field} 应为 ${v.expected}，收到 ${fmt(v.received)}`).join('；');
    throw new CliError('contract.cycles-heterogeneous', `Cycles 异构联渲硬契约不通过（${violations.length} 项）：${detail}`, {
      hint: '按 tools/blender-farm/README.md「硬契约」改场景脚本的 Cycles 设置与输出格式后重新校验；违约时不要开渲',
      data: { violations },
    });
  }
  const contract = {};
  for (const [field] of CONTRACT_RULES) contract[field] = cfg[field];
  for (const [field] of CONTRACT_OPTIONAL) if (field in cfg) contract[field] = cfg[field];
  return { ok: true, contract };
}

// ───────────────────────── 远端执行命令与门禁 ─────────────────────────

/**
 * 生成在工作节点上渲染 [startFrame, endFrame) 的 Blender 命令。sceneScript 以 .blend 结尾就用 -b 打开它，否则当 --python 脚本，
 * 帧区间、输出目录与 extraArgs 放在 `--` 之后交给脚本。返回 { os, shell, argv, command, … }：
 *   - windows：`powershell -NoProfile -EncodedCommand <b64>`，脚本是 UTF-16LE（避开 SSH → cmd → PowerShell 三层引号与中文编码），同时给出 script 与 encoded
 *   - linux / macos：`nice -n 15`（ionice 只有 Linux 有；macOS 上默认不加，node.ionice 可显式开）；node.nice === false 可去掉 nice
 * argv 是数组（给 spawn 用），command 是可以直接交给 ssh 的一整条。这里不碰本机，blender / sceneScript / outDir 都写节点上的路径。
 */
export function buildRemoteBlenderCommand({ node, sceneScript, startFrame, endFrame, outDir, extraArgs = [] } = {}) {
  const osName = node ? osOf(node) : null;
  if (!osName) throw usageError('bad-node', `节点的 os 不认识：${node?.os ?? '（缺省）'}`, 'os 只能是 windows / linux / macos');
  if (typeof sceneScript !== 'string' || !sceneScript.trim()) throw usageError('bad-scene-script', 'sceneScript 要是非空字符串（节点上的 .blend 或 .py 路径）', null);
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || endFrame <= startFrame) throw usageError('bad-frames', `帧区间要满足 startFrame < endFrame（整数），收到 ${startFrame}:${endFrame}`, null);
  if (typeof outDir !== 'string' || !outDir.trim()) throw usageError('bad-out-dir', 'outDir 要是非空字符串（节点上的输出目录）', null);
  if (!Array.isArray(extraArgs) || extraArgs.some(a => typeof a !== 'string')) throw usageError('bad-extra-args', 'extraArgs 要是字符串数组', null);
  const blender = String(node.blender ?? 'blender');
  const isBlend = /\.blend$/i.test(sceneScript);
  let args;
  if (isBlend) {
    const sep = osName === 'windows' && outDir.includes('\\') && !outDir.includes('/') ? '\\' : '/';
    const cleanOut = outDir.replace(/[\\/]+$/, '') || outDir;
    const outPattern = cleanOut.endsWith('/') || cleanOut.endsWith('\\') ? `${cleanOut}frame_######` : `${cleanOut}${sep}frame_######`;
    const dd = extraArgs.indexOf('--');
    const beforeDd = dd === -1 ? extraArgs : extraArgs.slice(0, dd);
    const fromDd = dd === -1 ? [] : extraArgs.slice(dd);
    // --disable-autoexec：.blend 自带的驱动 / 注册回调 / 文本块脚本一律不执行，工作节点只渲不做别的事
    args = [blender, '--factory-startup', '--disable-autoexec', '-b', sceneScript,
      '-o', outPattern, '-s', String(startFrame), '-e', String(endFrame - 1),
      ...beforeDd, '-a', ...fromDd];
  } else {
    args = [blender, '--factory-startup', '--disable-autoexec', '-b', '--python-exit-code', '1', '--python', sceneScript,
      '--', '--start', String(startFrame), '--end', String(endFrame), '--out', outDir, ...extraArgs];
  }
  if (osName === 'windows') {
    const script = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.Encoding]::UTF8; & ${args.map(psQuote).join(' ')}; exit $LASTEXITCODE`;
    const encoded = encodePowerShell(script);
    const argv = ['powershell', '-NoProfile', '-EncodedCommand', encoded];
    return { os: osName, shell: 'powershell', argv, command: argv.join(' '), script, encoded };
  }
  const prefix = [];
  if (node.nice !== false) prefix.push('nice', '-n', String(node.niceLevel ?? 15));
  if (node.ionice ?? (osName === 'linux')) prefix.push('ionice', '-c', String(node.ioniceClass ?? 3));
  const argv = [...prefix, ...args];
  return { os: osName, shell: 'posix', argv, command: argv.map(shq).join(' '), priority: { nice: node.nice === false ? null : (node.niceLevel ?? 15), ioniceClass: prefix.includes('ionice') ? (node.ioniceClass ?? 3) : null } };
}

// 只给需要的 token 加单引号（空串，或含 shell 特殊字符的），nice -n 15 ionice -c 3 这类保持原样好读
const SH_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const shq = s => (SH_SAFE.test(s) ? s : shQuote(s));

const PY_DRIVER_SOURCES = Object.freeze([
  { what: 'driver_add()', re: /\.\s*driver_add\s*\(/ },
  { what: 'Driver 构造', re: /\b(?:bpy\.|types\.)?Driver\s*\(/ },
  { what: 'driver.expression 赋值', re: /\.\s*driver\.expression\s*=/ },
  { what: '驱动命名空间注入', re: /\.\s*driver\.namespace\s*(?:\[|=)/ },
]);
const PY_PREFIX_RE = /^(?:r|u|b|f|rb|br|rf|fr)$/i;
// Python 词法级空白化：注释（#…）与字符串（单/双引号、三引号多行 docstring、r/u/b/f 前缀、转义引号）换成等长空白只留换行。
// 只在真实可执行代码里匹配驱动注入；未闭合单行字符串止于行尾，未闭合三引号吞到文件尾（docstring 里的字样不算注入）。
function pythonCodeOnly(source) {
  const out = [], n = source.length, mask = c => out.push(c === '\n' ? '\n' : ' ');
  let i = 0;
  while (i < n) {
    const ch = source[i];
    if (ch === '#') { while (i < n && source[i] !== '\n') { mask(source[i]); i++; } continue; }
    let q = -1, pref = 0;
    if (ch === '\'' || ch === '"') q = i;
    else if (/[A-Za-z_]/.test(ch)) {
      let j = i; while (j < n && /[A-Za-z0-9_]/.test(source[j])) j++;
      if (PY_PREFIX_RE.test(source.slice(i, j)) && (source[j] === '\'' || source[j] === '"')) { pref = j - i; q = j; }
    }
    if (q < 0) { out.push(ch); i++; continue; }
    for (let k = 0; k < pref; k++) mask(source[i + k]);
    const quote = source[q], triple = source.startsWith(quote.repeat(3), q), width = triple ? 3 : 1;
    for (let k = 0; k < width; k++) mask(quote);
    i = q + width;
    while (i < n) {
      const c = source[i];
      if (c === '\\' && i + 1 < n) { mask(c); mask(source[i + 1]); i += 2; continue; }
      if (triple) {
        if (source.startsWith(quote.repeat(3), i)) { for (let k = 0; k < 3; k++) mask(quote); i += 3; break; }
        mask(c); i++;
      } else {
        if (c === '\n') break;
        if (c === quote) { mask(c); i++; break; }
        mask(c); i++;
      }
    }
  }
  return out.join('');
}

/** 场景脚本 Python Driver 注入检查（no_python_drivers_ok）：--disable-autoexec 管不到 --python 脚本自己挂的驱动；可执行代码里出现即抛 contract.python-drivers（退出码 4）。 */
export function noPythonDrivers(source, { file = '(场景脚本)' } = {}) {
  if (typeof source !== 'string') throw usageError('bad-scene-script', '场景脚本源码要是字符串', null);
  const rawLines = source.split(/\r?\n/), hits = [];
  for (const [i, code] of pythonCodeOnly(source).split('\n').entries()) {
    const what = PY_DRIVER_SOURCES.find(({ re }) => re.test(code))?.what;
    if (what) hits.push({ line: i + 1, what, source: (rawLines[i] ?? '').trim().slice(0, 120) });
  }
  if (!hits.length) return { ok: true, drivers: [] };
  const detail = hits.slice(0, 8).map(h => `第 ${h.line} 行（${h.what}）：${h.source}`).join('；');
  throw new CliError('contract.python-drivers', `场景脚本有 ${hits.length} 处 Python Driver 注入，联渲不收（${detail}${hits.length > 8 ? '；…' : ''}）`, {
    hint: '把驱动改成帧变化回调或用 --extra-arg 传参；各节点必须按同一份显式参数渲，不能靠脚本里的驱动表达式',
    data: { file, drivers: hits.map(({ line, what }) => ({ line, what })) },
  });
}

/** 门禁命令 → argv：数组原样；{ cmd, args }；字符串按空白拆分（不经 shell，所以不要写引号）。没有门禁返回 null。 */
export function guardArgv(guard, nodeId = '(未命名)') {
  if (guard === undefined || guard === null || guard === '') return null;
  let argv = null;
  if (typeof guard === 'string') argv = guard.trim().split(/\s+/);
  else if (Array.isArray(guard)) argv = guard.map(String);
  else if (typeof guard === 'object' && typeof guard.cmd === 'string') argv = [guard.cmd, ...(Array.isArray(guard.args) ? guard.args.map(String) : [])];
  if (!argv || !argv[0]) throw usageError('bad-guard', `节点 ${nodeId} 的 guard 要是命令数组、{ cmd, args } 或命令字符串`, '例：["nvidia-smi", "--query-gpu=utilization.gpu", "--format=csv,noheader"]');
  return argv;
}

/**
 * 跑一个节点的门禁（控制机本地执行，不经 shell）。退出码 0 → idle（可派发）；非零 → busy；超过 timeoutMs 判忙并杀掉；命令起不来 → error。
 * 两种情况都不派发，reason 用来在计划里说明为什么跳过。没有配置 guard 的节点直接算 idle。
 */
export function runNodeGuard(node, { timeoutMs = 30_000, env = process.env } = {}) {
  const id = nodeIdOf(node) || '(未命名)';
  const argv = guardArgv(node.guard, id);
  if (!argv) return Promise.resolve({ nodeId: id, status: 'idle', ok: true, exitCode: null, reason: 'no-guard', ms: 0 });
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0) throw usageError('bad-guard-timeout', `guard 超时要是 ≥ 0 的整数毫秒，收到 ${timeoutMs}`, null);
  if (timeoutMs === 0) return Promise.resolve({ nodeId: id, status: 'busy', ok: false, exitCode: null, reason: 'guard-timeout', ms: 0, stdout: '', stderr: '' });
  return run(argv[0], argv.slice(1), { env, timeout: timeoutMs, group: true, shell: false }).then(r => {
    const base = { nodeId: id, ms: r.ms, stdout: r.stdout.trim().slice(-200), stderr: r.stderr.trim().slice(-200) };
    if (r.error) return { ...base, status: 'error', ok: false, exitCode: null, reason: 'guard-error', error: r.error?.code ?? String(r.error?.message ?? r.error) };
    if (r.timedOut) return { ...base, status: 'busy', ok: false, exitCode: r.code, reason: 'guard-timeout' };
    if (r.code === 0) return { ...base, status: 'idle', ok: true, exitCode: 0, reason: 'guard-pass' };
    return { ...base, status: 'busy', ok: false, exitCode: r.code, reason: 'guard-exit' };
  });
}

// ───────────────────────── 跨端接缝：位置、指标、判定 ─────────────────────────

/** 清单里的帧按帧号排好；重复帧号报错（清单只登记每个帧号最终采用的那一份，重叠校准帧另放 overlap 段）。 */
export function sortFrames(frames, what = 'frames') {
  if (!Array.isArray(frames) || !frames.length) throw usageError('bad-manifest', `清单的 ${what} 要是非空数组`, null);
  const seen = new Map();
  for (const f of frames) {
    if (!f || !Number.isInteger(f.frame)) throw usageError('bad-manifest', `${what} 里每一项都要有整数 frame`, null);
    if (seen.has(f.frame)) throw usageError('bad-manifest', `${what} 里帧 ${f.frame} 重复`, '每个帧号只登记最终采用的那一份；重叠校准帧写进 overlap 段');
    seen.set(f.frame, f);
  }
  return frames.slice().sort((a, b) => a.frame - b.frame);
}

/**
 * 跨端接缝：帧号相邻、但 nodeId 或 backend 不同的位置 → [{ frame, next, left: { nodeId, backend }, right: { …} }]。
 * 帧号不连续的地方（缺帧）不算接缝，交给调用方另行报缺帧。
 */
export function seamBoundaries(frames) {
  const sorted = sortFrames(frames);
  const owner = f => ({ nodeId: String(f.nodeId ?? ''), backend: backendOf(f) });
  const out = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1], b = sorted[i];
    if (b.frame !== a.frame + 1) continue;
    const left = owner(a), right = owner(b);
    if (left.nodeId !== right.nodeId || left.backend !== right.backend) out.push({ frame: a.frame, next: b.frame, left, right });
  }
  return out;
}

/** 清单里帧号断开的地方 → [[缺的首帧, 缺的末帧（含）], …]；连续时为空。 */
export function missingFrames(frames) {
  const sorted = sortFrames(frames);
  const out = [];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].frame > sorted[i - 1].frame + 1) out.push([sorted[i - 1].frame + 1, sorted[i].frame - 1]);
  }
  return out;
}

/**
 * 两张同尺寸 8 位 RGB(A) 图的逐像素差：每个像素取 RGB 三通道差的平均（0–255）。
 * 返回 { meanAbs, p999, ge15Pct, le2Pct, psnrDb, mse }：平均绝对差、99.9 分位、差 ≥ 15 的像素占比、差 ≤ 2 的占比（%）、PSNR（dB，相同为 null）。
 */
export function seamMetrics(a, b) {
  if (a.width !== b.width || a.height !== b.height) throw new CliError('failure.seam-size', `接缝两侧画幅不同：${a.width}×${a.height} 与 ${b.width}×${b.height}`, { hint: '各节点必须用同一分辨率渲染；检查场景脚本的 resolution_x / resolution_y' });
  const n = a.width * a.height, ca = a.channels ?? 4, cb = b.channels ?? 4;
  const d = new Float32Array(n);
  let se = 0;
  for (let i = 0, ia = 0, ib = 0; i < n; i++, ia += ca, ib += cb) {
    let s = 0;
    for (let c = 0; c < 3; c++) { const e = a.data[ia + c] - b.data[ib + c]; s += Math.abs(e); se += e * e; }
    d[i] = s / 3;
  }
  return finishMetrics(d, se / (n * 3));
}

export function finishMetrics(d, mse) {
  const n = d.length;
  let sum = 0, ge15 = 0, le2 = 0;
  for (let i = 0; i < n; i++) { const v = d[i]; sum += v; if (v >= 15) ge15++; if (v <= 2) le2++; }
  const sorted = Float32Array.from(d).sort();
  const meanAbs = sum / n;
  return {
    meanAbs: +meanAbs.toFixed(4), p999: +quantile(sorted, 0.999).toFixed(4),
    ge15Pct: +((ge15 / n) * 100).toFixed(4), le2Pct: +((le2 / n) * 100).toFixed(4),
    mse: +mse.toFixed(4), psnrDb: mse > 0 ? +(10 * Math.log10((255 * 255) / mse)).toFixed(3) : null,
  };
}

const quantile = (sorted, q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0);
export const median = values => {
  const s = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * 接缝的邻域基准：左右两侧各取至多 window 对「同一节点、同一后端」的相邻帧，median 是这些对 meanAbs 的中位数、ge15 是 ge15Pct 的中位数。
 * 紧挨接缝的那一对比不了（正是接缝本身），所以从 f-1→f 与 f+1→f+2 起算。
 */
export function neighborBaseline(sortedFrames, seam, metricsOf, { window = DEFAULT_OVERLAP_WINDOW } = {}) {
  const idx = new Map(sortedFrames.map((f, i) => [f.frame, i]));
  // 从 startFrame 起朝 dir 方向走出至多 window 对相邻帧；两帧都要属于 owner（同节点同后端），碰到别的节点或断帧就停
  const side = (startFrame, owner, dir) => {
    const out = [];
    let i = idx.get(startFrame);
    if (i === undefined) return out;
    const owns = f => String(f.nodeId) === owner.nodeId && String(f.backend) === owner.backend;
    for (let k = 0; k < window; k++) {
      const j = i + dir;
      if (j < 0 || j >= sortedFrames.length) break;
      const a = sortedFrames[Math.min(i, j)], b = sortedFrames[Math.max(i, j)];
      if (b.frame !== a.frame + 1 || !owns(a) || !owns(b)) break;
      out.push(metricsOf(a, b));
      i = j;
    }
    return out;
  };
  const left = side(seam.frame, seam.left, -1);    // (f-1,f)、(f-2,f-1)…
  const right = side(seam.next, seam.right, +1);   // (f+1,f+2)、(f+2,f+3)…
  const pairs = [...left, ...right];
  return { neighborPairs: pairs.length, neighborMedian: median(pairs.map(p => p.meanAbs)), ge15Baseline: median(pairs.map(p => p.ge15Pct)) };
}

/**
 * 单条接缝的判定：seam_ratio > maxSeamRatio 且 ge15_delta > maxGe15Delta（百分点）才算闪跳；
 * 只超了跳变比、ge15 没超（整幅亮度偏移这类）不判闪跳，但标 ratioOnly 提醒人看；基准算不出来（旁边没有同节点相邻帧或基准为 0）记 inconclusive。
 */
export function judgeSeam({ meanAbs, ge15Pct, neighborMedian, ge15Baseline }, { maxSeamRatio = 2.5, maxGe15Delta = 0.5 } = {}) {
  const seamRatio = neighborMedian > 0 ? meanAbs / neighborMedian : null;
  const ge15Delta = ge15Baseline !== null ? ge15Pct - ge15Baseline : null;
  let status = 'inconclusive', ratioOnly = false;
  if (seamRatio !== null && ge15Delta !== null) {
    const overRatio = seamRatio > maxSeamRatio, overGe = ge15Delta > maxGe15Delta;
    status = overRatio && overGe ? 'fail' : 'pass';
    ratioOnly = overRatio && !overGe;
  }
  return { seamRatio: seamRatio === null ? null : +seamRatio.toFixed(4), ge15Delta: ge15Delta === null ? null : +ge15Delta.toFixed(4), status, ratioOnly };
}

/**
 * 判定一份接缝报告（oidn_denoise.py 或 check-seams 自己算的）：返回 { ok, thresholds, checked, seams, failures, inconclusive }。
 * 阈值优先用参数，没给就用报告里记的 thresholds。含实测数值的接缝一律按目标阈值重算；没有接缝（整段同一节点同一后端）也算通过，checked 为 0。
 * 含任何 fail 或 inconclusive（或其它非 pass 状态）时 ok 为 false。
 */
export function evaluateSeamReport(report, { maxSeamRatio, maxGe15Delta } = {}) {
  if (!report || !Array.isArray(report.seams)) throw usageError('bad-seam-report', '接缝报告要是有 seams 数组的对象', null);
  const th = { maxSeamRatio: maxSeamRatio ?? report.thresholds?.maxSeamRatio ?? 2.5, maxGe15Delta: maxGe15Delta ?? report.thresholds?.maxGe15Delta ?? 0.5 };
  const seams = [], failures = [], inconclusive = [];
  for (const s of report.seams) {
    let evaluated = s;
    if (Number.isFinite(s.meanAbs) && Number.isFinite(s.ge15Pct)) {
      const judged = judgeSeam({
        meanAbs: s.meanAbs,
        ge15Pct: s.ge15Pct,
        neighborMedian: s.neighborMedian ?? null,
        ge15Baseline: s.ge15Baseline ?? null,
      }, th);
      evaluated = { ...s, ...judged };
    }
    const status = evaluated.status ?? 'inconclusive';
    seams.push(evaluated);
    if (status === 'fail') failures.push(evaluated);
    else if (status !== 'pass') inconclusive.push(evaluated);
  }
  return { ok: failures.length === 0 && inconclusive.length === 0, thresholds: th, checked: seams.length, seams, failures, inconclusive };
}
