// CI 分片表：unit-matrix、unit-node24、render、windows-paths-matrix 四个矩阵各有哪几路、每路的参数，以及「测试域 → 分片」的归属。
// ci.yml 的四个矩阵不手写，统一取 fromJSON(needs.filter.outputs.plan).<矩阵>，由 ci-filter.mjs 调 planCi 按改动给出；
// workflows.test.mjs 守卫这张表不重不漏，shards.test.mjs 守卫 beiming 二分，ci-plan.test.mjs 守卫分流 0 漏检。增删分片、挪目录只改这里。
import { fileURLToPath } from 'node:url';
import { domainOf } from '../../tools/run-tests.mjs';
import { PIXEL_PATHS } from '../../tools/baseline/lib/git.mjs';
import { loadSets } from '../../tools/baseline/lib/sets.mjs';

// 一路分片：only = 显式认领的测试域（--only）；skip = 兜底片的 --skip 清单（没被任何一片认领的域自动落进来，不会漏）。
// extra_only = 不由 --only 声明、但由同一路 shard-tests.mjs 额外捎带跑的域（如 render tests-beiming-a 同时跑 qa:node），只影响 domains 匹配与报告，不写进 tests_args。
// setup_browser / require_caps 只有 render 用；shard 用于 render（beiming / engine 域 a / b）与 windows-paths-matrix（ci / beiming 二分、audio:python 三分），
// 带 shard 的分片的 tests_args 只说明认领的域与类型，ci.yml 不直接展开它，而是由 tests/ci/shard-tests.mjs 按文件再分。
// shard_domain 告诉 shard-tests.mjs 哪一片按 shard 分（tests-beiming-a 的 shard 只作用于 beiming，qa 全跑）。
// windows 的 core 一路不跑测试（always：任何计划里都跑），needs_python 仅 windows-paths-matrix 使用。
function leg(part, { only, skip, extra_args, extra_only, ...extra } = {}) {
  const base = only ? `--only ${only.join(',')}` : skip ? `--skip ${skip.join(',')}` : '';
  const tests_args = [base, extra_args].filter(Boolean).join(' ');
  return {
    part, skip: skip ?? [], domains: [...(only ?? []), ...(extra_only ?? [])], catchAll: Array.isArray(skip),
    tests_args,
    extra_only: extra_only?.join(',') ?? '',
    ...extra,
  };
}

// unit-matrix（托管 ubuntu-24.04，Node 22，不装浏览器与 FFmpeg）：
//   - tests-beiming 合并原 tests-audio（--kind node）一起跑，减少一路轻量片；
//   - tests-media 跑 env / beiming-bench / film；
//   - tests-ci 单独把 ci 域拆出来；
//   - 原 tests-rest（实测 457s）按 LPT 均衡拆为两片：
//     * tests-rest-a 跑 engine / offscreen（约 224s，浅克隆 fetch-depth: 1）；
//     * tests-rest-b 兜底其余各域（约 233s，保留 --skip 兜底与 fetch-depth: 0 覆盖 tools/golden）；
//   - Python 3.12 音频文件仍由 render (tests-audio-a/b) 与 windows-paths (tests-audio-py-a/b/c) 双平台 100% 覆盖。
export const UNIT_LEGS = [
  leg('tests-beiming', { only: ['beiming', 'audio'], extra_args: '--kind node' }),
  leg('tests-media', { only: ['env', 'beiming-bench', 'film'] }),
  leg('tests-ci', { only: ['ci'] }),
  leg('tests-rest-a', { only: ['engine', 'offscreen'] }),
  leg('tests-rest-b', { skip: ['beiming', 'audio', 'env', 'beiming-bench', 'film', 'ci', 'engine', 'offscreen'] }),
];

// Run 49094980266：ci 独占 251s（pre-push-snapshot 244s + pre-push-policy 203s 同机争抢），其余 13 域合计 103s。
// 将 ci 按 splitCi 二分为 unit-node24-a/b（各 ~140s），其余 13 域留在 unit-node24-c（~132s），三路均衡收口。
export const UNIT24_LEGS = [
  leg('unit-node24-a', { only: ['ci'], shard: 'a', shard_domain: 'ci' }),
  leg('unit-node24-b', { only: ['ci'], shard: 'b', shard_domain: 'ci' }),
  leg('unit-node24-c', { only: ['agent-layer', 'assets', 'beiming-bench', 'chaos', 'cli', 'dcc', 'evals', 'governance', 'invariants', 'lab', 'packages', 'pathtrace', 'routes'] }),
];

const HEAVY = { setup_browser: true, require_caps: 'browser,ffmpeg,python' };
// render（Node 24，软件渲染）：按实测耗时降序排列（LPT scheduling 置顶最慢分片，消灭尾部排队）；
// 原 smoke 拆为独立并行的 golden（--only golden --golden-jobs 4）与 smoke（--only a,c,b,b-render,d-render,beiming --parallel 2），
// 其余 11 路只跑依赖浏览器或 FFmpeg 的媒体/渲染测试域（beiming 拆为 a/b/c 三路，b/c 留在带 cc 的托管 ubuntu-24.04；
// audio 按 splitAudioPy 均衡拆分为 tests-audio-a/b，tests-audio-a 捎带 audio:node，含 cc 依赖的 test_cli_signal_state.py 锁定在托管 tests-audio-b；
// 原 tests-rest 336s 按 LPT 均衡拆为 tests-rest-a [film,offscreen,style ~166s] 与 tests-rest-b [--skip 兜底 ~170s，保留 fetch-depth: 0]，均留在免费托管 ubuntu-24.04），纯单测域在 unit-node24。
export const RENDER_LEGS = [
  leg('golden', { always: true, setup_browser: true }),   // tests/ci/smoke-render.mjs --only golden --golden-jobs 4（只改测试文件时不跑）
  leg('smoke', { always: true, setup_browser: true }),    // tests/ci/smoke-render.mjs --only a,c,b,b-render,d-render,beiming（只改测试文件时不跑）
  leg('tests-beiming-a', { only: ['beiming'], shard: 'a', extra_only: ['qa'], shard_domain: 'beiming', ...HEAVY }),
  leg('tests-engine-a', { only: ['engine'], shard: 'a', shard_domain: 'engine', ...HEAVY }),
  leg('tests-engine-b', { only: ['engine'], shard: 'b', shard_domain: 'engine', ...HEAVY }),
  leg('tests-render-env', { only: ['render', 'env'], ...HEAVY }),
  leg('tests-beiming-b', { only: ['beiming'], shard: 'b', shard_domain: 'beiming', ...HEAVY }),
  leg('tests-beiming-c', { only: ['beiming'], shard: 'c', shard_domain: 'beiming', ...HEAVY }),
  leg('tests-rest-a', { only: ['film', 'offscreen', 'style'], ...HEAVY }),
  leg('tests-rest-b', { skip: ['beiming', 'audio', 'engine', 'qa', 'render', 'env', ...new Set(UNIT24_LEGS.flatMap(l => l.domains)), 'film', 'offscreen', 'style'], ...HEAVY }),
  leg('tests-audio-a', { only: ['audio'], shard: 'a', shard_domain: 'audio', ...HEAVY }),
  leg('tests-audio-b', { only: ['audio'], extra_args: '--kind python', shard: 'b', shard_domain: 'audio', ...HEAVY }),
];

