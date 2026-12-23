// 做片目录（core/foundation/workspace.mjs、tools/env/lib/workspace.mjs）：从 npm 装好引擎的人放片子的文件夹。
//   首次放入引擎文件、重名就一个都不写、升级换文件但不碰 films/、改过的引擎文件另存、缺了的补回、标记坏了能救回来、装的更旧就拒绝、依赖用链接连上、运行记录里写引擎版本。
//   node --test tests/env/workspace.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MARKER, changedFiles, findHome, packagedEngine, readWorkspace } from '../../core/foundation/workspace.mjs';
import { assertUsableFolder, compareVersions, ensureCurrent, linkDependencies, planSync, syncWorkspace } from '../../tools/env/lib/workspace.mjs';

function put(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const tree = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort();

/** 假安装包：<base>/<目录名>/node_modules/beiming-engine-server，依赖装在它自己下面（npm install -g 的样子）。 */
function fakePackage(base, version, files = {}) {
  const root = path.join(base, `装好的-${version}`, 'node_modules', 'beiming-engine-server');
  put(root, {
    'package.json': JSON.stringify({ name: 'beiming-engine-server', version, dependencies: { three: '1.0.0' } }),
    'node_modules/three/package.json': JSON.stringify({ name: 'three', version: '1.0.0' }),
    'README.md': '安装包自己的说明\n', 'requirements.lock': 'numpy==1\n', '.agents/plugins/marketplace.json': '{}\n',
    'tools/env/workspace/agents.txt': '规矩\n', 'tools/env/workspace/claude.txt': '@AGENTS.md\n', 'tools/env/workspace/gitignore.txt': '/*\n!/films/\n',
    'engine/a.js': `a ${version}\n`, ...files,
  });
  return root;
}

function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bm-workspace-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, '我的 片子');
  fs.mkdirSync(home);
  return { base, home };
}

test('首次放入：引擎目录和依赖清单进来，安装包自己的说明与插件目录不进；说明与忽略规则各放一份；子文件夹里也认得出', async (t) => {
  const { base, home } = setup(t);
  await syncWorkspace(home, fakePackage(base, '1.0.0'));
  assert.equal(read(home, 'engine/a.js'), 'a 1.0.0\n');
  assert.equal(read(home, 'requirements.lock'), 'numpy==1\n');
  assert.equal(read(home, '.gitignore'), '/*\n!/films/\n');
  assert.deepEqual(['README.md', '.agents', 'node_modules'].filter((f) => fs.existsSync(path.join(home, f))), []);
  assert.deepEqual(Object.keys(readWorkspace(home).files).sort(), ['engine/a.js', 'package.json', 'requirements.lock', 'tools/env/workspace/agents.txt', 'tools/env/workspace/claude.txt', 'tools/env/workspace/gitignore.txt']);
  assert.deepEqual(findHome(path.join(home, 'films')), { kind: 'workspace', root: home });
  assert.equal(findHome(base), null);
});

test('文件夹里已有重名的别的文件：拒绝并列出，一个文件都不写；内容相同的不算重名', async (t) => {
  const { base, home } = setup(t);
  const pkg = fakePackage(base, '1.0.0');
  put(home, { 'engine/a.js': '使用者自己的\n', 'requirements.lock': 'numpy==1\n' });
  const before = tree(home);
  await assert.rejects(syncWorkspace(home, pkg), (e) => e.code === 'contract.workspace-conflict' && e.exitCode === 4 && e.message.includes('engine/a.js') && !e.message.includes('requirements.lock'));
  assert.deepEqual(tree(home), before);
  assert.equal(read(home, 'engine/a.js'), '使用者自己的\n');
});

test('装了新版：下一条命令换引擎文件、删掉新版没有的，films/ 和自己加的文件不动；改过的引擎文件另存一份', async (t) => {
  const { base, home } = setup(t);
  await syncWorkspace(home, fakePackage(base, '1.0.0', { 'engine/old/b.js': 'b\n', 'engine/c.js': 'c\n' }));
  put(home, { 'films/x/film.json': '{ "我": 1 }\n', 'engine/mine.js': '自己加的\n', 'engine/c.js': '我改过的 c\n', 'AGENTS.md': '我的规矩\n' });
  const next = fakePackage(base, '1.1.0', { 'engine/c.js': 'c 新版\n' });
  const note = await ensureCurrent(home, next);
  assert.match(note, /1\.0\.0 换成 1\.1\.0/);
  assert.match(note, /engine-backup\/1\.0\.0-/);
  assert.equal(read(home, 'engine/a.js'), 'a 1.1.0\n');
  assert.equal(read(home, 'engine/c.js'), 'c 新版\n');
  assert.equal(fs.existsSync(path.join(home, 'engine/old')), false, '新版没有的文件连空目录一起去掉');
  const [kept] = fs.readdirSync(path.join(home, 'engine-backup'));
  assert.equal(read(home, `engine-backup/${kept}/engine/c.js`), '我改过的 c\n');
  assert.deepEqual([read(home, 'films/x/film.json'), read(home, 'engine/mine.js'), read(home, 'AGENTS.md')], ['{ "我": 1 }\n', '自己加的\n', '我的规矩\n']);
  assert.equal(await ensureCurrent(home, next), null, '版本一致就不说话');
  assert.deepEqual(planSync(home, next).write, []);
});

