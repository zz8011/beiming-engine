// 2B-2 主漂移守卫：tools/ 测试域 ↔ ROUTABLE 路由上界的机械同步（PR #75/#89 复发根因）。
// 正例：对真实仓库 tools 域测试的静态引用图，ROUTABLE 上界零遗漏。
// 反例：合成「tools 测试命中某区域但该区域 domains 缺 tools」的失步图，守卫必须报出该区域。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTiaGraph } from './tia-graph.mjs';
import { ROUTABLE, domainOf } from './shards.mjs';
import { routableToolsGaps } from './kaizen-routable.mjs';
import { REPO } from './helpers.mjs';

test('正例：真实仓库的 tools 域测试命中的每个 ROUTABLE 区域都已登记 tools 域（0 漏检）', () => {
  const graph = buildTiaGraph(REPO);
  const toolsTests = graph.tests.filter(t => domainOf(t) === 'tools');
  assert.ok(toolsTests.length >= 20, `tools 域测试只有 ${toolsTests.length} 个，口径可能变了（非 Vacuously True）`);
  // 历史受害者 core/media/ 必须仍被 tools 测试命中，否则本守卫失去牙齿。
  assert.ok(toolsTests.some(t => graph.hit(t, 'core/media/')), 'core/media/ 应仍被至少一个 tools 域测试命中');
  assert.deepEqual(routableToolsGaps({ graph, routable: ROUTABLE }), [], 'tools 域测试命中的区域不得漏登记 tools 域');
});

test('反例：tools 测试命中某区域但 domains 缺 tools，守卫必须报出该区域', () => {
  const graph = {
    tests: ['tests/tools/x.test.mjs'],
    hit: (t, area) => area === 'core/media/',
  };
  const routable = { 'core/media/': { domains: ['core', 'film'] } };
  const gaps = routableToolsGaps({ graph, routable });
  assert.deepEqual(gaps.map(g => g.area), ['core/media/']);
  assert.deepEqual(gaps[0].toolsTests, ['tests/tools/x.test.mjs']);
});

test('反例：domains 多登记 tools 是保守上界，不报（宁多勿漏，不算失步）', () => {
  const graph = { tests: ['tests/tools/x.test.mjs'], hit: () => false };
  const routable = { 'core/comp/': { domains: ['core', 'tools'] } };
  assert.deepEqual(routableToolsGaps({ graph, routable }), []);
});

test('反例：无 tools 测试命中任何区域时仍返回空，但由正例的 toolsTests 下限保证非恒真空', () => {
  const graph = { tests: [], hit: () => true };
  const routable = { 'core/kernel/': { domains: ['core'] } };
  assert.deepEqual(routableToolsGaps({ graph, routable }), []);
});