// render 矩阵的运行器路由常量：默认托管 ubuntu-24.04；ENABLE_ISOLATED_CI_RUNNERS=true 时全部 12 路走隔离自托管容器；
// ENABLE_ISOLATED_CI_RUNNERS=hybrid 时仅将 4 路无 cc 依赖且吃浏览器/FFmpeg 预装缓存的作业路由到自托管容器，
// 其余 8 路（含带 cc 依赖的 tests-beiming-b/c、tests-audio-b 与 tests-rest-a/b）留在免费托管 ubuntu-24.04，实现混合并发零降质。
export const RENDER_HOSTED_RUNS_ON = 'ubuntu-24.04';
export const RENDER_ISOLATED_RUNS_ON = Object.freeze(['self-hosted', 'linux', 'x64', 'ci-isolated-cpu']);
export const RENDER_HYBRID_ISOLATED_PARTS = Object.freeze(['golden', 'smoke', 'tests-audio-a', 'tests-beiming-a']);
const HYBRID_ISOLATED_SET = new Set(RENDER_HYBRID_ISOLATED_PARTS);

export function renderRunsOn(part, mode = 'false') {
  if (mode === 'true') return [...RENDER_ISOLATED_RUNS_ON];
  if (mode === 'hybrid' && HYBRID_ISOLATED_SET.has(part)) return [...RENDER_ISOLATED_RUNS_ON];
  return RENDER_HOSTED_RUNS_ON;
}

// Windows 实测（49094980266）：慢路先入队。--skip 兜底独立保留完整历史和字体。
// needs_python 严格 fail-closed：逐片静态+动态核对后，仅纯 Node 且零 Python 调用的 tests-offscreen 标 false，
// 其余 13 路均含 .py 套件、字体子集/py_compile 或直接拉起 Python 子进程，统一保持 true 并复用 .venv-ci 缓存。
const winLeg = (part, opts = {}) => leg(part, { needs_python: true, ...opts });
export const WINDOWS_LEGS = [
  winLeg('core', { always: true }),
  ...['a', 'b', 'c'].map(shard => winLeg(`tests-audio-py-${shard}`, { only: ['audio'], extra_args: '--kind python', shard, shard_domain: 'audio' })),
  ...['a', 'b'].map(shard => winLeg(`tests-rest-${shard}`, { only: ['ci'], shard, shard_domain: 'ci' })),
  ...['a', 'b'].map(shard => winLeg(`tests-beiming-${shard}`, { only: ['beiming'], shard, shard_domain: 'beiming' })),
  winLeg('tests-offscreen', { only: ['offscreen'], needs_python: false }),
  // Run 49094980266 实测配平：120.0+54.2+28.9+13.6+9.0+5.6=231.3s vs 103.7+85.1+39.4=228.2s。
  winLeg('tests-core-media-a', { only: ['engine', 'cli', 'comp', 'render', 'style', 'site'] }),
  winLeg('tests-core-media-b', { only: ['env', 'c-style', 'film'] }),
  winLeg('tests-api-prod', { only: ['production', 'qa', 'governance', 'invariants', 'native', 'lab', 'assets', 'packages', 'pathtrace', 'routes', 'audio'], extra_args: '--kind node' }),
  winLeg('tests-other', { skip: ['audio', 'beiming', 'offscreen', 'beiming-bench', 'agent-layer', 'engine', 'film', 'render', 'env', 'cli', 'c-style', 'comp', 'style', 'site', 'production', 'qa', 'governance', 'invariants', 'native', 'lab', 'assets', 'packages', 'pathtrace', 'routes', 'ci'] }),
  winLeg('tests-bench', { only: ['beiming-bench', 'agent-layer'] }),
];

// Windows unittest 的 Ran ... in ...s（Run 49094980266 实测，取整；串行文件按实际墙钟计）。
export const AUDIO_PY_HEAVY_WEIGHTS = Object.freeze({
  'test_audio_stream.py': 380,
  'test_audio_beiming.py': 156,
  'test_audio_vo_stream.py': 132,
  'test_audio_cuecheck.py': 130,
  'test_route_templates_real_first.py': 113,
  'test_audio_qa.py': 86,
  'test_check.py': 51,
  'test_timeline.py': 44,
  'test_audio_bne.py': 42,
  'test_fetch_sfx.py': 39,
  'test_audio_editorial.py': 34,
  'test_audio_foundry.py': 31,
  'test_composer.py': 31,
  'test_sync_kernel.py': 27,
  'test_audio_voice.py': 22,
  'test_shearing_cut.py': 21,
  'test_cold_start_sfx.py': 18,
  'test_sfx_vocab.py': 15,
  'test_cli_signal_state.py': 15,
  'test_scissors_vocab_masking.py': 14,
  'test_audio_director.py': 13,
  'test_audio_spotting.py': 11,
  'test_audio_procedural.py': 9,
  'test_sfx_library.py': 9,
  'test_verify_provenance.py': 8,
  'test_audio_erb_foley.py': 6,
  'test_audio.py': 6,
  'test_sfx_judge_hf.py': 6,
  'test_audio_erb.py': 5,
  'test_music_gen_suno.py': 5,
  'test_sfx_judge_l3.py': 4,
  'test_music_gen.py': 4,
  'test_sfx_judge.py': 2,
});
export const audioWeight = file => AUDIO_PY_HEAVY_WEIGHTS[file.split('/').at(-1)] ?? 1;

