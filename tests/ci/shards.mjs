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
//     * tests-rest-a 跑 engine / beiming-api / offscreen（约 224s，浅克隆 fetch-depth: 1）；
//     * tests-rest-b 兜底其余各域（约 233s，保留 --skip 兜底与 fetch-depth: 0 覆盖 tools/golden）；
//   - Python 3.12 音频文件仍由 render (tests-audio-a/b) 与 windows-paths (tests-audio-py-a/b/c) 双平台 100% 覆盖。
export const UNIT_LEGS = [
  leg('tests-beiming', { only: ['beiming', 'audio'], extra_args: '--kind node' }),
  leg('tests-media', { only: ['env', 'beiming-bench', 'film'] }),
  leg('tests-ci', { only: ['ci'] }),
  leg('tests-rest-a', { only: ['engine', 'beiming-api', 'offscreen'] }),
  leg('tests-rest-b', { skip: ['beiming', 'audio', 'env', 'beiming-bench', 'film', 'ci', 'engine', 'beiming-api', 'offscreen'] }),
];

// Run 49090693069：ci 独占 240s，其余域合计约 90s。快照测试独立后 ci 内可并行。
export const UNIT24_LEGS = [
  leg('unit-node24-a', { only: ['ci'] }),
  leg('unit-node24-b', { only: ['agent-layer', 'assets', 'beiming-bench', 'chaos', 'cli', 'dcc', 'evals', 'governance', 'invariants', 'lab', 'packages', 'pathtrace', 'routes'] }),
];

const HEAVY = { setup_browser: true, require_caps: 'browser,ffmpeg,python' };
// render（Node 24，软件渲染）：按实测耗时降序排列（LPT scheduling 置顶最慢分片，消灭尾部排队）；
// 原 smoke 拆为独立并行的 golden（--only golden --golden-jobs 4）与 smoke（--only a,c,b,b-render,d-render,beiming --parallel 2），
// 其余 10 路只跑依赖浏览器或 FFmpeg 的媒体/渲染测试域（audio 按 splitAudioPy 均衡拆分为 tests-audio-a/b，tests-audio-a 捎带 audio:node；
// 原 tests-rest 336s 按 LPT 均衡拆为 tests-rest-a [film,offscreen,style ~166s] 与 tests-rest-b [--skip 兜底 ~170s，保留 fetch-depth: 0]，均留在免费托管 ubuntu-24.04），纯单测域在 unit-node24。
export const RENDER_LEGS = [
  leg('golden', { always: true, setup_browser: true }),   // tests/ci/smoke-render.mjs --only golden --golden-jobs 4（只改测试文件时不跑）
  leg('smoke', { always: true, setup_browser: true }),    // tests/ci/smoke-render.mjs --only a,c,b,b-render,d-render,beiming（只改测试文件时不跑）
  leg('tests-beiming-a', { only: ['beiming'], shard: 'a', extra_only: ['qa'], shard_domain: 'beiming', ...HEAVY }),
  leg('tests-engine-a', { only: ['engine'], shard: 'a', shard_domain: 'engine', ...HEAVY }),
  leg('tests-engine-b', { only: ['engine'], shard: 'b', shard_domain: 'engine', ...HEAVY }),
  leg('tests-render-env', { only: ['render', 'env'], ...HEAVY }),
  leg('tests-beiming-b', { only: ['beiming'], shard: 'b', shard_domain: 'beiming', ...HEAVY }),
  leg('tests-rest-a', { only: ['film', 'offscreen', 'style'], ...HEAVY }),
  leg('tests-rest-b', { skip: ['beiming', 'beiming-api', 'audio', 'engine', 'qa', 'render', 'env', ...UNIT24_LEGS.flatMap(l => l.domains), 'film', 'offscreen', 'style'], ...HEAVY }),
  leg('tests-audio-a', { only: ['audio'], shard: 'a', shard_domain: 'audio', ...HEAVY }),
  leg('tests-audio-b', { only: ['audio'], extra_args: '--kind python', shard: 'b', shard_domain: 'audio', ...HEAVY }),
  leg('tests-beiming-api', { only: ['beiming-api'], ...HEAVY }),
];

// render 矩阵的运行器路由常量：默认托管 ubuntu-24.04；ENABLE_ISOLATED_CI_RUNNERS=true 时全部 12 路走隔离自托管容器；
// ENABLE_ISOLATED_CI_RUNNERS=hybrid 时全量计划占用五槽；收窄计划保留原路由，避免独立模块改动新增自托管任务。
export const RENDER_HOSTED_RUNS_ON = 'ubuntu-24.04';
export const RENDER_ISOLATED_RUNS_ON = Object.freeze(['self-hosted', 'linux', 'x64', 'ci-isolated-cpu']);
export const RENDER_HYBRID_ISOLATED_PARTS = Object.freeze(['golden', 'smoke', 'tests-audio-a', 'tests-beiming-a', 'tests-beiming-b']);
const HYBRID_ISOLATED_SET = new Set(RENDER_HYBRID_ISOLATED_PARTS);

