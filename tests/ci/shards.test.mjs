// tests/ci/shards.mjs 的分片表与 tests/ci/shard-tests.mjs（beiming 域 a / b 两片的执行器）。全部离线，不在本机跑真实的渲染测试：
// 1) beiming 二分：并集 = 当前仓库 beiming 域的全部测试文件（0 遗漏）、交集为空（0 重复）、两片都非空、结果确定，新目录自动落 b；
// 2) 耗时均衡：每个一级子目录都登记了 main 实跑的耗时（新目录 → 红），两片的串行耗时和相差不超过 15%；
// 3) planCi：全量 = 三张分片表；分流是全量的子集，未认领的域由兜底片接住，只改测试不跑冒烟，空矩阵退回全量；
// 3b) engine:node 重文件隔离：r187-look 三个拆分重文件共占 a 片并发执行、其余全部文件归 b 片（并集 = 全集、交集为空、两片非空、与输入顺序无关、新文件自动落 b），缺席时退回稳定奇偶二分；
// 4) shard-tests.mjs 在夹具仓库上真跑：只跑本片的文件，另一片的失败不影响本片，参数错误退出码 2。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discover, resolvePython } from '../../tools/run-tests.mjs';
import { makeRepo, runNode, REPO } from './helpers.mjs';
import { splitWindows, splitCi, splitOffscreen, OFFSCREEN_HEAVY_WEIGHTS, UNIT_LEGS, UNIT24_LEGS, RENDER_LEGS, WINDOWS_LEGS, RENDER_HOSTED_RUNS_ON, RENDER_ISOLATED_RUNS_ON, RENDER_HYBRID_ISOLATED_PARTS, AUDIO_PY_HEAVY_WEIGHTS, AUDIO_PY_CC_REQUIRED, WINDOWS_AUDIO_PY_ISOLATED, BEIMING_PARTS, BEIMING_QA_WEIGHT, BEIMING_WEIGHT, BEIMING_CC_REQUIRED, ENGINE_HEAVY_ISOLATED, GOLDEN_PIXEL_PATHS, SMOKE_PATHS, ROUTABLE, isGoldenPixelPath, isSmokePath, renderRunsOn, splitBeiming, splitEngine, splitAudioPy, beimingHalf, planCi } from './shards.mjs';
import { evaluateShardResults, mergeResults } from './shard-tests.mjs';

const BEIMING = discover(REPO).find(s => s.id === 'beiming:node')?.files ?? [];
const AUDIO_PY = discover(REPO).find(s => s.id === 'audio:python')?.files ?? [];
const ENGINE = discover(REPO).find(s => s.id === 'engine:node')?.files ?? [];
const parts = (plan, m) => plan[m].map(l => l.part);

test('beiming 域按一级子目录分 a / b / c 三片：并集 = 全集（0 遗漏）、交集为空（0 重复）、三片都非空、结果确定，新目录自动落托管 c 片，含 cc 依赖用例锁定托管槽位', () => {
  assert.ok(BEIMING.length > 200, `beiming 域应有两百多个测试文件，现在是 ${BEIMING.length}`);
  const { a, b, c } = splitBeiming(BEIMING);
  assert.deepEqual([...a, ...b, ...c].sort(), [...BEIMING].sort(), '三片并起来要恰好等于原 tests-beiming 的测试集合');
  assert.equal(a.length + b.length + c.length, BEIMING.length, '同一个文件不能同时落进多片');
  assert.ok(a.length > 40 && b.length > 40 && c.length > 40, `三片都要有分量：a ${a.length}、b ${b.length}、c ${c.length}`);
  const sorted = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v].sort()]));
  assert.deepEqual(sorted(splitBeiming([...BEIMING].reverse())), sorted({ a, b, c }), '分片只看路径，与输入顺序无关');
  for (const f of BEIMING) assert.ok({ a, b, c }[beimingHalf(f)].includes(f), `${f} 应落在 beimingHalf 指定的片里`);
  assert.equal(beimingHalf('beiming/new-dir/x.test.mjs'), 'c', '没登记的新目录落托管 c 片，不会漏');
  assert.equal(beimingHalf('beiming/cards/x.test.mjs'), 'a');
  assert.equal(beimingHalf('beiming/observe/x.test.mjs'), 'b');
  assert.equal(beimingHalf('beiming/jobs/safety.test.mjs'), 'c');
  // 零降质硬锁：所有依赖 cc 编译器的 beiming 用例在 hybrid 模式下必须落在带 cc 的托管 ubuntu-24.04 分片，绝不漂移到无 cc 自托管槽位
  for (const ccFile of BEIMING_CC_REQUIRED) {
    assert.ok(BEIMING.includes(ccFile), `BEIMING_CC_REQUIRED 里的 ${ccFile} 不在 beiming:node 清单中`);
    const part = `tests-beiming-${beimingHalf(ccFile)}`;
    assert.equal(renderRunsOn(part, 'hybrid'), RENDER_HOSTED_RUNS_ON, `${ccFile} 归属 ${part}，在 hybrid 模式下必须留在带 cc 的托管 ${RENDER_HOSTED_RUNS_ON}`);
    assert.ok(!RENDER_HYBRID_ISOLATED_PARTS.includes(part), `${part} 含 cc 依赖用例 ${ccFile}，不得进入无 cc 自托管槽位`);
  }
});

