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
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MARKER } from '../../core/foundation/workspace.mjs';
import { callerPath, spawnTarget, packagedCommands, commandEntries, COMMANDS, isInstalledPackage, nearest } from '../../tools/cli.mjs';
import { fetchImages } from '../../tools/plates/fetch.mjs';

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
    for (const [where, only] of [['动作', false], ['只在引擎仓库里用', true]]) {
      const names = Object.entries(c.group ?? {}).filter(([, e]) => (e.where === 'checkout') === only).map(([a]) => a);
      if (names.length) assert.ok(r.stdout.includes(`${where}：${names.join(' / ')}`), name);
    }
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

// ── 装包状态：做片命令在做片目录里用，维护引擎的命令不随包发；判断经 io.installed 注入，不用真装 ──
test('子命令表每一项都标了 where；只有维护引擎用的命令不随安装包发，而且都说了使用者该用什么', () => {
  for (const [name, entry] of commandEntries()) assert.ok(['anywhere', 'films', 'checkout'].includes(entry.where), `${name} 没标 where（anywhere、films 或 checkout）`);
  const packaged = packagedCommands();
  const repoOnly = commandEntries().map(([n]) => n).filter((n) => !packaged.includes(n));
  assert.deepEqual(repoOnly, ['audio build', 'b build-runtime', 'c styles', 'c setup', 'c runtime', 'check', 'smoke'], '做片用得到的命令不许退回「只在仓库里能用」');
  for (const [name, entry] of commandEntries()) if (entry.where === 'checkout' && !['check', 'smoke'].includes(name)) assert.ok(entry.instead, `${name} 没写使用者该用什么`);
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

test('装好后在普通文件夹里：做片命令退出码 3、说先运行 beiming setup；维护引擎的命令说只在仓库里能用；--help 和随处可用的照常', () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'cwd-'));
  for (const [args, says] of [[['new', 'a', 'smoke'], /不是做片目录[\s\S]*beiming setup/], [['film', 'build', 'films/x'], /beiming setup/], [['check'], /只在北冥引擎仓库里能用/], [['c', 'styles'], /beiming content find/]]) {
    const r = runInstalled(args, cwd);
    assert.equal(r.status, 3, `${args.join(' ')}：${r.stderr}`);
    assert.match(r.stderr, says);
  }
  assert.equal(runInstalled(['film', '--help'], cwd).status, 0);
  assert.deepEqual(fs.readdirSync(cwd), [], '被拒绝的命令不在工作目录留下文件');
  assert.equal(runInstalled(['fake', 'exit', '7'], cwd).status, 7, '随处可用的命令照常转发并带回退出码');
});

test('装好后人在做片目录或仓库检出里（含子文件夹）：用那里的一份引擎，参数和退出码原样传', () => {
  const { version, name } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const echo = (who) => `process.stdout.write(${JSON.stringify(who)} + ' ' + process.argv.slice(2).join(' '));process.exit(7);\n`;
  const make = (kind, files) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(TMP, `${kind}-`)));
    for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); }
    fs.mkdirSync(path.join(root, 'films', 'x'), { recursive: true });
    return path.join(root, 'films', 'x');
  };
  const workspace = make('workspace', { [MARKER]: JSON.stringify({ version, files: {} }), 'tools/new-film.mjs': echo('做片目录的') });
  const checkout = make('checkout', { 'package.json': JSON.stringify({ name }), 'package-lock.json': '{}', 'tools/cli.mjs': echo('仓库的') });
  for (const [cwd, out] of [[workspace, '做片目录的 c demo'], [checkout, '仓库的 new c demo']]) {
    const r = runInstalled(['new', 'c', 'demo'], cwd);
    assert.equal(r.status, 7, r.stderr);
    assert.equal(r.stdout, out);
  }
});

