// beiming mcp setup（tools/mcp-setup.mjs）的测试：不碰本机真的 claude / codex / gemini / Cursor 配置。
//   · 不带 --yes 只打印将执行的两条登记命令（beiming 与 beiming-for3d），退出码 0，假工具一次都没被调用；
//   · --yes 时用 PATH 里的假 claude、codex、gemini（临时目录里的小脚本，把收到的参数记进日志），断言两条登记参数正确；
//   · 本机没有那家工具：退出码 3，给出双条目手动写法；工具自己失败：不报成功；
//   · cursor 在临时目录里写 .cursor/mcp.json：已有别的条目时不丢，beiming 与 beiming-for3d 一并写入且幂等，坏 JSON 不动。
//   node --test tests/cli/mcp-setup.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { COMMANDS, SERVERS, findOnPath } from '../../tools/mcp-setup.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SETUP = path.join(ROOT, 'tools', 'mcp-setup.mjs');
const ENTRY = path.join(ROOT, 'tools', 'cli.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-mcp-setup-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const BIN = path.join(TMP, 'bin');
const LOG = path.join(TMP, 'calls.log');
const EMPTY = path.join(TMP, 'empty-bin');
fs.mkdirSync(BIN);
fs.mkdirSync(EMPTY);
for (const name of ['claude', 'codex', 'gemini']) {
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nprintf '%s' "${name}" >> "$FAKE_LOG"\nfor a in "$@"; do printf ' [%s]' "$a" >> "$FAKE_LOG"; done\nprintf '\\n' >> "$FAKE_LOG"\nexit \${FAKE_EXIT:-0}\n`, { mode: 0o755 });
}
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean) : []);
const run = (file, args, { bin = BIN, cwd = TMP, env = {} } = {}) => {
  fs.rmSync(LOG, { force: true });
  return spawnSync(process.execPath, [file, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}`, FAKE_LOG: LOG, ...env } });
};
const posix = process.platform === 'win32' ? '假工具是 sh 脚本' : false;

test('不带 --yes：打印将执行的两条命令，退出码 0，不调用任何工具', { skip: posix }, () => {
  assert.deepEqual(SERVERS.map((s) => s.name), ['beiming', 'beiming-for3d']);
  for (const tool of ['claude', 'codex', 'gemini']) {
    const r = run(ENTRY, ['mcp', 'setup', tool]);
    assert.equal(r.status, 0, r.stderr);
    for (const argv of COMMANDS[tool]) {
      assert.ok(r.stdout.includes(argv.join(' ')), `${tool} 缺少 ${argv.join(' ')}：\n${r.stdout}`);
    }
    assert.match(r.stdout, /--yes/);
    assert.deepEqual(calls(), [], `${tool} 不该被调用`);
  }
  const p = run(SETUP, ['claude', '--print']);
  assert.equal(p.status, 0);
  assert.doesNotMatch(p.stdout, /--yes/);
  const j = run(SETUP, ['codex', '--json']);
  assert.deepEqual(JSON.parse(j.stdout).data, {
    tool: 'codex',
    servers: ['beiming', 'beiming-for3d'],
    commands: [
      ['codex', 'mcp', 'add', 'beiming', '--', 'beiming', 'mcp', 'connect'],
      ['codex', 'mcp', 'add', 'beiming-for3d', '--', 'beiming', 'for3d', 'mcp'],
    ],
    applied: false,
  });
  assert.deepEqual(calls(), []);
});

