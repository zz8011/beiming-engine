// core.architecture-pages：docs/architecture/ 下除 README.md 外的每一页，必须写齐固定五节
// （「分开了什么」「谁可以引用谁」或「谁可以写哪里」「由哪个检查守着」「改之前先看」「已知的缺口」），
// 且「由哪个检查守着」一节不能为空（没有自动化检查时写「没有检查，靠评审」）。
const ARCH_DIR = 'docs/architecture';
const INDEX_FILE = 'docs/architecture/README.md';
const GUARD_SECTION = '由哪个检查守着';

const REQUIRED_SLOTS = Object.freeze([
  {
    titles: ['分开了什么'],
    label: '「## 分开了什么」',
    hint: '补上「## 分开了什么」一节，用两三句写清这条边界隔离了哪几块，给没读过源码的人看',
  },
  {
    titles: ['谁可以引用谁', '谁可以写哪里'],
    label: '「## 谁可以引用谁」（或写写入范围时的「## 谁可以写哪里」）',
    hint: '补上「## 谁可以引用谁」（依赖边界）或「## 谁可以写哪里」（写入范围），用表格或条目只写规则、不讲历史',
  },
  {
    titles: [GUARD_SECTION],
    label: `「## ${GUARD_SECTION}」`,
    hint: `补上「## ${GUARD_SECTION}」一节，写明检查名字、运行命令与违反时报什么；确实没有自动化检查时写「没有检查，靠评审」，不能留空`,
  },
  {
    titles: ['改之前先看'],
    label: '「## 改之前先看」',
    hint: '补上「## 改之前先看」一节，列出动这条边界前应先读的文件路径',
  },
  {
    titles: ['已知的缺口'],
    label: '「## 已知的缺口」',
    hint: '补上「## 已知的缺口」一节，写清今天规则和代码不一致的地方；没有就明确写「无」',
  },
]);

function parseH2Sections(raw, md) {
  const rawLines = raw.split(/\r?\n/);
  const maskedLines = md.maskFences(raw).split(/\r?\n/);
  const sections = [];
  let cur = null;
  for (let i = 0; i < maskedLines.length; i++) {
    const m = /^ {0,3}(#{1,2})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(maskedLines[i]);
    if (m) {
      if (cur) sections.push(cur);
      if (m[1].length === 2) {
        const title = m[2].replace(/<[^>]+>/g, '').trim();
        cur = { title, line: i + 1, bodyLines: [] };
      } else {
        cur = null;
      }
    } else if (cur) {
      cur.bodyLines.push({ raw: rawLines[i], line: i + 1 });
    }
  }
  if (cur) sections.push(cur);
  return sections;
}

function isSectionEmpty(bodyLines) {
  const body = bodyLines.map(l => l.raw).join('\n');
  const stripped = body.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!stripped) return true;
  return /^(?:[-*+]\s*)+$/.test(stripped);
}

export default {
  id: 'core.architecture-pages',
  title: 'docs/architecture/ 下每页架构边界说明齐备固定五节，且「由哪个检查守着」不为空',
  run(ctx) {
    if (!ctx.isDir(ARCH_DIR)) {
      return [{
        level: 'error',
        file: ARCH_DIR,
        message: `缺少架构边界说明目录 ${ARCH_DIR}/`,
        hint: `新建 ${INDEX_FILE} 索引页与各条边界说明页（每页写齐「分开了什么」「谁可以引用谁」或「谁可以写哪里」「由哪个检查守着」「改之前先看」「已知的缺口」五节）`,
      }];
    }
    const pages = ctx.walk(ARCH_DIR).filter(f => f.toLowerCase().endsWith('.md') && f !== INDEX_FILE);
    if (!pages.length) {
      return [{
        level: 'error',
        file: ARCH_DIR,
        message: `${ARCH_DIR}/ 下除 README.md 外没有架构边界说明页`,
        hint: `在 ${ARCH_DIR}/ 下新增边界说明页，每页写齐固定五节且「由哪个检查守着」非空`,
      }];
    }
    const out = [];
    let checked = 0;
    for (const file of pages) {
      if (!ctx.inScope(file)) continue;
      checked++;
      const sections = parseH2Sections(ctx.read(file), ctx.md);
      const titles = new Set(sections.map(s => s.title));
      for (const slot of REQUIRED_SLOTS) {
        if (!slot.titles.some(t => titles.has(t))) {
          out.push({
            level: 'error',
            file,
            message: `缺少二级标题 ${slot.label}`,
            hint: slot.hint,
          });
        }
      }
      for (const sec of sections) {
        if (sec.title !== GUARD_SECTION) continue;
        if (isSectionEmpty(sec.bodyLines)) {
          out.push({
            level: 'error',
            file,
            line: sec.line,
            message: `「## ${GUARD_SECTION}」一节为空`,
            hint: `在「## ${GUARD_SECTION}」下补上检查名字、运行命令与违反时的报错；确实没有自动化检查时明确写「没有检查，靠评审」，不能留空`,
          });
        }
      }
    }
    if (!out.length) {
      out.push({
        level: 'info',
        message: checked
          ? `${ARCH_DIR}/ 共校验 ${checked} 页（跳过 README.md），均写齐固定五节且「${GUARD_SECTION}」非空`
          : `${ARCH_DIR}/ 本次暂存区无边界说明页变更`,
      });
    }
    return out;
  },
};
