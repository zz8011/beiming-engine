// tests/ci/shards.mjs 的 ROUTABLE（可分流区域）与 ci-filter.mjs 的分流计划。全部离线：只读仓库文件，不跑任何渲染测试。
// 1) Fail-Closed：根配置、工作流与共享脚本、未知目录与文件、engine、tests 下的非测试文件、区域里的非代码文件、自检文件、空输入、读不到目标树一律全量；
//    五个可分流区域与「只改测试文件」精确命中对应的分片；
// 2) 跨模块依赖：按仓库真实的引用图核对 ROUTABLE 是保守上界（波及到的测试域与 beiming 分片都在表里，0 漏检），每个区域都有测试盯着；
//    被别的域的测试当数据读的测试文件，必须在「改到一律全量」的清单里（否则只跑它自己的分片会漏掉读它的测试）；
// 3) Property-Based Test：固定种子生成 160 组改动（单域 / 跨域 / 未知目录 / 根配置 / 嵌套路径），逐组断言 0 漏检、0 误降级，末尾打印真实组数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { classifyCiPaths, isPureDocOrSitePath, isPureBackendNodePath, DISCOVERED_TEST_RE, PURE_BACKEND_NODE_PREFIXES } from './ci-filter.mjs';
import { GOLDEN_PIXEL_PATHS, ROUTABLE, TEST_ALWAYS_FULL_RE, TESTS_READ_BY_OTHERS, isGoldenPixelPath, planCi, splitBeiming, splitEngine, splitAudioPy, beimingHalf, domainOf } from './shards.mjs';
import { discover, OPT_IN_DOMAINS } from '../../tools/run-tests.mjs';
import { REPO } from './helpers.mjs';

const MATRICES = ['unit', 'render', 'windows'];
const FULL = planCi({ full: true });
const partsOf = (plan, m) => plan[m].map(l => l.part).join(' ');
const textOf = plan => MATRICES.map(m => partsOf(plan, m)).join(' | ');
// 默认 CI 会跑的测试文件（不含按需运行的域）；每一路在全量计划里实际会跑哪些文件（与 run-tests 的 --only / --skip、shard-tests 的分片同义）
const SUITES = discover(REPO).filter(s => !OPT_IN_DOMAINS.has(s.domain));
const DEFAULT = new Set(SUITES.flatMap(s => s.files));
const filesOf = ({ tests_args: args, shard, shard_domain, extra_only }) => {
  if (!args) return new Set();
  const tokens = args.split(/\s+/);
  const [flag, list] = tokens;
  const kindIdx = tokens.indexOf('--kind');
  const kind = kindIdx >= 0 ? tokens[kindIdx + 1] : null;
  const claimed = SUITES.filter(s => ((flag === '--only') === list.split(',').includes(s.domain)) && (!kind || s.kind === kind));
  // extra_only：同一路 shard-tests.mjs 额外整域捎带跑的 Node 套件（render tests-beiming-a 的 qa），不按 shard 再分
  const extras = SUITES.filter(s => s.kind === 'node' && (extra_only ?? '').split(',').includes(s.domain));
  return new Set([...claimed, ...extras].flatMap(s => (shard && s.domain === shard_domain)
    ? (s.id === 'beiming:node' ? splitBeiming(s.files)[shard] : s.id === 'engine:node' ? splitEngine(s.files)[shard] : s.id === 'audio:python' ? splitAudioPy(s.files)[shard] : s.files)
    : s.files));
};
const FILES = Object.fromEntries(MATRICES.map(m => [m, FULL[m].map(l => [l.part, filesOf(l)])]));

