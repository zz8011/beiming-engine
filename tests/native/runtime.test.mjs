// B 路线仓内源码运行时构建与锁定（engine/native/runtime.mjs）：
//   · 锁文件 schemaVersion 2 绑定 packages/r3d 的 40 位 git tree 哈希（无上游下载字段、无 fetch、无 BNE_ALLOW_VERSION）；
//   · computeSourceTree 计算精确 git tree 哈希（遵守 .gitignore、检出未提交改动）；
//   · resolveRuntime 严格校验：缺失 R3D_BIN、文件不存在/不可执行、相对路径解析、源码树漂移（source-drift）、
//     构建清单缺失/过期（runtime-stale）、版本不符（runtime-version，不受 BNE_ALLOW_VERSION 绕过）、
//     可执行文件或动态库被篡改 1 字节（runtime-hash）、主题样式表 theme.css 缺失 / 清单缺 themeSha256 / 被篡改（runtime-hash）全部 exit 3；
//   · buildRuntime 端到端（模拟 cargo / bun）：复制 sdk 时安全跳过 node_modules 与 bench/（含失效符号链接）、
//     只在仓外暂存目录执行 bun install、不碰仓库内 packages/r3d/、支持 --update-lock、
//     非空非本工具构建的 --dest 拒绝覆盖（exit 2）、构建失败不留半成品临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  INSTALL_MARK,
  REPO_ROOT,
  assertReplaceable,
  binaryFileName,
  buildRuntime,
  bundleLibName,
  computeSourceTree,
  hashSdkTree,
  loadLock,
  platformKey,
  resolveRuntime,
} from '../../engine/native/runtime.mjs';
import { THEME_ASSET } from '../../engine/native/runtime-assets.mjs';
import { EXIT } from '../../engine/native/cli.mjs';

const ENTRY = fileURLToPath(new URL('../../engine/native/runtime.mjs', import.meta.url));
const sha = buf => createHash('sha256').update(buf).digest('hex');