test('在子文件夹里写的相对路径按敲命令的目录算；从根目录写起的照旧，片名和原话不动', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'paths-'))), films = path.join(root, 'films'), ink = path.join(films, 'ink');
  fs.mkdirSync(path.join(ink, 'out'), { recursive: true });
  const fresh = path.join(ink, 'out', 'new');
  for (const [cwd, arg, want, prev] of [
    [ink, 'out/new', fresh, '--run-dir'], [ink, '--out=out/new', `--out=${fresh}`], [films, 'new.json', path.join(films, 'new.json'), '--report'],
    [ink, 'films/ink/out/new', 'films/ink/out/new', '--run-dir'], [ink, '--json', '--json', '--report'], [ink, 'out/new', 'out/new', '--reason'],
    [ink, '.', ink], [ink, './out/a.mp4', path.join(ink, 'out', 'a.mp4')], [ink, '../ink', ink], [ink, '--film=.', `--film=${ink}`], [films, 'ink/', ink], [ink, 'out/', path.join(ink, 'out')],
    [ink, 'films/ink', 'films/ink'], [films, 'ink', 'ink'], [ink, '--title=春/秋', '--title=春/秋'], [ink, '.5', '.5'], [ink, '...', '...'], [ink, ink, ink], [root, '.', '.'],
  ]) assert.equal(callerPath(arg, cwd, root, prev), want, `${path.relative(root, cwd) || '根目录'} 里写 ${prev ?? ''} ${arg}`);
});

