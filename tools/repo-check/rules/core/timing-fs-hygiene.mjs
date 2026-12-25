// core.timing-fs-hygiene：时序敏感测试与裸 rename/rm 调用只减不增棘轮门禁。
// - 测试文件（*.test.mjs / *.test.js）禁止裸 setTimeout/setInterval/delay/sleep 及墙钟差值断言，
//   允许 mock.timers 或带明确非断言尺子说明的 // watchdog: <原因>（至少 4 字符）。
// - 源码与测试禁止散写裸 renameSync/rmSync/fs.rename/fs.rm/promises.rename/promises.rm
//   （统一收敛至 core/foundation/atomic-fs.mjs）。
// - 新文件零豁免；存量文件登记于 tests/governance/timing-fs-baseline.json：
//   高于基线必红，低于基线（含清零）亦报错要求下调/移出以锁死战果。
import { isArchive } from './_shared.mjs';

export const BASELINE_FILE = 'tests/governance/timing-fs-baseline.json';
const HELPER_EXEMPT_FILES = new Set(['core/foundation/atomic-fs.mjs']);
const SKIP_PREFIXES = [
  'node_modules/', 'out/', '.venv/', '.git/', 'target/',
  'cases/vendor/', 'cases/source/', 'films/beiming-10s/src/', 'LICENSES/', 'docs/',
  'tests/governance/fixtures/',
];
const JS_FILE_RE = /\.(?:mjs|js)$/;
const TEST_FILE_RE = /\.test\.(?:mjs|js)$/;
const WATCHDOG_RE = /\/\/\s*(?:timing-)?watchdog\s*:\s*(\S.{3,})/i;
const TIMING_CALL_RE = /(?<![.\w$])(?:setTimeout|setInterval|delay|sleep)\s*\(/g;
const MOCK_TIMERS_ENABLE_RE = /\bmock\.timers\.enable\s*\(/;
const MOCK_TIMERS_RESET_RE = /\bmock\.timers\.reset\s*\(/;
const ALL_MOCKED_APIS = new Set(['setTimeout', 'setInterval', 'Date', 'setImmediate']);
const WALL_CLOCK_RE = /(?:Date|performance)\.now\s*\(\s*\)\s*(?:[-+*/<>]=?|===?|!==?)|[-+*/<>]=?\s*(?:Date|performance)\.now\s*\(\s*\)|\b(?:t0|t1|start|started|begin|deadline|elapsed|duration|dt|took|cost)\w*\s*=\s*(?:Date|performance)\.now\s*\(\s*\)/g;
const RAW_FS_RE = /(?<![.\w$])(?:renameSync|rmSync)\s*\(|\b(?:fs|syncFs|fsp|fsPromises|promises)\.(?:rename|rm|renameSync|rmSync)\s*\(/g;
const REGEX_PREV_TOKENS = new Set(['(', '[', '{', ',', ';', '=', ':', '?', '!', '&', '|', '^', '~', '+', '-', '*', '%', '<', '>']);
const REGEX_PREV_WORDS = new Set(['return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'else', 'do']);

/** 剥离 JS 注释、字符串与正则字面量（保留换行对齐行号，保留模板表达式 `${...}` 内部代码）。 */
export function stripCommentsAndStrings(src) {
  const out = [];
  const n = src.length;
  const tplStack = [];
  let i = 0;
  let prevSig = '';
  let prevWord = '';

  const pushBlank = (ch) => out.push(ch === '\n' ? '\n' : ' ');
  const canStartRegex = () => prevSig === '' || REGEX_PREV_TOKENS.has(prevSig) || REGEX_PREV_WORDS.has(prevWord);

  const scanTemplateChunk = () => {
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') { pushBlank(ch); i += 1; if (i < n) { pushBlank(src[i]); i += 1; } continue; }
      if (ch === '`') { pushBlank(ch); i += 1; prevSig = '`'; prevWord = ''; return; }
      if (ch === '$' && src[i + 1] === '{') {
        out.push(' ', ' ');
        i += 2;
        tplStack.push(0);
        prevSig = '{';
        prevWord = '';
        return;
      }
      pushBlank(ch);
      i += 1;
    }
  };

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') { pushBlank(src[i]); i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { pushBlank(src[i]); i += 1; }
      if (i < n) { out.push(' ', ' '); i += 2; }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      pushBlank(ch); i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { pushBlank(c); i += 1; if (i < n) { pushBlank(src[i]); i += 1; } continue; }
        pushBlank(c); i += 1;
        if (c === quote) break;
      }
      prevSig = quote; prevWord = '';
      continue;
    }
    if (ch === '`') {
      pushBlank(ch); i += 1;
      scanTemplateChunk();
      continue;
    }
    if (ch === '/' && canStartRegex()) {
      let inClass = false;
      pushBlank(ch); i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\n') break;
        if (c === '\\') { pushBlank(c); i += 1; if (i < n) { pushBlank(src[i]); i += 1; } continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        pushBlank(c); i += 1;
        if (c === '/' && !inClass) break;
      }
      while (i < n && /[a-z]/i.test(src[i])) { pushBlank(src[i]); i += 1; }
      prevSig = '/'; prevWord = '';
      continue;
    }
    if (ch === '{' && tplStack.length) {
      tplStack[tplStack.length - 1] += 1;
    } else if (ch === '}' && tplStack.length) {
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop();
        out.push(' '); i += 1;
        scanTemplateChunk();
        continue;
      }
      tplStack[tplStack.length - 1] -= 1;
    }
    out.push(ch);
    if (/[A-Za-z0-9_$]/.test(ch)) {
      prevWord = /[A-Za-z0-9_$]/.test(prevSig) ? prevWord + ch : ch;
      prevSig = ch;
    } else if (!/\s/.test(ch)) {
      prevSig = ch;
      prevWord = '';
    }
    i += 1;
  }
  return out.join('');
}

function isWatchdogAnnotated(rawLines, idx) {
  return WATCHDOG_RE.test(rawLines[idx] ?? '') || (idx > 0 && WATCHDOG_RE.test(rawLines[idx - 1] ?? ''));
}

function parseMockedApis(rawLines, lineIdx) {
  const snippet = rawLines.slice(lineIdx, Math.min(rawLines.length, lineIdx + 4)).join(' ');
  const m = /\bmock\.timers\.enable\s*\(([^)]*)\)/.exec(snippet);
  if (!m) return ALL_MOCKED_APIS;
  const apisMatch = /\bapis\s*:\s*\[([^\]]*)\]/.exec(m[1]);
  if (!apisMatch) return ALL_MOCKED_APIS;
  const apis = new Set();
  for (const item of apisMatch[1].matchAll(/['"]([^'"]+)['"]/g)) apis.add(item[1]);
  return apis;
}

