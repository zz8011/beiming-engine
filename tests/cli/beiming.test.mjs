// 统一入口 tools/cli.mjs（package.json 的 bin：beiming）的测试：
//   · 每个子命令和组里的每个动作 --help 都能出来、退出码 0；组名不带动作 / 带 --help 打印这一组的说明，退出码 0；
//   · 不认识的子命令、组里不认识的动作退出码 2，并给出相近的写法（以前的 npm 脚本名 audio:sfx 指到 beiming audio sfx）；
//   · 转发时子进程的退出码和信号原样带回（用一个按指定退出码结束、或被信号结束的假脚本测）。
//   node --test tests/cli/beiming.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { anywhereCommands, commandEntries, COMMANDS, isInstalledPackage, nearest } from '../../tools/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CLI = path.join(ROOT, 'tools', 'cli.mjs');
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, ...opts });
const hasPython = ['python3', 'python'].some(c => spawnSync(c, ['-c', 'import sys'], { encoding: 'utf8' }).status === 0) || !!process.env.BEIMING_PYTHON;

const leaves = Object.entries(COMMANDS).flatMap(([name, c]) => (c.group ? Object.entries(c.group).map(([a, e]) => [[name, a], e]) : [[[name], c]]));

for (const [words, entry] of leaves) {
  const skip = entry.args?.[0]?.endsWith('.py') && !hasPython ? '没有 Python' : false;
  test(`beiming ${words.join(' ')} --help 退出码 0`, { skip }, () => {
    const r = run([...words, '--help']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().length > 0, '帮助打到 stdout');
  });
}

test('组：不带动作或带 --help 打印这一组的说明，列出全部动作，退出码 0', () => {
  for (const [name, c] of Object.entries(COMMANDS).filter(([, c]) => c.group)) {
    for (const args of [[name], [name, '--help']]) {
      const r = run(args);
      assert.equal(r.status, 0, r.stderr);
      for (const a of Object.keys(c.group)) assert.match(r.stdout, new RegExp(`^  ${a} `, 'm'));
    }
  }
});

test('顶层帮助一屏看完，列出每个子命令和组的动作', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0, r.stderr);
  for (const [name, c] of Object.entries(COMMANDS)) {
    assert.match(r.stdout, new RegExp(`^  ${name} `, 'm'));
    if (c.group) assert.ok(r.stdout.includes(`动作：${Object.keys(c.group).join(' / ')}`), name);
  }
  assert.ok(r.stdout.split('\n').length <= 60, `帮助 ${r.stdout.split('\n').length} 行`);
});

test('不认识的子命令或动作：退出码 2，给出相近的写法', () => {
  const cases = [
    [['flim'], /是不是想写 film/],
    [['audoi'], /是不是想写 audio/],
    [['audio:sfx'], /是不是想写 audio sfx/],
    [['env:doctor'], /是不是想写 doctor/],
    [['plates', 'uvplan'], /是不是想写 beiming plates uv-plan/],
    [['audio', 'sfxx'], /是不是想写 beiming audio sfx/],
    // 对象自带的属性名不是子命令，也不是动作
    [['toString'], /不认识的子命令/],
    [['audio', 'constructor'], /不认识的动作/],
  ];
  for (const [args, hint] of cases) {
    const r = run(args);
    assert.equal(r.status, 2, `${args.join(' ')}：${r.stderr}`);
    assert.match(r.stderr, hint);
  }
  assert.equal(nearest('zzzzzz', Object.keys(COMMANDS)), null);
});

