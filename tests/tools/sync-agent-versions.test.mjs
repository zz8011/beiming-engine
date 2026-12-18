// 北冥引擎 · tools/sync-agent-versions.mjs 与技能 public/internal 隔离单元测试。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MANIFESTS, checkAgentVersions, parseSkillFrontmatter } from '../../tools/sync-agent-versions.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI_PATH = path.join(REPO_ROOT, 'tools/sync-agent-versions.mjs');
// 实仓基线是零漂移：每个技能目录的 SKILL.md metadata 与 trigger-evals.json 已全部接线（PR#52 待接线清单已清零）。
// 之后实仓再出现任何漂移都是真实回归，不要往实仓用例里加「待接线」豁免。

function runTool(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8' });
}

function makeFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-sync-versions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };

  write('package.json', JSON.stringify({ name: 'beiming-engine', version: '1.0.0' }, null, 2));
  write('core/api/contract.mjs', "export const CONTRACT_VERSION = 'contract/4.0';\n");
  write('core/api/capabilities.mjs', "export const CAPABILITIES_FORMAT = 'capabilities/1.0';\n");
  write('core/api/mcp.mjs', [
    "const b = { serverInfo: { name: 'beiming-v4', version: '4.0.0' } };",
  ].join('\n'));
  write('core/api/server.mjs', "if (pathname === '/v1/health') return sendJson(res, 200, { ok: true, version: '4.0.0' });\n");
  write('skills/public-demo/SKILL.md', [
    '---',
    'name: public-demo',
    'description: 公开技能夹具描述用于测试版本一致性与隔离校验。',
    'metadata:',
    '  internal: false',
    '  packageVersion: "1.0.0"',
    '  contractVersion: "contract/4.0"',
    '  capabilitiesFormat: "capabilities/1.0"',
    '---',
    '# Public Demo',
  ].join('\n'));
  write('skills/public-demo/trigger-evals.json', JSON.stringify({
    schemaVersion: 1,
    skill: 'public-demo',
    internal: false,
    packageVersion: '1.0.0',
    contractVersion: 'contract/4.0',
    capabilitiesFormat: 'capabilities/1.0',
    cases: [
      { id: 'p1', shouldTrigger: true, prompt: 'run public demo' },
      { id: 'n1', shouldTrigger: false, prompt: 'unrelated task' },
    ],
  }, null, 2));
  write('.claude/skills/internal-demo/SKILL.md', [
    '---',
    'name: internal-demo',
    'description: 在北冥仓库内部使用的技能夹具描述用于隔离校验。',
    'metadata:',
    '  internal: true',
    '  packageVersion: "1.0.0"',
    '  contractVersion: "contract/4.0"',
    '  capabilitiesFormat: "capabilities/1.0"',
    '---',
    '# Internal Demo',
  ].join('\n'));
  write('.claude/skills/internal-demo/trigger-evals.json', JSON.stringify({
    schemaVersion: 1,
    skill: 'internal-demo',
    internal: true,
    packageVersion: '1.0.0',
    contractVersion: 'contract/4.0',
    capabilitiesFormat: 'capabilities/1.0',
    cases: [
      { id: 'p1', shouldTrigger: true, prompt: 'run internal demo' },
      { id: 'n1', shouldTrigger: false, prompt: 'public only task' },
    ],
  }, null, 2));
  write('skills/trigger-evals.json', JSON.stringify({
    schemaVersion: 1,
    packageVersion: '1.0.0',
    contractVersion: 'contract/4.0',
    capabilitiesFormat: 'capabilities/1.0',
    skills: [
      { name: 'public-demo', path: 'skills/public-demo/SKILL.md', internal: false },
      { name: 'internal-demo', path: '.claude/skills/internal-demo/SKILL.md', internal: true },
    ],
  }, null, 2));
  return { dir, write };
}

test('parseSkillFrontmatter 正确解析 metadata.internal 与版本标量', () => {
  const fm = parseSkillFrontmatter([
    '---',
    'name: demo',
    'description: single line description',
    'metadata:',
    '  internal: false',
    '  packageVersion: "1.0.0"',
    '  contractVersion: "contract/4.0"',
    '---',
    'body',
  ].join('\n'));
  assert.equal(fm.name, 'demo');
  assert.equal(fm.metadata.internal, false);
  assert.equal(fm.metadata.packageVersion, '1.0.0');
  assert.equal(fm.metadata.contractVersion, 'contract/4.0');
});