export function renderRunsOn(part, mode = 'false', full = true) {
  if (mode === 'true') return [...RENDER_ISOLATED_RUNS_ON];
  if (mode === 'hybrid' && HYBRID_ISOLATED_SET.has(part) && (full || part !== 'tests-beiming-b')) return [...RENDER_ISOLATED_RUNS_ON];
  return RENDER_HOSTED_RUNS_ON;
}

// Windows 实测（49090693069）：慢路先入队。--skip 兜底独立保留完整历史和字体。
const winLeg = (part, opts = {}) => leg(part, { needs_python: true, ...opts });
export const WINDOWS_LEGS = [
  winLeg('core', { always: true }),
  ...['a', 'b', 'c'].map(shard => winLeg(`tests-audio-py-${shard}`, { only: ['audio'], extra_args: '--kind python', shard, shard_domain: 'audio' })),
  ...['a', 'b'].map(shard => winLeg(`tests-rest-${shard}`, { only: ['ci'], shard, shard_domain: 'ci' })),
  ...['a', 'b'].map(shard => winLeg(`tests-beiming-${shard}`, { only: ['beiming'], shard, shard_domain: 'beiming' })),
  winLeg('tests-offscreen', { only: ['offscreen'], needs_python: false }),
  // 按域 LPT：109+49+30+6 vs 72+59+42+12+6（秒）。
  winLeg('tests-core-media-a', { only: ['engine', 'film', 'comp', 'site'] }),
  winLeg('tests-core-media-b', { only: ['env', 'c-style', 'cli', 'render', 'style'] }),
  winLeg('tests-api-prod', { only: ['beiming-api', 'production', 'qa', 'governance', 'invariants', 'native', 'lab', 'assets', 'packages', 'pathtrace', 'routes', 'audio'], extra_args: '--kind node' }),
  winLeg('tests-other', { skip: ['audio', 'beiming', 'offscreen', 'beiming-bench', 'agent-layer', 'engine', 'film', 'render', 'env', 'cli', 'c-style', 'comp', 'style', 'site', 'beiming-api', 'production', 'qa', 'governance', 'invariants', 'native', 'lab', 'assets', 'packages', 'pathtrace', 'routes', 'ci'] }),
  winLeg('tests-bench', { only: ['beiming-bench', 'agent-layer'] }),
];

// Windows unittest 的 Ran ... in ...s（49090693069 与 49089820062 平均，取整）。
export const AUDIO_PY_HEAVY_WEIGHTS = Object.freeze({
  'test_audio_stream.py': 419,
  'test_audio_vo_stream.py': 194,
  'test_audio_cuecheck.py': 146,
  'test_audio_beiming.py': 133,
  'test_route_templates_real_first.py': 132,
  'test_audio_qa.py': 89,
  'test_audio_bne.py': 54,
  'test_check.py': 45,
  'test_audio_editorial.py': 42,
  'test_music_gen_suno.py': 40,
  'test_timeline.py': 35,
  'test_sync_kernel.py': 35,
  'test_audio_foundry.py': 34,
  'test_music_gen.py': 30,
  'test_cold_start_sfx.py': 28,
  'test_audio_voice.py': 21,
  'test_scissors_vocab_masking.py': 18,
  'test_verify_provenance.py': 18,
  'test_audio_director.py': 17,
  'test_composer.py': 15,
  'test_sfx_vocab.py': 10,
  'test_audio_spotting.py': 8,
});
export const audioWeight = file => AUDIO_PY_HEAVY_WEIGHTS[file.split('/').at(-1)] ?? 1;

function splitLpt(files, weightOf, parts, cap = Infinity) {
  const bins = parts.map(part => ({ part, files: [], load: 0 }));
  const compare = (a, b) => a.load - b.load || a.files.length - b.files.length;
  for (const file of [...files].sort().sort((a, b) => weightOf(b) - weightOf(a))) {
    const bin = bins.filter(b => b.files.length < cap).sort(compare)[0];
    bin.files.push(file);
    bin.load += weightOf(file);
  }
  return Object.fromEntries(bins.map(b => [b.part, b.files.sort()]));
}

export function splitAudioPy(files, parts = ['a', 'b']) {
  return splitLpt(files, audioWeight, parts, Math.ceil(files.length / parts.length));
}