test('audio:python 域按重文件权重 LPT 均衡二分：a ∪ b == 全部 audio python 测试、a ∩ b == ∅、两片数量与重文件权重均衡且与输入顺序无关，cc 依赖用例锁定在带 cc 的托管 tests-audio-b', () => {
  assert.ok(AUDIO_PY.length >= 30, `audio:python 应有三十多个测试文件，现在是 ${AUDIO_PY.length}`);
  const { a, b } = splitAudioPy(AUDIO_PY);
  assert.deepEqual([...a, ...b].sort(), [...AUDIO_PY].sort(), 'a ∪ b 必须严格等于全部 audio:python 测试文件（0 遗漏）');
  assert.deepEqual(a.filter(f => b.includes(f)), [], 'a ∩ b 必须为空（0 重复）');
  assert.equal(a.length + b.length, AUDIO_PY.length);
  assert.ok(a.length > 0 && b.length > 0 && Math.abs(a.length - b.length) <= 1, `两片数量差不得超过 1：a=${a.length}, b=${b.length}`);
  assert.deepEqual(splitAudioPy([...AUDIO_PY].reverse()), { a, b }, '稳定排序二分与输入顺序无关');
  const wOf = list => list.reduce((s, f) => s + (AUDIO_PY_HEAVY_WEIGHTS[f.slice(f.lastIndexOf('/') + 1)] ?? 1), 0);
  const [wA, wB] = [wOf(a), wOf(b)];
  assert.ok(Math.abs(wA - wB) < 0.15 * Math.max(wA, wB), `audio:python 两片权重失衡：a=${wA}s, b=${wB}s`);
  // 零降质硬锁：test_cli_signal_state.py 含 test_real_casebook_native_handlers_before_python_initialization（要求 Linux 动态链接器与 cc），
  // 必须固定在带 cc 的托管 ubuntu-24.04 分片 tests-audio-b，不能随权重微调漂移到无 cc 的自托管 tests-audio-a。
  assert.equal(renderRunsOn('tests-audio-b', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'tests-audio-b 必须留在带 cc 的托管 ubuntu-24.04');
  for (const ccFile of AUDIO_PY_CC_REQUIRED) {
    assert.ok(AUDIO_PY.includes(ccFile), `AUDIO_PY_CC_REQUIRED 里的 ${ccFile} 不在 audio:python 清单中`);
    assert.ok(b.includes(ccFile) && !a.includes(ccFile), `${ccFile} 必须固定归属带 cc 的 tests-audio-b，不得落入无 cc 的 tests-audio-a`);
  }
});

test('Windows 文件分片覆盖所有文件一次，顺序稳定，单文件孤峰 test_audio_stream.py 独占 a 片、b/c 均衡，ci 二分隔离两个重型 pre-push 文件，offscreen LPT 二分隔离 webgpu-scaffold', () => {
  for (const domain of ['audio', 'ci', 'beiming', 'offscreen']) {
    const files = domain === 'audio' ? AUDIO_PY : discover(REPO).find(s => s.id === `${domain}:node`).files;
    const split = splitWindows(domain, files);
    assert.deepEqual(splitWindows(domain, [...files].reverse()), split);
    assert.deepEqual(Object.values(split).flat().sort(), [...files].sort());
    assert.ok(Object.values(split).every(part => part.length));
    if (domain === 'audio') {
      assert.deepEqual(Object.keys(split), ['a', 'b', 'c']);
      assert.deepEqual(split.a, [...WINDOWS_AUDIO_PY_ISOLATED].sort(), 'Windows 上 >350s 单文件必须独占 tests-audio-py-a，不与其余文件争抢');
      const [wB, wC] = ['b', 'c'].map(k => split[k].reduce((sum, f) => sum + (AUDIO_PY_HEAVY_WEIGHTS[f.split('/').at(-1)] ?? 1), 0));
      assert.ok(Math.min(wB, wC) > 0.85 * Math.max(wB, wC), `Windows audio b/c 权重失衡：b=${wB}, c=${wC}`);
      assert.ok(Math.abs(split.b.length - split.c.length) <= 1, `Windows audio b/c 数量差不得超过 1：b=${split.b.length}, c=${split.c.length}`);
    }
    if (domain === 'ci') {
      assert.deepEqual(split, splitCi(files), 'Windows 与 Linux unit-node24 共用同一 splitCi 分片结果');
      const aHasSnap = split.a.some(f => f.endsWith('pre-push-snapshot.test.mjs'));
      const aHasPol = split.a.some(f => f.endsWith('pre-push-policy.test.mjs'));
      assert.notEqual(aHasSnap, aHasPol, 'pre-push-snapshot 与 pre-push-policy 必须拆到不同 ci 分片');
    }
    if (domain === 'offscreen') {
      assert.deepEqual(split, splitOffscreen(files));
      assert.deepEqual(Object.keys(split), ['a', 'b']);
      assert.ok(split.a.includes('tests/offscreen/webgpu-scaffold.test.mjs'), 'webgpu-scaffold.test.mjs（263s）必须落入 a 片');
      assert.ok(!split.b.includes('tests/offscreen/webgpu-scaffold.test.mjs'), 'webgpu-scaffold.test.mjs 不得重复落入 b 片');
      assert.equal(split.a.length + split.b.length, files.length, 'offscreen 两片总数必须严格等于全集');
      assert.ok(OFFSCREEN_HEAVY_WEIGHTS['webgpu-scaffold.test.mjs'] >= 200);
    }
  }
  assert.throws(() => splitWindows('unknown-domain', ['a.test.mjs']), /不支持的 Windows 分片域/);
});

test('engine:node 域重文件隔离分片：r187-look 拆分重文件共占 a 片并发执行、其余文件全归 b 片，a ∪ b == 全部 engine node 测试、a ∩ b == ∅、两片非空、与输入顺序无关', () => {
  assert.ok(ENGINE.length >= 20, `engine:node 应有二十多个测试文件，现在是 ${ENGINE.length}`);
  const { a, b } = splitEngine(ENGINE);
  assert.deepEqual([...a, ...b].sort(), [...ENGINE].sort(), 'a ∪ b 必须严格等于全部 engine:node 测试文件（0 遗漏）');
  assert.deepEqual(a.filter(f => b.includes(f)), [], 'a ∩ b 必须为空（0 重复）');
  assert.equal(a.length + b.length, ENGINE.length);
  assert.ok(a.length > 0 && b.length > 0, `两片都要非空：a=${a.length}, b=${b.length}`);
  // 重文件隔离：独占 a 片，不与其他重型浏览器测试争抢 CPU / SwiftShader
  assert.deepEqual(a, [...ENGINE_HEAVY_ISOLATED].sort(), `a 片应只含隔离名单里的重文件：${a.join(', ')}`);
  assert.deepEqual(b, ENGINE.filter(f => !ENGINE_HEAVY_ISOLATED.includes(f)).sort(), 'b 片应含其余全部文件（含 gpu 与 r187-toon-regression 两个次重文件）');
  for (const heavy of ENGINE_HEAVY_ISOLATED) {
    assert.ok(ENGINE.includes(heavy), `隔离名单里的重文件 ${heavy} 不在 engine:node 里了：改名或删除后请同步更新 ENGINE_HEAVY_ISOLATED`);
  }
  // 未来新增的 engine 文件自动落 b 片，不会漏
  assert.deepEqual(splitEngine([...ENGINE, 'engine/brand-new/x.test.mjs']), { a, b: [...b, 'engine/brand-new/x.test.mjs'].sort() }, '新文件自动落 b 片');
  assert.deepEqual(splitEngine([...ENGINE].reverse()), { a, b }, '稳定排序与输入顺序无关');
  // 隔离名单里的重文件缺席时退回稳定奇偶二分，两片仍都非空且 0 遗漏 / 0 重复
  const rest = ENGINE.filter(f => !ENGINE_HEAVY_ISOLATED.includes(f));
  const fallback = splitEngine(rest);
  assert.deepEqual([...fallback.a, ...fallback.b].sort(), [...rest].sort());
  assert.deepEqual(fallback.a.filter(f => fallback.b.includes(f)), []);
  assert.ok(fallback.a.length > 0 && fallback.b.length > 0 && Math.abs(fallback.a.length - fallback.b.length) <= 1, `退回奇偶二分时两片数量差不得超过 1：a=${fallback.a.length}, b=${fallback.b.length}`);
});

test('tests-engine-a 预算与拆分不变量（item:2564 防再发门禁）：r187-look 三文件均被 CI 发现并进 a 片，且禁止回退为单文件串行 spawnSync', () => {
  const expected = [
    'engine/look/r187-look-patch-build.test.mjs',
    'engine/look/r187-look-regression.test.mjs',
    'engine/look/r187-look-single-install.test.mjs',
  ];
  const { a, b } = splitEngine(ENGINE);
  assert.deepEqual(a, expected, `tests-engine-a 必须发现并并行执行全部 3 个 r187-look 测试文件：${a.join(', ')}`);
  for (const f of expected) {
    assert.ok(ENGINE.includes(f), `${f} 必须被 engine:node 发现`);
    assert.ok(!b.includes(f), `${f} 不得重复落入 tests-engine-b`);
  }
  const read = rel => fs.readFileSync(path.join(REPO, rel), 'utf8');
  const regSrc = read('engine/look/r187-look-regression.test.mjs');
  const patchSrc = read('engine/look/r187-look-patch-build.test.mjs');
  const singleSrc = read('engine/look/r187-look-single-install.test.mjs');
  assert.ok(!regSrc.includes('engine/render/still.mjs'), 'r187-look-regression.test.mjs 不得回流重型 still.mjs 矩阵（已拆入 r187-look-patch-build.test.mjs）');
  assert.ok(!regSrc.includes('W5 单装 r187 同入口覆盖'), 'r187-look-regression.test.mjs 不得回流 W5 单装嵌套测试（已拆入 r187-look-single-install.test.mjs）');
  assert.ok(!/spawnSync\([^)]*still\.mjs/.test(patchSrc), 'r187-look-patch-build.test.mjs 禁止使用阻塞式 spawnSync 串行拉起 still.mjs');
  assert.ok(patchSrc.includes('runLookChildInGroup') && patchSrc.includes('mapPool('), 'r187-look-patch-build.test.mjs 必须经由 runLookChildInGroup + mapPool 有界并发执行并收口进程组');
  assert.ok(!/spawnSync\([^)]*--test/.test(singleSrc), 'r187-look-single-install.test.mjs 禁止使用阻塞式 spawnSync 嵌套跑 node --test');
  assert.ok(singleSrc.includes('runLookChildInGroup'), 'r187-look-single-install.test.mjs 必须经由 runLookChildInGroup 执行单装子套件并收口进程组');
});

test('三片耗时均衡：每个一级子目录都登记了实跑的有效墙钟贡献（新目录 → 红，先登记再挪片），a（含捎带 qa）/ b / c 三片相差不超过 15%', () => {
  const dirs = [...new Set(BEIMING.map(f => f.split('/')[1]))].sort();
  assert.deepEqual(Object.keys(BEIMING_WEIGHT).sort(), dirs, 'BEIMING_WEIGHT 要恰好覆盖 beiming 的一级子目录：新目录先实跑后登记耗时，删掉的目录要清掉');
  const sum = part => dirs.filter(d => beimingHalf(`beiming/${d}/x.test.mjs`) === part).reduce((s, d) => s + BEIMING_WEIGHT[d], 0) + (part === 'a' ? BEIMING_QA_WEIGHT : 0);
  const loads = BEIMING_PARTS.map(sum);
  assert.ok(Math.max(...loads) - Math.min(...loads) < 0.15 * Math.max(...loads), `a/b/c 三片有效墙钟 ${loads.map(v => v.toFixed(1)).join(' / ')} 秒，相差超过 15%：挪目录或更新耗时后再定 BEIMING_SPLIT`);
});

test('planCi：全量 = 四张分片表（render 按 LPT 耗时降序置顶 golden 与 smoke）；分流是全量的子集、未认领的域由兜底片接住、beiming 按 halves 收窄、只改测试同时跳过 smoke 与 golden、空矩阵退回全量', () => {
  const full = planCi({ full: true });
  for (const [m, legs] of [['unit', UNIT_LEGS], ['unit24', UNIT24_LEGS], ['render', RENDER_LEGS], ['windows', WINDOWS_LEGS]]) assert.deepEqual(parts(full, m), legs.map(l => l.part), `${m} 全量就是分片表`);
  assert.deepEqual(parts(full, 'render'), [
    'golden', 'smoke', 'tests-beiming-a', 'tests-engine-a', 'tests-engine-b',
    'tests-render-env', 'tests-beiming-b', 'tests-beiming-c', 'tests-rest-a', 'tests-rest-b', 'tests-audio-a', 'tests-audio-b',
  ], 'RENDER_LEGS 须按实测耗时 LPT 降序置顶并完成 tests-beiming 三分与 tests-rest 二分');
  assert.deepEqual(parts(full, 'windows'), [
    'core', 'tests-audio-py-a', 'tests-audio-py-b', 'tests-audio-py-c', 'tests-rest-a', 'tests-rest-b',
    'tests-beiming-a', 'tests-beiming-b', 'tests-offscreen-a', 'tests-offscreen-b', 'tests-core-media-a', 'tests-core-media-b',
    'tests-api-prod', 'tests-other', 'tests-bench',
  ], 'Windows 慢路优先，保留独立兜底');
  assert.equal(full.windows.find(l => l.part === 'tests-audio-py-a').shard, 'a');
  assert.equal(full.windows.find(l => l.part === 'tests-audio-py-b').shard, 'b');
  assert.equal(full.windows.find(l => l.part === 'tests-api-prod').tests_args, '--only production,qa,governance,invariants,native,lab,assets,packages,pathtrace,routes,audio --kind node', '原 tests-audio-node 并入 tests-api-prod（并带上 base 新增的 packages 域）');
  assert.equal(full.windows.find(l => l.part === 'tests-api-prod').needs_python, true, 'audio:node 测试要调 Python，tests-api-prod 仍装 Python');
  assert.equal(full.windows.find(l => l.part === 'tests-offscreen-a').needs_python, false);
  assert.equal(full.windows.find(l => l.part === 'tests-offscreen-b').needs_python, false);
  assert.equal(full.windows.find(l => l.part === 'tests-rest-a').tests_args, '--only ci');
  assert.equal(full.windows.find(l => l.part === 'tests-rest-a').needs_python, true);
  assert.equal(full.windows.find(l => l.part === 'tests-rest-b').needs_python, true);
  // 锁死全部 15 路 Windows 分片的 needs_python 清单（fail-closed：仅经实测零 Python 依赖的 tests-offscreen-a/b 为 false）
  assert.deepEqual(
    Object.fromEntries(full.windows.map(l => [l.part, l.needs_python])),
    {
      core: true,
      'tests-audio-py-a': true,
      'tests-audio-py-b': true,
      'tests-audio-py-c': true,
      'tests-rest-a': true,
      'tests-rest-b': true,
      'tests-beiming-a': true,
      'tests-beiming-b': true,
      'tests-offscreen-a': false,
      'tests-offscreen-b': false,
      'tests-core-media-a': true,
      'tests-core-media-b': true,
      'tests-api-prod': true,
      'tests-other': true,
      'tests-bench': true,
    },
    'WINDOWS_LEGS 的 needs_python 必须逐路精确锁死，严禁放宽含 Python 依赖的分片',
  );
  // 凡含 .py 测试、audio:python 路由、core 检查或 --skip 兜底的分片绝不可标 needs_python: false
  const pyDomainNames = new Set(discover(REPO).filter(s => s.kind === 'python').map(s => s.domain));
  for (const l of WINDOWS_LEGS) {
    assert.equal(typeof l.needs_python, 'boolean', `WINDOWS_LEGS (${l.part}) 须显式声明布尔 needs_python`);
    if (l.part === 'core' || l.catchAll || l.shard_domain === 'audio' || l.domains.some(d => pyDomainNames.has(d))) {
      assert.equal(l.needs_python, true, `Fail-Closed：${l.part} 含 .py 套件、audio-py 路由、core 或 --skip 兜底，绝不可设 needs_python: false`);
    }
  }
  assert.equal(full.unit.find(l => l.part === 'tests-beiming-a').shard, 'a');
  assert.equal(full.unit.find(l => l.part === 'tests-beiming-c').shard, 'c');
  assert.equal(full.unit.find(l => l.part === 'tests-ci').tests_args, '--only ci,audio --kind node', 'tests-ci 合并跑 ci 与 audio 的 Node 测试');
  assert.equal(full.unit.find(l => l.part === 'tests-rest-a').tests_args, '--only engine,offscreen', 'unit 原 tests-rest 按 LPT 拆出 tests-rest-a');
  assert.equal(full.unit.find(l => l.part === 'tests-rest-c').tests_args, '--only core,comp,native,paint,c-style,qa,render,production,style', 'unit 原 tests-rest-b 按 LPT 拆出 tests-rest-c');
  assert.equal(full.render.find(l => l.part === 'tests-rest-a').tests_args, '--only film,offscreen,style', 'render 原 tests-rest 按 LPT 拆出 tests-rest-a');
  assert.equal(full.render.find(l => l.part === 'tests-beiming-a').extra_only, 'qa', 'qa 域由 render tests-beiming-a 整域捎带');
  assert.equal(full.render.find(l => l.part === 'tests-beiming-a').shard_domain, 'beiming');
  assert.equal(full.render.find(l => l.part === 'tests-beiming-c').shard, 'c');
  assert.equal(full.render.find(l => l.part === 'tests-engine-a').shard_domain, 'engine');
  assert.equal(full.render.find(l => l.part === 'tests-engine-b').shard, 'b');
  assert.equal(full.full, true);
  const shape = p => [parts(p, 'unit'), parts(p, 'render'), parts(p, 'windows')];
  assert.deepEqual([planCi({ domains: ['beiming'], halves: ['b'], testOnly: true }), planCi({ domains: ['audio'] }), planCi({ domains: ['offscreen'], testOnly: true }), planCi({ domains: ['engine', 'film'], testOnly: true }), planCi({ domains: ['native', 'governance'], testOnly: true }), planCi({ domains: ['c-style', 'style', 'cli'], testOnly: true }), planCi({ domains: ['qa'], testOnly: true }), planCi({ domains: ['beiming', 'qa'], halves: ['b'], testOnly: true })].map(shape), [
    [['tests-beiming-b'], ['tests-beiming-b'], ['core', 'tests-beiming-a', 'tests-beiming-b']],
    [['tests-ci'], ['golden', 'smoke', 'tests-audio-a', 'tests-audio-b'], ['core', 'tests-audio-py-a', 'tests-audio-py-b', 'tests-audio-py-c', 'tests-api-prod']],
    [['tests-rest-a'], ['tests-rest-a'], ['core', 'tests-offscreen-a', 'tests-offscreen-b']],
    [['tests-media', 'tests-rest-a'], ['tests-engine-a', 'tests-engine-b', 'tests-rest-a'], ['core', 'tests-core-media-a', 'tests-core-media-b']],
    [['tests-rest-c', 'tests-rest-b'], ['tests-rest-b'], ['core', 'tests-api-prod']],
    [['tests-rest-c', 'tests-rest-b'], ['tests-rest-a', 'tests-rest-b'], ['core', 'tests-core-media-a', 'tests-core-media-b']],
    [['tests-rest-c'], ['tests-beiming-a'], ['core', 'tests-api-prod']],
    // halves 只收窄经 beiming 域命中的片：qa 仍由 render tests-beiming-a 捎带，不能因 halves=['b'] 而丢
    [['tests-beiming-b', 'tests-rest-c'], ['tests-beiming-a', 'tests-beiming-b'], ['core', 'tests-beiming-a', 'tests-beiming-b', 'tests-api-prod']],
  ]);
  // 不属于任何分片的域：unit 与 windows 由兜底片接住，render 没有可跑的路就退回全量
  assert.deepEqual(shape(planCi({ domains: ['tools'] })), [['tests-rest-b'], ['golden', 'smoke', 'tests-rest-b'], ['core', 'tests-other']], '改了代码默认（needGolden=true, needSmoke=true）照跑金标准与冒烟');
  assert.deepEqual(shape(planCi({ domains: ['beiming'], halves: ['b'], needGolden: false })), [['tests-beiming-b'], ['smoke', 'tests-beiming-b'], ['core', 'tests-beiming-a', 'tests-beiming-b']], 'needGolden=false 且 needSmoke 默认 true 时仅跳过 golden、保留 smoke');
  assert.deepEqual(shape(planCi({ domains: ['beiming'], halves: ['b'], needGolden: false, needSmoke: false })), [['tests-beiming-b'], ['tests-beiming-b'], ['core', 'tests-beiming-a', 'tests-beiming-b']], 'needGolden=false 且 needSmoke=false 时跳过 golden 与 smoke，保留受影响分片');
  assert.deepEqual(shape(planCi({ domains: ['agent-layer'], needGolden: false })), [['tests-rest-b'], ['smoke'], ['core', 'tests-bench']], '纯单测域非 testOnly + needGolden=false 保留 smoke 不退回全量');
  assert.deepEqual(planCi({ full: true, needGolden: false, needSmoke: false }), full, 'full=true 时忽略 needGolden=false 与 needSmoke=false，强制保留 golden 与 smoke');
  assert.equal(planCi({ domains: ['ci'], testOnly: true }).full, true, 'render 矩阵为空（只改了纯单测域的测试）时退回全量');
  assert.deepEqual(planCi({ domains: ['ci'], testOnly: true }), full);
  assert.ok(GOLDEN_PIXEL_PATHS.includes('routes/a-webgl/template') && GOLDEN_PIXEL_PATHS.includes('tools/baseline/sets.json'));
  assert.equal(isGoldenPixelPath('routes/a-webgl/template/x.js'), true);
  assert.equal(isGoldenPixelPath('beiming/api/x.mjs'), false);
  assert.ok(SMOKE_PATHS.includes('tests/ci/smoke-render.mjs') && SMOKE_PATHS.includes('engine') && SMOKE_PATHS.includes('tools/film'));
  assert.equal(isSmokePath('engine/render/still.mjs'), true);
  assert.equal(isSmokePath('routes/b-native/template/layout.js'), true);
  assert.equal(isSmokePath('core/api/index/bm25.mjs'), false);
  assert.equal(isSmokePath('beiming/infer/x.mjs'), false);
  for (const p of [planCi({ domains: ['beiming', 'audio', 'tools'], testOnly: true }), planCi({ domains: ['render', 'env'] })]) {
    assert.deepEqual(p.windows.map(l => l.part), ['core', ...p.windows.map(l => l.part).slice(1)], 'core 始终排在 windows 计划里');
    for (const m of ['unit', 'render', 'windows']) assert.ok(parts(p, m).every(part => parts(full, m).includes(part)), `${m} 的分流计划必须是全量的子集`);
    assert.ok(!p.render.some(l => l.part === 'smoke' || l.part === 'golden') || !p.test_only);
  }
});

test('planCi：新架构稳定目录与子域保留全部静态波及分片，golden=false/smoke=false 跳过金标准与传统冒烟（0 漏检由 ci-plan 守卫）', () => {
  const expected = {
    'core/api/index/': [4, 2, 7],
    'core/api/infer/': [2, 1, 4],
    'core/api/': [4, 2, 7],
    'core/backends/webgpu/tsl/': [8, 8, 12],
    'core/backends/': [8, 8, 12],
    'core/comp/': [8, 6, 12],
    'core/foundation/': [8, 12, 15],
    'core/jobs/': [8, 6, 11],
    'core/kernel/': [8, 8, 12],
    'core/media/': [8, 6, 12],
    'packages/audio/': [8, 8, 15],
    'tools/policy/': [2, 3, 3],
    'tools/release/': [2, 1, 4],
  };
  const legacyTouchAreas = new Set(['core/foundation/', 'core/backends/webgpu/tsl/', 'core/backends/', 'core/kernel/']);
  for (const [area, counts] of Object.entries(expected)) {
    const spec = ROUTABLE[area];
    assert.ok(spec, `${area} 必须登记进 ROUTABLE`);
    const touchesLegacy = legacyTouchAreas.has(area);
    assert.equal(spec.golden, touchesLegacy, `${area} golden 标记应与静态引用图一致`);
    assert.equal(spec.smoke, touchesLegacy, `${area} smoke 标记应与静态引用图一致`);
    const plan = planCi({ domains: spec.domains, halves: spec.halves, needGolden: spec.golden, needSmoke: spec.smoke });
    assert.deepEqual(['unit', 'render', 'windows'].map(m => plan[m].length), counts, area);
    assert.equal(plan.render.some(l => l.part === 'smoke' || l.part === 'golden'), touchesLegacy, `${area} golden/smoke 规划应与标志一致`);
    assert.equal(plan.full, false, area);
    assert.equal(plan.need_golden, touchesLegacy, area);
    assert.equal(plan.need_smoke, touchesLegacy, area);
  }
});

test('renderRunsOn 与 planCi 三态路由（false / true / hybrid）：hybrid 路由 5 路无 cc 自托管 + 7 路免费托管（含带 cc 的 tests-beiming-b/c 与 tests-audio-b），未知值 fail-closed', () => {
  assert.equal(RENDER_HOSTED_RUNS_ON, 'ubuntu-24.04');
  assert.deepEqual(RENDER_ISOLATED_RUNS_ON, ['self-hosted', 'linux', 'x64', 'ci-isolated-cpu']);
  assert.deepEqual([...RENDER_HYBRID_ISOLATED_PARTS].sort(), ['golden', 'smoke', 'tests-beiming-a', 'tests-render-env', 'tests-rest-a']);

  const hosted = planCi({ full: true, renderRunner: 'false' });
  const isolated = planCi({ full: true, renderRunner: 'true' });
  const hybrid = planCi({ full: true, renderRunner: 'hybrid' });
  const fallback = planCi({ full: true, renderRunner: 'HYBRID' });

  for (const leg of hosted.render) assert.equal(leg.runs_on, RENDER_HOSTED_RUNS_ON);
  for (const leg of fallback.render) assert.equal(leg.runs_on, RENDER_HOSTED_RUNS_ON);
  for (const leg of isolated.render) assert.deepEqual(leg.runs_on, [...RENDER_ISOLATED_RUNS_ON]);

  const hybIso = hybrid.render.filter(l => Array.isArray(l.runs_on));
  const hybHosted = hybrid.render.filter(l => l.runs_on === RENDER_HOSTED_RUNS_ON);
  assert.equal(hybIso.length, 5);
  assert.equal(hybHosted.length, 7);
  assert.deepEqual(hybIso.map(l => l.part).sort(), ['golden', 'smoke', 'tests-beiming-a', 'tests-render-env', 'tests-rest-a']);
  for (const leg of hybIso) assert.deepEqual(leg.runs_on, [...RENDER_ISOLATED_RUNS_ON]);
  assert.equal(renderRunsOn('golden', 'hybrid').join(','), RENDER_ISOLATED_RUNS_ON.join(','));
  assert.equal(renderRunsOn('tests-rest-a', 'hybrid').join(','), RENDER_ISOLATED_RUNS_ON.join(','), 'render (tests-rest-a) 路由至 ci-isolated-cpu 削平长尾');
  assert.equal(renderRunsOn('tests-render-env', 'hybrid').join(','), RENDER_ISOLATED_RUNS_ON.join(','), 'render (tests-render-env) 路由至 ci-isolated-cpu 削平长尾');
  assert.equal(renderRunsOn('tests-beiming-b', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'tests-beiming-b 留在带 cc 的托管 ubuntu-24.04');
  assert.equal(renderRunsOn('tests-beiming-c', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'tests-beiming-c 含 safety.test.mjs，必须留在带 cc 的托管 ubuntu-24.04');
  assert.equal(renderRunsOn('tests-audio-a', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'tests-audio-a 轻量留在免费托管 ubuntu-24.04');
  assert.equal(renderRunsOn('tests-audio-b', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'tests-audio-b 含 test_cli_signal_state.py，必须留在带 cc 的托管 ubuntu-24.04');
  assert.equal(renderRunsOn('tests-engine-a', 'hybrid'), RENDER_HOSTED_RUNS_ON);
  assert.equal(renderRunsOn('tests-rest-b', 'hybrid'), RENDER_HOSTED_RUNS_ON, 'render (tests-rest-b) 留在免费托管 ubuntu-24.04，不占 ci-isolated-cpu 槽位');

  // skipRender=true 时纯单测域（如 invariants）保留收窄后的 unit / windows，不把矩阵退回全量
  const invSkipped = planCi({ domains: ['invariants'], testOnly: true, skipRender: true, renderRunner: 'hybrid' });
  assert.equal(invSkipped.full, false);
  assert.deepEqual(parts(invSkipped, 'unit'), ['tests-rest-b']);
  assert.deepEqual(parts(invSkipped, 'windows'), ['core', 'tests-api-prod']);
  assert.equal(invSkipped.render.length, 12, '保底非空，满足 GHA matrix.include 约束');
});

const PASS = name => `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('${name}', () => assert.ok(true));\n`;
const FAIL = name => `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('${name}', () => assert.fail('${name} 故意失败'));\n`;

test('shard-tests.mjs：在夹具仓库上真跑——只跑本片的文件，另一片的失败不影响本片，串行名单单独跑，参数错误退出码 2', async t => {
  const { root, cleanup } = makeRepo({
    'beiming/cards/a.test.mjs': PASS('a 片并发'),
    'beiming/calib/s.test.mjs': `export const BEIMING_TEST_SERIAL = 's 要独占';\n${PASS('a 片串行')}`,
    'beiming/observe/b.test.mjs': PASS('b 片通过'),
    'beiming/jobs/c.test.mjs': FAIL('c 片故意失败'),
  });
  t.after(cleanup);
  const report = name => path.join(root, 'out', `${name}.json`);
  const shard = (part, name) => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'beiming', '--part', part, '--report', report(name)]);
  const a = await shard('a', 'a');
  assert.equal(a.code, 0, a.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report('a'), 'utf8')).suites[0].files.sort(), ['beiming/calib/s.test.mjs', 'beiming/cards/a.test.mjs'], 'a 片只跑 a 片的文件');
  assert.match(a.stderr, /a 片 串行阶段（Node，1 个文件，不与其他测试同时跑）/);
  const b = await shard('b', 'b');
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report('b'), 'utf8')).suites[0].files, ['beiming/observe/b.test.mjs'], 'b 片只跑 b 片的文件');
  const c = await shard('c', 'c');
  assert.equal(c.code, 1, 'c 片的测试失败，退出码要是 1');
  const repC = JSON.parse(fs.readFileSync(report('c'), 'utf8'));
  assert.deepEqual(repC.suites[0].files, ['beiming/jobs/c.test.mjs'], 'c 片只跑 c 片的文件');
  assert.match(repC.error?.hint || '', /node tests\/ci\/shard-tests\.mjs --domain beiming --part c\b/);
  assert.doesNotMatch(repC.error?.hint || '', /--windows/, '非 --windows 模式重跑提示不应附带 --windows');
  const bad = [await shard('d', 'd'), ...await Promise.all([['--part', 'a'], ['--domain', 'audio', '--part', 'a'], ['--bogus'], ['--part', 'a', '--require', 'no-such-cap']].map(args => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, ...args])))];
  assert.deepEqual(bad.map(r => r.code), [2, 2, 2, 2, 2], bad.map(r => r.stderr).join('\n'));
  assert.equal((await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--help'])).code, 0);
  // 发现 beiming:python 时立即报错提示扩展分片执行器，不静默漏跑
  const withPy = makeRepo({
    'beiming/cards/a.test.mjs': PASS('a 片'),
    'beiming/jobs/test_py.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n',
  });
  t.after(withPy.cleanup);
  const pyErr = await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', withPy.root, '--domain', 'beiming', '--part', 'a']);
  assert.equal(pyErr.code, 4, `发现 beiming:python 时应退出码 4，实际 ${pyErr.code}：${pyErr.stderr}`);
  assert.match(pyErr.stderr, /beiming:python/);
});