function makeFakeBuiltRuntime({
  version = '0.1.0-checkout',
  sourceTree = 'a'.repeat(40),
  body = '#!/bin/sh\necho usage\n',
  withBundle = true,
  bundleBody = 'fake-bundle-lib',
  withTheme = true,
  themeBody = ':root { --brand: red; }\n',
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bne-rt-'));
  const prefix = join(dir, 'rt');
  const binDir = join(prefix, 'bin');
  const shareDir = join(prefix, 'share', 'beiming_r3d');
  const sdkDir = join(shareDir, 'sdk', 'r3d', 'src');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(join(sdkDir, 'index.ts'), 'export const ok = true;\n');
  const sdkSha = hashSdkTree(join(shareDir, 'sdk'));
  const exe = join(binDir, binaryFileName());
  writeFileSync(exe, body);
  chmodSync(exe, 0o755);
  const binSha = sha(readFileSync(exe));
  let libFile = null;
  let bundleSha = null;
  if (withBundle) {
    libFile = join(binDir, bundleLibName());
    writeFileSync(libFile, bundleBody);
    chmodSync(libFile, 0o755);
    bundleSha = sha(readFileSync(libFile));
  }
  writeFileSync(join(shareDir, 'VERSION'), `${version}\n`);
  // 运行时启动要读取的主题样式表：与 build 的安装布局一致放在 share/beiming_r3d/engine/cli/template/theme.css
  const themeFile = join(shareDir, THEME_ASSET);
  const themeSha = sha(themeBody);
  if (withTheme) {
    mkdirSync(dirname(themeFile), { recursive: true });
    writeFileSync(themeFile, themeBody);
  }
  const manifest = {
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    sourceTree,
    version,
    platform: platformKey(),
    binaryName: 'beiming-r3d',
    bundleLibName: withBundle ? bundleLibName() : null,
    binarySha256: binSha,
    bundleSha256: bundleSha,
    sdkSha256: sdkSha,
    themeSha256: withTheme ? themeSha : null,
    builtAt: '2026-12-07T00:00:00.000Z',
  };
  const manifestPath = join(prefix, INSTALL_MARK);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { dir, prefix, exe, libFile, binSha, bundleSha, sdkSha, manifest, manifestPath, themeFile, themeSha };
}

const lockFor = ({ sourceTree = 'a'.repeat(40), version = '0.1.0-checkout' } = {}) => ({
  schemaVersion: 2,
  sourceDir: 'packages/r3d',
  binaryName: 'beiming-r3d',
  version,
  sourceTree,
});

test('锁文件：schemaVersion 2 绑定仓内 packages/r3d 源码树哈希，无上游下载与许可字段', async () => {
  const lock = await loadLock();
  assert.equal(lock.schemaVersion, 2);
  assert.equal(lock.sourceDir, 'packages/r3d');
  assert.equal(lock.binaryName, 'beiming-r3d');
  assert.equal(lock.version, '0.1.0-checkout');
  assert.match(lock.sourceTree, /^[0-9a-f]{40}$/);
  for (const forbidden of ['downloadBase', 'releaseUrl', 'license', 'licenseUrl', 'platforms']) {
    assert.equal(Object.prototype.hasOwnProperty.call(lock, forbidden), false, `锁文件不应再含 ${forbidden}`);
  }
  const liveTree = await computeSourceTree(REPO_ROOT, lock.sourceDir);
  assert.equal(liveTree, lock.sourceTree, 'packages/r3d 实时 git tree 哈希应与 runtime.lock.json 一致');
});

test('platformKey', () => {
  assert.equal(platformKey('darwin', 'arm64'), 'macos-arm64');
  assert.equal(platformKey('win32', 'x64'), 'windows-x64');
  assert.equal(platformKey('linux', 'x64'), 'linux-x64');
});

test('computeSourceTree：计算 git tree 哈希、忽略 target/ 与 node_modules/、立刻检出未提交改动', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'bne-tree-'));
  try {
    spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo, timeout: 10000 });
    spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, timeout: 10000 });
    mkdirSync(join(repo, 'packages/r3d/src'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/.gitignore'), 'target/\nnode_modules/\n');
    writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
    writeFileSync(join(repo, 'packages/r3d/src/lib.rs'), 'pub fn v() -> u32 { 1 }\n');
    writeFileSync(join(repo, 'packages/r3d/tool.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(join(repo, 'packages/r3d/tool.sh'), 0o755);
    // 被忽略目录里的文件不得影响树哈希
    mkdirSync(join(repo, 'packages/r3d/target/release'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/target/release/tmp'), 'ignored');
    mkdirSync(join(repo, 'packages/r3d/node_modules/x'), { recursive: true });
    writeFileSync(join(repo, 'packages/r3d/node_modules/x/index.js'), 'ignored');

    const beforeCommit = await computeSourceTree(repo, 'packages/r3d');
    assert.match(beforeCommit, /^[0-9a-f]{40}$/);

    spawnSync('git', ['add', '--', 'packages/r3d'], { cwd: repo, timeout: 30000 });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, timeout: 30000 });
    const headTree = spawnSync('git', ['rev-parse', 'HEAD:packages/r3d'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).stdout.trim();
    assert.equal(beforeCommit, headTree, '提交前临时索引计算的树哈希必须与提交后的 HEAD:packages/r3d 完全一致');
    assert.equal(await computeSourceTree(repo, 'packages/r3d'), headTree);

    // 模拟 Windows（core.filemode=false 且本地失去 +x）：即使强制走临时索引路径，也必须保留 HEAD 中的 100755 模式位
    spawnSync('git', ['config', 'core.filemode', 'false'], { cwd: repo, timeout: 10000 });
    chmodSync(join(repo, 'packages/r3d/tool.sh'), 0o644);
    assert.equal(await computeSourceTree(repo, 'packages/r3d'), headTree, 'core.filemode=false 下不得因缺少 +x 产生树哈希漂移');

    // 改 1 字节源码必须立即得到不同树哈希
    writeFileSync(join(repo, 'packages/r3d/src/lib.rs'), 'pub fn v() -> u32 { 2 }\n');
    const afterEdit = await computeSourceTree(repo, 'packages/r3d');
    assert.match(afterEdit, /^[0-9a-f]{40}$/);
    assert.notEqual(afterEdit, headTree, '未提交的源码改动必须改变 sourceTree');
    // 改回原内容后必须恢复与 HEAD 一致（即使 core.filemode=false 且工作区文件无 +x）
    writeFileSync(join(repo, 'packages/r3d/src/lib.rs'), 'pub fn v() -> u32 { 1 }\n');
    assert.equal(await computeSourceTree(repo, 'packages/r3d'), headTree);
    // 删除文件也必须被检出（git add --all）
    rmSync(join(repo, 'packages/r3d/src/lib.rs'));
    const afterDelete = await computeSourceTree(repo, 'packages/r3d');
    assert.notEqual(afterDelete, headTree, '未提交的文件删除必须改变 sourceTree');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('resolveRuntime：缺失 R3D_BIN / 文件不存在 → exit 3，提示新构建命令且不提 fetch', async () => {
  await assert.rejects(
    resolveRuntime({ env: {}, lock: lockFor(), sourceTree: 'a'.repeat(40) }),
    e => e.exitCode === EXIT.ENV && e.code === 'env.no-runtime' && /runtime\.mjs build/.test(e.hint) && !/fetch|--accept-license/.test(e.hint),
  );
  await assert.rejects(
    resolveRuntime({ env: { R3D_BIN: '/no/such/beiming-r3d' }, lock: lockFor(), sourceTree: 'a'.repeat(40) }),
    e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
  );
});

test('resolveRuntime：相对路径 R3D_BIN 按调用者 cwd 解析成绝对路径并全量校验通过', async () => {
  const tree = 'b'.repeat(40);
  const f = makeFakeBuiltRuntime({ sourceTree: tree });
  try {
    const relBin = join('rt', 'bin', binaryFileName());
    const r = await resolveRuntime({ env: { R3D_BIN: relBin }, cwd: f.dir, lock: lockFor({ sourceTree: tree }), sourceTree: tree });
    assert.equal(r.exe, f.exe);
    assert.equal(r.verified, true);
    assert.equal(r.sourceTree, tree);
    assert.equal(r.binarySha256, f.binSha);
    assert.equal(r.bundleSha256, f.bundleSha);
    assert.equal(r.sdkSha256, f.sdkSha);
    assert.equal(r.themeSha256, f.themeSha);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('resolveRuntime：主题样式表 fail-closed——旧缓存缺 theme.css、旧清单缺 themeSha256、主题被篡改 → 全部 exit 3（env.runtime-hash），恢复后放行', async () => {
  const tree = 'e'.repeat(40);
  const f = makeFakeBuiltRuntime({ sourceTree: tree });
  const manifestBody = readFileSync(f.manifestPath, 'utf8');
  const themeBody = readFileSync(f.themeFile, 'utf8');
  const check = () => assert.rejects(
    resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree }),
    e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash' && /runtime\.mjs build/.test(e.hint),
  );
  try {
    // 基线：主题齐全时通过并回报 themeSha256（拒收用例必须相对一个能通过的夹具，否则「全部拒绝」毫无意义）
    const ok = await resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree });
    assert.equal(ok.themeSha256, f.themeSha);

    // ① 旧缓存：安装目录里没有 theme.css（旧版本 build 没有暂存它）
    rmSync(f.themeFile);
    await check();
    // 用目录冒充 theme.css 同样拒收
    mkdirSync(f.themeFile);
    await check();
    rmSync(f.themeFile, { recursive: true });
    writeFileSync(f.themeFile, themeBody);

    // ① 旧清单：有 theme.css，但清单没有 themeSha256 字段，或字段不是 64 位 hex
    const { themeSha256: dropped, ...legacyMeta } = JSON.parse(manifestBody);
    assert.equal(typeof dropped, 'string');
    writeFileSync(f.manifestPath, JSON.stringify(legacyMeta, null, 2) + '\n');
    await check();
    writeFileSync(f.manifestPath, JSON.stringify({ ...legacyMeta, themeSha256: 'not-a-sha256' }, null, 2) + '\n');
    await check();
    writeFileSync(f.manifestPath, manifestBody);

    // ② 清单有 themeSha256，但磁盘上的主题被篡改或被清空
    writeFileSync(f.themeFile, ':root { --brand: blue; }\n');
    await check();
    writeFileSync(f.themeFile, '');
    await check();
    writeFileSync(f.themeFile, themeBody);

    // 恢复后再次通过：证明上面每一步拒收的都是主题本身，而不是夹具已经坏掉
    const again = await resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree });
    assert.equal(again.themeSha256, f.themeSha);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('命令行：status 遇到主题被篡改的运行时 → exit 3（env.runtime-hash），提示重新 build', async () => {
  const lock = await loadLock();
  const f = makeFakeBuiltRuntime({ sourceTree: lock.sourceTree, version: lock.version });
  try {
    writeFileSync(f.themeFile, ':root { --brand: tampered; }\n');
    const st = spawnSync(process.execPath, [ENTRY, 'status'], {
      encoding: 'utf8',
      env: { ...process.env, R3D_BIN: f.exe },
      cwd: REPO_ROOT,
      timeout: 60000,
    });
    assert.equal(st.status, EXIT.ENV, st.stderr);
    assert.match(st.stderr, /^错误\[env\.runtime-hash\].*theme\.css/m);
    assert.match(st.stderr, /^提示：.*runtime\.mjs build/m);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('resolveRuntime：源码树漂移、构建过期、缺清单、版本不符（不可用 BNE_ALLOW_VERSION 绕过）、二进制或动态库被篡改 → 全部 exit 3', async () => {
  const tree = 'c'.repeat(40);
  const otherTree = 'd'.repeat(40);
  const f = makeFakeBuiltRuntime({ sourceTree: tree });
  try {
    // 1. 源码树漂移（live !== lock.sourceTree）
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: otherTree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.source-drift' && /--update-lock/.test(e.hint),
    );
    // 2. 运行时过期（lock 已更新到 otherTree，但构建清单仍是旧 tree）
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: otherTree }), sourceTree: otherTree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-stale' && /runtime\.mjs build/.test(e.hint),
    );
    // 3. 版本不符且 BNE_ALLOW_VERSION 不再放行
    writeFileSync(join(f.prefix, 'share', 'beiming_r3d', 'VERSION'), '9.9.9\n');
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe, BNE_ALLOW_VERSION: '9.9.9' }, lock: lockFor({ sourceTree: tree }), sourceTree: tree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-version',
    );
    writeFileSync(join(f.prefix, 'share', 'beiming_r3d', 'VERSION'), '0.1.0-checkout\n');
    // 4. 动态库篡改 1 字节
    writeFileSync(f.libFile, 'tampered-bundle-lib');
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
    writeFileSync(f.libFile, 'fake-bundle-lib');
    // 5. 可执行文件篡改 1 字节
    writeFileSync(f.exe, '#!/bin/sh\necho tampered\n');
    chmodSync(f.exe, 0o755);
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
    // 6. 缺 .beiming-runtime.json
    rmSync(join(f.prefix, INSTALL_MARK));
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: f.exe }, lock: lockFor({ sourceTree: tree }), sourceTree: tree }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.bad-runtime',
    );
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('命令行：已移除 fetch（exit 2）；status 未设 R3D_BIN（exit 3，两行 stderr）；hash 报告实时源码树', () => {
  const emptyCache = join(tmpdir(), `bm-runtime-empty-cache-${process.pid}`);
  const env = { ...process.env, XDG_CACHE_HOME: emptyCache, LOCALAPPDATA: emptyCache };
  delete env.R3D_BIN;
  const oldFetch = spawnSync(process.execPath, [ENTRY, 'fetch', '--json'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(oldFetch.status, EXIT.USAGE);
  assert.equal(JSON.parse(oldFetch.stdout).error.code, 'usage.bad-subcommand');

  const st = spawnSync(process.execPath, [ENTRY, 'status'], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(st.status, EXIT.ENV);
  const lines = st.stderr.trim().split('\n');
  assert.equal(lines.length, 2, st.stderr);
  assert.match(lines[0], /^错误\[env\.no-runtime\]/);
  assert.match(lines[1], /^提示：.*runtime\.mjs build/);

  const hs = spawnSync(process.execPath, [ENTRY, 'hash', '--json'], { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(hs.status, 0, hs.stderr);
  const payload = JSON.parse(hs.stdout);
  assert.equal(payload.data.matchesLock, true);
  assert.match(payload.data.sourceTree, /^[0-9a-f]{40}$/);
});

function makeMiniRepo(work) {
  const repo = join(work, 'repo');
  mkdirSync(join(repo, 'engine/native'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/r3d/src'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/react/js'), { recursive: true });
  mkdirSync(join(repo, 'packages/r3d/sdk/react/tw'), { recursive: true });
  writeFileSync(join(repo, 'packages/r3d/Cargo.toml'), '[workspace]\n');
  writeFileSync(join(repo, 'packages/r3d/Cargo.lock'), '# lock\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/r3d/package.json'), '{"name":"beiming-r3d"}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/r3d/src/index.ts'), 'export const v = 1;\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/react/js/package.json'), '{"name":"react-js"}\n');
  writeFileSync(join(repo, 'packages/r3d/sdk/react/tw/package.json'), '{"name":"react-tw"}\n');
  mkdirSync(join(repo, 'packages/r3d/engine/cli/template'), { recursive: true });
  writeFileSync(join(repo, 'packages/r3d/engine/cli/template/theme.css'), ':root { --brand: red; }');
  spawnSync('git', ['init', '-q'], { cwd: repo, timeout: 30000 });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repo, timeout: 10000 });
  spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, timeout: 10000 });
  spawnSync('git', ['add', '--', 'packages/r3d'], { cwd: repo, timeout: 30000 });
  spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, timeout: 30000 });
  const tree = spawnSync('git', ['rev-parse', 'HEAD:packages/r3d'], { cwd: repo, encoding: 'utf8', timeout: 10000 }).stdout.trim();
  writeFileSync(join(repo, 'engine/native/runtime.lock.json'), JSON.stringify({
    schemaVersion: 2,
    sourceDir: 'packages/r3d',
    binaryName: 'beiming-r3d',
    version: '0.1.0-checkout',
    sourceTree: tree,
  }, null, 2) + '\n');
  return { repo, tree };
}

