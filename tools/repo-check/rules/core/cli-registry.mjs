// core.cli-registry：docs/CLI.md 第 9 节的登记要和代码一致——
//   - 「`package.json` 的 N 个脚本」的 N 等于 package.json 实际的脚本数，分组表各组数量加起来也等于它；
//   - 「beiming 子命令」一节表格第一列列出的子命令，和 tools/cli.mjs 子命令表（组展开成「组 动作」）完全一样。
// 两个文件有一个不在就不查（夹具小仓库、拆出去的包）。
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DOC = 'docs/CLI.md';
// 拆开写：CI 分流的引用图把路径字面量算作依赖，这条检查只读子命令表、不跑各个入口
const CLI = ['tools', 'cli.mjs'].join('/');

/** 子命令表 → ['doctor', 'audio sfx', …]。 */
export function subcommandNames(commands) {
  return Object.entries(commands).flatMap(([name, c]) => (c.group ? Object.keys(c.group).map(a => `${name} ${a}`) : [name]));
}

/** 从 docs/CLI.md 读出：写的脚本总数、分组表各组数量、beiming 子命令一节列出的子命令。 */
export function readRegistry(text) {
  const lines = text.split(/\r?\n/);
  const total = text.match(/`package\.json` 的 (\d+) 个脚本/);
  const groups = lines.map(l => l.match(/^\|\s*\d+\.\s[^|]*\|\s*(\d+)\s*\|/)).filter(Boolean).map(m => Number(m[1]));
  const at = lines.findIndex(l => /^#{2,4}\s.*`beiming`\s*子命令/.test(l));
  const listed = [];
  if (at !== -1) {
    for (const l of lines.slice(at + 1)) {
      if (/^#{1,4}\s/.test(l)) break;
      const m = l.match(/^\|\s*`beiming ([^`]+)`/);
      if (m) listed.push(m[1].trim());
    }
  }
  return { total: total ? Number(total[1]) : null, groups, section: at === -1 ? null : at + 1, listed };
}

export default {
  id: 'core.cli-registry',
  title: 'docs/CLI.md 写的脚本总数、分组数量与 beiming 子命令清单和代码一致',
  async run(ctx) {
    if (!ctx.exists(DOC) || !ctx.exists(CLI) || !ctx.pkg) return [];
    const { COMMANDS } = await import(pathToFileURL(path.join(ctx.root, ...CLI.split('/'))).href);
    const actual = Object.keys(ctx.pkg.scripts ?? {}).length;
    const reg = readRegistry(ctx.read(DOC));
    const out = [];
    const where = 'docs/CLI.md 第 9 节';
    if (reg.total === null) out.push({ level: 'error', file: DOC, message: '没写 package.json 的脚本总数（「`package.json` 的 N 个脚本」）', hint: `在 ${where}写上 ${actual}` });
    else if (reg.total !== actual) out.push({ level: 'error', file: DOC, message: `写的是 ${reg.total} 个脚本，package.json 实际有 ${actual} 个`, hint: `把 ${where}那句的数字改成 ${actual}，分组表的数量跟着改` });
    const sum = reg.groups.reduce((a, b) => a + b, 0);
    if (reg.groups.length && sum !== actual) out.push({ level: 'error', file: DOC, message: `分组表各组数量加起来是 ${sum}，package.json 实际有 ${actual} 个脚本`, hint: `按 package.json 里脚本的顺序重数 ${where}分组表的每组` });
    const want = subcommandNames(COMMANDS);
    if (reg.section === null) {
      out.push({ level: 'error', file: DOC, message: '没有「`beiming` 子命令」一节', hint: `在 ${where}加一节，表格第一列逐个写子命令，如 \`beiming doctor\`（共 ${want.length} 个）` });
    } else {
      const missing = want.filter(n => !reg.listed.includes(n));
      const extra = reg.listed.filter(n => !want.includes(n));
      if (missing.length) out.push({ level: 'error', file: DOC, line: reg.section, message: `「beiming 子命令」一节漏了：${missing.map(n => `beiming ${n}`).join('、')}`, hint: '照 tools/cli.mjs 的子命令表补一行（入口、说明）' });
      if (extra.length) out.push({ level: 'error', file: DOC, line: reg.section, message: `「beiming 子命令」一节多了 tools/cli.mjs 里没有的：${extra.map(n => `beiming ${n}`).join('、')}`, hint: '删掉这几行，或先在 tools/cli.mjs 的子命令表里加上' });
    }
    if (!out.length) out.push({ level: 'info', message: `${actual} 个 npm 脚本、${want.length} 个 beiming 子命令，和 docs/CLI.md 的登记一致` });
    return out;
  },
};