// oracle：按仓库真实的 import 图算「改一条路径会波及哪些测试」。测试 T 受路径 p 影响 = T 的传递闭包里有文件等于 p 或在 p/ 下。
// 闭包 = 相对 import / require / new URL(…, import.meta.url)、Python 的包内 import（含 python -m pkg.mod 这类点分模块名），
// 加上能对上已跟踪文件的字符串字面量（指向代码文件时继续传递）。
// 静态口径看不到计算式的动态导入、页面在浏览器里加载的模块、按目录枚举文件的测试，所以 engine/、tests/ 下的非测试文件、工作流与共享脚本不进 ROUTABLE
function oracle() {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(ls.status, 0, `读不到 git 文件清单：${ls.stderr}`);
  const tracked = new Set([...ls.stdout.split('\0'), ...DEFAULT].filter(Boolean));   // 新加还没提交的测试文件也要算进来
  const code = new Map([...tracked].filter(f => /\.(?:mjs|js|cjs|py)$/.test(f) && !/^(?:cases|node_modules|out|\.venv)\//.test(f)).map(f => [f, fs.readFileSync(path.join(REPO, f), 'utf8')]));
  const isPy = f => f.endsWith('.py');
  const pyTarget = (f, spec) => {
    let base = '';
    if (spec[0] === '.') { const n = spec.match(/^\.+/)[0].length; base = path.posix.normalize(path.posix.join(path.posix.dirname(f), ...Array(n - 1).fill('..'))); spec = spec.slice(n); }
    const words = spec.split('.');
    for (let i = words.length; i > 0; i--) {
      const b = [base, ...words.slice(0, i)].filter(Boolean).join('/');
      if (code.has(`${b}/__init__.py`)) return `${b}/__init__.py`;
      if (code.has(`${b}.py`)) return `${b}.py`;
    }
    return null;
  };
  const jsTarget = (f, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
    return ['', '.js', '.mjs', '.cjs', '/index.js', '/index.mjs'].map(e => base + e).find(c => code.has(c)) ?? null;
  };
  const IMPORT_RE = /(?:^|[^\w$])(?:import|export)\s*(?:[\s\S]*?\sfrom\s*)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)|new URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g;
  const PY_RE = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
  const deps = new Map(), refs = new Map();
  for (const [f, src] of code) {
    const out = new Set(), literals = new Set();
    const specs = isPy(f) ? [...src.matchAll(PY_RE)].map(m => m[1] || m[2]) : [...src.matchAll(IMPORT_RE)].map(m => m[1] || m[2] || m[3] || m[4]);
    for (const s of specs) { const x = isPy(f) ? pyTarget(f, s) : jsTarget(f, s); if (x) out.add(x); }
    for (const m of src.matchAll(/["'`]([^"'\n]{3,200})["'`]/g)) {
      const s = m[1], rel = /^\.\.?\//.test(s) ? path.posix.normalize(path.posix.join(path.posix.dirname(f), s)) : s;
      if (tracked.has(rel)) { literals.add(rel); if (code.has(rel)) out.add(rel); }
      else if (/^[a-z]\w*(?:\.\w+)+$/.test(s)) { const x = pyTarget(f, s); if (x) out.add(x); }
    }
    deps.set(f, out); refs.set(f, literals);
  }
  const reach = f => { const acc = new Set([f]); for (const q = [f]; q.length;) for (const d of deps.get(q.pop()) ?? []) if (!acc.has(d)) { acc.add(d); q.push(d); } return acc; };
  const seen = new Map([...DEFAULT].map(t => { const s = reach(t); for (const x of s) for (const r of refs.get(x) ?? []) s.add(r); return [t, s]; }));
  const hit = (t, p) => { const k = p.replace(/\/$/, ''); return [...seen.get(t)].some(x => x === k || x.startsWith(`${k}/`)); };
  // 金标准像素路径传递闭包：所有在 GOLDEN_PIXEL_PATHS 或 tools/baseline/ 下的非测试文件及其静态代码传递依赖与引用
  const pixelClosure = new Set();
  const isPixelSeed = f => (isGoldenPixelPath(f) || f.startsWith('tools/baseline/')) && !DISCOVERED_TEST_RE.test(f);
  for (const f of tracked) if (isPixelSeed(f)) pixelClosure.add(f);
  for (const f of [...pixelClosure]) {
    if (!code.has(f)) continue;
    for (const x of reach(f)) {
      pixelClosure.add(x);
      for (const r of refs.get(x) ?? []) pixelClosure.add(r);
    }
  }
  return { tracked, tests: [...DEFAULT], hit, reads: (t, u) => seen.get(t).has(u), pixelClosure };
}
const ORACLE = oracle();

test('Fail-Closed：下列任何一条路径都让三个矩阵回到全量（route=null、plan.full、run_render）', () => {
  const FULL_ONLY = [
    'package.json', 'package-lock.json', 'requirements.in', 'requirements.lock', 'requirements.txt', '.gitattributes', '.npmrc',
    '.github/workflows/ci.yml', '.github/workflows/release.yml', 'tools/run-tests.mjs', 'tests/ci/helpers.mjs', 'tests/ci/shards.mjs', 'tests/audio/suite.json',
    'engine/render/page.mjs', 'engine/offscreen/tsl/x.mjs', 'engine/shade/x.js', 'engine/audio/scope.py', 'engine/audio/README.md',
    'unknown-pkg/x.mjs', 'newdir/deep/nested/file.py', 'tools2/x.mjs', 'beiming/newdir/x.mjs', 'tests/ci/new-helper.mjs', 'films/x/src/a.mjs', 'routes/c-style/x.mjs', 'lab/x.mjs',
    'audio/README.md', 'audio/requirements.in', 'beiming/api/README.md', 'beiming/jobs/contracts/x.json', 'beiming/calib/data.json', 'beiming/cards/x.json',
    'core/unknown/x.mjs', 'core/foundation/README.md', 'core/backends/x.ts', 'packages/audio/data.json',
    'routes/a-webgl/template/x.json', 'routes/d-pathtrace/template/x.ts', '.claude/skills/evil.mjs', 'tools/repo-check/rules/agent/x.json',
    'beiming/cards/two-d/overlay-title/selftest.test.mjs', 'beiming/cards/camera/fit/blender_selftest.test.mjs', 'engine/audio/test_audio.py',
    'audio\0evil', 'audio\\x.mjs', '../audio/x.mjs', '/audio/x.mjs', 'audio//x.mjs', 'audio/x.mjs/', 'audio/CON.mjs', 'Audio/x.MJS',
  ];
  for (const p of FULL_ONLY) {
    const r = classifyCiPaths([p], { gitNull: true });
    assert.equal(r.route, null, p);
    assert.ok(r.plan.full && r.run_render, p);
  }
  // 可分流的路径混进一条不可分流的、空输入、读不到目标树、大小写冲突（仓库里已有 audio/X.mjs，这次又提交 audio/x.mjs）：同样全量。
  // push main / workflow_call / CI_FULL_ONLY=true 走 --full（workflows.test.mjs 守卫）
  for (const r of [classifyCiPaths(['audio/x.mjs', 'newdir/y.mjs']), classifyCiPaths([]), classifyCiPaths(['audio/x.mjs'], { treeError: true }), classifyCiPaths(['audio/x.mjs'], { gitNull: true, treePaths: ['audio/X.mjs', 'audio/x.mjs'] })]) assert.deepEqual(r.plan, FULL);
  assert.deepEqual(MATRICES.map(m => partsOf(FULL, m)), [
    'tests-beiming tests-media tests-ci tests-rest',
    'golden smoke tests-beiming-a tests-engine-a tests-engine-b tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b tests-beiming-api',
    'core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-bench tests-audio-py-b tests-offscreen tests-api-prod',
  ]);
  // 命中 windows_blocking 但不在 blocking 内的路径（如 site/dev/stage/check.mjs）混入可分流路径时，windows 矩阵强制回退全量兜底
  const winFallback = classifyCiPaths(['beiming/infer/x.mjs', 'site/dev/stage/check.mjs']);
  assert.equal(partsOf(winFallback.plan, 'unit'), 'tests-beiming');
  assert.equal(partsOf(winFallback.plan, 'render'), 'smoke tests-beiming-b');
  assert.deepEqual(winFallback.plan.windows, FULL.windows, '存在仅命中 windows_blocking 的路径时 windows 矩阵必须全量兜底');
  assert.equal(winFallback.plan.windows_gate, FULL.windows_gate, 'windows_gate 同步回退全量');
  const winFallbackTestOnly = classifyCiPaths(['beiming/infer/x.test.mjs', 'site/dev/stage/check.mjs']);
  assert.equal(winFallbackTestOnly.route.testOnly, true);
  assert.equal(partsOf(winFallbackTestOnly.plan, 'render'), 'tests-beiming-b');
  assert.deepEqual(winFallbackTestOnly.plan.windows, FULL.windows, '只改测试混入 site/dev 脚本时 windows 矩阵同样全量兜底');
  assert.equal(winFallbackTestOnly.plan.windows_gate, FULL.windows_gate);
});

test('精确命中：可分流区域（含 golden pixelPaths 门控）与「只改测试文件」只跑受影响的分片（unit | render | windows）', () => {
  const x = area => `${area}x.mjs`;
  for (const [p, want] of [
    [x('audio/'), 'tests-beiming tests-media tests-rest | golden smoke tests-render-env tests-rest tests-audio-a tests-audio-b | core tests-core-media tests-audio-py-a tests-audio-py-b tests-api-prod'],
    [x('beiming/api/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-api-prod'],
    [x('beiming/jobs/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-bench tests-offscreen tests-api-prod'],
    [x('beiming/calib/'), 'tests-beiming tests-media tests-ci | smoke tests-beiming-a tests-beiming-b | core tests-beiming tests-rest tests-bench'],
    [x('beiming/infer/'), 'tests-beiming | smoke tests-beiming-b | core tests-beiming'],
    [x('tools/offscreen/'), 'tests-ci tests-rest | smoke tests-rest | core tests-rest tests-offscreen'],
    [x('beiming/bench/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-bench tests-offscreen tests-api-prod'],
    [x('beiming/cards/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-bench tests-offscreen tests-api-prod'],
    [x('routes/a-webgl/'), 'tests-beiming tests-media tests-ci tests-rest | golden smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-audio-py-b tests-offscreen tests-api-prod'],
    [x('routes/b-native/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-audio-py-b tests-offscreen tests-api-prod'],
    [x('routes/d-pathtrace/'), 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-audio-py-b tests-offscreen tests-api-prod'],
    ['.claude/skills/demo/SKILL.md', 'tests-rest | smoke | core tests-bench'],
    ['tools/repo-check/rules/agent/x.mjs', 'tests-media tests-rest | smoke tests-render-env tests-rest | core tests-rest tests-core-media tests-bench tests-api-prod'],
    [x('beiming/api/') + ' docs/a.md', textOf(planCi({ ...ROUTABLE['beiming/api/'], needGolden: false }))],
    ['beiming/jobs/x.test.mjs', 'tests-beiming | tests-beiming-b | core tests-beiming'],
    ['beiming/cards/x.test.mjs', 'tests-beiming | tests-beiming-a | core tests-beiming'],
    ['engine/audio/x.test.mjs', 'tests-beiming | tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-api-prod'],
    ['tests/audio/test_x.py', 'tests-beiming | tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-api-prod'],
    ['tests/offscreen/x.test.mjs', 'tests-rest | tests-rest | core tests-offscreen'],
    ['tests/render/x.test.mjs', 'tests-rest | tests-render-env | core tests-core-media'],
    ['tests/qa/x.test.mjs', 'tests-rest | tests-beiming-a | core tests-api-prod'],   // qa 全域由 render tests-beiming-a 捎带
    ['tests/engine/x.test.mjs', 'tests-rest | tests-engine-a tests-engine-b | core tests-core-media'],
    ['tests/ci/x.test.mjs', textOf(FULL)],   // 纯单测域（render 矩阵里每片都跳过它）：render 没有可跑的片，退回全量
  ]) {
    const r = classifyCiPaths(p.split(' '));
    assert.equal(textOf(r.plan), want, p);
    assert.equal(r.route.testOnly, DISCOVERED_TEST_RE.test(p), p);
    assert.equal(r.run_env_smoke, false, `${p} 不触及环境/依赖/工作流/根配置，应跳过 env-smoke-matrix`);
  }
  // 混入可影响像素的可分流路径时必须强制保留 render (golden)
  for (const mix of [['beiming/infer/x.mjs', 'routes/a-webgl/template/x.js'], ['beiming/infer/x.mjs', 'audio/x.py']]) {
    const r = classifyCiPaths(mix);
    assert.equal(r.route.needGolden, true, mix.join(' + '));
    assert.ok(r.plan.render.some(l => l.part === 'golden'), mix.join(' + '));
  }
});

test('新架构稳定目录精确分流：core/* 与 packages/audio 零漏域、跳过 golden、run_rust=false，并打印真实矩阵路数', () => {
  const cases = [
    ['core/backends/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-api-prod'],
    ['core/comp/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-bench tests-audio-py-b tests-offscreen tests-api-prod'],
    ['core/foundation/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-offscreen tests-api-prod'],
    ['core/jobs/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest | core tests-beiming tests-rest tests-core-media tests-api-prod'],
    ['core/kernel/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-bench tests-audio-py-b tests-offscreen tests-api-prod'],
    ['packages/audio/', 'tests-beiming tests-media tests-ci tests-rest | smoke tests-beiming-a tests-render-env tests-beiming-b tests-rest tests-audio-a tests-audio-b tests-beiming-api | core tests-beiming tests-rest tests-core-media tests-audio-py-a tests-bench tests-audio-py-b tests-offscreen tests-api-prod'],
  ];
  for (const [area, want] of cases) {
    const r = classifyCiPaths([`${area}x.mjs`]);
    assert.equal(textOf(r.plan), want, area);
    assert.equal(r.plan.full, false, area);
    assert.equal(r.plan.need_golden, false, `${area} 静态引用图不触及 pixelClosure，应跳过 golden`);
    assert.ok(!r.plan.render.some(l => l.part === 'golden'), area);
    assert.equal(r.run_rust, false, `${area} 不是 Rust 内核路径`);
    const counts = Object.fromEntries(MATRICES.map(m => [m, r.plan[m].length]));
    console.log(`CI_ROUTE ${area} unit=${counts.unit} render=${counts.render} windows=${counts.windows} total=${counts.unit + counts.render + counts.windows} run_rust=${r.run_rust}`);
  }
});

// 静态守卫：core/api/ 承载 FFmpeg 媒体链路，core/jobs/ 被 core/api/ 与 render (tests-render-env) 域测试直接导入，
// 二者均影响含 FFmpeg / 渲染的测试域，不得进入纯 Node 非渲染后端白名单。
test('PURE_BACKEND_NODE_PREFIXES 静态守卫：core/api/ 与 core/jobs/ 不得加回纯后端白名单，改它们必须跑受影响的 render 分片', () => {
  assert.ok(!PURE_BACKEND_NODE_PREFIXES.includes('core/api/'), 'core/api/ 承载 FFmpeg 媒体链路，不得加回纯 Node 非渲染后端白名单');
  assert.ok(!PURE_BACKEND_NODE_PREFIXES.includes('core/jobs/'), 'core/jobs/ 影响含 FFmpeg / 渲染的测试域，不得加回纯 Node 非渲染后端白名单');
  const apiFiles = [...ORACLE.tracked].filter(f => f.startsWith('core/api/') && /\.(?:mjs|js|cjs)$/i.test(f));
  assert.ok(apiFiles.length >= 5, `core/api/ 下被跟踪的代码文件只有 ${apiFiles.length} 个，守卫可能空转`);
  for (const f of apiFiles) {
    const r = classifyCiPaths([f], { gitNull: true });
    assert.equal(r.pure_backend_only, false, f);
    assert.equal(r.run_render, true, f);
    assert.ok(r.plan.render.some(l => l.part === 'tests-rest'), `${f} 必须跑含 FFmpeg 的 render (tests-rest)`);
  }
  const jobsFiles = [...ORACLE.tracked].filter(f => f.startsWith('core/jobs/') && /\.(?:mjs|js|cjs)$/i.test(f));
  assert.ok(jobsFiles.length >= 2, `core/jobs/ 下被跟踪的代码文件只有 ${jobsFiles.length} 个，守卫可能空转`);
  const jobsNonTest = jobsFiles.filter(f => !DISCOVERED_TEST_RE.test(f));
  assert.ok(jobsNonTest.length >= 2, `core/jobs/ 下被跟踪的非测试源码文件只有 ${jobsNonTest.length} 个，守卫可能空转`);
  for (const f of jobsFiles) {
    const r = classifyCiPaths([f], { gitNull: true });
    assert.equal(r.pure_backend_only, false, f);
    assert.equal(r.run_render, true, f);
    assert.ok(r.plan.render.some(l => l.part === 'tests-rest'), `${f} 必须跑含 FFmpeg 的 render (tests-rest)`);
    if (!DISCOVERED_TEST_RE.test(f)) {
      assert.ok(r.plan.render.some(l => l.part === 'tests-render-env'), `${f} 必须跑受影响的 render (tests-render-env)`);
    }
  }
});

test('golden 像素路径静态不变量：任一可直达或经静态引用图传递影响 GOLDEN_PIXEL_PATHS 的非测试路径绝不允许跳过 render (golden)', () => {
  assert.ok(GOLDEN_PIXEL_PATHS.length >= 12 && ORACLE.pixelClosure.size >= 50, 'pixelPaths 闭包规模异常偏小');
  const violations = [];
  for (const p of ORACLE.pixelClosure) {
    if (DISCOVERED_TEST_RE.test(p) || isPureDocOrSitePath(p)) continue;
    const r = classifyCiPaths([p]);
    if (!r.run_render || !r.plan.render.some(l => l.part === 'golden')) violations.push(p);
  }
  assert.deepEqual(violations, [], '下列可通向 golden pixelPaths 的路径不得跳过 render (golden)');
  // 区域级双保险：ROUTABLE 中凡受控文件触及 pixelClosure 或 isGoldenPixelPath，绝不能标 golden: false
  for (const [area, spec] of Object.entries(ROUTABLE)) {
    const re = spec.fileRe ?? /\.(?:mjs|js|cjs|py)$/i;
    const hits = [...ORACLE.tracked].filter(f => f.startsWith(area) && re.test(f) && (isGoldenPixelPath(f) || ORACLE.pixelClosure.has(f)));
    if (hits.length) assert.notEqual(spec.golden, false, `${area} 的受控文件 ${hits[0]} 可通向 pixelPaths，禁止设 golden: false`);
  }
});

test('跨模块依赖：按真实的 import 图，每个可分流区域波及的测试域与 beiming 分片都在表里（0 漏检），每个区域都有测试盯着（非 Vacuously True）', () => {
  const allDomains = new Set(discover(REPO).map(s => s.domain));
  for (const [area, spec] of Object.entries(ROUTABLE)) {
    assert.ok(spec.domains.every(d => allDomains.has(d)), `${area}：表里有不存在的测试域`);
    assert.ok(ORACLE.tests.some(t => ORACLE.hit(t, area)), `${area}：没有任何测试 import 它，要么补测试，要么从 ROUTABLE 拿掉`);
    const outside = ORACLE.tests.filter(t => ORACLE.hit(t, area) && (!spec.domains.includes(domainOf(t)) || (domainOf(t) === 'beiming' && !(spec.halves ?? ['a', 'b']).includes(beimingHalf(t)))));
    assert.deepEqual(outside, [], `${area}：这些测试会被波及，却不在表里`);
  }
});

test('只改测试文件不漏掉读它的测试：被别的域（或 beiming / engine 另一片）的测试当数据读的测试文件，改到必须一律全量', () => {
  const engineHalf = f => (splitEngine(SUITES.find(s => s.id === 'engine:node')?.files ?? []).a.includes(f) ? 'a' : 'b');
  const shardOf = t => (domainOf(t) === 'beiming' ? `beiming-${beimingHalf(t)}` : domainOf(t) === 'engine' ? `engine-${engineHalf(t)}` : domainOf(t));
  const shared = ORACLE.tests.filter(t => ORACLE.tests.some(u => u !== t && shardOf(u) !== shardOf(t) && ORACLE.reads(u, t)));
  const alwaysFull = [...TESTS_READ_BY_OTHERS, ...ORACLE.tests.filter(t => TEST_ALWAYS_FULL_RE.test(t))];
  assert.deepEqual(shared.filter(t => !alwaysFull.includes(t)), [], '这些测试文件被别的域读，改到却只跑它自己的分片：加进 TESTS_READ_BY_OTHERS');
  assert.deepEqual(TESTS_READ_BY_OTHERS.filter(t => !shared.includes(t)), [], '清单里这些文件已经没有别的域读了：从 TESTS_READ_BY_OTHERS 删掉');
  assert.ok(shared.length >= 15, `被别的域读的测试文件只有 ${shared.length} 个，口径可能变了`);
});

// ── Property-Based Test ───────────────────────────────────────────────────────────────────────────────
// mulberry32：种子固定，每次生成的用例完全一样（换种子只改 SEED）。每组 1 到 6 条路径：六成的组只抽可分流的类别（真实测试文件、可分流区域里的
// 真实代码文件、纯文档），四成的组保证混进至少一条不可分流的路径（未知目录、根配置、工作流与共享脚本、engine、区域里的非代码文件），其余从全部类别里抽
const SEED = 20261204;
const rnd = (seed => () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; })(SEED);
const pick = xs => xs[Math.floor(rnd() * xs.length)];
const POOLS = [
  ['测试文件', 30, () => pick(ORACLE.tests)],
  ['区域代码', 25, () => pick(AREA_CODE)],
  ['未知目录', 12, () => pick(['unknown-pkg/x.mjs', 'newdir/deep/nested/file.py', 'tools2/x.mjs', 'beiming/newdir/x.mjs', 'tests/ci/new-helper.mjs', 'films/x/src/a.mjs', 'routes/c-style/x.mjs', 'lab/x.mjs', 'x/y/z/w/deep/file.ts'])],
  ['根配置', 10, () => pick(['package.json', 'package-lock.json', 'requirements.in', 'requirements.lock', 'requirements.txt', '.gitattributes', '.npmrc'])],
  ['工作流与共享脚本', 6, () => pick(['.github/workflows/ci.yml', '.github/workflows/release.yml', 'tools/run-tests.mjs', 'tests/ci/helpers.mjs', 'tests/ci/shards.mjs', 'tests/audio/suite.json'])],
  ['engine', 6, () => pick(['engine/render/page.mjs', 'engine/offscreen/tsl/x.mjs', 'engine/shade/x.js', 'engine/audio/scope.py'])],
  ['区域非代码', 4, () => pick(['audio/README.md', 'audio/requirements.in', 'beiming/api/README.md', 'beiming/jobs/contracts/x.json', 'beiming/calib/data.json'])],
  ['纯文档', 7, () => pick(['docs/a.md', 'site/a.js', 'changelog.d/x.changed.md', 'README.md', 'cases/INDEX.md'])],
];
const AREA_CODE = Object.keys(ROUTABLE).flatMap(a => [...ORACLE.tracked].filter(f => f.startsWith(a) && (ROUTABLE[a].fileRe ?? /\.(?:mjs|js|cjs|py)$/i).test(f)));
const flat = pools => pools.flatMap(([, w, gen]) => Array(w).fill(gen));
const OK = flat(POOLS.filter(([tag]) => ['测试文件', '区域代码', '纯文档'].includes(tag))), BAD = flat(POOLS.filter(([tag]) => !['测试文件', '区域代码', '纯文档'].includes(tag))), ALL = flat(POOLS);
const CASES = Array.from({ length: 160 }, (_, i) => {
  const tainted = rnd() < 0.4;
  const paths = Array.from({ length: Math.floor(rnd() * 6) + (tainted ? 0 : 1) }, () => pick(tainted ? ALL : OK)());
  return { i, tainted, paths: tainted ? [pick(BAD)(), ...paths] : paths };
});

// 不变量：① 含不可分流的路径即全量；② 分流计划非空且是全量的子集（某个矩阵无片可跑时整份计划退回全量）；③ 0 漏检：全量里会跑受影响测试的每一片都在计划里；
// ④ 0 误降级：只改测试文件时，计划里每一片（冒烟除外）都跑得到受影响的测试；⑤ 顺序与重复不影响结果
const STATS = { cases: 0, paths: 0, full: 0, routed: 0, testOnly: 0, missed: 0, downgraded: 0 };
function checkCase({ tainted, paths }) {
  const { route, plan, blocking, run_render, run_env_smoke } = classifyCiPaths(paths);
  STATS.cases++;
  STATS.paths += paths.length;
  if (tainted) {
    assert.equal(route, null, `${paths} 混有不可分流的路径，却分流出去了`);
    assert.equal(run_env_smoke, true, `${paths} 混有不可分流的路径，必须保留 env-smoke`);
    assert.equal(run_render, true, `${paths} 混有不可分流的路径，必须保留 render`);
  }
  if (!route || plan.full) {
    STATS.full++;
    assert.deepEqual(plan, FULL, `${paths} 应当全量`);
    return;
  }
  STATS.routed++;
  if (blocking.some(p => !DISCOVERED_TEST_RE.test(p) && (isGoldenPixelPath(p) || ORACLE.pixelClosure.has(p)))) {
    assert.equal(run_render, true, `${paths} 命中 golden pixelPaths 闭包，绝不允许跳过 render`);
    assert.ok(plan.render.some(l => l.part === 'golden'), `${paths} 命中 golden pixelPaths 闭包，绝不允许跳过 golden`);
  }
  for (const m of MATRICES) assert.ok(plan[m].length && plan[m].every(l => FULL[m].some(f => f.part === l.part)), `${m}：${partsOf(plan, m)} 不是全量的非空子集`);
  // 受影响的测试（只看触发渲染的路径，纯文档不算）：测试文件 = 它自己加上读它的测试；代码文件 = 闭包里有它的测试
  const hit = new Set();
  for (const p of new Set(blocking)) {
    if (DISCOVERED_TEST_RE.test(p)) { hit.add(p); ORACLE.tests.filter(t => t !== p && ORACLE.reads(t, p)).forEach(t => hit.add(t)); }
    else ORACLE.tests.filter(t => ORACLE.hit(t, p)).forEach(t => hit.add(t));
  }
  const live = [...hit].filter(f => DEFAULT.has(f));
  for (const [m, legs] of Object.entries(FILES)) {
    if (m === 'render' && !run_render) {
      for (const [leg, files] of legs) {
        if (live.some(f => files.has(f))) {
          STATS.missed++;
          assert.fail(`${paths} 跳过 render，但 ${leg} 会跑受影响的渲染测试`);
        }
      }
      continue;
    }
    for (const [leg, files] of legs) if (live.some(f => files.has(f)) && !plan[m].some(l => l.part === leg)) { STATS.missed++; assert.fail(`${m}：${leg} 会跑受影响的测试，计划 ${partsOf(plan, m)} 却没有它`); }
    if (route.testOnly) {
      for (const l of plan[m]) {
        if (l.part === 'smoke' || l.part === 'golden' || l.part === 'core') continue;
        const legFiles = legs.find(([leg]) => leg === l.part)[1];
        // audio:node 合并跑在 unit tests-beiming 与 windows tests-api-prod 里，只改 audio:python 文件时这两片跑不到受影响文件；
        // audio:python 与 engine:node 按文件二分，只改其中一半时另一片也跑不到受影响测试。这两类都不算误降级
        const audioShardHit = ((m === 'unit' && l.part === 'tests-beiming') || ((m === 'windows' || m === 'render') && (l.part.startsWith('tests-audio-') || l.part === 'tests-api-prod'))) && live.some(f => domainOf(f) === 'audio');
        const engineShardHit = m === 'render' && l.part.startsWith('tests-engine-') && live.some(f => domainOf(f) === 'engine');
        if (!live.some(f => legFiles.has(f)) && !audioShardHit && !engineShardHit) { STATS.downgraded++; assert.fail(`${m}：${l.part} 不跑任何受影响的测试`); }
      }
    }
  }
  if (route.testOnly) STATS.testOnly++;
  assert.deepEqual(classifyCiPaths([...[...paths].reverse(), ...paths]).plan, plan);
}
for (const c of CASES) test(`Property-Based Test #${c.i}：${c.paths.join(' ')}`, () => checkCase(c));

test(`Property-Based Test 汇总：种子 ${SEED}，${CASES.length} 组`, () => {
  assert.deepEqual([STATS.cases, STATS.missed, STATS.downgraded], [CASES.length, 0, 0]);
  assert.ok(STATS.full >= 40 && STATS.routed >= 40 && STATS.testOnly >= 10, '生成的用例要同时覆盖到全量回退、分流与只改测试');
  console.log(`Property-Based Test：${STATS.cases} 组 / ${STATS.paths} 条路径（种子 ${SEED}）：分流 ${STATS.routed}（其中只改测试文件 ${STATS.testOnly}）、全量回退 ${STATS.full}；漏检 ${STATS.missed}，误降级 ${STATS.downgraded}；${CASES.length} 组全部执行`);
});

test('PURE_BACKEND_NODE_PREFIXES 静态反向引用守卫与 unit-node24 全覆盖不变量 (EXP-PR32-P2-1 / EXP-PR32-P2-2)', () => {
  assert.ok(PURE_BACKEND_NODE_PREFIXES.length >= 2, `PURE_BACKEND_NODE_PREFIXES 至少保留 2 个白名单前缀，实际只有 ${PURE_BACKEND_NODE_PREFIXES.length} 个`);
  const ciYml = fs.readFileSync(path.join(REPO, '.github/workflows/ci.yml'), 'utf8');
  const lines = ciYml.split(/\r?\n/);
  let inJobs = false, inUnitNode24 = false;
  const jobLines = [];
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) { inJobs = true; continue; }
    if (inJobs && /^\S/.test(line)) { inJobs = false; inUnitNode24 = false; }
    if (!inJobs) continue;
    const jobHeader = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (jobHeader) { inUnitNode24 = jobHeader[1] === 'unit-node24'; continue; }
    if (inUnitNode24) jobLines.push(line);
  }
  assert.ok(jobLines.length > 0, '.github/workflows/ci.yml 缺少 unit-node24 作业定义');
  const runBlocks = [];
  for (let i = 0; i < jobLines.length; i++) {
    const rm = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(jobLines[i]);
    if (!rm) continue;
    const indent = rm[1].length + (jobLines[i].trimStart().startsWith('-') ? 2 : 0);
    if (!/^[|>][-+]?\s*$/.test(rm[2])) { runBlocks.push(rm[2]); continue; }
    const body = [];
    for (let j = i + 1; j < jobLines.length && (jobLines[j].trim() === '' || jobLines[j].search(/\S/) > indent); j++) {
      body.push(jobLines[j]);
    }
    runBlocks.push(body.join('\n'));
  }
  const testRuns = runBlocks
    .map(b => b.replace(/(^|\n)\s*#[^\n]*/g, '$1'))
    .filter(b => /\bnode\s+tools\/run-tests\.mjs\b/.test(b));
  assert.equal(testRuns.length, 1, `unit-node24 应恰好有一个 node tools/run-tests.mjs 步骤，实际命中 ${testRuns.length} 个`);
  const onlyMatch = /\bnode\s+tools\/run-tests\.mjs[\s\S]*?--only\s+([A-Za-z0-9_,-]+)/.exec(testRuns[0]);
  assert.ok(onlyMatch, 'unit-node24 的 node tools/run-tests.mjs 命令缺少 --only <domains> 参数');
  const unitNode24Domains = new Set(onlyMatch[1].split(',').map(s => s.trim()).filter(Boolean));
  assert.ok(unitNode24Domains.size >= 8, `unit-node24 --only 域数量异常偏小：${unitNode24Domains.size}`);

  const RENDER_FILES = new Set(FILES.render.flatMap(([, set]) => [...set]));
  assert.ok(RENDER_FILES.size > 0, 'FILES.render 不得为空');

  let checkedFiles = 0;
  const allAffected = new Set();
  let renderMissed = 0;
  for (const pre of PURE_BACKEND_NODE_PREFIXES) {
    const files = [...ORACLE.tracked].filter(f => f.startsWith(pre) && isPureBackendNodePath(f, { gitNull: true }));
    assert.ok(files.length > 0, `白名单前缀 ${pre} 下没有任何命中 isPureBackendNodePath 的已跟踪文件，守卫可能空转`);
    const prefixAffected = new Set();
    for (const f of files) {
      checkedFiles++;
      const affected = ORACLE.tests.filter(t => DEFAULT.has(t) && (t === f || ORACLE.hit(t, f) || ORACLE.reads(t, f)));
      if (DISCOVERED_TEST_RE.test(f)) {
        assert.ok(affected.length > 0, `测试文件 ${f} 在 DEFAULT 中未命中任何受影响测试`);
      }
      for (const t of affected) {
        prefixAffected.add(t);
        allAffected.add(t);
        if (RENDER_FILES.has(t)) {
          renderMissed++;
          assert.fail(`反向引用违例：纯后端白名单 ${pre} 的 ${f} 被 render 矩阵测试 ${t} 引用，跳过 render 会漏跑它`);
        }
        assert.ok(
          unitNode24Domains.has(domainOf(t)),
          `Node 24 覆盖违例：纯后端白名单 ${pre} 的 ${f} 影响测试 ${t}（域 ${domainOf(t)}），但该域不在 ci.yml unit-node24 --only 清单中`,
        );
      }
    }
    assert.ok(prefixAffected.size > 0, `白名单前缀 ${pre} 未命中任何受影响测试，守卫可能空转`);
  }
  const node24Covered = [...allAffected].filter(t => unitNode24Domains.has(domainOf(t))).length;
  assert.equal(renderMissed, 0);
  assert.equal(node24Covered, allAffected.size);
  const coveragePct = allAffected.size ? ((node24Covered / allAffected.size) * 100).toFixed(1) : '0.0';
  console.log(`PURE_BACKEND_GUARD prefixes=${PURE_BACKEND_NODE_PREFIXES.length} files=${checkedFiles} affected_tests=${allAffected.size} render_missed=${renderMissed} unit_node24_coverage=${coveragePct}% (${node24Covered}/${allAffected.size})`);
});