test('shard-tests.mjs（engine:node）：隔离名单里的重文件缺席时退回稳定奇偶二分，只跑本片，另一片失败不影响本片，--kind python 不被支持', async t => {
  const { root, cleanup } = makeRepo({
    'tests/engine/e1.test.mjs': PASS('a 片 1'),
    'tests/engine/e2.test.mjs': PASS('b 片 2'),
    'tests/engine/e3.test.mjs': FAIL('a 片 3 故意失败'),
    'tests/engine/e4.test.mjs': PASS('b 片 4'),
  });
  t.after(cleanup);
  const report = name => path.join(root, 'out', `${name}.json`);
  const run = (part, name, extra = []) => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'engine', '--part', part, '--report', report(name), ...extra]);
  const a = await run('a', 'engine-a');
  assert.equal(a.code, 1, 'a 片有失败，退出码应为 1');
  const repA = JSON.parse(fs.readFileSync(report('engine-a'), 'utf8'));
  assert.equal(repA.suites[0].id, 'engine:node[a]');
  assert.deepEqual(repA.suites[0].files, ['tests/engine/e1.test.mjs', 'tests/engine/e3.test.mjs']);
  const b = await run('b', 'engine-b');
  assert.equal(b.code, 0, b.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(report('engine-b'), 'utf8')).suites[0].files, ['tests/engine/e2.test.mjs', 'tests/engine/e4.test.mjs']);
  assert.equal((await run('a', 'engine-py', ['--kind', 'python'])).code, 2, 'engine 域不支持 --kind python 分片');

  // 夹具里放入隔离名单里的重文件：执行器只把它们分给 a 片，其余全部归 b 片
  const heavy = makeRepo({
    'engine/look/r187-look-patch-build.test.mjs': PASS('a 片重文件 1'),
    'engine/look/r187-look-regression.test.mjs': PASS('a 片重文件 2'),
    'engine/look/r187-look-single-install.test.mjs': PASS('a 片重文件 3'),
    'tests/engine/e1.test.mjs': PASS('b 片 1'),
    'tests/engine/e2.test.mjs': PASS('b 片 2'),
  });
  t.after(heavy.cleanup);
  const runHeavy = part => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', heavy.root, '--domain', 'engine', '--part', part, '--report', path.join(heavy.root, 'out', `${part}.json`)]);
  assert.equal((await runHeavy('a')).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(heavy.root, 'out', 'a.json'), 'utf8')).suites[0].files, [...ENGINE_HEAVY_ISOLATED].sort());
  assert.equal((await runHeavy('b')).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(heavy.root, 'out', 'b.json'), 'utf8')).suites[0].files, ['tests/engine/e1.test.mjs', 'tests/engine/e2.test.mjs']);
});