test('本机装的更旧：拒绝，说出两个版本和两种办法；明确运行 setup 时可以退回', async (t) => {
  const { base, home } = setup(t);
  await syncWorkspace(home, fakePackage(base, '1.2.0'));
  const older = fakePackage(base, '1.2.0-rc.1');
  await assert.rejects(ensureCurrent(home, older), (e) => e.code === 'env.workspace-newer' && e.exitCode === 3 && /1\.2\.0，.*1\.2\.0-rc\.1/.test(e.message) && /npm install -g .*@1\.2\.0/.test(e.hint) && /beiming setup/.test(e.hint));
  assert.equal(read(home, 'engine/a.js'), 'a 1.2.0\n');
  await syncWorkspace(home, older);
  assert.equal(readWorkspace(home).version, '1.2.0-rc.1');
});

test('版本先后：预发布版排在同号正式版前面，数字按大小比', () => {
  const sorted = ['2.2.0', '2.1.10', '2.2.0-rc.10', '2.1.9', '2.2.0-rc.2', '2.2.0-alpha.1'].sort(compareVersions);
  assert.deepEqual(sorted, ['2.1.9', '2.1.10', '2.2.0-alpha.1', '2.2.0-rc.2', '2.2.0-rc.10', '2.2.0']);
});

test('依赖用目录链接连上：安装位置变了就改指过去；使用者自己装过 node_modules 就不动', async (t) => {
  const { base, home } = setup(t);
  const pkg = fakePackage(base, '1.0.0');
  await syncWorkspace(home, pkg);
  assert.equal(linkDependencies(home, pkg).changed, true);
  assert.equal(JSON.parse(read(home, 'node_modules/three/package.json')).name, 'three');
  assert.equal(linkDependencies(home, pkg).changed, false);
  // 目录联接（0xa0000003）普通账号就能建，换成符号链接要管理员权限；流水线的账号是管理员，不查类型看不出来
  if (process.platform === 'win32') assert.match(spawnSync('fsutil', ['reparsepoint', 'query', path.join(home, 'node_modules')], { encoding: 'utf8' }).stdout, /0xa0000003/i);
  const moved = fakePackage(base, '1.0.1');
  fs.rmSync(path.join(pkg, '..', '..'), { recursive: true });
  assert.equal(linkDependencies(home, moved).changed, true, '原来的安装位置没了，链接改指新的');
  assert.equal(fs.realpathSync(path.join(home, 'node_modules')), path.join(moved, 'node_modules'));
  fs.unlinkSync(path.join(home, 'node_modules'));
  put(home, { 'node_modules/three/package.json': '{ "name": "three" }' });
  assert.equal(linkDependencies(home, moved).changed, false);
  assert.equal(fs.lstatSync(path.join(home, 'node_modules')).isSymbolicLink(), false);
});

test('运行记录里的引擎来源：写版本号；短号是十六进制，同一版处处相同；引擎文件被改过记成有改动', async (t) => {
  const { base, home } = setup(t);
  const pkg = fakePackage(base, '1.0.0');
  await syncWorkspace(home, pkg);
  const first = packagedEngine(home);
  assert.deepEqual([first.commit, first.dirty], ['beiming-engine-server@1.0.0', false]);
  assert.match(first.short, /^[0-9a-f]{8}$/);
  const other = path.join(base, '另一个');
  fs.mkdirSync(other);
  await syncWorkspace(other, pkg);
  assert.equal(packagedEngine(other).short, first.short);
  put(home, { 'engine/a.js': '改过\n', 'films/x/film.json': '{}\n' });
  assert.deepEqual(changedFiles(home, readWorkspace(home)), ['engine/a.js']);
  assert.equal(packagedEngine(home).dirty, true);
  assert.equal(packagedEngine(base), null, '不是做片目录');
});

