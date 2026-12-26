// nanolize P0-3 切片 E2 · tools/blender-farm 安全合约：
//   1) buildRemoteBlenderCommand 的全部 Blender 命令行（.py 脚本 / .blend 文件、Windows PowerShell / POSIX）都带 --disable-autoexec；
//   2) no_python_drivers_ok：场景脚本里的 Python Driver 注入（driver_add / Driver / driver.expression / driver.namespace）Fail-Closed 拒跑（contract.python-drivers，退出 4），
//      注释与字符串里的字面写法不误报；plan --scene-source 接入后 CLI 实跑同口径。
// 纯 Node，无 Blender / GPU 依赖；临时目录用 fsRetryRm 清理（core.timing-fs-hygiene）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fsRetryRm } from '../../core/foundation/atomic-fs.mjs';
import { buildRemoteBlenderCommand, noPythonDrivers } from '../../tools/blender-farm/plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'tools/blender-farm/cli.mjs');
const tmpDir = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'beiming-bf-p03-')); t.after(async () => { await fsRetryRm(d, { recursive: true, force: true }); }); return d; };

test('buildRemoteBlenderCommand：所有 Blender 命令行入口都带 --disable-autoexec（.py / .blend × linux / macos / windows）', () => {
  const nodes = [
    { id: 'l', os: 'linux', blender: 'blender' },
    { id: 'm', os: 'macos', blender: '/Applications/Blender.app/Contents/MacOS/Blender' },
    { id: 'w', os: 'windows', blender: 'blender.exe' },
  ];
  for (const node of nodes) {
    for (const sceneScript of ['/srv/scene.py', '/srv/shot.blend']) {
      const r = buildRemoteBlenderCommand({ node, sceneScript, startFrame: 0, endFrame: 4, outDir: '/srv/out' });
      const argv = r.argv ?? [];
      const scriptTokens = r.script ?? '';
      const has = argv.includes('--disable-autoexec') || /'--disable-autoexec'/.test(scriptTokens);
      assert.ok(has, `${node.os} ${sceneScript} 的命令缺 --disable-autoexec：${r.command ?? r.script}`);
      // --disable-autoexec 必须在 --python / .blend 文件之前生效
      const joined = r.script ?? argv.join(' ');
      assert.ok(joined.indexOf('--disable-autoexec') < joined.indexOf(sceneScript), `${node.os} ${sceneScript}: --disable-autoexec 要排在场景加载之前`);
    }
  }
  // 允许 --extra-arg=--disable-autoexec 之外的显式重复？命令模板固定只带一次
  const py = buildRemoteBlenderCommand({ node: nodes[0], sceneScript: '/srv/scene.py', startFrame: 0, endFrame: 4, outDir: '/srv/out' });
  assert.equal(py.argv.filter(a => a === '--disable-autoexec').length, 1);
});

test('no_python_drivers_ok：检出 driver_add / Driver() / driver.expression / driver.namespace 注入，抛 contract.python-drivers（退出 4）', () => {
  assert.deepEqual(noPythonDrivers('import bpy\nbpy.context.scene.frame_set(1)\n'), { ok: true, drivers: [] });
  // 注释 / 字符串 / 普通动画关键帧不算注入
  const clean = [
    '# obj.driver_add("location") 只是注释',
    'NOTE = "x.driver_add("; other = "bpy.types.Driver()"',
    'obj.keyframe_insert(data_path="location", frame=1)',
    'drivers = build_notes()',
  ].join('\n');
  assert.equal(noPythonDrivers(clean).ok, true);
  const cases = [
    ['obj.driver_add("location")', 'driver_add()'],
    ['d = bpy.types.Driver(); d.type = "SCRIPTED"', 'Driver 构造'],
    ['fc.driver.expression = "frame * 2"', 'driver.expression 赋值'],
    ['obj.animation_data.drivers[0].driver.namespace["x"] = 1', '驱动命名空间注入'],
  ];
  for (const [line, what] of cases) {
    assert.throws(() => noPythonDrivers(`import bpy\n${line}\n`, { file: 'scene.py' }), e => {
      assert.equal(e.name, 'CliError');
      assert.equal(e.code, 'contract.python-drivers');
      assert.equal(e.exitCode, 4);
      assert.match(e.message, /Driver 注入/);
      assert.match(e.message, /第 2 行/);
      assert.equal(e.data.file, 'scene.py');
      assert.equal(e.data.drivers[0].what, what);
      return true;
    }, `应检出：${line}`);
  }
  // 多处注入全部列出
  assert.throws(() => noPythonDrivers('a.driver_add("x")\nb.driver.expression = "1"\n'), e => e.data.drivers.length === 2 && e.message.includes('2 处'));
  assert.throws(() => noPythonDrivers(123), e => e.code === 'usage.bad-scene-script');
});