test('实仓 --help 与 --check --json 均退出 0 且验证公私技能分离', () => {
  const help = runTool(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /sync-agent-versions/);

  const res = runTool(['--check', '--json']);
  assert.equal(res.status, 0, `实仓校验失败: ${res.stdout}${res.stderr}`);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, true);
  assert.deepEqual(env.data.drifts, []);
  // 版本号以 package.json 为准：发版会升它，写死成某个版本的话发版提交一推上主干这条就失败
  assert.equal(env.data.anchors.packageVersion, JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
  assert.equal(env.data.anchors.contractVersion, 'contract/4.0');
  assert.equal(env.data.anchors.capabilitiesFormat, 'capabilities/1.0');

  const publicSkills = env.data.skills.filter((s) => s.internal === false);
  const internalSkills = env.data.skills.filter((s) => s.internal === true);
  assert.deepEqual(publicSkills.map((s) => s.name), ['beiming-film', 'beiming-model', 'beiming-tsl']);
  assert.deepEqual(internalSkills.map((s) => s.name), ['beiming-film', 'beiming-review', 'sound-design']);
  assert.equal(env.data.triggerEvals.length, 6);
  for (const te of env.data.triggerEvals) {
    assert.ok(te.positiveCount >= 3 && te.negativeCount >= 3, `${te.path} 正负例不足`);
  }
  console.log(`SYNC_AGENT_VERSIONS_REAL drifts=${env.data.drifts.length} skills=${env.data.skills.length}（公开 ${publicSkills.length} / 内部 ${internalSkills.length}） trigger_evals=${env.data.triggerEvals.length} ${env.data.triggerEvals.map((te) => `${te.path}=${te.positiveCount}正/${te.negativeCount}负`).join(' ')}`);
});

test('临时夹具同步时通过；篡改 mcp.mjs 版本时退出 4 并精确定位漂移路径', (t) => {
  const { dir, write } = makeFixtureRepo(t);
  assert.equal(checkAgentVersions(dir).ok, true);

  write('core/api/mcp.mjs', [
    "const b = { serverInfo: { name: 'beiming-v4', version: '3.9.0' } };",
  ].join('\n'));
  const res = runTool(['--check', '--json', '--root', dir]);
  assert.equal(res.status, 4, `漂移应退出 4，实际 ${res.status}`);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error?.code, 'contract.version-drift');
  assert.ok(env.data.drifts.some((d) => d.file === 'core/api/mcp.mjs' && d.field === 'serverInfo[beiming-v4].version'));
});

test('篡改 SKILL.md internal 标志或 trigger-evals.json 版本时退出 4 并报精确文件', (t) => {
  const { dir, write } = makeFixtureRepo(t);
  write('skills/public-demo/SKILL.md', [
    '---',
    'name: public-demo',
    'description: 篡改公开技能 metadata.internal 与 contractVersion',
    'metadata:',
    '  internal: true',
    '  packageVersion: "1.0.0"',
    '  contractVersion: "contract/3.0"',
    '  capabilitiesFormat: "capabilities/1.0"',
    '---',
  ].join('\n'));
  write('.claude/skills/internal-demo/trigger-evals.json', JSON.stringify({
    schemaVersion: 1,
    skill: 'internal-demo',
    internal: true,
    packageVersion: '1.0.0',
    contractVersion: 'contract/4.0',
    capabilitiesFormat: 'capabilities/0.9',
    cases: [{ id: 'p1', shouldTrigger: true, prompt: 'x' }, { id: 'n1', shouldTrigger: false, prompt: 'y' }],
  }, null, 2));

  const res = runTool(['--check', '--json', '--root', dir]);
  assert.equal(res.status, 4);
  const env = JSON.parse(res.stdout);
  const paths = new Set(env.data.drifts.map((d) => d.file));
  assert.ok(paths.has('skills/public-demo/SKILL.md'));
  assert.ok(paths.has('.claude/skills/internal-demo/trigger-evals.json'));
  assert.ok(env.data.drifts.some((d) => d.file === 'skills/public-demo/SKILL.md' && d.field === 'metadata.internal'), 'metadata.internal 篡改必须被精确报出');
});

