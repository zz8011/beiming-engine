// agent.readonly-commands：只读区（.claude/、.githooks/）里写着的 `npm run <脚本>`，package.json 里必须有这条脚本；
// 省掉 npm run、只写「带冒号的脚本名 -- 参数」（如 `audio:music -- build`）的也算。
// 只读区是给 agent 的技能、守卫提示和提交钩子，agent 自己改不了；删掉它们还在教人敲的脚本，agent 照着敲就是一条不存在的命令。
// 所以顺序只能是：先由有权限的人把只读区改成新写法，再删脚本。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

const ZONE = /^\.(?:claude|githooks)\//;
const TEXT = /\.(?:md|mjs|cjs|js|json|sh)$|^\.githooks\/[^./]+$/;
const USE = /npm run (?:-s |--silent )?([a-z][a-z0-9:_-]*)|(?<![\w:./-])([a-z][a-z0-9_-]*:[a-z0-9:_-]+) -- /g;

export default {
  id: 'agent.readonly-commands',
  title: '只读区里写着的 npm 脚本都还在',
  run(ctx) {
    const pkg = readCommitted(ctx, 'package.json');
    if (pkg === null) return [];
    let scripts;
    try { scripts = JSON.parse(pkg).scripts ?? {}; } catch { return []; } // package.json 坏了由别的检查报
    const { tracked } = repoFiles(ctx);
    const out = [];
    for (const rel of tracked) {
      if (!ZONE.test(rel) || !TEXT.test(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null) continue;
      text.split(/\r?\n/).forEach((line, i) => {
        for (const m of line.matchAll(USE)) {
          const name = m[1] ?? m[2];
          if (Object.hasOwn(scripts, name)) continue;
          out.push(finding('error', rel, `${rel} 里写着 npm run ${name}，package.json 里没有这条脚本`,
            `只读区改不了：把 "${name}" 这条脚本留在 package.json 里（并登记进 docs/CLI.md）；要删它，先请有权限的人把只读区这一处改成 beiming 的写法`,
            { line: i + 1, excerpt: m[1] ? `npm run ${name}` : `${name} --` }));
        }
      });
    }
    return out;
  },
};