test('plan --scene-source：干净脚本放行并在 --json 里给出 noPythonDriversOk=true；带 Driver 注入退出 4 且不开渲', t => {
  const dir = tmpDir(t);
  const fleet = path.join(dir, 'fleet.json');
  fs.writeFileSync(fleet, JSON.stringify({ nodes: [{ id: 'n1', os: 'linux', spf: 1 }] }));
  const clean = path.join(dir, 'clean.py'), dirty = path.join(dir, 'dirty.py');
  fs.writeFileSync(clean, 'import bpy\nbpy.context.scene.frame_set(1)\n');
  fs.writeFileSync(dirty, 'import bpy\nbpy.context.object.driver_add("location")\n');
  const run = args => spawnSync(process.execPath, [CLI, 'plan', '--from', '0', '--to', '8', '--fleet', fleet, ...args], { encoding: 'utf8' });

  let r = run(['--scene-source', clean, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const env = JSON.parse(r.stdout);
  assert.equal(env.ok, true);
  assert.equal(env.data.noPythonDriversOk, true);
  assert.equal(env.data.shards.length, 1);

  r = run(['--scene-source', dirty, '--json']);
  assert.equal(r.status, 4, `带 Driver 注入应退出 4：${r.stdout}${r.stderr}`);
  const bad = JSON.parse(r.stdout);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'contract.python-drivers');
  assert.equal(bad.data.drivers[0].line, 2);

  r = run(['--scene-source', path.join(dir, 'nope.py'), '--json']);
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).error.code, 'usage.bad-scene-source');

  // 给了 --scene-script 时每片命令同样带 --disable-autoexec
  r = run(['--scene-script', '/srv/scene.py', '--out-dir', '/srv/out', '--scene-source', clean, '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).data.shards[0].command.includes('--disable-autoexec'));
});

// ── Codex 08a77f28 清零回归：Fix 3 跨行 Python 多行字符串 / Docstring 词法扫描 ──

test('Fix 3 · no_python_drivers_ok 跨行多行字符串追踪：docstring 里的 driver_add 不误报；docstring 之后的真实调用必红', () => {
  const docOnly = [
    'import bpy',
    '"""Scene setup notes.',
    'Example (not executed): obj.driver_add("location")',
    'and bpy.types.Driver() / fc.driver.expression = "frame"',
    '"""',
    'bpy.context.scene.frame_set(1)',
  ].join('\n');
  assert.deepEqual(noPythonDrivers(docOnly), { ok: true, drivers: [] }, '三引号多行 docstring 里的字样不算注入');
  const singleDoc = ["'''", 'obj.driver_add("location")', "'''", 'x = 1'].join('\n');
  assert.equal(noPythonDrivers(singleDoc).ok, true, '单引号三引号多行字符串同样跳过');
  const rawDoc = ['r"""', 'obj.driver_add("location")', '"""', 'y = 2'].join('\n');
  assert.equal(noPythonDrivers(rawDoc).ok, true, 'raw 前缀 r 多行字符串同样跳过');
  const escapedQuotes = [
    'msg = """he said \\"\\"\\" and then obj.driver_add("location") inside"""',
    'z = 3',
  ].join('\n');
  assert.equal(noPythonDrivers(escapedQuotes).ok, true, '转义引号不提前结束多行字符串');
  const multilineWithHash = ['s = """', '# not a comment: obj.driver_add("x")', '"""', 'w = 4'].join('\n');
  assert.equal(noPythonDrivers(multilineWithHash).ok, true, '多行字符串里的 # 不切出注释外的代码');

  // 多行 docstring 结束后的真实可执行调用：必红并报真实行号
  const afterDoc = ['"""', 'doc mentions obj.driver_add("location")', '"""', 'import bpy', 'obj.driver_add("rotation_euler")'].join('\n');
  assert.throws(() => noPythonDrivers(afterDoc, { file: 'scene.py' }), e => {
    assert.equal(e.code, 'contract.python-drivers'); assert.equal(e.exitCode, 4);
    assert.equal(e.data.drivers.length, 1);
    assert.equal(e.data.drivers[0].line, 5);
    assert.equal(e.data.drivers[0].what, 'driver_add()');
    assert.match(e.message, /第 5 行/);
    return true;
  });
  // docstring 紧接着真实调用（同一行 docstring 结束后）：必红
  assert.throws(() => noPythonDrivers('"""doc obj.driver_add("x")"""; obj.driver_add("y")'), e => e.data.drivers[0].line === 1);
  // 单行字符串 + 注释仍然不误报（既有语义不回归）
  assert.equal(noPythonDrivers('a = "obj.driver_add(x)"; b = 1  # obj.driver_add(y)').ok, true);
  // 未闭合的三引号字符串：其余内容按字符串处理，不把 docstring 内容误判为代码
  assert.equal(noPythonDrivers('s = """unterminated\nobj.driver_add("x")\n').ok, true);
});

test('Fix 3 · CLI --scene-source 对多行 docstring 场景脚本放行（noPythonDriversOk=true），docstring 后的真实驱动调用退出 4', t => {
  const dir = tmpDir(t), fleet = path.join(dir, 'fleet.json');
  fs.writeFileSync(fleet, JSON.stringify({ nodes: [{ id: 'n1', os: 'linux', spf: 1 }] }));
  const docScript = path.join(dir, 'doc.py'), afterScript = path.join(dir, 'after.py');
  fs.writeFileSync(docScript, ['import bpy', '"""', 'obj.driver_add("location")', '"""', 'bpy.context.scene.frame_set(1)'].join('\n'));
  fs.writeFileSync(afterScript, ['import bpy', '"""', 'harmless docstring', '"""', 'bpy.context.object.driver_add("location")'].join('\n'));
  const run = args => spawnSync(process.execPath, [CLI, 'plan', '--from', '0', '--to', '4', '--fleet', fleet, ...args], { encoding: 'utf8' });
  let r = run(['--scene-source', docScript, '--json']);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).data.noPythonDriversOk, true);
  r = run(['--scene-source', afterScript, '--json']);
  assert.equal(r.status, 4, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, 'contract.python-drivers');
  assert.equal(JSON.parse(r.stdout).data.drivers[0].line, 5);
});