// Windows spec 日志按测试文件/目录累计。observe 的串行探针单独就要 120s，须与 jobs、sources 分开。
const WIN_BEIMING = { jobs: 135, kernel: 128, observe: 127, sources: 112, cards: 90, verify: 35, calib: 5, infer: 2, comp: 2, host: 1 };
const WIN_CI = {
  'pre-push-policy': 209, 'pre-push-snapshot': 214, 'run-tests': 55, workflows: 20,
  shards: 10, 'smoke-render': 10, 'check-all': 8, 'ci-filter': 7, 'ci-plan': 6, 'conformance-filter': 6,
};
export function splitWindows(domain, files) {
  const parts = WINDOWS_LEGS.filter(l => l.shard_domain === domain).map(l => l.shard);
  if (domain === 'audio') return splitAudioPy(files, parts);
  if (domain === 'ci') return splitLpt(files, f => WIN_CI[f.split('/').at(-1).replace(/\.test\.mjs$/, '')] ?? 1, parts);
  if (domain !== 'beiming') throw new Error(`不支持的 Windows 分片域 ${domain}`);
  const dir = f => f.split('/')[1];
  const groups = splitLpt(new Set(files.map(dir)), d => WIN_BEIMING[d] ?? 1, parts);
  return Object.fromEntries(parts.map(p => [p, files.filter(f => groups[p].includes(dir(f))).sort()]));
}

// engine:node 域分片（render 矩阵）：显式重文件隔离（heavy-file isolation sharding）+ 其余文件稳定分配。
// Run 47697494748 实测：盲目奇偶二分把三个最重的浏览器测试全堆进 b 片（r187-look-regression ~300s、gpu ~45s、r187-toon-regression ~15s），
// 导致 tests-engine-a 只有 8s、tests-engine-b 304s（38 倍失衡）。现在把最重的 r187-look-regression 独占 a 片（不与其他重型浏览器测试争抢
// CPU / SwiftShader），其余全部文件（含 gpu 与 toon 两个次重文件）按稳定路径序归 b 片：a ∪ b 恒为全集（0 遗漏）、a ∩ b = ∅（0 重复）、
// 与输入顺序无关，且未来新增的 engine 文件自动落入 b 片永不遗漏。
export const ENGINE_HEAVY_ISOLATED = ['engine/look/r187-look-regression.test.mjs'];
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

// beiming 域分片：按一级子目录分两片。BEIMING_WEIGHT 是 main 一次实跑里各目录的串行耗时之和（秒，Node 组并发约 3 路）：
// a 片 694 秒（最长单文件 m1a-cards 324 秒是它的墙钟下限）、b 片 724 秒（含串行名单的 6 个文件 77 秒），两片墙钟都在 5 到 6 分钟。
// 没列到的新目录落 b，不会漏；shards.test.mjs 用这份耗时核平衡，出现没登记的目录会红：挪目录、记下耗时后再改这里。
export const BEIMING_WEIGHT = { cards: 613.2, comp: 279.1, sources: 274.1, jobs: 97.1, calib: 81.0, kernel: 26.7, verify: 21.0, observe: 18.8, host: 6.2, infer: 1.1 };
export const BEIMING_SPLIT = { a: ['cards', 'calib'] };
export const beimingHalf = file => (BEIMING_SPLIT.a.includes(file.split('/')[1]) ? 'a' : 'b');
export function splitBeiming(files) {
  const out = { a: [], b: [] };
  for (const f of files) out[beimingHalf(f)].push(f);
  return out;
}