test('shard-tests.mjs --extra-only：捎带域整域跑并入同一份报告，失败照样红灯，参数与能力缺失 Fail-Closed', async t => {
  const { root, cleanup } = makeRepo({
    'beiming/cards/a.test.mjs': PASS('a 片'),
    'beiming/jobs/b.test.mjs': FAIL('b 片故意失败'),
    'tests/qa/q1.test.mjs': PASS('qa 1'),
    'tests/qa/q2.test.mjs': PASS('qa 2'),
  });
  t.after(cleanup);
  const report = name => path.join(root, 'out', `${name}.json`);
  const run = (name, args, env = {}) => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--report', report(name), ...args], { env });
  const a = await run('extra-a', ['--domain', 'beiming', '--part', 'a', '--extra-only', 'qa']);
  assert.equal(a.code, 0, a.stderr);
  const repA = JSON.parse(fs.readFileSync(report('extra-a'), 'utf8'));
  assert.equal(repA.summary.suites, 2, '捎带域算作同一份报告里的第二个套件');
  assert.deepEqual(repA.suites[0].files, ['beiming/cards/a.test.mjs'], '主片仍只跑本片文件');
  assert.equal(repA.suites[1].id, 'qa:node');
  assert.deepEqual(repA.suites[1].files, ['tests/qa/q1.test.mjs', 'tests/qa/q2.test.mjs'], '捎带域整域跑，不按 shard 再分');
  assert.match(a.stderr, /qa 全量（捎带）/);
  // 捎带域失败：整片红灯（不能只看主片）
  fs.writeFileSync(path.join(root, 'tests/qa/q2.test.mjs'), FAIL('qa 2 故意失败'));
  const bad = await run('extra-fail', ['--domain', 'beiming', '--part', 'a', '--extra-only', 'qa']);
  assert.equal(bad.code, 1, `捎带域失败时整片应退出 1，实际 ${bad.code}：${bad.stderr}`);
  const repBad = JSON.parse(fs.readFileSync(report('extra-fail'), 'utf8'));
  assert.equal(repBad.suites[0].status, 'pass');
  assert.equal(repBad.suites[1].status, 'fail');
  // 参数错误：与 --domain 相同、非 node 类型、没有 node 测试文件的域
  const usage = await Promise.all([
    ['--domain', 'beiming', '--part', 'a', '--extra-only', 'beiming'],
    ['--domain', 'audio', '--kind', 'python', '--part', 'a', '--extra-only', 'qa'],
    ['--domain', 'beiming', '--part', 'a', '--extra-only', 'no-such-domain'],
  ].map(args => run('extra-bad', args)));
  assert.deepEqual(usage.map(r => r.code), [2, 2, 4], usage.map(r => r.stderr).join('\n'));
  // 捎带域声明的能力缺失：Fail-Closed 退出 3，不静默跳过
  fs.writeFileSync(path.join(root, 'tests/qa/q2.test.mjs'), PASS('qa 2'));
  fs.writeFileSync(path.join(root, 'tests/qa/suite.json'), JSON.stringify({ requires: ['gpu'] }));
  const env = await run('extra-env', ['--domain', 'beiming', '--part', 'a', '--extra-only', 'qa'], { BEIMING_TEST_GPU: '' });
  assert.equal(env.code, 3, `捎带域缺能力应退出 3，实际 ${env.code}：${env.stderr}`);
  const repEnv = JSON.parse(fs.readFileSync(report('extra-env'), 'utf8'));
  assert.equal(repEnv.exitCode, 3);
  assert.equal(repEnv.error?.code, 'env.missing');
  assert.match(repEnv.error?.message || '', /捎带域 qa/);
});

