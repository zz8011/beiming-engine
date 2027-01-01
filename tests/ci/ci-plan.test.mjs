// tests/ci/shards.mjs 的 ROUTABLE（可分流区域）与 ci-filter.mjs 的分流计划。全部离线：只读仓库文件，不跑任何渲染测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as acorn from 'acorn';
import { classifyCiPaths, isPureDocOrSitePath, isPureBackendNodePath, DISCOVERED_TEST_RE, PURE_BACKEND_NODE_PREFIXES } from './ci-filter.mjs';
import { GOLDEN_PIXEL_PATHS, SMOKE_PATHS, ROUTABLE, TEST_ALWAYS_FULL_RE, TESTS_READ_BY_OTHERS, isGoldenPixelPath, isSmokePath, planCi, splitWindows, splitBeiming, splitEngine, splitAudioPy, beimingHalf, domainOf } from './shards.mjs';
import { buildTiaGraph } from './tia-graph.mjs';
import { routeCoversTest } from './kaizen-routable.mjs';
import { renderSourceFiles } from '../../beiming/kernel/conformance/scan.mjs';
import { discover, OPT_IN_DOMAINS } from '../../tools/run-tests.mjs';
import { REPO } from './helpers.mjs';

const MATRICES = ['unit', 'render', 'windows'];
const FULL = planCi({ full: true });
const partsOf = (plan, m) => plan[m].map(l => l.part).join(' ');
const textOf = plan => MATRICES.map(m => partsOf(plan, m)).join(' | ');
// 默认 CI 会跑的测试文件（不含按需运行的域）；每一路在全量计划里实际会跑哪些文件（与 run-tests 的 --only / --skip、shard-tests 的分片同义）
const SUITES = discover(REPO).filter(s => !OPT_IN_DOMAINS.has(s.domain));
const DEFAULT = new Set(SUITES.flatMap(s => s.files));
const filesOf = ({ tests_args: args, shard, shard_domain, extra_only }, matrix) => {
  if (!args) return new Set();
  const tokens = args.split(/\s+/);
  const [flag, list] = tokens;
  const kindIdx = tokens.indexOf('--kind');
  const kind = kindIdx >= 0 ? tokens[kindIdx + 1] : null;
  const claimed = SUITES.filter(s => ((flag === '--only') === list.split(',').includes(s.domain)) && (!kind || s.kind === kind));
  // extra_only：同一路 shard-tests.mjs 额外整域捎带跑的 Node 套件（render tests-beiming-a 的 qa），不按 shard 再分
  const extras = SUITES.filter(s => s.kind === 'node' && (extra_only ?? '').split(',').includes(s.domain));
  return new Set([...claimed, ...extras].flatMap(s => (shard && s.domain === shard_domain)
    ? (matrix === 'windows' ? splitWindows(s.domain, s.files)[shard] : s.id === 'beiming:node' ? splitBeiming(s.files)[shard] : s.id === 'engine:node' ? splitEngine(s.files)[shard] : s.id === 'audio:python' ? splitAudioPy(s.files)[shard] : s.files)
    : s.files));
};
const FILES = Object.fromEntries(MATRICES.map(m => [m, FULL[m].map(l => [l.part, filesOf(l, m)])]));

// oracle：复用 tests/ci/tia-graph.mjs 单源构建全仓静态依赖图，确保运行时 --tia 与测试 ORACLE 零漂移。
const ORACLE = buildTiaGraph(REPO, { suites: SUITES });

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
    'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b',
    'golden smoke tests-beiming-a tests-engine-a tests-engine-b tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b',
    'core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench',
  ]);
  // 命中 windows_blocking 但不在 blocking 内的路径（如 site/dev/stage/check.mjs）混入可分流路径时，windows 矩阵强制回退全量兜底
  for (const file of ['beiming/infer/x.mjs', 'beiming/infer/x.test.mjs']) {
    const r = classifyCiPaths([file, 'site/dev/stage/check.mjs']);
    assert.equal(r.route.testOnly, DISCOVERED_TEST_RE.test(file));
    assert.equal(partsOf(r.plan, 'unit'), 'tests-beiming-b');
    assert.equal(partsOf(r.plan, 'render'), 'tests-beiming-b');
    assert.deepEqual(r.plan.windows, FULL.windows);
    assert.equal(r.plan.windows_gate, FULL.windows_gate);
  }
});

