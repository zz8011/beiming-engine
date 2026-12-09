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
import { checkAgentVersions, parseSkillFrontmatter } from '../../tools/sync-agent-versions.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CLI_PATH = path.join(REPO_ROOT, 'tools/sync-agent-versions.mjs');
// PR#52 尚未接线、留待后续切片落地的部分：core/api/mcp.mjs 的 v4 serverInfo，以及每个技能目录的 SKILL.md metadata
// 与 trigger-evals.json。实仓基线因此是「恰好这些漂移」而不是上游的零漂移。接线切片落地后须把基线清零，并把实仓
// 用例的退出码 / drifts / triggerEvals 断言翻回上游口径（0 / 空 / 每个技能正负例各 >= 3）。
const PENDING_WIRING_MCP = ['core/api/mcp.mjs#serverInfo[beiming-v4].version'];
const PENDING_WIRING_SKILL_FIELDS = ['metadata.internal', 'metadata.packageVersion', 'metadata.contractVersion', 'metadata.capabilitiesFormat'];
const PUBLIC_SKILL_ROOT = 'skills/';
const INTERNAL_SKILL_ROOT = '.claude/skills/';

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
    "const a = { serverInfo: { name: 'beiming', version: '1.0.0' } };",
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
      { name: 'public-demo', internal: false },
      { name: 'internal-demo', internal: true },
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

test('实仓 --help 退出 0；--check 的漂移恰好等于尚未接线的 PR#52 清单（严格集合相等，多一处少一处都红），版本锚点与公私技能名单正确', () => {
  const help = runTool(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /sync-agent-versions/);

  const res = runTool(['--check', '--json']);
  assert.equal(res.status, 4, `待接线基线下实仓核对应退出 4，实际 ${res.status}；若已是 0 说明接线已落地，须按文件头注释清零基线并翻回上游口径。输出：${res.stdout}${res.stderr}`);
  const env = JSON.parse(res.stdout);
  assert.equal(env.ok, false);
  assert.equal(env.error.code, 'contract.version-drift');
  assert.equal(env.data.anchors.packageVersion, '1.0.0');
  assert.equal(env.data.anchors.contractVersion, 'contract/4.0');
  assert.equal(env.data.anchors.capabilitiesFormat, 'capabilities/1.0');

  // 接线前 metadata.internal 尚未声明（已列入下面的待接线集合），公私名单先按所在根目录划分
  const publicSkills = env.data.skills.filter((s) => s.path.startsWith(PUBLIC_SKILL_ROOT));
  const internalSkills = env.data.skills.filter((s) => s.path.startsWith(INTERNAL_SKILL_ROOT));
  assert.deepEqual(publicSkills.map((s) => s.name), ['beiming-tsl']);
  assert.deepEqual(internalSkills.map((s) => s.name), ['beiming-film', 'beiming-review', 'sound-design']);

  const pending = new Set([
    ...PENDING_WIRING_MCP,
    ...env.data.skills.flatMap((s) => {
      const skillDir = s.path.slice(0, s.path.lastIndexOf('/'));
      return [...PENDING_WIRING_SKILL_FIELDS.map((field) => `${s.path}#${field}`), `${skillDir}/trigger-evals.json#file`];
    }),
  ]);
  const actual = new Set(env.data.drifts.map((d) => `${d.file}#${d.field}`));
  assert.deepEqual([...actual].sort(), [...pending].sort(), '实仓漂移必须恰好是待接线清单：多一处是新漂移，少一处是已接线须更新基线');
  for (const d of env.data.drifts) {
    assert.equal(d.actual, null, `${d.file}#${d.field} 应是尚未接线（缺字段），实际 ${JSON.stringify(d.actual)}`);
    assert.ok(!d.file.includes('\\'), `漂移路径必须一律正斜杠，实际 ${d.file}`);
  }
  // trigger-evals.json 尚未接线，实仓正负例样本为 0；正负例口径由下面两条夹具用例覆盖
  assert.deepEqual(env.data.triggerEvals, []);
  console.log(`SYNC_AGENT_VERSIONS_REAL drifts=${actual.size} pending=${pending.size} skills=${env.data.skills.length}（公开 ${publicSkills.length} / 内部 ${internalSkills.length}） trigger_evals=${env.data.triggerEvals.length}`);
});

test('临时夹具同步时通过；篡改 mcp.mjs 版本时退出 4 并精确定位漂移路径', (t) => {
  const { dir, write } = makeFixtureRepo(t);
  assert.equal(checkAgentVersions(dir).ok, true);

  write('core/api/mcp.mjs', [
    "const a = { serverInfo: { name: 'beiming', version: '1.0.0' } };",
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