test('shard-tests.mjs --extra-only：捎带域出现非 node 套件（如 .py）时 Fail-Closed 直接退出 4，不静默跳过', async t => {
  const { root, cleanup } = makeRepo({
    'beiming/cards/a.test.mjs': PASS('a 片'),
    'tests/qa/q1.test.mjs': PASS('qa 1'),
    'tests/qa/test_dummy.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n',
  });
  t.after(cleanup);
  const r = await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'beiming', '--part', 'a', '--extra-only', 'qa']);
  assert.equal(r.code, 4, `--extra-only 域含 .py 套件时应退出 4，实际 ${r.code}：${r.stderr}`);
  assert.match(r.stderr, /qa:python|unsupported-suite/);
});

// 当外层测试（如 pre-push-policy.test.mjs）在 process.env 注入仅对其私有临时仓库有效的相对路径 BEIMING_PYTHON 时，
// 在当前 REPO 工作目录下无法解析该相对路径；此时仅清除失效的相对变量并回落到 REPO 正常 Python 解析结果（有效变量或绝对路径原样透传）。
function fixturePyEnv() {
  const overrides = {};
  for (const key of ['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON']) {
    const val = (process.env[key] || '').trim();
    if (!val) continue;
    if ((val.includes('/') || val.includes('\\')) && !path.isAbsolute(val) && !fs.existsSync(val)) {
      overrides[key] = '';
    }
  }
  if (!Object.keys(overrides).length) return {};
  const fallback = resolvePython(REPO, null, { env: { ...process.env, ...overrides } });
  if (fallback && fallback.pre.length === 0) {
    overrides.BEIMING_PYTHON = (fallback.cmd.includes('/') || fallback.cmd.includes('\\')) ? path.resolve(fallback.cmd) : fallback.cmd;
  }
  return overrides;
}

