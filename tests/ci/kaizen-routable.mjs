// 北冥 CI 静态守卫 · 2B-2「main-drift-routable-and-hardcoded-fixture」的可复用纯函数（PR #75/#89 复发根因）。
// 不变量：tools/ 测试域命中的每个 ROUTABLE 区域都必须把 'tools' 登记进 domains，
// 否则新增/改动一个引用该区域的 tools 测试，就会让 ci-plan.test.mjs 的 ROUTABLE 上界校验打红 main。
import { domainOf } from './shards.mjs';

/**
 * 找出「被 tools 域测试命中，但 ROUTABLE 未登记 tools 域」的区域（遗漏 = 会打红 main）。
 * graph 需提供 { tests, hit(t, area) }，routable 为 { area: { domains } }（缺省取真实 ROUTABLE）。
 * 只报遗漏方向：domains 里多出来的 tools 是保守上界，允许（上界宁多勿漏）。
 */
export function routableToolsGaps({ graph, routable }) {
  const tests = graph.tests.filter(t => domainOf(t) === 'tools');
  const gaps = [];
  for (const [area, spec] of Object.entries(routable)) {
    if (spec.domains.includes('tools')) continue;
    if (tests.some(t => graph.hit(t, area))) {
      gaps.push({ area, toolsTests: tests.filter(t => graph.hit(t, area)) });
    }
  }
  return gaps;
}