test('callerPath 回归（P1-2 & P2-2）：文本选项原样透传、-- 分隔符、symlink root、空 --out=、子目录缺 out/ 时不误落仓根', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'paths-reg-')));
  const films = path.join(root, 'films'), ink = path.join(films, 'ink');
  fs.mkdirSync(path.join(ink, 'out'), { recursive: true });
  fs.writeFileSync(path.join(ink, 'out', 'still.png'), 'png');
  fs.mkdirSync(path.join(root, 'out', 'existing'), { recursive: true });
  const noOutInk = path.join(films, 'no-out');
  fs.mkdirSync(noOutInk, { recursive: true });
  const cases = [
    // P1-2：5 组原话/笔记/片名/理由负向用例（--opt val 与 --opt=val 双形态）
    [ink, './out/still.png 很好', './out/still.png 很好', '--quote'],
    [ink, '--quote=./out/still.png 很好', '--quote=./out/still.png 很好', ''],
    [ink, '.', '.', '--quote'],
    [ink, '--quote=.', '--quote=.', ''],
    [ink, 'out/still.png', 'out/still.png', '--note'],
    [ink, '--note=out/still.png', '--note=out/still.png', ''],
    [ink, './2026', './2026', '--title'],
    [ink, '--title=./2026', '--title=./2026', ''],
    [ink, '../look ok', '../look ok', '--reason'],
    [ink, '--reason=../look ok', '--reason=../look ok', ''],
    // 其余非路径文本选项
    [ink, './alice', './alice', '--reviewer'],
    [ink, '--must-change=../fix', '--must-change=../fix', ''],
    [ink, '72: ./out/still.png 雾太浓', '72: ./out/still.png 雾太浓', '--issues'],
    [ink, '--events=./e1', '--events=./e1', ''],
    [ink, './session', './session', '--source-kind'],
    [ink, '--said-at=./2026', '--said-at=./2026', ''],
    [ink, './bob', './bob', '--by'],
    [ink, '--name=./demo', '--name=./demo', ''],
    [ink, './id-1', './id-1', '--id'],
    [ink, '--summary=./ok', '--summary=./ok', ''],
    [ink, '../body', '../body', '--text'],
    [ink, '--out=out/new', '--out=out/new', '--quote'],
    // --events 作为 bool 标志时后续 --out=... 仍按路径解析
    [ink, '--out=out/new', `--out=${path.join(ink, 'out', 'new')}`, '--events'],
    // P2-2：空 --out= / --run-dir= 不得吞掉下一个位置参数
    [ink, '--out=', '--out=', ''],
    [ink, 'out/new', 'out/new', '--out='],
    [ink, 'new.json', 'new.json', '--out='],
    [ink, 'films/ink', 'films/ink', '--run-dir='],
    [ink, 'new.json', 'new.json', '--report='],
    // P2-2：作品子目录尚无 out/ 而仓根已有 out/ 时，相对输出路径按 cwd 解析
    [noOutInk, 'out/new', path.join(noOutInk, 'out', 'new'), '--out'],
    [noOutInk, '--out=out/new', `--out=${path.join(noOutInk, 'out', 'new')}`, ''],
    [noOutInk, 'out/new', path.join(noOutInk, 'out', 'new'), '--out-dir'],
    [noOutInk, 'out/new', path.join(noOutInk, 'out', 'new'), '--out-root'],
    [noOutInk, 'out/new.json', path.join(noOutInk, 'out', 'new.json'), '--report'],
    [noOutInk, 'out/new', path.join(noOutInk, 'out', 'new'), '--run-dir'],
    // 兼容既有行为：--run-dir 指向仓根已存在的完整目标时保留仓根语义；films/... 仍按仓根
    [noOutInk, 'out/existing', 'out/existing', '--run-dir'],
    [noOutInk, 'films/no-out/out/new', 'films/no-out/out/new', '--run-dir'],
    // 合法路径仍正常解析（含 --source / --style-ref）
    [ink, './out/still.png', path.join(ink, 'out', 'still.png'), '--source'],
    [ink, './out/still.png', path.join(ink, 'out', 'still.png'), '--style-ref'],
  ];
  for (const [cwd, arg, want, prev] of cases) {
    assert.equal(callerPath(arg, cwd, root, prev), want, `${path.relative(root, cwd) || '根目录'} 里写 ${prev} ${arg}`);
  }
  // P2-2：符号链接 cwd 指向 root 时不得误改写
  if (process.platform !== 'win32') {
    const linkRoot = path.join(TMP, 'paths-root-link-' + process.pid);
    fs.symlinkSync(root, linkRoot, 'dir');
    try {
      assert.equal(callerPath('.', linkRoot, root), '.');
      assert.equal(callerPath('./out/a.mp4', linkRoot, root), './out/a.mp4');
      assert.equal(callerPath('--out=out/new', linkRoot, root), '--out=out/new');
    } finally {
      fs.rmSync(linkRoot, { force: true });
    }
  }
  // P1-2：spawnTarget 遇到独立 -- 后原样透传全部后续参数；--quote -- 之后的路径参数仍正常解析
  const echoFile = path.join(TMP, 'echo-argv.mjs');
  const outJson = path.join(TMP, 'echo-argv.json');
  fs.writeFileSync(echoFile, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(outJson)}, JSON.stringify(process.argv.slice(2)));`);
  const code1 = await spawnTarget({ file: echoFile }, ['approve', 'look', '.', '--quote', '.', '--', '--out=out/new', './out/still.png', '../look'], { cwd: ink }, root);
  assert.equal(code1, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(outJson, 'utf8')), ['approve', 'look', ink, '--quote', '.', '--', '--out=out/new', './out/still.png', '../look']);
  const code2 = await spawnTarget({ file: echoFile }, ['--quote', '--', '--source', './out/still.png'], { cwd: ink }, root);
  assert.equal(code2, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(outJson, 'utf8')), ['--quote', '--', '--source', path.join(ink, 'out', 'still.png')]);
});

// 终端里按一次 Ctrl+C，中断发给整组进程，入口每层又各转发一次：真正干活的命令会收到好几次。
// 在别的仓库里敲 beiming 时入口套两层（安装的那份 → 仓库里的那份），这里也套两层。
const url = f => JSON.stringify(pathToFileURL(path.join(ROOT, f)).href);
// 收尾做 3 秒；1.5 秒时喊一声，测试听到了才按第二次
const slow = "() => new Promise(r => { setTimeout(() => console.log('过了一秒'), 1500); setTimeout(() => { console.log('收尾做完'); r(); }, 3000); })";
const idle = "console.log('ready'); await new Promise(r => setTimeout(r, 30000));";
const INTERRUPTIBLE = {
  出片: `import fs from 'node:fs'; import { exec } from ${url('tools/film/lib/proc.mjs')}; import { installSignals, onInterrupt } from ${url('tools/film/lib/session.mjs')};
    installSignals(); onInterrupt(() => console.log('收尾做完'));
    exec(process.execPath, ['-e', "process.on('SIGTERM', () => { setTimeout(() => console.log('过了一秒'), 1500); setTimeout(() => process.exit(), 3000); }); console.log('ready'); setInterval(() => {}, 1000)"], { onStdoutLine: l => console.log(l) }).catch(() => {});`,
  ...Object.fromEntries([['公共', 'core/foundation/cli.mjs'], ['插件', 'beiming/kernel/cli.mjs']].flatMap(([k, f]) => Object.entries({
    [k]: `ctx.onCleanup(${slow}); ${idle}`,
    [`${k}（正文先结束）`]: `ctx.onCleanup(${slow}); console.log('ready'); setTimeout(() => {}, 30000); await new Promise(r => process.once('SIGINT', r)); setTimeout(() => process.kill(process.pid, 'SIGINT'), 300);`,
    [`${k}（已在收尾）`]: `ctx.onCleanup(${slow}); console.log('ready'); throw new Error('子进程先没了');`,
  }).map(([name, run]) => [name, `import { defineCommand, runCli } from ${url(f)};
    await runCli(defineCommand({ name: 't', summary: 't', options: {}, async run(ctx) { ${run} } }), []);`]))),
  渲染: `import { runCli } from ${url('core/foundation/cli.mjs')}; import { renderCommand } from ${url('engine/render/lib/command.mjs')};
    await runCli(renderCommand({ name: 't', summary: 't', options: {} }, async c => { c.life.closer(${slow}); ${idle} }), []);`,
  质检: `import { installSignalHandlers, onCleanup } from ${url('tools/qa/lib/cli-kit.mjs')};
    installSignalHandlers(); onCleanup(${slow}); ${idle}`,
  '质检（已在收尾）': `import { installSignalHandlers, onCleanup, runCleanups } from ${url('tools/qa/lib/cli-kit.mjs')};
    let hit = false; const off = installSignalHandlers({ onSignal: () => { hit = true; } }); onCleanup(${slow}); console.log('ready'); await runCleanups(); if (!hit) off();`,
  安装: `import { onCleanup, runCli } from ${url('tools/env/lib/cli.mjs')};
    await runCli({ command: 't', argv: [], help: 't', async run() { onCleanup(${slow}); ${idle} } });`,
  '安装（已在收尾）': `import { onCleanup, runCli } from ${url('tools/env/lib/cli.mjs')};
    await runCli({ command: 't', argv: [], help: 't', async run() { onCleanup(${slow}); console.log('ready'); throw new Error('子进程先没了'); } });`,
};
describe('按一次 Ctrl+C', { concurrency: 4 }, () => { for (const [name, code] of Object.entries(INTERRUPTIBLE)) {
  test(`按一次 Ctrl+C：${name}类命令把收尾做完再退出，退出码 130；做到一半再按一次才立即退出`, { skip: process.platform === 'win32' && 'Windows 没有进程组中断' }, async () => {
    const dir = fs.mkdtempSync(path.join(TMP, 'ctrl-c-'));
    const target = path.join(dir, 'target.mjs'), outer = path.join(dir, 'outer.mjs'), inner = path.join(dir, 'inner.mjs');
    fs.writeFileSync(target, code);
    for (const [file, next] of [[inner, target], [outer, inner]]) fs.writeFileSync(file, `import { spawnTarget } from ${url('tools/cli.mjs')}; await spawnTarget({ file: ${JSON.stringify(next)} }, [], {});`);
    const press = async again => {
      const child = spawn(process.execPath, [outer], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '', pressed = 0;
      const hit = () => { try { process.kill(-child.pid, 'SIGINT'); } catch { /* 已经退出 */ } };
      child.stderr.on('data', b => { err += b; });
      child.stdout.on('data', b => {
        out += b;
        if ((pressed === 0 && out.includes('ready')) || (again && pressed === 1 && out.includes('过了一秒'))) { pressed++; hit(); }
      });
      const exit = await new Promise(r => child.on('close', r));
      return { exit, done: out.includes('收尾做完'), err };
    };
    const [once, twice] = await Promise.all([press(false), press(true)]);
    assert.deepEqual([once.exit, once.done], [130, true], once.err);
    assert.deepEqual([twice.exit, twice.done], [130, false], twice.err);
  });
} });

test('plates fetch（P3-1 & P3-2）：--help 写明默认 600 秒；timeoutS=null 兜底默认，0/负数/NaN/空串 fail-closed', async () => {
  const r = run(['plates', 'fetch', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /默认 600 秒/);
  const ctx = { log: { info() {} }, onCleanup: () => () => {} };
  await fetchImages([], ctx, null);
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, '']) {
    await assert.rejects(() => fetchImages([], ctx, bad), e => e.code === 'usage.bad-timeout', `timeoutS=${String(bad)} 应 fail-closed`);
  }
});

test('beiming mcp connect --data-dir 的相对路径按敲命令时所在的目录解析', () => {
  const cwd = fs.mkdtempSync(path.join(TMP, 'data-'));
  const r = spawnSync(process.execPath, [CLI, 'mcp', 'connect', '--data-dir', 'rel-home'], { cwd, input: '', encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.statSync(path.join(cwd, 'rel-home')).isDirectory(), '数据目录建在使用者的目录下');
  assert.equal(fs.existsSync(path.join(ROOT, 'rel-home')), false, '不落进仓库根');
});
