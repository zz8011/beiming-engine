#!/usr/bin/env node
// 北冥引擎 · Agent 版本与技能元信息一致性校验工具（零外部依赖）。
// 核对 package.json、core/api/{contract,capabilities,mcp,server}.mjs、skills/**、.claude/skills/**、
// trigger-evals.json 与 evals/mcp/tool-safety-cases.json 的版本锚点及 public/internal 隔离边界。
//   node tools/sync-agent-versions.mjs --check          仅核对，漂移时退出 4
//   node tools/sync-agent-versions.mjs --check --json   以 docs/CLI.md 信封格式输出核对结果
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, defineCommand, isMain, runCli } from './lib/cli.mjs';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function stripQuotes(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return stripQuotes(s);
}

/** 轻量无依赖解析 SKILL.md YAML frontmatter（支持顶层标量与一层 metadata 嵌套块）。 */
export function parseSkillFrontmatter(text) {
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  const match = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const out = { metadata: {} };
  let inMetadata = false;
  for (const rawLine of match[1].split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    if (/^\s+/.test(rawLine)) {
      if (inMetadata) {
        const sub = rawLine.match(/^\s+([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
        if (sub) out.metadata[sub[1]] = parseScalar(sub[2]);
      }
      continue;
    }
    inMetadata = false;
    const top = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!top) continue;
    const key = top[1];
    const val = top[2].trim();
    if (key === 'metadata' && !val) {
      inMetadata = true;
    } else if (key === 'metadata' && val.startsWith('{') && val.endsWith('}')) {
      try {
        const parsed = JSON.parse(val);
        if (parsed && typeof parsed === 'object') Object.assign(out.metadata, parsed);
      } catch (err) {
        void err;
      }
    } else {
      out[key] = parseScalar(val);
    }
  }
  return out;
}

function readTextIfExists(root, rel) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return null;
  return fs.readFileSync(abs, 'utf8');
}

function readJsonIfExists(root, rel, drifts) {
  const text = readTextIfExists(root, rel);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    drifts.push({ file: rel, field: '$', expected: 'valid JSON', actual: err.message, reason: 'JSON 解析失败' });
    return null;
  }
}

