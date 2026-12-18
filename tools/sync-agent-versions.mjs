#!/usr/bin/env node
// 北冥引擎 · Agent 版本与技能元信息一致性校验工具（零外部依赖）。
// 核对 package.json、core/api/{contract,capabilities,mcp,server}.mjs、skills/**、.claude/skills/**、
// trigger-evals.json 与 evals/mcp/tool-safety-cases.json 的版本锚点及 public/internal 隔离边界，
// 以及四家 agent 工具的插件清单（MANIFESTS）：版本号等于 package.json，MCP 连接须且仅含 beiming mcp connect 与 beiming for3d mcp。
//   node tools/sync-agent-versions.mjs --check          仅核对，漂移时退出 4
//   node tools/sync-agent-versions.mjs --check --json   以 docs/CLI.md 信封格式输出核对结果
//   node tools/sync-agent-versions.mjs --write          把 package.json 的版本写进技能 packageVersion 与四家清单，再核对
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError, EXIT, defineCommand, isMain, runCli } from '../core/foundation/cli.mjs';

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

/**
 * 四家 agent 工具的插件 / 扩展清单（仓库根即插件根）。versions：要等于 package.json version 的字段路径；
 * mcp：清单里的 mcpServers 须且仅含 beiming（beiming mcp connect）与 beiming-for3d（beiming for3d mcp）。文件不在就不查（夹具小仓库）；删掉清单由 agent.instruction-files 白名单报。
 */
export const MANIFESTS = Object.freeze([
  { file: '.claude-plugin/plugin.json', versions: [['version']], mcp: true },
  { file: '.claude-plugin/marketplace.json', versions: [['metadata', 'version'], ['plugins', 0, 'version']] },
  { file: 'plugin.json', versions: [['version']] },
  { file: 'mcp.json', versions: [], mcp: true },
  { file: '.agents/plugins/marketplace.json', versions: [['plugins', 0, 'version']] },
  { file: '.cursor-plugin/plugin.json', versions: [['version']], mcp: true },
  { file: 'gemini-extension.json', versions: [['version']], mcp: true },
]);
export const CONNECT = Object.freeze({ command: 'beiming', args: Object.freeze(['mcp', 'connect']) });
export const FOR3D_CONNECT = Object.freeze({ command: 'beiming', args: Object.freeze(['for3d', 'mcp']) });
export const ALLOWED_MCP_SERVERS = Object.freeze({
  beiming: CONNECT,
  'beiming-for3d': FOR3D_CONNECT,
});

const getAt = (obj, keys) => keys.reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** 一个 MCP 连接是不是规范入口（默认校验 beiming mcp connect；传 name 时按 ALLOWED_MCP_SERVERS[name] 校验，可移植格式另带 type: stdio）。 */
export function isConnectEntry(entry, name = 'beiming') {
  const expected = ALLOWED_MCP_SERVERS[name];
  if (!expected || !entry || typeof entry !== 'object') return false;
  const extra = Object.keys(entry).filter(k => !['command', 'args', 'type'].includes(k));
  return entry.command === expected.command && JSON.stringify(entry.args) === JSON.stringify(expected.args)
    && (entry.type === undefined || entry.type === 'stdio') && extra.length === 0;
}

function checkManifests(root, packageVersion, drifts, checkedFiles) {
  for (const m of MANIFESTS) {
    const doc = readJsonIfExists(root, m.file, drifts);
    if (doc === null) continue;
    checkedFiles.push(m.file);
    if (packageVersion) for (const keys of m.versions) checkEqual(drifts, m.file, keys.join('.'), packageVersion, getAt(doc, keys), '插件清单版本与 package.json 漂移（node tools/sync-agent-versions.mjs --write 同步）');
    if (!m.mcp) continue;
    const rawServers = doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers) ? doc.mcpServers : null;
    const servers = rawServers ? Object.entries(rawServers) : [];
    if (!servers.length) {
      drifts.push({ file: m.file, field: 'mcpServers', expected: 'beiming + beiming-for3d', actual: null, reason: '插件清单没有 MCP 连接' });
      continue;
    }
    for (const [reqName, reqEntry] of Object.entries(ALLOWED_MCP_SERVERS)) {
      if (!Object.hasOwn(rawServers, reqName)) {
        drifts.push({
          file: m.file,
          field: `mcpServers.${reqName}`,
          expected: `${reqEntry.command} ${reqEntry.args.join(' ')}`,
          actual: null,
          reason: `插件清单缺少必需的 MCP 连接 ${reqName}（${reqEntry.command} ${reqEntry.args.join(' ')}）`,
        });
      }
    }
    for (const [name, entry] of servers) {
      const expected = ALLOWED_MCP_SERVERS[name];
      if (!expected) {
        drifts.push({ file: m.file, field: `mcpServers.${name}`, expected: Object.keys(ALLOWED_MCP_SERVERS).join(' / '), actual: entry ?? null, reason: '插件清单只许声明 beiming 与 beiming-for3d 两条规范 MCP 连接' });
      } else if (!isConnectEntry(entry, name)) {
        drifts.push({ file: m.file, field: `mcpServers.${name}`, expected: `${expected.command} ${expected.args.join(' ')}`, actual: entry ?? null, reason: `插件清单的 ${name} 连接只许是 ${expected.command} ${expected.args.join(' ')}` });
      }
    }
  }
}