test('shard-tests.mjs（audio:python）：在夹具仓库上真跑——按稳定路径二分且串行标记单独跑，另一片失败不影响本片', async t => {
  const pyOk = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.assertTrue(True)\n`;
  const pyFail = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.fail('${name} 故意失败')\n`;
  const { root, cleanup } = makeRepo({
    'tests/audio/test_a1.py': pyOk('a1'),
    'tests/audio/test_b1.py': pyFail('b1'),
    'tests/audio/test_c1.py': `BEIMING_TEST_SERIAL = '独占'\n${pyOk('c1')}`,
    'tests/audio/test_d1.py': pyOk('d1'),
  });
  t.after(cleanup);
  const pyEnv = fixturePyEnv();
  const report = name => path.join(root, 'out', `${name}.json`);
  const runAudio = (part, name, extra = []) => runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'audio', '--kind', 'python', '--part', part, '--parallel', '--report', report(name), ...extra], { env: pyEnv });
  const a = await runAudio('a', 'audio-a');
  assert.equal(a.code, 0, a.stderr);
  const repA = JSON.parse(fs.readFileSync(report('audio-a'), 'utf8'));
  assert.equal(repA.suites[0].id, 'audio:python[a]');
  assert.deepEqual(repA.suites[0].files, ['tests/audio/test_a1.py', 'tests/audio/test_c1.py']);
  assert.match(a.stderr, /audio a 片 串行阶段（Python，1 个文件，不与其他测试同时跑）/);
  const b = await runAudio('b', 'audio-b');
  assert.equal(b.code, 1, 'b 片的 Python 测试失败，退出码应为 1');
  assert.deepEqual(JSON.parse(fs.readFileSync(report('audio-b'), 'utf8')).suites[0].files, ['tests/audio/test_b1.py', 'tests/audio/test_d1.py']);
  const badKind = await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'audio', '--kind', 'node', '--part', 'a'], { env: pyEnv });
  assert.equal(badKind.code, 2, 'audio 域不支持 --kind node 分片');
  const badWithNode = await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', root, '--domain', 'beiming', '--part', 'a', '--with-node'], { env: pyEnv });
  assert.equal(badWithNode.code, 2, '--with-node 仅支持 audio:python');
  const missingAudioNode = await runAudio('a', 'audio-missing-node', ['--with-node']);
  assert.equal(missingAudioNode.code, 4, '缺少 audio:node 时 --with-node 须 Fail-Closed 退出 4');
  // 加入 audio:node 后 --with-node 捎带跑并入同一份报告，audio:node 失败照样红灯
  fs.writeFileSync(path.join(root, 'tests/audio/n1.test.mjs'), PASS('audio node 1'));
  const withNodeOk = await runAudio('a', 'audio-with-node', ['--with-node']);
  assert.equal(withNodeOk.code, 0, withNodeOk.stderr);
  const repWN = JSON.parse(fs.readFileSync(report('audio-with-node'), 'utf8'));
  assert.equal(repWN.summary.suites, 2);
  assert.deepEqual(repWN.suites.map(s => s.id), ['audio:python[a]', 'audio:node']);
  assert.deepEqual(repWN.suites[1].files, ['tests/audio/n1.test.mjs']);
  fs.writeFileSync(path.join(root, 'tests/audio/n1.test.mjs'), FAIL('audio node 故意失败'));
  const withNodeFail = await runAudio('a', 'audio-with-node-fail', ['--with-node']);
  assert.equal(withNodeFail.code, 1, 'audio:node 失败时 --with-node 整片应退出 1');
});

test('shard-tests.mjs（audio:python）：--parallel --skip-grep 仅全过滤部分文件时通过，全部文件均 0 测试时拒收（exit 5 parity）', async t => {
  const pyTest = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.assertTrue(True)\n`;
  const { root, cleanup } = makeRepo({
    'tests/audio/test_a1.py': pyTest('drop_me'),
    'tests/audio/test_b1.py': pyTest('other_b'),
    'tests/audio/test_c1.py': pyTest('keep_me'),
    'tests/audio/test_d1.py': pyTest('other_d'),
  });
  t.after(cleanup);
  const pyEnv = fixturePyEnv();
  const report = name => path.join(root, 'out', `${name}.json`);
  const runShard = (name, skipGrep) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', root, '--domain', 'audio', '--kind', 'python', '--part', 'a', '--parallel', '--py-workers', '2', '--skip-grep', skipGrep, '--report', report(name)],
    { env: pyEnv },
  );

  const partial = await runShard('partial', 'drop_me');
  assert.equal(partial.code, 0, `部分文件被 --skip-grep 全过滤时应退出 0：${partial.stderr}`);
  const repPartial = JSON.parse(fs.readFileSync(report('partial'), 'utf8'));
  assert.equal(repPartial.suites[0].status, 'pass');
  assert.deepEqual(repPartial.suites[0].files, ['tests/audio/test_a1.py', 'tests/audio/test_c1.py']);
  assert.equal(repPartial.suites[0].counts.tests, 1);
  assert.equal(repPartial.suites[0].counts.pass, 1);
  assert.equal(repPartial.suites[0].counts.fail, 0);

  const empty = await runShard('empty', 'test_');
  assert.notEqual(empty.code, 0, '整片全部文件均被过滤为 0 测试时仍须失败拒收');
  const repEmpty = JSON.parse(fs.readFileSync(report('empty'), 'utf8'));
  assert.equal(repEmpty.suites[0].status, 'fail');
  assert.equal(repEmpty.suites[0].counts.tests, 0);
  assert.match(repEmpty.suites[0].skipReason, /一个测试也没加载到/);
});

test('shard-tests.mjs（audio:python）：缺声明依赖返回 EXIT.ENV(3) 与 DEPS_MISSING，未声明模块失败不误标空测试', async t => {
  const { root, cleanup } = makeRepo({
    'requirements.txt': 'nonexistent_bm_pkg_496>=1.0\n',
    'tests/audio/test_a1.py': 'import unittest\nimport nonexistent_bm_pkg_496\nclass T(unittest.TestCase):\n    def test_a1(self): self.assertTrue(True)\n',
    'tests/audio/test_b1.py': 'import unittest\nimport undeclared_bm_pkg_496\nclass T(unittest.TestCase):\n    def test_b1(self): self.assertTrue(True)\n',
  });
  t.after(cleanup);
  const pyEnv = fixturePyEnv();
  const report = name => path.join(root, 'out', `${name}.json`);

  const a = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', root, '--domain', 'audio', '--kind', 'python', '--part', 'a', '--report', report('env')],
    { env: pyEnv },
  );
  assert.equal(a.code, 3, a.stderr);
  const repA = JSON.parse(fs.readFileSync(report('env'), 'utf8'));
  assert.equal(repA.exitCode, 3);
  assert.equal(repA.error?.code, 'DEPS_MISSING');
  assert.equal(repA.suites[0].status, 'env');
  assert.equal(repA.suites[0].counts.tests, 0);
  assert.ok(repA.suites[0].missingDeps.includes('nonexistent_bm_pkg_496'));
  assert.doesNotMatch(repA.suites[0].skipReason || '', /一个测试也没加载到/);

  const b = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', root, '--domain', 'audio', '--kind', 'python', '--part', 'b', '--report', report('fail')],
    { env: pyEnv },
  );
  assert.equal(b.code, 1, b.stderr);
  const repB = JSON.parse(fs.readFileSync(report('fail'), 'utf8'));
  assert.equal(repB.error?.code, 'TESTS_FAILED');
  assert.equal(repB.suites[0].status, 'fail');
  assert.equal(repB.suites[0].skipReason, null);
});

test('shard-tests.mjs：suite.configError、suite.config.requires 与 resolvePython.lastError 语义对齐 run-tests', async t => {
  const pyOk = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.assertTrue(True)\n`;
  const pyEnv = fixturePyEnv();
  const report = (root, name) => path.join(root, 'out', `${name}.json`);

  const badCfg = makeRepo({
    'tests/audio/suite.json': '{"timeoutSec": -1}',
    'tests/audio/test_a1.py': pyOk('a1'),
    'tests/audio/test_b1.py': pyOk('b1'),
  });
  t.after(badCfg.cleanup);
  const errRes = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', badCfg.root, '--domain', 'audio', '--kind', 'python', '--part', 'a', '--report', report(badCfg.root, 'cfg-err')],
    { env: pyEnv },
  );
  assert.equal(errRes.code, 1, errRes.stderr);
  const repErr = JSON.parse(fs.readFileSync(report(badCfg.root, 'cfg-err'), 'utf8'));
  assert.equal(repErr.suites[0].status, 'fail');
  assert.match(repErr.suites[0].skipReason || '', /suite\.json 不合法/);

  const reqCfg = makeRepo({
    'tests/audio/suite.json': '{"requires": ["gpu"]}',
    'tests/audio/test_a1.py': pyOk('a1'),
    'tests/audio/test_b1.py': pyOk('b1'),
  });
  t.after(reqCfg.cleanup);
  const skipRes = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', reqCfg.root, '--domain', 'audio', '--kind', 'python', '--part', 'a', '--report', report(reqCfg.root, 'req-skip')],
    { env: { ...pyEnv, BEIMING_TEST_GPU: '' } },
  );
  assert.equal(skipRes.code, 0, skipRes.stderr);
  const repSkip = JSON.parse(fs.readFileSync(report(reqCfg.root, 'req-skip'), 'utf8'));
  assert.equal(repSkip.suites[0].status, 'skip');
  assert.deepEqual(repSkip.suites[0].requires, ['gpu']);
  assert.ok(repSkip.warnings.length > 0);

  const missingPyRepo = makeRepo({
    'tests/audio/test_a1.py': pyOk('a1'),
    'tests/audio/test_b1.py': pyOk('b1'),
  });
  t.after(missingPyRepo.cleanup);
  const missingPyBin = path.join(missingPyRepo.root, 'no-such-python-496');
  const pyRes = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', missingPyRepo.root, '--domain', 'audio', '--kind', 'python', '--part', 'a', '--report', report(missingPyRepo.root, 'py-missing')],
    { env: { ...pyEnv, BEIMING_PYTHON: missingPyBin } },
  );
  assert.equal(pyRes.code, 3, pyRes.stderr);
  const repPy = JSON.parse(fs.readFileSync(report(missingPyRepo.root, 'py-missing'), 'utf8'));
  assert.equal(repPy.error?.code, 'PYTHON_MISSING');
  assert.match(pyRes.stderr, /no-such-python-496/);
  assert.match(repPy.error?.message || '', /no-such-python-496/);
});

