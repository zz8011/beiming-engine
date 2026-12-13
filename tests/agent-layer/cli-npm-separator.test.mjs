// 北冥仓库 · agent.cli-npm-separator 规则测试（node --test tests/agent-layer/cli-npm-separator.test.mjs）
// 测什么：代码里拼的提示或文档里的命令，beiming <子命令> 后面带着 npm 的 `--` 分隔符就报错并说明怎么改；
//         npm run x -- …、git checkout -- …、cargo test -p beiming-xxx -- … 和代码注释不算。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cli-npm-separator-'));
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
  const r = spawnSync(process.execPath, [CLI, '--only', 'agent.cli-npm-separator', '--root', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: r.status, findings: JSON.parse(r.stdout).data.findings.filter(f => f.level === 'error') };
};

test('beiming 子命令后面带 -- 报错并说明怎么改；别的命令的 -- 和注释不算', () => {
  const ok = {
    'tools/a.mjs': "const again = `beiming doctor${r.length ? ` --route ${r}` : ''}`;\n// 以前写成 beiming doctor -- --route a\n",
    'tools/b.mjs': "const hint = '先跑 beiming check；不行就 git checkout -- package.json';\nconst old = 'npm run film -- build films/x';\n",
    'docs/a.md': '- `cargo test -p beiming-forma-core -- --test-threads=1`\n- `beiming film build films/demo --json`\n',
  };
  assert.deepEqual(check(repo(ok)), { status: 0, findings: [] });

  const bad = check(repo({
    ...ok,
    'tools/doctor.mjs': "const x = 1;\nconst again = `beiming doctor${r.length ? ` -- --route ${r}` : ''}`;\n",
    'docs/b.md': '* 出片：`beiming film -- build films/demo`\n',
  }));
  assert.equal(bad.status, 4);
  assert.deepEqual(bad.findings.map(f => [f.file, f.line]).sort(), [['docs/b.md', 1], ['tools/doctor.mjs', 2]]);
  for (const f of bad.findings) {
    assert.match(f.message, /带着 npm 的 -- 分隔符/);
    assert.match(f.hint ?? '', /把 -- 去掉/);
  }
});