function activeMockedApis(mockStack) {
  const merged = new Set();
  for (const entry of mockStack) {
    for (const api of entry.apis) merged.add(api);
  }
  return merged;
}

function countLineMatches(line, re, skipFnDecl = false, exempted = null) {
  re.lastIndex = 0;
  let count = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    if (skipFnDecl && /\bfunction\s*\*?\s*$/.test(line.slice(0, m.index))) continue;
    if (exempted && exempted(m[0])) continue;
    count += 1;
  }
  return count;
}

/** 扫描单个 JS/MJS 文件的时序违规与裸 fs 违规计数及首行号。 */
export function scanTimingAndFs(rel, source) {
  const rawLines = source.split('\n');
  const codeLines = stripCommentsAndStrings(source).split('\n');
  const isTest = TEST_FILE_RE.test(rel);
  const skipFs = HELPER_EXEMPT_FILES.has(rel);
  let timing = 0;
  let rawFs = 0;
  let firstTimingLine = 0;
  let firstFsLine = 0;
  let depth = 0;
  const mockStack = [];

  for (let i = 0; i < codeLines.length; i += 1) {
    const line = codeLines[i];
    if (isTest) {
      const lineStartDepth = depth;
      const resetMatch = MOCK_TIMERS_RESET_RE.exec(line);
      const enableMatch = MOCK_TIMERS_ENABLE_RE.exec(line);
      let depthAtEnable = lineStartDepth;
      let depthAtReset = lineStartDepth;
      if (enableMatch || resetMatch) {
        let d = lineStartDepth;
        for (let k = 0; k < line.length; k += 1) {
          if (enableMatch && k === enableMatch.index) depthAtEnable = d;
          if (resetMatch && k === resetMatch.index) depthAtReset = d;
          if (line[k] === '{') d += 1;
          else if (line[k] === '}' && d > 0) d -= 1;
        }
      }
      if (resetMatch) {
        while (mockStack.length && mockStack[mockStack.length - 1].depth >= depthAtReset) mockStack.pop();
      }
      if (enableMatch) {
        mockStack.push({ depth: depthAtEnable, apis: parseMockedApis(rawLines, i) });
      }
      if (!isWatchdogAnnotated(rawLines, i)) {
        const mocked = mockStack.length ? activeMockedApis(mockStack) : null;
        const timingExempt = mocked ? (tok) => {
          const name = tok.replace(/\s*\($/, '');
          return mocked.has(name);
        } : null;
        const wallExempt = mocked && mocked.has('Date') ? (tok) => tok.includes('Date.now') && !tok.includes('performance.now') : null;
        const tCount = countLineMatches(line, TIMING_CALL_RE, true, timingExempt) + countLineMatches(line, WALL_CLOCK_RE, false, wallExempt);
        if (tCount > 0) {
          timing += tCount;
          if (!firstTimingLine) firstTimingLine = i + 1;
        }
      }
      for (const ch of line) {
        if (ch === '{') depth += 1;
        else if (ch === '}' && depth > 0) {
          depth -= 1;
          while (mockStack.length && mockStack[mockStack.length - 1].depth > depth) mockStack.pop();
        }
      }
    }
    if (!skipFs) {
      const fCount = countLineMatches(line, RAW_FS_RE, true);
      if (fCount > 0) {
        rawFs += fCount;
        if (!firstFsLine) firstFsLine = i + 1;
      }
    }
  }
  return { timing, rawFs, firstTimingLine, firstFsLine };
}

function loadBaseline(ctx) {
  if (!ctx.exists(BASELINE_FILE)) return { ok: true, files: {} };
  let parsed;
  try { parsed = ctx.readJson(BASELINE_FILE); } catch (err) {
    return { ok: false, error: `无法解析 ${BASELINE_FILE}：${err.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return { ok: false, error: `${BASELINE_FILE} 缺少合法的 files 对象` };
  }
  for (const [rel, entry] of Object.entries(parsed.files)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `${BASELINE_FILE} 中 ${rel} 条目须为对象` };
    }
    for (const [k, v] of Object.entries(entry)) {
      if ((k !== 'timing' && k !== 'rawFs') || !Number.isInteger(v) || v <= 0) {
        return { ok: false, error: `${BASELINE_FILE} 中 ${rel}.${k} 须为正整数（清零项须移出基线）` };
      }
    }
  }
  return { ok: true, files: parsed.files };
}

export default {
  id: 'core.timing-fs-hygiene',
  title: '时序敏感测试与裸 rename/rm 只减不增棘轮门禁',
  run(ctx) {
    const baseline = loadBaseline(ctx);
    if (!baseline.ok) {
      return [{ level: 'error', file: BASELINE_FILE, message: baseline.error, hint: `修正 ${BASELINE_FILE} 格式` }];
    }

    const allFiles = ctx.memo('timing-fs:all-files', () => ctx.walk('.'));
    const actual = new Map();
    for (const rel of allFiles) {
      if (!JS_FILE_RE.test(rel) || isArchive(rel) || SKIP_PREFIXES.some(pre => rel.startsWith(pre))) continue;
      let text;
      try { text = ctx.read(rel); } catch { continue; }
      if (typeof text !== 'string') continue;
      const hit = scanTimingAndFs(rel, text);
      if (hit.timing > 0 || hit.rawFs > 0) actual.set(rel, hit);
    }

    const out = [];
    const seen = new Set([...actual.keys(), ...Object.keys(baseline.files)]).values();
    for (const rel of [...seen].sort()) {
      const hit = actual.get(rel) ?? { timing: 0, rawFs: 0, firstTimingLine: 0, firstFsLine: 0 };
      const base = baseline.files[rel] ?? {};
      for (const [metric, label, line, hint] of [
        ['timing', '裸定时器/墙钟差值', hit.firstTimingLine, '改用 mock.timers / 屏障同步 / 注入时钟，或仅对防挂死看门狗补充 // watchdog: <非断言尺子原因>'],
        ['rawFs', '裸 rename/rm', hit.firstFsLine, '改用 core/foundation/atomic-fs.mjs 的 fsRetryRename/fsRetryRm（或同步版）或 tests/ci/helpers.mjs 的 removeTempDir'],
      ]) {
        const cur = hit[metric];
        const cap = base[metric] ?? 0;
        if (cur > cap) {
          out.push({
            level: 'error',
            file: rel,
            ...(line ? { line } : {}),
            message: cap === 0
              ? `新增${label}违规 ${cur} 处（新文件/已清零项零豁免）`
              : `${label}超过棘轮基线：当前 ${cur} > 基线 ${cap}`,
            hint,
          });
        } else if (cur < cap) {
          out.push({
            level: 'error',
            file: BASELINE_FILE,
            message: `${rel} 的 ${metric} 已降至 ${cur} < 基线 ${cap}，请同步下调基线锁死战果${cur === 0 ? '（清零项须移出）' : ''}`,
            hint: `更新 ${BASELINE_FILE} 中 ${rel}.${metric} 为 ${cur === 0 ? '删除' : cur}`,
          });
        }
      }
    }

    if (!out.length) {
      out.push({
        level: 'info',
        message: `timing-fs 棘轮基线锁定 ${Object.keys(baseline.files).length} 个存量文件，0 新增，0 超标，0 待下调`,
      });
    }
    return out;
  },
};