test('shard-tests.mjs（ci:node，非 --windows）：在夹具仓库上按 splitCi 真跑 a / b 两片，另一片失败不影响本片，支持串行标记与非 node 套件 Fail-Closed', async t => {
  const { root, cleanup } = makeRepo({
    'tests/ci/pre-push-snapshot.test.mjs': PASS('ci a 片重文件'),
    'tests/ci/pre-push-policy.test.mjs': FAIL('ci b 片重文件故意失败'),
    'tests/ci/run-tests.test.mjs': PASS('ci b 片次重文件'),
    'tests/ci/alpha.test.mjs': `export const BEIMING_TEST_SERIAL = 'ci 串行独占';\n${PASS('ci a 片串行')}`,
  });
  t.after(cleanup);
  const allCiFiles = [
    'tests/ci/alpha.test.mjs',
    'tests/ci/pre-push-policy.test.mjs',
    'tests/ci/pre-push-snapshot.test.mjs',
    'tests/ci/run-tests.test.mjs',
  ];
  const expected = splitCi(allCiFiles);
  assert.ok(expected.a.includes('tests/ci/pre-push-snapshot.test.mjs') && expected.a.includes('tests/ci/alpha.test.mjs'));
  assert.ok(expected.b.includes('tests/ci/pre-push-policy.test.mjs') && expected.b.includes('tests/ci/run-tests.test.mjs'));

  const report = name => path.join(root, 'out', `${name}.json`);
  const runCi = (part, name, extra = []) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', root, '--domain', 'ci', '--part', part, '--report', report(name), ...extra],
  );

  const a = await runCi('a', 'ci-a');
  assert.equal(a.code, 0, a.stderr);
  const repA = JSON.parse(fs.readFileSync(report('ci-a'), 'utf8'));
  assert.equal(repA.suites[0].id, 'ci:node[a]');
  assert.deepEqual(repA.suites[0].files, expected.a, 'ci a 片应与 splitCi.a 逐项一致');
  assert.match(a.stderr, /ci a 片 串行阶段（Node，1 个文件，不与其他测试同时跑）/);

  const b = await runCi('b', 'ci-b');
  assert.equal(b.code, 1, 'ci b 片有失败，退出码应为 1');
  const repB = JSON.parse(fs.readFileSync(report('ci-b'), 'utf8'));
  assert.equal(repB.suites[0].id, 'ci:node[b]');
  assert.deepEqual(repB.suites[0].files, expected.b, 'ci b 片应与 splitCi.b 逐项一致');
  assert.match(repB.error?.hint || '', /node tests\/ci\/shard-tests\.mjs --domain ci --part b\b/);
  assert.doesNotMatch(repB.error?.hint || '', /--windows/, '非 --windows 下 ci 重跑提示不得含 --windows');

  // 非法参数：非 --windows 下 ci 仅支持 a / b 与 node 类型
  const bad = await Promise.all([
    runCi('c', 'ci-c'),
    runCi('a', 'ci-py', ['--kind', 'python']),
  ]);
  assert.deepEqual(bad.map(r => r.code), [2, 2], bad.map(r => r.stderr).join('\n'));

  // 发现 ci:python 时 Fail-Closed 退出 4，不静默漏跑
  const withPy = makeRepo({
    'tests/ci/pre-push-snapshot.test.mjs': PASS('ci a 片'),
    'tests/ci/test_ci_py.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n',
  });
  t.after(withPy.cleanup);
  const pyErr = await runNode(path.join(REPO, 'tests/ci/shard-tests.mjs'), ['--root', withPy.root, '--domain', 'ci', '--part', 'a']);
  assert.equal(pyErr.code, 4, `发现 ci:python 时应退出码 4，实际 ${pyErr.code}：${pyErr.stderr}`);
  assert.match(pyErr.stderr, /ci:python/);
});