test('--yes：用各家自己的登记命令依次登记 beiming 与 beiming-for3d', { skip: posix }, () => {
  const want = {
    claude: [
      'claude [mcp] [add] [--scope] [user] [beiming] [--] [beiming] [mcp] [connect]',
      'claude [mcp] [add] [--scope] [user] [beiming-for3d] [--] [beiming] [for3d] [mcp]',
    ],
    codex: [
      'codex [mcp] [add] [beiming] [--] [beiming] [mcp] [connect]',
      'codex [mcp] [add] [beiming-for3d] [--] [beiming] [for3d] [mcp]',
    ],
    gemini: [
      'gemini [mcp] [add] [--scope] [user] [beiming] [beiming] [mcp] [connect]',
      'gemini [mcp] [add] [--scope] [user] [beiming-for3d] [beiming] [for3d] [mcp]',
    ],
  };
  for (const [tool, lines] of Object.entries(want)) {
    const r = run(ENTRY, ['mcp', 'setup', tool, '--yes']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(calls(), lines);
    assert.match(r.stdout, /已登记/);
    assert.match(r.stdout, /beiming-for3d/);
  }
});

test('--yes 但本机没有这家工具：退出码 3，给出双条目手动写法；工具自己失败：不报成功', { skip: posix }, () => {
  const missing = run(SETUP, ['codex', '--yes'], { bin: EMPTY });
  assert.equal(missing.status, 3, missing.stderr);
  assert.match(missing.stderr, /找不到 codex/);
  assert.match(missing.stderr, /\[mcp_servers\.beiming\]/);
  assert.match(missing.stderr, /\[mcp_servers\.beiming-for3d\]/);
  const gm = run(SETUP, ['gemini', '--yes'], { bin: EMPTY });
  assert.equal(gm.status, 3);
  assert.match(gm.stderr, /"command": "beiming"/);
  assert.match(gm.stderr, /"beiming-for3d"/);
  const failed = run(SETUP, ['claude', '--yes'], { env: { FAKE_EXIT: '1' } });
  assert.notEqual(failed.status, 0);
  assert.doesNotMatch(failed.stdout, /已登记/);
  assert.equal(calls().length, 1);
});

test('用法：--help 显示 beiming mcp setup 用法而非内部脚本路径；不认识的工具、--yes 与 --print 同时给，退出码 2', () => {
  const help = run(ENTRY, ['mcp', 'setup', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /beiming mcp setup <claude\|codex\|cursor\|gemini>/);
  assert.doesNotMatch(help.stdout, /node tools\/mcp-setup\.mjs/);
  assert.equal(run(SETUP, ['vscode']).status, 2);
  assert.equal(run(SETUP, ['claude', '--yes', '--print']).status, 2);
  assert.equal(run(SETUP, []).status, 2);
});

test('cursor：默认只打印；--yes 合并进 .cursor/mcp.json，同时写入 beiming 与 beiming-for3d 且幂等；别的条目不丢；坏 JSON 不动', () => {
  const proj = fs.mkdtempSync(path.join(TMP, 'proj-'));
  const file = path.join(proj, '.cursor', 'mcp.json');
  const dry = run(SETUP, ['cursor', '--dir', proj]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /新建/);
  assert.match(dry.stdout, /beiming-for3d/);
  assert.equal(fs.existsSync(file), false, '不带 --yes 不写文件');

  fs.mkdirSync(path.dirname(file));
  const other = { command: 'npx', args: ['-y', 'other-mcp'], env: { K: 'v' } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { other, beiming: { command: 'node', args: ['old.mjs'] } }, extra: true }, null, 2));
  const yes = run(SETUP, ['cursor', '--yes'], { cwd: proj });
  assert.equal(yes.status, 0, yes.stderr);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(doc.mcpServers.other, other);
  assert.equal(doc.extra, true);
  assert.deepEqual(doc.mcpServers.beiming, { command: 'beiming', args: ['mcp', 'connect'] });
  assert.deepEqual(doc.mcpServers['beiming-for3d'], { command: 'beiming', args: ['for3d', 'mcp'] });
  const again = run(SETUP, ['cursor', '--yes', '--dir', proj]);
  assert.match(again.stdout, /没有改动/);

  // 经统一入口：子进程在仓库根跑，写的仍是敲命令时所在的目录
  const proj2 = fs.mkdtempSync(path.join(TMP, 'proj-'));
  assert.equal(run(ENTRY, ['mcp', 'setup', 'cursor', '--yes'], { cwd: proj2 }).status, 0);
  assert.ok(fs.existsSync(path.join(proj2, '.cursor', 'mcp.json')));
  assert.equal(fs.existsSync(path.join(ROOT, '.cursor', 'mcp.json')), false, '不能写到仓库根');
  // 环境里带着旧的 BEIMING_CWD（指向别的项目）不算数：写的还是这次敲命令的目录
  const proj3 = fs.mkdtempSync(path.join(TMP, 'proj-'));
  assert.equal(run(ENTRY, ['mcp', 'setup', 'cursor', '--yes'], { cwd: proj3, env: { BEIMING_CWD: proj2 } }).status, 0);
  assert.ok(fs.existsSync(path.join(proj3, '.cursor', 'mcp.json')), '旧值把配置带到了别的项目');

  // 只有空白的配置文件当作空的来合并，不崩
  const blank = fs.mkdtempSync(path.join(TMP, 'proj-'));
  fs.mkdirSync(path.join(blank, '.cursor'));
  fs.writeFileSync(path.join(blank, '.cursor', 'mcp.json'), '  \n');
  const filled = run(SETUP, ['cursor', '--yes', '--dir', blank]);
  assert.equal(filled.status, 0, filled.stderr);
  const blankServers = JSON.parse(fs.readFileSync(path.join(blank, '.cursor', 'mcp.json'), 'utf8')).mcpServers;
  assert.deepEqual(blankServers.beiming, { command: 'beiming', args: ['mcp', 'connect'] });
  assert.deepEqual(blankServers['beiming-for3d'], { command: 'beiming', args: ['for3d', 'mcp'] });
  assert.deepEqual(fs.readdirSync(path.join(blank, '.cursor')), ['mcp.json'], '不留临时文件');

  // --dir 指到不存在的目录、或用在别的工具上：用法错误，什么都不写
  const missing = path.join(TMP, 'no-such-dir');
  assert.equal(run(SETUP, ['cursor', '--yes', '--dir', missing]).status, 2);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(run(SETUP, ['claude', '--dir', proj]).status, 2);

  fs.writeFileSync(file, '{ 坏的');
  const bad = run(SETUP, ['cursor', '--yes', '--dir', proj]);
  assert.equal(bad.status, 4, bad.stderr);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ 坏的');
});

