// SPDX-License-Identifier: MIT
// 北冥 · Rust core-render 独立拆仓边界门禁（P4-S1）
// 校验 beiming/sources/core/path/Cargo.toml 的默认构建为纯数据模式、零生产脚本引擎依赖、
// 零仓外相对 path 依赖，并扫描 src/**/*.rs 确保零非测试 .unwrap()。
//   node tools/release/check-core-render-split.mjs [--json]
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_FEATURES = new Set(['script-runtime']);
const FORBIDDEN_PROD_DEPS = new Set(['rquickjs', 'base64', 'web-time']);

function tomlSections(text) {
  const sections = new Map([['', new Map()]]);
  let current = '';
  for (const raw of text.split('\n')) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const sectionMatch = /^\[(.*)\]\s*$/.exec(line);
    if (sectionMatch) {
      current = sectionMatch[1].trim();
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    sections.get(current).set(key, value);
  }
  return sections;
}

function parseValue(value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('"') && value.endsWith('"')) return value.slice(1, -1);
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1);
    if (!inner.trim()) return [];
    return inner.split(',').map(s => parseValue(s.trim())).filter(v => v !== '');
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const obj = {};
    const inner = value.slice(1, -1);
    for (const part of inner.split(',')) {
      const [k, ...rest] = part.split('=');
      if (!k) continue;
      obj[k.trim()] = parseValue(rest.join('=').trim());
    }
    return obj;
  }
  return value;
}

function isProductionDepSection(sectionName) {
  return sectionName === 'dependencies' || /^target\.'.*'\.dependencies$/.test(sectionName);
}

function checkDefaultFeatures(sections) {
  const features = sections.get('features') ?? new Map();
  const rawDefault = features.get('default');
  if (rawDefault === undefined) return { ok: false, detail: '[features] 缺少显式 default = []' };
  const defaults = Array.isArray(parseValue(rawDefault)) ? parseValue(rawDefault) : [rawDefault];
  const bad = defaults.filter(f => DEFAULT_FEATURES.has(f));
  if (bad.length) return { ok: false, detail: `default features 含禁用项：${bad.join(', ')}` };
  return { ok: true, detail: `default = [${defaults.join(', ')}]` };
}

function checkProductionDeps(sections) {
  const bad = [];
  for (const [section, entries] of sections) {
    if (!isProductionDepSection(section)) continue;
    for (const [name, value] of entries) {
      if (FORBIDDEN_PROD_DEPS.has(name)) {
        const obj = typeof value === 'string' ? parseValue(value) : value;
        const optional = obj && typeof obj === 'object' && obj.optional === true;
        if (section === 'dev-dependencies') continue;
        if (optional) continue;
        bad.push(`${section}.${name}`);
      }
    }
  }
  if (bad.length) return { ok: false, detail: `生产依赖含禁用 crate：${bad.join(', ')}` };
  return { ok: true, detail: '生产依赖未含 rquickjs / base64 / web-time' };
}

function checkPathDeps(sections) {
  const bad = [];
  for (const [section, entries] of sections) {
    if (!isProductionDepSection(section) && section !== 'dev-dependencies') continue;
    for (const [name, value] of entries) {
      const obj = typeof value === 'string' ? parseValue(value) : value;
      if (!obj || typeof obj !== 'object') continue;
      const p = obj.path;
      if (typeof p === 'string' && (/\.\./.test(p) || path.isAbsolute(p))) {
        bad.push(`${section}.${name}.path = ${p}`);
      }
    }
  }
  if (bad.length) return { ok: false, detail: `发现仓外/绝对 path 依赖：${bad.join(', ')}` };
  return { ok: true, detail: 'path 依赖均在 crate 内' };
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let k = 0; k < idx; k++) if (text[k] === '\n') line++;
  return line;
}

const RE_ATTR_TEST = /^\s*#\[\s*(?:cfg\s*\(\s*test\s*\)|test)\s*\]/;

function matchAttrTest(text, start) {
  let i = start;
  if (text[i] !== '#') return { ok: false, end: i };
  i++;
  if (text[i] !== '[') return { ok: false, end: i };
  i++;
  let depth = 1;
  while (i < text.length && depth > 0) {
    if (text[i] === '[') depth++;
    else if (text[i] === ']') depth--;
    i++;
  }
  const slice = text.slice(start, i);
  return { ok: RE_ATTR_TEST.test(slice), end: i };
}

function matchRawString(text, start) {
  let i = start;
  if (text[i] !== 'r') return 0;
  let hashes = 0;
  i++;
  while (i < text.length && text[i] === '#') { hashes++; i++; }
  if (i >= text.length || text[i] !== '"') return 0;
  i++; // 跳过 "
  while (i < text.length) {
    if (text[i] === '"') {
      let j = i + 1;
      let closeHashes = 0;
      while (j < text.length && text[j] === '#' && closeHashes < hashes) { closeHashes++; j++; }
      if (closeHashes === hashes) return j - start;
    }
    i++;
  }
  return text.length - start;
}

function lineAt(text, idx) {
  let start = idx;
  while (start > 0 && text[start - 1] !== '\n') start--;
  let end = idx;
  while (end < text.length && text[end] !== '\n') end++;
  return text.slice(start, end);
}

