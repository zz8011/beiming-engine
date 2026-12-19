// 北冥仓库 · agent.mcp-entries 规则测试（node --test tests/agent-layer/mcp-entries.test.mjs）
// 测什么：名单外的文件一出现起 MCP 服务的代码（分派 tools/list、调 runStdioMcp / runMcpConnect）就报错并指向 beiming mcp connect；
//         名单内的文件、测试里的替身、注释里的提及不算；经命令行 --only 接线时退出码 4 / 0。夹具是系统临时目录里的一次性 git 仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-mcp-entries-'));
const cleanup = () => fs.rmSync(TMP, { recursive: true, force: true });
test.after(cleanup);
process.once('exit', cleanup);

function repo(files) {
  const dir = fs.mkdtempSync(path.join(TMP, 'fx-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir, windowsHide: true }).status, 0);
  return dir;
}
const check = dir => {
  const r = spawnSync(process.execPath, [CLI, '--only', 'agent.mcp-entries', '--root', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: r.status, findings: JSON.parse(r.stdout).data.findings.filter(f => f.level === 'error') };
};

test('名单外新加起服务的代码报错并指向 beiming mcp connect；撤掉后通过', () => {
  const dir = repo({
    'packages/for3d/bin/beiming-for3d-mcp.mjs': "if (method === 'tools/list') return list();\n",
    'tests/fake.test.mjs': "if (msg.method === 'tools/list') return 1;\n",
    'tools/notes.mjs': '// 以前这里 runStdioMcp({ server }) 起过服务\n',
  });
  assert.deepEqual(check(dir), { status: 0, findings: [] });

  fs.writeFileSync(path.join(dir, 'tools/extra-mcp.mjs'), "import { runStdioMcp } from './x.mjs';\nawait runStdioMcp({ server });\n");
  fs.writeFileSync(path.join(dir, 'tools/own.rs'), 'match m { "tools/list" => list(), _ => none() }\n');
  const bad = check(dir);
  assert.equal(bad.status, 4);
  assert.deepEqual(bad.findings.map(f => [f.file, f.line]).sort(), [['tools/extra-mcp.mjs', 2], ['tools/own.rs', 1]]);
  for (const f of bad.findings) assert.match(f.message, /新入口不许加，接进 beiming mcp connect/);

  fs.rmSync(path.join(dir, 'tools/extra-mcp.mjs'));
  fs.rmSync(path.join(dir, 'tools/own.rs'));
  assert.deepEqual(check(dir), { status: 0, findings: [] });
});