test('替换安全：默认缓存目录保护、符号链接拒绝、替换前复检、dest/target 父子禁止与失败回滚', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-swap-'));
  try {
    const { repo, tree } = makeMiniRepo(work);
    const platKey = platformKey();
    const targetDir = join(work, 'cargo-target');
    const mockRun = (cmd, args, opts) => {
      if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
      if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
      if (cmd.endsWith(binaryFileName())) return { status: 0, stdout: '0.1.0-checkout\n', stderr: '' };
      return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
    };
    const mockSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        writeFileSync(join(relOut, bundleLibName()), 'mock-bundle');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      if (cmd === 'bun') {
        mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected ${cmd}`);
    };

    // 1. 省略 --dest，但自定义缓存目录下对应路径已有非本工具文件 → 必须 exit 2，绝不误删
    const fakeCache = join(work, 'xdg-cache');
    const defaultDest = join(fakeCache, 'beiming', 'r3d', tree, platKey);
    mkdirSync(defaultDest, { recursive: true });
    writeFileSync(join(defaultDest, 'USER.txt'), 'preserve-me');
    const cacheEnv = process.platform === 'win32'
      ? { ...process.env, LOCALAPPDATA: fakeCache }
      : { ...process.env, XDG_CACHE_HOME: fakeCache };
    await assert.rejects(
      buildRuntime({ root: repo, targetDir, env: cacheEnv, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-not-empty',
    );
    assert.equal(readFileSync(join(defaultDest, 'USER.txt'), 'utf8'), 'preserve-me');

    // 2. 符号链接（即使指向带标记目录）必须被 lstat 拒绝
    if (process.platform !== 'win32') {
      const realMarked = join(work, 'marked-target');
      mkdirSync(realMarked);
      writeFileSync(join(realMarked, INSTALL_MARK), '{}');
      const linkDest = join(work, 'link-dest');
      symlinkSync(realMarked, linkDest);
      await assert.rejects(assertReplaceable(linkDest), e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest');
    }

    // 3. dest 与 targetDir 相等或互为父子 → 必须 exit 2
    const nestedTarget = join(work, 'cache-root', 'target');
    await assert.rejects(
      buildRuntime({ root: repo, dest: nestedTarget, targetDir: nestedTarget, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-target-overlap',
    );
    await assert.rejects(
      buildRuntime({ root: repo, dest: join(work, 'cache-root'), targetDir: nestedTarget, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-target-overlap',
    );
    await assert.rejects(
      buildRuntime({ root: repo, dest: join(nestedTarget, 'sub'), targetDir: nestedTarget, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-target-overlap',
    );

    // 4. 构建期间有非本工具文件落入 dest：替换前复检必须拦下，不删用户文件
    const racedDest = join(work, 'raced-dest');
    const raceSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        mkdirSync(racedDest, { recursive: true });
        writeFileSync(join(racedDest, 'CONCURRENT.txt'), 'keep');
      }
      return mockSpawn(cmd, args, opts);
    };
    await assert.rejects(
      buildRuntime({ root: repo, dest: racedDest, targetDir, run: mockRun, spawnFn: raceSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-not-empty',
    );
    assert.equal(readFileSync(join(racedDest, 'CONCURRENT.txt'), 'utf8'), 'keep');

    // 5. 原子备份替换 + rename(staging, dest) 失败时回滚旧运行时
    const swapDest = join(work, 'swap-dest');
    await buildRuntime({ root: repo, dest: swapDest, targetDir, run: mockRun, spawnFn: mockSpawn });
    writeFileSync(join(swapDest, 'OLD_SENTINEL.txt'), 'v1');
    const { rename: fsRename } = await import('node:fs/promises');
    let renameCalls = 0;
    const failSecondRename = async (from, to) => {
      renameCalls++;
      if (renameCalls === 2) throw Object.assign(new Error('EACCES simulated swap failure'), { code: 'EACCES' });
      return fsRename(from, to);
    };
    await assert.rejects(
      buildRuntime({ root: repo, dest: swapDest, targetDir, run: mockRun, spawnFn: mockSpawn, renameFn: failSecondRename }),
      e => e.code === 'EACCES',
    );
    assert.equal(readFileSync(join(swapDest, 'OLD_SENTINEL.txt'), 'utf8'), 'v1', '替换失败必须回滚旧运行时');
    assert.equal(readdirSync(work).some(f => f.includes('.part-') || f.includes('.old-')), false, '回滚后不得残留临时目录');

    // 6. --update-lock 写入失败时必须清理 tmpLock（不残留 .part 文件）
    const lockDest = join(work, 'lock-fail-dest');
    const failLockRename = async (from, to) => {
      if (to.endsWith('runtime.lock.json')) throw Object.assign(new Error('EPERM lock rename'), { code: 'EPERM' });
      return fsRename(from, to);
    };
    await assert.rejects(
      buildRuntime({ root: repo, dest: lockDest, targetDir, updateLock: true, run: mockRun, spawnFn: mockSpawn, renameFn: failLockRename }),
      e => e.code === 'EPERM',
    );
    assert.equal(readdirSync(join(repo, 'engine/native')).some(f => f.endsWith('.part')), false, '更新锁失败不得残留临时 .part 文件');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('仓外落点与 cargo --locked：拒绝仓内 dest/targetDir、传递 --locked、检出构建期源码漂移', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-inrepo-'));
  try {
    const { repo } = makeMiniRepo(work);
    const targetDir = join(work, 'cargo-target');
    const destDir = join(work, 'out-rt');
    let cargoArgs = null;
    const mockRun = (cmd, args, opts) => {
      if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
      if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
      if (cmd.endsWith(binaryFileName())) return { status: 0, stdout: '0.1.0-checkout\n', stderr: '' };
      return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
    };
    const mockSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        cargoArgs = args;
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        writeFileSync(join(relOut, bundleLibName()), 'mock-bundle');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      if (cmd === 'bun') {
        mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected ${cmd}`);
    };

    // 1. 仓内 dest / targetDir / CARGO_TARGET_DIR / XDG_CACHE_HOME 一律 exit 2
    await assert.rejects(
      buildRuntime({ root: repo, dest: join(repo, 'rt'), targetDir, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-in-repo',
    );
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir: join(repo, 'target'), run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.target-in-repo',
    );
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, env: { ...process.env, CARGO_TARGET_DIR: join(repo, 'target') }, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.target-in-repo',
    );
    const inRepoCacheEnv = process.platform === 'win32'
      ? { ...process.env, LOCALAPPDATA: join(repo, '.cache') }
      : { ...process.env, XDG_CACHE_HOME: join(repo, '.cache') };
    await assert.rejects(
      buildRuntime({ root: repo, targetDir, env: inRepoCacheEnv, run: mockRun, spawnFn: mockSpawn }),
      e => e.exitCode === EXIT.USAGE && e.code === 'usage.dest-in-repo',
    );

    // 2. cargo build 必须带 --locked
    await buildRuntime({ root: repo, dest: destDir, targetDir, run: mockRun, spawnFn: mockSpawn });
    assert.ok(cargoArgs?.includes('--locked'), `cargo build 必须包含 --locked：${JSON.stringify(cargoArgs)}`);

    // 3. 构建期间仓内源码变化（例如 Cargo.lock 被改写）→ 必须报 source-drift
    const driftSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') writeFileSync(join(repo, 'packages/r3d/Cargo.lock'), '# mutated during build\n');
      return mockSpawn(cmd, args, opts);
    };
    await assert.rejects(
      buildRuntime({ root: repo, dest: join(work, 'out-drift'), targetDir, run: mockRun, spawnFn: driftSpawn }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.source-drift',
    );
    assert.equal(existsSync(join(work, 'out-drift')), false, '源码漂移时不得落盘构建产物');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('SDK / 动态库强校验与环境剥离：禁止缺动态库、防 bundleSha256:null 与 SDK 篡改、清 BEIMING_R3D_*', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-sdk-'));
  try {
    const { repo } = makeMiniRepo(work);
    const targetDir = join(work, 'cargo-target');
    const destDir = join(work, 'out-rt');
    let seenCargoEnv = null;
    let seenProbeEnv = null;
    const mockRun = (cmd, args, opts) => {
      if (cmd === 'cargo') return { status: 0, stdout: 'cargo 1.0.0\n', stderr: '' };
      if (cmd === 'bun') return { status: 0, stdout: '1.4.5\n', stderr: '' };
      if (cmd.endsWith(binaryFileName())) {
        seenProbeEnv = opts?.env;
        return { status: 0, stdout: '0.1.0-checkout\n', stderr: '' };
      }
      return spawnSync(cmd, args, { ...opts, encoding: 'utf8' });
    };
    const noLibSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        seenCargoEnv = opts?.env;
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected ${cmd}`);
    };
    const poisonedEnv = { ...process.env, BEIMING_R3D_BUNDLE_SKIP: '1', BEIMING_R3D_HOME: '/evil/home' };

    // 1. 缺配套动态库必须失败，且 cargo 环境已剥离 BEIMING_R3D_BUNDLE_SKIP / BEIMING_R3D_HOME
    await assert.rejects(
      buildRuntime({ root: repo, dest: destDir, targetDir, env: poisonedEnv, run: mockRun, spawnFn: noLibSpawn }),
      e => e.exitCode === EXIT.FAIL && e.code === 'failure.cargo-output',
    );
    assert.equal(seenCargoEnv?.BEIMING_R3D_BUNDLE_SKIP, undefined, 'cargo build 必须剥离 BEIMING_R3D_BUNDLE_SKIP');
    assert.equal(seenCargoEnv?.BEIMING_R3D_HOME, undefined, 'cargo build 必须剥离 BEIMING_R3D_HOME');

    // 2. 完整构建后：--version 探针必须剥离 BEIMING_R3D_HOME 且设 BEIMING_R3D_NO_TREE=1
    const okSpawn = async (cmd, args, opts) => {
      if (cmd === 'cargo') {
        const relOut = join(targetDir, 'release');
        mkdirSync(relOut, { recursive: true });
        writeFileSync(join(relOut, binaryFileName()), '#!/bin/sh\necho 0.1.0-checkout\n');
        writeFileSync(join(relOut, bundleLibName()), 'mock-bundle');
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      if (cmd === 'bun') {
        mkdirSync(join(opts.cwd, 'node_modules'), { recursive: true });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected ${cmd}`);
    };
    const res = await buildRuntime({ root: repo, dest: destDir, targetDir, env: poisonedEnv, run: mockRun, spawnFn: okSpawn });
    assert.equal(seenProbeEnv?.BEIMING_R3D_HOME, undefined, '--version 探针必须剥离 BEIMING_R3D_HOME');
    assert.equal(seenProbeEnv?.BEIMING_R3D_NO_TREE, '1', '--version 探针必须设置 BEIMING_R3D_NO_TREE=1');

    // 3. node_modules 改动不影响 SDK 哈希校验
    writeFileSync(join(destDir, 'share/beiming_r3d/sdk/r3d/node_modules/extra.js'), 'ok');
    const okRt = await resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo });
    assert.equal(okRt.verified, true);

    // 4. 篡改 share/beiming_r3d/sdk/ 内 1 字节源文件 → 必须 exit 3（env.runtime-hash）
    const sdkFile = join(destDir, 'share/beiming_r3d/sdk/r3d/src/index.ts');
    writeFileSync(sdkFile, 'export const v = 999;\n');
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
    writeFileSync(sdkFile, 'export const v = 1;\n');

    // 5. manifest 写 bundleSha256: null 或非预期 bundleLibName → 必须 exit 3（env.runtime-hash）
    const manifestPath = join(destDir, INSTALL_MARK);
    const origManifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...origManifest, bundleSha256: null, bundleLibName: null }, null, 2));
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
    writeFileSync(manifestPath, JSON.stringify({ ...origManifest, bundleLibName: '../evil.dylib' }, null, 2));
    await assert.rejects(
      resolveRuntime({ env: { R3D_BIN: res.exe }, root: repo }),
      e => e.exitCode === EXIT.ENV && e.code === 'env.runtime-hash',
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('GIT_* 环境剥离：GIT_DIR / GIT_WORK_TREE 污染不影响 sourceTree 计算', async () => {
  const work = mkdtempSync(join(tmpdir(), 'bne-gitenv-'));
  try {
    const { repo: repoA, tree: treeA } = makeMiniRepo(join(work, 'a'));
    const other = join(work, 'other-repo');
    mkdirSync(other, { recursive: true });
    spawnSync('git', ['init', '-q'], { cwd: other, timeout: 30000 });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: other, timeout: 10000 });
    spawnSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: other, timeout: 10000 });
    writeFileSync(join(other, 'x.txt'), 'other\n');
    spawnSync('git', ['add', '-A'], { cwd: other, timeout: 30000 });
    spawnSync('git', ['commit', '-q', '-m', 'other'], { cwd: other, timeout: 30000 });

    const pollutedGitEnv = {
      ...process.env,
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_COMMON_DIR: join(other, '.git'),
      GIT_INDEX_FILE: join(other, '.git', 'index'),
    };
    // 1. 快路径（干净工作树）在 GIT_* 污染下仍返回 repoA 真实树哈希
    assert.equal(await computeSourceTree(repoA, 'packages/r3d', { env: pollutedGitEnv }), treeA);
    // 2. 临时索引路径（有未提交改动）在 GIT_* 污染下仍能精确检出 repoA 改动
    writeFileSync(join(repoA, 'packages/r3d/sdk/r3d/src/index.ts'), 'export const v = 2;\n');
    const dirtyHash = await computeSourceTree(repoA, 'packages/r3d', { env: pollutedGitEnv });
    assert.match(dirtyHash, /^[0-9a-f]{40}$/);
    assert.notEqual(dirtyHash, treeA);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