// 需要 Linux 动态链接器与 cc 的音频 Python 测试：render 矩阵中 tests-audio-a 走无 cc 的自托管容器，
// 此名单中的文件必须固定留在带 cc 的托管分片 tests-audio-b，避免权重微调导致条件跳过。
export const AUDIO_PY_CC_REQUIRED = Object.freeze(['tests/audio/test_cli_signal_state.py']);
// Windows 上独占 >350s 的音频 Python 重文件（Run 49094980266 实测 379.6s）：在 Windows 上独占 a 片（免并发争抢且不降 BLAS 线程数），其余文件按 LPT 均分到 b/c。
export const WINDOWS_AUDIO_PY_ISOLATED = Object.freeze(['tests/audio/test_audio_stream.py']);

function splitLpt(files, weightOf, parts, cap = Infinity, pinned = null) {
  const bins = parts.map(part => ({ part, files: [], load: 0 }));
  const byPart = Object.fromEntries(bins.map(b => [b.part, b]));
  const pinnedSet = new Set();
  if (pinned) {
    const fileSet = new Set(files);
    for (const [part, list] of Object.entries(pinned)) {
      const bin = byPart[part];
      if (!bin) continue;
      for (const f of [...list].sort()) {
        if (!fileSet.has(f) || pinnedSet.has(f)) continue;
        pinnedSet.add(f);
        bin.files.push(f);
        bin.load += weightOf(f);
      }
    }
  }
  const compare = (a, b) => a.load - b.load || a.files.length - b.files.length;
  for (const file of [...files].filter(f => !pinnedSet.has(f)).sort().sort((a, b) => weightOf(b) - weightOf(a))) {
    const bin = bins.filter(b => b.files.length < cap).sort(compare)[0];
    bin.files.push(file);
    bin.load += weightOf(file);
  }
  return Object.fromEntries(bins.map(b => [b.part, b.files.sort()]));
}

export function splitAudioPy(files, parts = ['a', 'b']) {
  const pinned = parts.includes('b') ? { b: AUDIO_PY_CC_REQUIRED } : null;
  return splitLpt(files, audioWeight, parts, Math.ceil(files.length / parts.length), pinned);
}

// Windows spec 日志按测试文件/目录累计。observe 的串行探针单独就要 120s，须与 jobs、sources 分开。
const WIN_BEIMING = { jobs: 135, kernel: 128, observe: 127, sources: 112, cards: 90, verify: 35, calib: 5, infer: 2, comp: 2, host: 1 };
// ci 域按单文件实测耗时均衡二分（Windows tests-rest-a/b 与 Linux unit-node24-a/b 共用）：确保 pre-push-snapshot 与 pre-push-policy 拆到不同片。
const CI_SHARD_WEIGHTS = {
  'pre-push-snapshot': 244, 'pre-push-policy': 203, 'run-tests': 58, workflows: 15,
  shards: 12, 'smoke-render': 9, 'ci-plan': 7, 'checkout-mirror': 6, 'check-all': 3, 'ci-filter': 2,
};
export function splitCi(files, parts = ['a', 'b']) {
  return splitLpt(files, f => CI_SHARD_WEIGHTS[f.split('/').at(-1).replace(/\.test\.mjs$/, '')] ?? 1, parts);
}
export function splitWindows(domain, files) {
  const parts = WINDOWS_LEGS.filter(l => l.shard_domain === domain).map(l => l.shard);
  if (domain === 'audio') {
    const isolatedSet = new Set(WINDOWS_AUDIO_PY_ISOLATED);
    const isolated = [...files].filter(f => isolatedSet.has(f)).sort();
    const rest = [...files].filter(f => !isolatedSet.has(f));
    if (isolated.length && rest.length && parts.length >= 2) {
      const restParts = parts.slice(1);
      return { [parts[0]]: isolated, ...splitLpt(rest, audioWeight, restParts, Math.ceil(rest.length / restParts.length)) };
    }
    return splitLpt(files, audioWeight, parts, Math.ceil(files.length / parts.length));
  }
  if (domain === 'ci') return splitCi(files, parts);
  if (domain !== 'beiming') throw new Error(`不支持的 Windows 分片域 ${domain}`);
  const dir = f => f.split('/')[1];
  const groups = splitLpt(new Set(files.map(dir)), d => WIN_BEIMING[d] ?? 1, parts);
  return Object.fromEntries(parts.map(p => [p, files.filter(f => groups[p].includes(dir(f))).sort()]));
}

