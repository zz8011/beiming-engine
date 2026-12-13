// 用合成依赖图验证 tools 域的漏登记检测和默认路由表。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROUTABLE } from './shards.mjs';
import { routableToolsGaps } from './kaizen-routable.mjs';

test('省略 routable 时使用真实 ROUTABLE', () => {
  const graph = { tests: ['tests/tools/x.test.mjs'], hit: () => true };
  const expected = routableToolsGaps({ graph, routable: ROUTABLE });
  assert.ok(expected.length > 0, '合成图应命中至少一个未登记 tools 域的区域');
  assert.deepEqual(routableToolsGaps({ graph }), expected);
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

test('反例：没有 tools 测试时返回空', () => {
  const graph = { tests: [], hit: () => true };
  const routable = { 'core/kernel/': { domains: ['core'] } };
  assert.deepEqual(routableToolsGaps({ graph, routable }), []);
});
