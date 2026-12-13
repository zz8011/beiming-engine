// core.decisions：
//   1. docs/DECISIONS.md 的「架构规矩」一节里，每条规矩都必须写齐非空的「由哪个检查守着」与「何时重审」；
//   2. 仓库里被 git 跟踪的文本文件不再出现已废弃的旧决定路径 docs/decisions/（明确例外名单之外的存量只读或并行文件走 waivers.json）。
import fs from 'node:fs';
import path from 'node:path';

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

// 允许保留历史旧路径 docs/decisions/ 的明确例外名单；名单之外的存量只读或并行文件走 tools/repo-check/core/waivers.json。
// 跨目录仓库路径按段拼接，避免 tests/ci/tia-graph.mjs 把「跳过不读」的名单项误判为静态读取依赖边。
const SIGNOFFS_PATH = ['beiming', 'verify', 'signoffs.json'].join('/');
const GUARD_TEST_PATH = ['beiming', 'kernel', 'guard.test.mjs'].join('/');
const DECISIONS_TEST_PATH = ['tests', 'governance', 'decisions-rule.test.mjs'].join('/');
const OLD_PATH_EXEMPT_FILES = new Set([
  'CHANGELOG.md',
  SIGNOFFS_PATH,
  GUARD_TEST_PATH,
  'tools/repo-check/rules/core/decisions.mjs',
  DECISIONS_TEST_PATH,
  'tools/repo-check/core/waivers.json',
]);
const OLD_PATH_EXEMPT_PREFIXES = Object.freeze(['changelog.d/']);
const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.bmp', '.tif', '.tiff', '.exr',
  '.mp4', '.mov', '.mkv', '.webm', '.avi', '.y4m',
  '.wav', '.mp3', '.flac', '.aac', '.m4a', '.ogg', '.opus',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.glb', '.usdz', '.npz', '.zip', '.tar', '.gz', '.xz', '.7z', '.pdf', '.wasm', '.node', '.dylib', '.so', '.dll', '.exe',
]);
const OLD_DECISION_NEEDLE = Buffer.from('docs/decisions');
const OLD_DECISION_RE = /docs\/decisions(?:\/|(?![\w.-]))/;

function isExemptOldPath(rel) {
  if (OLD_PATH_EXEMPT_FILES.has(rel)) return true;
  return OLD_PATH_EXEMPT_PREFIXES.some(prefix => rel.startsWith(prefix));
}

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

function checkDecisionsDoc(ctx) {
  if (!ctx.exists(FILE)) {
    return {
      count: 0,
      findings: [{
        level: 'error',
        file: FILE,
        message: `缺少决定记录 ${FILE}`,
        hint: `新建 ${FILE}，包含「愿景」「交给模型自己定的事」「架构规矩」「已废止的」四节，并在「架构规矩」下每条写齐「决定」「原因」「由哪个检查守着」「何时重审」`,
      }],
    };
  }
  const raw = ctx.read(FILE);
  const rawLines = raw.split('\n');
  const maskedLines = ctx.md.maskFences(raw).split('\n');
  const sec = extractRulesSection(maskedLines);
  if (!sec) {
    return {
      count: 0,
      findings: [{
        level: 'error',
        file: FILE,
        message: `${FILE} 缺少二级标题「## 架构规矩」`,
        hint: `在 ${FILE} 中加入「## 架构规矩」一节，每条现行决定以三级标题（### DXX · 标题）分节并写齐四项`,
      }],
    };
  }
  const entries = parseEntries(rawLines, maskedLines, sec.start, sec.end);
  if (!entries.length) {
    return {
      count: 0,
      findings: [{
        level: 'error',
        file: FILE,
        line: sec.start,
        message: '「## 架构规矩」下没有条目（至少需要一条以 ### 开头的规矩）',
        hint: '在「## 架构规矩」下为每条现行决定写一个 ### 标题段，并补齐「决定」「原因」「由哪个检查守着」「何时重审」',
      }],
    };
  }
  const findings = [];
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
        findings.push({
          level: 'error',
          file: FILE,
          line: entry.line,
          message: `「${entry.title}」缺少「${req.key}」`,
          hint: req.hint(entry.title),
        });
      } else if (!value) {
        findings.push({
          level: 'error',
          file: FILE,
          line: foundLine,
          message: `「${entry.title}」的「${req.key}」为空`,
          hint: req.hint(entry.title),
        });
      }
    }
  }
  return { count: entries.length, findings };
}

function scanOldDecisionPaths(ctx) {
  const tracked = ctx.git(['-c', 'core.quotepath=off', 'ls-files', '-z']);
  if (!tracked.ok) return [];
  const findings = [];
  for (const rel of tracked.stdout.split('\0')) {
    if (!rel || !ctx.inScope(rel) || isExemptOldPath(rel)) continue;
    if (BINARY_EXTS.has(path.posix.extname(rel).toLowerCase())) continue;
    const abs = ctx.abs(rel);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    let buf;
    try { buf = fs.readFileSync(abs); } catch { continue; }
    if (buf.subarray(0, 8192).includes(0)) continue;
    if (!buf.includes(OLD_DECISION_NEEDLE)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = OLD_DECISION_RE.exec(lines[i]);
      if (!m) continue;
      findings.push({
        level: 'error',
        file: rel,
        line: i + 1,
        message: `包含已废弃的旧决定路径「${m[0]}」，请改为 docs/DECISIONS.md#D编号`,
        hint: '原 docs/decisions/ 下的五份决定文件已收拢至 docs/DECISIONS.md，请改为 docs/DECISIONS.md#D编号（如 docs/DECISIONS.md#D10）',
        excerpt: lines[i].trim(),
      });
    }
  }
  return findings;
}

export default {
  id: 'core.decisions',
  title: 'docs/DECISIONS.md 的「架构规矩」写齐检查与重审条件，且全仓不残留旧决定路径',
  run(ctx) {
    const doc = checkDecisionsDoc(ctx);
    const oldPaths = scanOldDecisionPaths(ctx);
    const out = [...doc.findings, ...oldPaths];
    if (!out.length) {
      out.push({ level: 'info', message: `${FILE} 的「架构规矩」共 ${doc.count} 条，均写齐「由哪个检查守着」与「何时重审」，且未发现旧决定路径残留` });
    }
    return out;
  },
};