test('beiming mcp connect --help 讲 beiming 的写法，不起服务', () => {
  const r = run(['mcp', 'connect', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^用法：beiming mcp connect/);
  assert.doesNotMatch(r.stdout, /core\/api\/cli\.mjs/);
});

test('beiming capabilities --help 讲 beiming 的写法（装包后没有 node beiming/api/… 这种写法）', () => {
  const r = run(['capabilities', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^用法：beiming capabilities/);
  assert.doesNotMatch(r.stdout, /render-cli\.mjs/);
});

// ── 退出码与信号原样带回：在子进程里往子命令表加一条指向假脚本的子命令，再经 main() 转发 ──
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-cli-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const FAKE = path.join(TMP, 'fake.mjs');
fs.writeFileSync(FAKE, [
  "const [mode, arg] = process.argv.slice(2);",
  "if (mode === 'exit') process.exit(Number(arg));",
  "if (mode === 'kill') process.kill(process.pid, arg);",
  "if (mode === 'wait') { process.stdout.write('ready\\n'); setInterval(() => {}, 1000); }",
].join('\n'));
const WRAP = path.join(TMP, 'wrap.mjs');
fs.writeFileSync(WRAP, [
  `import { COMMANDS, main } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
  `COMMANDS.fake = { file: ${JSON.stringify(FAKE)}, doc: '测试用' };`,
  'await main(process.argv.slice(2));',
].join('\n'));
const wrap = args => spawnSync(process.execPath, [WRAP, 'fake', ...args], { encoding: 'utf8', timeout: 30_000 });

test('子进程的退出码原样带回', () => {
  for (const code of [0, 1, 3, 4, 7, 124]) assert.equal(wrap(['exit', String(code)]).status, code);
});

const posix = process.platform === 'win32' ? 'Windows 没有 POSIX 信号' : false;
test('子进程被信号结束：SIGINT 带回 130，SIGTERM 带回 143', { skip: posix }, () => {
  assert.equal(wrap(['kill', 'SIGINT']).status, 130);
  assert.equal(wrap(['kill', 'SIGTERM']).status, 143);
});

test('入口收到的 SIGINT / SIGTERM 转给子进程，按信号带回退出码', { skip: posix }, async () => {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const p = spawn(process.execPath, [WRAP, 'fake', 'wait'], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('假脚本没起来')), 20_000);
      p.stdout.on('data', d => { if (String(d).includes('ready')) { clearTimeout(t); resolve(); } });
    });
    p.kill(signal);
    const status = await new Promise(resolve => p.on('close', c => resolve(c)));
    assert.equal(status, code, signal);
  }
});

// ── 装包状态：只放行「随处可用」的命令；判断经 io.installed 注入，不用真装 ──
test('子命令表每一项都标了 where；随处可用的包含体检、能力清单、MCP、插件、内容索引、beiming-for3D 建模与运行时安装', () => {
  for (const [name, entry] of commandEntries()) assert.ok(['anywhere', 'checkout'].includes(entry.where), `${name} 没标 where（anywhere 或 checkout）`);
  assert.deepEqual(anywhereCommands(), ['doctor', 'capabilities', 'mcp connect', 'mcp setup', 'plugin add', 'plugin list', 'plugin remove', 'content', 'for3d', 'install r3d']);
});

test('cwd: caller 标记的子命令（beiming for3d / install r3d）直接在使用者当前目录运行，不落进包目录', () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'caller-cwd-'));
  const r = spawnSync(process.execPath, [CLI, 'for3d', 'eval', '--strict', '--out', 'cube.glb'], {
    cwd,
    input: 'p = box(1, 1, 1)\n',
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(cwd, 'cube.glb')), '输出文件应落在使用者当前目录');
  assert.equal(fs.existsSync(path.join(ROOT, 'cube.glb')), false, '输出文件不应落进仓库根或安装包目录');
});

test('isInstalledPackage：入口在 node_modules 之内才算装包状态', () => {
  assert.equal(isInstalledPackage(path.join(os.tmpdir(), 'x', 'node_modules', 'beiming-engine-server')), true);
  assert.equal(isInstalledPackage(ROOT), ROOT.split(path.sep).includes('node_modules'));
});

const WRAP_INSTALLED = path.join(TMP, 'wrap-installed.mjs');
fs.writeFileSync(WRAP_INSTALLED, [
  `import { COMMANDS, main } from ${JSON.stringify(pathToFileURL(CLI).href)};`,
  `COMMANDS.fake = { where: 'anywhere', file: ${JSON.stringify(FAKE)}, doc: '测试用' };`,
  'await main(process.argv.slice(2), { installed: true });',
].join('\n'));
const runInstalled = (args, cwd) => spawnSync(process.execPath, [WRAP_INSTALLED, ...args], { cwd, encoding: 'utf8', timeout: 30_000 });

test('装包状态下要在仓库检出里用的命令：不起子进程，退出码 3，提示仓库检出与可用命令；随处可用的照常转发', () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'cwd-'));
  for (const args of [['new', 'a', 'smoke'], ['film', 'build', 'films/x'], ['audio', 'sfx', '--help'], ['check']]) {
    const r = runInstalled(args, cwd);
    assert.equal(r.status, 3, `${args.join(' ')}：${r.stderr}`);
    assert.match(r.stderr, /仓库检出/);
    assert.match(r.stderr, /beiming doctor、beiming capabilities、beiming mcp connect、beiming mcp setup/);
  }
  assert.deepEqual(fs.readdirSync(cwd), [], '被拒绝的命令不在工作目录留下文件');
  assert.equal(runInstalled(['fake', 'exit', '7'], cwd).status, 7, '随处可用的命令照常转发并带回退出码');
});

test('beiming mcp connect --data-dir 的相对路径按敲命令时所在的目录解析', () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'data-'));
  const r = spawnSync(process.execPath, [CLI, 'mcp', 'connect', '--data-dir', 'rel-home'], { cwd, input: '', encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(path.join(cwd, 'rel-home')).isDirectory(), '数据目录建在使用者的目录下');
  assert.equal(fs.existsSync(path.join(ROOT, 'rel-home')), false, '不落进仓库根');
});
