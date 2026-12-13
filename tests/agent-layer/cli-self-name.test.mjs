// 北冥仓库 · agent.cli-self-name 规则测试（node --test tests/agent-layer/cli-self-name.test.mjs）
// 测什么：tools/cli.mjs 以外的命令帮助一自称 beiming（用法行 `beiming <…>`、`用法：beiming`、name: 'beiming'）就报错并指出该怎么改；
//         统一入口本身、指向真实子命令的提示、beiming-raea 这类别的名字、注释和测试不算；经命令行 --only 接线时退出码 4 / 0。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools', 'repo-check.mjs');
// 统一入口的仓库相对路径；分段拼写，免得 CI 分流的静态引用图把这份测试算成依赖统一入口
const OWNER = ['tools', 'cli.mjs'].join('/');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cli-self-name-'));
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
  const r = spawnSync(process.execPath, [CLI, '--only', 'agent.cli-self-name', '--root', dir, '--json'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, windowsHide: true });
  return { status: r.status, findings: JSON.parse(r.stdout).data.findings.filter(f => f.level === 'error') };
};

test('tools/cli.mjs 以外自称 beiming 的帮助报错并说明怎么改；撤掉后通过', () => {
  const dir = repo({
    [OWNER]: "export const c = defineCommand({ name: 'beiming', usage: ['beiming <子命令> [参数]'] });\n",
    'src/guard.mjs': "const alt = ['运行 beiming doctor 检查环境'];\n",
    'tests/ci/smoke.mjs': "const HELP = 'beiming <x>';\n",
    'src/raea.mjs': "const u = 'usage: beiming-raea render EDIT.tsx'; const o = '--size-beiming <WxH>';\n",
    'src/notes.mjs': '// 以前这里写过 beiming <compile|render>\n',
  });
  assert.deepEqual(check(dir), { status: 0, findings: [] });

  fs.writeFileSync(path.join(dir, 'src/cli.mjs'), "const x = 1;\nconst HELP = 'beiming <compile|render>';\n");
  fs.writeFileSync(path.join(dir, 'tools/other.mjs'), "log('用法：beiming other --json');\n");
  fs.writeFileSync(path.join(dir, 'tools/third.mjs'), "defineCommand({ name: 'beiming', run() {} });\n");
  const bad = check(dir);
  assert.equal(bad.status, 4);
  assert.deepEqual(bad.findings.map(f => [f.file, f.line]).sort(), [['src/cli.mjs', 2], ['tools/other.mjs', 1], ['tools/third.mjs', 1]]);
  for (const f of bad.findings) {
    assert.match(f.message, /只有 tools\/cli\.mjs 能这样写/);
    assert.match(f.hint ?? f.fix ?? '', /真实的调用方式/);
  }

  for (const rel of ['src/cli.mjs', 'tools/other.mjs', 'tools/third.mjs']) fs.rmSync(path.join(dir, rel));
  assert.deepEqual(check(dir), { status: 0, findings: [] });
});
