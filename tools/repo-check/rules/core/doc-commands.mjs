// core.doc-commands：文档里写的命令要能照抄执行。
//   - 新建作品的命令（node tools/new-film.mjs <路线> <名字>、beiming new <路线> <名字>）：路线是注册表 id 或别名，名字合乎 new-film 的规则
//     （小写字母、数字、连字符）；<路线>、<名字> 这类占位写法不查
//   - npm run <脚本>：脚本在 package.json 里，或是下面登记的在建命令；不在的报提示（面向使用者的命令已改走 beiming <子命令>）
//   - beiming <子命令>：tools/cli.mjs 的命令表里有；给使用者看的文档（随 npm 包发的、还没发布的更新说明）里，装好用不了的命令要在同一行写明只在引擎仓库里能用
//   - node <脚本>、npm run：做片的人照着敲的说明（做片技能、跟着新作品走的整份模版，连同代码注释）和随包命令打印的提示（代码里的字符串，不算注释）里，
//     脚本要随包发，或同样写明只在引擎仓库里能用
// 文档只查代码块与行内代码；归档（cases/source、cases/vendor）与决定书不查，更新说明只查还没发布的部分、只查 beiming 命令。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nameProblem } from '../../../lib/filmspec.mjs';
import { isArchive, isDecisionDoc, routeTokens } from './_shared.mjs';