test('shard-tests.mjs（--windows）：端到端夹具真跑覆盖 audio 三片（含 part c）、ci 与 beiming（按 splitWindows 非 render 三分）、拒绝 engine，且失败重跑提示透传 --windows', async t => {
  const pyOk = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.assertTrue(True)\n`;
  const pyFail = name => `import unittest\nclass T(unittest.TestCase):\n    def test_${name}(self): self.fail('${name} 故意失败')\n`;
  const pyEnv = fixturePyEnv();

  // 1) --windows --domain audio：缺省 kind 自动判 python，a 独占 test_audio_stream.py，b / c 覆盖其余文件，part c 失败重跑提示含 --windows
  const audioRepo = makeRepo({
    'tests/audio/test_audio_stream.py': pyOk('stream'),
    'tests/audio/test_b1.py': pyOk('b1'),
    'tests/audio/test_c1.py': pyFail('c1'),
  });
  t.after(audioRepo.cleanup);
  const audioAll = ['tests/audio/test_audio_stream.py', 'tests/audio/test_b1.py', 'tests/audio/test_c1.py'];
  const audioSplit = splitWindows('audio', audioAll);
  assert.deepEqual(audioSplit, {
    a: ['tests/audio/test_audio_stream.py'],
    b: ['tests/audio/test_b1.py'],
    c: ['tests/audio/test_c1.py'],
  });
  const runWinAudio = (part, name, extra = []) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', audioRepo.root, '--windows', '--domain', 'audio', '--part', part, '--report', path.join(audioRepo.root, 'out', `${name}.json`), ...extra],
    { env: pyEnv },
  );
  const wa = await runWinAudio('a', 'win-audio-a');
  assert.equal(wa.code, 0, wa.stderr);
  const repWa = JSON.parse(fs.readFileSync(path.join(audioRepo.root, 'out', 'win-audio-a.json'), 'utf8'));
  assert.equal(repWa.suites[0].id, 'audio:python[a]');
  assert.deepEqual(repWa.suites[0].files, ['tests/audio/test_audio_stream.py']);

  const wb = await runWinAudio('b', 'win-audio-b');
  assert.equal(wb.code, 0, wb.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(audioRepo.root, 'out', 'win-audio-b.json'), 'utf8')).suites[0].files, ['tests/audio/test_b1.py']);

  const wc = await runWinAudio('c', 'win-audio-c');
  assert.equal(wc.code, 1, 'Windows audio part c 故意失败，退出码应为 1');
  const repWc = JSON.parse(fs.readFileSync(path.join(audioRepo.root, 'out', 'win-audio-c.json'), 'utf8'));
  assert.equal(repWc.suites[0].id, 'audio:python[c]');
  assert.deepEqual(repWc.suites[0].files, ['tests/audio/test_c1.py']);
  assert.match(repWc.error?.hint || '', /node tests\/ci\/shard-tests\.mjs --windows --domain audio --kind python --part c\b/, 'Windows audio c 片失败重跑提示必须保留 --windows');

  const badWinAudio = await Promise.all([
    runWinAudio('d', 'win-audio-d'),
    runWinAudio('a', 'win-audio-node', ['--kind', 'node']),
  ]);
  assert.deepEqual(badWinAudio.map(r => r.code), [2, 2], badWinAudio.map(r => r.stderr).join('\n'));

  // 2) --windows --domain ci：按 splitWindows 二分，b 片失败重跑提示保留 --windows，part c 退出码 2
  const ciRepo = makeRepo({
    'tests/ci/pre-push-snapshot.test.mjs': PASS('win ci a'),
    'tests/ci/pre-push-policy.test.mjs': FAIL('win ci b 故意失败'),
  });
  t.after(ciRepo.cleanup);
  const runWinCi = (part, name) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', ciRepo.root, '--windows', '--domain', 'ci', '--part', part, '--report', path.join(ciRepo.root, 'out', `${name}.json`)],
  );
  const wciA = await runWinCi('a', 'win-ci-a');
  assert.equal(wciA.code, 0, wciA.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ciRepo.root, 'out', 'win-ci-a.json'), 'utf8')).suites[0].files, ['tests/ci/pre-push-snapshot.test.mjs']);
  const wciB = await runWinCi('b', 'win-ci-b');
  assert.equal(wciB.code, 1, 'Windows ci b 片失败退出码应为 1');
  const repWciB = JSON.parse(fs.readFileSync(path.join(ciRepo.root, 'out', 'win-ci-b.json'), 'utf8'));
  assert.deepEqual(repWciB.suites[0].files, ['tests/ci/pre-push-policy.test.mjs']);
  assert.match(repWciB.error?.hint || '', /node tests\/ci\/shard-tests\.mjs --windows --domain ci --part b\b/, 'Windows ci 失败重跑提示必须保留 --windows');
  assert.equal((await runWinCi('c', 'win-ci-c')).code, 2, 'Windows ci 仅支持 a / b 两片');

  // 3) --windows --domain beiming：按 splitWindows 二分（jobs 归 a、cards+observe 归 b，与 render 三分不同），part c 退出码 2，失败重跑提示保留 --windows
  const bmRepo = makeRepo({
    'beiming/jobs/j.test.mjs': FAIL('win beiming a 故意失败'),
    'beiming/observe/o.test.mjs': PASS('win beiming b observe'),
    'beiming/cards/c.test.mjs': PASS('win beiming b cards'),
  });
  t.after(bmRepo.cleanup);
  const bmSplit = splitWindows('beiming', ['beiming/jobs/j.test.mjs', 'beiming/observe/o.test.mjs', 'beiming/cards/c.test.mjs']);
  assert.deepEqual(bmSplit, {
    a: ['beiming/jobs/j.test.mjs'],
    b: ['beiming/cards/c.test.mjs', 'beiming/observe/o.test.mjs'],
  });
  const runWinBm = (part, name) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', bmRepo.root, '--windows', '--domain', 'beiming', '--part', part, '--report', path.join(bmRepo.root, 'out', `${name}.json`)],
  );
  const wbmA = await runWinBm('a', 'win-bm-a');
  assert.equal(wbmA.code, 1, 'Windows beiming a 片失败退出码应为 1');
  const repWbmA = JSON.parse(fs.readFileSync(path.join(bmRepo.root, 'out', 'win-bm-a.json'), 'utf8'));
  assert.deepEqual(repWbmA.suites[0].files, ['beiming/jobs/j.test.mjs'], 'Windows beiming 必须走 splitWindows 而非 render 的 splitBeiming');
  assert.match(repWbmA.error?.hint || '', /node tests\/ci\/shard-tests\.mjs --windows --domain beiming --part a\b/, 'Windows beiming 失败重跑提示必须保留 --windows');
  const wbmB = await runWinBm('b', 'win-bm-b');
  assert.equal(wbmB.code, 0, wbmB.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bmRepo.root, 'out', 'win-bm-b.json'), 'utf8')).suites[0].files, ['beiming/cards/c.test.mjs', 'beiming/observe/o.test.mjs']);
  assert.equal((await runWinBm('c', 'win-bm-c')).code, 2, 'Windows beiming 仅支持 a / b 两片');

  // 4) --windows --domain engine：非法域必须 Fail-Closed 退出码 2
  const engRepo = makeRepo({
    'tests/engine/e1.test.mjs': PASS('e1'),
    'tests/engine/e2.test.mjs': PASS('e2'),
  });
  t.after(engRepo.cleanup);
  const wEng = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', engRepo.root, '--windows', '--domain', 'engine', '--part', 'a'],
  );
  assert.equal(wEng.code, 2, `--windows 下不支持 engine 域分片，应退出 2，实际 ${wEng.code}：${wEng.stderr}`);

  // 5) --windows --domain offscreen：重文件 webgpu-scaffold 隔离到 a 片、其余落 b 片，非法 part c / 缺 --windows 均 Fail-Closed 退出 2，空片退出 4
  const offRepo = makeRepo({
    'tests/offscreen/webgpu-scaffold.test.mjs': PASS('heavy'),
    'tests/offscreen/a.test.mjs': PASS('a'),
    'tests/offscreen/b.test.mjs': PASS('b'),
  });
  t.after(offRepo.cleanup);
  const runWinOff = (part, name, extra = ['--windows']) => runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', offRepo.root, ...extra, '--domain', 'offscreen', '--part', part, '--report', path.join(offRepo.root, 'out', `${name}.json`)],
  );
  const wOffA = await runWinOff('a', 'win-off-a');
  assert.equal(wOffA.code, 0, wOffA.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(offRepo.root, 'out', 'win-off-a.json'), 'utf8')).suites[0].files, ['tests/offscreen/webgpu-scaffold.test.mjs']);
  const wOffB = await runWinOff('b', 'win-off-b');
  assert.equal(wOffB.code, 0, wOffB.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(offRepo.root, 'out', 'win-off-b.json'), 'utf8')).suites[0].files, ['tests/offscreen/a.test.mjs', 'tests/offscreen/b.test.mjs']);
  assert.equal((await runWinOff('c', 'win-off-c')).code, 2, 'Windows offscreen 仅支持 a / b 两片');
  assert.equal((await runWinOff('a', 'win-off-nowin', [])).code, 2, '非 --windows 模式不支持 offscreen 分片');
  const offSingle = makeRepo({ 'tests/offscreen/only.test.mjs': PASS('only') });
  t.after(offSingle.cleanup);
  const wOffEmpty = await runNode(
    path.join(REPO, 'tests/ci/shard-tests.mjs'),
    ['--root', offSingle.root, '--windows', '--domain', 'offscreen', '--part', 'b'],
  );
  assert.equal(wOffEmpty.code, 4, `offscreen b 片为空时应 Fail-Closed 退出 4，实际 ${wOffEmpty.code}：${wOffEmpty.stderr}`);
});

test('shard-tests.mjs：drainFailed=true 时即使测试进程 code=0 也必须判分片失败并列出 remainingPids（item:2564）', async t => {
  const baseCounts = { tests: 1, pass: 1, fail: 0, skipped: 0, todo: 0 };
  const deps = { node: new Set(), python: new Set() };

  // 1) evaluateShardResults + mergeResults 单元测试：drainFailed=true 必须 Fail-Closed 并列出残留 PID；正常 drainFailed=false 照常通过
  const failedInput = { code: 0, timedOut: false, leaked: false, drainFailed: true, remainingPids: [42424], durationMs: 10, failures: [], spawnError: null, noTests: false, counts: baseCounts };
  const okInput = { code: 0, timedOut: false, leaked: false, drainFailed: false, remainingPids: [], durationMs: 10, failures: [], spawnError: null, noTests: false, counts: baseCounts };
  const evFail = evaluateShardResults(failedInput, 'node', deps, null, 60000);
  assert.equal(evFail.status, 'fail', 'drainFailed=true 时不得判 pass');
  assert.match(evFail.skipReason ?? '', /42424/, '失败诊断必须包含 remainingPids');
  const merged = mergeResults([okInput, failedInput]);
  assert.equal(merged.drainFailed, true);
  assert.deepEqual(merged.remainingPids, [42424]);
  const evOk = evaluateShardResults(okInput, 'node', deps, null, 60000);
  assert.equal(evOk.status, 'pass');
  assert.equal(evOk.skipReason, null);

  // 2) 分片执行器 main() 端到端路径（经隔离子进程注入 runFn，避免在当前进程遗留信号监听器）：验证透传 drainFailed/remainingPids、非零退出码与报告诊断
  const repo = makeRepo({
    'tests/engine/e1.test.mjs': PASS('e1'),
    'tests/engine/e2.test.mjs': PASS('e2'),
  });
  t.after(repo.cleanup);
  const shardModUrl = new URL('./shard-tests.mjs', import.meta.url).href;
  const tapOk = 'TAP version 13\nok 1 - e1\n1..1\n# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# todo 0\n';
  const invoke = (name, fakeResult) => {
    const repPath = path.join(repo.root, 'out', `${name}.json`);
    const script = `import { main } from ${JSON.stringify(shardModUrl)};
const res = ${JSON.stringify(fakeResult)};
process.exitCode = await main(['--root', process.argv[1], '--domain', 'engine', '--part', 'a', '--report', process.argv[2]], { runFn: async () => res });`;
    return runNode('-e', [script, repo.root, repPath]).then(out => ({ ...out, report: JSON.parse(fs.readFileSync(repPath, 'utf8')) }));
  };

  const badRun = await invoke('drain-fail', { code: 0, signal: null, timedOut: false, leaked: false, drainFailed: true, remainingPids: [42424], error: null, durationMs: 12, stdout: tapOk, stderr: '' });
  assert.equal(badRun.code, 1, `drainFailed=true 时分片执行器必须返回非零退出码 1，实际 ${badRun.code}`);
  assert.equal(badRun.report.ok, false);
  assert.equal(badRun.report.exitCode, 1);
  assert.equal(badRun.report.suites[0].status, 'fail');
  assert.match(badRun.report.suites[0].skipReason ?? '', /42424/);
  assert.match(badRun.report.error?.message ?? '', /42424/);
  assert.ok(badRun.report.warnings.some(w => w.includes('42424') && !w.includes('已强制结束')), `告警必须明确未清零与 PID：${JSON.stringify(badRun.report.warnings)}`);

  const okRun = await invoke('drain-ok', { code: 0, signal: null, timedOut: false, leaked: false, drainFailed: false, remainingPids: [], error: null, durationMs: 12, stdout: tapOk, stderr: '' });
  assert.equal(okRun.code, 0, okRun.stderr);
  assert.equal(okRun.report.ok, true);
  assert.equal(okRun.report.suites[0].status, 'pass');
  assert.deepEqual(okRun.report.warnings, []);
});