test('精确命中：可分流区域（含 golden/smoke 闭包门控）与「只改测试文件」只跑受影响的分片（unit | render | windows）', () => {
  const x = area => `${area}x.mjs`;
  for (const [p, want] of [
    [x('audio/'), 'tests-media tests-ci tests-rest-c tests-rest-b | golden smoke tests-render-env tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('beiming/api/'), 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('beiming/jobs/'), 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('beiming/calib/'), 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci | tests-beiming-a tests-beiming-b tests-beiming-c | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-bench'],
    [x('beiming/infer/'), 'tests-beiming-b | tests-beiming-b | core tests-beiming-a tests-beiming-b'],
    [x('tools/offscreen/'), 'tests-ci tests-rest-a | tests-rest-a | core tests-rest-a tests-rest-b tests-offscreen-a tests-offscreen-b'],
    [x('tools/policy/'), 'tests-rest-a tests-rest-b | tests-engine-a tests-engine-b tests-rest-b | core tests-core-media-a tests-other'],
    [x('tools/release/'), 'tests-ci tests-rest-b | tests-rest-b | core tests-rest-a tests-rest-b tests-other'],
    [x('beiming/bench/'), 'tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-b | tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-other tests-bench'],
    [x('beiming/cards/'), 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('routes/a-webgl/'), 'tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | golden smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('routes/b-native/'), 'tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('routes/d-pathtrace/'), 'tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    ['.claude/skills/demo/SKILL.md', 'tests-rest-b | smoke | core tests-bench'],
    ['tools/repo-check/rules/agent/x.mjs', 'tests-media tests-rest-c tests-rest-b | tests-render-env tests-rest-a tests-rest-b | core tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    [x('beiming/api/') + ' docs/a.md', textOf(planCi({ ...ROUTABLE['beiming/api/'], needGolden: false, needSmoke: false }))],
    ['beiming/jobs/x.test.mjs', 'tests-beiming-c | tests-beiming-c | core tests-beiming-a tests-beiming-b'],
    ['beiming/cards/x.test.mjs', 'tests-beiming-a | tests-beiming-a | core tests-beiming-a tests-beiming-b'],
    ['engine/audio/x.test.mjs', 'tests-ci | tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-api-prod'],
    ['tests/audio/test_x.py', 'tests-ci | tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-api-prod'],
    ['tests/offscreen/x.test.mjs', 'tests-rest-a | tests-rest-a | core tests-offscreen-a tests-offscreen-b'],
    ['tests/render/x.test.mjs', 'tests-rest-c | tests-render-env | core tests-core-media-a'],
    ['tests/qa/x.test.mjs', 'tests-rest-c | tests-beiming-a | core tests-api-prod'],   // qa 全域由 render tests-beiming-a 捎带
    ['tests/engine/x.test.mjs', 'tests-rest-a | tests-engine-a tests-engine-b | core tests-core-media-a'],
    ['tests/ci/x.test.mjs', textOf(FULL)],   // 纯单测域（render 矩阵里每片都跳过它）：render 没有可跑的片，退回全量
  ]) {
    const r = classifyCiPaths(p.split(' '));
    assert.equal(textOf(r.plan), want, p);
    assert.equal(r.route.testOnly, DISCOVERED_TEST_RE.test(p), p);
    assert.equal(r.run_env_smoke, false, `${p} 不触及环境/依赖/工作流/根配置，应跳过 env-smoke-matrix`);
  }
  // 混入可影响像素的可分流路径时必须强制保留 render (golden) 与 render (smoke)
  for (const mix of [['beiming/infer/x.mjs', 'routes/a-webgl/template/x.js'], ['beiming/infer/x.mjs', 'audio/x.py']]) {
    const r = classifyCiPaths(mix);
    assert.equal(r.route.needGolden, true, mix.join(' + '));
    assert.equal(r.route.needSmoke, true, mix.join(' + '));
    assert.ok(r.plan.render.some(l => l.part === 'golden'), mix.join(' + '));
    assert.ok(r.plan.render.some(l => l.part === 'smoke'), mix.join(' + '));
  }
  // 混入 routes/b-native/ 时跳过 golden 但必须保留 render (smoke)
  const bMix = classifyCiPaths(['core/api/index/x.mjs', 'routes/b-native/template/layout.js']);
  assert.equal(bMix.route.needGolden, false);
  assert.equal(bMix.route.needSmoke, true);
  assert.ok(!bMix.plan.render.some(l => l.part === 'golden'));
  assert.ok(bMix.plan.render.some(l => l.part === 'smoke'));

  // 仅改 tools/compliance/allowlist.json：命中 comp 路由、跳过 golden/smoke 与 env-smoke；
  // 改 tools/compliance/lib/reuse.mjs 或同目录其他 .json 仍 Fail-Closed 全量；
  // 与 engine/render/lib/page-qa.mjs 同改时仍保留 run_env_smoke=true（触发 Windows c-final 冒烟）
  const allowOnly = classifyCiPaths(['tools/compliance/allowlist.json'], { gitNull: true });
  assert.equal(allowOnly.plan.full, false);
  assert.ok(allowOnly.route.domains.includes('comp'));
  assert.ok(allowOnly.plan.unit.some(l => l.part === 'tests-rest-c'));
  assert.ok(allowOnly.plan.render.some(l => l.part === 'tests-rest-b'));
  assert.ok(allowOnly.plan.windows.some(l => l.part === 'tests-core-media-a'));
  assert.equal(allowOnly.plan.need_golden, false);
  assert.equal(allowOnly.plan.need_smoke, false);
  assert.equal(allowOnly.run_env_smoke, false);
  for (const fc of ['tools/compliance/lib/reuse.mjs', 'tools/compliance/other.json']) {
    const r = classifyCiPaths([fc], { gitNull: true });
    assert.equal(r.route, null, `${fc} 必须保住 Fail-Closed 边界`);
    assert.equal(r.plan.full, true, `${fc} 必须全量`);
    assert.equal(r.run_env_smoke, true, `${fc} 必须保留 env-smoke`);
  }
  const withPageQa = classifyCiPaths(['tools/compliance/allowlist.json', 'engine/render/lib/page-qa.mjs'], { gitNull: true });
  assert.equal(withPageQa.route, null);
  assert.equal(withPageQa.plan.full, true);
  assert.equal(withPageQa.run_env_smoke, true);
});

test('新架构稳定目录精确分流（目录级与 --tia 文件级）：core/* 与 packages/audio 零漏域、跳过 golden/smoke、run_rust=false，并打印真实矩阵路数', () => {
  const cases = [
    ['core/api/index/', 'tests-beiming-b tests-ci tests-rest-c tests-rest-b | tests-beiming-b tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-core-media-a tests-other'],
    ['core/api/infer/', 'tests-ci tests-rest-c | tests-rest-b | core tests-rest-a tests-rest-b tests-other'],
    ['core/api/', 'tests-beiming-b tests-ci tests-rest-c tests-rest-b | tests-beiming-b tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-core-media-a tests-other'],
    ['core/backends/webgpu/tsl/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | golden smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench', true],
    ['core/backends/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | golden smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench', true],
    ['core/comp/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    ['core/foundation/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | golden smoke tests-beiming-a tests-engine-a tests-engine-b tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench', true],
    ['core/jobs/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-api-prod tests-other tests-bench'],
    ['core/kernel/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | golden smoke tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench', true],
    ['core/media/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b | core tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
    ['packages/audio/', 'tests-beiming-a tests-beiming-b tests-beiming-c tests-media tests-ci tests-rest-a tests-rest-c tests-rest-b | tests-beiming-a tests-render-env tests-beiming-b tests-beiming-c tests-rest-a tests-rest-b tests-audio-a tests-audio-b | core tests-audio-py-a tests-audio-py-b tests-audio-py-c tests-rest-a tests-rest-b tests-beiming-a tests-beiming-b tests-offscreen-a tests-offscreen-b tests-core-media-a tests-core-media-b tests-api-prod tests-other tests-bench'],
  ];
  for (const [area, want, touchesLegacy = false] of cases) {
    const r = classifyCiPaths([`${area}x.mjs`]);
    assert.equal(textOf(r.plan), want, area);
    assert.equal(r.plan.full, false, area);
    assert.equal(r.plan.need_golden, touchesLegacy, `${area} need_golden 应为 ${touchesLegacy}`);
    assert.equal(r.plan.need_smoke, touchesLegacy, `${area} need_smoke 应为 ${touchesLegacy}`);
    assert.equal(r.plan.render.some(l => l.part === 'golden' || l.part === 'smoke'), touchesLegacy, area);
    assert.equal(r.run_rust, false, `${area} 不是 Rust 内核路径`);
    const counts = Object.fromEntries(MATRICES.map(m => [m, r.plan[m].length]));
    console.log(`CI_ROUTE ${area} unit=${counts.unit} render=${counts.render} windows=${counts.windows} total=${counts.unit + counts.render + counts.windows} run_rust=${r.run_rust}`);
  }
});

test('Synapse 文件级 TIA（core/*）：已登记 fileTia 区域全量真实文件 0 漏检、0 退回全量，独立子模块 0 占用自托管槽位，未登记 core/<dir>/ 必须 Fail-Closed 全量，删除/无引用文件回落目录级', () => {
  const routableAreas = Object.keys(ROUTABLE).sort((a, b) => b.length - a.length);
  const allCoreSrcFiles = [...ORACLE.tracked]
    .filter(f => f.startsWith('core/') && /\.(?:mjs|js|cjs)$/i.test(f) && !DISCOVERED_TEST_RE.test(f))
    .sort();
  const coreSrcFiles = [];
  const unregisteredCoreSrcFiles = [];
  for (const f of allCoreSrcFiles) {
    const area = routableAreas.find(a => f.startsWith(a));
    if (area && ROUTABLE[area].fileTia === true) coreSrcFiles.push(f);
    else if (!area) unregisteredCoreSrcFiles.push(f);
  }
  assert.ok(coreSrcFiles.length >= 50, `core/ 已登记 fileTia 源码文件数异常偏小：${coreSrcFiles.length}`);
  let narrowedCount = 0;
  let zeroVmaxCount = 0;
  for (const f of coreSrcFiles) {
    const r = classifyCiPaths([f], { gitNull: true, renderRunner: 'hybrid', tiaGraph: ORACLE });
    assert.equal(r.plan.full, false, `${f} 不应退回全量`);
    assert.equal(r.run_render, true, `${f} 必须保留受影响的 render 分片`);
    const live = [...ORACLE.affectedTests(f)].filter(t => DEFAULT.has(t));
    for (const [m, legs] of Object.entries(FILES)) {
      for (const [leg, files] of legs) {
        if (live.some(t => files.has(t))) {
          assert.ok(r.plan[m].some(l => l.part === leg), `文件级 TIA 漏检：${f} 波及 ${m}/${leg}，计划 ${partsOf(r.plan, m)} 未包含`);
        }
      }
    }
    if (r.route.fileTia) narrowedCount++;
    if (!r.plan.render.some(l => Array.isArray(l.runs_on))) zeroVmaxCount++;
  }
  assert.ok(narrowedCount >= 40, `命中文件级 TIA 的 core/* 文件偏少：${narrowedCount}`);
  assert.ok(zeroVmaxCount >= 20, `0 占用自托管槽位的 core/* 文件偏少：${zeroVmaxCount}`);
  // 代表性 v4 独立模块：hybrid 下 0 占用自托管槽位（仅跑免费托管 render (tests-rest) 等）；
  // core/kernel/** 不在此列：整目录是 renderSourceFiles() 的扫描根，必须保留 render (tests-beiming-a)（见下方目录扫描根保域用例）
  for (const f of [
    'core/api/index/bm25.mjs', 'core/api/infer/cas.mjs', 'core/api/capabilities.mjs', 'core/api/run-pipeline.mjs',
    'core/backends/webgpu/tsl/mrt-pass.mjs', 'core/jobs/local-executor.mjs',
    'core/media/geom/hash.mjs', 'core/media/geom/raw-mesh.mjs',
  ]) {
    const r = classifyCiPaths([f], { gitNull: true, renderRunner: 'hybrid', tiaGraph: ORACLE });
    const vmax = r.plan.render.filter(l => Array.isArray(l.runs_on)).map(l => l.part);
    assert.deepEqual(vmax, [], `${f} 在 hybrid 模式下不应占用自托管槽位，实际：${vmax.join(', ')}`);
  }
  // 未登记进 ROUTABLE 的未来新 core/<dir>/：必须 Fail-Closed 回退全量（杜绝新目录合入 main 误放行或误炸单）
  for (const f of [...unregisteredCoreSrcFiles, 'core/future-unregistered/module.mjs']) {
    const r = classifyCiPaths([f], { gitNull: true, renderRunner: 'hybrid', tiaGraph: ORACLE });
    assert.equal(r.route, null, `${f} 未登记进 ROUTABLE，route 必须为 null`);
    assert.equal(r.plan.full, true, `${f} 未登记进 ROUTABLE，必须 Fail-Closed 回退全量`);
  }
  // 删除/不存在（不在 tiaGraph.code 中）与无静态引用（在 tiaGraph.code 中但 affectedTests 为空）：
  // 使用合成确定性 tiaGraph 守卫两条 Fail-Closed 回落目录级路径，避免随 main 真实源码新增 import 漂移。
  const unreferencedPath = 'core/kernel/__unreferenced__.mjs';
  const deletedPath = 'core/kernel/deleted.mjs';
  const syntheticGraph = {
    ...ORACLE,
    code: new Set([...ORACLE.code, unreferencedPath]),
    affectedTests: p => (p === unreferencedPath ? new Set() : ORACLE.affectedTests(p)),
  };
  assert.equal(syntheticGraph.code.has(unreferencedPath), true);
  assert.equal(syntheticGraph.code.has(deletedPath), false);
  for (const f of [unreferencedPath, deletedPath]) {
    const withGraph = classifyCiPaths([f], { gitNull: true, tiaGraph: syntheticGraph });
    const withoutGraph = classifyCiPaths([f], { gitNull: true });
    assert.equal(withGraph.route.fileTia, false, `${f} 无静态引用或不存在，应回落目录级`);
    assert.deepEqual(withGraph.plan, withoutGraph.plan, `${f} 回落结果必须与目录级保守上界一致`);
  }
  console.log(`SYNAPSE_TIA_CORE files=${coreSrcFiles.length} unregistered=${unregisteredCoreSrcFiles.length} file_tia_narrowed=${narrowedCount} zero_vmax=${zeroVmaxCount} missed=0`);
});

// renderSourceFiles() 用 readdirSync 按目录遍历 core/kernel/、beiming/kernel/eval/、beiming/sources/three/、beiming/host/page/ 下的 .js / .mjs，
// beiming/cards/m1a-cards.test.mjs（a 片）与 beiming/kernel/conformance/conformance.test.mjs（b 片）把扫到的文件当数据读；静态 import 图里
// 没有从这两个测试指向根下新文件的边，--tia 把根下文件收窄到静态受影响域时会剪掉整个 beiming 域。下面两个用例守：收窄后读它的分片必跑。
const SCAN_TIA = { gitNull: true, renderRunner: 'hybrid', tiaGraph: ORACLE };
const SCAN_LEGS = [['unit', 'tests-beiming-a'], ['unit', 'tests-beiming-b'], ['unit', 'tests-beiming-c'], ['render', 'tests-beiming-a'], ['render', 'tests-beiming-b'], ['render', 'tests-beiming-c'], ['windows', 'tests-beiming-a'], ['windows', 'tests-beiming-b']];
function assertScanLegs(f, r) {
  for (const [m, leg] of SCAN_LEGS) assert.ok(r.plan[m].some(l => l.part === leg), `${f} 被 renderSourceFiles() 按目录扫描，${m} (${leg}) 会读到它，--tia 计划 ${partsOf(r.plan, m)} 却没有它`);
}

test('目录扫描根保域（合成）：core/kernel/** 新增文件仅被 core/verify/bench.test.mjs 静态引用时，--tia 计划仍必含 beiming 域', () => {
  const added = 'core/kernel/__tia_added__.mjs';
  // 只被 core/verify/ 下的默认测试（bench.test.mjs）静态引用；这里不写测试文件的路径字面量，否则静态图会把本文件算成它的读者
  const only = ORACLE.tests.filter(t => t.startsWith('core/verify/'));
  assert.ok(only.length >= 1, '默认测试清单里没有 core/verify/ 下的测试，合成用例会空转');
  assert.deepEqual([...new Set(only.map(domainOf))], ['core']);
  const r = classifyCiPaths([added], { ...SCAN_TIA, tiaGraph: { ...ORACLE, code: new Set([...ORACLE.code, added]), affectedTests: p => (p === added ? new Set(only) : ORACLE.affectedTests(p)) } });
  assert.equal(r.plan.full, false, `${added} 不应退回全量`);
  assert.equal(r.route.fileTia, true, `${added} 应命中文件级 TIA 收窄`);
  assertScanLegs(added, r);
});

test('目录扫描根保域（真实引用图）：renderSourceFiles() 扫描清单里的每个 .js / .mjs 在 --tia 下都必跑 unit (tests-beiming) + render (tests-beiming-a/b) + windows (tests-beiming)', () => {
  const scanned = renderSourceFiles(REPO);
  assert.ok(scanned.length >= 40, `renderSourceFiles() 只扫到 ${scanned.length} 个文件，用例会空转`);
  let narrowed = 0;
  for (const f of scanned) {
    const r = classifyCiPaths([f], SCAN_TIA);
    if (r.route?.fileTia) narrowed++;
    assertScanLegs(f, r);   // 未登记进 ROUTABLE 的根（beiming/kernel/eval/、beiming/host/page/）本来就是全量，同样必含
  }
  assert.ok(narrowed >= 10, `扫描清单里被 --tia 收窄的文件只有 ${narrowed} 个，用例会空转`);
});

// 静态守卫：core/api/ 承载 FFmpeg 媒体链路，core/jobs/ 被 core/api/ 与 render (tests-render-env) 域测试直接导入，
// 二者均影响含 FFmpeg / 渲染的测试域，不得进入纯 Node 非渲染后端白名单。
test('PURE_BACKEND_NODE_PREFIXES 静态守卫：core/api/ 与 core/jobs/ 不得加回纯后端白名单，改它们必须跑受影响的 render 分片', () => {
  for (const [prefix, min] of [['core/api/', 5], ['core/jobs/', 2]]) {
    assert.ok(!PURE_BACKEND_NODE_PREFIXES.includes(prefix), prefix);
    const files = [...ORACLE.tracked].filter(f => f.startsWith(prefix) && /\.(?:mjs|js|cjs)$/i.test(f));
    assert.ok(files.length >= min, prefix);
    if (prefix === 'core/jobs/') assert.ok(files.filter(f => !DISCOVERED_TEST_RE.test(f)).length >= min, prefix);
    for (const f of files) {
      const r = classifyCiPaths([f], { gitNull: true });
      assert.equal(r.pure_backend_only, false, f);
      assert.equal(r.run_render, true, f);
      assert.ok(r.plan.render.some(l => l.part === 'tests-rest-b'), f);
      if (prefix === 'core/jobs/' && !DISCOVERED_TEST_RE.test(f)) assert.ok(r.plan.render.some(l => l.part === 'tests-render-env'), f);
    }
  }
});

test('golden / smoke 像素与出片路径静态不变量：任一可直达或经静态引用图传递影响 GOLDEN_PIXEL_PATHS / SMOKE_PATHS 的非测试路径绝不允许跳过 render (golden) / render (smoke)', () => {
  assert.ok(GOLDEN_PIXEL_PATHS.length >= 12 && ORACLE.pixelClosure.size >= 50, 'pixelPaths 闭包规模异常偏小');
  assert.ok(SMOKE_PATHS.length >= 20 && ORACLE.smokeClosure.size >= 200, 'smokePaths 闭包规模异常偏小');
  for (const [part, closure, matches] of [['golden', ORACLE.pixelClosure, isGoldenPixelPath], ['smoke', ORACLE.smokeClosure, isSmokePath]]) {
    for (const p of closure) {
      if (DISCOVERED_TEST_RE.test(p) || isPureDocOrSitePath(p)) continue;
      for (const opts of [{}, { tiaGraph: ORACLE }]) {
        const r = classifyCiPaths([p], opts);
        assert.ok(r.run_render && r.plan.render.some(l => l.part === part), `${p} 必须保留 render (${part})`);
      }
    }
    for (const [area, spec] of Object.entries(ROUTABLE)) {
      const re = spec.fileRe ?? /\.(?:mjs|js|cjs|py)$/i;
      const hit = [...ORACLE.tracked].find(f => f.startsWith(area) && re.test(f) && !DISCOVERED_TEST_RE.test(f) && (matches(f) || closure.has(f)));
      if (hit) assert.notEqual(spec[part], false, `${area} 的受控文件 ${hit} 可通向 ${part}`);
    }
  }
});

test('文件级 TIA 对 core/foundation 与 core/backends 精确判定 golden/smoke：非出片链路 4 个独立文件在 --tia 下不触发，出片链路文件双模式均触发', () => {
  const nonRenderFiles = [
    'core/foundation/index.mjs',
    'core/foundation/repro.mjs',
    'core/foundation/sqlite-runtime.mjs',
    'core/foundation/yaml.mjs',
  ];
  for (const f of nonRenderFiles) {
    assert.equal(ORACLE.pixelClosure.has(f), false, `${f} 不在金标准像素闭包中`);
    assert.equal(ORACLE.smokeClosure.has(f), false, `${f} 不在冒烟闭包中`);
    const tia = classifyCiPaths([f], { gitNull: true, tiaGraph: ORACLE });
    assert.equal(tia.route.fileTia, true, `${f} 应命中文件级 TIA`);
    assert.equal(tia.plan.need_golden, false, `${f} 在 --tia 下不应触发 golden`);
    assert.equal(tia.plan.need_smoke, false, `${f} 在 --tia 下不应触发 smoke`);
    assert.equal(tia.plan.render.some(l => l.part === 'golden' || l.part === 'smoke'), false, f);
    const dir = classifyCiPaths([f], { gitNull: true });
    assert.equal(dir.plan.need_golden, true, `${f} 未传 tiaGraph 时应按目录级上界 Fail-Closed 触发 golden`);
    assert.equal(dir.plan.need_smoke, true, `${f} 未传 tiaGraph 时应按目录级上界 Fail-Closed 触发 smoke`);
  }

  const renderChainFiles = [
    'core/foundation/png.mjs',
    'core/foundation/ffmpeg.mjs',
    'core/foundation/config.mjs',
    'core/foundation/film-json.mjs',
    'core/foundation/python.mjs',
    'core/backends/webgpu/host.mjs',
    'core/backends/webgpu/yuv.mjs',
    'core/backends/webgpu/tsl/resources.mjs',
    'core/kernel/errors.mjs',
  ];
  for (const f of renderChainFiles) {
    for (const opts of [{ gitNull: true }, { gitNull: true, tiaGraph: ORACLE }]) {
      const r = classifyCiPaths([f], opts);
      assert.equal(r.plan.need_golden, true, `${f} 在出片链路上，必须触发 golden`);
      assert.equal(r.plan.need_smoke, true, `${f} 在出片链路上，必须触发 smoke`);
      assert.ok(r.plan.render.some(l => l.part === 'golden'), f);
      assert.ok(r.plan.render.some(l => l.part === 'smoke'), f);
    }
  }
});

test('真实依赖图包含足够的 tools 域测试，且至少一个命中 core/media/', () => {
  const toolsTests = ORACLE.tests.filter(file => domainOf(file) === 'tools');
  assert.ok(toolsTests.length >= 20, `tools 域测试只有 ${toolsTests.length} 个，口径可能变了`);
  assert.ok(toolsTests.some(file => ORACLE.hit(file, 'core/media/')), 'core/media/ 应仍被至少一个 tools 域测试命中');
});

test('跨模块依赖：按真实的 import 图，每个可分流区域波及的测试域与 beiming 分片都在表里（0 漏检），每个区域都有测试盯着（非 Vacuously True）', () => {
  const allDomains = new Set(discover(REPO).map(s => s.domain));
  for (const [area, spec] of Object.entries(ROUTABLE)) {
    assert.ok(spec.domains.every(d => allDomains.has(d)), `${area}：表里有不存在的测试域`);
    assert.ok(ORACLE.tests.some(t => ORACLE.hit(t, area)), `${area}：没有任何测试 import 它，要么补测试，要么从 ROUTABLE 拿掉`);
    const outside = ORACLE.tests.filter(file => ORACLE.hit(file, area) && !routeCoversTest(spec, file));
    assert.deepEqual(outside, [], `${area}：这些测试会被波及，却不在表里`);
  }
});

test('只改测试文件不漏掉读它的测试：被别的域（或 beiming / engine 另一片）的测试当数据读的测试文件，改到必须一律全量', () => {
  const engineHalf = f => (splitEngine(SUITES.find(s => s.id === 'engine:node')?.files ?? []).a.includes(f) ? 'a' : 'b');
  const shardOf = t => (domainOf(t) === 'beiming' ? `beiming-${beimingHalf(t)}` : domainOf(t) === 'engine' ? `engine-${engineHalf(t)}` : domainOf(t));
  const shared = ORACLE.tests.filter(t => ORACLE.tests.some(u => u !== t && ORACLE.reads(u, t) && shardOf(u) !== shardOf(t)));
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
function checkCase({ tainted, paths }, tiaGraph = null) {
  const { route, plan, blocking, run_render, run_env_smoke } = classifyCiPaths(paths, tiaGraph ? { tiaGraph } : {});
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
  if (blocking.some(p => !DISCOVERED_TEST_RE.test(p) && (isSmokePath(p) || ORACLE.smokeClosure.has(p)))) {
    assert.equal(run_render, true, `${paths} 命中 smokePaths 闭包，绝不允许跳过 render`);
    assert.ok(plan.render.some(l => l.part === 'smoke'), `${paths} 命中 smokePaths 闭包，绝不允许跳过 smoke`);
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
        // audio:node 合并跑在 unit tests-ci 与 windows tests-api-prod 里，只改 audio:python 文件时这两片跑不到受影响文件；
        // audio:python 与 engine:node 按文件二分，只改其中一半时另一片也跑不到受影响测试。这两类都不算误降级
        const audioShardHit = ((m === 'unit' && l.part === 'tests-ci') || ((m === 'windows' || m === 'render') && (l.part.startsWith('tests-audio-') || l.part === 'tests-api-prod'))) && live.some(f => domainOf(f) === 'audio');
        const engineShardHit = m === 'render' && l.part.startsWith('tests-engine-') && live.some(f => domainOf(f) === 'engine');
        const windowsShardHit = m === 'windows' && l.shard && live.some(f => domainOf(f) === l.shard_domain);
        if (!live.some(f => legFiles.has(f)) && !audioShardHit && !engineShardHit && !windowsShardHit) { STATS.downgraded++; assert.fail(`${m}：${l.part} 不跑任何受影响的测试`); }
      }
    }
  }
  if (route.testOnly) STATS.testOnly++;
  assert.deepEqual(classifyCiPaths([...[...paths].reverse(), ...paths], tiaGraph ? { tiaGraph } : {}).plan, plan);
}
for (const c of CASES) test(`Property-Based Test #${c.i}：${c.paths.join(' ')}`, () => { checkCase(c, null); checkCase(c, ORACLE); });

test(`Property-Based Test 汇总：种子 ${SEED}，${CASES.length} 组 × 2 模式（目录级 + 文件级 TIA）`, () => {
  assert.deepEqual([STATS.cases, STATS.missed, STATS.downgraded], [CASES.length * 2, 0, 0]);
  assert.ok(STATS.full >= 80 && STATS.routed >= 80 && STATS.testOnly >= 20, '生成的用例要同时覆盖到全量回退、分流与只改测试');
  console.log(`Property-Based Test：${STATS.cases} 次评估（${CASES.length} 组 × 2 模式） / ${STATS.paths} 条路径（种子 ${SEED}）：分流 ${STATS.routed}（其中只改测试文件 ${STATS.testOnly}）、全量回退 ${STATS.full}；漏检 ${STATS.missed}，误降级 ${STATS.downgraded}；全部执行`);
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
  assert.ok(testRuns[0].includes('${{ matrix.tests_args }}'));
  assert.ok(jobLines.some(line => line.includes("include: ${{ fromJSON(needs.filter.outputs.plan || '{}').unit24 }}")));
  const unitNode24Domains = new Set(FULL.unit24.flatMap(l => /^--only ([\w,-]+)$/.exec(l.tests_args)[1].split(',')));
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

test('CommonJS require 的接收者决定无扩展名依赖边和受影响测试域', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tia-require-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = 'core/api/shared.mjs';
  const base = 'tests/core/base.test.mjs';
  const candidate = 'tests/offscreen/candidate.test.mjs';
  const files = [target, base, candidate];
  for (const file of files) fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(dir, target), '');
  const arg = "'../../core/api/shared'";
  fs.writeFileSync(path.join(dir, base), `require(${arg})`);
  const positive = [
    `require(${arg})`, `[...require(${arg})]`, `fn(...require(${arg}))`,
    `module.require(${arg})`, `module?.require(${arg})`, `module?.require?.(${arg})`,
    `(module).require(${arg})`, `( module )?.require(${arg})`, `((module)).require(${arg})`,
    `function load() { return (module).require(${arg}) }`, `export default (module).require(${arg})`,
    `if (ready(")")) (module).require(${arg})`, `while (ready) ((module)).require(${arg})`,
    `for (const x of xs) (module).require(${arg})`, `for (const x of (module).require(${arg})) {}`,
    `module /* c */ .require(${arg})`, `const pattern = /end\\//; module.require(${arg})`,
  ];
  const negative = [
    'obj.if(x)(module).require', 'obj /* c */ .require', 'obj?. /* c */ require', 'obj.require', 'obj?.require', 'foo.module.require', 'foo?.module?.require', '(obj).require',
    'foo(module).require', 'foo (module)?.require', 'foo((module)).require', 'foo()(module).require',
    'foo[0](module).require', '$foo(module).require', 'foo.return(module).require', 'my_require', 'xmodule.require',
  ].map(callee => `${callee}(${arg})`);
  for (const source of [...positive, ...negative]) {
    fs.writeFileSync(path.join(dir, candidate), source);
    const graph = buildTiaGraph(dir, { trackedFiles: files, suites: [{ files: [base, candidate] }] });
    const expected = positive.includes(source);
    assert.equal(graph.affectedTests(target).has(candidate), expected, source);
    const { route } = classifyCiPaths([target], { gitNull: true, tiaGraph: graph });
    assert.equal(route.domains.includes('offscreen'), expected, source);
  }
});

test('TIA 静态图：语句边界不跨行吞噬、Python 相对导入展开及 Acorn 独立 AST 对照 0 漏检', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-tia-graph-'));
  const link = path.join(dir, 'alias.mjs');
  const win = process.platform === 'win32';
  const files = {
    'src/decoy.mjs': 'export const d = 0;\n',
    'src/real.mjs': 'export const r = 1;\n',
    'src/entry.test.mjs': 'export default function h() {\n  obj.require(\'./decoy\'); return "from \'./decoy\'";\n}\nimport { r } from \'./real\';\nexport const ok = r;\n',
    'pkg/__init__.py': '', 'pkg/parent_mod.py': 'P = 1\n', 'pkg/b.py': 'B2 = 2\n',
    'pkg/sub/__init__.py': '', 'pkg/sub/a.py': 'A = 1\n', 'pkg/sub/b.py': 'B = 2\n',
    'pkg/sub/nested/__init__.py': '', 'pkg/sub/nested/leaf_one.py': 'L1 = 1\n', 'pkg/sub/nested/leaf_two.py': 'L2 = 2\n',
    'pkg/sub/test_rel.py': 'from . import a, b as b_alias\nfrom .. import parent_mod\nfrom .nested import (\n    leaf_one,\n    leaf_two as lt,  # inline comment\n)\n',
    'tests/audio/test_semi.py': "x = '; import pkg.parent_mod;'; import pkg.b; y = 2 # ; import pkg.parent_mod\n",
    'pkg/sub/test_semi.py': 'x = 1; from . import a; x = 2\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  fs.symlinkSync(path.join(dir, win ? 'src' : 'src/real.mjs'), link, win ? 'junction' : 'file');
  t.after(() => {
    (win ? fs.rmdirSync : fs.unlinkSync)(link);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const testFiles = Object.keys(files).filter(f => f.endsWith('.test.mjs') || path.basename(f).startsWith('test_'));
  const g = buildTiaGraph(dir, { trackedFiles: [...Object.keys(files), 'alias.mjs'], suites: [{ files: testFiles }] });
  assert.equal(g.code.has('alias.mjs'), false);
  assert.equal(g.affectedTests('src/decoy.mjs').has('src/entry.test.mjs'), false);
  assert.ok(g.affectedTests('src/real.mjs').has('src/entry.test.mjs'), 'export default 不得跨行吞噬后续真实 import');
  assert.equal(g.affectedTests('pkg/parent_mod.py').has('tests/audio/test_semi.py'), false);
  assert.ok([...g.affectedTests('pkg/b.py')].map(domainOf).includes('audio') && g.affectedTests('pkg/sub/a.py').has('pkg/sub/test_semi.py'), 'Python 分号同行语句不得丢失受影响域');
  for (const pyDep of ['pkg/sub/a.py', 'pkg/sub/b.py', 'pkg/parent_mod.py', 'pkg/sub/nested/leaf_one.py', 'pkg/sub/nested/leaf_two.py']) {
    assert.ok(g.affectedTests(pyDep).has('pkg/sub/test_rel.py'), `Python 相对导入遗漏子模块 ${pyDep}`);
  }

  // 全仓独立 Acorn AST 对照：校验 buildTiaGraph 对所有可解析 JS/ESM 静态/动态/new URL 相对边 0 漏检
  const jsExts = ['', '.js', '.mjs', '.cjs', '/index.js', '/index.mjs'];
  const astEdges = new Map();
  const walk = (node, fn) => {
    if (!node || typeof node !== 'object') return;
    fn(node);
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) for (const x of v) walk(x, fn);
      else if (v && typeof v.type === 'string') walk(v, fn);
    }
  };
  let parsedJsFiles = 0;
  for (const [f, src] of ORACLE.code) {
    if (!/\.(?:mjs|js|cjs)$/.test(f)) continue;
    let ast = null;
    for (const sourceType of ['module', 'script']) {
      try { ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType, allowHashBang: true }); break; } catch { /* fallback */ }
    }
    if (!ast) continue;
    parsedJsFiles++;
    const deps = new Set();
    walk(ast, n => {
      let spec = null;
      if ((n.type === 'ImportDeclaration' || n.type === 'ExportNamedDeclaration' || n.type === 'ExportAllDeclaration') && typeof n.source?.value === 'string') spec = n.source.value;
      else if (n.type === 'ImportExpression' && n.source?.type === 'Literal' && typeof n.source.value === 'string') spec = n.source.value;
      else if (n.type === 'CallExpression' && n.callee?.type === 'Identifier' && n.callee.name === 'require' && n.arguments[0]?.type === 'Literal' && typeof n.arguments[0].value === 'string') spec = n.arguments[0].value;
      else if (n.type === 'CallExpression' && n.callee?.type === 'MemberExpression' && !n.callee.computed && n.callee.object.type === 'Identifier' && n.callee.object.name === 'module' && n.callee.property.name === 'require' && typeof n.arguments[0]?.value === 'string') spec = n.arguments[0].value;
      else if (n.type === 'NewExpression' && n.callee?.type === 'Identifier' && n.callee.name === 'URL' && n.arguments[0]?.type === 'Literal' && typeof n.arguments[0].value === 'string' && n.arguments[1]?.type === 'MemberExpression' && n.arguments[1].property?.name === 'url') spec = n.arguments[0].value;
      if (!spec || !spec.startsWith('.')) return;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec));
      const target = jsExts.map(e => base + e).find(c => ORACLE.code.has(c));
      if (target) deps.add(target);
    });
    astEdges.set(f, deps);
  }
  assert.ok(parsedJsFiles >= 200, `独立 Acorn 解析文件数异常偏小：${parsedJsFiles}`);
  const missed = [];
  for (const tFile of ORACLE.tests) {
    if (!astEdges.has(tFile)) continue;
    const seen = new Set([tFile]);
    for (const q = [tFile]; q.length;) for (const d of astEdges.get(q.pop()) ?? []) if (!seen.has(d)) { seen.add(d); q.push(d); }
    for (const dep of seen) if (!ORACLE.reads(tFile, dep)) missed.push(`${tFile} -> ${dep}`);
  }
  assert.deepEqual(missed, [], `Acorn 独立 AST 对照发现 TIA 漏检边：\n${missed.slice(0, 10).join('\n')}`);
});