test('四家插件清单：版本改错退出 4，--write 从 package.json 同步回来；连接命令须且仅含 beiming 与 beiming-for3d 两条规范入口', (t) => {
  const { dir, write } = makeFixtureRepo(t);
  const connect = { command: 'beiming', args: ['mcp', 'connect'] };
  const for3d = { command: 'beiming', args: ['for3d', 'mcp'] };
  const servers = { beiming: connect, 'beiming-for3d': for3d };
  const portableServers = { beiming: { type: 'stdio', ...connect }, 'beiming-for3d': { type: 'stdio', ...for3d } };
  write('.claude-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: servers }, null, 2));
  write('.claude-plugin/marketplace.json', JSON.stringify({ name: 'beiming', owner: { name: 'x' }, metadata: { version: '1.0.0' }, plugins: [{ name: 'beiming', source: './', version: '1.0.0' }] }, null, 2));
  write('plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0' }, null, 2));
  write('mcp.json', JSON.stringify({ mcpServers: portableServers }, null, 2));
  write('.cursor-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: servers }, null, 2));
  write('gemini-extension.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: servers }, null, 2));
  const codexMarket = (version) => JSON.stringify({ name: 'beiming', plugins: [{ name: 'beiming', source: './', version }] }, null, 2);
  write('.agents/plugins/marketplace.json', codexMarket('1.0.0'));
  assert.equal(checkAgentVersions(dir).ok, true, JSON.stringify(checkAgentVersions(dir).drifts));
  // Codex 市场条目里的版本同样要跟 package.json 走
  write('.agents/plugins/marketplace.json', codexMarket('0.9.0'));
  assert.ok(checkAgentVersions(dir).drifts.some((d) => d.file === '.agents/plugins/marketplace.json' && d.field === 'plugins.0.version'));
  write('.agents/plugins/marketplace.json', codexMarket('1.0.0'));

  write('gemini-extension.json', JSON.stringify({ name: 'beiming', version: '0.9.0', mcpServers: servers }, null, 2));
  write('.claude-plugin/marketplace.json', JSON.stringify({ name: 'beiming', owner: { name: 'x' }, metadata: { version: '1.0.0' }, plugins: [{ name: 'beiming', source: './', version: '0.1.0' }] }, null, 2));
  const bad = runTool(['--check', '--json', '--root', dir]);
  assert.equal(bad.status, 4);
  const drifts = JSON.parse(bad.stdout).data.drifts;
  assert.ok(drifts.some((d) => d.file === 'gemini-extension.json' && d.field === 'version' && d.actual === '0.9.0'));
  assert.ok(drifts.some((d) => d.file === '.claude-plugin/marketplace.json' && d.field === 'plugins.0.version'));

  const fixed = runTool(['--write', '--json', '--root', dir]);
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  assert.deepEqual(JSON.parse(fixed.stdout).data.written.sort(), ['.claude-plugin/marketplace.json', 'gemini-extension.json']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'gemini-extension.json'), 'utf8')).version, '1.0.0');

  for (const wrong of [{ command: 'node', args: ['core/api/cli.mjs', 'mcp', 'connect'] }, { command: 'beiming', args: ['mcp'] }, { ...connect, env: { X: '1' } }]) {
    write('.cursor-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: { beiming: wrong, 'beiming-for3d': for3d } }, null, 2));
    const res = runTool(['--write', '--json', '--root', dir]);
    assert.equal(res.status, 4, JSON.stringify(wrong));
    assert.ok(JSON.parse(res.stdout).data.drifts.some((d) => d.file === '.cursor-plugin/plugin.json' && d.field === 'mcpServers.beiming'));
  }
  // 缺少 beiming-for3d 或多出未登记服务名都必须报漂移
  write('.cursor-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: { beiming: connect } }, null, 2));
  assert.ok(checkAgentVersions(dir).drifts.some((d) => d.file === '.cursor-plugin/plugin.json' && d.field === 'mcpServers.beiming-for3d'), '缺 beiming-for3d 必报');
  write('.cursor-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0', mcpServers: { ...servers, extra: for3d } }, null, 2));
  assert.ok(checkAgentVersions(dir).drifts.some((d) => d.file === '.cursor-plugin/plugin.json' && d.field === 'mcpServers.extra'), '未登记条目名必报');
  write('.cursor-plugin/plugin.json', JSON.stringify({ name: 'beiming', version: '1.0.0' }, null, 2));
  assert.ok(checkAgentVersions(dir).drifts.some((d) => d.file === '.cursor-plugin/plugin.json' && d.field === 'mcpServers'), '没写连接也报');
});

test('实仓的四家清单都在核对范围里；清单里每个叫 version 的字段都有检查守着', () => {
  // 新清单里再出现 version 字段而没登记进 MANIFESTS 的 versions，这里就报：漏登记的版本发版时不会跟着改
  const versionPaths = (node, at = []) => (node && typeof node === 'object'
    ? Object.entries(node).flatMap(([k, v]) => (k === 'version' && typeof v === 'string' ? [[...at, k].join('.')] : versionPaths(v, [...at, k])))
    : []);
  for (const m of MANIFESTS) {
    const found = versionPaths(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, m.file), 'utf8'))).sort();
    assert.deepEqual(found, m.versions.map((keys) => keys.join('.')).sort(), `${m.file}：把漏掉的字段加进 tools/sync-agent-versions.mjs 的 MANIFESTS`);
  }
  const report = checkAgentVersions(REPO_ROOT);
  for (const f of ['.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', 'plugin.json', 'mcp.json', '.agents/plugins/marketplace.json', '.cursor-plugin/plugin.json', 'gemini-extension.json']) {
    assert.ok(report.checkedFiles.includes(f), f);
  }
});

test('--write 把 package.json 的版本同步进公开与内部技能的 packageVersion，只改那一行', (t) => {
  const { dir } = makeFixtureRepo(t);
  const pkg = path.join(dir, 'package.json');
  fs.writeFileSync(pkg, JSON.stringify({ name: 'beiming-engine', version: '1.0.0-alpha.2' }, null, 2));
  const skill = path.join(dir, 'skills/public-demo/SKILL.md');
  const before = fs.readFileSync(skill, 'utf8');
  assert.equal(runTool(['--check', '--root', dir]).status, 4);
  const res = runTool(['--write', '--root', dir]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(skill, 'utf8'), before.replace('packageVersion: "1.0.0"', 'packageVersion: "1.0.0-alpha.2"'));
  assert.equal(runTool(['--check', '--root', dir]).status, 0);
});