function listSkillDirs(root, baseRel) {
  const abs = path.join(root, baseRel);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => ({ name: d.name, rel: `${baseRel}/${d.name}` }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function deriveV4Semver(contractVersion) {
  const m = /^contract\/(\d+)\.(\d+)$/.exec(String(contractVersion ?? ''));
  return m ? `${m[1]}.${m[2]}.0` : null;
}

function checkEqual(drifts, file, field, expected, actual, reason) {
  if (actual !== expected) drifts.push({ file, field, expected, actual: actual ?? null, reason });
}

/**
 * 核对仓库（或夹具根目录）内所有核心协议、MCP/HTTP 入口、技能元数据与 trigger-evals 的版本一致性。
 */
export function checkAgentVersions(root = DEFAULT_ROOT) {
  const drifts = [];
  const checkedFiles = [];

  const pkg = readJsonIfExists(root, 'package.json', drifts);
  checkedFiles.push('package.json');
  const packageVersion = typeof pkg?.version === 'string' ? pkg.version.trim() : null;
  if (!packageVersion) {
    drifts.push({ file: 'package.json', field: 'version', expected: 'non-empty semver', actual: packageVersion, reason: '缺少 package.json version' });
  }

  const contractSrc = readTextIfExists(root, 'core/api/contract.mjs');
  checkedFiles.push('core/api/contract.mjs');
  const contractVersion = contractSrc?.match(/export\s+const\s+CONTRACT_VERSION\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? null;
  const v4ServerVersion = deriveV4Semver(contractVersion);
  if (!contractVersion || !v4ServerVersion) {
    drifts.push({ file: 'core/api/contract.mjs', field: 'CONTRACT_VERSION', expected: 'contract/<major>.<minor>', actual: contractVersion, reason: '未找到合法 CONTRACT_VERSION 常量' });
  }

  const capsSrc = readTextIfExists(root, 'core/api/capabilities.mjs');
  checkedFiles.push('core/api/capabilities.mjs');
  const capabilitiesFormat = capsSrc?.match(/export\s+const\s+CAPABILITIES_FORMAT\s*=\s*['"]([^'"]+)['"]/)?.[1] ?? null;
  if (!capabilitiesFormat) {
    drifts.push({ file: 'core/api/capabilities.mjs', field: 'CAPABILITIES_FORMAT', expected: 'capabilities/<major>.<minor>', actual: capabilitiesFormat, reason: '未找到 CAPABILITIES_FORMAT 常量' });
  }

  const mcpSrc = readTextIfExists(root, 'core/api/mcp.mjs');
  checkedFiles.push('core/api/mcp.mjs');
  if (mcpSrc === null) {
    drifts.push({ file: 'core/api/mcp.mjs', field: 'file', expected: 'present', actual: null, reason: '缺少 core/api/mcp.mjs' });
  } else {
    const legacyMcpVer = mcpSrc.match(/serverInfo:\s*\{\s*name:\s*['"]beiming['"]\s*,\s*version:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    const v4McpVer = mcpSrc.match(/serverInfo:\s*\{\s*name:\s*['"]beiming-v4['"]\s*,\s*version:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    if (packageVersion) checkEqual(drifts, 'core/api/mcp.mjs', 'serverInfo[beiming].version', packageVersion, legacyMcpVer, '兼容 MCP 服务器版本与 package.json 漂移');
    if (v4ServerVersion) checkEqual(drifts, 'core/api/mcp.mjs', 'serverInfo[beiming-v4].version', v4ServerVersion, v4McpVer, 'v4 MCP 服务器版本与 CONTRACT_VERSION 漂移');
  }

  const serverSrc = readTextIfExists(root, 'core/api/server.mjs');
  if (serverSrc !== null) {
    checkedFiles.push('core/api/server.mjs');
    const healthVer = serverSrc.match(/\/v1\/health['"][^\n]*version:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    if (v4ServerVersion) checkEqual(drifts, 'core/api/server.mjs', '/v1/health.version', v4ServerVersion, healthVer, 'HTTP /v1/health 版本与 CONTRACT_VERSION 漂移');
  }

  const skills = [];
  const triggerEvals = [];
  const skillRoots = [
    { baseRel: 'skills', expectedInternal: false },
    { baseRel: '.claude/skills', expectedInternal: true },
  ];

  for (const { baseRel, expectedInternal } of skillRoots) {
    for (const dir of listSkillDirs(root, baseRel)) {
      const skillRel = `${dir.rel}/SKILL.md`;
      const text = readTextIfExists(root, skillRel);
      checkedFiles.push(skillRel);
      if (text === null) {
        drifts.push({ file: skillRel, field: 'file', expected: 'present', actual: null, reason: '技能目录缺少 SKILL.md' });
        continue;
      }
      const fm = parseSkillFrontmatter(text);
      if (!fm) {
        drifts.push({ file: skillRel, field: 'frontmatter', expected: 'YAML frontmatter', actual: null, reason: '缺少 YAML 头' });
        continue;
      }
      const meta = fm.metadata ?? {};
      checkEqual(drifts, skillRel, 'name', dir.name, fm.name, 'SKILL.md name 与目录名不一致');
      checkEqual(drifts, skillRel, 'metadata.internal', expectedInternal, meta.internal, expectedInternal ? '内部 .claude/skills 必须声明 metadata.internal=true' : '公开 skills/ 必须声明 metadata.internal=false');
      if (packageVersion) checkEqual(drifts, skillRel, 'metadata.packageVersion', packageVersion, meta.packageVersion, '技能 metadata.packageVersion 与 package.json 漂移');
      if (contractVersion) checkEqual(drifts, skillRel, 'metadata.contractVersion', contractVersion, meta.contractVersion, '技能 metadata.contractVersion 与 CONTRACT_VERSION 漂移');
      if (capabilitiesFormat) checkEqual(drifts, skillRel, 'metadata.capabilitiesFormat', capabilitiesFormat, meta.capabilitiesFormat, '技能 metadata.capabilitiesFormat 与 CAPABILITIES_FORMAT 漂移');
      skills.push({ path: skillRel, name: dir.name, internal: meta.internal, packageVersion: meta.packageVersion ?? null, contractVersion: meta.contractVersion ?? null, capabilitiesFormat: meta.capabilitiesFormat ?? null });

      const evalRel = `${dir.rel}/trigger-evals.json`;
      const evalDoc = readJsonIfExists(root, evalRel, drifts);
      if (evalDoc === null) {
        drifts.push({ file: evalRel, field: 'file', expected: 'present', actual: null, reason: '技能目录缺少 trigger-evals.json' });
      } else {
        checkedFiles.push(evalRel);
        checkEqual(drifts, evalRel, 'schemaVersion', 1, evalDoc.schemaVersion, 'trigger-evals.json schemaVersion 必须为 1');
        checkEqual(drifts, evalRel, 'skill', dir.name, evalDoc.skill, 'trigger-evals.json skill 名与目录名不一致');
        checkEqual(drifts, evalRel, 'internal', expectedInternal, evalDoc.internal, 'trigger-evals.json internal 与 SKILL.md 隔离属性漂移');
        if (packageVersion) checkEqual(drifts, evalRel, 'packageVersion', packageVersion, evalDoc.packageVersion, 'trigger-evals.json packageVersion 漂移');
        if (contractVersion) checkEqual(drifts, evalRel, 'contractVersion', contractVersion, evalDoc.contractVersion, 'trigger-evals.json contractVersion 漂移');
        if (capabilitiesFormat) checkEqual(drifts, evalRel, 'capabilitiesFormat', capabilitiesFormat, evalDoc.capabilitiesFormat, 'trigger-evals.json capabilitiesFormat 漂移');
        const cases = Array.isArray(evalDoc.cases) ? evalDoc.cases : [];
        const positiveCount = cases.filter((c) => c?.shouldTrigger === true).length;
        const negativeCount = cases.filter((c) => c?.shouldTrigger === false).length;
        if (positiveCount === 0 || negativeCount === 0) {
          drifts.push({ file: evalRel, field: 'cases', expected: 'positive >= 1 && negative >= 1', actual: `pos=${positiveCount},neg=${negativeCount}`, reason: 'trigger-evals.json 必须同时包含正例与负例' });
        }
        triggerEvals.push({ path: evalRel, skill: dir.name, internal: evalDoc.internal, positiveCount, negativeCount });
      }
    }
  }

  const rootEvalRel = 'skills/trigger-evals.json';
  const rootEval = readJsonIfExists(root, rootEvalRel, drifts);
  if (rootEval !== null) {
    checkedFiles.push(rootEvalRel);
    checkEqual(drifts, rootEvalRel, 'schemaVersion', 1, rootEval.schemaVersion, 'skills/trigger-evals.json schemaVersion 必须为 1');
    if (packageVersion) checkEqual(drifts, rootEvalRel, 'packageVersion', packageVersion, rootEval.packageVersion, 'skills/trigger-evals.json packageVersion 漂移');
    if (contractVersion) checkEqual(drifts, rootEvalRel, 'contractVersion', contractVersion, rootEval.contractVersion, 'skills/trigger-evals.json contractVersion 漂移');
    if (capabilitiesFormat) checkEqual(drifts, rootEvalRel, 'capabilitiesFormat', capabilitiesFormat, rootEval.capabilitiesFormat, 'skills/trigger-evals.json capabilitiesFormat 漂移');
    const declared = new Map((Array.isArray(rootEval.skills) ? rootEval.skills : []).map((s) => [s.name, s]));
    for (const sk of skills) {
      const row = declared.get(sk.name);
      if (!row) drifts.push({ file: rootEvalRel, field: `skills.${sk.name}`, expected: 'registered', actual: null, reason: `未登记技能 ${sk.name}` });
      else checkEqual(drifts, rootEvalRel, `skills.${sk.name}.internal`, sk.internal, row.internal, `跨技能总表 internal 与 ${sk.path} 不一致`);
    }
  }

  const safetyRel = 'evals/mcp/tool-safety-cases.json';
  const safetyDoc = readJsonIfExists(root, safetyRel, drifts);
  if (safetyDoc !== null) {
    checkedFiles.push(safetyRel);
    if (contractVersion) checkEqual(drifts, safetyRel, 'contractVersion', contractVersion, safetyDoc.contractVersion, 'tool-safety-cases.json contractVersion 漂移');
    if (capabilitiesFormat) checkEqual(drifts, safetyRel, 'capabilitiesFormat', capabilitiesFormat, safetyDoc.capabilitiesFormat, 'tool-safety-cases.json capabilitiesFormat 漂移');
  }

  return {
    ok: drifts.length === 0,
    anchors: { packageVersion, contractVersion, v4ServerVersion, capabilitiesFormat },
    checkedFiles,
    skills,
    triggerEvals,
    drifts,
  };
}

export const command = defineCommand({
  name: 'sync-agent-versions',
  summary: '核对 package.json、core/api 契约/能力/MCP 入口与 skills/evals 元数据的版本一致性与公私技能隔离',
  usage: ['node tools/sync-agent-versions.mjs [--check] [--root <dir>]'],
  description: [
    '--check：只读核对全部版本锚点与技能 metadata.internal 隔离；存在任何漂移时退出 4（contract.version-drift）并输出漂移明细。',
    '--root <dir>：指定核对的仓库或夹具根目录（默认本仓库根目录）。',
  ],
  options: {
    check: { type: 'boolean', describe: '只读核对模式：存在漂移时以退出码 4 阻断' },
    root: { type: 'string', arg: '<dir>', describe: '指定待校验根目录（默认当前仓库）' },
  },
  exitCodes: { 0: '全部版本与隔离边界同步', 2: '用法错误', 4: '发现版本或隔离边界漂移（contract.version-drift）' },
  examples: [
    'node tools/sync-agent-versions.mjs --check',
    'node tools/sync-agent-versions.mjs --check --json',
  ],
  run(ctx) {
    const targetRoot = ctx.opts.root ? path.resolve(ctx.opts.root) : DEFAULT_ROOT;
    const report = checkAgentVersions(targetRoot);
    if (!report.ok) {
      const summary = report.drifts.map((d) => `${d.file}#${d.field}: expected=${JSON.stringify(d.expected)} actual=${JSON.stringify(d.actual)}`).join('; ');
      throw new CliError('contract.version-drift', `检测到 ${report.drifts.length} 处版本或元信息漂移：${summary}`, {
        exitCode: EXIT.CONTRACT,
        hint: '同步更新漂移文件中的版本锚点或 metadata.internal 后重跑 node tools/sync-agent-versions.mjs --check',
        data: report,
      });
    }
    if (!ctx.opts.json) {
      ctx.out(`OK sync-agent-versions: ${report.checkedFiles.length} 文件同步（pkg=${report.anchors.packageVersion}, contract=${report.anchors.contractVersion}, caps=${report.anchors.capabilitiesFormat}, skills=${report.skills.length}）`);
    }
    return { data: report };
  },
});

if (isMain(import.meta.url)) runCli(command);
