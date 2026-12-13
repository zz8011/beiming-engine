// core.decisions：docs/DECISIONS.md 的「架构规矩」一节里，每条规矩都必须写齐非空的「由哪个检查守着」与「何时重审」。
const FILE = 'docs/DECISIONS.md';
const REQUIRED = Object.freeze([
  {
    key: '由哪个检查守着',
    re: /^\s*(?:[-*+]\s+)?(?:\*\*)?由哪个检查守着(?:\*\*)?\s*[：:]\s*(.*)$/,
    hint: title => `在「${title}」下补一行「- **由哪个检查守着**：<检查名与运行命令>」；确实没有自动化检查时，明确写「- **由哪个检查守着**：没有检查，靠评审」，不能留空`,
  },
  {
    key: '何时重审',
    re: /^\s*(?:[-*+]\s+)?(?:\*\*)?何时重审(?:\*\*)?\s*[：:]\s*(.*)$/,
    hint: title => `在「${title}」下补一行「- **何时重审**：<触发重新讨论的条件>」，写清出现什么变化时需要重新评估，不能留空`,
  },
]);

function extractRulesSection(maskedLines) {
  let start = -1;
  let end = maskedLines.length;
  for (let i = 0; i < maskedLines.length; i++) {
    const m = /^ {0,3}##[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(maskedLines[i]);
    if (!m) continue;
    const title = m[1].replace(/<[^>]+>/g, '').trim();
    if (start < 0) {
      if (title === '架构规矩') start = i + 1;
    } else {
      end = i;
      break;
    }
  }
  return start < 0 ? null : { start, end };
}

function parseEntries(rawLines, maskedLines, start, end) {
  const entries = [];
  let cur = null;
  for (let i = start; i < end; i++) {
    const m = /^ {0,3}###[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(maskedLines[i]);
    if (m) {
      if (cur) entries.push(cur);
      const title = m[1].replace(/<[^>]+>/g, '').trim() || `第 ${i + 1} 行`;
      cur = { title, line: i + 1, lines: [] };
    } else if (cur) {
      cur.lines.push({ text: rawLines[i], masked: maskedLines[i], line: i + 1 });
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

export default {
  id: 'core.decisions',
  title: 'docs/DECISIONS.md 的「架构规矩」每条写齐「由哪个检查守着」与「何时重审」',
  run(ctx) {
    if (!ctx.exists(FILE)) {
      return [{
        level: 'error',
        file: FILE,
        message: `缺少决定记录 ${FILE}`,
        hint: `新建 ${FILE}，包含「愿景」「交给模型自己定的事」「架构规矩」「已废止的」四节，并在「架构规矩」下每条写齐「决定」「原因」「由哪个检查守着」「何时重审」`,
      }];
    }
    const raw = ctx.read(FILE);
    const rawLines = raw.split('\n');
    const maskedLines = ctx.md.maskFences(raw).split('\n');
    const sec = extractRulesSection(maskedLines);
    if (!sec) {
      return [{
        level: 'error',
        file: FILE,
        message: `${FILE} 缺少二级标题「## 架构规矩」`,
        hint: `在 ${FILE} 中加入「## 架构规矩」一节，每条现行决定以三级标题（### DXX · 标题）分节并写齐四项`,
      }];
    }
    const entries = parseEntries(rawLines, maskedLines, sec.start, sec.end);
    if (!entries.length) {
      return [{
        level: 'error',
        file: FILE,
        line: sec.start,
        message: '「## 架构规矩」下没有条目（至少需要一条以 ### 开头的规矩）',
        hint: '在「## 架构规矩」下为每条现行决定写一个 ### 标题段，并补齐「决定」「原因」「由哪个检查守着」「何时重审」',
      }];
    }
    const out = [];
    for (const entry of entries) {
      for (const req of REQUIRED) {
        let foundLine = null;
        let value = '';
        for (const l of entry.lines) {
          if (!l.masked.trim()) continue;
          const m = req.re.exec(l.text);
          if (m) {
            foundLine = l.line;
            value = m[1].trim();
            break;
          }
        }
        if (foundLine === null) {
          out.push({
            level: 'error',
            file: FILE,
            line: entry.line,
            message: `「${entry.title}」缺少「${req.key}」`,
            hint: req.hint(entry.title),
          });
        } else if (!value) {
          out.push({
            level: 'error',
            file: FILE,
            line: foundLine,
            message: `「${entry.title}」的「${req.key}」为空`,
            hint: req.hint(entry.title),
          });
        }
      }
    }
    if (!out.length) {
      out.push({ level: 'info', message: `${FILE} 的「架构规矩」共 ${entries.length} 条，均写齐「由哪个检查守着」与「何时重审」` });
    }
    return out;
  },
};