test('引擎文件缺了：下一条命令从安装包补回，说一行；使用者改过的引擎文件不动，升级时照样认得出', async (t) => {
  const { base, home } = setup(t);
  const pkg = fakePackage(base, '1.0.0', { 'engine/b.js': 'b\n' });
  await syncWorkspace(home, pkg);
  fs.rmSync(path.join(home, 'engine/a.js'));
  assert.equal(await ensureCurrent(home, pkg), '引擎文件缺了 1 个，已从安装包补回，films/ 没有动');
  assert.equal(read(home, 'engine/a.js'), 'a 1.0.0\n');
  fs.rmSync(path.join(home, 'engine/a.js'));
  put(home, { 'engine/b.js': '我改过的 b\n' });
  assert.equal(await ensureCurrent(home, pkg), '引擎文件缺了 1 个，已从安装包补回，films/ 没有动');
  assert.deepEqual([read(home, 'engine/b.js'), fs.existsSync(path.join(home, 'engine-backup'))], ['我改过的 b\n', false]);
  assert.match(await ensureCurrent(home, fakePackage(base, '1.1.0', { 'engine/b.js': 'b\n' })), /你改过的 1 个引擎文件另存在 engine-backup\/1\.0\.0-/);
});

test('头一次放到一半断了：换个版本再运行也能接着放完，不把自己放的当成重名', { skip: process.platform === 'win32' || process.getuid() === 0 ? '要靠目录权限造出写不进去' : false }, async (t) => {
  const { base, home } = setup(t);
  fs.mkdirSync(path.join(home, 'tools'), { mode: 0o555 });
  await assert.rejects(syncWorkspace(home, fakePackage(base, '1.0.0')), (e) => e.code === 'env.workspace-write');
  assert.equal(read(home, 'engine/a.js'), 'a 1.0.0\n', '断开之前已经放进来的');
  fs.chmodSync(path.join(home, 'tools'), 0o755);
  const r = await syncWorkspace(home, fakePackage(base, '1.1.0'));
  assert.deepEqual([read(home, 'engine/a.js'), readWorkspace(home).version, r.backupDir], ['a 1.1.0\n', '1.1.0', null]);
});

test('标记文件坏了：做片命令说再运行一次 beiming setup；照做就好，哪怕已经装了新版，和安装包不一样的都另存一份', async (t) => {
  const { base, home } = setup(t);
  await syncWorkspace(home, fakePackage(base, '1.0.0'));
  put(home, { [MARKER]: '{ 半截', 'films/x/film.json': '{ "我": 1 }\n' });
  const next = fakePackage(base, '1.1.0');
  await assert.rejects(ensureCurrent(home, next), (e) => e.code === 'contract.workspace-marker' && /再运行一次 beiming setup/.test(e.hint));
  const r = await syncWorkspace(home, next);
  assert.equal(readWorkspace(home).version, '1.1.0');
  assert.deepEqual([read(home, 'engine/a.js'), read(home, 'films/x/film.json')], ['a 1.1.0\n', '{ "我": 1 }\n']);
  assert.equal(read(home, `${r.backupDir}/engine/a.js`), 'a 1.0.0\n');
});

test('pnpm 装的也能用：依赖是安装包旁边的一排链接，做片目录连到那一层', async (t) => {
  const { base, home } = setup(t);
  const store = path.join(base, 'node_modules', '.pnpm');
  const shelf = path.join(store, 'beiming-engine-server@1.0.0', 'node_modules');
  const pkg = path.join(shelf, 'beiming-engine-server');
  fs.cpSync(fakePackage(base, '1.0.0'), pkg, { recursive: true });
  fs.renameSync(path.join(pkg, 'node_modules'), path.join(store, 'three@1.0.0'));
  fs.symlinkSync(path.join(store, 'three@1.0.0', 'three'), path.join(shelf, 'three'), 'junction');
  await syncWorkspace(home, pkg);
  linkDependencies(home, pkg);
  assert.equal(JSON.parse(read(home, 'node_modules/three/package.json')).name, 'three');
});

test('家目录和盘的根不能直接当做片目录', () => {
  for (const dir of [os.homedir(), path.parse(os.homedir()).root]) assert.throws(() => assertUsableFolder(dir), (e) => e.code === 'usage.workspace-folder' && e.exitCode === 2);
});

const SHA_A = 'a'.repeat(64);