/** 把 package.json 的版本写进四家清单里登记的版本字段；返回改了的文件。 */
export function writeManifestVersions(root = DEFAULT_ROOT) {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const changed = [];
  for (const m of MANIFESTS) {
    const abs = path.join(root, m.file);
    if (!m.versions.length || !fs.existsSync(abs)) continue;
    const doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
    let dirty = false;
    for (const keys of m.versions) {
      const parent = getAt(doc, keys.slice(0, -1));
      if (parent && typeof parent === 'object' && parent[keys.at(-1)] !== version) { parent[keys.at(-1)] = version; dirty = true; }
    }
    if (dirty) { fs.writeFileSync(abs, `${JSON.stringify(doc, null, 2)}\n`); changed.push(m.file); }
  }
  // 技能头信息与触发评测里的 packageVersion（公开 skills/ 与内部 .claude/skills/）：只换那一行，别的格式不动
  const skillFiles = ['skills', '.claude/skills'].flatMap((base) => listSkillDirs(root, base).flatMap((d) => [`${d.rel}/SKILL.md`, `${d.rel}/trigger-evals.json`]));
  for (const rel of [...skillFiles, 'skills/trigger-evals.json']) {
    const text = readTextIfExists(root, rel);
    if (text === null) continue;
    const next = rel.endsWith('.md')
      ? text.replace(/^(\s+packageVersion:\s*)"[^"\n]*"/m, `$1"${version}"`)
      : text.replace(/("packageVersion":\s*)"[^"\n]*"/, `$1"${version}"`);
    if (next !== text) { fs.writeFileSync(path.join(root, rel), next); changed.push(rel); }
  }
  return changed;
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
    const v4McpVer = mcpSrc.match(/serverInfo:\s*\{\s*name:\s*['"]beiming-v4['"]\s*,\s*version:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    if (v4ServerVersion) checkEqual(drifts, 'core/api/mcp.mjs', 'serverInfo[beiming-v4].version', v4ServerVersion, v4McpVer, 'v4 MCP 服务器版本与 CONTRACT_VERSION 漂移');
  }

  const serverSrc = readTextIfExists(root, 'core/api/server.mjs');
  if (serverSrc !== null) {
    checkedFiles.push('core/api/server.mjs');
    const healthVer = serverSrc.match(/\/v1\/health['"][^\n]*version:\s*['"]([^'"]+)['"]/)?.[1] ?? null;
    if (v4ServerVersion) checkEqual(drifts, 'core/api/server.mjs', '/v1/health.version', v4ServerVersion, healthVer, 'HTTP /v1/health 版本与 CONTRACT_VERSION 漂移');
  }

  checkManifests(root, packageVersion, drifts, checkedFiles);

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
    // 按路径对：公开 skills/beiming-film 与内部 .claude/skills/beiming-film 同名
    const declared = new Map((Array.isArray(rootEval.skills) ? rootEval.skills : []).map((s) => [s.path, s]));
    for (const sk of skills) {
      const row = declared.get(sk.path);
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
  summary: '核对 package.json、core/api 契约/能力/MCP 入口、skills/evals 元数据与四家插件清单的版本一致性与公私技能隔离',
  usage: ['node tools/sync-agent-versions.mjs [--check | --write] [--root <dir>]'],
  description: [
    '--check：只读核对全部版本锚点与技能 metadata.internal 隔离；存在任何漂移时退出 4（contract.version-drift）并输出漂移明细。',
    '--write：先把 package.json 的 version 写进四家插件清单（.claude-plugin/、plugin.json、.agents/plugins/、.cursor-plugin/、gemini-extension.json）与技能的 packageVersion（skills/、.claude/skills/），再照 --check 核对。',
    '插件清单的 MCP 连接须且仅含 beiming（beiming mcp connect）与 beiming-for3d（beiming for3d mcp），别的写法算漂移（--write 不改它，要手改）。',
    '--root <dir>：指定核对的仓库或夹具根目录（默认本仓库根目录）。',
  ],
  options: {
    check: { type: 'boolean', describe: '只读核对模式：存在漂移时以退出码 4 阻断' },
    write: { type: 'boolean', describe: '把 package.json 的版本写进插件清单与技能的 packageVersion 后再核对' },
    root: { type: 'string', arg: '<dir>', describe: '指定待校验根目录（默认当前仓库）' },
  },
  exitCodes: { 0: '全部版本与隔离边界同步', 2: '用法错误', 4: '发现版本或隔离边界漂移（contract.version-drift）' },
  examples: [
    'node tools/sync-agent-versions.mjs --check',
    'node tools/sync-agent-versions.mjs --check --json',
    'node tools/sync-agent-versions.mjs --write',
  ],
  run(ctx) {
    const targetRoot = ctx.opts.root ? path.resolve(ctx.opts.root) : DEFAULT_ROOT;
    if (ctx.opts.check && ctx.opts.write) throw new CliError('usage.conflict', '--check 与 --write 只能选一个', { hint: '只核对用 --check；同步版本用 --write' });
    const written = ctx.opts.write ? writeManifestVersions(targetRoot) : [];
    if (written.length && !ctx.opts.json) ctx.out(`已同步版本：${written.join('、')}`);
    const report = { ...checkAgentVersions(targetRoot), written };
    if (!report.ok) {
      const summary = report.drifts.map((d) => `${d.file}#${d.field}: expected=${JSON.stringify(d.expected)} actual=${JSON.stringify(d.actual)}`).join('; ');
      throw new CliError('contract.version-drift', `检测到 ${report.drifts.length} 处版本或元信息漂移：${summary}`, {
        exitCode: EXIT.CONTRACT,
        hint: '插件清单与技能的版本用 node tools/sync-agent-versions.mjs --write 同步；其余按明细手改漂移文件后重跑 --check',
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
