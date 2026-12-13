// 检查路由表对测试域和分片的覆盖，定位漏登记 tools 域的区域。
import { BEIMING_PARTS, ROUTABLE, beimingHalf, domainOf } from './shards.mjs';

export function routeCoversTest(spec, file) {
  const domain = domainOf(file);
  return spec.domains.includes(domain) && (domain !== 'beiming' || (spec.halves ?? BEIMING_PARTS).includes(beimingHalf(file)));
}

/**
 * 找出被 tools 域测试命中，但 ROUTABLE 未登记 tools 域的区域。
 * graph 需提供 { tests, hit(t, area) }，routable 为 { area: { domains } }（缺省取真实 ROUTABLE）。
 * 只报遗漏方向：domains 里多出来的 tools 是保守上界，允许（上界宁多勿漏）。
 */
export function routableToolsGaps({ graph, routable = ROUTABLE }) {
  const tests = graph.tests.filter(file => domainOf(file) === 'tools');
  const gaps = [];
  for (const [area, spec] of Object.entries(routable)) {
    const toolsTests = tests.filter(file => !routeCoversTest(spec, file) && graph.hit(file, area));
    if (toolsTests.length) gaps.push({ area, toolsTests });
  }
  return gaps;
}
