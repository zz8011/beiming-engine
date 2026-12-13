// agent.cli-npm-separator：beiming <子命令> 后面不带 npm 的 `--` 分隔符。
// `npm run x -- --flag` 里的 `--` 是给 npm 看的；换成 beiming 写法后它会被当成位置参数，照抄必然报错
// （出过的例子：体检打印的修复命令 `beiming doctor -- --route a`）。代码里拼出来的提示和文档里的命令都查。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

const EXT = /\.(?:mjs|cjs|js|py|md)$/;
const SKIP = /(?:^|\/)tests?\/|\.test\.|(?:^|\/)fixtures\/|^cases\/(?:vendor|source)\/|^\.(?:claude|githooks)\/|^CHANGELOG\.md$|^changelog\.d\//;
const CMD = 'beiming';
const CODE = /\.(?:mjs|cjs|js|py)$/;
const COMMENT = /^\s*(?:\/\/|\/\*|\*|#)/; // 代码文件的注释行不算（Markdown 里 * 开头是列表，照查）
// 同一条命令里 beiming 之后出现 ` -- `；中间隔着别的命令（git / npm / cargo）或句读就不算同一条
export const NPM_SEPARATOR = new RegExp(`(?<![\\w./-])${CMD} (?:(?!git |npm |cargo |[；。，])[^\\n]){1,80}? -- `);

export default {
  id: 'agent.cli-npm-separator',
  title: 'beiming 子命令后面不带 npm 的 -- 分隔符',
  run(ctx) {
    const { tracked, untracked } = repoFiles(ctx);
    const out = [];
    for (const rel of new Set([...tracked, ...untracked])) {
      if (!EXT.test(rel) || SKIP.test(rel) || !ctx.inScope(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null) continue;
      text.split(/\r?\n/).forEach((line, i) => {
        if (!NPM_SEPARATOR.test(line) || (CODE.test(rel) && COMMENT.test(line))) return;
        out.push(finding('error', rel, `${rel} 里的 ${CMD} 命令带着 npm 的 -- 分隔符，照抄会报「不接受位置参数」`,
          `把 -- 去掉，参数直接跟在子命令后面（${CMD} doctor --route a，不是 ${CMD} doctor -- --route a）`,
          { line: i + 1, excerpt: line.trim().slice(0, 160) }));
      });
    }
    return out;
  },
};
