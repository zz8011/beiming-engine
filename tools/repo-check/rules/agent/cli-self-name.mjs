// agent.cli-self-name：把自己叫作 beiming 命令的帮助只许一处——统一入口 tools/cli.mjs（package.json 的 bin）。
// 别的命令行自称 beiming 会让 agent 照着敲出一条不存在的子命令。判定口径（.mjs / .js / .cjs，注释行不算）：
//   用法行里的 `beiming <…>`（前面紧挨的不能是字母、数字、. / -，排除 beiming-raea、--size-beiming 这类）、
//   `用法：beiming`，以及 defineCommand 的 name: 'beiming'。
// 指向真实子命令的提示（「运行 beiming doctor」）不带 <、也不是用法行，不算。测试（*.test.* 与 tests/）和只读归档不看。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

export const OWNER = 'tools/cli.mjs';
const EXT = /\.(?:mjs|cjs|js)$/;
const SKIP = /(?:^|\/)tests?\/|\.test\.|(?:^|\/)fixtures\/|^cases\/(?:vendor|source)\//;
const CMD = 'beiming'; // 拼进正则而不直接写在字面量里，免得本文件自己命中
export const SELF_NAME = new RegExp(`(?<![\\w./-])${CMD} <|用法[：:]\\s*\`?${CMD}(?![\\w./-])|\\bname:\\s*['"]${CMD}['"]`);
const COMMENT = /^\s*(?:\/\/|\/\*|\*)/;

export default {
  id: 'agent.cli-self-name',
  title: '自称 beiming 命令的帮助只在 tools/cli.mjs 一处',
  run(ctx) {
    const { tracked, untracked } = repoFiles(ctx);
    const out = [];
    for (const rel of new Set([...tracked, ...untracked])) {
      if (rel === OWNER || !EXT.test(rel) || SKIP.test(rel) || !ctx.inScope(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null) continue;
      const lines = text.split(/\r?\n/);
      const at = lines.findIndex(l => !COMMENT.test(l) && SELF_NAME.test(l));
      if (at === -1) continue;
      out.push(finding('error', rel, `${rel} 的命令帮助把自己叫作 beiming：只有 tools/cli.mjs 能这样写`,
        '把用法写成这个文件真实的调用方式（node <这个文件的路径> …）；要给使用者一个 beiming 子命令，就在 tools/cli.mjs 的子命令表里加一条转发过来',
        { line: at + 1, excerpt: lines[at].trim().slice(0, 160) }));
    }
    return out;
  },
};
