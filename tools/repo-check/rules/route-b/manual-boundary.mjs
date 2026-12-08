// route-b.manual-boundary：B 路线手册写明 BNE 释义、仓内源码运行时位置与构建命令、2026-12-07 决定书链接（D21），
// 以及硬约束：作品必须在 git 工作树里（git archive 导出的目录会被 REFUSED）、锁文件校验与编译产物不入库。
const MANUAL = 'routes/b-native/README.md';
const NEED = [
  [/Beiming Native Edition/, 'BNE 的释义「Beiming Native Edition」（D04）'],
  [/packages\/raea/, '仓内运行时源码目录 packages/raea（2026-12-07 决定 D21）'],
  [/node engine\/native\/runtime\.mjs build/, '仓内源码构建命令 node engine/native/runtime.mjs build'],
  [/docs\/decisions\/2026-12-07-b-route-own-runtime\.md/, '链接 2026-12-07 决定书（docs/decisions/2026-12-07-b-route-own-runtime.md）'],
  [/git 工作树/, '作品必须在 git 工作树里（git archive 导出的目录会被运行时拒绝）'],
];

export default {
  id: 'route-b.manual-boundary',
  title: 'B 路线手册写明 BNE 释义、仓内源码构建与运行时的硬约束',
  run(ctx) {
    if (!ctx.exists(MANUAL)) return [{ level: 'error', file: MANUAL, message: 'B 路线手册不存在' }];
    const text = ctx.read(MANUAL), out = [];
    for (const [re, what] of NEED) if (!re.test(text)) out.push({ level: 'error', file: MANUAL, message: `缺少：${what}`, hint: '写进「这条路线是什么」「最快上手」或「边界与常见坑」' });
    const boundary = text.split(/^## /m).find(s => s.startsWith('边界与常见坑'));
    if (!boundary || !/packages\/raea/.test(boundary) || !/runtime\.lock\.json/.test(boundary)) {
      out.push({
        level: 'error',
        file: MANUAL,
        message: '「边界与常见坑」一节要写明仓内源码运行时（packages/raea）与锁文件（runtime.lock.json）边界',
        hint: '在「边界与常见坑」里说明 packages/raea 源码构建、runtime.lock.json 树哈希校验与产物不入库，并链接 docs/decisions/2026-12-07-b-route-own-runtime.md',
      });
    }
    if (!out.length) out.push({ level: 'info', message: '手册写明 BNE 释义、仓内源码构建、2026-12-07 决定书链接与 git 工作树约束' });
    return out;
  },
};