/** 附录 C3 的命令面里还没合入的脚本：文档提前写到它们不算错。已删的脚本不放这里（文档要改写成 beiming <子命令>）。 */
export const PLANNED_SCRIPTS = Object.freeze(['cases:ingest', 'cases:pack']);
const NEW_RE = /(?:node\s+(?:\.\/)?tools\/(?:new-film\.mjs|cli\.mjs\s+new)|\bbeiming\s+new)\s+([\x21-\x7e]+)\s+(\S+)/g; // 路线写成 ASCII；「beiming new 生成」这类叙述不算命令
const RUN_RE = /npm\s+run\s+(?:-s\s+|--silent\s+)?([a-z0-9](?:[a-z0-9_-]|:(?=[a-z0-9]))*)(:\*)?/g;
const isChangelogDoc = rel => rel === 'CHANGELOG.md' || rel.startsWith('changelog.d/');
const CLI = ['tools', 'cli.mjs'].join('/');   // 拆开写的理由同 cli-registry.mjs
const BEIMING_RE = /(?:^|&&|[;|(])\s*(?:\$\s+)?(?:[A-Z][A-Z0-9_]*=\S*\s+)*beiming\s+([a-z][\w-]*)(?:\s+([a-z][\w-]*))?/g;
const REPO_ONLY_RE = /(?<!或)引擎仓库|engine repository/i;   // 「做片目录或引擎仓库」是两边都能用的意思，不算写明
const MAKER_RE = /^(?:skills\/beiming-film\/|routes\/[^/]+\/template\/)/;
const TEMPLATE_TEXT_RE = /^routes\/[^/]+\/template\/.*\.(?:m?js|tsx?|py|json|html|css|txt)$/;
const SCRIPT_RE = /\bnode\s+(?:--test\s+)?((?:tools|engine|core|beiming|packages|tests)\/[\w./-]*\w)|\bnpm\s+(?:run|test)\b/g;

const COMMENT_RE = /^\s*(?:\/\/|\/?\*|#)/;

const isPlaceholder = t => /[<>|{}$…*]|\.\.\./.test(t) || t.startsWith('-');

function codeSpans(ctx, text) {
  const spans = ctx.md.inlineCode(text).map(c => ({ code: c.code, line: c.line }));
  for (const f of ctx.md.fences(text)) for (const l of f.lines) spans.push({ code: l.text, line: l.line });
  return spans;
}

/** 一行命令里从 npm 装好的人用不了的 beiming 子命令 → [{ command, repoOnly }]；repoOnly 为假是命令表里没有。 */
export function unusableCommands(commands, code) {
  const out = [];
  for (const [, name, action] of code.matchAll(BEIMING_RE)) {
    const top = Object.hasOwn(commands, name) ? commands[name] : null;
    const entry = !top?.group ? top : action && Object.hasOwn(top.group, action) ? top.group[action] : null;
    const command = `beiming ${name}${top?.group && action ? ` ${action}` : ''}`;
    if (!top || (!entry && action)) out.push({ command, repoOnly: false });
    else if (entry?.where === 'checkout') out.push({ command, repoOnly: true });
  }
  return out;
}

export default {
  id: 'core.doc-commands',
  title: '文档和提示里的命令能照抄执行（新建作品的路线与名字、npm 脚本名、beiming 子命令、做片说明与随包命令提示里的脚本）',
  async run(ctx) {
    const { ids, aliases } = routeTokens(ctx);
    const scripts = new Set(Object.keys(ctx.pkg?.scripts ?? {}));
    const known = s => scripts.has(s) || PLANNED_SCRIPTS.includes(s) || (s.endsWith(':*') && [...scripts].some(x => x.startsWith(s.slice(0, -1))));
    const { COMMANDS } = ctx.exists(CLI) ? await import(pathToFileURL(path.join(ctx.root, ...CLI.split('/'))).href) : { COMMANDS: null };
    const packed = new Set(['README.md', 'README.zh-CN.md', ...(ctx.pkg?.files ?? [])]);
    const shipped = p => packed.has(p) || [...packed].some(x => x.startsWith(`${p}/`));
    const out = [];
    const isMaker = f => packed.has(f) && MAKER_RE.test(f);
    const unshippedScripts = (f, line, source, code) => {
      if (REPO_ONLY_RE.test(source)) return;
      for (const m of code.matchAll(SCRIPT_RE)) {
        if (!m[1] || !shipped(m[1])) out.push({ level: 'error', file: f, line, message: `${m[0]} 要用的文件没有随 npm 包发，装好的人跑不了`,
          hint: '换成统一入口的子命令写法；只给维护者用的，在这一行写明「只在引擎仓库里能用」', excerpt: code.trim() });
      }
    };
    for (const f of ctx.walk('routes')) {
      if (TEMPLATE_TEXT_RE.test(f) && ctx.inScope(f)) ctx.read(f).split('\n').forEach((l, i) => { if (isMaker(f)) unshippedScripts(f, i + 1, l, l); });
    }
    for (const f of packed) {
      if (!/\.(?:m?js|tsx?|py)$/.test(f) || isMaker(f) || !ctx.exists(f) || !ctx.inScope(f)) continue;
      ctx.read(f).split('\n').forEach((l, i) => { if (!COMMENT_RE.test(l)) unshippedScripts(f, i + 1, l, l.replace(/\/\/ .*$/, '')); });
    }
    for (const f of ctx.mdFiles()) {
      if (isArchive(f) || isDecisionDoc(f) || !ctx.inScope(f)) continue;
      const text = f === 'CHANGELOG.md' ? ctx.read(f).split(/^## (?!\[unreleased\])/im)[0] : ctx.read(f);
      const lines = text.split('\n');
      for (const { code, line } of codeSpans(ctx, text)) {
        for (const { command, repoOnly } of COMMANDS ? unusableCommands(COMMANDS, code) : []) {
          if (!repoOnly) out.push({ level: 'error', file: f, line, message: `${command}：没有这条命令`, hint: 'beiming --help 列出全部子命令', excerpt: code });
          else if ((packed.has(f) || isChangelogDoc(f)) && !REPO_ONLY_RE.test(lines[line - 1])) {
            out.push({ level: 'error', file: f, line, message: `${command} 只在引擎仓库里能用，从 npm 装好的人照着敲会被拒绝`,
              hint: '给使用者用的：在 tools/cli.mjs 的命令表里改成随包发（where 不写 checkout），再跑 node tools/pack-files.mjs；只给维护者用的：在这一行写明「只在引擎仓库里能用」', excerpt: code });
          }
        }
        if (isMaker(f)) unshippedScripts(f, line, lines[line - 1], code);
        if (isChangelogDoc(f)) continue;
        for (const m of code.matchAll(NEW_RE)) {
          const [, route, name] = m;
          if (!isPlaceholder(route) && ids.size && !ids.has(route) && !aliases.has(route)) {
            out.push({ level: 'error', file: f, line, message: `新建作品命令的路线「${route}」不在注册表里`, hint: `只能是 ${[...ids].join(' / ')}（或旧名 ${[...aliases.keys()].join('、')}）`, excerpt: m[0] });
          }
          const np = isPlaceholder(name) ? null : nameProblem(name);
          if (np) out.push({ level: 'error', file: f, line, message: `新建作品命令的名字「${name}」照抄会失败：${np}`, hint: '示例名用 my-film 这样的小写 ASCII；片名用 --title 另给', excerpt: m[0] });
        }
        for (const m of code.matchAll(RUN_RE)) {
          const name = m[2] ? `${m[1]}:*` : m[1];
          if (!known(name)) out.push({ level: 'warn', file: f, line, message: `npm run ${name}：package.json 里没有这个脚本`, hint: '改成统一入口的子命令写法（beiming --help 列出全部）或现有脚本；在建命令先登记到 docs/CLI.md 的命令表', excerpt: m[0] });
        }
      }
    }
    return out;
  },
};