test('找可执行文件：Windows 上先认带扩展名的那一份（同目录不带扩展名的是 sh 脚本，cmd 跑不了）', () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'winbin-'));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(dir, 'claude.CMD'), '@echo off\r\n');
  const env = { PATH: dir, PATHEXT: '.EXE;.CMD' };
  assert.equal(findOnPath('claude', env, 'win32'), path.join(dir, 'claude.CMD'));
  assert.equal(findOnPath('claude', env, 'linux'), path.join(dir, 'claude'));
  assert.equal(findOnPath('codex', env, 'win32'), null);
});

test('cursor --yes：.cursor/mcp.json 是符号链接时写它指向的文件，链接还在', { skip: posix }, () => {
  const proj = path.join(TMP, 'link-proj');
  fs.mkdirSync(path.join(proj, '.cursor'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'real.json'), '{ "mcpServers": { "other": { "command": "x" } } }');
  fs.symlinkSync(path.join(proj, 'real.json'), path.join(proj, '.cursor', 'mcp.json'));
  const r = run(SETUP, ['cursor', '--yes', '--dir', proj]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.lstatSync(path.join(proj, '.cursor', 'mcp.json')).isSymbolicLink(), '链接被换成了普通文件');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(proj, 'real.json'), 'utf8')).mcpServers).sort(), ['beiming', 'beiming-for3d', 'other']);
  assert.deepEqual(fs.readdirSync(proj).sort(), ['.cursor', 'real.json'], '留下了临时文件');
});