// 只改测试文件时只跑它所在的域与分片，前提是没有别的域（或 beiming 另一片）的测试把它当数据读。下面两类改到一律全量：
// 源码目录里的自检（*selftest.test.mjs：beiming/kernel、beiming/api 的测试会读它们），以及 tests/ci/run-tests.test.mjs / shards.mjs 按路径点名的几个测试文件。
// ci-plan.test.mjs 按仓库真实的引用图核对：出现新的「被别的域读的测试文件」就红
export const DISCOVERED_TEST_RE = /(?:^|\/)(?:[^/]*\.test\.(?:mjs|js|cjs)|test_[^/]*\.py)$/i;
export const TEST_ALWAYS_FULL_RE = /selftest\.test\.mjs$/i;
export const TESTS_READ_BY_OTHERS = ['beiming/api/api.test.mjs', 'beiming/cards/m1a-cards.test.mjs', 'engine/audio/test_audio.py', 'engine/look/look.test.mjs', 'engine/look/r187-look-regression.test.mjs', 'lab/regress.test.mjs'];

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
const BEIMING_CORE_DOMAINS = ['beiming', 'beiming-api', 'beiming-bench', 'chaos', 'ci', 'cli', 'env', 'film', 'invariants', 'offscreen', 'style', 'tools'];
const ROUTE_COMMON_DOMAINS = ['assets', 'audio', 'beiming', 'c-style', 'ci', 'cli', 'env', 'film', 'governance', 'offscreen', 'production', 'qa', 'render', 'routes', 'style', 'tools'];
export const ROUTABLE = {
  'core/api/index/': { domains: ['beiming', 'ci', 'core', 'evals', 'tools'], halves: ['b'], golden: false, smoke: false, fileTia: true },
  'core/api/infer/': { domains: ['ci', 'core'], golden: false, smoke: false, fileTia: true },
  'core/api/': { domains: ['beiming', 'ci', 'core', 'evals', 'tools'], halves: ['b'], golden: false, smoke: false, fileTia: true },
  'core/backends/webgpu/tsl/': { domains: ['beiming', 'ci', 'core', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/backends/': { domains: ['beiming', 'beiming-api', 'ci', 'cli', 'core', 'env', 'film', 'invariants', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/comp/': { domains: ['beiming', 'beiming-api', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/foundation/': { domains: ['beiming', 'beiming-api', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'packages', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/jobs/': { domains: ['beiming', 'chaos', 'ci', 'core', 'env', 'evals', 'invariants', 'tools'], halves: ['b'], golden: false, smoke: false, fileTia: true },
  'core/kernel/': { domains: ['beiming', 'beiming-api', 'chaos', 'ci', 'cli', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'core/media/': { domains: ['beiming', 'beiming-api', 'chaos', 'ci', 'core', 'env', 'film', 'invariants', 'offscreen', 'style', 'tools'], golden: false, smoke: false, fileTia: true },
  'packages/audio/': { domains: ['audio', 'beiming', 'beiming-api', 'chaos', 'ci', 'core', 'env', 'evals', 'film', 'invariants', 'offscreen', 'packages', 'style', 'tools'], golden: false, smoke: false },
  'audio/': { domains: ['audio', 'env', 'film', 'production', 'render'], golden: true, smoke: true },
  'beiming/api/': { domains: ['beiming', 'beiming-api', 'ci', 'env', 'film', 'invariants', 'style', 'tools'], golden: false, smoke: false },
  'beiming/jobs/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'beiming/calib/': { domains: ['beiming', 'beiming-bench', 'ci'], golden: false, smoke: false },
  'beiming/infer/': { domains: ['beiming'], halves: ['b'], golden: false, smoke: false },
  'beiming/bench/': { domains: ['beiming', 'beiming-api', 'beiming-bench', 'ci', 'cli', 'offscreen', 'tools'], halves: ['b'], golden: false, smoke: false },
  // （render：tests/render/forma-glb.test.mjs 引用 asset.forma 卡）
  'beiming/cards/': { domains: [...BEIMING_CORE_DOMAINS, 'render'].sort(), golden: false, smoke: false },
  // （engine：tests/engine/toon-core-parity.test.mjs 拿核心底盘的 toon.mjs 与 engine/shade/toon.js 对）
  'beiming/sources/': { domains: [...BEIMING_CORE_DOMAINS, 'engine'].sort(), golden: false, smoke: false },
  'beiming/verify/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'beiming/observe/': { domains: BEIMING_CORE_DOMAINS, golden: false, smoke: false },
  'tools/offscreen/': { domains: ['ci', 'offscreen'], golden: false, smoke: false },
  'tools/policy/': { domains: ['engine', 'tools'], golden: false, smoke: false },
  'tools/release/': { domains: ['ci', 'tools'], golden: false, smoke: false },
  'routes/a-webgl/': { domains: [...ROUTE_COMMON_DOMAINS, 'golden', 'native'].sort(), halves: ['b'], golden: true, smoke: true },
  'routes/b-native/': { domains: [...ROUTE_COMMON_DOMAINS, 'native'].sort(), halves: ['b'], golden: false, smoke: true },
  'routes/d-pathtrace/': { domains: [...ROUTE_COMMON_DOMAINS, 'golden', 'pathtrace'].sort(), halves: ['b'], golden: false, smoke: true },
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
  const renderWithRunner = render.map(l => ({ ...l, runs_on: renderRunsOn(l.part, mode, full) }));
  return {
    full, test_only: testOnly, need_golden: full ? true : (!testOnly && needGolden), need_smoke: full ? true : (!testOnly && needSmoke),
    unit24: matrixOf(UNIT24_LEGS), unit24_gate: UNIT24_LEGS.map(l => l.part).join('\n'),
    unit: matrixOf(unit), render: matrixOf(renderWithRunner), windows: matrixOf(windows),
    unit_gate: gateOf('unit-shard', unit), render_gate: gateOf('render', renderWithRunner), windows_gate: gateOf('windows-paths', windows),
  };
}

export { domainOf };