test('P1-1：恶意或异常标记（越界路径、受保护目录、非法版本、非纯对象、非法摘要）全部 fail-closed，绝不删改目录外文件或 films/', async (t) => {
  const { base, home } = setup(t);
  const outside = path.join(base, 'victim-outside.txt');
  fs.writeFileSync(outside, 'keep-outside\n');
  const pkg = fakePackage(base, '1.1.0');
  await syncWorkspace(home, fakePackage(base, '1.0.0'));
  put(home, { 'films/my-film/film.json': '{"safe":true}\n' });

  const badMarkers = [
    ['parent-escape', { version: '1.0.0', files: { '../victim-outside.txt': SHA_A } }],
    ['films-file', { version: '1.0.0', files: { 'films/my-film/film.json': SHA_A } }],
    ['films-case', { version: '1.0.0', files: { 'FILMS/my-film/film.json': SHA_A } }],
    ['backup-dir', { version: '1.0.0', files: { 'engine-backup/x.js': SHA_A } }],
    ['git-dir', { version: '1.0.0', files: { '.git/config': SHA_A } }],
    ['node-modules', { version: '1.0.0', files: { 'node_modules/three/package.json': SHA_A } }],
    ['marker-self', { version: '1.0.0', files: { [MARKER]: SHA_A } }],
    ['backslash', { version: '1.0.0', files: { 'engine\\a.js': SHA_A } }],
    ['drive-letter', { version: '1.0.0', files: { 'C:victim.txt': SHA_A } }],
    ['drive-abs', { version: '1.0.0', files: { [`C:${'/victim.txt'}`]: SHA_A } }],
    ['nul-byte', { version: '1.0.0', files: { 'engine/a\0.js': SHA_A } }],
    ['abs-posix', { version: '1.0.0', files: { '/etc/passwd': SHA_A } }],
    ['empty-seg', { version: '1.0.0', files: { 'engine//a.js': SHA_A } }],
    ['dot-seg', { version: '1.0.0', files: { 'engine/./a.js': SHA_A } }],
    ['dotdot-seg', { version: '1.0.0', files: { 'engine/../a.js': SHA_A } }],
    ['trailing-slash', { version: '1.0.0', files: { 'engine/a/': SHA_A } }],
    ['empty-key', { version: '1.0.0', files: { '': SHA_A } }],
    ['files-array', { version: '1.0.0', files: ['engine/a.js'] }],
    ['files-null', { version: '1.0.0', files: null }],
    ['bad-sha', { version: '1.0.0', files: { 'engine/a.js': 'not-a-sha' } }],
    ['bad-sha-type', { version: '1.0.0', files: { 'engine/a.js': 123 } }],
    ['ver-escape', { version: '0.0.1-/../../../poc-escaped', files: {} }],
    ['ver-slash', { version: '1.0.0/../../escape', files: {} }],
    ['ver-backslash', { version: '1.0.0\\escape', files: {} }],
    ['ver-nonsemver', { version: 'latest', files: {} }],
  ];
  assert.ok(badMarkers.length >= 25, `负样本分母=${badMarkers.length}`);
  for (const [label, doc] of badMarkers) {
    put(home, { [MARKER]: JSON.stringify(doc) });
    assert.throws(() => readWorkspace(home), (e) => e.code === 'contract.workspace-marker', `${label} 应被 readWorkspace 拒绝`);
    await assert.rejects(ensureCurrent(home, pkg), (e) => e.code === 'contract.workspace-marker', `${label} 应被 ensureCurrent 拒绝`);
    const plan = planSync(home, pkg);
    assert.equal(plan.previous, null, `${label} 恢复规划不应采信非法版本`);
    assert.deepEqual(plan.remove, [], `${label} 恢复规划不应删除恶意路径`);
  }
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep-outside\n');
  assert.equal(read(home, 'films/my-film/film.json'), '{"safe":true}\n');

  // 恶意 version 经 syncWorkspace 恢复时，备份目录严格落在 engine-backup/unknown-... 内
  put(home, { [MARKER]: JSON.stringify({ version: '0.0.1-/../../../poc-escaped', files: {} }) });
  const recovered = await syncWorkspace(home, pkg);
  assert.match(recovered.backupDir, /^engine-backup\/unknown-\d{8}-\d{6}$/);
  assert.equal(fs.existsSync(path.join(base, 'poc-escaped')), false);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep-outside\n');
  assert.equal(read(home, 'films/my-film/film.json'), '{"safe":true}\n');

  // 合法 semver build metadata 可被 readWorkspace 接受，且备份目录段仍按 [A-Za-z0-9._-] 收敛为 unknown
  put(home, { [MARKER]: JSON.stringify({ version: '1.0.0+build.1', files: {} }), 'engine/a.js': 'modified\n' });
  assert.equal(readWorkspace(home).version, '1.0.0+build.1');
  const buildRecovered = await syncWorkspace(home, pkg);
  assert.match(buildRecovered.backupDir, /^engine-backup\/unknown-\d{8}-\d{6}$/);

  // changedFiles 对手工传入的越界键绝不读取目录外文件
  const dirty = changedFiles(home, { version: '1.0.0', files: { '../victim-outside.txt': SHA_A } });
  assert.deepEqual(dirty, ['../victim-outside.txt']);
});