// engine:node 域分片（render 矩阵）：显式重文件隔离（heavy-file isolation sharding）+ 其余文件稳定分配。
// Run 47697494748 实测：盲目奇偶二分把三个最重的浏览器测试全堆进 b 片（r187-look-regression ~300s、gpu ~45s、r187-toon-regression ~15s），
// 导致 tests-engine-a 只有 8s、tests-engine-b 304s（38 倍失衡）。Run 51041619658（item:2564）进一步暴露：原单文件内串行跑双装 S6 + 双装 FX22
// + W5 单装全量复验（123 次串行 Chromium 冷启），在抖动 SwiftShader runner 上撞满 900s 硬超时（exit 124）。
// 现在拆为 3 个可并行文件共同落入 a 片（由 node --test 在 a 片内并发执行，不与 b 片的 gpu / toon 争抢 CPU / SwiftShader），
// 其余全部文件按稳定路径序归 b 片：a ∪ b 恒为全集（0 遗漏）、a ∩ b = ∅（0 重复）、与输入顺序无关，且未来新增的 engine 文件自动落入 b 片永不遗漏。
export const ENGINE_HEAVY_ISOLATED = [
  'engine/look/r187-look-patch-build.test.mjs',
  'engine/look/r187-look-regression.test.mjs',
  'engine/look/r187-look-single-install.test.mjs',
];
export function splitEngine(files) {
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const heavy = new Set(ENGINE_HEAVY_ISOLATED);
  const out = { a: [], b: [] };
  for (const f of sorted) out[heavy.has(f) ? 'a' : 'b'].push(f);
  if (!out.a.length && out.b.length > 1) {
    // 隔离名单里的重文件不在清单里（被改名或删除）时退回稳定奇偶二分，保证两片都非空且仍然 0 遗漏 / 0 重复
    out.a = [];
    out.b = [];
    sorted.forEach((f, i) => out[i % 2 === 0 ? 'a' : 'b'].push(f));
  }
  return out;
}

// beiming 域分片：按一级子目录分三片（a / b / c）。BEIMING_WEIGHT 是 Run 49094980266 实测各目录有效墙钟贡献（串行 + 并发/3.5，秒）：
// a 片（cards + calib，另捎带 qa 50s → 约 131s，无 cc 依赖可走自托管）、b 片（observe + comp + kernel + verify + infer → 约 151s，托管 ubuntu-24.04）、
// c 片（sources + jobs + host 及未登记新目录兜底 → 约 143s，托管 ubuntu-24.04，覆盖需 cc 编译器的 beiming/jobs/safety.test.mjs）。
// shards.test.mjs 用这份耗时核平衡，出现没登记的目录会红：挪目录、记下耗时后再改这里。
export const BEIMING_PARTS = Object.freeze(['a', 'b', 'c']);
export const BEIMING_QA_WEIGHT = 50.3;
export const BEIMING_WEIGHT = { cards: 75.0, calib: 6.0, observe: 124.8, comp: 13.4, kernel: 7.9, verify: 4.7, infer: 0.4, sources: 72.0, jobs: 67.1, host: 3.9, beiming: 2.5 };
export const BEIMING_SPLIT = Object.freeze({
  a: ['cards', 'calib'],
  b: ['observe', 'comp', 'kernel', 'verify', 'infer'],
});
export const BEIMING_CC_REQUIRED = Object.freeze(['beiming/jobs/safety.test.mjs']);
export const beimingHalf = file => {
  const dir = file.split('/')[1];
  if (BEIMING_SPLIT.a.includes(dir)) return 'a';
  if (BEIMING_SPLIT.b.includes(dir)) return 'b';
  return 'c';
};
export function splitBeiming(files) {
  const out = { a: [], b: [], c: [] };
  for (const f of files) out[beimingHalf(f)].push(f);
  return out;
}

// 只改测试文件时只跑它所在的域与分片，前提是没有别的域（或 beiming 另一片）的测试把它当数据读。下面两类改到一律全量：
// 源码目录里的自检（*selftest.test.mjs：beiming/kernel 的测试会读它们），以及 tests/ci/run-tests.test.mjs / shards.mjs 按路径点名的几个测试文件。
// ci-plan.test.mjs 按仓库真实的引用图核对：出现新的「被别的域读的测试文件」就红
export const DISCOVERED_TEST_RE = /(?:^|\/)(?:[^/]*\.test\.(?:mjs|js|cjs)|test_[^/]*\.py)$/i;
export const TEST_ALWAYS_FULL_RE = /selftest\.test\.mjs$/i;

// Windows / Git for Windows 保留设备名（不区分大小写，取首 '.' 前词干；含 CONIN$/CONOUT$、COM0/LPT0 与上标数字 ¹²³）与非法路径字符/段末空格或点
const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9\u00b9\u00b2\u00b3]|LPT[0-9\u00b9\u00b2\u00b3])$/i;
const WINDOWS_INVALID_CHAR_RE = /[<>:"|?*]/;
const WINDOWS_TRAILING_SPACE_OR_DOT_RE = /[ .]$/;

export function hasWindowsIncompatibleSegment(segs) {
  for (const seg of segs) {
    if (WINDOWS_INVALID_CHAR_RE.test(seg)) return true;
    if (WINDOWS_TRAILING_SPACE_OR_DOT_RE.test(seg)) return true;
    for (let i = 0; i < seg.length; i++) {
      if (seg.charCodeAt(i) <= 0x1f) return true;
    }
    const stem = seg.split('.')[0].trimEnd();
    if (WINDOWS_RESERVED_NAME_RE.test(stem)) return true;
  }
  return false;
}

export function cleanPosixPath(raw, { gitNull = false } = {}) {
  if (typeof raw !== 'string' || !raw.length) return null;
  if (/[\0\r\n]/.test(raw)) return null;
  if (gitNull && raw.includes('\\')) return null;
  const p = (gitNull ? raw : raw.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!p || p.startsWith('/') || p.endsWith('/') || p.includes('//')) return null;
  const segs = p.split('/');
  if (segs.some(s => !s || s === '.' || s === '..')) return null;
  return { p, segs };
}

export function normalizeRepoPath(raw, { gitNull = false } = {}) {
  const parsed = cleanPosixPath(raw, { gitNull });
  if (!parsed) return null;
  if (hasWindowsIncompatibleSegment(parsed.segs)) return null;
  return parsed.p;
}
export const TESTS_READ_BY_OTHERS = ['beiming/cards/m1a-cards.test.mjs', 'beiming/jobs/safety.test.mjs', 'engine/audio/test_audio.py', 'engine/look/look.test.mjs', 'engine/look/r187-look-patch-build.test.mjs', 'engine/look/r187-look-regression.test.mjs', 'engine/look/r187-look-single-install.test.mjs', 'lab/regress.test.mjs', 'tests/audio/test_audio_stream.py', 'tests/audio/test_cli_signal_state.py'];

// 目录扫描根（readdirSync directory scan）：beiming/kernel/conformance/scan.mjs 的 renderSourceFiles() 按目录遍历这 4 个根（含子目录）下的 .js / .mjs，
// beiming/cards/m1a-cards.test.mjs（a 片）与 beiming/kernel/conformance/conformance.test.mjs（b 片）把扫到的文件当数据读；静态 import 图里没有从这两个
// 测试指向根下新文件的边，--tia 文件级收窄看不见（PR #98 逃逸根因）。所以根下任何受控代码文件改动，收窄后仍强制保留 alwaysDomains 的域与 beiming 两片
// （基准文件与 .cjs 扫描器其实不读，这里一并保留，宁多勿漏）。ci-plan.test.mjs 按真实扫描清单核对。
export const DIR_SCAN_ALWAYS_DOMAINS = Object.freeze({
  'core/kernel/': ['beiming'],
  'beiming/kernel/eval/': ['beiming'],
  'beiming/sources/three/': ['beiming'],
  'beiming/host/page/': ['beiming'],
});

// 金标准像素路径（单源读取 tools/baseline/lib/git.mjs 的 PIXEL_PATHS + tools/baseline/sets.json 全部页面与冻结页面路径）
const SETS_FILE = fileURLToPath(new URL('../../tools/baseline/sets.json', import.meta.url));
function loadGoldenPixelPaths() {
  const sets = loadSets(SETS_FILE);
  const out = new Set(PIXEL_PATHS);
  const addPage = p => { for (const r of [p?.dir, p?.template, p?.requires]) if (r && r !== '.') out.add(r); };
  for (const p of Object.values(sets.pages ?? {})) addPage(p);
  for (const a of Object.values(sets.annotations ?? {})) for (const fp of Object.values(a?.frozenFor ?? {})) addPage(fp);
  return Object.freeze([...out].sort());
}
export const GOLDEN_PIXEL_PATHS = loadGoldenPixelPaths();
export function isGoldenPixelPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const lower = p.toLowerCase();
  return GOLDEN_PIXEL_PATHS.some(px => {
    const k = px.replace(/\/+$/, '').toLowerCase();
    return lower === k || lower.startsWith(`${k}/`);
  });
}

