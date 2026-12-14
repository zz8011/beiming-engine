// 北冥仓库 · agent.readonly-commands 规则测试（node --test tests/agent-layer/readonly-commands.test.mjs）
// 测什么：只读区（.claude/、.githooks/）里写着 npm run <脚本>、package.json 里却没有这条脚本时报错并说明怎么改；
//         脚本在就通过；只读区以外的文件不归这条规则管。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-readonly-commands-'));
const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
test.after(cleanup);
process.once('exit', cleanup);

function repo(files) {
  const dir = fs.mkdtempSync(path.join(TMP, 'fx-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const git = args => assert.equal(spawnSync('git', args, { cwd: dir, windowsHide: true }).status, 0);
  git(['init', '-q']);
  git(['add', '-A']);
  return dir;
}
const check = dir => {
  const r = spawnSync(process.execPath, [CLI, '--only', 'agent.readonly-commands', '--root', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: r.status, findings: JSON.parse(r.stdout).data.findings.filter(f => f.level === 'error') };
};

test('只读区写着的 npm 脚本不在 package.json 里就报错；脚本在就通过', () => {
  const files = {
    'package.json': JSON.stringify({ scripts: { setup: 'x', new: 'y' } }),
    '.claude/skills/demo/SKILL.md': '先 `npm run new -- c demo`，再 `npm run film -- build films/demo`。\n省掉 npm run 的也查：`audio:music -- build films/demo`；`git checkout -- a.txt` 不是脚本。\n',
    '.claude/hooks/lib/decide.mjs': "const next = '用 npm run setup 建环境';\n",
    '.githooks/pre-commit': '#!/bin/sh\necho "先跑 npm run setup"\n',
    'docs/guide.md': '只读区以外：`npm run gone` 归 core.doc-commands 管。\n',
  };
  const bad = check(repo(files));
  assert.equal(bad.status, 4);
  assert.deepEqual(bad.findings.map(f => [f.file, f.line, f.excerpt]), [['.claude/skills/demo/SKILL.md', 1, 'npm run film'], ['.claude/skills/demo/SKILL.md', 2, 'audio:music --']]);
  assert.match(bad.findings[0].message, /package\.json 里没有这条脚本/);
  assert.match(bad.findings[0].hint ?? '', /留在 package\.json 里/);

  files['package.json'] = JSON.stringify({ scripts: { setup: 'x', new: 'y', film: 'z', 'audio:music': 'm' } });
  assert.deepEqual(check(repo(files)), { status: 0, findings: [] });
});