test('P1-1：符号链接（目录、文件、悬空、备份目录、标记文件）一律拒绝跟随，目录外目标完好', async (t) => {
  const { base, home } = setup(t);
  const outside = path.join(base, 'outside-dir');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'a.js'), 'outside-secret\n');
  const pkg100 = fakePackage(base, '1.0.0');
  const pkg110 = fakePackage(base, '1.1.0');
  await syncWorkspace(home, pkg100);

  // 1) 目录符号链接 engine -> ../outside-dir
  fs.rmSync(path.join(home, 'engine'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(home, 'engine'), 'junction');
  await assert.rejects(ensureCurrent(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
  await assert.rejects(syncWorkspace(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
  assert.equal(fs.readFileSync(path.join(outside, 'a.js'), 'utf8'), 'outside-secret\n');
  assert.deepEqual(changedFiles(home, readWorkspace(home)).includes('engine/a.js'), true);
  fs.unlinkSync(path.join(home, 'engine'));

  // 2) engine-backup 目录符号链接 -> ../outside-dir
  fs.mkdirSync(path.join(home, 'engine'), { recursive: true });
  put(home, { 'engine/a.js': 'user-edited\n' });
  fs.symlinkSync(outside, path.join(home, 'engine-backup'), 'junction');
  await assert.rejects(syncWorkspace(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
  assert.equal(fs.readdirSync(outside).join(','), 'a.js');
  fs.unlinkSync(path.join(home, 'engine-backup'));

  // 3) 标记文件符号链接 -> ../outside-dir/marker.json
  if (process.platform !== 'win32') {
    const extMarker = path.join(outside, 'marker.json');
    fs.writeFileSync(extMarker, fs.readFileSync(path.join(home, MARKER)));
    fs.rmSync(path.join(home, MARKER));
    fs.symlinkSync(extMarker, path.join(home, MARKER));
    assert.throws(() => readWorkspace(home), (e) => e.code === 'contract.workspace-symlink');
    await assert.rejects(ensureCurrent(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
    await assert.rejects(syncWorkspace(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
    fs.unlinkSync(path.join(home, MARKER));

    // 4) 文件符号链接与悬空符号链接
    put(home, { 'engine/a.js': 'a 1.0.0\n' });
    await syncWorkspace(home, pkg100);
    fs.rmSync(path.join(home, 'engine/a.js'));
    fs.symlinkSync(path.join(outside, 'a.js'), path.join(home, 'engine/a.js'));
    await assert.rejects(ensureCurrent(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
    await assert.rejects(syncWorkspace(home, pkg110), (e) => e.code === 'contract.workspace-symlink');
    assert.equal(fs.readFileSync(path.join(outside, 'a.js'), 'utf8'), 'outside-secret\n');
    fs.unlinkSync(path.join(home, 'engine/a.js'));

    const missingTarget = path.join(outside, 'must-not-exist.js');
    fs.symlinkSync(missingTarget, path.join(home, 'engine/a.js'));
    await assert.rejects(ensureCurrent(home, pkg100), (e) => e.code === 'contract.workspace-symlink');
    await assert.rejects(syncWorkspace(home, pkg100), (e) => e.code === 'contract.workspace-symlink');
    assert.equal(fs.existsSync(missingTarget), false);
  }
});

test('P1-1：空目录回收绝不删除做片目录根或父目录', async (t) => {
  const { base, home } = setup(t);
  await syncWorkspace(home, fakePackage(base, '1.0.0', { 'legacy/sub/old.js': 'old\n' }));
  await ensureCurrent(home, fakePackage(base, '1.1.0'));
  assert.equal(fs.existsSync(path.join(home, 'legacy')), false, '空的旧目录应被清理');
  assert.equal(fs.existsSync(home), true, '做片目录根绝不可被删除');
  assert.equal(fs.existsSync(base), true, '父目录绝不可被删除');
});