// 冒烟出片路径（tests/ci/smoke-render.mjs --only a,c,b,b-render,d-render,beiming 实际执行与读取的全部入口及传统目录）：
// 仅零直达/传递触及 SMOKE_PATHS（且由 beiming/kernel/guard.mjs 守卫旧目录禁止逆向导入新目录）的区域才允许在 ROUTABLE 中标 smoke: false；
// 命中任一 SMOKE_PATHS 或传递闭包的改动一律保留 render (smoke)（Fail-Closed）。
export const SMOKE_PATHS = Object.freeze([...new Set([
  ...GOLDEN_PIXEL_PATHS,
  'tests/ci/smoke-render.mjs',
  'tools/new-film.mjs',
  'tools/film',
  'tools/fonts',
  'tools/qa',
  'tools/lib',
  'tools/run-tests.mjs',
  'tools/env',
  'engine',
  'routes',
  'audio',
  'films/beiming-10s',
  'lab',
  'index.html',
  'fonts',
  'assets',
])].sort());
export function isSmokePath(p) {
  if (typeof p !== 'string' || !p) return false;
  const lower = p.toLowerCase();
  return SMOKE_PATHS.some(sp => {
    const k = sp.replace(/\/+$/, '').toLowerCase();
    return lower === k || lower.startsWith(`${k}/`);
  });
}