function findUnwraps(srcText) {
  const problems = [];
  const testDepths = new Set(); // 测试作用域所在的大括号深度
  let depth = 0; // 当前大括号深度
  let pendingTestAttr = false; // 刚遇到 #[cfg(test)] / #[test]，等待下一个 {
  let i = 0;
  while (i < srcText.length) {
    const ch = srcText[i];
    const next = srcText[i + 1];

    // 行注释
    if (ch === '/' && next === '/') {
      while (i < srcText.length && srcText[i] !== '\n') i++;
      continue;
    }

    // 块注释（支持嵌套）
    if (ch === '/' && next === '*') {
      let cd = 1;
      i += 2;
      while (i < srcText.length && cd > 0) {
        if (srcText[i] === '/' && srcText[i + 1] === '*') { cd++; i += 2; }
        else if (srcText[i] === '*' && srcText[i + 1] === '/') { cd--; i += 2; }
        else i++;
      }
      continue;
    }

    // 字符串字面量
    if (ch === '"') {
      i++;
      while (i < srcText.length) {
        if (srcText[i] === '\\') { i += 2; continue; }
        if (srcText[i] === '"') { i++; break; }
        i++;
      }
      continue;
    }

    // raw string r#"..."#
    if (ch === 'r') {
      const rawLen = matchRawString(srcText, i);
      if (rawLen > 0) { i += rawLen; continue; }
    }

    // 字符字面量 / lifetime（如 &'static）
    if (ch === "'") {
      const start = i;
      i++;
      if (i < srcText.length && srcText[i] === '\\') {
        // 转义字符字面量：跳过转义体直到闭合 '
        i++;
        while (i < srcText.length && srcText[i] !== "'") i++;
        if (i < srcText.length) i++;
      } else {
        // 寻找下一个单引号；若在同一行内闭合则视为字符字面量，否则是 lifetime/label
        let j = i;
        while (j < srcText.length && srcText[j] !== "'" && srcText[j] !== '\n') j++;
        if (j < srcText.length && srcText[j] === "'") {
          i = j + 1;
        } else {
          // lifetime/label：只消耗开头的单引号，后续标识符由主循环正常遍历
          i = start + 1;
        }
      }
      continue;
    }

    // 属性 #[cfg(test)] / #[test]
    if (ch === '#') {
      const attr = matchAttrTest(srcText, i);
      if (attr.ok) {
        pendingTestAttr = true;
        i = attr.end;
        continue;
      }
    }

    // 分号清除待处理测试属性
    if (ch === ';') {
      pendingTestAttr = false;
      i++;
      continue;
    }

    // 大括号：先入栈/检查栈顶，再弹栈
    if (ch === '{') {
      depth++;
      if (pendingTestAttr) {
        testDepths.add(depth);
        pendingTestAttr = false;
      }
      i++;
      continue;
    }

    if (ch === '}') {
      testDepths.delete(depth);
      depth--;
      i++;
      continue;
    }

    // 精准命中 .unwrap( token
    if (ch === '.' && srcText.slice(i, i + 7) === '.unwrap' && srcText[i - 1] !== '.') {
      let j = i + 7;
      while (j < srcText.length && /\s/.test(srcText[j])) j++;
      if (srcText[j] === '(') {
        if (testDepths.size === 0) {
          const line = lineNumberAt(srcText, i);
          problems.push({ line, snippet: lineAt(srcText, i).trim() });
        }
        i = j + 1;
        continue;
      }
    }

    i++;
  }
  return problems;
}

function checkSourceUnwraps(srcDir) {
  if (!fs.existsSync(srcDir)) return { ok: false, detail: `src 目录不存在：${srcDir}` };
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && entry.name.endsWith('.rs')) files.push(p);
    }
  }
  walk(srcDir);
  const problems = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(srcDir, file);
    for (const u of findUnwraps(text)) problems.push(`${rel}:${u.line}: ${u.snippet}`);
  }
  if (problems.length) return { ok: false, detail: `非测试 .unwrap()：${problems.join(', ')}` };
  return { ok: true, detail: `扫描 ${files.length} 个 .rs 源文件，无非测试 .unwrap()` };
}

export function checkCoreRenderSplit(cargoPath, srcDir) {
  const errors = [];
  const checks = {};
  if (!fs.existsSync(cargoPath)) errors.push(`Cargo.toml 不存在：${cargoPath}`);
  const sections = tomlSections(fs.readFileSync(cargoPath, 'utf8'));

  checks.defaultFeatures = checkDefaultFeatures(sections);
  checks.productionDeps = checkProductionDeps(sections);
  checks.pathDeps = checkPathDeps(sections);
  checks.unwraps = checkSourceUnwraps(srcDir);

  for (const [name, result] of Object.entries(checks)) {
    if (!result.ok) errors.push(`${name}: ${result.detail}`);
  }

  return {
    ok: errors.length === 0,
    cratePath: cargoPath,
    srcDir,
    checks,
    errors,
  };
}

function main() {
  const json = process.argv.includes('--json');
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const cargoPath = path.join(repo, 'beiming', 'sources', 'core', 'path', 'Cargo.toml');
  const srcDir = path.join(path.dirname(cargoPath), 'src');
  const result = checkCoreRenderSplit(cargoPath, srcDir);
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    for (const error of result.errors) process.stdout.write(`FAIL  ${error}\n`);
    for (const [name, r] of Object.entries(result.checks)) {
      if (r.ok) process.stdout.write(`OK    ${name}: ${r.detail}\n`);
    }
    process.stdout.write(result.ok ? 'core-render 拆仓边界检查通过。\n' : 'core-render 拆仓边界检查未通过。\n');
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