// 可分流区域：改到这里受控扩展名的文件（默认 .mjs/.js/.cjs/.py，.claude/skills/ 限 .md）按最长前缀匹配只跑受影响的测试域。domains 是保守上界；
// halves 是 beiming 域受影响的片（缺省两片）；golden / smoke 均缺省 true（Fail-Closed），仅零直达/传递触及 GOLDEN_PIXEL_PATHS / SMOKE_PATHS 的区域允许标 false；
// fileTia 仅在受 beiming/kernel/guard.mjs 严格禁止动态 import() 与旧目录逆向导入的 core/* 五层 DAG 目录开启：存在真实静态反向依赖测试时收窄到文件级受影响域，
// 删除/新增/无静态引用文件或未传图时一律 Fail-Closed 回落到所属区域的 domains / halves 保守上界。
// ci-plan.test.mjs 按仓库真实的静态引用图逐个区域核对 0 漏检，并守卫所有通向 pixelPaths / smokePaths 的路径绝不跳 golden / smoke。
// 不在表里的代码路径一律全量：根配置、工作流、共享脚本、tests/ 下的非测试文件、未知目录，以及 engine/ 整个目录——有跨引用或不确定就 Fail-Closed。
// engine/ 不进表有两个原因：页面在浏览器里加载这些模块，引用图看不到；engine/audio/ 还被出片链以 python -m engine.audio.voice / engine.audio.qa 调用，
// tests/native、tests/offscreen、tests/style、beiming/jobs 的测试都会跑到它（ci-plan.test.mjs 按引用图算出来 12 个域）。
const BEIMING_CORE_DOMAINS = ['beiming', 'beiming-bench', 'chaos', 'ci', 'cli', 'env', 'film', 'invariants', 'offscreen', 'style', 'tools'];
const ROUTE_COMMON_DOMAINS = ['assets', 'audio', 'beiming', 'c-style', 'ci', 'cli', 'env', 'film', 'governance', 'offscreen', 'production', 'qa', 'render', 'routes', 'style', 'tools'];
export const ROUTABLE = {
  'core/api/index/': { domains: ['beiming', 'ci', 'cli', 'core', 'evals', 'tools'], halves: ['b'], golden: false, smoke: false, fileTia: true },
  'core/api/infer/': { domains: ['ci', 'core'], golden: false, smoke: false, fileTia: true },
  'core/api/': { domains: ['beiming', 'ci', 'cli', 'core', 'evals', 'tools'], halves: ['b'], golden: false, smoke: false, fileTia: true },
  // 决定 D23（docs/DECISIONS.md#D23）放行旧目录（engine/offscreen/、tools/）静态引用 core/backends/webgpu/，其依赖 tsl/resources.mjs 与 core/kernel/errors.mjs；
  // 目录级设 golden: true、smoke: true 作为未传 tiaGraph 或回落目录级时的 Fail-Closed 保守上界；
  // 传入 tiaGraph 且命中文件级 TIA 收窄时，由 ci-filter.mjs 按 pixelClosure / smokeClosure 精确判定单个文件是否触发 golden / smoke。
  'core/backends/webgpu/tsl/': { domains: ['beiming', 'c-style', 'ci', 'cli', 'core', 'env', 'film', 'golden', 'native', 'offscreen', 'production', 'qa', 'render', 'style', 'tools'], golden: true, smoke: true, fileTia: true },
  'core/backends/': { domains: ['beiming', 'c-style', 'ci', 'cli', 'core', 'env', 'film', 'golden', 'invariants', 'native', 'offscreen', 'production', 'qa', 'render', 'style', 'tools'], golden: true, smoke: true, fileTia: true },
  'core/comp/': { domains: ['beiming', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  // 决定 D23（docs/DECISIONS.md#D23）放行旧目录（engine/、tools/、routes/）静态引用 core/foundation/；
  // 目录级设 golden: true、smoke: true 作为未传 tiaGraph 或回落目录级时的 Fail-Closed 保守上界；
  // 传入 tiaGraph 且命中文件级 TIA 收窄时，仅位于 pixelClosure / smokeClosure 的出片链路文件触发 golden / smoke，其余独立工具文件不占用自托管槽位。
  'core/foundation/': {
    domains: [
      'agent-layer', 'assets', 'audio', 'beiming', 'c-style', 'chaos', 'ci', 'cli', 'comp', 'core', 'dcc',
      'engine', 'env', 'evals', 'film', 'golden', 'governance', 'invariants', 'native', 'offscreen', 'packages',
      'paint', 'pathtrace', 'production', 'qa', 'render', 'routes', 'site', 'style', 'tools',
    ],
    golden: true, smoke: true, fileTia: true,
  },
  'core/jobs/': { domains: ['beiming', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'invariants', 'offscreen', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/kernel/': { domains: ['beiming', 'c-style', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'golden', 'invariants', 'native', 'offscreen', 'production', 'qa', 'render', 'style', 'tools'], golden: true, smoke: true, fileTia: true },
  'core/media/': { domains: ['beiming', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'packages/audio/': { domains: ['audio', 'beiming', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'packages', 'style', 'tools'], golden: false, smoke: false },
  'audio/': { domains: ['audio', 'cli', 'env', 'film', 'production', 'render', 'tools'], golden: true, smoke: true },
  'beiming/api/': { domains: ['beiming', 'ci', 'cli', 'env', 'film', 'invariants', 'style', 'tools'], golden: false, smoke: false },
  'beiming/jobs/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'beiming/calib/': { domains: ['beiming', 'beiming-bench', 'ci'], golden: false, smoke: false },
  'beiming/infer/': { domains: ['beiming'], halves: ['b'], golden: false, smoke: false },
  'beiming/bench/': { domains: ['beiming', 'beiming-bench', 'ci', 'cli', 'offscreen', 'tools'], halves: ['b', 'c'], golden: false, smoke: false },
  // （render：tests/render/for3d-glb.test.mjs 引用 asset.for3d 卡）
  'beiming/cards/': { domains: [...BEIMING_CORE_DOMAINS, 'render'].sort(), golden: false, smoke: false },
  // （engine：tests/engine/toon-core-parity.test.mjs 拿核心底盘的 toon.mjs 与 engine/shade/toon.js 对）
  'beiming/sources/': { domains: [...BEIMING_CORE_DOMAINS, 'engine'].sort(), golden: false, smoke: false },
  'beiming/verify/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'beiming/observe/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'tools/offscreen/': { domains: ['ci', 'offscreen'], golden: false, smoke: false },
  'tools/policy/': { domains: ['engine', 'tools'], golden: false, smoke: false },
  'tools/release/': { domains: ['ci', 'tools'], golden: false, smoke: false },
  'routes/a-webgl/': { domains: [...ROUTE_COMMON_DOMAINS, 'golden', 'native'].sort(), halves: ['b', 'c'], golden: true, smoke: true },
  'routes/b-native/': { domains: [...ROUTE_COMMON_DOMAINS, 'native'].sort(), halves: ['b', 'c'], golden: false, smoke: true },
  'routes/d-pathtrace/': { domains: [...ROUTE_COMMON_DOMAINS, 'golden', 'pathtrace'].sort(), halves: ['b', 'c'], golden: false, smoke: true },
  '.claude/skills/': { domains: ['agent-layer'], fileRe: /\.md$/i, golden: false, smoke: true },
  'tools/repo-check/rules/agent/': { domains: ['agent-layer', 'c-style', 'env', 'golden', 'governance', 'native', 'production', 'style'], golden: false, smoke: false },
};

// 测试域（domains）与 beiming 分片（halves：null = 两片都跑）→ 某个矩阵要跑的路：认领了这些域的每一片；有域没有任何一片认领、也不在兜底片的
// --skip 清单里（新域、纯单测域）时兜底片也跑；beiming 两片按 halves 收窄；always 的路（windows 的 core）始终跑。
// halves 只收窄「经 beiming 域命中」的那一片：tests-beiming-a 还捎带 qa 全域，只改 qa 时即使 halves 不含 a 也必须跑（否则 qa 没有片认领）。
export function legsFor(legs, domains, halves = null) {
  const needRest = domains.some(d => !legs.some(l => l.domains.includes(d) || l.skip.includes(d)));
  return legs.filter(l => l.always || (l.catchAll ? needRest
    : l.domains.some(d => domains.includes(d) && (d !== 'beiming' || !l.shard || !halves || halves.includes(l.shard)))));
}

const MATRIX_KEYS = ['part', 'tests_args', 'setup_browser', 'require_caps', 'shard', 'shard_domain', 'extra_only', 'needs_python', 'runs_on'];
const matrixOf = legs => legs.map(l => Object.fromEntries(
  MATRIX_KEYS.filter(k => (k === 'needs_python' ? typeof l[k] === 'boolean' : Boolean(l[k]))).map(k => [k, l[k]]),
));   // 空值（core 的 tests_args）不进矩阵；needs_python 保留显式布尔值（false 也透传）
const gateOf = (prefix, legs) => legs.map(l => `${prefix} (${l.part})`).join('\n');

const SMOKE_PARTS = new Set(['smoke', 'golden']);

// 改动 → 三个矩阵的完整计划。full = 全量（push main、workflow_call、不可分流的改动、仓库变量 CI_FULL_ONLY）；
// testOnly = 只改了测试文件：冒烟出片与金标准与它无关，同时跳过 smoke 与 golden；
// needGolden = false（仅直接 PR 命中可分流区域且零路径影响 GOLDEN_PIXEL_PATHS 时）：跳过 golden；
// needSmoke = false（仅直接 PR 命中可分流区域且零路径影响 SMOKE_PATHS 时）：跳过 smoke；
// renderRunner = 'false' | 'true' | 'hybrid'（其余一律 fail-closed 落回 'false'），给 render 矩阵每片写入 runs_on；
// skipRender = true（仅直接 PR 全部改动落在纯 Node 非渲染后端逻辑域且 run_render=false 时）：允许 render 筛选为空时不把 unit/windows 退回全量（render 矩阵仍保底非空）。
export function planCi({ full = false, domains = [], halves = null, testOnly = false, needGolden = true, needSmoke = true, renderRunner = 'false', skipRender = false } = {}) {
  const mode = renderRunner === 'true' || renderRunner === 'hybrid' ? renderRunner : 'false';
  const pick = legs => (full ? legs : legsFor(legs, domains, halves));
  // halves 是 render 的目录归属。Windows 基于独立计时分片，不能照搬 render 的半区。
  const unit = pick(UNIT_LEGS), windows = full ? WINDOWS_LEGS : legsFor(WINDOWS_LEGS, domains);
  const pickedRender = pick(RENDER_LEGS).filter(l => full || (testOnly
    ? !SMOKE_PARTS.has(l.part)
    : ((needGolden || l.part !== 'golden') && (needSmoke || l.part !== 'smoke'))));
  const render = !full && skipRender && !pickedRender.length ? RENDER_LEGS : pickedRender;
  if (!(unit.length && render.length && windows.length)) return planCi({ full: true, renderRunner: mode });
  const renderWithRunner = render.map(l => ({ ...l, runs_on: renderRunsOn(l.part, mode) }));
  return {
    full, test_only: testOnly, need_golden: full ? true : (!testOnly && needGolden), need_smoke: full ? true : (!testOnly && needSmoke),
    unit24: matrixOf(UNIT24_LEGS), unit24_gate: UNIT24_LEGS.map(l => l.part).join('\n'),
    unit: matrixOf(unit), render: matrixOf(renderWithRunner), windows: matrixOf(windows),
    unit_gate: gateOf('unit-shard', unit), render_gate: gateOf('render', renderWithRunner), windows_gate: gateOf('windows-paths', windows),
  };
}

// env-smoke macOS 腿（env-smoke (macos-26)，默认托管 macos-15）fail-closed 精准路径分流规划器：
//   - 非 PR 触发（push / schedule / workflow_dispatch / workflow_call / 未知事件）、CI_FULL_ONLY=true、空变更/非法输入、
//     读树失败或大小写碰撞一律 fail-closed 输出 run_env_smoke_macos=true；
//   - 直接 PR 仅在触及 macOS 装机/环境/原生运行时/工作流/CI 规划/根配置/未知 scripts/ 等真实依赖面时触发 macOS；
//   - Linux (ubuntu-24.04) 与 Windows (windows-2025) 不受本分流影响；
//   - scripts/ 经实查全部 11 个现有文件均为纯 JS 合规 SBOM 扫描器（scripts/license-sbom-guard.mjs、scripts/license-sbom-policy.json、
//     scripts/sbom/*.mjs），与 env-smoke 无关，仅对该已审计合规白名单豁免，其余任意未知 scripts/ 路径一律 fail-closed 触发 macOS。
const ENV_SMOKE_MACOS_ROOT_SAFE_DOCS_LOWER = new Set([
  'agents.md', 'readme.md', 'readme.en.md', 'changelog.md', 'contributing.md',
  'code_of_conduct.md', 'security.md', 'third-party.md', 'license', 'reuse.toml', 'design.md',
]);
export const ENV_SMOKE_MACOS_SENSITIVE_PREFIXES = Object.freeze([
  'tools/env/',
  'tools/ci/',
  'engine/native/',
  'engine/pathtrace/',
  'native/',
  'packages/r3d/',
  'packages/for3d/',
  'beiming/sources/core/path/',
  '.github/workflows/',
  '.github/actions/',
  '.githooks/',
  'tests/ci/',
  'fonts/',
]);
const ENV_SMOKE_MACOS_SENSITIVE_EXACT_RE =
  /^(?:tools\/(?:casebook\.py|smoke-packed-packages\.mjs)|engine\/render\/(?:lib\/gpu|page|native)\.mjs|core\/foundation\/(?:python|ffmpeg|cli|workspace)\.mjs|\.github\/dependabot\.yml)$/i;
const ENV_SMOKE_MACOS_R3D_BACKEND_RE = /^core\/backends\/r3d/i;
const ENV_SMOKE_MACOS_CARGO_DIR_RE = /(?:^|\/)\.cargo\//i;
const ENV_SMOKE_MACOS_SENSITIVE_BASENAME_RE =
  /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|\.npmrc|\.nvmrc|\.node-version|\.python-version|requirements[^/]*\.(?:in|lock|txt)|pyproject\.toml|cargo\.toml|cargo(?:-[^/]*)?\.lock|rust-toolchain(?:\.toml)?|cmake(?:user)?presets\.json|cmakelists\.txt|dockerfile(?:\.[^/]+)?|makefile|brewfile|\.gitattributes)$/i;
// 根 package.json 未声明 npm workspaces，纯 JS 子包（排除 native/WASM 的 packages/r3d 与 packages/for3d）的局部 package.json 不参与根 npm ci 或 setup/doctor
const ENV_SMOKE_MACOS_PURE_JS_PKG_JSON_RE = /^packages\/(?!r3d\/|for3d\/)[^/]+\/package\.json$/i;
const ENV_SMOKE_MACOS_NATIVE_OR_SHELL_EXT_RE =
  /\.(?:sh|bash|zsh|command|rs|c|cc|cpp|cxx|h|hpp|m|mm|metal|swift|gyp|gypi|cmake|podspec|plist|xcconfig|pbxproj|lock)$/i;
const ENV_SMOKE_MACOS_COMPLIANCE_SCRIPTS_RE =
  /^scripts\/(?:license-sbom-(?:guard\.mjs|policy\.json)|sbom\/.+\.(?:mjs|js|cjs|json|md))$/i;
const ENV_SMOKE_MACOS_CASES_SAFE_RE =
  /^cases\/(?:(?:readme|notices|index)\.md|licenses\/[^/]+\.(?:txt|md))$/i;

const sanitizeOneLine = s => String(s ?? '').replace(/[\r\n\0]+/g, ' ').trim();

export function isEnvSmokeMacosSensitivePath(raw, { gitNull = false } = {}) {
  const p = normalizeRepoPath(raw, { gitNull });
  if (!p) return true;
  const lower = p.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (!lower.includes('/')) return !ENV_SMOKE_MACOS_ROOT_SAFE_DOCS_LOWER.has(lower);
  if (ENV_SMOKE_MACOS_SENSITIVE_PREFIXES.some(pre => lower.startsWith(pre))) return true;
  if (ENV_SMOKE_MACOS_SENSITIVE_EXACT_RE.test(lower)) return true;
  if (ENV_SMOKE_MACOS_R3D_BACKEND_RE.test(lower)) return true;
  if (ENV_SMOKE_MACOS_CARGO_DIR_RE.test(lower)) return true;
  if (ENV_SMOKE_MACOS_SENSITIVE_BASENAME_RE.test(base)) return true;
  if (base === 'package.json' && !ENV_SMOKE_MACOS_PURE_JS_PKG_JSON_RE.test(lower)) return true;
  if (ENV_SMOKE_MACOS_NATIVE_OR_SHELL_EXT_RE.test(lower)) return true;
  if (lower.startsWith('scripts/')) return !ENV_SMOKE_MACOS_COMPLIANCE_SCRIPTS_RE.test(lower);
  if (lower.startsWith('cases/')) return !ENV_SMOKE_MACOS_CASES_SAFE_RE.test(lower);
  return false;
}

export function planEnvSmokeMacos(paths, {
  eventName = 'pull_request',
  ciFullOnly = false,
  full = false,
  treeError = false,
  caseCollisions = [],
  gitNull = false,
} = {}) {
  if (ciFullOnly === true || ciFullOnly === 'true') {
    return { run_env_smoke_macos: true, env_smoke_macos_reason: 'CI_FULL_ONLY=true（强制运行 macOS env-smoke）', macos_blocking: [] };
  }
  if (full) {
    const ev = sanitizeOneLine(eventName || 'full');
    return { run_env_smoke_macos: true, env_smoke_macos_reason: `全量模式触发（event=${ev}，强制运行 macOS env-smoke）`, macos_blocking: [] };
  }
  if (eventName !== 'pull_request' && eventName !== 'pull_request_target') {
    const ev = sanitizeOneLine(eventName || 'unknown');
    return { run_env_smoke_macos: true, env_smoke_macos_reason: `非 PR 触发事件（${ev}，强制运行 macOS env-smoke）`, macos_blocking: [] };
  }
  if (treeError) {
    return { run_env_smoke_macos: true, env_smoke_macos_reason: 'fail-closed: 无法读取目标树清单（强制运行 macOS env-smoke）', macos_blocking: [] };
  }
  if (Array.isArray(caseCollisions) && caseCollisions.length > 0) {
    return {
      run_env_smoke_macos: true,
      env_smoke_macos_reason: 'fail-closed: 检测到大小写不敏感路径冲突（强制运行 macOS env-smoke）',
      macos_blocking: caseCollisions.map(c => c?.path ?? String(c)),
    };
  }
  if (!Array.isArray(paths)) {
    return { run_env_smoke_macos: true, env_smoke_macos_reason: 'fail-closed: 变更路径列表缺失或非法（强制运行 macOS env-smoke）', macos_blocking: [] };
  }
  const cleaned = [];
  for (const raw of paths) {
    if (typeof raw !== 'string') {
      return { run_env_smoke_macos: true, env_smoke_macos_reason: 'fail-closed: 变更路径包含非字符串条目（强制运行 macOS env-smoke）', macos_blocking: [] };
    }
    if (raw.length > 0) cleaned.push(raw);
  }
  if (!cleaned.length) {
    return { run_env_smoke_macos: true, env_smoke_macos_reason: 'fail-closed: 空变更路径列表（强制运行 macOS env-smoke）', macos_blocking: [] };
  }
  const blocking = cleaned.filter(p => isEnvSmokeMacosSensitivePath(p, { gitNull }));
  if (blocking.length) {
    const preview = blocking.slice(0, 3).map(sanitizeOneLine).join(', ');
    const more = blocking.length > 3 ? ` 等 ${blocking.length} 项` : '';
    return {
      run_env_smoke_macos: true,
      env_smoke_macos_reason: `命中 macOS 敏感路径（${preview}${more}）`,
      macos_blocking: blocking,
    };
  }
  return {
    run_env_smoke_macos: false,
    env_smoke_macos_reason: `直接 PR 变更（${cleaned.length} 个文件）零触及 macOS 环境/装机/原生运行时/工作流/根配置路径`,
    macos_blocking: [],
  };
}

export { domainOf };
